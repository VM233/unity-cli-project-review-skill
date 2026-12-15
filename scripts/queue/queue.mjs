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
import {preparePatch,publishPatch,readPatch} from './source-patch.mjs';
import {startEvidence,finishEvidence} from './test-evidence.mjs';
import {clockMs,verifyEditors,waitForNextProbe} from './compiler-timing.mjs';
import {testPreparation} from './test-preparation.mjs';
import {listenerHandoff,outsidePlay,idlePlay} from './listener.mjs';

const canonical=root=>{
  if(!path.isAbsolute(root))throw Error('Specify an absolute Unity project root.');
  const dir=fs.realpathSync.native(root);
  for(const sub of ['Assets','Packages','ProjectSettings']){
    if(!fs.lstatSync(path.join(dir,sub)).isDirectory())throw Error('Invalid project root '+dir);
  }
  return dir;
};
export const projectRoot=canonical;

export function createEditorQueue({projects,entry,entryArgs=[],directory,actions={},inspectHost,prepareTest,checkStorage=()=>{}}){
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
  const {Queue,nativeJob,nativePending}=createStore(folder,masks[defaultScope]);
  const services=createRuntime({roots,masks,names,primary,actions,defaultScope,inspectHost});
  const preparation=testPreparation(prepareTest,roots,masks,actions);
  const {describe,revision,entryRevision,loadedRevision,pendingSources,refreshState,
    inspectEditors,obstacle,pause}=services;

  const waitSeconds=3600;
  const checkInterval=5000;
  const print=value=>console.log(JSON.stringify(value));
  const scopeName=mask=>Object.keys(masks).find(role=>masks[role]===mask);
  function dispatchSpec(kind,args){
    const spec=describe(kind,args);
    // A standalone stop still targets just the host. Reserve its peer for
    // the safety check and transition, including already registered adapters.
    if(spec.releaseHost&&roles.length===2&&spec.mask!==3)
      return {...spec,guardPeer:scopeName(spec.mask),mask:3};
    return spec;
  }
  const redact=value=>String(value??'').replace(/("(?:jobAccessToken|job_access_token|buildJobAccessToken|cleanupToken|cleanup_token)"\s*:\s*")[^"]*/gi,'$1[redacted]');
  const messages=error=>redact(error?.message??error).slice(0,1200);

  function info(db,row){
    const blocking=terminal(row.state)?null:db.blocker(row);
    const window=db.window(row.id);
    return {id:row.id,seq:row.seq,owner:row.owner,mine:row.owner===owner,kind:row.kind,
      editors:scopeName(row.mask),state:row.state,reason:row.reason,code:row.code,
      queuedAt:row.created,startedAt:row.started,finishedAt:row.finished,version:row.version,
      expiresAt:row.state==='ready'?Number(row.requested):undefined,
      loaded:window?.loaded??null,pendingSources:window?.pending===1?true:row.finished?false:null,
      workerPid:row.pid,childPid:row.child,compilers:db.compilers(row.id),...db.testReport(row.id),
      listener:db.listener(row.id),nativePending:row.requested==='native',
      blockingSource:blocking?'ticket':row.reason?.includes(idlePlay)?'idle-listener':
        row.reason?.includes(outsidePlay)?'outside-queue-play':undefined,
      blockedBy:blocking?.id,blockedBySeq:blocking?.seq,blockedByKind:blocking?.kind,blockingState:blocking?.state};
  }

  // Called only by the directly launched Node script after it has joined its
  // users of this Editor and restored the original listener or Edit state.
  // Freeze native submissions before the first asynchronous observation.
  async function releaseEditor(side,store,id=process.env.UNITY_QUEUE_TICKET,token=process.env.UNITY_QUEUE_PROOF,runtime=services){
    if(!id||!token)throw Error('A running test ticket is required.');
    const db=store??new Queue();
    let reserved=false,drift=false;
    try{
      const plan=db.reserveRelease(id,token,side);
      reserved=true;
      const {file,keep,before}=plan;
      const paired={kind:'script',test:true,mask:3,file,allowHost:plan.allowHost,build:plan.build};
      const current=loadedRevision(await runtime.refreshState(3));
      if(current!==plan.loaded||runtime.revision(paired)!==plan.version||runtime.assemblies(3)!==plan.assemblies){
        drift=true;
        throw Error('Test inputs changed before release. Discard the measurements.');
      }
      const states=await runtime.inspectEditors(3);
      const reason=obstacle(paired,states,before);
      if(reason)throw Error('Cannot release Editor. '+reason);
      for(const role of roles){
        const old=before.find(s=>s.side===role),now=states.find(s=>s.side===role);
        if(!old||!now||old.dirty!==false||now.dirty!==false||now.playing!==old.playing||
           now.scene!==old.scene||!Number.isInteger(old.pid)||now.pid!==old.pid||
           (now.playing&&(!old.idleHost||!now.idleHost)))
          throw Error('Restore the original clean Editor and idle listener before release.');
      }
      const evidence=plan.log?[finishEvidence(roots[side],plan.log)]:[];
      const guard=JSON.stringify({roots:[roots[keep.side]],file,mask:keep.mask,
        version:keep.version,assemblies:keep.assemblies});
      db.releaseSide(id,token,evidence);
      reserved=false;
      process.env.UNITY_QUEUE_TEST_INPUTS=guard;
      return {released:side,editors:keep.side};
    }catch(error){
      if(reserved)db.abortRelease(id,token,drift);
      throw error;
    }finally{if(!store)db.close();}
  }

  async function work(db,id,token,spec,runtime={...services,checkStorage}){
    if(!db.register(id,token))return;
    let outcome;
    try{
      const job=db.mine(id);
      if(spec.mask!==job.mask||spec.kind!==job.kind)throw Error('Queue request identity changed.');
      const limit=job.created+30*60*1000;
      const interactive=['edit','migration'].includes(spec.kind)&&!spec.offer;
      async function acquire(){
        while(!db.claim(id,token)){
          if(!['queued','waiting'].includes(db.read(id).state))return false;
          if(interactive)throw Error('Editor reserved. Retry begin when ready. No edit was granted.');
          if(Date.now()>=limit)throw Error('Queue wait expired before dispatch.');
          db.reap();
          await runtime.pause(500);
        }
        return true;
      }
      let before,loaded;
      for(;;){
        if(db.read(id).state!=='checking'&&!await acquire())return;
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
          if(interactive)throw Error('Finish source batch '+writer.id+' before retrying begin.');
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
      if(spec.storage||spec.test||actions[spec.kind]?.storage)runtime.checkStorage();
      if(spec.kind==='patch'){
        // Only publication needs the Editor to remain in stable Edit Mode.
        // Recheck every target before writing any part of the batch.
        await runtime.refreshState(job.mask);
        let plan;
        try{
          plan=preparePatch(roots,masks,job.mask,spec.bytes);
          if(plan.version!==job.version)throw Error('Source changed since submission.');
        }catch(error){
          db.complete(id,'stale',{reason:messages(error)+' Patch not applied.'},['checking']);
          return;
        }
        if(Date.now()>=limit)throw Error('Patch expired before publication.');
        if(!db.start(id,token,plan.version))return;
        db.complete(id,'succeeded',publishPatch(plan));
        return;
      }
      if(spec.test&&prepareTest&&!await preparation.ready(spec)){
        db.complete(id,'stale',{reason:'Test prerequisites changed before admission. Resubmit for preparation.'},['checking']);
        return;
      }
      let version=runtime.revision(spec);
      if(spec.kind!=='compile'&&job.version!==(spec.test?entryRevision(spec):version)){
        const sourceOnly=!spec.test&&pendingSources(job.version,version);
        const detail=sourceOnly?'Source files in the selected Editor scope changed':
          spec.test?'The queued test entry changed':'Versioned Editor inputs changed';
        db.complete(id,'stale',{reason:detail+' while waiting. Review the current revision before resubmitting.'},['checking']);
        return;
      }
      if(Date.now()>=limit)throw Error('Editor admission expired before dispatch.');
      if(spec.offer){
        const expires=Date.now()+60000;
        if(!db.offer(id,token,expires))return;
        while(db.read(id).state==='ready'){
          if(Date.now()>=expires){db.reap();break;}
          await runtime.pause(500);
        }
        if(db.read(id).state!=='checking')return;
        const issue=obstacle(spec,await runtime.inspectEditors(job.mask),before);
        if(issue)throw Error('Editor changed while awaiting confirmation: '+issue);
      }
      let handoff;
      if(spec.kind==='migration'){
        loaded=loadedRevision(await runtime.refreshState(job.mask));
        if(spec.listener){
          // Re-read both identities, saved scenes and host occupancy after
          // taking the offer and verifying manual refresh, just before stop.
          const current=await runtime.inspectEditors(job.mask);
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
      if(!handoff&&!db.start(id,token,version))return; // cancellation won the final race
      const child=(pid,progress)=>db.child(id,pid,progress);
      const observers=new Map();
      const now=runtime.now??clockMs;
      const budget={pendingBytes:()=>db.pendingBytes(),observers,editors:before,now};
      let logs=[],plan;
      function requireKnownCompile(result){
        if(result.uncertain){
          outcome={...result,output:redact(result.output)};
          throw Error(result.reason);
        }
        return result;
      }
      async function awaitStable(phase){
        if(observers.size){
          const states=await verifyEditors({
            sides:roles.filter(side=>masks[side]&job.mask),observers,now,sleep:runtime.pause,interval:checkInterval,
            read:async(side,step)=>{
              const current=await runtime.inspectEditors(masks[side],(role,key,state)=>{
                if(role===side&&!state)step(key);
              });
              const editor=current.find(s=>s.side===side);
              if(!editor)throw Error('Missing Editor check for '+side);
              return editor;
            },
            issue:editor=>obstacle(spec,[editor],before),
            note:issue=>db.note(id,issue?phase+': '+issue:'')
          });
          db.note(id,'');
          return states;
        }
        const deadline=now()+180000;
        for(;;){
          const started=now();
          const states=await runtime.inspectEditors(job.mask);
          const issue=obstacle(spec,states,before);
          if(!issue){db.note(id,'');return states;}
          db.note(id,phase+': '+issue);
          if(now()>=deadline)throw Error(phase+': '+issue);
          await waitForNextProbe(started,checkInterval,deadline,runtime.pause,now);
        }
      }
      if(spec.kind==='probe'){
        db.complete(id,'succeeded',{code:0,output:JSON.stringify(before)});
        return;
      }
      if(spec.kind==='migration'){
        // The intermediate compiler errors belong to this migration. The
        // current checkout is not a valid input to any other refresh until
        // the final compile passes. Source-only writers may still proceed.
        const deadline=Date.now()+1800000;
        if(!handoff)db.publish(id,token,loaded);
        const inputs={kind:'compile',mask:job.mask};
        for(;;){
          const request=db.read(id);
          if(Date.now()>=deadline)throw Error('Migration incomplete. Verify the source and repair before resolving.');
          if(request.state==='held'){await runtime.pause(500);continue;}
          if(request.state!=='finishing')return;
          const writer=db.writer(job.mask);
          if(writer){
            db.note(id,'Waiting for source batch '+writer.id);
            db.reap();
            await runtime.pause(500);
            continue;
          }
          await awaitStable('Migration compile');
          const written=runtime.revision(inputs);
          const result=requireKnownCompile(await runtime.compile(job.mask,child,budget));
          outcome=result;
          await awaitStable('Waiting for migration reload');
          if(runtime.revision(inputs)!==written)throw Error('Inputs changed during migration compile.');
          const output=redact(result.output);
          if(request.requested==='final'&&result.code===0){
            if(handoff)await handoff.finish();
            db.complete(id,'succeeded',{code:0,output});
            return;
          }
          db.resumeMigration(id,token,{code:result.code,output,reason:request.requested==='checkpoint'?
            'Checkpoint complete. Migrate consumers and finish with compile.':'Final compile failed. Repair and retry finish with compile.'});
        }
      }
      if(spec.kind==='edit'){
        const releaseBy=Date.now()+30*60*1000;
        while(db.read(id).state==='held'){
          if(Date.now()>=releaseBy){
            if(db.complete(id,'review',{reason:'Edit batch left open. Verify the writer has finished before resolving.'},['held']))return;
            break;
          }
          await runtime.pause(500);
        }
        const request=db.read(id);
        if(request.state!=='finishing')return;
        await awaitStable('Waiting to finish edit');
        if(request.requested==='compile'){
          const inputs={kind:'compile',mask:job.mask};
          const written=runtime.revision(inputs);
          outcome=requireKnownCompile(await runtime.compile(job.mask,child,budget));
          if(runtime.revision(inputs)!==written)outcome={...outcome,code:1,stale:true};
        }else outcome={code:0};
      }else{
        // RecompileCommand explicitly refreshes the AssetDatabase, even when
        // automatic refresh is disabled. Never refresh an existing live listener.
        const idleMask=before.reduce((mask,s)=>s.playing?mask&~masks[s.side]:mask,job.mask);
        const build=spec.build??(spec.test?idleMask:0);
        const compilation=build?requireKnownCompile(await runtime.compile(build,child,budget)):null;
        outcome=compilation;
        if(!compilation?.code){
          if(build)await awaitStable('Waiting for reload after compilation');
          if(spec.test){
            const states=runtime.manualRequested?.(job.mask)!==false?await runtime.refreshState(job.mask):null;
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
          if(spec.test&&prepareTest&&!await preparation.ready(spec)){
            db.complete(id,'stale',{code:1,reason:'Test prerequisites changed during compilation. Test not started.'});
            return;
          }
          if((build||spec.test)&&runtime.revision(spec)!==version){
            db.complete(id,'stale',{code:1,reason:'Inputs changed during compilation. Test not started.'});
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
      const restored=await awaitStable('Restoring');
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
      const after=runtime.revision(spec);
      const observed=loaded&&loadedRevision(await runtime.refreshState(job.mask));
      const assemblies=budget.guard&&runtime.assemblies(job.mask);
      const pending=pendingSources(version,after);
      const drift=[];
      if(after!==version)drift.push(pending?'source files':'Editor inputs');
      if(loaded&&observed!==loaded)drift.push('import/compile counts '+loaded+' -> '+observed);
      if(budget.guard&&assemblies!==budget.guard.assemblies)drift.push('script assemblies');
      if(budget.guard&&db.window(id)?.pending===2)drift.push('pre-Play or release version check');
      if(outcome.stale||drift.length){
        db.complete(id,'stale',{...outcome,pending,code:1,reason:'Inputs changed while the Editor was in use ('+
          (drift.join(', ')||'compile')+'). Discard measurements.'});
      }else db.complete(id,outcome.code===0?'succeeded':'failed',outcome);
    }catch(error){
      const row=db.read(id);
      if(terminal(row.state))return;
      db.complete(id,row.started?'review':'failed',{...outcome,output:redact(outcome?.output),errors:redact(outcome?.errors),
        code:1,reason:messages(error)},[row.state]);
    }
  }

  async function enqueue(db,kind,args){
    if(process.env.UNITY_QUEUE_TICKET)throw Error('Nested tickets would deadlock. Use the owned script directly.');
    const spec=dispatchSpec(kind,args);
    if(process.env.UNITY_QUEUE_PREPARING_TEST&&(spec.test||spec.listener||spec.kind==='open'||spec.releaseHost))
      throw Error('Preparation cannot run tests or control Play Mode.');
    const payload=JSON.stringify({kind,args});
    if(Buffer.byteLength(payload)>16384)throw Error('Use a project test script for large requests.');
    const input=spec.test?entryRevision(spec):undefined;
    if(spec.test&&prepareTest){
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
    db.reap();
    const token=randomBytes(32).toString('hex');
    if(spec.file&&!spec.test&&spec.kind!=='open'){
      const edit=db.editAhead(spec.mask);
      if(edit)console.error('This operation binds to current disk inputs. Edit ticket '+edit.id+
        ' is pending in this scope. Submit after it finishes to avoid a stale result.');
    }
    const bytes=kind==='patch'?await readPatch(process.stdin):null;
    const version=bytes?preparePatch(roots,masks,spec.mask,bytes).version:
      spec.test?input:spec.kind==='compile'?entryRevision(spec):revision(spec);
    const id=db.create({...spec,token,version});
    try{
      const worker=spawn(process.execPath,[entry,...entryArgs,'_worker',id],{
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
      db.complete(id,'failed',{reason:messages(error)},['queued']);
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
    const blocker=db.writeBlocker(mask);
    if(blocker)return {state:'blocked',blockedBy:blocker.id,blockingState:blocker.state,
      reason:'Direct source writes must wait through Play exit and restoration. Use submit patch to queue independent source edits.'};
    const needed=mask&~db.sharedMask();
    if(needed)await confirm(needed);
    const id=db.create({kind:'write',mask,token:randomBytes(32).toString('hex'),version:null});
    if(!id)return {state:'blocked',blockedBy:db.writeBlocker(mask)?.id};
    return info(db,db.read(id));
  }

  async function wait(db,id,seconds,raw=false){
    if(!Number.isInteger(seconds)||seconds<0||seconds>86400)throw Error('Wait seconds must be in 0..86400.');
    const until=Date.now()+seconds*1000;
    let last='',polls=0;
    for(;;){
      if(polls++%10===0)db.reap();
      const row=db.mine(id),summary=info(db,row);
      if(terminal(row.state)||['review','held','ready'].includes(row.state)){
        const result=db.result(id);
        if(raw){
          if(result.output)process.stdout.write(result.output.endsWith('\n')?result.output:result.output+'\n');
          if(result.errors)process.stderr.write(result.errors);
          if(row.reason)console.error(row.reason);
        }else print({...summary,...result});
        return row.code??0;
      }
      if(Date.now()>=until||summary.blockingState==='review'){
        print(summary);
        return 3; // the ticket remains valid, including when the waiting conversation closes
      }
      const progress=[row.state,row.reason,summary.blockedBy,...summary.compilers.map(c=>
        [c.side,c.phase,c.timing?.step,c.pid?'pid='+c.pid:'',c.reason,
          c.timing?.step&&c.timing.lastUnmet?'last unmet: '+c.timing.lastUnmet:''].filter(Boolean).join(' '))].filter(Boolean).join(' ');
      if(progress!==last){console.error('Editor queue',id,progress.trim());last=progress;}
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

  async function main([action,id,...args]){
    if(!action||action==='help'){
      console.log('Scopes: '+Object.keys(masks).join(', ')+' (default '+defaultScope+')\n'+
        'run|submit compile [scope] | probe [scope] | [verify <scope>] script <Tools file> [args...] '+Object.keys(actions).filter(k=>k!=='script').join(' ')+'\n'+
        'plan [verify <scope>] script <Tools file> [args...] (offline, no ticket)\n'+
        'begin both --migration --idle-listener <role> Assets/...unity [--wait] (requires take)\n'+
        'run|submit patch [scope] (UTF-8 JSON array on stdin, fields side/path/find/replace)\n'+
        'begin [scope] [--exclusive|--migration [--wait]] | take <id> | checkpoint <id> | finish <id> [compile] | refresh [scope] | manual [scope] | status [id|--recent] | wait <id> [seconds] | cancel <id> | resolve <id> --verified | recover-write <id> <owner> <interrupted-at seconds> --verified');
      return 0;
    }
    if(action==='plan'){
      const spec=describe(id,args);
      if(spec.kind!=='script')throw Error('Use plan [verify <scope>] script <Tools file> [args...].');
      print({kind:spec.kind,editors:scopeName(spec.mask),compile:scopeName(spec.build)??'idle selected Editors',
        releasable:spec.release,watch:spec.watch});
      return 0;
    }
    const db=new Queue();
    try{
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
        const spec=dispatchSpec(payload.kind,payload.args);
        if(spec.kind==='patch')spec.bytes=await readPatch(process.stdin);
        await work(db,id,token,spec);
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
          if(args[0]==='--migration'&&args[1]==='--idle-listener')
            describe('migration',[id,...args.slice(1)]);
          else if(args.length&&(!['--exclusive','--migration'].includes(args[0])||args.length>2||args.length===2&&args[1]!=='--wait'))
            throw Error('Use begin [scope] [--exclusive|--migration [--wait]].');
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
        case 'checkpoint':
          if(args.length)throw Error('Use checkpoint <migration id>.');
          db.requestMigration(id,'checkpoint');
          return await wait(db,id,waitSeconds);
        case 'finish':
          if(args.length&&!(args.length===1&&args[0]==='compile'))throw Error('Use finish <id> [compile].');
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
          if(id==='--recent')print(db.list().filter(row=>row.owner===owner).map(row=>info(db,row)));
          else print(id?info(db,db.read(id)):db.list().filter(row=>!row.finished).map(row=>info(db,row)));
          break;
        case 'wait':return await wait(db,id,Number(args[0]??waitSeconds));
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
          if(row.state!=='review'||args[0]!=='--verified'||db.hasLiveProcess(row))
            throw Error('Only resolve a stopped, manually verified interrupted ticket.');
          const states=await inspectEditors(row.mask);
          const reason=obstacle({kind:'script',test:true,allowHost:true},states);
          if(reason)throw Error(reason);
          if(!db.complete(id,'failed',{...db.result(id,row.owner),reason:'Verified recovery after interruption.'},['review']))
            throw Error('Ticket has already changed.');
          print(info(db,db.read(id)));
          break;
        }
        default:throw Error('Unknown queue operation. See help.');
      }
      return 0;
    }finally{db.close();}

  }

  async function run(argv){
    try{process.exitCode=await main(argv);}
    catch(error){console.error(messages(error));process.exitCode=1;}
  }
  return {Queue,nativeJob,nativePending,releaseEditor,services,queueEntry,work,beginWrite,run,main,owner,info,dispatchSpec};
}
