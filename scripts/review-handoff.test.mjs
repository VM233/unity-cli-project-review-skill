// Offline only. A stopped worker, two fake Editors and private SQLite stores.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

process.env.CODEX_THREAD_ID??=randomUUID();
const {createEditorQueue}=await import('./editor-queue.mjs');
const {owner,digest}=await import('./queue/store.mjs');
const {handoff}=await import('./queue/handoff.mjs');
const {reviews,acknowledge,fileWaits}=await import('./queue/review-progress.mjs');
const {reserveResume,rememberEditors}=await import('./queue/listener-recovery.mjs');
const {stoppedWriter}=await import('./queue/review-resolution.mjs');
const {heldView}=await import('./queue/hold-progress.mjs');
const {sectionList}=await import('./queue/file-sections.mjs');
const roles=['one','two'],scope=n=>['','one','two','both'][n],token='old',fresh='new';
const reason='Migration incomplete. Verify the source and repair before resolving.';
const source='Assets/Shared/S.cs',name=source.toLowerCase();
function fixture(t,from=owner,first=false){
  let time=100000;
  t.mock.method(Date,'now',()=>time);
  const projects={one:path.resolve('first'),two:path.resolve('second')};
  t.mock.method(fs.realpathSync,'native',p=>p);
  t.mock.method(fs,'lstatSync',()=>({isDirectory:()=>true}));
  const api=createEditorQueue({projects,inspectHost:async()=>true});
  const db=new api.Queue(':memory:');
  t.after(()=>db.close());
  const id=db.create({kind:'migration',mask:3,token,who:from,version:null});
  const next=db.create({kind:'migration',mask:3,token,who:'waiting',version:null});
  const left={side:'one',scene:'Assets/Main.unity',pid:41,dirty:false,stable:true,playing:false,paused:false};
  const right={...left,side:'two',scene:'Assets/Host.unity',pid:42};
  const old=2147483640;
  t.mock.method(process,'kill',(pid,signal)=>{
    assert.equal(signal,0);
    if(pid===old)throw Object.assign(Error('gone'),{code:'ESRCH'});
    return true;
  });
  db.register(id,token);db.claim(id,token);db.seal(id,token);
  if(first==='plain'){
    assert.ok(db.start(id,token,null));
    rememberEditors(db,id,token,[left,right]);
    db.publish(id,token,'before');
  }else{
    db.beginListener(id,token,right,left);
    db.listenerStep(id,token,'stopped');db.admitMigration(id,token,'before');
  }
  if(first)return {db,api,id,next,left,right};
  time+=500000;
  db.requestMigration(id,'checkpoint',from);
  time+=1400000;
  for(const side of roles)db.child(id,null,{side,phase:side==='one'?'failed':'succeeded',
    timing:{cliStartedAt:1,exitToResultMs:12,verifiedAt:13},diagnostics:{messages:['private']}});
  db.resumeMigration(id,token,{code:1,reason:'errors',output:'private'});
  const remaining=heldView(db,id).reviewInMs;
  function expire(){
    time+=remaining;
    assert.throws(()=>db.requestMigration(id,'final',from),/expired/);
    db.complete(id,'review',{reason},['held']);
    db.sql('UPDATE jobs SET pid=? WHERE id=?').run(old,id);
  }
  return {db,api,id,next,left,right,remaining,expire,advance:n=>time+=n};
}

test('expired source edit requires a stopped writer, no other activity and an intact grant',t=>{
  const {db,advance}=fixture(t);
  const who=digest(randomUUID()).slice(0,16);
  const id=db.create({kind:'edit',mask:1,token,who,version:null});
  const start=Date.now();
  db.sql("UPDATE jobs SET state='held',pid=2147483640,started=? WHERE id=?").run(start,id);
  db.startEditHold(id,start);
  db.sql('UPDATE verification_workers SET pid=2147483640 WHERE id=?').run(id);
  advance(1800001);
  const ended={state:'stopped',at:start+1};
  const read=(event=ended)=>stoppedWriter(db,db.read(id),Date.now(),()=>new Map([[who,event]]));
  assert.equal(read(),undefined);
  db.complete(id,'review',{reason:'Edit batch left open. Verify the writer has finished before resolving.'},['held']);
  assert.deepEqual(read(),ended);
  assert.equal(read(null),undefined);
  assert.equal(read({...ended,at:start-1}),undefined);
  assert.equal(read({...ended,at:Date.now()+1}),undefined);
  db.sql('UPDATE jobs SET child=42 WHERE id=?').run(id);
  assert.equal(read(),undefined);
  db.sql('UPDATE jobs SET child=NULL WHERE id=?').run(id);
  assert.deepEqual(read(),ended);
  db.create({kind:'compile',mask:2,token,who,version:null});
  assert.equal(read(),undefined);
  assert.equal(db.read(id).state,'review');
});

test('only writable time counts across checkpoints, late finishes cannot outrun the deadline',t=>{
  const {db,id,remaining,advance}=fixture(t);
  assert.equal(remaining,1300000);
  advance(1299999);
  db.requestMigration(id,'final');
  advance(600000);
  db.resumeMigration(id,token,{code:1,reason:'fix',output:''});
  assert.equal(heldView(db,id).reviewInMs,1);
  advance(1);
  assert.throws(()=>db.requestMigration(id,'final'),/expired/);
  assert.equal(db.read(id).state,'held');
});

for(const mode of ['ok','native','live worker','new PID','scene changed','manual disabled','late play','dirty','another owner',
  'unconfirmed','no peer','unknown reason','listener restoring','interrupted repair','active writer'])
test('expired migration retains exclusion and never retries a stop: '+mode,async t=>{
  const {db,id,next,left,right,api,expire}=fixture(t);
  expire();
  const reserve=()=>reserveResume(db,id,fresh,['--verified'],roles,()=>true);
  assert.throws(()=>reserveResume(db,id,fresh,[],roles,()=>true));
  if(mode==='native')db.sql("UPDATE jobs SET requested='native' WHERE id=?").run(id);
  if(mode==='live worker')db.sql('UPDATE jobs SET pid=? WHERE id=?').run(process.pid,id);
  if(mode==='another owner')db.sql("UPDATE jobs SET owner='other' WHERE id=?").run(id);
  if(mode==='unconfirmed')db.sql("UPDATE editor_compilers SET phase='uncertain' WHERE id=?").run(id);
  if(mode==='no peer')db.sql('DELETE FROM listener_peers WHERE id=?').run(id);
  if(mode==='unknown reason')db.sql("UPDATE jobs SET reason='lost' WHERE id=?").run(id);
  if(mode==='listener restoring')db.sql("UPDATE listener_handoffs SET stage='restoring' WHERE id=?").run(id);
  if(mode==='interrupted repair')db.sql("INSERT INTO migration_repairs VALUES(?,'one','p',41,'stamp','[]','interrupted',NULL,NULL)").run(id);
  if(mode==='active writer')db.sql("UPDATE jobs SET kind='write',state='held' WHERE id=?").run(next);
  if(!['ok','new PID','scene changed','manual disabled','late play','dirty'].includes(mode)){
    assert.throws(reserve);
    assert.equal(db.read(id).state,'review');
    return;
  }
  const recovery=reserve();
  assert.throws(reserve);
  assert.equal(db.ownsWorker(id,token),false);
  if(mode==='new PID')right.pid++;
  if(mode==='scene changed')left.scene='Assets/Other.unity';
  if(mode==='dirty')right.dirty=true;
  const calls=[];
  const runtime={
    revision:()=>null,checkStorage(){},
    inspectEditors:async mask=>[left,right].filter((_,i)=>mask&(1<<i)).map(e=>({...e})),
    refreshState:async()=>{
      if(mode==='late play')left.playing=true;
      return roles.map(side=>({side,imports:2,compilations:1,manual:mode!=='manual disabled'}));
    },
    listenerClient:()=>({
      async automation(_,args){
        calls.push(args.action);
        right.playing=right.idleHost=true;
        return {result:{isPlaying:true,changed:true}};
      },close(){}
    }),
    pause:async()=>{
      assert.equal(db.read(id).state,'held');
      assert.equal(heldView(db,id).event,'migration-resumed');
      assert.equal(db.blocker(db.read(next)).id,id);
      assert.equal(db.listener(id).stage,'stopped');
      calls.push('repair');
      db.requestMigration(id,'final');
    },
    compile:async()=>{calls.push('compile');return {code:0,output:'ok'};}
  };
  await api.work(db,id,fresh,{kind:'migration',mask:3,recovery},runtime);
  assert.equal(db.read(id).state,mode==='ok'?'succeeded':'review',db.read(id).reason);
  assert.equal(db.listener(id).stage,mode==='ok'?'restored':'stopped');
  assert.deepEqual(calls,mode==='ok'?['repair','compile','play']:[]);
});

for(const mode of ['checkpoint','first checkpoint','final','pending Pipeline','wrong PID','scene changed','refresh enabled','late play','still busy',
  'live worker','missing side','compiler unknown','still running','old pass','wrong reason','missing exit','missing peer','native','interrupted repair'])
test('after long reload only the original owner can recheck a drained migration: '+mode,async t=>{
  const {db,id,next,api,left,right,advance}=fixture(t);
  const pass=mode==='final'?'final':'checkpoint',at=Date.now();
  db.requestMigration(id,pass);
  if(mode==='first checkpoint')db.sql("UPDATE edit_holds SET event='granted' WHERE id=?").run(id);
  const pipeline=mode==='pending Pipeline';
  const unmet=pipeline?'Unity CLI temporarily unreachable (STATUS_PIPELINE_LOAD_PENDING)':
    'STATUS_NOT_READY. Rechecking original Editor PID 42 (still running).';
  advance(35);
  for(const side of roles){
    if(mode==='missing side'&&side==='one')continue;
    db.child(id,null,{side,phase:side==='one'?'failed':'succeeded',timing:{
      cliStartedAt:at+2,cliStatus:'completed',cliExitedAt:at+30,exitToResultMs:5,
      ...side==='one'?{verifiedAt:at+35}:{step:pipeline?'verification_timeout':'retry_editor_check',stepSince:at+187000,lastUnmet:unmet}
    }});
  }
  advance(187000);
  db.complete(id,'review',{reason:pipeline?'two Unity CLI temporarily unreachable':'two '+unmet,code:1,output:'private diagnostics',errors:'original error'});
  const old=2147483640;
  if(mode!=='live worker')db.sql('UPDATE jobs SET pid=? WHERE id=?').run(old,id);
  if(mode==='wrong reason')db.sql("UPDATE jobs SET reason='Lost compiler' WHERE id=?").run(id);
  if(mode==='native')db.sql("UPDATE jobs SET requested='native' WHERE id=?").run(id);
  if(mode==='compiler unknown')db.sql("UPDATE editor_compilers SET phase='uncertain' WHERE id=?").run(id);
  if(mode==='still running')db.sql('UPDATE editor_compilers SET pid=1 WHERE id=?').run(id);
  if(mode==='missing exit')db.sql("UPDATE compiler_times SET timing=json_remove(timing,'$.cliExitedAt') WHERE id=?").run(id);
  if(mode==='old pass')db.sql('UPDATE migration_pauses SET since=? WHERE id=?').run(Date.now(),id);
  if(mode==='missing peer')db.sql('DELETE FROM listener_peers WHERE id=?').run(id);
  if(mode==='interrupted repair')db.sql("INSERT INTO migration_repairs VALUES(?,'one','p',41,'stamp','[]','interrupted',NULL,NULL)").run(id);
  const reserve=()=>reserveResume(db,id,fresh,['--verified'],roles,()=>true);
  const hint=reviews(db,roles,scope,owner)[0].hint;
  if(!['checkpoint','first checkpoint','final','pending Pipeline','wrong PID','scene changed','refresh enabled','late play','still busy'].includes(mode)){
    assert.throws(reserve);
    assert.notEqual(hint,'resume-migration');
    assert.equal(db.read(id).state,'review');
    return;
  }
  assert.equal(hint,'resume-migration');
  if(mode==='checkpoint'){
    t.mock.method(api.services,'inspectEditors',async()=>[left,right]);
    await assert.rejects(api.main(['resolve',id,'--verified'],db),/resume-migration/);
    assert.equal(db.read(id).state,'review');
    assert.equal(db.blocker(db.read(next)).id,id);
  }
  const recovery=reserve(),calls=[];
  assert.throws(reserve);
  assert.equal(db.read(id).requested,pass);
  if(mode==='wrong PID')right.pid++;
  if(mode==='scene changed')left.scene='Assets/Other.unity';
  if(mode==='still busy')right.stable=false;
  const runtime={
    revision:()=>null,checkStorage(){},
    inspectEditors:async mask=>[left,right].filter((_,i)=>mask&(1<<i)).map(e=>({...e})),
    refreshState:async()=>{
      if(mode==='late play')left.playing=true;
      return roles.map(side=>({side,imports:2,compilations:1,manual:mode!=='refresh enabled'}));
    },
    listenerClient:()=>({automation:async()=>{calls.push('play');right.playing=right.idleHost=true;
      return {result:{isPlaying:true,changed:true}};},close(){}}),
    pause:async()=>{
      assert.equal(db.read(id).state,'held');
      assert.equal(db.read(id).requested,null);
      assert.equal(db.result(id).output,'private diagnostics');
      assert.equal(db.listener(id).stage,'stopped');
      assert.equal(db.blocker(db.read(next)).id,id);
      assert.equal(db.compilers(id,false)[1].editorCheck,'unconfirmed');
      assert.equal(db.sql('SELECT 1 FROM migration_pauses WHERE id=?').get(id),undefined);
      calls.push('explicit finish');db.requestMigration(id,'final');
    },
    compile:async()=>{calls.push('compile');return {code:0,output:'ok'};}
  };
  await api.work(db,id,fresh,{kind:'migration',mask:3,recovery},runtime);
  if(['checkpoint','first checkpoint','final','pending Pipeline'].includes(mode)){
    assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
    assert.deepEqual(calls,['explicit finish','compile','play']);
  }else{
    assert.deepEqual(calls,[]);
    assert.equal(db.read(id).state,'review');
    assert.equal(db.read(id).requested,pass);
    assert.equal(db.listener(id).stage,'stopped');
    assert.equal(db.result(id).output,'private diagnostics');
    assert.equal(db.result(id).errors,'original error');
    db.sql('UPDATE jobs SET pid=? WHERE id=?').run(old,id);
    assert.ok(reserve().resume);
  }
});

for(const mask of [1,2,3])test('a recorded migration without a listener resumes only its original scope '+mask,async t=>{
  const {db,id,next,api,left,right,advance}=fixture(t);
  db.cancel(next,'waiting');
  db.complete(id,'failed',{reason:'fixture completed'},['held']);
  const ticket=db.create({kind:'migration',mask,token,version:null});
  const selected=[left,right].filter((_,i)=>mask&(1<<i));
  const calls=[];
  let step=0;
  const runtime={
    revision:()=>null,inspectEditors:async requested=>{assert.equal(requested,mask);return selected;},
    refreshState:async requested=>{
      assert.equal(requested,mask);
      return selected.map(({side})=>({side,manual:true,imports:1,compilations:1}));
    },
    pause:async()=>{
      assert.equal(db.read(ticket).state,'held');
      if(step===0)db.requestMigration(ticket,'checkpoint');
      else if(step===1)advance(1800001);
      else if(step===2)db.requestMigration(ticket,'final');
      else assert.fail('Unexpected wait');
      step++;
    },
    compile:async (requested,child)=>{
      assert.equal(requested,mask);
      calls.push(step);
      for(const {side} of selected)child(null,{side,phase:step===1?'failed':'succeeded',
        timing:{cliStartedAt:1,exitToResultMs:12,verifiedAt:13}});
      return {code:step===1?1:0,output:'done'};
    }
  };
  await api.work(db,ticket,token,{kind:'migration',mask},runtime);
  assert.equal(db.read(ticket).state,'review',db.read(ticket).reason);
  db.sql('UPDATE jobs SET pid=2147483640 WHERE id=?').run(ticket);
  const recovery=reserveResume(db,ticket,fresh,['--verified'],roles);
  assert.equal(recovery.mask,mask);
  assert.deepEqual(recovery.original.map(e=>e.side),selected.map(e=>e.side));
  await api.work(db,ticket,fresh,{kind:'migration',mask,recovery},runtime);
  assert.equal(db.read(ticket).state,'succeeded',db.read(ticket).reason);
  assert.deepEqual(calls,[1,3]);
  assert.equal(db.listener(ticket),undefined);
});

function peerPlay(t,{from=owner,reasonSide='one',step='verification_timeout',busy='Editor playing or paused'}={}){
  const f=fixture(t,from),{db,id,advance}=f;
  const at=Date.now();
  db.requestMigration(id,'final',from);
  advance(200000);
  for(const side of roles)db.child(id,null,{side,phase:'succeeded',timing:{
    cliStartedAt:at+2,cliStatus:'completed',cliExitedAt:at+30,exitToResultMs:5,
    verifiedAt:at+35,
    ...side==='one'?{peerCheck:{rounds:1,trigger:'two',startedAt:at+149000,probes:5,
      // The waiting fixture also covers a missing optional timing breakdown.
      spentMs:from===owner?{status:41878,vm_auto_editor_state:9227}:undefined,
      step,stepSince:Date.now(),lastUnmet:busy}}:{}
  }});
  db.complete(id,'review',{reason:reasonSide+' in Play Mode or hosting a world (outside this queue, origin unknown)',
    code:1,output:'private diagnostics',errors:'original error'});
  db.sql('UPDATE jobs SET pid=2147483640 WHERE id=?').run(id);
  return f;
}

// Both Editors were already in Edit. A CLI timeout before the first
// compiler must not turn the unfinished checkout into the next job's input.
for(const mode of ['checkpoint','final','two sides','borrowed','changed','manual','compiler',
    'unknown','role','repeated','late play'])
test('first migration preflight deadline keeps the original write window: '+mode,async t=>{
  const {db,id,api,next,left,right}=fixture(t,owner,mode==='borrowed'?true:'plain');
  const pass=mode==='final'?'final':'checkpoint';
  db.requestMigration(id,pass,owner);
  if(mode==='compiler')db.child(id,null,{side:'one',phase:'pending'});
  const deadline=' Unity CLI temporarily unreachable (cli_deadline)';
  const issue=mode==='unknown'?'one did not confirm a command':mode==='role'?'other'+deadline:
    mode==='repeated'?'one'+deadline+', one'+deadline:
    'one'+deadline+(mode==='two sides'?', two vm_auto_editor_state temporarily unavailable (cli_deadline)':'');
  db.complete(id,'review',{reason:issue,code:1});
  db.sql('UPDATE jobs SET pid=2147483640 WHERE id=?').run(id);
  const reserve=()=>reserveResume(db,id,fresh,['--verified'],roles,()=>true);
  const hint=reviews(db,roles,scope,owner)[0].hint;
  if(['compiler','unknown','role','repeated'].includes(mode)){
    assert.notEqual(hint,'resume-migration');
    assert.throws(reserve);
    return;
  }
  assert.equal(hint,'resume-migration');
  t.mock.method(api.services,'inspectEditors',async()=>[left,right]);
  await assert.rejects(api.main(['resolve',id,'--verified'],db),/resume-migration/);
  assert.throws(()=>reserveResume(db,id,fresh,['--verified','--reborrow-idle'],roles,()=>true));
  const recovery=reserve();
  if(mode==='changed')right.pid++;
  let held=0;
  const runtime={
    revision:()=>null,checkStorage(){},compile:assert.fail,listenerClient:assert.fail,
    inspectEditors:async()=>[left,right].map(e=>({...e})),
    refreshState:async()=>{
      if(mode==='late play')right.playing=true;
      return roles.map(side=>({side,manual:mode!=='manual',imports:1,compilations:1}));
    },
    pause:async()=>{
      assert.equal(db.read(id).state,'held');
      assert.equal(db.read(id).requested,null);
      assert.equal(db.blocker(db.read(next)).id,id);
      held++;
      db.complete(id,'review',{reason:'test hold'},['held']);
    }
  };
  await api.work(db,id,fresh,{kind:'migration',mask:3,recovery},runtime);
  assert.equal(held,['checkpoint','final','two sides','borrowed'].includes(mode)?1:0,db.read(id).reason);
  assert.equal(db.read(id).state,'review');
  assert.equal(db.blocker(db.read(next)).id,id);
  assert.equal(db.compilers(id,false).length,0);
  if(mode==='late play'){
    assert.equal(reviews(db,roles,scope,owner)[0].hint,'check-worker-first');
    db.sql('UPDATE jobs SET pid=2147483640 WHERE id=?').run(id);
    assert.equal(reviews(db,roles,scope,owner)[0].hint,'resume-migration');
  }
});

for(const mode of ['outside','active','identity','dirty','manual','late','compiler','ok','stopped'])
test('first checkpoint interrupted before dispatch only reborrows the same empty listener: '+mode,async t=>{
  const {db,id,api,next,left,right}=fixture(t,owner,true);
  db.requestMigration(id,'checkpoint',owner);
  if(mode==='compiler')db.child(id,null,{side:'one',phase:'pending'});
  db.complete(id,'review',{reason:'one in Play Mode or hosting a world (outside this queue, origin unknown)',code:1});
  db.sql('UPDATE jobs SET pid=2147483640 WHERE id=?').run(id);
  const reserve=()=>reserveResume(db,id,fresh,['--verified',...mode==='stopped'?[]:['--reborrow-idle']],roles,()=>true);
  if(mode==='compiler'){assert.throws(reserve);return;}
  const recovery=reserve(),calls=[];
  if(mode!=='stopped')right.playing=right.idleHost=true;
  if(mode==='outside')left.playing=true;
  if(mode==='active')right.idleHost=false;
  if(mode==='dirty')left.dirty=true;
  if(mode==='identity')right.pid++;
  const runtime={
    revision:()=>null,checkStorage(){},compile:assert.fail,
    inspectEditors:async mask=>[left,right].filter((_,i)=>mask&(1<<i)).map(e=>({...e})),
    refreshState:async()=>{
      if(mode==='late')left.playing=true;
      return roles.map(side=>({side,manual:mode!=='manual',imports:2,compilations:1}));
    },
    listenerClient:()=>({
      async automation(_,args){
        calls.push(args.action);
        right.playing=right.idleHost=false;
        return {result:{isPlaying:false,changed:true}};
      },close(){}
    }),
    pause:async()=>{
      assert.equal(db.read(id).state,'held');
      assert.equal(db.blocker(db.read(next)).id,id);
      assert.equal(db.read(id).requested,null);
      assert.equal(db.listener(id).stage,'stopped');
      calls.push('repair');
      db.complete(id,'review',{reason:'test hold'},['held']);
    }
  };
  await api.work(db,id,fresh,{kind:'migration',mask:3,recovery},runtime);
  assert.deepEqual(calls,mode==='ok'?['stop','repair']:mode==='stopped'?['repair']:[],db.read(id).reason);
  assert.equal(db.read(id).state,'review');
  assert.equal(db.blocker(db.read(next)).id,id);
});

test('outside Play during the joint reread leaves both verdicts and permits only an owner recheck',async t=>{
  const {db,api,id,next,left,right}=peerPlay(t);
  const view=reviews(db,roles,scope,owner)[0];
  assert.equal(view.hint,'resume-migration');
  assert.deepEqual(view.resume,['resume-migration',id,'--verified']);
  assert.equal(view.obstacle.side,'one');
  const reserve=()=>reserveResume(db,id,fresh,['--verified'],roles,()=>true);
  let reads=0;
  const runtime={
    revision:()=>null,checkStorage(){},pause:assert.fail,compile:assert.fail,listenerClient:assert.fail,
    inspectEditors:async()=>{reads++;return [left,right];},
    refreshState:async()=>roles.map(side=>({side,manual:true,imports:2,compilations:1}))
  };
  for(const mode of ['playing','changed peer']){
    left.playing=mode==='playing';
    if(!left.playing)right.pid++;
    const recovery=reserve();
    await api.work(db,id,fresh,{kind:'migration',mask:3,recovery},runtime);
    assert.equal(db.read(id).state,'review');
    assert.equal(db.blocker(db.read(next)).id,id);
    assert.equal(db.listener(id).stage,'stopped');
    assert.deepEqual(db.compilers(id,false).map(c=>[c.phase,c.editorCheck]),
      [['succeeded','unconfirmed'],['succeeded','verified']]);
    db.sql('UPDATE jobs SET pid=2147483640 WHERE id=?').run(id);
  }
  assert.equal(reads,2);
  right.pid--;
  const recovered=reserve();
  runtime.pause=async()=>{
    assert.equal(db.read(id).state,'held');
    assert.equal(db.read(id).requested,null);
    assert.equal(db.blocker(db.read(next)).id,id);
    assert.equal(db.result(id).output,'private diagnostics');
    db.complete(id,'review',{reason:'test hold'},['held']);
  };
  await api.work(db,id,fresh,{kind:'migration',mask:3,recovery:recovered},runtime);
  assert.equal(db.read(id).reason,'test hold');
  assert.equal(db.listener(id).stage,'stopped');
  assert.ok(reads>=4);
});

for(const mismatch of [{reasonSide:'two'},{busy:'Editor closed'},{step:'retry_editor_check'}])
test('outside Play recovery requires an exact side, observed state and timeout '+JSON.stringify(mismatch),t=>{
  const {db,id}=peerPlay(t,mismatch);
  assert.throws(()=>reserveResume(db,id,fresh,['--verified'],roles,()=>true));
  assert.equal(db.read(id).state,'review');
});

test('waiting for an outside Play review exposes the public cause and keeps the original ticket',async t=>{
  const {db,api,id,next}=peerPlay(t,{from:'holder'});
  db.sql('UPDATE jobs SET owner=? WHERE id=?').run(owner,next);
  db.register(next,token);
  const log=[];
  t.mock.method(console,'log',value=>log.push(JSON.parse(value)));
  t.mock.method(console,'error',()=>{});
  assert.equal(await api.main(['wait',next,'20','--until-progress'],db),3);
  const result=log.pop(),r=result.blockingReview;
  assert.equal(result.waitReason,'blocking-review');
  assert.deepEqual(result.continueWaiting,['wait',next,'--through-review','--until-progress']);
  assert.equal(r.reviewBy,'ticket-owner');
  assert.equal(r.mine,false);
  assert.equal(r.resume,undefined);
  assert.equal(r.obstacle.kind,'outside-queue-play');
  assert.equal(r.obstacle.side,'one');
  assert.equal(r.compilers[0].previouslyVerified,true);
  assert.doesNotMatch(JSON.stringify(r),/private|original error|\.unity/);
  assert.equal(db.read(next).state,'queued');
  assert.equal(db.read(id).state,'review');
  assert.throws(()=>reserveResume(db,id,fresh,['--verified'],roles,()=>true));
});

test('the original holder can close the write window for transfer, without waking another worker or releasing a waiter',async t=>{
  const {db,api,id,next}=fixture(t);
  const log=[];
  t.mock.method(console,'error',()=>{});
  t.mock.method(console,'log',value=>log.push(JSON.parse(value)));
  await assert.rejects(api.main(['handoff','park',id],db),/verified/);
  await assert.rejects(api.main(['handoff','park',next,'--verified'],db),/another conversation/);
  assert.equal(await api.main(['reviews','watch',id,'0'],db),3);
  assert.equal(log.pop().state,'held');
  assert.equal(await api.main(['handoff','park',id,'--verified'],db),0);
  assert.equal(log.pop().state,'review');
  assert.equal(db.blocker(db.read(next)).id,id);
  assert.throws(()=>db.requestMigration(id,'final'));
  assert.equal(await api.main(['reviews','watch',id,'10'],db),3);
  assert.equal(log.pop().review.hint,'check-worker-first');
  assert.throws(()=>reserveResume(db,id,fresh,['--verified'],roles,()=>true));
  db.sql('UPDATE jobs SET pid=2147483640 WHERE id=?').run(id);
  assert.equal(await api.main(['reviews'],db),0);
  assert.equal(log.pop()[0].hint,'resume-migration');
  assert.equal(await api.main(['reviews','ack',id],db),0);
  assert.equal(log.pop().state,'review');
  assert.equal(db.blocker(db.read(next)).id,id);
  await assert.rejects(api.main(['reviews','watch',next,'0'],db),/another conversation/);
  assert.equal(await api.main(['wait',id,'0','--through-review'],db),1);
  assert.equal(log.pop().review.warning,'review-acknowledged');
});

test('a migration cannot park while compiling or before an ordinary writer drains',async t=>{
  const {db,api,id}=fixture(t);
  const writer=db.create({kind:'write',who:'writer',token,mask:1,version:null});
  await assert.rejects(api.main(['handoff','park',id,'--verified'],db),/settled compiler pass/);
  db.releaseWrite(writer,'writer');
  db.requestMigration(id,'checkpoint');
  await assert.rejects(api.main(['handoff','park',id,'--verified'],db),/held migration/);
  assert.equal(db.read(id).state,'finishing');
});

function claimed(t){
  const original=randomUUID(),from=digest(original).slice(0,16);
  const data=fixture(t,from),{db,id,expire}=data;
  expire();
  const expires=Date.now()+800000;
  const item={id:'request',side:'one',path:source,selection:'7-9',route:'split',requester:'waiting',state:'accepted',
    owners:[{owner:from,tag:'unit',seq:null,expires}],accepted:[from],expected:'private',expires};
  for(const side of roles)db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,NULL,?)').run(side,name,source,from,'unit',expires);
  db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,NULL,?)').run('one','assets/z.cs','Assets/Z.cs',from,'other',expires);
  db.sql('INSERT INTO file_shares VALUES(?,?,?,?)').run('one',name,from,'private');
  db.sql('INSERT INTO file_sections VALUES(?,?,?,?,?,?)').run(item.id,item.side,name,item.requester,expires,JSON.stringify(item));
  const run=(action,...args)=>handoff(db,roles,[action,id,original,'unit',...args]);
  return {...data,from,original,plan:()=>run('plan'),accept:stamp=>run('accept',stamp,'--verified')};
}

test('confirmed handover changes just the reviewed scope and requires fresh line approvals before resuming',t=>{
  const {db,id,next,from,plan,accept}=claimed(t);
  const report=plan();
  assert.equal(report.claims.length,2);
  assert.equal(report.requests.length,1);
  assert.doesNotMatch(JSON.stringify(report),/private/);
  assert.throws(()=>accept('broken'));
  const result=accept(report.review);
  assert.equal(db.mine(id).state,'review');
  assert.equal(db.read(next).state,'queued');
  assert.equal(db.blocker(db.read(next)).id,id);
  assert.equal(result.files,2);
  assert.throws(()=>db.mine(id,from));
  assert.throws(()=>accept(report.review));
  assert.equal(db.sql('SELECT owner FROM file_shares').get().owner,owner);
  assert.equal(db.sql("SELECT owner FROM file_claims WHERE tag='other'").get().owner,from);
  const [request]=sectionList(db,owner);
  assert.equal(request.awaitingMe,true);
  assert.equal(request.expected,undefined);
  assert.equal(request.state,'pending');
  assert.equal(db.sql('SELECT previous FROM ticket_handoffs').get().previous,from);
  assert.ok(reserveResume(db,id,fresh,['--verified'],roles,()=>true).resume);
});

for(const mode of ['changed claims','new ticket','changed request','wrong identity','active publication','expired'])
test('handover refuses inconsistent or stale acceptance: '+mode,t=>{
  const {db,id,from,plan,accept,advance}=claimed(t);
  const {review}=plan();
  if(mode==='changed claims')db.sql("UPDATE file_claims SET expires=expires+1 WHERE tag='unit'").run();
  if(mode==='new ticket')db.create({kind:'compile',mask:1,token,version:null});
  if(mode==='changed request')db.sql("UPDATE file_sections SET body=json_set(body,'$.state','pending')").run();
  if(mode==='active publication')db.sql("INSERT INTO git_publications VALUES('git',?,1,1,'one',NULL,NULL)").run(owner);
  if(mode==='expired')advance(300001);
  if(mode==='wrong identity')assert.throws(()=>handoff(db,roles,['accept',id,randomUUID(),'unit',review,'--verified']));
  else assert.throws(()=>accept(review));
  assert.equal(db.read(id).owner,from);
  assert.equal(db.sql('SELECT owner FROM file_shares').get().owner,from);
  assert.equal(db.sql('SELECT count(*) n FROM ticket_handoffs').get().n,0);
});

test('review age and acknowledgment distinguish an older deadline, include real waiters and omit private payloads',t=>{
  const {db,api,id,next,expire,advance}=fixture(t);
  expire();advance(310000);
  const read=()=>reviews(db,roles,scope,owner)[0];
  assert.equal(read().warning,'long-review');
  assert.equal(read().hint,'resume-migration');
  assert.deepEqual(read().blocking.map(b=>b.seq),[db.read(next).seq]);
  assert.doesNotMatch(JSON.stringify(read()),/private|\\.unity/);
  assert.equal(api.info(db,db.read(next)).blockingReview.ageMs,310000);
  assert.throws(()=>acknowledge(db,id,'someone'));
  acknowledge(db,id,owner);
  assert.equal(read().warning,'review-acknowledged');
  assert.equal(db.blocker(db.read(next)).id,id);
  advance(300000);
  assert.equal(read().warning,'review-update-due');
  db.db.exec('DROP TABLE review_events');
  assert.equal(read().entered,null);
  assert.equal(read().warning,'review-time-unknown');
  assert.equal(read().elapsedSinceDeadlineMs,610000);
  const links=fileWaits(db,roles,owner,{files:[{side:'one',claims:[{owner:'waiting'}]}]});
  assert.equal(links[0].blockedByMe,true);
  assert.equal(links[0].blockedBySeq,db.read(id).seq);
});

for(const mode of ['just late','hard limit','automatic','ordinary wait'])
test('direct review pauses offers and automatic admission only up to their hard limit: '+mode,async t=>{
  const {db,api,id,next,left,right,advance,expire}=fixture(t,'another');
  db.cancel(next,'waiting');
  if(mode!=='ordinary wait')expire();
  const automatic=mode==='automatic';
  const kind=automatic?'compile':'edit';
  const ticket=db.create({kind,mask:3,token,version:null});
  let steps=0;
  const runtime={
    inspectEditors:async()=>[left,right],revision:()=>null,
    pause:async()=>{
      if(++steps>2)throw Error('unexpected pause');
      const row=db.read(ticket);
      if(row.state==='ready'){
        // A late offer must never be a write grant. Leave it unclaimed.
        assert.equal(row.started,null);
        advance(60001);
        return;
      }
      assert.equal(row.state,'queued');
      const view=api.info(db,row);
      if(mode==='just late'){
        assert.equal(view.admission.paused,true);
        advance(10*60000);
        assert.equal(db.complete(id,'failed',{reason:'simulated recovery'},['review']),true);
        // Suspend the waiter past its former absolute deadline.
        advance(20*60000+12000);
      }else if(automatic){
        assert.equal(view.admission.paused,steps===1);
        if(steps===1){
          advance(1800001);
          const budget=api.info(db,db.read(ticket)).admission;
          assert.equal(budget.paused,false);
          assert.equal(budget.reviewExcludedMs,1800000);
          assert.equal(budget.remainingMs,1799999);
          assert.equal(budget.deadline,budget.latestDeadline);
        }else advance(1800000);
      }else{
        assert.equal(!!view.admission?.paused,mode==='hard limit');
        advance(mode==='hard limit'?3600001:1800001);
      }
    }
  };
  const spec=api.services.describe(kind,automatic?['both']:['both','--wait']);
  await api.work(db,ticket,token,spec,runtime);
  const row=db.read(ticket);
  if(mode==='just late'){
    assert.equal(row.state,'cancelled',row.reason);
    assert.equal(steps,2);
    assert.equal(db.sql('SELECT credit FROM offer_waits WHERE id=?').get(ticket).credit,600000);
  }else{
    assert.equal(row.state,'failed',row.reason);
    assert.match(row.reason,/Queue wait expired/);
  }
  assert.equal(row.started,null);
});

function sectionInbox(t,db){
  const output=[],errors=[],expires=Date.now()+1200000;
  t.mock.method(console,'log',msg=>output.push(JSON.parse(msg)));
  t.mock.method(console,'error',(...parts)=>errors.push(parts.join(' ')));
  for(const side of roles)
    db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,NULL,?)').run(side,name,source,owner,'held',expires);
  const ask=()=>{
    for(const side of roles){
      const item={id:'ask-'+side,side,path:source,requester:'worker',tag:'pending-edit',selection:'78,237,244',route:'split',
        state:'pending',owners:[{owner,tag:'held',seq:null,expires}],accepted:[],expires,pendingSince:Date.now()};
      db.sql('INSERT INTO file_sections VALUES(?,?,?,?,?,?)').run(item.id,side,name,item.requester,expires,JSON.stringify(item));
    }
  };
  return {output,errors,ask};
}

test('the owner gets a close reason command before acting and help cannot close a request',async t=>{
  const {db,api,id}=fixture(t);
  const {output,ask}=sectionInbox(t,db);
  ask();
  const before=db.read(id);
  for(const args of [['files','close','--help'],['files','close','ask-one','--help']]){
    assert.equal(await api.main(args,db),0);
    const help=output.pop();
    assert.match(help.usage,/--reason/);
    assert.equal(help.maxCharacters,120);
  }
  assert.equal(await api.main(['files','pending'],db),0);
  const [one,two]=output.pop();
  assert.deepEqual(one.closeWithReason,['files','close',one.id,'--reason']);
  assert.deepEqual(api.info(db,db.read(id)).sectionRequests[0].closeWithReason,one.closeWithReason);
  await assert.rejects(api.main(one.closeWithReason,db),/--reason/);
  assert.equal(await api.main([...one.closeWithReason,'Already fixing the same scan'],db),0);
  assert.equal(output.pop().closed,true);
  assert.equal(await api.main(['files','pending'],db),0);
  assert.deepEqual(output.pop().map(r=>r.id),[two.id]);
  assert.deepEqual(db.read(id),before);
});

test('a local acknowledgement suppresses only its repeated alert and stays visible in explicit pending',async t=>{
  const {db,api,id}=fixture(t);
  const {output,errors,ask}=sectionInbox(t,db);
  ask();
  const before=db.read(id);
  const claims=()=>db.sql('SELECT * FROM file_claims').all();
  const sections=()=>db.sql('SELECT * FROM file_sections').all();
  const registered=claims(),proposals=sections();
  assert.equal(await api.main(['files','pending'],db),0);
  const [one,two]=output.pop();
  const reply=(request,condition)=>api.main([...request.acknowledge.slice(0,-1),condition],db);
  await assert.rejects(reply(one,'bad\nnote'),/one-line/);
  await assert.rejects(reply(one,' '.repeat(5)),/one-line/);
  await assert.rejects(reply(one,'n'.repeat(121)),/one-line/);
  assert.equal(await reply(one,'after checks and push'),0);
  const receipt=output.pop();
  assert.equal(receipt.state,'pending');
  assert.deepEqual(receipt.accepted,[]);
  assert.deepEqual(receipt.sectionRequests.map(r=>r.id),[two.id]);
  assert.equal(await api.main(['files','watch','0'],db),3);
  assert.deepEqual(output.pop().sectionRequests.map(r=>r.id),[two.id]);
  errors.length=0;
  assert.equal(await reply(two,'after shared file review'),0);
  assert.equal(output.pop().sectionRequests,undefined);
  assert.equal(await api.main(['files','watch','0'],db),3);
  assert.equal(output.pop().waitReason,'timeout');
  assert.equal(await api.main(['files','pending'],db),0);
  const current=output.pop();
  assert.deepEqual(current.map(r=>r.acknowledgements[0].condition),['after checks and push','after shared file review']);
  assert.equal(await api.main(['status',id],db),0);
  assert.equal(output.pop().sectionRequests,undefined);
  assert.equal(errors.some(e=>e.includes('files pending')),false);
  assert.deepEqual(db.read(id),before);
  assert.deepEqual(claims(),registered);
  assert.deepEqual(sections(),proposals);
});

for(const stage of ['checkpoint','final','final and repair'])
test('section wake during '+stage+' does not replay or release either compiler',async t=>{
  const {db,api,id,next,advance}=fixture(t);
  assert.ok(db.register(next,token));
  const {output,ask}=sectionInbox(t,db);
  const checkpoint=stage==='checkpoint',repair=stage==='final and repair';
  const cmd=checkpoint?['checkpoint',id]:['finish',id,'compile'];
  const flags=['--until-request',...(repair?['--until-repair']:[])];
  const waiting=api.main([...cmd,...flags],db);
  assert.equal(db.read(id).requested,checkpoint?'checkpoint':'final');
  assert.equal(db.read(id).state,'finishing');
  assert.equal(db.db.isTransaction,false);
  for(const side of roles)db.child(id,process.pid,{side,phase:'compiling'});
  assert.deepEqual(output,[]);
  ask();
  const before=db.list(),compilers=db.compilers(id);
  assert.equal(await waiting,3);
  const receipt=output.pop();
  assert.equal(receipt.waitReason,'section-request');
  assert.equal(receipt.state,'finishing');
  assert.deepEqual(receipt.sectionWait,['wait',id,...flags]);
  assert.deepEqual(receipt.sectionRequests.map(r=>r.side),roles);
  assert.ok(receipt.sectionRequests.every(r=>r.selection==='78,237,244'));
  assert.ok(sectionList(db,owner).every(r=>r.state==='pending'));
  assert.deepEqual(db.list(),before);
  assert.deepEqual(db.compilers(id),compilers);
  assert.equal(db.read(next).state,'queued');
  // Simulate an explicit decision outside the waiter. The original result wins.
  db.sql("UPDATE file_sections SET body=json_set(body,'$.state','accepted')").run();
  for(const side of roles)db.child(id,null,{side,phase:'failed'});
  advance(220000);
  db.resumeMigration(id,token,{code:1,reason:'fix',output:'original errors'});
  assert.equal(await api.main(receipt.sectionWait,db),1);
  const done=output.pop();
  assert.equal(done.state,'held');
  assert.equal(done.output,'original errors');
  assert.equal(done.waitReason,undefined);
  assert.equal(done.sectionRequests,undefined);
  assert.deepEqual(done.fileWatch,['files','watch']);
  assert.equal(done.sectionWait,undefined);
});

test('a release request reaches an owner with an unrelated ticket and never reserves a section or an Editor',async t=>{
  const {db,api,id,next}=fixture(t);
  assert.ok(db.register(next,token)); // Normal status maintenance can reap an unstarted, lost worker.
  const {fileCommand}=await import('./queue/file-claims.mjs');
  const output=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  t.mock.method(console,'error',()=>{});
  const before=db.list(),until=Date.now()+86400000;
  const claim=db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,?,?)');
  claim.run('one',name,source,'other','old',17,until);
  claim.run('two',name,source,owner,'active',23,until);
  const claims=db.sql('SELECT * FROM file_claims ORDER BY side');
  const registered=claims.all();
  assert.equal(await api.main(['files','check','one',source],db),3);
  const [contact]=output.pop().releaseContacts;
  const cmd=contact.requestRelease.slice(0,-1).concat('change');
  assert.equal(await api.main(cmd,db),0);
  const sent=output.pop();
  assert.deepEqual(sent.waitForReply,['files','wait','one','--request',sent.id,source]);
  const ask=argv=>fileCommand(db,{two:'project'},'reader',argv);
  const [recipient]=(await ask(['check','two',source])).releaseContacts;
  const own=await ask(recipient.requestRelease.slice(1,-1).concat('new'));
  assert.equal(await api.main(['status',id],db),0);
  const [notice]=output.pop().sectionRequests;
  assert.equal(notice.id,own.id);
  assert.equal(notice.route,'release-request');
  assert.equal(await api.main(['files','watch','0'],db),3);
  assert.equal(output.pop().sectionRequests[0].id,own.id);
  assert.equal(await api.main(notice.acknowledge.slice(0,-1).concat('after push'),db),0);
  assert.equal(output.pop().sectionRequests,undefined);
  assert.equal(await api.main(['files','pending'],db),0);
  assert.equal(output.pop()[0].acknowledgements[0].condition,'after push');
  assert.equal(await api.main(own.close,db),0);
  assert.equal(output.pop().closed,true);
  assert.equal(await api.main(sent.close,db),0);
  assert.deepEqual(sectionList(db,owner),[]);
  assert.deepEqual(claims.all(),registered);
  assert.deepEqual(db.list(),before);
});

test('scoped file receipts keep both targets and omit historical mappings without losing actionable requests',async t=>{
  const {db,api}=fixture(t);
  const {output,errors,ask}=sectionInbox(t,db);
  const expires=Date.now()+1200000,peer='peer',target='Assets/Shared/Equipment.asset';
  for(let i=0;i<10;i++){
    const file='Assets/Unrelated'+i+'.cs',key=file.toLowerCase();
    const item={id:randomUUID(),side:'one',path:file,requester:owner,tag:'unrelated',selection:'7',route:'split',
      state:'reviewed',owners:[{owner:peer,tag:'former',seq:null,expires}],accepted:[peer],expires,
      mapping:[{line:7,baseLine:7,context:'private-context'.repeat(130)}]};
    for(const who of [peer,owner])db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,NULL,?)').run('one',key,file,who,'former',expires);
    db.sql('INSERT INTO file_sections VALUES(?,?,?,?,?,?)').run(item.id,'one',key,owner,expires,JSON.stringify(item));
  }
  const old=db.sql('SELECT body FROM file_sections ORDER BY id').all();
  const run=async(args,code=0)=>{
    errors.length=0;
    assert.equal(await api.main(['files',...args],db),code);
    return output.pop();
  };
  const result=await run(['claim','both','--tag','tool',target]);
  const size=Buffer.byteLength(JSON.stringify(result));
  assert.deepEqual(result.changed,roles.map(side=>({side,path:target})));
  assert.ok(size<1200,'unrelated sections inflated receipt to '+size+' bytes');
  assert.doesNotMatch(JSON.stringify(result)+errors.join(' '),/Unrelated|private-context/);
  assert.equal(result.sections,undefined);
  assert.equal(result.otherTasks,2);
  assert.deepEqual(result.inspectRetained,['files','retained']);
  ask();
  const renewed=await run(['claim','both','--tag','tool',target]);
  assert.deepEqual(renewed.sectionRequests.map(r=>r.id),['ask-one','ask-two']);
  assert.equal(renewed.sections,undefined);
  assert.equal(errors.filter(line=>line.includes('files pending')).length,1);
  assert.doesNotMatch(errors.join(' '),/ask-one|Unrelated/);
  const file='Assets/Unrelated0.cs';
  const conflict=await run(['claim','both',file],3);
  assert.equal(conflict.sections.length,1);
  assert.deepEqual(conflict.sections[0].inspect,['files','check','one',file]);
  assert.doesNotMatch(JSON.stringify(conflict),/Unrelated1|private-context/);
  const detail=await run(['check','one',file],3);
  assert.match(detail.sections[0].mapping[0].context,/private-context/);
  assert.equal(detail.sections.length,1);
  assert.equal((await run(['list'])).sections.length,12);
  for(const args of [['share','both',target],['release','both',target],['release','both',target]]){
    const row=await run(args);
    assert.equal(row.sections,undefined);
    assert.doesNotMatch(JSON.stringify(row),/Unrelated|private-context/);
  }
  assert.deepEqual(db.sql("SELECT body FROM file_sections WHERE requester=? ORDER BY id").all(owner),old);
});

test('long inbox on a new claim is bounded, oldest first and fully available on request',async t=>{
  const {db,api}=fixture(t),{output,errors}=sectionInbox(t,db);
  const expires=Date.now()+60000;
  for(let i=0;i<9;i++){
    const item={id:randomUUID(),side:'one',path:source,requester:'other'+i,tag:'pending-edit',selection:String(i+1),
      route:'split',state:'pending',owners:[{owner,tag:'held',seq:null,expires:Date.now()+1200000}],
      accepted:[],expires,pendingSince:Date.now()-1000*i};
    db.sql('INSERT INTO file_sections VALUES(?,?,?,?,?,?)').run(item.id,'one',name,item.requester,expires,JSON.stringify(item));
  }
  assert.equal(await api.main(['files','claim','one','--tag','new','Assets/New.cs'],db),0);
  const row=output.pop();
  assert.deepEqual(row.pendingSections,{count:9,omitted:6,oldestMs:8000,inspect:['files','pending']});
  assert.deepEqual(row.sectionRequests.map(i=>i.pendingMs),[8000,7000,6000]);
  assert.equal(row.sectionRequests[0].acknowledge,undefined);
  assert.equal(errors.filter(s=>s.includes('files pending')).length,1);
  assert.equal(await api.main(row.pendingSections.inspect,db),0);
  const full=output.pop();
  assert.equal(full.length,9);
  assert.ok(full.every(item=>item.acknowledge.length));
  assert.equal(await api.main(['files','retained','--tag','held'],db),0);
  assert.equal(output.pop().claimReview.active,2);
  assert.equal(await api.main(['files','retained','one','--tag','held'],db),0);
  assert.equal(output.pop().claimReview.active,1);
  await assert.rejects(api.main(['files','retained','one','--tag','bad tag'],db),/Task tag/);
  const wait=await api.main(['files','wait','--section',full[0].id,'--seconds','0'],db);
  assert.equal(wait,3);
  assert.deepEqual(output.pop().sections,[{id:full[0].id,state:'unavailable'}]);
});

test('pending sections accompany publication and unrelated file receipts across both roles',async t=>{
  const {db,api,id}=fixture(t);
  const {output,errors,ask}=sectionInbox(t,db);
  const before=db.list();
  const claims=()=>db.sql('SELECT * FROM file_claims ORDER BY side').all();
  const initial=claims();
  db.sql("INSERT INTO git_publications VALUES(?,?,?,1,'one',NULL,NULL)").run('short',owner,Date.now());
  assert.equal(await api.main(['publish','status'],db),0);
  const status=output.pop();
  assert.deepEqual(status.fileWatch,['files','watch']);
  assert.equal(status.sectionRequests,undefined);
  ask();
  for(const cmd of [['publish','release','short'],['files','retained','one'],['publish','status'],['files','check','one','Assets/Unrelated.cs']]){
    assert.equal(await api.main(cmd,db),cmd[1]==='check'?3:0);
    const result=output.pop();
    assert.deepEqual(result.sectionRequests.map(r=>r.id),['ask-one','ask-two']);
    assert.deepEqual(result.sectionRequests[1].inspect,['files','check','two',source]);
    assert.deepEqual(result.fileWatch,['files','watch']);
    if(cmd[1]==='release')assert.equal(result.released,'short');
    if(cmd[1]==='release'||cmd[1]==='retained'){
      assert.equal(result.claimReview.active,1);
      assert.equal(result.claimReview.unconfirmed,1);
    }
    assert.match(errors.at(-1),/2 pending file requests.*files pending/);
  }
  await assert.rejects(api.main(['files','retained','invalid'],db),/scope/);
  await assert.rejects(api.main(['files','retained','one','two'],db),/scope/);
  assert.deepEqual(claims(),initial);
  assert.ok(sectionList(db,owner).every(r=>r.state==='pending'));
  assert.equal(db.read(id).state,'held');
  assert.deepEqual(db.list(),before);
});

test('section wake covers the held gap, immediate finish and queued verification without exposing the inbox to a peer',async t=>{
  const {db,api,id,next,advance}=fixture(t);
  assert.ok(db.register(next,token));
  const {output,errors,ask}=sectionInbox(t,db);
  assert.equal(await api.main(['wait',id,'0'],db),1);
  const held=output.pop();
  assert.deepEqual(held.fileWatch,['files','watch']);
  const watch=api.main([...held.fileWatch,'3'],db);
  assert.equal(output.length,0);
  ask();advance(220000);
  assert.equal(await watch,3);
  assert.equal(output.pop().sectionRequests.length,2);
  assert.equal(db.read(id).state,'held');
  assert.equal(await api.main(['finish',id,'compile','--until-repair','--until-request'],db),3);
  assert.equal(output.pop().waitReason,'section-request');
  assert.equal(db.read(id).requested,'final');
  const child=db.create({kind:'script',mask:3,token,version:null,test:true,build:1,allowHost:true,followFinish:true});
  assert.ok(db.register(child,token));
  assert.equal(await api.main(['status',child],db),0);
  const queued=output.pop();
  assert.deepEqual(queued.sectionWait,['wait',child,'--until-request']);
  assert.deepEqual(queued.sectionRequests.map(r=>r.pendingMs),[220000,220000]);
  assert.match(errors.at(-1),/2 pending file requests.*oldest 220s.*files pending/);
  assert.doesNotMatch(errors.at(-1),/Shared|worker|ask-one/);
  assert.equal(await api.main(queued.sectionWait,db),3);
  assert.equal(output.pop().state,'queued');
  assert.equal(await api.main(['status',next],db),0);
  const peer=output.pop();
  assert.equal(peer.sectionRequests,undefined);
  assert.equal(peer.sectionWait,undefined);
  assert.equal(peer.fileWatch,undefined);
});

test('section wake rejects malformed options before a checkpoint or a final request',async t=>{
  const {db,api,id}=fixture(t);
  const before=db.read(id);
  for(const cmd of [['checkpoint',id,'--until-repair'],['checkpoint',id,'--until-request','--until-request'],
    ['finish',id,'--until-request'],['finish',id,'compile','--until-request','--until-request'],
    ['finish',id,'compile','--until-request','--submit-verify','both']]){
    await assert.rejects(api.main(cmd,db),/Use (checkpoint|finish)/);
    assert.deepEqual(db.read(id),before);
  }
});

for(const phase of ['running','finishing'])test('pending file requests can end just the wait during '+phase,async t=>{
  const {db,api,id}=fixture(t);
  db.sql('UPDATE jobs SET state=?,kind=? WHERE id=?').run(phase,phase==='running'?'script':'migration',id);
  const expires=Date.now()+90000;
  db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,NULL,?)').run('one',name,source,owner,'unit',expires);
  const request={id:'section',side:'one',path:source,requester:'another',selection:'after:1+1',route:'split',state:'pending',
    anchored:true,owners:[{owner,tag:'unit',seq:null,expires}],accepted:[],expires};
  const insert=db.sql('INSERT INTO file_sections VALUES(?,?,?,?,?,?)');
  insert.run('section','one',name,'another',expires,JSON.stringify(request));
  const log=[],errors=[];
  t.mock.method(console,'log',value=>log.push(JSON.parse(value)));
  t.mock.method(console,'error',(...value)=>errors.push(value.join(' ')));
  const before=db.read(id);
  assert.equal(await api.main(['files','pending'],db),0);
  assert.equal(log[0].length,1);
  assert.equal(log[0][0].selection,request.selection);
  assert.equal(log[0][0].anchored,true);
  assert.equal(await api.main(['wait',id,'100','--until-request'],db),3);
  assert.equal(log[1].waitReason,'section-request');
  assert.equal(log[1].state,phase);
  assert.deepEqual(log[1].sectionRequests,log[0]);
  assert.equal(errors.filter(line=>line.includes('files pending')).length,1);
  assert.deepEqual(db.read(id),before);
  assert.equal(sectionList(db,owner)[0].state,'pending');
  assert.equal(await api.main(['wait',id,'0'],db),3);
  assert.equal(log[2].waitReason,undefined);
  assert.equal(log[2].state,phase);
});

test('long script progress reminds the recipient across sides without changing any result or publishing a path',async t=>{
  const {db,api,id,next,advance}=fixture(t);
  assert.ok(db.register(next,token));
  db.sql("UPDATE jobs SET state='running',kind='script',mask=2 WHERE id=?").run(id);
  db.armTest(id,token,null,{casePlan:{entry:'Tools/Runner.mjs',keys:['a','b'],cases:{}}});
  const expires=Date.now()+900000,log=[],errors=[];
  t.mock.method(console,'log',s=>log.push(JSON.parse(s)));
  t.mock.method(console,'error',(...args)=>errors.push(args.join(' ')));
  const ask=(key,since)=>{
    const file='Assets/Private'+key+'.cs',lower=file.toLowerCase();
    const r={id:key,side:'one',path:file,requester:'another',selection:'12',state:'pending',pendingSince:since,
      owners:[{owner,tag:'unit',seq:null,expires}],accepted:[],expires};
    db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,NULL,?)').run('one',lower,file,owner,'unit',expires);
    db.sql('INSERT INTO file_sections VALUES(?,?,?,?,?,?)').run(key,'one',lower,r.requester,expires,JSON.stringify(r));
  };
  const commands=[['holds'],['reviews'],['cases',id],['notices','--tests']];
  const read=async()=>{
    const writes=()=>db.sql('SELECT total_changes() AS n').get().n,before=writes();
    for(const args of commands)assert.equal(await api.main(args,db),0);
    assert.equal(writes(),before);
    return log.splice(0);
  };
  const original=await read();
  assert.equal(original[0][0].testProgress.stage,'armed');
  assert.deepEqual(errors,[]);
  ask('first',Date.now()-300000);
  ask('second',Date.now());
  assert.deepEqual(await read(),original);
  assert.equal(errors.length,commands.length);
  for(const message of errors){
    assert.match(message,/2 pending file requests.*1.*5 min.*files pending/);
    assert.doesNotMatch(message,/Private|another|first|second|unit|\.cs/);
  }
  errors.length=0;
  const live=api.main(['wait',id,'5'],db);
  advance(5000);
  assert.equal(await live,3);
  assert.equal(log.pop().state,'running');
  const progress=errors.find(line=>line.startsWith('Editor queue '+id+' running'));
  assert.match(progress,/cases=0\/2.*2 pending file requests.*files pending/);
  assert.doesNotMatch(progress,/Private|another|first|second|unit|\.cs/);
  errors.length=0;
  db.sql("UPDATE file_sections SET body=json_set(body,'$.state','accepted') WHERE id=?").run('first');
  assert.deepEqual(await read(),original);
  assert.equal(errors.length,commands.length);
  assert.ok(errors.every(s=>s.includes('1 pending file request')&&!s.includes('5 min')));
  advance(900001);
  errors.length=0;
  assert.deepEqual(await read(),original);
  assert.deepEqual(errors,[]);
  assert.equal(db.read(id).state,'running');
});

test('a single ticket status reads only the active recipient inbox once',async t=>{
  const {db,api,id}=fixture(t);
  const expires=Date.now()+60000,outputs=[];
  for(let i=0;i<64;i++){
    const path=(i===1?'Docs/':'Assets/')+'Entry'+i+'.md',name=path.toLowerCase(),who=i<2?owner:'peer'+i;
    const item={id:'ask'+i,side:'one',path,requester:'waiting',selection:'2',state:'pending',
      owners:[{owner:who,tag:'unit',seq:null,expires}],accepted:[],expires};
    db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,NULL,?)').run('one',name,path,who,'unit',expires);
    db.sql('INSERT INTO file_sections VALUES(?,?,?,?,?,?)').run(item.id,'one',name,item.requester,expires,JSON.stringify(item));
  }
  t.mock.method(console,'log',s=>outputs.push(JSON.parse(s)));
  t.mock.method(console,'error',()=>{});
  const sql=t.mock.method(db,'sql');
  assert.equal(await api.main(['status',id],db),0);
  assert.deepEqual(outputs[0].sectionRequests.map(s=>s.id),['ask0']);
  const queries=sql.mock.calls.map(c=>c.arguments[0]);
  assert.equal(queries.filter(q=>q.includes('JOIN file_claims c USING(side,name)')).length,1);
  assert.equal(queries.filter(q=>q.startsWith('SELECT owner,tag,seq,expires FROM file_claims')).length,1);
  assert.equal(queries.filter(q=>q.startsWith('SELECT side,name,body FROM file_sections')).length,0);
});

for(const mode of ['new','changed','accepted','expired','not my claim','owner changed','cross-side','none'])
test('group watch surfaces the current inbox across a run of tickets: '+mode,async t=>{
  const {db,api,id,next}=fixture(t);
  const errors=[],log=[];
  t.mock.method(console,'error',(...args)=>errors.push(args.join(' ')));
  t.mock.method(console,'log',value=>log.push(JSON.parse(value)));
  assert.ok(db.register(next,token));
  db.sql("UPDATE jobs SET kind='census',state='running',mask=? WHERE id=?").run(mode==='cross-side'?2:3,id);
  for(const kind of ['script','census']){
    const another=db.create({kind,mask:3,token,who:owner,test:true,version:null});
    db.register(another,token);
  }
  const claim=mode==='not my claim'?'other':owner,expires=Date.now()+(mode==='expired'?-1:60000);
  const request={id:'section',side:'one',path:source,requester:'waiting',selection:'1-2,4,6-9',route:'split',
    state:mode==='accepted'?'accepted':'pending',owners:[{owner:claim,tag:'unit',seq:null,expires}],
    accepted:mode==='accepted'?[owner]:[],expires,revision:mode==='changed'?2:1};
  if(mode!=='none'){
    db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,NULL,?)')
      .run('one',name,source,claim,mode==='owner changed'?'updated':'unit',expires);
    db.sql('INSERT INTO file_sections VALUES(?,?,?,?,?,?)')
      .run('section','one',name,'waiting',expires,JSON.stringify(request));
  }
  const original=db.list();
  const notify=['new','changed','cross-side'].includes(mode);
  assert.equal(await api.main(['reviews','watch','--mine','0'],db),3);
  const result=log.pop();
  assert.equal(result.tickets.length,3);
  assert.ok(!result.tickets.some(t=>t.id===next));
  assert.equal(result.waitReason,notify?'section-request':'timeout');
  const absent=['not my claim','expired','none'].includes(mode);
  assert.equal(await api.main(['files','watch','0'],db),absent?0:3);
  const files=log.pop();
  assert.equal(files.waitReason,notify?'section-request':absent?'idle':'timeout');
  assert.deepEqual(files.sectionRequests,result.sectionRequests??[]);
  if(notify){
    const [inbox]=result.sectionRequests;
    assert.deepEqual(inbox.waitingBehindYou,[{seq:db.read(next).seq,blockedBySeq:db.read(id).seq}]);
    assert.equal(inbox.revision,request.revision);
  }else assert.equal(result.sectionRequests,undefined);
  assert.deepEqual(db.list(),original);
  assert.deepEqual(errors,[]);
  assert.equal(await api.main(['holds'],db),0);
  assert.equal(errors.some(line=>line.includes('files pending')),notify);
  errors.length=0;
  for(const args of [[],['--recent'],[id],[next]]){
    await api.main(['status',...args],db);
    const rows=[log.pop()].flat(),shown=rows.filter(r=>r.sectionRequests);
    assert.equal(shown.length,notify&&args[0]!==next?1:0);
    assert.ok(shown.every(r=>r.mine&&r.sectionRequests[0].id==='section'));
    assert.equal(errors.some(e=>e.includes('files pending')),notify);
    errors.length=0;
  }
  assert.equal(db.read(id).state,'running');
  assert.equal(db.read(next).state,'queued');
});

test('waiting owners see pending file requests from any filtered poll without another Editor operation',async t=>{
  const {db,api,id,next,advance}=fixture(t);
  const {ask,output}=sectionInbox(t,db);
  db.sql("UPDATE jobs SET state='waiting',kind='patch',requested=NULL WHERE id=?").run(id);
  const other=db.create({kind:'script',mask:3,token,who:owner,test:true,version:null});
  assert.ok(db.register(other,token));
  assert.ok(db.register(next,token));
  ask();
  advance(771000);
  const changes=()=>db.sql('SELECT total_changes() AS n').get().n;
  const before=changes(),calls=t.mock.method(db,'sql');
  for(const action of ['list','status']){
    calls.mock.resetCalls();
    assert.equal(await api.main([action],db),0);
    const rows=output.pop();
    const ours=rows.filter(row=>row.mine);
    assert.equal(ours.length,2);
    assert.equal(ours.filter(row=>row.sectionRequests).length,1);
    for(const row of ours)assert.deepEqual(row.pendingSections,{count:2,oldestMs:771000,inspect:['files','pending']});
    assert.equal(rows.find(row=>row.id===next).pendingSections,undefined);
    assert.equal(calls.mock.calls.filter(c=>c.arguments[0].includes('JOIN file_claims c USING(side,name)')).length,1);
  }
  assert.equal(changes(),before);
});

test('each active owner sees pending sections while polling a single run or a filtered list',async t=>{
  const {db,api,id,next,advance}=fixture(t);
  const {ask,output,errors}=sectionInbox(t,db);
  // An older ticket may be waiting on one side while a later test runs.
  // Filtering the JSON to the later ticket must not hide our inbox.
  db.sql("UPDATE jobs SET kind='script',state='waiting',mask=1 WHERE id=?").run(id);
  const run=db.create({kind:'script',mask:2,token,who:owner,test:true,version:null});
  assert.ok(db.register(run,token));
  assert.ok(db.register(next,token));
  db.sql("UPDATE jobs SET state='running' WHERE id=?").run(run);
  db.armTest(run,token,null,{casePlan:{entry:'Tools/Private.mjs',keys:['private-a','private-b'],cases:{}}});
  db.sql("UPDATE jobs SET state='running' WHERE id=?").run(next);
  const list=async(...args)=>{
    assert.equal(await api.main(args,db),0);
    return output.pop();
  };
  const own=rows=>rows.find(r=>r.id===run);
  const check=(row,ms)=>{
    assert.equal(row.id,run);
    assert.deepEqual(row.sectionRequests.map(r=>r.side),roles);
    for(const r of row.sectionRequests){
      assert.equal(r.pendingMs,ms);
      assert.equal(r.longPending,ms>=300000?true:undefined);
      assert.deepEqual(r.inspect,['files','check',r.side,source]);
      assert.equal(r.selection,'78,237,244');
    }
  };
  assert.equal(own(db.list()).sectionRequests,undefined);
  ask();
  advance(771000);
  const writes=()=>db.sql('SELECT total_changes() AS n').get().n;
  const before=writes(),calls=t.mock.method(db,'sql');
  const scans=()=>calls.mock.calls.filter(c=>c.arguments[0].includes('JOIN file_claims c USING(side,name)')).length;
  for(const poll of [()=>db.list(),()=>list('status'),()=>list('status','--recent'),()=>list('list')]){
    const count=scans(),rows=await poll();
    assert.equal(scans()-count,1);
    check(own(rows),771000);
    assert.ok(rows.filter(r=>!(r.mine??(r.owner===owner))).every(r=>!r.sectionRequests));
    assert.equal(rows.filter(r=>r.sectionRequests).length,1);
  }
  errors.length=0;
  const polled=await list('list'),compact=own(polled);
  assert.equal(compact.mine,true);
  assert.equal(polled.find(r=>r.id===next).mine,false);
  assert.equal(compact.testProgress.completed,0);
  assert.equal(compact.testProgress.total,2);
  assert.doesNotMatch(JSON.stringify(compact),/private-|Private\.mjs|compiler|workerPid/);
  assert.deepEqual(errors,[]);
  check(api.info(db,db.read(run),false),771000);
  check(await list('status',run),771000);
  assert.equal((await list('status',next)).sectionRequests,undefined);
  assert.equal(writes(),before);
  db.sql("UPDATE jobs SET state='finishing',kind='edit' WHERE id=?").run(id);
  advance(5000);
  const count=scans(),pair=await list('status');
  assert.equal(scans()-count,1);
  check(own(pair),776000);
  assert.deepEqual(pair.find(r=>r.id===id).sectionRequests,own(pair).sectionRequests);
  db.sql("UPDATE file_sections SET body=json_set(body,'$.state','accepted') WHERE id=?").run('ask-one');
  assert.deepEqual(own(await list('list')).sectionRequests.map(r=>r.id),['ask-two']);
  advance(500000);
  assert.equal(own(await list('status')).sectionRequests,undefined);
  assert.equal(own(db.list()).sectionRequests,undefined);
  assert.equal(db.read(run).state,'running');
  assert.equal(db.read(id).state,'finishing');
  db.sql("UPDATE jobs SET pid=NULL,started=1 WHERE id=?").run(run);
  const changes=writes();
  assert.equal(own(await list('list')).state,'running');
  assert.equal(writes(),changes);
  await assert.rejects(api.main(['list','unknown'],db),/Use list/);
});

test('whole-file registration overlap wakes a live waiter without approving a split or changing the ticket',async t=>{
  const {db,api,id,next,advance}=fixture(t);
  const {output,errors}=sectionInbox(t,db);
  const insert=db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,NULL,?)');
  const expires=Date.now()+60000;
  db.sql("UPDATE jobs SET state='finishing',requested='final' WHERE id=?").run(id);
  const before=db.read(id);
  for(const who of [owner,'worker'])for(const path of ['Docs/Board.md','Tools/Runner.mjs'])
    insert.run('one',path.toLowerCase(),path,who,'direct',expires);
  assert.equal(await api.main(['files','overlaps'],db),0);
  assert.deepEqual(output.pop(),[]);
  await assert.rejects(api.main(['files','overlaps','other'],db),/Use files overlaps/);
  for(const args of [['files','watch','3'],['wait',id,'3','--until-request'],['reviews','watch',id,'3'],
      ['reviews','watch','--mine','3']]){
    const waiting=api.main(args,db);
    assert.equal(output.length,0);
    assert.equal(db.db.isTransaction,false);
    for(const side of roles)insert.run(side,name,source,'worker','same-method',expires);
    assert.equal(await waiting,3);
    const view=output.pop();
    assert.equal(view.waitReason,'file-overlap');
    assert.equal(view.fileOverlaps.withoutSections,2);
    assert.deepEqual(view.fileOverlaps.files.map(f=>f.side),roles);
    assert.ok(view.fileOverlaps.files.every(f=>f.others[0].tag==='same-method'&&!f.sections.length));
    assert.ok(!view.sectionRequests?.length);
    db.sql('DELETE FROM file_claims WHERE owner=? AND name=?').run('worker',name);
  }
  for(const side of roles)insert.run(side,name,source,'worker','same-method',expires);
  const changes=()=>db.sql('SELECT total_changes() AS n').get().n;
  const writes=changes();
  assert.equal(await api.main(['files','watch','0'],db),3);
  const overlap=output.pop();
  assert.equal(overlap.waitReason,'timeout');
  assert.equal(await api.main(['files','pending'],db),0);
  assert.deepEqual(output.pop(),[]);
  assert.equal(await api.main(['files','overlaps'],db),0);
  assert.deepEqual(output.pop(),overlap.fileOverlaps.files);
  for(const command of [['status',id],['status'],['list']]){
    assert.equal(await api.main(command,db),0);
    const rows=[output.pop()].flat();
    assert.deepEqual(rows.find(r=>r.id===id).fileOverlaps,overlap.fileOverlaps);
    assert.ok(!rows.find(r=>r.id===next)?.fileOverlaps);
  }
  assert.equal(await api.main(['status',next],db),0);
  assert.equal(output.pop().fileOverlaps,undefined);
  assert.ok(errors.some(msg=>msg.includes('files overlaps')));
  assert.doesNotMatch(errors.join(' '),/same-method|S\.cs/);
  assert.equal(changes(),writes);
  assert.deepEqual(db.read(id),before);
  db.sql('UPDATE file_claims SET expires=expires+1 WHERE owner=?').run('worker');
  assert.equal(api.info(db,db.read(id)).fileOverlaps.version,overlap.fileOverlaps.version);
  advance(60002);
  assert.equal(api.info(db,db.read(id)).fileOverlaps,undefined);
});

test('file watch stays available without any owned ticket and detects an owner handoff request',async t=>{
  const {db,api,advance}=fixture(t,'another');
  const log=[];
  t.mock.method(console,'log',s=>log.push(JSON.parse(s)));
  for(const args of [['-1'],['86401'],['1','2']])
    await assert.rejects(api.main(['files','watch',...args],db),/files watch/);
  const expires=Date.now()+900000;
  const claim=db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,NULL,?)');
  claim.run('one','docs/test.md','Docs/Test.md',owner,'notes',expires);
  claim.run('one',name,source,'other','other',expires);
  assert.equal(await api.main(['files','watch','5'],db),0);
  assert.deepEqual(log.pop(),{waitReason:'idle',sectionRequests:[]});
  claim.run('two',name,source,owner,'paint',expires);
  assert.equal(await api.main(['reviews','watch','--mine','0'],db),0);
  const info=log.pop();
  assert.equal(info.waitReason,'idle');
  assert.deepEqual(info.fileWatch,['files','watch']);
  assert.equal(await api.main([...info.fileWatch,'0'],db),3);
  assert.equal(log.pop().waitReason,'timeout');
  const watching=api.main([...info.fileWatch,'5'],db);
  assert.equal(log.length,0);
  assert.equal(db.db.isTransaction,false);
  const item={id:'ask',requester:'flight',route:'owner',side:'two',path:source,selection:'3',
    state:'pending',accepted:[],owners:[{owner,tag:'paint',seq:null,expires}],expires,pendingSince:Date.now(),
    outside:'private',project:'private'};
  db.sql('INSERT INTO file_sections VALUES(?,?,?,?,?,?)').run(item.id,'two',name,item.requester,expires,JSON.stringify(item));
  const changes=db.sql('SELECT total_changes() AS n').get().n;
  advance(300001);
  assert.equal(await watching,3);
  const response=log.pop(),[request]=response.sectionRequests;
  assert.equal(response.waitReason,'section-request');
  assert.equal(request.pendingMs,300001);
  assert.equal(request.longPending,true);
  assert.equal(request.route,'owner');
  assert.deepEqual(request.inspect,['files','check','two',source]);
  assert.doesNotMatch(JSON.stringify(response),/private/);
  assert.equal(db.sql('SELECT total_changes() AS n').get().n,changes);
  advance(600000);
  assert.equal(await api.main([...info.fileWatch,'5'],db),0);
  assert.equal(log.pop().waitReason,'idle');
});

test('a single review watch wakes on a new file request before the long test ends',async t=>{
  const {db,api,id}=fixture(t);
  const log=[];
  t.mock.method(console,'log',s=>log.push(JSON.parse(s)));
  db.sql("UPDATE jobs SET kind='script',state='running',mask=2 WHERE id=?").run(id);
  const expires=Date.now()+60000;
  db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,NULL,?)').run('one',name,source,owner,'unit',expires);
  const watching=api.main(['reviews','watch',id,'3'],db);
  assert.equal(log.length,0);
  const item={id:'ask',requester:'other',side:'one',path:source,selection:'12',route:'split',
    owners:[{owner,tag:'unit',seq:null,expires}],accepted:[],state:'pending',expires};
  db.sql('INSERT INTO file_sections VALUES(?,?,?,?,?,?)').run(item.id,'one',name,item.requester,expires,JSON.stringify(item));
  const before=db.list();
  assert.equal(await watching,3);
  const view=log.pop();
  assert.equal(view.waitReason,'section-request');
  assert.equal(view.state,'running');
  assert.equal(view.sectionRequests[0].pendingMs,null);
  assert.equal(view.sectionRequests[0].longPending,undefined);
  assert.deepEqual(db.list(),before);
  db.sql("UPDATE jobs SET state='ready',requested=? WHERE id=?").run(String(expires),id);
  assert.equal(await api.main(['reviews','watch',id,'3'],db),3);
  assert.equal(log.pop().waitReason,'ready');
  db.sql("UPDATE jobs SET state='succeeded',finished=? WHERE id=?").run(Date.now(),id);
  assert.equal(await api.main(['reviews','watch',id,'3'],db),0);
  assert.equal(log.pop().state,'succeeded');
});

test('group watch catches a new request in the handover from one long test to another',async t=>{
  const {db,api,id,next}=fixture(t);
  const log=[];
  t.mock.method(console,'log',s=>log.push(JSON.parse(s)));
  db.sql("UPDATE jobs SET kind='census',state='running' WHERE id=?").run(id);
  db.sql("UPDATE jobs SET owner=?,kind='script' WHERE id=?").run(owner,next);
  assert.ok(db.register(next,token));
  const third=db.create({kind:'census',mask:3,token,who:owner,test:true,version:null});
  const contact=db.create({kind:'migration',mask:3,token,who:'applicant',version:null});
  assert.ok(db.register(third,token));
  assert.ok(db.register(contact,token));
  const watch=api.main(['reviews','watch','--mine','3'],db);
  assert.deepEqual(log,[]);
  assert.ok(db.complete(id,'succeeded',{code:0}));
  assert.ok(db.claim(next,token));
  assert.ok(db.seal(next,token));
  assert.ok(db.start(next,token,null));
  const expires=Date.now()+90000;
  db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,NULL,?)').run('one',name,source,owner,'unit',expires);
  const request={id:'section',side:'one',path:source,requester:'applicant',selection:'7',route:'split',state:'pending',
    owners:[{owner,tag:'unit',seq:null,expires}],accepted:[],expires};
  db.sql('INSERT INTO file_sections VALUES(?,?,?,?,?,?)').run('section','one',name,'applicant',expires,JSON.stringify(request));
  const original=db.list();
  assert.equal(await watch,3);
  assert.equal(log[0].waitReason,'section-request');
  assert.deepEqual(log[0].tickets.map(r=>r.id),[next,third]);
  assert.deepEqual(log[0].sectionRequests[0].waitingBehindYou,[{seq:db.read(contact).seq,blockedBySeq:db.read(next).seq}]);
  assert.deepEqual(db.list(),original);
  assert.equal(sectionList(db,owner)[0].state,'pending');
  db.sql("UPDATE jobs SET state='ready',requested=? WHERE id=?").run(String(expires),next);
  assert.equal(await api.main(['reviews','watch','--mine','0'],db),3);
  assert.equal(log[1].waitReason,'ready');
  assert.equal(log[1].tickets[0].expiresAt,expires);
  assert.equal(log[1].sectionRequests[0].id,'section');
});

test('waiting through a review reports a later acknowledgment without taking the ticket',async t=>{
  const {db,api,id,next,expire}=fixture(t,'holder');
  expire();
  db.sql('UPDATE jobs SET owner=? WHERE id=?').run(owner,next);
  assert.ok(db.register(next,token));
  const sent=[];
  t.mock.method(console,'log',()=>{});
  t.mock.method(console,'error',(...args)=>{
    if(!args[0].startsWith('Waiting through review.'))return;
    sent.push(JSON.parse(args[1]));
    if(sent.length===1)acknowledge(db,id,'holder');
    else db.cancel(next);
  });
  const result=await api.main(['wait',next,'3','--through-review'],db);
  assert.equal(result,130);
  assert.equal(sent.length,2);
  assert.equal(sent[0].acknowledged,null);
  assert.ok(sent[1].acknowledged);
  assert.equal(db.read(id).state,'review');
});

test('an active preparation keeps its own publication wait across an earlier review without touching the reviewer',async t=>{
  const {db,api,id,next,expire}=fixture(t,'holder');
  const parent=db.create({kind:'script',mask:3,token,who:'builder',version:null});
  db.sql('UPDATE jobs SET owner=? WHERE id=?').run(owner,parent);
  assert.ok(db.register(parent,token));
  db.sql("UPDATE jobs SET state='waiting',requested='preparing' WHERE id=?").run(parent);
  db.sql('INSERT INTO test_preparations(id,began,mask,ticket,issues) VALUES(?,?,?,?,?)')
    .run(parent,Date.now(),3,next,'[]');
  db.sql("UPDATE jobs SET owner=?,kind='edit' WHERE id=?").run(owner,next);
  expire();
  assert.ok(db.register(next,token));
  const previous=process.env;
  process.env={...previous,UNITY_QUEUE_PREPARING_TEST:'1',UNITY_QUEUE_PREPARATION_ID:parent};
  t.after(()=>{process.env=previous;});
  const output=[],messages=[];
  t.mock.method(console,'log',value=>output.push(JSON.parse(value)));
  t.mock.method(console,'error',(...args)=>{
    if(args[0].startsWith('Waiting through review.')){
      messages.push(JSON.parse(args[1]));
      db.cancel(next);
    }
  });
  // A preparation context alone does not grant the automatic wait.
  db.sql('UPDATE test_preparations SET ticket=NULL WHERE id=?').run(parent);
  assert.equal(await api.main(['wait',next,'3'],db),3);
  assert.equal(output.pop().waitReason,'blocking-review');
  db.sql('UPDATE test_preparations SET ticket=? WHERE id=?').run(next,parent);
  assert.equal(db.activePreparation(parent)?.ticket,next,db.read(parent).state+' '+db.read(parent).reason);
  assert.equal(await api.main(['wait',next,'3'],db),130);
  assert.equal(messages.length,1);
  assert.equal(messages[0].acknowledged,null);
  assert.equal(db.read(next).state,'cancelled');
  assert.equal(db.read(id).state,'review');
  assert.equal(db.activePreparation(parent).ticket,next);
});

test('group watch reports review first and keeps the peer and acknowledged wait distinct',async t=>{
  const {db,api,id,next,expire}=fixture(t);
  const log=[];
  t.mock.method(console,'log',value=>log.push(JSON.parse(value)));
  expire();
  const watch=async code=>{
    assert.equal(await api.main(['reviews','watch','--mine','0'],db),code);
    return log.pop();
  };
  const own=await watch(3);
  assert.equal(own.waitReason,'review');
  assert.equal(own.tickets[0].review.mine,true);
  assert.equal(own.tickets[0].review.acknowledged,null);
  acknowledge(db,id,owner);
  db.sql("UPDATE jobs SET owner='transfer' WHERE id=?").run(id);
  db.sql('UPDATE jobs SET owner=? WHERE id=?').run(owner,next);
  const waiting=await watch(3);
  assert.equal(waiting.waitReason,'blocking-review');
  assert.ok(waiting.tickets[0].blockingReview.acknowledged);
  assert.equal(waiting.tickets[0].blockingReview.mine,false);
  db.sql("UPDATE jobs SET state='ready' WHERE id=?").run(next);
  assert.equal((await watch(3)).waitReason,'ready');
  db.sql("UPDATE jobs SET owner='third' WHERE id=?").run(next);
  assert.equal((await watch(0)).waitReason,'idle');
});

test('a pending request is visible to the waiting declarer before admission',t=>{
  const {db,api,next}=fixture(t,'another');
  db.sql('UPDATE jobs SET owner=? WHERE id=?').run(owner,next);
  const expires=Date.now()+90000;
  db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,NULL,?)').run('one',name,source,owner,'unit',expires);
  const request={id:'section',side:'one',path:source,requester:'another',selection:'1',route:'split',state:'pending',
    owners:[{owner,tag:'unit',seq:null,expires}],accepted:[],expires};
  db.sql('INSERT INTO file_sections VALUES(?,?,?,?,?,?)').run('section','one',name,'another',expires,JSON.stringify(request));
  const view=api.info(db,db.read(next));
  assert.equal(view.blockingState,'held');
  assert.equal(view.sectionRequests[0].path,source);
  assert.equal(view.sectionRequests[0].requester,'another');
  assert.equal(view.state,'queued');
});
