// Real queue and managed CLI client, in-memory storage, no live Editor.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import path from 'node:path';
import {createEditorQueue} from './editor-queue.mjs';
import {nativeFailure} from './queue/native-review.mjs';
import {casePolls,saveCasePolls} from './queue/case-polls.mjs';
import {createUnityCliClient,UnityCliError,nativeJobFailed} from './unity-cli-client.mjs';

const token='test-proof',projectPath=path.resolve('test-project');
const identity={jobId:'original-job',jobType:'test-work'};
const polling={command:'vm_job_status',arguments:{job_id:identity.jobId,job_type:identity.jobType,
  job_access_token:'private-value',agent_id:'cli'}};
const receipt={ok:true,result:{...identity,jobAccessToken:'private-value'},polling};
function fixture(t,{armed=true,kind='script'}={}){
  t.mock.method(fs.realpathSync,'native',p=>p);
  t.mock.method(fs,'lstatSync',()=>({isDirectory:()=>true}));
  const api=createEditorQueue({projects:{left:projectPath}}),db=new api.Queue(':memory:');
  const id=db.create({kind,mask:1,token,version:null});
  assert.ok(db.register(id,token)&&db.claim(id,token)&&db.seal(id,token)&&db.start(id,token,'revision'));
  if(armed)db.armTest(id,token,null,{binding:api.Queue.projectBinding,casePlan:{entry:'Tools/Test.mjs',keys:['A','B'],cases:{A:[],B:[]}}});
  const client=createUnityCliClient({projectPath,executablePath:'test',commandMode:'oneshot',spawnProcess:assert.fail});
  t.after(()=>{client.close();db.close();});
  const view=()=>api.info(db,db.read(id));
  const run=action=>api.nativeJob(action,db,id,token);
  const report=(key,ok)=>api.reportCase(key,ok,{},db,id,token);
  const output=[],commands=[],reads=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  const backend={poll:()=>({status:'running'}),cancel:()=>receipt};
  t.mock.method(client,'command',async(name,args,options)=>{
    assert.equal(db.db.isTransaction,false);
    if(name==='vm_job_status'){
      assert.deepEqual(args,polling.arguments);
      reads.push(options?.timeoutMs);
      return {...identity,...await backend.poll()};
    }
    assert.equal(name,'vm_automation_call');
    commands.push(args.command);
    if(args.command==='vm_auto_jobs_cancel'){
      assert.deepEqual(JSON.parse(args.arguments_json),{...identity,jobAccessToken:'private-value',expectedProjectPath:projectPath});
      return backend.cancel();
    }
    return structuredClone(receipt);
  });
  const start=async(command='vm_pt_verify',runAsJob=true)=>
    (await client.automation(command,{runAsJob})).polling;
  return {db,id,api,client,start,run,view,report,output,commands,reads,backend};
}

// Exercise the real one-shot decoder. Stubbing client.command here would
// hide the distinction between a process failure and a failed Player job.
function playerTransport(t,snapshots){
  const calls=[];
  const client=createUnityCliClient({projectPath,executablePath:'test',commandMode:'oneshot',
    spawnProcess:(_exe,argv,opts)=>{
      assert.equal(opts.cwd,projectPath);
      calls.push(argv[argv.indexOf('--project-path')+2]);
      const child=new EventEmitter();
      child.stdout=new PassThrough();
      child.stderr=new PassThrough();
      const next=snapshots.shift();
      assert.ok(next,'unexpected extra dispatch');
      queueMicrotask(()=>{
        const {result,code=0}=typeof next==='function'?next():next;
        child.stdout.end(JSON.stringify(result));
        child.stderr.end();
        child.emit('close',code);
      });
      return child;
    }});
  t.after(()=>client.close());
  return {client,calls};
}
const buildIdentity={jobType:'player-build',jobId:'build-one'};
const started={result:{ok:true,result:{...buildIdentity,status:'queued'},
  polling:{...polling,arguments:{...polling.arguments,job_type:'player-build',job_id:'build-one'}}}};
const failed={...buildIdentity,success:false,status:'failed',error:'Player error CS1503',result:{success:false}};

for(const [name,change,exit=0,code='cli_command_failed'] of [
  ['compiler failure',{},0,'native_job_terminal'],['canceled',{status:'canceled'},0,'native_job_terminal'],
  ['nonzero exit',{},1],['different job',{jobId:'elsewhere'}],['different type',{jobType:'other'}],
  ['different token',{jobAccessToken:'other'}],['unidentified',{jobId:undefined}],['transport',{errors:[{code:'COMMAND_FAILED',message:'lost'}]}],
  ['envelope',{data:null}],['inconsistent',{status:'succeeded'}],['not finished',{status:'running'}],
  ['unconfirmed cleanup',{cleanupStatus:'failed'},0,'native_cleanup_unconfirmed']
])test('one-shot Player job: '+name,async t=>{
  const {run,view}=fixture(t,{armed:false,kind:'automation'});
  const {client,calls}=playerTransport(t,[started,{code:exit,result:{...failed,...change}}]);
  await assert.rejects(run(async settled=>{
    const receipt=await client.automation('vm_auto_build_start');
    return settled.waitForJob(client,receipt.polling,{timeoutMs:7200000,intervalMs:1});
  }),error=>{
    assert.equal(error.code,code);
    if(code==='native_job_terminal')assert.match(error.message,/confirmed .*CS1503/);
    assert.doesNotMatch(error.message,/private-value/);
    return true;
  });
  assert.equal(view().nativePending,code!=='native_job_terminal');
  assert.deepEqual(calls,['vm_automation_call','vm_job_status']);
});

test('a subtarget reload permits only another original Player read within the same bound',async t=>{
  const {run,view}=fixture(t,{armed:false,kind:'automation'});
  const busy=['STATUS_NOT_READY','STATUS_PIPELINE_LOAD_PENDING','STATUS_ALL_UNREACHABLE'].map(code=>
    ({code:1,result:{success:false,errors:[{code,message:'main thread busy'}]}}));
  const {client,calls}=playerTransport(t,[started,...busy,{result:failed}]);
  await assert.rejects(run(async settled=>settled.waitForJob(client,
    (await client.automation('vm_auto_build_start')).polling,{timeoutMs:5000,intervalMs:1})),
    {code:'native_job_terminal',message:/CS1503/});
  assert.equal(view().nativePending,false);
  assert.deepEqual(calls,['vm_automation_call',...Array(4).fill('vm_job_status')]);
});

function pinEditor(t,f){
  const original=475464,live=new Set([process.pid,original,78]);
  t.mock.method(process,'kill',(pid,signal)=>{
    assert.equal(signal,0);
    if(live.has(pid))return true;
    throw Object.assign(Error('missing'),{code:'ESRCH'});
  });
  f.db.pinNativeEditors(f.id,token,[{side:'left',pid:original,stable:true}]);
  return {live,original};
}

test('a replacement Editor cannot inherit a submission meant for a departed process',async t=>{
  const f=fixture(t),{live,original}=pinEditor(t,f);
  live.delete(original);
  await assert.rejects(f.run(()=>f.start()),{code:'outside_test_scope',message:/No dispatch/});
  assert.deepEqual(f.commands,[]);
  assert.equal(f.view().nativePending,false);
});

for(const scenario of ['before poll','during poll','deadline','unknown liveness','busy','cleanup','cancellation'])
test('a pinned job distinguishes Editor exit from Pipeline loss: '+scenario,async t=>{
  const f=fixture(t),{live,original}=pinEditor(t,f);
  let attempts=0;
  f.backend.poll=()=>{
    attempts++;
    if(scenario==='busy'&&attempts===1)throw new UnityCliError('cli_deadline','slow status');
    if(scenario==='busy'||scenario==='unknown liveness')return {status:'succeeded'};
    live.delete(original);
    if(scenario==='deadline')throw new UnityCliError('cli_deadline','timeout');
    if(scenario==='cleanup')return {status:'succeeded',cleanupStatus:'running'};
    return {status:'running'};
  };
  if(scenario==='unknown liveness'){
    process.kill.mock.mockImplementation((pid,signal)=>{
      assert.equal(signal,0);
      if(pid===original)throw Object.assign(Error('denied'),{code:'EPERM'});
      assert.equal(pid,process.pid);
      return live.has(pid);
    });
  }
  const job=f.run(async settled=>{
    const p=await f.start();
    if(scenario==='before poll')live.delete(original);
    return settled.waitForJob(f.client,p,{timeoutMs:7200000,intervalMs:1,retry:()=>true,
      ...(scenario==='cancellation'?{cancelAfterMs:1}:{})});
  });
  if(['unknown liveness','busy'].includes(scenario)){
    assert.equal((await job).status,'succeeded');
    assert.equal(f.view().nativePending,false);
  }else{
    await assert.rejects(job,{code:'native_editor_exited'});
    assert.equal(attempts,scenario==='before poll'?0:1);
    assert.equal(f.view().nativeOperation.status,'editor-exited');
    assert.equal(f.view().nativeOperation.cancel,undefined);
    assert.equal(f.view().nativePending,true);
  }
  assert.deepEqual(f.commands,['vm_pt_verify']);
});

for(const scenario of ['interrupted','succeeded','failed','canceled','worker','child','foreign','unknown','cleanup pending',
  'lost contract','retirement','wrong token','wrong id','wrong result','wrong command','no proof','different binding',
  'outside Logs','link','new Play','dirty','same PID','new PID gone','another owner','operation changed','late PID reuse'])
test('Player exit requires the original receipt and a new stable Editor: '+scenario,async t=>{
  const f=fixture(t,{armed:false,kind:'automation'}),{db,id,api,run,view}=f;
  const {live,original}=pinEditor(t,f);
  db.sql("INSERT INTO player_admissions(id,admitted,decision) VALUES(?,1,'{}')").run(id);
  const receipt=structuredClone(started.result);
  const cleanup=['lost contract','retirement'].includes(scenario)?{
    asyncCleanupContract:'async-cleanup-receipt-v1',cleanupToken:'secret',resourceOwnerLifetime:'job'}:{};
  const {client,calls}=playerTransport(t,[started,()=>{
    live.delete(original);
    return {result:{...buildIdentity,...cleanup,status:'running'}};
  }]);
  await assert.rejects(run(async settled=>settled.waitForJob(client,
    (await client.automation('vm_auto_build_start')).polling,{timeoutMs:7200000,intervalMs:1,retry:()=>true})),
    {code:'native_editor_exited'});
  assert.deepEqual(calls,['vm_automation_call','vm_job_status']);
  assert.equal(view().nativeOperation.status,'player-exited');
  const reason=nativeFailure(db,id,'');
  db.complete(id,'review',{code:1,reason});
  if(scenario!=='worker')db.sql('UPDATE jobs SET pid=73 WHERE id=?').run(id);
  if(scenario==='child')db.sql('UPDATE jobs SET child=78 WHERE id=?').run(id);
  assert.equal(view().review.nativeIssue,'player-exited');
  if(!['worker','child'].includes(scenario))assert.match(view().review.nativeRecovery,/--player-receipt/);
  const log=JSON.stringify([view(),db.sql('SELECT * FROM native_editors').all(),db.sql('SELECT * FROM native_operations').all()]);
  assert.doesNotMatch(log,/private-value|secret|build-one/);
  const resolve=(...args)=>api.main(['resolve',id,'--verified',...args],db);
  await assert.rejects(resolve(),/player-receipt|stopped/);
  if(scenario==='wrong id')receipt.polling.arguments.job_id='different';
  if(scenario==='wrong token')receipt.polling.arguments.job_access_token='different';
  if(scenario==='wrong command')receipt.polling.command='vm_auto_build_start';
  if(scenario==='foreign')db.sql("UPDATE jobs SET owner='other' WHERE id=?").run(id);
  if(scenario==='different binding')db.sql("UPDATE native_editors SET binding='other' WHERE id=?").run(id);
  if(scenario==='no proof')db.sql('UPDATE native_editors SET receipt=NULL WHERE id=?').run(id);
  const file=path.join(projectPath,scenario==='outside Logs'?'Assets':'Logs','private.json');
  const read=fs.readFileSync;
  t.mock.method(fs,'readFileSync',(name,...args)=>name===file?JSON.stringify(receipt):read(name,...args));
  fs.lstatSync.mock.mockImplementation(()=>({isFile:()=>true,isSymbolicLink:()=>scenario==='link',size:500,nlink:1}));
  const ok=['succeeded','interrupted','failed','canceled','retirement'].includes(scenario);
  const status=ok&&scenario!=='retirement'?scenario:scenario==='unknown'?'running':'interrupted';
  const response={...buildIdentity,status};
  if(scenario==='cleanup pending')response.cleanupStatus='running';
  if(scenario==='retirement')Object.assign(response,cleanup,{cleanupStatus:'succeeded',
    cleanupResult:{JobID:buildIdentity.jobId,CleanupToken:'secret',ResourcesReleased:true}});
  if(scenario==='wrong result')response.jobId='other';
  const retry=playerTransport(t,[{result:response}]);
  api.services.listenerClient=side=>{assert.equal(side,'left');return retry.client;};
  api.services.inspectEditors=async(mask,_,opt)=>{
    assert.equal(mask,1);
    assert.ok(opt.recoveryUntil>Date.now());
    assert.equal(db.db.isTransaction,false);
    if(scenario==='another owner')db.sql("UPDATE jobs SET owner='other' WHERE id=?").run(id);
    if(scenario==='operation changed')db.sql("UPDATE native_operations SET operation='other' WHERE id=?").run(id);
    if(scenario==='late PID reuse')live.add(original);
    if(scenario==='new PID gone')live.delete(78);
    return [{side:'left',pid:scenario==='same PID'?original:78,playing:scenario==='new Play',stable:true,
      paused:false,dirty:scenario==='dirty',scene:'Assets/Main.unity'}];
  };
  const pending=resolve('--player-receipt',file);
  if(ok){
    assert.equal(await pending,0);
    assert.equal(db.read(id).state,'failed');
    assert.match(db.read(id).reason,/Output invalid/);
    assert.equal(view().nativePending,false);
    assert.deepEqual(retry.calls,['vm_job_status']);
  }else{
    await assert.rejects(pending);
    assert.equal(db.read(id).state,'review');
    assert.equal(db.read(id).requested,'native');
  }
  if(['worker','child','foreign','wrong id','wrong token','wrong command','different binding','no proof','outside Logs','link'].includes(scenario))
    assert.deepEqual(retry.calls,[]);
  assert.ok(retry.calls.every(c=>c==='vm_job_status'));
});

test('Player failures reach current file contacts without replacing Editor diagnostics or exposing native details',async t=>{
  const {api,db,id,run,view}=fixture(t,{armed:false,kind:'automation'});
  const file='Assets/Runtime/Diagnostics.cs';
  db.sql('INSERT INTO file_claims VALUES(?,?,?,?,NULL,NULL,?)').run('left',file.toLowerCase(),file,api.owner,Date.now()+60000);
  const entry={message:file+'(12,8): error CS1503: private text',stackTrace:'private stack'};
  const diagnostics={entries:[entry,entry,{message:'../Private.cs(1,2): error CS1234'}]};
  const job={...failed,result:{build:{success:false,totalErrors:22,nativeDiagnostics:diagnostics}}};
  const {client,calls}=playerTransport(t,[started,{result:job},started,{result:{...buildIdentity,status:'succeeded',
    result:{success:true,build:{success:true,totalErrors:0,buildSelection:{
      standaloneSubtargetBefore:'Server',standaloneSubtargetDuringBuild:'Server',standaloneSubtargetAfter:'Server',
      restored:true,editorCompilationRestoreRequested:false}}}}}]);
  const launch=()=>run(async settled=>settled.waitForJob(client,
    (await client.automation('vm_auto_build_start')).polling,{timeoutMs:5000,intervalMs:1}));
  await assert.rejects(launch(),{code:'native_job_terminal'});
  assert.equal(view().playerResults[0].errors,22);
  const [notice]=view().compileNotices;
  assert.equal(notice.target,'player');
  assert.equal(notice.mine,true);
  assert.deepEqual(notice.errors,[{path:file,line:12,column:8,code:'CS1503',contacts:[api.owner],mine:true}]);
  assert.doesNotMatch(JSON.stringify(db.sql('SELECT * FROM player_results').all()),/private|Private|build-one/);
  assert.equal(db.sql('SELECT count(*) AS count FROM compiler_notices').get().count,0);
  await launch();
  const changes={stage:'restore',changes:[{side:'left',path:'ProjectSettings/ProjectSettings.asset',change:'size'}]};
  db.complete(id,'stale',{code:1,inputChanges:changes});
  assert.equal(view().compileNotices,undefined);
  assert.deepEqual(view().playerResults,[{side:'left',status:'succeeded',errors:0,selection:{
    before:'Server',during:'Server',after:'Server',restored:true,compilationRestoreRequested:false}}]);
  assert.deepEqual(view().inputChanges,changes);
  assert.equal(api.info(db,{...db.read(id),owner:'other'}).playerResults,undefined);
  assert.equal(api.info(db,{...db.read(id),owner:'other'}).inputChanges,undefined);
  assert.equal(calls.length,4);
});

test('unbound or wrapped command failures never become job receipts',async t=>{
  const {client}=playerTransport(t,[{result:failed},{result:failed}]);
  await assert.rejects(client.command('vm_job_status'),{code:'cli_command_failed'});
  await assert.rejects(client.command('vm_automation_call',{command:'vm_job_status',...started.result.polling.arguments}),
    {code:'cli_command_failed'});
});

test('one-shot build longer than 600s exposes anonymous progress without another poll',async t=>{
  const {db,api,id,view,run,output}=fixture(t,{armed:false,kind:'automation'});
  const behind=db.create({kind:'compile',mask:1,version:null,token});
  let now=Date.now();
  t.mock.method(performance,'now',()=>now);
  t.mock.method(Date,'now',()=>now);
  const {client,calls}=playerTransport(t,[started,()=>{now+=770000;return {
    result:{...buildIdentity,success:true,status:'running',statusMessage:'sensitive path'}};},
    ()=>{now+=3000;return {result:{...buildIdentity,success:true,status:'succeeded'}};}]);
  const read=client.poll.bind(client);
  t.mock.method(client,'poll',async(p,options)=>{
    assert.equal(options.timeoutMs,60000);
    const result=await read(p,options);
    if(result.status==='running'){
      assert.equal(view().testProgress,undefined);
      const visible=api.info(db,{...db.read(id),owner:'other'});
      const progress=visible.nativeProgress;
      assert.equal(progress.status,'running');
      assert.equal(progress.elapsedMs,770000);
      assert.equal(progress.remainingMs,7200000-770000);
      assert.equal(progress.lastReplyAgeMs,0);
      assert.equal(progress.lastStepAgeMs,0);
      assert.equal(visible.nativeOperation,undefined);
      assert.equal(view().nativeOperation.cancel,undefined);
      assert.deepEqual(api.info(db,db.read(behind)).blockingNative,progress);
      assert.equal(await api.main(['list'],db),0);
      assert.deepEqual(output.at(-1).find(item=>item.id===id).nativeProgress,
        JSON.parse(JSON.stringify(progress)));
      assert.doesNotMatch(JSON.stringify([visible,output]),/private-value|sensitive path|build-one|cancel-native/);
    }
    return result;
  });
  const finished=await run(async settled=>settled.waitForJob(client,
    (await client.automation('vm_auto_build_start')).polling,{timeoutMs:7200000,intervalMs:1}));
  assert.equal(finished.status,'succeeded');
  assert.equal(view().nativePending,false);
  assert.equal(view().nativeProgress,undefined);
  assert.deepEqual(calls,['vm_automation_call','vm_job_status','vm_job_status']);
});

test('a native job cannot submit work to an unowned Editor',async t=>{
  const {run,view}=fixture(t,{armed:false,kind:'automation'});
  const client=createUnityCliClient({projectPath:projectPath+'-other',commandMode:'oneshot',
    executablePath:'test',spawnProcess:assert.fail});
  t.after(()=>client.close());
  await assert.rejects(run(()=>client.automation('vm_auto_build_start')),{code:'outside_test_scope'});
  assert.equal(view().nativePending,false);
});

// A project tool can throw before creating its per-case report. The runner
// settles the original poll, rethrows, then reports the failed case.
for(const mode of ['failed','cleanup','other case','other run','other project','no report','no dispatch','receipt path','wrong role','new call',
  'new boundary','unregistered','passed case','success','canceled','foreign error','invalid type','oversized','explicit'])
test('native case exception before a report exists: '+mode,async t=>{
  const {api,db,id,client,backend,run,report,view,commands,reads}=fixture(t);
  const folder='run-'+'a'.repeat(32),key=mode==='unregistered'?'unknown':'A';
  db.sql('INSERT INTO job_runs(id,run) VALUES(?,?)').run(id,folder);
  const root=mode==='other project'?path.resolve('foreign'):projectPath;
  const reportPath=mode==='no report'?undefined:path.join(root,'Logs','Verification',
    mode==='other run'?'run-'+'b'.repeat(32):folder,'suite',(mode==='other case'?'B':key)+'.json');
  const file='Assets/Editor/Fixture.cs';
  const failure={success:false,errorCode:mode==='foreign error'?'unknown':'project_tool_exception',
    exceptionType:mode==='invalid type'?'private details':'System.InvalidOperationException',
    message:'private text',stackTrace:'  at Fixture.Require (System.String message) [0x00009] in '+
      path.join(projectPath,file)+':29 \r\n  at Fixture.Contract () [0x00111] in '+path.join(projectPath,file)+':46 \r\n'+
      '  at Runner.Run () in Assets/Editor/Runner.cs:51'+(mode==='oversized'?'x'.repeat(65536):'')};
  backend.poll=()=>({status:mode==='success'?'succeeded':mode==='canceled'?'canceled':'failed',error:failure,
    ...(mode==='cleanup'?{cleanupStatus:'failed'}:{})});
  api.testBoundary(undefined,db,id,token);
  const resumed=mode==='no dispatch'||mode==='receipt path';
  const saved=structuredClone(polling);
  if(mode==='receipt path'){
    saved.arguments.reportPath=reportPath;
    client.command.mock.mockImplementation(async(name,args)=>{
      assert.equal(name,'vm_job_status');
      assert.deepEqual(args,saved.arguments);
      reads.push(name);
      return {...identity,...backend.poll()};
    });
  }
  const active=run(async settled=>{
    const original=resumed?saved:(await client.automation('vm_pt_verify',{runAsJob:true,reportPath})).polling;
    const job=await client.poll(original);
    settled();
    throw Error(job.status);
  });
  if(mode==='cleanup'){
    await assert.rejects(active,{code:'native_cleanup_unconfirmed'});
    assert.equal(view().nativePending,true);
    assert.throws(()=>report(key,false),/settled case/);
    assert.equal(db.sql('SELECT count(*) n FROM test_case_stacks').get().n,0);
    return;
  }
  await assert.rejects(active,{message:mode==='success'?'succeeded':mode==='canceled'?'cancelled':'failed'});
  assert.equal(view().nativePending,false);
  if(mode==='new call')await run(async()=>true);
  if(mode==='new boundary')api.testBoundary(undefined,db,id,token);
  if(mode==='explicit')
    api.reportCase(key,false,{firstException:'  at Supplied.First () in Assets/Explicit.cs:15'},db,id,token);
  else if(mode==='wrong role')api.reportCase(key,false,{side:'right'},db,id,token);
  else report(key,mode==='passed case');
  const result=view().caseResults[0];
  assert.equal(result.passed,mode==='passed case');
  if(mode==='failed'){
    assert.deepEqual(result.firstException,{side:'left',type:'System.InvalidOperationException',frames:[
      {path:file,line:29,method:'Fixture.Require'},{path:file,line:46,method:'Fixture.Contract'},
      {path:'Assets/Editor/Runner.cs',line:51,method:'Runner.Run'}]});
    assert.doesNotMatch(JSON.stringify(result),/private|test-project|System.String|original-job|test-proof/);
  }else if(mode==='explicit')assert.equal(result.firstException.frames[0].line,15);
  else assert.equal(result.firstException,undefined);
  report('B',false);
  assert.equal(view().caseResults[1].firstException,undefined);
  assert.equal(reads.length,1);
  assert.equal(commands.length,resumed?0:1);
});

test('only failed case load exposes the existing scoped status calls, excluding arguments and other cases',async t=>{
  const {api,db,id,client,backend,run,start,report,output,commands,reads}=fixture(t);
  const boundary=()=>api.testBoundary(undefined,db,id,token);
  const table=()=>db.sql('SELECT data FROM test_case_polls WHERE id=?').all(id);
  backend.poll=()=>({status:'succeeded',result:42});
  boundary();
  await run(async()=>client.poll(await start()));
  report('A',true);
  assert.deepEqual(table(),[]);
  boundary();
  await run(async()=>client.poll(await start()));
  boundary(); // Discard a preceding operation with no report.
  const begin=Date.now();
  await run(async()=>{
    const p=await start();
    for(let i=0;i<67;i++){
      backend.poll=()=>({status:i===66?'succeeded':'running'});
      await client.poll(p);
    }
  });
  assert.equal(commands.length,3);
  assert.equal(reads.length,69);
  assert.deepEqual(table(),[]);
  report('B',false);
  assert.equal(table().length,1);
  assert.doesNotMatch(table()[0].data,/private-value|original-job|vm_pt_verify|test-work|test-proof/);
  assert.equal(await api.main(['cases',id,'--load','A','B'],db),0);
  const [a,b]=output.at(-1).load.observations;
  assert.equal(a.polling,undefined);
  assert.equal(b.polling.count,67);
  assert.equal(b.polling.omitted,3);
  assert.equal(b.polling.calls.length,64);
  assert.ok(b.polling.calls.every(c=>c.sentAt>=begin&&c.received&&c.elapsedMs>=0&&c.side==='left'));
  assert.equal(reads.length,69);
  assert.equal(commands.length,3);
});

test('a CLI disconnect stays uncertain and cannot be attributed to the next boundary',async t=>{
  const {api,db,id,client,backend,run,start,view}=fixture(t);
  api.testBoundary(undefined,db,id,token);
  backend.poll=()=>{throw Error('disconnect');};
  await assert.rejects(run(async()=>client.poll(await start())),/disconnect/);
  assert.equal(view().nativePending,true);
  assert.equal(db.sql('SELECT count(*) n FROM test_case_polls').get().n,0);
});

test('poll evidence has a per-ticket ceiling and never follows a previous interval into a new case',t=>{
  const {db,id}=fixture(t),polls=casePolls();
  polls.begin(id);
  const delayed=polls.start(id,1);
  polls.begin(id);
  delayed(true);
  assert.equal(polls.take(id,false),undefined);
  polls.begin(id);
  assert.equal(polls.start('other',1),undefined);
  for(let n=0;n<64;n++)polls.start(id,1)(true);
  const sample=polls.take(id,false);
  for(let n=0;n<128;n++){
    const key='failed'+n;
    db.sql('INSERT INTO test_cases VALUES(?,?,?,?,?,?)').run(id,'Tools/Test.mjs',key,0,'[]',Date.now());
    saveCasePolls(db,id,key,sample);
  }
  const {used,kept}=db.sql('SELECT sum(length(data)) used,count(*) kept FROM test_case_polls').get();
  assert.ok(kept>0&&kept<128);
  assert.ok(used<=65536&&used+JSON.stringify(sample).length>65536);
  assert.equal(db.sql('SELECT count(*) n FROM test_cases').get().n,128);
});

for(const terminal of ['canceled','cancelled','failed','interrupted'])
test('a confirmed '+terminal+' ends one original operation before an independent case',async t=>{
  const {db,id,client,start,run,report,view,backend,commands}=fixture(t);
  backend.poll=()=>({status:terminal});
  assert.equal((await client.poll(polling)).status,terminal);
  await assert.rejects(run(async settled=>{
    const state=await client.poll(await start());
    assert.ok(nativeJobFailed(state.status));
    if(terminal==='canceled')assert.equal(state.nativeStatus,'canceled');
    settled();
    throw Error('failed case');
  }),/failed case/);
  assert.equal(view().nativePending,false);
  report('A',false);
  backend.poll=()=>({status:'succeeded',result:42});
  const next=await run(async settled=>settled.waitForJob(client,await start(),{timeoutMs:5000}));
  assert.equal(next.result,42);
  report('B',true);
  assert.equal(view().testProgress.completed,2);
  assert.equal(db.read(id).state,'running');
  assert.deepEqual(commands,['vm_pt_verify','vm_pt_verify']);
});

for(const lost of [true,false])
test('owner cancellation is bound to one original job and survives a lost response: '+lost,async t=>{
  const {api,db,id,client,start,run,view,commands,reads,backend,output,report}=fixture(t);
  let time=Date.now(),cancel;
  t.mock.method(Date,'now',()=>time);
  backend.poll=()=>({status:'running',progress:0.25,statusMessage:'sensitive path'});
  backend.cancel=()=>{
    if(lost)throw new UnityCliError('automation_failed','uncertain');
    return {...receipt,result:{...receipt.result,status:'canceled'}};
  };
  await assert.rejects(run(async settled=>{
    const p=await start();
    assert.equal(view().nativeOperation.cancel,undefined);
    await client.poll(p);
    const prior=view();
    cancel=prior.nativeOperation.cancel;
    assert.equal(cancel[0],'cancel-native');
    assert.equal(cancel[1],id);
    const others=api.info(db,{...db.read(id),owner:'foreign'});
    assert.equal(others.nativeOperation,undefined);
    assert.doesNotMatch(JSON.stringify(others),/original-job|private-value|sensitive path|cancel-native/);
    const writes=()=>db.sql('SELECT total_changes() AS n').get().n;
    const initial=writes();
    time+=1500;
    await client.poll(p);
    assert.equal(writes(),initial);
    assert.equal(view().nativeOperation.observed,prior.nativeOperation.observed);
    time+=60000;
    await client.poll(p);
    assert.equal(view().testProgress.native.observed,time);
    assert.equal(view().testProgress.native.progressed,prior.testProgress.native.progressed);
    assert.equal(view().testProgress.completed,0);
    assert.doesNotMatch(JSON.stringify(db.sql('SELECT * FROM native_operations').all()),/private-value|sensitive path|original-job/);
    await assert.rejects(api.main(['cancel-native',id,'stale'],db),/No matching/);
    assert.equal(await api.main(cancel,db),0);
    assert.equal(output.pop().nativePending,true);
    await assert.rejects(api.main(cancel,db),/No matching/);
    assert.deepEqual(commands,['vm_pt_verify']);
    await client.poll(p);
    assert.equal(view().nativeOperation.cancellation,lost?'unconfirmed':'sent');
    assert.ok(view().nativePending);
    assert.throws(()=>report('A',false),/settled case/);
    assert.throws(settled,/original native job/);
    await client.poll(p);
    backend.poll=()=>({status:'canceled'});
    await settled.waitForJob(client,p,{timeoutMs:1500});
  }),{code:'native_job_terminal'});
  assert.equal(reads.length,6);
  assert.equal(view().nativePending,false);
  assert.deepEqual(commands,['vm_pt_verify','vm_auto_jobs_cancel']);
  report('A',false);
  await run(async()=>{
    const p=await start();
    backend.poll=()=>({status:'running'});
    await client.poll(p);
    await assert.rejects(api.main(cancel,db),/No matching/);
    backend.poll=()=>({status:'succeeded'});
    return client.poll(p);
  });
  assert.equal(commands.filter(k=>k==='vm_auto_jobs_cancel').length,1);
});

for(const reason of ['timeout','wrong response','poll mutation','premature return','lost result'])
test('an unresolved receipt keeps the original native reservation: '+reason,async t=>{
  const {client,start,view,run,backend,commands}=fixture(t);
  await assert.rejects(run(async settled=>{
    const p=await start();
    if(reason==='wrong response')backend.poll=()=>({status:'succeeded',jobId:'other'});
    if(reason==='poll mutation')p.arguments.job_id='other';
    if(reason==='premature return')return client.poll(p);
    if(reason==='lost result')backend.poll=()=>{throw new UnityCliError('automation_failed','transport');};
    return settled.waitForJob(client,p,{timeoutMs:20,intervalMs:2});
  }),{code:reason==='lost result'?'automation_failed':['wrong response','poll mutation'].includes(reason)?
    'native_job_mismatch':'native_job_pending'});
  assert.ok(view().nativePending);
  assert.deepEqual(commands,['vm_pt_verify']);
  await assert.rejects(run(()=>true),/unresolved/);
});

for(const type of ['play','sync','standalone'])
test('no job cancellation for '+type,async t=>{
  const {client,start,view,run,backend,commands}=fixture(t,{armed:type!=='standalone'});
  await run(async settled=>{
    const p=await start(type==='play'?'vm_auto_editor_play_mode':'vm_pt_verify',type!=='sync');
    await client.poll(p);
    assert.equal(view().nativeOperation.cancel,undefined);
    await assert.rejects(settled.waitForJob(client,p,{timeoutMs:20000,cancelAfterMs:5000}),/bounded wait/);
    backend.poll=()=>({status:'succeeded'});
    await client.poll(p);
  });
  assert.equal(commands.length,1);
});

test('explicit soft limit reserves time to verify the original job, never counts late success as passing',async t=>{
  const {client,start,view,run,backend,commands,reads}=fixture(t);
  let clock=100;
  t.mock.method(performance,'now',()=>clock);
  backend.poll=()=>{
    if(reads.length===1){clock+=6000;return {status:'running'};}
    return {status:'succeeded'};
  };
  await assert.rejects(run(async settled=>settled.waitForJob(client,await start(),{
    timeoutMs:20000,cancelAfterMs:6000,intervalMs:5})),/deadline.*confirmed succeeded/);
  assert.deepEqual(commands,['vm_pt_verify','vm_auto_jobs_cancel']);
  assert.deepEqual(reads,[6000,14000]);
  assert.equal(view().nativePending,false);
});

test('idle budget resets on a changed step, never on repeated successful polls',async t=>{
  const {client,start,view,run,backend,commands,reads}=fixture(t);
  let clock=0;
  t.mock.method(performance,'now',()=>clock);
  backend.poll=()=>{
    clock+=1000;
    if(reads.length===5)return {status:'canceled'};
    assert.equal(commands.length,1);
    return {status:'running',progress:0.5,statusMessage:reads.length===1?'first':'second'};
  };
  await assert.rejects(run(async settled=>settled.waitForJob(client,await start(),{
    timeoutMs:20000,cancelAfterIdleMs:2000,intervalMs:2})),/deadline.*confirmed canceled/);
  assert.deepEqual(commands,['vm_pt_verify','vm_auto_jobs_cancel']);
  assert.deepEqual(reads,[20000,2000,2000,1000,16000]);
  assert.equal(view().nativePending,false);
});

const cleanupOwner={asyncCleanupContract:'async-cleanup-receipt-v1',resourceOwnerLifetime:'owner',
  startedAt:'start',cleanupToken:'retirement-proof'};
const released={JobID:identity.jobId,CleanupToken:cleanupOwner.cleanupToken,ResourcesReleased:true};

const lostReply=(command='vm_job_status')=>new UnityCliError('cli_command_failed','connection closed',{
  commandMode:'oneshot',result:{success:false,errors:[{code:'COMMAND_FAILED',
    message:"Failed to execute command '"+command+"': the Editor closed the connection before the command finished; it may not have run."}]}});
const noOutput=(extra={})=>new UnityCliError('cli_protocol_invalid','no JSON',{
  commandMode:'oneshot',command:'vm_job_status',exitCode:1,stdoutBytes:0,stderrTail:'',...extra});

for(const [label,lost,terminal] of [['disconnect',lostReply,'succeeded'],['empty',noOutput,'canceled']])
test('original poll recovers a single '+label+' inside its original budget with cleanup confirmed',async t=>{
  const {api,db,id,client,start,run,backend,commands,reads,view,report,output}=fixture(t);
  let now=100;
  t.mock.method(performance,'now',()=>now);
  api.testBoundary(undefined,db,id,token);
  backend.poll=()=>{
    if(reads.length===1){now+=800;throw lost();}
    return {...cleanupOwner,status:terminal,cleanupStatus:'succeeded',cleanupResult:released};
  };
  const result=run(async settled=>settled.waitForJob(client,await start(),{timeoutMs:3000}));
  if(terminal==='succeeded')assert.equal((await result).status,terminal);
  else await assert.rejects(result,/confirmed canceled/);
  assert.equal(view().nativePending,false);
  assert.deepEqual(commands,['vm_pt_verify']);
  assert.deepEqual(reads,[3000,2200]);
  if(terminal==='canceled'){
    report('A',false);
    assert.equal(await api.main(['cases',id,'--load','A'],db),0);
    const {polling}=output.at(-1).load.observations[0];
    assert.deepEqual(polling.calls.map(c=>c.received),[false,true]);
  }
});

for(const mode of ['again','second loss','wrong response','missing cleanup','still running','expired',
  'dialog','stderr','other command','mixed','malformed','revoked','poll edited','different project'])
test('an inconclusive job status cannot clear the native guard: '+mode,async t=>{
  const {db,id,client,start,run,backend,commands,reads,view}=fixture(t);
  let now=1,p;
  t.mock.method(performance,'now',()=>now);
  backend.poll=()=>{
    if(reads.length===1){
      if(mode==='expired')now+=1001;
      if(mode==='dialog')throw noOutput({exitCode:18});
      if(mode==='stderr')throw noOutput({stderrTail:'a modal dialog is currently open'});
      if(mode==='other command')throw lostReply('vm_automation_call');
      if(mode==='mixed'){
        const error=lostReply();
        error.details.result.errors.push({code:'project_mismatch'});
        throw error;
      }
      if(mode==='malformed')throw noOutput({stdoutBytes:1});
      if(mode==='revoked')db.sql("UPDATE jobs SET owner='different' WHERE id=?").run(id);
      if(mode==='poll edited')p.arguments.extra='changed';
      if(mode==='different project')client.projectPath=projectPath+'-other';
      throw lostReply();
    }
    if(mode==='wrong response')return {status:'succeeded',jobId:'replacement'};
    if(mode==='missing cleanup')return {...cleanupOwner,status:'succeeded',cleanupStatus:'succeeded'};
    if(mode==='still running'||mode==='second loss'&&reads.length===2)return {status:'running'};
    throw noOutput();
  };
  await assert.rejects(run(async()=>{
    p=await start();
    const state=await client.poll(p,{timeoutMs:1000});
    if(mode==='second loss')return client.poll(p,{timeoutMs:1000});
    return state;
  }),UnityCliError);
  assert.equal(view().nativePending,true);
  assert.deepEqual(commands,['vm_pt_verify']);
  assert.equal(reads.length,mode==='second loss'?3:
    ['again','wrong response','missing cleanup','still running'].includes(mode)?2:1);
});


test('cancellation while retirement is in progress cannot release the ticket or stop cleanup',async t=>{
  const {api,db,client,start,view,run,backend,commands}=fixture(t);
  await assert.rejects(run(async settled=>{
    const p=await start();
    await client.poll(p);
    const command=view().nativeOperation.cancel;
    await api.main(command,db);
    backend.poll=()=>({...cleanupOwner,status:'canceled',cleanupStatus:'running'});
    const state=await client.poll(p);
    assert.equal(state.status,'cleanup');
    assert.equal(state.nativeStatus,'canceled');
    assert.equal(view().nativeOperation.status,'cleanup');
    assert.equal(view().nativeOperation.cancel,undefined);
    assert.throws(settled,/original native job/);
    assert.doesNotMatch(JSON.stringify(view()),/retirement-proof/);
    backend.poll=()=>({...cleanupOwner,status:'canceled',cleanupStatus:'succeeded',cleanupResult:released});
    await settled.waitForJob(client,p,{timeoutMs:4000});
  }),{code:'native_job_terminal'});
  assert.deepEqual(commands,['vm_pt_verify']);
  assert.equal(view().nativePending,false);
});

test('an external cancellation observed before dispatch consumes the local request',async t=>{
  const {api,db,client,start,view,run,backend,commands}=fixture(t);
  await run(async settled=>{
    const p=await start();
    await client.poll(p);
    const command=view().nativeOperation.cancel;
    await api.main(command,db);
    backend.poll=()=>({status:'running',tags:['cancellationRequested']});
    await client.poll(p);
    assert.equal(view().nativeOperation.cancellation,'observed');
    assert.equal(view().nativeOperation.cancel,undefined);
    await assert.rejects(api.main(command,db),/No matching/);
    backend.poll=()=>({status:'succeeded'});
    return settled.waitForJob(client,p,{timeoutMs:3000});
  });
  assert.deepEqual(commands,['vm_pt_verify']);
});

for(const [name,change] of Object.entries({
  missing:{cleanupResult:null},
  unreleased:{cleanupResult:{...released,ResourcesReleased:false}},
  'other job':{cleanupResult:{...released,JobID:'foreign'}},
  'other token':{cleanupResult:{...released,CleanupToken:'foreign'}},
  'other owner':{resourceOwnerLifetime:'changed'},
  'contract changed':{asyncCleanupContract:'other'},
  failure:{cleanupStatus:'failed'},
  'owner failure':{cleanupResult:{...released,Failure:{code:'retirement-error'}}}
}))test('a terminal job with invalid cleanup remains reserved: '+name,async t=>{
  const {client,start,view,run,backend}=fixture(t);
  await assert.rejects(run(async settled=>{
    const p=await start();
    backend.poll=()=>({...cleanupOwner,status:'running',cleanupStatus:'available'});
    await client.poll(p);
    backend.poll=()=>({...cleanupOwner,status:'succeeded',cleanupStatus:'succeeded',cleanupResult:released,...change});
    return settled.waitForJob(client,p,{timeoutMs:500,retry:()=>true});
  }),{code:['other owner','contract changed'].includes(name)?'native_job_mismatch':'native_cleanup_unconfirmed'});
  assert.ok(view().nativePending);
  await assert.rejects(run(()=>42),/unresolved/);
});

test('a confirmed job with failed retirement withdraws the existing cancellation offer',async t=>{
  const {db,id,api,view,client,start,run,backend,commands}=fixture(t);
  let cancel;
  await assert.rejects(run(async()=>{
    const p=await start();
    await client.poll(p);
    cancel=view().nativeOperation.cancel;
    backend.poll=()=>({...cleanupOwner,status:'failed',cleanupStatus:'failed'});
    return client.poll(p);
  }),{code:'native_cleanup_unconfirmed'});
  assert.ok(cancel);
  assert.equal(view().nativeOperation.status,'cleanup');
  assert.equal(view().nativeOperation.cancel,undefined);
  await assert.rejects(api.main(cancel,db),/No matching/);
  db.complete(id,'review',{reason:nativeFailure(db,id)},['running']);
  db.sql('UPDATE jobs SET pid=NULL,child=NULL WHERE id=?').run(id);
  assert.equal(view().review.nativeIssue,'cleanup');
  assert.equal(view().review.nativePending,true);
  assert.doesNotMatch(view().review.nativeRecovery,/vm_auto_jobs_cancel/);
  assert.deepEqual(commands,['vm_pt_verify']);
});

test('an owner can prove retirement on a recovered original job',async t=>{
  const {client,view,run,backend}=fixture(t);
  backend.poll=()=>({...cleanupOwner,status:'succeeded',cleanupStatus:'succeeded',cleanupResult:released});
  await run(settled=>settled.waitForJob(client,polling,{timeoutMs:500}));
  assert.equal(view().nativePending,false);
});

test('late success confirms settlement but misses the hard deadline',async t=>{
  const {client,start,run,backend,view,commands}=fixture(t);
  let clock=40;
  t.mock.method(performance,'now',()=>clock);
  backend.poll=()=>{clock+=6000;return {status:'succeeded'};};
  await assert.rejects(run(async settled=>settled.waitForJob(client,await start(),{timeoutMs:5000})),
    /deadline.*confirmed succeeded/);
  assert.equal(view().nativePending,false);
  assert.deepEqual(commands,['vm_pt_verify']);
});

test('recovered job can only be polled, never offered to cancel',async t=>{
  const {client,view,backend,run,commands}=fixture(t);
  await run(async settled=>{
    await client.poll(polling);
    assert.equal(view().nativeOperation.cancel,undefined);
    backend.poll=()=>({status:'succeeded'});
    await settled.waitForJob(client,polling,{timeoutMs:3000});
  });
  assert.deepEqual(commands,[]);
  assert.equal(view().nativePending,false);
});

test('recovered nonterminal work stays protected and only its owner receives recovery advice',async t=>{
  const {db,id,api,client,view,run}=fixture(t);
  await assert.rejects(run(()=>client.poll(polling)),{code:'native_job_pending'});
  assert.equal(view().nativePending,true);
  db.complete(id,'review',{reason:'Unconfirmed original operation.'},['running']);
  db.sql('UPDATE jobs SET pid=NULL,child=NULL WHERE id=?').run(id);
  assert.match(view().review.nativeRecovery,/vm_job_status.*canceled.*resolve --verified/);
  assert.equal(api.info(db,{...db.read(id),owner:'other'}).review.nativeRecovery,undefined);
  assert.equal(view().nativeOperation,undefined);
});

test('another owner cannot request a cancellation with the exact operation identifier',async t=>{
  const {api,db,id,client,start,view,run,commands}=fixture(t);
  await assert.rejects(run(async()=>{
    const p=await start();
    await client.poll(p);
    const args=view().nativeOperation.cancel;
    db.sql("UPDATE jobs SET owner='different' WHERE id=?").run(id);
    await assert.rejects(api.main(args,db));
    assert.equal(db.sql('SELECT cancellation FROM native_operations').get().cancellation,null);
    await client.poll(p);
  }),{code:'native_job_mismatch'});
  assert.deepEqual(commands,['vm_pt_verify']);
});
