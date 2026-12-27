// C#'s up_to_date verdict says nothing about Burst direct calls. Bind to
// the current Editor process and loaded domain, not the last queue ticket.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {startupTrace} from './test-context.mjs';
import {deviceReader,deviceMessage} from './device-loss.mjs';
import {exceptionReader,exceptionMessage} from './repeated-exceptions.mjs';
import path from 'node:path';
import {boundary,withLog,readLogDelta,startEvidence,forcedWait} from './test-evidence.mjs';

const limit=16*1024*1024,chunk=128*1024;
const begin='Begin MonoManager ReloadAssembly';
function bytes(fd,offset,size){
  const data=Buffer.allocUnsafe(size);
  if(fs.readSync(fd,data,0,size,offset)!==size)throw Error('Short log read');
  return data.toString('latin1');
}

// Inspect only the startup argument block. Never open an arbitrary location
// from a log line: the two project-local filenames are the entire allowlist.
function logArguments(header,root,name){
  const block=/^COMMAND LINE ARGUMENTS:\r?\n([\s\S]*?)^Successfully changed project path to:/m.exec(header);
  if(!block)return {};
  const args=Buffer.from(block[1],'latin1').toString('utf8').split(/\r?\n/);
  let project=false,log=false;
  for(const [i,key] of args.entries()){
    if(!/^-(?:projectpath|logfile)$/i.test(key))continue;
    const value=args[i+1]?.replace(/^"(.*)"$/,'$1');
    if(!value||!path.isAbsolute(value))return {conflict:true};
    if(key.toLowerCase()==='-projectpath'){
      if(project||path.relative(root,value)!=='')return {conflict:true};
      project=true;
    }else{
      if(log||path.relative(path.join(root,'Logs',name),value)!=='')return {conflict:true};
      log=true;
    }
  }
  const changed=/^Successfully changed project path to:[ \t]*([^\r\n]+)$/m.exec(header);
  const resolved=changed&&Buffer.from(changed[1],'latin1').toString('utf8').trim();
  const defaultProject=project&&!log&&name==='Editor.log'&&!!resolved&&path.isAbsolute(resolved)&&path.relative(root,resolved)==='';
  return {explicit:project&&log,defaultProject};
}

function latestDomain(root,side,pid,name,matches){
  return withLog(root,name,(fd,end,identity)=>{
    const header=bytes(fd,0,Math.min(end,512*1024));
    const info=/^##utp:\{"type":"ProjectInfo",[^\r\n]{0,256}?"processId":(\d+),/m.exec(header);
    const upm=/^\[Package Manager\] Connected to IPC stream "Upm-(\d+)"/m.exec(header);
    if(!(info||upm)||info&&+info[1]!==pid||upm&&+upm[1]!==pid)return;
    const match={name,identity,...logArguments(header,root,name),offset:end,...boundary(fd,end)};
    matches.push(match);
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
    if(lower>0)match.outgrown=true;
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

// Observe the bounded, already-bound test delta. Native crash reports can
// contain many module paths before the stack. Keep only known operations
// and project-local source locations, never arguments or raw dump text.
function crashTrace(root){
  let found,stack=false,ended=false;
  return {
    line(text,offset){
      if(ended)return;
      if(text==='COMMAND LINE ARGUMENTS:'||text.startsWith('##utp:{"type":"ProjectInfo",')){
        found=undefined;stack=false;ended=true;return;
      }
      if(!found){
        if(text==='Crash!!!')found={offset,operations:[],frames:[]};
        return;
      }
      if(!stack){
        stack=/^=+ OUTPUTTING STACK TRACE =+$/.test(text);
        return;
      }
      if(/^=+ END OF STACKTRACE =+$/.test(text)){ended=true;return;}
      if(!/^0x[\da-f]+ \(/i.test(text))return;
      const operation=/\bUnsafeUtility(?:_CUSTOM_|:{1,2})FreeTracked\b/.test(text)?'UnsafeUtility.FreeTracked':
        /\bUnity\.Collections\.NativeArray[^ ]{0,256}:Dispose /.test(text)?'NativeArray.Dispose':null;
      if(operation&&!found.operations.includes(operation))found.operations.push(operation);
      if(found.frames.length===6)return;
      const m=/^0x[\da-f]+ \([^\r\n)]{1,128}\) \[([^\]\r\n]{1,1024}\.cs):([1-9]\d{0,7})\] ([^\s]{1,512}) \(/i.exec(text);
      if(!m)return;
      const absolute=Buffer.from(m[1],'latin1').toString('utf8');
      if(!path.isAbsolute(absolute)||absolute.split(/[\\/]/).includes('..'))return;
      const file=path.relative(root,absolute).replaceAll('\\','/');
      if(!/^Assets\/[\p{L}\p{N}_.() /-]{1,480}\.cs$/u.test(file))return;
      const method=/>g__([A-Za-z_]\w{0,95})\|/.exec(m[3])?.[1]??/:([A-Za-z_]\w{0,95})$/.exec(m[3])?.[1];
      found.frames.push({file,line:Number(m[2]),...(method?{method}:{})});
    },
    result:()=>stack&&found?.frames.length?found:undefined
  };
}

// An earlier worker may have recorded the bound log but no crash frames.
// A small closed log can give the owner a clue until the next launch.
// Never use this weaker evidence for admission, recovery or a verdict.
function closedLogTrace(root,row,entry,report,pid){
  const {side,file}=report,until=entry.restoration?.finishedAt;
  if(entry.crashWatch||row.state!=='review'||row.reason!==side+' Editor closed. Open the project first.'||
     report.stage!=='during-test'||report.state!=='clear'||!Number.isSafeInteger(row.started)||
     !Number.isSafeInteger(until)||until<row.started)return;
  try{
    return withLog(root,file,(fd,end)=>{
      const modified=fs.fstatSync(fd).mtimeMs;
      if(!Number.isFinite(modified)||modified<row.started||modified>until||end>1024*1024)return;
      const data=bytes(fd,0,end);
      if(data.indexOf('COMMAND LINE ARGUMENTS:')!==data.lastIndexOf('COMMAND LINE ARGUMENTS:')||
         !logArguments(data,root,file).explicit)return;
      const headers=[...data.matchAll(/^##utp:(\{"type":"ProjectInfo",.{1,8192}\})\r?$/gm)];
      if(headers.length!==1)return;
      const info=JSON.parse(headers[0][1]);
      if(info.processId!==pid||!Number.isSafeInteger(info.time)||info.time<=0||info.time>row.started)return;
      const markers=[...data.matchAll(/^Crash!!!\r?$/gm)];
      if(markers.length!==1||markers[0].index<=headers[0].index)return;
      const trace=crashTrace(root);
      for(const line of data.slice(markers[0].index).split(/\r?\n/))trace.line(line.trimEnd(),markers[0].index);
      const final=fs.fstatSync(fd);
      if(final.size===end&&final.mtimeMs===modified)return trace.result();
    });
  }catch{/* The original instance log may already have rotated. */}
}

// Older workers saved the filename and PID but no live device observation.
// Only on explicit owner status, look for a terminal diagnostic on that
// instance. No byte cursor survives, so this cannot affect the ticket.
export function deviceLogHint(roots,detail){
  if(!detail.mine||!detail.review?.nativePending||detail.gpuDeviceLoss||
     !Number.isSafeInteger(detail.startedAt)||!Number.isSafeInteger(detail.review.entered))return;
  for(const {side,file,stage} of detail.burst??[]){
    const pid=detail.initialEditors?.[side]?.pid,root=roots[side];
    if(!root||stage!=='during-test'||!Number.isSafeInteger(pid)||pid<1)continue;
    try{
      const hint=withLog(root,file,(fd,end)=>{
        const modified=fs.fstatSync(fd).mtimeMs;
        if(!Number.isFinite(modified)||modified<detail.startedAt||modified>detail.review.entered||end>2*1024*1024)return;
        const data=bytes(fd,0,end);
        if(data.indexOf('COMMAND LINE ARGUMENTS:')!==data.lastIndexOf('COMMAND LINE ARGUMENTS:')||
           !logArguments(data,root,file).explicit)return;
        const headers=[...data.matchAll(/^##utp:(\{"type":"ProjectInfo",.{1,8192}\})\r?$/gm)];
        if(headers.length!==1)return;
        const info=JSON.parse(headers[0][1]);
        if(info.processId!==pid||!Number.isSafeInteger(info.time)||info.time<=0||info.time>detail.startedAt)return;
        const from=Math.max(data.lastIndexOf('\n',Math.max(0,end-65536))+1,headers[0].index+headers[0][0].length);
        let result;
        const read=deviceReader({side,name:file,waitFrom:from},fault=>{result=fault;});
        for(const line of data.slice(from).matchAll(/^([^\r\n]*)\r?\n/gm))read(line[1],from+line.index);
        if(!result||data.slice(result.fatalOffset).trimEnd().includes('\n'))return;
        const final=fs.fstatSync(fd);
        if(final.size===end&&final.mtimeMs===modified)return {...result,pid,binding:'instance-log-only',
          advice:'Last message in the original Editor log. Timing within this test is not proven. Verify original receipts before recovery.'};
      });
      if(hint)return hint;
    }catch{/* Rotated or unbound logs are not evidence. */}
  }
}

export function editorCrashes(roots,row,entry,reports){
  if(!entry||!reports)return;
  const results=[];
  for(const report of reports){
    const {side,file,crash}=report,pid=entry.initialEditors?.[side]?.pid;
    if(!roots[side]||!Number.isSafeInteger(pid)||pid<1)continue;
    const trace=crash??closedLogTrace(roots[side],row,entry,report,pid);
    if(trace)results.push({side,pid,file,binding:crash?'test-delta':'instance-log',...trace,
      advice:'Inspect the first project frame before restarting. Keep the original ticket and verify recovery.'});
  }
  return results.length?results:undefined;
}

function inspect(root,start,stage,onStartup){
  const {side,name}=start;
  const trace=onStartup&&startupTrace(root,side,start.observedAt??start.offset);
  let count=0,began=false,completed=false,project=false,waits;
  // Only the final owner read (or an early release) observes waits. Never
  // copy a replayed partial line from the Burst cursor into this interval.
  const waitFrom=onStartup&&stage==='during-test'?start.waitFrom:undefined;
  const crash=waitFrom===undefined?undefined:crashTrace(root);
  const sites=[];
  const descriptor=Buffer.from(path.join(root,'Library','Pipeline','.unity-pipeline-port')).toString('latin1');
  const delta=readLogDelta(root,start,(message,offset,_raw,complete)=>{
    const line=message.trimEnd();
    trace?.line(line,offset);
    if(crash&&offset>=waitFrom&&complete)crash.line(line,offset);
    if(waitFrom!==undefined&&offset>=waitFrom&&complete&&line.startsWith('[ForcedWait] ')){
      const event=forcedWait(line,true);
      if(event){
        waits??={count:0,maxElapsedMs:0,samples:[]};
        waits.count++;
        waits.maxElapsedMs=Math.max(waits.maxElapsedMs,event.elapsedMs);
        if(waits.samples.length<8)waits.samples.push({offset,...event});
      }
    }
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
  return {side,file:name,stage,state:count?'observed':'clear',count,sites,...(waits?{waits}:{}),
    ...(delta.state==='clear'&&crash?.result()?{crash:crash.result()}:{})};
}

export function editorPreflight(root,{side,pid},marker){
  if(!Number.isSafeInteger(pid)||pid<1)return {};
  const candidates=[],matches=[];
  for(const name of ['Editor.log','EditorCli.log']){
    try{
      const initial=latestDomain(root,side,pid,name,matches);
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
      if(report)candidates.push({cursor,report,initial});
    }catch{/* No trustworthy process/domain evidence for this file. */}
  }
  const candidate=candidates.length===1?candidates[0]:undefined;
  const burst=candidate&&{cursor:candidate.cursor,report:candidate.report};
  // A watch needs an unambiguous process and project. A long session can
  // outgrow the domain scan, but its explicit launch arguments still bind
  // the log. Such a header alone never certifies a clean Burst domain.
  const match=matches.length===1?matches[0]:undefined;
  const domain=match&&burst?.cursor.name===match.name&&burst.cursor.identity===match.identity;
  // An older reload can fall outside the bounded history. Independently
  // bind NEW bytes to one launch, without vouching for anything before it.
  let tail;
  if(!burst&&match?.outgrown&&!match.conflict&&(match.explicit||match.defaultProject)){
    const cursor=startEvidence(root,side,undefined,match.name,match);
    if(!cursor.missing)tail={...cursor,waitFrom:cursor.offset,tailOnly:true};
  }
  const binding=match&&!match.conflict&&(domain||match.explicit||tail)?match:undefined;
  if(domain&&binding)burst.cursor.waitFrom=burst.cursor.observedAt;
  const identity=domain&&binding?createHash('sha256').update(JSON.stringify(
    [root,pid,candidate.initial.name,candidate.initial.identity,candidate.initial.offset,candidate.initial.hash])).digest('hex'):undefined;
  return {burst,binding:marker?binding:undefined,domain:identity,tail};
}

export function burstSince(root,cursor,onStartup){
  const report=inspect(root,cursor,'during-test',onStartup);
  return onStartup&&cursor.tailOnly&&report.state==='clear'?{...report,state:'unavailable',interval:'clear'}:report;
}

export function burstMessage(report){
  const {side,stage,sites}=report;
  const first=sites?.[0];
  if(!first)return side+' Burst evidence incomplete: '+report.reason;
  return [side,'Burst',first.code,first.method,first.nonBlittable&&
    (first.nonBlittable+' ('+first.type+') is not blittable.'),stage==='after-compile'?
      'C# passed. Burst failed in the current Editor domain.':stage==='before-compile'?
      'Same inputs and active domain as #'+report.confirmedBy+'. Compile and test not started.':stage==='before-test'?
      'Current Editor domain. Test not started.':'During test. Discard this run.'].filter(Boolean).join(' ');
}

// Only a matching process, the latest completed domain and one unambiguous
// project log can implicate a compiler. No raw log, path or CLI secret is
// used as a notice. A checkpoint's intermediate diagnostics stay private.
const noticeLifetime=24*60*60*1000;
const has=(db,table)=>!!db.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
function remember(db,id,{domain,burst},guard){
  if(!domain||!burst)return;
  const {side,state,sites}=burst.report;
  const failed=state==='observed';
  const summary=failed?JSON.stringify(sites.map(({offset,...site})=>site)):null;
  db.sql(`INSERT INTO burst_notices(side,id,observed,domain,summary,guard) VALUES(?,?,?,?,?,?)
    ON CONFLICT(side) DO UPDATE SET id=excluded.id,observed=excluded.observed,domain=excluded.domain,
    summary=excluded.summary,guard=excluded.guard`).run(side,id,Date.now(),domain,summary,
      failed&&guard?JSON.stringify(guard):null);
}

export function afterCompileBurst(db,id,roots,editors,checkpoint=false){
  let first;
  for(const editor of editors){
    if(!editor.stable||editor.playing!==false||editor.paused!==false||!Object.hasOwn(roots,editor.side))continue;
    const check=editorPreflight(roots[editor.side],editor);
    if(!check.domain)continue;
    if(!checkpoint)remember(db,id,check);
    const report={...check.burst.report,stage:'after-compile'};
    if(report.state!=='observed')continue;
    db.recordBurst(id,report);
    first??=report;
  }
  return first&&burstMessage(first);
}

// inputRevision already hashes project metadata independently from the
// runner. Never substitute an earlier test result or an ordinary file stamp.
export function testStamp(trace){
  const valid=value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
  if(valid(trace?.metadata)&&valid(trace.sources))return trace.metadata+'.'+trace.sources;
}

export function noticeTestBurst(db,job,check,inputs){
  // The owning test verified the complete version again before this
  // observation. Only its idle, actually compiled sides can supply evidence.
  const compiler=inputs instanceof Map&&inputs.get(check.burst?.report.side)?.stamp;
  remember(db,job.id,check,compiler?{compiler}:null);
}

// Re-read the original log before rejecting a duplicate. This cache can
// only prevent dispatch. Neither a match nor a miss can authorize Play.
export function repeatedBurst(db,job,roots,editors,inputs){
  if(!(inputs instanceof Map))return;
  let first;
  for(const editor of editors){
    const input=inputs.get(editor.side);
    if(!input||input.pid!==editor.pid)continue;
    const prior=db.sql(`SELECT b.domain,b.guard,j.seq FROM burst_notices b JOIN jobs j ON j.id=b.id
      WHERE b.side=? AND b.observed>? AND b.guard IS NOT NULL AND j.state='failed'`)
      .get(editor.side,Date.now()-noticeLifetime);
    if(!prior)continue;
    const guard=JSON.parse(prior.guard);
    if(guard.compiler!==input.stamp)continue;
    const {domain,burst}=editorPreflight(roots[editor.side],editor);
    if(!domain||domain!==prior.domain||burst.report.state!=='observed')continue;
    const report={...burst.report,stage:'before-compile',confirmedBy:prior.seq};
    db.recordBurst(job.id,report);
    first??=report;
  }
  return first&&burstMessage(first);
}

// Resolve possible contacts by exact class/field type basename among live
// C# registrations. A name match is neither authorship nor a write permit.
export function burstNotices(db,sides,owner,now=Date.now()){
  if(!has(db,'burst_evidence'))return [];
  const current=has(db,'burst_notices'),claims=has(db,'file_claims'),items=[];
  for(const side of sides){
    const row=current&&db.sql(`SELECT j.seq,j.owner,b.observed,b.summary FROM burst_notices b
      JOIN jobs j ON j.id=b.id WHERE b.side=? AND b.observed>?`).get(side,now-noticeLifetime);
    // Old workers provide a tip for the writer only, never a replay guard.
    const prior=!row&&db.sql(`SELECT j.seq,j.owner,j.finished AS observed,b.summary FROM burst_evidence b
      JOIN jobs j ON j.id=b.id WHERE b.side=? AND j.finished>? AND j.kind<>'migration'
      ORDER BY j.finished DESC,j.seq DESC LIMIT 1`).get(side,now-noticeLifetime);
    if(!(row||prior)?.summary)continue;
    const report=prior&&JSON.parse(prior.summary);
    const sites=row?JSON.parse(row.summary):report.stage==='before-test'&&report.state==='observed'?
      report.sites.map(({offset,...site})=>site):[];
    if(!sites.length)continue;
    const names=new Set();
    for(const site of sites)for(const key of [site.method,site.nonBlittable]){
      const type=key?.split(/[.+]/).at(-2);
      if(type&&/^\w{1,128}$/.test(type))names.add(type.toLowerCase()+'.cs');
    }
    const candidates=claims&&names.size?db.sql(`SELECT path,owner FROM file_claims WHERE side=? AND expires>?
      AND EXISTS (SELECT 1 FROM json_each(?) n WHERE substr(name,-length(n.value)-1)='/'||n.value)
      ORDER BY owner=? DESC,name,owner LIMIT 32`).all(side,now,JSON.stringify([...names]),owner):[];
    const {seq,observed,owner:reporter}=row||prior;
    items.push({side,seq,observed,sites,candidates,legacy:!!prior,
      reportedByMe:reporter===owner,mine:candidates.some(c=>c.owner===owner)});
  }
  return items;
}

// Read only at a safe case boundary, before any new dispatch. Never wrap a
// poll, stop, listener restore or teardown. The worker independently rereads
// the full interval; a child cannot waive the final evidence check.
// A long-lived caller may observe two tickets at the exact same log
// offset. Never reuse the first one's failure for its successor.
let activeTicket;
const progress=new Map();
export function testBoundary(text=process.env.UNITY_QUEUE_TEST_INPUTS,atBoundary){
  if(!text)return;
  const {burst=[]}=JSON.parse(text);
  for(const {root,cursor,ticket} of burst){
    if(ticket!==activeTicket){activeTicket=ticket;progress.clear();}
    const key=JSON.stringify([root,cursor.identity,cursor.offset,cursor.hash]);
    const last=progress.get(key);
    if(last?.error)throw last.error;
    const device=last?.device??{};
    const poll=last?.poll??exceptionReader(root,cursor,undefined,false,undefined,fault=>{device.fault=fault;});
    const finding=poll();
    if(device.fault){
      const error=Object.assign(Error(deviceMessage(device.fault)),{code:'fatal_editor_exception',gpuDeviceLoss:device.fault});
      progress.set(key,{error});
      throw error;
    }
    if(finding){
      const error=Object.assign(Error(exceptionMessage(finding)),{code:finding.fatal?'fatal_editor_exception':'repeated_editor_exception'});
      progress.set(key,{error});
      throw error;
    }
    const from=last?.cursor??cursor;
    progress.set(key,{poll,cursor:from,device});
    const tail=startEvidence(root,cursor.side,undefined,cursor.name);
    const report=burstSince(root,from);
    if(report.state!=='clear'){
      const error=Object.assign(Error(burstMessage(report)),{code:'burst_compile_error',burst:report});
      progress.set(key,{error});
      throw error;
    }
    if(!tail.missing&&tail.identity===cursor.identity&&tail.offset>=from.offset&&!tail.partial){
      progress.set(key,{cursor:tail,poll,device});
      atBoundary?.(ticket,root,tail);
    }
  }
}
