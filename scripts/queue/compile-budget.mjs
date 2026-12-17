import os from 'node:os';

export const MiB=1024**2;
export const minimumFree=4096*MiB;
export const recoveredFree=minimumFree+1024*MiB;
export const memoryReason='Less than 4 GiB available. Recheck for 5 GiB across three 2-second samples.';
export const reloadReason='Low memory during domain reload.';
export const availableBytes=()=>Math.min(os.freemem(),process.availableMemory());

// Live display only. Never turn a historical admission reason or a low
// physical memory sample into a new dependency on the peer.
export function compilerActivity(seq,compilers){
  const steps=[];
  for(const {side,phase,reason,timing} of compilers){
    const peer=timing?.peerCheck?.step;
    const step=peer||timing?.step||undefined;
    const active=['waiting','preparing','compiling','confirming'].includes(phase);
    if(!active&&!step)continue;
    steps.push({side,phase:active?phase:peer?'rechecking':'verifying',step,
      ...(phase==='waiting'&&reason?.startsWith(reloadReason)?{waitingFor:'memory-or-reload'}:
        phase==='waiting'&&reason?.includes(memoryReason)?{waitingFor:'memory-or-peer'}:{})});
  }
  if(!steps.length)return;
  let freePhysicalMiB;
  try{
    const free=os.freemem();
    if(Number.isFinite(free)&&free>=0)freePhysicalMiB=Math.floor(free/MiB);
  }catch{/* Displaying a step does not require a memory reading. */}
  return {seq,steps,freePhysicalMiB};
}

export function compilerActivityLabel(activity){
  if(activity)return '#'+activity.seq+' '+activity.steps.map(({side,phase,step,waitingFor})=>
    [side,phase,waitingFor,step].filter(Boolean).join(' ')).join(', ');
}

// Only low memory is reversible. A missed sample is not evidence of sustained
// recovery. One timer and one completion handler per pair, never a promise
// race on each tick retaining a chain of callbacks on the slow compiler.
export function waitForHeadroom(first,check){
  return new Promise(resolve=>{
    let consecutive=0,last=performance.now();
    const timer=setInterval(()=>{
      const now=performance.now();
      if(now-last>3000)consecutive=0;
      last=now;
      try{consecutive=check()?consecutive+1:0;}
      catch{consecutive=0;}
      if(consecutive===3){clearInterval(timer);resolve();}
    },2000);
    const end=()=>{clearInterval(timer);resolve();};
    first.then(end,end);
  });
}

// A single lane keeps an offline build progressing. Only extra lanes can
// borrow surplus above the recovery margin. Estimate resident memory before
// newly launched processes have faulted in their working sets.
export function offlineGrant(active,remaining,workerMiB,free,editorBusy){
  if(![active,remaining,workerMiB].every(Number.isSafeInteger)||active<0||
    remaining<1||remaining+active>4||workerMiB<1||workerMiB>4096)
    throw Error('Invalid offline compiler request.');
  const spare=Number.isFinite(free)?Math.max(0,Math.floor((free-recoveredFree)/(workerMiB*MiB))):0;
  const grant=Math.min(remaining,Math.max(active?0:1,editorBusy?0:spare));
  return {grant,editorBusy,freeMiB:Math.max(0,Math.floor(free/MiB)),workerMiB};
}
