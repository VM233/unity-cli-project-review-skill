// Also serves as the fresh worker entry for the preload integration test.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {isMainThread,workerData} from 'node:worker_threads';
import {workerContext,restartWorker,inputTracker} from './queue/worker-inputs.mjs';
import path from 'node:path';
import {standalone,createEditorQueue} from './editor-queue.mjs';
import {digest} from './queue/store.mjs';

if(!isMainThread&&workerData?.queueRestart&&process.argv.at(-1)==='relay-test'){
  const context=workerContext(),payload=JSON.parse(process.env.UNITY_QUEUE_WORK);
  const counter=context.bytes,step=Number(context.nonce);
  assert.equal(process.pid,payload.pid);
  assert.equal(process.env.UNITY_QUEUE_PROOF,'original');
  assert.equal(Atomics.add(counter,0,1),0,'the previous worker must exit before adoption');
  assert.equal(Atomics.add(counter,1,1),step-1);
  assert.deepEqual(context.confirmation,step===1?undefined:[{scene:'original'}]);
  if(step<5){
    const scene=step===1?'original':'do not replace';
    assert.equal(context.reload(String(step+1),Buffer.from('not the original patch'),[{scene}]),'relayed');
    if(payload.fault==='duplicate')context.reload('different',undefined,[]);
    if(payload.fault==='exit')process.exitCode=7;
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  Atomics.sub(counter,0,1);
}else if(!isMainThread&&workerData?.queueRestart){
  assert.equal(import.meta.main,true);
  assert.equal(typeof standalone,'function');
  assert.deepEqual(process.argv.slice(2),['--project','fixture','_worker','test-id']);
  const context=workerContext();
  assert.equal(context.nonce,'one-use');
  assert.equal(Buffer.from(context.bytes).toString(),'fixture body');
  const payload=JSON.parse(process.env.UNITY_QUEUE_WORK);
  assert.equal(payload.pid,process.pid);
  assert.equal(context.changed(),null);
  const read=fs.readFileSync;
  fs.readFileSync=(file,...args)=>{
    const bytes=read(file,...args);
    if(file.endsWith('test-preparation.mjs'))bytes[0]^=1;
    return bytes;
  };
  try{assert.equal(context.changed(),'test-preparation.mjs');}
  finally{fs.readFileSync=read;}
  // Run the same _worker route as a registered adapter. Simulate only the
  // project folders and the Editor, with the ticket in an in-memory store.
  const entry=fileURLToPath(import.meta.url),directory=path.dirname(entry),root=path.join(directory,'fixture');
  const original=fs.realpathSync.native,stat=fs.lstatSync;
  fs.realpathSync.native=file=>file===root?file:original(file);
  fs.lstatSync=file=>path.dirname(file)===root?{isDirectory:()=>true}:stat(file);
  let api;
  const projects={project:root},entryArgs=['--project','fixture'];
  try{api=createEditorQueue({projects,directory,entry,entryArgs});}
  finally{fs.realpathSync.native=original;fs.lstatSync=stat;}
  const db=new api.Queue(':memory:');
  try{
    const token=process.env.UNITY_QUEUE_PROOF;
    const spec=api.dispatchSpec('probe',[]),id=db.create({...spec,token,version:null});
    assert.ok(db.register(id,token)&&db.claim(id,token));
    workerData.queueRestart.nonce=db.reserveReload(id,token,'test-preparation.mjs').nonce;
    const contract=digest(JSON.stringify({roots:projects,folder:directory,entry,entryArgs,spec,
      prepareTest:false,storage:false,inspectHost:false,inspectFailedHost:false}));
    process.env.UNITY_QUEUE_WORK=JSON.stringify({kind:'probe',args:[],contract});
    let probes=0;
    api.services.inspectEditors=async()=>{probes++;return [{side:'project',stable:true,pid:4}];};
    assert.equal(await api.main(['_worker',id],db),0);
    assert.equal(db.read(id).state,'succeeded',db.read(id).reason);
    assert.equal(db.reloadInfo(id).pending,false);
    assert.equal(probes,1);
    assert.equal(process.env.UNITY_QUEUE_PROOF,undefined);
  }finally{db.close();}
}else{
  for(const fault of ['none','duplicate','exit'])test('one supervisor owns successive isolates without overlapping them: '+fault,async()=>{
    const bytes=new Uint8Array(new SharedArrayBuffer(2));
    const run=restartWorker({entry:fileURLToPath(import.meta.url),entryArgs:[],id:'relay-test',
      nonce:'1',token:'original',payload:{pid:process.pid,fault},bytes});
    if(fault==='none')await run;
    else await assert.rejects(run,fault==='exit'?/exited with code 7/:/Invalid queue replacement/);
    assert.deepEqual([...bytes],[0,fault==='none'?5:1]);
  });

  test('a fresh isolate uses the original OS lifetime, patch and arguments and sees indirect module changes',async()=>{
    await restartWorker({entry:fileURLToPath(import.meta.url),entryArgs:['--project','fixture'],id:'test-id',
      nonce:'one-use',token:'fixture',payload:{pid:process.pid},bytes:Buffer.from('fixture body')});
  });
  test('a burst of saves is coalesced before replacement without trusting timestamps for execution',async t=>{
    const tracker=inputTracker();
    tracker.record(import.meta.url,'old');
    let time=10000,modified=time,checks=0;
    const now=()=>time;
    t.mock.method(fs,'lstatSync',()=>({isFile:()=>true,mtimeMs:modified,size:3}));
    t.mock.method(fs,'readFileSync',()=>Buffer.from('new'));
    await tracker.settle(()=>true,async ms=>{
      time+=ms;
      if(time>=10642)modified=10642;
      if(time>=11294)modified=11294;
    },now);
    assert.equal(time,12294);
    assert.equal(tracker.changed(),'worker-inputs.test.mjs');
    await tracker.settle(()=>true,assert.fail,now);
    const steady=time;
    modified=time;
    await tracker.settle(()=>true,async ms=>{modified=time+=ms;},now);
    assert.equal(time-steady,3000);
    await tracker.settle(()=>++checks<2,async ms=>{time+=ms;},now);
    assert.equal(checks,2);
  });

  test('worker inputs compare bytes, detect removed modules and ignore built-in and unrelated files',t=>{
    const tracker=inputTracker();
    tracker.record('node:fs',null);
    tracker.record(import.meta.url,fs.readFileSync(new URL(import.meta.url),'utf8'));
    assert.equal(tracker.changed(),null);
    const name='worker-inputs.test.mjs';
    t.mock.method(fs,'lstatSync',()=>{throw Error('removed');});
    assert.equal(tracker.changed(),name);
    assert.throws(()=>tracker.record(import.meta.url,'different'),/changed during import/);
  });
}
