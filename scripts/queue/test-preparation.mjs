// The test has no ticket during preparation. Only the separately admitted
// publisher may change importable inputs. The check also runs under the seal.
import {AsyncLocalStorage} from 'node:async_hooks';
const preparing=new AsyncLocalStorage();

export function testPreparation(hook,projects,masks,actions){
  if(hook&&(!['check','prepare'].every(key=>typeof hook[key]==='function')))
    throw Error('prepareTest needs check and prepare functions.');
  function context(spec){
    const editors=Object.keys(projects).filter(side=>spec.mask&masks[side]);
    return {spec:structuredClone(spec),projects:{...projects},editors};
  }
  // Only true admits a test. A project can identify stale products with
  // short public codes, never an arbitrary diagnostic or filesystem path.
  async function check(spec){
    if(!hook||!spec.test)return;
    const ctx=context(spec),editors=[...ctx.editors];
    const result=await hook.check(ctx);
    if(result===true)return;
    if(result===false)return {issues:[],detail:''};
    const code=value=>typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,47}$/.test(value);
    if(result?.ready!==false||!Array.isArray(result.issues)||!result.issues.length||result.issues.length>64||
        result.issues.some(item=>!editors.includes(item?.side)||!code(item.product)||!code(item.reason)))
      throw Error('prepareTest.check requires a boolean or a failed check with scoped product and reason codes.');
    const issues=result.issues.map(({side,product,reason})=>({side,product,reason}));
    const detail=issues.map(i=>i.side+'/'+i.product+' ('+i.reason+')').join(', ');
    return {issues,detail:' '+(detail.length>900?detail.slice(0,900)+'…':detail)+'.'};
  }
  async function before(spec,describe,submit){
    if(!hook||!spec.test)return;
    if(preparing.getStore()||process.env.UNITY_QUEUE_PREPARING_TEST)
      throw Error('Test preparation cannot recursively request another test.');
    await preparing.run(true,async()=>{
      if(!await check(spec))return;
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
      for(const name of ['UNITY_QUEUE_TICKET','UNITY_QUEUE_PROOF','UNITY_QUEUE_WORK','UNITY_QUEUE_TEST_INPUTS'])
        delete env[name];
      try{await hook.prepare({...context(spec),env,run});}
      finally{
        active=false;
        // Even an accidentally unawaited publication has to finish before
        // the inputs can be checked. Its ticket survives a disconnected caller.
        const completed=await Promise.allSettled(pending);
        const failed=completed.find(r=>r.status==='rejected');
        if(failed)throw failed.reason;
      }
      const stale=await check(spec);
      if(stale)throw Error('Prepared test inputs are still missing or stale.'+stale.detail+' Test not submitted.');
    });
  }
  async function preview(spec){
    if(hook?.preview!==true||!spec.test)return;
    // Called by the submitter only after the independent worker has started.
    // An advisory check can race an active writer. Never undo a live ticket.
    try{return await check(spec);}
    catch{return {issues:[],detail:' Check unavailable while edits are in flight.'};}
  }
  return {before,check,preview};
}
