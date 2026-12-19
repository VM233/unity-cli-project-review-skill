// An owner can ask for a smaller, separate run. Never convert evidence
// from a different load (or an interrupted suite) into a passing result.
import {caseResults} from './test-notices.mjs';
import {memoryDuring,signalsDuring} from './graphics-load.mjs';
import {protocolFailure} from './native-review.mjs';
import {casePollDetails} from './case-polls.mjs';
import {forcedWait,runtimeWait} from './test-evidence.mjs';
import {MiB,minimumFree} from './compile-budget.mjs';
import {validSource} from './repeated-exceptions.mjs';

export const failedCasesReason=count=>'Failed cases: '+count+'. See caseResults.';

// The case contacts in a binding are not a test manifest. Only accept the
// runner's final single-line JSON when every settled verdict agrees in order.
export function settledCases(output,rows=[]){
  if(!Array.isArray(rows)||!output)return;
  const text=output.trimEnd();
  let doc;
  try{doc=JSON.parse(text.slice(text.lastIndexOf('\n')+1));}catch{return;}
  if(doc?.passed!==false||!Array.isArray(doc.reports)||doc.reports.length!==rows.length||
     !rows.every(({key,passed},i)=>doc.reports[i]?.key===key&&doc.reports[i].passed===passed))return;
  const remaining=doc.remaining===undefined&&!doc.interrupted?[]:doc.remaining;
  if(!Array.isArray(remaining)||remaining.length+rows.length>128||
     remaining.some(k=>typeof k!=='string'||!/^[A-Za-z0-9_][\w.-]{0,79}$/.test(k))||
     new Set([...rows.map(r=>r.key),...remaining]).size!==rows.length+remaining.length)return;
  if(doc.interrupted==='capture_incomplete'){
    // The current case never returned a verdict, even if it was the first
    // one. Keep it outstanding and verify the exact complement in order.
    const {key,stage}=doc.capture??{};
    const unstarted=remaining.filter(name=>name!==key);
    if(!remaining.includes(key)||!['waiting-for-capture','reading-capture'].includes(stage)||
       !Array.isArray(doc.unstarted)||doc.unstarted.length!==unstarted.length||
       unstarted.some((name,i)=>doc.unstarted[i]!==name))return;
    return {remaining,interrupted:true,reports:doc.reports,capture:{key,stage},unstarted};
  }
  if(!rows.length)return;
  return {remaining,interrupted:!!doc.interrupted,reports:doc.reports};
}

// Only trust a complete array in the matching, ordered case summary.
// A clipped terminal line cannot establish the case index or the counter.
function summaryWait(text){
  if(typeof text!=='string'||text.length>65536||!text.includes('runtime-wait')||!/^\s*\[/.test(text))return;
  try{return runtimeWait(JSON.parse(text));}catch{/* Retain the original verdict. */}
}

export function caseDetails(db,row){
  const details=caseResults(db,row.id,true);
  if(details&&row.state==='failed'){
    const summary=settledCases(db.result(row.id).output,details);
    summary?.reports.forEach(({passed,error},i)=>{
      const wait=!passed&&summaryWait(error);
      if(wait)details[i].runtimeWait=wait;
    });
  }
  return details;
}

export function caseWaits(summary,rows,errors){
  const waits=[];
  // A stale Play can exit before writing the summary. A prefixed stderr
  // line can explain an already recorded failure but never validate a run.
  const lines=summary?[]:errors?.split(/\r?\n/)??[];
  for(const {key,passed,error:message,forcedWait:marker} of summary?.reports??rows){
    if(passed)continue;
    const error=summary?message:lines.find(line=>line.startsWith(key+' ')&&line.includes('[ForcedWait]'));
    const primary=typeof error==='string'&&((summary&&summaryWait(error))||forcedWait(error));
    if(primary)waits.push({key,...primary});
    // A script may report an exception and an independent forced wait.
    // Use only this failed case's full marker. Do not read sibling logs.
    if(!summary||typeof marker!=='string')continue;
    const extra=forcedWait(marker,true);
    if(extra&&(!primary||['site','operation','elapsedMs','request','detail','resource'].some(k=>primary[k]!==extra[k])))
      waits.push({key,...extra,source:'forcedWait'});
  }
  return waits;
}

// Contacts are intentionally sparse. Only a manifest explicitly returned
// for this invocation can prove that a requested case is missing.
function caseCoverage(plan,rows=[]){
  if(!plan?.keys)return;
  const expected=new Set(plan.keys),reported=new Set(rows.map(r=>r.key));
  return {expected:expected.size,missing:plan.keys.filter(k=>!reported.has(k)),
    unexpected:[...reported].filter(k=>!expected.has(k))};
}
const caseMismatch=coverage=>!!(coverage?.missing.length||coverage?.unexpected.length);

export function caseProblems(plan,rows,outcome,scriptFailed){
  if(!plan)return [];
  const issues=[];
  if(caseMismatch(caseCoverage(plan,rows)))
    issues.push('Reported cases differ from the registered selection. Inspect cases.');
  const summary=scriptFailed&&settledCases(outcome.output,rows);
  if(summary?.capture)issues.push('Capture interrupted before a case verdict. Inspect cases for outstanding work.');
  if(scriptFailed&&!summary){
    const issue=protocolFailure(outcome.errors);
    issues.push((issue?'Invalid CLI JSON. ':'')+'No matching final case summary. Inspect cases and original receipts.');
  }
  return issues;
}

function partialReport(db,row,entry,rows,result){
  const code=db.testReport(row.id).scriptExitCode;
  if(code===0||!['failed','stale','review'].includes(row.state))return;
  const reported=new Set(rows.map(r=>r.key)),announced=new Set();
  const known=new Set(entry.casePlan.keys??Object.keys(entry.casePlan.cases));
  // Progress output can be truncated or printed before setup. A line is
  // only a lead for the owner, never proof of execution or a verdict.
  for(const line of (result.output??'').split(/\r?\n/)){
    if(!line.startsWith('Running '))continue;
    const key=line.slice(8);
    if(known.has(key)&&!reported.has(key))announced.add(key);
  }
  return {scriptExitCode:code??null,reports:rows,lastReported:rows.at(-1)?.key,
    announcedWithoutResult:[...announced],cliError:protocolFailure(result.errors)};
}

function receipt(db,row){
  const rows=caseResults(db,row.id)??[];
  const result=['failed','stale','review'].includes(row.state)?db.result(row.id):undefined;
  const summary=row.state==='failed'?settledCases(result.output,rows):undefined;
  return {rows,summary,result};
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
     summary.remaining.length||caseMismatch(caseCoverage(entry.casePlan,summary.reports))||
     db.sql('SELECT 1 FROM review_events WHERE id=?').get(row.id))return [];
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
  const {rows,summary,result}=receipt(db,row);
  const failed=rows.filter(r=>!r.passed).map(r=>r.key);
  const view={seq:row.seq,state:row.state,entry:entry.casePlan.entry,reported:rows.length,
    passed:rows.length-failed.length,failed,remaining:summary?.remaining};
  if(summary?.capture){
    view.capture=summary.capture;
    view.unstarted=summary.unstarted;
  }
  const coverage=caseCoverage(entry.casePlan,rows);
  if(coverage)view.coverage=coverage;
  if(history&&failed.length){
    const details=caseResults(db,id,true);
    const listeners=details.filter(r=>r.listenerException).map(({key,listenerException})=>({key,...listenerException}));
    if(listeners.length)view.listenerExceptions=listeners;
    const traces=details.filter(r=>r.firstException)
      .map(({key,firstException})=>({key,...firstException}));
    if(traces.length)view.firstExceptions=traces;
  }
  if(history&&result&&!summary)view.partial=partialReport(db,row,entry,rows,result);
  if(entry.gpuDeviceLoss)view.gpuDeviceLoss=entry.gpuDeviceLoss;
  if(row.state==='stale')view.blocked='Inputs changed. Discard all measurements, including passed cases.';
  else if(entry.gpuDeviceLoss)view.blocked='GPU device lost. Discard measurements. Verify Editor recovery before a new run.';
  else if(row.state!=='failed')view.blocked='Requires a finished failed ticket.';
  else if(caseMismatch(coverage))view.blocked='Reported cases differ from the registered selection.';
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
  const waits=caseWaits(summary,rows,summary?undefined:result.errors);
  if(!waits.length)return view;
  view.forcedWaits=waits;
  view.waitEvidence=summary?'summary':'diagnostic-stderr';
  // Read only the original owner's bounded queue history on explicit request.
  // Correlation spans loads, while eligibility for a retry never does.
  const older=db.sql("SELECT id,seq,state,version FROM jobs WHERE owner=? AND kind='script' AND state='failed' "+
    "AND finished BETWEEN ? AND ? AND seq<>? AND (instr(output,'[ForcedWait]')>0 OR instr(errors,'[ForcedWait]')>0) "+
    "ORDER BY finished DESC,seq DESC LIMIT 64")
    .all(row.owner,row.started-86400000,row.started,row.seq);
  for(const prior of older){
    const other=db.testEntry(prior.id);
    if(!entry.binding||other?.casePlan?.entry!==view.entry||other.binding!==entry.binding)continue;
    const earlier=receipt(db,prior);
    const previous=caseWaits(earlier.summary,earlier.rows,earlier.result.errors);
    for(const current of waits)for(const w of previous){
      if(current.site!==w.site||current.operation!==w.operation||current.resource!==w.resource)continue;
      const bucket=current.detail===w.detail?'related':'otherDetails';
      if(current[bucket]?.length>=8)continue;
      const diagnostic=!summary||!earlier.summary;
      (current[bucket]??=[]).push({seq:prior.seq,key:w.key,elapsedMs:w.elapsedMs,request:w.request,
        ...(bucket==='otherDetails'?{detail:w.detail}:{}),...(!earlier.summary?{evidence:'diagnostic-stderr'}:{}),
        sameLoad:diagnostic?null:sameLoad(entry,row.version,other,prior.version)});
    }
  }
  return view;
}

// Compare retained reservations with the submission window. Two independent
// jobs can overlap. Do not add their wall times or infer why admission waited.
function ticketTiming(row,cases,retained,scopeName){
  const elapsed=(from,to)=>from!=null&&to!=null&&to>=from?to-from:null;
  const submittedToStartMs=elapsed(row.created,row.started);
  const priorReservations=[];
  let coveredMs=0,end=row.created;
  if(submittedToStartMs!=null)for(const job of retained){
    if(job.started==null)continue;
    const a=Math.max(row.created,job.started),b=Math.min(row.started,job.finished??row.started);
    if(b<=a)continue;
    coveredMs+=Math.max(0,b-Math.max(a,end));
    end=Math.max(end,b);
    priorReservations.push({seq:job.seq,kind:job.kind,editors:scopeName(job.mask),overlapMs:b-a});
  }
  const longestGaps=[];
  for(let i=1;i<cases.length;i++){
    const prior=cases[i-1],current=cases[i],ms=elapsed(prior.observed,current.observed);
    if(ms!=null)longestGaps.push({from:prior.name,to:current.name,ms});
  }
  return {submittedToStartMs,startToFinishMs:elapsed(row.started,row.finished),
    startToFirstReportMs:elapsed(row.started,cases[0]?.observed),
    lastReportToFinishMs:elapsed(cases.at(-1)?.observed,row.finished),
    beforeStart:submittedToStartMs==null?null:{priorReservations,coveredMs,uncoveredMs:submittedToStartMs-coveredMs},
    longestGaps:longestGaps.sort((a,b)=>b.ms-a.ms).slice(0,5)};
}

// Report actual sample points only. The next retained Editor grant can
// be an earlier waiter, and a released peer may already be doing other work.
const toMiB=bytes=>bytes==null?null:Math.floor(bytes/MiB);
const point=s=>s?{at:s.observed,availableMiB:toMiB(s.available)}:null;
function caseMemory(db,id,cases,scopeName,entry){
  const sampled=cases.filter(c=>c.available!=null),rss=cases.flatMap(c=>c.rss==null?[]:[c.rss]);
  const result={caseSamples:sampled.length,belowMiB:minimumFree/MiB,
    lowSamples:sampled.filter(c=>c.available<minimumFree).length,
    minimumCaseMiB:sampled.length?toMiB(Math.min(...sampled.map(c=>c.available))):null,
    peakRunnerRssMiB:rss.length?toMiB(Math.max(...rss)):null,lastCase:point(cases.at(-1))};
  return {...result,...testMemory(db,id,scopeName,entry)};
}

export function testMemory(db,id,scopeName,entry){
  if(!db.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='queue_memory'").get())return;
  const result={};
  const points=new Map(db.sql('SELECT rowid,* FROM queue_memory WHERE id=?').all(id).map(p=>[p.phase,p]));
  if(!points.size)return;
  for(const phase of ['admitted','armed','scriptExit','released'])result[phase]=point(points.get(phase));
  if(entry?.physicalMemory)result.physicalMemory=entry.physicalMemory;
  if(!scopeName)return result;
  const end=points.get('released');
  if(end){
    const next=db.sql(`SELECT j.seq,j.kind,j.created,m.mask,m.observed,m.available
      FROM queue_memory m JOIN jobs j USING(id)
      WHERE m.rowid>? AND m.phase='admitted' AND (m.mask&?)<>0 ORDER BY m.rowid LIMIT 1`).get(end.rowid,end.mask);
    if(next)result.nextAdmission={...point(next),seq:next.seq,kind:next.kind,editors:scopeName(next.mask),
      submittedBeforeRelease:next.created<end.observed,
      gapMs:next.observed>=end.observed?next.observed-end.observed:null};
  }
  return result;
}

// Only on an explicit owner read. The gap between two reports can include
// setup and cleanup. A ticket's reservation is not proof of CPU usage.
export function caseLoad(db,id,binding,keys,scopeName,verificationInfo,partial){
  const row=db.mine(id),entry=db.testEntry(id);
  if(!entry?.casePlan||entry.binding!==binding)throw Error('Expected this project and the original test binding.');
  const polls=casePollDetails(db,id,scopeName);
  const sampled=db.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='test_case_samples'").get();
  const cases=db.sql('SELECT c.name,c.passed,c.observed'+(sampled?',s.runner,s.at,s.cpu,s.rss,s.available,s.offline,s.peers':'')+
    ' FROM test_cases c '+(sampled?'LEFT JOIN test_case_samples s USING(id,name) ':'')+'WHERE c.id=? ORDER BY c.rowid').all(id);
  if(keys.length>128||new Set(keys).size!==keys.length||keys.some(k=>!cases.some(r=>r.name===k)))
    throw Error('Select distinct cases already reported by this ticket.');
  const finished=partial?row.finished:null;
  const retained=db.sql(`SELECT j.seq,j.kind,j.mask,j.started,j.finished,p.began,p.ended FROM jobs j
    LEFT JOIN test_preparations p USING(id)
    WHERE j.id<>? AND j.created<=? AND (j.finished IS NULL OR j.finished>=?) ORDER BY j.started,j.seq`)
    .all(id,finished??cases.at(-1)?.observed??row.started,row.created);
  const timing=ticketTiming(row,cases,retained,scopeName);
  retained.sort((a,b)=>a.seq-b.seq);
  const interval=(prior,to)=>{
    const from=prior?.observed??row.started;
    if(from==null||from>to)return null;
    const overlaps=(a,b)=>a!=null&&a<=to&&(b==null||b>from);
    return {from,previousKey:prior?.name,
      reservations:retained.filter(r=>overlaps(r.started,r.finished)).map(r=>r.seq),
      preparations:retained.filter(r=>overlaps(r.began,r.ended)).map(r=>r.seq)};
  };
  const mib=n=>n==null?null:Math.round(n/1048576);
  const failed=cases.some(c=>!c.passed);
  const observations=[];
  for(const [index,c] of cases.entries()){
    if(keys.length?!keys.includes(c.name):failed&&c.passed)continue;
    const prior=cases[index-1];
    const sameRunner=prior&&c.runner&&prior.runner===c.runner&&c.at>=prior.at;
    const active=c.peers&&JSON.parse(c.peers).map(([seq,kind,mask,state,preparing])=>
      ({seq,kind,editors:scopeName(mask),state,...(preparing?{preparing:true}:{})}));
    observations.push({key:c.name,passed:!!c.passed,reportedAt:c.observed,retainedInterval:interval(prior,c.observed),
      graphicsSignals:signalsDuring(entry.testEnvironment,prior?.observed??row.started,c.observed),
      memoryExtrema:memoryDuring(entry.testEnvironment,prior?.observed??row.started,c.observed),
      ...(polls.has(c.name)?{polling:polls.get(c.name)}:{}),
      sample:active?{availableMiB:mib(c.available),runnerRssMiB:mib(c.rss),recentOfflineGrantMiB:mib(c.offline),active,
        sincePrevious:sameRunner?{elapsedMs:Math.round(c.at-prior.at),
          runnerCpuMs:c.cpu!=null&&prior.cpu!=null&&c.cpu>=prior.cpu?(c.cpu-prior.cpu)/1000:null}:null}:null});
  }
  return {after:verificationInfo(db.verification(id)),timing,observations,memory:caseMemory(db,id,cases,scopeName,entry),
    afterLastReport:finished!=null?{ticketFinished:finished,retainedInterval:interval(cases.at(-1),finished)}:undefined,
    note:'Available memory is sampled at case reports and queue transitions. Physical samples cover script and restoration when available. Neither identifies a process or proves a stall. '+
      'memoryExtrema only marks overlap with the script minimum or system page-in peak. '+
      'Retained intervals use local ticket history. '+
      'Other reservations can be independent. Gaps include setup or teardown. Neither measures CPU or proves blocking.'};
}

export function retryScope(db,spec,binding,current){
  const id=spec.retryCases,view=caseReview(db,id,binding),prior=db.mine(id);
  if(!view.retryKeys)throw Error(view.blocked);
  if(spec.casePlan?.entry!==view.entry||spec.mask!==prior.mask||spec.release)
    throw Error('Retry the same registered script and Editor scope without early release.');
  const args=spec.args,keys=view.retryKeys,known=new Set(caseResults(db,id).map(c=>c.key));
  if(caseMismatch(caseCoverage(spec.casePlan,keys.map(key=>({key}))))||
     args.length<keys.length||keys.some((key,i)=>args[args.length-keys.length+i]!==key)||
     args.slice(0,-keys.length).some(a=>known.has(a)))
    throw Error('Supply fresh setup arguments followed by exactly the retryKeys from cases <ticket>.');
  if(current&&!sameLoad(current.entry,current.version,db.testEntry(id),prior.version))
    throw Error('Editor load or script inputs differ from #'+prior.seq+'.');
  return {seq:prior.seq,keys};
}
