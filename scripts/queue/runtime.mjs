// Editor admission and readback through the official CLI. Projects supply optional actions.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {assemblyRevision,entryRevision,inputRevision} from './test-inputs.mjs';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {createUnityCliClient,UnityCliError,unansweredCommand,unansweredRead} from '../unity-cli-client.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {MiB,availableBytes} from './compile-budget.mjs';
import {clockMs,compilerTiming,editorWait,waitForNextProbe,reloadWait,statusTimeoutMs} from './compiler-timing.mjs';
import {listenerIssue,outsidePlay,idlePlay,patchAdvice} from './listener.mjs';
import {alive} from './store.mjs';
import {casePlan} from './test-notices.mjs';
import {observeGraphics} from './graphics-load.mjs';
import {collectCompilerErrors,pipelineStamp} from './compiler-errors.mjs';

// Independent Editor processes can dispatch as soon as their own baseline
// is ready. Keep an explicit override and protect shared output directories.
export function serialReason(roots,{serial=process.env.UNITY_QUEUE_SERIAL_COMPILE==='1'}={}){
  if(roots.length<2)return '';
  if(serial)return 'UNITY_QUEUE_SERIAL_COMPILE=1';
  for(const [index,root] of roots.entries()){
    const relative=path.relative(root,roots[1-index]);
    if(!path.isAbsolute(relative)&&!relative.startsWith('..'+path.sep))return 'Overlapping project directories.';
  }
  for(const root of roots)for(const dir of ['Library','Temp','Library/Bee']){
    if(fs.lstatSync(path.join(root,dir),{throwIfNoEntry:false})?.isSymbolicLink())
      return 'Linked Unity output directory: '+dir;
  }
  return '';
}

export function createRuntime({roots,masks,names,primary,actions,defaultScope,inspectHost,playerOutputs=[]}){
  // A project may name exact, regenerated XML/binary build outputs. No
  // directory exclusions or exceptions to existing script and asset guards.
  if(!Array.isArray(playerOutputs)||playerOutputs.length>64||playerOutputs.some(file=>
    typeof file!=='string'||file.length>512||!/^Assets\/(?:[\w.-]+\/)*[\w.-]+\.(?:xml|bin)(?:\.meta)?$/.test(file)||
    file.split('/').some(part=>part.startsWith('.'))))
    throw Error('Declare only exact generated Player .xml or .bin outputs and their sidecars under Assets.');
  const unity=path.join(os.homedir(),'AppData/Local/Unity/bin/unity.exe');
  const pause=delay;
  const selected=mask=>Object.entries(roots).filter(([key])=>masks[key]&mask).map(([,root])=>root);
  const nameOf=dir=>names.get(dir);
  const tools=path.join(primary,'Tools');

  function describe(kind,argv){
    if(kind==='edit'&&argv.includes('--idle-listener')){
      const [scope,...flags]=argv;
      const isolated=flags.includes('--isolated');
      if(isolated)flags.splice(flags.indexOf('--isolated'),1);
      if(flags[0]==='--wait')flags.push(flags.shift());
      if(flags[0]!=='--idle-listener'||flags.includes('--repair-root'))
        throw Error('Use begin both --exclusive --idle-listener <role> <saved scene> [--wait].');
      // Use the same atomic stop, compile, repair and restore transaction.
      // The durable exclusive flag also blocks ordinary writers when held.
      return {...describe('migration',[scope,...flags]),exclusiveListener:true,...(isolated?{isolated}:{})};
    }
    if(kind==='migration'&&argv.includes('--repair-root')){
      const [scope,...args]=argv;
      const repairRoots={};
      while(args.includes('--repair-root')){
        const [,side,dir]=args.splice(args.indexOf('--repair-root'),3);
        if(scope!=='both'||masks.both!==3||!Object.hasOwn(roots,side)||Object.hasOwn(repairRoots,side)||
           !dir?.startsWith('Assets/')||dir.split('/').some(p=>!p||/^[. ]|[. ~]$|[\\:*?"<>|\x00-\x1f]/.test(p)))
          throw Error('Use begin both --migration --repair-root <role> Assets/<private source directory>.');
        repairRoots[side]=dir;
      }
      return {...describe(kind,[scope,...args]),repairRoots};
    }
    if(kind==='migration'&&argv.includes('--idle-listener')){
      const [scope,flag,side,scene,...rest]=argv;
      if(!inspectHost||scope!=='both'||masks[scope]!==3||flag!=='--idle-listener'||!Object.hasOwn(roots,side)||
         !scene?.startsWith('Assets/')||!scene.endsWith('.unity')||scene.includes('\\')||
         scene.split('/').some(part=>!part||part==='.'||part==='..')||rest.length>1||rest.length&&rest[0]!=='--wait')
        throw Error('Use begin both --migration --idle-listener <role> Assets/...unity on a registered pair.');
      return {kind,mask:3,offer:true,listener:{side,scene}};
    }
    if(kind==='verify'){
      const [scope,...tail]=argv;
      const waitForEdit=tail[0]==='--wait-for-edit';
      if(waitForEdit)tail.shift();
      const fresh=tail[0]==='--fresh';
      if(fresh)tail.shift();
      let latest,afterFinish,afterPatch,unlessRepeat,retryCases;
      if(tail[0]==='--retry-cases'){
        retryCases=tail[1];
        if(!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(retryCases??'')||tail[2]!=='script'||!Object.hasOwn(masks,scope))
          throw Error('Use verify <scope> --retry-cases <own failed id> script <file> [setup...] <retryKeys...>.');
        tail.splice(0,2);
      }
      if(tail[0]==='--unless-repeat'){
        const seq=tail[1];
        if(!/^[1-9]\d{0,14}$/.test(seq??''))throw Error('Use --unless-repeat <failed queue sequence>.');
        unlessRepeat=Number(seq);
        tail.splice(0,2);
      }
      const queueExact=tail[0]==='--queue-exact';
      if(queueExact)tail.shift();
      else if(tail[0]==='--follow-latest'||tail[0]==='--after'||tail[0]==='--after-patch'){
        const flag=tail.shift(),parent=tail.shift();
        if(!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(parent??''))
          throw Error('Use verify <scope> '+flag+(flag==='--after-patch'?' <own patch id>':' <finish id>')+
            ' <test>'+(flag==='--follow-latest'?' with a JSON manifest on stdin.':'.'));
        if(flag==='--after-patch')afterPatch=parent;
        else if(flag==='--after')afterFinish=parent;
        else latest=parent;
      }
      const allowPending=!!latest&&tail[0]==='--allow-pending-writers';
      if(allowPending)tail.shift();
      const requireAll=!allowPending&&!!latest&&tail[0]==='--require-all';
      if(requireAll)tail.shift();
      let acceptListener;
      if(latest&&!requireAll&&!allowPending&&tail[0]==='--accept-listener'){
        const value=tail[1];
        if(value!=='latest'&&!/^[1-9]\d{0,14}$/.test(value??''))throw Error('Use --accept-listener <earlier migration sequence|latest>.');
        acceptListener=value==='latest'?value:Number(value);
        tail.splice(0,2);
      }
      const includeIdlePeer=tail[0]==='--include-idle-peer';
      if(includeIdlePeer)tail.shift();
      const [operation,...args]=tail;
      const autoListener=scope==='auto'&&!Object.hasOwn(masks,scope);
      if((!autoListener&&!Object.hasOwn(masks,scope))||!(operation==='script'||Object.hasOwn(actions,operation)&&actions[operation].verify))
        throw Error('Use verify <scope> script <Tools file> [args...], or a registered test action.');
      const task=describe(operation,args);
      if(includeIdlePeer&&(!Object.hasOwn(roots,scope)||operation!=='script'||!inspectHost||!task.test||
         task.mask!==3||!task.allowHost||task.release||latest||afterFinish||afterPatch||retryCases||unlessRepeat))
        throw Error('--include-idle-peer needs one required role and an independent paired script supporting idle listeners.');
      // An exact retry needs the original scope all the way through.
      if(retryCases&&task.releaseOnDemand){
        delete task.release;
        delete task.releaseOnDemand;
      }
      if(retryCases&&(!task.test||!task.casePlan||task.release))
        throw Error('--retry-cases requires a registered script reporting cases without early release.');
      if(unlessRepeat&&!task.playMask)throw Error('--unless-repeat requires a registered Play test.');
      if(latest&&!task.test)throw Error('--follow-latest is only available for registered tests.');
      if((waitForEdit||fresh)&&!task.test)throw Error('--wait-for-edit and --fresh require a registered test.');
      if(queueExact&&!task.test)throw Error('--queue-exact requires a registered test.');
      if(afterPatch&&(!task.test||autoListener||retryCases))
        throw Error('--after-patch requires a registered test and an explicit compile scope covering the patch.');
      if(afterFinish&&(!task.test||autoListener))throw Error('--after requires a registered test and an explicit compile scope.');
      if(autoListener&&(!inspectHost||task.mask!==3||!task.test||!task.allowHost||requireAll))
        throw Error('auto requires a registered paired test supporting idle listeners. Use both for --require-all.');
      if(acceptListener&&(!inspectHost||task.mask!==3||!task.allowHost||masks[scope]===3))
        throw Error('--accept-listener requires a paired test supporting idle listeners and a peer or auto build.');
      if(requireAll&&(task.mask&~masks[scope]))
        throw Error('--require-all needs an explicit compile scope covering the full test. No test submitted.');
      const product=actions[operation]?.exportProduct;
      if(product!==undefined&&(!product||typeof product.name!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,47}$/.test(product.name)||
         typeof product.matches!=='function'||['open','script','automation'].includes(operation)||task.test||task.prepare||
         task.playerBuild||task.settingsWrite||task.allowHost||task.releaseHost||task.mask===3||task.mask!==masks[scope]||
         actions[operation].scope!==scope||!task.file||!task.args.length))
        throw Error('A product export requires one fixed Edit Mode role, a dependency check and compilation of that role.');
      return {...task,...(product?{exportProduct:product.name}:{}),build:autoListener?3:masks[scope],mask:task.mask|masks[scope],...(latest?{latest}:{}),
        ...(acceptListener?{acceptListener}:{}),...(autoListener?{autoListener:true}:{}),...(unlessRepeat?{unlessRepeat}:{}),...(retryCases?{retryCases}:{}),
        ...(includeIdlePeer?{includeIdlePeer:true}:{}),
        ...(waitForEdit?{waitForEdit:true}:{}),...(fresh?{fresh:true}:{}),...(allowPending?{allowPending:true}:{}),
        ...(afterPatch?{afterPatch}:{}),...(afterFinish?{afterFinish}:{}),...(queueExact?{queueExact}:{}),...(requireAll?{requireAll}:{})};
    }
    if(['compile','edit','migration','probe','write','patch'].includes(kind)){
      if(kind==='patch'&&argv.includes('--after-section')){
        const [role,flag,id,lines,selection]=argv;
        if(argv.length!==5||!Object.hasOwn(roots,role)||flag!=='--after-section'||lines!=='--lines'||
           !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)||!selection)
          throw Error('Use submit patch <one role> --after-section <reviewed id> --lines <working selection>.');
        return {kind,mask:masks[role],afterSection:{id,role,selection}};
      }
      const independent=kind==='patch'&&argv.at(-1)==='--independent';
      if(independent)argv=argv.slice(0,-1);
      const isolated=['edit','compile'].includes(kind)&&argv.includes('--isolated');
      if(isolated){
        argv=[...argv];
        argv.splice(argv.indexOf('--isolated'),1);
      }
      const offer=['edit','migration'].includes(kind)&&argv.at(-1)==='--wait';
      if(offer)argv=argv.slice(0,-1);
      const side=argv[0]??defaultScope;
      if(argv.length>1||!Object.hasOwn(masks,side))throw Error('Select '+Object.keys(masks).join(', ')+'.');
      return {kind,mask:masks[side],...(offer?{offer}:{}),...(isolated?{isolated}:{}),...(independent?{independent}:{})};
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
    const {release,releaseOnDemand,watch}=contract;
    if(releaseOnDemand&&(!release||releaseOnDemand!==true||!action.test))
      throw Error('On-demand release requires a registered test and release role.');
    if(release&&(mask!==3||!file.endsWith('.mjs')||!Object.hasOwn(roots,release)))
      throw Error('Early release needs a paired Node script and one registered Editor.');
    for(const [side,marker] of Object.entries(watch??{})){
      if(!Object.hasOwn(roots,side)||!(masks[side]&mask)||typeof marker!=='string'||!/^\[[\w.-]{1,64}\]$/.test(marker))
        throw Error('Invalid Editor log evidence rule.');
    }
    action.validate?.(args);
    if(action.prepare&&(kind==='script'||kind==='open'||action.test||action.verify||action.allowHost||action.releaseHost))
      throw Error('A preparation action must be a standalone Edit Mode publisher.');
    const play=contract.play??action.play;
    if(play!==undefined&&(!action.test||typeof play!=='string'||!Object.hasOwn(masks,play)||(masks[play]&mask)!==masks[play]))
      throw Error('Register Play notices for a tested role within the action scope.');
    const plan=casePlan(key,contract.caseSources,roots,masks,mask,contract.caseKeys);
    const playerBuild=mask!==3&&(contract.playerBuild===true||action.playerBuild?.(args,key)===true);
    const tool=args[0],writes=action.settingsWrites;
    let settingsWrite;
    if(writes&&Object.hasOwn(writes,tool)){
      const rule=writes[tool];
      if(kind!=='automation'||!/^vm_pt_[a-z0-9_]{1,90}$/.test(tool)||mask===3||scope!==rule.scope||
          action.test||action.verify||action.prepare||action.allowHost||action.releaseHost||playerBuild||
          typeof rule.verify!=='function'||typeof rule.file!=='string'||!/^ProjectSettings\/[A-Za-z0-9_-]{1,128}\.asset$/.test(rule.file)||
          JSON.parse(args[1])?.runAsJob)
        throw Error('A project settings write needs a synchronous command, one registered Edit Mode role and an exact ProjectSettings asset.');
      settingsWrite={tool,side:scope,file:rule.file};
    }
    return {kind,mask,file,args,release,watch,...(releaseOnDemand?{releaseOnDemand}:{}),...(settingsWrite?{settingsWrite}:{}),...(play?{playMask:masks[play]}:{}),...(plan?{casePlan:plan}:{}),...(action.prepare?{prepare:true}:{}),test:!!action.test,storage:!!action.storage,
      ...(playerBuild?{playerBuild:true,playerOutputs}:{}),
      ...(action.untrackedPlayer?.(args)===true?{untrackedPlayer:true}:{}),
      allowHost:!playerBuild&&action.allowHost?.(args)===true,releaseHost:action.releaseHost?.(args)===true};
  }

  function revision(spec,shared){
    if(spec.prepare)return entryRevision(spec);
    if(['probe','open','edit','migration','write'].includes(spec.kind))return null;
    return inputRevision(selected(spec.mask),spec,shared);
  }
  const assemblies=(mask,perRoot)=>assemblyRevision(selected(mask),perRoot);

  // A Play domain reload alone does not adopt a new source revision. An actual
  // import or compilation between the two observations invalidates the run.
  function loadedRevision(states){
    return states.map(({side,imports,compilations})=>[side,imports,compilations].join('/')).join(',');
  }
  function pendingSources(before,after){
    return typeof before==='string'&&before.length===129&&before[64]==='.'&&
      typeof after==='string'&&after.length===129&&before!==after&&before.slice(0,65)===after.slice(0,65);
  }

  // A disconnect does not establish whether Unity ran the command. Only
  // queue-owned reads can be repeated. A compile stays uncertain.
  class UnansweredRead extends Error {}
  class InactiveRefresh extends Error {}
  class PendingInstance extends Error {
    constructor(code,pid,detail){
      super(code+'. Rechecking original Editor PID '+pid+' ('+detail+').');
      this.code=code;
    }
  }
  const validPid=pid=>Number.isInteger(pid)&&pid>0&&pid<=0x7fffffff;
  const boundPid=(before,root)=>before?.find(s=>s.side===nameOf(root)&&!s.closed)?.pid;
  const statusErrors=error=>error.details?.response?.envelope?.errors??error.details?.result?.errors;
  const statusCode=error=>statusErrors(error)?.[0]?.code;
  const notReady=errors=>Array.isArray(errors)&&errors.length===1&&errors[0]?.code==='STATUS_NOT_READY';
  // Neither temporary absence nor a busy main thread identifies an Editor.
  // Liveness permits only another read, never a successful check.
  function pendingInstance(pid,code='STATUS_NO_INSTANCES'){
    if(!validPid(pid))return;
    let detail;
    try{
      if(!alive(pid))return;
      detail='still running';
    }catch{detail='liveness unknown';}
    return new PendingInstance(code,pid,detail);
  }
  function boundReadError(error,pid){
    if(!validPid(pid))return error;
    if(statusCode(error)==='STATUS_NO_INSTANCES')return pendingInstance(pid)??error;
    if(statusCode(error)==='STATUS_NOT_READY'&&pendingCode(error))
      return pendingInstance(pid,'STATUS_NOT_READY')??Error('Original Editor PID '+pid+' exited during STATUS_NOT_READY.');
    return error;
  }
  async function readState(root,name,read){
    try{return await read();}
    catch(error){
      if(unansweredRead(error)==='vm_automation_call')
        throw new UnansweredRead('EDITOR_NO_REPLY on '+nameOf(root)+' '+name);
      throw error;
    }
  }

  async function refreshState(mask,before){
    const reads=await Promise.allSettled(selected(mask).map(async root=>{
      const connection=createUnityCliClient({commandMode:'oneshot',projectPath:root,executablePath:unity});
      try{
        const {result:s}=await readState(root,'vm_pt_queue_refresh_state',()=>
          connection.automation('vm_pt_queue_refresh_state',{}, {timeoutMs:30000}));
        if(!s?.project||path.relative(root,s.project))throw Error('Unconfirmed manual refresh project for '+root);
        if(s.manual===false)throw new InactiveRefresh('Manual refresh is not active for '+root+'. Use an exclusive edit and compile first.');
        if(s.manual!==true||![s.imports,s.compilations,s.domains].every(Number.isSafeInteger)||s.domains<1)
          throw Error('Invalid manual refresh counters for '+root);
        return {side:nameOf(root),manual:true,imports:s.imports,compilations:s.compilations,domains:s.domains};
      }catch(error){
        throw boundReadError(error,boundPid(before,root));
      }finally{connection.close();}
    }));
    // Do not retry one side over a live read on the other. A hard failure
    // (e.g. a different project) must never be hidden by a transport retry.
    const failures=reads.filter(r=>r.status==='rejected');
    if(failures.length)throw (failures.find(r=>!pendingEditor(r.reason))??failures[0]).reason;
    return reads.map(r=>r.value);
  }

  function pendingCode(error){
    if(error instanceof UnansweredRead)return 'EDITOR_NO_REPLY';
    if(error instanceof PendingInstance)return error.code;
    const code=statusCode(error);
    // Only an unambiguous structured busy reply can defer a status check.
    if(code==='STATUS_NOT_READY')return notReady(statusErrors(error))&&
      (!error.code||error.code==='cli_command_failed')?code:undefined;
    if(['STATUS_ALL_UNREACHABLE','STATUS_PIPELINE_LOAD_PENDING','EDITOR_NOT_RUNNING'].includes(code))return code;
    if(['cli_deadline','cli_pipe_error','cli_eof','cli_exited'].includes(error.code))return error.code;
    return /STATUS_PIPELINE_LOAD_PENDING|STATUS_ALL_UNREACHABLE|EDITOR_NOT_RUNNING|No Pipeline instance found/.exec(error.message)?.[0];
  }
  const pendingEditor=error=>!!pendingCode(error);
  const readDetail=error=>error instanceof UnansweredRead||error instanceof PendingInstance?error.message:
    pendingCode(error)==='STATUS_NOT_READY'?'STATUS_NOT_READY. Waiting for the Editor main thread.':undefined;
  const unavailable=error=>readDetail(error)??'Unity CLI temporarily unreachable ('+pendingCode(error)+')';

  // For snapshots outside an existing polling loop, a lost response
  // invalidates the preceding idle check. Check the same Editor(s) before
  // another read. No retry of the compiler, script or another mutation.
  async function counterSnapshot(read,{recheck,note,now,sleep}){
    const deadline=now()+180000;
    let reason;
    for(;;){
      const start=now();
      if(reason){
        const issue=await recheck();
        if(now()>=deadline)throw Error('Manual refresh counters unconfirmed. '+(issue||reason));
        reason=issue;
      }
      if(!reason){
        try{
          return await read();
        }catch(error){
          if(!pendingEditor(error))throw error;
          reason=unavailable(error);
        }
      }
      note(reason);
      await waitForNextProbe(start,5000,deadline,sleep,now);
      if(now()>=deadline)throw Error('Manual refresh counters unconfirmed. '+reason);
    }
  }

  // A single polling loop owns one official NDJSON shell per Editor. Only
  // status runs there. Each request still discovers and validates the main
  // instance. Dynamic commands keep their separate one-shot envelopes.
  function statusSession({statusResult,pipelineStopped,observedReload,editorResult,recoveryUntil}={},now=clockMs){
    // A native job or final Player build can leave discovery waiting for
    // another Editor. Keep the normal main-thread check inside the same
    // recovery deadline. Ordinary discovery uses its original short limit.
    function readBudget(stage){
      if(recoveryUntil==null)return stage==='status'?statusTimeoutMs:30000;
      const left=Math.floor(recoveryUntil-now());
      if(left<1)throw Error('Editor recovery window expired before '+stage+'.');
      return stage==='status'?Math.min(150000,left,Math.max(statusTimeoutMs,left-30000)):Math.min(left,30000);
    }
    let client,root,unreachableBeforeReload=false;
    function close(){client?.close();client=undefined;}
    async function read(project,expectedPid){
      if(root&&root!==project)throw Error('Cannot share a status session between Editors.');
      root=project;
      const started=now(),fresh=!client,afterReload=observedReload?.()===true;
      client??=createUnityCliClient({commandMode:'oneshot',projectPath:root,executablePath:unity});
      let outcome='error',rechecking=false,unavailable=false;
      try{
        const status=await client.request(['status','--project-path',root],{timeoutMs:readBudget('status')});
        const instances=status.envelope.data.instances;
        if(Array.isArray(instances)&&!instances.length){
          const missing=pendingInstance(expectedPid);
          if(missing)throw missing;
        }
        const main=instances.filter(i=>i.role==='main'&&!path.relative(root,i.projectPath));
        if(main.length!==1||!validPid(main[0].pid))throw Error('Expected one bound Editor for '+root);
        if(validPid(expectedPid)&&expectedPid!==main[0].pid)throw Error(nameOf(root)+' Editor instance changed');
        outcome=['compiling','reloading'].includes(main[0].state)?main[0].state:'reachable';
        return main[0];
      }catch(error){
        const code=statusCode(error);
        const errors=statusErrors(error);
        unavailable=error.code==='cli_command_failed'&&Array.isArray(errors)&&errors.length===1&&
          ['STATUS_ALL_UNREACHABLE','STATUS_PIPELINE_LOAD_PENDING'].includes(code);
        const issue=boundReadError(error,expectedPid);
        rechecking=issue instanceof PendingInstance;
        outcome=code==='STATUS_NO_INSTANCES'?code:pendingCode(issue)??'error';
        // A structured busy reply proves that the shell itself answered.
        // On timeout, EOF or a broken frame discard only this side's shell.
        if(!rechecking&&(error.code!=='cli_command_failed'||!code))close();
        throw issue;
      }finally{
        // One discovery process returned a single unreachable error on both
        // sides of a witnessed domain boundary. Retire only this idle shell.
        // The next normal poll must still resolve the same project and PID.
        const unreachable=unavailable&&outcome==='STATUS_ALL_UNREACHABLE';
        const renew=afterReload&&!fresh&&unreachableBeforeReload&&unreachable&&validPid(expectedPid);
        unreachableBeforeReload=!afterReload&&unreachable;
        if(renew)close();
        statusResult?.(outcome,now()-started,fresh,rechecking,unavailable,renew);
      }
    }
    // Keep main-thread state reads separate from instance discovery. A
    // reachable status is not an idle reply, even on the same PID.
    return {read,close,pipelineStopped,now,editorResult,readBudget};
  }

  // Only a fresh, complete negative *status* for each exact project can
  // participate in a closed-test resolution. A failed Automation lookup,
  // failed enumeration or an empty success response is not such a receipt.
  async function verifyClosed(mask){
    const checks=await Promise.allSettled(selected(mask).map(async root=>{
      const session=statusSession();
      try{
        await session.read(root);
      }catch(error){
        const reply=error?.details?.response?.envelope;
        const data=reply?.data;
        const empty=data?.count===0&&data.total===0&&data.nextPage===null&&data.partial===false&&
          Array.isArray(data.instances)&&!data.instances.length&&Array.isArray(data.items)&&!data.items.length;
        if(error instanceof UnityCliError&&error.code==='cli_command_failed'&&reply?.success===false&&
           reply.command==='status'&&Array.isArray(reply.errors)&&reply.errors.length===1&&
           reply.errors[0]?.code==='STATUS_NO_INSTANCES'&&Array.isArray(reply.warnings)&&!reply.warnings.length&&empty)return;
        throw Error(nameOf(root)+' closure not confirmed. '+(reply?.warnings?.length?'Editor enumeration warned. ':'')+error.message);
      }finally{session.close();}
      throw Error(nameOf(root)+' Editor still listed. Verify the live Editors before resolving.');
    }));
    const failed=checks.find(c=>c.status==='rejected');
    if(failed)throw failed.reason;
  }

  async function inspect(root,step,session,expectedPid,returnToEdit=false,restorationTicket,recoveryUntil){
    const polling=session??statusSession({recoveryUntil});
    const connection=createUnityCliClient({commandMode:'oneshot',projectPath:root,executablePath:unity});
    let instance,readingAt,hostRead=false;
    function editorResult(outcome){
      if(readingAt==null)return;
      polling.editorResult(outcome,Math.max(0,polling.now()-readingAt));
      readingAt=undefined;
    }
    function barrier(next){
      const hold=polling.pipelineStopped?.(next);
      if(hold)return {side:nameOf(root),pid:instance.pid,stable:false,pending:true,
        pendingCode:'PIPELINE_STOPPED',busy:reloadWait(hold)};
    }
    try{
      instance=await polling.read(root,expectedPid);
      // Do not submit another command to a domain the official status
      // request has already identified as busy or shutting down.
      if(['compiling','reloading'].includes(instance.state))
        return {side:nameOf(root),pid:instance.pid,stable:false,pending:true,busy:'Unity status reports '+instance.state};
      // The Pipeline may have stopped while status itself was in flight.
      const afterStatus=barrier('vm_auto_editor_state');
      if(afterStatus)return afterStatus;
      step?.('vm_auto_editor_state');
      if(polling.editorResult)readingAt=polling.now();
      const {result:s}=await readState(root,'vm_auto_editor_state',()=>
        connection.automation('vm_auto_editor_state',{}, {timeoutMs:polling.readBudget?.('vm_auto_editor_state')??30000}));
      if(!s?.projectPath||path.relative(root,s.projectPath)||typeof s.isPlaying!=='boolean')
        throw Error('Unconfirmed Editor identity for '+root);
      const state={side:nameOf(root),pid:instance.pid,playing:s.isPlaying,paused:s.isPaused,
        stable:s.isIdle===true&&s.isCompiling===false&&s.isUpdating===false&&s.isChangingPlayMode===false,
        scene:s.activeScenePath,dirty:s.sceneDirty};
      editorResult(state.stable?'idle':'busy');
      if(!state.stable)state.busy=['isCompiling','isUpdating','isChangingPlayMode'].filter(key=>s[key]===true).join(', ')||
        (s.isIdle===false?'isIdle=false':'Idle state incomplete');
      if(state.stable){
        const afterState=barrier(state.playing&&inspectHost?'inspectHost':'editor_verification');
        if(afterState)return afterState;
      }
      // During test restoration a role which entered in Edit must exit
      // Play even if a host would be idle. Do not send an unnecessary
      // project command to the domain that is trying to shut down.
      if(state.playing&&state.stable&&inspectHost&&!returnToEdit){
        hostRead=true;
        step?.('inspectHost');
        // The project can distinguish an explicit startup failure from
        // ordinary warmup in this same read. Neither can authorize a stop.
        const failed=()=>{state.failedHost=true;};
        const activity=(phase,soleDetached)=>{
          if(!['closing','active'].includes(phase)||state.hostActivity)throw Error('Invalid listener activity.');
          state.hostActivity=phase;
          // Optional project proof of one detached session. Never retain
          // the raw identifier or use this observation as permission to stop.
          if(restorationTicket&&state.paused===false&&state.dirty===false&&phase==='closing'&&typeof soleDetached==='string'&&
             soleDetached.length<=256&&soleDetached.trim()===soleDetached&&soleDetached)
            state.closingProof=createHash('sha256').update(JSON.stringify([restorationTicket,state.side,soleDetached])).digest('hex');
        };
        state.idleHost=(await readState(root,'inspectHost',()=>inspectHost(connection,state.side,failed,activity)))===true;
        if([state.idleHost,state.failedHost,state.hostActivity].filter(Boolean).length>1)
          throw Error('Conflicting listener observations.');
      }
      return state;
    }catch(error){
      // A one-shot read can lose readiness after status confirmed the PID.
      if(instance)error=boundReadError(error,instance.pid);
      const code=pendingCode(error),pendingStep=hostRead?'inspectHost':readingAt!=null?'vm_auto_editor_state':undefined;
      const busy=readDetail(error)??(pendingStep&&code?pendingStep+' temporarily unavailable ('+code+')':undefined);
      editorResult(code??'error');
      if(statusCode(error)==='STATUS_NO_INSTANCES')return {side:nameOf(root),closed:true};
      if(code)return {side:nameOf(root),stable:false,pending:true,pendingCode:code,busy,
        ...(pendingStep?{pendingStep}:{})};
      throw error;
    }finally{
      connection.close();
      if(!session)polling.close();
    }
  }
  const inspectEditors=(mask,observe,{session,before,restoring=false,restorationTicket,recoveryUntil}={})=>Promise.all(selected(mask).map(async root=>{
    const side=nameOf(root),pid=boundPid(before,root);
    const returnToEdit=restoring&&validPid(pid)&&before.find(s=>s.side===side)?.playing===false;
    const editor=await inspect(root,step=>observe?.(side,step),session,pid,returnToEdit,restorationTicket,recoveryUntil);
    // A failed read plus definite loss of the bound instance defeats
    // continuity. End the retry loop in review, never as a closure proof.
    if(restoring&&restorationTicket&&editor.pending&&validPid(pid)&&!pendingInstance(pid))
      throw Error(side+' original Editor exited during test restoration. Check its original receipts and verify closure or reopen.');
    observe?.(side,'observed',editor);
    return editor;
  }));

  function obstacle(spec,states,before,restoring=false){
    if(spec.listener)return listenerIssue(spec.listener,states,before);
    if(spec.guardPeer&&!before)return listenerIssue({side:spec.guardPeer},states,null,true);
    const pending=states.find(s=>s.pending);
    if(pending)return pending.side+' '+editorWait(pending);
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
      if(!s.stable||s.paused!==false)return s.side+' busy, paused or changing Play Mode'+
        (restoring&&s.busy?' ('+s.busy+')':'');
      if(old&&!old.closed&&old.pid!==s.pid)throw Error(s.side+' Editor instance changed');
      if(s.playing){
        if(spec.test&&old?.playing&&old.idleHost&&validPid(old.pid)&&old.pid===s.pid){
          if(old.scene&&old.scene!==s.scene)throw Error(s.side+' listener scene changed.');
          if(old.dirty===false&&s.dirty!==false)return s.side+' listener scene is no longer confirmed saved.';
          if(s.failedHost)return s.side+' original listener reported failure'+(restoring?' after script exit.':'.');
          if(s.hostActivity==='closing')return s.side+' original listener sessions are closing. Waiting for verified idle.';
          if(s.hostActivity==='active')return s.side+' original listener has an active or starting session. Waiting for verified idle.';
        }
        if(restoring&&spec.test&&validPid(old?.pid)&&old.pid===s.pid){
          if(old.playing===false)return s.side+' still in Play after script exit. Waiting for the original Editor to return to Edit Mode.';
          if(old.playing&&old.idleHost===true&&s.idleHost!==true)
            return s.side+' original listener not yet confirmed idle after script exit.';
        }
        if(s.hostActivity)return s.side+' listener '+(s.hostActivity==='closing'?'sessions are closing.':'has an active or starting session.');
        const sharedHost=s.idleHost&&spec.allowHost&&!(spec.build&masks[s.side])&&
          (spec.kind==='open'||!old||old.playing);
        if(!sharedHost&&s.idleHost===true){
          const detail=s.side+' '+idlePlay+(s.listenerOrigin?' (last verified by #'+s.listenerOrigin.seq+')':'');
          if(spec.test){
            const peer=Object.keys(roots).find(role=>role!==s.side&&(masks[role]&spec.mask));
            if(peer&&spec.allowHost&&(spec.build&masks[s.side]))return detail+
              '. Requested compilation includes '+s.side+'. Wait for Edit Mode. If the listener already has the intended inputs, '+
              'a new verify '+peer+' '+spec.kind+' request can reuse it after an idle check.';
            return detail+'. This test requires Edit Mode.';
          }
          if(spec.kind==='patch'){
            const advice=s.dirty===false&&masks.both===3&&inspectHost&&patchAdvice(s.side,s.scene);
            return detail+'. '+(advice||'A patch requires Edit Mode. Wait for the listener to exit normally.');
          }
          if(spec.kind==='edit'&&spec.mask===3&&s.dirty===false&&s.scene&&inspectHost)
            return detail+'. If authorized, use begin both --exclusive --idle-listener '+s.side+' '+s.scene+
              ' and finish <id> compile. Never stop a listener from a pending edit.';
          return detail+(s.dirty===false&&s.scene?'. For a paired migration use --idle-listener '+s.side+' '+s.scene:'');
        }
        if(!sharedHost)return s.side+' '+outsidePlay;
      }
      if(old&&!old.closed&&old.playing&&!s.playing&&!spec.releaseHost)throw Error('A pre-existing listener was stopped.');
      if(!before&&(s.dirty&&spec.test||(spec.prepare||spec.settingsWrite)&&s.dirty!==false))return s.side+' has an unsaved scene';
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

  // script recompile_status is the one read-only command here that returns
  // raw stdout. Require a completed process and an explicit busy envelope.
  async function readCompilerStatus(request,started,expectedPid){
    let raw,failure;
    try{raw=await compilerReply(request,started);}
    catch(error){
      if(error.unresolvedPid||error.killed||error.signal||!Number.isInteger(error.code)||!error.stdout)throw error;
      failure=error;
      raw=error.stdout;
    }
    const result=JSON.parse(raw);
    if(result?.success===false&&result.data==null&&notReady(result.errors))
      throw boundReadError(new UnityCliError('cli_command_failed','STATUS_NOT_READY',{result}),expectedPid);
    if(failure)throw failure;
    return result;
  }

  async function reloadObservation(mask,prior,readRefresh,trace){
    let current;
    try{[current]=await readRefresh(mask);}
    catch(error){
      trace.refreshResult(pendingCode(error)??'error');
      throw error;
    }
    trace.refreshResult(current.domains<=prior.domains?'previous_domain':
      current.compilations!==prior.compilations+1?'unexpected_count':'confirmed');
    if(current.domains<=prior.domains)return {waiting:'Waiting for domain > '+prior.domains+' (observed '+current.domains+
      '), compilations '+current.compilations+' expected '+(prior.compilations+1)+'.'};
    if(current.compilations!==prior.compilations+1)return {reason:'Unexpected compilation count.'};
    return {after:current.domains,snapshot:current};
  }

  // Pipeline writes the completed result before domain reload. Its native
  // failure flag can still describe the previous compile during that interval.
  async function confirmAfterReload(root,mask,prior,trace,options){
    const session=statusSession(trace,options.now);
    try{return await confirmStatus(root,mask,prior,trace,session,options);}
    finally{session.close();}
  }

  async function confirmStatus(root,mask,prior,trace,session,{readEditor,readRefresh,launch,sleep,expectedPid,now}){
    const {check}=trace;
    const deadline=now()+180000;
    let paused=false;
    while(now()<deadline){
      const started=now();
      const hold=session.pipelineStopped?.()||prior.manual===true&&trace.unloadRetry(deadline);
      if(hold){
        if(paused!==hold)check(hold,reloadWait(hold));
        paused=hold;
        await waitForNextProbe(started,1000,deadline,sleep,now);
        continue;
      }
      paused=false;
      let unmet;
      try{
        check('status');
        const editor=await readEditor(root,check,session,expectedPid);
        if(editor.pendingCode==='PIPELINE_STOPPED')continue;
        unmet=editorWait(editor);
        if(editor.closed||editor.playing||editor.paused)return {reason:unmet+' during reload confirmation.'};
        if(!editor.pending&&expectedPid&&editor.pid!==expectedPid)return {reason:'Editor instance changed during reload confirmation.'};
        if(!unmet){
          check('vm_pt_queue_refresh_state');
          const current=await reloadObservation(mask,prior,readRefresh,trace);
          if(current.reason)return current;
          if(!current.waiting){
            if(session.pipelineStopped?.('recompile_status'))continue;
            const request=launch(unity,['--json','--non-interactive','--no-banner','command',
              '--project-path',root,'--timeout','30','script','recompile_status'],
              {cwd:root,windowsHide:true,timeout:35000,maxBuffer:4*1024*1024});
            const {status,failed,errors,compilationFailed}=await readCompilerStatus(request,
              pid=>check('recompile_status','',pid),expectedPid);
            return {editor,before:prior.domains,after:current.after,status,failed,compilationFailed,
              errors:Array.isArray(errors)?errors.slice(0,1).map(e=>String(e).slice(0,200)):null};
          }
          unmet=current.waiting;
        }
      }catch(error){
        if(error.unresolvedPid)throw error;
        if(!pendingEditor(error))return {reason:'Failed to confirm the post-reload status.'};
        unmet=unavailable(error);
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

  const compileStatus=data=>['completed','up_to_date','failed','compiling','triggered','idle'].includes(data?.status)?
    data.status:undefined;

  // A short read-only preview for the owner. Unity may return data:null
  // and only outer envelope errors. Never copy arbitrary reply metadata.
  function compilerDiagnostics(reply){
    const {data}=reply;
    const count=value=>Number.isSafeInteger(value)&&value>=0?value:null;
    const messages=[];
    let truncated=false,remaining=16384;
    function collect(errors){
      if(!Array.isArray(errors))return;
      for(const item of errors){
        const message=typeof item==='string'?item:item?.message;
        if(typeof message!=='string'){truncated=true;continue;}
        const file=typeof item?.file==='string'?item.file:'';
        const code=typeof item?.code==='string'?item.code:'';
        const column=Number.isSafeInteger(item?.column)?','+item.column:'';
        const location=file&&Number.isSafeInteger(item.line)?'('+item.line+column+')':'';
        if(file.length>512||code.length>64)truncated=true;
        const prefix=[file.slice(0,512)+location,code.slice(0,64)].filter(Boolean).join(' ');
        for(let from=0;from<message.length;){
          if(messages.length>=32){truncated=true;return;}
          const newline=message.indexOf('\n',from);
          const end=newline<0?message.length:newline;
          const line=message.slice(from,Math.min(end,from+512)).trim();
          if(end-from>512)truncated=true;
          from=end+1;
          if(!line)continue;
          const text=prefix?prefix+' '+line:line;
          if(text.length>512)truncated=true;
          if(/jobAccessToken|job_access_token|cleanupToken|cleanup_token/i.test(text)){truncated=true;continue;}
          const sample=text.slice(0,512);
          remaining-=JSON.stringify(sample).length+1;
          if(remaining<0){truncated=true;return;}
          messages.push(sample);
        }
      }
    }
    collect(data?.errors);
    collect(reply.errors);
    return {status:compileStatus(data),errors:count(data?.summary?.errors),warnings:count(data?.summary?.warnings),messages,truncated};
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
        data:data==null?null:{status:compileStatus(data),summary:{errors:data.summary?.errors,warnings:data.summary?.warnings},
          compiling:data.compiling,failed:data.failed,compilationFailed:data.compilationFailed,
          errors:sample(data.errors,21000),warnings:sample(data.warnings,2400)}}};
    }));
  }
  async function compile(mask,child,{launch=promisify(execFile),resources={},
    readEditor=inspect,readRefresh=refreshState,manual=manualRequested,sleep=pause,onCompiled,editors,priorNotice,requireManual=false,now=clockMs}={}){
    const targets=selected(mask),paired=targets.length===2;
    const sequential=paired?serialReason(targets,resources):'';
    // Physical headroom is a diagnostic. Neither RAM nor a previous reload
    // establishes the commit capacity available to either Editor.
    function freeMiB(){
      try{
        const bytes=resources.free??availableBytes();
        if(Number.isFinite(bytes)&&bytes>=0)return Math.floor(bytes/MiB);
      }catch{/* A missing sample must not hold either Editor. */}
      return null;
    }
    const admittedAt=paired?now():null,initial=paired?freeMiB():null;
    let firstLaunch;
    function skip(side){
      const issue='Not dispatched. Earlier compiler outcome is unknown.';
      child(null,{side,phase:'skipped',reason:issue});
      return {side,issue};
    }
    async function runSide(root,run){
      const side=nameOf(root),target=masks[side];
      const report=(phase,pid=null,reason='')=>child(pid,{side,phase,reason});
      report('preparing');
      const expectedPid=boundPid(editors,root);
      const counters=mask=>readRefresh(mask,editors);
      let prior;
      if(requireManual||manual(target)){
        // The marker can precede the probe during first installation.
        // A missing reply or failed identity check is not a missing probe.
        let last;
        try{
          [prior]=await counterSnapshot(()=>counters(target),{now,sleep,
            note:reason=>{last=reason;report('preparing',null,reason);},
            recheck:async()=>{
              const editor=await readEditor(root,undefined,undefined,expectedPid);
              if(!editor.pending&&(!expectedPid||editor.pid!==expectedPid||editor.closed||editor.playing||
                 editor.paused||editor.dirty===true)){
                last='Editor changed before compilation.';
                throw Error(last);
              }
              return editorWait(editor);
            }});
          if(requireManual&&(prior?.manual!==true||prior.side!==side))
            throw Error('Manual refresh baseline missing or changed.');
        }catch(error){
          const installing=!requireManual&&!last&&(error instanceof InactiveRefresh||
            error.code==='automation_failed'&&error.details?.owner?.error?.code==='command_not_found'||
            error.code==='cli_command_failed'&&error.details?.result?.errors?.[0]?.code==='COMMAND_NOT_FOUND');
          if(!installing){
            const issue='Not dispatched. Manual refresh baseline unconfirmed. '+(last??'Check the project and probe response.');
            report('skipped',null,issue);
            return {side,issue};
          }
        }
      }
      // Do not queue the second launch behind the first compiler, a
      // read-only reload probe or a memory timer. An already known loss
      // of ownership still stops any mutation that has not yet started.
      let admission;
      if(paired){
        const peer=firstLaunch;
        if(peer?.done&&peer.issue)return skip(side);
        const dispatchMiB=freeMiB();
        admission={mode:!peer?'first':sequential?'serial':'parallel',
          ...(sequential?{reason:sequential}:{}),availableMiB:initial,dispatchMiB,
          ...(peer?{peer:peer.side}:{}),sinceAdmissionMs:Math.max(0,now()-admittedAt)};
        firstLaunch??=run;
      }
      // A large import can still be reloading at the old three-minute mark.
      // Give each Editor its own deadline. Never replay a timed-out mutation.
      const seconds=600;
      const trace=compilerTiming(root,side,child,now,()=>validPid(expectedPid)&&alive(expectedPid),admission);
      const before=pipelineStamp(root);
      const request=launch(unity,['--json','--non-interactive','--no-banner','recompile',
        '--project-path',root,'--timeout',String(seconds)],{cwd:root,windowsHide:true,timeout:(seconds+30)*1000,maxBuffer:4*1024*1024});
      run.trace=trace;
      const raw=await compilerReply(request,trace.started,trace.exited);
      const reply=JSON.parse(raw);
      const data=reply?.data;
      const transportFailure=Array.isArray(reply?.errors)&&reply.errors.some(e=>
        unansweredCommand(e)||/TIMEOUT|DEADLINE|UNREACHABLE|LOST_CONNECTION/i.test(e?.code??''));
      if(!reply||reply.command!=='recompile'||typeof reply.success!=='boolean'||data?.compiling===true||transportFailure){
        const issue=transportFailure?'CLI timeout or connection lost.':'Unexpected or incomplete recompile response.';
        trace.verdict('uncertain',issue);
        return {side,reply,issue};
      }
      // The compiler process has exited. Its Editor can still be reloading.
      // A read-only confirmation has its own tracked PID.
      let confirmedEditor,postReload;
      if(prior&&data?.status==='completed')trace.expectDomain();
      if(prior&&data?.compilationFailed===true&&compilationPassed({...reply,data:{...data,compilationFailed:false}})){
        // Keep the bound observation local. Only the counters and compiler
        // status belong in the durable receipt, never scene or host details.
        ({editor:confirmedEditor,...postReload}=await confirmAfterReload(root,target,prior,trace,
          {readEditor,readRefresh:counters,launch,sleep,expectedPid,now}));
      }
      const passed=compilationPassed(reply,postReload);
      const locations=passed?undefined:collectCompilerErrors(root,reply,before,priorNotice?.(side));
      trace.verdict(passed?'succeeded':'failed',passed?'':postReload?.reason??'Unity reported a compilation failure.',
        null,compilerDiagnostics(reply),locations);
      // An idle observation can still come from the previous domain. Require
      // proof in this Editor's readback, never in the sibling's launch path.
      const domain=prior&&passed&&!postReload&&data.status==='completed'?async()=>{
        let observed;
        try{observed=await reloadObservation(target,prior,counters,trace);}
        catch(error){
          if(!pendingEditor(error))throw error;
          return {waiting:unavailable(error),lost:true};
        }
        if(observed.reason)throw Error(side+' '+observed.reason);
        return observed;
      }:undefined;
      onCompiled?.(side,{record:trace.inspect,domain,statusResult:trace.statusResult,recheck:trace.recheck,watchMemory:trace.watchMemory,
        observedReload:trace.observedReload,editorResult:trace.editorResult,
        upToDate:passed&&validPid(expectedPid)&&data.status==='up_to_date'&&data.compilationFailed!==true,
        confirmedEditor:passed&&validPid(expectedPid)&&confirmedEditor?.pid===expectedPid&&
          confirmedEditor.side===side&&confirmedEditor.playing===false?confirmedEditor:undefined,
        reloadDeadline:domain?trace.reloadDeadline:undefined,
        unloadRetry:domain&&prior.manual===true?trace.unloadRetry:undefined,
        pipelineStopped:passed&&!postReload&&data.status==='completed'?trace.pipelineStopped:undefined});
      return {side,reply,postReload};
    }
    async function attempt(root){
      const run={side:nameOf(root),issue:true};
      try{
        const result=await runSide(root,run);
        run.issue=!!result.issue;
        return result;
      }
      catch(error){
        const side=nameOf(root);
        const issue=error.unresolvedPid?'Compiler CLI exit not confirmed.':error.killed?'CLI process timed out or was killed.':
          'Cannot confirm the compiler result ('+String(error.code??error.name).slice(0,48)+').';
        if(run.trace)run.trace.verdict('uncertain',issue,error.unresolvedPid);
        else child(null,{side,phase:'uncertain',reason:issue});
        return {side,issue};
      }finally{
        run.done=true;
      }
    }
    let settled;
    if(sequential){
      const [first,next]=targets;
      child(null,{side:nameOf(next),phase:'waiting',reason:'Waiting for '+nameOf(first)+'. '+sequential});
      const [leader]=await Promise.allSettled([attempt(first)]);
      const second=leader.status==='rejected'||leader.value.issue?
        Promise.resolve().then(()=>skip(nameOf(next))):attempt(next);
      settled=[leader,...await Promise.allSettled([second])];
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
    delete processEnv.UNITY_QUEUE_RESULT;
    const channel=!ps&&spec.test&&spec.kind==='script'&&budget?.resultChannel;
    if(channel)processEnv.UNITY_QUEUE_RESULT=channel;
    if(spec.prepare)processEnv.UNITY_QUEUE_PREPARING_TEST='1';
    if(budget?.guard)processEnv.UNITY_QUEUE_TEST_INPUTS=JSON.stringify({
      roots:selected(spec.mask),mask:spec.mask,file:spec.file,...budget.guard
    });
    return new Promise((resolve,reject)=>{
      const stdio=['ignore','pipe','pipe'];
      if(channel)stdio.push('ipc');
      const task=spawn(command,argv,{cwd:primary,windowsHide:true,stdio,env:processEnv});
      // The registered Node child may hand off one bounded file manifest.
      // No payload or return command is ever parsed from ordinary stdout.
      if(channel)task.on('message',packet=>{
        const valid=!budget.resultPacket&&packet?.channel===channel&&typeof packet.data==='string'&&
          Buffer.byteLength(packet.data)<=256*1024;
        budget.resultPacket=valid?{data:packet.data}:{invalid:true};
        if(task.connected)task.send({channel,accepted:valid},error=>{
          if(error)budget.resultPacket={invalid:true};
        });
      });
      task.once('error',reject);
      let output='',errors='',truncated=false;
      task.stdout.setEncoding('utf8').on('data',data=>{
        output+=data;
        if(output.length>65536){output=output.slice(-65536);truncated=true;}
      });
      task.stderr.setEncoding('utf8').on('data',data=>{
        budget?.onScriptError?.(data);
        errors=(errors+data).slice(-32768);
      });
      task.once('close',(code,signal)=>{
        try{child(null);}catch(error){reject(error);return;}
        if(signal||code===null){
          // The owner can still diagnose the partial run. No terminal code
          // is known, so keep the ticket for the usual recovery checks.
          resolve({code:null,interrupted:true,output,errors});
          return;
        }
        resolve({code,output,errors,reason:truncated?'Output tail only. Consult the original report.':''});
      });
      child(task.pid??null);
    });
  }
  const manualRequested=mask=>selected(mask).every(root=>fs.existsSync(path.join(root,'ProjectSettings','VMUnityManualRefresh.enabled')));
  const listenerClient=side=>createUnityCliClient({commandMode:'oneshot',projectPath:roots[side],executablePath:unity});
  return {describe,revision,entryRevision,assemblies,loadedRevision,pendingSources,manualRequested,refreshState,inspectEditors,
    obstacle,compile,execute,observeGraphics,pause,compilationPassed,compilationOutput,rejectedResult,pendingEditor,listenerClient,
    counterSnapshot,statusSession,verifyClosed};
}
