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
  async function ready(spec){
    if(!hook||!spec.test)return true;
    const result=await hook.check(context(spec));
    if(typeof result!=='boolean')throw Error('prepareTest.check must return true or false.');
    return result;
  }
  async function before(spec,describe,submit){
    if(!hook||!spec.test)return;
    if(preparing.getStore()||process.env.UNITY_QUEUE_PREPARING_TEST)
      throw Error('Test preparation cannot recursively request another test.');
    await preparing.run(true,async()=>{
      if(await ready(spec))return;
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
      if(!await ready(spec))throw Error('Prepared test inputs are still missing or stale. Test not submitted.');
    });
  }
  return {before,ready};
}
