// Shared cross-process queue. A binding describes one project or a group of Editors.
import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {finished} from 'node:stream/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createStore,owner,terminal,digest} from './store.mjs';
import {createRuntime} from './runtime.mjs';
import {handoff} from './handoff.mjs';
import {reviewView,reviews,acknowledge,pendingSections,fileWaits} from './review-progress.mjs';
import {preload,workerContext} from './worker-inputs.mjs';
import {preparePatch,publishPatch,readPatch} from './source-patch.mjs';
import {fileCommand,fileNotice,patchConflicts} from './file-claims.mjs';
import {compilerNotices} from './compile-notices.mjs';
import {errorReceipt} from './compiler-errors.mjs';
import {inspectLines,linePreview,sectionCommand,sectionList} from './file-sections.mjs';
import {publicationCommand,scanPublication} from './publication.mjs';
import {heldView,holdDeadline,holdMessage,holdSnapshot,reportProgress,offerWindow,holdLimit} from './hold-progress.mjs';
import {offerRepair,repairInfo,repairSource,finishRepairs} from './migration-repair.mjs';
import {startEvidence,finishEvidence} from './test-evidence.mjs';
import {clockMs,compilerDurations,editorChecks,waitForNextProbe} from './compiler-timing.mjs';
import {testPreparation} from './test-preparation.mjs';
import {readManifest,captureManifest,manifestIssue} from './verification-inputs.mjs';
import {listenerHandoff,outsidePlay,idlePlay} from './listener.mjs';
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

export function createEditorQueue({projects,entry,entryArgs=[],directory,actions={},inspectHost,inspectFailedHost,prepareTest,checkStorage=()=>{}}){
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
  const {Queue,nativeJob,nativePending}=createStore(folder,masks[defaultScope],roots);
  const services=createRuntime({roots,masks,names,primary,actions,defaultScope,inspectHost});
  const preparation=testPreparation(prepareTest,roots,masks,actions);
  const {describe,revision,entryRevision,loadedRevision,pendingSources,refreshState,
    inspectEditors,obstacle,pause}=services;

  const waitSeconds=3600;
  const checkInterval=5000;
  function print(value){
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
  const contract=spec=>digest(JSON.stringify({roots,folder,entry,entryArgs,spec,prepareTest:!!prepareTest,
    storage:!!actions[spec.kind]?.storage,inspectHost:!!inspectHost,inspectFailedHost:!!inspectFailedHost}));
  const redact=value=>String(value??'').replace(/("(?:jobAccessToken|job_access_token|buildJobAccessToken|cleanupToken|cleanup_token)"\s*:\s*")[^"]*/gi,'$1[redacted]');
  const messages=error=>redact(error?.message??error).slice(0,1200);

  function checkProtected(mask,guard,stage){
    const changes=[];
    const conflict=manifestIssue(roots,masks,mask,guard,changes);
    return {conflict,protectedReport:conflict?{changes,stage,observed:Date.now()}:undefined};
  }

  function verificationInfo(link){
    if(!link)return;
    const writersAtSubmit=(link.writers??[]).map(({seq,kind,mask})=>({seq,kind,editors:scopeName(mask)}));
    const risk=writersAtSubmit.map(p=>'#'+p.seq+' '+p.kind+' '+p.editors).join(', ');
    const warning=risk?'Earlier writers at submission: '+risk+'. '+(link.allowed?
      'Only protected, recompiled scopes may adopt newer inputs.':
      'Changed bound inputs will invalidate this exact verification. Its policy is fixed. '+
      'For a future batch use finish <id> compile --submit-verify <scope> --follow-latest <test> with a protected manifest.'):undefined;
    return {id:link.id,seq:link.seq,editors:scopeName(link.mask),bound:!!link.versions,
      mode:link.allowed?'latest':'exact',protectedFiles:link.files??0,latestEditors:scopeName(link.allowed),
      adoptedEditors:scopeName(link.adopted),writersAtSubmit,warning};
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
        ({side,phase,editorCheck,step:timing?.peerCheck?.step??timing?.step,
          lastUnmet:(timing?.peerCheck??timing)?.lastUnmet}))};
  }

  function notices(db,mask=masks[defaultScope]){
    const result=compilerNotices(db,roots,roles.filter(role=>masks[role]&mask),owner);
    return result.length?result:undefined;
  }
  function requestsForMe(db,mask=masks[defaultScope]){
    return pendingSections(db,owner,roles.filter(role=>masks[role]&mask));
  }
  function warnNotices(list,reported=new Set()){
    for(const notice of list??[]){
      const key=notice.side+'#'+notice.seq+'@'+notice.observed+'-'+notice.mine;
      if(reported.has(key))continue;
      reported.add(key);
      console.error('Editor queue: last reported C# failure. Check the affected files before retrying.',
        JSON.stringify(notice));
    }
  }

  function info(db,row,details=true,includeNotices=details){
    const blocking=terminal(row.state)?null:db.blocker(row);
    const window=db.window(row.id),link=db.verification(row.id),report=db.testReport(row.id);
    return {id:row.id,seq:row.seq,owner:row.owner,mine:row.owner===owner,kind:row.kind,
      editors:scopeName(row.mask),state:row.state,reason:row.reason,code:row.code,
      queuedAt:row.created,startedAt:row.started,finishedAt:row.finished,version:row.version,
      expiresAt:row.state==='ready'?Number(row.requested):undefined,
      hold:row.state==='held'?heldView(db,row.id):undefined,
      admission:['queued','waiting','checking'].includes(row.state)&&['edit','migration'].includes(row.kind)?
        offerWindow(db,row):undefined,
      blockingHold:blocking?.state==='held'?heldView(db,blocking.id):undefined,
      after:verificationInfo(link),
      prerequisites:details&&row.state==='stale'&&row.owner===owner?db.prerequisiteReport(row.id):undefined,
      protectedChanges:details&&row.owner===owner&&link?.allowed&&['stale','review'].includes(row.state)?
        db.protectedChanges(row.id):undefined,
      fileNotice:details&&row.owner===owner&&['ready','held'].includes(row.state)?
        fileNotice(db,owner,roles.filter(role=>masks[role]&row.mask)):undefined,
      sectionRequests:details&&row.owner===owner&&['queued','waiting','ready','held','review'].includes(row.state)?
        requestsForMe(db,row.mask):undefined,
      review:reviewView(db,row,roles,owner),
      compileNotices:includeNotices&&row.owner===owner?notices(db,row.mask):undefined,
      repairs:row.kind==='migration'&&row.owner===owner&&details?repairInfo(db,row):undefined,
      loaded:window?.loaded??null,pendingSources:window?.pending===1?true:row.finished?false:null,
      workerReload:db.reloadInfo(row.id),
      workerPid:row.pid,childPid:row.child,compilers:db.compilers(row.id,details),testStage:testStage(row,report),...report,
      ...(['compile','edit','patch'].includes(row.kind)?db.patchBatch(row.id):{}),
      listener:db.listener(row.id),nativePending:row.requested==='native',
      blockingSource:blocking?'ticket':row.reason?.includes(idlePlay)?'idle-listener':
        row.reason?.includes(outsidePlay)?'outside-queue-play':undefined,
      blockedBy:blocking?.id,blockedBySeq:blocking?.seq,blockedByKind:blocking?.kind,blockingState:blocking?.state,
      blockingReview:reviewBlocker(db,blocking)};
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
      const paired={kind:'script',test:true,mask:3,file,allowHost:plan.allowHost,build:plan.build};
      const current=loadedRevision(await runtime.refreshState(3,before));
      if(current!==plan.loaded||runtime.revision(paired)!==plan.version||runtime.assemblies(3)!==plan.assemblies){
        drift=true;
        protectedReport=checkProtected(3,db.verification(id,true)?.guard,'release').protectedReport;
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
      const check=checkProtected(3,db.verification(id,true)?.guard,'release');
      if(check.conflict){drift=true;protectedReport=check.protectedReport;throw Error(check.conflict+' before Editor release.');}
      const evidence=plan.log?[finishEvidence(roots[side],plan.log)]:[];
      const guard=JSON.stringify({roots:[roots[keep.side]],file,mask:keep.mask,
        version:keep.version,assemblies:keep.assemblies});
      db.releaseSide(id,token,evidence);
      reserved=false;
      process.env.UNITY_QUEUE_TEST_INPUTS=guard;
      return {released:side,editors:keep.side};
    }catch(error){
      if(reserved)db.abortRelease(id,token,drift,protectedReport);
      throw error;
    }finally{if(!store)db.close();}
  }

  async function work(db,id,token,spec,runtime={...services,checkStorage},worker){
    const joined=spec.recovery?attachRecovery(db,id,token,spec.recovery.parent,spec.recovery.resume):
      worker?.nonce?db.adoptReload(id,token,worker.nonce):db.register(id,token);
    if(!joined)return;
    let outcome,checks,replacing=false,confirmedOffer=false;
    const notStarted=['queued','waiting','checking'];
    async function reload(source){
      replacing=true;
      if(confirmedOffer){
        db.complete(id,'stale',{reason:'Queue tools changed during offer confirmation. No dispatch. Resubmit.'},notStarted);
        return;
      }
      const next=db.reserveReload(id,token,source);
      if(!next)return;
      if(next.limit){
        db.complete(id,'stale',{reason:'Queue tools changed repeatedly. No dispatch. Check the installation and resubmit.'},notStarted);
        return;
      }
      await worker.reload(next.nonce,spec.bytes);
      const row=db.read(id);
      if(!terminal(row.state)&&row.state!=='review')throw Error('Updated queue worker exited before ticket completion.');
    }
    const outdated=()=>!spec.recovery&&worker?.changed();
    try{
      const job=db.mine(id);
      if(worker?.policyChanged){
        db.complete(id,'stale',{reason:'Queue action or project binding changed. No dispatch. Review and resubmit.'},notStarted);
        return;
      }
      if(spec.mask!==job.mask||spec.kind!==job.kind)throw Error('Queue request identity changed.');
      let limit=(spec.offer?offerWindow(db,job)?.deadline:undefined)??(spec.recovery?Date.now():job.created)+holdLimit;
      const interactive=['edit','migration'].includes(spec.kind)&&!spec.offer;
      function publishSource(invitation){
        let plan;
        try{
          plan=preparePatch(roots,masks,job.mask,spec.bytes);
          if(plan.version!==job.version)throw Error('Source changed since submission.');
        }catch(error){
          if(invitation&&db.patchInvitation(id)?.parent!==invitation.parent)return false;
          db.complete(id,'stale',{reason:messages(error)+' Patch not applied.'},[invitation?'queued':'checking']);
          return true;
        }
        if(Date.now()>=limit)throw Error('Patch expired before publication.');
        const admitted=invitation?db.joinPatch(id,token,invitation.parent,plan.version):db.start(id,token,plan.version);
        if(!admitted)return false;
        db.complete(id,'succeeded',{...publishPatch(plan),published:plan.files});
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
      async function acquire(){
        while(!db.claim(id,token,spec.offer)){
          if(!['queued','waiting'].includes(db.read(id).state))return false;
          if(interactive)throw Error('Editor reserved. Use holds to inspect writers or --wait for an offer. No edit was granted.');
          if(spec.offer&&Date.now()>=limit)limit=offerWindow(db,job)?.deadline??limit;
          if(Date.now()>=limit)throw Error('Queue wait expired before dispatch.');
          if(spec.kind==='patch'&&await tryInvitation())return false;
          db.reap();
          await runtime.pause(500);
        }
        if(spec.offer)limit=offerWindow(db,job)?.deadline??limit;
        return true;
      }
      // Bind input content independently per Editor. A client-only successor
      // has no dependency on later source changes in the other checkout.
      const compileStamp=(role,content)=>runtime.revision({kind:'compile',mask:masks[role],test:content});
      const capture=(content=true)=>Object.fromEntries(roles.filter(role=>masks[role]&job.mask)
        .map(role=>[role,compileStamp(role,content)]));
      const changed=(versions,mask,content=true)=>roles.find(role=>
        (masks[role]&mask)&&versions[role]!==compileStamp(role,content));
      let before,loaded,link,edited,repairInputs,adopted=0;
      while(!spec.recovery){
        if(db.read(id).state!=='checking'&&!await acquire())return;
        const update=outdated();
        if(update)return await reload(update);
        link=db.verification(id,true);
        if((spec.latest&&(link?.id!==spec.latest||!link.guard||link.guard.mask!==link.allowed))||
           (link?.allowed&&!spec.latest)){
          db.complete(id,'stale',{reason:'Missing or mismatched follow-latest policy. No test dispatched.'},['checking']);
          return;
        }
        if(link&&(!link.versions||!spec.test||!spec.build)){
          db.complete(id,'stale',{reason:'Missing compiled inputs for verification of #'+link.seq+'.'},['checking']);
          return;
        }
        before=(await runtime.inspectEditors(job.mask)).map(s=>{
          const listenerOrigin=db.listenerOrigin(s);
          return listenerOrigin?{...s,listenerOrigin}:s;
        });
        const reason=obstacle(spec,before);
        if(!reason){
          if(spec.kind==='probe')break;
          if(!db.window(id)&&!db.seal(id,token))return;
          const writer=db.writer(job.mask);
          if(!writer)break;
          if(interactive)throw Error('Wait for source batch '+writer.id+' before retrying begin. Inspect with holds.');
          if(Date.now()>=limit)throw Error('Refresh waiting for source batch '+writer.id);
          if(!db.park(id,token,'Waiting for source batch '+writer.id))return;
          db.reap();
          await runtime.pause(500);
          continue;
        }
        if(interactive)throw Error(reason+'. Retry begin when ready. No edit was granted.');
        if(Date.now()>=limit)throw Error('Editor remained unavailable: '+reason);
        db.unseal(id);
        if(!db.park(id,token,reason))return;
        await runtime.pause(checkInterval);
      }
      const beforeChecks=outdated();
      if(beforeChecks)return await reload(beforeChecks);
      if(spec.storage||spec.test||actions[spec.kind]?.storage)runtime.checkStorage();
      if(spec.kind==='patch'){
        await runtime.refreshState(job.mask);
        const update=outdated();
        if(update)return await reload(update);
        publishSource();
        return;
      }
      const blockedInputs=spec.test&&prepareTest&&await preparation.check(spec);
      const afterPreparation=blockedInputs&&outdated();
      if(afterPreparation)return await reload(afterPreparation);
      if(blockedInputs){
        db.complete(id,'stale',{reason:'Test prerequisites changed before admission.'+blockedInputs.detail+' Resubmit for preparation.',
          prerequisites:{stage:'admission',issues:blockedInputs.issues},
          protectedReport:checkProtected(job.mask,link?.guard,'admission').protectedReport},['checking']);
        return;
      }
      let version=runtime.revision(spec);
      if(spec.kind!=='compile'&&job.version!==(spec.test?entryRevision(spec):version)){
        const sourceOnly=!spec.test&&pendingSources(job.version,version);
        const detail=sourceOnly?'Source files in the selected Editor scope changed':
          spec.test?'The queued test entry changed':'Versioned Editor inputs changed';
        db.complete(id,'stale',{reason:detail+' while waiting. Review the current revision before resubmitting.',
          protectedReport:checkProtected(job.mask,link?.guard,'admission').protectedReport},['checking']);
        return;
      }
      if(link){
        const {conflict,protectedReport}=checkProtected(job.mask,link.guard,'admission');
        if(conflict){
          db.complete(id,'stale',{reason:conflict+'. Test not started.',protectedReport},['checking']);
          return;
        }
        for(const role of roles){
          const mask=masks[role];
          if(!(link.mask&mask))continue;
          if(link.guard?.versions[role]&&link.guard.versions[role]!==link.versions[role]){
            db.complete(id,'stale',{reason:role+' changed between manifest registration and finish #'+link.seq+'.'},['checking']);
            return;
          }
          if(compileStamp(role,true)===link.versions[role])continue;
          if(!(link.allowed&spec.build&mask)||!link.guard?.versions[role]){
            db.complete(id,'stale',{reason:role+' inputs changed since finish #'+link.seq+'. Test not started.'},['checking']);
            return;
          }
          adopted|=mask;
        }
      }
      const beforeDispatch=outdated();
      if(beforeDispatch)return await reload(beforeDispatch);
      if(Date.now()>=limit)throw Error('Editor admission expired before dispatch.');
      if(spec.offer){
        const expires=Date.now()+60000;
        if(!db.offer(id,token,expires))return;
        while(db.read(id).state==='ready'){
          if(Date.now()>=expires){db.reap();break;}
          await runtime.pause(500);
        }
        if(db.read(id).state!=='checking')return;
        confirmedOffer=true;
        const issue=obstacle(spec,await runtime.inspectEditors(job.mask,undefined,{before}),before);
        if(issue)throw Error('Editor changed while awaiting confirmation: '+issue);
      }
      if(confirmedOffer){
        const update=outdated();
        if(update)return await reload(update);
      }
      let handoff;
      if(spec.recovery){
        const {side,editorPid:pid,scene}=db.listener(id)??{},policy={side,scene};
        const resume=spec.recovery.resume===true;
        const original=resume?spec.recovery.original:roles.map(role=>role===side?
          {side,pid,scene,playing:true}:{...spec.recovery.peer,playing:false});
        if(side)handoff=listenerHandoff({db,id,token,runtime,policy,original,mask:masks[side],nativeJob,inspectHost});
        try{
          const acquired=resume?await verifyStoppedEditors(db,id,token,runtime,original):await handoff.recover(inspectFailedHost);
          before=acquired.editors;
          loaded=loadedRevision(acquired.states);
          db.admitMigration(id,token,loaded,resume?'resume':true);
        }catch(error){
          if(resume)throw Error('Migration resume check failed. '+messages(error));
          throw error;
        }
      }else if(spec.kind==='migration'){
        loaded=loadedRevision(await runtime.refreshState(job.mask,before));
        const update=outdated();
        if(update)return await reload(update);
        if(spec.listener){
          // Re-read both identities, saved scenes and host occupancy after
          // taking the offer and verifying manual refresh, just before stop.
          const current=await runtime.inspectEditors(job.mask,undefined,{before});
          const changedTool=outdated();
          if(changedTool)return await reload(changedTool);
          const issue=obstacle(spec,current,before);
          if(issue)throw Error(issue);
          const host=current.find(s=>s.side===spec.listener.side);
          if(host.playing){
            handoff=listenerHandoff({db,id,token,runtime,policy:spec.listener,original:current,
              mask:masks[host.side],nativeJob,inspectHost});
            const acquired=await handoff.acquire();
            if(!acquired)return;
            before=acquired.editors;
            loaded=loadedRevision(acquired.states);
            db.admitMigration(id,token,loaded);
          }
          spec={...spec,listener:undefined};
        }
      }
      const isolated=spec.isolated||!!process.env.UNITY_QUEUE_PREPARING_TEST;
      function editBoundary(){
        try{return runtime.revision({kind:'compile',mask:job.mask,ordinaryBoundary:true});}
        catch{return null;} // no trustworthy source-only boundary, keep this edit isolated
      }
      const boundary=spec.kind==='edit'&&!isolated&&db.pendingPatch(job)?editBoundary():null;
      if(!handoff&&!spec.recovery&&!db.start(id,token,version,adopted))return; // cancellation won the final race
      const child=(pid,progress)=>db.child(id,pid,progress);
      const now=runtime.now??clockMs;
      function checkEditors(phase){
        return editorChecks({
          sides:roles.filter(role=>masks[role]&job.mask),now,sleep:runtime.pause,interval:checkInterval,
          openStatus:observer=>services.statusSession(observer,now),
          read:async(role,step,session)=>{
            const current=await runtime.inspectEditors(masks[role],(name,key,state)=>{
              if(name===role&&!state)step(key);
            },{session,before});
            const editor=current.find(s=>s.side===role);
            if(!editor)throw Error('Missing Editor check for '+role);
            return editor;
          },
          issue:editor=>obstacle(spec,[editor],before),
          verified:repairInputs?editor=>offerRepair(db,id,token,roots,spec.repairRoots,repairInputs,editor):undefined,
          note:issue=>db.note(id,issue?phase+issue:'')
        });
      }
      function onCompiled(side,observer){
        checks??=checkEditors('Waiting after compilation. ');
        checks.start(side,observer);
      }
      const budget={pendingBytes:()=>db.pendingBytes(),onCompiled,editors:before,now};
      let logs=[],plan;
      function requireKnownCompile(result){
        if(result.uncertain){
          outcome={...result,output:redact(result.output)};
          throw Error(result.reason);
        }
        return result;
      }
      async function awaitStable(phase,restoreTest=false){
        // A transient discovery gap after Play must not repeatedly query
        // the already verified peer, or authorize a new Editor instance.
        if(restoreTest)checks??=checkEditors(phase+': ');
        if(checks){
          const states=await checks.finish();
          checks=undefined;
          db.note(id,'');
          return states;
        }
        const deadline=now()+180000;
        for(;;){
          const started=now();
          const states=await runtime.inspectEditors(job.mask,undefined,{before});
          const issue=obstacle(spec,states,before);
          if(!issue){db.note(id,'');return states;}
          db.note(id,phase+': '+issue);
          if(now()>=deadline)throw Error(phase+': '+issue);
          await waitForNextProbe(started,checkInterval,deadline,runtime.pause,now);
        }
      }
      async function testCounters(){
        let recovering=false;
        const states=await services.counterSnapshot(()=>runtime.refreshState(job.mask,before),{
          now,sleep:runtime.pause,note:reason=>{recovering=true;db.note(id,reason);},
          recheck:async()=>obstacle(spec,await runtime.inspectEditors(job.mask,undefined,{before}),before)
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
          for(const patch of invited){
            if(terminal(db.read(patch).state))continue;
            if(!db.grantPatch(id,token,patch))break;
            const until=now()+250;
            let row=db.read(patch);
            while(row.state==='queued'&&now()<until){
              await runtime.pause(20);
              row=db.read(patch);
            }
            if(row.state==='queued'){
              db.closeInvitations(id);
              row=db.read(patch); // join and revocation cannot both win
              if(row.state==='queued')break;
            }
            const drainBy=now()+60000;
            let probes=0;
            if(row.state==='running')db.note(id,'Waiting for publication by patch #'+row.seq+'.');
            while(row.state==='running'&&now()<drainBy){
              if(++probes%25===0)db.reap();
              await runtime.pause(20);
              row=db.read(patch);
            }
            if(!terminal(row.state)||row.started&&row.state!=='succeeded'){
              // The patch still owns this scope. Nothing has been sent to
              // the compiler, so only its publisher may need recovery.
              db.complete(id,'failed',{reason:'Compilation not dispatched. Inspect patch #'+row.seq+' ('+row.state+').'});
              return false;
            }
            if(row.state==='succeeded')written=true;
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
        let deadline=holdDeadline(db,id);
        if(!handoff&&!spec.recovery){
          rememberEditors(db,id,token,before);
          db.publish(id,token,loaded);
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
            await runtime.pause(500);continue;
          }
          if(request.state!=='finishing')return;
          const writer=db.writer(job.mask);
          if(writer){
            db.note(id,'Waiting for source batch '+writer.id);
            db.reap();
            await runtime.pause(500);
            continue;
          }
          await awaitStable('Migration compile');
          const final=request.requested==='final';
          const written=capture(final);
          repairInputs=final&&spec.repairRoots?written:undefined;
          const result=requireKnownCompile(await runtime.compile(job.mask,child,budget));
          outcome=result;
          await awaitStable('Waiting for migration reload');
          const repaired=repairInputs?await finishRepairs(db,id,roots,masks,runtime,now,result.code):0;
          repairInputs=undefined;
          if(changed(written,job.mask&~repaired,final))throw Error('Inputs changed during migration compile.');
          const output=redact(result.output);
          if(final&&result.code===0){
            if(handoff)await handoff.finish();
            db.complete(id,'succeeded',{code:0,output,compiled:written});
            return;
          }
          db.resumeMigration(id,token,{code:result.code,output,reason:request.requested==='checkpoint'?
            'Checkpoint complete. Migrate consumers and finish with compile.':repaired?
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
          await runtime.pause(500);
        }
        const request=db.read(id);
        if(request.state!=='finishing')return;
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
        const compilation=build?requireKnownCompile(await runtime.compile(build,child,budget)):null;
        outcome=compilation;
        if(!compilation?.code){
          if(build)await awaitStable('Waiting for reload after compilation');
          if(spec.test){
            const states=runtime.manualRequested?.(job.mask)!==false?await testCounters():null;
            if(states)loaded=loadedRevision(states);
            budget.guard={version,assemblies:runtime.assemblies(job.mask)};
            if(spec.release&&loaded){
              // Bind the suffix BEFORE the first scene. A later release may
              // only narrow to this baseline, never accept new client bytes.
              const mask=job.mask&~masks[spec.release],side=scopeName(mask);
              if(job.mask!==3||!side||mask===3||!states.some(s=>s.side===spec.release)||!states.some(s=>s.side===side))
                throw Error('Invalid paired Editor release contract.');
              plan={side:spec.release,file:spec.file,before,allowHost:spec.allowHost,build:spec.build,
                loaded,...budget.guard,keep:{side,mask,version:runtime.revision({...spec,mask}),
                  assemblies:runtime.assemblies(mask),loaded:loadedRevision(states.filter(s=>s.side===side))}};
            }
          }
          const prerequisitesChanged=spec.test&&prepareTest&&await preparation.check(spec);
          const versionChanged=!prerequisitesChanged&&(build||spec.test)&&runtime.revision(spec)!==version;
          const {conflict,protectedReport}=checkProtected(job.mask,link?.guard,'before-test');
          if(conflict||prerequisitesChanged||versionChanged){
            const reason=conflict||(prerequisitesChanged?'Test prerequisites changed during compilation':
              'Inputs changed during compilation');
            db.complete(id,'stale',{code:1,reason:reason+'.'+(prerequisitesChanged?.detail??'')+' Test not started.',protectedReport,
              prerequisites:prerequisitesChanged&&{stage:'before-test',issues:prerequisitesChanged.issues}});
            return;
          }
          // A loaded version is evidence only. Unity can still run RefreshV2
          // on Play exit, so it never authorizes a new disk writer.
          if(loaded)db.publish(id,token,loaded+'@'+budget.guard.assemblies);
          if(spec.test){
            logs=Object.entries(spec.watch??{}).map(([side,marker])=>startEvidence(roots[side],side,marker));
            if(plan)plan.log=logs.find(log=>log.side===plan.side);
            db.armTest(id,token,plan);
          }
          outcome=await runtime.execute(spec,id,token,child,budget);
          if(spec.test){
            db.recordTest(id,outcome.code);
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
        throw Error('Native job outcome is uncertain. Check its original receipt.');
      // Keep ownership until the same Editor instances finish importing and
      // the runner's own Play / profiling cleanup has actually taken effect.
      const restored=await awaitStable('Restoring',spec.test);
      if(spec.kind==='open'&&outcome.code===0){
        for(const s of restored){
          if(s.playing)db.rememberListener(id,token,s);
          else db.listenerOrigin(s);
        }
      }
      if(logs.length||spec.test&&plan?.log){
        const report=db.testReport(id);
        const evidence=[...report.evidence,...logs.map(log=>finishEvidence(roots[log.side],log))];
        db.recordTest(id,report.scriptExitCode,evidence);
        const issues=evidence.filter(e=>e.state!=='clear');
        if(issues.length){
          const reason=issues.map(e=>e.side+' '+e.marker+' '+(e.matches??e.reason)).join(', ');
          outcome={...outcome,code:outcome.code||1,reason:'Editor evidence requires review. '+reason+' '+(outcome.reason??'')};
        }
      }
      const observed=loaded&&loadedRevision(await testCounters());
      const after=runtime.revision(spec);
      const assemblies=budget.guard&&runtime.assemblies(job.mask);
      const pending=pendingSources(version,after);
      const drift=[];
      const {conflict,protectedReport}=checkProtected(job.mask,link?.guard,'restore');
      if(conflict)drift.push(conflict);
      if(edited&&changed(edited,job.mask))drift.push('edit compilation inputs');
      if(after!==version)drift.push(pending?'source files':'Editor inputs');
      if(loaded&&observed!==loaded)drift.push('import/compile counts '+loaded+' -> '+observed);
      if(budget.guard&&assemblies!==budget.guard.assemblies)drift.push('script assemblies');
      if(budget.guard&&db.window(id)?.pending===2)drift.push('pre-Play or release version check');
      if(outcome.stale||drift.length){
        db.complete(id,'stale',{...outcome,pending,protectedReport,code:1,reason:'Inputs changed while the Editor was in use ('+
          (drift.join(', ')||'compile')+'). Discard measurements.'});
      }else db.complete(id,outcome.code===0?'succeeded':'failed',{...outcome,compiled:edited});
    }catch(error){
      // A sibling can become uncertain while this Editor still has a
      // read-only call in flight. Drain it before leaving the worker.
      await checks?.stop();
      let row=db.read(id);
      if(terminal(row.state)||row.state==='review')return;
      // A dependency can disappear halfway through a read-only check.
      // Recheck the imported graph before publishing that obsolete failure.
      const update=!replacing&&!row.started&&notStarted.includes(row.state)&&outdated();
      if(update){
        try{await reload(update);return;}
        catch(reloadError){
          error=reloadError;
          row=db.read(id);
          if(terminal(row.state)||row.state==='review')return;
        }
      }
      db.complete(id,row.started?'review':'failed',{...outcome,output:redact(outcome?.output),errors:redact(outcome?.errors),
        code:1,reason:messages(error)},[row.state]);
    }
  }

  async function enqueue(db,kind,args,finishWith){
    if(process.env.UNITY_QUEUE_TICKET)throw Error('Nested tickets would deadlock. Use the owned script directly.');
    const spec=dispatchSpec(kind,args);
    if(process.env.UNITY_QUEUE_PREPARING_TEST&&(spec.test||spec.listener||spec.kind==='open'||spec.releaseHost))
      throw Error('Preparation cannot run tests or control Play Mode.');
    if(finishWith!==undefined){
      if(kind!=='verify'||!spec.test||!spec.build)throw Error('Only a registered test can accompany a final compile.');
      db.heldFinish(finishWith,spec.mask);
    }
    if(Buffer.byteLength(JSON.stringify({kind,args}))>16384)throw Error('Use a project test script for large requests.');
    const payload=JSON.stringify({kind,args,contract:contract(spec)});
    const input=spec.test?entryRevision(spec):undefined;
    const token=randomBytes(32).toString('hex');
    // Reserve the real FIFO position before any asynchronous preparation.
    // Publishing new prerequisites would invalidate the version being verified.
    let guard;
    if(spec.latest){
      const items=await readManifest(process.stdin);
      const parent=finishWith===undefined?db.mine(spec.latest):db.heldFinish(finishWith,spec.mask);
      if(finishWith===undefined&&!db.finalizing(parent))
        throw Error('Register during final compile or listener restoration. For a held batch use finish <id> compile --submit-verify <scope> --follow-latest <test>. A completed finish cannot accept a new manifest.');
      guard=captureManifest(roots,masks,spec.mask&parent.mask,spec.build,items,
        role=>revision({kind:'compile',mask:masks[role],test:true}));
    }
    const follower=kind==='verify'&&spec.test?
      db.create({...spec,token,version:input,followFinish:true,guard,finishWith}):undefined;
    if(follower){
      const warning=verificationInfo(db.verification(follower))?.warning;
      if(warning)console.error('Editor queue',follower,warning);
    }
    if(!follower&&spec.test&&prepareTest){
      await preparation.before(spec,describe,async(name,argv)=>{
        const ticket=await enqueue(db,name,argv);
        console.error('Editor preparation',ticket);
        const deadline=Date.now()+waitSeconds*1000;
        for(;;){
          const row=db.mine(ticket);
          if(row.state==='succeeded')return;
          if(terminal(row.state)||row.state==='review'||Date.now()>=deadline)
            throw Error('Check preparation ticket '+ticket+' ('+row.state+'). Test not submitted.');
          db.reap();
          await pause(1000);
        }
      });
      if(entryRevision(spec)!==input)throw Error('Test entry changed during preparation. Submit again.');
    }
    if(!follower)db.reap();
    if(spec.file&&!spec.test&&spec.kind!=='open'){
      const edit=db.editAhead(spec.mask);
      if(edit)console.error('This operation binds to current disk inputs. Edit ticket '+edit.id+
        ' is pending in this scope. Submit after it finishes to avoid a stale result.');
    }
    const bytes=kind==='patch'?await readPatch(process.stdin):null;
    const patch=bytes?preparePatch(roots,masks,spec.mask,bytes):null;
    if(patch){
      const conflicts=patchConflicts(db,owner,patch.files);
      if(conflicts.length)console.error('Other file declarations. Check files before committing.',
        JSON.stringify(conflicts.slice(0,8)),conflicts.length,'total');
    }
    const version=patch?.version??(spec.test?input:spec.kind==='compile'?entryRevision(spec):revision(spec));
    const id=follower??db.create({...spec,token,version});
    await launchWorker(db,id,token,payload,bytes,finishWith);
    if(follower){
      const pending=await preparation.preview(spec);
      if(pending)console.error('Editor queue',id,'Test prerequisites not confirmed at submission.'+pending.detail+
        ' The ticket keeps its place. Rechecking at admission. Do not prepare from a held Editor.');
    }
    return id;
  }

  async function launchWorker(db,id,token,payload,bytes,finishWith,recovery=false){
    try{
      const worker=spawn(process.execPath,['--import',preload,entry,...entryArgs,'_worker',id],{
        windowsHide:true,detached:true,stdio:bytes?['pipe','ignore','ignore']:'ignore',
        env:{...process.env,UNITY_QUEUE_WORK:payload,UNITY_QUEUE_PROOF:token}
      });
      const spawned=once(worker,'spawn');
      if(bytes){
        const sent=finished(worker.stdin);
        worker.stdin.end(bytes);
        await Promise.all([spawned,sent]);
      }else await spawned;
      worker.unref();
    }catch(error){
      if(recovery){
        if(db.ownsWorker(id,token))db.complete(id,'review',{reason:'Recovery worker did not start.'},['running']);
        throw error;
      }
      db.complete(id,'failed',{reason:messages(error)},['queued']);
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
  async function beginWrite(db,mask,confirm=confirmWriter){
    if(process.env.UNITY_QUEUE_TICKET)throw Error('A test cannot start its own parallel edit.');
    // A detached command may outlive its chat. No waiter can acquire a write
    // lease later, after the requesting turn has already been interrupted.
    db.reap();
    function blocked(row){
      const blockingHold=row?.state==='held'?heldView(db,row.id):undefined;
      return {state:'blocked',blockedBy:row?.id,blockingState:row?.state,blockingHold,blockingReview:reviewBlocker(db,row),
        compileNotices:notices(db,mask),
        reason:(blockingHold?'Editor reserved by #'+blockingHold.seq+'. ':'Direct writes require a free source window. ')+
          'Use submit patch to queue independent source edits.'};
    }
    const blocker=db.writeBlocker(mask);
    if(blocker)return blocked(blocker);
    const needed=mask&~db.sharedMask();
    if(needed)await confirm(needed);
    const id=db.create({kind:'write',mask,token:randomBytes(32).toString('hex'),version:null});
    if(!id)return blocked(db.writeBlocker(mask));
    return info(db,db.read(id));
  }

  async function wait(db,id,seconds,raw=false,throughReview=false){
    if(!Number.isInteger(seconds)||seconds<0||seconds>86400)throw Error('Wait seconds must be in 0..86400.');
    const until=Date.now()+seconds*1000;
    const reported=new Set();
    let last='',polls=0,nextTiming=0;
    for(;;){
      if(polls++%10===0)db.reap();
      const row=db.mine(id),done=terminal(row.state)||['review','held','ready'].includes(row.state);
      const summary=info(db,row,true,done||polls%10===1||Date.now()>=until);
      if(!done||raw)warnNotices(summary.compileNotices,reported);
      for(const request of summary.sectionRequests??[])if(!reported.has(request.id)){
        reported.add(request.id);
        console.error('File request while waiting. Review with files before taking a ticket.',JSON.stringify(request));
      }
      if(summary.review)console.error('Editor queue review',JSON.stringify(summary.review));
      if(done){
        const result=db.result(id);
        if(raw){
          if(result.output)process.stdout.write(result.output.endsWith('\n')?result.output:result.output+'\n');
          if(result.errors)process.stderr.write(result.errors);
          if(row.reason)console.error(row.reason);
          if(summary.protectedChanges)console.error(JSON.stringify({protectedChanges:summary.protectedChanges}));
          if(summary.prerequisites)console.error(JSON.stringify({prerequisites:summary.prerequisites}));
        }else{
          if(row.kind==='migration')for(const c of summary.compilers){
            const set=c.diagnostics?.locations;
            if(set)c.diagnostics.locations=errorReceipt(db,id,[c.side,'--pass',String(set.pass)]);
          }
          print({...summary,...result});
        }
        return row.code??0;
      }
      if(throughReview&&summary.blockingReview&&!reported.has(summary.blockedBy)){
        reported.add(summary.blockedBy);
        console.error('Waiting through review. Do not preempt the holder.',JSON.stringify(summary.blockingReview));
      }
      if(Date.now()>=until||!throughReview&&summary.blockingState==='review'){
        print(summary);
        return 3; // the ticket remains valid, including when the waiting conversation closes
      }
      for(const c of summary.compilers)if(c.diagnostics&&!reported.has(c.side)){
        reported.add(c.side);
        console.error('Editor queue',id,c.side,'read-only compiler result',JSON.stringify(c.diagnostics));
      }
      for(const r of summary.repairs??[])if(r.state==='open'&&!reported.has(r.pass)){
        reported.add(r.pass);
        console.error('Editor queue',id,'optional one-file repair',JSON.stringify(r));
      }
      const progress=[row.state,row.reason,summary.blockedBy,holdMessage(summary.blockingHold),...summary.compilers.map(c=>
        [c.side,c.phase,c.timing?.cliStatus,c.editorCheck&&'editor='+c.editorCheck,c.timing?.step,c.pid?'pid='+c.pid:'',c.reason,
          c.timing?.step&&c.timing.lastUnmet?'last unmet: '+c.timing.lastUnmet:'',
          c.timing?.peerCheck?.step,c.timing?.peerCheck?.step&&c.timing.peerCheck.lastUnmet?
            'last unmet: '+c.timing.peerCheck.lastUnmet:''].filter(Boolean).join(' '))].filter(Boolean).join(' ');
      const now=clockMs();
      if(progress!==last||now>=nextTiming&&summary.compilers.some(c=>c.timing?.step||c.timing?.peerCheck?.step)){
        const times=summary.compilers.filter(c=>c.timing).map(c=>c.side+' '+compilerDurations(c.timing));
        console.error('Editor queue',id,progress.trim(),...times);
        last=progress;
        nextTiming=now+15000;
      }
      await pause(500);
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
    try{
      if(process.env.UNITY_QUEUE_TICKET){
        owned(db,dispatchSpec(kind,args).mask);
        return;
      }
      const id=await enqueue(db,kind,args);
      process.exitCode=await wait(db,id,waitSeconds,true);
    }finally{db.close();}
    process.exit(process.exitCode);
  }

  async function main([action,id,...args],store){
    if(!action||action==='help'){
      console.log('Scopes: '+Object.keys(masks).join(', ')+' (default '+defaultScope+')\n'+
        'run|submit compile [scope] [--isolated] | probe [scope] | [verify <scope>] script <Tools file> [args...] '+Object.keys(actions).filter(k=>k!=='script').join(' ')+'\n'+
        'run|submit verify <scope> --follow-latest <finish id> <test> (JSON array on stdin: side/path with optional sha256 and reviewLines, or absent. Extra hashOnly assets require sha256 or absent)\n'+
        'finish <held id> compile --submit-verify <scope> [--follow-latest] <test> (returns verification ticket immediately, manifest on stdin for --follow-latest)\n'+
        'plan [verify <scope>] <test action> [args...] (offline, includes registered scripts, no ticket)\n'+
        'publish status | scan|begin [scope] [--module <path>] | check <id> | verify <id> <review> | release <id> | recover <id> <owner> --verified [--accept-index <handoff>]\n'+
        '  check/verify options: [--core <role> | --pin <commit> [--consumer <role> <path> | --no-consumer <role>]...] [--reviewed-shared]\n'+
        'reviews | reviews watch <id> [seconds] (read-only) | reviews ack <id> (owner response, no release)\n'+
        'holds (read-only, direct waiters) | progress <held id> preparing|editing|reviewing [done total] (owner only, no extension)\n'+
        'errors <id> [<role> [--pass N] [--offset N] [--limit 1..512]] (read-only, owner only)\n'+
        'notices [scope] (read-only C# failures) | files written <held id> <scope> <Assets/file.cs...|->\n'+
        'files [check|claim|share|release <scope> [--tag <task>] <file...|->] (advisory, 24h, use - for JSON paths)\n'+
        'files lines <role> <file> <lines> [--existing] | files propose <role> <file> <lines> --tag <task> [--existing] | files accept|review|close <section id>\n'+
        'begin both --migration [--idle-listener <role> Assets/...unity] [--repair-root <role> Assets/<private sources>] [--wait]\n'+
        'handoff park <held migration> --verified (owner only, after settled pass)\n'+
        'handoff plan|accept <ticket> <original thread UUID> <tag|--ticket-only> [<review> --verified] (in successor, after confirmed transfer)\n'+
        'resume-migration <review id> --verified (owner only, expired editor time after a verified compiler pass)\n'+
        'recover-listener <review id> [--peer <original PID> Assets/...unity] --verified (owner only, failed idle startup)\n'+
        'repair <migration id> <open pass> (one reported C# file, patch JSON on stdin, final compile still required)\n'+
        'run|submit patch [scope] (UTF-8 JSON array on stdin, fields side/path/find/replace)\n'+
        'begin [scope] [--exclusive [--wait] [--isolated] | --migration [--wait]] | take <id> | checkpoint <id> | finish <id> [compile] | refresh [scope] | manual [scope] | status [id|--recent] | wait <id> [seconds] [--through-review] | cancel <id> | resolve <id> --verified | recover-write <id> <owner> <interrupted-at seconds> --verified');
      return 0;
    }
    if(action==='plan'){
      const spec=describe(id,args);
      if(!spec.test)throw Error('Use plan [verify <scope>] script <Tools file> [args...] or a registered test.');
      print({kind:spec.kind,editors:scopeName(spec.mask),compile:scopeName(spec.build)??'idle selected Editors',
        listenerCandidates:roles.filter(role=>inspectHost&&spec.allowHost&&(masks[role]&spec.mask&~(spec.build??0))),
        releasable:spec.release,watch:spec.watch});
      return 0;
    }
    if(action==='files'&&id==='lines'){
      const plan=await inspectLines(roots,args);
      const result=Queue.snapshot(db=>linePreview(db,owner,plan));
      print(Array.isArray(result)?linePreview(null,owner,plan):result);
      return 0;
    }
    if(action==='handoff'&&id==='plan'){
      const read=db=>handoff(db,roles,[id,...args]);
      const plan=store?read(store):Queue.snapshot(read);
      if(Array.isArray(plan))throw Error('No queue history.');
      print(plan);
      return 0;
    }
    if(action==='errors'){
      const read=db=>errorReceipt(db,id,args);
      const result=store?read(store):Queue.snapshot(read);
      if(Array.isArray(result))throw Error('No recorded queue history.');
      print(result);
      return 0;
    }
    if(action==='notices'){
      if(args.length||!Object.hasOwn(masks,id??defaultScope))throw Error('Use notices [scope].');
      print(Queue.snapshot(db=>notices(db,masks[id??defaultScope])??[]));
      return 0;
    }
    if(action==='reviews'&&id==='watch'){
      const [ticket,seconds='3600']=args;
      if(!ticket||args.length>2||!/^\d+$/.test(seconds)||Number(seconds)>86400)
        throw Error('Use reviews watch <own ticket> [seconds in 0..86400].');
      const until=clockMs()+Number(seconds)*1000;
      for(;;){
        const read=db=>{
          const row=db.mine(ticket);
          return {id:ticket,seq:row.seq,state:row.state,review:reviewView(db,row,roles,owner)};
        };
        const current=store?read(store):Queue.snapshot(read);
        if(Array.isArray(current))throw Error('No recorded queue history.');
        if(current.review||terminal(current.state)){print(current);return current.review?3:0;}
        const ms=until-clockMs();
        if(ms<=0){print(current);return 3;}
        await pause(Math.min(ms,5000));
      }
    }
    if(action==='reviews'&&id!=='ack'){
      if(id!==undefined)throw Error('Use reviews or reviews ack <ticket>.');
      const read=db=>reviews(db,roles,scopeName,owner);
      print(store?read(store):Queue.snapshot(read));
      return 0;
    }
    if(action==='holds'){
      if(id!==undefined)throw Error('Use holds to inspect all open edit batches and their direct waiters.');
      print(Queue.snapshot(db=>holdSnapshot(db,scopeName)));
      return 0;
    }
    if(action==='publish'&&id==='scan'){
      const result=await scanPublication(roots,args);
      print(result);
      return result.conflicts.length?3:0;
    }
    const db=store??new Queue();
    try{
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
      if(action==='progress'){
        if(process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
          throw Error('Report edit progress from the holding conversation.');
        reportProgress(db,owner,id,args);
        print(heldView(db,id)??{id,state:db.read(id).state});
        return 0;
      }
      if(action==='publish'){
        const result=await publicationCommand(db,roots,owner,id?[id,...args]:[]);
        print(result);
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
        if(['propose','accept','review','close'].includes(id)){
          print(await sectionCommand(db,roots,owner,[id,...args]));
          return 0;
        }
        const result=await fileCommand(db,roots,owner,id?[id,...args]:[]);
        const sections=sectionList(db,owner,Date.now(),result.files);
        if(sections.length)result.sections=sections;
        result.activeContacts=fileWaits(db,roles,owner,result);
        const affected=result.files??result.changed;
        const relevant=notices(db)?.filter(n=>n.mine||affected?.some(f=>f.side===n.side&&
          n.errors.some(e=>e.path.toLowerCase()===f.path.toLowerCase())));
        if(relevant?.length)result.compileNotices=relevant;
        print(result);
        return result.conflicts?.length?3:0;
      }
      if(action==='admit-offline'){
        if(args.length!==2)throw Error('Use admit-offline <active> <remaining> <worker MiB>.');
        print(db.admitOffline(Number(id),Number(args[0]),Number(args[1])));
        return 0;
      }
      if(action==='_worker'){
        const payload=JSON.parse(process.env.UNITY_QUEUE_WORK);
        const token=process.env.UNITY_QUEUE_PROOF;
        delete process.env.UNITY_QUEUE_WORK;
        delete process.env.UNITY_QUEUE_PROOF;
        const spec=['recover-listener','resume-migration'].includes(payload.kind)?{kind:'migration',mask:payload.recovery.mask??3,recovery:payload.recovery}:
          dispatchSpec(payload.kind,payload.args);
        const worker=spec.recovery?undefined:workerContext(entry,entryArgs,id,token,payload);
        if(worker)worker.policyChanged=payload.contract!==contract(spec);
        if(spec.kind==='patch')spec.bytes=worker?.bytes?Buffer.from(worker.bytes):await readPatch(process.stdin);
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
          const ticket=await enqueue(db,id,args);
          if(action==='run')return await wait(db,ticket,waitSeconds,true);
          print(info(db,db.read(ticket)));
          break;
        }
        case 'manual':
          print(await refreshState(describe('write',id?[id,...args]:[]).mask));
          break;
        case 'refresh':
          return await wait(db,await enqueue(db,'compile',id?[id,...args]:[]),waitSeconds,true);
        case 'begin':{
          if(['--exclusive','--migration'].includes(id)){args.unshift(id);id=defaultScope;}
          if(args[0]==='--migration')describe('migration',[id,...args.slice(1)]);
          else if(args.length){
            const flags=args.slice(1);
            if(!['--exclusive','--migration'].includes(args[0])||new Set(flags).size!==flags.length||
               flags.some(f=>f!=='--wait'&&!(f==='--isolated'&&args[0]==='--exclusive')))
              throw Error('Use begin [scope] [--exclusive [--wait] [--isolated] | --migration [--wait]].');
          }
          if(!args.length){
            const batch=await beginWrite(db,describe('write',id?[id]:[]).mask);
            print(batch);
            return batch.state==='held'?0:3;
          }
          const ticket=await enqueue(db,args[0]==='--migration'?'migration':'edit',[id,...args.slice(1)]);
          return await wait(db,ticket,waitSeconds);
        }
        case 'take':
          if(args.length)throw Error('Use take <ready id>.');
          db.take(id);
          return await wait(db,id,waitSeconds);
        case 'repair':{
          if(!id||args.length!==1||process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
            throw Error('Use repair <migration id> <open pass> from the owning conversation.');
          db.mine(id);
          print(await repairSource(db,id,args[0],await readPatch(process.stdin),{roots,masks},services));
          break;
        }
        case 'checkpoint':
          if(args.length)throw Error('Use checkpoint <migration id>.');
          db.requestMigration(id,'checkpoint');
          return await wait(db,id,waitSeconds);
        case 'finish':
          if(args[0]==='compile'&&args[1]==='--submit-verify'){
            const verify=args.slice(2);
            // Use the ordinary verify payload in the worker. The parent is
            // supplied once and manifest data never travels in arguments.
            if(verify[1]==='--follow-latest')verify.splice(2,0,id);
            const ticket=await enqueue(db,'verify',verify,id);
            print(info(db,db.mine(ticket)));
            break;
          }
          if(args.length&&!(args.length===1&&args[0]==='compile'))throw Error('Use finish <id> [compile [--submit-verify <scope> [--follow-latest] <test>]].');
          if(db.mine(id).kind==='migration'){
            if(!args.length)throw Error('Migration requires finish <id> compile.');
            db.requestMigration(id,'final');
            return await wait(db,id,waitSeconds);
          }
          if(db.mine(id).kind==='write'){
            // Release first. Two writers requesting compilation must never wait
            // on one another while either still owns a partial batch.
            const mask=db.releaseWrite(id);
            if(!args.length){print(info(db,db.read(id)));break;}
            const side=Object.keys(masks).find(name=>masks[name]===mask);
            const ticket=await enqueue(db,'compile',[side]);
            return await wait(db,ticket,waitSeconds);
          }
          db.finishEdit(id,args[0]==='compile');
          return await wait(db,id,waitSeconds);
        case 'status':
          if(!id||id==='--recent'){
            warnNotices(notices(db)?.filter(n=>n.mine||n.compiledByMe));
            const requests=requestsForMe(db);
            if(requests)console.error('Review incoming file requests with files.',JSON.stringify(requests));
          }
          if(id==='--recent')print(db.list().filter(row=>row.owner===owner).map(row=>info(db,row,false)));
          else print(id?info(db,db.read(id)):db.list().filter(row=>!row.finished).map(row=>info(db,row,false)));
          break;
        case 'wait':{
          const through=args.at(-1)==='--through-review';
          if(through)args.pop();
          if(args.length>1)throw Error('Use wait <id> [seconds] [--through-review].');
          return await wait(db,id,Number(args[0]??waitSeconds),false,through);
        }
        case 'cancel':db.cancel(id);print(info(db,db.read(id)));break;
        case 'recover-write':{
          if(args.length!==3||args[2]!=='--verified'||!/^\d{10}$/.test(args[1]))
            throw Error('Use recover-write <id> <owner hash> <interrupted-at UTC seconds> --verified after checking the original turn.');
          db.recoverLateWrite(id,args[0],Number(args[1]));
          print(info(db,db.read(id)));
          break;
        }
        case 'resolve':{
          const row=db.read(id);
          if(row.owner!==owner&&db.sql('SELECT 1 FROM ticket_handoffs WHERE id=?').get(id))
            throw Error('This ticket was handed over. Only its current owner can resolve it.');
          if(row.state!=='review'||args[0]!=='--verified'||db.hasLiveProcess(row))
            throw Error('Only resolve a stopped, manually verified interrupted ticket.');
          const states=await inspectEditors(row.mask);
          const reason=obstacle({kind:'script',test:true,allowHost:true},states);
          if(reason)throw Error(reason);
          const recovery='Verified recovery after interruption.'+(row.reason?' Original issue: '+row.reason:'');
          if(!db.complete(id,'failed',{...db.result(id,row.owner),reason:recovery,reviewOwner:row.owner},['review']))
            throw Error('Ticket has already changed.');
          print(info(db,db.read(id)));
          break;
        }
        default:throw Error('Unknown queue operation. See help.');
      }
      return 0;
    }finally{if(!store)db.close();}
  }

  async function run(argv){
    try{process.exitCode=await main(argv);}
    catch(error){console.error(messages(error));process.exitCode=1;}
  }
  return {Queue,nativeJob,nativePending,releaseEditor,services,queueEntry,work,beginWrite,run,main,owner,info,dispatchSpec};
}
