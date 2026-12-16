// Observe only an opted-in Editor's log delta. No retention of log text and
// no assumption that a process exit code describes what the Editor reported.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

export function withLog(root,name,read){
  if(!['Editor.log','EditorCli.log'].includes(name))throw Error('Unexpected Editor log name.');
  const folder=path.join(root,'Logs'),file=path.join(folder,name);
  if(fs.lstatSync(folder).isSymbolicLink()||!fs.lstatSync(file).isFile())throw Error('Unexpected log path.');
  const fd=fs.openSync(file,'r');
  try{
    const stat=fs.fstatSync(fd,{bigint:true});
    if(!stat.isFile()||stat.size>BigInt(Number.MAX_SAFE_INTEGER))throw Error('Invalid log file.');
    return read(fd,Number(stat.size),[stat.dev,stat.ino,stat.birthtimeNs].join('/'));
  }finally{fs.closeSync(fd);}
}

export function boundary(fd,offset){
  const n=Math.min(offset,256),buffer=Buffer.allocUnsafe(n);
  if(fs.readSync(fd,buffer,0,n,offset-n)!==n)throw Error('Log changed during capture.');
  return {hash:createHash('sha256').update(buffer).digest('hex'),partial:n>0&&buffer[n-1]!==10};
}

export function startEvidence(root,side,marker,name='Editor.log'){
  try{
    return withLog(root,name,(fd,offset,identity)=>({side,marker,name,identity,offset,...boundary(fd,offset)}));
  }catch{return {side,marker,name,missing:true};}
}

export function readLogDelta(root,start,onLine,limit=64*1024*1024,headBytes=192){
  const {side,marker,identity,offset,partial,hash}=start;
  const incomplete=reason=>({side,marker,state:'incomplete',reason});
  if(start.missing)return incomplete('Editor log was unavailable at the start.');
  try{
    return withLog(root,start.name??'Editor.log',(fd,end,key)=>{
      if(key!==identity||end<offset||boundary(fd,offset).hash!==hash)
        return incomplete('Editor log was replaced or truncated.');
      if(end===offset)return incomplete('No new Editor log bytes.');
      if(end-offset>64*1024*1024)return incomplete('Editor log delta exceeds 64 MiB.');
      if(end-offset>limit)return incomplete('Editor log delta exceeds capture limit.');
      const buffer=Buffer.allocUnsafe(65536);
      // Bound each line independently of the total delta. Ignore a line
      // already in progress at admission and matches inside stack traces.
      let position=offset,lineOffset=offset,head='',skip=partial;
      const line=()=>{
        // Keep indentation for hierarchical summaries after the optional timestamp.
        const body=head.replace(/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d[.\dZ:+-]*\s/,'');
        if(!skip)onLine(body.trimStart(),lineOffset,body);
        head='';skip=false;
      };
      while(position<end){
        const n=fs.readSync(fd,buffer,0,Math.min(buffer.length,end-position),position);
        if(!n)return incomplete('Editor log read was interrupted.');
        const text=buffer.toString('latin1',0,n);
        for(let from=0;from<n;){
          const at=text.indexOf('\n',from);
          head+=text.slice(from,Math.min(at<0?n:at,from+headBytes-head.length));
          if(at<0)break;
          line();from=at+1;lineOffset=position+from;
        }
        position+=n;
      }
      if(head)line();
      if(fs.fstatSync(fd).size<end||boundary(fd,offset).hash!==hash)
        return incomplete('Editor log changed during readback.');
      return {side,marker,state:'clear',offset,end};
    });
  }catch{return incomplete('Editor log readback unavailable.');}
}

export function finishEvidence(root,start){
  const {marker}=start;
  let matches=0;
  const result=readLogDelta(root,start,message=>{
    if(message.startsWith(marker)&&(!message[marker.length]||/\s/.test(message[marker.length])))matches++;
  });
  return result.state==='clear'?{...result,state:matches?'observed':'clear',matches}:result;
}
