// Only the script holding the original receipt can contact its job. SQLite
// carries a one-use operation ID and anonymous progress, never a capability.
import {randomUUID,createHash} from 'node:crypto';
import {startEvidence} from './test-evidence.mjs';
import {recordPlayerResult} from './compile-notices.mjs';
import {firstStack,exceptionLocation} from './repeated-exceptions.mjs';
import {setTimeout as pause} from 'node:timers/promises';
import {UnityCliError,redactCapabilities,nativeJobFailed} from '../unity-cli-client.mjs';

export function nativeView(db,id,details=false){
  if(!db.hasNativeOperations)return;
  const row=db.sql("SELECT * FROM native_operations WHERE id=?").get(id);
  if(!row)return;
  const {status,started,observed,progressed,deadline,cancellation}=row;
  const view={status,started,observed,progressed,deadline:deadline??undefined,cancellation:cancellation??undefined};
  if(details){
    view.side=row.side;
    if(row.can_cancel&&!cancellation&&['queued','running'].includes(status))
      view.cancel=['cancel-native',id,row.operation];
  }
  return view;
}

// Read the snapshot already collected by the original worker. Public
// progress never reveals the operation, caller, arguments or capability.
export function nativeProgress(db,row,test){
  if(row?.state!=='running'||row.requested!=='native')return;
  const snapshot=test?.native??nativeView(db,row.id);
  if(!snapshot)return;
  const now=Date.now();
  return {...snapshot,elapsedMs:Math.max(0,now-snapshot.started),
    lastReplyAgeMs:snapshot.observed==null?null:Math.max(0,now-snapshot.observed),
    lastStepAgeMs:Math.max(0,now-snapshot.progressed),
    remainingMs:snapshot.deadline==null?undefined:Math.max(0,snapshot.deadline-now)};
}

export function nativeTiming(p){
  if(!p)return '';
  const seconds=ms=>Math.floor(ms/1000)+'s';
  return ['native='+p.status,'elapsed='+seconds(p.elapsedMs),
    'last-reply='+(p.lastReplyAgeMs==null?'unconfirmed':seconds(p.lastReplyAgeMs)+' ago'),
    'last-step='+seconds(p.lastStepAgeMs)+' ago',
    p.remainingMs!=null&&'job-budget='+seconds(p.remainingMs)].filter(Boolean).join(' ');
}

export function requestNativeCancel(db,id,operation){
  return db.transaction(()=>{
    const job=db.mine(id);
    if(job.state!=='running'||job.requested!=='native'||!db.hasLiveProcess(job)||
        !db.sql("UPDATE native_operations SET cancellation='requested' WHERE id=? AND operation=? "+
          "AND can_cancel=1 AND status IN ('queued','running') AND cancellation IS NULL "+
          "AND EXISTS(SELECT 1 FROM test_reports WHERE id=? AND script_code IS NULL)").run(id,operation,id).changes)
      throw Error('No matching cancellable work. Recheck status for this ticket. Do not target a later job.');
    return {id,seq:job.seq,requested:true,nativePending:true,
      next:'Wait for the original status. A request cannot release the Editor or confirm cancellation.'};
  });
}

const present=s=>typeof s==='string'&&s.length>0;
const cancelTool='vm_auto_jobs_cancel';
const confirmed=s=>s==='succeeded'||nativeJobFailed(s);
const mismatch=()=>new UnityCliError('native_job_mismatch','Check the original native job identity. No replacement or retry.');
const timeout=()=>new UnityCliError('native_job_pending','Original job has no confirmed terminal receipt. Keep the ticket and resume only its original poll.');

// A Player subtarget change may temporarily unload the Pipeline. Retry
// only this bound read inside the original budget, never a submission.
function buildReaderBusy(c,error){
  const reply=error?.details?.result;
  if(c.job_type!=='player-build'||!(error instanceof UnityCliError)||error.code!=='cli_command_failed'||
      error.details.commandMode!=='oneshot'||reply?.success!==false||reply.data!=null||
      reply.jobId!=null||reply.jobType!=null||reply.status!=null||
      !Array.isArray(reply.errors)||reply.errors.length!==1)return false;
  return ['STATUS_NOT_READY','STATUS_PIPELINE_LOAD_PENDING','STATUS_ALL_UNREACHABLE'].includes(reply.errors[0]?.code);
}

// The source verdict and the owner's asynchronous retirement are separate.
// Keep tokens in the script only and bind the first published identity.
function trackCleanup(c,snapshot){
  c.started||=present(snapshot.startedAt)||snapshot.status==='running';
  for(const field of ['asyncCleanupContract','cleanupToken','resourceOwnerLifetime']){
    if(!present(snapshot[field]))continue;
    if(c[field]&&c[field]!==snapshot[field])throw mismatch();
    c[field]=snapshot[field];
  }
}

function requireRetirement(c,snapshot){
  const result=snapshot.cleanupResult;
  const status=snapshot.cleanupStatus;
  const reject=()=>{throw new UnityCliError('native_cleanup_unconfirmed',
    'Original job cleanup is not confirmed. Check the resource owner and the original receipt before continuing.');};
  if(snapshot.cleanupError||result?.ResourcesReleased===false||
     status!=null&&!['none','available','succeeded'].includes(status))reject();
  if(!c.asyncCleanupContract)return;
  if(c.asyncCleanupContract!=='async-cleanup-receipt-v1')reject();
  // A canceled job which never started has no resource owner to retire.
  if(!c.started&&!c.cleanupToken&&!result&&['canceled','cancelled'].includes(snapshot.status))return;
  if(status!=='succeeded'||!present(c.cleanupToken)||result?.JobID!==c.job_id||
     result.CleanupToken!==c.cleanupToken||result.ResourcesReleased!==true||result.Failure!=null)reject();
}

// A process disappearance ends polling, never ownership. These one-way
// comparisons bind the private receipt without storing a job ID or token.
const fingerprint=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function receiptProof(id,side,operation,poll){
  return fingerprint([id,side,operation,poll.command,poll.arguments]);
}
function cleanupProof(c){
  return JSON.stringify({started:!!c.started,
    contract:c.asyncCleanupContract&&fingerprint(c.asyncCleanupContract),
    token:c.cleanupToken&&fingerprint(c.cleanupToken),
    lifetime:c.resourceOwnerLifetime&&fingerprint(c.resourceOwnerLifetime)});
}
export function originalPlayerPoll(record,receipt){
  const poll=receipt?.polling,a=poll?.arguments;
  if(!record?.receipt||receipt?.ok!==true||poll?.command!=='vm_job_status'||a?.job_type!=='player-build'||
     !present(a.job_id)||a.job_id!==receipt.result?.jobId||receipt.result.jobType!==a.job_type||
     receipt.result.jobAccessToken!=null&&receipt.result.jobAccessToken!==a.job_access_token||
     receiptProof(record.id,record.side,record.operation,poll)!==record.receipt)throw mismatch();
  return poll;
}
export function verifyPlayerRetirement(record,poll,snapshot){
  const a=poll.arguments;
  if(snapshot?.jobId!==a.job_id||snapshot.jobType!==a.job_type||
     snapshot.jobAccessToken!=null&&snapshot.jobAccessToken!==a.job_access_token||
     snapshot.errors!=null&&(!Array.isArray(snapshot.errors)||snapshot.errors.length)||Object.hasOwn(snapshot,'data'))throw mismatch();
  if(!confirmed(snapshot.status))throw timeout();
  const previous=JSON.parse(record.cleanup),c={job_id:a.job_id,started:previous.started};
  trackCleanup(c,snapshot);
  const next=JSON.parse(cleanupProof(c));
  if(['contract','token','lifetime'].some(k=>previous[k]&&previous[k]!==next[k]))throw mismatch();
  requireRetirement(c,snapshot);
  return snapshot.status;
}

export function nativeOperation(db,id,token,roots,settled,polls,onFailure,isAlive){
  function originalLive(c){
    if(!c.pid||c.terminal)return;
    // Signal zero checks process existence only. Access denied, a slow
    // Pipeline and incomplete discovery are never evidence of an exit.
    if(!c.exited){
      try{c.exited=isAlive(c.pid)===false;}catch{return;}
    }
    if(!c.exited)return;
    const status=c.receipt?'player-exited':'editor-exited';
    db.sql('UPDATE native_operations SET status=?,can_cancel=0 WHERE id=? AND operation=?')
      .run(status,id,c.operation);
    throw new UnityCliError('native_editor_exited','Original '+c.side+' Editor exited. Preserve the original receipt and verify retirement. Do not resubmit.');
  }
  let current,last,limit,automatic=false,nextHeartbeat=0;
  // An explicit dependency belongs to this dispatch only. Bind its lower
  // log boundary before submission. A worker report can arrive much later
  // and still describe the previous case, even in the same Play session.
  let watched,submittedReport;
  function cancelOnInvalidIL(dependencies){
    if(current||watched||!dependencies||typeof dependencies!=='object'||Array.isArray(dependencies)||
        !Object.keys(dependencies).length||Object.entries(dependencies).some(([side,method])=>
          !Object.hasOwn(roots,side)||typeof method!=='string'||!/^[A-Za-z_][\w.+]{0,239}:[A-Za-z_]\w{0,119}$/.test(method)))
      throw new UnityCliError('invalid_native_arguments','Declare exact Editor roles and Type:Method dependencies once before dispatch.');
    watched=[];
    const entry=db.testEntry(id);
    if(!entry?.signature||entry.binding!==db.constructor.projectBinding)return;
    const guard=JSON.parse(process.env.UNITY_QUEUE_TEST_INPUTS??'{}');
    for(const [side,method] of Object.entries(dependencies)){
      const mask=1<<Object.keys(roots).indexOf(side);
      if(!(guard.mask&mask)||!db.owns(id,token,mask))continue;
      const logs=guard.burst?.filter(log=>log.ticket===id&&log.root===roots[side]&&log.cursor?.side===side);
      if(logs?.length!==1)continue;
      const {cursor}=logs[0];
      const bound=startEvidence(roots[side],side,undefined,cursor.name,cursor);
      if(!bound.missing)watched.push({side,mask,method,bound});
    }
  }
  function fatalDependency(){
    for(const {side,mask,method,bound} of watched){
      const row=db.sql('SELECT summary FROM test_exceptions WHERE id=? AND side=?').get(id,side);
      if(!row)continue;
      const issue=JSON.parse(row.summary);
      if(issue.fatal!=='invalid-il'||issue.side!==side||issue.method!==method||issue.file!==bound.name||
          issue.identity!==bound.identity||issue.offset<bound.offset||!db.owns(id,token,mask))continue;
      try{
        // Never act on a rotated log, truncated prefix or altered stack.
        if(startEvidence(roots[side],side,undefined,bound.name,bound).missing)continue;
        firstStack(roots[side],issue);
        return issue;
      }catch{/* The ticket still records the original failure. */}
    }
  }
  const check=(client,poll)=>{
    const c=current;
    if(!c||c.client!==client||client.projectPath!==roots[c.side]||poll?.command!=='vm_job_status'||
        poll.arguments?.job_id!==c.job_id||poll.arguments.job_type!==c.job_type||
        poll.arguments.job_access_token!==c.job_access_token||poll.arguments.agent_id!==c.agent_id||
        !db.owns(id,token,c.mask)||db.read(id).requested!=='native')throw mismatch();
    return c;
  };
  function originFor(side){
    const origin=db.sql('SELECT binding,pid FROM native_editors WHERE id=? AND side=?').get(id,side);
    if(origin&&origin.binding!==db.constructor.projectBinding)throw mismatch();
    return origin;
  }
  let settings;
  function beforeAutomation(client,command,declared){
    if(current)originalLive(current);
    const index=Object.values(roots).indexOf(client.projectPath);
    const job=db.read(id);
    if(index<0||!db.owns(id,token,1<<index)||job.requested!=='native')
      throw new UnityCliError('outside_test_scope','The native operation does not own this Editor.');
    settings=job.kind==='automation'&&db.settingsWrite(id);
    if(settings){
      const first=db.sql('UPDATE settings_writes SET calls=calls+1 WHERE id=? AND calls=0').run(id).changes;
      if(!first||!declared||settings.tool!==command||settings.side!==Object.keys(roots)[index])
        throw new UnityCliError('outside_test_scope','Expected a single matching writesProjectFiles contract. No dispatch.');
    }
    if(!current){
      const origin=originFor(Object.keys(roots)[index]);
      let absent=false;
      if(origin)try{absent=isAlive(origin.pid)===false;}catch{/* No exit proof. */}
      if(absent)throw new UnityCliError('outside_test_scope','Original Editor exited before submission. No dispatch.');
    }
  }
  function admitted(client,command,receipt,requested,reportPath){
    if(settings&&!receipt.polling&&!requested&&receipt.result&&typeof receipt.result==='object'&&
        !receipt.result.jobId&&receipt.ok===true&&command===settings.tool&&client.projectPath===roots[settings.side]){
      // Compare the adapter's final JSON with the synchronous native
      // readback. No raw settings, credentials or job payloads go to SQL.
      const proof=createHash('sha256').update(JSON.stringify(redactCapabilities(receipt.result))).digest('hex');
      db.sql('UPDATE settings_writes SET receipt=? WHERE id=? AND calls=1 AND receipt IS NULL').run(proof,id);
    }
    if(!receipt.polling||command===cancelTool)return;
    bind(client,receipt.polling,command,requested,receipt.result);
    // Only a freshly bound test has a submitted report destination. Never
    // open it here or associate an exception with a recovered receipt.
    if(current.canCancel&&typeof reportPath==='string'&&reportPath.length<=1024)
      submittedReport=reportPath;
  }
  function bind(client,p,command,requested,result){
    const a=p?.arguments;
    if(p?.command!=='vm_job_status'||!present(a?.job_id)||!present(a.job_type))throw mismatch();
    const index=Object.values(roots).indexOf(client.projectPath);
    if(current||index<0||!db.owns(id,token,1<<index)||db.read(id).requested!=='native'||
       command!==undefined&&(result?.jobId!==a.job_id||result.jobType!==a.job_type))throw mismatch();
    const side=Object.keys(roots)[index],operation=randomUUID(),now=Date.now();
    // Scope manual cancellation to newly submitted asynchronous project
    // tests. Never offer it on a recovered receipt, Play, cleanup or a build.
    const test=!!db.sql('SELECT 1 FROM test_reports WHERE id=? AND script_code IS NULL').get(id);
    const canCancel=test&&requested===true&&/^vm_pt_[a-z0-9_]+$/.test(command)&&present(a.job_access_token)&&
      result.jobAccessToken===a.job_access_token;
    current={...a,operation,client,mask:1<<index,side,canCancel,terminal:false,
      player:command==='vm_auto_build_start'&&a.job_type==='player-build',
      original:Object.freeze({...a}),retried:false};
    if(result)trackCleanup(current,result);
    const origin=originFor(side);
    if(origin){
      current.pid=origin.pid;
      if(current.player&&db.read(id).mask===current.mask&&db.playerAdmission(id)?.nativeCalls===1){
        current.receipt=receiptProof(id,side,operation,p);
        current.cleanup=cleanupProof(current);
        db.sql('UPDATE native_editors SET operation=?,receipt=?,cleanup=? WHERE id=? AND side=?')
          .run(operation,current.receipt,current.cleanup,id,side);
      }
    }
    db.sql("INSERT INTO native_operations(id,operation,side,started,progressed,status,can_cancel) "+
      "VALUES(?,?,?,?,?,'submitted',?)").run(id,operation,side,now,now,Number(canCancel));
  }
  async function observed(client,poll,snapshot){
    if(!current)return;
    const c=check(client,poll);
    if(c.terminal||snapshot?.jobId!==c.job_id||snapshot.jobType!==c.job_type)throw mismatch();
    trackCleanup(c,snapshot);
    if(c.receipt){
      const proof=cleanupProof(c);
      if(c.cleanup!==proof){
        db.sql('UPDATE native_editors SET cleanup=? WHERE id=? AND side=? AND operation=?').run(proof,id,c.side,c.operation);
        c.cleanup=proof;
      }
    }
    originalLive(c);
    const state=snapshot.status;
    const cleanup=['queued','running'].includes(snapshot.cleanupStatus);
    if(!cleanup&&confirmed(state)){
      try{requireRetirement(c,snapshot);}
      catch(error){
        // The job has already stopped. A missing retirement proof must
        // never leave the previous running snapshot open to cancellation.
        c.canCancel=false;
        db.sql("UPDATE native_operations SET status='cleanup',can_cancel=0,observed=? WHERE id=? AND operation=?")
          .run(Date.now(),id,c.operation);
        throw error;
      }
      c.terminal=true;
      if(c.player){
        try{recordPlayerResult(db,id,c.side,roots[c.side],snapshot);}
        catch{/* Diagnostic persistence never overrides a verified terminal read. */}
      }
      if(state==='failed'&&submittedReport){
        try{onFailure?.(c.side,submittedReport,snapshot.error);}
        catch{/* Diagnostics cannot change an original terminal receipt. */}
      }
      if(c.fatal){
        settled();
        throw new UnityCliError('native_job_terminal','Original job confirmed '+state+
          ' after unhandled invalid IL on '+c.fatal.side+' at '+exceptionLocation(c.fatal)+'.');
      }
      return;
    }
    if(c.canCancel&&(cleanup||snapshot.cancellationRequested===true||
        Array.isArray(snapshot.tags)&&snapshot.tags.includes('cancellationRequested'))){
      // The holder might already have canceled through the original CLI.
      // Never queue another mutation against this job or its retirement.
      c.canCancel=false;
      db.sql("UPDATE native_operations SET can_cancel=0, cancellation=CASE WHEN ? THEN cancellation ELSE 'observed' END "+
        "WHERE id=? AND operation=?").run(Number(cleanup),id,c.operation);
    }
    const status=cleanup?'cleanup':['queued','running'].includes(state)?state:'pending';
    // Timestamps, polling traffic and storage activity are not step progress.
    const sample=JSON.stringify([status,snapshot.statusMessage,snapshot.progress]);
    const now=Date.now(),tick=performance.now();
    // A new step wins a race against the idle timer. It never moves the
    // absolute soft limit or extends the overall verification deadline.
    if(last!==sample&&limit?.idleMs){
      const idleAt=tick+limit.idleMs;
      limit.cancelAt=Math.min(limit.absolute,idleAt<=limit.end-10000?idleAt:Infinity);
    }
    const due=limit&&tick>=limit.cancelAt;
    // Keep unchanged polls read-only for five seconds, but always see an
    // owner's request on the next poll, even inside the heartbeat interval.
    let row;
    if(last!==sample||now>=nextHeartbeat){
      row=db.sql('UPDATE native_operations SET status=?,observed=?,progressed=CASE WHEN ? THEN ? ELSE progressed END '+
        'WHERE id=? AND operation=? RETURNING cancellation').get(status,now,Number(last!==sample),now,id,c.operation);
      last=sample;
      nextHeartbeat=now+5000;
    }else row=db.sql('SELECT cancellation FROM native_operations WHERE id=? AND operation=?').get(id,c.operation);
    if(!row)throw mismatch();
    if(cleanup)return {...snapshot,status:'cleanup',nativeStatus:state};
    if(!c.canCancel||status==='pending'||row.cancellation&&row.cancellation!=='requested')return;
    const fatal=watched?.length&&status==='running'&&!row.cancellation?fatalDependency():undefined;
    if(row.cancellation!=='requested'&&!due&&!fatal)return;
    const budget=limit?Math.min(5000,Math.floor((limit.end-performance.now())/2)):5000;
    if(budget<1)return;
    // Mark before dispatch. A lost response or killed caller must never
    // replay the mutation, nor settle on its acknowledgement.
    if(!db.sql("UPDATE native_operations SET cancellation='sent' WHERE id=? AND operation=? "+
      "AND (cancellation IS NULL OR cancellation='requested')").run(id,c.operation).changes)return;
    automatic=!!due;
    c.fatal=fatal;
    try{
      await client.automation(cancelTool,{jobId:c.job_id,jobType:c.job_type,jobAccessToken:c.job_access_token},
        {timeoutMs:budget});
    }catch{
      db.sql("UPDATE native_operations SET cancellation='unconfirmed' WHERE id=? AND operation=?").run(id,c.operation);
    }
  }
  async function waitForJob(client,poll,{timeoutMs,cancelAfterMs,cancelAfterIdleMs,intervalMs=800,retry}={}){
    const c=beforePoll(client,poll,true);
    if(limit||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>86400000||
       !Number.isSafeInteger(intervalMs)||intervalMs<1||intervalMs>60000||
       [cancelAfterMs,cancelAfterIdleMs].some(ms=>ms!==undefined&&
         (!c.canCancel||!Number.isSafeInteger(ms)||ms<1||timeoutMs-ms<10000)))
      throw Error('Supply a bounded wait and reserve at least 10 seconds after optional cancellation of a project test.');
    const begin=performance.now(),absolute=cancelAfterMs===undefined?Infinity:begin+cancelAfterMs;
    limit={end:begin+timeoutMs,absolute,cancelAt:absolute,idleMs:cancelAfterIdleMs};
    db.sql('UPDATE native_operations SET deadline=? WHERE id=? AND operation=?').run(Date.now()+timeoutMs,id,c.operation);
    for(;;){
      const now=performance.now(),until=limit.cancelAt>now?Math.min(limit.cancelAt,limit.end):limit.end;
      if(now>=limit.end)throw timeout();
      let job;
      try{job=await client.poll(poll,{timeoutMs:Math.max(1,Math.min(60000,Math.floor(until-now)))});}
      catch(error){
        if(['native_job_mismatch','native_cleanup_unconfirmed','native_editor_exited'].includes(error.code))throw error;
        originalLive(c);
        if(!(error.code==='cli_deadline'||buildReaderBusy(c,error)||retry?.(error)===true))throw error;
      }
      if(job&&confirmed(job.status)){
        if(!c.terminal)throw mismatch();
        const late=automatic||performance.now()>=limit.end;
        if(job.status==='succeeded'&&!late)return job;
        settled();
        const state=job.nativeStatus??job.status;
        const detail=job.error==null?'':': '+JSON.stringify(redactCapabilities(job.error)).slice(0,1600);
        throw new UnityCliError('native_job_terminal','Original job '+(late?'deadline':state)+' (confirmed '+state+')'+detail);
      }
      const remaining=limit.end-performance.now();
      if(remaining<=0)throw timeout();
      if(now<limit.cancelAt&&performance.now()>=limit.cancelAt)continue;
      await pause(Math.min(intervalMs,remaining,limit.cancelAt>performance.now()?limit.cancelAt-performance.now():Infinity));
    }
  }
  function beforePoll(client,poll,requireJob=false){
    // Keep other published polling commands on their own CLI contracts.
    if(!current&&!requireJob&&poll?.command!=='vm_job_status')return;
    // A saved receipt may be resumed read-only. Bind it before the first
    // poll so a nonterminal snapshot cannot release the native reservation.
    if(!current)bind(client,poll);
    const c=check(client,poll);
    originalLive(c);
    return c;
  }
  function timePoll(){
    if(current&&!current.terminal)return polls?.start(id,current.mask);
  }
  function retryPoll(client,poll){
    if(!current)return;
    const c=check(client,poll);
    originalLive(c);
    if(c.terminal||c.retried)return;
    if(JSON.stringify(c.original)!==JSON.stringify(poll.arguments))throw mismatch();
    c.retried=true;
    return c.original;
  }
  return {beforeAutomation,admitted,beforePoll,retryPoll,timePoll,observed,waitForJob,cancelOnInvalidIL,unresolved:()=>current&&!current.terminal};
}
