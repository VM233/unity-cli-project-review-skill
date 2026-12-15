// Observations only. Neither an Editor log nor a timer can authorize release.
import {startEvidence,readLogDelta} from './test-evidence.mjs';

export const clockMs=()=>Math.round(performance.timeOrigin+performance.now());

// A slow read already consumed the polling interval. Never overlap probes.
export async function waitForNextProbe(start,interval,deadline,sleep,now){
  const ms=Math.min(start+interval,deadline)-now();
  if(ms>0)await sleep(ms);
}

// Poll each Editor on its own clock. When retrying one side, repeat a peer
// read only if that read has already finished. The final successful reads
// must overlap. No detached probes and at most one pending call per Editor.
export async function verifyEditors({sides,read,issue,observers,interval,now,sleep,note}){
  const deadline=now()+180000;
  const active=new Set(),ready=new Map(),blocked=new Map();
  let failure;
  function launch(side){
    const task=poll(side).catch(error=>{failure??=error;});
    active.add(task);
    task.then(()=>active.delete(task));
  }
  async function poll(side){
    while(!failure){
      const started=now(),record=observers.get(side);
      record?.('status');
      const state=await read(side,step=>record?.(step));
      if(failure)return;
      const reason=issue(state);
      if(record?.('observed',state))observers.delete(side);
      if(!reason){
        ready.set(side,state);
        if(blocked.delete(side))note([...blocked.values()].join(', '));
        return;
      }
      blocked.set(side,reason);
      note([...blocked.values()].join(', '));
      if(now()>=deadline)throw Error(reason);
      await waitForNextProbe(started,interval,deadline,ms=>{
        record?.('retry_timer');
        return sleep(ms);
      },now);
      if(failure)return;
      for(const peer of sides)if(ready.delete(peer))launch(peer);
    }
  }
  for(const side of sides)launch(side);
  while(active.size)await Promise.all(active);
  if(failure)throw failure;
  return sides.map(side=>ready.get(side));
}

function engineTimes(root,starts){
  const observed=[];
  for(const start of starts){
    const sample={file:start.name};
    // An Editor can import more than once. Never pick one arbitrarily or
    // add a nested domain reload to the refresh which contains it.
    function observe(key,ms){
      if(Number.isSafeInteger(ms))sample[key]=key in sample?null:ms;
    }
    const delta=readLogDelta(root,start,line=>{
      let match;
      if((match=/^\*\*\* Tundra build (?:success|failed) \(([\d.]+) seconds/.exec(line)))
        observe('tundraMs',Math.round(Number(match[1])*1000));
      else if((match=/^Domain Reload Profiling:\s*(\d+)ms/.exec(line)))
        observe('domainReloadMs',Number(match[1]));
      else if((match=/^Asset Pipeline Refresh .*Total:\s*([\d.]+) seconds .*ForceDomainReload/.exec(line)))
        observe('reloadRefreshMs',Math.round(Number(match[1])*1000));
    });
    if(delta.state==='clear'&&Object.keys(sample).length>1)observed.push(sample);
  }
  return observed.length===1?observed[0]:{reason:observed.length?'Multiple active logs.':'No verified timing lines.'};
}

export function editorWait(editor){
  if(editor.pending)return 'Unity CLI temporarily unreachable'+(editor.pendingCode?' ('+editor.pendingCode+')':'');
  if(editor.closed)return 'Editor closed';
  if(editor.playing||editor.paused)return 'Editor playing or paused';
  if(!editor.stable)return editor.busy||'Editor not idle';
  if(editor.paused!==false)return 'Pause state unconfirmed';
  return '';
}

// One instance per actual recompile, including independent migration passes.
// Keep the active child separate from historical process IDs and probe times.
export function compilerTiming(root,side,child,now=clockMs){
  const logs=['Editor.log','EditorCli.log'].map(name=>startEvidence(root,side,undefined,name));
  const start=now();
  const timing={cliStartedAt:start,step:'recompile',stepSince:start,spentMs:{}};
  let phase='compiling',reason='';
  const send=(pid=null)=>child(pid,{side,phase,reason,timing});
  function move(step,at){
    const {step:prior,stepSince,spentMs}=timing;
    spentMs[prior]=(spentMs[prior]??0)+at-stepSince;
    timing.step=step;
    timing.stepSince=at;
    if(step==='status'){
      timing.firstProbeAt??=at;
      timing.exitToProbeMs=timing.firstProbeAt-timing.cliExitedAt;
      timing.probes=(timing.probes??0)+1;
    }
  }
  function stable(at){
    timing.firstStableAt??=at;
    timing.exitToStableMs=timing.firstStableAt-timing.cliExitedAt;
  }
  function check(step,unmet='',pid=null){
    const at=now();
    phase='confirming';
    if(timing.confirmingAt==null)timing.lastUnmet='Zero errors but compilationFailed=true. Awaiting a new domain and clean status.';
    timing.confirmingAt??=at;
    if(step==='vm_pt_queue_refresh_state')stable(at);
    if(step==='recompile_status')timing.statusPid=pid;
    if(unmet)timing.lastUnmet=unmet;
    move(step,at);
    send(pid);
  }
  function verdict(result,message='',unresolvedPid=null){
    const at=now();
    phase=result;
    reason=message;
    if(timing.confirmingAt!=null)timing.confirmationMs=at-timing.confirmingAt;
    move(result==='uncertain'?null:'awaiting_editor_check',at);
    send(unresolvedPid);
  }
  function inspect(step,editor){
    const at=now();
    if(editor){
      const unmet=editorWait(editor);
      if(unmet){
        timing.lastUnmet=unmet;
        move('retry_editor_check',at);
      }else{
        stable(at);
        timing.verifiedAt=at;
        timing.exitToVerifiedMs=at-timing.cliExitedAt;
        move(null,at);
        timing.engine=engineTimes(root,logs);
      }
    }else move(step,at);
    send();
    return timing.verifiedAt!=null;
  }
  return {
    started(pid){timing.cliPid=pid;send(pid);},
    exited(){
      const at=now();
      timing.cliExitedAt=at;
      timing.cliMs=at-start;
      move('read_result',at);
      send();
    },
    check,verdict,inspect
  };
}
