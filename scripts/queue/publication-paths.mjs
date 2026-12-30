// An explicit path list opts in to a projected commit. Index entries that
// already belonged to somebody else never become part of a review.
import fs from 'node:fs';

export const exactPath=name=>typeof name==='string'&&name.length<=512&&name.isWellFormed()&&
  name.split('/').every(part=>part&&!/^[ ]|[. ]$|[\\:*?"<>|\x00-\x1f]|^\.git$/i.test(part));

const fold=s=>s.normalize('NFC').toLowerCase();
function pathSet(names){
  const paths=new Set(),parents=new Set();
  for(const name of names){
    const p=fold(name);
    paths.add(p);
    for(let i=p.indexOf('/');i>=0;i=p.indexOf('/',i+1))parents.add(p.slice(0,i));
  }
  return {
    overlaps(name){
      const p=fold(name);
      if(paths.has(p)||parents.has(p))return true;
      for(let i=p.indexOf('/');i>=0;i=p.indexOf('/',i+1))if(paths.has(p.slice(0,i)))return true;
      return false;
    },
    duplicates:paths.size!==names.length
  };
}

// Paths are relative to the registered roots. A module's path names the
// gitlink itself. Its children belong to the nested checkout.
export function readPaths(input,{sides,submodule}){
  if(input==='-'){
    if(process.stdin.isTTY)throw Error('Pipe the path list to --paths - as JSON.');
    input=fs.readFileSync(0,'utf8');
  }
  if(!input||input.length>2*1024*1024)throw Error('Missing or oversized publication paths.');
  const value=JSON.parse(input.replace(/^\uFEFF/,''));
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!sides.includes(k)))
    throw Error('Use --paths with a JSON object of role to exact repository paths.');
  let count=0;
  const groups=[];
  for(const side of sides){
    const paths=Object.hasOwn(value,side)?value[side]:[];
    if(!Array.isArray(paths)||paths.some(p=>!exactPath(p))||(count+=paths.length)>4096||pathSet(paths).duplicates)
      throw Error('Use distinct exact file paths under '+side+' (4096 total maximum).');
    const parent=[],module=[];
    for(const p of paths){
      if(submodule&&fold(p).startsWith(fold(submodule)+'/')){
        if(!p.startsWith(submodule+'/'))throw Error('Use the registered module spelling.');
        module.push(p.slice(submodule.length+1));
      }else{
        if(submodule&&fold(p)===fold(submodule)&&p!==submodule)throw Error('Use the registered module spelling.');
        parent.push(p);
      }
    }
    groups.push({side,nested:false,paths:parent});
    if(submodule)groups.push({side,nested:true,paths:module});
  }
  if(!count)throw Error('Declare at least one publication path.');
  return groups;
}

const same=(a,b)=>a&&a.path===b.path&&a.kind===b.kind&&a.fromMode===b.fromMode&&a.mode===b.mode&&a.from===b.from&&a.to===b.to;
export const equalChanges=(a,b)=>a.length===b.length&&a.every((e,i)=>same(e,b[i]));

// Never subtract an entry by filename alone. Keep the saved mode and
// object IDs even for staged deletions, partially staged files and pins.
export function scopeIndexes(repos,groups,conflicts,{begin=false,resume=false,adopt=false}={}){
  if(!groups?.[0]?.paths)return repos;
  return repos.map(row=>{
    const {side,nested,staged}=row;
    const saved=groups.find(r=>r.side===side&&r.nested===nested);
    if(!saved?.paths)throw Error('Publication path scope changed.');
    const {paths}=saved;
    const blocked=pathSet(paths);
    const reject=(reason,path)=>conflicts.push({side,nested,reason,path});
    if(begin){
      for(const e of staged)if(blocked.overlaps(e.path))reject('preexisting-path',e.path);
      return {...row,paths,preserved:staged,staged:[]};
    }
    const names=new Set(paths),previous=new Map(saved.preserved.map(e=>[e.path,e]));
    const selected=[],preserved=[];
    for(const e of staged){
      if(names.has(e.path)){selected.push(e);continue;}
      if(!previous.has(e.path))reject('unlisted-staged-path',e.path);
      else if(!same(previous.get(e.path),e))reject('preserved-index-changed',e.path);
      previous.delete(e.path);
      preserved.push(e);
    }
    for(const path of previous.keys())reject('preserved-index-changed',path);
    // After a partial multi-repository failure the same review can resume.
    // Reconstruct completed inputs only from one real, direct child commit.
    if(resume&&row.head!==saved.head&&!(nested&&adopt)){
      if(selected.length||!row.committed?.length)reject('incomplete-commit-receipt');
      return {...row,head:saved.head,pin:saved.pin,completed:row.head,paths,preserved,staged:row.committed??[]};
    }
    return {...row,paths,preserved,staged:selected};
  });
}
