// A follow-up patch is parked until the exact requester commit is verified.
// Only hashes, coordinates, registration identities and Git receipts persist.
// The ordinary patch worker keeps the replacement bytes on its own stdin.
import {createHash} from 'node:crypto';
import {observeSection,sectionRows,sectionBlob,separateSection} from './file-sections.mjs';
import {anchoredEdits,appliedSelection,anchorOverlap} from './section-anchors.mjs';
import {oid} from './publication-git.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const fingerprint=value=>hash(JSON.stringify(value));
const name=path=>path.toLowerCase();

function live(db,id,at=Date.now()){
  const row=db.sql('SELECT body FROM file_sections WHERE id=? AND expires>?').get(id,at);
  return row&&JSON.parse(row.body);
}

function agreement(item){
  // A renewal can extend a registration. Releasing and recreating it
  // replaces approval.contacts and is never equivalent to a renewal.
  return fingerprint({...item,owners:item.owners.map(({expires,...owner})=>owner)});
}

function ownerStillPresent(db,plan){
  const owner=db.sql(`SELECT c.path,c.expires,r.identity FROM file_claims c
    JOIN section_registrations r USING(side,name,owner) WHERE side=? AND name=? AND owner=?`)
    .get(plan.side,name(plan.path),plan.owner);
  if(!owner||owner.path!==plan.path||owner.expires<=Date.now()||owner.identity!==plan.contact)
    throw Error('Original owner registration ended or changed.');
}

// Prove a second, disjoint projection against the combined working rows.
// The agreed section is already applied here, including its line shifts.
function project(source,patch,selection,prior){
  if(patch.base!==hash(source.bytes))throw Error('Working source changed while reading the patch.');
  const rows=sectionRows(source.bytes);
  const plan=anchoredEdits(rows,rows,selection,false);
  const applied=anchoredEdits(rows,sectionRows(Buffer.from(patch.text)),appliedSelection(plan.mapping),true,plan.mapping);
  if(plan.outside!==applied.outside||!applied.bytes.equals(Buffer.from(patch.text))||
     plan.mapping.some((m,i)=>m.context!==applied.mapping[i].context))
    throw Error('Patch changes bytes outside the selected rows or their line endings.');
  if(prior){
    const other={route:'split',anchored:true,mapping:prior.mapping.map(m=>prior.anchored?
      {baseAfter:m.after,remove:m.insert}:{baseAfter:m.line-1,remove:1})};
    if(anchorOverlap({route:'split',anchored:true,mapping:plan.mapping},other))
      throw Error('Follow-up rows or their anchor context overlap the approved section.');
  }
  return fingerprint([plan.mapping,plan.lines,applied.lines,applied.outside,hash(applied.bytes)]);
}

export async function planSectionPatch(db,roots,who,spec,patch,read=observeSection){
  const {id,role,selection}=spec.afterSection;
  const proof=await separateSection(db,roots,who,id,undefined,read);
  const item=live(db,id),[file]=patch.files;
  if(!item||proof.step!=='requester'||proof.first.owner!==who||proof.second.owner===who||
     proof.side!==role||patch.files.length!==1||file.side!==role||file.relative!==proof.path)
    throw Error('Use one file and its original owner after the first separate commit, at step=requester.');
  const source=await read(roots[role],proof.path);
  if(source.base!==proof.second.from||source.binding!==item.binding||source.mode!==item.mode||
     source.meta!==item.meta||hash(source.bytes)!==item.version||proof.agreement!==fingerprint(item))
    throw Error('Section file, mode, Git object or metadata changed during submission.');
  const plan={section:id,side:role,path:item.path,selection,owner:who,requester:item.requester,
    contact:item.approval.contacts[0],expires:item.expires,agreement:agreement(item),from:proof.second.from,
    to:proof.second.to,mode:item.mode,binding:item.binding,meta:item.meta,version:patch.version,
    rows:project(source,file,selection,item)};
  ownerStillPresent(db,plan);
  return plan;
}

export function parkSectionPatch(db,id,plan){
  const current=live(db,plan.section);
  if(!current||plan.agreement!==agreement(current))throw Error('Approved split changed before queueing.');
  ownerStillPresent(db,plan);
  if(db.sql('SELECT 1 FROM section_patches s JOIN jobs j USING(id) WHERE section=? AND j.finished IS NULL').get(plan.section))
    throw Error('A follow-up patch is already queued for this split.');
  db.sql('INSERT INTO section_patches(id,section,plan) VALUES (?,?,?)').run(id,plan.section,JSON.stringify(plan));
  db.sql("UPDATE jobs SET state='waiting',requested='section',reason=? WHERE id=?")
    .run('Waiting for verified second commit with --separate '+plan.section+'.',id);
}

// Called only after the normal publication checks (including committed
// entries, empty index, lock identity and complete review digest) succeed.
export function recordSecondCommit(db,lock,result){
  if(!result.verified||result.conflicts.length||!result.separate?.length)return;
  for(const proof of result.separate){
    if(proof.step!=='requester')continue;
    const pending=db.sql(`SELECT s.id,s.plan FROM section_patches s JOIN jobs j USING(id)
      WHERE section=? AND j.finished IS NULL AND j.requested='section' AND s.commitId IS NULL`).get(proof.id);
    if(!pending)continue;
    const p=JSON.parse(pending.plan),item=live(db,p.section);
    const nested=!!lock.submodule&&p.path.startsWith(lock.submodule+'/');
    const repo=result.repos.find(r=>r.side===p.side&&r.nested===nested);
    if(!item||p.agreement!==agreement(item)||proof.agreement!==fingerprint(item)||
       proof.path!==p.path||proof.side!==p.side||proof.first.owner!==p.owner||proof.second.owner!==p.requester||
       proof.second.from!==p.from||proof.second.to!==p.to||!oid(repo?.head)||repo.head===proof.commit)continue;
    db.sql(`UPDATE section_patches SET reservation=?,commitId=? WHERE id=? AND commitId IS NULL
      AND EXISTS(SELECT 1 FROM git_publications WHERE id=? AND owner=?)`)
      .run(lock.id,repo.head,pending.id,lock.id,p.requester);
  }
}

export function sectionPatch(db,id){
  if(!db.hasSectionPatches)return;
  const row=db.sql('SELECT plan,reservation,commitId,released FROM section_patches WHERE id=?').get(id);
  if(row)return {...row,plan:JSON.parse(row.plan)};
}

export function sectionPatchView(db,id){
  const gate=sectionPatch(db,id);
  if(!gate)return;
  const {plan:{section,side,path,selection,from,to},commitId,released}=gate;
  return {section,side,path,selection,from,to,commitId,released:!!released};
}

function waitingFor(db,{plan:p,reservation,commitId,released}){
  ownerStillPresent(db,p);
  if(p.expires<=Date.now())throw Error('The original split expired.');
  const item=live(db,p.section);
  if(item&&agreement(item)!==p.agreement)throw Error('Approved split changed.');
  if(!commitId){
    if(!item)throw Error('Section closed without a matching verified second commit.');
    return 'verified second commit with --separate '+p.section;
  }
  if(!released){
    if(!db.sql('SELECT 1 FROM git_publications WHERE id=? AND owner=?').get(reservation,p.requester))
      throw Error('Second publication did not release normally.');
    return 'second publication to release its Git reservation';
  }
  if(item)return 'participants to close the verified split '+p.section;
  const others=db.sql('SELECT owner FROM file_claims WHERE side=? AND name=? AND expires>? AND owner<>?')
    .all(p.side,name(p.path),Date.now(),p.owner);
  if(others.some(c=>c.owner!==p.requester)||db.sql('SELECT 1 FROM file_sections WHERE side=? AND name=? AND expires>?')
      .get(p.side,name(p.path),Date.now()))throw Error('New file registration or section. Coordinate again.');
  if(others.length)return 'requester to return their file registration';
}

export function pollSectionPatch(db,id,token){
  const gate=sectionPatch(db,id);
  if(!gate)throw Error('Missing section patch proof.');
  const waiting=waitingFor(db,gate);
  if(waiting){
    const reason='Waiting for '+waiting+'.';
    if(db.read(id).reason!==reason)db.sql("UPDATE jobs SET reason=? WHERE id=? AND state='waiting' AND requested='section'").run(reason,id);
    return false;
  }
  return db.transaction(()=>{
    if(!db.ownsWorker(id,token)||waitingFor(db,sectionPatch(db,id)))return false;
    return !!db.sql("UPDATE jobs SET state='queued',requested=NULL,reason='' WHERE id=? AND state='waiting' AND requested='section'")
      .run(id).changes;
  });
}

export async function checkSectionPatch(db,roots,id,who,spec,patch,read=observeSection){
  const gate=sectionPatch(db,id),p=gate?.plan,[file]=patch.files;
  if(!p||p.owner!==who||p.section!==spec.afterSection?.id||p.side!==spec.afterSection.role||
     p.selection!==spec.afterSection.selection||p.version!==patch.version||patch.files.length!==1||
     p.path!==file.relative||file.side!==p.side||waitingFor(db,gate))throw Error('Section patch binding is no longer valid.');
  const root=roots[p.side],s=await read(root,p.path);
  if(s.base!==p.to||sectionBlob(s.original,s.base.length)!==p.to||s.binding!==p.binding||s.meta!==p.meta||
     s.mode!==p.mode||project(s,file,p.selection)!==p.rows)
    throw Error('Verified second object, line alignment, file mode or metadata changed.');
  if(s.commit!==gate.commitId)await s.contains(gate.commitId);
  const fresh=await (s.refresh?s.refresh('independent'):read(root,p.path));
  if(s.commit!==fresh.commit||fresh.base!==p.to||fresh.binding!==p.binding||fresh.mode!==p.mode||
     fresh.meta!==p.meta||hash(fresh.bytes)!==file.base)
    throw Error('File, index or tip changed while verifying the second commit.');
  return ()=>{
    const current=sectionPatch(db,id);
    if(fingerprint(gate)!==fingerprint(current)||waitingFor(db,current))throw Error('Section approval changed before write.');
  };
}
