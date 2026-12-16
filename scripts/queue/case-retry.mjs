// An owner can ask for a smaller, separate run. Never convert evidence
// from a different load (or an interrupted suite) into a passing result.
import {caseResults} from './test-notices.mjs';
import {validSource} from './repeated-exceptions.mjs';

export const failedCasesReason=count=>'Failed cases: '+count+'. See caseResults.';

// The case contacts in a binding are not a test manifest. Only accept the
// runner's final single-line JSON when every settled verdict agrees in order.
export function settledCases(output,rows){
  if(!rows?.length||!output)return;
  const text=output.trimEnd();
  let doc;
  try{doc=JSON.parse(text.slice(text.lastIndexOf('\n')+1));}catch{return;}
  if(doc?.passed!==false||!Array.isArray(doc.reports)||doc.reports.length!==rows.length||
     !rows.every(({key,passed},i)=>doc.reports[i]?.key===key&&doc.reports[i].passed===passed))return;
  const remaining=doc.remaining===undefined&&!doc.interrupted?[]:doc.remaining;
  if(!Array.isArray(remaining)||remaining.length+rows.length>128||
     remaining.some(k=>typeof k!=='string'||!/^[A-Za-z0-9_][\w.-]{0,79}$/.test(k))||
     new Set([...rows.map(r=>r.key),...remaining]).size!==rows.length+remaining.length)return;
  return {remaining,interrupted:!!doc.interrupted,reports:doc.reports};
}

export function caseWaits(summary,rows,errors){
  const waits=[];
  // A stale Play can exit before writing the summary. A prefixed stderr
  // line can explain an already recorded failure but never validate a run.
  const lines=summary?[]:errors?.split(/\r?\n/)??[];
  for(const {key,passed,error:message} of summary?.reports??rows){
    const error=summary?message:lines.find(line=>line.startsWith(key+' ')&&line.includes('[ForcedWait]'));
    if(passed||typeof error!=='string')continue;
    // Extract bounded identifiers and counters only. No raw error strings,
    // objects, stacks or arguments from another case in the rollup.
    const hit=/\[ForcedWait\] ([a-zA-Z_][\w.+<>/-]{0,159})(?: \([\w. -]{1,96}:\d{1,8}\))? waited for ([\w -]{1,100})(?: \(initially [\w -]{1,160}\))?, elapsedMs=(\d{1,12}(?:\.\d{1,9})?), ticks=\d+, frequency=\d+, request=(-?\d+), detail=(-?\d+), resource=(-?\d+), thread=\d+/.exec(error.slice(0,4096));
    if(hit)waits.push({key,site:hit[1],operation:hit[2],elapsedMs:Number(hit[3]),request:hit[4],detail:hit[5],resource:hit[6]});
  }
  return waits;
}

function receipt(db,row){
  const rows=caseResults(db,row.id)??[];
  const summary=row.state==='failed'?settledCases(db.result(row.id).output,rows):undefined;
  return {rows,summary};
}

function sameLoad(entry,version,previous,previousVersion){
  return !!entry.signature&&entry.signature===previous.signature&&entry.binding===previous.binding&&
    entry.casePlan.entry===previous.casePlan?.entry&&!!version&&version===previousVersion;
}

// Completed suites may contain cases without a project contact. Keep a
// runner's explicit association separate from the immutable verdict and
// never override a declared stage (even if that stage did not fail).
function unboundCases(db,row,entry,summary,binding){
  if(row.kind!=='script'||row.state!=='failed'||!entry?.casePlan||entry.binding!==binding||
     !entry.signature||!row.version||db.window(row.id)?.pending!==0||!summary||summary.interrupted||
     summary.remaining.length||db.sql('SELECT 1 FROM review_events WHERE id=?').get(row.id))return [];
  return summary.reports.filter(r=>!r.passed&&!Object.hasOwn(entry.casePlan.cases,r.key)).map(r=>r.key);
}

export function linkCases(db,id,args,binding,masks){
  const remove=args[0]==='--remove';
  const [side,path,contact]=args,keys=args.slice(remove?1:3,-1);
  if(!id||args.at(-1)!=='--verified'||keys.length<1||keys.length>64||new Set(keys).size!==keys.length||
     !remove&&(!Object.hasOwn(masks,side)||!validSource(path)||!/^[a-f0-9]{16}$/.test(contact))||
     process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
    throw Error('Use link-cases <own failed ticket> <role> <Assets/file.cs> <current owner> <cases...> --verified or --remove <cases...> --verified.');
  return db.transaction(()=>{
    const row=db.mine(id),now=Date.now();
    if(remove){
      for(const key of keys)if(!db.sql('DELETE FROM test_case_contacts WHERE id=? AND name=?').run(id,key).changes)
        throw Error('No matching case link. Check cases before removing.');
      return {seq:row.seq,removed:keys};
    }
    const entry=db.testEntry(id);
    const eligible=unboundCases(db,row,entry,receipt(db,row).summary,binding);
    if(!(masks[side]&row.mask)||keys.some(k=>!eligible.includes(k)))
      throw Error('Only completed failures without a registered contact rule in this test scope can be linked.');
    const name=path.toLowerCase();
    const claim=db.sql('SELECT tag FROM file_claims WHERE side=? AND name=? AND path=? AND owner=? AND expires>?')
      .get(side,name,path,contact,now);
    if(!claim)throw Error('Check the current exact source registration with files check before linking.');
    for(const key of keys){
      const result=db.sql(`INSERT OR IGNORE INTO test_case_contacts
        SELECT id,name,?,?,?,?,?,? FROM test_cases WHERE id=? AND name=? AND passed=0 AND files='[]' AND observed>?`)
        .run(side,name,contact,path,claim.tag,now,id,key,now-86400000);
      if(!result.changes)throw Error('Case contact already set or older than 24 hours. Check cases first.');
    }
    return {seq:row.seq,side,path,contact,linked:keys};
  });
}

export function caseReview(db,id,binding,history=false){
  const row=db.mine(id),entry=db.testEntry(id);
  if(row.kind!=='script'||!entry?.casePlan)throw Error('Expected your own script ticket with reported cases.');
  const {rows,summary}=receipt(db,row);
  const failed=rows.filter(r=>!r.passed).map(r=>r.key);
  const view={seq:row.seq,state:row.state,entry:entry.casePlan.entry,reported:rows.length,
    passed:rows.length-failed.length,failed,remaining:summary?.remaining};
  if(row.state==='stale')view.blocked='Inputs changed. Discard all measurements, including passed cases.';
  else if(row.state!=='failed')view.blocked='Requires a finished failed ticket.';
  else if(!summary)view.blocked='Missing or inconsistent final case summary.';
  else if(!entry.signature||!row.version||entry.binding!==binding||db.window(id)?.pending!==0)
    view.blocked='Unconfirmed Editor load, binding or inputs.';
  else if(!failed.length||summary.interrupted||summary.remaining.length||row.code!==1||
          row.reason!==failedCasesReason(failed.length)||db.testReport(id).scriptExitCode!==1||
          db.sql('SELECT 1 FROM review_events WHERE id=?').get(id))
    view.blocked='Check interrupted work, whole-test evidence or restoration before a new run.';
  else view.retryKeys=failed;
  if(!history||!['failed','stale'].includes(row.state)||!failed.length)return view;
  const unbound=unboundCases(db,row,entry,summary,binding);
  if(unbound.length){
    const links=db.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='test_case_contacts'").get()?
      db.sql('SELECT name AS key,side,path,contact FROM test_case_contacts WHERE id=? ORDER BY name').all(id):[];
    if(links.length)view.caseContacts=links;
    const unmapped=unbound.filter(k=>!links.some(r=>r.key===k));
    if(unmapped.length)view.unmappedFailures=unmapped;
  }
  const waits=caseWaits(summary,rows,summary?undefined:db.result(id).errors);
  if(!waits.length)return view;
  view.forcedWaits=waits;
  view.waitEvidence=summary?'summary':'diagnostic-stderr';
  // Read only the original owner's bounded queue history on explicit request.
  // Correlation spans loads, while eligibility for a retry never does.
  const older=db.sql("SELECT id,seq,state,version FROM jobs WHERE owner=? AND kind='script' AND state='failed' "+
    "AND finished BETWEEN ? AND ? AND seq<>? AND instr(output,'[ForcedWait]')>0 ORDER BY finished DESC LIMIT 64")
    .all(row.owner,row.started-86400000,row.started,row.seq);
  for(const prior of older){
    const other=db.testEntry(prior.id);
    if(!entry.binding||other?.casePlan?.entry!==view.entry||other.binding!==entry.binding)continue;
    const earlier=receipt(db,prior);
    if(!earlier.summary)continue;
    const previous=caseWaits(earlier.summary,earlier.rows);
    for(const current of waits)for(const w of previous){
      if(current.site!==w.site||current.operation!==w.operation||current.detail!==w.detail||
         current.resource!==w.resource||current.related?.length>=8)continue;
      (current.related??=[]).push({seq:prior.seq,key:w.key,elapsedMs:w.elapsedMs,request:w.request,
        sameLoad:row.state==='stale'?null:sameLoad(entry,row.version,other,prior.version)});
    }
  }
  return view;
}

// Only on an explicit owner read. The gap between two reports can include
// setup and cleanup. A ticket's reservation is not proof of CPU usage.
export function caseLoad(db,id,binding,keys,scopeName,verificationInfo){
  const row=db.mine(id),entry=db.testEntry(id);
  if(!entry?.casePlan||entry.binding!==binding)throw Error('Expected this project and the original test binding.');
  const sampled=db.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='test_case_samples'").get();
  const cases=db.sql('SELECT c.name,c.passed,c.observed'+(sampled?',s.runner,s.at,s.cpu,s.rss,s.available,s.offline,s.peers':'')+
    ' FROM test_cases c '+(sampled?'LEFT JOIN test_case_samples s USING(id,name) ':'')+'WHERE c.id=? ORDER BY c.rowid').all(id);
  if(keys.length>128||new Set(keys).size!==keys.length||keys.some(k=>!cases.some(r=>r.name===k)))
    throw Error('Select distinct cases already reported by this ticket.');
  const retained=db.sql(`SELECT j.seq,j.kind,j.started,j.finished,p.began,p.ended FROM jobs j
    LEFT JOIN test_preparations p USING(id)
    WHERE j.id<>? AND j.created<=? AND (j.finished IS NULL OR j.finished>=?) ORDER BY j.seq`)
    .all(id,cases.at(-1)?.observed??row.started,row.started);
  const failed=cases.some(c=>!c.passed);
  const observations=[];
  for(const [index,c] of cases.entries()){
    if(keys.length?!keys.includes(c.name):failed&&c.passed)continue;
    const prior=cases[index-1],from=prior?.observed??row.started;
    const overlaps=(a,b)=>a!=null&&a<=c.observed&&(b==null||b>from);
    const sameRunner=prior&&c.runner&&prior.runner===c.runner&&c.at>=prior.at;
    const active=c.peers&&JSON.parse(c.peers).map(([seq,kind,mask,state,preparing])=>
      ({seq,kind,editors:scopeName(mask),state,...(preparing?{preparing:true}:{})}));
    const interval=from==null||from>c.observed?null:{
      from,previousKey:prior?.name,
      reservations:retained.filter(r=>overlaps(r.started,r.finished)).map(r=>r.seq),
      preparations:retained.filter(r=>overlaps(r.began,r.ended)).map(r=>r.seq)};
    const mib=n=>n==null?null:Math.round(n/1048576);
    observations.push({key:c.name,passed:!!c.passed,reportedAt:c.observed,retainedInterval:interval,
      sample:active?{availableMiB:mib(c.available),runnerRssMiB:mib(c.rss),recentOfflineGrantMiB:mib(c.offline),active,
        sincePrevious:sameRunner?{elapsedMs:Math.round(c.at-prior.at),
          runnerCpuMs:c.cpu!=null&&prior.cpu!=null&&c.cpu>=prior.cpu?(c.cpu-prior.cpu)/1000:null}:null}:null});
  }
  return {after:verificationInfo(db.verification(id)),observations,
    note:'Samples are taken at report boundaries only. Retained intervals use local ticket history. '+
      'Reservations, recent grants and queued jobs do not measure Editor or machine CPU.'};
}

export function retryScope(db,spec,binding,current){
  const id=spec.retryCases,view=caseReview(db,id,binding),prior=db.mine(id);
  if(!view.retryKeys)throw Error(view.blocked);
  if(spec.casePlan?.entry!==view.entry||spec.mask!==prior.mask||spec.release)
    throw Error('Retry the same registered script and Editor scope without early release.');
  const args=spec.args,keys=view.retryKeys,known=new Set(caseResults(db,id).map(c=>c.key));
  if(args.length<keys.length||keys.some((key,i)=>args[args.length-keys.length+i]!==key)||
     args.slice(0,-keys.length).some(a=>known.has(a)))
    throw Error('Supply fresh setup arguments followed by exactly the retryKeys from cases <ticket>.');
  if(current&&!sameLoad(current.entry,current.version,db.testEntry(id),prior.version))
    throw Error('Editor load or script inputs differ from #'+prior.seq+'.');
  return {seq:prior.seq,keys};
}
