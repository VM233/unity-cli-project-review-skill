// A stopped test can never regain continuity after its Editors exit. Verify
// just the requested roles and settle as failed, without replaying any work.
import {alive,owner} from './store.mjs';
import {endReviewWait} from './hold-progress.mjs';
import {resumeCandidate} from './listener-recovery.mjs';

const usage='Use resolve <id> --verified [--closed [role] | --reopened <role>].';
const validPid=pid=>Number.isInteger(pid)&&pid>0&&pid<=0x7fffffff;

function exitedTest(db,row,binding,sides){
  const {id}=row,entry=db.testEntry(id);
  const {scriptExitCode:code}=db.testReport(id);
  if(row.owner!==owner||row.requested!==null||!row.started||!validPid(row.pid)||row.child!==null||
     !Number.isInteger(code)||code<0||code===75||code>255||entry?.binding!==binding||
     db.listener(id)||db.writer(row.mask)||db.compilers(id,false).some(c=>
       c.pid||!c.finishedAt||c.phase!=='succeeded'||c.editorCheck!=='verified'))
    throw Error('Requires your exited test, original project binding, settled compilers and no pending operation.');
  const pids=new Set();
  for(const side of sides){
    const original=entry.initialEditors?.[side];
    if(!validPid(original?.pid)||pids.has(original.pid)||original.stable!==true||
       original.paused!==false||original.dirty!==false||
       !(original.playing===false||original.playing===true&&original.idleHost===true))
      throw Error('Missing verified original Editor identity for '+side+'.');
    if(alive(original.pid))throw Error('Original '+side+' Editor PID still in use. Check live Editors.');
    pids.add(original.pid);
  }
  return JSON.stringify([code,entry.initialEditors]);
}

export async function resolveReview(db,id,args,{roles,masks,binding,services}){
  const [verified,mode,side]=args;
  if(verified!=='--verified'||args.length>3||args.length>1&&!['--closed','--reopened'].includes(mode)||
     mode==='--reopened'&&side===undefined||side!==undefined&&!roles.includes(side)||
     process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)throw Error(usage);
  const row=mode?db.mine(id):db.read(id);
  if(row.owner!==owner&&db.sql('SELECT 1 FROM ticket_handoffs WHERE id=?').get(id))
    throw Error('This ticket was handed over. Only its current owner can resolve it.');
  if(row.state!=='review'||db.hasLiveProcess(row))
    throw Error('Only resolve a stopped, manually verified interrupted ticket.');
  const mask=side===undefined?row.mask:masks[side];
  const sides=roles.filter(name=>mask&masks[name]);
  if(!mask||!sides.length||(mask&row.mask)!==mask||mask>=(1<<roles.length))throw Error(usage);
  const proof=mode&&exitedTest(db,row,binding,sides);
  const stillCurrent=current=>current.state==='review'&&current.owner===row.owner&&
    current.mask===row.mask&&current.pid===row.pid&&current.started===row.started&&
    current.reason===row.reason&&current.requested===row.requested&&!db.hasLiveProcess(current)&&
    (!mode||exitedTest(db,current,binding,sides)===proof);

  let message='Verified recovery after interruption.';
  if(mode==='--closed'){
    await services.verifyClosed(mask);
    message='Verified closed Editors ('+sides.join(', ')+') after test exit.';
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
