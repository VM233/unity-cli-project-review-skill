import {randomUUID} from 'node:crypto';

// A project explicitly registers how to recognize its own saved listener.
// The queue owns both Editors across the handoff. No nested ticket is created.
export const outsidePlay='in Play Mode or hosting a world (outside this queue, origin unknown)';
export const idlePlay='verified idle listener in Play Mode';

export function listenerIssue({side,scene},states,before,requirePlaying=false){
  if(states.length!==2||!states.some(s=>s.side===side)||!states.some(s=>s.side!==side))
    throw Error('Check both Editors before changing an idle listener.');
  for(const s of states){
    const old=before?.find(item=>item.side===s.side);
    if(s.pending)return s.side+' Unity CLI temporarily unreachable';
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

export function listenerHandoff({db,id,token,runtime,policy,original,mask,nativeJob,inspectHost}){
  const {side,scene}=policy;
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
          if(['cancelled','failed','interrupted'].includes(state?.status)){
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
    const deadline=Date.now()+180000;
    for(;;){
      const [s]=await runtime.inspectEditors(mask);
      if(same(s)&&(!expectReady||s.playing&&s.idleHost===true))return s;
      if(!s||s.closed||!s.pending&&(s.pid!==host.pid||s.stable&&!same(s))||Date.now()>=deadline)
        throw Error('Cannot verify the original saved listener Editor. Check it before recovery.');
      await runtime.pause(1000);
    }
  }

  async function resume(){
    const state=await readHost();
    if(!state.playing){
      db.listenerStep(id,token,'restoring');
      await invoke('play');
    }
    const restored=state.playing?state:await readHost(true);
    if(!restored.playing||restored.idleHost!==true)
      throw Error('The original idle listener could not be verified after restoration.');
    db.listenerStep(id,token,'restored');
    db.rememberListener(id,token,restored);
  }

  return {
    async acquire(){
      // The peer inspection can outlive the first host read. A new world
      // or session must still veto admission before a mutation is reserved.
      const probe=runtime.listenerClient(side);
      try{
        if(await inspectHost(probe,side)!==true)throw Error('Listener no longer idle. Migration not granted.');
      }finally{probe.close();}
      if(!db.beginListener(id,token,host))return;
      // From here on cancellation must not release a possibly dispatched job.
      await invoke('stop');
      db.listenerStep(id,token,'stopped');
      try{
        if((await readHost()).playing)throw Error('Listener did not return to Edit Mode.');
        const expected=original.map(s=>s.side===side?{...s,playing:false,idleHost:false}:s);
        const states=await runtime.refreshState(3);
        const editors=await runtime.inspectEditors(3);
        const issue=listenerIssue(policy,editors,expected);
        if(issue)throw Error(issue);
        return {editors,states};
      }catch(error){
        // No writer has acquired the migration yet. A late external Play must
        // not leave the listener offline while we wait for the client to exit.
        await resume();
        db.complete(id,'failed',{reason:'Migration not granted. Listener restored. '+error.message});
      }
    },
    async finish(){
      db.listenerStep(id,token,'checking_restore');
      await resume();
    }
  };
}
