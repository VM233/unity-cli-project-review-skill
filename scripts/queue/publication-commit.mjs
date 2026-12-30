// Only the explicit "publish commit" command can write Git objects and refs.
// The regular index already contains the selected entries. Committing their
// exact blobs through a private index leaves every unrelated entry in place.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {parseChanges,oid} from './publication-git.mjs';
import {equalChanges} from './publication-paths.mjs';

const raw=['--raw','-z','--no-abbrev','--no-renames','--no-ext-diff','--ignore-submodules=none'];
function git(cwd,index,args,input){
  const env={...process.env,GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'};
  if(index)env.GIT_INDEX_FILE=index;
  // No command here accepts a user pathspec. --literal-pathspecs would
  // leak into hooks and break their own wildcard queries (e.g. locales).
  const result=spawnSync('git',['--no-optional-locks','--no-replace-objects',
    '-c','core.fsmonitor=false','-c','core.splitIndex=false',...args],
    {cwd,env,windowsHide:true,maxBuffer:4*1024*1024,encoding:'utf8',input});
  if(result.error)throw result.error;
  if(result.status!==0)throw Error('Git '+args[0]+' failed in '+cwd+'. '+result.stderr.slice(-1600));
  return result.stdout;
}

function current(cwd,index,head){
  return parseChanges(git(cwd,index,['diff-index','--cached',...raw,head,'--']));
}
function assertSource(cwd,row){
  const [head,ref]=git(cwd,null,['rev-parse','HEAD','--symbolic-full-name','HEAD']).trim().split(/\r?\n/);
  const all=current(cwd,null,head);
  const names=new Set(row.paths);
  if(head!==row.head||ref!==row.ref||!equalChanges(all.filter(e=>names.has(e.path)),row.staged)||
      !equalChanges(all.filter(e=>!names.has(e.path)),row.preserved))
    throw Error('Base or index changed before commit on '+row.side+'. Review again.');
}

function commitOne(cwd,row,message,owns){
  const tmp=fs.mkdtempDisposableSync(path.join(os.tmpdir(),'unity-git-index-'));
  try{
    const index=path.join(tmp.path,'index');
    git(cwd,index,['read-tree',row.head]);
    // Remove old paths first for file/directory changes. NUL-delimited
    // index-info consumes raw Git pathnames without quoting or globbing.
    const deleted=e=>e.kind==='D';
    const entries=[...row.staged.filter(deleted),...row.staged.filter(e=>!deleted(e))];
    const input=entries.map(e=>e.mode+' '+e.to+'\t'+e.path+'\0').join('');
    git(cwd,index,['update-index','-z','--index-info'],input);
    if(!equalChanges(current(cwd,index,row.head),row.staged))
      throw Error('Projected index does not match the checked Git entries on '+row.side+'.');
    assertSource(cwd,row);
    if(!owns())throw Error('Lost Git reservation.');
    // Use normal Git hooks. No pathspec: --only would reread the worktree,
    // silently replacing a partial staging with the whole file.
    git(cwd,index,['commit','-m',message]);
    const [head,parent,...extra]=git(cwd,null,['rev-list','-1','--parents','HEAD']).trim().split(' ');
    if(!oid(head)||parent!==row.head||extra.length||
       !equalChanges(parseChanges(git(cwd,null,['diff-tree','--no-commit-id','-r',...raw,parent,head,'--'])),row.staged)||
       !equalChanges(current(cwd,null,head),row.preserved))
      throw Error('Unexpected commit or remaining index on '+row.side+'. Inspect HEAD and the index before publishing.');
    return head;
  }finally{tmp.remove();}
}

export function commitReviewed(roots,lock,rows,messages,owns){
  if(!lock.base.every(b=>b.paths))throw Error('Use publish begin with --paths for a projected commit.');
  const targets=rows.filter(row=>row.staged.length);
  if(!targets.length||messages.size!==targets.length||targets.some(row=>!messages.has(row.side)))
    throw Error('Supply one --message <role> <subject> per reviewed repository in the current phase.');
  const commits=[];
  for(const row of targets){
    const cwd=row.nested?path.join(roots[row.side],lock.submodule):roots[row.side];
    const head=row.completed??commitOne(cwd,row,messages.get(row.side),owns);
    commits.push({side:row.side,nested:row.nested,head,prior:!!row.completed});
  }
  return commits;
}
