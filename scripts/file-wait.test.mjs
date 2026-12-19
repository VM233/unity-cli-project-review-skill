import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import fs from 'node:fs';
import {fileCommand,retainedClaims} from './queue/file-claims.mjs';
import {pendingSections,watchFiles} from './queue/review-progress.mjs';
import {closedSections} from './queue/file-sections.mjs';
import {createStore} from './queue/store.mjs';
import {waitForFiles} from './queue/file-wait.mjs';
import {inspectLines,linePreview,sectionCommand,sectionList,incomingSections} from './queue/file-sections.mjs';

import {inspectFileOwners,conversationEnds} from './queue/file-owners.mjs';
import {DatabaseSync} from 'node:sqlite';
import {digest} from './queue/store.mjs';
import path from 'node:path';

test('local lifecycle reads only a complete terminal event or explicit archive, never a stale idle timestamp',t=>{
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE threads(id TEXT,archived INTEGER,archived_at INTEGER,rollout_path TEXT)');
  const home=path.resolve('fake-home'),events=new Map(),owners=new Set(),expected=new Map();
  const now=Date.now(),idFor=i=>'01a2795b-ffa3-7fe1-8fb0-344a69dd0d7'+i;
  const line=type=>JSON.stringify({timestamp:new Date(now-500).toISOString(),ordinal:4,
    type:'event_msg',payload:{type,turn_id:idFor(1)}})+'\n';
  const ended=line('turn_aborted');
  for(const [i,content] of [ended,line('task_complete'),ended+line('task_started'),ended+'{',ended.slice(0,-1),
      line('token_count'),line('task_complete'),line('task_complete'),'archived'].entries()){
    const id=idFor(i),who=digest(id).slice(0,16);
    owners.add(who);
    const stem='rollout-'+id+(i===0?'_'+idFor(3):'');
    const file=path.join(home,i===6?'elsewhere':'sessions',stem+'.jsonl');
    db.prepare('INSERT INTO threads VALUES(?,?,?,?)').run(id,Number(i===8),Math.floor(now/1000)-1,
      i===0||i===1?path.toNamespacedPath(file):file);
    if(i!==7)events.set(file,Buffer.from(content));
    if([0,1,8].includes(i))expected.set(who,i===8?'archived':i===1?'completed':'stopped');
  }
  const other=idFor(9),wrong=path.join(home,'sessions','rollout-'+idFor(8)+'_'+other+'.jsonl');
  db.prepare('INSERT INTO threads VALUES(?,0,NULL,?)').run(other,wrong);
  owners.add(digest(other).slice(0,16));events.set(wrong,Buffer.from(ended));
  const fake={isFile:()=>true,isSymbolicLink:()=>false,nlink:1};
  const stat=fd=>({...fake,size:events.get(fd).length,mtimeMs:now});
  t.mock.method(fs,'lstatSync',()=>fake);
  t.mock.method(fs.realpathSync,'native',file=>file);
  t.mock.method(fs,'openSync',file=>file);
  t.mock.method(fs,'fstatSync',stat);
  t.mock.method(fs,'readSync',(fd,buffer)=>events.get(fd).copy(buffer));
  t.mock.method(fs,'closeSync',()=>{});
  const read=()=>conversationEnds(owners,now,home,()=>db);
  assert.deepEqual(new Map([...read()].map(([id,r])=>[id,r.state])),expected);
  assert.equal(conversationEnds(owners,now,home,()=>{throw Error('busy')}).size,0);
});

for(const mode of ['snapshot','write'])test('inactive file control ends on '+mode+' without closing tickets or authorizing work',t=>{
  const f=setup(t),{db}=f,now=Date.now();
  const ended='a'.repeat(16),live='b'.repeat(16),unknown='c'.repeat(16),active='d'.repeat(16);
  const waiting='e'.repeat(16),next='f'.repeat(16),publishing='1'.repeat(16);
  const until=now+86400000-5000;
  f.claim('author',file,ended,until);
  f.claim('peer',file,ended,until);
  f.claim('peer',file,live,until);
  for(const name of [active,unknown,publishing,next])f.claim('author',other,name,name===next?now+86400000:until);
  db.sql("INSERT INTO jobs(id,owner,kind,mask,state,proof,created) VALUES('active',?,'edit',1,'held','x',?)").run(active,now);
  db.sql("INSERT INTO git_publications(id,owner,started,mask,scope) VALUES('pub',?,?,1,'author')").run(publishing,now);
  const put=(id,side,who,state)=>db.sql('INSERT INTO file_sections VALUES(?,?,?,?,?,?)').run(id,side,
    file.toLowerCase(),who,until,JSON.stringify({state,pendingSince:now-8000}));
  put('alone','author',waiting,'pending');
  put('mixed','peer',waiting,'pending');
  put('reviewed','author',live,'reviewed');
  put('abandoned','peer',ended,'pending');
  const observe=owners=>{
    assert.equal(db.db.isTransaction,false);
    return new Map([...owners].filter(c=>c!==unknown&&c!==live).map(c=>[c,{state:'archived',at:now-2000}]));
  };
  const result=inspectFileOwners(db,waiting,mode==='snapshot'?'snapshot':false,observe,now);
  if(mode==='snapshot'){db.db.exec('BEGIN');result();}
  assert.deepEqual(db.sql('SELECT DISTINCT owner FROM file_claims WHERE expires>? ORDER BY owner').all(now).map(x=>x.owner),
    [publishing,live,unknown,active,next]);
  assert.deepEqual(db.sql('SELECT id FROM file_sections WHERE expires>? ORDER BY id').all(now).map(x=>x.id),['mixed','reviewed']);
  assert.equal(db.read('active').state,'held');
  assert.equal(db.sql('SELECT COUNT(*) n FROM git_publications').get().n,1);
  if(mode==='snapshot'){
    assert.equal(db.sql('SELECT COUNT(*) n FROM main.file_claims WHERE expires>?').get(now).n,7);
    db.db.exec('ROLLBACK');
  }
});

test('an owner starting a job during lifecycle inspection keeps its file',t=>{
  const f=setup(t),db=f.db,who='a'.repeat(16);
  f.claim('author',file,who);
  const result=inspectFileOwners(db,'other',false,()=>{
    db.sql("INSERT INTO jobs(id,owner,kind,mask,state,proof,created) VALUES('racing',?,'script',1,'running','x',0)").run(who);
    return new Map([[who,{state:'stopped',at:10}]]);
  },20);
  assert.deepEqual(result,[]);
  assert.equal(db.sql('SELECT expires FROM file_claims').get().expires,100000);
});

const roots={author:'one',peer:'two'},file='Assets/Shared/Code.cs',other='Assets/Other.cs';
const before='1'.repeat(40),after='2'.repeat(40);
function setup(t){
  const {Queue}=createStore('unused',3,roots),db=new Queue(':memory:');
  t.after(()=>db.close());
  let inSnapshot=false;
  const opt={now:()=>f.at,async pause(ms){
    outside();f.at+=ms;f.sleeps++;await f.tick?.();
  },async observe(r,targets){
    outside();f.reads++;
    const snapshots=new Map();
    for(const target of targets){
      const state={repo:'Assets/Shared',head:f.head,entries:['Code.cs','Code.cs.meta'].map(name=>
        ({name,blob:before,staged:before}))};
      f.change?.(state,target);
      if(!f.missing)snapshots.set(target,state);
    }
    return snapshots;
  },async status(root,paths,run,meta){
    outside();f.checks++;
    await f.during?.(root,meta);
    return new Map(paths.map(p=>[p,f.state??{git:'clean',changes:[]}]));
  }};
  function outside(){assert.equal(inSnapshot,false);assert.equal(db.db.isTransaction,false);}
  const queue={snapshot(fn){
    inSnapshot=true;
    db.db.exec('PRAGMA query_only=ON; BEGIN');
    try{return fn(db);}
    finally{db.db.exec('ROLLBACK; PRAGMA query_only=OFF');inSnapshot=false;}
  }};
  const f={db,queue,opt,at:0,sleeps:0,reads:0,checks:0,head:before,
    claim(side='author',path=file,who='writer',until=100000){
      db.sql('INSERT OR REPLACE INTO file_claims VALUES(?,?,?,?,?,?,?)')
        .run(side,path.toLowerCase(),path,who,'task',7,until);
    },
    release(side='author',path=file,who='writer'){
      db.sql('DELETE FROM file_claims WHERE side=? AND name=? AND owner=?').run(side,path.toLowerCase(),who);
    },
    wait(...args){return waitForFiles(queue,roots,'reader',args,opt);}
  };
  return f;
}

function releaseFixture(t){
  const f=setup(t);
  t.mock.method(Date,'now',f.opt.now);
  t.mock.method(fs,'lstatSync',name=>name.endsWith('.git')?{isDirectory:()=>true}:undefined);
  f.run=async()=>{assert.equal(f.db.db.isTransaction,false);return {stdout:''};};
  f.command=(who,...argv)=>fileCommand(f.db,roots,who,argv,{now:f.opt.now,run:f.run});
  f.reply=(who,...argv)=>sectionCommand(f.db,roots,who,argv,{now:f.opt.now});
  f.pending=(who='writer',all=false)=>pendingSections(f.db,who,['author','peer'],f.at,all);
  f.claim();
  return f;
}

test('an offline owner sees a private release request on return, including after acknowledging a clean file',async t=>{
  const f=releaseFixture(t);
  const claims=()=>f.db.sql('SELECT * FROM file_claims').all(),initial=claims();
  const lookup=()=>f.command('reader','check','author',file);
  const before=await lookup();
  assert.equal(before.files[0].git,'clean');
  assert.equal(before.conflicts[0].reason,'other-owner');
  const [contact]=before.releaseContacts;
  assert.equal(contact.owner,'writer');
  assert.equal(contact.remainingMs,100000);
  assert.deepEqual(contact.waitForRelease,['files','wait','author','--seconds','100',file]);
  const args=contact.requestRelease.slice(1,-1).concat('独立修复');
  const denied=await f.command('reader','claim','author','--tag','独立修复',file);
  assert.deepEqual(denied.releaseContacts[0].requestRelease,['files',...args]);
  assert.equal(f.pending(),undefined);
  const request=await f.command('reader',...args);
  f.at+=1000;
  const again=await f.command('reader',...args);
  assert.deepEqual(again,request);
  await assert.rejects(f.command('reader',...args.slice(0,-1),'another'),/already exists/);
  await assert.rejects(f.command('third',...args),/changed/);
  assert.equal((await lookup()).releaseContacts[0].pending.id,request.id);
  assert.equal(f.pending('third'),undefined);
  assert.equal(f.pending('reader'),undefined);
  assert.equal(sectionList(f.db,'writer',f.at).length,0);
  const [item]=f.pending();
  assert.equal(item.pendingMs,1000);
  assert.equal(item.route,'release-request');
  assert.deepEqual(item.retained,['files','retained','author']);
  assert.equal(watchFiles(f.db,['author'],'writer',f.at).waitReason,'section-request');
  await assert.rejects(f.reply('writer','accept',item.id),/Unknown/);
  await assert.rejects(f.reply('reader','close','not-my-id'),/Unknown/);
  await assert.rejects(f.reply('third','close',item.id),/participant/);
  const ack=item.acknowledge.slice(1,-1);
  await assert.rejects(f.reply('reader',...ack,'no'),/pending/);
  await assert.rejects(f.reply('writer',...ack,'a\nb'),/one-line/);
  f.tick=async()=>{if(f.at===2000)await f.reply('writer',...ack,'after delivery');};
  const waiting=request.waitForReply.slice(2);
  const result=await f.wait(...waiting);
  assert.equal(result.waitReason,'acknowledged');
  assert.equal(result.request.condition,'after delivery');
  assert.deepEqual(result.unclaimed,[]);
  assert.equal(f.pending(),undefined);
  assert.equal(f.pending('writer',true)[0].acknowledgements[0].condition,'after delivery');
  assert.equal((await lookup()).releaseContacts[0].pending.acknowledgements[0].condition,'after delivery');
  const other=await f.command('third','check','author',file);
  assert.equal(other.releaseContacts[0].pending,undefined);
  assert.equal(JSON.stringify(other).includes('after delivery'),false);
  const foreign=await waitForFiles(f.queue,roots,'third',waiting,f.opt);
  assert.equal(foreign.waitReason,'request-ended');
  assert.equal(foreign.request,undefined);
  const retained=await retainedClaims(f.db,roots,'writer',['author'],f.run);
  assert.equal(retained.releaseRequests[0].id,item.id);
  assert.deepEqual(retained.releaseGroups[0].entries,[0]);
  assert.deepEqual(claims(),initial);
  assert.equal(f.db.sql('SELECT count(*) AS n FROM jobs').get().n,0);
  await f.command('writer',...retained.releaseGroups[0].command.slice(1));
  assert.equal((await f.wait(...waiting)).waitReason,'unclaimed');
  assert.equal(f.db.sql('SELECT count(*) AS n FROM claim_requests').get().n,0);
});

for(const mode of ['close','renew','release','replace','expired','old schema'])
test('a release request cannot transfer rights or hold a new owner: '+mode,async t=>{
  const f=releaseFixture(t);
  const read=async()=> (await f.command('reader','check','author',file)).releaseContacts?.[0];
  if(mode==='old schema'){
    f.db.db.exec('DROP TABLE claim_requests');
    f.db.hasClaimRequests=false;
    assert.ok((await read()).requestRelease);
    assert.equal(f.pending(),undefined);
    assert.equal(f.db.sql("SELECT 1 FROM sqlite_schema WHERE name='claim_requests'").get(),undefined);
    return;
  }
  const args=(await read()).requestRelease.slice(1,-1).concat('接续');
  await assert.rejects(f.command('reader','request-release','author','Docs/Readme.md',...args.slice(3)),/registered/);
  await assert.rejects(f.command('reader','request-release','peer',file,...args.slice(3)),/changed/);
  await assert.rejects(f.command('reader',...args.slice(0,-1),'invalid task'),/position/);
  const request=await f.command('reader',...args);
  const end=mode==='expired'?100000:1000;
  f.tick=async()=>{
    if(f.at<end)return;
    if(mode==='close')await f.reply('writer','close',request.id,'--reason','finishing in another batch');
    if(mode==='release'||mode==='replace')f.release();
    if(mode==='replace')f.claim('author',file,'new-owner',150000);
    if(mode==='renew'){
      f.db.sql('UPDATE file_claims SET expires=200000').run();
      f.at=end+100000;
    }
  };
  const out=await f.wait(...request.waitForReply.slice(2));
  assert.equal(out.waitReason,['release','expired'].includes(mode)?'unclaimed':'request-ended');
  if(mode==='close'){
    assert.equal(closedSections(f.db,'reader',f.at)[0].reason,'finishing in another batch');
    assert.deepEqual(closedSections(f.db,'third',f.at),[]);
    assert.ok((await read()).requestRelease);
  }else await assert.rejects(f.command('reader',...args),/expired or changed/);
  assert.equal(f.pending(),undefined);
  assert.equal(f.pending('new-owner'),undefined);
  assert.equal(f.pending('reader'),undefined);
  assert.equal(f.db.sql("SELECT count(*) AS n FROM file_claims WHERE owner='reader'").get().n,0);
});

test('both waits across roles for one file, not a whole batch, and rechecks the nested Git baseline',async t=>{
  const f=setup(t);
  for(const side of Object.keys(roots)){
    f.claim(side);f.claim(side,other);f.claim(side,file,'reader');
  }
  f.tick=()=>{
    if(f.at===1000){f.release();f.head=after;}
    if(f.at===2000)f.release('peer');
  };
  f.change=s=>{if(f.head===after)s.entries[0].blob=s.entries[0].staged=after;};
  const report=await f.wait('both','--seconds','5',file,other);
  assert.equal(report.elapsedMs,2000);
  assert.equal(report.waitReason,'unclaimed');
  assert.deepEqual(report.clean,[file]);
  assert.deepEqual(report.waitForRelease,['files','wait','both',other]);
  assert.deepEqual(report.files[0].headChanges,[{name:'Code.cs',from:before,to:after}]);
  assert.equal(report.files[1].repo,'Assets/Shared');
  assert.equal(report.files[1].head,after);
  assert.equal(report.files[2].owners[0].tag,'task');
  assert.equal(f.reads,2);
  assert.equal(f.db.sql('SELECT count(*) AS n FROM file_claims').get().n,4);
  assert.equal(f.db.sql('SELECT count(*) AS n FROM jobs').get().n,0);
});

test('a claim acquired during a slow Git read replaces the former blocker without a false release',async t=>{
  const f=setup(t);
  f.claim();
  f.tick=()=>{if(f.at===1000)f.release();};
  f.during=()=>{if(f.checks===1)f.claim('author',file,'successor');};
  const reply=await f.wait('author','--seconds','2',file);
  assert.equal(reply.waitReason,'timeout');
  assert.deepEqual(reply.unclaimed,[]);
  assert.equal(reply.files[0].owners[0].owner,'successor');
});

test('no on-loop Git traffic, even for a renewal and a real local commit without release',async t=>{
  const f=setup(t);
  f.claim();
  f.tick=()=>{f.claim('author',file,'writer',200000);f.head=after;};
  f.change=s=>{s.entries[0].blob=f.head;};
  const reply=await f.wait('author','--seconds','90',file);
  assert.equal(reply.waitReason,'timeout');
  assert.equal(reply.files[0].headChanges.length,1);
  assert.equal(reply.elapsedMs,90000);
  assert.equal(f.reads,2);
  assert.equal(f.checks,1);
});

test('optional local commit signal ignores unrelated HEAD and index and detects a sidecar after publication',async t=>{
  const f=setup(t);
  f.claim();
  const publish=()=>f.db.sql("INSERT INTO git_publications VALUES('id','writer',123,1,'author',NULL,NULL)").run();
  publish();
  f.tick=()=>{
    if(f.at===2000)publish();
    else{f.db.sql('DELETE FROM git_publications').run();f.head=after;}
  };
  f.change=s=>{
    if(f.head===after)s.entries[0].staged=after;
    if(f.at>=3000)s.entries[1].blob=after;
  };
  const report=await f.wait('author','--or-commit','--seconds','5',file);
  assert.equal(report.waitReason,'local-commit');
  assert.deepEqual(report.unclaimed,[]);
  assert.equal(report.elapsedMs,3000);
  assert.deepEqual(report.files[0].headChanges,[{name:'Code.cs.meta',from:before,to:after}]);
  assert.ok(report.files[0].review.includes('index-changed'));
  assert.equal(f.checks,1);
});

test('short or external commits are observed without a publication event',async t=>{
  const f=setup(t);
  f.claim();
  f.change=s=>{if(f.at>1000)s.entries[0].blob=after;};
  const report=await f.wait('author','--seconds','60','--or-commit',file);
  assert.equal(report.waitReason,'local-commit');
  assert.equal(report.elapsedMs,30000);
  assert.equal(f.reads,2);
});

for(const cause of ['local-changes','index-changed','git-unavailable','missing-in-head',
    'baseline-unavailable','different-head-blobs','section'])
test('a registration expiry is no assurance of clean files: '+cause,async t=>{
  const f=setup(t);
  f.claim('author',file,'writer',500);
  if(cause==='local-changes')f.state={git:'changed',changes:[{path:file,xy:' M'}]};
  if(cause==='git-unavailable')f.state={git:'unknown'};
  if(cause==='section')f.db.sql("INSERT INTO file_sections VALUES('s','author',?,'reader',12345,'{}')").run(file.toLowerCase());
  f.change=(s,target)=>{
    if(cause==='index-changed')s.entries[0].staged=after;
    if(cause==='missing-in-head')s.entries[0].blob=s.entries[0].staged=null;
    if(cause==='baseline-unavailable')f.missing=true;
    if(cause==='different-head-blobs'&&target.side==='peer')s.entries[0].blob=s.entries[0].staged=after;
  };
  const report=await f.wait('both','--seconds','2',file);
  assert.equal(report.waitReason,'needs-review');
  assert.deepEqual(report.clean,[]);
  assert.ok(report.files[0].review.includes(cause));
  assert.equal(f.db.sql('SELECT expires FROM file_claims').get().expires,500);
});

for(const mode of ['publish','held','ready'])test('waiting stops when caller takes a reservation: '+mode,async t=>{
  const f=setup(t);
  f.claim();
  f.tick=()=>{
    if(mode==='publish')f.db.sql("INSERT INTO git_publications VALUES('id','reader',0,1,'author',NULL,NULL)").run();
    else f.db.sql("INSERT INTO jobs(id,owner,kind,mask,proof,state,created) VALUES('id','reader','edit',1,'x',?,0)").run(mode);
  };
  assert.equal((await f.wait('author','--seconds','3',file)).waitReason,'own-reservation');
  assert.equal(f.sleeps,1);
  assert.equal((await f.wait('author','--seconds','0',file)).waitReason,'timeout');
});

test('literal path validation, sidecar identity, JSON input and missing history',async t=>{
  const f=setup(t);
  for(const args of [['unknown',file],['author','--seconds','86401',file],['author','--bad',file],
    ['author','Assets/../Code.cs'],['author','Docs/Public.md'],['author','Tools/Any.ps1'],['both']])
    await assert.rejects(f.wait(...args));
  f.claim();
  f.opt.input=Readable.from([Buffer.from(JSON.stringify([file+'.meta',file.toUpperCase().replace('ASSETS','Assets')+'.meta']))]);
  f.during=(root,meta)=>assert.deepEqual([...meta],[file.toLowerCase()]);
  const current=await f.wait('author','--seconds','0','-');
  assert.equal(current.files.length,1);
  assert.deepEqual(current.waitForRelease,['files','wait','author',file+'.meta']);
  assert.equal(f.reads,1);
  assert.equal(f.sleeps,0);
  f.queue.snapshot=()=>[];
  assert.equal((await f.wait('author',file)).waitReason,'no-history');
});

test('a read-only queue predating receipts still reports the request and cannot infer an answer',async t=>{
  const f=setup(t);
  f.claim();
  const opts={now:f.opt.now,read:async()=>({
    base:before,mode:'100644',original:Buffer.from('old\n'),bytes:Buffer.from('new\n'),meta:null
  })};
  const {id}=await sectionCommand(f.db,roots,'reader',['propose','author',file,'1','--tag','handoff'],opts);
  f.db.db.exec('DROP TABLE section_acknowledgements');
  const [request]=f.queue.snapshot(db=>incomingSections(db,'writer',['author'],f.at));
  assert.equal(request.id,id);
  assert.equal(request.acknowledgements,undefined);
  const reply=await f.wait('author','--seconds','0','--on-ack',file);
  assert.equal(reply.waitReason,'timeout');
  assert.equal(reply.files[0].sections[0].id,id);
  assert.equal(f.db.sql("SELECT 1 FROM sqlite_schema WHERE name='section_acknowledgements'").get(),undefined);
});

test('a requester can wait for an owner response and then wait for release without treating a reply as a vote',async t=>{
  const f=setup(t);
  f.claim();
  const opts={now:f.opt.now,read:async()=>({
    base:before,mode:'100644',original:Buffer.from('one\ntwo\n'),bytes:Buffer.from('one\nchanged\n'),meta:null
  })};
  const ask=(who,...cmd)=>sectionCommand(f.db,roots,who,cmd,opts);
  const {id,route}=await ask('reader','propose','author',file,'2','--tag','next');
  assert.equal(route,'owner');
  const inbox=()=>incomingSections(f.db,'writer',['author'],f.at);
  const ack=inbox()[0].acknowledge.slice(1,-1);
  f.tick=async()=>{if(f.at===1000)await ask('writer',...ack,'after validation');};
  const report=await f.wait('author','--on-ack','--seconds','5',file);
  assert.equal(report.waitReason,'acknowledged');
  assert.equal(report.elapsedMs,1000);
  assert.deepEqual(report.unclaimed,[]);
  assert.equal(report.files[0].sections[0].acknowledgements[0].condition,'after validation');
  assert.deepEqual(inbox(),[]);
  assert.equal((await f.wait('author','--seconds','1',file)).waitReason,'timeout');
  await ask('writer',...ack,'after push');
  assert.equal(sectionList(f.db,'reader',f.at)[0].acknowledgements[0].condition,'after push');
  const observer=await waitForFiles(f.queue,roots,'third',['author','--seconds','0','--on-ack',file],f.opt);
  assert.equal(observer.waitReason,'timeout');
  assert.doesNotMatch(JSON.stringify(observer),/after push/);
  f.release();
  assert.equal(f.db.sql('SELECT count(*) AS n FROM section_acknowledgements').get().n,0);
  await assert.rejects(ask('writer',...ack,'again'),/contacts changed/);
  const released=await f.wait('author','--seconds','0',file);
  assert.equal(released.waitReason,'needs-review');
  assert.equal(released.files[0].sections[0].id,id);
  assert.equal(released.files[0].sections[0].acknowledgements,undefined);
});

for(const change of ['accepted','ack','closed','expired','owners changed','owner busy','timeout']){
  test('section wait observes only the requester decision without Git, a new ticket or a vote: '+change,async t=>{
    const f=setup(t);
    f.claim('author',file,'writer',change==='expired'?500:100000);
    const opts={now:f.opt.now,read:async()=>({
      base:before,mode:'100644',original:Buffer.from('one\ntwo\n'),bytes:Buffer.from('one\nchanged\n'),meta:null
    })};
    const ask=(who,...cmd)=>sectionCommand(f.db,roots,who,cmd,opts);
    const request=await ask('reader','propose','author',file,'1','--tag','insert');
    assert.deepEqual(request.waitForDecision,['files','wait','--section',request.id]);
    const cmd=request.waitForDecision.slice(2);
    const read=()=>f.db.sql('SELECT body FROM file_sections WHERE id=?').get(request.id)?.body;
    const beforeWait=read();
    const foreign=await waitForFiles(f.queue,roots,'third',cmd,f.opt);
    assert.deepEqual(foreign.sections,[{id:request.id,state:'unavailable'}]);
    assert.equal(foreign.elapsedMs,0);
    f.tick=async()=>{
      if(f.at!==1000)return;
      if(change==='accepted')await ask('writer','accept',request.id);
      if(change==='ack'){
        const [notice]=incomingSections(f.db,'writer',['author'],f.at);
        await ask('writer',...notice.acknowledge.slice(1,-1),'after publication');
      }
      if(change==='closed')await ask('writer','close',request.id,'--reason','already addressed');
      if(change==='owners changed')f.release();
      if(change==='owner busy')f.db.sql("INSERT INTO git_publications VALUES('reserved','reader',0,1,'author',NULL,NULL)").run();
    };
    const report=await f.wait(...cmd,'--seconds','3');
    const [row]=report.sections;
    assert.equal(report.waitReason,change==='timeout'?'timeout':change==='owner busy'?'own-reservation':'section-update');
    assert.equal(report.elapsedMs,change==='timeout'?3000:1000);
    assert.equal(row.state,({expired:'unavailable','owners changed':'recheck-owners',closed:'closed',accepted:'accepted'})[change]??'pending');
    if(change==='accepted')assert.equal(row.accepted,1);
    if(change==='closed')assert.equal(row.reason,'already addressed');
    if(change==='ack'){
      assert.equal(row.acknowledgements[0].condition,'after publication');
      assert.equal(row.accepted,0);
      const still=await f.wait(...report.waitForPending.slice(2),'--seconds','2');
      assert.equal(still.waitReason,'timeout');
      assert.equal(still.elapsedMs,2000);
    }
    if(!['accepted','closed'].includes(change))assert.equal(read(),beforeWait);
    assert.equal(f.reads+f.checks,0);
    assert.equal(f.db.list().length,0);
    assert.doesNotMatch(JSON.stringify(report),/mapping|pendingProof|outside|acceptedThrough/);
  });
}

test('a multi-section wait returns the remaining pending ids and rejects ambiguous input',async t=>{
  const f=setup(t);
  const opts={now:f.opt.now,read:async()=>({
    base:before,mode:'100644',original:Buffer.from('one\ntwo\n'),bytes:Buffer.from('one\nchanged\n'),meta:null
  })};
  const ids=[];
  for(const path of [file,other]){
    f.claim('author',path);
    const request=await sectionCommand(f.db,roots,'reader',['propose','author',path,'1','--tag','two'],opts);
    ids.push(request.id);
  }
  await sectionCommand(f.db,roots,'writer',['accept',ids[0]],opts);
  const report=await f.wait('--section',...ids);
  assert.equal(report.elapsedMs,0);
  assert.deepEqual(report.sections.map(s=>s.state),['accepted','pending']);
  assert.deepEqual(report.waitForPending,['files','wait','--section',ids[1]]);
  for(const input of [[],['bad'],[ids[0],ids[0]],[ids[0],'--seconds','86401'],[ids[0],'--seconds']])
    await assert.rejects(f.wait('--section',...input),/files wait --section/);
});

test('overlapping owner-only lines suggest waiting, without creating a request',async t=>{
  const f=setup(t);
  f.claim();
  const plan=await inspectLines(roots,['author',file,'2'],async()=>({
    base:before,mode:'100644',original:Buffer.from('one\ntwo\nthree\n'),bytes:Buffer.from('one\nchanged\nthree\n'),meta:null
  }));
  const view=await linePreview(f.queue,'reader',plan,f.opt.now);
  assert.equal(view.route,'owner');
  assert.equal(view.reason,'existing-change');
  assert.equal(view.canRequest,false);
  assert.deepEqual(view.waitForRelease,['files','wait','author',file]);
  assert.equal(f.db.sql('SELECT count(*) AS n FROM file_sections').get().n,0);
});
