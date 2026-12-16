// A local inbox. Do not mistake a timeout, a missing worker or a stale
// report for evidence that a conversation has been abandoned.
import {resumeCandidate} from './listener-recovery.mjs';
import {sectionList} from './file-sections.mjs';
import {restartAdvice} from './review-resolution.mjs';
import {repairInfo} from './migration-repair.mjs';

const has=(db,name)=>!!db.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
const delay=300000;
export function reviewView(db,row,roles,who,now=Date.now()){
  if(row.state!=='review')return;
  const event=has(db,'review_events')&&db.sql('SELECT entered,acknowledged FROM review_events WHERE id=?').get(row.id);
  const entered=event?.entered??null,acknowledged=event?.acknowledged??null;
  const ageMs=entered===null?null:Math.max(0,now-entered);
  const hold=has(db,'edit_holds')&&db.sql('SELECT reviewAt,event FROM edit_holds WHERE id=?').get(row.id);
  const elapsedSinceDeadlineMs=hold?.reviewAt!=null&&hold.reviewAt<=now?now-hold.reviewAt:null;
  const listener=db.listener(row.id);
  const nativePending=row.requested==='native',live=db.hasLiveProcess(row);
  const recovery=!nativePending&&!live&&!listener&&row.kind!=='migration'&&has(db,'test_entries')?
    restartAdvice(db,row,roles,row.owner===who):undefined;
  const hint=nativePending?'verify-native-job':live?'check-worker-first':recovery?'check-exited-test':
    (!listener||has(db,'listener_peers'))&&hold&&resumeCandidate(db,row,roles,true)?'resume-migration':
    listener?.stage==='restoring'?'check-original-listener':'verify-original-work';
  const warning=acknowledged!==null?(now-acknowledged>=delay?'review-update-due':'review-acknowledged'):
    ageMs>=delay?'long-review':ageMs===null?'review-time-unknown':'review-needed';
  return {id:row.id,seq:row.seq,owner:row.owner,mine:row.owner===who,kind:row.kind,entered,ageMs,acknowledged,
    elapsedSinceDeadlineMs,event:hold?.event,workerOrChildLive:live,nativePending,warning,hint,recovery,
    listener:listener?{side:listener.side,stage:listener.stage}:undefined};
}

export function pendingSections(db,who,sides){
  // Most long-running waits have no requests. Do not deserialize every
  // unrelated agreement on each poll.
  const at=Date.now();
  if(!has(db,'file_sections')||!db.sql(`SELECT 1 FROM file_sections s JOIN file_claims c USING(side,name)
    WHERE c.owner=? AND s.requester<>? AND c.expires>? AND s.expires>? AND json_extract(s.body,'$.state')='pending'
    LIMIT 1`).get(who,who,at,at))return;
  const pending=sectionList(db,who,at).filter(r=>r.awaitingMe&&sides.includes(r.side))
    .map(({id,side,path,selection,route,tag,requester,anchored,existing,expires,revision})=>
      ({id,side,path,selection,route,tag,requester,anchored,existing,expires,revision}));
  if(!pending.length)return;
  // Correlate only direct scheduler edges. An application never grants a
  // write or implies that a queued job is going to edit this file.
  const senders=new Set(pending.map(p=>p.requester));
  for(const row of active(db)){
    if(!senders.has(row.owner))continue;
    const blocker=db.blocker(row);
    if(blocker?.owner!==who)continue;
    for(const p of pending)if(p.requester===row.owner)
      (p.waitingBehindYou??=[]).push({seq:row.seq,blockedBySeq:blocker.seq});
  }
  return pending;
}

const active=db=>db.sql('SELECT id,seq,kind,state,owner,mask,created,requested FROM jobs WHERE finished IS NULL ORDER BY seq').all();

// One conversation can submit several long tests before anyone proposes a
// section. Watch all of its live tickets without acquiring or renewing one.
export function watchMine(db,roles,who){
  const sectionRequests=pendingSections(db,who,roles);
  const tickets=active(db).filter(row=>row.owner===who).map(row=>{
    const review=row.state==='review'?reviewView(db,db.read(row.id),roles,who):undefined;
    const b=db.blocker(row);
    const blockingReview=b?.state==='review'?reviewView(db,db.read(b.id),roles,who):undefined;
    const repairs=row.kind==='migration'&&row.state==='finishing'&&row.requested==='final'?
      repairInfo(db,db.read(row.id))?.filter(r=>r.state==='open'):undefined;
    return {id:row.id,seq:row.seq,kind:row.kind,state:row.state,review,blockingReview,repairs,
      expiresAt:row.state==='ready'?Number(row.requested):undefined};
  });
  const waitReason=tickets.some(t=>t.state==='ready')?'ready':tickets.some(t=>t.review)?'review':
    tickets.some(t=>t.repairs?.length)?'repair':sectionRequests?'section-request':tickets.some(t=>t.blockingReview)?'blocking-review':
    tickets.length?undefined:'idle';
  return {waitReason,tickets,sectionRequests};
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
