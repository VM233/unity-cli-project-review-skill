import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setImmediate as flush} from 'node:timers/promises';
import {standalone,bind,createEditorQueue} from './editor-queue.mjs';
import {serialReason} from './queue/runtime.mjs';
import {testPreparation} from './queue/test-preparation.mjs';
import {MiB,minimumFree,recoveredFree} from './queue/compile-budget.mjs';
import {preparePatch,readPatch} from './queue/source-patch.mjs';
import {assemblyRevision,checkPlayRequest,inputRevision} from './queue/test-inputs.mjs';
import {createUnityCliClient} from './unity-cli-client.mjs';

const token='test',ready={side:'project',stable:true,playing:false,paused:false,pid:4};
const stamp=(meta='a',source='b')=>meta.repeat(64)+'.'+source.repeat(64);
const state={side:'project',manual:true,imports:3,compilations:2,domains:1};
function fixture(t,paired=false,options={}){
  const root=path.resolve('single-project-fixture');
  const projects={left:root,right:path.resolve('second-project-fixture')};
  const dirs=Object.values(projects);
  const real=fs.realpathSync.native,stat=fs.lstatSync;
  t.mock.method(fs.realpathSync,'native',(file,...args)=>dirs.includes(file)?file:real(file,...args));
  t.mock.method(fs,'lstatSync',(file,...args)=>dirs.includes(path.dirname(file))?
    {isDirectory:()=>['Assets','Packages','ProjectSettings'].includes(path.basename(file)),isSymbolicLink:()=>false}:stat(file,...args));
  const api=paired?createEditorQueue({projects,...options}):standalone(root);
  const db=new api.Queue(':memory:');
  t.after(()=>db.close());
  const create=(kind,who=api.owner)=>db.create({kind,who,token,mask:paired?3:1,version:null});
  const runtime={
    assemblies:()=>stamp(),
    inspectEditors:async()=>[ready],revision:spec=>['edit','migration','probe','write'].includes(spec.kind)?null:stamp(),
    refreshState:async()=>[state],
    checkStorage(){},pause:async()=>assert.fail('Unplanned wait'),
    compile:async()=>({code:0,output:'compiled'}),execute:async()=>({code:0,output:'passed'})
  };
  if(paired){
    runtime.inspectEditors=async()=>[{...ready,side:'left'},{...ready,side:'right',pid:5}];
    runtime.refreshState=async()=>[{...state,side:'left'},{...state,side:'right'}];
  }
  return {api,db,root,runtime,create,projects};
}

function listenerFixture(t,inspectHost=async()=>true){
  const f=fixture(t,true,{inspectHost});
  const {api,db,runtime,create}=f;
  const scene='Assets/Listening.unity';
  const spec=api.services.describe('migration',['both','--idle-listener','right',scene]);
  const id=create('migration'),other=create('compile','other');
  db.register(other,token);
  const left={...ready,side:'left',scene:'Assets/Peer.unity',dirty:false};
  const right={...left,side:'right',scene,pid:5,playing:true,idleHost:true};
  const calls=[],events=[];
  runtime.inspectEditors=async mask=>[left,right].filter((_,i)=>mask&(1<<i)).map(s=>({...s}));
  runtime.listenerClient=side=>({
    async automation(name,{action}){
      assert.equal(name,'vm_auto_editor_play_mode');
      assert.equal(side,'right');
      assert.equal(db.read(id).requested,'native');
      assert.equal(db.read(id).state,'running');
      assert.equal(db.claim(other,token),false);
      assert.throws(()=>db.cancel(id));
      assert.equal(db.writeBlocker(3).id,id);
      calls.push(action);
      return {polling:{command:'read',arguments:{action,jobAccessToken:'private-test-value'}}};
    },
    async poll(receipt){
      const {action}=receipt.arguments;
      right.playing=right.idleHost=action==='play';
      await runtime.onTransition?.(action);
      return {status:'succeeded'};
    },
    close(){}
  });
  runtime.pendingEditor=api.services.pendingEditor;
  runtime.pause=async()=>{
    const row=db.read(id);
    events.push(row.state);
    if(row.state==='ready'){
      assert.equal(calls.length,0);
      db.take(id);
    }else if(row.state==='held'){
      assert.equal(right.playing,false);
      assert.equal(db.claim(other,token),false);
      db.requestMigration(id,'final');
    }else assert.fail('Unexpected wait in '+row.state);
  };
  return {...f,id,other,left,right,calls,events,spec,run:()=>api.work(db,id,token,spec,runtime)};
}

test('the standalone stop reserves both Editors for the safety check while the resume action needs only the listener',t=>{
  const {api,root}=fixture(t,true,{inspectHost:async()=>true,actions:{
    open:{file:'Launch.ps1',scope:()=> 'right',releaseHost:args=>args[0]==='stop',allowHost:args=>args[0]==='resume'}
  }});
  const real=fs.realpathSync,cmd=path.join(root,'Tools/Launch.ps1');
  t.mock.method(fs,'realpathSync',(file,...args)=>file===cmd?cmd:real(file,...args));
  const stop=api.dispatchSpec('open',['stop']);
  assert.equal(stop.mask,3);
  assert.equal(api.dispatchSpec('open',['resume']).mask,2);
  const saved={...ready,scene:'scene',dirty:false};
  const host={...saved,side:'right',playing:true,idleHost:true};
  const peer={...saved,side:'left',playing:true};
  assert.match(api.services.obstacle(stop,[peer,host]),/outside this queue/);
  assert.equal(api.services.obstacle(stop,[{...peer,playing:false},host]),'');
});

test('only registered pairs with explicit listener identity may request a managed migration',t=>{
  const {api}=fixture(t,true,{inspectHost:async()=>true});
  const args=['both','--idle-listener','right','Assets/Listening.unity'];
  assert.equal(api.services.describe('migration',args).offer,true);
  assert.equal(api.services.describe('migration',[...args,'--wait']).mask,3);
  for(const invalid of [['right',...args.slice(1)],args.slice(0,3),[...args,'--wait','--wait'],
    ['both','--idle-listener','wrong',args[3]],['both','--idle-listener','right','Assets/../bad.unity']])
    assert.throws(()=>api.services.describe('migration',invalid));
  assert.throws(()=>api.services.describe('edit',args));
});

test('a separate publisher waits for the existing test and guards only the selected Editor before new test admission',async t=>{
  const actions={publish:{file:'Build.mjs',scope:'left',prepare:true}};
  const spec={kind:'script',mask:1,test:true,build:1};
  const history=[];
  let dirty=true;
  const hook={
    check({editors}){assert.deepEqual(editors,['left']);history.push('check');return !dirty;},
    async prepare({env,run,projects}){
      assert.equal(env.UNITY_QUEUE_TICKET,undefined);
      assert.equal(env.UNITY_QUEUE_PROOF,undefined);
      assert.equal(env.UNITY_QUEUE_PREPARING_TEST,'1');
      assert.ok(path.isAbsolute(projects.left));
      await run('publish',['left']);
    }
  };
  const {db,api,root,runtime,projects}=fixture(t,true,{actions,prepareTest:hook});
  const controller=testPreparation(hook,projects,{left:1,right:2},actions);
  const real=fs.realpathSync,file=path.join(root,'Tools/Build.mjs');
  t.mock.method(fs,'realpathSync',(name,...args)=>name===file?file:real(name,...args));
  const existing=db.create({kind:'script',who:'other',mask:1,version:null,token});
  db.register(existing,token);db.claim(existing,token);db.start(existing,token,null);
  const parked=Promise.withResolvers(),gate=Promise.withResolvers();
  runtime.pause=async()=>{parked.resolve();await gate.promise;};
  runtime.inspectEditors=async()=>[{...ready,side:'left',dirty:false}];
  runtime.execute=async task=>{
    if(task.prepare){history.push('publish');dirty=false;}
    else history.push('test');
    return {code:0,output:'ok'};
  };
  const preparing=controller.before(spec,api.services.describe,async(kind,args)=>{
    const task=api.services.describe(kind,args);
    const id=db.create({...task,token,version:runtime.revision(task)});
    await api.work(db,id,token,task,runtime);
    assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  });
  await parked.promise;
  assert.deepEqual(history,['check']);
  assert.deepEqual(db.list().map(r=>r.kind),['script','publish']);
  assert.equal(dirty,true);
  const free=db.create({kind:'compile',mask:2,who:'independent',version:null,token});
  db.register(free,token);assert.ok(db.claim(free,token));
  db.complete(free,'succeeded',{code:0},['checking']);
  db.complete(existing,'succeeded',{code:0});gate.resolve();
  await preparing;
  assert.deepEqual(history,['check','publish','check']);
  const id=db.create({...spec,token,version:null});
  runtime.compile=async()=>{history.push('compile');return {code:0,output:'compiled'};};
  await api.work(db,id,token,spec,runtime);
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.deepEqual(history,['check','publish','check','check','compile','check','test']);
});

for(const when of ['admission','compile'])test('a changed prerequisite at '+when+' is rejected without nested preparation',async t=>{
  let dirty=when==='admission';
  const calls=[];
  const {db,api,runtime,create}=fixture(t,true,{prepareTest:{
    check:()=>!dirty,prepare:()=>calls.push('prepare')
  }});
  const id=create('script');
  runtime.compile=async()=>{calls.push('compile');dirty=true;return {code:0,output:'ok'};};
  runtime.execute=async()=>{calls.push('test');return {code:0};};
  await api.work(db,id,token,{kind:'script',mask:3,test:true},runtime);
  assert.equal(db.read(id).state,'stale',db.read(id).reason);
  assert.deepEqual(calls,when==='admission'?[]:['compile']);
});

test('check is read-only on a clean test, preparation cannot recurse or claim success without fresh inputs',async()=>{
  const calls=[],spec={kind:'script',mask:3,test:true};
  let clean=true;
  const hook=testPreparation({
    check:({editors})=>{calls.push(editors.join(','));return clean;},
    async prepare({run}){
      await assert.rejects(hook.before(spec),/recursively/);
      assert.throws(()=>run('script'),/registered preparation/);
    }
  },{one:'a',two:'b'},{one:1,two:2},{});
  await hook.before({kind:'compile',mask:3});
  await hook.before(spec);
  assert.deepEqual(calls,['one,two']);
  clean=false;
  await assert.rejects(hook.before(spec),/still missing/);
  assert.equal(calls.length,3);
});

test('paired migration owns stop, failed checkpoint, failed final, repair and restoration without a handoff gap',async t=>{
  const {db,api,id,other,run,runtime,right,calls}=listenerFixture(t);
  let passes=0;
  runtime.pause=async()=>{
    const row=db.read(id);
    if(row.state==='ready'){
      assert.equal(right.playing,true);
      assert.equal(db.listener(id),undefined);
      db.take(id);return;
    }
    assert.equal(row.state,'held');
    assert.equal(db.listener(id).stage,'stopped');
    assert.equal(right.playing,false);
    assert.equal(db.sharedMask(),3);
    if(passes)assert.equal(row.code,1);
    db.requestMigration(id,passes?'final':'checkpoint');
  };
  runtime.compile=async mask=>{
    assert.equal(mask,3);
    assert.equal(right.playing,false);
    assert.equal(db.claim(other,token),false);
    assert.equal(db.writeBlocker(2).id,id);
    return {code:++passes<3?1:0,output:'compiler output'};
  };
  await run();
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.equal(passes,3);
  assert.deepEqual(calls,['stop','play']);
  assert.equal(db.listener(id).stage,'restored');
  assert.equal(right.playing,true);
  assert.equal(db.claim(other,token),true);
  assert.doesNotMatch(JSON.stringify(api.info(db,db.read(id))),/private-test-value/);
});

test('external Play parks without touching the listener, distinguishes another queued owner, and allows an independent turn',async t=>{
  const {api,db,id,other,run,left,right,calls,runtime}=listenerFixture(t);
  left.playing=true;
  const pause=runtime.pause;
  runtime.pause=async()=>{
    if(db.read(id).state!=='waiting')return pause();
    const external=api.info(db,db.read(id));
    assert.equal(external.blockingSource,'outside-queue-play');
    assert.equal(external.blockedBy,undefined);
    assert.equal(right.playing,true);
    assert.deepEqual(calls,[]);
    const single=db.create({kind:'probe',mask:2,token,version:null,who:'independent'});
    db.cancel(other,'other');
    db.register(single,token);
    assert.ok(db.claim(single,token));
    const occupied=api.info(db,db.read(id));
    assert.equal(occupied.blockingSource,'ticket');
    assert.equal(occupied.blockedBy,single);
    assert.equal(occupied.blockedByKind,'probe');
    db.complete(single,'succeeded',{code:0},['checking']);
    left.playing=false;
  };
  await run();
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.deepEqual(calls,['stop','play']);
});

for(const change of ['cancel','peerPlay','world','dirty','replaced','scene'])test('no listener stop or write grant after '+change,async t=>{
  const {db,id,run,left,right,calls,runtime}=listenerFixture(t);
  runtime.pause=async()=>{
    assert.equal(db.read(id).state,'ready');
    if(change==='cancel')return db.cancel(id);
    db.take(id);
    if(change==='peerPlay')left.playing=true;
    if(change==='world')right.idleHost=false;
    if(change==='dirty')left.dirty=true;
    if(change==='replaced')right.pid++;
    if(change==='scene')right.scene='Assets/Other.unity';
  };
  await run();
  assert.equal(db.read(id).state,change==='cancel'?'cancelled':'failed');
  assert.equal(db.read(id).started,null);
  assert.equal(right.playing,true);
  assert.deepEqual(calls,[]);
});

test('a late external Play restores the listener before denying the write, with no wait for the peer',async t=>{
  const {db,id,run,left,right,calls,events,runtime}=listenerFixture(t);
  runtime.onTransition=async action=>{if(action==='stop')left.playing=true;};
  await run();
  assert.equal(db.read(id).state,'failed');
  assert.match(db.read(id).reason,/Listener restored/);
  assert.deepEqual(events,['ready']);
  assert.deepEqual(calls,['stop','play']);
  assert.equal(left.playing,true);
  assert.equal(right.playing,true);
  assert.equal(db.sharedMask(),0);
});

test('no listener is started when both Editors were originally editing',async t=>{
  const {db,id,run,right,calls}=listenerFixture(t);
  right.playing=right.idleHost=false;
  await run();
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.equal(db.listener(id),undefined);
  assert.deepEqual(calls,[]);
});

test('the last host read can veto stopping when a session opens during the peer check',async t=>{
  const {db,id,calls,right,run}=listenerFixture(t,async()=>false);
  await run();
  assert.equal(db.read(id).state,'failed');
  assert.equal(db.read(id).started,null);
  assert.equal(db.listener(id),undefined);
  assert.deepEqual(calls,[]);
  assert.equal(right.playing,true);
});

test('a completed listener ticket is historical evidence, not a live blocker or permission to stop another Play',async t=>{
  const {api,db,runtime,create}=fixture(t,true);
  const host={...ready,side:'right',scene:'Assets/Listening.unity',dirty:false,playing:true,idleHost:true};
  const left={...ready,side:'left',pid:8};
  let listening=false;
  runtime.inspectEditors=async()=>[left,{...host,playing:listening,idleHost:listening}];
  runtime.execute=async()=>{listening=true;return {code:0,output:''};};
  const opening=create('open');
  runtime.revision=()=>null;
  await api.work(db,opening,token,{kind:'open',mask:3,allowHost:true},runtime);
  assert.equal(db.read(opening).state,'succeeded');
  const id=create('compile');
  runtime.pause=async()=>{
    const info=api.info(db,db.read(id));
    assert.equal(info.blockingSource,'idle-listener');
    assert.equal(info.blockedBy,undefined);
    assert.match(info.reason,/last verified by #1/);
    db.cancel(id);
  };
  await api.work(db,id,token,{kind:'compile',mask:3},runtime);
  assert.equal(db.read(id).state,'cancelled',db.read(id).reason);
  assert.equal(db.listenerOrigin({...host,idleHost:false}),undefined);
  assert.equal(db.listenerOrigin(host).id,opening);
  assert.equal(db.listenerOrigin({...host,playing:false}),undefined);
  assert.equal(db.listenerOrigin(host),undefined);
  assert.match(api.services.obstacle({kind:'compile'},[host]),/verified idle listener/);
});

for(const transition of ['stop','play'])test('an unresolved '+transition+' receipt blocks release with no replay',async t=>{
  const {db,id,run,other,runtime,calls}=listenerFixture(t);
  runtime.onTransition=async action=>{if(action===transition)throw Error('Lost connection');};
  await run();
  assert.equal(db.read(id).state,'review');
  assert.equal(db.read(id).requested,'native');
  assert.equal(db.claim(other,token),false);
  assert.equal(db.listener(id).stage,transition==='stop'?'stopping':'restoring');
  assert.deepEqual(calls,transition==='stop'?['stop']:['stop','play']);
});

const enough={serial:false,cpus:8,free:8*1024**3};
const good={command:'recompile',success:true,data:{failed:false,compiling:false,errors:[],summary:{errors:0,warnings:0}}};
const bad={command:'recompile',success:false,data:null,errors:[{code:'COMMAND_FAILED',message:'CS1061 missing member'}]};

function harness(t,{resources=enough,kind='compile'}={}){
  const {api,db,create,runtime,projects}=fixture(t,true);
  const id=create(kind),next=create('compile','second');
  db.register(next,token);
  const started=[],left=Promise.withResolvers(),right=Promise.withResolvers();
  const launch=(_,args,options)=>{
    assert.equal(args.at(-1),'600');
    assert.equal(options.timeout,630000);
    const primary=args.includes(projects.left);
    started.push(primary?'left':'right');
    return Object.assign((primary?left:right).promise.then(reply=>({stdout:JSON.stringify(reply)})),
      {child:{pid:primary?101:102}});
  };
  runtime.compile=(mask,child,budget)=>api.services.compile(mask,child,{...budget,launch,resources});
  runtime.execute=async(spec,id,token,child,budget)=>{
    assert.equal(spec.kind,'compile');
    return runtime.compile(spec.mask,child,budget);
  };
  const run=()=>api.work(db,id,token,{kind,mask:3,test:kind==='script'},runtime);
  return {api,db,id,next,runtime,started,left,right,run,projects};
}

const fakeProcess=(pid,result)=>Object.assign(Promise.resolve(result).then(value=>({stdout:JSON.stringify(value)})),{child:{pid}});

const flagged={...good,data:{...good.data,compilationFailed:true}};
test('reload confirmation separates drained PIDs, unresolved conditions, nested engine timings and the final idle check',async t=>{
  const {api,db,create,runtime}=fixture(t);
  const id=create('compile'),next=create('compile','other');
  db.register(next,token);
  const log=editorLog(t,'Editor.log','*** Tundra build failed (81.61 seconds - 0:01:21)\nDomain Reload Profiling: 99ms\n');
  const cli=Promise.withResolvers(),status=Promise.withResolvers(),idle=Promise.withResolvers();
  let time=1000,refresh=0,probes=0;
  const checks=[],launched=[],current=()=>db.compilers(id)[0];
  runtime.now=()=>time;
  runtime.execute=(spec,id,token,child,budget)=>api.services.compile(spec.mask,(pid,progress)=>{
    child(pid,progress);
    if(progress.timing?.step==='retry_reload')checks.push(current());
  },{...budget,manual:()=>true,
    launch(_,args){
      launched.push(args.at(-1));
      return args.at(-1)==='600'?fakeProcess(80040,cli.promise):fakeProcess(81041,status.promise);
    },
    readEditor:async(_,step)=>{
      if(++probes===1){time+=20000;return {pending:true,pendingCode:'STATUS_PIPELINE_LOAD_PENDING'};}
      step('vm_auto_editor_state');
      time+=5000;
      return ready;
    },
    readRefresh:async()=>{
      if(!refresh++)return [state];
      time+=3000;
      return [{...state,domains:refresh-1,compilations:3}];
    },
    sleep:async()=>assert.fail('Slow probes already consumed the interval')
  });
  runtime.inspectEditors=async(_,observe)=>{
    if(observe){
      observe('project','vm_auto_editor_state');
      await idle.promise;
      observe('project','observed',ready);
    }
    return [ready];
  };
  const work=api.work(db,id,token,{kind:'compile',mask:1},runtime);
  await flush();
  assert.equal(current().pid,80040);
  log.append('*** Tundra build success (38.13 seconds), 6 items updated, 2708 evaluated\n');
  time+=42000;
  cli.resolve(flagged);await flush();
  assert.deepEqual(checks.map(c=>[c.phase,c.pid,c.timing.step]),[
    ['confirming',null,'retry_reload'],['confirming',null,'retry_reload']]);
  assert.match(checks[0].timing.lastUnmet,/STATUS_PIPELINE_LOAD_PENDING/);
  assert.match(checks[1].timing.lastUnmet,/Waiting for domain > 1/);
  assert.equal(current().timing.step,'recompile_status');
  assert.equal(current().pid,81041);
  assert.equal(db.hasLiveProcess(db.read(id),pid=>pid===80040),false);
  assert.equal(db.hasLiveProcess(db.read(id),pid=>pid===81041),true);
  assert.equal(db.claim(next,token),false);
  log.append('Domain Reload Profiling: 26624ms\r\nAsset Pipeline Refresh (id=abc): Total: 31.070 seconds - Initiated by StopAssetImportingV2(ForceSynchronousImport | ForceDomainReload)\n');
  log.append('Asset Pipeline Refresh (id=xyz): Total: 0.005 seconds - Initiated by RefreshV2\n');
  time+=9000;
  status.resolve({status:'completed',failed:false,errors:[],compilationFailed:false});await flush();
  assert.equal(current().pid,null);
  assert.equal(current().timing.step,'vm_auto_editor_state');
  assert.equal(db.hasLiveProcess(db.read(id),pid=>pid===81041),false);
  assert.equal(db.claim(next,token),false);
  time+=4000;idle.resolve();await work;
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.equal(db.claim(next,token),true);
  const {timing}=current();
  assert.deepEqual(launched,['600','recompile_status']);
  assert.equal(timing.step,null);
  assert.equal(timing.cliMs,42000);
  assert.equal(timing.confirmationMs,45000);
  assert.equal(timing.exitToStableMs,25000);
  assert.equal(timing.exitToVerifiedMs,49000);
  assert.equal(timing.spentMs.retry_reload,0);
  assert.equal(timing.spentMs.recompile_status,9000);
  assert.equal(timing.spentMs.vm_auto_editor_state,14000);
  assert.deepEqual(timing.engine,{file:'Editor.log',tundraMs:38130,domainReloadMs:26624,reloadRefreshMs:31070});
});

test('transient CLI errors during reload only delay readback, never redispatch the compile',async t=>{
  const {api,db,create,runtime}=fixture(t);
  const id=create('compile'),calls=[],waits=[],unmet=[],probes=[];
  let clock=1000,count=0;
  runtime.now=()=>clock;
  runtime.execute=(spec,id,token,child,budget)=>api.services.compile(spec.mask,child,{...budget,
    manual:()=>true,
    readRefresh:async()=>[count?{...state,domains:2,compilations:3}:state],
    readEditor:async()=>{
      probes.push(clock);
      clock+=100;
      const code=['STATUS_ALL_UNREACHABLE','EDITOR_NOT_RUNNING'][count++];
      if(code)throw Object.assign(Error('Transient'),{details:{result:{errors:[{code}]}}});
      return count===3?{...ready,stable:false,busy:'isUpdating'}:ready;
    },
    sleep:async ms=>{
      waits.push(ms);clock+=ms;
      const [c]=db.compilers(id);
      unmet.push([c.pid,c.timing.lastUnmet]);
    },
    launch(_,args){
      calls.push(args.at(-1));
      return fakeProcess(150+calls.length,calls.length===1?flagged:
        {status:'completed',failed:false,compilationFailed:false,errors:[]});
    }
  });
  await api.work(db,id,token,{kind:'compile',mask:1},runtime);
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.deepEqual(calls,['600','recompile_status']);
  assert.deepEqual(waits,[1900,1900,1900]);
  assert.deepEqual(probes,[1000,3000,5000,7000]);
  assert.deepEqual(unmet.map(([pid])=>pid),[null,null,null]);
  assert.match(unmet[0][1],/STATUS_ALL_UNREACHABLE/);
  assert.match(unmet[1][1],/EDITOR_NOT_RUNNING/);
  assert.equal(unmet[2][1],'isUpdating');
});

for(const phase of ['recompile','recompile_status'])test('an unconfirmed '+phase+' process still blocks recovery',async t=>{
  const {api,db,create,runtime}=fixture(t);
  const id=create('compile');
  let refresh=0;
  runtime.execute=(spec,id,token,child,budget)=>api.services.compile(spec.mask,child,{...budget,
    manual:()=>true,readEditor:async()=>ready,readRefresh:async()=>[refresh++?{...state,domains:2,compilations:3}:state],
    launch(_,args){
      if(phase==='recompile_status'&&args.at(-1)==='600')return fakeProcess(151,flagged);
      return Object.assign(Promise.reject(Error('Transport failed before process exit')),
        {child:{pid:152,exitCode:null,signalCode:null}});
    }
  });
  await api.work(db,id,token,{kind:'compile',mask:1},runtime);
  const [c]=db.compilers(id);
  assert.equal(db.read(id).state,'review');
  assert.equal(c.phase,'uncertain');
  assert.equal(c.pid,152);
  assert.equal(c.timing.cliExitedAt!=null,phase==='recompile_status');
  assert.equal(db.hasLiveProcess(db.read(id),pid=>pid===152),true);
  assert.equal(db.hasLiveProcess(db.read(id),pid=>pid===151),false);
});

test('a replacement Editor cannot confirm the original compile or launch a test',async t=>{
  const {api,db,create,runtime}=fixture(t);
  const id=create('script'),calls=[];
  let changed=false;
  runtime.inspectEditors=async()=>[changed?{...ready,pid:99}:ready];
  runtime.compile=(mask,child,budget)=>api.services.compile(mask,child,{...budget,manual:()=>true,
    readEditor:async()=>{changed=true;return {...ready,pid:99};},readRefresh:async()=>[state],
    launch(_,args){calls.push(args.at(-1));return fakeProcess(153,flagged);}
  });
  runtime.execute=async()=>{calls.push('test');};
  await api.work(db,id,token,{kind:'script',mask:1,test:true},runtime);
  assert.equal(db.read(id).state,'review');
  assert.deepEqual(calls,['600']);
  assert.match(db.compilers(id)[0].reason,/instance changed/);
  assert.equal(db.compilers(id)[0].timing.stepElapsedMs,undefined);
});

test('a slow Editor cannot delay recording its sibling or add a second full delay between readbacks',async t=>{
  const {db,id,runtime,run,left,right}=harness(t);
  const gate=Promise.withResolvers(),seen=Promise.withResolvers();
  const original=runtime.inspectEditors;
  let now=1000,reads=0;
  runtime.now=()=>now;
  runtime.inspectEditors=async(mask,observe)=>{
    const states=await original(mask);
    if(!observe)return states;
    if(mask===2){
      if(now===1000){now+=300;seen.resolve();}
      return [states[1]];
    }
    if(++reads===1){
      await gate.promise;
      now+=20000;
      states[0]={side:'left',pending:true,pendingCode:'EDITOR_NOT_RUNNING'};
    }
    return [states[0]];
  };
  const work=run();
  left.resolve(good);right.resolve(good);await seen.promise;await flush();
  const [slow,fast]=db.compilers(id);
  assert.equal(slow.timing.step,'status');
  assert.equal(fast.timing.exitToVerifiedMs,300);
  assert.equal(db.read(id).state,'running');
  gate.resolve();await work;
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.equal(reads,2);
  assert.deepEqual(db.compilers(id).map(c=>c.timing.exitToVerifiedMs),[20300,300]);
});

test('a blocked peer cannot defer due reload probes, a live peer is never probed twice, and actual sleep is separate',async t=>{
  const {db,id,runtime,run,left,right}=harness(t);
  const stop=Promise.withResolvers();
  let now=1000,slow=0,fast=0;
  runtime.now=()=>now;
  runtime.pause=async ms=>{now+=ms;};
  runtime.inspectEditors=async(mask,observe)=>{
    const a={...ready,side:'left'},b={...ready,side:'right',pid:5};
    if(!observe)return [a,b];
    if(mask===2){slow++;await stop.promise;return [b];}
    now+=++fast===1?6000:500;
    return fast===3?[a]:[{side:'left',pending:true,stable:false}];
  };
  const work=run();
  left.resolve(good);right.resolve(good);
  await flush();
  try{
    assert.equal(fast,3);
    assert.equal(slow,1);
    assert.equal(db.read(id).state,'running');
    const {timing}=db.compilers(id)[0];
    assert.equal(timing.probes,3);
    assert.equal(timing.spentMs.retry_timer,4500);
    assert.equal(timing.exitToVerifiedMs,11500);
  }finally{stop.resolve();await work;}
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
});

for(const mode of ['unique','rotate','multiple'])test('ordinary compilation records only unambiguous new EditorCli.log events: '+mode,async t=>{
  const {api,db,create,runtime}=fixture(t);
  const id=create('compile'),log=editorLog(t,'EditorCli.log','Domain Reload Profiling: 987ms\n');
  let calls=0;
  runtime.execute=(spec,id,token,child,budget)=>api.services.compile(spec.mask,child,{...budget,manual:()=>false,launch(){
    calls++;
    log.append('*** Tundra build success (61.83 seconds - 0:01:01)\nDomain Reload Profiling: 22297ms\n');
    if(mode==='multiple')log.append('Domain Reload Profiling: 123ms\n');
    if(mode==='rotate')log.rotate();
    return fakeProcess(123,good);
  }});
  await api.work(db,id,token,{kind:'compile',mask:1},runtime);
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.equal(calls,1);
  const [{timing,pid}]=db.compilers(id);
  assert.equal(pid,null);
  assert.equal(timing.confirmationMs,undefined);
  if(mode==='rotate')assert.match(timing.engine.reason,/No verified/);
  else assert.deepEqual(timing.engine,{file:'EditorCli.log',tundraMs:61830,domainReloadMs:mode==='multiple'?null:22297});
});

test('two real child PIDs remain distinct and the second result arrives while the first process is held',async t=>{
  const {db,api,create,projects}=fixture(t,true);
  const id=create('compile');
  db.register(id,token);db.claim(id,token);db.start(id,token,null);
  const tasks=[],finished=Promise.withResolvers();
  const launch=(_,args)=>{
    const cmd=promisify(execFile)(process.execPath,['-e',
      'process.stdin.once("data",()=>{console.log('+JSON.stringify(JSON.stringify(good))+');process.exitCode=0})',
    ],{windowsHide:true,timeout:10000});
    tasks.push(cmd);
    if(args.includes(projects.right))cmd.child.stdin.end('go');
    return cmd;
  };
  const running=api.services.compile(3,(pid,p)=>{
    db.child(id,pid,p);
    if(p.side==='right'&&p.phase==='succeeded')finished.resolve();
  },{launch,resources:enough});
  try{
    assert.equal(tasks.length,2);
    const records=db.compilers(id);
    assert.deepEqual(records.map(c=>c.pid),tasks.map(p=>p.child.pid));
    assert.notEqual(records[0].pid,records[1].pid);
    assert.deepEqual(records.map(c=>c.phase),['compiling','compiling']);
    await Promise.race([finished.promise,running]);
    assert.deepEqual(db.compilers(id).map(c=>c.phase),['compiling','succeeded']);
    assert.equal(tasks[0].child.exitCode,null);
    assert.equal(db.hasLiveProcess(db.read(id),pid=>pid===records[0].pid),true);
    assert.equal(tasks[1].child.exitCode,0);
    const right=db.compilers(id)[1];
    assert.equal(right.pid,null);
    assert.equal(right.timing.cliPid,records[1].pid);
    assert.equal(db.hasLiveProcess(db.read(id),pid=>pid===records[1].pid),false);
  }finally{tasks[0]?.child.stdin.end('go');}
  const result=await running;
  assert.equal(result.code,0);
  assert.deepEqual(JSON.parse(result.output).map(r=>r.side),['left','right']);
  assert.ok(db.compilers(id).every(c=>c.finishedAt>=c.startedAt));
});

test('a failed paired checkpoint collects both diagnostics, keeps its ticket and then accepts a clean final pass',async t=>{
  const {api,db,id,next,run,left,right,runtime,started}=harness(t,{kind:'migration'});
  let stage=0;
  runtime.pause=async()=>{
    assert.equal(db.read(id).state,'held');
    assert.equal(db.claim(next,token),false);
    if(stage++===0){db.requestMigration(id,'checkpoint');return;}
    assert.equal(db.read(id).code,1);
    const rows=JSON.parse(db.result(id).output);
    assert.match(rows[0].reply.errors[0].message,/CS1061/);
    assert.equal(rows[1].reply.success,true);
    assert.deepEqual(db.compilers(id).map(c=>c.phase),['failed','succeeded']);
    let pid=200;
    runtime.compile=(mask,child,budget)=>api.services.compile(mask,child,{...budget,resources:enough,
      launch:()=>fakeProcess(++pid,good)});
    db.requestMigration(id,'final');
  };
  const ticket=run();
  await flush();
  assert.deepEqual(started,['left','right']);
  left.resolve(bad);await flush();
  assert.equal(db.read(id).state,'finishing');
  assert.equal(db.claim(next,token),false);
  right.resolve(good);await ticket;
  assert.equal(db.read(id).state,'succeeded');
  assert.deepEqual(db.compilers(id).map(c=>c.previousTiming.cliPid),[101,102]);
  assert.deepEqual(db.compilers(id).map(c=>c.timing.cliPid),[201,202]);
  assert.ok(db.compilers(id).every(c=>c.timing.verifiedAt&&c.previousTiming.verifiedAt&&c.pid===null));
  assert.equal(db.claim(next,token),true);
});

test('one CLI deadline never detaches its sibling, starts a test, or silently releases either Editor',async t=>{
  const {db,id,next,left,right,run,started}=harness(t,{kind:'script'});
  const ticket=run();await flush();
  left.reject(Object.assign(new Error('deadline'),{killed:true}));
  await flush();
  assert.deepEqual(db.compilers(id).map(s=>s.phase),['uncertain','compiling']);
  assert.equal(db.read(id).state,'running');
  assert.equal(db.claim(next,token),false);
  right.resolve(good);await ticket;
  assert.deepEqual(started,['left','right']);
  assert.equal(db.read(id).state,'review');
  assert.equal(db.claim(next,token),false);
  const output=JSON.parse(db.result(id).output);
  assert.match(output[0].issue,/timed out/);
  assert.equal(output[1].reply.success,true);
});

test('resource pressure is reported and both known compiler verdicts are still obtained serially',async t=>{
  const {db,id,left,right,run,projects,started}=harness(t,{resources:{...enough,free:1024}});
  const roots=Object.values(projects);
  assert.match(serialReason(roots,{...enough,cpus:1}),/CPU/);
  assert.match(serialReason(roots,{...enough,serial:true}),/SERIAL/);
  assert.match(serialReason([roots[0],path.join(roots[0],'nested')],enough),/Overlapping/);
  const ticket=run();await flush();
  assert.deepEqual(started,['left']);
  const waiting=db.compilers(id)[1];
  assert.equal(waiting.phase,'waiting');
  assert.match(waiting.reason,/left.*4 GiB/);
  left.resolve(bad);await flush();
  assert.deepEqual(started,['left','right']);
  right.resolve(good);await ticket;
  assert.equal(db.read(id).state,'failed');
  assert.deepEqual(db.compilers(id).map(c=>c.phase),['failed','succeeded']);
});

test('one unregistered project selects its own Editor and no sibling',async t=>{
  const {root,db}=fixture(t);
  const {queue,scope}=await bind(root);
  assert.equal(scope,'project');
  assert.deepEqual(queue.services.describe('compile',[]),{kind:'compile',mask:1});
  assert.throws(()=>queue.services.describe('compile',['both']));
  assert.throws(()=>db.create({kind:'compile',token,mask:2,version:null}));
  assert.throws(()=>standalone('relative'));
});

test('memory recovery starts the waiting compiler without waiting for the first process, ignoring transient spikes',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const resources={...enough,free:minimumFree-1};
  const {db,id,left,right,run,started}=harness(t,{resources});
  const ticket=run();await flush();
  assert.equal(db.compilers(id)[1].phase,'waiting');
  for(const bytes of [recoveredFree,recoveredFree,recoveredFree-1,recoveredFree,recoveredFree]){
    resources.free=bytes;t.mock.timers.tick(2000);await flush();
    assert.deepEqual(started,['left']);
  }
  t.mock.timers.tick(2000);await flush();
  assert.deepEqual(started,['left','right']);
  right.resolve(good);await flush();
  assert.deepEqual(db.compilers(id).map(c=>c.phase),['compiling','succeeded']);
  assert.equal(db.read(id).state,'running');
  left.resolve(good);await ticket;
  t.mock.timers.tick(60000);
  assert.deepEqual(started,['left','right']);
  assert.equal(db.read(id).state,'succeeded');
});

test('a resource dip between sampling and actual dispatch preserves serialization',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  let reads=0;
  const resources={...enough,get free(){return [1,recoveredFree,recoveredFree,recoveredFree][reads++]??1;}};
  const {db,id,left,right,run,started}=harness(t,{resources});
  const ticket=run();await flush();
  t.mock.timers.tick(6000);await flush();
  assert.deepEqual(started,['left']);
  assert.match(db.compilers(id)[1].reason,/preflight/);
  left.reject(Object.assign(new Error('lost'),{killed:true}));await ticket;
  assert.deepEqual(started,['left']);
  assert.equal(db.read(id).state,'review');
  right.resolve(good);
});

test('offline launches are counted only briefly, and live compiler demand limits additional workers',async t=>{
  t.mock.timers.enable({apis:['setInterval','Date'],now:10000});
  const resources={...enough,free:minimumFree+128*MiB};
  const {db,id,left,right,run,started}=harness(t,{resources});
  assert.throws(()=>db.admitOffline(0,5,768));
  assert.equal(db.admitOffline(0,4,768,minimumFree+128*MiB).grant,1);
  assert.equal(db.pendingBytes(),768*MiB);
  const ticket=run();await flush();
  assert.deepEqual(started,['left']);
  assert.equal(db.compilers(id)[1].phase,'waiting');
  const during=db.admitOffline(1,3,768,32*1024*MiB);
  assert.equal(during.editorBusy,true);
  assert.equal(during.grant,0);
  t.mock.timers.tick(6000);await flush();
  assert.equal(db.pendingBytes(),0);
  resources.free=recoveredFree;
  t.mock.timers.tick(6000);await flush();
  assert.deepEqual(started,['left','right']);
  left.resolve(good);right.resolve(good);await ticket;
  assert.equal(db.admitOffline(0,4,768,recoveredFree+2*768*MiB).grant,2);
  assert.equal(db.admitOffline(2,2,768,recoveredFree+2*768*MiB).grant,0);
  assert.equal(db.list().length,2);
});

test('short compiles do not wait for a memory sample and manual serialization is never promoted',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const resources={...enough,serial:true,free:100};
  const {left,right,run,started}=harness(t,{resources});
  const ticket=run();await flush();
  resources.free=8*1024**3;
  t.mock.timers.tick(20000);await flush();
  assert.deepEqual(started,['left']);
  left.resolve(good);await flush();
  assert.deepEqual(started,['left','right']);
  right.resolve(good);await ticket;
});

test('loss of the queue worker preserves both compiler PIDs and never hands a live Editor to the next ticket',t=>{
  const {api,db,create}=fixture(t,true);
  const id=create('compile'),next=create('script','other');
  db.register(id,token);db.claim(id,token);db.start(id,token,null);
  db.child(id,101,{side:'left',phase:'compiling'});
  db.child(id,102,{side:'right',phase:'compiling'});
  db.reap(()=>false);
  const row=db.read(id);
  assert.equal(row.state,'review');
  assert.equal(db.hasLiveProcess(row,pid=>pid===102),true);
  assert.equal(db.hasLiveProcess(row,pid=>pid===101),true);
  assert.equal(db.hasLiveProcess(row,()=>false),false);
  assert.equal(db.mine(id).owner,api.owner);
  db.register(next,token);
  assert.equal(db.claim(next,token),false);
});

test('serial fallback stops on an uncertain transport result and preserves the CLI error',async t=>{
  const {db,id,left,run,started}=harness(t,{resources:{...enough,serial:true}});
  const ticket=run();
  left.resolve({...bad,errors:[{code:'CLI_TIMEOUT',message:'Unknown native completion'}]});
  await ticket;
  assert.equal(db.read(id).state,'review');
  assert.deepEqual(started,['left']);
  assert.deepEqual(db.compilers(id).map(c=>c.phase),['uncertain','skipped']);
  assert.match(db.result(id).output,/CLI_TIMEOUT/);
});

test('two writers finish independently, a real refresh seals admission without granting a delayed lease',async t=>{
  const {db,api,runtime,create}=fixture(t);
  const a=await api.beginWrite(db,1,runtime.refreshState),b=create('write','other');
  assert.ok(b);
  db.releaseWrite(a.id);
  const compile=create('compile'),gate=Promise.withResolvers(),sealed=Promise.withResolvers();
  runtime.pause=()=>{sealed.resolve();return gate.promise;};
  const work=api.work(db,compile,token,{kind:'compile',mask:1},runtime);
  await sealed.promise;
  assert.equal(db.blocker(db.read(compile)).id,b);
  assert.equal(create('write','third'),null);
  assert.equal((await api.beginWrite(db,1,assert.fail)).blockedBy,compile);
  assert.equal(db.read(compile).started,null);
  assert.throws(()=>db.releaseWrite(b));
  db.releaseWrite(b,'other');
  gate.resolve();
  await work;
  assert.equal(db.read(compile).state,'succeeded');
  assert.equal(db.writer(1),undefined);
});

for(const [change,expected,pending] of [['source','stale',1],['domain','succeeded',0],
    ['import','stale',0],['compiler','stale',0],['asset','stale',0],['assembly','stale',0]]){
  test('a loaded test seals source writes until restoration and checks '+change,async t=>{
    const {db,api,runtime,create}=fixture(t);
    const testId=create('script'),next=create('compile'),gate=Promise.withResolvers(),started=Promise.withResolvers();
    const snapshot={...state};
    let disk=stamp();
    runtime.revision=()=>disk;
    runtime.refreshState=async()=>[snapshot];
    runtime.execute=async()=>{started.resolve();await gate.promise;return {code:0};};
    const work=api.work(db,testId,token,{kind:'script',test:true,mask:1},runtime);
    await started.promise;
    const writer=await api.beginWrite(db,1,assert.fail);
    assert.equal(writer.state,'blocked');
    assert.equal(writer.blockedBy,testId);
    assert.equal(create('write','other'),null);
    assert.equal(db.sharedMask(),0);
    assert.ok(db.register(next,token));
    assert.ok(!db.claim(next,token));
    if(change==='source')disk=stamp('a','c');
    if(change==='asset')disk=stamp('d');
    if(change==='import')snapshot.imports++;
    if(change==='domain')snapshot.domains++;
    if(change==='compiler')snapshot.compilations++;
    if(change==='assembly')runtime.assemblies=()=>stamp('d');
    assert.equal(db.read(testId).state,'running');
    gate.resolve();
    await work;
    assert.equal(db.read(testId).state,expected);
    assert.equal(db.window(testId).pending,pending);
    assert.ok(db.claim(next,token));
  });
}

test('an unmarked project runs a test exclusively without claiming manual refresh',async t=>{
  const {db,api,runtime,create}=fixture(t);
  const id=create('script');
  runtime.manualRequested=()=>false;
  runtime.refreshState=assert.fail;
  runtime.execute=async()=>{assert.equal(create('write','other'),null);return {code:0};};
  await api.work(db,id,token,{kind:'script',test:true,mask:1},runtime);
  assert.equal(db.read(id).state,'succeeded');
  assert.equal(db.window(id).loaded,null);
});

function pairedTail(t){
  const ctx=fixture(t,true),{db,api,runtime,projects,create}=ctx;
  const id=create('script');
  const previous=process.env.UNITY_QUEUE_TEST_INPUTS;
  t.after(()=>{
    if(previous===undefined)delete process.env.UNITY_QUEUE_TEST_INPUTS;
    else process.env.UNITY_QUEUE_TEST_INPUTS=previous;
  });
  const guard=JSON.stringify({roots:Object.values(projects),mask:3});
  process.env.UNITY_QUEUE_TEST_INPUTS=guard;
  const spec={kind:'script',mask:3,test:true,build:1,allowHost:true,release:'right'};
  const editors=[{...ready,side:'left',dirty:false,scene:'main'},
    {...ready,side:'right',dirty:false,scene:'host',pid:5,playing:true,idleHost:true}];
  const versions=['left-v1','right-v1'];
  const selected=mask=>editors.filter((_,i)=>mask&(1<<i));
  runtime.inspectEditors=async mask=>selected(mask).map(s=>({...s}));
  runtime.refreshState=async mask=>selected(mask).map(({side})=>({...state,side}));
  runtime.assemblies=mask=>'assemblies-'+mask;
  runtime.revision=({mask})=>versions.filter((_,i)=>mask&(1<<i)).join(',');
  const release=()=>api.releaseEditor('right',db,id,token,runtime);
  const run=()=>api.work(db,id,token,spec,runtime);
  return {...ctx,id,guard,release,run,versions,editors};
}

for(const tail of ['complete','changed','unknown'])test('only a restored side returns during the same test, retained side '+tail,async t=>{
  const {db,id,runtime,api,projects,guard,release,run,versions}=pairedTail(t);
  const other=db.create({kind:'compile',who:'other',mask:2,version:null,token});
  db.register(other,token);
  runtime.execute=async(_spec,_id,_proof,child)=>{
    await assert.rejects(release(),/original script/);
    child(process.pid);
    db.native(id,token,true);
    await assert.rejects(release(),/no native job/);
    assert.equal(db.read(id).requested,'native');
    db.native(id,token,false);
    const gate=Promise.withResolvers(),refresh=runtime.refreshState;
    runtime.refreshState=async mask=>{await gate.promise;return refresh(mask);};
    const handoff=release();
    assert.equal(db.read(id).requested,'releasing');
    assert.throws(()=>db.native(id,token,true),/unresolved/);
    assert.equal(db.claim(other,token),false);
    gate.resolve();
    assert.deepEqual(await handoff,{released:'right',editors:'left'});
    assert.equal(db.read(id).mask,1);
    assert.equal(db.read(id).version,'left-v1');
    assert.equal(db.testReport(id).releasedEditor,'right');
    assert.equal(db.owns(id,token,2),false);
    assert.ok(db.owns(id,token,1));
    await assert.rejects(release(),/no remaining release/);
    const kept=process.env.UNITY_QUEUE_TEST_INPUTS;
    assert.deepEqual(JSON.parse(kept).roots,[projects.left]);
    process.env.UNITY_QUEUE_TEST_INPUTS=guard;
    assert.throws(()=>db.native(id,token,true),/unresolved/);
    process.env.UNITY_QUEUE_TEST_INPUTS=kept;
    assert.ok(db.claim(other,token));
    assert.ok(db.start(other,token,null));
    versions[1]='right-v2';
    assert.ok(db.complete(other,'succeeded',{code:0}));
    assert.equal(db.read(id).state,'running');
    assert.equal(db.writeBlocker(1).id,id);
    assert.equal(db.writeBlocker(2),undefined);
    await api.nativeJob(async()=>true,db,id,token);
    if(tail==='changed')versions[0]='left-v2';
    if(tail==='unknown')db.native(id,token,true);
    return {code:0};
  };
  await run();
  assert.equal(db.read(id).state,{complete:'succeeded',changed:'stale',unknown:'review'}[tail],db.read(id).reason);
  assert.equal(db.read(id).mask,1);
  assert.equal(db.testReport(id).scriptExitCode,0);
});

for(const problem of ['busy','stopped','dirty','pid','source','reload'])test('release denied before handoff for '+problem,async t=>{
  const {db,id,runtime,release,run,versions,editors}=pairedTail(t);
  runtime.execute=async(_spec,_id,_proof,child)=>{
    child(process.pid);
    const prior={...editors[1]},refresh=runtime.refreshState;
    if(problem==='busy')editors[1].idleHost=false;
    if(problem==='stopped')editors[1].playing=false;
    if(problem==='dirty')editors[1].dirty=true;
    if(problem==='pid')editors[1].pid++;
    if(problem==='source')versions[0]='transient';
    if(problem==='reload')runtime.refreshState=async mask=>(await refresh(mask)).map(s=>({...s,compilations:17}));
    await assert.rejects(release(),/release|listener|changed/);
    assert.equal(db.read(id).requested,null);
    assert.equal(db.writeBlocker(2).id,id);
    assert.equal(db.read(id).mask,3);
    Object.assign(editors[1],prior);versions[0]='left-v1';runtime.refreshState=refresh;
    return {code:1};
  };
  await run();
  assert.equal(db.read(id).state,['source','reload'].includes(problem)?'stale':'failed',db.read(id).reason);
});

function editorLog(t,name,initial){
  let content=Buffer.from(initial),inode=1n;
  t.mock.method(fs,'lstatSync',()=>({isSymbolicLink:()=>false,isFile:()=>true}));
  t.mock.method(fs,'openSync',file=>{
    if(path.basename(file)!==name)throw Error('Unavailable');
    return 42;
  });
  t.mock.method(fs,'closeSync',()=>{});
  t.mock.method(fs,'fstatSync',(_fd,opts)=>({isFile:()=>true,ino:inode,dev:1n,birthtimeNs:1n,
    size:opts?.bigint?BigInt(content.length):content.length}));
  t.mock.method(fs,'readSync',(_fd,buf,offset,n,at)=>content.copy(buf,offset,at,at+n));
  return {
    append(text){content=Buffer.concat([content,Buffer.from(text)]);},
    rotate(){inode++;},
    truncate(){content=Buffer.from('new log\n');}
  };
}

for(const sample of ['four','clean','rotate','truncate','absent'])test('script exit and fresh Editor log evidence remain distinct: '+sample,async t=>{
  const {db,api,runtime,create}=fixture(t);
  const id=create('script');
  const log=editorLog(t,'Editor.log','[ForcedWait] before this ticket\n');
  runtime.execute=async()=>{
    const lines=sample==='four'?'x'.repeat(65530)+'\n'+'[ForcedWait] wait\r\n'.repeat(4):'stack text [ForcedWait] ignored\n';
    if(sample!=='absent')log.append(lines);
    if(sample==='rotate')log.rotate();
    if(sample==='truncate')log.truncate();
    return {code:0,output:'all script callbacks returned'};
  };
  await api.work(db,id,token,{kind:'script',mask:1,test:true,watch:{project:'[ForcedWait]'}},runtime);
  const report=db.testReport(id);
  assert.equal(report.scriptExitCode,0);
  assert.equal(db.read(id).state,sample==='clean'?'succeeded':'failed',db.read(id).reason);
  assert.equal(report.evidence[0].state,sample==='clean'?'clear':sample==='four'?'observed':'incomplete');
  if(sample==='four')assert.equal(report.evidence[0].matches,4);
});

test('the final restoration still seals its own Editor but not a writer on the other side',async t=>{
  const {db,api,runtime}=fixture(t,true);
  const id=db.create({kind:'script',token,mask:1,version:null});
  let restoring=false;
  const started=Promise.withResolvers(),end=Promise.withResolvers();
  runtime.inspectEditors=async()=>[{...ready,side:'left',stable:!restoring}];
  runtime.refreshState=async()=>[{...state,side:'left'}];
  runtime.execute=async()=>{restoring=true;return {code:0};};
  runtime.pause=async()=>{started.resolve();await end.promise;restoring=false;};
  const testRun=api.work(db,id,token,{kind:'script',test:true,mask:1},runtime);
  await started.promise;
  assert.equal((await api.beginWrite(db,1,assert.fail)).blockedBy,id);
  assert.equal((await api.beginWrite(db,3,assert.fail)).blockedBy,id);
  const right=await api.beginWrite(db,2,async mask=>assert.equal(mask,2));
  assert.equal(right.state,'held');
  db.releaseWrite(right.id);
  assert.equal(db.read(id).state,'running');
  end.resolve();await testRun;
  assert.equal(db.read(id).state,'succeeded');
  const next=await api.beginWrite(db,1,runtime.refreshState);
  assert.equal(next.state,'held');
  db.releaseWrite(next.id);
});

test('Play re-entry refuses a different version before native dispatch, cleanup remains possible',async t=>{
  const {db,api,root,create,runtime}=fixture(t);
  const id=create('script');
  const prior=process.env.UNITY_QUEUE_TEST_INPUTS;
  t.after(()=>{
    if(prior===undefined)delete process.env.UNITY_QUEUE_TEST_INPUTS;
    else process.env.UNITY_QUEUE_TEST_INPUTS=prior;
  });
  let calls=0;
  const cli=createUnityCliClient({commandMode:'oneshot',projectPath:root,executablePath:'offline',
    spawnProcess:()=>{calls++;throw Error('Unexpected dispatch.');}});
  t.after(()=>cli.close());
  runtime.execute=async(_spec,_id,_proof,_child,{guard})=>{
    process.env.UNITY_QUEUE_TEST_INPUTS=JSON.stringify({...guard,roots:[]});
    await assert.rejects(api.nativeJob(()=>cli.automation('vm_auto_editor_play_mode',{action:'play'}),db,id,token),
      {code:'stale_test_inputs'});
    assert.equal(calls,0);
    assert.equal(db.read(id).requested,null);
    checkPlayRequest({arguments_json:'{"action":"stop"}'},'invalid baseline');
    for(const arguments_json of ['{}','{"action":" PLAY "}'])
      assert.throws(()=>checkPlayRequest({arguments_json},process.env.UNITY_QUEUE_TEST_INPUTS),/inputs changed/);
    // A script swallowing the local failure cannot validate the whole run.
    return {code:0};
  };
  await api.work(db,id,token,{kind:'script',mask:1,test:true},runtime);
  assert.equal(db.read(id).state,'stale',db.read(id).reason);
  assert.match(db.read(id).reason,/pre-Play/);
});

test('same-size DLL replacement changes the assembly fingerprint even with unchanged file stamps',t=>{
  const root=path.resolve('assembly-fixture');
  let bytes=Buffer.from('old');
  t.mock.method(fs,'lstatSync',()=>({isSymbolicLink:()=>false,isFile:()=>true,size:3}));
  t.mock.method(fs,'readdirSync',()=>['Example.dll','Example.pdb']);
  t.mock.method(fs,'openSync',()=>33);
  t.mock.method(fs,'readSync',(_fd,target)=>bytes.copy(target));
  t.mock.method(fs,'fstatSync',()=>({size:3}));
  t.mock.method(fs,'closeSync',()=>{});
  const prior=assemblyRevision([root]);
  bytes=Buffer.from('new');
  assert.notEqual(prior,assemblyRevision([root]));
});

test('test source checks include bytes even if a rewrite preserves size and modification time',t=>{
  const roots=[path.resolve('only-source-fixture')];
  let bytes=Buffer.from('old');
  t.mock.method(fs,'lstatSync',()=>({isSymbolicLink:()=>false,isFile:()=>true,size:3n,mtimeNs:12n}));
  t.mock.method(fs,'opendirSync',dir=>{
    let file=path.basename(dir)==='Assets';
    return {closeSync(){},readSync(){
      if(!file)return null;
      file=false;
      return {name:'A.cs',isSymbolicLink:()=>false,isDirectory:()=>false};
    }};
  });
  t.mock.method(fs,'openSync',()=>33);
  t.mock.method(fs,'readSync',(_fd,target)=>bytes.copy(target));
  t.mock.method(fs,'fstatSync',()=>({size:3}));
  t.mock.method(fs,'closeSync',()=>{});
  const prior=inputRevision(roots,{test:true});
  bytes=Buffer.from('new');
  assert.notEqual(prior,inputRevision(roots,{test:true}));
});

function patchFixture(t){
  const ctx=fixture(t,true),{projects}=ctx;
  const original='\uFEFF// 测试\r\nclass A {}\r\n';
  const files=new Map(Object.values(projects).map(root=>[path.join(root,'Assets','A.cs'),original]));
  const staged=new Map();
  const stat=fs.lstatSync,real=fs.realpathSync.native;
  t.mock.method(fs,'lstatSync',(file,...args)=>files.has(file)?
    {isSymbolicLink:()=>false,isFile:()=>true,nlink:1,mode:420,size:Buffer.byteLength(files.get(file))}:stat(file,...args));
  t.mock.method(fs.realpathSync,'native',file=>files.has(file)?file:real(file));
  t.mock.method(fs,'readFileSync',file=>Buffer.from(files.get(file)));
  t.mock.method(fs,'writeFileSync',(file,text,options)=>{
    assert.equal(options.flag,'wx');assert.match(file,/\.editor-queue-.*~$/);staged.set(file,text);
  });
  t.mock.method(fs,'renameSync',(stage,file)=>{
    assert.ok(files.has(file));files.set(file,staged.get(stage));staged.delete(stage);
  });
  const edits=['left','right'].map(side=>({side,path:'Assets/A.cs',find:'class A {}\n',replace:'class B {}\n'}));
  const plan=(input=edits,mask=3)=>preparePatch(projects,{left:1,right:2},mask,Buffer.from(JSON.stringify(input)));
  return {...ctx,files,staged,original,edits,plan};
}

for(const conflict of [false,true])test('deferred paired patch waits for final Play cleanup, target conflict = '+conflict,async t=>{
  const {api,db,edits,plan,files,staged,original,runtime,create}=patchFixture(t);
  const current=create('script'),entered=Promise.withResolvers(),release=Promise.withResolvers();
  runtime.execute=async()=>{entered.resolve();await release.promise;return {code:0};};
  const execution=api.work(db,current,token,{kind:'script',test:true,mask:1|2},runtime);
  await entered.promise;
  assert.equal(create('write','other'),null);
  const bytes=await readPatch([Buffer.from(JSON.stringify(edits))]);
  const id=db.create({kind:'patch',mask:3,token,version:plan().version});
  const wait=Promise.withResolvers(),resume=Promise.withResolvers();
  runtime.pause=async()=>{wait.resolve();await resume.promise;};
  const patch=api.work(db,id,token,{...api.services.describe('patch',['both']),bytes},runtime);
  await wait.promise;
  assert.equal(db.blocker(db.read(id)).id,current);
  assert.deepEqual([...files.values()],[original,original]);
  release.resolve();await execution;
  assert.equal(db.read(current).state,'succeeded');
  if(conflict)files.set([...files.keys()][1],original+'// concurrent edit');
  resume.resolve();await patch;
  assert.equal(db.read(id).state,conflict?'stale':'succeeded',db.read(id).reason);
  assert.equal(staged.size,0);
  const changed=original.replace('class A','class B');
  assert.deepEqual([...files.values()],conflict?[original,original+'// concurrent edit']:[changed,changed]);
});

test('patch refuses out-of-scope edits, ambiguous context, links and oversized input',async t=>{
  const {plan,edits}=patchFixture(t);
  for(const invalid of [{path:'Assets/../A.cs'},{path:'Assets/A.prefab'},{path:'Assets/A.cs:bad.cs'},
    {side:'both'},{find:' '},{find:''},{replace:'\0'}])
    assert.throws(()=>plan([{...edits[0],...invalid}],1));
  assert.throws(()=>plan(edits,1));
  await assert.rejects(readPatch([Buffer.alloc(1024*1024+1)]),/1 MiB/);
  t.mock.method(fs,'lstatSync',()=>({isSymbolicLink:()=>true}));
  assert.throws(()=>plan(),/Linked/);
});

test('interrupted publication holds both Editors for review, never reporting full patch success',async t=>{
  const {api,db,edits,plan,files,original,runtime,create}=patchFixture(t);
  const id=db.create({kind:'patch',mask:3,token,version:plan().version});
  const next=create('compile','other');
  const rename=fs.renameSync;
  let written=0;
  t.mock.method(fs,'renameSync',(from,to)=>{
    if(written++)throw Error('Simulated sharing violation.');
    rename(from,to);
  });
  await api.work(db,id,token,{kind:'patch',mask:3,bytes:Buffer.from(JSON.stringify(edits))},runtime);
  assert.equal(db.read(id).state,'review');
  assert.match(db.read(id).reason,/sharing violation/);
  assert.deepEqual([...files.values()],[original.replace('class A','class B'),original]);
  assert.ok(db.register(next,token));
  assert.equal(db.claim(next,token),false);
  for(const mask of [1,2])assert.equal(db.writeBlocker(mask).id,id);
});

test('an edit waits only by request, then requires a fresh claim from the same conversation',async t=>{
  const {db,api,runtime,create}=fixture(t);
  const a=create('compile','other');
  db.register(a,token);db.claim(a,token);db.start(a,token,null);
  const quick=create('edit');
  await api.work(db,quick,token,{kind:'edit',mask:1},runtime);
  assert.equal(db.read(quick).state,'failed');
  assert.equal(db.read(quick).started,null);
  const id=create('edit'),events=[];
  runtime.pause=async()=>{
    const row=db.read(id);
    events.push(row.state);
    if(row.state==='queued')db.complete(a,'succeeded',{code:0});
    else if(row.state==='ready'){
      assert.equal(row.started,null);
      assert.equal(create('write','third'),null);
      assert.throws(()=>db.take(id,'third'));
      db.take(id);
      assert.throws(()=>db.take(id));
    }else db.finishEdit(id,false);
  };
  await api.work(db,id,token,api.services.describe('edit',['project','--wait']),runtime);
  assert.deepEqual(events,['queued','ready','held']);
  assert.equal(db.read(id).state,'succeeded');
});

test('an unclaimed offer expires without ever dispatching a write',async t=>{
  const {db,api,runtime,create}=fixture(t);
  const id=create('migration');
  const now=Date.now();
  runtime.pause=async()=>{
    assert.equal(db.read(id).state,'ready');
    t.mock.method(Date,'now',()=>now+61000);
    assert.throws(()=>db.take(id));
  };
  await api.work(db,id,token,api.services.describe('migration',['project','--wait']),runtime);
  assert.equal(db.read(id).state,'cancelled');
  assert.equal(db.read(id).started,null);
  assert.ok(create('write'));
});

test('only a verified late write can be retired, and an overdue writer enters review',t=>{
  const {db,create}=fixture(t);
  const when=Math.floor(Date.now()/1000),id=create('write','other');
  assert.throws(()=>db.recoverLateWrite(id,'me',when-20));
  assert.throws(()=>db.recoverLateWrite(id,'other',when));
  db.recoverLateWrite(id,'other',when-20);
  assert.equal(db.read(id).state,'cancelled');
  assert.throws(()=>db.recoverLateWrite(id,'other',when-20));
  const active=create('write');
  t.mock.method(Date,'now',()=>1000*(when+1900));
  db.reap();
  assert.equal(db.read(active).state,'review');
  assert.equal(db.writer(1).id,active);
  assert.throws(()=>db.releaseWrite(active));
});

test('pre-dispatch validation releases a native reservation, invalid polling keeps it protected',async t=>{
  const {db,api,root,create}=fixture(t);
  const id=create('script');
  db.register(id,token);db.claim(id,token);db.start(id,token,null);
  const cli=createUnityCliClient({executablePath:'unity',projectPath:root,commandMode:'oneshot',spawnProcess:assert.fail});
  try{
    const invalid={timeoutMs:90000};
    await assert.rejects(api.nativeJob(()=>cli.automation('check',{},invalid),db,id,token),{code:'invalid_deadline'});
    assert.equal(db.read(id).requested,null);
    await assert.rejects(api.nativeJob(()=>cli.poll({command:'existing',arguments:{}},invalid),db,id,token),{code:'invalid_deadline'});
    assert.equal(db.read(id).requested,'native');
  }finally{cli.close();}
});

test('migration keeps checkpoint errors and failed final builds off other tickets, without preventing source work',async t=>{
  const {db,api,runtime,create}=fixture(t);
  const id=create('migration'),other=create('compile','other');
  db.register(other,token);
  let phase=0,writer;
  const results=[];
  runtime.pause=async()=>{
    assert.equal(db.claim(other,token),false);
    const row=db.read(id);
    if(row.state==='finishing'){
      assert.equal(db.writer(1).id,writer);
      assert.equal(create('write','third'),null);
      db.releaseWrite(writer,'second');
      return;
    }
    assert.equal(row.state,'held');
    assert.throws(()=>db.finishEdit(id,false));
    assert.throws(()=>db.requestMigration(id,'final','other'));
    if(phase===0)writer=create('write','second');
    else results.push(db.result(id).output);
    db.requestMigration(id,phase?'final':'checkpoint');
  };
  runtime.compile=async()=>{
    assert.equal(db.claim(other,token),false);
    assert.equal(db.sharedMask(),0);
    assert.equal(create('write','third'),null);
    phase++;
    return {code:phase<3?1:0,output:'pass '+phase};
  };
  await api.work(db,id,token,{kind:'migration',mask:1},runtime);
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.deepEqual(results,['pass 1','pass 2']);
  assert.equal(db.result(id).output,'pass 3');
  assert.ok(db.claim(other,token));
});

test('large diagnostic lists retain valid JSON and evidence from both compilers',t=>{
  const {api}=fixture(t);
  const data={summary:{errors:1,warnings:1024},errors:['CS0123'],warnings:Array(1024).fill('w'.repeat(400))};
  const output=api.services.compilationOutput(['a','b'].map(side=>({side,reply:{command:'recompile',success:false,data}})));
  assert.ok(output.length<=65536);
  const list=JSON.parse(output);
  assert.equal(list.length,2);
  for(const item of list){
    assert.ok(item.truncated);
    assert.equal(item.reply.data.summary.errors,1);
    assert.match(item.reply.data.errors[0],/CS0123/);
  }
  const failed={command:'recompile',success:false,data:null,errors:[{code:'COMMAND_FAILED',message:'CS0117 '+'\"\\'.repeat(40000)}]};
  assert.equal(api.services.compilationPassed(failed),false);
  const both=api.services.compilationOutput([{side:'first',reply:{success:true,command:'recompile',data}},
    {side:'second',reply:failed}]);
  assert.ok(both.length<=65536);
  const [,last]=JSON.parse(both);
  assert.equal(last.reply.data,null);
  assert.match(last.reply.errors[0].message,/CS0117/);
});

test('only a confirmed reload with a clean completed status can clear an old native failure flag',t=>{
  const {api}=fixture(t);
  const {compilationPassed}=api.services;
  const data={summary:{errors:0,warnings:162},compiling:false,failed:false,errors:[],compilationFailed:true};
  const reply={success:true,command:'recompile',data};
  const check={before:3,after:4,status:'completed',failed:false,errors:[],compilationFailed:false};
  assert.equal(compilationPassed(reply),false);
  assert.equal(compilationPassed(reply,check),true);
  for(const invalid of [{after:3},{failed:true},{errors:['CS0117']},{compilationFailed:true},{status:'idle'},{status:'up_to_date'}])
    assert.equal(compilationPassed(reply,{...check,...invalid}),false);
  assert.equal(compilationPassed({...reply,data:{...data,errors:['CS1061']}},check),false);
  assert.equal(compilationPassed({...reply,success:false,data:null},check),false);
});
