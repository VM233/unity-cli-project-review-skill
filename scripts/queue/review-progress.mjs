// A local inbox. Do not mistake a timeout, a missing worker or a stale
// report for evidence that a conversation has been abandoned.
import {resumeCandidate,listenerFailureAdvice,outsidePlay} from './listener-recovery.mjs';
import {incomingSections,requesterInspections} from './file-sections.mjs';
import {directPath} from './file-claims.mjs';
import {restartAdvice,closedEditReview,expiredEdit,stoppedWriter} from './review-resolution.mjs';
import {nativeAdvice} from './native-review.mjs';
import {deviceNotice} from './device-loss.mjs';
import {repairInfo,repairWaitReason} from './migration-repair.mjs';

const has=(db,name)=>!!db.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
const delay=300000;
// A list poll needs no PID probes, receipt parsing or recovery commands.
export function reviewSummary(db,row,roles,now=Date.now()){
  if(row.state!=='review')return;
  const event=has(db,'review_events')&&db.sql('SELECT entered,acknowledged FROM review_events WHERE id=?').get(row.id);
  const entered=event?.entered??null,acknowledged=event?.acknowledged??null;
  const ageMs=entered===null?null:Math.max(0,now-entered);
  const warning=acknowledged!==null?(now-acknowledged>=delay?'review-update-due':'review-acknowledged'):
    ageMs>=delay?'long-review':ageMs===null?'review-time-unknown':'review-needed';
  const gpuDeviceLoss=has(db,'test_entries')?deviceNotice(db,row,roles):undefined;
  return {seq:row.seq,reviewBy:expiredEdit(row)?'check-writer-status':'ticket-owner',entered,ageMs,acknowledged,warning,...(gpuDeviceLoss?{gpuDeviceLoss}:{})};
}

export function reviewView(db,row,roles,who,now=Date.now()){
  const summary=reviewSummary(db,row,roles,now);
  if(!summary)return;
  const hold=has(db,'edit_holds')&&db.sql('SELECT reviewAt,event FROM edit_holds WHERE id=?').get(row.id);
  const elapsedSinceDeadlineMs=hold?.reviewAt!=null&&hold.reviewAt<=now?now-hold.reviewAt:null;
  const listener=db.listener(row.id);
  const nativePending=row.requested==='native',live=db.hasLiveProcess(row);
  let offline;
  if(!live&&!listener&&row.kind==='edit'){
    try{offline=closedEditReview(db,row,roles);}catch{} // Older schemas and unknown PID status give no recovery advice.
  }
  let ended;
  if(expiredEdit(row)){
    if(row.owner!==who&&!live&&!listener){
      try{ended=stoppedWriter(db,row,now);}catch{} // Unverifiable legacy state stays with the holder.
    }
    summary.reviewBy=ended?'verified-successor':'ticket-owner';
  }
  const recovery=ended?{
    writer:ended.state,ifVerified:['resolve',row.id,'--verified'],
    verifyFirst:'Confirm the original work stopped and the Editors are stable. Records failure only. Request new write access separately.'
  }:offline?(row.owner===who?{
    ifClosed:['resolve',row.id,'--verified','--closed-edit',offline.side],
    ifReopened:['resolve',row.id,'--verified'],
    verifyFirst:'Check the original writer has stopped and the project is closed or reopened and stable. Recovery records failure. Prepare local plugins separately after release.'
  }:undefined):!nativePending&&!live&&!listener&&row.kind!=='migration'&&has(db,'test_entries')?
    restartAdvice(db,row,roles,row.owner===who):undefined;
  const native=nativePending?nativeAdvice(row,row.owner===who,live):undefined;
  const {gpuDeviceLoss}=summary;
  const hint=ended?'verify-stopped-writer':offline?'check-closed-edit':native?.hint??(live?'check-worker-first':recovery?'check-exited-test':
    (!listener||has(db,'listener_peers'))&&hold&&resumeCandidate(db,row,roles,true)?'resume-migration':
    listener?.stage==='restoring'?'check-original-listener':'verify-original-work');
  // Expose only a recognised public condition. Arbitrary worker reasons
  // may contain the other holder's CLI output or project paths.
  const side=roles.find(s=>row.reason===s+' '+outsidePlay);
  const obstacle=offline?{side:offline.side,kind:'closed-edit',reason:'Editor closed during exclusive edit release.',
    next:'Wait for the ticket owner to verify closure or stable reopen. Do not start nested preparation.'}:
    side?{side,kind:'outside-queue-play',reason:row.reason,
    next:'Wait for normal Play exit. Do not stop it. The ticket owner must recheck the original Editors.'}:undefined;
  const resume=hint==='resume-migration'&&row.owner===who?['resume-migration',row.id,'--verified']:undefined;
  return {id:row.id,owner:row.owner,mine:row.owner===who,kind:row.kind,...summary,
    elapsedSinceDeadlineMs,event:hold?.event,workerOrChildLive:live,nativePending,hint,recovery,
    obstacle,resume,
    nativeIssue:native?.nativeIssue,nativeRecovery:native?.nativeRecovery,
    ...(gpuDeviceLoss?{deviceRecovery:row.owner===who?
      'Do not repeat the operation. Check the original PID, scene, Play state, listener and any native job or cleanup. '+
      'Keep the ticket while the worker is live or any outcome is uncertain. Device loss alone never proves retirement.':undefined}:{}),
    listenerFailure:row.owner===who?listenerFailureAdvice(db,row,roles,listener,live):undefined,
    listener:listener?{side:listener.side,stage:listener.stage}:undefined};
}

// A stale follow-up never ran. Point only its owner back to the same
// outstanding review, never to a later attempt or to a transferred ticket.
export function finishFailure(db,row,roles,who,link){
  if(row.owner!==who||row.state!=='stale'||row.started||!row.finished||!link||link.versions||
     row.reason!=='Cannot verify finish #'+link.seq+' (review). No test dispatched.'||!has(db,'review_events'))return;
  const parent=db.sql(`SELECT j.id,j.seq,j.owner,j.kind,j.mask,j.state,j.reason,j.requested,j.started,j.pid,j.child
    FROM jobs j JOIN review_events r ON r.id=j.id WHERE j.id=? AND j.seq=? AND j.owner=?
    AND j.state='review' AND r.entered<=?`).get(link.id,link.seq,who,row.finished);
  if(parent)return listenerFailureAdvice(db,parent,roles,db.listener(parent.id),db.hasLiveProcess(parent));
}

const requestAge=(since,now)=>Number.isSafeInteger(since)?Math.max(0,now-since):null;

// Use the same inbox and age threshold as files pending. Keep anonymous
// progress private even when stderr is merged into the terminal transcript.
export function sectionReminder(items,now=Date.now()){
  if(!items?.length)return '';
  let oldest=0,long=0;
  for(const item of items){
    const ms=requestAge(item.pendingSince,now);
    if(ms>=delay)long++;
    if(ms>oldest)oldest=ms;
  }
  return items.length+' pending file request'+(items.length===1?'':'s')+
    (oldest>=1000?' (oldest '+Math.floor(oldest/1000)+'s)':'')+
    (long?' ('+long+' waiting at least 5 min)':'')+(items.some(i=>i.paired)?' (paired review available)':'')+
    (items.some(i=>i.route==='release-request')?' (release requested)':'')+
    (items.some(i=>i.requesterAction)?' (requester review needed)':'')+'. Inspect with files pending.';
}

export function pendingSections(db,who,sides,now=Date.now(),includeAcknowledged=false){
  const pending=incomingSections(db,who,sides,now,includeAcknowledged)
    .map(({id,side,path,selection,route,tag,requester,anchored,existing,expires,revision,pendingSince,acknowledge,acknowledgements,closeWithReason,paired,retained})=>{
      // An owner's earlier expiry may cap the lifetime. It cannot date the request.
      const pendingMs=requestAge(pendingSince,now);
      return {id,side,path,selection,route,tag,requester,anchored,existing,expires,revision,pendingSince,
        pendingMs,longPending:pendingMs>=delay||undefined,inspect:['files','check',side,path],acknowledge,acknowledgements,
        closeWithReason,...(paired?{paired}:{}),...(retained?{retained}:{})};
    });
  for(const notice of requesterInspections(db,who,sides,now)){
    const pendingMs=requestAge(notice.pendingSince,now);
    pending.push({...notice,pendingMs,longPending:pendingMs>=delay||undefined});
  }
  if(!pending.length)return;
  // Correlate only direct scheduler edges. An application never grants a
  // write or implies that a queued job is going to edit this file.
  const senders=new Set(pending.map(p=>p.requestedBy??p.requester));
  for(const row of active(db)){
    if(!senders.has(row.owner))continue;
    const blocker=db.blocker(row);
    if(blocker?.owner!==who)continue;
    for(const p of pending)if((p.requestedBy??p.requester)===row.owner)
      (p.waitingBehindYou??=[]).push({seq:row.seq,blockedBySeq:blocker.seq});
  }
  return pending;
}

// File registrations can outlive a whole series of tests. Never hold a
// snapshot, start an Editor or renew the registration while waiting.
export function watchesFiles(db,who,sides,now){
  if(!has(db,'file_claims'))return false;
  if(has(db,'file_sections'))for(const row of db.sql(`SELECT side,name FROM file_sections WHERE requester=? AND expires>?
      AND json_extract(body,'$.state') IN ('accepted','reviewed')`).iterate(who,now))
    if(sides.includes(row.side)&&!directPath(row.name))return true;
  for(const row of db.sql('SELECT side,path FROM file_claims WHERE owner=? AND expires>?').iterate(who,now))
    if(sides.includes(row.side)&&!directPath(row.path))return true;
  return false;
}

export function watchFiles(db,sides,who,now=Date.now()){
  if(!watchesFiles(db,who,sides,now))return {waitReason:'idle',sectionRequests:[]};
  const sectionRequests=pendingSections(db,who,sides,now)??[];
  return {waitReason:sectionRequests.length?'section-request':undefined,sectionRequests};
}

const active=db=>db.sql('SELECT id,seq,kind,state,owner,mask,created,requested FROM jobs WHERE finished IS NULL ORDER BY seq').all();

export function runningDeviceLoss(db,row,roles){
  if(row.state==='running'&&has(db,'test_entries'))return deviceNotice(db,row,roles);
}

// One conversation can submit several long tests before anyone proposes a
// section. Watch all of its live tickets without acquiring or renewing one.
export function watchMine(db,roles,who){
  const sectionRequests=pendingSections(db,who,roles);
  const tickets=active(db).filter(row=>row.owner===who).map(row=>{
    const review=row.state==='review'?reviewView(db,db.read(row.id),roles,who):undefined;
    const b=db.blocker(row);
    const blockingReview=b?.state==='review'?reviewView(db,db.read(b.id),roles,who):undefined;
    const repairs=row.kind==='migration'&&row.state==='finishing'&&row.requested==='final'?
      repairInfo(db,db.read(row.id))?.filter(r=>r.state==='open'||r.state==='needs-root'):undefined;
    const gpuDeviceLoss=runningDeviceLoss(db,row,roles);
    return {id:row.id,seq:row.seq,kind:row.kind,state:row.state,review,blockingReview,repairs,gpuDeviceLoss,
      entryReview:row.requested==='entry-review'?db.entryReview(row.id):undefined,
      inputReview:row.requested==='input-review'?db.inputReview(row.id):undefined,
      expiresAt:row.state==='ready'?Number(row.requested):undefined};
  });
  const waitReason=tickets.some(t=>t.state==='ready')?'ready':tickets.some(t=>t.review)?'review':
    tickets.some(t=>t.gpuDeviceLoss)?'gpu-device-lost':repairWaitReason(tickets.flatMap(t=>t.repairs??[]))??
    (tickets.some(t=>t.entryReview)?'entry-review':tickets.some(t=>t.inputReview)?'input-review':sectionRequests?'section-request':
      tickets.some(t=>t.blockingReview)?'blocking-review':tickets.length?undefined:'idle');
  const fileWatch=waitReason==='idle'&&watchesFiles(db,who,roles,Date.now())?['files','watch']:undefined;
  return {waitReason,tickets,sectionRequests,...(fileWatch?{fileWatch}:{})};
}
export function reviews(db,roles,scope,who,now=Date.now()){
  const rows=active(db),list=new Map();
  for(const r of rows)if(r.state==='review'){
    const view=reviewView(db,db.read(r.id),roles,who,now);
    if(!view)continue;
    const sides=roles.filter((_,i)=>r.mask&(1<<i));
    list.set(r.id,{...view,editors:scope(r.mask),blocking:[],
      sectionRequests:view.mine?pendingSections(db,who,sides):undefined});
  }
  if(list.size)for(const r of rows){
    const view=list.get(db.blocker(r)?.id);
    if(view)view.blocking.push({seq:r.seq,kind:r.kind,editors:scope(r.mask),waitingMs:Math.max(0,now-r.created)});
  }
  return [...list.values()];
}

export function acknowledge(db,id,who,now=Date.now()){
  if(!db.sql("INSERT INTO review_events(id,acknowledged) SELECT id,? FROM jobs WHERE id=? AND state='review' AND owner=? "+
    "ON CONFLICT(id) DO UPDATE SET acknowledged=excluded.acknowledged").run(now,id,who).changes)
    throw Error('Only the current owner can acknowledge a review.');
  return {id,state:'review',acknowledged:now};
}

// A file registration and a live ticket can share an owner without the
// ticket owning that file. Only label an actual scheduler edge as a wait.
export function fileWaits(db,roles,who,result){
  const contacts=new Set();
  for(const f of result.files??[])for(const c of f.claims??[])contacts.add(c.owner);
  for(const c of [...(result.claims??[]),...(result.conflicts??[])])contacts.add(c.owner);
  for(const r of result.sections??[]){
    contacts.add(r.requester);
    for(const c of r.owners)contacts.add(c.owner);
  }
  const sides=new Set([...(result.files??[]),...(result.conflicts??[]),...(result.sections??[])].map(r=>r.side));
  const links=[];
  for(const row of active(db)){
    if(!contacts.has(row.owner)||sides.size&&!roles.some((role,i)=>sides.has(role)&&(row.mask&(1<<i))))continue;
    const b=db.blocker(row);
    links.push({owner:row.owner,mine:row.owner===who,seq:row.seq,kind:row.kind,state:row.state,
      blockedBySeq:b?.seq,blockingState:b?.state,blockedByMe:b?.owner===who||undefined});
  }
  return links.length?links:undefined;
}
