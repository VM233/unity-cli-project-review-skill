// Local coordination only. File notices are not Editor tickets, locks,
// proof of authorship, or authority to write, stage or discard a file.
import fs from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {readManifest} from './verification-inputs.mjs';
import {sourceDigest} from './source-patch.mjs';
import {observeShares,saveShares,sharedReview} from './shared-files.mjs';

const lifetime=24*60*60*1000;
const asset=relative=>relative.replace(/\.meta$/i,'');
const key=relative=>asset(relative).toLowerCase();
const columns='side,path,owner,tag,seq,expires';
const current=(db,side,relative,now)=>db.sql('SELECT '+columns+' FROM file_claims '+
  'WHERE side=? AND name=? AND expires>? ORDER BY owner').all(side,key(relative),now);
const identify=who=>row=>({...row,mine:row.owner===who});

export function pathsFor(input){
  if(!Array.isArray(input)||!input.length||input.length>512)throw Error('Specify 1 to 512 project-relative file paths.');
  const files=new Map();
  for(const file of input){
    if(typeof file!=='string'||!file.isWellFormed()||file.length>512||
      !/^(Assets|Packages|ProjectSettings|Tools|Docs)\//.test(file)||
      asset(file).split('/').some(part=>!part||/^[. ]|[. ~]$|[\\:*?"<>|\x00-\x1f]/.test(part)||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part))||/\.meta\.meta$/i.test(file))
      throw Error('Use exact forward-slash file paths under Assets, Packages, ProjectSettings, Tools or Docs.');
    if(!files.has(key(file)))files.set(key(file),asset(file));
  }
  return [...files.values()];
}

function put(db,who,side,relative,now,tag=null,seq=null){
  db.sql('INSERT INTO file_claims(side,name,path,owner,tag,seq,expires) VALUES(?,?,?,?,?,?,?) '+
    'ON CONFLICT(side,name,owner) DO UPDATE SET path=excluded.path,expires=excluded.expires,'+
    'tag=coalesce(excluded.tag,tag),seq=coalesce(excluded.seq,seq)')
    .run(side,key(relative),asset(relative),who,tag,seq,now+lifetime);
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

// A direct write can only be self-reported, even if its bytes match. No
// file reads inside the transaction. A finish or checkpoint wins the race.
function written(db,roots,who,id,sides,paths,now){
  function held(){
    const row=db.mine(id,who);
    if(row.state!=='held'||!['write','edit','migration'].includes(row.kind)||
       sides.some(side=>!(row.mask&(1<<Object.keys(roots).indexOf(side)))))
      throw Error('Register written sources on your own held ticket for these Editors.');
    return {...row,since:db.sql('SELECT since FROM edit_holds WHERE id=?').get(id)?.since};
  }
  const job=held(),budget={remaining:16*1024*1024};
  const sampled=sides.flatMap(side=>paths.map(path=>({side,path,hash:sourceDigest(roots[side],path,budget)})));
  return db.transaction(()=>{
    if(held().since!==job.since)throw Error('The original edit interval ended. Recheck the files.');
    const at=now(),changed=[];
    for(const {side,path,hash} of sampled){
      const owners=current(db,side,path,at);
      if(owners.length&&!owners.some(o=>o.owner===who))throw Error('Check file declarations before reporting '+path);
      receipt(db,job,side,path,hash,'self-reported');
      put(db,who,side,path,at);
      changed.push({side,path});
    }
    return {owner:who,action:'written',seq:job.seq,changed,expires:at+lifetime};
  });
}

export function fileNotice(db,who,sides,now=Date.now()){
  let others=0;
  for(const side of sides)others+=db.sql('SELECT count(*) AS n FROM file_claims WHERE side=? AND owner<>? AND expires>?')
    .get(side,who,now).n;
  if(others)return {others,inspect:'files'};
}

export function patchConflicts(db,who,files,now=Date.now()){
  return files.flatMap(({side,relative})=>current(db,side,relative,now).filter(c=>c.owner!==who));
}

function register(db,who,action,sides,files,tag,now,shared){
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
        if(action==='release'){
          if(!db.sql('DELETE FROM file_claims WHERE side=? AND name=? AND owner=?')
            .run(side,key(relative),who).changes)continue;
        }else put(db,who,side,relative,now,tag);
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

async function gitState(root,files,run=promisify(execFile),metadata=new Set()){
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
          {cwd,windowsHide:true,timeout:10000,maxBuffer:1024*1024});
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

export async function sharedNotices(db,roots,who,options){
  const notes=await sharedReview(db,roots,who,repository,options);
  return notes.length?{sharedReview:notes}:{};
}

export async function fileCommand(db,roots,who,[action='list',scope,...args],
  {input=process.stdin,run,now=Date.now,observe=observeShares}={}){
  if(action==='list'&&!scope){
    const claims=db.sql('SELECT '+columns+' FROM file_claims WHERE expires>? ORDER BY side,name,owner').all(now());
    return {owner:who,claims:claims.map(identify(who)),...await sharedNotices(db,roots,who,{now,observe})};
  }
  const ticket=action==='written'?scope:undefined;
  if(action==='written')scope=args.shift();
  const sides=scope==='both'&&Object.keys(roots).length===2?Object.keys(roots):
    scope&&Object.hasOwn(roots,scope)?[scope]:[];
  if(!sides.length||!['check','claim','share','release','written'].includes(action))
    throw Error('Use files [check|claim|share|release <scope> <path...|->] or files written <held id> <scope> <sources...|->.');
  let tag;
  if(['claim','share'].includes(action)&&args[0]==='--tag'){
    args.shift();
    tag=args.shift();
    if(!tag||!/^[\p{L}\p{N}_.-]{1,48}$/u.test(tag))throw Error('Use a short task tag without spaces.');
  }
  const supplied=args.length===1&&args[0]==='-'?await readManifest(input,'files'):args;
  const paths=pathsFor(supplied);
  const metadata=new Set(supplied.filter(file=>/\.meta$/i.test(file)).map(key));
  for(const file of supplied)if(!/\.meta$/i.test(file))metadata.delete(key(file));
  const targets=sides.flatMap(side=>paths.map(path=>({side,path,metaOnly:metadata.has(key(path))})));
  const notices=()=>sharedNotices(db,roots,who,{now,observe,files:targets});
  if(action!=='check'){
    if(process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
      throw Error('Manage file declarations from the owning conversation.');
    if(action==='written'){
      if(supplied.some(p=>!/^Assets\/.+\.cs$/i.test(p)))throw Error('Report only written Assets C# sources.');
      return written(db,roots,who,ticket,sides,paths,now);
    }
    const shared=action==='share'?{targets,snapshots:await observe(roots,targets,repository)}:undefined;
    // Read the participant's baseline before releasing their declaration.
    // Never hold the claim open while waiting for an external Git process.
    const report=action==='release'?notices():undefined;
    const result=register(db,who,action,sides,paths,tag,now(),shared);
    return {...result,...await report};
  }
  const [states,report]=await Promise.all([Promise.all(sides.map(side=>gitState(roots[side],paths,run,metadata))),notices()]);
  const at=now(),conflicts=[];
  const files=sides.flatMap((side,i)=>paths.map(file=>{
    const claims=current(db,side,file,at).map(identify(who));
    const {git,changes}=states[i].get(file);
    const reason=claims.some(c=>!c.mine)?'other-owner':git==='unknown'?'git-unavailable':
      git==='changed'&&!claims.length?'unclaimed-change':undefined;
    if(reason)conflicts.push({side,path:file,reason});
    return {side,path:file,git,changes,claims};
  }));
  return {owner:who,files,conflicts,...report};
}
