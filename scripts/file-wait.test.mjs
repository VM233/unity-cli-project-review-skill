import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {createStore} from './queue/store.mjs';
import {waitForFiles} from './queue/file-wait.mjs';
import {inspectLines,linePreview,sectionCommand,sectionList,incomingSections} from './queue/file-sections.mjs';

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
