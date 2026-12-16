// A ticket's own, process-bound log interval only. No script output, exception
// text or stack contents in public notices. Keep the original stack in situ.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {withLog,boundary} from './test-evidence.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const maxStack=32768,block=65536;
function bytes(fd,start,size){
  const data=Buffer.allocUnsafe(size);
  if(fs.readSync(fd,data,0,size,start)!==size)throw Error('Short Editor log read.');
  return data;
}

// Only extract identifiers from Unity's known Job validation diagnostic.
// Never pass along arbitrary log arguments, paths from a message or its text.
function jobField(text){
  return /^(?:System\.)?InvalidOperationException: ([A-Za-z_]\w{0,63}(?:\.[A-Za-z_]\w{0,63}){1,3}) uses unsafe Pointers which is not allowed\.(?: |$)/.exec(text)?.[1];
}

export function exceptionReader(root,start,onFirst){
  const {name,side,identity}=start;
  const prefix=path.join(root,'Assets').replaceAll('\\','/')+'/';
  let offset=start.offset,hash=start.hash,skip=start.partial,tail='',current,prior,finding,first,broken=false;
  function line(raw,at,end,fd){
    const text=Buffer.from(raw,'latin1').toString('utf8').trim()
      .replace(/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d[.\dZ:+-]*\s+/,'');
    const exception=/^([A-Za-z_][\w.]{0,124}Exception):(?:\s|$)/.exec(text);
    if(exception){
      current=at>=(start.observedAt??start.offset)?{exception:exception[1],header:sha(text),offset:at,jobField:jobField(text)}:null;
      return;
    }
    if(text==='Begin MonoManager ReloadAssembly'){current=prior=null;return;}
    if(!current)return;
    if(end-current.offset>maxStack){current=null;return;}
    if(text){
      if(current.path)return;
      // Use the first project frame, never an asset named in the message.
      if(!/^at |^[\w.$+<>]+:[\w.$+<>]+\(/.test(text))return;
      const frame=/(?:\bin |\(at )((?:[A-Za-z]:\/)?[^:()]*?\.cs):([1-9]\d{0,7})\)?$/.exec(text.replaceAll('\\','/'));
      if(!frame)return;
      let file=frame[1];
      if(file.startsWith(prefix))file='Assets/'+file.slice(prefix.length);
      if(!validSource(file))return;
      current.method=/^(?:at )?([A-Za-z_][\w.+$]{0,180}(?::[\w.$+]{1,64})?)\s*\(/.exec(text)?.[1];
      current.path=file;
      current.line=+frame[2];
      return;
    }
    const site=current;
    current=null;
    if(!site.path){prior=null;return;}
    const same=prior&&site.header===prior.header&&site.path===prior.path&&site.line===prior.line&&
      site.offset-prior.last<128*1024;
    if(!same){
      prior={...site,last:site.offset,count:1,end};
      if(!first&&onFirst){
        const {exception,path,line,method,jobField}=site;
        first={side,exception,path,line,method,jobField,count:1};
        onFirst(first);
      }
      return;
    }
    prior.count++;
    prior.last=site.offset;
    if(prior.count===3&&!finding){
      const {exception,path,line,offset,end,method,jobField}=prior;
      finding={side,file:name,identity,exception,path,line,method,jobField,offset,end,thirdOffset:site.offset,
        sha256:sha(bytes(fd,offset,end-offset)),count:3,lastOffset:site.offset};
    }else if(finding?.offset===prior.offset){
      finding.count=prior.count;
      finding.lastOffset=site.offset;
    }
  }
  // Consume each byte once. Keep an unterminated line for the next read.
  // The worker's final Burst/log verification independently checks rotation
  // and the total 64 MiB budget, even when no intermediate alert was raised.
  return function poll(limit=64*1024*1024){
    if(!broken)try{
      withLog(root,name,(fd,size,key)=>{
        if(key!==identity||size<offset||boundary(fd,offset).hash!==hash)throw Error('Log changed.');
        const stop=Math.min(size,offset+limit,start.offset+64*1024*1024);
        while(offset<stop){
          const chunk=bytes(fd,offset,Math.min(block,stop-offset)).toString('latin1');
          let pos=0;
          for(;;){
            const nl=chunk.indexOf('\n',pos);
            const part=chunk.slice(pos,nl<0?undefined:nl);
            if(tail.length+part.length>maxStack){skip=true;current=prior=null;tail='';}
            if(!skip)tail+=part;
            if(nl<0)break;
            if(!skip)line(tail,offset+nl-tail.length,offset+nl+1,fd);
            skip=false;tail='';pos=nl+1;
          }
          offset+=chunk.length;
        }
        hash=boundary(fd,offset).hash;
      });
    }catch{broken=true;}
    return finding&&{...finding};
  };
}

export function validSource(file){
  return typeof file==='string'&&file.length<=320&&file.startsWith('Assets/')&&file.endsWith('.cs')&&
    file.split('/').every(s=>/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u.test(s)&&!/[. ]$/.test(s));
}

export function firstStack(root,report){
  const {file,identity,offset,end,sha256}=report;
  if(!Number.isSafeInteger(offset)||!Number.isSafeInteger(end)||offset<0||end<=offset||end-offset>maxStack)
    throw Error('Invalid Editor stack interval.');
  return withLog(root,file,(fd,size,key)=>{
    if(identity!==key||size<end)throw Error('Original Editor log no longer available.');
    const raw=bytes(fd,offset,end-offset);
    if(sha(raw)!==sha256)throw Error('Original Editor stack changed.');
    return raw.toString('utf8');
  });
}

export function exceptionMessage(report){
  return report.side+' repeated '+report.exception+(report.jobField?' '+report.jobField:'')+
    ' at '+report.path+':'+report.line+' ('+report.count+
    ' occurrences). Stop new cases and finish owned cleanup.';
}
