// Submission hints never grant an Editor, waive an input seal or stop Play.
// Inspect only the two registered roles. Do no filesystem or CLI work from a
// SQLite transaction, including the transaction binding an edit to its test.
export function finishConflicts(spec,link,roles){
  if(!link)return [];
  const issues=[],host=link.listener;
  const bit=host&&1<<roles.indexOf(host.side);
  if(host&&(bit&link.mask)&&(!host.allowHost||bit&host.build)&&!spec.waitForEdit){
    issues.push(idleConflict(spec,host.side,roles,'Finish #'+link.seq+' restores'));
  }
  // An explicit migration nomination is validated separately, in the same
  // transaction. Never excuse an unrelated exact role or an ordinary writer.
  const selected=spec.acceptListener&&host&&link.writers?.findLast(w=>w.seq>link.seq&&(w.mask&bit));
  const accepts=selected?.plannedListener===host?.side&&selected&&
    (spec.acceptListener==='latest'||spec.acceptListener===selected.seq);
  const exact=link.mask&~link.allowed&~(accepts?bit:0);
  const writers=link.writers?.filter(w=>w.seq>link.seq&&(w.mask&exact));
  if(writers?.length&&!spec.queueExact&&!spec.allowPending){
    const names=roles.filter((_,i)=>writers.some(w=>w.mask&exact&(1<<i)));
    issues.push({kind:'version',editors:names,writers:writers.map(w=>w.seq),
      reason:'Exact '+names.join('/')+' inputs from #'+link.seq+' may be replaced by pending '+
        writers.map(w=>'#'+w.seq+' '+w.kind).join(', ')+
        '. Protect and recompile affected inputs with --follow-latest, or verify after publication.'+
        (spec.latest?' Use --allow-pending-writers after --follow-latest only if you accept invalidation.':
          ' Use --queue-exact only if you accept invalidation.')});
  }
  return issues;
}

export function idleConflict(spec,side,roles,prefix='Confirmed'){
  const peer=spec.allowHost&&roles.find((role,i)=>role!==side&&(spec.mask&(1<<i)));
  return {kind:'listener',side,...(peer?{compileIfCurrent:peer}:{}),
    reason:prefix+' '+side+' in idle Play. This request needs Edit Mode.'+
      (peer?' If the listener already has the intended inputs, use verify '+peer+
        ' to recompile only '+peer+' and recheck the idle listener.':'')+
      ' To wait intentionally use verify <scope> --wait-for-edit.'};
}

function listenerOwner(db,mask){
  return db.sql(`SELECT seq FROM jobs WHERE finished IS NULL AND (mask & ?)<>0
    AND (kind='open' OR state NOT IN ('queued','waiting')) ORDER BY seq LIMIT 1`).get(mask);
}

export function listenerHints(db,spec,roles,registered=[]){
  if(!db||!spec.test||!spec.build||spec.autoListener)return [];
  const target=spec.allowHost?spec.build:spec.mask;
  const checks=db.hasChecks?db.sql(`SELECT j.seq,json_extract(a.history,'$[#-1].idleSide') AS side
    FROM admission_checks a JOIN jobs j USING(id) WHERE j.finished IS NULL AND j.state='waiting'
    AND (a.mask & ?)<>0 AND a.retryAt>? ORDER BY a.retryAt DESC`).all(target,Date.now()):[];
  const origins=db.hasListenerOrigins?db.sql(`SELECT side,j.seq FROM listener_origins o JOIN jobs j ON j.id=o.id`).all():[];
  const result=[];
  for(const [i,side] of roles.entries()){
    const mask=1<<i;
    if(!(target&mask))continue;
    const recent=checks.find(r=>r.side===side),origin=origins.find(r=>r.side===side);
    if(!recent&&!origin&&!registered.includes(side))continue;
    const busy=listenerOwner(db,mask);
    result.push({side,observedBy:recent?.seq??origin?.seq,recentRefusal:!!recent,busy:busy?.seq});
  }
  return result;
}

export async function checkListeners(db,spec,roles,inspect,registered=[]){
  if(spec.waitForEdit||spec.autoListener||!spec.build||!spec.test)return;
  for(const {side,busy} of listenerHints(db,spec,roles,registered)){
    if(busy)continue;
    // A recent refusal is also only a hint. Never reject a new request
    // based on another worker's observation or a borrowed session.
    const bit=1<<roles.indexOf(side);
    let states;
    try{states=await inspect(bit);}catch{continue;}
    const s=states?.find(s=>s.side===side);
    if(s?.stable===true&&s.paused===false&&s.dirty===false&&s.playing===true&&
       s.idleHost===true&&!s.hostActivity&&!s.failedHost&&!s.pending&&Number.isSafeInteger(s.pid)&&s.pid>0&&
       !listenerOwner(db,bit))throw Error(idleConflict(spec,side,roles).reason+' No submission.');
  }
}

// This callback is project code. Storage estimates and observation privileges
// are registered per action, never selected directly by untrusted CLI flags.
export function submissionWork(spec,action){
  if(spec.test||spec.storage||action?.storage)
    return {storage:true,profile:action?.storageProfile?.(spec)};
  if(spec.kind==='automation'&&action?.preflight){
    const {profile,observer}=action.preflight(spec);
    return {storage:profile!==undefined,profile,observer:observer===true};
  }
  return {};
}

export function storageCheck(work,check){
  if(!work.storage)return;
  try{
    if(work.profile===undefined)check();
    else check(work.profile);
    return {profile:work.profile??'default',ready:true};
  }catch(error){
    return {profile:work.profile??'default',ready:false,code:error?.code,
      reason:String(error?.message??error).slice(0,1200)};
  }
}
