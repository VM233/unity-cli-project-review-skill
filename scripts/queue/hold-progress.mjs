// A worker polling its own ticket is not evidence of user activity.
// A report describes only what the owner said at that time.
import {nativeView} from './native-operation.mjs';

export const holdLimit=30*60*1000;
const longHold=5*60*1000;

// A review pauses only a directly blocked admission. Close the interval
// even when the waiting worker has not polled since the last recovery.
export function endReviewWait(db,blocker,now=Date.now(),remaining=0){
  // A partial recovery ends only waits that no longer intersect the review.
  db.sql(`UPDATE admission_progress SET through=max(through,?) WHERE id IN
    (SELECT o.id FROM offer_waits o JOIN jobs j ON j.id=o.id WHERE o.blocker=? AND (j.mask & ?)=0)`)
    .run(now,blocker,remaining);
  db.sql('UPDATE offer_waits SET credit=min(?,credit+max(0,?-since)),since=NULL,blocker=NULL WHERE blocker=? '+
    'AND NOT EXISTS(SELECT 1 FROM jobs WHERE jobs.id=offer_waits.id AND (mask & ?)<>0)')
    .run(holdLimit,now,blocker,remaining);
}

export function offerWindow(db,row,now=Date.now()){
  // Exclusive applicants spend the same time behind earlier work as patch
  // and test applicants. Jobs already waiting at upgrade have no credit row.
  const clock=automaticWindow(db,row,now);
  if(clock)return clock;
  const record=db.sql('SELECT * FROM offer_waits WHERE id=?').get(row.id);
  if(!record)return;
  const credit=Math.min(holdLimit,record.credit+(record.since===null?0:Math.max(0,now-record.since)));
  return {reviewExcludedMs:credit,paused:record.since!==null&&credit<holdLimit,
    deadline:row.created+holdLimit+credit,latestDeadline:row.created+2*holdLimit};
}

export function trackReviewWait(db,row,blocking,now=Date.now()){
  const active=blocking?.state==='review'?blocking.id:null;
  const prior=db.sql('SELECT * FROM offer_waits WHERE id=?').get(row.id);
  if((prior?.blocker??null)===active)return;
  const spent=prior?.since!=null?Math.max(0,now-prior.since):0;
  const credit=Math.min(holdLimit,(prior?.credit??0)+spent);
  const automatic=automaticWindow(db,row,now);
  const deadline=automatic?.deadline??row.created+holdLimit+credit;
  const next=credit+(automatic?.progressMs??0)<holdLimit&&now<deadline?active:null;
  if(spent&&automatic)db.sql('UPDATE admission_progress SET through=max(through,?) WHERE id=?').run(now,row.id);
  if(prior||next)db.sql('INSERT OR REPLACE INTO offer_waits VALUES(?,?,?,?)').run(row.id,next,next?now:null,credit);
}

// One clock for the worker, status, and progress updates. The two
// preparation intervals have their own lifecycle. Completed Editor work and
// time directly blocked by review share a single bounded extension.
const clocks=`SELECT a.id,a.credit,a.through,a.via,w.created,w.requested,w.state,
    p.began,p.ended,r.began AS firstStart,r.elapsed,
    o.since,o.credit AS excluded,v.finished AS viaFinished
  FROM admission_progress a JOIN jobs w ON w.id=a.id
  LEFT JOIN test_preparations p ON p.id=a.id
  LEFT JOIN preparation_rechecks r ON r.id=a.id
  LEFT JOIN offer_waits o ON o.id=a.id
  LEFT JOIN jobs v ON v.seq=a.via`;

function clockView(a,now){
  const prepared=(a.elapsed??0)+(a.began==null?0:Math.max(0,(a.ended??now)-a.began));
  const review=Math.min(holdLimit-a.credit,(a.excluded??0)+(a.since==null?0:Math.max(0,now-a.since)));
  const deadline=a.created+holdLimit+a.credit+prepared+review;
  const remainingMs=Math.max(0,deadline-now);
  const paused=a.since!=null&&a.credit+review<holdLimit;
  const warning=!paused&&a.requested==null&&remainingMs<=longHold?
    (remainingMs?'admission-expiring':'admission-expired'):undefined;
  return {progressMs:a.credit,lastProgress:a.via,lastCompleted:a.viaFinished==null?null:a.via,
    preparationMs:prepared,reviewExcludedMs:review,paused,remainingMs,warning,
    deadline,latestDeadline:a.created+2*holdLimit+prepared};
}

export function automaticWindow(db,row,now=Date.now()){
  const a=db.sql(clocks+' WHERE a.id=?').get(row.id);
  if(a)return clockView(a,now);
}

export function admissionAlerts(db,now){
  const alerts=new Map();
  if(db.sql(`SELECT count(*) AS n FROM sqlite_schema WHERE type='table'
    AND name IN ('admission_progress','test_preparations','preparation_rechecks','offer_waits')`).get().n!==4)return alerts;
  for(const a of db.sql(clocks+` WHERE w.finished IS NULL AND w.started IS NULL
      AND w.state IN ('queued','waiting','checking') AND w.requested IS NULL AND w.created<=?`).all(now-holdLimit+longHold)){
    const view=clockView(a,now);
    if(view.warning)alerts.set(a.id,view);
  }
  return alerts;
}

// Only a settled job or a distinct, declared case can advance this clock.
// Cut off overlaps with parallel work, preparation, owner input review and
// other tickets' reviews. A late receipt cannot revive an expired ticket.
export function advanceAdmissions(db,prior,state,end){
  if(!['succeeded','failed','settled-case'].includes(state)||prior.started==null||prior.started>=end||
     ['write','probe'].includes(prior.kind)||db.sql('SELECT 1 FROM review_events WHERE id=?').get(prior.id))return;
  const rank=db.preparationOrder(prior.id)??prior.seq;
  const pending=db.sql(clocks+`
    LEFT JOIN admission_returns b ON b.id=w.id AND b.blocker=?
    WHERE (w.seq>? OR b.id IS NOT NULL) AND (w.mask & ?)<>0 AND w.started IS NULL
      AND w.state='queued' AND w.requested IS NULL AND w.finished IS NULL AND o.since IS NULL
      AND a.through<? AND a.credit<? AND (p.began IS NULL OR p.ended IS NOT NULL)`)
    .all(prior.id,rank,prior.mask,end,holdLimit);
  for(const a of pending){
    const view=clockView(a,end);
    const from=Math.max(prior.started,a.through,a.ended??0,(a.firstStart??0)+(a.elapsed??0));
    const delta=Math.min(end-from,holdLimit-view.reviewExcludedMs-a.credit);
    if(delta>0&&view.remainingMs>0)db.sql('UPDATE admission_progress SET credit=credit+?,through=?,via=? WHERE id=?')
      .run(delta,end,prior.seq,a.id);
  }
}

export function startHold(db,id,at,event='granted'){
  db.sql('INSERT OR REPLACE INTO edit_holds(id,since,reviewAt,event) VALUES(?,?,?,?)')
    .run(id,at,at+holdLimit,event);
}

export function returnHold(db,id,requested){
  // Count only writable intervals. No new budget per checkpoint, progress
  // report or worker heartbeat. Consume the pause once under the same lock.
  const now=Date.now(),pause=db.sql('DELETE FROM migration_pauses WHERE id=? RETURNING since').get(id);
  const elapsed=pause?Math.max(0,now-pause.since):0;
  db.sql('UPDATE edit_holds SET since=?,reviewAt=reviewAt+?,event=?,stage=NULL,reported=NULL,done=NULL,total=NULL WHERE id=?')
    .run(now,elapsed,requested==='checkpoint'?'checkpoint-complete':'repair-needed',id);
}

export function holdDeadline(db,id){
  return db.sql('SELECT reviewAt FROM edit_holds WHERE id=?').get(id).reviewAt;
}

export function reportProgress(db,owner,id,args){
  const [stage,done,total]=args;
  if(!id||!['preparing','editing','reviewing'].includes(stage)||args.length!==1&&
      !(args.length===3&&/^(0|[1-9]\d{0,6})$/.test(done)&&/^[1-9]\d{0,6}$/.test(total)&&+done<=+total))
    throw Error('Use progress <held id> preparing|editing|reviewing [done total].');
  const now=Date.now();
  // An older worker may lack an exact clock. Do not invent or reset one.
  if(!db.sql('INSERT INTO edit_holds(id,stage,reported,done,total) SELECT id,?,?,?,? FROM jobs '+
    "WHERE id=? AND owner=? AND state='held' AND kind IN ('edit','migration','write') "+
    'ON CONFLICT(id) DO UPDATE SET stage=excluded.stage,reported=excluded.reported,done=excluded.done,total=excluded.total')
    .run(stage,now,done==null?null:+done,total==null?null:+total,id,owner).changes)
    throw Error('Progress requires your own current held ticket.');
}

// Only fixed enums, counters and public queue identities. Never expose file
// contents, owner command lines, native receipts or compiler diagnostics.
export function heldView(db,id,now=Date.now(),legacy=false){
  const fields=legacy?'NULL AS since,NULL AS event,NULL AS reviewAt,NULL AS stage,NULL AS reported,NULL AS done,NULL AS total':
    'h.since,h.event,h.reviewAt,h.stage,h.reported,h.done,h.total';
  const row=db.sql('SELECT j.seq,j.owner,j.kind,j.started,j.created,'+fields+' FROM jobs j '+
    (legacy?'':'LEFT JOIN edit_holds h ON h.id=j.id ')+
    "WHERE j.id=? AND j.state='held' AND j.kind IN ('write','edit','migration')").get(id);
  if(!row)return;
  const {seq,owner,kind,event,stage,reported,done,total}=row;
  // Older migrations may already have crossed a checkpoint or recovered
  // a listener. Their initial job start is not a reliable grant timestamp.
  const since=row.since??(kind==='migration'?null:row.started);
  const reviewAt=row.reviewAt??(kind==='write'?row.created+holdLimit:kind==='edit'?row.started+holdLimit:null);
  const heldMs=since==null?null:Math.max(0,now-since);
  const reviewInMs=reviewAt==null?null:Math.max(0,reviewAt-now);
  const deadlineSource=row.reviewAt!=null||kind==='write'?'recorded':reviewAt==null?'unknown':'estimated';
  const warning=reviewInMs===0?'review-due':stage==='preparing'?'prepare-outside-hold':
    heldMs>=longHold?'long-hold':undefined;
  return {id,seq,kind,owner,since,heldMs,reviewAt,reviewInMs,deadlineSource,event:event??'unrecorded',warning,
    report:reported==null?null:{stage,reportedAt:reported,ageMs:Math.max(0,now-reported),done,total}};
}

// Time existing restoration reads only. Each role owns one active step.
// Waiting for a peer is distinct from sleeping before another local retry.
// Keep one bounded snapshot on the entry, never a stream of poll events.
export function restorationProgress(db,id,sides,now){
  const startedAt=now();
  const editors=sides.map(side=>({side,attempts:0,step:'waiting',since:startedAt,spentMs:{}}));
  const snapshot={startedAt,editors};
  const update=db.sql(`UPDATE test_entries SET context=json_set(context,'$.restoration',json(?))
    WHERE id=? AND EXISTS (SELECT 1 FROM jobs WHERE id=? AND state='running' AND pid=?)`);
  function save(){
    update.run(JSON.stringify(snapshot),id,id,process.pid);
  }
  function change(row,step,at){
    const {spentMs,since}=row;
    spentMs[row.step]=(spentMs[row.step]??0)+Math.max(0,at-since);
    row.step=step;
    row.since=at;
  }
  return {
    // An already-issued read may finish after the other side's failure.
    // It cannot authorize release. Keep only a saved, bound observation
    // for the owner's independent recovery check. Persist it at finish.
    observed(state,original){
      const row=editors.find(e=>e.side===state.side);
      if(row&&snapshot.finishedAt==null&&original?.playing===false&&original.pid===state.pid&&
         original.scene&&original.scene===state.scene&&state.playing===true&&state.stable===true&&
         state.dirty===false&&state.paused===false)row.playAfterEdit=true;
    },
    step(side,step,reason,closingProof){
      const row=editors.find(s=>s.side===side);
      if(!row||snapshot.finishedAt!=null)return;
      if(step==='status'){
        row.attempts++;
        delete row.playAfterEdit;
      }
      // Only a completed read can identify a detached listener. A later
      // ambiguous response must invalidate an earlier observation.
      if(step==='retry'||step==='waiting')row.closingProof=closingProof;
      if(reason){
        row.lastUnmet=reason.slice(0,256);
        row.lastUnmetStep=row.step;
      }
      change(row,step,now());
      save();
    },
    finish(confirmed){
      const at=now();
      snapshot.finishedAt=at;
      snapshot.elapsedMs=Math.max(0,at-startedAt);
      snapshot.confirmed=confirmed;
      for(const row of editors)change(row,confirmed?'confirmed':'unconfirmed',at);
      save();
    }
  };
}

function publicRestoration(json){
  if(!json)return;
  const {startedAt,finishedAt,confirmed,editors}=JSON.parse(json);
  return {startedAt,finishedAt,confirmed,editors:editors.map(({side,attempts,step,since})=>
    ({side,attempts,step,since}))};
}

// Take over the script entry connection only when a timer is scheduled.
// A busy store drops a pulse. No retries on the hot path, no timer in the
// parent worker, no Editor calls and no lease or queue deadline changes.
export function startRunnerHeartbeat(db,id,token){
  let attached=false;
  function pulse(){
    try{
      attached=db.runnerPulse(id,token,attached);
      return attached;
    }catch(error){
      return [5,6].includes(error.errcode&255); // SQLITE_BUSY or SQLITE_LOCKED
    }
  }
  db.db.exec('PRAGMA busy_timeout=0');
  if(!pulse())return false;
  const timer=setInterval(()=>{
    if(pulse())return;
    clearInterval(timer);
    db.close();
  },30000);
  timer.unref();
  return true;
}

// Only return counters from armed, still-running tests. Do not fetch a runner's
// payload, diagnostics, case names or contacts into a waiter's response. Read
// the full active set once per status listing, including independent Editors.
export function testProgressSnapshot(db){
  const progress=new Map();
  if(db.sql(`SELECT count(*) AS n FROM sqlite_schema WHERE type='table'
    AND name IN ('test_entries','test_reports','test_cases')`).get().n!==3)return progress;
  const rows=db.sql(`SELECT j.id,r.script_code IS NOT NULL AS exited,j.requested='native' AS native,
      ${db.hasTestRunners?'h.entered,h.heartbeat,h.native_since,h.native_returns,h.last_return,':''}
      json_type(e.context,'$.casePlan')='object' AS reports,
      json_array_length(e.context,'$.casePlan.keys') AS expected,
      json_extract(e.context,'$.caseProgress.total') AS declared,
      json_extract(e.context,'$.caseProgress.completed') AS settled,
      json_extract(e.context,'$.caseProgress.at') AS at,
      json_extract(e.context,'$.restoration') AS restoration,
      (SELECT count(*) FROM json_each(e.context,'$.casePlan.keys') k
        JOIN test_cases c ON c.id=j.id AND c.name=k.value) AS matched,
      count(t.name) AS completed,max(t.observed) AS observed
    FROM jobs j JOIN test_reports r ON r.id=j.id
    ${db.hasTestRunners?'LEFT JOIN test_runners h ON h.id=j.id AND h.pid=j.child':''}
    LEFT JOIN test_entries e ON e.id=j.id LEFT JOIN test_cases t ON t.id=j.id
    WHERE j.state='running' AND j.finished IS NULL GROUP BY j.id`).all();
  for(const row of rows){
    // A contact map can be sparse. Never infer a denominator from it or
    // from arguments, previous runs, Play transitions or log activity.
    const reported=row.reports||row.completed;
    const completed=reported?row.completed:row.settled;
    const target=row.expected==null?row.declared:row.matched===row.completed?row.expected:null;
    const at=reported?row.observed:row.at;
    const known=Number.isSafeInteger(completed)&&completed>=0;
    const total=Number.isSafeInteger(target)&&target>0&&(!known||completed<=target)?target:null;
    // A total is only a display hint. Reaching it never implies that the
    // runner has exited, that restoration succeeded, or that the test passed.
    const runner=!row.exited&&!known&&row.entered!=null?{
      enteredAt:row.entered,heartbeatAt:row.heartbeat,nativeStartedAt:row.native_since,
      nativeReturns:row.native_returns,lastNativeReturnAt:row.last_return
    }:undefined;
    const stage=row.exited?'script-exited':runner?(row.native?'native-active':'script-running'):!known||!completed?'armed':
      total===completed?'cases-reported':'reporting-cases';
    const native=row.native&&nativeView(db,row.id);
    progress.set(row.id,{
      stage,...(runner?{runner}:{}),...(row.exited&&row.restoration?{restoration:publicRestoration(row.restoration)}:{}),
      completed:known?completed:null,total,...(row.native?{nativePending:true}:{}),...(native?{native}:{}),
      lastProgressAt:known&&completed>0&&Number.isSafeInteger(at)&&at>0&&at<=8640000000000000?at:null
    });
  }
  return progress;
}

export function testProgressMessage(seq,progress){
  if(!progress)return '';
  const {completed,total,lastProgressAt,stage,native,restoration,runner}=progress;
  const activity=runner&&['heartbeat='+new Date(runner.heartbeatAt).toISOString(),'native-returns='+runner.nativeReturns,
    runner.nativeStartedAt&&'native-since='+new Date(runner.nativeStartedAt).toISOString(),
    runner.lastNativeReturnAt&&'last-native-return='+new Date(runner.lastNativeReturnAt).toISOString()].filter(Boolean).join(' ');
  const job=native&&['native='+native.status,'last-step='+new Date(native.progressed).toISOString(),
    native.cancellation&&'cancel='+native.cancellation,native.deadline&&'until='+new Date(native.deadline).toISOString()].filter(Boolean).join(' ');
  return ['#'+seq,stage,completed==null?'case progress unknown':'cases='+completed+'/'+(total??'?'),
    lastProgressAt?'last-progress='+new Date(lastProgressAt).toISOString():'',activity,job,
    restoration?.editors.map(s=>s.side+'='+s.step+'#'+s.attempts).join(' ')].filter(Boolean).join(' ');
}

// Read the actual scheduler decision, including eligible single-side work
// bypassing a parked pair. A queue position alone is not proof of blocking.
export function holdSnapshot(db,scopeName,now=Date.now()){
  const legacy=!db.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='edit_holds'").get();
  const rows=db.sql('SELECT id,seq,kind,state,mask,created FROM jobs WHERE finished IS NULL ORDER BY seq').all();
  const holds=new Map();
  const tests=rows.some(r=>r.state==='running')?testProgressSnapshot(db):new Map();
  for(const row of rows){
    if(row.state==='held'){
      const view=heldView(db,row.id,now,legacy);
      if(view)holds.set(row.id,{...view,editors:scopeName(row.mask),blocking:[]});
    }else if(tests.has(row.id)){
      holds.set(row.id,{seq:row.seq,kind:row.kind,state:row.state,editors:scopeName(row.mask),
        testProgress:tests.get(row.id),blocking:[]});
    }
  }
  if(holds.size)for(const row of rows){
    const held=holds.get(db.blocker(row)?.id);
    if(held)held.blocking.push({seq:row.seq,kind:row.kind,editors:scopeName(row.mask),queuedAt:row.created});
  }
  return [...holds.values()];
}

export function holdMessage(view){
  if(!view)return '';
  const {seq,kind,report,heldMs,warning,event,deadlineSource,reviewAt}=view;
  const progress=report?[report.stage,report.total?report.done+'/'+report.total:'','reported='+new Date(report.reportedAt).toISOString()]:
    ['owner progress unknown'];
  return ['#'+seq,kind,heldMs==null?'held since unknown':'held='+Math.floor(heldMs/60000)+'m',event,...progress,
    reviewAt?(deadlineSource==='estimated'?'estimated-':'')+'review='+new Date(reviewAt).toISOString():'',
    warning,warning?'Prepare off-ticket. Use submit patch for independent source edits. Never preempt a holder.':'']
    .filter(Boolean).join(' ');
}
