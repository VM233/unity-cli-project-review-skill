// Advisory, per participant. Capture immutable Git identities at share time.
// Read live worktree differences only on request, never in a DB transaction.
import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {isUtf8} from 'node:buffer';
import {createHash} from 'node:crypto';
import {lineChanges} from './verification-inputs.mjs';
import {oid} from './publication-git.mjs';

const max=2*1024*1024;
const execute=promisify(execFile);
const slash=name=>name.split(path.sep).join('/');
const key=name=>name.toLowerCase();
const gitBlob=(bytes,length)=>createHash(length===40?'sha1':'sha256')
  .update('blob '+bytes.length+'\0').update(bytes).digest('hex');
async function git(cwd,timeout,limit,...args){
  const {stdout}=await execute('git',['--no-optional-locks','--literal-pathspecs','--no-replace-objects',
    '-c','core.fsmonitor=false',...args],{cwd,encoding:'buffer',windowsHide:true,maxBuffer:limit,timeout,
    env:{...process.env,GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'}});
  return stdout;
}
function entries(bytes,names,staged){
  const rows=new TextDecoder('utf-8',{fatal:true}).decode(bytes).split('\0');
  if(rows.pop()!=='')throw Error('Incomplete shared file inventory.');
  const result=new Map();
  const pattern=staged?/^(100644|100755) ([a-f0-9]+) 0\t(.+)$/:/^(100644|100755) blob ([a-f0-9]+)\t(.+)$/;
  for(const text of rows){
    const match=pattern.exec(text);
    if(!match||!oid(match[2])||!names.has(match[3])||result.has(match[3]))throw Error('Unexpected shared file.');
    result.set(match[3],match[2]);
  }
  return result;
}

async function difference(cwd,id,bytes,budget,read){
  if(bytes===null)return id?{mode:'deleted'}:undefined;
  if(!id)return {mode:'absent'};
  if(gitBlob(bytes,id.length)===id)return;
  if(budget.reads--<=0)return {mode:'unavailable'};
  const original=await read(cwd,'cat-file','blob',id);
  if(gitBlob(original,id.length)!==id)throw Error('Unexpected blob.');
  const lines=data=>{
    if(!isUtf8(data)||data.includes(0))throw Error('Binary input.');
    const result=data.toString().replaceAll('\r\n','\n').split('\n');
    if(result.length>budget.lines)throw Error('Too many lines.');
    return result;
  };
  const a=lines(original),b=lines(bytes);
  if(a.length===b.length&&a.every((v,i)=>v===b[i]))return {mode:'line-endings'};
  const delta=lineChanges(a,b,budget);
  return {mode:delta.mode,ranges:delta.ranges.slice(0,32),omitted:Math.max(0,delta.ranges.length-32)};
}

async function detail(cwd,file,base,index,budget,read){
  try{
    const stat=fs.lstatSync(file,{throwIfNoEntry:false});
    if(stat&&(!stat.isFile()||stat.nlink!==1||stat.size>budget.max||fs.realpathSync.native(file)!==file||
       (budget.bytes-=stat.size)<0))throw Error('Unsafe or oversized file.');
    const bytes=stat?fs.readFileSync(file):null;
    const vsHead=await difference(cwd,base,bytes,budget,read);
    const vsIndex=base===index?vsHead:await difference(cwd,index,bytes,budget,read);
    return {vsHead,vsIndex,...(budget.claim?{working:bytes===null?null:createHash('sha256').update(bytes).digest('hex')}:{})};
  }catch{return {unavailable:true};}
}

// The repository may be the Unity root or an inner checkout. A change in
// an unrelated file moves HEAD but does not imply a change to this blob.
export async function observeShares(roots,targets,repository,details=false,run){
  // One aggregate Git budget. Unread paths remain explicitly unknown.
  const until=performance.now()+10000;
  async function read(cwd,...args){
    const timeout=Math.floor(until-performance.now());
    if(timeout<1)throw Error('Shared file inspection timed out.');
    return run?run(cwd,...args):git(cwd,timeout,args[0]==='cat-file'?budget.max:max,...args);
  }
  // Large evidence documents need only a bounded advisory read. No
  // expansion of the limits used by section approval or staging checks.
  const claim=details==='claim';
  const result=new Map(),groups=new Map(),budget={cells:2_000_000,bytes:32*1024*1024,reads:32,
    claim,max:claim?8*1024*1024:max,lines:claim?262144:65535};
  if(['GIT_DIR','GIT_COMMON_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_PREFIX','GIT_OBJECT_DIRECTORY']
    .some(k=>process.env[k]))return result;
  for(const item of targets){
    try{
      const root=roots[item.side],file=path.join(root,item.path);
      const metaOnly=item.metaOnly&&!fs.lstatSync(file,{throwIfNoEntry:false})?.isFile();
      const cwd=repository(root,item.path,metaOnly);
      if(!cwd||!path.isAbsolute(cwd))continue;
      const relative=slash(path.relative(cwd,file));
      if(!groups.has(cwd))groups.set(cwd,[]);
      groups.get(cwd).push({item,root,names:metaOnly?[relative+'.meta']:[relative,relative+'.meta']});
    }catch{/* Report unknown, never clean. */}
  }
  for(const [cwd,group] of groups){
    const head=async()=>{
      const id=(await read(cwd,'rev-parse','--verify','HEAD')).toString().trim();
      if(!oid(id))throw Error('Unresolved HEAD.');
      return id;
    };
    for(let i=0;i<group.length;){
      const batch=[],names=new Set();
      for(let size=0;i<group.length;){
        const next=group[i],cost=next.names.reduce((n,s)=>n+s.length+4,0);
        if(batch.length&&size+cost>24000)break;
        batch.push(next);i++;size+=cost;
        for(const name of next.names)names.add(name);
      }
      try{
        const at=await head();
        const [tree,index]=await Promise.all([read(cwd,'ls-tree','-z',at,'--',...names),
          read(cwd,'ls-files','--stage','-z','--',...names)]);
        const base=entries(tree,names,false),stage=entries(index,names,true);
        const pending=[];
        for(const {item,root,names:paths} of batch){
          const state={repo:slash(path.relative(root,cwd))||'.',head:at,entries:[]};
          for(const name of paths){
            const blob=base.get(name)??null,staged=stage.get(name)??null,file=path.join(cwd,name);
            const change=details?await detail(cwd,file,blob,staged,budget,read):{};
            state.entries.push({name,blob,staged,...change});
          }
          pending.push([item,state]);
        }
        if(at!==await head()||!index.equals(await read(cwd,'ls-files','--stage','-z','--',...names)))continue;
        for(const [item,state] of pending)result.set(item,state);
      }catch{/* Ambiguous, changing or unavailable Git state. */}
    }
  }
  return result;
}

export function saveShares(db,targets,snapshots,who,now){
  const bases=[];
  for(const item of targets){
    // Renewals never erase evidence, and one participant's release must
    // leave the other participant's baseline intact.
    db.sql('INSERT OR IGNORE INTO file_shares(side,name,owner,baseline) '+
      'SELECT side,name,owner,? FROM file_claims WHERE side=? AND name=? AND expires>?')
      .run(JSON.stringify({metaOnly:item.metaOnly,git:snapshots.get(item)??null}),item.side,key(item.path),now);
    const {baseline}=db.sql('SELECT baseline FROM file_shares WHERE side=? AND name=? AND owner=?')
      .get(item.side,key(item.path),who);
    bases.push({side:item.side,path:item.path,base:JSON.parse(baseline).git});
  }
  return bases;
}

export async function sharedReview(db,roots,who,repository,{sides,files,now=Date.now,observe=observeShares}={}){
  const list=db.sql('SELECT s.side,s.name,c.path,s.baseline FROM file_shares s JOIN file_claims c USING(side,name,owner) '+
    'WHERE s.owner=? AND c.expires>? ORDER BY s.side,s.name').all(who,now())
    .filter(row=>(!sides||sides.includes(row.side))&&(!files||files.some(f=>row.side===f.side&&row.name===key(f.path))))
    .map(row=>({...row,...JSON.parse(row.baseline)}));
  if(!list.length)return [];
  const live=await observe(roots,list,repository,true),reports=[];
  for(const item of list){
    const {side,path:file,git:before}=item,after=live.get(item);
    if(!before||!after||before.repo!==after.repo){
      reports.push({side,path:file,reason:'shared-git-unavailable'});
      continue;
    }
    for(const slot of after.entries){
      const prior=before.entries.find(e=>e.name===slot.name);
      const reason=!prior?'shared-git-unavailable':
        prior.blob!==slot.blob?!slot.blob?'removed-from-head':!prior.blob?'newly-tracked':'head-blob-changed':
        slot.unavailable?'shared-diff-unavailable':
        slot.staged!==slot.blob&&slot.vsIndex?'partial-index':
        before.head!==after.head&&slot===after.entries[0]?'head-moved':
        slot.vsHead&&slot.vsHead.mode!=='line-endings'?'worktree-diff':null;
      if(!reason)continue;
      reports.push({side,path:after.repo==='.'?slot.name:after.repo+'/'+slot.name,reason,
        repo:after.repo,baseHead:before.head,head:after.head,baseBlob:prior?.blob,blob:slot.blob,
        staged:slot.staged,unavailable:slot.unavailable,vsHead:slot.vsHead,vsIndex:slot.vsIndex});
    }
  }
  return reports;
}
