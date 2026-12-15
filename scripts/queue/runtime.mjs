// Editor admission and readback through the official CLI. Projects supply optional actions.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {assemblyRevision,entryRevision,inputRevision} from './test-inputs.mjs';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {createUnityCliClient} from '../unity-cli-client.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {availableBytes,minimumFree,recoveredFree,waitForHeadroom} from './compile-budget.mjs';
import {clockMs,compilerTiming,editorWait,waitForNextProbe} from './compiler-timing.mjs';
import {listenerIssue,outsidePlay,idlePlay} from './listener.mjs';

// A launch guard, not a measurement of Unity's peak RSS. The cap is always
// one recompile per already owned Editor and at most two per paired ticket.
const memoryReason='Less than 4 GiB available. Recheck for 5 GiB across three 2-second samples.';
export function serialReason(roots,{serial=process.env.UNITY_QUEUE_SERIAL_COMPILE==='1',
  cpus=os.availableParallelism(),free=availableBytes()}={}){
  if(roots.length<2)return '';
  if(serial)return 'UNITY_QUEUE_SERIAL_COMPILE=1';
  if(cpus<2)return 'Only one logical CPU is available.';
  for(const [index,root] of roots.entries()){
    const relative=path.relative(root,roots[1-index]);
    if(!path.isAbsolute(relative)&&!relative.startsWith('..'+path.sep))return 'Overlapping project directories.';
  }
  for(const root of roots)for(const dir of ['Library','Temp','Library/Bee']){
    if(fs.lstatSync(path.join(root,dir),{throwIfNoEntry:false})?.isSymbolicLink())
      return 'Linked Unity output directory: '+dir;
  }
  return free>=minimumFree?'':memoryReason;
}

export function createRuntime({roots,masks,names,primary,actions,defaultScope,inspectHost}){
  const unity=path.join(os.homedir(),'AppData/Local/Unity/bin/unity.exe');
  const pause=delay;
  const selected=mask=>Object.entries(roots).filter(([key])=>masks[key]&mask).map(([,root])=>root);
  const nameOf=dir=>names.get(dir);
  const tools=path.join(primary,'Tools');

  function describe(kind,argv){
    if(kind==='migration'&&argv.includes('--idle-listener')){
      const [scope,flag,side,scene,...rest]=argv;
      if(!inspectHost||scope!=='both'||masks[scope]!==3||flag!=='--idle-listener'||!Object.hasOwn(roots,side)||
         !scene?.startsWith('Assets/')||!scene.endsWith('.unity')||scene.includes('\\')||
         scene.split('/').some(part=>!part||part==='.'||part==='..')||rest.length>1||rest.length&&rest[0]!=='--wait')
        throw Error('Use begin both --migration --idle-listener <role> Assets/...unity on a registered pair.');
      return {kind,mask:3,offer:true,listener:{side,scene}};
    }
    if(kind==='verify'){
      const [scope,operation,...args]=argv;
      if(!Object.hasOwn(masks,scope)||!(operation==='script'||Object.hasOwn(actions,operation)&&actions[operation].verify))
        throw Error('Use verify <scope> script <Tools file> [args...], or a registered test action.');
      const task=describe(operation,args);
      return {...task,build:masks[scope],mask:task.mask|masks[scope]};
    }
    if(['compile','edit','migration','probe','write','patch'].includes(kind)){
      const offer=['edit','migration'].includes(kind)&&argv.at(-1)==='--wait';
      if(offer)argv=argv.slice(0,-1);
      const side=argv[0]??defaultScope;
      if(argv.length>1||!Object.hasOwn(masks,side))throw Error('Select '+Object.keys(masks).join(', ')+'.');
      return offer?{kind,mask:masks[side],offer}:{kind,mask:masks[side]};
    }
    if(!Object.hasOwn(actions,kind)&&kind!=='script')throw Error('Unknown queue action '+kind);
    const args=[...argv];
    const action=kind==='script'?{test:true,...actions.script}:actions[kind];
    const file=fs.realpathSync(kind==='script'?path.resolve(primary,args.shift()??''):path.join(tools,action.file));
    if(!file.startsWith(tools+path.sep)||!['.mjs','.ps1'].includes(path.extname(file))||
       /^EditorQueue.*\.mjs$/i.test(path.basename(file)))throw Error('Select an owned .mjs or .ps1 test under Tools.');
    // Only a registered canonical Tools-relative path can opt into case-level
    // ownership. verify adds its build scope to the resulting test scope.
    const key=path.relative(tools,file).split(path.sep).join('/');
    const cases=kind==='script'?action.caseScopes:null;
    const specific=cases&&Object.hasOwn(cases,key)?cases[key](Object.freeze([...args])):undefined;
    const contract=specific&&typeof specific==='object'?specific:{scope:specific};
    const scope=contract.scope??(typeof action.scope==='function'?action.scope(args):action.scope??defaultScope);
    if(typeof scope!=='string'||!Object.hasOwn(masks,scope))throw Error('Unknown action scope');
    const mask=masks[scope];
    const {release,watch}=contract;
    if(release&&(mask!==3||!file.endsWith('.mjs')||!Object.hasOwn(roots,release)))
      throw Error('Early release needs a paired Node script and one registered Editor.');
    for(const [side,marker] of Object.entries(watch??{})){
      if(!Object.hasOwn(roots,side)||!(masks[side]&mask)||typeof marker!=='string'||!/^\[[\w.-]{1,64}\]$/.test(marker))
        throw Error('Invalid Editor log evidence rule.');
    }
    action.validate?.(args);
    if(action.prepare&&(kind==='script'||kind==='open'||action.test||action.verify||action.allowHost||action.releaseHost))
      throw Error('A preparation action must be a standalone Edit Mode publisher.');
    return {kind,mask,file,args,release,watch,...(action.prepare?{prepare:true}:{}),test:!!action.test,storage:!!action.storage,
      allowHost:action.allowHost?.(args)===true,releaseHost:action.releaseHost?.(args)===true};
  }

  function revision(spec){
    if(spec.prepare)return entryRevision(spec);
    if(['probe','open','edit','migration','write'].includes(spec.kind))return null;
    return inputRevision(selected(spec.mask),spec);
  }
  const assemblies=mask=>assemblyRevision(selected(mask));

  // A Play domain reload alone does not adopt a new source revision. An actual
  // import or compilation between the two observations invalidates the run.
  function loadedRevision(states){
    return states.map(({side,imports,compilations})=>[side,imports,compilations].join('/')).join(',');
  }
  function pendingSources(before,after){
    return typeof before==='string'&&before.length===129&&before[64]==='.'&&
      typeof after==='string'&&after.length===129&&before!==after&&before.slice(0,65)===after.slice(0,65);
  }

  async function refreshState(mask){

    return Promise.all(selected(mask).map(async root=>{
      const connection=createUnityCliClient({commandMode:'oneshot',projectPath:root,executablePath:unity});
      try{
        const {result:s}=await connection.automation('vm_pt_queue_refresh_state',{}, {timeoutMs:30000});
        if(!s?.project||path.relative(root,s.project)||s.manual!==true||
           ![s.imports,s.compilations,s.domains].every(Number.isSafeInteger)||s.domains<1)
          throw Error('Manual refresh is not active for '+root+'. Use an exclusive edit and compile first.');
        return {side:nameOf(root),manual:true,imports:s.imports,compilations:s.compilations,domains:s.domains};
      }finally{connection.close();}
    }));
  }

  function pendingCode(error){
    const code=error.details?.response?.envelope?.errors?.[0]?.code??error.details?.result?.errors?.[0]?.code;
    if(['STATUS_ALL_UNREACHABLE','STATUS_PIPELINE_LOAD_PENDING','EDITOR_NOT_RUNNING'].includes(code))return code;
    if(['cli_deadline','cli_pipe_error','cli_eof','cli_exited'].includes(error.code))return error.code;
    return /STATUS_PIPELINE_LOAD_PENDING|STATUS_ALL_UNREACHABLE|EDITOR_NOT_RUNNING|No Pipeline instance found/.exec(error.message)?.[0];
  }
  const pendingEditor=error=>!!pendingCode(error);

  async function inspect(root,step){

    const connection=createUnityCliClient({commandMode:'oneshot',projectPath:root,executablePath:unity});
    try{
      const status=await connection.request(['status','--project-path',root],{timeoutMs:20000});
      const main=status.envelope.data.instances.filter(i=>i.role==='main'&&!path.relative(root,i.projectPath));
      if(main.length!==1||!Number.isInteger(main[0].pid))throw Error('Expected one bound Editor for '+root);
      step?.('vm_auto_editor_state');
      const {result:s}=await connection.automation('vm_auto_editor_state',{}, {timeoutMs:30000});
      if(!s?.projectPath||path.relative(root,s.projectPath)||typeof s.isPlaying!=='boolean')
        throw Error('Unconfirmed Editor identity for '+root);
      const state={side:nameOf(root),pid:main[0].pid,playing:s.isPlaying,paused:s.isPaused,
        stable:s.isIdle===true&&s.isCompiling===false&&s.isUpdating===false&&s.isChangingPlayMode===false,
        scene:s.activeScenePath,dirty:s.sceneDirty};
      if(!state.stable)state.busy=['isCompiling','isUpdating','isChangingPlayMode'].filter(key=>s[key]===true).join(', ')||
        (s.isIdle===false?'isIdle=false':'Idle state incomplete');
      if(state.playing&&state.stable&&inspectHost)state.idleHost=await inspectHost(connection,state.side);
      return state;
    }catch(error){
      const code=error.details?.response?.envelope?.errors?.[0]?.code;
      if(code==='STATUS_NO_INSTANCES')return {side:nameOf(root),closed:true};
      if(pendingEditor(error))return {side:nameOf(root),stable:false,pending:true,pendingCode:pendingCode(error)};
      throw error;
    }finally{connection.close();}
  }
  const inspectEditors=(mask,observe)=>Promise.all(selected(mask).map(async root=>{
    const side=nameOf(root);
    const editor=await inspect(root,step=>observe?.(side,step));
    observe?.(side,'observed',editor);
    return editor;
  }));

  function obstacle(spec,states,before){
    if(spec.listener)return listenerIssue(spec.listener,states,before);
    if(spec.guardPeer&&!before)return listenerIssue({side:spec.guardPeer},states,null,true);
    const pending=states.find(s=>s.pending);
    if(pending)return pending.side+' Unity CLI temporarily unreachable';
    if(spec.kind==='probe')return '';
    for(const s of states){
      const old=before?.find(item=>item.side===s.side);
      if(spec.releaseHost&&!before){
        if(s.closed||!s.stable||s.paused!==false||s.dirty!==false||!s.playing||!s.idleHost)
          throw Error('Only an explicitly verified idle listener can be released.');
        continue;
      }
      if(s.closed&&['open','edit'].includes(spec.kind)&&!before)continue;
      if(s.closed&&spec.kind==='edit'&&old?.closed)continue;
      if(s.closed)throw Error(s.side+' Editor closed. Open the project first.');
      if(!s.stable||s.paused!==false)return s.side+' busy, paused or changing Play Mode';
      if(old&&!old.closed&&old.pid!==s.pid)throw Error(s.side+' Editor instance changed');
      if(s.playing){
        const sharedHost=s.idleHost&&spec.allowHost&&!(spec.build&masks[s.side])&&
          (spec.kind==='open'||!old||old.playing);
        if(!sharedHost&&s.idleHost===true)return s.side+' '+idlePlay+
          (s.listenerOrigin?' (last verified by #'+s.listenerOrigin.seq+')':'')+
          (s.dirty===false&&s.scene?'. For a paired migration use --idle-listener '+s.side+' '+s.scene:'');
        if(!sharedHost)return s.side+' '+outsidePlay;
      }
      if(old&&!old.closed&&old.playing&&!s.playing&&!spec.releaseHost)throw Error('A pre-existing listener was stopped.');
      if(!before&&(s.dirty&&spec.test||spec.prepare&&s.dirty!==false))return s.side+' has an unsaved scene';
    }
    return '';
  }

  function compilationPassed(reply,postReload){
    const data=reply?.data;
    return reply?.success===true&&reply.command==='recompile'&&data?.compiling===false&&data.failed===false&&
      !reply.errors?.length&&data.summary?.errors===0&&Array.isArray(data.errors)&&data.errors.length===0&&
      (data.compilationFailed!==true||(
        Number.isSafeInteger(postReload?.before)&&postReload.before>0&&Number.isSafeInteger(postReload.after)&&
        postReload.after>postReload.before&&postReload.status==='completed'&&postReload.failed===false&&
        postReload.compilationFailed===false&&Array.isArray(postReload.errors)&&postReload.errors.length===0));
  }

  // Drain even if publishing the PID fails. A transport rejection without
  // an observed exit is not a receipt for terminating the underlying process.
  async function compilerReply(request,started,exited){
    const proc=request.child;
    try{
      try{started(proc.pid??null);}
      catch(error){await request.catch(()=>{});throw error;}
      try{return (await request).stdout;}
      catch(error){
        if(!exited||error.killed||!error.stdout)throw error;
        return error.stdout; // A failed recompile can still carry diagnostics.
      }
    }finally{
      if(proc.pid&&proc.exitCode===null&&proc.signalCode===null)
        throw Object.assign(Error('Compiler CLI exit not confirmed.'),{unresolvedPid:proc.pid});
      exited?.();
    }
  }

  // Pipeline writes the completed result before domain reload. Its native
  // failure flag can still describe the previous compile during that interval.
  async function confirmAfterReload(root,mask,prior,check,{readEditor,readRefresh,launch,sleep,expectedPid,now}){
    const deadline=now()+180000;
    while(now()<deadline){
      const started=now();
      let unmet;
      try{
        check('status');
        const editor=await readEditor(root,check);
        unmet=editorWait(editor);
        if(editor.closed||editor.playing||editor.paused)return {reason:unmet+' during reload confirmation.'};
        if(!editor.pending&&expectedPid&&editor.pid!==expectedPid)return {reason:'Editor instance changed during reload confirmation.'};
        if(!unmet){
          check('vm_pt_queue_refresh_state');
          const [current]=await readRefresh(mask);
          if(current.domains>prior.domains){
            if(current.compilations!==prior.compilations+1)return {reason:'Unexpected compilation count.'};
            const request=launch(unity,['--json','--non-interactive','--no-banner','command',
              '--project-path',root,'--timeout','30','script','recompile_status'],
              {windowsHide:true,timeout:35000,maxBuffer:4*1024*1024});
            const raw=await compilerReply(request,pid=>check('recompile_status','',pid));
            const {status,failed,errors,compilationFailed}=JSON.parse(raw);
            return {before:prior.domains,after:current.domains,status,failed,compilationFailed,
              errors:Array.isArray(errors)?errors.slice(0,1).map(e=>String(e).slice(0,200)):null};
          }
          unmet='Waiting for domain > '+prior.domains+' (observed '+current.domains+
            '), compilations '+current.compilations+' expected '+(prior.compilations+1)+'.';
        }
      }catch(error){
        if(error.unresolvedPid)throw error;
        if(!pendingEditor(error))return {reason:'Failed to confirm the post-reload status.'};
        unmet='Unity CLI temporarily unreachable ('+pendingCode(error)+')';
      }
      check('retry_reload',unmet);
      await waitForNextProbe(started,2000,deadline,sleep,now);
    }
    return {reason:'No confirmed domain reload after a contradictory compiler result.'};
  }

  // Many native Jobs distinguish a completed call from an unsuccessful assertion.
  function rejectedResult(value){
    for(let depth=0;value&&typeof value==='object'&&depth<4;depth++,value=value.result){
      if(['passed','Passed','success','Success','ok'].some(key=>value[key]===false))return true;
    }
    return false;
  }

  function compilationOutput(results){
    const full=JSON.stringify(results);
    if(full.length<=65536)return full;
    // CLI failures may have data:null and diagnostics exclusively in the
    // outer errors collection. Budget the *encoded* text, including escapes.
    function sample(values,budget){
      const out=[];
      for(const item of Array.isArray(values)?values:values==null?[]:[values]){
        if(budget<64)break;
        let value=item;
        const raw=JSON.stringify(item);
        if(raw.length>budget){
          const message=String(item?.message??raw);
          let end=Math.min(message.length,budget);
          do{
            value={code:String(item?.code??'').slice(0,64),message:message.slice(0,end),truncated:true};
            end=Math.floor(end/2);
          }while(end>0&&JSON.stringify(value).length>budget);
        }
        budget-=JSON.stringify(value).length+1;
        out.push(value);
      }
      return out;
    }
    return JSON.stringify(results.map(({side,reply,postReload,issue})=>{
      if(issue)return {side,issue,truncated:true};
      const data=reply?.data;
      return {side,postReload,truncated:true,reply:{success:reply?.success===true,command:'recompile',
        errors:sample(reply?.errors??reply?.error,data?4500:27000),
        data:data==null?null:{summary:{errors:data.summary?.errors,warnings:data.summary?.warnings},
          compiling:data.compiling,failed:data.failed,compilationFailed:data.compilationFailed,
          errors:sample(data.errors,21000),warnings:sample(data.warnings,2400)}}};
    }));
  }
  async function compile(mask,child,{launch=promisify(execFile),resources={},pendingBytes=()=>0,
    readEditor=inspect,readRefresh=refreshState,manual=manualRequested,sleep=pause,observers,editors,now=clockMs}={}){
    const targets=selected(mask);
    function freeNow(){
      try{return (resources.free??availableBytes())-pendingBytes();}
      catch{return 0;}
    }
    const constraints=free=>serialReason(targets,{serial:resources.serial,cpus:resources.cpus,free});
    // Publish the Editor demand before reading recent offline launches. A
    // concurrent offline admission either sees us or leaves a short debit.
    if(targets.length===2)child(null,{side:nameOf(targets[0]),phase:'preparing'});
    const sequential=targets.length===2?constraints(freeNow()):'';
    let leader;
    const unknown=()=>leader&&(leader.status==='rejected'||leader.value.issue);
    function skip(side){
      const issue='Not dispatched. Earlier compiler outcome is unknown.';
      child(null,{side,phase:'skipped',reason:issue});
      return {side,issue};
    }
    async function runSide(root,first,run){
      const side=nameOf(root),target=masks[side];
      const report=(phase,pid=null,reason='')=>child(pid,{side,phase,reason});
      if(first&&unknown())return skip(side);
      report('preparing');
      let prior;
      if(manual(target)){
        // During first installation the marker may precede the new package.
        // Without a baseline a flagged result must remain a failure.
        try{[prior]=await readRefresh(target);}catch{prior=null;}
      }
      if(first&&!leader){
        // The read-only preflight may have been slow. Never rely on a sample
        // taken before that call to launch the second compiler.
        const free=freeNow();
        if(free<recoveredFree||constraints(free)){
          report('waiting',null,'Headroom changed during preflight. Waiting for '+nameOf(targets[0])+'.');
          await first;
        }
      }
      if(first&&unknown())return skip(side);
      // A large import can still be reloading at the old three-minute mark.
      // Give each Editor its own deadline. Never replay a timed-out mutation.
      const seconds=600;
      const trace=compilerTiming(root,side,child,now);
      const request=launch(unity,['--json','--non-interactive','--no-banner','recompile',
        '--project-path',root,'--timeout',String(seconds)],{windowsHide:true,timeout:(seconds+30)*1000,maxBuffer:4*1024*1024});
      run.trace=trace;
      const raw=await compilerReply(request,trace.started,trace.exited);
      const reply=JSON.parse(raw);
      const data=reply?.data;
      const transportFailure=Array.isArray(reply?.errors)&&reply.errors.some(e=>
        /TIMEOUT|DEADLINE|UNREACHABLE|LOST_CONNECTION/i.test(e?.code??''));
      if(!reply||reply.command!=='recompile'||typeof reply.success!=='boolean'||data?.compiling===true||transportFailure){
        const issue=transportFailure?'CLI timeout or connection lost.':'Unexpected or incomplete recompile response.';
        trace.verdict('uncertain',issue);
        return {side,reply,issue};
      }
      // The compiler process has exited. Its Editor can still be reloading.
      // A read-only confirmation has its own tracked PID.
      const expectedPid=editors?.find(editor=>editor.side===side)?.pid;
      const postReload=prior&&data?.compilationFailed===true&&
        compilationPassed({...reply,data:{...data,compilationFailed:false}})?
        await confirmAfterReload(root,target,prior,trace.check,{readEditor,readRefresh,launch,sleep,expectedPid,now}):undefined;
      const passed=compilationPassed(reply,postReload);
      trace.verdict(passed?'succeeded':'failed',passed?'':postReload?.reason??'Unity reported a compilation failure.');
      observers?.set(side,trace.inspect);
      return {side,reply,postReload};
    }
    async function attempt(root,first){
      const run={};
      try{return await runSide(root,first,run);}
      catch(error){
        const side=nameOf(root);
        const issue=error.unresolvedPid?'Compiler CLI exit not confirmed.':error.killed?'CLI process timed out or was killed.':
          'Cannot confirm the compiler result ('+String(error.code??error.name).slice(0,48)+').';
        if(run.trace)run.trace.verdict('uncertain',issue,error.unresolvedPid);
        else child(null,{side,phase:'uncertain',reason:issue});
        return {side,issue};
      }
    }
    let settled;
    if(sequential){
      const [first,next]=targets;
      child(null,{side:nameOf(next),phase:'waiting',reason:'Waiting for '+nameOf(first)+'. '+sequential});
      const firstDone=Promise.allSettled([attempt(first)]).then(([result])=>leader=result);
      if(sequential===memoryReason)await waitForHeadroom(firstDone,()=>freeNow()>=recoveredFree);
      else await firstDone;
      const secondDone=Promise.allSettled([attempt(next,firstDone)]);
      settled=[await firstDone,...await secondDone];
    }else{
      // Start independently, including preflight. No early rejection can
      // relinquish a ticket while a sibling still owns a live CLI request.
      settled=await Promise.allSettled(targets.map(root=>attempt(root)));
    }
    const results=settled.map((item,i)=>item.status==='fulfilled'?item.value:
      {side:nameOf(targets[i]),issue:'Failed to record compiler progress.'});
    const uncertain=results.some(r=>r.issue);
    const failed=results.filter(r=>!compilationPassed(r.reply,r.postReload)).map(r=>r.side);
    const reason=uncertain?'Unconfirmed compilation. Check Editor states and compiler processes for '+failed.join(', ')+'.':
      failed.length?'Unity recompile failed for '+failed.join(', ')+'.':'';
    return {code:failed.length?1:0,output:compilationOutput(results),reason,uncertain};
  }

  async function execute(spec,id,token,child,budget){
    if(spec.kind==='compile')return compile(spec.mask,child,budget);
    const ps=spec.file.endsWith('.ps1');
    const command=ps?'pwsh.exe':process.execPath;
    const argv=ps?['-NoLogo','-NoProfile','-NonInteractive','-File',spec.file,...spec.args]:[spec.file,...spec.args];
    const processEnv={...process.env,UNITY_QUEUE_TICKET:id,UNITY_QUEUE_PROOF:token};
    if(spec.prepare)processEnv.UNITY_QUEUE_PREPARING_TEST='1';
    if(budget?.guard)processEnv.UNITY_QUEUE_TEST_INPUTS=JSON.stringify({
      roots:selected(spec.mask),mask:spec.mask,file:spec.file,...budget.guard
    });
    return new Promise((resolve,reject)=>{
      const task=spawn(command,argv,{cwd:primary,windowsHide:true,stdio:['ignore','pipe','pipe'],env:processEnv});
      task.once('error',reject);
      let output='',errors='',truncated=false;
      task.stdout.setEncoding('utf8').on('data',data=>{
        output+=data;
        if(output.length>65536){output=output.slice(-65536);truncated=true;}
      });
      task.stderr.setEncoding('utf8').on('data',data=>{errors=(errors+data).slice(-32768);});
      task.once('close',(code,signal)=>{
        try{child(null);}catch(error){reject(error);return;}
        if(signal||code===null){reject(Error('Test process interrupted. Inspect its original receipts.'));return;}
        resolve({code,output,errors,reason:truncated?'Output tail only. Consult the original report.':''});
      });
      child(task.pid??null);
    });
  }
  const manualRequested=mask=>selected(mask).every(root=>fs.existsSync(path.join(root,'ProjectSettings','VMUnityManualRefresh.enabled')));
  const listenerClient=side=>createUnityCliClient({commandMode:'oneshot',projectPath:roots[side],executablePath:unity});
  return {describe,revision,entryRevision,assemblies,loadedRevision,pendingSources,manualRequested,refreshState,inspectEditors,obstacle,compile,execute,pause,compilationPassed,compilationOutput,rejectedResult,pendingEditor,listenerClient};
}
