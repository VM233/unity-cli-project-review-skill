// Loaded with --import in the detached queue worker, before the project
// adapter. Track actual ESM inputs, including indirect preparation helpers.
// Interactive clients and the Unity CLI do not install a loader hook.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
import {Worker,workerData,parentPort} from 'node:worker_threads';
import {setTimeout as delay} from 'node:timers/promises';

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
  // Pace an already required replacement only. Consecutive module saves
  // can straddle a new isolate's import. Stat times can group those saves
  // but never validate module contents or authorize dispatch.
  async function settle(live,sleep=delay,now=Date.now){
    const start=now();
    for(let sample=0;sample<12&&live();sample++){
      const at=now();
      let latest=0;
      for(const file of loaded.keys()){
        try{
          const stat=fs.lstatSync(file);
          latest=Math.max(latest,Math.min(at,stat.mtimeMs));
        }catch{latest=Math.max(latest,start);}
      }
      const remaining=Math.min(latest+1000-at,start+3000-at);
      if(!(remaining>0))return;
      await sleep(Math.min(250,Math.ceil(remaining)));
    }
  }
  // Reuse the byte inventory already captured by the worker's ESM hook.
  // Order of independent imports must not affect the identity.
  const identity=()=>hash(JSON.stringify([process.version,[...loaded].sort(([a],[b])=>a<b?-1:a>b?1:0)]));
  return {record,changed,settle,identity};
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
  const relay=restart?.relay===relayKey&&parentPort;
  return {
    nonce:restart?.nonce,
    bytes:restart?.bytes,confirmation:restart?.confirmation,
    changed:inputs.changed,settle:inputs.settle,identity:inputs.identity(),
    reload(nonce,bytes,confirmation){
      if(!relay)return restartWorker({entry,entryArgs,id,token,payload,nonce,bytes,confirmation});
      // The root retains the original command, token, and patch. Never
      // accept a replacement for those via a worker message.
      relay.postMessage({type:relayKey,nonce,confirmation});
      return 'relayed';
    }
  };
}

const relayKey='editor-queue-reload-v1';

// Keep one supervisor and at most one replacement in this PID. The next
// isolate can adopt the one-use database nonce only after its predecessor
// exits cleanly. A worker from before this protocol can still supervise
// the first upgrade using its existing one-shot restart path.
export async function restartWorker({entry,entryArgs,id,token,payload,nonce,bytes,confirmation}){
  const env={...process.env,UNITY_QUEUE_WORK:JSON.stringify(payload),UNITY_QUEUE_PROOF:token};
  for(;;){
    const next=await new Promise((resolve,reject)=>{
      const worker=new Worker(entry,{
        execArgv:['--import',preload],argv:[...entryArgs,'_worker',id],env,
        workerData:{queueRestart:{nonce,bytes,confirmation,relay:relayKey}}
      });
      let request,failure;
      worker.on('message',message=>{
        if(message?.type!==relayKey)return;
        if(request||typeof message.nonce!=='string'||!message.nonce||message.nonce===nonce)
          failure=Error('Invalid queue replacement handoff.');
        else request=message;
      });
      worker.once('error',error=>{failure=error;});
      worker.once('exit',code=>{
        if(failure||code)reject(failure??Error('Updated queue worker exited with code '+code+'.'));
        else resolve(request);
      });
    });
    if(!next)return;
    nonce=next.nonce;
    confirmation??=next.confirmation;
  }
}
