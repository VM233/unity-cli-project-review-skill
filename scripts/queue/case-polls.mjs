// Per runner, from an explicit testBoundary to its next reportCase.
// No timers, remote probes, arguments, response data or writes per poll.
export function casePolls(){
  let current;
  function begin(id){
    current=id?{id,rows:[],count:0}:undefined;
  }
  function start(id,mask){
    const batch=current;
    if(!batch||batch.id!==id)return;
    const sent=Date.now(),at=performance.now();
    return received=>{
      if(batch!==current)return;
      const row=[mask,sent,Math.max(0,Math.round((performance.now()-at)*1000)),Number(received)];
      batch.count++;
      // Preserve startup and the last replies even for long jobs.
      if(batch.rows.length===64)batch.rows.splice(32,1);
      batch.rows.push(row);
    };
  }
  function take(id,passed){
    const batch=current;
    current=undefined;
    if(!batch||batch.id!==id||!batch.count||passed!==false)return;
    return {count:batch.count,rows:batch.rows};
  }
  return {begin,start,take};
}

export function saveCasePolls(db,id,key,polls){
  if(!polls)return;
  try{
    // Store with the existing failed case transaction. Bound all timelines
    // together. Older runners and exhausted budgets leave no timing claim.
    const data=JSON.stringify(polls);
    db.sql(`INSERT INTO test_case_polls SELECT ?,?,?
      WHERE (SELECT coalesce(sum(length(data)),0) FROM test_case_polls WHERE id=?)+?<=65536`)
      .run(id,key,data,id,data.length);
  }catch{/* Optional timing cannot invalidate a verdict. */}
}

export function casePollDetails(db,id,scopeName){
  if(!db.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='test_case_polls'").get())return new Map();
  const records=db.sql('SELECT name,data FROM test_case_polls WHERE id=?').all(id);
  return new Map(records.map(({name,data})=>{
    const {count,rows}=JSON.parse(data);
    return [name,{count,omitted:count-rows.length,command:'vm_job_status',
      calls:rows.map(([mask,sentAt,us,received])=>({side:scopeName(mask),sentAt,elapsedMs:us/1000,received:!!received})),
      note:'Runner wall time for polling only. Overlap with a frame does not establish a main-thread stall or an import.'}];
  }));
}
