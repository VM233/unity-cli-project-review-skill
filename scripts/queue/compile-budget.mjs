import os from 'node:os';

export const MiB=1024**2;
export const minimumFree=4096*MiB;
export const recoveredFree=minimumFree+1024*MiB;
// Read-only labels for receipts from workers already running during an update.
const memoryReason='Less than 4 GiB available. Recheck for 5 GiB across three 2-second samples.';
const reloadReason='Low memory during domain reload.';
const serialWaitReason='Critical memory at serial handoff.';
const serialLimitMs=20000;
export const availableBytes=()=>Math.min(os.freemem(),process.availableMemory());

function physicalMiB(){
  try{
    const free=os.freemem();
    if(Number.isSafeInteger(free)&&free>=0)return Math.floor(free/MiB);
  }catch{/* Optional diagnostics. */}
}

export function testPhysicalReading(){
  const freeMiB=physicalMiB(),belowMiB=minimumFree/MiB;
  if(freeMiB!==undefined)return {freeMiB,belowMiB,low:freeMiB<belowMiB};
}

// Diagnostics only. Observe physical free memory without subtracting reservations
// or changing the launch budget. A tick never issues a command or writes SQLite.
// Split observations at recovery, read failures, idle gaps and delayed timers.
export function physicalSamples(timing,now,phaseOf,worker){
  const intervalMs=2000,belowMiB=minimumFree/MiB;
  const data=timing.physicalMemory={intervalMs,belowMiB,samples:0,lowSamples:0,stepMinimumMiB:{},lowWindows:[]};
  let window;
  function sample(step,at){
    if(!step)return;
    worker?.(step,at);
    const free=physicalMiB();
    if(!Number.isSafeInteger(free)||free<0||!Number.isFinite(at)){
      data.missed=(data.missed??0)+1;
      window=undefined;
      return;
    }
    if(data.samples&&at===data.latestAt&&step===data.latestStep&&free===data.latestMiB)return;
    if(!data.samples||free<data.minimumMiB){
      data.minimumMiB=free;
      data.minimumAt=at;
      data.minimumStep=step;
    }
    const minima=data.stepMinimumMiB;
    minima[step]=Math.min(minima[step]??free,free);
    data.latestAt=at;
    data.latestStep=step;
    data.latestMiB=free;
    data.samples++;
    const phase=phaseOf(step);
    const group=(data.byPhase??={})[phase]??={samples:0,lowSamples:0,minimumMiB:free};
    group.samples++;
    group.minimumMiB=Math.min(group.minimumMiB,free);
    if(free<belowMiB)group.lowSamples++;
    if(free>=belowMiB){window=undefined;return;}
    data.lowSamples++;
    if(!window||at<window.lastAt||at-window.lastAt>intervalMs*1.5){
      if(data.lowWindows.length===8){
        data.lowWindows.splice(4,1);
        data.omittedWindows=(data.omittedWindows??0)+1;
      }
      window={firstAt:at,lastAt:at,minimumMiB:free,minimumAt:at,minimumStep:step};
      data.lowWindows.push(window);
    }
    window.lastAt=at;
    if(free<window.minimumMiB)Object.assign(window,{minimumMiB:free,minimumAt:at,minimumStep:step});
  }
  function watch(current,observe){
    const timer=setInterval(()=>{
      const step=current(),at=now();
      sample(step,at);
      observe?.(step,at);
    },intervalMs);
    timer.unref?.();
    return ()=>clearInterval(timer);
  }
  return {sample,watch};
}

const pressureLabel='Paired reload pressure';
export const reserveMiB=(recoveredFree-minimumFree)/MiB;

function pressureLevel(freeMiB){
  return freeMiB==null?'unknown':freeMiB<reserveMiB?'critical':freeMiB<minimumFree/MiB?'low':'normal';
}

// Read-only PID existence is a hint. It cannot establish identity, progress
// or permission to reap a worker. Never consult historical CLI PIDs after exit.
export function workerObservation(row,compilers,freeMiB,present){
  function state(pid){
    if(!Number.isSafeInteger(pid)||pid<=0)return 'unknown';
    try{return present(pid)?'present':'missing';}
    catch{return 'unknown';}
  }
  const commands=[];
  for(const {pid,side,phase,timing} of compilers){
    if(!pid||!(phase==='compiling'||phase==='confirming'&&timing?.step==='recompile_status'))continue;
    commands.push({side,state:state(pid)});
  }
  const pressure=pressureLevel(freeMiB);
  return {seq:row.seq,pressure,freeMiB,worker:state(row.pid),...(row.child?{child:state(row.child)}:{}),
    ...(commands.length?{commands}:{})};
}

export function workerLabel(observed){
  if(!observed)return '';
  const {pressure,worker,child,commands=[]}=observed;
  return ['pressure='+pressure,'worker='+worker,child&&'child='+child,
    ...commands.map(c=>c.side+'-cli='+c.state)].filter(Boolean).join(' ');
}

// Expose a fixed vocabulary from the latest committed observation. A
// repeated status call, a timer or memory pressure is not a reload milestone.
function reloadStage({reloadProgress:p,reloadSamples:s}){
  if(s?.unloadedAt!=null)return 'unloaded';
  if(s?.unloadAt!=null)return 'unloading';
  if(s?.refreshAt!=null)return 'refresh';
  if(s?.domainAt!=null)return 'domain';
  if(s?.serverAt!=null||p?.serverAt!=null)return 'server_start';
  if(['assembly_updated','announced','stopped','plugins','modes','types'].includes(p?.stage))return p.stage;
}

export function compilationMilestone(activity){
  if(!activity)return null;
  return {seq:activity.seq,steps:activity.steps.map(({side,phase,reloadStage,postCliElapsedMs})=>
    ({side,phase,reloadStage,afterCli:postCliElapsedMs!=null}))};
}

// Live display only. Never turn a historical admission reason or a low
// physical memory sample into a new dependency on the peer.
export function compilerActivity(seq,compilers){
  const steps=[];
  for(const {side,phase,reason,timing} of compilers){
    const peer=timing?.peerCheck?.step;
    const step=peer||timing?.step||undefined;
    const active=['waiting','preparing','compiling','confirming'].includes(phase);
    if(!active&&!step)continue;
    const recovery=!peer&&step&&Number.isSafeInteger(timing?.cliExitedAt);
    steps.push({side,phase:active?phase:peer?'rechecking':'verifying',step,
      ...(recovery?{postCliElapsedMs:Math.max(0,Date.now()-timing.cliExitedAt),
        probes:Number.isSafeInteger(timing.probes)?timing.probes:0,reloadStage:reloadStage(timing)}:{}),
      ...(phase==='waiting'&&reason?.startsWith(serialWaitReason)?{waitingFor:'serial-reserve'}:
        phase==='waiting'&&reason?.startsWith(reloadReason)?{waitingFor:'memory-or-reload'}:
        phase==='waiting'&&(reason?.includes(memoryReason)||reason?.includes(pressureLabel))?{waitingFor:'memory-or-peer'}:{})});
  }
  if(!steps.length)return;
  const freePhysicalMiB=physicalMiB();
  const serial=steps.some(step=>step.waitingFor==='serial-reserve');
  const recovery=!serial&&steps.some(step=>step.waitingFor)&&compilers.find(c=>c.timing?.admission)?.timing.admission.recoveryFloorMiB;
  return {seq,steps,freePhysicalMiB,...(serial?{serialFloorMiB:reserveMiB,serialLimitMs}:{}),
    ...(Number.isSafeInteger(recovery)?{recoveryFloorMiB:recovery}:{})};
}

export function compilerActivityLabel(activity){
  if(activity)return '#'+activity.seq+' '+activity.steps.map(({side,phase,step,waitingFor,reloadStage})=>
    [side,phase,waitingFor,step,reloadStage&&'reload='+reloadStage].filter(Boolean).join(' ')).join(', ')+
    (activity.recoveryFloorMiB?' recovery-floor='+activity.recoveryFloorMiB+'MiB':'')+
    (activity.serialFloorMiB?' serial-floor='+activity.serialFloorMiB+'MiB limit='+activity.serialLimitMs/1000+'s':'');
}

// One diagnostic physical reading per status snapshot. A running older
// worker can still report a memory wait until its current pass ends.
export function compilerWait(activity){
  if(!activity?.steps.some(s=>s.waitingFor||s.postCliElapsedMs!=null))return;
  const free=activity.freePhysicalMiB;
  const memory='physical-free='+(free==null?'unknown':free+'MiB')+' pressure='+pressureLevel(free);
  return compilerActivityLabel(activity)+' '+memory;
}

export function liveCompilerReason(reason,activity){
  const wait=compilerWait(activity);
  return wait?[reason,wait].filter(Boolean).join(' '):reason;
}

// A Player build may change subtarget and compile inside Unity without
// launching a queue recompile process. Arbitrate separate one-role tickets
// before either takes its final Editor snapshot. Only the short decision is
// atomic. No external command, probe or sleep runs under the database lock.
export function playerAdmission(db,id,token,now=Date.now(),free=availableBytes()){
  return db.transaction(()=>{
    const job=db.read(id);
    if(job.state!=='checking'||!db.ownsWorker(id,token))return;
    const peer=db.sql(`SELECT j.seq,CASE WHEN b.id IS NOT NULL THEN
          CASE WHEN j.requested='native' THEN 'player-native'
            WHEN r.id IS NOT NULL THEN 'player-restoring' ELSE 'player' END
        ELSE c.phase END AS phase
      FROM jobs j LEFT JOIN player_admissions b ON b.id=j.id AND b.admitted=1
      LEFT JOIN player_results r ON r.id=j.id
      LEFT JOIN editor_compilers c ON c.id=j.id LEFT JOIN compiler_times t ON t.id=c.id AND t.side=c.side
      WHERE j.finished IS NULL AND (j.mask & ?)=0 AND j.state IN ('checking','running','finishing')
        AND (b.id IS NOT NULL OR c.phase IN ('preparing','compiling','confirming') OR
          (c.phase='succeeded' AND json_extract(t.timing,'$.cliStatus')='completed'
            AND json_extract(t.timing,'$.verifiedAt') IS NULL AND json_extract(t.timing,'$.step') IS NOT NULL))
      ORDER BY j.seq LIMIT 1`).get(job.mask);
    const prior=db.playerAdmission(id);
    const pending=db.pendingBytes(now);
    const availableMiB=Math.max(0,Math.floor((free-pending)/MiB));
    const since=prior?.mode==='waiting'?prior.since:now;
    const elapsedMs=Math.max(0,now-since);
    const floorMiB=peer?(prior?.mode==='waiting'?recoveredFree:minimumFree)/MiB:reserveMiB;
    const recovered=peer&&prior?.mode==='waiting'&&availableMiB>=floorMiB?
      (prior.recovered??0)+Number(now-prior.at>=2000):0;
    const defer=peer?(prior?.mode==='waiting'?recovered<3:availableMiB<floorMiB):
      prior?.mode==='waiting'&&availableMiB<floorMiB;
    // A known in-flight operation has not yet released its working set.
    // Use the Editor recovery window only during that overlap. The budget
    // never restarts across phase changes or a different peer.
    const busy=peer&&['player-native','player-restoring','compiling','confirming','succeeded'].includes(peer.phase);
    const limitMs=busy?180000:serialLimitMs;
    const delayMs=defer?Math.max(0,Math.min(2000,limitMs-elapsedMs)):0;
    const mode=delayMs?'waiting':defer?'bounded':!peer?'single':recovered?'recovered':'parallel';
    const decision={mode,at:now,since,elapsedMs,limitMs,availableMiB,
      pendingMiB:pending/MiB,floorMiB,recovered,peer:peer?.seq,phase:peer?.phase,delayMs};
    if(delayMs&&!db.park(id,token,'Player build waiting before dispatch. '+
      (peer?'Peer #'+peer.seq+' '+peer.phase+'. ':'')+availableMiB+' MiB after reservations. '+
      'Target '+floorMiB+' MiB. '+elapsedMs+' / '+limitMs+' ms. No Editor held.'))return;
    db.sql('INSERT OR REPLACE INTO player_admissions(id,admitted,decision) VALUES(?,?,?)')
      .run(id,Number(!delayMs),JSON.stringify(decision));
    return decision;
  });
}

// A single lane keeps an offline build progressing. Only extra lanes can
// borrow surplus above the recovery margin. Estimate resident memory before
// newly launched processes have faulted in their working sets.
export function offlineGrant(active,remaining,workerMiB,free,editorBusy){
  if(![active,remaining,workerMiB].every(Number.isSafeInteger)||active<0||
    remaining<1||remaining+active>4||workerMiB<1||workerMiB>4096)
    throw Error('Invalid offline compiler request.');
  const spare=Number.isFinite(free)?Math.max(0,Math.floor((free-recoveredFree)/(workerMiB*MiB))):0;
  const grant=Math.min(remaining,Math.max(active?0:1,editorBusy?0:spare));
  // Report the margin for adding a worker, independently of the one
  // guaranteed lane. Round the shortfall up, including pending launches.
  const netMiB=Number.isFinite(free)?Math.floor(free/MiB):null;
  const reserveMiB=recoveredFree/MiB,requiredFreeMiB=reserveMiB+workerMiB;
  const reason=grant?(!active&&(editorBusy||!spare)?'first-worker':'available'):editorBusy?'editor-busy':'memory';
  return {grant,active,remaining,reason,editorBusy,freeMiB:netMiB===null?null:Math.max(0,netMiB),workerMiB,
    reserveMiB,requiredFreeMiB,shortfallMiB:netMiB===null?null:Math.max(0,requiredFreeMiB-netMiB)};
}
