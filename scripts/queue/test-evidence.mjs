// Observe only an opted-in Editor's log delta. No retention of log text and
// no assumption that a process exit code describes what the Editor reported.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

function withLog(root,read){
  const folder=path.join(root,'Logs'),file=path.join(folder,'Editor.log');
  if(fs.lstatSync(folder).isSymbolicLink()||!fs.lstatSync(file).isFile())throw Error('Unexpected log path.');
  const fd=fs.openSync(file,'r');
  try{
    const stat=fs.fstatSync(fd,{bigint:true});
    if(!stat.isFile()||stat.size>BigInt(Number.MAX_SAFE_INTEGER))throw Error('Invalid log file.');
    return read(fd,Number(stat.size),[stat.dev,stat.ino,stat.birthtimeNs].join('/'));
  }finally{fs.closeSync(fd);}
}

function boundary(fd,offset){
  const n=Math.min(offset,256),buffer=Buffer.allocUnsafe(n);
  if(fs.readSync(fd,buffer,0,n,offset-n)!==n)throw Error('Log changed during capture.');
  return {hash:createHash('sha256').update(buffer).digest('hex'),partial:n>0&&buffer[n-1]!==10};
}

export function startEvidence(root,side,marker){
  try{
    return withLog(root,(fd,offset,identity)=>({side,marker,identity,offset,...boundary(fd,offset)}));
  }catch{return {side,marker,missing:true};}
}

export function finishEvidence(root,start){
  const {side,marker,identity,offset,partial,hash}=start;
  const incomplete=reason=>({side,marker,state:'incomplete',reason});
  if(start.missing)return incomplete('Editor log was unavailable at the start.');
  try{
    return withLog(root,(fd,end,key)=>{
      if(key!==identity||end<offset||boundary(fd,offset).hash!==hash)
        return incomplete('Editor log was replaced or truncated.');
      if(end===offset)return incomplete('No new Editor log bytes.');
      if(end-offset>64*1024*1024)return incomplete('Editor log delta exceeds 64 MiB.');
      const buffer=Buffer.allocUnsafe(65536);
      // Only the first 192 bytes of each line are relevant. Ignore a line
      // already in progress at admission and matches inside stack traces.
      let matches=0,position=offset,head='',skip=partial;
      const line=()=>{
        const message=head.replace(/^(?:\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d[.\dZ:+-]*\s+)?\s*/,'');
        if(!skip&&message.startsWith(marker)&&(!message[marker.length]||/\s/.test(message[marker.length])))matches++;
        head='';skip=false;
      };
      while(position<end){
        const n=fs.readSync(fd,buffer,0,Math.min(buffer.length,end-position),position);
        if(!n)return incomplete('Editor log read was interrupted.');
        const text=buffer.toString('latin1',0,n);
        for(let from=0;from<n;){
          const at=text.indexOf('\n',from);
          head+=text.slice(from,Math.min(at<0?n:at,from+192-head.length));
          if(at<0)break;
          line();from=at+1;
        }
        position+=n;
      }
      if(head)line();
      if(fs.fstatSync(fd).size<end||boundary(fd,offset).hash!==hash)
        return incomplete('Editor log changed during readback.');
      return {side,marker,state:matches?'observed':'clear',matches,offset,end};
    });
  }catch{return incomplete('Editor log readback unavailable.');}
}
