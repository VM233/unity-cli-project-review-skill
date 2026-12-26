// A side's latest actionable C# failure. Queue-local hints only. The
// compiler, file contact and recorded publisher are independent identities.
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {parseCompilerSite,siteKey as key} from './compiler-errors.mjs';

const lifetime=24*60*60*1000;
const has=(db,name)=>!!db.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);

// Only compare what the previous compiler already made public. Never
// examine another conversation's private compiler error sets or file bytes.
export function priorCompilerNotice(db,id,side,now=Date.now()){
  const row=db.sql('SELECT j.seq,n.observed,n.report FROM compiler_notices n JOIN jobs j ON n.id=j.id '+
    'WHERE n.side=? AND n.id<>? AND n.observed>? AND n.report IS NOT NULL').get(side,id,now-lifetime);
  if(!row)return;
  const sites=new Set(JSON.parse(row.report).map(key));
  if(sites.size)return {seq:row.seq,observed:row.observed,sites};
}

// Parse only the location prefix. Never forward messages, absolute paths,
// native receipts, arbitrary command output or a guessed line author.
export function compilerSites(root,diagnostics){
  const sites=new Map();
  for(const raw of diagnostics?.messages??[]){
    if(typeof raw!=='string'||raw.length>512||!raw.isWellFormed())continue;
    const site=parseCompilerSite(root,raw);
    if(!site)continue;
    sites.set(key(site),site);
    if(sites.size>=32)break;
  }
  return [...sites.values()];
}

// Publish locations synchronously. Read file identities independently of the
// compiler, its sibling and the Editor checks. A late read has no rights over
// the next pass or even the same ticket after it returns to its writer.
async function sourceHash(root,relative,budget){
  const file=path.join(root,relative);
  if(relative.split('/').length>64||await fs.realpath(file)!==file)return;
  const before=await fs.lstat(file);
  if(!before.isFile()||before.nlink!==1||before.size>4*1024*1024||budget.remaining<before.size)return;
  budget.remaining-=before.size;
  const handle=await fs.open(file,'r');
  try{
    const current=await handle.stat();
    if(current.ino!==before.ino||current.dev!==before.dev||current.size!==before.size||
       !current.isFile()||current.nlink!==1)return;
    const bytes=Buffer.allocUnsafe(current.size);
    let start=0;
    while(start<bytes.length){
      const {bytesRead}=await handle.read(bytes,start,bytes.length-start,start);
      if(!bytesRead)return;
      start+=bytesRead;
    }
    const after=await fs.lstat(file);
    if(after.ino===before.ino&&after.dev===before.dev&&after.ctimeMs===before.ctimeMs&&
       after.size===before.size&&after.nlink===1&&after.isFile())
      return createHash('sha256').update(bytes).digest('hex');
  }finally{await handle.close();}
}

async function correlate(db,root,id,side,at,pass,sample,prior){
  const budget={remaining:16*1024*1024};
  const active=()=>db.db.isOpen&&db.sql("SELECT 1 FROM compiler_notices n JOIN jobs j ON j.id=n.id "+
    "JOIN editor_compilers c ON c.id=n.id AND c.side=n.side WHERE n.id=? AND n.side=? AND n.observed=? "+
    "AND n.rowid=? AND c.phase='failed' AND c.finished=? AND j.state IN ('running','finishing') "+
    "AND NOT EXISTS(SELECT 1 FROM migration_repairs r WHERE r.id=n.id AND r.side=n.side AND r.state NOT IN ('open','needs-root'))")
    .get(id,side,at,pass,at);
  // At most 32 distinct paths. A delayed reader never holds a transaction
  // or withholds an unrelated publisher's match.
  await Promise.allSettled([...new Set(sample.map(s=>s.path))].map(async relative=>{
    const hash=await sourceHash(root,relative,budget);
    if(!hash||!db.db.isOpen)return;
    db.transaction(()=>{
      if(!active())return;
      const write=db.sql("SELECT r.basis,j.seq,j.owner FROM source_receipts r JOIN jobs j ON j.id=r.id "+
        "WHERE r.side=? AND r.path=? AND r.hash=? AND j.created>?").get(side,relative,hash,at-lifetime);
      const sections=db.sql("SELECT s.id AS section,j.seq,j.owner,r.ranges FROM file_sections s "+
        "JOIN section_receipts r ON r.section=s.id JOIN jobs j ON j.id=r.id "+
        "WHERE s.side=? AND s.name=? AND s.expires>? AND r.hash=? AND j.created>?")
        .all(side,relative.toLowerCase(),at,hash,at-lifetime).map(r=>({...r,ranges:JSON.parse(r.ranges)}));
      for(const site of sample)if(site.path===relative){
        const old=prior.find(s=>s.hash===hash&&key(s)===key(site));
        site.hash=hash;
        const hits=sections.filter(r=>r.ranges.some(([start,end])=>site.line>=start&&site.line<=end));
        // Ambiguous section evidence cannot identify one writer.
        if(hits.length===1){
          const {section,seq,owner}=hits[0];
          site.write={section,seq,owner,basis:'self-reported-section'};
        }else if(!hits.length)site.write=write;
        site.firstSeq=old?.firstSeq??site.firstSeq;
        site.occurrences=(old?.occurrences??0)+1;
      }
      db.sql('UPDATE compiler_notices SET report=? WHERE side=? AND id=? AND observed=?')
        .run(JSON.stringify(sample),side,id,at);
    });
  }));
}

// Store one bounded bulletin per role. Pass resets must not erase a failed
// final compile while its owner is repairing or retrying. No checkpoint can
// generate a bulletin or resolve an earlier one.
export function recordNotice(db,id,side,phase,timing,sample,at,root){
  const clear=phase==='succeeded'&&timing?.verifiedAt!=null;
  if(!clear&&!(phase==='failed'&&sample?.length))return;
  const job=db.read(id);
  if(job.kind==='migration'&&job.requested!=='final')return;
  const previous=db.sql('SELECT id,observed,report FROM compiler_notices WHERE side=?').get(side);
  if(clear&&previous?.id===id&&!previous.report)return;
  if(!clear)for(const site of sample){
    site.firstSeq=job.seq;
    site.occurrences=1;
  }
  const pass=db.sql('INSERT OR REPLACE INTO compiler_notices(side,id,observed,report) VALUES(?,?,?,?)')
    .run(side,id,at,clear?null:JSON.stringify(sample));
  if(clear)return;
  const prior=previous?.report&&previous.observed>at-lifetime?JSON.parse(previous.report):[];
  // Failure to observe bytes never becomes a compiler failure or author claim.
  return ()=>correlate(db,root,id,side,at,pass.lastInsertRowid,sample,prior);
}

// Mixed worker versions are possible. An older compiler has no file
// fingerprints. Never assign a writer retroactively from the checkout.
function legacyResult(db,side,since){
  return db.sql("SELECT j.seq,j.owner,c.finished AS observed,c.phase,d.summary FROM editor_compilers c "+
    "JOIN jobs j ON j.id=c.id JOIN compiler_times t ON t.id=c.id AND t.side=c.side "+
    "LEFT JOIN compiler_diagnostics d ON d.id=c.id AND d.side=c.side "+
    "WHERE c.side=? AND c.finished>? AND (j.kind<>'migration' OR j.state='succeeded') "+
    // A rejected repeat did not run the compiler. Its empty envelope must
    // neither mask the last located error nor extend that notice's lifetime.
    "AND ((c.phase='failed' AND d.summary IS NOT NULL AND "+
    "coalesce(json_extract(d.summary,'$.locations.notRecompiled'),0)<>1) OR "+
    "(c.phase='succeeded' AND json_extract(t.timing,'$.verifiedAt') IS NOT NULL)) "+
    "ORDER BY c.finished DESC,j.seq DESC LIMIT 1").get(side,since);
}

// Player and Editor compilation are different targets. Never erase an
// Editor diagnostic or grant repair permission from a Player receipt.
export function recordPlayerResult(db,id,side,root,job){
  const build=job.result?.build,selection=build?.buildSelection;
  const subtarget=value=>['Player','Server'].includes(value)?value:undefined;
  const selectionReport=selection&&typeof selection==='object'?{
    before:subtarget(selection.standaloneSubtargetBefore),during:subtarget(selection.standaloneSubtargetDuringBuild),
    after:subtarget(selection.standaloneSubtargetAfter),restored:selection.restored===true,
    compilationRestoreRequested:selection.editorCompilationRestoreRequested===true
  }:undefined;
  const verified=job.status==='succeeded'&&job.success===true&&job.result?.success===true&&!job.result.run&&
    build?.success===true&&build.result==='Succeeded'&&build.totalErrors===0&&build.nativeDiagnostics?.complete===true&&
    typeof build.buildGUID==='string'&&/^[a-f0-9]{32}$/i.test(build.buildGUID)&&!/^0+$/.test(build.buildGUID)&&
    selectionReport?.restored===true&&selectionReport.before!=null&&selectionReport.before===selectionReport.after&&
    selectionReport.during!=null&&selectionReport.during===build.requestedStandaloneSubtarget&&
    selection.requestedStandaloneSubtarget===selectionReport.during&&
    selection.editorCompilationRestoreRequested===(selectionReport.before!==selectionReport.during)&&
    selection.requestedGroup==='Standalone'&&selection.selectedGroupDuringBuild==='Standalone'&&
    selection.standaloneTargetDuringBuild===build.requestedTarget&&selection.requestedTarget===build.requestedTarget&&
    build.platform===build.requestedTarget&&typeof build.platform==='string'&&
    ['development','standaloneTarget','selectedGroup'].every(key=>selection[key+'Before']!=null&&
      selection[key+'Before']===selection[key+'After']);
  const result={status:job.status,selection:selectionReport,...(verified?{verified:true}:{}),
    errors:Number.isSafeInteger(build?.totalErrors)&&build.totalErrors>=0?build.totalErrors:undefined};
  // Keep only validated source locations. Ignore raw stacks, external paths
  // and the Editor console history which can predate this Player job.
  const messages=[];
  if(job.status==='failed'){
    const entries=build?.nativeDiagnostics?.entries;
    const lines=[job.error,build?.error,...(Array.isArray(entries)?entries.slice(0,256).map(e=>e?.message):[])];
    for(const text of lines){
      if(typeof text!=='string')continue;
      for(const line of text.slice(0,16384).split(/\r?\n/,256)){
        if(line.includes('.cs(')&&messages.length<256)messages.push(line.slice(0,512));
      }
      if(messages.length>=256)break;
    }
  }
  const sites=compilerSites(root,{messages});
  db.sql('INSERT OR REPLACE INTO player_results(id,side,observed,result,sites) VALUES(?,?,?,?,?)')
    .run(id,side,Date.now(),JSON.stringify(result),JSON.stringify(sites));
}

// Only a single, registered Player operation can explain its own refresh.
// The caller checks the complete input and assembly stamps independently.
// Never infer success from a particular number of imports or compilations.
export function confirmPlayerRefresh(db,id,spec,prior,restored,from,to){
  if(!spec.playerBuild||spec.mask===3||spec.playMask||spec.casePlan||spec.watch||spec.release||
     spec.allowHost||spec.releaseHost||prior?.length!==1||restored?.length!==1||from?.length!==1||to?.length!==1)return false;
  const a=prior[0],b=restored[0],x=from[0],y=to[0];
  if(!Number.isSafeInteger(a.pid)||a.pid<=0||a.pid!==b.pid||!a.scene||a.scene!==b.scene||
     ![a,b].every(e=>e.side===a.side&&e.stable===true&&e.playing===false&&e.paused===false&&e.dirty===false)||
     ![x,y].every(e=>e.side===a.side&&e.manual===true&&e.domains>=1&&
       [e.imports,e.compilations,e.domains].every(n=>Number.isSafeInteger(n)&&n>=0))||
     y.imports<x.imports||y.compilations<x.compilations||y.domains<x.domains)return false;
  const evidence=db.playerResults(id),admission=db.playerAdmission(id);
  if(evidence?.length!==1||evidence[0].side!==a.side||!evidence[0].verified||
     admission?.nativeCalls!==1||admission.mode==='waiting')return false;
  const counts=s=>({imports:s.imports,compilations:s.compilations,domains:s.domains});
  const refresh=JSON.stringify({before:counts(x),after:counts(y)});
  return db.sql("UPDATE player_results SET result=json_set(result,'$.refresh',json(?)) WHERE id=? AND side=? "+
    "AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND mask=? AND state='running' AND requested IS NULL AND child IS NULL)")
    .run(refresh,id,a.side,id,spec.mask).changes===1;
}

function playerNotice(db,side,who,now,claims){
  const row=db.sql('SELECT j.seq,j.owner,p.observed,p.sites FROM player_results p JOIN jobs j USING(id) '+
    'WHERE p.side=? AND p.observed>? ORDER BY p.observed DESC,j.seq DESC LIMIT 1').get(side,now-lifetime);
  if(!row||row.sites==='[]')return;
  const errors=JSON.parse(row.sites).map(site=>{
    const contacts=claims?db.sql('SELECT owner FROM file_claims WHERE side=? AND name=? AND expires>? ORDER BY owner')
      .all(side,site.path.toLowerCase(),now).map(c=>c.owner):[];
    return {...site,contacts,mine:contacts.includes(who)};
  });
  return {target:'player',side,seq:row.seq,observed:row.observed,compiledByMe:row.owner===who,
    mine:errors.some(e=>e.mine),errors};
}

export function compilerNotices(db,roots,sides,who,now=Date.now()){
  const output=[],current=has(db,'compiler_notices'),claims=has(db,'file_claims');
  const legacy=['editor_compilers','compiler_times','compiler_diagnostics'].every(table=>has(db,table));
  for(const side of sides){
    const stored=current&&db.sql('SELECT j.seq,j.owner,n.observed,n.report FROM compiler_notices n '+
      'JOIN jobs j ON j.id=n.id WHERE n.side=? AND n.observed>?').get(side,now-lifetime);
    const older=legacy&&legacyResult(db,side,stored?.observed??now-lifetime);
    const row=older||stored;
    if(!row||(older?row.phase!=='failed':!row.report))continue;
    const sites=older?compilerSites(roots[side],JSON.parse(row.summary)):JSON.parse(row.report);
    if(!sites.length)continue;
    const errors=sites.map(({hash,...site})=>{
      const contacts=claims?db.sql('SELECT owner FROM file_claims WHERE side=? AND name=? AND expires>? ORDER BY owner')
        .all(side,site.path.toLowerCase(),now).map(c=>c.owner):[];
      return {...site,contacts,mine:site.write?.owner===who||contacts.includes(who)};
    });
    output.push({side,seq:row.seq,observed:row.observed,legacy:!!older,compiledByMe:row.owner===who,
      mine:errors.some(e=>e.mine),errors});
  }
  if(db.hasPlayerResults)for(const side of sides){
    const notice=playerNotice(db,side,who,now,claims);
    if(notice)output.push(notice);
  }
  return output;
}
