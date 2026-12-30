import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createStore} from './queue/store.mjs';
import {sectionCommand} from './queue/file-sections.mjs';
import {publicationCommand,publicationOrder,scanPublication} from './queue/publication.mjs';
import {checkPublicationBlobs,parseChanges} from './queue/publication-git.mjs';
import {fileCommand,retainedClaims} from './queue/file-claims.mjs';

const roots={first:'checkout-a',second:'checkout-b'};
const pick=['both','--module','Assets/Common'];
const sha=n=>n.toString(16).padStart(40,'0');
const before=sha(1),next=sha(2),consumer='Assets/Host.cs';
const plan=['--pin',next,'--no-consumer','first','--consumer','second',consumer];
const change=(path,from=sha(3),to=sha(4),mode='100644')=>({path,from,to,kind:'M',fromMode:mode,mode});
const link=()=>change('Assets/Common',before,next,'160000');

function fixture(t){
  const {Queue}=createStore('unused',3),db=new Queue(':memory:');
  t.after(()=>db.close());
  const rows=Object.keys(roots).flatMap((side,i)=>[false,true].map(nested=>({
    side,nested,head:nested?next:sha(10+i),ref:'refs/heads/main',key:side+Number(nested),
    pin:nested?undefined:before,staged:[]
  })));
  const [a,ac,b,bc]=rows;
  const context={db,a,ac,b,bc,reads:0};
  context.read=async(_roots,{sides,submodule})=>{
    assert.equal(db.db.isTransaction,false);
    context.reads++;
    const result=structuredClone(rows.filter(r=>sides.includes(r.side)&&(!r.nested||submodule)));
    if(!submodule)for(const repo of result)delete repo.pin;
    return result;
  };
  context.run=(who,...args)=>publicationCommand(db,roots,who,args,context.read);
  context.mine=(...args)=>context.run('one',...args);
  context.other=(...args)=>context.run('two',...args);
  context.begin=()=>context.mine('begin',...pick);
  context.stage=()=>{
    a.staged=[link()];b.staged=[link(),change(consumer)];
  };
  context.commit=(...targets)=>{
    for(const row of targets){
      row.committed=row.staged;row.staged=[];row.head=sha(98);
      if(row.committed.some(file=>file.path==='Assets/Common'))row.pin=next;
    }
  };
  return context;
}

for(const fault of ['none','stranger','renew','dirty-meta','unmerged','busy','section','other owner','wrong tag','partial'])
test('verified clean release rechecks exactly the owner task and both copies: '+fault,async t=>{
  const {db}=fixture(t),expires=Date.now()+60000;
  const add=(side,file,owner,tag='completed')=>db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,?,?)')
    .run(side,file.toLowerCase(),file,owner,tag,null,expires);
  const a='Assets/Paired.cs',b='Assets/Unfinished.cs',c='Assets/C.cs';
  for(const side of Object.keys(roots)){
    add(side,a,'one');
    add(side,b,'one');
  }
  add('first',c,'one');
  add('first','Assets/Other.cs','one','later');
  add('first','Assets/Shared.cs','one');
  add('first','Assets/Shared.cs','two');
  t.mock.method(fs,'lstatSync',name=>name.endsWith(path.sep+'.git')?{isDirectory:()=>true}:undefined);
  let changed=false;
  const run=async(cmd,args,{cwd})=>{
    assert.equal(cmd,'git');
    assert.equal(db.db.isTransaction,false);
    if(cwd===roots.first)return {stdout:''};
    if(changed){
      if(fault==='renew')db.sql("UPDATE file_claims SET expires=expires+1 WHERE owner='one' AND side='first' AND path=?").run(a);
      if(fault==='busy')throw Error('unavailable');
      if(fault==='section')db.sql('INSERT INTO file_sections VALUES(?,?,?,?,?,?)')
        .run('pending','first',a.toLowerCase(),'third',expires,'{}');
      if(fault==='other owner')add('first',a,'three');
    }
    return {stdout:' M '+b+'\0'+(changed?(fault==='dirty-meta'?'M  '+a+'.meta\0':fault==='unmerged'?'UU '+a+'\0':''):'')};
  };
  const view=await retainedClaims(db,roots,'one',Object.keys(roots),run);
  const group=view.releaseGroups.find(g=>g.tag==='completed');
  assert.deepEqual(group.entries.map(i=>view.clean[i].path),[c,a,a]);
  const args=group.command.slice(1);
  if(fault==='wrong tag')args[3]='later';
  if(fault==='partial')args[1]='first';
  const participant=fault==='stranger'?'two':'one';
  const files=()=>db.sql("SELECT side,path,owner FROM file_claims WHERE owner IN ('one','two') ORDER BY side,path,owner").all();
  const before=files();
  await assert.rejects(fileCommand(db,roots,'one',args.slice(0,-1),{run}),/Confirm delivery/);
  changed=true;
  const release=()=>fileCommand(db,roots,participant,args,{run});
  if(fault==='none'){
    const receipt=await release();
    assert.equal(receipt.changed.length,3);
    assert.deepEqual(files(),before.filter(row=>![a,c].includes(row.path)));
    await assert.rejects(release(),/Recheck files retained/);
  }else{
    await assert.rejects(release(),/Recheck files retained/);
    assert.deepEqual(files(),before);
  }
});

test('a new retained task reminder does no Git work for the old task or repeated tags',async t=>{
  const {db}=fixture(t);
  t.mock.method(fs,'lstatSync',name=>name.endsWith(path.sep+'.git')?{isDirectory:()=>true}:undefined);
  let calls=0;
  const run=async(_cmd,args)=>{
    assert.ok(args.includes('Assets/A.cs'));
    assert.equal(args.includes('Assets/B.cs'),false);
    calls++;
    return {stdout:''};
  };
  db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,?,?)')
    .run('second','assets/b.cs','Assets/B.cs','one','previous',null,Date.now()+60000);
  const claim=()=>fileCommand(db,roots,'one',['claim','first','--tag','new','Assets/A.cs'],{run});
  const first=await claim();
  assert.equal(first.otherTasks,1);
  assert.deepEqual(first.inspectRetained,['files','retained']);
  assert.equal((await claim()).inspectRetained,undefined);
  assert.equal(calls,2);
});

async function agreed(db,who,owner,side,file){
  await fileCommand(db,roots,owner,['claim',side,file]);
  const read=async()=>({base:sha(6),mode:'100644',original:Buffer.from('original\n'),
    bytes:Buffer.from('replacement\n'),commit:sha(7),meta:null});
  const run=(author,...args)=>sectionCommand(db,roots,author,args,{read});
  const {id}=await run(who,'propose',side,file,'1','--tag','move','--existing');
  await run(owner,'accept',id);
  await run(who,'review',id);
  return id;
}

test('a mutual split is visible before reserving, while busy and at verification without creating a new lock',async t=>{
  const f=fixture(t),{db,mine,other}=f;
  const a=await agreed(db,'one','two','second','Assets/Common/Data.cs');
  assert.deepEqual((await other('status')).sectionOrder.cycles,[]);
  const b=await agreed(db,'two','one','first','Assets/Test.cs');
  await agreed(db,'three','two','second','Assets/Common/Independent.cs');
  const scan=await scanPublication(roots,pick,f.read,plan=>publicationOrder(db,'one',plan));
  const order=scan.sectionOrder;
  assert.deepEqual(order.cycles[0].sections.map(s=>s.id),[a,b]);
  assert.deepEqual(order.cycles[0].owners,['one','two']);
  assert.equal(order.first[0].phase,'module');
  assert.equal(order.after[0].phase,'parent');
  assert.equal(order.cycles[0].mine,true);
  assert.equal((await mine('status')).active.length,0);
  const lock=await f.begin();
  assert.ok(lock.id);
  assert.deepEqual(lock.sectionOrder,order);
  const denied=await other('begin',...pick);
  assert.equal(denied.conflicts[0].reason,'publication-busy');
  assert.equal(denied.sectionOrder.cycles.length,1);
  f.stage();
  const checked=await mine('check',lock.id,...plan);
  assert.ok(checked.review);
  f.commit(f.a,f.b);
  const verified=await mine('verify',lock.id,checked.review,...plan);
  assert.equal(verified.verified,true);
  assert.deepEqual(verified.sectionOrder,order);
  await mine('release',lock.id);
  await sectionCommand(db,roots,'two',['close',b]);
  assert.deepEqual((await mine('status')).sectionOrder.cycles,[]);
  assert.deepEqual(db.list(),[]);
});

test('longer cycles are reported without merging unrelated groups, canceled or lapsed approvals',async t=>{
  const {db,mine}=fixture(t);
  for(const [i,[a,b]] of [['one','two'],['two','three'],['three','one'],['three','four'],['four','five'],['five','four']].entries())
    await agreed(db,a,b,'first','Assets/File'+i+'.cs');
  const snapshot=async()=>(await mine('status')).sectionOrder.cycles;
  const groups=await snapshot();
  assert.deepEqual(groups.map(g=>[g.mine,g.sections.length]),[[true,3],[false,2]]);
  db.sql("UPDATE file_sections SET expires=0 WHERE requester='two'").run();
  assert.deepEqual((await snapshot()).map(g=>g.owners),[['five','four']]);
  await fileCommand(db,roots,'five',['release','first','Assets/File4.cs']);
  assert.deepEqual(await snapshot(),[]);
});

test('reserving overlapping Git indexes is atomic even during a suspended read and never claims an Editor',async t=>{
  const ctx=fixture(t),{db,mine,other}=ctx;
  const read=ctx.read,gate=Promise.withResolvers();
  ctx.read=async(...args)=>{await gate.promise;return read(...args);};
  const first=mine('begin','first');
  const busy=await other('begin',...pick);
  assert.equal(busy.conflicts[0].reason,'publication-busy');
  assert.equal(busy.conflicts[0].prepared,0);
  assert.equal(ctx.reads,0);
  ctx.read=read;
  const right=await other('begin','second');
  assert.ok(right.id);
  const ticket=db.create({kind:'compile',mask:3,who:'three',token:'test',version:null});
  db.register(ticket,'test');
  assert.equal(db.claim(ticket,'test'),true);
  assert.deepEqual(db.list().map(j=>j.id),[ticket]);
  await other('release',right.id);
  assert.equal((await mine('status')).active.length,1);
  gate.resolve();
  const left=await first;
  await mine('release',left.id);
  const pair=await ctx.begin();
  assert.ok(pair.id);
  assert.equal((await other('begin','second')).conflicts[0].id,pair.id);
  assert.equal((await mine('begin','first')).conflicts[0].id,pair.id);
  assert.equal(db.read(ticket).state,'checking');
});

test('a large clean publication groups reminders without inferring delivery or offering a blind release',async t=>{
  const f=fixture(t),{db}=f,lock=await f.mine('begin','first'),at=Date.now();
  const rows=()=>db.sql('SELECT * FROM file_claims ORDER BY rowid').all();
  for(let i=0;i<18;i++){
    const p='Assets/Target'+i+'.cs';
    db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,?,?)')
      .run('first',p.toLowerCase(),p,'one',i<10?'long-task':'batch-'+i,i%2?11:null,at+60000);
  }
  const before=rows(),calls=[];
  t.mock.method(fs,'lstatSync',p=>p.endsWith(path.sep+'.git')?{isDirectory:()=>true}:undefined);
  const run=async(command,args)=>{
    assert.equal(db.db.isTransaction,false);
    calls.push(args.slice(args.indexOf('--')+1));
    return {stdout:''};
  };
  const receipt=await publicationCommand(db,roots,'one',['release',lock.id],f.read,undefined,undefined,run);
  const summary=receipt.claimReview;
  assert.equal(summary.cleanCount,18);
  assert.equal(summary.tasks.length,6);
  assert.equal(summary.omittedTasks,3);
  assert.equal(summary.tasks[0].withWriteTicket,5);
  assert.deepEqual(summary.tasks[0].inspect,['files','retained','first','--tag','long-task']);
  assert.doesNotMatch(JSON.stringify(summary),/Target|release-clean|digest|delivered/);
  const full=await retainedClaims(db,roots,'one',['first'],run,'long-task');
  assert.equal(full.clean.length,10);
  assert.equal(full.releaseGroups[0].entries.length,10);
  assert.equal(calls.length,2);
  assert.equal(calls[1].length,20);
  assert.ok(!calls[1].includes('Assets/Target10.cs'));
  assert.deepEqual(rows(),before);
});

// Suspend a clean-up observation after the publication. It must never
// hold the index, renew a file or hide the current section conversation.
test('publish release returns the index before checking personal Git-clean registrations',async t=>{
  const f=fixture(t),{db}=f;
  const lock=await f.mine('begin','first');
  const expires=Date.now()+60000,scope='first';
  const register=(side,file,owner='one',until=expires)=>db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,?,?)')
    .run(side,file.toLowerCase(),file,owner,'batch',51,until);
  const files=['Clean.cs','Shared.cs','Staged.cs','Dirty.cs','Metadata.cs','Unknown.cs','New.cs','Ignored.cs',
    'Renewed.cs','Released.cs','Linked.cs','Folder','Common/Nested.cs'];
  for(const file of files)register(scope,'Assets/'+file);
  db.sql('INSERT INTO claim_baselines VALUES(?,?,?,?,?)').run(scope,'assets/folder','one',Date.now(),'{"metaOnly":true}');
  register(scope,'Assets/Shared.cs','two');
  register(scope,'Assets/OnlyTheirs.cs','two');
  register(scope,'Assets/Expired.cs','one',Date.now()-1);
  register(scope,'Docs/Ledger.md');
  register('second','Assets/Other.cs');
  const root=roots.first,nested=path.join(root,'Assets','Common');
  t.mock.method(fs,'lstatSync',file=>{
    if(file===path.join(nested,'.git'))return {isFile:()=>true,isDirectory:()=>false};
    if([path.join(root,'.git'),path.join(root,'Assets'),nested,path.join(root,'Assets','Folder')].includes(file))
      return {isDirectory:()=>true,isFile:()=>false,isSymbolicLink:()=>false};
    if(file.endsWith('Linked.cs'))return {isSymbolicLink:()=>true};
  });
  const gate=Promise.withResolvers(),calls=[];
  const git=async(command,args,{cwd})=>{
    assert.equal(db.db.isTransaction,false);
    assert.equal(command,'git');
    assert.ok(args.includes('--no-optional-locks')&&args.includes('--literal-pathspecs')&&args.includes('status'));
    calls.push([cwd,args.slice(args.indexOf('--')+1)]);
    if(cwd===nested)return {stdout:''};
    await gate.promise;
    return {stdout:'M  Assets/Staged.cs\0 M Assets/Dirty.cs\0 M Assets/Metadata.cs.meta\0'+
      'UU Assets/Unknown.cs\0?? Assets/New.cs\0!! Assets/Ignored.cs\0'};
  };
  const release=publicationCommand(db,roots,'one',['release',lock.id],f.read,undefined,undefined,git);
  assert.equal(calls.length,1);
  assert.deepEqual((await f.mine('status')).active,[]);
  const next=await f.other('begin','first');
  assert.ok(next.id);
  db.sql("UPDATE file_claims SET expires=expires+1 WHERE path='Assets/Renewed.cs'").run();
  db.sql("DELETE FROM file_claims WHERE path='Assets/Released.cs'").run();
  const request={id:'new-request',side:scope,path:'Assets/Clean.cs',state:'pending',requester:'tester',route:'split',
    owners:[{owner:'one',tag:'batch',seq:51,expires}],accepted:[],selection:'59',expires};
  db.sql('INSERT INTO file_sections VALUES(?,?,?,?,?,?)').run(request.id,scope,'assets/clean.cs','tester',expires,JSON.stringify(request));
  const all=()=>db.sql('SELECT * FROM file_claims ORDER BY rowid').all();
  const before=all();
  gate.resolve();
  const {released,claimReview:review}=await release;
  assert.equal(released,lock.id);
  assert.deepEqual(all(),before);
  assert.deepEqual((await f.mine('status')).active.map(a=>a.id),[next.id]);
  assert.equal(review.active,12);
  assert.equal(review.changed,6);
  assert.equal(review.unconfirmed,2);
  assert.deepEqual(review.clean.map(c=>c.path),['Assets/Clean.cs','Assets/Common/Nested.cs','Assets/Folder','Assets/Shared.cs']);
  assert.equal(review.clean[0].sections,1);
  assert.equal(review.clean[3].shared,true);
  assert.ok(review.clean.every(c=>c.side===scope&&c.tag==='batch'&&c.seq===51));
  assert.deepEqual(review.clean[2].inspect,['files','check',scope,'Assets/Folder.meta']);
  assert.deepEqual(calls[1],[nested,['Nested.cs','Nested.cs.meta']]);
  assert.ok(calls[0][1].includes('Assets/Folder.meta')&&!calls[0][1].includes('Assets/Folder'));
  assert.doesNotMatch(JSON.stringify(calls),/Other.cs|OnlyTheirs|Expired|Docs|Linked/);
});

for(const mode of ['timeout','malformed','absent'])test('claim review leaves inconclusive Git evidence unconfirmed: '+mode,async t=>{
  const {db,mine,read}=fixture(t);
  const {id}=await mine('begin','first');
  db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,?,?)').run('first','assets/a.cs','Assets/A.cs','one','old',1,Date.now()+60000);
  t.mock.method(fs,'lstatSync',file=>mode!=='absent'&&file===path.join(roots.first,'.git')?{isDirectory:()=>true}:undefined);
  const receipt=await publicationCommand(db,roots,'one',['release',id],read,undefined,undefined,async()=>{
    if(mode==='timeout')throw Error('Git did not answer');
    return {stdout:' M Assets/A.cs'};
  });
  assert.equal(receipt.released,id);
  assert.deepEqual(receipt.claimReview,{active:1,changed:0,unconfirmed:1,clean:[]});
  assert.deepEqual((await mine('status')).active,[]);
});

test('pre-existing staged work and failed inspection never grant a reservation or alter the index',async t=>{
  const f=fixture(t);
  f.bc.staged=[change('Runtime/Core.cs')];
  const scan=await scanPublication(roots,pick,f.read);
  assert.equal(scan.drift.length,2);
  const result=await f.begin();
  assert.equal(result.id,undefined);
  assert.deepEqual(result.conflicts,[{side:'second',nested:true,reason:'preexisting-index'}]);
  assert.deepEqual(f.bc.staged,[change('Runtime/Core.cs')]);
  assert.deepEqual((await f.mine('status')).active,[]);
  f.read=async()=>{throw Error('index.lock');};
  await assert.rejects(f.begin(),/index.lock/);
  assert.deepEqual((await f.mine('status')).active,[]);
});

test('explicit verified recovery never steals staged work or lets a stale holder release its successor',async t=>{
  const {mine,other,begin,a,db}=fixture(t);
  const {id}=await begin();
  db.sql('UPDATE git_publications SET started=1 WHERE id=?').run(id);
  assert.equal((await other('begin','first')).conflicts[0].id,id);
  await assert.rejects(other('release',id),/another conversation/);
  await assert.rejects(other('check',id,...plan),/another conversation/);
  await assert.rejects(other('recover',id,'one'),/Verify/);
  await assert.rejects(other('recover',id,'someone','--verified'),/Verify/);
  a.staged=[link()];
  assert.equal((await other('recover',id,'one','--verified')).conflicts[0].reason,'preexisting-index');
  a.staged=[];
  assert.equal((await other('recover',id,'one','--verified')).released,id);
  const nextLock=await other('begin','second');
  await assert.rejects(mine('release',id),/released/);
  assert.equal((await mine('status')).active[0].id,nextLock.id);
});

test('a reviewed index handoff rotates the reservation without releasing either scope or rebasing the batch',async t=>{
  const {mine,other,begin,a,b,stage,commit,db}=fixture(t);
  const {id}=await begin();
  const origin=db.sql('SELECT base FROM git_publications WHERE id=?').get(id).base;
  a.staged=[link()];
  const take=(...args)=>other('recover',id,'one','--verified',...args);
  const {handoff}=await take();
  assert.match(handoff,/^[0-9a-f]{64}$/);
  stage();
  await assert.rejects(take('--accept-index',handoff),/changed since handoff/);
  const latest=await take();
  const held=await take('--accept-index',latest.handoff);
  assert.equal(held.previous,id);
  assert.notEqual(held.id,id);
  assert.equal(db.sql('SELECT base FROM git_publications WHERE id=?').get(held.id).base,origin);
  await assert.rejects(mine('release',id),/released/);
  assert.equal((await mine('begin','second')).conflicts[0].id,held.id);
  const checked=await other('check',held.id,...plan);
  commit(a,b);
  assert.equal((await other('verify',held.id,checked.review,...plan)).verified,true);
  await other('release',held.id);
});

test('a delayed recovery cannot remove a reservation granted after inspection started',async t=>{
  const ctx=fixture(t),read=ctx.read;
  const gate=Promise.withResolvers(),recover=Promise.withResolvers();
  ctx.read=async(...args)=>{await gate.promise;return read(...args);};
  const held=ctx.begin();
  const [lock]=(await ctx.other('status')).active;
  ctx.read=async(...args)=>{await recover.promise;return read(...args);};
  const interrupted=ctx.other('recover',lock.id,'one','--verified');
  gate.resolve();
  const result=await held;
  recover.resolve();
  await assert.rejects(interrupted,/changed during recovery/);
  assert.equal((await ctx.other('status')).active[0].id,result.id);
  await ctx.mine('release',result.id);
});

test('an unregistered single-project workspace shares the same publication policy',async t=>{
  const {db,a,read,commit}=fixture(t);
  const call=(...args)=>publicationCommand(db,{first:'standalone'},'one',args,read);
  const {id}=await call('begin');
  a.staged=[change(consumer)];
  const {review}=await call('check',id);
  commit(a);
  assert.equal((await call('verify',id,review)).verified,true);
  await call('release',id);
});

test('one reservation covers a shared commit, the exact pin and both parent commits',async t=>{
  const {mine,begin,stage,commit,a,ac,b,bc}=fixture(t);
  ac.head=bc.head=before;
  const {id}=await begin();
  ac.staged=[change('Runtime/Core.cs')];
  const core=await mine('check',id,'--core','first');
  assert.ok(core.review);
  commit(ac);ac.head=next;
  assert.equal((await mine('verify',id,core.review,'--core','first')).verified,true);
  bc.head=next;
  stage();
  const check=await mine('check',id,...plan);
  assert.ok(check.review);
  commit(a,b);
  const verified=await mine('verify',id,check.review,...plan);
  assert.equal(verified.verified,true);
  assert.equal(verified.repos.find(r=>r.side==='second'&&!r.nested).pin,next);
  await mine('release',id);
  assert.equal((await mine('status')).active.length,0);
});

for(const mode of ['rename','retire','omitted deletion','late deletion'])
test('deleted paths stay in the reviewed diff and cannot count as live consumers: '+mode,async t=>{
  const {mine,begin,stage,commit,a,b}=fixture(t),{id}=await begin();
  stage();
  const removed='Assets/OldHost.cs',zero='0'.repeat(40);
  const [deletion]=parseChanges(':100644 000000 '+sha(3)+' '+zero+' D\0'+removed+'\0');
  if(mode==='late deletion'){
    const {review}=await mine('check',id,...plan);
    b.staged[1]={...deletion,path:consumer};
    commit(a,b);
    const result=await mine('verify',id,review,...plan);
    assert.equal(result.verified,undefined);
    assert.ok(result.conflicts.some(c=>c.reason==='consumer-deleted'&&c.path===consumer));
    assert.ok(result.conflicts.some(c=>c.reason==='review-mismatch'));
    return;
  }
  if(mode==='retire')b.staged.pop();
  if(mode==='rename')Object.assign(b.staged[1],{kind:'A',fromMode:'000000',from:zero});
  b.staged.push(deletion);
  const withDeletion=[...(mode==='retire'?plan.slice(0,4):plan),'--consumer','second',removed];
  const rejected=await mine('check',id,...withDeletion);
  assert.equal(rejected.review,undefined);
  assert.equal(rejected.conflicts.length,1);
  const [conflict]=rejected.conflicts;
  assert.equal(conflict.reason,'consumer-deleted');
  assert.equal(conflict.path,removed);
  assert.match(conflict.advice,/--consumer.*rename.*--no-consumer second/);
  const declarations=mode==='retire'?[...plan.slice(0,4),'--no-consumer','second']:plan;
  const {review}=await mine('check',id,...declarations);
  assert.ok(review);
  if(mode==='omitted deletion')b.staged.pop();
  commit(a,b);
  const result=await mine('verify',id,review,...declarations);
  if(mode==='omitted deletion')assert.equal(result.conflicts[0].reason,'review-mismatch');
  else assert.equal(result.verified,true);
});

for(const [issue,reason] of [
  ['no declaration','declare-consumers'],['no consumer','consumer-not-in-same-change'],
  ['wrong link','unexpected-gitlink'],['missing parent','parent-gitlink-mismatch'],
  ['new checkout','module-checkout-mismatch'],['moved branch','branch-changed'],
  ['changed head','base-changed'],['uncommitted core','module-index-not-empty'],
  ['unregistered link','unexpected-gitlink'],['wrong phase','outside-publication-phase']
])test('Git publication refuses '+issue,async t=>{
  const {mine,begin,stage,a,b,bc}=fixture(t),{id}=await begin();
  stage();
  let intent=plan;
  if(issue==='no declaration')intent=plan.slice(0,4);
  if(issue==='no consumer')b.staged.pop();
  if(issue==='wrong link')b.staged[0].to=sha(35);
  if(issue==='missing parent')a.staged=[];
  if(issue==='new checkout')bc.head=sha(20);
  if(issue==='moved branch')a.ref='refs/heads/other';
  if(issue==='changed head')b.head=sha(30);
  if(issue==='uncommitted core')bc.staged=[change('Runtime/Core.cs')];
  if(issue==='unregistered link')a.staged.push(change('Other',before,next,'160000'));
  if(issue==='wrong phase')intent=['--core','second'];
  const result=await mine('check',id,...intent);
  assert.ok(result.conflicts.some(c=>c.reason===reason),JSON.stringify(result.conflicts));
  assert.equal(result.review,undefined);
  assert.equal((await mine('status')).active[0].id,id);
});

for(const kind of ['blob','extra','mode','pending','incomplete'])test('post-commit verification detects '+kind,async t=>{
  const {mine,begin,stage,commit,a,b}=fixture(t),{id}=await begin();
  stage();
  const {review}=await mine('check',id,...plan);
  if(kind==='blob')b.staged[1].to=sha(456);
  if(kind==='mode')b.staged[1].mode='100755';
  if(kind==='extra')a.staged.push(change('Game.cs'));
  if(kind==='incomplete')b.staged=[];
  commit(a);
  if(kind!=='incomplete')commit(b);
  if(kind==='pending')a.staged=[change('Other.cs')];
  const result=await mine('verify',id,review,...plan);
  assert.ok(result.conflicts.length);
  assert.equal(result.verified,undefined);
});

test('a shared path requires explicit hunk review, and an ordinary publication cannot silently advance a gitlink',async t=>{
  const {mine,db,a,commit}=fixture(t);
  const {id}=await mine('begin','first');
  a.staged=[link()];
  assert.equal((await mine('check',id)).conflicts[0].reason,'unexpected-gitlink');
  a.staged=[change(consumer)];
  await fileCommand(db,roots,'two',['claim','first',consumer]);
  const blocked=await mine('check',id);
  assert.equal(blocked.conflicts[0].reason,'review-shared-hunks');
  assert.equal(blocked.otherOwners[0].owner,'two');
  const checked=await mine('check',id,'--reviewed-shared');
  assert.ok(checked.review);
  commit(a);
  assert.equal((await mine('verify',id,checked.review,'--reviewed-shared')).verified,true);
});

const ledger='Docs/Status.md',evidence='Docs/Evidence.json';
const notesPatch='@@ -2,0 +3,2 @@\n+**[写入](Design.md)和[资源](Plan.md)** 私有细节\n+\n'+
  '@@ -97,0 +100,3 @@\n+**画面** 次要内容\n+\n+私有细节\n';
const dataPatch='@@ -2,0 +3 @@\n+  "writes": "private value",\n'+
  '@@ -17057,0 +17059 @@\n+        "split": {"observed":23},\n';
function docCheck(f,read){
  return (...args)=>publicationCommand(f.db,roots,'one',args,f.read,undefined,undefined,undefined,read);
}

test('unclaimed documents remain directly editable but unrelated staged sections require a publisher review',async t=>{
  const f=fixture(t),{db,a,mine,commit}=f;
  const {id}=await mine('begin','first');
  const calls=[];
  const run=docCheck(f,async(cwd,args)=>{
    calls.push([cwd,args]);
    return args.at(-2)===sha(4)?notesPatch:dataPatch;
  });
  a.staged=[change(ledger),change(evidence,sha(5),sha(6))];
  const first=await run('check',id,'--reviewed-shared');
  assert.equal(first.review,undefined);
  assert.equal(first.conflicts[0].reason,'review-document-hunks');
  const {digest,files,partial}=first.documentReview;
  assert.ok(!partial);
  assert.deepEqual(files.map(x=>x.count),[2,2]);
  assert.deepEqual(files[0].hunks.map(h=>h.after),[[3,2],[100,3]]);
  assert.deepEqual(files[1].hunks.map(h=>h.before),[[2,0],[17057,0]]);
  assert.deepEqual(files.flatMap(x=>x.hunks.map(h=>h.addedLabel)),['写入','画面','writes','split']);
  assert.doesNotMatch(JSON.stringify(first),/私有细节|次要内容|private value/);
  for(const [cwd,args] of calls){
    assert.equal(cwd,roots.first);
    assert.ok(args.includes('--no-ext-diff')&&args.includes('--no-textconv')&&args.includes('--unified=0'));
  }
  assert.deepEqual(calls.map(c=>c[1].slice(-3)),[[sha(3),sha(4),'--'],[sha(5),sha(6),'--']]);
  assert.equal(db.sql('SELECT count(*) n FROM file_claims').get().n,0);
  assert.equal(db.sql('SELECT count(*) n FROM jobs').get().n,0);
  const check=await run('check',id,'--doc-review',digest);
  assert.ok(check.review);
  const size=calls.length;
  commit(a);
  assert.ok((await run('verify',id,check.review)).verified);
  assert.ok((await run('verify',id,check.review,'--doc-review',digest)).verified);
  assert.equal(calls.length,size);
  a.committed[1].to=sha(500);
  const changed=await run('verify',id,check.review,'--doc-review',digest);
  assert.equal(changed.verified,undefined);
  assert.deepEqual(changed.conflicts.map(c=>c.reason),['document-review-changed','review-mismatch']);
});

test('removing unrelated document hunks needs no extra flag and an old approval cannot authorize a changed index',async t=>{
  const f=fixture(t),{a,mine}=f;
  const {id}=await mine('begin','first');
  const run=docCheck(f,async(_,argv)=>argv.at(-2)===sha(4)?notesPatch:
    '@@ -79 +79 @@\n-# Before\n+# After\n');
  a.staged=[change(ledger)];
  const {digest}=(await run('check',id)).documentReview;
  a.staged=[change(ledger,sha(3),sha(9))];
  const stale=await run('check',id,'--doc-review',digest);
  assert.equal(stale.review,undefined);
  assert.equal(stale.conflicts[0].reason,'document-review-changed');
  const {documentReview,review}=await run('check',id);
  assert.ok(review);
  assert.deepEqual(documentReview.files[0].hunks,[{before:[79,1],after:[79,1],addedLabel:'After',removedLabel:'Before'}]);
  a.staged=[change(consumer),change('Assets/Docs/Note.md'),change('Tools/Config.json')];
  assert.equal((await run('check',id,'--doc-review',digest)).review,undefined);
  assert.equal((await run('check',id)).documentReview,undefined);
  await assert.rejects(run('check',id,'--doc-review','yes'),/documentReview.digest/);
});

test('no document digest replaces independent consumer, file-owner or index checks',async t=>{
  const f=fixture(t),{db,b,stage,begin}=f;
  const {id}=await begin();
  stage();
  b.staged.push(change(ledger));
  await fileCommand(db,roots,'two',['claim','second',consumer]);
  const run=docCheck(f,async()=>notesPatch);
  const {digest}=(await run('check',id,...plan)).documentReview;
  const scoped=(...args)=>run('check',id,...args,'--doc-review',digest);
  assert.ok((await scoped(...plan)).conflicts.some(c=>c.reason==='review-shared-hunks'));
  assert.ok((await scoped(...plan,'--reviewed-shared')).review);
  b.staged.shift();
  assert.ok((await scoped(...plan,'--reviewed-shared')).conflicts.some(c=>c.reason==='parent-gitlink-mismatch'));
});

test('unavailable, truncated and excessive document diffs are explicit and bound to the entire change list',async t=>{
  const f=fixture(t),{a,mine}=f;
  const {id}=await mine('begin','first');
  a.staged=Array.from({length:13},(_,i)=>change('Docs/Log'+i+'.md',sha(2),sha(4+i)));
  let reads=0;
  const run=docCheck(f,async()=>{
    const i=reads++%12;
    if(i===0)throw Error('private');
    if(i===1)return '@@ -1 +1,2 @@\n-one\n+two\n';
    return i===2?'@@ -1 +1 @@\n-one\n+two\n'.repeat(25):'Binary files differ';
  });
  const blocked=await run('check',id);
  const {total,files,partial,digest}=blocked.documentReview;
  assert.ok(!blocked.review&&partial);
  assert.equal(total,13);
  assert.equal(files.length,12);
  assert.equal(reads,12);
  assert.ok(files[0].unavailable&&files[1].unavailable&&files[3].unavailable);
  assert.equal(files[2].hunks.length,24);
  assert.equal(files[2].count,25);
  assert.ok(files[2].truncated);
  assert.doesNotMatch(JSON.stringify(blocked),/private/);
  assert.ok((await run('check',id,'--doc-review',digest)).review);
  a.staged[12].to=sha(96);
  assert.equal((await run('check',id,'--doc-review',digest)).review,undefined);
});

test('scopes, module paths and consumer declarations are explicit and exact',async t=>{
  const {mine,begin}=fixture(t);
  for(const args of [['first','--module','Assets/Common'],['both','--module','../../x'],['bad'],['both','--module','C:/x']])
    await assert.rejects(mine('begin',...args),/scope/);
  const {id}=await begin();
  for(const args of [[],['--pin','abcdef0'],['--pin',next,'--consumer','first','../invalid'],
    ['--pin',next,'--consumer','first',consumer,'--no-consumer','first'],['--core','bad']])
    await assert.rejects(mine('check',id,...args));
});

test('publication checks target blobs in one repository-local batch, excluding removals and gitlinks',async()=>{
  const cwd='bound/module',first=change('Consumer.cs'),last=change('Other.cs',sha(6),sha(7));
  const removed={...change('Gone.cs'),kind:'D',to:sha(0),mode:'000000'};
  const diff=[first,removed,link(),change('Alias.cs'),last];
  let calls=0;
  const read=async(root,argv,input)=>{
    calls++;
    assert.equal(root,cwd);
    assert.deepEqual(argv,['cat-file','--batch-check=%(objectname) %(objecttype)']);
    assert.equal(input,sha(4)+'\n'+sha(7)+'\n');
    return sha(4)+' blob\n'+sha(7)+' blob\n';
  };
  await checkPublicationBlobs(cwd,[link(),removed],read);
  await checkPublicationBlobs(cwd,diff,read);
  assert.equal(calls,1);
  for(const failure of ['missing','tree','commit'])
    await assert.rejects(checkPublicationBlobs(cwd,diff,async()=>sha(4)+' blob\n'+sha(7)+' '+failure+'\n'),
      e=>e.message.includes(sha(7))&&e.message.includes('Other.cs')&&e.message.includes(cwd));
  await assert.rejects(checkPublicationBlobs(cwd,diff,async()=>sha(4)+' blob\n'),/Incomplete/);
  await assert.rejects(checkPublicationBlobs(cwd,[change('Bad.cs',sha(5),sha(0))],read),/Invalid Git object/);
});

test('publication checks objects before approval and verifies objects again before upload',async t=>{
  const {db,read,stage,commit,a,b}=fixture(t);
  const inspected=[];
  const run=(...args)=>publicationCommand(db,roots,'one',args,async(roots,options,committed)=>{
    if(options.checkObjects)inspected.push(committed);
    return read(roots,options);
  });
  const {id}=await run('begin',...pick);
  stage();
  const {review}=await run('check',id,...plan);
  commit(a,b);
  assert.equal((await run('verify',id,review,...plan)).verified,true);
  assert.deepEqual(inspected,[false,true]);
});

test('raw Git records preserve path bytes and modes and reject truncated and unmerged inputs',()=>{
  const header=':100644 100644 '+sha(3)+' '+sha(4)+' M\0';
  const name='Assets/示例 with\ttab.cs';
  assert.deepEqual(parseChanges(header+name+'\0'),[change(name)]);
  assert.deepEqual(parseChanges(''),[]);
  for(const bad of [header+name,'incomplete\0',header.replace(' M',' U')+name+'\0'])
    assert.throws(()=>parseChanges(bad));
});

const declared=roles=>['--paths',JSON.stringify(roles)];
const removed=path=>({...change(path,sha(12),'0'.repeat(40),'000000'),fromMode:'100644',kind:'D'});

test('a scoped review publishes partial blobs without absorbing staged preview deletions or other documents',async t=>{
  const {mine,a}=fixture(t),prior=[removed('Pending/裂隙.blend'),change('Docs/Other.md')];
  a.staged=structuredClone(prior);
  const target=change('Assets/Stone.cs');
  const result=await mine('begin','first',...declared({first:[target.path]}));
  assert.ok(result.id);
  assert.deepEqual(result.repos[0].preserved,prior);
  assert.deepEqual(result.repos[0].staged,[]);
  a.staged.splice(1,0,target);
  const check=await mine('check',result.id);
  assert.ok(check.review);
  assert.match(check.advice,/publish commit/);
  assert.deepEqual(check.repos[0].staged,[target]);
  assert.equal(check.documentReview,undefined);
  a.committed=[target];a.head=sha(98);a.staged=structuredClone(prior);
  const verified=await mine('verify',result.id,check.review);
  assert.ok(verified.verified);
  assert.equal(verified.advice,undefined);
  a.committed.push(prior[0]);
  const leak=await mine('verify',result.id,check.review);
  assert.ok(leak.conflicts.some(c=>c.reason==='outside-declared-paths'));
  assert.equal(leak.verified,undefined);
  assert.deepEqual(a.staged,prior);
});

test('an occupied path including case or file/directory ambiguity fails before acquiring either checkout',async t=>{
  const {mine,ac}=fixture(t);
  ac.staged=[removed('Runtime/Stone.cs')];
  for(const p of ['Runtime/Stone.cs','runtime/stone.cs','Runtime','Runtime/Stone.cs/More']){
    const result=await mine('begin',...pick,...declared({first:['Assets/Common/'+p]}));
    assert.equal(result.id,undefined);
    assert.equal(result.conflicts[0].reason,'preexisting-path');
    assert.match(result.advice,/overlapping/);
    assert.deepEqual((await mine('status')).active,[]);
  }
  assert.deepEqual(ac.staged,[removed('Runtime/Stone.cs')]);
});

test('scoped publication keeps the same foreign index through both phases and verifies the actual pins',async t=>{
  const {mine,a,b,ac,bc,stage,commit}=fixture(t);
  const old=removed('ArtSource/待接入/裂隙.blend'),other=change('Runtime/Else.cs');
  a.staged=[old];bc.staged=[other];ac.head=bc.head=before;
  const {id}=await mine('begin',...pick,...declared({
    first:['Assets/Common','Assets/Common/Runtime/Stone.cs'],second:['Assets/Common',consumer]}));
  assert.ok(id);
  ac.staged=[change('Runtime/Stone.cs')];
  const core=await mine('check',id,'--core','first');
  assert.ok(core.review);
  commit(ac);ac.head=next;
  assert.ok((await mine('verify',id,core.review,'--core','first')).verified);
  bc.head=ac.head;
  stage();a.staged.unshift(old);
  const parents=await mine('check',id,...plan);
  assert.ok(parents.review);
  a.staged.shift();commit(a,b);a.staged=[old];
  assert.ok((await mine('verify',id,parents.review,...plan)).verified);
  bc.staged=[];
  assert.ok((await mine('verify',id,parents.review,...plan)).conflicts.some(c=>c.reason==='preserved-index-changed'));
});

test('missing targets, stray staging, replacement objects and modes block a projected commit',async t=>{
  const {mine,a}=fixture(t),kept=change('Unrelated'),ours=change('Code.cs');
  a.staged=[kept];
  const {id}=await mine('begin','first',...declared({first:[ours.path]}));
  const bad=async (staged,reason)=>{
    a.staged=staged;
    const result=await mine('check',id);
    assert.ok(result.conflicts.some(c=>c.reason===reason));
    assert.equal(result.review,undefined);
  };
  await bad([kept],'declared-path-missing');
  await bad([kept,ours,change('Other')],'unlisted-staged-path');
  for(const patch of [{mode:'100755'},{to:sha(33)},{from:sha(6)},{fromMode:'100755'},{kind:'T'}])
    await bad([{...kept,...patch},ours],'preserved-index-changed');
  await bad([ours],'preserved-index-changed');
  a.staged=[kept,ours];
  const {review}=await mine('check',id);
  assert.ok(review);
  a.staged=[kept,{...ours,to:sha(23)}];
  const mismatch=await mine('commit',id,review,'--message','first','change');
  assert.equal(mismatch.conflicts[0].reason,'review-mismatch');
  assert.equal(mismatch.advice,undefined);
  assert.equal(mismatch.commits,undefined);
  assert.deepEqual(a.staged[0],kept);
});

test('unscoped, malformed or unreviewed commands cannot create a commit',async t=>{
  const {mine,other,a}=fixture(t);
  for(const bad of [{},{other:['a']},{first:['../a']},{first:['Assets/A','assets/a']},
    {first:['a/.git/index']},{first:['/tmp/file']},{first:'a'},{first:['Assets/a*']}]){
    await assert.rejects(mine('begin','first',...declared(bad)));
  }
  const old=await mine('begin','first');
  await assert.rejects(mine('commit',old.id,'a'.repeat(64),'--message','first','unsafe'),/--paths/);
  await mine('release',old.id);
  const {id}=await mine('begin','first',...declared({first:['A']}));
  a.staged=[change('A')];
  const {review}=await mine('check',id);
  await assert.rejects(other('commit',id,review,'--message','first','bad'),/another conversation/);
  await assert.rejects(mine('commit',id,review),/message/);
  await assert.rejects(mine('commit',id,review,'--message','second','wrong side'),/message/);
  await assert.rejects(mine('commit',id,'missing'),/digest/);
  assert.deepEqual(a.staged,[change('A')]);
});

test('six staged untracking records survive sequential independent publishers and a scoped handoff',async t=>{
  const {mine,other,a,read}=fixture(t);
  const before=Array.from({length:6},(_,i)=>removed('ArtSource/待接入/入口 '+i+'.blend'));
  a.staged=structuredClone(before);
  const old=await mine('begin','first');
  assert.match(old.advice,/--paths/);
  assert.equal(old.id,undefined);
  const first=change('Assets/Stone.cs');
  const args=['first',...declared({first:[first.path]})];
  assert.deepEqual((await scanPublication(roots,args,read)).repos[0].preserved,before);
  const {id}=await mine('begin',...args);
  assert.ok(id);
  a.staged.push(first);
  const take=(...args)=>other('recover',id,'one','--verified',...args);
  const preview=await take();
  assert.deepEqual(preview.repos[0].staged,[first]);
  assert.deepEqual(preview.repos[0].preserved,before);
  const next=await take('--accept-index',preview.handoff);
  const {review}=await other('check',next.id);
  assert.ok(review);
  a.committed=[first];a.head=sha(88);a.staged.pop();
  assert.ok((await other('verify',next.id,review)).verified);
  assert.equal((await other('release',next.id)).released,next.id);
  const second=await mine('begin','first',...declared({first:['Docs/Other.md']}));
  assert.ok(second.id);
  assert.deepEqual(second.repos[0].preserved,before);
  assert.deepEqual(a.staged,before);
});

test('recovering an interrupted scoped preflight leaves existing staging alone',async t=>{
  const {mine,other,a}=fixture(t);
  a.staged=[removed('Other')];
  const {id}=await mine('begin','first',...declared({first:['Code']}));
  const receipt=await other('recover',id,'one','--verified');
  assert.equal(receipt.released,id);
  assert.deepEqual(a.staged,[removed('Other')]);
});

// Keep a real parser and command builder, but do not give a test runner
// write access to a developer's repository or execute its local hooks.
test('filtered commits give hooks only the reviewed objects and resume after the second hook refuses',async t=>{
  const {mine,a,b}=fixture(t);
  const {default:child}=await import('node:child_process');
  const {syncBuiltinESMExports}=await import('node:module');
  const held=removed('Pending/old.blend'),second=change('Assets/另一个 文件.cs');
  const first=[removed('Assets/Rock.cs'),{...change('Assets/Andesite.cs','0'.repeat(40)),fromMode:'000000',kind:'A'}];
  a.staged=[held];
  const {id}=await mine('begin','both',...declared({first:first.map(e=>e.path),second:[second.path]}));
  a.staged.unshift(...first);b.staged=[second];
  const {review}=await mine('check',id);
  assert.ok(review);
  const commands=[],indexes=new Set(),remaining=new Map(),prior=new Map([[a,[held]],[b,[]]]);
  let veto=true;
  function raw(entries){
    return entries.map(e=>':'+e.fromMode+' '+e.mode+' '+e.from+' '+e.to+' '+e.kind+'\0'+e.path+'\0').join('');
  }
  t.mock.method(fs,'mkdtempDisposableSync',()=>{
    const dir=path.resolve('virtual-'+indexes.size);
    indexes.add(dir);
    return {path:dir,remove:()=>remaining.set(dir,true)};
  });
  const original=child.spawnSync;
  t.mock.method(child,'spawnSync',(exe,argv,{cwd,env,input})=>{
    assert.equal(exe,'git');
    const row=cwd===roots.first?a:b;
    const selected=row===a?first:[second];
    const index=env.GIT_INDEX_FILE;
    if(index)assert.ok(indexes.has(path.dirname(index)));
    const ok=stdout=>({status:0,stdout,stderr:''});
    const start=argv.findIndex(v=>['read-tree','update-index','diff-index','rev-parse','commit','rev-list','diff-tree'].includes(v));
    const [cmd,...args]=argv.slice(start);
    switch(cmd){
      case 'read-tree':
        assert.ok(index);assert.deepEqual(args,[row.head]);return ok('');
      case 'update-index':
        assert.ok(index);assert.deepEqual(args,['-z','--index-info']);
        assert.equal(input,selected.map(e=>e.mode+' '+e.to+'\t'+e.path+'\0').join(''));
        assert.ok(!input.includes(held.path));
        return ok('');
      case 'diff-index': return ok(raw(index?selected:row.staged));
      case 'rev-parse': return ok(row.head+'\n'+row.ref+'\n');
      case 'commit':
        assert.ok(index);
        assert.ok(!argv.includes('--literal-pathspecs'),'hooks must be able to find files by wildcard');
        assert.deepEqual(args,['-m',row.side+' reviewed']);
        commands.push(row.side);
        if(row===b&&veto)return {status:1,stderr:'pre-commit rejected'};
        row.parent=row.head;row.head=sha(row===a?15:16);row.committed=selected;row.staged=prior.get(row);
        return ok('');
      case 'rev-list': return ok(row.head+' '+row.parent+'\n');
      case 'diff-tree': return ok(raw(row.committed));
      default: assert.fail(cmd);
    }
  });
  syncBuiltinESMExports();
  t.after(()=>{child.spawnSync=original;syncBuiltinESMExports();});
  const publish=()=>mine('commit',id,review,'--message','first','first reviewed','--message','second','second reviewed');
  await assert.rejects(publish(),/pre-commit rejected/);
  assert.deepEqual(a.staged,[held]);
  assert.deepEqual(b.staged,[second]);
  veto=false;
  const result=await publish();
  assert.deepEqual(result.commits.map(x=>x.prior),[true,false]);
  assert.deepEqual(commands,['first','second','second']);
  assert.equal(remaining.size,3);
  assert.ok((await mine('verify',id,review)).verified);
  assert.deepEqual(a.staged,[held]);
});
