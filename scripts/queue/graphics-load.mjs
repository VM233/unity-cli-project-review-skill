// The test owner observes external graphics load. No Editor calls, polling
// subprocess per tick, process names, score adjustments or admission rules.
import {spawn} from 'node:child_process';
import {opendir,access} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const script=fileURLToPath(new URL('./graphics-load.py',import.meta.url));
const threshold=20,limit=8;
const foreground='foreground-3d',exclusive='fullscreen-d3d',other='external-3d';

// Use an installed interpreter, never PATH/current-directory resolution,
// Windows Store execution aliases, an installer or a shell.
export async function installedPython(){
  const local=process.env.LOCALAPPDATA,programs=process.env.ProgramFiles;
  for(const [base,folder] of [[local,'Python'],[local,'Programs/Python'],[programs,'']]){
    if(!base||!path.isAbsolute(base))continue;
    const root=path.join(base,folder);
    let entries;
    try{entries=await opendir(root);}catch{continue;}
    let seen=0;
    for await(const file of entries){
      if(++seen>128)break;
      if(!file.isDirectory()||!/^python(?:core-)?3\.?(?:[89]|1\d)(?:-64)?$/i.test(file.name))continue;
      const exe=path.join(root,file.name,'python.exe');
      try{await access(exe);return exe;}catch{/* An incomplete installation. */}
    }
  }
}

export function graphicsSummary(startedAt){
  const windows=[];
  let samples=0,intervals=0,coveredMs=0,omitted=0,previous=0,peak=null,focus=null,possible=false;
  function sample(at,from,value,focused,full){
    if(![at,from,value,focused,full].every(Number.isSafeInteger)||at<startedAt||at<=previous||
       from<0||from&&from!==previous||value< -1||value>100||focused< -1||focused>value||full<0||full>1)
      return false;
    previous=at;
    samples++;
    const measured=from>0&&at-from<=5000&&value>=0;
    if(measured){
      intervals++;
      coveredMs+=at-from;
      peak=Math.max(peak??0,value);
      if(focused>=0)focus=Math.max(focus??0,focused);
    }
    // Exclusive fullscreen is a point observation, not evidence about the
    // preceding interval. A foreground attribution needs both endpoints.
    if(measured&&focused>=threshold)add(foreground,from,at);
    else{
      if(measured&&value>=threshold)add(other,from,at);
      if(full)add(exclusive,at,at);
    }
    return true;
  }
  function add(signal,from,to){
    if(signal!==other)possible=true;
    const last=windows.at(-1);
    if(last?.signal===signal&&last.to===from)last.to=to;
    else{
      if(windows.length===limit){windows.splice(limit/2,1);omitted++;}
      windows.push({signal,from,to});
    }
  }
  return {sample,finish(endedAt,issue){
    const classification=possible?'possible-game':windows.length?other:intervals?'no-signal':'unknown';
    return {classification,startedAt,endedAt,samples,intervals,coveredMs,
      uncoveredMs:Math.max(0,endedAt-startedAt-coveredMs),thresholdPct:threshold,
      peakOther3DPct:peak,peakForeground3DPct:focus,windows,omittedWindows:omitted,
      issue:issue??(!intervals?(samples>1?'no-valid-counter-interval':'no-complete-interval'):undefined),
      note:classification==='possible-game'?
        'Other foreground 3D activity, possibly another game. Compare with a matched run. Timing impact is unproven.':
        classification===other?'Other 3D load observed. Neither gameplay nor timing impact is established.':
        classification==='no-signal'?'No high external 3D signal in sampled intervals. Other interference is possible.':
        'External graphics load unknown. Do not assume an uncontended run.'};
  }};
}

export function signalsDuring(summary,from,to){
  if(!summary||from==null||to<from)return;
  const matches=summary.windows.filter(w=>w.to>from&&(w.from<to||w.from===w.to&&w.from===to));
  if(matches.length)return [...new Set(matches.map(w=>w.signal))];
}

// Associate the global extrema only. A case with no overlap can still be
// under pressure. Keep a crossing measurement visible on both sides.
export function memoryDuring(summary,from,to){
  if(!summary?.memory||from==null||to<from)return;
  const {minimum,systemPagesInput:pages}=summary.memory;
  const low=minimum&&minimum.at>from&&minimum.at<=to;
  const peak=pages?.peakPerSecond>0&&pages.to>from&&pages.from<to;
  if(low||peak)return {...(low?{minimumFreeMiB:minimum.freeMiB}:{}),
    ...(peak?{peakSystemPagesInputPerSecond:pages.peakPerSecond}:{})};
}

// One bounded summary per script. Working sets may share pages. Private
// commit is not resident memory, and Pages Input/sec is system-wide.
function memorySummary(roles,startedAt){
  const editors=Object.create(null);
  const pages={intervals:0,coveredMs:0,peakPerSecond:null};
  let samples=0,previous=0,minimum;
  function sample(at,values){
    const from=previous;
    previous=0;
    if(values.length!==2+roles.length*2||values.some(v=>!Number.isSafeInteger(v)||v< -1||v>0xffffffff))return;
    previous=at;
    samples++;
    const [rate,freeMiB]=values;
    const low=freeMiB>=0&&(!minimum||freeMiB<minimum.freeMiB);
    if(low)minimum={at,freeMiB};
    if(from&&at>from&&at-from<=5000&&rate>=0){
      pages.intervals++;
      pages.coveredMs+=at-from;
      if(pages.peakPerSecond==null||rate>pages.peakPerSecond)
        Object.assign(pages,{peakPerSecond:rate,from,to:at,freeMiB:freeMiB>=0?freeMiB:null});
    }
    for(const [i,side] of roles.entries()){
      const working=values[2+i*2],commit=values[3+i*2];
      if(working<0||commit<0)continue;
      const stats=editors[side]??={samples:0,firstAt:at,firstWorkingSetMiB:working,firstPrivateCommitMiB:commit};
      stats.samples++;
      stats.lastAt=at;
      stats.lastWorkingSetMiB=working;
      stats.lastPrivateCommitMiB=commit;
      stats.peakWorkingSetMiB=Math.max(stats.peakWorkingSetMiB??0,working);
      stats.peakPrivateCommitMiB=Math.max(stats.peakPrivateCommitMiB??0,commit);
      if(low)(minimum.editors??=Object.create(null))[side]={workingSetMiB:working,privateCommitMiB:commit};
    }
  }
  return {sample,finish(endedAt){
    if(!samples)return;
    return {samples,editors,minimum,systemPagesInput:{...pages,
      uncoveredMs:Math.max(0,endedAt-startedAt-pages.coveredMs)}};
  }};
}

export function observeGraphics(editors,untrackedPlayer=false,
    {platform=process.platform,python=installedPython,launch=spawn,now=Date.now}={}){
  const startedAt=now(),clock=graphicsSummary(startedAt);
  const roles=Object.keys(editors??{}),pids=roles.map(role=>editors[role].pid);
  const memory=memorySummary(roles,startedAt);
  let task,busy=false,output='',summary,issue;
  function disconnect(){
    if(!task)return;
    const child=task;
    task=undefined;
    child.stdin?.end();
    // Reap only our own observer. Never await a slow driver during teardown.
    if(child.pid&&child.exitCode==null&&child.signalCode==null)child.kill();
  }
  function failed(reason){
    issue??=reason;
    disconnect();
  }
  function sample(){
    if(!task||busy||summary||issue)return;
    busy=true;
    task.stdin.write('sample\n');
  }
  function accept(chunk){
    if(summary||issue)return;
    output+=chunk;
    if(!busy||output.length>192||/[^0-9 \r\n-]/.test(output))return failed('invalid-sample');
    if(!output.includes('\n'))return;
    const line=output.trimEnd();
    if(!/^\d+ \d+ -?\d+ -?\d+ [01](?: -?\d+)*$/.test(line))return failed('invalid-sample');
    const values=line.split(' ').map(Number);
    if(values[0]>now()||!clock.sample(...values.slice(0,5)))return failed('invalid-sample');
    memory.sample(values[0],values.slice(5));
    busy=false;
    output='';
  }
  async function begin(){
    if(platform!=='win32')return failed('unsupported-platform');
    if(untrackedPlayer)return failed('untracked-test-player');
    if(!pids.length||pids.some(pid=>!Number.isSafeInteger(pid)||pid<=0))return failed('unbound-editor');
    const exe=await python();
    if(summary)return;
    if(!exe)return failed('python-unavailable');
    task=launch(exe,['-I','-B','-S','-u',script,...pids.map(String)],{
      cwd:path.dirname(script),windowsHide:true,stdio:['pipe','pipe','ignore'],
      env:{SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,EDITOR_SAMPLE_FROM:String(startedAt)}
    });
    const error=()=>failed('observer-unavailable');
    task.on('error',error);
    task.once('close',()=>{task=undefined;if(!summary)error();});
    task.stdin.on('error',error);
    task.stdout.on('error',error).setEncoding('utf8').on('data',accept);
    sample();
  }
  begin().catch(()=>failed('observer-unavailable'));
  return {sample,finish(){
    if(!summary){
      summary=clock.finish(now(),issue);
      const footprint=memory.finish(summary.endedAt);
      if(footprint)summary.memory=footprint;
      disconnect();
    }
    return summary;
  }};
}
