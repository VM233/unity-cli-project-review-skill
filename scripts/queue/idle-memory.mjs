// Project-local, opt-in pressure relief for Windows worker processes.
// No Editor reservation. Activity invalidates authorizations, never the job.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {setTimeout as pause} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {MiB,minimumFree} from './compile-budget.mjs';
import {digest,alive} from './store.mjs';

const idle=120000,cooldown=1800000,windowMs=900000;
const mib=bytes=>Math.floor(bytes/MiB);
const pressure=bytes=>Number.isFinite(bytes)&&bytes>0&&bytes<minimumFree;
const helper=fileURLToPath(new URL('./idle-memory.ps1',import.meta.url));

export function powerShell(){
  if(process.platform!=='win32')throw Error('Idle memory release requires Windows.');
  const programs=process.env.ProgramFiles;
  for(const dir of [path.join(programs,'PowerShell','7'),...process.env.PATH.split(';')]){
    if(!path.isAbsolute(dir))continue;
    const name=path.join(dir,'pwsh.exe');
    if(!fs.existsSync(name))continue;
    const file=fs.realpathSync.native(name);
    if(file.toLowerCase().startsWith(programs.toLowerCase()+'\\')&&fs.statSync(file).isFile())return file;
  }
  throw Error('PowerShell 7 under Program Files is required.');
}

async function workerSample(editors,receive){
  const proc=spawn(powerShell(),['-NoLogo','-NoProfile','-NonInteractive','-File',helper],{
    windowsHide:true,cwd:path.dirname(helper),stdio:['pipe','pipe','ignore'],timeout:75000
  });
  const end=once(proc,'close').then(([code])=>code,()=>-1);
  proc.stdin.on('error',()=>{}); // A closed input is never an approval.
  const lines=createInterface({input:proc.stdout,crlfDelay:Infinity});
  try{
    proc.stdin.write(JSON.stringify({editors})+'\n');
    let count=0;
    for await(const line of lines){
      if(line.length>1024||++count>6)throw Error('Invalid idle helper reply.');
      const reply=await receive(JSON.parse(line));
      if(reply)proc.stdin.write(reply+'\n');
    }
    if(await end!==0)throw Error('Worker sample unavailable.');
  }finally{
    lines.close();
    proc.stdin.end();
  }
}

function launchWatcher(entry,entryArgs,root,nonce){
  const env={...process.env};
  for(const key of Object.keys(env))if(key.startsWith('UNITY_QUEUE_'))delete env[key];
  const watcher=spawn(process.execPath,[entry,...entryArgs,'_memory',nonce],{
    cwd:root,windowsHide:true,detached:true,stdio:'ignore',env
  });
  const started=once(watcher,'spawn');
  watcher.unref();
  return started;
}

export function idleMemory({roots,masks,entry,entryArgs,inspectEditors},
  {now=Date.now,free=os.freemem,sleep=pause,launch=launchWatcher,sample=workerSample,host=powerShell}={}){
  const roles=Object.keys(roots),binding=digest(JSON.stringify(roots));
  const policy=db=>db.sql('SELECT * FROM idle_memory WHERE slot=1 AND binding=?').get(binding);
  function activity(db){
    // A parked test holds no Editor. Exempt only a measured offline
    // build and same-product waiters, never checking, publishing, an
    // unconfirmed child, or a waiting request for the Editor itself.
    const jobs=db.sql(`SELECT j.seq,j.finished,j.state,j.requested,j.started,j.child,
      w.id AS sealed,p.mask,p.began,p.ended,p.phase,p.product,p.total,p.ticket,c.state AS last
      FROM jobs j LEFT JOIN test_preparations p ON p.id=j.id LEFT JOIN jobs c ON c.id=p.ticket
      LEFT JOIN refresh_windows w ON w.id=j.id ORDER BY j.seq`).all();
    const open=jobs.filter(j=>j.finished==null);
    const parked=open.filter(j=>j.state==='waiting'&&j.requested==='preparing'&&j.began!=null&&
      j.ended==null&&j.started==null&&j.child==null&&!j.sealed&&j.product&&(!j.ticket||j.last==='succeeded'));
    const builds=parked.filter(j=>j.phase==='building'&&j.total>0);
    const offline=parked.filter(j=>builds.includes(j)||j.phase==='waiting'&&
      builds.some(b=>b.product===j.product&&(b.mask&j.mask)!==0));
    const last=Math.max(0,...jobs.map(j=>j.finished??0),...offline.map(j=>j.began));
    const blockers=open.filter(j=>!offline.includes(j)).slice(0,4).map(({seq,state})=>({seq,state}));
    return {seq:jobs.at(-1)?.seq??0,ended:last||null,active:open.length-offline.length,blockers,offline:offline.length,
      identity:offline.map(j=>[j.seq,j.phase,j.ticket,j.product,j.began].join('/')).join(',')};
  }
  const due=(p,a)=>Math.max((a.ended??p.enabledAt)+idle,p.lastAt?p.lastAt+cooldown:0);
  function status(db){
    const exists=db.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='idle_memory'").get();
    const p=exists&&policy(db);
    if(!p)return {enabled:false};
    const current=activity(db),at=now(),bytes=free();
    const watching=p.nonce&&p.until>at&&(!p.pid||alive(p.pid));
    const phase=!p.enabledAt?'disabled':!watching?'dormant':current.active?'waiting-queue':
      p.lastAt&&at<p.lastAt+cooldown?'cooldown':at<due(p,current)?'waiting-idle':
      !pressure(bytes)?'waiting-pressure':'eligible';
    return {enabled:!!p.enabledAt,phase,active:current.active+current.offline,offlinePreparations:current.offline,freeMiB:mib(bytes),thresholdMiB:mib(minimumFree),
      ...(current.active?{blockedBy:current.blockers}:{}),idleSeconds:idle/1000,cooldownSeconds:cooldown/1000,
      watcherPid:watching?p.pid:null,watchingUntil:watching?p.until:null,eligibleAfter:p.enabledAt&&!current.active?due(p,current):null,
      last:p.summary?JSON.parse(p.summary):null};
  }
  function finish(db,nonce,summary){
    db.sql('UPDATE idle_memory SET nonce=NULL,pid=NULL,until=NULL,summary=? WHERE binding=? AND nonce=?')
      .run(JSON.stringify(summary),binding,nonce);
  }
  async function arm(db,explicit=false){
    const current=policy(db);
    if(!current?.enabledAt)return;
    if(!explicit&&activity(db).active)return;
    const nonce=randomUUID();
    const created=db.transaction(()=>{
      const p=policy(db),at=now();
      if(!p?.enabledAt)return false;
      const until=Math.max(at,p.lastAt?p.lastAt+cooldown:0)+windowMs;
      if(p.nonce&&p.until>at&&(!p.pid||alive(p.pid))){
        // A later drain can land just before an older timer expires. Keep
        // the same watcher but give this quiet interval its own full window.
        db.sql('UPDATE idle_memory SET until=MAX(until,?) WHERE binding=?').run(until,binding);
        return false;
      }
      db.sql('UPDATE idle_memory SET nonce=?,pid=NULL,until=? WHERE binding=?').run(nonce,until,binding);
      return true;
    });
    if(!created)return;
    try{await launch(entry,entryArgs,roots[roles[0]],nonce);}
    catch(error){
      finish(db,nonce,{at:now(),state:'watcher-unavailable'});
      if(explicit)throw error;
    }
  }
  async function configure(db,action){
    if(action==='disable'){
      db.sql('UPDATE idle_memory SET enabledAt=NULL,nonce=NULL,pid=NULL,until=NULL WHERE binding=?').run(binding);
    }else if(action==='enable'){
      host();
      db.sql(`INSERT INTO idle_memory(slot,binding,enabledAt) VALUES(1,?,?)
        ON CONFLICT(slot) DO UPDATE SET enabledAt=COALESCE(enabledAt,excluded.enabledAt)
        WHERE binding=excluded.binding`).run(binding,now());
      if(!policy(db))throw Error('Queue group changed. Verify its original memory policy.');
      await arm(db,true);
    }else throw Error('Use memory status, enable or disable.');
    return status(db);
  }

  // A running listener remains untouched. Only a proven idle registered
  // listener may coexist with a separate Editor whose children we examine.
  async function editors(db,before){
    const result=await Promise.allSettled(roles.map(async side=>{
      const [s]=await inspectEditors(masks[side],undefined,{before});
      if(s?.side!==side||!s.stable||s.dirty!==false||s.paused!==false||s.pending||s.closed||
         !Number.isSafeInteger(s.pid)||s.pid<1||typeof s.playing!=='boolean')
        throw Error('Unconfirmed Editor state.');
      if(s.playing&&!(s.idleHost===true&&db.sql('SELECT 1 FROM listener_origins WHERE side=? AND editor_pid=? AND scene=?')
        .get(side,s.pid,s.scene)))throw Error('Active Play.');
      if(before&&!before.some(old=>old.side===side&&old.pid===s.pid&&old.scene===s.scene&&old.playing===s.playing))
        throw Error('Editor changed.');
      return s;
    }));
    if(result.some(item=>item.status==='rejected'))throw Error('Editor busy or unconfirmed.');
    return result.map(item=>item.value);
  }

  async function attempt(db,nonce,initial){
    const start=now(),report={at:start,afterSeq:initial.seq,offlinePreparations:initial.offline,state:'skipped',freeBeforeMiB:mib(free()),workers:[]};
    const valid=()=>{
      const p=policy(db),a=activity(db),at=now();
      return p?.enabledAt&&p.nonce===nonce&&at<p.until&&at>=start&&at-start<120000&&
        !a.active&&a.seq===initial.seq&&a.ended===initial.ended&&a.identity===initial.identity&&!db.pendingBytes(at)&&pressure(free());
    };
    if(!valid())return report;
    let before;
    try{before=await editors(db);}
    catch{return {...report,state:'editor-busy-or-unconfirmed'};}
    const targets=before.filter(s=>!s.playing).map(s=>({root:roots[s.side],pid:s.pid}));
    if(!targets.length||!valid())return report;
    let confirmed=false,done=false,pending;
    try{
      await sample(targets,async message=>{
        if(done)throw Error('Unexpected helper reply.');
        if(message.event==='ready'&&!confirmed){
          if(!valid())return 'stop';
          try{await editors(db,before);}
          catch{report.state='editor-changed';return 'stop';}
          if(!valid())return 'stop';
          confirmed=true;
          return 'verify';
        }
        if(message.event==='offer'&&confirmed&&!pending&&report.workers.length<2){
          const {id,parent,kind,bytes}=message;
          const editor=before.find(s=>!s.playing&&s.pid===parent);
          if(!editor||!Number.isSafeInteger(id)||id<1||before.some(s=>s.pid===id)||
             !['import','burst'].includes(kind)||!Number.isSafeInteger(bytes)||bytes<256*MiB||
             report.workers.some(w=>w.pid===id))return 'stop';
          // The only critical section covers the final consent record.
          // Never hold SQLite over PowerShell, WMI, a timer or a CLI call.
          return db.transaction(()=>{
            if(!valid())return 'stop';
            pending={side:editor.side,pid:id,kind,beforeMiB:mib(bytes),state:'unconfirmed'};
            report.workers.push(pending);
            report.state='dispatched';
            db.sql('UPDATE idle_memory SET lastAt=?,summary=? WHERE binding=? AND nonce=?')
              .run(now(),JSON.stringify(report),binding,nonce);
            return 'release';
          });
        }
        if(message.event==='result'&&pending&&pending.pid===message.id&&Number.isSafeInteger(message.bytes)&&message.bytes>=0){
          pending.afterMiB=mib(message.bytes);
          pending.state=message.changed===true?'worker-changed':message.ok===true?'trimmed':'rejected';
          pending=undefined;
          return;
        }
        if(message.event==='done'&&!pending){
          if(Number.isSafeInteger(message.observed)&&message.observed>0&&message.observed<=32*targets.length&&
             Number.isSafeInteger(message.eligible)&&message.eligible>=0&&message.eligible<=message.observed){
            report.observedWorkers=message.observed;
            report.quietWorkers=message.eligible;
          }
          done=true;
          return;
        }
        throw Error('Invalid memory observation.');
      });
      if(done)report.state=report.workers.length?'completed':'no-quiet-worker';
      else if(pending)report.state='partial';
      else if(report.workers.length)report.state='stopped-after-response';
    }catch{report.state=report.workers.length?'partial':'helper-unavailable';}
    report.freeAfterMiB=mib(free());
    return report;
  }

  async function watch(db,nonce){
    if(!nonce||!db.sql('UPDATE idle_memory SET pid=? WHERE binding=? AND nonce=? AND pid IS NULL AND enabledAt IS NOT NULL')
      .run(process.pid,binding,nonce).changes)return;
    let result={at:now(),state:'not-due'},retry;
    try{
      for(;;){
        const p=policy(db),at=now();
        if(!p?.enabledAt||p.nonce!==nonce||p.until<=at)return;
        const a=activity(db),ready=due(p,a);
        if(retry){
          // One fresh observation only. No consent, PID or worker sample
          // survives the delay, and other jobs never wait for this timer.
          if(a.active||a.seq!==retry.seq||a.ended!==retry.ended||a.identity!==retry.identity){
            retry=undefined;
          }else if(!pressure(free())||db.pendingBytes(at))return;
          else if(at<retry.at){await sleep(Math.min(p.until-at,retry.at-at));continue;}
        }
        result={at,state:a.active?'queue-busy':at<ready?'not-due':'no-pressure'};
        if(!a.active&&at>=ready&&pressure(free())&&!db.pendingBytes(at)){
          result=await attempt(db,nonce,a);
          if(retry)result.recheckedAfter=retry.first;
          if(result.workers.length)return;
          if(activity(db).seq!==a.seq){retry=undefined;continue;}
          if(!retry&&result.state==='no-quiet-worker'&&result.observedWorkers&&
             result.quietWorkers===0&&now()+idle<p.until){
            retry={seq:a.seq,ended:a.ended,identity:a.identity,at:now()+idle,first:result.at};
            continue;
          }
          return;
        }
        await sleep(Math.max(1,Math.min(p.until-at,!a.active&&ready>at?ready-at:30000)));
      }
    }catch{result={at:now(),state:'unavailable'};}
    finally{finish(db,nonce,result);}
  }
  return {status,configure,arm,watch};
}
