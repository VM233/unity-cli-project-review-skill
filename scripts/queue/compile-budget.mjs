import os from 'node:os';

export const MiB=1024**2;
export const minimumFree=4096*MiB;
export const recoveredFree=minimumFree+1024*MiB;
export const memoryReason='Less than 4 GiB available. Recheck for 5 GiB across three 2-second samples.';
export const reloadReason='Low memory during domain reload.';
export const serialWaitReason='Critical memory at serial handoff.';
export const serialLimitMs=20000;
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
const lifetime=4*60*60*1000;
export const reserveMiB=(recoveredFree-minimumFree)/MiB;

export function memoryBudget(pressure){
  const parallel=Math.max(minimumFree,(pressure?.floorMiB??0)*MiB);
  const recovery=Math.max(recoveredFree,parallel);
  const reason=pressure?pressureLabel+' #'+pressure.seq+' ('+pressure.minimumMiB+' MiB low). Parallel floor '+
    parallel/MiB+' MiB'+(pressure.cappedFromMiB?' (capped from '+pressure.cappedFromMiB+' MiB)':'')+
    '. Recheck for '+recovery/MiB+' MiB across three 2-second samples.':memoryReason;
  return {parallel,recovery,reason};
}

// Use a common post-CLI low point, not the sum of two system-wide drops.
// A slow status probe or a single low reading alone says nothing about overlap.
function pairedLow(rows,field,now){
  let pair;
  try{pair=rows.map(row=>JSON.parse(row[field]));}catch{return;}
  if(pair.some((t,i)=>!t||t.cliStatus!=='completed'||!(t.engine?.domainReloadMs>0)||
    (field==='previous'?t.verifiedSuccess!==true:rows[i].phase!=='succeeded')||
    ![t.cliStartedAt,t.cliExitedAt,t.verifiedAt].every(Number.isSafeInteger)||
    t.cliStartedAt>=t.cliExitedAt||t.cliExitedAt>t.verifiedAt||t.verifiedAt>now||
    (t.peerCheck&&!Number.isSafeInteger(t.peerCheck.verifiedAt))))return;
  const first=pair.findIndex(t=>t.admission?.mode==='first');
  if(first<0)return;
  const leader=pair[first],other=pair[1-first],launch=other.admission;
  if(!['parallel','recovered'].includes(launch?.mode)||launch.peer!==rows[first].side||
    !Number.isSafeInteger(launch.dispatchMiB)||launch.dispatchMiB<minimumFree/MiB||
    !Number.isSafeInteger(launch.availableMiB)||launch.availableMiB!==leader.admission.availableMiB||
    other.cliStartedAt<leader.cliStartedAt||other.cliStartedAt>=leader.cliExitedAt)return;
  const from=Math.max(leader.cliExitedAt,other.cliExitedAt),to=Math.min(leader.verifiedAt,other.verifiedAt);
  const expiresAt=to+lifetime;
  if(expiresAt<=now)return;
  const lows=pair.map(t=>t.physicalMemory);
  if(lows.some(m=>m?.belowMiB!==minimumFree/MiB||!Number.isSafeInteger(m.minimumMiB)||
    m.minimumMiB<0||m.minimumMiB>=reserveMiB||!Number.isSafeInteger(m.minimumAt)||
    m.minimumAt<from||m.minimumAt>to||!Number.isSafeInteger(m.samples)||m.samples<3||
    !Number.isSafeInteger(m.lowSamples)||m.lowSamples>m.samples||m.lowSamples*2<m.samples)||
    Math.abs(lows[0].minimumAt-lows[1].minimumAt)>4000)return;
  const minimumMiB=Math.min(...lows.map(m=>m.minimumMiB));
  const dropMiB=launch.dispatchMiB-minimumMiB;
  const estimate=dropMiB+reserveMiB,floorMiB=Math.min(2*minimumFree/MiB,estimate);
  return {seq:rows[0].seq,pass:field,dispatchMiB:launch.dispatchMiB,minimumMiB,dropMiB,floorMiB,
    ...(floorMiB<estimate?{cappedFromMiB:estimate}:{}),expiresAt};
}

// One bounded read of this queue's terminal pairs. No new state or polling.
export function recentReloadPressure(db,roles,now=Date.now()){
  const rows=db.sql(`SELECT j.seq,c.side,c.phase,t.timing,t.previous FROM (
      SELECT j.id,j.seq FROM jobs j JOIN compiler_times t USING(id)
      WHERE j.mask=3 AND j.state='succeeded' AND j.finished BETWEEN ? AND ?
      GROUP BY j.id HAVING count(*)=2 ORDER BY j.finished DESC,j.seq DESC LIMIT 8
    ) j JOIN compiler_times t USING(id) JOIN editor_compilers c USING(id,side)
    ORDER BY j.seq DESC,c.side`).all(now-lifetime,now);
  let best;
  for(let i=0;i+1<rows.length;i+=2){
    const pair=rows.slice(i,i+2);
    if(!pair.every(row=>roles.includes(row.side)))continue;
    for(const field of ['timing','previous']){
      const sample=pairedLow(pair,field,now);
      if(sample&&(!best||sample.floorMiB>best.floorMiB))best=sample;
    }
  }
  return best;
}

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

// One physical reading per status snapshot. Neither a historical admission
// sample nor today's free RAM certifies the scheduler's three-sample gate.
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

// Only low memory is reversible. A missed sample is not evidence of sustained
// recovery. One timer and one completion handler per wait, never a promise
// race on each tick retaining a chain of callbacks on the slow compiler.
export function waitForHeadroom(first,check,limitMs=Infinity){
  return new Promise(resolve=>{
    let consecutive=0,last=performance.now(),ticks=0;
    const until=last+limitMs;
    const end=result=>{clearInterval(timer);resolve(result);};
    const timer=setInterval(()=>{
      const now=performance.now();
      if(now-last>3000)consecutive=0;
      last=now;
      try{consecutive=check()?consecutive+1:0;}
      catch{consecutive=0;}
      if(consecutive===3)end(first?undefined:'reserve');
      else if(++ticks*2000>=limitMs||now>=until)end('limit');
    },Math.min(2000,limitMs));
    if(first)first.then(()=>end(),()=>end());
  });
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
