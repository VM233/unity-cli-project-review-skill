import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createStore} from './queue/store.mjs';
import {lineChanges} from './queue/verification-inputs.mjs';
import {fileCommand,retainedClaims} from './queue/file-claims.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {pendingSections,sectionReminder,watchFiles} from './queue/review-progress.mjs';
import {scriptMetaEol,sectionPreview,closedSections,fileOverlaps,releasedSections,checkPendingFiles,checkSectionIndex,inspectLines,linePreview,sectionList,sectionCommand,publicationBindings,publicationSections} from './queue/file-sections.mjs';
import {planSectionPatch,sectionPatchView,pollSectionPatch,checkSectionPatch} from './queue/section-patch.mjs';
import {publicationCommand} from './queue/publication.mjs';

const side='project',roots={project:'local'},file='Assets/Surface/Example.shader';
const existing='paint',mover='migration';
const blob=bytes=>createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
const head=Buffer.from('\uFEFFfirst\nstable\nold path\ncenter\nold path\nlast\n');
const work=Buffer.from('\uFEFFfirst\r\nnew color\r\nstable\r\nold path\r\ncenter\r\nold path\r\nlast\r\n');
const edited=Buffer.from(work.toString().replaceAll('old path','new path'));
const expected=blob(Buffer.from(head.toString().replaceAll('old path','new path')));
const plan=[side,file,'4,6'],args=['propose',...plan,'--tag','move-includes'];
async function fixture(t,relative=file){
  const file=relative;
  const {Queue}=createStore('unused',1),db=new Queue(':memory:');
  t.after(()=>db.close());
  const result={db,source:{base:blob(head),mode:'100644',original:head,bytes:work,meta:'a'},now:Date.now()};
  const now=()=>result.now;
  result.read=async()=>{assert.equal(db.db.isTransaction,false);return result.source;};
  result.files=(who,action)=>fileCommand(db,roots,who,[action,side,file],{now});
  result.ask=(who,...argv)=>sectionCommand(db,roots,who,argv,{read:result.read,now});
  result.list=who=>sectionList(db,who,now());
  await result.files(existing,'claim');
  const repo={side,nested:false,head:'1'.repeat(40),key:'root',ref:'refs/heads/main',staged:[]};
  result.publish=(...argv)=>publicationCommand(db,roots,mover,argv,async()=>[structuredClone(repo)]);
  result.stage=(to,path=file,from=blob(head))=>repo.staged=[{path,kind:'M',from,to,mode:'100644',fromMode:'100644'}];
  result.commit=()=>{repo.head='2'.repeat(40);repo.committed=repo.staged;repo.staged=[];};
  return result;
}

test('task tag limits and invalid positions count Unicode code points before any paired claim',async t=>{
  const {db,ask}=await fixture(t);
  const valid='𠀀'.repeat(45)+'_7-';
  const invalid=valid+'中';
  const claim=tag=>ask(mover,'claim','both','--tag',tag,'--lines','4',file);
  await assert.rejects(claim(invalid),/49.*1.*48/);
  await assert.rejects(claim('𠀀 /'),/U\+0020.*position 2/);
  await assert.rejects(claim(''),/0.*1.*48/);
  await assert.rejects(ask(mover,'propose',...plan,'--tag','甲🙂'),/U\+1F642.*position 2/);
  await assert.rejects(fileCommand(db,roots,mover,['share',side,'--tag',invalid,file]),/49.*1.*48/);
  await assert.rejects(fileCommand(db,roots,mover,['plan',side,'Tools/Route.mjs','1','--tag',invalid]),/49.*1.*48/);
  assert.equal(db.sql('SELECT count(*) AS n FROM file_sections').get().n,0);
  const out=await ask(mover,'claim',side,'--tag',valid,'--lines','4',file);
  assert.equal(out.tag,valid);
});

test('a close reason stays with the requester, outside active claims and publication',async t=>{
  const f=await fixture(t),{db,ask,list}=f;
  const {id}=await ask(mover,...args);
  const reason='同一修复已在 #752 处理，等合并验证。';
  const notes=(who=mover,targets)=>closedSections(db,who,f.now,targets);
  await assert.rejects(ask('other','close',id,'--reason',reason),/participant/);
  for(const invalid of [[],[''],['  '],['one','two'],['line\nbreak'],['a\u202eb'],['a'.repeat(121)]])
    await assert.rejects(ask(existing,'close',id,'--reason',...invalid),/reason/);
  assert.equal(list(mover)[0].id,id);
  assert.deepEqual(notes(),[]);
  const claims=db.sql('SELECT * FROM file_claims').all();
  const closed=await ask(existing,'close',id,'--reason',reason);
  assert.equal(closed.closed,true);
  assert.equal(closed.reason,reason);
  assert.deepEqual(db.sql('SELECT * FROM file_claims').all(),claims);
  assert.deepEqual(list(mover),[]);
  assert.deepEqual(notes(existing),[]);
  assert.deepEqual(notes('other'),[]);
  assert.deepEqual(notes(mover,[{side,path:'Other.cs'}]),[]);
  assert.equal(notes(mover,[{side,path:file}])[0].reason,reason);
  assert.equal(notes()[0].id,id);
  assert.equal(notes()[0].closedBy,existing);
  assert.equal(notes()[0].tag,'move-includes');
  assert.equal(notes()[0].closedAt,f.now);
  assert.equal(closedSections(db,mover,f.now,undefined,'other').length,0);
  await assert.rejects(ask(mover,'review',id),/files closed/);
  await assert.rejects(ask('other','review',id),/Unknown, closed or expired/);
  const again=await ask(mover,...args);
  assert.deepEqual(await ask(mover,'close',again.id),{id:again.id,closed:true});
  assert.equal(notes().length,1);
  f.now+=86400000;
  assert.deepEqual(notes(),[]);
});

test('a private close note follows the requester and path across tags without entering the next agreement',async t=>{
  const f=await fixture(t),{db,ask,list,read}=f;
  const preview=(who=mover,path=file)=>sectionPreview(db,roots,who,[side,path,'4,6'],read,()=>f.now);
  const reason='Same fix already in progress';
  const first=await ask(mover,...args);
  const command=list(existing)[0].closeWithReason;
  assert.deepEqual(command,['files','close',first.id,'--reason']);
  await assert.rejects(ask(existing,...command.slice(1)),/reason/);
  assert.equal(list(existing)[0].id,first.id);
  await ask(existing,...command.slice(1),reason);
  const seen=await preview();
  assert.equal(seen.lastFileClosure.reason,reason);
  assert.equal(seen.canRequest,true);
  assert.equal((await preview('stranger')).lastFileClosure,undefined);
  assert.equal((await preview(mover,'Assets/Other.shader')).lastFileClosure,undefined);
  const repeat=await ask(mover,'claim',side,'--tag','other-task','--lines','4,6',file);
  assert.equal(repeat.state,'pending');
  assert.equal(repeat.lastFileClosure.id,first.id);
  assert.equal(list(existing)[0].lastFileClosure,undefined);
  assert.equal(db.sql('SELECT body FROM file_sections').get().body.includes(reason),false);
  await ask(mover,'close',repeat.id,'--reason','cancelled by requester');
  const later=await ask(mover,...args);
  assert.equal(later.lastFileClosure.id,first.id);
  await ask(existing,'close',later.id,'--reason','verified');
  assert.equal((await preview()).lastFileClosure.id,later.id);
  f.now+=86400000;
  assert.equal((await preview()).lastFileClosure,undefined);
});

test('closing and saving a note are atomic, bounded and compatible with an older read-only queue',async t=>{
  const {db,ask,list,now}=await fixture(t);
  const {id}=await ask(mover,...args);
  db.db.exec("CREATE TRIGGER denied BEFORE INSERT ON section_closures BEGIN SELECT RAISE(ABORT,'refused'); END");
  await assert.rejects(ask(existing,'close',id,'--reason','merged'),/refused/);
  assert.equal(list(mover)[0].id,id);
  db.db.exec('DROP TRIGGER denied');
  for(let i=0;i<65;i++){
    const item=i?await ask(mover,...args):{id};
    await ask(existing,'close',item.id,'--reason','done '+i);
  }
  const notes=closedSections(db,mover,now);
  assert.equal(notes.length,64);
  assert.equal(notes[0].reason,'done 64');
  assert.ok(!notes.some(n=>n.id===id));
  db.db.exec('DROP TABLE section_closures');
  assert.deepEqual(closedSections(db,mover,now),[]);
});

for(const mode of ['pending','changed own line','existing','no owner','overlap','bad syntax','untracked'])
test('files claim --lines requests independent sections without acquiring the file: '+mode,async t=>{
  const {db,source,ask,files,list}=await fixture(t);
  const claimant=await fileCommand(db,roots,mover,['claim',side,'--tag','two-edits',file]);
  assert.equal(claimant.conflicts.length,1);
  const check=await fileCommand(db,roots,mover,['check',side,file]);
  const [hint]=claimant.sectionOptions;
  assert.deepEqual(hint.preview,['files','lines',side,file,'<lines>']);
  assert.equal(check.sectionOptions[0].request.at(-1),file);
  assert.deepEqual(hint.request,['files','claim',side,'--tag','two-edits','--lines','<lines>',file]);
  const request=hint.request.slice(1);
  request[5]=mode==='changed own line'?'2':mode==='bad syntax'?'6,4':'4,6';
  if(mode==='untracked'){source.original=null;source.base=null;}
  if(mode==='existing'){source.bytes=edited;request.push('--existing');}
  if(mode==='overlap')await ask('third',...args);
  if(mode==='no owner')await files(existing,'release');
  const before=list(mover);
  if(!['pending','existing'].includes(mode)){
    await assert.rejects(ask(mover,...request),/split|owner|Overlapping|ordered|lines/);
    assert.deepEqual(list(mover),before);
  }else{
    const item=await ask(mover,...request);
    assert.equal(item.state,'pending');
    assert.equal(item.route,'split');
    assert.equal(list(existing)[0].awaitingMe,true);
    assert.equal((await ask(existing,'accept',item.id)).state,'accepted');
    source.bytes=edited;
    assert.equal((await ask(mover,'review',item.id)).expected,expected);
  }
  assert.deepEqual(db.sql('SELECT owner FROM file_claims').all().map(c=>c.owner),mode==='no owner'?[]:[existing]);
  assert.equal(db.list().length,0);
});

test('ordinary sections reject shifted duplicates but allow a distinct HEAD line before the first owner replies',async t=>{
  const {ask,source,db,list}=await fixture(t);
  const first=await ask(mover,'propose',side,file,'4','--tag','first');
  source.bytes=Buffer.from('extra line\n'+work.toString().slice(1));
  await assert.rejects(ask('second','claim',side,'--tag','same','--lines','5',file),/Overlapping/);
  const other=await ask('second','claim',side,'--tag','other','--lines','7',file);
  assert.equal(first.mapping[0].baseLine,3);
  assert.equal(other.mapping[0].baseLine,5);
  assert.equal((await ask(existing,'accept',other.id)).state,'accepted');
  assert.equal(list(existing).find(p=>p.id===first.id).state,'pending');
  assert.equal(db.list().length,0);
});


// Sparse worktree changes can span far more cells than the edit path
// needs. Compare every range (including tie breaking) to the full matrix.
test('bounded line alignment agrees with the full matrix on sparse edits with repeated rows',()=>{
  let seed=7;
  const draw=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%n;};
  let verified=0;
  for(let i=0;i<240;i++){
    const a=Array.from({length:90+draw(70)},()=>draw(8)),b=a.slice();
    b[0]=10;
    b[b.length-1]=11;
    for(let k=0;k<i%12;k++)b.splice(1+draw(b.length-2),draw(3),...Array.from({length:draw(3)},()=>draw(8)));
    if(i%2){a.reverse();b.reverse();}
    const budget={cells:7600,narrow:true};
    assert.equal(lineChanges(a,b,{cells:budget.cells}).mode,'enclosing');
    const narrow=lineChanges(a,b,budget);
    assert.ok(budget.cells>=0);
    if(narrow.mode==='enclosing')continue;
    assert.deepEqual(narrow,lineChanges(a,b,{cells:100000}));
    verified++;
  }
  assert.ok(verified>=150,'Insufficient exact samples: '+verified);
});

for(const mode of ['recheck','new','existing','duplicate','deleted','rewrite']){
  test('large disjoint edits with insertion and deletion preserve exact section ownership: '+mode,async t=>{
    const {source,ask,db,read}=await fixture(t);
    const rows=Array.from({length:2523},(_,i)=>i%9?'entry '+(i+1):'}');
    rows[1190]='first target';
    rows[2146]='last target';
    const original=encode(rows),originalWork=rows.slice(),late=mode==='existing';
    if(late)originalWork[2146]='approved existing';
    Object.assign(source,{base:blob(original),original,bytes:encode(originalWork,'\r\n'),binding:'a'.repeat(64),commit:'1'.repeat(40)});
    const flags=late?['--existing']:[];
    const before=late?'2147':'1191,2147',after=late?'2148':'1191,2148';
    const claim=selection=>ask(mover,'claim',side,'--tag','split','--lines',selection,file,...flags);
    const request=mode==='new'?null:await claim(before);
    const work=originalWork.slice();
    for(const n of [385,1403,1417,1438,2189,2191,2207])work[n-1]='updated '+n;
    work.splice(2205,1);
    work.splice(2195,0,'new one','new two');
    work.splice(1438,0,'between');
    if(mode==='duplicate')work[1777]=work[2147];
    if(mode==='deleted')work.splice(2147,1);
    if(mode==='rewrite')work.fill('unrelated replacement',100,2300);
    source.bytes=encode(work,'\r\n');
    if(mode==='new'){
      const preview=await linePreview(db,mover,await inspectLines(roots,[side,file,after],read));
      assert.equal(preview.route,'split');
      const next=await claim(after);
      assert.deepEqual(next.mapping.map(m=>m.baseLine),[1191,2147]);
      assert.equal((await ask(existing,'accept',next.id)).state,'accepted');
      return;
    }
    const stored=()=>db.sql('SELECT body FROM file_sections WHERE id=?').get(request.id).body;
    const prior=stored();
    const {checked,conflicts}=await ask(existing,'recheck',request.id);
    if(['duplicate','deleted','rewrite'].includes(mode)){
      assert.equal(stored(),prior);
      assert.equal(checked.length,0);
      const [conflict]=conflicts;
      assert.equal(conflict.side,side);
      assert.equal(conflict.path,file);
      assert.equal(conflict.baseLine,mode==='rewrite'?1191:2147);
      assert.match(conflict.reason,mode==='duplicate'?/repeated/:mode==='deleted'?/deleted/:/budget/);
      if(mode==='duplicate')assert.match(conflict.reason,/files lines.*exact replacement rows.*comma-separated/);
      if(mode==='rewrite'){
        const preview=await linePreview(db,'third',await inspectLines(roots,[side,file,after],read));
        assert.deepEqual(preview.blockedLines,[1191,2148]);
        await assert.rejects(claim(after),/alignment-limit.*project.*1191,2148/);
      }
      return;
    }
    assert.deepEqual(conflicts,[]);
    assert.equal(checked[0].id,request.id);
    assert.equal(checked[0].state,'pending');
    assert.equal(checked[0].expires,request.expires);
    assert.equal(checked[0].selection,after);
    assert.deepEqual(checked[0].accepted,[]);
    assert.equal((await ask(existing,'accept',request.id)).state,'accepted');
    if(late)assert.equal((await ask(mover,'review',request.id)).expected,blob(encode(originalWork)));
  });
}

// Reproduce a reservation on an older Git file. The original pending or
// accepted record is evidence, never a candidate for an automatic rewrite.
async function crossed(t,{oldLines='63-65',state='accepted',change=()=>{},oldChange=()=>{}}={}){
  const f=await fixture(t),{db,source,ask}=f;
  const initial=Array.from({length:180},(_,i)=>i%4===3?'':'entry '+(i+1));
  initial[171]='independent';
  oldChange(initial);
  const original=encode(initial);
  Object.assign(source,{original,bytes:encode(initial,'\r\n'),base:blob(original),commit:'1'.repeat(40),
    binding:'b'.repeat(64),meta:null});
  const first=await ask('first','propose',side,file,oldLines,'--tag','earlier');
  if(state!=='pending')await ask(existing,'accept',first.id);
  const saved=()=>db.sql('SELECT body FROM file_sections WHERE id=?').get(first.id)?.body;
  const prior=saved();
  const now=initial.slice();
  now[22]='committed elsewhere';
  change(now);
  const current=encode(now);
  let reads=0;
  Object.assign(source,{original:current,bytes:encode(now,'\r\n'),base:blob(current),commit:'2'.repeat(40),
    history:async item=>{
      assert.equal(db.db.isTransaction,false);
      assert.equal(item.base,first.base);
      reads++;
      return original;
    }});
  const preview=async (lines,...flags)=>linePreview(db,mover,await inspectLines(roots,[side,file,lines,...flags],f.read),()=>f.now);
  const request=(lines,...flags)=>ask(mover,'claim',side,'--tag','new','--lines',lines,file,...flags);
  return {...f,first,initial,now,prior,saved,preview,request,reads:()=>reads};
}

for(const state of ['pending','accepted'])test('another Git base does not lock unrelated document lines: '+state,async t=>{
  const {source,first,now,ask,preview,request,prior,saved,db}=await crossed(t,{state});
  const work=now.slice();
  work[22]='another change';
  work[62]='first edit';
  work[64]='second edit';
  source.bytes=encode(work,'\r\n');
  const ok=await preview('172');
  assert.equal(ok.route,'split');
  assert.equal(ok.canRequest,true);
  assert.deepEqual(ok.mappedSections,[{id:first.id,from:first.base,to:source.base,
    mapping:[{baseLine:63},{baseLine:64},{baseLine:65}]}]);
  for(const args of [['64'],['63','--existing'],['65','--existing']]){
    const blocked=await preview(...args);
    assert.equal(blocked.canRequest,false);
    assert.equal(blocked.route,'blocked');
    assert.equal(blocked.reason,'overlap');
    assert.equal(blocked.conflicts[0].id,first.id);
    await assert.rejects(request(...args),e=>e.message===blocked.conflicts[0].message);
  }
  const next=await request('172');
  assert.equal(next.state,'pending');
  assert.deepEqual(next.mappedSections,ok.mappedSections);
  assert.equal((await ask(existing,'accept',next.id)).state,'accepted');
  work[171]='requested change';
  source.bytes=encode(work,'\r\n');
  const reviewed=await ask(mover,'review',next.id);
  const projected=now.slice();
  projected[171]=work[171];
  assert.equal(reviewed.expected,blob(encode(projected)));
  assert.equal(saved(),prior);
  assert.doesNotMatch(JSON.stringify(db.sql('SELECT body FROM file_sections').all()),/first edit|committed elsewhere|requested change/);
  if(state==='pending')await assert.rejects(ask(existing,'accept',first.id),/Git file object changed/);
  else await assert.rejects(ask('first','review',first.id));
  assert.equal(saved(),prior);
  assert.equal(db.list().length,0);
});

for(const mode of ['insert','delete','anchor','old deletion','new anchor','pending recheck','existing']){
  test('cross-base shifts keep repository lines and reserved flanks separate from working positions: '+mode,async t=>{
    const oldLines=mode==='anchor'?'after:64+2':mode==='old deletion'?'after:62-2':'63-65';
    const shift=mode==='delete'?-1:3;
    const {ask,now,source,request,preview,saved,prior}=await crossed(t,{oldLines,
      change:rows=>shift<0?rows.splice(4,1):rows.splice(4,0,'new one','new two','new three')});
    const edited=['working row',...now];
    if(mode==='existing')edited[172+shift]='requested change';
    source.bytes=encode(edited,'\r\n');
    const collision=mode==='new anchor'?'after:'+(61+shift+1)+'+1':String((oldLines.startsWith('after:')?66:63)+shift+1);
    const blocked=await preview(collision);
    assert.equal(blocked.reason,'overlap');
    const mapped=blocked.mappedSections[0].mapping[0];
    assert.equal(mapped.baseLine??mapped.baseAfter,(mode==='anchor'?64:mode==='old deletion'?62:63)+shift);
    await assert.rejects(request(collision),e=>e.message===blocked.conflicts[0].message);
    const lines=mode==='new anchor'?'after:150+2':String(172+shift+1);
    const next=await request(lines,...(mode==='existing'?['--existing']:[]));
    if(mode==='pending recheck'){
      source.bytes=encode(['extra',...edited],'\r\n');
      const checked=await ask(mover,'recheck',next.id);
      assert.deepEqual(checked.conflicts,[]);
      assert.equal(checked.checked[0].selection,String(172+shift+2));
    }
    assert.equal((await ask(existing,'accept',next.id)).state,'accepted');
    assert.equal(saved(),prior);
  });
}


for(const [mode,reason] of [
  ['target','changed-range'],['inner insertion','changed-range'],['deleted','changed-range'],
  ['repeated','ambiguous-range'],['formerly repeated','ambiguous-range'],['moved','ambiguous-range'],
  ['ending','changed-range'],['anchor touched','changed-range'],['duplicate flank','anchor-context'],
  ['metadata','metadata'],['file mode','metadata'],['binding','binding'],['missing','missing-base'],
  ['wrong object','missing-base']
])test('unproven disjointness reports the same actionable reason at preview and registration: '+mode,async t=>{
  const anchor=mode==='anchor touched'||mode==='duplicate flank';
  const {source,preview,request,first,prior,saved,db}=await crossed(t,{
    oldLines:anchor?'after:64+2':'63-65',
    oldChange:rows=>{if(mode==='formerly repeated')rows[10]=rows[62];},
    change:rows=>{
      if(mode==='target')rows[62]='changed';
      if(mode==='inner insertion')rows.splice(63,0,'inside');
      if(mode==='deleted')rows.splice(64,1);
      if(mode==='repeated')rows[10]=rows[62];
      if(mode==='formerly repeated')rows[10]='other';
      if(mode==='moved')rows.splice(62,0,rows.splice(70,1)[0]);
      if(mode==='anchor touched')rows[66]='changed';
      if(mode==='duplicate flank')rows.splice(11,3,...rows.slice(61,64));
    }});
  if(mode==='ending'){
    source.original=Buffer.from(source.original.toString().replace('entry 63\n','entry 63\r\n'));
    source.base=blob(source.original);
  }
  if(mode==='metadata')source.meta='unexpected';
  if(mode==='file mode')source.mode='100755';
  if(mode==='binding')source.binding='c'.repeat(64);
  if(mode==='missing')source.history=async()=>{throw Error('private path');};
  if(mode==='wrong object')source.history=async()=>source.original;
  const result=await preview('150');
  assert.equal(result.canRequest,false);
  assert.equal(result.route,'blocked');
  assert.equal(result.reason,reason);
  const [conflict]=result.conflicts;
  assert.equal(conflict.id,first.id);
  assert.match(conflict.message,/earlier.*files check/);
  assert.doesNotMatch(conflict.message,/private path/);
  await assert.rejects(request('150'),e=>e.message===conflict.message);
  assert.equal(saved(),prior);
  assert.equal(db.sql('SELECT count(*) AS n FROM file_sections').get().n,1);
});

for(const mode of ['new overlap','new old base','closed','source','recheck','approval','unrelated']){
  test('a stalled historical reader holds no queue lock and rechecks the live reservation set: '+mode,async t=>{
    const {source,first,initial,now,ask,request,db,files}=await crossed(t);
    const next=['approval','recheck'].includes(mode)?await request('172'):undefined;
    const read=source.history,arrived=Promise.withResolvers(),release=Promise.withResolvers();
    source.history=async item=>{
      arrived.resolve();
      await release.promise;
      return read(item);
    };
    const pending=mode==='approval'?ask(existing,'accept',next.id):
      mode==='recheck'?ask(mover,'recheck',next.id):request('172');
    await arrived.promise;
    assert.equal(db.db.isTransaction,false);
    source.history=read;
    const independent=await fileCommand(db,roots,'independent',['claim',side,'Assets/Unrelated.cs']);
    assert.equal(independent.conflicts.length,0);
    if(mode==='new overlap')await ask('third','propose',side,file,'172','--tag','later');
    if(mode==='new old base'){
      const original=encode(initial);
      await sectionCommand(db,roots,'third',['propose',side,file,'172','--tag','late'],{
        read:async()=>({...source,original,bytes:original,base:first.base,commit:first.commit})});
    }
    if(mode==='source'||mode==='recheck'){
      const changed=now.slice();
      changed[120]='concurrent edit';
      source.bytes=encode(changed,'\r\n');
    }
    if(mode==='closed')await ask('first','close',first.id);
    if(mode==='approval')await files('new-owner','share');
    release.resolve();
    if(mode==='new overlap')await assert.rejects(pending,/Overlapping.*later/);
    else if(mode==='new old base')await assert.rejects(pending,/section-race.*late/);
    else if(mode==='source')await assert.rejects(pending,/changed during comparison/);
    else if(mode==='recheck')assert.match((await pending).conflicts[0].reason,/changed during comparison/);
    else if(mode==='approval')await assert.rejects(pending,/owners changed/);
    else{
      const result=await pending;
      assert.equal(result.state,'pending');
      assert.equal(result.mappedSections.length,mode==='closed'?0:1);
    }
    if(next)assert.equal(JSON.parse(db.sql('SELECT body FROM file_sections WHERE id=?').get(next.id).body).state,'pending');
  });
}

test('preview releases the snapshot during history reads and picks up a new overlap before returning',async t=>{
  const {db,source,read,ask,request}=await crossed(t);
  const history=source.history,ready=Promise.withResolvers(),release=Promise.withResolvers();
  let samples=0;
  const store={snapshot:fn=>db.transaction(()=>{samples++;return fn(db);})};
  source.history=async item=>{
    assert.equal(db.db.isTransaction,false);
    ready.resolve();
    await release.promise;
    return history(item);
  };
  const waiting=linePreview(store,mover,await inspectLines(roots,[side,file,'172'],read));
  await ready.promise;
  source.history=history;
  const late=await ask('third','propose',side,file,'172','--tag','during-preview');
  release.resolve();
  const result=await waiting;
  assert.equal(samples,2);
  assert.equal(result.reason,'overlap');
  assert.equal(result.conflicts[0].id,late.id);
  await assert.rejects(request('172'),e=>e.message===result.conflicts[0].message);
});

test('preview and registration require another owner and reject a duplicate application',async t=>{
  const {files,preview,request}=await crossed(t);
  const next=await request('172');
  const duplicate=await preview('145');
  assert.equal(duplicate.reason,'existing-request');
  assert.equal(duplicate.conflicts[0].id,next.id);
  await assert.rejects(request('145'),e=>e.message===duplicate.conflicts[0].message);
  await files(existing,'release');
  const unowned=await preview('145');
  assert.equal(unowned.reason,'missing-owner');
  await assert.rejects(request('145'),e=>e.message===unowned.conflicts[0].message);
});

test('compare a shared historical object once per preview or claim, without retaining the proof',async t=>{
  const {db,initial,source,first,reads,preview,request}=await crossed(t);
  const original=encode(initial);
  await sectionCommand(db,roots,'third',['propose',side,file,'146','--tag','second'],{
    read:async()=>({...source,original,bytes:original,base:first.base,commit:first.commit})});
  const result=await preview('172');
  assert.equal(result.mappedSections.length,2);
  assert.equal(reads(),1);
  assert.deepEqual((await request('172')).mappedSections,result.mappedSections);
  assert.equal(reads(),2);
  assert.doesNotMatch(JSON.stringify(db.sql('SELECT body FROM file_sections').all()),/mappedSections/);
});

test('a same-base conflict blocks preview without opening Git history',async t=>{
  const {ask,db,source,read}=await fixture(t);
  await ask('another',...args);
  source.history=async()=>assert.fail('no new Git reads for a shared base');
  const result=await linePreview(db,mover,await inspectLines(roots,plan,read));
  assert.equal(result.route,'blocked');
  assert.equal(result.reason,'overlap');
  await assert.rejects(ask(mover,...args),e=>e.message===result.conflicts[0].message);
});

for(const late of [false,true])test('a tracked replacement is projected on HEAD without the other edits, existing = '+late,async t=>{
  const {source,ask,list,publish,stage,commit,db,read}=await fixture(t);
  if(late)source.bytes=edited;
  const flags=late?['--existing']:[];
  const preview=await linePreview(db,mover,await inspectLines(roots,[...plan,...flags],read));
  assert.equal(preview.route,'split');
  assert.deepEqual(preview.mapping.map(m=>[m.line,m.baseLine]),[[4,3],[6,5]]);
  assert.equal(preview.owners[0].owner,existing);
  assert.deepEqual(list(existing),[]);
  const request=await ask(mover,...args,...flags);
  assert.equal(request.state,'pending');
  assert.equal(list(existing)[0].awaitingMe,true);
  assert.equal(list(mover)[0].mine,true);
  await assert.rejects(ask(mover,'accept',request.id),/participant/);
  await assert.rejects(ask('other','close',request.id),/participant/);
  await assert.rejects(ask(mover,'review',request.id),/accepted/);
  assert.equal((await ask(existing,'accept',request.id)).state,'accepted');
  if(!late)source.bytes=edited;
  const review=await ask(mover,'review',request.id);
  assert.equal(review.expected,expected);
  assert.doesNotMatch(db.sql('SELECT body FROM file_sections').get().body,/new color|old path|new path/);
  const lock=await publish('begin',side);
  const check=['check',lock.id,'--reviewed-shared'];
  stage(blob(edited));
  assert.equal((await publish(...check)).conflicts[0].reason,'section-blob-mismatch');
  stage(expected,file+'.meta');
  assert.equal((await publish(...check)).conflicts[0].reason,'section-blob-mismatch');
  stage(expected);
  assert.equal((await publish('check',lock.id)).conflicts[0].reason,'review-shared-hunks');
  const proof=await publish(...check);
  assert.ok(proof.review);
  commit();
  assert.ok((await publish('verify',lock.id,proof.review,'--reviewed-shared')).verified);
  await publish('release',lock.id);
  await ask(mover,'close',request.id);
  assert.equal(list(existing).length,0);
  assert.equal((await fileCommand(db,roots,existing,[])).claims.length,1);
  assert.deepEqual(db.list(),[]);
});

test('section reads distinguish an unmerged index from another publisher staging this path',()=>{
  const entry=(body,stage=0)=>'100644 '+blob(body)+' '+stage+'\t'+file+'\0';
  const check=staged=>checkSectionIndex(file,'100644',blob(head),staged);
  check(entry(head));
  checkSectionIndex(file,null,null,'');
  assert.throws(()=>check(entry(work)),/Staged changes.*publish status.*files review.*--existing/);
  assert.throws(()=>check(''),/Staged deletion/);
  assert.throws(()=>checkSectionIndex(file,null,null,entry(work)),/Staged addition/);
  for(const staged of [entry(head,1)+entry(work,2)+entry(edited,3),entry(work,2),entry(edited,3)])
    assert.throws(()=>check(staged),/Unmerged index.*conflict resolution/);
});

test('an accepted split survives an unrelated staging interval, a new file base needs fresh approval',async t=>{
  const {db,source,ask,list}=await fixture(t);
  const {id}=await ask(mover,...args);
  await ask(existing,'accept',id);
  source.bytes=edited;
  const read=async()=>{
    checkSectionIndex(file,source.mode,source.base,'100644 '+blob(work)+' 0\t'+file+'\0');
    return source;
  };
  await assert.rejects(sectionCommand(db,roots,mover,['review',id],{read}),/Staged changes/);
  assert.equal(list(mover)[0].state,'accepted');
  source.original=work;
  source.base=blob(work);
  await assert.rejects(ask(mover,'review',id),/Git file object changed.*--existing/);
  assert.equal(list(mover)[0].state,'accepted');
  await ask(mover,'close',id);
  const next=await ask(mover,...args,'--existing');
  await ask(existing,'accept',next.id);
  assert.equal((await ask(mover,'review',next.id)).expected,blob(edited));
});

test('untracked files and their sidecars remain with the original owner, even after explicit acknowledgment',async t=>{
  const {source,ask,publish,stage}=await fixture(t);
  source.base=source.mode=source.original=null;
  await assert.rejects(ask(mover,...args,'--existing'),/one-for-one/);
  const request=await ask(mover,...args);
  assert.equal(request.reason,'untracked');
  assert.equal(request.route,'owner');
  const ack=await ask(existing,'accept',request.id);
  assert.equal(ack.state,'assigned');
  await assert.rejects(ask(mover,'review',request.id),/accepted/);
  const {id}=await publish('begin',side);
  for(const target of [file,file+'.meta']){
    stage(blob(work),target);
    const result=await publish('check',id,'--reviewed-shared');
    assert.equal(result.conflicts[0].reason,'handoff-to-file-owner');
    assert.equal(result.review,undefined);
  }
});

test('unrelated edits, inserted lines, metadata and base changes defeat the projected commit',async t=>{
  const {source,ask,read}=await fixture(t);
  assert.equal((await inspectLines(roots,[side,file,'2'],read)).route,'owner');
  await assert.rejects(ask(mover,'propose',side,file,'2','--tag','mine','--existing'),/one-for-one/);
  source.bytes=Buffer.from(edited.toString().replace('stable\r\n','stable\r\ninserted\r\n'));
  assert.equal((await inspectLines(roots,[side,file,'5','--existing'],read)).route,'owner');
  source.bytes=work;
  const {id}=await ask(mover,...args);
  source.bytes=edited;
  await assert.rejects(ask(existing,'accept',id),/changed/);
  source.bytes=work;
  await ask(existing,'accept',id);
  await assert.rejects(ask(mover,'review',id),/No change/);
  for(const change of [{meta:'b'},{base:'9'.repeat(40)},
    {bytes:Buffer.from(edited.toString().replace('new color','my color'))},
    {bytes:Buffer.from(edited.toString().replaceAll('\r\n','\n'))},
    {bytes:Buffer.concat([edited,Buffer.from('extra\n')])}]){
    const initial={...source};
    Object.assign(source,{bytes:edited},change);
    await assert.rejects(ask(mover,'review',id),/changed/);
    Object.assign(source,initial);
  }
});

test('acceptance is unanimous, expires with the earliest owner and rechecks coverage after a suspended Git read',async t=>{
  const f=await fixture(t),{ask,files,list,db}=f;
  await files('second','share');
  const {id,expires}=await ask(mover,...args);
  assert.equal((await ask(existing,'accept',id)).state,'pending');
  const paused=Promise.withResolvers(),resume=Promise.withResolvers();
  f.read=async()=>{paused.resolve();await resume.promise;return f.source;};
  const delayed=ask('second','accept',id);
  await paused.promise;
  try{
    assert.equal(db.db.isTransaction,false);
    await files('third','share');
    assert.equal(list(mover)[0].state,'recheck-owners');
    const ticket=db.create({kind:'compile',mask:1,token:'token',version:null});
    db.register(ticket,'token');
    assert.ok(db.claim(ticket,'token'));
  }finally{resume.resolve();}
  await assert.rejects(delayed,/owners changed/);
  f.now=expires;
  assert.deepEqual(list(existing),[]);
  await assert.rejects(ask(mover,'close',id),/expired/);
});

test('line requests reject ambiguous or unsafe selections, unknown or unregistered owners and binary data',async t=>{
  const {ask,read,files,source}=await fixture(t);
  for(const selection of ['0','-1','2,1','1,1','1-129','3-2','1,3-4,4','8','a']){
    await assert.rejects(inspectLines(roots,[side,file,selection],read));
  }
  for(const name of ['../file','Assets/link/../A.cs','Assets/X.meta','Assets/a.cs:alt','Assets/*.cs'])
    await assert.rejects(inspectLines(roots,[side,name,'1'],read));
  await assert.rejects(inspectLines(roots,['both',file,'1'],read));
  await files(existing,'release');
  await assert.rejects(ask(mover,...args),/owners/);
  source.bytes=Buffer.from([0,1]);
  await assert.rejects(inspectLines(roots,plan,read),/UTF-8/);
});


const beforeGaps='after:6+2,after:16-2,after:25+1';
const afterGaps='after:6+2,after:18-2,after:25+1';
const textRows=Array.from({length:32},(_,i)=>'base '+(i+1));
const encode=(rows,eol='\n')=>Buffer.from('\uFEFF'+rows.join(eol)+eol);
function applyGaps(rows){
  const result=rows.slice();
  result.splice(25,0,'added three');
  result.splice(16,2);
  result.splice(6,0,'added one','added two');
  return result;
}

const mixedBefore='4-5,after:5+2,10,after:15-2,18,after:23+1';
const mixedAfter='4-5,after:5+2,12,after:17-2,18,after:23+1';
function editMixed(rows){
  const out=rows.slice();
  for(const index of [3,4,9,17])out[index]='replacement '+index;
  out.splice(23,0,'new last');
  out.splice(15,2);
  out.splice(5,0,'new first','new second');
  return out;
}
for(const late of [false,true])
test('one mixed request projects replacements, adjacent inserts, deletes and both publication orders, late='+late,async t=>{
  const {source,ask,read,db}=await fixture(t),original=encode(textRows),other=textRows.slice();
  other[29]='owner';
  const updated=encode(editMixed(other),'\r\n'),ownerOnly=encode(other);
  Object.assign(source,{original,base:blob(original),commit:'1'.repeat(40),history:async()=>original,
    binding:'a'.repeat(64),bytes:late?updated:encode(other,'\r\n')});
  const choose=late?mixedAfter:mixedBefore,flags=late?['--existing']:[];
  const preview=await inspectLines(roots,[side,file,choose,...flags],read);
  assert.equal(preview.mixed,true);
  assert.equal(preview.route,'split');
  assert.deepEqual(preview.mapping.map(m=>m.baseAfter),[3,5,9,15,17,23]);
  const {id}=await ask(mover,'claim',side,'--tag','mixed','--lines',choose,file,...flags);
  if(!late)await assert.rejects(ask('third','propose',side,file,'4','--tag','clash'),/Overlapping/);
  await ask(existing,'accept',id);
  source.bytes=updated;
  const reviewed=await ask(mover,'review',id);
  assert.equal(reviewed.selection,mixedAfter);
  assert.equal(reviewed.expected,blob(encode(editMixed(textRows))));
  assert.equal((await ask(mover,'recheck',id)).checked[0].expected,reviewed.expected);
  const split=await ask(existing,'separate',id);
  assert.equal(split.first.to,blob(ownerOnly));
  assert.equal(split.second.to,blob(encode(editMixed(other))));
  Object.assign(source,{base:blob(ownerOnly),original:ownerOnly,commit:'2'.repeat(40)});
  assert.equal((await ask(mover,'recheck',id)).checked[0].expected,split.second.to);
  assert.doesNotMatch(db.sql('SELECT body FROM file_sections WHERE id=?').get(id).body,/new first|replacement 9/);
});

for(const both of [true,false])
test('mixed anchor failure explains neighboring replacements and only valid standalone previews: '+both,async t=>{
  const {source,db,read}=await fixture(t);
  const current=textRows.slice();
  for(const line of [4,7,11,12,18,19])current[line-1]='edit '+line;
  if(both)current.splice(26,0,'inserted row');
  Object.assign(source,{original:encode(textRows),base:blob(encode(textRows)),commit:'1'.repeat(40),bytes:encode(current)});
  let reads=0;
  await assert.rejects(inspectLines(roots,[side,file,'4,7,12,19,after:26+1','--existing'],async()=>{
    reads++;return read();
  }),error=>{
    assert.match(error.message,/neighboring working lines.*11, 18/);
    assert.match(error.message,/4,7,12,19 --existing/);
    assert.equal(error.message.includes('after:26+1 --existing'),both);
    assert.doesNotMatch(error.message,/inserted row|edit 11/);
    return true;
  });
  assert.equal(reads,1);
  assert.equal(db.sql('SELECT count(*) AS n FROM file_sections').get().n,0);
});

test('mixed preview, pending shift and review preserve every gap and refuse an ambiguous or foreign edit',async t=>{
  const {source,ask,read}=await fixture(t),base=encode(textRows);
  Object.assign(source,{original:base,base:blob(base),commit:'1'.repeat(40),binding:'a'.repeat(64),bytes:base});
  const inspect=part=>inspectLines(roots,[side,file,part],read);
  for(const selection of ['3-8,after:5+1','after:5-1,6','after:4+1,9-6','0,after:3+1',
    '1-128,after:128+1','after:5+1,8,8','after:5+1,7-9,after:8-1','after:6+1,3'])
    await assert.rejects(inspect(selection));
  const choice='9,after:10+1,12,after:21-1';
  const other=textRows.slice();
  for(const line of [9,10,11,12,22]){
    other[line-1]='foreign';
    source.bytes=encode(other);
    await assert.rejects(inspect(choice),/working change|between selected edits/);
    other[line-1]=textRows[line-1];
  }
  source.bytes=base;
  const {id}=await ask(mover,'propose',side,file,choice,'--tag','mixed');
  other.unshift('new owner row');
  source.bytes=encode(other);
  assert.equal((await ask(existing,'recheck',id)).checked[0].selection,'10,after:11+1,13,after:22-1');
  await ask(existing,'accept',id);
  other[9]='replacement one';
  other[12]='replacement two';
  other.splice(22,1);
  other.splice(11,0,'new row');
  source.bytes=encode(other);
  source.bytes=Buffer.from(source.bytes.toString().replace('base 10\n','wander\n'));
  await assert.rejects(ask(mover,'review',id),/between selected edits/);
  source.bytes=encode(other);
  assert.equal((await ask(mover,'review',id)).selection,'10,after:11+1,14,after:23-1');
});

async function anchorFixture(t,existingChange=false){
  const f=await fixture(t),base=encode(textRows);
  const other=textRows.slice();
  other[10]='unrelated uncommitted';
  other[29]='another unrelated line';
  const initial=encode(other,'\r\n'),updated=encode(applyGaps(other),'\r\n');
  const projected=encode(applyGaps(textRows));
  Object.assign(f.source,{commit:'1'.repeat(40),base:blob(base),original:base,bytes:existingChange?updated:initial});
  const flags=existingChange?['--existing']:[];
  const start=()=>f.ask(mover,'propose',side,file,existingChange?afterGaps:beforeGaps,'--tag','anchored',...flags);
  const stage=(to,path=file)=>f.stage(to,path)[0].from=f.source.base;
  const review=async()=>{
    const {id}=await start();
    await f.ask(existing,'accept',id);
    f.source.bytes=updated;
    return f.ask(mover,'review',id);
  };
  return {...f,initial,updated,projected,start,stage,review,fixture:f};
}

for(const late of [false,true])
test('anchored additions and deletions publish only approved bytes across multiple remote gaps, existing = '+late,async t=>{
  const {ask,source,review,projected,db,stage,publish,commit,list,updated}=await anchorFixture(t,late);
  const receipt=await review();
  assert.equal(receipt.route,'split');
  assert.equal(receipt.state,'reviewed');
  assert.equal(receipt.selection,afterGaps);
  assert.deepEqual(receipt.mapping.map(m=>[m.after,m.baseAfter,m.insert,m.remove]),[[6,6,2,0],[18,16,0,2],[25,25,1,0]]);
  assert.equal(receipt.expected,blob(projected));
  assert.notEqual(receipt.expected,blob(updated));
  assert.equal(source.bytes,updated);
  assert.doesNotMatch(db.sql('SELECT body FROM file_sections').get().body,/added one|base 17|unrelated/);
  assert.equal(list(existing)[0].expected,receipt.expected);
  const lock=await publish('begin',side),check=['check',lock.id,'--reviewed-shared'];
  stage(blob(updated));
  assert.equal((await publish(...check)).conflicts[0].reason,'section-blob-mismatch');
  stage(receipt.expected,file+'.meta');
  assert.equal((await publish(...check)).conflicts[0].reason,'section-blob-mismatch');
  stage(receipt.expected);
  assert.equal((await publish('check',lock.id)).conflicts[0].reason,'review-shared-hunks');
  const proof=await publish(...check);
  assert.ok(proof.review);
  commit();
  const verify=['verify',lock.id,proof.review,'--reviewed-shared'];
  assert.ok((await publish(...verify)).verified);
  await ask(mover,'close',receipt.id);
  assert.equal((await publish(...verify)).conflicts[0].reason,'review-mismatch');
  await publish('release',lock.id);
  assert.deepEqual(db.list(),[]);
});

test('anchored split rejects altered context, counts, outside bytes, metadata, file mode and a changed HEAD',async t=>{
  const {ask,start,source,updated,initial}=await anchorFixture(t);
  const {id}=await start();
  source.commit='2'.repeat(40);
  await assert.rejects(ask(existing,'accept',id),/base changed/);
  source.commit='1'.repeat(40);
  await ask(existing,'accept',id);
  const saved={...source,bytes:updated};
  const changed=(from,to)=>({bytes:Buffer.from(updated.toString().replace(from,to))});
  for(const attempt of [{bytes:initial},changed('base 5','different'),changed('unrelated','other'),
    changed('added two\r\n',''),changed('added one\r\n','added one\n'),changed('base 29','extra\r\nbase 29'),
    changed('base 6\r\n','base 6\n'),changed('\uFEFF',''),{meta:'b'},{mode:'100755'},{commit:'9'.repeat(40)}]){
    Object.assign(source,saved,attempt);
    await assert.rejects(ask(mover,'review',id));
  }
  Object.assign(source,saved);
  assert.equal((await ask(mover,'review',id)).state,'reviewed');
});

test('unrelated commits cannot invalidate a bound request, but its metadata, base and worktree still do',async t=>{
  const {ask,start,source,updated,initial,projected}=await anchorFixture(t);
  source.binding='a'.repeat(64);
  const {id}=await start();
  source.commit='2'.repeat(40);
  const saved={...source};
  for(const attempt of [{binding:'b'.repeat(64)},{meta:'b'},{mode:'100755'},{base:'9'.repeat(40)},
    {bytes:Buffer.from(initial.toString().replace('unrelated','unapproved'))}]){
    Object.assign(source,saved,attempt);
    await assert.rejects(ask(existing,'accept',id));
  }
  Object.assign(source,saved);
  assert.equal((await ask(existing,'accept',id)).state,'accepted');
  source.bytes=updated;
  source.commit='3'.repeat(40);
  const result=await ask(mover,'review',id);
  assert.equal(result.expected,blob(projected));
  source.commit='4'.repeat(40);
  assert.equal((await ask(mover,'recheck',id)).checked[0].expected,result.expected);
  source.binding='c'.repeat(64);
  assert.equal((await ask(mover,'recheck',id)).conflicts.length,1);
});

for(const anchored of [false,true])test('independent publication checks the reviewed worktree against the locked repository after an unrelated commit, anchored = '+anchored,async t=>{
  const {db,source,ask,updated}=await (anchored?anchorFixture(t):fixture(t));
  const metadata=Buffer.from('guid: sample');
  const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
  source.meta=digest(metadata);
  source.binding='a'.repeat(64);
  source.commit='1'.repeat(40);
  const {id}=await ask(mover,'propose',side,file,anchored?beforeGaps:plan[2],'--tag','independent');
  await ask(existing,'accept',id);
  source.bytes=anchored?updated:edited;
  const {expected}=await ask(mover,'review',id);
  const target=path.join(roots[side],file),working=new Map([[target,source.bytes],[target+'.meta',metadata]]);
  t.mock.method(fs,'lstatSync',file=>({isFile:()=>working.has(file),nlink:1,size:working.get(file)?.length}));
  t.mock.method(fs.realpathSync,'native',file=>file);
  t.mock.method(fs,'readFileSync',file=>working.get(file));
  const commit='2'.repeat(40),entry={path:file,kind:'M',from:source.base,to:expected,mode:source.mode,fromMode:source.mode};
  const lock={base:[{side,nested:false,head:commit}]},repos=[{side,nested:false,staged:[entry],committed:[entry]}];
  async function conflicts(binding=source.binding,verified=false){
    const proof=await publicationBindings(db,mover,roots,lock,repos,verified,async(root,name,base)=>{
      assert.equal(db.db.isTransaction,false);
      assert.equal(base,commit);
      assert.equal(name,file);
      return binding;
    });
    const issues=[];
    publicationSections(db,mover,[{side,relative:file,entry,commit}],issues,proof);
    return issues.map(i=>i.reason);
  }
  assert.deepEqual(await conflicts(),[]);
  assert.deepEqual(await conflicts(source.binding,true),[]);
  assert.deepEqual(await conflicts('b'.repeat(64)),['section-head-changed']);
  entry.to=source.base;
  assert.deepEqual(await conflicts(),['section-blob-mismatch']);
  entry.to=expected;
  for(const name of working.keys()){
    const saved=working.get(name);
    working.set(name,Buffer.from('different'));
    assert.deepEqual(await conflicts(),['section-head-changed']);
    working.set(name,saved);
  }
});

test('anchor recheck follows shifts without trusting changed context or extending approval',async t=>{
  const {ask,source,updated,review,fixture:f}=await anchorFixture(t);
  const {id,expires,expected}=await review();
  f.now+=1000;
  await f.files(existing,'claim');
  source.bytes=Buffer.from(updated.toString().replace('base 2\r\n','base 2\r\nextra\r\n'));
  const again=await ask(mover,'recheck',id);
  assert.deepEqual(again.checked,[{id,side,path:file,previous:afterGaps,
    selection:'after:7+2,after:19-2,after:26+1',expected,expires}]);
  const valid=source.bytes;
  for(const [a,b] of [['added one','new'],['base 7','changed'],['base 15','changed'],
    ['added one\r\n','added one\n'],['base 19','base 17\r\nbase 18\r\nbase 19']]){
    source.bytes=Buffer.from(valid.toString().replace(a,b));
    assert.equal((await ask(mover,'recheck',id)).conflicts.length,1);
  }
  source.bytes=valid;
  assert.equal((await ask(mover,'recheck',id)).checked[0].expected,expected);
});

test('anchors cannot claim prior changes, cross another anchor, overlap an accepted range or select a repeated block',async t=>{
  const {ask,read,start,source}=await anchorFixture(t);
  const inspect=selection=>inspectLines(roots,[side,file,selection],read);
  for(const bad of ['after:1+0','after:2-0','after:3+129','after:7+1,after:5-2','after:5-2,after:9+1',
    'after:2+1,after:2+2','after:33+1','after:31-2','after:2+1,10','after:10-1','after:20--1',
    'after:0-32','after:1+1,'.repeat(33)+'after:4+1'])await assert.rejects(inspect(bad));
  const request=await start();
  await assert.rejects(ask('other','propose',side,file,'after:7+1','--tag','another'),/Overlapping/);
  await assert.rejects(ask('other','propose',side,file,'16','--tag','another'),/Overlapping/);
  await ask(existing,'close',request.id);
  const repeated=Buffer.from('one\ntwo\nthree\nfour\nfive\nsix\n'.repeat(3));
  Object.assign(source,{base:blob(repeated),original:repeated,bytes:repeated});
  await assert.rejects(inspect('after:3+2'),/Ambiguous/);
  Object.assign(source,{original:null,base:null,mode:null});
  await assert.rejects(inspect('after:3+2'),/tracked/);
});

test('a repeated boundary cannot simulate an existing insertion or deletion in an unchanged file',async t=>{
  const {source,read}=await anchorFixture(t);
  const original=Buffer.from('same\n'.repeat(6)+'different\n');
  Object.assign(source,{original,bytes:original,base:blob(original)});
  for(const step of ['after:0-1','after:0+1'])
    await assert.rejects(inspectLines(roots,[side,file,step,'--existing'],read),/Ambiguous/);
});

async function handoffFixture(t){
  const {Queue}=createStore('unused',3),db=new Queue(':memory:');
  t.after(()=>db.close());
  const roots={left:path.resolve('left'),right:path.resolve('right')},sources=new Map(),ids=[];
  const read=async root=>{
    assert.equal(db.db.isTransaction,false);
    return sources.get(root);
  };
  const ask=(who,...argv)=>sectionCommand(db,roots,who,argv,{read});
  await fileCommand(db,roots,existing,['claim','both',file]);
  const ownerRows=textRows.slice();
  ownerRows[29]='owner';
  for(const [side,root] of Object.entries(roots)){
    const original=encode(textRows),source={original,bytes:encode(ownerRows,'\r\n'),base:blob(original),
      mode:'100644',binding:'b'.repeat(64),commit:'1'.repeat(40),history:async()=>original,meta:'a'};
    sources.set(root,source);
    const {id}=await ask(mover,'propose',side,file,mixedBefore,'--tag','ready');
    ids.push(id);
    await ask(existing,'accept',id);
    Object.assign(source,{original:encode(ownerRows),base:blob(encode(ownerRows)),commit:'2'.repeat(40)});
  }
  const claims=()=>db.sql('SELECT side,owner FROM file_claims ORDER BY side').all().map(c=>[c.side,c.owner]);
  return {db,ask,ids,roots,claims,sources};
}

for(const mode of ['accept','missing','meta','overlap','full','ownership','drift','individual','peer unavailable'])
test('paired split requests and decisions remain atomic: '+mode,async t=>{
  const {db,ask,ids,roots,sources}=await handoffFixture(t);
  for(const id of ids)await ask(mover,'close',id);
  const both=Object.keys(roots);
  const right=sources.get(roots.right);
  right.binding='c'.repeat(64); // Separate repository, identical source.
  right.commit='4'.repeat(40);
  const read=async root=>{assert.equal(db.db.isTransaction,false);return sources.get(root);};
  const preview=()=>sectionPreview(db,roots,mover,['both',file,'4,6'],read);
  const command=['claim','both','--tag','sync','--lines','4,6',file];
  if(mode==='missing')await fileCommand(db,roots,existing,['release','right',file]);
  if(mode==='meta')right.meta='different';
  if(mode==='overlap')await ask('third','propose','right',file,'6','--tag','other');
  if(mode==='full'){
    const expires=Date.now()+60000;
    for(let i=0;i<63;i++)db.sql('INSERT INTO file_sections VALUES(?,?,?,?,?,?)')
      .run('r'+i,'left','assets/other'+i,'other',expires,'{}');
  }
  if(mode==='meta'){
    const view=await preview();
    assert.equal(view.canRequest,false);
    assert.equal(view.reason,'pair-mismatch');
    assert.match(view.differences[0],/working \.meta.*left.*right/);
    assert.equal(view.sides.length,2);
    await assert.rejects(ask(mover,...command),/identical.*working \.meta/);
    assert.equal(sectionList(db,mover).length,0);
    return;
  }
  const seen=await preview();
  if(['missing','overlap','full'].includes(mode)){
    assert.equal(seen.canRequest,false);
    await assert.rejects(ask(mover,...command),/owners|Overlapping|outstanding/);
    assert.equal(db.sql('SELECT COUNT(*) AS n FROM file_sections WHERE requester=?').get(mover).n,0);
    return;
  }
  assert.equal(seen.canRequest,true);
  const conflicts=await fileCommand(db,roots,mover,['claim','both','--tag','sync',file]);
  assert.deepEqual(conflicts.pairedOptions[0].request.slice(1).map(x=>x==='<lines>'?'4,6':x),command);
  const result=await ask(mover,...command);
  const pair=result.sections.map(s=>s.id);
  assert.deepEqual(result.recheck,['files','recheck',...pair]);
  assert.ok(result.pair&&result.sections.every(s=>s.state==='pending'&&s.pair===result.pair));
  const pending=()=>pendingSections(db,existing,both);
  assert.deepEqual(pending()[0].paired.accept,['files','accept',...pair]);
  assert.match(sectionReminder(pending()),/paired review/);
  assert.equal(pendingSections(db,'other',both),undefined);
  if(mode==='individual'){
    await ask(existing,'accept',pair[0]);
    assert.equal(pending().length,1);
    assert.equal(pending()[0].paired,undefined);
    return;
  }
  if(mode==='ownership')db.sql("UPDATE file_claims SET expires=expires+1 WHERE side='right'").run();
  if(mode==='drift')right.bytes=Buffer.from('changed');
  if(mode==='peer unavailable')await ask(mover,'close',pair[1]);
  if(mode!=='accept'){
    await assert.rejects(ask(existing,'accept',...pair),/changed|closed|expired/);
    assert.equal(sectionList(db,mover).find(s=>s.side==='left').state,'pending');
    return;
  }
  await assert.rejects(ask(mover,'accept',...pair),/participant/);
  await assert.rejects(ask(existing,'accept',pair[0],pair[0]),/paired request/);
  const receipt=await ask(existing,'accept',...pair);
  assert.deepEqual(receipt.sections.map(s=>s.state),['accepted','accepted']);
  assert.equal(pending(),undefined);
  assert.equal(db.sql('SELECT COUNT(*) AS n FROM jobs').get().n,0);
});

test('paired anchors retain exact local metadata when only standard C# checkout endings differ',async t=>{
  const {db,ask,roots,sources}=await handoffFixture(t);
  const source='Assets/Shared/Diagnostic.cs',selection='after:516+8';
  const base=Array.from({length:540},(_,n)=>'row '+n);
  const work=['other 1','other 2','other 3','other 4',...base];
  const lf=Buffer.from('fileFormatVersion: 2\nguid: '+'a'.repeat(32)+'\n');
  const crlf=Buffer.from(lf.toString().replaceAll('\n','\r\n'));
  const sha=b=>createHash('sha256').update(b).digest('hex');
  const tracked=blob(lf);
  const proof=bytes=>scriptMetaEol(source,bytes,tracked);
  for(const invalid of [lf.subarray(0,-1),Buffer.from(lf.toString().replace('a'.repeat(32),'b'.repeat(32))),
    Buffer.from(lf.toString().replace('2\n','2\r\n')),Buffer.concat([lf,Buffer.from('other: {}\n')]),null])
    assert.equal(proof(invalid),undefined);
  assert.equal(scriptMetaEol(file,lf,tracked),undefined);
  assert.equal(scriptMetaEol(source,lf,undefined),undefined);
  const first=sources.get(roots.left),second=sources.get(roots.right);
  let staged=false;
  for(const [s,meta] of [[first,crlf],[second,lf]]){
    Object.assign(s,{bytes:encode(work),original:encode(base),base:blob(encode(base)),meta:sha(meta),metaEol:proof(meta)});
    s.refresh=async check=>{
      assert.equal(db.db.isTransaction,false);
      assert.equal(check,true);
      if(staged&&s===second)throw Error('Staged or unmerged metadata.');
      return s;
    };
  }
  second.binding='c'.repeat(64);
  await fileCommand(db,roots,existing,['claim','both',source]);
  const preview=()=>sectionPreview(db,roots,mover,['both',source,selection],async root=>sources.get(root));
  const propose=()=>ask(mover,'claim','both','--tag','sync','--lines',selection,source);
  const observed=await preview();
  assert.equal(observed.canRequest,true);
  assert.deepEqual(observed.sides.map(s=>[s.metaEol.ending,s.mapping[0].baseAfter]),[['CRLF',512],['LF',512]]);
  assert.doesNotMatch(JSON.stringify(observed),/guid:|row 512/);
  staged=true;
  await assert.rejects(propose(),/right.*Staged/);
  staged=false;
  const pair=(await propose()).sections.map(s=>s.id);
  assert.deepEqual(pendingSections(db,existing,Object.keys(roots))[0].paired.accept,['files','accept',...pair]);
  first.meta=sha(lf);
  await assert.rejects(ask(existing,'accept',...pair),/Working metadata changed/);
  first.meta=sha(crlf);
  staged=true;
  await assert.rejects(ask(existing,'accept',...pair),/right.*Staged/);
  staged=false;
  const answer=await ask(existing,'accept',...pair);
  assert.deepEqual(answer.sections.map(s=>s.meta),[sha(crlf),sha(lf)]);
  work.splice(516,0,...Array.from({length:8},(_,n)=>'insert '+n));
  first.bytes=second.bytes=encode(work);
  const a=await ask(mover,'review',pair[0]),b=await ask(mover,'review',pair[1]);
  assert.equal(a.expected,b.expected);
  assert.equal(db.list().length,0);
});

test('publish cleanup suggests paired handoff, returns only the original claims and leaves adoption to the requester',async t=>{
  const {db,ask,ids,roots,claims}=await handoffFixture(t);
  const live=claims();
  t.mock.method(fs,'lstatSync',name=>{
    if(name.endsWith(path.sep+'.git'))return {isDirectory:()=>true};
  });
  const retained=run=>retainedClaims(db,roots,existing,Object.keys(roots),run);
  const clean=async()=>({stdout:''});
  const review=await retained(clean);
  assert.deepEqual(review.handoffs,[{path:file,requester:mover,tag:'ready',roles:['left','right'],
    command:['files','handoff',...ids]}]);
  assert.equal((await retained(async()=>({stdout:' M '+file+'.meta\0'}))).handoffs,undefined);
  assert.deepEqual(claims(),live);
  const receipt=await ask(existing,...review.handoffs[0].command.slice(1));
  assert.deepEqual(claims(),[]);
  assert.deepEqual(receipt.nextForRequester,['files','recheck',...ids]);
  assert.deepEqual(releasedSections(db,mover,Object.keys(roots)).map(s=>s.atRelease.fileChanged),[true,true]);
  const {checked,conflicts}=await ask(mover,...receipt.nextForRequester.slice(1));
  assert.deepEqual(conflicts,[]);
  assert.equal(checked.length,2);
  for(const part of checked){
    assert.equal(part.applied,false);
    await ask(mover,...part.adopt.slice(1));
  }
  assert.deepEqual(claims(),[['left',mover],['right',mover]]);
});

test('handoff checks the owner, both approvals, unchanged content and Git before dropping either registration',async t=>{
  const {db,ask,ids,roots,claims,sources}=await handoffFixture(t),before=claims();
  const pair=()=>ask(existing,'handoff',...ids),right=sources.get(roots.right);
  await assert.rejects(ask(mover,'handoff',...ids),/original owner/);
  await assert.rejects(ask(existing,'handoff',ids[0],ids[0]),/Use files handoff/);
  for(const [field,value] of [['meta','b'],['mode','100755'],['binding','d'.repeat(64)],
      ['bytes',encode(textRows)],['refresh',async kind=>{assert.equal(kind,'independent');throw Error('index drift');}]]){
    const saved=right[field];
    right[field]=value;
    await assert.rejects(pair());
    assert.deepEqual(claims(),before);
    right[field]=saved;
  }
  const body=db.sql('SELECT body FROM file_sections WHERE id=?').get(ids[1]).body;
  const set=change=>db.sql('UPDATE file_sections SET body=? WHERE id=?').run(JSON.stringify({...JSON.parse(body),...change}),ids[1]);
  for(const change of [{state:'pending'},{tag:'unrelated'},{existing:true},{accepted:[]}]){
    set(change);
    await assert.rejects(pair());
    assert.deepEqual(claims(),before);
  }
  set({});
  db.db.exec("CREATE TRIGGER fail_second BEFORE DELETE ON file_claims WHEN old.side='right' BEGIN SELECT RAISE(ABORT,'refused'); END");
  await assert.rejects(pair(),/refused/);
  assert.deepEqual(claims(),before);
  assert.equal(db.sql('SELECT COUNT(*) AS n FROM section_releases').get().n,0);
});

test('handoff samples both tips again after the slower historical comparison',async t=>{
  const {ask,ids,roots,claims,sources}=await handoffFixture(t),before=claims();
  const left=sources.get(roots.left),right=sources.get(roots.right);
  const original=right.history,entered=Promise.withResolvers(),resume=Promise.withResolvers();
  right.history=async()=>{entered.resolve();await resume.promise;return original();};
  const result=ask(existing,'handoff',...ids);
  await entered.promise;
  sources.set(roots.left,{...left,meta:'different'});
  resume.resolve();
  await assert.rejects(result,/changed during inspection/);
  assert.deepEqual(claims(),before);
});

test('a paused handoff probe holds no transaction and a competing registration prevents release',async t=>{
  const {db,ask,ids,roots,claims,sources}=await handoffFixture(t);
  const entered=Promise.withResolvers(),resume=Promise.withResolvers();
  const right=sources.get(roots.right);
  right.refresh=async()=>{entered.resolve();await resume.promise;return right;};
  const result=ask(existing,'handoff',...ids);
  await entered.promise;
  assert.equal(db.db.isTransaction,false);
  await fileCommand(db,roots,'peer',['share','left',file]);
  const before=claims();
  assert.equal(before.length,3);
  resume.resolve();
  await assert.rejects(result,/registration changed/);
  assert.deepEqual(claims(),before);
});

async function releasedFixture(t,{anchor=false,applied=false,late=false}={}){
  const f=anchor?await anchorFixture(t,late):await fixture(t);
  const {source,ask,db}=f,initial=anchor?f.initial:work,updated=anchor?f.updated:edited;
  const original=source.original;
  Object.assign(source,{binding:'a'.repeat(64),commit:'1'.repeat(40),history:async()=>original});
  if(late)source.bytes=updated;
  const {id}=anchor?await f.start():await ask(mover,...args,...(late?['--existing']:[]));
  await ask(existing,'accept',id);
  const committed=Buffer.from(initial.toString().replaceAll('\r\n','\n'));
  Object.assign(source,{commit:'2'.repeat(40),base:blob(committed),original:committed,bytes:applied||late?updated:initial});
  const observe=async(_roots,targets)=>{
    assert.equal(db.db.isTransaction,false);
    assert.equal(db.sql('SELECT count(*) AS n FROM file_claims WHERE owner=?').get(existing).n,0);
    return new Map(targets.map(target=>[target,{head:source.commit,entries:[{blob:source.base,staged:source.base}]}]));
  };
  const release=await fileCommand(db,roots,existing,['release',side,file],{now:()=>f.now,observe});
  assert.equal(release.sectionObservation,undefined);
  return {...f,id,initial,updated,committed};
}

for(const anchor of [false,true])for(const state of ['before','after','existing'])
test('released split previews and independently registers only its exact remainder: '+state+' anchor='+anchor,async t=>{
  const {ask,db,source,id,list}=await releasedFixture(t,{anchor,applied:state==='after',late:state==='existing'});
  const changes=()=>db.sql('SELECT total_changes() AS n').get().n,before=changes();
  const [hint]=releasedSections(db,mover,[side]);
  assert.equal(hint.atRelease.fileChanged,true);
  assert.equal(hint.atRelease.blob,source.base);
  assert.equal(hint.atRelease.indexChanged,false);
  assert.equal(releasedSections(db,existing,[side]),undefined);
  assert.equal(releasedSections(db,mover,['other']),undefined);
  assert.equal(releasedSections(db,mover,[side],Date.now(),[{side,path:'Assets/Other.cs'}]),undefined);
  assert.equal(list(mover)[0].state,'recheck-owners');
  await assert.rejects(ask(mover,'review',id),/files recheck/);
  const preview=await ask(mover,...hint.inspect.slice(1));
  assert.deepEqual(preview.conflicts,[]);
  const [part]=preview.checked;
  assert.equal(part.base,source.base);
  assert.equal(part.expected,blob(Buffer.from(source.bytes.toString().replaceAll('\r\n','\n'))));
  assert.equal(part.applied,state!=='before');
  assert.equal(changes(),before);
  await assert.rejects(ask(existing,...part.adopt.slice(1)),/Requires your live/);
  await assert.rejects(ask(mover,...part.adopt.slice(1,-1)),/--verified/);
  const result=await ask(mover,...part.adopt.slice(1));
  assert.equal(result.state,'claimed');
  assert.equal(result.owner,mover);
  assert.deepEqual(list(mover),[]);
  assert.equal(db.sql('SELECT count(*) AS n FROM section_releases').get().n,0);
  const [claim]=db.sql('SELECT owner,tag FROM file_claims').all();
  assert.equal(claim.owner,mover);
  assert.equal(claim.tag,anchor?'anchored':'move-includes');
  assert.equal(JSON.parse(db.sql('SELECT baseline FROM claim_baselines').get().baseline).git,
    state==='before'?'clean':'changed');
  await assert.rejects(ask(mover,...part.adopt.slice(1)),/Requires your live/);
});

async function releaseAfterCommit(f,committed=f.remainder,relative=file){
  const {source,db}=f;
  Object.assign(source,{commit:'2'.repeat(40),base:blob(committed),original:committed});
  const observe=async(_roots,targets)=>new Map(targets.map(target=>
    [target,{head:source.commit,entries:[{blob:source.base,staged:source.base}]}]));
  await fileCommand(db,roots,existing,['release',side,relative],{now:()=>f.now,observe});
}

for(const stage of ['accepted','reviewed','anchor','shifted','complete'])
test('sole requester can retire an exact released split in one check: '+stage,async t=>{
  const f=stage==='accepted'?await releasedFixture(t,{applied:true}):
    await separateFixture(t,stage==='shifted'?stage:stage==='anchor');
  const {db,ask,files,id,source,list}=f;
  if(stage!=='accepted')await releaseAfterCommit(f,stage==='complete'?f.combined:f.remainder);
  const close=['recheck','--close-released',id];
  assert.equal((await ask(mover,...close)).conflicts.length,1);
  await files(mover,'claim');
  const before=db.sql('SELECT * FROM file_claims').all();
  assert.equal((await ask(existing,...close)).conflicts.length,1);
  const [hint]=releasedSections(db,mover,[side]);
  assert.deepEqual(hint.closeReleased,['files',...close]);
  const preview=await ask(mover,'recheck',id);
  assert.deepEqual(preview.conflicts,[]);
  assert.deepEqual(preview.checked[0].closeReleased,hint.closeReleased);
  assert.equal(preview.checked[0].expected,blob(Buffer.from(source.bytes.toString().replaceAll('\r\n','\n'))));
  assert.equal(list(mover).length,1);
  const result=await ask(mover,...close);
  assert.deepEqual(result.conflicts,[]);
  assert.equal(result.checked[0].claimRetained,true);
  assert.equal(result.checked[0].closedSection,id);
  assert.deepEqual(list(mover),[]);
  assert.deepEqual(db.sql('SELECT * FROM file_claims').all(),before);
});

for(const drift of ['expired','other owner','metadata','staged','different blob','other edits','new claim','new tip'])
test('closing a reviewed handoff cannot bypass '+drift,async t=>{
  const f=await separateFixture(t,false),{ask,db,files,source,id}=f;
  await releaseAfterCommit(f);
  await files(mover,'claim');
  if(drift==='expired')db.sql('DELETE FROM section_releases').run();
  if(drift==='other owner')await files('third','share');
  if(drift==='metadata')source.meta='b';
  if(drift==='staged')source.refresh=async mode=>{
    if(mode==='independent')throw Error('staged metadata');
    return source;
  };
  if(drift==='different blob')db.sql('UPDATE section_releases SET staged=?').run(blob(head));
  if(drift==='other edits')source.bytes=Buffer.concat([edited,Buffer.from('other\n')]);
  if(drift==='new claim'||drift==='new tip'){
    const history=source.history;
    source.history=async item=>{
      assert.equal(db.db.isTransaction,false);
      if(drift==='new claim')await files('third','share');
      else source.refresh=async()=>({...source,commit:'3'.repeat(40)});
      return history(item);
    };
  }
  const result=await ask(mover,'recheck','--close-released',id);
  assert.equal(result.conflicts.length,1);
  assert.equal(db.sql('SELECT count(*) AS n FROM file_sections').get().n,1);
});

test('an unused approval over prior readback still needs explicit review of the remaining diff',async t=>{
  const file='Assets/Scripts/Example.cs';
  const f=await fixture(t,file),{ask,db,source}=f;
  Object.assign(source,{binding:'a'.repeat(64),commit:'1'.repeat(40),history:async()=>head,
    bytes:Buffer.from(work.toString().replace('last','earlier work'))});
  const hash=createHash('sha256').update(source.bytes).digest('hex');
  const patch=db.create({kind:'patch',mask:1,who:mover,token:'writer',version:'source'});
  db.register(patch,'writer');
  assert.ok(db.claim(patch,'writer'));
  assert.ok(db.start(patch,'writer',null));
  db.complete(patch,'succeeded',{code:0,published:[{side,relative:file,published:hash}]});
  f.now=Date.now()+1;
  const {id}=await ask(mover,'propose',side,file,'4,6','--tag','unused');
  await ask(existing,'accept',id);
  await releaseAfterCommit(f,Buffer.from(work.toString().replaceAll('\r\n','\n')),file);
  const refuse=await ask(mover,'recheck','--close-released',id);
  assert.match(refuse.conflicts[0].reason,/Prior changes remain/);
  const preview=await ask(mover,'recheck',id);
  assert.deepEqual(preview.conflicts,[]);
  const [part]=preview.checked;
  assert.equal(part.requiresDiffReview,true);
  assert.equal(part.closeReleased,undefined);
  assert.equal(part.changes.length,1);
  assert.equal(part.changes[0].newStart,7);
  db.sql("UPDATE source_receipts SET basis='reported'").run();
  await assert.rejects(ask(mover,...part.adopt.slice(1)),/owner-only/);
  db.sql("UPDATE source_receipts SET basis='readback'").run();
  assert.equal((await ask(mover,...part.adopt.slice(1))).claimRetained,true);
});

for(const problem of ['overlap','other lines','owner not committed','changed replacement','metadata','binding',
  'mode','history','staged','extra section','new claim','closed','expired','index during recheck','changed tip'])
test('released split refuses '+problem+' between preview and confirmation',async t=>{
  const f=await releasedFixture(t,{applied:true}),{source,db,id,ask,files}=f;
  const {checked:[{adopt}]}=await ask(mover,'recheck',id);
  if(problem==='other lines')source.bytes=Buffer.from(source.bytes.toString().replace('stable','surprise'));
  if(problem==='changed replacement')source.bytes=Buffer.from(source.bytes.toString().replace('new path','different'));
  if(problem==='overlap'||problem==='owner not committed'){
    source.original=problem==='overlap'?Buffer.from(source.original.toString().replace('old path','conflicting')):head;
    source.base=blob(source.original);
  }
  if(problem==='metadata')source.meta='changed';
  if(problem==='binding')source.binding='f'.repeat(64);
  if(problem==='mode')source.mode='100755';
  if(problem==='history')source.history=async()=>edited;
  if(problem==='staged')source.refresh=async check=>{assert.equal(check,'independent');throw Error('Staged');};
  if(problem==='extra section')db.sql("INSERT INTO file_sections SELECT 'other',side,name,'third',expires,body FROM file_sections").run();
  if(problem==='new claim')await files('newcomer','claim');
  if(problem==='closed')await ask(mover,'close',id);
  if(problem==='expired')db.sql('UPDATE file_sections SET expires=1').run();
  if(problem==='index during recheck')source.refresh=async()=>({...source,base:'1'.repeat(40)});
  if(problem==='changed tip')source.commit='8'.repeat(40);
  const before=db.sql('SELECT body FROM file_sections WHERE id=?').get(id);
  await assert.rejects(ask(mover,...adopt.slice(1)));
  assert.deepEqual(db.sql('SELECT body FROM file_sections WHERE id=?').get(id),before);
  assert.equal(db.sql('SELECT count(*) AS n FROM file_claims WHERE owner=?').get(mover).n,0);
});

for(const applied of [false,true])test('whole-file claimant must close the released split via verified adoption before writing: '+applied,async t=>{
  const {ask,db,files,id,source}=await releasedFixture(t,{applied});
  const [released]=releasedSections(db,mover,[side]);
  assert.equal(released.wholeFileClaim,undefined);
  const {checked:[old]}=await ask(mover,'recheck',id);
  assert.equal(old.wholeFileClaim,undefined);
  await files(mover,'claim');
  const saved=()=>[db.sql('SELECT * FROM file_claims').all(),db.sql('SELECT * FROM claim_baselines').all()];
  const before=saved();
  const [hint]=releasedSections(db,mover,[side]);
  assert.equal(hint.wholeFileClaim,true);
  assert.deepEqual(hint.inspect,['files','recheck',id]);
  await assert.rejects(ask(mover,...old.adopt.slice(1)),/Preview changed/);
  await assert.rejects(ask(mover,'review',id),/whole file.*files recheck.*files adopt/i);
  const {checked:[preview],conflicts}=await ask(mover,'recheck',id);
  assert.deepEqual(conflicts,[]);
  assert.equal(preview.state,'accepted');
  assert.equal(preview.wholeFileClaim,true);
  assert.equal(preview.beforeWrite,'adopt');
  assert.match(preview.advice,/before.*writ.*files adopt.*close.*keep/i);
  if(!applied)assert.equal(preview.base,preview.expected);
  assert.deepEqual(saved(),before);
  assert.equal(db.sql('SELECT count(*) AS n FROM file_sections').get().n,1);
  const prior=source.bytes;
  source.bytes=Buffer.concat([prior,Buffer.from('other line\r\n')]);
  const refused=await ask(mover,'recheck',id);
  assert.equal(refused.checked.length,0);
  assert.equal(refused.conflicts[0].wholeFileClaim,true);
  assert.match(refused.conflicts[0].advice,/HEAD.*index.*\.meta/);
  assert.equal(refused.conflicts[0].adopt,undefined);
  await assert.rejects(ask(mover,...preview.adopt.slice(1)));
  source.bytes=prior;
  assert.deepEqual(saved(),before);
  const adopted=await ask(mover,...preview.adopt.slice(1));
  assert.equal(adopted.closedSection,id);
  assert.equal(adopted.claimRetained,true);
  assert.equal(db.sql('SELECT count(*) AS n FROM file_sections').get().n,0);
  assert.deepEqual(saved(),before);
});

test('a co-owner returning during recheck removes the whole-file handoff advice',async t=>{
  const {db,ask,id,files,source}=await releasedFixture(t);
  await files(mover,'claim');
  source.refresh=async()=>{
    assert.equal(db.db.isTransaction,false);
    await files('next-owner','share');
    return source;
  };
  const {checked,conflicts}=await ask(mover,'recheck',id);
  assert.deepEqual(checked,[]);
  assert.match(conflicts[0].reason,/still registered/);
  assert.equal(conflicts[0].wholeFileClaim,undefined);
  assert.equal(releasedSections(db,mover,[side]),undefined);
});

test('released split cannot retain a lock or outrun a new claimant while history is paused',async t=>{
  const {ask,id,source,db,files}=await releasedFixture(t,{applied:true});
  const {checked:[{adopt}]}=await ask(mover,'recheck',id);
  const pause=Promise.withResolvers(),started=Promise.withResolvers();
  source.history=async()=>{started.resolve();await pause.promise;return head;};
  const command=ask(mover,...adopt.slice(1));
  await started.promise;
  assert.equal(db.db.isTransaction,false);
  await files('other','claim');
  assert.equal(releasedSections(db,mover,[side]),undefined);
  pause.resolve();
  await assert.rejects(command,/owner is still registered/);
  assert.equal(db.sql('SELECT owner FROM file_claims').get().owner,'other');
});

for(const mode of ['two owners','only requester changes'])test('read-only requester-first preview: '+mode,async t=>{
  const f=await fixture(t),{files,ask,source,db,stage,publish}=f;
  const owners=[existing];
  if(mode==='two owners'){
    await files('canopy','share');
    owners.push('canopy');
  }else source.bytes=head;
  Object.assign(source,{binding:'a'.repeat(64),commit:'1'.repeat(40)});
  const {id}=await ask(mover,'propose',side,file,owners.length>1?'4,6':'3,5','--tag','path');
  await ask(existing,'accept',id);
  if(owners.length>1){
    await assert.rejects(ask(mover,'separate',id),/approval/);
    await ask('canopy','accept',id);
  }
  source.bytes=Buffer.from(source.bytes.toString().replaceAll('old path','new path'));
  const reviewed=await ask(mover,'review',id);
  assert.equal(reviewed.expected,expected);
  const snapshot=()=>JSON.stringify(db.sql('SELECT * FROM file_sections').all());
  const before=snapshot();
  await assert.rejects(ask('unrelated','separate',id),/approval/);
  for(const who of [mover,...owners]){
    const preview=await ask(who,'separate',id);
    assert.equal(preview.step,'requester-first');
    assert.deepEqual(preview.first,{owner:mover,from:blob(head),to:expected});
    assert.deepEqual([...preview.after].sort(),[...owners].sort());
    assert.equal(preview.second,undefined);
    assert.deepEqual(preview.publish,who===mover?['--reviewed-shared']:undefined);
    assert.doesNotMatch(JSON.stringify(preview),/new color|new path/);
  }
  const {id:lock,sectionOrder}=await publish('begin',side);
  assert.deepEqual(sectionOrder.first[0].preview,['files','separate',id]);
  if(owners.length>1){
    stage(blob(edited));
    assert.ok((await publish('check',lock,'--reviewed-shared')).conflicts.length);
    await assert.rejects(publish('check',lock,'--separate',id,'--reviewed-shared'),/Multiple original file owners/);
  }
  stage(expected);
  const {conflicts,review}=await publish('check',lock,'--reviewed-shared');
  assert.deepEqual(conflicts,[]);
  f.commit();
  assert.equal((await publish('verify',lock,review,'--reviewed-shared')).verified,true);
  await publish('release',lock);
  assert.equal(snapshot(),before);
  source.meta='different';
  await assert.rejects(ask(mover,'separate',id),/since review/);
  source.meta='a';
  const bytes=source.bytes;
  source.bytes=Buffer.concat([bytes,Buffer.from('independent change\n')]);
  await assert.rejects(ask(mover,'separate',id),/since review/);
  source.bytes=bytes;
  source.refresh=async()=>({...source,bytes:Buffer.from('race')});
  await assert.rejects(ask(mover,'separate',id),/changed during/);
  assert.equal(snapshot(),before);
});

// Six owner lines before a nine-row replacement. A moved closing brace
// splits the fresh diff into a contraction and an insertion. The final
// selected brace stays unchanged and must remain part of the agreement.
function shiftedBlock(){
  const lines=Array.from({length:505},(_,i)=>'line '+(i+1));
  lines.splice(482,9,'old 1','old 2','old 3','old 4','old 5','old 6','old 7','  }','}');
  const requested=lines.slice();
  requested.splice(482,9,'new 1','  }','new 2','new 3','new 4','new 5','new 6','new 7','}');
  const owner=values=>[...values.slice(0,230),'one','two','three','four','five','six',...values.slice(230)];
  return {original:encode(lines),initial:encode(owner(lines),'\r\n'),updated:encode(owner(requested),'\r\n'),
    expected:blob(encode(requested)),selection:'489-497'};
}

test('a reviewed block needs the original plan, both approval digests and exact outside bytes',async t=>{
  const {db,source,ask}=await fixture(t);
  const {original,initial,updated,selection,expected}=shiftedBlock();
  const target='Assets/Example.cs';
  Object.assign(source,{binding:'a'.repeat(64),commit:'1'.repeat(40),base:blob(original),original,bytes:initial});
  await fileCommand(db,roots,existing,['claim',side,target]);
  const {id}=await ask(mover,'propose',side,target,selection,'--tag','compound');
  await ask(existing,'accept',id);
  source.bytes=updated;
  assert.equal((await ask(mover,'review',id)).expected,expected);
  const stored=()=>db.sql('SELECT body FROM file_sections WHERE id=?').get(id).body;
  const record=stored();
  assert.equal(JSON.parse(record).approval.replacement.from,createHash('sha256').update(initial).digest('hex'));
  const preview=()=>ask(existing,'separate',id);
  assert.equal((await preview()).step,'owner');
  source.bytes=Buffer.from(updated.toString().replace('one\r\n','other\r\n'));
  await assert.rejects(preview(),/since review/);
  source.bytes=updated;
  for(const alter of [i=>i.mapping[0].line++,i=>i.mapping[2].baseLine++,i=>i.mapping[7].changed=true,
    i=>i.lines='wrong',i=>i.outside='wrong',i=>i.expected='9'.repeat(40),i=>i.approval.lines='wrong',
    i=>i.approval.replacement.from='wrong',i=>i.approval.replacement.to='wrong']){
    const item=JSON.parse(record);
    alter(item);
    const changed=JSON.stringify(item);
    db.sql('UPDATE file_sections SET body=? WHERE id=?').run(changed,id);
    await assert.rejects(preview(),/review|mapping|approved|accepted|projected/i);
    assert.equal((await ask(mover,'recheck',id)).conflicts.length,1);
    assert.equal(stored(),changed);
  }
});

test('a released owner must have committed exactly the preapproved block exterior',async t=>{
  const {source,ask,files}=await fixture(t);
  const {original,initial,updated,selection}=shiftedBlock();
  Object.assign(source,{binding:'a'.repeat(64),commit:'1'.repeat(40),base:blob(original),original,
    bytes:initial,history:async()=>original});
  const {id}=await ask(mover,'propose',side,file,selection,'--tag','released');
  await ask(existing,'accept',id);
  await files(existing,'release');
  const middle=Buffer.from(initial.toString().replaceAll('\r\n','\n'));
  Object.assign(source,{commit:'2'.repeat(40),original:middle,base:blob(middle),bytes:updated});
  const {checked:[next],conflicts}=await ask(mover,'recheck',id);
  assert.deepEqual(conflicts,[]);
  assert.equal(next.expected,blob(Buffer.from(updated.toString().replaceAll('\r\n','\n'))));
  assert.equal(next.mapping[0].baseLine,489);
  source.bytes=Buffer.from(updated.toString().replace('line 300','unapproved'));
  assert.equal((await ask(mover,'recheck',id)).conflicts.length,1);
  await assert.rejects(ask(mover,...next.adopt.slice(1)),/Unapproved/);
});

async function separateFixture(t,anchored,partial=false){
  const block=anchored==='shifted'?shiftedBlock():undefined;
  const f=await (anchored&&!block?anchorFixture(t):fixture(t));
  const {db,source,ask}=f;
  Object.assign(source,{binding:'a'.repeat(64),commit:'1'.repeat(40)});
  if(block)Object.assign(source,{original:block.original,base:blob(block.original),bytes:block.initial});
  const append=bytes=>partial?Buffer.concat([bytes,Buffer.from('owner one\r\nowner two\r\n')]):bytes;
  const original=source.original;
  source.history=async()=>original;
  let receipt;
  if(block){
    const {id}=await ask(mover,'propose',side,file,block.selection,'--tag','block');
    await ask(existing,'accept',id);
    source.bytes=block.updated;
    const current=await inspectLines(roots,[side,file,block.selection,'--existing'],f.read);
    assert.equal(current.route,'owner');
    assert.ok(current.changes.some(r=>r.oldCount===7&&r.newCount===1));
    receipt=await ask(mover,'review',id);
    assert.equal(receipt.expected,block.expected);
  }else if(anchored)receipt=await f.review();
  else{
    source.bytes=append(work);
    const {id}=await ask(mover,...args);
    await ask(existing,'accept',id);
    source.bytes=append(edited);
    receipt=await ask(mover,'review',id);
  }
  const {id}=receipt;
  const repo={side,nested:false,head:source.commit,key:'root',ref:'refs/heads/main',staged:[]};
  const remainder=Buffer.from((block?.initial??(anchored?f.initial:append(work))).toString().replaceAll('\r\n','\n'));
  const combined=Buffer.from(source.bytes.toString().replaceAll('\r\n','\n'));
  const read=async(root,name,locked)=>{
    assert.equal(db.db.isTransaction,false);
    assert.equal(name,file);
    assert.equal(locked,source.commit);
    return source;
  };
  const publish=(who,...args)=>publicationCommand(db,roots,who,args,async()=>[structuredClone(repo)],undefined,read);
  const entry=to=>({path:file,kind:'M',from:source.base,to,mode:source.mode,fromMode:source.mode});
  return {...f,id,receipt,repo,remainder,combined,publish,entry};
}

test('partial independent commit keeps both publications exact after a third edit lands',async t=>{
  const {ask,id,source,db,publish,entry,repo,remainder,combined}=await separateFixture(t,false,true);
  const approval=()=>db.sql('SELECT body FROM file_sections WHERE id=?').get(id).body;
  const previous=approval(),landed=Buffer.from(work.toString().replaceAll('\r\n','\n'));
  const base=source.base;
  const advance=(bytes,revision)=>{
    repo.head=revision.repeat(40);
    Object.assign(source,{base:blob(bytes),original:bytes,commit:repo.head});
  };
  advance(landed,'2');
  source.contains=async commit=>{
    assert.equal(db.db.isTransaction,false);
    assert.equal(commit,'1'.repeat(40));
  };
  const preview=await ask(existing,'separate',id);
  assert.equal(preview.step,'owner');
  assert.equal(preview.first.from,blob(landed));
  assert.equal(preview.first.to,blob(remainder));
  assert.equal(preview.second.to,blob(combined));
  assert.equal(preview.partial.original,base);
  assert.equal((await ask(mover,'separate',id)).publish,undefined);
  for(const actor of [existing,mover]){
    const {checked,conflicts}=await ask(actor,'recheck',id);
    assert.deepEqual(conflicts,[]);
    assert.equal(checked[0].step,'owner');
    assert.equal(checked[0].expected,blob(remainder));
    assert.deepEqual(checked[0].publish,actor===existing?preview.publish:undefined);
  }
  for(const [who,destination,revision] of [[existing,remainder,'3'],[mover,combined,'4']]){
    const {publish:flags}=await ask(who,'separate',id);
    const {id:lock}=await publish(who,'begin',side);
    repo.staged=[entry(blob(who===existing?combined:landed))];
    const mismatch=await publish(who,'check',lock,...flags);
    assert.ok(mismatch.conflicts.some(c=>c.reason==='separate-section-mismatch'));
    repo.staged=[entry(blob(destination))];
    const {review}=await publish(who,'check',lock,...flags);
    assert.ok(review);
    repo.committed=repo.staged;repo.staged=[];repo.head=revision.repeat(40);
    assert.equal((await publish(who,'verify',lock,review,...flags)).verified,true);
    await publish(who,'release',lock);
    advance(destination,revision);
    if(who===existing)assert.equal((await ask(mover,'recheck',id)).checked[0].expected,blob(combined));
  }
  assert.equal((await ask(mover,'separate',id)).step,'complete');
  assert.equal(approval(),previous);
});

test('partial independent commit rejects new bytes, fragments, wrong offsets, selected lines and stale reads',async t=>{
  const {ask,id,source}=await separateFixture(t,false,true);
  const landed=work.toString().replaceAll('\r\n','\n');
  const change=text=>{source.original=Buffer.from(text);source.base=blob(source.original);};
  source.commit='2'.repeat(40);
  source.contains=async()=>{};
  for(const text of [landed+'unreviewed\n',landed+'owner one\n',
      head.toString().replace('center','new color\ncenter'),landed.replace('old path','new path'),
      landed.replaceAll('\n','\r\n')]){
    change(text);
    await assert.rejects(ask(existing,'separate',id),/projected object/);
    assert.equal((await ask(existing,'recheck',id)).checked.length,0);
  }
  change(landed);
  source.contains=async()=>{throw Error('not in history');};
  await assert.rejects(ask(existing,'separate',id),/history/);
  source.contains=async()=>{};
  for(const stale of [{meta:'other'},{bytes:edited},{base:blob(head)},{commit:'9'.repeat(40)}]){
    source.refresh=async()=>({...source,...stale});
    await assert.rejects(ask(existing,'separate',id),/changed during/);
  }
});

async function parkedFixture(t){
  const f=await separateFixture(t,true);
  const {db,id,ask,publish,repo,source,remainder,combined,entry,read}=f;
  const token='owner proof';
  const flags=['--separate',id,'--reviewed-shared'];
  Object.assign(source,{original:remainder,base:blob(remainder),commit:'2'.repeat(40)});
  repo.head=source.commit;
  const spec={kind:'patch',mask:1,afterSection:{id,role:side,selection:'13-14'}};
  const original=source.bytes.toString();
  const text=original.replace('unrelated uncommitted','camera start').replace('base 12','camera end');
  const patch={version:'a'.repeat(64),files:[{side,relative:file,text,base:createHash('sha256').update(source.bytes).digest('hex')}]};
  const preview=(who=existing,policy=spec,input=patch)=>planSectionPatch(db,roots,who,policy,input,read);
  const sectionPlan=await preview();
  const create=()=>db.create({...spec,who:existing,token,version:patch.version,sectionPlan});
  const ticket=create();
  assert.equal(db.register(ticket,token),true);
  const poll=()=>pollSectionPatch(db,ticket,token);
  const verify=async()=>{
    const {id:lock}=await publish(mover,'begin',side);
    repo.staged=[entry(blob(combined))];
    const {review}=await publish(mover,'check',lock,...flags);
    assert.ok(review);
    assert.equal(poll(),false);
    repo.head='3'.repeat(40);
    repo.committed=repo.staged;
    repo.staged=[];
    assert.equal((await publish(mover,'verify',lock,review,'--reviewed-shared')).verified,undefined);
    assert.equal(sectionPatchView(db,ticket).commitId,null);
    assert.equal((await publish(mover,'verify',lock,review,...flags)).verified,true);
    assert.equal(poll(),false);
    assert.match(db.read(ticket).reason,/reservation/);
    Object.assign(source,{original:combined,base:blob(combined),commit:repo.head});
    return lock;
  };
  const finish=async()=>{
    const lock=await verify();
    await publish(mover,'release',lock);
    assert.equal(poll(),false);
    assert.match(db.read(ticket).reason,/close/);
    await ask(mover,'close',id);
  };
  const check=()=>checkSectionPatch(db,roots,ticket,existing,spec,patch,read);
  return {...f,original,patch,spec,ticket,token,poll,create,preview,verify,finish,check};
}

test('parked owner patch yields to tests until the exact requester verify, release and closure',async t=>{
  const {db,id,source,ticket,token,create,poll,finish,check,patch,files,original}=await parkedFixture(t);
  assert.equal(db.read(ticket).state,'waiting');
  assert.equal(db.claim(ticket,token),false);
  assert.throws(create,/already queued/);
  assert.equal(poll(),false);
  assert.equal(db.blocker(db.read(ticket)),null);
  const dependent=db.create({kind:'script',mask:1,build:1,test:true,token,who:existing,afterPatch:ticket,version:null});
  const unrelated=db.create({kind:'compile',mask:1,token,who:mover,version:null});
  db.register(dependent,token);db.register(unrelated,token);
  assert.equal(db.claim(dependent,token),false);
  assert.equal(db.claim(unrelated,token),true);
  assert.equal(db.start(unrelated,token,null),true);
  assert.equal(db.pendingPatch(db.read(unrelated)),false);
  await files(mover,'share');
  await finish();
  assert.equal(poll(),false);
  assert.match(db.read(ticket).reason,/registration/);
  await files(mover,'release');
  assert.equal(poll(),true);
  assert.equal(db.claim(ticket,token),false);
  assert.equal(db.claim(dependent,token),false);
  assert.equal(source.bytes.toString(),original);
  assert.doesNotMatch(db.sql('SELECT plan FROM section_patches WHERE id=?').get(ticket).plan,/camera start|base 12/);
  const view=sectionPatchView(db,ticket);
  assert.equal(view.section,id);
  assert.equal(view.commitId,source.commit);
  assert.equal(view.to,source.base);
  db.complete(unrelated,'succeeded',{code:0});
  assert.equal(db.claim(ticket,token),true);
  const confirm=await check();
  assert.equal(db.transaction(()=>{confirm();return db.start(ticket,token,patch.version);}),true);
  assert.equal(db.claim(dependent,token),false);
});

test('follow-up must be by the original owner, disjoint and limited to exact combined working rows',async t=>{
  const {preview,spec,patch,original}=await parkedFixture(t);
  await assert.rejects(preview(mover),/original owner/);
  await assert.rejects(preview(existing,spec,{...patch,files:patch.files.concat(patch.files)}),/one file/);
  const modify=(selection,text)=>preview(existing,{...spec,afterSection:{...spec.afterSection,selection}},
    {...patch,files:[{...patch.files[0],text}]});
  await assert.rejects(modify('7',original.replace('added one','more')),/overlap/);
  await assert.rejects(modify('10',original.replace('base 8','more')),/overlap/);
  await assert.rejects(modify('13',patch.files[0].text));
  await assert.rejects(modify('13-14',patch.files[0].text.replace('base 30','outside').replace('base 3\r\n','foreign\r\n')),/outside/);
  assert.ok((await modify('13,after:13+1',original.replace('unrelated uncommitted','one\r\ntwo'))).rows);
});

for(const failure of ['closed','owner','recovery','cancel','index','mode','metadata','worktree','tip','unrelated','race'])
test('post-section patch keeps the original proofs and rechecks before dispatch: '+failure,async t=>{
  const {db,ask,id,source,ticket,poll,finish,files,verify,check}=await parkedFixture(t);
  if(failure==='closed'){
    await ask(mover,'close',id);
    assert.throws(poll,/without a matching/);
  }else if(failure==='owner'){
    await files(existing,'release');await files(existing,'claim');
    assert.throws(poll,/registration/);
  }else if(failure==='recovery'){
    const lock=await verify();
    db.sql('DELETE FROM git_publications WHERE id=?').run(lock);
    assert.throws(poll,/release normally/);
  }else if(failure==='cancel'){
    db.cancel(ticket,existing);
    assert.equal(db.read(ticket).state,'cancelled');
    assert.equal(poll(),false);
  }else{
    await finish();
    assert.equal(poll(),true);
    if(failure==='index')source.refresh=async kind=>{assert.equal(kind,'independent');throw Error('dirty index');};
    if(failure==='mode')source.mode='100755';
    if(failure==='metadata')source.meta='b';
    if(failure==='worktree')source.bytes=Buffer.concat([source.bytes,Buffer.from('changed')]);
    if(failure==='tip'||failure==='unrelated'){
      source.commit='4'.repeat(40);
      source.contains=async revision=>{
        assert.equal(db.db.isTransaction,false);
        assert.equal(revision,'3'.repeat(40));
        if(failure==='tip')throw Error('different history');
      };
    }
    if(failure==='race'){
      const confirm=await check();
      await files('third','share');
      assert.throws(confirm,/registration/);
    }else if(failure==='unrelated')(await check())();
    else await assert.rejects(check());
  }
  assert.equal(db.read(ticket).started,null);
});

test('parallel whole-file contacts see a verified section and owner-first preview without inheriting approvals',async t=>{
  const {db,id,files}=await separateFixture(t,false);
  await files(mover,'share');
  const read=who=>fileOverlaps(db,who,[side]);
  assert.equal(read('third'),undefined);
  const claims=db.sql('SELECT * FROM file_claims').all();
  const original=db.sql('SELECT * FROM file_sections').all();
  for(const who of [existing,mover]){
    const view=read(who);
    assert.equal(view.withoutSections,0);
    assert.equal(view.count,1);
    const [row]=view.files,[section]=row.sections;
    assert.equal(row.others[0].owner,who===existing?mover:existing);
    assert.equal(section.state,'reviewed');
    assert.equal(section.first,mover);
    assert.deepEqual(section.preview,['files','separate',id]);
    assert.doesNotMatch(JSON.stringify(view),/approval|contacts|new color|unrelated uncommitted/);
  }
  assert.deepEqual(db.sql('SELECT * FROM file_claims').all(),claims);
  assert.deepEqual(db.sql('SELECT * FROM file_sections').all(),original);
  await files('third','share');
  const [stale]=read(existing).files[0].sections;
  assert.equal(stale.state,'recheck-owners');
  assert.equal(stale.first,undefined);
  assert.equal(stale.preview,undefined);
});

// Reconstruct a shifted owner-only base with the same three replacements
// or two insertions. Neither the original approval nor working gaps move.
for(const anchored of [false,true])test('owner-first recheck projects the remaining object on the shifted base, anchors '+anchored,async t=>{
  const {source,ask,db,list}=await fixture(t);
  const original=Array.from({length:320},(_,i)=>'unique line '+(i+1));
  const owner=values=>{
    const lines=values.slice();
    if(anchored)lines.splice(lines.indexOf('unique line 229'),0,'late owner line');
    lines.splice(anchored?23:59,0,...Array.from({length:anchored?6:8},(_,i)=>'owner '+i));
    return lines;
  };
  const requested=original.slice();
  if(anchored){
    requested.splice(246,0,'insert two');
    requested.splice(66,0,'insert one');
  }else for(const row of [167,168,270])requested[row-1]='replaced '+row;
  const old=encode(original),middle=encode(owner(original)),final=encode(owner(requested));
  const selection=anchored?'after:72+1,after:254+1':'175,176,278';
  Object.assign(source,{commit:'1'.repeat(40),binding:'b'.repeat(64),base:blob(old),original:old,
    bytes:encode(owner(requested),'\r\n'),history:async()=>old});
  const {id}=await ask(mover,'propose',side,file,selection,'--tag','independent','--existing');
  await ask(existing,'accept',id);
  const agreed=await ask(mover,'review',id);
  const stored=()=>db.sql('SELECT body FROM file_sections WHERE id=?').get(id).body;
  const saved=stored();
  Object.assign(source,{commit:'2'.repeat(40),base:blob(middle),original:middle});
  const {checked,conflicts}=await ask(mover,'recheck',id);
  assert.deepEqual(conflicts,[]);
  assert.equal(checked.length,1);
  const [p]=checked;
  assert.equal(p.id,id);
  assert.equal(p.selection,selection);
  assert.equal(p.step,'requester');
  assert.equal(p.base,blob(middle));
  assert.equal(p.originalExpected,agreed.expected);
  assert.equal(p.originalExpected,blob(encode(requested)));
  assert.equal(p.expected,blob(final));
  assert.equal(p.expires,agreed.expires);
  if(anchored){
    // Same count and same bytes, but a different gap for the owner's
    // second insertion. Matching the requester's anchors alone is unsafe.
    const misplaced=owner(original);
    const at=misplaced.indexOf('late owner line');
    misplaced.splice(at-1,2,misplaced[at],misplaced[at-1]);
    source.original=encode(misplaced);
    source.base=blob(source.original);
    assert.match((await ask(mover,'recheck',id)).conflicts[0].reason,/projected object/);
    Object.assign(source,{base:blob(middle),original:middle});
  }
  assert.deepEqual(p.mapping.map(m=>m.baseLine??m.baseAfter),anchored?[72,253]:[175,176,278]);
  assert.equal(p.next,'files separate '+id);
  assert.deepEqual(p.publish,['--separate',id,'--reviewed-shared']);
  assert.deepEqual((await ask(mover,'recheck',id)).checked,checked);
  assert.equal((await ask(existing,'recheck',id)).checked.length,0);
  assert.equal(list(mover)[0].state,'reviewed');
  assert.equal(stored(),saved);
  assert.doesNotMatch(JSON.stringify(p),/unique line|insert two|replaced 167/);
  assert.equal(db.list().length,0);
});

test('owner-first recheck honors a renewal without extending the approval or rebinding the agreement',async t=>{
  const {id,ask,db,source,list,remainder,receipt,combined}=await separateFixture(t,false);
  Object.assign(source,{commit:'2'.repeat(40),base:blob(remainder),original:remainder});
  db.sql('UPDATE file_claims SET expires=expires+1000').run();
  assert.equal(list(mover)[0].state,'recheck-owners');
  const {checked:[proof]}=await ask(mover,'recheck',id);
  assert.equal(proof.expected,blob(combined));
  const [renewed]=list(mover);
  assert.equal(renewed.state,'reviewed');
  assert.equal(renewed.expires,receipt.expires);
  assert.equal(renewed.expected,receipt.expected);
  assert.deepEqual(renewed.accepted,receipt.accepted);
  assert.equal((await ask(mover,'separate',id)).second.to,proof.expected);
});

for(const problem of ['other base','already committed','anchor','other line','file mode','sidecar','repository',
  'history','staged metadata','changed index','expired owner','other request','old mapping','foreign requester'])
test('owner-first recheck refuses '+problem+' without replacing the approval',async t=>{
  const {ask,source,id,db,remainder,combined,files}=await separateFixture(t,true);
  const setBase=bytes=>Object.assign(source,{commit:'2'.repeat(40),base:blob(bytes),original:bytes});
  setBase(remainder);
  if(problem==='other base')setBase(Buffer.concat([remainder,Buffer.from('unrelated new change\n')]));
  if(problem==='already committed')setBase(combined);
  if(problem==='anchor')source.bytes=Buffer.from(source.bytes.toString().replace('base 6\r','other context\r'));
  if(problem==='other line')source.bytes=Buffer.concat([source.bytes,Buffer.from('other work\r\n')]);
  if(problem==='file mode')source.mode='100755';
  if(problem==='sidecar')source.meta='changed';
  if(problem==='repository')source.binding='c'.repeat(64);
  if(problem==='history')source.history=async()=>Buffer.from('unavailable');
  if(problem==='staged metadata')source.refresh=async check=>{
    assert.equal(check,true);
    throw Error('Staged or unmerged metadata.');
  };
  if(problem==='changed index')source.refresh=async()=>{throw Error('Staged changes.');};
  if(problem==='expired owner'){await files(existing,'release');await files(existing,'claim');}
  if(problem==='other request')db.sql('INSERT INTO file_sections SELECT ?,side,name,?,expires,body FROM file_sections WHERE id=?')
    .run('second','third',id);
  if(problem==='old mapping')db.sql("UPDATE file_sections SET body=json_set(body,'$.mapping[0].baseAfter',99) WHERE id=?").run(id);
  const snapshot=()=>JSON.stringify(db.sql('SELECT * FROM file_sections').all());
  const before=snapshot();
  const {checked,conflicts}=await ask(problem==='foreign requester'?'third':mover,'recheck',id);
  assert.equal(checked.length,0);
  assert.equal(conflicts.length,1);
  if(problem==='staged metadata')assert.match(conflicts[0].reason,/Staged or unmerged metadata/);
  if(problem==='already committed')assert.match(conflicts[0].reason,/already committed/);
  assert.equal(snapshot(),before);
});

for(const changed of ['worktree','co-owner','closed'])test('owner-first history read cannot pin the queue or outlive changed '+changed,async t=>{
  const {ask,source,id,db,remainder,files}=await separateFixture(t,false);
  const original=source.original,paused=Promise.withResolvers(),resume=Promise.withResolvers();
  Object.assign(source,{commit:'2'.repeat(40),base:blob(remainder),original:remainder,
    history:async()=>{paused.resolve();await resume.promise;return original;}});
  source.refresh=async()=>changed==='worktree'?{...source,bytes:Buffer.from('changed')}:source;
  const running=ask(mover,'recheck',id);
  await paused.promise;
  try{
    assert.equal(db.db.isTransaction,false);
    if(changed==='co-owner')await files('another','share');
    if(changed==='closed')await ask(existing,'close',id);
    const ticket=db.create({kind:'compile',mask:1,token:'token',version:null});
    db.register(ticket,'token');
    assert.ok(db.claim(ticket,'token'));
  }finally{resume.resolve();}
  const result=await running;
  assert.equal(result.checked.length,0);
  assert.equal(result.conflicts.length,1);
  if(changed==='closed')assert.equal(db.sql('SELECT * FROM file_sections').get(),undefined);
});

for(const anchored of [true,false,'shifted'])test('separate publication checks both commits without changing either registration, anchors '+anchored,async t=>{
  const {ask,db,source,id,receipt,repo,remainder,combined,publish,entry}=await separateFixture(t,anchored);
  const snapshot=()=>JSON.stringify(db.sql('SELECT * FROM file_sections').all());
  const before=snapshot(),preview=await ask(existing,'separate',id);
  if(anchored==='shifted'){
    assert.equal((await ask(mover,'recheck',id)).checked[0].expected,receipt.expected);
    assert.equal(snapshot(),before);
  }
  assert.equal(preview.first.to,blob(remainder));
  assert.equal(preview.second.from,preview.first.to);
  assert.equal(preview.second.to,blob(combined));
  assert.equal((await ask(mover,'separate',id)).publish,undefined);
  assert.doesNotMatch(JSON.stringify(preview),/unrelated uncommitted|new color|new path/);
  await assert.rejects(ask('third','separate',id),/original file owner/);
  for(const [who,ownerOnly,destination,commit] of [[existing,true,remainder,'2'],[mover,false,combined,'3']]){
    const {publish:flags}=await ask(who,'separate',id);
    assert.deepEqual(flags,['--separate',id,'--reviewed-shared']);
    const {id:lock}=await publish(who,'begin',side);
    const check=(...args)=>publish(who,'check',lock,...args);
    repo.staged=[entry(blob(destination))];
    await assert.rejects(check('--separate',id),/reviewed-shared/);
    await assert.rejects(check('--separate',id,...flags),/distinct/);
    for(const omitted of [[],['--reviewed-shared']]){
      const refused=await check(...omitted);
      const conflict=refused.conflicts.find(c=>c.section===id);
      assert.equal(conflict.firstCommitted,!ownerOnly);
      assert.equal(conflict.step,ownerOnly?'owner':'requester');
      assert.equal(conflict.base,source.base);
      assert.equal(conflict.expected,blob(destination));
      assert.deepEqual(conflict.publish,flags);
      assert.deepEqual(refused.retry,['publish','check',lock,...flags]);
      assert.equal(refused.review,undefined);
      assert.equal(refused.verified,undefined);
      assert.equal(snapshot(),before);
    }
    for(const change of [[],[entry(ownerOnly?blob(combined):receipt.expected)],
      [{...entry(blob(destination)),from:'d'.repeat(40)}],[{...entry(blob(destination)),mode:'100755'}],
      [entry(blob(destination)),{...entry('e'.repeat(40)),path:file+'.meta'}]]){
      repo.staged=change;
      const plain=await check('--reviewed-shared');
      assert.equal(plain.retry,undefined);
      assert.ok(!plain.conflicts.some(c=>c.firstCommitted!==undefined||c.publish));
      const refused=await check(...flags);
      assert.ok(refused.conflicts.some(c=>c.reason==='separate-section-mismatch'));
      assert.equal(refused.review,undefined);
    }
    repo.staged=[entry(blob(destination))];
    const {review,separate}=await check(...flags);
    assert.ok(review);
    assert.equal(separate[0].step,ownerOnly?'owner':'requester');
    repo.head=commit.repeat(40);
    repo.committed=repo.staged;
    repo.staged=[];
    const verify=()=>publish(who,'verify',lock,review,...flags);
    const bytes=source.bytes;
    source.bytes=Buffer.concat([bytes,Buffer.from('another edit\n')]);
    await assert.rejects(verify(),/since review/);
    source.bytes=bytes;
    const missing=await publish(who,'verify',lock,review,'--reviewed-shared');
    assert.deepEqual(missing.retry,['publish','verify',lock,review,...flags]);
    assert.equal(missing.verified,undefined);
    assert.equal(missing.review,undefined);
    assert.ok(missing.conflicts.some(c=>c.reason==='review-mismatch'));
    assert.equal((await publish(who,'verify',lock,'e'.repeat(64))).retry,undefined);
    assert.equal((await verify()).verified,true);
    repo.committed[0].to='d'.repeat(40);
    assert.ok((await verify()).conflicts.length);
    await publish(who,'release',lock);
    Object.assign(source,{original:destination,base:blob(destination),commit:repo.head});
    if(ownerOnly){
      const {checked:[next],conflicts}=await ask(mover,'recheck',id);
      assert.deepEqual(conflicts,[]);
      assert.equal(next.expected,blob(combined));
      if(anchored==='shifted'){
        assert.deepEqual(next.mapping.map(m=>m.baseLine),[489,490,491,492,493,494,495,496,497]);
        assert.equal(next.mapping.at(-1).changed,false);
      }
      assert.deepEqual(next.publish,['--separate',id,'--reviewed-shared']);
      assert.equal(snapshot(),before);
    }
  }
  assert.equal((await ask(mover,'separate',id)).step,'complete');
  assert.equal(snapshot(),before);
  assert.equal(db.list().length,0);
});

test('missing separate flags preserve the module scope, existing flags and both requester targets',async t=>{
  const {db,source,id,repo,remainder,combined,entry}=await separateFixture(t,false);
  const sibling='Assets/Surface/Another.shader';
  await fileCommand(db,roots,existing,['claim',side,sibling]);
  const ask=(who,...argv)=>sectionCommand(db,roots,who,argv,{read:async()=>source});
  const {id:other}=await ask(mover,'propose',side,sibling,'4,6','--tag','update','--existing');
  await ask(existing,'accept',other);
  await ask(mover,'review',other);
  Object.assign(source,{commit:'2'.repeat(40),original:remainder,base:blob(remainder)});
  const parent={...repo,pin:source.commit};
  Object.assign(repo,{key:'module',nested:true,head:source.commit});
  const publish=(...args)=>publicationCommand(db,roots,mover,args,async()=>structuredClone([parent,repo]),undefined,
    async(root,path,locked)=>{
      assert.equal(db.db.isTransaction,false);
      assert.equal(locked,repo.head);
      assert.ok([file,sibling].includes(path));
      return source;
    });
  const {id:lock}=await publish('begin',side,'--module','Assets/Surface');
  repo.staged=[file,sibling].map(path=>({...entry(blob(combined)),path:path.split('/').at(-1)}));
  for(const supplied of [[],['--separate',other]]){
    const refused=await publish('check',lock,'--core',side,...supplied,'--reviewed-shared');
    const missing=supplied.length?[id]:[id,other];
    assert.deepEqual(refused.retry,['publish','check',lock,'--core',side,...supplied,
      ...missing.flatMap(s=>['--separate',s]),'--reviewed-shared']);
    assert.ok(refused.conflicts.every(c=>c.firstCommitted&&c.expected===blob(combined)));
    assert.equal(refused.review,undefined);
    assert.ok((await publish(...refused.retry.slice(1))).review);
  }
});

for(const change of ['index','owner','lock','history'])test('a changed '+change+' during omitted flag diagnosis cannot produce a retry',async t=>{
  const {db,source,id,repo,remainder,combined,entry,publish,files}=await separateFixture(t,false);
  Object.assign(source,{commit:'2'.repeat(40),original:remainder,base:blob(remainder)});
  repo.head=source.commit;
  const {id:lock}=await publish(mover,'begin',side);
  repo.staged=[entry(blob(combined))];
  const previous=source.history;
  let read=false;
  source.history=async()=>{
    read=true;
    assert.equal(db.db.isTransaction,false);
    if(change==='index')repo.staged[0].to='7'.repeat(40);
    if(change==='owner')await files('other','share');
    if(change==='history')throw Error('no history');
    if(change==='lock')db.sql('DELETE FROM git_publications WHERE id=?').run(lock);
    return previous();
  };
  const check=publish(mover,'check',lock,'--reviewed-shared');
  if(change==='lock')await assert.rejects(check,/Lost Git reservation/);
  else{
    const result=await check;
    assert.ok(result.conflicts.some(c=>c.section===id));
    assert.equal(result.retry,undefined);
    assert.equal(result.review,undefined);
    assert.ok(!result.conflicts.some(c=>c.firstCommitted!==undefined||c.publish));
  }
  assert.equal(read,true);
});

for(const cause of ['sidecar','binding','mode','history','other request','owner changed','wrong author','review bytes']){
  test('separate publication refuses uncertain '+cause,async t=>{
    const {ask,db,source,id,publish,repo,entry,remainder,files}=await separateFixture(t,true);
    if(cause==='sidecar')source.meta='other';
    if(cause==='binding')source.binding='b'.repeat(64);
    if(cause==='mode')source.mode='100755';
    if(cause==='history'){
      Object.assign(source,{base:blob(remainder),original:remainder,history:async()=>Buffer.from('bad')});
    }
    if(cause==='owner changed'){await files(existing,'release');await files(existing,'claim');}
    if(cause==='review bytes')db.sql("UPDATE file_sections SET body=json_set(body,'$.expected',?) WHERE id=?")
      .run('f'.repeat(40),id);
    if(cause==='other request')db.sql('INSERT INTO file_sections SELECT ?,side,name,?,expires,body FROM file_sections WHERE id=?')
      .run('second','third',id);
    if(cause==='wrong author'){
      const batch=await publish(mover,'begin',side);
      repo.staged=[entry(blob(remainder))];
      const refused=await publish(mover,'check',batch.id,'--separate',id,'--reviewed-shared');
      assert.ok(refused.conflicts.some(c=>c.reason==='separate-section-mismatch'));
      return;
    }
    await assert.rejects(ask(existing,'separate',id),/review|registration|objects|Multiple/i);
  });
}

test('an independent owner cannot publish another anchored split through a whole-file acknowledgment',async t=>{
  const {db,review,source,projected}=await anchorFixture(t);
  await review();
  const repo={side,nested:false,head:source.commit,key:'root',ref:'refs/heads/main',staged:[]};
  const run=(who,...args)=>publicationCommand(db,roots,who,args,async()=>[structuredClone(repo)]);
  const lock=await run(existing,'begin',side);
  repo.staged=[{path:file,kind:'M',from:source.base,to:blob(source.bytes),mode:source.mode,fromMode:source.mode}];
  const res=await run(existing,'check',lock.id,'--reviewed-shared');
  assert.equal(res.conflicts[0].reason,'pending-anchored-split');
  await run(existing,'release',lock.id);
  repo.head='3'.repeat(40);
  const stage=repo.staged;
  repo.staged=[];
  const mine=await run(mover,'begin',side);
  repo.staged=[{...stage[0],to:blob(projected)}];
  assert.equal((await run(mover,'check',mine.id,'--reviewed-shared')).conflicts[0].reason,'section-head-changed');
});

test('anchored edits span a large file without whole-file alignment and preserve the BOM and line endings',async t=>{
  const {source,ask}=await anchorFixture(t);
  const rows=Array.from({length:5000},(_,i)=>'source '+i);
  const original=encode(rows),other=rows.slice();
  other[3]='first foreign change';
  other.splice(2200,0,'unrelated insertion');
  other[4990]='last foreign change';
  Object.assign(source,{original,base:blob(original),bytes:encode(other,'\r\n')});
  const {id}=await ask(mover,'propose',side,file,'after:0+1,after:400+1,after:4001-1,after:5001+1','--tag','wide');
  await ask(existing,'accept',id);
  other.push('end');
  other.splice(4001,1);
  other.splice(400,0,'middle');
  other.unshift('start');
  source.bytes=encode(other,'\r\n');
  rows.push('end');
  rows.splice(4000,1);
  rows.splice(400,0,'middle');
  rows.unshift('start');
  const result=await ask(mover,'review',id);
  assert.equal(result.expected,blob(encode(rows)));
  assert.deepEqual(result.mapping.map(x=>x.baseAfter),[0,400,4000,5000]);
});


test('acknowledging one remappable request only silences the exact observed revision for that owner',async t=>{
  const {db,files,ask,list,source,fixture:f}=await anchorFixture(t);
  source.binding='a'.repeat(64);
  await files('second','share');
  const {id}=await ask(mover,'propose',side,file,'13','--tag','move');
  const ack=list(existing)[0].acknowledge.slice(1,-1);
  const note='after my test';
  for(const who of [mover,'other'])await assert.rejects(ask(who,...ack,note),/named owner/);
  await ask(existing,...ack,note);
  assert.equal(list(existing)[0].awaitingMe,true);
  assert.equal(list(mover)[0].acknowledgements[0].condition,note);
  assert.equal(list('other')[0].acknowledgements,undefined);
  assert.equal(list('second')[0].acknowledgements,undefined);
  assert.equal((await ask('second','accept',id)).state,'pending');
  assert.equal(list(mover)[0].acknowledgements[0].owner,existing);
  assert.equal((await ask(existing,'recheck',id)).checked[0].changed,false);
  assert.equal(list(mover)[0].acknowledgements.length,1);
  f.now+=5000;
  source.bytes=Buffer.from('inserted above\r\n'+source.bytes.toString());
  const result=await ask(mover,'recheck',id);
  assert.deepEqual(result.conflicts,[]);
  assert.equal(result.checked[0].selection,'14');
  const refreshed=list(existing)[0];
  assert.equal(refreshed.acknowledgements,undefined);
  assert.notDeepEqual(refreshed.acknowledge.slice(1,-1),ack);
  assert.equal(list(mover)[0].acknowledgements,undefined);
  await assert.rejects(ask(existing,...ack,note),/scope or contacts changed/);
  assert.equal((await ask(existing,'accept',id)).state,'pending');
  assert.equal((await ask('second','accept',id)).state,'accepted');
  await ask(existing,'close',id);
  assert.equal(db.sql('SELECT count(*) AS n FROM section_acknowledgements').get().n,0);
});

// A document's proposed line can be surrounded by edits from two unrelated
// tasks and new lines above. Recheck may move the request, never accept it.
for(const mode of ['before','existing','anchored','existing anchor','renewal','partial','unchanged']){
  test('pending recheck preserves the exact base and leaves approval to participants: '+mode,async t=>{
    const anchored=mode.includes('anchor'),late=mode.startsWith('existing');
    const f=await anchorFixture(t,late&&anchored);
    const {db,ask,source,list,updated}=f;
    source.meta=null;
    source.binding='a'.repeat(64);
    if(mode==='partial'||mode==='unchanged')await f.files('second','share');
    const original=textRows.slice();
    original[10]='proposed line';
    const applied=encode(original);
    const other=textRows.slice();
    other.splice(1,0,'earlier one','earlier two');
    if(late)other[12]='proposed line';
    if(!anchored)source.bytes=encode(other,'\r\n');
    const request=anchored?await f.start():await ask(mover,'propose',side,file,'13','--tag','doc',...(late?['--existing']:[]));
    const {id,expires}=request;
    assert.equal(request.pendingSince,f.fixture.now);
    f.fixture.now+=5000;
    if(mode==='partial'||mode==='unchanged')await ask('second','accept',id);
    if(mode==='renewal'){f.fixture.now+=100;await f.files(existing,'claim');}
    source.commit='2'.repeat(40);
    if(mode!=='unchanged'){
      source.bytes=anchored?Buffer.from(source.bytes.toString().replace('unrelated uncommitted','someone else')):
        Buffer.from(source.bytes.toString().replace('earlier two','earlier two\r\nnew third').replace('base 21','someone else'));
      await assert.rejects(ask(existing,'accept',id),/files recheck/);
    }
    const pending=list(existing);
    checkPendingFiles(roots,pending,(_name,optional)=>optional?null:source.bytes);
    assert.equal(pending[0].pendingSnapshot.worktree,mode==='unchanged'?'same':'file-changed');
    checkPendingFiles(roots,pending,(_name,optional)=>optional?Buffer.from('meta'):source.bytes);
    assert.equal(pending[0].pendingSnapshot.worktree,'metadata-changed');
    assert.equal(pending[0].pendingSnapshot.mapping,'proposal');
    assert.equal((await ask('stranger','recheck',id)).conflicts.length,1);
    const result=await ask(mode==='existing'?mover:existing,'recheck',id);
    assert.deepEqual(result.conflicts,[]);
    const [receipt]=result.checked;
    assert.equal(receipt.state,'pending');
    assert.equal(receipt.expires,expires);
    assert.equal(receipt.cleared,Number(mode==='partial'));
    assert.equal(list(existing)[0].pendingSince,mode==='unchanged'?request.pendingSince:f.fixture.now);
    assert.equal(receipt.changed,mode!=='unchanged');
    if(!anchored){
      assert.equal(receipt.previous,'13');
      assert.equal(receipt.selection,mode==='unchanged'?'13':'14');
      assert.equal(receipt.mapping[0].baseLine,11);
    }
    assert.equal(list(mover)[0].state,'pending');
    if(mode==='partial')assert.equal((await ask('second','accept',id)).state,'pending');
    assert.equal((await ask(existing,'accept',id)).state,'accepted');
    if(anchored)source.bytes=Buffer.from(updated.toString().replace('unrelated uncommitted','someone else'));
    else if(!late)source.bytes=Buffer.from(source.bytes.toString().replace('base 11','proposed line'));
    const review=await ask(mover,'review',id);
    assert.equal(review.expected,blob(anchored?f.projected:applied));
    assert.doesNotMatch(db.sql('SELECT body FROM file_sections').get().body,/someone else|proposed line|earlier two/);
  });
}

for(const selection of ['12',beforeGaps,mixedBefore])for(const late of [false,true])
test('approved selection rechecks before writing without another approval: '+selection+' existing='+late,async t=>{
  const {ask,source,db,files,list,fixture:f}=await anchorFixture(t);
  const owner=textRows.slice();
  owner[29]='owner edit';
  source.binding='a'.repeat(64);
  const edit=selection===beforeGaps?applyGaps:selection===mixedBefore?editMixed:rows=>rows.map((v,i)=>i===11?'new line':v);
  const before=late?edit(owner):owner;
  source.bytes=encode(before,'\r\n');
  const {id,expires}=await ask(mover,'propose',side,file,late&&selection===beforeGaps?afterGaps:
    late&&selection===mixedBefore?mixedAfter:selection,'--tag','request',...(late?['--existing']:[]));
  await ask(existing,'accept',id);
  source.bytes=encode(['new owner prefix',...before],'\r\n');
  source.commit='3'.repeat(40);
  f.now+=5;
  await files(existing,'claim');
  const {checked,conflicts}=await ask(mover,'recheck',id);
  assert.deepEqual(conflicts,[]);
  const [remap]=checked;
  assert.equal(remap.state,'accepted');
  assert.equal(remap.changed,true);
  assert.equal(remap.cleared,0);
  assert.equal(remap.expires,expires);
  assert.deepEqual(remap.accepted,[existing]);
  assert.equal(remap.next,'files review '+id);
  assert.equal(remap.mapping[0].line??remap.mapping[0].after,(selection==='12'?12:selection===beforeGaps?6:3)+1);
  assert.equal(list(mover)[0].state,'accepted');
  assert.equal((await ask(mover,'recheck',id)).checked[0].changed,false);
  source.bytes=encode(['new owner prefix',...edit(owner)],'\r\n');
  const reviewed=await ask(mover,'review',id);
  assert.equal(reviewed.expected,blob(encode(edit(textRows))));
  assert.equal(reviewed.state,'reviewed');
  assert.doesNotMatch(db.sql('SELECT body FROM file_sections').get().body,/owner edit|owner prefix|new line/);
  assert.equal(db.list().length,0);
});

for(const accepted of [false,true])for(const mode of ['target','deleted','duplicate','metadata','binding','mode','git object','owner','reclaimed',
  'expired','closed','anchor','old proof','different eol','existing content','during read']){
  test((accepted?'accepted':'pending')+' recheck refuses changed inputs or approvals: '+mode,async t=>{
    const f=await anchorFixture(t),{ask,source,db,files}=f;
    source.binding='f'.repeat(64);
    const late=mode==='existing content';
    if(late)source.bytes=Buffer.from(source.bytes.toString().replace('base 12','my replacement'));
    const {id,expires}=mode==='anchor'?await f.start():
      await ask(mover,'propose',side,file,'12','--tag','doc',...(late?['--existing']:[]));
    if(accepted)await ask(existing,'accept',id);
    const change=(old,value)=>{source.bytes=Buffer.from(source.bytes.toString().replace(old,value));};
    if(mode==='target')change('base 12','other task');
    if(mode==='duplicate')change('base 12','base 12\r\nbase 12');
    if(mode==='deleted')change('base 12\r\n','');
    if(mode==='different eol')change('base 12\r\n','base 12\n');
    if(mode==='existing content')change('my replacement','other replacement');
    if(mode==='anchor')change('base 6','anchor changed');
    if(mode==='metadata')source.meta=null;
    if(mode==='binding')source.binding='1'.repeat(64);
    if(mode==='mode')source.mode='100755';
    if(mode==='git object')source.base='1'.repeat(40);
    if(mode==='expired')f.fixture.now=expires;
    if(mode==='closed')await ask(mover,'close',id);
    if(mode==='owner')await files('third','share');
    if(mode==='reclaimed'){await files(existing,'release');await files(existing,'claim');}
    if(mode==='old proof')db.sql("UPDATE file_sections SET body=json_remove(body,'$.pendingProof') WHERE id=?").run(id);
    const previous=db.sql('SELECT body FROM file_sections WHERE id=?').get(id);
    if(mode==='during read'){
      const wait=Promise.withResolvers(),ready=Promise.withResolvers();
      f.fixture.read=async()=>{ready.resolve();await wait.promise;return source;};
      const request=ask(mover,'recheck',id);
      await ready.promise;
      assert.equal(db.db.isTransaction,false);
      await ask(existing,'close',id);
      wait.resolve();
      assert.match((await request).conflicts[0].reason,/changed or expired/);
      assert.equal(db.sql('SELECT body FROM file_sections WHERE id=?').get(id),undefined);
      return;
    }
    const result=await ask(accepted?mover:existing,'recheck',id);
    assert.equal(result.conflicts.length,1,mode);
    assert.equal(result.checked.length,0);
    assert.deepEqual(db.sql('SELECT body FROM file_sections WHERE id=?').get(id),previous);
    if(mode==='reclaimed')await assert.rejects(ask(existing,'accept',id),/owners changed/);
  });
}

async function sharedReview(t,{late=true,plain=false,acceptOnly=false}={}){
  const f=await fixture(t);
  const original=encode(textRows),selection=plain?'9':'9,after:9+1';
  const update=rows=>{
    const next=rows.slice();
    next[8]='requester replacement';
    if(!plain)next.splice(9,0,'requester insertion');
    return next;
  };
  const edit=textRows.slice();
  edit[26]='original file owner';
  const combined=update(edit),written=encode(combined);
  Object.assign(f.source,{original,base:blob(original),commit:'1'.repeat(40),history:async()=>original,
    binding:'a'.repeat(64),bytes:late?written:encode(edit)});
  const {id}=await f.ask(mover,'claim',side,'--tag','section','--lines',selection,file,...(late?['--existing']:[]));
  await f.ask(existing,'accept',id);
  f.source.bytes=written;
  if(!acceptOnly)await f.ask(mover,'review',id);
  const read=()=>JSON.parse(f.db.sql('SELECT body FROM file_sections WHERE id=?').get(id).body);
  const inbox=(who=mover)=>pendingSections(f.db,who,[side],f.now);
  return {...f,id,readSection:read,edit,update,written,combined,selection,inbox,tick:()=>f.now+=1000};
}

for(const plain of [true,false])for(const late of [true,false])for(const shift of [true,false])
test('the sole original owner can prove a reviewed split after outside edits '+[plain,late,shift],async t=>{
  const f=await sharedReview(t,{plain,late});
  const {id,ask,source,readSection,edit,combined,selection,inbox}=f;
  const before=readSection();
  edit[30]=combined[plain?30:31]='later independent edit';
  if(shift){edit.unshift('line before');combined.unshift('line before');}
  source.commit='2'.repeat(40);
  source.bytes=encode(combined);
  await assert.rejects(ask(existing,'separate',id),/files recheck/);
  const result=await ask(existing,'recheck',id);
  assert.deepEqual(result.conflicts,[]);
  assert.equal(result.checked[0].expected,before.expected);
  assert.equal(result.checked[0].selection,shift?(plain?'10':'10,after:10+1'):selection);
  assert.equal(result.checked[0].next,'files separate '+id);
  const after=readSection();
  for(const key of ['approval','accepted','requester','id','owners','expected','base','binding','mode','meta','expires'])
    assert.deepEqual(after[key],before[key]);
  assert.equal(inbox(),undefined);
  const owner=await ask(existing,'separate',id);
  assert.equal(owner.first.to,blob(encode(edit)));
  assert.equal(owner.second.to,blob(encode(combined)));
  assert.equal(owner.step,'owner');
  assert.equal((await ask(mover,'separate',id)).publish,undefined);
  assert.equal((await ask(mover,'recheck',id)).checked[0].expected,before.expected);
});

for(const fault of ['selection','anchor','meta','binding','mode','base','index','concurrent bytes','new owner','reclaimed','closed','stranger'])
test('owner recheck preserves the original proof on '+fault,async t=>{
  const f=await sharedReview(t);
  const {ask,id,source,combined,readSection,files,inbox}=f;
  const before=readSection();
  if(fault==='selection')combined[8]='different replacement';
  if(fault==='anchor')combined[7]='changed anchor';
  if(fault==='meta')source.meta='other';
  if(fault==='binding')source.binding='b'.repeat(64);
  if(fault==='mode')source.mode='100755';
  if(fault==='base')source.base='3'.repeat(40);
  if(fault==='reclaimed'){await files(existing,'release');await files(existing,'claim');}
  combined[28]='unrelated';
  source.bytes=encode(combined);
  source.refresh=async sidecar=>{
    assert.equal(sidecar,true);
    if(fault==='index')throw Error('Staged metadata');
    if(fault==='new owner')await files('third','share');
    if(fault==='closed')await ask(mover,'close',id);
    if(fault==='concurrent bytes')return {...source,bytes:f.written};
    return source;
  };
  const {checked,conflicts}=await ask(fault==='stranger'?'other':existing,'recheck',id);
  assert.equal(checked.length,0);
  assert.equal(conflicts.length,1);
  if(fault!=='closed')assert.deepEqual(readSection(),before);
  if(['selection','anchor','meta','binding','mode','base'].includes(fault)){
    assert.deepEqual(conflicts[0].requesterAction,['files','recheck',id]);
    assert.deepEqual(inbox()[0].requesterAction,conflicts[0].requesterAction);
  }else assert.equal(inbox(),undefined);
});

test('a requester-only first review sends one private reminder without granting the owner review or adoption',async t=>{
  const {db,id,ask,inbox,readSection,now,tick}=await sharedReview(t,{acceptOnly:true,late:false});
  assert.equal(watchFiles(db,[side],mover,now).waitReason,undefined);
  const initial=readSection();
  for(let i=0;i<2;i++){
    const result=await ask(existing,'recheck',id);
    assert.deepEqual(result.conflicts[0].requesterAction,['files','review',id]);
    tick();
  }
  assert.deepEqual(readSection(),initial);
  const notifications=inbox();
  assert.equal(notifications.length,1);
  assert.equal(notifications[0].pendingSince,now);
  assert.equal(notifications[0].requestedBy,existing);
  assert.equal(notifications[0].acknowledge,undefined);
  assert.equal(inbox(existing),undefined);
  assert.equal(inbox('third'),undefined);
  assert.equal(watchFiles(db,[side],mover,now).waitReason,'section-request');
  assert.match(sectionReminder(notifications),/requester review/);
  await ask(mover,'review',id);
  assert.equal(inbox(),undefined);
});

for(const clear of ['release','recheck','close','expiry'])
test('requester reminder ends after '+clear,async t=>{
  const {id,ask,inbox,combined,source,written,files,db,readSection}=await sharedReview(t);
  const expected=readSection().expected;
  combined[9]='changed insertion';
  source.bytes=encode(combined);
  await ask(existing,'recheck',id);
  assert.equal(inbox().length,1);
  assert.doesNotMatch(JSON.stringify(inbox()),/changed insertion|requester replacement/);
  if(clear==='expiry'){
    assert.equal(pendingSections(db,mover,[side],readSection().expires),undefined);
    return;
  }
  if(clear==='close')await ask(existing,'close',id);
  if(clear==='release')await files(existing,'release');
  if(clear==='recheck'){
    source.bytes=written;
    assert.equal((await ask(mover,'recheck',id)).checked[0].expected,expected);
  }
  assert.equal(inbox(),undefined);
});

async function reviewed(t){
  const f=await fixture(t);
  f.source.commit='1'.repeat(40);
  const {id,expires}=await f.ask(mover,...args);
  await f.ask(existing,'accept',id);
  f.source.bytes=edited;
  assert.equal((await f.ask(mover,'review',id)).expected,expected);
  f.source.bytes=Buffer.from(edited.toString().replace('new color','new line\r\nnew color'));
  return {...f,id,expires,renew:async()=>{f.now+=1000;await f.files(existing,'claim');}};
}

function recordOwnerPatch(f,modify=()=>{},writer=existing){
  const {db,source}=f;
  const patch=db.create({kind:'patch',mask:1,who:writer,token:'writer',version:'source'});
  db.register(patch,'writer');
  assert.ok(db.claim(patch,'writer'));
  assert.ok(db.start(patch,'writer',null));
  const hash=createHash('sha256').update(source.bytes).digest('hex');
  const publication={mask:1,files:[{side,path:file,hash,meta:source.meta}]};
  modify(publication.files[0],publication);
  db.complete(patch,'succeeded',{code:0,publication,published:[{side,relative:file,published:hash}]});
  return db.read(patch);
}

async function cohort(t){
  const f=await fixture(t),other='second',participants=[existing,other,mover];
  for(const who of [mover,other])await f.files(who,'share');
  const original=encode(textRows),combined=textRows.slice();
  combined[20]='second edit';
  combined.splice(8,1,'first edit','first insertion');
  Object.assign(f.source,{original,base:blob(original),commit:'1'.repeat(40),history:async()=>original,
    binding:'a'.repeat(64),bytes:encode(combined)});
  async function review(who,lines){
    const {id}=await f.ask(who,'claim',side,'--tag','split','--lines',lines,file,'--existing');
    for(const owner of participants)if(owner!==who)await f.ask(owner,'accept',id);
    return f.ask(who,'review',id);
  }
  const first=await review(mover,'9,after:9+1'),second=await review(other,'22');
  const snapshot=()=>f.db.sql('SELECT body FROM file_sections ORDER BY rowid').all();
  return {...f,first,second,review,combined,other,snapshot};
}

test('same file cohort can recheck a single proven patch and preview only each approved object',async t=>{
  const f=await cohort(t),{ask,first,second,combined,other,source,publish}=f;
  const original=f.snapshot().map(row=>JSON.parse(row.body));
  combined.unshift('owner prefix');
  source.bytes=encode(combined);
  const patch=recordOwnerPatch(f);
  for(const p of [first,second]){
    const stale=f.list(p.requester).find(s=>s.id===p.id);
    assert.equal(stale.state,'recheck-owners');
    assert.deepEqual(stale.recheck,['files','recheck',p.id]);
    const {checked,conflicts}=await ask(p.requester,'recheck',p.id);
    assert.deepEqual(conflicts,[]);
    assert.equal(checked[0].patchSeq,patch.seq);
    assert.equal(checked[0].expected,p.expected);
  }
  assert.deepEqual(f.snapshot().map(row=>JSON.parse(row.body).approval),original.map(s=>s.approval));
  const third=await f.review(existing,'after:0+1');
  const before=f.snapshot();
  for(const p of [first,second,third]){
    const info=await ask(p.requester,'separate',p.id);
    assert.equal(info.step,'requester-first');
    assert.deepEqual(info.first,{owner:p.requester,from:source.base,to:p.expected});
    assert.deepEqual(info.publish,['--reviewed-shared']);
    assert.equal(info.second,undefined);
  }
  assert.equal((await ask(other,'separate',first.id)).publish,undefined);
  const {id:lock,sectionOrder:order}=await publish('begin',side);
  assert.deepEqual(order.cycles,[]);
  assert.equal(order.first.length,1);
  assert.deepEqual(order.first[0].independent.sort(),[existing,other].sort());
  assert.deepEqual(order.after,[]);
  for(const picked of [blob(source.bytes),second.expected,third.expected]){
    f.stage(picked,file,source.base);
    assert.ok((await publish('check',lock,'--reviewed-shared')).conflicts.length);
  }
  f.stage(first.expected,file,source.base);
  await assert.rejects(publish('check',lock,'--separate',first.id,'--reviewed-shared'),/Multiple original file owners/);
  const {conflicts,review}=await publish('check',lock,'--reviewed-shared');
  assert.deepEqual(conflicts,[]);
  f.commit();
  assert.equal((await publish('verify',lock,review,'--reviewed-shared')).verified,true);
  await publish('release',lock);
  assert.deepEqual(f.snapshot(),before);
});

for(const scenario of ['wrong final bytes','two writers','lost identity','same region','subsequent patch','different meta'])
test('same file cohort retains original approval on '+scenario,async t=>{
  const f=await cohort(t),{source,db,first,combined,other}=f;
  const original=f.snapshot();
  if(scenario==='same region')combined[8]='changed under requester';
  combined.unshift('third edit');
  source.bytes=encode(combined);
  recordOwnerPatch(f,entry=>{if(scenario==='different meta')entry.meta=null;});
  if(scenario==='wrong final bytes')source.bytes=encode([...combined,'unobserved work']);
  if(scenario==='two writers')recordOwnerPatch(f,undefined,other);
  if(scenario==='lost identity')db.sql("UPDATE section_registrations SET identity='changed' WHERE owner=?").run(other);
  if(scenario==='subsequent patch')source.refresh=async()=>{recordOwnerPatch(f);return source;};
  const {conflicts}=await f.ask(mover,'recheck',first.id);
  assert.equal(conflicts.length,1);
  assert.deepEqual(f.snapshot(),original);
});

for(const fault of ['overlap','pending','row identity','close during read'])
test('same file peers cannot produce an ambiguous preview: '+fault,async t=>{
  const {ask,db,source,first,second}=await cohort(t);
  const row=db.sql('SELECT body FROM file_sections WHERE id=?').get(second.id);
  const peer=JSON.parse(row.body);
  if(fault==='overlap')Object.assign(peer,{mapping:first.mapping,anchored:first.anchored});
  if(fault==='pending')peer.state='pending';
  if(fault==='row identity')peer.id='mismatch';
  if(fault==='close during read')source.refresh=async()=>{
    db.sql('DELETE FROM file_sections WHERE id=?').run(second.id);
    return source;
  };
  db.sql('UPDATE file_sections SET body=? WHERE id=?').run(JSON.stringify(peer),second.id);
  await assert.rejects(ask(mover,'separate',first.id),/Multiple live requests|Section changed/);
});

test('same file cohort never hides different snapshots or bypasses concurrent metadata review',async t=>{
  const f=await cohort(t),{source,first,combined,other}=f;
  combined[30]='outside';
  source.bytes=encode(combined);
  assert.deepEqual((await f.ask(mover,'recheck',first.id)).conflicts,[]);
  const {sectionOrder}=await f.publish('status');
  assert.deepEqual(sectionOrder.cycles[0].owners,[mover,other].sort());
  source.refresh=async()=>({...source,meta:'changed'});
  await assert.rejects(f.ask(mover,'separate',first.id),/metadata/);
});

for(const actor of [existing,mover])for(const plain of [false,true])for(const late of [true,false])
test('reviewed split survives a verified disjoint patch by the same owner '+[actor,plain,late],async t=>{
  const f=await sharedReview(t,{plain,late}),before=f.readSection();
  f.combined.unshift('unrelated earlier patch');
  f.source.bytes=encode(f.combined);
  const patch=recordOwnerPatch(f);
  const stale=f.list(actor)[0];
  assert.equal(stale.state,'recheck-owners');
  assert.deepEqual(stale.recheck,['files','recheck',f.id]);
  await assert.rejects(f.ask(actor,'separate',f.id),/registration/);
  const {checked,conflicts}=await f.ask(actor,'recheck',f.id);
  assert.deepEqual(conflicts,[]);
  assert.equal(checked[0].patchSeq,patch.seq);
  assert.equal(checked[0].selection,plain?'10':'10,after:10+1');
  const after=f.readSection();
  assert.deepEqual(after.approval,before.approval);
  assert.equal(after.owners[0].seq,patch.seq);
  assert.equal(after.expires,before.expires);
  assert.equal(after.expected,before.expected);
  assert.equal(f.list(mover)[0].state,'reviewed');
  assert.equal((await f.ask(actor,'recheck',f.id)).checked[0].patchSeq,undefined);
  assert.ok(await f.ask(actor,'separate',f.id));
});

for(const scenario of ['missing','failed','wrong writer','other repository','wrong path','wrong side','wrong mask','different hash',
  'metadata','duplicate','overlap','anchor','other work','owner replaced','concurrent patch','not reviewed'])
test('ticket number does not authorize a split recheck: '+scenario,async t=>{
  const f=await sharedReview(t,{acceptOnly:scenario==='not reviewed'}),{db,id,source,combined}=f;
  const before=f.readSection();
  combined.unshift('early line');
  if(scenario==='overlap')combined[9]='changed inside';
  if(scenario==='anchor')combined[11]='changed immediately after the insertion';
  source.bytes=encode(combined);
  const patch=recordOwnerPatch(f,(entry,guard)=>{
    if(scenario==='wrong path')entry.path='Assets/Other.shader';
    if(scenario==='wrong side')entry.side='other';
    if(scenario==='wrong mask')guard.mask=3;
    if(scenario==='different hash')entry.hash='f'.repeat(64);
    if(scenario==='metadata')entry.meta=null;
    if(scenario==='duplicate')guard.files.push(entry);
  });
  if(scenario==='missing')db.sql('DELETE FROM patch_receipts').run();
  if(scenario==='failed')db.sql("UPDATE jobs SET state='failed' WHERE id=?").run(patch.id);
  if(scenario==='wrong writer')db.sql("UPDATE jobs SET owner='other' WHERE id=?").run(patch.id);
  if(scenario==='other repository')db.sql("UPDATE patch_receipts SET binding='other'").run();
  if(scenario==='other work')source.bytes=encode([...combined,'another unrecorded change']);
  if(scenario==='owner replaced')db.sql("UPDATE section_registrations SET identity='different'").run();
  if(scenario==='concurrent patch')source.refresh=async()=>{recordOwnerPatch(f);return source;};
  const result=await f.ask(mover,'recheck',id);
  assert.equal(result.conflicts.length,1,JSON.stringify(result));
  assert.deepEqual(f.readSection(),before);
});

for(const actor of [existing,mover])test('reviewed split survives a task label change by the same continuous registrant: '+actor,async t=>{
  const f=await sharedReview(t),{db,id,ask,list}=f;
  const before=f.readSection();
  f.tick();
  f.combined.unshift('outside the approved selection');
  f.source.bytes=encode(f.combined);
  await fileCommand(db,roots,existing,['claim',side,'--tag','authority-120',file],{now:()=>f.now+1000});
  assert.equal(list(mover)[0].state,'recheck-owners');
  const {checked,conflicts}=await ask(actor,'recheck',id);
  assert.deepEqual(conflicts,[]);
  assert.equal(checked[0].retagged,true);
  assert.equal(checked[0].selection,'10,after:10+1');
  assert.equal(checked[0].expected,before.expected);
  assert.equal(checked[0].expires,before.expires);
  assert.deepEqual(f.readSection().approval,before.approval);
  assert.equal(list(mover)[0].state,'reviewed');
  db.sql("UPDATE file_claims SET seq=77,tag='authority-121' WHERE owner=?").run(existing);
  assert.match((await ask(mover,'recheck',id)).conflicts[0].reason,/registration/);
});

test('batch recheck tolerates renewal and maps identical replacements to the original HEAD lines',async t=>{
  const {id,expires,renew,ask,list,db,stage,publish}=await reviewed(t);
  await renew();
  assert.equal(list(mover)[0].state,'recheck-owners');
  const {checked,conflicts}=await ask(mover,'recheck',id,'unknown');
  assert.deepEqual(checked,[{id,side,path:file,previous:'4,6',selection:'5,7',expected,expires}]);
  assert.equal(conflicts.length,1);
  assert.equal(conflicts[0].id,'unknown');
  assert.equal(list(existing)[0].state,'reviewed');
  assert.deepEqual(list(existing)[0].mapping.map(m=>m.baseLine),[3,5]);
  assert.equal((await ask(mover,'recheck',id)).checked[0].expected,expected);
  assert.doesNotMatch(db.sql('SELECT body FROM file_sections').get().body,/new color|new line|old path|new path/);
  const lock=await publish('begin',side);
  stage(blob(edited));
  assert.equal((await publish('check',lock.id,'--reviewed-shared')).conflicts[0].reason,'section-blob-mismatch');
  stage(expected);
  assert.ok((await publish('check',lock.id,'--reviewed-shared')).review);
  await publish('release',lock.id);
  await assert.rejects(ask(mover,'recheck',id,id),/distinct/);
  await assert.rejects(ask(mover,'recheck',...Array.from({length:65},(_,i)=>String(i))),/distinct/);
  assert.equal((await ask(existing,'recheck',id)).conflicts.length,1);
});

test('recheck never substitutes a new base, content, EOL, metadata, ambiguous alignment or projected object',async t=>{
  const {ask,id,source,db,renew,list}=await reviewed(t);
  await renew();
  const prior={...source};
  for(const change of [{commit:'2'.repeat(40)},{mode:'100755'},{base:'9'.repeat(40)},{meta:'b'},
    {bytes:Buffer.from(edited.toString().replace('new path','other'))},
    {bytes:Buffer.from(edited.toString().replace('new path','old path'))},
    {bytes:Buffer.from(edited.toString().replace('new path\r\n','new path\n'))},
    {bytes:Buffer.from(edited.toString().replace('new path','new path\r\ninserted'))}]){
    Object.assign(source,prior,change);
    const result=await ask(mover,'recheck',id);
    assert.equal(result.checked.length,0);
    assert.equal(result.conflicts.length,1);
    assert.equal(list(existing)[0].state,'recheck-owners');
  }
  Object.assign(source,prior);
  db.sql("UPDATE file_sections SET body=json_set(body,'$.expected',?)").run('9'.repeat(40));
  assert.match((await ask(mover,'recheck',id)).conflicts[0].reason,/projected/);
  db.sql("UPDATE file_sections SET body=json_remove(body,'$.approval')").run();
  assert.match((await ask(mover,'recheck',id)).conflicts[0].reason,/original commit/);
});

test('release and reclaim is not a renewal even with an identical name, tag and deadline',async t=>{
  const {files,ask,id,list}=await reviewed(t);
  await files(existing,'release');
  await files(existing,'claim');
  assert.equal(list(mover)[0].state,'recheck-owners');
  assert.match((await ask(mover,'recheck',id)).conflicts[0].reason,/registration/);
});

test('bulk recheck commits other files while a slow read is suspended and never revives a closed request',async t=>{
  const f=await fixture(t),{ask,source,db,list}=f;
  source.commit='1'.repeat(40);
  source.bytes=edited;
  const names=[file,'Assets/Other.shader','Assets/Last.shader'],ids=[];
  for(const path of names){
    if(path!==file)await fileCommand(db,roots,existing,['claim',side,path],{now:()=>f.now});
    const {id}=await ask(mover,'propose',side,path,'4,6','--tag','move','--existing');
    await ask(existing,'accept',id);
    await ask(mover,'review',id);
    ids.push(id);
  }
  source.bytes=Buffer.from(edited.toString().replace('new color','other\r\nnew color'));
  const resume=Promise.withResolvers(),third=Promise.withResolvers();
  f.read=async(_root,path)=>{
    assert.equal(db.db.isTransaction,false);
    if(path===file)await resume.promise;
    if(path===names[2])third.resolve();
    return source;
  };
  const run=ask(mover,'recheck',...ids);
  await third.promise;
  try{
    assert.equal(list(existing).find(s=>s.path===names[1]).selection,'5,7');
    await ask(existing,'close',ids[0]);
  }finally{resume.resolve();}
  const result=await run;
  assert.deepEqual(result.checked.map(c=>c.id),ids.slice(1));
  assert.deepEqual(result.conflicts.map(c=>c.id),[ids[0]]);
  assert.equal(list(existing).length,2);
});

test('a suspended recheck neither holds the database nor admits a new co-owner during the read',async t=>{
  const f=await fixture(t),{ask,files,source,db}=f;
  source.commit='1'.repeat(40);
  source.bytes=edited;
  const {id}=await ask(mover,...args,'--existing');
  await ask(existing,'accept',id);
  await ask(mover,'review',id);
  const paused=Promise.withResolvers(),resume=Promise.withResolvers();
  f.read=async()=>{paused.resolve();await resume.promise;return source;};
  const delayed=ask(mover,'recheck',id);
  await paused.promise;
  try{
    assert.equal(db.db.isTransaction,false);
    await files('third','share');
    const ticket=db.create({kind:'compile',mask:1,token:'token',version:null});
    db.register(ticket,'token');
    assert.ok(db.claim(ticket,'token'));
  }finally{resume.resolve();}
  assert.match((await delayed).conflicts[0].reason,/registration/);
});
