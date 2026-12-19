// Observations only. Neither an Editor log nor a timer can authorize release.
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {startEvidence,readLogDelta} from './test-evidence.mjs';
import {availableBytes,MiB,physicalSamples,reserveMiB} from './compile-budget.mjs';

export const clockMs=()=>Math.round(performance.timeOrigin+performance.now());

const probeSteps=['status','vm_auto_editor_state','vm_pt_queue_refresh_state','recompile_status'];
const deferredSteps=['assembly_updated','reload_announced','pipeline_stopped','domain_finalizing','refresh_finishing','post_refresh_check','post_refresh_unload'];

// Ordered observations of one reload. These intervals divide the wall
// clock after CLI exit. Engine timers (Tundra, domain, import) overlap them.
// Only subdivide the tail if the final *successful* read followed refresh.
function reloadTimeline(timing){
  const {cliExitedAt:exit,verifiedAt:end,reloadSamples:s,reachableAt,idleAt}=timing;
  const marks=[exit,s?.stoppedAt,s?.serverAt,s?.domainAt,s?.refreshAt,end];
  if(!marks.every((t,i)=>Number.isSafeInteger(t)&&(!i||t>=marks[i-1])))return;
  const view={exitToRestartMs:s.serverAt-exit,restartToDomainMs:s.domainAt-s.serverAt,
    domainToRefreshMs:s.refreshAt-s.domainAt,refreshToVerifiedMs:end-s.refreshAt};
  if(Number.isSafeInteger(reachableAt)&&Number.isSafeInteger(idleAt)&&
     s.refreshAt<=reachableAt&&reachableAt<=idleAt&&idleAt<=end)
    view.afterRefresh={toReachableMs:reachableAt-s.refreshAt,toIdleMs:idleAt-reachableAt,finalCheckMs:end-idleAt};
  return view;
}

// Project durations at read time. Never rewrite a worker's clock, accumulate
// a polling interval twice, or keep aging an interrupted worker in review.
export function timingView(timing,live,now=Date.now()){
  const view={...timing};
  const ticking=live&&!!timing.step;
  const end=ticking?now:timing.stepSince;
  if(ticking)view.stepElapsedMs=Math.max(0,now-timing.stepSince);
  if(timing.peerCheck){
    const check=view.peerCheck={...timing.peerCheck};
    const running=live&&!!check.step;
    if(running)check.stepElapsedMs=Math.max(0,now-check.stepSince);
    // Older/incomplete timing detail cannot invalidate a wait or supply
    // a zero-duration observation. Keep the actual step and verdict.
    if(check.spentMs){
      check.elapsedMs=Object.values(check.spentMs).reduce((sum,value)=>sum+value,0)+(check.stepElapsedMs??0);
      check.statusElapsedMs=(check.spentMs.status??0)+(check.step==='status'?check.stepElapsedMs??0:0);
    }
  }
  if(timing.cliMs!=null)view.cliElapsedMs=timing.cliMs;
  else if(timing.cliStartedAt!=null&&end!=null)
    view.cliElapsedMs=Math.max(0,(timing.cliExitedAt??end)-timing.cliStartedAt);
  if(timing.cliExitedAt!=null){
    const elapsed=step=>(timing.spentMs?.[step]??0)+(timing.step===step?view.stepElapsedMs??0:0);
    view.postCliElapsedMs=timing.exitToVerifiedMs??Math.max(0,(timing.verifiedAt??end)-timing.cliExitedAt);
    view.statusElapsedMs=elapsed('status');
    view.editorReadMs=elapsed('vm_auto_editor_state');
    view.refreshReadMs=elapsed('vm_pt_queue_refresh_state');
    view.compilerStatusMs=elapsed('recompile_status');
    if(timing.step==='assembly_updated'||timing.spentMs?.assembly_updated!=null)
      view.assemblyWaitMs=elapsed('assembly_updated');
    if(timing.step==='reload_announced'||timing.spentMs?.reload_announced!=null)
      view.announcedWaitMs=elapsed('reload_announced');
    if(timing.step==='pipeline_stopped'||timing.spentMs?.pipeline_stopped!=null)
      view.pipelineWaitMs=elapsed('pipeline_stopped');
    if(timing.step==='domain_finalizing'||timing.spentMs?.domain_finalizing!=null)
      view.finalizingWaitMs=elapsed('domain_finalizing');
    if(timing.step==='refresh_finishing'||timing.spentMs?.refresh_finishing!=null)
      view.refreshWaitMs=elapsed('refresh_finishing');
    if(timing.step==='post_refresh_check'||timing.spentMs?.post_refresh_check!=null)
      view.postRefreshCheckMs=elapsed('post_refresh_check');
    if(timing.step==='post_refresh_unload'||timing.spentMs?.post_refresh_unload!=null)
      view.unloadWaitMs=elapsed('post_refresh_unload');
    view.retryElapsedMs=elapsed('retry_timer')+elapsed('retry_reload');
    // Exclusive queue intervals. Engine totals, physical samples and
    // discarded reads are overlapping evidence, never extra wall time.
    const sum=steps=>steps.reduce((ms,k)=>ms+elapsed(k),0);
    const probeMs=sum(probeSteps),deferredMs=sum(deferredSteps),retryMs=view.retryElapsedMs;
    view.recovery={probeMs,deferredMs,retryMs,otherMs:Math.max(0,view.postCliElapsedMs-probeMs-deferredMs-retryMs)};
    const timeline=reloadTimeline(timing);
    if(timeline)view.reloadTimeline=timeline;
    const seen=timing.reloadSamples,progress=timing.reloadProgress;
    const pending=timing.statusBreakdown?.results?.STATUS_PIPELINE_LOAD_PENDING;
    // Also classify old receipts at read time. Do not charge a review's
    // age to the stopped phase, or mistake CLI wall time for engine time.
    if(seen?.stoppedAt!=null&&seen.serverAt==null&&progress?.stage==='stopped'&&
        !progress.serverAt&&!progress.reloadedAt&&[undefined,'no_progress','limit'].includes(progress.resumedBy)&&
        pending?.calls>=2&&timing.verifiedAt==null&&!timing.editorStateQueries&&end>=seen.stoppedAt){
      view.pendingPipeline={lastMarker:'stop-without-observed-restart',
        observedMs:end-(progress.observedAt??seen.stoppedAt),calls:pending.calls,statusMs:pending.totalMs};
    }
    if(seen?.refreshAt!=null&&seen.probeMsAtRefresh!=null){
      view.recovery.afterRefreshProbeMs=Math.max(0,probeMs-seen.probeMsAtRefresh);
      // Older receipts recorded only the combined probe time. It is also
      // the status time if all other reads provably started after refresh.
      const statusAt=seen.statusMsAtRefresh??(seen.refreshStep==='status'&&
        timing.exitToEditorStateMs!=null&&timing.cliExitedAt+timing.exitToEditorStateMs>=seen.refreshAt?
        seen.probeMsAtRefresh:undefined);
      if(statusAt!=null&&view.statusElapsedMs>=statusAt)
        view.recovery.afterRefreshStatusMs=view.statusElapsedMs-statusAt;
      // Split an in-flight status at each observation, not by its final
      // error code. These four intervals partition statusElapsedMs.
      const {statusMsAtRestart:restart,statusMsAtDomain:domain}=seen;
      if([restart,domain,statusAt,view.statusElapsedMs].every((n,i,a)=>Number.isSafeInteger(n)&&n>=(i?a[i-1]:0)))
        view.statusPhases={beforeRestartMs:restart,restartToDomainMs:domain-restart,
          domainToRefreshMs:statusAt-domain,afterRefreshMs:view.statusElapsedMs-statusAt};
      if(seen.unavailableMs>0&&seen.unavailableMs<=view.recovery.afterRefreshProbeMs)
        view.recovery.afterRefreshUnavailableMs=seen.unavailableMs;
    }
  }
  return view;
}

// The first peer recheck often fits entirely inside the other Editor's
// final read. Attribute only its observed suffix, never a simulated saving.
// Do not estimate across multiple rounds or a missing/unfinished response.
export function recheckTail(rows){
  if(rows.length!==2)return rows;
  for(const field of ['timing','previousTiming'])for(const row of rows){
    const check=row[field]?.peerCheck;
    if(check?.rounds!==1||check.step||check.verifiedAt==null)continue;
    const peer=rows.find(r=>r!==row&&r.side===check.trigger)?.[field];
    if(!peer||peer.peerCheck||peer.step||peer.verifiedAt==null)continue;
    if(![row[field].verifiedAt,peer.cliStartedAt,peer.verifiedAt,check.startedAt,check.verifiedAt].every(Number.isSafeInteger)||
       !(row[field].verifiedAt<=check.startedAt&&check.startedAt<=check.verifiedAt&&
       peer.cliStartedAt<=check.startedAt&&check.startedAt<=peer.verifiedAt))continue;
    check.afterPeerMs=Math.max(0,check.verifiedAt-peer.verifiedAt);
  }
  return rows;
}

// Fold only completed rows at migration rollover. The current pass is added
// to a read-only view, so repeated status calls cannot inflate the totals.
export function passTotals(previous,current){
  const totals={passes:0,cliElapsedMs:0,postCliElapsedMs:0,statusElapsedMs:0,retryElapsedMs:0,...previous?.totals};
  for(const pass of [previous?.totals?null:previous,current]){
    if(pass?.cliStartedAt==null)continue;
    totals.passes++;
    for(const key of ['cliElapsedMs','postCliElapsedMs','statusElapsedMs','retryElapsedMs'])
      totals[key]+=pass[key]??0;
  }
  return totals;
}

export function compilerDurations({cliElapsedMs,postCliElapsedMs,statusElapsedMs,retryElapsedMs,
  assemblyWaitMs,announcedWaitMs,pipelineWaitMs,finalizingWaitMs,refreshWaitMs,postRefreshCheckMs,unloadWaitMs,unloadRetry,statusBreakdown,afterReloadStatus,shellRenewal,postCliMemory,
  probes,editorStateQueries,editorStateResults,recovery,reloadProgress,reloadTimeline,worker,pendingPipeline,
  reusedReloadCheck,peerCheck,admission,incremental,sinceCompile,physicalMemory,engine,editorReadMs,refreshReadMs,compilerStatusMs}){
  const seconds=ms=>(ms/1000).toFixed(1)+'s';
  return [cliElapsedMs!=null?'cli='+seconds(cliElapsedMs):'',
    admission?'launch='+admission.mode+' initial='+admission.availableMiB+'MiB'+
      (admission.peer?' dispatch='+admission.dispatchMiB+'MiB':'')+
      (admission.parallelFloorMiB?' parallel-floor='+admission.parallelFloorMiB+'MiB':'')+
      (admission.reloadPressure?' pressure=#'+admission.reloadPressure.seq+' low='+admission.reloadPressure.minimumMiB+'MiB':'')+
      (admission.reloadPressure?.cappedFromMiB?' capped-from='+admission.reloadPressure.cappedFromMiB+'MiB':'')+
      (admission.baselineRefreshed?' baseline-refreshed':'')+
      (admission.duringPeerConfirmation?' during-peer-confirmation':'')+
      (admission.reloadWait?' reload-wait='+seconds(admission.reloadWait.ms)+'/'+admission.reloadWait.end:'')+
      (admission.serialWait?' serial-reserve='+seconds(admission.serialWait.ms)+'/'+admission.serialWait.end:'')+
      (admission.preflight?' preflight-overlap='+seconds(admission.preflight.overlapMs)+
        (admission.preflight.expired?' baseline-refreshed':''):'')+
      (admission.sinceAdmissionMs!=null?' to-launch='+seconds(admission.sinceAdmissionMs):''):'',
    sinceCompile?'patches-since-#'+sinceCompile.previousSeq+'='+sinceCompile.patches.map(p=>
      '#'+p.seq+'('+p.files+' files,'+p.csharp+' C#)').join(',')+(sinceCompile.truncated?',...':''):'',
    incremental?'unity=up_to_date'+(incremental.previousVerified?' previous-pass=verified':'')+
      (incremental.sameLoadAs?' same-load=#'+incremental.sameLoadAs:''):'',
    postCliElapsedMs!=null?'after-cli='+seconds(postCliElapsedMs):'',
    statusElapsedMs!=null?'status='+seconds(statusElapsedMs):'',
    recovery?.deferredMs?'deferred='+seconds(recovery.deferredMs)+' probe-time='+seconds(recovery.probeMs):'',
    pendingPipeline?'no-restart-observed='+seconds(pendingPipeline.observedMs)+' load-pending='+pendingPipeline.calls+
      '/'+seconds(pendingPipeline.statusMs):'',
    reloadProgress?.loadPendingPauses?'load-pending-pauses='+reloadProgress.loadPendingPauses:'',
    reloadProgress?.discardedProbeMs?'discarded-probe='+seconds(reloadProgress.discardedProbeMs):'',
    recovery?.afterRefreshProbeMs!=null?'probe-after-refresh>='+seconds(Math.floor(recovery.afterRefreshProbeMs/100)*100):'',
    recovery?.afterRefreshStatusMs!=null?'status-after-refresh>='+seconds(Math.floor(recovery.afterRefreshStatusMs/100)*100):'',
    refreshWaitMs!=null?'refresh-wait='+seconds(refreshWaitMs):'',
    postRefreshCheckMs!=null?'post-refresh-check='+seconds(postRefreshCheckMs):'',
    unloadWaitMs!=null?'unload-wait='+seconds(unloadWaitMs):'',
    unloadRetry?'next-status='+(unloadRetry.outcome??'pending'):'',
    recovery?.afterRefreshUnavailableMs?'unavailable-after-refresh>='+seconds(Math.floor(recovery.afterRefreshUnavailableMs/100)*100):'',
    reloadTimeline?'refresh-to-verified='+seconds(reloadTimeline.refreshToVerifiedMs):'',
    reloadTimeline?.afterRefresh?'refresh-to-status='+seconds(reloadTimeline.afterRefresh.toReachableMs):'',
    worker?.recovery?'queue-cpu='+worker.recovery.cpuMs+'ms rss-peak='+worker.recovery.peakRssMiB+'MiB':'',
    statusBreakdown?'status-shells='+statusBreakdown.shellStarts+' reused='+statusBreakdown.shellReuses:'',
    afterReloadStatus?'post-reload-unavailable='+seconds(Object.values(afterReloadStatus).reduce((sum,r)=>sum+r.totalMs,0)):'',
    shellRenewal?.atBoundary?'shell-renewed-at-reload':'',
    shellRenewal?'next-shell='+(shellRenewal.outcome?shellRenewal.outcome+'@'+seconds(shellRenewal.ms):'pending'):'',
    postCliMemory?'after-cli-min='+postCliMemory.minimumMiB+'MiB':'',
    physicalMemory?.samples?'physical-min='+physicalMemory.minimumMiB+'MiB@'+physicalMemory.minimumStep:'',
    editorReadMs?'editor-read='+seconds(editorReadMs):'',
    editorStateResults?.cli_deadline?'editor-read-timeouts='+editorStateResults.cli_deadline.calls:'',
    refreshReadMs?'refresh-read='+seconds(refreshReadMs):'',
    compilerStatusMs?'compiler-status='+seconds(compilerStatusMs):'',
    engine?.tundraMs!=null?'tundra='+seconds(engine.tundraMs):'',
    engine?.tundraReports>1?'tundra-reports='+engine.tundraReports:'',
    engine?.domainReloadMs!=null?'domain='+seconds(engine.domainReloadMs):'',
    engine?.reloadRefreshMs!=null?'refresh='+seconds(engine.reloadRefreshMs):'',
    engine?.refresh?.actualImports!=null?'actual-imports='+engine.refresh.actualImports:'',
    engine?.refresh?.importOutOfDateAssetsMs!=null?'import-stage='+seconds(engine.refresh.importOutOfDateAssetsMs):'',
    reusedReloadCheck?'reload-check=reused':'',
    peerCheck?.elapsedMs!=null?'peer-check='+seconds(peerCheck.elapsedMs)+' probes='+peerCheck.probes:'',
    peerCheck?.afterPeerMs!=null?'peer-check-tail='+seconds(peerCheck.afterPeerMs):'',
    peerCheck?.overlapAfterStateTimeout?'peer-overlap=editor-read-timeout':'',
    assemblyWaitMs!=null?'assembly-updated='+seconds(assemblyWaitMs):'',
    announcedWaitMs!=null?'reload-announced='+seconds(announcedWaitMs):'',
    pipelineWaitMs!=null?'pipeline-stopped='+seconds(pipelineWaitMs):'',
    finalizingWaitMs!=null?'domain-finalizing='+seconds(finalizingWaitMs):'',
    reloadProgress?.criticalAtRestart?'critical-memory-at-restart':'',
    retryElapsedMs!=null?'retry-timer='+seconds(retryElapsedMs):'',
    probes?'status-requests='+probes:'',
    editorStateQueries?'editor-requests='+editorStateQueries:''].filter(Boolean).join(' ');
}

// A slow read already consumed the polling interval. Never overlap probes.
export async function waitForNextProbe(start,interval,deadline,sleep,now){
  const ms=Math.min(start+interval,deadline)-now();
  if(ms>0)await sleep(ms);
}

// A verdict starts only that Editor's checks. Never make the next compiler
// wait for these read-only calls. A confirmed new domain or a successful
// up_to_date response can start both final reads at once.
// The final observation intervals must still overlap.
export function editorChecks({sides,read,issue,interval,now,sleep,note,openStatus,verified,closingListener}){
  const waiting=new Map(sides.map(side=>[side,undefined]));
  const active=new Set(),ready=new Map(),blocked=new Map();
  let failure,stopping=false,deadline,order=0;
  function start(side,observer={}){
    waiting.delete(side);
    const session=openStatus?.(observer);
    const stop=observer.watchMemory?.();
    const initial={};
    const task=poll(side,observer,session,initial).finally(()=>{
      initial.pause?.resolve();
      stop?.();
      session?.close();
    }).catch(error=>{failure??=error;});
    active.add(task);
    task.then(()=>active.delete(task));
    // Only a reload already holding the first probe can reserve headroom.
    // Never expose a pending status response as a compiler dependency.
    return initial.pause?.promise;
  }
  async function poll(side,observer,session,initial){
    const {record,domain,confirmedEditor}=observer;
    // A peer which hasn't started its final read yet will necessarily
    // trigger a later joint check. The new-domain proof can settle this
    // side's first observation, but cannot supply a state for release.
    if(confirmedEditor&&waiting.size&&deadline==null&&!stopping&&!failure&&!issue(confirmedEditor)){
      ready.set(side,{end:++order,recheck:observer.recheck});
      return record('confirmed_reload',confirmedEditor);
    }
    const earlyDeadline=now()+180000;
    let draining=false;
    let missing,paused=false,joint=!!confirmedEditor||observer.upToDate===true,lastPending,afterStateTimeout=false;
    const limit=()=>deadline==null?earlyDeadline:observer.reloadDeadline?.(deadline,lastPending)??deadline;
    while(!stopping&&!failure){
      const at=now();
      const until=limit();
      // The final sleep can cover the end of a proven listener drain.
      // Permit one boundary observation only, never another retry window.
      if(deadline!=null&&at>=until&&blocked.has(side)){
        if(!draining||at-until>interval){
          record?.('verification_timeout');
          throw Error(blocked.get(side));
        }
        draining=false;
      }
      const hold=at<until&&(observer.pipelineStopped?.()||observer.unloadRetry?.(until));
      if(hold){
        initial.pause??=Promise.withResolvers();
        if(paused!==hold){
          paused=hold;
          record?.(hold);
          blocked.set(side,side+' '+reloadWait(hold));
          note([...blocked.values()].join(', '));
        }
        await waitForNextProbe(at,1000,until,sleep,now);
        continue;
      }
      paused=false;
      initial.pause?.resolve();
      record?.('status');
      const began=++order;
      function refreshPeers(afterTimeout=false){
        for(const [peer,observation] of ready){
          if(observation.end>began)continue;
          ready.delete(peer);
          start(peer,observation.recheck?.(side,afterTimeout));
        }
      }
      if(joint||afterStateTimeout){
        // A known domain, an incremental verdict or a first idle-read
        // timeout permits overlapping two fresh checks, never adoption
        // of a previous answer. Consume the opportunity before either read.
        refreshPeers(afterStateTimeout);
        joint=afterStateTimeout=false;
      }
      let checkingState=false;
      const state=await read(side,step=>{
        record?.(step);
        if(step==='vm_auto_editor_state'){
          checkingState=true;
          if(!missing)refreshPeers();
        }
      },session);
      if(stopping||failure)return;
      let reason=issue(state);
      let unmet,snapshot,crossed;
      if(!reason&&domain){
        // After a lost reply require a fresh, bound idle observation.
        // Start the peer *before* the retry, so the two successful reads
        // can overlap. Repeated misses never wake the peer every interval.
        if(missing==='state'||missing==='counter')refreshPeers();
        record('vm_pt_queue_refresh_state');
        const observation=await domain();
        if(stopping||failure)return;
        unmet=observation.waiting;
        // The counters can come from a new domain while the preceding
        // idle reply still belongs to the old one. Require a fresh pair.
        if(!unmet)crossed=observer.pipelineStopped?.('editor_acceptance');
        if(crossed)unmet=reloadWait(crossed);
        if(!unmet&&observation.snapshot)snapshot={at:now(),counters:observation.snapshot};
        if(unmet){
          missing=observation.lost&&!missing?'counter':'domain';
          reason=side+' '+unmet;
        }
      }
      record?.('observed',unmet?{...state,stable:false,busy:unmet}:state);
      if(!reason){
        // An unanswered read must not wake a verified peer every interval.
        // If recovery leaves no overlapping observation, publish the end
        // first. The peer's fresh read will then recheck this side as well.
        if(!missing)refreshPeers();
        ready.set(side,{state,snapshot,end:++order,recheck:observer.recheck});
        verified?.(state);
        if(missing)refreshPeers();
        if(blocked.delete(side))note([...blocked.values()].join(', '));
        return;
      }
      // A peer which finished during a lost idle read cannot supply the
      // final observation. Overlap its required recheck with the first
      // recovery status. A status outage, busy reply or repeated timeout
      // must not wake that peer on every attempt.
      afterStateTimeout=!!domain&&checkingState&&!missing&&ready.size>0&&
        state.pendingStep==='vm_auto_editor_state'&&state.pendingCode==='cli_deadline';
      if(checkingState)missing??='state';
      blocked.set(side,reason);
      note([...blocked.values()].join(', '));
      // An early read must not spend the other compiler's recovery window.
      // Pause on exhaustion and resume at the original joint check.
      lastPending=state.pendingCode;
      draining=closingListener?.(state)===true;
      const end=limit();
      if(now()>=end){
        if(deadline!=null){
          record?.('verification_timeout');
          throw Error(reason);
        }
        record?.('awaiting_joint_check');
        waiting.set(side,observer);
        return;
      }
      if(crossed||state.pendingCode==='PIPELINE_STOPPED')continue;
      await waitForNextProbe(at,interval,end,ms=>{
        record?.('retry_timer');
        return sleep(ms);
      },now);
    }
  }
  async function drain(){
    while(active.size)await Promise.all(active);
  }
  return {
    start,
    async finish(useSnapshot,{preflight,until}={}){
      deadline=until??now()+180000;
      // A paired migration preflight can arrive with one busy Editor.
      // Its earlier stable peer is a reason to defer redundant reads, never
      // a release observation. Only overlapping new reads can fill state.
      if(preflight){
        for(const editor of preflight){
          const reason=issue(editor);
          if(reason)blocked.set(editor.side,reason);
          else if(waiting.delete(editor.side))ready.set(editor.side,{end:++order});
        }
        if(!waiting.size)throw Error('Missing busy Editor in preflight retry.');
      }
      for(const [side,observer] of waiting)start(side,observer);
      await drain();
      if(failure)throw failure;
      return sides.map(side=>{
        const {state,snapshot}=ready.get(side)??{};
        if(!state)throw Error('Missing joint Editor check for '+side);
        // Only the final overlapping observations qualify. A later peer
        // check displaces a previous sample, even on the same PID.
        if(snapshot&&now()>=snapshot.at&&now()-snapshot.at<=interval)useSnapshot?.(state,snapshot.counters);
        return state;
      });
    },
    async stop(){stopping=true;await drain();}
  };
}

export const pipelineWait='Pipeline stopped during domain reload. Waiting for a fresh status check.';
export const reloadWait=step=>step==='assembly_updated'?
  'Unity replaced script assemblies. Waiting for domain reload.':step==='reload_crossed'?
  'Pipeline restarted during a read. Rechecking the Editor.':step==='reload_announced'?
  'Unity announced a forced assembly reload. Waiting for the Pipeline transition.':step==='domain_finalizing'?
  'Pipeline restarted but status is unavailable. Waiting for domain finalization.':step==='refresh_finishing'?
  'Status unavailable across domain reload. Watching the forced refresh before retrying.':step==='post_refresh_check'?
  'Status unavailable across the forced refresh. Checking for asset unloading.':step==='post_refresh_unload'?
  'Status unreachable after refresh. Watching the current asset unload before retrying.':pipelineWait;

// The same stopped server can span a slow assembly load and finalization.
// Ignore ordinary log growth and repeated lines. Each later Unity milestone
// can defer one status probe. A separate, bounded migration check below
// never extends the period in which official probes are deferred.
const reloadStages=['stopped','plugins','modes','types'];
const forcedReload='Reloading assemblies after forced synchronous recompile.';
export const statusTimeoutMs=20000;
const quietMs=20000;
const retryGap=ms=>Math.floor(Math.min(ms,quietMs-ms)/1000)*1000;
function watchReload(root,starts,now,originalAlive,observe){
  let activeLog,announcedAt,first,until,highest=-1,paused=false,done=false,restarted=false,miss;
  const cache=new Map();
  // A listener can reopen in InitializeOnLoad, well before Unity finishes
  // restoring objects. Normally probe on restart. A critical-memory
  // reservation may cover that first probe, never an in-flight response.
  let retryAt,loadPendingPauses=0;
  function response(outcome,unavailable,ms){
    if(done)return;
    if(!restarted){
      // The first real probe after a quiet stop may spend several seconds
      // discovering that Pipeline is still loading. Space only that exact
      // negative reply, never a timeout, a missing instance or mere silence.
      // Keep the existing 20s cadence ceiling and 80s observation limit.
      const gap=retryGap(ms);
      if(first!=null&&highest>=0&&!paused&&unavailable&&outcome==='STATUS_PIPELINE_LOAD_PENDING'&&gap>0)
        retryAt=now()+gap;
      return;
    }
    if(!unavailable){done=true;return;}
    miss=outcome;
  }
  let baseline,extension;
  let buildUntil,reserveOnRestart,discarded=0;
  // A completed recompile with a manual counter baseline must observe a
  // new domain. Limit the pre-announcement watch from CLI exit, even if
  // the first sign of the copied assembly arrives much later.
  function expectDomain(exit,reserve){buildUntil=exit+2*quietMs;reserveOnRestart=reserve;}
  function guard(next){
    const wasRestarted=restarted;
    const hold=poll();
    if(!next)return hold;
    // A single slow read can span the entire stop/restart, on the same
    // PID. Do not chain the next command from its old readiness result.
    const reason=hold||(!wasRestarted&&restarted?'reload_crossed':false);
    if(reason)observe({discardedReads:++discarded,before:next,lastBarrier:reason});
    return reason;
  }
  return {response,poll:guard,reloadDeadline,expectDomain};
  function resume(reason){
    if(reason==='reloaded'||reason==='server_start')restarted=true;
    done=true;
    if(paused)observe({resumedBy:reason});
    return false;
  }
  // Compare two observations of the same uninterrupted reload, not the
  // amount of log traffic. Keep probing at the normal rate in the extra
  // window. No log line can establish readiness or trigger a new compile.
  function reloadDeadline(deadline,code){
    const at=now(),extra=60000;
    if(extension||at<deadline-extra)return extension??deadline;
    if(at<deadline){
      baseline??=scan(true);
      return deadline;
    }
    if(!baseline||at>=deadline+extra||!['STATUS_NOT_READY','STATUS_PIPELINE_LOAD_PENDING'].includes(code))
      return deadline;
    const latest=scan(true);
    if(!latest||latest.name!==baseline.name)return deadline;
    const stage=e=>e.ended==='reloaded'?5:e.started?4:e.stage;
    if(stage(latest)<=stage(baseline))return deadline;
    extension=deadline+extra;
    const labels=[...reloadStages,'server_start','reloaded'];
    observe({extensionAt:at,extensionUntil:extension,extensionStage:labels[stage(latest)]});
    return extension;
  }
  function scan(milestone=false){
    let active;
    for(const start of starts){
      if(start.missing)continue;
      const tail=startEvidence(root,start.side,undefined,start.name);
      if(tail.identity!==start.identity||tail.offset<start.offset)return resume('log_changed');
      if(tail.offset===start.offset)continue;
      let sample=cache.get(start.name);
      if(!sample||sample.offset!==tail.offset||sample.hash!==tail.hash){
        let announced=false,began=false,stage=-1,started=false,ended;
        let copied=false,built=false,builds=0;
        const delta=readLogDelta(root,start,line=>{
          line=line.trimEnd();
          if(buildUntil!=null&&!announced&&!began){
            if(/^\[\s*\d+\/\d+\s+\d+(?:\.\d+)?s\] CopyFiles Library[\\/]ScriptAssemblies[\\/][^\\/]+\.dll$/.test(line))
              copied=true;
            if(line.startsWith('*** Tundra build ')){
              builds++;
              built=builds===1&&copied&&/^\*\*\* Tundra build success \([^)]+\), [1-9]\d* items? updated, \d+ evaluated$/.test(line);
            }
          }
          if(line===forcedReload){
            if(began)ended='ambiguous';
            announced=true;
          }
          if(line==='Begin MonoManager ReloadAssembly'){
            if(began)ended='ambiguous';
            began=true;
          }
          if((!began&&!announced&&!built)||ended)return;
          if(/^(Domain Reload Profiling:|- Finished resetting the current domain,|Asset Pipeline Refresh .*ForceDomainReload)/.test(line)||
             !started&&line.startsWith('Scripting: successfully reloaded assembly'))ended='reloaded';
          else if(began&&line==='Pipeline Server stopped'){
            if(stage>=0)ended='ambiguous';
            stage=0;
          }else if(stage<0&&(announced||built)&&/^(Start HTTP server: port:|Pipeline: Descriptor written to )/.test(line))
            ended='server_start';
          else if(stage>=0){
            if(/^(Start HTTP server: port:\d+|Pipeline: Descriptor written to )/.test(line))started=true;
            else if(/^Refreshing native plugins compatible for Editor in /.test(line))stage=Math.max(stage,1);
            else if(/^\[MODES\] ModeService\[[^\]]*\]\.Initialize$/.test(line))stage=Math.max(stage,2);
            else if(/^TypeManager\.Initialize took: \d+ms$/.test(line))stage=3;
          }
        },512*1024);
        if(delta.state!=='clear'||delta.end!==tail.offset)return resume('incomplete');
        sample={name:start.name,offset:tail.offset,hash:tail.hash,stage,ended,started,announced,built};
        cache.set(start.name,sample);
      }
      if(sample.ended&&(!milestone||sample.ended!=='reloaded')){
        // Keep only the observed boundary of this exact stop/restart.
        // It cannot prove readiness or move the polling deadline.
        if(sample.ended==='reloaded'&&restarted&&activeLog===sample.name&&sample.started)
          observe({reloadedAt:now()});
        return resume(sample.ended);
      }
      if(sample.stage<0&&!sample.announced&&!sample.built)continue;
      if(active||activeLog&&activeLog!==start.name)return resume('ambiguous');
      active=sample;
    }
    if(!active)return activeLog?resume('log_changed'):false;
    // A PID check can only shorten the pause. The official project, PID,
    // idle, domain and compilation-count checks remain mandatory.
    try{if(!originalAlive())return resume('pid_unconfirmed');}
    catch{return resume('pid_unconfirmed');}
    if(milestone&&active.stage<0)return false;
    activeLog=active.name;
    return active;
  }
  function poll(){
    if(done)return false;
    const at=now();
    if(first!=null&&at>=first+reloadStages.length*quietMs){
      // A probe started on the restarted server may have crossed both
      // this limit and the domain profile. Observe its closing edge once
      // without granting another pause or inferring readiness.
      if(restarted&&miss&&!scan())return false;
      return resume('limit');
    }
    const active=scan();
    if(!active)return false;
    // The old Pipeline can still answer status just as Unity tears it
    // down. The exact forced reload announcement gets one bounded pause.
    // Never extend it on silence, and keep the original stop budget intact.
    if(active.stage<0){
      if(first!=null)return resume('log_changed');
      if(!active.announced){
        if(!paused&&at<buildUntil){
          paused=true;
          observe({stage:'assembly_updated',observedAt:at,until:buildUntil});
        }
        if(at<buildUntil)return 'assembly_updated';
        if(paused){paused=false;observe({resumedBy:'no_progress'});}
        return false;
      }
      if(announcedAt==null){
        announcedAt=at;
        paused=true;
        observe({stage:'announced',announcedAt,observedAt:at,until:at+quietMs});
      }
      if(at<announcedAt+quietMs)return 'reload_announced';
      if(paused){paused=false;observe({resumedBy:'no_progress'});}
      return false;
    }
    first??=at;
    const pendingUntil=retryAt;
    retryAt=undefined;
    if(active.started){
      if(!restarted){
        restarted=true;
        if(reserveOnRestart?.()){
          // Positive stop + restart evidence in the same bound log. Do not
          // extend on silence or let the initial reservation reach status.
          until=Math.min(at+quietMs,first+reloadStages.length*quietMs);
          paused=true;
          observe({serverAt:at,stage:'finalizing',observedAt:at,until,criticalAtRestart:true,resumedBy:undefined});
          return 'domain_finalizing';
        }
        paused=false;
        observe({serverAt:at,resumedBy:'server_start'});
        return false;
      }
      if(miss){
        until=Math.min(at+quietMs,first+reloadStages.length*quietMs);
        paused=true;
        observe({stage:'finalizing',observedAt:at,until,afterStatus:miss,resumedBy:undefined});
        miss=undefined;
      }
    }else if(restarted)return resume('log_changed');
    else if(active.stage>highest){
      highest=active.stage;
      until=Math.min(at+quietMs,first+reloadStages.length*quietMs);
      paused=true;
      observe({stage:reloadStages[highest],observedAt:at,until,resumedBy:undefined});
    }
    else if(!paused&&highest>=0&&pendingUntil>at){
      until=Math.min(pendingUntil,first+reloadStages.length*quietMs);
      paused=true;
      observe({loadPendingPauses:++loadPendingPauses,until,resumedBy:undefined});
    }
    // A quiet log must yield to another real status probe. No polling
    // interval, stage or reply can move the overall observation limit.
    if(paused&&at>=until){
      paused=false;
      observe({resumedBy:'no_progress'});
    }
    return paused&&(restarted?'domain_finalizing':'pipeline_stopped');
  }
}

function engineTimes(root,starts){
  const observed=[];
  for(const start of starts){
    const sample={file:start.name};
    let loading=false,stopped=false,disposed=false,section;
    // Bind import details to one contiguous, indented ForceDomainReload
    // summary. The ImportOutOfDateAssets timer also runs on zero imports.
    function readRefresh(line,raw){
      if(!/^ *\t/.test(raw)||--section.remaining<0){section=undefined;return;}
      if(!section.summary){
        if(/^\(Values over [\d.]+ms\)$/.test(line))return;
        if(line==='Summary:')section.summary=true;
        else section=undefined;
        return;
      }
      if(!sample.refresh){
        const count=/^Imports: total=(\d+) \(actual=(\d+), local cache=(\d+), cache server=(\d+)\)$/.exec(line);
        if(!count){section=undefined;return;}
        const counts=count.slice(1).map(Number),[imports,actualImports,local,server]=counts;
        if(counts.every(Number.isSafeInteger)&&imports===actualImports+local+server)
          sample.refresh={imports,actualImports};
        else section=undefined;
        return;
      }
      const duration=/^(CompileScripts|ImportOutOfDateAssets|PostProcessAllAssets): ([\d.]+)ms(?: \([\d.]+ms without children\))?$/.exec(line);
      if(duration){
        const key=duration[1][0].toLowerCase()+duration[1].slice(1)+'Ms';
        const ms=Number(duration[2]),refresh=sample.refresh;
        if(Number.isFinite(ms))refresh[key]=key in refresh?null:ms;
        if(duration[1]==='PostProcessAllAssets')section=undefined;
      }
    }
    // An Editor can import more than once. Never pick one arbitrarily or
    // add a nested domain reload to the refresh which contains it.
    function observe(key,ms){
      if(Number.isSafeInteger(ms))sample[key]=key in sample?null:ms;
    }
    const delta=readLogDelta(root,start,(line,_offset,raw)=>{
      if(section)readRefresh(line.trimEnd(),raw);
      let match;
      if(/^Begin MonoManager ReloadAssembly\s*$/.test(line)){
        loading=true;stopped=false;
      }else if(loading&&/^Pipeline Server stopped\s*$/.test(line))stopped=true;
      else if(/^(Start HTTP server: port:|Pipeline: Descriptor written to |Domain Reload Profiling:|- Finished resetting the current domain,|Scripting: successfully reloaded assembly|Asset Pipeline Refresh .*ForceDomainReload)/.test(line))
        loading=stopped=false;
      // Count the logged response, never infer which caller sent it.
      if(disposed&&line.trimEnd()==="Object name: 'System.Net.HttpListenerResponse'.")
        sample.disposedWhileStopped=(sample.disposedWhileStopped??0)+1;
      disposed=false;
      if((match=/^\*\*\* Tundra build (?:success|failed) \(([\d.]+) seconds/.exec(line))){
        sample.tundraReports=(sample.tundraReports??0)+1;
        observe('tundraMs',Math.round(Number(match[1])*1000));
      }else if(line.startsWith('Pipeline: unhandled error serving POST /api/exec: System.ObjectDisposedException')){
        sample.disposedExecResponses=(sample.disposedExecResponses??0)+1;
        disposed=stopped;
      }else if((match=/^Domain Reload Profiling:\s*(\d+)ms/.exec(line)))
        observe('domainReloadMs',Number(match[1]));
      else if(sample.domainReloadMs!=null&&(match=/^FinalizeReload \((\d+)ms\)/.exec(line)))observe('finalizeReloadMs',Number(match[1]));
      else if(sample.finalizeReloadMs!=null&&(match=/^AwakeInstancesAfterBackupRestoration \((\d+)ms\)/.exec(line)))observe('awakeInstancesMs',Number(match[1]));
      else if(sample.finalizeReloadMs!=null&&(match=/^ProcessInitializeOnLoadAttributes \((\d+)ms\)/.exec(line)))observe('initializeOnLoadMs',Number(match[1]));
      else if((match=/^Asset Pipeline Refresh .*Total:\s*([\d.]+) seconds .*ForceDomainReload/.exec(line))){
        observe('reloadRefreshMs',Math.round(Number(match[1])*1000));
        delete sample.refresh;
        section=sample.reloadRefreshMs!=null?{remaining:64}:undefined;
      }
    });
    if(sample.domainReloadMs==null)delete sample.finalizeReloadMs;
    if(sample.finalizeReloadMs==null){delete sample.initializeOnLoadMs;delete sample.awakeInstancesMs;}
    if(delta.state==='clear'&&Object.keys(sample).length>1)observed.push(sample);
  }
  return observed.length===1?observed[0]:{reason:observed.length?'Multiple active logs.':'No verified timing lines.'};
}

export function editorWait(editor){
  if(editor.pending)return editor.busy??('Unity CLI temporarily unreachable'+(editor.pendingCode?' ('+editor.pendingCode+')':''));
  if(editor.closed)return 'Editor closed';
  if(editor.playing||editor.paused)return 'Editor playing or paused';
  if(!editor.stable)return editor.busy||'Editor not idle';
  if(editor.paused!==false)return 'Pause state unconfirmed';
  return '';
}

function statusSample(timing,outcome,ms,fresh){
  const counts=timing.statusBreakdown??={shellStarts:0,shellReuses:0,results:{}};
  if(fresh)counts.shellStarts++;
  else counts.shellReuses++;
  sampleDuration(counts.results,outcome,ms);
}

function sampleDuration(results,outcome,ms){
  const result=results[outcome]??={calls:0,totalMs:0,maxMs:0};
  result.calls++;
  result.totalMs+=ms;
  result.maxMs=Math.max(result.maxMs,ms);
}

// The Pipeline can be reachable while the domain is still loading, and
// a single state request can outlast the entire refresh. Sample only the
// new bytes during a real probe or the bounded unload retry. The original
// reload guard and its shell renewal never depend on this cursor.
function sampleReload(root,logs,originalAlive,timing,now){
  const sources=logs.filter(log=>!log.missing).map(start=>({start,cursor:start}));
  const seen={};
  let invalid=false,file,changedLog,announced=false,unloadAmbiguous=false;
  function discard(){
    invalid=true;
    delete timing.reloadSamples;
  }
  // A negative reply can straddle refresh. Count only the observed
  // suffix of that request, never the portion before refresh or a
  // subsequent successful probe. Keep the same log validity rules.
  sample.unavailable=ms=>{
    if(invalid||timing.step!=='status'||timing.reloadSamples?.refreshAt==null)return;
    const tail=Math.min(ms,now()-seen.refreshAt);
    if(!(tail>0))return;
    seen.unavailableMs=(seen.unavailableMs??0)+tail;
    seen.unavailableCalls=(seen.unavailableCalls??0)+1;
    timing.reloadSamples={...seen};
  };
  // The next status is always mandatory. Revalidate the file boundary
  // and original process on every tick, including the first one.
  sample.retryStep=()=>{
    sample(seen.refreshAt==null?'refresh_finishing':'post_refresh_unload',now());
    if(!timing.reloadSamples||unloadAmbiguous||
       logs.some(log=>log.missing&&!startEvidence(root,log.side,undefined,log.name).missing))return 'evidence_changed';
    if(seen.refreshAt==null)return 'refresh_finishing';
    if(seen.unloadAt==null)return 'refreshed';
    return seen.unloadedAt==null?'post_refresh_unload':'unloaded';
  };
  return sample;
  function sample(step,at){
    if(invalid||!probeSteps.includes(step)&&step!=='refresh_finishing'&&step!=='post_refresh_unload')return;
    try{
      for(const source of sources){
        const {start,cursor}=source;
        const tail=startEvidence(root,start.side,undefined,start.name,cursor);
        if(tail.missing||tail.offset-start.offset>512*1024)return discard();
        if(tail.offset===cursor.offset)continue;
        changedLog??=start.name;
        if(changedLog!==start.name)unloadAmbiguous=true;
        if(tail.partial){
          // Do not retain a previous result while newer evidence is incomplete.
          delete timing.reloadSamples;
          return;
        }
        const delta=readLogDelta(root,cursor,line=>{
          line=line.trimEnd();
          if(line===forcedReload){
            if(announced)unloadAmbiguous=true;
            announced=true;
          }
          if(seen.beginAt!=null&&line.startsWith('Reloading assemblies '))unloadAmbiguous=true;
          if(seen.domainAt!=null&&line.startsWith('Asset Pipeline Refresh ')&&!line.includes('ForceDomainReload'))
            unloadAmbiguous=true;
          if(seen.refreshAt!=null){
            if(/^Unloading \d+ Unused Serialized files \(Serialized files now loaded: \d+\)$/.test(line)){
              if(seen.unloadAt!=null||file!==start.name)unloadAmbiguous=true;
              else seen.unloadAt=Math.max(at,now());
            }else if(/^(Unloading \d+ unused Assets\b|Total: [\d.]+ ms \(FindLiveObjects:)/.test(line)){
              if(seen.unloadAt!=null&&file===start.name)seen.unloadedAt??=Math.max(at,now());
              else unloadAmbiguous=true;
            }
          }
          let key;
          if(line==='Begin MonoManager ReloadAssembly')key='beginAt';
          else if(line==='Pipeline Server stopped')key='stoppedAt';
          else if(/^(Start HTTP server: port:\d+|Pipeline: Descriptor written to )/.test(line))key='serverAt';
          else if(/^Domain Reload Profiling:\s*\d+ms/.test(line))key='domainAt';
          else if(/^Asset Pipeline Refresh .*Total:\s*[\d.]+ seconds .*ForceDomainReload/.test(line))key='refreshAt';
          else return;
          file??=start.name;
          if(file!==start.name)return discard();
          // Both the server start and its descriptor indicate the same restart.
          if(key==='serverAt'&&seen.serverAt!=null&&seen.domainAt==null)return;
          const prior={stoppedAt:'beginAt',serverAt:'stoppedAt',domainAt:'serverAt',refreshAt:'domainAt'}[key];
          if(seen[key]!=null||prior&&seen[prior]==null)return discard();
          seen[key]=Math.max(at,now());
          const statusMs=(timing.spentMs.status??0)+
            (timing.step==='status'?Math.max(0,seen[key]-timing.stepSince):0);
          if(key==='serverAt')seen.statusMsAtRestart=statusMs;
          if(key==='domainAt')seen.statusMsAtDomain=statusMs;
          if(key==='refreshAt'){
            seen.refreshStep=step;
            seen.statusMsAtRefresh=statusMs;
            seen.probeMsAtRefresh=probeSteps.reduce((sum,k)=>sum+(timing.spentMs[k]??0),0)+
              (probeSteps.includes(timing.step)?Math.max(0,seen.refreshAt-timing.stepSince):0);
          }
        },512*1024);
        if(invalid||delta.state!=='clear'||delta.end!==tail.offset)return discard();
        source.cursor=tail;
      }
      if(seen.stoppedAt!=null){
        if(!originalAlive())return discard();
        timing.reloadSamples={...seen};
      }
    }catch{discard();}
  }
}

// The Node coordinator can serve both Editors at once. Its CPU and
// resident memory describe overlapping process intervals, never child
// processes or per-Editor allocations. Reuse the existing physical timer.
function workerSampler(timing){
  let next=-Infinity,baseline;
  return (step,at)=>{
    if(!step||step.startsWith('peer.'))return;
    const compiling=step==='recompile',exit=compiling&&timing.cliExitedAt!=null;
    if(at<next&&!exit&&timing.verifiedAt==null)return;
    next=at+2000;
    try{
      const {user,system}=process.cpuUsage(),cpu=user+system,rss=process.memoryUsage.rss();
      if(![cpu,rss].every(v=>Number.isSafeInteger(v)&&v>=0))return;
      const period=compiling?'compile':'recovery',worker=timing.worker??={};
      const row=worker[period]??={samples:0,peakRssMiB:0};
      row.samples++;
      row.peakRssMiB=Math.max(row.peakRssMiB,Math.ceil(rss/MiB));
      baseline??=cpu;
      if(cpu>=baseline)row.cpuMs=Math.round((cpu-baseline)/1000);
      if(exit)baseline=cpu;
    }catch{/* Diagnostics cannot block a read or change admission. */}
  };
}

// One instance per actual recompile, including independent migration passes.
// Keep the active child separate from historical process IDs and probe times.
export function compilerTiming(root,side,child,now,originalAlive,admission){
  const logs=['Editor.log','EditorCli.log'].map(name=>startEvidence(root,side,undefined,name));
  const start=now();
  const timing={cliStartedAt:start,step:'recompile',stepSince:start,spentMs:{}};
  if(admission)timing.admission=admission;
  const physical=physicalSamples(timing,now,step=>step==='recompile'?'compile':step.startsWith('peer.')?'peer':
    probeSteps.includes(step)?'probe':deferredSteps.includes(step)?'deferred':'other',workerSampler(timing));
  let sampleProgress,discardedProbe=false;
  const watchMemory=()=>physical.watch(()=>timing.step,(step,at)=>sampleProgress?.(step,at));
  let phase='compiling',reason='',afterMiss=false,stopMemory;
  // Keep postCliMemory comparable to earlier runs. Use the launch budget's
  // system/process minimum only at CLI exit and official status returns.
  function sampleMemory(){
    let free;
    try{free=Math.floor(availableBytes()/MiB);}catch{return;}
    if(!Number.isSafeInteger(free)||free<0)return;
    const memory=timing.postCliMemory??={minimumMiB:free,samples:0};
    if(!memory.samples&&timing.step==='recompile')memory.exitMiB=free;
    memory.minimumMiB=Math.min(memory.minimumMiB,free);
    memory.latestMiB=free;
    memory.samples++;
    return free;
  }
  function refreshResult(outcome){
    const checks=timing.refreshChecks??={results:{},recheckStatusMs:0,recheckEditorMs:0};
    sampleDuration(checks.results,outcome,Math.max(0,now()-timing.stepSince));
    afterMiss=outcome!=='confirmed';
  }
  const send=(pid=null,diagnostics,locations)=>child(pid,{side,phase,reason,timing,diagnostics,locations});
  function move(step,at){
    const {step:prior,stepSince,spentMs}=timing;
    physical.sample(prior,at);
    if(discardedProbe){
      timing.reloadProgress.discardedProbeMs=(timing.reloadProgress.discardedProbeMs??0)+Math.max(0,at-stepSince);
      discardedProbe=false;
    }
    spentMs[prior]=(spentMs[prior]??0)+at-stepSince;
    if(afterMiss&&prior==='status')timing.refreshChecks.recheckStatusMs+=at-stepSince;
    if(afterMiss&&prior==='vm_auto_editor_state')timing.refreshChecks.recheckEditorMs+=at-stepSince;
    timing.step=step;
    timing.stepSince=at;
    if(sampleProgress&&(probeSteps.includes(prior)||probeSteps.includes(step))){
      // On transition, spentMs already includes the whole previous read.
      const closing=prior==='status'&&miss?.start===stepSince&&miss.critical&&
        (step==='retry_editor_check'||step==='retry_reload')&&timing.reloadSamples?.domainAt==null;
      sampleProgress(probeSteps.includes(prior)?prior:step,at);
      // The status reply and its synchronous closing log sample are not
      // simultaneous. Bind only a newly observed profile to that exact miss.
      if(closing&&timing.reloadSamples?.domainAt>=miss.at)
        miss.profileAtClose=timing.reloadSamples.domainAt;
    }
    if(deferredSteps.includes(step))timing.lastUnmet=reloadWait(step);
    if(step==='vm_auto_editor_state'){
      timing.exitToEditorStateMs??=at-timing.cliExitedAt;
      timing.editorStateQueries=(timing.editorStateQueries??0)+1;
    }
    if(step==='status'){
      delete timing.reachableAt;
      delete timing.idleAt;
      timing.firstProbeAt??=at;
      timing.exitToProbeMs=timing.firstProbeAt-timing.cliExitedAt;
      timing.probes=(timing.probes??0)+1;
    }
  }
  function stable(at){
    timing.firstStableAt??=at;
    timing.exitToStableMs=timing.firstStableAt-timing.cliExitedAt;
  }
  function check(step,unmet='',pid=null){
    const at=now();
    phase='confirming';
    if(timing.confirmingAt==null)timing.lastUnmet='Zero errors but compilationFailed=true. Awaiting a new domain and clean status.';
    timing.confirmingAt??=at;
    if(step==='vm_pt_queue_refresh_state')stable(at);
    if(step==='recompile_status')timing.statusPid=pid;
    if(unmet)timing.lastUnmet=unmet;
    move(step,at);
    send(pid);
  }
  function verdict(result,message='',unresolvedPid=null,diagnostics,locations){
    const at=now();
    stopMemory?.();
    stopMemory=undefined;
    phase=result;
    reason=message;
    if(timing.confirmingAt!=null)timing.confirmationMs=at-timing.confirmingAt;
    move(result==='uncertain'?null:'awaiting_editor_check',at);
    if(diagnostics){
      timing.exitToResultMs=at-timing.cliExitedAt;
      if(diagnostics.status)timing.cliStatus=diagnostics.status;
    }
    send(unresolvedPid,diagnostics,locations);
  }
  function inspect(step,editor){
    const at=now();
    if(editor){
      const unmet=editorWait(editor);
      if(unmet){
        timing.lastUnmet=unmet;
        move('retry_editor_check',at);
      }else{
        stable(at);
        timing.verifiedAt=at;
        timing.exitToVerifiedMs=at-timing.cliExitedAt;
        move(null,at);
        if(step==='confirmed_reload'){
          timing.reusedReloadCheck=true;
          send();
          // Let the next compiler start preflight before the optional
          // log scan. The polling task still drains it before shutdown.
          return yieldTurn().then(()=>{timing.engine=engineTimes(root,logs);send();});
        }
        timing.engine=engineTimes(root,logs);
      }
    }else{
      if(step==='vm_pt_queue_refresh_state')stable(at);
      move(step,at);
    }
    send();
  }
  // A later read of this already verified Editor is not part of its first
  // recovery time. Keep it visible without repeating domain verification
  // or charging the inactive gap to either check.
  function recheck(trigger,afterTimeout){
    const peer=timing.peerCheck??={rounds:0,probes:0,spentMs:{}};
    if(afterTimeout)peer.overlapAfterStateTimeout=true;
    peer.rounds++;
    peer.trigger=trigger;
    peer.startedAt=now();
    delete peer.verifiedAt;
    delete peer.lastUnmet;
    function record(step,editor){
      const at=now();
      if(peer.step)physical.sample('peer.'+peer.step,at);
      if(peer.step)peer.spentMs[peer.step]=(peer.spentMs[peer.step]??0)+Math.max(0,at-peer.stepSince);
      if(step==='status')peer.probes++;
      if(editor){
        const unmet=editorWait(editor);
        if(unmet)peer.lastUnmet=unmet;
        else peer.verifiedAt=at;
        step=unmet?'retry_editor_check':null;
      }
      peer.step=step;
      peer.stepSince=at;
      send();
    }
    return {record,recheck,watchMemory:()=>physical.watch(()=>peer.step&&'peer.'+peer.step),
      editorResult:(outcome,ms)=>sampleDuration(peer.editorStateResults??={},outcome,ms),
      statusResult(outcome,ms,fresh,rechecking){
        statusSample(peer,outcome,ms,fresh);
        if(outcome==='error'||outcome==='STATUS_NO_INSTANCES'&&!rechecking){
          peer.lastUnmet='Official status failed ('+outcome+')';
          record('status_failed');
        }
      }};
  }
  // A failed read can span the domain profile, yet finish before Unity's
  // forced refresh does. The tail of that refresh and any following asset
  // unload share one retry budget. Neither observation can prove idle.
  let miss;
  function retryPhase(step,retry,at){
    if(step==='refresh_finishing'||step==='post_refresh_unload')return step;
    if(step!=='refreshed')return;
    // A forced refresh can follow the closing profile in the next tick.
    // Give its unload the same single sampling interval as a refresh that
    // was already visible, without moving the original retry deadline.
    if(retry.triggerPhase==='refresh'||retry.profileOnReturnMs!=null)
      retry.checkUntil??=Math.min(retry.until,timing.reloadSamples.refreshAt+timing.physicalMemory.intervalMs);
    if(at<retry.checkUntil)return 'post_refresh_check';
  }
  function unloadRetry(deadline){
    const at=now(),retry=timing.unloadRetry;
    if(retry){
      if(retry.endedAt!=null)return;
      // A delayed timer must not schedule a final tick past the budget.
      const elapsed=at+1000>Math.min(retry.until,deadline-statusTimeoutMs);
      const step=elapsed?'limit':sampleProgress.retryStep();
      const phase=retryPhase(step,retry,at);
      if(phase)return phase;
      retry.endedAt=at;
      retry.resumedBy=step;
      return;
    }
    const last=miss,seen=timing.reloadSamples,progress=timing.reloadProgress;
    miss=undefined;
    if(!last||!seen||progress?.reloadedAt==null)return;
    const onReturn=last.profileAtClose!=null&&last.profileAtClose===seen.domainAt&&seen.domainAt<=progress.reloadedAt;
    const acrossDomain=progress.announcedAt!=null&&seen.refreshAt==null&&
      last.start<seen.domainAt&&(seen.domainAt<=last.at||onReturn)&&last.start<=progress.reloadedAt;
    const afterRefresh=last.code==='STATUS_ALL_UNREACHABLE'&&seen.unloadAt!=null&&
      last.start>=progress.reloadedAt&&last.start>=seen.refreshAt;
    // The same failed status can span BOTH the domain profile and the
    // forced refresh. Allow at most one normal sample interval after the
    // observed refresh for a new unload to appear. Never restart that
    // interval on silence, or add it to the existing retry budget.
    const acrossRefresh=last.code==='STATUS_ALL_UNREACHABLE'&&progress.announcedAt!=null&&
      last.start<seen.domainAt&&seen.refreshStep==='status'&&seen.refreshAt<=progress.reloadedAt;
    if(!acrossDomain&&!acrossRefresh&&!afterRefresh)return;
    // Count wall time already consumed since the previous reply. No
    // phase change can renew this limit or use the last full status slot.
    const until=last.at+retryGap(last.ms);
    if(at+1000>until||until+statusTimeoutMs>deadline)return;
    const plan={startedAt:at,until,triggerMs:last.ms,trigger:last.code,
      triggerPhase:acrossDomain?'domain':acrossRefresh?'refresh':'unload',
      ...(acrossDomain&&onReturn?{profileOnReturnMs:seen.domainAt-last.at}:{})};
    const phase=retryPhase(sampleProgress.retryStep(),plan,at);
    if(!phase)return;
    timing.unloadRetry=plan;
    return phase;
  }
  const reload=watchReload(root,logs,now,originalAlive,progress=>{
    timing.reloadProgress={...timing.reloadProgress,...progress};
    if(progress.discardedReads&&probeSteps.includes(timing.step))discardedProbe=true;
    if((timing.step==='pipeline_stopped'||timing.step==='reload_announced')&&progress.stage)send();
  });
  return {
    recheck,watchMemory,pipelineStopped:reload.poll,reloadDeadline:reload.reloadDeadline,unloadRetry,
    expectDomain(reserve){
      reload.expectDomain(timing.cliExitedAt,reserve?()=>timing.firstProbeAt==null&&reserve():undefined);
      sampleProgress=sampleReload(root,logs,originalAlive,timing,now);
    },
    observedReload:()=>timing.reloadProgress?.reloadedAt!=null,
    editorResult(outcome,ms){
      if(outcome==='idle')timing.idleAt=now();
      sampleDuration(timing.editorStateResults??={},outcome,ms);
    },
    statusResult(outcome,ms,fresh,rechecking,unavailable,renew){
      if(outcome==='reachable')timing.reachableAt=now();
      if(unavailable)sampleProgress?.unavailable(ms);
      const free=sampleMemory();
      const retry=timing.unloadRetry;
      if(retry?.endedAt!=null&&!retry.outcome)Object.assign(retry,{outcome,ms});
      const negative=unavailable&&outcome==='STATUS_ALL_UNREACHABLE'||rechecking&&outcome==='STATUS_NOT_READY';
      miss=negative&&!renew&&!timing.shellRenewal&&!timing.editorStateQueries&&timing.step==='status'&&
        timing.stepSince>=timing.reloadProgress?.serverAt?{start:timing.stepSince,at:now(),ms,code:outcome,
          critical:outcome==='STATUS_ALL_UNREACHABLE'&&free<reserveMiB}:undefined;
      if(renew)timing.shellRenewal={retiredAt:now(),trigger:outcome,triggerMs:ms};
      else if(fresh&&timing.shellRenewal&&!timing.shellRenewal.outcome)
        Object.assign(timing.shellRenewal,{outcome,ms});
      // STATUS_NOT_READY must have passed the structured single-error
      // and original-PID checks. It is neither a shell fault nor an exit.
      reload.response(outcome,unavailable||rechecking&&outcome==='STATUS_NOT_READY',ms);
      statusSample(timing,outcome,ms,fresh);
      if(unavailable&&timing.reloadProgress?.reloadedAt!=null&&timing.stepSince>=timing.reloadProgress.reloadedAt)
        sampleDuration(timing.afterReloadStatus??={},outcome,ms);
      // A hard failure can leave the normal observation loop immediately.
      if(outcome==='error'||outcome==='STATUS_NO_INSTANCES'&&!rechecking){
        timing.lastUnmet='Official status failed ('+outcome+')';
        move('status_failed',now());
        send();
      }
    },
    started(pid){
      timing.cliPid=pid;
      physical.sample(timing.step,now());
      stopMemory=watchMemory();
      send(pid);
    },
    exited(){
      const at=now();
      timing.cliExitedAt=at;
      timing.cliMs=at-start;
      sampleMemory();
      move('read_result',at);
      send();
    },
    check,verdict,inspect,refreshResult
  };
}
