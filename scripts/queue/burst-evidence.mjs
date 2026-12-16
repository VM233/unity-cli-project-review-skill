// C#'s up_to_date verdict says nothing about Burst direct calls. Bind to
// the current Editor process and loaded domain, not the last queue ticket.
import fs from 'node:fs';
import {startupTrace} from './test-context.mjs';
import {exceptionReader,exceptionMessage} from './repeated-exceptions.mjs';
import path from 'node:path';
import {boundary,withLog,readLogDelta,startEvidence} from './test-evidence.mjs';

const limit=16*1024*1024,chunk=128*1024;
const begin='Begin MonoManager ReloadAssembly';
function bytes(fd,offset,size){
  const data=Buffer.allocUnsafe(size);
  if(fs.readSync(fd,data,0,size,offset)!==size)throw Error('Short log read');
  return data.toString('latin1');
}

function latestDomain(root,side,pid,name){
  return withLog(root,name,(fd,end,identity)=>{
    const header=bytes(fd,0,Math.min(end,512*1024));
    const info=/^##utp:\{"type":"ProjectInfo",[^\r\n]{0,256}?"processId":(\d+),/m.exec(header);
    const upm=/^\[Package Manager\] Connected to IPC stream "Upm-(\d+)"/m.exec(header);
    if(!(info||upm)||info&&+info[1]!==pid||upm&&+upm[1]!==pid)return;
    const lower=Math.max(0,end-limit);
    for(let at=end;at>lower;){
      const start=Math.max(lower,at-chunk);
      const block=bytes(fd,start,Math.min(end,at+128)-start);
      // Include overlap on both sides to recognize a split marker. Only
      // use the newest reload, even if it has not finished yet.
      const index=block.lastIndexOf('\n'+begin);
      if(index>=0){
        const offset=start+index+1;
        return {side,name,identity,offset,...boundary(fd,offset)};
      }
      at=start;
    }
  });
}

export function burstSite(line){
  const hit=/^(?:(?:[^\r\n]{1,512}?\.(?:cs|il))?\(\d{1,9},\s*\d{1,9}\):\s*)?Burst error (BC\d{4,5}):\s/.exec(line);
  if(!hit)return;
  // Return identifiers only. Compiler messages may include absolute paths,
  // call arguments or source text. A stack mentioning an error isn't one.
  const call=/\bin function ([\w.$+]{1,256})\(/.exec(line);
  const method=call?.[1].replace(/_[a-f\d]{8}\$BurstDirectCall\.Invoke$/i,'');
  const field=/\bField \x60([\w.]{1,160})\x60 of type \x60([\w.]{1,80})\x60 is not blittable\b/.exec(line);
  return {code:hit[1],...(method?{method}:{}),...(field?{nonBlittable:field[1],type:field[2]}:{})};
}

function inspect(root,start,stage,onStartup){
  const {side,name}=start;
  const trace=onStartup&&startupTrace(root,side,start.observedAt??start.offset);
  let count=0,began=false,completed=false,project=false;
  const sites=[];
  const descriptor=Buffer.from(path.join(root,'Library','Pipeline','.unity-pipeline-port')).toString('latin1');
  const delta=readLogDelta(root,start,(message,offset)=>{
    const line=message.trimEnd();
    trace?.line(line,offset);
    if(line===begin){
      if(stage==='before-test'){sites.length=0;count=0;}
      began=true;completed=false;project=false;
    }
    if(began&&line==='Pipeline: Descriptor written to '+descriptor)project=true;
    if(began&&/^Domain Reload Profiling:\s*\d+ms\b/.test(line))completed=true;
    if(!line.includes('Burst error BC'))return;
    const site=burstSite(line);
    if(!site)return;
    count++;
    if(sites.length<8&&!sites.some(s=>s.code===site.code&&s.method===site.method&&s.nonBlittable===site.nonBlittable))
      sites.push({...site,offset});
  },stage==='before-test'?limit:64*1024*1024,4096);
  if(stage==='before-test'&&(!began||!completed||!project||delta.state!=='clear'))return;
  if(delta.state!=='clear'&&delta.reason!=='No new Editor log bytes.')
    return {side,file:name,stage,state:'incomplete',reason:delta.reason};
  if(trace?.result()&&delta.state==='clear')onStartup(trace.result());
  return {side,file:name,stage,state:count?'observed':'clear',count,sites};
}

export function burstPreflight(root,{side,pid}){
  if(!Number.isSafeInteger(pid)||pid<1)return;
  const candidates=[];
  for(const name of ['Editor.log','EditorCli.log']){
    try{
      const initial=latestDomain(root,side,pid,name);
      if(!initial)continue;
      // Start the incremental read before the preflight ends. There is
      // no unobserved gap if a lazy compile logs another error now.
      const cursor=withLog(root,name,(fd,end,identity)=>{
        // A diagnostic may have started just before admission. Replay the
        // unfinished header so its suffix cannot be lost at the boundary.
        const start=Math.max(0,end-4096);
        const tail=bytes(fd,start,end-start),last=tail.lastIndexOf('\n');
        const offset=last<0&&start>0?end:start+last+1;
        return {side,name,identity,offset,observedAt:end,...boundary(fd,offset)};
      });
      if(cursor.identity!==initial.identity||cursor.offset<initial.offset)continue;
      const report=inspect(root,initial,'before-test');
      if(report)candidates.push({cursor,report});
    }catch{/* No trustworthy process/domain evidence for this file. */}
  }
  if(candidates.length===1)return candidates[0];
}

export function burstSince(root,cursor,onStartup){
  return inspect(root,cursor,'during-test',onStartup);
}

export function burstMessage(report){
  const {side,stage,sites}=report;
  const first=sites?.[0];
  if(!first)return side+' Burst evidence incomplete: '+report.reason;
  return [side,'Burst',first.code,first.method,first.nonBlittable&&
    (first.nonBlittable+' ('+first.type+') is not blittable.'),stage==='before-test'?
      'Current Editor domain. Test not started.':'During test. Discard this run.'].filter(Boolean).join(' ');
}

// Read only at a safe case boundary, before any new dispatch. Never wrap a
// poll, stop, listener restore or teardown. The worker independently rereads
// the full interval; a child cannot waive the final evidence check.
// A long-lived caller may observe two tickets at the exact same log
// offset. Never reuse the first one's failure for its successor.
let activeTicket;
const progress=new Map();
export function testBoundary(text=process.env.UNITY_QUEUE_TEST_INPUTS){
  if(!text)return;
  const {burst=[]}=JSON.parse(text);
  for(const {root,cursor,ticket} of burst){
    if(ticket!==activeTicket){activeTicket=ticket;progress.clear();}
    const key=JSON.stringify([root,cursor.identity,cursor.offset,cursor.hash]);
    const last=progress.get(key);
    if(last?.error)throw last.error;
    const poll=last?.poll??exceptionReader(root,cursor);
    const finding=poll();
    if(finding){
      const error=Object.assign(Error(exceptionMessage(finding)),{code:'repeated_editor_exception'});
      progress.set(key,{error});
      throw error;
    }
    const from=last?.cursor??cursor;
    progress.set(key,{poll,cursor:from});
    const tail=startEvidence(root,cursor.side,undefined,cursor.name);
    const report=burstSince(root,from);
    if(report.state!=='clear'){
      const error=Object.assign(Error(burstMessage(report)),{code:'burst_compile_error',burst:report});
      progress.set(key,{error});
      throw error;
    }
    if(!tail.missing&&tail.identity===cursor.identity&&tail.offset>=from.offset&&!tail.partial)
      progress.set(key,{cursor:tail,poll});
  }
}
