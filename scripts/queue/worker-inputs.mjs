// Loaded with --import in the detached queue worker, before the project
// adapter. Track actual ESM inputs, including indirect preparation helpers.
// Interactive clients and the Unity CLI do not install a loader hook.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
import {Worker,workerData} from 'node:worker_threads';

export const preload=import.meta.url;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const maxBytes=16*1024*1024;

export function inputTracker(){
  const loaded=new Map();
  let total=0;
  function record(url,source){
    if(!url.startsWith('file:')||source==null)return;
    const file=fileURLToPath(url);
    if(!/\.(?:[cm]?js|json)$/i.test(file))return;
    const bytes=typeof source==='string'?Buffer.from(source):Buffer.from(source.buffer??source,source.byteOffset,source.byteLength);
    total+=bytes.length;
    if(total>maxBytes||loaded.size>=256)throw Error('Worker module inventory exceeds 256 files or 16 MiB.');
    const code=hash(bytes);
    if(loaded.has(file)&&loaded.get(file).code!==code)throw Error('Worker module changed during import.');
    loaded.set(file,{size:bytes.length,code});
  }
  function changed(){
    for(const [file,{size,code}] of loaded){
      try{
        const stat=fs.lstatSync(file);
        if(stat.isFile()&&stat.size===size&&hash(fs.readFileSync(file))===code)continue;
      }catch{/* A missing module cannot validate the old import. */}
      return path.basename(file);
    }
    return null;
  }
  return {record,changed};
}

let inputs,hook;
if(process.execArgv.includes(preload)&&process.env.UNITY_QUEUE_WORK){
  inputs=inputTracker();
  inputs.record(preload,fs.readFileSync(new URL(preload)));
  hook=registerHooks({load(url,context,next){
    const result=next(url,context);
    inputs.record(url,result.source);
    return result;
  }});
}

export function workerContext(entry,entryArgs,id,token,payload){
  hook?.deregister();
  hook=null;
  if(!inputs)return;
  const restart=workerData?.queueRestart;
  return {
    nonce:restart?.nonce,
    bytes:restart?.bytes,confirmation:restart?.confirmation,
    changed:inputs.changed,
    reload:(nonce,bytes,confirmation)=>restartWorker({entry,entryArgs,id,token,payload,nonce,bytes,confirmation})
  };
}

// A fresh JS isolate reloads the whole graph. Same OS process, same PID and
// lifetime. The parked caller has no live transactions and never runs the
// ticket again. Only one new worker can consume the database handoff.
export function restartWorker({entry,entryArgs,id,token,payload,nonce,bytes,confirmation}){
  return new Promise((resolve,reject)=>{
    const worker=new Worker(entry,{
      execArgv:['--import',preload],argv:[...entryArgs,'_worker',id],
      env:{...process.env,UNITY_QUEUE_WORK:JSON.stringify(payload),UNITY_QUEUE_PROOF:token},
      workerData:{queueRestart:{nonce,bytes,confirmation}}
    });
    worker.once('error',reject);
    worker.once('exit',code=>code?reject(Error('Updated queue worker exited with code '+code+'.')):resolve());
  });
}
