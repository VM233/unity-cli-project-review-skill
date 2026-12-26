// Recover a failed startup only under the original ticket. Never turn
// a missing reply, historical PID or merely unready listener into a stop.
import {digest,owner} from './store.mjs';
import {endReviewWait} from './hold-progress.mjs';

export const outsidePlay='in Play Mode or hosting a world (outside this queue, origin unknown)';

function receipt(db,id){
  const row=db.sql("SELECT polling FROM listener_receipts WHERE id=? AND action='play'").get(id);
  const poll=row&&JSON.parse(row.polling),args=poll?.arguments;
  if(poll?.command!=='vm_job_status'||args?.job_type!=='play-mode-transition'||
     !args.job_id||!args.job_access_token)throw Error('Missing original Play job receipt. Do not retry Play.');
  return poll;
}

export const failedListenerMessage='Listener startup failed with no world or sessions. Check the host failure. '+
  'Only the original owner may use recover-listener after verification.';

// Share the local preconditions with the inbox. Actual recovery repeats them
// under the transaction, then checks the native job and both live Editors.
function recoveryPeer(db,row,args,roles){
  const id=row.id,host=db.listener(id),compilers=db.compilers(id,false);
  if(row.kind!=='migration'||row.mask!==3||row.state!=='review'||row.requested!==null||row.child||
     !row.started||!row.pid||db.hasLiveProcess(row)||host?.stage!=='restoring'||!db.window(id)?.loaded||
     db.writer(3)||db.sql("SELECT 1 FROM migration_repairs WHERE id=? AND state IN ('writing','interrupted')").get(id)||
     roles.length!==2||!roles.includes(host.side)||!roles.every(side=>compilers.some(c=>c.side===side&&
       c.phase==='succeeded'&&c.finishedAt&&!c.pid&&c.editorCheck==='verified')))
    throw Error('Requires a stopped, reviewed paired migration with verified compilers and no unresolved native work.');
  receipt(db,id);
  const saved=db.listenerPeer(id),side=roles.find(s=>s!==host.side);
  const peer=args.length===4?{side,pid:Number(args[1]),scene:args[2]}:saved;
  if(!peer||peer.side!==side||!Number.isSafeInteger(peer.pid)||peer.pid<1||peer.pid===host.editorPid||
     !peer.scene?.startsWith('Assets/')||!peer.scene.endsWith('.unity')||peer.scene.includes('\\')||
     peer.scene.split('/').some(s=>!s||s==='.'||s==='..')||saved&&(peer.pid!==saved.pid||peer.scene!==saved.scene))
    throw Error('Provide the verified original peer via --peer <PID> Assets/...unity. Do not guess its identity.');
  return peer;
}

export function listenerFailureAdvice(db,row,roles,host,live){
  if(row.kind!=='migration'||host?.stage!=='restoring'||row.reason!==failedListenerMessage)return;
  const notice={observed:'failed-empty-host',side:host.side,inspect:['status',row.id],
    verify:'Inspect the host failure and original Play result. Confirm the same saved Editors, uninterrupted Play, no world and zero sessions.'};
  if(live||row.requested!==null||!db.constructor.listenerRecoveryEnabled)return notice;
  try{
    recoveryPeer(db,row,['--verified'],roles);
    notice.afterVerification=['recover-listener',row.id,'--verified'];
  }catch{
    // A legacy or incomplete record must not suggest a stop or expose poll data.
  }
  return notice;
}

export function reserveRecovery(db,id,token,args,roles,inspectFailedHost){
  if(!inspectFailedHost||process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
    throw Error('Recover from the owning conversation with a registered failed-listener check.');
  if(!(args.length===1||args.length===4&&args[0]==='--peer')||args.at(-1)!=='--verified')
    throw Error('Use recover-listener <id> [--peer <original PID> <scene>] --verified.');
  return db.transaction(()=>{
    const peer=recoveryPeer(db,db.mine(id),args,roles);
    // Remain occupied through worker startup. Rotate ownership so delayed
    // workers from previous attempts cannot adopt or complete this attempt.
    if(!db.sql("UPDATE jobs SET state='running',pid=?,proof=?,reason='Checking failed listener' "+
      "WHERE id=? AND owner=? AND state='review'").run(process.pid,digest(token),id,owner).changes)
      throw Error('Listener ticket changed.');
    endReviewWait(db,id);
    return {parent:process.pid,peer};
  });
}

// Only a paused or timed-out interval *after* a settled compilation is
// recoverable here. A stopped listener is not a failed Play transition.
const expired='Migration incomplete. Verify the source and repair before resolving.';
const resumeReason='Validating original migration Editors';
const paused='Migration paused by its owner for transfer.';
export function parkForTransfer(db,id,roles,args){
  if(args.length!==1||args[0]!=='--verified'||process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
    throw Error('Use handoff park <held migration> --verified after stopping all writes.');
  const row=db.mine(id);
  if(row.state!=='held'||row.kind!=='migration')throw Error('Only the owner of a held migration can park it.');
  const guard=current=>!!resumeCandidate(db,{...current,state:'review',reason:paused},roles);
  if(!db.complete(id,'review',{...db.result(id),reason:paused,reviewOwner:owner,reviewCheck:guard},['held']))
    throw Error('Requires a settled compiler pass, saved original Editor identities and no open writer.');
  return {id,state:'review',next:'No more writes. Wait for the worker to exit before handoff.'};
}
const valid=e=>e&&Number.isSafeInteger(e.pid)&&e.pid>0&&typeof e.scene==='string'&&
  e.scene.startsWith('Assets/')&&e.scene.endsWith('.unity')&&e.scene.length<=512&&
  !e.scene.includes('\\')&&!e.scene.split('/').some(p=>!p||p==='.'||p==='..');
export function rememberEditors(db,id,token,editors){
  if(!editors.length||!editors.every(e=>valid(e)&&e.stable===true&&e.playing===false&&e.paused===false&&
     e.dirty===false&&!e.closed&&!e.pending))return;
  if(!db.ownsWorker(id,token))throw Error('Lost original migration worker.');
  const saved=editors.map(({side,pid,scene})=>({side,pid,scene}));
  db.sql("INSERT INTO migration_editors SELECT id,? FROM jobs WHERE id=? AND state='held' AND kind='migration'")
    .run(JSON.stringify(saved),id);
}

// A CLI verdict and a stable Editor are separate facts. Keep the original
// verdict and its incomplete check. Never use this path for transfer or
// infer a terminal result from worker death, elapsed time or logs.
function drainedReload(db,row,sides,compilers,retry){
  const pass=db.sql('SELECT since FROM migration_pauses WHERE id=?').get(row.id);
  if(!pass||compilers.length!==sides.length)return false;
  let timeout=false;
  for(const side of sides){
    const c=compilers.find(e=>e.side===side),t=c?.timing;
    if(!c||!['succeeded','failed'].includes(c.phase)||c.pid||!c.finishedAt||c.finishedAt<pass.since||
       !['completed','up_to_date'].includes(t?.cliStatus)||!(t.cliStartedAt>=pass.since)||
       !(t.cliExitedAt>=t.cliStartedAt)||t.exitToResultMs==null)return false;
    if(c.editorCheck==='verified')continue;
    if(c.editorCheck!=='unconfirmed')return false;
    const probe=t.peerCheck??t;
    // Older workers reported the final busy read instead of tagging the
    // deadline. Require the exact recorded reason and an exhausted window.
    const timedOut=probe.step==='verification_timeout'||probe.step==='retry_editor_check'&&t.postCliElapsedMs>=180000;
    // The public obstacle omits the CLI code for a pending Pipeline. The
    // private timing keeps it. Accept only these precise structured waits.
    const pending=row.reason===side+' Unity CLI temporarily unreachable'&&
      /^Unity CLI temporarily unreachable \(STATUS_(?:PIPELINE_LOAD_PENDING|ALL_UNREACHABLE)\)$/.test(probe.lastUnmet);
    // A previously verified side can enter Play while the peer reloads.
    // Accept this exact timeout only for another owner-initiated read.
    // verifyStoppedEditors still rejects Play on either saved Editor.
    const play=probe.step==='verification_timeout'&&probe.lastUnmet==='Editor playing or paused'&&
      row.reason===side+' '+outsidePlay;
    if(timedOut&&probe.lastUnmet&&(retry||pending||play||row.reason===side+' '+probe.lastUnmet))timeout=true;
  }
  return timeout;
}

export function resumeCandidate(db,row,roles,allowReload=false){
  const retry=row.reason==='Recovery worker did not start.'||row.reason?.startsWith('Migration resume check failed. ');
  const reload=allowReload&&['checkpoint','final'].includes(row.requested);
  if(row.kind!=='migration'||row.state!=='review'||row.child||!row.started||!row.pid||
     !reload&&(row.requested!==null||row.reason!==expired&&row.reason!==paused&&!retry))return;
  const {id}=row,host=db.listener(id),sides=roles.filter((_,i)=>row.mask&(1<<i));
  if(!sides.length||row.mask>=(1<<roles.length)||db.writer(row.mask)||!db.window(id)?.loaded)return;
  let original;
  if(host){
    const peer=db.listenerPeer(id);
    if(row.mask!==3||host.stage!=='stopped'||!peer)return;
    original=[{side:host.side,pid:host.editorPid,scene:host.scene},peer];
  }else{
    if(!db.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='migration_editors'").get())return;
    const saved=db.sql("SELECT editors FROM migration_editors WHERE id=?").get(id);
    if(!saved)return;
    original=JSON.parse(saved.editors);
  }
  if(original.length!==sides.length||!sides.every(side=>original.some(e=>e.side===side&&valid(e)))||
     new Set(original.map(e=>e.pid)).size!==sides.length)return;
  const hold=db.sql('SELECT event,reviewAt FROM edit_holds WHERE id=?').get(id);
  if(!hold?.reviewAt||!reload&&!['checkpoint-complete','repair-needed'].includes(hold.event)||row.reason===expired&&hold.reviewAt>Date.now()||
     db.sql("SELECT 1 FROM migration_repairs WHERE id=? AND state IN ('writing','interrupted')").get(id))return;
  const compilers=db.compilers(id,false);
  // An interrupted first pass can still be waiting in awaitStable,
  // before a single compiler was registered. A read timeout must not
  // expose the unfinished checkout to the following edit or test.
  if(reload&&hold.event==='granted'&&compilers.length===0&&
      db.sql('SELECT 1 FROM migration_pauses WHERE id=?').get(id)){
    const beforeFirst=host&&row.requested==='checkpoint'&&
      (retry||row.reason===db.listenerPeer(id).side+' '+outsidePlay);
    const available=new Set(sides);
    const deadline=row.reason?.split(', ').every(wait=>{
      const role=sides.find(side=>wait===side+' Unity CLI temporarily unreachable (cli_deadline)'||
        wait===side+' vm_auto_editor_state temporarily unavailable (cli_deadline)');
      return role!==undefined&&available.delete(role);
    });
    if(beforeFirst||deadline||retry)return {host,beforeFirst:!!beforeFirst,
      original:sides.map(side=>({...original.find(e=>e.side===side),playing:false}))};
  }
  if(reload){
    if(!drainedReload(db,row,sides,compilers,retry))return;
  }else if(!sides.every(side=>compilers.some(c=>c.side===side&&['succeeded','failed'].includes(c.phase)&&
      !c.pid&&c.finishedAt&&c.editorCheck==='verified')))return;
  return {host,original:sides.map(side=>({...original.find(e=>e.side===side),playing:false}))};
}

export function reserveResume(db,id,token,args,roles,inspectHost){
  const reborrow=args.length===2&&args[1]==='--reborrow-idle';
  if(!reborrow&&args.length!==1||args[0]!=='--verified'||process.env.UNITY_QUEUE_TICKET||
     process.env.UNITY_QUEUE_PREPARING_TEST)throw Error('Use resume-migration <id> --verified from the original owner.');
  return db.transaction(()=>{
    const row=db.mine(id),candidate=resumeCandidate(db,row,roles,true);
    if(!candidate||reborrow&&!candidate.beforeFirst||candidate.host&&!inspectHost||db.hasLiveProcess(row))
      throw Error('Requires a paused or expired migration after verified compilation, or terminal compilers with a timed out Editor check. Verify saved Editors, no live worker and any borrowed listener stopped.');
    if(!db.sql("UPDATE jobs SET state='running',pid=?,proof=?,reason=? WHERE id=? AND owner=? AND state='review'")
      .run(process.pid,digest(token),resumeReason,id,owner).changes)throw Error('Migration changed before recovery.');
    endReviewWait(db,id);
    return {parent:process.pid,mask:row.mask,original:candidate.original,resume:true,pass:row.requested,...reborrow&&{reborrow:candidate.host.side}};
  });
}

// Strictly read-only until the saved, idle Editors and manual refresh have
// been re-established. Never replay the earlier stop or a compiler.
export async function verifyStoppedEditors(db,id,token,runtime,original,pass=null,borrow){
  const {mask}=db.read(id);
  const check=async()=>{
    const editors=await runtime.inspectEditors(mask,undefined,{before:original});
    for(const old of original){
      const state=editors.find(e=>e.side===old.side);
      const idle=old.side===borrow;
      if(!state||state.closed||state.pending||state.pid!==old.pid||state.scene!==old.scene||
         state.stable!==true||state.dirty!==false||state.paused!==false||state.playing!==idle||
         (idle?state.idleHost!==true||state.failedHost||state.hostActivity:state.idleHost))
        throw Error('Verify the original saved idle Editor on '+old.side+'.');
    }
    return editors;
  };
  const prior=await check(),states=await runtime.refreshState(mask,prior);
  if(!original.every(e=>states.some(r=>r.side===e.side&&r.manual===true)))throw Error('Manual refresh is required on all selected Editors.');
  const editors=await check();
  const listener=db.listener(id);
  if(!db.ownsWorker(id,token)||db.writer(mask)||db.read(id).requested!==pass||
    listener&&listener.stage!=='stopped')throw Error('Migration changed during verification.');
  return {editors,states};
}

export function attachRecovery(db,id,token,parent,resume=false,pass=null){
  return !!db.sql("UPDATE jobs SET pid=? WHERE id=? AND proof=? AND owner=? AND pid=? AND kind='migration' "+
    "AND state='running' AND requested IS ? AND reason=?")
    .run(process.pid,id,digest(token),owner,parent,pass,resume?resumeReason:'Checking failed listener').changes;
}

export async function verifyFailedListener({db,id,token,runtime,original,host,inspectFailedHost}){
  const poll=receipt(db,id),connection=runtime.listenerClient(host.side);
  try{
    let job;
    try{job=await connection.poll(poll,{timeoutMs:30000});}
    catch{throw Error('Cannot read the original Play job. No stop dispatched.');}
    const result=job?.result;
    if(job?.status!=='succeeded'||job.jobId!==poll.arguments.job_id||job.jobType!==poll.arguments.job_type||
       result?.action!=='play'||result.stateConfirmed!==true||result.isPlaying!==true||
       result.isPaused!==false||result.changed!==true)
      throw Error('The original Play transition was not confirmed. No stop dispatched.');
    const manual=await runtime.refreshState(3,original);
    if(!original.every(s=>manual.some(r=>r.side===s.side&&r.manual===true)))
      throw Error('Verify manual refresh on the original pair.');
    const states=await runtime.inspectEditors(3,undefined,{before:original});
    for(const old of original){
      const s=states.find(e=>e.side===old.side);
      if(!s||s.closed||s.pending||s.pid!==old.pid||s.scene!==old.scene||s.dirty!==false||s.stable!==true||
          s.paused!==false||s.playing!==(old.side===host.side)||s.idleHost===true)
        throw Error('Original Editor, saved scene or Play state changed on '+old.side+'. No stop dispatched.');
    }
    if(await inspectFailedHost(connection,host.side)!==true)
      throw Error('A failed startup with no active world or sessions was not confirmed. No stop dispatched.');
  }finally{connection.close();}
  db.transaction(()=>{
    const peer=original.find(s=>s.side!==host.side);
    if(!db.ownsWorker(id,token)||db.read(id).state!=='running'||db.read(id).requested!==null||db.writer(3)||!db.sql(
      "UPDATE listener_handoffs SET stage='stopping' WHERE id=? AND stage='restoring' AND editor_pid=? AND scene=?")
      .run(id,host.pid,host.scene).changes)throw Error('Lost recovery ownership.');
    if(!db.listenerPeer(id))db.sql('INSERT INTO listener_peers VALUES(?,?,?,?)').run(id,peer.side,peer.pid,peer.scene);
    // Keep the original poll routes. Each new transition gets its own slot.
    db.sql("UPDATE listener_receipts SET action=action||':'||rowid WHERE id=? AND action IN ('stop','play')").run(id);
    db.note(id,'Stopping failed listener after recovery checks');
  });
}
