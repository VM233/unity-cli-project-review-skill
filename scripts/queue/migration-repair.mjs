// A failed final pass can accept one batch of diagnosed C# repairs per private side.
// The caller prepares the patch without a reservation. No source text is
// persisted, and a late request cannot attach to the next compiler pass.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {alive,digest} from './store.mjs';
import {preparePatch,publishPatch} from './source-patch.mjs';
import {recordPublication} from './file-claims.mjs';
import {compilerSites} from './compile-notices.mjs';
import {captureManifest,manifestIssue} from './verification-inputs.mjs';

const active=row=>row.kind==='migration'&&row.mask===3&&row.state==='finishing'&&row.requested==='final'&&!row.child;
const clean=s=>s?.stable===true&&s.dirty===false&&s.playing===false&&s.paused===false&&!s.closed&&!s.pending;
const stamp=(runtime,mask,omitSources)=>runtime.revision({kind:'compile',mask,test:true,omitSources});
// A worker already in the middle of a compile may still know only how
// to verify a single replacement. Advertise batch support on the open
// offer itself. Claiming the offer replaces the marker with the manifest.
const batchMarker='{"batch":true}';
// Negotiate automatic continuation with the worker that actually granted
// this pass. Earlier workers can apply a batch but cannot chain the compile.
const retryMarker='{"batch":true,"recompile":true}';
const keepMarker='{"batch":true,"recompile":true,"keepVerify":true}';

function locations(root,dir,diagnostics){
  if(!(diagnostics?.errors>0))return [];
  return [...new Set(compilerSites(root,diagnostics).map(s=>s.path).filter(file=>
    file.split('/').length<=64&&(dir?file.startsWith(dir+'/'):file.lastIndexOf('/')>'Assets'.length)))];
}

function checkPrivateDirectory(root,relative){
  let dir=root;
  for(const part of relative.split('/')){
    dir=path.join(dir,part);
    if(fs.lstatSync(dir).isSymbolicLink()||fs.lstatSync(path.join(dir,'.git'),{throwIfNoEntry:false}))
      throw Error('A linked directory or nested repository cannot receive a private repair.');
  }
}

function failedSide(db,id,side){
  const compilers=db.compilers(id);
  if(compilers.some(c=>['uncertain','skipped'].includes(c.phase)))return;
  const compiler=compilers.find(c=>c.side===side);
  if(compiler?.phase==='failed'&&!compiler.pid&&compiler.editorCheck==='verified')return compiler;
}

export function offerRepair(db,id,token,roots,dirs,inputs,editor){
  const {side,pid}=editor;
  // An explicit declaration fixes the entire policy for this migration.
  // Only a pass with no declarations may present an unprivileged candidate.
  if((dirs&&!Object.hasOwn(dirs,side))||!inputs?.[side]||!clean(editor)||!Number.isInteger(pid)||pid<=0)return;
  const compiler=failedSide(db,id,side);
  if(!compiler)return;
  const files=locations(roots[side],dirs?.[side],compiler.diagnostics);
  if(!files.length)return;
  db.sql(`INSERT OR IGNORE INTO migration_repairs(id,side,pass,editor_pid,stamp,paths,state,guard)
    SELECT id,?,?,?,?,?,?,? FROM jobs WHERE id=? AND pid=? AND proof=? AND kind='migration'
      AND state='finishing' AND requested='final' AND mask=3 AND child IS NULL`)
    .run(side,randomUUID(),pid,inputs[side],JSON.stringify(files),dirs?'open':'needs-root',keepMarker,id,process.pid,digest(token));
}

// Only the owning conversation can narrow its current candidate to an
// explicitly private directory. The candidate itself never authorizes repair.
export function declareRepairRoot(db,id,candidate,side,dirs,roots){
  const row=db.mine(id);
  const pending=db.sql("SELECT paths FROM migration_repairs WHERE id=? AND side=? AND pass=? AND state='needs-root'")
    .get(id,side,candidate);
  if(!pending||!active(row))throw Error('No matching repair candidate for this final pass.');
  const dir=dirs[side],files=JSON.parse(pending.paths).filter(file=>file.startsWith(dir+'/'));
  if(!files.length)throw Error('The private directory contains no reported C# file on that side.');
  // Directory reads stay outside the transaction. Each selected source is
  // checked all the way to the file again by the ordinary repair publisher.
  checkPrivateDirectory(roots[side],dir);
  const pass=randomUUID();
  return db.transaction(()=>{
    const current=db.mine(id);
    if(!active(current)||current.pid!==row.pid||!alive(current.pid)||!failedSide(db,id,side)||db.writer(row.mask)||
       !db.sql(`UPDATE migration_repairs SET state='open',pass=?,paths=?
         WHERE id=? AND side=? AND pass=? AND state='needs-root'`)
         .run(pass,JSON.stringify(files),id,side,candidate).changes)
      throw Error('Repair candidate expired or Editor no longer verified.');
    return repairInfo(db,current).find(r=>r.pass===pass);
  });
}

export function repairWaitReason(records){
  if(records?.some(r=>r.state==='open'))return 'repair';
  if(records?.some(r=>r.state==='needs-root'))return 'repair-root';
}

export function repairInfo(db,row,child){
  const records=db.sql(`SELECT side,pass,paths,state,pid,guard IN (?,?,?) AS batch,guard IN (?,?) AS canRetry,
    guard=? AS canKeep,
    CASE WHEN state IN ('writing','applied') THEN json_extract(guard,'$.recompile') END AS requested
    FROM migration_repairs WHERE id=?`).all(batchMarker,retryMarker,keepMarker,retryMarker,keepMarker,keepMarker,row.id);
  const visible=records.filter(r=>r.state!=='closed'&&
    (!['open','needs-root'].includes(r.state)||active(row)&&failedSide(db,row.id,r.side)));
  if(visible.length)return visible.map(({paths,batch,canRetry,canKeep,requested,...r})=>{
    const files=JSON.parse(paths);
    if(r.state==='needs-root')return {side:r.side,state:r.state,candidate:r.pass,paths:files,
      declare:['repair-root',row.id,r.pass,r.side,'Assets/<private source directory>']};
    const command=['repair',row.id,r.pass];
    return {...r,paths:files,...(requested?{recompileRequested:true}:{}),
      ...(r.state==='open'?{maxFiles:batch?files.length:1,command,
        ...(canRetry?{recompileCommand:[...command,'--recompile']}:{}),
        ...(canKeep&&child&&(child.allowed&child.masks[r.side])?{keepVerifyCommand:[...command,'--recompile','--keep-verify',child.id]}:{})}:{})};
  });
}

// Keep only an explicitly selected guarded test. Every changed source
// must already be pinned to its exact old bytes on the recompiled side.
function nominate(db,id,child,mask,side,stamp,files,roots){
  const test=db.pendingRepairTest(id,child,mask);
  if(!test)throw Error('Use your own queued paired --follow-latest test on this finish with the repaired side in its compile scope. No patch applied.');
  const old=JSON.parse(test.guard);
  if(old.mask!==test.allowed||old.files.length!==test.files||old.versions[side]!==stamp||
     !Object.keys(roots).every(s=>old.versions[s]&&old.files.some(f=>f.side===s&&!f.hashOnly)))
    throw Error('The nominated test must protect original sources on both sides of this pass. No patch applied.');
  const indexes=files.map(f=>{
    const i=old.files.findIndex(g=>g.side===f.side&&g.path===f.path);
    const prior=old.files[i];
    if(!prior||prior.hashOnly||prior.rows||prior.reviewChanges||prior.hash!==f.hash||prior.meta!==f.meta)
      throw Error('Missing or changed original whole-file protection for '+side+'/'+f.path+
        '. Review the section and submit a fresh test after repair. No patch applied.');
    return i;
  });
  return {id:child,seq:test.seq,policy:digest(test.guard),indexes};
}

// Outside the write transaction, read back the full post-repair manifest.
// A lost nomination must never block the independently authorized compile.
export function retainedVerification(db,id,roots,masks,written,retries){
  if(retries.length!==1)return;
  const {guard,side,version}=retries[0],keep=guard.keepVerify;
  if(!keep)return;
  const test=db.pendingRepairTest(id,keep.id,guard.mask);
  if(!test||test.seq!==keep.seq||digest(test.guard)!==keep.policy||guard.mask!==masks[side]||
     keep.indexes.length!==guard.files.length||!version)return;
  const next=JSON.parse(test.guard);
  if(Object.keys(roots).some(s=>!written[s]||next.versions[s]!==written[s]))return;
  for(const [n,f] of guard.files.entries()){
    const entry=next.files[keep.indexes[n]];
    if(!entry||entry.side!==side||entry.path!==f.path||entry.meta!==f.meta||entry.rows||entry.hashOnly||!entry.hash)return;
    entry.hash=f.hash;
  }
  next.versions[side]=version;
  if(manifestIssue(roots,masks,3,next))return;
  return {original:test.guard,next:JSON.stringify(next)};
}

export async function repairSource(db,id,pass,bytes,{roots,masks,recompile=false,keepVerify},runtime){
  const row=db.mine(id);
  const offer=db.sql("SELECT * FROM migration_repairs WHERE id=? AND pass=? AND state='open'").get(id,pass);
  if(!active(row)||!offer||!failedSide(db,id,offer.side))
    throw Error('No matching open repair on this migration pass. Check the original ticket.');
  if(keepVerify&&(!recompile||offer.guard!==keepMarker))
    throw Error('Original worker cannot retain this verification. No patch applied. Check the current repair offer.');
  if(recompile&&offer.guard!==retryMarker&&offer.guard!==keepMarker)
    throw Error('Original worker cannot recompile a repair automatically. No patch applied. Use repair without --recompile.');
  const {side,editor_pid:pid}=offer,mask=masks[side],before=[{side,pid}];
  const paths=JSON.parse(offer.paths);
  let count=0;
  const plan=preparePatch(roots,masks,mask,bytes,(root,file)=>{
    if(!paths.includes(file)||!file.endsWith('.cs'))throw Error('Repair only reported private C# sources on the failed Editor.');
    if(++count>1&&offer.guard!==batchMarker&&offer.guard!==retryMarker&&offer.guard!==keepMarker)throw Error('Original worker supports only one repair file. No patch applied.');
    checkPrivateDirectory(root,path.posix.dirname(file));
  });
  const omitted=new Set(plan.files.map(item=>item.file));
  const guard=captureManifest(roots,masks,mask,mask,
    plan.files.map(item=>({side,path:item.relative,sha256:item.base})),()=>stamp(runtime,mask,omitted));
  const [s]=await runtime.inspectEditors(mask,undefined,{before});
  if(!clean(s)||s.side!==side||s.pid!==pid)throw Error('Original Editor is not in clean Edit Mode.');
  const [manual]=await runtime.refreshState(mask,before);
  if(manual?.side!==side||manual.manual!==true)throw Error('Manual refresh is not confirmed.');
  // Revalidate the entire batch after potentially slow CLI reads. A late
  // mismatch in the last member must not publish even the first member.
  if(stamp(runtime,mask)!==offer.stamp||manifestIssue(roots,masks,mask,guard))
    throw Error('Inputs changed since this compilation. Repair not applied.');
  if(keepVerify)guard.keepVerify=nominate(db,id,keepVerify,mask,side,offer.stamp,guard.files,roots);
  for(const [index,item] of plan.files.entries()){
    checkPrivateDirectory(roots[side],path.posix.dirname(item.relative));
    guard.files[index].hash=digest(item.text);
  }
  if(recompile)guard.recompile=true;
  // No Editor command, file scan, or stdin wait holds the commit right.
  db.transaction(()=>{
    const current=db.mine(id);
    if(keepVerify){
      const test=db.pendingRepairTest(id,keepVerify,mask);
      if(!test||test.seq!==guard.keepVerify.seq||digest(test.guard)!==guard.keepVerify.policy)
        throw Error('Nominated verification changed. No patch applied.');
    }
    if(!active(current)||current.pid!==row.pid||!alive(row.pid)||!failedSide(db,id,side)||db.writer(mask)||
       !db.sql(`UPDATE migration_repairs SET state='writing',pid=?,guard=?
         WHERE id=? AND pass=? AND state='open' AND guard IS ?`).run(process.pid,JSON.stringify(guard),id,pass,offer.guard).changes)
      throw Error('Repair window closed or Editor no longer verified. No patch applied.');
  });
  let applied=false;
  try{
    publishPatch(plan);
    applied=true;
  }finally{
    db.transaction(()=>{
      if(!db.sql(`UPDATE migration_repairs SET state=?,pid=NULL
        WHERE id=? AND pass=? AND state='writing' AND pid=?`)
        .run(applied?'applied':'interrupted',id,pass,process.pid).changes)
        throw Error('Repair outcome unconfirmed. Inspect the migration before continuing.');
      if(applied)recordPublication(db,row,plan.files);
    });
  }
  const appliedPaths=plan.files.map(item=>item.relative);
  return {id,side,pass,paths:appliedPaths,...(count===1?{path:appliedPaths[0]}:{}),state:'applied',needsCompile:true,
    ...(keepVerify?{keepVerifyRequested:keepVerify,checkSections:['files','check',side,...appliedPaths],
      review:'Recheck any shared sections on the repaired paths before committing. Check after.repairRetry on the test after both sides finish.'}:{}),
    ...(recompile?{recompileRequested:true,wait:['wait',id,'--until-repair']}:{})};
}

export async function finishRepairs(db,id,roots,masks,runtime,now,code){
  // Close before reading. A publisher either won the atomic claim or cannot
  // change any file, even if its initial identity check is still in flight.
  db.sql("UPDATE migration_repairs SET state='closed' WHERE id=? AND state IN ('open','needs-root')").run(id);
  const deadline=now()+60000;
  for(;;){
    const rows=db.sql("SELECT * FROM migration_repairs WHERE id=? AND state<>'closed'").all(id);
    const pending=rows.find(r=>r.state==='writing');
    if(pending){
      if(!alive(pending.pid)||now()>=deadline)throw Error('Unconfirmed source repair on '+pending.side+'.');
      await runtime.pause(50);
      continue;
    }
    let changed=0;
    const retries=[];
    for(const row of rows){
      if(row.state!=='applied'||code!==1)throw Error('Unconfirmed migration repair on '+row.side+'.');
      const guard=JSON.parse(row.guard),mask=masks[row.side],paths=JSON.parse(row.paths);
      if(!guard.files.length||guard.mask!==mask||guard.files.some(f=>f.side!==row.side||!paths.includes(f.path)))
        throw Error('Repair manifest no longer matches the reported sources.');
      // Bind the replacement before validating its bytes and every input
      // outside it. A later preflight cannot adopt an intervening edit.
      if(guard.recompile===true)
        retries.push({side:row.side,pass:row.pass,guard,version:stamp(runtime,mask)});
      const issue=manifestIssue(roots,masks,mask,guard);
      if(issue)throw Error(issue);
      const omitted=new Set(guard.files.map(f=>path.join(roots[row.side],f.path)));
      if(stamp(runtime,mask,omitted)!==guard.versions[row.side])
        throw Error('Other inputs changed during repair on '+row.side+'.');
      changed|=mask;
    }
    return {changed,retries};
  }
}

// The automatic handoff never reopens a writer window. Check the same
// projects and saved scenes again after the normal preflight. Source
// revisions do not cover .meta files, so recheck each repaired pair too.
export function verifyRepairRetry({versions,retries},roots,masks,before,editors,written){
  for(const side of Object.keys(roots)){
    const original=before.find(e=>e.side===side),current=editors.find(e=>e.side===side);
    if(!clean(current)||!original?.pid||current.pid!==original.pid||!original.scene||current.scene!==original.scene)
      throw Error('Original clean Editor and scene required to recompile a repair on '+side+'.');
    if(!versions[side]||versions[side]!==written[side])
      throw Error('Inputs changed before automatic repair recompile on '+side+'.');
  }
  for(const {side,guard} of retries){
    for(const file of guard.files)checkPrivateDirectory(roots[side],path.posix.dirname(file.path));
    const issue=manifestIssue(roots,masks,masks[side],guard);
    if(issue)throw Error(issue);
  }
}
