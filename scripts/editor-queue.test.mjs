import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setImmediate as flush} from 'node:timers/promises';
import {standalone,bind,createEditorQueue} from './editor-queue.mjs';
import {createRuntime,serialReason} from './queue/runtime.mjs';
import {graphicsSummary} from './queue/graphics-load.mjs';
import {reviewView} from './queue/review-progress.mjs';
import {reserveRecovery,failedListenerMessage} from './queue/listener-recovery.mjs';
import {compilerTiming,timingView,compilerDurations,recheckTail,editorChecks} from './queue/compiler-timing.mjs';
import {testPreparation,preparationProgress,preparationLabel,preparationTiming} from './queue/test-preparation.mjs';
import {MiB,minimumFree,recoveredFree,recentReloadPressure,playerAdmission} from './queue/compile-budget.mjs';
import {preparePatch,readPatch} from './queue/source-patch.mjs';
import {claimRisks,fileCommand,patchConflicts} from './queue/file-claims.mjs';
import {warnToolPlans,guardEntry,releaseEntry} from './queue/tool-activity.mjs';
import {planSectionPatch} from './queue/section-patch.mjs';
import {sectionCommand} from './queue/file-sections.mjs';
import {compilerNotices} from './queue/compile-notices.mjs';
import {testNotices,warnTests,casePlan} from './queue/test-notices.mjs';
import {heldView,holdSnapshot,holdMessage,reportProgress,startRunnerHeartbeat,testProgressMessage} from './queue/hold-progress.mjs';
import {repairSource,finishRepairs} from './queue/migration-repair.mjs';
import {readManifest,captureManifest,manifestIssue} from './queue/verification-inputs.mjs';
import {assemblyRevision,checkPlayRequest,inputRevision,inputTrace,inputChanges,beforeTestChanges} from './queue/test-inputs.mjs';
import {EventEmitter} from 'node:events';
import {createUnityCliClient,UnityCliClient,UnityCliError,bindTestListener} from './unity-cli-client.mjs';
import {borrowedListener} from './queue/borrowed-listener.mjs';

const token='test',ready={side:'project',stable:true,playing:false,paused:false,pid:4};
const stamp=(meta='a',source='b')=>meta.repeat(64)+'.'+source.repeat(64);
const state={side:'project',manual:true,imports:3,compilations:2,domains:1};
// Restoring two mocks for the same property in creation order puts the
// first mock back. Detach it before layering another one. Captured proxies
// still delegate within this test, and no fake stat survives the fixture.
const nativeLstat=fs.lstatSync;
function mockLstat(t,read){
  fs.lstatSync.mock?.restore();
  return t.mock.method(fs,'lstatSync',read);
}

function fixture(t,paired=false,options={},files){
  const root=path.resolve('single-project-fixture');
  const projects={left:root,right:path.resolve('second-project-fixture')};
  const dirs=Object.values(projects);
  const real=fs.realpathSync.native,stat=fs.lstatSync;
  t.mock.method(fs.realpathSync,'native',(file,...args)=>dirs.includes(file)||files?.has(file)?file:real(file,...args));
  mockLstat(t,(file,...args)=>{
    if(files&&[...files.keys()].some(name=>name.startsWith(file+path.sep)))
      return {isSymbolicLink:()=>false,isDirectory:()=>true};
    if(dirs.includes(path.dirname(file))&&!files?.has(file)){
      if(['README.md','Notes.txt'].includes(path.basename(file)))return;
      return {isDirectory:()=>['Assets','Packages','ProjectSettings','Docs','Tools'].includes(path.basename(file)),isSymbolicLink:()=>false};
    }
    if(files?.has(file))return {isSymbolicLink:()=>false,isFile:()=>true,nlink:1,mode:420,size:Buffer.byteLength(files.get(file))};
    if(files&&args[0]?.throwIfNoEntry===false&&dirs.some(root=>file.startsWith(root+path.sep)))return;
    return stat(file,...args);
  });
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

test('registered build scripts require Edit Mode and never inherit the default live-listener permission',t=>{
  const actions={script:{allowHost:()=>true,caseScopes:{'Build.mjs':()=>({scope:'right',playerBuild:true})}}};
  const {api,root}=fixture(t,true,{actions});
  t.mock.method(fs,'realpathSync',file=>file);
  const task=api.services.describe('script',[path.join(root,'Tools','Build.mjs')]);
  assert.equal(task.mask,2);
  assert.equal(task.playerBuild,true);
  assert.equal(task.allowHost,false);
  assert.match(api.services.obstacle(task,[{...ready,side:'right',playing:true,idleHost:true}]),/Edit Mode/);
  const ordinary=api.services.describe('script',[path.join(root,'Tools','Other.mjs')]);
  assert.equal(ordinary.mask,3);
  assert.equal(ordinary.allowHost,true);
  assert.equal(ordinary.playerBuild,undefined);
});

test('Player builds keep post-build project setting drift separate from CLI completion',async t=>{
  const {api,db,runtime,projects}=fixture(t,true);
  const id=db.create({kind:'automation',mask:2,version:stamp(),token});
  let changed=false;
  runtime.inspectEditors=async()=>[{...ready,side:'right',pid:5}];
  runtime.refreshState=async()=>[{...state,side:'right'}];
  const paths=['ProjectSettings/MultiplayerManager.asset','ProjectSettings/ProjectSettings.asset'];
  runtime.revision=(_,shared)=>{
    if(shared?.trace){
      shared.trace.roots=[projects.right];
      for(const file of paths)shared.trace.files.set(path.join(projects.right,file),{root:projects.right,size:changed?200:100});
    }
    return changed?stamp('c'):stamp();
  };
  runtime.execute=async()=>{changed=true;return {code:0,output:'build succeeded'};};
  await api.work(db,id,token,{kind:'automation',mask:2,playerBuild:true},runtime);
  const info=api.info(db,db.read(id));
  assert.equal(info.state,'stale',info.reason);
  assert.match(info.reason,/Do not adopt this build/);
  assert.deepEqual(info.inputChanges.changes,paths.map(path=>({side:'right',path,change:'size'})));
});

for(const scenario of ['steady','temporary switch','registered script','ordinary test','missing receipt','dirty','scene',
  'assembly','content','rewind','second call','no restore','incomplete','bad target','no GUID','failed process'])
test('Player refresh proof: '+scenario,async t=>{
  const {api,db,runtime,projects}=fixture(t,true);
  t.mock.method(process,'kill',(pid,signal)=>{assert.equal(signal,0);assert.ok(pid===process.pid||pid===5);return true;});
  const test=['registered script','ordinary test'].includes(scenario),file=import.meta.filename;
  const kind=test?'script':'automation';
  const id=db.create({kind,mask:2,version:test?api.services.entryRevision({file}):stamp(),token});
  const client=createUnityCliClient({projectPath:projects.right,commandMode:'oneshot',executablePath:'test',spawnProcess:assert.fail});
  t.after(()=>client.close());
  const identity={jobId:'original',jobType:'player-build'};
  const polling={command:'vm_job_status',arguments:{job_id:'original',job_type:'player-build'}};
  const target='StandaloneWindows64',temporary=scenario==='temporary switch';
  const selection={restored:scenario!=='no restore',editorCompilationRestoreRequested:temporary,
    requestedGroup:'Standalone',requestedTarget:target,requestedStandaloneSubtarget:'Server'};
  for(const key of ['Before','DuringBuild','After']){
    selection['standaloneTarget'+key]=target;
    selection['selectedGroup'+key]='Standalone';
    selection['development'+key]=false;
    selection['standaloneSubtarget'+key]=temporary&&key!=='DuringBuild'?'Player':'Server';
  }
  const build={success:true,result:'Succeeded',totalErrors:0,buildGUID:scenario==='no GUID'?'':'a'.repeat(32),
    platform:scenario==='bad target'?'Other':target,requestedTarget:target,requestedStandaloneSubtarget:'Server',
    nativeDiagnostics:{complete:scenario!=='incomplete'},buildSelection:selection};
  t.mock.method(client,'command',async name=>name==='vm_automation_call'?{ok:true,result:identity,polling}:
    {...identity,status:'succeeded',success:true,result:{success:true,run:null,build}});
  let built=false;
  runtime.inspectEditors=async()=>[{...ready,side:'right',pid:5,scene:built&&scenario==='scene'?'Other':'Main',
    dirty:built&&scenario==='dirty'}];
  runtime.refreshState=async()=>[{...state,side:'right',imports:built?61:54,
    compilations:built?scenario==='rewind'?44:49:45,domains:built?14:12}];
  runtime.assemblies=()=>built&&scenario==='assembly'?stamp('d'):stamp();
  runtime.revision=(_,shared)=>{
    if(shared?.trace){shared.trace.entry=api.services.entryRevision({file});shared.trace.roots=[projects.right];}
    return built&&scenario==='content'?stamp('e'):stamp();
  };
  runtime.execute=async()=>{
    if(scenario!=='missing receipt'){
      for(let i=0;i<(scenario==='second call'?2:1);i++)await api.nativeJob(async settled=>{
        const submitted=await client.automation('vm_auto_build_start');
        return settled.waitForJob(client,submitted.polling,{timeoutMs:5000,intervalMs:1});
      },db,id,token);
    }
    built=true;
    return {code:scenario==='failed process'?1:0,output:'built'};
  };
  await api.work(db,id,token,{kind,mask:2,test,file,args:[],playerBuild:scenario!=='ordinary test'},runtime);
  const info=api.info(db,db.read(id));
  assert.equal(built,true,info.reason);
  if(['steady','temporary switch','registered script'].includes(scenario)){
    assert.equal(info.state,'succeeded',info.reason);
    assert.deepEqual(info.playerResults[0].refresh,{before:{imports:54,compilations:45,domains:12},
      after:{imports:61,compilations:49,domains:14}});
  }else{
    assert.ok(['stale','review'].includes(info.state),info.state+' '+info.reason);
    assert.equal(info.playerResults?.[0]?.refresh,undefined);
  }
});

test('Player admission and automatic restoration keep the read budget and original PID through a slow peer',async t=>{
  const {api,db,runtime,projects}=fixture(t,true);
  const id=db.create({kind:'automation',mask:2,version:stamp(),token});
  const steps=[];
  // Model a 74.5 s status with a separate five-second main-thread read,
  // without sleeping or changing the real CLI or an Editor.
  let built=false;
  runtime.inspectEditors=api.services.inspectEditors;
  runtime.refreshState=async()=>[{...state,side:'right'}];
  t.mock.method(UnityCliClient.prototype,'request',async function(argv,{timeoutMs}){
    assert.equal(db.db.isTransaction,false);
    assert.deepEqual(argv,['status','--project-path',projects.right]);
    assert.ok(timeoutMs>=74525&&timeoutMs<=150000);
    assert.match(db.read(id).reason,built?/Restoring Player build.*status/:/Admitting Player build.*status/);
    steps.push('status');
    return {envelope:{data:{instances:[{role:'main',projectPath:projects.right,state:'ready',pid:71}]}}};
  });
  t.mock.method(UnityCliClient.prototype,'automation',async function(name,args,{timeoutMs}){
    assert.equal(name,'vm_auto_editor_state');
    assert.ok(timeoutMs>=5000&&timeoutMs<=30000);
    assert.match(db.read(id).reason,/Checking vm_auto_editor_state/);
    steps.push('state');
    return {result:{projectPath:this.projectPath,isPlaying:false,isPaused:false,isIdle:true,isCompiling:false,
      isUpdating:false,isChangingPlayMode:false,sceneDirty:false,activeScenePath:'Assets/Main.unity'}};
  });
  runtime.execute=async()=>{
    built=true;
    steps.push('build');
    db.sql('INSERT INTO player_results(id,side,observed,result,sites) VALUES(?,?,?,?,?)')
      .run(id,'right',Date.now(),'{"status":"succeeded"}','[]');
    return {code:0,output:'built'};
  };
  await api.work(db,id,token,{kind:'automation',mask:2,playerBuild:true},runtime);
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.deepEqual(steps,['status','state','build','status','state']);
});

for(const scenario of ['stable','wrong PID','wrong project','late','second probe'])
test('Player status budget stays on the original Editor: '+scenario,async t=>{
  const {api,projects}=fixture(t,true);
  let now=1000,reads=0;
  const projectPath=projects.right;
  t.mock.method(UnityCliClient.prototype,'request',async function(argv,{timeoutMs}){
    assert.deepEqual(argv,['status','--project-path',projectPath]);
    assert.equal(timeoutMs,reads===0?150000:75475);
    now+=scenario==='late'?180001:74525;
    reads++;
    return {envelope:{data:{instances:[{role:'main',projectPath:scenario==='wrong project'?projects.left:projectPath,
      state:'ready',pid:scenario==='wrong PID'?73:72}]}}};
  });
  const session=api.services.statusSession({recoveryUntil:now+180000},()=>now);
  t.after(()=>session.close());
  let stateReads=0;
  t.mock.method(UnityCliClient.prototype,'automation',async function(name,args,{timeoutMs}){
    assert.equal(name,'vm_auto_editor_state');
    assert.equal(timeoutMs,30000);
    stateReads++;
    return {result:{projectPath,isPlaying:false,isPaused:false,isIdle:true,isCompiling:false,
      isUpdating:false,isChangingPlayMode:false,sceneDirty:false,activeScenePath:'Assets/Main.unity'}};
  });
  const read=()=>api.services.inspectEditors(2,undefined,{session,before:[{side:'right',pid:72}]});
  if(['stable','second probe'].includes(scenario)){
    assert.equal((await read())[0].pid,72);
    if(scenario==='second probe')assert.equal((await read())[0].stable,true);
    assert.equal(stateReads,reads);
  }else{
    await assert.rejects(read(),/instance changed|Expected one bound Editor|recovery window expired/);
    assert.equal(stateReads,0);
  }
});

test('manual review of an exited Player build accepts slow discovery only for failed retirement',async t=>{
  const {db,id,api,resolve,automation}=await stoppedTest(t,{paired:false});
  db.sql("UPDATE jobs SET kind='automation' WHERE id=?").run(id);
  db.sql('INSERT INTO player_results(id,side,observed,result,sites) VALUES(?,?,?,?,?)')
    .run(id,'project',Date.now(),'{"status":"succeeded"}','[]');
  let probes=0;
  UnityCliClient.prototype.request.mock.mockImplementation(async function(argv,{timeoutMs}){
    assert.equal(db.db.isTransaction,false);
    assert.deepEqual(argv,['status','--project-path',this.projectPath]);
    assert.ok(timeoutMs>=74525&&timeoutMs<=150000);
    probes++;
    return {envelope:{data:{instances:[{role:'main',projectPath:this.projectPath,state:'ready',pid:71}]}}};
  });
  automation.mock.mockImplementation(async function(name){
    assert.equal(name,'vm_auto_editor_state');
    return {result:{projectPath:this.projectPath,isPlaying:false,isPaused:false,isIdle:true,isCompiling:false,
      isUpdating:false,isChangingPlayMode:false,sceneDirty:false,activeScenePath:'Assets/Main.unity'}};
  });
  assert.equal(await resolve(),0);
  assert.equal(probes,1);
  assert.equal(api.info(db,db.read(id)).state,'failed');
  assert.equal(db.result(id).output,'original receipt');
});

test('precompiled automation reports setting drift before dispatch without a spurious entry change',async t=>{
  const {api,db,runtime,projects}=fixture(t,true);
  const spec={kind:'automation',mask:2,build:2,file:import.meta.filename};
  const id=db.create({kind:spec.kind,mask:2,version:stamp(),token});
  let compiled=false;
  runtime.inspectEditors=async()=>[{...ready,side:'right',pid:5}];
  runtime.compile=async()=>{compiled=true;return {code:0,output:'compiled'};};
  runtime.execute=async()=>assert.fail('Changed inputs cannot be dispatched.');
  runtime.revision=(_,shared)=>{
    const root=projects.right;
    if(shared?.trace){
      shared.trace.entry=api.services.entryRevision(spec);
      shared.trace.roots=[root];
      shared.trace.files.set(path.join(root,'ProjectSettings','Options.asset'),{root,size:compiled?20:10});
    }
    return compiled?stamp('e'):stamp();
  };
  await api.work(db,id,token,spec,runtime);
  const info=api.info(db,db.read(id));
  assert.equal(info.state,'stale',info.reason);
  assert.deepEqual(info.inputChanges.changes,[{side:'right',path:'ProjectSettings/Options.asset',change:'size'}]);
});

const settingPath='ProjectSettings/Player.asset';
const setCommand='vm_pt_select_renderer';
const settingActions=()=>({automation:{scope:'right',file:'Run.mjs',settingsWrites:{
  [setCommand]:{scope:'right',file:settingPath,verify:({before,after,result})=>
    after==='api=12'&&before===(result.changed?'api=11':after)&&result.api===12}
}}});

for(const scenario of ['wrong side','path traversal','asset','asynchronous','verify','player','registered'])
test('settings registration: '+scenario,t=>{
  const actions=settingActions(),action=actions.automation;
  if(scenario==='wrong side')action.scope='left';
  if(scenario==='path traversal')action.settingsWrites[setCommand].file='ProjectSettings/../Player.asset';
  if(scenario==='asset')action.settingsWrites[setCommand].file='Assets/Player.asset';
  if(scenario==='verify')action.verify=true;
  if(scenario==='player')action.playerBuild=()=>true;
  const {api,projects}=fixture(t,true,{actions});
  t.mock.method(fs,'realpathSync',name=>name);
  const args=[setCommand,JSON.stringify({expectedProjectPath:projects.right,runAsJob:scenario==='asynchronous'})];
  const describe=()=>api.services.describe('automation',args);
  if(scenario!=='registered')return assert.throws(describe,/settings write/);
  const spec=describe();
  assert.deepEqual(spec.settingsWrite,{side:'right',file:settingPath,tool:setCommand});
  assert.equal(spec.mask,2);
  assert.equal(api.services.describe('automation',['vm_pt_other',args[1]]).settingsWrite,undefined);
  assert.match(api.services.obstacle(spec,[{...ready,side:'right',dirty:true}]),/unsaved/);
});

for(const scenario of ['expected','unchanged','unregistered','no native call','missing declaration','additional effects',
    'wrong command','failed command','different output','wrong value','false change','false no-op','same file extra key',
    'second setting','asset metadata','assembly','counter','domain','dirty','scene','before dispatch','failed process','truncated trace'])
test('settings native proof: '+scenario,async t=>{
  const {api,db,runtime,projects}=fixture(t,true,{actions:settingActions()});
  const root=projects.right,asset=path.join(root,settingPath),extra=path.join(root,'ProjectSettings','Other.asset');
  const meta=path.join(root,'Assets','Art.asset.meta');
  const spec={kind:'automation',mask:2,file:import.meta.filename,args:[setCommand,'{}']};
  if(scenario!=='unregistered')spec.settingsWrite={side:'right',file:settingPath,tool:setCommand};
  const initial=['unchanged','false change'].includes(scenario)?'api=12':'api=11';
  let current=initial,other,executed=false,dispatches=0;
  const read=fs.readFileSync;
  t.mock.method(fs,'readFileSync',(name,...args)=>name===asset?Buffer.from(current):read(name,...args));
  const open=fs.openSync,readFd=fs.readSync,statFd=fs.fstatSync,close=fs.closeSync;
  t.mock.method(fs,'openSync',(file,...args)=>file===asset||file===extra?file:open(file,...args));
  t.mock.method(fs,'readSync',(fd,buf,...args)=>fd===asset||fd===extra?
    Buffer.from(fd===asset?current:other===extra?'new=01':'old=01').copy(buf):readFd(fd,buf,...args));
  t.mock.method(fs,'fstatSync',(fd,...args)=>fd===asset||fd===extra?{size:6}:statFd(fd,...args));
  t.mock.method(fs,'closeSync',fd=>{if(fd!==asset&&fd!==extra)close(fd);});
  t.mock.method(fs,'opendirSync',dir=>{
    const list=[asset,extra,meta].filter(file=>path.dirname(file)===dir);
    return {closeSync(){},readSync(){
      const file=list.shift();
      if(file)return {name:path.basename(file),isDirectory:()=>false,isSymbolicLink:()=>false};
    }};
  });
  mockLstat(t,(file,...args)=>file.startsWith(root)?{isSymbolicLink:()=>false,isFile:()=>true,
    nlink:1n,size:6n,mode:420n,ino:1n,mtimeNs:1n,ctimeNs:file===other&&other===meta?2n:1n}:nativeLstat(file,...args));
  const id=db.create({kind:spec.kind,mask:2,version:api.services.revision(spec),token});
  runtime.revision=(s,shared)=>{
    if(shared?.trace&&scenario==='truncated trace')shared.trace.truncated=true;
    return api.services.revision(s,shared);
  };
  runtime.inspectEditors=async()=>[{...ready,pid:5,side:'right',
    scene:executed&&scenario==='scene'?'Moved':'Main',dirty:executed&&scenario==='dirty'}];
  runtime.refreshState=async()=>{
    if(scenario==='before dispatch')current='api=10';
    return [{...state,side:'right',imports:executed&&scenario==='counter'?4:3,domains:executed&&scenario==='domain'?2:1}];
  };
  runtime.assemblies=()=>executed&&scenario==='assembly'?stamp('d'):stamp();
  t.mock.method(process,'kill',(pid,signal)=>{assert.equal(signal,0);assert.ok([process.pid,5].includes(pid));return true;});
  const client=createUnityCliClient({projectPath:root,commandMode:'oneshot',executablePath:'test',spawnProcess:assert.fail});
  t.after(()=>client.close());
  const result={changed:!['unchanged','false no-op'].includes(scenario),api:scenario==='wrong value'?11:12};
  const sideEffects=['readsProjectState','writesProjectFiles'];
  if(scenario==='missing declaration')sideEffects.pop();
  if(scenario==='additional effects')sideEffects.push('writesAssets');
  t.mock.method(client,'command',async name=>{
    if(name==='vm_catalog_get')return {found:true,contract:{sideEffects}};
    assert.equal(name,'vm_automation_call');
    dispatches++;
    if(scenario==='failed command')return {ok:false,error:{code:'fail',message:'failed'}};
    return {ok:true,result};
  });
  runtime.execute=async()=>{
    executed=true;
    if(scenario!=='no native call'){
      await client.contract(setCommand);
      try{await api.nativeJob(()=>client.automation(scenario==='wrong command'?'vm_pt_other':setCommand),db,id,token);}
      catch(error){return {code:1,errors:error.message};}
    }
    current=scenario==='same file extra key'?'bad=12':'api=12';
    if(scenario==='second setting')other=extra;
    if(['asset metadata','truncated trace'].includes(scenario))other=meta;
    return {code:scenario==='failed process'?1:0,output:JSON.stringify(scenario==='different output'?{...result,extra:true}:result)+'\n'};
  };
  await api.work(db,id,token,spec,runtime);
  const info=api.info(db,db.read(id));
  const denied=['missing declaration','additional effects','wrong command'].includes(scenario);
  assert.equal(executed,scenario!=='before dispatch',info.reason);
  assert.equal(dispatches,denied||!executed||scenario==='no native call'?0:1,info.reason);
  const success=['expected','unchanged'].includes(scenario);
  assert.equal(info.state,success?'succeeded':denied||['failed command','false change'].includes(scenario)?'failed':'stale',info.reason);
  if(scenario!=='unregistered'&&executed)assert.equal(info.settingsWrite.verified,success);
  if(info.settingsWrite)assert.equal(JSON.stringify(info.settingsWrite).includes('api='),false);
  if(other)assert.match(info.reason,/other Editor inputs/);
  if(scenario==='asset metadata')assert.ok(info.inputChanges.changes.some(change=>change.path==='Assets/Art.asset.meta'));
  if(scenario==='unregistered')assert.equal(info.inputChanges.changes[0].change,'content');
  if(scenario==='before dispatch')assert.equal(info.inputChanges.stage,'before-test');
  assert.equal(db.read(id).requested,null);
});

for(const scenario of ['ok','setting','assembly','wrong Editor','registered output'])
test('Player dispatch preflight: '+scenario,async t=>{
  const {api,db,runtime,projects}=fixture(t,true);
  const root=projects.left,file=path.join(root,'ProjectSettings','Options.asset');
  const generated=path.join(root,'Assets','Build','Auto.xml'),assembly=path.join(root,'Library','ScriptAssemblies','A.dll');
  let changed=false,calls=0;
  t.mock.method(fs,'opendirSync',dir=>{
    const files=[file,generated].filter(name=>path.dirname(name)===dir);
    if(dir===path.join(root,'Assets'))files.push(path.join(root,'Assets','Build'));
    return {closeSync(){},readSync(){
      const entry=files.shift();
      if(entry)return {name:path.basename(entry),isDirectory:()=>entry===path.dirname(generated),isSymbolicLink:()=>false};
    }};
  });
  t.mock.method(fs,'readdirSync',()=>['A.dll']);
  mockLstat(t,(name,options)=>({isSymbolicLink:()=>false,isFile:()=>true,isDirectory:()=>false,
    ino:2n,ctimeNs:1n,size:options?.bigint?3n:3,mtimeNs:name===generated&&changed?3n:2n}));
  t.mock.method(fs,'openSync',name=>name);
  t.mock.method(fs,'readSync',(fd,target)=>{
    const altered=changed&&(scenario==='setting'&&fd===file||scenario==='assembly'&&fd===assembly);
    return Buffer.from(altered?'new':'old').copy(target);
  });
  t.mock.method(fs,'fstatSync',()=>({size:3}));
  t.mock.method(fs,'closeSync',()=>{});
  const spec={kind:'automation',mask:1,playerBuild:true,playerOutputs:['Assets/Build/Auto.xml']};
  const id=db.create({kind:spec.kind,mask:1,version:api.services.revision(spec),token});
  const previous=process.env.UNITY_QUEUE_TEST_INPUTS;
  const client=createUnityCliClient({projectPath:scenario==='wrong Editor'?projects.right:root,
    commandMode:'oneshot',executablePath:'test',spawnProcess:assert.fail});
  t.after(()=>{
    client.close();
    if(previous===undefined)delete process.env.UNITY_QUEUE_TEST_INPUTS;
    else process.env.UNITY_QUEUE_TEST_INPUTS=previous;
  });
  t.mock.method(client,'command',async name=>{assert.equal(name,'vm_automation_call');calls++;return {ok:true,result:{}};});
  t.mock.method(process,'kill',(_,signal)=>{assert.equal(signal,0);return true;});
  runtime.inspectEditors=async()=>[{...ready,side:'left'}];
  runtime.refreshState=async()=>[{...state,side:'left'}];
  runtime.revision=api.services.revision;
  runtime.assemblies=api.services.assemblies;
  runtime.execute=async(task,ticket,proof,child,budget)=>{
    process.env.UNITY_QUEUE_TEST_INPUTS=JSON.stringify({roots:[root],mask:1,...budget.guard});
    changed=true;
    try{await api.nativeJob(()=>client.automation('vm_auto_build_start'),db,id,token);}
    catch(error){
      assert.equal(error.code,'stale_test_inputs');
      // Even a save reverted by the time the adapter returns must leave a
      // durable pre-dispatch rejection, not a review of a nonexistent job.
      changed=false;
      return {code:1,errors:error.message};
    }
    return {code:0};
  };
  await api.work(db,id,token,spec,runtime);
  const info=api.info(db,db.read(id)),proceed=['ok','registered output'].includes(scenario);
  assert.equal(info.state,proceed?'succeeded':'stale',info.reason);
  assert.equal(calls,proceed?1:0);
  if(!proceed)assert.match(info.reason,/before native dispatch/);
  assert.equal(db.read(id).requested,null);
});

for(const scenario of ['live change','observer unavailable','observer error','brief change','interrupted'])
test('Player input warning: '+scenario,async t=>{
  const {api,db,runtime,projects}=fixture(t,true);
  const root=projects.left;
  const files=['ProjectSettings/Options.asset','ProjectSettings/Network.asset','ProjectSettings/Services.asset',
    'Assets/Settings/Volume.asset','Assets/Settings/Render.asset','Assets/Resources/Fonts/One.asset','Assets/Resources/Fonts/Two.asset'];
  const tracked=new Set(files.map(name=>path.join(root,name)));
  const events=new Map(),handles=[],stats=[];
  let changed=false,scans=0,closed=0;
  mockLstat(t,name=>{
    const file=tracked.has(name);
    if(file)stats.push(name);
    return {isSymbolicLink:()=>false,isDirectory:()=>!file,isFile:()=>file,ino:1n,ctimeNs:2n,
      size:file&&changed?33n:3n,mtimeNs:1n};
  });
  t.mock.method(fs,'watch',(folder,options,callback)=>{
    if(scenario==='observer unavailable')throw Error('no watcher');
    assert.equal(options.persistent,false);
    events.set(path.basename(folder),callback);
    const handle=new EventEmitter();
    handle.close=()=>closed++;
    handles.push(handle);
    return handle;
  });
  const id=db.create({kind:'automation',mask:1,version:stamp(),token});
  runtime.inspectEditors=async()=>[{...ready,side:'left'}];
  runtime.refreshState=async()=>[{...state,side:'left'}];
  runtime.revision=(_,shared)=>{
    scans++;
    if(shared?.trace){
      shared.trace.roots=[root];
      for(const name of tracked)shared.trace.files.set(name,{root,size:changed?33n:3n,mtime:1n,revision:'1\0'+'2\0'});
    }
    return changed?stamp('f'):stamp();
  };
  const active=Promise.withResolvers(),release=Promise.withResolvers();
  runtime.execute=()=>api.nativeJob(async()=>{
    active.resolve();
    await release.promise;
    return scenario==='interrupted'?{interrupted:true,code:null}:{code:0};
  },db,id,token);
  const work=api.work(db,id,token,{kind:'automation',mask:1,playerBuild:true},runtime);
  await Promise.race([active.promise,work.then(()=>assert.fail(db.read(id).reason))]);
  const status=()=>api.info(db,db.read(id)),out=[],errors=[];
  t.mock.method(console,'log',line=>out.push(JSON.parse(line)));
  t.mock.method(console,'error',(...args)=>errors.push(args.join(' ')));
  try{
    assert.equal(db.read(id).requested,'native');
    assert.equal(scans,1);
    if(scenario==='observer error')handles[0].emit('error',Error('unavailable'));
    changed=true;
    if(['observer error','observer unavailable'].includes(scenario)){
      assert.equal(status().playerInputWarning.partial,true);
      assert.deepEqual(status().playerInputWarning.changes,[]);
    }else if(scenario!=='interrupted'){
      const waiting=api.main(['wait',id,'5','--until-progress'],db);
      for(const name of [...files,...files,'Assets/Build/Generated.xml','ProjectSettings/../Assets/Other.cs']){
        const [folder,...parts]=name.split('/');
        events.get(folder)('change',parts.join(path.sep));
      }
      assert.equal(await waiting,3);
      assert.equal(out[0].waitReason,'player-input-change');
      const warning=status().playerInputWarning;
      assert.equal(warning.changes.length,7);
      assert.equal(warning.side,'left');
      assert.ok(warning.afterStartMs>=0);
      assert.equal(warning.partial,false);
      assert.deepEqual(warning.changes,files.map(path=>({path,change:'size'})));
      assert.equal(stats.length,7);
      assert.equal(scans,1);
      assert.equal(errors.filter(line=>line.includes('playerInputWarning')).length,1);
      assert.equal(api.info(db,{...db.read(id),owner:'other'}).playerInputWarning,undefined);
      if(scenario==='brief change')changed=false;
    }
    // A diagnostic neither retires the build nor prevents a disjoint job.
    assert.equal(db.read(id).requested,'native');
    assert.equal(db.read(id).state,'running');
    const peer=db.create({kind:'compile',mask:2,version:null,token,who:'other'});
    assert.ok(db.register(peer,token)&&db.claim(peer,token));
    assert.equal(JSON.stringify(api.info(db,db.read(peer))).includes('Fonts/One'),false);
    assert.equal(db.read(id).requested,'native');
  }finally{release.resolve();await work;}
  assert.equal(closed,handles.length);
  assert.equal(status().state,scenario==='interrupted'?'review':changed?'stale':'succeeded',status().reason);
  if(changed&&scenario!=='interrupted')assert.equal(status().inputChanges.count,7);
});

test('Player inputs bind ordinary assets and metadata but omit only exact registered outputs',t=>{
  const root=path.resolve('player-build-fixture'),assets=path.join(root,'Assets');
  const files=['Other.asset','Other.asset.meta','Generated.xml','Generated.xml.meta','Sibling.xml'];
  let changed,link;
  t.mock.method(fs,'opendirSync',dir=>{
    const list=dir===assets?[...files]:[];
    return {closeSync(){},readSync(){
      const name=list.shift();
      if(name)return {name,isSymbolicLink:()=>link===name,isDirectory:()=>false};
    }};
  });
  mockLstat(t,file=>({isSymbolicLink:()=>false,isFile:()=>true,ino:1n,ctimeNs:changed===path.basename(file)?2n:1n,
    mtimeNs:1n,size:90n}));
  const spec={playerBuild:true,playerOutputs:['Assets/Generated.xml','Assets/Generated.xml.meta']};
  const scan=()=>{const trace=inputTrace();return {trace,stamp:inputRevision([root],spec,{trace})};};
  const initial=scan();
  for(changed of files){
    const next=scan();
    const generated=changed.startsWith('Generated.');
    assert.equal(initial.stamp===next.stamp,generated,changed);
    const report=inputChanges({player:root},null,initial.trace,next.trace);
    assert.deepEqual(report.changes,generated?[]:[{side:'player',path:'Assets/'+changed,change:'file-identity'}]);
  }
  link='Generated.xml';
  assert.throws(scan,/Link in Editor inputs/);
});

for(const file of ['Assets/Code.cs','Assets/../escape.xml','Assets/*.bin','Assets/x.bin.meta.meta'])
test('Player output configuration rejects '+file,t=>{
  assert.throws(()=>fixture(t,true,{playerOutputs:[file]}),/output/i);
});

for(const scenario of ['reloading','compiler done','peer done','headroom','already building','native overlap','native restoring','high memory','limit','pending launch','cancel'])
test('single Editor Player admission: '+scenario,async t=>{
  const {api,db,runtime}=fixture(t,true);
  const peer=db.create({kind:'compile',mask:1,version:null,token,who:scenario.startsWith('native')?api.owner:'other'});
  assert.ok(db.register(peer,token)&&db.claim(peer,token));
  let now=Date.now();
  const player=scenario==='already building'||scenario.startsWith('native');
  if(player)assert.equal(playerAdmission(db,peer,token,now,3700*MiB).mode,'single');
  assert.ok(db.seal(peer,token)&&db.start(peer,token,stamp()));
  if(scenario.startsWith('native'))db.native(peer,token,true);
  if(!player)db.child(peer,null,{side:'left',phase:scenario==='reloading'||scenario==='compiler done'?'succeeded':'compiling',
    timing:{step:'pipeline_stopped',cliStatus:'completed',...(scenario==='compiler done'?{verifiedAt:now}:{})}});
  const id=db.create({kind:'automation',mask:2,version:stamp(),token});
  if(scenario==='pending launch')
    db.sql('INSERT INTO offline_starts(second,bytes) VALUES(?,?)').run(Math.floor(now/1000),800*MiB);
  const waits=[],dispatches=[];
  runtime.now=()=>now;
  runtime.freeBytes=()=>MiB*(scenario==='high memory'||scenario==='headroom'&&waits.length?7000:
    scenario.startsWith('native')?2048:scenario==='pending launch'?4500:scenario==='peer done'&&waits.length?2400:671);
  runtime.inspectEditors=async()=>[{...ready,side:'right',pid:5}];
  runtime.refreshState=async()=>[{...state,side:'right'}];
  runtime.pause=async ms=>{
    assert.equal(db.db.isTransaction,false);
    assert.equal(db.read(id).state,'waiting');
    assert.equal(db.window(id),undefined);
    assert.equal(ms,2000);
    assert.ok(waits.length<90);
    const admission=api.info(db,db.read(id)).playerAdmission;
    assert.equal(admission.mode,'waiting');
    if(!waits.length){
      assert.equal(admission.peer,db.read(peer).seq);
      if(scenario==='pending launch')assert.equal(admission.availableMiB,3700);
      // A paused peer does not reserve the waiting role. An unrelated
      // lightweight operation must finish before this wait is released.
      const light=db.create({kind:'probe',mask:2,version:null,token,who:'independent'});
      assert.ok(db.register(light,token)&&db.claim(light,token)&&db.start(light,token,null));
      db.complete(light,'succeeded',{code:0});
      assert.equal(db.read(light).state,'succeeded');
      assert.equal(db.read(peer).state,'running');
      if(scenario==='cancel')db.complete(id,'cancelled',{code:1},['waiting']);
      if(scenario==='peer done')db.complete(peer,'succeeded',{code:0});
    }
    if(scenario.startsWith('native')&&waits.length===10){
      assert.equal(admission.phase,'player-native');
      assert.equal(admission.limitMs,180000);
      db.native(peer,token,false);
      if(scenario==='native overlap')db.complete(peer,'succeeded',{code:0});
      else db.sql('INSERT INTO player_results(id,side,observed,result,sites) VALUES(?,?,?,?,?)').run(peer,'left',now,'{}','[]');
    }
    if(scenario==='native restoring'&&waits.length>10){
      assert.equal(admission.phase,'player-restoring');
      assert.equal(admission.elapsedMs,waits.length*2000);
    }
    waits.push(ms);
    now+=ms;
  };
  runtime.execute=async spec=>{
    dispatches.push(spec.mask);
    assert.equal(db.offlineBudget(1,2,500,16000*MiB,now).grant,0);
    return {code:0,output:'built'};
  };
  await api.work(db,id,token,{kind:'automation',mask:2,playerBuild:true},runtime);
  const row=db.read(id);
  assert.equal(row.state,scenario==='cancel'?'cancelled':'succeeded',row.reason);
  assert.deepEqual(dispatches,scenario==='cancel'?[]:[2]);
  const expected=['compiler done','high memory'].includes(scenario)?0:scenario==='headroom'?3:
    ['cancel','peer done'].includes(scenario)?1:scenario==='already building'?10:scenario==='native overlap'?11:90;
  assert.equal(waits.length,expected);
  const final=api.info(db,row).playerAdmission;
  if(expected===10||expected===90)assert.equal(final.mode,'bounded');
  if(scenario==='headroom')assert.equal(final.mode,'recovered');
  if(scenario==='high memory')assert.equal(final.mode,'parallel');
  if(player&&db.read(peer).state==='running')db.complete(peer,'succeeded',{code:0});
  if(player||scenario==='peer done')assert.ok(db.offlineBudget(1,2,500,16000*MiB,now).grant>0);
});

function listenerFixture(t,inspectHost=async()=>true,files,exclusive=false,actions,prepareTest){
  const f=fixture(t,true,{inspectHost,actions,prepareTest},files);
  const {api,db,runtime,create}=f;
  const scene='Assets/Listening.unity';
  const spec=api.services.describe(exclusive?'edit':'migration',['both','--idle-listener','right',scene]);
  const id=db.create({...spec,token,version:null}),other=create('compile','other');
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
    for(const mode of ['migration','edit'])assert.throws(()=>api.services.describe(mode,invalid));
  for(const flags of [args,[args[0],'--wait',...args.slice(1)],[...args,'--wait']]){
    const request=api.services.describe('edit',flags);
    assert.equal(request.exclusiveListener,true);
    assert.equal(request.kind,'migration');
    assert.equal(request.mask,3);
    assert.equal(request.offer,true);
    assert.equal(request.listener.scene,args[3]);
  }
  assert.throws(()=>api.services.describe('edit',[...args,'--repair-root','right','Assets/Src']));
});

test('a paired exclusive resource update stops and restores the idle host under one ticket without allowing shared writers',async t=>{
  const f=listenerFixture(t,undefined,undefined,true);
  const {db,id,runtime,calls}=f;
  const pause=runtime.pause;
  let held=false;
  runtime.pause=async()=>{
    if(db.read(id).state==='held'){
      held=true;
      assert.deepEqual(calls,['stop']);
      assert.equal(db.exclusiveListener(id),true);
      assert.equal(db.sharedMask(),0);
      for(const mask of [1,2,3]){
        assert.equal(db.writeBlocker(mask).id,id);
        assert.equal(db.create({kind:'write',mask,token,who:'third',version:null}),null);
      }
    }
    return pause();
  };
  await f.run();
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.equal(held,true);
  assert.deepEqual(calls,['stop','play']);
  assert.equal(db.sharedMask(),0);
  assert.equal(db.claim(f.other,token),true);
});

for(const exclusive of [false,true])for(const occupied of [false,true])
test('a replacement rechecks both saved Editors after manual confirmation and before borrowing a listener, exclusive = '+exclusive+', new session = '+occupied,async t=>{
  const f=listenerFixture(t,undefined,undefined,exclusive);
  const {api,db,id,spec,other,runtime,right,calls,events}=f;
  const refresh=runtime.refreshState;
  let reloads=0,changed=false;
  runtime.refreshState=async(...args)=>{
    const result=await refresh(...args);
    if(!reloads)changed=true;
    return result;
  };
  await api.work(db,id,token,spec,runtime,{
    changed:()=>changed?'updated.mjs':null,
    async reload(nonce,_,confirmation){
      assert.equal(++reloads,1);
      assert.equal(db.read(id).started,null);
      assert.deepEqual(calls,[]);
      assert.equal(db.claim(other,token),false);
      assert.equal(confirmation.length,2);
      assert.equal(db.listener(id),undefined);
      assert.equal(db.exclusiveListener(id),exclusive);
      if(occupied)right.idleHost=false;
      await api.work(db,id,token,spec,runtime,{nonce,confirmation,changed:()=>null});
    }
  });
  const row=db.read(id);
  assert.equal(reloads,1);
  assert.equal(row.state,occupied?'stale':'succeeded',row.reason);
  assert.deepEqual(events,occupied?['ready']:['ready','held']);
  assert.deepEqual(calls,occupied?[]:['stop','play']);
  assert.equal(right.playing,true);
  assert.equal(db.claim(other,token),true);
});

for(const scenario of ['same','scene','pid','dirty','contract','unsealed'])test('confirmed offer replacement verifies the original reservation and saved Editor before admission: '+scenario,async t=>{
  const {api,db,runtime,create}=fixture(t);
  const id=create('edit'),next=create('compile','another');
  db.register(next,token);
  const spec={kind:'edit',offer:true,mask:1};
  const editor={...ready,scene:'Assets/Main.unity',dirty:false};
  let changed=false,taken=0,admitted=0,inspections=0;
  runtime.inspectEditors=async()=>{inspections++;return [{...editor}];};
  runtime.pause=async()=>{
    const row=db.read(id);
    if(row.state==='ready'){
      assert.equal(++taken,1);
      db.take(id);
      changed=true;
    }else if(row.state==='held'){
      admitted++;
      assert.equal(db.claim(next,token),false);
      db.finishEdit(id,false);
    }else assert.fail('Unexpected wait in '+row.state);
  };
  await api.work(db,id,token,spec,runtime,{
    changed:()=>changed?'new-tools.mjs':null,
    async reload(nonce,_,confirmation){
      assert.equal(inspections,1);
      assert.equal(db.read(id).started,null);
      assert.equal(db.claim(next,token),false);
      assert.equal(confirmation[0].scene,editor.scene);
      if(scenario==='pid')editor.pid++;
      if(scenario==='scene')editor.scene='Assets/Other.unity';
      if(scenario==='dirty')editor.dirty=true;
      if(scenario==='unsealed')db.unseal(id);
      await api.work(db,id,token,spec,runtime,{nonce,confirmation,policyChanged:scenario==='contract',changed:()=>null});
    }
  });
  const row=db.read(id);
  assert.equal(taken,1);
  assert.equal(db.reloadInfo(id).generation,1);
  assert.equal(admitted,scenario==='same'?1:0);
  if(scenario==='same')assert.ok(inspections>=2);
  else assert.equal(row.started,null);
  // The existing PID check fails closed before the replay guard.
  assert.equal(row.state,scenario==='same'?'succeeded':scenario==='pid'?'failed':'stale',row.reason);
  if(scenario==='pid')assert.match(row.reason,/instance changed/);
  assert.equal(db.claim(next,token),true);
});

for(const mode of ['new build','up to date','prior error','no check','missing peer','outside window','other checkout','many'])
test('standalone compile history shows only intervening patch receipts, never a reuse verdict: '+mode,t=>{
  const {api,db,create}=fixture(t,true);
  const simulate=(id,start,phase='succeeded')=>db.sql('UPDATE jobs SET started=?,finished=?,state=?,code=? WHERE id=?')
    .run(start,start+10,phase,phase==='succeeded'?0:1,id);
  const build=(id,at,cliStatus,prior=false)=>{
    simulate(id,at,prior&&mode==='prior error'?'failed':'succeeded');
    for(const side of ['left','right']){
      db.sql('INSERT INTO editor_compilers(id,side,phase,started,finished,reason) VALUES(?,?,?,?,?,?)')
        .run(id,side,'succeeded',at,at+9,'');
      db.sql('INSERT INTO compiler_times(id,side,timing) VALUES(?,?,?)').run(id,side,JSON.stringify({
        cliStatus,exitToResultMs:2,verifiedAt:prior&&mode==='no check'?null:at+8,
        ...(prior&&mode==='missing peer'?{peerCheck:{step:'status'}}:{})}));
    }
  };
  const next=create('compile'),last=create('migration');
  build(last,100,'completed',true);
  for(let i=0;i<(mode==='many'?10:1);i++){
    const patch=create('patch','writer');
    simulate(patch,mode==='outside window'?50:120+20*i);
    db.sql('INSERT INTO patch_receipts VALUES(?,?,?)').run(patch,mode==='other checkout'?'elsewhere':api.Queue.projectBinding,
      JSON.stringify({files:['A.cs','B.CS','C.hlsl'].map(name=>({side:'left',path:'Assets/'+name}))}));
  }
  build(next,500,mode==='up to date'?'up_to_date':'completed');
  const [client,peer]=db.compilers(next);
  assert.equal(peer.timing.sinceCompile,undefined);
  assert.equal(!!client.timing.incremental,mode==='up to date');
  assert.equal(db.compilers(next,false)[0].timing.sinceCompile,undefined);
  const context=client.timing.sinceCompile;
  if(mode==='many'){
    assert.equal(context.truncated,true);
    assert.equal(context.patches.length,8);
    assert.equal(context.patches[0].seq,12);
  }else if(mode==='new build'||mode==='up to date'){
    assert.deepEqual(context,{previousSeq:2,patches:[{seq:3,files:3,csharp:2}]});
    assert.match(compilerDurations(client.timing),/patches-since-#2=#3/);
    assert.doesNotMatch(JSON.stringify(context),/writer|Assets/);
  }else assert.equal(context,undefined);
});

for(const mode of ['same','other side','new PID','no counters','imports','shader','settings','assemblies','scene',
  'failed test','intervening writer','new compile','no confirmation','new binding','previous release','current release'])
test('only Unity confirms incrementality and matching loaded fingerprints annotate adjacent tests: '+mode,async t=>{
  const {api,db,create,runtime}=fixture(t);
  let second=false,checks=0,scripts=0;
  const current=name=>second&&mode===name;
  runtime.revision=(spec,shared)=>{
    if(shared)shared.metadata=(current('settings')?'e':'a').repeat(64);
    return stamp(second?'c':'a',current('shader')?'d':'b'); // different test entries
  };
  runtime.manualRequested=()=>!current('no counters');
  runtime.refreshState=async()=>[{...state,imports:current('imports')?4:3}];
  runtime.assemblies=()=> (current('assemblies')?'d':'f').repeat(64);
  runtime.inspectEditors=async()=>[{...ready,dirty:false,pid:current('new PID')?5:4,
    scene:current('scene')?'Assets/Other.unity':'Assets/Main.unity'}];
  runtime.compile=async(mask,record)=>{
    checks++;
    record(null,{side:'project',phase:'succeeded',timing:{cliStatus:second&&!current('new compile')?'up_to_date':'completed',
      cliStartedAt:10,cliExitedAt:20,exitToResultMs:2,verifiedAt:current('no confirmation')?null:30}});
    return {code:0,output:'compiled'};
  };
  runtime.execute=async()=>{scripts++;return {code:!second&&mode==='failed test'?1:0};};
  const run=async id=>api.work(db,id,token,{kind:'script',mask:1,build:1,test:true},runtime);
  const first=create('script'),next=create('script');
  await run(first);
  assert.equal(db.read(first).state,mode==='failed test'?'failed':'succeeded');
  if(mode==='new binding')db.sql("UPDATE test_entries SET context=json_remove(context,'$.binding') WHERE id=?").run(first);
  if(mode==='previous release')db.sql('UPDATE test_reports SET released=1,plan=? WHERE id=?').run('{"side":"peer"}',first);
  if(mode==='intervening writer'||mode==='other side'){
    const insert=db.create({kind:'patch',mask:1,who:'other',token,version:null});
    db.sql("UPDATE jobs SET state='succeeded',mask=?,started=?,finished=? WHERE id=?")
      .run(mode==='other side'?2:1,Date.now(),Date.now(),insert);
  }
  second=true;
  await run(next);
  assert.equal(db.read(next).state,'succeeded',db.read(next).reason);
  if(mode==='current release')db.sql('UPDATE test_reports SET released=1,plan=? WHERE id=?').run('{"side":"peer"}',next);
  const {timing}=api.info(db,db.read(next)).compilers[0];
  assert.equal(!!timing.incremental,mode!=='new compile');
  const match=mode==='same'||mode==='other side';
  assert.equal(timing.incremental?.sameLoadAs,match?db.read(first).seq:undefined);
  assert.equal(/same-load=#/.test(compilerDurations(timing)),match);
  assert.equal(checks,2);
  assert.equal(scripts,2);
});

for(const scenario of ['fresh','incomplete','expired','changed-at-exit'])test('reuse only a recent confirmed domain snapshot for immediate test entry: '+scenario,async t=>{
  const {api,db,runtime,create}=fixture(t,true);
  const id=create('script'),calls=[];
  let clock=0,ran=false;
  runtime.now=()=>clock;
  runtime.compile=async(mask,child,budget)=>{
    assert.equal(mask,1);
    budget.onCompiled('left',{record(){},domain:async()=>({snapshot:{...state,side:'left',manual:scenario!=='incomplete'}})});
    if(scenario==='expired'){
      await new Promise(resolve=>setImmediate(resolve));
      clock+=10000;
    }
    return {code:0,output:'ok'};
  };
  runtime.refreshState=async mask=>{
    calls.push(mask);
    return [{...state,side:'left',imports:ran&&scenario==='changed-at-exit'?4:3},
      {...state,side:'right'}].filter((_,i)=>mask&(1<<i));
  };
  runtime.execute=async()=>{ran=true;return {code:0,output:'ok'};};
  await api.work(db,id,token,{kind:'script',mask:3,test:true,build:1},runtime);
  const row=db.read(id);
  assert.equal(row.state,scenario==='changed-at-exit'?'stale':'succeeded',row.reason);
  assert.equal(ran,true);
  assert.deepEqual(calls,scenario==='fresh'||scenario==='changed-at-exit'?[2,3]:[3,3]);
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

for(const mode of ['ok','both','waiting','other owner','wrong id','rollback','expired request','expired migration',
  'worker exited','not published','compiling','review','exclusive','requires other side','sealed edit','no confirmation'])
test('an owner exchanges an undispatched edit only in a live migration source window: '+mode,async t=>{
  const {db,api}=fixture(t,true);
  const migration=db.create({kind:'migration',mask:mode==='requires other side'?1:3,token,who:'migrator',
    version:null,exclusiveListener:mode==='exclusive'});
  const mask=['both','requires other side'].includes(mode)?3:1;
  const edit=db.create({kind:'edit',mask,token,version:null,who:mode==='other owner'?'peer':api.owner});
  const next=db.create({kind:'compile',mask:3,token,version:null,who:'reader'});
  for(const id of [migration,edit,next])assert.ok(db.register(id,token));
  assert.ok(db.claim(migration,token));
  assert.ok(db.seal(migration,token));
  assert.ok(db.start(migration,token,null));
  if(mode!=='not published')db.publish(migration,token,'manual');
  if(mode==='expired request')db.sql('UPDATE jobs SET created=? WHERE id=?').run(Date.now()-3600001,edit);
  if(mode==='expired migration')db.sql('UPDATE edit_holds SET reviewAt=? WHERE id=?').run(Date.now()-1,migration);
  if(mode==='worker exited')db.sql('UPDATE jobs SET pid=NULL WHERE id=?').run(migration);
  if(mode==='compiling')db.requestMigration(migration,'checkpoint','migrator');
  if(mode==='review')db.complete(migration,'review',{reason:'review'},['held']);
  if(mode==='waiting')db.sql("UPDATE jobs SET state='waiting' WHERE id=?").run(edit);
  if(mode==='sealed edit')db.sql('INSERT INTO refresh_windows(id) VALUES(?)').run(edit);
  assert.equal(db.claim(edit,token),false);
  const prior=db.read(edit),view=api.info(db,prior),output=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  if(mode==='rollback')db.db.exec("CREATE TRIGGER broken BEFORE INSERT ON jobs WHEN new.kind='write' BEGIN SELECT RAISE(ABORT,'insertion failed'); END;");
  const command=['source-only',edit,mode==='wrong id'?next:migration];
  if(mode!=='no confirmation')command.push('--verified');
  if(!['ok','both','waiting'].includes(mode)){
    await assert.rejects(api.main(command,db),mode==='rollback'?/insertion failed/:/Source window|another conversation|--verified/);
    assert.deepEqual(db.read(edit),prior);
    assert.equal(db.writer(3),undefined);
    if(!['wrong id','no confirmation','rollback'].includes(mode))assert.equal(view.sourceWindow,undefined);
    return;
  }
  assert.equal(view.sourceWindow.command,command.join(' '));
  assert.equal(await api.main(command,db),0);
  const batch=output[0];
  assert.equal(batch.replacedEdit,edit);
  assert.equal(batch.kind,'write');
  assert.equal(batch.state,'held');
  assert.equal(db.read(batch.id).mask,mask);
  assert.equal(db.read(edit).state,'cancelled');
  assert.equal(db.claim(edit,token),false);
  assert.equal(db.read(migration).state,'held');
  assert.equal(db.claim(next,token),false);
  db.requestMigration(migration,'checkpoint','migrator');
  assert.equal(db.blocker(db.read(migration)).id,batch.id);
  assert.equal(db.create({kind:'write',mask,token,who:'another',version:null}),null);
  assert.equal(db.releaseWrite(batch.id),mask);
  assert.equal(db.writer(3),undefined);
  db.resumeMigration(migration,token,{code:1,reason:'errors',output:'still failing'});
  assert.equal(db.claim(next,token),false);
  db.requestMigration(migration,'final','migrator');
  db.complete(migration,'succeeded',{code:0});
  assert.equal(db.claim(next,token),true);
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

const followSpec={kind:'script',test:true,mask:3,build:1,allowHost:true};
const follow=(db,spec=followSpec,who)=>db.create({...spec,who,token,version:null,followFinish:true});

for(const [scope,latest] of [['auto'],['both'],['left'],['left',true],['left','edit']])
test('finish CLI keeps the paired manifest and declared verification policy: '+scope+(latest==='edit'?' latest without loan':latest?' latest':''),async t=>{
  const flags=latest?['--accept-listener','latest']:[];
  const {db,api,id,other,root,right,run,runtime,projects}=listenerFixture(t,undefined,undefined,false,{
    script:{allowHost:()=>true},census:{file:'combined.mjs',test:true,verify:true,allowHost:()=>true}
  });
  if(latest==='edit')right.playing=right.idleHost=false;
  if(scope==='left'&&!latest)await fileCommand(db,projects,api.owner,['claim','both','Assets/Old.cs']);
  const file=path.join(root,'Tools','combined.mjs'),relative='Tools/combined.mjs';
  for(const [name,mock] of [['realpathSync',file],['statSync',{size:3}],['readFileSync',Buffer.from('abc')]]){
    const real=fs[name];
    t.mock.method(fs,name,(p,...args)=>p===file?mock:real(p,...args));
  }
  t.mock.method(fs,'opendirSync',()=>({readSync(){return null;},closeSync(){}}));
  t.mock.getter(process,'stdin',()=>({async *[Symbol.asyncIterator](){
    yield Buffer.from(JSON.stringify(['left','right'].map(side=>({side,path:'Assets/Old.cs',absent:true}))));
  }}));
  const child=process.getBuiltinModule('node:child_process'),{syncBuiltinESMExports}=process.getBuiltinModule('node:module');
  const logs=[],warnings=[],launches=[];
  t.mock.method(console,'log',value=>logs.push(JSON.parse(value)));
  t.mock.method(console,'error',(...items)=>warnings.push(items.join(' ')));
  const spawner=t.mock.method(child,'spawn',(exe,argv,{env})=>{
    launches.push({id:argv.at(-1),token:env.UNITY_QUEUE_PROOF,request:JSON.parse(env.UNITY_QUEUE_WORK)});
    const proc=new EventEmitter();
    proc.unref=()=>{};
    queueMicrotask(()=>proc.emit('spawn'));
    return proc;
  });
  const pause=runtime.pause;
  runtime.pause=async()=>{
    if(db.read(id).state!=='held')return pause();
    if(latest)db.sql("UPDATE jobs SET kind='census' WHERE id=?").run(other);
    if(scope==='left'&&!latest){
      const task=api.services.describe('edit',['both','--idle-listener','right',right.scene]);
      db.create({...task,who:'other-pair',token,version:null});
    }
    await api.main(['finish',id,'compile','--submit-verify',scope,'--follow-latest',...flags,'script',relative],db);
    if(scope==='auto'){
      await assert.rejects(api.main(['submit','verify','auto','--follow-latest',id,'census','impact-stress'],db),error=>{
        assert.match(error.message,new RegExp('submit verify left --follow-latest '+id));
        assert.match(error.message,new RegExp('submit verify both --follow-latest '+id));
        assert.match(error.message,/JSON manifest on stdin/);
        assert.match(error.message,/Do not repeat finish/);
        assert.equal(launches.length,1);
        return true;
      });
      await api.main(['submit','verify','left','census','impact-stress'],db);
      await assert.rejects(api.main(['submit','verify','left','--after',id,'census','impact-stress'],db),/already queued/);
      await assert.rejects(api.main(['submit','verify','left','--after',other,'census','unrelated'],db),/active finish/);
    }
  };
  runtime.onTransition=async action=>{
    if(scope==='auto'&&action==='play'){
      await api.main(['submit','verify','left','--after',id,'census','another-case'],db);
      assert.equal(launches.length,3);
      for(const ticket of launches)assert.equal(db.verification(ticket.id).versions,null);
    }
  };
  runtime.assemblies=()=> 'd'.repeat(64);
  runtime.revision=api.services.revision;
  runtime.compile=async(mask,record)=>{
    for(const side of ['left','right'])record(null,{side,phase:'succeeded',timing:{verifiedAt:50,exitToResultMs:1}});
    return {code:0,output:'ok'};
  };
  syncBuiltinESMExports();
  try{
    await run();
    assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
    assert.equal(spawner.mock.callCount(),scope==='auto'?3:1);
    const [launch,...siblings]=launches;
    assert.equal(db.blocker(db.read(launch.id)).id,other);
    const {after,followLatest}=logs[0];
    assert.equal(followLatest.latestEditors,after.latestEditors);
    assert.equal(followLatest.exactEditors,after.exactEditors);
    assert.equal(followLatest.preview,undefined);
    if(latest==='edit'){
      assert.deepEqual(followLatest.listenerRequest,{value:'latest',via:'finish',resolution:'no-borrowed-listener'});
      assert.equal(followLatest.exactFromSeq,1);
      assert.equal(followLatest.exactEditors,'right');
      assert.equal(after.listenerDependency,undefined);
      assert.equal(await api.main(['status',launch.id],db),0);
      assert.deepEqual(logs.at(-1).followLatest,followLatest);
      assert.match(warnings.join(' '),/borrowed no listener/);
    }else if(latest){
      assert.equal(launches.length,1);
      assert.deepEqual(followLatest.exactWriters,[]);
      assert.equal(followLatest.exactFromSeq,1);
      assert.equal(followLatest.exactEditors,'right');
      assert.deepEqual(followLatest.listenerRequest,{value:'latest',via:'finish',resolution:'no-intervening-writer'});
      assert.match(followLatest.summary,/--accept-listener latest.*no intervening right writer.*#1/);
      assert.equal(after.listenerDependency.version,'exact');
      assert.equal(after.listenerDependency.migrationSeq,undefined);
      assert.equal(api.dispatchSpec(launch.request.kind,launch.request.args).acceptListener,'latest');
      assert.equal(await api.main(['status',launch.id],db),0);
      assert.deepEqual(logs.at(-1).followLatest,followLatest);
      assert.match(warnings.join(' '),/--accept-listener latest.*no intervening/);
      // A pre-upgrade ticket has the same pin but cannot prove which option was used.
      db.sql('DELETE FROM verification_listener_requests WHERE id=?').run(launch.id);
      const historical=api.info(db,db.read(launch.id)).followLatest;
      assert.equal(historical.listenerRequest.value,'unrecorded');
      assert.equal(historical.exactFromSeq,1);
      assert.match(historical.summary,/No intervening right writer/);
      assert.doesNotMatch(historical.summary,/--accept-listener latest found/);
    }else if(scope==='left'){
      assert.deepEqual(followLatest.listenerRequest,{value:'original',via:'finish',resolution:'original-finish'});
      assert.deepEqual(followLatest.exactWriters,[3]);
      assert.deepEqual(logs[0].fileNotice.risks.files.map(c=>c.tests),[
        [{seq:4,worktree:'same'}],[{seq:4,worktree:'same'}]]);
      assert.doesNotMatch(warnings.join(' '),/Registered file check|#4 same/);
      assert.equal(followLatest.exactFromSeq,1);
      assert.match(followLatest.summary,/Only left can follow.*right listener.*#1.*#3.*entire test even if all protected paths match/);
      assert.deepEqual(followLatest.selectListener,['accept-listener',launch.id,'3']);
      assert.ok(warnings.join(' ').includes(followLatest.selectListener.join(' ')));
      assert.ok(Object.keys(logs[0]).indexOf('followLatest')<Object.keys(logs[0]).indexOf('after'));
      await api.main(followLatest.selectListener,db);
      assert.equal(logs.at(-1).followLatest.exactFromSeq,3);
      assert.deepEqual(logs.at(-1).followLatest.listenerRequest,
        {value:3,via:'accept-listener',resolution:'selected-migration'});
      assert.equal(logs.at(-1).followLatest.selectListener,undefined);
      assert.doesNotMatch(logs.at(-1).followLatest.summary,/not selected|invalidate/);
      assert.equal(db.read(launch.id).seq,4);
    }
    assert.equal(after.id,id);
    assert.equal(after.protectedFiles,2);
    assert.equal(after.latestEditors,scope==='both'?'both':'left');
    assert.deepEqual(launch.request.args,[scope,'--follow-latest',id,...flags,'script',relative]);
    if(scope==='both'){
      assert.match(warnings.join(' '),/restores right in Play Mode/);
      assert.equal(after.listenerDependency,undefined);
    }else if(latest!=='edit'){
      assert.equal(after.listenerDependency.mode,scope==='auto'?'auto':'explicit');
      assert.doesNotMatch(warnings.join(' '),/Exact only on|restores right in Play Mode/);
    }
    if(scope==='auto'||latest==='edit'){
      const spec=api.dispatchSpec(launch.request.kind,launch.request.args);
      if(latest==='edit')assert.equal(spec.acceptListener,'latest');
      db.cancel(other,'other');
      const calls=[];
      await api.work(db,launch.id,launch.token,spec,{...runtime,
        compile:async mask=>{calls.push(mask);return {code:0,output:'ok'};},
        execute:async task=>{assert.equal(right.playing,latest!=='edit');calls.push(task.mask);return {code:0};}});
      const row=db.read(launch.id);
      assert.equal(row.state,'succeeded',row.reason);
      assert.deepEqual(calls,[1,3]);
      if(latest==='edit')return;
      await assert.rejects(api.main(['submit','verify','left','--after',id,'census','too-late'],db),/active finish/);
      assert.equal(launches.length,3);
      for(const [index,ticket] of siblings.entries()){
        const task=api.dispatchSpec(ticket.request.kind,ticket.request.args);
        assert.equal(api.info(db,db.read(ticket.id)).after.mode,'exact');
        assert.equal(db.verification(ticket.id).id,id);
        assert.deepEqual(db.verification(ticket.id).versions,db.verification(launch.id).versions);
        assert.equal(db.verification(ticket.id).listener.reuse,undefined);
        await api.work(db,ticket.id,ticket.token,task,{...runtime,
          compile:async mask=>{calls.push(mask);return {code:0,output:'up to date'};},
          execute:async current=>{
            assert.equal(right.playing,true);
            calls.push(current.args[0]);
            return {code:index===0?1:0,output:current.args[0]};
          }});
        const result=db.read(ticket.id);
        assert.equal(result.state,index===0?'failed':'succeeded',result.reason);
        assert.equal(db.result(ticket.id).output,task.args[0]);
      }
      assert.deepEqual(calls,[1,3,1,'impact-stress',1,'another-case']);
    }
  }finally{spawner.mock.restore();syncBuiltinESMExports();}
});

for(const mode of ['finish','append','auto','exact drift','receipt lost','guard lost','plan only'])
test('latest with no borrowed listener preserves the original build and manifest: '+mode,async t=>{
  const trial={file:'trial.mjs',test:true,verify:true,allowHost:()=>true};
  const {api,db,id,other,run,right,runtime,calls}=listenerFixture(t,undefined,undefined,false,{trial});
  right.playing=right.idleHost=false;
  const writer=db.create({kind:'patch',mask:3,who:'next',token,version:null});
  const original=stamp(),changed=stamp('c','d'),automatic=mode==='auto',build=automatic?3:1;
  const request={...followSpec,build,latest:id,acceptListener:'latest',...(automatic?{autoListener:true}:{})};
  const guard={mask:build,versions:{left:original,right:original},files:Array.from({length:26},(_,i)=>({
    side:i<17?'left':'right',path:'Assets/Removed'+i+'.cs',hash:null,meta:null}))};
  const output=[],work=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  t.mock.method(fs,'realpathSync',file=>file);
  let child;
  const pause=runtime.pause;
  runtime.pause=async()=>{
    if(db.read(id).state!=='held')return pause();
    assert.equal(db.listener(id),undefined);
    const plan=async value=>{
      const count=()=>db.sql('SELECT total_changes() AS n').get().n;
      const before=count();
      await api.main(['plan','verify',automatic?'auto':'left','--follow-latest',id,'--accept-listener',value,'trial'],db);
      assert.equal(count(),before);
      return output.pop().followLatest;
    };
    const preview=await plan('latest');
    assert.equal(preview.blocked,undefined);
    assert.equal(preview.listenerRequest.resolution,'no-borrowed-listener');
    assert.equal(preview.latestEditors,automatic?'both':'left');
    assert.equal(preview.exactEditors,automatic?undefined:'right');
    const submit=opts=>follow(db,{...request,guard,finishWith:id,...opts});
    if(mode==='plan only'){
      assert.equal((await plan('3')).blocked,true);
      assert.throws(()=>submit({acceptListener:3}),/borrowed no listener/);
      assert.throws(()=>submit({guard:{...guard,files:guard.files.slice(0,17)}}),/protected source.*right/);
      assert.throws(()=>submit({guard:{...guard,files:guard.files.map(f=>({...f,hashOnly:f.side==='right'}))}}),/protected source.*right/);
      assert.equal(db.read(id).state,'held');
      assert.equal(db.list().length,3);
      return pause();
    }
    if(mode==='append')db.requestMigration(id,'final');
    child=submit(mode==='append'?{finishWith:undefined}:{});
    const view=api.info(db,db.read(child));
    assert.equal(view.after.protectedFiles,26);
    assert.equal(view.after.listenerDependency,undefined);
    assert.deepEqual(view.followLatest.listenerRequest,{value:'latest',via:mode==='append'?'verify':'finish',resolution:'no-borrowed-listener'});
    assert.equal(view.followLatest.exactFromSeq,automatic?undefined:1);
    assert.deepEqual(view.followLatest.exactWriters,automatic?[]:[3]);
    if(!automatic)assert.match(view.followLatest.summary,/borrowed no listener.*right inputs.*exactly.*#3/);
    assert.equal(view.followLatest.selectListener,undefined);
    assert.equal(db.sql('SELECT count(*) n FROM listener_choices').get().n,0);
  };
  await run();
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  if(mode==='plan only')return;
  assert.equal(db.blocker(db.read(child)).id,other);
  db.cancel(other,'other');
  assert.equal(db.blocker(db.read(child)).id,writer);
  db.cancel(writer,'next');
  if(mode==='receipt lost')db.sql('DELETE FROM verification_without_listener WHERE id=?').run(child);
  if(mode==='guard lost')db.sql("UPDATE verification_policies SET guard=json_remove(guard,'$.versions.right') WHERE id=?").run(child);
  await api.work(db,child,token,request,{...runtime,
    revision:spec=>spec.kind==='compile'&&spec.mask===2&&mode==='exact drift'?changed:original,
    compile:async mask=>{work.push(mask);return {code:0,output:'ok'};},
    execute:async()=>{work.push('test');return {code:0};}});
  const row=db.read(child);
  assert.deepEqual(calls,[]);
  if(['exact drift','receipt lost','guard lost'].includes(mode)){
    assert.equal(row.state,'stale',row.reason);
    assert.match(row.reason,mode==='exact drift'?/right inputs changed/:/no-listener receipt/);
    assert.deepEqual(work,[]);
  }else{
    assert.equal(row.state,'succeeded',row.reason);
    assert.deepEqual(work,[build,'test']);
  }
});

test('follow-latest plans use the active finish, never reserve a candidate or skip a later writer',async t=>{
  const trial={file:'trial.mjs',test:true,verify:true,allowHost:()=>true};
  const {api,db,runtime,id,spec,run}=listenerFixture(t,undefined,undefined,false,{trial});
  const plans=[],pause=runtime.pause;
  t.mock.method(console,'log',value=>plans.push(JSON.parse(value)));
  t.mock.method(fs,'realpathSync',file=>file);
  t.mock.getter(process,'stdin',()=>assert.fail('planning must not read a manifest'));
  const plan=async(parent,scope,...args)=>{
    const changes=()=>db.sql('SELECT total_changes() AS n').get().n;
    const before=changes();
    await api.main(['plan','verify',scope,'--follow-latest',parent,...args,'trial'],db);
    assert.equal(changes(),before);
    return plans.at(-1).followLatest;
  };
  const add=task=>db.create({...task,token,version:null,who:'another-'+task.kind});
  runtime.pause=async()=>{
    if(db.read(id).state!=='held')return pause();
    const empty=await plan(id,'left','--accept-listener','latest');
    assert.equal(empty.exactFromSeq,1);
    assert.deepEqual(empty.listenerRequest,{value:'latest',via:'plan',resolution:'no-intervening-writer'});
    assert.deepEqual(empty.exactWriters,[]);
    const writer=add({...spec,exclusiveListener:true});
    const unowned=await plan(writer,'left');
    assert.equal(unowned.finishSeq,undefined);
    assert.match(unowned.summary,/No matching active finish/);
    for(const scope of ['left','auto']){
      const a=await plan(id,scope);
      assert.equal(a.preview,true);
      assert.equal(a.assumesProtectedSources,true);
      assert.deepEqual([a.latestEditors,a.exactEditors,a.exactFromSeq,a.listenerCandidateSeq],['left','right',1,3]);
      assert.deepEqual(a.exactWriters,[3]);
      assert.match(a.summary,/Only left can follow.*right listener.*#1.*#3.*invalidate.*--accept-listener latest/);
      assert.equal(a.selectListener,undefined);
      const b=await plan(id,scope,'--accept-listener','latest');
      assert.equal(b.latestEditors,'left');
      assert.equal(b.exactFromSeq,3);
      assert.match(b.summary,/Requires verified restoration by #3/);
      assert.doesNotMatch(JSON.stringify(b),/Listening.unity|another|not selected/);
    }
    const all=await plan(id,'both','--require-all');
    assert.equal(all.latestEditors,'both');
    assert.equal(all.exactEditors,undefined);
    assert.match(all.summary,/leave Play/);
    add({kind:'patch',mask:2});
    const late=await plan(id,'left');
    assert.deepEqual(late.exactWriters,[3,4]);
    assert.equal(late.listenerCandidateSeq,undefined);
    const blocked=await plan(id,'left','--accept-listener','latest');
    assert.equal(blocked.blocked,true);
    assert.match(blocked.summary,/Last right writer #4/);
    await pause();
    assert.deepEqual(await plan(id,'left'),late);
  };
  await run();
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.equal((await plan(id,'left')).finishSeq,undefined);
});

test('a queued follow-latest receipt withdraws the selection command on cancellation or preparation',async t=>{
  const {api,db,id,spec,runtime,run}=listenerFixture(t);
  const writer=db.create({...spec,who:'other-pair',token,version:null});
  const guard={mask:1,versions:{left:stamp(),right:stamp()},files:['left','right'].map(side=>
    ({side,path:'Assets/Retired.cs',hash:null,meta:null}))};
  let child;
  const pause=runtime.pause;
  runtime.pause=async()=>{
    if(db.read(id).state!=='held')return pause();
    child=follow(db,{...followSpec,latest:id,finishWith:id,guard,trackPreparation:true});
  };
  await run();
  const read=()=>api.info(db,db.read(child));
  assert.deepEqual(read().followLatest.selectListener,['accept-listener',child,'3']);
  db.sql("UPDATE test_preparations SET began=?,issues='[]' WHERE id=?").run(Date.now(),child);
  assert.equal(read().followLatest.selectListener,undefined);
  db.sql('UPDATE test_preparations SET began=NULL WHERE id=?').run(child);
  db.cancel(writer,'other-pair');
  const {after,followLatest}=read();
  assert.equal(followLatest.listenerCandidateSeq,3);
  assert.equal(followLatest.exactFromSeq,1);
  assert.equal(followLatest.selectListener,undefined);
  assert.doesNotMatch(after.warning,/accept-listener/);
  assert.equal(db.verification(child).listener.choice,undefined);
});

test('auto is restricted to a paired listener-aware verification bound to finish',async t=>{
  const trial={file:'trial.mjs',verify:true,test:true,allowHost:()=>true};
  const {api,db}=fixture(t,true,{inspectHost:async()=>true,actions:{trial,
    editOnly:{...trial,allowHost:()=>false},single:{...trial,scope:'left'}}});
  t.mock.method(fs,'realpathSync',file=>file);
  const spec=api.services.describe('verify',['auto','trial']);
  assert.equal(spec.autoListener,true);
  assert.equal(spec.mask,3);
  for(const args of [['single'],['editOnly'],['--follow-latest','11111111-2222-3333-4444-555555555555','--require-all','trial']])
    assert.throws(()=>api.services.describe('verify',['auto',...args]),/auto/);
  await assert.rejects(api.main(['submit','verify','auto','trial'],db),/finish/);
  assert.equal(db.list().length,0);
});

test('Play notices require a declared action role and an existing failure for opt-in avoidance',async t=>{
  const trial={file:'trial.mjs',verify:true,test:true,scope:'left'};
  const {api,db}=fixture(t,true,{actions:{trial:{...trial,play:'left'},bad:{...trial,play:'right'},edit:trial}});
  t.mock.method(fs,'realpathSync',file=>file);
  const verify=(...args)=>api.services.describe('verify',['both',...args]);
  assert.throws(()=>verify('bad'),/tested role/);
  for(const seq of ['0','1.5','+1','1234567890123456','--invalid'])
    assert.throws(()=>verify('--unless-repeat',seq,'trial'),/sequence/);
  const spec=verify('--unless-repeat','12','trial','x');
  assert.equal(spec.mask,3);
  assert.equal(spec.playMask,1);
  assert.equal(spec.unlessRepeat,12);
  assert.deepEqual(spec.args,['x']);
  const id='11111111-2222-3333-4444-555555555555';
  assert.equal(verify('--unless-repeat','12','--follow-latest',id,'trial').latest,id);
  await assert.rejects(api.main(['submit','verify','both','--unless-repeat','12','trial'],db),/No submission/);
  assert.equal(db.list().length,0);
});

test('listener selection requires explicit follow-latest, a paired listener-aware test and a sequence or latest',t=>{
  const trial={file:'trial.mjs',verify:true,test:true,allowHost:()=>true};
  const {api}=fixture(t,true,{inspectHost:async()=>true,actions:{
    trial,local:{...trial,scope:'left'},edit:{...trial,allowHost:()=>false}}});
  t.mock.method(fs,'realpathSync',file=>file);
  const id='11111111-2222-3333-4444-555555555555',flag='--accept-listener';
  const parse=(...args)=>api.services.describe('verify',args);
  for(const scope of ['auto','left']){
    const selected=parse(scope,'--follow-latest',id,flag,'42','trial','sample');
    assert.equal(selected.acceptListener,42);
    assert.equal(parse(scope,'--follow-latest',id,flag,'latest','trial').acceptListener,'latest');
    assert.deepEqual(selected.args,['sample']);
  }
  for(const arg of ['0','-1','#2','1.0','00','1e2','1234567890123456'])
    assert.throws(()=>parse('left','--follow-latest',id,flag,arg,'trial'),/sequence/);
  for(const args of [['left',flag,'42','trial'],['both','--follow-latest',id,'--require-all',flag,'42','trial'],
    ['both','--follow-latest',id,flag,'42','trial'],['left','--follow-latest',id,flag,'42','local'],
    ['left','--follow-latest',id,flag,'42','edit']])assert.throws(()=>parse(...args));
});

async function sharedInputFixture(t,{db,api,files,projects,writer,mode,stamp}){
  const file='Assets/Shared.cs',meta='guid: source',commit='1'.repeat(40);
  // Larger than the combined line inventory. Only the accepted row differs
  // from the original owner's worktree, which includes a prior insertion.
  const original=Buffer.from(Array.from({length:3200},(_,i)=>'// row '+(i+1)+'\n').join(''));
  const before='// local insert\r\n'+original.toString().replaceAll('\n','\r\n');
  const anchored=mode.startsWith('split anchor'),retroactive=['split anchor existing','split anchor pending'].includes(mode);
  const remap=mode.includes(' remap');
  const selection=anchored?'900,after:1532+2,after:1581-1':'1532';
  const writeAt=remap?(anchored?'901,after:1533+2,after:1582-1':'1533'):selection;
  const applied=remap?'901,after:1533+2,after:1584-1':'900,after:1532+2,after:1583-1';
  const prefix=remap?'// owner work before finish\r\n':'';
  const after=anchored?before.replace('// row 899\r','// separate change\r')
    .replace('// row 1532\r','// new first\r\n// new second\r\n// row 1532\r')
    .replace('// row 1581\r\n',''):before.replace('// row 1531\r','// separate change\r');
  const hash=s=>createHash('sha256').update(s).digest('hex');
  const readFile=fs.readFileSync;
  t.mock.method(fs,'readFileSync',(p,...args)=>{
    if(!files.has(p))return readFile(p,...args);
    assert.equal(db.db.isTransaction,false);
    return Buffer.from(files.get(p));
  });
  const base=createHash('sha1').update('blob '+original.length+'\0').update(original).digest('hex');
  const command=(side,who,...args)=>sectionCommand(db,projects,who,args,{read:async()=>{
    assert.equal(db.db.isTransaction,false);
    return {base,mode:'100644',commit,binding:hash(side),original,bytes:Buffer.from(files.get(path.join(projects[side],file))),meta:hash(meta)};
  }});
  const entries=[],sections={};
  for(const [side,root] of Object.entries(projects)){
    const full=path.join(root,file);
    entries.push({side,path:file});
    files.set(full,before);
    files.set(full+'.meta',meta);
    db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,?,?)').run(side,file.toLowerCase(),file,api.owner,'task',null,Date.now()+600000);
    if(retroactive)continue;
    const proposed=await command(side,writer,'propose',side,file,selection,'--tag','filter');
    assert.equal(proposed.route,'split');
    sections[side]=proposed.id;
    if(!mode.endsWith(' late'))await command(side,api.owner,'accept',proposed.id);
    if(remap&&!mode.endsWith(' gap'))files.set(full,prefix+before);
  }
  const guard=captureManifest(projects,{left:1,right:2},3,1,entries,()=>stamp);
  assert.ok(Buffer.byteLength(JSON.stringify(guard))<1024);
  return {guard,sections,file,selection:writeAt,approved:selection,applied,anchored,remap,async replace(){
    for(const [side,root] of Object.entries(projects)){
      const full=path.join(root,file);
      if(mode.endsWith(' late')){
        // Restore the proposal before accepting, then remap onto the exact guard.
        // Only the approval time distinguishes this from a valid remap.
        if(remap)files.set(full,before);
        await command(side,api.owner,'accept',sections[side]);
      }
      if(remap){
        files.set(full,prefix+before);
        const report=await command(side,writer,'recheck',sections[side]);
        assert.deepEqual(report.conflicts,[]);
        assert.equal(report.checked[0].selection,writeAt);
      }
      files.set(full,prefix+after);
      if(retroactive){
        sections[side]=(await command(side,writer,'propose',side,file,applied,'--tag','filter','--existing')).id;
        if(mode==='split anchor pending')continue;
        await command(side,api.owner,'accept',sections[side]);
      }
      if(mode.endsWith(' unreviewed')&&side==='right')continue;
      const result=await command(side,writer,'review',sections[side]);
      assert.equal(result.state,'reviewed');
      if(side==='right'){
        if(mode.endsWith(' outside'))files.set(full,after+'// new change\n');
        if(mode.endsWith(' meta'))files.set(full+'.meta','guid: other');
        if(mode.endsWith(' closed'))await command(side,writer,'close',sections[side]);
        if(mode.endsWith(' identity'))db.sql("UPDATE section_registrations SET identity='replaced' WHERE side=?").run(side);
        if(mode==='split anchor wrong offset')db.sql("UPDATE file_sections SET body=json_set(body,'$.approval.anchoredChange.ranges[1].oldStart',40) WHERE id=?").run(sections[side]);
      }
    }
  }};
}

for(const mode of ['latest','original','auto','exclusive','two writers','decline','lost proof','peer unverified',
  'entry drift','source drift','assembly drift','another listener','meta','late meta','expired','unrelated turn','single guard',
  'proof replaced','lost consent','different project','same input','rollback','lost receipt'])
test('listener replacement during offline preparation needs the original owner and one current proof: '+mode,async t=>{
  const files=new Map(),original=stamp(),current=stamp('a','c'),assembly='c'.repeat(64);
  let dirty=true,child,writer,seq,left=original,rightVersion=original,confirmations=0,starts=0,builds=0;
  const hook={
    check:()=>dirty?{ready:false,issues:[{side:'left',product:'Renderer',reason:'inputs-changed'}]}:true,
    async prepare(){
      assert.equal(db.window(child),undefined);
      assert.equal(db.read(child).requested,'preparing');
      for(let i=0;i<(mode==='two writers'?2:1);i++){
        const paired=mode==='exclusive'?api.services.describe('edit',['both','--idle-listener','right',right.scene]):spec;
        writer=db.create({...paired,token,version:null,who:'other'});
        seq=db.read(writer).seq;
        assert.ok(seq>db.read(child).seq);
        db.sql('UPDATE jobs SET owner=? WHERE id=?').run(api.owner,writer);
        await api.work(db,writer,token,paired,{...runtime,
          pause:async()=>{
            const row=db.read(writer);
            if(row.state==='ready')db.take(writer);
            else if(row.state==='held'){
              left=rightVersion=mode==='same input'?original:mode==='two writers'&&!i?stamp('a','e'):current;
              db.requestMigration(writer,'final');
            }else assert.fail(row.reason);
          },
          listenerClient:()=>({
            async automation(name,{action}){return {polling:{command:'read',arguments:{action}}};},
            async poll({arguments:{action}}){
              right.playing=right.idleHost=action==='play';
              return {status:'succeeded'};
            },
            close(){}
          })
        });
        db.sql('UPDATE jobs SET owner=? WHERE id=?').run('other',writer);
        assert.equal(db.read(writer).state,'succeeded',db.read(writer).reason);
      }
      if(mode==='unrelated turn')db.sql('UPDATE jobs SET started=created-10000 WHERE id=?').run(writer);
      if(mode==='different project')db.sql("UPDATE listener_plans SET binding='other' WHERE id=?").run(id);
      if(mode==='rollback')rightVersion=original;
      if(mode==='another listener')db.sql('DELETE FROM listener_origins').run();
      if(mode==='meta')files.set(meta,'other');
      if(mode==='source drift')rightVersion=stamp('b','a');
      dirty=false;
    }
  };
  const {api,db,id,other,run,spec,right,runtime,projects}=listenerFixture(t,undefined,files,false,undefined,hook);
  const meta=path.join(projects.right,'Assets','Retired.cs.meta');
  const guard={mask:1,versions:{left:original,right:original},files:['left','right'].map(side=>
    ({side,path:'Assets/Retired.cs',hash:null,meta:null}))};
  if(mode==='single guard'){guard.files.pop();delete guard.versions.right;}
  const request={...followSpec,latest:id,...(mode==='auto'?{autoListener:true}:{}),
    ...(['original','single guard'].includes(mode)?{}:{acceptListener:'latest'})};
  const pause=runtime.pause;
  runtime.pause=async()=>{
    if(db.read(id).state!=='held')return pause();
    child=follow(db,{...request,guard,finishWith:id,trackPreparation:true});
  };
  runtime.revision=task=>task.kind==='migration'?null:task.kind==='compile'?(task.mask===1?left:rightVersion):original;
  runtime.assemblies=()=>mode==='assembly drift'&&!dirty?'e'.repeat(64):assembly;
  runtime.compile=async(mask,record)=>{
    assert.equal(mask,3);
    for(const side of ['left','right']){
      const incomplete=writer&&mode==='peer unverified'&&side==='left';
      record(null,{side,phase:'succeeded',timing:{...(!incomplete?{verifiedAt:50}:{}),exitToResultMs:1}});
    }
    return {code:0,output:'paired'};
  };
  t.mock.method(console,'log',()=>{});
  await run();
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  db.cancel(other,'other');
  const position=db.read(child).seq;
  assert.match(api.info(db,db.read(child)).followLatest.summary,/offline preparation/);
  await api.work(db,child,token,request,{...runtime,
    pause:async()=>{
      assert.equal(++confirmations,1);
      const row=db.read(child),review=api.info(db,row).inputReview;
      assert.equal(row.requested,'input-review',row.reason);
      assert.equal(db.window(child),undefined);
      assert.equal(builds+starts,0);
      assert.equal(api.info(db,{...row,owner:'other'}).inputReview,undefined);
      assert.equal(review.listener.seq,seq);
      assert.equal(review.listener.id,writer);
      assert.equal(review.listener.version,current);
      assert.equal(review.listener.assemblies,assembly);
      assert.equal(review.listener.requested,request.acceptListener??'original');
      assert.deepEqual(review.files,[]);
      db.sql("UPDATE jobs SET owner='another' WHERE id=?").run(child);
      await assert.rejects(api.main(review.confirm,db),/another conversation/);
      db.sql('UPDATE jobs SET owner=? WHERE id=?').run(api.owner,child);
      assert.equal(db.verification(child).listener.choice,undefined);
      const otherWork=db.create({kind:'compile',who:'neighbour',token,mask:3,version:null});
      db.register(otherWork,token);
      assert.ok(db.claim(otherWork,token));
      db.start(otherWork,token,null);
      db.complete(otherWork,'succeeded',{code:0});
      await assert.rejects(api.main(['review-inputs',child,'7'.repeat(64),'--verified'],db),/No matching/);
      if(mode==='expired'){
        t.mock.method(Date,'now',()=>review.deadline+1);
        await assert.rejects(api.main(review.confirm,db),/No matching/);
        return;
      }
      if(mode==='late meta'||mode==='lost proof'){
        if(mode==='late meta')files.set(meta,'other');
        else db.sql('DELETE FROM listener_builds WHERE id=?').run(writer);
        await assert.rejects(api.main(review.confirm,db),/changed again/);
        assert.equal(db.verification(child).listener.choice,undefined);
      }
      if(['lost proof','late meta','decline'].includes(mode))return void db.cancel(child);
      await api.main(review.confirm,db);
      assert.equal(db.read(child).seq,position);
      const link=db.verification(child,true);
      assert.equal(link.listener.choice.id,writer);
      assert.equal(link.listener.request.via,'preparation-review');
      assert.equal(link.allowed,1);
      assert.deepEqual(link.guard,guard);
      if(mode==='entry drift')rightVersion=stamp('a','d');
      if(mode==='lost receipt')db.sql('DELETE FROM verification_input_reviews WHERE id=?').run(child);
      if(mode==='lost consent')db.sql('DELETE FROM verification_listener_requests WHERE id=?').run(child);
      if(mode==='proof replaced'){
        rightVersion=stamp('b','d');
        db.sql('UPDATE listener_builds SET version=? WHERE id=?').run(rightVersion,writer);
      }
    },
    compile:async mask=>{assert.equal(mask,1);builds++;return {code:0,output:'peer'};},
    execute:async task=>{assert.equal(task.build,1);starts++;return {code:0};}
  });
  const row=db.read(child),ok=['original','latest','auto','exclusive','two writers','same input'].includes(mode);
  const cancelled=['lost proof','late meta','decline'].includes(mode);
  assert.equal(row.state,ok?'succeeded':cancelled?'cancelled':'stale',row.reason);
  const reviewed=ok&&mode!=='same input'||cancelled||['expired','entry drift','lost receipt','lost consent','proof replaced'].includes(mode);
  assert.equal(confirmations,Number(reviewed),row.reason);
  assert.equal(builds,Number(ok));
  assert.equal(starts,Number(ok));
});

for(const mode of ['explicit','auto','during wait','after restore','unchanged policy','no proof','unverified peer',
  'protected','metadata','third revision','old revision','different scene','different pid','origin','edit','busy',
  'assembly','entry assembly','entry origin','entry manual','cancelled','parked','invalid selection','binding',
  'history','missing late proof','old worker','latest','auto latest','exclusive latest','explicit exclusive','choose latest',
  'exclusive cancelled','exclusive metadata','exclusive DLL','exclusive no proof','lost selection',
  'latest tail','latest tail no proof',
  'split latest','split late','split unreviewed','split outside','split meta','split closed','split identity',
  'split remap','split anchor remap','split anchor remap gap','split anchor remap late',
  'split anchor latest','split anchor existing','split anchor pending','split anchor unreviewed','split anchor outside','split anchor meta',
  'split anchor identity','split anchor closed','split anchor late','split anchor wrong offset',
  'split changed after','split missing proof','split no choice','split DLL','split version','split revoke'])
test('nominated listener migration keeps FIFO, two-sided protection and one exact build: '+mode,async t=>{
  const files=new Map(),{api,db,id,other,run,spec,right,runtime,projects,calls}=listenerFixture(t,undefined,files);
  const exclusive=mode.includes('exclusive');
  const job=exclusive?api.services.describe('edit',['both','--idle-listener','right',right.scene]):spec;
  const writer='another',next=db.create({...job,token,version:null,who:writer}),seq=db.read(next).seq;
  const tail=mode.startsWith('latest tail')&&db.create({...spec,token,version:null,who:'last'});
  const selected=tail?db.read(tail).seq:seq;
  const original=stamp(),revision=stamp('a','c'),newer=stamp('a','d');
  const split=mode.startsWith('split ')?await sharedInputFixture(t,{api,db,files,projects,writer,mode,stamp:original}):null;
  const guard=split?.guard??{mask:1,versions:{left:original,right:original},files:['left','right'].map(side=>
    ({side,path:'Assets/Retired.cs',hash:null,meta:null}))};
  const early=!['during wait','after restore','unchanged policy','invalid selection','missing late proof','choose latest','split no choice'].includes(mode);
  const automatic=mode.includes('latest')||mode==='lost selection'||exclusive&&mode!=='explicit exclusive';
  const request={...followSpec,latest:id,...(mode==='auto'||mode==='auto latest'?{autoListener:true}:{}),
    ...(early?{acceptListener:automatic?'latest':seq}:{})};
  let child,position,drift=false;
  const output=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  const choose=()=>api.main(['accept-listener',child,String(seq)],db);
  const compiled=async(mask,record)=>{
    assert.equal(mask,3);
    assert.equal(right.playing,false);
    for(const side of ['left','right']){
      const incomplete=mode==='unverified peer'&&side==='left';
      record(null,{side,phase:'succeeded',timing:{...(!incomplete?{verifiedAt:50}:{}),exitToResultMs:1}});
    }
    return {code:0,output:'paired'};
  };
  runtime.compile=compiled;
  runtime.assemblies=(mask,parts)=>{
    if(mask===3&&parts?.size){
      if(mode==='entry assembly')drift=true;
      parts.values().next().value.assemblies=(drift?'f':'c').repeat(64);
    }
    return (drift?'f':'c').repeat(64);
  };
  const pause=runtime.pause;
  runtime.pause=async()=>{
    if(db.read(id).state!=='held')return pause();
    const create=options=>follow(db,{...request,guard,finishWith:id,...options});
    if(mode==='invalid selection'){
      for(const bad of [{acceptListener:seq,guard:{...guard,files:[guard.files[0]]}},
        {acceptListener:seq,guard:{...guard,files:[guard.files[0],{...guard.files[1],hashOnly:true}]}},
        {acceptListener:seq,allowHost:false},{acceptListener:seq,build:3},{acceptListener:db.read(other).seq},
        {acceptListener:seq+1},{acceptListener:db.read(id).seq}]){
        assert.throws(()=>create(bad),/protected source|paired migration/);
        assert.equal(db.read(id).state,'held');
      }
    }
    child=create();
    position=db.read(child).seq;
    const after=api.info(db,db.read(child)).after;
    assert.equal(after.listenerDependency.version,early?'migration':'exact');
    assert.equal(after.listenerDependency.latestCandidateAtSubmit,selected);
    const writerInfo=after.writersAtSubmit.find(w=>w.seq===seq);
    assert.equal(writerInfo.plannedListener,'right');
    assert.equal(writerInfo.exclusiveListener,exclusive);
    if(!early)assert.ok(after.warning.includes('accept-listener <own verification id> '+seq));
    if(early)assert.equal(after.listenerDependency.migrationSeq,selected);
    else assert.match(after.warning,/accept-listener/);
  };
  await run();
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.equal(db.blocker(db.read(next)).id,other);
  assert.equal(db.blocker(db.read(child)).id,early?(tail||next):other);
  db.cancel(other,'other');
  if(tail)db.cancel(tail,'last');
  assert.equal(db.blocker(db.read(child)).id,next);
  if(mode==='invalid selection'){
    assert.throws(()=>db.acceptListener(child,seq,writer),/another conversation/);
    await assert.rejects(api.main(['accept-listener',child,String(seq),'extra'],db),/Use accept-listener/);
    await choose();
    await assert.rejects(choose(),/already selected/);
    return;
  }
  if(mode==='parked'){
    db.register(next,token);
    assert.ok(db.claim(next,token));
    assert.ok(db.park(next,token,'external Play'));
    db.register(child,token);
    assert.equal(db.claim(child,token),false);
    const free=db.create({kind:'compile',mask:1,who:'independent',token,version:null});
    db.register(free,token);
    assert.equal(db.claim(free,token),true);
    assert.equal(db.blocker(db.read(child)).id,free);
    return;
  }
  if(mode==='during wait')await choose();
  if(mode==='choose latest')await api.main(['accept-listener',child,'latest'],db);
  if(mode.endsWith('cancelled'))db.cancel(next,writer);
  else{
    if(mode==='different pid')right.pid++;
    if(mode==='different scene')right.scene='Assets/Another.unity';
    const second={...job,listener:{...job.listener,scene:right.scene}};
    if(['old worker','missing late proof','split missing proof'].includes(mode))db.captureListener=()=>{};
    // Stand in for the other worker's process-local identity only while it
    // runs the migration. All enrollment and admission use distinct owners.
    db.sql('UPDATE jobs SET owner=? WHERE id=?').run(api.owner,next);
    await api.work(db,next,token,second,{...runtime,
      revision:item=>item.kind==='migration'?null:revision,
      assemblies:()=>{if(mode.endsWith('no proof'))throw Error('unreadable DLL');return 'c'.repeat(64);},
      pause:async()=>{
        if(db.read(next).state==='ready')db.take(next);
        else if(db.read(next).state==='held'){
          if(exclusive)assert.equal(db.sharedMask(),0);
          if(split)await split.replace();
          db.requestMigration(next,'final');
        }
        else assert.fail('Unexpected second wait: '+db.read(next).reason);
      },
      listenerClient:()=>({
        async automation(name,{action}){
          assert.equal(db.read(next).requested,'native');
          assert.equal(db.read(child).state,'queued');
          assert.equal(db.verification(child).listener.choice?.confirmed??false,false);
          calls.push(action);
          return {polling:{command:'read',arguments:{action}}};
        },
        async poll({arguments:{action}}){
          right.playing=right.idleHost=action==='play';
          return {status:'succeeded'};
        },
        close(){}
      })
    });
    db.sql('UPDATE jobs SET owner=? WHERE id=?').run(writer,next);
    assert.equal(db.read(next).state,'succeeded',db.read(next).reason);
  }
  if(mode==='after restore'){
    assert.deepEqual(api.info(db,db.read(child)).followLatest.selectListener,['accept-listener',child,String(seq)]);
    await choose();
  }
  if(mode==='missing late proof'){
    const info=api.info(db,db.read(child));
    assert.equal(info.followLatest.listenerCandidateSeq,seq);
    assert.equal(info.followLatest.selectListener,undefined);
    assert.doesNotMatch(info.after.warning,/accept-listener/);
    await assert.rejects(choose(),/Original verification unchanged/);
    assert.equal(db.verification(child).listener.choice,undefined);
  }
  if(mode==='history'){
    for(let i=0;i<70;i++)db.cancel(db.create({kind:'compile',mask:1,token,version:null}));
    assert.throws(()=>db.read(other),/expired/);
    assert.equal(db.listener(id).stage,'restored');
    assert.equal(db.listener(next).stage,'restored');
    assert.equal(db.verification(child).listener.choice.confirmed,true);
  }
  if(output.length)assert.equal(output[0].seq,position);
  assert.equal(db.read(child).seq,position);
  assert.deepEqual(db.verification(child,true).guard,guard);
  assert.equal(db.verification(child).versions.right,original);
  if(mode==='lost selection'){
    db.sql('DELETE FROM listener_choices WHERE id=?').run(child);
    const info=api.info(db,db.read(child)).followLatest;
    assert.equal(info.listenerRequest.resolution,'missing-selection');
    assert.equal(info.selectListener,undefined);
    assert.notEqual(info.exactFromSeq,seq);
  }
  if(split?.anchored){
    const prior=db.read(child);
    await assert.rejects(api.main(['inspect-inputs',next],db),/another conversation/);
    await api.main(['inspect-inputs',child],db);
    const inspection=output.at(-1);
    assert.equal(inspection.seq,position);
    assert.equal(inspection.advisory,true);
    assert.equal(inspection.result,['split anchor latest','split anchor remap'].includes(mode)?'review-candidate':'blocked');
    assert.doesNotMatch(JSON.stringify(inspection),/local insert|separate change|new second|--verified/);
    if(mode==='split anchor latest'){
      assert.ok(inspection.files.every(f=>f.section.selection===split.selection&&f.section.appliedSelection===split.applied));
      assert.equal(inspection.files[1].section.listenerSeq,seq);
    }
    if(mode==='split anchor unreviewed')assert.equal(inspection.files[1].reason,'awaiting-section-review');
    if(mode==='split anchor existing')assert.ok(inspection.files.every(f=>!f.section));
    if(mode==='split anchor pending')assert.ok(inspection.files.every(f=>!f.section&&
      f.reason==='existing-without-preapproval'&&f.sections[0].existing&&f.sections[0].state==='pending'));
    assert.deepEqual(db.read(child),prior);
    assert.deepEqual(db.verification(child,true).guard,guard);
    assert.equal(db.inputReview(child),undefined);
  }
  if(mode==='protected'||mode.endsWith('metadata'))files.set(path.join(projects.right,'Assets','Retired.cs'+(mode.endsWith('metadata')?'.meta':'')),'new');
  if(mode==='origin')db.sql('DELETE FROM listener_origins').run();
  if(mode==='binding')db.sql("UPDATE listener_builds SET binding='another pair'").run();
  if(mode==='edit')right.playing=right.idleHost=false;
  if(mode==='busy')right.idleHost=false;
  if(mode==='assembly'||mode==='exclusive DLL'||mode==='split DLL')drift=true;
  const builds=[];
  let tests=0,inspections=0,reviews=0;
  await api.work(db,child,token,request,{...runtime,
    inspectEditors:(...args)=>{inspections++;return runtime.inspectEditors(...args);},
    pause:async()=>{
      if(split){
        assert.equal(++reviews,1);
        assert.equal(db.read(child).state,'waiting');
        assert.equal(db.read(child).requested,'input-review');
        assert.equal(db.window(child),undefined);
        const review=api.info(db,db.read(child)).inputReview;
        assert.equal(review.files.length,2);
        assert.ok(review.files.every(f=>f.section.id===split.sections[f.side]&&f.section.selection===split.selection&&f.section.writerSeq===seq));
        if(split.remap)assert.ok(review.files.every(f=>f.section.originalSelection===split.approved));
        if(split.anchored)for(const {section} of review.files){
          assert.equal(section.appliedSelection,split.applied);
          const shift=Number(split.remap);
          assert.deepEqual(section.ranges,[
            {oldStart:900+shift,oldCount:1,newStart:900+shift,newCount:1},
            {oldStart:1533+shift,oldCount:0,newStart:1533+shift,newCount:2},
            {oldStart:1582+shift,oldCount:1,newStart:1584+shift,newCount:0}]);
        }
        assert.equal(review.files[0].section.listenerSeq,undefined);
        assert.equal(review.files[1].section.listenerSeq,seq);
        assert.doesNotMatch(JSON.stringify(review),/local insert|separate change/);
        assert.deepEqual(builds,[]);
        if(mode==='split revoke'){
          db.sql('DELETE FROM file_sections WHERE id=?').run(split.sections.right);
          await assert.rejects(api.main(review.confirm,db),/changed again/);
          assert.deepEqual(db.verification(child,true).guard,guard);
          db.cancel(child);
          return;
        }
        await api.main(review.confirm,db);
        assert.equal(db.read(child).seq,position);
        assert.equal(db.verification(child).allowed,1);
        assert.equal(db.verification(child).listener.choice.seq,seq);
        if(mode==='split changed after')files.set(path.join(projects.left,split.file),'new drift');
        return;
      }
      assert.equal(mode,'busy');
      assert.equal(db.read(child).state,'waiting');
      assert.equal(db.window(child),undefined);
      db.cancel(child);
    },
    revision:job=>job.kind!=='compile'?original:job.mask===1?newer:
      mode==='third revision'||mode==='split version'?newer:mode==='old revision'?original:revision,
    manualRequested:()=>mode!=='entry manual',
    compile:async mask=>{
      builds.push(mask);
      assert.equal(right.playing,true);
      assert.equal(mask,1);
      assert.throws(()=>db.acceptListener(child,seq),/queued/);
      if(mode==='entry origin')db.sql('DELETE FROM listener_origins').run();
      return {code:0,output:'peer'};
    },
    execute:async task=>{
      tests++;
      assert.equal(task.build,1);
      return {code:0};
    }
  });
  const ok=['explicit','auto','during wait','after restore','history','latest','auto latest','exclusive latest',
    'explicit exclusive','choose latest','split latest','split anchor latest','split remap','split anchor remap','latest tail'].includes(mode),row=db.read(child);
  if(split)assert.equal(reviews,Number(['split latest','split anchor latest','split remap','split anchor remap','split changed after','split revoke'].includes(mode)),row.reason);
  if(['cancelled','no proof','old worker','unverified peer','binding','different scene','different pid',
    'exclusive no proof','latest tail no proof','lost selection'].includes(mode))
    assert.equal(inspections,0);
  if(mode==='exclusive cancelled'){
    assert.equal(inspections,1);
    assert.match(row.reason,/right inputs changed since migration #1/);
    assert.equal(api.info(db,row).followLatest.exactFromSeq,db.read(id).seq);
  }
  if(mode==='latest tail'){
    assert.equal(api.info(db,row).followLatest.exactFromSeq,seq);
    assert.deepEqual(api.info(db,row).followLatest.cancelledBeforeStart,[selected]);
  }
  assert.equal(row.state,ok?'succeeded':mode==='busy'||mode==='split revoke'?'cancelled':'stale',row.reason);
  assert.deepEqual(builds,ok||mode.startsWith('entry ')?[1]:[]);
  assert.equal(tests,Number(ok));
  assert.deepEqual(calls,mode.endsWith('cancelled')?['stop','play']:['stop','play','stop','play']);
  if(mode==='unchanged policy'){
    assert.match(row.reason,/right inputs changed since finish.*Protected manifest matched.*Original listener is exact/);
    assert.ok(row.reason.includes('Candidate #'+seq+' was not selected'));
    assert.match(row.reason,/--follow-latest --accept-listener latest/);
    const info=api.info(db,row);
    assert.doesNotMatch(info.after.warning,/accept-listener <own verification id>/);
    assert.equal(info.followLatest.selectListener,undefined);
    assert.equal(api.info(db,{...row,owner:'other'}).followLatest,undefined);
    assert.deepEqual(info.inputChanges,{stage:'admission',categories:['sources'],count:null,changes:[],truncated:true,
      scope:{side:'right',reference:'finish',seq:db.read(id).seq,decision:'original-listener',compile:'left',
        latest:'left',manifestMatched:true,protectedFiles:1,candidateAtSubmit:seq}});
    assert.equal(info.protectedChanges,undefined);
    assert.equal(info.entryChange,undefined);
    assert.equal(api.info(db,row,false).inputChanges,undefined);
    assert.equal(api.info(db,{...row,owner:'other'}).inputChanges,undefined);
  }
  if(mode==='third revision'){
    const {scope}=api.info(db,row).inputChanges;
    assert.equal(scope.decision,'selected-listener');
    assert.equal(scope.seq,seq);
    assert.equal(scope.candidateAtSubmit,undefined);
  }
  if(mode==='protected'||mode==='metadata'){
    const info=api.info(db,row);
    assert.equal(info.inputChanges,undefined);
    assert.match(info.protectedChanges[0].files[0].path,/Retired\.cs/);
    assert.doesNotMatch(row.reason,/manifest matched/i);
  }
  if(ok){
    const {after}=api.info(db,row);
    assert.equal(after.listenerDependency.assemblyProof,true);
    assert.equal(after.listenerDependency.migrationSeq,seq);
    assert.equal(after.adoptedEditors,'left');
    assert.equal(after.exactEditors,'right');
    assert.equal(after.latestEditors,'left');
  }
});

for(const mode of ['unchanged','peer patch','late cancellation','multiple','automatic','explicit pin','started',
  'wrong binding','unknown writer','host edit','lost build','origin changed','moved assembly','protected change',
  'peer unverified','host stamp','entry changed'])
test('cancelled listener candidate can use only a proven original restoration: '+mode,async t=>{
  const files=new Map(),{api,db,id,other,run,spec,right,runtime,projects,calls}=listenerFixture(t,undefined,files);
  const add=(who,task)=>db.create({...task,who,token,version:null});
  const peer=mode==='peer patch';
  const patch=peer&&add('patcher',{kind:'patch',mask:1});
  const extra=mode==='multiple'?add('extra',spec):mode==='unknown writer'?add('extra',{kind:'edit',mask:2}):null;
  const candidate=add('later',spec),seq=db.read(candidate).seq;
  const request={...followSpec,latest:id,acceptListener:mode==='explicit pin'?seq:'latest',
    ...(mode==='automatic'?{autoListener:true}:{})};
  const guard={mask:1,versions:{left:stamp(),right:stamp()},files:['left','right'].map(side=>
    ({side,path:'Assets/Retired.cs',hash:null,meta:null}))};
  const pause=runtime.pause;
  let child,order;
  runtime.pause=async()=>{
    if(db.read(id).state!=='held')return pause();
    child=follow(db,{...request,guard,finishWith:id});
    order=db.read(child).seq;
    if(mode!=='late cancellation')db.cancel(candidate,'later');
    if(extra)db.cancel(extra,'extra');
  };
  const assemblies='a'.repeat(64);
  runtime.assemblies=()=>assemblies;
  runtime.compile=async(mask,record)=>{
    assert.equal(mask,3);
    for(const side of ['left','right'])
      record(null,{side,phase:'succeeded',timing:{exitToResultMs:1,
        ...(side==='left'&&mode==='peer unverified'?{}:{verifiedAt:50})}});
    return {code:0,output:'original'};
  };
  await run();
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  if(mode==='late cancellation')db.cancel(candidate,'later');
  db.cancel(other,'other');
  if(patch){
    assert.equal(db.blocker(db.read(child)).id,patch);
    db.register(patch,token);
    assert.ok(db.claim(patch,token));
    assert.ok(db.start(patch,token,stamp()));
    assert.ok(db.complete(patch,'succeeded',{code:0}));
  }
  if(mode==='started')db.sql('UPDATE jobs SET started=created WHERE id=?').run(candidate);
  if(mode==='wrong binding')db.sql("UPDATE listener_choices SET binding='another group' WHERE id=?").run(child);
  if(mode==='lost build')db.sql('DELETE FROM listener_builds WHERE id=?').run(id);
  if(mode==='host stamp')db.sql('UPDATE listener_builds SET version=? WHERE id=?').run(stamp('a','d'),id);
  if(mode==='origin changed')db.sql('DELETE FROM listener_origins').run();
  if(mode==='protected change')files.set(path.join(projects.left,'Assets/Retired.cs.meta'),'new');
  const absent=['explicit pin','started','wrong binding','unknown writer','lost build','peer unverified','host stamp'].includes(mode);
  const success=['unchanged','peer patch','late cancellation','multiple','automatic'].includes(mode);
  const builds=[];
  let tests=0,inspections=0;
  await api.work(db,child,token,request,{...runtime,
    inspectEditors:(...args)=>{inspections++;return runtime.inspectEditors(...args);},
    revision:job=>job.kind==='compile'&&(peer&&job.mask===1||mode==='host edit'&&job.mask===2)?stamp('a','d'):stamp(),
    assemblies:()=>mode==='moved assembly'?'b'.repeat(64):assemblies,
    compile:async mask=>{
      builds.push(mask);
      assert.equal(right.playing,true);
      if(mode==='entry changed')db.sql('DELETE FROM listener_origins').run();
      return {code:0};
    },
    execute:async task=>{tests++;assert.equal(task.build,1);return {code:0};}
  });
  const row=db.read(child),info=api.info(db,row);
  assert.equal(row.seq,order);
  assert.equal(row.state,success?'succeeded':'stale',row.reason);
  assert.deepEqual(calls,['stop','play']);
  assert.deepEqual(builds,success||mode==='entry changed'?[1]:[]);
  assert.equal(tests,Number(success));
  if(absent)assert.equal(inspections,0);
  assert.deepEqual(db.verification(child,true).guard,guard);
  assert.equal(db.sql('SELECT migration FROM listener_choices WHERE id=?').get(child).migration,candidate);
  assert.equal(info.followLatest.listenerCandidateSeq,seq);
  if(!absent){
    assert.equal(info.followLatest.listenerRequest.resolution,'restored-before-cancellation');
    assert.equal(info.followLatest.exactFromSeq,db.read(id).seq);
    assert.deepEqual(info.followLatest.cancelledBeforeStart,extra?[seq,db.read(extra).seq]:[seq]);
    assert.equal(info.after.listenerDependency.assemblyProof,true);
  }
  if(peer)assert.equal(info.after.adoptedEditors,'left');
});

for(const mode of ['none','last paired','later client only','different scene','wrong role','different checkout',
  'no plan','last listener patch','no protected peer','earlier ticket cancelled','later ticket cancelled']){
  test('latest listener snapshot and atomic finish: '+mode,async t=>{
    const {api,db,id,other,run,spec,runtime}=listenerFixture(t);
    const add=(who,task)=>db.create({...task,who,version:null,token});
    const first=mode!=='none'&&add('first',spec);
    const change={
      'different scene':{...spec,listener:{...spec.listener,scene:'Assets/Other.unity'}},
      'wrong role':{...spec,listener:{...spec.listener,side:'left'}},
      'later client only':{kind:'edit',mask:1},
      'last listener patch':{kind:'patch',mask:2},
      'no plan':{kind:'migration',mask:3}
    }[mode];
    const last=first&&add('later',change??{...spec,exclusiveListener:true});
    if(mode==='different checkout')db.sql("UPDATE listener_plans SET binding='changed' WHERE id=?").run(last);
    const guard={mask:1,versions:{left:stamp(),right:stamp()},files:['left','right'].map(side=>
      ({side,path:'Assets/Retired.cs',hash:null,meta:null}))};
    if(mode==='no protected peer')guard.files[1].hashOnly=true;
    const rejected=['different scene','wrong role','last listener patch','no plan','no protected peer','different checkout'].includes(mode);
    let child;
    const pause=runtime.pause;
    runtime.pause=async()=>{
      if(db.read(id).state!=='held')return pause();
      const submit=()=>follow(db,{...followSpec,latest:id,finishWith:id,guard,acceptListener:'latest'});
      if(rejected){
        const before=db.list().map(j=>j.seq);
        assert.throws(submit,mode==='no protected peer'?/protected source/:/Last right writer .*no matching paired listener plan/);
        assert.deepEqual(db.list().map(j=>j.seq),before);
        assert.equal(db.read(id).state,'held');
        assert.equal(db.listener(id).stage,'stopped');
        return pause();
      }
      child=submit();
    };
    await run();
    assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
    if(rejected)return;
    const desired=mode==='none'?undefined:mode==='later client only'?first:last;
    if(mode==='earlier ticket cancelled')db.cancel(first,'first');
    if(mode==='later ticket cancelled')db.cancel(last,'later');
    add('behind',spec);
    const link=db.verification(child,true);
    assert.deepEqual(link.guard,guard);
    assert.equal(link.listener.choice?.id,desired);
    const {after:{listenerDependency:dep},followLatest}=api.info(db,db.read(child));
    assert.deepEqual(followLatest.listenerRequest,{value:'latest',via:'finish',
      resolution:desired?'selected-migration':'no-intervening-writer'});
    assert.equal(followLatest.exactFromSeq,db.read(desired||id).seq);
    assert.equal(dep.version,desired?'migration':'exact');
    assert.equal(dep.latestCandidateAtSubmit,desired?db.read(desired).seq:undefined);
    if(mode==='later ticket cancelled')assert.equal(dep.migrationState,'cancelled');
    if(mode==='none')assert.equal(db.blocker(db.read(child)).id,other);
  });
}

for(const mode of ['reuse','exact','no listener','idle again','missing proof','old worker','replaced','scene','origin',
  'external play','source drift','DLL drift','during compile','during paired read','lost listener DLL','caller changed','failure','wrong mask'])
test('finish auto verifies the actual restored listener and never recompiles a playing Editor: '+mode,async t=>{
  const {api,db,id,other,right,run,runtime,calls,projects}=listenerFixture(t);
  if(mode==='no listener')right.playing=right.idleHost=false;
  const request={...followSpec,build:3,autoListener:true};
  const captured=stamp(),different=stamp('a','c');
  let child,armed=false,drift=false;
  const compilerCalls=[];
  let listenerReads=0;
  runtime.assemblies=(mask,parts)=>{
    if(mode==='lost listener DLL'&&drift)throw Error('Missing assembly');
    if(mask===2){
      listenerReads++;
      return (drift?'c':'b').repeat(64);
    }
    if(mask===3&&parts?.size){
      if(!right.playing){
        assert.deepEqual([...parts.keys()].sort(),[projects.left,projects.right].sort());
        parts.get(projects.left).assemblies='a'.repeat(64);
      }else assert.deepEqual([...parts.keys()],[projects.right]);
      if(mode==='during paired read'||mode==='lost listener DLL')drift=true;
      if(mode==='lost listener DLL')throw Error('Incomplete paired read');
      parts.get(projects.right).assemblies=(drift?'c':'b').repeat(64);
    }
    return 'd'.repeat(64);
  };
  runtime.revision=spec=>spec.kind==='migration'?null:captured;
  runtime.compile=async (mask,record)=>{
    assert.equal(mask,3);
    assert.equal(right.playing,false);
    if(mode!=='missing proof')for(const side of ['left','right'])
      record(null,{side,phase:'succeeded',timing:{verifiedAt:50,exitToResultMs:1}});
    return {code:mode==='failure'?1:0,output:'compilation'};
  };
  const pause=runtime.pause;
  runtime.pause=async()=>{
    if(db.read(id).state!=='held')return pause();
    if(child){
      assert.equal(mode,'failure');
      assert.equal(db.read(child).state,'stale');
      db.complete(id,'review',{reason:'stop fixture'},['held']);return;
    }
    const build=db.autoBuild(id);
    assert.equal(build,mode==='no listener'?3:1);
    if(mode==='wrong mask'){
      assert.throws(()=>follow(db,{...request,finishWith:id,build:2}),/auto/);
      assert.equal(db.read(id).state,'held');
      db.complete(id,'review',{reason:'stop fixture'},['held']);return;
    }
    const latest=mode==='exact'?{}:{latest:id,guard:{mask:build,versions:{left:captured,right:captured},
      files:[{side:'left',path:'Assets/NoLongerHere.cs',hash:null,meta:null}]}};
    child=follow(db,{...request,...latest,build,finishWith:id});
    if(mode==='old worker')db.captureListener=()=>{};
  };
  await run();
  if(['wrong mask','failure'].includes(mode))return;
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  const after=api.info(db,db.read(child)).after;
  if(mode!=='no listener'){
    assert.equal(after.listenerDependency.side,'right');
    assert.equal(after.listenerDependency.mode,'auto');
    assert.equal(after.latestEditors,mode==='exact'?undefined:'left');
    assert.equal(after.listenerConflict,undefined);
    assert.doesNotMatch(after.warning??'',/Exact only|full compile scope/);
  }
  if(mode==='idle again')right.playing=right.idleHost=false;
  if(mode==='external play')right.idleHost=false;
  if(mode==='replaced')right.pid=9;
  if(mode==='scene')right.scene='Assets/Elsewhere.unity';
  if(mode==='origin')db.sql('DELETE FROM listener_origins').run();
  if(mode==='DLL drift')drift=true;
  db.cancel(other,'other');
  listenerReads=0;
  const version=stamp();
  await api.work(db,child,token,{...request,...mode==='exact'?{}:{latest:id}},{
    ...runtime,pause:async()=>{
      assert.equal(mode,'external play');
      assert.equal(db.read(child).state,'waiting');
      assert.equal(db.window(child),undefined);
      db.cancel(child);
    },
    revision:spec=>spec.kind==='compile'&&
      (mode==='source drift'&&spec.mask===2||mode==='caller changed'&&spec.mask===1)?different:version,
    compile:async mask=>{
      assert.equal(right.playing&&!!(mask&2),false);
      compilerCalls.push(mask);
      if(mode==='during compile')drift=true;
      return {code:0,output:'compiled'};
    },
    execute:async spec=>{
      armed=true;
      assert.equal(db.read(child).mask,3);
      assert.equal(spec.build,right.playing?1:3);
      return {code:0};
    }
  });
  const ok=['reuse','exact','idle again','no listener','caller changed'].includes(mode);
  const row=db.read(child);
  assert.equal(row.state,ok?'succeeded':mode==='external play'?'cancelled':'stale',row.reason);
  assert.equal(armed,ok);
  const built=ok||['during compile','during paired read','lost listener DLL'].includes(mode);
  assert.deepEqual(compilerCalls,built?[right.playing?1:3]:[]);
  if(compilerCalls.length&&right.playing)assert.equal(listenerReads,1); // admission only
  assert.deepEqual(calls,mode==='no listener'?[]:['stop','play']);
});

for(const mode of ['combined','latest','during restoration','edit required','can reuse','other side','no listener'])
test('a successor reports listener admission conflicts without changing scope or FIFO: '+mode,async t=>{
  const {api,db,runtime,run,id,other,right}=listenerFixture(t);
  const latest=mode==='latest',during=mode==='during restoration';
  if(mode==='no listener')right.playing=right.idleHost=false;
  const build=['edit required','can reuse','other side'].includes(mode)?1:3;
  const mask=mode==='other side'?1:3;
  const spec={...followSpec,mask,build,allowHost:mode!=='edit required',
    ...(latest?{latest:id,guard:{mask:3,files:[{side:'left'},{side:'right'}]},requireAll:true}:{})};
  const pause=runtime.pause;
  let child;
  runtime.pause=async()=>{
    if(during||db.read(id).state!=='held')return pause();
    child=follow(db,{...spec,finishWith:id});
  };
  runtime.onTransition=async action=>{
    if(during&&action==='play')child=follow(db,spec);
  };
  await run();
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  const view=api.info(db,db.read(child));
  assert.equal(view.after.bound,true);
  assert.equal(db.read(child).mask,mask);
  assert.equal(db.blocker(db.read(child)).id,other);
  if(['can reuse','other side','no listener'].includes(mode)){
    assert.equal(view.after.listenerConflict,undefined);
    assert.equal(view.after.warning,undefined);
  }else{
    assert.equal(view.after.listenerConflict.side,'right');
    assert.match(view.after.warning,/restores right in Play Mode/);
    if(mode==='edit required')assert.doesNotMatch(view.after.warning,/verify left/);
    else assert.match(view.after.warning,/verify left/);
    if(latest){
      assert.equal(view.after.latestEditors,'both');
      assert.match(view.after.warning,/exact/);
    }
  }
});

test('a verification submitted during listener restoration keeps FIFO and its own test checks',async t=>{
  const {api,db,runtime,run,id,other}=listenerFixture(t);
  const playing=Promise.withResolvers(),restore=Promise.withResolvers(),poll=Promise.withResolvers();
  runtime.onTransition=async action=>{if(action==='play'){playing.resolve();await restore.promise;}};
  const parent=run();
  await playing.promise;
  let verify,child,late,waiting=0,tests=0,builds=0;
  try{
    assert.equal(db.listener(id).stage,'restoring');
    assert.equal(db.read(id).requested,'native');
    child=follow(db);
    assert.throws(()=>follow(db),/already queued/);
    late=db.create({kind:'compile',mask:1,who:'later',token,version:null});
    db.register(late,token);
    const info=api.info(db,db.read(child));
    assert.equal(info.after.id,id);
    assert.equal(info.after.seq,db.read(id).seq);
    assert.equal(info.after.bound,false);
    assert.equal(info.blockedBy,id);
    assert.equal(db.writeBlocker(3).id,id);
    verify=api.work(db,child,token,followSpec,{...runtime,
      pause:async()=>{waiting++;await poll.promise;},
      compile:async mask=>{builds++;assert.equal(mask,1);return {code:0,output:'verified'};},
      execute:async()=>{
        tests++;
        assert.equal(db.read(id).state,'succeeded');
        assert.equal(db.listener(id).stage,'restored');
        assert.equal(db.claim(late,token),false);
        assert.equal(db.writeBlocker(3).id,child);
        return {code:0};
      }
    });
    await flush();
    assert.deepEqual([waiting,builds,tests],[1,0,0]);
  }finally{restore.resolve();await parent;}
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.equal(api.info(db,db.read(child)).after.bound,true);
  assert.equal(db.blocker(db.read(child)).id,other);
  assert.equal(db.claim(late,token),false);
  assert.equal(db.claim(other,token),true);
  db.complete(other,'succeeded',{code:0},['checking']);
  assert.equal(db.claim(late,token),false);
  poll.resolve();
  await verify;
  assert.equal(db.read(child).state,'succeeded',db.read(child).reason);
  assert.deepEqual([builds,tests],[1,1]);
  assert.equal(db.claim(late,token),true);
});

test('an unconfirmed restore invalidates only its own follow-up and keeps both Editors in review',async t=>{
  const {db,id,run,runtime,other}=listenerFixture(t);
  let child;
  runtime.onTransition=async action=>{
    if(action==='play'){child=follow(db);throw Error('lost');}
  };
  await run();
  assert.equal(db.read(id).state,'review');
  assert.equal(db.read(id).requested,'native');
  assert.equal(db.read(child).state,'stale');
  assert.match(db.read(child).reason,/review/);
  assert.equal(db.read(other).state,'queued');
  assert.equal(db.claim(other,token),false);
  assert.equal(db.writeBlocker(3).id,id);
});

test('only a final compile accepts own verifications and a failed batch cannot lend them to a retry',t=>{
  const {db,create}=fixture(t,true);
  const id=create('migration');
  db.register(id,token);db.claim(id,token);db.start(id,token,null);
  assert.throws(()=>follow(db),/Finish your existing/);
  db.requestMigration(id,'checkpoint');
  assert.throws(()=>follow(db),/Finish your existing/);
  const failure={code:1,output:'bad',reason:'repair'};
  db.resumeMigration(id,token,failure);
  db.requestMigration(id,'final');
  assert.throws(()=>follow(db,{...followSpec,test:false}),/Finish your existing/);
  assert.throws(()=>follow(db,{...followSpec,build:undefined}),/Finish your existing/);
  assert.throws(()=>create('compile'),/Finish your existing/);
  assert.equal(follow(db,followSpec,'other'),undefined);
  const first=follow(db),second=follow(db,{...followSpec,args:['second']});
  db.resumeMigration(id,token,failure);
  assert.equal(db.read(first).state,'stale');
  assert.equal(db.read(second).state,'stale');
  assert.equal(db.read(id).state,'held');
  db.requestMigration(id,'final');
  const cancelled=follow(db);
  db.cancel(cancelled);
  assert.equal(db.read(id).state,'finishing');
  const retry=follow(db),extra=follow(db,{...followSpec,args:['second']});
  db.reap(()=>false);
  assert.equal(db.read(retry).state,'stale');
  assert.equal(db.read(extra).state,'stale');
  assert.equal(db.verification(second).versions,null);
  assert.equal(db.read(first).state,'stale');
  assert.equal(db.read(cancelled).state,'cancelled');
  assert.equal(db.read(id).state,'review');
});

test('a cancelled sibling, an older supervisor and an intervening writer preserve the original FIFO positions',t=>{
  const {db,create}=fixture(t,true);
  const id=create('edit');
  db.register(id,token);db.claim(id,token);db.start(id,token,null);
  db.finishEdit(id,true);
  const submit=(name,mask)=>follow(db,{...followSpec,mask,build:mask,args:[name]});
  const a=submit('client',1),b=submit('server',2);
  db.cancel(b);
  const writer=create('edit','other');
  const c=submit('server',2);
  assert.deepEqual(db.verification(c).writers.map(w=>w.seq),[db.read(writer).seq]);
  assert.equal(db.verification(a).writers,null);
  db.sql('DELETE FROM verification_workers WHERE id=?').run(id);
  assert.throws(()=>submit('late',1),/older queue worker/);
  const versions={left:stamp(),right:stamp('b')};
  db.complete(id,'succeeded',{code:0,compiled:versions});
  assert.deepEqual(db.verification(a).versions,versions);
  assert.deepEqual(db.verification(c).versions,versions);
  assert.equal(db.verification(b).versions,null);
  assert.equal(db.read(b).state,'cancelled');
  assert.equal(db.blocker(db.read(c)).id,writer);
  assert.equal(db.blocker(db.read(writer)).id,a);
});

test('disjoint successors can dispatch independently while an exact sibling rejects a changed input',async t=>{
  const {api,db,create,runtime}=fixture(t,true);
  const id=create('edit');
  db.register(id,token);db.claim(id,token);db.start(id,token,null);
  db.finishEdit(id,true);
  const spec=mask=>({...followSpec,mask,build:mask,args:[String(mask)],afterFinish:id});
  const a=follow(db,spec(1)),b=follow(db,spec(2)),c=follow(db,spec(3));
  db.complete(id,'succeeded',{code:0,compiled:{left:stamp(),right:stamp()}});
  const gate=Promise.withResolvers(),dispatch=[];
  const run=(ticket,mask)=>api.work(db,ticket,token,spec(mask),{...runtime,
    inspectEditors:async scope=>(await runtime.inspectEditors()).filter((_,i)=>scope&(1<<i)),
    refreshState:async scope=>(await runtime.refreshState()).filter((_,i)=>scope&(1<<i)),
    revision:s=>mask===3&&s.kind==='compile'&&s.mask===2?stamp('d'):stamp(),
    compile:async build=>{dispatch.push(build);return {code:0};},
    execute:async()=>{if(mask===1)await gate.promise;return {code:0};}});
  const first=run(a,1);
  try{
    await flush();
    await run(b,2);
    assert.equal(db.read(a).state,'running');
    assert.equal(db.read(b).state,'succeeded',db.read(b).reason);
    assert.equal(db.blocker(db.read(c)).id,a);
  }finally{gate.resolve();await first;}
  await run(c,3);
  assert.equal(db.read(c).state,'stale',db.read(c).reason);
  assert.match(db.read(c).reason,/right inputs changed/);
  assert.deepEqual(dispatch,[1,2]);
});

for(const change of ['same','peer','mine','compile','dirty','expired parent'])test('an edit successor binds only its compiled inputs: '+change,async t=>{
  let dirty=false,tests=0,verifyCompiles=0,prepared=0,child;
  const {db,api,runtime,create}=fixture(t,true,{prepareTest:{check:()=>!dirty,prepare:()=>prepared++}});
  const id=create('edit'),spec={...followSpec,mask:1};
  const inputs=[null,stamp(),stamp()];
  runtime.revision=task=>{
    if(task.kind==='edit')return null;
    if(task.kind!=='compile')return stamp();
    assert.equal(task.test,true);
    return inputs[task.mask];
  };
  runtime.pause=async()=>{
    assert.equal(db.read(id).state,'held');
    db.finishEdit(id,true);
    child=follow(db,spec);
  };
  runtime.compile=async mask=>{
    assert.equal(mask,3);
    if(change==='compile')inputs[1]=stamp('a','f');
    return {code:0,output:'ok'};
  };
  await api.work(db,id,token,{kind:'edit',mask:3},runtime);
  if(change==='compile'){
    assert.equal(db.read(id).state,'stale');
    assert.equal(db.read(child).state,'stale');
    return;
  }
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.equal(api.info(db,db.read(child)).after.editors,'left');
  if(change==='expired parent'){
    for(let i=0;i<65;i++){
      const single=db.create({kind:'probe',who:'other',token,mask:2,version:null});
      db.cancel(single,'other');
    }
    assert.throws(()=>db.read(id),/expired/);
  }
  if(change==='mine')inputs[1]=stamp('a','d');
  if(change==='peer')inputs[2]=stamp('a','d');
  if(change==='dirty')dirty=true;
  runtime.compile=async mask=>{verifyCompiles++;assert.equal(mask,1);return {code:0,output:'ok'};};
  runtime.execute=async()=>{tests++;return {code:0};};
  await api.work(db,child,token,spec,runtime);
  const invalid=change==='mine'||change==='dirty';
  assert.equal(db.read(child).state,invalid?'stale':'succeeded',db.read(child).reason);
  if(change==='mine')assert.match(db.read(child).reason,/left inputs changed since finish #1/);
  assert.deepEqual([prepared,verifyCompiles,tests],invalid?[0,0,0]:[0,1,1]);
});

test('restoring after a denied acquisition is not an opportunity to queue a verification',async t=>{
  const {db,run,runtime,id,left}=listenerFixture(t);
  let rejected=false;
  runtime.onTransition=async action=>{
    if(action==='stop')left.playing=true;
    else{
      assert.equal(db.listener(id).stage,'restoring');
      assert.throws(()=>follow(db),/Finish your existing/);
      rejected=true;
    }
  };
  await run();
  assert.equal(db.read(id).state,'failed',db.read(id).reason);
  assert.ok(rejected);
});

test('a follow-up waiting for one Editor never reserves the idle sibling early',t=>{
  const {db}=fixture(t,true);
  const parent=db.create({kind:'edit',mask:1,version:null,token});
  db.register(parent,token);db.claim(parent,token);db.start(parent,token,null);
  db.finishEdit(parent,true);
  const child=follow(db);
  db.register(child,token);
  const solo=db.create({kind:'compile',who:'other',mask:2,version:null,token});
  db.register(solo,token);
  assert.equal(db.claim(child,token),false);
  assert.ok(db.claim(solo,token));
  assert.equal(db.writeBlocker(2),undefined);
  db.complete(parent,'failed');
  assert.equal(db.read(child).state,'stale');
  assert.equal(db.read(solo).state,'checking');
});

test('registered test plans and idle listener advice keep the explicit build mask',async t=>{
  const {api,root}=fixture(t,true,{inspectHost:async()=>true,actions:{
    measure:{test:true,verify:true,allowHost:()=>true,file:'Measure.mjs'}
  }});
  const file=path.join(root,'Tools/Measure.mjs'),real=fs.realpathSync,plans=[];
  t.mock.method(fs,'realpathSync',(name,...args)=>name===file?file:real(name,...args));
  t.mock.method(console,'log',text=>plans.push(JSON.parse(text)));
  const state={...ready,side:'right',playing:true,idleHost:true,dirty:false,scene:'Assets/Host.unity'};
  for(const build of ['left','both','right']){
    const args=['verify',build,'measure'];
    const task=api.dispatchSpec('verify',args.slice(1));
    await api.main(['plan',...args]);
    assert.equal(task.mask,3);
    assert.equal(plans.at(-1).compile,build);
    assert.deepEqual(plans.at(-1).listenerCandidates,build==='both'?[]:[build==='left'?'right':'left']);
    const hint=api.services.obstacle(task,[state]);
    if(build==='left')assert.equal(hint,'');
    else{
      assert.match(hint,/verify left measure/);
      assert.doesNotMatch(hint,/migration/);
    }
    assert.match(api.services.obstacle(task,[{...state,idleHost:false}]),/outside this queue/);
  }
  assert.equal(plans.length,3);
  await assert.rejects(api.main(['plan','compile','both']),/registered test/);
});

test('idle listener cohorts share one refusal and keep due order only on the blocked side',async t=>{
  const {api,db,runtime,create}=fixture(t,true,{inspectHost:()=>true});
  let now=Date.now(),reads=0;
  t.mock.method(Date,'now',()=>now);
  const id=create('script'),next=create('script');
  const spec={kind:'script',mask:3,build:3,test:true,allowHost:true};
  const read=runtime.inspectEditors;
  runtime.inspectEditors=async mask=>{
    const states=await read(mask);
    if(++reads===1)Object.assign(states[1],{playing:true,idleHost:true,dirty:false,scene:'Assets/Right.unity'});
    return states;
  };
  runtime.pause=async ms=>{
    assert.equal(ms,5000);
    const check=db.admissionCheck(id);
    assert.equal(check.idleSide,'right');
    now+=1600;
    const wake=Promise.withResolvers(),waiting=Promise.withResolvers();
    const follow=api.work(db,next,token,{...spec},{...runtime,pause:async ms=>{
      waiting.resolve(ms);
      await wake.promise;
    }});
    assert.equal(await Promise.race([waiting.promise,follow.then(()=>db.read(next).reason)]),3400);
    assert.equal(reads,1);
    assert.equal(db.admissionCheck(next).shared,true);
    assert.equal(db.admissionCheck(next).retryAt,check.retryAt);
    assert.match(db.read(next).reason,/requires Edit Mode on right/);
    const eligible=scope=>{
      const ticket=db.create({kind:'script',mask:scope,token,who:'works'+scope,version:null});
      db.register(ticket,token);
      return ticket;
    };
    const compatible=eligible(3);
    // A script that can reuse the listener never inherits an Edit-only refusal.
    assert.ok(db.claim(compatible,token,false,{mask:3,editOnly:1,interval:5000}));
    db.complete(compatible,'succeeded',{code:0},['checking']);
    const later=eligible(2),free=eligible(1);
    now=check.retryAt;
    assert.equal(db.claim(later,token),false);
    assert.equal(db.blocker(db.read(later)).id,id);
    assert.ok(db.claim(free,token));
    db.complete(free,'succeeded',{code:0},['checking']);
    db.cancel(next);
    wake.resolve();
    await follow;
  };
  await api.work(db,id,token,spec,runtime);
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
});

for(const mode of ['unclean','active','host error','paused','unconfirmed pid']){
  test('idle listener cohorts never pool an uncertain observation: '+mode,async t=>{
    const {api,db,runtime,create}=fixture(t,true);
    const id=create('script'),inspect=runtime.inspectEditors;
    runtime.inspectEditors=async mask=>{
      const states=await inspect(mask);
      Object.assign(states[1],{playing:true,idleHost:true,dirty:mode==='unclean',paused:mode==='paused',
        failedHost:mode==='host error',hostActivity:mode==='active'?'active':undefined,pid:mode==='unconfirmed pid'?null:5});
      return states;
    };
    runtime.pause=async()=>{
      assert.equal(db.admissionCheck(id).idleSide,undefined);
      db.cancel(id);
    };
    await api.work(db,id,token,{kind:'script',mask:3,test:true,allowHost:true,build:3},runtime);
    assert.equal(db.read(id).state,'cancelled',db.read(id).reason);
  });
}

test('one external Play observation defers same-side probes, then the oldest eligible worker checks again first',async t=>{
  const {db,api,runtime,create}=fixture(t,true);
  let now=Date.now(),probes=0,executed=0;
  t.mock.method(Date,'now',()=>now);
  const id=create('script'),second=create('script');
  const peer=db.create({kind:'compile',mask:2,token,version:null,who:'peer'});
  const last=db.create({kind:'patch',mask:1,token,version:null,who:'patch'});
  for(const job of [peer,last])assert.ok(db.register(job,token));
  const inspect=runtime.inspectEditors;
  runtime.inspectEditors=async mask=>{
    assert.equal(db.db.isTransaction,false);
    const states=await inspect(mask);
    if(++probes===1){now+=40;states[0].playing=true;}
    return states;
  };
  runtime.execute=async()=>{assert.ok(probes>=2);executed++;return {code:0};};
  runtime.pause=async ms=>{
    assert.equal(ms,5000);
    const first=api.info(db,db.read(id)).admissionCheck;
    assert.equal(first.elapsedMs,40);
    assert.equal(first.sourceSeq,db.read(id).seq);
    assert.equal(first.retryAt,now+5000);
    const output=[],wake=Promise.withResolvers(),sleeping=Promise.withResolvers();
    now+=2100;
    const follower=api.work(db,second,token,{kind:'script',mask:3,test:true},{...runtime,
      pause:async delay=>{sleeping.resolve(delay);await wake.promise;}});
    assert.equal(await Promise.race([sleeping.promise,follower.then(()=>db.read(second).reason)]),2900);
    assert.equal(probes,1);
    const probe={mask:1,interval:5000};
    assert.equal(db.claim(last,'wrong',false,probe),false);
    assert.equal(db.admissionCheck(last),undefined);
    assert.equal(db.claim(last,token,false,probe),false);
    assert.equal(probe.until,first.retryAt);
    assert.equal(db.window(last),undefined);
    assert.equal(db.admissionCheck(last).shared,true);
    assert.equal(db.admissionCheck(second).at,first.at);
    assert.ok(db.claim(peer,token,false,{mask:2,interval:5000}));
    db.start(peer,token,null);
    t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
    assert.equal(await api.main(['list'],db),0);
    const current=output[0].find(row=>row.id===second);
    assert.equal(current.blockedBySeq,db.read(peer).seq);
    assert.match(current.admissionCheck.reason,/outside this queue/);
    assert.doesNotMatch(current.reason,/outside this queue/);
    db.complete(peer,'succeeded',{code:0});
    now=first.retryAt;
    assert.equal(db.claim(last,token,false,probe),false);
    assert.equal(db.blocker(db.read(last)).id,id);
    assert.equal(db.claim(second,token),false);
    assert.equal(executed,0);
    db.cancel(second);
    wake.resolve();
    await follower;
  };
  await api.work(db,id,token,{kind:'script',mask:3,test:true},runtime);
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.equal(executed,1);
  assert.ok(db.claim(last,token));
  assert.equal(db.admissionCheck(last,true).recent.length,1);
});

test('external Play never reserves the free peer or keeps a paused poller ahead indefinitely',t=>{
  const {db,api,create}=fixture(t,true);
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const old=create('script'),kind='compile';
  const peer=db.create({kind,token,mask:2,version:null,who:'right'});
  const next=db.create({kind,token,mask:1,version:null,who:'left'});
  for(const id of [old,peer,next])assert.ok(db.register(id,token));
  for(let i=0;i<9;i++){
    assert.ok(db.claim(old,token));
    assert.ok(db.park(old,token,'left busy '+i,{mask:1,at:now,elapsedMs:i,retryAt:now+5000}));
    now+=5000;
  }
  const view=api.info(db,db.read(old));
  assert.deepEqual(view.admissionCheck.recent.map(v=>v.elapsedMs),[3,4,5,6,7,8]);
  assert.equal(view.lastCheckReason,'left busy 8');
  assert.match(view.reason,/recheck Editor/);
  assert.ok(db.claim(peer,token));
  db.complete(peer,'succeeded',{code:0},['checking']);
  assert.equal(db.claim(next,token),false);
  now+=500;
  assert.ok(db.claim(next,token,false,{mask:1,interval:5000}));
  assert.equal(db.claim(old,token),false);
  assert.equal(db.read(old).state,'waiting');
});

test('a retry waking behind a long test keeps priority on the affected side at handoff but never holds the peer',async t=>{
  const {db,api,runtime,create}=fixture(t,true);
  let now=Date.now(),checks=0,polls=0;
  t.mock.method(Date,'now',()=>now);
  const first=create('script'),running=create('script','active'),later=create('script','next');
  const peer=db.create({kind:'compile',mask:2,who:'other',version:null,token});
  for(const id of [running,peer,later])db.register(id,token);
  const inspect=runtime.inspectEditors;
  runtime.inspectEditors=async mask=>{
    const states=await inspect(mask);
    if(!checks++)states[0].playing=true;
    return states;
  };
  runtime.pause=async ms=>{
    now+=ms;
    if(!polls++){
      const saved=db.admissionCheck(first);
      // During a staggered upgrade an old worker parked before the
      // diagnostic table existed. A fresh list must still show the owner.
      db.sql('DELETE FROM admission_checks WHERE id=?').run(first);
      assert.ok(db.claim(running,token));
      db.start(running,token,null);
      const output=[];
      t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
      await api.main(['list'],db);
      const row=output[0].find(r=>r.id===first);
      assert.equal(row.blockedBySeq,db.read(running).seq);
      assert.match(row.lastCheckReason,/outside this queue/);
      db.sql('INSERT INTO admission_checks VALUES(?,?,?,?)').run(first,1,saved.retryAt,JSON.stringify([saved]));
      return;
    }
    assert.equal(polls,2);
    assert.equal(db.read(first).state,'queued');
    now+=180000;
    db.complete(running,'succeeded',{code:0});
    assert.equal(db.claim(later,token),false);
    assert.equal(db.blocker(db.read(later)).id,first);
    assert.ok(db.claim(peer,token));
    db.complete(peer,'succeeded',{code:0},['checking']);
  };
  await api.work(db,first,token,{kind:'script',mask:3,test:true},runtime);
  assert.equal(db.read(first).state,'succeeded',db.read(first).reason);
  assert.equal(polls,2);
  assert.ok(checks>=2);
  assert.ok(db.claim(later,token));
});

test('a changed test entry keeps its original worker and private review even across a shared Play deadline',async t=>{
  const {db,api,runtime,root}=fixture(t);
  let now=Date.now(),polls=0;
  t.mock.method(Date,'now',()=>now);
  const kind='script',mask=1;
  const first=db.create({kind,mask,token,version:null,who:'prior'});
  const id=db.create({kind,mask,token,version:'a'.repeat(64),test:true});
  db.register(first,token);
  assert.ok(db.claim(first,token));
  assert.ok(db.park(first,token,'project busy',{mask,at:now,elapsedMs:1,retryAt:now+5000}));
  runtime.inspectEditors=runtime.execute=assert.fail;
  runtime.pause=async ms=>{
    assert.equal(db.read(id).requested,'entry-review');
    assert.equal(db.admissionCheck(id).shared,true);
    assert.equal(ms,500);
    now+=5000;
    if(++polls===2)db.cancel(id);
    assert.ok(polls<=2);
  };
  await api.work(db,id,token,{kind,mask,test:true,file:path.join(root,'Tools','Missing.mjs')},runtime);
  assert.equal(polls,2);
  assert.equal(db.read(id).state,'cancelled');
  assert.equal(db.read(first).state,'waiting');
});

test('a transient admission retry regains FIFO behind a running test even if the next worker polls first',async t=>{
  const {db,api,runtime,create}=fixture(t,true);
  const id=create('script'),running=create('script','second'),next=create('script','third');
  const original=db.read(id),inspect=runtime.inspectEditors;
  for(const job of [running,next])db.register(job,token);
  const pauses=[],checks=[],runs=[],views=[];
  runtime.inspectEditors=async mask=>{
    checks.push(db.read(id).reason);
    const pair=await inspect(mask);
    if(checks.length===1)pair[1]={side:'right',pending:true,pendingCode:'STATUS_ALL_UNREACHABLE'};
    return pair;
  };
  runtime.execute=async()=>{runs.push(id);return {code:0};};
  runtime.pause=async ms=>{
    pauses.push(ms);
    if(pauses.length===1){
      // The retry timer is not an Editor reservation.
      assert.ok(db.claim(running,token));
      db.start(running,token,null);
      views.push(api.info(db,db.read(id),false));
    }else{
      // Hold the second worker past the retry timer. Let the third try
      // first after release, before the first worker can poll again.
      assert.equal(pauses.length,2);
      views.push(api.info(db,db.read(id)));
      assert.equal(db.read(id).started,null);
      assert.equal(db.window(id),undefined);
      assert.equal(db.claim(next,token),false);
      assert.equal(checks.length,1);
      db.complete(running,'succeeded',{code:0});
      assert.equal(db.claim(next,token),false,'a third job overtook the due retry');
      assert.equal(db.blocker(db.read(next)).id,id);
    }
  };
  await api.work(db,id,token,{kind:'script',mask:3,test:true},runtime);
  const job=db.read(id);
  assert.equal(job.state,'succeeded',job.reason);
  assert.deepEqual(pauses,[5000,500]);
  assert.equal(job.seq,original.seq);
  assert.equal(job.created,original.created);
  assert.deepEqual(runs,[id]);
  assert.ok(checks.length>=2);
  assert.equal(checks[1],'');
  assert.deepEqual(views.map(v=>v.state),['waiting','queued']);
  for(const view of views){
    assert.equal(view.blockedBy,running);
    assert.equal(view.blockingState,'running');
    assert.match(view.reason,/#2.*running/);
    assert.doesNotMatch(view.reason,/unreachable/);
  }
  assert.match(views[0].lastCheckReason,/right Unity CLI temporarily unreachable/);
  assert.ok(db.claim(next,token));
});

test('a transient admission retry still gives an independent side a turn and yields again on another outage',async t=>{
  const {db,api,runtime,create}=fixture(t,true);
  const id=create('script');
  const single=mask=>{
    const ticket=db.create({kind:'probe',mask,who:'side'+mask,version:null,token});
    db.register(ticket,token);
    return ticket;
  };
  const right=single(2),left=single(1),pair=create('script','later');
  db.register(pair,token);
  const inspect=runtime.inspectEditors,pauses=[];
  let attempts=0;
  runtime.inspectEditors=async mask=>{
    const states=await inspect(mask);
    if(++attempts<=2)states[1]={side:'right',pending:true,busy:'Unity status reports reloading'};
    return states;
  };
  runtime.pause=async ms=>{
    pauses.push(ms);
    if(pauses.length===1){
      assert.ok(db.claim(right,token));
      db.start(right,token,null);
    }else if(pauses.length===2){
      assert.equal(db.read(id).state,'queued');
      assert.ok(db.claim(left,token));
      assert.equal(db.claim(pair,token),false);
      db.complete(left,'succeeded',{code:0},['checking']);
      db.complete(right,'succeeded',{code:0});
    }else{
      assert.equal(pauses.length,3);
      assert.equal(db.read(id).state,'waiting');
      assert.ok(db.claim(pair,token));
      db.complete(pair,'succeeded',{code:0},['checking']);
    }
  };
  await api.work(db,id,token,{kind:'script',mask:3,test:true},runtime);
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.deepEqual(pauses,[5000,500,5000]);
});

test('a transient admission retry cannot revive a cancelled ticket or claim on behalf of another worker',async t=>{
  const {db,api,runtime,create}=fixture(t);
  const id=create('script'),next=create('script','next');
  db.register(next,token);
  runtime.inspectEditors=async()=>[{side:'project',pending:true}];
  runtime.execute=assert.fail;
  runtime.pause=async()=>{
    assert.equal(db.retryAdmission(id,'wrong'),false);
    db.cancel(id);
  };
  await api.work(db,id,token,{kind:'script',mask:1,test:true},runtime);
  assert.equal(db.read(id).state,'cancelled');
  assert.equal(db.read(id).started,null);
  assert.ok(db.claim(next,token));
});

test('external Play parks without touching the listener, distinguishes another queued owner, and allows an independent turn',async t=>{
  const {api,db,id,other,run,left,right,calls,runtime}=listenerFixture(t);
  left.playing=true;
  right.pending=true;
  const retry=t.mock.method(db,'retryAdmission');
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
    assert.match(occupied.lastCheckReason,/outside this queue/);
    assert.doesNotMatch(occupied.reason,/outside this queue/);
    db.complete(single,'succeeded',{code:0},['checking']);
    left.playing=false;
    right.pending=false;
  };
  await run();
  assert.equal(retry.mock.callCount(),0);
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

// Model two consecutive owners: the earlier ticket is already restored.
// Only this offer's own read can establish that borrowing is still safe.
for(const exclusive of [true,false])for(const change of ['none','peer Play','different PID','dirty','session','cancel','release','failed read'])
test('listener take uses one fresh pair after the read-only counters: '+(exclusive?'exclusive ':'migration ')+change,async t=>{
  const history=[];
  const {db,id,run,left,right,calls,runtime,events,other}=listenerFixture(t,async()=>{
    history.push('last host');
    return true;
  },undefined,exclusive);
  const inspect=runtime.inspectEditors,refresh=runtime.refreshState;
  const entered=Promise.withResolvers(),proceed=Promise.withResolvers();
  runtime.inspectEditors=async(mask,step,options)=>{
    if(events.length&&!calls.length){
      assert.equal(mask,3);
      assert.deepEqual(options.before.map(s=>s.pid),[4,5]);
      history.push('pair');
    }
    return inspect(mask,step,options);
  };
  runtime.refreshState=async(...args)=>{
    if(!calls.length){
      history.push('snapshot');
      entered.resolve();
      await proceed.promise;
      if(change==='failed read')throw Error('Missing counter');
    }
    return refresh(...args);
  };
  const work=run();
  try{
    await entered.promise;
    assert.deepEqual(history,['snapshot']);
    assert.equal(db.read(id).state,'checking');
    assert.equal(db.claim(other,token),false);
    assert.deepEqual(calls,[]);
    if(change==='peer Play')left.playing=true;
    if(change==='different PID')right.pid++;
    if(change==='dirty')right.dirty=true;
    if(change==='session')right.idleHost=false;
    if(change==='cancel')db.cancel(id);
    if(change==='release')db.unseal(id);
  }finally{proceed.resolve();await work;}
  const ok=change==='none';
  const row=db.read(id);
  assert.equal(row.state,ok?'succeeded':change==='cancel'?'cancelled':'failed',row.reason);
  assert.deepEqual(history,ok?['snapshot','pair','last host']:['cancel','failed read'].includes(change)?['snapshot']:['snapshot','pair']);
  assert.deepEqual(calls,ok?['stop','play']:[]);
  assert.deepEqual(events,ok?['ready','held']:['ready']);
  assert.equal(right.playing,true);
  if(ok)assert.equal(db.listener(id).stage,'restored');
  else assert.equal(db.listener(id),undefined);
  assert.equal(db.claim(other,token),true);
});

for(const exclusive of [true,false])test('listener timing separates take, stop, both rechecks and restoration: '+exclusive,async t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const {api,db,id,run,runtime,calls,events}=listenerFixture(t,async()=>{now+=23;return true;},undefined,exclusive);
  const view=()=>api.info(db,db.read(id)).listenerTiming;
  const read=runtime.inspectEditors,refresh=runtime.refreshState,wait=runtime.pause;
  let held;
  runtime.pause=async()=>{
    if(db.read(id).state==='held'){
      held=view();
      now+=2000; // editing time belongs to neither the stop nor the restart
    }else assert.equal(view(),undefined);
    await wait();
  };
  runtime.inspectEditors=async(...args)=>{
    if(events.length===1)now+=!calls.length?150:args[0]===3?500:300;
    else if(events.length===2)now+=calls.length===2?55:41;
    return read(...args);
  };
  runtime.refreshState=async(...args)=>{
    if(events.length===1)now+=calls.length?78:63;
    return refresh(...args);
  };
  runtime.onTransition=async action=>{
    if(action==='stop'){
      now+=700;
      assert.equal(view().sinceTakeMs,936);
    }else now+=1300;
  };
  await run();
  const row=db.read(id);
  assert.equal(row.state,'succeeded',row.reason);
  assert.deepEqual(calls,['stop','play']);
  assert.equal(held.takeToHeldMs,1814);
  assert.equal(held.grantedAt-held.takenAt,1814);
  assert.deepEqual(held.acquire,{refreshBeforeMs:63,pairBeforeMs:150,verifyIdleMs:23,stopMs:700,verifyEditMs:300,
    refreshAfterMs:78,pairAfterMs:500});
  assert.equal(held.restore,undefined);
  assert.deepEqual(view().restore,{beforePlayMs:41,playMs:1300,verifyIdleMs:55});
  assert.equal(view().takeToHeldMs,held.takeToHeldMs);
  assert.doesNotMatch(JSON.stringify(view()),/private|receipt|scene|pid/i);
});

test('a late external Play restores the listener before denying the write, with no wait for the peer',async t=>{
  const {db,id,run,left,right,calls,events,runtime}=listenerFixture(t);
  runtime.onTransition=async action=>{if(action==='stop')left.playing=true;};
  await run();
  assert.equal(db.read(id).state,'failed');
  assert.match(db.read(id).reason,/Listener restored/);
  const timing=db.listenerTiming(db.read(id));
  assert.ok(timing.acquire.stopMs>=0&&timing.restore.verifyIdleMs>=0);
  assert.equal(timing.takeToHeldMs,undefined);
  assert.equal(timing.sinceTakeMs,undefined);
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
  const timing=db.listenerTiming(db.read(id));
  assert.ok(timing.takeToHeldMs>=0);
  assert.equal(timing.acquire.stopMs,undefined);
  assert.equal(timing.restore,undefined);
  assert.deepEqual(calls,[]);
});

test('the last host read can veto stopping when a session opens during the peer check',async t=>{
  const {db,id,calls,right,run}=listenerFixture(t,async()=>false);
  await run();
  assert.equal(db.read(id).state,'failed');
  const timing=db.listenerTiming(db.read(id));
  assert.ok(timing.acquire.verifyIdleMs>=0);
  assert.equal(timing.acquire.stopMs,undefined);
  assert.equal(timing.takeToHeldMs,undefined);
  assert.equal(db.read(id).started,null);
  assert.equal(db.listener(id),undefined);
  assert.deepEqual(calls,[]);
  assert.equal(right.playing,true);
});

// Load the real detached adapter and exchange channel against a private
// memory database. A second process cannot find the submitted row there,
// so only the controlled runtime below can admit it, never a live Editor.
const exchangeAdapter=`
  import {createEditorQueue} from '${new URL('./editor-queue.mjs',import.meta.url).href}';
  import fs from 'node:fs';
  import path from 'node:path';
  const projects={left:path.resolve('single-project-fixture'),right:path.resolve('second-project-fixture')};
  const dirs=Object.values(projects),real=fs.realpathSync.native,stat=fs.lstatSync;
  fs.realpathSync.native=(name,...args)=>dirs.includes(name)?name:real(name,...args);
  fs.lstatSync=(name,...args)=>dirs.includes(path.dirname(name))?
    {isDirectory:()=>true,isSymbolicLink:()=>false}:stat(name,...args);
  const entryArgs=[process.execArgv[process.execArgv.indexOf('-e')+1],'--'];
  const api=createEditorQueue({projects,entry:'-e',entryArgs,inspectHost:async()=>false});
  const db=new api.Queue(':memory:');
  try{await api.main(process.argv.slice(-2),db);}finally{db.close();}
`;

for(const mode of ['paired offer','worker failed','contract drift','owner took first','missing wait','nested','preparation','bad patch'])
test('replacement command exchanges only after a matching replacement worker is ready: '+mode,async t=>{
  const entryArgs=[mode==='worker failed'?'process.exit(11)':exchangeAdapter,'--'];
  const {api,db}=fixture(t,true,{entry:'-e',entryArgs,inspectHost:mode==='contract drift'?undefined:assert.fail});
  const old=db.create({kind:'edit',mask:1,version:null,token});
  assert.ok(db.register(old,token));
  const before=db.jobRows();
  const output=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  if(['nested','preparation'].includes(mode)){
    const key=mode==='nested'?'UNITY_QUEUE_TICKET':'UNITY_QUEUE_PREPARING_TEST';
    const saved=process.env[key];
    process.env[key]='1';
    t.after(()=>{if(saved===undefined)delete process.env[key];else process.env[key]=saved;});
  }
  if(mode==='bad patch'){
    await assert.rejects(api.main(['replace',old,'patch','both','--after-section','bad'],db),/Select patch/);
    assert.deepEqual(db.jobRows(),before);
    return;
  }
  const cmd=['replace',old,'begin','both','--exclusive'];
  if(mode!=='contract drift')cmd.push('--idle-listener','right','Assets/Scene.unity');
  if(mode!=='missing wait')cmd.push('--wait');
  else cmd.splice(4,Infinity,'--exclusive');
  const submission=api.main(cmd,db);
  if(mode==='owner took first'){
    assert.ok(db.claim(old,token));
    assert.ok(db.seal(old,token));
    assert.ok(db.offer(old,token,Date.now()+30000));
    db.take(old);
    const taken=db.jobRows();
    await assert.rejects(submission,/Cannot exchange/);
    assert.deepEqual(db.jobRows(),taken);
  }else if(mode!=='paired offer'){
    await assert.rejects(submission,/Replacement worker|outside an Editor job|Use --wait/);
    assert.deepEqual(db.jobRows(),before);
  }else{
    assert.equal(await submission,0);
    const receipt=output.at(-1);
    assert.equal(receipt.replaced,old);
    assert.equal(receipt.position,'tail');
    assert.equal(receipt.kind,'migration');
    assert.equal(receipt.editors,'both');
    assert.equal(db.read(old).state,'cancelled');
    assert.equal(db.read(receipt.id).state,'queued');
    assert.equal(db.exclusiveListener(receipt.id),true);
    assert.deepEqual(receipt.next,['wait',receipt.id]);
  }
});

for(const mode of ['verified bytes','missing context','changed during launch','invalid json'])
test('replacement command validates both patch sides before giving up the old ticket: '+mode,async t=>{
  const {api,db,edits,files,plan,projects,original}=patchFixture(t,false,
    {entry:'-e',entryArgs:[exchangeAdapter,'--'],inspectHost:assert.fail});
  const old=db.create({kind:'migration',mask:1,version:null,token});
  assert.ok(db.register(old,token));
  const before=db.jobRows();
  const output=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  t.mock.method(console,'error',()=>{});
  const input=structuredClone(edits);
  input[0].replace='// 双端管道 '+('x'.repeat(196608))+'\nclass B {}\n';
  if(mode==='missing context')input[1].find='class Unknown {}';
  const bytes=Buffer.from(mode==='invalid json'?'{':JSON.stringify(input));
  t.mock.getter(process,'stdin',()=>({async *[Symbol.asyncIterator](){
    yield bytes.subarray(0,512);
    yield bytes.subarray(512);
  }}));
  if(mode==='changed during launch')fs.readFileSync.mock.mockImplementationOnce(file=>{
    assert.equal(file,path.join(projects.left,'Assets','A.cs'));
    files.set(file,original.replace('测试','变化'));
    return Buffer.from(original);
  });
  const submit=api.main(['replace',old,'patch','both'],db);
  if(mode!=='verified bytes'){
    await assert.rejects(submit,mode==='changed during launch'?/changed before exchange/:/missing|JSON|patch/i);
    assert.deepEqual(db.jobRows(),before);
    return;
  }
  assert.equal(await submit,0);
  const view=output.at(-1);
  assert.equal(view.replaced,old);
  assert.equal(view.kind,'patch');
  assert.equal(view.editors,'both');
  assert.equal(db.read(old).state,'cancelled');
  assert.equal(db.read(view.id).version,plan(input).version);
  assert.doesNotMatch(JSON.stringify(view),/双端管道/);
  assert.ok([...files.values()].every(value=>value===original));
});

for(const mode of ['expand','patch','waiting','ready','wrong owner','checking','taken','held','expired','review',
  'follower','invited','preparation','locked','native','dead','section','insertion failure','scope conflict','duplicate','stale worker'])
test('pending writer exchange is atomic at the new FIFO position: '+mode,async t=>{
  const {api,db,create}=fixture(t,true,{inspectHost:assert.fail});
  const oldPatch=['follower','invited','section','waiting'].includes(mode);
  const prior=db.create({kind:oldPatch?'patch':'migration',who:mode==='wrong owner'?'someone':api.owner,
    mask:1,token,version:oldPatch?stamp():null});
  const first=db.create({kind:'edit',mask:2,token,who:mode==='scope conflict'?api.owner:'peer',version:null});
  const listener={side:'right',scene:'Assets/Scenes/Host.unity'};
  for(const id of [prior,first])assert.ok(db.register(id,token));
  const patch=mode==='patch';
  const spec=patch?{kind:'patch',mask:3,version:stamp()}:{kind:'migration',mask:3,offer:true,exclusiveListener:true,listener,version:null};
  const next='e65d8967-1258-4759-9e25-26fb7f74481a';
  const exchange=()=>db.create({...spec,token:'replacement',exchange:{previous:prior,next}});
  const output=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  if(!['wrong owner','scope conflict'].includes(mode)){
    const before=db.jobRows();
    await api.main(['plan','replace',prior,...(patch?['patch','both']:['begin','both','--exclusive','--idle-listener','right',listener.scene,'--wait'])],db);
    assert.deepEqual(db.jobRows(),before);
    assert.equal(output.at(-1).previous.seq,1);
    assert.equal(output.at(-1).expands,true);
    assert.equal(output.at(-1).position,'tail');
  }
  if(['ready','expired','taken','held','waiting','checking','review'].includes(mode)){
    assert.ok(db.claim(prior,token));
    if(mode==='waiting')assert.ok(db.park(prior,token,'Waiting'));
    else if(mode!=='checking'){
      assert.ok(db.seal(prior,token));
      assert.ok(db.offer(prior,token,Date.now()+(mode==='expired'?-1:60000)));
      if(['taken','held','review'].includes(mode))db.take(prior);
      if(['held','review'].includes(mode))assert.ok(db.start(prior,token,null));
      if(mode==='review')db.complete(prior,'review',{reason:'check'},['held']);
    }
  }
  if(mode==='follower')db.create({kind:'play',mask:1,token,test:true,build:1,afterPatch:prior,version:stamp()});
  if(mode==='invited')db.sql("INSERT INTO patch_batches VALUES(?,?,'offered')").run(prior,first);
  if(mode==='section')db.sql("INSERT INTO section_patches(id,section,plan) VALUES(?,'file','{}')").run(prior);
  if(mode==='preparation')db.sql('INSERT INTO test_preparations(id,ticket) VALUES(?,?)').run(first,prior);
  if(mode==='native')db.sql("INSERT INTO native_operations VALUES(?,'one','left',0,0,0,NULL,'running',1,NULL)").run(prior);
  if(mode==='dead')db.sql('UPDATE jobs SET pid=NULL WHERE id=?').run(prior);
  if(mode==='locked')db.sql('INSERT INTO refresh_windows(id,loaded) VALUES(?,?)').run(prior,'loaded');
  if(mode==='stale worker')db.sql("INSERT INTO worker_reloads VALUES(?,1,'file',?,'nonce')").run(prior,Date.now());
  if(mode==='insertion failure')db.db.exec("CREATE TRIGGER broken BEFORE INSERT ON jobs BEGIN SELECT RAISE(ABORT,'insertion failed'); END;");
  if(mode==='duplicate')db.cancel(prior);
  const before=db.jobRows();
  if(!['expand','patch','waiting','ready'].includes(mode)){
    assert.throws(exchange,/exchange|another conversation|existing edit batch|insertion failed/i);
    assert.deepEqual(db.jobRows(),before);
    return;
  }
  assert.equal(exchange(),next);
  assert.equal(db.read(prior).state,'cancelled');
  assert.match(db.read(prior).reason,new RegExp(next));
  assert.equal(db.read(next).seq,3);
  assert.equal(db.read(next).state,'queued');
  assert.equal(db.read(next).mask,3);
  assert.equal(db.read(next).kind,spec.kind);
  assert.equal(db.exclusiveListener(next),!patch);
  assert.equal(db.sql('SELECT scene FROM listener_plans WHERE id=?').get(next)?.scene,patch?undefined:listener.scene);
  assert.equal(db.claim(prior,token),false);
  assert.equal(db.start(prior,token,null),false);
  assert.throws(()=>db.take(prior),/ready/);
  assert.equal(db.register(next,token),false);
  assert.ok(db.register(next,'replacement'));
  assert.equal(db.claim(next,'replacement'),false);
  assert.equal(db.blocker(db.read(next)).id,first);
  assert.deepEqual(db.read(first),before[1]);
  assert.throws(exchange,/exchange/i);
  db.cancel(first,'peer');
  assert.ok(db.claim(next,'replacement'));
  assert.equal(db.read(next).state,'checking');
});

test('replacement command previews the exact pending restoration without reading patch text or an Editor',async t=>{
  const {api,db}=fixture(t,true,{inspectHost:assert.fail});
  const prior=db.create({kind:'migration',mask:3,version:null,token,who:'previous owner'});
  db.sql("UPDATE jobs SET state='finishing',started=created WHERE id=?").run(prior);
  const scene="Assets/Scenes/Host's Lobby.unity";
  db.sql("INSERT INTO listener_handoffs VALUES(?,'right',100,?,'stopped')").run(prior,scene);
  const old=db.create({kind:'migration',mask:1,version:null,token});
  assert.ok(db.register(old,token));
  const output=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  t.mock.getter(process,'stdin',()=>assert.fail('planning read stdin'));
  const before=db.jobRows();
  await api.main(['plan','replace',old,'patch','both'],db);
  const view=output.at(-1);
  assert.equal(view.previous.editors,'left');
  assert.equal(view.expands,true);
  assert.equal(view.listenerHints.length,1);
  const [hint]=view.listenerHints;
  assert.equal(hint.action,'wait-for-edit');
  assert.match(hint.advice,/Ticket #1 must restore.*patch needs Edit Mode.*cannot borrow/);
  assert.deepEqual(hint.ifAuthorized,['replace',old,'begin','both','--exclusive','--idle-listener','right',scene,'--wait']);
  await api.main(['plan',...hint.ifAuthorized],db);
  assert.equal(output.at(-1).listenerHints[0].action,'verify-idle-at-admission');
  await api.main(['plan',...hint.ifAuthorized.slice(0,-2),'Assets/Scenes/Another.unity','--wait'],db);
  assert.equal(output.at(-1).listenerHints[0].action,'check-scene');
  await api.main(['plan','replace',old,'begin','both','--migration','--wait'],db);
  assert.match(output.at(-1).listenerHints[0].advice,/--migration --idle-listener right 'Assets\/Scenes\/Host''s Lobby.unity'/);
  await api.main(['plan','replace',old,'patch','left'],db);
  assert.deepEqual(output.at(-1).listenerHints,[]);
  assert.throws(()=>db.create({kind:'patch',mask:3,token,version:stamp()}),new RegExp('plan replace '+old+' patch both'));
  assert.deepEqual(db.jobRows(),before);
});

test('an upcoming listener restoration is visible before replacing a queued write with a patch',async t=>{
  const {api,db,id,run,runtime}=listenerFixture(t);
  const plans=[];
  t.mock.method(console,'log',s=>plans.push(JSON.parse(s)));
  const pause=runtime.pause;
  let inspected=false;
  runtime.pause=async ms=>{
    if(!inspected&&db.read(id).state==='held'){
      inspected=true;
      // Planning makes no new Editor call or source read while the holder
      // still owes the original listener restoration.
      const before=db.jobRows();
      await api.main(['plan','begin','both','--exclusive','--wait'],db);
      const view=plans.at(-1);
      assert.equal(view.listenerHints[0].source,'pending-restoration');
      assert.equal(view.listenerHints[0].seq,db.read(id).seq);
      assert.equal(view.listenerHints[0].action,'wait-for-edit');
      assert.match(view.listenerHints[0].advice,/--exclusive --idle-listener right/);
      await api.main(['plan','begin','both','--migration','--idle-listener','right',view.listenerHints[0].scene,'--wait'],db);
      assert.equal(plans.at(-1).listenerHints[0].action,'verify-idle-at-admission');
      await api.main(['plan','patch','left'],db);
      assert.deepEqual(plans.at(-1).patchListeners,[]);
      assert.deepEqual(db.jobRows(),before);
    }
    return pause(ms);
  };
  await run();
  assert.ok(inspected,db.read(id).reason);
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
});

test('patch preflight reports only matching local listener history and cannot acquire or stop an Editor',async t=>{
  const {api,db,runtime,create}=fixture(t,true,{inspectHost:assert.fail});
  const host={...ready,side:'right',scene:'Assets/Scenes/Waiting Host.unity',dirty:false,playing:true,idleHost:true};
  const left={...ready,side:'left',pid:8};
  runtime.inspectEditors=async()=>[left,host];
  const outputs=[],alerts=[];
  t.mock.method(console,'log',s=>outputs.push(JSON.parse(s)));
  t.mock.method(console,'error',(...args)=>alerts.push(args.join(' ')));
  const plan=async side=>{
    assert.equal(await api.main(['plan','patch',side],db),0);
    const result=outputs.at(-1);
    assert.equal(result.requiresEditMode,true);
    return result.patchListeners;
  };
  assert.deepEqual(await plan('both'),[]);
  assert.equal(db.list().length,0);
  const opening=create('open');
  runtime.revision=()=>null;
  await api.work(db,opening,token,{kind:'open',mask:3,allowHost:true},runtime);
  assert.equal(db.read(opening).state,'succeeded',db.read(opening).reason);
  const [item]=await plan('both');
  assert.equal(item.source,'last-observation');
  assert.equal(item.seq,1);
  assert.equal(item.side,'right');
  assert.match(item.advice,/begin both --exclusive --idle-listener right 'Assets\/Scenes\/Waiting Host.unity' --wait/);
  assert.match(item.advice,/while held.+finish <id> compile/);
  assert.deepEqual(await plan('left'),[]);
  assert.deepEqual(await plan('right'),[item]);
  const patch=create('patch');
  const row=db.read(patch);
  assert.deepEqual(JSON.parse(JSON.stringify(api.info(db,row).patchListeners)),[item]);
  assert.equal(api.info(db,{...row,owner:'someone'}).patchListeners,undefined);
  assert.equal(await api.main(['wait',patch,'0'],db),3);
  assert.match(alerts.join(' '),/last-observation #1.*Current state not checked/);
  assert.equal(db.read(patch).state,'queued');
  assert.equal(db.listenerOrigin(host).id,opening);
  assert.equal(db.list().length,2);
  const obstacle=s=>api.services.obstacle({kind:'patch',mask:3},[left,s]);
  assert.match(obstacle(host),/A patch needs Edit Mode.*plan replace.*replace <id> begin both --exclusive --idle-listener/);
  assert.doesNotMatch(obstacle({...host,dirty:true}),/--idle-listener/);
  assert.doesNotMatch(obstacle({...host,idleHost:false}),/--idle-listener/);
  assert.doesNotMatch(obstacle({...host,scene:'Assets/../Unsafe.unity'}),/--idle-listener/);
  db.listenerOrigin({...host,playing:false});
  assert.deepEqual(await plan('both'),[]);
});

test('patch listener hints include a borrowed host scheduled for restoration without creating a second ticket',async t=>{
  const {api,db,id,run,runtime}=listenerFixture(t);
  const plans=[];
  t.mock.method(console,'log',s=>plans.push(JSON.parse(s)));
  const pause=runtime.pause;
  let inspected=false;
  runtime.pause=async ms=>{
    if(!inspected&&db.read(id).state==='held'){
      inspected=true;
      const before=db.list().length;
      await api.main(['plan','patch','right'],db);
      const [item]=plans.at(-1).patchListeners;
      assert.equal(item.source,'pending-restoration');
      assert.equal(item.stage,'stopped');
      assert.equal(item.seq,db.read(id).seq);
      await api.main(['plan','patch','left'],db);
      assert.deepEqual(plans.at(-1).patchListeners,[]);
      assert.equal(db.list().length,before);
    }
    return pause(ms);
  };
  await run();
  assert.ok(inspected,db.read(id).reason);
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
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

test('a proven failed empty host enters review on the first stable Play read and never issues another stop',async t=>{
  const {api,db,id,other,run,runtime,right,calls}=listenerFixture(t);
  const pause=runtime.pause;
  let extraWaits=0;
  runtime.pause=async ms=>{
    if(db.listener(id)?.stage==='restoring'){extraWaits++;throw Error('Late refusal');}
    await pause(ms);
  };
  runtime.onTransition=async action=>{
    if(action==='play'){right.idleHost=false;right.failedHost=true;}
  };
  await run();
  assert.equal(db.read(id).state,'review');
  assert.match(db.read(id).reason,/recover-listener/);
  const notice=api.info(db,db.read(id)).review.listenerFailure;
  assert.equal(notice.observed,'failed-empty-host');
  assert.deepEqual(notice.inspect,['status',id]);
  assert.equal(notice.afterVerification,undefined);
  assert.equal(db.read(id).requested,null);
  assert.equal(db.listener(id).stage,'restoring');
  assert.equal(db.claim(other,token),false);
  assert.deepEqual(calls,['stop','play']);
  assert.equal(extraWaits,0);
});

test('a starting listener without a failure still gets the original recovery window',async t=>{
  const {db,id,run,runtime,right,calls}=listenerFixture(t);
  const pause=runtime.pause;
  let waits=0;
  runtime.pause=async ms=>{
    if(db.listener(id)?.stage==='restoring'){
      assert.equal(ms,1000);
      if(++waits===3)right.idleHost=true;
    }else await pause(ms);
  };
  runtime.onTransition=async action=>{if(action==='play')right.idleHost=false;};
  await run();
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.deepEqual(calls,['stop','play']);
  assert.equal(waits,3);
});

for(const mode of ['ok','legacy','peer','dirty','new PID','active','manual','job busy','job changed','native pending','stop lost','worker alive','other owner','incomplete receipt','no adapter'])
test('recover only a verified failed listener on the original migration: '+mode,async t=>{
  const history=[],checks=[];
  const failed=mode==='no adapter'?undefined:async()=>{checks.push('failed');return mode!=='active';};
  const {api,db,runtime,create}=fixture(t,true,{inspectHost:async()=>false,inspectFailedHost:failed});
  const id=create('migration'),next=create('compile','second');
  db.register(next,token);
  const left={...ready,side:'left',dirty:false,scene:'Assets/Main.unity'};
  const right={...left,side:'right',pid:5,scene:'Assets/Listener.unity',playing:true,idleHost:false};
  const old=2147483640;
  t.mock.method(process,'kill',(pid,signal)=>{
    assert.equal(signal,0);
    if(pid===old&&mode!=='worker alive')throw Object.assign(Error('exited'),{code:'ESRCH'});
    return true;
  });
  db.register(id,token);db.claim(id,token);db.seal(id,token);
  db.beginListener(id,token,right,mode==='legacy'?undefined:left);
  db.native(id,token,true);
  db.listenerReceipt(id,token,'stop',{command:'old'});
  db.native(id,token,false);
  db.listenerStep(id,token,'stopped');db.admitMigration(id,token,'before');
  assert.equal(heldView(db,id).event,'granted');
  reportProgress(db,api.owner,id,['reviewing']);
  db.requestMigration(id,'final');
  for(const side of ['left','right'])db.child(id,null,{side,phase:'succeeded',timing:{exitToResultMs:12,verifiedAt:13}});
  db.listenerStep(id,token,'checking_restore');db.listenerStep(id,token,'restoring');
  const child=follow(db);
  db.native(id,token,true);
  const poll={command:'vm_job_status',arguments:{job_type:'play-mode-transition',job_id:'original',job_access_token:'private'}};
  db.listenerReceipt(id,token,'play',mode==='incomplete receipt'?{command:'vm_job_status'}:poll);
  if(mode!=='native pending')db.native(id,token,false);
  db.complete(id,'review',{reason:mode==='active'?'Listener not ready':failedListenerMessage});
  db.sql('UPDATE jobs SET pid=?,owner=? WHERE id=?').run(old,mode==='other owner'?'someone':api.owner,id);
  const row=db.read(child),origin=db.read(id);
  assert.equal(row.state,'stale');
  assert.equal(row.started,null);
  const notice=api.info(db,origin).review.listenerFailure;
  assert.deepEqual(api.info(db,row).after.listenerFailure,notice);
  if(['other owner','active'].includes(mode))assert.equal(notice,undefined);
  else{
    assert.equal(notice.side,'right');
    assert.deepEqual(notice.inspect,['status',id]);
    const blocked=['legacy','native pending','worker alive','incomplete receipt','no adapter'].includes(mode);
    assert.deepEqual(notice.afterVerification,blocked?undefined:['recover-listener',id,'--verified']);
  }
  if(mode==='ok'){
    const out=[],warnings=[];
    t.mock.method(console,'log',s=>out.push(JSON.parse(s)));
    t.mock.method(console,'error',(...args)=>warnings.push(args.join(' ')));
    const writes=()=>db.sql('SELECT total_changes() AS n').get().n,before=writes();
    for(const target of ['--mine',id,child]){
      assert.equal(await api.main(['reviews','watch',target,'0'],db),target===child?0:3);
      const result=out.at(-1),view=result.tickets?.find(r=>r.id===id)??result;
      assert.deepEqual((target===child?view.after:view.review).listenerFailure,notice);
    }
    assert.equal(writes(),before);
    assert.equal(await api.main(['wait',child,'0'],db),1);
    assert.deepEqual(out.at(-1).after.listenerFailure,notice);
    assert.doesNotMatch(JSON.stringify([out,warnings]),/private|job_access_token|Listener\.unity/);
    assert.deepEqual(checks,[]);
    assert.deepEqual(history,[]);
    assert.deepEqual(db.read(id),origin);
    assert.deepEqual(db.read(child),row);
    assert.equal(api.info(db,{...row,owner:'another'}).after.listenerFailure,undefined);
    const entered=db.sql('SELECT entered FROM review_events WHERE id=?').get(id).entered;
    assert.equal(api.info(db,{...row,finished:entered-1}).after.listenerFailure,undefined);
  }
  const args=['--peer','4',left.scene,'--verified'];
  const reserve=()=>reserveRecovery(db,id,'fresh',args,['left','right'],failed);
  if(['worker alive','native pending','other owner','incomplete receipt','no adapter'].includes(mode)){
    assert.throws(reserve);
    assert.equal(db.read(id).state,'review');assert.equal(db.claim(next,token),false);
    return;
  }
  if(mode==='legacy')assert.throws(()=>reserveRecovery(db,id,'fresh',['--verified'],['left','right'],failed),/original peer/);
  else assert.throws(()=>reserveRecovery(db,id,'fresh',['--peer','99',left.scene,'--verified'],['left','right'],failed),/original peer/);
  const recovery=reserve();
  assert.equal(api.info(db,row).after.listenerFailure,undefined);
  assert.throws(reserve);
  assert.equal(db.claim(next,token),false);
  if(mode==='peer')left.playing=true;
  if(mode==='dirty')right.dirty=true;
  if(mode==='new PID')right.pid++;
  runtime.inspectEditors=async mask=>[left,right].filter((_,i)=>mask&(1<<i)).map(s=>({...s}));
  runtime.refreshState=async()=>[{...state,side:'left'},{...state,side:'right',manual:mode!=='manual'}];
  runtime.listenerClient=()=>({
    async poll(p){
      if(p.command==='vm_job_status'){
        assert.deepEqual(p,poll);
        checks.push('terminal');
        return {jobId:mode==='job changed'?'other':'original',jobType:'play-mode-transition',
          status:mode==='job busy'?'running':'succeeded',
          result:{action:'play',stateConfirmed:true,changed:true,isPaused:false,isPlaying:true}};
      }
      if(mode==='stop lost')throw Error('lost');
      right.playing=right.idleHost=p.action==='play';
      return {status:'succeeded',result:{changed:true}};
    },
    async automation(_,args){
      assert.equal(db.read(id).requested,'native');
      assert.equal(db.claim(next,token),false);
      assert.equal(checks.join(','),'terminal,failed');
      history.push(args.action);return {polling:{command:'new',action:args.action}};
    },close(){}
  });
  runtime.pause=async()=>{
    assert.equal(db.read(id).state,'held');
    assert.equal(db.read(id).requested,null);
    assert.equal(db.read(id).code,null);
    assert.equal(db.listener(id).stage,'stopped');
    const view=heldView(db,id);
    assert.equal(view.event,'listener-recovered');
    assert.equal(view.report,null);
    assert.equal(view.reviewAt-view.since,1800000);
    assert.equal(db.claim(next,token),false);
    history.push('repair');
    db.requestMigration(id,'final');
  };
  runtime.compile=async mask=>{assert.equal(mask,3);history.push('compile');return {code:0,output:'good'};};
  await api.work(db,id,'fresh',{kind:'migration',mask:3,recovery},runtime);
  const ok=['ok','legacy'].includes(mode);
  assert.equal(db.read(id).state,ok?'succeeded':'review',db.read(id).reason);
  assert.deepEqual(history,ok?['stop','repair','compile','play']:mode==='stop lost'?['stop']:[]);
  assert.equal(db.claim(next,token),ok);
  if(ok)assert.equal(db.sql('SELECT COUNT(*) AS n FROM listener_receipts WHERE id=?').get(id).n,4);
  if(mode==='stop lost')assert.equal(db.read(id).requested,'native');
  assert.doesNotMatch(JSON.stringify(api.info(db,db.read(id))),/private|job_access_token/);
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
    assert.equal(options.cwd,args[args.indexOf('--project-path')+1]);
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
    launch(_,args,options){
      launched.push(args.at(-1));
      assert.equal(options.cwd,args[args.indexOf('--project-path')+1]);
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
  assert.deepEqual(timing.engine,{file:'Editor.log',tundraReports:1,tundraMs:38130,domainReloadMs:26624,reloadRefreshMs:31070});
});

function memoryClock(t,start=10000){
  let time=start,free=6100;
  // availableBytes takes the lower of two counters. Keep real host
  // pressure out of the simulated normal and critical reload timelines.
  t.mock.method(process,'availableMemory',()=>free*MiB);
  const timers=new Set();
  t.mock.method(process.getBuiltinModule('node:os'),'freemem',()=>{
    if(free==null)throw Error('no sample');
    return free*MiB;
  });
  t.mock.method(globalThis,'setInterval',(fn,interval)=>{
    assert.equal(interval,2000);
    timers.add(fn);
    return fn;
  });
  t.mock.method(globalThis,'clearInterval',fn=>timers.delete(fn));
  return {now:()=>time,timers,tick(mib,ms=2000){
    time+=ms;
    free=mib;
    for(const tick of timers)tick();
  }};
}

test('measure in-flight recovery across the new server without waking the scheduler or extending a hold',t=>{
  const log=editorLog(t,'EditorCli.log','prior\n'),{timers,now,tick}=memoryClock(t);
  let sends=0,timing;
  const trace=compilerTiming('example','project',(_pid,record)=>{sends++;timing=record.timing;},now,()=>true);
  trace.started(22);
  tick(6400);
  trace.exited();
  trace.expectDomain();
  trace.verdict('succeeded');
  const stop=trace.watchMemory();
  log.append('Begin MonoManager ReloadAssembly\nPipeline Server stopped\n');
  assert.equal(trace.pipelineStopped(),'pipeline_stopped');
  trace.inspect('pipeline_stopped');
  tick(1050);
  log.append('Start HTTP server: port:7801\nPipeline: Descriptor written to file\n');
  assert.equal(trace.pipelineStopped(),false);
  trace.inspect('status');
  tick(1850);
  trace.statusResult('reachable',2000,true,false,false);
  assert.equal(trace.pipelineStopped('vm_auto_editor_state'),false);
  trace.inspect('vm_auto_editor_state');
  const before=sends;
  log.append('Domain Reload Profiling: 49122ms\n');
  tick(950);
  log.append('Asset Pipeline Refresh (id=1): Total: 50.809 seconds - Initiated by ForceDomainReload\n');
  tick(2580);
  tick(5600,26000);
  assert.equal(sends,before);
  assert.equal(trace.observedReload(),false);
  assert.equal(trace.pipelineStopped('editor_verification'),false);
  trace.editorResult('cli_deadline',30000);
  trace.inspect('observed',{pending:true});
  trace.inspect('retry_timer');
  tick(6800,500);
  trace.inspect('status');
  tick(6000);
  trace.statusResult('reachable',2000,false,false,false);
  trace.inspect('vm_auto_editor_state');
  tick(6200);
  trace.editorResult('idle',2000);
  trace.inspect('vm_pt_queue_refresh_state');
  tick(5800);
  trace.inspect('observed',{stable:true,paused:false});
  stop();
  assert.equal(timers.size,0);
  const view=timingView(timing,false);
  assert.equal(view.postCliElapsedMs,40500);
  assert.deepEqual(view.recovery,{probeMs:38000,deferredMs:2000,retryMs:500,otherMs:0,afterRefreshProbeMs:32000,afterRefreshStatusMs:2000});
  const seen=view.reloadSamples;
  assert.deepEqual([seen.stoppedAt,seen.serverAt,seen.domainAt,seen.refreshAt],[14000,14000,18000,20000]);
  assert.equal(seen.refreshStep,'vm_auto_editor_state');
  assert.equal(view.physicalMemory.byPhase.deferred.minimumMiB,1050);
  assert.equal(view.physicalMemory.byPhase.probe.minimumMiB,950);
  assert.ok(view.physicalMemory.byPhase.probe.lowSamples>=3);
  assert.equal(view.physicalMemory.byPhase.compile.lowSamples,0);
  assert.match(compilerDurations(view),/probe-after-refresh>=32\.0s/);
  assert.match(compilerDurations({recovery:{afterRefreshProbeMs:32099}}),/probe-after-refresh>=32\.0s/);
  assert.deepEqual(timingView(timing,false,999999),view);
});

for(const mode of ['no confirmed compile','other log','rotated','repeated','lost PID','partial','partial second reload','no restart','over limit'])
test('never infer probe time after reload from '+mode,t=>{
  const log=editorLog(t,'Editor.log','old\n'),other=log.add('EditorCli.log','old\n');
  const {now,tick}=memoryClock(t);
  let timing,alive=true;
  const trace=compilerTiming('example','project',(_pid,row)=>timing=row.timing,now,()=>alive);
  trace.started(42);
  trace.exited();
  if(mode!=='no confirmed compile')trace.expectDomain();
  trace.verdict('succeeded');
  const stop=trace.watchMemory();
  trace.inspect('status');
  const lines='Begin MonoManager ReloadAssembly\nPipeline Server stopped\n'+
    (mode==='no restart'?'':'Start HTTP server: port:7801\n')+
    'Domain Reload Profiling: 1200ms\nAsset Pipeline Refresh Total: 1.999 seconds - ForceDomainReload\n';
  log.append(mode==='partial'?lines.trimEnd():lines);
  tick(1200);
  if(mode==='lost PID')alive=false;
  if(mode==='other log')other.append(lines);
  if(mode==='rotated')log.rotate();
  if(mode==='repeated')log.append(lines);
  if(mode==='partial second reload')log.append('Begin MonoManager ReloadAssembly');
  if(mode==='over limit')log.append('x'.repeat(512*1024)+'\n');
  tick(4700);
  trace.inspect('observed',{stable:true,paused:false});
  stop();
  const view=timingView(timing,false);
  assert.equal(view.reloadSamples?.refreshAt,undefined);
  assert.equal(view.recovery.afterRefreshProbeMs,undefined);
  assert.equal(view.recovery.probeMs,4000);
  assert.equal(trace.observedReload(),false);
});

test('physical memory samples cover long compile, stopped Pipeline, status and reads without extra SQL or commands',async t=>{
  const {api,db,create,runtime}=fixture(t),id=create('compile');
  const log=editorLog(t,'EditorCli.log','unrelated\n');
  const {timers,tick,now}=memoryClock(t);
  const cli=Promise.withResolvers(),editor={...ready,pid:process.pid};
  let launches=0,reads=0,probes=0;
  runtime.now=now;
  runtime.execute=(spec,id,token,child,budget)=>api.services.compile(spec.mask,child,{...budget,
    manual:()=>true,launch(){launches++;return fakeProcess(345,cli.promise);},
    readRefresh:async()=>{
      if(!reads++)return [state];
      tick(6000);
      return [{...state,domains:2,compilations:3}];
    }});
  runtime.inspectEditors=async(_,step)=>{
    if(step){
      probes++;
      tick(2000);
      tick(5900);
      step('project','vm_auto_editor_state');
      tick(2300);
    }
    return [editor];
  };
  runtime.pause=async ms=>{
    assert.equal(ms,1000);
    assert.equal(probes,0);
    tick(697);
    tick(5872);
    log.append('Domain Reload Profiling: 21029ms\n');
  };
  const work=api.work(db,id,token,{kind:'compile',mask:1},runtime);
  await flush();
  assert.equal(timers.size,1);
  const changes=()=>db.sql('SELECT total_changes() AS n').get().n;
  const count=changes();
  tick(2000);tick(1200);tick(5800);
  assert.equal(changes(),count);
  assert.equal(db.compilers(id)[0].pid,345);
  log.append('Begin MonoManager ReloadAssembly\nPipeline Server stopped\n');
  cli.resolve({...good,data:{...good.data,status:'completed'}});
  await work;
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.deepEqual([launches,probes,reads,timers.size],[1,1,2,0]);
  const {timing}=db.compilers(id)[0],m=timing.physicalMemory;
  assert.equal(timing.cliMs,6000);
  assert.equal(timing.pipelineWaitMs,4000);
  assert.equal(timing.statusElapsedMs,4000);
  assert.equal(timing.editorReadMs,2000);
  assert.equal(timing.refreshReadMs,2000);
  assert.equal(timing.postCliElapsedMs,12000);
  assert.equal(m.minimumMiB,697);
  assert.equal(m.minimumAt,18000);
  assert.equal(m.minimumStep,'pipeline_stopped');
  assert.equal(m.stepMinimumMiB.recompile,1200);
  assert.equal(m.stepMinimumMiB.status,2000);
  assert.deepEqual(m.lowWindows.map(w=>[w.firstAt,w.lastAt]),[[12000,14000],[18000,18000],[22000,22000],[26000,26000]]);
  assert.equal(m.belowMiB,4096);
  assert.match(compilerDurations(timing),/physical-min=697MiB@pipeline_stopped/);
  assert.match(compilerDurations(timing),/editor-read=2.0s refresh-read=2.0s/);
  assert.deepEqual(db.compilers(id)[0].timing.physicalMemory,m);
});

for(const mode of ['failed probe','unknown CLI','normal'])
test('physical memory windows stay bounded and stop on '+mode,async t=>{
  const {api,db,create,runtime}=fixture(t),id=create('compile');
  const {timers,tick,now}=memoryClock(t);
  const cli=Promise.withResolvers();
  runtime.now=now;
  runtime.execute=(spec,id,token,child,budget)=>api.services.compile(1,child,{...budget,manual:()=>false,
    launch:()=>fakeProcess(567,cli.promise)});
  runtime.inspectEditors=async(_,step)=>{
    if(step&&mode==='failed probe')throw Error('lost probe');
    return [ready];
  };
  const work=api.work(db,id,token,{kind:'compile',mask:1},runtime);
  await flush();
  tick(4096);tick(4095);tick(null);tick(1000);tick(1001,4500);
  for(let i=0;i<10;i++){tick(5000);tick(i===3?1:1600);}
  tick(5300);
  cli.resolve(mode==='unknown CLI'?{}:good);
  await work;
  const {timing}=db.compilers(id)[0],m=timing.physicalMemory;
  assert.equal(db.read(id).state,mode==='normal'?'succeeded':'review',db.read(id).reason);
  assert.equal(timers.size,0);
  assert.equal(m.lowWindows.length,8);
  assert.equal(m.lowWindows[0].firstAt,14000);
  assert.equal(m.lowWindows[1].firstAt,18000);
  assert.equal(m.lowWindows[2].firstAt,22500);
  assert.equal(m.minimumMiB,1);
  assert.equal(m.missed,1);
  assert.equal(m.omittedWindows,5);
  assert.equal(m.lowSamples,13);
  assert.ok(JSON.stringify(m).length<1600);
});

for(const mode of ['normal','timestamped','inconsistent','missing summary','multiple','interrupted','partial','rotate'])
test('compiler refresh detail stays within its own forced reload summary: '+mode,async t=>{
  const {api,db,create,runtime}=fixture(t),id=create('compile');
  const log=editorLog(t,'EditorCli.log','*** Tundra build failed (1.25 seconds)\n');
  const force='Asset Pipeline Refresh (id=123): Total: 22.356 seconds - Initiated by StopAssetImportingV2(ForceSynchronousImport | ForceDomainReload)\n';
  const reported='*** Tundra build success (115.82 seconds - 0:01:55), 9 items updated, 2708 evaluated\n';
  const summary='\t(Values over 0.05ms)\n\tSummary:\n\t\tImports: total=0 (actual=0, local cache=0, cache server=0)\n';
  const details='\tCompileScripts: 2.798ms\n\tImportOutOfDateAssets: 15009.159ms (14996.631ms without children)\n\tPostProcessAllAssets: 50.872ms\n';
  runtime.execute=(spec,id,token,child,budget)=>api.services.compile(1,child,{...budget,manual:()=>false,launch(){
    log.append(reported+'Domain Reload Profiling: 21029ms\n'+force);
    if(mode==='timestamped'){
      log.append(summary.replace('total=0 (actual=0, local cache=0','total=5 (actual=3, local cache=2')
        .replace(/^\t/gm,'2026-12-17T07:00:01.561Z \t'));
    }else if(mode==='inconsistent')log.append(summary.replace('total=0','total=1'));
    else if(mode!=='missing summary')log.append(summary);
    if(mode==='partial')log.append('\tCompileScripts: 1.1ms\n');
    if(mode==='interrupted')log.append('unrelated log\n');
    log.append(details);
    if(mode==='multiple')log.append(reported+force+summary+details);
    log.append('Asset Pipeline Refresh (id=456): Total: 0.9 seconds - Initiated by RefreshV2\n'+summary+details);
    if(mode==='rotate')log.rotate();
    return fakeProcess(123,good);
  }});
  await api.work(db,id,token,{kind:'compile',mask:1},runtime);
  assert.equal(db.read(id).state,'succeeded');
  const {timing}=db.compilers(id)[0],engine=timing.engine;
  if(mode==='rotate'){assert.match(engine.reason,/No verified/);return;}
  assert.equal(engine.tundraReports,mode==='multiple'?2:1);
  if(mode==='multiple'){
    assert.equal(engine.tundraMs,null);
    assert.equal(engine.reloadRefreshMs,null);
    assert.match(compilerDurations(timing),/tundra-reports=2/);
  }
  if(mode==='timestamped'){
    assert.equal(engine.refresh.imports,5);
    assert.equal(engine.refresh.actualImports,3);
    assert.match(compilerDurations(timing),/actual-imports=3/);
  }else if(mode==='normal'||mode==='partial'){
    assert.deepEqual(engine.refresh,{imports:0,actualImports:0,compileScriptsMs:mode==='partial'?null:2.798,
      importOutOfDateAssetsMs:15009.159,postProcessAllAssetsMs:50.872});
    assert.match(compilerDurations(timing),/tundra=115.8s domain=21.0s refresh=22.4s actual-imports=0 import-stage=15.0s/);
  }else if(mode==='interrupted')assert.deepEqual(engine.refresh,{imports:0,actualImports:0});
  else assert.equal(engine.refresh,undefined);
});

test('official busy states never dispatch an Editor command across reload',async t=>{
  const {api,root}=fixture(t);
  const states=['compiling','reloading','ready'],calls=[];
  t.mock.method(UnityCliClient.prototype,'request',async args=>{
    assert.deepEqual(args,['status','--project-path',root]);
    return {envelope:{data:{instances:[{role:'main',projectPath:root,pid:4,state:states.shift()}]}}};
  });
  t.mock.method(UnityCliClient.prototype,'automation',async name=>{
    calls.push(name);
    return {result:{projectPath:root,isPlaying:false,isPaused:false,isIdle:true,isCompiling:false,
      isUpdating:false,isChangingPlayMode:false}};
  });
  for(const step of ['compiling','reloading']){
    const [editor]=await api.services.inspectEditors(1);
    assert.equal(editor.stable,false);
    assert.match(api.services.obstacle({kind:'compile'},[editor]),new RegExp(step));
    assert.deepEqual(calls,[]);
  }
  const [ready]=await api.services.inspectEditors(1);
  assert.equal(ready.stable,true);
  assert.deepEqual(calls,['vm_auto_editor_state']);
});

// Exercise the real one-shot parser. The identical outer error must have
// different consequences for a state probe and an ambiguous native job.
const noReply="Failed to execute command 'vm_automation_call': the Editor closed the connection without answering, as it does for an evalToken it doesn't accept; the command may not have run";
const disconnected="Failed to execute command 'vm_automation_call': the Editor closed the connection before the command finished; it may not have run";
function interruption(t,mode,noReply=disconnected){
  const {api,db,create,runtime,projects}=fixture(t,true,{actions:{survey:{test:true}},
    inspectHost:async (cli,side)=>side==='right'&&(await cli.automation('host_state')).result.idle});
  const id=create('survey'),next=create('compile','other');
  db.register(next,token);
  const info=()=>api.info(db,db.read(id));
  const reads={},waits=[],launches=[];
  let time=1000,tests=0,compiled=false;
  runtime.now=()=>time;
  runtime.pause=async ms=>{
    assert.equal(db.claim(next,token),false);
    waits.push([ms,info().testStage,db.read(id).reason||info().compilers[0]?.reason]);
    time+=ms;
    await flush();
  };
  runtime.inspectEditors=api.services.inspectEditors;
  runtime.refreshState=api.services.refreshState;
  runtime.compile=(mask,child,budget)=>api.services.compile(mask,child,{...budget,manual:()=>true,
    sleep:runtime.pause,launch(_,args){
      launches.push(args.at(-1));
      compiled=true;
      if(mode==='compiler')return fakeProcess(150,{command:'recompile',data:null,
        ...failure(noReply.replace('vm_automation_call','recompile'))});
      return fakeProcess(150,{...good,data:{...good.data,status:'completed',compilationFailed:false}});
    }});
  runtime.execute=async()=>{
    tests++;
    assert.equal(info().testStage,'armed');
    if(mode==='native'){
      const cli=createUnityCliClient({executablePath:'offline',projectPath:projects.left,commandMode:'oneshot'});
      try{await api.nativeJob(()=>cli.automation('vm_auto_editor_play_mode',{action:'play'}),db,id,token);}
      finally{cli.close();}
    }
    return {code:0};
  };
  const failure=message=>({success:false,errors:[{code:'COMMAND_FAILED',message}]});
  function respond(root,command){
    const left=root===projects.left;
    const key=(left?'left':'right')+'/'+command;
    const count=reads[key]=(reads[key]??0)+1;
    if(command==='vm_auto_editor_state'){
      if(left&&count>1){
        if(tests){
          if(mode==='restore'&&count===3||mode==='offline')return failure(noReply);
          if(mode==='mixed')return {success:false,errors:[...failure(noReply).errors,{code:'project_mismatch'}]};
          if(mode==='payload')return {...failure(noReply),data:{unexpected:true}};
        }
        if(mode==='retry'&&count===2){time+=30011;throw new UnityCliError('cli_deadline','no response');}
        if(mode==='retry'&&count===3||mode==='lost'||mode==='replacement'&&count===2||
           mode==='peer changed'&&count<6)return failure(noReply);
        if(mode==='denied')return failure("Failed to execute command 'vm_automation_call': access denied");
      }
      return {ok:true,result:{projectPath:root,isPlaying:!left,isPaused:false,isIdle:true,isCompiling:false,
        isUpdating:false,isChangingPlayMode:false,sceneDirty:false}};
    }
    if(command==='vm_pt_queue_refresh_state'){
      if(left&&mode==='wrong project'&&count===1)return {ok:true,result:{project:projects.right,manual:false}};
      if(left&&mode==='installing'&&count===1)return {ok:false,error:{code:'command_not_found',message:'Missing probe'}};
      // The left domain read supplies the entry snapshot. At entry only
      // the existing listener needs a read. Recovery must recheck both.
      if(!left&&mode==='initial'&&count===1)return failure(noReply);
      if(left&&({baseline:1,'baseline changed':1,domain:2,final:3}[mode])===count)return failure(noReply);
      const delta=Number(left&&compiled);
      return {ok:true,result:{project:root,manual:true,domains:1+delta,compilations:2+delta,imports:3}};
    }
    if(command==='host_state')return mode==='host'&&count===2||mode==='restore host'&&tests&&count===3?
      failure(noReply):{ok:true,result:{idle:true}};
    if(command==='vm_auto_editor_play_mode')return failure(noReply);
    throw Error('Unexpected command '+command);
  }
  t.mock.method(UnityCliClient.prototype,'request',async function(argv){
    assert.deepEqual(argv,['status','--project-path',this.projectPath]);
    const pid=mode==='replacement'&&reads['left/vm_auto_editor_state']>=2||
      mode==='baseline changed'&&reads['left/vm_pt_queue_refresh_state']?44:4;
    return {envelope:{data:{instances:[{role:'main',projectPath:this.projectPath,state:'ready',
      pid:this.projectPath===projects.left?pid:mode==='peer changed'&&reads['left/vm_auto_editor_state']>=6?55:5}]}}};
  });
  const command=UnityCliClient.prototype.command;
  t.mock.method(UnityCliClient.prototype,'command',async function(name,parameters,options){
    assert.equal(name,'vm_automation_call');
    const response=respond(this.projectPath,parameters.command);
    const cli=createUnityCliClient({commandMode:'oneshot',projectPath:this.projectPath,executablePath:'offline',
      spawnProcess:()=>{
        const child=Object.assign(new EventEmitter(),{stdout:new EventEmitter(),stderr:new EventEmitter()});
        queueMicrotask(()=>{
          child.stdout.emit('data',Buffer.from(JSON.stringify(response)));
          child.exitCode=response.success===false?1:0;
          child.emit('close',child.exitCode);
        });
        return child;
      }});
    try{return await command.call(cli,name,parameters,options);}
    finally{cli.close();}
  });
  const run=()=>api.work(db,id,token,{kind:'survey',mask:3,test:true,allowHost:true},runtime);
  return {run,info,db,next,reads,waits,launches,tests:()=>tests,blocker:()=>api.info(db,db.read(next)).blockingReview};
}

for(const mode of ['retry','domain','initial','final','host','baseline'])test('only read-only probes recover from connection loss: '+mode,async t=>{
  const f=interruption(t,mode,noReply);
  await f.run();
  const info=f.info(),[compiler]=info.compilers;
  assert.equal(info.state,'succeeded',info.reason);
  assert.equal(info.testStage,'script-exited');
  assert.equal(compiler.editorCheck,'verified');
  assert.deepEqual(f.launches,['600']);
  assert.equal(f.tests(),1);
  assert.equal(f.waits.length,1);
  assert.equal(f.waits[0][0],5000);
  assert.equal(f.waits[0][1],mode==='final'?'script-exited':'not-armed');
  assert.match(f.waits[0][2],/EDITOR_NO_REPLY/);
  if(mode==='retry'){
    assert.equal(compiler.timing.editorStateQueries,3);
    assert.equal(compiler.timing.spentMs.vm_auto_editor_state,30011);
    assert.match(compiler.timing.lastUnmet,/EDITOR_NO_REPLY.*vm_auto_editor_state/);
  }
  if(mode==='domain')assert.match(compiler.timing.lastUnmet,/vm_pt_queue_refresh_state/);
  if(mode==='initial'||mode==='final'){
    assert.equal(f.reads['left/vm_auto_editor_state'],4);
    assert.equal(f.reads['left/vm_pt_queue_refresh_state'],4);
    assert.equal(f.reads['right/vm_pt_queue_refresh_state'],3);
  }
  assert.equal(f.db.claim(f.next,token),true);
});

for(const mode of ['restore','restore host','final','offline','mixed','payload','compiler','native']){
  test('connection closed before the command finished: '+mode,async t=>{
    const f=interruption(t,mode);
    await f.run();
    const info=f.info(),confirmed=['restore','restore host','final'].includes(mode);
    assert.equal(info.state,confirmed?'succeeded':'review',info.reason);
    assert.equal(info.testStage,mode==='compiler'?'not-armed':mode==='native'?'armed':'script-exited');
    assert.equal(info.nativePending,mode==='native');
    assert.equal(f.tests(),Number(mode!=='compiler'));
    assert.deepEqual(f.launches,['600']);
    assert.equal(f.waits.length,confirmed?1:mode==='offline'?36:0);
    for(const [,stage,note] of f.waits){
      assert.equal(stage,'script-exited');
      assert.match(note,/EDITOR_NO_REPLY/);
    }
    if(mode==='compiler')assert.equal(info.compilers[0].phase,'uncertain');
    if(mode==='native')assert.equal(f.reads['left/vm_auto_editor_play_mode'],1);
    assert.equal(f.db.claim(f.next,token),confirmed);
  });
}

test('a confirmed missing probe can still be installed by the initial compile',async t=>{
  const f=interruption(t,'installing');
  await f.run();
  assert.equal(f.info().state,'succeeded',f.info().reason);
  assert.deepEqual(f.launches,['600']);
  assert.equal(f.tests(),1);
});

for(const mode of ['lost','denied','replacement','native','baseline changed','peer changed','compiler','wrong project'])test('no unverified successor or replay: '+mode,async t=>{
  const f=interruption(t,mode,noReply);
  await f.run();
  const info=f.info(),blocker=f.blocker();
  assert.equal(info.state,'review',info.reason);
  assert.equal(info.testStage,mode==='native'?'armed':'not-armed');
  assert.equal(info.nativePending,mode==='native');
  assert.equal(blocker.testStage,info.testStage);
  assert.equal(blocker.nativePending,info.nativePending);
  assert.equal(blocker.compilers[0].diagnostics,undefined);
  assert.equal(f.db.claim(f.next,token),false);
  assert.deepEqual(f.launches,['baseline changed','wrong project'].includes(mode)?[]:['600']);
  if(mode==='compiler')assert.equal(blocker.compilers[0].phase,'uncertain');
  assert.equal(f.tests(),Number(mode==='native'));
  if(mode==='native')assert.equal(f.reads['left/vm_auto_editor_play_mode'],1);
  if(mode==='denied')assert.match(info.reason,/access denied/);
  if(mode==='replacement'||mode==='peer changed')assert.match(info.reason,/instance changed/);
  if(mode==='peer changed'){
    assert.equal(f.reads['right/host_state'],2); // no command to a replacement PID
    assert.equal(f.waits.length,4);
    return;
  }
  if(mode==='lost'){
    assert.match(info.reason,/EDITOR_NO_REPLY.*vm_auto_editor_state/);
    assert.equal(blocker.compilers[0].editorCheck,'unconfirmed');
    assert.match(blocker.compilers[0].lastUnmet,/EDITOR_NO_REPLY/);
    assert.equal(f.waits.length,36);
    assert.equal(f.reads['right/host_state'],2);
  }else assert.equal(f.waits.length,Number(mode==='replacement'||mode==='baseline changed'));
});

function notReady(oneshot=false){
  const result={success:false,errors:[{code:'STATUS_NOT_READY',message:'The Editor main thread is not ready yet.'}]};
  return new UnityCliError('cli_command_failed','STATUS_NOT_READY: '+result.errors[0].message,
    oneshot?{commandMode:'oneshot',result}:{response:{envelope:result}});
}

test('only an unambiguous structured readiness error can defer an Editor check',async t=>{
  const {api}=fixture(t);
  const {pendingEditor,inspectEditors}=api.services;
  assert.equal(pendingEditor(notReady()),true);
  assert.equal(pendingEditor(notReady(true)),true);
  assert.equal(pendingEditor(Error('STATUS_NOT_READY: text only')),false);
  const mixed=notReady();
  mixed.details.response.envelope.errors.push({code:'project_mismatch'});
  assert.equal(pendingEditor(mixed),false);
  assert.equal(pendingEditor(new UnityCliError('cli_protocol_invalid','bad frame',notReady().details)),false);
  t.mock.method(UnityCliClient.prototype,'request',async()=>{throw notReady();});
  t.mock.method(UnityCliClient.prototype,'automation',assert.fail);
  const [initial]=await inspectEditors(1);
  assert.equal(initial.pendingCode,'STATUS_NOT_READY');
  assert.equal(initial.pid,undefined);
  assert.match(api.services.obstacle({kind:'edit'},[initial]),/STATUS_NOT_READY/);
});

for(const mode of ['busy','exit','mixed','killed'])test('only a confirmed busy read can repeat recompile_status: '+mode,async t=>{
  const {api}=fixture(t);
  const calls=[],waits=[],checks=[];
  let time=1000,reads=0;
  const editor={...ready,pid:process.pid};
  const result=await api.services.compile(1,()=>{},{
    now:()=>time,sleep:async ms=>{waits.push(ms);time+=ms;},editors:[editor],
    manual:()=>true,readRefresh:async()=>[reads++?{...state,domains:2,compilations:3}:state],
    readEditor:async(_root,_check,_session,pid)=>{checks.push(pid);return editor;},
    launch(_,args){
      calls.push(args.at(-1));
      if(calls.length===1)return fakeProcess(31,flagged);
      if(calls.length===2){
        const reply=notReady(true).details.result;
        if(mode==='mixed')reply.errors.push({code:'COMMAND_FAILED'});
        if(mode==='busy'||mode==='mixed')return fakeProcess(32,reply);
        const error=Object.assign(Error('status failed'),{stdout:JSON.stringify(reply),code:1,killed:mode==='killed'});
        return Object.assign(Promise.reject(error),{child:{pid:32,exitCode:1,signalCode:null}});
      }
      return fakeProcess(33,{status:'completed',failed:false,compilationFailed:false,errors:[]});
    }
  });
  const retry=['busy','exit'].includes(mode);
  assert.equal(result.code,retry?0:1);
  assert.deepEqual(waits,retry?[2000]:[]);
  assert.deepEqual(checks,retry?[editor.pid,editor.pid]:[editor.pid]);
  assert.deepEqual(calls,retry?['600','recompile_status','recompile_status']:['600','recompile_status']);
});

for(const mode of ['reload','state','counters','restoring','replacement','gone','expired','restore timeout'])
test('a busy main thread after a paired migration only retries reads of the original Editor: '+mode,async t=>{
  const {api,db,id,other,run,runtime,projects,left,right,calls}=listenerFixture(t);
  const pause=runtime.pause,started=[],delays=[],shells=new Set();
  let time=1000,child,probes=0,busy=0,reads=0,restoring=0,resumed=0;
  runtime.now=()=>time;
  runtime.pause=async ms=>{
    const row=db.read(id);
    if(['ready','held'].includes(row.state)){
      await pause();
      if(row.state==='held')child=follow(db);
      return;
    }
    assert.equal(db.claim(other,token),false);
    assert.equal(db.read(child).state,'queued');
    assert.equal(db.verification(child).versions,null);
    assert.equal(db.writeBlocker(3).id,id);
    if(ms===1000)assert.match(row.reason,/STATUS_NOT_READY.*PID 5/);
    delays.push(ms);
    time+=ms;
    await flush();
  };
  runtime.inspectEditors=api.services.inspectEditors;
  runtime.refreshState=api.services.refreshState;
  runtime.compile=(mask,report,budget)=>api.services.compile(mask,report,{...budget,manual:()=>true,resources:enough,
    launch(_,args){
      assert.ok(args.includes('recompile'));
      const side=args.includes(projects.left)?left:right;
      started.push(side.side);
      return fakeProcess(side.pid+20,{...good,data:{...good.data,status:'completed'}});
    }});
  t.mock.method(process,'kill',(pid,signal)=>{
    assert.equal(signal,0);
    if(pid===right.pid){
      probes++;
      if(mode==='gone')throw Object.assign(Error('process exited'),{code:'ESRCH'});
    }else assert.equal(pid,process.pid);
    return true;
  });
  t.mock.method(UnityCliClient.prototype,'request',async function(args){
    const root=this.projectPath,side=root===projects.right?right:left;
    assert.deepEqual(args,['status','--project-path',root]);
    let pid=side.pid;
    if(side===right&&started.includes('right')){
      const {stage}=db.listener(id);
      if(stage==='stopped'){
        shells.add(this);
        if(mode==='reload'&&busy++<4){
          const code='STATUS_PIPELINE_LOAD_PENDING';
          throw new UnityCliError('cli_command_failed',code,{response:{envelope:{errors:[{code}]}}});
        }
        if(mode==='expired'||mode==='reload'&&busy===5||['gone','replacement'].includes(mode)&&!probes)
          throw notReady();
        if(mode==='replacement')pid++;
      }
      if(mode==='restore timeout'&&stage==='checking_restore')throw notReady();
      if(mode==='restoring'&&(stage==='checking_restore'&&!restoring++||stage==='restoring'&&!resumed++))
        throw notReady();
    }
    return {envelope:{data:{instances:[{projectPath:root,role:'main',state:'ready',pid}]}}};
  });
  t.mock.method(UnityCliClient.prototype,'automation',async function(name){
    const root=this.projectPath,side=root===projects.right?right:left,compiled=started.includes(side.side);
    if(name==='vm_pt_queue_refresh_state'){
      if(side===right&&compiled&&mode==='counters'&&!busy++)throw notReady(true);
      return {result:{...state,project:root,...(compiled?{compilations:3,domains:2}:{})}};
    }
    assert.equal(name,'vm_auto_editor_state');
    if(side===right&&compiled){
      reads++;
      if(mode==='state'&&!busy++)throw notReady(true);
    }
    return {result:{projectPath:root,isPlaying:side.playing,isPaused:false,isIdle:true,sceneDirty:false,
      isCompiling:false,isUpdating:false,isChangingPlayMode:false,activeScenePath:side.scene}};
  });
  await run();
  const row=db.read(id),compilers=db.compilers(id);
  const ok=['reload','state','counters','restoring'].includes(mode);
  assert.equal(row.state,ok?'succeeded':'review',row.reason);
  assert.deepEqual(started,['left','right']);
  assert.ok(compilers.every(c=>c.phase==='succeeded'));
  assert.equal(row.requested==='native',false);
  assert.equal(db.listener(id).stage,ok?'restored':mode==='restore timeout'?'checking_restore':'stopped');
  assert.deepEqual(calls,ok?['stop','play']:['stop']);
  assert.equal(db.claim(other,token),ok);
  assert.equal(db.read(child).state,ok?'queued':'stale');
  assert.equal(!!db.verification(child).versions,ok);
  if(mode==='restore timeout'){
    assert.match(row.reason,/STATUS_NOT_READY.*PID 5/);
    assert.equal(delays.length,180);
  }else if(!ok)assert.equal(reads,0);
  if(mode==='reload'){
    const {timing}=compilers.find(c=>c.side==='right');
    assert.equal(timing.statusBreakdown.results.STATUS_PIPELINE_LOAD_PENDING.calls,4);
    assert.equal(timing.statusBreakdown.results.STATUS_NOT_READY.calls,1);
    assert.equal(shells.size,1);
    assert.equal(timing.step,null);
    assert.match(timing.lastUnmet,/STATUS_NOT_READY.*PID 5/);
    assert.deepEqual(delays,[5000,5000,5000,5000,5000]);
  }
  if(mode==='state'||mode==='counters')assert.deepEqual(delays,[5000]);
  if(mode==='restoring')assert.deepEqual(delays,[1000,1000]);
  if(mode==='gone'){assert.match(row.reason,/PID 5.*exited/);assert.equal(delays.length,0);}
  if(mode==='replacement')assert.match(row.reason,/instance changed/);
  if(mode==='expired'){
    assert.match(row.reason,/STATUS_NOT_READY.*PID 5/);
    assert.equal(delays.length,36);
    assert.equal(compilers.find(c=>c.side==='left').editorCheck,'verified');
  }
});

// A real SQLite test receipt, no access to a live Editor. The first status
// comes from the interrupted test. Only later calls belong to its owner.
async function closedEditFixture(t,{planned=false,refused=false,pid=71}={}){
  const {api,db,runtime,projects}=fixture(t,true);
  const id=db.create({kind:'edit',who:api.owner,token,mask:1,version:null});
  const next=db.create({kind:'compile',who:'next',token,mask:3,version:null});
  const live=new Set([process.pid,pid]),calls=[],output=[];
  t.mock.method(process,'kill',(n,signal)=>{
    assert.equal(signal,0);
    if(live.has(n))return true;
    throw Object.assign(Error('gone'),{code:'ESRCH'});
  });
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  t.mock.method(console,'error',()=>{});
  t.mock.method(UnityCliClient.prototype,'automation',assert.fail);
  const reply={warn:refused};
  t.mock.method(UnityCliClient.prototype,'request',async function(argv){
    assert.equal(db.db.isTransaction,false);
    assert.equal(this.projectPath,projects.left);
    assert.deepEqual(argv,['status','--project-path',projects.left]);
    calls.push(this.projectPath);
    reply.change?.();
    if(reply.running)return {data:{instances:[{pid}]}};
    const error=noInstances();
    Object.assign(error.details.response.envelope,{command:'status',warnings:reply.warn?['enumeration unavailable']:[],
      data:{count:0,instances:[],items:[],total:0,nextPage:null,partial:false}});
    throw error;
  });
  runtime.inspectEditors=async()=>[live.has(pid)?{...ready,side:'left',pid,dirty:false}:{side:'left',closed:true}];
  runtime.compile=runtime.execute=assert.fail;
  runtime.verifyClosed=api.services.verifyClosed;
  let finish;
  runtime.pause=async()=>{
    assert.equal(db.read(id).state,'held');
    if(planned){
      await assert.rejects(api.main(['finish',id,'--closed','left'],db),/original Editor process gone/);
      assert.equal(db.read(id).state,'held');
    }
    live.delete(pid);
    if(planned){
      finish=api.main(['finish',id,'--closed','left'],db);
      await flush();
    }else db.finishEdit(id,false);
  };
  await api.work(db,id,token,{kind:'edit',mask:1},runtime);
  if(finish)await finish;
  if(db.read(id).state==='review'){
    // The process executing the isolated worker fixture has now returned.
    db.sql('UPDATE jobs SET pid=73 WHERE id=?').run(id);
    db.sql('UPDATE verification_workers SET pid=73 WHERE id=?').run(id);
  }
  return {api,db,id,next,live,calls,reply,output,resolve:(...flags)=>api.main(['resolve',id,'--verified',...flags],db)};
}

test('offline edit release uses only the original project status and does not claim a compilation',async t=>{
  const {db,id,calls}=await closedEditFixture(t,{planned:true});
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.match(db.read(id).reason,/No compilation/);
  assert.equal(calls.length,1);
  assert.equal(db.compilers(id,false).length,0);
});

for(const planned of [false,true]){
  test('offline edit release review preserves isolation until owner verifies closure: '+(planned?'warning':'unexpected exit'),async t=>{
    const {db,api,id,next,calls,reply,resolve}=await closedEditFixture(t,{planned,refused:planned});
    const row=db.read(id);
    assert.equal(row.state,'review',row.reason);
    const view=api.info(db,row).review;
    assert.equal(view.hint,'check-closed-edit',row.reason);
    assert.deepEqual(view.recovery.ifClosed,['resolve',id,'--verified','--closed-edit','left']);
    assert.equal(db.register(next,token),true);
    assert.equal(db.claim(next,token),false);
    const other=reviewView(db,row,['left','right'],'next');
    assert.equal(other.recovery,undefined);
    assert.equal(other.obstacle.kind,'closed-edit');
    assert.equal(JSON.stringify(other).includes('enumeration unavailable'),false);
    await assert.rejects(resolve('--closed-edit'));
    await assert.rejects(resolve('--closed-edit','right'));
    await assert.rejects(resolve('--closed','left'));
    assert.equal(calls.length,Number(planned));
    reply.warn=false;
    assert.equal(await resolve('--closed-edit','left'),0);
    assert.equal(db.read(id).state,'failed');
    assert.equal(db.read(id).code,1);
    assert.equal(calls.length,Number(planned)+1);
    assert.equal(db.claim(next,token),true);
  });
}

for(const obstacle of ['other owner','worker','editor','child','dual','migration','compile','no binding','changed project',
    'operation','pending','wrong reason','warned','listed','PID returned','owner changed','window changed']){
  test('offline edit release rejects ambiguous evidence: '+obstacle,async t=>{
    const {db,id,calls,reply,live,resolve}=await closedEditFixture(t);
    const set=clause=>db.sql('UPDATE jobs SET '+clause+' WHERE id=?').run(id);
    switch(obstacle){
      case 'other owner':set("owner='other'");break;
      case 'worker':live.add(73);break;
      case 'editor':live.add(71);break;
      case 'child':set('child=77');break;
      case 'dual':set('mask=3');break;
      case 'migration':set("kind='migration'");break;
      case 'compile':set("requested='compile'");break;
      case 'no binding':db.sql('DELETE FROM native_editors WHERE id=?').run(id);break;
      case 'changed project':db.sql("UPDATE native_editors SET binding='other' WHERE id=?").run(id);break;
      case 'operation':db.sql("UPDATE native_editors SET operation='native' WHERE id=?").run(id);break;
      case 'pending':db.sql('UPDATE refresh_windows SET pending=1 WHERE id=?').run(id);break;
      case 'wrong reason':set("reason='Unknown'");break;
      case 'warned':reply.warn=true;break;
      case 'listed':reply.running=true;break;
      case 'PID returned':reply.change=()=>live.add(71);break;
      case 'owner changed':reply.change=()=>set("owner='other'");break;
      case 'window changed':reply.change=()=>db.sql('UPDATE refresh_windows SET pending=1 WHERE id=?').run(id);break;
    }
    await assert.rejects(resolve('--closed-edit','left'));
    assert.equal(calls.length,reply.change||reply.warn||reply.running?1:0);
    assert.equal(db.read(id).state,'review');
  });
}

async function stoppedTest(t,{paired=true,code=0,host=false,verifiedLoad=false,inspectHost,detached,idleAfterExit}={}){
  const {api,db,create,runtime,projects}=fixture(t,paired,{inspectHost});
  if(verifiedLoad){
    runtime.assemblies=(mask,parts)=>{
      if(parts)for(const [root,part] of parts)part.assemblies=(root===projects.right?'c':'b').repeat(64);
      return 'd'.repeat(64);
    };
    runtime.revision=(spec,shared)=>{if(shared)shared.metadata='a'.repeat(64);return stamp();};
  }
  const mask=paired?3:1,id=create('script');
  const sides=paired?['left','right']:['project'];
  let exited=false;
  let now=1;
  if(detached||idleAfterExit){
    runtime.now=()=>now;
    runtime.pause=async()=>{now=180001;};
  }
  runtime.inspectEditors=async(mask,observe,options)=>{
    const editors=sides.map((side,i)=>({...ready,side,pid:71+i,scene:'Assets/Main.unity',dirty:false,
      playing:host&&i===1,idleHost:host&&i===1}));
    if(!exited)return editors;
    if(idleAfterExit){
      assert.equal(options.restorationTicket,id);
      observe(mask===1?'left':'right','vm_auto_editor_state');
      if(idleAfterExit==='late'){
        if(mask===1)throw Error('left original Editor exited during test restoration.');
        await new Promise(resolve=>setImmediate(resolve));
      }
      return mask===1?[{side:'left',pending:true,stable:false}]:[{...editors[1],playing:true,idleHost:false}];
    }
    if(!detached)throw Error(disconnected);
    assert.equal(options.restorationTicket,id);
    if(mask===1)return [editors[0]];
    observe('right','inspectHost');
    return [{...editors[1],idleHost:false,hostActivity:'closing',
      closingProof:createHash('sha256').update(JSON.stringify([id,'right',detached])).digest('hex')}];
  };
  runtime.execute=async()=>{exited=true;return {code,output:'original receipt',errors:'existing diagnostics'};};
  await api.work(db,id,token,{kind:'script',mask,test:true,build:0,allowHost:host},runtime);
  assert.equal(db.read(id).state,'review');
  assert.equal(db.testReport(id).scriptExitCode,code);
  const live=new Set([process.pid]);
  db.sql('UPDATE jobs SET pid=73 WHERE id=?').run(id);
  t.mock.method(process,'kill',(pid,signal)=>{
    assert.equal(signal,0);
    if(live.has(pid))return true;
    throw Object.assign(Error('gone'),{code:'ESRCH'});
  });
  const calls=[],messages=[];
  t.mock.method(console,'log',s=>messages.push(JSON.parse(s)));
  const respond={};
  const missing=()=>{
    const err=noInstances();
    Object.assign(err.details.response.envelope,{command:'status',warnings:[],
      data:{count:0,instances:[],items:[],total:0,nextPage:null,partial:false}});
    return err;
  };
  t.mock.method(UnityCliClient.prototype,'request',async function(argv,options){
    const root=this.projectPath;
    assert.equal(db.db.isTransaction,false);
    assert.deepEqual(argv,['status','--project-path',root]);
    assert.equal(options.timeoutMs,20000);
    calls.push(root);
    if(respond[root])return respond[root]();
    throw missing();
  });
  const automation=t.mock.method(UnityCliClient.prototype,'automation',assert.fail);
  const queued=(mask,who='other')=>{
    const ticket=db.create({kind:'edit',who,token,mask,version:null});
    assert.equal(db.register(ticket,token),true);
    return ticket;
  };
  return {api,db,id,live,projects,calls,messages,respond,missing,queued,automation,
    resolve:(...args)=>api.main(['resolve',id,'--verified',...args],db)};
}

for(const mode of ['ready','lost proof','new session','other session','active','already idle','new scene','paused',
    'dirty','changed PID','changed assemblies','client replay','new import','manual refresh lost','unresolved native',
    'worker revived','not owner','new owner','pending write','released','missing request','wrong role','owner stopped']){
  test('only a verified original Edit peer can leave a closing listener in review: '+mode,async t=>{
    let reads=0,drained=false;
    const identity='sole-detached-session';
    const {db,id,api,respond,projects,queued,automation,live,resolve}=await stoppedTest(t,{
      host:true,code:1,verifiedLoad:true,detached:identity,
      inspectHost:async(c,side,_fail,activity)=>{
        assert.equal(side,'right');
        if(drained||mode==='already idle')return true;
        const last=++reads===2;
        if(last&&mode==='new owner')db.sql("UPDATE jobs SET owner='different' WHERE id=?").run(id);
        if(last&&mode==='owner stopped')live.delete(72);
        activity(last&&mode==='active'?'active':'closing',last&&mode==='lost proof'?undefined:
          last&&mode==='new session'||mode==='other session'?'replacement':identity);
        return false;
      }});
    live.add(71);live.add(72);
    const left=queued(1,'peer'),right=queued(2,'held'),both=queued(3,'joint');
    const hint=()=>api.info(db,db.read(id)).review.recovery;
    assert.deepEqual(hint()?.ifRestoredEdit,['resolve',id,'--verified','--restored-edit','left']);
    assert.ok(!JSON.stringify(api.info(db,db.read(id))).includes(identity));
    if(mode==='worker revived')live.add(73);
    if(mode==='not owner')db.sql("UPDATE jobs SET owner='other' WHERE id=?").run(id);
    if(mode==='unresolved native')db.sql("INSERT INTO native_operations VALUES(?,'one','left',0,0,0,NULL,'running',1,NULL)").run(id);
    if(mode==='pending write')db.sql('UPDATE refresh_windows SET pending=2 WHERE id=?').run(id);
    if(mode==='released')db.sql("UPDATE test_reports SET released=1,plan='{\"side\":\"left\"}' WHERE id=?").run(id);
    if(['worker revived','not owner','unresolved native','pending write','released'].includes(mode))assert.equal(hint(),undefined);
    for(const [role,root] of Object.entries(projects)){
      const pid=role==='left'?71:72;
      respond[root]=()=>({envelope:{data:{instances:[{role:'main',projectPath:root,
        pid:mode==='changed PID'&&role==='right'?88:pid,state:'ready'}]}}});
    }
    t.mock.method(api.services,'assemblies',mask=>{
      assert.equal(mask,3);
      return (mode==='changed assemblies'?'e':'d').repeat(64);
    });
    let editReads=0;
    automation.mock.mockImplementation(async function(name){
      assert.equal(db.db.isTransaction,false);
      assert.equal(db.claim(left,token,true),false);
      assert.equal(db.claim(right,token,true),false);
      const root=this.projectPath,listener=root===projects.right;
      if(name==='vm_pt_queue_refresh_state')return {result:{project:root,manual:mode!=='manual refresh lost',
        imports:mode==='new import'&&listener?4:3,compilations:2,domains:5}};
      assert.equal(name,'vm_auto_editor_state');
      const last=!listener&&++editReads===2;
      return {result:{projectPath:root,isPlaying:listener||last&&mode==='client replay',isPaused:last&&mode==='paused',
        isIdle:true,isCompiling:false,isUpdating:false,isChangingPlayMode:false,sceneDirty:last&&mode==='dirty',
        activeScenePath:last&&mode==='new scene'?'Assets/Other.unity':'Assets/Main.unity'}};
    });
    const request=mode==='missing request'?resolve('--restored-edit'):resolve('--restored-edit',mode==='wrong role'?'right':'left');
    if(mode!=='ready'){
      await assert.rejects(request);
      assert.equal(db.read(id).mask,3);
      assert.equal(db.read(id).state,'review');
      assert.equal(db.claim(left,token,true),false);
      return;
    }
    assert.equal(await request,0);
    assert.equal(reads,2);
    assert.equal(editReads,2);
    assert.equal(db.read(id).state,'review');
    assert.equal(db.read(id).mask,2);
    assert.equal(hint(),undefined);
    assert.equal(db.claim(right,token),false);
    assert.equal(db.claim(both,token),false);
    assert.equal(db.claim(left,token),true);
    automation.mock.mockImplementation(async function(name){
      assert.equal(this.projectPath,projects.right);
      assert.equal(name,'vm_auto_editor_state');
      return {result:{projectPath:projects.right,isPlaying:true,isPaused:false,isIdle:true,isCompiling:false,
        isUpdating:false,isChangingPlayMode:false,sceneDirty:false,activeScenePath:'Assets/Main.unity'}};
    });
    await assert.rejects(resolve(),/closing/);
    assert.equal(db.read(id).state,'review');
    drained=true;
    assert.equal(await resolve(),0);
    assert.equal(db.read(id).state,'failed');
    assert.equal(db.result(id).output,'original receipt');
  });
}

for(const mode of ['idle','active first','active during refresh','manual','imports','other owner','dirty',
  'paused','scene','changed PID','lost peer','revived client','left Play','start pending','wrong project',
  'native receipt','operation','release','wrong role','worker returned','changed while checking','original listener',
  'changed assemblies','missing evidence','late']){
  test('owner can release a surviving idle Play without stopping or adopting it: '+mode,async t=>{
    let hostReads=0;
    const {db,api,id,projects,respond,queued,automation,resolve,live,calls}=await stoppedTest(t,{
      verifiedLoad:true,idleAfterExit:mode==='late'?'late':true,code:1,host:mode==='original listener',inspectHost:async(c,side)=>{
        assert.equal(side,'right');
        hostReads++;
        return mode!=='active first'&&!(mode==='active during refresh'&&hostReads===2);
      }});
    live.add(72);
    const left=queued(1,'lost'),both=queued(3,'pair'),right=queued(2,'survivor');
    const view=()=>api.info(db,db.read(id)).review;
    if(mode!=='original listener'){
      assert.deepEqual(view().recovery.ifIdlePeer,['resolve',id,'--verified','--idle-peer','right']);
      assert.equal(api.info(db,{...db.read(id),owner:'other'}).review.recovery?.ifIdlePeer,undefined);
    }
    if(mode==='start pending')db.sql("UPDATE jobs SET requested='native' WHERE id=?").run(id);
    if(mode==='worker returned')live.add(73);
    if(mode==='other owner')db.sql("UPDATE jobs SET owner='other' WHERE id=?").run(id);
    if(mode==='native receipt')db.sql("UPDATE native_editors SET receipt='unconfirmed' WHERE id=?").run(id);
    if(mode==='operation')db.sql("UPDATE native_editors SET operation='unknown' WHERE id=?").run(id);
    if(mode==='release')db.sql('UPDATE test_reports SET released=1 WHERE id=?').run(id);
    respond[projects.right]=()=>({envelope:{data:{instances:[{
      role:'main',projectPath:projects.right,pid:mode==='changed PID'?99:72,state:'ready'}]}}});
    let reads=0;
    automation.mock.mockImplementation(async function(name){
      assert.equal(this.projectPath,projects.right);
      assert.equal(db.db.isTransaction,false);
      assert.equal(db.claim(right,token,true),false);
      if(name==='vm_pt_queue_refresh_state')return {result:{project:projects.right,manual:mode!=='manual',
        imports:mode==='imports'?9:3,compilations:2,domains:5}};
      assert.equal(name,'vm_auto_editor_state');
      if(++reads===2){
        if(mode==='revived client')live.add(71);
        if(mode==='lost peer')live.delete(72);
        if(mode==='changed while checking')db.sql("UPDATE native_editors SET cleanup='pending' WHERE id=?").run(id);
      }
      return {result:{projectPath:mode==='wrong project'?projects.left:projects.right,
        isPlaying:!(mode==='left Play'&&reads===2),isPaused:mode==='paused',isIdle:true,isCompiling:false,
        isUpdating:false,isChangingPlayMode:false,sceneDirty:mode==='dirty'&&reads===2,
        activeScenePath:mode==='scene'?'Assets/Other.unity':'Assets/Main.unity'}};
    });
    if(mode==='missing evidence'){
      db.sql("UPDATE test_entries SET context=json_remove(context,'$.peerAssemblies') WHERE id=?").run(id);
      assert.equal(view().recovery.ifIdlePeer,undefined);
    }
    t.mock.method(api.services,'assemblies',mask=>{
      assert.equal(mask,2);
      return (mode==='changed assemblies'?'e':'c').repeat(64);
    });
    const request=resolve('--idle-peer',mode==='wrong role'?'left':'right');
    if(mode!=='idle'&&mode!=='late'){
      await assert.rejects(request);
      assert.equal(db.read(id).state,'review');
      assert.equal(db.read(id).mask,3);
      assert.equal(db.claim(right,token,true),false);
      return;
    }
    assert.equal(await request,0);
    assert.deepEqual(calls,[projects.right,projects.right]);
    assert.equal(hostReads,2);
    assert.equal(db.read(id).state,'review');
    assert.equal(db.read(id).mask,1);
    assert.equal(db.sql('SELECT count(*) n FROM listener_origins').get().n,0);
    assert.equal(db.claim(both,token,true),false);
    assert.equal(db.claim(left,token,true),false);
    assert.equal(db.claim(right,token),true);
    assert.equal(await resolve('--closed','left'),0);
    assert.equal(db.read(id).state,'failed');
    assert.equal(db.result(id).output,'original receipt');
  });
}

test('after reopening the lost client the remaining owner sees a one-side read-only resolution',async t=>{
  const {db,api,id,projects,respond,automation,resolve,live}=await stoppedTest(t,{verifiedLoad:true,idleAfterExit:true});
  live.add(72);
  respond[projects.left]=()=>({envelope:{data:{instances:[{role:'main',projectPath:projects.left,pid:91,state:'ready'}]}}});
  automation.mock.mockImplementation(async function(name){
    assert.equal(name,'vm_auto_editor_state');
    return {result:{projectPath:this.projectPath,isPlaying:false,isPaused:false,isIdle:true,isCompiling:false,
      isUpdating:false,isChangingPlayMode:false,sceneDirty:false,activeScenePath:'Assets/Main.unity'}};
  });
  await resolve('--reopened','left');
  assert.equal(db.read(id).mask,2);
  const review=api.info(db,db.read(id)).review;
  assert.equal(review.recovery.remaining,'right');
  assert.deepEqual(review.recovery.ifRemainingIdle,['resolve',id,'--verified']);
});

for(const mode of ['lost','alive','unknown','compile']){
  test('only a failed test restore read with a definitely exited original PID ends retry early: '+mode,async t=>{
    const {api,projects}=fixture(t,true);
    t.mock.method(process,'kill',(pid,signal)=>{
      assert.equal(pid,71);
      assert.equal(signal,0);
      if(mode==='alive')return true;
      throw Object.assign(Error('liveness'),{code:mode==='unknown'?'EPERM':'ESRCH'});
    });
    t.mock.method(UnityCliClient.prototype,'request',async()=>({envelope:{data:{instances:[{
      role:'main',projectPath:projects.left,pid:71,state:'ready'}]}}}));
    t.mock.method(UnityCliClient.prototype,'automation',async name=>{
      assert.equal(name,'vm_auto_editor_state');
      throw new UnityCliError('cli_deadline','test deadline');
    });
    const request=api.services.inspectEditors(1,undefined,{before:[{side:'left',pid:71,playing:false}],
      restoring:mode!=='compile',restorationTicket:mode==='compile'?undefined:'ticket'});
    if(mode==='lost')await assert.rejects(request,/original Editor exited during test restoration/);
    else assert.equal((await request)[0].pending,true);
  });
}

for(const mode of ['idle','edit','scene','dirty','live world','wrong role','wrong PID','manual','imports','compiles',
  'unknown native','other owner','both gone','neither gone','no binding','pid reappears','replaced','lost peer','unfinished',
  'bad signature','incomplete pair','missing role','pre-Play drift']){
  test('an exited paired test can return just its verified original peer: '+mode,async t=>{
    const host=mode!=='edit';
    let hostReads=0;
    const {db,api,id,projects,respond,queued,automation,resolve,live,calls}=await stoppedTest(t,{
      host,verifiedLoad:true,inspectHost:async(c,side)=>{
        assert.equal(side,'right');
        return ++hostReads===1||mode!=='live world';
      }});
    live.add(72);
    const left=queued(1,'broken'),both=queued(3,'pair'),right=queued(2,'ready');
    const view=()=>api.info(db,db.read(id)).review;
    const hint=view();
    assert.equal(hint.hint,'check-exited-test');
    assert.deepEqual(hint.recovery.originalPidGone,['left']);
    assert.deepEqual(hint.recovery.ifStablePeer,['resolve',id,'--verified','--stable-peer','right']);
    assert.deepEqual(hint.recovery.options[0].ifClosed,['resolve',id,'--verified','--closed','left']);
    if(mode==='unknown native')db.sql("UPDATE jobs SET requested='native' WHERE id=?").run(id);
    if(mode==='other owner'){
      db.sql("UPDATE jobs SET owner='other' WHERE id=?").run(id);
      assert.deepEqual(view().recovery,{originalPidGone:['left']});
    }
    if(mode==='both gone')live.delete(72);
    if(mode==='neither gone')live.add(71);
    if(mode==='unfinished')db.sql('UPDATE test_reports SET script_code=NULL WHERE id=?').run(id);
    if(mode==='no binding')db.sql("UPDATE test_entries SET context=json_remove(context,'$.binding') WHERE id=?").run(id);
    if(['no binding','unknown native','unfinished','neither gone'].includes(mode))assert.equal(view().recovery,undefined);
    if(mode==='bad signature')db.sql("UPDATE test_entries SET context=json_set(context,'$.signature','invalid') WHERE id=?").run(id);
    if(mode==='incomplete pair')db.sql("UPDATE refresh_windows SET loaded=replace(loaded,'left/3/2','left') WHERE id=?").run(id);
    if(mode==='pre-Play drift')db.sql('UPDATE refresh_windows SET pending=2 WHERE id=?').run(id);
    if(['bad signature','incomplete pair','pre-Play drift'].includes(mode))assert.equal(view().recovery.ifStablePeer,undefined);
    respond[projects.right]=()=>({envelope:{data:{instances:[{
      role:'main',projectPath:projects.right,pid:mode==='wrong PID'?88:72,state:'ready'}]}}});
    let reads=0;
    automation.mock.mockImplementation(async function(name){
      assert.equal(this.projectPath,projects.right);
      assert.equal(db.db.isTransaction,false);
      assert.equal(db.claim(right,token,true),false);
      if(name==='vm_pt_queue_refresh_state')return {result:{project:projects.right,manual:mode!=='manual',
        imports:mode==='imports'?4:3,compilations:mode==='compiles'?3:2,domains:5}};
      assert.equal(name,'vm_auto_editor_state');
      if(++reads===2){
        if(mode==='pid reappears')live.add(71);
        if(mode==='lost peer')live.delete(72);
        if(mode==='replaced')db.sql("UPDATE jobs SET owner='other' WHERE id=?").run(id);
      }
      return {result:{projectPath:projects.right,isPlaying:host,isPaused:false,isIdle:true,isCompiling:false,
        isUpdating:false,isChangingPlayMode:false,sceneDirty:mode==='dirty'&&reads===2,
        activeScenePath:mode==='scene'&&reads===2?'Assets/Other.unity':'Assets/Main.unity'}};
    });
    const work=mode==='missing role'?resolve('--stable-peer'):resolve('--stable-peer',mode==='wrong role'?'left':'right');
    if(mode==='idle'||mode==='edit'){
      assert.equal(await work,0);
      assert.deepEqual(calls,[projects.right,projects.right]);
      assert.equal(db.read(id).mask,1);
      assert.equal(db.read(id).state,'review');
      assert.equal(view().recovery.ifStablePeer,undefined);
      assert.equal(db.claim(left,token),false);
      assert.equal(db.claim(both,token),false);
      assert.equal(db.claim(right,token),true);
      assert.equal(await resolve('--closed','left'),0);
      assert.equal(db.read(id).state,'failed');
      assert.equal(db.result(id).output,'original receipt');
    }else{
      await assert.rejects(work);
      assert.equal(db.read(id).mask,3);
      assert.equal(db.read(id).state,'review');
      assert.equal(db.claim(right,token),false);
      if(['wrong role','unknown native','other owner','both gone','neither gone','unfinished','no binding',
        'bad signature','incomplete pair','missing role','pre-Play drift'].includes(mode))
        assert.deepEqual(calls,[]);
    }
  });
}

test('review listing shows only the affected waiters, GPU code and acknowledgement without exposing the original evidence',async t=>{
  const {api,db,id,messages,queued,live,resolve}=await stoppedTest(t);
  db.sql("UPDATE test_entries SET context=json_set(context,'$.gpuDeviceLoss',json(?)) WHERE id=?")
    .run(JSON.stringify({side:'left',code:'0x887a0006',file:'private-path',offset:500}),id);
  const next=queued(3,'paired-waiter'),other=queued(2,'peer-waiter');
  const listing=async()=>{
    assert.equal(await api.main(['list'],db),0);
    return new Map(messages.at(-1).map(row=>[row.id,row]));
  };
  const first=await listing(),review=first.get(id).review;
  assert.equal(review.reviewBy,'ticket-owner');
  assert.equal(review.acknowledged,null);
  assert.equal(review.gpuDeviceLoss.code,'0x887a0006');
  assert.deepEqual(first.get(next).blockingReview,review);
  assert.equal(first.get(next).blockedBySeq,review.seq);
  assert.match(first.get(next).reason,/review/);
  assert.doesNotMatch(JSON.stringify(messages.at(-1)),/private-path|offset|original receipt|existing diagnostics|recovery|workerOrChildLive/);
  assert.equal(await api.main(['reviews','ack',id],db),0);
  const updated=await listing();
  assert.ok(updated.get(next).blockingReview.acknowledged>=review.entered);
  assert.equal(updated.get(other).blockingReview.warning,'review-acknowledged');
  assert.equal(db.claim(next,token),false);
  live.add(72);
  await resolve('--closed','left');
  const partial=await listing();
  assert.equal(partial.get(id).editors,'right');
  assert.equal(partial.get(next).blockingReview.seq,review.seq);
  const left=queued(1,'independent');
  assert.equal((await listing()).get(left).blockingReview,undefined);
  assert.equal(db.read(id).state,'review');
});

for(const change of ['ready','revision drift','still offline'])test('verified test closure parks only previously queued work until fresh admission: '+change,async t=>{
  const {db,api,id,resolve,projects}=await stoppedTest(t,{paired:false});
  const file=path.join(projects.left,'Tools','Suite.mjs');
  let body='entry';
  for(const [method,read] of [['realpathSync',()=>file],['statSync',()=>({size:body.length,isFile:()=>true})],
    ['readFileSync',()=>Buffer.from(body)]]){
    const real=fs[method];
    t.mock.method(fs,method,(name,...args)=>name===file?read():real(name,...args));
  }
  const spec={kind:'script',file,mask:1,test:true,build:0};
  const create=()=>db.create({...spec,token,version:api.services.entryRevision(spec)});
  const first=create(),second=create();
  assert.equal(db.blocker(db.read(first)).id,id);
  assert.equal(db.blocker(db.read(second)).id,id);
  assert.equal(await resolve('--closed'),0);
  assert.equal(db.read(id).state,'failed');
  let now=Date.now(),closed=true,executed=0,pauses=0,probes=0;
  t.mock.method(Date,'now',()=>now);
  const runtime={
    assemblies:()=>stamp(),refreshState:async()=>[state],checkStorage(){},
    inspectEditors:async()=>{
      probes++;
      if(!closed&&change==='revision drift')body='changed on recheck';
      return closed?[{side:'project',closed:true}]:[ready];
    },
    revision:()=>stamp(),
    execute:async()=>{executed++;return {code:0};},
    pause:async ms=>{
      assert.equal(++pauses,1);
      assert.equal(ms,5000);
      assert.equal(db.read(first).state,'waiting');
      assert.equal(db.read(first).started,null);
      assert.equal(db.window(first),undefined);
      assert.equal(db.admissionCheck(first).closedBy,db.read(id).seq);
      assert.equal(executed,0);
      const probe={mask:1,interval:5000,reopen:true};
      assert.equal(db.register(second,token),true);
      assert.equal(db.claim(second,token,false,probe),false);
      assert.equal(db.admissionCheck(second).shared,true);
      const opening=db.create({kind:'open',mask:1,version:null,token,who:'maintenance'});
      assert.ok(db.register(opening,token));
      assert.ok(db.claim(opening,token));
      assert.equal(db.claim(second,token),false);
      db.complete(opening,'failed',{reason:'fixture'},['checking']);
      closed=change==='still offline';
      now+=closed?86400000:ms;
    }
  };
  await api.work(db,first,token,spec,runtime);
  const result=db.read(first);
  assert.equal(pauses,1,result.reason);
  assert.equal(result.state,change==='ready'?'succeeded':change==='revision drift'?'stale':'failed',result.reason);
  assert.equal(executed,change==='ready'?1:0);
  if(change==='revision drift')assert.match(result.reason,/entry changed/);
  if(change==='still offline')assert.match(result.reason,/expired|remained unavailable/);
  assert.ok(probes>=1);
  assert.equal(db.read(second).started,null);
  assert.equal(db.result(id).output,'original receipt');
});

test('verified test closure on one side leaves its peer and open operable and cannot defer later callers',async t=>{
  const {api,db,id,resolve,messages}=await stoppedTest(t);
  const spec={kind:'script',mask:3,test:true,allowHost:true,build:2};
  const ticket=db.create({...spec,token,version:null});
  const second=db.create({...spec,token,version:null});
  const peer=db.create({kind:'compile',who:'peer',mask:2,token,version:null});
  await resolve('--closed','left');
  assert.equal(db.read(id).state,'review');
  assert.equal(db.testClosure(ticket,1),db.read(id).seq);
  assert.equal(db.testClosure(ticket,2),null);
  assert.equal(db.blocker(db.read(ticket)).id,id);
  await resolve('--closed','right');
  let pauses=0;
  const runtime={
    inspectEditors:async()=>[{side:'left',closed:true},{...ready,side:'right'}],
    execute:assert.fail,compile:assert.fail,
    pause:async ms=>{
      assert.equal(++pauses,1);
      assert.equal(ms,5000);
      await api.main(['list'],db);
      const waiting=messages.at(-1).find(r=>r.id===ticket);
      assert.match(waiting.reason,/left Editor still closed after verified exit/);
      assert.equal(waiting.admissionCheck.closedSide,'left');
      assert.equal(db.register(second,token),true);
      assert.equal(db.claim(second,token,false,{mask:2,interval:5000,reopen:true}),false);
      assert.equal(db.admissionCheck(second).shared,true);
      assert.ok(db.register(peer,token)&&db.claim(peer,token));
      const fresh=db.create({kind:'compile',mask:1,token,version:null,who:'new'});
      assert.ok(db.register(fresh,token)&&db.claim(fresh,token,false,{mask:1,interval:5000,reopen:true}));
      assert.equal(db.admissionCheck(fresh),undefined);
      db.complete(ticket,'cancelled',{},['waiting']);
    }
  };
  await api.work(db,ticket,token,spec,runtime);
  assert.equal(pauses,1);
  assert.equal(db.read(ticket).state,'cancelled');
  assert.equal(db.read(ticket).started,null);
});

test('verified test closure follows only the active scoped preparation, never a later retry without its own turn',async t=>{
  const {db,id,resolve}=await stoppedTest(t);
  const parent=db.create({kind:'script',mask:1,token,test:true,trackPreparation:true,version:null});
  await resolve('--closed','left');
  assert.ok(db.register(parent,token)&&db.claim(parent,token));
  db.seal(parent,token);
  assert.ok(db.beginPreparation(parent,token,1,[{side:'left',product:'Renderer',reason:'inputs-changed'}]));
  preparationProgress(db,parent,'building','Renderer');
  const child=()=>db.create({kind:'compile',mask:1,token,version:null,preparingFor:parent});
  const first=child();
  assert.equal(db.testClosure(first,1),db.read(id).seq);
  assert.equal(db.testClosure(first,2),null);
  db.complete(first,'failed',{},['queued']);
  assert.equal(db.testClosure(child(),1),null);
});

test('a new ticket after verified test closure still fails fast on a closed project',async t=>{
  const {api,db,resolve}=await stoppedTest(t,{paired:false});
  await resolve('--closed');
  const spec={kind:'script',mask:1,test:true};
  const id=db.create({...spec,token,version:null});
  await api.work(db,id,token,spec,{inspectEditors:async()=>[{side:'project',closed:true}],pause:assert.fail,execute:assert.fail});
  assert.equal(db.read(id).state,'failed');
  assert.match(db.read(id).reason,/Editor closed/);
});

for(const paired of [true,false])test('closed recovery preserves original script evidence and fails once: '+paired,async t=>{
  const {db,id,projects,calls,messages,resolve,queued}=await stoppedTest(t,{paired,code:paired?0:1});
  const next=queued(1);
  if(paired)for(const side of ['left','right']){
    db.sql("INSERT INTO editor_compilers(id,side,phase,finished,reason) VALUES(?,?,'succeeded',2100,'')").run(id,side);
    db.sql('INSERT INTO compiler_times(id,side,timing) VALUES(?,?,?)')
      .run(id,side,JSON.stringify({cliStartedAt:100,exitToResultMs:2000,verifiedAt:3200}));
  }
  await assert.rejects(resolve(),/Editor closed/);
  assert.equal(db.claim(next,token),false);
  calls.length=0;
  assert.equal(await resolve('--closed'),0);
  assert.deepEqual(calls,paired?[projects.left,projects.right]:[projects.left]);
  const view=messages.at(-1);
  assert.equal(view.state,'failed');
  assert.equal(view.code,1);
  assert.equal(view.scriptExitCode,paired?0:1);
  assert.match(view.reason,/Verified closed Editors.*before the command finished/);
  assert.equal(db.result(id).output,'original receipt');
  assert.equal(db.result(id).errors,'existing diagnostics');
  assert.equal(db.claim(next,token),true);
  await assert.rejects(resolve('--closed'),/manually verified/);
});

for(const mode of ['warning','mixed','empty','partial','items','instances','timeout','unlisted success','new pid','stale command',
  'owner','missing binding','worker','native','releasing','uncertain','no exit','live','compiler','child','bad role',
  'extra argument','race','owner race','pid reuse','original identity']){
  test('closed recovery retains the lease on incomplete evidence: '+mode,async t=>{
    const {api,db,id,projects,live,calls,respond,resolve,missing,queued}=await stoppedTest(t,{code:mode==='uncertain'?75:0});
    const other=queued(1);
    const event=db.testEntry(id);
    if(mode==='live')live.add(72);
    if(mode==='worker')live.add(73);
    if(mode==='owner')db.sql("UPDATE jobs SET owner='elsewhere' WHERE id=?").run(id);
    if(mode==='native'||mode==='releasing')db.sql('UPDATE jobs SET requested=? WHERE id=?').run(mode,id);
    if(mode==='child')db.sql('UPDATE jobs SET child=? WHERE id=?').run(process.pid,id);
    if(mode==='no exit')db.recordTest(id,null);
    if(mode==='missing binding'||mode==='original identity'){
      if(mode==='missing binding')delete event.binding;
      else event.initialEditors.right.pid=null;
      db.sql('UPDATE test_entries SET context=? WHERE id=?').run(JSON.stringify(event),id);
    }
    if(mode==='compiler')db.sql("INSERT INTO editor_compilers(id,side,phase,pid,reason) VALUES(?,'left','compiling',?,'')").run(id,process.pid);
    respond[projects.right]=()=>{
      const error=missing(),entry=error.details.response.envelope;
      if(mode==='warning')entry.warnings.push({message:'Could not check which editors are running.'});
      if(mode==='mixed')entry.errors.push({code:'STATUS_ALL_UNREACHABLE'});
      if(mode==='empty')entry.data=null;
      if(mode==='partial')entry.data.partial=true;
      if(mode==='items')entry.data.items.push({role:'main'});
      if(mode==='instances')entry.data.instances.push({role:'main'});
      if(mode==='timeout')throw new UnityCliError('cli_deadline','No response');
      if(mode==='unlisted success')return {envelope:{success:true,data:{instances:[]}}};
      if(mode==='new pid')return {envelope:{data:{instances:[{role:'main',pid:83,projectPath:projects.right,state:'ready'}]}}};
      if(mode==='stale command')entry.command='vm_automation_call';
      if(mode==='race')db.sql("UPDATE jobs SET requested='native' WHERE id=?").run(id);
      if(mode==='owner race')db.sql("UPDATE jobs SET owner='elsewhere' WHERE id=?").run(id);
      if(mode==='pid reuse')live.add(71);
      throw error;
    };
    const args=mode==='bad role'?['unknown']:mode==='extra argument'?['left','right']:[];
    await assert.rejects(resolve('--closed',...args));
    assert.equal(api.info(db,db.read(id)).state,'review');
    assert.equal(db.read(id).mask,3);
    assert.equal(db.claim(other,token),false);
    if(['owner','missing binding','worker','native','releasing','uncertain','no exit','live','compiler','child',
       'bad role','extra argument','original identity'].includes(mode))assert.deepEqual(calls,[]);
  });
}

test('closed recovery releases only the verified side, keeping the other wait and FIFO intact',async t=>{
  const {db,id,projects,resolve,queued,respond,calls,missing}=await stoppedTest(t);
  const right=queued(2,'waiting'),both=queued(3,'paired'),left=queued(1,'free');
  for(const ticket of [right,both,left])assert.equal(db.claim(ticket,token,true),false);
  const paused=ticket=>db.sql('SELECT blocker FROM offer_waits WHERE id=?').get(ticket).blocker;
  assert.equal(paused(left),id);
  const blocked=Promise.withResolvers(),entered=Promise.withResolvers();
  respond[projects.right]=async()=>{entered.resolve();await blocked.promise;throw missing();};
  const slow=resolve('--closed','right');
  try{
    await entered.promise;
    assert.equal(db.claim(left,token),false);
    await resolve('--closed','left');
    assert.deepEqual(calls,[projects.right,projects.left]);
    assert.equal(db.read(id).mask,2);
    assert.equal(db.read(id).state,'review');
    assert.equal(paused(left),null);
    assert.equal(paused(right),id);
    assert.equal(paused(both),id);
    assert.equal(db.claim(left,token),true);
    assert.equal(db.claim(right,token),false);
    assert.equal(db.claim(both,token),false);
    await assert.rejects(resolve('--closed','left'),/Use resolve/);
  }finally{blocked.resolve();await assert.rejects(slow,/changed/);}
  assert.equal(db.read(id).mask,2);
  await resolve('--closed');
  assert.equal(db.read(id).state,'failed');
  assert.equal(paused(right),null);
  assert.equal(db.claim(right,token),true);
  assert.equal(db.claim(both,token),false);
});

for(const mode of ['ready','not idle','busy','playing','dirty','wrong project','same pid','stopped again']){
  test('closed recovery can return a restarted side only after an independent read: '+mode,async t=>{
    const {db,id,projects,resolve,respond,calls,queued,automation}=await stoppedTest(t);
    const left=queued(1),right=queued(2,'peer');
    const pid=mode==='same pid'?71:81;
    respond[projects.left]=()=>({envelope:{data:{instances:[{
      role:'main',projectPath:projects.left,pid,state:mode==='busy'?'compiling':'ready'}]}}});
    automation.mock.mockImplementation(async function(name){
      assert.equal(name,'vm_auto_editor_state');
      assert.equal(this.projectPath,projects.left);
      return {result:{projectPath:mode==='wrong project'?projects.right:projects.left,isPlaying:mode==='playing',
        isPaused:false,isIdle:mode!=='not idle',isCompiling:false,isUpdating:false,isChangingPlayMode:false,
        sceneDirty:mode==='dirty',activeScenePath:'Assets/Main.unity'}};
    });
    if(mode==='stopped again')delete respond[projects.left];
    const verify=resolve('--reopened','left');
    if(mode==='ready'){
      await verify;
      assert.equal(db.read(id).mask,2);
      assert.match(db.read(id).reason,/Verified reopened left/);
      assert.equal(db.claim(left,token),true);
    }else{
      await assert.rejects(verify);
      assert.equal(db.claim(left,token),false);
      assert.equal(db.read(id).mask,3);
    }
    assert.equal(db.read(id).state,'review');
    assert.equal(db.claim(right,token),false);
    assert.deepEqual(calls,[projects.left]);
  });
}

function noInstances(oneshot=false){
  const result={success:false,errors:[{code:'STATUS_NO_INSTANCES',message:'No visible instances.'}]};
  return new UnityCliError('cli_command_failed','STATUS_NO_INSTANCES',
    oneshot?{commandMode:'oneshot',result}:{response:{envelope:result}});
}

for(const mode of ['temporary','failed script','empty','automation','counters','replaced','stopped','gone','expired','wrong project']){
  test('test restoration requires positive confirmation of the original listener after a discovery gap: '+mode,async t=>{
    const {api,db,create,runtime,projects}=fixture(t,true,{inspectHost:async(cli,role)=>
      role==='right'&&(await cli.automation('host_state')).result.idle});
    const id=create('script'),next=create('compile','waiting');
    db.register(next,token);
    let now=1000,executions=0,compiles=0,serverReads=0,healthyReads=0,hostReads=0,probes=0;
    const waits=[],statusClients=new Set();
    const scriptCode=mode==='failed script'?1:0;
    const info=()=>api.info(db,db.read(id));
    runtime.now=()=>now;
    runtime.pause=async ms=>{
      assert.equal(ms,5000);
      assert.equal(db.claim(next,token),false);
      const view=info();
      assert.equal(view.testStage,'script-exited');
      assert.equal(view.nativePending,false);
      waits.push(view.reason);
      now+=ms;
      await flush();
    };
    runtime.inspectEditors=api.services.inspectEditors;
    runtime.refreshState=api.services.refreshState;
    runtime.compile=async mask=>{assert.equal(mask,1);compiles++;return {code:0,output:'compiled'};};
    runtime.execute=async()=>{executions++;return {code:scriptCode,output:'original result'};};
    t.mock.method(process,'kill',(pid,signal)=>{
      assert.equal(signal,0);
      if(pid===92){
        probes++;
        if(mode==='gone')throw Object.assign(Error('no such process'),{code:'ESRCH'});
      }else assert.equal(pid,process.pid);
      return true;
    });
    t.mock.method(UnityCliClient.prototype,'request',async function(args){
      const root=this.projectPath,right=root===projects.right;
      assert.deepEqual(args,['status','--project-path',root]);
      if(executions&&right){
        serverReads++;
        statusClients.add(this);
        if(mode==='empty'&&serverReads===1)return {envelope:{data:{instances:[]}}};
        if(mode==='expired'||mode!=='empty'&&mode!=='automation'&&mode!=='counters'&&serverReads<=3)throw noInstances();
      }else if(executions)healthyReads++;
      const pid=right?executions&&mode==='replaced'?93:92:91;
      return {envelope:{data:{instances:[{role:'main',projectPath:root,pid,state:'ready'}]}}};
    });
    t.mock.method(UnityCliClient.prototype,'automation',async function(command){
      const root=this.projectPath,right=root===projects.right;
      if(command==='vm_pt_queue_refresh_state'){
        if(executions&&right&&mode==='counters'&&serverReads===1)throw noInstances(true);
        return {result:{...state,project:root}};
      }
      if(command==='host_state'){
        if(executions)hostReads++;
        return {result:{idle:true}};
      }
      assert.equal(command,'vm_auto_editor_state');
      if(executions&&right&&mode==='automation'&&serverReads===1)throw noInstances(true);
      return {result:{projectPath:right&&executions&&mode==='wrong project'?projects.left:root,
        isPlaying:right&&!(executions&&mode==='stopped'),isPaused:false,isIdle:true,sceneDirty:false,
        isCompiling:false,isUpdating:false,isChangingPlayMode:false,activeScenePath:'Assets/Listener.unity'}};
    });
    await api.work(db,id,token,{kind:'script',mask:3,test:true,build:1,allowHost:true},runtime);
    const view=info();
    const confirmed=['temporary','failed script','empty','automation','counters'].includes(mode);
    assert.equal(view.state,confirmed?(scriptCode?'failed':'succeeded'):'review',view.reason);
    assert.equal(view.scriptExitCode,scriptCode);
    assert.equal(db.result(id).output,'original result');
    assert.equal(executions,1);
    assert.equal(compiles,1);
    assert.equal(db.claim(next,token),confirmed);
    assert.ok(probes>0);
    for(const note of waits)assert.match(note,/STATUS_NO_INSTANCES.*PID 92/);
    if(mode==='temporary'||mode==='failed script'){
      assert.equal(waits.length,3);
      assert.equal(healthyReads,2);
      assert.equal(statusClients.size,1);
      assert.equal(hostReads,1);
    }
    if(mode==='gone'){assert.match(view.reason,/Editor closed/);assert.equal(waits.length,0);}
    if(mode==='expired'){
      assert.equal(waits.length,36);
      assert.equal(healthyReads,1);
      assert.match(view.reason,/STATUS_NO_INSTANCES.*PID 92/);
    }
    if(mode==='replaced')assert.match(view.reason,/instance changed/);
    if(mode==='stopped')assert.match(view.reason,/listener was stopped/);
    if(mode==='wrong project')assert.match(view.reason,/Unconfirmed Editor identity/);
    if(!confirmed)assert.equal(hostReads,0);
  });
}

test('initial discovery has no previous PID and cannot guess an Editor from a live process',async t=>{
  const {api}=fixture(t);
  t.mock.method(UnityCliClient.prototype,'request',async()=>{throw noInstances();});
  t.mock.method(UnityCliClient.prototype,'automation',assert.fail);
  const states=await api.services.inspectEditors(1);
  assert.deepEqual(states,[{side:'project',closed:true}]);
  assert.throws(()=>api.services.obstacle({kind:'script',test:true},states),/Editor closed/);
  assert.equal(api.services.obstacle({kind:'open'},states),'');
});

test('at the serial reserve a completed compile must leave the old domain before Play, without delaying its sibling',async t=>{
  const {api,db,id,run,left,right,runtime,next,started}=harness(t,{kind:'script',resources:{...enough,free:1024*MiB}});
  const grant=Promise.withResolvers();
  let now=1000,reads=0,tests=0;
  runtime.now=()=>now;
  runtime.pause=async ms=>{await grant.promise;now+=ms;};
  const compile=api.services.compile;
  t.mock.method(api.services,'compile',(mask,child,budget)=>compile(mask,child,{...budget,manual:()=>true,
    readRefresh:async role=>{
      if(role===2||!reads++)return [state];
      if(reads===2)return [{...state,compilations:3}];
      return [{...state,compilations:3,domains:2}];
    }
  }));
  runtime.inspectEditors=async(mask,observe)=>{
    if(observe)observe(mask===1?'left':'right','vm_auto_editor_state');
    return [{...ready,side:'left'},{...ready,side:'right',pid:5}];
  };
  runtime.execute=async()=>{tests++;return {code:0};};
  const ticket=run();
  left.resolve({...good,data:{...good.data,status:'completed'}});
  await flush();
  try{
    assert.deepEqual(started,['left','right']);
    right.resolve({...good,data:{...good.data,status:'up_to_date'}});
    await flush();
    const [a,b]=db.compilers(id);
    assert.equal(a.editorCheck,'pending');
    assert.match(a.timing.lastUnmet,/Waiting for domain/);
    assert.equal(a.timing.exitToEditorStateMs,0);
    assert.equal(b.editorCheck,'verified');
    assert.equal(db.claim(next,token),false);
    assert.equal(tests,0);
  }finally{right.resolve(good);grant.resolve();await ticket;}
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.equal(db.compilers(id)[0].editorCheck,'verified');
  assert.equal(tests,1);
  assert.equal(reads,3);
});

// A lost counter invalidates an idle snapshot. Hold the recovery read
// open: both the fresh Editor state and the cross-project observation
// must be real, and neither one may release the pair on its own.
for(const mode of ['once','twice','changed','extra compile','peer changed'])
test('a refresh timeout keeps the checks fresh without a redundant return probe: '+mode,async t=>{
  const {api,db,runtime,id,run,next,left,right}=harness(t);
  const peer=Promise.withResolvers(),counter=Promise.withResolvers();
  const checks=[0,0],counts=[0,0];
  let now=1000;
  const compile=api.services.compile;
  runtime.now=()=>now;
  runtime.pause=async ms=>{now+=ms;await flush();};
  t.mock.method(api.services,'compile',(mask,child,budget)=>compile(mask,child,{...budget,manual:()=>true,
    readRefresh:async mask=>{
      const n=++counts[mask-1];
      if(n===1)return [state];
      if(n===2||mode==='twice'&&n===3){
        now+=30000;
        throw new UnityCliError('cli_deadline','timeout');
      }
      await counter.promise;
      now+=1332;
      return [{...state,compilations:mode==='extra compile'?4:3,domains:2}];
    }
  }));
  runtime.inspectEditors=async(mask,step)=>{
    const pair=[{...ready,side:'left'},{...ready,side:'right',pid:5}];
    if(!step)return pair;
    const index=mask-1,call=++checks[index],editor=pair[index];
    if(index&&call===3){
      await peer.promise;
      if(mode==='peer changed')editor.pid=99;
    }
    if(!index)now+=call===1?5170:4365;
    step(editor.side,'vm_auto_editor_state');
    if(!index)now+=call===1?6918:25057;
    if(!index&&call===2&&mode==='changed')editor.pid=999;
    return [editor];
  };
  const ticket=run();
  right.resolve(good);await flush();
  left.resolve({...good,data:{...good.data,status:'completed'}});
  try{
    await flush();
    if(mode!=='changed'){
      assert.deepEqual(checks,[mode==='twice'?3:2,3]);
      assert.equal(db.read(id).state,'running');
      assert.equal(db.claim(next,token),false);
      const [a,b]=db.compilers(id);
      assert.equal(a.timing.step,'vm_pt_queue_refresh_state');
      assert.equal(b.editorCheck,'rechecking');
      assert.equal(a.timing.refreshChecks.results.cli_deadline.calls,mode==='twice'?2:1);
      assert.equal(a.timing.refreshChecks.results.cli_deadline.maxMs,30000);
      counter.resolve();
      await flush();
      assert.equal(db.claim(next,token),false);
    }
  }finally{peer.resolve();counter.resolve();await ticket;}
  const ok=['once','twice'].includes(mode);
  assert.equal(db.read(id).state,ok?'succeeded':'review',db.read(id).reason);
  assert.equal(db.claim(next,token),ok);
  if(mode==='once'){
    const [a,b]=db.compilers(id);
    assert.equal(a.timing.peerCheck,undefined);
    assert.equal(a.timing.refreshChecks.recheckStatusMs,4365);
    assert.equal(a.timing.refreshChecks.recheckEditorMs,25057);
    assert.equal(a.timing.refreshChecks.results.confirmed.totalMs,1332);
    assert.equal(a.timing.exitToVerifiedMs-a.timing.exitToStableMs,60754);
    assert.equal(b.timing.peerCheck.probes,2);
    assert.deepEqual(checks,[2,3]);
  }
  if(mode==='changed')assert.equal(counts[0],2);
  if(mode==='extra compile')assert.match(db.read(id).reason,/Unexpected compilation count/);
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
    log.append('\tFinalizeReload (16315ms)\n\t\tProcessInitializeOnLoadAttributes (3114ms)\n');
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
  else assert.deepEqual(timing.engine,{file:'EditorCli.log',tundraReports:1,tundraMs:61830,domainReloadMs:mode==='multiple'?null:22297,
    ...(mode==='unique'?{finalizeReloadMs:16315,initializeOnLoadMs:3114}:{})});
});

// Simulate the state handshake separately from recompile and the Editor's
// main-thread queries. Each status request is still bound to the same root.
for(const mode of ['busy','timeout','mid-request','stopped','no end','rotate','changed','invalid','unlisted']){
  test('compiler status sessions, reload evidence and release: '+mode,async t=>{
    const {api,db,create,runtime,root}=fixture(t);
    const id=create('compile'),next=create('compile','other');
    db.register(next,token);
    const log=editorLog(t,'EditorCli.log','Begin MonoManager ReloadAssembly\nPipeline Server stopped\n');
    const stop=()=>log.append('Begin MonoManager ReloadAssembly\r\nPipeline Server stopped\r\n'+
      'Pipeline: unhandled error serving POST /api/exec: System.ObjectDisposedException: Cannot access a disposed object.\r\n');
    const clients=[],closed=[],sleeps=[];
    t.mock.method(process,'kill',(pid,signal)=>{
      assert.equal(signal,0);
      assert.ok(pid===ready.pid||pid===process.pid);
      return true;
    });
    let time=1000,launched=0,reads=0,queries=0;
    runtime.now=()=>time;
    runtime.inspectEditors=(mask,observe,session)=>observe?api.services.inspectEditors(mask,observe,session):[ready];
    runtime.pause=async ms=>{
      assert.equal(db.claim(next,token),false);
      assert.equal(queries,0);
      sleeps.push(ms);
      time+=ms;
      if(sleeps.length===4){
        if(mode==='rotate')log.rotate();
        else if(mode!=='no end')log.append('Scripting: successfully reloaded assembly\r\nDomain Reload Profiling: 3851ms\r\n');
      }
      await flush();
    };
    runtime.execute=(spec,id,token,child,budget)=>api.services.compile(1,child,{...budget,manual:()=>true,
      readRefresh:async()=>[reads++?{...state,domains:2,compilations:3}:state],
      launch(){
        launched++;
        if(['stopped','rotate','no end','changed'].includes(mode))stop();
        return fakeProcess(13,{...good,data:{...good.data,status:'completed'}});
      }});
    const close=UnityCliClient.prototype.close;
    t.mock.method(UnityCliClient.prototype,'close',function(){
      if(clients.includes(this))closed.push(this);
      close.call(this);
    });
    t.mock.method(UnityCliClient.prototype,'request',async function(args,{timeoutMs}){
      assert.deepEqual(args,['status','--project-path',root]);
      assert.equal(timeoutMs,20000);
      assert.equal(this.projectPath,root);
      clients.push(this);
      const n=clients.length;
      if(mode==='mid-request'&&n===1)stop();
      if(mode==='unlisted'&&n===1)throw noInstances();
      if(mode==='timeout'&&n===2){time+=20000;throw new UnityCliError('cli_deadline','test deadline');}
      if(mode==='invalid')throw new UnityCliError('cli_protocol_invalid','invalid frame');
      time+=6000;
      if(mode==='busy'&&n<=21||mode==='timeout'&&n===1){
        const code=n<=14?'STATUS_PIPELINE_LOAD_PENDING':'STATUS_ALL_UNREACHABLE';
        throw new UnityCliError('cli_command_failed',code,{response:{envelope:{errors:[{code}]}}});
      }
      return {envelope:{data:{instances:[{role:'main',projectPath:root,state:'ready',pid:mode==='changed'?99:4}]}}};
    });
    t.mock.method(UnityCliClient.prototype,'automation',async name=>{
      assert.equal(name,'vm_auto_editor_state');
      queries++;
      return {result:{projectPath:root,isPlaying:false,isPaused:false,isIdle:true,isCompiling:false,
        isUpdating:false,isChangingPlayMode:false}};
    });
    await api.work(db,id,token,{kind:'compile',mask:1},runtime);
    const row=db.read(id),{timing}=db.compilers(id)[0];
    const ok=mode!=='changed'&&mode!=='invalid';
    assert.equal(row.state,ok?'succeeded':'review',row.reason);
    assert.equal(db.claim(next,token),ok);
    assert.equal(launched,1);
    assert.equal(queries,Number(ok)); // reject a replacement before automation
    assert.equal(reads,ok?2:1);
    assert.deepEqual(closed,[...new Set(clients)]);
    assert.equal(closed.length,mode==='timeout'?2:1);
    if(mode==='busy'){
      assert.equal(timing.probes,22);
      assert.equal(timing.statusElapsedMs,132000);
      assert.deepEqual(timing.statusBreakdown,{shellStarts:1,shellReuses:21,results:{
        STATUS_PIPELINE_LOAD_PENDING:{calls:14,totalMs:84000,maxMs:6000},
        STATUS_ALL_UNREACHABLE:{calls:7,totalMs:42000,maxMs:6000},
        reachable:{calls:1,totalMs:6000,maxMs:6000}}});
      assert.deepEqual(sleeps,[]);
    }else if(mode==='timeout'){
      assert.equal(timing.statusBreakdown.shellStarts,2);
      assert.equal(timing.statusBreakdown.shellReuses,1);
      assert.equal(timing.statusBreakdown.results.cli_deadline.totalMs,20000);
      assert.equal(clients[0],clients[1]);
      assert.notEqual(clients[1],clients[2]);
    }else if(mode==='unlisted'){
      assert.deepEqual(sleeps,[5000]);
      assert.equal(timing.statusBreakdown.results.STATUS_NO_INSTANCES.calls,1);
      assert.equal(timing.statusBreakdown.shellReuses,1);
      assert.match(timing.lastUnmet,/STATUS_NO_INSTANCES.*PID 4/);
      assert.equal(timing.step,null);
    }else if(mode==='invalid'){
      assert.equal(timing.statusBreakdown.results.error.calls,1);
      assert.equal(timing.step,'status_failed');
    }else{
      assert.equal(sleeps.length,mode==='no end'?20:4);
      assert.ok(sleeps.every(ms=>ms===1000));
      assert.equal(timing.pipelineWaitMs,sleeps.length*1000);
      assert.equal(timing.probes,mode==='mid-request'?2:1);
      if(ok&&mode!=='rotate')assert.equal(timing.engine.disposedExecResponses,1);
      if(mode==='changed')assert.match(row.reason,/instance changed/);
    }
  });
}

// Replay a long reset with the Pipeline descriptor appearing only in the
// final minute. The announcement alone can never count as progress.
for(const mode of ['new descriptor','late answer','still not ready','old descriptor','repeat','other output',
  'gone','ambiguous','unreachable','different editor','without domain','compile'])
test('a migration gets at most one extra check window for a recent reload milestone: '+mode,async t=>{
  const {api,db,create,runtime}=fixture(t);
  const kind=mode==='compile'?'compile':'migration',id=create(kind),next=create('compile','other');
  db.register(next,token);
  const log=editorLog(t,'EditorCli.log','earlier output\n'),descriptor='Pipeline: Descriptor written to project\n';
  const editor={...ready,dirty:false,scene:'Assets/Main.unity'};
  const checks=[];
  let now=0,dispatched=0,refreshes=0,late=false;
  const at=mode==='late answer'?186000:200000;
  runtime.now=()=>now;
  t.mock.method(process,'kill',(pid,signal)=>{
    assert.equal(signal,0);
    if(pid===ready.pid&&mode==='gone'&&now>=160000)throw Object.assign(Error('gone'),{code:'ESRCH'});
    return true;
  });
  function advance(ms){
    now+=ms;
    if(!late&&now>=150000){
      late=true;
      if(mode==='ambiguous')log.append('Begin MonoManager ReloadAssembly\n');
      if(mode==='other output')log.append('Ordinary output\n');
      else if(mode!=='old descriptor')log.append(descriptor);
    }
  }
  runtime.pause=async ms=>{
    if(db.read(id).state==='held'){db.requestMigration(id,'final');return;}
    assert.equal(db.claim(next,token),false);
    await flush();advance(ms);
  };
  runtime.inspectEditors=async(mask,observe)=>{
    if(!observe)return [editor];
    checks.push(now);
    if(mode==='late answer'&&now===175000)advance(12000);
    if(checks.at(-1)<at||mode==='still not ready')
      return [{side:editor.side,stable:false,pending:true,pendingCode:mode==='unreachable'?'STATUS_ALL_UNREACHABLE':'STATUS_NOT_READY',
        busy:'Unity status pending'}];
    return [{...editor,pid:mode==='different editor'?51:editor.pid}];
  };
  runtime.compile=(mask,child,budget)=>api.services.compile(1,child,{...budget,manual:()=>true,
    sleep:runtime.pause,readRefresh:async()=>[refreshes++?{...state,compilations:3,domains:mode==='without domain'?1:2}:state],
    launch(){
      dispatched++;
      log.append('Begin MonoManager ReloadAssembly\nPipeline Server stopped\n');
      if(['old descriptor','repeat'].includes(mode))log.append(descriptor);
      return fakeProcess(13,{...good,data:{...good.data,status:'completed'}});
    }});
  runtime.execute=(spec,id,token,child,budget)=>runtime.compile(1,child,budget);
  await api.work(db,id,token,{kind,mask:1},runtime);
  const granted=['new descriptor','late answer','still not ready','different editor','without domain'].includes(mode);
  const passes=mode==='new descriptor'||mode==='late answer';
  const row=db.read(id),{timing}=db.compilers(id)[0];
  assert.equal(row.state,passes?'succeeded':'review',row.reason);
  assert.equal(db.claim(next,token),passes);
  assert.equal(dispatched,1);
  assert.equal(timing.reloadProgress?.extensionUntil,granted?240000:undefined);
  if(granted)assert.equal(timing.reloadProgress.extensionStage,'server_start');
  if(passes)assert.ok(now>=at&&now<240000);
  if(!granted)assert.equal(now,180000);
  if(mode==='still not ready')assert.equal(now,240000);
  assert.ok(checks.every(ms=>ms<240000));
});

// Exercise both the normal readback and the contradictory-result check.
// Synthetic phase times, real Unity log markers. A status sent at 20, 30,
// 40 or 50s takes 10s and cannot succeed before the server restarts at 57s.
for(const mode of ['baseline','progress','previous failure','late progress','silent','repeat','replaced',
  'gone','unknown PID','ambiguous','descriptor','input changed','deadline','timer deadline',
  'slow pending','pending restart','pending rotation','pending mixed','pending plugins','pending modes','pending types']){
  test('bounded Pipeline pause: '+mode,async t=>{
    const {api,db,create,runtime,root}=fixture(t);
    const id=create('compile'),next=create('compile','other');
    db.register(next,token);
    let now=0,counters=0,commands=0,confirmations=0,dispatches=0;
    const probes=[],stages=new Set();
    const log=editorLog(t,'EditorCli.log','old log\n');
    const steps=[
      [15000,'Refreshing native plugins compatible for Editor in 8.04 ms, found 3 plugins.'],
      [32000,'[MODES] ModeService[none].Initialize'],
      [48000,'TypeManager.Initialize took: 1487ms'],
      [57000,'Start HTTP server: port:7801']
    ];
    const stage=['pending plugins','pending modes','pending types'].indexOf(mode);
    function advance(ms){
      now+=ms;
      if(mode==='repeat')log.append(steps[0][1]+'\nnot a stage\n');
      if(mode==='ambiguous'&&now===3000)log.append('Begin MonoManager ReloadAssembly\n');
      if(mode==='descriptor'&&now===6000||(mode==='pending restart'||stage>=0)&&now===29000)
        log.append('Pipeline: Descriptor written to project\n');
      if(mode==='pending rotation'&&now===29000)log.rotate();
      if(['progress','previous failure','replaced','input changed','late progress'].includes(mode)){
        while(steps.length&&steps[0][0]<=now){
          const [at,line]=steps.shift();
          if(mode!=='late progress'||at!==15000)log.append(line+'\n');
        }
      }
      if(mode==='deadline'&&now===30000)log.append(steps[0][1]+'\n');
    }
    t.mock.method(process,'kill',(pid,signal)=>{
      assert.equal(signal,0);
      if(pid===process.pid)return true;
      assert.equal(pid,ready.pid);
      if(now>=5000&&['gone','unknown PID'].includes(mode))
        throw Object.assign(Error('liveness unavailable'),{code:mode==='gone'?'ESRCH':'EPERM'});
      return true;
    });
    runtime.now=()=>now;
    runtime.pause=async ms=>{
      assert.equal(db.claim(next,token),false);
      const timing=db.compilers(id)[0].timing;
      if(timing.step==='pipeline_stopped'){
        assert.equal(ms,1000);
        stages.add(timing.reloadProgress.stage);
      }
      // Let the joint deadline be set before advancing the simulated clock.
      await flush();
      advance(ms);
    };
    runtime.inspectEditors=(mask,step,session)=>step?api.services.inspectEditors(mask,step,session):[ready];
    runtime.execute=(spec,id,token,child,budget)=>api.services.compile(1,child,{...budget,manual:()=>true,
      sleep:runtime.pause,
      readRefresh:async()=>[counters++?{...state,domains:2,compilations:mode==='input changed'?4:3}:state],
      launch(_,args){
        if(args.at(-1)==='recompile_status'){
          confirmations++;
          return fakeProcess(14,{status:'completed',failed:false,compilationFailed:false,errors:[]});
        }
        dispatches++;
        log.append('Begin MonoManager ReloadAssembly\nPipeline Server stopped\n');
        if(stage>=0)log.append(steps[stage][1]+'\n');
        if(mode==='repeat')log.append(steps[0][1]+'\n');
        return fakeProcess(13,{...good,data:{...good.data,status:'completed',compilationFailed:mode==='previous failure'}});
      }});
    t.mock.method(UnityCliClient.prototype,'request',async function(args){
      assert.deepEqual(args,['status','--project-path',root]);
      probes.push(now);
      assert.equal(db.claim(next,token),false);
      if(mode==='gone')throw noInstances();
      if(mode==='slow pending'||mode.startsWith('pending ')&&now<29000){
        advance(7000);
        const code='STATUS_PIPELINE_LOAD_PENDING',errors=[{code}];
        if(mode==='pending mixed')errors.push({code:'STATUS_ALL_UNREACHABLE'});
        throw new UnityCliError('cli_command_failed',code,{response:{envelope:{errors}}});
      }
      if(mode==='timer deadline'){
        advance(2000);
        const code='STATUS_ALL_UNREACHABLE';
        throw new UnityCliError('cli_command_failed',code,{response:{envelope:{errors:[{code}]}}});
      }
      if(['baseline','progress','previous failure','late progress','deadline'].includes(mode)&&
          (now<57000||mode==='deadline')){
        advance(10000);
        const code='STATUS_ALL_UNREACHABLE';
        throw new UnityCliError('cli_command_failed',code,{response:{envelope:{errors:[{code}]}}});
      }
      return {envelope:{data:{instances:[{role:'main',projectPath:root,state:'ready',pid:mode==='replaced'?99:4}]}}};
    });
    t.mock.method(UnityCliClient.prototype,'automation',async name=>{
      assert.equal(name,'vm_auto_editor_state');
      commands++;
      return {result:{projectPath:root,isPlaying:false,isPaused:false,isIdle:true,isCompiling:false,
        isUpdating:false,isChangingPlayMode:false}};
    });
    await api.work(db,id,token,{kind:'compile',mask:1},runtime);
    const row=db.read(id),{timing}=db.compilers(id)[0],evidence=timing.reloadProgress;
    const review=['gone','replaced','input changed','deadline','timer deadline','slow pending'].includes(mode);
    assert.equal(row.state,review?'review':'succeeded',row.reason);
    assert.equal(db.claim(next,token),!review);
    assert.equal(dispatches,1);
    assert.equal(confirmations,Number(mode==='previous failure'));
    assert.equal(commands,mode==='previous failure'?2:review&&mode!=='input changed'?0:1);
    assert.equal(counters,commands?2:1);
    if(mode==='baseline')assert.deepEqual(probes,[20000,30000,40000,50000,60000]);
    if(['progress','previous failure','replaced','input changed'].includes(mode)){
      assert.deepEqual([...stages],['stopped','plugins','modes','types']);
      assert.deepEqual(probes,mode==='previous failure'?[57000,57000]:[57000]);
      assert.equal(evidence.resumedBy,'server_start');
    }
    if(mode==='late progress')assert.deepEqual(probes,[20000,30000,57000]);
    if(['silent','repeat'].includes(mode)){
      assert.deepEqual(probes,[20000]);
      assert.equal(evidence.resumedBy,'no_progress');
    }
    if(['gone','unknown PID'].includes(mode)){
      assert.deepEqual(probes,[5000]);
      assert.equal(evidence.resumedBy,'pid_unconfirmed');
    }
    if(mode==='ambiguous')assert.deepEqual(probes,[3000]);
    if(mode==='descriptor')assert.deepEqual(probes,[6000]);
    if(mode==='slow pending'){
      assert.deepEqual(probes.slice(0,6),[20000,34000,48000,62000,76000,83000]);
      assert.equal(evidence.loadPendingPauses,4);
      assert.equal(evidence.observedAt,0);
      assert.equal(timing.step,'verification_timeout');
      // Same 180s cutoff and 7s status response time. 23 attempts without pacing.
      assert.equal(now,181000);
      assert.equal(probes.length,19);
      assert.equal(timing.pendingPipeline.calls,19);
      assert.equal(timing.pendingPipeline.statusMs,133000);
      assert.equal(timing.pendingPipeline.observedMs,181000);
      assert.match(compilerDurations(timing),/no-restart-observed=181.0s load-pending=19\/133.0s/);
      const blocker=api.info(db,db.read(next)).blockingReview;
      assert.deepEqual(blocker.compilers[0].pendingPipeline,timing.pendingPipeline);
    }
    if(mode==='pending mixed')assert.deepEqual(probes,[20000,27000,34000]);
    if(stage>=0||['pending restart','pending rotation'].includes(mode)){
      assert.deepEqual(probes,[20000,29000]);
      assert.equal(evidence.loadPendingPauses,1);
      assert.equal(timing.pendingPipeline,undefined);
    }
    if(mode==='timer deadline'){
      assert.equal(probes.at(-1),175000);
      assert.equal(now,180000);
    }
    if(mode==='deadline'){
      assert.equal(now,180000);
      assert.equal(timing.pipelineWaitMs,40000);
      assert.equal(timing.statusBreakdown.results.STATUS_ALL_UNREACHABLE.calls,14);
    }
  });
}

test('a post-refresh pause leaves the other Editor free to verify and still requires overlapping final checks',async()=>{
  const resume=Promise.withResolvers(),verified=[],reads=[];
  let now=0,waiting=false;
  const checks=editorChecks({sides:['left','right'],interval:5000,now:()=>now,note(){},
    sleep:async ms=>{
      assert.equal(ms,1000);
      waiting=true;
      await resume.promise;
      now+=ms;
    },
    issue:state=>state.busy,
    read:async side=>{
      reads.push(side);
      if(reads.length===1){now+=10000;return {side,busy:'unreachable'};}
      return {side,stable:true,serial:reads.length};
    },
    verified:state=>verified.push(state.side)});
  checks.start('left',{unloadRetry:()=>reads.length===1&&!waiting?'post_refresh_unload':undefined});
  await flush();
  assert.equal(waiting,true);
  checks.start('right');
  let done=false;
  const result=checks.finish().then(states=>{done=true;return states;});
  await flush();
  try{
    assert.deepEqual(reads,['left','right']);
    assert.deepEqual(verified,['right']);
    assert.equal(done,false);
  }finally{resume.resolve();}
  assert.deepEqual((await result).map(state=>state.serial),[3,4]);
  assert.deepEqual(reads,['left','right','left','right']);
});

// The server restarted inside the 80s observation window. Its next
// status spanned both the deadline and the final refresh. Model the
// same readiness for a witnessed transition and an unproven one.
for(const mode of ['crossed','unproven','quiet','already unloaded','early unload','late unload','rotated','partial',
  'new log','mixed','counter','new PID','still offline','no profile','no refresh','second reload','reachable']){
  test('status straddles the stopped Pipeline observation limit: '+mode,async t=>{
    const {api,db,create,runtime,root}=fixture(t),id=create('compile'),next=create('compile','other');
    assert.ok(db.register(next,token));
    const log=editorLog(t,'EditorCli.log','old\n'),{now,tick,timers}=memoryClock(t,0);
    const editor={...ready,pid:process.pid},calls=[],holds=[];
    const start='Unloading 0 Unused Serialized files (Serialized files now loaded: 0)\n';
    const end='Unloading 479 unused Assets / (1.7 MB). Loaded Objects now: 15617.\n';
    const restart=74501,failedAt=restart+12042;
    const unloadAt=failedAt+(mode==='late unload'?2101:2000);
    const readyAt=failedAt+(mode==='still offline'?26000:mode==='quiet'||mode==='already unloaded'?0:14133);
    let launches=0,reads=0,commands=0,unloading=false,unloaded=false;
    const advance=ms=>{
      if(!unloading&&now()+ms>=unloadAt&&!['quiet','already unloaded','no refresh'].includes(mode)){
        unloading=true;
        log.append(start);
      }
      if(unloading&&!unloaded&&now()+ms>=(mode==='early unload'?failedAt+4000:readyAt)){
        unloaded=true;
        log.append(end);
      }
      tick(480,ms);
    };
    runtime.now=now;
    runtime.inspectEditors=(mask,step,opts)=>step?api.services.inspectEditors(mask,step,opts):[editor];
    runtime.pause=async ms=>{
      assert.equal(db.claim(next,token),false);
      if(now()>=failedAt){
        const {timing}=db.compilers(id)[0];
        holds.push(timing.step);
        if(mode==='rotated')log.rotate();
        if(mode==='new log')log.add('Editor.log','other\n');
        if(mode==='partial')log.append('incomplete');
        if(mode==='second reload')log.append('Begin MonoManager ReloadAssembly\n');
      }
      advance(ms);
      if(now()===1000)log.append('Begin MonoManager ReloadAssembly\nPipeline Server stopped\n');
      if(now()===60501)log.append('TypeManager.Initialize took: 321ms\n');
      if(now()===restart)log.append('Start HTTP server: port:7801\n');
    };
    runtime.execute=(spec,id,token,child,budget)=>api.services.compile(1,child,{...budget,manual:()=>true,
      sleep:runtime.pause,readRefresh:async()=>{
        if(!reads++)return [state];
        advance(9128);
        return [{...state,domains:2,compilations:mode==='counter'?4:3}];
      },
      launch(){
        launches++;
        log.append(mode==='unproven'?'[ 1/2  0.1s] CopyFiles Library/ScriptAssemblies/Test.dll\n'+
          '*** Tundra build success (1 seconds), 1 item updated, 2 evaluated\n':
          'Reloading assemblies after forced synchronous recompile.\n');
        return fakeProcess(91,{...good,data:{...good.data,status:'completed'}});
      }});
    t.mock.method(UnityCliClient.prototype,'request',async args=>{
      assert.deepEqual(args,['status','--project-path',root]);
      calls.push(now());
      const fail=(code,more=[])=>{throw new UnityCliError('cli_command_failed',code,
        {response:{envelope:{errors:[{code},...more]}}});};
      if(calls.length<=2){
        advance(calls.length===1?7559:6942);
        if(calls.length===2)log.append('Refreshing native plugins compatible for Editor in 10.0 ms\n');
        fail('STATUS_PIPELINE_LOAD_PENDING');
      }
      if(calls.length===3){
        if(mode!=='no profile')log.append('Domain Reload Profiling: 84943ms\n');
        if(mode!=='no refresh')log.append('Asset Pipeline Refresh (id=1): Total: 87.414 seconds - Initiated by ForceDomainReload\n');
        if(mode==='already unloaded')log.append(start+end);
        advance(12042);
        if(mode!=='reachable')fail('STATUS_ALL_UNREACHABLE',mode==='mixed'?[{code:'OTHER'}]:[]);
      }else{
        if(readyAt-now()>11211){advance(11211);fail('STATUS_ALL_UNREACHABLE');}
        advance(Math.max(6892,readyAt-now()));
      }
      return {envelope:{data:{instances:[{role:'main',projectPath:root,state:'ready',pid:editor.pid+Number(mode==='new PID')}]}}};
    });
    t.mock.method(UnityCliClient.prototype,'automation',async name=>{
      assert.equal(name,'vm_auto_editor_state');
      commands++;
      advance(8985);
      return {result:{projectPath:root,isPlaying:false,isPaused:false,isIdle:true,isCompiling:false,
        isUpdating:false,isChangingPlayMode:false}};
    });
    await api.work(db,id,token,{kind:'compile',mask:1},runtime);
    const row=db.read(id),{timing}=db.compilers(id)[0],ok=!['counter','new PID'].includes(mode);
    assert.equal(row.state,ok?'succeeded':'review',row.reason);
    assert.equal(db.claim(next,token),ok);
    assert.equal(launches,1);
    assert.equal(commands,mode==='new PID'?0:1);
    assert.equal(reads,commands+1);
    assert.equal(timers.size,0);
    assert.deepEqual(calls.slice(0,3),[21000,35559,restart]);
    assert.equal(timing.reloadProgress.loadPendingPauses,1);
    const skip=['unproven','already unloaded','mixed','no profile','reachable'].includes(mode);
    const lost=['rotated','partial','new log','second reload'].includes(mode);
    const silent=mode==='quiet'||mode==='late unload';
    const count=skip?0:lost?1:silent?2:mode==='early unload'?4:7;
    const first=mode==='no refresh'?'refresh_finishing':'post_refresh_check';
    const before=mode==='no refresh'?count:Math.min(count,2);
    assert.deepEqual(holds,[...Array(before).fill(first),...Array(count-before).fill('post_refresh_unload')]);
    if(mode!=='reachable')assert.equal(calls[3],failedAt+count*1000);
    if(skip)assert.equal(timing.unloadRetry,undefined);
    else{
      const retry=timing.unloadRetry;
      assert.equal(retry.triggerPhase,mode==='no refresh'?'domain':'refresh');
      assert.equal(retry.until,failedAt+7000);
      if(mode!=='no refresh')assert.equal(timing.postRefreshCheckMs,Math.min(2,count)*1000);
      assert.equal(retry.resumedBy,lost?'evidence_changed':silent?'refreshed':mode==='early unload'?'unloaded':'limit');
      if(silent)assert.equal(timing.unloadWaitMs,undefined);
    }
    if(mode==='crossed'||mode==='unproven'){
      assert.equal(calls.length,mode==='crossed'?4:5);
      assert.equal(timing.exitToVerifiedMs,(mode==='crossed'?readyAt:failedAt+11211+6892)+8985+9128);
      assert.equal(timing.reloadProgress.reloadedAt,failedAt);
      if(mode==='crossed'){
        assert.match(compilerDurations(timing),/post-refresh-check=2\.0s unload-wait=5\.0s next-status=reachable/);
        assert.equal(timing.recovery.deferredMs,restart-7559-6942+7000);
      }
    }
    if(mode==='still offline'){
      assert.equal(timing.shellRenewal.outcome,'reachable');
      assert.equal(calls.length,5);
    }
  });
}

// The negative status and its closing log read can have different clocks.
// Hold readiness fixed across the paced run and the unproven control.
for(const mode of ['critical','normal','unknown','no unload','no refresh','second refresh','rotate','changed PID',
  'mixed','no profile','no announcement','wrong count','already done','still offline','late close','contradiction']){
  test('low memory at the closing status read: '+mode,async t=>{
    const {api,db,create,root,runtime}=fixture(t),id=create('compile'),next=create('compile','other');
    assert.ok(db.register(next,token));
    const log=editorLog(t,'EditorCli.log','prior\n'),{now,tick,timers}=memoryClock(t,0);
    const editor={...ready,pid:process.pid},calls=[],holds=[];
    const pressure=mode==='normal'?1024:mode==='unknown'?null:420;
    const refresh='Asset Pipeline Refresh (id=1): Total: 81.253 seconds - Initiated by StopAssetImportingV2(ForceSynchronousImport | ForceDomainReload)\n';
    const start='Unloading 0 Unused Serialized files (Serialized files now loaded: 0)\n';
    const end='Unloading 487 unused Assets / (1.5 MB). Loaded Objects now: 15633.\n';
    const restart=21000+7560+1000,reply=restart+12561;
    const readyAt=reply+(mode==='still offline'?30000:mode==='already done'?0:14903);
    let skew=0,loads=0,commands=0,reads=0,confirms=0,refreshed=false,unloading=false,done=false;
    const clock=()=>now()+skew;
    const advance=ms=>{
      const to=clock()+ms;
      if(!refreshed&&to>=reply+863&&mode!=='no refresh'){
        refreshed=true;
        log.append(refresh);
      }
      if(refreshed&&!unloading&&to>=reply+2869&&mode!=='no unload'){
        unloading=true;
        log.append(start);
      }
      if(unloading&&!done&&to>=readyAt){log.append(end);done=true;}
      tick(pressure,ms);
    };
    runtime.now=clock;
    runtime.inspectEditors=async(mask,step,opts)=>{
      if(!step)return [editor];
      const result=await api.services.inspectEditors(mask,step,opts);
      if(calls.length===2)skew=mode==='late close'?8000:4;
      return result;
    };
    runtime.pause=async ms=>{
      assert.equal(db.claim(next,token),false);
      if(clock()>=reply){
        const timing=db.compilers(id)[0].timing;
        holds.push(timing.step);
        if(mode==='rotate')log.rotate();
        if(mode==='second refresh'&&holds.length===2)
          log.append('Asset Pipeline Refresh (id=2): Total: 0.008 seconds - Initiated by RefreshV2(NoUpdateAssetOptions)\n');
      }
      advance(ms);
      if(clock()===1000)log.append('Begin MonoManager ReloadAssembly\nPipeline Server stopped\n');
      if(clock()===restart)log.append('Start HTTP server: port:7801\n');
    };
    runtime.execute=(spec,id,token,child,budget)=>api.services.compile(1,child,{...budget,manual:()=>true,
      sleep:runtime.pause,readRefresh:async()=>{
        if(!reads++)return [state];
        advance(1334);
        return [{...state,domains:2,compilations:mode==='wrong count'?4:3}];
      },
      launch(_,args){
        if(args.at(-1)==='recompile_status'){
          confirms++;
          return fakeProcess(29,{status:'completed',failed:false,compilationFailed:false,errors:[]});
        }
        loads++;
        log.append(mode==='no announcement'?'[ 1/2  0.1s] CopyFiles Library/ScriptAssemblies/Test.dll\n'+
          '*** Tundra build success (1 seconds), 1 item updated, 2 evaluated\n':
          'Reloading assemblies after forced synchronous recompile.\n');
        return fakeProcess(28,{...good,data:{...good.data,status:'completed',compilationFailed:mode==='contradiction'}});
      }});
    t.mock.method(UnityCliClient.prototype,'request',async(args,opts)=>{
      assert.deepEqual(args,['status','--project-path',root]);
      assert.equal(opts.timeoutMs,20000);
      assert.equal(db.claim(next,token),false);
      calls.push(clock());
      const fail=(code,extra=[])=>{throw new UnityCliError('cli_command_failed',code,
        {response:{envelope:{errors:[{code},...extra]}}});};
      if(calls.length===1){advance(7560);fail('STATUS_PIPELINE_LOAD_PENDING');}
      if(calls.length===2){
        advance(12561);
        // The log is already complete but the interval sampler hasn't seen
        // these bytes. They first appear when the failed request unwinds.
        if(mode!=='no profile')log.append('Domain Reload Profiling: 78319ms\n');
        if(mode==='already done')log.append(refresh+start+end);
        fail('STATUS_ALL_UNREACHABLE',mode==='mixed'?[{code:'OTHER'}]:[]);
      }
      const remaining=readyAt-clock();
      if(remaining>11621){advance(11621);fail('STATUS_ALL_UNREACHABLE');}
      advance(Math.max(11113,remaining));
      return {envelope:{data:{instances:[{role:'main',projectPath:root,state:'ready',pid:editor.pid+Number(mode==='changed PID')}]}}};
    });
    t.mock.method(UnityCliClient.prototype,'automation',async name=>{
      assert.equal(name,'vm_auto_editor_state');
      commands++;
      advance(13298);
      return {result:{projectPath:root,isPlaying:false,isPaused:false,isIdle:true,isCompiling:false,
        isUpdating:false,isChangingPlayMode:false}};
    });
    await api.work(db,id,token,{kind:'compile',mask:1},runtime);
    const row=db.read(id),{timing}=db.compilers(id)[0],ok=!['wrong count','changed PID'].includes(mode);
    assert.equal(row.state,ok?'succeeded':'review',row.reason);
    assert.equal(db.claim(next,token),ok);
    assert.equal(loads,1);
    assert.equal(commands,mode==='changed PID'?0:mode==='contradiction'?2:1);
    assert.equal(confirms,Number(mode==='contradiction'));
    assert.equal(timers.size,0);
    assert.deepEqual(calls.slice(0,2),[21000,restart]);
    const skip=['normal','unknown','mixed','no profile','no announcement','already done','late close'].includes(mode);
    // Contradictory verdicts use the direct status reader, with no
    // simulated four-millisecond delay from the normal inspection wrapper.
    const ticks=skip?0:mode==='rotate'?1:mode==='second refresh'?2:mode==='no unload'?3:mode==='contradiction'?7:6;
    if(mode!=='no profile'){
      assert.equal(holds.length,ticks);
      if(!skip){
        assert.equal(timing.unloadRetry.profileOnReturnMs,mode==='contradiction'?0:4);
        assert.equal(timing.unloadRetry.until,reply+7000);
        assert.equal(holds[0],'refresh_finishing');
        if(ticks>=3&&mode!=='no refresh')assert.deepEqual(holds.slice(1,3),['post_refresh_check','post_refresh_check']);
        if(ticks>3)assert.ok(holds.slice(3).every(s=>s===(mode==='no refresh'?'refresh_finishing':'post_refresh_unload')));
      }
      assert.equal(calls[2],reply+skew+1000*ticks);
    }
    if(skip)assert.equal(timing.unloadRetry,undefined);
    if(mode==='critical'||mode==='normal'||mode==='no announcement'){
      assert.equal(calls.length,mode==='critical'?3:4);
      assert.equal(timing.exitToVerifiedMs,reply+4+(mode==='critical'?6000:11621)+11113+13298+1334);
    }
  });
}

// The official request across the profile failed just before the forced
// refresh completed. Replay equal readiness and command costs with and
// without the forced-reload announcement. The log cannot supply readiness.
for(const mode of ['announced','unproven','no unload','no refresh','late response','rotate','mixed',
  'unbound','changed PID','bad counts','contradiction','new reload','not ready','ended','ordinary refresh','second announcement']){
  test('status failure across the domain profile before forced refresh: '+mode,async t=>{
    const {api,db,create,root,runtime}=fixture(t),id=create('compile'),next=create('compile','other');
    assert.ok(db.register(next,token));
    const log=editorLog(t,'EditorCli.log','old\n'),announced=mode!=='unproven';
    const {now,timers,tick}=memoryClock(t,announced?0:1000),editor={...ready,pid:process.pid};
    const stop='Begin MonoManager ReloadAssembly\nPipeline Server stopped\n';
    const refresh='Asset Pipeline Refresh (id=1): Total: 62.207 seconds - Initiated by StopAssetImportingV2(ForceSynchronousImport | ForceDomainReload)\n';
    const start='Unloading 0 Unused Serialized files (Serialized files now loaded: 0)\n';
    const end='Unloading 497 unused Assets / (1.6 MB). Loaded Objects now: 15597.\n';
    const first=21000,restart=first+6549+1000,miss=restart+12019;
    const readyAt=miss+(mode==='late response'?30000:16000),contradiction=mode==='contradiction';
    let launches=0,commands=0,reads=0,confirmations=0,unloaded=false,refreshed=false;
    const probes=[],wait=[];
    function advance(ms){
      const to=now()+ms;
      if(!refreshed&&to>=miss+2000&&mode!=='no refresh'){
        refreshed=true;
        log.append(refresh+(mode==='no unload'?'':start)+(mode==='ended'?end:''));
      }
      if(!unloaded&&to>=readyAt&&mode!=='no unload'){
        unloaded=true;
        log.append(end);
      }
      tick(1600,ms);
    }
    runtime.now=now;
    runtime.inspectEditors=(mask,step,opts)=>step?api.services.inspectEditors(mask,step,opts):[editor];
    runtime.pause=async ms=>{
      assert.equal(db.claim(next,token),false);
      if(now()>=miss){
        wait.push(db.compilers(id)[0].timing.step);
        assert.equal(ms,1000);
        if(mode==='rotate')log.rotate();
        if(mode==='ordinary refresh')log.append('Asset Pipeline Refresh (id=2): Total: 0.001 seconds - Initiated by RefreshV2(NoUpdateAssetOptions)\n');
        if(mode==='new reload')log.append('Reloading assemblies after forced synchronous recompile.\n');
      }
      advance(ms);
      if(now()===1000)log.append((mode==='second announcement'?'Reloading assemblies after forced synchronous recompile.\n':'')+stop);
      if(now()===restart)log.append('Start HTTP server: port:7800\n');
    };
    runtime.execute=(spec,id,token,child,budget)=>api.services.compile(1,child,{...budget,manual:()=>true,
      sleep:runtime.pause,readRefresh:async()=>{
        if(!reads++)return [state];
        advance(6099);
        return [{...state,domains:2,compilations:mode==='bad counts'?4:3}];
      },
      launch(_,args){
        if(args.at(-1)==='recompile_status'){
          confirmations++;
          return fakeProcess(28,{status:'completed',failed:false,compilationFailed:false,errors:[]});
        }
        launches++;
        log.append(announced?'Reloading assemblies after forced synchronous recompile.\n':stop);
        return fakeProcess(27,{...good,data:{...good.data,status:'completed',compilationFailed:contradiction}});
      }});
    t.mock.method(UnityCliClient.prototype,'request',async(args,opts)=>{
      assert.deepEqual(args,['status','--project-path',root]);
      assert.equal(opts.timeoutMs,20000);
      assert.equal(db.claim(next,token),false);
      probes.push(now());
      const fail=(code,extra=[])=>{
        throw new UnityCliError('cli_command_failed',code,{response:{envelope:{errors:[{code},...extra]}}});
      };
      if(probes.length===1){
        log.append('TypeManager.Initialize took: 1529ms\n');
        advance(6549);
        fail('STATUS_PIPELINE_LOAD_PENDING');
      }
      if(probes.length===2){
        log.append('Domain Reload Profiling: 59702ms\n');
        advance(12000);
        advance(19);
        if(mode==='not ready')throw notReady();
        if(mode==='unbound')throw new UnityCliError('cli_command_failed','STATUS_ALL_UNREACHABLE');
        fail('STATUS_ALL_UNREACHABLE',mode==='mixed'?[{code:'OTHER'}]:[]);
      }
      const remaining=readyAt-now();
      if(remaining>9718){
        advance(9718);
        fail('STATUS_ALL_UNREACHABLE');
      }
      advance(Math.max(6563,remaining));
      const pid=editor.pid+Number(mode==='changed PID');
      return {envelope:{data:{instances:[{role:'main',projectPath:root,state:'ready',pid}]}}};
    });
    t.mock.method(UnityCliClient.prototype,'automation',async name=>{
      assert.equal(name,'vm_auto_editor_state');
      commands++;
      advance(5303);
      return {result:{projectPath:root,isPlaying:false,isPaused:false,isIdle:true,isCompiling:false,
        isUpdating:false,isChangingPlayMode:false}};
    });
    await api.work(db,id,token,{kind:'compile',mask:1},runtime);
    const row=db.read(id),{timing}=db.compilers(id)[0];
    const ok=!['changed PID','bad counts'].includes(mode);
    assert.equal(row.state,ok?'succeeded':'review',row.reason);
    assert.equal(db.claim(next,token),ok);
    assert.equal(launches,1);
    assert.equal(commands,mode==='changed PID'?0:contradiction?2:1);
    assert.equal(confirmations,Number(contradiction));
    assert.equal(reads,mode==='changed PID'?1:2);
    assert.equal(timers.size,0);
    assert.deepEqual(probes.slice(0,2),[first,restart]);
    const skip=['mixed','unbound','unproven','second announcement'].includes(mode);
    const short=['rotate','new reload','ordinary refresh'].includes(mode);
    const ticks=skip?0:short?1:['no unload','ended'].includes(mode)?2:7;
    assert.equal(wait.length,ticks);
    assert.equal(probes[2],miss+ticks*1000);
    const before=mode==='no refresh'?ticks:Math.min(ticks,2);
    assert.deepEqual(wait,[...Array(before).fill('refresh_finishing'),...Array(ticks-before).fill('post_refresh_unload')]);
    if(skip)assert.equal(timing.unloadRetry,undefined);
    else{
      assert.equal(timing.unloadRetry.triggerPhase,'domain');
      assert.equal(timing.refreshWaitMs,before*1000);
      assert.equal(timing.unloadRetry.trigger,mode==='not ready'?'STATUS_NOT_READY':'STATUS_ALL_UNREACHABLE');
      assert.equal(timing.unloadRetry.until,miss+7000);
      assert.equal(timing.unloadRetry.resumedBy,short?'evidence_changed':
        mode==='no unload'?'refreshed':mode==='ended'?'unloaded':'limit');
      if(mode==='late response'){
        assert.equal(timing.unloadRetry.outcome,'STATUS_ALL_UNREACHABLE');
        assert.equal(timing.unloadRetry.ms,9718);
        assert.equal(timing.shellRenewal.outcome,'STATUS_ALL_UNREACHABLE');
        assert.equal(timing.statusBreakdown.shellStarts,2);
        assert.equal(timing.statusBreakdown.results.STATUS_ALL_UNREACHABLE.calls,3);
      }
    }
    if(mode==='announced'||mode==='unproven'){
      assert.equal(probes.length,announced?3:4);
      assert.equal(timing.exitToVerifiedMs,miss+(announced?16000:9718+6563)+5303+6099-(announced?0:1000));
      assert.equal(timing.shellRenewal?.triggerMs,announced?undefined:9718);
      if(announced){
        assert.deepEqual(timing.statusPhases,{beforeRestartMs:6549,restartToDomainMs:12000,
          domainToRefreshMs:19,afterRefreshMs:9000});
        assert.equal(Object.values(timing.statusPhases).reduce((sum,ms)=>sum+ms,0),timing.statusElapsedMs);
        assert.match(compilerDurations(timing),/refresh-wait=2\.0s unload-wait=5\.0s next-status=reachable/);
      }
    }
  });
}

// Replay the same unavailable interval with and without a witnessed unload.
// The clock moves inside failed requests as well as between them. No timer
// can substitute for a successful status, idle reply or domain check.
for(const mode of ['paired markers','no markers','finished','crossing','mixed','pending','silent','rotated','partial',
  'second log','second unload','other refresh','new PID','extra compilation','near deadline','contradiction','unknown PID','new log','silent offline','silent late']){
  test('post-refresh status during Unity asset unload: '+mode,async t=>{
    const {api,db,create,runtime,root}=fixture(t),id=create('compile'),next=create('compile','other');
    assert.ok(db.register(next,token));
    const log=editorLog(t,'EditorCli.log','old\n'),other=mode==='new log'?null:log.add('Editor.log','old\n');
    const {now,tick,timers}=memoryClock(t,0),editor={...ready,pid:process.pid};
    const begin='Unloading 0 Unused Serialized files (Serialized files now loaded: 0)\n';
    const end='Unloading 478 unused Assets / (1.6 MB). Loaded Objects now: 15590.\n';
    const refresh='Asset Pipeline Refresh (id=1): Total: 69.967 seconds - Initiated by StopAssetImportingV2(ForceSynchronousImport | ForceDomainReload)\n';
    const starts=[],holds=[];
    const contradiction=mode==='contradiction';
    let compiles=0,reads=0,commands=0,confirmations=0,ended=false;
    const first=12128,additional=mode==='near deadline'?11:0;
    const failedAt=3000+first+additional*12000+10002,availableAt=failedAt+(mode==='silent offline'?21000:6000);
    if(mode==='unknown PID')t.mock.method(process,'kill',(pid,signal)=>{
      assert.equal(signal,0);
      if(holds.length)throw Object.assign(Error('Unknown PID'),{code:'EPERM'});
      return true;
    });
    function advance(ms){
      if(!ended&&now()+ms>=availableAt&&!mode.startsWith('silent')&&mode!=='no markers'){
        log.append(end);
        ended=true;
      }
      tick(900,ms);
    }
    runtime.now=now;
    runtime.inspectEditors=(mask,step,opts)=>step?api.services.inspectEditors(mask,step,opts):[editor];
    runtime.pause=async ms=>{
      assert.equal(db.claim(next,token),false);
      const {timing}=db.compilers(id)[0];
      if(timing.step==='post_refresh_unload'){
        holds.push(ms);
        assert.equal(ms,1000);
        assert.match(timing.lastUnmet,/unload/);
        if(mode==='rotated')log.rotate();
        if(mode==='partial')log.append('incomplete');
        if(mode==='new log')log.add('Editor.log','new file\n');
        if(mode==='second log')other.append('another Editor\n');
        if(mode==='second unload')log.append(begin);
        if(mode==='other refresh')log.append('Asset Pipeline Refresh (id=2): Total: 0.008 seconds\n');
      }
      advance(ms+(mode==='silent late'&&holds.length===1?200:0));
      if(now()===3000)log.append('Start HTTP server: port:7800\n');
    };
    runtime.execute=(spec,id,token,child,budget)=>api.services.compile(1,child,{...budget,manual:()=>true,
      sleep:runtime.pause,readRefresh:async()=>{
        if(!reads++)return [state];
        advance(1256);
        return [{...state,domains:2,compilations:mode==='extra compilation'?4:3}];
      },
      launch(_,args){
        if(args.at(-1)==='recompile_status'){
          confirmations++;
          return fakeProcess(45,{status:'completed',failed:false,compilationFailed:false,errors:[]});
        }
        compiles++;
        log.append('Begin MonoManager ReloadAssembly\nPipeline Server stopped\n');
        return fakeProcess(44,{...good,data:{...good.data,status:'completed',compilationFailed:contradiction}});
      }});
    t.mock.method(UnityCliClient.prototype,'request',async function(args){
      assert.deepEqual(args,['status','--project-path',root]);
      assert.equal(db.claim(next,token),false);
      starts.push(now());
      if(starts.length===1){
        log.append('Domain Reload Profiling: 67359ms\n');
        if(mode!=='crossing')log.append(refresh+(mode==='no markers'?'':begin));
        if(mode==='finished'){log.append(end);ended=true;}
        advance(first);
        throw notReady();
      }
      if(starts.length<=additional+1){advance(12000);throw notReady();}
      if(now()<availableAt){
        if(mode==='crossing')log.append(refresh+begin);
        advance(starts.length===additional+2?10002:10314);
        const code=mode==='pending'?'STATUS_PIPELINE_LOAD_PENDING':'STATUS_ALL_UNREACHABLE';
        const errors=mode==='mixed'?[{code},{code:'OTHER'}]:[{code}];
        throw new UnityCliError('cli_command_failed',code,{response:{envelope:{errors}}});
      }
      advance(8982);
      return {envelope:{data:{instances:[{role:'main',projectPath:root,state:'ready',pid:editor.pid+Number(mode==='new PID'||mode==='unknown PID')}]}}};
    });
    t.mock.method(UnityCliClient.prototype,'automation',async name=>{
      assert.equal(name,'vm_auto_editor_state');
      commands++;
      advance(13142);
      return {result:{projectPath:root,isPlaying:false,isPaused:false,isIdle:true,isCompiling:false,
        isUpdating:false,isChangingPlayMode:false}};
    });
    await api.work(db,id,token,{kind:'compile',mask:1},runtime);
    const row=db.read(id),{timing}=db.compilers(id)[0];
    const replaced=mode==='new PID'||mode==='unknown PID';
    const ok=!replaced&&mode!=='extra compilation';
    assert.equal(row.state,ok?'succeeded':'review',row.reason);
    assert.equal(db.claim(next,token),ok);
    assert.equal(compiles,1);
    assert.equal(commands,replaced?0:contradiction?2:1);
    assert.equal(confirmations,Number(contradiction));
    assert.equal(reads,replaced?1:2);
    assert.equal(timers.size,0);
    const stopped=['unknown PID','new log','rotated','partial','second log','second unload','other refresh'].includes(mode);
    const delay=stopped?1:mode==='silent late'?8:mode.startsWith('silent')?9:
      ['paired markers','new PID','extra compilation','contradiction'].includes(mode)?6:0;
    assert.equal(holds.length,delay);
    const actual=delay*1000+(mode==='silent late'?200:0);
    assert.equal(timing.unloadWaitMs,actual||undefined);
    assert.deepEqual(starts.slice(0,additional+3),[3000,...Array.from({length:additional+1},(_,i)=>3000+first+i*12000),
      failedAt+actual]);
    if(!delay)assert.equal(timing.unloadRetry,undefined);
    else{
      assert.equal(timing.unloadRetry.resumedBy,stopped?'evidence_changed':mode.startsWith('silent')?'limit':'unloaded');
      assert.equal(timing.unloadRetry.outcome,stopped||mode==='silent offline'?'STATUS_ALL_UNREACHABLE':mode==='new PID'?'error':'reachable');
    }
    if(mode==='no markers'||mode==='paired markers'){
      const paced=mode==='paired markers';
      assert.equal(starts.length,paced?3:4);
      assert.equal(timing.exitToVerifiedMs,failedAt+(paced?6000:10314)+8982+13142+1256);
      assert.equal(timing.recovery.afterRefreshUnavailableMs,paced?10002:20316);
      assert.equal(timing.recovery.afterRefreshStatusMs,(paced?10002:20316)+8982);
      const legacy={...timing,reloadSamples:{...timing.reloadSamples}};
      delete legacy.reloadSamples.statusMsAtRefresh;
      delete legacy.recovery;
      assert.equal(timingView(legacy,false).recovery.afterRefreshStatusMs,timing.recovery.afterRefreshStatusMs);
      delete legacy.exitToEditorStateMs;
      assert.equal(timingView(legacy,false).recovery.afterRefreshStatusMs,undefined);
      assert.equal(timing.recovery.deferredMs,3000+(paced?6000:0));
      if(paced)assert.match(compilerDurations(timing),/status-after-refresh>=18\.9s unload-wait=6\.0s next-status=reachable/);
    }
  });
}

// A fresh process also missed the first status after a real reload. One
// failure across the transition does not implicate the original shell.
for(const mode of ['crossed','no profile','mixed','partial','rotated','other log','busy','new PID','counter','still offline',
  'refresh overlap','pending after','lost after','mixed after']){
  test('discovery across the final domain report: '+mode,async t=>{
    const {api,db,create,runtime,root}=fixture(t),id=create('compile'),next=create('compile','other');
    assert.ok(db.register(next,token));
    const log=editorLog(t,'EditorCli.log','prior\n'),other=log.add('Editor.log','prior\n');
    const {now,tick,timers}=memoryClock(t,0),editor={...ready,pid:process.pid};
    const move=ms=>tick(740,ms);
    const shells=[],retired=new Set(),close=UnityCliClient.prototype.close;
    const overlap=['refresh overlap','pending after','lost after','mixed after'].includes(mode);
    let reads=0,commands=0,compiles=0;
    t.mock.method(process,'cpuUsage',()=>({user:now()*2,system:now()}));
    t.mock.method(process.memoryUsage,'rss',()=>64*MiB);
    t.mock.method(UnityCliClient.prototype,'close',function(){
      if(shells.includes(this))retired.add(this);
      close.call(this);
    });
    runtime.now=now;
    runtime.inspectEditors=(mask,step,opts)=>step?api.services.inspectEditors(mask,step,opts):[editor];
    runtime.pause=async ms=>{
      assert.equal(db.claim(next,token),false);
      move(ms);
      if(now()===86159+3000)log.append('Start HTTP server: port:7801\nPipeline: Descriptor written to project\n');
    };
    runtime.execute=(spec,id,token,child,budget)=>api.services.compile(1,child,{...budget,manual:()=>true,
      sleep:runtime.pause,readRefresh:async()=>{
        if(!reads++)return [state];
        move(5565);
        return [{...state,domains:2,compilations:mode==='counter'?9:3}];
      },
      launch(){
        compiles++;
        return fakeProcess(341,Promise.resolve().then(()=>{
          move(86159);
          log.append('*** Tundra build success (76.81 seconds), 1 item updated, 2 evaluated\n'+
            'Begin MonoManager ReloadAssembly\nPipeline Server stopped\n');
          return {...good,data:{...good.data,status:'completed'}};
        }));
      }});
    t.mock.method(UnityCliClient.prototype,'request',async function(args){
      assert.deepEqual(args,['status','--project-path',root]);
      assert.equal(db.claim(next,token),false);
      shells.push(this);
      const fail=(code,mixed=false)=>{
        const errors=mixed?[{code},{code:'OTHER'}]:[{code}];
        throw new UnityCliError('cli_command_failed',code,{response:{envelope:{errors}}});
      };
      if(shells.length===1){
        assert.equal(now(),86159+3000);
        log.append('- Finished resetting the current domain, in 46.444 seconds\n');
        if(mode!=='no profile')log.append('Domain Reload Profiling: 76069ms\n');
        if(!overlap)log.append('Asset Pipeline Refresh (id=1): Total: 78.889 seconds - Initiated by ForceDomainReload\n');
        if(mode==='partial')log.append('incomplete');
        if(mode==='rotated')log.rotate();
        if(mode==='other log')other.append('activity\n');
        move(11045);
        fail(mode==='busy'?'STATUS_PIPELINE_LOAD_PENDING':'STATUS_ALL_UNREACHABLE',mode==='mixed');
      }
      if(shells.length===2){
        assert.equal(retired.has(shells[0]),false);
        assert.equal(this,shells[0]);
        if(overlap){
          log.append('Asset Pipeline Refresh (id=1): Total: 53.107 seconds - Initiated by ForceDomainReload\n');
          move(1024);
          move(8255);
          fail(mode==='pending after'?'STATUS_PIPELINE_LOAD_PENDING':'STATUS_ALL_UNREACHABLE',mode==='mixed after');
        }
        if(mode==='still offline'||mode==='no profile'){
          move(9305);
          fail('STATUS_ALL_UNREACHABLE');
        }
      }
      if(mode==='lost after')log.rotate();
      move(5981);
      const pid=mode==='new PID'?editor.pid+1:editor.pid;
      return {envelope:{data:{instances:[{role:'main',projectPath:root,state:'ready',pid}]}}};
    });
    t.mock.method(UnityCliClient.prototype,'automation',async name=>{
      assert.equal(name,'vm_auto_editor_state');
      commands++;
      move(5432);
      return {result:{projectPath:root,isPlaying:false,isPaused:false,isIdle:true,isCompiling:false,
        isUpdating:false,isChangingPlayMode:false}};
    });
    await api.work(db,id,token,{kind:'compile',mask:1},runtime);
    const row=db.read(id),{timing}=db.compilers(id)[0];
    const accepted=mode!=='new PID'&&mode!=='counter';
    assert.equal(row.state,accepted?'succeeded':'review',row.reason);
    assert.equal(db.claim(next,token),accepted);
    assert.equal(compiles,1);
    assert.equal(commands,mode==='new PID'?0:1);
    assert.equal(reads,commands+1);
    assert.equal(timers.size,0);
    assert.equal(retired.size,new Set(shells).size);
    if(mode==='still offline'||mode==='no profile'||mode==='refresh overlap'||mode==='lost after'){
      assert.equal(shells.length,3);
      assert.notEqual(shells[1],shells[2]);
      assert.equal(timing.shellRenewal.outcome,'reachable');
      assert.equal(timing.shellRenewal.ms,5981);
    }else assert.equal(timing.shellRenewal,undefined);
    if(mode==='still offline')assert.equal(timing.recovery.afterRefreshUnavailableMs,9305);
    else if(mode==='refresh overlap'||mode==='pending after'){
      assert.equal(timing.exitToVerifiedMs,31023+9279);
      assert.equal(timing.reloadSamples.unavailableCalls,1);
      assert.equal(timing.recovery.afterRefreshUnavailableMs,8255);
      assert.equal(timing.reloadTimeline.afterRefresh.toReachableMs,8255+5981);
      assert.match(compilerDurations(timing),/unavailable-after-refresh>=8\.2s/);
    }else assert.equal(timing.recovery.afterRefreshUnavailableMs,undefined);
    if(mode==='new PID'||mode==='counter')assert.equal(timing.reloadTimeline,undefined);
    if(mode==='no profile')assert.equal(timing.exitToVerifiedMs,31023+9305);
    if(mode==='crossed'){
      assert.equal(shells.length,2);
      assert.equal(timing.statusBreakdown.shellStarts,1);
      assert.equal(timing.cliMs,86159);
      assert.equal(timing.exitToVerifiedMs,31023);
      assert.equal(timing.engine.domainReloadMs,76069);
      assert.equal(timing.engine.tundraMs,76810);
      assert.deepEqual(timing.reloadTimeline,{exitToRestartMs:3000,restartToDomainMs:11045,
        domainToRefreshMs:0,refreshToVerifiedMs:16978,afterRefresh:{toReachableMs:5981,toIdleMs:5432,finalCheckMs:5565}});
      assert.equal(timing.worker.compile.cpuMs,258);
      assert.equal(timing.worker.recovery.cpuMs,93);
      assert.equal(timing.worker.recovery.peakRssMiB,64);
      assert.match(compilerDurations(timing),/refresh-to-verified=17\.0s refresh-to-status=6\.0s/);
      assert.doesNotMatch(compilerDurations(timing),/shell-renewed-at-reload|unavailable-after-refresh/);
    }
  });
}

// Pipeline starts in InitializeOnLoad. The main thread can still spend
// tens of seconds restoring instances. Simulate identical response costs
// with and without a usable post-start signal and drain the same checks.
for(const mode of ['unstructured','restart','contradiction','pending','early','rotate','silence','new instance','after reset',
  'stale shell','new pid on renewal','renew confirmation','still loading','mixed errors','main thread busy']){
  test('post-start domain finalization: '+mode,async t=>{
    const {api,db,create,runtime,root}=fixture(t);
    const id=create('compile'),next=create('compile','other');
    db.register(next,token);
    const log=editorLog(t,'Editor.log','old\n');
    const probes=[],shells=[],closed=[];
    const replace=['stale shell','new pid on renewal','renew confirmation'].includes(mode);
    const ordinary=['still loading','mixed errors'].includes(mode);
    const changed=['new instance','new pid on renewal'].includes(mode);
    const contradiction=['contradiction','renew confirmation'].includes(mode);
    const close=UnityCliClient.prototype.close;
    t.mock.method(UnityCliClient.prototype,'close',function(){
      if(shells.includes(this))closed.push(this);
      close.call(this);
    });
    t.mock.method(process.getBuiltinModule('node:os'),'freemem',()=>8192*MiB);
    t.mock.method(process,'availableMemory',()=>[5710,3100,2790,1024,4000][Math.min(shells.length,4)]*MiB);
    let time=0,reads=0,automation=0,launches=0,sawWait=false,afterReset=0;
    const done=mode==='early'||mode==='rotate'?38500:79000;
    const events=[
      [12000,'Refreshing native plugins compatible for Editor in 23.05 ms, found 13 plugins.'],
      [23000,'TypeManager.Initialize took: 1956ms'],
      [26000,'Start HTTP server: port:7800\nPipeline: Descriptor written to project'],
      [27500,'Scripting: successfully reloaded assembly']
    ];
    if(mode!=='silence')events.push([done,'- Finished resetting the current domain, in 70.397 seconds\n'+
      'Domain Reload Profiling: 78813ms\n\tFinalizeReload (70402ms)\n\t\tAwakeInstancesAfterBackupRestoration (50267ms)']);
    const advance=ms=>{
      time+=ms;
      while(events.length&&time>=events[0][0]){
        const [at,message]=events.shift();
        if(mode==='rotate'&&at===done)log.rotate();
        else log.append(message+'\n');
      }
    };
    t.mock.method(process,'kill',(pid,signal)=>{
      assert.equal(signal,0);
      assert.ok(pid===process.pid||pid===ready.pid);
      return true;
    });
    runtime.now=()=>time;
    runtime.pause=async ms=>{
      assert.equal(db.claim(next,token),false);
      const {timing}=db.compilers(id)[0];
      if(timing.step==='domain_finalizing'){
        assert.equal(timing.reloadProgress.serverAt,26000);
        assert.equal(timing.reloadProgress.stage,'finalizing');
        assert.ok(timing.reloadProgress.until<=80000);
        assert.match(timing.lastUnmet,/finalization/);
        sawWait=true;
      }
      await flush();
      advance(ms);
    };
    runtime.inspectEditors=(mask,step,session)=>step?api.services.inspectEditors(mask,step,session):[ready];
    runtime.execute=(spec,id,token,child,budget)=>api.services.compile(1,child,{...budget,manual:()=>true,
      sleep:runtime.pause,readRefresh:async()=>[reads++?{...state,domains:2,compilations:3}:state],
      launch(_,args){
        if(args.at(-1)==='recompile_status')return fakeProcess(14,{status:'completed',failed:false,compilationFailed:false,errors:[]});
        launches++;
        log.append('Begin MonoManager ReloadAssembly\nPipeline Server stopped\n');
        return fakeProcess(13,{...good,data:{...good.data,status:'completed',compilationFailed:contradiction}});
      }});
    t.mock.method(UnityCliClient.prototype,'request',async function(args){
      assert.deepEqual(args,['status','--project-path',root]);
      probes.push(time);
      shells.push(this);
      assert.equal(this.projectPath,root);
      assert.equal(db.claim(next,token),false);
      if(time<done){
        advance(8500);
        if(mode==='main thread busy')throw notReady();
        const code=mode==='pending'?'STATUS_PIPELINE_LOAD_PENDING':'STATUS_ALL_UNREACHABLE';
        throw new UnityCliError('cli_command_failed',code,mode==='unstructured'?{}:{response:{envelope:{errors:[{code}]}}});
      }
      if(mode==='after reset'&&afterReset++<14||ordinary&&afterReset++===0||replace&&this===shells[0]){
        advance(6500);
        const code=mode==='still loading'?'STATUS_PIPELINE_LOAD_PENDING':'STATUS_ALL_UNREACHABLE';
        const errors=mode==='mixed errors'?[{code},{code:'STATUS_NOT_READY'}]:[{code}];
        throw new UnityCliError('cli_command_failed',code,{response:{envelope:{errors}}});
      }
      if(replace){
        assert.ok(closed.includes(shells[0]));
        advance(1300);
      }
      return {envelope:{data:{instances:[{role:'main',projectPath:root,state:'ready',pid:changed?99:4}]}}};
    });
    t.mock.method(UnityCliClient.prototype,'automation',async name=>{
      assert.equal(name,'vm_auto_editor_state');
      automation++;
      return {result:{projectPath:root,isPlaying:false,isPaused:false,isIdle:true,isCompiling:false,
        isUpdating:false,isChangingPlayMode:false}};
    });
    await api.work(db,id,token,{kind:'compile',mask:1},runtime);
    const row=db.read(id),{timing}=db.compilers(id)[0];
    const ok=!changed;
    assert.equal(row.state,ok?'succeeded':'review',row.reason);
    assert.equal(db.claim(next,token),ok);
    assert.equal(launches,1);
    assert.equal(automation,contradiction?2:Number(ok));
    assert.deepEqual(closed,[...new Set(shells)]);
    if(replace||mode==='after reset'){
      assert.equal(shells[0],shells[2]);
      assert.notEqual(shells[2],shells[3]);
      assert.equal(timing.statusBreakdown.shellStarts,contradiction?3:2);
      const outcome=changed?'error':replace?'reachable':'STATUS_ALL_UNREACHABLE';
      assert.deepEqual(timing.shellRenewal,{retiredAt:85500,trigger:'STATUS_ALL_UNREACHABLE',triggerMs:6500,
        outcome,ms:replace?1300:6500});
      assert.match(compilerDurations(timing),new RegExp('next-shell='+outcome));
      assert.deepEqual(timing.postCliMemory,{exitMiB:5710,minimumMiB:1024,latestMiB:4000,samples:1+probes.length});
      assert.match(compilerDurations(timing),/after-cli-min=1024MiB/);
    }else assert.equal(timing.shellRenewal,undefined);
    assert.equal(reads,ok?2:1);
    assert.equal(timing.pipelineWaitMs,26000);
    assert.equal(sawWait,mode!=='unstructured');
    if(mode==='main thread busy'){
      assert.equal(timing.reloadProgress.afterStatus,'STATUS_NOT_READY');
      assert.equal(timing.statusBreakdown.results.STATUS_NOT_READY.calls,2);
    }
    if(mode==='unstructured'){
      assert.deepEqual(probes,[26000,34500,43000,51500,60000,68500,77000,85500]);
      assert.equal(timing.finalizingWaitMs,undefined);
    }else if(done===38500){
      assert.deepEqual(probes,[26000,38500]);
      assert.equal(timing.finalizingWaitMs,4000);
    }else{
      const last=mode==='silence'?80000:79000;
      if(mode==='after reset'){
        assert.deepEqual(probes,[26000,54500,...Array.from({length:15},(_,i)=>last+i*6500)]);
        assert.equal(timing.reloadProgress.reloadedAt,last);
        assert.equal(timing.statusBreakdown.results.STATUS_ALL_UNREACHABLE.calls,16);
        assert.deepEqual(timing.afterReloadStatus,{STATUS_ALL_UNREACHABLE:{calls:14,totalMs:91000,maxMs:6500}});
        assert.match(compilerDurations(timing),/post-reload-unavailable=91\.0s/);
      }else if(replace||ordinary){
        assert.deepEqual(probes,[26000,54500,last,85500,...(contradiction?[86800]:[])]);
        if(ordinary)assert.equal(new Set(shells).size,1);
      }else assert.deepEqual(probes,mode==='contradiction'?[26000,54500,last,last]:[26000,54500,last]);
      assert.equal(timing.finalizingWaitMs,last-43000);
      assert.match(compilerDurations(timing),/domain-finalizing=/);
    }
    if(mode!=='after reset'&&!replace&&mode!=='still loading')assert.equal(timing.afterReloadStatus,undefined);
    if(ok&&!['rotate','silence'].includes(mode))assert.equal(timing.engine.awakeInstancesMs,50267);
  });
}

test('a stalled status shell cannot block its peer, release either Editor or outlive its own check',async t=>{
  const {api,db,id,next,run,left,right,runtime,projects}=harness(t);
  const held=Promise.withResolvers(),entered=Promise.withResolvers();
  const clients=new Map(),done=[];
  const original=runtime.inspectEditors;
  runtime.inspectEditors=(mask,observe,session)=>observe?api.services.inspectEditors(mask,observe,session):original(mask);
  const close=UnityCliClient.prototype.close;
  t.mock.method(UnityCliClient.prototype,'close',function(){
    if(clients.has(this))done.push(this.projectPath);
    close.call(this);
  });
  t.mock.method(UnityCliClient.prototype,'request',async function(argv){
    const root=this.projectPath;
    clients.set(this,root);
    assert.deepEqual(argv,['status','--project-path',root]);
    if(root===projects.left){entered.resolve();await held.promise;}
    return {envelope:{data:{instances:[{role:'main',pid:root===projects.left?4:5,projectPath:root,state:'ready'}]}}};
  });
  t.mock.method(UnityCliClient.prototype,'automation',async function(){
    return {result:{projectPath:this.projectPath,isPlaying:false,isPaused:false,isIdle:true,isCompiling:false,
      isChangingPlayMode:false,isUpdating:false}};
  });
  const ticket=run();
  left.resolve(good);
  await entered.promise;
  right.resolve(good);
  await flush();
  try{
    assert.equal(clients.size,2);
    assert.deepEqual(done,[projects.right]);
    assert.equal(db.compilers(id).find(c=>c.side==='right').editorCheck,'verified');
    assert.equal(db.claim(next,token),false);
  }finally{held.resolve();await ticket;}
  assert.deepEqual(done,[projects.right,projects.left]);
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.equal(db.claim(next,token),true);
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

test('low-memory checkpoint publishes errors and checks the finished Editor while its sibling still compiles',async t=>{
  const {api,db,id,next,run,left,right,runtime,started}=harness(t,{kind:'migration',resources:{...enough,free:1024}});
  const gate=Promise.withResolvers(),calls=[],initial=runtime.inspectEditors;
  let time=1000,pass=0;
  runtime.now=()=>time;
  runtime.inspectEditors=async(mask,observe)=>{
    const states=await initial(mask);
    if(observe){
      calls.push(mask);
      if(calls.length===1)await gate.promise;
    }
    return states;
  };
  let checkpoint;
  runtime.pause=async()=>{
    assert.equal(db.read(id).state,'held');
    if(!pass++){db.requestMigration(id,'checkpoint');return;}
    checkpoint=JSON.parse(db.result(id).output);
    db.requestMigration(id,'final');
    // Hold the worker before it observes the request. The old verdict
    // must not look like progress on the new pass while writers drain.
    const fresh=api.info(db,db.read(id)).compilers;
    assert.deepEqual(fresh.map(c=>c.phase),['pending','pending']);
    assert.ok(fresh.every(c=>!c.diagnostics&&!c.timing&&!c.editorCheck&&!c.pid&&!c.startedAt&&!c.finishedAt&&!c.reason));
    assert.equal(fresh[0].previousTiming.exitToVerifiedMs,5259);
    runtime.compile=(mask,child,budget)=>api.services.compile(mask,child,{...budget,resources:enough,
      launch:()=>fakeProcess(201,good)});
  };
  const ticket=run();
  await flush();
  time+=42967;
  left.resolve(bad);
  await flush();
  try{
    assert.deepEqual(started,['left','right']);
    assert.deepEqual(calls,[1]);
    const row=db.read(id),[a,b]=api.info(db,row).compilers;
    assert.equal(row.state,'finishing');
    assert.equal(a.timing.exitToProbeMs,0);
    assert.equal(a.timing.exitToResultMs,0);
    assert.match(a.diagnostics.messages[0],/CS1061/);
    assert.equal(b.phase,'compiling');
    assert.equal(b.diagnostics,undefined);
    assert.equal(db.result(id).output,null);
    assert.equal(db.sharedMask(),0);
    assert.equal(db.claim(next,token),false);
    for(const mask of [1,2])assert.equal(db.writeBlocker(mask).id,id);
    time+=5259;
    gate.resolve();
    await flush();
    assert.equal(db.compilers(id)[0].timing.exitToVerifiedMs,5259);
    assert.equal(db.read(id).state,'finishing');
    time+=90082;
  }finally{
    gate.resolve();right.resolve(good);
    await ticket;
  }
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.deepEqual(checkpoint.map(r=>r.reply.success),[false,true]);
  assert.equal(db.compilers(id)[0].previousTiming.exitToVerifiedMs,5259);
  assert.deepEqual(calls.slice(1,3).sort(),[1,2]);
  assert.ok(api.info(db,db.read(id)).compilers.every(c=>c.diagnostics.errors===0&&!c.diagnostics.messages.length));
  assert.equal(db.claim(next,token),true);
});

test('a migration receipt returns all 79 sites and keeps the owner-only checkpoint after a successful final',async t=>{
  const {api,db,id,next,run,left,right,runtime}=harness(t,{kind:'migration'});
  const other=db.create({kind:'compile',mask:1,token,who:'prior',version:null});
  const observed=Date.now()-500,seq=db.read(other).seq;
  db.complete(other,'failed',{code:1},['queued']);
  const prior={path:'Assets/Calls/File1.cs',line:2,column:8,code:'CS1061',hash:'prior-private-digest'};
  const notices=[prior,{...prior,path:'Assets/Calls/File0.cs',line:1,column:7},
    {...prior,path:'Assets/Calls/File12.cs',line:79,code:'CS1062'}];
  db.sql('INSERT INTO compiler_notices(side,id,observed,report) VALUES(?,?,?,?)')
    .run('left',other,observed,JSON.stringify(notices));
  const errors=Array.from({length:79},(_,i)=>({file:'Assets\\Calls\\File'+i%33+'.cs',line:i+1,column:8,
    code:'CS1061',message:'Missing consumer '.repeat(80)}));
  const capture=[];
  t.mock.method(console,'log',value=>capture.push(JSON.parse(value)));
  let pass=0;
  runtime.pause=async()=>{
    assert.equal(db.read(id).state,'held');
    if(!pass++){db.requestMigration(id,'checkpoint');return;}
    assert.equal(await api.main(['wait',id,'0'],db),db.read(id).code);
    const result=capture.pop(),{locations,messages,truncated}=result.compilers[0].diagnostics;
    assert.ok(messages.length>0&&messages.length<=32);
    assert.ok(truncated);
    assert.equal(locations.items.length,79);
    assert.deepEqual(locations.priorNotice,{seq,observed,sampled:3,matched:1,notInNotice:78,firstOffsets:[1]});
    assert.equal(locations.items[1].previousSeq,seq);
    assert.equal(locations.items[0].previousSeq,undefined);
    assert.doesNotMatch(JSON.stringify(locations),/prior-private-digest/);
    assert.equal(locations.nextOffset,null);
    assert.equal(locations.current,true);
    assert.equal(locations.complete,true);
    assert.deepEqual(locations.items.at(-1),{path:'Assets/Calls/File12.cs',line:79,column:8,code:'CS1061'});
    assert.ok(result.output.length<=65536);
    db.requestMigration(id,'final');
    runtime.compile=(mask,child,budget)=>api.services.compile(mask,child,{...budget,resources:enough,
      launch:()=>fakeProcess(201,good)});
  };
  const ticket=run();
  left.resolve({command:'recompile',success:false,data:{failed:true,status:'completed',summary:{errors:79},errors}});
  await flush();
  try{
    const c=db.compilers(id)[0];
    assert.equal(c.diagnostics.locations.command,'errors '+id+' left --pass 1');
    assert.equal(c.diagnostics.locations.available,79);
    assert.ok(!c.diagnostics.locations.items);
    assert.equal(db.compilers(id)[1].phase,'compiling');
    assert.equal(db.read(id).state,'finishing');
    assert.equal(await api.main(c.diagnostics.locations.command.split(' '),db),0);
    assert.equal(capture.pop().items.length,79);
    assert.equal(db.claim(next,token),false);
  }finally{right.resolve(good);await ticket;}
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.ok(!db.compilers(id)[0].diagnostics.locations);
  t.mock.method(db,'reap',()=>assert.fail('A read must not operate on tickets'));
  await api.main(['errors',id],db);
  const {sets}=capture.pop();
  assert.equal(sets.length,1);
  assert.equal(sets[0].stage,'checkpoint');
  assert.equal(sets[0].current,false);
  await api.main(['errors',id,'left','--pass','1','--offset','1','--limit','1'],db);
  assert.equal(capture.pop().items[0].previousSeq,seq);
  await api.main(['errors',id,'left','--pass','1','--offset','78','--limit','1'],db);
  assert.equal(capture.pop().items[0].line,79);
  await assert.rejects(api.main(['errors',next],db),/another conversation/);
});

test('bounded diagnostic samples retain caller locations, hide metadata and stay with the owner',async t=>{
  const {db,id,api,next,run,left,right}=harness(t);
  const errors=[{file:'Assets/Test.cs',line:12,column:8,code:'CS1501',message:'Missing overload',jobAccessToken:'private-value'},
    'Assets/Consumer.cs(9,3): error CS1061: missing\r\nAssets/B.cs(2,5): error CS0117: missing',
    '{"cleanup_token":"private-value"}','z'.repeat(1000),...Array(100).fill('CS0117')];
  const ticket=run();
  right.resolve({command:'recompile',success:false,data:{summary:{errors:errors.length,warnings:42},errors}});
  await flush();
  try{
    const [,c]=api.info(db,db.read(id)).compilers;
    const d=c.diagnostics;
    assert.equal(d.errors,errors.length);
    assert.equal(d.warnings,42);
    assert.equal(d.truncated,true);
    assert.equal(d.messages.length,32);
    assert.deepEqual(d.messages.slice(0,3),['Assets/Test.cs(12,8) CS1501 Missing overload',
      'Assets/Consumer.cs(9,3): error CS1061: missing','Assets/B.cs(2,5): error CS0117: missing']);
    assert.equal(d.messages[3].length,512);
    assert.doesNotMatch(JSON.stringify(c),/private-value/);
    assert.ok(!api.info(db,db.read(id),false).compilers[1].diagnostics);
    assert.equal(db.claim(next,token),false);
  }finally{left.resolve(good);await ticket;}
  assert.equal(db.read(id).state,'failed');
  assert.ok(db.claim(next,token));
  assert.ok(db.start(next,token,null));
  db.child(next,null,{side:'right',phase:'failed',diagnostics:{messages:['other conversation']}});
  assert.equal(api.info(db,db.read(next)).compilers[0].diagnostics,undefined);
});

test('an exhausted early check preserves the full joint window and the original observer',async t=>{
  const {db,id,run,left,right,runtime}=harness(t);
  const initial=runtime.inspectEditors;
  let now=1000,probes=0;
  runtime.now=()=>now;
  runtime.pause=async ms=>{now+=ms;};
  runtime.inspectEditors=async(mask,observe)=>{
    if(observe&&mask===1&&++probes<=38)return [{side:'left',pending:true,pendingCode:'STATUS_ALL_UNREACHABLE'}];
    return initial(mask);
  };
  const ticket=run();
  left.resolve(good);await flush();
  const early=probes,step=db.compilers(id)[0].timing.step;
  now+=20000;
  right.resolve(good);await ticket;
  assert.equal(early,37);
  assert.equal(step,'awaiting_joint_check');
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.equal(probes,39);
  const {timing}=db.compilers(id)[0];
  assert.equal(timing.probes,39);
  assert.equal(timing.spentMs.awaiting_joint_check,20000);
  assert.equal(timing.exitToVerifiedMs,205000);
});

test('cumulative CLI and recovery durations survive retries, verification and review',t=>{
  const first={cliStartedAt:1000,step:'recompile',stepSince:1000,spentMs:{}};
  const active=timingView(first,true,39600);
  assert.equal(active.cliElapsedMs,38600);
  assert.equal(active.postCliElapsedMs,undefined);
  const retry={...first,cliExitedAt:40453,cliMs:39453,step:'retry_timer',stepSince:68453,
    spentMs:{status:27000,retry_timer:998}};
  const timer=timingView(retry,true,69453);
  assert.equal(timer.stepElapsedMs,1000);
  assert.equal(timer.postCliElapsedMs,29000);
  assert.equal(timer.statusElapsedMs,27000);
  assert.equal(timer.retryElapsedMs,1998);
  const probe={...retry,step:'status',stepSince:69453,spentMs:{status:27000,retry_timer:1998}};
  const current=timingView(probe,true,69503);
  assert.equal(current.stepElapsedMs,50);
  assert.equal(current.postCliElapsedMs,29050);
  assert.equal(current.statusElapsedMs,27050);
  assert.equal(current.retryElapsedMs,1998);
  assert.equal(compilerDurations(current),'cli=39.5s after-cli=29.1s status=27.1s retry-timer=2.0s');
  assert.deepEqual(timingView(probe,false,69503),timingView(probe,false,900000));
  assert.equal(probe.postCliElapsedMs,undefined);
  const verified={...probe,verifiedAt:183586,exitToVerifiedMs:143133,step:null,stepSince:183586,
    spentMs:{status:116390,retry_timer:5642}};
  const done=timingView(verified,true,999999);
  assert.equal(done.cliElapsedMs,39453);
  assert.equal(done.postCliElapsedMs,143133);
  assert.equal(done.statusElapsedMs,116390);
  assert.equal(done.retryElapsedMs,5642);
  assert.equal(done.stepElapsedMs,undefined);
});

test('migration status counts each pass once, including failures and the interval before the next dispatch',t=>{
  const {db,create}=fixture(t);
  const id=create('migration');
  db.register(id,token);db.claim(id,token);db.start(id,token,null);
  for(let pass=1;pass<=4;pass++){
    db.requestMigration(id,pass<3?'checkpoint':'final');
    if(pass>1){
      const old=db.compilers(id)[0];
      assert.equal(old.phase,'pending');
      assert.equal(old.totals.passes,pass-1);
      assert.equal(old.previousTiming.cliPid,100+pass-1);
      assert.equal(old.previousTiming.totals,undefined);
    }
    db.child(id,null,{side:'project',phase:'preparing'});
    const timing={cliPid:100+pass,cliStartedAt:100,cliExitedAt:200,cliMs:100,
      verifiedAt:500,exitToVerifiedMs:300,stepSince:500,step:null,spentMs:{status:200,retry_reload:10,retry_timer:20}};
    db.child(id,null,{side:'project',phase:pass===4?'succeeded':'failed',timing});
    const expected={passes:pass,cliElapsedMs:pass*100,postCliElapsedMs:pass*300,
      statusElapsedMs:pass*200,retryElapsedMs:pass*30};
    for(let i=0;i<3;i++)assert.deepEqual(db.compilers(id)[0].totals,expected);
    if(pass===4)db.complete(id,'succeeded',{code:0});
    else db.resumeMigration(id,token,{code:1,reason:'repair',output:'failed'});
    assert.deepEqual(db.compilers(id)[0].totals,expected);
  }
});

for(const mode of ['success','pid changed'])test('unreachable status probes do not repeatedly wake a verified peer: '+mode,async t=>{
  const {db,id,run,left,right,runtime}=harness(t,{kind:'script'});
  const original=runtime.inspectEditors,stop=Promise.withResolvers();
  let time=1000,checks=0,probes=0,tests=0,during=0;
  runtime.now=()=>time;
  runtime.pause=async ms=>{time+=ms;await flush();};
  runtime.execute=async()=>{tests++;return {code:0};};
  runtime.inspectEditors=async(mask,observe)=>{
    const [a,b]=await original(mask);
    if(!observe)return [a,b];
    if(mask===1){
      if(++checks>1&&mode==='pid changed')a.pid=45;
      return [a];
    }
    if(++probes<19)return [{side:'right',pending:true,pendingCode:'STATUS_ALL_UNREACHABLE'}];
    observe('right','vm_auto_editor_state');
    await flush();
    during=checks;
    await stop.promise;
    return [b];
  };
  const ticket=run();
  left.resolve({...good,data:{...good.data,status:'up_to_date',compilationFailed:null}});
  await flush();
  right.resolve(good);
  for(let i=0;i<50&&!during;i++)await flush();
  try{
    assert.equal(probes,19);
    assert.equal(tests,0);
    assert.equal(during,2);
    assert.equal(db.read(id).state,'running');
  }finally{stop.resolve();await ticket;}
  assert.equal(checks,mode==='success'?3:2); // one more identity check after the successful script
  assert.equal(tests,mode==='success'?1:0);
  assert.equal(db.read(id).state,mode==='success'?'succeeded':'review',db.read(id).reason);
  assert.equal(db.compilers(id)[0].timing.cliStatus,'up_to_date');
  assert.equal(db.compilers(id)[0].timing.exitToVerifiedMs,0);
});

// Keep the first state read in flight while the other compiler fails
// and verifies. Neither a reachable status nor a timeout is an idle reply.
for(const mode of ['overlap','pending first','peer first','replacement','more timeouts','status only','busy','extra compilation']){
  test('paired state deadline recovery: '+mode,async t=>{
    const {api,db,create,runtime,projects}=fixture(t,true);
    const id=create('compile'),next=create('compile','other');
    db.register(next,token);
    const lost=Promise.withResolvers(),retry=Promise.withResolvers(),peer=Promise.withResolvers();
    const probes=[0,0],states=[0,0],counts=[0,0],issued=[];
    const pending=mode==='pending first';
    let now=1000;
    const normal=runtime.inspectEditors;
    runtime.now=()=>now;
    runtime.pause=async ms=>{now+=ms;await flush();};
    runtime.inspectEditors=(mask,step,options)=>step?api.services.inspectEditors(mask,step,options):normal(mask);
    runtime.execute=(spec,id,token,child,budget)=>api.services.compile(3,child,{...budget,
      resources:{...enough,free:1024*MiB},manual:()=>true,readRefresh:async mask=>{
        const side=mask===1?'left':'right';
        return [counts[mask-1]++?{...state,side,compilations:mode==='extra compilation'?4:3,domains:2}:{...state,side}];
      },
      launch(_,args){
        const slow=args.includes(projects.left);
        issued.push(slow?'left':'right');
        return fakeProcess(slow?11:12,slow?{...good,data:{...good.data,status:'completed'}}:
          {command:'recompile',success:false,data:{failed:true,errors:['Assets/App/A.cs(1,2): error CS1061'],summary:{errors:1}}});
      }
    });
    t.mock.method(UnityCliClient.prototype,'request',async function(){
      const i=Number(this.projectPath===projects.right),n=++probes[i];
      if(!i&&n===1&&mode==='status only'){await lost.promise;throw new UnityCliError('cli_deadline','status timeout');}
      if(!i&&pending&&n===1){
        now+=7210;
        const code='STATUS_PIPELINE_LOAD_PENDING';
        throw new UnityCliError('cli_command_failed',code,{response:{envelope:{errors:[{code}]}}});
      }
      if(!i&&n===(pending?3:2))await retry.promise;
      if(i&&n===2)await peer.promise;
      const pid=i&&n===2&&mode==='replacement'?99:4+i;
      return {envelope:{data:{instances:[{projectPath:this.projectPath,role:'main',state:'ready',pid}]}}};
    });
    t.mock.method(UnityCliClient.prototype,'automation',async function(name){
      assert.equal(name,'vm_auto_editor_state');
      const i=Number(this.projectPath===projects.right),n=++states[i];
      if(!i&&n===1&&mode!=='status only')await lost.promise;
      if(!i&&mode!=='status only'&&mode!=='busy'&&n<=(mode==='more timeouts'?4:1)){
        if(n>1){assert.equal(probes[1],2);now+=30000;await flush();}
        throw new UnityCliError('cli_deadline','lost state');
      }
      const busy=!i&&n===1&&mode==='busy';
      return {result:{projectPath:this.projectPath,isPlaying:false,isPaused:false,isIdle:!busy,isCompiling:false,
        isUpdating:busy,isChangingPlayMode:false}};
    });
    const work=api.work(db,id,token,{kind:'compile',mask:3},runtime);
    const coalesce=!['busy','status only'].includes(mode);
    try{
      await flush();
      assert.deepEqual(issued,['left','right']);
      assert.equal(db.compilers(id)[1].editorCheck,'verified');
      now+=30000;
      lost.resolve();
      await flush();
      assert.deepEqual(probes,[pending?3:2,coalesce?2:1]); // recovery status still blocked
      assert.equal(db.claim(next,token),false);
      if(coalesce){
        const [a,b]=db.compilers(id);
        assert.equal(b.editorCheck,'rechecking');
        assert.equal(b.timing.peerCheck.overlapAfterStateTimeout,true);
        assert.equal(a.timing.editorStateResults.cli_deadline.totalMs,30000);
        assert.match(a.timing.lastUnmet,/vm_auto_editor_state.*cli_deadline/);
        if(pending)assert.equal(a.timing.statusBreakdown.results.STATUS_PIPELINE_LOAD_PENDING.totalMs,7210);
        assert.match(compilerDurations(a.timing),/editor-read-timeouts=1/);
        assert.match(compilerDurations(b.timing),/peer-overlap=editor-read-timeout/);
      }
      if(mode==='peer first'||mode==='more timeouts')peer.resolve();
      else retry.resolve();
      await flush();
      assert.equal(db.claim(next,token),false);
    }finally{
      lost.resolve();retry.resolve();peer.resolve();await work;
    }
    const review=mode==='replacement'||mode==='extra compilation';
    assert.equal(db.read(id).state,review?'review':'failed',db.read(id).reason);
    assert.equal(db.claim(next,token),!review);
    assert.equal(issued.length,2);
    const [a,b]=db.compilers(id);
    if(mode==='status only'){
      assert.equal(a.timing.statusBreakdown.results.cli_deadline.calls,1);
      assert.equal(a.timing.editorStateResults.cli_deadline,undefined);
    }else if(mode==='busy')assert.equal(a.timing.editorStateResults.busy.calls,1);
    else assert.equal(a.timing.editorStateResults.cli_deadline.calls,mode==='more timeouts'?4:1);
    assert.equal(probes[1],mode==='more timeouts'?3:2);
    if(!review){
      assert.equal(a.timing.editorStateResults.idle.calls,1);
      assert.equal(b.timing.peerCheck.editorStateResults.idle.calls,probes[1]-1);
      assert.deepEqual(counts,[2,1]);
    }
  });
}

// Retry a failed paired finish under memory pressure. Hold the last status
// query before it can report reachability. An official up_to_date verdict
// can begin the peer read now, but can never release either Editor itself.
for(const mode of ['current','changed','failed','replaced','busy','peer first'])
test('paired migration retry overlaps only confirmed up-to-date peer checks: '+mode,async t=>{
  const {api,db,id,next,run,runtime,projects}=harness(t,{kind:'migration',resources:{...enough,free:1}});
  const admission=runtime.inspectEditors,gate=Promise.withResolvers(),peer=Promise.withResolvers();
  const calls=[],started=[],reads={left:0,right:0};
  const current=!['changed','failed'].includes(mode);
  let pass=0,time=Date.now(),retries=0;
  runtime.now=()=>time;
  runtime.pause=async ms=>{
    if(db.read(id).state==='finishing'){
      assert.equal(mode,'busy');
      assert.equal(db.claim(next,token),false);
      time+=ms;
      retries++;
      await flush();
      return;
    }
    assert.equal(db.read(id).state,'held');
    assert.equal(db.claim(next,token),false);
    if(pass===1){
      assert.deepEqual(db.compilers(id).map(c=>c.phase),['failed','succeeded']);
      assert.equal(db.read(id).code,1);
    }
    if(pass===2){
      assert.equal(mode,'failed');
      assert.deepEqual(db.compilers(id).map(c=>c.phase),['succeeded','failed']);
      assert.equal(db.read(id).code,1);
      // Complete the fixture after proving the retry handed back a held ticket.
      db.complete(id,'failed',{code:1,reason:'End of fixture.'},['held']);
      return;
    }
    db.requestMigration(id,'final');
    pass++;
  };
  runtime.inspectEditors=async(mask,observe)=>{
    const editors=await admission(mask);
    if(pass!==2||!observe)return editors;
    const name=mask===1?'left':'right';
    reads[name]++;
    started.push(name);
    if(name==='right'){
      await gate.promise;
      if(mode==='busy'&&reads.right<=8)return [{side:name,pending:true,pendingCode:'STATUS_ALL_UNREACHABLE'}];
    }else await peer.promise;
    observe(name,'vm_auto_editor_state');
    if(mode==='replaced'&&name==='left')editors[0].pid=101;
    return editors;
  };
  const counters=[0,0];
  runtime.compile=(mask,child,budget)=>api.services.compile(mask,child,{...budget,
    // Exercise the serial lane without a second memory hold after the full compile.
    resources:{...enough,free:1024*MiB},manual:()=>pass===2,
    readRefresh:async target=>[counters[target-1]++?{...state,compilations:3,domains:2}:state],
    readEditor:async()=>({...ready,side:'left'}),
    launch(_,args){
      if(args.at(-1)==='recompile_status')return fakeProcess(31,
        {status:'completed',failed:false,compilationFailed:false,errors:[]});
      const left=args.includes(projects.left);
      calls.push([pass,left?'left':'right']);
      if(pass===1)return fakeProcess(left?11:12,left?bad:good);
      if(left)return fakeProcess(21,{...flagged,data:{...flagged.data,status:'completed'}});
      return fakeProcess(22,{...good,success:mode!=='failed',data:{...good.data,
        status:mode==='changed'?'completed':'up_to_date',failed:mode==='failed'}});
    }
  });
  const ticket=run();
  try{
    for(let i=0;i<20&&!started.includes('right');i++)await flush();
    assert.deepEqual(calls,[[1,'left'],[1,'right'],[2,'left'],[2,'right']]);
    assert.deepEqual([...started].sort(),current?['left','right']:['right']);
    assert.equal(db.read(id).state,'finishing');
    assert.equal(db.claim(next,token),false);
    if(mode==='peer first'||mode==='busy')peer.resolve();
    else gate.resolve();
    await flush();
    assert.equal(db.read(id).state,'finishing');
    assert.equal(db.claim(next,token),false);
  }finally{
    gate.resolve();peer.resolve();
    await ticket;
  }
  const row=db.read(id);
  assert.equal(row.state,mode==='replaced'?'review':mode==='failed'?'failed':'succeeded',row.reason);
  assert.equal(db.claim(next,token),row.state!=='review');
  assert.equal(calls.length,4);
  assert.equal(retries,mode==='busy'?8:0);
  assert.equal(reads.left,mode==='busy'?2:1);
  assert.equal(reads.right,1+retries);
  const [a,b]=db.compilers(id);
  assert.equal(a.timing.peerCheck.trigger,'right');
  assert.equal(b.timing.cliStatus,mode==='changed'?'completed':'up_to_date');
  assert.equal(b.timing.incremental?.previousVerified,current?true:undefined);
  assert.equal(b.totals.passes,2);
  if(mode==='replaced')assert.match(row.reason,/instance changed/);
  if(mode==='failed')assert.equal(b.phase,'failed');
});

// Keep the first CLI alive, then hold only its read-only confirmation.
// The next official check may overlap the latter, never the former.
for(const mode of ['unchanged','dip','after sampling','peer changed','neither changed','prior failure','checkpoint','explicit serial',
  'one cpu','not completed','bad exit','no peer baseline','verification fails','lost reply','peer rebuild','peer fails']){
  test('low-memory migration rechecks an unchanged peer during confirmation: '+mode,async t=>{
    const {api,db,id,next,run,runtime,projects}=harness(t,{kind:'migration'});
    const cli=Promise.withResolvers(),confirm=Promise.withResolvers();
    const calls=[],reads=[0,0];
    const overlap=['unchanged','dip','after sampling','verification fails','peer rebuild','peer fails'].includes(mode);
    let round=0,checking=false,now=Date.now(),samples=0;
    if(mode==='after sampling')t.mock.timers.enable({apis:['setInterval']});
    const resources={...enough,serial:mode==='explicit serial',cpus:mode==='one cpu'?1:8,get free(){
      if(round===2){
        samples++;
        if(mode==='dip'&&samples===1)return enough.free;
        if(mode==='after sampling'&&samples>=2&&samples<=4)return recoveredFree;
      }
      return 3879*MiB;
    }};
    runtime.now=()=>now;
    runtime.pause=async()=>{
      assert.equal(db.read(id).state,'held');
      if(++round>2){
        assert.equal(db.read(id).code,1);
        db.complete(id,'failed',{code:1,reason:'End of failed retry.'},['held']);
      }else db.requestMigration(id,mode==='checkpoint'&&round===1?'checkpoint':'final');
    };
    runtime.revision=task=>task.kind!=='compile'?null:stamp('a',round===2&&
      (task.mask===1?mode!=='neither changed':mode==='peer changed')?'c':'b');
    runtime.compile=(mask,child,budget)=>api.services.compile(mask,child,{...budget,resources,
      manual:target=>round===2&&(target===1||mode!=='no peer baseline'),
      readRefresh:async target=>[reads[target-1]++?{...state,domains:2,compilations:3}:state],
      readEditor:async()=>{
        checking=true;
        await confirm.promise;
        return {...ready,side:'left'};
      },
      launch(_,args){
        const left=args.includes(projects.left);
        if(args.at(-1)==='recompile_status')return fakeProcess(21,
          {status:'completed',failed:false,compilationFailed:mode==='verification fails',errors:[]});
        calls.push([round,left?'left':'right']);
        if(round===1)return fakeProcess(left?10:11,left||mode==='prior failure'?bad:good);
        if(!left)return fakeProcess(22,mode==='peer fails'?bad:{...good,data:{...good.data,
          status:mode==='peer rebuild'?'completed':'up_to_date'}});
        const task=fakeProcess(20,cli.promise);
        task.child.exitCode=null;
        cli.promise.then(()=>{task.child.exitCode=mode==='bad exit'?1:0;});
        return task;
      }});
    const work=run();
    try{
      await flush();
      if(mode==='after sampling'){
        t.mock.timers.tick(6000);await flush();
        assert.match(db.compilers(id)[1].reason,/Headroom changed/);
      }
      assert.deepEqual(calls,[[1,'left'],[1,'right'],[2,'left']]);
      assert.equal(db.claim(next,token),false);
      now+=53538;
      cli.resolve(mode==='lost reply'?null:{...flagged,data:{...flagged.data,status:mode==='not completed'?'triggered':'completed'}});
      await flush();
      assert.equal(checking,mode!=='lost reply');
      assert.equal(db.claim(next,token),false);
      assert.equal(calls.length,overlap?4:3);
      if(overlap){
        const [first,second]=db.compilers(id);
        assert.equal(first.phase,'confirming');
        assert.equal(first.pid,null);
        assert.equal(second.timing.admission.mode,'serial');
        assert.equal(second.timing.admission.duringPeerConfirmation,true);
        assert.match(compilerDurations(second.timing),/during-peer-confirmation/);
        assert.equal(second.editorCheck,'verified');
        assert.equal(second.timing.incremental?.previousVerified,mode==='peer rebuild'||mode==='peer fails'?undefined:true);
        assert.equal(db.read(id).state,'finishing');
      }
    }finally{
      now+=61778;
      cli.resolve(null);confirm.resolve();
      await work;
    }
    const row=db.read(id);
    assert.equal(row.state,mode==='lost reply'?'review':['verification fails','peer fails'].includes(mode)?'failed':'succeeded',row.reason);
    assert.equal(db.claim(next,token),mode!=='lost reply');
    assert.equal(calls.length,mode==='lost reply'?3:4);
    const second=db.compilers(id)[1];
    if(mode!=='lost reply')assert.equal(second.timing.admission.sinceAdmissionMs,overlap?53538:115316);
    if(mode==='peer rebuild')assert.equal(reads[1],2);
  });
}

test('large mixed compiler replies retain native up_to_date and completed states',t=>{
  const {api}=fixture(t);
  const results=['up_to_date','completed'].map((status,i)=>({side:['left','right'][i],
    reply:{...good,data:{...good.data,status,warnings:['warning'.repeat(15000)]}}}));
  const text=api.services.compilationOutput(results);
  assert.ok(text.length<=65536);
  assert.deepEqual(JSON.parse(text).map(item=>item.reply.data.status),['up_to_date','completed']);
});

// Hold the first Editor at each boundary, including the read-only status
// after the domain counter. Only the independent baseline may move ahead.
for(const mode of ['ready','late baseline','stale','dip','recovered','stale failure','unknown status','wrong peer',
  'no marker','serial','one cpu','exit nonzero','no completion','no bound peer']){
  test('paired baseline during reload confirmation: '+mode,async t=>{
    const {api,db,id,next,runtime,projects,run}=harness(t);
    const idle=Promise.withResolvers(),domain=Promise.withResolvers(),status=Promise.withResolvers();
    const peer=Promise.withResolvers(),right=Promise.withResolvers();
    const calls=[],reads=[0,0],timeline=[];
    const early=!['serial','one cpu','exit nonzero','no completion','no bound peer'].includes(mode);
    const prefetch=early&&mode!=='no marker';
    const expires=['dip','stale','stale failure','recovered'].includes(mode);
    const testsBudget=mode==='dip'||mode==='recovered';
    if(testsBudget)t.mock.timers.enable({apis:['setInterval']});
    let now=1000,free=2344*MiB;
    const resources={serial:mode==='serial',cpus:mode==='one cpu'?1:8,get free(){return free;}};
    runtime.now=()=>now;
    runtime.compile=(mask,child,budget)=>api.services.compile(mask,child,{...budget,resources,
      editors:mode==='no bound peer'?budget.editors.slice(0,1):budget.editors,
      manual:mask=>mask===1||mode!=='no marker',
      readEditor:async()=>{
        await idle.promise;
        return {...ready,side:'left'};
      },
      readRefresh:async mask=>{
        const n=++reads[mask-1];
        if(mask===1){
          if(n===1)return [{...state,side:'left'}];
          await domain.promise;
          return [{...state,side:'left',domains:2,compilations:3}];
        }
        if(n===1)await peer.promise;
        if(n===2&&mode==='stale failure')throw Error('Editor changed');
        return [{...state,side:mode==='wrong peer'?'left':'right',domains:n,compilations:n+1}];
      },
      launch(_,args){
        if(args.at(-1)==='recompile_status'){
          calls.push('confirm');
          const task=fakeProcess(30,status.promise);
          if(mode==='unknown status')Object.assign(task.child,{exitCode:null,signalCode:null});
          return task;
        }
        const left=args.includes(projects.left);
        calls.push(left?'left':'right');
        timeline.push(now);
        if(!left)return fakeProcess(31,right.promise);
        const task=fakeProcess(20,{...flagged,data:{...flagged.data,status:mode==='no completion'?'triggered':'completed'}});
        task.child.exitCode=mode==='exit nonzero'?1:0;
        return task;
      }});
    const confirmed={status:'completed',failed:false,compilationFailed:false,errors:[]};
    const result={...good,data:{...good.data,status:'up_to_date'}};
    const work=run();
    const blocked=['unknown status','wrong peer','stale failure'].includes(mode);
    try{
      await flush();
      assert.deepEqual(calls,['left']);
      assert.deepEqual(reads,[1,0]);
      now+=67349; idle.resolve();await flush();
      assert.deepEqual(reads,[2,Number(prefetch)]);
      assert.deepEqual(calls,['left']);
      if(mode!=='late baseline'){now+=1210;peer.resolve();await flush();}
      assert.equal(db.claim(next,token),false);
      domain.resolve();await flush();
      assert.deepEqual(calls,['left','confirm']);
      if(testsBudget){
        free=recoveredFree;
        now+=4000;t.mock.timers.tick(4000);await flush();
        assert.deepEqual(calls,['left','confirm']);
        now+=2000;t.mock.timers.tick(2000);
        if(mode==='dip')free=1024*MiB;
        await flush();
        assert.deepEqual(calls,mode==='dip'?['left','confirm']:['left','confirm','right']);
        assert.equal(reads[1],mode==='dip'?1:2);
      }
      now+=expires?6200:1320;
      const admitted=now;
      status.resolve(confirmed);await flush();
      if(mode==='late baseline'){
        assert.equal(db.compilers(id)[0].editorCheck,'verified');
        assert.deepEqual(calls,['left','confirm']);
        now+=7000;peer.resolve();await flush();
      }
      assert.equal(db.claim(next,token),false);
      assert.deepEqual(calls,blocked?['left','confirm']:['left','confirm','right']);
      assert.equal(reads[1],mode==='no marker'?0:expires?2:1);
      if(!blocked){
        const admission=db.compilers(id)[1].timing.admission;
        assert.equal(admission.mode,mode==='recovered'?'recovered':'serial');
        assert.equal(timeline[1],mode==='late baseline'?now:mode==='recovered'?admitted-6200:admitted);
        if(prefetch){
          assert.deepEqual(admission.preflight,{overlapMs:mode==='late baseline'?1320:1210,expired:expires});
          assert.match(compilerDurations({admission}),/preflight-overlap/);
          assert.equal(compilerDurations({admission}).includes('baseline-refreshed'),expires);
        }else assert.equal(admission.preflight,undefined);
      }
    }finally{
      idle.resolve();peer.resolve();domain.resolve();status.resolve(confirmed);right.resolve(result);
      await work;
    }
    assert.equal(db.read(id).state,blocked?'review':'succeeded',db.read(id).reason);
    assert.equal(db.claim(next,token),!blocked);
  });
}

// In a memory-limited pair the first Editor can prove its new domain
// before the other CLI has even started. Hold both the second compiler
// and the eventual joint status open to distinguish the two barriers.
for(const mode of ['ready','replacement','uncertain','both flagged','failed status','concurrent'])
test('an early reload confirmation cannot replace the joint Editor check: '+mode,async t=>{
  const {api,db,runtime,projects,create}=fixture(t,true);
  const id=create('compile'),next=create('compile','other');
  db.register(next,token);
  const other=Promise.withResolvers(),joint=Promise.withResolvers();
  const admission=runtime.inspectEditors;
  const statuses=[0,0],states=[0,0],counters=[0,0],calls=[];
  const first=()=>db.compilers(id)[0];
  let time=1000,waiting=true;
  runtime.now=()=>time;
  runtime.inspectEditors=(mask,step,options)=>step?api.services.inspectEditors(mask,step,options):admission(mask);
  runtime.execute=(spec,id,token,child,budget)=>api.services.compile(3,child,{...budget,manual:()=>true,
    resources:mode==='concurrent'?enough:{...enough,free:1},
    readRefresh:async mask=>{
      if(!counters[mask-1]++)return [state];
      if(mask===1)time+=1307;
      return [{...state,domains:2,compilations:3}];
    },
    launch(_,args){
      const left=args.includes(projects.left),action=args.at(-1);
      calls.push([left?'left':'right',action]);
      if(action==='recompile_status'){
        if(left)time+=1318;
        return fakeProcess(left?30:31,{status:'completed',failed:false,errors:[],compilationFailed:mode==='failed status'});
      }
      return left?fakeProcess(10,flagged):fakeProcess(11,other.promise);
    }
  });
  t.mock.method(UnityCliClient.prototype,'request',async function(args){
    const index=Number(this.projectPath===projects.right),call=++statuses[index];
    assert.deepEqual(args,['status','--project-path',this.projectPath]);
    if(!index){
      if(call===1)time+=4923;
      else if(waiting)time+=8654;
      else await joint.promise;
    }
    const changed=mode==='replacement'&&!index&&!waiting;
    return {envelope:{data:{instances:[{role:'main',projectPath:this.projectPath,state:'ready',pid:changed?99:4+index}]}}};
  });
  t.mock.method(UnityCliClient.prototype,'automation',async function(name){
    assert.equal(name,'vm_auto_editor_state');
    const index=Number(this.projectPath===projects.right);
    if(++states[index]===1&&!index)time+=10363;
    return {result:{projectPath:this.projectPath,isPlaying:false,isPaused:false,isIdle:true,isCompiling:false,
      isUpdating:false,isChangingPlayMode:false,activeScenePath:'private-scene'}};
  });
  const work=api.work(db,id,token,{kind:'compile',mask:3},runtime);
  const reused=mode!=='failed status';
  try{
    await flush();
    assert.equal(calls.some(([side,cmd])=>side==='right'&&cmd==='600'),true);
    assert.deepEqual(statuses,[reused?1:2,0]);
    assert.deepEqual(states,statuses);
    assert.equal(first().phase,reused?'succeeded':'failed');
    assert.equal(first().editorCheck,'verified');
    assert.equal(db.claim(next,token),false);
    const {timing}=first();
    assert.equal(!!timing.reusedReloadCheck,reused);
    if(reused){
      assert.equal(timing.exitToVerifiedMs,timing.exitToResultMs);
      assert.equal(timing.exitToVerifiedMs-timing.exitToStableMs,1307+1318);
      assert.equal(timing.statusBreakdown.results.reachable.totalMs,4923);
      assert.equal(timing.statusBreakdown.shellStarts,1);
      assert.match(compilerDurations(timing),/reload-check=reused/);
      assert.match(compilerDurations(timing),/status-requests=1 .*editor-requests=1/);
    }
    waiting=false;
    time+=94000;
    other.resolve(mode==='uncertain'?null:mode==='both flagged'?flagged:{...good,data:{...good.data,status:'completed'}});
    await flush();
    if(mode!=='uncertain'){
      assert.equal(first().editorCheck,'rechecking');
      assert.equal(first().timing.peerCheck.trigger,'right');
      assert.equal(db.read(id).state,'running');
      assert.equal(db.claim(next,token),false);
    }
  }finally{joint.resolve();other.resolve(good);await work;}
  const review=['replacement','uncertain'].includes(mode);
  assert.equal(db.read(id).state,review?'review':reused?'succeeded':'failed',db.read(id).reason);
  assert.equal(db.claim(next,token),!review);
  assert.equal(first().timing.peerCheck?.probes,mode==='uncertain'?undefined:1);
  assert.deepEqual(statuses,[mode==='uncertain'?1:reused?2:3,mode==='uncertain'?0:mode==='both flagged'?2:1]);
  assert.equal(calls.filter(([,cmd])=>cmd==='600').length,2);
  assert.deepEqual(counters,[2,mode==='uncertain'?1:2]);
  if(mode==='replacement')assert.match(db.read(id).reason,/instance changed/);
  const receipt=JSON.parse(db.result(id).output)[0].postReload;
  assert.equal(receipt.after,2);
  assert.equal('editor' in receipt,false);
  assert.doesNotMatch(JSON.stringify(receipt),/private-scene/);
});

// A clean result after the contradictory-flag check is positive evidence
// that this domain is reachable. The final two identity reads can overlap.
for(const mode of ['ready','replacement','busy'])test('the peer check is independently timed and guarded: '+mode,async t=>{
  const {api,db,runtime,projects,create}=fixture(t,true);
  const id=create('compile'),next=create('compile','other');
  db.register(next,token);
  const leader=Promise.withResolvers(),releaseLeft=Promise.withResolvers(),releaseRight=Promise.withResolvers();
  const statuses=[0,0],commands=[0,0],counters=[0,0],launches=[];
  let time=Date.now(),waiting=0;
  const peer=()=>db.compilers(id).find(c=>c.side==='right');
  runtime.now=()=>time;
  runtime.pause=async ms=>{
    assert.equal(mode,'busy');
    assert.equal(db.claim(next,token),false);
    time+=ms;
    waiting++;
    await flush();
  };
  const admission=runtime.inspectEditors;
  runtime.inspectEditors=(mask,observe,options)=>observe?api.services.inspectEditors(mask,observe,options):admission(mask);
  runtime.execute=(spec,id,token,child,budget)=>api.services.compile(3,child,{...budget,resources:enough,
    manual:()=>true,readRefresh:async mask=>[counters[mask-1]++?{...state,compilations:3,domains:2}:state],
    launch(_,args){
      launches.push(args.at(-1));
      if(args.at(-1)==='recompile_status')return fakeProcess(12,
        {status:'completed',failed:false,compilationFailed:false,errors:[]});
      return args.includes(projects.left)?fakeProcess(10,leader.promise):
        fakeProcess(11,{...good,data:{...good.data,status:'completed'}});
    }
  });
  t.mock.method(UnityCliClient.prototype,'request',async function(args){
    const index=Number(this.projectPath===projects.right),call=++statuses[index];
    assert.deepEqual(args,['status','--project-path',this.projectPath]);
    if(mode!=='busy'&&call===2)await (index?releaseRight:releaseLeft).promise;
    const pid=mode==='replacement'&&index&&call===2?555:4+index;
    return {envelope:{data:{instances:[{projectPath:this.projectPath,role:'main',state:'ready',pid}]}}};
  });
  t.mock.method(UnityCliClient.prototype,'automation',async function(name){
    assert.equal(name,'vm_auto_editor_state');
    const index=Number(this.projectPath===projects.right);
    const busy=++commands[index]<=10&&index===0&&mode==='busy';
    return {result:{projectPath:this.projectPath,isPlaying:false,isPaused:false,isIdle:!busy,isCompiling:false,
      isUpdating:busy,isChangingPlayMode:false}};
  });
  const ticket=api.work(db,id,token,{kind:'compile',mask:3},runtime);
  await flush();
  const initial=peer();
  assert.equal(initial.editorCheck,'verified');
  time+=33000;
  leader.resolve(mode==='busy'?{...good,data:{...good.data,status:'completed'}}:flagged);
  try{
    if(mode!=='busy'){
      await flush();
      assert.deepEqual(statuses,[2,2]); // neither final response has been released
      assert.equal(peer().editorCheck,'rechecking');
      assert.equal(peer().timing.peerCheck.trigger,'left');
      assert.equal(peer().timing.peerCheck.step,'status');
      assert.equal(db.claim(next,token),false);
      time+=4100;
      releaseRight.resolve();
      await flush();
      assert.equal(peer().editorCheck,mode==='replacement'?'rechecking':'verified');
      assert.equal(db.claim(next,token),false);
      time+=900;
    }
  }finally{releaseRight.resolve();releaseLeft.resolve();await ticket;}
  const observed=peer(),timing=observed.timing,check=timing.peerCheck;
  assert.equal(timing.verifiedAt,initial.timing.verifiedAt);
  assert.equal(timing.exitToVerifiedMs,initial.timing.exitToVerifiedMs);
  assert.equal(timing.probes,1);
  assert.equal(timing.statusBreakdown.results.reachable.calls,1);
  assert.equal(observed.editorCheck,mode==='replacement'?'unconfirmed':'verified');
  assert.equal(db.read(id).state,mode==='replacement'?'review':'succeeded',db.read(id).reason);
  assert.equal(db.claim(next,token),mode!=='replacement');
  assert.deepEqual(counters,[2,2]); // no repeated compilation or domain baseline
  assert.deepEqual(launches,mode==='busy'?['600','600']:['600','600','recompile_status']);
  if(mode==='busy'){
    assert.equal(waiting,10);
    assert.equal(check.rounds,2);
    assert.equal(check.probes,2);
    assert.equal(statuses[1],3);
  }else{
    assert.equal(check.rounds,1);
    assert.equal(check.probes,1);
    assert.equal(check.statusElapsedMs,4100);
    assert.equal(check.afterPeerMs,mode==='replacement'?undefined:0);
    if(mode==='replacement'){
      assert.equal(commands[1],1);
      assert.match(db.read(id).reason,/instance changed/);
    }else{
      assert.equal(check.elapsedMs,4100);
      assert.equal(check.statusBreakdown.results.reachable.totalMs,4100);
      assert.equal(check.verifiedAt-initial.timing.verifiedAt,37100);
    }
  }
});

test('a previously verified Editor must still match when the other compiler returns',async t=>{
  const {db,id,next,run,left,right,runtime}=harness(t,{kind:'script'});
  const initial=runtime.inspectEditors;
  let probes=0,tests=0;
  runtime.inspectEditors=async(mask,observe)=>{
    const states=await initial(mask);
    if(observe&&mask===2&&++probes===2)states[1].pid=42;
    return states;
  };
  runtime.execute=async()=>{tests++;return {code:0};};
  const ticket=run();
  right.resolve(good);await flush();
  const early=probes;
  left.resolve(good);await ticket;
  assert.equal(early,1);
  assert.equal(probes,2);
  assert.equal(tests,0);
  assert.equal(db.read(id).state,'review');
  assert.match(db.read(id).reason,/instance changed/);
  assert.equal(db.claim(next,token),false);
});

test('an uncertain sibling drains the outstanding early probe before review without retrying it',async t=>{
  const {db,id,next,run,left,right,runtime}=harness(t);
  const blocked=Promise.withResolvers(),initial=runtime.inspectEditors;
  let calls=0;
  runtime.inspectEditors=async(mask,observe)=>{
    if(!observe)return initial(mask);
    calls++;
    await blocked.promise;
    return [{side:'left',pending:true}];
  };
  const ticket=run();
  left.resolve(good);await flush();
  right.reject(Object.assign(Error('lost'),{killed:true}));await flush();
  try{
    assert.equal(calls,1);
    assert.equal(db.read(id).state,'running');
    assert.equal(db.claim(next,token),false);
  }finally{blocked.resolve();await ticket;}
  assert.equal(calls,1);
  assert.equal(db.read(id).state,'review');
  assert.match(db.read(id).reason,/Unconfirmed compilation/);
  assert.equal(db.claim(next,token),false);
});

// The forced-reload line can precede Pipeline shutdown. A status launched
// in that gap may spend its entire ten seconds on the outgoing domain.
// Replay a completed CLI response with 32 seconds of build-to-stop time,
// then 16 seconds of downtime. The control has no proof of a replaced DLL.
for(const mode of ['control','updated','confirm','quiet','rotated','failed','up to date','unbound','before start',
  'pdb','zero','multiple','reloaded','no baseline','wrong editor','changed counters']){
  test('defer old Pipeline discovery after a verified assembly copy: '+mode,async t=>{
    const {api,db,create,runtime,root}=fixture(t);
    const id=create('compile'),next=create('compile','other');
    db.register(next,token);
    const copy='[2707/2708  0s] CopyFiles Library/ScriptAssemblies/Project.Runtime.dll\r\n';
    const built='*** Tundra build success (117.98 seconds - 0:01:57), 9 items updated, 2708 evaluated\r\n';
    const end='Start HTTP server: port:7801\nDomain Reload Profiling: 22161ms\n';
    const disposed='Pipeline: unhandled error serving POST /api/exec: System.ObjectDisposedException: Cannot access a disposed object.\n';
    const response="Object name: 'System.Net.HttpListenerResponse'.\n";
    const log=editorLog(t,'EditorCli.log',copy+built);
    let now=0,launched=0,reads=0,confirmations=0;
    const probes=[],commands=[];
    const replay=['control','updated','confirm','wrong editor','changed counters'].includes(mode);
    const events=[[32000,'Reloading assemblies after forced synchronous recompile.\nBegin MonoManager ReloadAssembly\n'+
      'Pipeline Server stopped\n'+disposed+response+disposed+"Object name: 'Other'.\n"],[48000,end+disposed+response]];
    function advance(ms){
      now+=ms;
      if(replay)while(events.length&&now>=events[0][0])log.append(events.shift()[1]);
      if(mode==='rotated'&&now===3000)log.rotate();
      if(mode==='quiet')log.append('no progress\n');
    }
    t.mock.method(process,'kill',(pid,signal)=>{
      assert.equal(signal,0);
      if(mode==='unbound'&&pid===ready.pid)throw Object.assign(Error('missing'),{code:'ESRCH'});
      return true;
    });
    runtime.now=()=>now;
    runtime.pause=async ms=>{
      assert.equal(db.claim(next,token),false);
      assert.equal(ms,1000);
      await flush();advance(ms);
    };
    runtime.inspectEditors=(mask,step,opts)=>step?api.services.inspectEditors(mask,step,opts):[ready];
    runtime.execute=(spec,id,token,child,budget)=>api.services.compile(1,child,{...budget,manual:()=>mode!=='no baseline',
      sleep:runtime.pause,readRefresh:async()=>[reads++?{...state,domains:2,compilations:mode==='changed counters'?4:3}:state],
      launch(_,args){
        if(args.at(-1)==='recompile_status'){
          confirmations++;
          return fakeProcess(23,{status:'completed',failed:false,compilationFailed:false,errors:[]});
        }
        launched++;
        if(mode!=='before start'){
          log.append(mode==='control'?'':mode==='pdb'?copy.replace('.dll','.pdb'):copy);
          log.append(mode==='zero'?built.replace('9 items','0 items'):built);
          if(mode==='multiple')log.append(built);
          if(mode==='reloaded')log.append(end);
        }
        return fakeProcess(22,mode==='failed'?bad:{...good,data:{...good.data,status:mode==='up to date'?'up_to_date':'completed',
          compilationFailed:mode==='confirm'}});
      }});
    t.mock.method(UnityCliClient.prototype,'request',async()=>{
      probes.push(now);
      if(replay&&now<48000){
        advance(7000);
        const code='STATUS_ALL_UNREACHABLE';
        throw new UnityCliError('cli_command_failed',code,{response:{envelope:{errors:[{code}]}}});
      }
      return {envelope:{data:{instances:[{role:'main',projectPath:root,state:'ready',pid:mode==='wrong editor'?99:4}]}}};
    });
    t.mock.method(UnityCliClient.prototype,'automation',async()=>{
      commands.push(now);
      return {result:{projectPath:root,isPlaying:false,isPaused:false,isIdle:true,isCompiling:false,isUpdating:false,isChangingPlayMode:false}};
    });
    await api.work(db,id,token,{kind:'compile',mask:1},runtime);
    const row=db.read(id),{timing}=db.compilers(id)[0],review=['wrong editor','changed counters'].includes(mode);
    assert.equal(row.state,review?'review':mode==='failed'?'failed':'succeeded',row.reason);
    assert.equal(db.claim(next,token),!review);
    assert.equal(launched,1);
    assert.equal(confirmations,Number(mode==='confirm'));
    if(mode==='control')assert.deepEqual(probes,[0,7000,14000,21000,28000,48000]);
    else if(replay){
      assert.deepEqual(probes,mode==='confirm'?[48000,48000]:[48000]);
      assert.equal(timing.assemblyWaitMs,32000);
      assert.equal(timing.pipelineWaitMs,16000);
      assert.match(compilerDurations(timing),/assembly-updated=32\.0s/);
    }else assert.deepEqual(probes,[mode==='quiet'?40000:mode==='rotated'?3000:0]);
    if(replay&&!review){
      assert.equal(timing.engine.disposedExecResponses,3);
      assert.equal(timing.engine.disposedWhileStopped,1);
      assert.deepEqual(commands,mode==='confirm'?[48000,48000]:[48000]);
      assert.equal(timing.exitToVerifiedMs,48000);
    }
    if(mode==='wrong editor')assert.deepEqual(commands,[]);
  });
}

for(const mode of ['status','idle','counter','confirm idle','confirm counter','replace']){
  test('do not chain a command across an in-flight Pipeline restart: '+mode,async t=>{
    const {api,runtime,db,create,root}=fixture(t);
    const id=create('compile'),next=create('compile','other');
    db.register(next,token);
    const log=editorLog(t,'Editor.log','before\n');
    const stop='Begin MonoManager ReloadAssembly\nPipeline Server stopped\n';
    const restart='Start HTTP server: port:7801\nDomain Reload Profiling: 4000ms\n';
    let now=0,reads=0,queries=0,probes=0,launched=0,confirmations=0;
    const confirm=mode.startsWith('confirm');
    runtime.now=()=>now;
    t.mock.method(process,'kill',()=>true);
    runtime.pause=async ms=>{
      assert.equal(db.claim(next,token),false);
      assert.equal(ms,1000);
      await flush();
      now+=ms;
      if(now===4000)log.append(restart);
    };
    runtime.inspectEditors=(mask,step,opts)=>step?api.services.inspectEditors(mask,step,opts):[ready];
    runtime.execute=(spec,id,token,child,budget)=>api.services.compile(1,child,{...budget,manual:()=>true,
      sleep:runtime.pause,readRefresh:async()=>{
        if(!reads++)return [state];
        if(mode.endsWith('counter')&&reads===2)log.append(stop);
        else assert.ok(probes>=2,'old idle read must not trigger a counter query');
        return [{...state,domains:2,compilations:3}];
      },
      launch(_,args){
        if(args.at(-1)==='recompile_status'){
          assert.equal(now,4000);
          confirmations++;
          return fakeProcess(23,{status:'completed',failed:false,compilationFailed:false,errors:[]});
        }
        launched++;
        return fakeProcess(22,{...good,data:{...good.data,status:'completed',compilationFailed:confirm}});
      }});
    t.mock.method(UnityCliClient.prototype,'request',async()=>{
      if(++probes===1&&mode==='status'){log.append(stop+restart);now=4000;}
      const pid=mode==='replace'&&probes>1?99:4;
      return {envelope:{data:{instances:[{role:'main',projectPath:root,state:'ready',pid}]}}};
    });
    t.mock.method(UnityCliClient.prototype,'automation',async()=>{
      if(++queries===1&&['idle','confirm idle','replace'].includes(mode))log.append(stop);
      if(mode==='status')assert.equal(probes,2);
      return {result:{projectPath:root,isPlaying:false,isPaused:false,isIdle:true,isCompiling:false,isUpdating:false,isChangingPlayMode:false}};
    });
    await api.work(db,id,token,{kind:'compile',mask:1},runtime);
    const row=db.read(id),{timing}=db.compilers(id)[0];
    assert.equal(row.state,mode==='replace'?'review':'succeeded',row.reason);
    assert.equal(launched,1);
    assert.equal(confirmations,Number(confirm));
    assert.equal(probes,confirm?3:2);
    assert.equal(reads,mode==='replace'?1:mode.endsWith('counter')?3:2);
    assert.equal(timing.reloadProgress.discardedReads,1);
    if(mode==='status'){
      assert.equal(timing.reloadProgress.discardedProbeMs,4000);
      assert.equal(timing.recovery.probeMs,4000);
      assert.equal(timing.recovery.otherMs,0);
      assert.match(compilerDurations(timing),/discarded-probe=4\.0s/);
    }
    assert.equal(timing.reloadProgress.before,mode==='status'?'vm_auto_editor_state':
      mode==='confirm counter'?'recompile_status':mode==='counter'?'editor_acceptance':'editor_verification');
    assert.equal(db.claim(next,token),mode!=='replace');
  });
}

for(const mode of ['control','announced','silence','rotation','new instance','contradiction','current','failed']){
  test('defer outgoing-domain probes after Unity announces a forced reload: '+mode,async t=>{
    const {api,runtime,db,create,root}=fixture(t);
    const id=create('compile'),next=create('compile','other');
    db.register(next,token);
    const forced='Reloading assemblies after forced synchronous recompile.\n';
    const log=editorLog(t,'EditorCli.log',forced);
    const probes=[];
    let now=0,reads=0,launched=0;
    const stableAt=mode==='silence'?20000:mode==='rotation'?3000:mode==='current'||mode==='failed'?0:6500;
    const events=[[3000,'Begin MonoManager ReloadAssembly\nPipeline Server stopped\n'],
      [6500,'Start HTTP server: port:7777\nDomain Reload Profiling: 3456ms\n']];
    function advance(ms){
      now+=ms;
      if(mode==='silence'){log.append(forced);return;}
      while(events.length&&now>=events[0][0]){
        if(mode==='rotation')log.rotate();
        log.append(events.shift()[1]);
      }
    }
    t.mock.method(process,'kill',(_pid,signal)=>{assert.equal(signal,0);return true;});
    runtime.now=()=>now;
    runtime.pause=async ms=>{
      assert.equal(db.claim(next,token),false);
      if(now<3000){
        const {timing}=db.compilers(id)[0];
        assert.equal(timing.step,'reload_announced');
        assert.equal(timing.reloadProgress.announcedAt,0);
        assert.match(timing.lastUnmet,/forced assembly reload/);
      }
      await flush();
      advance(ms);
    };
    runtime.inspectEditors=(mask,step,opts)=>step?api.services.inspectEditors(mask,step,opts):[ready];
    runtime.execute=(spec,id,token,child,budget)=>api.services.compile(1,child,{...budget,manual:()=>true,
      sleep:runtime.pause,readRefresh:async()=>[reads++?{...state,domains:2,compilations:3}:state],
      launch(_,args){
        if(args.at(-1)==='recompile_status')return fakeProcess(23,{status:'completed',failed:false,compilationFailed:false,errors:[]});
        launched++;
        if(mode!=='control')log.append(forced);
        return fakeProcess(22,mode==='failed'?bad:{...good,data:{...good.data,status:mode==='current'?'up_to_date':'completed',
          compilationFailed:mode==='contradiction'}});
      }});
    t.mock.method(UnityCliClient.prototype,'request',async()=>{
      probes.push(now);
      if(now<stableAt){
        advance(10000);
        const code='STATUS_ALL_UNREACHABLE';
        throw new UnityCliError('cli_command_failed',code,{response:{envelope:{errors:[{code}]}}});
      }
      return {envelope:{data:{instances:[{role:'main',projectPath:root,state:'ready',pid:mode==='new instance'?99:4}]}}};
    });
    t.mock.method(UnityCliClient.prototype,'automation',async()=>({result:{projectPath:root,isPlaying:false,
      isPaused:false,isIdle:true,isCompiling:false,isUpdating:false,isChangingPlayMode:false}}));
    await api.work(db,id,token,{kind:'compile',mask:1},runtime);
    const row=db.read(id),{timing}=db.compilers(id)[0];
    assert.equal(row.state,mode==='new instance'?'review':mode==='failed'?'failed':'succeeded',row.reason);
    assert.equal(launched,1);
    assert.equal(db.claim(next,token),mode!=='new instance');
    if(mode==='control')assert.deepEqual(probes,[0,10000]);
    else if(mode==='current'||mode==='failed')assert.deepEqual(probes,[0]);
    else{
      assert.deepEqual(probes,mode==='contradiction'?[7000,7000]:[mode==='silence'?20000:mode==='rotation'?3000:7000]);
      assert.equal(timing.announcedWaitMs,mode==='silence'?20000:3000);
      assert.match(compilerDurations(timing),/reload-announced=/);
    }
  });
}

for(const sample of ['recover','both busy','new peer','deadline']){
  test('only retry the blocked migration preflight, then recheck both identities: '+sample,async t=>{
    const {runtime,db,id,next,run,started,left,right}=harness(t,{kind:'migration'});
    const inspect=runtime.inspectEditors;
    let now=0,pass=0,healthy=0,busy=0;
    runtime.now=()=>now;
    runtime.pause=async ms=>{
      assert.equal(db.claim(next,token),false);
      if(db.read(id).state==='held'){db.requestMigration(id,'final');pass++;return;}
      assert.equal(db.read(id).state,'finishing');
      assert.deepEqual(started,[]);
      if(sample!=='both busy')assert.equal(healthy,1);
      now+=ms;
      await flush();
    };
    runtime.inspectEditors=async(mask,step)=>{
      const states=await inspect(mask);
      if(!pass||started.length)return states.filter(e=>mask&(e.side==='left'?1:2));
      const pending=side=>({side,pending:true,busy:'temporarily unreachable'});
      if(mask===3){
        healthy++;busy++;
        return [sample==='both busy'?pending('left'):states[0],pending('right')];
      }
      if(mask===2){
        if(++busy<6||sample==='deadline')return [pending('right')];
        step('right','vm_auto_editor_state');
        return [states[1]];
      }
      healthy++;
      if(sample!=='both busy')assert.equal(busy,6);
      step('left','vm_auto_editor_state');
      return [sample==='new peer'?{...states[0],pid:99}:states[0]];
    };
    left.resolve(good);right.resolve(good);
    await run();
    const job=db.read(id);
    const ok=sample==='recover'||sample==='both busy';
    assert.equal(job.state,ok?'succeeded':'review',job.reason);
    assert.equal(db.claim(next,token),ok);
    assert.deepEqual(started,ok?['left','right']:[]);
    if(sample==='deadline'){
      assert.equal(now,180000);
      assert.equal(healthy,1);
      assert.match(job.reason,/unreachable/);
    }else{
      assert.equal(busy,6);
      assert.ok(healthy<=3);
      if(sample==='new peer')assert.match(job.reason,/instance changed/);
    }
  });
}

for(const mode of ['success','failure','unconfirmed','changed']){
  test('only a fresh Unity result identifies incremental compilation after a checkpoint: '+mode,t=>{
    const {db,create}=fixture(t);
    const id=create('migration');
    db.register(id,token);db.claim(id,token);db.start(id,token,null);
    db.requestMigration(id,'checkpoint');
    const finish=(phase,cliStatus,verified=true)=>{
      db.child(id,null,{side:'project',phase:'preparing'});
      db.child(id,null,{side:'project',phase,timing:{cliStatus,cliStartedAt:10,cliExitedAt:20,cliMs:10,
        verifiedAt:verified?44:undefined,exitToResultMs:1,stepSince:44,step:null,spentMs:{}}});
    };
    finish(mode==='failure'?'failed':'succeeded','completed',mode!=='unconfirmed');
    db.resumeMigration(id,token,{code:1,reason:'other side failed',output:'failed'});
    db.requestMigration(id,'checkpoint');
    const pending=db.compilers(id)[0];
    assert.equal(pending.timing,undefined);
    assert.equal(pending.previousTiming.verifiedSuccess,!['failure','unconfirmed'].includes(mode));
    finish('succeeded',mode==='changed'?'completed':'up_to_date');
    const current=db.compilers(id)[0];
    if(mode==='changed')assert.equal(current.timing.incremental,undefined);
    else{
      assert.equal(current.timing.incremental.previousVerified,mode==='success');
      assert.match(compilerDurations(current.timing),/unity=up_to_date/);
    }
    assert.equal(current.totals.passes,2);
  });
}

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
  const {api,db,id,next,left,right,run,projects,started}=harness(t,{resources:{...enough,free:1024}});
  const roots=Object.values(projects);
  assert.match(serialReason(roots,{...enough,cpus:1}),/CPU/);
  assert.match(serialReason(roots,{...enough,serial:true}),/SERIAL/);
  assert.match(serialReason([roots[0],path.join(roots[0],'nested')],enough),/Overlapping/);
  const ticket=run();await flush();
  assert.deepEqual(started,['left']);
  const waiting=db.compilers(id)[1];
  assert.equal(waiting.phase,'waiting');
  assert.match(waiting.reason,/left.*4 GiB/);
  const activity=()=>api.info(db,db.read(next)).blockingCompilation;
  assert.equal(activity().steps.find(s=>s.side==='right').waitingFor,'memory-or-peer');
  left.resolve(bad);await flush();
  assert.deepEqual(started,['left','right']);
  assert.equal(activity().steps.some(s=>s.waitingFor),false);
  right.resolve(good);await ticket;
  assert.equal(activity(),undefined);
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

function recordReloadPair(db,now,{previous=false,change=()=>{}}={}){
  const id=db.create({kind:'compile',mask:3,token,who:'history',version:null});
  db.sql("UPDATE jobs SET state='succeeded',finished=? WHERE id=?").run(now-100,id);
  for(const side of ['left','right']){
    const second=side==='right';
    const t={cliStartedAt:now-163000+(second?41:0),cliExitedAt:now-(second?89000:122000),
      verifiedAt:now-(second?500:20000),cliStatus:'completed',engine:{domainReloadMs:second?29757:39549},
      admission:{availableMiB:5325,...(second?{mode:'parallel',peer:'left',dispatchMiB:5318}:{mode:'first'})},
      physicalMemory:{samples:93,lowSamples:83,belowMiB:4096,minimumMiB:second?416:380,minimumAt:now-(second?70542:68281)}};
    if(previous)t.verifiedSuccess=true;
    change(t,side);
    db.sql("INSERT INTO editor_compilers(id,side,phase,reason) VALUES(?,?,'succeeded','')").run(id,side);
    db.sql('INSERT INTO compiler_times(id,side,timing,previous) VALUES(?,?,?,?)')
      .run(id,side,previous?'{}':JSON.stringify(t),previous?JSON.stringify(t):null);
  }
  return db.read(id).seq;
}

test('reload pressure uses verified concurrent pairs, local roles, bounded history and no future evidence',t=>{
  const {db}=fixture(t,true),now=Date.now(),roles=['left','right'];
  const prior=recordReloadPair(db,now-60000,{previous:true,change(t,side){
    if(side==='right')t.admission.dispatchMiB=4960;
    else t.physicalMemory.minimumMiB=398;
  }});
  const latest=recordReloadPair(db,now);
  const before=recentReloadPressure(db,roles,now-10000);
  assert.equal(before.seq,prior);
  assert.equal(before.floorMiB,5586);
  assert.equal(before.pass,'previous');
  const current=recentReloadPressure(db,roles,now);
  assert.deepEqual(current,{seq:latest,pass:'timing',dispatchMiB:5318,minimumMiB:380,dropMiB:4938,
    floorMiB:5962,expiresAt:now-20000+4*3600000});
  assert.equal(recentReloadPressure(db,['one','two'],now),undefined);
  assert.equal(recentReloadPressure(db,roles,current.expiresAt),undefined);
  for(let i=0;i<8;i++)recordReloadPair(db,now,{change:t=>t.physicalMemory.minimumMiB=2725});
  assert.equal(recentReloadPressure(db,roles,now),undefined);
});

test('reload pressure reports an estimate above the cap and defers a repeated near-cap launch',async t=>{
  const {db,id,run,started,left,right}=harness(t,{resources:{...enough,free:8119*MiB}});
  const seq=recordReloadPair(db,Date.now(),{change(t,side){
    t.admission.availableMiB=8098;
    if(side==='right')t.admission.dispatchMiB=8119;
    t.physicalMemory.minimumMiB=side==='right'?608:572;
  }});
  const work=run();await flush();
  assert.deepEqual(started,['left']);
  assert.match(db.compilers(id)[1].reason,/8192 MiB \(capped from 8571 MiB\)/);
  const {admission}=db.compilers(id)[0].timing;
  assert.equal(admission.reloadPressure.seq,seq);
  assert.equal(admission.reloadPressure.dropMiB,7547);
  assert.equal(admission.parallelFloorMiB,8192);
  assert.equal(admission.recoveryFloorMiB,8192);
  assert.match(compilerDurations({admission}),/low=572MiB capped-from=8571MiB/);
  left.resolve(good);await flush();
  assert.deepEqual(started,['left','right']);
  right.resolve(good);await work;
  assert.equal(db.read(id).state,'succeeded');
});

test('reload pressure ignores non-overlap, a single low, incomplete and mismatched passes',t=>{
  const {db}=fixture(t,true),now=Date.now();
  for(const change of [
    t=>t.verifiedSuccess=false,t=>t.cliStatus='up_to_date',t=>delete t.engine,
    t=>t.physicalMemory.minimumAt=now-92000,t=>t.physicalMemory.minimumAt=now-35000,
    t=>t.physicalMemory.minimumMiB=1640,t=>t.physicalMemory.lowSamples=1,
    t=>t.admission.peer='right',t=>t.admission.mode='serial',t=>t.peerCheck={},
    t=>t.cliStartedAt=now-100000,t=>delete t.verifiedAt
  ]){
    recordReloadPair(db,now,{previous:true,change:(stamp,side)=>{if(side==='right')change(stamp);}});
    assert.equal(recentReloadPressure(db,['left','right'],now),undefined,String(change));
  }
});

for(const end of ['headroom','drain','uncertain','ample','base shortage'])
test('reload pressure gates just the competing compiler through real queue admission: '+end,async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  let reads=0,free=end==='ample'?6000:end==='base shortage'?3500:5318;
  const resources={...enough,get free(){return (reads++===0&&free===5318?5325:free)*MiB;}};
  const {api,db,id,next,run,started,left,right}=harness(t,{resources});
  const seq=recordReloadPair(db,Date.now());
  const work=run();await flush();
  const ample=end==='ample',recovered=end==='headroom'||end==='base shortage';
  assert.deepEqual(started,ample?['left','right']:['left']);
  if(!ample){
    assert.match(db.compilers(id)[1].reason,new RegExp('pressure #'+seq+'.*5962 MiB'));
    const activity=api.info(db,db.read(next)).blockingCompilation;
    assert.equal(activity.steps.find(s=>s.side==='right').waitingFor,'memory-or-peer');
    assert.equal(activity.recoveryFloorMiB,5962);
    assert.doesNotMatch(JSON.stringify(activity),/reloadPressure|minimumMiB|expiresAt/);
    if(recovered){
      for(const sample of [5962,5962,5961,5962,5962]){
        free=sample;t.mock.timers.tick(2000);await flush();
        assert.deepEqual(started,['left']);
      }
      t.mock.timers.tick(2000);await flush();
      assert.deepEqual(started,['left','right']);
      assert.equal(db.compilers(id)[1].timing.admission.samples,6);
    }
  }
  if(end==='uncertain')left.reject(Object.assign(Error('no reply'),{killed:true}));
  else left.resolve(good);
  await flush();right.resolve(good);await work;
  if(end==='uncertain'){
    assert.deepEqual(started,['left']);
    assert.equal(db.read(id).state,'review');
  }else{
    assert.deepEqual(started,['left','right']);
    assert.equal(db.read(id).state,'succeeded');
    const {admission}=db.compilers(id)[1].timing;
    assert.equal(admission.mode,ample?'parallel':recovered?'recovered':'serial');
    assert.equal(admission.parallelFloorMiB,5962);
    assert.equal(admission.recoveryFloorMiB,5962);
    assert.equal(admission.reloadPressure.seq,seq);
    assert.match(compilerDurations({admission}),/parallel-floor=5962MiB pressure=#\d+ low=380MiB/);
  }
});

test('reload pressure keeps independent preflight and rechecks a stale baseline and new dip before dispatch',async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const {api,db,projects}=fixture(t,true),probe=Promise.withResolvers(),compiler=Promise.withResolvers();
  const calls=[],reports=[];
  let now=Date.now(),free=5318,reads=0;
  recordReloadPair(db,now);
  const work=api.services.compile(3,(_pid,report)=>reports.push(report),{
    reloadPressure:()=>recentReloadPressure(db,['left','right'],now),now:()=>now,
    resources:{...enough,get free(){return free*MiB;}},manual:()=>true,
    readRefresh:async mask=>{
      if(mask===1){
        reads++;
        if(reads===1)await probe.promise;
        if(reads===2)free=5318;
      }
      return [{...state,side:mask===1?'left':'right'}];
    },
    launch(_,args){
      const left=args.includes(projects.left);
      calls.push(left?'left':'right');
      return fakeProcess(left?111:112,left?good:compiler.promise);
    }
  });
  await flush();
  assert.deepEqual(calls,['right']);
  probe.resolve();await flush();
  assert.deepEqual(calls,['right']);
  free=6000;now+=6000;t.mock.timers.tick(6000);await flush();
  assert.equal(reads,2);
  assert.deepEqual(calls,['right']);
  free=6000;now+=6000;t.mock.timers.tick(6000);await flush();
  assert.deepEqual(calls,['right','left']);
  assert.equal(reads,3);
  assert.equal(reports.find(r=>r.side==='left'&&r.timing).timing.admission.baselineRefreshed,true);
  compiler.resolve(good);
  assert.equal((await work).code,0);
});

test('reload pressure history is not read for single, hard serial or verified peer checks',async t=>{
  const {api}=fixture(t,true);
  let reads=0;
  for(const [mask,serial,retryPeer] of [[1,false],[3,true],[3,false,'right']]){
    const result=await api.services.compile(mask,()=>{},{
      resources:{...enough,serial},retryPeer,reloadPressure:()=>{reads++;},
      launch:()=>fakeProcess(111,good)
    });
    assert.equal(result.code,0);
  }
  assert.equal(reads,0);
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

for(const exit of ['done','uncertain','recovered'])test('falling below 4 GiB after parallel admission preserves one lane: '+exit,async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  let reads=0,free=768*MiB;
  const resources={...enough,get free(){return reads++===0?enough.free:free;}};
  const {db,id,run,started,left,right}=harness(t,{resources});
  const work=run();
  await flush();
  assert.deepEqual(started,['left']);
  assert.match(db.compilers(id)[1].reason,/768 MiB/);
  if(exit==='recovered'){
    free=recoveredFree;
    t.mock.timers.tick(4000);await flush();
    assert.deepEqual(started,['left']);
    t.mock.timers.tick(2000);await flush();
    assert.deepEqual(started,['left','right']);
    assert.equal(db.compilers(id)[1].timing.admission.samples,3);
  }
  if(exit==='uncertain')left.reject(Object.assign(Error('unconfirmed'),{killed:true}));
  else left.resolve(good);
  await flush();
  right.resolve(good);
  await work;
  const second=db.compilers(id)[1];
  if(exit==='uncertain'){
    assert.deepEqual(started,['left']);
    assert.equal(second.phase,'skipped');
    assert.equal(db.read(id).state,'review');
  }else{
    assert.deepEqual(started,['left','right']);
    assert.equal(db.read(id).state,'succeeded');
    const {admission}=second.timing;
    assert.equal(admission.availableMiB,8192);
    assert.equal(admission.minimumMiB,768);
    assert.equal(admission.dispatchMiB,free/MiB);
    assert.equal(admission.mode,exit==='recovered'?'recovered':'serial');
    assert.match(compilerDurations(second.timing),/launch=.*initial=8192MiB/);
  }
});

test('a suspended first preflight does not delay the ready peer and cannot start a competing low-memory compile',async t=>{
  const {api,projects}=fixture(t,true),gate=Promise.withResolvers(),pending=Promise.withResolvers();
  const resources={...enough},launched=[],receipts=[];
  const work=api.services.compile(3,(_pid,report)=>receipts.push(report),{
    resources,manual:()=>true,readRefresh:async mask=>{
      if(mask===1)await gate.promise;
      return [{...state,side:mask===1?'left':'right'}];
    },
    launch(_,args){
      const first=args.includes(projects.left);
      launched.push(first?'left':'right');
      return fakeProcess(first?111:112,first?good:pending.promise);
    }
  });
  await flush();
  assert.deepEqual(launched,['right']);
  resources.free=2048*MiB;
  gate.resolve();await flush();
  assert.deepEqual(launched,['right']);
  assert.match(receipts.at(-1).reason,/Waiting for right/);
  pending.resolve(good);
  assert.equal((await work).code,0);
  assert.deepEqual(launched,['right','left']);
});

test('peer timing shows only a measured suffix of one completed recheck',()=>{
  const left={cliStartedAt:200,verifiedAt:4200,step:null};
  const right={cliStartedAt:400,verifiedAt:2000,step:null,peerCheck:{
    startedAt:3000,verifiedAt:4500,trigger:'left',elapsedMs:1500,step:null,rounds:1,probes:1}};
  const pair=[{side:'left',timing:left},{side:'right',timing:right}];
  const view=recheckTail(structuredClone(pair));
  assert.equal(view[1].timing.peerCheck.afterPeerMs,300);
  assert.match(compilerDurations(view[1].timing),/peer-check-tail=0\.3s/);
  for(const invalid of [{rounds:2},{verifiedAt:null},{step:'status'},{trigger:'other'},{startedAt:4300}]){
    const changed=structuredClone(pair);
    Object.assign(changed[1].timing.peerCheck,invalid);
    assert.equal(recheckTail(changed)[1].timing.peerCheck.afterPeerMs,undefined);
  }
  left.peerCheck={...right.peerCheck,trigger:'right'};
  assert.equal(recheckTail(pair)[1].timing.peerCheck.afterPeerMs,undefined);
});

// A critical serial handoff gets a separate budget even with a verified
// first Editor. Retrying an expired baseline cannot reset that budget.
for(const mode of ['recover','dip after recovery','lost baseline','incremental','serial'])
test('serial memory reserve after the first official verdict: '+mode,async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const {api,db,id,next,runtime,projects,run}=harness(t);
  let now=1000,free=694,reads=0;
  const issued=[];
  runtime.now=()=>now;
  runtime.compile=(mask,child,budget)=>api.services.compile(mask,child,{...budget,manual:()=>true,
    resources:{...enough,serial:mode==='serial',get free(){return (free+512)*MiB;}},
    pendingBytes:()=>512*MiB,
    readRefresh:async mask=>{
      if(mask===2&&++reads===2){
        if(mode==='dip after recovery')free=543;
        if(mode==='lost baseline')throw Error('Lost manual baseline.');
      }
      return [{...state,side:mask===1?'left':'right',domains:now,compilations:now+1}];
    },
    launch(_,args){
      const left=args.includes(projects.left);
      issued.push(left?'left':'right');
      if(left)now++;
      return fakeProcess(left?20:21,{...good,data:{...good.data,
        status:left&&mode!=='incremental'?'completed':'up_to_date'}});
    }});
  const ticket=run();
  const tick=async(ms,mib)=>{free=mib;now+=ms;t.mock.timers.tick(ms);await flush();};
  await flush();
  if(mode!=='incremental'){
    assert.deepEqual(issued,['left']);
    assert.equal(db.claim(next,token),false);
    assert.equal(db.compilers(id)[0].editorCheck,'verified');
    await tick(4000,1152);
    await tick(2000,693);
    await tick(4000,1300);
    assert.deepEqual(issued,['left']);
    await tick(2000,1024);
    if(mode==='dip after recovery'){
      assert.deepEqual(issued,['left']);
      await tick(6000,550);
      assert.deepEqual(issued,['left']);
      await tick(2000,543);
    }
  }
  await ticket;
  if(mode==='lost baseline'){
    assert.deepEqual(issued,['left']);
    assert.equal(db.read(id).state,'review');
    return;
  }
  assert.deepEqual(issued,['left','right']);
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  const {serialWait,dispatchMiB}=db.compilers(id)[1].timing.admission;
  if(mode==='incremental')assert.equal(serialWait,undefined);
  else{
    const dip=mode==='dip after recovery';
    assert.equal(serialWait.end,dip?'limit':'reserve');
    assert.equal(serialWait.ms,dip?20000:12000);
    assert.equal(serialWait.startMiB,694);
    assert.equal(dispatchMiB,dip?543:1024);
    assert.equal(reads,dip?3:2);
  }
});

// Reopening the Pipeline can precede completion by tens of seconds.
// Freeze the first official read to prove it cannot hold the launch lane.
for(const mode of ['reset','quiet','rotate','sufficient','recovered','no restart proof','pid gone','bad counter','unchanged retry'])
test('critical paired reload observes a bounded finalization stage before competing for memory: '+mode,async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const {api,db,id,next,runtime,projects,run}=harness(t);
  const log=editorLog(t,'EditorCli.log','old\n');
  const hold=Promise.withResolvers(),probe=Promise.withResolvers();
  const calls=[],reads=[0,0],probes=[];
  let now=1000,free=(mode==='sufficient'?1024:741)*MiB;
  const guard=['reset','quiet','rotate','recovered','bad counter'].includes(mode);
  const editors=[{...ready,side:'left',pid:process.pid},{...ready,side:'right',pid:5}];
  runtime.now=()=>now;
  runtime.pause=async ms=>{
    assert.equal(ms,1000);
    await hold.promise;
    now+=ms;
    if(now===10000){
      if(mode==='rotate')log.rotate();
      else if(mode!=='quiet')log.append('- Finished resetting the current domain, in 9.0 seconds\nDomain Reload Profiling: 12000ms\n');
    }
  };
  runtime.inspectEditors=async(mask,step)=>{
    if(step&&mask===1){
      probes.push(now);
      await probe.promise;
      if(mode==='pid gone')return [{side:'left',closed:true}];
    }
    return editors.filter((_,i)=>mask&(1<<i));
  };
  t.mock.method(process,'kill',(pid,signal)=>{
    assert.equal(signal,0);
    if(mode==='pid gone'&&pid===412345)throw Object.assign(Error('gone'),{code:'ESRCH'});
    return true;
  });
  if(mode==='pid gone')editors[0].pid=412345;
  runtime.compile=(mask,child,budget)=>api.services.compile(mask,child,{...budget,manual:()=>true,
    resources:{...enough,get free(){return free;}},retryPeer:mode==='unchanged retry'?'right':undefined,
    readRefresh:async mask=>{
      const n=++reads[mask-1];
      return [{...state,side:mask===1?'left':'right',domains:n,
        compilations:n+1+Number(mask===1&&mode==='bad counter'&&n>1)}];
    },
    launch(_,args){
      const left=args.includes(projects.left);
      calls.push([left?'left':'right',now]);
      if(left){
        if(mode!=='no restart proof')log.append('Begin MonoManager ReloadAssembly\nPipeline Server stopped\n');
        log.append('Start HTTP server: port:7801\nPipeline: Descriptor written to original project\n');
      }
      return fakeProcess(left?20:21,{...good,data:{...good.data,status:left?'completed':'up_to_date'}});
    }});
  const work=run();
  try{
    await flush();
    assert.equal(db.claim(next,token),false);
    if(guard){
      assert.deepEqual(calls,[['left',1000]]);
      assert.deepEqual(probes,[]);
      const row=db.compilers(id)[0];
      assert.equal(row.timing.step,'domain_finalizing');
      assert.equal(row.timing.reloadProgress.criticalAtRestart,true);
      assert.match(compilerDurations(row.timing),/critical-memory-at-restart/);
      if(mode==='recovered'){
        free=recoveredFree;
        now+=4000;t.mock.timers.tick(4000);await flush();
        assert.equal(calls.length,1);
        now+=2000;t.mock.timers.tick(2000);await flush();
        assert.deepEqual(calls[1],['right',7000]);
        assert.deepEqual(probes,[]);
      }
    }
    hold.resolve();
    await flush();
    const at=mode==='quiet'?21000:guard?10000:1000;
    assert.deepEqual(probes,[at]);
    const critical=!['sufficient','recovered','unchanged retry'].includes(mode);
    if(critical){
      assert.deepEqual(calls,[['left',1000]]);
      const activity=api.info(db,db.read(next)).blockingCompilation;
      assert.equal(activity.steps.find(s=>s.side==='right').waitingFor,'serial-reserve');
      assert.equal(activity.serialFloorMiB,1024);
      assert.equal(activity.serialLimitMs,20000);
      assert.equal(activity.recoveryFloorMiB,undefined);
      assert.match(api.info(db,db.read(next)).reason,/serial-floor=1024MiB limit=20s/);
      now+=18000;t.mock.timers.tick(18000);await flush();
      assert.equal(calls.length,1);
      now+=2000;t.mock.timers.tick(2000);await flush();
      const row=db.compilers(id)[1].timing;
      assert.equal(row.admission.serialWait.end,'limit');
      assert.equal(row.admission.serialWait.samples,10);
      assert.match(compilerDurations(row),/serial-reserve=20\.0s\/limit/);
    }
    assert.deepEqual(calls,[['left',1000],['right',mode==='recovered'?7000:at+(critical?20000:0)]]);
    assert.equal(db.claim(next,token),false);
    assert.equal(db.compilers(id)[0].timing.verifiedAt,undefined);
  }finally{hold.resolve();probe.resolve();await work;}
  const row=db.read(id);
  const review=['bad counter','pid gone'].includes(mode);
  assert.equal(row.state,review?'review':'succeeded',row.reason);
  assert.equal(db.claim(next,token),!review);
  assert.equal(reads[0],mode==='pid gone'?1:2);
  assert.equal(calls.length,2);
});

// A successful CLI can leave the first Editor updating assemblies. Hold
// both the reload and then its first status reply independently.
for(const mode of ['resume','recovery','dip','baseline lost','quiet','no signal','failed','retry peer','reload pressure'])
test('low-memory paired reload admission: '+mode,async t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const {api,db,id,next,runtime,projects,run}=harness(t);
  const log=editorLog(t,'EditorCli.log','previous\n');
  const reload=Promise.withResolvers(),status=Promise.withResolvers(),calls=[];
  const pressure=mode==='reload pressure';
  const reads=[0,0],held=pressure||['resume','recovery','dip','baseline lost','quiet'].includes(mode);
  let now=pressure?Date.now():1000,free=(pressure?5318:2342)*MiB,probes=0,firstPausedAt,launchedAt;
  if(pressure)recordReloadPair(db,now);
  const editors=[{...ready,side:'left',pid:process.pid},{...ready,side:'right',pid:5}];
  runtime.now=()=>now;
  runtime.pause=async ms=>{firstPausedAt??=now;await reload.promise;now+=ms;};
  runtime.inspectEditors=async(mask,observe)=>{
    if(observe&&mask===1){probes++;await status.promise;}
    return editors.filter((_,i)=>mask&(1<<i));
  };
  runtime.compile=(mask,child,budget)=>api.services.compile(mask,child,{...budget,manual:()=>true,
    resources:{...enough,get free(){return free;}},retryPeer:mode==='retry peer'?'right':undefined,
    readRefresh:async mask=>{
      const n=++reads[mask-1];
      if(mode==='baseline lost'&&mask===2&&n>1)throw Error('Lost baseline');
      return [{...state,side:mask===1?'left':'right',domains:n,compilations:n+1}];
    },
    launch(_,args){
      const left=args.includes(projects.left);
      calls.push(left?'left':'right');
      if(!left)launchedAt=now;
      if(left&&mode!=='no signal')log.append('[11/12  0s] CopyFiles Library/ScriptAssemblies/Example.dll\n'+
        '*** Tundra build success (140.51 seconds), 2 items updated, 12 evaluated\n');
      return fakeProcess(left?100:101,left&&mode==='failed'?bad:
        {...good,data:{...good.data,status:left?'completed':'up_to_date'}});
    }});
  const work=run();
  try{
    await flush();
    assert.deepEqual(calls,held?['left']:['left','right']);
    assert.equal(db.claim(next,token),false);
    if(held){
      assert.equal(probes,0);
      const activity=api.info(db,db.read(next)).blockingCompilation;
      assert.equal(activity.steps.find(s=>s.side==='right').waitingFor,'memory-or-reload');
      assert.equal(activity.recoveryFloorMiB,pressure?5962:5120);
      assert.equal(db.compilers(id)[1].pid,null);
    }
    if(mode==='recovery'||mode==='dip'){
      free=recoveredFree;
      now+=4000;t.mock.timers.tick(4000);await flush();
      assert.deepEqual(calls,['left']);
      now+=2000;t.mock.timers.tick(2000);
      if(mode==='dip')free=512*MiB;
      await flush();
      assert.deepEqual(calls,mode==='dip'?['left']:['left','right']);
      assert.equal(probes,0);
    }
    if(mode!=='quiet')log.append('Domain Reload Profiling: 25000ms\n');
    now+=mode==='quiet'?40000:12000;
    reload.resolve();await flush();
    assert.equal(probes,1);
    if(mode==='dip'){
      assert.deepEqual(calls,['left']);
      free=1024*MiB;
      now+=6000;t.mock.timers.tick(6000);await flush();
    }
    assert.deepEqual(calls,mode==='baseline lost'?['left']:['left','right']);
    assert.equal(db.claim(next,token),false);
    if(mode!=='baseline lost'){
      const admission=db.compilers(id)[1].timing.admission;
      if(held){
        assert.equal(reads[1],2);
        assert.equal(admission.reloadWait.startMiB,pressure?5318:2342);
        assert.equal(admission.reloadWait.ms,launchedAt-firstPausedAt-(mode==='dip'?6000:0));
        if(mode==='dip')assert.deepEqual(admission.serialWait,
          {startMiB:512,floorMiB:1024,limitMs:20000,samples:3,ms:6000,end:'reserve'});
        if(mode==='recovery')assert.equal(admission.reloadWait.ms,6000);
        assert.equal(admission.reloadWait.end,mode==='recovery'?'headroom':'probe');
        assert.match(compilerDurations({admission}),/reload-wait=/);
      }else assert.equal(admission.reloadWait,undefined);
    }
  }finally{now+=200000;reload.resolve();status.resolve();await work;}
  assert.equal(db.read(id).state,mode==='baseline lost'?'review':mode==='failed'?'failed':'succeeded',db.read(id).reason);
  assert.equal(db.claim(next,token),mode!=='baseline lost');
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

test('live pressure and reload reasons replace a frozen reading, without updating tickets or waking timers',async t=>{
  const {api,db,create}=fixture(t,true),id=create('compile','foreign'),next=create('script');
  assert.ok(db.register(id,token)&&db.claim(id,token)&&db.seal(id,token)&&db.start(id,token,null));
  db.register(next,token);
  let free=623;
  t.mock.method(process.getBuiltinModule('node:os'),'freemem',()=>free*MiB);
  const frozen='Low memory during domain reload. 3632 MiB available. Waiting for left to start probing or 5120 MiB across three 2-second samples.';
  const timing={step:'domain_finalizing',stepSince:Date.now(),cliExitedAt:Date.now()-21000,spentMs:{},
    admission:{recoveryFloorMiB:5120},reloadProgress:{serverAt:Date.now()-1000},lastUnmet:'private detail'};
  db.child(id,null,{phase:'succeeded',side:'left',timing});
  db.child(id,null,{phase:'waiting',side:'right',reason:frozen});
  const out=[];
  t.mock.method(console,'log',s=>out.push(JSON.parse(s)));
  const before=db.sql('SELECT total_changes() AS n').get().n;
  const active=api.info(db,db.read(id)),blocked=api.info(db,db.read(next));
  assert.equal(active.compilers[0].phase,'succeeded');
  for(const reason of [active.compilers[1].reason,active.reason,blocked.reason]){
    assert.match(reason,/left verifying domain_finalizing reload=server_start/);
    assert.match(reason,/right waiting memory-or-reload.*5120MiB.*physical-free=623MiB pressure=critical/);
    assert.doesNotMatch(reason,/private|3632/);
  }
  assert.match(blocked.reason,/Waiting for #1/);
  free=1700;
  await api.main(['list'],db);
  assert.match(out.at(-1)[0].reason,/physical-free=1700MiB pressure=low/);
  free=6200;
  assert.match(api.info(db,db.read(next)).reason,/physical-free=6200MiB pressure=normal/);
  assert.equal(db.sql('SELECT total_changes() AS n').get().n,before);
  assert.equal(db.compilers(id)[1].reason,frozen);
  assert.equal(db.claim(next,token),false);
  db.child(id,42,{phase:'compiling',side:'right',timing:{step:'recompile',stepSince:Date.now(),spentMs:{}}});
  assert.doesNotMatch(api.info(db,db.read(next)).reason,/memory-or-reload|recovery-floor/);
});

test('an anonymous compile waiter reads live scalars only, with no inferred process ownership',async t=>{
  const {api,db,create}=fixture(t,true),id=create('compile','foreign'),waiting=create('script');
  assert.ok(db.register(id,token)&&db.claim(id,token)&&db.seal(id,token)&&db.start(id,token,null));
  db.register(waiting,token);
  const timing={step:'recompile',stepSince:Date.now(),cliPid:12123,spentMs:{},
    admission:{recoveryFloorMiB:5395},physicalMemory:{private:'do not read'}};
  db.child(id,12123,{phase:'compiling',side:'left',timing});
  db.child(id,null,{phase:'waiting',side:'right',reason:'Paired reload pressure #1 (400 MiB low).'});
  db.sql("UPDATE compiler_times SET previous=? WHERE id=?").run(JSON.stringify({private:'history'}),id);
  const query=db.compilers.bind(db),reads=[],out=[];
  t.mock.method(db,'compilers',(target,...args)=>{
    assert.notEqual(target,id,'waiting on another owner must not load its full compiler history');
    return query(target,...args);
  });
  t.mock.method(console,'log',text=>out.push(JSON.parse(text)));
  t.mock.method(process.getBuiltinModule('node:os'),'freemem',()=>545*MiB);
  t.mock.method(process,'kill',(pid,signal)=>{
    reads.push([pid,signal]);
    if(pid===12123)throw Object.assign(Error('Exited'),{code:'ESRCH'});
    if(pid===73512)throw Object.assign(Error('Cannot inspect'),{code:'EPERM'});
    return true;
  });
  const view=()=>api.info(db,db.read(waiting));
  const current=view();
  assert.equal(current.blockingCompilation.recoveryFloorMiB,5395);
  assert.equal(current.blockingCompilation.steps[1].waitingFor,'memory-or-peer');
  assert.deepEqual(current.workerObservation,{seq:1,pressure:'critical',freeMiB:545,worker:'present',
    commands:[{side:'left',state:'missing'}]});
  assert.deepEqual(reads,[[12123,0],[process.pid,0]]);
  assert.equal(db.read(id).state,'running');
  assert.equal(db.read(waiting).state,'queued');
  db.child(id,73512,{phase:'confirming',side:'left',timing:{...timing,step:'recompile_status'}});
  assert.equal(view().workerObservation.commands[0].state,'unknown');
  // Historical IDs and a stale column from an earlier worker must not cause a probe.
  db.child(id,12123,{phase:'confirming',side:'left',timing:{...timing,step:'status'}});
  reads.length=0;
  const count=db.sql('SELECT total_changes() AS n').get().n;
  db.db.exec('PRAGMA query_only=ON');
  await api.main(['list'],db);
  const listing=out.at(-1);
  assert.deepEqual(reads,[[process.pid,0]]);
  assert.equal(listing[0].workerObservation.commands,undefined);
  assert.deepEqual(listing[0].compilation,JSON.parse(JSON.stringify(view().blockingCompilation)));
  assert.equal(listing[1].workerObservation,undefined);
  assert.doesNotMatch(JSON.stringify(listing),/pid|private|history|foreign|12123|73512/i);
  assert.equal(db.sql('SELECT total_changes() AS n').get().n,count);
});

test('queued owners can see a current reload stage and elapsed time without reading compiler history',async t=>{
  const {api,db,create}=fixture(t,true),id=create('compile','different-owner'),waiting=create('script');
  assert.ok(db.register(id,token)&&db.claim(id,token)&&db.seal(id,token)&&db.start(id,token,null));
  db.register(waiting,token);
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const out=[];
  t.mock.method(console,'log',text=>out.push(JSON.parse(text)));
  t.mock.method(process.getBuiltinModule('node:os'),'freemem',()=>930*MiB);
  const timing={step:'status',stepSince:now-2000,cliExitedAt:now-121000,spentMs:{},probes:3,
    lastUnmet:'private cause',reloadSamples:{stoppedAt:now-80000},reloadProgress:{stage:'types',private:'hidden'}};
  const send=()=>db.child(id,null,{phase:'succeeded',side:'left',timing});
  for(const [signal,expected] of [['stoppedAt','types'],['serverAt','server_start'],['domainAt','domain'],
      ['refreshAt','refresh'],['unloadAt','unloading'],['unloadedAt','unloaded']]){
    timing.reloadSamples[signal]=now;
    send();
    const count=()=>db.sql('SELECT total_changes() AS n').get().n,before=count();
    const blocked=api.info(db,db.read(waiting)).blockingCompilation;
    assert.deepEqual(blocked.steps,[{side:'left',phase:'verifying',step:'status',reloadStage:expected,
      probes:3,postCliElapsedMs:now-timing.cliExitedAt}]);
    assert.deepEqual(blocked,api.info(db,db.read(id)).compilation);
    assert.equal(await api.main(['list'],db),0);
    assert.deepEqual(out.pop()[0].compilation,JSON.parse(JSON.stringify(blocked)));
    assert.equal(count(),before);
    now+=2000;
  }
  timing.reloadProgress.stage='hidden';
  delete timing.reloadSamples;
  send();
  const view=()=>api.info(db,db.read(waiting)).blockingCompilation;
  assert.equal(view().steps[0].reloadStage,undefined);
  assert.doesNotMatch(JSON.stringify(view()),/hidden|private|different-owner|pid/i);
  timing.peerCheck={step:'status',stepSince:now,spentMs:{}};
  timing.verifiedAt=now;
  timing.step=null;
  send();
  assert.deepEqual(view().steps,[{side:'left',phase:'rechecking',step:'status'}]);
});

test('wait --until-progress ignores more status attempts but returns on a real reload boundary',async t=>{
  const {api,db,create}=fixture(t,true),id=create('compile','different-owner'),waiting=create('script');
  assert.ok(db.register(id,token)&&db.claim(id,token)&&db.seal(id,token)&&db.start(id,token,null));
  db.register(waiting,token);
  const output=[],lines=[];
  const timing={step:'status',stepSince:Date.now(),cliExitedAt:Date.now()-95000,spentMs:{},probes:2,
    reloadSamples:{stoppedAt:Date.now()},reloadProgress:{stage:'types'}};
  const send=()=>db.child(id,null,{side:'left',phase:'succeeded',timing});
  send();
  let rounds=0;
  const read=db.compilerSteps.bind(db);
  t.mock.method(db,'compilerSteps',ticket=>{
    if(ticket===id){
      rounds++;
      if(rounds===2){timing.probes++;timing.step='retry_editor_check';send();}
      if(rounds===3){timing.reloadSamples.serverAt=Date.now();send();}
    }
    return read(ticket);
  });
  t.mock.method(console,'log',text=>output.push(JSON.parse(text)));
  t.mock.method(console,'error',(...args)=>lines.push(args.join(' ')));
  assert.equal(await api.main(['wait',waiting,'4','--until-progress'],db),3);
  assert.equal(rounds,3);
  assert.equal(output[0].waitReason,'compilation-progress');
  assert.equal(output[0].previousCompilation.steps[0].reloadStage,'types');
  assert.equal(output[0].blockingCompilation.steps[0].reloadStage,'server_start');
  assert.match(lines.join(' '),/reload=types.*after-cli=.*status-requests=2/);
  assert.equal(db.read(id).state,'running');
  assert.equal(db.read(waiting).state,'queued');
});

test('compiler activity shows only live steps and current physical memory to a queued owner',async t=>{
  const {api,db,create}=fixture(t,true),id=create('compile','different-owner'),waiting=create('script');
  assert.ok(db.register(id,token)&&db.claim(id,token)&&db.seal(id,token)&&db.start(id,token,null));
  db.register(waiting,token);
  let free=548;
  t.mock.method(process.getBuiltinModule('node:os'),'freemem',()=>free*MiB);
  const output=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  const timing={step:'domain_finalizing',stepSince:Date.now(),spentMs:{},cliStatus:'completed',
    admission:{availableMiB:3239,reason:'private hint'},lastUnmet:'private path'};
  const view=async()=>{
    const before=db.sql('SELECT total_changes() AS n').get().n;
    assert.equal(await api.main(['status',waiting],db),0);
    const detail=output.pop();
    assert.equal(db.sql('SELECT total_changes() AS n').get().n,before);
    assert.doesNotMatch(JSON.stringify(detail.blockingCompilation??{}),/private|different-owner|pid|admission|3239/);
    return detail.blockingCompilation;
  };
  db.child(id,null,{phase:'confirming',side:'left',timing});
  db.child(id,null,{phase:'succeeded',side:'right',timing:{...timing,step:null,verifiedAt:Date.now()}});
  const expected={seq:1,steps:[{side:'left',phase:'confirming',step:'domain_finalizing'}],freePhysicalMiB:548};
  assert.deepEqual(await view(),expected);
  assert.deepEqual(api.info(db,db.read(id)).compilation,expected);
  assert.equal(await api.main(['wait',waiting,'0'],db),3);
  assert.deepEqual(output.pop().blockingCompilation,expected);
  free=6500;
  db.child(id,null,{phase:'succeeded',side:'left',timing:{...timing,step:'status'}});
  assert.deepEqual(await view(),{seq:1,steps:[{side:'left',phase:'verifying',step:'status'}],freePhysicalMiB:6500});
  const extra=()=>db.admitOffline(1,3,768,16*1024*MiB);
  assert.equal(extra().grant,0);
  db.child(id,null,{phase:'succeeded',side:'left',timing:{...timing,step:null,verifiedAt:Date.now(),
    peerCheck:{step:'status',stepSince:Date.now(),spentMs:{}}}});
  assert.deepEqual((await view()).steps,[{side:'left',phase:'rechecking',step:'status'}]);
  assert.equal(extra().grant,3);
  db.child(id,null,{phase:'succeeded',side:'left',timing:{...timing,step:null,verifiedAt:Date.now()}});
  assert.equal(await view(),undefined);
  assert.equal(db.claim(waiting,token),false);
});

for(const status of ['completed','up_to_date'])test('offline expansion respects only a pending new domain: '+status,async t=>{
  const {api,db,create,runtime}=fixture(t),id=create('compile'),next=create('script','other');
  const entered=Promise.withResolvers(),resume=Promise.withResolvers();
  const reply={...good,data:{...good.data,status}};
  let baseline=true;
  runtime.execute=(spec,id,token,child,budget)=>api.services.compile(spec.mask,child,{...budget,
    manual:()=>true,launch:()=>fakeProcess(105,reply),
    readRefresh:async()=>[baseline?state:{...state,domains:2,compilations:3}]});
  runtime.inspectEditors=async(mask,observe)=>{
    if(observe){baseline=false;entered.resolve();await resume.promise;}
    return [ready];
  };
  const work=api.work(db,id,token,{kind:'compile',mask:1},runtime);
  await entered.promise;
  const expanding=()=>db.admitOffline(1,3,768,16*1024*MiB);
  try{
    const row=db.compilers(id)[0];
    assert.equal(row.phase,'succeeded');
    assert.equal(row.editorCheck,'pending');
    const extra=expanding();
    assert.equal(extra.grant,status==='completed'?0:3);
    assert.equal(extra.editorBusy,status==='completed');
    assert.equal(db.admitOffline(0,4,768,512*MiB).grant,1);
    assert.equal(db.read(next).state,'queued');
  }finally{resume.resolve();await work;}
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.equal(expanding().grant,3);
});

test('plan-offline is read-only even with headroom and accounts for pending starts exactly once',async t=>{
  const {db,api}=fixture(t,true),out=[];
  t.mock.method(console,'log',s=>out.push(JSON.parse(s)));
  t.mock.method(process.getBuiltinModule('node:os'),'freemem',()=>5920*MiB);
  t.mock.method(process,'availableMemory',()=>7000*MiB);
  t.mock.timers.enable({apis:['Date'],now:10000});
  const plan=async()=>{
    assert.equal(await api.main(['plan-offline','1','2','800'],db),0);
    return out.pop();
  };
  db.db.exec('PRAGMA query_only=ON');
  const preview=await plan();
  assert.deepEqual(preview,{preview:true,wouldGrant:1,active:1,remaining:2,reason:'available',editorBusy:false,
    freeMiB:5920,workerMiB:800,reserveMiB:5120,requiredFreeMiB:5920,shortfallMiB:0,pendingMiB:0});
  assert.equal(db.pendingBytes(),0);
  assert.equal(db.offlineBudget(1,2,800,5920*MiB-1).shortfallMiB,1);
  assert.equal(db.offlineBudget(0,4,800,32*MiB).reason,'first-worker');
  db.db.exec('PRAGMA query_only=OFF');
  assert.equal(db.admitOffline(1,2,800).grant,1);
  db.db.exec('PRAGMA query_only=ON');
  const second=await plan();
  assert.equal(second.wouldGrant,0);
  assert.equal(second.pendingMiB,800);
  assert.equal(second.shortfallMiB,800);
  assert.equal(db.pendingBytes(),800*MiB);
  t.mock.timers.tick(6000);
  assert.deepEqual(await plan(),preview);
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
  assert.equal(during.reason,'editor-busy');
  assert.equal(during.shortfallMiB,0);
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

test('a read-only hold snapshot shows the real blocked request and never ages out an owner or obstructs its peer',async t=>{
  const {api,db}=fixture(t,true);
  let now=10000;
  t.mock.method(Date,'now',()=>now);
  const make=(kind,mask,who=api.owner)=>db.create({kind,mask,who,token,version:null});
  const edit=make('edit',1);
  db.register(edit,token);db.claim(edit,token);
  now+=46000;
  db.start(edit,token,null);
  const queued=make('migration',1,'next'),peer=make('compile',2,'independent');
  db.register(queued,token);db.register(peer,token);
  assert.equal(db.claim(queued,token),false);
  const scope=mask=>['','left','right','both'][mask];
  const original=db.list();
  now+=299999;
  assert.equal(heldView(db,edit).warning,undefined);
  now++;
  db.db.exec('PRAGMA query_only=ON');
  const [view]=holdSnapshot(db,scope);
  assert.equal(view.heldMs,300000);
  assert.equal(view.warning,'long-hold');
  assert.equal(view.since,56000);
  assert.equal(view.reviewInMs,1500000);
  assert.equal(view.deadlineSource,'recorded');
  assert.equal(view.report,null);
  assert.deepEqual(view.blocking,[{seq:2,kind:'migration',editors:'left',queuedAt:56000}]);
  assert.match(holdMessage(view),/#1 edit held=5m granted owner progress unknown/);
  const blocked=api.info(db,db.read(queued)).blockingHold;
  assert.deepEqual(blocked,api.info(db,db.read(edit)).hold);
  assert.equal(api.info(db,db.read(edit)).expiresAt,undefined);
  assert.equal(api.info(db,db.read(peer)).blockingHold,undefined);
  now+=1500000;
  assert.equal(holdSnapshot(db,scope)[0].warning,'review-due');
  assert.deepEqual(db.list(),original);
  db.db.exec('PRAGMA query_only=OFF');
  assert.equal(db.claim(peer,token),true);
  assert.equal(db.claim(queued,token),false);
  const refused=await api.beginWrite(db,1,assert.fail);
  assert.equal(refused.blockingHold.seq,1);
  assert.equal(refused.state,'blocked');
});

function progressFixture(t,{keys,total,paired=false,boundaries=false}={}){
  const {api,db,create,projects}=fixture(t,paired);
  const id=create('script');
  assert.ok(db.register(id,token)&&db.claim(id,token)&&db.seal(id,token)&&db.start(id,token,'revision'));
  assert.equal(api.info(db,db.read(id)).testProgress,undefined);
  const plan=boundaries?undefined:{entry:'Tools/PrivateSuite.mjs',cases:{privateA:[]},keys};
  const release=paired?{side:'right',keep:{mask:1,version:'left',loaded:'left',assemblies:'assembly'}}:null;
  db.armTest(id,token,release,{casePlan:plan,privateValue:'not public'});
  const report=(key,passed=true,n=total)=>api.reportCase(key,passed,{total:n},db,id,token);
  const boundary=(progress,proof=token)=>api.testBoundary(progress,db,id,proof);
  const view=()=>api.info(db,db.read(id)).testProgress;
  const changes=()=>db.sql('SELECT total_changes() AS n').get().n;
  return {api,db,id,report,boundary,view,changes,projects};
}

test('census runner heartbeat starts through the registered paired queueEntry and does not keep Node alive',async t=>{
  const actions={census:{file:'Capture.mjs',test:true,play:'left',verify:true,allowHost:()=>true}};
  const {api,db,root,create}=fixture(t,true,{actions,directory:process.cwd()});
  const file=path.join(root,'Tools/Capture.mjs'),real=fs.realpathSync;
  t.mock.method(fs,'realpathSync',(name,...args)=>name===file?file:real(name,...args));
  const id=create('census');
  assert.ok(db.register(id,token)&&db.claim(id,token)&&db.seal(id,token)&&db.start(id,token,'revision'));
  db.armTest(id,token,null,{privateValue:'private'});
  db.child(id,process.pid);
  // Use the fixture's in-memory database for the script's separate entry
  // connection. Neither an Editor nor an on-disk queue participates.
  const sqlite=process.getBuiltinModule('node:sqlite');
  t.mock.method(sqlite,'DatabaseSync',function(){return db.db;});
  const previous={UNITY_QUEUE_TICKET:process.env.UNITY_QUEUE_TICKET,UNITY_QUEUE_PROOF:process.env.UNITY_QUEUE_PROOF};
  let timer;
  const interval=globalThis.setInterval;
  t.mock.method(globalThis,'setInterval',(...args)=>timer=interval(...args));
  try{
    process.env.UNITY_QUEUE_TICKET=id;
    process.env.UNITY_QUEUE_PROOF=token;
    await api.queueEntry('census',['--private-setting']);
    assert.equal(timer.hasRef(),false);
    const progress=api.info(db,db.read(id)).testProgress;
    assert.equal(progress.stage,'script-running');
    assert.ok(progress.runner.heartbeatAt>0);
    assert.doesNotMatch(JSON.stringify(progress),/private|Capture|\.mjs|pid|owner/i);
  }finally{
    clearInterval(timer);
    for(const [key,value] of Object.entries(previous)){
      if(value===undefined)delete process.env[key];
      else process.env[key]=value;
    }
  }
});

test('census runner heartbeat distinguishes a responsive loop from case progress and actual native boundaries',async t=>{
  const {api,db,id,view,changes}=progressFixture(t,{boundaries:true});
  db.child(id,process.pid);
  let at=Date.now(),tick,unrefs=0;
  const first=at;
  t.mock.method(Date,'now',()=>at);
  const clock=t.mock.method(globalThis,'setInterval',(callback,ms)=>{
    tick=callback;
    assert.equal(ms,30000);
    return {unref(){unrefs++;}};
  });
  const original=db.read(id);
  assert.equal(startRunnerHeartbeat(db,id,token),true);
  assert.equal(startRunnerHeartbeat(db,id,token),false);
  assert.equal(unrefs,1);
  assert.equal(clock.mock.calls.length,1);
  assert.equal(db.sql('PRAGMA busy_timeout').get().timeout,0);
  const unknown={completed:null,total:null,lastProgressAt:null};
  const runner={enteredAt:first,heartbeatAt:first,nativeStartedAt:null,nativeReturns:0,lastNativeReturnAt:null};
  assert.deepEqual(view(),{stage:'script-running',...unknown,runner});
  at+=1000;
  db.native(id,token,true);
  runner.nativeStartedAt=at;
  assert.deepEqual(view(),{stage:'native-active',...unknown,runner,nativePending:true});
  assert.throws(()=>db.native(id,token,true),/unresolved/);
  at+=2000;
  db.native(id,token,false);
  Object.assign(runner,{nativeStartedAt:null,nativeReturns:1,lastNativeReturnAt:at});
  const before=changes();
  for(let n=1;n<=13;n++){at=first+n*30000;tick();}
  at=first+405000;
  assert.equal(changes()-before,13);
  assert.equal(db.sql('SELECT count(*) AS n FROM test_runners').get().n,1);
  assert.deepEqual(db.read(id),original);
  runner.heartbeatAt=first+390000;
  const expected={stage:'script-running',...unknown,runner};
  assert.deepEqual(view(),expected);
  assert.equal(api.info(db,db.read(id)).testStage,'armed');
  const line=testProgressMessage(1,expected);
  assert.match(line,/script-running case progress unknown heartbeat=.* native-returns=1 last-native-return=/);
  assert.doesNotMatch(line,/last-progress=|passed/);

  const waiter=db.create({kind:'compile',mask:1,token,version:null});
  db.register(waiter,token);
  db.sql('UPDATE jobs SET owner=? WHERE id=?').run('other-owner',id);
  const output=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  const reads=changes();
  db.db.exec('PRAGMA query_only=ON');
  for(const args of [['status',waiter],['status',id],['holds'],['list'],['wait',waiter,'0']]){
    assert.equal(await api.main(args,db),args[0]==='wait'?3:0);
    const data=output.pop(),subject=Array.isArray(data)?data[0]:data;
    assert.deepEqual(subject.blockingTest??subject.testProgress,expected);
  }
  assert.equal(changes(),reads);
});

test('census runner heartbeat cannot be attached by helpers, unarmed scripts, other owners or case suites',t=>{
  const {db,id,view}=progressFixture(t,{boundaries:true});
  assert.equal(db.runnerPulse(id,token,false),false);
  db.child(id,process.pid+1);
  assert.equal(db.runnerPulse(id,token,false),false);
  db.child(id,process.pid);
  assert.equal(db.runnerPulse(id,'wrong',false),false);
  const unarmed=db.create({kind:'compile',mask:1,token,version:null});
  db.register(unarmed,token);
  db.sql("UPDATE jobs SET state='running',child=? WHERE id=?").run(process.pid,unarmed);
  assert.equal(db.runnerPulse(unarmed,token,false),false);
  db.sql('UPDATE jobs SET owner=? WHERE id=?').run('other-owner',id);
  assert.equal(db.runnerPulse(id,token,false),false);
  assert.equal(view().stage,'armed');
  assert.equal(db.sql('SELECT count(*) AS n FROM test_runners').get().n,0);
  const suite=progressFixture(t,{keys:['privateA']});
  suite.db.child(suite.id,process.pid);
  assert.equal(startRunnerHeartbeat(suite.db,suite.id,token),false);
  assert.deepEqual(suite.view(),{stage:'armed',completed:0,total:1,lastProgressAt:null});
});

for(const end of ['exit','child replaced','owner changed','case boundary','review'])
test('census runner heartbeat skips busy writes and retires on '+end,t=>{
  const {db,id,view,boundary}=progressFixture(t,{boundaries:true});
  db.child(id,process.pid);
  const timers=[],stopped=[];
  t.mock.method(globalThis,'setInterval',fn=>{timers.push(fn);return {unref(){}};});
  t.mock.method(globalThis,'clearInterval',timer=>stopped.push(timer));
  const saved=db.runnerPulse.bind(db);
  let busy=true;
  t.mock.method(db,'runnerPulse',(...args)=>{
    if(busy)throw Object.assign(Error('locked'),{errcode:5});
    return saved(...args);
  });
  assert.equal(startRunnerHeartbeat(db,id,token),true);
  assert.equal(view().stage,'armed');
  busy=false;
  const [tick]=timers;
  tick();
  const expected=view();
  assert.equal(expected.stage,'script-running');
  busy=true;
  tick();
  assert.deepEqual(view(),expected);
  assert.equal(stopped.length,0);
  busy=false;
  if(end==='exit')db.recordTest(id,0);
  if(end==='child replaced')db.child(id,process.pid+1);
  if(end==='owner changed')db.sql("UPDATE jobs SET owner='new' WHERE id=?").run(id);
  if(end==='case boundary')boundary({total:4,completed:1});
  if(end==='review')db.sql("UPDATE jobs SET state='review' WHERE id=?").run(id);
  const close=t.mock.method(db,'close',()=>{});
  tick();
  assert.equal(stopped.length,1);
  assert.equal(close.mock.calls.length,1);
  close.mock.restore();
  if(end==='exit')assert.deepEqual(view(),{stage:'script-exited',completed:null,total:null,lastProgressAt:null});
  if(end==='child replaced')assert.equal(view().stage,'armed');
  if(end==='case boundary')assert.equal(view().stage,'reporting-cases');
  if(end==='review')assert.equal(view(),undefined);
});

test('census runner heartbeat is optional on an older read-only queue',t=>{
  const {db,id,view}=progressFixture(t,{boundaries:true});
  db.child(id,process.pid);
  db.hasTestRunners=false;
  db.db.exec('DROP TABLE test_runners; PRAGMA query_only=ON');
  assert.deepEqual(view(),{stage:'armed',completed:null,total:null,lastProgressAt:null});
});

test('anonymous test progress reaches a real waiter and holds snapshot without disclosing case data or writing',async t=>{
  const {api,db,id,report,changes}=progressFixture(t,{keys:['privateA','privateB','privateC']});
  const first=Date.now();
  t.mock.method(Date,'now',()=>first);
  report('privateA',false);
  assert.throws(()=>report('privateA'),/Duplicate/);
  report('privateB');
  const original=api.info(db,db.read(id));
  assert.deepEqual(original.caseResults,[{key:'privateA',passed:false},{key:'privateB',passed:true}]);
  db.sql('UPDATE jobs SET owner=? WHERE id=?').run('other-owner',id);
  const waiting=db.create({kind:'migration',mask:1,token,version:null});
  db.register(waiting,token);
  const output=[],warnings=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  t.mock.method(console,'error',(...s)=>warnings.push(s.join(' ')));
  const expected={stage:'reporting-cases',completed:2,total:3,lastProgressAt:first};
  const count=changes();
  db.db.exec('PRAGMA query_only=ON');
  t.mock.method(db,'testEntry',()=>assert.fail('Do not load a private entry into the waiter.'));
  assert.equal(await api.main(['holds'],db),0);
  const [running]=output.pop();
  assert.deepEqual(running.testProgress,expected);
  assert.deepEqual(running.blocking.map(w=>w.seq),[db.read(waiting).seq]);
  assert.doesNotMatch(JSON.stringify(running),/private|not public|other-owner|passed|\.mjs|owner|\.cs/i);
  assert.equal(running.id,undefined);
  for(const subject of [id,waiting]){
    assert.equal(await api.main(['status',subject],db),0);
    const detail=output.pop();
    assert.deepEqual(detail[subject===id?'testProgress':'blockingTest'],expected);
    assert.equal(detail.caseResults,undefined);
    assert.doesNotMatch(JSON.stringify(detail),/private|not public|\.mjs|\.cs/i);
  }
  assert.equal(await api.main(['wait',waiting,'0'],db),3);
  assert.deepEqual(output.pop().blockingTest,expected);
  assert.equal(changes(),count);
  assert.doesNotMatch(warnings.join(' '),/private|not public/i);
});

for(const mode of ['sparse','manifest','hint','mismatch','overrun'])
test('test progress counts only settled cases and never guesses the selection: '+mode,t=>{
  const keys=['manifest','mismatch'].includes(mode)?['privateA','privateB']:undefined;
  const {api,db,id,view,report,boundary,changes}=progressFixture(t,{keys});
  assert.deepEqual(view(),{stage:'armed',completed:0,total:keys?2:null,lastProgressAt:null});
  const time=Date.now();
  let now=time;
  t.mock.method(Date,'now',()=>now);
  if(mode==='overrun')boundary({total:1});
  report('privateA',false,mode==='hint'?2:undefined);
  const count=changes();
  now+=60000;
  api.testBoundary();
  if(mode==='hint'||mode==='manifest')boundary({total:2});
  assert.equal(changes(),count);
  assert.equal(view().lastProgressAt,time);
  report(mode==='mismatch'?'privateC':'privateB');
  const total=['hint','manifest'].includes(mode)?2:null;
  assert.deepEqual(view(),{stage:total?'cases-reported':'reporting-cases',completed:2,total,lastProgressAt:now});
  const prior=view();
  db.native(id,token,true);
  assert.deepEqual(view(),{...prior,nativePending:true});
  db.native(id,token,false);
  assert.deepEqual(view(),prior);
  assert.throws(()=>boundary({total:3,completed:2}),/fixed positive|Only reportCase/);
  assert.equal(db.testEntry(id).privateValue,'not public');
  db.recordTest(id,1);
  assert.equal(view().stage,'script-exited');
  assert.throws(()=>boundary({total:2}),/running test/);
  db.complete(id,'failed',{code:1});
  assert.equal(view(),undefined);
  assert.deepEqual(holdSnapshot(db,String),[]);
});

test('wait --until-progress returns anonymous case changes without touching either ticket',async t=>{
  const {api,db,id,report,boundary}=progressFixture(t);
  const waiting=db.create({kind:'compile',mask:1,token,version:null});
  db.register(waiting,token);
  report('hidden-first');
  const out=[],errors=[];
  let advance;
  t.mock.method(console,'log',text=>out.push(JSON.parse(text)));
  t.mock.method(console,'error',(...args)=>{
    const line=args.join(' ');
    errors.push(line);
    if(!advance||!line.includes('cases='))return;
    const step=advance;
    advance=null;
    step();
  });
  const wait=async(step,subject=waiting)=>{
    const before=db.read(waiting);
    advance=step;
    assert.equal(await api.main(['wait',subject,'4','--until-progress','--until-request'],db),3);
    const ticket=out.pop();
    assert.equal(ticket.waitReason,'test-progress');
    assert.equal(db.read(id).state,'running');
    assert.deepEqual(db.read(waiting),before);
    if(subject===waiting)assert.doesNotMatch(JSON.stringify(ticket),/hidden|PrivateSuite|not public|\.mjs/);
    return ticket;
  };
  // A late declaration alone matters, even before the next case settles.
  const total=await wait(()=>boundary({total:4}));
  assert.deepEqual(total.previousTestProgress,{seq:1,stage:'reporting-cases',completed:1,total:null});
  assert.equal(total.blockingTest.total,4);
  const next=await wait(()=>report('hidden-second',false));
  assert.equal(next.previousTestProgress.completed,1);
  assert.equal(next.blockingTest.completed,2);
  assert.equal(next.blockingTest.stage,'reporting-cases');
  const exit=await wait(()=>db.recordTest(id,1),id);
  assert.equal(exit.testProgress.stage,'script-exited');
  assert.equal(exit.previousTestProgress.completed,2);
  assert.equal(exit.testProgress.completed,2);
  assert.equal(await api.main(['wait',waiting,'0','--until-progress'],db),3);
  assert.equal(out.pop().waitReason,undefined);
  await assert.rejects(api.main(['wait',waiting,'0','--until-progress','--until-progress'],db),/Use wait/);
  db.complete(id,'failed',{code:1});
  assert.equal(await api.main(['wait',id,'0','--until-progress'],db),1);
  assert.equal(out.pop().state,'failed');
  assert.doesNotMatch(errors.join(' '),/hidden|PrivateSuite|not public/);
});

test('wait --until-progress ignores timestamp-only updates and ends on loss of a direct blocker',async t=>{
  const {api,db,id,report}=progressFixture(t);
  const waiting=db.create({kind:'compile',mask:1,token,version:null});
  db.register(waiting,token);
  report('hidden');
  let ticks=0;
  const output=[];
  t.mock.method(console,'log',text=>output.push(JSON.parse(text)));
  t.mock.method(console,'error',(...args)=>{
    if(!args.join(' ').includes('cases='))return;
    if(++ticks===1)db.sql('UPDATE test_cases SET observed=observed+1 WHERE id=?').run(id);
    else db.complete(id,'failed',{code:1});
  });
  assert.equal(await api.main(['wait',waiting,'4','--until-progress'],db),3);
  assert.equal(ticks,2);
  assert.equal(output[0].waitReason,'test-progress');
  assert.equal(output[0].previousTestProgress.seq,1);
  assert.equal(output[0].blockingTest,undefined);
  assert.equal(db.read(waiting).state,'queued');
});

test('waiting shows new settled test progress in place, not private labels or a fabricated total',async t=>{
  const {api,db,id,report}=progressFixture(t);
  const waiting=db.create({kind:'compile',mask:1,token,version:null});
  db.register(waiting,token);
  for(let i=0;i<52;i++)report('hidden-'+i);
  const progress=[],out=[];
  t.mock.method(console,'log',text=>out.push(JSON.parse(text)));
  t.mock.method(console,'error',(...values)=>{
    const line=values.join(' ');
    if(!line.includes('cases='))return;
    progress.push(line);
    if(progress.length===1)report('hidden-last',false);
    else db.cancel(waiting);
  });
  assert.equal(await api.main(['wait',waiting,'4'],db),130);
  assert.equal(progress.length,2);
  assert.match(progress[0],/reporting-cases cases=52\/\? last-progress=/);
  assert.match(progress[1],/reporting-cases cases=53\/\? last-progress=/);
  assert.doesNotMatch(progress.join(' '),/hidden|\.mjs|passed|PrivateSuite/);
  assert.equal(out.pop().state,'cancelled');
  assert.equal(db.read(id).state,'running');
});

test('test progress ignores conflicting hints without losing verdicts or changing case coverage',t=>{
  const {api,db,id,report,view}=progressFixture(t);
  report('one',false,'not a number');
  assert.equal(view().total,null);
  report('two',false,3);
  report('three',true,7);
  assert.equal(view().total,3);
  assert.equal(view().completed,3);
  assert.equal(api.info(db,db.read(id)).caseResults.length,3);
  assert.equal(db.testEntry(id).casePlan.keys,undefined);
});

test('explicit test boundary counters cannot renew, override evidence or fabricate case verdicts',t=>{
  const {db,id,boundary,view,changes}=progressFixture(t,{boundaries:true});
  const job=db.read(id);
  assert.deepEqual(view(),{stage:'armed',completed:null,total:null,lastProgressAt:null});
  assert.throws(()=>boundary({total:4},'wrong'),/running test/);
  for(const args of [{total:0},{total:'3'},{total:5,completed:-1},{total:2,completed:3},{total:3,completed:1.2}])
    assert.throws(()=>boundary(args),/total/);
  db.native(id,token,true);
  assert.throws(()=>boundary({total:4}),/running test/);
  db.native(id,token,false);
  boundary({total:4});
  assert.deepEqual(view(),{stage:'armed',completed:0,total:4,lastProgressAt:null});
  const first=Date.now();
  let now=first;
  t.mock.method(Date,'now',()=>now);
  boundary({total:4,completed:2});
  now+=60000;
  const count=changes();
  boundary({total:4,completed:2});
  assert.equal(changes(),count);
  assert.throws(()=>boundary({total:4,completed:1}),/nondecreasing/);
  assert.throws(()=>boundary({total:5,completed:3}),/fixed positive/);
  assert.deepEqual(view(),{stage:'reporting-cases',completed:2,total:4,lastProgressAt:first});
  boundary({total:4,completed:4});
  assert.equal(view().lastProgressAt,now);
  assert.equal(db.sql('SELECT count(*) AS n FROM test_cases').get().n,0);
  assert.deepEqual(db.read(id),job);
});

test('test progress follows actual blocking across release and independent activity',t=>{
  const {api,db,id,report}=progressFixture(t,{paired:true,keys:['privateA','privateB']});
  report('privateA');
  const next=mask=>db.create({kind:'compile',mask,token,version:null,who:'waiter'});
  const left=next(1),right=next(2);
  const progress=subject=>api.info(db,db.read(subject)).blockingTest;
  assert.equal(progress(right).completed,1);
  db.child(id,process.pid);
  db.publish(id,token,'loaded');
  db.reserveRelease(id,token,'right');
  db.releaseSide(id,token,[]);
  assert.equal(progress(right),undefined);
  assert.equal(progress(left).completed,1);
  assert.deepEqual(holdSnapshot(db,String)[0].blocking.map(w=>w.seq),[db.read(left).seq]);
  assert.ok(db.register(right,token)&&db.claim(right,token));
  report('privateB');
  assert.equal(progress(left).completed,2);
  assert.equal(progress(right),undefined);
});

test('old read-only queues can still show held edits without case tables',t=>{
  const {db}=progressFixture(t);
  db.db.exec('DROP TABLE test_cases; PRAGMA query_only=ON');
  assert.deepEqual(holdSnapshot(db,String),[]);
});

test('only an active holder reports a bounded phase and counts, without disclosing text or renewing the deadline',t=>{
  const {api,db,create}=fixture(t);
  let now=1000;
  t.mock.method(Date,'now',()=>now);
  const id=create('write');
  const original=db.read(id);
  const report=(...args)=>reportProgress(db,api.owner,id,args);
  assert.throws(()=>reportProgress(db,'other',id,['editing']),/own current/);
  for(const input of [[],['test text'],['editing','2'],['editing','2','1'],['editing','-2','3'],
    ['editing','1','0'],['editing','0','12345678'],['editing','1','2','text']])
    assert.throws(()=>report(...input),/Use progress/);
  report('preparing');
  assert.equal(heldView(db,id).warning,'prepare-outside-hold');
  now+=90000;
  report('editing','3','7');
  now+=60000;
  const view=heldView(db,id);
  assert.deepEqual(view.report,{stage:'editing',done:3,total:7,reportedAt:91000,ageMs:60000});
  assert.match(holdMessage(view),/editing 3\/7/);
  assert.deepEqual(db.read(id),original);
  now=1801000;
  report('reviewing');
  assert.equal(heldView(db,id).reviewAt,now);
  db.reap();
  assert.equal(db.read(id).state,'review');
  assert.equal(heldView(db,id),undefined);
  assert.throws(()=>report('editing'),/own current/);
});

test('migration checkpoints charge only writable time and a failed final keeps the remaining budget',t=>{
  const {db,api,create}=fixture(t);
  let now=1000;
  t.mock.method(Date,'now',()=>now);
  const id=create('migration');
  const report=()=>reportProgress(db,api.owner,id,['editing']);
  db.register(id,token);db.claim(id,token);
  db.offer(id,token,now+60000);
  assert.equal(heldView(db,id),undefined);
  assert.throws(report,/own current/);
  db.take(id);db.start(id,token,null);
  for(const stage of ['checkpoint','final']){
    report();
    db.requestMigration(id,stage);
    assert.throws(report,/own current/);
    now+=400000;
    db.resumeMigration(id,token,{code:1,reason:'private checkpoint text',output:'private output'});
    const view=heldView(db,id);
    assert.equal(view.event,stage==='checkpoint'?'checkpoint-complete':'repair-needed');
    assert.equal(view.heldMs,0);
    assert.equal(view.reviewAt,now+1800000);
    assert.equal(view.report,null);
    assert.doesNotMatch(JSON.stringify(holdSnapshot(db,()=> 'project')),/private/);
  }
});

test('a snapshot from before progress tracking estimates only the ordinary edit clock and never fabricates owner activity',t=>{
  const {db}=fixture(t,true);
  const open=(kind,mask,who)=>{
    const id=db.create({kind,mask,who,token,version:null});
    db.register(id,token);db.claim(id,token);db.start(id,token,null);
    return id;
  };
  const old=open('edit',1,'one'),migration=open('migration',2,'two');
  db.db.exec('DROP TABLE edit_holds; PRAGMA query_only=ON');
  const [edit,second]=holdSnapshot(db,String);
  assert.equal(edit.id,old);
  assert.equal(edit.deadlineSource,'estimated');
  assert.equal(edit.reviewAt,db.read(old).started+1800000);
  assert.equal(edit.report,null);
  assert.equal(second.id,migration);
  assert.equal(second.deadlineSource,'unknown');
  assert.equal(second.heldMs,null);
  assert.equal(second.reviewAt,null);
});

test('a detached edit worker reaches review at the recorded threshold even with a recent holder report',async t=>{
  const {db,api,runtime,create}=fixture(t);
  let now=10000;
  t.mock.method(Date,'now',()=>now);
  const id=create('edit');
  runtime.pause=async()=>{
    const view=heldView(db,id);
    assert.equal(view.event,'granted');
    assert.equal(view.reviewAt,1810000);
    now=view.reviewAt-1;
    reportProgress(db,api.owner,id,['editing','9','10']);
    now++;
  };
  await api.work(db,id,token,{kind:'edit',mask:1},runtime);
  assert.equal(db.read(id).state,'review');
  assert.equal(db.writeBlocker(1).id,id);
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
  assert.equal(db.retryAdmission(compile,token),false);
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

function pairedTail(t,watch){
  const ctx=fixture(t,true),{db,api,runtime,projects,create}=ctx;
  const id=create('script');
  const previous=process.env.UNITY_QUEUE_TEST_INPUTS;
  t.after(()=>{
    if(previous===undefined)delete process.env.UNITY_QUEUE_TEST_INPUTS;
    else process.env.UNITY_QUEUE_TEST_INPUTS=previous;
  });
  const guard=JSON.stringify({roots:Object.values(projects),mask:3});
  process.env.UNITY_QUEUE_TEST_INPUTS=guard;
  const spec={kind:'script',mask:3,test:true,build:1,allowHost:true,release:'right',watch};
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

function editorLog(t,name,initial,mtime){
  const files=new Map(),handles=new Map();
  mockLstat(t,()=>({isSymbolicLink:()=>false,isFile:()=>true}));
  t.mock.method(fs,'openSync',file=>{
    const fd=files.get(path.basename(file));
    if(!fd)throw Error('Unavailable');
    return fd;
  });
  t.mock.method(fs,'closeSync',()=>{});
  t.mock.method(fs,'fstatSync',(fd,opts)=>{
    const {content,inode}=handles.get(fd);
    return {isFile:()=>true,ino:inode,dev:1n,birthtimeNs:1n,mtimeMs:mtime?.(),size:opts?.bigint?BigInt(content.length):content.length};
  });
  t.mock.method(fs,'readSync',(fd,buf,offset,n,at)=>handles.get(fd).content.copy(buf,offset,at,at+n));
  function add(name,initial){
    const fd=42+files.size,state={content:Buffer.from(initial),inode:BigInt(fd)};
    files.set(name,fd);
    handles.set(fd,state);
    return {
      add,
      append(text){state.content=Buffer.concat([state.content,Buffer.from(text)]);},
      rotate(){state.inode+=100n;},
      truncate(){state.content=Buffer.from('new log\n');}
    };
  }
  return add(name,initial);
}

const burstHeader='[Package Manager] Connected to IPC stream "Upm-4"\n';
const burstLine='(0,0): Burst error BC1063: Unsupported parameter in function Example.Apply_0000ABCD$BurstDirectCall.Invoke(x) '+
  'Field \x60Input.Enabled\x60 of type \x60bool\x60 is not blittable. private-text\n';
const domainLog=(root,extra='')=>'Begin MonoManager ReloadAssembly\nPipeline: Descriptor written to '+
  path.join(root,'Library','Pipeline','.unity-pipeline-port')+'\n'+extra+'Domain Reload Profiling: 132ms\n';

const dxRemoved='D3D12Fence::Wait(63233) error: got 18446744073709551615. Device removal.\r\n'+
  'd3d12: Device failed error (887a0006).\r\nd3d12: Device removed reason (887a0006).\r\n';
const dxFatal='d3d12: Unrecoverable GPU device error! Run with -force-d3d12-debug and see logs for more info.\r\n';
const dxBlock=dxRemoved+'private-machine-detail\r\n'+dxFatal;
for(const mode of ['live','native','restore','final read','old','prior reason','partial','rotated','wrong PID',
  'ambiguous','restarted','fatal only','reason only','unrelated','over budget','next ticket'])
test('D3D12 device loss uses the active Editor interval and preserves native ownership: '+mode,async t=>{
  const {api,db,runtime,root,create}=fixture(t);
  const id=create('script'),spec={kind:'script',mask:1,test:true},name='EditorCli.log';
  const header=(mode==='wrong PID'?burstHeader.replace('Upm-4','Upm-5'):burstHeader)+domainLog(root);
  const initial=header+(mode==='old'?dxBlock:mode==='prior reason'?dxRemoved:'');
  const log=editorLog(t,name,initial);
  if(mode==='ambiguous')log.add('Editor.log',initial);
  let tick,reads=0,waiting;
  t.mock.method(globalThis,'setInterval',fn=>{tick=fn;return {unref(){}};});
  t.mock.method(globalThis,'clearInterval',()=>{tick=null;});
  const output=[],warnings=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  t.mock.method(console,'error',(...s)=>warnings.push(s.join(' ')));
  const matched=['live','native','restore','final read','next ticket'].includes(mode);
  const active=()=>api.info(db,db.read(id));
  const code='0x887a0006';
  runtime.execute=async(_spec,_id,_token,_child,budget)=>{
    reads++;
    const text=JSON.stringify(budget.guard);
    if(mode==='restore'){
      runtime.inspectEditors=async()=>{log.append(dxBlock);tick();tick();assert.equal(active().gpuDeviceLoss.code,code);return [ready];};
      return {code:0};
    }
    if(mode==='native')db.native(id,token,true);
    if(mode==='rotated')log.rotate();
    if(mode==='restarted')log.append('COMMAND LINE ARGUMENTS:\nUnity.exe\n');
    if(mode==='final read'){log.append(dxBlock);return {code:0};}
    if(!['rotated','ambiguous','wrong PID'].includes(mode))api.testBoundary(text);
    if(!['fatal only','prior reason','old'].includes(mode))log.append(dxRemoved);
    tick();
    assert.equal(active().gpuDeviceLoss,undefined);
    if(mode==='over budget')log.append(('x'.repeat(8192)+'\n').repeat(9));
    if(mode==='unrelated')log.append('Debug: ');
    if(!['old','reason only'].includes(mode))log.append(dxFatal.trimEnd());
    tick();
    assert.equal(active().gpuDeviceLoss,undefined);
    if(!['partial','old','reason only'].includes(mode))log.append('\r\n');
    tick();
    if(matched){
      const mine=active();
      assert.equal(mine.state,'running');
      assert.equal(mine.gpuDeviceLoss.pid,4);
      assert.equal(mine.gpuDeviceLoss.code,code);
      assert.equal(mine.gpuDeviceLoss.file,name);
      assert.equal(mine.gpuDeviceLoss.binding,'test-delta');
      assert.equal(mine.gpuDeviceLoss.offset,Buffer.byteLength(initial)+dxRemoved.indexOf('d3d12: Device removed'));
      assert.equal(mine.nativePending,mode==='native');
      assert.equal(await api.main(['wait',id,'0','--until-progress'],db),3);
      assert.equal(output.at(-1).waitReason,'gpu-device-lost');
      assert.ok(warnings.some(s=>s.includes(code)));
      if(mode==='native'){
        assert.equal(await api.main(['list'],db),0);
        assert.deepEqual(output.at(-1).find(r=>r.id===id).gpuDeviceLoss,{seq:mine.seq,side:'project',code,kind:'gpu-device-lost'});
        for(const target of [id,'--mine']){
          assert.equal(await api.main(['reviews','watch',target,'0'],db),3);
          const watched=output.at(-1);
          assert.equal(watched.waitReason,'gpu-device-lost');
          assert.deepEqual((watched.tickets?.[0]??watched).gpuDeviceLoss,{seq:mine.seq,side:'project',code,kind:'gpu-device-lost'});
        }
      }
      if(mode!=='next ticket'){
        waiting=create('compile','other');
        const blocker=api.info(db,db.read(waiting)).blockingDeviceLoss;
        assert.deepEqual(blocker,{seq:mine.seq,side:'project',code,kind:'gpu-device-lost'});
        assert.equal(db.read(waiting).state,'queued');
      }
      if(mode==='live'){
        const fatal=error=>error.code==='fatal_editor_exception'&&error.gpuDeviceLoss?.code===code;
        assert.throws(()=>api.testBoundary(text),fatal);
        assert.throws(()=>checkPlayRequest({arguments_json:'{"action":"play"}'},text),fatal);
        assert.throws(()=>api.checkStartup('project',db,id,token),fatal);
        checkPlayRequest({arguments_json:'{"action":"stop"}'},text);
      }
    }
    return {code:0};
  };
  await api.work(db,id,token,spec,runtime);
  assert.equal(reads,1);
  const view=active();
  assert.equal(!!view.gpuDeviceLoss,matched,view.reason);
  assert.doesNotMatch(JSON.stringify(view.gpuDeviceLoss??{}),/private-machine|debug|fixture/);
  if(!matched)return;
  assert.equal(view.scriptExitCode,0);
  if(mode==='native'){
    assert.equal(view.state,'review');
    assert.equal(view.review.nativeIssue,'dispatch');
    assert.equal(view.nativePending,true);
    assert.match(view.review.deviceRecovery,/Do not repeat/);
    assert.doesNotThrow(()=>api.checkStartup('project',db,id,token));
    const other=api.info(db,db.read(waiting)).blockingReview;
    assert.equal(other.gpuDeviceLoss.code,code);
    assert.equal(db.read(waiting).state,'queued');
    assert.equal(db.blocker(db.read(waiting)).id,id);
    assert.equal(other.hint,'verify-native-dispatch');
    return;
  }
  assert.equal(view.state,'failed',view.reason);
  assert.match(view.reason,/D3D12 GPU device lost \(0x887a0006\)/);
  if(mode==='next ticket'){
    const next=create('script');
    runtime.execute=async()=>({code:0});
    await api.work(db,next,token,spec,runtime);
    assert.equal(db.read(next).state,'succeeded');
    assert.equal(api.info(db,db.read(next)).gpuDeviceLoss,undefined);
  }
});

test('D3D12 loss keeps individual reports but rules out a case-only retry',async t=>{
  const {run,suite,review}=retryFixture(t);
  const root=path.resolve('single-project-fixture');
  const log=editorLog(t,'Editor.log',burstHeader+domainLog(root));
  const row=await run(suite,publish=>{
    const reports=[{key:'alpha',passed:true},{key:'beta',passed:false},{key:'gamma',passed:true}];
    for(const r of reports)publish(r.key,r.passed);
    log.append(dxBlock);
    return {code:1,output:JSON.stringify({passed:false,reports})};
  });
  assert.equal(row.state,'failed',row.reason);
  const result=await review(row.id);
  assert.equal(result.gpuDeviceLoss.code,'0x887a0006');
  assert.equal(result.reported,3);
  assert.equal(result.passed,2);
  assert.deepEqual(result.failed,['beta']);
  assert.equal(result.retryKeys,undefined);
  assert.match(result.blocked,/GPU device lost/);
});

test('D3D12 legacy log hints need the original project, process, review interval and a final message',async t=>{
  const {deviceLogHint}=await import('./queue/burst-evidence.mjs');
  const root=path.resolve('fixture'),roots={project:root},file='EditorCli.log';
  const launch='COMMAND LINE ARGUMENTS:\r\nUnity.exe\r\n-projectpath\r\n'+root+'\r\n-logFile\r\n'+
    path.join(root,'Logs',file)+'\r\nSuccessfully changed project path to: '+root+'\r\n';
  let modified=30;
  const log=editorLog(t,file,launch+'##utp:{"type":"ProjectInfo","time":10,"processId":4}\r\n'+dxBlock,()=>modified);
  const detail={mine:true,startedAt:20,initialEditors:{project:{pid:4}},review:{entered:40,nativePending:true},
    burst:[{side:'project',stage:'during-test',state:'clear',file}]};
  const read=(extra={},projects=roots)=>deviceLogHint(projects,{...detail,...extra});
  assert.equal(read().binding,'instance-log-only');
  assert.equal(read().code,'0x887a0006');
  assert.equal(read({mine:false}),undefined);
  assert.equal(read({review:undefined}),undefined);
  assert.equal(read({startedAt:9}),undefined);
  assert.equal(read({initialEditors:{project:{pid:5}}}),undefined);
  assert.equal(read({},{project:root+'2'}),undefined);
  modified=19;assert.equal(read(),undefined);
  modified=41;assert.equal(read(),undefined);
  modified=30;log.append('Later activity\n');assert.equal(read(),undefined);
});

function nativeCrash(root){
  const local=path.join(root,'Assets','Runtime','Owner.cs');
  return 'Crash!!!\n'+('private module\n'.repeat(270))+'========== OUTPUTTING STACK TRACE ==================\n'+
    '0x0001 (Unity) UnsafeUtility_CUSTOM_FreeTracked\n'+
    '0x0002 (Engine) Unity.Collections.NativeArray'+String.fromCharCode(96)+'1<single>:Dispose ()\n'+
    '0x0003 (Other) ['+path.join(root+'2','Assets','Other.cs')+':1] Example:Other (private)\n'+
    '0x0004 (Other) ['+root+'/Outside/../Assets/Secret.cs:1] Example:Other (private)\n'+
    '0x0005 (Game) ['+local+':477] Example:Fit (private)\n'+
    '0x0006 (Game) ['+local+':437] Example/<>c__DisplayClass30_0/<<Run>g__Prepare|0>d:MoveNext ()\n'+
    '========== END OF STACKTRACE ===========\n'+
    '0x0007 (Game) ['+local+':18] Example:Later (private)\n';
}

for(const mode of ['closed','old','partial','rotated','unbound','other instance','reopened'])
test('native crash frames on the original owner receipt: '+mode,async t=>{
  const {api,db,runtime,root,create}=fixture(t),id=create('script');
  const filename='EditorCli.log',stack=nativeCrash(root);
  const initial=(mode==='other instance'?burstHeader.replace('Upm-4','Upm-5'):burstHeader)+domainLog(root)+
    (mode==='old'?stack:mode==='partial'?'Cra':'');
  const log=editorLog(t,filename,initial);
  if(mode==='unbound')log.add('Editor.log',initial);
  runtime.execute=async()=>{
    if(mode==='rotated')log.rotate();
    if(mode==='reopened')log.append('COMMAND LINE ARGUMENTS:\nUnity.exe\n');
    if(mode!=='old')log.append(mode==='partial'?stack.slice(3):stack);
    runtime.inspectEditors=async()=>{throw Error('project Editor closed. Open the project first.');};
    return {code:0};
  };
  await api.work(db,id,token,{kind:'script',mask:1,test:true},runtime);
  const row=db.read(id),view=api.info(db,row);
  assert.equal(row.state,'review',row.reason);
  assert.equal(view.scriptExitCode,0);
  if(mode!=='closed'){assert.equal(view.editorCrashes,undefined);return;}
  const [result]=view.editorCrashes;
  assert.equal(result.side,'project');
  assert.equal(result.file,filename);
  assert.equal(result.pid,4);
  assert.equal(result.binding,'test-delta');
  assert.equal(result.offset,Buffer.byteLength(initial));
  assert.deepEqual(result.operations,['UnsafeUtility.FreeTracked','NativeArray.Dispose']);
  assert.deepEqual(result.frames,[{file:'Assets/Runtime/Owner.cs',line:477,method:'Fit'},
    {file:'Assets/Runtime/Owner.cs',line:437,method:'Prepare'}]);
  assert.doesNotMatch(JSON.stringify(result),/private|Other|Secret|Later|fixture/);
  log.rotate();
  log.truncate();
  assert.deepEqual(api.info(db,row).editorCrashes,[result]);
  assert.equal(api.info(db,row,false).editorCrashes,undefined);
  const other=api.info(db,{...row,owner:'other'});
  assert.equal(other.editorCrashes,undefined);
  assert.doesNotMatch(JSON.stringify(other),/Owner\.cs/);
});

test('native crash clues on older reviews require matching instance, project and time',async t=>{
  const {editorCrashes}=await import('./queue/burst-evidence.mjs');
  const root=path.resolve('fixture'),roots={project:root},file='EditorCli.log';
  const launch='COMMAND LINE ARGUMENTS:\r\nUnity.exe\r\n-projectpath\r\n'+root+'\r\n-logFile\r\n'+
    path.join(root,'Logs',file)+'\r\nSuccessfully changed project path to: '+root+'\r\n';
  let modified=30;
  const log=editorLog(t,file,launch+'##utp:{"type":"ProjectInfo","time":10,"processId":4}\r\n'+nativeCrash(root),()=>modified);
  const row={state:'review',started:20,reason:'project Editor closed. Open the project first.'};
  const entry={initialEditors:{project:{pid:4}},restoration:{finishedAt:40}};
  const reports=[{side:'project',stage:'during-test',state:'clear',file}];
  const read=(r={},e={},projects=roots)=>editorCrashes(projects,{...row,...r},{...entry,...e},reports);
  assert.equal(read()[0].binding,'instance-log');
  assert.equal(read({state:'failed'}),undefined);
  assert.equal(read({reason:'Unconfirmed connection'}),undefined);
  assert.equal(read({started:9}),undefined);
  assert.equal(read({},{crashWatch:true}),undefined);
  assert.equal(read({},{initialEditors:{project:{pid:5}}}),undefined);
  assert.equal(read({},{},{project:root+'2'}),undefined);
  modified=19;assert.equal(read(),undefined);
  modified=41;assert.equal(read(),undefined);
  modified=30;log.append(nativeCrash(root));assert.equal(read(),undefined);
});

function queuedEntry(t,{kind='script',linked=false}={}){
  const {api,db,root,runtime}=fixture(t,true,{actions:{suite:{test:true,file:'Suite.mjs',scope:'left'}}});
  const file=path.join(root,'Tools','Suite.mjs'),script={body:'original',canonical:file,reads:0};
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  for(const [method,read] of [
    ['realpathSync',()=>script.canonical],
    ['statSync',()=>({size:script.body.length,isFile:()=>true})],
    ['readFileSync',()=>{script.reads++;return Buffer.from(script.body);}]
  ]){
    const real=fs[method];
    t.mock.method(fs,method,(name,...args)=>name===file?read():real(name,...args));
  }
  const log=[];
  t.mock.method(console,'log',s=>log.push(JSON.parse(s)));
  t.mock.method(console,'error',()=>{});
  const prior=startBatch(db,linked?'edit':'compile',3,linked?api.owner:'other');
  if(linked)db.finishEdit(prior,true);
  const spec={kind,file,mask:1,build:1,test:true,args:['private-case']};
  const version=api.services.entryRevision(spec);
  const id=db.create({...spec,token,version,followFinish:linked}),first=db.read(id);
  return {api,db,runtime,id,prior,first,spec,script,log,advance:ms=>{now+=ms;},
    run:()=>api.work(db,id,token,spec,runtime)};
}

for(const kind of ['script','suite'])test('entry review yields early, notifies only the owner and retains FIFO without preemption: '+kind,async t=>{
  const {api,db,runtime,id,prior,first,spec,script,log,advance,run}=queuedEntry(t,{kind});
  let step=0,checks=0,dispatches=0,next;
  const inspect=runtime.inspectEditors;
  runtime.inspectEditors=async(...args)=>{checks++;return inspect(...args);};
  runtime.execute=async()=>{
    assert.equal(db.read(id).state,'running');
    assert.equal(db.blocker(db.read(next)).id,id);
    dispatches++;
    return {code:0,output:'ok'};
  };
  runtime.pause=async ms=>{
    assert.equal(ms,500);
    assert.equal(checks,0);
    if(!step++){
      assert.equal(db.read(id).state,'queued');
      script.body='changed while blocked';
      advance(5000);
      return;
    }
    assert.equal(step,2);
    const row=db.read(id),review=api.info(db,row).entryReview;
    assert.equal(row.state,'waiting');
    assert.equal(row.started,null);
    assert.equal(review.queuedSha256,first.version);
    assert.equal(review.observedSha256,createHash('sha256').update(script.body).digest('hex'));
    assert.equal(review.path,'Tools/Suite.mjs');
    assert.equal(api.info(db,{...row,owner:'other'}).entryReview,undefined);
    assert.equal(db.read(prior).state,'running');
    for(const args of [['wait',id,'0'],['reviews','watch',id,'0'],['reviews','watch','--mine','0']]){
      assert.equal(await api.main(args,db),3);
      const message=log.at(-1);
      assert.equal(message.waitReason,'entry-review');
      assert.deepEqual((message.tickets?.[0]??message).entryReview.confirm,review.confirm);
      assert.doesNotMatch(JSON.stringify(message),/private-case|single-project-fixture|changed while blocked/);
    }
    await api.main(['status'],db);
    assert.deepEqual(log.at(-1).find(r=>r.id===id).entryReview.confirm,review.confirm);
    db.complete(prior,'succeeded',{code:0});
    assert.equal(db.claim(id,token),false);
    assert.equal(db.writeBlocker(1),undefined);
    const running=startBatch(db,'compile',1,'peer');
    next=db.create({kind:'compile',mask:1,token,who:'last',version:null});
    assert.ok(db.register(next,token));
    await api.main(review.confirm,db);
    assert.equal(db.read(running).state,'running');
    assert.equal(db.claim(id,token),false);
    const approved=db.read(id);
    assert.equal(approved.seq,first.seq);
    assert.equal(approved.created,first.created);
    assert.equal(approved.version,review.observedSha256);
    assert.equal(approved.requested,null);
    assert.equal(db.entryReview(id),undefined);
    await assert.rejects(api.main(review.confirm,db),/No matching/);
    db.complete(running,'succeeded',{code:0});
    assert.equal(db.claim(next,token),false);
  };
  await run();
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.equal(dispatches,1);
  assert.ok(db.claim(next,token));
});

for(const mode of ['changed','missing','pending finish','failed finish','settled finish','prior approval','legacy equal'])
test('exact entry restoration only resumes the current approved bytes: '+mode,async t=>{
  const linked=mode.endsWith('finish');
  const {api,db,runtime,id,prior,first,spec,script,advance,run}=queuedEntry(t,{linked});
  let step=0,tests=0,approved=first.version,body=script.body,review,later;
  if(mode==='missing')script.canonical='unavailable';
  else script.body='different';
  runtime.execute=async()=>{
    assert.equal(script.body,body);
    assert.equal(api.services.entryRevision(spec),approved);
    tests++;
    return {code:0};
  };
  runtime.pause=async()=>{
    assert.ok(++step<6,'exact entry remained parked');
    assert.equal(tests,0);
    if(step===1){
      review=db.entryReview(id);
      assert.ok(review);
      if(mode==='prior approval'){
        await api.main(review.confirm,db);
        approved=review.observedSha256;
        body=script.body;
        script.body='original';
        advance(5000);return;
      }
      if(mode==='settled finish')db.complete(prior,'succeeded',{code:0,compiled:{left:stamp()}});
      if(mode==='legacy equal')db.sql('UPDATE test_entry_reviews SET observed=? WHERE id=?').run(approved,id);
    }
    if(step===1||step===2&&mode==='prior approval'){
      review=db.entryReview(id);
      assert.equal(review.queuedSha256,approved);
      script.canonical=spec.file;
      script.body=body;
      advance(5000);
      return;
    }
    if(db.entryReview(id)){advance(5000);return;}
    const row=db.read(id);
    assert.equal(row.requested,null);
    assert.equal(row.state,'queued');
    assert.equal(row.seq,first.seq);
    assert.equal(row.created,first.created);
    assert.equal(row.version,approved);
    assert.equal(row.started,null);
    assert.equal(db.window(id),undefined);
    assert.equal(db.sql('SELECT count(*) AS n FROM test_entry_reviews WHERE id=?').get(id).n,0);
    if(review.confirm)await assert.rejects(api.main(review.confirm,db),/No matching/);
    if(mode==='settled finish'){
      assert.equal(db.verification(id).versions.left,stamp());
      return;
    }
    if(linked)assert.equal(db.verification(id).versions,null);
    if(mode==='failed finish')db.complete(prior,'failed',{code:1});
    else db.complete(prior,'succeeded',{code:0,compiled:linked?{left:stamp()}:undefined});
    if(mode==='changed'){
      later=db.create({kind:'compile',who:'other',token,mask:1,version:null});
      assert.ok(db.register(later,token));
      assert.equal(db.claim(later,token),false);
    }
  };
  await run();
  const row=db.read(id);
  assert.equal(row.state,mode==='failed finish'?'stale':'succeeded',row.reason);
  assert.equal(tests,mode==='failed finish'?0:1);
  if(later)assert.equal(db.claim(later,token),true);
});

test('exact entry restoration rejects a changed worker, path, binding, expired review and unverified reads',async t=>{
  const {db,runtime,prior,id,first,script,run,advance}=queuedEntry(t);
  script.body='other';
  runtime.pause=async()=>{
    const review=db.entryReview(id);
    const tryRestore=(proof=token,file=review.path,observed=first.version)=>
      db.pauseEntry(id,proof,first.version,file,observed,review.deadline);
    assert.equal(tryRestore('wrong token'),false);
    assert.equal(tryRestore(token,'Tools/Other.mjs'),false);
    db.sql("UPDATE test_entry_reviews SET binding='other' WHERE id=?").run(id);
    assert.equal(tryRestore(),false);
    db.sql('UPDATE test_entry_reviews SET binding=? WHERE id=?').run(db.constructor.projectBinding,id);
    assert.equal(tryRestore(token,review.path,null),true);
    assert.equal(db.read(id).requested,'entry-review');
    advance(review.deadline-Date.now());
    assert.equal(tryRestore(),false);
    assert.equal(db.read(id).requested,'entry-review');
    db.cancel(id);
    assert.equal(tryRestore(),false);
  };
  await run();
  assert.equal(db.read(id).state,'cancelled');
  assert.equal(db.read(prior).state,'running');
});

test('entry review rechecks the last interval, rejects a moved target, replacement, wrong owner, expired or cancelled ticket',async t=>{
  const {api,db,runtime,id,prior,script,advance,run}=queuedEntry(t);
  let step=0;
  runtime.inspectEditors=async()=>assert.fail('unexpected Editor call');
  runtime.pause=async()=>{
    if(!step++){
      script.body='first';
      db.complete(prior,'succeeded',{code:0});
      advance(100);
      return;
    }
    const review=db.entryReview(id);
    if(step===2){
      assert.equal(db.window(id),undefined);
      await assert.rejects(api.main(review.confirm.slice(0,-1),db),/verified/);
      await assert.rejects(api.main([...review.confirm.slice(0,2),'1'.repeat(64),...review.confirm.slice(3)],db),/No matching/);
      db.sql('UPDATE jobs SET owner=? WHERE id=?').run('other',id);
      assert.equal(db.entryReview(id),undefined);
      await assert.rejects(api.main(review.confirm,db),/another conversation/);
      db.sql('UPDATE jobs SET owner=? WHERE id=?').run(api.owner,id);
      script.canonical+='-moved';
      await assert.rejects(api.main(review.confirm,db),/unavailable/);
      script.canonical=script.canonical.slice(0,-6);
      script.body='second';
      await assert.rejects(api.main(review.confirm,db),/changed again/);
      advance(5000);
      return;
    }
    assert.equal(step,3);
    assert.equal(review.observedSha256,createHash('sha256').update('second').digest('hex'));
    advance(review.deadline-Date.now());
    await assert.rejects(api.main(review.confirm,db),/No matching/);
    assert.equal(db.entryReview(id).confirm,undefined);
    db.cancel(id);
    await assert.rejects(api.main(review.confirm,db),/No matching/);
  };
  await run();
  assert.equal(db.read(id).state,'cancelled',db.read(id).reason);
  assert.equal(db.read(id).started,null);
});

for(const success of [false,true])test('entry review preserves parent settlement and exact compiled inputs: '+success,async t=>{
  const {api,db,runtime,id,prior,script,run}=queuedEntry(t,{linked:true});
  script.body='new';
  runtime.compile=runtime.execute=async()=>assert.fail('unexpected dispatch');
  let waits=0;
  runtime.pause=async()=>{
    assert.equal(++waits,1);
    const review=db.entryReview(id);
    assert.equal(db.read(id).state,'queued');
    db.complete(prior,success?'succeeded':'failed',success?{code:0,compiled:{left:stamp('z')}}:{code:1});
    if(!success){
      await assert.rejects(api.main(review.confirm,db),/No matching/);
      return;
    }
    assert.equal(db.blocker({state:'queued',seq:999,mask:1}),undefined);
    await api.main(review.confirm,db);
    assert.equal(db.verification(id).versions.left,stamp('z'));
  };
  await run();
  const row=db.read(id);
  assert.equal(row.state,'stale',row.reason);
  assert.match(row.reason,success?/inputs changed since finish/:/Cannot verify finish/);
  assert.equal(row.started,null);
  assert.equal(db.entryReview(id),undefined);
});

test('entry review releases the sealed writer window and rechecks the approved digest after another save',async t=>{
  const {api,db,runtime,id,prior,script,advance,run}=queuedEntry(t);
  db.complete(prior,'succeeded',{code:0});
  const writer=db.create({kind:'write',mask:1,who:'source',token,version:null});
  let step=0,checks=0;
  const inspect=runtime.inspectEditors;
  runtime.inspectEditors=async(...args)=>{checks++;return inspect(...args);};
  runtime.pause=async()=>{
    assert.equal(checks,1);
    if(!step++){
      assert.ok(db.window(id));
      assert.equal(db.writeBlocker(1).id,id);
      script.body='new';
      advance(5000);
      return;
    }
    assert.equal(db.window(id),undefined);
    assert.equal(db.writeBlocker(1),undefined);
    const review=db.entryReview(id);
    if(step===2){
      db.complete(writer,'succeeded',{code:0},['held']);
      await api.main(review.confirm,db);
      script.body='changed just after approval';
      return;
    }
    assert.equal(step,3);
    assert.equal(review.queuedSha256,createHash('sha256').update('new').digest('hex'));
    assert.equal(review.observedSha256,createHash('sha256').update(script.body).digest('hex'));
    db.cancel(id);
  };
  await run();
  assert.equal(db.read(id).state,'cancelled',db.read(id).reason);
  assert.equal(db.read(id).started,null);
});

test('entry review refuses unreadable bytes and worker loss, permits a fresh readable observation only',async t=>{
  const {api,db,runtime,id,prior,first,script,advance,run}=queuedEntry(t);
  const file=script.canonical;
  script.canonical='moved';
  let step=0;
  runtime.pause=async()=>{
    const review=db.entryReview(id);
    if(!step++){
      assert.equal(review.observedSha256,null);
      assert.equal(review.confirm,undefined);
      script.canonical=file;
      script.body='readable';
      advance(5000);
      return;
    }
    assert.equal(step,2);
    assert.equal(review.queuedSha256,first.version);
    assert.ok(review.confirm);
    db.sql('UPDATE jobs SET pid=NULL WHERE id=?').run(id);
    await assert.rejects(api.main(review.confirm,db),/No matching/);
    assert.equal(db.read(prior).state,'running');
    db.reap(()=>false);
  };
  await run();
  assert.equal(db.read(id).state,'failed',db.read(id).reason);
  assert.equal(db.read(id).started,null);
});

test('entry review never rebinds a retry pinned to the original cases',async t=>{
  const {db,runtime,id,prior,spec,script,run}=queuedEntry(t);
  spec.retryCases='previous';
  script.body='different';
  runtime.pause=async()=>{
    assert.equal(db.entryReview(id),undefined);
    db.complete(prior,'succeeded',{code:0});
  };
  await run();
  assert.equal(db.read(id).state,'stale',db.read(id).reason);
  assert.equal(db.read(id).started,null);
});

test('entry review rejects a different script inside a matching full stamp before execution',async t=>{
  const {api,db,runtime,id,prior,script,run}=queuedEntry(t);
  script.body='approved';
  runtime.pause=async()=>{
    await api.main(db.entryReview(id).confirm,db);
    db.complete(prior,'succeeded',{code:0});
  };
  runtime.revision=(_spec,shared)=>{
    if(shared?.trace)shared.trace.entry=createHash('sha256').update('unapproved').digest('hex');
    return stamp();
  };
  runtime.execute=async()=>assert.fail('unapproved entry executed');
  await run();
  assert.equal(db.read(id).state,'stale',db.read(id).reason);
  assert.match(db.read(id).reason,/during compilation/);
  assert.equal(db.testEntry(id),undefined);
  assert.deepEqual(api.info(db,db.read(id)).inputChanges.categories,['script']);
});

for(const kind of ['script','suite'])test('changed queued entry reports both hashes only to the owner before dispatch: '+kind,async t=>{
  const {api,db,runtime,root}=fixture(t,true,{actions:{suite:{test:true,file:'Suite.mjs',scope:'left'}}});
  const file=path.join(root,'Tools','Suite.mjs'),spec={kind,test:true,mask:1,file,build:1,args:['private-case']};
  let body='original',reads=0;
  const read=fs.readFileSync;
  t.mock.method(fs,'statSync',()=>({size:body.length}));
  t.mock.method(fs,'readFileSync',(name,...args)=>{
    if(name!==file)return read(name,...args);
    reads++;
    return Buffer.from(body);
  });
  const queuedSha256=api.services.entryRevision(spec);
  const id=db.create({...spec,version:queuedSha256,token});
  body='another case changed';
  const observedSha256=createHash('sha256').update(body).digest('hex');
  runtime.compile=runtime.execute=async()=>assert.fail('stale test dispatched');
  await api.work(db,id,token,spec,runtime);
  const row=db.read(id),expected={path:'Tools/Suite.mjs',queuedSha256,observedSha256};
  assert.equal(row.state,'stale',row.reason);
  assert.equal(row.started,null);
  assert.match(row.reason,/test entry changed/);
  assert.equal(api.info(db,{...row,owner:'other'}).entryChange,undefined);
  assert.equal(api.info(db,row,false).entryChange,undefined);
  const log=[];
  t.mock.method(console,'log',s=>log.push(JSON.parse(s)));
  t.mock.method(console,'error',()=>{});
  body='changed after refusal';
  await api.main(['status',id],db);
  assert.equal(await api.main(['wait',id,'0'],db),1);
  assert.equal(log.length,2);
  for(const item of log){
    assert.deepEqual(item.entryChange,expected);
    assert.doesNotMatch(JSON.stringify(item),/private-case|single-project-fixture|another case changed/);
  }
  assert.equal(reads,2);
  db.sql('UPDATE jobs SET owner=? WHERE id=?').run('other',id);
  assert.equal(db.entryChange(id),undefined);
  db.sql('DELETE FROM jobs WHERE id=?').run(id);
  assert.equal(db.sql('SELECT count(*) AS n FROM test_entry_changes').get().n,0);
});

function startupLog(root,{lifecycle='Start',detail='sensitive exception message',source=root,method='Library.Decode'}={}){
  return 'InvalidDataException: '+detail+'\n'+
    '  at Demo.'+method+' (System.String privateArg) [0x0002c] in '+path.join(source,'Assets','Library.cs')+':139 \n'+
    '  at System.Threading.Tasks.Task.Execute () [0x0001] in <private>:0 \n'+
    '--- End of stack trace from previous location where exception was thrown ---\n\n'+
    '  at Demo.World.InitializeAsync () [0x0002] in '+path.join(source,'Assets','World.cs')+':360 \n'+
    '  at Demo.World.'+lifecycle+' () [0x005] in '+path.join(source,'Assets','World.cs')+':285 \n';
}

for(const scenario of ['same','changed config','new inputs','new counters','recompiled','new assembly','new pid','new scene','no counters',
    'success','stale','non-startup','wrong root','rotation','old partial','split stack','after write'])
test('initialization diagnostics are scoped to failed tests with a verified log delta, '+scenario,async t=>{
  const {api,db,runtime,root,create}=fixture(t);
  const file=path.join(root,'Tools','Initial.mjs');
  const partial=scenario==='old partial'?'InvalidDataException: sensitive':'';
  const log=editorLog(t,'Editor.log',burstHeader+domainLog(root)+partial);
  const oldRead=fs.readFileSync;
  t.mock.method(fs,'readFileSync',(name,...args)=>name===file?Buffer.from('a'):oldRead(name,...args));
  t.mock.method(fs,'statSync',()=>({size:1}));
  const editor={...ready,dirty:false,scene:'Assets/World.unity'};
  const counters={...state};
  let version=stamp(),assemblies='assembly',metadata='a'.repeat(64),after=false;
  runtime.inspectEditors=async()=>[{...editor}];
  runtime.refreshState=async()=>[{...counters}];
  runtime.revision=(_spec,shared)=>{if(shared)shared.metadata=metadata;return version;};
  runtime.assemblies=()=>assemblies;
  const id=create('script');
  runtime.execute=async(spec,ticket,proof,child,budget)=>{
    assert.equal(budget.guard.startupNotices,undefined);
    const text=startupLog(root,{source:scenario==='wrong root'?root+'2':root,
      lifecycle:scenario==='non-startup'?'Update':scenario==='split stack'?'Awake':'Start'});
    if(scenario==='rotation')log.rotate();
    if(scenario==='old partial')log.append(text.slice(partial.length));
    else if(scenario==='split stack')log.append('a'.repeat(65520)+'\n'+text);
    else log.append(scenario==='same'?text+startupLog(root,{method:'Secondary.Error'}):text);
    if(scenario==='stale')version=stamp('a','c');
    return {code:scenario==='success'?0:1,errors:'private child output'};
  };
  await api.work(db,id,token,{kind:'script',test:true,mask:1},runtime);
  const row=db.read(id),info=api.info(db,row);
  assert.equal(row.state,scenario==='success'?'succeeded':scenario==='stale'?'stale':'failed',row.reason);
  const traced=!['non-startup','wrong root','rotation','old partial'].includes(scenario);
  const shared=traced&&!['success','stale','after write'].includes(scenario);
  if(traced){
    const [site]=info.startupEvidence;
    assert.equal(site.exception,'InvalidDataException');
    assert.equal(site.phase,'startup');
    assert.equal(site.via.method,'Demo.World.InitializeAsync');
    assert.equal(site.origin.method,'Demo.Library.Decode');
    assert.equal(site.origin.path,'Assets/Library.cs');
    assert.equal(site.entry.line,285);
  }else assert.equal(info.startupEvidence,undefined);
  assert.equal(api.info(db,{...row,owner:'other'}).startupEvidence,undefined);
  assert.doesNotMatch(row.reason+JSON.stringify(info.startupEvidence),/sensitive|private|single-project-fixture/);
  if(scenario==='after write'){
    const patch=create('edit','other');
    db.register(patch,token);db.claim(patch,token);db.start(patch,token,null);
    db.complete(patch,'succeeded',{code:0},['held']);
    db.sql('UPDATE jobs SET finished=? WHERE id=?').run(row.finished+1,patch);
  }
  // A different owner and script consume only scoped, anonymized evidence.
  db.sql('UPDATE jobs SET owner=? WHERE id=?').run('another',id);
  const next=db.create({kind:'script',mask:1,test:true,version:api.services.entryRevision({file}),token});
  const notice=api.info(db,db.read(next)).startupNotices;
  assert.equal(!!notice,shared);
  if(shared)assert.equal(notice[0].match,'recent');
  if(scenario==='same'){
    const warnings=[],receipts=[];
    t.mock.method(console,'log',value=>receipts.push(JSON.parse(value)));
    t.mock.method(console,'error',(...args)=>warnings.push(args.join(' ')));
    assert.equal(await api.main(['wait',next,'0'],db),3);
    assert.deepEqual(receipts.at(-1).startupNotices,notice);
    assert.match(warnings.join(' '),/recent .* startup: InvalidDataException at Demo.Library.Decode/);
  }
  if(scenario==='changed config')metadata='c'.repeat(64);
  if(scenario==='new pid')editor.pid++;
  if(scenario==='new assembly')assemblies='different';
  if(scenario==='new scene')editor.scene='Assets/Elsewhere.unity';
  if(scenario==='no counters')runtime.manualRequested=()=>false;
  if(scenario==='new counters')counters.imports++;
  if(scenario==='recompiled')counters.compilations++;
  version=stamp('e',scenario==='new inputs'?'d':'b');
  const same=scenario==='same'||scenario==='split stack';
  runtime.execute=async(spec,ticket,proof,child,budget)=>{
    after=true;
    const entry=api.info(db,db.read(ticket));
    assert.equal(!!entry.startupNotices,same);
    assert.deepEqual(budget.guard.startupNotices,entry.startupNotices);
    if(same){
      const {UNITY_QUEUE_TICKET,UNITY_QUEUE_TEST_INPUTS}=process.env;
      try{
        process.env.UNITY_QUEUE_TICKET=ticket;
        process.env.UNITY_QUEUE_TEST_INPUTS=JSON.stringify(budget.guard);
        assert.deepEqual(api.startupNotices(),entry.startupNotices);
      }finally{
        if(UNITY_QUEUE_TICKET==null)delete process.env.UNITY_QUEUE_TICKET;
        else process.env.UNITY_QUEUE_TICKET=UNITY_QUEUE_TICKET;
        if(UNITY_QUEUE_TEST_INPUTS==null)delete process.env.UNITY_QUEUE_TEST_INPUTS;
        else process.env.UNITY_QUEUE_TEST_INPUTS=UNITY_QUEUE_TEST_INPUTS;
      }
      assert.equal(entry.startupNotices[0].match,'same-load');
      assert.equal(entry.startupNotices[0].seq,row.seq);
      assert.doesNotMatch(JSON.stringify(entry.startupNotices),/private|sensitive|another|single-project-fixture/);
    }
    return {code:0};
  };
  await api.work(db,next,token,{kind:'script',test:true,file,mask:1},runtime);
  assert.equal(db.read(next).state,'succeeded',db.read(next).reason);
  assert.equal(after,true);
  assert.equal(api.info(db,db.read(create('script'))).startupNotices,undefined);
});

for(const sample of ['command','same component','different component','runtime','bare','unparsed','missing result',
  'wrong result','wrong caller','different project','legacy','legacy ambiguous','legacy queued','initializer command'])
test('distinguish a test failure under Start from shared initialization, '+sample,async t=>{
  const {api,runtime,db,root,create}=fixture(t);
  const log=editorLog(t,'Editor.log',burstHeader+domainLog(root));
  const frame=(name,file,line)=>'  at Example.'+name+' (System.String privateArg) [0x003] in '+
    path.join(root,'Assets',file+'.cs')+':'+line+' \r\n';
  const command=frame('Runner.Command','Runner',441);
  const caller=frame('CameraCase.Run','CameraCase',56);
  const initialize=frame('Runner.InitializeAsync','Runner',40);
  const entry=frame('Runner.Start','Runner',228);
  const failure='InvalidOperationException: fill -1 -2 private-material: region unavailable 区域未加载\r\n';
  const stack=sample==='bare'?entry:
    sample==='same component'?initialize+caller+entry:
    sample==='different component'?frame('Unrelated.InitializeAsync','Runner',40)+entry:
    sample==='runtime'?caller+entry:
    sample==='unparsed'?initialize+frame('Caller.Run[T]','Caller',42)+entry:
    command+caller+(sample==='initializer command'?initialize:'')+entry;
  const text=failure+stack;
  let errors='case System.'+text;
  if(sample==='missing result')errors='';
  if(sample==='wrong result')errors=errors.replace('region unavailable','something else');
  if(sample==='wrong caller')errors=errors.replace('CameraCase.cs:56','CameraCase.cs:57');
  if(sample==='different project')errors=errors.replaceAll(root,root+'-other');
  if(sample==='legacy ambiguous')errors+=errors.replace('fill ','move ');
  const id=create('script');
  runtime.inspectEditors=async()=>[{...ready,dirty:false,scene:'Assets/Main.unity'}];
  runtime.revision=(_spec,shared)=>{if(shared)shared.metadata='a'.repeat(64);return stamp();};
  runtime.execute=async()=>{log.append(text);return {code:1,errors};};
  await api.work(db,id,token,{kind:'script',mask:1,test:true},runtime);
  assert.equal(db.read(id).state,'failed');
  const [recorded]=db.startupSites(id);
  const {origin,entry:boundary,side,offset,exception}=recorded;
  const old={origin,entry:boundary,side,offset,exception};
  if(sample.startsWith('legacy')){
    const reason=side+' startup: '+exception+' at '+origin.method+' ('+origin.path+':'+origin.line+'), via '+boundary.method+'.';
    db.sql('UPDATE jobs SET reason=? WHERE id=?').run(reason,id);
    db.sql('UPDATE startup_evidence SET site=? WHERE id=?').run(JSON.stringify(old),id);
  }
  const row=db.read(id),view=api.info(db,row),other=api.info(db,{...row,owner:'another'});
  assert.equal(view.startupEvidence,undefined);
  assert.equal(other.runtimeEvidence,undefined);
  assert.doesNotMatch(other.reason,/fill|startup:/);
  const [evidence]=view.runtimeEvidence;
  const matched=['command','legacy','legacy queued','initializer command'].includes(sample);
  assert.equal(evidence.operation,matched?'fill':undefined);
  if(!matched){
    assert.equal(evidence.phase,'runtime');
    assert.match(view.reason,/project runtime:/);
  }
  if(matched){
    assert.equal(evidence.phase,'command');
    assert.equal(evidence.caller.line,56);
    assert.match(view.reason,/test command fill: .*called by Example.CameraCase.Run/);
  }
  assert.doesNotMatch(view.reason+JSON.stringify(evidence),/startup:|private-|region unavailable|resultHash|single-project-fixture/);
  assert.equal(db.read(id).reason,row.reason);
  if(sample==='legacy'||sample==='command'){
    const receipts=[],warnings=[];
    t.mock.method(console,'log',value=>receipts.push(JSON.parse(value)));
    t.mock.method(console,'error',(...args)=>warnings.push(args.join(' ')));
    assert.equal(await api.main(['wait',id,'0'],db),1);
    assert.equal(receipts.at(-1).reason,view.reason);
    assert.equal(receipts.at(-1).runtimeEvidence[0].operation,'fill');
    assert.doesNotMatch(warnings.join(' '),/startup:/);
  }
  const next=create('script');
  assert.equal(api.info(db,db.read(next)).startupNotices,undefined);
  runtime.execute=async(_spec,ticket,proof,child,budget)=>{
    assert.equal(budget.guard.startupNotices,undefined);
    if(sample==='legacy queued'){
      const entry={...db.testEntry(ticket),startupNotices:[{...old,seq:row.seq,match:'same-load'}]};
      db.sql('UPDATE test_entries SET context=? WHERE id=?').run(JSON.stringify(entry),ticket);
      assert.equal(api.info(db,db.read(ticket)).startupNotices,undefined);
    }
    return {code:0};
  };
  await api.work(db,next,token,{kind:'script',mask:1,test:true},runtime);
  assert.equal(db.read(next).state,'succeeded',db.read(next).reason);
});

test('initialization diagnostics never attribute suffix failure to a successfully released Editor',async t=>{
  const {db,api,run,id,runtime,release,create}=pairedTail(t);
  runtime.execute=async(spec,ticket,proof,child)=>{
    child(process.pid);
    const site={method:'Host.Awake',path:'Assets/Host.cs',line:12};
    db.recordStartup(id,{side:'right',exception:'Exception',origin:site,entry:site,offset:123});
    await release();
    return {code:1,reason:'unrelated suffix failure'};
  };
  await run();
  const row=db.read(id);
  assert.equal(row.state,'failed',row.reason);
  assert.equal(api.info(db,row).runtimeEvidence[0].side,'right');
  assert.doesNotMatch(row.reason,/Host.Awake/);
  assert.equal(api.info(db,db.read(create('script'))).startupNotices,undefined);
});

test('editor handoff carries the last verified saved state to the child, never to preparation or a released role',async t=>{
  const {db,api,run,editors,id,runtime,release}=pairedTail(t);
  const old=process.env.UNITY_QUEUE_TICKET;
  t.after(()=>{if(old==null)delete process.env.UNITY_QUEUE_TICKET;else process.env.UNITY_QUEUE_TICKET=old;});
  delete process.env.UNITY_QUEUE_TICKET;
  const compile=runtime.compile;
  runtime.compile=async(...args)=>{
    editors[0].scene='Assets/Current.unity';
    editors[0].secret='never share this';
    return compile(...args);
  };
  runtime.execute=async(spec,ticket,proof,child,budget)=>{
    child(process.pid);
    process.env.UNITY_QUEUE_TEST_INPUTS=JSON.stringify({...budget.guard,mask:3});
    assert.deepEqual(api.initialEditors(),{});
    process.env.UNITY_QUEUE_TICKET=id;
    const snapshot=api.initialEditors();
    assert.equal(snapshot.left.scene,'Assets/Current.unity');
    assert.equal(snapshot.left.playing,false);
    assert.equal(snapshot.right.playing,true);
    assert.equal(snapshot.right.idleHost,true);
    assert.equal(snapshot.right.pid,5);
    assert.equal(snapshot.right.dirty,false);
    assert.equal(snapshot.left.secret,undefined);
    assert.deepEqual(api.info(db,db.read(id)).initialEditors,snapshot);
    assert.deepEqual(api.startupNotices(),[]);
    assert.equal(api.info(db,{...db.read(id),owner:'other'}).initialEditors,undefined);
    snapshot.left.dirty=true;
    assert.equal(api.initialEditors().left.dirty,false);
    await assert.rejects(release(),/original clean/);
    editors[0].scene='main';
    await release();
    assert.equal(api.initialEditors().right,undefined);
    assert.equal(api.initialEditors().left.pid,4);
    return {code:0};
  };
  await run();
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
});


test('current Burst failure returns the migration before listener restoration and isolates the repair',async t=>{
  const {api,db,id,other,calls,runtime,root,run,right}=listenerFixture(t);
  const log=editorLog(t,'Editor.log',burstHeader);
  const path='Assets/Ecs/Input.cs';
  db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,?,?)').run('left',path.toLowerCase(),path,'writer','task',null,Date.now()+60000);
  let passes=0,successor;
  const pause=runtime.pause;
  runtime.pause=async()=>{
    if(db.read(id).state==='ready')return pause();
    const row=db.read(id);
    assert.equal(row.state,'held');
    assert.equal(right.playing,false);
    assert.equal(db.listener(id).stage,'stopped');
    assert.deepEqual(calls,['stop']);
    assert.equal(db.claim(other,token),false);
    assert.ok(++passes<=3,'repair must settle');
    if(passes>1){
      const detail=api.info(db,row);
      assert.equal(row.code,1);
      assert.match(row.reason,/Burst BC1063 Example.Apply/);
      assert.equal(detail.burst[0].stage,'after-compile');
      assert.equal(detail.burst[0].sites.length,2);
      assert.doesNotMatch(JSON.stringify(detail),/private-text/);
      if(passes===2)assert.equal(detail.burstNotices,undefined,'private checkpoint');
      else{
        assert.equal(detail.burstNotices[0].reportedByMe,true);
        assert.deepEqual(detail.burstNotices[0].candidates.map(c=>c.owner),['writer']);
        assert.equal(db.read(successor).state,'stale');
        assert.equal(db.read(successor).started,null);
        const write=db.create({kind:'write',mask:1,token,who:'writer',version:null});
        assert.ok(write);
        db.releaseWrite(write,'writer');
      }
    }
    db.requestMigration(id,passes===1?'checkpoint':'final');
    if(passes===2)successor=follow(db);
    assert.equal(db.burst(id),undefined);
  };
  runtime.compile=async()=>{
    if(passes===1)log.append(domainLog(root,burstLine+burstLine.replace('Apply','Next')));
    if(passes===3)log.append(domainLog(root));
    return {code:0,output:passes===2?'up_to_date':'completed'};
  };
  await run();
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.equal(passes,3);
  assert.equal(db.burst(id),undefined);
  assert.equal(api.info(db,db.read(id)).burstNotices,undefined);
  assert.deepEqual(calls,['stop','play']);
  assert.equal(db.listener(id).stage,'restored');
  assert.equal(db.claim(other,token),true);
});

for(const mode of ['same','source','configuration','PID','new domain','changed log','ambiguous','different scope','unknown stamp','expired'])
test('an earlier Burst failure can reject only a verified duplicate before compile: '+mode,async t=>{
  const {api,db,runtime,create,root}=fixture(t);
  const log=editorLog(t,'EditorCli.log',burstHeader+domainLog(root,burstLine));
  const calls=[],path='Assets/Example.cs';
  db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,?,?)').run('project',path.toLowerCase(),path,api.owner,'task',null,Date.now()+60000);
  let input=stamp();
  runtime.revision=(spec,shared)=>{
    if(shared?.trace&&input){
      const [metadata,sources]=input.split('.');
      Object.assign(shared.trace,{metadata,sources});
    }
    return input??stamp();
  };
  runtime.compile=async()=>{calls.push('compile');return {code:0,output:'up_to_date'};};
  runtime.execute=async()=>{calls.push('play');return {code:0};};
  const check=async(build=1)=>{
    const id=create('script');
    await api.work(db,id,token,{kind:'script',mask:1,test:true,build},runtime);
    return api.info(db,db.read(id));
  };
  const before=await check();
  assert.equal(before.state,'failed',before.reason);
  assert.equal(before.burstNotices[0].mine,true);
  assert.equal(before.burstNotices[0].candidates[0].path,path);
  assert.deepEqual(calls,['compile']);
  if(mode==='source')input=stamp('a','d');
  if(mode==='configuration')input=stamp('e','b');
  if(mode==='unknown stamp')input=null;
  if(mode==='expired')db.sql('UPDATE burst_notices SET observed=0').run();
  if(mode==='new domain')log.append(domainLog(root));
  if(mode==='changed log')log.rotate();
  if(mode==='ambiguous')log.add('Editor.log',burstHeader+domainLog(root,burstLine));
  if(mode==='PID')runtime.inspectEditors=async()=>[{...ready,pid:94}];
  const after=await check(mode==='different scope'?0:1);
  if(mode==='same'){
    assert.deepEqual(calls,['compile']);
    assert.equal(after.state,'failed');
    assert.equal(after.testStage,'not-armed');
    assert.equal(after.burst[0].stage,'before-compile');
    assert.equal(after.burst[0].confirmedBy,before.seq);
    assert.match(after.reason,/Compile and test not started/);
    assert.equal(db.compilers(after.id).length,0);
    assert.doesNotMatch(JSON.stringify(after.burstNotices),/private-text|offset|domain|guard/);
  }else if(mode==='new domain'||mode==='PID'||mode==='ambiguous'){
    assert.deepEqual(calls,['compile','compile','play']);
    assert.equal(after.state,'succeeded',after.reason);
    if(mode==='new domain')assert.equal(after.burstNotices,undefined);
  }else{
    assert.deepEqual(calls,mode==='different scope'?['compile']:['compile','compile']);
    assert.equal(after.burst[0].stage,'before-test');
    assert.equal(after.state,'failed');
  }
});

test('legacy Burst notices remain diagnostic and use only current type name registrations',async t=>{
  const {db,api,create}=fixture(t),id=create('script');
  const claim=(file,until)=>db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,?,?)')
    .run('project',file.toLowerCase(),file,api.owner,'task',null,until);
  claim('Assets/UnrelatedExample.cs',Date.now()+30000);
  claim('Assets/Expired/Example.cs',Date.now()-1);
  claim('Assets/Input.cs',Date.now()+30000);
  db.register(id,token);db.claim(id,token);db.start(id,token,stamp());
  db.recordBurst(id,{side:'project',state:'observed',stage:'before-test',
    sites:[{code:'BC1063',method:'Example.Apply',nonBlittable:'Input.Enabled',offset:123,type:'bool'}]});
  db.complete(id,'failed');
  db.db.exec('DROP TABLE burst_notices; PRAGMA query_only=ON');
  const out=[];
  t.mock.method(console,'log',value=>out.push(JSON.parse(value)));
  assert.equal(await api.main(['notices','--burst'],db),0);
  const [legacy]=out[0];
  assert.equal(legacy.legacy,true);
  assert.equal(legacy.mine,true);
  assert.deepEqual(legacy.candidates.map(c=>c.path),['Assets/Input.cs']);
  assert.equal(legacy.sites[0].offset,undefined);
  await assert.rejects(api.main(['notices','--burst','wrong'],db),/scope/);
});

for(const sample of ['current','clean','partial','wrong-pid','wrong-root','unrelated'])
test('an up-to-date C# result does not certify Burst, '+sample,async t=>{
  const {db,api,runtime,root,create}=fixture(t);
  const id=create('script'),calls=[];
  const header=sample==='wrong-pid'?burstHeader.replace('Upm-4','Upm-40'):burstHeader;
  const initial=domainLog(sample==='wrong-root'?root+'-else':root,
    sample==='unrelated'?'stack contains '+burstLine:burstLine+burstLine.replace('Apply','Measure'));
  const latest=sample==='partial'?'Begin MonoManager ReloadAssembly\n':sample==='clean'?domainLog(root):'';
  editorLog(t,'Editor.log',header+initial+latest);
  runtime.compile=async()=>{calls.push('compile');return {code:0,output:'up_to_date'};};
  runtime.execute=async()=>{calls.push('script');return {code:0};};
  await api.work(db,id,token,{kind:'script',mask:1,test:true},runtime);
  const row=db.read(id),[report]=db.burst(id);
  if(sample==='current'){
    assert.deepEqual(calls,['compile']);
    assert.equal(api.info(db,row).testStage,'not-armed');
    assert.equal(row.state,'failed');
    assert.equal(report.stage,'before-test');
    assert.equal(report.state,'observed');
    assert.equal(db.result(id).output,'up_to_date');
    assert.deepEqual(report.sites.map(s=>s.method),['Example.Apply','Example.Measure']);
    assert.equal(report.sites[0].offset,Buffer.byteLength((header+initial).split('(0,0)')[0]));
    assert.match(row.reason,/BC1063 Example.Apply Input.Enabled \(bool\)/);
    assert.doesNotMatch(JSON.stringify(report)+row.reason,/private-text/);
  }else{
    assert.deepEqual(calls,['compile','script']);
    assert.equal(row.state,'succeeded',row.reason);
    assert.equal(report.state,['clean','unrelated'].includes(sample)?'clear':'unavailable');
  }
});

for(const sample of ['during','rotation','native','stale'])
test('lazy Burst evidence blocks the next case, permits teardown and never clears uncertainty, '+sample,async t=>{
  const {db,api,runtime,root,create}=fixture(t);
  const id=create('script'),log=editorLog(t,'EditorCli.log',burstHeader+domainLog(root));
  runtime.execute=async(_spec,_id,_proof,child,budget)=>{
    const text=JSON.stringify(budget.guard);
    assert.equal(budget.guard.burst[0].cursor.name,'EditorCli.log');
    api.testBoundary(text);
    log.append('unrelated message\n');
    api.testBoundary(text);
    if(sample==='rotation')log.rotate();
    else log.append('a'.repeat(65530)+'\n'+burstLine);
    for(const action of ['stop','exit'])
      checkPlayRequest({arguments_json:JSON.stringify({action})},text);
    assert.throws(()=>checkPlayRequest({arguments_json:'{"action":"play"}'},text),{code:'burst_compile_error'});
    assert.throws(()=>api.testBoundary(text),{code:'burst_compile_error'});
    if(sample==='native')db.native(id,token,true);
    if(sample==='stale')runtime.assemblies=()=>stamp('x');
    return {code:0,output:'all callbacks returned'};
  };
  await api.work(db,id,token,{kind:'script',mask:1,test:true},runtime);
  const row=db.read(id),[report]=db.burst(id);
  assert.equal(row.state,sample==='native'?'review':sample==='stale'?'stale':'failed',row.reason);
  assert.equal(db.testReport(id).scriptExitCode,0);
  assert.equal(report.stage,'during-test');
  assert.equal(report.state,sample==='rotation'?'incomplete':'observed');
  if(sample==='native')assert.equal(row.requested,'native');
  if(sample==='during')assert.match(row.reason,/Burst BC1063/);
});

test('test contacts require exact roles, source paths and named phases',()=>{
  const plan=sources=>casePlan('Runner.mjs',sources,{left:'a',right:'b'},{left:1,right:2},1);
  assert.throws(()=>plan({case:{sources:{right:['Assets/Peer.cs']}}}),/scope/);
  for(const file of ['Assets/../A.cs','Assets/A.cs:33','C:/Repo/A.cs','Assets/A.cs/./B.cs','Tools/A.cs','Assets/A.txt'])
    assert.throws(()=>plan({case:{sources:{left:[file]}}}),/relative/);
  assert.throws(()=>plan({case:{stage:'private message',sources:{left:['Assets/A.cs']}}}),/stage/);
  assert.throws(()=>plan(Object.fromEntries(Array.from({length:65},(_,i)=>['name'+i,{sources:{left:['Assets/A.cs']}}]))),/64/);
});

function retryFixture(t){
  const {api,db,runtime,root}=fixture(t,true,{actions:{script:{caseScopes:{
    'Suite.mjs':()=>({caseSources:{},scope:'left'}),
    'Different.mjs':()=>({caseSources:{},scope:'left'})
  }}}});
  const script=path.join(root,'Tools','Suite.mjs'),log=[];
  const stat=fs.statSync,read=fs.readFileSync;
  t.mock.method(fs,'realpathSync',p=>p);
  t.mock.method(fs,'statSync',(p,...args)=>p===script?{size:4}:stat(p,...args));
  t.mock.method(fs,'readFileSync',(p,...args)=>p===script?Buffer.from('test'):read(p,...args));
  t.mock.method(console,'log',s=>log.push(JSON.parse(s)));
  t.mock.method(console,'error',()=>{});
  let version=stamp();
  runtime.revision=(_,shared)=>{
    if(shared)shared.metadata='c'.repeat(64);
    return version;
  };
  runtime.inspectEditors=async()=>[{...ready,side:'left',scene:'Assets/Main.unity',dirty:false}];
  runtime.refreshState=async()=>[{...state,side:'left'}];
  const run=async(spec,execute)=>{
    const id=db.create({...spec,token,version:api.services.entryRevision(spec)});
    runtime.execute=async task=>execute((key,passed)=>api.reportCase(key,passed,{},db,id,token),task);
    await api.work(db,id,token,spec,runtime);
    return db.read(id);
  };
  const wait=ms=>'[ForcedWait] Example.Prepare waited for capture admission (initially preparing a bank), elapsedMs='+ms+
    ', ticks=2000000, frequency=10000000, request=1, detail=12, resource=0, thread=1';
  const suite=api.services.describe('script',[script,'original','alpha','beta','gamma']);
  const fail=()=>run(suite,publish=>{
    const reports=[{key:'alpha',passed:true},{key:'beta',passed:false,error:wait(201)},{key:'gamma',passed:true}];
    for(const r of reports)publish(r.key,r.passed);
    return {code:1,output:'Running Suite\n'+JSON.stringify({passed:false,reports})+'\n'};
  });
  const review=async id=>{await api.main(['cases',id],db);return log.at(-1);};
  const args=id=>['left','--retry-cases',id,'script',script,'fresh','beta'];
  return {api,db,runtime,run,fail,review,args,suite,wait,log,change:()=>{version=stamp('a','d');}};
}

for(const mode of ['first','middle','last','missing','reordered','wrong stage','already reported','other case','inconsistent verdict']){
  test('case exit distinguishes a lost capture from unstarted work without allowing a partial retry: '+mode,async t=>{
    const {run,review,suite}=retryFixture(t);
    const valid=['first','middle','last'].includes(mode);
    const row=await run(suite,publish=>{
      const reports=mode==='first'?[]:[{key:'alpha',passed:false}];
      for(const r of reports)publish(r.key,r.passed);
      if(mode==='inconsistent verdict')reports[0].passed=true;
      const capture={key:mode==='already reported'?'alpha':mode==='other case'?'unknown':'beta',
        stage:mode==='wrong stage'?'private-detail':mode==='last'?'reading-capture':'waiting-for-capture',private:'private-detail'};
      const tail=mode==='last'?[]:['gamma','delta'];
      const unstarted=mode==='missing'?undefined:mode==='reordered'?[...tail].reverse():tail;
      return {code:1,output:JSON.stringify({passed:false,interrupted:'capture_incomplete',reports,capture,
        remaining:['beta',...tail],unstarted})};
    });
    assert.equal(row.state,'failed');
    const view=await review(row.id);
    assert.equal(view.reported,mode==='first'?0:1);
    assert.deepEqual(view.failed,mode==='first'?[]:['alpha']);
    assert.equal(view.retryKeys,undefined);
    assert.doesNotMatch(JSON.stringify(view),/private-detail/);
    assert.doesNotMatch(row.reason,/alpha|beta|gamma|delta/);
    if(!valid){
      assert.match(row.reason,/No matching final case summary/);
      assert.equal(view.capture,undefined);
      assert.equal(view.remaining,undefined);
      assert.equal(view.unstarted,undefined);
      return;
    }
    assert.match(row.reason,/Capture interrupted/);
    assert.deepEqual(view.capture,{key:'beta',stage:mode==='last'?'reading-capture':'waiting-for-capture'});
    assert.deepEqual(view.unstarted,mode==='last'?[]:['gamma','delta']);
    assert.deepEqual(view.remaining,['beta',...view.unstarted]);
  });
}

test('case exit keeps a partial owner report when the last announced case never returns',async t=>{
  const {api,db,run,review,suite,wait}=retryFixture(t);
  suite.casePlan.cases.last=[];
  const script=await run(suite,publish=>{
    publish('alpha',true);
    publish('beta',false);
    return {code:1,output:'Running alpha\r\nRunning beta\nRunning private\nRunning last\r\nRunning last\n',
      errors:'beta '+wait(224)+'\nUnityCliError: Official command returned no valid JSON.\r\n    at private-location\n'};
  });
  assert.equal(script.state,'failed');
  assert.match(script.reason,/Failed cases: 1.*Invalid CLI JSON.*final case summary/);
  const result=await review(script.id);
  assert.deepEqual(result.failed,['beta']);
  assert.equal(result.reported,2);
  assert.equal(result.passed,1);
  assert.equal(result.remaining,undefined);
  assert.equal(result.coverage,undefined);
  assert.equal(result.retryKeys,undefined);
  assert.equal(result.unmappedFailures,undefined);
  assert.equal(result.forcedWaits[0].elapsedMs,224);
  assert.deepEqual(result.partial,{scriptExitCode:1,reports:[{key:'alpha',passed:true},{key:'beta',passed:false}],
    lastReported:'beta',announcedWithoutResult:['last'],cliError:{code:'cli_protocol_invalid'}});
  assert.doesNotMatch(JSON.stringify(result),/private/);
  assert.equal(api.info(db,{...script,owner:'other'}).caseReview,undefined);
});

test('case exit counts 55 passes, three failures and a missing last case without granting a retry',async t=>{
  const {api,db,log,run,suite}=retryFixture(t);
  const keys=Array.from({length:59},(_,i)=>'sample-'+(i+1));
  suite.casePlan.keys=keys;
  const row=await run(suite,publish=>{
    for(let i=0;i<58;i++)publish(keys[i],![12,30,56].includes(i));
    return {code:1,output:keys.map(k=>'Running '+k+'\n').join(''),
      errors:'UnityCliError: Official command returned no valid JSON. [command=vm_pt_profile, stdoutBytes=17, exitCode=1]\n'};
  });
  assert.equal(await api.main(['cases',row.id,'--load'],db),0);
  const {partial,coverage,reported,passed,failed,load,retryKeys}=log.at(-1);
  assert.equal(reported,58);
  assert.equal(passed,55);
  assert.deepEqual(failed,['sample-13','sample-31','sample-57']);
  assert.deepEqual(coverage,{expected:59,missing:['sample-59'],unexpected:[]});
  assert.deepEqual(partial.announcedWithoutResult,['sample-59']);
  assert.equal(partial.reports.length,58);
  assert.equal(partial.cliError.stdoutBytes,17);
  assert.deepEqual(load.observations.map(s=>s.key),failed);
  assert.equal(load.afterLastReport.retainedInterval.previousKey,'sample-58');
  assert.equal(load.afterLastReport.ticketFinished,row.finished);
  assert.equal(retryKeys,undefined);
});

test('case exit retains a signalled child tail in review without claiming its native work finished',async t=>{
  const {api,db,run,review,suite}=retryFixture(t);
  const row=await run({...suite,casePlan:{...suite.casePlan,keys:['alpha','beta']}},publish=>{
    publish('alpha',true);
    return {code:null,interrupted:true,output:'Running beta\n',
      errors:'UnityCliError: Official command returned no valid JSON. [command=vm_job_status, stdoutBytes=0, exitCode=1]\n'};
  });
  assert.equal(row.state,'review');
  assert.equal(db.testReport(row.id).scriptExitCode,null);
  assert.deepEqual(api.info(db,row).caseReview,['cases',row.id]);
  const result=await review(row.id);
  assert.deepEqual(result.coverage,{expected:2,missing:['beta'],unexpected:[]});
  assert.deepEqual(result.partial.announcedWithoutResult,['beta']);
  assert.deepEqual(result.partial.cliError,{code:'cli_protocol_invalid',command:'vm_job_status',stdoutBytes:0,exitCode:1});
  assert.equal(result.retryKeys,undefined);
  assert.equal(db.read(row.id).state,'review');
});

for(const [cli,exit,bytes,text,issue] of [
  ['vm_auto_editor_play_mode',18,0,'A modal dialog is currently open. Fatal Error: Unrecoverable GPU device error!','fatal-gpu'],
  ['vm_auto_editor_play_mode',18,0,'A modal dialog is currently open.','modal'],
  ['vm_auto_editor_play_mode',1,0,'Unrecoverable GPU device error!','play-mode'],
  ['vm_auto_editor_play_mode',18,12,'A modal dialog is currently open.','dispatch'],
  ['vm_pt_test',18,0,'A modal dialog is currently open. Unrecoverable GPU device error!','dispatch']
])test('an interrupted native call reports only its safe category and keeps later tickets isolated: '+issue+' '+cli,async t=>{
  const {api,db,run,review,suite}=retryFixture(t);
  const row=await run(suite,publish=>{
    publish('alpha',true);
    db.native(db.list()[0].id,token,true);
    return {code:1,output:'Running beta\n',errors:'UnityCliError: Official command returned no valid JSON. '+
      '[command='+cli+', stdoutBytes='+bytes+', exitCode='+exit+']\n    stderrTail: \''+text+' private-value\'\n'};
  });
  assert.equal(row.state,'review');
  db.sql('UPDATE jobs SET pid=NULL,child=NULL WHERE id=?').run(row.id);
  const mine=api.info(db,db.read(row.id));
  assert.equal(mine.review.nativeIssue,issue,row.reason);
  assert.equal(mine.nativePending,true);
  assert.equal(mine.review.recovery,undefined);
  if(issue!=='dispatch'){
    assert.equal(mine.review.hint,'verify-play-transition');
    assert.doesNotMatch(mine.review.nativeRecovery,/vm_job_status|vm_auto_jobs_cancel/);
    assert.match(mine.review.nativeRecovery,/Do not reuse.*resolve --verified as failed/);
  }
  const next=db.create({kind:'compile',mask:1,who:'other',token,version:null});
  const peer=api.info(db,{...db.read(row.id),owner:'foreign'});
  assert.equal(peer.review.nativeIssue,issue);
  assert.equal(peer.review.nativeRecovery,undefined);
  assert.equal(db.blocker(db.read(next)).seq,row.seq);
  assert.doesNotMatch(JSON.stringify([peer.review,row.reason]),/private-value|stderrTail/);
  const {partial,retryKeys}=await review(row.id);
  assert.equal(partial.cliError.dialog,['modal','fatal-gpu'].includes(issue)?issue:undefined);
  assert.equal(partial.reports.length,1);
  assert.equal(retryKeys,undefined);
  assert.equal(db.read(row.id).state,'review');
});

test('case exit leaves an unresolved native dispatch and its follower isolated after a partial report',async t=>{
  const {api,db,run,review,suite}=retryFixture(t);
  const row=await run(suite,publish=>{
    publish('alpha',true);
    const current=db.list()[0];
    db.native(current.id,token,true);
    return {code:75,output:'Running beta\n',errors:'job_access_token: private'};
  });
  assert.equal(row.state,'review');
  const next=db.create({kind:'compile',mask:1,who:'other',token,version:null});
  assert.equal(db.blocker(db.read(next)).seq,row.seq);
  const result=await review(row.id);
  assert.equal(result.partial.scriptExitCode,75);
  assert.deepEqual(result.partial.reports,[{key:'alpha',passed:true}]);
  assert.equal(result.retryKeys,undefined);
  assert.doesNotMatch(JSON.stringify(result),/private/);
  assert.equal(api.info(db,db.read(row.id)).nativePending,true);
  assert.equal(db.blocker(db.read(next)).seq,row.seq);
});

test('case exit reports early startup failure before the first result without guessing remaining work',async t=>{
  const {run,review,suite}=retryFixture(t);
  const row=await run(suite,()=>({code:1,errors:'private stderr',output:'Running unregistered\n'}));
  const view=await review(row.id);
  assert.deepEqual(view.partial,{scriptExitCode:1,reports:[],announcedWithoutResult:[]});
  assert.equal(view.remaining,undefined);
  assert.equal(view.retryKeys,undefined);
});

test('case exit validates a per-invocation manifest separately from contact rules and stdout',async t=>{
  const select=args=>({scope:'left',caseKeys:args.slice(1)});
  const {db,api,root}=fixture(t,true,{actions:{script:{caseScopes:{'Suite.mjs':select}}}});
  const file=path.join(root,'Tools','Suite.mjs');
  t.mock.method(fs,'realpathSync',p=>p);
  const plan=keys=>api.services.describe('script',[file,'setup',...keys]).casePlan;
  for(const invalid of [[],['bad key'],['duplicate','duplicate'],Array.from({length:129},(_,i)=>String(i))])
    assert.throws(()=>plan(invalid),/distinct case keys/);
  const keys=['alpha','beta'];
  assert.deepEqual(plan(keys),{entry:'Tools/Suite.mjs',cases:Object.create(null),keys});
  assert.equal(db.list().length,0);
});

test('case exit rejects missing and unexpected reports even with a zero exit or a consistent shorter summary',async t=>{
  const {db,run,review,suite}=retryFixture(t);
  suite.casePlan.keys=['alpha','beta'];
  for(const mode of ['missing','unexpected','shorter','complete']){
    const row=await run(suite,publish=>{
      const reports=[{key:'alpha',passed:mode!=='shorter'}];
      if(['complete','unexpected'].includes(mode))reports.push({key:'beta',passed:true});
      if(mode==='unexpected')reports.push({key:'extra',passed:true});
      for(const r of reports)publish(r.key,r.passed);
      return {code:mode==='shorter'?1:0,output:JSON.stringify({passed:mode!=='shorter',reports})};
    });
    const result=await review(row.id);
    assert.equal(row.state,mode==='complete'?'succeeded':'failed');
    assert.equal(result.retryKeys,undefined);
    assert.equal(result.unmappedFailures,undefined);
    assert.deepEqual(result.coverage.missing,['shorter','missing'].includes(mode)?['beta']:[]);
    assert.deepEqual(result.coverage.unexpected,mode==='unexpected'?['extra']:[]);
    if(mode!=='complete')assert.match(db.read(row.id).reason,/registered selection/);
  }
});

test('a memory change during a quiet case updates the wait display without satisfying --until-progress',async t=>{
  const {api,db,id,report}=progressFixture(t);
  const waiting=db.create({kind:'compile',mask:1,token,version:null});
  db.register(waiting,token);
  report('private-name');
  db.child(id,process.pid);
  const out=[],messages=[];
  let now=0,free=4300;
  t.mock.method(performance,'now',()=>now);
  t.mock.method(process.getBuiltinModule('node:os'),'freemem',()=>free*MiB);
  t.mock.method(console,'log',text=>out.push(JSON.parse(text)));
  t.mock.method(console,'error',(...args)=>{
    const line=args.join(' ');
    if(!line.includes('cases='))return;
    messages.push(line);
    if(messages.length===1){free=418;now+=16000;}
    else report('private-next');
  });
  assert.equal(await api.main(['wait',waiting,'4','--until-progress'],db),3);
  assert.equal(messages.length,2);
  assert.match(messages[0],/pressure=normal/);
  assert.match(messages[1],/pressure=critical worker=present child=present/);
  assert.doesNotMatch(messages.join(' '),/private-/);
  assert.equal(out[0].waitReason,'test-progress');
  assert.equal(out[0].previousTestProgress.completed,1);
  assert.equal(out[0].blockingTest.completed,2);
  assert.equal(db.read(id).state,'running');
  assert.equal(db.read(waiting).state,'queued');
});

test('a waiting owner sees current physical pressure without advancing a case or reading its private receipt',async t=>{
  const {api,db,id,changes}=progressFixture(t);
  db.sql('UPDATE jobs SET owner=? WHERE id=?').run('another-owner',id);
  const waiting=db.create({kind:'migration',mask:1,token,version:null});
  db.register(waiting,token);
  const count=changes(),log=[];
  t.mock.method(console,'log',s=>log.push(JSON.parse(s)));
  t.mock.method(db,'testEntry',()=>assert.fail('No private entry in an anonymous observation.'));
  const memory=memoryClock(t);
  db.db.exec('PRAGMA query_only=ON');
  const snapshot=()=>api.info(db,db.read(waiting));
  const original=snapshot().blockingTest;
  for(const free of [652,1108,4096,0,null]){
    memory.tick(free);
    const expected=free==null?undefined:{freeMiB:free,belowMiB:4096,low:free<4096};
    const view=snapshot();
    assert.deepEqual(view.blockingTest,original);
    assert.deepEqual(view.testPhysicalMemory,expected);
    assert.equal(view.workerObservation.pressure,
      free==null?'unknown':free<1024?'critical':free<4096?'low':'normal');
    await api.main(['list'],db);
    const rows=log.at(-1);
    assert.deepEqual(rows.find(x=>x.id===id).testPhysicalMemory,expected);
    assert.equal(rows.find(x=>x.id===waiting).testPhysicalMemory,undefined);
  }
  assert.equal(changes(),count);
  assert.equal(memory.timers.size,0);
});

for(const mode of ['pass','failed','interrupted','throw','unavailable'])
test('physical pressure between reports is observational and retires with the test: '+mode,async t=>{
  const {api,db,runtime,run,suite,log}=retryFixture(t);
  const samples=memoryClock(t,Date.now());
  t.mock.method(Date,'now',samples.now);
  const unavailable=mode==='unavailable';
  if(unavailable)samples.tick(null);
  const changes=()=>db.sql('SELECT total_changes() AS n').get().n;
  const inspect=runtime.inspectEditors;
  let exited=false;
  runtime.inspectEditors=async(...args)=>{
    if(exited&&!unavailable){
      samples.tick(1108);
      samples.tick(4600);
    }
    return inspect(...args);
  };
  const row=await run(suite,()=>{
    const before=changes();
    samples.tick(unavailable?null:652);
    samples.tick(unavailable?null:5210);
    assert.equal(changes(),before);
    if(mode==='throw')throw Error('Script transport failed.');
    if(mode==='interrupted')return {interrupted:true,code:null};
    exited=true;
    return {code:mode==='failed'?1:0};
  });
  assert.equal(samples.timers.size,0);
  assert.equal(row.state,!exited?'review':mode==='failed'?'failed':'succeeded',row.reason);
  const info=api.info(db,row);
  const memory=info.testMemory.physicalMemory;
  assert.equal(info.testPhysicalMemory,undefined);
  if(unavailable){
    assert.equal(memory.samples,0);
    assert.ok(memory.missed>0);
    assert.equal(memory.minimumMiB,undefined);
    assert.equal(memory.startMiB,undefined);
    return;
  }
  assert.equal(memory.startMiB,6100);
  assert.equal(memory.minimumMiB,652);
  assert.equal(memory.minimumStep,'script');
  assert.equal(memory.byPhase.script.lowSamples,1);
  assert.equal(memory.byPhase.restoring?.minimumMiB,exited?1108:undefined);
  assert.equal(memory.lowWindows.length,exited?2:1);
  assert.equal(info.testMemory.scriptExit===null,!exited);
  if(mode==='failed'){
    await api.main(['cases',row.id,'--load'],db);
    assert.deepEqual(log.at(-1).load.memory.physicalMemory,memory);
  }
});

for(const mode of ['pass','fail','interrupted','throw','stale'])
test('external graphics feedback stays on the owning test and its original verdict: '+mode,async t=>{
  const {api,db,runtime,run,suite,log}=retryFixture(t);
  const start=Date.now(),clock=memoryClock(t,start);
  t.mock.method(Date,'now',clock.now);
  let polls=0,returned=0,restoring=false;
  runtime.observeGraphics=editors=>{
    assert.deepEqual(Object.values(editors).map(e=>e.pid),[4]);
    const timing=graphicsSummary(clock.now());
    timing.sample(start,0,-1,-1,0);
    return {sample(){
      assert.equal(restoring,false);
      const at=clock.now();
      const pct=++polls===2?71:4;
      timing.sample(at,at-2000,pct,pct,0);
    },finish(){
      returned++;
      return {...timing.finish(clock.now()),memory:{minimum:{at:start+2000,freeMiB:985},
        systemPagesInput:{from:start+3500,to:start+5500,peakPerSecond:2718}}};
    }};
  };
  const inspect=runtime.inspectEditors;
  runtime.inspectEditors=async(...args)=>{
    if(restoring)clock.tick(6000);
    return inspect(...args);
  };
  const row=await run(suite,publish=>{
    const reports=['alpha','beta','gamma'].map((key,i)=>{
      clock.tick(6200);
      const passed=i!==1||mode!=='fail';
      publish(key,passed);
      return {key,passed};
    });
    restoring=true;
    if(mode==='interrupted')return {code:null,interrupted:true};
    if(mode==='throw')throw Error('test failed');
    if(mode==='stale')runtime.revision=()=>stamp('a','c');
    return {code:mode==='fail'?1:0,output:JSON.stringify({passed:mode!=='fail',reports})};
  });
  assert.equal(row.state,({pass:'succeeded',fail:'failed',stale:'stale'})[mode]??'review',row.reason);
  const view=api.info(db,row);
  assert.equal(view.testEnvironment.classification,'possible-game');
  assert.equal(view.testEnvironment.peakForeground3DPct,71);
  assert.equal(view.testEnvironment.endedAt,start+6000);
  assert.equal(polls,3);
  assert.equal(returned,1);
  assert.equal(api.info(db,row,false).testEnvironment,undefined);
  assert.equal(api.info(db,{...row,owner:'other'}).testEnvironment,undefined);
  assert.equal(clock.timers.size,0);
  await api.main(['cases',row.id,'--load','alpha','beta','gamma'],db);
  assert.deepEqual(log.at(-1).testEnvironment,view.testEnvironment);
  assert.deepEqual(log.at(-1).load.observations.map(o=>o.graphicsSignals),[undefined,['foreground-3d'],undefined]);
  assert.deepEqual(log.at(-1).load.observations.map(o=>o.memoryExtrema),
    [{minimumFreeMiB:985},{peakSystemPagesInputPerSecond:2718},{peakSystemPagesInputPerSecond:2718}]);
  await api.main(['wait',row.id,'0'],db);
  assert.deepEqual(log.at(-1).testEnvironment,view.testEnvironment);
});

test('case load distinguishes script exit, restoration and the next overlapping grant under pressure',async t=>{
  const {api,db,log,run,suite,runtime}=retryFixture(t);
  const clock=Date.now();
  let now=clock,free=5100,next,other,finished=false;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(process.getBuiltinModule('node:os'),'freemem',()=>free*MiB);
  t.mock.method(process,'availableMemory',()=>6000*MiB);
  const inspect=runtime.inspectEditors;
  runtime.inspectEditors=async(...args)=>{
    if(finished){now=clock+4500;free=2410;}
    return inspect(...args);
  };
  const row=await run(suite,publish=>{
    now+=1000;
    free=4200;
    publish('alpha',true);
    other=db.create({kind:'compile',mask:2,who:'independent',token,version:null});
    next=db.create({kind:'migration',mask:3,who:'private-writer',token,version:null});
    now+=1000;
    free=2215;
    publish('beta',true);
    now+=500;
    free=2300;
    finished=true;
    return {code:0};
  });
  assert.equal(row.state,'succeeded',row.reason);
  const read=async()=>{
    await api.main(['cases',row.id,'--load','alpha'],db);
    return log.at(-1).load.memory;
  };
  const before=await read();
  assert.equal(before.armed.availableMiB,5100);
  assert.equal(before.caseSamples,2);
  assert.equal(before.lowSamples,1);
  assert.equal(before.minimumCaseMiB,2215);
  assert.deepEqual(before.lastCase,{at:clock+2000,availableMiB:2215});
  assert.deepEqual(before.scriptExit,{at:clock+2500,availableMiB:2300});
  assert.deepEqual(before.released,{at:clock+4500,availableMiB:2410});
  assert.equal(before.nextAdmission,undefined);
  now+=1000;
  assert.ok(db.register(other,token)&&db.claim(other,token)&&db.start(other,token,null));
  assert.equal((await read()).nextAdmission,undefined);
  now+=31000;
  free=2452;
  db.complete(other,'succeeded',{code:0});
  assert.ok(db.register(next,token)&&db.claim(next,token)&&db.seal(next,token));
  assert.ok(db.beginListener(next,token,{side:'right',pid:5,scene:'Assets/Test.unity'}));
  db.db.exec('PRAGMA query_only=ON');
  const view=await read();
  assert.deepEqual(view.nextAdmission,{seq:db.read(next).seq,kind:'migration',editors:'both',
    submittedBeforeRelease:true,gapMs:32000,at:now,availableMiB:2452});
  assert.doesNotMatch(JSON.stringify(view),/private-writer|independent|Test\.unity|alpha|beta/);
});

test('case memory leaves missing counters and unknown exit times absent on interrupted or older tickets',async t=>{
  const {api,db,log,run,suite}=retryFixture(t);
  t.mock.method(process,'availableMemory',()=>{throw Error('counter offline');});
  const row=await run(suite,publish=>{
    publish('alpha',true);
    return {interrupted:true,code:null};
  });
  assert.equal(row.state,'review');
  const read=async()=>{
    await api.main(['cases',row.id,'--load'],db);
    return log.at(-1).load.memory;
  };
  const first=await read();
  assert.equal(first.caseSamples,0);
  assert.equal(first.minimumCaseMiB,null);
  assert.equal(first.armed.availableMiB,null);
  assert.equal(first.scriptExit,null);
  assert.equal(first.released,null);
  db.db.exec('DROP TABLE queue_memory; PRAGMA query_only=ON');
  const old=await read();
  assert.equal(old.caseSamples,0);
  assert.equal(old.released,undefined);
});

test('case load separates submission, first report and restoration without double-counting independent reservations',async t=>{
  const {db,api,log,fail}=retryFixture(t);
  const added=[];
  for(const who of ['A','B','C']){
    const id=startBatch(db,'compile',who==='B'?2:1,who);
    db.complete(id,'succeeded',{code:0});
    added.push(id);
  }
  const row=await fail();
  const set=(id,start,end)=>db.sql('UPDATE jobs SET created=?,started=?,finished=? WHERE id=?').run(start-100,start,end,id);
  set(added[0],90,145);
  set(added[1],140,170);
  set(added[2],180,195);
  set(row.id,200,350);
  for(const [name,ms] of [['alpha',220],['beta',250],['gamma',330]])
    db.sql('UPDATE test_cases SET observed=? WHERE id=? AND name=?').run(ms,row.id,name);
  await api.main(['cases',row.id,'--load','beta'],db);
  const {timing,observations}=log.at(-1).load;
  assert.deepEqual(timing,{submittedToStartMs:100,startToFinishMs:150,startToFirstReportMs:20,lastReportToFinishMs:20,
    beforeStart:{priorReservations:[
      {seq:1,kind:'compile',editors:'left',overlapMs:45},
      {seq:2,kind:'compile',editors:'right',overlapMs:30},
      {seq:3,kind:'compile',editors:'left',overlapMs:15}],
      coveredMs:85,uncoveredMs:15},
    longestGaps:[{from:'beta',to:'gamma',ms:80},{from:'alpha',to:'beta',ms:30}]});
  assert.deepEqual(observations.map(r=>r.key),['beta']);
  assert.deepEqual(observations[0].retainedInterval.reservations,[]);
});

test('case load keeps different wait details and incomplete stderr evidence separate from exact matches',async t=>{
  const {run,fail,review,suite,wait,change}=retryFixture(t);
  const exact=await fail();
  const earlier=await run(suite,publish=>{
    publish('beta',false);
    return {code:1,output:'Running beta',errors:'beta '+wait(224).replace('detail=12','detail=4')+' private'};
  });
  await run(suite,publish=>{
    publish('beta',false);
    return {code:1,errors:'beta '+wait(205).replace('resource=0','resource=2')};
  });
  change();
  const row=await fail();
  const result=await review(row.id);
  const [w]=result.forcedWaits;
  assert.deepEqual(w.related,[{seq:exact.seq,key:'beta',elapsedMs:201,request:'1',sameLoad:false}]);
  assert.deepEqual(w.otherDetails,[{seq:earlier.seq,key:'beta',elapsedMs:224,request:'1',detail:'4',
    evidence:'diagnostic-stderr',sameLoad:null}]);
  assert.deepEqual(result.retryKeys,['beta']);
  assert.doesNotMatch(JSON.stringify(result),/private/);
  assert.equal((await review(earlier.id)).retryKeys,undefined);
});

test('case load separates pending work from overlap and reports the actual follow-latest scope',async t=>{
  const {api,db,log,run,suite}=retryFixture(t);
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const prior=startBatch(db,'compile',3,'previous');
  db.complete(prior,'succeeded',{code:0});
  now+=100;
  const row=await run(suite,publish=>{
    const blocked=db.create({kind:'compile',mask:1,token,who:'other',version:null});
    assert.ok(db.register(blocked,token));
    assert.ok(!db.claim(blocked,token));
    now+=100;
    publish('alpha',true);
    now+=100;
    const concurrent=startBatch(db,'compile',2,'independent');
    db.sql('INSERT INTO test_preparations(id,began,ended) VALUES(?,?,?)').run(blocked,now,now+20);
    db.admitOffline(0,1,256,1024**3);
    now+=100;
    publish('beta',false);
    now+=100;
    db.complete(concurrent,'succeeded',{code:0});
    db.cancel(blocked,'other');
    now+=100;
    publish('gamma',true);
    return {code:1,output:JSON.stringify({passed:false,reports:[
      {key:'alpha',passed:true},{key:'beta',passed:false},{key:'gamma',passed:true}]})};
  });
  db.sql('INSERT INTO verification_links(id,parent,seq,mask,versions) VALUES(?,?,?,?,?)')
    .run(row.id,prior,1,3,'{}');
  db.sql('INSERT INTO verification_policies(id,writers,allowed,files,adopted) VALUES(?,?,?,?,?)')
    .run(row.id,'[{"seq":1,"kind":"compile","mask":1}]',1,32,1);
  assert.equal(await api.main(['cases',row.id,'--load'],db),0);
  const {load,retryKeys}=log.at(-1);
  assert.deepEqual(retryKeys,['beta']);
  assert.equal(load.after.adoptedEditors,'left');
  assert.equal(load.after.exactEditors,'right');
  assert.equal(load.after.protectedFiles,32);
  assert.deepEqual(load.observations.map(r=>r.key),['beta']);
  const {sample,retainedInterval}=load.observations[0];
  assert.equal(retainedInterval.previousKey,'alpha');
  assert.deepEqual(retainedInterval.reservations,[4]);
  assert.deepEqual(retainedInterval.preparations,[3]);
  assert.deepEqual(sample.active.sort((a,b)=>a.seq-b.seq),[
    {seq:3,editors:'left',state:'queued',kind:'compile'},
    {seq:4,editors:'right',state:'running',kind:'compile'}]);
  assert.equal(sample.recentOfflineGrantMiB,256);
  assert.ok(sample.availableMiB>=0&&sample.runnerRssMiB>0);
  assert.ok(sample.sincePrevious.elapsedMs>=0&&Number.isFinite(sample.sincePrevious.runnerCpuMs));
  assert.equal(await api.main(['cases',row.id,'--load','gamma','alpha'],db),0);
  const list=log.at(-1).load.observations;
  assert.deepEqual(list.map(r=>r.key),['alpha','gamma']);
  assert.equal(list[0].sample.sincePrevious,null);
  assert.equal(list[1].retainedInterval.previousKey,'beta');
  assert.deepEqual(list[1].sample.active,[]);
});

test('case load leaves missing samples unknown, does not bridge processes or expose other tickets',async t=>{
  const {api,db,log,fail}=retryFixture(t);
  const row=await fail(),args=['cases',row.id,'--load'];
  for(const invalid of [['alpha','alpha'],['missing']])
    await assert.rejects(api.main([...args,...invalid],db),/already reported/);
  db.sql("UPDATE test_case_samples SET runner='other' WHERE name='alpha'").run();
  await api.main(args,db);
  assert.equal(log.at(-1).load.observations[0].sample.sincePrevious,null);
  db.db.exec('DROP TABLE test_case_samples');
  await api.main(args,db);
  const view=log.at(-1);
  assert.deepEqual(view.retryKeys,['beta']);
  assert.equal(view.load.observations[0].sample,null);
  db.sql("UPDATE jobs SET owner='other' WHERE id=?").run(row.id);
  await assert.rejects(api.main(args,db),/another conversation/);
});

test('case load tolerates unavailable resource counters and prunes samples with their verdicts',async t=>{
  const {api,db,log,run,suite}=retryFixture(t);
  const row=await run(suite,publish=>{
    const unavailable=t.mock.method(process,'availableMemory',()=>{throw Error('unavailable');});
    publish('alpha',true);
    unavailable.mock.restore();
    return {code:0};
  });
  assert.equal(row.state,'succeeded');
  await api.main(['cases',row.id,'--load'],db);
  assert.equal(log.at(-1).load.observations[0].sample.availableMiB,null);
  db.sql('DELETE FROM jobs WHERE id=?').run(row.id);
  assert.equal(db.sql('SELECT COUNT(*) AS n FROM test_case_samples').get().n,0);
  assert.equal(db.sql('SELECT COUNT(*) AS n FROM queue_memory').get().n,0);
});

for(const mode of ['same','new sources','new assemblies','new pid','lost proof','unexpected','missing','prior pruned'])
test('a case retry is a separate exact-load ticket: '+mode,async t=>{
  const {api,db,runtime,run,fail,review,args,change,log}=retryFixture(t);
  const prior=await fail();
  assert.equal(prior.state,'failed',prior.reason);
  const view=await review(prior.id);
  assert.deepEqual(view.retryKeys,['beta'],JSON.stringify(view));
  assert.equal(view.passed,2);
  assert.deepEqual(view.remaining,[]);
  const request=args(prior.id);
  await api.main(['plan','verify',...request],db);
  assert.deepEqual(log.at(-1).caseRetry,{seq:prior.seq,keys:['beta']});
  const spec=api.services.describe('verify',request);
  if(mode==='new sources')change();
  if(mode==='new assemblies')runtime.assemblies=()=>stamp('c');
  if(mode==='new pid')runtime.inspectEditors=async()=>[{...ready,side:'left',pid:99,scene:'Assets/Main.unity',dirty:false}];
  if(mode==='lost proof')runtime.manualRequested=()=>false;
  if(mode==='prior pruned')db.sql('DELETE FROM jobs WHERE id=?').run(prior.id);
  const sent=[];
  const row=await run(spec,(publish,task)=>{
    sent.push(task.args);
    if(mode!=='missing')publish('beta',true);
    if(mode==='unexpected')publish('alpha',true);
    return {code:0};
  });
  const dispatch=['same','missing','unexpected'].includes(mode);
  assert.deepEqual(sent,dispatch?[['fresh','beta']]:[],row.reason);
  assert.equal(row.state,mode==='same'?'succeeded':dispatch?'failed':'stale',row.reason);
  if(dispatch)assert.deepEqual(api.info(db,row).caseRetry,{seq:prior.seq,keys:['beta']});
  if(mode!=='prior pruned')assert.equal(db.read(prior.id).state,'failed');
});

test('case retry refuses mismatched selections, global failures, invalid receipts and other owners',async t=>{
  const {api,db,fail,review,args}=retryFixture(t);
  const {id}=await fail(),request=args(id);
  for(const change of [
    {6:'alpha'},{0:'both'},{4:request[4].replace('Suite','Different')},{5:'gamma'}
  ])await assert.rejects(api.main(['submit','verify',...Object.assign([...request],change)],db),/retryKeys|same registered/);
  assert.throws(()=>api.services.describe('verify',['left','--retry-cases',id,'--follow-latest',id,...request.slice(3)]));
  assert.equal(db.list().length,1);
  const text=db.result(id).output;
  for(const changed of [text.slice(40),text.replace('"beta"','"other"'),text.replace('"passed":true','"passed":false')]){
    db.sql('UPDATE jobs SET output=? WHERE id=?').run(changed,id);
    assert.equal((await review(id)).retryKeys,undefined);
  }
  db.sql("UPDATE jobs SET output=?,reason='Other evidence' WHERE id=?").run(text,id);
  assert.equal((await review(id)).retryKeys,undefined);
  db.sql("UPDATE jobs SET owner='another' WHERE id=?").run(id);
  await assert.rejects(review(id),/another conversation/);
  await assert.rejects(api.main(['submit','verify',...request],db),/another conversation/);
  assert.equal(api.info(db,db.read(id)).caseReview,undefined);
});

test('case review correlates a prefixed wait with an earlier case even when the new run is stale',async t=>{
  const {db,run,fail,review,suite,wait,change}=retryFixture(t);
  await fail();
  const foreign=await fail();
  db.sql("UPDATE jobs SET owner='another' WHERE id=?").run(foreign.id);
  const current=await run(suite,publish=>{
    publish('alpha',true);publish('movement',false);change();
    return {code:1,output:'Running another case',errors:'alpha '+wait(300)+'\nmovement '+JSON.stringify({error:wait(223),message:wait(223),data:'private'})};
  });
  const view=await review(current.id);
  assert.equal(view.state,'stale');
  assert.equal(view.retryKeys,undefined);
  assert.equal(view.remaining,undefined);
  assert.equal(view.waitEvidence,'diagnostic-stderr');
  assert.equal(view.forcedWaits.length,1);
  assert.equal(view.forcedWaits[0].key,'movement');
  assert.equal(view.forcedWaits[0].elapsedMs,223);
  assert.deepEqual(view.forcedWaits[0].related,[{seq:1,key:'beta',elapsedMs:201,request:'1',sameLoad:null}]);
  assert.doesNotMatch(JSON.stringify(view),/private/);
});

function contactFixture(t){
  const f=retryFixture(t),path='Assets/Diagnostics/Check.cs',contact='2'.repeat(16);
  const claim=()=>f.db.sql('INSERT INTO file_claims(side,name,path,owner,tag,expires) VALUES(?,?,?,?,?,?)')
    .run('left',path.toLowerCase(),path,contact,'independent',Date.now()+86400000);
  claim();
  const command=(id,...keys)=>['link-cases',id,'left',path,contact,...keys,'--verified'];
  const inbox=(who=contact,now)=>testNotices(f.db,['left'],who,now);
  return {...f,path,contact,claim,command,inbox};
}

test('reviewed case contacts link only the named participant and preserve the exact run and retry result',async t=>{
  const {api,db,review,suite,run,path,log,fail,command,inbox,contact}=contactFixture(t);
  const row=await fail(),{id}=row,verdict=db.result(id);
  const before=await review(id);
  assert.deepEqual(before.unmappedFailures,['beta']);
  assert.deepEqual(inbox(),[]);
  const link=command(id,'beta');
  await assert.rejects(api.main(link.slice(0,-1),db),/verified/);
  await assert.rejects(api.main(command(id,'alpha','beta'),db),/completed failures/);
  assert.equal(await api.main(link,db),0);
  assert.deepEqual(log.at(-1).linked,['beta']);
  const after=await review(id);
  assert.equal(after.unmappedFailures,undefined);
  assert.deepEqual(after.caseContacts,[{key:'beta',side:'left',path,contact}]);
  assert.deepEqual(after.retryKeys,before.retryKeys);
  assert.deepEqual(db.read(id),row);
  assert.deepEqual(db.result(id),verdict);
  assert.deepEqual(inbox('other'),[]);
  assert.deepEqual(testNotices(db,['right'],contact),[]);
  assert.equal(inbox(api.owner)[0].ranByMe,true);
  assert.deepEqual(inbox()[0],{seq:row.seq,state:'failed',ranByMe:false,mine:true,kind:'case',
    association:'runner-reviewed',linkedAt:inbox()[0].linkedAt,entry:'Tools/Suite.mjs',key:'beta',files:[{side:'left',path,contacts:[contact]}]});
  assert.doesNotMatch(JSON.stringify(inbox()),/ForcedWait|alpha|gamma|Running Suite/);
  assert.deepEqual(inbox(contact,Date.now()+86400001),[]);
  await assert.rejects(api.main(link,db),/already set/);
  await api.main(['link-cases',id,'--remove','beta','--verified'],db);
  assert.deepEqual(inbox(),[]);
  await api.main(link,db);
  const next=await run(suite,publish=>{
    publish('beta',true);
    assert.equal(inbox().length,1);
    return {code:0,output:'ok'};
  });
  assert.equal(next.state,'succeeded',next.reason);
  assert.deepEqual(inbox(),[]);
});

test('reviewed case contacts wake an active watch once without making the next wait spin',async t=>{
  const {api,db,command,fail,log}=contactFixture(t);
  const {id}=await fail(),link=command(id,'beta');
  db.sql('UPDATE file_claims SET owner=?').run(api.owner);
  link[4]=api.owner;
  db.create({kind:'compile',mask:1,token,version:null});
  const waiting=api.main(['reviews','watch','--mine','3'],db);
  await api.main(link,db);
  assert.equal(await waiting,3);
  assert.equal(log.at(-1).waitReason,'case-contact');
  assert.equal(log.at(-1).testNotices[0].key,'beta');
  await api.main(['reviews','watch','--mine','0'],db);
  assert.equal(log.at(-1).waitReason,'timeout');
  assert.equal(log.at(-1).testNotices[0].key,'beta');
});

for(const cause of ['owner','scope','path','tag','claim','replacement','stage','stale','inconsistent','expired']){
  test('reviewed case contacts refuse or withdraw a mismatched '+cause,async t=>{
    const {api,db,suite,command,inbox,claim,fail}=contactFixture(t);
    if(cause==='stage')suite.casePlan.cases.beta=[{side:'left',path:'Assets/Other.cs',stage:'unrelated'}];
    const {id}=await fail(),link=command(id,'beta');
    if(['tag','replacement'].includes(cause)){
      await api.main(link,db);
      if(cause==='tag')db.sql("UPDATE file_claims SET tag='different'").run();
      else{db.sql('DELETE FROM file_claims').run();claim();}
    }else{
      if(cause==='owner')db.sql("UPDATE jobs SET owner='other' WHERE id=?").run(id);
      if(cause==='scope')link[2]='right';
      if(cause==='path')link[3]='Assets/../Check.cs';
      if(cause==='claim')link[4]='1'.repeat(16);
      if(cause==='stale')db.sql("UPDATE jobs SET state='stale' WHERE id=?").run(id);
      if(cause==='inconsistent')db.sql("UPDATE jobs SET output='bad' WHERE id=?").run(id);
      if(cause==='expired')db.sql("UPDATE test_cases SET observed=0 WHERE id=?").run(id);
      await assert.rejects(api.main(link,db),/case|registration|conversation|failures/i);
    }
    assert.deepEqual(inbox(),[]);
  });
}

function caseStackFixture(t){
  const {api,db,projects}=fixture(t,true),run='run-'+'1'.repeat(32);
  const id=db.create({kind:'script',mask:3,token,version:null,args:[run]});
  const source='Assets/Editor/Cases.cs',dependency='Assets/Runtime/Geometry.cs';
  const plan=casePlan('Suite.mjs',{beam:{stage:'check',sources:{left:[source]}},
    next:{sources:{left:[source]}}},projects,{left:1,right:2},3);
  assert.ok(db.register(id,token)&&db.claim(id,token)&&db.seal(id,token)&&db.start(id,token,'revision'));
  db.armTest(id,token,null,{casePlan:plan,binding:api.Queue.projectBinding});
  const claim=(side,file,owner)=>db.sql('INSERT INTO file_claims(side,name,path,owner,tag,expires) VALUES(?,?,?,?,?,?)')
    .run(side,file.toLowerCase(),file,owner,'test',Date.now()+60000);
  claim('left',source,'fixture');
  claim('left',dependency,'writer');
  claim('right',dependency,'other');
  const report=(key='beam',extras={},passed=false)=>api.reportCase(key,passed,{stage:'check',...extras},db,id,token);
  const inbox=who=>testNotices(db,['left','right'],who);
  const results=()=>api.info(db,db.read(id)).caseResults;
  const stack='System.IndexOutOfRangeException: private detail at Assets/Fake.cs:7\r\n'+
    '  at Simulation.Body.Measure (int privateArgument) [0x004] in '+path.join(projects.left,dependency)+':81 \r\n'+
    '  at Checks.Suite.Bend () in Assets/Editor/Cases.cs:line 22\r\n'+
    '  at Unity.Internal.Method () in Packages/Something/File.cs:90\r\n'+
    '  at Elsewhere.Other () in '+path.join(projects.right,dependency)+':1';
  return {api,db,projects,run,id,claim,source,dependency,stack,report,inbox,results};
}

test('case stack keeps only the first project trace and routes its origin to live claims',async t=>{
  const {api,db,id,dependency,stack,report,inbox,results}=caseStackFixture(t);
  const detail={side:'left',firstException:stack};
  assert.throws(()=>api.reportCase('beam',false,detail,db,id,'wrong'),/settled case/);
  db.native(id,token,true);
  assert.throws(()=>report('beam',detail),/settled case/);
  db.native(id,token,false);
  const log=[];
  t.mock.method(console,'log',s=>log.push(JSON.parse(s)));
  db.sql("UPDATE file_claims SET owner=? WHERE owner='writer'").run(api.owner);
  const waiting=api.main(['reviews','watch','--mine','3'],db);
  const watching=api.main(['files','watch','3'],db);
  report('beam',detail);
  assert.throws(()=>report('beam',{...detail,firstException:'changed'}),/Duplicate/);
  report('next',detail,true);
  assert.deepEqual(await Promise.all([waiting,watching]),[3,3]);
  assert.deepEqual(log.map(value=>value.waitReason),['case-contact','case-contact']);
  const origin={side:'left',path:dependency,line:81};
  assert.deepEqual(log.at(-1).testNotices[0].firstFrame,origin);
  await api.main(['reviews','watch','--mine','0'],db);
  assert.equal(log.at(-1).waitReason,'timeout');
  assert.equal(log.at(-1).testNotices[0].mine,true);
  const captured=results()[0].firstException;
  assert.deepEqual(captured,{side:'left',type:'System.IndexOutOfRangeException',frames:[
    {path:dependency,line:81,method:'Simulation.Body.Measure'},
    {path:'Assets/Editor/Cases.cs',line:22,method:'Checks.Suite.Bend'}]});
  assert.deepEqual(results()[1],{key:'next',passed:true});
  await api.main(['cases',id],db);
  assert.deepEqual(log.at(-1).firstExceptions,[{key:'beam',...captured}]);
  assert.equal(api.info(db,{...db.read(id),owner:'another'}).caseResults,undefined);
  db.sql("UPDATE file_claims SET owner='new' WHERE owner=?").run(api.owner);
  const [notice]=inbox('new');
  assert.equal(notice.mine,true);
  assert.deepEqual(notice.firstFrame,origin);
  assert.equal(inbox('fixture')[0].firstFrame,undefined);
  assert.equal(inbox('other')[0].mine,false);
  assert.doesNotMatch(JSON.stringify(inbox('other')),/Geometry|Simulation|IndexOutOfRange/);
  assert.doesNotMatch(JSON.stringify(notice),/Simulation|IndexOutOfRange|Bend|private/);
  assert.doesNotMatch(JSON.stringify(results()),/Fake|private|Packages|Elsewhere|second-project|single-project/);
  db.sql("UPDATE file_claims SET expires=0 WHERE owner='new'").run();
  assert.equal(inbox('new')[0].mine,false);
  assert.equal(inbox('new')[0].firstFrame,undefined);
});

test('an assertion shows its caller line only to contacts for the exact same source',t=>{
  const {report,dependency,inbox}=caseStackFixture(t);
  const firstException='  at Assert.Require () in '+dependency+':29\n  at Checks.Case () in '+dependency+':46\n'+
    '  at Tools.Entry () in Assets/Other.cs:91';
  report('beam',{side:'left',firstException});
  assert.deepEqual(inbox('writer')[0].firstFrame,{side:'left',path:dependency,line:29,callerLine:46});
  for(const owner of ['fixture','other','stranger']){
    const [notice]=inbox(owner);
    assert.equal(notice.firstFrame,undefined);
    assert.doesNotMatch(JSON.stringify(notice),/Geometry|callerLine|Checks|Require|Other\.cs/);
  }
  report('next',{side:'left',firstException:'  at Assert.Require () in '+dependency+':29\n'+
    '  at Other.Case () in Assets/Other.cs:77\n  at Checks.Case () in '+dependency+':46'});
  const [latest]=inbox('writer');
  assert.deepEqual(latest.firstFrame,{side:'left',path:dependency,line:29});
});

test('case stack respects phase, side, unregistered cases, retained roles and legacy readers',t=>{
  const {api,db,id,report,stack,results,inbox}=caseStackFixture(t);
  const detail={side:'left',firstException:stack};
  report('beam',{...detail,stage:'another'});
  report('unregistered',detail);
  assert.equal(results()[0].firstException.frames.length,2);
  assert.deepEqual(inbox('writer'),[]);
  report('next',{...detail,side:'right'});
  assert.equal(inbox('other')[0].mine,false);
  assert.equal(inbox('other')[0].firstFrame,undefined);
  db.sql('UPDATE jobs SET mask=2 WHERE id=?').run(id);
  report('released',detail);
  assert.equal(results().at(-1).firstException,undefined);
  db.db.exec('DROP TABLE test_case_stacks; PRAGMA query_only=ON');
  assert.equal(api.info(db,db.read(id)).caseResults.length,4);
  assert.equal(inbox('fixture')[0].stackMissing,'not-captured');
});

function mockFailedReport(t,db,file,body,mode){
  const fd=79797;
  let reads=0,closed=0,original;
  const mock=(obj,fn,needle,replacement)=>{
    const real=obj[fn];
    real.mock?.restore();
    t.mock.method(obj,fn,(arg,...args)=>arg===needle?replacement(...args):real(arg,...args));
  };
  mock(fs.realpathSync,'native',file,()=>file);
  mock(fs,'lstatSync',file,()=>original);
  mock(fs,'openSync',file,()=>fd);
  mock(fs,'fstatSync',fd,()=>reads&&mode==='replaced'?{...original,ino:11n}:original);
  mock(fs,'closeSync',fd,()=>closed++);
  mock(fs,'readSync',fd,buffer=>{
    assert.equal(db.db.isTransaction,false);
    reads++;
    return body.copy(buffer)-(mode==='short'?1:0);
  });
  function publish(){
    const now=BigInt(Date.now());
    original={size:mode==='oversized'?8388609n:mode==='large'?1048577n:BigInt(body.length),nlink:mode==='linked'?2n:1n,isFile:()=>true,
      dev:10n,ino:9n,birthtimeMs:mode==='old'?0n:now,mtimeMs:mode==='late write'?now+60000n:now};
  }
  return {publish,get reads(){return reads;},get closed(){return closed;}};
}

const closeWait={index:51,stage:'runtime-wait',waits:1,error:
  '[ForcedWait] Example.Storage.Transaction.Complete (Transaction.cs:180) waited for task awaiter, '+
  'elapsedMs=209.8725, ticks=2098725, frequency=10000000, request=0, detail=0, resource=0, thread=1'};
const closeObservation={caseIndex:51,stage:'runtime-wait',waitCount:1,site:'Example.Storage.Transaction.Complete',
  sourceFile:'Transaction.cs',line:180,operation:'task awaiter',elapsedMs:209.8725,request:'0',detail:'0',resource:'0',thread:'1'};

test('only a matching failed case retains a structured runtime wait in status and review',async t=>{
  const {api,db,run,review,suite}=retryFixture(t);
  const message=JSON.stringify([{stage:'cleanup',error:'private'},closeWait]);
  const row=await run(suite,publish=>{
    const reports=[{key:'alpha',passed:true,error:message},{key:'beta',passed:false,error:message},
      {key:'gamma',passed:false,error:'Disconnected'}];
    for(const r of reports)publish(r.key,r.passed);
    return {code:1,output:JSON.stringify({passed:false,reports})};
  });
  const info=()=>api.info(db,row).caseResults;
  assert.deepEqual(info().map(r=>r.runtimeWait),[undefined,closeObservation,undefined]);
  assert.equal(api.info(db,{...row,owner:'foreign'}).caseResults,undefined);
  const result=await review(row.id);
  assert.deepEqual(result.forcedWaits,[{key:'beta',...closeObservation}]);
  assert.deepEqual(result.retryKeys,['beta','gamma']);
  assert.doesNotMatch(JSON.stringify(result),/private|Disconnected/);
  db.sql("UPDATE jobs SET output=replace(output,'beta','wrong') WHERE id=?").run(row.id);
  assert.ok(info().every(r=>!r.runtimeWait));
});

for(const mode of ['ok','wrong stage','bad count','clipped','quoted','bad index','missing count','multiple'])
test('runtime wait lookup validates a bounded failed case report: '+mode,async t=>{
  const {api,db,run,log,suite}=retryFixture(t);
  const root=path.resolve('single-project-fixture'),runId='run-'+'d'.repeat(32);
  const file=path.join(root,'Logs','Verification',runId,'checks','beta.json');
  const failure={...closeWait};
  if(mode==='wrong stage')failure.stage='unrelated';
  if(mode==='bad count')failure.waits=0;
  if(mode==='missing count')delete failure.waits;
  if(mode==='clipped')failure.error=failure.error.slice(0,-1);
  if(mode==='quoted')failure.error='private '+failure.error;
  if(mode==='bad index')failure.index='private';
  const body=Buffer.from(JSON.stringify({passed:false,failures:mode==='multiple'?[failure,closeWait]:[failure]}));
  const observed=mockFailedReport(t,db,file,body,mode);
  const row=await run(suite,publish=>{
    observed.publish();
    publish('beta',false);
    return {code:1,output:JSON.stringify({passed:false,reports:[{key:'beta',passed:false,error:'private'}]})};
  });
  db.sql('INSERT INTO job_runs VALUES(?,?)').run(row.id,runId);
  const inspect=()=>api.main(['cases',row.id,'--wait-report','left','checks','beta'],db);
  if(mode==='ok'){
    assert.equal(await inspect(),0);
    assert.deepEqual(log.at(-1).wait,closeObservation);
  }else await assert.rejects(inspect(),/No complete wait/);
  assert.equal(observed.reads,1);
  assert.equal(observed.closed,1);
});

const mixedWait=ms=>'[ForcedWait] Example.Prepare waited for capture admission '+
  '(mixed initial owners; detail is the Example.WriteBlock bit mask), elapsedMs='+ms+
  ', ticks='+Math.round(ms*10000)+', frequency=10000000, request=120, detail=20, resource=0, thread=1';

test('case review keeps a mixed initial mask separate from other details and an independent exception',async t=>{
  const {run,fail,review,suite}=retryFixture(t);
  const earlier=await fail();
  const row=await run(suite,publish=>{
    const reports=[
      {key:'alpha',passed:true,forcedWait:mixedWait(260)},
      {key:'beta',passed:false,error:mixedWait(246.1833),forcedWait:mixedWait(246.1833)},
      {key:'gamma',passed:false,error:'TimeoutException: private',forcedWait:mixedWait(214.3644)}];
    for(const r of reports)publish(r.key,r.passed);
    return {code:1,output:JSON.stringify({passed:false,reports})};
  });
  const view=await review(row.id);
  assert.deepEqual(view.forcedWaits.map(w=>[w.key,w.elapsedMs,w.thread,w.detail,w.mixedInitialOwners]),
    [['beta',246.1833,'1','20',true],['gamma',214.3644,'1','20',true]]);
  assert.equal(view.forcedWaits[1].source,'forcedWait');
  assert.ok(view.forcedWaits.every(w=>!w.related&&w.otherDetails[0].seq===earlier.seq));
  assert.deepEqual(view.retryKeys,['beta','gamma']);
  assert.doesNotMatch(JSON.stringify(view),/private|Example\.WriteBlock/);
});

for(const mode of ['ok','full-size','oversized','linked','replaced','old','late write','malformed','clipped','unrelated',
  'passing report','passing case','other owner','other role','wrong folder','two runs','reused run','unconfirmed'])
test('case wait report reads one bounded failure outside the queue snapshot: '+mode,async t=>{
  const {api,db,run,review,log,suite}=retryFixture(t);
  const root=path.resolve('single-project-fixture'),dir='checks',runId='run-'+'a'.repeat(32);
  const file=path.join(root,'Logs','Verification',runId,dir,'beta.json');
  const marker=mixedWait(214.3644);
  const body=Buffer.from(mode==='malformed'?'{invalid':JSON.stringify({passed:mode==='passing report',
    forcedWait:mode==='clipped'?marker.slice(0,-1):mode==='unrelated'?marker.replace('mixed initial owners','private'):marker,
    note:mode==='full-size'?'x'.repeat(2*1024*1024):'private'}));
  const c=mockFailedReport(t,db,file,body,mode);
  const row=await run(suite,publish=>{
    c.publish();
    publish('alpha',true);publish('beta',false);
    return {code:1,output:JSON.stringify({passed:false,reports:[{key:'alpha',passed:true},
      {key:'beta',passed:false,error:'TimeoutException'}]})};
  });
  const before=await review(row.id);
  assert.equal(before.forcedWaits,undefined);
  db.sql('INSERT INTO job_runs VALUES(?,?)').run(row.id,runId);
  if(mode==='other owner')db.sql("UPDATE jobs SET owner='different' WHERE id=?").run(row.id);
  if(mode==='two runs')db.sql('INSERT INTO job_runs VALUES(?,?)').run(row.id,'run-'+'b'.repeat(32));
  if(mode==='reused run')db.sql('INSERT INTO job_runs VALUES(?,?)').run(db.create({kind:'script',token,mask:1,version:null}),runId);
  if(mode==='unconfirmed')db.sql("UPDATE jobs SET state='review' WHERE id=?").run(row.id);
  const args=['cases',row.id,'--wait-report',mode==='other role'?'right':'left',mode==='wrong folder'?'../checks':dir,
    mode==='passing case'?'alpha':'beta'];
  const writes=()=>db.sql('SELECT total_changes() AS n').get().n;
  const count=writes();
  if(mode==='ok'||mode==='full-size'){
    assert.equal(await api.main(args,db),0);
    assert.deepEqual(log.at(-1),{seq:row.seq,side:'left',key:'beta',source:'failed-case-report',
      wait:{site:'Example.Prepare',operation:'capture admission',elapsedMs:214.3644,request:'120',detail:'20',
        resource:'0',thread:'1',mixedInitialOwners:true}});
    assert.deepEqual(await review(row.id),before);
  }else await assert.rejects(api.main(args,db),/No complete wait|Requires one original run|another conversation|Use cases/);
  assert.equal(writes(),count);
  assert.equal(c.reads,['ok','full-size','replaced','malformed','clipped','unrelated','passing report'].includes(mode)?1:0);
  assert.equal(c.closed,c.reads);
});

for(const mode of ['receipt','wrapped','message only','large','late write','old','short','replaced','linked','foreign',
  'different run','different case','other ticket','different result','malformed','passing report','passing case',
  'subsequent call','boundary','unsettled','no dispatch','unbound case'])
test('case stack reads only the matching failed native receipt: '+mode,async t=>{
  const {api,db,id,run,projects,stack,report,results,inbox}=caseStackFixture(t);
  const owner=mode==='foreign'?path.resolve('foreign'):projects.left;
  const file=path.join(owner,'Logs','Verification',mode==='different run'?'run-'+'2'.repeat(32):run,
    'report',mode==='different case'?'next.json':mode==='unbound case'?'unknown.json':'beam.json');
  const body=Buffer.from(mode==='malformed'?'{broken':JSON.stringify({passed:mode==='passing report',
    failures:[mode==='message only'?'bending Index was outside the bounds':'bending '+stack,{error:'private'}]}));
  const receipt=mockFailedReport(t,db,file,body,mode);
  const dispatch=async()=>{
    receipt.publish();
    const result={passed:mode==='different result',reportPath:file};
    return mode==='wrapped'?{toolName:'fixture',result}:result;
  };
  if(mode==='other ticket')db.sql('UPDATE job_runs SET run=? WHERE id=?').run('another',id);
  if(mode==='unsettled'){
    await assert.rejects(api.nativeJob(async()=>{throw Error('missing receipt');},db,id,token),/missing receipt/);
    assert.equal(db.read(id).requested,'native');
    assert.throws(()=>report(),/settled case/);
    assert.equal(receipt.reads,0);
    return;
  }
  if(mode!=='no dispatch')await api.nativeJob(dispatch,db,id,token);
  if(mode==='subsequent call')await api.nativeJob(async()=>true,db,id,token);
  if(mode==='boundary')api.testBoundary(undefined,db,id,token);
  report(mode==='unbound case'?'unknown':'beam',{},mode==='passing case');
  const [first]=results();
  assert.equal(first.passed,mode==='passing case');
  if(['receipt','wrapped'].includes(mode)){
    assert.equal(first.firstException.frames.length,2);
    assert.equal(inbox('writer')[0].firstFrame.line,81);
  }else if(mode==='message only'){
    assert.equal(first.firstException.missing,'no-project-frames');
    assert.equal(inbox('fixture')[0].stackMissing,'no-project-frames');
    assert.equal(inbox('writer')[0].mine,false);
  }else assert.equal(first.firstException,undefined);
  assert.equal(receipt.reads,['receipt','wrapped','message only','malformed','passing report','short','replaced'].includes(mode)?1:0);
  assert.equal(receipt.closed,receipt.reads);
  report('next');
  assert.equal(results()[1].firstException,undefined);
});

test('registered failures reach current contacts while independent cases continue and keep their own verdicts',async t=>{
  const {api,db,create,runtime,root}=fixture(t);
  const source='Assets/Scripts/Fixture.cs';
  const plan=casePlan('Suite.mjs',{pane:{stage:'thin',sources:{project:[source]}},
    other:{sources:{project:['Assets/A.cs']}}},{project:root},{project:1},1);
  const publish=(name,pass,store,id,proof,stage='thin')=>api.reportCase(name,pass,{stage},store,id,proof);
  const spec={kind:'script',mask:1,test:true,casePlan:plan};
  const id=create('script'),reader=create('edit','neighbor');
  db.sql('INSERT INTO file_claims(side,name,path,owner,tag,expires) VALUES(?,?,?,?,?,?)')
    .run('project',source.toLowerCase(),source,'neighbor','fixture',Date.now()+100000);
  const inbox=who=>testNotices(db,['project'],who);
  runtime.execute=async()=>{
    assert.throws(()=>publish('pane',false,db,id,'invalid'),/settled case/);
    assert.throws(()=>publish('bad key',false,db,id,token),/case name/);
    db.native(id,token,true);
    assert.throws(()=>publish('pane',false,db,id,token),/settled case/);
    db.native(id,token,false);
    publish('pane',false,db,id,token);
    assert.throws(()=>publish('pane',true,db,id,token),/Duplicate/);
    const [notice]=inbox('neighbor');
    assert.equal(notice.key,'pane');
    assert.equal(notice.stage,'thin');
    assert.equal(notice.state,'running');
    assert.equal(notice.mine,true);
    assert.equal(inbox('third')[0].mine,false);
    assert.deepEqual(notice.files,[{side:'project',path:source,contacts:['neighbor']}]);
    publish('other',true,db,id,token);
    publish('private-check',false,db,id,token);
    assert.equal(db.blocker(db.read(reader)).id,id);
    return {code:0,output:'private-result'};
  };
  await api.work(db,id,token,spec,runtime);
  const row=db.read(id),info=api.info(db,row);
  assert.equal(row.state,'failed',row.reason);
  assert.equal(info.scriptExitCode,0);
  assert.deepEqual(info.caseResults,[{key:'pane',passed:false},{key:'other',passed:true},{key:'private-check',passed:false}]);
  assert.equal(api.info(db,{...row,owner:'third'}).caseResults,undefined);
  assert.throws(()=>publish('late',true,db,id,token),/settled case/);
  assert.equal(inbox('neighbor').length,1);
  const results=[];
  t.mock.method(console,'log',s=>results.push(JSON.parse(s)));
  await api.main(['notices','--tests','project'],db);
  assert.equal(results[0][0].files[0].contacts[0],'neighbor');
  assert.doesNotMatch(JSON.stringify(inbox('neighbor'))+row.reason+JSON.stringify(results),/private-/);
  await assert.rejects(api.main(['notices','--tests','unbound'],db),/scope/);
  db.sql("UPDATE file_claims SET owner='successor'").run();
  assert.equal(inbox('neighbor')[0].mine,false);
  assert.equal(inbox('successor')[0].mine,true);
  db.sql('UPDATE file_claims SET expires=0').run();
  assert.equal(inbox('successor')[0].mine,false);
  db.complete(reader,'cancelled',{code:130},['queued']);
  for(const key of ['elsewhere','other','pane']){
    const next=create('script');
    runtime.execute=async()=>{
      if(key==='elsewhere')publish('pane',false,db,next,token,'unrelated');
      else publish(key,true,db,next,token);
      assert.equal(inbox('successor').length,1); // a provisional pass never clears a failure
      return {code:0};
    };
    await api.work(db,next,token,spec,runtime);
    assert.equal(db.read(next).state,key==='elsewhere'?'failed':'succeeded');
    assert.equal(inbox('successor').length,key==='pane'?0:1);
  }
});

const generatedSource='Library/Bee/artifacts/1900b0aEDbg.dag/JobEntityGenerator/'+
  'Unity.Entities.SourceGen.JobEntityGenerator.JobEntityGenerator/Temp/GeneratedCode/Assembly-CSharp/Surface__JobEntity_83210.g.cs';
const nativeStack=(root,relative=generatedSource,method='Demo.Surface.Render.Execute')=>
  'System.ArgumentException: Private error detail.\r\n'+
  'This Exception was thrown from a job compiled with Burst, which has limited exception support.\r\n'+
  '0x00007ff90712903e (Unity) burst_abort\r\n'+
  '0x00007ff9175ea733 (bc12) Unity.Entities.ComponentLookup.get_Item (at D:/Tools/Library/PackageCache/Lookup.cs:273)\r\n'+
  '0x00007ff9175e9d16 (bc12) '+method+' (at '+root.replaceAll('\\','/')+'/'+relative+':29)\r\n'+
  '0x00007ff90710be5a (Unity) ExecuteJob\r\n\r\n';

for(const mode of ['generated','asset','duplicate','wrong type','other root','missing marker','missing abort',
  'mixed methods','old stack','other ticket','traversal','domain','native pending','exit zero'])
test('Burst job evidence stays inside the owning ticket and project: '+mode,async t=>{
  const {api,db,runtime,root,create}=fixture(t);
  const id=create('script'),source='Assets/Rendering/Surface.cs';
  let stack=nativeStack(mode==='other root'?root+'-other':root,
    mode==='asset'?source:mode==='traversal'?generatedSource.replace('Assembly-CSharp','..'):generatedSource,
    mode==='wrong type'?'Demo.Other.Render.Execute':undefined);
  if(mode==='missing marker')stack=stack.replace('compiled with Burst','reported elsewhere');
  if(mode==='missing abort')stack=stack.replace('burst_abort','other_job');
  const log=editorLog(t,'EditorCli.log',burstHeader+domainLog(root)+(mode==='old stack'?stack.repeat(12):''));
  db.sql('INSERT INTO file_claims(side,name,path,owner,tag,expires) VALUES(?,?,?,?,?,?)')
    .run('project',source.toLowerCase(),source,'renderer','render',Date.now()+60000);
  let tick;
  t.mock.method(globalThis,'setInterval',fn=>{tick=fn;return {unref(){}};});
  t.mock.method(globalThis,'clearInterval',()=>{tick=null;});
  const matched=['generated','asset','duplicate','wrong type','native pending','exit zero'].includes(mode);
  const routed=matched&&!['duplicate','wrong type'].includes(mode);
  runtime.revision=(_spec,shared)=>{
    shared?.sourceNames?.set(root,new Map([['surface.cs',mode==='duplicate'?null:source]]));
    return stamp();
  };
  runtime.execute=async(_spec,_id,_token,_child,budget)=>{
    const text=JSON.stringify(budget.guard);
    assert.doesNotMatch(text,/sourceNames|Surface\.cs/);
    api.testBoundary(text);
    if(mode==='other ticket'){
      log.append(stack.repeat(2));tick();api.testBoundary(text);
      return {code:0};
    }
    if(mode==='old stack')return {code:0};
    log.append(stack.repeat(2));tick();api.testBoundary(text);
    if(mode==='domain')log.append('Begin MonoManager ReloadAssembly\n');
    if(mode==='native pending')db.native(id,token,true);
    const third=mode==='mixed methods'?stack.replace('Render.Execute','Other.Execute'):stack.replace('175e9d16','17400000');
    log.append('unrelated output\n'+third.slice(0,-2));tick();api.testBoundary(text);
    log.append('\r\n');tick();
    if(matched&&mode!=='exit zero'){
      assert.throws(()=>api.testBoundary(text),{code:'repeated_editor_exception'});
      checkPlayRequest({arguments_json:'{"action":"stop"}'},text);
    }else if(!matched)api.testBoundary(text);
    return {code:0};
  };
  const spec={kind:'script',test:true,mask:1};
  await api.work(db,id,token,spec,runtime);
  const row=db.read(id);
  assert.equal(row.state,mode==='native pending'?'review':matched?'failed':'succeeded',row.reason);
  const info=api.info(db,row);
  if(mode==='other ticket'){
    const next=create('script');
    runtime.execute=async(_spec,_id,_token,_child,budget)=>{
      log.append(stack.repeat(2));tick();api.testBoundary(JSON.stringify(budget.guard));
      return {code:0};
    };
    await api.work(db,next,token,spec,runtime);
    assert.equal(db.read(next).state,'succeeded',db.read(next).reason);
    assert.equal(testNotices(db,['project'],'renderer').length,0);
  }
  if(!matched){assert.equal(info.repeatedExceptions,undefined);return;}
  const [finding]=info.repeatedExceptions;
  assert.equal(finding.burst,true);
  assert.equal(finding.count,3);
  assert.equal(finding.path,routed?source:generatedSource);
  assert.equal(finding.line,mode==='asset'?29:undefined);
  assert.equal(finding.generatedLine,mode==='asset'?undefined:29);
  assert.equal(finding.generatedPath,routed&&mode!=='asset'?generatedSource:undefined);
  const [notice]=testNotices(db,['project'],'renderer');
  assert.equal(notice.mine,routed);
  assert.equal(notice.burst,true);
  assert.doesNotMatch(JSON.stringify(notice),/Private|single-project-fixture|0x0000|sha256/);
  assert.doesNotMatch(row.reason,/undefined|Private/);
  if(mode!=='asset'&&mode!=='native pending'){
    assert.match(row.reason,/generated .*\.g\.cs:29/);
    assert.doesNotMatch(row.reason,/Surface\.cs:29/);
  }
  assert.equal(info.burst[0].state,'clear'); // no BC compiler diagnostic
});

const projectStack=root=>'InvalidOperationException: Deliver.Receiver uses unsafe Pointers which is not allowed. Private detail\r\n'+
  '  at Demo.Render.OnUpdate (string input) [0x00139] in '+path.join(root,'Assets/Drop.cs')+':93 \r\n\r\n';

for(const mode of ['matched','no opt in','other method','earlier case','queued','wrong job','Play','rotate','truncated',
    'external cancel','lost response','late success','draining','failed retirement','stale proof','different scope'])
test('cancel after IL only on a current dependent job with original cleanup proof: '+mode,async t=>{
  const {api,db,runtime,options,create,log,projects}=pairedPlay(t);
  t.mock.timers.enable({apis:['setInterval']});
  mockLstat(t,()=>({isDirectory:()=>true,isSymbolicLink:()=>false,isFile:()=>true}));
  const id=create(),client=createUnityCliClient({projectPath:projects.left,executablePath:'test',
    commandMode:'oneshot',spawnProcess:assert.fail});
  t.after(()=>client.close());
  const identity={jobId:'original',jobType:'case'},jobAccessToken='private';
  const polling={command:'vm_job_status',arguments:{job_id:identity.jobId,job_type:identity.jobType,
    job_access_token:jobAccessToken,agent_id:'cli'}};
  const commands=[],expected=['matched','lost response','late success','draining','failed retirement'].includes(mode);
  let snapshot,done=false,failure;
  t.mock.method(client,'command',async(name,args)=>{
    if(name==='vm_job_status'){
      assert.deepEqual(args,polling.arguments);
      return {...identity,...snapshot};
    }
    assert.equal(name,'vm_automation_call');
    if(args.command==='vm_auto_jobs_cancel'){
      commands.push(JSON.parse(args.arguments_json));
      if(mode==='lost response')throw Error('Disconnected');
      return {ok:true,result:{}};
    }
    return {ok:true,result:{...identity,jobAccessToken},polling};
  });
  runtime.execute=async(_spec,_id,_token,_child,budget)=>{
    const old=process.env.UNITY_QUEUE_TEST_INPUTS;
    try{
      const guard={mask:3,...budget.guard};
      api.testBoundary(JSON.stringify(guard),db,id,token);
      if(mode==='stale proof')guard.burst=guard.burst.map(item=>({...item,ticket:'another'}));
      if(mode==='different scope')guard.mask=1;
      process.env.UNITY_QUEUE_TEST_INPUTS=JSON.stringify(guard);
      if(mode==='earlier case')log.append(invalidWorkerIL);
      const op=api.nativeJob(async settled=>{
        if(mode!=='no opt in')settled.cancelOnInvalidIL({right:'Example.Sim.Clock:'+(mode==='other method'?'Stop':'Produce')});
        const p=(await client.automation(mode==='Play'?'vm_auto_editor_play_mode':'vm_pt_verify',mode==='Play'?{action:'exit'}:{runAsJob:true})).polling;
        if(mode!=='earlier case')log.append(invalidWorkerIL);
        t.mock.timers.tick(1000);
        assert.ok(api.info(db,db.read(id)).fatalExceptions);
        if(mode==='rotate')log.rotate();
        if(mode==='truncated')log.truncate();
        snapshot={status:mode==='queued'?'queued':'running',cancellationRequested:mode==='external cancel'};
        if(mode==='wrong job')snapshot.jobId='another';
        await client.poll(p);
        await client.poll(p);
        assert.equal(db.read(id).requested,'native');
        if(mode==='draining'){
          snapshot={status:'canceled',cleanupStatus:'running'};
          await client.poll(p);
          assert.equal(db.read(id).requested,'native');
        }
        snapshot={status:expected&&mode!=='late success'?'canceled':'succeeded',
          cleanupStatus:mode==='failed retirement'?'failed':'succeeded'};
        await client.poll(p);
      },db,id,token);
      if(mode==='wrong job')await assert.rejects(op,{code:'native_job_mismatch'});
      else if(mode==='failed retirement')await assert.rejects(op,{code:'native_cleanup_unconfirmed'});
      else if(expected)await assert.rejects(op,e=>e.code==='native_job_terminal'&&
        e.message.includes('confirmed '+snapshot.status)&&e.message.includes('Example.Sim.Clock:Produce'));
      else await op;
      assert.deepEqual(commands,expected?[{...identity,jobAccessToken,expectedProjectPath:projects.left}]:[]);
      assert.equal(db.read(id).requested,['wrong job','failed retirement'].includes(mode)?'native':null);
      done=true;
      return {code:1};
    }catch(error){failure=error;throw error;}
    finally{
      if(old===undefined)delete process.env.UNITY_QUEUE_TEST_INPUTS;
      else process.env.UNITY_QUEUE_TEST_INPUTS=old;
    }
  };
  await api.work(db,id,token,options,runtime);
  if(failure)throw failure;
  assert.ok(done,db.read(id).reason);
  assert.equal(db.read(id).state,['wrong job','failed retirement'].includes(mode)?'review':'failed');
});

test('worker IL survives review after a short script exits before the first timer sample',async t=>{
  const {api,db,runtime,options,create,log}=pairedPlay(t);
  const id=create();
  runtime.execute=async()=>{
    log.append(invalidWorkerIL);
    runtime.inspectEditors=async()=>{throw Error('Cannot confirm original host.');};
    return {code:1};
  };
  await api.work(db,id,token,options,runtime);
  const detail=api.info(db,db.read(id));
  assert.equal(detail.state,'review');
  assert.equal(detail.fatalExceptions[0].method,'Example.Sim.Clock:Produce');
  assert.equal(detail.repeatedExceptions,undefined);
});

function pairedPlay(t){
  const {api,db,runtime,projects}=fixture(t,true);
  const options={kind:'script',mask:3,test:true,allowHost:true,playMask:1,
    casePlan:{entry:'Test.mjs',cases:{}}};
  const create=(spec=options)=>db.create({...spec,token,version:null});
  const log=editorLog(t,'EditorCli.log',burstHeader.replace('Upm-4','Upm-5')+domainLog(projects.right));
  const host={...ready,side:'right',scene:'Assets/Server.unity',pid:5,playing:true,idleHost:true,dirty:false};
  runtime.inspectEditors=async()=>[{...ready,side:'left',scene:'Assets/Main.unity',dirty:false},host];
  runtime.revision=(_,shared)=>{
    if(shared)shared.metadata='c'.repeat(64);
    return stamp();
  };
  const stack=projectStack(projects.right);
  const warnings=[],messages=[];
  t.mock.method(console,'error',(...s)=>warnings.push(s.join(' ')));
  t.mock.method(console,'log',s=>messages.push(JSON.parse(s)));
  async function prior(){
    const id=create();
    await api.work(db,id,token,options,{...runtime,execute:async()=>{
      log.append(stack.repeat(3));
      return {code:0};
    }});
    assert.equal(db.read(id).state,'failed',db.read(id).reason);
    assert.ok(db.testEntry(id)?.signature);
    assert.equal(api.info(db,db.read(id)).repeatedExceptions[0].side,'right');
    db.sql("UPDATE jobs SET owner='peer' WHERE id=?").run(id);
    return id;
  }
  return {api,db,runtime,options,create,log,stack,warnings,messages,host,prior,projects};
}

for(const mode of ['first','prior stack','old stack','no boundary','other ticket','success','release','rotate','different stack','host in Edit'])
test('failed case pairs the first listener stack only within this owned boundary: '+mode,async t=>{
  const {api,db,runtime,options,create,log,stack,warnings,messages,host,prior}=pairedPlay(t);
  if(['prior stack','different stack'].includes(mode))await prior();
  if(mode==='host in Edit')host.playing=host.idleHost=false;
  const id=create(),report=(key,passed)=>api.reportCase(key,passed,{},db,id,token);
  const match=['first','prior stack','different stack'].includes(mode);
  let settled=false;
  runtime.execute=async(_spec,_id,_token,_child,budget)=>{
    const text=JSON.stringify(budget.guard);
    if(mode==='old stack')log.append(stack);
    if(mode!=='no boundary')api.testBoundary(text,db,mode==='other ticket'?'other':id,token);
    if(mode==='rotate')log.rotate();
    if(mode!=='old stack')log.append(mode==='different stack'?stack.replace('Private detail','other detail'):stack);
    if(mode==='release')db.sql('UPDATE jobs SET mask=1 WHERE id=?').run(id);
    report('network',mode==='success');
    if(mode==='release')db.sql('UPDATE jobs SET mask=3 WHERE id=?').run(id);
    report('no-second-boundary',false);
    const results=api.info(db,db.read(id)).caseResults;
    assert.equal(results[0].passed,mode==='success');
    const issue=results[0].listenerException;
    assert.equal(!!issue,match);
    assert.equal(results[1].listenerException,undefined);
    assert.equal(api.info(db,{...db.read(id),owner:'unrelated'}).caseResults,undefined);
    if(issue){
      assert.equal(issue.side,'right');
      assert.equal(issue.path,'Assets/Drop.cs');
      assert.equal(issue.line,93);
      assert.equal(issue.method,'Demo.Render.OnUpdate');
      assert.equal(issue.count,1);
      assert.deepEqual(issue.seenIn,mode==='prior stack'?[1]:[]);
      assert.equal(warnings.length,1);
      assert.match(warnings[0],/failed case network/);
      assert.doesNotMatch(JSON.stringify([results,warnings]),/Private detail|other detail|input|sha256|identity|fixture/);
    }
    settled=true;
    return {code:1};
  };
  await api.work(db,id,token,options,runtime);
  const row=db.read(id);
  assert.ok(settled,row.reason);
  assert.equal(row.state,'failed',row.reason);
  assert.equal(db.sql('SELECT count(*) AS n FROM test_case_listeners WHERE id=?').get(id).n,Number(match));
  assert.equal(api.info(db,row).repeatedExceptions,undefined);
  if(match){
    await api.main(['cases',id],db);
    assert.equal(messages.at(-1).listenerExceptions[0].key,'network');
  }
});

const invalidWorkerIL='InvalidProgramException: Invalid IL code in Example.Sim.Clock:Produce (): IL_0038: call      0x0a000311\r\n\r\n'+
  '  at System.Threading.ThreadHelper.ThreadStart_Context (System.Object state) [0x00014] in <'+'b'.repeat(32)+'>:0 \r\n'+
  '  at System.Threading.ExecutionContext.Run (System.Threading.ExecutionContext ctx) [0x0002b] in <'+'b'.repeat(32)+'>:0 \r\n'+
  '  at System.Threading.ThreadHelper.ThreadStart () [0x00008] in <'+'b'.repeat(32)+'>:0 \r\n'+
  'UnityEngine.Debug:LogException(Exception)\r\n'+
  'UnityEngine.<>c:<RegisterUECatcher>b__0_0(Object, UnhandledExceptionEventArgs) (at C:\\unity\\UnhandledExceptionHandler.bindings.cs:48)\r\n';

for(const mode of ['fatal','ambiguous','truncated','handled','different stack','earlier','escaped','wrong header','reset']){
  test('only a complete unhandled worker IL failure ends a case batch: '+mode,async t=>{
    const {api,db,runtime,options,create,log,projects}=pairedPlay(t);
    const first=create(),next=create(),source='Assets/Runtime/Clock.cs';
    const detected=['fatal','ambiguous'].includes(mode);
    const revise=runtime.revision;
    runtime.revision=(spec,shared)=>{
      shared?.sourceNames?.set(projects.right,new Map([['clock.cs',mode==='ambiguous'?null:source]]));
      return revise(spec,shared);
    };
    if(mode==='earlier')log.append(invalidWorkerIL);
    let done=false;
    runtime.execute=async(_spec,_id,_token,_child,budget)=>{
      const guard=JSON.stringify(budget.guard);
      api.testBoundary(guard,db,first,token);
      api.reportCase('earlier',true,{},db,first,token);
      api.testBoundary(guard,db,first,token);
      if(mode!=='earlier'){
        const text=mode==='handled'?invalidWorkerIL.replace('RegisterUECatcher','OtherHandler'):
          mode==='different stack'?invalidWorkerIL.replace('ThreadHelper.ThreadStart (','Example.ThreadStart ('):
          mode==='escaped'?'log: '+invalidWorkerIL:mode==='wrong header'?invalidWorkerIL.replace('IL_0038','bad'):
          mode==='reset'?invalidWorkerIL.replace('\r\n\r\n','\r\nBegin MonoManager ReloadAssembly\r\n'):invalidWorkerIL;
        log.append(text.slice(0,-1));
        if(mode!=='truncated')log.append('\n');
      }
      api.reportCase('entry',!detected,{},db,first,token);
      if(detected)assert.throws(()=>api.testBoundary(guard,db,first,token),e=>
        e.code==='fatal_editor_exception'&&/Example.Sim.Clock:Produce IL_0038/.test(e.message));
      else api.testBoundary(guard,db,first,token);
      done=true;
      return {code:0};
    };
    await api.work(db,first,token,options,runtime);
    const row=db.read(first),detail=api.info(db,row);
    assert.ok(done,row.reason);
    assert.equal(detail.caseResults[0].passed,true);
    assert.equal(!!detail.fatalExceptions,detected);
    if(!detected)return;
    assert.equal(row.state,'failed');
    assert.match(row.reason,/unhandled InvalidProgramException/);
    const [incident]=detail.fatalExceptions;
    assert.equal(incident.count,1);
    assert.equal(incident.path,mode==='ambiguous'?undefined:source);
    assert.equal(incident.line,undefined);
    assert.equal(detail.caseResults[1].listenerException.fatal,'invalid-il');
    const [risk]=api.info(db,db.read(next)).playRisks;
    assert.equal(risk.signal,'unhandled-il');
    assert.equal(risk.role,'listener');
    assert.equal(risk.ilOffset,'IL_0038');
    assert.doesNotMatch(JSON.stringify(risk),/UnhandledExceptionHandler|0x0a|ThreadStart|sha256/);
    let dispatched=false;
    runtime.execute=async()=>{dispatched=true;return {code:0};};
    await api.work(db,next,token,{...options,unlessRepeat:row.seq},runtime);
    assert.equal(dispatched,false);
    assert.equal(db.read(next).state,'stale');
    assert.match(db.read(next).reason,/Example.Sim.Clock:Produce IL_0038/);
  });
}

for(const mode of ['recent','same','other load','other suffix','absent peer','different field','other line','unrelated error',
  'no case','case passed','stale','review','expired','new writer','no listener','foreign binding','unknown signature',
  'corroborated','other observation','observation only','changed host']){
  test('an explicit failed case and paired Jobs rejections identify the shared load: '+mode,async t=>{
    const {api,db,runtime,options,create,log,stack,host,messages,projects}=pairedPlay(t);
    const first=create(),next=create();
    const peer=log.add('Editor.log',burstHeader+domainLog(projects.left));
    const local=projectStack(projects.left);
    let tick;
    t.mock.method(globalThis,'setInterval',fn=>{tick=fn;return {unref(){}};});
    t.mock.method(globalThis,'clearInterval',()=>{tick=null;});
    let reported=false;
    runtime.execute=async(_spec,_id,_token,_child,budget)=>{
      api.testBoundary(JSON.stringify(budget.guard),db,first,token);
      const message=text=>mode==='unrelated error'?text.replace('uses unsafe Pointers','is rejected'):text;
      log.append(message(stack));
      if(mode!=='absent peer')peer.append(message(mode==='different field'?local.replace('Receiver','Buffer'):
        mode==='other line'?local.replace(':93',':95'):local));
      tick();
      if(mode!=='no case')api.reportCase('private-case',mode==='case passed',{},db,first,token);
      reported=true;
      return {code:1};
    };
    await api.work(db,first,token,options,runtime);
    const before=db.read(first),entry=db.testEntry(first);
    assert.ok(reported,before.reason);
    assert.equal(before.state,'failed',before.reason);
    const own=api.info(db,before);
    assert.equal(own.loadId,entry.signature.slice(0,16));
    assert.equal(api.info(db,{...before,owner:'another'}).loadId,undefined);
    if(mode==='same'){
      await api.main(['cases',first],db);
      assert.equal(messages.at(-1).loadId,own.loadId);
    }else if(mode==='recent'){
      db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,?,?)')
        .run('right','assets/drop.cs','Assets/Drop.cs','writer','job',null,Date.now()+60000);
      const watching=api.main(['reviews','watch','--mine','3'],db);
      db.sql('UPDATE file_claims SET owner=?').run(api.owner);
      assert.equal(await watching,3);
      assert.equal(messages.at(-1).waitReason,'case-contact');
      assert.equal(messages.at(-1).testNotices[0].kind,'paired-job-rejection');
      await api.main(['files','watch','0'],db);
      assert.equal(messages.at(-1).waitReason,'timeout');
      assert.equal(messages.at(-1).testNotices[0].loadId,own.loadId);
    }
    db.sql("UPDATE jobs SET owner='another' WHERE id=?").run(first);
    if(mode==='stale'||mode==='review')db.sql('UPDATE jobs SET state=? WHERE id=?').run(mode,first);
    if(mode==='expired')db.sql('UPDATE jobs SET finished=0 WHERE id=?').run(first);
    if(mode==='no listener')db.sql('DELETE FROM test_listener_requests WHERE id=?').run(first);
    if(mode==='foreign binding')db.sql("UPDATE test_entries SET context=json_set(context,'$.binding','other')").run();
    if(mode==='unknown signature')db.sql("UPDATE test_entries SET context=json_remove(context,'$.signature')").run();
    if(mode==='other suffix')db.sql("UPDATE test_entries SET context=json_set(context,'$.signature',?)").run(
      own.loadId+(entry.signature.slice(16)==='a'.repeat(48)?'b':'a').repeat(48));
    if(mode==='new writer'){
      const writer=create({kind:'edit',mask:1});
      db.sql("UPDATE jobs SET state='succeeded',started=?,finished=? WHERE id=?").run(Date.now(),Date.now()+1,writer);
    }
    if(['corroborated','other observation','observation only'].includes(mode)){
      const observation=create();
      db.sql("UPDATE jobs SET state='failed',started=?,finished=? WHERE id=?").run(Date.now(),Date.now(),observation);
      const signature=mode==='other observation'?'e'.repeat(64):entry.signature;
      db.sql('INSERT INTO test_entries VALUES(?,?)').run(observation,JSON.stringify({...entry,signature}));
      db.sql("INSERT INTO test_first_exceptions SELECT ?,side,summary FROM test_first_exceptions WHERE id=? AND side='right'")
        .run(observation,first);
    }
    const visible=['recent','same','other load','other suffix','corroborated','other observation','observation only','changed host'].includes(mode);
    const risks=api.info(db,db.read(next)).playRisks;
    assert.equal(!!risks,visible);
    if(!visible)return;
    assert.equal(risks.length,1);
    const [risk]=risks;
    assert.equal(risk.loadId,own.loadId);
    assert.equal(risk.signal,'paired-job-rejection');
    assert.equal(risk.match,'recent');
    assert.equal(risk.jobField,'Deliver.Receiver');
    assert.deepEqual(risk.seenIn,[before.seq]);
    assert.deepEqual(risk.alsoObservedIn,['corroborated','observation only'].includes(mode)?[3]:undefined);
    assert.doesNotMatch(JSON.stringify(risk),/private-case|Private detail|input|sha256|identity|fixture|another/);
    assert.ok(!JSON.stringify(risk).includes(entry.signature));
    assert.equal(testNotices(db,['right'],'third').length,0);
    db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,?,?)')
      .run('left','assets/drop.cs','Assets/Drop.cs','writer','job',null,Date.now()+60000);
    assert.equal(testNotices(db,['left'],'writer')[0].loadId,own.loadId);
    assert.equal(testNotices(db,['right'],'writer').length,0);
    for(const opts of [{...options,allowHost:false},{...options,mask:1},{...options,playMask:undefined}])
      assert.equal(api.info(db,db.read(create(opts))).playRisks,undefined);
    if(mode==='other load')runtime.assemblies=()=>stamp('f');
    if(mode==='changed host')host.idleHost=host.playing=false;
    let ran=false;
    runtime.execute=async()=>{ran=true;return {code:0};};
    const unlessRepeat=mode==='recent'?undefined:mode==='observation only'?3:before.seq;
    await api.work(db,next,token,{...options,unlessRepeat},runtime);
    const row=db.read(next),skip=['same','corroborated','other observation'].includes(mode);
    assert.equal(row.state,skip?'stale':'succeeded',row.reason);
    assert.equal(ran,!skip);
    if(skip){
      assert.match(row.reason,/paired-job-rejection Deliver.Receiver load [a-f0-9]{16}/);
      assert.equal(db.testEntry(next),undefined);
    }
  });
}

for(const mode of ['warn','skip','other load','not listening','repaired','prior host missing','legacy'])
test('a paired Play can see a prior listening peer without widening admission: '+mode,async t=>{
  const {api,db,runtime,options,create,host,prior}=pairedPlay(t);
  const first=await prior(),second=await prior();
  const history=testNotices(db,['right'],api.owner);
  assert.deepEqual(history.map(r=>r.sameStackIn),[[1],[2]]);
  assert.deepEqual(testNotices(db,['left'],api.owner),[]);
  const id=create();
  if(mode==='legacy')db.sql('DELETE FROM test_listener_requests WHERE id IN (?,?)').run(first,second);
  if(mode==='prior host missing')db.sql("UPDATE test_entries SET context=json_remove(context,'$.initialEditors')").run();
  if(mode==='repaired'){
    const edit=create({kind:'edit',mask:2});
    db.sql('UPDATE jobs SET state=\'succeeded\',started=?,finished=? WHERE id=?').run(Date.now(),Date.now()+1,edit);
  }
  const [risk]=api.info(db,db.read(id)).playRisks??[];
  const recent=!['prior host missing','repaired'].includes(mode);
  assert.equal(!!risk,recent);
  if(risk){
    assert.equal(risk.role,'listener');
    assert.equal(risk.side,'right');
    assert.equal(risk.match,'recent');
    assert.deepEqual(risk.seenIn,[2,1]);
    assert.doesNotMatch(JSON.stringify(risk),/peer|input|Private|sha256|fixture/);
  }
  for(const spec of [{...options,allowHost:false},{...options,mask:1},{...options,playMask:undefined}])
    assert.equal(api.info(db,db.read(create(spec))).playRisks,undefined);
  if(mode==='other load'||mode==='repaired')runtime.assemblies=()=>stamp('f');
  if(mode==='not listening')host.idleHost=host.playing=false;
  let ran=false;
  runtime.execute=async()=>{
    ran=true;
    assert.equal(!!api.info(db,db.read(id)).playRisks,mode==='warn');
    return {code:0};
  };
  const avoid=mode==='skip'||mode==='legacy';
  await api.work(db,id,token,{...options,unlessRepeat:mode==='warn'?undefined:1},runtime);
  assert.equal(db.read(id).state,avoid?'stale':'succeeded',db.read(id).reason);
  assert.equal(ran,!avoid);
  if(avoid)assert.match(db.read(id).reason,/same load as #1 .*Test not started/);
});

for(const repeat of [false,true])test('first project stack reaches only its runner and live source contacts before a verdict: '+repeat,async t=>{
  const {api,db,runtime,root}=fixture(t);
  const spec={kind:'script',mask:1,test:true,playMask:1};
  const create=who=>db.create({...spec,who,version:null,token});
  const id=create(api.owner),next=create(api.owner);
  const log=editorLog(t,'Editor.log',burstHeader+domainLog(root));
  const stack=projectStack(root);
  let tick;
  t.mock.method(globalThis,'setInterval',fn=>{tick=fn;return {unref(){}};});
  t.mock.method(globalThis,'clearInterval',()=>{tick=null;});
  const out=[];
  t.mock.method(console,'log',s=>out.push(JSON.parse(s)));
  db.sql('INSERT INTO file_claims(side,name,path,owner,tag,expires) VALUES(?,?,?,?,?,?)')
    .run('project','assets/drop.cs','Assets/Drop.cs',api.owner,'renderer',Date.now()+60000);
  const inbox=who=>testNotices(db,['project'],who);
  runtime.execute=async()=>{
    db.native(id,token,true);
    log.append(stack.slice(0,-2));tick();
    assert.equal(inbox(api.owner).length,0);
    log.append('\r\n');tick();
    const [first]=inbox(api.owner);
    assert.equal(first.kind,'first-exception');
    assert.equal(first.jobField,'Deliver.Receiver');
    assert.equal(first.method,'Demo.Render.OnUpdate');
    assert.equal(first.observed.nativePending,true);
    assert.equal(first.count,1);
    assert.equal(first.mine,true);
    assert.equal(inbox(api.owner)[0].ranByMe,true);
    assert.equal(inbox('peer').length,0);
    assert.equal(api.info(db,db.read(next)).playRisks,undefined);
    assert.doesNotMatch(JSON.stringify(first),/Private|input|sha256|identity|fixture/);
    assert.equal(await api.main(['reviews','watch','--mine','0'],db),3);
    assert.equal(out.at(-1).waitReason,'source-exception');
    assert.equal(out.at(-1).testNotices[0].line,93);
    db.sql('UPDATE file_claims SET owner=?').run('replacement');
    assert.equal(inbox(api.owner)[0].mine,false);
    assert.equal(inbox('replacement')[0].mine,true);
    if(repeat){
      log.append(stack.repeat(2));tick();
      const issues=inbox('replacement');
      assert.equal(issues.length,1);
      assert.equal(issues[0].count,3);
      assert.equal(issues[0].kind,'exception');
      log.append(stack.repeat(435));
    }
    assert.equal(db.read(id).requested,'native');
    assert.equal(db.blocker(db.read(next)).id,id);
    db.native(id,token,false);
    return {code:0};
  };
  await api.work(db,id,token,spec,runtime);
  assert.equal(db.read(id).state,repeat?'failed':'succeeded',db.read(id).reason);
  assert.equal(inbox('replacement').length,repeat?1:0);
  if(!repeat)return;
  const report=JSON.parse(db.sql('SELECT summary FROM test_exceptions WHERE id=?').get(id).summary);
  assert.equal(report.thirdOffset-report.offset,2*Buffer.byteLength(stack));
  assert.equal(report.count,438);
  assert.equal(report.timing.confirmed.count,3);
  assert.equal(report.timing.confirmed.nativePending,true);
  assert.ok(report.timing.scriptReturnedAt>=report.timing.confirmed.at);
  assert.ok(report.timing.finalCountAt>=report.timing.scriptReturnedAt);
});

for(const mode of ['blocked','retry','new load','new entry','other entry','no proof','case failure','different bytes'])
test('owned startup check and queued same-load protection: '+mode,async t=>{
  const {api,db,runtime,root}=fixture(t);
  const spec={kind:'script',mask:1,test:true,playMask:1,file:path.join(root,'Tools','Startup.mjs')};
  let body='original',tick;
  const read=fs.readFileSync;
  t.mock.method(fs,'statSync',()=>({size:body.length}));
  t.mock.method(fs,'readFileSync',(name,...args)=>name===spec.file?Buffer.from(body):read(name,...args));
  t.mock.method(globalThis,'setInterval',fn=>{tick=fn;return {unref(){}};});
  t.mock.method(globalThis,'clearInterval',()=>{tick=null;});
  const create=()=>db.create({...spec,version:api.services.entryRevision(spec),token});
  const written=db.create({kind:'patch',who:'writer',mask:1,version:null,token});
  db.sql("UPDATE jobs SET state='succeeded',finished=? WHERE id=?").run(Date.now()-10,written);
  db.sql("INSERT INTO source_receipts VALUES('project','Assets/Drop.cs',?,?,'patch')").run(written,'a'.repeat(64));
  const first=create();
  let next=mode==='retry'?undefined:create();
  const log=editorLog(t,'Editor.log',burstHeader+domainLog(root));
  const stack=projectStack(root),out=[];
  t.mock.method(console,'log',s=>out.push(JSON.parse(s)));
  runtime.inspectEditors=async()=>[{...ready,scene:'Assets/Main.unity',dirty:false}];
  runtime.revision=(s,shared)=>{
    if(shared){
      shared.metadata='c'.repeat(64);
      shared.trace.entry=api.services.entryRevision(s);
      shared.trace.files.set(path.join(root,'Assets/Drop.cs'),{root,digest:(mode==='different bytes'?'b':'a').repeat(64)});
    }
    return stamp();
  };
  runtime.execute=async()=>{
    const startup=()=>api.checkStartup('project',db,first,token);
    log.append(stack);tick();
    assert.doesNotThrow(startup);
    const [firstNotice]=testNotices(db,['project'],'writer');
    assert.equal(firstNotice?.writeReceipt?.recordedByMe,mode==='different bytes'?undefined:true);
    assert.equal(testNotices(db,['project'],'unrelated').length,0);
    for(const key of [first,'--mine']){
      await api.main(['reviews','watch',key,'0'],db);
      assert.equal(out.at(-1).waitReason,'source-exception');
      assert.equal(out.at(-1).testNotices[0].kind,'first-exception');
    }
    db.native(first,token,true);
    log.append(stack.repeat(4));tick();
    assert.doesNotThrow(startup);
    assert.equal(db.testEntry(first).startupFailure,undefined);
    db.native(first,token,false);
    assert.doesNotThrow(()=>api.checkStartup('project',db,first,'wrong'));
    const [notice]=testNotices(db,['project'],'writer');
    assert.equal(notice.writeReceipt?.recordedByMe,mode==='different bytes'?undefined:true);
    assert.equal(notice.mine,false);
    assert.equal(testNotices(db,['project'],'unrelated')[0].writeReceipt,undefined);
    if(mode!=='case failure')assert.throws(startup,{code:'repeated_editor_exception'});
    assert.equal(db.writeBlocker(1).id,first);
    return {code:1};
  };
  await api.work(db,first,token,spec,runtime);
  const prior=db.read(first);
  assert.equal(prior.state,'failed',prior.reason);
  assert.equal(db.testReport(first).scriptExitCode,1,prior.reason);
  assert.equal(!!db.testEntry(first).startupFailure,mode!=='case failure');
  assert.equal(api.info(db,prior).startupFailure?.side,mode==='case failure'?undefined:'project');
  if(next)assert.equal(api.info(db,db.read(next)).playRisks[0].stage,mode==='case failure'?undefined:'startup');
  if(mode==='retry'){
    db.sql('UPDATE jobs SET finished=? WHERE id=?').run(Date.now()-1,first);
    next=create();
  }
  if(mode==='new load')runtime.assemblies=()=>stamp('e');
  if(mode==='no proof')runtime.manualRequested=()=>false;
  if(mode==='other entry'){
    spec.file=path.join(root,'Tools','Other.mjs');
    db.sql("UPDATE job_tools SET tool='other' WHERE id=?").run(next);
  }
  if(mode==='new entry'){
    body='new';
    db.sql('UPDATE jobs SET version=? WHERE id=?').run(api.services.entryRevision(spec),next);
  }
  let started=false;
  runtime.execute=async()=>{started=true;return {code:0};};
  await api.work(db,next,token,spec,runtime);
  const result=db.read(next),blocked=['blocked','different bytes'].includes(mode);
  assert.equal(result.state,blocked?'stale':'succeeded',result.reason);
  assert.equal(started,!blocked);
  if(blocked){
    assert.match(result.reason,/startup failure #2 .*same load .*Assets\/Drop.cs:93.*resubmit/);
    assert.equal(db.testEntry(next),undefined);
  }
});

for(const mode of ['repeat','different caller','reload','too far','partial','different header'])
test('alternating engine errors count only identical complete project stacks in one bounded interval: '+mode,async t=>{
  const {api,db,runtime,root,create}=fixture(t),id=create('script');
  const log=editorLog(t,'Editor.log',burstHeader+domainLog(root));
  const stack=projectStack(root),cascade='InvalidOperationException: Job failed.\n  at Unity.Work ()\n\n';
  const other=mode==='different caller'?stack.replace('\r\n\r\n','\r\n  at Other.Update ()\r\n\r\n'):
    mode==='different header'?stack.replace('Private','Different'):mode==='partial'?stack.slice(0,-2):stack;
  runtime.execute=async(_,ticket,proof,child,budget)=>{
    const guard=JSON.stringify(budget.guard);
    log.append(stack+cascade+stack+cascade);
    api.testBoundary(guard);
    if(mode==='reload')log.append(domainLog(root));
    if(mode==='too far')log.append(('unrelated\n').repeat(14000));
    log.append(other);
    if(mode==='repeat'){
      assert.throws(()=>api.testBoundary(guard),{code:'repeated_editor_exception'});
      log.append((cascade+stack).repeat(12));
    }else api.testBoundary(guard);
    return {code:0};
  };
  await api.work(db,id,token,{kind:'script',mask:1,test:true},runtime);
  const row=db.read(id);
  assert.equal(row.state,mode==='repeat'?'failed':'succeeded',row.reason);
  assert.equal(db.testReport(id).scriptExitCode,0,row.reason);
  if(mode==='repeat'){
    const report=JSON.parse(db.sql('SELECT summary FROM test_exceptions WHERE id=?').get(id).summary);
    assert.equal(report.count,15);
    assert.equal(report.interleaved,true);
    assert.equal(report.sha256,createHash('sha256').update(stack).digest('hex'));
  }
});

test('a long log cannot claim another launch by process ID alone',async t=>{
  const {root}=fixture(t);
  const {editorPreflight}=await import('./queue/burst-evidence.mjs');
  const launch='COMMAND LINE ARGUMENTS:\nUnity.exe\n-projectPath\n'+root+'\nSuccessfully changed project path to: ';
  const large=burstHeader+'x'.repeat(16*1024*1024)+'\n';
  const log=editorLog(t,'Editor.log',launch+root+'-other\n'+large);
  const editor={side:'project',pid:4};
  assert.equal(editorPreflight(root,editor).tail,undefined);
  log.add('EditorCli.log',launch.replace('Unity.exe','Unity.exe\n-logFile\n'+path.join(root,'Logs','EditorCli.log'))+root+'\n'+large);
  const ambiguous=editorPreflight(root,editor,'[ForcedWait]');
  assert.equal(ambiguous.tail,undefined);
  assert.equal(ambiguous.binding,undefined);
});

test('a long default log still exposes fresh exceptions without asserting a clean historical domain',async t=>{
  const {api,db,runtime,root,create}=fixture(t),id=create('script');
  const launch='COMMAND LINE ARGUMENTS:\r\nUnity.exe\r\n-projectpath\r\n'+root+
    '\r\nSuccessfully changed project path to: '+root+'\r\n';
  const stack=projectStack(root);
  const log=editorLog(t,'Editor.log',launch+burstHeader+domainLog(root)+'x'.repeat(16*1024*1024)+'\n'+stack.repeat(4));
  runtime.execute=async(_,ticket,proof,child,budget)=>{
    assert.equal(db.burst(id)[0].state,'unavailable');
    assert.equal(budget.guard.burst[0].cursor.tailOnly,true);
    const guard=JSON.stringify(budget.guard);
    api.testBoundary(guard);
    log.append(stack.repeat(3)+burstLine);
    assert.throws(()=>api.testBoundary(guard),{code:'repeated_editor_exception'});
    return {code:0};
  };
  await api.work(db,id,token,{kind:'script',mask:1,test:true},runtime);
  const row=db.read(id);
  assert.equal(row.state,'failed',row.reason);
  assert.equal(db.testReport(id).scriptExitCode,0,row.reason);
  assert.equal(api.info(db,row).repeatedExceptions[0].count,3);
  assert.equal(db.burst(id)[0].state,'observed');
  assert.equal(db.burst(id)[0].count,1);
});

for(const mode of ['warn','avoid','different ticket','changed load','no evidence','legacy','expired','stale','edited'])
test('only an explicitly selected same-load Play failure can prevent dispatch: '+mode,async t=>{
  const {api,db,runtime,root}=fixture(t);
  const editor={...ready,scene:'Assets/Main.unity',dirty:false};
  const spec={kind:'script',mask:1,test:true,playMask:1};
  const create=who=>db.create({...spec,who,version:null,token});
  const first=create(api.owner),next=create(api.owner);
  const log=editorLog(t,'Editor.log',burstHeader+domainLog(root));
  runtime.inspectEditors=async()=>[editor];
  runtime.revision=(spec,shared)=>{
    if(shared)shared.metadata='c'.repeat(64);
    return stamp();
  };
  db.sql('INSERT INTO file_claims(side,name,path,owner,tag,expires) VALUES(?,?,?,?,?,?)')
    .run('project','assets/drop.cs','Assets/Drop.cs','contact','active',Date.now()+60000);
  runtime.execute=async()=>{log.append(projectStack(root).repeat(3));return {code:0};};
  await api.work(db,first,token,spec,runtime);
  const prior=db.read(first);
  assert.equal(prior.state,'failed',prior.reason);
  assert.ok(db.testEntry(first)?.signature,prior.reason);
  db.sql('UPDATE jobs SET owner=? WHERE id=?').run('runner',first);
  if(mode==='expired')db.sql('UPDATE jobs SET finished=0 WHERE id=?').run(first);
  if(mode==='stale')db.sql("UPDATE jobs SET state='stale' WHERE id=?").run(first);
  if(mode==='legacy')db.sql('DELETE FROM test_play_requests WHERE id=?').run(first);
  if(mode==='edited'){
    db.sql("UPDATE jobs SET finished=? WHERE id=?").run(Date.now()-10,first);
    const edit=db.create({kind:'edit',mask:1,who:'editor',version:null,token});
    db.sql("UPDATE jobs SET started=?,finished=?,state='succeeded' WHERE id=?").run(Date.now()-5,Date.now(),edit);
  }
  const recent=!['expired','stale','edited'].includes(mode);
  const view=api.info(db,db.read(next));
  assert.equal(!!view.playRisks,recent);
  assert.equal(view.testNotices,undefined);
  if(recent){
    const [risk]=view.playRisks;
    assert.equal(risk.match,'recent');
    assert.equal(risk.claims[0].tag,'active');
    assert.equal(risk.claims[0].owner,'contact');
    assert.deepEqual(risk.seenIn,[prior.seq]);
    assert.doesNotMatch(JSON.stringify(risk),/Private|input|sha256|identity|fixture|runner/);
    const warnings=[],receipts=[];
    t.mock.method(console,'log',s=>receipts.push(JSON.parse(s)));
    t.mock.method(console,'error',(...s)=>warnings.push(s.join(' ')));
    assert.equal(await api.main(['wait',next,'0'],db),3);
    assert.equal(receipts.at(-1).playRisks[0].fingerprint,risk.fingerprint);
    assert.match(warnings.join(' '),/Play risk/);
  }
  const editOnly=db.create({kind:'script',test:true,mask:1,token,version:null});
  assert.equal(api.info(db,db.read(editOnly)).playRisks,undefined);
  if(mode==='changed load'||mode==='edited')runtime.assemblies=()=>stamp('e');
  if(mode==='no evidence')runtime.manualRequested=()=>false;
  let dispatched=false;
  runtime.execute=async()=>{
    dispatched=true;
    const risks=api.info(db,db.read(next)).playRisks;
    assert.equal(risks?.[0].match,['different ticket','warn'].includes(mode)?'same-load':undefined);
    return {code:0};
  };
  const unlessRepeat=mode==='warn'?undefined:mode==='different ticket'?999:prior.seq;
  await api.work(db,next,token,{...spec,unlessRepeat},runtime);
  const result=db.read(next);
  const avoided=['avoid','legacy'].includes(mode);
  assert.equal(result.state,avoided?'stale':'succeeded',result.reason);
  assert.equal(dispatched,!avoided);
  if(avoided){
    assert.match(result.reason,/same load as #1 .*Test not started/);
    assert.equal(db.testEntry(next),undefined);
    assert.deepEqual(db.testReport(next),{});
  }
});

for(const mode of ['repeat','withheld','scattered','stale','native','before','wrong-root'])
test('repeated project exceptions keep the first stack and cannot be counted as a pass: '+mode,async t=>{
  const {api,db,create,runtime,root}=fixture(t);
  const id=create('script'),other=create('edit','neighbor');
  const file='Assets/Scripts/Notify.cs';
  const frame=path.join(mode==='wrong-root'?root+'-other':root,file);
  const stack='InvalidOperationException: Test private exception.\r\nFurther information.\r\n'+
    '  at Example.Update (Int32 x) [0x0001] in '+frame+':93 \r\n'+
    'UnityEngine.Debug:LogException(Exception)\r\n\r\n';
  const log=editorLog(t,'EditorCli.log',burstHeader+domainLog(root)+(mode==='before'?stack.repeat(9):''));
  const expected=!['before','wrong-root','scattered'].includes(mode);
  let free=6100;
  t.mock.method(process.getBuiltinModule('node:os'),'freemem',()=>free*MiB);
  let timer;
  t.mock.method(globalThis,'setInterval',(fn,ms)=>{
    assert.equal(ms,1000);
    assert.equal(timer,undefined,'Use one timer for memory and exception monitoring.');
    timer=fn;
    return {unref(){}};
  });
  t.mock.method(globalThis,'clearInterval',()=>{timer=null;});
  runtime.execute=async(_spec,_id,_proof,child,budget)=>{
    const text=JSON.stringify(budget.guard);
    api.testBoundary(text);
    log.append('a'.repeat(65530)+'\n'+stack.repeat(2)+stack.slice(0,22));
    timer();
    api.testBoundary(text);
    assert.equal(api.info(db,db.read(id)).repeatedExceptions,undefined);
    if(mode!=='before')log.append((mode==='scattered'?stack.replace('private','different'):stack).slice(22));
    if(mode==='native')db.native(id,token,true);
    free=721;
    timer();
    free=6200;
    if(expected){
      const [notice]=testNotices(db,['project'],'neighbor');
      assert.equal(notice.count,3);
      assert.equal(notice.line,93);
      assert.equal(notice.files[0].path,file);
      assert.doesNotMatch(JSON.stringify(notice),/private|Notify.cs:|sha256|identity/);
      if(mode!=='withheld'){
        assert.throws(()=>api.testBoundary(text),{code:'repeated_editor_exception'});
        assert.throws(()=>checkPlayRequest({arguments_json:'{"action":"play"}'},text),{code:'repeated_editor_exception'});
      }
      checkPlayRequest({arguments_json:'{"action":"stop"}'},text);
      log.append(stack.repeat(100));
    }else api.testBoundary(text);
    assert.equal(db.writeBlocker(1).id,id);
    if(mode==='stale')runtime.assemblies=()=>stamp('x');
    return {code:0,output:'existing partial results'};
  };
  await api.work(db,id,token,{kind:'script',mask:1,test:true},runtime);
  const row=db.read(id),info=api.info(db,row);
  assert.equal(timer,null);
  assert.equal(info.testMemory.physicalMemory.minimumMiB,721);
  assert.equal(row.state,mode==='native'?'review':mode==='stale'?'stale':expected?'failed':'succeeded',row.reason);
  assert.equal(info.scriptExitCode,0);
  if(!expected)return;
  assert.equal(info.repeatedExceptions[0].count,103);
  assert.equal(db.writeBlocker(1)?.id===id,mode==='native');
  assert.equal(testNotices(db,['project'],'neighbor').length,Number(mode!=='stale'));
  assert.equal(api.info(db,{...row,owner:'neighbor'}).repeatedExceptions,undefined);
  const output=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  await api.main(['stack',id,'project'],db);
  assert.equal(output[0].stack,stack);
  await assert.rejects(api.main(['stack',other,'project'],db),/another conversation/);
  log.rotate();
  await assert.rejects(api.main(['stack',id,'project'],db),/no longer/);
});

test('a Burst diagnostic split across admission and a delayed Play request never reaches the CLI',async t=>{
  const {db,api,runtime,root,create}=fixture(t);
  const id=create('script');
  const cli=createUnityCliClient({executablePath:'unity',projectPath:root,commandMode:'oneshot',spawnProcess:assert.fail});
  const log=editorLog(t,'Editor.log',burstHeader+domainLog(root)+burstLine.slice(0,12));
  const prior=process.env.UNITY_QUEUE_TEST_INPUTS;
  runtime.execute=async(_spec,_id,_token,_child,budget)=>{
    process.env.UNITY_QUEUE_TEST_INPUTS=JSON.stringify({...budget.guard,mask:1,roots:[root]});
    try{
      api.testBoundary();
      log.append(burstLine.slice(12));
      await assert.rejects(api.nativeJob(()=>cli.automation('vm_auto_editor_play_mode',{action:'play'}),db,id,token),
        {code:'burst_compile_error'});
      assert.equal(db.read(id).requested,null);
    }finally{
      cli.close();
      if(prior===undefined)delete process.env.UNITY_QUEUE_TEST_INPUTS;
      else process.env.UNITY_QUEUE_TEST_INPUTS=prior;
    }
    return {code:0};
  };
  await api.work(db,id,token,{kind:'script',mask:1,test:true},runtime);
  const row=db.read(id);
  assert.equal(row.state,'failed',row.reason);
  assert.equal(db.testReport(id).scriptExitCode,0);
  assert.equal(db.burst(id)[0].sites[0].code,'BC1063');
});

test('a released Editor seals the original interval without charging the next job to the first script',async t=>{
  const {db,runtime,id,projects,release,run}=pairedTail(t);
  const log=editorLog(t,'Editor.log',burstHeader.replace('Upm-4','Upm-5')+domainLog(projects.right));
  runtime.execute=async(_spec,_id,_proof,child,budget)=>{
    assert.deepEqual(budget.guard.burst.map(b=>b.cursor.side),['right']);
    child(process.pid);
    log.append('first scene exits\n');
    await release();
    assert.deepEqual(JSON.parse(process.env.UNITY_QUEUE_TEST_INPUTS).burst,[]);
    log.append(burstLine);
    return {code:0};
  };
  await run();
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.equal(db.burst(id).find(b=>b.side==='right').state,'clear');
});

const waitLine='[ForcedWait] Example.Prepare waited for capture admission (initially preparing a bank and at preparation limit), '+
  'elapsedMs=207.8686, ticks=2078686, frequency=10000000, request=7, detail=12, resource=0, thread=1';
const waitSpec={kind:'script',mask:1,test:true,watch:{project:'[ForcedWait]'},args:['run-'+'3'.repeat(32),'tag','one','two']};

const joinedWait=ms=>'[ForcedWait] Group worker 0 completing preparation range waited for unsignalled wait handle, '+
  'elapsedMs='+ms+', ticks='+Math.round(ms*10000)+', frequency=10000000, request=2, detail=6, resource=42, thread=22643';

test('a repeated request reaches source contacts during another ticket without borrowing a first stack',async t=>{
  const {api,db,runtime,root,create}=fixture(t);
  const spec={kind:'script',mask:1,test:true,playMask:1};
  const writer=create('patch','writer');
  db.sql("UPDATE jobs SET state='succeeded',finished=? WHERE id=?").run(Date.now()-100,writer);
  db.sql("INSERT INTO source_receipts VALUES('project','Assets/Example.cs',?,?,'patch')").run(writer,'a'.repeat(64));
  const id=create('script'),next=create('script');
  const claim=db.sql('INSERT INTO file_claims(side,name,path,owner,tag,expires) VALUES(?,?,?,?,?,?)');
  for(const name of ['Example','Drop'])claim.run('project','assets/'+name.toLowerCase()+'.cs','Assets/'+name+'.cs',name,'task',Date.now()+60000);
  runtime.revision=(_,shared)=>{
    shared?.sourceNames?.set(root,new Map([['example.cs','Assets/Example.cs']]));
    shared?.trace?.files.set(path.join(root,'Assets/Example.cs'),{root,digest:'a'.repeat(64)});
    return stamp();
  };
  let tick;
  t.mock.method(globalThis,'setInterval',fn=>{tick=fn;return {unref(){}};});
  t.mock.method(globalThis,'clearInterval',()=>{tick=null;});
  const out=[],inbox=who=>testNotices(db,['project'],who);
  const reported=new Set(),warnings=[];
  t.mock.method(console,'error',(...args)=>warnings.push(args));
  t.mock.method(console,'log',s=>out.push(JSON.parse(s)));
  const log=editorLog(t,'EditorCli.log',burstHeader+domainLog(root)+projectStack(root));
  const first=waitLine.replace('capture admission','prior input');
  const last=waitLine.replace('capture admission','standing sources');
  runtime.execute=async()=>{
    db.native(id,token,true);
    for(let i=0;i<7;i++)log.append(waitLine.replace('detail=12','detail='+i)+'\n');
    log.append(first+'\r\n'+last);tick();
    assert.deepEqual(inbox(api.owner),[]);
    log.append('\n');tick();
    const [pair]=inbox('Example');
    assert.equal(pair.kind,'request-wait');
    assert.equal(pair.seq,db.read(id).seq);
    assert.equal(pair.mine,true);
    assert.deepEqual(pair.source,{path:'Assets/Example.cs',line:undefined,via:'type-name'});
    assert.equal(pair.request,'7');
    assert.deepEqual(pair.samples.map(s=>s.operation),['prior input','standing sources']);
    assert.equal(pair.firstException,undefined);
    assert.equal(inbox('writer')[0].writeReceipt.recordedByMe,true);
    assert.deepEqual(inbox('Drop'),[]);
    assert.deepEqual(inbox('other'),[]);
    assert.deepEqual(testNotices(db,['other'],api.owner),[]);
    for(const key of [id,'--mine']){
      assert.equal(await api.main(['reviews','watch',key,'0'],db),3);
      assert.equal(out.at(-1).waitReason,'request-wait');
    }
    warnTests(inbox('Example'),reported);
    const before=db.sql('SELECT total_changes() AS n').get().n;
    tick();
    assert.equal(db.sql('SELECT total_changes() AS n').get().n,before);
    warnTests(inbox('Example'),reported);
    assert.equal(warnings.length,1);
    log.append(projectStack(root));tick();
    warnTests(inbox('Example'),reported);
    assert.equal(warnings.length,2);
    assert.equal(inbox('Example')[0].firstException.exception,'InvalidOperationException');
    assert.doesNotMatch(JSON.stringify(inbox('Example')),/Drop|OnUpdate|Private|sha256|fixture/);
    const issue=inbox('Drop').find(n=>n.kind==='request-wait');
    assert.equal(issue.firstException.line,93);
    assert.equal(issue.source,undefined);
    assert.equal(issue.writeReceipt,undefined);
    assert.equal(inbox(api.owner).find(n=>n.kind==='request-wait').firstException.observed.nativePending,true);
    assert.equal(db.read(id).requested,'native');
    assert.equal(db.blocker(db.read(next)).id,id);
    assert.equal(api.info(db,db.read(next)).playRisks,undefined);
    assert.deepEqual(inbox('other'),[]);
    db.native(id,token,false);
    return {code:1};
  };
  await api.work(db,id,token,spec,runtime);
  const view=api.info(db,db.read(id));
  assert.equal(view.state,'failed',view.reason);
  assert.equal(view.editorWaits[0].count,9);
  assert.equal(view.editorWaits[0].samples.length,8);
  assert.equal(inbox('Example')[0].samples[1].operation,'standing sources');
  assert.equal(inbox('Drop')[0].firstException.method,'Demo.Render.OnUpdate');
  assert.deepEqual(testNotices(db,['project'],'Example',Date.now()+86400001),[]);
  db.sql('UPDATE file_claims SET owner=? WHERE owner=?').run('replacement','Example');
  assert.deepEqual(inbox('Example'),[]);
  assert.equal(inbox('replacement')[0].mine,true);
  db.sql("UPDATE jobs SET state='stale' WHERE id=?").run(id);
  assert.deepEqual(inbox('writer'),[]);
});

test('repeated request identity requires complete adjacent lines in the bound interval and cannot fail a passing script',async t=>{
  const {api,db,runtime,root,create}=fixture(t);
  const id=create('script');
  const log=editorLog(t,'Editor.log',burstHeader+domainLog(root)+waitLine+'\n');
  const inbox=()=>testNotices(db,['project'],api.owner);
  let tick;
  t.mock.method(globalThis,'setInterval',fn=>{tick=fn;return {unref(){}};});
  t.mock.method(globalThis,'clearInterval',()=>{tick=null;});
  runtime.execute=async()=>{
    log.append(waitLine+'\nBegin MonoManager ReloadAssembly\n');
    for(const part of ['Example.Prepare','detail=12','request=7','resource=0','thread=1'])
      log.append(waitLine+'\n'+waitLine.replace(part,part+'1')+'\n\n');
    const zero=waitLine.replace('request=7','request=0');
    log.append(zero+'\n'+zero+'\n'+waitLine+'\n'+waitLine+' extraneous\n');
    tick();
    assert.deepEqual(inbox(),[]);
    const exact=waitLine.replace('request=7','request=9223372036854775807');
    log.append((exact+'\n').repeat(8));tick();
    assert.equal(inbox().length,1);
    assert.equal(inbox()[0].request,'9223372036854775807');
    assert.deepEqual(inbox()[0].files,[]);
    assert.equal(inbox()[0].firstException,undefined);
    assert.deepEqual(testNotices(db,['project'],'other'),[]);
    assert.doesNotThrow(()=>api.checkStartup('project',db,id,token));
    return {code:0};
  };
  await api.work(db,id,token,{kind:'script',mask:1,test:true},runtime);
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.deepEqual(inbox(),[]);
});

test('a repeated request stays on its own Editor, prefers an explicit file and ends at early release',async t=>{
  const {api,db,runtime,id,projects,release,run}=pairedTail(t);
  const log=editorLog(t,'EditorCli.log',burstHeader.replace('Upm-4','Upm-5')+domainLog(projects.right));
  const peer=log.add('Editor.log',burstHeader+domainLog(projects.left));
  const revision=runtime.revision;
  runtime.revision=(spec,shared)=>{
    shared?.sourceNames?.set(projects.right,new Map([['example.cs','Assets/Example.cs'],['driver.cs','Assets/Driver.cs']]));
    return revision(spec);
  };
  const notices=who=>testNotices(db,['left','right'],who).filter(n=>n.kind==='request-wait');
  for(const name of ['Example','Driver'])db.sql('INSERT INTO file_claims(side,name,path,owner,tag,expires) VALUES(?,?,?,?,?,?)')
    .run('right','assets/'+name.toLowerCase()+'.cs','Assets/'+name+'.cs',name,'task',Date.now()+60000);
  let tick;
  t.mock.method(globalThis,'setInterval',fn=>{tick=fn;return {unref(){}};});
  t.mock.method(globalThis,'clearInterval',()=>{tick=null;});
  runtime.execute=async(_spec,_id,_proof,child)=>{
    child(process.pid);
    peer.append(projectStack(projects.left));
    const wait=waitLine.replace(' waited for',' (Driver.cs:77) waited for')+'\n';
    log.append(wait.repeat(2));tick();
    assert.deepEqual(notices('Example'),[]);
    const [pair]=notices('Driver');
    assert.equal(pair.side,'right');
    assert.equal(pair.firstException,undefined);
    assert.deepEqual(pair.source,{path:'Assets/Driver.cs',line:77,via:'source-location'});
    assert.equal(notices(api.owner)[0].firstException,undefined);
    await release();
    log.append(projectStack(projects.right)+wait.repeat(2));tick();
    assert.deepEqual(notices(api.owner),[]);
    assert.deepEqual(notices('Driver'),[]);
    return {code:1};
  };
  await run();
  assert.equal(db.read(id).state,'failed',db.read(id).reason);
  assert.deepEqual(notices('Driver'),[]);
  assert.equal(api.info(db,db.read(id)).editorWaits[0].count,2);
});

test('named capture preserves every complete owner wait, distinct from script failure and Burst outcome',async t=>{
  const {db,api,root,runtime,create}=fixture(t,true,{actions:{capture:{file:'Capture.mjs',test:true}}});
  const id=create('capture'),first=joinedWait(201.4372),last=joinedWait(218.9909);
  const before=burstHeader+domainLog(root)+joinedWait(345)+'\n[Forced';
  const log=editorLog(t,'Editor.log',before);
  const skip=joinedWait(306).slice(7)+'\r\nprefix '+waitLine+'\n'+last+' private-text\n';
  runtime.execute=async(_,ticket,proof,child,budget)=>{
    log.append(skip+first+'\r\n');
    api.testBoundary(JSON.stringify(budget.guard));
    assert.equal(api.info(db,db.read(id)).editorWaits,undefined);
    log.append('2026-02-09T10:15:00Z '+last+'\n'+joinedWait(299));
    return {code:1,errors:'Error: '+first+'\r\n    at capture (private-text)\r\n'};
  };
  await api.work(db,id,token,{kind:'capture',test:true,mask:3},runtime);
  const row=db.read(id),view=api.info(db,row);
  assert.equal(row.state,'failed');
  assert.equal(row.reason,'');
  assert.match(view.reason,/^Script error \[ForcedWait\] Group worker 0 .*201.4372/);
  assert.equal(view.scriptWait.source,'stderr-tail');
  assert.equal(view.scriptWait.side,undefined);
  assert.equal(view.scriptWait.thread,'22643');
  assert.equal(view.testMemory.admitted.at,row.started);
  assert.ok(view.testMemory.armed.at<=view.testMemory.scriptExit.at);
  assert.equal(view.testMemory.released.at,row.finished);
  assert.equal(view.testMemory.nextAdmission,undefined);
  assert.equal(view.burst.find(r=>r.side==='left').state,'clear');
  assert.equal(view.editorWaits.length,1);
  const [report]=view.editorWaits;
  assert.equal(report.side,'left');
  assert.equal(report.file,'Editor.log');
  assert.equal(report.count,2);
  assert.equal(report.maxElapsedMs,218.9909);
  assert.equal(report.samples[0].offset,Buffer.byteLength(before+skip));
  assert.deepEqual(report.samples.map(w=>[w.elapsedMs,w.request,w.detail,w.thread]),[
    [201.4372,'2','6','22643'],[218.9909,'2','6','22643']]);
  assert.doesNotMatch(JSON.stringify(view),/private-text/);
  for(const other of [api.info(db,{...row,owner:'other'}),api.info(db,row,false)]){
    assert.equal(other.editorWaits,undefined);
    assert.equal(other.testMemory,undefined);
    assert.equal(other.scriptWait,undefined);
    assert.doesNotMatch(JSON.stringify(other),/22643|Group worker/);
  }
  const stack='\n    at run (private-text)\n';
  for(const text of ['quoted Error: '+first+stack,'Error: '+first,'Error: '+last+' private-text'+stack,
    'Error: '+first+stack+'Error: '+last+stack,'Error: '+first.replace('Group worker','private/path worker')+stack,
    'Error: '+first+stack+' '.repeat(32768)]){
    db.sql('UPDATE jobs SET errors=? WHERE id=?').run(text,id);
    assert.equal(api.info(db,row).scriptWait,undefined);
  }
  db.sql("DELETE FROM queue_memory WHERE phase IN ('armed','released')").run();
  assert.equal(api.info(db,row).testMemory.armed,null);
  db.db.exec('DROP TABLE queue_memory; PRAGMA query_only=ON');
  assert.equal(api.info(db,row).testMemory,undefined);
});

test('wait detail stays bounded across workers and keeps the maximum after the preview',async t=>{
  const {db,api,root,runtime,create}=fixture(t),id=create('script');
  const log=editorLog(t,'EditorCli.log',burstHeader+domainLog(root));
  runtime.execute=async()=>{
    log.append('x'.repeat(65530)+'\n'+waitLine+'\n'+Array.from({length:32},(_,i)=>joinedWait(201+i)+'\n').join('')+burstLine);
    return {code:0};
  };
  await api.work(db,id,token,{kind:'script',test:true,mask:1},runtime);
  const view=api.info(db,db.read(id));
  assert.equal(view.state,'failed');
  assert.match(view.reason,/Burst BC1063/);
  assert.equal(view.scriptWait,undefined);
  const [report]=view.editorWaits;
  assert.equal(report.samples.length,8);
  assert.equal(report.samples[0].thread,'1');
  assert.equal(report.count,33);
  assert.equal(report.maxElapsedMs,232);
  assert.equal(view.burst[0].waits,undefined);
});

test('script wait survives stderr truncation, log gap and a later cleanup exception without changing the verdict',async t=>{
  const {db,api,runtime}=fixture(t),spec=waitSpec;
  const id=db.create({...spec,token,version:null});
  editorLog(t,'Editor.log',burstHeader+domainLog(path.resolve('single-project-fixture'))+'preexisting\n');
  const proc=createRuntime({primary:process.cwd()});
  runtime.execute=async(_,ticket,proof,child,budget)=>{
    db.recordStartup(id,{phase:'runtime',side:'project',exception:'NullReferenceException',offset:8,
      origin:{path:'Assets/Cleanup.cs',line:12,method:'Cleanup.Stop'},entry:{method:'Runner.Start'}});
    // Pipe the real child through the runtime. No Unity command, file or project writes.
    const code='console.log("Start one\\nStart two");console.error("two '+waitLine+'");'+
      'console.error("x".repeat(66000));console.error("one '+waitLine+'");process.exitCode=1';
    return proc.execute({...spec,file:'-e',args:[code]},ticket,proof,child,{onScriptError:budget.onScriptError});
  };
  await api.work(db,id,token,spec,runtime);
  const row=db.read(id),info=api.info(db,row);
  assert.equal(row.state,'failed',row.reason);
  assert.equal(info.scriptExitCode,1);
  assert.equal(info.evidence[0].state,'incomplete');
  assert.equal(info.evidence[0].file,'Editor.log');
  assert.match(row.reason,/^project runtime: NullReferenceException/);
  assert.doesNotMatch(db.result(id).errors,/two \[ForcedWait\]/);
  assert.deepEqual(info.scriptWait,{side:'project',key:'two',source:'stderr',site:'Example.Prepare',
    operation:'capture admission',elapsedMs:207.8686,request:'7',detail:'12',resource:'0',thread:'1'});
  assert.match(info.reason,/^First script \[ForcedWait\] project two .*NullReferenceException.*Editor\.log check incomplete/);
  assert.equal(info.runtimeEvidence[0].origin.method,'Cleanup.Stop');
  for(const other of [api.info(db,{...row,owner:'other'}),api.info(db,row,false)]){
    assert.equal(other.scriptWait,undefined);
    assert.equal(other.reason,row.reason);
  }
});

for(const mode of ['matched','old','other ticket','changed','other case','passing report','malformed','invalid stage','linked'])
test('script wait uses only a matching fresh failed stage: '+mode,async t=>{
  const {db,api,runtime,root}=fixture(t);
  const spec=waitSpec,[run]=spec.args;
  const id=db.create({...spec,token,version:null});
  if(mode==='other ticket')db.sql('UPDATE job_runs SET run=? WHERE id=?').run('another',id);
  const file=path.join(root,'Logs','Verification',run,mode==='other case'?'tag-one':'tag-two','report.json');
  const body=Buffer.from(mode==='malformed'?'{broken':JSON.stringify({stage:mode==='invalid stage'?'secret/data':'two-part',
    forcedWait:mode==='changed'?waitLine.replace('detail=12','detail=42'):waitLine,passed:mode==='passing report',
    failure:'private cleanup details'}));
  const report=mockFailedReport(t,db,file,body,mode);
  runtime.execute=async(_,ticket,proof,child,budget)=>{
    report.publish();
    const lines='Start one\nStart two\n';
    const errors='tag '+waitLine+'\nother '+waitLine+'\nwarning: two '+waitLine+'\none '+waitLine+' trailing\n'+
      'X'.repeat(4000)+'two '+waitLine+'\ntwo '+waitLine+'\r\none '+waitLine;
    for(let i=0;i<errors.length;i+=5)budget.onScriptError(errors.slice(i,i+5));
    return {code:1,output:lines,errors};
  };
  await api.work(db,id,token,spec,runtime);
  const info=api.info(db,db.read(id));
  assert.equal(info.state,'failed',info.reason);
  assert.equal(info.scriptWait.key,'two');
  assert.equal(info.scriptWait.stage,mode==='matched'?'two-part':undefined);
  assert.equal(info.scriptWait.source,mode==='matched'?'stderr+report':'stderr');
  assert.doesNotMatch(JSON.stringify(info),/private cleanup|secret\/data/);
  assert.equal(report.reads,['matched','changed','invalid stage','passing report','malformed'].includes(mode)?1:0);
  assert.equal(report.closed,report.reads);
});

for(const [code,expected] of [[0,'succeeded'],[75,'review'],[1,'stale']])
test('script wait never overrides '+expected,async t=>{
  const {db,api,runtime,create}=fixture(t),id=create('script');
  const log=editorLog(t,'Editor.log',burstHeader+domainLog(path.resolve('single-project-fixture'))+'start\n');
  runtime.execute=async(_,ticket,proof,child,budget)=>{
    budget.onScriptError('two '+waitLine);
    log.append('exit\n');
    return {code,stale:expected==='stale',output:'Start two\n',errors:'two '+waitLine};
  };
  await api.work(db,id,token,waitSpec,runtime);
  const info=api.info(db,db.read(id));
  assert.equal(info.state,expected,info.reason);
  assert.equal(info.scriptWait,undefined);
  assert.equal(db.testEntry(id).firstScriptWait,undefined);
});

test('script wait legacy display needs an announced case and a complete retained error line on the same ticket',async t=>{
  const {db,api,runtime,create}=fixture(t),id=create('script');
  runtime.execute=async()=>({code:1,output:'Start one\nStart two\n',errors:'two '+waitLine+'\n'});
  await api.work(db,id,token,waitSpec,runtime);
  const row=db.read(id),view=()=>api.info(db,db.read(id));
  assert.equal(view().scriptWait,undefined);
  db.recordTest(id,1,[{side:'project',marker:'[ForcedWait]',state:'incomplete',reason:'No new Editor log bytes.'}]);
  assert.equal(view().scriptWait.source,'stderr-tail');
  assert.match(view().reason,/^Retained script \[ForcedWait\] project two/);
  assert.equal(db.read(id).reason,row.reason);
  assert.equal(db.testEntry(id).firstScriptWait,undefined);
  db.sql('UPDATE jobs SET errors=? WHERE id=?').run(('two '+waitLine+'\n').padEnd(32768,'x'),id);
  assert.equal(view().scriptWait,undefined);
  db.sql('UPDATE jobs SET errors=? WHERE id=?').run('unknown '+waitLine,id);
  assert.equal(view().scriptWait,undefined);
});

for(const mode of ['cli wait','editor wait','clean','silent','rotation','partial','ambiguous','wrong pid',
  'wrong project','wrong argument','long session','unproven','script error'])
test('marker watch binds only the current Editor log: '+mode,async t=>{
  const {api,db,runtime,root,create}=fixture(t),id=create('script');
  const name=mode==='editor wait'?'Editor.log':'EditorCli.log';
  const other=name==='Editor.log'?'EditorCli.log':'Editor.log';
  const header=mode==='wrong pid'?burstHeader.replace('Upm-4','Upm-40'):burstHeader;
  const launch='COMMAND LINE ARGUMENTS:\r\nUnity.exe\r\n-projectpath\r\n'+root+'\r\n-logFile\r\n'+
    path.join(root,'Logs',mode==='wrong argument'?other:name)+'\r\nSuccessfully changed project path to: '+root+'\r\n';
  const initial=(['long session','wrong argument'].includes(mode)?launch:'')+header+
    (['long session','unproven'].includes(mode)?'old\n':domainLog(mode==='wrong project'?root+'2':root))+
    '[ForcedWait] prior run\n'+(mode==='partial'?'[Forced':'');
  const active=editorLog(t,name,initial);
  const old=active.add(other,(mode==='ambiguous'?burstHeader:burstHeader.replace('Upm-4','Upm-8'))+domainLog(root));
  runtime.execute=async(_,ticket,proof,child,budget)=>{
    if(mode==='rotation')active.rotate();
    if(mode==='clean')active.append('normal\n');
    else if(mode==='partial')active.append('Wait] previous line\n');
    else if(mode!=='silent')active.append(waitLine+'\n');
    old.append(mode==='clean'||mode==='partial'?waitLine+'\n':'unrelated\n');
    if(mode==='script error')budget.onScriptError('two '+waitLine);
    return {code:mode==='script error'?1:0};
  };
  await api.work(db,id,token,waitSpec,runtime);
  const view=api.info(db,db.read(id)),[proof]=view.evidence;
  const unbound=['ambiguous','wrong pid','wrong project','wrong argument','unproven'].includes(mode);
  const clear=['clean','partial'].includes(mode);
  if(unbound||clear||['silent','rotation','long session'].includes(mode))assert.equal(view.editorWaits,undefined);
  else assert.equal(view.editorWaits[0].count,1);
  assert.equal(proof.file,unbound?null:name);
  assert.equal(proof.state,clear?'clear':unbound||['silent','rotation'].includes(mode)?'incomplete':'observed');
  assert.equal(view.state,clear?'succeeded':'failed',view.reason);
  assert.equal(view.scriptExitCode,mode==='script error'?1:0);
  if(proof.state==='observed'){
    assert.equal(proof.matches,1);
    assert.equal(proof.offset,Buffer.byteLength(initial));
  }
  if(mode==='script error')assert.equal(view.scriptWait.key,'two');
  if(mode==='long session')assert.equal(view.burst[0].state,'unavailable');
});

for(const wait of [true,false])test('early release seals the CLI log watch at handoff: '+wait,async t=>{
  const {db,runtime,id,projects,release,run,api}=pairedTail(t,{right:'[ForcedWait]'});
  const log=editorLog(t,'EditorCli.log',burstHeader.replace('Upm-4','Upm-5')+domainLog(projects.right));
  runtime.execute=async(_spec,_id,_proof,child)=>{
    child(process.pid);
    log.append(wait?waitLine+'\n':'done\n');
    await release();
    log.append(waitLine+'\n');
    return {code:0};
  };
  await run();
  const {evidence}=db.testReport(id);
  assert.equal(evidence.length,1);
  assert.equal(evidence[0].file,'EditorCli.log');
  assert.equal(evidence[0].matches,wait?1:0);
  const captured=api.info(db,db.read(id)).editorWaits;
  assert.equal(captured?.[0].count,wait?1:undefined);
  if(wait)assert.equal(captured[0].side,'right');
  assert.equal(db.read(id).state,wait?'failed':'succeeded',db.read(id).reason);
});

for(const sample of ['four','clean','rotate','truncate','absent'])test('script exit and fresh Editor log evidence remain distinct: '+sample,async t=>{
  const {db,api,runtime,create}=fixture(t);
  const id=create('script');
  const log=editorLog(t,'Editor.log',burstHeader+domainLog(path.resolve('single-project-fixture'))+'[ForcedWait] before this ticket\n');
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

test('registered borrowed listener check is installed in the census child without changing the capture script',async t=>{
  const rule={side:'right',command:'vm_pt_host_state',classify:r=>r?.phase};
  const actions={census:{file:'Capture.mjs',test:true,play:'left',verify:true,allowHost:()=>true,listenerHandoff:rule}};
  const {api,db,root,create,projects}=fixture(t,true,{actions,directory:process.cwd()});
  const file=path.join(root,'Tools/Capture.mjs'),real=fs.realpathSync;
  t.mock.method(fs,'realpathSync',(name,...args)=>name===file?file:real(name,...args));
  const id=create('census');
  assert.ok(db.register(id,token)&&db.claim(id,token)&&db.seal(id,token)&&db.start(id,token,'revision'));
  const initialEditors={right:{pid:5,scene:'Assets/Host.unity',stable:true,paused:false,dirty:false,playing:true,idleHost:true}};
  db.armTest(id,token,null,{initialEditors});
  db.child(id,process.pid);
  t.mock.method(process.getBuiltinModule('node:sqlite'),'DatabaseSync',function(){return db.db;});
  const previous={UNITY_QUEUE_TICKET:process.env.UNITY_QUEUE_TICKET,UNITY_QUEUE_PROOF:process.env.UNITY_QUEUE_PROOF,
    UNITY_QUEUE_TEST_INPUTS:process.env.UNITY_QUEUE_TEST_INPUTS};
  const server=api.services.listenerClient('right');
  let reads=0;
  t.mock.method(server,'command',async(_,args)=>{
    assert.equal(args.command,rule.command);
    reads++;
    return {ok:true,result:{phase:'active'}};
  });
  t.mock.method(globalThis,'setInterval',()=>({unref(){}}));
  try{
    process.env.UNITY_QUEUE_TICKET=id;
    process.env.UNITY_QUEUE_PROOF=token;
    process.env.UNITY_QUEUE_TEST_INPUTS=JSON.stringify({file,roots:Object.values(projects),initialEditors,mask:3});
    await api.queueEntry('census',[]);
    assert.equal((await server.automation(rule.command,{}, {timeoutMs:15000})).result.phase,'active');
    await assert.rejects(server.automation(rule.command),/active or starting session/);
    // A later status query still exposes the real occupied host to its caller.
    assert.equal((await server.automation(rule.command)).result.phase,'active');
    await assert.rejects(api.nativeJob(()=>server.automation('vm_auto_editor_play_mode',{action:'stop'}),db,id,token),
      {code:'listener_preflight'});
    assert.equal(db.read(id).requested,null);
    assert.equal(reads,3);
  }finally{
    server.close();
    for(const [key,value] of Object.entries(previous)){
      if(value===undefined)delete process.env[key];
      else process.env[key]=value;
    }
  }
});

function borrowedFixture(t,changes={}){
  const {db,id,api,projects}=progressFixture(t,{boundaries:true,paired:true});
  const {left:peer,right:root}=projects;
  const spec={test:true,mask:3,allowHost:true,file:'Capture.mjs'};
  const old={pid:5,scene:'Assets/Host.unity',stable:true,paused:false,dirty:false,playing:true,idleHost:true};
  const states=[],notes=[],checks=[];
  let at=0;
  const entry={initialEditors:{right:old},file:spec.file};
  const context={spec,roots:{left:peer,right:root},masks:{left:1,right:2},entry,now:()=>at,
    note:value=>notes.push(value),pause:async ms=>{at+=ms;},
    inspectEditors:async(mask,_,{before})=>{
      assert.equal(mask,2);
      assert.deepEqual(before,[{...old,side:'right'}]);
      checks.push(at);
      return [{...old,side:'right',...states.shift()}];
    },...changes};
  const rule={side:'right',command:'vm_pt_host_state',classify:result=>result?.phase};
  const guard=borrowedListener(rule,context);
  return {api,db,id,guard,spec,entry,context,rule,states,notes,checks,peer,root};
}

test('borrowed listener checks only the first registered empty read and returns a fresh idle observation',async t=>{
  const {guard,checks,root,peer,states,notes,rule,context}=borrowedFixture(t);
  const closing={idleHost:false,hostActivity:'closing'};
  states.push(closing,{});
  assert.equal(borrowedListener(undefined,context),undefined);
  assert.equal(borrowedListener(rule,{...context,entry:{...context.entry,file:'Other.mjs'}}),undefined);
  assert.equal(borrowedListener(rule,{...context,entry:{file:context.entry.file,initialEditors:{right:{playing:false}}}}),undefined);
  assert.equal(guard.take(peer,rule.command,{}),undefined);
  assert.equal(guard.take(root,rule.command,{action:'not-a-read'}),undefined);
  assert.equal(guard.take(root,'vm_auto_editor_state',{}),undefined);
  const read=guard.take(root,rule.command,{});
  const initial={result:{phase:'closing'}},fresh={result:{phase:'idle'}},replies=[initial,fresh];
  const response=await read(()=>replies.shift());
  assert.equal(response,fresh);
  assert.equal(initial.result.phase,'closing');
  assert.equal(guard.take(root,rule.command,{}),undefined);
  assert.deepEqual(checks,[1000,2000]);
  assert.equal(replies.length,0);
  assert.match(notes[0],/closing/);
  assert.equal(notes.at(-1),'');
  await guard.beforePlay(peer,true);
  assert.deepEqual(checks,[1000,2000,2000]);
  await guard.beforePlay(peer,false);
  await assert.rejects(guard.beforePlay(root,true),/borrowed/);
  await assert.rejects(guard.beforePlay(root,false),/borrowed/);
  assert.equal(checks.length,3);
});

for(const mode of ['busy','failed','unconfirmed','reopened','busy during close','PID','scene','paused','dirty','stopped','unreachable','closing timeout'])
test('borrowed listener does not grant Play or follow an unproven handoff: '+mode,async t=>{
  const {guard,checks,root,states,rule}=borrowedFixture(t);
  const closing={idleHost:false,hostActivity:'closing'};
  const changed={PID:{pid:99},scene:{scene:'Other'},paused:{paused:true},dirty:{dirty:true},stopped:{playing:false},
    unreachable:{stable:false,pending:true},'busy during close':{idleHost:false,hostActivity:'active'}};
  if(mode==='closing timeout')for(let i=0;i<32;i++)states.push(closing);
  else if(changed[mode])states.push(changed[mode]);
  const phase=mode==='busy'?'active':['failed','unconfirmed'].includes(mode)?mode:'closing';
  let reads=0;
  await assert.rejects(guard.take(root,rule.command,{})(
    ()=>({result:{phase:++reads===1?phase:'active'}})),/Play not requested/);
  assert.equal(reads,mode==='reopened'?2:1);
  if(phase!=='closing')assert.deepEqual(checks,[]);
  if(mode==='closing timeout')assert.equal(checks.at(-1),29000);
});

for(const mode of ['idle','busy','stopped','version','lost read','lost Play','late rejection'])
test('borrowed listener preflight preserves native dispatch attribution and final input checks: '+mode,async t=>{
  const {api,db,id,guard,peer,root,states,rule,checks}=borrowedFixture(t);
  const env={UNITY_QUEUE_TICKET:process.env.UNITY_QUEUE_TICKET,UNITY_QUEUE_TEST_INPUTS:process.env.UNITY_QUEUE_TEST_INPUTS};
  t.after(()=>{for(const [key,value] of Object.entries(env)){
    if(value==null)delete process.env[key];
    else process.env[key]=value;
  }});
  process.env.UNITY_QUEUE_TICKET=id;
  const roots=[peer,root];
  mockLstat(t,()=>({isSymbolicLink:()=>false,isFile:()=>true,size:1}));
  t.mock.method(fs,'opendirSync',()=>({readSync:()=>null,closeSync(){}}));
  t.mock.method(fs,'readdirSync',()=>['Example.dll']);
  t.mock.method(fs,'openSync',()=>33);
  t.mock.method(fs,'readSync',(_fd,target)=>Buffer.from('x').copy(target));
  t.mock.method(fs,'fstatSync',()=>({size:1}));
  t.mock.method(fs,'closeSync',()=>{});
  process.env.UNITY_QUEUE_TEST_INPUTS=JSON.stringify({roots,mask:3,
    version:mode==='version'?stamp():inputRevision(roots,{test:true}),assemblies:assemblyRevision(roots)});
  const calls=[];
  const options={commandMode:'oneshot',executablePath:'offline',spawnProcess:(_,args)=>{
    const command=args[args.indexOf('--command')+1];
    calls.push(command);
    if(command!==rule.command&&mode==='lost Play')throw new UnityCliError('cli_deadline','lost Play reply');
    const child=Object.assign(new EventEmitter(),{stdout:new EventEmitter(),stderr:new EventEmitter()});
    queueMicrotask(()=>{
      const result=command===rule.command?{phase:'idle'}:{isPlaying:true};
      child.stdout.emit('data',Buffer.from(JSON.stringify({ok:true,result})));
      child.emit('close',0);
    });
    return child;
  }};
  const client=createUnityCliClient({...options,projectPath:peer});
  const server=createUnityCliClient({...options,projectPath:root});
  const probe=createUnityCliClient({commandMode:'oneshot',projectPath:peer,executablePath:'offline',
    spawnProcess:()=>{throw new Error('read disconnected');}});
  t.after(()=>{client.close();server.close();probe.close();});
  if(mode==='busy')states.push({idleHost:false,hostActivity:'active'});
  if(mode==='stopped')states.push({playing:false});
  // Mark a real CLI read attempt within preflight. Its lost response must
  // never be counted as a Play dispatch or leave the native gate occupied.
  const wrapped=mode==='lost read'?{...guard,beforePlay:async()=>probe.request(['status'])}:guard;
  bindTestListener(id,wrapped);
  assert.equal((await server.automation(rule.command,{})).result.phase,'idle');
  const start=()=>api.nativeJob(async()=>{
    if(mode==='late rejection'){
      await client.automation('vm_auto_editor_play_mode',{action:'play'});
      throw new UnityCliError('listener_preflight','after dispatch');
    }
    return client.automation('vm_auto_editor_play_mode',{action:'play'});
  },db,id,token);
  if(mode==='idle')await start();
  else await assert.rejects(start(),{code:mode==='version'?'stale_test_inputs':mode==='lost Play'?'cli_deadline':'listener_preflight'});
  assert.equal(checks.length,mode==='lost read'?0:1);
  const sent=['idle','lost Play','late rejection'].includes(mode);
  assert.equal(calls.filter(name=>name==='vm_auto_editor_play_mode').length,sent?1:0);
  assert.equal(db.read(id).requested,['lost Play','late rejection'].includes(mode)?'native':null);
});

for(const mode of ['drained','still closing','active','unknown','replacement','dirty','failed','late wake'])
test('listener drain at the restore deadline needs a fresh matching pair before releasing the failed script: '+mode,async t=>{
  const {db,api,runtime,create}=fixture(t,true,{actions:{census:{test:true,file:'Capture.mjs'}}});
  const id=create('census'),other=create('compile','other');
  db.register(other,token);
  const left={...ready,side:'left',dirty:false,scene:'Assets/Play.unity'};
  const right={...left,side:'right',pid:5,playing:true,idleHost:true,scene:'Assets/Listener.unity'};
  const spec={kind:'census',test:true,allowHost:true,mask:3,build:0};
  let time=0,ran=0,checks=0,peerChecks=0;
  runtime.now=()=>time;
  runtime.refreshState=async()=>[{...state,side:'left'},{...state,side:'right'}];
  runtime.execute=async()=>{ran++;return {code:1,errors:'Listener was in use at handoff.'};};
  runtime.inspectEditors=async mask=>{
    if(!ran)return [left,right];
    if(mask===1){peerChecks++;return [left];}
    assert.equal(mask,2);
    checks++;
    if(checks>1){
      if(mode==='replacement')return [{...right,pid:7}];
      if(mode==='dirty')return [{...right,dirty:true}];
      if(mode==='drained')return [right];
    }
    return [{...right,idleHost:false,failedHost:mode==='failed',
      hostActivity:mode==='active'?'active':['failed','unknown'].includes(mode)?undefined:'closing'}];
  };
  runtime.pause=async()=>{
    assert.equal(db.claim(other,token),false);
    assert.equal(db.read(id).state,'running');
    if(!['failed','unknown','active'].includes(mode))assert.match(db.read(id).reason,/sessions are closing/);
    time=mode==='late wake'?190000:180000;
  };
  await api.work(db,id,token,spec,runtime);
  const view=api.info(db,db.read(id));
  assert.equal(ran,1);
  assert.equal(view.scriptExitCode,1);
  assert.equal(checks,['active','failed','unknown','late wake'].includes(mode)?1:2);
  assert.equal(view.state,mode==='drained'?'failed':'review',view.reason);
  assert.equal(view.restoration.confirmed,mode==='drained');
  assert.equal(db.claim(other,token),mode==='drained');
  if(mode==='drained')assert.ok(peerChecks>=2);
});

for(const mode of ['Play exit','listener busy','status outage','host timeout','identity changed','deadline'])
test('post-script restoration uses the original roles and reports bound read costs: '+mode,async t=>{
  const hosts=[],pause=Promise.withResolvers(),resume=Promise.withResolvers();
  let time=1000,started=false,again=false,tests=0,refreshes=0;
  const {api,db,runtime,projects,create}=fixture(t,true,{inspectHost:async(_,role)=>{
    hosts.push(role);
    time+=7;
    if(role==='right'&&!again&&mode==='host timeout')throw new UnityCliError('cli_deadline','timeout');
    return role==='right'&&(again||mode!=='listener busy'&&mode!=='deadline');
  }});
  const id=create('script'),other=create('compile','other');
  db.register(other,token);
  const left={...ready,side:'left',dirty:false,scene:'Assets/Play.unity'};
  const right={...left,side:'right',pid:5,playing:true,idleHost:true,scene:'Assets/Listener.unity'};
  const spec={kind:'script',test:true,allowHost:true,mask:3,build:0};
  assert.match(api.services.obstacle(spec,[{...left,playing:true}]),/outside this queue/);
  runtime.inspectEditors=async(...args)=>started?api.services.inspectEditors(...args):[left,right];
  runtime.now=()=>time;
  runtime.execute=async()=>{started=true;tests++;return {code:0};};
  runtime.refreshState=async()=>{refreshes++;return [{...state,side:'left'},{...state,side:'right'}];};
  runtime.pause=async ms=>{
    pause.resolve();
    await resume.promise;
    time+=mode==='deadline'?181000:ms;
    again=true;
  };
  t.mock.method(UnityCliClient.prototype,'request',async function(){
    const projectPath=this.projectPath,b=projectPath===projects.right;
    time+=20;
    if(b&&mode==='status outage'&&!again){
      const code='STATUS_ALL_UNREACHABLE';
      throw new UnityCliError('cli_command_failed',code,{response:{envelope:{errors:[{code}]}}});
    }
    return {envelope:{data:{instances:[{projectPath,role:'main',state:'ready',
      pid:b?right.pid:mode==='identity changed'&&again?66:left.pid}]}}};
  });
  t.mock.method(UnityCliClient.prototype,'automation',async function(name){
    assert.equal(name,'vm_auto_editor_state');
    const b=this.projectPath===projects.right;
    time+=12;
    return {result:{projectPath:this.projectPath,isPlaying:b||!again&&['Play exit','identity changed'].includes(mode),
      isPaused:false,isIdle:true,sceneDirty:false,isCompiling:false,isUpdating:false,isChangingPlayMode:false,
      activeScenePath:b?right.scene:left.scene}};
  });
  const ticket=api.work(db,id,token,spec,runtime);
  try{
    await Promise.race([pause.promise,ticket]);
    await flush();
    const row=db.read(id),view=api.info(db,row),blocked=api.info(db,db.read(other)).blockingTest;
    assert.equal(row.state,'running',row.reason);
    assert.equal(view.scriptExitCode,0);
    assert.equal(view.blockingSource,undefined);
    assert.doesNotMatch(row.reason,/outside this queue/);
    const slow=['Play exit','identity changed'].includes(mode)?'left':'right';
    const expected=slow==='left'?/return to Edit Mode/:mode==='status outage'?/STATUS_ALL_UNREACHABLE/:
      mode==='host timeout'?/inspectHost.*cli_deadline/:/original listener not yet confirmed idle/;
    assert.match(row.reason,expected);
    assert.equal(view.testProgress.stage,'script-exited');
    assert.deepEqual(blocked.restoration,view.testProgress.restoration);
    assert.doesNotMatch(JSON.stringify(blocked),/lastUnmet|\.unity|PID|path|\.cs/);
    assert.equal(blocked.restoration.editors.find(s=>s.side===slow).step,'retry');
    assert.equal(db.claim(other,token),false);
    assert.equal(refreshes,1);
    assert.ok(!hosts.includes('left'));
  }finally{resume.resolve();await ticket;}
  const final=api.info(db,db.read(id)),ok=!['identity changed','deadline'].includes(mode);
  assert.equal(tests,1);
  assert.equal(final.state,ok?'succeeded':'review',final.reason);
  assert.equal(final.restoration.confirmed,ok);
  assert.equal(final.restoration.elapsedMs,time-1000);
  assert.equal(refreshes,ok?2:1);
  assert.ok(!hosts.includes('left'));
  for(const editor of final.restoration.editors){
    assert.equal(Object.values(editor.spentMs).reduce((a,b)=>a+b,0),final.restoration.elapsedMs);
    assert.ok(editor.spentMs.status>0);
    if(editor.lastUnmet)assert.equal(editor.lastUnmetStep,mode==='status outage'?'status':
      editor.side==='left'?'vm_auto_editor_state':'inspectHost');
  }
  if(!ok)assert.equal(db.claim(other,token),false);
  if(mode==='identity changed')assert.match(final.reason,/instance changed/);
  if(mode==='deadline')assert.match(final.reason,/original listener not yet confirmed idle/);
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

for(const change of ['none','exact source','exact metadata','during compile','after release','DLL after release'])
test('derive linked and retained stamps without re-opening inputs inside a check: '+change,async t=>{
  const {api,db,create,runtime,projects}=fixture(t,true);
  const roots=Object.values(projects),file=path.join(projects.left,'Tools','Test.mjs');
  const spec={...followSpec,file,release:'right'};
  const bytes=new Map(),reads=[];
  const source=side=>path.join(projects[side],'Assets','Example.cs');
  const dll=side=>path.join(projects[side],'Library','ScriptAssemblies','Example.dll');
  for(const side of Object.keys(projects)){
    bytes.set(source(side),Buffer.from('src-'+side));
    bytes.set(dll(side),Buffer.from('dll-'+side));
  }
  let settings=1n;
  const stat=fs.statSync,read=fs.readFileSync;
  t.mock.method(fs,'statSync',(p,...args)=>p===file?{size:4}:stat(p,...args));
  t.mock.method(fs,'readFileSync',(p,...args)=>p===file?Buffer.from('test'):read(p,...args));
  t.mock.method(fs,'opendirSync',dir=>{
    const names={Assets:['Example.cs'],ProjectSettings:['Settings.asset'],Packages:['manifest.json']}[path.basename(dir)];
    return {closeSync(){},readSync(){
      const name=names.shift();
      return name&&{name,isSymbolicLink:()=>false,isDirectory:()=>false};
    }};
  });
  mockLstat(t,(p,opts)=>({
    isSymbolicLink:()=>false,isFile:()=>bytes.has(p),
    size:opts?.bigint?BigInt(bytes.get(p)?.length??0):bytes.get(p)?.length,
    mtimeNs:p===path.join(projects.right,'ProjectSettings','Settings.asset')?settings:1n
  }));
  t.mock.method(fs,'readdirSync',()=>['Example.dll','Example.pdb']);
  t.mock.method(fs,'openSync',name=>{
    assert.ok(bytes.has(name));
    reads.push(name);
    return {data:bytes.get(name),at:0};
  });
  t.mock.method(fs,'fstatSync',fd=>({size:fd.data.length}));
  t.mock.method(fs,'readSync',(fd,target,offset,length)=>{
    const n=fd.data.copy(target,offset,fd.at,fd.at+Math.min(3,length));
    fd.at+=n;
    return n;
  });
  t.mock.method(fs,'closeSync',()=>{});
  const compiled=Object.fromEntries(Object.entries(projects).map(([side,root])=>[side,inputRevision([root],{test:true})]));
  const pair=inputRevision(roots,spec),single=inputRevision([projects.left],spec);
  const allDlls=assemblyRevision(roots),oneDll=assemblyRevision([projects.left]);
  assert.notEqual(single,compiled.left);
  const parent=create('migration');
  db.register(parent,token);db.claim(parent,token);db.start(parent,token,null);
  db.requestMigration(parent,'final');
  const id=db.create({...spec,version:api.services.entryRevision(spec),token,followFinish:true});
  db.complete(parent,'succeeded',{code:0,compiled});
  reads.length=0;
  const previous=process.env.UNITY_QUEUE_TEST_INPUTS;
  t.after(()=>{
    if(previous===undefined)delete process.env.UNITY_QUEUE_TEST_INPUTS;
    else process.env.UNITY_QUEUE_TEST_INPUTS=previous;
  });
  process.env.UNITY_QUEUE_TEST_INPUTS=JSON.stringify({roots,mask:3});
  const rewrite=name=>bytes.get(name)[0]^=1;
  if(change==='exact source')rewrite(source('left'));
  if(change==='exact metadata')settings++;
  runtime.assemblies=api.services.assemblies;
  runtime.revision=api.services.revision;
  runtime.inspectEditors=async mask=>[{...ready,side:'left',scene:'A',dirty:false},
    {...ready,side:'right',scene:'B',dirty:false,pid:5}].filter((_,i)=>mask&(1<<i));
  runtime.refreshState=async mask=>['left','right'].filter((_,i)=>mask&(1<<i)).map(side=>({...state,side}));
  let builds=0,runs=0;
  runtime.compile=async()=>{
    builds++;
    if(change==='during compile')rewrite(source('right'));
    return {code:0};
  };
  runtime.execute=async(task,ticket,proof,child,{guard})=>{
    runs++;
    assert.equal(guard.version,pair);
    assert.equal(guard.assemblies,allDlls);
    const {keep}=db.testReport(id,true).plan;
    assert.equal(keep.version,single);
    assert.equal(keep.assemblies,oneDll);
    assert.deepEqual(reads,[source('left'),source('right'),dll('left'),dll('right'),source('left'),source('right')]);
    child(process.pid);
    await api.releaseEditor('right',db,id,token,runtime);
    rewrite(source('right')); // no longer owned
    if(change==='after release')rewrite(source('left'));
    if(change==='DLL after release')rewrite(dll('left'));
    return {code:0};
  };
  await api.work(db,id,token,spec,runtime);
  const row=db.read(id);
  assert.equal(row.state,change==='none'?'succeeded':'stale',row.reason);
  assert.equal(builds,change.startsWith('exact')?0:1);
  assert.equal(runs,change==='during compile'?0:builds);
  if(runs)assert.deepEqual(reads.slice(6),[source('left'),source('right'),dll('left'),dll('right'),source('left'),dll('left')]);
});

test('same-size DLL replacement changes the assembly fingerprint even with unchanged file stamps',t=>{
  const root=path.resolve('assembly-fixture');
  let bytes=Buffer.from('old');
  mockLstat(t,()=>({isSymbolicLink:()=>false,isFile:()=>true,size:3}));
  t.mock.method(fs,'readdirSync',()=>['Example.dll','Example.pdb']);
  t.mock.method(fs,'openSync',()=>33);
  t.mock.method(fs,'readSync',(_fd,target)=>bytes.copy(target));
  t.mock.method(fs,'fstatSync',()=>({size:3}));
  t.mock.method(fs,'closeSync',()=>{});
  const prior=assemblyRevision([root]);
  bytes=Buffer.from('new');
  assert.notEqual(prior,assemblyRevision([root]));
});

test('the executing script is an input even outside Assets and only its owner receives the stale path',async t=>{
  const {api,db,root,runtime}=fixture(t);
  const file=path.join(root,'Tools','Suite.mjs');
  let body='old';
  const read=fs.readFileSync,stat=fs.statSync;
  t.mock.method(fs,'readFileSync',(p,...args)=>p===file?Buffer.from(body):read(p,...args));
  t.mock.method(fs,'statSync',(p,...args)=>p===file?{size:3}:stat(p,...args));
  t.mock.method(fs,'opendirSync',()=>({readSync:()=>null,closeSync(){}}));
  const spec={kind:'script',file,test:true,mask:1};
  const id=db.create({...spec,version:api.services.entryRevision(spec),token});
  runtime.revision=(task,shared)=>inputRevision([],task,shared);
  runtime.execute=async(_spec,_id,_token,_child,{guard})=>{
    assert.equal(guard.expectedEntry,api.services.entryRevision(spec));
    assert.doesNotMatch(JSON.stringify(guard),/files|trace/);
    body='new';
    const text=JSON.stringify({...guard,file,roots:[]});
    assert.throws(()=>checkPlayRequest({arguments_json:'{}'},text),/entry script changed/);
    checkPlayRequest({arguments_json:'{"action":"stop"}'},text);
    return {code:0};
  };
  await api.work(db,id,token,spec,runtime);
  const row=db.read(id);
  assert.equal(row.state,'stale',row.reason);
  assert.match(row.reason,/test entry script/);
  assert.doesNotMatch(row.reason,/Suite/);
  assert.equal(api.info(db,{...row,owner:'other'}).inputChanges,undefined);
  assert.equal(api.info(db,row,false).inputChanges,undefined);
  assert.deepEqual(api.info(db,row).inputChanges,{stage:'restore',count:1,truncated:false,
    changes:[{side:'project',path:'Tools/Suite.mjs',change:'script'}]});
});

test('input traces use existing reads and ignore Git, docs, generated asset metadata and released roles',t=>{
  const pair={left:path.resolve('left'),right:path.resolve('right')};
  const pathOf=p=>path.relative(pair.left,p).split(path.sep).join('/');
  let revision=0,opens=0;
  mockLstat(t,file=>({
    isSymbolicLink:()=>false,isFile:()=>true,size:3n,mtimeNs:pathOf(file)==='Assets/A.cs'?1n:BigInt(revision)
  }));
  t.mock.method(fs,'opendirSync',dir=>{
    const names=pathOf(dir)==='Assets'?['.git','A.cs','Keep.unity','Generated.asset.meta','Doc.md',revision?'New.json':'Old.json']:
      dir===path.join(pair.right,'ProjectSettings')?['ProjectSettings.asset']:[];
    assert.notEqual(path.basename(dir),'.git');
    assert.notEqual(path.basename(dir),'Docs');
    return {closeSync(){},readSync(){
      const name=names.shift();
      return name&&{name,isSymbolicLink:()=>false,isDirectory:()=>name==='.git'};
    }};
  });
  t.mock.method(fs,'openSync',()=>++opens);
  t.mock.method(fs,'readSync',(_fd,target)=>Buffer.from(revision?'new':'old').copy(target));
  t.mock.method(fs,'fstatSync',()=>({size:3}));
  t.mock.method(fs,'closeSync',()=>{});
  const before=inputTrace(),after=inputTrace();
  const run=(roots,trace)=>inputRevision(roots,{test:true},{trace});
  const stamp=run(Object.values(pair),before);
  assert.equal(opens,1);
  assert.equal(before.files.size,4);
  assert.equal(stamp,run(Object.values(pair)));
  revision++;
  run([pair.left],after);
  assert.equal(opens,3);
  const diff=inputChanges(pair,null,before,after);
  assert.deepEqual(diff.changes,[
    {side:'left',path:'Assets/A.cs',change:'content'},
    {side:'left',path:'Assets/Keep.unity',change:'mtime'},
    {side:'left',path:'Assets/New.json',change:'added'},
    {side:'left',path:'Assets/Old.json',change:'removed'}
  ]);
  const initial=beforeTestChanges(pair,null,before,after,null);
  assert.deepEqual(initial.categories,['metadata','sources']);
  assert.deepEqual(initial.changes,diff.changes);
  const limited=inputTrace();
  limited.chars=2097152;
  run([pair.left],limited);
  assert.deepEqual(inputChanges(pair,null,before,limited),{stage:'restore',count:0,changes:[],truncated:true});
  assert.deepEqual(beforeTestChanges(pair,null,before,limited,null),
    {stage:'before-test',categories:['metadata','sources'],count:0,changes:[],truncated:true});
  assert.equal(opens,4);
});

test('initialization diagnostics compare project metadata independently of the test script without changing revision bytes',t=>{
  const root=path.resolve('metadata-fixture'),spec={file:'entry',test:true};
  let script='a',mtimeNs=12n;
  t.mock.method(fs,'statSync',()=>({size:1}));
  t.mock.method(fs,'readFileSync',()=>Buffer.from(script));
  mockLstat(t,()=>({isSymbolicLink:()=>false,isFile:()=>true,size:3n,mtimeNs}));
  t.mock.method(fs,'opendirSync',dir=>{
    let config=path.basename(dir)==='ProjectSettings';
    return {closeSync(){},readSync(){
      if(!config)return null;
      config=false;
      return {name:'Settings.asset',isSymbolicLink:()=>false,isDirectory:()=>false};
    }};
  });
  const a={},b={},c={};
  const first=inputRevision([root],spec,a);
  assert.equal(first,inputRevision([root],spec));
  assert.equal(a.metadata,inputRevision([root],{test:true}).split('.')[0]);
  script='b';
  assert.notEqual(first,inputRevision([root],spec,b));
  assert.equal(a.metadata,b.metadata);
  mtimeNs++;
  inputRevision([root],spec,c);
  assert.notEqual(b.metadata,c.metadata);
});

test('test source checks include bytes even if a rewrite preserves size and modification time',t=>{
  const roots=[path.resolve('only-source-fixture')];
  let bytes=Buffer.from('old');
  mockLstat(t,()=>({isSymbolicLink:()=>false,isFile:()=>true,size:3n,mtimeNs:12n}));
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
  const sealed=inputRevision(roots,{exportProduct:'Renderer'});
  const shared={sourceNames:new Map()};
  assert.equal(inputRevision(roots,{test:true},shared),prior);
  assert.equal(shared.sourceNames.get(roots[0]).get('a.cs'),'Assets/A.cs');
  bytes=Buffer.from('new');
  assert.notEqual(prior,inputRevision(roots,{test:true}));
  assert.notEqual(sealed,inputRevision(roots,{exportProduct:'Renderer'}));
});

function patchFixture(t,listener=false,options={}){
  const files=new Map();
  const ctx=listener?listenerFixture(t,undefined,files):fixture(t,true,options,files),{projects}=ctx;
  const original='\uFEFF// 测试\r\nclass A {}\r\n';
  for(const root of Object.values(projects))files.set(path.join(root,'Assets','A.cs'),original);
  const staged=new Map();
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

for(const mode of ['published','drift','cancelled'])
test('an after-section worker makes no Editor calls while parked and checks the combined source before writing: '+mode,async t=>{
  const {api,db,projects,runtime,plan,files}=patchFixture(t);
  const file='Assets/A.cs',target=path.join(projects.left,file),requester='peer';
  const blob=b=>createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
  const rows=Array.from({length:400},(_,i)=>'// line '+(i+1));
  const encode=()=>Buffer.from(rows.join('\n')+'\n');
  const original=encode();
  rows[370]='// camera start';
  const first=encode();
  const snapshot={bytes:first,original,base:blob(original),commit:'1'.repeat(40),mode:'100644',
    history:async()=>original,meta:'abc',binding:'b'.repeat(64)};
  const read=runtime.readSection=async()=>{assert.equal(db.db.isTransaction,false);return snapshot;};
  await fileCommand(db,projects,api.owner,['claim','left',file]);
  const ask=(who,...args)=>sectionCommand(db,projects,who,args,{read});
  const {id}=await ask(requester,'propose','left',file,'295,327,390','--tag','peer');
  await ask(api.owner,'accept',id);
  for(const line of [295,327,390])rows[line-1]+=' peer';
  const combined=encode();
  snapshot.bytes=combined;
  await ask(requester,'review',id);
  Object.assign(snapshot,{original:first,base:blob(first),commit:'2'.repeat(40)});
  files.set(target,combined.toString());
  const args=['left','--after-section',id,'--lines','371-372'];
  assert.throws(()=>api.dispatchSpec('patch',['both',...args.slice(1)]),/one role/);
  const spec=api.dispatchSpec('patch',args);
  const edits=[{path:file,find:'// camera start\n// line 372\n',replace:'// revised\n// new timing\n'}];
  const patch=plan(edits,1);
  const sectionPlan=await planSectionPatch(db,projects,api.owner,spec,patch,read);
  const ticket=db.create({...spec,sectionPlan,token,version:patch.version});
  let calls=0;
  runtime.inspectEditors=async()=>{calls++;return [{...ready,side:'left'}];};
  runtime.refreshState=async()=>[{...state,side:'left'}];
  runtime.pause=async()=>{
    assert.equal(calls,0);assert.equal(files.get(target),combined.toString());
    assert.equal(api.info(db,db.read(ticket)).afterSection.section,id);
    if(mode==='cancelled'){db.cancel(ticket);return;}
    // The real publish verify / release transitions are exercised with
    // simulated Git entries in file-sections.test.mjs.
    db.sql("UPDATE section_patches SET commitId=?,released=1,reservation='used' WHERE id=?").run('3'.repeat(40),ticket);
    await ask(requester,'close',id);
    Object.assign(snapshot,{original:combined,base:blob(combined),commit:'3'.repeat(40)});
    if(mode==='drift')snapshot.meta='changed';
  };
  await api.work(db,ticket,token,{...spec,bytes:Buffer.from(JSON.stringify(edits))},runtime);
  const row=db.read(ticket);
  assert.equal(row.state,mode==='published'?'succeeded':mode==='drift'?'stale':'cancelled',row.reason);
  assert.equal(calls,mode==='cancelled'?0:1);
  assert.equal(files.get(target),mode==='published'?patch.files[0].text:combined.toString());
  assert.equal(!!row.started,mode==='published');
});

function patchPair(t,paired=false,options={}){
  const ctx=patchFixture(t,false,options),{db,api,edits,plan,runtime}=ctx;
  const changed=paired?edits:edits.slice(0,1),mask=paired?3:1;
  const request={kind:'patch',mask,bytes:Buffer.from(JSON.stringify(changed))};
  const parent=db.create({kind:'patch',mask,token,version:plan(changed,mask).version});
  const spec={...followSpec,afterPatch:parent,build:mask};
  const submit=(fields={})=>db.create({...spec,token,version:null,...fields});
  const publish=()=>api.work(db,parent,token,request,runtime);
  return {...ctx,parent,submit,spec,publish};
}

for(const mode of ['entry','timestamp','failed-compile'])test('after-patch keeps private pre-test drift without arming: '+mode,async t=>{
  const {api,db,submit,parent,publish,spec,runtime,files,projects}=patchPair(t);
  spec.file=path.join(projects.left,'Tools','Suite.mjs');
  const scene=path.join(projects.right,'Assets','Keep.unity');
  files.set(spec.file,'old');
  files.set(scene,'unchanged');
  t.mock.method(fs,'statSync',file=>({size:files.get(file).length}));
  const id=submit({version:api.services.entryRevision(spec)});
  await publish();
  assert.equal(db.read(parent).state,'succeeded');
  let scans=0,mtimeNs=1n,compiled=false;
  const stat=fs.lstatSync;
  mockLstat(t,(file,...args)=>file===scene?
    {...stat(file,...args),mtimeNs}:stat(file,...args));
  t.mock.method(fs,'opendirSync',dir=>{
    let next=dir===path.dirname(scene);
    if(next)scans++;
    return {closeSync(){},readSync(){
      if(!next)return null;
      next=false;
      return {name:'Keep.unity',isSymbolicLink:()=>false,isDirectory:()=>false};
    }};
  });
  const entry=mode!=='timestamp';
  await api.work(db,id,token,spec,{...runtime,revision:api.services.revision,
    async compile(mask){
      assert.equal(mask,1);
      compiled=true;
      if(entry)files.set(spec.file,'new');
      else mtimeNs++;
      return {code:mode==='failed-compile'?1:0};
    },
    async execute(){assert.fail('changed inputs reached the test');}
  });
  const row=db.read(id),info=api.info(db,row);
  assert.equal(row.state,'stale',row.reason);
  assert.equal(compiled,true);
  assert.equal(scans,2);
  assert.equal(info.testStage,'not-armed');
  assert.equal(db.testEntry(id),undefined);
  assert.doesNotMatch(row.reason,/Suite|Keep/);
  assert.equal(api.info(db,{...row,owner:'other'}).inputChanges,undefined);
  assert.equal(api.info(db,row,false).inputChanges,undefined);
  assert.deepEqual(info.inputChanges,{stage:'before-test',count:1,truncated:false,
    categories:[entry?'script':'metadata'],changes:[entry?{side:'left',path:'Tools/Suite.mjs',change:'script'}:
      {side:'right',path:'Assets/Keep.unity',change:'mtime'}]});
});

for(const when of ['queued','published','history','paired'])test('after-patch binds the exact publication and compiles before testing: '+when,async t=>{
  const {api,db,submit,parent,publish,spec,runtime,files,projects}=patchPair(t,when==='paired');
  let id;
  if(when==='queued'||when==='paired'){
    id=submit();
    const info=api.info(db,db.read(id));
    assert.equal(info.afterPatch.id,parent);
    assert.equal(info.afterPatch.confirmed,false);
    assert.equal(db.blocker(db.read(id)).id,parent);
  }
  await publish();
  assert.equal(db.read(parent).state,'succeeded',db.read(parent).reason);
  id??=submit();
  if(when==='history')for(let i=0;i<70;i++){
    const other=db.create({kind:'compile',mask:1,token,version:null,who:'other'});
    db.cancel(other,'other');
  }
  const view=api.info(db,db.read(id));
  assert.equal(view.afterPatch.confirmed,true);
  assert.equal(view.afterPatch.guard,undefined);
  assert.doesNotMatch(JSON.stringify(db.patchDependency(id,true)),/class B|single-project-fixture|second-project-fixture/);
  assert.equal(db.patchDependency(id,true).guard.files.length,when==='paired'?2:1);
  const calls=[];
  if(when!=='paired')files.set(path.join(projects.right,'Assets/A.cs'),'unrelated');
  await api.work(db,id,token,spec,{...runtime,
    async compile(mask){calls.push(mask);return {code:0};},
    async execute(){calls.push('test');return {code:0};}
  });
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.deepEqual(calls,[spec.build,'test']);
});

for(const mode of ['cancelled','stale','timeout','partial','no receipt','wrong owner','worker lost link'])
test('after-patch never dispatches on publication failure or lost proof: '+mode,async t=>{
  const {db,api,submit,parent,publish,spec,runtime,files,projects}=patchPair(t,mode==='partial');
  const id=submit();
  if(mode==='cancelled')db.cancel(parent);
  else if(mode==='stale'){
    files.set(path.join(projects.left,'Assets/A.cs'),'unrelated');await publish();
  }else if(mode==='timeout')db.complete(parent,'failed',{reason:'Queue wait expired before dispatch.'},['queued']);
  else if(mode==='partial'){
    fs.renameSync.mock.mockImplementationOnce(()=>{throw Error('interrupted');},1);
    await publish();
    assert.match(files.get(path.join(projects.left,'Assets/A.cs')),/class B/);
    assert.match(files.get(path.join(projects.right,'Assets/A.cs')),/class A/);
    assert.equal(db.read(parent).state,'review');
  }else if(mode==='no receipt'){
    db.register(parent,token);assert.ok(db.claim(parent,token)&&db.start(parent,token,db.read(parent).version));
    db.complete(parent,'succeeded',{code:0});
  }else{
    await publish();
    if(mode==='wrong owner')db.sql("UPDATE jobs SET owner='other' WHERE id=?").run(parent);
    else delete spec.afterPatch;
  }
  if(!['wrong owner','worker lost link'].includes(mode)){
    assert.equal(db.read(id).state,'stale');
    assert.throws(()=>submit(),/Patch #|publication receipt/);
  }
  let touched=0;
  await api.work(db,id,token,spec,{...runtime,async inspectEditors(){touched++;throw Error('unexpected');}});
  assert.equal(touched,0);
  assert.equal(db.read(id).state,'stale',db.read(id).reason);
  assert.equal(db.read(id).started,null);
  assert.match(db.read(id).reason,/patch/i);
});

for(const mode of ['source','sidecar','compile','restore'])test('after-patch checks actual bytes and sidecars: '+mode,async t=>{
  const {db,api,parent,submit,spec,runtime,publish,files,projects,original}=patchPair(t,true);
  const key=path.join(projects.right,'Assets/A.cs');
  const id=submit();
  await publish();
  assert.equal(db.read(parent).state,'succeeded');
  if(mode==='source')files.set(key,original);
  if(mode==='sidecar')files.set(key+'.meta','changed guid');
  const calls=[];
  await api.work(db,id,token,spec,{...runtime,
    async compile(){calls.push('compile');if(mode==='compile')files.set(key,original);return {code:0};},
    async execute(){calls.push('test');if(mode==='restore')files.set(key,original);return {code:0};}
  });
  const info=api.info(db,db.read(id));
  assert.equal(info.state,'stale',info.reason);
  assert.match(info.reason,/Protected/);
  assert.deepEqual(calls,mode==='restore'?['compile','test']:mode==='compile'?['compile']:[]);
  assert.equal(info.protectedChanges[0].files[0].path,mode==='sidecar'?'Assets/A.cs.meta':'Assets/A.cs');
  assert.equal(info.protectedChanges[0].files[0].side,'right');
});

for(const mode of ['approved','anchored','shifted','moved boundary','already remapped','changed selection','changed again','approval closed',
  'metadata','receipt','old receipt','unrelated prior','during compile','during test'])
test('after-patch owner can review disjoint work on the same split without changing a sibling: '+mode,async t=>{
  const {api,db,projects,plan,files,runtime}=patchFixture(t);
  const side='left',file='Assets/A.cs',target=path.join(projects.left,file);
  const anchored=['anchored','shifted','moved boundary'].includes(mode);
  // With only two prior rows, the start of the file is part of the anchor.
  const prefix=mode==='shifted'?6:0,selection=anchored?(prefix+3)+',after:'+(prefix+5)+'+1':'3';
  const lines=Array.from({length:18+prefix},(_,i)=>'// source '+(i+1-prefix));
  const encode=()=>Buffer.from(lines.join('\n')+'\n');
  const original=encode();
  const snapshot={bytes:original,original,base:createHash('sha1').update('blob '+original.length+'\0').update(original).digest('hex'),
    commit:'1'.repeat(40),mode:'100644',meta:null,binding:'b'.repeat(64)};
  const read=async()=>{assert.equal(db.db.isTransaction,false);return snapshot;};
  const ask=(who,...args)=>sectionCommand(db,projects,who,args,{read});
  const output=[];
  t.mock.method(console,'log',value=>output.push(JSON.parse(value)));
  t.mock.method(console,'error',()=>{});
  await fileCommand(db,projects,'peer',['claim',side,file]);
  const {id:section}=await ask(api.owner,'propose',side,file,selection,'--tag','census');
  await ask('peer','accept',section);
  if(mode==='unrelated prior')lines[14]+=' first';
  files.set(target,encode().toString());
  const edits=[{path:file,find:'// source 3\n',replace:'// my edit\n'}];
  if(anchored)edits.push({path:file,find:'// source 5\n',replace:'// source 5\n// my insertion\n'});
  const request={kind:'patch',mask:1,bytes:Buffer.from(JSON.stringify(edits))};
  const parent=db.create({kind:'patch',mask:1,token,version:plan(edits,1).version});
  const spec={...followSpec,afterPatch:parent,build:1};
  const id=db.create({...spec,token,version:null}),sibling=db.create({...spec,token,version:null});
  const position=db.read(id).seq;
  await api.work(db,parent,token,request,runtime);
  assert.equal(db.read(parent).state,'succeeded',db.read(parent).reason);
  lines[prefix+2]='// my edit';
  if(anchored)lines.splice(prefix+5,0,'// my insertion');
  // This control simulated an extra change before the atomic patch.
  // The approved section covers the original pre-image only.
  if(mode==='unrelated prior')lines[14]='// source 15';
  snapshot.bytes=encode();
  await ask(api.owner,'review',section);
  if(mode==='old receipt'){
    const legacy=db.patchDependency(id,true).guard;
    delete legacy.files[0].before;
    db.sql('UPDATE patch_receipts SET guard=? WHERE id=?').run(JSON.stringify(legacy),parent);
  }
  const published=db.patchDependency(id,true).guard;
  if(mode==='shifted'||mode==='moved boundary')lines.unshift('// peer insertion');
  else lines[16]+=' other';
  if(mode==='changed selection')lines[2]+=' overlap';
  snapshot.bytes=encode();
  files.set(target,snapshot.bytes.toString());
  if(mode==='metadata')files.set(target+'.meta','changed');
  const remap=()=>ask(api.owner,'recheck',section);
  if(mode==='already remapped')await remap();
  await api.main(['inspect-inputs',id],db);
  const preview=output.at(-1);
  const blocked=['metadata','old receipt','unrelated prior'].includes(mode);
  assert.equal(preview.result,blocked?'blocked':'review-candidate');
  assert.equal(preview.files[0].path,file);
  assert.doesNotMatch(JSON.stringify(preview),/my edit|my insertion|--verified/);
  await api.main(['status',id],db);
  assert.equal(output.at(-1).patchInputWarning.count,mode==='metadata'?2:1);
  assert.equal(await api.main(['wait',id,'0','--until-progress'],db),3);
  assert.equal(output.at(-1).waitReason,'patch-input-change');
  const calls=[];
  let reviewed=false;
  await api.work(db,id,token,spec,{...runtime,
    async pause(){
      assert.ok(!reviewed&&!blocked);
      reviewed=true;
      assert.equal(db.read(id).requested,'input-review');
      const review=db.inputReview(id);
      assert.equal(review.files[0].section.id,section);
      assert.equal(db.window(id),undefined);
      if(mode!=='already remapped'){
        assert.deepEqual(review.recheck,['files','recheck',section]);
        assert.equal(review.confirm,undefined);
        assert.equal(await api.main(['wait',id,'0'],db),3);
        assert.equal(output.at(-1).waitReason,'input-review');
        if(mode==='changed selection'||mode==='moved boundary'){
          const denial=await remap();
          assert.deepEqual(denial.checked,[]);
          assert.equal(denial.conflicts[0].id,section);
          assert.equal(db.inputReview(id).confirm,undefined);
          return db.cancel(id);
        }
        assert.deepEqual((await remap()).conflicts,[]);
      }
      const {confirm}=db.inputReview(id);
      assert.ok(confirm);
      if(mode==='approval closed')await ask(api.owner,'close',section);
      if(mode==='receipt')db.sql('DELETE FROM patch_receipts WHERE id=?').run(parent);
      if(mode==='changed again')files.set(target,files.get(target)+'// extra\n');
      if(['approval closed','receipt','changed again'].includes(mode)){
        await assert.rejects(api.main(confirm,db));
        return db.cancel(id);
      }
      await api.main(confirm,db);
      assert.equal(db.read(id).state,'queued');
      assert.equal(db.read(id).seq,position);
      assert.deepEqual(db.patchDependency(sibling,true).guard,published);
      assert.notDeepEqual(db.patchDependency(id,true).guard,published);
    },
    async compile(){calls.push('compile');if(mode==='during compile')files.set(target,'new');return {code:0};},
    async execute(){calls.push('test');if(mode==='during test')files.set(target,'changed');return {code:0};}
  });
  assert.equal(reviewed,!blocked,JSON.stringify({state:db.read(id).state,reason:db.read(id).reason,result:db.result(id),calls}));
  const ok=['approved','anchored','shifted','already remapped'].includes(mode);
  if(mode==='shifted')assert.equal(db.inputReview(id).files[0].section.selection,selection);
  assert.equal(db.read(id).state,ok?'succeeded':blocked||mode.startsWith('during')?'stale':'cancelled',db.read(id).reason);
  assert.deepEqual(calls,ok||mode==='during test'?['compile','test']:mode==='during compile'?['compile']:[]);
});

test('after-patch parked dependencies preserve independent Editor work without admitting the test',t=>{
  const {db,submit,parent}=patchPair(t);
  const child=submit(),later=db.create({kind:'compile',mask:2,token,version:null,who:'other'});
  for(const id of [parent,child,later])db.register(id,token);
  assert.ok(db.claim(parent,token)&&db.park(parent,token,'busy left'));
  assert.equal(db.claim(child,token),false);
  assert.equal(db.blocker(db.read(child)).id,parent);
  assert.equal(db.claim(later,token),true);
  db.cancel(parent);
  assert.equal(db.read(child).state,'stale');
  assert.equal(db.read(later).state,'checking');
});

test('after-patch validates owner, parent kind, explicit scope, request and policy before reservation',t=>{
  const {db,api,root,parent,submit,create}=patchPair(t,true);
  const file=path.join(root,'Tools','Verify.mjs');
  t.mock.method(fs,'realpathSync',()=>file);
  const parse=(scope,id)=>api.dispatchSpec('verify',[scope,'--after-patch',id,'script','Tools/Verify.mjs','case']);
  const spec=parse('both',parent);
  assert.equal(spec.afterPatch,parent);
  assert.equal(spec.build,3);
  assert.deepEqual(spec.args,['case']);
  assert.throws(()=>parse('auto',parent),/explicit compile scope/);
  assert.throws(()=>parse('both','123'),/own patch id/);
  const other=create('compile');
  assert.throws(()=>submit({who:'other'}),/another conversation/);
  for(const args of [{afterPatch:other},{build:1},{mask:1},{followFinish:true},{retryCases:other},{test:false}])
    assert.throws(()=>submit(args),/after-patch/);
  assert.equal(db.list().length,2);
});

for(const mode of ['unchanged','changed while preparing','expired','independent'])
test('after-patch CLI reserves before publication and rechecks after preparation: '+mode,async t=>{
  const calls=[];
  let ready=false,receipt,launch;
  const warnings=[];
  t.mock.method(console,'error',(...args)=>warnings.push(args.join(' ')));
  const {db,api,parent,publish,root,files,runtime,original}=patchPair(t,false,{
    entry:'fixture.mjs',actions:{trial:{file:'trial.mjs',test:true,verify:true,scope:'left'}},
    prepareTest:{preview:true,check:()=>ready,async prepare(){
      assert.equal(db.window(receipt.id),undefined);
      assert.equal(db.read(parent).state,'succeeded');
      if(mode==='changed while preparing')files.set(path.join(root,'Assets/A.cs'),original);
      calls.push('prepare');ready=true;
    }}
  });
  const entry=path.join(root,'Tools','trial.mjs');
  files.set(entry,'abc');
  t.mock.method(fs,'realpathSync',()=>entry);
  t.mock.method(fs,'statSync',()=>({size:3,isFile:()=>true}));
  const child=process.getBuiltinModule('node:child_process'),{syncBuiltinESMExports}=process.getBuiltinModule('node:module');
  t.mock.method(console,'log',line=>{receipt=JSON.parse(line);});
  const spawner=t.mock.method(child,'spawn',(_exe,argv,{env})=>{
    launch={id:argv.at(-1),token:env.UNITY_QUEUE_PROOF,...JSON.parse(env.UNITY_QUEUE_WORK)};
    const proc=new EventEmitter();
    proc.unref=()=>{};
    queueMicrotask(()=>proc.emit('spawn'));
    return proc;
  });
  syncBuiltinESMExports();
  try{
    if(mode==='independent'){
      const other=db.create({kind:'patch',mask:1,token,version:'unrelated',who:'other'});
      const disjoint=db.create({kind:'patch',mask:2,token,version:'unrelated'});
      assert.equal(await api.main(['submit','verify','left','trial'],db),0);
      const note=warnings.find(text=>text.includes('--after-patch'));
      assert.ok(note?.includes('#'+db.read(parent).seq));
      for(const id of [other,disjoint])assert.ok(!note.includes('#'+db.read(id).seq));
      assert.equal(receipt.afterPatch,undefined);
      db.cancel(parent);
      assert.equal(db.read(receipt.id).state,'queued');
      return;
    }
    const args=['left','--after-patch',parent,'trial'];
    assert.equal(await api.main(['submit','verify',...args],db),0);
    assert.equal(receipt.id,launch.id);
    assert.equal(receipt.afterPatch.id,parent);
    assert.ok(!warnings.some(text=>text.includes('Independent test')));
    assert.deepEqual(launch.args,args);
    const spec=api.dispatchSpec(launch.kind,launch.args);
    await api.work(db,launch.id,launch.token,spec,{...runtime,
      async pause(){
        assert.equal(calls.length,0);
        assert.equal(db.read(receipt.id).started,null);
        calls.push('waiting');
        if(mode==='expired')db.complete(parent,'failed',{reason:'Queue wait expired before dispatch.'},['queued']);
        else await publish();
      },
      async compile(mask){calls.push('compile '+mask);return {code:0};},
      async execute(){calls.push('test');return {code:0};}
    });
    const job=db.read(receipt.id);
    assert.equal(job.state,mode==='unchanged'?'succeeded':'stale',job.reason);
    assert.deepEqual(calls,mode==='expired'?['waiting']:mode==='unchanged'?
      ['waiting','prepare','compile 1','test']:['waiting','prepare']);
  }finally{
    spawner.mock.restore();
    syncBuiltinESMExports();
  }
});

for(const kind of ['patch','compile','script'])test('completed work protects the original '+kind+' position across a long queue',async t=>{
  const {db,api,runtime,plan,edits,files,projects}=patchFixture(t);
  let now=10000000,step=0;
  t.mock.method(Date,'now',()=>now);
  const prior=['census','script','migration'].map((kind,i)=>{
    const id=db.create({kind,mask:3,token,who:'other'+i,version:null});
    db.register(id,token);return id;
  });
  const start=i=>{
    assert.ok(db.claim(prior[i],token)&&db.start(prior[i],token,null));
    if(i===2)db.requestMigration(prior[i],'final','other2');
  };
  start(0);
  const patch=kind==='patch',test=kind==='script';
  const spec={kind,mask:1,test,...(patch?{bytes:Buffer.from(JSON.stringify(edits.slice(0,1)))}:{})};
  const created=now,id=db.create({...spec,version:patch?plan(edits.slice(0,1),1).version:null,token});
  const tail=db.create({kind:'compile',mask:1,who:'later',version:null,token});
  db.register(tail,token);
  runtime.pause=async()=>{
    assert.equal(db.read(id).state,'queued');
    assert.equal(db.claim(tail,token),false);
    if(step===0||step===1){
      now+=step===0?259353:848000;
      db.complete(prior[step],'failed',{code:1});
      now+=10000;
      start(++step);
    }else if(step===2){
      now=created+1800127;
      const a=api.info(db,db.read(id)).admission;
      assert.equal(a.progressMs,1107353);
      assert.equal(a.deadline,created+1800000+1107353);
      step++;
    }else{
      assert.equal(step++,3);
      now=created+1820000;
      db.complete(prior[2],'succeeded',{code:0});
      assert.equal(api.info(db,db.read(id)).admission.progressMs,1800000);
    }
  };
  await api.work(db,id,token,spec,runtime);
  assert.equal(step,4);
  const result=db.read(id);
  assert.equal(result.state,'succeeded',result.reason);
  assert.equal(result.started,created+1820000);
  assert.equal(db.claim(tail,token),true);
  if(patch)assert.match(files.get(path.join(projects.left,'Assets/A.cs')),/class B/);
});

test('admission credit is bounded and excludes disjoint, overlapping, reviewed and expired waits',t=>{
  const {db,api}=fixture(t,true);
  let now=10000000;
  t.mock.method(Date,'now',()=>now);
  const add=mask=>db.create({kind:'compile',mask,version:null,token});
  const left=startBatch(db,'compile',1,'left'),right=startBatch(db,'compile',2,'right');
  const reviewed=add(3),late=add(3);
  const pair=add(3),single=add(1);
  const view=id=>api.info(db,db.read(id)).admission;
  const created=now;
  now+=200000;
  db.complete(right,'succeeded',{code:0});
  assert.equal(view(pair).progressMs,200000);
  assert.equal(view(single).progressMs,0);
  now+=300000;
  db.complete(left,'succeeded',{code:0});
  for(const id of [pair,single])assert.equal(view(id).progressMs,500000);
  db.register(reviewed,token);db.claim(reviewed,token);db.start(reviewed,token,null);
  now+=200000;
  db.complete(reviewed,'review',{});
  now+=200000;
  db.complete(reviewed,'failed',{},['review']);
  assert.equal(view(pair).progressMs,500000);
  db.register(late,token);db.claim(late,token);db.start(late,token,null);
  now=created+2300000;
  db.complete(late,'succeeded',{code:0});
  assert.equal(view(pair).deadline,now);
  assert.equal(view(pair).progressMs,500000);
  assert.equal(view(pair).latestDeadline,created+3600000);
});

function noticeReader(t,db,files,read=async()=>{}){
  const io=fs.promises;
  t.mock.method(io,'realpath',async file=>file);
  t.mock.method(io,'lstat',async file=>fs.lstatSync(file));
  t.mock.method(io,'open',async file=>({
    stat:()=>io.lstat(file),close:async()=>{},
    async read(buffer){
      assert.equal(db.db.isTransaction,false);
      await read(file);
      return {bytesRead:Buffer.from(files.get(file)).copy(buffer)};
    }
  }));
}

test('a delayed file cannot conceal another publisher or replace a newer failure in the same migration',async t=>{
  const {db,api,projects,files}=patchFixture(t);
  const site='Assets/A.cs',other='Assets/B.cs',side='left';
  t.mock.method(Date,'now',()=>21000);
  files.set(path.join(projects.left,other),'class B {}');
  const id=startBatch(db,'migration',3);
  await fileCommand(db,projects,api.owner,['written',id,side,site,other]);
  const slow=Promise.withResolvers(),resume=Promise.withResolvers();
  noticeReader(t,db,files,async file=>{
    if(file.endsWith('A.cs')){slow.resolve();await resume.promise;}
  });
  db.requestMigration(id,'final');
  const both={...locationSample,messages:[...locationSample.messages,other+'(5,2) CS1501']};
  const initial=db.child(id,null,{side,phase:'failed',diagnostics:both});
  const errors=()=>compilerNotices(db,projects,[side],api.owner)[0].errors;
  await slow.promise;
  try{
    await flush();
    assert.equal(errors()[0].write,undefined);
    assert.equal(errors()[1].write.seq,db.read(id).seq);
    db.resumeMigration(id,token,{code:1,reason:'retry',output:''});
    db.requestMigration(id,'final');
    await db.child(id,null,{side,phase:'failed',diagnostics:{errors:1,messages:[other+'(6,2) CS1061']}});
    assert.equal(errors().length,1);
  }finally{resume.resolve();await initial;}
  assert.equal(errors().length,1);
  assert.equal(errors()[0].code,'CS1061');
});

test('a suspended diagnostic file read cannot delay peer work, Editor return or a later pass',async t=>{
  const {db,api,projects,files}=patchFixture(t);
  const blocked=Promise.withResolvers(),resume=Promise.withResolvers();
  noticeReader(t,db,files,()=>{blocked.resolve();return resume.promise;});
  const id=startBatch(db,'migration',3);
  const notices=()=>compilerNotices(db,projects,['left','right'],api.owner);
  db.requestMigration(id,'final');
  const left=db.child(id,null,{side:'left',phase:'failed',diagnostics:locationSample});
  await blocked.promise;
  try{
    assert.equal(notices()[0].errors[0].code,'CS0246');
    assert.equal(notices()[0].errors[0].write,undefined);
    db.child(id,null,{side:'right',phase:'succeeded',timing:{verifiedAt:1000}});
    db.resumeMigration(id,token,{code:1,reason:'retry',output:''});
    assert.equal(db.read(id).state,'held');
    db.requestMigration(id,'final');
    db.child(id,null,{side:'left',phase:'succeeded',timing:{verifiedAt:2000}});
    db.complete(id,'succeeded',{code:0});
    const next=startBatch(db,'compile',1,'another');
    assert.equal(db.read(next).state,'running');
    assert.deepEqual(notices(),[]);
  }finally{resume.resolve();await left;}
  assert.deepEqual(notices(),[]);
});

const locationSample={errors:1,messages:[
  'Assets\\A.cs(88,31) CS0246 private diagnostic long2',
  'Assets/A.cs(88,31): error CS0246: duplicate with private metadata',
  'CS0246 private metadata'
]};
for(const fault of ['queued','while checking','check threw','changed policy','cancelled','bad replacement','started failure'])
test('worker update before dispatch preserves the ticket and isolation: '+fault,async t=>{
  const seen=[],old=Promise.withResolvers(),resume=Promise.withResolvers();
  let changed=false;
  const prepareTest={
    check(){
      seen.push('old-check');
      changed=true;
      if(fault==='check threw')throw Error('ENOENT in the retired module');
      return false;
    },
    prepare:assert.fail
  };
  const {db,api,projects,runtime}=fixture(t,true,{prepareTest});
  const fresh=createEditorQueue({projects,prepareTest:{check(){seen.push('fresh-check');return true;},prepare:assert.fail}});
  const parent=startBatch(db,'compile',1,'other');
  const spec={kind:'script',mask:3,test:true,build:1};
  const id=db.create({...spec,token,version:null});
  const later=db.create({kind:'compile',mask:1,who:'next',version:null,token});
  db.register(later,token);
  const before=db.read(id);
  runtime.pause=async()=>{old.resolve();await resume.promise;};
  runtime.compile=async()=>{seen.push('compile');return {code:0,output:'ok'};};
  runtime.execute=async()=>{seen.push('execute');return {code:0};};
  let reloads=0;
  const worker={
    changed:()=>changed?'Prerequisite.mjs':null,
    async reload(nonce){
      reloads++;
      assert.equal(db.db.isTransaction,false);
      assert.equal(db.read(id).started,null);
      assert.equal(db.read(id).state,'checking');
      assert.equal(db.claim(later,token),false);
      assert.equal(db.adoptReload(id,token,'foreign'),false);
      assert.equal(db.adoptReload(id,'invalid',nonce),false);
      assert.equal(db.reloadInfo(id).pending,true);
      assert.doesNotMatch(JSON.stringify(api.info(db,db.read(id))),new RegExp(nonce));
      if(fault==='cancelled')db.cancel(id);
      if(fault==='bad replacement')throw Error('Updated module failed to load');
      if(fault==='started failure'){
        assert.ok(db.adoptReload(id,token,nonce));
        assert.ok(db.start(id,token,null));
        throw Error('Updated worker lost after start');
      }
      await fresh.work(db,id,token,spec,runtime,{nonce,changed:()=>null,policyChanged:fault==='changed policy'});
      assert.equal(db.adoptReload(id,token,nonce),false);
    }
  };
  const active=api.work(db,id,token,spec,runtime,worker);
  await old.promise;
  assert.deepEqual(seen,[]);
  assert.equal(db.read(id).state,'queued');
  changed=!['while checking','check threw'].includes(fault);
  db.complete(parent,'succeeded',{code:0});
  resume.resolve();
  await active;
  const row=db.read(id);
  assert.equal(row.seq,before.seq);
  assert.equal(row.owner,before.owner);
  assert.equal(row.created,before.created);
  assert.equal(reloads,1);
  assert.equal(api.info(db,row).workerReload.source,'Prerequisite.mjs');
  assert.equal(db.reloadInfo(id).pending,false);
  const state={'changed policy':'stale','cancelled':'cancelled','bad replacement':'failed','started failure':'review'}[fault]??'succeeded';
  assert.equal(row.state,state,row.reason);
  if(state==='succeeded'){
    assert.deepEqual(seen,[...(fault==='queued'?[]:['old-check']),'fresh-check','compile','fresh-check','execute']);
    assert.equal(db.reloadInfo(id).pending,false);
  }else assert.deepEqual(seen,[]);
  assert.equal(db.claim(later,token),state!=='review');
});

test('worker update keeps the original paired patch and publishes it once',async t=>{
  const {api,db,edits,plan,files,staged,original,runtime}=patchFixture(t);
  const bytes=Buffer.from(JSON.stringify(edits));
  const spec={...api.services.describe('patch',['both']),bytes};
  const id=db.create({kind:'patch',mask:3,token,version:plan().version});
  let reloads=0;
  await api.work(db,id,token,spec,runtime,{
    changed:()=> 'source-patch.mjs',
    async reload(nonce,body){
      reloads++;
      assert.equal(fs.renameSync.mock.callCount(),0);
      assert.deepEqual(body,bytes);
      await api.work(db,id,token,{...spec,bytes:Buffer.from(body)},runtime,{nonce,changed:()=>null});
    }
  });
  assert.equal(reloads,1);
  assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
  assert.equal(fs.renameSync.mock.callCount(),2);
  assert.equal(staged.size,0);
  const expected=original.replace('class A','class B');
  assert.deepEqual([...files.values()],[expected,expected]);
});

for(const change of ['stable','cancel','pid','policy','continuous'])
test('a sealed take can survive an update after two earlier reloads: '+change,async t=>{
  const {api,db,id,other,spec,runtime,right,events,calls}=listenerFixture(t,undefined,undefined,true);
  const before=db.read(id);
  let replaced=0;
  async function work(nonce,_,confirmation){
    const generation=replaced;
    await api.work(db,id,token,spec,runtime,{
      nonce,confirmation,policyChanged:generation===3&&change==='policy',
      changed:()=>generation<2||events.includes('ready')&&(generation===2||change==='continuous')?'changed.mjs':null,
      async settle(live){
        assert.equal(db.db.isTransaction,false);
        assert.equal(live(),true);
        if(generation===2&&change==='cancel')db.cancel(id);
      },
      async reload(...args){
        assert.equal(db.read(id).started,null);
        assert.equal(db.claim(other,token),false);
        assert.deepEqual(calls,[]);
        if(++replaced===3){
          assert.equal(args[2].length,2);
          if(change==='pid')right.pid++;
        }
        await work(...args);
      }
    });
  }
  await work();
  const row=db.read(id);
  assert.equal(row.seq,before.seq);
  assert.equal(row.created,before.created);
  assert.equal(replaced,change==='cancel'?2:3);
  assert.equal(row.state,change==='stable'?'succeeded':change==='cancel'?'cancelled':change==='pid'?'failed':'stale',row.reason);
  if(change==='pid')assert.match(row.reason,/Editor instance or scene changed/);
  if(change!=='stable')assert.equal(row.started,null);
  assert.deepEqual(events,change==='stable'?['ready','held']:['ready']);
  assert.deepEqual(calls,change==='stable'?['stop','play']:[]);
  assert.equal(db.claim(other,token),true);
});

for(const mode of ['stable','changed input','changed metadata','changed policy','still dirty','cancel','continuous'])
test('a protected waiter keeps its turn across updates before and after product preparation: '+mode,async t=>{
  let now=Date.now(),dirty=true,prepares=0,compiles=0,runs=0,replacements=0,peer,later;
  t.mock.method(Date,'now',()=>now);
  const issue={side:'left',product:'Renderer',reason:'inputs-changed'};
  const hook={
    check:()=>!dirty||{ready:false,issues:[issue]},
    async prepare({report}){
      assert.equal(++prepares,1);
      assert.equal(db.window(id),undefined);
      assert.equal(report('waiting','Renderer'),true);
      // Another test can proceed while this ticket waits on the product.
      now+=16*60000;
      peer=startBatch(db,'script',3,'builder');
      later=db.create({kind:'compile',mask:1,who:'later',token,version:null});
      db.register(later,token);
      dirty=false;
      versions.left=stamp('e','b');
    }
  };
  const {api,db,runtime,parent,first,files,target,versions,spec,entries,manifest}=guardedFollow(t,false,{prepareTest:hook});
  const id=follow(db,{...spec,trackPreparation:true,guard:manifest(entries)});
  const original=db.read(id),registered=db.verification(id,true);
  db.complete(parent,'succeeded',{code:0,compiled:versions});
  db.complete(first,'cancelled',{},['queued']);
  versions.left=stamp('a','c');
  runtime.pause=async()=>{
    assert.equal(db.blocker(db.read(id)).id,peer);
    now+=3*60000;
    db.complete(peer,'succeeded',{code:0});
    assert.equal(db.claim(later,token),false);
  };
  runtime.compile=async()=>{compiles++;return {code:0,output:'compiled'};};
  runtime.execute=async()=>{runs++;return {code:0};};
  const replace=async nonce=>{
    const generation=replacements;
    await api.work(db,id,token,spec,runtime,{
      nonce,policyChanged:mode==='changed policy'&&generation===3,
      changed:()=>generation<2||peer&&(generation===2||mode==='continuous')?'shared-tool.mjs':null,
      async reload(next){
        assert.equal(db.read(id).started,null);
        assert.equal(db.db.isTransaction,false);
        assert.equal(db.reloadInfo(id).pending,true);
        if(++replacements===3){
          assert.equal(db.claim(later,token),false);
          if(mode==='cancel')db.cancel(id);
          if(mode==='changed input')files.set(target,'new unreviewed input');
          if(mode==='changed metadata')files.set(target+'.meta','new importer');
          if(mode==='still dirty')dirty=true;
        }
        assert.ok(replacements<=4);
        await replace(next);
      }
    });
  };
  await replace();
  const row=db.read(id);
  assert.equal(row.state,mode==='stable'?'succeeded':mode==='cancel'?'cancelled':'stale',row.reason);
  assert.equal(replacements,mode==='continuous'?4:3);
  assert.equal(db.reloadInfo(id).generation,replacements);
  assert.equal(db.reloadInfo(id).consecutive,replacements-2);
  assert.equal(db.reloadInfo(id).pending,false);
  assert.deepEqual([row.seq,row.owner,row.created],[original.seq,original.owner,original.created]);
  assert.deepEqual(db.verification(id,true).guard,registered.guard);
  assert.equal(prepares,1);
  assert.equal(runs,Number(mode==='stable'));
  assert.equal(compiles,runs);
  if(!runs)assert.equal(row.started,null);
  if(mode==='changed input')assert.match(row.reason,/Protected input changed: left\/Assets\/Source54\.cs\./);
  if(mode==='changed metadata')assert.match(row.reason,/Protected metadata changed: left\/Assets\/Source54\.cs\.meta\./);
  assert.equal(db.claim(later,token),true);
});

test('a new reload allowance requires successful readmission without a retained writer seal',t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const {api,db}=fixture(t);
  const id=db.create({kind:'script',test:true,mask:1,token,version:null});
  assert.ok(db.register(id,token)&&db.claim(id,token));
  const deadline=api.info(db,db.read(id)).admission.deadline;
  const cycle=()=>{
    const {nonce}=db.reserveReload(id,token,'queue.mjs');
    assert.ok(nonce&&db.adoptReload(id,token,nonce));
    assert.equal(db.adoptReload(id,token,nonce),false);
  };
  cycle();
  cycle();
  now+=180000;
  assert.equal(db.reserveReload(id,token,'queue.mjs').limit,true);
  assert.ok(db.seal(id,token)&&db.park(id,token,'writer'));
  assert.ok(db.claim(id,token));
  assert.equal(db.reloadInfo(id).consecutive,2);
  assert.equal(db.reserveReload(id,token,'queue.mjs').limit,true);
  db.unseal(id);
  assert.ok(db.park(id,token,'other user'));
  const other=startBatch(db,'compile',1,'other');
  assert.equal(db.claim(id,token),false);
  assert.equal(db.reloadInfo(id).consecutive,2);
  db.complete(other,'succeeded',{code:0});
  assert.equal(db.claim(id,'wrong'),false);
  assert.equal(db.reloadInfo(id).consecutive,2);
  assert.ok(db.claim(id,token));
  assert.equal(db.reloadInfo(id).consecutive,0);
  cycle();
  assert.equal(db.reloadInfo(id).generation,3);
  assert.equal(db.reloadInfo(id).consecutive,1);
  assert.equal(api.info(db,db.read(id)).admission.deadline,deadline);
});

test('repeated tool replacement is bounded without reordering or granting a partially validated edit',async t=>{
  const {db,api,create,runtime}=fixture(t);
  const id=create('edit'),next=create('compile','another');
  db.register(next,token);
  const run=nonce=>api.work(db,id,token,{kind:'edit',mask:1},runtime,{
    nonce,changed:()=> 'utility.mjs',reload:run
  });
  await run();
  assert.equal(db.reloadInfo(id).generation,2);
  assert.equal(db.read(id).state,'stale');
  assert.equal(db.read(id).started,null);
  assert.equal(db.claim(next,token),true);
});

test('a changed dependency cannot replace an unbound offer or a running test',async t=>{
  const {db,api,create,runtime}=fixture(t);
  let dirty=false;
  const worker={changed:()=>dirty?'changed.mjs':null,reload:assert.fail};
  const offered=create('edit');
  runtime.pause=async()=>{db.take(offered);dirty=true;};
  await api.work(db,offered,token,{kind:'edit',offer:true,mask:1},runtime,worker);
  assert.equal(db.read(offered).state,'stale');
  assert.equal(db.read(offered).started,null);
  assert.equal(db.reloadInfo(offered),undefined);
  dirty=false;
  const testId=create('script');
  runtime.execute=async()=>{
    dirty=true;
    assert.equal(db.reserveReload(testId,token,'anything'),undefined);
    assert.equal(db.read(testId).state,'running');
    return {code:0};
  };
  await api.work(db,testId,token,{kind:'script',test:true,mask:1},runtime,worker);
  assert.equal(db.read(testId).state,'succeeded',db.read(testId).reason);
  assert.equal(db.reloadInfo(testId),undefined);
});

test('a replacement cannot discard a protected manifest or follow a changed test input',async t=>{
  const {api,db,runtime,parent,first,files,target,versions,spec,enqueue}=guardedFollow(t,false);
  const id=enqueue();
  const registered=db.verification(id,true);
  db.complete(parent,'succeeded',{code:0,compiled:versions});
  db.register(first,token);db.claim(first,token);db.start(first,token,null);
  db.requestMigration(first,'final','other');
  db.complete(first,'succeeded',{code:0,compiled:versions});
  runtime.compile=runtime.execute=assert.fail;
  await api.work(db,id,token,spec,runtime,{changed:()=>'utility.mjs',reload:async nonce=>{
    files.set(target,'replacement cannot adopt this');
    await api.work(db,id,token,spec,runtime,{nonce,changed:()=>null});
  }});
  assert.deepEqual(db.verification(id,true).guard,registered.guard);
  assert.equal(db.read(id).state,'stale');
  assert.match(db.read(id).reason,/Protected input changed/);
  assert.equal(db.read(id).started,null);
});

function startBatch(db,kind,mask,who){
  const id=db.create({kind,mask,who,token,version:null});
  assert.ok(db.register(id,token)&&db.claim(id,token)&&db.start(id,token,null));
  return id;
}

test('one compile site reaches its recorded patch publisher, distinct file contacts and the next waiter',async t=>{
  const {db,api,projects,edits,plan,runtime,files}=patchFixture(t);
  noticeReader(t,db,files);
  const bytes=Buffer.from(JSON.stringify(edits));
  const patch=db.create({kind:'patch',token,mask:3,version:plan().version});
  await api.work(db,patch,token,{kind:'patch',mask:3,bytes},runtime);
  assert.equal(db.read(patch).state,'succeeded');
  await fileCommand(db,projects,api.owner,['release','both','Assets/A.cs']);
  await fileCommand(db,projects,'shared',['share','left','Assets/A.cs.meta']);
  const notices=who=>compilerNotices(db,projects,['left','right'],who);
  const first=startBatch(db,'compile',1,'compiler');
  const waiting=db.create({kind:'edit',mask:1,token,version:null});
  db.register(waiting,token);
  const snapshot=db.list();
  const fail=id=>db.child(id,null,{side:'left',phase:'failed',diagnostics:locationSample});
  await fail(first);
  const [report]=api.info(db,db.read(waiting)).compileNotices;
  assert.equal(report.side,'left');
  assert.equal(report.seq,db.read(first).seq);
  assert.equal(report.mine,true);
  assert.equal(report.compiledByMe,false);
  assert.equal(report.errors.length,1);
  const [site]=report.errors;
  assert.deepEqual(site.write,{owner:api.owner,seq:db.read(patch).seq,basis:'readback'});
  assert.deepEqual(site.contacts,['shared']);
  assert.equal(site.path,'Assets/A.cs');
  assert.equal(site.code,'CS0246');
  assert.equal(site.line,88);
  assert.equal(site.column,31);
  assert.equal(site.occurrences,1);
  assert.doesNotMatch(JSON.stringify(report),/private|metadata|long2|hash|[0-9a-f]{64}/);
  assert.equal(notices('shared')[0].mine,true);
  assert.equal(notices('compiler')[0].mine,false);
  assert.equal(notices('compiler')[0].compiledByMe,true);
  assert.equal(notices('other')[0].mine,false);
  assert.equal(api.info(db,db.read(first)).compileNotices,undefined);
  assert.equal(api.info(db,db.read(waiting),false).compileNotices,undefined);
  assert.deepEqual(compilerNotices(db,projects,['right'],api.owner),[]);
  assert.deepEqual(db.list(),snapshot);
  assert.equal(db.claim(waiting,token),false);
  db.complete(first,'failed');
  assert.ok(db.claim(waiting,token)&&db.start(waiting,token,null));
  db.finishEdit(waiting,true);
  await fail(waiting);
  assert.equal(notices('shared')[0].errors[0].occurrences,2);
  assert.equal(notices('shared')[0].errors[0].firstSeq,report.seq);
  db.complete(waiting,'failed');
  files.set(path.join(projects.left,'Assets/A.cs'),'changed bytes');
  const changed=startBatch(db,'compile',1,'compiler');
  await fail(changed);
  const [unbound]=notices(api.owner);
  assert.equal(unbound.mine,false);
  assert.equal(unbound.errors[0].write,undefined);
  assert.equal(unbound.errors[0].occurrences,1);
  assert.equal(unbound.errors[0].firstSeq,unbound.seq);
  assert.deepEqual(compilerNotices(db,projects,['left'],api.owner,unbound.observed+86400000),[]);
});

test('a migration checkpoint stays private and cannot clear or publish a failure on either side',t=>{
  const {db,api,projects}=patchFixture(t);
  const notices=()=>compilerNotices(db,projects,['left','right'],api.owner);
  const failure={side:'left',phase:'failed',diagnostics:locationSample};
  const passed={phase:'succeeded',timing:{verifiedAt:5}};
  const first=startBatch(db,'compile',1,'previous');
  db.child(first,null,failure);
  db.complete(first,'failed');
  const id=startBatch(db,'migration',3);
  const earlier=notices();
  assert.equal(earlier.length,1);
  db.requestMigration(id,'checkpoint');
  db.child(id,null,{...passed,side:'left'});
  db.child(id,null,{...failure,side:'right'});
  assert.deepEqual(notices(),earlier);
  assert.match(db.compilers(id)[1].diagnostics.messages[0],/long2/);
  db.resumeMigration(id,token,{code:1,output:'checkpoint',reason:'checkpoint'});
  db.requestMigration(id,'final');
  db.child(id,null,{...failure,side:'right'});
  db.child(id,null,{side:'left',phase:'succeeded',timing:{exitToResultMs:1}});
  assert.deepEqual(notices().map(n=>n.side),['left','right']);
  db.child(id,null,{...passed,side:'left'});
  assert.deepEqual(notices().map(n=>n.side),['right']);
  db.resumeMigration(id,token,{code:1,output:'failure',reason:'final'});
  db.requestMigration(id,'final');
  db.child(id,null,{side:'right',phase:'uncertain'});
  assert.equal(notices()[0].side,'right');
  db.child(id,null,{...passed,side:'right'});
  assert.deepEqual(notices(),[]);
});

test('older databases allow read-only C# warnings without guessing publishers or leaking error bodies',async t=>{
  const {db,api,projects}=patchFixture(t);
  const id=startBatch(db,'edit',1,'prior');
  db.finishEdit(id,true,'prior');
  const file='Assets\\Scripts\\Runtime\\Diagnostics\\Rendering\\EnvironmentArtCapture.cs';
  const messages=[file+'(88,31) CS0246 private long2',projects.left+'\\'+file+'(88,31): error CS0246 duplicate',
    projects.right+'\\'+file+'(1,2) CS0246','Assets/../Secret.cs(1) CS0246','Assets/.private.cs(1) CS0246',
    'Assets/aux.cs(1) CS0246','Assets/A.cs:stream.cs(1) CS0246','Assets/A.cs(1) warning CS0108',
    'Assets/Bad\u202e.cs(1) CS0246','Packages/Not.cs(9) CS0246','CS0246 Missing'];
  db.child(id,null,{side:'left',phase:'failed',diagnostics:{errors:1,messages},timing:{verifiedAt:42}});
  db.complete(id,'failed');
  db.db.exec('DROP TABLE compiler_notices; DROP TABLE source_receipts; DROP TABLE file_claims; PRAGMA query_only=ON');
  const read=()=>compilerNotices(db,projects,['left','right'],api.owner);
  const [notice]=read();
  assert.equal(notice.legacy,true);
  assert.equal(notice.errors.length,1);
  assert.equal(notice.errors[0].path,file.replaceAll('\\','/'));
  assert.equal(notice.errors[0].write,undefined);
  assert.equal(notice.mine,false);
  assert.doesNotMatch(JSON.stringify(notice),/private|long2|Secret|duplicate|Missing/);
  const outputs=[];
  t.mock.method(api.Queue,'snapshot',fn=>fn(db));
  t.mock.method(console,'log',line=>outputs.push(JSON.parse(line)));
  assert.equal(await api.main(['notices','left']),0);
  assert.equal(await api.main(['notices','right']),0);
  assert.deepEqual(outputs,[read(),[]]);
  await assert.rejects(api.main(['notices','unknown']),/notices/);
  await assert.rejects(api.main(['notices','both','extra']),/notices/);
  assert.equal(db.read(id).state,'failed');
});

for(const mode of ['replace','insert','delete','changed source','new contact','renewed identity','wrong checkout','closed','expired','atomic'])
test('written reports only approved live C# lines without acquiring the shared file: '+mode,async t=>{
  const {db,api,projects,files}=patchFixture(t);
  const side='left',source='Assets/A.cs',name=path.join(projects.left,source),owner='other';
  const lines=Array.from({length:12},(_,i)=>'line '+(i+1)+'\n');
  const original=Buffer.from(lines.join(''));
  const base=createHash('sha1').update('blob '+original.length+'\0').update(original).digest('hex');
  lines[0]='existing independent change\n';
  files.set(name,lines.join(''));
  let at=Date.now();
  const now=()=>at;
  const read=async()=>{
    assert.equal(db.db.isTransaction,false);
    return {base,mode:'100644',binding:'a'.repeat(64),commit:'b'.repeat(40),original,bytes:Buffer.from(files.get(name)),meta:null};
  };
  const ask=(who,...args)=>sectionCommand(db,projects,who,args,{read,now});
  const declare=(who,action,file=source)=>fileCommand(db,projects,who,[action,side,file],{now});
  await declare(owner,'claim');
  const selection=mode==='insert'?'after:5+2':mode==='delete'?'after:5-2':'6';
  const part=await ask(api.owner,'propose',side,source,selection,'--tag','section');
  const id=db.create({kind:'write',mask:1,token,version:null});
  const report=(role=side,...more)=>fileCommand(db,projects,api.owner,['written',id,role,source,...more],{now});
  await assert.rejects(report(),/files review/);
  await ask(owner,'accept',part.id);
  if(mode==='insert')lines.splice(5,0,'new first\n','new second\n');
  else if(mode==='delete')lines.splice(5,2);
  else lines[5]='new replacement\n';
  files.set(name,lines.join(''));
  await assert.rejects(report(),/files review/);
  const accepted=await ask(api.owner,'review',part.id);
  assert.equal(accepted.state,'reviewed');
  if(mode==='changed source')files.set(name,lines.join('')+'extra\n');
  if(mode==='new contact')await declare('third','share');
  if(mode==='renewed identity'){await declare(owner,'release');await declare(owner,'claim');}
  if(mode==='closed')await ask(api.owner,'close',part.id);
  if(mode==='expired')db.sql('UPDATE file_sections SET expires=? WHERE id=?').run(at,part.id);
  if(mode==='atomic'){
    await declare(owner,'claim','Assets/B.cs');
    files.set(path.join(projects.left,'Assets/B.cs'),'class B {}');
  }
  const count=()=>db.sql('SELECT count(*) AS n FROM section_receipts').get().n;
  if(!['replace','insert','delete'].includes(mode)){
    const failure=mode==='atomic'?report(side,'Assets/B.cs'):mode==='wrong checkout'?report('right'):report();
    await assert.rejects(failure,/recheck|declarations|held ticket/);
    assert.equal(count(),0);
  }else{
    const printed=[];
    t.mock.method(console,'log',s=>printed.push(JSON.parse(s)));
    assert.equal(await api.main(['files','written',id,side,source],db),0);
    const result=printed.at(-1);
    assert.deepEqual(result.changed,[]);
    assert.equal(result.writtenSections[0].section,part.id);
    assert.equal(result.writtenSections[0].selection,accepted.selection);
    assert.equal(result.sections[0].id,part.id);
    assert.equal(count(),1);
    db.releaseWrite(id);
    noticeReader(t,db,files);
    const compile=startBatch(db,'compile',1,'compiler');
    const messages=[1,5,6,7,8].map(line=>source+'('+line+',1) CS1061');
    await db.child(compile,null,{side,phase:'failed',diagnostics:{errors:5,messages}});
    const [notice]=compilerNotices(db,projects,[side],api.owner);
    const attributed=notice.errors.filter(e=>e.write);
    assert.deepEqual(attributed.map(e=>e.line),mode==='insert'?[6,7]:mode==='replace'?[6]:[]);
    for(const site of attributed){
      assert.deepEqual(site.write,{seq:result.seq,owner:api.owner,section:part.id,basis:'self-reported-section'});
      assert.deepEqual(site.contacts,[owner]);
      assert.equal(site.mine,true);
    }
    await ask(api.owner,'close',part.id);
    assert.equal(count(),0);
  }
  assert.equal(db.sql('SELECT count(*) AS n FROM source_receipts').get().n,0);
  assert.equal(db.sql('SELECT count(*) AS n FROM file_claims WHERE owner=?').get(api.owner).n,0);
});

test('only the requester sees pre-write drift on accepted lines and can recheck them before take',async t=>{
  const {db,api,files,projects}=patchFixture(t);
  const source='Assets/A.cs',side='left',name=path.join(projects.left,source);
  const original=Buffer.from('first\nsecond\nthird\n');
  const base=createHash('sha1').update('blob '+original.length+'\0').update(original).digest('hex');
  files.set(name,original.toString());
  const read=async()=>{
    assert.equal(db.db.isTransaction,false);
    return {binding:'a'.repeat(64),commit:'1'.repeat(40),mode:'100644',original,base,bytes:Buffer.from(files.get(name)),meta:null};
  };
  await fileCommand(db,projects,'owner',['claim',side,source]);
  const ask=(who,...args)=>sectionCommand(db,projects,who,args,{read});
  const {id}=await ask(api.owner,'propose',side,source,'2','--tag','test');
  await ask('owner','accept',id);
  const ticket=db.create({kind:'migration',mask:1,token,version:null});
  const other=db.create({kind:'migration',mask:1,token,version:null,who:'someone'});
  db.register(ticket,token);db.claim(ticket,token);db.offer(ticket,token,Date.now()+60000);
  const answer=[],warnings=[];
  t.mock.method(console,'log',s=>answer.push(JSON.parse(s)));
  t.mock.method(console,'error',(...args)=>warnings.push(args.join(' ')));
  files.set(name,'owner edit\n'+original);
  const before=fs.readFileSync.mock.callCount();
  await api.main(['status',other],db);
  assert.equal(answer.pop().acceptedDrift,undefined);
  assert.equal(fs.readFileSync.mock.callCount(),before);
  await api.main(['wait',ticket,'0'],db);
  const drift=answer.pop().acceptedDrift;
  assert.deepEqual(drift.recheck,['files','recheck',id]);
  assert.equal(drift.changes[0].worktree,'file-changed');
  assert.ok(warnings.some(w=>w.includes(drift.recheck.join(' '))));
  assert.equal(db.read(ticket).state,'ready');
  const checked=await ask(api.owner,'recheck',id);
  assert.equal(checked.checked[0].selection,'3');
  await api.main(['status',ticket],db);
  assert.equal(answer.pop().acceptedDrift,undefined);
  files.set(name+'.meta','guid: new');
  const taking=api.main(['take',ticket],db);
  assert.ok(db.start(ticket,token,null));
  assert.equal(await taking,0);
  assert.equal(answer.pop().acceptedDrift.changes[0].worktree,'metadata-changed');
  files.delete(name+'.meta');
  files.set(name,files.get(name).replace('second','replacement'));
  await ask(api.owner,'review',id);
  const proof=JSON.parse(db.sql('SELECT body FROM file_sections WHERE id=?').get(id).body).approval.replacement;
  assert.equal(proof.acceptedThrough,db.read(other).seq);
  assert.equal(proof.selection,'3');
  assert.equal(db.read(ticket).state,'held');
});

test('returned registration hints reach ready and take receipts without Git, never another owner',async t=>{
  const {db,api,create}=fixture(t,true);
  const id=create('migration'),who=api.owner,other=create('compile','peer');
  db.register(id,token);db.claim(id,token);db.offer(id,token,Date.now()+60000);
  const output=[],errors=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  t.mock.method(console,'error',(...args)=>errors.push(args.join(' ')));
  const item={id:'accepted',side:'right',path:'Assets/Shared/F.cs',selection:'78,237,244',requester:who,
    owners:[{owner:'prior'}],accepted:['prior'],
    base:'a'.repeat(40),route:'split',state:'accepted',expires:Date.now()+60000};
  db.sql('INSERT INTO file_sections VALUES(?,?,?,?,?,?)').run(item.id,item.side,item.path.toLowerCase(),who,item.expires,JSON.stringify(item));
  db.sql('INSERT INTO section_releases VALUES(?,?,?,?,?)').run(item.id,Date.now(),'1'.repeat(40),'b'.repeat(40),'b'.repeat(40));
  assert.equal(await api.main(['wait',id,'0'],db),0);
  const ready=output.pop();
  assert.equal(ready.state,'ready');
  assert.ok(ready.releasedSections[0].atRelease.fileChanged);
  assert.match(errors.at(-1),/Git file changed at release.*files recheck accepted/);
  assert.equal(await api.main(['status',other],db),0);
  assert.equal(output.pop().releasedSections,undefined);
  const taking=api.main(['take',id],db);
  assert.equal(db.read(id).state,'checking');
  assert.ok(db.start(id,token,null));
  assert.equal(await taking,0);
  const held=output.pop();
  assert.equal(held.state,'held');
  assert.deepEqual(held.releasedSections,ready.releasedSections);
  db.sql('DELETE FROM section_releases WHERE section=?').run(item.id);
  assert.equal(await api.main(['status',id],db),0);
  assert.equal(output.pop().releasedSections[0].atRelease,null);
  assert.equal(await api.main(['files','claim',item.side,item.path],db),0);
  assert.equal(output.pop().releasedSections[0].wholeFileClaim,true);
  assert.ok(errors.some(e=>/before.*writ.*files adopt/i.test(e)));
});

test('independent reporting keeps both copies together, preserves unrelated sources and refuses unsafe reads',async t=>{
  const {db,api,projects,files}=patchFixture(t);
  const id=db.create({kind:'write',mask:3,token,version:null}),file='Assets/A.cs',free='Assets/B.cs';
  const output=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  const item={id:'old',side:'right',path:file,requester:api.owner,state:'accepted',route:'split',
    selection:'1',owners:[{owner:'prior'}],accepted:['prior'],expires:Date.now()+60000};
  db.sql('INSERT INTO file_sections VALUES(?,?,?,?,?,?)').run(item.id,item.side,file.toLowerCase(),item.requester,item.expires,JSON.stringify(item));
  for(const root of Object.values(projects))files.set(path.join(root,free),'class Independent {}');
  const cmd=['files','written',id,'both'];
  const writes=()=>db.sql('SELECT side,path FROM source_receipts ORDER BY side').all().map(r=>[r.side,r.path]);
  await assert.rejects(api.main([...cmd,free,file],db),/files recheck old.*--independent/);
  assert.deepEqual(writes(),[]);
  await assert.rejects(api.main([...cmd,'--independent',free,'Assets/Absent.cs'],db));
  assert.deepEqual(writes(),[]);
  const prior=db.read(id);
  assert.equal(await api.main([...cmd,'--independent',file,free],db),3);
  const receipt=output.pop();
  assert.deepEqual(receipt.conflicts[0].skippedSides,['left','right']);
  assert.match(receipt.conflicts[0].reason,/files recheck old/);
  assert.deepEqual(writes(),[['left',free],['right',free]]);
  assert.equal(receipt.changed.length,2);
  assert.equal(db.sql("SELECT count(*) AS n FROM file_claims WHERE path=?").get(file).n,0);
  assert.deepEqual(db.read(id),prior);
  assert.equal(await api.main([...cmd,'--independent',free],db),0);
  db.releaseWrite(id);
  await assert.rejects(api.main([...cmd,'--independent',free],db),/held ticket/);
});

test('direct writers report exact C# files only during their own hold, including a finish during readback',async t=>{
  const {db,api,projects,files}=patchFixture(t);
  noticeReader(t,db,files);
  const side='left',source='Assets/A.cs';
  const id=db.create({kind:'write',mask:1,token,version:null});
  const register=(owner,...args)=>fileCommand(db,projects,owner,['written',id,...args]);
  await assert.rejects(register('another',side,source),/another conversation/);
  await assert.rejects(register(api.owner,'both',source),/held ticket/);
  for(const file of ['Assets/A.cs.meta','Assets/A.hlsl','Assets/../A.cs','Tools/A.cs'])
    await assert.rejects(register(api.owner,side,file));
  await fileCommand(db,projects,'other',['claim',side,source]);
  await assert.rejects(register(api.owner,side,source),/declarations/);
  await fileCommand(db,projects,api.owner,['share',side,source]);
  const original=db.read(id);
  assert.equal((await register(api.owner,side,source)).seq,original.seq);
  assert.deepEqual(db.read(id),original);
  db.releaseWrite(id);
  await assert.rejects(register(api.owner,side,source),/held ticket/);
  const next=startBatch(db,'compile',1,'compiler');
  await db.child(next,null,{side,phase:'failed',diagnostics:locationSample});
  const [notice]=compilerNotices(db,projects,[side],api.owner);
  assert.deepEqual(notice.errors[0].write,{seq:original.seq,owner:api.owner,basis:'self-reported'});
  db.complete(next,'failed');
  const racing=db.create({kind:'write',mask:2,token,version:null});
  t.mock.method(fs,'readFileSync',file=>{
    assert.equal(db.db.isTransaction,false);
    db.releaseWrite(racing);
    return Buffer.from(files.get(file));
  });
  await assert.rejects(fileCommand(db,projects,api.owner,['written',racing,'right',source]),/held ticket/);
  assert.equal(db.sql('SELECT COUNT(*) AS n FROM source_receipts WHERE side=?').get('right').n,0);
});

test('location-free compiler failures surface to the writer before peer recovery without granting a repair',async t=>{
  const {api,db,create}=fixture(t,true);
  const {deflateRawSync}=await import('node:zlib');
  const id=create('migration');
  db.sql("UPDATE jobs SET state='held',pid=? WHERE id=?").run(process.pid,id);
  const results=[];
  t.mock.method(console,'log',line=>results.push(JSON.parse(line)));
  t.mock.method(console,'error',()=>{});
  const processor={processor:'Example.Emit',assembly:'Core.dll',exception:'System.NullReferenceException'};
  for(const error of [{ilPostProcessing:[processor]},{notRecompiled:true}]){
    db.requestMigration(id,'final');
    db.child(id,null,{side:'right',phase:'failed',diagnostics:{messages:[]},
      locations:{summary:{reported:error.notRecompiled?null:1,available:0,complete:false,...error},records:deflateRawSync('[]')},
      timing:{cliStartedAt:1,cliExitedAt:2}});
    assert.equal(await api.main(['wait',id,'1','--until-errors'],db),3);
    const ticket=results.pop();
    assert.equal(ticket.waitReason,'compiler-errors');
    assert.ok(ticket.errorPreview.readOnly);
    const [failure]=ticket.errorPreview.failures;
    assert.deepEqual(failure.sites,[]);
    assert.deepEqual(failure.ilPostProcessing,error.ilPostProcessing);
    assert.equal(failure.notRecompiled,error.notRecompiled);
    assert.equal(failure.downstreamCommand,undefined);
    if(error.notRecompiled)assert.equal(failure.historyCommand,'errors '+id);
    assert.equal(api.info(db,{...db.read(id),owner:'peer'}).errorPreview,undefined);
    assert.equal(db.read(id).state,'finishing');
    assert.ok(!ticket.repairs?.some(r=>r.state==='open'));
    db.resumeMigration(id,token,{code:1,output:'',reason:'test'});
  }
});

for(const stage of ['checkpoint','final','followed']){
  test('read-only migration diagnostics before either Editor verifies: '+stage,async t=>{
    const {api,db,projects,id,runtime,run,calls,other}=patchFixture(t,true);
    const first=Promise.withResolvers(),second=Promise.withResolvers(),logs=[];
    await fileCommand(db,projects,'peer',['claim','left','Assets/Scripts/F1.cs']);
    const inspect=runtime.inspectEditors,pause=runtime.pause;
    t.mock.method(console,'log',s=>logs.push(JSON.parse(s)));
    t.mock.method(console,'error',()=>{});
    const pending=()=>db.read(id).state==='finishing';
    let rounds=0,waiter,child;
    runtime.pause=async ms=>{
      if(db.read(id).state!=='held')return pause(ms);
      if(++rounds>1){
        assert.equal(api.info(db,db.read(id)).errorPreview,undefined);
        db.requestMigration(id,'final');
        return;
      }
      if(stage==='followed'){
        db.requestMigration(id,'final');
        child=follow(db);
        const after=api.info(db,db.read(child)).after;
        assert.deepEqual(after.errorWait,['wait',child,'--until-errors']);
        waiter=api.main(after.errorWait,db);
      }else waiter=api.main([...(stage==='final'?['finish',id,'compile']:['checkpoint',id]),'--until-errors','--until-request'],db);
      assert.equal(pending(),true);
    };
    runtime.inspectEditors=async(mask,step,options)=>{
      if(step&&rounds===1)await (mask===1?first:second).promise;
      return inspect(mask,step,options);
    };
    runtime.compile=(mask,report,budget)=>api.services.compile(mask,report,{...budget,manual:()=>false,
      resources:{...enough,free:1},launch(_,args){
        const failed=rounds===1&&args.includes(projects.left);
        const errors=Array.from({length:8},(_,i)=>'Assets/Scripts/F'+i%3+'.cs('+(42+i)+',7): error CS1061: original details');
        return fakeProcess(22,failed?{command:'recompile',success:false,data:{status:'completed',failed:true,
          compiling:false,summary:{errors:8,warnings:0},errors}}:good);
      }});
    const work=run();
    try{
      await flush();
      assert.equal(pending(),true);
      assert.equal(await waiter,3);
      const ticket=logs.pop(),view=child?ticket.after:ticket;
      assert.equal(ticket.waitReason,'compiler-errors');
      assert.deepEqual(ticket.fileNotice.risks.files.map(c=>[c.path,c.compilerLines]),
        [['Assets/Scripts/F1.cs',[43,46,49]]]);
      assert.equal(view.repairs,undefined);
      assert.equal(view.errorPreview.readOnly,true);
      assert.deepEqual(view.errorPreview.resume,stage==='checkpoint'?['wait',id]:['wait',id,'--until-repair']);
      assert.equal(view.errorPreview.id,id);
      assert.equal(view.errorPreview.stage,stage==='checkpoint'?'checkpoint':'final');
      assert.equal(view.errorPreview.failures.length,1);
      const [failure]=view.errorPreview.failures;
      assert.equal(failure.editorCheck,'pending');
      assert.equal(failure.sites.length,8);
      assert.equal(failure.previewLimited,false);
      assert.equal(new Set(failure.sites.map(s=>s.path)).size,3);
      assert.equal(failure.command,'errors '+id+' left --pass 1');
      assert.doesNotMatch(JSON.stringify(view.errorPreview),/original details|candidate|recompileCommand/);
      assert.equal(await api.main(failure.command.split(' '),db),0);
      const page=logs.pop();
      assert.equal(page.items.length,8);
      assert.equal(failure.downstreamCommand,'downstream '+id+' left');
      assert.equal(page.downstreamCommand,failure.downstreamCommand);
      await assert.rejects(api.main(['downstream',id,'left','--write'],db),/Use downstream/);
      await assert.rejects(api.main(['downstream',id,'right'],db),/No retained/);
      assert.equal(db.claim(other,token),false);
      assert.deepEqual(calls,['stop']);
      const inspectTicket=(row,details)=>{const o=api.info(db,row,details);return child?o.after:o;};
      assert.equal(inspectTicket(db.read(child??id),false).errorPreview,undefined);
      assert.equal(inspectTicket({...db.read(child??id),owner:'someone else'}).errorPreview,undefined);
      assert.equal(await api.main(['wait',child??id,'0','--until-repair'],db),3);
      assert.equal(logs.pop().waitReason,undefined);
      assert.equal(db.sql('SELECT COUNT(*) AS n FROM migration_repairs WHERE id=?').get(id).n,0);
      first.resolve();
      await flush();
      assert.equal(db.claim(other,token),false);
      const verified=inspectTicket(db.read(child??id));
      assert.equal(verified.errorPreview.failures[0].editorCheck,'verified');
      if(stage==='checkpoint')assert.equal(verified.repairs,undefined);
      else{
        assert.equal(verified.repairs[0].state,'needs-root');
        assert.equal(await api.main(['wait',child??id,'0','--until-repair'],db),3);
        assert.equal(logs.pop().waitReason,'repair-root');
      }
    }finally{
      first.resolve();second.resolve();await work;
    }
    assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
    assert.equal(api.info(db,db.read(id)).errorPreview,undefined);
    if(child)assert.equal(db.read(child).state,'stale');
  });
}

test('private repair roots are explicit per role and compatible with an idle listener',t=>{
  const {api}=fixture(t,true,{inspectHost:async()=>true});
  const scope=['both','--idle-listener','right','Assets/Server.unity','--wait'];
  const left=['--repair-root','left','Assets/Scripts'];
  const spec=api.dispatchSpec('migration',[...scope,...left,'--repair-root','right','Assets/ServerCode']);
  assert.deepEqual(spec.repairRoots,{left:'Assets/Scripts',right:'Assets/ServerCode'});
  assert.equal(spec.listener.side,'right');
  assert.equal(spec.offer,true);
  for(const bad of [['left',...left],['both',...left,...left],['both','--repair-root','both','Assets/Scripts'],
      ...['Assets','Assets/../Scripts','Assets/','Assets/.hidden','Assets/Dir:stream'].map(dir=>['both','--repair-root','left',dir])])
    assert.throws(()=>api.dispatchSpec('migration',bad),/private source/);
});

for(const mode of ['compile','reload','late','dirty','unregistered','declare during reload','candidate closed','other declared side',
  'exclusive listener','checkpoint','other input','peer input','target','metadata','I/O failure'])
test('private repair during a staggered paired migration: '+mode,async t=>{
  const f=patchFixture(t,true);
  const {db,api,files,projects,id,runtime,run,calls,spec,left,other,original}=f;
  const source='Assets/Scripts/One.cs',target=path.join(projects.left,source);
  const sibling=path.join(projects.right,'Assets/A.cs');
  files.set(target,original);
  const config={roots:projects,masks:{left:1,right:2}};
  const bytes=(name=source,side='left')=>Buffer.from(JSON.stringify([{side,path:name,find:'class A',replace:'class Fixed'}]));
  const apply=(pass,body=bytes(),services=runtime)=>repairSource(db,id,pass,body,config,services);
  const deferred=['unregistered','declare during reload','candidate closed'].includes(mode);
  const slowReload=mode==='reload'||mode==='declare during reload';
  if(mode==='exclusive listener')spec.exclusiveListener=true;
  else if(mode==='other declared side')spec.repairRoots={right:'Assets/Scripts'};
  else if(!deferred)spec.repairRoots={left:'Assets/Scripts'};
  const peer=Promise.withResolvers(),slow=Promise.withResolvers();
  const launched=[],checked=[],events=[];
  let rounds=0,child,late;
  const pause=runtime.pause,inspect=runtime.inspectEditors;
  runtime.pause=async ms=>{
    if(db.read(id).state!=='held')return pause(ms);
    if(rounds++){
      events.push('held');
      if(child)assert.equal(db.read(child).state,'stale');
      assert.equal(db.claim(other,token),false);
      assert.deepEqual(calls,['stop']);
      assert.equal(db.read(id).code,1);
      db.requestMigration(id,'final');
    }else{
      db.requestMigration(id,mode==='checkpoint'?'checkpoint':'final');
      if(mode!=='checkpoint')child=follow(db);
    }
  };
  runtime.inspectEditors=async(mask,step,options)=>{
    if(step&&mask===2&&slowReload&&rounds===1){await peer.promise;}
    return inspect(mask,step,options);
  };
  runtime.revision=task=>task.kind!=='compile'?null:JSON.stringify([...files].filter(([file])=>
    !task.omitSources?.has(file)&&file.startsWith((task.mask===1?projects.left:projects.right)+path.sep)));
  runtime.compile=(mask,report,budget)=>api.services.compile(mask,report,{...budget,
    resources:{...enough,free:1},manual:()=>false,launch(_,args){
      const first=args.includes(projects.left);
      launched.push(first?'left':'right');
      if(rounds===1&&!first&&!slowReload)return fakeProcess(24,peer.promise);
      const error={command:'recompile',success:false,data:{status:'completed',failed:true,compiling:false,
        summary:{errors:1,warnings:0},errors:[{message:'Assets\\Scripts\\One.cs(57,105): error CS1503: wrong argument'},
          {file:'Assets/Shared/Peer.cs',line:40,code:'CS1061',message:'unrelated'}]}};
      return fakeProcess(first?23:24,rounds===1&&first?error:good);
    }});
  const ticket=run();
  try{
    await flush();
    assert.deepEqual(launched,['left','right']);
    assert.equal(db.read(id).state,'finishing');
    assert.equal(db.claim(other,token),false);
    assert.equal(db.writeBlocker(1).id,id);
    assert.deepEqual(calls,['stop']);
    let offers=api.info(db,db.read(id)).repairs;
    if(deferred){
      const [{state,candidate,pass,command,declare}]=offers;
      assert.equal(state,'needs-root');
      assert.equal(pass,undefined);
      assert.equal(command,undefined);
      assert.deepEqual(declare.slice(0,4),['repair-root',id,candidate,'left']);
      assert.equal(api.info(db,{...db.read(id),owner:'other'}).repairs,undefined);
      await assert.rejects(apply(candidate),/No matching/);
      const log=[];
      t.mock.method(console,'log',s=>log.push(JSON.parse(s)));
      t.mock.method(console,'error',()=>{});
      const following=api.info(db,db.read(child));
      assert.deepEqual(following.after.repairWait,['wait',child,'--until-repair']);
      assert.deepEqual(following.after.repairs,offers);
      assert.equal(api.info(db,db.read(child),false).after.repairs,undefined);
      assert.equal(api.info(db,{...db.read(child),owner:'other'}).after.repairs,undefined);
      for(const wait of [['wait',id,'0','--until-repair'],['wait',child,'0','--until-repair'],['reviews','watch','--mine','0']]){
        assert.equal(await api.main(wait,db),3);
        assert.equal(log.pop().waitReason,'repair-root');
      }
      const register=(dir='Assets/Scripts',role='left',key=candidate)=>api.main(['repair-root',id,key,role,dir],db);
      await assert.rejects(register('Assets'),/private source directory/);
      await assert.rejects(register('Assets/../Scripts'),/private source directory/);
      await assert.rejects(register('Assets/Script'),/no reported/);
      await assert.rejects(register('Assets/Scripts','right'),/No matching/);
      await assert.rejects(register(undefined,'left','old candidate'),/No matching/);
      if(mode==='candidate closed'){
        const stat=fs.lstatSync;
        mockLstat(t,(file,...args)=>{
          if(file===path.dirname(target)){
            assert.equal(db.db.isTransaction,false);
            db.sql("UPDATE migration_repairs SET state='closed' WHERE id=?").run(id);
          }
          return stat(file,...args);
        });
        await assert.rejects(register(),/expired/);
      }
      if(mode==='declare during reload'){
        const setOwner=db.sql('UPDATE jobs SET owner=? WHERE id=?');
        setOwner.run('another',id);
        assert.equal(api.info(db,db.read(child)).after.repairs,undefined);
        await assert.rejects(register(),/another conversation/);
        setOwner.run(api.owner,id);
        const nested=path.join(projects.left,'Assets/Scripts/.git');
        files.set(nested,'gitdir');
        await assert.rejects(register(),/nested repository/);
        files.delete(nested);
        assert.equal(await register(),0);
        const result=log.pop();
        assert.equal(result.state,'open');
        assert.notEqual(result.pass,candidate);
        assert.deepEqual(result.paths,[source]);
        assert.deepEqual(result.command,['repair',id,result.pass]);
        await assert.rejects(apply(candidate),/No matching/);
        await assert.rejects(register(),/No matching/);
        offers=api.info(db,db.read(id)).repairs;
        assert.equal(offers[0].pass,result.pass);
        assert.equal(await api.main(['wait',child,'0','--until-repair'],db),3);
        const waiting=log.pop();
        assert.equal(waiting.waitReason,'repair');
        assert.deepEqual(waiting.after.repairs[0].command,['repair',id,result.pass]);
        assert.equal(waiting.id,child);
      }
    }
    if(['checkpoint','exclusive listener','other declared side'].includes(mode)){
      assert.equal(offers,undefined);
    }else if(['candidate closed','unregistered'].includes(mode)){
      assert.equal(files.get(target),original);
    }else{
      const [{pass,paths}]=offers;
      await assert.rejects(api.main(['repair-root',id,pass,'left','Assets/Shared'],db),/No matching/);
      assert.deepEqual(paths,[source]);
      assert.equal(api.info(db,db.read(id),false).repairs,undefined);
      assert.equal(db.read(child).state,'queued');
      await assert.rejects(apply('old pass'),/No matching/);
      await assert.rejects(apply(pass,bytes('Assets/A.cs')),/reported private/);
      await assert.rejects(apply(pass,bytes('Assets/A.cs','right')),/selected scope/);
      if(mode==='compile'){
        const setOwner=db.sql('UPDATE jobs SET owner=? WHERE id=?');
        setOwner.run('another',id);
        await assert.rejects(apply(pass),/another conversation/);
        setOwner.run(api.owner,id);
        db.sql("UPDATE jobs SET requested='native' WHERE id=?").run(id);
        await assert.rejects(apply(pass),/No matching/);
        db.sql("UPDATE jobs SET requested='final' WHERE id=?").run(id);
        const metadata=path.join(projects.left,'Assets/Scripts/.git');
        files.set(metadata,'gitdir: other repository');
        await assert.rejects(apply(pass),/nested repository/);
        files.delete(metadata);
        await assert.rejects(apply(pass,bytes(),{...runtime,inspectEditors:async()=>[{...left,pid:999}]}),/clean Edit/);
        await assert.rejects(apply(pass,bytes(),{...runtime,refreshState:async()=>[{side:'left',manual:false}]}),/Manual refresh/);
        files.set(target,original+'// changed');
        await assert.rejects(apply(pass),/Inputs changed/);
        files.set(target,original);
      }
      const services={...runtime,inspectEditors:async (mask,_,options)=>{
        checked.push(mask);
        assert.equal(options.before[0].pid,left.pid);
        if(mode==='late')await slow.promise;
        return [{...left,dirty:mode==='dirty'}];
      },refreshState:async mask=>{checked.push(mask);return [{side:'left',manual:true}];}};
      if(mode==='late')late=apply(pass,bytes(),services);
      else if(mode==='dirty')await assert.rejects(apply(pass,bytes(),services),/clean Edit/);
      else if(mode==='I/O failure'){
        t.mock.method(fs,'renameSync',()=>{throw Error('interrupted');});
        await assert.rejects(apply(pass,bytes(),services),/interrupted/);
      }else{
        const result=await apply(pass,bytes(),services);
        assert.equal(result.needsCompile,true);
        const declared=await fileCommand(db,projects,api.owner,[]);
        assert.deepEqual(declared.claims.map(c=>[c.side,c.path,c.seq]),[['left',source,db.read(id).seq]]);
        assert.equal(db.read(id).state,'finishing');
        assert.equal(db.claim(other,token),false);
        assert.equal(files.get(target),original.replace('class A','class Fixed'));
        assert.equal(files.get(sibling),original);
        assert.deepEqual(calls,['stop']);
        assert.deepEqual(checked,[1,1]);
        await assert.rejects(apply(pass),/No matching/);
        if(mode==='other input')files.set(path.join(projects.left,'Assets/A.cs'),'changed');
        if(mode==='peer input')files.set(sibling,'changed');
        if(mode==='target')files.set(target,'changed');
        if(mode==='metadata')files.set(target+'.meta','guid: changed');
      }
    }
  }finally{
    peer.resolve(good);
    await ticket;
    if(late){
      const ended=db.read(id).state;
      slow.resolve();
      await assert.rejects(late,/window closed/);
      assert.equal(ended,'succeeded');
      assert.equal(files.get(target),original);
    }
  }
  const drift=['other input','peer input','target','metadata','I/O failure'].includes(mode);
  assert.equal(db.read(id).state,drift?'review':'succeeded',db.read(id).reason);
  assert.deepEqual(launched,drift?['left','right']:['left','right','left','right']);
  assert.deepEqual(events,drift?[]:['held']);
  assert.deepEqual(calls,drift?['stop']:['stop','play']);
  assert.equal(db.claim(other,token),!drift);
});

for(const mode of ['both','legacy','bad last context','late drift','other member','second meta','partial I/O','wrong role','extra file','not diagnosed'])
test('private batch repair finishes before the other Editor leaves its reload: '+mode,async t=>{
  const {db,api,files,projects,id,runtime,run,calls,spec,left,other,original}=patchFixture(t,true);
  const names=['Assets/Scripts/One.cs','Assets/Scripts/Two.cs'],full=names.map(f=>path.join(projects.left,f));
  const rows=names.map(file=>({path:file,find:'class A',replace:'class Fixed'}));
  for(const file of full)files.set(file,original);
  const config={roots:projects,masks:{left:1,right:2}},log=[];
  const gate=Promise.withResolvers(),check=runtime.inspectEditors,pause=runtime.pause;
  t.mock.method(console,'log',s=>log.push(JSON.parse(s)));
  t.mock.method(console,'error',()=>{});
  spec.repairRoots={left:'Assets/Scripts'};
  let round=0,slow=false,watch;
  runtime.pause=async ms=>{
    if(db.read(id).state!=='held')return pause(ms);
    if(++round===1&&mode==='both')watch=api.main(['finish',id,'compile','--until-repair'],db);
    else db.requestMigration(id,'final');
  };
  runtime.inspectEditors=async(mask,step,options)=>{
    if(step&&mask===2&&round===1){slow=true;await gate.promise;}
    return check(mask,step,options);
  };
  runtime.revision=task=>task.kind!=='compile'?null:JSON.stringify([...files].filter(([file])=>
    !task.omitSources?.has(file)&&file.startsWith((task.mask===1?projects.left:projects.right)+path.sep)));
  runtime.compile=async(mask,report,budget)=>{
    if(round>1)return {code:0,output:'clean'};
    for(const side of ['left','right']){
      report(null,{side,phase:side==='left'?'failed':'succeeded',timing:{exitToResultMs:1,verifiedAt:40},
        diagnostics:side==='left'?{errors:2,messages:names.map(f=>f+'(1,2): error CS1503: private')}:undefined});
      budget.onCompiled(side,{record(){}});
    }
    return {code:1,output:'compiler error'};
  };
  const ticket=run();
  try{
    await flush();
    assert.equal(slow,true);
    if(mode==='legacy')db.sql("UPDATE migration_repairs SET guard=NULL WHERE id=?").run(id);
    if(watch)assert.equal(await watch,3);
    else assert.equal(await api.main(['wait',id,'0','--until-repair'],db),3);
    const window=log.pop();
    assert.equal(window.waitReason,'repair');
    const [offer]=window.repairs;
    assert.deepEqual(offer.paths,names);
    assert.equal(offer.maxFiles,mode==='legacy'?1:2);
    assert.equal(await api.main(['reviews','watch','--mine','0'],db),3);
    const group=log.pop();
    assert.equal(group.waitReason,'repair');
    assert.deepEqual(group.tickets[0].repairs[0].command,['repair',id,offer.pass]);
    if(mode==='wrong role')rows[1].side='right';
    if(mode==='bad last context')rows[1].find='missing';
    if(mode==='extra file')rows.push({...rows[0],path:'Assets/Shared/One.cs'});
    if(mode==='not diagnosed')rows[1].path='Assets/Scripts/Three.cs';
    if(mode==='partial I/O'){
      const rename=fs.renameSync;
      t.mock.method(fs,'renameSync',(src,dst)=>{
        if(dst===full[1])throw Error('interrupted last rename');
        return rename(src,dst);
      });
    }
    const services={...runtime,inspectEditors:async mask=>{
      assert.equal(mask,1);
      if(mode==='late drift')files.set(full[1],original+'// intervening change');
      return [{...left}];
    },refreshState:async mask=>{assert.equal(mask,1);return [{...state,side:'left'}];}};
    const apply=()=>repairSource(db,id,offer.pass,Buffer.from(JSON.stringify(rows)),config,services);
    if(['both','other member','second meta'].includes(mode)){
      const result=await apply();
      assert.deepEqual(result.paths,names);
      for(const file of full)assert.equal(files.get(file),original.replace('class A','class Fixed'));
      assert.equal(db.sql('SELECT count(*) AS n FROM source_receipts WHERE id=?').get(id).n,2);
      await assert.rejects(apply(),/No matching/);
      if(mode==='other member')files.set(full[1],'unexpected');
      if(mode==='second meta')files.set(full[1]+'.meta','guid: other');
    }else if(mode==='partial I/O'){
      await assert.rejects(apply(),/interrupted last/);
      assert.equal(files.get(full[1]),original);
      assert.equal(db.sql('SELECT state FROM migration_repairs WHERE id=?').get(id).state,'interrupted');
    }else{
      await assert.rejects(apply(),/Original worker|selected scope|context missing|Inputs changed|reported private/);
      assert.equal(files.get(full[0]),original);
      if(mode==='legacy'){rows.pop();assert.equal((await apply()).path,names[0]);}
    }
    assert.equal(db.read(id).state,'finishing');
    assert.equal(db.claim(other,token),false);
    assert.deepEqual(calls,['stop']);
  }finally{gate.resolve();await ticket;}
  const drift=['late drift','other member','second meta','partial I/O'].includes(mode);
  assert.equal(db.read(id).state,drift?'review':'succeeded',db.read(id).reason);
  assert.deepEqual(calls,drift?['stop']:['stop','play']);
  assert.equal(round,drift?1:2);
});

for(const mode of ['once','deferred root','failed again','both repaired','peer failed','peer changed','late source','late meta',
  'changed scene','changed pid','lost manual','legacy worker','old pass','unknown peer',
  'keep','keep later edit','keep cancelled','keep changed policy','keep peer meta','keep retry failed','keep section','keep wrong hash',
  'keep no peer','keep wrong child','keep old worker','keep original only','keep peer stamp','keep late meta','keep both repaired'])
test('automatic repair recompile stays on the verified migration: '+mode,async t=>{
  const {api,db,id,other,spec,left,right,projects,files,original,runtime,calls,run}=patchFixture(t,true);
  const pathName='Assets/Scripts/One.cs',target=path.join(projects.left,pathName);
  files.set(target,original);
  const gate=Promise.withResolvers(),inspect=runtime.inspectEditors,pause=runtime.pause;
  const both=mode==='both repaired'||mode==='keep both repaired',next=Promise.withResolvers(),reported=Promise.withResolvers();
  const keep=mode.startsWith('keep'),survives=mode==='keep'||mode==='keep later edit',retained=survives||mode==='keep retry failed';
  const reject=['keep section','keep wrong hash','keep no peer','keep wrong child','keep old worker','keep original only'].includes(mode);
  const failAgain=mode==='failed again'||mode==='keep retry failed';
  let sibling,initial;
  let held=0,child,attempts=0,paused=false,pass,offer,expectedPause,second,watch,leftReports=0;
  const launches=[],messages=[],manual=[],out=[];
  const edit={path:pathName,find:'class A',replace:'class Fixed'};
  t.mock.getter(process,'stdin',()=>({async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify([edit]));}}));
  t.mock.method(console,'log',s=>out.push(JSON.parse(s)));
  t.mock.method(console,'error',(_,ticket,side,event)=>{
    if(ticket===id&&side==='left'&&event==='read-only compiler result'&&++leftReports===2)reported.resolve(true);
  });
  if(mode!=='deferred root')spec.repairRoots={left:'Assets/Scripts'};
  if(both){
    spec.repairRoots.right='Assets/Scripts';
    files.set(path.join(projects.right,pathName),original);
  }
  const pausedSince=()=>db.sql('SELECT since FROM migration_pauses WHERE id=?').get(id)?.since;
  runtime.pause=async ms=>{
    const row=db.read(id);
    if(row.state!=='held')return pause(ms);
    if(++held>2)throw Error('Repeated without a new request.');
    if(held===2)messages.push(row.reason);
    db.requestMigration(id,'final');
    if(held!==1)return;
    expectedPause=pausedSince();
    if(!keep||mode==='keep original only'){child=follow(db);return;}
    const entries=[{side:'left',path:pathName,reviewLines:mode==='keep section'}];
    if(mode!=='keep no peer')entries.push({side:'right',path:'Assets/A.cs'});
    const guard=captureManifest(projects,{left:1,right:2},3,1,entries,
      side=>runtime.revision({kind:'compile',mask:side==='left'?1:2}));
    if(mode==='keep wrong hash')guard.files[0].hash='b'.repeat(64);
    if(mode==='keep peer stamp')guard.versions.right='other';
    child=follow(db,{...followSpec,latest:id,guard});
    initial=db.read(child);
    if(mode==='keep')sibling=follow(db,{...followSpec,kind:'census'});
  };
  runtime.revision=task=>{
    if(task.kind!=='compile')return null;
    const root=task.mask===1?projects.left:projects.right;
    const inputs=[...files].filter(([file])=>!task.omitSources?.has(file)&&file.endsWith('.cs')&&file.startsWith(root+path.sep));
    return 'a'.repeat(64)+'.'+createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
  };
  runtime.inspectEditors=async(mask,step,options)=>{
    if(step&&paused&&(both&&mask===1&&attempts===1||mode==='failed again'&&mask===2&&attempts===2))await next.promise;
    if(step&&mask===2&&attempts===1){
      paused=true;
      await gate.promise;
      if(mode==='unknown peer')throw Error('Lost original Editor.');
    }
    const states=await inspect(mask,step,options);
    if(mask===3&&!step&&attempts===1&&held===1&&db.read(id).state==='finishing'){
      if(mode==='late source')files.set(target,'replacement was changed');
      if(mode==='late meta'||mode==='keep late meta')files.set(target+'.meta','guid: changed');
      if(mode==='changed scene')states[1].scene='Assets/Other.unity';
      if(mode==='changed pid')states[1].pid++;
    }
    return states;
  };
  const failed={command:'recompile',success:false,data:{failed:true,status:'completed',compiling:false,
    errors:[{message:pathName+'(7,3): error CS1503: wrong argument'}],summary:{errors:1,warnings:0}}};
  runtime.compile=(mask,report,budget)=>{
    ++attempts;
    if(budget.requireManual){
      assert.equal(pausedSince(),expectedPause);
      assert.equal(db.read(child).state,retained?'queued':mode==='keep cancelled'?'cancelled':'stale',db.read(child).reason);
      if(retained){
        assert.equal(db.verification(child).versions,null);
        assert.deepEqual(api.info(db,db.read(child)).after.repairRetry,{side:'left',files:1});
        assert.equal(db.read(child).seq,initial.seq);
        assert.equal(db.read(child).started,null);
      }
      if(sibling)assert.equal(db.read(sibling).state,'stale');
      assert.equal(db.claim(other,token),false);
      assert.equal(db.writeBlocker(3).id,id);
      assert.equal(db.read(id).state,'finishing');
      assert.equal(held,1);
      assert.equal(budget.retryPeer,both?undefined:'right');
      assert.equal(db.compilers(id).every(c=>c.previousTiming?.recompileAfterRepair),true);
      assert.equal(api.info(db,db.read(id)).repairs,undefined);
      if(mode==='once')second=follow(db);
    }
    const reads={left:0,right:0};
    // Only an unchanged, verified peer can bypass a critical serial hold.
    return api.services.compile(mask,report,{...budget,resources:{...enough,free:(budget.retryPeer?512:1024)*MiB},manual:()=>false,
      readRefresh:async mask=>{
        const side=mask===1?'left':'right',n=reads[side]++;
        manual.push(side);
        return [{...state,side,manual:mode!=='lost manual',domains:1+n,compilations:2+n}];
      },
      launch(_,args){
        const first=args.includes(projects.left);
        launches.push([attempts,first?'left':'right']);
        const error=attempts===1&&(first||both||mode==='peer failed')||attempts===2&&failAgain&&first;
        return fakeProcess(first?23:24,error?failed:{...good,data:{...good.data,status:first||both?'completed':'up_to_date'}});
      }});
  };
  t.mock.method(api.services,'revision',runtime.revision);
  const repairSide=mask=>{
    assert.ok(mask===1||both&&mask===2);
    return mask===1?left:right;
  };
  t.mock.method(api.services,'inspectEditors',async mask=>[{...repairSide(mask)}]);
  t.mock.method(api.services,'refreshState',async mask=>[{...state,side:repairSide(mask).side}]);
  const work=run();
  try{
    await flush();
    assert.equal(paused,true,db.read(id).reason);
    assert.equal(db.claim(other,token),false);
    if(mode==='legacy worker')db.sql('UPDATE migration_repairs SET guard=? WHERE id=?').run('{"batch":true}',id);
    if(mode==='keep old worker')db.sql('UPDATE migration_repairs SET guard=? WHERE id=?').run('{"batch":true,"recompile":true}',id);
    [offer]=api.info(db,db.read(child)).after.repairs;
    if(mode==='deferred root'){
      assert.equal(offer.state,'needs-root');
      assert.equal(await api.main([...offer.declare.slice(0,4),'Assets/Scripts'],db),0);
      offer=out.pop();
    }
    pass=offer.pass;
    assert.equal(offer.state,'open');
    await assert.rejects(api.main([...offer.command,'--force'],db),/Use repair/);
    if(mode==='legacy worker'){
      assert.equal(offer.recompileCommand,undefined);
      await assert.rejects(api.main([...offer.command,'--recompile'],db),/Original worker/);
      assert.equal(files.get(target),original);
    }else{
      if(mode==='failed again')watch=api.main(['wait',id,'3'],db);
      assert.deepEqual(offer.recompileCommand,['repair',id,pass,'--recompile']);
      const requested=[...offer.recompileCommand,'--keep-verify',mode==='keep wrong child'?other:child];
      if(keep&&!reject)assert.deepEqual(offer.keepVerifyCommand,requested);
      if(reject){
        await assert.rejects(api.main(requested,db),/No patch applied/);
        assert.equal(files.get(target),original);
      }
      assert.equal(await api.main(keep&&!reject?requested:offer.recompileCommand,db),0);
      const receipt=out.pop();
      assert.equal(receipt.keepVerifyRequested,keep&&!reject?child:undefined);
      if(keep&&!reject)assert.deepEqual(receipt.checkSections,['files','check','left',pathName]);
      assert.equal(receipt.recompileRequested,true);
      assert.deepEqual(receipt.wait,['wait',id,'--until-repair']);
      assert.equal(api.info(db,db.read(id)).repairs[0].recompileRequested,true);
      assert.equal(files.get(target),original.replace('class A','class Fixed'));
      assert.equal(db.read(child).state,'queued');
      assert.equal(db.read(id).state,'finishing');
      assert.equal(held,1);
      assert.equal(attempts,1);
      assert.deepEqual(calls,['stop']);
      await assert.rejects(api.main(offer.recompileCommand,db),/No matching/);
      if(mode==='peer changed')files.set(path.join(projects.right,'Assets/A.cs'),'changed');
      if(mode==='keep cancelled')db.cancel(child);
      if(mode==='keep changed policy')db.sql("UPDATE verification_policies SET guard=json_set(guard,'$.mask',0) WHERE id=?").run(child);
      if(mode==='keep peer meta')files.set(path.join(projects.right,'Assets/A.cs.meta'),'guid: changed');
      if(mode==='old pass')db.sql("UPDATE migration_repairs SET state='interrupted' WHERE id=?").run(id);
    }
    if(both){
      gate.resolve();
      await flush();
      const rightOffer=api.info(db,db.read(id)).repairs.find(r=>r.side==='right');
      assert.equal(await api.main(rightOffer.recompileCommand,db),0);
      assert.equal(files.get(path.join(projects.right,pathName)),original.replace('class A','class Fixed'));
    }
    if(watch){
      gate.resolve();
      assert.equal(await Promise.race([reported.promise,watch]),true);
      assert.equal(leftReports,2);
    }
  }finally{gate.resolve();next.resolve();await work;await watch;}
  const blocked=['keep late meta','peer changed','late source','late meta','changed scene','changed pid','lost manual','old pass','unknown peer'].includes(mode);
  assert.equal(db.read(id).state,blocked?'review':'succeeded',db.read(id).reason);
  assert.equal(db.read(child).state,survives?'queued':mode==='keep cancelled'?'cancelled':'stale',db.read(child).reason);
  if(survives){
    const link=db.verification(child,true);
    assert.deepEqual(link.versions,link.guard.versions);
    assert.equal(link.guard.files[0].hash,createHash('sha256').update(files.get(target)).digest('hex'));
    assert.equal(manifestIssue(projects,{left:1,right:2},3,link.guard),'');
    assert.equal(db.blocker(db.read(child)).id,other);
  }
  assert.deepEqual(calls,blocked?['stop']:['stop','play']);
  assert.equal(db.claim(other,token),!blocked);
  if(blocked){
    assert.equal(held,1);
    assert.equal(launches.length,2);
    if(mode==='lost manual')assert.ok(manual.length);
    if(mode==='late meta')assert.match(db.read(id).reason,/One.cs.meta/);
    if(mode==='late source')assert.match(db.read(id).reason,/Inputs changed/);
    if(mode==='changed scene')assert.match(db.read(id).reason,/scene required/);
    if(mode==='changed pid')assert.match(db.read(id).reason,/instance changed/);
  }else if(mode==='peer failed'||mode==='legacy worker'){
    assert.equal(held,2);
    assert.equal(attempts,2);
    assert.deepEqual(manual,[]);
    if(mode==='peer failed')assert.match(messages[0],/Not every failed side/);
  }else{
    assert.equal(held,failAgain?2:1);
    assert.equal(attempts,failAgain?3:2);
    assert.deepEqual(manual,failAgain?['left','right']:both?['left','left','right','right']:['left','left','right']);
    assert.equal(launches.length,attempts*2);
    if(second)assert.ok(db.verification(second).versions);
    if(failAgain)assert.match(messages[0],/Repair and retry/);
    assert.equal(right.playing,true);
  }
  if(survives){
    assert.equal(db.complete(other,'succeeded',{code:0},['checking']),true);
    if(mode==='keep later edit')files.set(target,files.get(target)+'// unexpected');
    const ran=[];
    await api.work(db,child,token,{...followSpec,latest:id},{...runtime,
      pause:async()=>assert.fail('Unexpected delay on retained test'),
      compile:async mask=>{ran.push(mask);return {code:0,output:'compiled'};},
      execute:async()=>{ran.push('script');return {code:0,output:'passed'};}
    });
    assert.equal(db.read(child).state,mode==='keep'?'succeeded':'stale',db.read(child).reason);
    assert.deepEqual(ran,mode==='keep'?[1,'script']:[]);
  }
});

for(const kind of ['migration','edit'])test('blocked '+kind+' offers poll without writers and only record actual review transitions',t=>{
  const {db}=fixture(t,true);
  const add=(kind,mask,who)=>{
    const id=db.create({kind,mask,token,who,version:null});
    assert.ok(db.register(id,token));
    return id;
  };
  const running=(mask,who)=>{
    const id=add('script',mask,who);
    assert.ok(db.claim(id,token)&&db.seal(id,token)&&db.start(id,token,null));
    return id;
  };
  const left=running(1,'left-runner'),right=running(2,'right-runner');
  const both=add(kind,3);
  const later=add('patch',1,'writer');
  const wait=()=>db.sql('SELECT * FROM offer_waits WHERE id=?').get(both);
  const write=t.mock.method(db,'transaction');
  function checkReadOnly(){
    const count=write.mock.callCount();
    for(let i=0;i<120;i++){
      assert.equal(db.claim(both,token,true),false);
      assert.equal(db.claim(later,token),false);
    }
    assert.equal(write.mock.callCount(),count);
    assert.equal(db.read(both).state,'queued');
  }
  checkReadOnly();
  assert.equal(wait(),undefined);
  // An unrelated second blocker going to review cannot accrue any credit.
  db.complete(right,'review',{});
  checkReadOnly();
  assert.equal(wait(),undefined);
  db.complete(left,'review',{});
  assert.equal(db.claim(both,token,true),false);
  assert.equal(wait().blocker,left);
  const paused=wait();
  checkReadOnly();
  assert.deepEqual(wait(),paused);
  db.complete(left,'failed',{},['review']);
  assert.equal(wait().blocker,null);
  assert.equal(db.claim(both,token,true),false);
  assert.equal(wait().blocker,right);
  // The blocked pair cannot keep an eligible single-role patch out.
  assert.ok(db.claim(later,token));
  assert.equal(db.claim(both,token,true),false);
  assert.equal(wait().blocker,right);
  db.complete(right,'failed',{},['review']);
  assert.equal(wait().blocker,null);
  assert.equal(db.claim(both,token,true),false);
  db.complete(later,'cancelled',{},['checking']);
  assert.ok(db.claim(both,token,true));
  assert.equal(db.read(both).state,'checking');
});

test('busy waiters skip write locks and history while the other role keeps dispatching',t=>{
  const {db,create}=fixture(t,true);
  for(let i=0;i<64;i++)db.complete(create('compile','history'),'succeeded',{code:0},['queued']);
  const parent=db.create({kind:'migration',mask:1,token,version:null});
  db.register(parent,token);
  assert.ok(db.claim(parent,token));
  db.seal(parent,token);
  db.start(parent,token,null);
  db.requestMigration(parent,'final');
  const queued=Array.from({length:8},(_,i)=>db.create({kind:i%2?'compile':'patch',mask:1,who:'pending'+i,token,version:null}));
  const free=db.create({kind:'compile',mask:2,who:'other',token,version:null});
  for(const id of [...queued,free])db.register(id,token);
  const write=t.mock.method(db,'transaction'),list=t.mock.method(db,'list');
  for(let i=0;i<180;i++)for(const id of queued){
    assert.equal(db.claim(id,token),false);
    db.reap(()=>true);
  }
  assert.equal(write.mock.callCount(),0);
  assert.equal(list.mock.callCount(),0);
  assert.ok(db.claim(free,token));
  assert.equal(write.mock.callCount(),1);
  db.complete(parent,'succeeded',{code:0},['finishing']);
  assert.equal(db.claim(queued[1],token),false);
  assert.ok(db.claim(queued[0],token));
  assert.equal(db.claim(queued[1],token),false);
});

test('a paused repair publisher keeps review protected, and a dead one cannot return the pass to held',async t=>{
  const {db,projects,create}=fixture(t,true);
  const id=create('migration');
  db.register(id,token);db.claim(id,token);db.start(id,token,null);db.requestMigration(id,'final');
  const publisher=3456;
  db.sql(`INSERT INTO migration_repairs(id,side,pass,editor_pid,stamp,paths,state,pid)
    VALUES(?,'left','attempt',123,'version','[]','writing',?)`).run(id,publisher);
  let time=0,live=true;
  t.mock.method(process,'kill',(pid,signal)=>{
    assert.equal(signal,0);
    assert.equal(pid,publisher);
    if(!live)throw Object.assign(Error('gone'),{code:'ESRCH'});
  });
  const drain=()=>finishRepairs(db,id,projects,{left:1,right:2},{pause:async()=>{time+=60000;}},()=>time,1);
  await assert.rejects(drain(),/Unconfirmed source repair/);
  assert.equal(time,60000);
  db.complete(id,'review',{reason:'interrupted repair'});
  assert.equal(db.hasLiveProcess(db.read(id),pid=>pid===publisher),true);
  assert.equal(db.writeBlocker(3).id,id);
  live=false;
  await assert.rejects(drain(),/Unconfirmed source repair/);
  assert.equal(time,60000);
});

test('coded prerequisites preview cannot admit a test, leak a private reply or prepare while another ticket is active',async()=>{
  const issue={side:'left',product:'Renderer',reason:'inputs-changed'};
  const spec={kind:'script',mask:1,test:true};
  let result={ready:false,issues:[{...issue,private:'sensitive details'}]},runs=0;
  const binding={preview:true,check:({editors})=>{
    assert.deepEqual(editors,['left']);return result;
  },prepare:()=>{runs++;result=true;}};
  const proc=testPreparation(binding,{left:'a',right:'b'},{left:1,right:2},{});
  assert.deepEqual(await proc.preview(spec),{issues:[issue],detail:' left/Renderer (inputs-changed).'});
  assert.equal(runs,0);
  await proc.before(spec);
  assert.equal(runs,1);
  assert.equal(await proc.check(spec),undefined);
  for(const invalid of [true,null,[],[null],[{...issue,side:'right'}],[{...issue,reason:'C:/path'}],
    [{...issue,product:'x'.repeat(49)}],Array(65).fill(issue)]){
    result={ready:false,issues:invalid};
    await assert.rejects(proc.check(spec),/scoped product/);
    assert.match((await proc.preview(spec)).detail,/unavailable/);
  }
  result={ready:true,issues:[issue]};
  await assert.rejects(proc.check(spec),/scoped product/);
  assert.equal(runs,1);
});

for(const stage of ['admission','before-test','fixed in queue'])
test('a protected successor reports each missing product alongside the original manifest, '+stage,async t=>{
  const issues=[{side:'left',product:'Renderer',reason:'inputs-changed'},
    {side:'right',product:'Codec',reason:'output-missing'}];
  let dirty=true,runs=0,builds=0;
  const hook={preview:true,check:()=>dirty?{ready:false,issues}:true,prepare:assert.fail};
  const {api,db,runtime,parent,first,files,target,versions,spec,enqueue}=guardedFollow(t,false,{prepareTest:hook});
  const id=enqueue();
  const original=db.verification(id,true).guard;
  db.complete(parent,'succeeded',{code:0,compiled:versions});
  db.register(first,token);
  assert.equal(db.blocker(db.read(id)).id,first);
  db.claim(first,token);db.start(first,token,null);
  db.requestMigration(first,'final','other');
  versions.left=stamp('a','c');
  if(stage==='admission')files.set(target,'class Changed {}');
  else dirty=false;
  db.complete(first,'succeeded',{code:0,compiled:versions});
  runtime.compile=async()=>{
    builds++;
    if(stage==='before-test'){dirty=true;files.set(target+'.meta','guid: replaced');}
    return {code:0,output:'compiled'};
  };
  runtime.execute=async()=>{runs++;return {code:0};};
  await api.work(db,id,token,spec,runtime);
  const row=db.read(id),info=api.info(db,row);
  assert.deepEqual(db.verification(id,true).guard,original);
  assert.equal(builds,stage==='admission'?0:1);
  assert.equal(runs,stage==='fixed in queue'?1:0);
  if(stage==='fixed in queue'){
    assert.equal(row.state,'succeeded',row.reason);
    assert.equal(info.prerequisites,undefined);
    return;
  }
  assert.equal(row.state,'stale',row.reason);
  assert.equal(info.protectedChanges[0].stage,stage);
  assert.deepEqual(info.prerequisites,{stage,issues});
  assert.equal(api.info(db,{...row,owner:'another'}).prerequisites,undefined);
  assert.equal(api.info(db,row,false).prerequisites,undefined);
  assert.match(row.reason,/left\/Renderer \(inputs-changed\).*right\/Codec \(output-missing\)/);
});

for(const scenario of ['independent','conflict','changed meta','other role','different product','changed finish',
  'unknown','exact','missing','second change','failure','cancel','peer before','peer after','publisher won','late receipt'])
test('tracked verification prepares only eligible newer inputs, '+scenario,async t=>{
  const issues=[{side:'left',product:'Renderer',reason:'inputs-changed'}];
  if(scenario==='other role')issues[0].side='right';
  if(scenario==='missing')issues[0].reason='output-missing';
  let dirty=true,prepares=0,runs=0,checks=0,compile=0;
  const hook={
    check({editors}){
      checks++;
      if(checks===2&&scenario==='publisher won')dirty=false;
      if(checks===2&&scenario==='late receipt')issues[0].reason='receipt-invalid';
      if(scenario==='unknown')return false;
      return !dirty||{ready:false,issues:issues.filter(i=>editors.includes(i.side))};
    },
    async prepare({env,editors,report}){
      prepares++;
      assert.equal(db.db.isTransaction,false);
      assert.deepEqual(editors,['left']);
      assert.equal(env.UNITY_QUEUE_TICKET,undefined);
      assert.equal(env.UNITY_QUEUE_PROOF,undefined);
      assert.equal(env.UNITY_QUEUE_PREPARATION_ID,id);
      assert.deepEqual(JSON.parse(env.UNITY_QUEUE_PREPARATION_INPUTS),issues);
      assert.equal(db.read(id).state,'waiting');
      assert.equal(db.read(id).started,null);
      assert.equal(db.claim(id,token),false);
      assert.equal(db.retryAdmission(id,token),false);
      assert.equal(db.writeBlocker(3),undefined);
      assert.equal(db.window(id),undefined);
      assert.equal(db.owns(id,token,1),false);
      assert.equal(db.endPreparation(id,'foreign'),false);
      assert.equal(report('building','Renderer',112,378),true);
      assert.equal(report('building','Other'),false);
      assert.throws(()=>report('building','Renderer',379,378),/progress/);
      assert.throws(()=>report('building','../secrets'),/progress/);
      assert.equal(api.info(db,db.read(id),false).preparation.progress.observed,112);
      assert.throws(()=>db.create({kind:'compile',token,mask:2,version:null,preparingFor:id}),/scope/);
      assert.throws(()=>db.create({kind:'compile',who:'another',token,mask:1,version:null,preparingFor:id}),/scope/);
      if(scenario==='cancel'){
        db.cancel(id);
        assert.equal(report('publishing','Renderer'),false);
        assert.throws(()=>db.create({kind:'compile',token,mask:1,version:null,preparingFor:id}),/scope/);
        return;
      }
      if(scenario==='failure')throw Error('independent build stopped');
      const sub=db.create({kind:'compile',mask:1,token,version:null,preparingFor:id});
      db.register(sub,token);
      assert.ok(db.claim(sub,token)&&db.start(sub,token,null));
      assert.equal(api.info(db,db.read(id)).preparation.ticket.id,sub);
      db.complete(sub,'succeeded',{code:0});
      if(scenario==='changed meta')files.set(target+'.meta','changed');
      if(scenario==='peer after')versions.right=stamp('b','d');
      if(scenario==='different product')issues[0].product='Other';
      dirty=['second change','different product'].includes(scenario);
      versions.left=stamp('e','b');
    }
  };
  const {api,db,runtime,parent,first,files,target,versions,spec,entries,manifest}=guardedFollow(t,false,{prepareTest:hook});
  const op=scenario==='exact'?followSpec:spec;
  const id=follow(db,{...op,trackPreparation:true,guard:op.latest?manifest(entries):undefined});
  const seq=db.read(id).seq,original=db.verification(id,true).guard;
  if(scenario==='changed finish')versions.left=stamp('a','f');
  db.complete(parent,'succeeded',{code:0,compiled:versions});
  db.complete(first,'cancelled',{},['queued']);
  if(scenario!=='exact')versions.left=stamp('a','c');
  if(scenario==='conflict')files.set(target,'updated');
  if(scenario==='peer before')versions.right=stamp('c','f');
  runtime.compile=async mask=>{assert.equal(mask,1);compile++;return {code:0,output:'compiled'};};
  runtime.execute=async()=>{runs++;return {code:0};};
  await api.work(db,id,token,op,runtime);
  const row=db.read(id),summary=api.info(db,row);
  const started=['independent','publisher won'].includes(scenario);
  const prepared=['independent','changed meta','different product','peer after','second change','failure','cancel'].includes(scenario);
  const state=started?'succeeded':scenario==='cancel'?'cancelled':scenario==='failure'?'failed':'stale';
  assert.equal(row.state,state,row.reason+' '+db.result(id).errors);
  assert.equal(row.seq,seq);
  assert.deepEqual(db.verification(id,true).guard,original);
  assert.equal(prepares,Number(prepared));
  assert.equal(compile,Number(started));
  assert.equal(runs,compile);
  if(!started)assert.equal(row.started,null);
  if(started)assert.equal(summary.after.adoptedEditors,'left');
  if(scenario==='cancel')assert.equal(summary.preparation.phase,'cancelled');
  if(scenario==='failure'){
    assert.match(db.result(id).errors,/independent build stopped/);
    assert.match(row.reason,/Initial prerequisite check showed left\/Renderer .*No preparation ticket recorded/);
  }
  if(['conflict','changed meta'].includes(scenario))assert.ok(summary.protectedChanges.length);
  if(scenario==='second change')assert.match(row.reason,/once/);
  if(scenario==='late receipt')assert.equal(summary.prerequisites.issues[0].reason,'receipt-invalid');
});

test('a preparation failure after compile retains the cause, scoped input changes and live contacts only for the owner',async t=>{
  const name='Assets/Private/Shader.shader';
  const issue={side:'left',product:'Renderer',reason:'inputs-changed'};
  const extra={baseline:'verified',inputs:[{path:name,change:'changed',private:'secret'},
    {path:'../Local',change:'removed'},{path:'D:/Local',change:'changed'}]};
  const hook={
    check:()=>({ready:false,issues:[{...issue,...extra}]}),
    async prepare({report,env}){
      assert.deepEqual(JSON.parse(env.UNITY_QUEUE_PREPARATION_INPUTS),[issue]);
      report('building','Renderer');
      const sub=db.create({kind:'compile',mask:1,token,version:null,preparingFor:id});
      db.register(sub,token);
      assert.ok(db.claim(sub,token)&&db.start(sub,token,null));
      db.complete(sub,'succeeded',{code:0});
      throw Object.assign(Error('command failed'),{stderr:'compiling\n'.repeat(800)+
        '{"jobAccessToken":"private-value"}\nexport could not start'});
    }
  };
  const {api,db,runtime,parent,first,versions,spec,entries,manifest}=guardedFollow(t,false,{prepareTest:hook});
  const id=follow(db,{...spec,trackPreparation:true,guard:manifest(entries)});
  db.complete(parent,'succeeded',{code:0,compiled:versions});
  db.complete(first,'cancelled',{},['queued']);
  versions.left=stamp('a','c');
  await api.work(db,id,token,spec,runtime);
  const row=db.read(id),view=()=>api.info(db,row),errors=db.result(id).errors;
  assert.equal(row.state,'failed',row.reason);
  assert.equal(row.started,null);
  assert.match(row.reason,/left\/Renderer.*compile.*succeeded.*publication/);
  assert.ok(errors.length<=4096);
  assert.match(errors,/export could not start$/);
  assert.doesNotMatch(errors,/private-value/);
  assert.deepEqual(view().preparation.issues,[issue]);
  assert.equal(view().prerequisites.stage,'preparation');
  const changes=()=>view().prerequisites.issues[0];
  assert.equal(changes().omitted,2);
  assert.deepEqual(changes().inputs,[{path:name,change:'changed',claims:[]}]);
  db.sql("INSERT INTO file_claims(side,name,path,owner,tag,expires) VALUES('left',?,?,'author','render',?)")
    .run(name.toLowerCase(),name,Date.now()+60000);
  assert.equal(changes().inputs[0].claims[0].owner,'author');
  for(const other of [api.info(db,row,false),api.info(db,{...row,owner:'someone'})]){
    assert.equal(other.prerequisites,undefined);
    assert.doesNotMatch(JSON.stringify(other),/Shader\.shader|export could not start|secret/);
  }
});

test('an ordinary test parks without a seal for a long offline build and resumes in original FIFO order',async t=>{
  const start=Promise.withResolvers(),finish=Promise.withResolvers();
  let dirty=true,now=Date.now(),prepares=0,executed=0,other,later;
  t.mock.method(Date,'now',()=>now);
  const {db,api,runtime}=fixture(t,true,{prepareTest:{
    check:()=>!dirty,
    async prepare({env}){
      assert.equal(env.UNITY_QUEUE_PREPARATION_INPUTS,undefined);
      prepares++;
      start.resolve();
      await finish.promise;
      dirty=false;
    }
  }});
  const spec={kind:'script',mask:3,test:true};
  const id=db.create({...spec,trackPreparation:true,token,version:null});
  const original=db.read(id);
  runtime.execute=async()=>{executed++;return {code:0};};
  runtime.pause=async()=>{
    assert.equal(db.read(id).state,'queued');
    assert.equal(db.blocker(db.read(id)).id,other);
    db.complete(other,'succeeded',{code:0});
    assert.equal(db.claim(later,token),false);
    assert.equal(db.blocker(db.read(later)).id,id);
  };
  const waiting=api.work(db,id,token,spec,runtime);
  await Promise.race([start.promise,waiting.then(()=>assert.fail(db.read(id).reason))]);
  assert.equal(db.window(id),undefined);
  assert.equal(db.read(id).requested,'preparing');
  assert.equal(db.read(id).started,null);
  assert.equal(api.info(db,db.read(id)).preparation.phase,'preparing');
  now+=2400000;
  other=db.create({kind:'compile',mask:3,who:'other',version:null,token});
  db.register(other,token);
  assert.ok(db.claim(other,token)&&db.start(other,token,null));
  later=db.create({kind:'compile',mask:1,who:'later',version:null,token});
  db.register(later,token);
  assert.equal(db.blocker(db.read(id)),null);
  assert.equal(executed,0);
  finish.resolve();
  await waiting;
  const result=db.read(id);
  assert.equal(result.seq,original.seq);
  assert.equal(result.state,'succeeded',result.reason);
  assert.equal(api.info(db,result).preparation.elapsedMs,2400000);
  assert.equal(prepares,1);
  assert.equal(executed,1);
  assert.equal(db.claim(later,token),true);
});

for(const kind of ['edit','migration'])for(const combined of [true,false])
test('known product rebuild rejects only the exact request before it can consume a queue turn, '+kind+', combined = '+combined,async t=>{
  let probes=0;
  const f=fixture(t,true,{prepareTest:{preview:true,check(){
    probes++;
    assert.equal(f.db.db.isTransaction,false);
    return {ready:false,issues:[{side:'left',product:'Library',reason:'inputs-changed',secret:'no-copy'}]};
  },prepare:assert.fail}});
  const {db,api,create,root}=f;
  const file=path.join(root,'Tools','test.mjs');
  for(const [name,value] of [['realpathSync',file],['statSync',{size:3}],['readFileSync',Buffer.from('abc')]]){
    const real=fs[name];
    t.mock.method(fs,name,(p,...args)=>p===file?value:real(p,...args));
  }
  const id=create(kind);
  db.register(id,token);db.claim(id,token);db.start(id,token,null);
  if(!combined){
    if(kind==='edit')db.finishEdit(id,true);else db.requestMigration(id,'final');
  }
  const before=db.read(id);
  const cmd=combined?['finish',id,'compile','--submit-verify']:['submit','verify'];
  await assert.rejects(api.main([...cmd,'both','script',file],db),error=>{
    assert.match(error.message,/No test queued.*left\/Library \(inputs-changed\).*submit script.*submit verify both script.*--follow-latest.*--queue-exact/);
    assert.equal(error.message.includes('still held'),combined);
    assert.ok(error.message.includes(id));
    assert.doesNotMatch(error.message,/no-copy/);
    return true;
  });
  assert.equal(probes,1);
  assert.equal(db.list().length,1);
  assert.deepEqual(before,db.read(id));
  assert.equal(api.dispatchSpec('verify',['both','--queue-exact','script',file]).queueExact,true);
  assert.throws(()=>api.dispatchSpec('verify',['both','--queue-exact','--follow-latest',id,'script',file]));
});

for(const mode of ['unavailable','changed finish','explicit','no parent'])
test('an exact preview cannot bind to a later finish or silently lose its version: '+mode,async t=>{
  const child=process.getBuiltinModule('node:child_process'),{syncBuiltinESMExports}=process.getBuiltinModule('node:module');
  const f=fixture(t,true,{entry:'fixture.mjs',actions:{trial:{file:'trial.mjs',test:true,verify:true,scope:'left'}},
    prepareTest:{preview:true,check(){
      if(mode==='changed finish'){
        db.complete(id,'succeeded',{code:0,compiled:{left:stamp(),right:stamp()}});
        return true;
      }
      if(mode==='unavailable')throw Error('private');
      return {ready:false,issues:[{side:'left',product:'Library',reason:'inputs-changed'}]};
    },prepare:assert.fail}});
  const {db,api,create,root}=f;
  const file=path.join(root,'Tools','trial.mjs');
  for(const [name,value] of [['realpathSync',file],['statSync',{size:3}],['readFileSync',Buffer.from('abc')]]){
    const real=fs[name];
    t.mock.method(fs,name,(p,...args)=>p===file?value:real(p,...args));
  }
  const id=mode==='no parent'?null:create('edit');
  if(id){db.register(id,token);db.claim(id,token);db.start(id,token,null);db.finishEdit(id,true);}
  const log=[],errors=[];
  t.mock.method(console,'log',value=>log.push(JSON.parse(value)));
  t.mock.method(console,'error',(...args)=>errors.push(args.join(' ')));
  const spawner=t.mock.method(child,'spawn',()=>{
    const proc=new EventEmitter();
    proc.unref=()=>{};
    queueMicrotask(()=>proc.emit('spawn'));
    return proc;
  });
  syncBuiltinESMExports();
  try{
    const command=['submit','verify','left',...(['explicit','no parent'].includes(mode)?['--queue-exact']:[]),'trial'];
    if(mode==='no parent'||mode==='changed finish'){
      await assert.rejects(api.main(command,db),/No test queued/);
      assert.equal(spawner.mock.callCount(),0);
      assert.equal(db.list().length,id?1:0);
    }else{
      assert.equal(await api.main(command,db),0);
      assert.equal(spawner.mock.callCount(),1);
      assert.equal(log.at(-1).after.mode,'exact');
      assert.equal(log.at(-1).after.id,id);
      assert.match(errors.join(' '),/Exact successor. No automatic rebuild/);
      assert.doesNotMatch(errors.join(' '),/keeps its place|private/);
    }
  }finally{spawner.mock.restore();syncBuiltinESMExports();}
});

test('an open ticket reports bounded startup evidence to waiters without authorizing readiness',async t=>{
  const {api,db,runtime,create}=fixture(t,true);
  runtime.revision=()=>null;
  runtime.inspectEditors=async()=>[{...ready,side:'right'}];
  const opening=db.create({kind:'open',mask:2,token,version:null});
  const next=create('compile','other');
  const peer=db.create({kind:'compile',mask:1,token,version:null,who:'else'});
  const out=[];
  t.mock.method(console,'log',s=>out.push(JSON.parse(s)));
  runtime.execute=async(_spec,id,_token,_child,budget)=>{
    const write=budget.onScriptError;
    write('Opening left ready elapsed=2s probes=1 last=none\n');
    write('arbitrary path '+'X'.repeat(2048)+'Opening right ready elapsed=1s probes=1 last=none\n');
    assert.equal(api.info(db,db.read(next)).openProgress,undefined);
    write('Opening right project-lo');
    write('aded elapsed=135s probes=5 last=timeout\r\n');
    write('Opening right ready elapsed=2s probes=1 last=none secret\n');
    const expected={seq:1,side:'right',stage:'project-loaded',elapsedSeconds:135,probes:5,lastIssue:'timeout'};
    for(const ticket of [opening,next])assert.deepEqual(api.info(db,db.read(ticket)).openProgress,expected);
    assert.equal(api.info(db,db.read(peer)).openProgress,undefined);
    assert.equal(await api.main(['list'],db),0);
    const [running,waiting,free]=out.pop();
    assert.deepEqual(running.openProgress,expected);
    assert.deepEqual(waiting.openProgress,expected);
    assert.match(waiting.reason,/Waiting for #1.*project-loaded/);
    assert.equal(free.openProgress,undefined);
    write('Opening right ready elapsed=415s probes=15 last=none\n');
    assert.equal(db.read(id).state,'running');
    assert.equal(db.blocker(db.read(next)).id,id);
    return {code:0,output:'ready'};
  };
  await api.work(db,opening,token,{kind:'open',mask:2},runtime);
  assert.equal(db.read(opening).state,'succeeded',db.read(opening).reason);
  assert.equal(api.info(db,db.read(next)).openProgress,undefined);
  assert.equal(db.blocker(db.read(next)),undefined);
});

for(const mode of ['same product','different seal','empty input','non-source change','different entry',
  'after compile','during compile','wrong product','unregistered','rejected compile','cancelled','asynchronous']){
  test('sealed export retains its rank only across source drift before dispatch: '+mode,async t=>{
    let matches=0,compiles=0,exports=0;
    const product={name:'Renderer',matches:args=>{
      assert.deepEqual(args,['--export','original']);
      assert.equal(db.db.isTransaction,false);
      matches++;
      if(mode==='cancelled')db.cancel(id);
      return mode==='asynchronous'?Promise.resolve(true):mode!=='different seal'&&!(mode==='after compile'&&compiles);
    }};
    const actions={emit:{scope:'left',file:'Emit.mjs',verify:true,exportProduct:product}};
    const {api,db,runtime}=fixture(t,true,{actions});
    t.mock.method(fs,'realpathSync',file=>file);
    const args=['left','emit','--export','original'];
    const spec=api.dispatchSpec('verify',args);
    assert.equal(spec.exportProduct,product.name);
    for(const bad of ['right','both'])assert.throws(()=>api.dispatchSpec('verify',[bad,...args.slice(1)]),/one fixed/);
    if(mode==='wrong product')spec.exportProduct='Other';
    if(mode==='unregistered')delete spec.exportProduct;
    const submitted=mode==='empty input'?null:stamp(),admitted=stamp('a','d');
    const id=db.create({...spec,token,version:submitted}),seq=db.read(id).seq;
    const next=db.create({kind:'compile',mask:1,version:null,who:'other',token});
    db.register(next,token);
    runtime.revision=()=>mode==='non-source change'||mode==='different entry'?stamp('c','d'):
      mode==='during compile'&&compiles?stamp('a','e'):admitted;
    runtime.compile=async(mask,record)=>{
      assert.equal(mask,1);
      assert.equal(db.read(id).version,admitted);
      assert.equal(db.claim(next,token),false);
      compiles++;
      record(null,{side:'left',phase:mode==='rejected compile'?'failed':'succeeded',timing:{verifiedAt:50,exitToResultMs:1}});
      return {code:mode==='rejected compile'?1:0,output:'compiled'};
    };
    runtime.execute=async()=>{
      assert.equal(matches,2);
      assert.equal(compiles,1);
      exports++;
      return {code:0,output:'exported'};
    };
    await api.work(db,id,token,spec,runtime);
    const row=db.read(id),receipt=api.info(db,row);
    const started=['same product','during compile','after compile','rejected compile'].includes(mode);
    assert.equal(row.seq,seq);
    assert.equal(row.state,mode==='same product'?'succeeded':mode==='cancelled'?'cancelled':
      mode==='rejected compile'?'failed':'stale',row.reason);
    assert.equal(compiles,Number(started));
    assert.equal(exports,Number(mode==='same product'));
    assert.equal(db.read(next).state,'queued');
    if(started)assert.deepEqual({...receipt.exportRecheck},{product:'Renderer',submitted,admitted});
    else assert.equal(receipt.exportRecheck,undefined);
    assert.equal(api.info(db,{...row,owner:'other'}).exportRecheck,undefined);
    assert.ok(db.claim(next,token));
  });
}

for(const mode of ['sources','other inputs','unverified action','compiler failed','during compile','success','spoof'])
test('a standalone compile and Edit action proves only pre-dispatch source drift: '+mode,async t=>{
  const {api,db,runtime}=fixture(t);
  const file='emit.mjs',spec={kind:'export',file,mask:1,test:false,...(mode==='unverified action'?{}:{build:1})};
  const id=db.create({...spec,version:stamp(),token});
  const proof={stage:'source-changed-before-dispatch',ticket:id,seq:db.read(id).seq,dispatched:false};
  let compiled=0,invoked=0;
  runtime.revision=()=>mode==='other inputs'?stamp('z'):
    mode==='sources'||mode==='unverified action'||compiled&&mode==='during compile'?stamp('a','d'):stamp();
  runtime.compile=async mask=>{
    compiled++;
    assert.equal(mask,1);
    assert.equal(db.read(id).state,'running');
    return {code:mode==='compiler failed'?1:0,output:'compiled'};
  };
  runtime.execute=async()=>{
    invoked++;
    assert.equal(compiled,1);
    return mode==='spoof'?{code:1,output:JSON.stringify(proof)}:{code:0,output:'ok'};
  };
  await api.work(db,id,token,spec,runtime);
  const row=db.read(id);
  const before=['sources','other inputs','unverified action'].includes(mode);
  assert.equal(row.state,before||mode==='during compile'?'stale':mode==='success'?'succeeded':'failed',row.reason);
  assert.equal(row.started===null,before);
  assert.equal(compiled,before?0:1);
  assert.equal(invoked,Number(['success','spoof'].includes(mode)));
  if(mode==='sources'){
    assert.equal(row.code,1);
    assert.deepEqual(JSON.parse(db.result(id).output),proof);
    assert.equal(api.info(db,row).startedAt,null);
  }else if(mode!=='spoof')assert.doesNotMatch(db.result(id).output??'',/source-changed-before-dispatch/);
});

for(const mode of ['ordinary','eligible','coalesced','conflict','meta','peer','product','repeat','unrelated failure','wrong code','dispatched','cancel'])
test('an unstarted preparation source conflict reacquires the original ticket before retry: '+mode,async t=>{
  let dirty=true,prepares=0,executions=0,firstChild;
  const issues=[{side:'left',product:'Library',reason:'inputs-changed'}];
  const hook={
    check:()=>dirty?{ready:false,issues}:true,
    async prepare({env,report}){
      assert.equal(env.UNITY_QUEUE_PREPARATION_ID,id);
      assert.equal(db.window(id),undefined);
      assert.equal(db.read(id).requested,'preparing');
      prepares++;
      if(prepares===2&&mode!=='repeat'){
        assert.equal(api.info(db,db.read(id)).preparation.recheck.ticket,firstChild);
        assert.deepEqual(JSON.parse(env.UNITY_QUEUE_PREPARATION_INPUTS),issues);
        dirty=false;
        return;
      }
      assert.ok(prepares<=2);
      assert.equal(report('building','Library'),true);
      const child=db.create({kind:'automation',mask:1,token,version:stamp(),preparingFor:id});
      firstChild??=child;
      if(mode==='dispatched'){
        db.register(child,token);db.claim(child,token);db.start(child,token,stamp());
        db.complete(child,'stale',{code:75});
      }else{
        await api.work(db,child,token,{kind:'automation',mask:1,file:'export.mjs'},
          {...runtime,revision:()=>mode==='wrong code'?stamp('c','b'):stamp('a','d'),execute:assert.fail});
        assert.equal(db.read(child).started,null);
        assert.equal(db.read(child).state,'stale');
        assert.equal(db.read(child).code,mode==='wrong code'?1:75);
        if(mode!=='wrong code')assert.deepEqual(JSON.parse(db.result(child).output),
          {stage:'source-changed-before-dispatch',parent:id,dispatched:false});
      }
      if(mode==='conflict')files.set(target,'unauthorized change');
      if(mode==='meta')files.set(target+'.meta','new guid');
      if(mode==='peer')versions.right=stamp('b','a');
      if(mode==='coalesced')dirty=false;
      if(mode==='product')issues[0].product='Unrelated';
      if(mode==='cancel')db.cancel(id);
      throw Object.assign(Error('failed child'),{code:mode==='unrelated failure'?1:75});
    }
  };
  const {api,db,runtime,parent,first,spec,manifest,entries,files,target,versions}=guardedFollow(t,false,{prepareTest:hook});
  const ordinary=mode==='ordinary';
  const op=ordinary?followSpec:spec;
  if(ordinary)db.complete(parent,'succeeded',{code:0,compiled:versions});
  const id=ordinary?db.create({...op,token,trackPreparation:true,version:null}):
    follow(db,{...spec,trackPreparation:true,guard:manifest(entries)});
  const seq=db.read(id).seq,guard=db.verification(id,true)?.guard;
  if(!ordinary)db.complete(parent,'succeeded',{code:0,compiled:versions});
  db.complete(first,'cancelled',{},['queued']);
  versions.left=stamp('a','c');
  runtime.execute=async()=>{executions++;return {code:0};};
  await api.work(db,id,token,op,runtime);
  const row=db.read(id),info=api.info(db,row);
  const success=['ordinary','eligible','coalesced'].includes(mode);
  const failed=['wrong code','unrelated failure','dispatched'].includes(mode);
  assert.equal(row.state,success?'succeeded':failed?'failed':mode==='cancel'?'cancelled':'stale',
    row.reason+' '+db.result(id).errors);
  assert.equal(row.seq,seq);
  assert.deepEqual(db.verification(id,true)?.guard,guard);
  assert.equal(executions,Number(success));
  assert.equal(prepares,['ordinary','eligible','repeat'].includes(mode)?2:1);
  if(!failed&&mode!=='cancel')assert.equal(info.preparation.recheck.ticket,firstChild);
  if(mode==='repeat')assert.equal(info.prerequisites.stage,'preparation');
  if(mode==='coalesced')assert.equal(info.preparation.phase,'reused');
  if(mode==='conflict'||mode==='meta')assert.ok(info.protectedChanges.length);
});

function preparingProduct(db,options={}){
  const id=db.create({kind:'script',mask:1,token,test:true,trackPreparation:true,version:null,...options});
  if(options.who)return id;
  db.register(id,token);assert.ok(db.claim(id,token));db.seal(id,token);
  assert.ok(db.beginPreparation(id,token,options.mask??1,[{side:options.mask===2?'right':'left',product:'Renderer',reason:'inputs-changed'}]));
  return id;
}

test('a test awaiting a corrected product reserves nothing and can still be withdrawn before any child',t=>{
  const {db,api,create}=fixture(t,true);
  const id=preparingProduct(db),other=create('compile','another');
  assert.ok(preparationProgress(db,id,'input-error','Renderer'));
  const summary=api.info(db,db.read(id));
  assert.equal(summary.preparation.phase,'input-error');
  assert.match(preparationLabel(summary.preparation),/corrected inputs/);
  assert.deepEqual(summary.withdrawTest,['withdraw-test',id]);
  assert.ok(db.register(other,token)&&db.claim(other,token));
  db.withdrawTest(id);
  assert.equal(preparationProgress(db,id,'building','Renderer'),false);
  assert.throws(()=>db.create({kind:'compile',mask:1,token,version:null,preparingFor:id}),/No active/);
  assert.equal(db.read(other).state,'checking');
});

test('a failed preparation before any lock or child shows a local tool error only to the original owner',t=>{
  const {api,db}=fixture(t,true);
  const id=preparingProduct(db),error='DatabaseSync is not defined';
  db.complete(id,'failed',{reason:'No preparation ticket recorded.',errors:error+'\r\nnode warning'},['waiting']);
  const row=db.read(id);
  const own=api.info(db,row);
  assert.equal(own.preparation.startupError,error);
  assert.match(own.reason,/before the first recorded step.*DatabaseSync is not defined/);
  assert.equal(own.preparation.ticket,undefined);
  for(const summary of [api.info(db,row,false),api.info(db,{...row,owner:'other'})])
    assert.doesNotMatch(JSON.stringify(summary),/DatabaseSync|node warning/);
  const another=preparingProduct(db);
  db.complete(another,'failed',{reason:'Setup failed.',errors:'sensitive output\n'+error},['waiting']);
  assert.equal(api.info(db,db.read(another)).preparation.startupError,undefined);
});

test('a failed publication ticket request after export is identified without disclosing command paths',t=>{
  const {api,db}=fixture(t,true),id=preparingProduct(db);
  const errors='Finish your existing edit batch before starting another job.\r\nCommand failed: private/node private/queue begin left --exclusive --wait';
  db.complete(id,'failed',{reason:'Last step succeeded.',errors},['waiting']);
  const row=db.read(id),own=api.info(db,row);
  assert.match(own.preparation.publicationError,/Publication.*overlapping edit/);
  assert.match(own.reason,/Publication.*overlapping edit/);
  assert.doesNotMatch(own.reason,/private/);
  assert.equal(api.info(db,{...row,owner:'other'}).preparation.publicationError,undefined);
});

test('preparation diagnostics highlight the offline failure only for the ticket owner',t=>{
  const site={side:'left',product:'Renderer',stage:'offline-compile',path:'Assets/Fx/Source.hlsl',line:72,
    column:10,endColumn:13,code:'X3000',message:'unexpected identifier',workspace:'Logs/Run/abc',log:'parts/0.stderr'};
  let calls=0,answer={...site,secret:'do not copy'};
  const {api,db}=fixture(t,true,{prepareTest:{check(){return true;},prepare(){},diagnose({errors}){
    assert.equal(errors,'private log');
    calls++;
    if(answer instanceof Error)throw answer;
    return answer;
  }}});
  const id=preparingProduct(db);
  preparationProgress(db,id,'building','Renderer');
  const action=db.create({kind:'export',mask:1,version:null,token,preparingFor:id});
  assert.ok(db.register(action,token)&&db.claim(action,token)&&db.start(action,token,null));
  db.complete(action,'succeeded',{code:0});
  db.complete(id,'failed',{reason:'Check previous success.',errors:'private log',
    prerequisites:{stage:'preparation',issues:[{side:'left',product:'Renderer',reason:'inputs-changed'}]}},['waiting']);
  const row=db.read(id),own=()=>api.info(db,row);
  for(const summary of [api.info(db,row,false),api.info(db,{...row,owner:'foreign'})])
    assert.doesNotMatch(JSON.stringify(summary),/Source\.hlsl|private log|unexpected identifier|parts\/0/);
  assert.equal(calls,0);
  const summary=own();
  assert.equal(calls,1);
  assert.deepEqual(summary.preparation.failure,site);
  assert.equal(summary.preparation.ticket.state,'succeeded');
  assert.match(summary.reason,/offline-compile.*X3000.*Source\.hlsl.*72.*Check previous/);
  for(const bad of [{path:'../Private'}, {log:'C:/unrelated'}, {side:'right'}, {product:'Other'},
      {message:'invalid\nline'},{line:0},{workspace:'./unsafe'}, {column:12,endColumn:11}, {stage:'bad text'}]){
    answer={...site,...bad};
    assert.equal(own().preparation.failure,undefined);
  }
  const reflection={side:'left',product:'Renderer',stage:'offline-reflection',code:'E_INVALIDARG',
    message:'Symbol exceeds capacity',program:'Plants/Pass/A;B',target:'ps_5_0',field:'_Directions',
    capacity:11520,limit:4096,workspace:'Logs/build',log:'parts/0.stderr'};
  answer={...reflection,secret:'private'};
  assert.deepEqual(own().preparation.failure,reflection);
  assert.match(own().reason,/offline-reflection.*Plants.*_Directions 11520 > 4096/);
  assert.doesNotMatch(JSON.stringify(api.info(db,{...row,owner:'other'})),/_Directions|11520|parts\/0/);
  for(const invalid of [{program:'../private'},{field:'a/b'},{line:1},{limit:0},{target:'bad name'},
      {capacity:4096},{capacity:1.5},{program:'x'.repeat(385)}]){
    answer={...reflection,...invalid};
    assert.equal(own().preparation.failure,undefined);
  }
  answer=Error('diagnostic unavailable');
  assert.equal(own().reason,row.reason);
  assert.equal(db.result(id).errors,'private log');
});

test('offline expansion refuses repeated requests without a writer and rechecks positive headroom under lock',async t=>{
  const {db,api}=fixture(t,true);
  const id=preparingProduct(db);
  preparationProgress(db,id,'building','Renderer','5','242');
  const snapshot=db.preparation(id);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const start=Date.now();
  let free=1392;
  t.mock.method(process.getBuiltinModule('node:os'),'freemem',()=>free*MiB);
  t.mock.method(process,'availableMemory',()=>16*1024*MiB);
  const out=[];
  t.mock.method(console,'log',s=>out.push(JSON.parse(s)));
  const prior=process.env;
  t.mock.property(process,'env',{...prior,UNITY_QUEUE_PREPARING_TEST:'1',UNITY_QUEUE_PREPARATION_ID:id,UNITY_QUEUE_TICKET:''});
  const request=async()=>{
    assert.equal(await api.main(['admit-offline','1','3','795'],db),0);
    return out.pop();
  };
  const sample=()=>api.info(db,db.read(id)).preparation.lastOffline;
  assert.equal((await request()).shortfallMiB,4523);
  db.db.exec('PRAGMA query_only=ON');
  for(let n=1;n<=4;n++){
    free-=50;
    t.mock.timers.tick(2000);
    assert.equal((await request()).freeMiB,free);
    assert.equal(sample().at,start);
    assert.equal(db.pendingBytes(),0);
  }
  db.db.exec('PRAGMA query_only=OFF');
  t.mock.timers.tick(2000);
  await request();
  assert.equal(sample().window.memoryMs,10000);
  // A competing launch takes the entire spare margin after preview.
  free=5915;
  const decline=db.offlineDecline.bind(db);
  const race=t.mock.method(db,'offlineDecline',(...args)=>{
    const result=decline(...args);
    assert.equal(result,undefined);
    assert.equal(db.admitOffline(0,1,795,free*MiB).grant,1);
    return result;
  });
  assert.equal((await request()).grant,0);
  assert.equal(db.pendingBytes(),795*MiB);
  race.mock.restore();
  t.mock.timers.tick(6000);
  assert.equal((await request()).grant,1);
  assert.equal(sample().window,undefined);
  assert.equal(db.pendingBytes(),795*MiB);
  assert.deepEqual(db.preparation(id),snapshot);
});

test('a shared stage plan reports actual misses separately without changing progress or granting permissions',t=>{
  const {api,db}=fixture(t,true),id=preparingProduct(db),other=preparingProduct(db);
  const report=(...args)=>preparationProgress(db,id,'building','Renderer',...args);
  const view=key=>api.info(db,db.read(key)).preparation;
  preparationProgress(db,other,'waiting','Renderer');
  report('50','90');
  const updated=view(id).progress.updated;
  assert.throws(()=>report('50','90','378','45','268','64'),/Invalid/);
  assert.throws(()=>report('50','90','378','91','223','64'),/Invalid/);
  assert.throws(()=>report('50','90','378','45','44','289'),/Invalid/);
  assert.throws(()=>report('50','90','path','45','269','64'),/Invalid/);
  assert.equal(view(other).relatedBuild.plan,undefined);
  report('50','90','378','45','269','64');
  const plan={original:378,compile:45,cacheHits:269,shared:64};
  assert.deepEqual(view(id).progress,{observed:50,total:90,updated,plan});
  assert.deepEqual(view(other).relatedBuild.plan,plan);
  assert.match(preparationLabel(view(other)),/50\/90 planned compile 45\/378, cached 269, shared 64/);
  report('90','90');
  preparationProgress(db,id,'publishing','Renderer');
  assert.deepEqual(view(other).relatedBuild.plan,plan);
  report();
  report('1','90');
  assert.equal(view(id).progress.plan,undefined);
  assert.equal(view(other).relatedBuild.plan,undefined);
});

test('input drift reaches the builder and its waiters without resetting progress or changing admission',t=>{
  const {api,db}=fixture(t,true),id=preparingProduct(db),other=preparingProduct(db);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const view=key=>api.info(db,db.read(key)).preparation;
  preparationProgress(db,other,'waiting','Renderer');
  preparationProgress(db,id,'building','Renderer','5','117');
  const updated=view(id).progress.updated;
  t.mock.timers.tick(11000);
  assert.throws(()=>preparationProgress(db,id,'building-changed','Renderer'),/Invalid/);
  assert.ok(preparationProgress(db,id,'building-changed','Renderer','5','117','378','117','197','64'));
  assert.equal(view(id).phase,'building');
  assert.equal(view(id).progress.inputsChanged,true);
  assert.equal(view(other).relatedBuild.inputsChanged,true);
  assert.equal(view(other).relatedBuild.updated,updated);
  assert.equal(view(id).countAgeMs,11000);
  assert.match(preparationLabel(view(other)),/inputs changed.*5\/117/);
  assert.equal(view(other).relatedBuild.plan.cacheHits,197);
  preparationProgress(db,id,'building','Renderer','5','117');
  assert.equal(view(other).relatedBuild.inputsChanged,undefined);
  assert.equal(view(id).progress.updated,updated);
  preparationProgress(db,id,'building-changed','Renderer','6','117');
  preparationProgress(db,id,'building','Renderer');
  assert.equal(view(other).relatedBuild.inputsChanged,undefined);
});

test('a product waiter sees a queued standalone export and its blocker without inheriting their tickets',t=>{
  const actions={produce:{scope:'left',exportProduct:{name:'Renderer'}},other:{scope:'right',exportProduct:{name:'Renderer'}}};
  const {api,db}=fixture(t,true,{actions});
  const first=preparingProduct(db),wait=preparingProduct(db);
  preparationProgress(db,first,'waiting','Renderer');
  preparationProgress(db,wait,'waiting','Renderer');
  const add=(kind,mask,preparingFor)=>{
    const id=db.create({kind,mask,token,version:null,preparingFor});
    db.register(id,token);
    return id;
  };
  const view=()=>api.info(db,db.read(wait)).preparation;
  const busy=add('compile',1);
  assert.ok(db.claim(busy,token)&&db.start(busy,token,null));
  const unrelated=add('other',2);
  assert.equal(view().possibleExport,undefined);
  const exportId=add('produce',1),seq=db.read(exportId).seq;
  assert.deepEqual(view().possibleExport,{seq,kind:'produce',state:'queued',orderSeq:seq,blockedBySeq:db.read(busy).seq});
  assert.equal(view().ticket,undefined);
  assert.equal(db.preparationOrder(exportId),undefined);
  assert.match(preparationLabel(view()),/independent export.*#5 produce queued behind #3/);
  assert.ok(!JSON.stringify(view()).includes(exportId));
  const extra=add('produce',1);
  assert.equal(view().builder,'ambiguous');
  assert.equal(view().possibleExport,undefined);
  for(const id of [extra,unrelated,exportId])db.cancel(id);
  preparationProgress(db,first,'building','Renderer');
  const linked=add('compile',1,first);
  const actual=db.read(linked);
  assert.deepEqual(view().relatedStep,{seq:actual.seq,kind:'compile',state:'queued',orderSeq:1,blockedBySeq:3});
  assert.match(preparationLabel(view()),/same product #1 building.*compile queued order #1 behind #3/);
  db.complete(busy,'succeeded',{code:0});
  assert.ok(db.claim(linked,token)&&db.start(linked,token,null));
  assert.equal(view().relatedStep.state,'running');
  db.complete(linked,'succeeded',{code:0});
  assert.equal(view().relatedStep,undefined);
});

for(const mode of ['valid','malformed','wrong side','bad code','untrusted path','oversized']){
  test('final product check preserves original preparation and limits failure diagnostics: '+mode,async t=>{
    const file=mode==='untrusted path'?'../hidden':'Tools/Native/Render.cpp';
    const issue={side:mode==='wrong side'?'right':'left',product:mode==='bad code'?'../bad':'Native',
      reason:'inputs-changed',baseline:'verified',inputs:[{change:'changed',path:file}]};
    const stdout=mode==='malformed'?'{':mode==='oversized'?'x'.repeat(131073):
      JSON.stringify({queuePrerequisites:{ready:false,issues:[issue]}});
    const {api,db,runtime}=fixture(t,true,{prepareTest:{
      check:()=>({ready:false,issues:[{side:'left',product:'Renderer',reason:'inputs-changed'}]}),
      prepare:()=>{throw Object.assign(Error('Preparation failed'),{stdout});}
    }});
    const spec={kind:'script',mask:1,build:1,test:true};
    const id=db.create({...spec,token,trackPreparation:true,version:null});
    runtime.execute=runtime.compile=assert.fail;
    await api.work(db,id,token,spec,runtime);
    const row=db.read(id),view=api.info(db,row);
    assert.equal(row.state,'failed',row.reason);
    assert.equal(row.started,null);
    assert.equal(view.preparation.issues[0].product,'Renderer');
    const reported=mode==='valid'||mode==='untrusted path';
    assert.equal(view.prerequisites.issues[0].product,reported?'Native':'Renderer');
    if(reported)assert.match(row.reason,/Final prerequisite check showed left\/Native .*Initial prerequisite check showed left\/Renderer/);
    if(mode==='valid')assert.equal(view.prerequisites.issues[0].inputs[0].path,file);
    if(mode==='untrusted path')assert.deepEqual(view.prerequisites.issues[0].inputs,[]);
    assert.equal(api.info(db,{...row,owner:'foreign'}).prerequisites,undefined);
    assert.ok(!row.reason.includes(file));
  });
}

test('one builder and eight waiters show identical count basis, age and source update for each list snapshot',async t=>{
  const {db,api}=fixture(t,true),id=preparingProduct(db),others=[];
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const report=(n,total=126,phase='building')=>preparationProgress(db,id,phase,'Renderer',String(n),String(total),
    '378','126','188','64');
  report(1);
  for(let i=0;i<8;i++){
    const waiting=preparingProduct(db);
    others.push(waiting);
    preparationProgress(db,waiting,'waiting','Renderer');
  }
  const snapshots=[];
  t.mock.method(console,'log',s=>snapshots.push(JSON.parse(s)));
  async function verify(observed,countBasis,age,inputsChanged){
    await api.main(['list'],db);
    const rows=snapshots.at(-1);
    assert.equal(rows.length,9);
    const info=api.info(db,db.read(others[0])).preparation;
    const builder=info.relatedBuild;
    for(const {seq,preparation:p} of rows){
      assert.equal(p.builderSeq,seq===1?undefined:1);
      assert.equal(p.observed,observed);
      assert.equal(p.observed,builder.observed);
      assert.equal(p.total,builder.total);
      assert.equal(p.updated,builder.updated);
      assert.equal(p.countAgeMs,age);
      assert.equal(p.countBasis,countBasis);
      assert.equal(info.countBasis,countBasis);
      assert.equal(p.inputsChanged,inputsChanged);
      assert.deepEqual(p.plan,{original:378,compile:126,cacheHits:188,shared:64});
    }
  }
  await verify(1,'compilation',0);
  t.mock.timers.tick(12000);
  report(1);
  await verify(1,'compilation',12000);
  report(3,126,'building-changed');
  await verify(3,'compilation',0,true);
  assert.equal(snapshots[0][1].preparation.observed,1);
  assert.notEqual(snapshots[0][1].preparation.updated,snapshots[2][1].preparation.updated);
  t.mock.timers.tick(700);
  report(3,138);
  await verify(3,'scheduled',0);
});

test('a passive product waiter sees both bottlenecks, stale samples, progress age and the real publication phase',async t=>{
  const {db,api}=fixture(t,true),id=preparingProduct(db),other=preparingProduct(db);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const report=(...args)=>preparationProgress(db,id,'building','Renderer',...args);
  const view=()=>api.info(db,db.read(other)).preparation;
  report();
  preparationProgress(db,other,'waiting','Renderer');
  assert.equal(view().relatedBuild.seq,db.read(id).seq);
  assert.doesNotMatch(preparationLabel(view()),/null|undefined/);
  const busy=db.create({kind:'compile',mask:1,token,version:null});
  db.register(busy,token);db.claim(busy,token);assert.ok(db.start(busy,token,null));
  db.child(busy,process.pid,{side:'left',phase:'compiling'});
  const ask=free=>db.admitOffline(1,3,795,free*MiB,id);
  report('5','242');
  ask(990);
  const first=api.info(db,db.read(other)).reason;
  assert.match(first,/same product #1 building 5\/242 1 active, 3 pending, Editor compiling or reloading, below 5915 MiB for next worker/);
  assert.match(preparationTiming(view()),/990 MiB available, 4925 MiB short/);
  t.mock.timers.tick(10000);
  ask(1320);
  report('5','242');
  assert.equal(api.info(db,db.read(other)).reason,first);
  assert.match(preparationTiming(view()),/1320 MiB available, 4595 MiB short/);
  assert.equal(view().countAgeMs,10000);
  assert.equal(view().lastOffline.window.bothMs,10000);
  ask(8000);
  t.mock.timers.tick(10000);
  ask(8000);
  assert.equal(view().lastOffline.window.editorMs,10000);
  assert.equal(view().lastOffline.window.bothMs,10000);
  t.mock.timers.tick(16000);
  assert.doesNotMatch(preparationLabel(view()),/Editor compiling/);
  assert.doesNotMatch(preparationTiming(view()),/budget-sample|expansion-limited/);
  ask(980);
  assert.equal(view().lastOffline.window.since,Date.now());
  const second=preparingProduct(db,{mask:2});
  preparationProgress(db,second,'building','Renderer','2','4');
  assert.equal(view().relatedBuild.seq,db.read(id).seq);
  report('24','242');
  assert.equal(view().countAgeMs,0);
  preparationProgress(db,id,'publishing','Renderer');
  assert.equal(view().relatedBuild.phase,'publishing');
  assert.equal(view().lastOffline,undefined);
  db.cancel(id);
  assert.equal(view().builder,'unreported');
  assert.equal(view().relatedBuild,undefined);
});

test('wait --until-progress follows the one shared builder without waking on budget or duplicate reports',async t=>{
  const {db,api}=fixture(t,true),id=preparingProduct(db),other=preparingProduct(db);
  preparationProgress(db,id,'building','Renderer','5','242');
  preparationProgress(db,other,'waiting','Renderer');
  const out=[],lines=[];
  t.mock.method(console,'log',s=>out.push(JSON.parse(s)));
  t.mock.method(console,'error',(...args)=>{
    if(!args.join(' ').includes('same product'))return;
    lines.push(args.join(' '));
    if(lines.length===1){
      preparationProgress(db,id,'building','Renderer','5','242');
      db.admitOffline(1,3,795,1392*MiB,id);
    }else preparationProgress(db,id,'building','Renderer','13','242');
  });
  assert.equal(await api.main(['wait',other,'4','--until-progress'],db),3);
  assert.equal(lines.length,2);
  assert.match(lines[0],/last-count-change=/);
  assert.equal(out[0].waitReason,'preparation-progress');
  assert.equal(out[0].previousPreparation.observed,5);
  assert.equal(out[0].preparation.relatedBuild.observed,13);
  assert.equal(db.read(other).state,'waiting');
  db.db.exec('PRAGMA query_only=ON');
  await api.main(['list'],db);
  assert.equal(out[1][1].preparation.builderSeq,1);
  assert.equal(out[1][1].preparation.observed,13);
  assert.equal(out[1][1].preparation.total,242);
  assert.match(out[1][1].reason,/same product #1 building 13\/242 1 active, 3 pending, below 5915 MiB for next worker/);
  assert.match(lines[1],/1392 MiB available, 4523 MiB short/);
  assert.equal(lines[1].split('same product').length,2);
  assert.deepEqual(out[1][1].withdrawTest,['withdraw-test',other]);
});

test('withdraw-test cannot race into a builder, a child ticket, someone else\'s test or an Editor action',async t=>{
  const {db,api,create}=fixture(t,true),active=preparingProduct(db),waiting=preparingProduct(db);
  const out=[];
  t.mock.method(console,'log',s=>out.push(JSON.parse(s)));
  preparationProgress(db,active,'building','Renderer','14','242');
  preparationProgress(db,waiting,'waiting','Renderer');
  const owner=db.read(active);
  assert.throws(()=>db.withdrawTest(active),/passive/);
  const next=preparingProduct(db);
  const foreign=preparingProduct(db,{who:'other'});
  assert.throws(()=>db.withdrawTest(foreign),/another conversation/);
  assert.throws(()=>db.withdrawTest(create('compile')),/passive/);
  preparationProgress(db,next,'waiting','Renderer');
  assert.deepEqual(db.withdrawCommand(db.read(next)),['withdraw-test',next]);
  preparationProgress(db,next,'building','Renderer');
  assert.throws(()=>db.withdrawTest(next),/passive/);
  assert.equal(api.info(db,db.read(waiting)).preparation.builder,'ambiguous');
  db.sql('UPDATE test_preparations SET ticket=? WHERE id=?').run(active,next);
  preparationProgress(db,next,'waiting','Renderer');
  assert.throws(()=>db.withdrawTest(next),/passive/);
  assert.equal(await api.main(['withdraw-test',waiting],db),0);
  assert.equal(out[0].state,'cancelled');
  assert.equal(preparationProgress(db,waiting,'building','Renderer'),false);
  assert.deepEqual(db.read(active),owner);
  const queued=db.create({kind:'script',mask:1,token,test:true,trackPreparation:true,version:null});
  assert.equal(await api.main(['withdraw-test',queued],db),0);
  assert.equal(db.read(queued).state,'cancelled');
});

test('a shared build is observable from the waiting preparation and never admits a test by its counters',async t=>{
  const {db,api}=fixture(t,true);
  const begin=()=>{
    const id=db.create({kind:'script',mask:1,token,test:true,trackPreparation:true,version:null});
    db.register(id,token);db.claim(id,token);db.seal(id,token);
    assert.ok(db.beginPreparation(id,token,1,[{side:'left',product:'Renderer',reason:'inputs-changed'}]));
    return id;
  };
  const id=begin(),other=begin();
  const old={...process.env};
  try{
    process.env.UNITY_QUEUE_PREPARING_TEST='1';
    process.env.UNITY_QUEUE_PREPARATION_ID=id;
    assert.equal(await api.main(['_preparation','building','Renderer','112','378'],db),0);
    const observed=db.preparation(id).updated;
    t.mock.method(process.getBuiltinModule('node:os'),'freemem',()=>5206*MiB);
    t.mock.method(process,'availableMemory',()=>6000*MiB);
    const out=[];
    t.mock.method(console,'log',s=>out.push(JSON.parse(s)));
    assert.equal(await api.main(['admit-offline','1','2','800'],db),0);
    assert.equal(out[0].shortfallMiB,714);
    assert.equal(out[0].reason,'memory');
    assert.equal(db.pendingBytes(),0);
    assert.equal(db.preparation(id).updated,observed);
    process.env.UNITY_QUEUE_PREPARATION_ID=other;
    assert.equal(await api.main(['_preparation','waiting','Renderer'],db),0);
    const view=()=>api.info(db,db.read(other)).preparation;
    assert.equal(view().relatedBuild.seq,db.read(id).seq);
    assert.equal(view().relatedBuild.observed,112);
    assert.equal(view().relatedBuild.total,378);
    assert.equal(view().relatedBuild.id,undefined);
    assert.equal(view().lastOffline.shortfallMiB,714);
    assert.deepEqual(view().lastOffline,api.info(db,db.read(id)).preparation.lastOffline);
    assert.match(preparationLabel(view()),/1 active, 2 pending, below 5920 MiB for next worker/);
    assert.match(preparationTiming(view()),/5206 MiB available, 714 MiB short/);
    assert.doesNotMatch(preparationLabel({...view(),lastOffline:{...view().lastOffline,at:Date.now()-20000}}),/MiB/);
    assert.equal(db.lastOffline(id,db.preparation(id).began+1,'Renderer'),undefined);
    assert.equal(db.lastOffline(id,db.preparation(id).began,'OtherProduct'),undefined);
    db.admitOffline(1,1,800,4000*MiB,other);
    assert.equal(db.lastOffline(other,db.preparation(other).began,'Renderer'),undefined);
    assert.equal(db.claim(other,token),false);
    db.cancel(id);
    assert.equal(view().relatedBuild,undefined);
    assert.equal(view().lastOffline,undefined);
    assert.equal(db.read(other).state,'waiting');
    db.reap(()=>false);
    assert.equal(db.read(other).state,'failed');
    assert.equal(await api.main(['_preparation','publishing','Renderer'],db),3);
  }finally{
    for(const k of ['UNITY_QUEUE_PREPARING_TEST','UNITY_QUEUE_PREPARATION_ID']){
      if(old[k]==null)delete process.env[k];else process.env[k]=old[k];
    }
  }
});

test('ticket issued by submit is visible before any check or generation and cannot recursively submit',async t=>{
  const child=process.getBuiltinModule('node:child_process'),{syncBuiltinESMExports}=process.getBuiltinModule('node:module');
  let sent=0,receipt,launch,checks=0,prepared=0,nested=false;
  const {api,db,runtime}=fixture(t,true,{
    entry:'fixture.mjs',
    actions:{trial:{file:'trial.mjs',test:true,verify:true,scope:'left'}},
    prepareTest:{
      check(){checks++;return prepared>0;},
      async prepare(){
        prepared++;
        await assert.rejects(api.main(['submit','verify','left','trial'],db),/cannot run tests/);
        nested=true;
      }
    }
  });
  const file=path.resolve('single-project-fixture','Tools','trial.mjs');
  for(const [name,mock] of [['realpathSync',file],['statSync',{size:3}],['readFileSync',Buffer.from('abc')]]){
    const real=fs[name];
    t.mock.method(fs,name,(p,...args)=>p===file?mock:real(p,...args));
  }
  const stdout=t.mock.method(console,'log',value=>{receipt=JSON.parse(value);});
  const spawner=t.mock.method(child,'spawn',(exe,argv,options)=>{
    sent++;
    assert.equal(argv.at(-2),'_worker');
    assert.equal(options.detached,true);
    launch={id:argv.at(-1),token:options.env.UNITY_QUEUE_PROOF};
    const proc=new EventEmitter();
    proc.unref=()=>{};
    queueMicrotask(()=>proc.emit('spawn'));
    return proc;
  });
  syncBuiltinESMExports();
  try{
    assert.equal(await api.main(['submit','verify','left','trial'],db),0);
    assert.equal(receipt.id,launch.id);
    assert.equal(receipt.state,'queued');
    assert.equal(checks,0);
    assert.equal(db.preparation(receipt.id).began,null);
    const spec=api.dispatchSpec('verify',['left','trial']);
    await api.work(db,receipt.id,launch.token,spec,runtime);
    const row=db.read(receipt.id);
    assert.equal(row.state,'succeeded',row.reason+' '+db.result(row.id).errors);
    assert.ok(nested);
    assert.equal(sent,1);
    assert.equal(prepared,1);
  }finally{
    spawner.mock.restore();
    stdout.mock.restore();
    syncBuiltinESMExports();
  }
});

function preparationOrderFixture(t,older=false){
  const f=fixture(t,true),{db}=f;
  const add=(options,register=true)=>{
    const id=db.create({kind:'compile',mask:1,token,version:null,...options});
    if(register)assert.ok(db.register(id,token));
    return id;
  };
  const first=older&&add({});
  if(first)assert.ok(db.claim(first,token)&&db.park(first,token,'External Play'));
  const id=add({kind:'script',mask:3,test:true,trackPreparation:true});
  assert.ok(db.claim(id,token)&&db.seal(id,token));
  assert.ok(db.beginPreparation(id,token,3,[{side:'left',product:'Renderer',reason:'inputs-changed'}]));
  assert.ok(preparationProgress(db,id,'building','Renderer'));
  const sub=opts=>add({preparingFor:id,...opts});
  return {...f,first,id,add,sub,seq:db.read(id).seq};
}

test('preparation order keeps export and publication ahead of a later queued edit by the same owner',t=>{
  const {db,id,add,sub,seq,root}=preparationOrderFixture(t);
  const peer=add({kind:'migration',mask:3,who:'another'});
  const compile=sub();
  assert.ok(db.claim(compile,token)&&db.start(compile,token,null));
  const later=add({kind:'migration',mask:3,offer:true});
  db.complete(compile,'succeeded',{code:0});
  const exportStep={kind:'automation',file:path.join(root,'Tools','Export.mjs')};
  assert.throws(()=>add(exportStep),/existing edit/);
  assert.throws(()=>sub({mask:2,kind:'edit',offer:true}),/existing edit/);
  const action=sub(exportStep);
  assert.equal(db.preparationOrder(action),seq);
  assert.throws(()=>sub(exportStep),/existing edit/);
  assert.equal(db.preparation(id).ticket,action);
  assert.equal(db.claim(peer,token),false);
  assert.ok(db.claim(action,token)&&db.start(action,token,null));
  db.complete(action,'succeeded',{code:0});
  assert.throws(()=>sub(exportStep),/existing edit/);
  assert.equal(db.preparation(id).ticket,action);
  assert.ok(preparationProgress(db,id,'publishing','Renderer'));
  const publish=sub({kind:'edit',offer:true});
  assert.equal(db.preparationOrder(publish),seq);
  assert.equal(db.claim(later,token),false);
  assert.ok(db.claim(publish,token)&&db.sealAfterInspection(publish,token)&&db.start(publish,token,null));
  db.complete(publish,'succeeded',{code:0},['held']);
  assert.ok(db.endPreparation(id,token));
  assert.ok(db.claim(id,token));
  assert.equal(db.read(later).state,'queued');
});

test('preparation order never displaces a same-owner edit under inspection or already held',t=>{
  const {db,id,add,sub}=preparationOrderFixture(t);
  const later=add({kind:'migration',mask:3});
  assert.ok(db.claim(later,token));
  assert.throws(()=>sub(),/existing edit/);
  assert.ok(db.seal(later,token)&&db.start(later,token,null));
  assert.throws(()=>sub(),/existing edit/);
  assert.equal(db.preparation(id).ticket,null);
  assert.equal(db.read(later).state,'held');
});

for(const stage of ['final','restoring','edit','repair','review'])
test('preparation order queues an earlier product compile behind a later same-owner finish: '+stage,t=>{
  const {api,db,id,add,sub,seq,root}=preparationOrderFixture(t);
  const edit=stage==='edit',later=add({kind:edit?'edit':'migration',mask:3});
  assert.ok(db.claim(later,token)&&db.seal(later,token));
  if(stage==='restoring'){
    assert.ok(db.beginListener(later,token,{side:'right',pid:5,scene:'Assets/Test.unity'}));
    db.listenerStep(later,token,'stopped');
    db.admitMigration(later,token,'before');
  }else assert.ok(db.start(later,token,null));
  if(edit)db.finishEdit(later,true);
  else db.requestMigration(later,'final');
  if(stage==='restoring'){
    db.listenerStep(later,token,'checking_restore');
    db.listenerStep(later,token,'restoring');
  }
  // The product lock became available during our own later finish.
  // Permission covers only the original scoped compile.
  const next=add({who:'other'});
  assert.throws(()=>add({}),/existing edit/);
  assert.throws(()=>sub({mask:2}),/existing edit/);
  assert.throws(()=>sub({kind:'automation',file:path.join(root,'Tools','Export.mjs')}),/existing edit/);
  assert.equal(db.preparation(id).ticket,null);
  const child=sub();
  assert.equal(db.preparationOrder(child),seq);
  assert.throws(()=>sub(),/existing edit/);
  assert.equal(api.info(db,db.read(id)).preparation.ticket.blockedBySeq,db.read(later).seq);
  const blocked=()=>{
    assert.equal(db.claim(child,token),false);
    assert.equal(db.read(child).started,null);
    assert.equal(db.window(child),undefined);
    assert.equal(db.blocker(db.read(child)).id,later);
  };
  blocked();
  if(stage==='review'){
    db.complete(later,'review',{reason:'Check original Editor.'},['finishing']);
    blocked();
    return;
  }
  if(stage==='repair'){
    db.resumeMigration(later,token,{code:1,reason:'errors',output:'failed'});
    blocked();
    db.requestMigration(later,'final');
    blocked();
  }
  if(stage==='restoring')db.listenerStep(later,token,'restored');
  db.complete(later,'succeeded',{code:0});
  assert.equal(db.claim(next,token),false);
  assert.ok(db.claim(child,token)&&db.sealAfterInspection(child,token));
  assert.equal(db.read(id).state,'waiting');
});

for(const stage of ['final','restoring','edit','repair','review','checkpoint'])
test('a completed build can queue one scoped publication during its later owner finish: '+stage,t=>{
  const {db,id,add,sub,seq,root}=preparationOrderFixture(t);
  const child=sub({kind:'automation',file:path.join(root,'Tools','Export.mjs')});
  assert.ok(db.claim(child,token)&&db.start(child,token,null));
  db.complete(child,'succeeded',{code:0});
  const edit=stage==='edit',later=add({kind:edit?'edit':'migration',mask:3});
  assert.ok(db.claim(later,token)&&db.seal(later,token));
  if(stage==='restoring'){
    assert.ok(db.beginListener(later,token,{side:'right',pid:5,scene:'Assets/Test.unity'}));
    db.listenerStep(later,token,'stopped');
    db.admitMigration(later,token,'before');
  }else assert.ok(db.start(later,token,null));
  const publish=(mask=1)=>sub({kind:'edit',mask,offer:true});
  assert.ok(preparationProgress(db,id,'building','Renderer','90','90'));
  assert.ok(preparationProgress(db,id,'publishing','Renderer'));
  assert.throws(()=>publish(),/existing edit/);
  if(edit)db.finishEdit(later,true);
  else db.requestMigration(later,stage==='checkpoint'?stage:'final');
  if(stage==='restoring'){
    db.listenerStep(later,token,'checking_restore');
    db.listenerStep(later,token,'restoring');
  }
  if(stage==='checkpoint'){
    assert.throws(()=>publish(),/existing edit/);
    return;
  }
  const next=add({who:'other'});
  assert.throws(()=>publish(2),/existing edit/);
  assert.throws(()=>sub({kind:'edit'}),/existing edit/);
  const pub=publish();
  assert.equal(db.preparationOrder(pub),seq);
  assert.equal(db.claim(pub,token),false);
  assert.equal(db.blocker(db.read(pub)).id,later);
  assert.throws(()=>publish(),/existing edit/);
  if(stage==='review'){
    db.complete(later,'review',{reason:'Unconfirmed'},['finishing']);
    assert.equal(db.claim(pub,token),false);
    return;
  }
  if(stage==='repair'){
    db.resumeMigration(later,token,{code:1,reason:'errors',output:'failed'});
    assert.equal(db.claim(pub,token),false);
    db.requestMigration(later,'final');
  }
  if(stage==='restoring')db.listenerStep(later,token,'restored');
  db.complete(later,'succeeded',{code:0});
  assert.equal(db.claim(next,token),false);
  assert.ok(db.claim(pub,token)&&db.sealAfterInspection(pub,token));
});

test('preparation order does not create a second turn from a checkpoint or completed child',t=>{
  const {db,id,add,sub}=preparationOrderFixture(t);
  const later=add({kind:'migration',mask:3});
  assert.ok(db.claim(later,token)&&db.seal(later,token)&&db.start(later,token,null));
  db.requestMigration(later,'checkpoint');
  assert.throws(()=>sub(),/existing edit/);
  db.resumeMigration(later,token,{code:0,reason:'',output:''});
  db.requestMigration(later,'final');
  const child=sub();
  db.complete(child,'cancelled',{},['queued']);
  assert.throws(()=>sub(),/existing edit/);
  assert.equal(db.preparation(id).ticket,child);
});

test('preparation order gives the active product its test turn without reserving the peer or changing job numbers',t=>{
  const {api,db,id,seq,add,sub,root}=preparationOrderFixture(t);
  const paired=add({kind:'migration',mask:3,who:'other'});
  const later=add({kind:'script',mask:3,test:true,who:'next'});
  const peer=add({mask:2,who:'peer'});
  const compile=sub();
  const view=()=>api.info(db,db.read(id)).preparation.ticket;
  assert.ok(db.read(compile).seq>db.read(later).seq);
  assert.equal(view().orderSeq,seq);
  assert.equal(view().seq,db.read(compile).seq);
  assert.equal(api.info(db,db.read(compile)).preparationForSeq,seq);
  assert.equal(api.info(db,db.read(later)).blockingPreparationForSeq,seq);
  for(const other of [paired,later]){
    assert.equal(db.claim(other,token),false);
    assert.equal(db.blocker(db.read(other)).id,compile);
  }
  assert.equal(db.window(id),undefined);
  assert.ok(db.claim(compile,token)&&db.start(compile,token,null));
  assert.ok(db.claim(peer,token)&&db.start(peer,token,null));
  db.complete(compile,'succeeded',{code:0});
  const action=sub({kind:'export',file:path.join(root,'Tools','Export.mjs')});
  assert.equal(view().orderSeq,seq);
  db.complete(peer,'succeeded',{code:0});
  assert.equal(db.claim(paired,token),false);
  assert.ok(db.claim(action,token)&&db.start(action,token,null));
  db.complete(action,'succeeded',{code:0});
  // Long-running offline work owns nothing. An intervening grant is final.
  assert.ok(preparationProgress(db,id,'building','Renderer','1','100'));
  assert.ok(db.claim(paired,token)&&db.seal(paired,token)&&db.start(paired,token,null));
  assert.ok(preparationProgress(db,id,'publishing','Renderer'));
  const publish=sub({kind:'edit',offer:true});
  assert.equal(view().orderSeq,seq);
  assert.equal(view().blockedBySeq,db.read(paired).seq);
  assert.equal(db.claim(publish,token),false);
  db.complete(paired,'succeeded',{code:0},['held']);
  assert.equal(db.claim(later,token),false);
  assert.ok(db.claim(publish,token)&&db.sealAfterInspection(publish,token)&&db.start(publish,token,null));
  db.complete(publish,'succeeded',{code:0},['held']);
  assert.ok(db.endPreparation(id,token));
  assert.equal(db.blocker(db.read(later)).id,id);
  assert.ok(db.claim(id,token));
});

test('preparation order rechecks the first seal when a builder arrives inside a read-only probe',async t=>{
  const {api,db,add,sub,runtime}=preparationOrderFixture(t);
  const spec={kind:'compile',mask:3};
  const other=add(spec,false),probe=runtime.inspectEditors;
  let child,checks=0,dispatched=0;
  runtime.inspectEditors=async(...args)=>{
    if(!checks++){
      child=sub();
      assert.equal(db.claim(child,token),false);
    }
    return probe(...args);
  };
  runtime.pause=async()=>{
    assert.equal(db.read(other).state,'queued');
    assert.equal(db.read(other).started,null);
    assert.equal(db.window(other),undefined);
    assert.equal(dispatched,0);
    assert.ok(db.claim(child,token)&&db.sealAfterInspection(child,token)&&db.start(child,token,null));
    db.complete(child,'succeeded',{code:0});
  };
  const execute=runtime.execute;
  runtime.execute=async(...args)=>{
    assert.equal(db.read(child).state,'succeeded');
    assert.ok(checks>=2);
    dispatched++;
    return execute(...args);
  };
  await api.work(db,other,token,spec,runtime);
  assert.equal(db.read(other).state,'succeeded',db.read(other).reason);
  assert.equal(dispatched,1);
});

test('preparation order restores returned tests before a later read-only probe can seal',async t=>{
  const {api,db,id,add,sub,runtime}=preparationOrderFixture(t);
  const shared=add({kind:'script',mask:3,test:true,trackPreparation:true});
  assert.ok(db.claim(shared,token)&&db.seal(shared,token));
  assert.ok(db.beginPreparation(shared,token,3,[{side:'left',product:'Renderer',reason:'inputs-changed'}]));
  assert.ok(preparationProgress(db,shared,'waiting','Renderer'));
  assert.ok(preparationProgress(db,id,'publishing','Renderer'));
  const publisher=sub({kind:'edit',offer:true});
  assert.ok(db.claim(publisher,token)&&db.sealAfterInspection(publisher,token)&&db.start(publisher,token,null));
  const spec={kind:'compile',mask:3};
  db.complete(publisher,'succeeded',{code:0},['held']);
  const later=add(spec,false),probe=runtime.inspectEditors,execute=runtime.execute;
  let checks=0,dispatches=0;
  runtime.inspectEditors=async(...args)=>{
    if(!checks++){
      assert.equal(db.read(later).state,'checking');
      assert.ok(db.endPreparation(shared,token)); // the cache waiter returned first
      assert.ok(db.endPreparation(id,token));
      assert.equal(db.claim(id,token),false);
    }
    return probe(...args);
  };
  runtime.pause=async()=>{
    assert.equal(db.read(later).state,'queued');
    assert.equal(db.window(later),undefined);
    assert.equal(db.read(later).started,null);
    assert.equal(dispatches,0);
    for(const earlier of [id,shared]){
      assert.equal(db.blocker(db.read(later)).id,earlier);
      assert.ok(db.claim(earlier,token)&&db.sealAfterInspection(earlier,token)&&db.start(earlier,token,null));
      assert.equal(db.claim(later,token),false);
      db.complete(earlier,'succeeded',{code:0});
    }
  };
  runtime.execute=async(...args)=>{
    assert.equal(db.read(shared).state,'succeeded');
    assert.ok(checks>=2);
    dispatches++;
    return execute(...args);
  };
  await api.work(db,later,token,spec,runtime);
  assert.equal(db.read(later).state,'succeeded',db.read(later).reason);
  assert.equal(dispatches,1);
});

for(const stage of ['offline','peer-busy','cancelled','entry-review','sealed','parked'])
test('preparation order preserves the available turn for '+stage,t=>{
  const {db,id,add}=preparationOrderFixture(t);
  if(stage==='peer-busy'){
    const peer=add({mask:2,who:'peer'});
    assert.ok(db.claim(peer,token)&&db.start(peer,token,null));
  }
  const later=add({mask:1});
  assert.ok(db.claim(later,token));
  if(stage==='sealed')assert.ok(db.sealAfterInspection(later,token));
  if(stage!=='offline')assert.ok(db.endPreparation(id,token));
  if(stage==='cancelled')db.cancel(id);
  if(stage==='entry-review')assert.ok(db.pauseEntry(id,token,null,'Tools/Test.mjs','d'.repeat(64),Date.now()+10000));
  if(stage==='parked'){
    // The pair was checked, but external Play still blocks it.
    assert.ok(db.park(later,token,'Pending CLI'));
    assert.ok(db.claim(id,token)&&db.park(id,token,'External Play'));
    assert.ok(db.claim(later,token));
  }
  if(stage!=='sealed')assert.equal(db.sealAfterInspection(later,token),true);
  assert.ok(db.window(later));
  assert.ok(db.start(later,token,null));
  assert.equal(db.claim(id,token),false);
});

for(const stage of ['sealed','ready','review'])test('preparation order respects existing '+stage+' ownership',t=>{
  const {db,add,sub}=preparationOrderFixture(t);
  const other=add({kind:'migration',mask:3,who:'other'});
  assert.ok(db.claim(other,token)&&db.sealAfterInspection(other,token));
  if(stage==='ready')assert.ok(db.offer(other,token,Date.now()+60000));
  if(stage==='review'){
    assert.ok(db.start(other,token,null));
    db.complete(other,'review',{reason:'Check original Editor.'},['held']);
  }
  const child=sub();
  assert.equal(db.claim(child,token),false);
  assert.equal(db.blocker(db.read(child)).id,other);
  assert.equal(db.sealAfterInspection(other,token),false);
  assert.equal(db.read(other).state,stage==='sealed'?'checking':stage);
});

test('preparation order honors prior eligible work, role limits, cancellation and parked children',t=>{
  const {db,first,id,add,sub,seq}=preparationOrderFixture(t,true);
  assert.ok(db.retryAdmission(first,token));
  const other=add({who:'other'});
  assert.throws(()=>sub({who:'foreign'}),/No active preparation/);
  const peer=sub({mask:2});
  assert.equal(db.preparationOrder(peer),undefined);
  db.complete(peer,'cancelled',{},['queued']);
  const child=sub();
  assert.equal(db.preparationOrder(child),seq);
  assert.equal(db.blocker(db.read(child)).id,first);
  db.complete(first,'cancelled',{},['queued']);
  assert.ok(db.claim(child,token)&&db.park(child,token,'External Play'));
  assert.ok(!db.blocker(db.read(other)));
  assert.ok(db.retryAdmission(child,token));
  assert.equal(db.claim(other,token),false);
  db.cancel(id);
  assert.equal(db.preparationOrder(child),undefined);
  assert.ok(db.claim(other,token));
  assert.equal(db.read(child).state,'queued');
});

test('preparation order frees the other role while a child is paused and credits only completed shared work',t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const {db,api,add,sub}=preparationOrderFixture(t);
  const paired=add({kind:'migration',mask:3,who:'other'});
  const later=add({kind:'script',test:true,mask:3,who:'later'});
  const peer=add({mask:2,who:'peer'}),child=sub();
  assert.equal(db.claim(paired,token),false);
  assert.equal(db.read(child).state,'queued');
  assert.ok(db.claim(peer,token)&&db.start(peer,token,null));
  assert.equal(db.read(child).state,'queued');
  assert.ok(db.claim(child,token)&&db.start(child,token,null));
  now+=30000;
  assert.equal(api.info(db,db.read(later)).admission.progressMs,0);
  db.complete(child,'succeeded',{code:0});
  const info=api.info(db,db.read(later));
  assert.equal(info.admission.progressMs,30000);
  assert.equal(info.admission.lastCompleted,db.read(child).seq);
  assert.equal(db.read(peer).state,'running');
  assert.equal(db.blocker(db.read(later)).id,peer);
});

test('preparation order cannot be renewed by repeating a step or issuing extra unrelated actions',t=>{
  const {db,id,add,sub,seq}=preparationOrderFixture(t);
  const other=add({who:'other'});
  for(const opts of [{kind:'patch'},{kind:'migration'},{kind:'edit',offer:true},{mask:3}]){
    const extra=sub(opts);
    assert.equal(db.preparationOrder(extra),undefined);
    db.complete(extra,'cancelled',{},['queued']);
  }
  const child=sub();
  assert.equal(db.preparationOrder(child),seq);
  db.complete(child,'cancelled',{},['queued']);
  assert.ok(preparationProgress(db,id,'building','Renderer'));
  const retry=sub();
  assert.equal(db.preparationOrder(retry),undefined);
  assert.equal(db.blocker(db.read(retry)).id,other);
});

test('tracked preparation has a bounded publisher slot at capacity without jumping ahead of other work',t=>{
  const {db}=fixture(t,true);
  const id=db.create({kind:'script',mask:1,token,test:true,trackPreparation:true,version:null});
  db.register(id,token);db.claim(id,token);db.seal(id,token);
  assert.ok(db.beginPreparation(id,token,1,[]));
  const job={kind:'compile',token,version:null,mask:1};
  const older=Array.from({length:15},(_,i)=>db.create({...job,who:'other'+i}));
  assert.throws(()=>db.create(job),/full/);
  const sub=db.create({...job,preparingFor:id});
  db.register(sub,token);
  assert.equal(db.claim(sub,token),false);
  assert.equal(db.blocker(db.read(sub)).id,older[0]);
  assert.throws(()=>db.create({...job,preparingFor:id}),/active ticket/);
  for(const prior of older)db.complete(prior,'cancelled',{},['queued']);
  assert.ok(db.claim(sub,token)&&db.start(sub,token,null));
  db.cancel(id);
  assert.equal(db.read(sub).state,'running');
  assert.equal(db.owns(sub,token,1),true);
  assert.equal(db.endPreparation(id,token),false);
  db.complete(sub,'succeeded',{code:0});
  assert.equal(db.read(id).state,'cancelled');
});

test('a migration sees later protected registrations before editing and current compiler consumers after checkpoint',async t=>{
  const {api,db,projects,create,files}=patchFixture(t);
  const claimant='parts',file='Assets/A.cs',consumer='Assets/Other.cs';
  const target=path.join(projects.left,file);
  const extra='Assets/NotRegistered.cs';
  const entries=[{side:'left',path:file},{side:'left',path:extra,absent:true},{side:'right',path:file}];
  const parent=create('migration',claimant);
  db.register(parent,token);db.claim(parent,token);db.start(parent,token,null);
  db.requestMigration(parent,'final',claimant);
  const writer=db.create({kind:'migration',mask:1,token,version:null});
  // These registrations and the follow-up did not exist when the writer queued.
  await fileCommand(db,projects,claimant,['claim','both','--tag','parts',file+'.meta']);
  await fileCommand(db,projects,'peer',['claim','left',consumer,extra]);
  const guard=captureManifest(projects,{left:1,right:2},3,1,entries,()=>stamp());
  const test=follow(db,{...followSpec,latest:parent,guard},claimant);
  db.complete(parent,'succeeded',{code:0,compiled:{left:stamp(),right:stamp()}});
  const proof=db.verification(test,true);
  assert.equal(proof.writers[0].seq,db.read(writer).seq);
  db.register(writer,token);db.claim(writer,token);db.offer(writer,token,Date.now()+60000);
  const output=[],messages=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  t.mock.method(console,'error',(...args)=>messages.push(args.join(' ')));
  const inspect=async id=>{await api.main(['status',id],db);return output.pop().fileNotice;};
  const before=fs.readFileSync.mock.callCount();
  const offer=await inspect(writer);
  assert.equal(fs.readFileSync.mock.callCount(),before);
  assert.deepEqual(offer.risks.files,[{side:'left',path:file,owner:claimant,tag:'parts',tests:[{seq:3,worktree:'unchecked'}]}]);
  assert.deepEqual(offer.registered,['left/'+file,'left/'+extra,'left/'+consumer]);
  assert.match(messages.join('\n'),/left\/Assets\/A.cs #3 unchecked.*files lines/);
  db.take(writer);db.start(writer,token,null);
  const ticket=await inspect(writer);
  assert.equal(ticket.risks.files[0].tests[0].worktree,'same');
  assert.ok(!JSON.stringify(ticket).includes(guard.files[0].hash));
  assert.equal((await inspect(test)),undefined);
  assert.equal(api.info(db,db.read(writer),false).fileNotice,undefined);
  assert.equal(api.info(db,{...db.read(writer),owner:'third'}).fileNotice,undefined);
  assert.equal(await api.main(['files','claim','left',file],db),3);
  assert.deepEqual(output.pop().claimRisks,ticket.risks);
  files.set(target,'class A { void Changed(){} }');
  const run=api.main(['checkpoint',writer],db);
  assert.equal(db.read(writer).state,'finishing');
  db.child(writer,null,{side:'left',phase:'failed',diagnostics:{messages:[consumer+'(79,2): error CS0117: private']}});
  db.resumeMigration(writer,token,{code:1,output:'compile errors',reason:'repair'});
  await run;
  assert.match(messages.join('\n'),/A.cs #3 changed.*may be invalidated/);
  const repaired=output.pop().fileNotice;
  assert.deepEqual(repaired.risks.files.map(c=>[c.path,c.compilerLines,c.tests?.[0].worktree]),
    [[file,undefined,'changed'],[consumer,[79],undefined]]);
  assert.equal(db.read(writer).state,'held');
  assert.equal(db.read(test).state,'queued');
  assert.deepEqual(db.verification(test,true),proof);
  assert.equal(db.sql('SELECT count(*) AS n FROM file_sections').get().n,0);
  files.set(target,files.get(path.join(projects.right,file)));
  assert.equal((await inspect(writer)).risks.files[1].tests[0].worktree,'same');
  db.complete(test,'cancelled',{code:130},['queued']);
  assert.deepEqual((await inspect(writer)).risks.files.map(c=>c.path),[consumer]);
});

test('inspect-inputs reads no source under a queue snapshot and rejects a moving manifest',async t=>{
  const {db,api,enqueue,parent,versions,files}=guardedFollow(t);
  const child=enqueue();
  db.complete(parent,'succeeded',{code:0,compiled:versions});
  const output=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  t.mock.method(api.Queue,'snapshot',read=>db.transaction(()=>read(db)));
  const observe=['inspect-inputs',child];
  const sample=file=>{
    assert.equal(db.db.isTransaction,false);
    return Buffer.from(files.get(file));
  };
  fs.readFileSync.mock.mockImplementation(sample);
  assert.equal(await api.main(observe),0);
  assert.equal(output.pop().result,'matched');
  fs.readFileSync.mock.mockImplementationOnce(file=>{
    db.sql("UPDATE verification_policies SET guard=json_set(guard,'$.files[0].hash','different') WHERE id=?").run(child);
    return sample(file);
  });
  await assert.rejects(api.main(observe),/changed during inspection/);
  assert.equal(output.length,0);
  assert.equal(db.read(child).state,'queued');
  assert.equal(db.inputReview(child),undefined);
  db.cancel(child);
  await assert.rejects(api.main(observe),/before dispatch/);
});

test('the waiting owner can see drift on registered inputs before dispatch without changing the verdict',async t=>{
  const {api,db,projects,first,parent,entries,target,files,versions,enqueue}=guardedFollow(t);
  const file=entries.at(-1).path;
  await fileCommand(db,projects,api.owner,['claim','left',file]);
  const id=enqueue();
  db.complete(parent,'succeeded',{code:0,compiled:versions});
  const original=db.verification(id,true);
  db.register(first,token);db.claim(first,token);db.start(first,token,null);
  const rows=[],warnings=[];
  t.mock.method(console,'log',s=>rows.push(JSON.parse(s)));
  t.mock.method(console,'error',(...args)=>warnings.push(args.join(' ')));
  const inspect=async()=>{
    warnings.length=0;
    await api.main(['status',id],db);
    const row=rows.pop();
    assert.deepEqual(row.after.writersAtSubmit,[{seq:2,kind:'migration',editors:'left'}]);
    assert.match(row.after.warning,/#2 migration left/);
    return row.fileNotice;
  };
  const before=fs.readFileSync.mock.callCount();
  for(let i=0;i<5;i++)api.info(db,db.read(id));
  assert.equal(fs.readFileSync.mock.callCount(),before);
  assert.deepEqual((await inspect()).risks.files[0].tests,[{seq:3,worktree:'same'}]);
  assert.doesNotMatch(warnings.join('\n'),/Registered file check|#3 same/);
  files.set(target+'.meta','guid: replaced');
  assert.equal((await inspect()).risks.files[0].tests[0].worktree,'changed');
  assert.ok(warnings.some(s=>s.includes('left/'+file+' changed')));
  assert.doesNotMatch(warnings.join('\n'),/#3|Earlier writers may affect/);
  // A known metadata mismatch still wins over an unreadable source.
  fs.lstatSync.mock.mockImplementationOnce(()=>({isSymbolicLink:()=>true}));
  assert.equal((await inspect()).risks.files[0].tests[0].worktree,'changed');
  files.set(target+'.meta','guid: 001122');
  fs.lstatSync.mock.mockImplementationOnce(()=>({isSymbolicLink:()=>true}));
  assert.equal((await inspect()).risks.files[0].tests[0].worktree,'unverified');
  assert.ok(warnings.some(s=>s.includes('left/'+file+' unverified')));
  assert.doesNotMatch(warnings.join('\n'),/#3/);
  files.set(target+'.meta','guid: replaced');
  assert.equal(db.read(id).state,'queued');
  assert.deepEqual(db.verification(id,true),original);
  db.sql('UPDATE file_claims SET expires=0').run();
  assert.equal(await inspect(),undefined);
  assert.match(manifestIssue(projects,{left:1,right:2},3,original.guard),/Protected metadata changed/);
});

test('registered input comparisons share reads across tests and keep budget failures inconclusive',async t=>{
  const {api,db,projects,entries,files,manifest,spec}=guardedFollow(t);
  const paths=Array.from({length:70},(_,i)=>'Assets/Source'+i+'.cs');
  for(const file of paths.slice(entries.length)){
    entries.push({side:'left',path:file});
    files.set(path.join(projects.left,file),'// extra');
  }
  await fileCommand(db,projects,api.owner,['claim','left',...paths]);
  const guard=manifest(entries);
  follow(db,{...spec,guard,args:['a']});
  follow(db,{...spec,guard,args:['b']});
  const claims=db.sql('SELECT * FROM file_claims').all();
  const before=fs.readFileSync.mock.callCount();
  const view=claimRisks(db,claims,{roots:projects});
  assert.equal(fs.readFileSync.mock.callCount()-before,65); // 64 distinct sources and one existing sidecar
  assert.deepEqual(view.files[0].tests,[{seq:3,worktree:'unverified'},{seq:4,worktree:'unverified'}]);
  assert.equal(view.files.filter(c=>c.tests.every(x=>x.worktree==='same')).length,64);
  const last=claims.find(c=>c.path===paths.at(-1));
  assert.equal(claimRisks(db,[last],{roots:projects}).files[0].tests[0].worktree,'same');
  fs.lstatSync.mock.mockImplementationOnce(()=>({isSymbolicLink:()=>true}));
  assert.equal(claimRisks(db,[last],{roots:projects}).files[0].tests[0].worktree,'unverified');
});

function guardedFollow(t,combined=false,options={}){
  const f=patchFixture(t,false,options),{api,db,create,runtime,files,projects,original}=f;
  const parent=create('migration');
  db.register(parent,token);db.claim(parent,token);db.start(parent,token,null);
  if(!combined)db.requestMigration(parent,'final');
  const first=db.create({kind:'migration',mask:1,who:'other',token,version:null});
  const entries=Array.from({length:combined?134:55},(_,i)=>({side:'left',path:'Assets/Source'+i+'.cs'}));
  const target=path.join(projects.left,entries.at(-1).path);
  for(const entry of entries)files.set(path.join(projects.left,entry.path),original);
  files.set(target+'.meta','guid: 001122');
  const versions={left:stamp(),right:stamp()};
  runtime.revision=spec=>spec.kind==='compile'?versions[spec.mask===1?'left':'right']:stamp();
  const spec={...followSpec,latest:parent};
  const manifest=items=>captureManifest(projects,{left:1,right:2},3,1,items,side=>versions[side]);
  if(combined)entries.push({side:'left',path:'Assets/Removed.cs',absent:true});
  const enqueue=()=>follow(db,{...spec,guard:manifest(entries),finishWith:combined?parent:undefined});
  return {...f,parent,first,entries,target,versions,spec,manifest,enqueue};
}

for(const mode of ['exact','independent','overwritten','metadata','deleted','during build','during test','listener','changed finish','no guard','compile failed','combined','combined metadata','old source restored','old meta restored'])
test('protected verification with an earlier migration: '+mode,async t=>{
  const combined=/^combined|restored$/.test(mode);
  const {api,db,runtime,parent,first,files,target,versions,spec,enqueue,projects}=guardedFollow(t,combined);
  const exact=mode==='exact';
  if(combined)assert.equal(db.read(parent).state,'held');
  const child=exact?follow(db):enqueue();
  const submitted=api.info(db,db.read(child)).after;
  assert.deepEqual(submitted.writersAtSubmit,[{seq:2,kind:'migration',editors:'left'}]);
  assert.match(submitted.warning,/#2 migration left/);
  assert.equal(submitted.protectedFiles,exact?0:combined?135:55);
  if(combined){
    assert.equal(db.read(parent).requested,'final');
    assert.equal(db.read(parent).state,'finishing');
    assert.equal(submitted.bound,false);
    assert.throws(enqueue,/held exclusive edit/);
  }
  assert.equal(submitted.mode,exact?'exact':'latest');
  assert.ok(!JSON.stringify(submitted).includes('Source54.cs'));
  db.register(first,token);
  assert.equal(db.claim(first,token),false);
  if(mode==='changed finish')versions.left=stamp('e','d');
  db.complete(parent,'succeeded',{code:0,compiled:versions});
  assert.equal(db.blocker(db.read(child)).id,first);
  assert.equal(db.claim(first,token),true);
  db.start(first,token,null);
  db.requestMigration(first,'final','other');
  versions.left=stamp('a','c');
  if(mode==='listener')versions.right=stamp('a','e');
  if(mode==='overwritten')files.set(target,'class Changed {}');
  if(mode==='deleted')files.delete(target);
  if(mode.endsWith('metadata'))files.set(target+'.meta','guid: 998877');
  if(mode==='old source restored')files.set(path.join(projects.left,'Assets/Removed.cs'),'class Removed {}');
  if(mode==='old meta restored')files.set(path.join(projects.left,'Assets/Removed.cs.meta'),'guid: 443322');
  db.complete(first,'succeeded',{code:0,compiled:versions});
  let tests=0,compiles=0;
  runtime.compile=async mask=>{
    assert.equal(mask,1);
    compiles++;
    if(mode==='during build')files.set(target+'.meta','guid: replaced');
    return {code:mode==='compile failed'?1:0,output:'compile result'};
  };
  runtime.execute=async()=>{
    tests++;
    if(mode==='during test')files.set(target,'class Changed {}');
    return {code:0};
  };
  await api.work(db,child,token,exact||mode==='no guard'?followSpec:spec,runtime);
  const row=db.read(child),info=api.info(db,row);
  if(mode==='listener'||mode==='exact'){
    assert.equal(info.inputChanges.scope.decision,mode==='listener'?'outside-compile':'exact-finish');
    assert.equal(info.inputChanges.scope.manifestMatched,!exact);
  }
  const accepted=mode==='independent'||mode==='combined';
  assert.equal(row.state,accepted?'succeeded':mode==='compile failed'?'failed':'stale',row.reason);
  if(mode==='during build'||mode==='during test'){
    assert.equal(info.protectedChanges[0].stage,mode==='during build'?'before-test':'restore');
    assert.equal(info.protectedChanges[0].files[0].path,mode==='during build'?'Assets/Source54.cs.meta':'Assets/Source54.cs');
  }
  const build=accepted||['during build','during test','compile failed'].includes(mode);
  assert.equal(compiles,build?1:0);
  assert.equal(tests,accepted||mode==='during test'?1:0);
  assert.equal(info.after.adoptedEditors,build?'left':undefined);
  if(mode==='listener')assert.match(row.reason,/right inputs changed/);
  if(mode==='exact')assert.match(row.reason,/left inputs changed/);
  if(mode==='combined metadata')assert.match(row.reason,/Source133\.cs\.meta/);
  if(mode.endsWith('restored'))assert.match(row.reason,/Removed\.cs/);
  if(['overwritten','deleted','metadata','during build','during test'].includes(mode))assert.match(row.reason,/Source54\.cs/);
});

for(const mode of ['confirm','busy','changed again','after compile','mixed','metadata','removed','expired','cancel'])
test('protected source opt-in review holds no Editor and keeps the original successor: '+mode,async t=>{
  const {api,db,entries,files,target,parent,first,versions,runtime,spec,enqueue,projects}=guardedFollow(t);
  const second=path.join(projects.left,entries[0].path);
  entries.at(-1).reviewChanges=true;
  if(mode!=='mixed')entries[0].reviewChanges=true;
  const id=enqueue(),seq=db.read(id).seq;
  db.complete(parent,'succeeded',{code:0,compiled:versions});
  db.register(first,token);db.claim(first,token);db.start(first,token,null);
  db.requestMigration(first,'final','other');
  versions.left=stamp('b','c');
  files.set(second,'// presentation\nclass B {}');
  files.set(target,'// diagnostics\nclass C {}');
  if(mode==='metadata')files.set(target+'.meta','guid: replacement');
  if(mode==='removed')files.delete(target);
  db.complete(first,'succeeded',{code:0,compiled:versions});
  const original=db.verification(id,true),stop=['mixed','metadata','removed'].includes(mode);
  let pauses=0,compiles=0,tests=0,later;
  const now=Date.now;
  t.mock.method(console,'log',()=>{});
  runtime.pause=async()=>{
    if(++pauses>2)assert.fail('Review did not terminate.');
    if(later){
      assert.equal(db.read(later).state,'running');
      assert.equal(db.read(id).state,'queued');
      assert.equal(compiles,0);
      db.complete(later,'succeeded',{code:0});
      return;
    }
    const row=db.read(id),review=api.info(db,row).inputReview;
    assert.equal(row.state,'waiting');
    assert.equal(row.started,null);
    assert.equal(row.requested,'input-review');
    assert.ok(!db.window(id));
    assert.equal(db.claim(id,token),false);
    assert.equal(review.files.length,2);
    assert.ok(review.files.every(f=>f.from!==f.to&&f.ranges.length>0));
    assert.doesNotMatch(JSON.stringify(review),/class B|class C/);
    assert.equal(api.info(db,{...row,owner:'other'}).inputReview,undefined);
    assert.deepEqual(db.verification(id,true),original);
    const confirm=review.confirm;
    if(mode==='expired'){
      t.mock.method(Date,'now',()=>review.deadline+1);
      await assert.rejects(api.main(confirm,db),/No matching/);
      return;
    }
    if(mode==='cancel'){
      db.cancel(id);
      await assert.rejects(api.main(confirm,db),/No matching/);
      return;
    }
    if(mode==='busy'){
      later=db.create({kind:'compile',who:'other',token,mask:1,version:null});
      db.register(later,token);
      assert.ok(db.claim(later,token));
      db.start(later,token,null);
    }
    await assert.rejects(api.main(confirm.slice(0,-1),db),/verified/);
    await assert.rejects(api.main(['review-inputs',id,'7'.repeat(64),'--verified'],db),/No matching/);
    const current=files.get(target);
    files.set(target,'// further change');
    await assert.rejects(api.main(confirm,db),/changed again/);
    assert.deepEqual(db.verification(id,true),original);
    files.set(target,current);
    await api.main(confirm,db);
    assert.equal(db.read(id).state,'queued');
    assert.equal(db.read(id).seq,seq);
    assert.equal(db.verification(id,true).guard.files.at(-1).hash,review.files.at(-1).to);
    assert.deepEqual(db.verification(id).versions,original.versions);
    await assert.rejects(api.main(confirm,db),/No matching/);
    if(mode==='changed again')files.set(target,'class MovedAgain {}');
  };
  runtime.compile=async mask=>{
    assert.equal(mask,1);compiles++;
    if(mode==='after compile')files.set(target,'class Later {}');
    return {code:0};
  };
  runtime.execute=async()=>{tests++;return {code:0};};
  await api.work(db,id,token,spec,runtime);
  const row=db.read(id),success=['confirm','busy'].includes(mode);
  assert.equal(row.state,success?'succeeded':mode==='cancel'?'cancelled':'stale',row.reason);
  assert.equal(pauses,stop?0:mode==='busy'?2:1);
  assert.equal(tests,Number(success));
  assert.equal(compiles,Number(success||mode==='after compile'));
  if(mode==='expired')assert.match(row.reason,/review expired/);
  if(success)assert.ok(api.info(db,row).inputReview.confirmed<=now());
});

for(const mode of ['confirm','crlf','second change','after compile','mixed','source changed','existing','zero','importer','explicit veto','exact','expired'])
test('missing metadata can only bind an initial GUID to the original C# after owner review: '+mode,async t=>{
  const {api,db,entries,files,target,parent,first,versions,runtime,spec,enqueue,projects}=guardedFollow(t);
  const input=entries[0];
  if(mode==='exact')input.side='right';
  const file=path.join(projects[input.side],input.path);
  files.set(file,'class FirstImport {}');
  if(mode==='existing')files.set(file+'.meta','fileFormatVersion: 2\nguid: '+'8'.repeat(32));
  if(mode==='explicit veto')entries.push({...input,path:input.path+'.meta',absent:true,hashOnly:true});
  if(mode==='mixed')entries.at(-1).reviewChanges=true;
  const id=enqueue(),seq=db.read(id).seq,guard=db.verification(id,true).guard;
  const output=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  t.mock.method(console,'error',()=>{});
  await api.main(['status',id],db);
  const {missingMetadata}=output.at(-1);
  assert.equal(missingMetadata.count,mode==='existing'?53:54);
  assert.equal(missingMetadata.examples.length,8);
  assert.equal(missingMetadata.examples.includes(input.side+'/'+input.path+'.meta'),mode!=='existing');
  assert.match(missingMetadata.warning,/inputReview/);
  assert.doesNotMatch(JSON.stringify(missingMetadata),/fixture|FirstImport/);
  db.cancel(first,'other');
  const guid=(mode==='zero'?'0':'a').repeat(32);
  const meta=mode==='crlf'?'fileFormatVersion: 2\r\nguid: '+guid+'\r\n':
    'fileFormatVersion: 2\nguid: '+guid+(mode==='importer'?'\nMonoImporter:\n  executionOrder: 2':'');
  files.set(file+'.meta',meta);
  db.complete(parent,'succeeded',{code:0,compiled:versions});
  if(mode==='source changed')files.set(file,'class Replacement {}');
  if(mode==='mixed')files.set(target,'class Replacement {}');
  let pauses=0,tests=0,compiles=0;
  runtime.pause=async()=>{
    assert.equal(++pauses,1);
    const row=db.read(id),review=api.info(db,row).inputReview;
    assert.equal(row.state,'waiting');
    assert.equal(row.requested,'input-review');
    assert.equal(row.started,null);
    assert.ok(!db.window(id));
    assert.equal(compiles,0);
    assert.equal(review.files.length,1);
    const hash=createHash('sha256').update(meta).digest('hex');
    assert.deepEqual(review.files[0],{side:'left',path:input.path+'.meta',from:null,to:hash,guid,sourceSha256:guard.files[0].hash});
    assert.equal(api.info(db,{...row,owner:'peer'}).inputReview,undefined);
    const confirm=review.confirm;
    if(mode==='expired'){
      t.mock.method(Date,'now',()=>review.deadline+1);
      await assert.rejects(api.main(confirm,db),/No matching/);
      return;
    }
    files.set(file+'.meta',meta.replace(guid,'b'.repeat(32)));
    await assert.rejects(api.main(confirm,db),/changed again/);
    files.set(file+'.meta',meta);
    files.set(file,'class Later {}');
    await assert.rejects(api.main(confirm,db),/changed again/);
    files.set(file,'class FirstImport {}');
    assert.deepEqual(db.verification(id,true).guard,guard);
    await api.main(confirm,db);
    assert.equal(db.read(id).seq,seq);
    assert.deepEqual(db.verification(id,true).guard.files[0],{...guard.files[0],meta:hash});
    await assert.rejects(api.main(confirm,db),/No matching/);
    if(mode==='second change')files.set(file+'.meta',meta.replace(guid,'c'.repeat(32)));
  };
  runtime.compile=async mask=>{
    assert.equal(mask,1);compiles++;
    if(mode==='after compile')files.set(file+'.meta',meta+'\n');
    return {code:0};
  };
  runtime.execute=async()=>{tests++;return {code:0};};
  await api.work(db,id,token,spec,runtime);
  const row=db.read(id),ok=['confirm','crlf'].includes(mode);
  assert.equal(row.state,ok?'succeeded':'stale',row.reason);
  assert.equal(pauses,Number(ok||['second change','after compile','expired'].includes(mode)),row.reason);
  assert.equal(compiles,Number(ok||mode==='after compile'));
  assert.equal(tests,Number(ok));
  if(mode==='expired')assert.match(row.reason,/review expired/);
});

test('input approvals require existing C# on a compiled role and never broaden hash-only or absence protection',t=>{
  const {entries,manifest}=guardedFollow(t,true);
  const input={...entries[0],reviewChanges:true};
  for(const item of [{...input,reviewChanges:1},{...input,side:'right'},{...input,path:'Assets/A.shader'},
    {...input,hashOnly:true},{...entries.at(-1),reviewChanges:true}])
    assert.throws(()=>manifest([item]),/reviewChanges/);
  assert.ok(manifest([input]).files[0].rows.length);
});

test('line review reports separated insertions, replacements and removals without admitting an unrelated same-file edit',async t=>{
  const {api,db,entries,files,target,parent,first,versions,runtime,spec,enqueue}=guardedFollow(t);
  const source=entries.at(-1);
  source.reviewLines=true;
  const old=['\uFEFF// 版本','my first edit','my second edit','break','old HUD','unchanged','removed','tail'];
  const next=[old[0],'inserted',...old.slice(1,4),'new HUD','extra item',old[5],old[7]];
  files.set(target,old.join('\r\n'));
  const id=enqueue();
  assert.doesNotMatch(JSON.stringify(db.verification(id,true)),/my first edit|old HUD/);
  db.complete(parent,'succeeded',{code:0,compiled:versions});
  db.register(first,token);db.claim(first,token);db.start(first,token,null);
  db.requestMigration(first,'final','other');
  files.set(target,next.join('\r\n'));
  files.set(target+'.meta','guid: modified');
  versions.left=stamp('a','d');
  db.complete(first,'succeeded',{code:0,compiled:versions});
  runtime.compile=runtime.execute=assert.fail;
  await api.work(db,id,token,spec,runtime);
  const row=db.read(id);
  assert.equal(row.state,'stale',row.reason);
  assert.equal(row.started,null);
  assert.match(row.reason,/Protected input changed/);
  // Review later, even after the working copy has moved on.
  files.set(target,'another revision');
  const reports=api.info(db,row).protectedChanges;
  assert.deepEqual(reports[0].files,[
    {side:'left',path:source.path,change:'modified',lines:{mode:'ranges',ranges:[
      {oldStart:2,oldCount:0,newStart:2,newCount:1},
      {oldStart:5,oldCount:1,newStart:6,newCount:2},
      {oldStart:7,oldCount:1,newStart:9,newCount:0}
    ]}},
    {side:'left',path:source.path+'.meta',change:'modified'}
  ]);
  assert.doesNotMatch(JSON.stringify(reports),/my first edit|old HUD|new HUD|extra item|[a-zA-Z0-9+/]{43}=/);
  assert.equal(api.info(db,row,false).protectedChanges,undefined);
  assert.equal(api.info(db,{...row,owner:'other'}).protectedChanges,undefined);
});

test('line diagnostics are opt-in, byte-sensitive, bounded and never change the whole-file verdict',t=>{
  const {entries,files,target,projects,manifest,parent,db}=guardedFollow(t,true);
  const entry={...entries.at(-2),reviewLines:true};
  const changed=(a,b,reviewLines=true)=>{
    files.set(target,a);
    const guard=manifest([{...entry,reviewLines}]);
    assert.equal(manifestIssue(projects,{left:1,right:2},1,guard),'');
    if(b===null)files.delete(target);else files.set(target,b);
    const result=[];
    assert.match(manifestIssue(projects,{left:1,right:2},1,guard,result),/Protected input changed/);
    assert.equal(result[0].change,b===null?'removed':'modified');
    return result[0].lines;
  };
  assert.equal(changed('next\n','prev\n',false),undefined);
  const one=(oldStart,oldCount,newStart,newCount)=>({mode:'ranges',ranges:[{oldStart,oldCount,newStart,newCount}]});
  assert.deepEqual(changed('','中文'),one(1,0,1,1));
  assert.deepEqual(changed('a\nb\n',null),one(1,2,1,0));
  assert.deepEqual(changed('\uFEFF标题\r\nb\n','标题\r\nb\n'),one(1,1,1,1));
  assert.deepEqual(changed('标题\r\nb\n','标题\nb\n'),one(1,1,1,1));
  assert.deepEqual(changed('a\nb\n','a\nb'),one(2,1,2,1));
  assert.deepEqual(changed('a\nb\n','a\nb\nc\n'),one(3,0,3,1));
  assert.deepEqual(changed('a\nx\nx\nb\n','a\nx\nb\n'),one(3,1,3,0));
  for(const bytes of [Buffer.from([255]),'binary\0bytes','a\rb','a\n'.repeat(5600)]){
    assert.deepEqual(changed('source\n',bytes),{mode:'unavailable'});
    assert.throws(()=>manifest([entry]),/reviewLines/);
  }
  assert.deepEqual(changed('same\n'+'x\n'.repeat(2100)+'end','same\n'+'y\n'.repeat(2100)+'end'),
    {mode:'enclosing',ranges:[{oldStart:2,oldCount:2100,newStart:2,newCount:2100}]});
  assert.throws(()=>manifest([{...entry,reviewLines:'true'}]),/reviewLines/);
  assert.throws(()=>manifest([{...entries.at(-1),reviewLines:true}]),/reviewLines/);
  assert.equal(db.read(parent).state,'held');
});

test('one owner report lists every changed input, with actual compiler tickets separated from possible writers',async t=>{
  const {api,db,files,parent,first,entries,projects,runtime,versions,spec,enqueue,original}=guardedFollow(t,true);
  const earlier=db.create({kind:'script',mask:3,who:'sampler',token,version:null});
  const retired=entries.at(-1).path;
  entries.push({side:'right',path:retired,absent:true});
  const child=enqueue();
  const compiler=(id,side)=>db.child(id,null,{side,phase:'succeeded'});
  for(const side of ['left','right'])compiler(parent,side);
  db.complete(parent,'succeeded',{code:0,compiled:versions});
  for(const other of [first,earlier]){
    db.register(other,token);assert.ok(db.claim(other,token));db.start(other,token,null);
    if(other===first)db.requestMigration(first,'final','other');
    compiler(other,'left');
    db.complete(other,other===first?'succeeded':'failed',{code:other===first?0:1});
  }
  const left=relative=>path.join(projects.left,relative);
  const [a,b,c,d]=entries.map(e=>e.path);
  files.set(left(a),'changed source');
  files.set(left(a)+'.meta','new metadata');
  files.delete(left(b));
  files.set(left(d),'second change');
  files.set(left(retired),'obsolete');
  files.set(path.join(projects.right,retired)+'.meta','obsolete metadata');
  const stat=fs.lstatSync;
  mockLstat(t,(file,...options)=>{
    if(file===left(c))throw Error('private filesystem error');
    return stat(file,...options);
  });
  runtime.compile=runtime.execute=assert.fail;
  await api.work(db,child,token,spec,runtime);
  const row=db.read(child);
  assert.equal(row.state,'stale',row.reason);
  assert.equal(row.started,null);
  assert.match(row.reason,/6 more/);
  const [report]=api.info(db,row).protectedChanges;
  assert.equal(report.stage,'admission');
  assert.deepEqual(report.files.map(f=>[f.side,f.path,f.change]),[
    ['left',a,'modified'],['left',a+'.meta','added'],['left',b,'removed'],
    ['left',c,'unverified'],['left',d,'modified'],['left',retired,'added'],['right',retired+'.meta','added']
  ]);
  assert.deepEqual(report.compilerTickets.map(c=>[c.id,c.relation,c.sides.map(s=>s.side)]),
    [[parent,'finish',['left','right']],[first,'prior-writer',['left']],[earlier,'same-editor',['left']]]);
  assert.doesNotMatch(JSON.stringify(report),/private filesystem|changed source|new metadata|[a-f0-9]{64}/);
  assert.equal(api.info(db,row,false).protectedChanges,undefined);
  assert.equal(api.info(db,{...row,owner:'another'}).protectedChanges,undefined);
  // Neither subsequent filesystem edits nor history eviction can alter the receipt.
  files.set(left(a),original);
  db.sql('DELETE FROM jobs WHERE id=?').run(first);
  assert.deepEqual(api.info(db,row).protectedChanges,[report]);
  db.sql('UPDATE jobs SET owner=? WHERE id=?').run('another',child);
  assert.equal(db.protectedChanges(child),undefined);
  db.sql('DELETE FROM jobs WHERE id=?').run(child);
  assert.equal(db.sql('SELECT count(*) AS n FROM verification_changes').get().n,0);
});

for(const generic of [false,true])test('failed early release retains all detected changes even if restored before exit: '+generic,async t=>{
  const {api,db,runtime,parent,first,files,versions,spec,enqueue,projects,entries,original}=guardedFollow(t,true);
  const id=enqueue();
  db.cancel(first,'other');
  db.complete(parent,'succeeded',{code:0,compiled:versions});
  const inspect=runtime.inspectEditors;
  runtime.inspectEditors=async mask=>(await inspect(mask)).map(s=>({...s,scene:s.side+'.unity',dirty:false}));
  const revision=runtime.revision;
  runtime.execute=async(_,ticket,proof,child)=>{
    child(process.pid);
    const source=path.join(projects.left,entries[0].path),meta=source+'.meta';
    files.set(source,'temporary change');files.set(meta,'metadata');
    if(generic)runtime.revision=()=>stamp('z');
    await assert.rejects(api.releaseEditor('right',db,ticket,proof,runtime),/before .*release/);
    assert.equal(db.read(id).mask,3);
    files.set(source,original);files.delete(meta);
    runtime.revision=revision;
    child(null);
    return {code:0};
  };
  await api.work(db,id,token,{...spec,release:'right'},runtime);
  const row=db.read(id),reports=api.info(db,row).protectedChanges;
  assert.equal(row.state,'stale',row.reason);
  assert.equal(reports.length,1);
  assert.equal(reports[0].stage,'release');
  assert.deepEqual(reports[0].files.map(item=>item.path),[entries[0].path,entries[0].path+'.meta']);
});

test('a long protected change list survives both output limits without persisting copies of paths',async t=>{
  const {api,db,files,entries,parent,first,projects,runtime,versions,spec,enqueue,original}=guardedFollow(t,true);
  entries.length=0;
  const names=Array.from({length:260},(_,i)=>'Assets/Common/'+('LongSegment'.repeat(9))+i+'.cs');
  for(const relative of names){
    files.set(path.join(projects.left,relative),original);
    entries.push({side:'left',path:relative});
  }
  const child=enqueue();
  db.complete(parent,'succeeded',{code:0,compiled:versions});
  db.cancel(first,'other');
  for(const relative of names){
    const file=path.join(projects.left,relative);
    files.set(file,'new content');files.set(file+'.meta','added');
  }
  await api.work(db,child,token,spec,runtime);
  const row=db.read(child),[report]=api.info(db,row).protectedChanges;
  assert.equal(row.state,'stale');
  assert.ok(row.reason.length<=1200);
  assert.equal(report.files.length,520);
  assert.ok(Buffer.byteLength(JSON.stringify(report.files))>65536);
  assert.equal(report.files.at(-1).path,names.at(-1)+'.meta');
  assert.doesNotMatch(db.sql('SELECT items FROM verification_changes WHERE id=?').get(child).items,/Assets|LongSegment/);
});

test('a directory sidecar is queried literally in the parent repo, even at a submodule root',async t=>{
  const {db,projects}=fixture(t,true);
  const root=projects.left,folder='Assets/Common',sub=path.join(root,folder);
  const stat=fs.lstatSync;
  let linked=false,removed=false;
  mockLstat(t,(file,opts)=>{
    if(file===path.join(root,'.git')||file===path.join(sub,'.git'))return {isDirectory:()=>true};
    if(file===sub)return removed?undefined:{isDirectory:()=>true,isFile:()=>false,isSymbolicLink:()=>linked};
    if(file===sub+'.meta')return {isFile:()=>true,isSymbolicLink:()=>false};
    return stat(file,opts);
  });
  const args=['check','left',folder+'.meta'];
  let calls=0;
  const run=async(command,argv,{cwd})=>{
    calls++;
    assert.equal(cwd,root);
    assert.deepEqual(argv.slice(argv.indexOf('--')+1),[folder+'.meta']);
    return {stdout:' M '+folder+'.meta\0'};
  };
  await fileCommand(db,projects,'author',['claim','left',folder+'.meta']);
  const check=()=>fileCommand(db,projects,'author',args,{run});
  for(removed of [false,true]){
    const report=await check();
    assert.deepEqual(report.conflicts,[]);
    assert.deepEqual(report.files[0].changes,[{path:folder+'.meta',xy:' M'}]);
  }
  removed=false;linked=true;
  assert.equal((await check()).conflicts[0].reason,'git-unavailable');
  assert.equal(calls,2);
});

test('a standalone deleted source sidecar needs an explicit hash-only assertion',t=>{
  const {manifest,entries,files,projects}=guardedFollow(t);
  const source={side:'left',path:'Assets/Retired.cs',absent:true};
  const meta={...source,path:source.path+'.meta'};
  assert.throws(()=>manifest([source,meta]),/\.meta.*"hashOnly":true.*"absent":true/);
  assert.throws(()=>manifest([source,{side:'right',path:'Assets/Keep.cs.meta'}]),/hashOnly.*sha256/);
  assert.throws(()=>manifest([source,{...meta,path:'Assets/../bad.cs.meta'}]),/Expected an Assets-relative/);
  assert.throws(()=>manifest([source,{...meta,path:'Assets/Bad.meta.meta'}]),/Expected an Assets-relative/);
  const ordinary=manifest([source]);
  const explicit=manifest([entries[0],{...meta,hashOnly:true}]);
  const check=guard=>manifestIssue(projects,{left:1,right:2},3,guard,[]);
  assert.equal(check(ordinary),'');
  assert.equal(check(explicit),'');
  files.set(path.join(projects.left,meta.path),'guid: unexpected');
  assert.match(check(ordinary),/Protected metadata changed/);
  assert.match(check(explicit),/Retired.cs.meta/);
  assert.throws(()=>manifest([source,{...meta,hashOnly:true}]),/did not match/);
});

test('supplementary hash-only assets protect exact leaves without expanding scope or replacing the source guard',t=>{
  const {manifest,entries,projects,files}=guardedFollow(t);
  const primary=entries[0],side='right';
  const asset='Assets/Group/Thing.asset',folder='Assets/Group.meta',retired='Assets/Removed.hlsl';
  const target=file=>path.join(projects.right,file);
  const content='asset or metadata',sha256=createHash('sha256').update(content).digest('hex');
  const hashOnly=true;
  const items=[asset,asset+'.meta',folder,'Assets/Part.shader','Assets/Include.hlsl'].map(path=>{
    files.set(target(path),content);
    return {side,path,hashOnly,sha256};
  });
  items.push({side,path:retired,hashOnly,absent:true},{side,path:retired+'.meta',hashOnly,absent:true});
  const guard=manifest([primary,...items]);
  assert.equal(guard.mask,1);
  assert.equal(guard.versions.right,undefined);
  const check=(list,mask=3)=>manifestIssue(projects,{left:1,right:2},mask,guard,list);
  files.set(target(folder+'.meta'),'not bound');
  assert.equal(check([]),'');
  for(const entry of items)files.set(target(entry.path),'modified');
  assert.equal(check([],1),'');
  const changes=[];
  assert.match(check(changes),/Thing\.asset/);
  assert.deepEqual(changes.map(c=>[guard.files[c.index].path,c.change,c.metadata]),
    items.map(e=>[e.path,e.absent?'added':'modified',false]));
  for(const invalid of [{side,path:asset,hashOnly},{side,path:asset,hashOnly,sha256,reviewLines:true},
      {side,path:'Assets/../bad.asset',hashOnly,absent:true},{side,path:'Assets/Foo.meta.meta',hashOnly,absent:true},
      {side,path:'Assets/Bad.dll',hashOnly,absent:true},{side,path:'Assets/Bad.cs',hashOnly,absent:true},
      {side,path:asset,hashOnly,sha256},{side,path:asset,hashOnly,absent:true},{side,path:asset,sha256}])
    assert.throws(()=>manifest([primary,invalid]));
  assert.throws(()=>manifest([{side:'left',path:'Assets/Old.asset',hashOnly,absent:true}]),/at least one source/);
});

test('one migration can bind 19 source paths and 77 supplemental asset and folder conditions together',t=>{
  const {manifest,entries,files,projects}=guardedFollow(t);
  const conditions=entries.slice(0,19),hashOnly=true;
  for(let i=0;i<77;i++){
    const side=i%2?'left':'right',relative='Assets/Group'+i+['.meta','.asset','.hlsl','.shader','.asset.meta'][i%5];
    const bytes='fixture '+i,sha256=createHash('sha256').update(bytes).digest('hex');
    if(i%3===0)conditions.push({side,path:relative,hashOnly,absent:true});
    else{
      files.set(path.join(projects[side],relative),bytes);
      conditions.push({side,path:relative,hashOnly,sha256});
    }
  }
  const guard=manifest(conditions),changes=[];
  assert.equal(guard.files.length,96);
  assert.equal(guard.mask,1);
  assert.equal(manifestIssue(projects,{left:1,right:2},3,guard),'');
  for(const condition of conditions.slice(19))files.set(path.join(projects[condition.side],condition.path),'unexpected');
  assert.match(manifestIssue(projects,{left:1,right:2},3,guard,changes),/76 more/);
  assert.equal(changes.length,77);
  assert.deepEqual(changes.map(c=>guard.files[c.index].path),conditions.slice(19).map(c=>c.path));
});

for(const at of ['admission','before-test','restore'])
test('a changed hash-only asset rejects a protected follower at '+at,async t=>{
  const {api,db,runtime,parent,first,files,entries,versions,spec,enqueue,projects}=guardedFollow(t,false);
  const file='Assets/Visual.asset',absolute=path.join(projects.left,file);
  const sha256=createHash('sha256').update('asset').digest('hex');
  files.set(absolute,'asset');
  entries.push({side:'left',path:file,hashOnly:true,sha256});
  const id=enqueue();
  db.complete(parent,'succeeded',{code:0,compiled:versions});
  db.register(first,token);db.claim(first,token);db.start(first,token,null);
  db.requestMigration(first,'final','other');
  db.complete(first,'succeeded',{code:0,compiled:versions});
  let tests=0,compiles=0;
  const touch=stage=>{if(stage===at)files.set(absolute,'changed');};
  touch('admission');
  runtime.compile=async()=>{compiles++;touch('before-test');return {code:0,output:'ok'};};
  runtime.execute=async()=>{tests++;touch('restore');return {code:0};};
  await api.work(db,id,token,spec,runtime);
  const row=db.read(id),[report]=api.info(db,row).protectedChanges;
  assert.equal(row.state,'stale',row.reason);
  assert.equal(report.stage,at);
  assert.deepEqual(report.files,[{side:'left',path:file,change:'modified'}]);
  assert.equal(compiles,at==='admission'?0:1);
  assert.equal(tests,at==='restore'?1:0);
});

test('a paired final compile binds all 514 protected paths including both retired sources',async t=>{
  const {db,files,entries,projects,manifest,enqueue,original}=guardedFollow(t,true);
  entries.length=0;
  for(const side of Object.keys(projects)){
    for(let i=0;i<256;i++){
      const relative='Assets/Common/Source'+i+'.cs',file=path.join(projects[side],relative);
      files.set(file,original);
      files.set(file+'.meta','guid: '+i);
      entries.push({side,path:relative});
    }
    entries.push({side,path:'Assets/Common/Retired.cs',absent:true});
  }
  const body=Buffer.from(JSON.stringify(entries));
  assert.equal((await readManifest([body])).length,514);
  const child=enqueue(),link=db.verification(child,true);
  assert.equal(link.files,514);
  assert.equal(link.guard.files.length,514);
  const check=()=>manifestIssue(projects,{left:1,right:2},3,link.guard);
  assert.equal(check(),'');
  for(const side of Object.keys(projects)){
    for(const suffix of ['','.meta']){
      const name=path.join(projects[side],'Assets/Common/Retired.cs'+suffix);
      files.set(name,'restored');
      assert.match(check(),new RegExp(side+'/Assets/Common/Retired'));
      files.delete(name);
    }
  }
  assert.throws(()=>manifest(Array(2049).fill(entries[0])),/2048/);
  const long=Array.from({length:1000},(_,i)=>({side:'left',path:'Assets/'+('X'.repeat(240))+i+'.cs',absent:true}));
  assert.throws(()=>manifest(long),/inventory exceeds 256 KiB/);
  assert.throws(()=>manifest([{...entries[0],path:'Assets/'+('x'.repeat(512))+'.cs'}]),/Assets-relative/);
});

test('a paired test with one recompiled side reports its exact-only side and affected earlier writer immediately',t=>{
  const {api,db,projects,parent,spec,entries,versions}=guardedFollow(t,true);
  const before=db.create({kind:'edit',mask:3,who:'other-pair',token,version:null});
  const manifest=[...entries,{side:'right',path:'Assets/A.cs'}];
  const guard=captureManifest(projects,{left:1,right:2},3,1,manifest,side=>versions[side]);
  const child=follow(db,{...spec,guard,finishWith:parent});
  const after=api.info(db,db.read(child)).after;
  assert.equal(after.editors,'both');
  assert.equal(after.latestEditors,'left');
  assert.equal(after.exactEditors,'right');
  assert.deepEqual(after.exactWriters,[db.read(before).seq]);
  assert.match(after.warning,/Exact only on right.*possible writers #3.*--require-all/);
});

test('a hash-only match on a compiled side preserves the admission refusal and both digest categories',async t=>{
  const {api,db,projects,runtime,parent,first,spec,entries,versions}=guardedFollow(t);
  const manifest=[...entries,{side:'right',path:'Assets/Deleted.shader',hashOnly:true,absent:true}];
  const guard=captureManifest(projects,{left:1,right:2},3,3,manifest,side=>versions[side]);
  const request={...spec,build:3},child=follow(db,{...request,guard});
  db.cancel(first,'other');
  db.complete(parent,'succeeded',{code:0,compiled:versions});
  versions.right=stamp('e','c');
  await api.work(db,child,token,request,runtime);
  const row=db.read(child),info=api.info(db,row);
  assert.equal(row.state,'stale',row.reason);
  assert.match(row.reason,/No protected source on right.*hashOnly/);
  assert.equal(info.inputChanges.scope.decision,'missing-protected-source');
  assert.deepEqual(info.inputChanges.categories,['metadata','sources']);
  assert.equal(info.protectedChanges,undefined);
  assert.equal(row.started,null);
});

test('strict latest refuses partial compilation or protection before finish and accepts explicit full coverage',t=>{
  const {api,db,projects,parent,spec,entries,versions,manifest}=guardedFollow(t,true);
  const file=path.join(projects.left,'Tools','Suite.mjs');
  t.mock.method(fs,'realpathSync',file=>file);
  const parse=scope=>api.dispatchSpec('verify',[scope,'--follow-latest',parent,'--require-all','script',file]);
  assert.throws(()=>parse('left'),/full test/);
  const task=parse('both');
  assert.equal(task.requireAll,true);
  assert.equal(task.build,3);
  const submit=guard=>follow(db,{...spec,...task,guard,finishWith:parent});
  assert.throws(()=>submit(manifest(entries)),/protected sources/);
  assert.equal(db.read(parent).state,'held');
  const items=[...entries,{side:'right',path:'Assets/A.cs'}];
  const guard=captureManifest(projects,{left:1,right:2},3,3,items,side=>versions[side]);
  const child=submit(guard);
  assert.equal(db.read(parent).state,'finishing');
  const after=api.info(db,db.read(child)).after;
  assert.equal(after.latestEditors,'both');
  assert.equal(after.exactEditors,undefined);
  assert.doesNotMatch(after.warning,/Exact only/);
});

test('protected verification requires explicit ownership, matching paths and a still-finishing ticket',async t=>{
  const {api,db,files,entries,target,parent,manifest,versions,spec,enqueue,projects}=guardedFollow(t);
  const e=entries[0],guard=manifest(entries);
  for(const items of [[],[e,e],[{...e,side:'right'}],[{...e,side:'unknown'}],[{...e,side:['left']}],
      [{...e,path:'Assets/../A.cs'}],[{...e,path:'Assets/a.cs:bad.cs'}],[{...e,path:'Assets/a.prefab'}],
      [{...e,sha256:'0'.repeat(64)}],[{...e,absent:true}],[{...e,missing:true}]])
    assert.throws(()=>manifest(items));
  assert.throws(()=>follow(db,{...spec,guard},'stranger'),/specified active finish/);
  assert.throws(()=>follow(db,spec),/manifest/);
  assert.throws(()=>follow(db,{...spec,guard,latest:'different'}),/specified active finish/);
  const utf8=Buffer.from('\uFEFF'+JSON.stringify(entries));
  assert.deepEqual(await readManifest([utf8]),entries);
  await assert.rejects(readManifest([Buffer.from([255])]),/UTF-8/);
  await assert.rejects(readManifest([Buffer.alloc(256*1024+1)]),/KiB/);
  files.delete(target);
  const deleted=manifest([{...entries.at(-1),absent:true}]);
  files.set(target,'restored');
  assert.match(manifestIssue(projects,{left:1,right:2},3,deleted),/Source54.cs/);
  assert.equal(manifestIssue(projects,{left:1,right:2},2,deleted),'');
  assert.throws(()=>api.dispatchSpec('verify',['left','--follow-latest','missing','script']),/finish id/);
  db.complete(parent,'succeeded',{code:0,compiled:versions});
  assert.throws(()=>enqueue(),/specified active finish/);
  fs.lstatSync.mock.mockImplementationOnce(()=>({isSymbolicLink:()=>true}));
  assert.throws(()=>manifest([e]),/Linked/);
});

test('combined reservation rolls back a failed insert, including the checkpoint result, and cannot retry a closed batch',t=>{
  const {api,db,create}=fixture(t,true);
  const id=create('migration'),submit=()=>follow(db,{...followSpec,finishWith:id});
  db.register(id,token);db.claim(id,token);db.start(id,token,null);
  db.requestMigration(id,'checkpoint');
  assert.throws(submit,/held exclusive edit/);
  db.child(id,null,{side:'left',phase:'failed',diagnostics:{messages:['expected error']}});
  db.resumeMigration(id,token,{code:1,output:'original',reason:'repair'});
  // Compare both views at the same instant, including the live hold clock.
  const at=Date.now();
  t.mock.method(Date,'now',()=>at);
  const initial=api.info(db,db.read(id));
  db.db.exec("CREATE TRIGGER reject_link BEFORE INSERT ON verification_links BEGIN SELECT RAISE(ABORT,'failed insert'); END");
  assert.throws(submit,/failed insert/);
  assert.deepEqual(api.info(db,db.read(id)),initial);
  assert.equal(db.result(id).output,'original');
  assert.equal(db.list().length,1);
  db.db.exec('DROP TRIGGER reject_link');
  const child=submit();
  assert.equal(api.info(db,db.read(child)).after.mode,'exact');
  assert.equal(api.info(db,db.read(id)).compilers[0].diagnostics,undefined);
  db.complete(id,'succeeded',{code:0,compiled:{left:stamp(),right:stamp()}});
  assert.throws(submit,/held exclusive edit/);
  assert.equal(db.list().length,2);
  assert.equal(db.verification(child).versions.left,stamp());
});

test('combined finish requires one own held batch, valid scope, a test and queue capacity',t=>{
  const {db}=fixture(t,true);
  const id=db.create({kind:'edit',mask:1,token,version:null});
  const submit=(args={},who)=>follow(db,{...followSpec,finishWith:id,...args},who);
  assert.throws(submit,/held exclusive edit/);
  db.register(id,token);db.claim(id,token);db.start(id,token,null);
  assert.throws(()=>submit({},'other'),/another conversation/);
  assert.throws(()=>submit({mask:2,build:2}),/held exclusive edit/);
  assert.throws(()=>submit({latest:id}),/manifest/);
  assert.throws(()=>submit({test:false}),/verification/);
  const write=db.create({kind:'write',mask:2,token,version:null});
  assert.throws(()=>submit({finishWith:write}),/held exclusive edit/);
  assert.throws(submit,/exactly one/);
  assert.equal(db.read(write).state,'held');
  db.releaseWrite(write);
  for(let i=0;i<15;i++)db.create({kind:'compile',mask:1,who:'other',token,version:null});
  assert.throws(submit,/Queue is full/);
  assert.equal(db.read(id).state,'held');
  assert.equal(db.read(id).requested,null);
  assert.equal(db.list().filter(j=>!j.finished).length,16);
});

for(const state of ['held','review'])test('protected verification cannot outlive an unsuccessful finish: '+state,t=>{
  const {db,parent,enqueue}=guardedFollow(t,state==='held');
  const child=enqueue();
  if(state==='held')db.resumeMigration(parent,token,{code:1,output:'',reason:'repair'});
  else db.complete(parent,'review',{reason:'restore unknown'});
  assert.equal(db.read(child).state,'stale');
  assert.equal(db.read(parent).state,state);
  assert.equal(db.read(child).started,null);
});

function compileBatch(t,kind='edit'){
  const f=patchFixture(t);
  const {db,api,runtime,files,edits,plan}=f;
  const parent=db.create({kind,token,mask:3,version:null});
  const jobs=[],read=db.mine.bind(db),compiled=[];
  // Model distinct ticket owners with a shared in-memory queue.
  t.mock.method(db,'mine',(id,who)=>read(id,who??jobs.find(p=>p.id===id)?.who??api.owner));
  function queue(items=edits){
    const who='writer-'+jobs.length,proof='proof-'+who;
    const id=db.create({kind:'patch',mask:3,who,token:proof,version:plan(items).version});
    db.sql('UPDATE jobs SET created=created-1000 WHERE id=?').run(id);
    const job={who,id,proof,bytes:Buffer.from(JSON.stringify(items))};
    jobs.push(job);
    return job;
  }
  const publish=p=>api.work(db,p.id,p.proof,{kind:'patch',mask:3,bytes:p.bytes},{...runtime,pause:async()=>flush()});
  const refresh=runtime.refreshState;
  runtime.refreshState=async mask=>{
    // Let the queued workers acknowledge while the mandatory read is in flight.
    await flush();await flush();
    return refresh(mask);
  };
  runtime.revision=spec=>spec.ordinaryBoundary?stamp('a',db.read(parent).state==='checking'?'b':'c'):
    spec.kind==='edit'?null:JSON.stringify([...files.values()]);
  runtime.pause=async()=>{
    if(db.read(parent).state==='held')db.finishEdit(parent,true);
    await flush();
  };
  runtime.execute=runtime.compile=async()=>{
    compiled.push([...files.values()]);
    return {code:0,output:'combined'};
  };
  const run=options=>api.work(db,parent,token,{kind,mask:3,...options},runtime);
  return {...f,queue,publish,run,parent,compiled};
}

for(const kind of ['compile','edit'])test('batch '+kind+' publishes only consecutive matching patches before binding the test inputs',async t=>{
  const {api,db,files,original,edits,queue,publish,run,compiled,parent,create}=compileBatch(t,kind);
  for(const file of [...files.keys()])files.set(file.replace('A.cs','C.cs'),original.replace('class A','class C'));
  const a=queue(),conflict=queue(),b=queue(edits.map(edit=>({...edit,path:'Assets/C.cs',find:'class C',replace:'class D'})));
  const test=create('script','tester'),later=queue();
  db.register(test,token);db.register(later.id,later.proof);
  await Promise.all([publish(a),publish(conflict),publish(b),run()]);
  assert.equal(db.read(parent).state,'succeeded',db.read(parent).reason);
  assert.equal(db.read(a.id).state,'succeeded');
  assert.equal(db.read(b.id).state,'succeeded');
  assert.equal(db.read(conflict.id).state,'stale');
  assert.equal(db.read(later.id).state,'queued');
  assert.equal(db.patchInvitation(later.id),undefined);
  assert.deepEqual(compiled,[[...files.values()]]);
  assert.deepEqual(compiled[0].map(s=>s.match(/class (.)/)[1]),['B','B','D','D']);
  if(kind==='compile')assert.equal(db.read(parent).version,JSON.stringify(compiled[0]));
  assert.deepEqual(api.info(db,db.read(parent)).patches.map(p=>p.id),[a.id,b.id]);
  assert.equal(api.info(db,db.read(a.id)).compileTicket.id,parent);
  assert.equal(db.claim(later.id,later.proof),false);
  assert.equal(db.claim(test,token),true);
});

test('a protected edit keeps a waiting patch after its pinned compile and before its verification',async t=>{
  const {api,db,queue,run,compiled,runtime,parent,original,projects}=compileBatch(t);
  const patch=queue();
  db.register(patch.id,patch.proof);
  let child;
  runtime.pause=async()=>{
    assert.equal(db.read(parent).state,'held');
    const guard=captureManifest(projects,{left:1,right:2},3,1,[{side:'left',path:'Assets/A.cs'}],()=>runtime.revision({kind:'compile'}));
    child=follow(db,{...followSpec,latest:parent,finishWith:parent,guard});
    assert.equal(db.read(parent).requested,'compile');
    assert.equal(db.claim(patch.id,patch.proof),false);
    assert.deepEqual(db.invitePatches(parent,token),[]);
  };
  await run();
  assert.equal(db.read(parent).state,'succeeded',db.read(parent).reason);
  assert.deepEqual(compiled,[[original,original]]);
  assert.equal(api.info(db,db.read(child)).after.bound,true);
  assert.equal(db.blocker(db.read(child)).id,patch.id);
  assert.equal(db.claim(patch.id,patch.proof),true);
});

test('batch publication I/O failure holds the patch for review and cannot start a compiler or a successor',async t=>{
  const {db,queue,publish,run,parent,compiled,files,original}=compileBatch(t);
  const p=queue(),rename=fs.renameSync;
  let writes=0;
  t.mock.method(fs,'renameSync',(from,to)=>{
    if(writes++)throw Error('Partial publication.');
    rename(from,to);
  });
  const next=db.create({kind:'script',who:'tester',mask:1,token,version:null});
  db.register(next,token);
  await Promise.all([publish(p),run()]);
  assert.equal(db.read(p.id).state,'review');
  assert.equal(db.read(parent).state,'failed');
  assert.match(db.read(parent).reason,/not dispatched/);
  assert.equal(compiled.length,0);
  assert.equal(db.claim(next,token),false);
  assert.deepEqual([...files.values()],[original.replace('class A','class B'),original]);
});

for(const mode of ['paused','late','cancel','manual','isolated','not queued before edit','older test'])
test('batch never dispatches a patch outside the publication window: '+mode,async t=>{
  const {db,api,queue,run,parent,compiled,runtime,files,original,create}=compileBatch(t);
  if(mode==='older test')create('script','tester');
  const p=queue();
  db.register(p.id,p.proof);
  if(mode==='not queued before edit')db.sql('UPDATE jobs SET created=created+60000 WHERE id=?').run(p.id);
  let now=0,offers=0;
  runtime.now=()=>now;
  runtime.refreshState=async()=>{
    offers++;
    assert.equal(db.patchInvitation(p.id).parent,parent);
    if(mode!=='paused')assert.equal(db.acknowledgePatch(p.id,p.proof,parent),true);
    if(mode==='cancel')db.cancel(p.id,p.who);
    if(mode==='manual')throw Error('Manual refresh off');
    return ['left','right'].map(side=>({...state,side}));
  };
  runtime.pause=async ms=>{
    if(db.read(parent).state==='held'){db.finishEdit(parent,true);return;}
    now+=ms;
    assert.ok(now<500);
  };
  const task=api.dispatchSpec('edit',mode==='isolated'?['both','--isolated']:['both']);
  await run(task);
  assert.equal(db.read(parent).state,'succeeded',db.read(parent).reason);
  assert.equal(offers,['isolated','not queued before edit','older test'].includes(mode)?0:1);
  assert.equal(db.patchInvitation(p.id),undefined);
  assert.equal(db.joinPatch(p.id,p.proof,parent,db.read(p.id).version),false);
  assert.deepEqual(compiled,[[original,original]]);
  assert.deepEqual([...files.values()],compiled[0]);
  assert.equal(db.read(p.id).state,mode==='cancel'?'cancelled':'queued');
  assert.equal(now>0,mode==='late');
});

test('batch handoff cannot cross migration, test, scope, proof or cancellation boundaries',t=>{
  for(const kind of ['migration','script','edit','compile']){
    const {db,create}=fixture(t,true);
    const parent=create(kind);
    db.register(parent,token);db.claim(parent,token);db.seal(parent,token);db.start(parent,token,null);
    const add=mask=>db.create({kind:'patch',who:'writer',token,mask,version:'original'});
    const first=add(3),single=add(1),later=add(3);
    for(const p of [first,single,later])db.register(p,token);
    if(kind==='migration'){
      for(const stage of ['checkpoint','final']){
        db.requestMigration(parent,stage);
        assert.deepEqual(db.invitePatches(parent,token),[]);
        db.resumeMigration(parent,token,{output:'',reason:'',code:1});
      }
      continue;
    }
    if(kind==='script'){assert.deepEqual(db.invitePatches(parent,token),[]);continue;}
    if(kind==='edit'){
      db.sql('UPDATE jobs SET created=created-1000 WHERE kind=?').run('patch');
      assert.deepEqual(db.invitePatches(parent,token),[]);
      db.finishEdit(parent,true);
    }
    assert.deepEqual(db.invitePatches(parent,'wrong'),[]);
    assert.deepEqual(db.invitePatches(parent,token),[first]);
    assert.equal(db.acknowledgePatch(first,'wrong',parent),false);
    assert.equal(db.acknowledgePatch(first,token,parent),true);
    assert.equal(db.grantPatch(parent,token,first),true);
    assert.equal(db.joinPatch(first,token,parent,'wrong'),false);
    assert.equal(db.joinPatch(first,'wrong',parent,'original'),false);
    db.cancel(first,'writer');
    assert.equal(db.joinPatch(first,token,parent,'original'),false);
    assert.equal(db.read(later).state,'queued');
  }
});

test('batch distinguishes ordinary Assets edits from changed plugins, imports and source layout',t=>{
  const root=path.resolve('boundary-fixture');
  const changed=new Set();
  const names=['Existing.cs','Shader.hlsl','Game.dll','Shader.bytes','A.asset','A.asset.meta','Plugin.asmdef'];
  mockLstat(t,file=>({isSymbolicLink:()=>false,isFile:()=>true,size:3n,ino:4n,ctimeNs:changed.has(file)?13n:12n,mtimeNs:12n}));
  t.mock.method(fs,'opendirSync',dir=>{
    const entries=path.basename(dir)==='Assets'?[...names]:['Config.cs'];
    return {closeSync(){},readSync:()=>entries.length?{name:entries.shift(),isSymbolicLink:()=>false,isDirectory:()=>false}:null};
  });
  const capture=()=>inputRevision([root],{ordinaryBoundary:true}).split('.');
  const [original,sources]=capture();
  for(const relative of ['Assets/Existing.cs','Assets/Shader.hlsl']){
    changed.add(path.join(root,relative));
    assert.equal(capture()[0],original);
    assert.notEqual(capture()[1],sources);
  }
  for(const relative of [...names.slice(2).map(name=>'Assets/'+name),'Packages/Config.cs','ProjectSettings/Config.cs']){
    const file=path.join(root,relative);
    changed.add(file);assert.notEqual(capture()[0],original,relative);changed.delete(file);
  }
  names.push('New.cs');
  assert.notEqual(capture()[0],original);
});

for(const mode of ['product','mixed','unchanged','unreadable'])test('batch keeps an exclusive '+mode+' publication isolated',async t=>{
  const {db,runtime,queue,run,parent,compiled,original}=compileBatch(t);
  const p=queue();
  db.register(p.id,p.proof);
  let reads=0,invitations=0;
  runtime.revision=spec=>{
    if(!spec.ordinaryBoundary)return null;
    if(++reads===1)return stamp();
    if(mode==='unreadable')throw Error('Unconfirmed inventory');
    return stamp(mode==='unchanged'?'a':'d',mode==='mixed'?'c':'b');
  };
  runtime.refreshState=async()=>{invitations++;return [];};
  await run();
  assert.equal(invitations,0);
  assert.equal(reads,2);
  assert.deepEqual(compiled,[[original,original]]);
  assert.equal(db.read(parent).state,'succeeded');
  assert.equal(db.read(p.id).state,'queued');
});

test('batch caught a compiler failure after successful publication without treating it as a passing verification',async t=>{
  const {db,queue,publish,run,parent,runtime,files}=compileBatch(t);
  const p=queue(),pause=runtime.pause;
  let next;
  runtime.pause=async ms=>{
    await pause(ms);
    if(!next&&db.read(parent).state==='finishing')next=follow(db);
  };
  runtime.compile=async()=>({code:1,reason:'compile failed',output:'CS1002'});
  await Promise.all([publish(p),run()]);
  assert.equal(db.read(parent).state,'failed');
  assert.equal(db.read(p.id).state,'succeeded');
  assert.equal(db.patchBatch(p.id).compileTicket.state,'failed');
  assert.ok([...files.values()].every(s=>s.includes('class B')));
  assert.equal(db.read(next).state,'stale');
});

test('batch revocation during preflight is final, but publication which won the race stays protected',t=>{
  for(const published of [false,true]){
    const {db,create}=fixture(t,true);
    const host=create('compile'),patch=create('patch','writer'),test=create('script','tester');
    db.register(host,token);db.register(patch,token);db.register(test,token);
    db.claim(host,token);db.seal(host,token);db.start(host,token,'before');
    db.sql("UPDATE jobs SET version='source' WHERE id=?").run(patch);
    db.invitePatches(host,token);
    db.acknowledgePatch(patch,token,host);
    assert.equal(db.grantPatch(host,token,patch),true);
    if(published)assert.ok(db.joinPatch(patch,token,host,'source'));
    db.closeInvitations(host);
    assert.equal(db.joinPatch(patch,token,host,'source'),false);
    assert.equal(db.read(patch).state,published?'running':'queued');
    if(published){
      assert.throws(()=>db.cancel(patch,'writer'),/Cancellation/);
      db.complete(host,'failed');
      assert.equal(db.claim(test,token),false);
      assert.equal(db.writeBlocker(3).id,patch);
      db.reap(()=>false);
      assert.equal(db.read(patch).state,'review');
    }
  }
});

function directTools(t){
  const files=new Map(),f=fixture(t,true,{},files);
  const {db,projects}=f,read=fs.readFileSync;
  const relative='Tools/Review/Check.mjs',other='Tools/Review/Prepare.ps1';
  const file=path.join(projects.left,relative);
  const text='private input\r\nsecond\r\nthird\r\nfourth';
  for(const role of Object.values(projects))for(const name of [relative,other])files.set(path.join(role,name),text);
  t.mock.method(fs,'readFileSync',(p,...args)=>{
    if(!files.has(p))return read(p,...args);
    assert.equal(db.db.isTransaction,false);
    return Buffer.from(files.get(p));
  });
  let clock=Date.now();
  const command=(who,...args)=>fileCommand(db,projects,who,args,{now:()=>clock});
  const plan=(who,lines,which=relative)=>command(who,'plan','left',which,lines,'--tag','test');
  const check=(who,side='left')=>command(who,'check',side,relative,other);
  return {...f,relative,other,file,files,command,plan,check,tick:ms=>{clock+=ms;}};
}

function guardedTools(t){
  const input=directTools(t),{api,db,projects,file,files,relative}=input;
  const hash=createHash('sha256').update(files.get(file)).digest('hex');
  const acquire=['files','guard-entry','left',relative,hash];
  const output=[],warnings=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  t.mock.method(console,'error',s=>warnings.push(s));
  const reap=t.mock.method(db,'reap',()=>{});
  const call=async(args,code=0)=>{
    const before=reap.mock.callCount();
    assert.equal(await api.main(args,db),code);
    if(args[0]!=='status')assert.equal(reap.mock.callCount(),before);
    return output.at(-1);
  };
  const make=(who,opts={})=>{
    const id=db.create({kind:'script',test:true,mask:3,file,token,version:hash,who,args:['private-args'],...opts});
    assert.ok(db.register(id,token));
    return id;
  };
  const guard=(pause,seconds='10')=>guardEntry(db,projects,api.owner,{side:'left',path:relative},[hash,seconds],pause);
  return {...input,call,make,guard,warnings,acquire,hash};
}

test('files guard-entry refuses an in-flight entry from admission through restore and review, including our own',async t=>{
  const {api,db,make,call,acquire,relative,warnings}=guardedTools(t);
  const id=make(api.owner);
  assert.ok(db.claim(id,token));
  for(const state of ['checking','running','review']){
    if(state==='running')assert.ok(db.start(id,token,stamp()));
    if(state==='review')db.sql("UPDATE jobs SET state='review' WHERE id=?").run(id);
    const prior=JSON.stringify(db.list());
    const result=await call(acquire,3);
    assert.deepEqual(result,{granted:false,reason:'entry-in-use',blocking:[{seq:1,state}]});
    assert.equal(JSON.stringify(db.list()),prior);
    const [impact]=(await call(['files','impact','left',relative])).toolActivity;
    assert.equal(impact.inUse,true);
    assert.equal(impact.entries[0].inUse,true);
    assert.equal(impact.entries[0].impact,state==='checking'?'admission-in-progress':'may-invalidate-run');
    assert.deepEqual(impact.guardCommand,acquire.slice(0,-1).concat('<SHA256>'));
    assert.match(warnings.at(-1),/Do not save.*guard-entry/);
    assert.equal(db.sql('SELECT count(*) AS n FROM entry_guards').get().n,0);
  }
});

test('a parked but sealed test still protects its entry, while a simple waiter can yield',async t=>{
  const {db,make,call,acquire,relative}=guardedTools(t);
  const id=make('parked');
  assert.ok(db.claim(id,token)&&db.seal(id,token)&&db.park(id,token,'writer'));
  const later=make('waiting');
  const report=(await call(['files','impact','left',relative])).toolActivity[0];
  assert.deepEqual(report.entries.map(e=>[e.inUse,e.impact]),[[true,'admission-in-progress'],[false,'check-before-start']]);
  assert.deepEqual((await call(acquire,3)).blocking,[{seq:1,state:'waiting'}]);
  db.unseal(id);
  const save=await call(acquire);
  assert.ok(save.granted);
  assert.equal(db.claim(id,token),false);
  assert.equal(db.claim(later,token),false);
  assert.ok((await call(save.release)).released);
  assert.ok(db.claim(id,token));
});

test('a guard skips just this pending entry in FIFO and fences even old claim SQL, without changing queued versions',async t=>{
  const {api,db,make,call,acquire,file,relative,projects,other,hash,warnings}=guardedTools(t);
  const test=make('first'),second=make('second',{retryCases:'old'});
  const otherJob=make('third',{file:path.join(projects.left,other),mask:1});
  const otherRoot=make('fourth',{file:path.join(projects.right,relative),mask:2});
  const save=await call(acquire);
  assert.equal(save.granted,true);
  assert.equal(save.expires>Date.now(),true);
  assert.deepEqual(save.toolActivity[0].entries.map(e=>e.seq),[1,2]);
  assert.match(warnings.at(-1),/review/);
  warnToolPlans(db,file);
  assert.match(warnings.at(-1),/save window/);
  const again=await call(acquire,3);
  assert.equal(again.mine,true);
  assert.equal(again.expires,save.expires);
  assert.equal(releaseEntry(db,'different',[save.release[2]]).released,false);
  assert.equal(db.claim(test,token),false);
  assert.equal(db.sql("UPDATE jobs SET state='checking' WHERE id=? AND state='queued'").run(test).changes,0);
  assert.equal(db.claim(second,token),false);
  const visible=await call(['status',test]);
  assert.deepEqual(visible.entryGuard,{expires:save.expires});
  const list=await call(['list']);
  assert.deepEqual(list.map(j=>j.entryGuard?.expires),[save.expires,save.expires,undefined,undefined]);
  const impact=await call(['files','impact','left',relative]);
  assert.deepEqual(impact.toolActivity[0].guard,{mine:true,expires:save.expires});
  for(const report of [visible,impact])assert.ok(!JSON.stringify(report).includes(save.release[2]));
  assert.doesNotMatch(JSON.stringify([impact,warnings]),/private-args|private input|[a-f0-9]{64}/);
  for(const id of [otherJob,otherRoot])assert.ok(db.claim(id,token)&&db.start(id,token,stamp()));
  assert.ok((await call(save.release)).released);
  assert.equal((await call(save.release,3)).released,false);
  assert.equal(db.entryGuard(test),undefined);
  assert.equal(db.claim(test,token),false);
  for(const id of [otherJob,otherRoot])db.complete(id,'succeeded');
  assert.equal(db.claim(second,token),false);
  assert.ok(db.claim(test,token));
  assert.equal(db.read(test).version,hash);
  assert.equal(db.read(second).version,hash);
});

test('a lost save guard expires for existing and newly queued jobs, and an old release cannot unlock a new save',async t=>{
  const {db,make,call,acquire}=guardedTools(t);
  const old=await call(acquire);
  const id=make('other',{kind:'tool',test:false});
  assert.equal(db.claim(id,token),false);
  db.sql('UPDATE entry_guards SET expires=1').run();
  assert.equal(db.entryGuard(id),undefined);
  const current=await call(acquire);
  assert.equal((await call(old.release,3)).released,false);
  assert.equal(db.claim(id,token),false);
  db.sql('UPDATE entry_guards SET expires=1 WHERE lease=?').run(current.release[2]);
  assert.ok(db.claim(id,token));
  assert.equal((await call(acquire,3)).reason,'entry-in-use');
});

test('entry wait never holds a transaction, rechecks changed bytes after use and releases on unreadable input',async t=>{
  const {db,guard,make,call,file,files,acquire,warnings}=guardedTools(t);
  const first=make('run');
  assert.ok(db.claim(first,token)&&db.start(first,token,stamp()));
  const original=files.get(file);
  let waits=0;
  const end=bytes=>async ms=>{
    assert.equal(db.db.isTransaction,false);
    assert.equal(db.sql('SELECT count(*) AS n FROM entry_guards').get().n,0);
    assert.equal(ms,1000);
    assert.ok(++waits<=2);
    files.set(file,bytes);
    assert.ok(db.complete(waits===1?first:second,'succeeded'));
  };
  const result=await guard(end(original+'extra'));
  assert.equal(result.reason,'entry-changed');
  assert.match(warnings.at(-1),/#1 running/);
  assert.equal((await call(acquire,3)).reason,'entry-changed');
  files.set(file,original);
  const second=make('other');
  assert.ok(db.claim(second,token)&&db.start(second,token,stamp()));
  await assert.rejects(guard(end(Buffer.from([0]))),/UTF-8/);
  assert.equal(db.sql('SELECT count(*) AS n FROM entry_guards').get().n,0);
  assert.equal(waits,2);
});

test('entry wait ends on timeout or grants after release, and rejects invalid save targets and arguments',async t=>{
  const {db,api,guard,make,hash,relative}=guardedTools(t);
  for(const args of [['left','Docs/Test.mjs',hash],['both',relative,hash],['left','Tools/../Docs/Test.mjs',hash],
    ['left',relative,'bad'],['left','Tools/Test.json',hash],['left',relative,hash,'3601'],['left',relative,hash,'1','2']])
    await assert.rejects(api.main(['files','guard-entry',...args],db));
  await assert.rejects(api.main(['files','release-entry','other'],db));
  const id=make('external');
  assert.ok(db.claim(id,token));
  const clock=Date.now();
  let now=clock;
  t.mock.method(Date,'now',()=>now);
  const timeout=await guard(async ms=>{now+=ms;},'1');
  assert.equal(timeout.timeout,true);
  assert.equal(timeout.granted,false);
  assert.equal(db.read(id).state,'checking');
  const granted=await guard(async ms=>{now+=ms;assert.ok(db.complete(id,'failed',{},['checking']));});
  assert.equal(granted.granted,true);
  assert.ok(db.entryGuard(make('new')));
});

test('tool plans report overlaps only on the same working bytes without granting any ownership',async t=>{
  const {plan,command,check,db,file,files,other,relative,tick}=directTools(t);
  await plan('first','1-2,4');
  const second=await plan('second','2-3');
  const [info]=second.toolActivity;
  assert.deepEqual(info.plans.find(p=>!p.mine).overlapWithMine,[[2,2]]);
  assert.equal(second.approval,false);
  assert.equal(second.editorTicket,false);
  assert.equal(second.registration,false);
  await plan('third','4',other);
  assert.equal((await check('first','right')).toolActivity,undefined);
  const result=await check('first');
  assert.equal(result.toolActivity.length,2);
  assert.equal(result.conflicts.length,0);
  assert.equal((await plan('first','1,4')).toolActivity[0].plans.length,2);
  assert.deepEqual((await check('second')).toolActivity[0].plans.find(p=>!p.mine).overlapWithMine,[]);
  files.set(file,'extra\n'+files.get(file));
  const changed=await plan('second','3');
  const old=changed.toolActivity[0].plans.find(p=>!p.mine);
  assert.equal(old.worktree,'changed');
  assert.equal(old.overlapWithMine,undefined);
  assert.equal((await command('second','plan','left',relative,'--clear')).cleared,1);
  assert.equal((await command('second','plan','left',relative,'--clear')).cleared,0);
  assert.equal((await check('second')).toolActivity[0].plans[0].owner,'first');
  assert.doesNotMatch(JSON.stringify(db.sql('SELECT * FROM tool_plans').all()),/private input/);
  assert.equal(db.sql('SELECT COUNT(*) AS n FROM file_claims').get().n,0);
  assert.equal(db.sql('SELECT COUNT(*) AS n FROM file_sections').get().n,0);
  assert.equal(db.list().length,0);
  tick(3600000);
  assert.equal((await check('first')).toolActivity,undefined);
});

test('tool plans distinguish queued, retry and running entries while leaving admission and revision checks intact',async t=>{
  const {db,plan,check,file,relative,projects}=directTools(t);
  const make=(who,opts={})=>db.create({who,file,mask:1,kind:'script',test:true,version:'original',
    args:['private-argument'],token,...opts});
  const first=make('runner');
  const next=make('second');
  make('exact',{retryCases:'earlier'});
  make('different',{file:path.join(projects.right,relative)});
  const snapshot=()=>JSON.stringify(db.list());
  const prior=snapshot();
  const {toolActivity:[before]}=await plan('editor','1');
  assert.deepEqual(before.entries.map(r=>r.impact),['check-before-start','check-before-start','exact-retry']);
  assert.equal(snapshot(),prior);
  assert.ok(db.register(first,token)&&db.claim(first,token)&&db.start(first,token,null));
  db.sql("UPDATE jobs SET state='waiting',requested='entry-review' WHERE id=?").run(next);
  const entry=(await check('runner')).toolActivity[0].entries;
  assert.deepEqual(entry.map(r=>r.impact),['may-invalidate-run','awaiting-entry-review','exact-retry']);
  assert.deepEqual(entry.map(r=>r.mine),[true,false,false]);
  assert.doesNotMatch(JSON.stringify([entry,db.sql('SELECT * FROM job_tools').all()]),/private-argument|original|Check\.mjs|single-project-fixture/);
  assert.equal(db.read(next).version,'original');
  db.complete(first,'failed',{code:1});
  assert.deepEqual((await check('runner')).toolActivity[0].entries.map(r=>r.seq),[2,3]);
  db.sql('DELETE FROM jobs WHERE id=?').run(first);
  assert.equal(db.sql('SELECT count(*) AS n FROM job_tools WHERE id=?').get(first).n,0);
});

test('files impact checks the exact queued and executing script outside its read-only snapshot',async t=>{
  const {api,db,file,files,relative,other,projects}=directTools(t);
  const digest=createHash('sha256').update(files.get(file)).digest('hex');
  const make=(who,more={})=>db.create({kind:'script',who,mask:1,token,file,test:true,version:digest,
    args:['hidden-args'],...more});
  const running=make('first');
  db.register(running,token);
  assert.ok(db.claim(running,token)&&db.start(running,token,stamp()));
  db.sql('INSERT INTO test_entries VALUES(?,?)').run(running,JSON.stringify({entrySha256:digest}));
  const queued=make('second');
  const pending=make('third',{version:'f'.repeat(64)});
  db.sql("UPDATE jobs SET state='waiting',requested='entry-review' WHERE id=?").run(pending);
  make('fourth',{retryCases:'previous'});
  make('other side',{file:path.join(projects.right,relative)});
  const closed=make('closed');
  db.cancel(closed,'closed');
  const before=JSON.stringify(db.list());
  const output=[],warnings=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  t.mock.method(console,'error',s=>warnings.push(s));
  t.mock.method(db,'reap',()=>assert.fail('read-only lookup ran maintenance'));
  db.db.exec('PRAGMA query_only=ON');
  t.mock.method(api.Queue,'snapshot',read=>{
    db.db.exec('BEGIN');
    try{return read(db);}finally{db.db.exec('ROLLBACK');}
  });
  const inspect=async()=>{
    assert.equal(await api.main(['files','impact','left',relative,other]),0);
    const report=output.at(-1);
    assert.deepEqual(report.checked,[relative,other]);
    assert.equal(report.toolActivity.length,1);
    assert.doesNotMatch(JSON.stringify([report,warnings]),/hidden-args|private input|single-project-fixture|[a-f0-9]{64}/);
    return report.toolActivity[0].entries;
  };
  const entries=await inspect();
  assert.deepEqual(entries.map(e=>e.seq),[1,2,3,4]);
  assert.deepEqual(entries.map(e=>e.worktree),['same','same','changed','same']);
  assert.deepEqual(entries.map(e=>e.impact),['may-invalidate-run','check-before-start','awaiting-entry-review','exact-retry']);
  assert.match(warnings.at(-1),/#1 running.*#2 queued.*#3 waiting.*#4 queued/);
  files.set(file,files.get(file).replaceAll('\r\n','\n'));
  assert.deepEqual((await inspect()).map(e=>e.worktree),Array(4).fill('changed'));
  files.set(file,Buffer.from([0]));
  assert.deepEqual((await inspect()).map(e=>e.worktree),Array(4).fill('unknown'));
  assert.equal(JSON.stringify(db.list()),before);
  assert.equal(db.read(queued).version,digest);
});

test('files impact validates direct Tools paths and distinguishes missing and incomplete queue history',async t=>{
  const {api,relative}=directTools(t);
  const output=[],warnings=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  t.mock.method(console,'error',s=>warnings.push(s));
  const inspect=(...args)=>api.main(['files','impact',...args]);
  for(const input of [['both',relative],['left'],['left','Docs/Table.md'],['left','Assets/Input.cs'],
    ['left',relative+'.meta'],['left','Tools/../Docs/Note.txt']])await assert.rejects(inspect(...input));
  const snapshot=t.mock.method(api.Queue,'snapshot',()=>[]);
  assert.equal(await inspect('left',relative),0);
  assert.deepEqual(output.at(-1).toolActivity,[]);
  assert.equal(output.at(-1).usageIncomplete,undefined);
  snapshot.mock.mockImplementation(read=>read({sql:()=>({get:()=>({n:2})})}));
  assert.equal(await inspect('left',relative),0);
  assert.equal(output.at(-1).usageIncomplete,true);
  assert.match(warnings.at(-1),/Incomplete/);
});

test('tool plans are optional on the CLI and reject links, non-tools, malformed ranges and binary files',async t=>{
  const {db,api,file,relative,files,plan,command}=directTools(t);
  const output=[],warnings=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  t.mock.method(console,'error',s=>warnings.push(s));
  const args=['files','plan','left',relative];
  assert.equal(await api.main([...args,'1-2','--tag','测试'],db),0);
  assert.equal(output.at(-1).toolActivity[0].plans[0].mine,true);
  warnToolPlans(db,file);
  assert.match(warnings.at(-1),/1 active edit plan/);
  assert.equal(await api.main(['files','check','left',relative],db),0);
  assert.equal(output.at(-1).toolActivity[0].plans[0].lines,'1-2');
  assert.ok(warnings.some(s=>s.includes('toolActivity')));
  assert.equal(await api.main([...args,'--clear'],db),0);
  const count=warnings.length;
  warnToolPlans(db,file);
  assert.equal(warnings.length,count);
  for(const bad of ['0','1-3,2','4-5','1,','1-0','2-1'])await assert.rejects(plan('x',bad));
  for(const path of ['Assets/Test.mjs','Docs/Test.md','Tools/../Docs/Test.md',relative+'.meta'])
    await assert.rejects(plan('x','1',path));
  await assert.rejects(command('x','plan','both',relative,'1','--tag','test'));
  files.set(file,Buffer.from([0,9]));
  await assert.rejects(plan('x','1'),/UTF-8/);
  const stat=fs.lstatSync;
  mockLstat(t,(p,...args)=>p===file?
    {isFile:()=>true,isSymbolicLink:()=>false,nlink:2,size:1}:stat(p,...args));
  await assert.rejects(plan('x','1'),/linked/);
  assert.equal(db.sql('SELECT count(*) AS n FROM tool_plans').get().n,0);
});

test('direct edits skip the database, file approvals and Editor even with a busy queue',async t=>{
  assert.equal(fs.lstatSync,nativeLstat);
  const {api,db}=fixture(t,true);
  const output=[],warnings=[];
  t.mock.method(console,'log',s=>output.push(JSON.parse(s)));
  t.mock.method(console,'error',s=>warnings.push(s));
  const deny=()=>assert.fail('Direct path touched the queue');
  const blocked={snapshot:deny,transaction:deny,sql:deny};
  t.mock.method(api.Queue,'snapshot',deny);
  for(const file of ['Docs/Tests/Results.md','Docs/Evidence.json','Tools/Validation.mjs','README.md','Notes.txt']){
    for(const args of [['lines','left',file,'42'],['claim','left','--tag','parallel','--lines','42',file],
      ['propose','left',file,'42','--tag','parallel','--existing']]){
      assert.equal(await api.main(['files',...args],blocked),0);
      const reply=output.pop();
      assert.equal(reply.route,'direct');
      assert.equal(reply.approval,false);
      assert.equal(reply.registration,false);
      assert.equal(reply.editorTicket,false);
      assert.equal(reply.id,undefined);
    }
    for(const action of ['claim','share']){
      assert.equal(await api.main(['files',action,'both','--tag','parallel',file],blocked),0);
      const result=output.pop();
      assert.deepEqual(result.direct.map(r=>r.side),['left','right']);
      assert.deepEqual(result.changed,[]);
      assert.deepEqual(result.conflicts,[]);
    }
  }
  assert.equal(db.list().length,0);
  assert.equal(warnings.length,25);
  assert.ok(warnings.every(w=>w.includes('Direct edit')));
  assert.equal(warnings.filter(w=>w.includes('files impact')).length,5);
});

test('the files CLI reports a closure only to the original requester and keeps it out of pending',async t=>{
  const {api,db,projects}=fixture(t,true),log=[];
  const file='Assets/Surface.cs',side='left',expires=Date.now()+60000;
  const id='1994adf0-2096-40bb-b86b-d84e65bde164';
  const item={id,side,path:file,tag:'stance',requester:api.owner,owners:[{owner:'partner'}],state:'pending'};
  db.sql('INSERT INTO file_sections VALUES(?,?,?,?,?,?)').run(id,side,file.toLowerCase(),api.owner,expires,JSON.stringify(item));
  const reason='同一问题已有人负责，尚未验证。';
  await sectionCommand(db,projects,'partner',['close',id,'--reason',reason]);
  t.mock.method(console,'log',s=>log.push(JSON.parse(s)));
  const read=async(...args)=>{
    assert.equal(await api.main(['files',...args],db),0);
    return log.pop();
  };
  assert.deepEqual(await read('pending'),[]);
  const notes=await read('closed',id);
  assert.equal(notes[0].reason,reason);
  assert.deepEqual(await read('closed'),notes);
  assert.deepEqual((await read()).closedSections,notes);
  await assert.rejects(read('closed','bad'),/files closed/);
});

test('inactive document contacts and requests do not interrupt an Editor owner or transfer approval',async t=>{
  const {api,db,runtime}=fixture(t,true),doc='Docs/Census.md',name=doc.toLowerCase();
  const expires=Date.now()+60000,log=[];
  const request={id:'legacy',side:'left',path:doc,requester:'older',selection:'1',route:'split',
    state:'pending',owners:[{owner:api.owner,tag:'table',seq:null,expires}],accepted:[],expires};
  db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,NULL,?)').run('left',name,doc,api.owner,'table',expires);
  db.sql('INSERT INTO file_claims VALUES(?,?,?,?,?,NULL,?)').run('right',name,doc,'peer','table',expires);
  db.sql('INSERT INTO file_sections VALUES(?,?,?,?,?,?)').run(request.id,'left',name,'older',expires,JSON.stringify(request));
  const before=()=>db.sql('SELECT * FROM file_sections').all();
  const old=before();
  t.mock.method(console,'log',s=>log.push(JSON.parse(s)));
  t.mock.method(console,'error',()=>{});
  assert.equal(await api.main(['files','pending'],db),0);
  assert.deepEqual(log.pop(),[]);
  assert.equal(await api.main(['reviews','watch','--mine','0'],db),0);
  assert.equal(log.pop().waitReason,'idle');
  assert.equal(await api.main(['files','accept',request.id],db),0);
  assert.equal(log.pop().state,'not-required');
  assert.equal(await api.main(['files','recheck',request.id],db),0);
  assert.equal(log.pop().checked[0].route,'direct');
  const writer=await api.beginWrite(db,3,()=>runtime.refreshState());
  assert.equal(writer.fileNotice,undefined);
  db.releaseWrite(writer.id);
  assert.deepEqual(before(),old);
  assert.equal(db.sql('SELECT COUNT(*) AS n FROM file_claims').get().n,2);
});

test('document paths cannot disguise Unity inputs, aliases or conflicts in a mixed claim',async t=>{
  const {db,projects}=fixture(t,true);
  const inputs=['Assets/Docs/Rules.md','Packages/Example/Readme.md','ProjectSettings/Tools/Settings.json'];
  const actions=(who,...args)=>fileCommand(db,projects,who,args);
  await actions('author','claim','right',...inputs);
  const mixed=await actions('peer','claim','both','Docs/Rules.md',...inputs,'Tools/Check.mjs','Assets/Other.cs');
  assert.equal(mixed.direct.length,4);
  assert.deepEqual(mixed.changed.map(c=>c.path),['Assets/Other.cs','Assets/Other.cs']);
  assert.deepEqual(mixed.conflicts.map(c=>c.path),inputs);
  assert.deepEqual(mixed.sectionOptions.map(c=>c.path),inputs);
  assert.equal(db.sql('SELECT count(*) n FROM file_claims').get().n,5);
  for(const file of ['Docs/../Assets/Config.md','Tools/.git/HEAD','../README.md','Docs/Unsafe.md:alt','Docs//Bad.txt'])
    await assert.rejects(actions('peer','claim','left',file),/exact/);
});

test('files claim --lines validates the requested section before any whole-file registration',async t=>{
  const {api,db}=fixture(t,true);
  await assert.rejects(api.main(['files','claim','left','--tag','split','--lines','6,4','Assets/Some.cs'],db),/ordered/);
  assert.equal(db.sql('SELECT count(*) AS n FROM file_claims').get().n,0);
});

test('file declarations survive the Editor lease and preserve independent paths and owners',async t=>{
  const {db,api,runtime,projects}=fixture(t,true);
  const shared='Assets/Common/Plant.cs',other='Assets/New.cs';
  const files=(owner,...args)=>fileCommand(db,projects,owner,args);
  await files('author','claim','right','--tag','植物',shared);
  const write=await api.beginWrite(db,3,()=>runtime.refreshState());
  assert.equal(write.state,'held');
  assert.deepEqual(write.fileNotice,{others:1,inspect:'files'});
  db.releaseWrite(write.id);
  assert.equal(db.writeBlocker(3),undefined);
  const request=await files(api.owner,'claim','both',shared.toUpperCase().replace('ASSETS','Assets')+'.meta',other);
  assert.deepEqual(request.changed,[{side:'left',path:other},{side:'right',path:other}]);
  assert.deepEqual(request.conflicts.map(c=>[c.owner,c.side,c.tag]),[['author','right','植物']]);
  assert.equal((await files(api.owner,'release','both',shared)).changed.length,0);
  assert.equal((await files('author')).claims.length,3);
  await files(api.owner,'share','both',shared);
  const list=(await files(api.owner)).claims;
  assert.equal(list.length,5);
  assert.equal(list.filter(c=>c.mine).length,4);
  await files(api.owner,'release','both',other,shared+'.meta');
  const remaining=(await files(api.owner)).claims;
  assert.deepEqual(remaining.map(c=>[c.side,c.path,c.owner,c.mine]),[['right',shared,'author',false]]);
  assert.equal(db.list().length,1);
});

test('file declarations expire per path, renew explicitly and never authorize writes or reap a ticket',async t=>{
  const {db,root,create}=fixture(t);
  const roots={project:root},a='Assets/A.cs',b='Assets/B.cs';
  let time=1000;
  const query=(who,args,input)=>fileCommand(db,roots,who,args,{now:()=>time,input});
  const id=create('script');
  db.register(id,token);db.claim(id,token);db.start(id,token,null);
  const before=db.read(id);
  const result=await query('one',['claim','project','-'],[Buffer.from(JSON.stringify([a,b,a+'.meta']))]);
  assert.equal(result.changed.length,2);
  assert.equal(result.expires-time,86400000);
  time=result.expires-1;
  await query('one',['claim','project',b]);
  assert.equal((await query('two',['claim','project',a])).conflicts.length,1);
  time++;
  assert.deepEqual((await query('one',[])).claims.map(c=>c.path),[b]);
  assert.equal((await query('two',['claim','project',a])).changed.length,1);
  assert.equal(db.writeBlocker(1).id,id);
  assert.deepEqual(db.read(id),before);
  assert.equal(db.list().length,1);
});

test('a stalled submodule Git read holds no transaction or Editor and cannot hide a new declaration',async t=>{
  const {db,projects,create}=fixture(t,true);
  const root=projects.left,sub=path.join(root,'Assets','Common');
  const a='Assets/Common/树.cs',b='Assets/Common/Old.cs',c='Assets/Common/Next.cs';
  const real=fs.lstatSync;
  mockLstat(t,(file,opts)=>{
    if(file===path.join(root,'.git')||file===sub)return {isDirectory:()=>true,isSymbolicLink:()=>false};
    if(file===path.join(sub,'.git'))return {isDirectory:()=>false,isFile:()=>true};
    if(file.startsWith(sub+path.sep))return;
    return real(file,opts);
  });
  const gate=Promise.withResolvers(),calls=[];
  const run=async(cmd,args,options)=>{
    calls.push({cmd,args,cwd:options.cwd});
    await gate.promise;
    return {stdout:' M 树.cs.meta\0D  Old.cs\0'};
  };
  const checking=fileCommand(db,projects,'next',['check','left',a,b,c],{run});
  try{
    assert.equal(calls.length,1);
    assert.equal(calls[0].cwd,sub);
    assert.equal(calls[0].cmd,'git');
    assert.ok(calls[0].args.includes('--no-optional-locks')&&calls[0].args.includes('--literal-pathspecs'));
    assert.deepEqual(calls[0].args.slice(-6),['树.cs','树.cs.meta','Old.cs','Old.cs.meta','Next.cs','Next.cs.meta']);
    await fileCommand(db,projects,'first',['claim','left',a]);
    const id=create('compile');
    db.register(id,token);
    assert.equal(db.claim(id,token),true);
    assert.equal(db.start(id,token,null),true);
    assert.equal(db.complete(id,'succeeded',{code:0}),true);
  }finally{gate.resolve();}
  const report=await checking;
  assert.deepEqual(report.files.map(f=>f.git),['changed','changed','clean']);
  assert.deepEqual(report.files.flatMap(f=>f.changes),[{path:a+'.meta',xy:' M'},{path:b,xy:'D '}]);
  assert.deepEqual(report.conflicts.map(f=>f.reason),['other-owner','unclaimed-change']);
  assert.equal(report.files[0].claims[0].owner,'first');
  const failed=await fileCommand(db,projects,'next',['check','left',c],{run:async()=>{throw Error('offline');}});
  assert.equal(failed.conflicts[0].reason,'git-unavailable');
});

test('file path declarations reject traversal, aliases, bad scopes and malformed manifests before any update',async t=>{
  const {db,projects}=fixture(t,true);
  for(const file of ['../escape','D:/a','Assets/../Demo.cs','Assets/X.cs:stream','Assets/NUL.cs','Assets/dir/',
      'Assets/a..meta','Assets/.git/config','Assets/a\\b.cs','Assets/*.cs','Assets/ X.cs',null])
    await assert.rejects(fileCommand(db,projects,'one',['claim','both','Assets/Keep.cs',file]));
  await assert.rejects(fileCommand(db,projects,'one',['release','other','Assets/A.cs']));
  await assert.rejects(fileCommand(db,projects,'one',['claim','both','--tag','bad tag','Assets/A.cs']));
  await assert.rejects(fileCommand(db,projects,'one',['claim','both','-'],{input:[Buffer.from('[]')]}));
  assert.deepEqual((await fileCommand(db,projects,'one',[])).claims,[]);
});

for(const conflict of [false,true])test('deferred paired patch waits for final Play cleanup, target conflict = '+conflict,async t=>{
  const {api,db,edits,plan,files,staged,original,runtime,create,projects}=patchFixture(t);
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
  const declarations=()=>fileCommand(db,projects,api.owner,[]);
  assert.deepEqual((await declarations()).claims,[]);
  assert.deepEqual([...files.values()],[original,original]);
  release.resolve();await execution;
  assert.equal(db.read(current).state,'succeeded');
  if(conflict)files.set([...files.keys()][1],original+'// concurrent edit');
  resume.resolve();await patch;
  assert.equal(db.read(id).state,conflict?'stale':'succeeded',db.read(id).reason);
  const claims=(await declarations()).claims;
  assert.deepEqual(claims.map(c=>[c.side,c.path,c.seq,c.mine]),conflict?[]:
    ['left','right'].map(side=>[side,'Assets/A.cs',db.read(id).seq,true]));
  assert.equal(patchConflicts(db,api.owner,edits.map(e=>({...e,relative:e.path}))).length,0);
  assert.equal(patchConflicts(db,'someone',edits.map(e=>({...e,relative:e.path}))).length,conflict?0:2);
  assert.equal(staged.size,0);
  const changed=original.replace('class A','class B');
  assert.deepEqual([...files.values()],conflict?[original,original+'// concurrent edit']:[changed,changed]);
});

for(const [name,original,find,replace,expected] of [
  ['LF section','\uFEFF// 中文 🌱\r\nfoo\nbar\n// end\r\n','foo\r\nbar\r\n','🌲\r\n$&\r\n','\uFEFF// 中文 🌱\r\n🌲\n$&\n// end\r\n'],
  ['CRLF section','// start\nfoo\r\nbar\r\nend','foo\nbar\n','new\nline\n','// start\nnew\r\nline\r\nend'],
  ['across styles','x\r\nx\nA\r\nB\nC\r\nD\nz','A\nB\r\nC\nD','P\nQ\nR\nS','x\r\nx\nP\r\nQ\nR\r\nS\nz'],
  ['leading break','a\r\nb\nc\r\nd','\nb\nc\n','\nX\nY\n','a\r\nX\nY\r\nd'],
  ['remove complete separator','begin\nx\r\ny\nz','\ny\n','','begin\nxz'],
  ['insert before retained suffix','first\none\r\ntwo\nend','one\ntwo\nend','one\nadded\ntwo\nend','first\none\r\nadded\r\ntwo\nend'],
  ['remove before retained suffix','a\r\nb\nc\r\nd','a\nb\nc\nd','a\nc\nd','a\r\nc\r\nd'],
  ['single-line expansion','header\r\nfoo\ntail','foo','foo\r\nextra','header\r\nfoo\nextra\ntail'],
  ['last line','header\nfoo\r\nbar','bar','bar\nextra','header\nfoo\r\nbar\r\nextra'],
  ['lone CR is literal','a\rb\r\nc\n','a\rb','ok','ok\r\nc\n'],
  ['no line endings','foo','foo','x\r\ny','x\ny'],
  ['pure LF','x\ny\n','x\r\ny','1\r\n2','1\n2\n'],
  ['pure CRLF','x\r\ny\r\n','x\ny','1\n2','1\r\n2\r\n']
])test('patch maps normalized context back to exact source bytes: '+name,t=>{
  const {files,plan,projects,staged}=patchFixture(t);
  const file='Assets/Layer.hlsl',target=path.join(projects.left,file);
  files.set(target,original);
  const result=plan([{path:file,find,replace}],1).files[0];
  assert.deepEqual(Buffer.from(result.text),Buffer.from(expected));
  assert.equal(result.base,createHash('sha256').update(original).digest('hex'));
  assert.equal(files.get(target),original);
  assert.equal(staged.size,0);
});

test('patch rejects every duplicate after folding line endings including exact and overlapping hits',t=>{
  const {files,plan,projects,staged}=patchFixture(t),target=path.join(projects.left,'Assets/A.cs');
  const patch=find=>plan([{path:'Assets/A.cs',find,replace:'new'}],1);
  for(const source of ['A\r\nB\r\nx\nA\nB\n','A\nB\nx\r\nA\r\nB\r\n']){
    files.set(target,source);
    for(const find of ['A\r\nB\r\n','A\nB\n','A\nB\r\n'])assert.throws(()=>patch(find),/ambiguous/);
  }
  files.set(target,'A\r\nA\nA');
  assert.throws(()=>patch('A\nA'),/ambiguous/);
  assert.throws(()=>patch('A\r'),/missing/);
  assert.throws(()=>patch('\r'),/missing/);
  assert.throws(()=>patch('\uD800'),/unique find/);
  assert.equal(staged.size,0);
});

for(const drift of ['none','EOL only','duplicate'])
test('queued patch repeats normalized matching and checks the raw version before publishing: '+drift,async t=>{
  const {api,db,plan,files,projects,runtime,staged}=patchFixture(t);
  const file='Assets/Terrain.hlsl',target=path.join(projects.left,file);
  const original='\uFEFF头\r\nold\nline\nx\r\ny';
  files.set(target,original);
  const edits=[{path:file,find:'old\nline',replace:'new\nline'},
    {path:file,find:'new\r\nline\nx\r\ny',replace:'new\nbody\nz\ntail'}];
  const bytes=await readPatch([Buffer.from(JSON.stringify(edits))]);
  const version=plan(edits,1).version,id=db.create({kind:'patch',mask:1,token,version});
  const current=drift==='none'?original:drift==='EOL only'?original.replace('头\r\n','头\n'):original+'\nold\r\nline';
  files.set(target,current);
  if(drift==='EOL only')assert.notEqual(plan(edits,1).version,version);
  await api.work(db,id,token,{kind:'patch',mask:1,bytes},runtime);
  const result=db.read(id);
  assert.equal(result.state,drift==='none'?'succeeded':'stale',result.reason);
  if(drift!=='none')assert.match(result.reason,drift==='duplicate'?/ambiguous/:/changed since submission/);
  assert.equal(files.get(target),drift==='none'?'\uFEFF头\r\nnew\nbody\nz\r\ntail':current);
  assert.equal(fs.renameSync.mock.callCount(),drift==='none'?1:0);
  assert.equal(staged.size,0);
});

test('patch refuses out-of-scope edits, ambiguous context, links and oversized input',async t=>{
  const {plan,edits}=patchFixture(t);
  for(const invalid of [{path:'Assets/../A.cs'},{path:'Assets/A.prefab'},{path:'Assets/A.cs:bad.cs'},
    {side:'both'},{find:' '},{find:''},{replace:'\0'}])
    assert.throws(()=>plan([{...edits[0],...invalid}],1));
  assert.throws(()=>plan(edits,1));
  await assert.rejects(readPatch([Buffer.alloc(1024*1024+1)]),/1 MiB/);
  fs.lstatSync.mock.mockImplementationOnce(()=>({isSymbolicLink:()=>true}));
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
