// A Player build can spend minutes serializing assets inside a synchronous
// BuildPlayer call. Watch the worker's admission inventory without polling
// Unity or scanning the tree again. Events are hints only. Never make this
// observer a condition of dispatch, adoption, cancellation or release.
import fs from 'node:fs';
import path from 'node:path';

export function observePlayerInputs(trace,side,started,publish){
  if(trace?.roots?.length!==1||!trace.files?.size)return;
  const [root]=trace.roots;
  const pending=new Set(),seen=new Set(),changes=[],watchers=[];
  let timer,closed=false,partial=!!trace.truncated,firstObservedAt;
  function report(){
    try{publish({side,partial,firstObservedAt,afterStartMs:firstObservedAt&&Math.max(0,firstObservedAt-started),
      changes:[...changes]});}catch{/* A diagnostic must not strand a native operation. */}
  }
  function incomplete(){
    if(!closed&&!partial){partial=true;report();}
  }
  function compare(file,prior){
    // Never follow a directory replaced by a junction since admission.
    for(let dir=path.dirname(file);dir!==root;dir=path.dirname(dir)){
      const entry=fs.lstatSync(dir);
      if(!entry.isDirectory()||entry.isSymbolicLink())return 'directory';
    }
    const stat=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
    if(!stat)return 'removed';
    if(!stat.isFile())return 'file-type';
    if(stat.size!==prior.size)return 'size';
    if(stat.mtimeNs!==prior.mtime)return 'mtime';
    if(stat.ino+'\0'+stat.ctimeNs+'\0'!==prior.revision)return 'file-identity';
  }
  function flush(){
    timer=undefined;
    if(closed)return;
    const count=changes.length;
    for(const file of pending){
      let change;
      try{change=compare(file,trace.files.get(file));}
      catch{incomplete();continue;}
      if(!change)continue;
      firstObservedAt??=Date.now();
      seen.add(file);
      const name=file.slice(root.length+1).split(path.sep).join('/');
      changes.push({path:name.slice(0,512),change,...(name.length>512?{shortened:true}:{})});
      if(changes.length===32){partial=true;break;}
    }
    pending.clear();
    if(changes.length>count)report();
    if(changes.length===32)stop();
  }
  function stop(){
    if(closed)return;
    closed=true;
    clearTimeout(timer);
    pending.clear();
    for(const watcher of watchers)try{watcher.close();}catch{/* Already gone. */}
  }
  if(partial)report();
  for(const name of ['ProjectSettings','Assets','Packages']){
    const directory=path.join(root,name);
    try{
      const stat=fs.lstatSync(directory);
      if(!stat.isDirectory()||stat.isSymbolicLink()){incomplete();continue;}
      const watcher=fs.watch(directory,{recursive:true,persistent:false},(_,relative)=>{
        if(closed)return;
        if(typeof relative!=='string'||!relative){incomplete();return;}
        const file=path.join(directory,relative);
        // Never stat arbitrary event names, generated output, new files or
        // unknown paths. The post-restore comparison still covers additions.
        if(!file.startsWith(directory+path.sep)||!trace.files.has(file)||seen.has(file)||pending.has(file))return;
        if(pending.size>=128){incomplete();return;}
        pending.add(file);
        timer??=setTimeout(flush,350).unref();
      });
      watcher.on('error',incomplete);
      watchers.push(watcher);
    }catch{incomplete();}
  }
  return stop;
}
