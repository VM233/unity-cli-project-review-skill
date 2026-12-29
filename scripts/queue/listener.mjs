import {randomUUID} from 'node:crypto';
import {clockMs,statusTimeoutMs} from './compiler-timing.mjs';
import {nativeJobFailed} from '../unity-cli-client.mjs';
import {verifyFailedListener,failedListenerMessage,outsidePlay} from './listener-recovery.mjs';

// A project explicitly registers how to recognize its own saved listener.
// The queue owns both Editors across the handoff. No nested ticket is created.
export {outsidePlay};
export const idlePlay='verified idle listener in Play Mode';

// A prior observation can guide submission. Never probe, stop or certify an
// Editor from this path. Only the paired admission flow can acquire a host.
export function patchAdvice(side,scene){
  if(!/^[A-Za-z][\w-]{0,63}$/.test(side)||!scene?.startsWith('Assets/')||!scene.endsWith('.unity')||
     scene.split('/').some(p=>!p||/^[. ]|[. ~]$|[\\:*?"<>|\x00-\x1f]/.test(p)))return;
  const target=/^[\w./-]+$/.test(scene)?scene:"'"+scene.replaceAll("'","''")+"'";
  return 'A patch needs Edit Mode and cannot borrow a listener. Wait for normal exit. '+
    'For your unstarted independent patch, check plan replace <id> patch both. If authorized, use replace <id> begin both --exclusive --idle-listener '+
    side+' '+target+' --wait, take <id> when ready, recheck the original source and apply only while held, then finish <id> compile.';
}

export function patchListeners(db,masks,mask){
  const found=new Map();
  for(const [table,live] of [['listener_handoffs',true],['listener_origins',false]]){
    if(!db.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table))continue;
    const rows=live?db.sql("SELECT h.side,h.scene,h.stage,j.seq FROM listener_handoffs h JOIN jobs j USING(id) "+
      "WHERE j.finished IS NULL AND h.stage<>'restored' ORDER BY j.seq DESC").all():
      db.sql('SELECT o.side,o.scene,o.observed,j.seq FROM listener_origins o JOIN jobs j USING(id)').all();
    for(const {side,scene,seq,observed,stage} of rows){
      if(found.has(side)||!(masks[side]&mask))continue;
      const advice=patchAdvice(side,scene);
      if(advice)found.set(side,{side,scene,seq,observed,stage,source:live?'pending-restoration':'last-observation',advice});
    }
  }
  if(found.size)return [...found.values()];
}

export function warnPatchListeners(items,reported=new Set()){
  for(const item of items??[]){
    const key=['patch',item.side,item.seq,item.source].join('/');
    if(reported.has(key))continue;
    reported.add(key);
    console.error('Possible listener on '+item.side+' ('+item.source+' #'+item.seq+'). Current state not checked. '+item.advice);
  }
}

// Only a failed status lookup is inconclusive. A host probe, a state
// read or any contrary observation invalidates the original pair.
export function discoveryGap(snapshot,current){
  if(current.length!==snapshot.length||!current.some(s=>s.pending))return false;
  return snapshot.every(old=>{
    const s=current.find(row=>row.side===old.side);
    if(!s||s.closed||s.pid!=null&&s.pid!==old.pid)return false;
    if(s.pending)return !s.pendingStep&&['cli_deadline','STATUS_ALL_UNREACHABLE',
      'STATUS_PIPELINE_LOAD_PENDING'].includes(s.pendingCode);
    return s.pid===old.pid&&s.scene===old.scene&&s.stable&&s.paused===false&&s.dirty===false&&
      s.playing===old.playing&&(!s.playing||s.idleHost===true);
  });
}

export function listenerIssue({side,scene},states,before,requirePlaying=false){
  if(states.length!==2||!states.some(s=>s.side===side)||!states.some(s=>s.side!==side))
    throw Error('Check both Editors before changing an idle listener.');
  for(const s of states){
    const old=before?.find(item=>item.side===s.side);
    if(s.pending)return s.side+' '+(s.busy??'Unity CLI temporarily unreachable');
    if(s.closed||!Number.isInteger(s.pid))throw Error(s.side+' Editor unavailable for idle listener handoff.');
    if(old&&(old.pid!==s.pid||old.scene!==s.scene))throw Error(s.side+' Editor instance or scene changed.');
    if(s.side!==side&&s.playing)return s.side+' '+outsidePlay;
    if(!s.stable||s.paused!==false)return s.side+' busy, paused or changing Play Mode';
    if(s.dirty!==false||!s.scene)throw Error(s.side+' needs a saved scene for idle listener handoff.');
    if(s.side===side){
      if(old&&old.playing!==s.playing)throw Error('Listener state changed before acquisition.');
      if(s.playing){
        if(scene&&s.scene!==scene)throw Error('Unexpected idle listener scene.');
        if(s.idleHost!==true)return side+' '+outsidePlay+'. No verified idle listener.';
      }else if(requirePlaying)throw Error('Expected a running idle listener.');
    }
  }
  return '';
}

// Collect wall times alongside the original calls, without a second probe
// or a database round trip between the last idle check and the stop.
export function listenerTimer(db,id){
  const timing={};
  let changed=false;
  async function measure(phase,key,action){
    const group=timing[phase]??={};
    const start=Date.now();
    try{return await action();}
    finally{
      group[key]=(group[key]??0)+Math.max(0,Date.now()-start);
      changed=true;
    }
  }
  function save(){
    if(!changed)return;
    try{
      db.sql('UPDATE listener_times SET timing=? WHERE id=? AND EXISTS (SELECT 1 FROM jobs WHERE id=? AND pid=?)')
        .run(JSON.stringify(timing),id,id,process.pid);
      changed=false;
    }catch{/* Optional diagnostics cannot change listener ownership. */}
  }
  return {measure,save};
}

export function listenerHandoff({db,id,token,runtime,policy,original,mask,nativeJob,inspectHost,timer}){
  const {side,scene}=policy;
  const measure=timer?.measure??((_phase,_key,run)=>run());
  const host=original.find(s=>s.side===side);
  const same=s=>s?.side===side&&s.pid===host.pid&&s.scene===scene&&s.dirty===false&&
    s.stable&&s.paused===false&&!s.closed&&!s.pending;

  async function invoke(action){
    const client=runtime.listenerClient(side);
    try{
      await nativeJob(async settled=>{
        const receipt=await client.automation('vm_auto_editor_play_mode',
          {action,idempotencyKey:randomUUID()},{timeoutMs:60000});
        if(!receipt.polling){
          if(receipt.result?.isPlaying!==(action==='play')||action==='stop'&&receipt.result.changed===false)
            throw Error('No confirmed transition.');
          return;
        }
        db.listenerReceipt(id,token,action,receipt.polling);
        const deadline=Date.now()+300000;
        while(Date.now()<deadline){
          let state;
          try{state=await client.poll(receipt.polling,{timeoutMs:60000});}
          catch(error){if(!runtime.pendingEditor(error))throw error;}
          if(state?.status==='succeeded'){
            if(action==='stop'&&state.result?.changed===false)throw Error('Listener was already stopped.');
            return;
          }
          if(nativeJobFailed(state?.status)){
            settled();
            throw Error('Listener transition '+state.status);
          }
          await runtime.pause(1000);
        }
        throw Error('Listener operation deadline elapsed.');
      },db,id,token);
    }catch{
      // Never leak a raw native response (including its poll capability).
      throw Error('Listener '+action+' not confirmed. Check the original native operation. Do not replay.');
    }finally{client.close();}
  }

  async function readHost(expectReady=false){
    const now=runtime.now??Date.now;
    const deadline=now()+180000;
    for(;;){
      const [s]=await runtime.inspectEditors(mask,undefined,{before:original});
      if(expectReady&&same(s)&&s.playing&&s.failedHost===true&&s.idleHost===false)
        throw Error(failedListenerMessage);
      if(same(s)&&(!expectReady||s.playing&&s.idleHost===true))return s;
      const detail=s?.pending&&s.busy?' '+s.busy:'';
      if(!s||s.closed||!s.pending&&(s.pid!==host.pid||s.stable&&!same(s))||now()>=deadline)
        throw Error('Cannot verify the original saved listener Editor.'+detail+' Check it before recovery.');
      if(detail)db.note(id,'Checking '+side+' listener.'+detail);
      await runtime.pause(1000);
    }
  }

  async function resume(){
    const state=await measure('restore','beforePlayMs',()=>readHost());
    if(!state.playing){
      db.listenerStep(id,token,'restoring');
      await measure('restore','playMs',()=>invoke('play'));
    }
    const restored=state.playing?state:await measure('restore','verifyIdleMs',()=>readHost(true));
    if(!restored.playing||restored.idleHost!==true)
      throw Error('The original idle listener could not be verified after restoration.');
    db.listenerStep(id,token,'restored');
    db.rememberListener(id,token,restored);
    timer?.save();
  }

  return {
    async acquire(reborrow=false){
      // The peer inspection can outlive the first host read. A new world
      // or session must still veto admission before a mutation is reserved.
      const probe=runtime.listenerClient(side);
      try{
        if(await measure('acquire','verifyIdleMs',()=>inspectHost(probe,side))!==true)throw Error('Listener no longer idle. Migration not granted.');
      }finally{probe.close();}
      if(reborrow)db.reborrowListener(id,token,host);
      else if(!db.beginListener(id,token,host,original.find(s=>s.side!==side)))return;
      // From here on cancellation must not release a possibly dispatched job.
      await measure('acquire','stopMs',()=>invoke('stop'));
      db.listenerStep(id,token,'stopped');
      timer?.save();
      try{
        if((await measure('acquire','verifyEditMs',()=>readHost())).playing)throw Error('Listener did not return to Edit Mode.');
        const expected=original.map(s=>s.side===side?{...s,playing:false,idleHost:false}:s);
        // A confirmed stop already owns both Editors. Keep this ticket and
        // replace the entire read-only observation once, never the stop.
        const counters=()=>measure('acquire','refreshAfterMs',()=>runtime.refreshState(3,expected));
        let states=await counters();
        let editors=await measure('acquire','pairAfterMs',()=>runtime.inspectEditors(3,undefined,{before:expected}));
        const sealed=()=>db.window(id)?.loaded===null&&db.listener(id)?.stage==='stopped'&&
          db.ownsWorker(id,token)&&!db.writer(3);
        if(!reborrow&&discoveryGap(expected,editors)&&sealed()){
          states=await counters();
          const recoveryUntil=clockMs()+statusTimeoutMs;
          editors=await measure('acquire','pairAfterRecheckMs',()=>
            runtime.inspectEditors(3,undefined,{before:expected,recoveryUntil}));
          if(clockMs()>recoveryUntil||!sealed())throw Error('Listener discovery recheck expired after stop.');
        }
        const issue=listenerIssue(policy,editors,expected);
        if(issue)throw Error(issue);
        return {editors,states};
      }catch(error){
        // No writer has acquired the migration yet. A late external Play must
        // not leave the listener offline while we wait for the client to exit.
        if(reborrow)throw error;
        await resume();
        db.complete(id,'failed',{reason:'Migration not granted. Listener restored. '+error.message});
      }
    },
    async recover(inspectFailedHost){
      await verifyFailedListener({db,id,token,runtime,original,host,inspectFailedHost});
      await invoke('stop');
      db.listenerStep(id,token,'stopped');
      if((await readHost()).playing)throw Error('Failed listener did not return to Edit Mode.');
      const expected=original.map(s=>({...s,playing:false,idleHost:false}));
      const states=await runtime.refreshState(3,expected);
      if(!expected.every(s=>states.some(r=>r.side===s.side&&r.manual===true)))
        throw Error('Manual refresh no longer active after stopping the failed listener.');
      const editors=await runtime.inspectEditors(3,undefined,{before:expected});
      const issue=listenerIssue(policy,editors,expected);
      if(issue)throw Error(issue);
      return {editors,states};
    },
    async finish(){
      db.listenerStep(id,token,'checking_restore');
      await resume();
    }
  };
}
