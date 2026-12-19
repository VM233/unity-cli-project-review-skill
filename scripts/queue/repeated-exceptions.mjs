// A ticket's own, process-bound log interval only. No script output, exception
// text or stack contents in public notices. Keep the original stack in situ.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {withLog,boundary} from './test-evidence.mjs';
import {deviceReader} from './device-loss.mjs';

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

// Mono can fail before it creates a managed frame for the user method.
// Require the CLR worker entry and Unity's unhandled-exception catcher,
// never a copied IL message, a handled exception or a partial log line.
function invalidIL(text){
  const match=/^(?:System\.)?InvalidProgramException: Invalid IL code in ([A-Za-z_][\w.+]{0,239}):([A-Za-z_]\w{0,119}) \([^()\r\n]{0,512}\): (IL_[a-fA-F0-9]{4,8}): [a-z][\w.]{0,47}(?:\s.*)?$/.exec(text);
  if(match)return {method:match[1]+':'+match[2],ilOffset:match[3],stage:0};
}
function unhandledWorker(il,text){
  if(!text&&il.stage===0){il.stage=1;return;}
  if(il.stage<=1&&/^at System\.Threading\.ThreadHelper\.ThreadStart_Context \(System\.Object \w+\) \[0x[\da-f]+\] in <[\da-f]{32}>:0$/i.test(text)){
    il.stage=2;
    return;
  }
  if(il.stage===2){
    if(/^at System\.Threading\.ExecutionContext\.Run(?:Internal)? \(.*\) \[0x[\da-f]+\] in <[\da-f]{32}>:0$/i.test(text))return;
    if(/^at System\.Threading\.ThreadHelper\.ThreadStart \(\) \[0x[\da-f]+\] in <[\da-f]{32}>:0$/i.test(text)){
      il.stage=3;
      return;
    }
  }else if(il.stage===3){
    if(/^UnityEngine\.(?:StackTraceUtility|DebugLogHandler|Logger|Debug):\w+\(/.test(text))return;
    if(/^UnityEngine\.<>c:<RegisterUECatcher>b__\d+_\d+\(Object, UnhandledExceptionEventArgs\) \(at .+[\\/]UnhandledExceptionHandler\.bindings\.cs:\d+\)$/.test(text))return true;
  }
  return false;
}

// Native Burst exceptions have a separate marker and native PCs. Never
// use the address as identity, or a package cache as the source contact.
const burstMarker='This Exception was thrown from a job compiled with Burst, which has limited exception support.';
function burstFrame(text,project){
  const frame=/^0x[0-9a-fA-F]{6,16}\s+\([\w.-]{1,100}\)\s+([A-Za-z_][\w.+$]{0,239}) \(at ([^()\r\n]{1,1536}\.cs):([1-9]\d{0,7})\)$/.exec(text);
  if(!frame)return;
  const method=frame[1],file=frame[2].replaceAll('\\','/'),line=Number(frame[3]);
  if(!file.startsWith(project))return;
  const relative=file.slice(project.length);
  if(validSource(relative))return {method,path:relative,line,burst:true};
  // The generated line is NOT a line in an Assets file. A generated
  // frame is evidence of a project exception even with no source hint.
  const generated=/^Library\/Bee\/artifacts\/[\w-]+\.dag\/JobEntityGenerator\/[\w.]+\/Temp\/GeneratedCode\/[\w.-]+\/([A-Za-z_]\w{0,120})__JobEntity_\d{1,24}\.g\.cs$/.exec(relative);
  if(!generated||relative.split('/').some(p=>p==='.'||p==='..'||p.endsWith('.')))return;
  return {method,path:relative,generatedLine:line,burst:true};
}

// Correlate a generated JobEntity only when both the enclosing type in
// the method and a unique source name in this root's admission scan agree.
export function sourceHint(report,index){
  if(report.fatal==='invalid-il'&&index){
    const name=report.method.split(/[:+]/)[0].split('.').at(-1);
    const candidate=index.get((name+'.cs').toLowerCase());
    return validSource(candidate)?{...report,path:candidate}:report;
  }
  if(!report.generatedLine||!index)return report;
  const name=report.path.split('/').at(-1).split('__JobEntity_')[0];
  const type=report.method.split(/[.+]/).slice(0,-1);
  const candidate=index.get((name+'.cs').toLowerCase());
  if(!candidate||!type.includes(name)||!validSource(candidate))return report;
  return {...report,generatedPath:report.path,path:candidate};
}

export function exceptionReader(root,start,onFirst,hashFirst=false,onWait,onDevice){
  const device=deviceReader(start,onDevice);
  const {name,side,identity}=start;
  const prefix=path.join(root,'Assets').replaceAll('\\','/')+'/';
  const project=prefix.slice(0,-'Assets/'.length);
  let offset=start.offset,hash=start.hash,skip=start.partial,tail='',current,prior,finding,first,broken=false;
  // Cascading engine errors may alternate with the actual project fault.
  // Count a nonconsecutive repeat only for a byte-identical complete stack.
  // At most eight candidate digests and two offsets per digest, never text.
  const recent=new Map();
  function observeStack(fd,site,end){
    const {exception,path,line,offset,method,jobField,burst,generatedLine}=site;
    if(finding&&!finding.interleaved)return;
    const digest=sha(bytes(fd,offset,end-offset));
    if(finding){
      if(finding.sha256===digest){
        finding.count++;
        finding.lastOffset=offset;
      }
      return;
    }
    const seen=(recent.get(digest)??[]).filter(s=>offset-s.offset<128*1024);
    recent.delete(digest);
    if(seen.length===2){
      const first=seen[0];
      finding={side,file:name,identity,exception,path,line,method,jobField,burst,generatedLine,
        ...first,thirdOffset:offset,sha256:digest,count:3,lastOffset:offset,interleaved:true};
      recent.clear();
      return;
    }
    if(recent.size>=8)recent.delete(recent.keys().next().value);
    recent.set(digest,[...seen,{offset,end}]);
  }
  function line(raw,at,end,fd){
    const text=Buffer.from(raw,'latin1').toString('utf8').trim()
      .replace(/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d[.\dZ:+-]*\s+/,'');
    device?.(text,at);
    if(onWait&&at>=start.waitFrom&&raw.length<4096&&text.startsWith('[ForcedWait] '))
      onWait(text,at,end);
    const exception=/^([A-Za-z_][\w.]{0,124}Exception):(?:\s|$)/.exec(text);
    if(exception){
      if(current)prior=null;
      current=at>=(start.observedAt??start.offset)?{exception:exception[1],header:sha(text),offset:at,jobField:jobField(text),il:invalidIL(text)}:null;
      return;
    }
    if(text==='Begin MonoManager ReloadAssembly'){recent.clear();current=prior=null;return;}
    if(!current)return;
    if(end-current.offset>maxStack){current=prior=null;return;}
    if(current.il){
      const result=unhandledWorker(current.il,text);
      if(result===undefined)return;
      if(result){
        const {exception,offset,il:{method,ilOffset}}=current;
        const report={side,exception,method,ilOffset,fatal:'invalid-il',count:1,sha256:sha(bytes(fd,offset,end-offset))};
        finding??={...report,file:name,identity,offset,end,lastOffset:offset};
        if(!first&&onFirst){first=report;onFirst(first);}
        current=prior=null;
        return;
      }
      // Continue ordinary stack parsing if a normal project frame follows.
      current.il=undefined;
    }
    if(text){
      if(current.path)return;
      if(!current.continuation){
        current.continuation=true;
        if(text===burstMarker){current.native='marker';return;}
      }
      if(current.native){
        if(current.native==='marker'){
          current.native=/^0x[0-9a-fA-F]{6,16}\s+\(Unity\)\s+burst_abort$/.test(text)?'frames':'unknown';
        }else if(current.native==='frames'){
          if(!/^0x[0-9a-fA-F]{6,16}\s/.test(text))current.native='unknown';
          else Object.assign(current,burstFrame(text,project));
        }
        return;
      }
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
      site.burst===prior.burst&&site.generatedLine===prior.generatedLine&&(!site.burst||site.method===prior.method)&&
      site.offset-prior.last<128*1024;
    if(!same){
      prior={...site,last:site.offset,count:1,end};
      observeStack(fd,site,end);
      if(!first&&onFirst){
        const {exception,path,line,method,jobField,burst,generatedLine}=site;
        first={side,exception,path,line,method,jobField,burst,generatedLine,count:1};
        if(hashFirst)first.sha256=sha(bytes(fd,site.offset,end-site.offset));
        onFirst(first);
      }
      return;
    }
    prior.count++;
    prior.last=site.offset;
    if(prior.count===3&&!finding){
      const {exception,path,line,offset,end,method,jobField,burst,generatedLine}=prior;
      finding={side,file:name,identity,exception,path,line,method,jobField,burst,generatedLine,offset,end,thirdOffset:site.offset,
        sha256:sha(bytes(fd,offset,end-offset)),count:3,lastOffset:site.offset};
    }else if(!finding||finding.interleaved){
      observeStack(fd,site,end);
    }else if(finding.offset===prior.offset){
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

export function exceptionLocation(report){
  if(report.fatal==='invalid-il')return report.method+' '+report.ilOffset;
  return report.generatedLine?report.method+' (generated '+(report.generatedPath??report.path)+':'+report.generatedLine+')':
    report.path+':'+report.line;
}

export function exceptionMessage(report){
  if(report.fatal==='invalid-il')return report.side+' unhandled '+report.exception+' at '+exceptionLocation(report)+
    '. Stop new cases and finish owned cleanup.';
  return report.side+' repeated '+(report.burst?'Burst job ':'')+report.exception+(report.jobField?' '+report.jobField:'')+
    ' at '+exceptionLocation(report)+' ('+report.count+
    ' occurrences). Stop new cases and finish owned cleanup.';
}
