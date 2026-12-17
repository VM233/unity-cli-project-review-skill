// Optional for paired tests which consult a read-only project command
// before entering Play. Only the original listener may be borrowed. This
// check cannot reserve the service against clients outside this queue.
import path from 'node:path';

export function borrowedListener(rule,{spec,roots,masks,entry,inspectEditors,pause,now=()=>performance.now(),note}){
  if(!rule||!spec.test||!spec.allowHost||spec.mask!==3||entry?.file!==spec.file)return;
  const {side,command,classify}=rule;
  if(!Object.hasOwn(roots,side)||!/^vm_pt_[a-z0-9_]+$/.test(command)||typeof classify!=='function')
    throw Error('Register the listener role, read-only project command and state classifier.');
  const old=entry.initialEditors?.[side],root=roots[side];
  if(!old?.playing)return;
  if(!Number.isSafeInteger(old.pid)||old.pid<1||!old.stable||!old.scene||old.dirty!==false||
     old.paused!==false||old.idleHost!==true||(spec.build&masks[side]))
    throw Error('Cannot borrow an unconfirmed listener.');
  const before=[{...old,side}];
  let first=true;
  const refuse=phase=>{throw Error(side+' listener '+(phase==='active'?'has an active or starting session':
    phase==='failed'?'reported a failure':phase==='closing'?'is still closing':'is not confirmed idle')+'. Play not requested.');};

  async function confirm(closing){
    // The drain window limits new probes. An in-flight official read retains
    // its own timeout. No retry on an active session or a missing identity.
    const until=now()+30000;
    let reported=false;
    try{
      for(;;){
        if(closing){
          if(!reported){note(side+' listener sessions are closing. Waiting for verified idle before Play.');reported=true;}
          if(now()+1000>=until)refuse('closing');
          await pause(1000);
          if(now()>=until)refuse('closing');
        }
        const [state]=await inspectEditors(masks[side],undefined,{before});
        if(state?.side!==side||state.pid!==old.pid||!state.stable||!state.playing||state.scene!==old.scene||
           state.dirty!==false||state.paused!==false)throw Error(side+' listener identity or Play state changed. Play not requested.');
        if(state.idleHost===true&&!state.failedHost&&!state.hostActivity)return;
        if(state.failedHost||state.hostActivity!=='closing')refuse(state.failedHost?'failed':state.hostActivity);
        closing=true;
      }
    }finally{if(reported)note('');}
  }
  return {
    // Claim a single ordinary read. Nested identity probes, later reads by
    // an active test and all other commands retain the raw CLI semantics.
    take(project,name,args){
      if(!first||name!==command||path.relative(root,project)||Object.keys(args??{}).length)return;
      first=false;
      return async read=>{
        let reply=await read();
        let phase=classify(reply.result);
        if(phase==='closing'){
          await confirm(true);
          // Return an actual fresh response. Never edit a busy reply to idle.
          reply=await read();
          phase=classify(reply.result);
        }
        if(phase!=='idle')refuse(phase);
        return reply;
      };
    },
    async beforePlay(project,play){
      if(!path.relative(root,project))throw Error('Cannot change Play on a borrowed listener.');
      if(!play)return;
      first=false;
      await confirm(false);
    }
  };
}
