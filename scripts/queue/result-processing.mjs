// The worker owns local output until the publisher exits. The queue still
// protects its run directories, but a zero mask holds neither Editor. Keep
// the original verdict private until processing has completed.
export function beginResults(db,row,state,end){
  if(!['succeeded','failed'].includes(state)||row.state!=='running'||row.kind!=='script'||
     !row.mask||row.requested||row.child||row.pid!==process.pid||db.window(row.id)?.pending!==0||
     db.testReport(row.id)?.scriptExitCode==null||!db.testEntry(row.id)?.restoration?.confirmed)
    throw Error('Cannot release an unverified Editor for result processing.');
  const added=db.sql(`INSERT INTO result_processing(id,mask,verdict,code,reason,released)
    SELECT id,mask,state,code,reason,? FROM jobs WHERE id=? AND state=? AND finished=?`).run(end,row.id,state,end);
  if(!added.changes)throw Error('Lost result processing ticket.');
  db.sql(`UPDATE jobs SET mask=0,state='processing',code=NULL,finished=NULL,
    reason='Processing local results. All Editors released.' WHERE id=?`).run(row.id);
}

// Never use the normal Editor recovery path or rotate the owner twice.
// A publisher failure cannot turn a failed test into a pass.
export function finishResults(db,id,pid,error,failedOutputs){
  return db.transaction(()=>{
    const job=db.sql(`SELECT r.mask,r.verdict,r.code,r.reason FROM result_processing r JOIN jobs j USING(id)
      WHERE r.id=? AND r.finished IS NULL AND j.state='processing' AND j.mask=0 AND j.pid=?`).get(id,pid);
    if(!job)return false;
    const end=Date.now(),failed=typeof error==='string';
    db.sql('UPDATE result_processing SET finished=?,failed=? WHERE id=?').run(end,+failed,id);
    const note=failed?'Local result processing failed. The Editors have already been released.':'';
    db.sql(`UPDATE jobs SET mask=?,state=?,code=?,child=NULL,finished=?,reason=?,
      errors=CASE WHEN ? THEN substr(coalesce(errors,'') || char(10) || ?,-32768) ELSE errors END WHERE id=?`)
      .run(job.mask,failed?'failed':job.verdict,failed?job.code||1:job.code,end,
        [note,job.reason].filter(Boolean).join(' ').slice(0,1200),+failed,error??'',id);
    if(failed&&failedOutputs?.length)db.sql(`UPDATE test_entries SET context=json_set(context,'$.sessionOutputFailed',json(?))
      WHERE id=?`).run(JSON.stringify(failedOutputs),id);
    db.trimHistory(id);
    return true;
  });
}

export function resultProgress(db,id,scopeName){
  if(!db.hasResultProcessing)return;
  const row=db.sql('SELECT mask,released,finished,failed FROM result_processing WHERE id=?').get(id);
  if(!row)return;
  return {state:row.finished===null?'processing':row.failed?'failed':'succeeded',releasedEditors:scopeName(row.mask),
    releasedAt:row.released,finishedAt:row.finished,elapsedMs:Math.max(0,(row.finished??Date.now())-row.released)};
}

export async function processResults(db,id,task,packet,describe){
  let failure,failedOutputs;
  try{
    if(!task||packet.invalid)throw Error('Invalid or duplicate result handoff.');
    const members=db.testEntry(id)?.sessionCases;
    const result=await task.run(packet.data,pid=>{
      if(!Number.isSafeInteger(pid)||pid<=0||!db.sql(`UPDATE jobs SET child=?
        WHERE id=? AND state='processing' AND pid=? AND mask=0 AND child IS NULL`).run(pid,id,process.pid).changes)
        throw Error('Invalid result process.');
    },members);
    if(members&&result?.failed?.length){
      const keys=new Set(members.map(item=>item.key));
      if(!Array.isArray(result.failed)||!result.failed.every(k=>keys.delete(k)))throw Error('Unknown failed result.');
      failedOutputs=result.failed;
      failure='Local output failed for '+failedOutputs.join(', ')+'.';
    }
  }catch(error){failure=describe(error);}
  return finishResults(db,id,process.pid,failure,failedOutputs);
}
