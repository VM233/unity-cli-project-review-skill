// Shared cross-process queue. A binding describes one project or a group of Editors.
import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createStore,owner,terminal,digest} from './store.mjs';
import {createRuntime} from './runtime.mjs';

const canonical=root=>{
  if(!path.isAbsolute(root))throw Error('Specify an absolute Unity project root.');
  const dir=fs.realpathSync.native(root);
  for(const sub of ['Assets','Packages','ProjectSettings']){
    if(!fs.lstatSync(path.join(dir,sub)).isDirectory())throw Error('Invalid project root '+dir);
  }
  return dir;
};
export const projectRoot=canonical;

export function createEditorQueue({projects,entry,entryArgs=[],directory,actions={},inspectHost,checkStorage=()=>{}}){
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
  const {describe,revision,entryRevision,loadedRevision,pendingSources,refreshState,
    inspectEditors,obstacle,execute,compile,pause}=services;

  const waitSeconds=3600;
  const checkInterval=5000;
  const print=value=>console.log(JSON.stringify(value));
  const redact=value=>String(value??'').replace(/("(?:jobAccessToken|job_access_token|buildJobAccessToken|cleanupToken|cleanup_token)"\s*:\s*")[^"]*/gi,'$1[redacted]');
  const messages=error=>redact(error?.message??error).slice(0,1200);

  function info(db,row){
    const blocking=terminal(row.state)?null:db.blocker(row);
    const window=db.window(row.id);
    return {id:row.id,seq:row.seq,owner:row.owner,mine:row.owner===owner,kind:row.kind,
      editors:Object.keys(masks).find(role=>masks[role]===row.mask),state:row.state,reason:row.reason,code:row.code,
      queuedAt:row.created,startedAt:row.started,finishedAt:row.finished,version:row.version,
      expiresAt:row.state==='ready'?Number(row.requested):undefined,
      loaded:window?.loaded??null,pendingSources:!!window?.pending,
      workerPid:row.pid,childPid:row.child,compilers:db.compilers(row.id),
      blockedBy:blocking?.id,blockingState:blocking?.state};
  }

  async function work(db,id,token,spec,runtime={inspectEditors,revision,execute,compile,pause,checkStorage,refreshState,manualRequested:services.manualRequested}){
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
        before=await runtime.inspectEditors(job.mask);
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
      const version=runtime.revision(spec);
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
      if(spec.kind==='migration')loaded=loadedRevision(await runtime.refreshState(job.mask));
      if(!db.start(id,token,version))return; // cancellation won the final race
      const child=(pid,progress)=>db.child(id,pid,progress);
      function requireKnownCompile(result){
        if(result.uncertain){
          outcome={...result,output:redact(result.output)};
          throw Error(result.reason);
        }
        return result;
      }
      async function awaitStable(phase){
        const deadline=Date.now()+180000;
        for(;;){
          const issue=obstacle(spec,await runtime.inspectEditors(job.mask),before);
          if(!issue){db.note(id,'');return;}
          db.note(id,phase+': '+issue);
          if(Date.now()>=deadline)throw Error(phase+': '+issue);
          await runtime.pause(checkInterval);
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
        db.publish(id,token,loaded);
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
          const result=requireKnownCompile(await runtime.compile(job.mask,child));
          outcome=result;
          await awaitStable('Waiting for migration reload');
          if(runtime.revision(inputs)!==written)throw Error('Inputs changed during migration compile.');
          const output=redact(result.output);
          if(request.requested==='final'&&result.code===0){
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
          outcome=requireKnownCompile(await runtime.compile(job.mask,child));
          if(runtime.revision(inputs)!==written)outcome={...outcome,code:1,stale:true};
        }else outcome={code:0};
      }else{
        // RecompileCommand explicitly refreshes the AssetDatabase, even when
        // automatic refresh is disabled. Never refresh an existing live listener.
        const idleMask=before.reduce((mask,s)=>s.playing?mask&~masks[s.side]:mask,job.mask);
        const build=spec.build??(spec.test?idleMask:0);
        if(build){
          const compilation=requireKnownCompile(await runtime.compile(build,child));
          outcome=compilation;
          if(!compilation.code){
            await awaitStable('Waiting for reload after compilation');
            if(spec.test&&runtime.manualRequested?.(job.mask)!==false)
              loaded=loadedRevision(await runtime.refreshState(job.mask));
            if(runtime.revision(spec)!==version){
              db.complete(id,'stale',{code:1,reason:'Inputs changed during compilation. Test not started.'});
              return;
            }
            if(loaded)db.publish(id,token,loaded);
            outcome=await runtime.execute(spec,id,token,child);
            outcome.errors='Compile: '+compilation.output+'\n'+(outcome.errors??'');
          }
        }else outcome=await runtime.execute(spec,id,token,child);
      }
      outcome.output=redact(outcome.output);
      outcome.errors=redact(outcome.errors);
      if(spec.kind==='compile')requireKnownCompile(outcome);
      if(outcome.code===75||db.read(id).requested==='native')
        throw Error('Native job outcome is uncertain. Check its original receipt.');
      // Keep ownership until the same Editor instances finish importing and
      // the runner's own Play / profiling cleanup has actually taken effect.
      await awaitStable('Restoring');
      const after=runtime.revision(spec);
      const changedEditor=loaded&&loadedRevision(await runtime.refreshState(job.mask))!==loaded;
      const pending=!!loaded&&pendingSources(version,after);
      if(outcome.stale||changedEditor||(after!==version&&!pending)){
        db.complete(id,'stale',{...outcome,code:1,reason:'Inputs changed while the Editor was in use. Discard measurements.'});
      }else db.complete(id,outcome.code===0?'succeeded':'failed',{...outcome,pending});
    }catch(error){
      const row=db.read(id);
      if(terminal(row.state))return;
      db.complete(id,row.started?'review':'failed',{...outcome,output:redact(outcome?.output),errors:redact(outcome?.errors),
        code:1,reason:messages(error)},[row.state]);
    }
  }

  async function enqueue(db,kind,args){
    if(process.env.UNITY_QUEUE_TICKET)throw Error('Nested tickets would deadlock. Use the owned script directly.');
    const spec=describe(kind,args);
    const payload=JSON.stringify({kind,args});
    if(Buffer.byteLength(payload)>16384)throw Error('Use a project test script for large requests.');
    db.reap();
    const token=randomBytes(32).toString('hex');
    if(spec.file&&!spec.test&&spec.kind!=='open'){
      const edit=db.editAhead(spec.mask);
      if(edit)console.error('This operation binds to current disk inputs. Edit ticket '+edit.id+
        ' is pending in this scope. Submit after it finishes to avoid a stale result.');
    }
    const version=spec.kind==='compile'||spec.test?entryRevision(spec):revision(spec);
    const id=db.create({...spec,token,version});
    try{
      const worker=spawn(process.execPath,[entry,...entryArgs,'_worker',id],{
        windowsHide:true,detached:true,stdio:'ignore',
        env:{...process.env,UNITY_QUEUE_WORK:payload,UNITY_QUEUE_PROOF:token}
      });
      await once(worker,'spawn');
      worker.unref();
    }catch(error){
      db.complete(id,'failed',{reason:messages(error)},['queued']);
      throw error;
    }
    return id;
  }

  async function beginWrite(db,mask,confirm=refreshState){
    if(process.env.UNITY_QUEUE_TICKET)throw Error('A test cannot start its own parallel edit.');
    // A detached command may outlive its chat. No waiter can acquire a write
    // lease later, after the requesting turn has already been interrupted.
    db.reap();
    const blocker=db.writeBlocker(mask);
    if(blocker)return {state:'blocked',blockedBy:blocker.id,blockingState:blocker.state};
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
        [c.side,c.phase,c.pid?'pid='+c.pid:'',c.reason].filter(Boolean).join(' '))].filter(Boolean).join(' ');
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
        owned(db,describe(kind,args).mask);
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
        'begin [scope] [--exclusive|--migration [--wait]] | take <id> | checkpoint <id> | finish <id> [compile] | refresh [scope] | manual [scope] | status [id|--recent] | wait <id> [seconds] | cancel <id> | resolve <id> --verified | recover-write <id> <owner> <interrupted-at seconds> --verified');
      return 0;
    }
    const db=new Queue();
    try{
      if(action==='_worker'){
        const payload=JSON.parse(process.env.UNITY_QUEUE_WORK);
        const token=process.env.UNITY_QUEUE_PROOF;
        delete process.env.UNITY_QUEUE_WORK;
        delete process.env.UNITY_QUEUE_PROOF;
        await work(db,id,token,describe(payload.kind,payload.args));
        return 0;
      }
      if(action==='_owned'){
        owned(db,describe(id,args).mask);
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
          if(args.length&&(!['--exclusive','--migration'].includes(args[0])||args.length>2||args.length===2&&args[1]!=='--wait'))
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
  return {Queue,nativeJob,nativePending,services,queueEntry,work,beginWrite,run,main,owner};
}
