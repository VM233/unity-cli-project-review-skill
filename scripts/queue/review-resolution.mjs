// A stopped test can never regain continuity after its Editors exit. Verify
// just the requested roles and settle as failed, without replaying any work.
import {alive,owner} from './store.mjs';
import {endReviewWait} from './hold-progress.mjs';
import {resumeCandidate} from './listener-recovery.mjs';

const usage='Use resolve <id> --verified [--closed [role] | --reopened <role> | --stable-peer <role>].';
const validPid=pid=>Number.isInteger(pid)&&pid>0&&pid<=0x7fffffff;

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

// Keep the lost side isolated while its original peer is verified. Require
// the original paired load, not a later stage after a partial release.
function survivor(db,row,roles,entry,gone){
  if(row.mask!==3||roles.length!==2||gone.length!==1||!/^[a-f0-9]{64}$/.test(entry.signature??'')||
     db.testReport(row.id).releasedAt!=null)return;
  const window=db.window(row.id),side=roles.find(s=>!gone.includes(s));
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

// Advisory only. A missing original PID cannot establish project closure,
// a clean restart or the outcome of a native call. Recheck on resolve.
export function restartAdvice(db,row,roles,mine){
  if(!db.constructor.projectBinding)return;
  try{
    const {entry}=stoppedEntry(db,row,db.constructor.projectBinding);
    const gone=missingEditors(entry,roles.filter((_,i)=>row.mask&(1<<i)));
    if(!gone.length)return;
    const peer=mine&&survivor(db,row,roles,entry,gone);
    return {originalPidGone:gone,...(mine?{ifStablePeer:peer?['resolve',row.id,'--verified','--stable-peer',peer.side]:undefined,
      verifyFirst:'Check the original test, native and cleanup receipts. Recovery ends the test as failed.',
      options:gone.map(side=>({side,ifClosed:['resolve',row.id,'--verified','--closed',side],
        ifReopened:['resolve',row.id,'--verified','--reopened',side]}))}:{})};
  }catch{return;} // Old receipts and unknown liveness are not evidence.
}

function exitedTest(db,row,binding,sides,stablePeer){
  if(row.owner!==owner)throw Error('Only the owner can resolve this test.');
  const {code,entry}=stoppedEntry(db,row,binding);
  if(stablePeer){
    const peer=survivor(db,row,stablePeer,entry,missingEditors(entry,stablePeer));
    if(!peer||peer.side!==sides[0])throw Error('Requires the original stable peer of one lost Editor and a verified paired test entry.');
    return {peer,key:JSON.stringify([code,entry,peer.loaded])};
  }
  const gone=missingEditors(entry,sides),live=sides.find(side=>!gone.includes(side));
  if(live)throw Error('Original '+live+' Editor PID still in use. Check live Editors.');
  return {key:JSON.stringify([code,entry.initialEditors])};
}

export async function resolveReview(db,id,args,{roles,masks,binding,services}){
  const [verified,mode,side]=args;
  if(verified!=='--verified'||args.length>3||args.length>1&&!['--closed','--reopened','--stable-peer'].includes(mode)||
     mode&&mode!=='--closed'&&side===undefined||side!==undefined&&!roles.includes(side)||
     process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)throw Error(usage);
  const row=mode?db.mine(id):db.read(id);
  if(row.owner!==owner&&db.sql('SELECT 1 FROM ticket_handoffs WHERE id=?').get(id))
    throw Error('This ticket was handed over. Only its current owner can resolve it.');
  if(row.state!=='review'||db.hasLiveProcess(row))
    throw Error('Only resolve a stopped, manually verified interrupted ticket.');
  const mask=side===undefined?row.mask:masks[side];
  const sides=roles.filter(name=>mask&masks[name]);
  if(!mask||!sides.length||(mask&row.mask)!==mask||mask>=(1<<roles.length))throw Error(usage);
  const validate=current=>exitedTest(db,current,binding,sides,mode==='--stable-peer'?roles:null);
  const proof=mode&&validate(row);
  const stillCurrent=current=>current.state==='review'&&current.owner===row.owner&&
    current.mask===row.mask&&current.pid===row.pid&&current.started===row.started&&
    current.reason===row.reason&&current.requested===row.requested&&!db.hasLiveProcess(current)&&
    (!mode||validate(current).key===proof.key);

  let message='Verified recovery after interruption.';
  if(mode==='--closed'){
    await services.verifyClosed(mask);
    message='Verified closed Editors ('+sides.join(', ')+') after test exit.';
  }else if(mode==='--stable-peer'){
    const {original,expected}=proof.peer,before=[{...original,side}];
    const confirm=async()=>{
      const states=await services.inspectEditors(mask,undefined,{before});
      const state=states[0];
      if(states.length!==1||state.side!==side||state.pid!==original.pid||!state.stable||state.paused!==false||
         state.scene!==original.scene||state.dirty!==false||state.playing!==original.playing||
         state.playing&&state.idleHost!==true||services.obstacle({kind:'script',test:true,allowHost:true},states,before))
        throw Error('Restore the original saved Editor and idle state for '+side+'.');
    };
    await confirm();
    const counters=await services.refreshState(mask,before);
    if(counters.length!==1||counters[0].manual!==true||counters[0].side!==side||services.loadedRevision(counters)!==expected)
      throw Error('Original import and compilation counters not confirmed for '+side+'.');
    await confirm();
    message='Verified original stable '+side+' after test exit. Lost Editor remains in review.';
  }else{
    const states=await services.inspectEditors(mask);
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
  const reason=message+(row.reason?' Original issue: '+row.reason:'');
  // No SQL transaction spans a CLI call. Two simultaneous resolutions may
  // not shrink different sides using the same previous mask.
  if(mask!==row.mask){
    db.transaction(()=>{
      if(!stillCurrent(db.read(id)))throw Error('Ticket changed during review.');
      const keep=row.mask&~mask;
      db.sql('UPDATE jobs SET mask=?,reason=? WHERE id=?').run(keep,reason.slice(0,1200),id);
      endReviewWait(db,id,Date.now(),keep);
    });
  }else if(!db.complete(id,'failed',{...db.result(id,row.owner),reason,reviewOwner:row.owner,
    reviewCheck:stillCurrent},['review']))throw Error('Ticket changed during review.');
}
