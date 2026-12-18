// Local Git observations only. No network, index refresh, temporary index,
// object writes, or attempt to infer which user authored a hunk.
import path from 'node:path';
import fs from 'node:fs';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {finished} from 'node:stream/promises';
import {createHash} from 'node:crypto';

export const oid=value=>typeof value==='string'&&/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value)&&!/^0+$/.test(value);
const execute=promisify(execFile);
const raw=['--raw','-z','--no-abbrev','--no-renames','--no-ext-diff','--ignore-submodules=none'];
const git=(cwd,...args)=>readGit(cwd,args);
async function readGit(cwd,args,input,timeout=10000){
  const operation=execute('git',['--no-optional-locks','--literal-pathspecs','--no-replace-objects',
    '-c','core.fsmonitor=false',...args],{cwd,windowsHide:true,timeout,maxBuffer:1024*1024,
    encoding:'buffer',env:{...process.env,GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'}});
  if(input&&operation.child.stdin){
    const sent=finished(operation.child.stdin);
    operation.child.stdin.end(input);
    await Promise.all([operation,sent]);
  }
  const {stdout}=await operation;
  return new TextDecoder('utf-8',{fatal:true}).decode(stdout);
}

export function parseChanges(text){
  if(!text)return [];
  const parts=text.split('\0'),changes=[];
  if(parts.pop()!==''||parts.length%2||parts.length>8192)throw Error('Incomplete or oversized Git change list.');
  for(let i=0;i<parts.length;i+=2){
    const match=/^:(\d{6}) (\d{6}) ([a-f0-9]{40}|[a-f0-9]{64}) ([a-f0-9]{40}|[a-f0-9]{64}) ([AMDT])$/.exec(parts[i]);
    if(!match||!parts[i+1]||match[3].length!==match[4].length)
      throw Error('Unmerged or unsupported Git change. Review the index first.');
    const [,fromMode,mode,from,to,kind]=match;
    changes.push({path:parts[i+1],kind,fromMode,mode,from,to});
  }
  return changes;
}

// A raw diff can name an object that was written only to a different
// checkout. One read-only batch in this repository, with no lazy fetch.
export async function checkPublicationBlobs(cwd,changes,read=readGit){
  const blobs=new Map();
  for(const entry of changes){
    if(entry.kind==='D'||entry.mode==='160000')continue;
    if(!oid(entry.to))throw Error('Invalid Git object for '+entry.path);
    blobs.set(entry.to,entry.path);
  }
  if(!blobs.size)return;
  const result=await read(cwd,['cat-file','--batch-check=%(objectname) %(objecttype)'],[...blobs.keys()].join('\n')+'\n');
  const records=result.split(/\r?\n/);
  if(records.pop()!==''||records.length!==blobs.size)throw Error('Incomplete Git object inspection in '+cwd);
  let i=0;
  for(const [id,file] of blobs)if(records[i++]!==id+' blob')
    throw Error('Missing or invalid blob '+id+' for '+file+' in '+cwd+
      '. Write and verify the blob in that repository before updating its index. Recheck the staged diff.');
}

// Inspect the actual object pair, not the shared working file. A different
// conversation may edit that file throughout the publication. Labels are
// only navigation aids; never echo prose, JSON values or raw Git failures.
function documentHunks(text,json){
  const hunks=[];
  let h,removed=0,added=0;
  function finish(){
    if(h&&(removed!==h.before[1]||added!==h.after[1]))throw Error('Incomplete document hunk.');
  }
  for(const line of text.split('\n')){
    const header=/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if(header){
      finish();
      h={before:[+header[1],+(header[2]??1)],after:[+header[3],+(header[4]??1)]};
      hunks.push(h);
      removed=added=0;
      continue;
    }
    if(!h||line[0]!=='+'&&line[0]!=='-')continue;
    const next=line[0]==='+',field=next?'addedLabel':'removedLabel';
    if(next)added++;else removed++;
    if(h[field])continue;
    const sample=line.slice(1,257).trim();
    const title=json?/^"([^"\\]{1,80})"\s*:/.exec(sample)?.[1]:
      /^(?:\*\*)?\[([^\]]{1,80})\]\(/.exec(sample)?.[1]??
      /^(?:#{1,6}\s+|\*\*)(.{1,80}?)(?:\*\*|$)/.exec(sample)?.[1];
    if(title)h[field]=title.replace(/[\p{Cc}\p{Cf}]/gu,'');
  }
  finish();
  if(!hunks.length)throw Error('Document diff unavailable.');
  return {count:hunks.length,hunks:hunks.slice(0,24),...(hunks.length>24?{truncated:true}:{})};
}

// Only existing, directly editable documents. Untracked additions and
// removals remain visible in the normal whole-file publication inventory.
export async function publicationDocuments(roots,id,repos,committed,read=readGit){
  const docs=[];
  for(const {side,nested,staged,committed:done} of repos){
    if(nested)continue;
    for(const e of committed?done??[]:staged){
      if(e.kind!=='M'||e.from===e.to||!/^100(?:644|755)$/.test(e.mode)||
          !/^(?:(?:Docs\/.+|[^/]+)\.(?:mdx?|markdown|rst|txt)|Docs\/.+\.json)$/i.test(e.path))continue;
      docs.push({side,path:e.path,from:e.from,to:e.to,fromMode:e.fromMode,mode:e.mode});
    }
  }
  if(!docs.length)return;
  const digest=createHash('sha256').update(JSON.stringify({id,docs})).digest('hex');
  if(committed)return {digest};
  const files=[],until=performance.now()+3000;
  let multiple=false,partial=docs.length>12;
  for(const {side,path:file,from,to} of docs.slice(0,12)){
    const entry={side,path:file};
    files.push(entry);
    try{
      const timeout=Math.floor(until-performance.now());
      if(timeout<1||!oid(from)||!oid(to))throw Error('Incomplete document review.');
      const patch=await read(roots[side],['diff','--no-color','--no-textconv','--no-ext-diff','--unified=0',
        '--inter-hunk-context=0','--no-indent-heuristic','--diff-algorithm=myers',
        '--output-indicator-new=+','--output-indicator-old=-',from,to,'--'],undefined,timeout);
      Object.assign(entry,documentHunks(patch,/\.json$/i.test(file)));
      multiple||=entry.count>1;
      partial||=!!entry.truncated;
    }catch{
      entry.unavailable=true;
      partial=true;
    }
  }
  return {digest,total:docs.length,files,multiple,partial};
}

async function identity(cwd){
  const result=await git(cwd,'rev-parse','--show-toplevel','--absolute-git-dir','HEAD','--symbolic-full-name','HEAD');
  const [top,dir,head,ref,...rest]=result.trimEnd().split(/\r?\n/);
  if(rest.length||!top||!dir||!path.isAbsolute(top)||!path.isAbsolute(dir)||path.relative(cwd,top)||
     !oid(head)||ref!=='HEAD'&&!ref?.startsWith('refs/heads/'))throw Error('Expected a bound Git worktree at '+cwd);
  for(const name of ['index.lock','HEAD.lock','MERGE_HEAD','REBASE_HEAD','rebase-apply','rebase-merge',
    'CHERRY_PICK_HEAD','REVERT_HEAD','sequencer']){
    if(fs.lstatSync(path.join(dir,name),{throwIfNoEntry:false}))
      throw Error('Git operation in progress at '+cwd+' ('+name+').');
  }
  const key=createHash('sha256').update(fs.realpathSync.native(dir)).digest('hex');
  return {key,ref,head};
}

// The index is compared to a fixed commit, never to an inferred checkout
// pointer. Compare a real commit with the same raw format after publication.
async function inspect(root,side,nested,submodule,base,committed,checkObjects){
  const cwd=nested?path.join(root,submodule):root;
  if(nested&&fs.realpathSync.native(cwd)!==cwd)throw Error('Expected an unlinked submodule checkout.');
  const info=await identity(cwd);
  const staged=parseChanges(await git(cwd,'diff-index','--cached',...raw,info.head,'--'));
  const result={side,nested,...info,staged};
  if(!nested&&submodule){
    const line=await git(cwd,'ls-tree','-z',info.head,'--',submodule);
    const [prefix,relative]=line.split('\t');
    const pin=prefix.slice('160000 commit '.length);
    if(!prefix.startsWith('160000 commit ')||!oid(pin)||relative!==submodule+'\0')
      throw Error('Expected the exact tracked gitlink '+side+'/'+submodule+'.');
    result.pin=pin;
  }
  if(committed&&base&&info.head!==base.head){
    const parents=(await git(cwd,'rev-list','-1','--parents',info.head)).trim().split(' ');
    if(parents.length!==2||parents[0]!==info.head||parents[1]!==base.head)
      throw Error('Expected one direct commit on the reserved base for '+side+'.');
    result.committed=parseChanges(await git(cwd,'diff-tree','--no-commit-id','-r',...raw,base.head,info.head,'--'));
  }
  if(checkObjects)await checkPublicationBlobs(cwd,result.committed??staged);
  const end=await identity(cwd);
  if(info.head!==end.head||info.ref!==end.ref||info.key!==end.key)throw Error('Git worktree changed during inspection.');
  return result;
}

export async function readPublication(roots,{sides,submodule,base,adopt,checkObjects},committed=false){
  for(const name of ['GIT_DIR','GIT_COMMON_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_PREFIX','GIT_OBJECT_DIRECTORY'])
    if(process.env[name])throw Error('Use the registered worktrees and their normal Git indexes. Found '+name+'.');
  const tasks=[];
  for(const side of sides)for(const nested of submodule?[false,true]:[false]){
    const origin=base?.find(r=>r.side===side&&r.nested===nested);
    tasks.push(inspect(roots[side],side,nested,submodule,origin,committed&&!(nested&&adopt),checkObjects));
  }
  const results=await Promise.allSettled(tasks);
  const error=results.find(r=>r.status==='rejected');
  if(error)throw error.reason;
  const repos=results.map(r=>r.value);
  if(new Set(repos.map(row=>row.key)).size!==repos.length)throw Error('Duplicate Git worktree.');
  return repos;
}
