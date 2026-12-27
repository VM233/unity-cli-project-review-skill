// A stopped test can never regain continuity after its Editors exit. Verify
// just the requested roles and settle as failed, without replaying any work.
import fs from 'node:fs';
import path from 'node:path';
import {originalPlayerPoll,verifyPlayerRetirement} from './native-operation.mjs';
import {alive,owner} from './store.mjs';
import {conversationEnds} from './file-owners.mjs';
import {clockMs} from './compiler-timing.mjs';
import {endReviewWait} from './hold-progress.mjs';
import {resumeCandidate} from './listener-recovery.mjs';

const usage='Use resolve <id> --verified [--closed [role] | --closed-edit <role> | --reopened <role> | --stable-peer <role> | --idle-peer <role> | --restored-edit <role>].';
const validPid=pid=>Number.isInteger(pid)&&pid>0&&pid<=0x7fffffff;

// A planned shutdown can release just a single ordinary, uncompiled
// exclusive edit. The original worker and any later review use the same
// proof. No fuzzy inference from a log, an empty reply or a dead PID.
const closureIssue='Closed edit verification failed. ';
function offlineOrigin(db,row,roles,side){
  const {id}=row,index=roles.indexOf(side);
  if(index<0||row.mask!==(1<<index)||row.kind!=='edit'||!row.started||row.finished!=null||
     !validPid(row.pid)||row.child!==null||db.listener(id)||db.writer(row.mask)||db.compilers(id,false).length)return;
  const origins=db.sql(`SELECT e.side,e.pid,e.binding FROM native_editors e
    JOIN verification_workers w USING(id) JOIN edit_holds h USING(id) JOIN refresh_windows r USING(id)
    WHERE e.id=? AND e.operation IS NULL AND e.receipt IS NULL AND e.cleanup IS NULL
    AND w.pid=? AND h.event='granted' AND h.since=? AND r.loaded IS NULL AND r.pending=0
    AND NOT EXISTS (SELECT 1 FROM ticket_handoffs WHERE id=e.id)
    AND NOT EXISTS (SELECT 1 FROM listener_plans WHERE id=e.id)
    AND NOT EXISTS (SELECT 1 FROM native_operations WHERE id=e.id)
    AND NOT EXISTS (SELECT 1 FROM test_entries WHERE id=e.id)
    AND NOT EXISTS (SELECT 1 FROM test_reports WHERE id=e.id)
    AND NOT EXISTS (SELECT 1 FROM verification_links WHERE parent=e.id)`).all(id,row.pid,row.started);
  const [e]=origins;
  if(origins.length===1&&e.side===side&&e.binding===db.constructor.projectBinding&&validPid(e.pid)&&!alive(e.pid))
    return {side,key:JSON.stringify([row.owner,row.pid,row.started,e.binding,side,e.pid])};
}

export function requestClosedEdit(db,id,roles,side){
  if(process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
    throw Error('Request a closed edit release from the owning conversation.');
  db.transaction(()=>{
    const row=db.mine(id);
    if(row.state!=='held'||row.requested!==null||!offlineOrigin(db,row,roles,side)||!alive(row.pid))
      throw Error('Requires your single exclusive edit, original saved Edit Mode and the original Editor process gone. Check status first.');
    db.sql("UPDATE jobs SET requested='release-closed',state='finishing' WHERE id=?").run(id);
  });
}

export async function finishClosedEdit(db,row,roles,services){
  const side=roles.find((_,i)=>row.mask===(1<<i));
  const proof=current=>current.state==='finishing'&&current.requested==='release-closed'&&current.pid===process.pid&&
    current.owner===owner&&offlineOrigin(db,current,roles,side);
  const original=proof(row);
  if(!original)throw Error('Missing original closed edit release proof.');
  try{await services.verifyClosed(row.mask);}
  catch(error){throw Error(closureIssue+error.message);}
  if(!db.complete(row.id,'succeeded',{code:0,reason:'Verified offline release of '+side+' edit. No compilation or test.',
    reviewCheck:current=>proof(current)?.key===original.key},['finishing']))
    throw Error('Edit ticket changed during closed release.');
}

export function closedEditReview(db,row,roles){
  if(row.kind!=='edit'||row.state!=='review'||db.hasLiveProcess(row))return;
  const side=roles.find((_,i)=>row.mask===(1<<i));
  if(!side||!(row.requested==='release'&&row.reason===side+' Editor closed. Open the project first.'||
    row.requested==='release-closed'&&row.reason?.startsWith(closureIssue)))return;
  return offlineOrigin(db,row,roles,side);
}

function stoppedEntry(db,row,binding){
  const {id}=row,entry=db.testEntry(id);
  const {scriptExitCode:code}=db.testReport(id);
  if(row.requested!==null||!row.started||!validPid(row.pid)||row.child!==null||
     !Number.isInteger(code)||code<0||code===75||code>255||entry?.binding!==binding||
     db.listener(id)||db.writer(row.mask)||db.compilers(id,false).some(c=>
       c.pid||!c.finishedAt||c.phase!=='succeeded'||c.editorCheck!=='verified'))
    throw Error('Requires your exited test, original project binding, settled compilers and no pending operation.');
  return {code,entry};
}

function missingEditors(entry,sides){
  const pids=new Set(),gone=[];
  for(const side of sides){
    const original=entry.initialEditors?.[side];
    if(!validPid(original?.pid)||pids.has(original.pid)||original.stable!==true||
       original.paused!==false||original.dirty!==false||
       !(original.playing===false||original.playing===true&&original.idleHost===true))
      throw Error('Missing verified original Editor identity for '+side+'.');
    if(!alive(original.pid))gone.push(side);
    pids.add(original.pid);
  }
  return gone;
}

// Require the original paired load, not a later stage after a partial release.
function pairedPeer(db,row,roles,entry,isolated){
  if(row.mask!==3||roles.length!==2||isolated.length!==1||!/^[a-f0-9]{64}$/.test(entry.signature??'')||
     db.testReport(row.id).releasedAt!=null)return;
  const window=db.window(row.id),side=roles.find(s=>!isolated.includes(s));
  const original=entry.initialEditors[side];
  if(window?.pending!==0||!window.loaded||!original.scene?.startsWith('Assets/')||!original.scene.endsWith('.unity'))return;
  const [load,digest,...rest]=window.loaded.split('@');
  const counters=load.split(',');
  if(rest.length||!/^[a-f0-9]{64}$/.test(digest??'')||counters.length!==2||!counters.every((stamp,i)=>{
    const [name,imports,compilations,...extra]=stamp.split('/');
    return name===roles[i]&&!extra.length&&[imports,compilations].every(n=>/^\d+$/.test(n)&&Number.isSafeInteger(Number(n)));
  }))return;
  return {side,original,expected:counters[roles.indexOf(side)],loaded:window.loaded};
}

// Only a read-only release is possible. An idle host is not a receipt for
// who entered Play, so never stop it, transfer its ownership or register it.
function idlePeer(db,row,entry,peer){
  if(!peer||!db.hasNativeOperations||!['script','census'].includes(row.kind)||
     peer.original.playing!==false||peer.original.idleHost!==false||entry.restoration?.confirmed!==false||
     !entry.restoration.finishedAt||entry.restoration.editors?.length!==2||
     !entry.restoration.editors.some(e=>e.side===peer.side&&e.attempts>0&&e.playAfterEdit===true)||
     !/^[a-f0-9]{64}$/.test(entry.peerAssemblies?.[peer.side]??''))return;
  const pins=db.sql('SELECT side,pid,binding,operation,receipt,cleanup FROM native_editors WHERE id=?').all(row.id);
  if(pins.length!==2||!pins.every(p=>p.binding===entry.binding&&p.pid===entry.initialEditors[p.side]?.pid&&
     entry.initialEditors[p.side].playing===false&&p.operation===null&&p.receipt===null&&p.cleanup===null)||
     db.sql('SELECT 1 FROM native_operations WHERE id=?').get(row.id))return;
  return {...peer,assemblies:entry.peerAssemblies[peer.side]};
}

// This releases only the Editor that entered and returned to Edit Mode.
// The listener remains fenced even after verifying its detached session.
function restoredEdit(db,row,roles,entry){
  const snapshot=entry.restoration;
  if(row.mask!==3||roles.length!==2||snapshot?.confirmed!==false||!snapshot.finishedAt||
      snapshot.editors?.length!==2||!db.hasNativeOperations||
      db.sql('SELECT 1 FROM native_operations WHERE id=?').get(row.id))return;
  const listener=roles.find(s=>entry.initialEditors[s]?.idleHost===true);
  if(!listener)return;
  const host=entry.initialEditors[listener],peer=pairedPeer(db,row,roles,entry,[listener]);
  const status=side=>snapshot.editors.find(e=>e.side===side);
  const closingProof=status(listener)?.closingProof;
  if(!peer||peer.original.playing!==false||peer.original.idleHost!==false||host.playing!==true||
     !host.scene?.startsWith('Assets/')||!host.scene.endsWith('.unity')||!status(peer.side)?.attempts||
     !/^[a-f0-9]{64}$/.test(closingProof??'')||status(listener).lastUnmetStep!=='inspectHost')return;
  return {...peer,listener,host,closingProof};
}

async function confirmRestoredEdit(services,row,peer){
  const {side,original,listener,host,closingProof,loaded}=peer;
  const before=[{...original,side},{...host,side:listener}];
  const check=async()=>{
    const states=await services.inspectEditors(row.mask,undefined,{before,restoring:true,restorationTicket:row.id});
    const match=(s,prior)=>s?.stable===true&&s.paused===false&&s.dirty===false&&
      s.pid===prior.pid&&s.scene===prior.scene&&s.playing===prior.playing;
    const edit=states.find(s=>s.side===side),held=states.find(s=>s.side===listener);
    if(states.length!==2||!match(edit,original)||!match(held,host)||held.hostActivity!=='closing'||
       held.closingProof!==closingProof||held.idleHost||held.failedHost)
      throw Error('Recheck the original saved Edit Mode and single detached session. If both are idle, verify the whole ticket.');
  };
  await check();
  const counters=await services.refreshState(row.mask,before);
  if(counters.length!==2||counters.some(c=>c.manual!==true)||
     services.loadedRevision(counters)+'@'+services.assemblies(row.mask)!==loaded)
    throw Error('Unconfirmed original import, compilation or assembly identity. Keep both sides isolated.');
  await check();
}

// Advisory only. A missing original PID cannot establish project closure,
// a clean restart or the outcome of a native call. Recheck on resolve.
export function restartAdvice(db,row,roles,mine){
  if(!db.constructor.projectBinding)return;
  try{
    const {entry}=stoppedEntry(db,row,db.constructor.projectBinding);
    const gone=missingEditors(entry,roles.filter((_,i)=>row.mask&(1<<i)));
    if(!gone.length){
      // A closed or reopened side may already be available for other work.
      // A fresh check of just the remaining side must still pass.
      const remaining=roles.find((_,i)=>row.mask===(1<<i));
      if(mine&&remaining&&roles.length===2&&roles.every(s=>entry.initialEditors?.[s])&&
         (row.reason.startsWith('Verified reopened ')||row.reason.startsWith('Verified closed Editors (')))
        return {remaining,ifRemainingIdle:['resolve',row.id,'--verified'],
          verifyFirst:'Verify the remaining original receipts. Require stable Edit or a confirmed idle host. Do not stop Play.'};
      const peer=mine&&restoredEdit(db,row,roles,entry);
      if(peer)return {ifRestoredEdit:['resolve',row.id,'--verified','--restored-edit',peer.side],
        verifyFirst:'Check the original test, native and cleanup receipts. Only '+peer.side+
          ' can be released. Keep '+peer.listener+' in review. Never stop a closing session.'};
      return;
    }
    const peer=mine&&pairedPeer(db,row,roles,entry,gone);
    const idle=peer&&idlePeer(db,row,entry,peer);
    return {originalPidGone:gone,...(mine?{
      ...(idle?{ifIdlePeer:['resolve',row.id,'--verified','--idle-peer',idle.side],
        idlePeerEffect:'Return only an independently confirmed idle host. Keep Play running and the lost side in review.'}:{}),
      ifStablePeer:peer?['resolve',row.id,'--verified','--stable-peer',peer.side]:undefined,
      verifyFirst:'Check the original test, native and cleanup receipts. Recovery ends the test as failed.',
      options:gone.map(side=>({side,ifClosed:['resolve',row.id,'--verified','--closed',side],
        ifReopened:['resolve',row.id,'--verified','--reopened',side]}))}:{})};
  }catch{return;} // Old receipts and unknown liveness are not evidence.
}

function exitedTest(db,row,binding,sides,mode,roles){
  if(row.owner!==owner)throw Error('Only the owner can resolve this test.');
  const {code,entry}=stoppedEntry(db,row,binding);
  if(mode==='--restored-edit'){
    const peer=!missingEditors(entry,roles).length&&restoredEdit(db,row,roles,entry);
    if(!peer||peer.side!==sides[0])throw Error('Requires the original paired Edit Mode and verified detached listener record.');
    return {peer,key:JSON.stringify([code,entry,peer.loaded])};
  }
  if(mode==='--stable-peer'||mode==='--idle-peer'){
    let peer=pairedPeer(db,row,roles,entry,missingEditors(entry,roles));
    if(mode==='--idle-peer'){
      peer=idlePeer(db,row,entry,peer);
      if(!peer)throw Error('Requires the surviving original Editor observed in Play at script exit, no pending native work and an intact pair.');
    }
    if(!peer||peer.side!==sides[0])throw Error('Requires the original stable peer of one lost Editor and a verified paired test entry.');
    return {peer,key:JSON.stringify([code,entry,peer.loaded])};
  }
  const gone=missingEditors(entry,sides),live=sides.find(side=>!gone.includes(side));
  if(live)throw Error('Original '+live+' Editor PID still in use. Check live Editors.');
  return {key:JSON.stringify([code,entry.initialEditors])};
}

// Accept the saved submission only as an exact match for the one lost
// operation. Never use a file-supplied command, project or executable.
function readPlayerReceipt(root,file,record){
  try{
    if(typeof file!=='string'||!path.isAbsolute(file))throw Error();
    const logs=path.join(root,'Logs'),relative=path.relative(logs,file);
    if(!relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative)||
       path.relative(file,fs.realpathSync.native(file)))throw Error();
    const stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>8*1024*1024)throw Error();
    return originalPlayerPoll(record,JSON.parse(fs.readFileSync(file,'utf8')));
  }catch{throw Error('Use the original private Player submission receipt under this project’s Logs.');}
}

async function retirePlayer(db,row,file,{roots,binding,services,masks}){
  const {id}=row;
  const bound=()=>db.sql("SELECT e.* FROM native_editors e JOIN native_operations o ON "+
    "o.id=e.id AND o.side=e.side AND o.operation=e.operation WHERE e.id=? AND o.status='player-exited'").get(id);
  const record=bound(),side=record?.side;
  const stopped=current=>current.state==='review'&&current.requested==='native'&&current.owner===owner&&
    current.mask===masks[side]&&current.pid===row.pid&&current.started===row.started&&current.reason===row.reason&&
    current.child===null&&!db.hasLiveProcess(current)&&!alive(record.pid)&&!db.listener(id)&&
    JSON.stringify(bound())===JSON.stringify(record);
  if(!record||record.binding!==binding||!Object.hasOwn(roots,side)||!validPid(record.pid)||!stopped(row))
    throw Error('Requires your stopped, single-Editor Player build and its original exited Editor.');
  const poll=readPlayerReceipt(roots[side],file,record);
  const client=services.listenerClient(side);
  let terminal;
  try{
    const response=await client.poll(poll,{timeoutMs:60000});
    terminal=verifyPlayerRetirement(record,poll,response);
  }catch{
    throw Error('Original Player terminal status or cleanup unconfirmed. Keep the ticket. Recheck only its original receipt.');
  }finally{client.close();}
  // A new Editor can verify retirement, never continuity of a Player build.
  const states=await services.inspectEditors(row.mask,undefined,{recoveryUntil:clockMs()+180000});
  const [editor]=states;
  if(states.length!==1||editor?.side!==side||!validPid(editor.pid)||editor.pid===record.pid||
     editor.stable!==true||editor.paused!==false||editor.playing!==false||editor.dirty!==false||
     !editor.scene||services.obstacle({kind:'automation'},states))
    throw Error('Verify a newly opened, stable, saved Editor in Edit Mode for '+side+'.');
  db.transaction(()=>{
    if(!alive(editor.pid)||!db.complete(id,'failed',{...db.result(id,owner),reviewOwner:owner,reviewCheck:stopped,
      code:1,reason:'Original Player job confirmed '+terminal+' after Editor exit. Output invalid. Rebuild separately.'},['review']))
      throw Error('Ticket or Editor changed during Player review.');
    db.sql('UPDATE jobs SET requested=NULL WHERE id=?').run(id);
    db.sql('DELETE FROM native_operations WHERE id=? AND operation=?').run(id,record.operation);
  });
}

// An expired writer can be retired by a successor. This never lends the
// old write grant, transfers an active job or certifies its source changes.
export function expiredEdit(row){
  return row.kind==='edit'&&row.state==='review'&&row.requested===null&&
    row.reason==='Edit batch left open. Verify the writer has finished before resolving.';
}

export function stoppedWriter(db,row,now=Date.now(),observe=conversationEnds){
  if(!expiredEdit(row)||row.child!==null||!validPid(row.pid)||!row.started||row.finished!==null||
     db.hasLiveProcess(row)||db.listener(row.id)||db.compilers(row.id,false).length)return;
  const held=db.sql(`SELECT h.since FROM edit_holds h JOIN verification_workers w USING(id)
    WHERE h.id=? AND h.event='granted' AND h.reviewAt<=? AND w.pid=?
    AND NOT EXISTS (SELECT 1 FROM native_operations WHERE id=h.id)
    AND NOT EXISTS (SELECT 1 FROM native_editors WHERE id=h.id AND
      (operation IS NOT NULL OR receipt IS NOT NULL OR cleanup IS NOT NULL))
    AND NOT EXISTS (SELECT 1 FROM listener_plans WHERE id=h.id)
    AND NOT EXISTS (SELECT 1 FROM ticket_handoffs WHERE id=h.id)
    AND NOT EXISTS (SELECT 1 FROM jobs WHERE owner=? AND id<>h.id AND finished IS NULL)
    AND NOT EXISTS (SELECT 1 FROM git_publications WHERE owner=?)
    AND NOT EXISTS (SELECT 1 FROM entry_guards WHERE owner=? AND expires>?)`)
    .get(row.id,now,row.pid,row.owner,row.owner,row.owner,now);
  if(held?.since!==row.started)return;
  const ended=observe(new Set([row.owner]),now).get(row.owner);
  if(ended?.at>=held.since&&ended.at<=now)return ended;
}

export async function resolveReview(db,id,args,{roles,masks,binding,services,roots}){
  const [verified,mode,side]=args;
  if(mode==='--player-receipt'){
    if(verified!=='--verified'||args.length!==3||process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
      throw Error('Use resolve <id> --verified --player-receipt <absolute private receipt>.');
    return retirePlayer(db,db.mine(id),side,{roots,binding,services,masks});
  }
  if(verified!=='--verified'||args.length>3||args.length>1&&!['--closed','--closed-edit','--reopened','--stable-peer','--idle-peer','--restored-edit'].includes(mode)||
     mode&&mode!=='--closed'&&side===undefined||side!==undefined&&!roles.includes(side)||
     process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)throw Error(usage);
  const row=mode?db.mine(id):db.read(id);
  if(row.owner!==owner&&row.kind==='edit'&&['release','release-closed'].includes(row.requested)&&
     (row.requested==='release-closed'||roles.some(s=>row.reason===s+' Editor closed. Open the project first.')))
    throw Error('Only the original holder can verify an interrupted closed edit.');
  if(row.owner!==owner&&db.sql('SELECT 1 FROM ticket_handoffs WHERE id=?').get(id))
    throw Error('This ticket was handed over. Only its current owner can resolve it.');
  if(row.state!=='review'||db.hasLiveProcess(row))
    throw Error('Only resolve a stopped, manually verified interrupted ticket.');
  if(row.requested==='native'&&db.sql("SELECT 1 FROM native_operations WHERE id=? AND status='player-exited'").get(id))
    throw Error('Use resolve <id> --verified --player-receipt <absolute private receipt> for an interrupted Player build.');
  const mask=side===undefined?row.mask:masks[side];
  const sides=roles.filter(name=>mask&masks[name]);
  if(!mask||!sides.length||(mask&row.mask)!==mask||mask>=(1<<roles.length))throw Error(usage);
  const validate=current=>{
    if(mode!=='--closed-edit')return exitedTest(db,current,binding,sides,mode,roles);
    const origin=closedEditReview(db,current,roles);
    if(!origin||origin.side!==side)throw Error('Requires your interrupted single-side release, original Editor gone and no pending work.');
    return origin;
  };
  const successor=row.owner!==owner&&expiredEdit(row);
  const ended=successor&&stoppedWriter(db,row);
  if(successor&&!ended)throw Error('Verify the original conversation has stopped and all edit work has ended.');
  const proof=mode&&validate(row);
  const stillCurrent=current=>current.state==='review'&&current.owner===row.owner&&
    current.mask===row.mask&&current.pid===row.pid&&current.started===row.started&&
    current.reason===row.reason&&current.requested===row.requested&&!db.hasLiveProcess(current)&&
    (!mode||validate(current).key===proof.key);

  let message='Verified recovery after interruption.';
  if(mode==='--closed'||mode==='--closed-edit'){
    await services.verifyClosed(mask);
    message=mode==='--closed-edit'?'Verified offline '+side+' edit recovery. No compilation or test.':
      'Verified closed Editors ('+sides.join(', ')+') after test exit.';
  }else if(mode==='--restored-edit'){
    await confirmRestoredEdit(services,row,proof.peer);
    message='Verified original Edit Mode for '+side+'. '+proof.peer.listener+' listener remains in review.';
  }else if(mode==='--stable-peer'||mode==='--idle-peer'){
    const idle=mode==='--idle-peer';
    const {original,expected}=proof.peer,before=[{...original,side}];
    const confirm=async()=>{
      const states=await services.inspectEditors(mask,undefined,{before});
      const state=states[0];
      if(states.length!==1||state.side!==side||state.pid!==original.pid||!state.stable||state.paused!==false||
         state.scene!==original.scene||state.dirty!==false||state.playing!==(idle||original.playing)||
         state.playing&&(state.idleHost!==true||state.failedHost||state.hostActivity)||
         services.obstacle({kind:'script',test:true,allowHost:true},states,idle?undefined:before))
        throw Error('Restore the original saved Editor and idle state for '+side+'.');
    };
    await confirm();
    const counters=await services.refreshState(mask,before);
    if(counters.length!==1||counters[0].manual!==true||counters[0].side!==side||services.loadedRevision(counters)!==expected)
      throw Error('Original import and compilation counters not confirmed for '+side+'.');
    if(idle&&services.assemblies(mask)!==proof.peer.assemblies)
      throw Error('Original script assemblies not confirmed for '+side+'.');
    await confirm();
    message=idle?'Verified idle '+side+' host after test exit. Play unchanged. Lost Editor remains in review.':
      'Verified original stable '+side+' after test exit. Lost Editor remains in review.';
  }else{
    // This can retire a verified interrupted ticket only as failed. Older
    // builds have no saved PID here. Never invent one or promote a result.
    const player=!mode&&mask!==3&&db.playerResults(id)?.length===1;
    const native=!mode&&row.kind==='automation'&&row.requested==='native';
    const states=await services.inspectEditors(mask,undefined,player||native?{recoveryUntil:clockMs()+180000}:undefined);
    // A live, resumable migration has an unfinished source pass. A fresh
    // idle observation alone must not expose it to the next Editor job.
    if(!mode&&row.kind==='migration'&&['checkpoint','final'].includes(row.requested)){
      const candidate=resumeCandidate(db,row,roles,true);
      if(candidate?.original.every(e=>states.some(s=>s.side===e.side&&s.pid===e.pid)))
        throw Error('Original migration still needs its final compile. Use resume-migration '+id+' --verified.');
    }
    if(mode==='--reopened'){
      const [state]=states;
      if(states.length!==1||state.side!==side||!validPid(state.pid)||state.dirty!==false||
         !state.stable||state.pid===db.testEntry(id).initialEditors[side].pid)
        throw Error('Verify a new stable, saved Editor for '+side+'.');
      message='Verified reopened '+side+' Editor after test exit.';
    }
    const reason=services.obstacle({kind:'script',test:true,allowHost:true},states);
    if(reason)throw Error(reason);
  }
  if(successor){
    const current=stoppedWriter(db,db.read(id));
    if(current?.at!==ended.at||current.state!==ended.state)throw Error('Original writer changed during review.');
    message='Verified expired edit recovery by '+owner+'. No compilation or test.';
  }
  const reason=message+(row.reason?' Original issue: '+row.reason:'');
  // No SQL transaction spans a CLI call. Two simultaneous resolutions may
  // not shrink different sides using the same previous mask.
  db.transaction(()=>{
    if(mask!==row.mask){
      if(!stillCurrent(db.read(id)))throw Error('Ticket changed during review.');
      const keep=row.mask&~mask;
      db.sql('UPDATE jobs SET mask=?,reason=? WHERE id=?').run(keep,reason.slice(0,1200),id);
      endReviewWait(db,id,Date.now(),keep);
    }else if(!db.complete(id,'failed',{...db.result(id,row.owner),reason,reviewOwner:row.owner,
      reviewCheck:stillCurrent},['review']))throw Error('Ticket changed during review.');
    if(mode==='--closed')for(const role of sides)db.recordTestClosure(row.seq,masks[role]);
  });
}
