// Shared cross-process queue. A binding describes one project or a group of Editors.
import {randomBytes,randomUUID} from 'node:crypto';
import {exchangeKey,commitWhenReady,awaitExchange} from './write-exchange.mjs';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {finished} from 'node:stream/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createStore,owner,terminal,digest,alive,listenerWriter} from './store.mjs';
import {createRuntime} from './runtime.mjs';
import {registerCase,caseProof,priorCase,matchCase,reusedCase,validSummary} from './case-reuse.mjs';
import {resultProgress,processResults,finishResults} from './result-processing.mjs';
import {sessionSummary} from './selection-play.mjs';
import {finishConflicts,checkListeners,listenerHints,idleConflict,submissionWork,storageCheck} from './submission.mjs';
import {bindTestListener} from '../unity-cli-client.mjs';
import {borrowedListener} from './borrowed-listener.mjs';
import {idleMemory} from './idle-memory.mjs';
import {handoff} from './handoff.mjs';
import {resolveReview,requestClosedEdit,finishClosedEdit} from './review-resolution.mjs';
import {reviewSummary,reviewView,runningDeviceLoss,reviews,watchMine,watchFiles,watchesFiles,acknowledge,pendingSections,fileWaits,finishFailure,sectionReminder} from './review-progress.mjs';
import {preload,workerContext} from './worker-inputs.mjs';
import {sectionPatch,sectionPatchView,planSectionPatch,pollSectionPatch,checkSectionPatch} from './section-patch.mjs';
import {directInputs,preparePatch,publishPatch,readPatch} from './source-patch.mjs';
import {claimRisks,directEdit,directPath,fileCommand,fileNotice,patchConflicts,pathsFor,retainedClaims} from './file-claims.mjs';
import {waitForFiles} from './file-wait.mjs';
import {inspectFileOwners} from './file-owners.mjs';
import {checkTaskTag} from './task-tag.mjs';
import {toolActivity,warnToolActivity,warnToolPlans,guardEntry,releaseEntry} from './tool-activity.mjs';
import {compilerNotices,priorCompilerNotice,compilerSites,confirmPlayerRefresh} from './compile-notices.mjs';
import {errorReceipt} from './compiler-errors.mjs';
import {acceptedDrift,callerPreview,checkPendingFiles,closedSections,fileOverlaps,incomingSections,requesterInspections,sectionPreview,sectionCommand,sectionList,releasedSections} from './file-sections.mjs';
import {publicationCommand,publicationOrder,scanPublication} from './publication.mjs';
import {heldView,holdDeadline,holdMessage,holdSnapshot,reportProgress,offerWindow,automaticWindow,admissionAlerts,holdLimit,restorationProgress,testProgressSnapshot,testProgressMessage,startRunnerHeartbeat} from './hold-progress.mjs';
import {offerRepair,declareRepairRoot,repairInfo,repairWaitReason,repairSource,finishRepairs,verifyRepairRetry,retainedVerification} from './migration-repair.mjs';
import {startEvidence,finishEvidence,scriptWaitMonitor,scriptWaitDiagnostic} from './test-evidence.mjs';
import {exceptionReader,exceptionMessage,exceptionLocation,firstStack} from './repeated-exceptions.mjs';
import {inputTrace,inputChanges,beforeTestChanges} from './test-inputs.mjs';
import {observePlayerInputs} from './player-inputs.mjs';
import {caseEvidence,waitReportStage,caseWaitSource,caseWaitReport} from './case-stack.mjs';
import {caseReview,retryScope,failedCasesReason,linkCases,caseLoad,caseProblems,caseDetails,testMemory} from './case-retry.mjs';
import {caseResults,recordCase,recordBoundary,startupIncident,previousStartup,exceptions,recordException,testNotices,warnTests,watchTest,playRisks,requestedPlay,requestedListener,caseListener,warnRisks,loadId} from './test-notices.mjs';
import {deviceNotice,deviceMessage,recordDeviceLoss} from './device-loss.mjs';
import {editorPreflight,editorCrashes,deviceLogHint,burstSince,burstMessage,afterCompileBurst,noticeTestBurst,testStamp,repeatedBurst,burstNotices,
  testBoundary as checkBoundary} from './burst-evidence.mjs';
import {confirmedStartups,entryContext,failureMessage,initialEditors,recentStartups,startupNotices,
  testDiagnostics,warnStartups} from './test-context.mjs';
import {compilerActivity,compilerActivityLabel,compilerWait,liveCompilerReason,compilationMilestone,playerAdmission,testPhysicalReading,workerObservation,workerLabel} from './compile-budget.mjs';
import {clockMs,compilerDurations,editorChecks,statusTimeoutMs,waitForNextProbe} from './compiler-timing.mjs';
import {splitRestoration,returnTestEdit} from './test-restoration.mjs';
import {testPreparation,preparationView,preparationProgress,preparationLabel,preparationFailure,publicationIssue,preparationMilestone,preparationTiming} from './test-preparation.mjs';
import {nativeProgress,nativeTiming,nativeView,requestNativeCancel} from './native-operation.mjs';
import {nativeFailure} from './native-review.mjs';
import {readManifest,captureManifest,manifestIssue,inputProposal,publicationGuard,missingSourceMetadata} from './verification-inputs.mjs';
import {listenerHandoff,listenerTimer,discoveryGap,outsidePlay,idlePlay,patchListeners,warnPatchListeners} from './listener.mjs';
import {reserveRecovery,attachRecovery,reserveResume,verifyStoppedEditors,rememberEditors,parkForTransfer} from './listener-recovery.mjs';

const canonical=root=>{
  if(!path.isAbsolute(root))throw Error('Specify an absolute Unity project root.');
  const dir=fs.realpathSync.native(root);
  for(const sub of ['Assets','Packages','ProjectSettings']){
    if(!fs.lstatSync(path.join(dir,sub)).isDirectory())throw Error('Invalid project root '+dir);
  }
  return dir;
};
export const projectRoot=canonical;

// Explicit opt-in for project-owned single-operation adapters. The same
// parser binds the ticket and the client. Never infer ownership from a
// command name, output location, current directory or build subtarget.
function automationRequest(roots,argv){
  const [tool,json,seconds='default',saved]=argv;
  if(argv.length>4||typeof tool!=='string'||!/^vm_[a-z0-9_]{1,96}$/.test(tool)||
     typeof json!=='string'||saved!==undefined&&(typeof saved!=='string'||!path.isAbsolute(saved)))
    throw Error('Use automation <vm_command> <JSON> [seconds|default] [absolute receipt path].');
  let args;
  try{args=JSON.parse(json);}catch{throw Error('Expected JSON automation arguments.');}
  const target=args?.expectedProjectPath;
  if(!args||Array.isArray(args)||typeof target!=='string'||!path.isAbsolute(target)||target.includes('\0')||
     target.split(/[\\/]/).includes('..'))
    throw Error('Supply one absolute registered expectedProjectPath.');
  const role=Object.keys(roots).find(key=>!path.relative(roots[key],target));
  if(!role)throw Error('expectedProjectPath must match a registered Editor.');
  const project=roots[role],build=tool==='vm_auto_build_start';
  const timeout=seconds==='default'?(build?7200:50):Number(seconds);
  if(typeof seconds!=='string'||seconds!=='default'&&!/^[1-9]\d{0,4}$/.test(seconds)||!Number.isInteger(timeout)||timeout<1||timeout>86400)
    throw Error('Use 1..86400 seconds for a persistent job. A single CLI call is limited to 60 seconds.');
  if(saved){
    const relative=path.relative(path.join(project,'Logs'),saved);
    if(!relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))
      throw Error('Place private receipts under the target project Logs.');
  }
  return {role,project,tool,args:{...args,expectedProjectPath:project},timeout,saved,build};
}

export function createEditorQueue({projects,entry,entryArgs=[],directory,actions={},playerOutputs,inspectHost,inspectFailedHost,
    preflightListeners=[],prepareTest,checkStorage=()=>{}}){
  const roles=Object.keys(projects);
  if(!roles.length||roles.length>2)throw Error('Select one Editor or a paired group.');
  const roots=Object.fromEntries(roles.map(role=>[role,canonical(projects[role])]));
  const primary=roots[roles[0]], names=new Map(roles.map(role=>[roots[role],role]));
  if(names.size!==roles.length)throw Error('Duplicate Editor in group.');
  const masks=Object.fromEntries(roles.map((role,index)=>[role,1<<index]));
  if(roles.length===2)masks.both=3;
  const defaultScope=roles.length===2?'both':roles[0];
  const home=process.env.LOCALAPPDATA||os.homedir();
  const key=process.platform==='win32'?primary.toLowerCase():primary;
  const folder=directory??path.join(home,'VMUnityAutomation','EditorQueue',digest(key));
  const {Queue,nativeJob:dispatchNative,nativePending,polls}=createStore(folder,masks[defaultScope],roots,presentJobs);
  Queue.listenerRecoveryEnabled=typeof inspectFailedHost==='function';
  const {nativeJob,take:takeEvidence,clear:clearEvidence}=caseEvidence(dispatchNative,roots,masks);
  const services=createRuntime({roots,masks,names,primary,actions,defaultScope,inspectHost,playerOutputs});
  const binding=Queue.projectBinding;
  const preparation=testPreparation(prepareTest,roots,masks,actions);
  const {describe,revision,entryRevision,loadedRevision,pendingSources,refreshState,
    inspectEditors,obstacle,pause}=services;

  const memory=idleMemory({roots,masks,entry,entryArgs,inspectEditors});
  const waitSeconds=3600;
  const checkInterval=5000;
  // Share a refusal for one normal poll only. Commands that inspect or
  // manage Play, or can use this side as an idle host, still check it.
  function externalProbeMask(spec,interactive,confirmation){
    if(interactive||confirmation||spec.listener||spec.guardPeer||spec.releaseHost||
       spec.recovery||['probe','open'].includes(spec.kind))return 0;
    return spec.allowHost?spec.mask&(spec.build|spec.playMask):spec.mask;
  }
  // Borrowing, probing, restoring or reusing a listener always needs
  // its own live observation. Share only a refusal, never permission.
  function admissionProbe(spec,interactive,confirmation){
    const mask=externalProbeMask(spec,interactive,confirmation);
    const editOnly=spec.autoListener||spec.offer||spec.playerBuild?0:
      spec.kind==='patch'||spec.kind==='compile'?mask:spec.test?mask&(spec.build??0):0;
    const reopen=!interactive&&!confirmation&&!spec.recovery&&!spec.listener&&!spec.guardPeer&&!spec.releaseHost&&
      (spec.test||spec.kind==='compile'||!!spec.exportProduct)&&!['probe','open'].includes(spec.kind);
    return {mask,editOnly,reopen,interval:checkInterval,idleReason:(side,seq)=>
      side+' '+idlePlay+' (observed by #'+seq+'). This request requires Edit Mode on '+side+
      '. Waiting for a fresh check.'};
  }
  function rejectedCheck(states,reason,since,probe){
    const at=Date.now();
    const external=states.find(s=>reason===s.side+' '+outsidePlay&&s.stable===true&&s.paused===false&&
      s.playing===true&&!s.idleHost&&!s.hostActivity&&!s.pending&&Number.isSafeInteger(s.pid)&&s.pid>0);
    const idle=probe.editOnly&&states.find(s=>(masks[s.side]&probe.editOnly)&&
      reason.startsWith(s.side+' '+idlePlay)&&s.stable===true&&s.paused===false&&s.dirty===false&&
      s.playing===true&&s.idleHost===true&&!s.hostActivity&&!s.failedHost&&!s.pending&&Number.isSafeInteger(s.pid)&&s.pid>0);
    return {at,elapsedMs:Math.max(0,at-since),retryAt:at+checkInterval,...(idle?{idleSide:idle.side}:{}),
      mask:idle?masks[idle.side]:external?masks[external.side]&probe.mask:0};
  }
  function sampleEntry(file){
    try{
      if(file.startsWith(path.join(primary,'Tools')+path.sep)&&fs.realpathSync(file)===file&&
         ['.mjs','.ps1'].includes(path.extname(file))&&fs.statSync(file).isFile())
        return entryRevision({file});
    }catch{/* A save or rename in progress is not approval to run new bytes. */}
    return null;
  }
  // Compare explicitly on demand. Read files outside the database and
  // check the entire guard again before reporting an advisory projection.
  function inspectInputs(store,id){
    const sample=read=>store?read(store):Queue.snapshot(read);
    const context=db=>{
      const row=db.mine(id),link=db.verification(id,true)??db.patchDependency(id,true);
      if(!(link?.allowed||link?.confirmed)||!link.guard||row.started!==null||!['queued','waiting','checking'].includes(row.state))
        throw Error('Use inspect-inputs for your waiting --follow-latest or confirmed --after-patch verification before dispatch.');
      return {row,link};
    };
    const initial=sample(context);
    if(!initial.link)throw Error('No pending verification.');
    const {guard}=initial.link,changes=[],updates=new Map();
    manifestIssue(roots,masks,initial.row.mask,guard,changes,updates);
    const result=sample(db=>{
      const {row,link}=context(db);
      if(row.seq!==initial.row.seq||row.mask!==initial.row.mask||JSON.stringify(link.guard)!==JSON.stringify(guard))
        throw Error('Verification changed during inspection. Read status and compare again.');
      const items=changes.slice(0,32);
      const view=items.map(({index,metadata})=>{
        const file=guard.files[index];
        return {side:file.side,path:file.path+(metadata?'.meta':'')};
      });
      const registrations=items.length?sectionList(db,owner,Date.now(),view):[];
      const matches=new Map();
      const reviewed=(old,to)=>{
        if(!matches.has(old))matches.set(old,db.reviewedInput(id,old,to));
        return matches.get(old);
      };
      const candidate=inputProposal(id,guard,changes,updates,reviewed);
      const files=items.map(({index,metadata,change,lines},i)=>{
        const old=guard.files[index],fresh=updates.get(index);
        const sections=metadata?[]:registrations.filter(s=>s.side===old.side&&s.path===old.path&&
          (s.requester===owner||s.owners.some(c=>c.owner===owner))).map(s=>({id:s.id,state:s.state,selection:s.selection,
            ...(s.state!=='reviewed'&&s.existing?{existing:true}:{})}));
        const detail=candidate?.files[i]??(!metadata&&fresh?.hash?{from:old.hash,to:fresh.hash,
          section:!old.rows?reviewed(old,fresh.hash):undefined}:undefined);
        const section=detail?.section;
        const recheck=section?.patchSeq&&!db.reviewedInput(id,old,fresh.hash,true)?
          ['files','recheck',section.id]:undefined;
        return {...view[i],change,...detail,...(recheck?{recheck}:{}),...(sections.length?{sections}:{}),
          ...(lines&&!detail?.ranges?{lines}:{}),
          ...(!candidate&&!detail?.section?{reason:metadata?'metadata-requires-independent-check':
            sections.some(s=>s.existing)?'existing-without-preapproval':
            sections.some(s=>s.state==='pending'||s.state==='accepted')?'awaiting-section-review':
            old.rows&&!old.reviewChanges?'review-lines-only':'no-eligible-proof'}:{})};
      });
      const prior=db.inputReview(id);
      return {id,seq:row.seq,state:row.state,advisory:true,count:changes.length,omitted:changes.length-files.length,
        result:!changes.length?'matched':candidate&&!prior?.confirmed&&(!prior||prior.digest===candidate.digest)?
          'review-candidate':'blocked',files,
        advice:'Check all changes, earlier writers and the selected listener. Only confirm with inputReview.confirm from status at admission.'};
    });
    if(!result.seq)throw Error('Verification no longer available.');
    return result;
  }
  // Only the owner's explicit detail or wait call samples a patch.
  // No background scan of the queue or file reads under the write lock.
  function patchWarning(db,summary){
    if(!summary.mine||!summary.afterPatch?.confirmed||summary.inputReview||summary.startedAt||
       !['queued','waiting','checking'].includes(summary.state))return;
    try{
      const preview=inspectInputs(db,summary.id);
      if(preview.count)return {count:preview.count,result:preview.result,inspect:['inspect-inputs',summary.id],
        files:preview.files.slice(0,8).map(({side,path,change,recheck})=>({side,path,change,recheck}))};
    }catch{/* Admission still checks the entire protected manifest. */}
  }
  function reviewInputs(db,id,args){
    if(!id||args.length!==2||args[1]!=='--verified'||!/^[a-f0-9]{64}$/.test(args[0])||
       process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
      throw Error('Use review-inputs <own ticket> <observed digest> --verified only after inspecting the proposed listener or every proposed source or initial .meta GUID.');
    const row=db.mine(id),review=db.inputReview(id);
    if(!review?.confirm||review.digest!==args[0])throw Error('No matching pending input review. Inspect status again.');
    const link=db.verification(id,true)??db.patchDependency(id,true),guard=link?.guard;
    if(!guard)throw Error('The bound receipt is no longer available. No consent recorded.');
    const check=checkProtected(row.mask,guard,'admission',id,db);
    const proposal=review.listener?!check.conflict&&db.preparedListener(id,link):check.proposal;
    if(!proposal||proposal.digest!==review.digest)
      throw Error(review.listener?'Protected inputs or listener restoration changed again. No consent recorded. Inspect status or resubmit.':
        'Protected files or metadata changed again. No consent recorded. Restore the inspected version or cancel and resubmit.');
    db.confirmInputs(id,row.pid,guard,proposal);
  }
  function reviewEntry(db,id,args){
    if(!id||args.length!==3||args[2]!=='--verified'||!args.slice(0,2).every(s=>/^[a-f0-9]{64}$/.test(s))||
       process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
      throw Error('Use review-entry <own ticket> <queued SHA256> <observed SHA256> --verified after inspecting the entry.');
    const row=db.mine(id),review=db.entryReview(id);
    if(!review?.confirm||review.queuedSha256!==args[0]||review.observedSha256!==args[1]||!alive(row.pid))
      throw Error('No matching pending entry review. Inspect status again.');
    if(sampleEntry(path.resolve(primary,review.path))!==review.observedSha256)
      throw Error('Entry changed again or unavailable. Inspect the next observation before confirming.');
    db.confirmEntry(id,row.pid,review);
  }
  function print(value){
    if(value?.route==='direct'||value?.direct?.length){
      const scripts=!value.toolActivity&&(value.direct??[value]).some(f=>/^Tools\/.+\.(mjs|ps1)$/i.test(f.path));
      console.error('Direct edit. No Editor ticket, file claim or section approval needed for direct paths. Preserve other edits and stage only your changes.'+
        (scripts?' For shared test scripts, use files impact <role> <Tools/file> and files guard-entry before saving.':''));
    }
    warnToolActivity(value);
    const callers=value?.consumerReview??(value?.advisory&&value);
    if(callers?.consumers?.length)console.error('Check caller versions before staging this split. See consumers and compare HEAD, index and worktree.');
    if(callers?.status==='incomplete')console.error(callers.reason);
    if(value?.sectionOptions?.length)console.error('Another owner has this file. See sectionOptions to preview or request independent lines. Approval is still required.');
    if(value?.changeReview?.length)console.error('Check changeReview for '+value.changeReview.length+
      ' file difference(s). A claim does not identify the author. Review before editing or staging.');
    if(value?.sharedReview?.length)console.error('Shared files need review ('+value.sharedReview.length+
      '). Check sharedReview, remaining worktree lines and dependencies in the committed tree before pushing.');
    console.log(JSON.stringify(value));
  }
  const scopeName=mask=>Object.keys(masks).find(role=>masks[role]===mask);
  function dispatchSpec(kind,args){
    const spec=describe(kind,args);
    // A standalone stop still targets just the host. Reserve its peer for
    // the safety check and transition, including already registered adapters.
    if(spec.releaseHost&&roles.length===2&&spec.mask!==3)
      return {...spec,guardPeer:scopeName(spec.mask),mask:3};
    return spec;
  }
  // Bind the original action, paths and role policy separately from tool
  // implementation bytes. A tool upgrade cannot silently change the request.
  // Notification-only roles do not invalidate queued work on an upgrade.
  // Explicit skip policies, including their scope, remain dispatch inputs.
  const contract=({playMask,...spec})=>digest(JSON.stringify({roots,folder,entry,entryArgs,spec,
    ...(spec.unlessRepeat?{playMask}:{}),prepareTest:!!prepareTest,
    storage:!!actions[spec.kind]?.storage,inspectHost:!!inspectHost,inspectFailedHost:!!inspectFailedHost}));
  const redact=value=>String(value??'').replace(/("(?:jobAccessToken|job_access_token|buildJobAccessToken|cleanupToken|cleanup_token)"\s*:\s*")[^"]*/gi,'$1[redacted]');
  const messages=error=>redact(error?.message??error).slice(0,1200);

  function checkProtected(mask,guard,stage,ticket,db){
    const changes=[],updates=ticket?new Map():undefined;
    const conflict=manifestIssue(roots,masks,mask,guard,changes,updates);
    const proposal=ticket&&conflict?inputProposal(ticket,guard,changes,updates,
      (old,to)=>db.reviewedInput(ticket,old,to)):undefined;
    return {conflict,proposal,protectedReport:conflict?{changes,stage,observed:Date.now()}:undefined};
  }

  function independentTest(spec){
    return spec.kind==='script'?'submit script <Tools file> [args...]':'submit '+spec.kind+' [args...]';
  }
  function preparationAdvice(spec){
    const test=spec.kind==='script'?'script <Tools file> [args...]':spec.kind+' [args...]';
    return 'After a successful finish, '+independentTest(spec)+' can prepare the current inputs. '+
      'To also require an explicit compile, use submit verify '+scopeName(spec.build)+' '+test+' after that finish.';
  }
  function rebuildWarning(spec,parent,pending,combined){
    // The finish is independently useful. A Play-only issue is still
    // reported and checked at admission under the original exact policy.
    const item=pending.issues.find(i=>i.reason==='inputs-changed'&&
      !(combined&&spec.playMask&&i.product===prepareTest?.playProduct));
    if(!item)return;
    const side=masks[item.side],build=scopeName(spec.build|side);
    const follow=(parent.mask&side)?(combined?'finish '+parent.id+' compile --submit-verify '+build+' --follow-latest <test>':
      'submit verify '+build+' --follow-latest '+parent.id+' <test> during this finish')+
      ' with a protected manifest on stdin covering '+item.side+' and every affected role. ':'';
    return 'No test queued. '+(combined?'Finish not requested. Original ticket still held. ':'')+
      'Exact verification of #'+parent.seq+' cannot rebuild '+item.side+'/'+item.product+' (inputs-changed). '+
      preparationAdvice(spec)+' '+(follow?'To accept newer inputs, use '+follow:'')+
      'Only if another operation will make the exact inputs ready, add --queue-exact after the compile scope for one admission check.';
  }
  // Only reached after the manifest check. A changed whole-Editor stamp
  // is independent of a protected file mismatch. Do not infer a writer
  // or manufacture a path from a pair of digests.
  function versionRefusal(link,side,build,actual,choice){
    const mask=masks[side],host=link.listener;
    const reference=choice?'migration':'finish',seq=choice?.seq??link.seq;
    const expected=choice?.version??link.versions[side];
    const categories=[];
    if([expected,actual].every(value=>/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(value))){
      if(expected.slice(0,64)!==actual.slice(0,64))categories.push('metadata');
      if(expected.slice(65)!==actual.slice(65))categories.push('sources');
    }
    if(!categories.length)categories.push('unclassified');
    const protectedFiles=link.guard?.files.filter(f=>f.side===side).length??0;
    const listener=host?.side===side&&host.allowHost&&!(host.build&mask);
    const writer=listener&&!choice&&listenerWriter(link);
    const candidate=writer?.plannedListener===side?writer.seq:undefined;
    const decision=choice?'selected-listener':!link.allowed?'exact-finish':listener?'original-listener':
      !(build&mask)?'outside-compile':!link.guard?.versions[side]?'missing-protected-source':'exact-policy';
    const scope={side,reference,seq,decision,compile:scopeName(build),latest:scopeName(link.allowed),
      protectedFiles,manifestMatched:!!link.guard,...(candidate?{candidateAtSubmit:candidate}:{})};
    const reason=side+' inputs changed since '+reference+' #'+seq+'. Test not started. '+
      (link.guard?'Protected manifest matched ('+protectedFiles+' on '+side+'). ':'')+
      (choice?'Selected listener version is exact.':
        !link.allowed?'Exact finish verification.':
        listener?'Original listener is exact. Only '+scopeName(link.allowed)+' can follow.'+
          (candidate?' Candidate #'+candidate+' was not selected. For a future finish use --follow-latest --accept-listener latest.':''):
        !(build&mask)?'Compile scope is '+scopeName(build)+'. '+side+' is exact.':
        !link.guard?.versions[side]?'No protected source on '+side+'. hashOnly cannot enable follow-latest.':
        'Follow-latest policy keeps '+side+' exact.');
    return {reason,inputChanges:{stage:'admission',categories,scope,count:null,changes:[],truncated:true}};
  }
  function verificationInfo(link,closed=false){
    if(!link)return;
    const writersAtSubmit=(link.writers??[]).map(({seq,kind,mask,plannedListener,exclusiveListener})=>
      ({seq,kind,editors:scopeName(mask),...(plannedListener?{plannedListener,exclusiveListener:!!exclusiveListener}:{})}));
    const risk=writersAtSubmit.map(p=>'#'+p.seq+' '+p.kind+' '+p.editors).join(', ');
    const exact=link.mask&~(link.allowed??0);
    const partial=!!link.allowed&&!!exact;
    const restricted=partial?(link.writers??[]).filter(w=>w.mask&exact).map(w=>w.seq):[];
    const note=risk?'Earlier writers at submission: '+risk+'. '+(link.allowed?
      'Only protected, recompiled scopes may adopt newer inputs.':
      'Changed bound inputs will invalidate this exact verification. Its policy is fixed. '+
      'For a future batch use finish <id> compile --submit-verify <scope> --follow-latest <test> with a protected manifest.'):undefined;
    const host=link.listener,side=host?.side,choice=host?.choice;
    const conflict=host&&(link.mask&masks[side])&&(!host.allowHost||host.build&masks[side]);
    const peer=conflict&&host.allowHost&&roles.find(r=>r!==side&&link.mask&masks[r]);
    const listenerConflict=conflict?{side,reason:host.build&masks[side]?'compile':'edit-mode'}:undefined;
    const listenerWarning=conflict?'Finish #'+link.seq+' restores '+side+' in Play Mode. '+
      (host.build&masks[side]?'Requested compilation includes '+side+'. ':'This test requires Edit Mode. ')+
      'Verification waits until that listener leaves Play.'+(peer?
        ' If its compiled inputs are already correct, a new verify '+peer+' request can reuse a verified idle listener. '+
        'That keeps '+side+' exact and cannot follow newer inputs there. For a future paired finish, consider --submit-verify auto.':''):undefined;
    const lastWriter=listenerWriter(link);
    const candidate=side&&lastWriter?.plannedListener===side?lastWriter.seq:undefined;
    const listenerDependency=host&&host.allowHost&&(link.mask&masks[side])&&!(host.build&masks[side])?
      {side,mode:host.reuse?'auto':'explicit',version:choice?'migration':'exact',compileWhenPlaying:scopeName(host.build),
        ...(host.request?{request:host.request}:{}),
        ...(candidate?{latestCandidateAtSubmit:candidate}:{}),
        ...(choice?{migrationSeq:choice.seq,migrationState:choice.state,
          ...(choice.skipped?{cancelledBeforeStart:choice.skipped}:{}),
          assemblyProof:terminal(choice.state)?choice.confirmed:null}:
          host.reuse?{assemblyProof:link.versions?!!host.reuse.assemblies:null}:{})}:undefined;
    const exactListener=listenerDependency&&exact===masks[side];
    const candidates=exactListener&&partial&&link.writers?.filter(w=>w.kind==='migration'&&w.mask===3&&w.seq>link.seq);
    const caution=choice?(choice.skipped?choice.skipped.map(n=>'#'+n).join(', ')+' cancelled before dispatch. ':'')+
      'Requires the verified '+side+' listener restored by migration #'+choice.seq+'.':
      !closed&&exactListener&&restricted.length?'Earlier writers '+restricted.map(n=>'#'+n).join(', ')+
      ' may invalidate the exact '+side+' listener inputs.'+(candidate?
        ' To require the verified restoration from #'+candidate+' instead, use accept-listener <own verification id> '+
        candidate+' before admission. For future submissions use --accept-listener latest.':
        candidates?.length?' No matching last-writer plan for automatic selection. With protected sources on both sides, '+
          'review the restoration before choosing accept-listener <own verification id> <seq>.':''):undefined;
    const warning=[listenerWarning,note,caution,partial&&!exactListener?'Exact only on '+scopeName(exact)+'. Changes there invalidate this verification'+
      (restricted.length?' (possible writers '+restricted.map(n=>'#'+n).join(', ')+')':'')+
      '. To follow all Editors, request the full compile scope, protect sources on each and use --require-all before the test.':null]
      .filter(Boolean).join(' ')||undefined;
    return {id:link.id,seq:link.seq,editors:scopeName(link.mask),bound:!!link.versions,
      exactEditors:scopeName(exact),...(partial?{exactWriters:restricted}:{}),
      mode:link.allowed?'latest':'exact',protectedFiles:link.files??0,latestEditors:scopeName(link.allowed),
      adoptedEditors:scopeName(link.adopted),writersAtSubmit,...(listenerConflict?{listenerConflict}:{}),
      ...(link.withoutListener?{withoutListener:link.withoutListener}:{}),
      ...(listenerDependency?{listenerDependency}:{}),warning};
  }

  function verificationReceipt(db,row,link){
    const mine=row.owner===owner;
    const writer=listenerWriter(link);
    const candidate=writer?.plannedListener&&writer.plannedListener===link.listener.side&&!link.listener.choice;
    const offer=mine&&candidate&&db.canSuggestListener(row,link,writer.seq);
    const after=verificationInfo(link,terminal(row.state)||!mine||candidate&&!offer);
    if(mine&&link?.repairRetry)after.repairRetry=link.repairRetry;
    return {after,followLatest:mine?followSummary(after,{ticket:offer?row.id:undefined}):undefined};
  }

  // Same projection for a read-only plan and the actual FIFO reservation.
  // A selected migration pins one listener version. It never widens allowed.
  function followSummary(after,{plan,ticket}={}){
    if(!plan&&after?.mode!=='latest')return;
    const preview=plan?{preview:true,assumesProtectedSources:true}:undefined;
    if(!after){
      const maxLatestEditors=plan.autoListener?undefined:scopeName(plan.build);
      return {...preview,maxLatestEditors,summary:'No matching active finish for this owner. Plan with your held edit or active finish ID.'+
        (maxLatestEditors&&plan.mask!==plan.build?' Only '+maxLatestEditors+' could follow with this compile scope.':'')};
    }
    const {latestEditors,exactEditors,exactWriters=[],listenerDependency:host,withoutListener}=after;
    const candidate=host?.latestCandidateAtSubmit,requested=plan?.acceptListener;
    const last=exactWriters.findLast(n=>n>after.seq);
    const pick=requested==='latest'?candidate:requested;
    const selected=host?.migrationSeq??pick;
    if(plan){
      const blocked=summary=>({...preview,finishSeq:after.seq,blocked:true,summary});
      if(!latestEditors||plan.requireAll&&latestEditors!==scopeName(plan.mask))
        return blocked('The requested compile and protected finish scopes do not overlap as required.');
      if(requested&&!withoutListener&&(!host||!exactEditors))
        return blocked(!host&&!after.listenerConflict?'Finish #'+after.seq+' borrowed no listener. No migration can be selected.':
          'Compile only the peer of the borrowed listener to select its restoration.');
      if(requested==='latest'&&!withoutListener&&last&&!candidate)
        return blocked('Last '+host.side+' writer #'+last+' has no matching listener plan.');
      if(pick&&!after.writersAtSubmit.some(w=>w.seq===pick&&w.seq>after.seq&&w.kind==='migration'&&w.editors==='both'))
        return blocked('Requested migration is outside the eligible writer list.');
    }
    const source=exactEditors?(selected??after.seq):undefined;
    const skipped=host?.cancelledBeforeStart;
    const risk=after.writersAtSubmit.filter(w=>exactWriters.includes(w.seq)&&(!selected||w.seq>selected)&&!skipped?.includes(w.seq));
    // The requested option and the selected version are separate facts.
    // Never turn the recorded request (or a missing legacy receipt) into a pin.
    const request=withoutListener?{value:'latest',via:withoutListener}:
      host&&(plan?{value:requested??'original',via:'plan'}:host.request??{value:'unrecorded'});
    const latest=request?.value==='latest';
    const missing=!withoutListener&&!selected&&(latest&&last!==undefined||Number.isInteger(request?.value));
    const resolution=withoutListener?'no-borrowed-listener':skipped?'restored-before-cancellation':selected?'selected-migration':
      missing?'missing-selection':last?'original-finish':'no-intervening-writer';
    const listenerRequest=request&&{...request,resolution};
    const selectListener=ticket&&candidate&&!selected&&!missing?['accept-listener',ticket,String(candidate)]:undefined;
    const choice=latest?(request.via==='accept-listener'?'accept-listener latest':'--accept-listener latest'):'';
    const explanation=withoutListener?'Finish #'+after.seq+' borrowed no listener. --accept-listener latest leaves the compile scope unchanged. ':
      !host?'':missing?'Listener selection is missing. Check the verification before admission. ':
      skipped?choice+' skipped '+skipped.map(n=>'#'+n).join(', ')+' cancelled before dispatch. ':
      selected&&latest?choice+' selected #'+selected+'. ':
      !last?(latest?choice+' found no intervening ':'No intervening ')+host.side+' writer. ':'';
    const summary=explanation+(exactEditors?'Only '+latestEditors+' can follow. The '+exactEditors+(host?' listener':' inputs')+
      ' must match #'+source+' exactly.':latestEditors+' can follow.')+
      (risk.length?' Earlier writers '+risk.map(w=>'#'+w.seq+' ('+w.editors+')').join(', ')+' may change '+exactEditors+
        ' inputs and invalidate the entire test even if all protected paths match.':'')+
      (selected?' Requires verified restoration by #'+selected+'.':
        candidate&&!missing?' Candidate #'+candidate+' is not selected.'+(plan?' With protected sources on both sides, --accept-listener latest checks the last writer again at submission.':''):'')+
      (host&&exactEditors&&!selected&&!last&&!missing?' Later writers can change the listener during offline preparation. '+
        'With protected sources on both sides, check inputReview for a verified replacement before dispatch.':'')+
      (after.listenerConflict?' Waiting for '+after.listenerConflict.side+' to leave Play is required.':'');
    return {...preview,summary,finishSeq:after.seq,latestEditors,exactEditors,exactFromSeq:source,
      exactWriters,listenerRequest,listenerCandidateSeq:candidate,selectListener,
      ...(skipped?{cancelledBeforeStart:skipped}:{})};
  }

  // armTest is committed before the child may start. Once armed, missing
  // output is never proof that a script or native operation did not run.
  function testStage(row,report){
    if(Object.hasOwn(report,'scriptExitCode'))return report.scriptExitCode==null?'armed':'script-exited';
    if(row.kind==='script'?actions.script?.test!==false:actions[row.kind]?.test)return 'not-armed';
  }
  function reviewBlocker(db,blocking){
    if(blocking?.state!=='review')return;
    const row=db.read(blocking.id);
    if(row.state!=='review')return;
    return {...reviewView(db,row,roles,owner),testStage:testStage(row,db.testReport(row.id)),
      compilers:db.compilers(row.id,false).map(({side,phase,editorCheck,timing})=>
        ({side,phase,editorCheck,previouslyVerified:timing?.peerCheck&&timing.verifiedAt!=null?true:undefined,
          step:timing?.peerCheck?.step??timing?.step,
          lastUnmet:(timing?.peerCheck??timing)?.lastUnmet,...(timing?.pendingPipeline?{pendingPipeline:timing.pendingPipeline}:{})}))};
  }

  function notices(db,mask=masks[defaultScope]){
    const result=compilerNotices(db,roots,roles.filter(role=>masks[role]&mask),owner);
    return result.length?result:undefined;
  }
  function burstInbox(db,mask=masks[defaultScope]){
    const list=burstNotices(db,roles.filter(s=>masks[s]&mask),owner);
    return list.length?list:undefined;
  }
  function warnBurst(list,reported=new Set()){
    for(const item of list??[]){
      const key='burst#'+item.seq+'/'+item.side+'/'+item.observed+'/'+item.mine;
      if(reported.has(key))continue;
      reported.add(key);
      console.error('Editor queue. Reported Burst errors. Check type names and current registrations before retrying.',
        JSON.stringify(item));
    }
  }
  function testInbox(db,files){
    const found=testNotices(db,roles,owner).filter(n=>files?
      files.some(f=>n.files.some(hit=>hit.side===f.side&&hit.path.toLowerCase()===f.path.toLowerCase())):
      n.mine||n.ranByMe||n.writeReceipt?.recordedByMe);
    return found.length?found:undefined;
  }
  // Poll only the worker's compact observation. Never rescan logs, issue
  // Editor commands, consume case evidence or reset the polling interval.
  function checkStartup(side,store,id=process.env.UNITY_QUEUE_TICKET,token=process.env.UNITY_QUEUE_PROOF){
    if(!id||!token)return;
    if(!Object.hasOwn(roots,side))throw Error('Expected an Editor role for startup.');
    const read=db=>startupIncident(db,id,token,side,masks[side]);
    const signal=store?read(store):Queue.snapshot(read);
    // This is a local startup stop, never a reusable game exception.
    if(signal?.gpuDeviceLoss)throw Object.assign(Error(deviceMessage(signal.gpuDeviceLoss)),
      {code:'fatal_editor_exception',gpuDeviceLoss:signal.gpuDeviceLoss});
    if(!signal?.sha256)return;
    const db=store??new Queue();
    try{
      const issue=db.transaction(()=>{
        const current=read(db);
        if(!current||current.sha256!==signal.sha256)return;
        if(requestedPlay(db,id)&masks[side]){
          const detail={side,location:exceptionLocation(current),count:current.count,exception:current.exception};
          db.sql("UPDATE test_entries SET context=json_insert(context,'$.startupFailure',json(?)) WHERE id=?")
            .run(JSON.stringify(detail),id);
        }
        return current;
      });
      if(issue)throw Object.assign(Error(exceptionMessage(issue)),
        {code:issue.fatal?'fatal_editor_exception':'repeated_editor_exception'});
    }finally{if(!store)db.close();}
  }
  const listenerCases=caseListener(roots,masks);
  function testBoundary(input,store,id=process.env.UNITY_QUEUE_TICKET,token=process.env.UNITY_QUEUE_PROOF){
    clearEvidence();
    const observe=listenerCases.begin(id);
    polls.begin();
    if(!input||typeof input!=='object'){
      const result=checkBoundary(input,observe);
      polls.begin(id);
      return result;
    }
    checkBoundary(undefined,observe);
    if(!id||!token)throw Error('Test progress requires an active test ticket.');
    const db=store??new Queue();
    try{recordBoundary(db,id,token,input);polls.begin(id);}
    finally{if(!store)db.close();}
  }
  function reportCase(key,passed,{stage,total,side,firstException}={},store,id=process.env.UNITY_QUEUE_TICKET,token=process.env.UNITY_QUEUE_PROOF){
    const db=store??new Queue();
    try{
      const evidence=takeEvidence(db,id,token,key,passed,side,firstException);
      const listener=listenerCases.take(db,id,token,passed);
      const peer=recordCase(db,id,token,key,passed,stage,total,evidence,polls.take(id,passed),listener);
      if(peer)console.error('Editor queue. First listener exception during failed case '+key+'. Check both reports.',JSON.stringify(peer));
    }
    finally{if(!store)db.close();}
  }
  function patchHints(db,mask){
    return inspectHost&&roles.length===2?patchListeners(db,masks,mask):undefined;
  }
  function queuedWrite([action,scope,flag,...flags]){
    if(!Object.hasOwn(masks,scope))throw Error('Choose a write scope from '+Object.keys(masks).join(', ')+'.');
    if(action==='patch'&&!flags.length&&(flag===undefined||flag==='--independent'))
      return {kind:'patch',args:flag?[scope,flag]:[scope]};
    if(action!=='begin'||!['--exclusive','--migration'].includes(flag))
      throw Error('Select patch <scope> [--independent] or begin <scope> --exclusive|--migration [options] --wait.');
    const kind=flag==='--exclusive'?'edit':'migration',args=[scope,...flags];
    const spec=describe(kind,args);
    if(!spec.offer)throw Error('Use --wait for a new write offer. Never replace a ticket with an immediate grant.');
    return {kind,args};
  }
  function writePlan(db,spec,previous){
    const old=previous&&db.exchangeable(previous,spec.mask);
    const requested=spec.kind==='patch'?'patch':spec.kind==='edit'||spec.exclusiveListener?'exclusive':'migration';
    const hints=(db&&patchHints(db,spec.mask)||[]).map(item=>{
      const {scene,side}=item;
      const match=spec.listener?.side===side&&spec.listener?.scene===scene;
      const action=match?'verify-idle-at-admission':spec.listener?'check-scene':'wait-for-edit';
      const route=requested==='migration'?'--migration':'--exclusive';
      const command=['begin','both',route,'--idle-listener',side,scene,'--wait'];
      const target=/^[\w./-]+$/.test(scene)?scene:"'"+scene.replaceAll("'","''")+"'";
      const why=item.source==='pending-restoration'?'Ticket #'+item.seq+' must restore this listener. ':
        'Listener last observed by #'+item.seq+'. ';
      const advice=match?'Admission must verify both saved Editors and the idle listener.':
        spec.listener?'The planned listener differs. Check the project, role and saved scene.':
        requested==='patch'?item.advice:'This write needs Edit Mode. If authorized, use begin both '+route+
          ' --idle-listener '+side+' '+target+' --wait.';
      return {...item,action,advice:why+'Current state not checked. '+advice,
        ...(action==='wait-for-edit'?{ifAuthorized:previous?['replace',previous,...command]:command}:{})};
    });
    return {kind:spec.kind,mode:requested,editors:scopeName(spec.mask),listenerHints:hints,independent:spec.independent,
      ...(old?{previous:{id:old.id,seq:old.seq,kind:old.kind,editors:scopeName(old.mask),state:old.state},
        expands:!!(spec.mask&~old.mask),position:'tail',discardPreviousPatch:old.kind==='patch'}:{})};
  }
  function warnWritePlan(plan){
    for(const item of plan.listenerHints)if(item.action!=='verify-idle-at-admission')
      console.error('Editor queue',item.side,item.advice,item.ifAuthorized?JSON.stringify(item.ifAuthorized):'');
  }
  function risksFor(db,row,context){
    if(row.owner!==owner||terminal(row.state))return;
    const play=(requestedPlay(db,row.id)??0)&row.mask;
    if(play)return playRisks(db,roles,masks,play,row.id,context,Date.now(),(requestedListener(db,row.id)??0)&row.mask);
  }
  function requestsForMe(db,mask=masks[defaultScope]){
    return pendingSections(db,owner,roles.filter(role=>masks[role]&mask));
  }
  const overlapsForMe=db=>fileOverlaps(db,owner,roles);
  function warnFileRisks(risks,{beforeFinish=false,ownTest=false}={}){
    if(!risks)return;
    // On the verifier's receipt tests[] names the guard itself. Only
    // after.writersAtSubmit identifies earlier writers, never by path.
    const files=risks.files.filter(c=>!(beforeFinish||ownTest)||c.tests?.some(t=>t.worktree!=='same'));
    if(!files.length)return;
    const preview=files.slice(0,5).map(c=>c.side+'/'+c.path+
      (c.compilerLines?' lines '+c.compilerLines.join(','):'')+
      (c.tests?' '+c.tests.slice(0,5).map(t=>ownTest?t.worktree:'#'+t.seq+' '+t.worktree).join(', '):''));
    console.error('Registered file check.',JSON.stringify(preview),
      ownTest?'Protected inputs changed or could not be verified. Use inspect-inputs <ticket id> and check the working diff. No writer inferred.':
      beforeFinish?'A queued test may be invalidated. Check the diff and existing sections. No writer inferred.':
      'Run files check and files lines before editing. Coordinate the affected sections first.');
  }
  function writingNotice(db,row,compilers=[]){
    if(row.owner!==owner||!['ready','held'].includes(row.state)||!['write','edit','migration'].includes(row.kind))return;
    const sites=compilers.filter(c=>c.phase==='failed').flatMap(({side,diagnostics})=>{
      const set=diagnostics?.locations;
      let items;
      if(set?.available&&row.state==='held')try{
        items=errorReceipt(db,row.id,[side,'--pass',String(set.pass),'--limit','512']).items;
      }catch{/* An older or retired set may still have a current preview. */}
      items??=compilerSites(roots[side],diagnostics);
      return items.map(({path,line})=>({side,path,line}));
    });
    return fileNotice(db,owner,roles.filter(role=>masks[role]&row.mask),{
      roots:row.state==='held'?roots:undefined,sites,exclusive:row.kind!=='write'});
  }
  // A reminder, never a lock or a reason to strand the caller's edit.
  function beforeFinish(db,row){
    warnFileRisks(writingNotice(db,row)?.risks,{beforeFinish:true});
  }
  function warnOverlaps(view){
    if(view)console.error('Shared file registrations on '+view.count+' path(s), '+view.withoutSections+
      ' without sections. Coordinate before editing or staging. Inspect with files overlaps.');
  }
  function ownRun(row){
    return row.owner===owner&&row.finished==null&&(row.state==='running'||row.state==='finishing');
  }
  function pendingSummary(requests){
    if(!requests?.length)return;
    const ages=requests.map(r=>r.pendingMs).filter(Number.isFinite);
    return {count:requests.length,oldestMs:ages.length?Math.max(...ages):null,inspect:['files','pending']};
  }
  function presentJobs(db,rows){
    const mine=rows.filter(row=>row.owner===owner&&row.finished==null);
    if(!mine.length)return;
    const active=mine.filter(ownRun);
    const waiting=mine.filter(row=>['queued','waiting','checking'].includes(row.state));
    const requests=(active.length||waiting.length)&&requestsForMe(db),overlaps=overlapsForMe(db);
    if(requests){
      const pending=pendingSummary(requests);
      for(const row of waiting)row.pendingSections=pending;
      for(const row of active.length?active:waiting.slice(0,1))row.sectionRequests=requests;
    }
    if(overlaps)for(const row of active.length?active:mine.slice(0,1))row.fileOverlaps=overlaps;
  }
  // Unscoped history is opt-in through files list. Mutations report the
  // effective roles for successful paths, failed paths and section receipts.
  function fileTargets(id,result){
    if(!id||id==='list')return;
    return result.files??[...(result.changed??[]),...(result.conflicts??[]),...(result.writtenSections??[])];
  }
  function briefSection(item){
    const {id,side,path,state,route,mine,awaitingMe,tag,selection,requester,revision,expires}=item;
    return {id,side,path,state,route,mine,awaitingMe,tag,requester,revision,expires,
      selection:selection?.length<=100?selection:undefined,inspect:['files','check',side,path]};
  }
  function briefInbox(inbox,requests){
    if(requests?.length){
      // An owner blocking someone else should see that request first.
      const ordered=requests.toSorted((a,b)=>Number(!!b.waitingBehindYou)-Number(!!a.waitingBehindYou)||
        (b.pendingMs??0)-(a.pendingMs??0));
      inbox.sectionRequests=ordered.slice(0,3).map(({id,side,path,route,tag,pendingMs,waitingBehindYou,requesterAction,inspect})=>
        ({id,side,path,route,tag,pendingMs,blocked:waitingBehindYou?.length,requesterAction,inspect}));
      if(requests.length>3)inbox.pendingSections={...pendingSummary(requests),omitted:requests.length-3};
    }
  }
  // Re-read incoming actions across tasks after any slow Git work. Never
  // attach the caller's entire approval history to a targeted write.
  function printCoordination(store,result,targets){
    if(result?.route==='direct'||Array.isArray(result))return print(result);
    let inbox;
    try{
      const read=db=>({sectionRequests:requestsForMe(db),fileOverlaps:fileOverlaps(db,owner,roles,false,Date.now(),targets),
        fileWatch:watchesFiles(db,owner,roles,Date.now())?['files','watch']:undefined});
      inbox=store.snapshot?store.snapshot(read):read(store);
    }catch{console.error('Could not read the file inbox. Inspect with files pending.');}
    const review=result.claimReview;
    if(result?.otherTasks)console.error('Still registered under '+result.otherTasks+' other task tag(s). Review finished work with files retained.');
    if(review?.cleanCount)console.error(review.cleanCount+' Git-clean registrations, '+review.requested+
      ' requested releases, '+review.handoffsToCheck+' handoffs. Check delivery with '+review.inspect.join(' ')+' before releasing.');
    if(review?.releaseRequests?.length)console.error('Release requested on Git-clean paths. Check claimReview.releaseRequests and verify delivery before returning your registration.');
    if(review?.releaseGroups?.length)console.error('Review claimReview.releaseGroups by task. Only confirm completed work after checking delivery.');
    if(review?.clean?.length)console.error('Git reports no changes on '+review.clean.length+
      ' of your registered paths. Inspect claimReview.clean and outstanding sections before releasing finished work.');
    if(review?.handoffs?.length)console.error('Accepted sections awaiting handoff. After publishing your work, review claimReview.handoffs. No claims were released.');
    if(review?.unavailable||review?.unconfirmed)
      console.error('Some registered paths could not be confirmed. Recheck with files retained.');
    const requests=inbox?.sectionRequests;
    if(targets){
      if(inbox)briefInbox(inbox,requests);
      print({...result,...inbox});
    }else print({...inbox,...result});
    warnOverlaps(inbox?.fileOverlaps);
    if(requests)console.error(sectionReminder(requests));
  }
  function driftForMe(db,sides,targets){
    const drift=acceptedDrift(db,roots,owner,sides,Date.now(),targets);
    if(drift)console.error('Accepted sections need inspection. Before writing use '+drift.recheck.join(' ')+
      '. Inspect acceptedDrift and use the returned coordinates. After editing use files review.');
    return drift;
  }
  function releasedForMe(db,targets){
    const released=releasedSections(db,owner,roles,Date.now(),targets);
    if(released){
      const changed=released.filter(r=>r.atRelease?.fileChanged).length;
      console.error('No other active owner on '+released.length+' accepted or reviewed section(s).'+
        (changed?' Git file changed at release on '+changed+'.':'')+
        ' Before writing inspect files recheck '+released.map(s=>s.id).join(' ')+'. Check releasedSections.'+
        (released.some(r=>r.wholeFileClaim)?' A whole-file claim leaves the split open. Use closeReleased on exact matches or verify the preview and use its files adopt command before writing.':''));
    }
    return released;
  }
  // Put the inbox and the correct continuation before a potentially large
  // compiler result. Only read active registrations when returning to a caller.
  function printTicket(db,ticket,{untilRepair,untilErrors,throughReview,untilProgress}={}){
    if(!ticket.mine)return print(ticket);
    const {id,state,sectionRequests,waitReason}=ticket;
    if(ticket.earlierPatches?.length)
      console.error('Same source version targeted by earlier patch '+ticket.earlierPatches.map(p=>'#'+p.seq).join(', ')+
        '. A confirmed replacement will invalidate this request. Check earlierPatches before binding a test.');
    let fileWatch,sectionWait;
    if(!terminal(state)&&!['ready','review'].includes(state)&&!ticket.entryReview&&!ticket.inputReview?.confirm&&
       (sectionRequests?.length||watchesFiles(db,owner,roles,Date.now()))){
      if(state==='held')fileWatch=['files','watch'];
      else sectionWait=['wait',id,'--until-request',...(untilProgress?['--until-progress']:[]),...(untilRepair?['--until-repair']:[]),
        ...(untilErrors&&!ticket.errorPreview&&!ticket.after?.errorPreview?['--until-errors']:[]),
        ...(throughReview?['--through-review']:[])];
    }
    if(['ready','held'].includes(state)&&['edit','migration','write'].includes(ticket.kind)){
      const sides=roles.filter(role=>masks[role]&masks[ticket.editors]);
      const drift=driftForMe(db,sides);
      if(drift)ticket={...ticket,acceptedDrift:drift};
    }
    const releasedSections=!terminal(state)?releasedForMe(db):undefined;
    // This is the caller's own receipt, not a poll of every waiting job.
    const preview=ticket.errorPreview??ticket.after?.errorPreview;
    const ownTest=!preview&&ticket.after?.mode==='latest'&&ticket.after.writersAtSubmit.length>0&&
      ['queued','waiting','checking'].includes(state);
    if(preview){
      // Only published error sites, no source reads while an Editor is
      // reloading. The caller may prepare a patch but cannot write yet.
      const sites=preview.failures.flatMap(({side,sites})=>sites.map(({path,line})=>({side,path,line})));
      const sides=[...new Set(sites.map(s=>s.side))];
      ticket={...ticket,fileNotice:fileNotice(db,owner,sides,{sites})};
    }else if(ownTest)ticket={...ticket,fileNotice:fileNotice(db,owner,roles,{roots,testId:id})};
    if(ownTest||ticket.afterPatch?.confirmed&&['queued','waiting','checking'].includes(state))
      ticket={...ticket,inspectInputs:['inspect-inputs',id]};
    const missingMetadata=ticket.followLatest&&!terminal(state)&&!ticket.startedAt?
      missingSourceMetadata(db.verification(id,true)?.guard):undefined;
    print({id,state,followLatest:ticket.followLatest,missingMetadata,waitReason,blockingReview:ticket.blockingReview,fileWatch,sectionWait,sectionRequests,fileOverlaps:ticket.fileOverlaps,
      acceptedDrift:ticket.acceptedDrift,inspectInputs:ticket.inspectInputs,fileNotice:ticket.fileNotice,releasedSections,...ticket});
    warnFileRisks(ticket.fileNotice?.risks,{ownTest});
    warnOverlaps(ticket.fileOverlaps);
    if(sectionRequests?.length&&waitReason!=='section-request')console.error(sectionReminder(sectionRequests));
  }
  // Do not hold a database snapshot across terminal I/O or append private
  // requests to anyone's progress row. No extra scheduler or Git scan.
  function printProgress(store,query,missing){
    let reminder;
    const read=db=>{
      const report=query(db),now=Date.now();
      reminder=sectionReminder([...incomingSections(db,owner,roles,now),...requesterInspections(db,owner,roles,now)],now);
      return report;
    };
    const report=store?read(store):Queue.snapshot(read);
    if(missing&&!report?.seq)throw Error(missing);
    print(report);
    if(reminder)console.error(reminder);
    return 0;
  }
  function warnNotices(list,reported=new Set()){
    for(const notice of list??[]){
      const key=notice.side+'#'+notice.seq+'@'+notice.observed+'-'+notice.mine;
      if(reported.has(key))continue;
      reported.add(key);
      console.error(notice.target==='player'?'Editor queue. Player build C# errors. Check the affected files and active claims.':
        'Editor queue: last reported C# failure. Check the affected files before retrying.',
        JSON.stringify(notice));
    }
  }

  const playSource=reason=>reason?.includes(idlePlay)?'idle-listener':
    reason?.includes(outsidePlay)?'outside-queue-play':undefined;

  // Use the worker's current verdict, never an earlier retained error set.
  // A diagnostic is useful before the original Editor is verified. It
  // provides no candidate, pass token, input stamp or permission to write.
  function errorPreview(row,compilers,canRepair){
    if(row.kind!=='migration'||row.state!=='finishing'||row.owner!==owner||
       !['checkpoint','final'].includes(row.requested))return;
    const failures=[];
    for(const {side,phase,pid,editorCheck,diagnostics} of compilers){
      const set=diagnostics?.locations;
      if(pid||phase!=='failed'||set?.stage!==row.requested||set.side!==side||
         !(set.available||set.ilPostProcessing?.length||set.notRecompiled))continue;
      const sites=compilerSites(roots[side],diagnostics);
      failures.push({side,editorCheck,pass:set.pass,reported:set.reported,available:set.available,
        locationsComplete:set.complete,previewLimited:sites.length<set.available||!set.complete,command:set.command,sites,
        ...(set.ilPostProcessing?{ilPostProcessing:set.ilPostProcessing,morePostprocessors:set.morePostprocessors}:{}),
        ...(set.notRecompiled?{notRecompiled:true,historyCommand:set.historyCommand}:{}),
        ...(set.available?{downstreamCommand:'downstream '+row.id+' '+side}:{})});
    }
    if(failures.length)return {id:row.id,seq:row.seq,stage:row.requested,readOnly:true,failures,
      resume:['wait',row.id,...(canRepair?['--until-repair']:[])]};
  }
  // Only the registered open process can emit progress. Never copy an
  // arbitrary stderr line into the shared reason or use it for admission.
  const opening=/^Opening ([a-zA-Z][\w-]{0,31}) (launching|pipeline|project-loaded|compiling|importing|play-transition|ready|timeout) elapsed=(\d{1,6})s probes=(\d{1,5}) last=(none|busy|offline|timeout|not-ready|unreachable|error)$/;
  function openProgress(row){
    if(row?.kind!=='open'||row.state!=='running')return;
    const m=opening.exec(row.reason);
    if(m&&Object.hasOwn(masks,m[1])&&(row.mask&masks[m[1]]))
      return {seq:row.seq,side:m[1],stage:m[2],elapsedSeconds:Number(m[3]),probes:Number(m[4]),lastIssue:m[5]};
  }
  function openingMonitor(db,id,mask){
    let tail='',skip=false,last='',next=0;
    return data=>{
      for(const part of data.split(/(?<=\n)/)){
        if(!skip&&tail.length+part.length<=180)tail+=part;
        else skip=true;
        if(!part.endsWith('\n'))continue;
        const reason=skip?'':tail.replace(/\r?\n$/,'');
        tail='';skip=false;
        const progress=openProgress({kind:'open',state:'running',mask,reason});
        if(!progress)continue;
        const key=progress.side+' '+progress.stage;
        if(key===last&&Date.now()<next)continue;
        last=key;next=Date.now()+15000;
        try{db.note(id,reason);}catch{/* Optional diagnostics cannot interrupt the launcher. */}
      }
    };
  }
  function blockerReason(row){
    return 'Waiting for #'+row.seq+' ('+row.kind+', '+row.state+').'+(openProgress(row)?' '+row.reason:'');
  }
  function settingsIssue(db,id,spec,prior,current,before,restored,outcome,changed){
    const {tool,side,file}=spec.settingsWrite;
    const proof=db.settingsWrite(id),rule=actions.automation?.settingsWrites?.[tool];
    if(!proof?.receipt||proof.calls!==1||proof.side!==side||proof.tool!==tool||proof.file!==file||
        !rule||rule.file!==file||rule.scope!==side||outcome.reason||typeof outcome.output!=='string'||
        digest(outcome.output.trim())!==proof.receipt)return 'unconfirmed native settings receipt';
    const start=before.find(s=>s.side===side),end=restored.find(s=>s.side===side);
    if(!start?.scene||start.pid!==end?.pid||start.scene!==end.scene||start.dirty!==false||end.dirty!==false||
        start.playing!==false||end.playing!==false)return 'settings Editor or saved scene changed';
    if(!prior?.otherInputs||prior.otherInputs!==current?.otherInputs)
      return 'other Editor inputs changed during settings write';
    if(changed&&prior.setting===current.setting)return 'settings file identity changed without a content change';
    const issue='settings delta or readback outside '+tool+' contract';
    try{
      const result=JSON.parse(outcome.output);
      if(!services.rejectedResult(result)&&rule.verify({before:prior.setting,after:current.setting,result})===true)return;
    }catch{/* A missing, malformed or unverifiable receipt cannot authorize a write. */}
    return issue;
  }

  function info(db,row,details=true,includeNotices=details,present=alive,progress,inbox=requestsForMe,overlaps=overlapsForMe,projection){
    const blocking=terminal(row.state)?null:projection?projection.blocker(row):db.blocker(row);
    const admissionCheck=projection?projection.latest.get(row.id):db.admissionCheck(row.id,details);
    const requests=row.owner===owner&&(details||row.finished==null)?inbox(db):undefined;
    if(row.state==='running'||blocking?.state==='running')progress??=testProgressSnapshot(db);
    const window=db.window(row.id),link=db.verification(row.id),report=db.testReport(row.id);
    const ownTest=details&&row.owner===owner&&(row.kind==='script'||actions[row.kind]?.test);
    const player=details?db.playerAdmission(row.id):undefined;
    const setting=details&&row.owner===owner&&row.kind==='automation'&&db.settingsWrite(row.id);
    const entry=ownTest&&db.testEntry(row.id);
    const incidents=entry?exceptions(db,row.id):undefined;
    const fatal=incidents?.filter(r=>r.fatal),repeated=incidents?.filter(r=>!r.fatal);
    const prior=ownTest&&!terminal(row.state)&&!entry&&includeNotices?
      recentStartups(db,roles.filter(s=>masks[s]&row.mask),masks):undefined;
    const sharedCompile=row.kind==='compile'&&row.finished?db.compileSource(row.id):undefined;
    const compilers=db.compilers(sharedCompile?.id??row.id,details);
    const compilation=['running','finishing'].includes(row.state)?compilerActivity(row.seq,compilers):undefined;
    // The unfiltered listing already includes the active ticket. Only the
    // single-ticket view needs a separate, anonymous blocker projection.
    const steps=details&&['running','finishing'].includes(blocking?.state)?db.compilerSteps(blocking.id):undefined;
    const blockingCompilation=steps?compilerActivity(blocking.seq,steps):undefined;
    const testPhysicalMemory=progress?.has(row.id)||progress?.has(blocking?.id)?testPhysicalReading():undefined;
    const observing=compilation||progress?.has(row.id)?row:
      details&&(blockingCompilation||progress?.has(blocking?.id))?blocking:undefined;
    const observed=observing&&workerObservation(observing,observing===row?compilers:steps??[],
      testPhysicalMemory?.freeMiB??(compilation??blockingCompilation)?.freePhysicalMiB,present);
    // Same bounded read, independent diagnostics. A clean Burst verdict
    // says nothing about runtime waits. Both details stay owner-only.
    const burst=details&&row.owner===owner?db.burst(row.id):undefined;
    const editorWaits=burst?.filter(r=>r.waits).map(({side,file,waits})=>({side,file,...waits}));
    const diagnostic=testDiagnostics(db,row,roots,ownTest,!!entry);
    if(ownTest)scriptWaitDiagnostic(db,row,entry,report,diagnostic);
    if(blocking&&(row.state==='waiting'&&!window||row.state==='queued'&&!row.reason)){
      if(row.reason)diagnostic.lastCheckReason=row.reason;
      diagnostic.reason=blockerReason(blocking);
    }else if(admissionCheck&&row.state==='waiting'&&!row.requested&&row.reason.slice(0,256)===admissionCheck.reason&&
             Date.now()>=admissionCheck.retryAt){
      diagnostic.lastCheckReason=row.reason;
      diagnostic.reason='Waiting to recheck Editor availability.';
    }
    // Render only on the read side. Older workers may still have a one-off
    // memory figure in their reason. Do not present it as a live reading.
    const live=compilation??blockingCompilation;
    if(live){
      diagnostic.reason=liveCompilerReason(diagnostic.reason,live);
      if(compilation)for(const c of compilers){
        if(c.phase!=='waiting'||!compilation.steps.some(s=>s.side===c.side&&s.waitingFor))continue;
        c.reason=liveCompilerReason(c.reason.replace(/\b\d+ MiB available\. Waiting for /,'Waiting for '),compilation);
      }
    }
    const {after,followLatest}=verificationReceipt(db,row,link);
    const afterPatch=row.owner===owner?db.patchDependency(row.id):undefined;
    if(details&&link&&row.state==='stale')after.listenerFailure=finishFailure(db,row,roles,owner,link);
    if(details&&row.owner===owner&&row.state==='queued'&&link&&!link.versions){
      const parent=db.read(link.id);
      if(parent.owner===owner&&parent.seq===link.seq&&parent.kind==='migration'&&
         parent.state==='finishing'&&parent.requested==='final'){
        const paired=parent.mask===3&&!db.exclusiveListener(parent.id);
        after.errorWait=['wait',row.id,'--until-errors'];
        // A successful or still-running parent has no error preview. Only
        // fetch private diagnostics once a failure is actually reported.
        const parentSteps=steps&&parent.id===blocking.id?steps:db.compilerSteps(parent.id);
        if(parentSteps.some(c=>c.phase==='failed'&&!c.pid))
          after.errorPreview=errorPreview(parent,db.compilers(parent.id),paired);
        if(paired){
          after.repairWait=['wait',row.id,'--until-repair'];
          after.repairs=repairInfo(db,parent,link.mask===3&&!link.repairRetry?{id:row.id,allowed:link.allowed,masks}:null);
        }
      }
    }
    const prepared=preparationView(db,row,actions,masks);
    const preparing=row.requested==='preparing'&&preparationLabel(prepared);
    if(preparing)diagnostic.reason=[diagnostic.reason,preparing].filter(Boolean).join(' ');
    if(prepared?.phase==='failed'&&details&&row.owner===owner){
      const errors=db.result(row.id).errors;
      const cause=preparation.diagnose(errors,prepared.issues);
      if(cause){
        prepared.failure=cause;
        const site=cause.program?cause.program+' '+cause.target+' '+cause.field+' '+cause.capacity+' > '+cause.limit:
          cause.path+'('+cause.line+','+cause.column+')';
        diagnostic.reason=cause.stage+' '+cause.code+' '+site+': '+cause.message+'. '+row.reason;
      }else if(publicationIssue(errors)){
        prepared.publicationError=publicationIssue(errors);
        if(!row.reason.includes(prepared.publicationError))diagnostic.reason=prepared.publicationError+' '+row.reason;
      }else if(!prepared.ticket&&!prepared.product&&errors){
        // A local startup failure can precede both a lock report and the
        // first queued step. Never infer successful work or retry it.
        const first=errors.split(/\r?\n/,1)[0];
        if(/^(?:(?:Reference|Type)Error: )?[a-zA-Z_$][\w$.]{0,95} is (?:not defined|not a function|not a constructor)\.?$/.test(first)){
          prepared.startupError=first;
          diagnostic.reason='Preparation tool error before the first recorded step. '+first+' — '+row.reason;
        }
      }
    }
    const exclusiveListener=row.kind==='migration'&&db.exclusiveListener(row.id)||undefined;
    return {id:row.id,seq:row.seq,owner:row.owner,mine:row.owner===owner,kind:row.kind,
      ...(row.owner===owner&&row.kind==='script'&&db.selections?.related(row.id)),
      editors:row.state==='processing'?'none':scopeName(row.mask),state:row.state,code:row.code,followLatest,
      resultProcessing:row.kind==='script'?resultProgress(db,row.id,scopeName):undefined,
      // A filtered poll must see requests from both checkouts even when
      // another of our jobs appears earlier in the list.
      sectionRequests:details||ownRun(row)?requests:undefined,
      pendingSections:pendingSummary(requests),admissionCheck,
      fileOverlaps:row.owner===owner&&(details||ownRun(row))?overlaps(db):undefined,
      ...diagnostic,
      queuedAt:row.created,startedAt:row.started,finishedAt:row.finished,version:row.version,
      exportRecheck:details&&row.owner===owner&&row.started&&db.hasExportChecks&&actions[row.kind]?.exportProduct?
        db.sql('SELECT product,submitted,admitted FROM export_checks WHERE id=?').get(row.id):undefined,
      expiresAt:row.state==='ready'?Number(row.requested):undefined,
      hold:row.state==='held'?heldView(db,row.id):undefined,
      admission:['queued','waiting','checking'].includes(row.state)?
        (['edit','migration'].includes(row.kind)?offerWindow(db,row):automaticWindow(db,row)):undefined,
      blockingHold:blocking?.state==='held'?heldView(db,blocking.id):undefined,
      settingsWrite:setting?{side:setting.side,tool:setting.tool,file:setting.file,verified:row.state==='succeeded'}:undefined,
      playerAdmission:player,
      playerResults:details&&row.owner===owner?db.playerResults(row.id):undefined,
      playerInputWarning:player&&row.owner===owner?db.playerInputWarning(row.id):undefined,
      nativeProgress:nativeProgress(db,row,progress?.get(row.id)),
      blockingNative:details&&blocking?nativeProgress(db,blocking,progress?.get(blocking.id)):undefined,
      testProgress:row.state==='running'?progress.get(row.id):undefined,
      blockingTest:blocking?.state==='running'?progress.get(blocking.id):undefined,
      testPhysicalMemory,workerObservation:observed,
      sourceWindow:details&&blocking?db.sourceWindow(row,blocking):undefined,
      after,afterPatch,afterSection:details&&row.kind==='patch'&&row.owner===owner?sectionPatchView(db,row.id):undefined,
      preparation:prepared,withdrawTest:db.withdrawCommand(row),
      preparationForSeq:['queued','waiting','checking'].includes(row.state)?db.preparationOrder(row.id):undefined,
      exclusiveListener,
      inputReview:row.owner===owner&&(row.requested==='input-review'||(ownTest&&link?.allowed||afterPatch)&&terminal(row.state))?
        db.inputReview(row.id):undefined,
      entryGuard:['queued','waiting'].includes(row.state)?db.entryGuard(row.id):undefined,
      entryReview:row.owner===owner&&row.requested==='entry-review'&&!terminal(row.state)?db.entryReview(row.id):undefined,
      entryChange:ownTest&&row.state==='stale'?db.entryChange(row.id):undefined,
      inputChanges:details&&row.owner===owner&&row.state==='stale'?(entry?.inputChanges??db.beforeTestChanges(row.id)):undefined,
      prerequisites:details&&row.owner===owner&&['stale','failed'].includes(row.state)?db.prerequisiteReport(row.id):undefined,
      protectedChanges:details&&row.owner===owner&&(link?.allowed||afterPatch)&&['stale','review'].includes(row.state)?
        db.protectedChanges(row.id):undefined,
      fileNotice:details?writingNotice(db,row,compilers):undefined,
      review:reviewView(db,row,roles,owner),
      compileNotices:includeNotices&&row.owner===owner?notices(db,row.mask):undefined,
      burstNotices:includeNotices&&row.owner===owner?burstInbox(db,row.mask):undefined,
      testNotices:includeNotices&&row.owner===owner?testInbox(db):undefined,
      loadId:loadId(entry?.signature),startupFailure:entry?.startupFailure,
      playRisks:ownTest&&includeNotices?risksFor(db,row,entry):undefined,
      patchListeners:row.kind==='patch'&&row.owner===owner&&!row.started&&!row.finished?
        patchHints(db,row.mask):undefined,
      reusedTest:ownTest&&row.state==='succeeded'&&!entry?reusedCase(db,row.id):undefined,
      caseResults:entry?.casePlan?caseDetails(db,row):undefined,
      caseRetry:entry?.retry,caseReview:entry?.casePlan&&['failed','stale','review'].includes(row.state)?['cases',row.id]:undefined,
      repeatedExceptions:repeated?.length?repeated:undefined,
      fatalExceptions:fatal?.length?fatal:undefined,
      errorPreview:details?errorPreview(row,compilers,row.requested==='final'&&row.mask===3&&!exclusiveListener):undefined,
      repairs:row.kind==='migration'&&row.owner===owner&&details?repairInfo(db,row):undefined,
      testEnvironment:entry?.testEnvironment,
      gpuDeviceLoss:entry?.gpuDeviceLoss?{...entry.gpuDeviceLoss,pid:entry.initialEditors?.[entry.gpuDeviceLoss.side]?.pid}:
        details&&row.state==='running'&&!ownTest?deviceNotice(db,row,roles):undefined,
      blockingDeviceLoss:details&&blocking?.state==='running'?deviceNotice(db,blocking,roles):undefined,
      editorCrashes:ownTest?editorCrashes(roots,row,entry,burst):undefined,
      burst:burst?.map(({waits,crash,...result})=>result),editorWaits:editorWaits?.length?editorWaits:undefined,
      testMemory:entry&&(terminal(row.state)||row.state==='review')?testMemory(db,row.id,undefined,entry):undefined,
      restoration:entry?.restoration,
      initialEditors:entry?.initialEditors,startupNotices:confirmedStartups(entry?.startupNotices)??prior,
      loaded:window?.loaded??null,pendingSources:window?.pending===1?true:row.finished?false:null,
      workerReload:db.reloadInfo(row.id),
      workerPid:row.pid,childPid:row.child,sharedCompile,compilers,compilation,blockingCompilation,testStage:testStage(row,report),...report,
      earlierPatches:details&&row.kind==='patch'?db.earlierPatches(row):undefined,
      ...(['compile','edit','patch'].includes(row.kind)||exclusiveListener?db.patchBatch(row.id):{}),
      listener:db.listener(row.id),listenerTiming:db.listenerTiming(row),nativePending:row.requested==='native',
      nativeOperation:details&&row.owner===owner&&row.state==='running'&&row.requested==='native'?
        nativeView(db,row.id,true):undefined,
      blockingSource:blocking?'ticket':playSource(diagnostic.reason),
      blockedBy:blocking?.id,blockedBySeq:blocking?.seq,blockedByKind:blocking?.kind,blockingState:blocking?.state,
      openProgress:openProgress(row)??openProgress(blocking),
      blockingPreparationForSeq:blocking?.inheritedSeq??undefined,
      blockingReview:reviewBlocker(db,blocking)};
  }

  // Advisory only. Do not restart Play for a paired waiter which still
  // needs the retained side, or an Edit request behind an existing listener.
  function releaseRequested(side,store,id=process.env.UNITY_QUEUE_TICKET,token=process.env.UNITY_QUEUE_PROOF){
    if(!id||!token||!roles.includes(side))throw Error('Expected a running test and a registered role.');
    const waiting=db=>{
      const {plan,releasedAt}=db.testReport(id,true);
      if(!plan?.onDemand||plan.side!==side||releasedAt||!db.owns(id,token,3))return false;
      const row=db.read(id);
      if(row.child!==process.pid||row.requested!=null||db.window(id)?.pending!==0)return false;
      const playing=plan.before.find(s=>s.side===side).playing;
      return !!db.sql(`SELECT 1 FROM jobs j WHERE j.finished IS NULL AND j.mask=? AND j.pid IS NOT NULL
        AND j.state='queued' AND j.requested IS NULL AND j.started IS NULL
        AND (?=0 OR j.kind IN ('probe','open'))
        AND NOT EXISTS(SELECT 1 FROM admission_checks a WHERE a.id=j.id AND a.mask<>0 AND a.retryAt>?)
        AND NOT EXISTS(SELECT 1 FROM patch_dependencies d JOIN jobs p ON p.id=d.parent
          WHERE d.id=j.id AND p.finished IS NULL) LIMIT 1`).get(masks[side],Number(playing),Date.now());
    };
    return (store?waiting(store):Queue.snapshot(waiting))===true;
  }

  // Called only by the directly launched Node script after it has joined its
  // users of this Editor and restored the original listener or Edit state.
  // Freeze native submissions before the first asynchronous observation.
  async function releaseEditor(side,store,id=process.env.UNITY_QUEUE_TICKET,token=process.env.UNITY_QUEUE_PROOF,runtime=services){
    if(!id||!token)throw Error('A running test ticket is required.');
    const db=store??new Queue();
    let reserved=false,drift=false,protectedReport;
    try{
      const plan=db.reserveRelease(id,token,side);
      reserved=true;
      const {file,keep,before}=plan;
      const patch=db.patchDependency(id,true);
      if(patch&&!patch.guard){drift=true;throw Error('Patch receipt unavailable before Editor release.');}
      const guardInputs=patch?.guard??db.verification(id,true)?.guard;
      const paired={kind:'script',test:true,mask:3,file,allowHost:plan.allowHost,build:plan.build};
      const current=loadedRevision(await runtime.refreshState(3,before));
      if(current!==plan.loaded||runtime.revision(paired)!==plan.version||runtime.assemblies(3)!==plan.assemblies){
        drift=true;
        protectedReport=checkProtected(3,guardInputs,'release').protectedReport;
        throw Error('Test inputs changed before release. Discard the measurements.');
      }
      const states=await runtime.inspectEditors(3,undefined,{before});
      const reason=obstacle(paired,states,before);
      if(reason)throw Error('Cannot release Editor. '+reason);
      for(const role of roles){
        const old=before.find(s=>s.side===role),now=states.find(s=>s.side===role);
        if(!old||!now||old.dirty!==false||now.dirty!==false||now.playing!==old.playing||
           now.scene!==old.scene||!Number.isInteger(old.pid)||now.pid!==old.pid||
           (now.playing&&(!old.idleHost||!now.idleHost)))
          throw Error('Restore the original clean Editor and idle listener before release.');
      }
      const check=checkProtected(3,guardInputs,'release');
      if(check.conflict){drift=true;protectedReport=check.protectedReport;throw Error(check.conflict+' before Editor release.');}
      const evidence=plan.log?[finishEvidence(roots[side],plan.log)]:[];
      const burst=plan.burst??[];
      for(const entry of burst)if(entry.cursor.side===side){
        let loss;
        const incident=exceptionReader(roots[side],entry.cursor,undefined,false,undefined,fault=>{loss=fault;})();
        if(loss){
          recordDeviceLoss(db,id,masks[side],loss);
          throw Error(deviceMessage(loss));
        }
        if(incident)recordException(db,id,incident,masks[side]);
        db.recordBurst(id,burstSince(roots[side],entry.cursor,site=>db.recordStartup(id,site)));
      }
      const start=db.testEntry(id);
      const guard=JSON.stringify({roots:[roots[keep.side]],file,mask:keep.mask,expectedEntry:start?.entrySha256,
        initialEditors:start&&{[keep.side]:start.initialEditors[keep.side]},
        startupNotices:confirmedStartups(start?.startupNotices)?.filter(n=>n.side===keep.side),
        version:keep.version,assemblies:keep.assemblies,burst:burst.filter(entry=>entry.cursor.side===keep.side)});
      db.releaseSide(id,token,evidence);
      reserved=false;
      process.env.UNITY_QUEUE_TEST_INPUTS=guard;
      return {released:side,editors:keep.side};
    }catch(error){
      if(reserved)db.abortRelease(id,token,drift,protectedReport);
      throw error;
    }finally{if(!store)db.close();}
  }

  // Bind the compiler to its own Editor and inputs. A different runner
  // or an unrelated change on a peer cannot repair this side's error.
  function testCompileInputs(job,spec,editors,build,trace,parts,link){
    if(!spec.test||!build||spec.playerBuild||link||spec.latest||spec.afterPatch||
       spec.afterFinish||spec.retryCases||spec.recovery)return;
    const inputs=new Map();
    for(const {side,pid,stable,playing,paused} of editors){
      if(!(masks[side]&build&job.mask)||!stable||playing!==false||paused!==false||!Number.isSafeInteger(pid)||pid<=0)continue;
      // A joint digest cannot prove either half independently.
      const stamp=masks[side]===job.mask?testStamp(trace):parts?.get(roots[side])?.version;
      if(typeof stamp==='string'&&/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(stamp))inputs.set(side,{pid,stamp});
    }
    return inputs;
  }
  function repeatedTestCompile(db,job,inputs){
    for(const [side,{pid,stamp}] of inputs){
      const prior=db.recentCompilerError(side);
      if(prior&&prior.seq<job.seq&&job.created<prior.observed&&
         prior.editor===pid&&prior.stamp===stamp&&alive(pid))
        return side+' compilation failed on identical inputs in #'+prior.seq+
          '. No new compilation or test started. Resubmit after correcting the errors.';
    }
  }
  async function work(db,id,token,spec,runtime={...services,checkStorage},worker){
    const joined=spec.recovery?attachRecovery(db,id,token,spec.recovery.parent,spec.recovery.resume,spec.recovery.pass):
      worker?.nonce?db.adoptReload(id,token,worker.nonce):db.register(id,token);
    if(!joined)return;
    let outcome,checks,replacing=false,confirmedOffer=worker?.confirmation,burst=[],monitor,retry,baseline;
    const timer=spec.kind==='migration'&&spec.listener&&!spec.recovery?listenerTimer(db,id):undefined;
    function sealedConfirmation(snapshot){
      return spec.offer&&snapshot?.length===roles.filter(side=>masks[side]&spec.mask).length&&
        snapshot.every(s=>s.stable&&s.paused===false&&s.dirty===false&&s.scene&&
          Number.isSafeInteger(s.pid)&&s.pid>0&&(s.playing===false||s.playing===true&&s.idleHost===true))&&
        db.read(id).state==='checking'&&db.window(id)?.loaded===null&&!db.writer(spec.mask)&&!db.listener(id);
    }
    function sameEditors(snapshot,current){
      return current.length===snapshot.length&&snapshot.every(s=>current.some(now=>
        now.side===s.side&&s.pid===now.pid&&s.scene===now.scene&&s.playing===now.playing));
    }
    function recordBurst(mask){
      if(!burst.length)return;
      monitor?.finish();
      for(const {root,cursor} of burst)if(masks[cursor.side]&mask)
        db.recordBurst(id,burstSince(root,cursor,site=>db.recordStartup(id,site)));
      return db.burst(id)?.find(r=>r.state==='observed'||r.state==='incomplete');
    }
    const notStarted=['queued','waiting','checking'];
    async function reload(source){
      replacing=true;
      // A burst of saves is one update. Hold no SQL transaction, and
      // abandon the reload if the owner cancelled in the meantime.
      await worker.settle?.(()=>!!db.reloadable(id,token));
      if(!db.reloadable(id,token))return;
      if(confirmedOffer&&!sealedConfirmation(confirmedOffer)){
        db.complete(id,'stale',{reason:'Cannot preserve a confirmed offer without the same sealed, saved Editors. No dispatch.'},notStarted);
        return;
      }
      const next=db.reserveReload(id,token,source,!!confirmedOffer);
      if(!next)return;
      if(next.limit){
        db.complete(id,'stale',{reason:'Queue tools changed repeatedly in one admission. No dispatch. Check workerReload and resubmit after the tools stabilize.'},notStarted);
        return;
      }
      const handoff=await worker.reload(next.nonce,spec.bytes,confirmedOffer);
      // The original supervisor owns the terminal check after the last
      // isolate exits. Relay only a pending, not-yet-consumed handoff.
      if(handoff==='relayed'&&worker.nonce&&db.reloadInfo(id)?.pending)return;
      const row=db.read(id);
      if(!terminal(row.state)&&row.state!=='review')throw Error('Updated queue worker exited before ticket completion.');
    }
    const outdated=()=>!spec.recovery&&worker?.changed();
    try{
      const job=db.mine(id);
      if(confirmedOffer&&(!worker?.nonce||!sealedConfirmation(confirmedOffer))){
        db.complete(id,'stale',{reason:'Confirmed offer lost its original Editor reservation. No dispatch.'},notStarted);
        return;
      }
      if(worker?.policyChanged){
        db.complete(id,'stale',{reason:'Queue action or project binding changed. No dispatch. Review and resubmit.'},notStarted);
        return;
      }
      if(spec.mask!==job.mask||spec.kind!==job.kind)throw Error('Queue request identity changed.');
      const identifyCase=()=>registerCase(db,job,spec,worker,actions[spec.kind]?.reuseCase,binding);
      let candidate=identifyCase();
      let casePass,caseCounters,waitDetail;
      let limit=(spec.offer?offerWindow(db,job)?.deadline:undefined)??(spec.recovery?Date.now():job.created)+holdLimit;
      function preparationTime(){
        const p=db.preparation(id);
        return (db.preparationRecheck(id)?.elapsed??0)+(p?.ended==null?0:Math.max(0,p.ended-p.began));
      }
      if(spec.test)limit+=preparationTime();
      function updateLimit(){
        if(spec.offer)limit=offerWindow(db,job)?.deadline??limit;
        else if(!spec.recovery)limit=automaticWindow(db,job)?.deadline??limit;
      }
      updateLimit();
      const interactive=['edit','migration'].includes(spec.kind)&&!spec.offer;
      const isolated=spec.isolated||!!process.env.UNITY_QUEUE_PREPARING_TEST;
      const ordinary=spec.kind==='compile'&&!isolated;
      const policy=()=>contract({kind:'compile',mask:job.mask});
      if(ordinary)db.acceptSharedCompile(id,token,contract(spec));
      const deferred=job.kind==='patch'&&sectionPatch(db,id);
      if(!!spec.afterSection!==!!deferred)throw Error('Patch dependency changed. No dispatch.');
      let parked=job.requested==='section';
      async function publishSource(invitation,migration){
        let plan,confirm,admitted;
        try{
          plan=preparePatch(roots,masks,job.mask,spec.bytes);
          if(plan.version!==job.version)throw Error('Source changed since submission. Check the file and its metadata.');
          if(!deferred&&!migration&&(spec.independent||plan.files.some(f=>f.metadata))){
            const issue=db.targetIssue(job.owner,plan.files);
            if(issue)throw Error(issue);
          }
          if(deferred){
            if(invitation)throw Error('Dependent patches require independent admission.');
            confirm=await checkSectionPatch(db,roots,id,job.owner,spec,plan,runtime.readSection);
            if(Date.now()>=limit)throw Error('Patch expired before publication.');
            if(outdated())throw Error('Queue tools changed during final section check.');
            admitted=db.transaction(()=>{confirm();return db.start(id,token,plan.version);});
          }
        }catch(error){
          if(migration)return false; // An in-progress writer is not a final mismatch.
          if(invitation&&db.patchInvitation(id)?.parent!==invitation.parent)return false;
          db.complete(id,'stale',{reason:messages(error)+' Patch not applied.'},[invitation?'queued':'checking']);
          return true;
        }
        if(!deferred){
          if(Date.now()>=limit)throw Error('Patch expired before publication.');
          if(migration&&outdated())return false;
          admitted=migration?db.joinMigrationPatch(id,token,migration,plan):
            invitation?db.joinPatch(id,token,invitation.parent,plan.version,plan.files):db.startPatch(id,token,plan,spec.independent);
        }
        if(!admitted)return false;
        const result=publishPatch(plan);
        const publication=publicationGuard(roots,masks,job.mask,plan.files);
        db.complete(id,'succeeded',{...result,published:plan.files,publication});
        return true;
      }
      async function tryInvitation(){
        let offer=db.patchInvitation(id);
        if(!offer)return false;
        const {parent}=offer;
        const updated=outdated();
        if(updated){await reload(updated);return true;}
        if(offer.stage==='offered'&&!db.acknowledgePatch(id,token,parent))return false;
        const until=Math.min(limit,Date.now()+60000);
        // No file work while the host is checking manual refresh. A slow
        // reader cannot reserve publication or delay the compiler.
        while(Date.now()<until){
          offer=db.patchInvitation(id);
          if(offer?.parent!==parent)return false;
          if(offer.stage==='granted'){
            const changed=outdated();
            if(changed){await reload(changed);return true;}
            return publishSource(offer);
          }
          await runtime.pause(20);
        }
        return false;
      }
      // Hash only the queued test entry while another job owns the Editor.
      // A retry of selected cases is pinned to the original script and load.
      const watchEntry=spec.test&&spec.file&&!spec.retryCases;
      let waited=false,nextEntryCheck=0;
      function entryReady(row){
        nextEntryCheck=Date.now()+checkInterval;
        const observed=sampleEntry(spec.file);
        if(row.requested==='entry-review'){
          // Also handle an older review that already saw the file restored
          // but kept waiting for confirmation of the same digest.
          if(observed!==row.version&&db.entryReview(id)?.observedSha256===observed&&
             (row.state==='waiting'||db.verification(id)?.versions===null))return false;
        }else if(observed!==null&&observed===row.version){
          // Only the owner's explicit review can change the queued hash.
          if(row.version!==job.version){
            job.version=row.version;
            candidate=identifyCase();
          }
          return true;
        }
        updateLimit();
        db.pauseEntry(id,token,row.version,path.relative(primary,spec.file).split(path.sep).join('/'),observed,limit);
        return false;
      }
      let attemptedMigration;
      const patchWindow=spec.kind==='patch'&&spec.independent&&!deferred&&!process.env.UNITY_QUEUE_PREPARING_TEST?
        ()=>db.patchWindow(id,token,attemptedMigration):undefined;
      const storage=!!(spec.storage||spec.test||actions[spec.kind]?.storage);
      const screenOutside=spec.test&&!spec.recovery&&!spec.offer&&actions[spec.kind]?.checksStorageAtUse?.(spec)===true;
      // The submission process has already scanned this exact budget.
      // Never repeat the scan on worker startup. The consumer still checks
      // live disk space before writing, even after an extended wait.
      let spaceReady=!!(screenOutside&&worker?.screened&&worker.screened.entry===job.version&&
        worker.screened.profile===(actions[spec.kind]?.storageProfile?.(spec)??null));
      async function screenStorage(outside){
        const profile=actions[spec.kind]?.storageProfile?.(spec);
        const check=profile===undefined?()=>runtime.checkStorage():()=>runtime.checkStorage(profile);
        try{
          await check();
          return 'ready';
        }catch(error){
          if(error?.code!=='EDITOR_LOG_RESERVE'||!(spec.test||actions[spec.kind]?.test)||
             spec.offer||spec.recovery||job.started!=null||job.child!=null||
             (!outside&&db.window(id)?.loaded!==null)||Date.now()>=limit)throw error;
          const reason='Waiting for log reserve before dispatch. No Editor held. '+messages(error);
          if(!db.transaction(()=>{
            if(outside)return db.ownsWorker(id,token)&&!!db.sql(
              "UPDATE jobs SET reason=? WHERE id=? AND state='waiting' AND requested IS NULL").run(reason,id).changes;
            if(!db.park(id,token,reason))return false;
            db.unseal(id);
            return true;
          }))return;
          waited=true;
          for(let delay=checkInterval;;delay=Math.min(30000,delay*2)){
            await runtime.pause(Math.max(1,Math.min(delay,limit-Date.now())));
            if(db.read(id)?.state!=='waiting')return;
            if(Date.now()>=limit)updateLimit();
            if(Date.now()>=limit)throw Error('Queue wait expired before dispatch. '+reason);
            try{await check();return 'retry';}
            catch(recheck){if(recheck?.code!=='EDITOR_LOG_RESERVE')throw recheck;}
          }
        }
      }
      if(screenOutside&&!spaceReady&&db.parkStorage(id,token)){
        // A registered consumer will check the real write budget again.
        // This screen alone can never authorize dispatch.
        if(!await screenStorage(true)||!db.retryAdmission(id,token))return;
        spaceReady=true;
      }
      async function acquire(){
        for(;;){
          const host=patchWindow?.();
          if(host){
            attemptedMigration=host;
            const change=outdated();
            if(change){await reload(change);return false;}
            if(await publishSource(undefined,host))return false;
          }
          const writers=changedWriters?.();
          if(writers&&await staleSource(writers))return false;
          const pending=watchEntry&&waited&&db.read(id).requested==='entry-review';
          // A queued or parked patch has not published yet. Decline without
          // a write transaction. claim() independently checks the dependency.
          const waitingPatch=spec.afterPatch&&db.patchPending(id);
          if(parked){
            try{parked=!pollSectionPatch(db,id,token);}
            catch(error){
              db.complete(id,'stale',{reason:messages(error)+' Patch not applied.'},['waiting']);
              return false;
            }
          }
          const probe=admissionProbe(spec,interactive,confirmedOffer);
          if(!pending&&!waitingPatch&&!parked&&db.claim(id,token,spec.offer,probe)){
            if(!watchEntry||!waited||entryReady(db.read(id)))break;
          }
          const row=db.read(id);
          if(!['queued','waiting'].includes(row.state))return false;
          if(watchEntry){
            waited=true;
            // Entry review has its own wake condition. Never retire its
            // worker or clear its approval requirement on a Play timer.
            if(Date.now()>=nextEntryCheck&&!entryReady(row))probe.until=undefined;
          }
          if(interactive)throw Error('Editor reserved. Use holds to inspect writers or --wait for an offer. No edit was granted.');
          if(Date.now()>=limit)updateLimit();
          if(Date.now()>=limit)throw Error('Queue wait expired before dispatch.');
          if(spec.kind==='patch'&&!deferred&&await tryInvitation())return false;
          const blocker=probe.blocker||waitingPatch;
          db.reap(undefined,blocker);
          const delay=probe.until-Date.now();
          if(delay>0)await runtime.pause(Math.min(delay,checkInterval));
          else await db.pauseBehind(id,blocker,runtime.pause,changedWriters??patchWindow);
          if(probe.until&&Date.now()>=probe.until&&!db.retryAdmission(id,token))return false;
        }
        updateLimit();
        return true;
      }
      // Bind input content independently per Editor. A client-only successor
      // has no dependency on later source changes in the other checkout.
      const compileStamp=(role,content)=>runtime.revision({kind:'compile',mask:masks[role],test:content});
      const capture=(content=true)=>Object.fromEntries(roles.filter(role=>masks[role]&job.mask)
        .map(role=>[role,compileStamp(role,content)]));
      const changed=(versions,mask,content=true)=>roles.find(role=>
        (masks[role]&mask)&&versions[role]!==compileStamp(role,content));
      let before,loaded,migrationManual,settingsDomain,playerStart,link,protection,edited,repairInputs,reusing,offeredListener,admissionTrace,adopted=0;
      let failedTestInputs,admissionParts,admissionMetadata;
      function sameAssembly(parts,side=reusing?.side,expected=reusing?.reuse.assemblies){
        if(!side)return true;
        try{
          const proof=parts?.get(roots[side])?.assemblies??runtime.assemblies(masks[side]);
          return proof===expected;
        }catch{return false;}
      }
      function playerStep(phase){
        const report=step=>db.note(id,phase+' Player build. Checking '+step+'.');
        report('status');
        return (_,step)=>{if(step==='vm_auto_editor_state')report(step);};
      }
      function rejectChangedInputs(observed,prerequisites,reviewCheck){
        const sourceOnly=!spec.test&&pendingSources(job.version,observed);
        const detail=sourceOnly?'Source files in the selected Editor scope changed':
          spec.test?'The queued test entry changed':'Versioned Editor inputs changed';
        // The parent builder alone uses exit 75. A standalone compile +
        // Edit action keeps the ordinary error code and identifies its
        // own ticket. Callers must also check the original terminal row.
        const unstarted=sourceOnly&&spec.file&&db.buildingInput(id);
        const binding=unstarted?{parent:unstarted.id}:
          sourceOnly&&spec.file&&spec.build&&!spec.prepare&&job.started===null&&job.child===null?{ticket:id,seq:job.seq}:null;
        return db.complete(id,'stale',{code:unstarted?75:1,reviewCheck,
          output:binding?JSON.stringify({stage:'source-changed-before-dispatch',...binding,dispatched:false}):'',
          reason:detail+' while waiting. Review the current revision before resubmitting.',
          entryChange:spec.test&&spec.file?{path:path.relative(primary,spec.file).split(path.sep).join('/'),observed}:undefined,
          prerequisites,protectedReport:checkProtected(job.mask,protection,'admission').protectedReport},reviewCheck?notStarted:['checking']);
      }
      let version,recheckedExport,screened;
      // A committed write can make a fixed request obsolete long before its
      // Editor turn. Check at most once per settled set, never under a lock.
      // This is a negative hint only. The sealed scan still owns admission.
      const changedWriters=spec.kind==='automation'&&!spec.build&&!spec.prepare&&!spec.playerBuild&&
        !spec.test&&!spec.settingsWrite&&!spec.exportProduct&&!spec.afterPatch&&!spec.afterFinish&&!spec.latest?
        ()=>{
          const writers=db.settledWriters(job);
          return writers&&writers!==screened?writers:undefined;
        }:undefined;
      async function staleSource(writers){
        if(!db.reloadable(id,token))return true;
        screened=writers;
        let observed;
        try{observed=runtime.revision(spec);}
        catch{return false;}
        if(!pendingSources(job.version,observed))return false;
        const update=outdated();
        if(update){await reload(update);return true;}
        return rejectChangedInputs(observed,undefined,current=>current.version===job.version&&
          db.reloadable(id,token)&&db.settledWriters(current)===writers);
      }
      const exportMatches=()=>{
        const rule=actions[spec.kind]?.exportProduct;
        return !!rule&&spec.exportProduct===rule.name&&rule.matches(Object.freeze([...spec.args]))===true;
      };
      // A paired test may start a listener itself. An Edit peer must then
      // see the same pending sources before Play, not import them on exit.
      // Keep the declared minimum for preflight and every fresh admission.
      const minimum=spec.includeIdlePeer?spec:undefined;
      for(;;){
        if(minimum)spec=minimum;
        while(!spec.recovery){
          if(db.read(id).state!=='checking'&&!await acquire())return;
          const update=outdated();
          if(update)return await reload(update);
          if(spec.playerBuild&&!db.window(id)){
            const admission=playerAdmission(db,id,token,(runtime.now??clockMs)(),runtime.freeBytes?.());
            if(!admission)return;
            if(admission.delayMs){
              waited=true;
              await runtime.pause(admission.delayMs);
              if(!db.retryAdmission(id,token))return;
              continue;
            }
          }
          link=db.verification(id,true);
          const patch=spec.test?db.patchDependency(id,true):undefined;
          if(patch?.id!==spec.afterPatch||patch&&(link||!patch.confirmed||!patch.guard?.files?.length||
             patch.guard.mask!==patch.mask||(spec.build&job.mask&patch.mask)!==patch.mask)){
            db.complete(id,'stale',{reason:'Missing or mismatched patch receipt. No test dispatched.'},['checking']);
            return;
          }
          protection=patch?.guard??link?.guard;
          if(spec.afterFinish&&link?.id!==spec.afterFinish){
            db.complete(id,'stale',{reason:'Missing or mismatched exact finish. No test dispatched.'},['checking']);
            return;
          }
          if((spec.latest&&(link?.id!==spec.latest||!link.guard||link.guard.mask!==link.allowed||spec.requireAll&&link.allowed!==spec.mask))||
             (link?.allowed&&!spec.latest)){
            db.complete(id,'stale',{reason:'Missing or mismatched follow-latest policy. No test dispatched.'},['checking']);
            return;
          }
          if(link&&(!link.versions||!spec.test||!spec.build)){
            db.complete(id,'stale',{reason:'Missing compiled inputs for verification of #'+link.seq+'.'},['checking']);
            return;
          }
          if((link?.withoutListener||spec.acceptListener==='latest'&&!link?.listener)&&!db.confirmsNoListener(link,spec)){
            db.complete(id,'stale',{reason:'Missing or changed no-listener receipt or paired protection. Test not started.'},['checking']);
            return;
          }
          const choice=link?.listener?.choice;
          const wanted=spec.acceptListener==='latest'?listenerWriter(link)?.seq:spec.acceptListener;
          const nominated=spec.acceptListener==='latest'?choice?.skipped?.[0]??choice?.seq:choice?.seq;
          // A post-preparation pin needs its own recorded consent. It cannot
          // override an explicit nomination or a writer in the FIFO snapshot.
          const request=link?.listener?.request;
          const reviewed=request?.via==='preparation-review';
          const receipt=reviewed&&db.inputReview(id);
          const validSelection=reviewed?
            receipt?.confirmed&&receipt.listener?.fromSeq===link.seq&&receipt.listener.side===link.listener.side&&
            choice?.seq>job.seq&&choice.seq===request.value&&Object.entries(choice).every(([k,v])=>receipt.listener[k]===v)&&
            !listenerWriter(link)&&(!spec.acceptListener||spec.acceptListener==='latest'&&receipt.listener.requested==='latest'):
            !(choice?.seq>job.seq)&&(!spec.acceptListener||wanted===nominated);
          if(!validSelection){
            db.complete(id,'stale',{reason:'Missing or changed listener selection. Test not started.'},['checking']);
            return;
          }
          if(choice){
            const host=link.listener;
            if(!choice.confirmed||!spec.latest||!spec.allowHost||!host.allowHost||spec.mask!==3||link.mask!==3||
               !masks[host.side]||host.build!==(3&~masks[host.side])||link.allowed!==host.build||
               (!spec.autoListener&&spec.build!==host.build)||!roles.every(role=>link.guard.versions[role])){
              db.complete(id,'stale',{reason:'Missing verified paired compile and matching listener restoration from migration #'+
                choice.seq+'. '+(choice.state==='cancelled'&&host.request?.value==='latest'?
                  'Could not prove cancellation before dispatch and a matching previous restoration. ':'')+
                'Test not started.'},['checking']);
              return;
            }
            spec={...spec,build:host.build};
          }
          // A writer may have finished between the last probe and claim.
          const writers=changedWriters?.();
          if(writers&&await staleSource(writers))return;
          const probeStart=Date.now();
          // Use the real admission budget. A slow peer may delay status
          // well beyond the regular 20 s probe even in stable Edit Mode.
          const playerProbe=spec.playerBuild&&job.mask!==3;
          const inspection=confirmedOffer?{before:confirmedOffer}:playerProbe?
            {recoveryUntil:Math.min(limit,probeStart+180000)}:undefined;
          before=(await runtime.inspectEditors(job.mask,playerProbe?playerStep('Admitting'):undefined,inspection)).map(s=>{
            const listenerOrigin=db.listenerOrigin(s);
            return listenerOrigin?{...s,listenerOrigin}:s;
          });
          reusing=undefined;
          offeredListener=undefined;
          if(!choice&&link?.listener&&spec.latest&&spec.allowHost&&!spec.retryCases&&spec.mask===3){
            const host=link.listener,current=before.find(s=>s.side===host.side);
            if(current?.stable&&current.playing&&current.idleHost===true&&current.dirty===false&&
               current.listenerOrigin?.seq>job.seq&&(spec.autoListener||spec.build===host.build)){
              const offer=db.preparedListener(id,link),candidate=offer?.listener;
              if(candidate&&current.listenerOrigin.id===candidate.id&&current.pid===candidate.pid&&current.scene===candidate.scene)
                offeredListener=offer;
            }
          }
          if(!choice&&spec.autoListener){
            const host=link?.listener,mask=masks[host?.side],current=before.find(s=>s.side===host?.side);
            if(!link||link.mask!==3||host&&(!host.reuse||!host.allowHost||!mask||host.build!==(3&~mask)||link.allowed&mask)){
              db.complete(id,'stale',{reason:'Missing automatic listener dependency. Test not started.'},['checking']);
              return;
            }
            // Each admission starts from the full scope. Only this finish's
            // restored, currently idle listener can skip compilation in Play.
            // If it has since returned to Edit, both sides must compile.
            spec={...spec,build:3};
            if(current?.playing&&current.idleHost&&current.stable){
              if(!offeredListener&&(!host.reuse.assemblies||current.dirty!==false||current.listenerOrigin?.id!==link.id)){
                db.complete(id,'stale',{reason:'Cannot confirm the original '+host.side+
                  ' listener and final compile from #'+link.seq+'. Test not started.'},['checking']);
                return;
              }
              if(!offeredListener)reusing=host;
              spec={...spec,build:host.build};
            }
          }
          // Only a prior, verified closed-test release plus a new live
          // observation may defer the usual closed-project failure. Never
          // carry this allowance into a dispatch, a restore or a new job.
          const probe=admissionProbe(spec,interactive,confirmedOffer);
          let closedBy,closedSide;
          if(probe.reopen)for(const s of before)if(s.closed){
            closedBy=db.testClosure(id,masks[s.side]);
            if(closedBy){closedSide=s.side;break;}
          }
          const reason=closedBy?closedSide+' Editor still closed after verified exit of #'+closedBy+
            '. Waiting for reopen and fresh admission. No test dispatched.':obstacle(spec,before,confirmedOffer);
          if(confirmedOffer&&(reason||!sealedConfirmation(before)||!sameEditors(confirmedOffer,before))){
            db.complete(id,'stale',{reason:'Editor changed while refreshing the confirmed offer. No dispatch.'},notStarted);
            return;
          }
          if(!reason){
            if(choice){
              const host=link.listener,current=before.find(s=>s.side===host.side);
              if(!current?.playing||current.idleHost!==true||current.dirty!==false||current.listenerOrigin?.id!==choice.id||
                 current.pid!==choice.pid||current.scene!==choice.scene){
                db.complete(id,'stale',{reason:'Cannot confirm the idle '+host.side+' listener restored by migration #'+
                  choice.seq+'. Test not started.'},['checking']);
                return;
              }
              reusing={...host,reuse:choice};
            }
            // A declared independent patch needs only the stable Edit and
            // manual-refresh checks, then the exact files. Do not seal the
            // whole scope or wait for an unrelated ordinary writer to finish.
            if(spec.kind==='probe'||spec.kind==='patch'&&spec.independent&&!db.window(id))break;
            if(!db.window(id)){
              const sealed=db.sealAfterInspection(id,token);
              if(!sealed)return;
              if(sealed==='queued'){
                waited=true;
                continue;
              }
            }
            const writer=db.writer(job.mask);
            if(!writer)break;
            if(interactive)throw Error('Wait for source batch '+writer.id+' before retrying begin. Inspect with holds.');
            if(Date.now()>=limit)throw Error('Refresh waiting for source batch '+writer.id);
            if(!db.park(id,token,'Waiting for source batch '+writer.id))return;
            waited=true;
            db.reap(undefined,writer.id);
            await db.pauseBehind(id,writer.id,runtime.pause);
            continue;
          }
          if(interactive)throw Error(reason+'. Retry begin when ready. No edit was granted.');
          if(Date.now()>=limit)throw Error('Editor remained unavailable: '+reason);
          db.unseal(id);
          const check=rejectedCheck(before,reason,probeStart,probe);
          if(closedBy)Object.assign(check,{mask:masks[closedSide],closedBy,closedSide});
          // The listener may have started after the preflight. A proven
          // idle conflict cannot be fixed by repeatedly claiming both roles.
          if(check.idleSide&&worker?.preflight&&spec.test&&!spec.waitForEdit&&!spec.autoListener){
            db.complete(id,'stale',{reason:idleConflict(spec,check.idleSide,roles).reason+' Test not started.'},['checking']);
            return;
          }
          if(!db.park(id,token,reason,check))return;
          waited=true;
          await runtime.pause(checkInterval);
          // A sleeping worker holds neither side. An awake one can still
          // find a long script running. Restore its rank at the next handoff.
          // A pending peer alone cannot turn a listener into a normal retry.
          const transient=before.some(s=>s.pending)&&!playSource(reason);
          if((transient||check.mask)&&!db.retryAdmission(id,token))return;
        }
        if(minimum){
          const peer=before.find(s=>masks[s.side]===(minimum.mask&~minimum.build));
          if(!peer||!Number.isSafeInteger(peer.pid)||peer.pid<=0||peer.dirty!==false||
             !(peer.playing===false||peer.playing===true&&peer.idleHost===true))
            throw Error('Missing a saved Edit peer or a verified idle listener. No test dispatched.');
          if(!peer.playing)spec={...minimum,build:minimum.mask};
        }
        const beforeChecks=outdated();
        if(beforeChecks)return await reload(beforeChecks);
        if(storage&&!spaceReady){
          const status=await screenStorage(false);
          if(!status)return;
          if(status==='retry'){
            if(!db.retryAdmission(id,token))return;
            continue;
          }
        }
        if(spec.kind==='patch'){
          await runtime.refreshState(job.mask);
          const update=outdated();
          if(update)return await reload(update);
          await publishSource();
          return;
        }
        const blockedInputs=spec.test&&prepareTest&&await preparation.check(spec,true);
        const afterPreparation=blockedInputs&&outdated();
        if(afterPreparation)return await reload(afterPreparation);
        const prerequisites=blockedInputs?{stage:'admission',issues:blockedInputs.privateIssues??blockedInputs.issues}:undefined;
        // Derive linked compile stamps from this scan. With dirty products
        // there is no joint version yet. Check the exact roles independently.
        const parts=link?.mask??(spec.test&&job.mask===3?(spec.build??job.mask):0);
        const admission=(spec.test||spec.playerBuild||spec.kind==='automation')&&!blockedInputs?{trace:inputTrace(),perRoot:parts?
          new Map(roles.filter(role=>parts&masks[role]).map(role=>[roots[role],{}])):undefined}:undefined;
        if(!blockedInputs)version=runtime.revision(spec,admission);
        const observed=spec.test?entryRevision(spec):version;
        // A sealed product export always compiles in this ticket. Only
        // unrelated source drift can advance at this one pre-dispatch check.
        // Keep the original input stamp and never retry a submitted command.
        recheckedExport=spec.exportProduct&&!spec.test&&spec.build===job.mask&&job.mask!==3&&!link&&!protection&&
          !spec.prepare&&!spec.playerBuild&&!spec.allowHost&&!spec.releaseHost&&job.started===null&&job.child===null&&
          [job.version,version].every(s=>/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(s))&&
          pendingSources(job.version,version)&&exportMatches();
        if(spec.kind!=='compile'&&job.version!==observed&&!recheckedExport){
          rejectChangedInputs(observed,prerequisites);
          return;
        }
        const observedVersion=role=>admission?.perRoot?.get(roots[role])?.version??compileStamp(role,true);
        adopted=0;
        if(protection){
          let {conflict,protectedReport,proposal}=checkProtected(job.mask,protection,'admission',spec.latest||spec.afterPatch?id:undefined,db);
          if(offeredListener){
            const {side,seq,version:stamp,assemblies}=offeredListener.listener;
            // Never combine consent for a file change with consent for a
            // listener. No candidate grants admission before owner review.
            if(conflict)proposal=undefined;
            else{
              const actual=observedVersion(side);
              if(blockedInputs||actual!==stamp||!sameAssembly(admission.perRoot,side,assemblies))
                conflict='Cannot verify '+side+' listener from migration #'+seq+' against current inputs and assemblies';
              else if(spec.autoListener||actual!==link.versions[side]){
                conflict=side+' listener changed during preparation since finish #'+link.seq+
                  '. Owner approval required for migration #'+seq;
                proposal=offeredListener;
              }
            }
          }
          if(conflict){
            // An owner can approve one exact set of edits before dispatch.
            // Let other work run while waiting. Reacquire and repeat all
            // checks, including script, listener, products and loaded inputs.
            // A section review cannot rescue an unrelated listener build.
            // Do not ask for consent when that exact build is already lost.
            const viable=!proposal?.files.some(f=>f.section?.listenerSeq)||
              (reusing?.choice&&observedVersion(reusing.side)===reusing.choice.version&&sameAssembly());
            const compiled=link?.allowed??(spec.afterPatch?protection.mask:0);
            if(viable&&proposal&&!spec.retryCases&&compiled&&(compiled&spec.build)===compiled){
              updateLimit();
              const until=db.pauseInputs(id,token,protection,proposal,limit);
              if(until){
                for(;;){
                  const row=db.read(id);
                  if(row.state==='queued'&&row.requested===null)break;
                  if(row.state!=='waiting'||row.requested!=='input-review')return;
                  if(Date.now()>=until){
                    db.complete(id,'stale',{reason:conflict+'. Input review expired. Test not started.',
                      protectedReport,prerequisites},['waiting']);
                    return;
                  }
                  await db.pauseWhile(id,'waiting',runtime.pause);
                }
                waited=true;
                continue;
              }
            }
            db.complete(id,'stale',{reason:blockedInputs?'Test prerequisites changed before admission.'+blockedInputs.detail+' '+conflict+'. Test not started.':
              conflict+'. Test not started.',protectedReport,prerequisites},['checking']);
            return;
          }
        }
        if(link){
          for(const role of roles){
            const mask=masks[role];
            if(!(link.mask&mask))continue;
            if(link.guard?.versions[role]&&link.guard.versions[role]!==link.versions[role]){
              db.complete(id,'stale',{prerequisites,reason:role+' changed between manifest registration and finish #'+link.seq+'.'},['checking']);
              return;
            }
            const actual=observedVersion(role);
            // A nomination replaces only this side's required compile stamp.
            // It never widens the manifest, preparation or compilation mask.
            if(reusing?.choice&&role===reusing.side){
              if(actual===reusing.choice.version)continue;
              db.complete(id,'stale',{prerequisites,...versionRefusal(link,role,spec.build,actual,reusing.choice)},['checking']);
              return;
            }
            if(actual===link.versions[role])continue;
            if(!(link.allowed&spec.build&mask)||!link.guard?.versions[role]){
              db.complete(id,'stale',{prerequisites,...versionRefusal(link,role,spec.build,actual)},['checking']);
              return;
            }
            adopted|=mask;
          }
        }
        if(!sameAssembly()){
          db.complete(id,'stale',{reason:reusing.side+' listener assemblies changed since finish #'+(reusing.choice?.seq??link.seq)+
            '. Test not started.'},['checking']);
          return;
        }
        if(!blockedInputs){
          admissionTrace=admission?.trace;
          admissionParts=admission?.perRoot;
          admissionMetadata=admission?.metadata;
          break;
        }
        const mask=preparation.scope(spec,link,blockedInputs.issues);
        const plan=db.preparation(id);
        const priorIssues=plan?.phase==='rechecking'&&JSON.parse(plan.issues);
        const changedScope=priorIssues&&(
          (mask&plan.mask)!==mask||!blockedInputs.issues.length||blockedInputs.issues.some(i=>
            !priorIssues.some(a=>i.side===a.side&&i.product===a.product&&i.reason===a.reason)));
        if(changedScope){
          db.complete(id,'stale',{reason:'Preparation inputs changed beyond the original products.'+blockedInputs.detail+
            ' No new preparation dispatched.',prerequisites},['checking']);
          return;
        }
        if(!mask||!plan||plan.began!==null){
          db.complete(id,'stale',{reason:'Test prerequisites changed before admission.'+blockedInputs.detail+
            (plan?.began?' Already attempted preparation once.':link?
              (link.allowed?' Outside the protected preparation policy. ':' Exact verification cannot prepare new inputs. ')+
              preparationAdvice(spec):' Resubmit for preparation.'),prerequisites},['checking']);
          return;
        }
        if(Date.now()>=limit)throw Error('Editor admission expired before preparation.');
        if(!db.beginPreparation(id,token,mask,blockedInputs.issues))return;
        try{
          // A pending Play product is not a compiler dependency. Request
          // isolated work only for Editors that would compile at this entry.
          // The builder and the test never wait on this extra job's result.
          if(spec.playMask&&prepareTest?.playProduct&&blockedInputs.issues.length&&
             blockedInputs.issues.every(i=>i.product===prepareTest.playProduct)){
            const began=db.activePreparation(id)?.began;
            const build=spec.build??spec.mask;
            const requests=before.filter(s=>began&&s.playing===false&&(masks[s.side]&build));
            await Promise.all(requests.map(({side})=>enqueue(db,'compile',[side,'--isolated'],
              {refreshFor:{parent:id,side,began}})));
          }
          await prepareOutside(db,id,{...spec,mask},link||plan.phase==='rechecking'?blockedInputs.issues:undefined);
        }catch(error){
          const drift=error?.code===75&&db.recheckPreparation(id,token);
          if(drift?.retry){
            limit=job.created+holdLimit+preparationTime();
            updateLimit();
            continue;
          }
          if(drift){
            db.complete(id,'stale',{reason:'Source changed before preparation #'+drift.seq+
              ' could start. No further automatic preparation. Test not started.',
              prerequisites:{stage:'preparation',issues:drift.issues}},['waiting']);
          }else{
            db.complete(id,'failed',preparationFailure(db,id,blockedInputs,error,redact,
              preparation.finalCheck({...spec,mask},error)),['waiting']);
          }
          return;
        }
        if(!db.endPreparation(id,token))return;
        limit=job.created+holdLimit+preparationTime();
        updateLimit();
        // Keep the original sequence, entry hash, finish and manifest. Reclaim
        // normally and recompute all versions after the publisher has returned.
      }
      const beforeDispatch=outdated();
      if(beforeDispatch)return await reload(beforeDispatch);
      if(Date.now()>=limit)throw Error('Editor admission expired before dispatch.');
      if(spec.offer&&!confirmedOffer){
        const expires=Date.now()+60000;
        if(!db.offer(id,token,expires))return;
        while(db.read(id).state==='ready'){
          if(Date.now()>=expires){db.reap(undefined,id);break;}
          await db.pauseWhile(id,'ready',runtime.pause);
        }
        if(db.read(id).state!=='checking')return;
        // Carry no write grant into the new worker. A matching contract,
        // nonce, uninterrupted seal and fresh bound Editor reads are required.
        confirmedOffer=before.map(({side,pid,scene,playing,stable,paused,dirty,idleHost})=>
          ({side,pid,scene,playing,stable,paused,dirty,idleHost}));
        const changedTool=outdated();
        if(changedTool)return await reload(changedTool);
        // Taking a sealed listener offer leads directly to a read-only
        // counter snapshot and a full, bound pair check. Keep that later
        // check, so changes while reading the counters can still veto stop.
        if(!(spec.kind==='migration'&&spec.mask===3&&spec.listener&&!spec.recovery&&
             sealedConfirmation(confirmedOffer)&&confirmedOffer.some(s=>s.side===spec.listener.side&&s.idleHost))){
          const issue=obstacle(spec,await runtime.inspectEditors(job.mask,undefined,{before}),before);
          if(issue)throw Error('Editor changed while awaiting confirmation: '+issue);
        }
      }
      if(confirmedOffer){
        const update=outdated();
        if(update)return await reload(update);
      }
      let handoff;
      if(spec.recovery){
        const {side,editorPid:pid,scene}=db.listener(id)??{},policy={side,scene};
        const resume=spec.recovery.resume===true;
        if(resume)outcome=db.result(id);
        const original=resume?spec.recovery.original:roles.map(role=>role===side?
          {side,pid,scene,playing:true}:{...spec.recovery.peer,playing:false});
        if(side)handoff=listenerHandoff({db,id,token,runtime,policy,original,mask:masks[side],nativeJob,inspectHost});
        try{
          const {reborrow}=spec.recovery;
          let acquired=resume?await verifyStoppedEditors(db,id,token,runtime,original,spec.recovery.pass,reborrow):await handoff.recover(inspectFailedHost);
          if(reborrow){
            if(!resume||!handoff||reborrow!==side)throw Error('Missing original idle listener.');
            acquired=await handoff.acquire(true);
            if(!acquired.states.every(state=>state.manual===true))throw Error('Manual refresh is required after listener stop.');
          }
          before=acquired.editors;
          loaded=loadedRevision(acquired.states);
          db.admitMigration(id,token,loaded,resume?'resume':true,reborrow?null:spec.recovery.pass);
        }catch(error){
          if(resume)throw Error('Migration resume check failed. '+messages(error));
          throw error;
        }
      }else if(spec.kind==='migration'){
        const refresh=()=>runtime.refreshState(job.mask,before);
        const initial=await (timer?timer.measure('acquire','refreshBeforeMs',refresh):refresh());
        loaded=loadedRevision(initial);
        const canShare=(editors,states)=>!spec.exclusiveListener&&roles.filter(role=>masks[role]&job.mask).every(role=>
          states.some(s=>s.side===role&&s.manual===true)&&
          editors.some(s=>s.side===role&&s.stable&&!s.closed&&!s.playing&&s.paused===false));
        migrationManual=canShare(before,initial);
        const update=outdated();
        if(update)return await reload(update);
        if(spec.listener){
          if(db.read(id).state!=='checking')return;
          // Re-read both identities, saved scenes and host occupancy after
          // taking the offer and verifying manual refresh, just before stop.
          let current=await timer.measure('acquire','pairBeforeMs',()=>runtime.inspectEditors(job.mask,undefined,{before}));
          // Only discovery failed. Re-read the entire bound pair once. Never
          // mix samples or replay a host check, stop or write after a failure.
          const remaining=Math.min(statusTimeoutMs,limit-Date.now());
          if(remaining>0&&confirmedOffer&&sealedConfirmation(confirmedOffer)&&confirmedOffer.some(s=>s.idleHost)&&
             discoveryGap(confirmedOffer,current)){
            const recoveryUntil=clockMs()+remaining;
            const beforeRetry=outdated();
            if(beforeRetry)return await reload(beforeRetry);
            current=await timer.measure('acquire','pairRecheckMs',()=>
              runtime.inspectEditors(job.mask,undefined,{before,recoveryUntil}));
            if(clockMs()>recoveryUntil)throw Error('Listener discovery recheck expired before stop.');
          }
          const changedTool=outdated();
          if(changedTool)return await reload(changedTool);
          if(db.read(id).state!=='checking')return;
          const issue=obstacle(spec,current,before);
          if(issue)throw Error(issue);
          if(confirmedOffer&&(!sealedConfirmation(confirmedOffer)||!sameEditors(confirmedOffer,current)))
            throw Error('Listener offer no longer matches its sealed Editors. No dispatch.');
          const host=current.find(s=>s.side===spec.listener.side);
          if(host.playing){
            handoff=listenerHandoff({db,id,token,runtime,policy:spec.listener,original:current,
              mask:masks[host.side],nativeJob,inspectHost,timer});
            const acquired=await handoff.acquire();
            if(!acquired)return;
            before=acquired.editors;
            loaded=loadedRevision(acquired.states);
            // Stopping the listener may import or reload. Only the fresh,
            // saved Edit pair can open a non-exclusive writing window.
            db.admitMigration(id,token,loaded,false,null,canShare(before,acquired.states));
            timer.save();
          }else migrationManual=canShare(current,initial);
          spec={...spec,listener:undefined};
        }
      }
      function editBoundary(){
        try{return runtime.revision({kind:'compile',mask:job.mask,ordinaryBoundary:true});}
        catch{return null;} // no trustworthy source-only boundary, keep this edit isolated
      }
      const boundary=spec.kind==='edit'&&!isolated&&db.pendingPatch(job)?editBoundary():null;
      const editOrigin=spec.kind==='edit'&&before?.length===1?before[0]:undefined;
      if(!handoff&&!spec.recovery&&!(recheckedExport?db.startExport(id,token,job.version,version,spec.exportProduct):
        db.start(id,token,version,adopted,editOrigin)))return; // cancellation won the final race
      if(!handoff)timer?.save();
      const child=(pid,progress)=>db.child(id,pid,progress);
      const now=runtime.now??clockMs;
      const playerReturned=()=>spec.playerBuild&&job.mask!==3&&db.playerResults(id)?.length===1;
      function checkEditors(phase,tracking){
        const recoveryUntil=tracking&&playerReturned()?now()+180000:undefined;
        return editorChecks({
          sides:roles.filter(role=>masks[role]&job.mask),now,sleep:runtime.pause,interval:checkInterval,
          openStatus:observer=>services.statusSession(recoveryUntil?{...observer,recoveryUntil}:observer,now),
          read:async(role,step,session)=>{
            tracking?.step(role,'status');
            const current=await runtime.inspectEditors(masks[role],(name,key,state)=>{
              if(name===role&&!state){
                if(key==='vm_auto_editor_state'||key==='inspectHost')tracking?.step(role,key);
                step(key);
              }
            },{session,before,restoring:!!tracking,restorationTicket:tracking?id:undefined});
            const editor=current.find(s=>s.side===role);
            if(!editor)throw Error('Missing Editor check for '+role);
            tracking?.observed(editor,before.find(s=>s.side===role));
            return editor;
          },
          issue:editor=>{
            const issue=obstacle(spec,[editor],before,!!tracking);
            tracking?.step(editor.side,issue?'retry':'waiting',issue,editor.closingProof);
            return issue;
          },
          retire:tracking&&returnPlan?async(editor,waiting)=>{
            if(!await retireEdit(editor,waiting))return false;
            tracking.step(editor.side,'released');
            return true;
          }:undefined,
          closingListener:tracking?editor=>editor.hostActivity==='closing'&&editor.stable&&editor.playing&&
            editor.paused===false&&editor.dirty===false&&before.some(old=>old.side===editor.side&&old.idleHost&&
              old.pid===editor.pid&&old.scene&&old.scene===editor.scene):undefined,
          verified:repairInputs?editor=>offerRepair(db,id,token,roots,spec.repairRoots,repairInputs,editor):undefined,
          note:issue=>db.note(id,issue?phase+issue:'')
        });
      }
      function onCompiled(side,observer){
        checks??=checkEditors('Waiting after compilation. ');
        checks.start(side,spec.kind==='migration'?observer:{...observer,reloadDeadline:undefined});
      }
      // Freeze each side's public comparison before its first failure
      // replaces the bulletin. Later passes must not compare with themselves.
      const priors=new Map();
      function priorNotice(side){
        if(!priors.has(side))priors.set(side,priorCompilerNotice(db,id,side));
        return priors.get(side);
      }
      const budget={onCompiled,editors:before,priorNotice,now};
      let logs=[],plan,sharedPass,resultTask,returnPlan;
      // This is the last observation of the returning side. Dispatch and
      // any explicit script-side release have already ended.
      async function retireEdit(state,waiting){
        if(!returnPlan)return false;
        const keep=await returnTestEdit(db,id,token,returnPlan,state,waiting,{
          counters:mask=>runtime.refreshState(mask,before),stamp:loadedRevision,
          stale:()=>{outcome.stale=true;return false;},
          inspect:mask=>runtime.inspectEditors(mask,undefined,{before,restoring:true,restorationTicket:id}),
          unchanged:part=>runtime.revision({...spec,mask:part.mask})===part.version&&
            runtime.assemblies(part.mask)===part.assemblies&&!checkProtected(part.mask,protection,'release').conflict,
          finish:part=>{
            recordBurst(part.mask);
            return logs.filter(log=>log.side===part.side).map(log=>finishEvidence(roots[log.side],log));
          }
        });
        if(!keep)return false;
        returnPlan=undefined;
        job.mask=keep.mask;
        spec={...spec,mask:keep.mask};
        version=keep.version;
        loaded=keep.loaded;
        budget.guard={version,assemblies:keep.assemblies};
        logs=logs.filter(log=>log.side===keep.side);
        return true;
      }
      function requireKnownCompile(result){
        if(result.uncertain){
          outcome={...result,output:redact(result.output)};
          throw Error(result.reason);
        }
        return result;
      }
      async function awaitStable(phase,restoreTest=false,useSnapshot){
        // A transient discovery gap after Play must not repeatedly query
        // the already verified peer, or authorize a new Editor instance.
        let tracking;
        if(restoreTest&&!checks){
          if(db.testReport(id).scriptExitCode!=null)
            tracking=restorationProgress(db,id,roles.filter(role=>masks[role]&job.mask),now);
          checks=checkEditors(phase+': ',tracking);
        }
        if(checks){
          let states;
          try{states=await checks.finish(useSnapshot);}
          finally{tracking?.finish(!!states);}
          checks=undefined;
          db.note(id,'');
          return states;
        }
        const deadline=now()+180000;
        const recoveryUntil=phase==='Restoring'&&playerReturned()?deadline:undefined;
        for(;;){
          const started=now();
          const states=await runtime.inspectEditors(job.mask,recoveryUntil?playerStep(phase):undefined,{before,recoveryUntil});
          const issue=obstacle(spec,states,before);
          if(!issue){db.note(id,'');return states;}
          db.note(id,phase+': '+issue);
          if(now()>=deadline)throw Error(phase+': '+issue);
          await waitForNextProbe(started,checkInterval,deadline,runtime.pause,now);
          if(spec.kind==='migration'&&job.mask===3&&!restoreTest){
            checks=checkEditors(phase+': ');
            const fresh=await checks.finish(undefined,{preflight:states,until:deadline});
            checks=undefined;
            db.note(id,'');
            return fresh;
          }
        }
      }
      async function testCounters(confirmed,restoring=false){
        let recovering=false;
        const states=await services.counterSnapshot(async()=>{
          if(recovering||!confirmed?.size)return runtime.refreshState(job.mask,before);
          const need=[...confirmed.keys()].reduce((mask,side)=>mask&~masks[side],job.mask);
          const fresh=need?await runtime.refreshState(need,before):[];
          return roles.filter(s=>masks[s]&job.mask).map(side=>{
            const state=confirmed.get(side)??fresh.find(s=>s.side===side);
            if(!state)throw Error('Missing manual refresh state for '+side);
            return state;
          });
        },{
          now,sleep:runtime.pause,note:reason=>{recovering=true;db.note(id,reason);},
          recheck:async()=>obstacle(spec,await runtime.inspectEditors(job.mask,undefined,{before,restoring}),before,restoring)
        });
        if(recovering)db.note(id,'');
        return states;
      }
      async function collectPatches(states){
        if(isolated||!db.pendingPatch(job)||states.some(s=>s.closed||s.playing||!s.stable||s.paused!==false)||
           runtime.manualRequested?.(job.mask)===false)return true;
        if(spec.kind==='edit'&&(!boundary||!pendingSources(boundary,editBoundary())))return true;
        const invited=db.invitePatches(id,token);
        if(!invited.length)return true;
        let written=false;
        try{
          // Workers answer during the manual-refresh read. Do not wait for
          // an unavailable worker or a new ticket to fill a batch.
          let manual;
          try{manual=await runtime.refreshState(job.mask,before);}
          catch{
            db.closeInvitations(id);
            await awaitStable('Rechecking Editor after unavailable manual refresh');
            return true;
          }
          if(!manual?.length||!roles.filter(role=>masks[role]&job.mask).every(role=>
              states.some(s=>s.side===role)&&manual.some(m=>m.side===role&&m.manual===true)))return true;
          const remaining=new Set(invited);
          for(const patch of invited){
            if(!remaining.delete(patch)||terminal(db.read(patch).state))continue;
            const group=remaining.size&&db.grantIndependent(id,token);
            if(!group&&!db.grantPatch(id,token,patch))break;
            const members=group?group.members:[patch],granted=group?group.granted:[patch];
            for(const member of members)remaining.delete(member);
            // All independent workers get the same join opportunity. Never
            // serialize a ready publisher behind another worker's file read.
            const until=now()+250;
            while(now()<until&&granted.some(key=>db.patchInvitation(key)?.stage==='granted'))
              await runtime.pause(20);
            const stop=members.some(key=>db.read(key).state==='queued');
            if(stop)db.closeInvitations(id); // serialized against every join
            const participating=granted.filter(key=>db.read(key).state!=='queued');
            const read=()=>participating.map(key=>db.read(key));
            const drainBy=now()+60000;
            let rows=read(),active=rows.filter(row=>row.state==='running'),probes=0;
            if(active.length)db.note(id,'Waiting for publication by patch '+active.map(r=>'#'+r.seq).join(', ')+'.');
            while(active.length&&now()<drainBy){
              if(++probes%25===0)for(const row of active)db.reap(undefined,row.id);
              await runtime.pause(20);
              rows=read();
              active=rows.filter(row=>row.state==='running');
            }
            const bad=rows.find(row=>!terminal(row.state)||row.started&&row.state!=='succeeded');
            if(bad){
              // Nothing has reached the compiler. A stopped listener must
              // stay owned until every publisher is known to have returned.
              if(handoff)throw Error('Listener still stopped. Inspect patch #'+bad.seq+' ('+bad.state+').');
              db.complete(id,'failed',{reason:'Compilation not dispatched. Inspect patch #'+bad.seq+' ('+bad.state+').'});
              return false;
            }
            if(rows.some(row=>row.state==='succeeded'))written=true;
            if(stop)break;
          }
        }finally{db.closeInvitations(id);}
        if(written){
          await awaitStable('Checking Editor after patch publication');
          if(spec.kind==='compile'){
            version=runtime.revision(spec);
            db.rebindCompile(id,token,version);
          }
        }
        return true;
      }
      if(spec.kind==='probe'){
        db.complete(id,'succeeded',{code:0,output:JSON.stringify(before)});
        return;
      }
      if(spec.kind==='migration'){
        // The intermediate compiler errors belong to this migration. The
        // current checkout is not a valid input to any other refresh until
        // the final compile passes. Source-only writers may still proceed.
        let deadline=holdDeadline(db,id),repairRetry;
        if(!handoff&&!spec.recovery){
          rememberEditors(db,id,token,before);
          db.publish(id,token,loaded,migrationManual);
        }
        for(;;){
          const request=db.read(id);
          if(request.state==='held'){
            if(Date.now()>=deadline){
              // An accepted compile request wins the race with the timer.
              if(db.complete(id,'review',{...outcome,output:redact(outcome?.output),errors:redact(outcome?.errors),
                code:1,reason:'Migration incomplete. Verify the source and repair before resolving.'},['held']))return;
              continue;
            }
            await db.pauseWhile(id,'held',runtime.pause);continue;
          }
          if(request.state!=='finishing')return;
          const writer=db.writer(job.mask);
          if(writer){
            db.note(id,'Waiting for source batch '+writer.id);
            db.reap(undefined,writer.id);
            await db.pauseBehind(id,writer.id,runtime.pause);
            continue;
          }
          const stable=await awaitStable('Migration compile');
          const final=request.requested==='final';
          // An exclusive borrow has finished editing. Take only queued,
          // independently owned patches before the first final snapshot.
          if(final&&handoff&&spec.exclusiveListener&&!spec.recovery&&!await collectPatches(stable))return;
          const written=capture(final);
          if(repairRetry)verifyRepairRetry(repairRetry,roots,masks,before,stable,written);
          repairInputs=final&&job.mask===3&&!spec.exclusiveListener&&!spec.recovery?written:undefined;
          const requireManual=!!repairRetry;
          repairRetry=undefined;
          const result=requireKnownCompile(await runtime.compile(job.mask,child,{...budget,requireManual}));
          outcome=result;
          const verified=await awaitStable('Waiting for migration reload');
          const {changed:repaired,retries}=repairInputs?
            await finishRepairs(db,id,roots,masks,runtime,now,result.code):{changed:0};
          repairInputs=undefined;
          if(changed(written,job.mask&~repaired,final))throw Error('Inputs changed during migration compile.');
          if(retries?.length&&db.retryMigration(id,token,retries,retainedVerification(db,id,roots,masks,written,retries))){
            const versions={...written};
            for(const {side,version} of retries)versions[side]=version;
            repairRetry={versions,retries};
            continue;
          }
          const output=redact(result.output);
          const burstFailure=result.code===0&&afterCompileBurst(db,id,roots,verified,!final);
          if(burstFailure){
            // Before a borrowed listener is restarted, keep the original
            // migration and invalidate only tests bound to this failed pass.
            db.resumeMigration(id,token,{code:1,output,reason:burstFailure+' Repair and retry finish with compile.'});
            deadline=holdDeadline(db,id);
            continue;
          }
          if(final&&result.code===0){
            let listenerBuild;
            if(handoff){
              listenerBuild=db.captureListener(id,side=>runtime.assemblies(masks[side]));
              await handoff.finish();
            }
            db.complete(id,'succeeded',{code:0,output,compiled:written,listenerBuild});
            return;
          }
          db.resumeMigration(id,token,{code:result.code,output,reason:request.requested==='checkpoint'?
            'Checkpoint complete. Migrate consumers and finish with compile.':retries?.length?
            'Final compile failed. Not every failed side requested recompile. Review and retry finish with compile.':repaired?
            'Final compile failed. Early repair applied on '+scopeName(repaired)+'. Review and retry finish with compile.':
            'Final compile failed. Repair and retry finish with compile.'});
          deadline=holdDeadline(db,id);
        }
      }
      if(spec.kind==='edit'){
        const releaseBy=holdDeadline(db,id);
        while(db.read(id).state==='held'){
          if(Date.now()>=releaseBy){
            if(db.complete(id,'review',{reason:'Edit batch left open. Verify the writer has finished before resolving.'},['held']))return;
            break;
          }
          await db.pauseWhile(id,'held',runtime.pause);
        }
        const request=db.read(id);
        if(request.state!=='finishing')return;
        if(request.requested==='release-closed'){
          await finishClosedEdit(db,request,roles,runtime);
          return;
        }
        const stable=await awaitStable('Waiting to finish edit');
        if(request.requested==='compile'){
          if(!await collectPatches(stable))return;
          edited=capture();
          outcome=requireKnownCompile(await runtime.compile(job.mask,child,budget));
        }else outcome={code:0};
      }else{
        // RecompileCommand explicitly refreshes the AssetDatabase, even when
        // automatic refresh is disabled. Never refresh an existing live listener.
        if(spec.kind==='compile'&&!await collectPatches(before))return;
        const idleMask=before.reduce((mask,s)=>s.playing?mask&~masks[s.side]:mask,job.mask);
        const build=spec.build??(spec.test?idleMask:0);
        const inputs=testCompileInputs(job,spec,before,build,admissionTrace,admissionParts,link);
        const repeat=inputs&&(repeatedBurst(db,job,roots,before,inputs)||repeatedTestCompile(db,job,inputs));
        if(repeat){
          db.complete(id,'failed',{code:1,reason:repeat,errors:repeat});
          return;
        }
        // A real recompile advances the counters and discards an otherwise
        // valid match. Only an earlier success on these exact sealed inputs
        // warrants the extra pre-compile read. A miss follows normal dispatch.
        if(priorCase(db,id,candidate,version)&&admissionTrace?.entry===job.version&&
           runtime.manualRequested?.(job.mask)!==false){
          const counters=await testCounters();
          const assemblies=runtime.assemblies(job.mask);
          const editors=await runtime.inspectEditors(job.mask,undefined,{before});
          const issue=obstacle(spec,editors,before);
          if(issue){
            db.complete(id,'stale',{reason:'Editor changed before case reuse. No dispatch. '+issue});
            return;
          }
          const entry=entryContext(editors,loadedRevision(counters),{version,assemblies},admissionMetadata);
          const proof=caseProof(candidate,{...entry,entrySha256:admissionTrace.entry},version,counters);
          if(proof&&!outdated()&&candidate.current()&&matchCase(db,id,token,proof))return;
        }
        // No timer or rendezvous. Only consecutive ordinary callers that
        // registered before dispatch may consume this exact pass.
        const batch=ordinary||spec.test&&!isolated&&build===job.mask&&build===idleMask&&!spec.playerBuild?
          db.compileFollowers(job,policy()):undefined;
        if(ordinary&&batch)sharedPass={token,batch};
        const compilation=build?requireKnownCompile(await runtime.compile(build,child,budget)):null;
        if(inputs?.size&&compilation?.code===1)
          failedTestInputs=Object.fromEntries(Array.from(inputs,([side,{stamp}])=>[side,stamp]));
        outcome=compilation;
        if(!compilation?.code){
          const confirmed=new Map();
          let atEntry=before;
          if(build)atEntry=await awaitStable('Waiting for reload after compilation',false,(editor,snapshot)=>{
            // Reuse only a successful, same-ticket post-domain read for
            // immediate test entry. Never reuse it for restoration or retry.
            if(spec.test&&snapshot.side===editor.side&&(build&masks[editor.side])&&
               snapshot.manual===true&&snapshot.domains>0&&[snapshot.imports,snapshot.compilations,snapshot.domains].every(Number.isSafeInteger)&&
               editor.stable&&editor.paused===false&&editor.playing===false&&Number.isSafeInteger(editor.pid)&&
               before.some(s=>s.side===editor.side&&s.pid===editor.pid))confirmed.set(editor.side,snapshot);
          });
          let perRoot,peerAssemblies;
          if(spec.test||spec.playerBuild||spec.settingsWrite){
            const states=runtime.manualRequested?.(job.mask)!==false?await testCounters(confirmed):null;
            if(states)loaded=loadedRevision(states);
            if(candidate)caseCounters=states;
            if(spec.settingsWrite)settingsDomain=states?.[0]?.domains;
            if(spec.playerBuild)playerStart={editors:atEntry,states};
            if(reusing){
              const live=atEntry.find(s=>s.side===reusing.side),prior=before.find(s=>s.side===reusing.side);
              if(!live?.playing||live.idleHost!==true||live.pid!==prior.pid||live.scene!==prior.scene||live.dirty!==false||
                 reusing.choice&&db.listenerOrigin(live)?.id!==reusing.choice.id||
                 !states?.some(s=>s.side===reusing.side&&s.manual===true)){
                db.complete(id,'stale',{code:1,reason:'Restored listener changed before the test. Test not started.'});
                return;
              }
            }
            if(loaded){
              returnPlan=splitRestoration(spec,atEntry,states,masks,roots,loadedRevision);
            }
            if(spec.release&&loaded){
              // Bind the suffix BEFORE the first scene. A later release may
              // only narrow to this baseline, never accept new client bytes.
              const mask=job.mask&~masks[spec.release],side=scopeName(mask);
              if(job.mask!==3||!side||mask===3||!states.some(s=>s.side===spec.release)||!states.some(s=>s.side===side))
                throw Error('Invalid paired Editor release contract.');
              perRoot=new Map([[roots[side],{withEntry:true}]]);
              plan={side:spec.release,file:spec.file,before,allowHost:spec.allowHost,build:spec.build,
                onDemand:spec.releaseOnDemand,
                loaded,keep:{side,mask,loaded:loadedRevision(states.filter(s=>s.side===side))}};
            }
            // Bind a reused listener to the exact DLL bytes in the paired
            // guard. A separate, preceding read could miss a replacement.
            let proofs=returnPlan?.parts??(reusing&&!perRoot?.has(roots[reusing.side])?
              new Map(perRoot).set(roots[reusing.side],{}):perRoot);
            // Hash the same DLL bytes, without a second inventory. A later
            // check of a surviving host must not read the lost project.
            const watchPeers=inspectHost&&spec.test&&job.mask===3&&loaded&&!reusing&&['script','census'].includes(spec.kind)&&
              atEntry.length===2&&atEntry.every(s=>s.playing===false&&s.dirty===false);
            if(watchPeers){
              proofs=new Map(proofs);
              for(const {side} of atEntry)if(!proofs.has(roots[side]))proofs.set(roots[side],{});
            }
            let assemblies;
            try{assemblies=runtime.assemblies(job.mask,proofs);}
            catch(error){
              // Distinguish a lost listener proof from a failure elsewhere.
              // A failed joint read can never authorize a test.
              if(sameAssembly())throw error;
            }
            if(reusing&&(!assemblies||!sameAssembly(proofs))){
              db.complete(id,'stale',{code:1,reason:'Restored listener assemblies unconfirmed before the test. Test not started.'});
              return;
            }
            if(watchPeers)peerAssemblies=Object.fromEntries(atEntry.map(({side})=>
              [side,proofs.get(roots[side]).assemblies]));
            budget.guard={version,assemblies};
            if(spec.test&&prepareTest?.playProduct&&!spec.playMask)budget.guard.editOnly=true;
          }
          if(recheckedExport&&!exportMatches()){
            db.complete(id,'stale',{code:1,reason:'Product dependencies changed during compilation. No export dispatched.'});
            return;
          }
          const prerequisitesChanged=spec.test&&prepareTest&&await preparation.check(spec,true);
          const selectionPair=spec.test&&job.mask===3&&!perRoot&&db.selections?.related(id);
          if(returnPlan)perRoot=returnPlan.parts;
          else if(selectionPair)perRoot=new Map(roles.map(side=>[roots[side],{withEntry:true}]));
          const shared=spec.test?{sourceNames:new Map(),trace:inputTrace(),perRoot,compileStamp:!!batch}:
            spec.settingsWrite||build&&admissionTrace?{trace:inputTrace()}:undefined;
          // Verify the script used in the full stamp, even if a separate
          // entry read straddled a save and temporarily saw approved bytes.
          const versionChanged=!prerequisitesChanged&&(build||spec.test||spec.settingsWrite)&&
            (runtime.revision(spec,shared)!==version||spec.test&&shared.trace.entry&&shared.trace.entry!==job.version);
          const changes=versionChanged&&admissionTrace?
            beforeTestChanges(roots,spec.file,admissionTrace,shared.trace,spec.test?job.version:admissionTrace.entry):undefined;
          if(!spec.test&&(spec.playerBuild||spec.kind==='automation'))baseline=admissionTrace;
          if(spec.settingsWrite)baseline=shared.trace;
          admissionTrace=undefined;
          const {conflict,protectedReport}=checkProtected(job.mask,protection,'before-test');
          if(conflict||prerequisitesChanged||versionChanged){
            const reason=conflict||(prerequisitesChanged?'Test prerequisites changed during compilation':
              spec.settingsWrite?'Inputs changed before the settings command':'Inputs changed during compilation');
            db.complete(id,'stale',{code:1,reason:reason+'.'+(prerequisitesChanged?.detail??'')+(spec.settingsWrite?' No dispatch.':' Test not started.'),protectedReport,inputChanges:changes,
              prerequisites:prerequisitesChanged&&{stage:'before-test',issues:prerequisitesChanged.privateIssues??prerequisitesChanged.issues}});
            return;
          }
          if(plan){
            const {keep}=plan,part=perRoot.get(roots[keep.side]);
            // Only the checked entry observation belongs in the handoff.
            // Do not share a cache across the release or another Play.
            Object.assign(plan,budget.guard);
            keep.version=part.version??runtime.revision({...spec,mask:keep.mask});
            keep.assemblies=part.assemblies??runtime.assemblies(keep.mask);
          }
          // A loaded version is evidence only. Unity can still run RefreshV2
          // on Play exit, so it never authorizes a new disk writer.
          if(returnPlan)Object.assign(returnPlan,{kind:spec.kind,binding,version,loaded,assemblies:budget.guard.assemblies});
          if(loaded)db.publish(id,token,loaded+'@'+budget.guard.assemblies);
          if(spec.test){
            // A preceding ticket may have loaded broken Burst direct calls.
            // up_to_date cannot clear that failure. Do not arm a script on it.
            let first;
            const bindings=new Map();
            for(const editor of before){
              const {side}=editor,root=roots[side];
              if(!root||!(masks[side]&job.mask))continue;
              const check=editorPreflight(root,editor,spec.watch?.[side]);
              const {burst:result,binding:log}=check;
              noticeTestBurst(db,job,check,inputs);
              if(log)bindings.set(side,log);
              db.recordBurst(id,result?.report??{side,stage:'before-test',state:'unavailable'});
              if(!result){
                if(check.tail)burst.push({root,cursor:check.tail,ticket:id});
                continue;
              }
              if(result.report.state==='observed')first??=result.report;
              else burst.push({root,cursor:result.cursor,ticket:id});
            }
            if(first){
              const reason=burstMessage(first);
              db.complete(id,'failed',{code:1,reason,errors:reason,output:redact(compilation?.output)});
              return;
            }
            if(burst.length){
              budget.guard.burst=burst;
              if(plan)plan.burst=burst;
            }
            logs=Object.entries(spec.watch??{}).map(([side,marker])=>
              startEvidence(roots[side],side,marker,bindings.get(side)?.name??null,bindings.get(side)));
            if(plan)plan.log=logs.find(log=>log.side===plan.side);
            // Use the actual final observation, never submission-time
            // assumptions about a listener. No additional CLI round trip.
            const entry=entryContext(atEntry.filter(s=>masks[s.side]&job.mask),loaded,budget.guard,shared.metadata);
            if(peerAssemblies)entry.peerAssemblies=peerAssemblies;
            if(spec.retryCases){
              // Recheck after compilation and before arming the script. The
              // original failed ticket remains failed, including on success.
              try{retry=retryScope(db,spec,binding,{entry:{...entry,binding,casePlan:spec.casePlan},version});}
              catch(error){
                db.complete(id,'stale',{reason:messages(error)+' Case retry not started.'});
                return;
              }
            }
            if(spec.unlessRepeat){
              const same=playRisks(db,roles,masks,spec.playMask,id,entry,Date.now(),spec.allowHost?spec.mask:0)?.find(r=>r.seenIn.includes(spec.unlessRepeat));
              if(same){
                db.complete(id,'stale',{code:1,reason:'Explicit --unless-repeat matched the same load as #'+spec.unlessRepeat+
                  ' ('+same.side+' '+exceptionLocation(same)+', '+same.fingerprint+
                  (same.signal?' '+same.signal+(same.jobField?' '+same.jobField:''):'')+(same.loadId?' load '+same.loadId:'')+
                  '). Test not started. Check the source or omit this option for a deliberate retry.'});
                return;
              }
            }
            const prior=previousStartup(db,id,entry.signature,shared.trace.entry,spec.playMask);
            if(prior){
              db.complete(id,'stale',{code:1,reason:'Queued before startup failure #'+prior.seq+
                ' on the same load '+prior.loadId+' and test entry. '+prior.side+' '+prior.exception+' at '+
                prior.location+' ('+prior.count+' observed). Test not started. Check the fix or resubmit for a deliberate retry.'});
              return;
            }
            // Compare a paired atom to single-side results using the exact
            // role stamps from this scan. Never equate the joint digest to
            // either project's inputs or perform another inventory here.
            if(selectionPair&&roles.every(side=>perRoot.get(roots[side])?.version))
              entry.selectionInputs=Object.fromEntries(roles.map(side=>[side,perRoot.get(roots[side]).version]));
            entry.startupNotices=recentStartups(db,Object.keys(entry.initialEditors),masks,entry);
            baseline=shared.trace;
            if(baseline.entry)budget.guard.expectedEntry=baseline.entry;
            budget.guard.initialEditors=entry.initialEditors;
            if(entry.startupNotices)budget.guard.startupNotices=entry.startupNotices;
            // The verified build is independent of the ensuing Play
            // session. Its consumers need neither a second reload nor a
            // wait for the script. Never pass on the test's own output.
            if(batch&&shared.compileVersion)db.shareCompile(id,token,batch,shared.compileVersion,
              {code:0,output:redact(compilation.output)});
            const context={...entry,binding,crashWatch:true,deviceWatch:true,casePlan:spec.casePlan,retry,entrySha256:baseline.entry};
            if(candidate&&!outdated()&&candidate.current()){
              casePass=caseProof(candidate,context,version,caseCounters);
              if(casePass)casePass.followers=db.caseFollowers(job,casePass);
            }
            db.armTest(id,token,plan,context);
          }
          if(spec.kind!=='open')db.pinNativeEditors(id,token,atEntry,spec.settingsWrite);
          if(spec.playerBuild)budget.guard.player={kind:spec.kind,test:!!spec.test,playerOutputs:spec.playerOutputs};
          if(spec.kind==='script'&&spec.test&&!candidate){
            resultTask=actions.script?.afterEditor?.(spec);
            if(resultTask)budget.resultChannel=resultTask.channel;
          }
          const waits=scriptWaitMonitor(spec),scriptStart=Date.now();
          if(spec.kind==='open')budget.onScriptError=openingMonitor(db,id,job.mask);
          else if(waits)budget.onScriptError=waits.write;
          if(spec.test)monitor=watchTest(db,id,burst,masks,shared?.sourceNames,shared?.trace,
            ()=>runtime.observeGraphics?.(budget.guard.initialEditors,spec.untrackedPlayer));
          let executed;
          const stopObserving=spec.playerBuild&&observePlayerInputs(baseline,scopeName(job.mask),db.read(id).started,
            report=>db.recordPlayerInputs(id,token,report));
          try{executed=await runtime.execute(spec,id,token,child,budget);}
          finally{if(stopObserving)stopObserving();monitor?.returned(executed);}
          outcome=executed;
          if(outcome.interrupted||outcome.code==null)throw Error('Test process interrupted. Inspect its original receipts.');
          if(spec.test){
            const scriptEnd=Date.now();
            db.recordTest(id,outcome.code);
            const first=outcome.code&&outcome.code!==75&&waits?.finish();
            if(first){
              outcome.firstScriptWait={...first.wait,source:'stderr'};
              waitDetail={first,scriptStart,scriptEnd};
            }
            const row=db.read(id);
            if(row.requested==='releasing')throw Error('Test script exited during Editor release.');
            if(row.mask!==job.mask){
              const released=db.testReport(id).releasedEditor;
              if(!plan||released!==plan.side||row.mask!==plan.keep.mask||row.version!==plan.keep.version)
                throw Error('Unexpected Editor ownership change.');
              job.mask=row.mask;
              spec={...spec,mask:row.mask};
              version=plan.keep.version;
              loaded=plan.keep.loaded;
              budget.guard={version,assemblies:plan.keep.assemblies};
              logs=logs.filter(log=>log.side!==released);
            }
          }
          if(compilation)outcome.errors='Compile: '+compilation.output+'\n'+(outcome.errors??'');
        }
      }
      outcome.output=redact(outcome.output);
      outcome.errors=redact(outcome.errors);
      if(spec.kind==='compile')requireKnownCompile(outcome);
      if(outcome.code===75||db.read(id).requested==='native')
        throw Error(nativeFailure(db,id,outcome.errors));
      // Keep ownership until the same Editor instances finish importing and
      // the runner's own Play / profiling cleanup has actually taken effect.
      const restored=await awaitStable('Restoring',spec.test);
      if(monitor){
        outcome.testPhysicalMemory=monitor.memory();
        outcome.testEnvironment=monitor.environment();
      }
      if(spec.kind==='open'&&outcome.code===0){
        for(const s of restored){
          if(s.playing)db.rememberListener(id,token,s);
          else db.listenerOrigin(s);
        }
      }
      if(logs.length||spec.test&&(plan?.log||db.testReport(id).evidence?.length)){
        const report=db.testReport(id);
        const evidence=[...report.evidence,...logs.map(log=>finishEvidence(roots[log.side],log))];
        db.recordTest(id,report.scriptExitCode,evidence);
        const issues=evidence.filter(e=>e.state!=='clear');
        if(issues.length){
          const reason=issues.map(e=>e.side+' '+e.marker+' '+(e.matches??e.reason)).join(', ');
          outcome={...outcome,code:outcome.code||1,reason:'Editor evidence requires review. '+reason+' '+(outcome.reason??'')};
        }
      }
      const burstIssue=recordBurst(job.mask);
      if(burstIssue)outcome={...outcome,code:outcome.code||1,reason:burstMessage(burstIssue)+' '+(outcome.reason??'')};
      const scriptFailed=spec.test&&outcome.code&&db.testReport(id).scriptExitCode;
      let sessionVerified=false;
      if(spec.test){
        const incidents=exceptions(db,id);
        const first=incidents?.find(r=>r.fatal)??incidents?.[0];
        const session=spec.casePlan&&db.testEntry(id);
        const cases=spec.casePlan&&caseResults(db,id);
        const failed=cases?.filter(r=>!r.passed);
        const incomplete=retry&&(cases?.length!==retry.keys.length||cases.some(c=>!retry.keys.includes(c.key)));
        const device=db.testEntry(id)?.gpuDeviceLoss;
        const problems=[device&&deviceMessage(device),first&&exceptionMessage(first),failed?.length&&failedCasesReason(failed.length),
          incomplete&&'Reported cases differ from the requested retry. Check caseResults.',
          ...caseProblems(session?.sessionCases?session.casePlan:spec.casePlan,cases,outcome,scriptFailed)];
        if(session?.sessionCases){
          const summary=sessionSummary(session.sessionCases,cases,outcome);
          if(!summary)problems.push('Play session results differ from the admitted operations.');
          sessionVerified=summary&&!outcome.reason&&problems.filter(Boolean).length===(failed?.length?1:0);
        }
        if(problems.some(Boolean))outcome={...outcome,code:outcome.code||1,
          reason:[...problems,outcome.reason].filter(Boolean).join(' ')};
      }
      if(scriptFailed){
        const sites=db.startupSites(id)?.filter(s=>masks[s.side]&job.mask);
        if(sites?.length)outcome.reason=[...sites.map(failureMessage),outcome.reason].filter(Boolean).join(' ');
      }
      const finalCounters=loaded&&await testCounters(undefined,true);
      const observed=loaded&&loadedRevision(finalCounters);
      // When compilation failed, the final read is still a pre-test comparison.
      const restoredInputs=baseline||admissionTrace?{trace:inputTrace()}:undefined;
      const after=runtime.revision(spec,restoredInputs);
      const assemblies=budget.guard&&runtime.assemblies(job.mask);
      const pending=pendingSources(version,after);
      const drift=[];
      const {conflict,protectedReport}=checkProtected(job.mask,protection,'restore');
      if(conflict)drift.push(conflict);
      if(edited&&changed(edited,job.mask))drift.push('edit compilation inputs');
      if(spec.settingsWrite&&outcome.code===0&&!outcome.stale){
        const issue=settingsIssue(db,id,spec,baseline,restoredInputs?.trace,before,restored,outcome,after!==version);
        if(issue&&after!==version)drift.push(issue);
        else if(issue)outcome={...outcome,code:1,reason:issue};
      }else if(after!==version)drift.push(pending?'source files':'Editor inputs');
      if(budget.guard&&assemblies!==budget.guard.assemblies)drift.push('script assemblies');
      if(budget.guard&&db.window(id)?.pending===2)
        drift.push(spec.playerBuild?'Player inputs changed before native dispatch':'pre-Play or release version check');
      if(settingsDomain!==undefined&&settingsDomain!==finalCounters?.[0]?.domains)drift.push('settings command reloaded the domain');
      if(loaded&&observed!==loaded){
        const ownRefresh=playerStart&&outcome.code===0&&!outcome.stale&&!drift.length&&assemblies&&
          confirmPlayerRefresh(db,id,spec,playerStart.editors,restored,playerStart.states,finalCounters);
        if(!ownRefresh)drift.push('import/compile counts '+loaded+' -> '+observed);
      }
      if(outcome.stale||drift.length){
        const changes=after===version||!restoredInputs?undefined:baseline?
          inputChanges(roots,spec.file,baseline,restoredInputs.trace):
          beforeTestChanges(roots,spec.file,admissionTrace,restoredInputs.trace,spec.test?job.version:admissionTrace.entry);
        if(changes?.changes.some(c=>c.change==='script'))drift.push('test entry script');
        const verdict=spec.playerBuild?' Do not adopt this build. Check playerResults and inputChanges.':
          spec.kind==='automation'?' Review inputChanges and the original receipt before retrying.':' Discard measurements.';
        db.complete(id,'stale',{...outcome,pending,protectedReport,inputChanges:changes,code:1,reason:'Inputs changed while the Editor was in use ('+
          (drift.join(', ')||'compile')+').'+verdict});
      }else{
        const verifyCompiler=spec.kind==='compile'||spec.kind==='edit'&&edited;
        const failure=verifyCompiler&&outcome.code===0&&afterCompileBurst(db,id,roots,restored);
        if(failure)db.complete(id,'failed',{...outcome,code:1,reason:failure});
        else{
          // Reuse the byte-level fingerprints already checked before and
          // after this pass. No extra input walk on a successful compilation.
          const versions=edited??failedTestInputs??(spec.exportProduct?{[actions[spec.kind].scope]:version}:undefined);
          const failedCompile=versions&&outcome.code===1?{versions,editors:restored.filter(s=>
            s.stable&&before.some(e=>e.side===s.side&&e.pid===s.pid))}:undefined;
          const proven=casePass&&outcome.code===0&&validSummary(casePass,outcome.output)&&!outdated()&&casePass.current(true)&&
            finalCounters?.length===1&&finalCounters[0].domains===caseCounters[0].domains;
          const processing=!!resultTask&&!!budget.resultPacket;
          const completed=db.complete(id,outcome.code===0?'succeeded':'failed',{...outcome,compiled:edited,failedCompile,sharedPass,
            casePass:proven?casePass:undefined,processing,sessionVerified});
          if(processing&&completed){
            monitor?.stop();
            monitor=undefined;
            await processResults(db,id,resultTask,budget.resultPacket,messages);
          }
          // This optional file read only names the phase. The verdict and
          // original stderr evidence are durable and both leases are free.
          if(waitDetail&&db.read(id).state==='failed'){
            const {first,scriptStart,scriptEnd}=waitDetail;
            const stage=waitReportStage(db,id,roots[first.wait.side],spec.args,first,scriptStart,scriptEnd);
            if(stage)db.sql(`UPDATE test_entries SET context=json_set(context,
              '$.firstScriptWait.stage',?,'$.firstScriptWait.source','stderr+report')
              WHERE id=? AND json_extract(context,'$.firstScriptWait.source')='stderr'`).run(stage,id);
          }
        }
      }
    }catch(error){
      // A sibling can become uncertain while this Editor still has a
      // read-only call in flight. Drain it before leaving the worker.
      await checks?.stop();
      let row=db.read(id);
      if(terminal(row.state)||row.state==='review')return;
      if(row.state==='processing'){
        finishResults(db,id,process.pid,messages(error));
        return;
      }
      // A dependency can disappear halfway through a read-only check.
      // Recheck the imported graph before publishing that obsolete failure.
      const update=!replacing&&!row.started&&row.requested!=='entry-review'&&row.requested!=='input-review'&&notStarted.includes(row.state)&&outdated();
      if(update){
        try{await reload(update);return;}
        catch(reloadError){
          error=reloadError;
          row=db.read(id);
          if(terminal(row.state)||row.state==='review')return;
        }
      }
      recordBurst(row.mask);
      db.complete(id,row.started?'review':'failed',{...outcome,output:redact(outcome?.output),errors:redact(outcome?.errors),
        testPhysicalMemory:monitor?.memory(),testEnvironment:monitor?.environment(),code:1,reason:messages(error)},[row.state]);
    }finally{monitor?.stop();timer?.save();}
  }

  async function prepareOutside(db,id,spec,allowed){
    await preparation.before(spec,describe,async(name,argv)=>{
      const ticket=await enqueue(db,name,argv,{preparingFor:id});
      const deadline=Date.now()+waitSeconds*1000;
      for(;;){
        const row=db.mine(ticket);
        if(row.state==='succeeded')return;
        if(terminal(row.state)||row.state==='review'||Date.now()>=deadline)
          throw Error('Check preparation ticket '+ticket+' ('+row.state+'). Test not started.');
        db.reap(undefined,ticket);
        await db.pauseWhile(ticket,row.state,pause,1000);
      }
    },{id,allowed,active:()=>!!db.activePreparation(id),
      report:(...args)=>preparationProgress(db,id,...args)});
  }

  // A project planner may split a suite into previously registered script
  // calls. Only the private run directory is supplied later. Seal the actual
  // policy and entry now, then repeat the normal verify admission per call.
  function atomicPolicy(spec,input,profile=''){
    if(spec.kind!=='script'||!spec.file||!spec.build||!spec.test||spec.casePlan?.keys?.length!==1||
       !/^run-[a-f0-9]{32}$/.test(spec.args?.[0])||spec.args.at(-1)!==spec.casePlan.keys[0]||
       spec.release||spec.watch||spec.afterFinish||spec.afterPatch||spec.latest||spec.retryCases||spec.unlessRepeat)
      throw Error('Expected a registered single-case verification with an independent run.');
    const {mask,playMask:play=0}=spec;
    const session=play&&!spec.fresh&&!spec.waitForEdit?actions.script?.playSession?.(spec):undefined;
    const policy=digest(JSON.stringify([input,profile,play,contract({...spec,args:spec.args.slice(1)}),
      ...(session?[session]:[])]));
    return {mask,play,profile,policy,...(session?{session}:{})};
  }
  function planSelection(requests){
    if(process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST||preparation.inside())
      throw Error('A nested test selection cannot control Editors.');
    const inputs=new Map();
    return requests.map(args=>{
      const spec=dispatchSpec('verify',args);
      if(!inputs.has(spec.file))inputs.set(spec.file,entryRevision(spec));
      return atomicPolicy(spec,inputs.get(spec.file),submissionWork(spec,actions[spec.kind]).profile);
    });
  }
  // No file reads or registry callbacks inside the take transaction.
  // A preview confers no rights. A lost race leaves the candidate queued
  // for normal issue, including when a different conversation arrived.
  function nextPlayCase(db,offer,args){
    const {UNITY_QUEUE_TICKET:id,UNITY_QUEUE_PROOF:token}=process.env;
    if(!offer)return db.selections.play.peek(id,token);
    const spec=dispatchSpec('verify',args);
    const seal=atomicPolicy(spec,entryRevision(spec),submissionWork(spec,actions[spec.kind]).profile);
    checkBoundary();
    return db.selections.play.take(id,token,offer,spec,seal);
  }
  function finishPlayCases(db){
    db.selections.play.release(process.env.UNITY_QUEUE_TICKET,process.env.UNITY_QUEUE_PROOF);
  }
  function submitSelectionItem(db,control,position,args){
    return enqueue(db,'verify',args,{selection:{control,position}});
  }
  async function enqueue(db,kind,args,{finishWith,preparingFor=process.env.UNITY_QUEUE_PREPARING_TEST?
      process.env.UNITY_QUEUE_PREPARATION_ID:undefined,previous,refreshFor,freshOutput=false,selection}={}){
    if(process.env.UNITY_QUEUE_TICKET)throw Error('Nested tickets would deadlock. Use the owned script directly.');
    const strict=kind==='--if-no-writers',acceptWriters=kind==='--allow-pending-writers';
    if(strict||acceptWriters)[kind,...args]=args;
    let spec=dispatchSpec(kind,args);
    const bindsInputs=spec.file&&!spec.test&&spec.kind!=='open';
    const fixedAction=bindsInputs&&spec.kind==='automation'&&!spec.prepare&&!preparingFor&&!spec.exportProduct;
    if(acceptWriters&&!fixedAction)throw Error('--allow-pending-writers requires standalone automation.');
    const ifNoWriters=strict||!!fixedAction&&!acceptWriters;
    if(ifNoWriters&&(!bindsInputs||spec.exportProduct||spec.prepare||previous||preparingFor||finishWith))
      throw Error('--if-no-writers requires a standalone action bound to current disk inputs. No submission.');
    if(previous||!preparingFor&&['edit','migration','patch'].includes(kind)){
      const plan=writePlan(db,spec,previous);
      warnWritePlan(plan);
    }
    if(spec.retryCases){
      if(finishWith)throw Error('Use --retry-cases independently after the previous ticket has finished.');
      retryScope(db,spec,binding);
    }
    if(spec.unlessRepeat){
      const target=db.sql("SELECT json_extract(context,'$.signature') AS signature,json_extract(context,'$.initialEditors') AS initialEditors "+
        "FROM test_entries JOIN jobs USING(id) "+
        "WHERE seq=? AND state='failed' AND finished>?").get(spec.unlessRepeat,Date.now()-86400000);
      if(target?.initialEditors)target.initialEditors=JSON.parse(target.initialEditors);
      if(!target?.signature||!playRisks(db,roles,masks,spec.playMask,null,target,Date.now(),spec.allowHost?spec.mask:0)
          ?.some(r=>r.seenIn.includes(spec.unlessRepeat)))
        throw Error('--unless-repeat requires a recent failed ticket with a verified load and repeated exceptions, unhandled invalid IL or a confirmed paired Job rejection in this Play scope. No submission.');
    }
    if(spec.autoListener&&!finishWith){
      const parent=spec.latest??'<finish id>';
      const registered=spec.latest&&db.sql('SELECT id FROM jobs WHERE id=? AND owner=?').get(parent,owner);
      const host=registered&&db.listener(parent)?.side;
      const peer=roles.find(r=>r!==host);
      throw Error('auto is only available in finish <id> compile --submit-verify auto <test>. Do not repeat finish. '+
        'During the final compile or listener restoration append a separate test with submit verify '+peer+
        ' --follow-latest '+parent+' <test> to keep the other side exact and reuse its idle listener, or submit verify both '+
        '--follow-latest '+parent+' <test> if both can compile in Edit Mode. Supply a protected JSON manifest on stdin for each request. '+
        'After finish succeeds use standalone submit verify <scope> <test>. No submission.');
    }
    if(spec.afterPatch&&finishWith)throw Error('Use --after-patch with submit verify or run verify, outside an edit finish.');
    if(spec.afterFinish&&finishWith)throw Error('Use --after only with submit verify or run verify during the original finish.');
    if((process.env.UNITY_QUEUE_PREPARING_TEST||preparation.inside())&&
       (spec.test||spec.listener||spec.kind==='open'||spec.releaseHost))
      throw Error('Preparation cannot run tests or control Play Mode.');
    if(preparation.inside()&&(!preparingFor||!spec.prepare))
      throw Error('Use run with a registered preparation action.');
    if(finishWith!==undefined){
      if(kind!=='verify'||!spec.test||!spec.build)throw Error('Only a registered test can accompany a final compile.');
      db.heldFinish(finishWith,spec.mask);
    }
    if(Buffer.byteLength(JSON.stringify({kind,args}))>16384)throw Error('Use a project test script for large requests.');
    const originalContract=contract(spec);
    // The worker re-parses the requested policy. The guarded manifest may
    // adopt only the role guaranteed to compile, even if Play later ends.
    if(spec.autoListener)spec={...spec,build:db.autoBuild(finishWith)};
    const workProfile=submissionWork(spec,actions[spec.kind]);
    if(ifNoWriters)db.sourceWriters(spec.mask,true);
    // Before hashing inputs or reserving a ticket. Recheck storage at the
    // point of use, and atomically recheck writers when reserving the row.
    const space=storageCheck(workProfile,checkStorage);
    if(space?.ready===false){
      const error=Error(space.reason+' No submission.'+(finishWith?' Finish not sent. Original edit still held.':''));
      if(space.code)error.code=space.code;
      throw error;
    }
    if(inspectHost&&spec.test&&spec.build&&!finishWith)await checkListeners(db,spec,roles,services.inspectEditors,preflightListeners);
    if(spec.test&&spec.file)warnToolPlans(db,spec.file);
    const input=spec.test?entryRevision(spec):undefined;
    if(selection)selection={...selection,...atomicPolicy(spec,input,workProfile.profile)};
    const screened=space?.ready&&spec.test&&input&&actions[spec.kind]?.checksStorageAtUse?.(spec)===true?
      {profile:workProfile.profile??null,entry:input}:undefined;
    const payload=JSON.stringify({kind,args,contract:originalContract,screened,
      ...(spec.test&&spec.build?{preflight:true,freshOutput}:{}),...(previous?{exchange:true}:{})});
    const token=randomBytes(32).toString('hex');
    // Give the caller a stable ticket even when an offline build is needed.
    const trackPreparation=!!(spec.test&&prepareTest);
    let guard;
    if(spec.latest){
      const items=await readManifest(process.stdin);
      const parent=finishWith===undefined?db.mine(spec.latest):db.heldFinish(finishWith,spec.mask);
      if(finishWith===undefined&&!db.finalizing(parent))
        throw Error('Register during final compile or listener restoration. For a held batch use finish <id> compile --submit-verify <scope> --follow-latest <test>. A completed finish cannot accept a new manifest.');
      guard=captureManifest(roots,masks,spec.mask&parent.mask,spec.build,items,
        role=>revision({kind:'compile',mask:masks[role],test:true}));
    }
    let expectedFinish=spec.afterFinish,previewed=false,pending;
    // Only an exact successor with an opt-in project preview can waste
    // its entire wait on a rebuild already known to be disallowed. Do not
    // delay ordinary tests or consume a guarded successor's binding window.
    if(kind==='verify'&&spec.test&&!spec.latest&&!spec.afterPatch&&(prepareTest?.preview===true||spec.queueExact||spec.afterFinish)){
      const parent=finishWith?db.heldFinish(finishWith,spec.mask):db.verificationParent(spec.mask);
      if(spec.afterFinish&&parent?.id!==spec.afterFinish)
        throw Error('--after requires the specified active finish in your scope. No test queued.');
      if(!parent&&spec.queueExact)throw Error('--queue-exact requires your active finish. No test queued.');
      if(parent){
        expectedFinish=parent.id;
        if(!spec.queueExact&&prepareTest?.preview===true){
          previewed=true;
          pending=await preparation.preview(spec);
          if(pending){
            const warning=rebuildWarning(spec,parent,pending,!!finishWith);
            if(warning){
              const current=db.mine(parent.id);
              if(finishWith?current.state!=='held':!db.finalizing(current))
                throw Error('Original finish changed while checking prerequisites. No test queued. Check its result before resubmitting.');
              throw Error(warning);
            }
          }
        }
      }
    }
    const follower=kind==='verify'&&spec.test&&!spec.afterPatch?
      db.create({...spec,token,version:input,followFinish:true,guard,finishWith,expectedFinish,trackPreparation,preflight:true,selection}):undefined;
    if(follower){
      const missing=missingSourceMetadata(guard);
      if(missing)console.error('Editor queue',follower,missing.warning,missing.count,JSON.stringify(missing.examples));
      const {after,followLatest:follow}=verificationReceipt(db,db.read(follower),db.verification(follower));
      if(follow?.exactEditors)console.error('Editor queue',follower,follow.summary,
        follow.selectListener?'Optional before admission: '+follow.selectListener.join(' '):after.warning??'');
      else if(after?.warning)console.error('Editor queue',follower,after.warning);
    }
    if(!follower&&!previous)db.reap();
    if(spec.test&&!follower&&!spec.afterPatch&&!spec.retryCases){
      const patches=db.sql(`SELECT seq FROM jobs WHERE owner=? AND kind='patch' AND finished IS NULL
        AND (mask & ?)<>0 ORDER BY seq`).all(owner,spec.mask);
      if(patches.length)console.error('Independent test. Your pending patch tickets '+patches.map(p=>'#'+p.seq).join(', ')+
        ' may fail without stopping this test. To require one, use submit verify <scope> --after-patch <patch id> <test>.');
    }
    if(bindsInputs&&!ifNoWriters){
      const writers=db.sourceWriters(spec.mask);
      if(writers.length)console.error('Pending source writers '+writers.map(w=>'#'+w.seq+' '+w.kind).join(', ')+
        '. Disk inputs can change before dispatch. Inspect plan inputs '+scopeName(spec.mask)+'.');
    }
    const bytes=kind==='patch'?await readPatch(process.stdin):null;
    const patch=bytes?preparePatch(roots,masks,spec.mask,bytes):null;
    if(patch){
      if(!spec.afterSection&&patch.files.some(f=>f.metadata)){
        const issue=db.targetIssue(owner,patch.files);
        if(issue)throw Error(issue);
      }
      const conflicts=patchConflicts(db,owner,patch.files);
      if(conflicts.length)console.error('Other file declarations. Check files before committing.',
        JSON.stringify(conflicts.slice(0,8)),conflicts.length,'total');
    }
    const sectionPlan=spec.afterSection?await planSectionPatch(db,roots,owner,spec,patch):undefined;
    const version=patch?.version??(spec.test?input:spec.kind==='compile'?entryRevision(spec):revision(spec));
    if(previous){
      const next=randomUUID();
      const worker=startWorker(next,token,payload,bytes,true);
      return commitWhenReady(worker,bytes,exchangeKey(next,token,owner,contract(spec),bytes),()=>{
        if(bytes&&preparePatch(roots,masks,spec.mask,bytes).version!==version)
          throw Error('Patch inputs changed before exchange. Recheck the original ticket.');
        return db.create({...spec,token,version,patchFiles:patch?.files,exchange:{previous,next}});
      });
    }
    const id=follower??db.create({...spec,token,version,trackPreparation,preparingFor,refreshFor,ifNoWriters,selection,observer:workProfile.observer,
      sectionPlan,patchFiles:patch?.files});
    if(refreshFor&&!id)return;
    await launchWorker(db,id,token,payload,bytes,finishWith);
    if(follower){
      if(!previewed)pending=await preparation.preview(spec);
      if(pending){
        const link=db.verification(id,true);
        const canPrepare=link?.guard&&preparation.scope(spec,link,pending.issues);
        const note=canPrepare?'Protected successor. Eligible to prepare once if the manifest and finish still match at admission.':
          (spec.latest?'No automatic rebuild is authorized for these reported issues. ':
            'Exact successor. No automatic rebuild. ')+
          'If still unavailable at admission, the test will be stale. '+preparationAdvice(spec);
        console.error('Editor queue',id,'Test prerequisites not confirmed at submission.'+pending.detail+' '+note);
      }
    }
    return id;
  }

  function startWorker(id,token,payload,bytes,exchange=false){
    const stdio=[bytes?'pipe':'ignore','ignore','ignore'];
    if(exchange)stdio.push('ipc');
    return spawn(process.execPath,['--import',preload,entry,...entryArgs,'_worker',id],{
      windowsHide:true,detached:true,stdio,
      env:{...process.env,UNITY_QUEUE_WORK:payload,UNITY_QUEUE_PROOF:token}
    });
  }

  async function launchWorker(db,id,token,payload,bytes,finishWith,recovery=false){
    try{
      const worker=startWorker(id,token,payload,bytes);
      const spawned=once(worker,'spawn');
      if(bytes){
        const sent=finished(worker.stdin);
        worker.stdin.end(bytes);
        await Promise.all([spawned,sent]);
      }else await spawned;
      worker.unref();
    }catch(error){
      if(recovery){
        if(db.ownsWorker(id,token))db.complete(id,'review',{...db.result(id),reason:'Recovery worker did not start.'},['running']);
        throw error;
      }
      db.complete(id,'failed',{reason:messages(error)},['queued','waiting']);
      if(finishWith!==undefined)
        throw Error('Finish '+finishWith+' already requested. Verification worker '+id+' could not start. Check both tickets. '+messages(error));
      throw error;
    }
    return id;
  }

  async function confirmWriter(mask){
    const reason=obstacle({kind:'write'},await inspectEditors(mask));
    if(reason)throw Error(reason+'. Wait for stable Edit Mode or use submit patch.');
    return refreshState(mask);
  }
  async function beginWrite(db,mask,confirm=confirmWriter,files){
    if(process.env.UNITY_QUEUE_TICKET)throw Error('A test cannot start its own parallel edit.');
    // A detached command may outlive its chat. No waiter can acquire a write
    // lease later, after the requesting turn has already been interrupted.
    db.reap();
    function blocked(row){
      const blockingHold=row?.state==='held'?heldView(db,row.id):undefined;
      return {state:'blocked',blockedBy:row?.id,blockingState:row?.state,blockingHold,blockingReview:reviewBlocker(db,row),
        compileNotices:notices(db,mask),burstNotices:burstInbox(db,mask),testNotices:testInbox(db),
        reason:(blockingHold?'Editor reserved by #'+blockingHold.seq+'. ':'Direct writes require a free source window. ')+
          'Use submit patch to queue independent text edits.'};
    }
    const blocker=db.writeBlocker(mask);
    if(blocker)return blocked(blocker);
    const needed=mask&~db.sharedMask();
    if(needed)await confirm(needed);
    const writeFiles=files&&directInputs(roots,masks,mask,files);
    const id=db.create({kind:'write',mask,token:randomBytes(32).toString('hex'),version:null,writeFiles});
    if(!id)return blocked(db.writeBlocker(mask));
    return {...info(db,db.read(id)),...(writeFiles?{scopedFiles:writeFiles.length}:{})};
  }

  // Compare only the anonymous progress already read by wait. A runner pulse,
  // another native poll or a new timestamp does not settle another case.
  function testMilestone(summary){
    const current=summary.testProgress??summary.blockingTest;
    if(!current){
      const job=summary.nativeProgress??summary.blockingNative;
      return job?{seq:summary.nativeProgress?summary.seq:summary.blockedBySeq,
        stage:'native-'+job.status,step:job.progressed}:null;
    }
    const {stage,completed,total}=current;
    return {seq:summary.testProgress?summary.seq:summary.blockedBySeq,stage,completed,total};
  }

  async function wait(db,id,seconds,options={}){
    const {raw,untilRequest,untilRepair,untilErrors,untilProgress}=options;
    // The automatic builder cannot resume an interactive exit 3. Keep
    // observing only its recorded sub-ticket, never dismiss a review.
    const parent=process.env.UNITY_QUEUE_PREPARING_TEST==='1'&&!process.env.UNITY_QUEUE_TICKET?
      process.env.UNITY_QUEUE_PREPARATION_ID:undefined;
    const throughReview=options.throughReview||!!parent&&db.activePreparation(parent)?.ticket===id;
    if(!Number.isInteger(seconds)||seconds<0||seconds>86400)throw Error('Wait seconds must be in 0..86400.');
    const defaultEnd=Date.now()+seconds*1000;
    let until=defaultEnd;
    const reported=new Set(),reminders=new Map();
    let last='',polls=0,nextTiming=0,reviewNotice,lastVersion,lastOverlap,initialProgress,initialPrep,initialCompilation,lastWorker,initialPlayerInputs;
    let nextPatchCheck=0,lastPatchWarning;
    // Only the display can reuse a PID observation between regular checks.
    // Reaping, ownership and recovery always consult their own live evidence.
    const seen=new Map();
    function present(pid){
      if(!seen.has(pid))seen.set(pid,alive(pid));
      return seen.get(pid);
    }
    for(;;){
      if(polls++%10===0){db.reap();seen.clear();}
      const row=db.mine(id),done=terminal(row.state)||['review','held','ready'].includes(row.state);
      const current=db.sql('PRAGMA data_version').get().data_version;
      const include=done||polls%10===1||Date.now()>=until;
      const summary=info(db,row,true,include,present);
      // A foreground run follows its own durable job through restoration.
      // Explicit wait N, another owner's operation and the job's deadline
      // are never extended by this display policy.
      const deadline=raw&&summary.nativeProgress?.deadline;
      if(Number.isSafeInteger(deadline))until=Math.max(until,Math.min(defaultEnd+86400000,deadline+180000));
      if(!include&&current!==lastVersion){
        summary.burstNotices=burstInbox(db,row.mask);
        summary.testNotices=testInbox(db);
        summary.playRisks=risksFor(db,row,db.testEntry(id));
      }
      lastVersion=current;
      warnRisks(summary.playRisks,reported);
      warnPatchListeners(summary.patchListeners,reported);
      const device=summary.gpuDeviceLoss??summary.blockingDeviceLoss??summary.blockingReview?.gpuDeviceLoss;
      const deviceSeq=device?.seq??summary.seq;
      if(device&&!reported.has('gpu-device:'+deviceSeq)){
        reported.add('gpu-device:'+deviceSeq);
        console.error('Editor queue #'+deviceSeq,deviceMessage(device));
        if(untilProgress&&!done&&summary.blockingState!=='review'){
          printTicket(db,{...summary,waitReason:'gpu-device-lost'},options);
          return 3;
        }
      }
      const warning=summary.playerInputWarning;
      if(!done&&warning&&!reported.has('player-inputs:'+warning.changes.length)){
        reported.add('player-inputs:'+warning.changes.length);
        console.error(warning.changes.length?
          'Player inputs changed during the build. Keep the original job and wait for final verification.':
          'Live Player input monitoring is incomplete. Final verification remains required.',JSON.stringify({playerInputWarning:warning}));
      }
      const follow=summary.followLatest;
      if(!raw&&follow?.selectListener&&!reported.has(follow.summary)){
        reported.add(follow.summary);
        console.error('Editor queue',id,follow.summary,'Optional before admission:',follow.selectListener.join(' '));
      }
      if(!done||raw){
        warnNotices(summary.compileNotices,reported);
        warnBurst(summary.burstNotices,reported);
      }
      warnStartups(summary.startupNotices,reported);
      warnTests(summary.testNotices,reported);
      const shared=summary.fileOverlaps;
      const newOverlap=shared&&lastOverlap!==undefined&&lastOverlap!==shared.version;
      if(shared&&lastOverlap!==shared.version&&(!done||raw))warnOverlaps(shared);
      lastOverlap=shared?.version??null;
      for(const request of done&&raw?[]:summary.sectionRequests??[]){
        const notice=JSON.stringify([request.revision,request.waitingBehindYou,request.longPending,request.requesterAction]);
        const prior=reminders.get(request.id);
        if(prior?.notice===notice&&clockMs()<prior.next)continue;
        reminders.set(request.id,{notice,next:clockMs()+60000});
        console.error(request.longPending?'File request pending for at least five minutes.':'File request while waiting.',
          'Inspect with files pending. The job continues independently.',JSON.stringify(request));
      }
      if(summary.sourceWindow&&!reported.has(summary.sourceWindow.command)){
        reported.add(summary.sourceWindow.command);
        console.error('Only for independent existing source edits. Verify file ownership before exchanging this edit.',
          summary.sourceWindow.command);
      }
      if(!done&&summary.afterPatch?.confirmed&&!summary.inputReview&&clockMs()>=nextPatchCheck){
        nextPatchCheck=clockMs()+15000;
        const warning=patchWarning(db,summary),key=JSON.stringify(warning);
        if(warning&&key!==lastPatchWarning){
          console.error('Protected patch inputs changed while waiting.',key);
          if(untilProgress){
            printTicket(db,{...summary,patchInputWarning:warning,waitReason:'patch-input-change'},options);
            return 3;
          }
        }
        lastPatchWarning=key;
      }
      if(summary.entryReview||(summary.inputReview?.confirm||summary.inputReview?.recheck)&&!done){
        const notice={...summary,waitReason:summary.entryReview?'entry-review':'input-review'};
        if(raw)console.error(JSON.stringify(notice));else print(notice);
        return 3;
      }
      if(summary.review)console.error('Editor queue review',JSON.stringify(summary.review));
      if(done){
        const result=db.result(id);
        if(raw){
          if(result.output)process.stdout.write(result.output.endsWith('\n')?result.output:result.output+'\n');
          if(result.errors)process.stderr.write(result.errors);
          if(summary.reason)console.error(summary.reason);
          if(summary.after?.listenerFailure)console.error('Finish needs review',JSON.stringify(summary.after.listenerFailure));
          if(summary.caseReview)console.error('Review individual cases with',...summary.caseReview);
          if(summary.testEnvironment)console.error('Performance context',JSON.stringify({testEnvironment:summary.testEnvironment}));
          if(summary.editorCrashes)console.error(JSON.stringify({editorCrashes:summary.editorCrashes}));
          if(summary.entryChange)console.error(JSON.stringify({entryChange:summary.entryChange}));
          if(summary.playerInputWarning)console.error('Player input observation',JSON.stringify({playerInputWarning:summary.playerInputWarning}));
          if(summary.playerResults)console.error(JSON.stringify({playerResults:summary.playerResults}));
          if(summary.inputChanges)console.error(JSON.stringify({inputChanges:summary.inputChanges}));
          if(summary.protectedChanges)console.error(JSON.stringify({protectedChanges:summary.protectedChanges}));
          if(summary.preparation?.failure)console.error(JSON.stringify({preparationFailure:summary.preparation.failure}));
          if(summary.prerequisites)console.error(JSON.stringify({prerequisites:summary.prerequisites}));
          // A long raw script receipt can push earlier reminders out of
          // the terminal. Keep the command's output and exit code intact.
          if(summary.sectionRequests?.length)
            console.error('Pending file requests ('+summary.sectionRequests.length+'). Inspect with files pending.');
        }else{
          if(row.kind==='migration')for(const c of summary.compilers){
            const set=c.diagnostics?.locations;
            if(set)c.diagnostics.locations=errorReceipt(db,id,[c.side,'--pass',String(set.pass)]);
          }
          printTicket(db,{...summary,...result});
        }
        return row.code??0;
      }
      const observations=warning?.changes.length??0;
      if(initialPlayerInputs===undefined)initialPlayerInputs=observations;
      if(untilProgress&&observations>initialPlayerInputs){
        printTicket(db,{...summary,waitReason:'player-input-change'},options);
        return 3;
      }
      const repairs=summary.repairs??summary.after?.repairs;
      const repairReason=untilRepair&&repairWaitReason(repairs);
      if(repairReason){
        printTicket(db,{...summary,waitReason:repairReason},{...options,untilErrors:false});
        return 3;
      }
      const preview=summary.errorPreview??summary.after?.errorPreview;
      if(untilErrors&&preview){
        printTicket(db,{...summary,waitReason:'compiler-errors'},{...options,untilErrors:false});
        return 3;
      }
      if(untilRequest&&(summary.sectionRequests?.length||newOverlap)){
        const waitReason=summary.sectionRequests?.length?'section-request':'file-overlap';
        printTicket(db,{...summary,waitReason},options);
        return 3;
      }
      const review=summary.blockingReview;
      const update=review&&JSON.stringify([review.id,review.acknowledged,review.warning,review.hint,review.recovery,review.obstacle,review.listener?.stage]);
      if(throughReview&&review&&update!==reviewNotice)
        console.error('Waiting through review. Do not preempt the holder.',JSON.stringify(review));
      reviewNotice=update;
      const alert=summary.admission?.warning;
      if(alert&&!reported.has(alert)){
        reported.add(alert);
        console.error('Editor queue',id,alert,Math.ceil(summary.admission.remainingMs/1000)+
          's left before dispatch deadline. Check status and the active blocker. Do not duplicate a waiting ticket.');
      }
      if(untilProgress&&(throughReview||summary.blockingState!=='review')){
        if(alert){
          printTicket(db,{...summary,waitReason:alert},options);
          return 3;
        }
        const prep=preparationMilestone(summary.preparation);
        if(initialPrep===undefined)initialPrep=prep;
        else if(JSON.stringify(prep)!==JSON.stringify(initialPrep)){
          printTicket(db,{...summary,waitReason:'preparation-progress',previousPreparation:initialPrep},options);
          return 3;
        }
        const current=testMilestone(summary);
        if(initialProgress===undefined)initialProgress=current;
        else if(current?.seq!==initialProgress?.seq||current?.stage!==initialProgress?.stage||
                current?.step!==initialProgress?.step||current?.completed!==initialProgress?.completed||current?.total!==initialProgress?.total){
          printTicket(db,{...summary,waitReason:'test-progress',previousTestProgress:initialProgress},options);
          return 3;
        }
        const compile=compilationMilestone(summary.compilation??summary.blockingCompilation);
        if(initialCompilation===undefined)initialCompilation=compile;
        else if(JSON.stringify(compile)!==JSON.stringify(initialCompilation)){
          printTicket(db,{...summary,waitReason:'compilation-progress',previousCompilation:initialCompilation},options);
          return 3;
        }
      }
      if(Date.now()>=until||!throughReview&&summary.blockingState==='review'){
        if(summary.blockingState==='review'){
          summary.waitReason='blocking-review';
          summary.continueWaiting=['wait',id,'--through-review',...(untilProgress?['--until-progress']:[]),
            ...(untilErrors?['--until-errors']:[]),...(untilRequest?['--until-request']:[]),...(untilRepair?['--until-repair']:[])];
        }
        printTicket(db,summary,options);
        return 3; // the ticket remains valid, including when the waiting conversation closes
      }
      for(const c of summary.compilers){
        const key='compiler:'+c.side+':'+(c.totals?.passes??0);
        if(!c.diagnostics||reported.has(key))continue;
        reported.add(key);
        console.error('Editor queue',id,c.side,'read-only compiler result',JSON.stringify(c.diagnostics));
      }
      for(const failure of summary.after?.errorPreview?.failures??[]){
        const key='parent-error:'+failure.side+':'+failure.pass;
        if(reported.has(key))continue;
        reported.add(key);
        console.error('Editor queue',summary.after.id,'read-only compiler diagnostics. Prepare offline only.',
          JSON.stringify(failure));
      }
      for(const r of repairs??[]){
        const key=r.pass??r.candidate;
        if((!r.command&&!r.declare)||reported.has(key))continue;
        reported.add(key);
        console.error('Editor queue',summary.after?.repairs?summary.after.id:id,r.declare?'Only declare a directory verified private to this side. No write permission yet.':
          r.recompileCommand?'optional private repair batch, --recompile retires prior tests unless one is explicitly protected with --keep-verify':'optional private repair batch',JSON.stringify(r));
      }
      const credit=summary.admission?.progressMs;
      const activity=summary.compilation??summary.blockingCompilation;
      const native=summary.nativeProgress??summary.blockingNative;
      const live=compilerWait(activity);
      // Print the live memory with the existing 15-second timing update.
      // A changing MiB value alone must not wake or flood a waiting CLI.
      const stableReason=text=>live&&text?.endsWith(live)?text.slice(0,-live.length).trimEnd():text;
      const progress=[row.state,stableReason(summary.reason),credit?'prior-work='+Math.round(credit/1000)+'s through #'+summary.admission.lastProgress:'',
        summary.afterPatch?'patch=#'+summary.afterPatch.seq+' '+(summary.afterPatch.state??'missing'):'',
        summary.blockedBy,holdMessage(summary.blockingHold),
        native&&!summary.testProgress&&!summary.blockingTest&&'operation='+native.status,
        testProgressMessage(summary.seq,summary.testProgress),testProgressMessage(summary.blockedBySeq,summary.blockingTest),
        compilerActivityLabel(summary.blockingCompilation??(live?summary.compilation:undefined)),
        ...summary.compilers.map(c=>
        [c.side,c.phase,c.timing?.cliStatus,c.editorCheck&&'editor='+c.editorCheck,c.timing?.step,c.pid?'pid='+c.pid:'',stableReason(c.reason),
          c.timing?.step&&c.timing.lastUnmet?'last unmet: '+c.timing.lastUnmet:'',
          c.timing?.peerCheck?.step,c.timing?.peerCheck?.step&&c.timing.peerCheck.lastUnmet?
            'last unmet: '+c.timing.peerCheck.lastUnmet:''].filter(Boolean).join(' '))].filter(Boolean).join(' ');
      const now=clockMs();
      const worker=workerLabel(summary.workerObservation);
      const preparing=preparationTiming(summary.preparation);
      if(progress!==last||now>=nextTiming&&(activity||worker!==lastWorker||preparing||native)){
        const times=summary.compilers.filter(c=>c.timing).map(c=>c.side+' '+compilerDurations(c.timing));
        for(const step of summary.blockingCompilation?.steps??[])if(step.postCliElapsedMs!=null)
          times.push(step.side+' after-cli='+(step.postCliElapsedMs/1000).toFixed(1)+'s status-requests='+step.probes);
        if(activity?.freePhysicalMiB!=null)times.push('physical-free='+activity.freePhysicalMiB+'MiB');
        else if(summary.testPhysicalMemory?.low)times.push('low physical memory '+summary.testPhysicalMemory.freeMiB+'MiB');
        if(worker)times.push(worker);
        if(preparing)times.push(preparing);
        if(native)times.push(nativeTiming(native));
        lastWorker=worker;
        const reminder=sectionReminder(summary.sectionRequests);
        if(reminder)times.push(reminder);
        console.error('Editor queue',id,progress.trim(),...times);
        last=progress;
        nextTiming=now+15000;
      }
      await db.pauseWhile(id,row.state,pause);
    }
  }

  function owned(db,mask){
    const {UNITY_QUEUE_TICKET:id,UNITY_QUEUE_PROOF:token}=process.env;
    if(!id||!token||!db.owns(id,token,mask))throw Error('Missing, expired or insufficient Editor ownership.');
  }

  // Existing script names remain the front door. The worker and its own nested
  // scripts inherit a live ticket, never a global "skip queue" switch.
  async function queueEntry(kind,args=process.argv.slice(2)){
    const db=new Queue();
    let retained=false;
    try{
      if(process.env.UNITY_QUEUE_TICKET){
        const spec=dispatchSpec(kind,args);
        owned(db,spec.mask);
        const {UNITY_QUEUE_TICKET:id,UNITY_QUEUE_PROOF:token,UNITY_QUEUE_TEST_INPUTS:guard}=process.env;
        const rule=actions[kind]?.listenerHandoff;
        const listener=rule&&guard&&borrowedListener(rule,{spec,roots,masks,entry:JSON.parse(guard),
          inspectEditors,pause,note:message=>{
            if(message)console.error(message);
            // Only the direct script's dedicated diagnostic connection can
            // publish a wait reason. It must never be required for correctness.
            try{if(retained&&db.db.isOpen&&db.owns(id,token,spec.mask))db.note(id,message);}
            catch{/* A busy diagnostics database drops this notice. */}
          }});
        bindTestListener(id,listener);
        if(spec.test&&!spec.casePlan)retained=startRunnerHeartbeat(db,id,token);
        return;
      }
      const id=await enqueue(db,kind,args);
      process.exitCode=await wait(db,id,waitSeconds,{raw:true});
    }finally{if(!retained)db.close();}
    process.exit(process.exitCode);
  }

  const fileViews={snapshot:read=>Queue.snapshot(read,db=>inspectFileOwners(db,owner,'snapshot'))};
  async function main([action,id,...args],store){
    if(action==='selections'){
      if(id!==undefined)throw Error('Use selections for your active test selections.');
      const read=db=>db.selections?.overview()??[];
      print(store?read(store):Queue.snapshot(read));
      return 0;
    }
    if(action==='list'){
      if(id!==undefined)throw Error('Use list for active tickets or status <id> for one ticket.');
      // A read-only poll can outlast any worker. No reap, creation of an
      // absent database, compiler payloads or reminder on a second stream.
      const read=db=>{
        const rows=db.list(true),projection=db.admissionView();
        const notices=new Map(),now=Date.now(),alerts=admissionAlerts(db,now);
        for(const row of rows)if(row.state==='review')notices.set(row.id,reviewSummary(db,row,roles,now));
        const progress=rows.some(row=>row.state==='running')?testProgressSnapshot(db):new Map();
        const physical=progress.size?testPhysicalReading():undefined;
        return rows.map(row=>{
          const {id,seq,kind,state,mask,owner:who,sectionRequests,fileOverlaps}=row;
          const test=progress.has(id);
          const steps=!test&&['running','finishing'].includes(state)?db.compilerSteps(id):[];
          const compilation=compilerActivity(seq,steps);
          const preparation=row.requested==='preparing'?preparationView(db,row,actions,masks):undefined;
          const admissionCheck=projection.latest.get(id);
          const storageWait=state==='waiting'&&/^(Checking storage outside|Waiting for log reserve)/.test(row.reason);
          const blocking=!storageWait&&['waiting','queued'].includes(state)&&!row.requested?projection.blocker(row):undefined;
          return {id,seq,kind,state,editors:state==='processing'?'none':scopeName(mask),mine:who===owner,sectionRequests,fileOverlaps,
            ...(who===owner&&kind==='script'&&db.selections?.related(id)),
            resultProcessing:state==='processing'?resultProgress(db,id,scopeName):undefined,
            pendingSections:row.pendingSections,admissionCheck,blockedBySeq:blocking?.seq,
            review:notices.get(id),blockingReview:notices.get(blocking?.id),admission:alerts.get(id),
            gpuDeviceLoss:test?runningDeviceLoss(db,row,roles):undefined,
            lastCheckReason:!admissionCheck&&playSource(row.reason)?row.reason:undefined,
            preparation:preparationMilestone(preparation,true)??undefined,withdrawTest:db.withdrawCommand(row),
            playerAdmission:db.playerAdmission(id),
            nativeProgress:nativeProgress(db,row,progress.get(id)),
            testProgress:progress.get(id),testPhysicalMemory:test?physical:undefined,compilation,
            openProgress:openProgress(row)??openProgress(blocking),
            reason:compilerWait(compilation)||preparationLabel(preparation)||(storageWait||state==='processing')&&row.reason||
              (blocking?blockerReason(blocking):openProgress(row)||
                state==='waiting'&&admissionCheck?.closedBy&&admissionCheck.reason===row.reason?row.reason:undefined),
            workerObservation:test||compilation?workerObservation(row,steps,test?physical?.freeMiB:compilation.freePhysicalMiB,alive):undefined,
            entryGuard:['queued','waiting'].includes(state)?db.entryGuard(id):undefined};
        });
      };
      print(store?read(store):Queue.snapshot(read));
      return 0;
    }
    if(!action||action==='help'){
      console.log('Scopes: '+Object.keys(masks).join(', ')+' (default '+defaultScope+')\n'+
        'run|submit compile [scope] [--isolated] | probe [scope] | [verify <scope>] script <Tools file> [args...] '+Object.keys(actions).filter(k=>k!=='script').join(' ')+'\n'+
        'During your final compile or listener restoration, queue distinct tests separately. Each keeps its own position and checks.\n'+
        'selections (your active atomic test selections, including deferred and paused requests)\n'+
        'inspect-inputs <own ticket> (read-only pre-dispatch protection and section comparison)\n'+
        'review-inputs <own ticket> <observed digest> --verified (protected changes or listener replacement, inspect inputReview first)\n'+
        'review-entry <own ticket> <queued SHA256> <observed SHA256> --verified (inspect status first, keep position, then wait)\n'+
        'link-cases <own failed ticket> <role> <Assets/file.cs> <current owner> <cases...> --verified | link-cases <id> --remove <cases...> --verified\n'+
        'cases <own ticket id> [--load [reported keys...] | --wait-report <role> <run subfolder> <case>] | run|submit verify <scope> --retry-cases <own failed id> script <file> [setup...] <retryKeys...> (same load only)\n'+
        'run|submit verify <scope> --unless-repeat <failed sequence> <registered Play test> (skip only on identical confirmed load)\n'+
        'run|submit verify <scope> --after-patch <own patch id> <test> (require publication and unchanged patched files, compile all patched roles)\n'+
        'run|submit verify <scope> --after <finish id> <test> (exact active finish required, otherwise no submission)\n'+
        '--queue-exact after <scope> keeps a known dirty request for recheck only. No rebuild.\n'+
        'After finish succeeds, ordinary submit script can prepare current inputs. verify adds explicit compilation.\n'+
        'run|submit verify <scope> --follow-latest <finish id> [--require-all] <test> (JSON array on stdin: side/path with optional sha256 and reviewLines, or absent. Extra hashOnly assets require sha256 or absent)\n'+
        'finish <held id> compile --submit-verify <scope> [--follow-latest [--require-all]] <test> (returns verification ticket immediately, manifest on stdin for --follow-latest)\n'+
        'finish <held id> compile --submit-verify auto [--follow-latest] <paired test> (reuse only the verified restored listener with exact inputs)\n'+
        'plan verify <scope> --follow-latest <finish id> [--accept-listener latest] <test> (preview exact roles and earlier writers without reading a manifest)\n'+
        'With --follow-latest and protected sources on both Editors, add --accept-listener <migration seq|latest> before the test.\n'+
        'latest pins the last intervening listener writer at submission, including a paired exclusive update. With no intervening writer the original listener stays exact.\n'+
        'accept-listener <own queued verification id> <migration seq|latest> (same choice in place before admission, no change to order or protected files)\n'+
        'plan inputs <scope> (read-only current source writers, no Editor or disk revision check)\n'+
        'plan automation <tool> <JSON> [seconds] [receipt] (pending writers and registered storage estimate)\n'+
        'run|submit [--allow-pending-writers] automation <tool> <JSON> [seconds] [receipt] (default declines pending source writers)\n'+
        'verify <scope> [--wait-for-edit] [--fresh] [--include-idle-peer] ... (include the paired Edit peer, preserve an idle listener)\n'+
        'plan [verify <scope>] <test action> [args...] (offline, includes registered scripts, no ticket)\n'+
        'files retained [scope] [--tag <task>] (review releaseGroups) | files release-clean <scope> --tag <task> <digest> --verified (only your confirmed clean set)\n'+
        'publish status | scan|begin [scope] [--module <path>] [--paths <role-to-paths JSON | ->] | check <id> | verify <id> <review> | release <id> | recover <id> <owner> --verified [--accept-index <handoff>]\n'+
        '  Pass --paths - on scan and begin to preserve unrelated staged work. Pipe {"project":["Assets/Path.cs"]} with the actual roles.\n'+
        '  publish commit <id> <review> --message <role> <message> ... <same check options> only commits the declared and reviewed blobs, with hooks. Verify before push.\n'+
        '  check/verify options: [--core <role> | --pin <commit> [--consumer <role> <path> | --no-consumer <role>]...] [--separate <section id>]... [--reviewed-shared]\n'+
        '  For multiple staged edits to one document, inspect documentReview. Append --doc-review <digest> to check only after reviewing all hunks.\n'+
        '  Declare changed consumers that remain after the commit. Omit deleted paths and use the new path for a rename.\n'+
        'reviews | reviews watch <id>|--mine [seconds] (read-only, --mine watches all your tickets and incoming file requests) | reviews ack <id> (owner response, no release)\n'+
        'memory status | enable | disable (local group only, idle Windows worker working sets)\n'+
        'plan-offline <active> <remaining> <worker MiB> (read-only, no reservation)\n'+
        'holds (read-only, writers, anonymous test progress and direct waiters) | progress <held id> preparing|editing|reviewing [done total] (owner only, no extension)\n'+
        'errors <id> [<role> [--pass N] [--offset N] [--limit 1..512]] (read-only, owner only)\n'+
        'downstream <own migration id> <role> [--roslyn] (current official failure, offline advice only)\n'+
        'notices --tests [scope] (case failures and repeated Editor exceptions) | stack <own ticket id> <role>\n'+
        'notices --burst [scope] (last observed Burst failures and possible file contacts)\n'+
        'notices [scope] (read-only C# failures) | files written <held id> <scope> [--independent] <Assets/file.cs...|->\n'+
        'files [check|claim|share|release <scope> [--tag <task>] <file...|->] (advisory, 24h, use - for JSON paths)\n'+
        'Docs/, Tools/ and root documents: edit directly without tickets, claims or approvals. Review your own Git hunks before staging.\n'+
        'files pending | files overlaps | files watch [seconds] (read-only incoming requests and shared registrations)\n'+
        'files request-release <role> <file> <stamp from files check> --tag <task> (local inbox only, no approval or release)\n'+
        'files wait --section <id...> [--seconds 0..86400] (read-only, inspect your proposal or wait for a change)\n'+
        'files wait <role> --request <release id> <file> (read-only, acknowledgement, closure or release)\n'+
        'files wait <scope> [--seconds 0..86400] [--or-commit] [--on-ack] <file...|-> (read-only, first file without other owners across selected roles, optional local blob or acknowledgement)\n'+
        'files ack <pending id> <stamp> --until "one short condition" (keep pending, no approval or release)\n'+
        'files close <section id> [--reason "short reason"] | files closed [section id] (private to requester, one line, up to 120 characters)\n'+
        'files impact <role> <Tools/file...> (read-only script dependencies before saving, no Git or Editor calls)\n'+
        'files guard-entry <role> <Tools/script.mjs|ps1> <SHA256> [wait seconds] | files release-entry <own guard id> (60s, pauses only admissions using this entry)\n'+
        'files plan <role> <Tools/file> <lines> --tag <task> | files plan <role> <Tools/file> --clear (optional, one hour, inspect with files check)\n'+
        'files claim <role|both> --tag <task> --lines <selection> <file> [--existing] (two matching tracked files for both, awaits owners)\n'+
        'files lines <role|both> <file> <lines,after:N+K,after:M-K> [--existing] | files propose <role|both> <file> <lines> --tag <task> [--existing] | files accept <section id> [paired id] | files review|callers|separate <section id> | files recheck [--close-released] <section ids...> | files handoff <accepted id> [peer id] | files adopt <accepted or reviewed id> <preview hash> --verified\n'+
        'Select replacements 12,20-22 or anchored whole-line edits after:12+2,after:90-3 (insert 2, delete 3).\n'+
        'begin both --migration [--idle-listener <role> Assets/...unity] [--repair-root <role> Assets/<private sources>] [--wait]\n'+
        'handoff park <held migration> --verified (owner only, after settled pass)\n'+
        'handoff plan|accept <ticket> <original thread UUID> <tag|--ticket-only> [<review> --verified] (in successor, after confirmed transfer)\n'+
        'resume-migration <review id> --verified [--reborrow-idle] (owner only, reborrow only after an interrupted initial preflight)\n'+
        'source-only <pending edit id> <held migration id> --verified [--files <Assets/file...>] (exchange your edit for independent inputs)\n'+
        'resolve <id> --verified --player-receipt <absolute private receipt> (exited Editor, confirmed original job only)\n'+
        'finish <id> --closed <role> (single exclusive edit after confirmed shutdown, no compile) | resolve <id> --verified --closed-edit <role> (stopped release review only)\n'+
        'resolve <id> --verified [--closed [role] | --reopened <role> | --stable-peer <role> | --idle-peer <role> | --restored-edit <role>] (partial recovery only for your exited test, no replay)\n'+
        'recover-listener <review id> [--peer <original PID> Assets/...unity] --verified (owner only, failed idle startup)\n'+
        'finish <migration id> compile --until-repair | repair-root <id> <candidate> <role> Assets/<private directory> (only for needs-root on this pass)\n'+
        'repair <migration id> <open pass> [--recompile [--keep-verify <queued test id>]] (private C# JSON on stdin, keep one protected test only on a single-side repair)\n'+
        'plan patch [scope] [--independent] | plan begin <scope> --exclusive|--migration [options] --wait (local listener history only)\n'+
        '[plan] replace <own pending write id> patch <scope> [--independent] | begin <scope> --exclusive|--migration [options] --wait (new FIFO position)\n'+
        'run|submit patch <role> --after-section <reviewed id> --lines <selection> (one file, original owner after the first separate commit)\n'+
        'run|submit patch [scope] [--independent] (UTF-8 JSON side/path/find/replace, existing sources and import-only text assets with sole file claims)\n'+
        'begin [scope] --files <Assets/file...> (parallel edits of claimed existing inputs, including Unity YAML, UI, data and art, no .meta or Editor operations)\n'+
        'begin both --exclusive --idle-listener <role> <saved scene> [--wait] (paired migration ticket, finish <id> compile)\n'+
        'begin [scope] [--exclusive [--wait] [--isolated] | --migration [--wait]] | take <id> | checkpoint <id> [--until-request] [--until-errors] | finish <id> [compile [--until-request] [--until-errors] [--until-repair]] | refresh [scope] | manual [scope] | list | status [id|--recent] | wait <id> [seconds] [--through-review] [--until-request] [--until-errors] [--until-repair] [--until-progress] | withdraw-test <id> | cancel <id> | cancel-native <own running test id> <current operation id> | recover-write <id> <owner> <interrupted-at seconds> --verified');
      return 0;
    }
    if(action==='admit-offline'){
      if(args.length!==2)throw Error('Use admit-offline <active> <remaining> <worker MiB>.');
      const parent=process.env.UNITY_QUEUE_PREPARING_TEST==='1'&&!process.env.UNITY_QUEUE_TICKET?
        process.env.UNITY_QUEUE_PREPARATION_ID:undefined;
      const request=[Number(id),Number(args[0]),Number(args[1])];
      if(request[0]>0){
        const read=db=>db.offlineDecline(...request,parent);
        const refused=store?read(store):Queue.snapshot(read);
        if(refused?.grant===0){print(refused);return 0;}
      }
      const db=store??new Queue();
      try{print(db.admitOffline(...request,undefined,parent));}
      finally{if(!store)db.close();}
      return 0;
    }
    if(action==='plan-offline'){
      if(args.length!==2)throw Error('Use plan-offline <active> <remaining> <worker MiB>.');
      const query=db=>db.offlineBudget(Number(id),Number(args[0]),Number(args[1]));
      const result=store?query(store):Queue.snapshot(query);
      if(Array.isArray(result))throw Error('No local queue database for this preview.');
      const {grant,...budget}=result;
      print({preview:true,wouldGrant:grant,...budget});
      return 0;
    }
    if(action==='memory'&&(!id||id==='status')&&!args.length){
      const result=store?memory.status(store):Queue.snapshot(memory.status);
      print(Array.isArray(result)?{enabled:false}:result);
      return 0;
    }
    if(action==='plan'){
      if(id==='inputs'){
        if(args.length!==1||!Object.hasOwn(masks,args[0]))throw Error('Use plan inputs <scope>.');
        const mask=masks[args[0]],read=db=>db.sourceWriters(mask);
        const writers=(store?read(store):Queue.snapshot(read)).map(({seq,kind,mask})=>({seq,kind,editors:scopeName(mask)}));
        print({kind:'inputs',editors:scopeName(mask),writers});
        return 0;
      }
      if(id==='begin'||id==='replace'){
        const previous=id==='replace'?args.shift():undefined;
        if(id==='replace'&&!previous)throw Error('Use plan replace <own id> <write request>.');
        const request=queuedWrite(id==='begin'?[id,...args]:args);
        const spec=dispatchSpec(request.kind,request.args);
        const read=db=>writePlan(db,spec,previous);
        const result=store?read(store):Queue.snapshot(read);
        if(previous&&Array.isArray(result))throw Error('No local queue for this exchange.');
        print(Array.isArray(result)?writePlan(null,spec):result);
        return 0;
      }
      const spec=describe(id,args);
      if(spec.kind==='patch'){
        const query=db=>patchHints(db,spec.mask);
        const listeners=store?query(store):Queue.snapshot(query);
        print({kind:'patch',editors:scopeName(spec.mask),independent:spec.independent,afterSection:spec.afterSection,requiresEditMode:true,patchListeners:listeners??[]});
        return 0;
      }
      if(spec.kind==='automation'){
        const read=db=>db.sourceWriters(spec.mask);
        const writers=(store?read(store):Queue.snapshot(read)).map(({seq,kind,mask})=>({seq,kind,editors:scopeName(mask)}));
        const storage=storageCheck(submissionWork(spec,actions[spec.kind]),checkStorage);
        print({kind:spec.kind,editors:scopeName(spec.mask),writers,storage,
          conflicts:[...(writers.length?['version']:[]),...(storage?.ready===false?['storage']:[])]});
        return 0;
      }
      if(!spec.test)throw Error('Use plan [verify <scope>] script <Tools file> [args...] or a registered test.');
      const query=db=>playRisks(db,roles,masks,spec.playMask,null,null,Date.now(),spec.allowHost?spec.mask:0);
      const prior=db=>retryScope(db,spec,binding);
      const retry=spec.retryCases?(store?prior(store):Queue.snapshot(prior)):undefined;
      if(spec.retryCases&&!retry?.keys)throw Error('Missing original case ticket.');
      const inspect=db=>{
        const latest=spec.latest??spec.afterFinish??(spec.build&&!spec.afterPatch&&db.verificationParent(spec.mask)?.id);
        const link=latest?db.previewVerification({...spec,latest}):undefined;
        return {risk:spec.playMask&&query(db),link,listeners:inspectHost?listenerHints(db,spec,roles,preflightListeners):[]};
      };
      const {risk,link,listeners=[]}=store?inspect(store):Queue.snapshot(inspect);
      const followLatest=spec.latest?followSummary(verificationInfo(link),{plan:spec}):undefined;
      const storage=storageCheck(submissionWork(spec,actions[spec.kind]),checkStorage);
      const conflicts=finishConflicts(spec,spec.latest?link:link&&{...link,allowed:0},roles);
      if(storage?.ready===false)conflicts.push({kind:'storage',reason:storage.reason});
      const preflight={storage,conflicts,listenerHints:listeners,waitForEdit:!!spec.waitForEdit};
      print({kind:spec.kind,editors:scopeName(spec.mask),preflight,followLatest,play:scopeName(spec.playMask),playRisks:risk?.length?risk:undefined,
        caseRetry:retry,afterPatch:spec.afterPatch,acceptListener:spec.acceptListener,unlessRepeat:spec.unlessRepeat,
        compile:spec.autoListener?'auto':scopeName(spec.build)??'idle selected Editors',
        ...(spec.includeIdlePeer?{compileIfEditing:scopeName(spec.mask&~spec.build)}:{}),
        ...(spec.autoListener?{requiresPairedFinish:true}:{}),
        listenerCandidates:roles.filter(role=>inspectHost&&spec.allowHost&&(masks[role]&spec.mask&~(spec.autoListener?0:spec.build??0))),
        releasable:spec.release,watch:spec.watch});
      return 0;
    }
    if(action==='inspect-inputs'){
      if(!id||args.length)throw Error('Use inspect-inputs <own ticket>.');
      print(inspectInputs(store,id));
      return 0;
    }
    if(action==='files'&&id==='wait'){
      const report=await waitForFiles(store??fileViews,roots,owner,args);
      print(report);
      return report.waitReason==='unclaimed'?0:3;
    }
    if(action==='files'&&id==='impact'){
      const [side,...files]=args;
      if(!Object.hasOwn(roots,side)||!files.length||files.some(file=>!/^Tools\//i.test(file)||/\.meta$/i.test(file)))
        throw Error('Use files impact <role> <Tools/file...>.');
      const targets=pathsFor(files).map(file=>directEdit(roots,side,file));
      print({checked:targets.map(t=>t.path),side,toolActivity:[],...toolActivity(store??Queue,roots,owner,targets,Date.now())});
      return 0;
    }
    if(action==='files'&&id==='retained'){
      const [scope=defaultScope,...options]=args[0]==='--tag'?[defaultScope,...args]:args;
      if(!Object.hasOwn(masks,scope)||options.length&&(options.length!==2||options[0]!=='--tag'))
        throw Error('Use files retained [scope] [--tag <task>].');
      const tag=options[1];
      if(options.length)checkTaskTag(tag);
      const sides=roles.filter(role=>masks[role]&masks[scope]);
      const claimReview=await retainedClaims(store??fileViews,roots,owner,sides,undefined,tag);
      printCoordination(store??fileViews,{owner,scope,tag,claimReview},[]);
      return 0;
    }
    if(action==='files'&&id==='close'&&args.length<=2&&args.at(-1)==='--help'){
      print({usage:'files close <section id> [--reason "one short line"]',maxCharacters:120,
        recipient:'Only the original requester can read the optional note with files closed [section id].',
        pending:'Use files ack to keep a request open while coordinating a handoff.'});
      return 0;
    }
    if(action==='files'&&id==='closed'){
      if(args.length>1||args.length&&!/^[a-f0-9-]{36}$/.test(args[0]))throw Error('Use files closed [section id].');
      const read=db=>closedSections(db,owner,Date.now(),undefined,args[0]);
      print(store?read(store):Queue.snapshot(read));
      return 0;
    }
    if(action==='files'&&id==='overlaps'){
      if(args.length)throw Error('Use files overlaps.');
      const read=db=>fileOverlaps(db,owner,roles,true)?.files??[];
      print(store?read(store):fileViews.snapshot(read));
      return 0;
    }
    if(action==='files'&&id==='pending'){
      if(args.length)throw Error('Use files pending.');
      const read=db=>pendingSections(db,owner,roles,Date.now(),true)??[];
      print(store?read(store):fileViews.snapshot(read));
      return 0;
    }
    // Old callers may still try to reserve a document. Answer simple
    // direct requests even when the queue database is busy or absent.
    if(action==='files'&&['claim','share','propose'].includes(id)){
      const section=id==='propose'||id==='claim'&&args[3]==='--lines';
      const paths=section?[args[id==='propose'?1:5]]:args.slice(args[1]==='--tag'?3:1);
      if(paths.length&&paths.every(directPath)){
        print(await (section?sectionCommand:fileCommand)(null,roots,owner,[id,...args]));
        return 0;
      }
    }
    if(action==='files'&&id==='callers'){
      if(args.length!==1)throw Error('Use files callers <section id>.');
      print(await callerPreview(store??fileViews,roots,owner,args[0]));
      return 0;
    }
    if(action==='files'&&id==='lines'){
      const preview=await sectionPreview(store??fileViews,roots,owner,args);
      printCoordination(store??fileViews,preview,preview.sides??[preview]);
      return 0;
    }
    if(action==='handoff'&&id==='plan'){
      const read=db=>handoff(db,roles,[id,...args]);
      const plan=store?read(store):Queue.snapshot(read);
      if(Array.isArray(plan))throw Error('No queue history.');
      print(plan);
      return 0;
    }
    if(action==='downstream'){
      const [side,option]=args;
      if(!id||!Object.hasOwn(roots,side)||args.length>2||option!=null&&option!=='--roslyn'||
         process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
        throw Error('Use downstream <own migration id> <role> [--roslyn] outside a worker.');
      // Never hold a database snapshot open during graph discovery or analysis.
      const {advisorySource,downstream}=await import('./downstream.mjs');
      const read=db=>advisorySource(db,id,side);
      print(await downstream(roots[side],id,side,!!option,()=>store?read(store):Queue.snapshot(read)));
      return 0;
    }
    if(action==='errors'){
      const read=db=>errorReceipt(db,id,args);
      const result=store?read(store):Queue.snapshot(read);
      if(Array.isArray(result))throw Error('No recorded queue history.');
      if(result.current&&result.available&&['held','finishing'].includes(result.state)&&['checkpoint','final'].includes(result.stage))
        result.downstreamCommand='downstream '+id+' '+result.side;
      print(result);
      return 0;
    }
    if(action==='stack'){
      const [side]=args;
      if(!id||args.length!==1||!Object.hasOwn(roots,side))throw Error('Use stack <own ticket id> <role>.');
      const query=db=>{
        db.mine(id);
        return exceptions(db,id)?.find(r=>r.side===side);
      };
      const report=store?query(store):Queue.snapshot(query);
      if(!report?.sha256)throw Error('No verified repeated exception or unhandled IL failure on this ticket and side.');
      print({side,count:report.count,stack:redact(firstStack(roots[side],report))});
      return 0;
    }
    if(action==='cases'){
      if(id&&args[0]==='--wait-report'){
        const query=db=>caseWaitSource(db,id,binding,roots,masks,args.slice(1));
        const source=store?query(store):Queue.snapshot(query);
        if(!source?.seq)throw Error('Missing original case ticket.');
        print(caseWaitReport(source));
        return 0;
      }
      if(!id||args.length&&args[0]!=='--load')
        throw Error('Use cases <own ticket id> [--load [reported keys...] | --wait-report <role> <run subfolder> <case>].');
      const query=db=>{
        const view=caseReview(db,id,binding,true);
        const entry=db.testEntry(id);
        view.loadId=loadId(entry?.signature);
        if(entry?.testEnvironment)view.testEnvironment=entry.testEnvironment;
        if(args.length)view.load=caseLoad(db,id,binding,args.slice(1),scopeName,verificationInfo,view.partial);
        return view;
      };
      return printProgress(store,query,'Missing original case ticket.');
    }
    if(action==='notices'&&id==='--burst'){
      const scope=args[0]??defaultScope;
      if(args.length>1||!Object.hasOwn(masks,scope))throw Error('Use notices --burst [scope].');
      return printProgress(store,db=>burstInbox(db,masks[scope])??[]);
    }
    if(action==='notices'&&id==='--tests'){
      const scope=args[0]??defaultScope;
      if(args.length>1||!Object.hasOwn(masks,scope))throw Error('Use notices --tests [scope].');
      return printProgress(store,db=>testNotices(db,roles.filter(r=>masks[r]&masks[scope]),owner));
    }
    if(action==='notices'){
      if(args.length||!Object.hasOwn(masks,id??defaultScope))throw Error('Use notices [scope].');
      print(Queue.snapshot(db=>notices(db,masks[id??defaultScope])??[]));
      return 0;
    }
    if((action==='reviews'||action==='files')&&id==='watch'){
      const files=action==='files';
      const ticket=files?undefined:args[0];
      const seconds=args[files?0:1]??'3600';
      if((!files&&!ticket)||args.length>(files?1:2)||!/^\d+$/.test(seconds)||Number(seconds)>86400)
        throw Error(files?'Use files watch [seconds in 0..86400].':'Use reviews watch <own ticket>|--mine [seconds in 0..86400].');
      const until=clockMs()+Number(seconds)*1000;
      let previousLinks,lastOverlap;
      const live=n=>['first-exception','exception','fatal-exception','request-wait'].includes(n.kind);
      const issueReason=issues=>issues.some(n=>n.kind!=='request-wait')?'source-exception':'request-wait';
      for(;;){
        const read=db=>{
          if(files||ticket==='--mine'){
            const view=files?watchFiles(db,roles,owner):watchMine(db,roles,owner);
            if(files&&view.waitReason==='idle')return view;
            const inbox=testInbox(db)?.filter(n=>n.mine||n.writeReceipt?.recordedByMe||
              !files&&n.ranByMe&&n.state==='running'&&live(n))??[];
            const issues=files?[]:inbox.filter(n=>n.state==='running'&&live(n));
            const linked=inbox.filter(n=>['case','paired-job-rejection','fatal-exception','request-wait'].includes(n.kind)&&!issues.includes(n));
            const burst=burstInbox(db)?.filter(n=>n.mine)??[];
            if(burst.length)view.burstNotices=burst;
            const keys=linked.map(n=>JSON.stringify([n.seq,n.kind,n.key,n.linkedAt,n.side,n.firstException?.observed?.at]));
            // Existing contacts remain visible but must not wake every new wait.
            const fresh=previousLinks&&linked.find((_,i)=>!previousLinks.has(keys[i]));
            const burstKeys=burst.map(n=>'burst/'+n.seq+'/'+n.side+'/'+n.observed);
            const newBurst=previousLinks&&burstKeys.some(key=>!previousLinks.has(key));
            previousLinks=new Set([...keys,...burstKeys]);
            if(!view.waitReason&&newBurst)view.waitReason='burst-compile';
            if(issues.length||linked.length)view.testNotices=[...issues,...linked];
            if((!view.waitReason||view.waitReason==='idle')&&(issues.length||fresh))
              view.waitReason=issues.length?issueReason(issues):fresh.kind==='request-wait'?'request-wait':'case-contact';
            return view;
          }
          const row=db.mine(ticket);
          const sectionRequests=requestsForMe(db);
          const entryReview=row.requested==='entry-review'&&!terminal(row.state)?db.entryReview(ticket):undefined;
          const inputReview=row.requested==='input-review'&&!terminal(row.state)?db.inputReview(ticket):undefined;
          const issues=row.state==='running'?testInbox(db)?.filter(n=>n.seq===row.seq&&live(n)):undefined;
          const gpuDeviceLoss=runningDeviceLoss(db,row,roles);
          const waitReason=entryReview?'entry-review':inputReview?'input-review':row.state==='ready'?'ready':
            gpuDeviceLoss?'gpu-device-lost':
            issues?.length?issueReason(issues):
            sectionRequests&&!terminal(row.state)&&row.state!=='review'?'section-request':undefined;
          const failure=row.state==='stale'&&finishFailure(db,row,roles,owner,db.verification(ticket));
          return {id:ticket,seq:row.seq,state:row.state,entryReview,inputReview,gpuDeviceLoss,review:reviewView(db,row,roles,owner),
            testNotices:issues?.length?issues:undefined,after:failure?{listenerFailure:failure}:undefined,
            expiresAt:row.state==='ready'?Number(row.requested):undefined,sectionRequests,waitReason};
        };
        const poll=db=>{
          const view=read(db);
          const shared=overlapsForMe(db);
          if(shared)view.fileOverlaps=shared;
          if(!view.waitReason&&!view.review&&!terminal(view.state)&&shared&&lastOverlap!==undefined&&lastOverlap!==shared.version)
            view.waitReason='file-overlap';
          return view;
        };
        const current=store?poll(store):fileViews.snapshot(poll);
        if(Array.isArray(current)){
          if(files){print({waitReason:'idle',sectionRequests:[]});return 0;}
          if(ticket==='--mine'){print({waitReason:'idle',tickets:[]});return 0;}
          throw Error('No recorded queue history.');
        }
        if(lastOverlap===undefined)warnOverlaps(current.fileOverlaps);
        lastOverlap=current.fileOverlaps?.version??null;
        if(current.waitReason){print(current);return current.waitReason==='idle'?0:3;}
        if(current.review||terminal(current.state)){print(current);return current.review?3:0;}
        const ms=until-clockMs();
        if(ms<=0){print(files||ticket==='--mine'?{...current,waitReason:'timeout'}:current);return 3;}
        await pause(Math.min(ms,1000));
      }
    }
    if(action==='reviews'&&id!=='ack'){
      if(id!==undefined)throw Error('Use reviews or reviews ack <ticket>.');
      return printProgress(store,db=>reviews(db,roles,scopeName,owner));
    }
    if(action==='holds'){
      if(id!==undefined)throw Error('Use holds to inspect open edit batches, active tests and their direct waiters.');
      return printProgress(store,db=>holdSnapshot(db,scopeName));
    }
    if(action==='publish'&&id==='scan'){
      const result=await scanPublication(roots,args,undefined,plan=>store?
        publicationOrder(store,owner,plan):fileViews.snapshot(db=>publicationOrder(db,owner,plan)));
      if(result.advice)console.error(result.advice);
      printCoordination(store??fileViews,result);
      return result.conflicts.length?3:0;
    }
    const db=store??new Queue();
    try{
      if(!store&&(action==='files'&&!['guard-entry','release-entry'].includes(id)||action==='publish'||
          (action==='run'||action==='submit')&&id==='patch')){
        const viewing=action==='files'&&(!id||id==='list'||id==='check');
        const retired=inspectFileOwners(db,owner,viewing);
        if(viewing&&retired.length)db.retiredOwners=new Map(retired.map(item=>[item.owner,item.state]));
      }
      if(action==='_preparation'){
        const parent=process.env.UNITY_QUEUE_PREPARATION_ID;
        if(!parent||process.env.UNITY_QUEUE_PREPARING_TEST!=='1'||process.env.UNITY_QUEUE_TICKET)
          throw Error('Report preparation only from the independent builder.');
        const prior=db.activePreparation(parent);
        if(!preparationProgress(db,parent,id,...args))return 3;
        // Start at most one timer when an offline shard count first
        // arrives or another test joins the same build. No Editor lease.
        if(!store&&prior&&((id==='building'||id==='building-changed')&&args.length>=3&&prior.total==null||
          id==='waiting'&&prior.phase!=='waiting')){
          try{await memory.arm(db);}
          catch{console.error('Idle memory watcher unavailable. See memory status.');}
        }
        return 0;
      }
      if(action==='memory'||action==='_memory'){
        if(args.length||process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
          throw Error('Manage idle memory outside Editor jobs.');
        if(action==='_memory')await memory.watch(db,id);
        else print(await memory.configure(db,id));
        return 0;
      }
      if(action==='reviews'){
        if(args.length!==1)throw Error('Use reviews ack <ticket>.');
        print(acknowledge(db,args[0],owner));
        return 0;
      }
      if(['status','begin','submit','run','files','publish','wait','finish','checkpoint'].includes(action)){
        for(const item of db.sql("SELECT id FROM jobs WHERE owner=? AND state='review'").all(owner)){
          const view=reviewView(db,db.read(item.id),roles,owner);
          if(view&&view.warning!=='review-acknowledged')
            console.error('Your ticket needs review. Check reviews and files before starting more work.',JSON.stringify(view));
        }
      }
      if(action==='handoff'){
        print(id==='park'?parkForTransfer(db,args[0],roles,args.slice(1)):handoff(db,roles,[id,...args]));
        return 0;
      }
      if(['progress','submit','begin','finish','checkpoint','take'].includes(action)||
         action==='files'&&['guard-entry','release-entry'].includes(id)){
        const requests=requestsForMe(db);
        if(requests)console.error('Incoming file requests. Inspect with files pending.',JSON.stringify(requests));
        if(action!=='files')warnOverlaps(overlapsForMe(db));
      }
      if(action==='progress'){
        if(process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
          throw Error('Report edit progress from the holding conversation.');
        reportProgress(db,owner,id,args);
        print(heldView(db,id)??{id,state:db.read(id).state});
        return 0;
      }
      if(action==='publish'){
        const result=await publicationCommand(db,roots,owner,id?[id,...args]:[]);
        if(result.advice)console.error(result.advice);
        const docs=result.conflicts?.find(c=>c.reason==='review-document-hunks'||c.reason==='document-review-changed');
        if(docs)console.error(docs.reason,docs.advice);
        if(result.retry?.[0]==='publish'){
          for(const c of result.conflicts)if(c.publish)
            console.error(c.firstCommitted?'Owner-only change already committed at the reserved base.':'Owner-only first change matches.',
              c.publish.join(' '));
          console.error('Review the shared hunks and use retry for the complete argument list. No new files review needed.');
        }
        printCoordination(db,result,id==='release'?[]:undefined);
        return result.conflicts?.length?3:0;
      }
      if(action==='recover-listener'||action==='resume-migration'){
        const token=randomBytes(32).toString('hex');
        const recovery=action==='resume-migration'?reserveResume(db,id,token,args,roles,inspectHost):
          reserveRecovery(db,id,token,args,roles,inspectFailedHost);
        await launchWorker(db,id,token,JSON.stringify({kind:action,recovery}),null,undefined,true);
        return await wait(db,id,waitSeconds);
      }
      if(action==='files'){
        // This is independent of job ownership, including reap and recovery.
        if(id==='guard-entry'){
          const [side,file,...options]=args;
          if(!Object.hasOwn(roots,side)||!/^Tools\/.+\.(mjs|ps1)$/i.test(file))
            throw Error('Use files guard-entry <role> <Tools/script.mjs|ps1> <SHA256> [wait seconds].');
          const target=directEdit(roots,side,pathsFor([file])[0]);
          const result=await guardEntry(db,roots,owner,target,options,pause);
          print(result);
          return result.granted?0:3;
        }
        if(id==='release-entry'){
          const result=releaseEntry(db,owner,args);
          print(result);
          return result.released?0:3;
        }
        if(['propose','ack','accept','review','separate','close','recheck','handoff','adopt'].includes(id)||id==='claim'&&args[3]==='--lines'){
          const result=await sectionCommand(db,roots,owner,[id,...args]);
          const targets=(result.sections??[result]).filter(s=>s.side&&s.path);
          printCoordination(db,result,targets);
          return result.conflicts?.length?3:0;
        }
        const result=await fileCommand(db,roots,owner,id?[id,...args]:[]);
        if(id==='check'&&db.retiredOwners)for(const file of result.files){
          const inactive=db.sql('SELECT owner FROM main.file_claims WHERE side=? AND name=? AND expires>?')
            .all(file.side,file.path.toLowerCase(),Date.now()).map(c=>db.retiredOwners.get(c.owner)).filter(Boolean);
          if(inactive.length)file.inactiveRegistrations=inactive;
        }
        if(id==='request-release'){printCoordination(db,result,[]);return 0;}
        if(result.route==='direct'){print(result);return 0;}
        if(result.direct?.length&&!result.conflicts.length&&!(result.changed?.length||
            result.files?.some(f=>f.route!=='direct'))){
          print(result);
          return 0;
        }
        if(['claim','share','written'].includes(id)&&result.changed?.length)result.fileWatch=['files','watch'];
        if(id==='check'||id==='claim'){
          const claims=id==='check'?result.files.flatMap(f=>f.claims):result.conflicts;
          const risks=claimRisks(db,claims,{roots});
          if(risks){
            result.claimRisks=risks;
            warnFileRisks(risks);
          }
        }
        const affected=fileTargets(id,result);
        const sections=sectionList(db,owner,Date.now(),affected);
        if(id==='check'){
          checkPendingFiles(roots,sections);
          if(sections.length)result.acceptedDrift=driftForMe(db,roles,result.files);
        }
        if(sections.length){
          result.sections=sections;
          result.releasedSections=releasedForMe(db,affected);
        }
        if(!id||id==='list'||id==='check'){
          const closed=closedSections(db,owner,Date.now(),result.files);
          if(closed.length)result.closedSections=closed;
        }
        result.activeContacts=fileWaits(db,roles,owner,result);
        if(affected&&id!=='check'&&sections.length)result.sections=sections.map(briefSection);
        const includes=(side,items)=>affected.some(f=>f.side===side&&
          items.some(e=>e.path.toLowerCase()===f.path.toLowerCase()));
        const relevant=notices(db)?.filter(n=>affected?includes(n.side,n.errors):n.mine);
        if(relevant?.length)result.compileNotices=relevant;
        const bursts=burstInbox(db)?.filter(n=>affected?includes(n.side,n.candidates):n.mine||n.reportedByMe);
        if(bursts?.length)result.burstNotices=bursts;
        result.testNotices=testInbox(db,affected);
        printCoordination(db,result,affected);
        return result.conflicts?.length?3:0;
      }
      if(action==='_worker'){
        const payload=JSON.parse(process.env.UNITY_QUEUE_WORK);
        const token=process.env.UNITY_QUEUE_PROOF;
        delete process.env.UNITY_QUEUE_WORK;
        delete process.env.UNITY_QUEUE_PROOF;
        const spec=['recover-listener','resume-migration'].includes(payload.kind)?{kind:'migration',mask:payload.recovery.mask??3,recovery:payload.recovery}:
          dispatchSpec(payload.kind,payload.args);
        const worker=spec.recovery?undefined:workerContext(entry,entryArgs,id,token,payload);
        // A Play declaration can be a permission as well as a notice.
        // Compare the saved role even across a live project adapter reload.
        if(worker){
          worker.preflight=payload.preflight===true;
          worker.screened=payload.screened;
          worker.freshOutput=payload.freshOutput===true;
        }
        if(worker)worker.policyChanged=payload.contract!==contract(spec)||!!(spec.test&&prepareTest?.playProduct&&
          db.sql('SELECT mask FROM test_play_requests WHERE id=?').get(id)?.mask!==spec.playMask);
        if(spec.kind==='patch')spec.bytes=worker?.bytes?Buffer.from(worker.bytes):await readPatch(process.stdin);
        if(payload.exchange&&!worker?.nonce){
          if(!worker||worker.policyChanged||worker.changed())throw Error('Queue changed before replacement.');
          const key=exchangeKey(id,token,owner,payload.contract,spec.bytes);
          const committed=()=>db.sql('SELECT 1 FROM jobs WHERE id=? AND proof=?').get(id,digest(token));
          await awaitExchange(key,committed);
          if(!committed())return 0;
        }
        await work(db,id,token,spec,undefined,worker);
        return 0;
      }
      if(action==='_owned'){
        owned(db,dispatchSpec(id,args).mask);
        return 0;
      }
      if(action==='_native'){
        if(!['begin','settled'].includes(id))throw Error('Unknown native operation state.');
        if(args.length>1||!Object.hasOwn(masks,args[0]??defaultScope))throw Error('Invalid native scope.');
        owned(db,masks[args[0]??defaultScope]);
        db.native(process.env.UNITY_QUEUE_TICKET,process.env.UNITY_QUEUE_PROOF,id==='begin');
        return 0;
      }
      if(action==='link-cases'){
        print(linkCases(db,id,args,binding,masks));
        return 0;
      }
      if(action==='accept-listener'){
        const value=args[0];
        if(!id||args.length!==1||(value!=='latest'&&!/^[1-9]\d{0,14}$/.test(value))||
           process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
          throw Error('Use accept-listener <own queued verification id> <migration seq|latest> outside an Editor job.');
        db.acceptListener(id,value==='latest'?value:Number(value));
        print(info(db,db.mine(id)));
        return 0;
      }
      if(action==='review-inputs'){
        reviewInputs(db,id,args);
        print(info(db,db.mine(id)));
        return 0;
      }
      if(action==='review-entry'){
        reviewEntry(db,id,args);
        print(info(db,db.mine(id)));
        return 0;
      }
      if(action==='replace'){
        if(!id||process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST||preparation.inside())
          throw Error('Use replace <own pending write id> outside an Editor job.');
        const request=queuedWrite(args);
        const ticket=await enqueue(db,request.kind,request.args,{previous:id});
        const summary=info(db,db.read(ticket));
        printTicket(db,{...summary,replaced:id,position:'tail',next:[summary.state==='ready'?'take':'wait',ticket]});
        return 0;
      }
      if(action==='source-only'){
        if(!args[0]||args[1]!=='--verified'||args.length!==2&&args[2]!=='--files'||
           process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
          throw Error('Use source-only <pending edit id> <held migration id> --verified [--files <paths...>] outside an Editor job.');
        const mask=db.mine(id).mask;
        const writeFiles=args.length>2?directInputs(roots,masks,mask,args.slice(3)):undefined;
        const batch=db.create({kind:'write',token:randomBytes(32).toString('hex'),mask,version:null,writeFiles,
          replaceEdit:{id,migration:args[0]}});
        print({...info(db,db.read(batch)),replacedEdit:id,scopedFiles:writeFiles?.length});
        return 0;
      }
      if(action==='resolve'){
        await resolveReview(db,id,args,{roles,masks,binding,services,roots});
        print(info(db,db.read(id)));
        return 0;
      }
      if(action==='check-cleanup'){
        db.checkCleanup(id);
        console.log('OK');
        return 0;
      }
      db.reap();
      switch(action){
        case 'run':
        case 'submit':{
          if(['edit','write','migration'].includes(id))throw Error('Use begin to acquire an edit batch.');
          // A foreground caller needs the original script's output files.
          const ticket=await enqueue(db,id,args,{freshOutput:action==='run'});
          if(action==='run')return await wait(db,ticket,waitSeconds,{raw:true});
          const summary=info(db,db.read(ticket));
          warnRisks(summary.playRisks);
          printTicket(db,summary);
          break;
        }
        case 'manual':
          print(await refreshState(describe('write',id?[id,...args]:[]).mask));
          break;
        case 'refresh':
          return await wait(db,await enqueue(db,'compile',id?[id,...args]:[]),waitSeconds,{raw:true});
        case 'begin':{
          if(['--exclusive','--migration','--files'].includes(id)){args.unshift(id);id=defaultScope;}
          if(!args.length||args[0]==='--files'){
            const mask=describe('write',id?[id]:[]).mask;
            const batch=await beginWrite(db,mask,confirmWriter,args.length?args.slice(1):undefined);
            printTicket(db,batch);
            return batch.state==='held'?0:3;
          }
          if(args[0]==='--exclusive'&&args.includes('--idle-listener'))describe('edit',[id,...args.slice(1)]);
          else if(args[0]==='--migration')describe('migration',[id,...args.slice(1)]);
          else if(args.length){
            const flags=args.slice(1);
            if(!['--exclusive','--migration'].includes(args[0])||new Set(flags).size!==flags.length||
               flags.some(f=>f!=='--wait'&&!(f==='--isolated'&&args[0]==='--exclusive')))
              throw Error('Use begin [scope] [--exclusive [--wait] [--isolated] | --migration [--wait]].');
          }
          const ticket=await enqueue(db,args[0]==='--migration'?'migration':'edit',[id,...args.slice(1)]);
          return await wait(db,ticket,waitSeconds);
        }
        case 'take':
          if(args.length)throw Error('Use take <ready id>.');
          db.take(id);
          return await wait(db,id,waitSeconds);
        case 'repair-root':{
          if(!id||args.length!==3||process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
            throw Error('Use repair-root <migration id> <candidate> <role> Assets/<private source directory> from the owning conversation.');
          const [candidate,side,dir]=args;
          const {repairRoots}=describe('migration',['both','--repair-root',side,dir]);
          print(declareRepairRoot(db,id,candidate,side,repairRoots,roots));
          break;
        }
        case 'repair':{
          const keepVerify=args.length===4&&args[2]==='--keep-verify'&&args[3]||undefined;
          const recompile=(args.length===2||!!keepVerify)&&args[1]==='--recompile';
          if(!id||args.length!==1&&!recompile||process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
            throw Error('Use repair <migration id> <open pass> [--recompile [--keep-verify <queued test id>]] from the owning conversation.');
          db.mine(id);
          print(await repairSource(db,id,args[0],await readPatch(process.stdin),{roots,masks,recompile,keepVerify},services));
          break;
        }
        case 'checkpoint':
          if(new Set(args).size!==args.length||args.some(a=>!['--until-request','--until-errors'].includes(a)))
            throw Error('Use checkpoint <migration id> [--until-request] [--until-errors].');
          beforeFinish(db,db.mine(id));
          db.requestMigration(id,'checkpoint');
          return await wait(db,id,waitSeconds,{untilRequest:args.includes('--until-request'),untilErrors:args.includes('--until-errors')});
        case 'finish':{
          if(args[0]==='--closed'){
            if(!id||args.length!==2||!roles.includes(args[1]))throw Error('Use finish <id> --closed <role>.');
            beforeFinish(db,db.mine(id));
            requestClosedEdit(db,id,roles,args[1]);
            return await wait(db,id,waitSeconds);
          }
          // The combined form returns a new ticket immediately. Preserve
          // every script argument, including tokens that look like wait flags.
          if(args[0]==='compile'&&args[1]==='--submit-verify'){
            const verify=args.slice(2);
            // Use the ordinary verify payload in the worker. The parent is
            // supplied once and manifest data never travels in arguments.
            let policy=1;
            if(verify[policy]==='--wait-for-edit')policy++;
            if(verify[policy]==='--fresh')policy++;
            if(verify[policy]==='--unless-repeat')policy+=2;
            if(verify[policy]==='--follow-latest')verify.splice(policy+1,0,id);
            beforeFinish(db,db.mine(id));
            const ticket=await enqueue(db,'verify',verify,{finishWith:id});
            const summary=info(db,db.mine(ticket));
            warnRisks(summary.playRisks);
            printTicket(db,summary);
            break;
          }
          const compile=args[0]==='compile';
          const flags=compile?args.slice(1):args;
          if(!compile&&flags.length||flags.some(f=>!['--until-request','--until-repair','--until-errors'].includes(f))||
            new Set(flags).size!==flags.length)
            throw Error('Use finish <id> [compile [--until-request] [--until-errors] [--until-repair]] or finish <id> compile --submit-verify <scope> [--follow-latest] <test>.');
          const parent=db.mine(id);
          beforeFinish(db,parent);
          const options={untilRequest:flags.includes('--until-request'),untilRepair:flags.includes('--until-repair'),
            untilErrors:flags.includes('--until-errors')};
          if(options.untilErrors&&parent.kind!=='migration')throw Error('Use --until-errors for migrations.');
          if(options.untilRepair&&(parent.kind!=='migration'||parent.mask!==3))
            throw Error('Use --until-repair for paired migrations.');
          if(parent.kind==='migration'){
            if(!compile)throw Error('Migration requires finish <id> compile.');
            db.requestMigration(id,'final');
            return await wait(db,id,waitSeconds,options);
          }
          if(parent.kind==='write'){
            // Release first. Two writers requesting compilation must never wait
            // on one another while either still owns a partial batch.
            const mask=db.releaseWrite(id);
            if(!compile){print(info(db,db.read(id)));break;}
            const side=Object.keys(masks).find(name=>masks[name]===mask);
            const ticket=await enqueue(db,'compile',[side]);
            return await wait(db,ticket,waitSeconds,options);
          }
          db.finishEdit(id,compile);
          return await wait(db,id,waitSeconds,options);
        }
        case 'status':{
          const detail=id&&id!=='--recent'?info(db,db.read(id)):undefined;
          const requests=detail?.mine?detail.sectionRequests:requestsForMe(db);
          if(requests&&!detail?.mine)console.error(sectionReminder(requests));
          const inbox=detail?.testNotices??testInbox(db);
          warnTests(inbox);
          warnRisks(detail?.playRisks);
          warnPatchListeners(detail?.patchListeners);
          if(detail){
            if(detail.mine&&detail.review?.nativePending&&!db.testEntry(id)?.deviceWatch)
              detail.gpuDeviceHint=deviceLogHint(roots,detail);
            const warning=patchWarning(db,detail);
            if(warning)detail.patchInputWarning=warning;
            printTicket(db,detail);
            break;
          }
          warnNotices(notices(db)?.filter(n=>n.mine||n.compiledByMe));
          const bursts=burstInbox(db)?.filter(n=>n.mine||n.reportedByMe);
          warnBurst(bursts);
          warnStartups(recentStartups(db,roles,masks));
          const progress=testProgressSnapshot(db);
          const shared=overlapsForMe(db);
          warnOverlaps(shared);
          const projection=db.admissionView(id!=='--recent');
          const rows=db.jobRows(id!=='--recent').filter(row=>id!=='--recent'||row.owner===owner)
            .map(row=>info(db,row,false,false,alive,progress,()=>requests,()=>shared,projection));
          // Keep one complete inbox on inactive lists. Every live ticket
          // also carries the count and oldest age for filtered pollers.
          const target=rows.find(r=>r.mine&&!terminal(r.state))??rows.findLast(r=>r.mine);
          if(requests&&target&&!rows.some(r=>r.sectionRequests))target.sectionRequests=requests;
          if(shared&&target&&!rows.some(r=>r.fileOverlaps))target.fileOverlaps=shared;
          const released=releasedForMe(db);
          if(target&&released)target.releasedSections=released;
          if(inbox&&target)target.testNotices=inbox;
          if(bursts?.length&&target)target.burstNotices=bursts;
          const reported=new Set();
          for(const item of rows)if(item.mine&&!terminal(item.state)){
            const row=db.read(item.id);
            item.playRisks=risksFor(db,row,db.testEntry(item.id));
            warnRisks(item.playRisks,reported);
            warnPatchListeners(item.patchListeners,reported);
          }
          print(rows);
          break;
        }
        case 'wait':{
          const seconds=args.length&&!args[0].startsWith('--')?Number(args.shift()):waitSeconds;
          if(new Set(args).size!==args.length||args.some(a=>!['--through-review','--until-request','--until-repair','--until-errors','--until-progress'].includes(a)))
            throw Error('Use wait <id> [seconds] [--through-review] [--until-request] [--until-errors] [--until-repair] [--until-progress].');
          return await wait(db,id,seconds,{throughReview:args.includes('--through-review'),untilProgress:args.includes('--until-progress'),
            untilRequest:args.includes('--until-request'),untilRepair:args.includes('--until-repair'),untilErrors:args.includes('--until-errors')});
        }
        case 'cancel-native':
          if(!id||args.length!==1||process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
            throw Error('Use the current nativeOperation.cancel command from your own status <id>.');
          print(requestNativeCancel(db,id,args[0]));
          break;
        case 'withdraw-test':
          if(!id||args.length||process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
            throw Error('Use withdraw-test <own waiting test id> outside the worker.');
          db.withdrawTest(id);
          print(info(db,db.read(id)));
          break;
        case 'cancel':db.cancel(id);print(info(db,db.read(id)));break;
        case 'recover-write':{
          if(args.length!==3||args[2]!=='--verified'||!/^\d{10}$/.test(args[1]))
            throw Error('Use recover-write <id> <owner hash> <interrupted-at UTC seconds> --verified after checking the original turn.');
          db.recoverLateWrite(id,args[0],Number(args[1]));
          print(info(db,db.read(id)));
          break;
        }
        default:throw Error('Unknown queue operation. See help.');
      }
      return 0;
    }finally{
      if(!store){
        if(['_worker','finish','resolve','cancel','recover-write'].includes(action)){
          try{await memory.arm(db);}
          catch{console.error('Idle memory watcher unavailable. See memory status.');}
        }
        db.close();
      }
    }
  }

  async function run(argv){
    try{process.exitCode=await main(argv);}
    catch(error){console.error(messages(error));process.exitCode=1;}
  }
  // Only product builders with an active parent may yield to a confirmed
  // compiler failure. Check bytes, identity and the current notice after
  // releasing the product lock. This never grants access to the Editor.
  function preparationCompilerIssue(id,action){
    const rule=Object.hasOwn(actions,action)&&actions[action];
    const side=rule?.scope,product=rule?.exportProduct?.name;
    if(!id||!product||!Object.hasOwn(roots,side))return;
    const read=()=>Queue.snapshot(db=>db.preparationError(id,side,product));
    const prior=read();
    if(!prior?.seq||prior.kind!=='edit'&&prior.kind!==action)return;
    const scope={kind:'compile',test:true,mask:masks[side]};
    if(prior.kind===action)scope.file=path.join(primary,'Tools',rule.file);
    return {seq:prior.seq,until:prior.until,current(){
      if(!alive(prior.editor)||read()?.seq!==prior.seq)return false;
      return services.revision(scope)===prior.stamp&&read()?.seq===prior.seq;
    }};
  }
  return {Queue,nativeJob,nativePending,releaseRequested,releaseEditor,testBoundary,checkStartup,reportCase,initialEditors,startupNotices,
    automationRequest:argv=>automationRequest(roots,argv),
    planSelection,submitSelectionItem,nextPlayCase,finishPlayCases,
    services,preparationCompilerIssue,queueEntry,work,beginWrite,run,main,owner,info,dispatchSpec};
}
