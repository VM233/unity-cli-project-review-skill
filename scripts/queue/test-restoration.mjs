// Once the runner has exited, an original Edit instance can finish its own
// verification while its peer returns or a borrowed listener drains. A missing proof always
// leaves the original pair intact. Never release the Play instance here.
import {advanceAdmissions} from './hold-progress.mjs';
import {returnTurn} from './fair-turns.mjs';

const digest=/^[a-f0-9]{64}$/;
const valid=e=>e?.stable===true&&e.paused===false&&e.dirty===false&&
  Number.isSafeInteger(e.pid)&&e.pid>0&&e.scene?.startsWith('Assets/')&&e.scene.endsWith('.unity');

export function splitRestoration(spec,editors,counters,masks,roots,stamp){
  if(spec.mask!==3||spec.release||spec.playerBuild||spec.settingsWrite||!spec.test||
     !['script','census'].includes(spec.kind)||editors.length!==2||counters?.length!==2||
     !editors.every(valid)||editors[0].pid===editors[1].pid)return;
  const original=editors.find(e=>e.playing===false&&!e.idleHost);
  const host=editors.find(e=>e!==original);
  if(!original||!host||host.playing!==!!host.idleHost||typeof host.playing!=='boolean'||original.side===host.side)return;
  const parts=new Map();
  const roles=[original,host].map(e=>{
    const count=counters.find(c=>c.side===e.side);
    if(!count||count.manual!==true||![count.imports,count.compilations].every(n=>Number.isSafeInteger(n)&&n>=0)||
       ![1,2].includes(masks[e.side]))return;
    const part={side:e.side,mask:masks[e.side],withEntry:true,loaded:stamp([count]),pid:e.pid,scene:e.scene,playing:e.playing};
    parts.set(roots[e.side],part);
    return part;
  });
  if(parts.size===2)return {parts,edit:roles[0],keep:roles[1],probes:new Map()};
}

function permitted(db,id,token,plan){
  const row=db.read(id),entry=db.testEntry(id),receipt=db.testReport(id,true);
  if(!db.ownsWorker(id,token)||!db.owns(id,token,3)||row.mask!==3||row.requested!==null||
     row.child!==null||row.version!==plan.version||row.kind!==plan.kind||
     receipt.plan||receipt.releasedAt!=null||!Number.isInteger(receipt.scriptExitCode)||
     receipt.scriptExitCode<0||receipt.scriptExitCode>255||receipt.scriptExitCode===75||
     !db.hasNativeOperations||db.listener(id)||db.writer(3)||entry?.gpuDeviceLoss||
     entry?.binding!==plan.binding||!digest.test(entry?.signature)||
     db.sql('SELECT 1 FROM native_operations WHERE id=?').get(id)||
     db.compilers(id,false).some(c=>c.pid||!c.finishedAt||c.phase!=='succeeded'||c.editorCheck!=='verified'))return false;
  const window=db.window(id);
  if(window?.pending!==0||window.loaded!==plan.loaded+'@'+plan.assemblies)return false;
  const pins=db.sql('SELECT * FROM native_editors WHERE id=?').all(id);
  return pins.length===2&&[plan.edit,plan.keep].every(part=>{
    const e=entry.initialEditors?.[part.side],pin=pins.find(p=>p.side===part.side);
    return valid(e)&&e.pid===part.pid&&e.scene===part.scene&&e.playing===part.playing&&
      e.idleHost===e.playing&&pin?.pid===part.pid&&pin.binding===plan.binding&&
      pin.operation===null&&pin.receipt===null&&pin.cleanup===null&&
      digest.test(part.assemblies)&&/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(part.version);
  });
}

export async function returnTestEdit(db,id,token,plan,state,waiting,services){
  if(!plan||state.playing!==false||!waiting())return false;
  if(state.side===plan.keep.side&&!plan.keep.playing)plan={...plan,edit:plan.keep,keep:plan.edit};
  if(state.side!==plan.edit.side||plan.edit.playing)return false;
  const {edit}=plan;
  const matches=e=>valid(e)&&e.side===edit.side&&e.playing===false&&e.pid===edit.pid&&e.scene===edit.scene;
  if(!matches(state))throw Error(edit.side+' original saved Edit state lost at script exit.');
  if(!permitted(db,id,token,plan))return false;
  // If both original reads have already returned healthy, do not make
  // each side wait for a second discovery of the other. Publish the
  // second read to the normal overlapping-pair check immediately.
  // Independent work may still need this side while its peer is in I/O.
  const active=plan.probes;
  if(active.size&&!db.sql("SELECT 1 FROM jobs WHERE mask=? AND state IN ('queued','waiting') LIMIT 1").get(edit.mask)){
    for(const probe of active.values())probe.joint=true;
    return false;
  }
  const probe={joint:false};
  active.set(edit.side,probe);
  try{return await verifyReturn(db,id,token,plan,()=>!probe.joint&&waiting(),services,matches);}
  finally{active.delete(edit.side);}
}

async function verifyReturn(db,id,token,plan,waiting,services,matches){
  const {edit,keep}=plan;
  // No transaction spans a CLI call. Only inspect the returning project.
  let counters,again;
  try{counters=await services.counters(edit.mask);}catch{return false;}
  if(counters?.length!==1||counters[0].side!==edit.side)return false;
  if(counters[0].manual!==true||services.stamp(counters)!==edit.loaded)return services.stale();
  if(!waiting())return false;
  try{again=await services.inspect(edit.mask);}catch{return false;}
  // Never fall back to a cached success after observing a different Editor.
  if(again?.length!==1||!matches(again[0]))
    throw Error(edit.side+' original saved Edit state lost during independent return.');
  if(!waiting())return false;
  if(!services.unchanged(edit))return services.stale();
  const evidence=services.finish(edit);
  return db.transaction(()=>{
    if(!waiting()||!permitted(db,id,token,plan))return false;
    const at=Date.now(),row=db.read(id);
    advanceAdmissions(db,row,'stage',at);
    db.sql('UPDATE jobs SET mask=?,version=? WHERE id=?').run(keep.mask,keep.version,id);
    db.sql('UPDATE test_reports SET plan=?,released=?,evidence=? WHERE id=?')
      .run(JSON.stringify({side:edit.side,afterExit:true}),at,JSON.stringify(evidence),id);
    db.sql('UPDATE refresh_windows SET loaded=? WHERE id=?').run(keep.loaded+'@'+keep.assemblies,id);
    returnTurn(db,row,edit.mask);
    return keep;
  });
}
