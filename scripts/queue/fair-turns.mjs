// Round robin is non-preemptive: finishing a real turn moves that owner's
// remaining work behind current peers on the released Editor. No clock,
// outstanding polls, result payloads or conversation data enter the order.
export function turnPolicy({kind,test,isolated,playerBuild,preparingFor,refreshFor,afterPatch,
    retryCases,offer,settingsWrite,prepare,afterSection,releaseHost},linked,observer){
  if(isolated||playerBuild||settingsWrite||preparingFor||refreshFor||prepare||afterSection||releaseHost)return 'fence';
  if(kind==='compile')return 'compile';
  if(test)return linked||afterPatch||retryCases?'fixed':'latest';
  if(observer&&kind==='automation')return 'fixed';
  if(kind==='patch'||offer&&['edit','migration'].includes(kind))return 'writer';
  return 'fence';
}

export function registerTurn(db,id,policy){
  db.sql(`INSERT INTO queue_turns(id,policy,slot)
    VALUES(?,?,(SELECT coalesce(max(slot),0)+1 FROM queue_turns))`).run(id,policy);
}

// Only a real grant can earn waiting credit. Record later-sequence winners
// after the last seal check, never as a reason to displace a current holder.
export function startedTurn(db,id,at){
  db.sql(`INSERT OR IGNORE INTO admission_returns(id,blocker,since)
    SELECT w.id,h.id,? FROM jobs h JOIN jobs w ON w.seq<h.seq AND (w.mask & h.mask)<>0
    JOIN queue_turns v ON v.id=h.id JOIN queue_turns u ON u.id=w.id
    WHERE h.id=? AND v.slot<u.slot AND w.state='queued' AND w.requested IS NULL
      AND w.started IS NULL AND w.finished IS NULL AND w.owner<>h.owner`).run(at,id);
}

export function returnTurn(db,row,mask=row.mask){
  if(row.started==null||row.kind==='write'||row.kind==='probe')return;
  // An inherited preparation step belongs to its parent. Resolving an
  // interrupted owner is not a new service at the time of review.
  if(row.state==='review'||db.sql('SELECT 1 FROM preparation_turns WHERE ticket=?').get(row.id))return;
  // A nested publisher and its compile are one service opportunity. A
  // shared compiler has no independent acquisition to return either.
  if(row.kind==='patch'&&db.sql(`SELECT 1 FROM patch_batches WHERE id=? AND stage='joined'
      UNION ALL SELECT 1 FROM independent_patches WHERE id=? AND host IS NOT NULL`).get(row.id,row.id))return;
  db.sql(`UPDATE queue_turns SET slot=(SELECT max(slot)+1 FROM queue_turns)
    WHERE id IN (SELECT id FROM jobs WHERE finished IS NULL AND owner=? AND (mask&?)<>0
      AND started IS NULL AND state IN ('queued','waiting'))`).run(row.owner,mask);
}

// An independent publisher could already run while the first one
// was writing. Preserve that opportunity after a short write only if
// it earned the next turn and every affected guard is still disjoint.
function parallelTurn(job,readers){
  if(!job.readyPublisher)return false;
  const targets=JSON.parse(job.targets);
  return targets.length>0&&readers.every(({job:reader,need})=>{
    if(!(job.mask&need))return true;
    const scope=reader.publication;
    return scope&&job.owner!==reader.owner&&job.slot<reader.slot&&job.seq<=scope.throughSeq&&
      !(job.mask&~scope.mask)&&!targets.some(key=>scope.targets.has(key));
  });
}

// Project both winners from one ordered snapshot. Only ready heads
// participate. A losing pair cannot reserve its unused peer, even through
// another pair. A later reader cannot jump a ready writer. A new writer
// may pass an unpinned test, never a reader of the version being written.
export function turnBlocker(ready,current){
  let occupied=0;
  for(let lane=0;lane<2;lane++){
    let first=0,fixed=0,compile=0,fence=0,hard=0,winner,readers;
    const owners=new Map(),tests=new Map(),delayed=[];
    for(const item of ready){
      const {job,need}=item;
      if(job.mask&occupied)continue;
      const own=owners.get(job.owner)??0;
      const barrier=!job.slot||job.inheritedSeq||job.sealed||job.blockedMask||
        job.state!=='queued'||job.policy==='fence';
      const write=job.policy==='writer';
      // Keep the compiler's pre-refresh patch window and exact readers'
      // reload boundary. Readers on the same inputs can still rotate.
      // Only a version-unbound selection can take its already earned
      // turn at an *unavailable* edit offer. Equal slots are assigned in
      // one return transaction. The offer still follows its own tests.
      const rotate=job.atomic&&job.policy==='latest'&&!barrier&&!(need&(hard|fixed|compile))&&
        delayed.every(w=>!(need&w.need)||w.owner!==job.owner&&job.slot<w.slot);
      const parallel=write&&!barrier&&(need&fixed)&&!(need&(own|fence|compile))&&parallelTurn(job,readers);
      const protectedMask=write?compile|(parallel?0:fixed):job.policy==='compile'?fixed:0;
      const blocked=own|(rotate?0:fence)|(barrier?first:protectedMask);
      if(!(blocked&need)&&(!winner||job.slot<winner.job.slot))winner=item;
      owners.set(job.owner,own|need);
      first|=need;
      if(!barrier&&job.policy==='latest'&&job.kind==='script'){
        const prior=tests.get(job.slot);
        tests.set(job.slot,{owner:job.owner,mask:need|(prior?.owner===job.owner?prior.mask:0)});
      }
      if(barrier||write){
        const earlier=tests.get(job.slot);
        // At most two disjoint offers. A patch, an executable writer, a
        // second fence, a seal or pinned input always keeps its boundary.
        if(!barrier&&['edit','migration'].includes(job.kind)&&!(need&(fence|fixed|compile))&&
           earlier?.owner===job.owner&&(need&earlier.mask))
          delayed.push({need,owner:job.owner,slot:job.slot});
        else hard|=need;
        fence|=need;
      }
      if(job.policy==='fixed'){
        fixed|=need;
        (readers??=[]).push(item);
      }
      if(job.policy==='compile')compile|=need;
    }
    if(!winner||winner.job.id===current.id)return;
    if(winner.need&current.mask)return winner.job;
    occupied|=winner.need;
  }
}
