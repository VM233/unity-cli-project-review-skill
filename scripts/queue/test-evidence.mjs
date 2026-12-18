// Observe opted-in Editor log deltas independently of script diagnostics.
// A process exit code alone cannot establish what the Editor reported.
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

export function startEvidence(root,side,marker,name='Editor.log',binding){
  if(name===null)return {side,marker,name,missing:true,reason:'No unique log for the bound Editor and project.'};
  try{
    return withLog(root,name,(fd,offset,identity)=>{
      // Burst can replay a partial line. A marker watch must instead start
      // at the exact byte boundary just before dispatch, on that same file.
      if(binding&&(binding.name!==name||binding.identity!==identity||offset<binding.offset||
         boundary(fd,binding.offset).hash!==binding.hash))
        return {side,marker,name,missing:true,reason:'Editor log changed during preflight.'};
      return {side,marker,name,identity,offset,...boundary(fd,offset)};
    });
  }catch{return {side,marker,name,missing:true};}
}

export function readLogDelta(root,start,onLine,limit=64*1024*1024,headBytes=192){
  const {side,marker,identity,offset,partial,hash}=start;
  const incomplete=reason=>({side,marker,state:'incomplete',reason});
  if(start.missing)return incomplete(start.reason??'Editor log was unavailable at the start.');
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
      const line=(terminated=true)=>{
        // Keep indentation for hierarchical summaries after the optional timestamp.
        const body=head.replace(/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d[.\dZ:+-]*\s/,'');
        if(!skip)onLine(body.trimStart(),lineOffset,body,terminated&&head.length<headBytes);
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
      if(head)line(false);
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
  return {...result,file:start.name===undefined?'Editor.log':start.name,...(result.state==='clear'?{state:matches?'observed':'clear',matches}:{})};
}

// Same grammar as the case rollup. An unstructured script needs an entire
// matching line: a quoted log fragment in a warning is not a case failure.
export function forcedWait(error,whole=false){
  const hit=/\[ForcedWait\] ([a-zA-Z_][\w.+<>/ -]{0,159}?)(?: \([\w. -]{1,96}:\d{1,8}\))? waited for ([\w -]{1,100})(?: \((?:initially [\w -]{1,160}|mixed initial owners; detail is the [A-Za-z_][\w.]{0,95} bit mask)\))?, elapsedMs=(\d{1,12}(?:\.\d{1,9})?), ticks=\d+, frequency=\d+, request=(-?\d+), detail=(-?\d+), resource=(-?\d+), thread=(\d+)/.exec(error.slice(0,4096));
  if(!hit||whole&&(hit[0]!==error||hit.slice(4).some(n=>n.length>21)))return;
  // A worker site may include a team name, ordinal and activity.
  if(hit[1].includes(' ')&&(!/^[\w.+<>-]+(?: [\w.+<>-]+)*$/.test(hit[1])||hit[1].includes(' waited for ')))return;
  // Keep only stable fields. The initial owners say nothing about how
  // long each reader held a resource or when the consumer next ran.
  const mixed=hit[0].includes(' (mixed initial owners;');
  return {site:hit[1],operation:hit[2],elapsedMs:Number(hit[3]),request:hit[4],detail:hit[5],resource:hit[6],
    ...(mixed?{mixedInitialOwners:true}:{}),...(whole||mixed?{thread:hit[7]}:{})};
}

function waitSource(text){
  const source=/ \(([A-Za-z_][\w. -]{0,92}\.cs):([1-9]\d{0,7})\) waited for /.exec(text);
  return source?{sourceFile:source[1],line:Number(source[2])}:{};
}

// Separate from the verdict and from the first eight samples at release.
// A request number alone can recur for another resource, epoch or worker.
// Require two adjacent, complete records in this reader's own byte interval.
export function requestWaits(){
  const pairs=new Map();
  let previous;
  function observe(text,offset,end){
    if(pairs.size>=4)return;
    const wait=forcedWait(text,true);
    if(!wait||!wait.elapsedMs||/^-?0+$/.test(wait.request))return;
    const {site,request,detail,resource,thread,operation,elapsedMs}=wait;
    const fields={site,request,detail,resource,thread,...waitSource(text)};
    const key=JSON.stringify(fields);
    const sample={operation,elapsedMs};
    if(previous?.end===offset&&previous.key===key&&!pairs.has(key))
      pairs.set(key,{...fields,samples:[previous.sample,sample]});
    previous={key,sample,end};
  }
  return {pairs,observe};
}

// A native case may publish its wait counter and a complete marker in
// failures[] instead of a top-level forcedWait. Keep the reported sample,
// not an invented first event or the sum of several waits.
export function runtimeWait(failures){
  if(!Array.isArray(failures)||failures.length>128)return;
  let sample;
  for(const f of failures){
    if(f?.stage!=='runtime-wait')continue;
    if(sample||!Number.isSafeInteger(f.index)||f.index<0||!Number.isSafeInteger(f.waits)||f.waits<=0||
       typeof f.error!=='string')return;
    const wait=forcedWait(f.error,true);
    if(!wait)return;
    sample={...wait,stage:'runtime-wait',caseIndex:f.index,waitCount:f.waits,...waitSource(f.error)};
  }
  return sample;
}

const waitKey=/^[A-Za-z0-9_][\w.-]{0,79}$/;

// Observe stderr before the normal tail limit. Drop oversized lines as a
// unit, even across chunks. Keep the exact marker only until report matching.
export function scriptWaitMonitor({test,watch,args,casePlan}){
  if(!test||casePlan||!args?.length)return;
  const sides=Object.keys(watch??{}).filter(s=>watch[s]==='[ForcedWait]');
  if(sides.length!==1)return;
  const parts=/^run-[a-f0-9]{32}$/.test(args[0])?args.slice(2):args;
  const keys=new Set(parts.filter(k=>typeof k==='string'&&waitKey.test(k)));
  let line='',skip=false,first;
  function accept(){
    const at=line.indexOf(' '),key=line.slice(0,at);
    if(skip||at<1||!keys.has(key))return;
    const text=line.slice(at+1).replace(/\r$/,'');
    const wait=forcedWait(text,true);
    if(wait)first={text,wait:{side:sides[0],key,...wait}};
  }
  function write(data){
    for(let from=0;!first&&from<data.length;){
      const next=data.indexOf('\n',from),end=next<0?data.length:next;
      if(line.length+end-from>1024)skip=true;
      if(!skip)line+=data.slice(from,end);
      if(next<0)break;
      accept();
      line='';skip=false;from=end+1;
    }
  }
  return {write,finish(){if(!first)accept();return first;}};
}

// For older receipts only: match a complete retained line to a start on the
// same ticket. A clipped tail cannot prove that this was the first failure.
function retainedWait(db,id,evidence){
  const watches=evidence.filter(e=>e.marker==='[ForcedWait]');
  if(watches.length!==1||Object.hasOwn(watches[0],'file'))return;
  const {output,errors}=db.result(id);
  const tail=(text='',limit)=>text.length<limit?text:text.slice((text.indexOf('\n')+1)||text.length);
  const args=tail(output??'',65536).split(/\r?\n/).filter(l=>l.startsWith('Start ')).map(l=>l.slice(6));
  const monitor=scriptWaitMonitor({test:true,watch:{[watches[0].side]:'[ForcedWait]'},args});
  monitor?.write(tail(errors??'',32768));
  const found=monitor?.finish();
  if(found)return {...found.wait,source:'stderr-tail'};
}

// A standalone Node action can throw the native marker directly, without
// an individual case key. A retained exception is not proof of which side
// logged it or how many waits occurred during the run.
function thrownWait(db,id){
  const errors=db.result(id)?.errors;
  if(!errors?.includes('Error: [ForcedWait] '))return;
  const tail=errors.split(/\r?\n/);
  if(errors.length>=32768)tail.shift();
  const index=tail.findIndex(line=>line.startsWith('Error: [ForcedWait] '));
  if(index<0||!/^ {4}at \S/.test(tail[index+1]??'')||tail.slice(index+1).some(line=>line.startsWith('Error: ')))return;
  const wait=forcedWait(tail[index].slice(7),true);
  if(wait)return {...wait,source:'stderr-tail'};
}

export function scriptWaitDiagnostic(db,row,entry,report,diagnostic){
  if(!entry||entry.casePlan||row.state!=='failed'||!report.scriptExitCode||report.scriptExitCode===75)return;
  const wait=entry.firstScriptWait??retainedWait(db,row.id,report.evidence)??
    (!diagnostic.reason&&thrownWait(db,row.id));
  if(!wait)return;
  const {side,key,stage,site,operation,elapsedMs,request,detail,resource,thread,source}=wait;
  const label=source==='stderr-tail'?'Retained':'First';
  const gap=report.evidence.find(e=>e.side===side&&e.marker==='[ForcedWait]'&&e.state==='incomplete');
  const other=gap?.reason?diagnostic.reason?.replace(side+' '+gap.marker+' '+gap.reason,
    side+' '+(gap.file===null?'log':gap.file??'Editor.log')+' check incomplete. '+gap.reason):diagnostic.reason;
  diagnostic.scriptWait=wait;
  const origin=side?label+' script [ForcedWait] '+side+' '+key+(stage?' / '+stage:''):'Script error [ForcedWait]';
  diagnostic.reason=origin+' '+site+
    ' waited for '+operation+', elapsedMs='+elapsedMs+', request='+request+', detail='+detail+
    ', resource='+resource+', thread='+thread+'.'+(other?' '+other:'');
}
