// Preparation owns no Editor. Its parked test keeps its identity and guard.
// Only a separately admitted publisher may change importable inputs.
import {AsyncLocalStorage} from 'node:async_hooks';
const preparing=new AsyncLocalStorage();

const code=value=>typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,47}$/.test(value);

// Status is advisory. No progress report grants admission or changes a version.
export function preparationProgress(db,id,phase,product,...counts){
  // This advisory flag never changes the scheduler phase or the progress clock.
  const changed=phase==='building-changed'&&counts.length>0;
  if(changed)phase='building';
  if(!['waiting','building','publishing','input-error'].includes(phase)||!code(product)||
     counts.length&&!(phase==='building'&&[2,6].includes(counts.length)&&counts.every(n=>/^(0|[1-9]\d{0,8})$/.test(n))&&
       +counts[1]>0&&+counts[0]<=+counts[1]))throw Error('Invalid preparation progress.');
  const [,total,original,compile,hits,shared]=counts.map(Number);
  if(counts.length===6&&(original!==compile+hits+shared||compile>total||shared>original-total))
    throw Error('Invalid preparation plan.');
  return db.transaction(()=>{
    const p=db.activePreparation(id);
    if(!p)return false;
    const issues=JSON.parse(p.issues);
    if(issues.length&&!issues.some(i=>i.product===product))return false;
    const keep=phase==='publishing'&&product===p.product&&p.total!=null;
    if(changed)db.sql('INSERT OR REPLACE INTO preparation_changes(id,began,product) VALUES(?,?,?)')
      .run(id,p.began,product);
    else if(!keep)db.sql('DELETE FROM preparation_changes WHERE id=?').run(id);
    // Extra details cannot renew the progress timestamp. Forget them
    // when a building step restarts, even for the same product.
    if(counts.length===6)db.sql(`INSERT OR REPLACE INTO preparation_plans
      (id,began,product,total,original,compile,cacheHits,shared) VALUES(?,?,?,?,?,?,?,?)`)
      .run(id,p.began,product,total,original,compile,hits,shared);
    else if(!keep&&(!counts.length||p.product!==product||p.total!==total))
      db.sql('DELETE FROM preparation_plans WHERE id=?').run(id);
    if(p.phase===phase&&product===p.product&&(keep||counts.length>=2&&
       p.observed===+counts[0]&&p.total===+counts[1]||!counts.length&&p.total==null))return true;
    db.sql('UPDATE test_preparations SET phase=?,product=?,observed=?,total=?,updated=? WHERE id=?')
      .run(phase,product,keep?p.observed:counts.length?+counts[0]:null,keep?p.total:counts.length?+counts[1]:null,
        keep?p.updated:Date.now(),id);
    return true;
  });
}

// Show a dependency only when its step is still active. A separate
// registered exporter is a lead, never proof of a held lock or input match.
function pendingStep(db,ticket){
  if(!ticket||!['queued','waiting','checking','running','held','ready','finishing','review'].includes(ticket.state))return;
  const {id,seq,kind,state}=ticket,step={seq,kind,state};
  if(['queued','waiting','checking'].includes(state)){
    step.orderSeq=db.preparationOrder(id)??seq;
    step.blockedBySeq=db.blocker(db.read(id))?.seq;
  }
  return step;
}
export function preparationView(db,row,actions={},masks={}){
  const p=db.preparation(row.id);
  if(!p)return;
  const prior=db.preparationRecheck(row.id);
  const recheck=prior?{ticket:prior.ticket,seq:prior.seq,kind:prior.kind,elapsedMs:prior.elapsed,
    reason:'source-changed-before-dispatch'}:undefined;
  if(p.began==null){
    if(!prior)return;
    return {phase:row.started!=null?'reused':row.finished!=null?row.state:'rechecking',
      began:prior.began,ended:prior.began+prior.elapsed,elapsedMs:prior.elapsed,recheck,issues:JSON.parse(p.issues)};
  }
  const ticket=p.ticket&&db.sql('SELECT id,seq,kind,state FROM jobs WHERE id=?').get(p.ticket);
  if(ticket&&['queued','waiting','checking'].includes(ticket.state)){
    ticket.orderSeq=db.preparationOrder(ticket.id)??ticket.seq;
    ticket.blockedBySeq=db.blocker(db.read(ticket.id))?.seq;
  }
  const view={phase:p.phase,product:p.product??undefined,began:prior?.began??p.began,ended:p.ended??undefined,
    recheck,elapsedMs:(prior?.elapsed??0)+Math.max(0,(p.ended??Date.now())-p.began),issues:JSON.parse(p.issues),ticket:ticket||undefined};
  if(db.hasPreparationRefreshes){
    const refreshes=db.sql(`SELECT j.seq,r.side,j.state FROM preparation_refreshes r JOIN jobs j USING(id)
      WHERE r.parent=? AND r.began=? ORDER BY j.seq`).all(row.id,p.began);
    if(refreshes.length)view.scriptCompiles=refreshes;
  }
  // A shared product name alone does not prove identical inputs. Only
  // point to one live candidate. Include export and publication even
  // when the builder has no stage count to report yet.
  const candidates=p.phase==='waiting'&&db.sql(`SELECT j.seq,p.id,p.phase,p.began,p.observed,p.total,p.updated,p.ticket FROM test_preparations p
    JOIN jobs j ON j.id=p.id WHERE j.state='waiting' AND j.requested='preparing' AND p.phase IN ('building','publishing')
    AND p.ended IS NULL AND p.product=? AND (p.mask & ?)<>0 LIMIT 2`).all(p.product,p.mask);
  if(candidates.length===1){
    const {id,began,ticket:linked,...progress}=candidates[0];
    view.relatedBuild=progress;
    if(linked)view.relatedStep=pendingStep(db,db.sql('SELECT id,seq,kind,state FROM jobs WHERE id=?').get(linked));
    if(progress.phase==='building')view.lastOffline=db.lastOffline(id,began,p.product);
  }else if(p.phase==='building'&&p.product)view.lastOffline=db.lastOffline(row.id,p.began,p.product);
  if(p.total)view.progress={observed:p.observed,total:p.total,updated:p.updated};
  const counts=view.relatedBuild??view.progress;
  if(counts?.total&&db.hasPreparationChanges){
    const {id,began}=view.relatedBuild?candidates[0]:p;
    if(db.sql('SELECT 1 FROM preparation_changes WHERE id=? AND began=? AND product=?')
      .get(id,began,p.product))counts.inputsChanged=true;
  }
  if(counts?.total&&db.hasPreparationPlans){
    const {id,began}=view.relatedBuild?candidates[0]:p;
    const plan=db.sql(`SELECT original,compile,cacheHits,shared FROM preparation_plans
      WHERE id=? AND began=? AND product=? AND total=?`).get(id,began,p.product,counts.total);
    if(plan){
      counts.plan={...plan};
      view.countBasis=counts.total===plan.compile?'compilation':'scheduled';
    }
  }
  if(counts?.total&&counts.updated!=null)view.countAgeMs=Math.max(0,(p.ended??Date.now())-counts.updated);
  if(p.phase==='waiting'&&!view.relatedBuild){
    view.builder=candidates.length?'ambiguous':'unreported';
    if(!candidates.length&&p.ended==null&&p.product){
      const scope=view.issues.reduce((bits,i)=>i.product===p.product?bits|(masks[i.side]??0):bits,0)&p.mask;
      const exports=scope?db.sql(`SELECT id,seq,kind,state,mask FROM jobs j WHERE finished IS NULL AND (mask & ?)<>0
        AND NOT EXISTS(SELECT 1 FROM test_preparations link WHERE link.ticket=j.id)`).all(scope).filter(j=>
        Object.hasOwn(actions,j.kind)&&actions[j.kind].exportProduct?.name===p.product&&
        masks[actions[j.kind].scope]===j.mask):[];
      if(exports.length===1){
        view.possibleExport=pendingStep(db,exports[0]);
        if(view.possibleExport)view.builder='independent-candidate';
      }else if(exports.length>1)view.builder='ambiguous';
    }
  }
  return view;
}

// Only change on work, never on a heartbeat, a budget sample or a clock.
export function preparationMilestone(view,details=false){
  if(!view||view.ended!=null)return null;
  const p=view.relatedBuild??view.progress,t=view.relatedStep??view.possibleExport??view.ticket;
  return {phase:view.phase,product:view.product,builderSeq:view.relatedBuild?.seq,builderPhase:view.relatedBuild?.phase,
    observed:p?.observed,total:p?.total,stepSeq:t?.seq,stepState:t?.state,
    // Compare list and status at the builder's actual count timestamp.
    // Age, plan details and sample times must never wake --until-progress.
    ...(details&&p?.total?{updated:p.updated,countAgeMs:view.countAgeMs,countBasis:view.countBasis,
      plan:p.plan,inputsChanged:p.inputsChanged}:{})};
}

function expansionLimit(view){
  const b=view.lastOffline;
  if(b?.grant!==0)return;
  const age=Date.now()-b.at;
  if(age>=0&&age<15000)return b;
}

// Varying samples belong on the periodic timing line. Only a change of
// work, expansion constraint or worker count should prompt an early update.
export function preparationTiming(view){
  if(!view||view.ended!=null)return;
  const seconds=ms=>Math.floor(ms/1000)+'s';
  const b=expansionLimit(view),w=b?.window;
  return ['preparation='+seconds(view.elapsedMs),view.countAgeMs!=null&&'last-count-change='+seconds(view.countAgeMs),
    w&&'expansion-limited='+seconds(b.at-w.since),
    b?.shortfallMiB>0&&'budget-sample='+b.freeMiB+' MiB available, '+b.shortfallMiB+' MiB short'].filter(Boolean).join(' ');
}

export function preparationLabel(view){
  if(!view||view.ended!=null)return '';
  const p=view.relatedBuild??view.progress,t=view.relatedStep??view.possibleExport??view.ticket,b=expansionLimit(view);
  const limit=b&&[b.editorBusy&&'Editor compiling or reloading',b.shortfallMiB==null?'memory unknown':
    b.shortfallMiB>0&&'below '+b.requiredFreeMiB+' MiB for next worker'].filter(Boolean).join(', ');
  return [view.phase,view.product,view.phase==='input-error'&&'waiting for corrected inputs',view.recheck&&'rechecked after #'+view.recheck.seq,
    view.scriptCompiles?.map(c=>c.side+' compile #'+c.seq+' '+c.state).join(', '),
    view.relatedBuild&&'same product #'+p.seq+' '+p.phase,
    view.possibleExport?'possible independent export (lock owner unconfirmed)':
      view.builder==='unreported'&&'no linked build progress; check independent preparation',
    view.builder==='ambiguous'&&'multiple possible builders',
    p?.inputsChanged&&'build inputs changed, recheck required before publication',
    p?.total&&p.observed+'/'+p.total,
    p?.plan&&'planned compile '+p.plan.compile+'/'+p.plan.original+', cached '+p.plan.cacheHits+', shared '+p.plan.shared,
    limit&&b.active+' active, '+b.remaining+' pending, '+limit,
    t&&'#'+t.seq+' '+t.kind+' '+t.state,t?.orderSeq&&t.orderSeq!==t.seq&&'order #'+t.orderSeq,
    t?.blockedBySeq&&'behind #'+t.blockedBySeq].filter(Boolean).join(' ');
}

// Keep diagnostic paths out of public progress, previews and the product
// allowlist. A malformed optional observation must never change admission.
function privateIssues(items,issues){
  let budget=64;
  return issues.map((issue,n)=>{
    const {baseline,inputs}=items[n];
    if(issue.reason!=='inputs-changed')return issue;
    if(baseline==='unavailable')return {...issue,baseline};
    if(baseline!=='verified'||!Array.isArray(inputs))return issue;
    const rows=[];
    for(const input of inputs.slice(0,budget)){
      const name=input?.path;
      if(!['added','removed','changed'].includes(input?.change)||typeof name!=='string'||name.length>384||
          /[\\:\x00-\x1f\x7f]/.test(name)||name.split('/').some(part=>!part||part.startsWith('.')||/[. ]$/.test(part)))continue;
      rows.push({path:name,change:input.change});
    }
    budget-=rows.length;
    return {...issue,baseline,inputs:rows,...(inputs.length>rows.length?{omitted:inputs.length-rows.length}:{})};
  });
}

// Classify the acquisition error, not the successful export that
// preceded it. Never echo command lines, paths or arbitrary stderr.
export function publicationIssue(errors){
  if(!errors)return;
  if(/^Finish your existing edit batch before starting another job\.(?: No eligible preparation turn\.)?\r?\nCommand failed: [^\r\n]* begin [a-zA-Z0-9_.-]+ --exclusive --wait\r?$/m.test(errors))
    return 'Publication could not acquire an exclusive ticket. Check the same owner for an overlapping edit.';
  if(/^Publication ticket acquisition failed before installation\./m.test(errors))
    return 'Publication ticket acquisition failed before installation. Check the original queue error.';
}

export function preparationFailure(db,id,blocked,error,redact,finalCheck){
  const p=db.activePreparation(id);
  const ticket=p?.ticket&&db.sql('SELECT seq,kind,state FROM jobs WHERE id=?').get(p.ticket);
  const step=ticket?' Last step #'+ticket.seq+' ('+ticket.kind+') '+ticket.state+'.':
    p&&!p.ticket?' No preparation ticket recorded.':'';
  const text=redact(error?.stderr||error?.message||error).trim();
  const conflict=publicationIssue(text);
  const next=conflict?' '+conflict:ticket?.kind==='compile'&&ticket.state==='succeeded'?
    ' Compilation succeeded. Check the subsequent build or publication error.':ticket?.state==='succeeded'?
    ' Check the offline work after this successful step.':' Check the failed step and its errors.';
  // execFile includes progress before the actual failure. Redact before
  // slicing, including secrets that would straddle a truncation boundary.
  const errors=text.length<=4096?text:text.slice(0,480)+'\n…\n'+text.slice(-3600);
  const initial=blocked.detail?' Initial prerequisite check showed'+blocked.detail:'';
  // The successful step and the terminal product check can concern
  // different components. Keep the initial issues on the preparation.
  if(finalCheck?.issues.length)return {reason:'Test preparation failed before dispatch. Final prerequisite check showed'+
    finalCheck.detail+step+initial+' Review the final inputs before resubmitting.',errors,
    prerequisites:{stage:'preparation',issues:finalCheck.privateIssues}};
  return {reason:'Test preparation failed before dispatch.'+initial+step+next+
    ' Review prerequisites and protected inputs before resubmitting.',errors,
    prerequisites:{stage:'preparation',issues:blocked.privateIssues??blocked.issues}};
}

export function testPreparation(hook,projects,masks,actions){
  if(hook&&(!['check','prepare'].every(key=>typeof hook[key]==='function')))
    throw Error('prepareTest needs check and prepare functions.');
  function context(spec){
    const editors=Object.keys(projects).filter(side=>spec.mask&masks[side]);
    return {spec:structuredClone(spec),projects:{...projects},editors};
  }
  // Only true admits a test. A project can identify stale products with
  // short public codes, never an arbitrary diagnostic or filesystem path.
  async function check(spec,evidence=false){
    if(!hook||!spec.test)return;
    const ctx=context(spec),editors=[...ctx.editors];
    return checked(await hook.check(ctx),editors,evidence);
  }
  // A failing preparation can return its last actual readiness check on
  // stdout. No extra disk scan. Invalid evidence cannot change the outcome.
  function finalCheck(spec,error){
    if(!hook||!spec.test||typeof error?.stdout!=='string'||error.stdout.length>131072)return;
    try{
      const report=JSON.parse(error.stdout).queuePrerequisites;
      if(report?.ready===false)return checked(report,context(spec).editors,true);
    }catch{/* Keep the original failure. */}
  }
  function checked(result,editors,evidence){
    if(result===true)return;
    if(result===false)return {issues:[],detail:''};
    if(result?.ready!==false||!Array.isArray(result.issues)||!result.issues.length||result.issues.length>64||
        result.issues.some(item=>!editors.includes(item?.side)||!code(item.product)||!code(item.reason)))
      throw Error('prepareTest.check requires a boolean or a failed check with scoped product and reason codes.');
    const issues=result.issues.map(({side,product,reason})=>({side,product,reason}));
    const detail=issues.map(i=>i.side+'/'+i.product+' ('+i.reason+')').join(', ');
    return {issues,...(evidence?{privateIssues:privateIssues(result.issues,issues)}:{}),detail:' '+(detail.length>900?detail.slice(0,900)+'…':detail)+'.'};
  }
  function scope(spec,link,issues){
    if(!link)return spec.mask;
    // Only follow inputs covered by both the saved manifest and the requested rebuild.
    if(!spec.latest||!issues.length||issues.some(i=>i.reason!=='inputs-changed'||
      !(masks[i.side]&link.allowed&spec.build)||!link.guard?.versions[i.side]))return 0;
    return issues.reduce((mask,i)=>mask|masks[i.side],0);
  }
  async function before(spec,describe,submit,options={}){
    if(!hook||!spec.test)return;
    if(preparing.getStore()||process.env.UNITY_QUEUE_PREPARING_TEST)
      throw Error('Test preparation cannot recursively request another test.');
    await preparing.run(true,async()=>{
      const current=await check(spec);
      if(!current)return;
      // Another publisher can win after the seal opens. Any new problem on
      // a protected successor must be assessed again under the original seal.
      if(options.allowed&&(!current.issues.length||current.issues.some(i=>
        !options.allowed.some(a=>i.side===a.side&&i.product===a.product&&i.reason===a.reason))))return;
      if(options.active&&!options.active())return;
      let active=true;
      const pending=[];
      function run(kind,args=[]){
        if(!active||!Object.hasOwn(actions,kind)||actions[kind].prepare!==true||
            !Array.isArray(args)||args.some(arg=>typeof arg!=='string'))
          throw Error('Use a registered preparation action and a string argument array.');
        const task=describe(kind,args);
        if(!task.prepare||(task.mask&spec.mask)!==task.mask)throw Error('Preparation is outside this test scope.');
        const result=submit(kind,args);
        pending.push(result);
        return result;
      }
      const env={...process.env,UNITY_QUEUE_PREPARING_TEST:'1'};
      for(const name of ['UNITY_QUEUE_TICKET','UNITY_QUEUE_PROOF','UNITY_QUEUE_WORK','UNITY_QUEUE_TEST_INPUTS',
          'UNITY_QUEUE_PREPARATION_ID','UNITY_QUEUE_PREPARATION_INPUTS'])
        delete env[name];
      if(options.id)env.UNITY_QUEUE_PREPARATION_ID=options.id;
      if(options.allowed)env.UNITY_QUEUE_PREPARATION_INPUTS=JSON.stringify(options.allowed);
      try{await hook.prepare({...context(spec),env,run,report:options.report,issues:current.issues});}
      finally{
        active=false;
        // Even an accidentally unawaited publication has to finish before
        // the inputs can be checked. Its ticket survives a disconnected caller.
        const completed=await Promise.allSettled(pending);
        const failed=completed.find(r=>r.status==='rejected');
        if(failed)throw failed.reason;
      }
      if(options.id)return; // The ticket will recheck every role after it has reacquired the seal.
      const stale=await check(spec);
      if(stale)throw Error('Prepared test inputs are still missing or stale.'+stale.detail+' Test not submitted.');
    });
  }
  async function preview(spec){
    if(hook?.preview!==true||!spec.test)return;
    // The preview is never proof of readiness. An unavailable or slow
    // asynchronous read must not turn an exact request into an ordinary one.
    const unknown={issues:[],detail:' Check unavailable while edits are in flight.'};
    let timer;
    try{
      return await Promise.race([check(spec),new Promise(resolve=>{
        timer=setTimeout(()=>resolve(unknown),2500);
      })]);
    }catch{return unknown;}
    finally{clearTimeout(timer);}
  }
  // Pure display adapter. Only the owner can request this projection of
  // retained stderr. No I/O on the worker or any authority over admission.
  function diagnose(errors,issues){
    if(!errors||!hook?.diagnose)return;
    const relative=s=>typeof s==='string'&&s.length<=384&&!/[\\:\x00-\x1f\x7f]/.test(s)&&
      s.split('/').every(part=>part&&!part.startsWith('.')&&!/[. ]$/.test(part));
    const positive=n=>Number.isSafeInteger(n)&&n>0;
    try{
      const result=hook.diagnose({errors,issues:structuredClone(issues)});
      if(!result)return;
      const {stage,side,product,path,line,column,endColumn,code:id,message,workspace,log}=result;
      if(!issues.some(i=>i.side===side&&i.product===product)||!code(stage)||!code(id)||
          typeof message!=='string'||!message.length||message.length>384||/[\x00-\x1f\x7f]/.test(message)||
          workspace!=null&&!relative(workspace)||log!=null&&!relative(log))return;
      // Reflection and other binary validators identify a program and
      // field. Do not invent source positions or forward arbitrary stderr.
      if(result.program!=null){
        const {program,target,field,capacity,limit}=result;
        if(path!=null||line!=null||column!=null||endColumn!=null||
           typeof program!=='string'||!/^[A-Za-z0-9_][A-Za-z0-9_./;+,-]{0,383}$/.test(program)||
           program.includes('..')||program.includes('//')||!code(target)||
           typeof field!=='string'||!/^@?[A-Za-z_$][A-Za-z0-9_$]{0,127}$/.test(field)||
           !positive(capacity)||!positive(limit)||capacity<=limit)return;
        return {stage,side,product,program,target,field,capacity,limit,code:id,message,workspace,log};
      }
      if(!relative(path)||!positive(line)||!positive(column)||endColumn!=null&&(!positive(endColumn)||endColumn<column))return;
      return {stage,side,product,path,line,column,endColumn,code:id,message,workspace,log};
    }catch{return;}
  }
  return {before,check,preview,scope,diagnose,finalCheck,inside:()=>!!preparing.getStore()};
}
