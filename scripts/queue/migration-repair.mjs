// A failed final pass can accept one diagnosed C# repair per private side.
// The caller prepares the patch without a reservation. No source text is
// persisted, and a late request cannot attach to the next compiler pass.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {alive,digest} from './store.mjs';
import {preparePatch,publishPatch} from './source-patch.mjs';
import {recordPublication} from './file-claims.mjs';
import {compilerSites} from './compile-notices.mjs';
import {captureManifest,manifestIssue} from './verification-inputs.mjs';

const active=row=>row.kind==='migration'&&row.mask===3&&row.state==='finishing'&&row.requested==='final'&&!row.child;
const clean=s=>s?.stable===true&&s.dirty===false&&s.playing===false&&s.paused===false&&!s.closed&&!s.pending;
const stamp=(runtime,mask,omitSource)=>runtime.revision({kind:'compile',mask,test:true,omitSource});

function locations(root,dir,diagnostics){
  if(!(diagnostics?.errors>0))return [];
  return [...new Set(compilerSites(root,diagnostics).map(s=>s.path).filter(file=>file.startsWith(dir+'/')))];
}

function checkPrivate(root,file){
  let dir=root;
  for(const part of file.split('/').slice(0,-1)){
    dir=path.join(dir,part);
    if(fs.lstatSync(dir).isSymbolicLink()||fs.lstatSync(path.join(dir,'.git'),{throwIfNoEntry:false}))
      throw Error('A linked directory or nested repository cannot receive a private repair.');
  }
}

function failedSide(db,id,side){
  const compilers=db.compilers(id);
  if(compilers.some(c=>['uncertain','skipped'].includes(c.phase)))return;
  const compiler=compilers.find(c=>c.side===side);
  if(compiler?.phase==='failed'&&!compiler.pid&&compiler.editorCheck==='verified')return compiler;
}

export function offerRepair(db,id,token,roots,dirs,inputs,editor){
  const {side,pid}=editor;
  if(!dirs?.[side]||!inputs?.[side]||!clean(editor)||!Number.isInteger(pid)||pid<=0)return;
  const compiler=failedSide(db,id,side);
  if(!compiler)return;
  const files=locations(roots[side],dirs[side],compiler.diagnostics);
  if(!files.length)return;
  db.sql(`INSERT OR IGNORE INTO migration_repairs(id,side,pass,editor_pid,stamp,paths,state)
    SELECT id,?,?,?,?,?,'open' FROM jobs WHERE id=? AND pid=? AND proof=? AND kind='migration'
      AND state='finishing' AND requested='final' AND mask=3 AND child IS NULL`)
    .run(side,randomUUID(),pid,inputs[side],JSON.stringify(files),id,process.pid,digest(token));
}

export function repairInfo(db,row){
  const records=db.sql('SELECT side,pass,paths,state,pid FROM migration_repairs WHERE id=?').all(row.id);
  const visible=records.filter(r=>r.state!=='closed'&&(r.state!=='open'||active(row)));
  if(visible.length)return visible.map(({paths,...r})=>({...r,paths:JSON.parse(paths)}));
}

export async function repairSource(db,id,pass,bytes,{roots,masks},runtime){
  const row=db.mine(id);
  const offer=db.sql("SELECT * FROM migration_repairs WHERE id=? AND pass=? AND state='open'").get(id,pass);
  if(!active(row)||!offer)throw Error('No matching open repair on this migration pass. Check the original ticket.');
  const {side,editor_pid:pid}=offer,mask=masks[side],before=[{side,pid}];
  const paths=JSON.parse(offer.paths);
  let selected=false;
  const plan=preparePatch(roots,masks,mask,bytes,(root,file)=>{
    if(selected||!paths.includes(file))throw Error('Repair one reported private C# source on the failed Editor.');
    checkPrivate(root,file);
    selected=true;
  });
  const [item]=plan.files;
  // Keep the complete stamp for the other Editor. On this side, pin all
  // other inputs and verify the single new file and its metadata separately.
  const guard=captureManifest(roots,masks,mask,mask,[{side,path:item.relative,sha256:item.base}],
    ()=>stamp(runtime,mask,item.file));
  guard.files[0].hash=digest(item.text);
  if(stamp(runtime,mask)!==offer.stamp)throw Error('Inputs changed since this compilation. Repair not applied.');
  const [s]=await runtime.inspectEditors(mask,undefined,{before});
  if(!clean(s)||s.side!==side||s.pid!==pid)throw Error('Original Editor is not in clean Edit Mode.');
  const [manual]=await runtime.refreshState(mask,before);
  if(manual?.side!==side||manual.manual!==true)throw Error('Manual refresh is not confirmed.');
  checkPrivate(roots[side],item.relative);
  // No Editor command, file scan, or stdin wait holds the commit right.
  db.transaction(()=>{
    const current=db.mine(id);
    if(!active(current)||current.pid!==row.pid||!alive(row.pid)||!failedSide(db,id,side)||db.writer(mask)||
       !db.sql(`UPDATE migration_repairs SET state='writing',pid=?,guard=?
         WHERE id=? AND pass=? AND state='open'`).run(process.pid,JSON.stringify(guard),id,pass).changes)
      throw Error('Repair window closed or Editor no longer verified. No patch applied.');
  });
  let applied=false;
  try{
    publishPatch(plan);
    applied=true;
  }finally{
    db.transaction(()=>{
      if(!db.sql(`UPDATE migration_repairs SET state=?,pid=NULL
        WHERE id=? AND pass=? AND state='writing' AND pid=?`)
        .run(applied?'applied':'interrupted',id,pass,process.pid).changes)
        throw Error('Repair outcome unconfirmed. Inspect the migration before continuing.');
      if(applied)recordPublication(db,row,plan.files);
    });
  }
  return {id,side,pass,path:item.relative,state:'applied',needsCompile:true};
}

export async function finishRepairs(db,id,roots,masks,runtime,now,code){
  // Close before reading. A publisher either won the atomic claim or cannot
  // change any file, even if its initial identity check is still in flight.
  db.sql("UPDATE migration_repairs SET state='closed' WHERE id=? AND state='open'").run(id);
  const deadline=now()+60000;
  for(;;){
    const rows=db.sql("SELECT * FROM migration_repairs WHERE id=? AND state<>'closed'").all(id);
    const pending=rows.find(r=>r.state==='writing');
    if(pending){
      if(!alive(pending.pid)||now()>=deadline)throw Error('Unconfirmed source repair on '+pending.side+'.');
      await runtime.pause(50);
      continue;
    }
    let changed=0;
    for(const row of rows){
      if(row.state!=='applied'||code!==1)throw Error('Unconfirmed migration repair on '+row.side+'.');
      const guard=JSON.parse(row.guard),mask=masks[row.side],file=guard.files[0].path;
      const issue=manifestIssue(roots,masks,mask,guard);
      if(issue)throw Error(issue);
      if(stamp(runtime,mask,path.join(roots[row.side],file))!==guard.versions[row.side])
        throw Error('Other inputs changed during repair on '+row.side+'.');
      changed|=mask;
    }
    return changed;
  }
}
