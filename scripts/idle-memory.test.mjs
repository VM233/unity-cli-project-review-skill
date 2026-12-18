import test from 'node:test';
import assert from 'node:assert/strict';
import {createStore} from './queue/store.mjs';
import {idleMemory} from './queue/idle-memory.mjs';
import {preparationProgress} from './queue/test-preparation.mjs';
import {MiB,minimumFree} from './queue/compile-budget.mjs';

async function fixture(t){
  const {Queue}=createStore('unused',3),db=new Queue(':memory:');
  t.after(()=>db.close());
  const roots={a:'A',b:'B'},masks={a:1,b:2};
  const f={db,time:Date.now(),free:2300*MiB,launched:[],events:[],probes:[],targets:[],delays:[]};
  f.editors=['a','b'].map((side,i)=>({side,stable:true,paused:false,playing:false,pid:71+i,dirty:false,scene:side}));
  f.job=()=>db.create({kind:'compile',mask:1,token:'token',version:null});
  f.hook=async()=>{};
  f.offer={event:'offer',id:17,parent:71,kind:'import',bytes:700*MiB};
  f.sample=async(editors,receive)=>{
    f.targets.push(...editors);
    await f.hook('sample');
    if(await receive({event:'ready'})!=='verify')return;
    for(const offer of [f.offer,{...f.offer,kind:'burst',id:18}]){
      await f.hook('offer');
      if(await receive(offer)!=='release')return;
      f.events.push(offer.id);
      await f.hook('dispatched');
      await receive({event:'result',id:offer.id,bytes:12*MiB,ok:true});
    }
    await receive({event:'done'});
  };
  const impl={now:()=>f.time,free:()=>f.free,host(){},
    launch:async(_entry,_args,_root,nonce)=>{assert.equal(db.db.isTransaction,false);f.launched.push(nonce);},
    sleep:async ms=>{assert.equal(db.db.isTransaction,false);f.delays.push(ms);f.time+=ms;await f.hook('sleep');},
    sample:async(...args)=>{assert.equal(db.db.isTransaction,false);await f.sample(...args);}
  };
  const inspectEditors=async mask=>{
    assert.equal(db.db.isTransaction,false);
    f.probes.push([f.time,mask]);
    await f.hook('inspect');
    return [{...f.editors[mask-1]}];
  };
  f.memory=idleMemory({roots,masks,inspectEditors},impl);
  f.status=()=>f.memory.status(db);
  f.watch=()=>f.memory.watch(db,f.launched.at(-1));
  assert.deepEqual(f.status(),{enabled:false});
  await f.memory.arm(db);
  assert.equal(f.launched.length,0);
  await f.memory.configure(db,'enable');
  assert.equal(f.launched.length,1);
  return f;
}

function offlineBuilder(f,waiting=false,product='Library',mask=1){
  const {db}=f;
  const id=db.create({kind:'script',mask,token:'p',test:true,trackPreparation:true,version:null});
  db.register(id,'p');db.claim(id,'p');db.seal(id,'p');
  assert.ok(db.beginPreparation(id,'p',mask,[{side:mask===1?'a':'b',product,reason:'inputs-changed'}]));
  if(waiting)preparationProgress(db,id,'waiting',product);
  else preparationProgress(db,id,'building',product,'16','378');
  return id;
}

for(const mode of ['builder','shared','other product','other scope','no counters','waiting only','publishing','new job',
    'progress','returned','active child','failed child','lost worker'])
test('memory pressure during independent preparation: '+mode,async t=>{
  const f=await fixture(t),{db}=f;
  t.mock.method(Date,'now',()=>f.time);
  const id=offlineBuilder(f,mode==='waiting only');
  if(mode==='shared'||mode==='other product'||mode==='other scope')
    offlineBuilder(f,true,mode==='other product'?'Other':'Library',mode==='other scope'?2:1);
  if(mode==='no counters')preparationProgress(db,id,'building','Library');
  if(mode==='lost worker')db.sql("UPDATE jobs SET state='review' WHERE id=?").run(id);
  if(['active child','failed child'].includes(mode)){
    const child=db.create({kind:'automation',mask:1,token:'c',preparingFor:id,version:null});
    if(mode==='failed child')db.complete(child,'failed',{},['queued']);
  }
  const allowed=['builder','shared','progress'].includes(mode);
  const initial=allowed||['new job','returned','publishing'].includes(mode);
  const status=f.status();
  assert.equal(status.phase,initial?'waiting-idle':'waiting-queue');
  assert.equal(status.active,db.list().filter(r=>r.finished==null).length);
  if(initial)assert.equal(status.offlinePreparations,status.active);
  f.hook=async step=>{
    if(step!=='sample')return;
    if(mode==='publishing')preparationProgress(db,id,'publishing','Library');
    if(mode==='returned')db.endPreparation(id,'p');
    if(mode==='new job')f.job();
    if(mode==='progress')preparationProgress(db,id,'building','Library','32','378');
  };
  const then=f.time;
  await f.watch();
  if(initial)assert.equal(f.probes[0][0]-then,120000);
  else assert.deepEqual(f.probes,[]);
  assert.deepEqual(f.events,allowed?[17,18]:[]);
  if(allowed){
    assert.equal(f.status().last.offlinePreparations,status.active);
    assert.equal(db.read(id).requested,'preparing');
    assert.equal(db.window(id),undefined);
  }
});

for(const mode of ['quiet later','busy twice','no workers','healthy later','queued later','disable','offline','changed at offer'])
test('one bounded resample of busy workers with fresh consent: '+mode,async t=>{
  const f=await fixture(t),start=f.time;
  t.mock.method(Date,'now',()=>f.time);
  const sample=f.sample;
  let attempts=0;
  f.sample=async(editors,receive)=>{
    attempts++;
    if(mode==='changed at offer'){
      assert.equal(await receive({event:'ready'}),'verify');
      assert.equal(await receive(f.offer),'release');
      await receive({event:'result',id:f.offer.id,changed:true,ok:false,bytes:f.offer.bytes});
      return receive({event:'done',observed:2,eligible:1});
    }
    if(attempts===1||mode==='busy twice')
      return receive({event:'done',observed:mode==='no workers'?0:2,eligible:0});
    return sample(editors,receive);
  };
  f.hook=async step=>{
    if(step!=='sleep'||attempts!==1)return;
    if(mode==='healthy later')f.free=minimumFree;
    if(mode==='queued later'&&!f.db.list().length)f.job();
    if(mode==='disable')await f.memory.configure(f.db,'disable');
    if(mode==='offline')f.db.sql('INSERT INTO offline_starts VALUES(?,?)').run(Math.floor(f.time/1000),MiB);
  };
  await f.watch();
  const fresh=mode==='quiet later'||mode==='busy twice';
  assert.equal(attempts,fresh?2:1);
  if(fresh){
    assert.equal(f.probes[2][0]-start,240000);
    assert.equal(f.status().last.recheckedAfter,start+120000);
  }
  assert.deepEqual(f.events,mode==='quiet later'?[17,18]:[]);
  if(mode==='changed at offer')assert.equal(f.status().last.workers[0].state,'worker-changed');
  if(mode==='queued later')assert.deepEqual(f.status().blockedBy,[{seq:1,state:'queued'}]);
});

test('a new drain near expiry keeps exactly one watcher and gives the new job its full quiet interval',async t=>{
  const f=await fixture(t);
  t.mock.method(Date,'now',()=>f.time);
  const original=f.status().watchingUntil;
  f.time=original-500;
  const id=f.job();
  f.db.complete(id,'cancelled',{code:1},['queued']);
  await f.memory.arm(f.db);
  assert.equal(f.launched.length,1);
  assert.equal(f.status().phase,'waiting-idle');
  assert.ok(f.status().watchingUntil>original+120000);
  const drained=f.time;
  await f.watch();
  assert.equal(f.probes[0][0]-drained,120000);
  assert.equal(f.status().last.afterSeq,f.db.read(id).seq);
  assert.deepEqual(f.events,[17,18]);
});

test('a stale watcher cannot adopt a new opt-in or a different root using the same queue',async t=>{
  const f=await fixture(t);
  const stale=f.launched[0];
  await f.memory.configure(f.db,'disable');
  await f.memory.configure(f.db,'enable');
  await f.memory.watch(f.db,stale);
  const other=idleMemory({roots:{a:'A',b:'elsewhere'},masks:{a:1,b:2},inspectEditors:assert.fail},
    {launch:assert.fail,host:()=>{}});
  await other.watch(f.db,f.launched.at(-1));
  assert.deepEqual(other.status(f.db),{enabled:false});
  assert.deepEqual(f.probes,[]);
  await f.watch();
  assert.deepEqual(f.events,[17,18]);
});

test('an unavailable helper or interrupted system response ends maintenance without creating an Editor job',async t=>{
  const f=await fixture(t);
  f.sample=async()=>{throw Error('unavailable');};
  await f.watch();
  assert.equal(f.status().last.state,'helper-unavailable');
  assert.equal(f.status().watcherPid,null);
  assert.deepEqual(f.db.list(),[]);
});

test('the real Windows helper ignores a non-Editor and returns its bounded receipt',{skip:process.platform!=='win32'},async t=>{
  const {Queue}=createStore('unused',1),db=new Queue(':memory:');
  t.after(()=>db.close());
  let nonce,at=Date.now();
  const memory=idleMemory({roots:{project:process.cwd()},masks:{project:1},
    inspectEditors:async()=>[{side:'project',stable:true,paused:false,playing:false,pid:process.pid,dirty:false}]},
    {now:()=>at,free:()=>1500*MiB,sleep:async ms=>{at+=ms;},launch:async(_e,_args,_root,id)=>{nonce=id;}});
  await memory.configure(db,'enable');
  await memory.watch(db,nonce);
  assert.equal(memory.status(db).last.state,'no-quiet-worker');
  assert.deepEqual(memory.status(db).last.workers,[]);
});

test('one optional watcher per group, no Editor reservation, samples once and records separate working sets',async t=>{
  const f=await fixture(t),start=f.time;
  assert.equal(f.status().phase,'waiting-idle');
  await Promise.all([f.memory.arm(f.db),f.memory.configure(f.db,'enable')]);
  assert.equal(f.launched.length,1);
  await Promise.all([f.watch(),f.watch()]);
  assert.equal(f.probes[0][0]-start,120000);
  assert.equal(f.probes.length,4);
  assert.deepEqual(f.events,[17,18]);
  const status=f.status();
  assert.equal(status.last.state,'completed');
  assert.deepEqual(status.last.workers.map(w=>[w.kind,w.beforeMiB,w.afterMiB]),[['import',700,12],['burst',700,12]]);
  assert.equal(status.watcherPid,null);
  assert.equal(status.phase,'dormant');
  assert.deepEqual(f.db.list(),[]);
  assert.equal(status.eligibleAfter-f.time,1800000);
  await f.memory.arm(f.db);
  f.hook=async step=>{if(step==='sleep')await f.memory.configure(f.db,'disable');};
  await f.watch();
  assert.equal(f.delays.at(-1),1800000);
  assert.equal(f.status().enabled,false);
  assert.deepEqual(f.events,[17,18]);
});

for(const event of ['active','healthy','disabled','recovered','pending','dirty','paused','playing','changed','closed',
  'other-project','main','small','duplicate','unknown','listener','registered','offline','replaced'])
test('watcher never treats an unconfirmed target as idle: '+event,async t=>{
  const f=await fixture(t);
  if(event==='active')f.job();
  if(event==='healthy')f.free=minimumFree;
  if(event==='disabled')await f.memory.configure(f.db,'disable');
  if(event==='pending')f.editors[0].pending=true;
  if(event==='dirty')f.editors[0].dirty=true;
  if(event==='paused')f.editors[0].paused=true;
  if(event==='playing')f.editors[0].playing=true;
  if(event==='closed')f.editors[0].closed=true;
  if(event==='other-project')f.offer.parent=99;
  if(event==='main')f.offer.id=71;
  if(event==='small')f.offer.bytes=255*MiB;
  if(event==='unknown')f.offer.kind='dotnet';
  if(event==='listener'||event==='registered'){
    Object.assign(f.editors[1],{playing:true,idleHost:true});
    if(event==='registered'){
      const id=f.job();
      f.db.complete(id,'cancelled',{code:1},['queued']);
      f.db.sql('INSERT INTO listener_origins VALUES(?,?,?,?,?)').run('b',id,72,'b',f.time);
    }
  }
  f.hook=async step=>{
    if(step==='sample'){
      if(event==='changed')f.editors[0].pid=81;
      if(event==='replaced')f.editors[0].scene='new';
    }
    if(step==='offer'){
      if(event==='recovered')f.free=minimumFree;
      if(event==='offline')f.db.sql('INSERT INTO offline_starts VALUES(?,?)').run(Math.floor(f.time/1000),MiB);
    }
  };
  if(event==='duplicate')f.offer.id=18;
  await f.watch();
  if(event==='registered'){
    assert.deepEqual(f.targets,[{root:'A',pid:71}]);
    assert.deepEqual(f.events,[17,18]);
  }else if(event==='duplicate')assert.deepEqual(f.events,[18]);
  else assert.deepEqual(f.events,[]);
  if(['healthy','active','disabled'].includes(event))assert.equal(f.probes.length,0);
});

test('new work can start while the OS reader is held, and cancels a pending offer before any trim',async t=>{
  const f=await fixture(t),hold=Promise.withResolvers(),entered=Promise.withResolvers();
  f.hook=async step=>{if(step==='offer'){entered.resolve();await hold.promise;}};
  const watcher=f.watch();
  await entered.promise;
  try{
    const id=f.job();
    f.db.register(id,'token');
    assert.ok(f.db.claim(id,'token'));
    assert.ok(f.db.start(id,'token',null));
    assert.equal(f.db.read(id).state,'running');
  }finally{hold.resolve();}
  await watcher;
  assert.deepEqual(f.events,[]);
});

test('a job that starts and finishes between samples invalidates both probes and resets the quiet period',async t=>{
  const f=await fixture(t);
  t.mock.method(Date,'now',()=>f.time);
  let interrupted;
  f.hook=async step=>{
    if(step==='offer'&&!interrupted){
      const id=f.job();
      f.db.complete(id,'cancelled',{code:1},['queued']);
      interrupted=f.time;
    }
  };
  await f.watch();
  assert.equal(f.targets.length,4);
  assert.equal(f.probes[4][0]-interrupted,120000);
  assert.deepEqual(f.events,[17,18]);
});

for(const step of ['sample','offer','dispatched'])
test('immediate opt out invalidates outstanding observations and never grants a second release: '+step,async t=>{
  const f=await fixture(t);
  f.hook=async stage=>{if(stage===step)await f.memory.configure(f.db,'disable');};
  await f.watch();
  assert.deepEqual(f.events,step==='dispatched'?[17]:[]);
  assert.equal(f.status().enabled,false);
});

test('memory recovery after one response stops further work and a lost result cannot authorize a retry',async t=>{
  const f=await fixture(t);
  f.hook=async step=>{if(step==='dispatched')f.free=minimumFree;};
  await f.watch();
  assert.deepEqual(f.events,[17]);
  f.free=1000*MiB;
  await f.memory.arm(f.db);
  f.hook=async step=>{if(step==='dispatched')throw Error('lost');};
  await f.watch();
  assert.equal(f.status().last.state,'partial');
  assert.equal(f.status().last.workers[0].state,'unconfirmed');
  assert.equal(f.status().eligibleAfter-f.time,1800000);
  assert.deepEqual(f.events,[17,17]);
});
