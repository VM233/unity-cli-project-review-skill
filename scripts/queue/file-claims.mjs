// Local coordination only. File notices are not Editor tickets, locks,
// proof of authorship, or authority to write, stage or discard a file.
import fs from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {createHash,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {protectedWorktree,readManifest} from './verification-inputs.mjs';
import {sourceDigest} from './source-patch.mjs';
import {observeShares,saveShares,sharedReview} from './shared-files.mjs';
import {checkTaskTag} from './task-tag.mjs';
import {releaseContacts,releaseInbox,requestRelease} from './claim-requests.mjs';
import {planTool,toolActivity} from './tool-activity.mjs';

const lifetime=24*60*60*1000;
const asset=relative=>relative.replace(/\.meta$/i,'');
const key=relative=>asset(relative).toLowerCase();
const columns='side,path,owner,tag,seq,expires';
const current=(db,side,relative,now)=>db.sql('SELECT '+columns+' FROM file_claims '+
  'WHERE side=? AND name=? AND expires>? ORDER BY owner').all(side,key(relative),now);
const identify=who=>row=>({...row,mine:row.owner===who,...(directPath(row.path)?{route:'direct'}:{})});

// The queue tracks Unity inputs under Assets, Packages and ProjectSettings.
// Outside those trees, a working edit needs neither a ticket nor a contact.
// A running script or build still validates its own inputs independently.
const rootDocument=file=>/^[^/]+\.(?:mdx?|markdown|rst|txt)$/i.test(file);
export const directPath=file=>typeof file==='string'&&(/^(Docs|Tools)\//i.test(file)||rootDocument(file));
export function directEdit(roots,side,file){
  // Only describe an ordinary project path as direct. A junction or hard
  // link could refer to an imported file under a different name.
  let target=roots[side];
  const parts=file.split('/');
  for(const [index,part] of parts.entries()){
    target=path.join(target,part);
    const stat=fs.lstatSync(target,{throwIfNoEntry:false});
    if(!stat)break;
    if(stat.isSymbolicLink()||(index===parts.length-1?!stat.isFile()||stat.nlink!==1:!stat.isDirectory()))
      throw Error('Verify the actual target before editing a linked or non-file path: '+side+'/'+file);
  }
  return {side,path:file,route:'direct',editorTicket:false,registration:false,approval:false};
}

// Return argument arrays, not shell commands. A conflict alone cannot
// identify independent lines or authorize a shared write.
function sectionOptions(conflicts,tag,metadata){
  const byFile=new Map();
  for(const {side,path:file,reason} of conflicts){
    if((reason&&reason!=='other-owner')||metadata.has(key(file)))continue;
    byFile.set(slot(side,file),{side,path:file,waitForRelease:['files','wait',side,file],
      preview:['files','lines',side,file,'<lines>'],
      request:['files','claim',side,'--tag',tag??'<task>','--lines','<lines>',file]});
  }
  const paired=[];
  const seen=new Set();
  for(const {path:file} of byFile.values()){
    if(seen.has(file))paired.push({path:file,preview:['files','lines','both',file,'<lines>'],
      request:['files','claim','both','--tag',tag??'<task>','--lines','<lines>',file]});
    seen.add(file);
  }
  return byFile.size?{sectionOptions:[...byFile.values()],...(paired.length?{pairedOptions:paired}:{})}:{};
}

export function pathsFor(input){
  if(!Array.isArray(input)||!input.length||input.length>512)throw Error('Specify 1 to 512 project-relative file paths.');
  const files=new Map();
  for(const file of input){
    if(typeof file!=='string'||!file.isWellFormed()||file.length>512||
      (!/^(Assets|Packages|ProjectSettings)\//.test(file)&&!directPath(file))||
      asset(file).split('/').some(part=>!part||/^[. ]|[. ~]$|[\\:*?"<>|\x00-\x1f]/.test(part)||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part))||/\.meta\.meta$/i.test(file))
      throw Error('Use a root document or exact forward-slash file paths under Assets, Packages, ProjectSettings, Tools or Docs.');
    if(!files.has(key(file)))files.set(key(file),asset(file));
  }
  return [...files.values()];
}

export function fileSelection(supplied){
  const paths=pathsFor(supplied);
  const metadata=new Set(supplied.filter(file=>/\.meta$/i.test(file)).map(key));
  for(const file of supplied)if(!/\.meta$/i.test(file))metadata.delete(key(file));
  return {paths,metadata};
}

function put(db,who,side,relative,now,tag=null,seq=null){
  db.sql('INSERT INTO file_claims(side,name,path,owner,tag,seq,expires) VALUES(?,?,?,?,?,?,?) '+
    'ON CONFLICT(side,name,owner) DO UPDATE SET path=excluded.path,expires=excluded.expires,'+
    'tag=coalesce(excluded.tag,tag),seq=coalesce(excluded.seq,seq)')
    .run(side,key(relative),asset(relative),who,tag,seq,now+lifetime);
}

export const sectionContacts=(db,side,name,who,now)=>db.sql('SELECT owner,tag,seq,expires FROM file_claims '+
  'WHERE side=? AND name=? AND owner<>? AND expires>? ORDER BY owner').all(side,name,who,now);

export function registrationKeys(db,item,create){
  return item.owners.map(({owner})=>{
    const args=[item.side,key(item.path),owner];
    if(create)db.sql('INSERT OR IGNORE INTO section_registrations VALUES(?,?,?,?)').run(...args,randomUUID());
    return db.sql('SELECT identity FROM section_registrations WHERE side=? AND name=? AND owner=?').get(...args)?.identity;
  });
}

export function sectionOwnersMatch(db,item,now){
  const proof=item.approval??item.pendingProof;
  const active=sectionContacts(db,item.side,key(item.path),item.requester,now);
  return JSON.stringify(active)===JSON.stringify(item.owners)&&(!proof||
    !!db.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='section_registrations'").get()&&
    JSON.stringify(registrationKeys(db,item,false))===JSON.stringify(proof.contacts));
}

// A reviewed section identifies particular lines of this exact worktree
// version. Reporting it confers neither a file claim nor publication rights.
class DeclarationConflict extends Error {}
function reportSection(db,job,side,file,hash,at){
  const row=db.sql('SELECT id,body FROM file_sections WHERE side=? AND name=? AND requester=? AND expires>?')
    .get(side,key(file),job.owner,at);
  if(!row)return;
  const item=JSON.parse(row.body);
  if(item.route!=='split')return;
  if(['accepted','reviewed'].includes(item.state)&&!sectionContacts(db,side,key(file),job.owner,at).length)
    throw new DeclarationConflict('Original owner released '+file+'. Use files recheck '+row.id+
      ' before reporting. A whole-file claim leaves the split open. Check closeReleased or verify the full diff and use files adopt only on a matching preview.');
  if(item.state!=='reviewed')
    throw new DeclarationConflict('Complete approvals and files review '+row.id+' before reporting this section of '+file+'.');
  if(!item.binding||!item.approval?.lines||!item.expected||item.path!==file||item.version!==hash||
     !item.owners.length||!item.owners.every(o=>item.accepted.includes(o.owner))||!sectionOwnersMatch(db,item,at))
    throw new DeclarationConflict('Section or owners changed for '+file+'. Check files recheck '+row.id+' before reporting.');
  const ranges=item.mapping.flatMap(m=>item.anchored?
    (m.insert?[[m.after+1,m.after+m.insert]]:[]):[[m.line,m.line]]);
  return {ranges,receipt:{side,path:file,section:row.id,selection:item.selection,expires:item.expires}};
}

function receipt(db,job,side,relative,hash,basis){
  db.sql('INSERT OR REPLACE INTO source_receipts(side,path,id,hash,basis) VALUES(?,?,?,?,?)')
    .run(side,relative,job.id,hash,basis);
}

// Called in the publication receipt transaction, after a verified write.
// Never infer the writer of a pre-existing diff or of a verification input.
export function recordPublication(db,job,files){
  const now=Date.now();
  db.sql('DELETE FROM file_claims WHERE expires<=?').run(now);
  for(const {side,relative,published} of files){
    put(db,job.owner,side,relative,now,null,job.seq);
    if(published&&/\.cs$/i.test(relative))receipt(db,job,side,relative,published,'readback');
  }
}

// An advisory sample after a real release. Never keep a claim, a transaction
// or an Editor waiting for Git. Old workers and unreadable repos may leave
// no sample. Adoption always makes a fresh observation of both objects.
async function noteReleased(db,roots,who,changed,observe,now){
  if(!changed.length)return;
  const names=new Set(changed.map(t=>slot(t.side,t.path))),at=now();
  const targets=[];
  for(const {id,body,side,name} of db.sql(`SELECT id,body,side,name FROM file_sections
    WHERE expires>? AND requester<>? AND json_extract(body,'$.state') IN ('accepted','reviewed')`).all(at,who)){
    if(!names.has(slot(side,name)))continue;
    const item=JSON.parse(body);
    if(item.route!=='split'||item.owners.length!==1||item.owners[0].owner!==who||
       !item.accepted.includes(who)||directPath(item.path)||sectionContacts(db,side,name,item.requester,at).length)continue;
    targets.push({id,side,path:item.path,body});
  }
  if(!targets.length)return;
  const samples=await observe(roots,targets,repository);
  for(const target of targets){
    const snapshot=samples.get(target),file=snapshot?.entries?.[0];
    if(!file||!snapshot.head)continue;
    db.sql(`INSERT OR REPLACE INTO section_releases(section,observed,head,blob,staged)
      SELECT id,?,?,?,? FROM file_sections WHERE id=? AND body=? AND expires>?`)
      .run(at,snapshot.head,file.blob,file.staged,target.id,target.body,now());
  }
}

// Called only after the independent claim has been confirmed and the old
// request is still live. Retain any existing first observation or share.
export function claimReleased(db,item,at,baseline){
  const {side,path:file,requester:who,tag}=item;
  const [prior]=current(db,side,file,at);
  if(prior){
    if(prior.owner!==who||prior.path!==file)throw Error('File owner changed during adoption.');
    return prior.expires;
  }
  db.sql('DELETE FROM file_claims WHERE side=? AND name=? AND owner=? AND expires<=?').run(side,key(file),who,at);
  put(db,who,side,file,at,tag);
  db.sql('INSERT INTO claim_baselines VALUES(?,?,?,?,?)').run(side,key(file),who,at,JSON.stringify(baseline));
  return at+lifetime;
}

// A direct write can only be self-reported, even if its bytes match. No
// file reads inside the transaction. A finish or checkpoint wins the race.
function written(db,roots,who,id,sides,paths,now,independent){
  function held(){
    const row=db.mine(id,who);
    if(row.state!=='held'||!['write','edit','migration'].includes(row.kind)||
       sides.some(side=>!(row.mask&(1<<Object.keys(roots).indexOf(side)))))
      throw Error('Register written sources on your own held ticket for these Editors.');
    return {...row,since:db.sql('SELECT since FROM edit_holds WHERE id=?').get(id)?.since};
  }
  const job=held(),budget={remaining:16*1024*1024};
  const sampled=paths.map(path=>sides.map(side=>({side,path,hash:sourceDigest(roots[side],path,budget)})));
  return db.transaction(()=>{
    if(held().since!==job.since)throw Error('The original edit interval ended. Recheck the files.');
    const at=now(),changed=[],sections=[],conflicts=[];
    for(const group of sampled){
      // Check both copies of a logical path before recording either. Only
      // declaration conflicts can be separated. A broken read, lost ticket
      // or storage error still fails the whole operation.
      const rejected=[];
      for(const file of group){
        const {side,path,hash}=file;
        try{
          file.part=reportSection(db,job,side,path,hash,at);
          if(file.part)continue;
          const owners=current(db,side,path,at);
          if(owners.length&&!owners.some(o=>o.owner===who))
            throw new DeclarationConflict('Check file declarations before reporting '+path+
              '. Complete files review for an approved split or use files share only for agreed whole-file collaboration.');
        }catch(error){
          if(!(error instanceof DeclarationConflict))throw error;
          if(!independent)throw Error(error.message+' For unrelated paths use files written <id> <scope> --independent <sources...>.');
          rejected.push({side,path,reason:error.message,skippedSides:sides});
        }
      }
      if(rejected.length){conflicts.push(...rejected);continue;}
      for(const {side,path,hash,part} of group){
        if(part){
          db.sql('INSERT OR REPLACE INTO section_receipts(section,id,hash,ranges) VALUES(?,?,?,?)')
            .run(part.receipt.section,job.id,hash,JSON.stringify(part.ranges));
          sections.push(part.receipt);
        }else{
          receipt(db,job,side,path,hash,'self-reported');
          put(db,who,side,path,at);
          changed.push({side,path});
        }
      }
    }
    return {owner:who,action:'written',seq:job.seq,changed,...(sections.length?{writtenSections:sections}:{}),
      ...(independent?{conflicts}:{}),...(changed.length?{expires:at+lifetime}:{})};
  });
}

// Only join a public registration to its own owner's waiting verification.
// Never publish other manifest paths or use these observations as write permits.
export function claimRisks(db,claims,{roots,testId,sites=[]}={}){
  const contacts=new Map(),byPath=new Map();
  for(const {side,path,owner,tag} of claims){
    if(directPath(path))continue;
    const name=slot(side,path),contact={side,path,owner,tag};
    contacts.set(owner+'\0'+name,contact);
    if(!byPath.has(name))byPath.set(name,[]);
    byPath.get(name).push(contact);
  }
  if(!contacts.size)return;
  for(const {side,path,line} of sites)for(const contact of byPath.get(slot(side,path))??[]){
    const lines=contact.compilerLines??=[];
    if(lines.length<8&&!lines.includes(line))lines.push(line);
  }
  const compare=roots&&protectedWorktree(roots);
  // Finish the database read before any filesystem I/O. Select active
  // jobs only, including a test that queued after the writer requested entry.
  const pending=db.sql(`SELECT j.seq,j.owner,p.guard FROM jobs j JOIN verification_policies p ON p.id=j.id
    WHERE j.finished IS NULL AND j.started IS NULL AND p.guard IS NOT NULL
      AND (? IS NULL OR j.id=?) ORDER BY j.seq`).all(testId??null,testId??null);
  const rank={changed:0,unverified:1,unchecked:2,same:3};
  for(const {seq,owner,guard} of pending){
    for(const entry of JSON.parse(guard).files){
      const contact=contacts.get(owner+'\0'+slot(entry.side,entry.path));
      if(!contact)continue;
      const tests=contact.tests??=[],worktree=compare?compare(entry):'unchecked';
      // A separate .meta veto and its asset share a single registration.
      if(tests.at(-1)?.seq!==seq)tests.push({seq,worktree});
      else if(rank[worktree]<rank[tests.at(-1).worktree])tests.at(-1).worktree=worktree;
    }
  }
  const files=[...contacts.values()].filter(c=>c.tests||c.compilerLines);
  if(!files.length)return;
  const priority=c=>c.tests?.some(t=>t.worktree==='changed')?0:c.compilerLines?1:
    c.tests.some(t=>t.worktree==='unverified')?2:3;
  files.sort((a,b)=>priority(a)-priority(b));
  return {count:files.length,files:files.slice(0,128),omitted:Math.max(0,files.length-128)};
}

export function fileNotice(db,who,sides,{roots,testId,sites,exclusive=false}={}){
  const now=Date.now();
  const claims=sides.flatMap(side=>db.sql('SELECT '+columns+' FROM file_claims WHERE side=? AND owner'+
    (testId?'=':'<>')+'? AND expires>? ORDER BY name,owner').all(side,who,now)).filter(c=>!directPath(c.path));
  if(!claims.length)return;
  const risks=claimRisks(db,claims,{roots,testId,sites});
  if(testId)return risks?{risks,inspect:'files check'}:undefined;
  const notice={others:claims.length,inspect:'files'};
  if(risks)notice.risks=risks;
  if(exclusive){
    const paths=[...new Set(claims.map(c=>c.side+'/'+c.path))];
    notice.registered=paths.slice(0,128);
    if(paths.length>128)notice.omitted=paths.length-128;
  }
  return notice;
}

export function patchConflicts(db,who,files,now=Date.now()){
  return files.flatMap(({side,relative})=>current(db,side,relative,now).filter(c=>c.owner!==who));
}

function checkReservation(db,side,relative){
  const active=db.activeTarget(side,key(relative));
  if(active)throw Error('File in use by #'+active.seq+'. Finish that batch before changing ownership of '+relative);
}

function register(db,who,action,sides,files,tag,now,shared,samples,observed){
  return db.transaction(()=>{
    db.sql('DELETE FROM file_claims WHERE expires<=?').run(now);
    const conflicts=[],changed=[];
    for(const relative of files){
      // A paired declaration is one decision for the two checkouts of
      // this file. A conflict does not exclude unrelated files in the batch.
      if(action==='claim'){
        const others=sides.flatMap(side=>current(db,side,relative,now).filter(c=>c.owner!==who));
        if(others.length){conflicts.push(...others);continue;}
      }
      for(const side of sides){
        if(action!=='claim'||!current(db,side,relative,now).some(c=>c.owner===who))checkReservation(db,side,relative);
        if(action==='release'){
          if(!db.sql('DELETE FROM file_claims WHERE side=? AND name=? AND owner=?')
            .run(side,key(relative),who).changes)continue;
        }else{
          const first=!current(db,side,relative,now).some(c=>c.owner===who);
          put(db,who,side,relative,now,tag);
          // Never backdate a renewal of an older claim or overwrite a
          // first observation after another writer has edited the file.
          if(first)db.sql('INSERT INTO claim_baselines VALUES(?,?,?,?,?)')
            .run(side,key(relative),who,observed,JSON.stringify(samples.get(slot(side,relative))));
        }
        changed.push({side,path:relative});
      }
    }
    const receipt=shared?{sharedBases:saveShares(db,shared.targets,shared.snapshots,who,now)}:{};
    return {owner:who,action,changed,conflicts,...receipt,...(action==='release'?{}:{expires:now+lifetime})};
  });
}

// Match the innermost repository. A parent gitlink cannot tell which
// file in a submodule was staged, removed or edited. Never follow links.
export function repository(root,relative,metaOnly=false){
  const stat=file=>fs.lstatSync(file,{throwIfNoEntry:false});
  let dir=root,repo;
  for(const part of [...relative.split('/').slice(0,-1),null]){
    const marker=stat(path.join(dir,'.git'));
    if(marker){
      if(!marker.isDirectory()&&!marker.isFile())return;
      repo=dir;
    }
    if(!part)break;
    dir=path.join(dir,part);
    const node=stat(dir);
    if(!node)break;
    if(!node.isDirectory()||node.isSymbolicLink())return;
  }
  for(const suffix of ['', '.meta']){
    const entry=stat(path.join(root,relative+suffix));
    if(!entry)continue;
    if(entry.isSymbolicLink()||!entry.isFile()&&!(metaOnly&&!suffix&&entry.isDirectory()))return;
  }
  return repo;
}

export async function gitState(root,files,run=promisify(execFile),metadata=new Set()){
  const groups=new Map(),result=new Map();
  for(const file of files){
    result.set(file,{git:'unknown'});
    let repo,metaOnly;
    try{
      // Unity directory sidecars belong to the parent repository. Never
      // expand their directory into all descendants, including on deletion.
      metaOnly=metadata.has(key(file))&&!fs.lstatSync(path.join(root,file),{throwIfNoEntry:false})?.isFile();
      repo=repository(root,file,metaOnly);
    }catch{continue;}
    if(!repo)continue;
    if(!groups.has(repo))groups.set(repo,[]);
    const relative=path.relative(repo,path.join(root,file)).split(path.sep).join('/');
    groups.get(repo).push({file,relative,metaOnly});
  }
  for(const [cwd,items] of groups){
    // Keep literal pathspecs below Windows' command-line limit. A failed
    // or malformed read stays unknown, not clean. No Git operation in SQL.
    for(let i=0;i<items.length;){
      const batch=new Map();
      let size=0;
      while(i<items.length&&(!batch.size||size+2*items[i].relative.length+16<=26000)){
        const {file,relative,metaOnly}=items[i++];
        batch.set(key(relative),{file,relative,metaOnly,changes:[]});
        size+=2*relative.length+16;
      }
      try{
        const {stdout}=await run('git',['--no-optional-locks','--literal-pathspecs','-c','core.fsmonitor=false',
          'status','--porcelain=v1','-z','--no-renames','--untracked-files=all','--ignored=matching','--ignore-submodules=all',
          '--',...[...batch.values()].flatMap(({relative,metaOnly})=>metaOnly?[relative+'.meta']:[relative,relative+'.meta'])],
          {cwd,windowsHide:true,timeout:10000,maxBuffer:1024*1024,
            env:{...process.env,GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'}});
        if(stdout&&!stdout.endsWith('\0'))continue;
        for(const row of stdout.split('\0')){
          if(!row)continue;
          if(row.length<4||row[2]!==' ')throw Error('Incomplete status.');
          const relative=row.slice(3),item=batch.get(key(relative));
          if(!item||item.metaOnly&&!/\.meta$/i.test(relative))throw Error('Unexpected status path.');
          item.changes.push({path:item.file+(/\.meta$/i.test(relative)?'.meta':''),xy:row.slice(0,2)});
        }
        for(const {file,changes} of batch.values())
          result.set(file,{git:changes.length?'changed':'clean',changes});
      }catch{/* No reliable Git observation for this batch. */}
    }
  }
  return result;
}

// A green status is only a suggestion. The owner must explicitly confirm
// the exact clean set for a finished tag. Never include shared files, live
// requests or just one half of a pair whose peer is still being edited.
function releaseGroups(who,sides,active,clean){
  const scope=sides.length===2?'both':sides[0];
  const indexes=new Map(clean.map((c,i)=>[slot(c.side,c.path),i]));
  const keep=new Set(),groups=new Map();
  for(const row of active){
    const {side,path,tag,shared,sections,shareHistory}=row;
    if(!tag||shared||sections||shareHistory||!indexes.has(slot(side,path)))keep.add(tag+'\0'+key(path));
    if(!tag)continue;
    if(!groups.has(tag))groups.set(tag,[]);
    groups.get(tag).push(row);
  }
  const result=[];
  for(const [tag,rows] of groups){
    const targets=rows.filter(row=>!keep.has(tag+'\0'+key(row.path)));
    if(!targets.length)continue;
    const entries=targets.map(row=>indexes.get(slot(row.side,row.path)));
    const digest=createHash('sha256').update(JSON.stringify([who,scope,tag,rows,targets.map(t=>t.entry)])).digest('hex');
    result.push({tag,entries,digest,command:['files','release-clean',scope,'--tag',tag,digest,'--verified']});
  }
  return result;
}

async function releaseClean(db,roots,who,sides,args,run){
  const [option,tag,digest,confirmed]=args;
  if(args.length!==4||option!=='--tag'||!tag||!/^[a-f0-9]{64}$/.test(digest)||confirmed!=='--verified')
    throw Error('Review files retained first. Confirm delivery and use the exact releaseGroups command.');
  if(process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
    throw Error('Release claims from the owning conversation.');
  const changed=()=>{throw Error('Clean selection or registrations changed. Recheck files retained before release.');};
  const review=await retainedClaims(db,roots,who,sides,run,tag);
  const select=groups=>groups?.find(g=>g.tag===tag&&g.digest===digest);
  if(!select(review.releaseGroups))changed();
  return db.transaction(()=>{
    const active=retainedRows(db,who,sides,tag);
    const group=select(releaseGroups(who,sides,active,review.clean));
    if(!group)changed();
    const released=group.entries.map(i=>{
      const {side,path}=review.clean[i];
      checkReservation(db,side,path);
      if(db.sql('DELETE FROM file_claims WHERE owner=? AND side=? AND name=? AND tag=?')
        .run(who,side,key(path),tag).changes!==1)changed();
      return {side,path};
    });
    return {owner:who,action:'release-clean',tag,changed:released,conflicts:[]};
  });
}

function retainedRows(db,who,sides,tag){
  const at=Date.now();
  return db.sql(`SELECT c.rowid AS entry,c.side,c.path,c.tag,c.seq,c.expires,
      b.observed,json_extract(b.baseline,'$.metaOnly') AS metaOnly,
      EXISTS(SELECT 1 FROM file_shares h WHERE h.owner=c.owner AND h.side=c.side AND h.name=c.name) AS shareHistory,
      EXISTS(SELECT 1 FROM file_claims other WHERE other.side=c.side AND other.name=c.name
        AND other.owner<>c.owner AND other.expires>?) AS shared,
      (SELECT COUNT(*) FROM file_sections s WHERE s.side=c.side AND s.name=c.name AND s.expires>?) AS sections
    FROM file_claims c LEFT JOIN claim_baselines b USING(side,name,owner)
    WHERE c.owner=? AND c.expires>? ORDER BY c.side,c.name`).all(at,at,who,at)
    .filter(row=>sides.includes(row.side)&&!directPath(row.path)&&(tag===undefined||row.tag===tag));
}

// A publication lock has already been returned when this runs. Only
// compare the caller's live registrations, with no database snapshot or
// Git reservation held across a status read. A clean path can still have
// an outstanding collaboration or work which has not started.
export async function retainedClaims(store,roots,who,sides,run,tagFilter){
  const claims=()=>{
    const query=db=>retainedRows(db,who,sides,tagFilter);
    return store.snapshot?store.snapshot(query):query(store);
  };
  const before=claims(),measured=new Map();
  if(before.length)await Promise.all(sides.map(async side=>{
    const items=before.filter(row=>row.side===side);
    if(!items.length)return;
    const meta=new Set(items.filter(row=>row.metaOnly).map(row=>key(row.path)));
    const states=await gitState(roots[side],items.map(row=>row.path),run,meta);
    for(const item of items)measured.set(item.entry,{item,state:states.get(item.path)});
  }));
  const active=before.length?claims():before,clean=[];
  let changed=0,unconfirmed=0;
  for(const row of active){
    const {side,path:file,tag,seq,expires,shared,sections}=row;
    const sample=measured.get(row.entry);
    if(!sample||['side','path','tag','seq','expires','observed','metaOnly'].some(k=>sample.item[k]!==row[k])||
       sample.state?.git==='unknown'){unconfirmed++;continue;}
    if(sample.state?.git!=='clean'){changed++;continue;}
    clean.push({side,path:file,tag,seq,expires,...(shared?{shared:true}:{}),...(sections?{sections}:{}),
      inspect:['files','check',side,file+(row.metaOnly?'.meta':'')]});
  }
  const handoffs=[];
  if(clean.some(c=>c.sections===1&&!c.shared)){
    const candidates=db=>{
      const at=Date.now(),groups=new Map();
      for(const {side,path,sections,shared} of clean){
        if(shared||sections!==1)continue;
        const rows=db.sql('SELECT body FROM file_sections WHERE side=? AND name=? AND expires>?').all(side,key(path),at);
        if(rows.length!==1)continue;
        const item=JSON.parse(rows[0].body);
        if(item.state!=='accepted'||item.route!=='split'||item.existing||item.path!==path||!item.binding||
           item.owners.length!==1||item.owners[0].owner!==who||item.accepted[0]!==who||
           !item.pendingProof?.contacts?.[0]||!sectionOwnersMatch(db,item,at)||
           sectionContacts(db,side,key(path),who,at).length)continue;
        const {requester,tag}=item,k=JSON.stringify([requester,path,tag]);
        if(!groups.has(k))groups.set(k,{requester,path,tag,roles:[],command:['files','handoff']});
        const group=groups.get(k);
        group.roles.push(side);
        group.command.push(item.id);
      }
      return [...groups.values()];
    };
    handoffs.push(...(store.snapshot?store.snapshot(candidates):candidates(store)));
  }
  const groups=releaseGroups(who,sides,active,clean);
  // Include acknowledged requests here too. Publication may have been the
  // promised handoff point. These hints do not participate in release proofs.
  const inbox=db=>releaseInbox(db,who,Date.now(),true);
  const requests=clean.length?(store.snapshot?store.snapshot(inbox):inbox(store)):[];
  const releasedWanted=requests.filter(r=>clean.some(c=>c.side===r.side&&c.path===r.path));
  return {active:active.length,changed,unconfirmed,clean,
    ...(releasedWanted.length?{releaseRequests:releasedWanted}:{}),...(handoffs.length?{handoffs}:{}),
    ...(groups.length?{releaseGroups:groups}:{})};
}

// A clean checkout is not a delivery receipt. Large automatic reports
// point to a fresh tag-specific review. Never return a release command
// without its complete, numbered selection.
export function releaseSummary(review,scope){
  if(!review.clean||review.clean.length<=8)return review;
  const groups=new Map(),requested=new Set(review.releaseRequests?.map(r=>slot(r.side,r.path)));
  for(const c of review.clean){
    const tag=c.tag??null;
    if(!groups.has(tag))groups.set(tag,{tag,clean:0,withWriteTicket:0,requested:0,sharedOrSection:0,
      inspect:['files','retained',scope,...(tag?['--tag',tag]:[])]});
    const row=groups.get(tag);
    row.clean++;
    if(c.seq!=null)row.withWriteTicket++;
    if(c.shared||c.sections)row.sharedOrSection++;
    if(requested.has(slot(c.side,c.path)))row.requested++;
  }
  const tags=[...groups.values()].sort((a,b)=>b.requested-a.requested||b.clean-a.clean);
  return {active:review.active,changed:review.changed,unconfirmed:review.unconfirmed,
    cleanCount:review.clean.length,requested:requested.size,handoffsToCheck:review.handoffs?.length??0,
    tasks:tags.slice(0,6),omittedTasks:Math.max(0,tags.length-6),inspect:['files','retained',scope]};
}

// A claim records contact information. Even the sole claimant cannot
// infer who wrote an existing difference. Keep only bounded observations.
const document=file=>/^Docs\/|\.mdx?$/i.test(file)||rootDocument(file);
const slot=(side,file)=>side+'\0'+key(file);
const lookupBase=(db,side,file,who)=>db.sql(
  'SELECT observed,baseline FROM claim_baselines WHERE side=? AND name=? AND owner=?').get(side,key(file),who);

async function sampleChanges(roots,targets,run,observe,states){
  if(!states){
    const sides=[...new Set(targets.map(t=>t.side))];
    const groups=await Promise.all(sides.map(async side=>{
      const items=targets.filter(t=>t.side===side);
      const meta=new Set(items.filter(t=>t.metaOnly).map(t=>key(t.path)));
      return [side,await gitState(roots[side],items.map(t=>t.path),run,meta)];
    }));
    states=new Map(groups);
  }
  const state=t=>states.get(t.side).get(t.path);
  const dirty=targets.filter(t=>state(t).changes?.some(c=>c.xy!=='!!'));
  const observed=dirty.length?await observe(roots,dirty,repository,'claim'):new Map();
  const samples=new Map();
  for(const item of targets){
    const {side,path:file,metaOnly}=item,{git,changes}=state(item);
    const snap=observed.get(item);
    const entries=(changes??[]).map(({path,xy})=>{
      const entry=snap?.entries.find(e=>(snap.repo==='.'?e.name:snap.repo+'/'+e.name)===path);
      if(!entry||entry.unavailable||xy==='!!')return {path,xy,unavailable:true};
      const {blob,staged,working,vsHead,vsIndex}=entry;
      return {path,xy,blob,staged,working,vsHead,...(blob!==staged?{vsIndex}:{})};
    });
    samples.set(slot(side,file),{git,metaOnly,entries});
  }
  return samples;
}

function claimContext(db,who,side,file,at){
  const claims=current(db,side,file,at);
  const contact=claims.find(c=>c.owner===who)??(claims.length===1?claims[0]:undefined);
  return {claims,contact,row:contact&&lookupBase(db,side,file,contact.owner)};
}
function observations(db,who,targets,live,at,contacts){
  const notes=[];
  for(const {side,path:file} of targets){
    const {claims,contact,row}=contacts?.get(slot(side,file))??claimContext(db,who,side,file,at);
    const prior=row&&JSON.parse(row.baseline),now=live.get(slot(side,file));
    const doc=document(file);
    if(now.git==='unknown'&&(doc||prior?.git==='changed')){
      notes.push({side,path:file,reason:'change-review-unavailable',authorship:'unknown'});
      continue;
    }
    for(const entry of now.entries){
      const before=prior?.entries.find(c=>c.path===entry.path);
      const reason=before?'pre-existing-change':contact&&(!prior||prior.git==='unknown')?'unknown-at-claim':
        doc?'document-diff':!claims.length?'unclaimed-change':null;
      if(!reason)continue;
      const changedSinceClaim=prior?.git==='clean'?true:
        before&&before.working!==undefined&&entry.working!==undefined?before.working!==entry.working:undefined;
      notes.push({side,path:entry.path,reason,document:doc,authorship:'unknown',claimOwner:contact?.owner,
        observed:row?.observed,changedSinceClaim,atClaim:before&&{xy:before.xy,vsHead:before.vsHead,
          vsIndex:before.vsIndex,unavailable:before.unavailable},
        xy:entry.xy,vsHead:entry.vsHead,vsIndex:entry.vsIndex,unavailable:entry.unavailable});
    }
  }
  return notes.length?{changeReview:notes}:{};
}

function watched(db,who,sides,files,at){
  return db.sql('SELECT c.side,c.path,b.baseline FROM file_claims c LEFT JOIN claim_baselines b USING(side,name,owner) '+
    'WHERE c.owner=? AND c.expires>? ORDER BY c.side,c.name').all(who,at)
    .filter(c=>(!sides||sides.includes(c.side))&&(!files||files.some(f=>c.side===f.side&&key(c.path)===key(f.path))))
    .flatMap(({side,path,baseline})=>{
      const saved=baseline&&JSON.parse(baseline);
      return document(path)||saved?.git==='changed'?[{side,path,metaOnly:saved?.metaOnly}]:[];
    });
}

export function hasReviewFiles(db,who,sides){
  return db.sql('SELECT 1 FROM file_shares WHERE owner=? LIMIT 1').get(who)||
    watched(db,who,sides,undefined,Date.now()).length>0;
}

export async function sharedNotices(db,roots,who,options={}){
  const {files,sides,run,now=Date.now,observe=observeShares,skipClaims}=options;
  const at=now(),targets=skipClaims?[]:watched(db,who,sides,files,at);
  // Release removes the contact and its first observation immediately.
  // Snapshot those facts before awaiting any potentially slow Git reader.
  const contacts=options.releasing?new Map(targets.map(({side,path:file})=>
    [slot(side,file),claimContext(db,who,side,file,at)])):undefined;
  const [notes,live]=await Promise.all([sharedReview(db,roots,who,repository,options),
    targets.length?sampleChanges(roots,targets,run,observe):undefined]);
  return {...(notes.length?{sharedReview:notes}:{}),...(live?observations(db,who,targets,live,now(),contacts):{})};
}

export async function fileCommand(db,roots,who,[action='list',scope,...args],
  {input=process.stdin,run,now=Date.now,observe=observeShares}={}){
  if(action==='list'&&!scope){
    const claims=db.sql('SELECT '+columns+' FROM file_claims WHERE expires>? ORDER BY side,name,owner').all(now());
    return {owner:who,claims:claims.map(identify(who)),...await sharedNotices(db,roots,who,{now,observe,run})};
  }
  if(action==='plan'){
    const file=args.shift();
    if(!Object.hasOwn(roots,scope)||!/^Tools\//i.test(file)||pathsFor([file])[0]!==file)
      throw Error('Select one role and a project-relative Tools file.');
    return planTool(db,roots,who,directEdit(roots,scope,file),args,now);
  }
  if(action==='request-release'){
    const [file,...options]=args;
    if(!Object.hasOwn(roots,scope)||pathsFor([file])[0]!==file||directPath(file)||
       process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
      throw Error('Request a registered Unity input outside Editor jobs using files check.');
    return requestRelease(db,who,scope,file,options,now);
  }
  const ticket=action==='written'?scope:undefined;
  if(action==='written')scope=args.shift();
  const independent=action==='written'&&args[0]==='--independent';
  if(independent)args.shift();
  const sides=scope==='both'&&Object.keys(roots).length===2?Object.keys(roots):
    scope&&Object.hasOwn(roots,scope)?[scope]:[];
  if(sides.length&&action==='release-clean')return releaseClean(db,roots,who,sides,args,run);
  if(!sides.length||!['check','claim','share','release','written'].includes(action))
    throw Error('Use files [check|claim|share|release <scope> <path...|->] or files written <held id> <scope> <sources...|->.');
  let tag;
  if(['claim','share'].includes(action)&&args[0]==='--tag'){
    args.shift();
    tag=args.shift();
    checkTaskTag(tag);
  }
  const supplied=args.length===1&&args[0]==='-'?await readManifest(input,'files'):args;
  const {paths:all,metadata}=fileSelection(supplied);
  const direct=action==='release'||action==='written'?[]:sides.flatMap(side=>
    all.filter(directPath).map(file=>directEdit(roots,side,file)));
  const advisory=direct.length?{direct}:{};
  const declaring=action==='claim'||action==='share';
  const paths=declaring?all.filter(file=>!directPath(file)):all;
  if(declaring&&!paths.length)return {owner:who,action,changed:[],conflicts:[],...advisory};
  const targets=sides.flatMap(side=>paths.map(path=>({side,path,metaOnly:metadata.has(key(path))})));
  const notices=()=>sharedNotices(db,roots,who,{now,observe,run,files:targets,skipClaims:action==='check',releasing:action==='release'});
  if(action!=='check'){
    if(process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
      throw Error('Manage file declarations from the owning conversation.');
    if(action==='written'){
      if(supplied.some(p=>!/^Assets\/.+\.cs$/i.test(p)))throw Error('Report only written Assets C# sources.');
      return written(db,roots,who,ticket,sides,paths,now,independent);
    }
    // Read before the transaction. A slow Git reader cannot hold an Editor,
    // a publication lock or a claim on behalf of this request.
    if(action==='release'){
      const report=notices();
      const result=register(db,who,action,sides,paths,tag,now());
      const hint=noteReleased(db,roots,who,result.changed,observe,now)
        .catch(()=>({sectionObservation:'unavailable'}));
      const [notes,warning]=await Promise.all([report,hint]);
      return {...result,...notes,...warning};
    }
    const observed=now();
    const [samples,snapshots]=await Promise.all([sampleChanges(roots,targets,run,observe),
      action==='share'?observe(roots,targets,repository):undefined]);
    const at=now(),shared=snapshots?{targets,snapshots}:undefined;
    const newTask=tag&&action==='claim'&&!db.sql(
      'SELECT 1 FROM file_claims WHERE owner=? AND tag=? AND expires>? LIMIT 1').get(who,tag,at);
    const result=register(db,who,action,sides,paths,tag,at,shared,samples,observed);
    // Remind a returning owner once when registering a different task.
    // A local count is enough. Never invoke Git for unrelated paths here.
    const otherTasks=newTask&&result.changed.length&&db.sql(
      'SELECT count(DISTINCT tag) AS n FROM file_claims WHERE owner=? AND expires>? AND tag<>?').get(who,at,tag).n;
    return {...result,...advisory,...(otherTasks?{otherTasks,inspectRetained:['files','retained']}:{}),
      ...(action==='claim'?sectionOptions(result.conflicts,tag,metadata):{}),
      ...(action==='claim'?releaseContacts(db,who,result.conflicts,at,tag):{}),
      ...observations(db,who,targets,samples,at)};
  }
  const [states,report]=await Promise.all([Promise.all(sides.map(side=>gitState(roots[side],paths,run,metadata))),notices()]);
  const live=await sampleChanges(roots,targets,run,observe,new Map(sides.map((s,i)=>[s,states[i]])));
  const at=now(),conflicts=[];
  const files=sides.flatMap((side,i)=>paths.map(file=>{
    const claims=current(db,side,file,at).map(identify(who));
    const {git,changes}=states[i].get(file);
    const reason=claims.some(c=>!c.mine)?'other-owner':git==='unknown'?'git-unavailable':
      git==='changed'&&!claims.length?'unclaimed-change':undefined;
    if(directPath(file))return {side,path:file,route:'direct',git,changes,claims,...(reason?{advisory:reason}:{})};
    if(reason)conflicts.push({side,path:file,reason});
    return {side,path:file,git,changes,claims};
  }));
  const others=files.flatMap(f=>f.route==='direct'?[]:f.claims.filter(c=>!c.mine));
  return {owner:who,files,conflicts,...advisory,...toolActivity(db,roots,who,direct,at),
    ...releaseContacts(db,who,others,at),
    ...sectionOptions(conflicts,undefined,metadata),...report,...observations(db,who,targets,live,at)};
}
