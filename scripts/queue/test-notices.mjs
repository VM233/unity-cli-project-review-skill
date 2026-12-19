// Registered case rules and explicit local runner reviews identify
// contact points, never causality, ownership or permission to edit.
import {createHash} from 'node:crypto';
import path from 'node:path';
import {availableBytes,physicalSamples} from './compile-budget.mjs';
import {saveCasePolls} from './case-polls.mjs';
import {requestWaits} from './test-evidence.mjs';
import {validSource,exceptionReader,sourceHint} from './repeated-exceptions.mjs';
import {recordDeviceLoss} from './device-loss.mjs';
import {advanceAdmissions} from './hold-progress.mjs';

const label=name=>typeof name==='string'&&/^[A-Za-z0-9_][\w.-]{0,79}$/.test(name);
const has=(db,name)=>db.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
export function casePlan(entry,sources,roots,masks,mask,keys){
  if(!sources&&keys===undefined)return;
  if(keys!==undefined&&(!Array.isArray(keys)||!keys.length||keys.length>128||
     new Set(keys).size!==keys.length||![...keys].every(label)))
    throw Error('Declare 1 to 128 distinct case keys for this invocation.');
  const items=Object.entries(sources??{});
  if(items.length>128||entry.length>320)throw Error('Too many registered cases or invalid test path.');
  const cases=Object.create(null);
  let total=0;
  for(const [key,rule] of items){
    const {stage,sources:byRole}=rule;
    if(!label(key)||stage!==undefined&&!label(stage))throw Error('Expected a registered case and optional stage.');
    const files=[];
    for(const [side,paths] of Object.entries(byRole)){
      if(!Object.hasOwn(roots,side)||!(masks[side]&mask)||!Array.isArray(paths)||paths.length>8)
        throw Error('Invalid test contact scope.');
      for(const path of paths){
        if(++total>64)throw Error('At most 64 source contacts per test suite.');
        if(!validSource(path))throw Error('Expected an Assets-relative C# test contact.');
        files.push({side,path,stage});
      }
    }
    cases[key]=files;
  }
  return {entry:'Tools/'+entry,cases,...(keys?{keys:[...keys]}:{})};
}

// The runner is already reporting this verdict. No extra polling or
// Editor calls. Metrics are optional and are not an input to scheduling.
function reportSample(){
  let cpu=null,rss=null,available=null;
  try{
    const used=process.cpuUsage();
    cpu=used.user+used.system;
    rss=process.memoryUsage.rss();
    available=availableBytes();
  }catch{/* Missing resource counters cannot change a verdict. */}
  const metric=n=>Number.isSafeInteger(n)&&n>=0?n:null;
  return [process.pid+'/'+performance.timeOrigin,performance.now(),metric(cpu),metric(rss),metric(available)];
}

// A script can know its selection only after resolving prerequisites.
// Counts are optional display hints, never an alternative case manifest.
// Runners with case reports can declare the total, but only recordCase
// advances their numerator. A bare boundary never produces a heartbeat.
function saveProgress(db,id,value){
  db.sql("UPDATE test_entries SET context=json_set(context,'$.caseProgress',json(?)) WHERE id=?")
    .run(JSON.stringify(value),id);
}
function declareProgress(db,id,entry,total,completed){
  const prior=entry.caseProgress,plan=entry.casePlan;
  if(!Number.isSafeInteger(total)||total<1||plan&&total>128||
     prior&&prior.total!==total||plan?.keys&&plan.keys.length!==total)
    throw Error('Expected a fixed positive total for this test selection.');
  if(plan){
    if(completed!==undefined)throw Error('Only reportCase advances a registered case suite.');
    if(plan.keys||prior)return;
    if(db.sql('SELECT count(*) AS n FROM test_cases WHERE id=?').get(id).n>total)
      throw Error('Fewer selected cases than existing reports.');
  }else{
    completed??=prior?.completed??0;
    if(!Number.isSafeInteger(completed)||completed<(prior?.completed??0)||completed>total)
      throw Error('Expected a nondecreasing completed count within the test total.');
    if(prior?.completed===completed)return;
  }
  saveProgress(db,id,plan?{total}:{total,completed,at:completed?Date.now():null});
}

export function recordBoundary(db,id,token,{total,completed}){
  db.transaction(()=>{
    const row=db.read(id),entry=db.testEntry(id);
    if(!entry||!token||!db.owns(id,token,row.mask)||row.requested!=null||db.testReport(id).scriptExitCode!==null)
      throw Error('Only the running test can report a settled boundary.');
    declareProgress(db,id,entry,total,completed);
  });
}

export function recordCase(db,id,token,key,passed,stage,total,evidence,polls,listener){
  if(!label(key)||typeof passed!=='boolean'||!id||!token)throw Error('Expected an owned case name and boolean verdict.');
  const sample=reportSample();
  return db.transaction(()=>{
    const row=db.read(id);
    const entry=db.testEntry(id),plan=entry?.casePlan;
    if(!plan||!db.owns(id,token,row.mask)||row.requested!=null||db.testReport(id).scriptExitCode!==null)
      throw Error('Only the running test can report a settled case.');
    const rule=Object.hasOwn(plan.cases,key)?plan.cases[key]:[];
    // A failure elsewhere in a mixed case neither assigns this contact nor
    // clears its last finding. Never store an unregistered stage string.
    const files=passed||rule[0]?.stage===undefined||rule[0].stage===stage?rule:[];
    const observed=Date.now();
    const added=db.sql('INSERT OR IGNORE INTO test_cases(id,entry,name,passed,files,observed) '+
      'SELECT ?,?,?,?,?,? WHERE (SELECT count(*) FROM test_cases WHERE id=?)<128')
      .run(id,plan.entry,key,+passed,JSON.stringify(files),observed,id);
    if(!added.changes)throw Error('Duplicate case or case limit exceeded.');
    // A dynamic suite can declare its size without publishing a fixed
    // list of names. Only actual, distinct verdicts inside that bound count.
    const size=entry.caseProgress?.total??total;
    const declared=Number.isSafeInteger(size)&&size>0&&size<=128;
    const counted=plan.keys?plan.keys.includes(key):declared?
      db.sql('SELECT count(*) AS n FROM test_cases WHERE id=?').get(id).n<=size:Object.hasOwn(plan.cases,key);
    if(counted)advanceAdmissions(db,row,'settled-case',observed);
    // The case is authoritative. Recheck the active role after reading
    // the optional report, including any handoff of a paired Editor.
    if(!passed&&evidence&&(row.mask&evidence.mask))
      db.sql('INSERT INTO test_case_stacks VALUES(?,?,?)').run(id,key,JSON.stringify(evidence.stack));
    if(!passed)saveCasePolls(db,id,key,polls);
    // Invalid or conflicting optional hints never discard a real verdict.
    if(!plan.keys&&!entry.caseProgress&&Number.isSafeInteger(total)&&total>0&&total<=128)
      saveProgress(db,id,{total});
    db.sql(`INSERT INTO test_case_samples SELECT ?,?,?,?,?,?,?,?,
      json_group_array(json_array(seq,kind,mask,state,requested='preparing'))
      FROM jobs WHERE finished IS NULL AND id<>?`)
      .run(id,key,...sample,db.pendingBytes(observed),id);
    if(!passed&&listener&&(row.mask&listener.mask)&&requestedListener(db,id)===listener.mask&&
       idleHost(entry.initialEditors,listener.summary.side)){
      db.sql('INSERT INTO test_case_listeners VALUES(?,?,?)').run(id,key,JSON.stringify(listener.summary));
      return listener.summary;
    }
  });
}

export function caseResults(db,id,details=false){
  const include=details&&has(db,'test_case_stacks');
  const listener=details&&has(db,'test_case_listeners');
  const rows=db.sql('SELECT c.name,c.passed'+(include?',s.evidence':'')+(listener?',l.summary':'')+' FROM test_cases c '+
    (include?'LEFT JOIN test_case_stacks s USING(id,name) ':'')+
    (listener?'LEFT JOIN test_case_listeners l USING(id,name) ':'')+'WHERE c.id=? ORDER BY c.rowid').all(id);
  return rows.length?rows.map(r=>({key:r.name,passed:!!r.passed,
    ...(r.evidence?{firstException:JSON.parse(r.evidence)}:{}),
    ...(r.summary?{listenerException:JSON.parse(r.summary)}:{})})):undefined;
}

export function recordException(db,id,report,mask){
  // Recheck scope after I/O. Early release can complete in another process.
  db.sql("INSERT INTO test_exceptions(id,side,summary) SELECT id,?,? FROM jobs WHERE id=? AND state='running' AND (mask&?)<>0 "+
    "ON CONFLICT(id,side) DO UPDATE SET summary=excluded.summary "+
    "WHERE json_extract(summary,'$.sha256')=json_extract(excluded.summary,'$.sha256') "+
    "AND (json_extract(summary,'$.count')<json_extract(excluded.summary,'$.count') OR "+
    "(json_extract(summary,'$.count')=json_extract(excluded.summary,'$.count') AND json_extract(excluded.summary,'$.timing.finalCountAt') IS NOT NULL))").run(report.side,JSON.stringify(report),id,mask);
}
export function exceptions(db,id){
  if(!has(db,'test_exceptions'))return;
  const rows=db.sql('SELECT summary FROM test_exceptions WHERE id=? ORDER BY side').all(id);
  return rows.length?rows.map(r=>JSON.parse(r.summary)):undefined;
}

// This boundary belongs only in an owned Play's read-only startup wait.
export function startupIncident(db,id,token,side,mask){
  if(!mask||!db.owns(id,token,mask)||db.read(id).requested!=null||db.testReport(id).scriptExitCode!==null)return;
  const loss=db.testEntry(id)?.gpuDeviceLoss;
  if(loss?.side===side)return {gpuDeviceLoss:loss};
  return exceptions(db,id)?.find(e=>e.side===side&&(e.count>=3||e.fatal==='invalid-il'));
}

// Only an explicit startup observation can affect tickets already waiting.
// A gameplay failure, old unlabelled receipt, changed entry or deliberate
// retry after that failure must never suppress a new run.
export function previousStartup(db,id,signature,entry,playMask){
  if(!signature||!entry||!playMask)return;
  const prior=db.sql(`SELECT j.seq,j.state,r.script_code,json_extract(e.context,'$.startupFailure') AS failure
    FROM jobs t JOIN job_tools a ON a.id=t.id JOIN job_tools b ON a.tool=b.tool
    JOIN jobs j ON j.id=b.id JOIN test_entries e ON e.id=j.id
    JOIN test_reports r ON r.id=j.id JOIN test_play_requests p ON p.id=j.id
    WHERE t.id=? AND j.id<>t.id AND j.state IN ('failed','succeeded')
      AND j.finished>t.created AND j.finished>? AND p.mask=?
      AND json_extract(e.context,'$.entrySha256')=? AND json_extract(e.context,'$.signature')=?
    ORDER BY j.finished DESC,j.seq DESC LIMIT 1`).get(id,Date.now()-86400000,playMask,entry,signature);
  if(prior?.state==='failed'&&prior.script_code&&prior.failure)
    return {seq:prior.seq,...JSON.parse(prior.failure),loadId:loadId(signature)};
}

// Tests with an exception reader already need a one-second heartbeat.
// Keep reading the same bound interval through restoration, even if the CLI hangs.
// No per-tick persistence, no CLI calls and no extra timer for case suites.
export function watchTest(db,id,logs,masks,sourceNames,trace,observe){
  const errors=watchExceptions(db,id,logs,masks,sourceNames,trace);
  const timing={},physical=physicalSamples(timing,Date.now,step=>step);
  const data=timing.physicalMemory;
  let step='script',ticks=0;
  physical.sample(step,Date.now());
  if(data.samples)data.startMiB=data.latestMiB;
  const graphics=observe?.();
  let environment;
  function endScript(){
    environment??=graphics?.finish();
  }
  const timer=setInterval(()=>{
    if(!errors||++ticks%2===0){
      physical.sample(step,Date.now());
      if(step==='script')graphics?.sample();
    }
    if(step==='script'||ticks%2===0)errors?.observe();
  },errors?data.intervalMs/2:data.intervalMs);
  timer.unref?.();
  function stop(){
    if(!step)return;
    clearInterval(timer);
    endScript();
    physical.sample(step,Date.now());
    step=undefined;
  }
  return {
    environment:()=>environment,
    returned(result){
      endScript();
      if(result?.code==null||result.interrupted)stop();
      else{
        const at=Date.now();
        physical.sample(step,at);
        step='restoring';
        physical.sample(step,at);
      }
      errors?.returned();
    },
    memory(){stop();return data;},
    finish:()=>errors?.finish(),
    stop
  };
}

// The worker remains the owner of the complete scan, including cases whose
// child exits zero or misses the next safe boundary. Timers never dispatch CLI.
function watchExceptions(db,id,logs,masks,sourceNames,trace){
  if(!logs.length)return;
  let returnedAt;
  const readers=logs.map(({root,cursor})=>{
    const entry={side:cursor.side},receipts=new Map();
    entry.describe=report=>{
      const site=sourceHint(report,sourceNames?.get(root));
      if(!validSource(site.path))return site;
      // Reuse the bytes hashed at admission. A receipt is a contact,
      // never a claim or proof that its writer caused the failure.
      if(!receipts.has(site.path)){
        const file=trace?.files?.get(path.join(root,site.path));
        const write=file?.root===root&&file.digest&&db.sql(`SELECT j.seq FROM source_receipts s
          JOIN jobs j ON j.id=s.id JOIN jobs t ON t.id=?
          WHERE s.side=? AND s.path=? AND s.hash=? AND j.finished<=t.started
          AND j.finished>t.started-86400000`).get(id,site.side,site.path,file.digest);
        receipts.set(site.path,write?.seq);
      }
      const receipt=receipts.get(site.path);
      return receipt?{...site,receipt}:site;
    };
    const waits=requestWaits(),groups=[];
    let saved=0;
    entry.poll=exceptionReader(root,cursor,first=>{entry.first=entry.describe(first);},false,waits.observe,
      fault=>{entry.device=fault;});
    entry.saveWaits=(mask,now)=>{
      if(!waits.pairs.size)return;
      // Write once per new pair and once if the first stack arrives later.
      // It belongs to this side and ticket, not necessarily to this request.
      const version=2*waits.pairs.size+Number(!!entry.first);
      if(saved===version)return;
      for(const pair of [...waits.pairs.values()].slice(groups.length)){
        const {sourceFile,...fields}=pair;
        const type=/(?:^|\.)([A-Za-z_]\w*)\.[A-Za-z_]\w*$/.exec(pair.site)?.[1];
        const name=sourceFile??(type&&type+'.cs');
        const file=name&&sourceNames?.get(root)?.get(name.toLowerCase());
        const hint=validSource(file)?entry.describe({side:entry.side,path:file}):{};
        groups.push({...fields,at:now,path:hint.path,receipt:hint.receipt,
          via:hint.path?(sourceFile?'source-location':'type-name'):undefined});
      }
      const first=entry.first&&{...entry.first,observed:entry.observed};
      db.sql("INSERT INTO test_request_waits SELECT id,?,? FROM jobs WHERE id=? AND state='running' AND (mask&?)<>0 "+
        "ON CONFLICT(id,side) DO UPDATE SET summary=excluded.summary")
        .run(entry.side,JSON.stringify({groups,first}),id,mask);
      saved=version;
    };
    return entry;
  });
  function sample(final){
    const row=db.read(id);
    if(row.state!=='running')return;
    for(const entry of readers){
      const mask=masks[entry.side];
      if(!(mask&row.mask))continue;
      const report=entry.poll(final?undefined:512*1024);
      if(entry.device){
        recordDeviceLoss(db,id,mask,entry.device);
        entry.device=undefined;
      }
      const now=Date.now();
      // Read the receipt state after scanning. This is an observation, not
      // the time of the exception or proof that a native job caused it.
      const observed=()=>({at:now,nativePending:db.read(id).requested==='native'});
      if(entry.first&&!entry.observed){
        entry.observed=observed();
        if(!report&&!final){
          const first={...entry.first,observed:entry.observed};
          db.sql("INSERT OR IGNORE INTO test_first_exceptions SELECT id,?,? FROM jobs WHERE id=? AND state='running' AND (mask&?)<>0")
            .run(entry.side,JSON.stringify(first),id,mask);
        }
      }
      try{entry.saveWaits(mask,now);}catch{/* Optional contacts never gate the exception check. */}
      if(!report||!final&&(report.count===entry.count||now<entry.next))continue;
      entry.confirmed??={...observed(),count:report.count};
      report.timing={firstProjectStack:entry.observed,confirmed:entry.confirmed,
        ...(returnedAt?{scriptReturnedAt:returnedAt,finalCountAt:now}:{})};
      recordException(db,id,entry.describe(report),mask);
      entry.count=report.count;
      entry.next=now+5000;
    }
  }
  function observe(){try{sample(false);}catch{/* Final read remains authoritative. */}}
  // Expose failures on short runs even if restoration later needs review.
  return {observe,returned:()=>{returnedAt=Date.now();observe();},finish:()=>sample(true)};
}

// A digest identifies an exact stack, including older receipts. Expose
// fixed identifiers only. Never reread another owner's log for a warning.
function exceptionDetail(report){
  const {exception,line,count,method,jobField,sha256,burst,generatedPath,generatedLine,fatal,ilOffset}=report;
  const fingerprint=sha256?createHash('sha256').update(sha256).digest('hex').slice(0,20):undefined;
  return {exception,line,count,method,jobField,fingerprint,burst,generatedPath,generatedLine,
    ...(fatal==='invalid-il'?{fatal,ilOffset}:{})};
}

function contacts(db,side,path,now){
  if(!validSource(path))return [];
  return db.sql('SELECT owner,tag FROM file_claims WHERE side=? AND name=? AND expires>? ORDER BY owner')
    .all(side,path.toLowerCase(),now);
}

export function requestedPlay(db,id){
  return has(db,'test_play_requests')?db.sql('SELECT mask FROM test_play_requests WHERE id=?').get(id)?.mask:undefined;
}

export function requestedListener(db,id){
  return has(db,'test_listener_requests')?db.sql('SELECT mask FROM test_listener_requests WHERE id=?').get(id)?.mask:undefined;
}

function idleHost(editors,side){
  const s=editors?.[side];
  return s?.playing===true&&s.idleHost===true&&s.stable===true&&s.dirty===false&&s.paused===false&&
    Number.isSafeInteger(s.pid)&&s.pid>0&&!!s.scene;
}

// Only an explicit case boundary can start an interval. Consume it once,
// even on success or a missing receipt. Never infer an interval from the
// background monitor's polling time, or read logs during a DB transaction.
export function caseListener(roots,masks){
  let cursors=[];
  function begin(id){
    const pending=[];
    cursors=pending;
    return (ticket,root,cursor)=>{
      if(id&&ticket===id&&pending.length<2&&Object.hasOwn(roots,cursor.side)&&roots[cursor.side]===root)
        pending.push({id,root,cursor});
    };
  }
  function take(db,id,token,passed){
    const pending=cursors;
    cursors=[];
    if(passed||!pending.length)return;
    try{
      const mask=requestedListener(db,id);
      if(!mask||!db.owns(id,token,mask))return;
      const editor=db.testEntry(id)?.initialEditors;
      const selected=pending.filter(p=>p.id===id&&masks[p.cursor.side]===mask&&idleHost(editor,p.cursor.side));
      if(selected.length!==1)return;
      const [{root,cursor}]=selected;
      let first;
      exceptionReader(root,cursor,found=>{first=found;},true)(512*1024);
      if(!first||!validSource(first.path)&&first.fatal!=='invalid-il')return;
      const seenIn=db.sql(`SELECT j.seq FROM test_exceptions e JOIN jobs j USING(id)
        WHERE e.side=? AND j.state='failed' AND j.finished>? AND j.finished<=(SELECT started FROM jobs WHERE id=?)
          AND json_extract(e.summary,'$.sha256')=? ORDER BY j.seq DESC LIMIT 10`)
        .all(first.side,Date.now()-86400000,id,first.sha256).map(r=>r.seq);
      const summary={side:first.side,path:first.path,...exceptionDetail(first),seenIn};
      return {mask,summary};
    }catch{/* Optional corroboration can never suppress a case verdict. */}
  }
  return {begin,take};
}

// The short label is for comparison by people. Only full entry signatures
// participate in matching, never a prefix, a case name or the Git revision.
export function loadId(signature){
  if(typeof signature==='string'&&/^[a-f0-9]{64}$/.test(signature))return signature.slice(0,16);
}

// A lost connection is insufficient. Require a failed, bounded case on
// the listener plus independent, matching Unity Jobs rejections at both
// project frames. Uncorroborated first stacks remain private to the run.
function pairedJobFailures(db,now){
  if(!db.constructor.projectBinding||!['test_case_listeners','test_cases','test_first_exceptions',
      'test_entries','test_play_requests','test_listener_requests'].every(name=>has(db,name)))return [];
  const since=now-86400000,items=[],seen=new Set();
  const fields=['exception','method','jobField','path','line'];
  const same=(a,b)=>fields.every(k=>a[k]===b[k]);
  const observations=new Map();
  const key=(row,site)=>JSON.stringify([row.signature,row.listener,row.play,site.side,...fields.map(k=>site[k])]);
  const rows=db.sql(`SELECT j.seq,j.id,j.owner,j.state,j.finished,l.summary,a.summary AS host,b.summary AS peer,
    p.mask AS play,r.mask AS listener,json_extract(t.context,'$.signature') AS signature,
    json_extract(t.context,'$.initialEditors') AS editors
    FROM test_case_listeners l JOIN test_cases c USING(id,name) JOIN jobs j USING(id)
    JOIN test_entries t USING(id) JOIN test_play_requests p USING(id) JOIN test_listener_requests r USING(id)
    JOIN test_first_exceptions a ON a.id=j.id AND a.side=json_extract(l.summary,'$.side')
    JOIN test_first_exceptions b ON b.id=j.id AND b.side<>a.side
    WHERE j.mask=3 AND j.state IN ('running','failed') AND (j.finished IS NULL OR j.finished>?)
      AND c.passed=0 AND c.observed>? AND json_extract(l.summary,'$.jobField') IS NOT NULL
      AND json_extract(t.context,'$.binding')=? AND p.mask IN (1,2) AND r.mask=3-p.mask
    ORDER BY j.seq DESC,c.observed`).all(since,since,db.constructor.projectBinding);
  if(!rows.length)return items;
  // One pass over recent receipts, independent of how many cases failed.
  for(const row of db.sql(`SELECT j.seq,a.summary,p.mask AS play,r.mask AS listener,
      json_extract(t.context,'$.signature') AS signature
    FROM test_first_exceptions a JOIN jobs j USING(id) JOIN test_entries t USING(id)
    JOIN test_listener_requests r USING(id) JOIN test_play_requests p USING(id)
    WHERE j.state='failed' AND j.mask=3 AND j.finished>? AND json_extract(a.summary,'$.jobField') IS NOT NULL
      AND json_extract(t.context,'$.binding')=? ORDER BY j.seq DESC`).all(since,db.constructor.projectBinding)){
    const name=key(row,JSON.parse(row.summary));
    if(!observations.has(name))observations.set(name,[]);
    const matches=observations.get(name);
    if(matches.length<11)matches.push(row.seq);
  }
  for(const row of rows){
    const site=JSON.parse(row.summary),peer=JSON.parse(row.peer),host=JSON.parse(row.host);
    const editors=JSON.parse(row.editors),short=loadId(row.signature);
    if(!short||!idleHost(editors,site.side)||editors?.[peer.side]?.playing!==false||
       peer.side===site.side||site.side!==host.side||!same(site,host)||!same(site,peer)||
       !/^(?:System\.)?InvalidOperationException$/.test(site.exception)||!validSource(site.path)||
       !/^[A-Za-z_]\w{0,63}(?:\.[A-Za-z_]\w{0,63}){1,3}$/.test(site.jobField)||
       !/^[A-Za-z_][\w.+$]{0,180}(?::[\w.$+]{1,64})?$/.test(site.method??'')||
       !Number.isSafeInteger(site.line)||site.line<=0||!/^[a-f0-9]{20}$/.test(site.fingerprint)||
       seen.has(row.id))continue;
    seen.add(row.id);
    // Other runners may have only a listener-side first frame. Report
    // such tickets as supporting observations, never as skip targets.
    const related=(observations.get(key(row,site))??[]).filter(seq=>seq!==row.seq).slice(0,10);
    const detail={loadId:short,exception:site.exception,jobField:site.jobField,method:site.method,line:site.line,
      fingerprint:site.fingerprint,...(related.length?{alsoObservedIn:related}:{})};
    items.push({row,detail,side:site.side,other:peer.side,path:site.path});
  }
  return items;
}

// A request's registered Play roles can be narrower than its Editor or
// compile scope. A recent stack in this role is a warning only. Only the
// full entry signature can establish a match after compilation.
export function playRisks(db,roles,masks,mask,id,context,now=Date.now(),listeners=0){
  if(!mask||!has(db,'test_exceptions')||!has(db,'test_entries'))return;
  if(context&&!context.signature)return;
  const risks=new Map();
  if(listeners&&roles.length===2){
    for(const {row,detail,side,other,path} of pairedJobFailures(db,now)){
      if(row.id===id||mask!==row.play||masks[other]!==mask||masks[side]!==row.listener||!(listeners&row.listener))continue;
      if(context){
        if(row.state!=='failed'||context.signature!==row.signature||!idleHost(context.initialEditors,side))continue;
      }else if(row.finished&&db.sql("SELECT 1 FROM jobs WHERE (mask&3)<>0 AND started IS NOT NULL AND finished>? "+
          "AND kind IN ('write','edit','patch','migration','open') LIMIT 1").get(row.finished))continue;
      risks.set('paired/'+row.seq,{side,seq:row.seq,seenIn:[row.seq],state:row.state,match:context?'same-load':'recent',
        signal:'paired-job-rejection',role:'listener',...detail,path,claims:contacts(db,side,path,now)});
    }
  }
  for(const side of roles){
    const listener=!(mask&masks[side]);
    if(listener&&(!(listeners&masks[side])||context&&!idleHost(context.initialEditors,side)))continue;
    const rows=db.sql("SELECT j.id,j.seq,j.state,e.summary,json_extract(t.context,'$.signature') AS signature,"+
      "json_extract(t.context,'$.initialEditors') AS initialEditors,json_extract(t.context,'$.startupFailure.side') AS startup "+
      "FROM test_exceptions e JOIN jobs j USING(id) JOIN test_entries t USING(id) "+
      "WHERE e.side=? AND e.id<>? AND j.state IN ('running','failed') AND (j.finished IS NULL OR j.finished>?) "+
      "AND (? IS NOT NULL OR NOT EXISTS (SELECT 1 FROM jobs w WHERE (w.mask&?)<>0 AND w.started IS NOT NULL "+
      "AND w.finished>j.finished AND w.kind IN ('write','edit','patch','migration','open'))) "+
      "ORDER BY j.seq DESC").all(side,id??'',now-86400000,context?.signature??null,masks[side]);
    for(const row of rows){
      if(context&&(row.state!=='failed'||context.signature!==row.signature))continue;
      const source=requestedPlay(db,row.id);
      if(listener){
        if(!source||source&masks[side]||!(source&mask)||!idleHost(JSON.parse(row.initialEditors),side))continue;
      }else if(source!==undefined&&!(source&masks[side]))continue;
      const report=JSON.parse(row.summary);
      const key=side+'/'+report.sha256+'/'+(row.signature??'');
      const previous=risks.get(key);
      if(previous){previous.seenIn.push(row.seq);continue;}
      const claims=contacts(db,side,report.path,now);
      risks.set(key,{side,seq:row.seq,seenIn:[row.seq],state:row.state,match:context?'same-load':'recent',
        loadId:loadId(row.signature),...exceptionDetail(report),path:report.path,claims,
        ...(row.startup===side?{stage:'startup'}:{}),
        ...(report.fatal==='invalid-il'?{signal:'unhandled-il'}:{}),...(listener?{role:'listener'}:{})});
    }
  }
  if(risks.size)return [...risks.values()];
}

export function warnRisks(risks,reported=new Set()){
  for(const r of risks??[]){
    const key=JSON.stringify(['play',r.match,r.seq,r.side,r.stage,r.signal,r.claims,r.alsoObservedIn]);
    if(reported.has(key))continue;
    reported.add(key);
    console.error('Editor queue Play risk. Check the source and its current contacts. '+
      (r.match==='same-load'?'Same recorded load.':'Inputs not yet compared.'),JSON.stringify(r));
  }
}

// No inference across tickets or Editors. A contact sees only its own
// source locations. Same-side observations do not establish causality.
function requestWaitNotices(db,sides,who,since,owners,output){
  if(!has(db,'test_request_waits'))return;
  const rows=db.sql(`SELECT j.seq,j.owner,j.state,w.side,w.summary FROM test_request_waits w
    JOIN jobs j USING(id) JOIN test_reports r USING(id)
    WHERE j.state IN ('running','review','failed') AND (j.finished IS NULL OR j.finished>?)
      AND (r.released IS NULL OR json_extract(r.plan,'$.side')<>w.side)
    ORDER BY j.seq DESC`).all(since);
  for(const {seq,owner,state,side,summary} of rows){
    if(!sides.includes(side))continue;
    const {groups,first}=JSON.parse(summary),ranByMe=owner===who;
    for(const [index,group] of groups.entries()){
      const files=[];
      let writeReceipt;
      function visible(site){
        if(!validSource(site?.path))return ranByMe;
        const path=site.path,contacts=owners(side,path);
        const recordedByMe=!!site.receipt&&!!db.sql('SELECT 1 FROM jobs WHERE seq=? AND owner=?').get(site.receipt,who);
        if(!ranByMe&&!contacts.includes(who)&&!recordedByMe)return false;
        if(site.receipt&&(!writeReceipt||recordedByMe))writeReceipt={seq:site.receipt,recordedByMe};
        if(!files.some(f=>f.path===path))files.push({side,path,contacts});
        return true;
      }
      const showWait=visible(group),showStack=visible(first);
      if(!showWait&&!showStack)continue;
      const {path,receipt,via,line,...wait}=group;
      const firstException=first&&{exception:first.exception,observed:first.observed,
        ...(showStack?{path:first.path,line:first.line,method:first.method}:{})};
      output.push({seq,state,side,kind:'request-wait',key:'pair-'+index,ranByMe,
        mine:files.some(f=>f.contacts.includes(who)),writeReceipt,files,...wait,
        source:showWait&&path?{path,line,via}:undefined,firstException});
    }
  }
}

// The original run and the live file registration remain separate facts.
// A later completed verdict clears only that suite's corresponding case.
export function testNotices(db,sides,who,now=Date.now()){
  if(!has(db,'test_cases')||!has(db,'test_exceptions'))return [];
  const since=now-86400000,seen=new Set(),output=[],cache=new Map();
  function owners(side,path){
    const key=side+'/'+path.toLowerCase();
    if(!cache.has(key))cache.set(key,contacts(db,side,path,now).map(c=>c.owner));
    return cache.get(key);
  }
  function publish(row,files,detail,receipt){
    const affected=[],ranByMe=row.owner===who;
    for(const {side,path} of files){
      if(sides.includes(side))affected.push({side,path,contacts:owners(side,path)});
    }
    if(!affected.length)return;
    // Only a public, stage-matched case can route a location. An actual
    // frame may point beyond the fixture to a claimed dependency. Never
    // disclose its path to unrelated observers or publish the full stack.
    if(detail.kind==='case'&&affected.some(f=>f.side===row.frameSide)){
      if(row.framePath){
        const claims=owners(row.frameSide,row.framePath);
        if(ranByMe||claims.includes(who)){
          const {frameSide:side,framePath:path,frameLine:line}=row;
          detail.firstFrame={side,path,line};
          if(row.callerPath===path&&row.callerLine&&row.callerLine!==line)
            detail.firstFrame.callerLine=row.callerLine;
          if(claims.length&&!affected.some(f=>f.side===side&&f.path.toLowerCase()===path.toLowerCase()))
            affected.push({side,path,contacts:claims});
        }
      }else if(ranByMe||affected.some(f=>f.contacts.includes(who)))detail.stackMissing='no-project-frames';
    }
    const mine=affected.some(f=>f.contacts.includes(who));
    const recordedByMe=!!receipt&&!!db.sql('SELECT 1 FROM jobs WHERE seq=? AND owner=?').get(receipt,who);
    if(receipt&&(ranByMe||mine||recordedByMe))detail.writeReceipt={seq:receipt,recordedByMe};
    if(detail.kind==='case'&&!row.frameSide&&(ranByMe||mine))detail.stackMissing='not-captured';
    if((detail.kind==='first-exception'||detail.kind==='paired-job-rejection')&&!mine&&!ranByMe&&!recordedByMe)return;
    output.push({seq:row.seq,state:row.state,ranByMe,mine,...detail,files:affected});
  }
  const stacks=has(db,'test_case_stacks');
  for(const row of db.sql(`SELECT j.seq,j.owner,j.state,c.*${stacks?`,
    json_extract(s.evidence,'$.side') AS frameSide,json_extract(s.evidence,'$.frames[0].path') AS framePath,
    json_extract(s.evidence,'$.frames[0].line') AS frameLine,
    json_extract(s.evidence,'$.frames[1].path') AS callerPath,json_extract(s.evidence,'$.frames[1].line') AS callerLine`:''}
    FROM test_cases c JOIN jobs j USING(id) ${stacks?'LEFT JOIN test_case_stacks s USING(id,name)':''}
    WHERE c.observed>? AND c.files<>'[]' AND j.state IN ('running','failed','succeeded','review')
    ORDER BY c.observed DESC,j.seq DESC`).all(since)){
    const key=JSON.stringify([row.entry,row.name]);
    if(seen.has(key))continue;
    if(row.passed&&row.state!=='succeeded'&&row.state!=='failed')continue;
    seen.add(key);
    if(!row.passed){
      const files=JSON.parse(row.files);
      publish(row,files,{kind:'case',entry:row.entry,key:row.name,stage:files[0]?.stage});
    }
  }
  // A reviewed association is visible only to its runner and the named
  // active registration. A later settled pass clears just that suite/key.
  if(has(db,'test_case_contacts')){
    const links=db.sql(`SELECT j.seq,j.owner,j.state,c.entry,c.name,l.side,l.path,l.contact,l.linked
      FROM test_case_contacts l JOIN test_cases c USING(id,name) JOIN jobs j USING(id)
      JOIN file_claims f ON f.side=l.side AND f.name=l.source AND f.owner=l.contact
      WHERE (l.contact=? OR j.owner=?) AND f.path=l.path AND f.tag IS l.tag AND f.expires>?
        AND j.state='failed' AND c.passed=0 AND c.observed>?
        AND NOT EXISTS(SELECT 1 FROM test_cases n JOIN jobs next ON n.id=next.id
          WHERE n.entry=c.entry AND n.name=c.name AND next.state IN ('succeeded','failed')
          AND (n.observed>c.observed OR n.observed=c.observed AND next.seq>j.seq)
          AND (n.passed=1 OR n.files<>'[]'))
      ORDER BY c.observed DESC,j.seq DESC`).all(who,who,now,since);
    for(const row of links){
      if(!sides.includes(row.side))continue;
      const key=JSON.stringify([row.entry,row.name,row.side,row.path,row.contact]);
      if(seen.has(key))continue;
      seen.add(key);
      output.push({seq:row.seq,state:row.state,ranByMe:row.owner===who,mine:row.contact===who,kind:'case',
        association:'runner-reviewed',linkedAt:row.linked,entry:row.entry,key:row.name,
        files:[{side:row.side,path:row.path,contacts:[row.contact]}]});
    }
  }
  // A single complete stack is provisional and visible only to the runner
  // and its current source contacts, only while that side is still held.
  if(has(db,'test_first_exceptions')){
    for(const row of db.sql("SELECT j.seq,j.owner,j.state,e.summary FROM test_first_exceptions e JOIN jobs j USING(id) "+
      "JOIN test_reports r USING(id) WHERE j.state='running' AND (r.released IS NULL OR json_extract(r.plan,'$.side')<>e.side) "+
      "AND NOT EXISTS (SELECT 1 FROM test_exceptions x WHERE x.id=e.id AND x.side=e.side)").all()){
      const report=JSON.parse(row.summary);
      const {side,path}=report;
      publish(row,[{side,path}],{kind:'first-exception',...exceptionDetail(report),observed:report.observed},report.receipt);
    }
  }
  for(const {row,detail,side,other,path} of pairedJobFailures(db,now)){
    publish(row,[{side,path},{side:other,path}],{kind:'paired-job-rejection',...detail});
  }
  requestWaitNotices(db,sides,who,since,owners,output);
  const repeated=new Map();
  for(const row of db.sql('SELECT j.seq,j.owner,j.state,e.summary FROM test_exceptions e JOIN jobs j USING(id) '+
    "WHERE (j.finished IS NULL OR j.finished>?) AND j.state<>'stale' ORDER BY j.seq DESC").all(since)){
    const report=JSON.parse(row.summary);
    if(report.fatal&&!validSource(report.path))continue;
    const previous=output.length;
    publish(row,[{side:report.side,path:report.path}],{kind:report.fatal?'fatal-exception':'exception',...exceptionDetail(report)},report.receipt);
    if(output.length===previous||!report.sha256||!['failed','running'].includes(row.state))continue;
    const key=report.side+'/'+report.sha256;
    if(!repeated.has(key))repeated.set(key,[]);
    repeated.get(key).push(output.at(-1));
  }
  // These are matching stack bytes, not a same-load verdict. Retain
  // each ticket and its own contacts and counts in the original order.
  for(const group of repeated.values())if(group.length>1){
    const recent=group.slice(0,10).map(r=>r.seq);
    for(const notice of group)notice.sameStackIn=recent.filter(n=>n!==notice.seq);
  }
  return output;
}

export function warnTests(notices,reported=new Set()){
  for(const n of notices??[]){
    const key=JSON.stringify([n.seq,n.kind,n.key,n.side??n.files[0].side,n.firstException?.observed?.at]);
    if(reported.has(key))continue;
    reported.add(key);
    console.error(n.kind==='request-wait'?'Editor queue repeated request wait. Same-side first exception, if present, is a separate observation.':
      n.kind==='first-exception'?'Editor queue first stack. Provisional, no verdict.':
      'Editor queue test issue. Confirm the case and source before retrying.',JSON.stringify(n));
  }
}
