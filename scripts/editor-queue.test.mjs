import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setImmediate as flush} from 'node:timers/promises';
import {standalone,bind,createEditorQueue} from './editor-queue.mjs';
import {serialReason} from './queue/runtime.mjs';
import {createUnityCliClient} from './unity-cli-client.mjs';

const token='test',ready={side:'project',stable:true,playing:false,paused:false,pid:4};
const stamp=(meta='a',source='b')=>meta.repeat(64)+'.'+source.repeat(64);
const state={side:'project',manual:true,imports:3,compilations:2,domains:1};
function fixture(t,paired=false){
  const root=path.resolve('single-project-fixture');
  const projects={left:root,right:path.resolve('second-project-fixture')};
  const dirs=Object.values(projects);
  const real=fs.realpathSync.native,stat=fs.lstatSync;
  t.mock.method(fs.realpathSync,'native',(file,...args)=>dirs.includes(file)?file:real(file,...args));
  t.mock.method(fs,'lstatSync',(file,...args)=>dirs.includes(path.dirname(file))?
    {isDirectory:()=>['Assets','Packages','ProjectSettings'].includes(path.basename(file)),isSymbolicLink:()=>false}:stat(file,...args));
  const api=paired?createEditorQueue({projects}):standalone(root);
  const db=new api.Queue(':memory:');
  t.after(()=>db.close());
  const create=(kind,who=api.owner)=>db.create({kind,who,token,mask:paired?3:1,version:null});
  const runtime={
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
  runtime.compile=(mask,child)=>api.services.compile(mask,child,{launch,resources});
  runtime.execute=async(spec,id,token,child)=>{
    assert.equal(spec.kind,'compile');
    return runtime.compile(spec.mask,child);
  };
  const run=()=>api.work(db,id,token,{kind,mask:3,test:kind==='script'},runtime);
  return {db,id,next,runtime,started,left,right,run,projects};
}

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
    assert.equal(db.hasLiveProcess(db.read(id),pid=>pid===records[1].pid),true);
  }finally{tasks[0]?.child.stdin.end('go');}
  const result=await running;
  assert.equal(result.code,0);
  assert.deepEqual(JSON.parse(result.output).map(r=>r.side),['left','right']);
  assert.ok(db.compilers(id).every(c=>c.finishedAt>=c.startedAt));
});

test('a failed paired checkpoint collects both diagnostics, keeps its ticket and then accepts a clean final pass',async t=>{
  const {db,id,next,run,left,right,runtime,started}=harness(t,{kind:'migration'});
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
    runtime.compile=async()=>({code:0,output:'fixed'});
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

for(const [change,expected,pending] of [['source','succeeded',1],['domain','succeeded',0],
    ['import','stale',0],['compiler','stale',0],['asset','stale',0]]){
  test('an already loaded test keeps the Editor while a writer proceeds: '+change,async t=>{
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
    assert.equal(writer.state,'held');
    assert.ok(db.register(next,token));
    assert.ok(!db.claim(next,token));
    if(change==='source')disk=stamp('a','c');
    if(change==='asset')disk=stamp('d');
    if(change==='import')snapshot.imports++;
    if(change==='domain')snapshot.domains++;
    if(change==='compiler')snapshot.compilations++;
    db.releaseWrite(writer.id);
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
