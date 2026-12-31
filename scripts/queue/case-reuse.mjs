import {createHash} from 'node:crypto';
import {automaticWindow} from './hold-progress.mjs';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);

// Only the registered singleton contract may discard a run-directory
// argument. The result is a proof of the verdict, never a copy of artifacts.
export function registerCase(db,job,spec,worker,rule,binding){
  if(!rule||!worker?.preflight||!sha(worker.identity)||!sha(job.version)||
     spec.kind!=='script'||!spec.test||spec.mask===3||spec.build!==spec.mask||
     spec.playMask||spec.release||spec.watch||spec.isolated||spec.unlessRepeat||spec.retryCases||
     spec.latest||spec.afterFinish||spec.afterPatch||spec.playerBuild||spec.settingsWrite||
     spec.casePlan?.keys?.length!==1||db.verification(job.id))return;
  const policy=rule(spec);
  if(!policy)return;
  const {run,key,inputs}=policy;
  if(key!==spec.casePlan.keys[0]||!/^run-[a-f0-9]{32}$/.test(run)||!inputs)return;
  const fingerprint=value=>hash([binding,worker.identity,spec.file,job.version,spec.mask,spec.build,spec.casePlan,value]);
  const identity=fingerprint(inputs);
  // A queue worker can remain loaded across changes to files imported
  // only by the test child. Never publish or consume a provisional key.
  const current=(completed=false)=>{
    try{
      const next=rule(spec,{completed});
      return next?.run===run&&next.key===key&&!!next.inputs&&fingerprint(next.inputs)===identity;
    }catch{return false;}
  };
  const accept=Number(!spec.fresh&&!worker.freshOutput);
  const ok=db.sql(`INSERT OR REPLACE INTO test_reuse(id,name,run,inputs,accept)
    SELECT id,?,?,?,? FROM jobs WHERE id=? AND pid=? AND version=? AND started IS NULL AND child IS NULL
      AND requested IS NULL AND state IN ('queued','waiting','checking')
      AND NOT EXISTS(SELECT 1 FROM worker_reloads w WHERE w.id=jobs.id AND w.nonce IS NOT NULL)`)
    .run(key,run,identity,accept,job.id,process.pid,job.version);
  if(ok.changes)return {key,run,identity,entry:job.version,accept,current};
}

export function caseProof(candidate,entry,version,counters){
  if(!candidate||!sha(entry.signature)||entry.entrySha256!==candidate.entry||counters?.length!==1)return;
  const {side,manual,imports,compilations,domains}=counters[0];
  if(!manual||![imports,compilations,domains].every(n=>Number.isSafeInteger(n)&&n>=0)||
     entry.initialEditors[side]?.playing!==false)return;
  // start() replaces the queued entry hash with the admitted project
  // revision. Compare the running job to that revision, waiting peers to entry.
  return {...candidate,version,load:hash([entry.signature,version,side,imports,compilations,domains])};
}

export function reusedCase(db,id){
  if(!db.hasTestReuse)return;
  const result=db.sql(`SELECT name AS key,run,source AS sourceSeq,proved AS confirmedAt,method
    FROM test_reuse WHERE id=? AND source IS NOT NULL`).get(id);
  if(result)return {...result,executed:false};
}

function reference(db,row,source,method){
  const {id,state}=row;
  const result=db.sql(`UPDATE test_reuse SET source=?,proved=?,method=? WHERE id=? AND source IS NULL AND accept=1`)
    .run(source.seq,source.finished,method,id);
  if(!result.changes)throw Error('Lost case reuse registration.');
  if(!db.complete(id,'succeeded',{code:0,reason:'Reused verified case from #'+source.seq+'. No new test executed.',
      output:JSON.stringify({reusedTest:reusedCase(db,id)})},[state]))throw Error('Lost case reuse ticket.');
}

// First filter on the sealed input revision. This is only a hint for
// scheduling the read-only check. matchCase re-reads the proof at commit.
export function priorCase(db,id,candidate,version){
  if(!candidate?.accept)return false;
  const prior=db.sql(`SELECT j.state,j.version,r.run,r.proved FROM test_reuse r JOIN jobs j USING(id)
    WHERE r.inputs=? AND r.source IS NULL AND r.ordinal<(SELECT ordinal FROM test_reuse WHERE id=?)
    ORDER BY r.ordinal DESC LIMIT 1`).get(candidate.identity,id);
  return !!prior?.proved&&prior.state==='succeeded'&&prior.version===version&&prior.run!==candidate.run;
}

// A later failure supersedes a success. Only an original run may serve
// evidence, never another reference. Check the loaded Editor again even
// when the project files are identical.
export function matchCase(db,id,token,proof){
  if(!proof)return false;
  return db.transaction(()=>{
    const row=db.read(id);
    if(row.state!=='running'||row.version!==proof.version||row.requested||row.child||!db.ownsWorker(id,token)||
       db.window(id)?.pending!==0||db.writer(row.mask))return false;
    const current=db.sql(`SELECT ordinal FROM test_reuse WHERE id=? AND inputs=? AND source IS NULL AND accept=1`)
      .get(id,proof.identity);
    if(!proof.accept||!current?.ordinal)return false;
    const prior=db.sql(`SELECT j.id,j.seq,j.state,j.code,j.finished,r.proved,r.load,r.run FROM test_reuse r JOIN jobs j USING(id)
      WHERE r.inputs=? AND r.source IS NULL AND r.ordinal<? ORDER BY r.ordinal DESC LIMIT 1`)
      .get(proof.identity,current.ordinal);
    if(!prior?.proved||prior.proved!==prior.finished||prior.state!=='succeeded'||prior.code!==0||
       prior.load!==proof.load||prior.run===proof.run||!evidenceIntact(db,prior.id,proof))return false;
    reference(db,row,prior,'same-load');
    return true;
  });
}

// Both snapshots must identify a contiguous queue prefix. A different
// test, a writer, a pending role change or a worker replacement ends it.
export function matchingWaiters(db,host,proof,rows){
  const peers=[];
  for(const row of rows){
    if((row.seq<=host.seq&&!row.rotated)||row.mask!==host.mask||row.kind!=='script'||row.state!=='queued'||!row.pid||
       !db.sql(`SELECT 1 FROM test_reuse r JOIN jobs j USING(id)
         WHERE r.id=? AND r.inputs=? AND r.run<>? AND r.accept=1 AND r.source IS NULL
         AND j.version=? AND j.started IS NULL AND j.requested IS NULL AND r.ordinal IS NULL
         AND NOT EXISTS(SELECT 1 FROM worker_reloads w WHERE w.id=j.id AND w.nonce IS NOT NULL)`)
         .get(row.id,proof.identity,proof.run,proof.entry))break;
    peers.push(row.id);
  }
  return peers;
}

export function validSummary({run,key},output){
  if(typeof output!=='string')return false;
  try{
    const s=JSON.parse(output.slice(-65536).trimEnd().split('\n').at(-1));
    return s.id===run&&s.passed===true&&!s.interrupted&&!s.capture&&!s.remaining?.length&&!s.unstarted?.length&&
      Array.isArray(s.retry)&&!s.retry.length&&Array.isArray(s.planned)&&s.planned.length===1&&s.planned[0]===key&&
      Array.isArray(s.reports)&&s.reports.length===1&&s.reports[0].key===key&&s.reports[0].passed===true&&
      !s.reports[0].interrupted&&!s.reports[0].error;
  }catch{return false;}
}

function evidenceIntact(db,id,proof){
  return !!db.sql(`SELECT 1 FROM test_reuse r JOIN jobs j USING(id) JOIN test_entries e USING(id)
    JOIN test_reports p USING(id) JOIN refresh_windows w USING(id)
    WHERE r.id=? AND r.inputs=? AND r.load=? AND r.source IS NULL AND r.name=?
    AND j.state='succeeded' AND j.code=0 AND j.child IS NULL AND j.requested IS NULL AND w.pending=0
    AND p.script_code=0 AND p.released IS NULL AND p.plan IS NULL
    AND json_extract(e.context,'$.restoration.confirmed')=1
    AND json_extract(e.context,'$.entrySha256')=?
    AND (SELECT count(*) FROM test_cases c WHERE c.id=r.id)=1
    AND EXISTS(SELECT 1 FROM test_cases c WHERE c.id=r.id AND c.name=r.name AND c.passed=1)
    AND NOT EXISTS(SELECT 1 FROM review_events v WHERE v.id=r.id)`)
    .get(id,proof.identity,proof.load,proof.key,proof.entry);
}

// Called in the final commit, only after the script, restoration, evidence,
// input, counters and DLL checks have all succeeded. No I/O under the lock.
export function publishCase(db,host,proof,end,peers){
  if(host.state!=='running'||host.requested||host.child||db.window(host.id)?.pending!==0||db.writer(host.mask))return;
  if(!db.sql('UPDATE test_reuse SET load=? WHERE id=? AND inputs=? AND source IS NULL AND ordinal IS NOT NULL')
      .run(proof.load,host.id,proof.identity).changes||!evidenceIntact(db,host.id,proof))return;
  db.sql('UPDATE test_reuse SET proved=? WHERE id=?').run(end,host.id);
  const invited=new Set(proof.followers);
  for(const peer of peers){
    if(!invited.has(peer)||db.entryGuard(peer)||!automaticWindow(db,{id:peer},end)?.remainingMs)break;
    reference(db,db.read(peer),{seq:host.seq,finished:end},'same-pass');
  }
}
