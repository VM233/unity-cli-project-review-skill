// A worker polling its own ticket is not evidence of user activity.
// A report describes only what the owner said at that time.
import {nativeView} from './native-operation.mjs';

export const holdLimit=30*60*1000;
const longHold=5*60*1000;

// Credit only time blocked by an actual review and only for offers that
// still require an explicit take. A late worker never extends an expired
// ticket. Closing the edge on recovery also covers a paused waiting worker.
export function endReviewWait(db,blocker,now=Date.now(),remaining=0){
  // A partial recovery ends only waits that no longer intersect the review.
  db.sql('UPDATE offer_waits SET credit=min(?,credit+max(0,?-since)),since=NULL,blocker=NULL WHERE blocker=? '+
    'AND NOT EXISTS(SELECT 1 FROM jobs WHERE jobs.id=offer_waits.id AND (mask & ?)<>0)')
    .run(holdLimit,now,blocker,remaining);
}

export function offerWindow(db,row,now=Date.now()){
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
  const next=credit<holdLimit&&now<row.created+holdLimit+credit?active:null;
  if(prior||next)db.sql('INSERT OR REPLACE INTO offer_waits VALUES(?,?,?,?)').run(row.id,next,next?now:null,credit);
}

// Only a completed predecessor returns time to an automatic waiter.
// A later-finishing parallel job can contribute only its uncovered tail.
// Never renew a stalled worker, a review, or an already expired wait.
export function advanceAdmissions(db,prior,state,end){
  if(!['succeeded','failed'].includes(state)||prior.started==null||prior.started>=end||
     ['write','probe'].includes(prior.kind)||db.sql('SELECT 1 FROM review_events WHERE id=?').get(prior.id))return;
  db.sql(`UPDATE admission_progress AS a SET
      credit=min(?,a.credit+?-max(a.through,?)),through=?,via=?
    FROM jobs AS w WHERE w.id=a.id AND w.seq>? AND (w.mask & ?)<>0 AND w.started IS NULL
      AND w.state='queued' AND w.requested IS NULL AND w.finished IS NULL
      AND a.through<? AND a.credit<? AND w.created+?+a.credit>?
      AND NOT EXISTS(SELECT 1 FROM test_preparations p WHERE p.id=w.id AND p.began IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM preparation_rechecks r WHERE r.id=w.id)`)
    .run(holdLimit,end,prior.started,end,prior.seq,db.preparationOrder(prior.id)??prior.seq,prior.mask,end,holdLimit,holdLimit,end);
}

export function automaticWindow(db,row,now=Date.now()){
  const progress=db.sql('SELECT credit,via FROM admission_progress WHERE id=?').get(row.id);
  if(!progress)return;
  const p=db.preparation(row.id);
  const prepared=p?(db.preparationRecheck(row.id)?.elapsed??0)+
    (p.began==null?0:Math.max(0,(p.ended??now)-p.began)):0;
  return {progressMs:progress.credit,lastCompleted:progress.via,preparationMs:prepared,
    deadline:row.created+holdLimit+progress.credit+prepared,latestDeadline:row.created+2*holdLimit+prepared};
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
