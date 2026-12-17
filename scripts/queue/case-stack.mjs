// An optional, bounded diagnostic on a failed case. Never infer a stack from
// the Editor log, stderr or a neighbouring case's result. No messages, method
// arguments, absolute paths or native receipts enter the database.
import fs from 'node:fs';
import path from 'node:path';
import {validSource} from './repeated-exceptions.mjs';

function firstStack(text,root,side){
  if(typeof text!=='string'||text.length>65536)return;
  const prefix=root.replaceAll('\\','/')+'/';
  const frames=[];
  let type,bytes=0,truncated=false;
  for(const raw of text.split('\n',256)){
    if(raw.length>4096)continue;
    const line=raw.trim().replaceAll('\\','/');
    const exception=/^(?:[\w.-]{1,80}[: ]\s*)?([A-Za-z_][\w.]{0,120}Exception|Exception):(?:\s|$)/.exec(line);
    if(exception){
      if(type||frames.length)break;
      type=exception[1];
      continue;
    }
    // Mono/.NET and Unity project frames. Require the file and line at
    // the end of a frame, never a path mentioned in the exception text.
    if(!/^(?:at |[\w.$+<>]+:[\w.$+<>]+\()/.test(line))continue;
    const match=/(?:\bin |\(at )((?:[A-Za-z]:\/)?[^:()]*?\.cs):(?:line )?([1-9]\d{0,7})\)?$/.exec(line);
    if(!match)continue;
    const file=match[1].startsWith(prefix)?match[1].slice(prefix.length):match[1];
    if(!validSource(file))continue;
    const method=/^(?:at )?([A-Za-z_][\w.$+<>:]{0,180})\s*\(/.exec(line)?.[1];
    if(!method)continue;
    const frame={path:file,line:Number(match[2]),method};
    bytes+=Buffer.byteLength(JSON.stringify(frame));
    if(frames.length>=12||bytes>3584){truncated=true;break;}
    frames.push(frame);
  }
  if(frames.length)return {side,type,frames,...(truncated?{truncated}:{})};
}

// A second, unrelated ticket may have the same case name. Accept only a
// fresh regular file in this native operation's interval and registered run.
function failedReport(db,id,key,root,{file,start,end}){
  if(typeof file!=='string'||file.length>1024||!path.isAbsolute(file))return;
  const relative=path.relative(root,file);
  const [logs,folder,run,...parts]=relative.split(path.sep);
  if(logs!=='Logs'||folder!=='Verification'||!/^run-[a-f0-9]{32}$/.test(run)||
     parts.length>8||parts.at(-1)!==key+'.json'||!parts.every(p=>/^[\w.-]+$/.test(p)&&!p.endsWith('.'))||
     path.join(root,relative)!==file||!db.sql('SELECT 1 FROM job_runs WHERE id=? AND run=?').get(id,run))return;
  if(fs.realpathSync.native(file)!==file)return;
  const s=fs.lstatSync(file,{bigint:true});
  if(!s.isFile()||s.nlink!==1n||s.size<2n||s.size>1048576n||s.birthtimeMs<BigInt(start)||
     s.mtimeMs<s.birthtimeMs||s.mtimeMs>BigInt(end))return;
  const fd=fs.openSync(file,'r');
  try{
    const same=()=>{
      const now=fs.fstatSync(fd,{bigint:true});
      return now.isFile()&&['dev','ino','nlink','size','mtimeNs','ctimeNs'].every(k=>s[k]===now[k]);
    };
    if(!same())return;
    const bytes=Buffer.allocUnsafe(Number(s.size));
    if(fs.readSync(fd,bytes,0,bytes.length,0)!==bytes.length||!same())return;
    const doc=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
    if(doc?.passed!==false)return;
    return doc;
  }finally{fs.closeSync(fd);}
}

function readReport(db,id,key,root,report){
  const doc=failedReport(db,id,key,root,report);
  if(!doc)return;
  const failures=Array.isArray(doc.failures)?doc.failures.slice(0,128):[];
  for(const error of [doc.firstException,doc.error,doc.failure,...failures]){
    const text=typeof error==='string'?error:error?.firstException??error?.error??error?.stackTrace;
    if(typeof text==='string'&&text.includes('\n'))return text;
  }
  return ''; // A message-only report cannot recover the original exception.
}

// A tagged run may identify the stage more precisely than the script.
// Never follow output paths or search siblings for a similar failure.
export function waitReportStage(db,id,root,args,{wait,text},start,end){
  const [run,tag,...keys]=args;
  if(!/^run-[a-f0-9]{32}$/.test(run)||!/^[-\w]{1,64}$/.test(tag)||
     !keys.includes(wait.key)||new Set(keys).size!==keys.length)return;
  try{
    const file=path.join(root,'Logs','Verification',run,tag+'-'+wait.key,'report.json');
    const doc=failedReport(db,id,'report',root,{file,start,end});
    if(doc?.forcedWait===text&&typeof doc.stage==='string'&&/^[\w-][\w.-]{0,79}$/.test(doc.stage))return doc.stage;
  }catch{/* An unavailable report cannot displace the script observation. */}
}

export function caseEvidence(dispatch,roots,masks){
  let last;
  async function nativeJob(action,store,id=process.env.UNITY_QUEUE_TICKET,token){
    last=undefined;
    const start=Date.now();
    const result=await dispatch(action,store,id,token);
    // Keep only a pointer to the immediate reply, never an argument path
    // chosen before dispatch. Native settlement and the result are final.
    try{
      const reply=result?.passed===false?result:result?.result;
      if(reply?.passed===false&&typeof reply.reportPath==='string')
        last={id,file:reply.reportPath,start,end:Date.now()};
    }catch{/* Optional diagnostics cannot change a settled native job. */}
    return result;
  }
  function take(db,id,token,key,passed,side,text){
    const report=last;
    last=undefined;
    if(passed!==false||!id||!token)return;
    try{
      if(text===undefined){
        if(report?.id!==id||typeof key!=='string')return;
        const entry=db.testEntry(id),plan=entry?.casePlan;
        if(!plan||entry.binding!==db.constructor.projectBinding||
           !(Object.hasOwn(plan.cases,key)||plan.keys?.includes(key)))return;
        side=Object.keys(roots).find(s=>report.file.startsWith(roots[s]+path.sep));
        if(!side||!db.owns(id,token,masks[side]))return;
        text=readReport(db,id,key,roots[side],report);
        if(text===undefined)return;
      }
      if(!side&&Object.keys(roots).length===1)side=Object.keys(roots)[0];
      if(typeof side!=='string'||!Object.hasOwn(roots,side))return;
      const stack=firstStack(text,roots[side],side)??{side,missing:'no-project-frames'};
      return {mask:masks[side],stack};
    }catch{/* Unavailable or malformed diagnostics must not discard a verdict. */}
  }
  return {nativeJob,take,clear:()=>{last=undefined;}};
}
