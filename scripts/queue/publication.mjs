// Cooperative reservation for a registered set of worktrees. It neither
// submits an Editor job nor runs a mutating Git command.
import {createHash,randomUUID} from 'node:crypto';
import {patchConflicts,sharedNotices,hasReviewFiles,retainedClaims,releaseSummary} from './file-claims.mjs';
import {recordSecondCommit} from './section-patch.mjs';
import {publicationSections,publicationBindings,sectionList,separateSection} from './file-sections.mjs';
import {independentReviews} from './section-mapping.mjs';
import {oid,readPublication,publicationDocuments} from './publication-git.mjs';

const fingerprint=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const links=row=>row.mode==='160000'||row.fromMode==='160000';
const exactPath=name=>typeof name==='string'&&name.length<=512&&name.isWellFormed()&&
  name.split('/').every(part=>part&&!/^[ ]|[. ]$|[\\:*?"<>|\x00-\x1f]|^\.git$/i.test(part));

function selection(roots,args){
  const all=Object.keys(roots),[scope=all.length===2?'both':all[0],flag,submodule]=args;
  const sides=scope==='both'&&all.length===2?all:all.filter(s=>s===scope);
  if(!sides.length||args.length>1&&(args.length!==3||flag!=='--module'||!exactPath(submodule)||sides.length!==all.length))
    throw Error('Use publish scan|begin [scope] [--module <tracked path on the entire group>].');
  return {scope,sides,mask:sides.reduce((bits,side)=>bits|1<<all.indexOf(side),0),submodule};
}

function inventory(repos){
  const drift=[];
  for(const repo of repos.filter(r=>r.pin)){
    const checkout=repos.find(r=>r.side===repo.side&&r.nested).head;
    if(checkout!==repo.pin)drift.push({side:repo.side,pin:repo.pin,checkout});
  }
  const conflicts=repos.filter(r=>r.staged.length).map(({side,nested})=>({side,nested,reason:'preexisting-index'}));
  return {repos,drift,conflicts};
}

// A participant may be the first publisher on one path and the last on
// another. Only active reviewed replacements establish this ordering.
// No dependency here is a reason to hold an index open or reject a lock.
export function publicationOrder(db,who,{submodule}={}){
  const plans=sectionList(db,who).filter(s=>s.route==='split'&&s.state==='reviewed');
  // publicationSections checks an exact requester-only object even when
  // another requester owns different lines in this file. Do not model those
  // two checks as a hold-and-wait cycle. Never match across file revisions.
  const scope=(s,who)=>JSON.stringify([s.side,s.path,s.version,who]);
  const participants=new Map(plans.map(s=>[scope(s,s.requester),s]));
  const edges=plans.map(s=>{
    const {id,side,path,requester,owners}=s,then=[],independent=[];
    for(const {owner} of owners){
      const peer=s.version&&participants.get(scope(s,owner));
      (independentReviews(s,peer)?independent:then).push(owner);
    }
    return {id,side,path,phase:submodule?(path.startsWith(submodule+'/')?'module':'parent'):undefined,
      first:requester,then,...(independent.length?{independent}:{}),
      ...(owners.length&&(requester===who||owners.some(o=>o.owner===who))?{preview:['files','separate',id]}:{})};
  });
  if(!edges.length)return {};
  const reachable=new Map(edges.map(e=>[e.first,new Set()]));
  for(const {first,then} of edges)for(const next of then)
    if(reachable.has(next))reachable.get(first).add(next);
  for(const [via,after] of reachable)for(const peers of reachable.values())
    if(peers.has(via))for(const other of after)peers.add(other);
  const cycles=[],seen=new Set();
  for(const [first,after] of reachable){
    if(seen.has(first)||!after.has(first))continue;
    const owners=[...after].filter(peer=>reachable.get(peer).has(first)).sort();
    for(const peer of owners)seen.add(peer);
    const sections=edges.filter(e=>owners.includes(e.first)&&e.then.some(p=>owners.includes(p)));
    cycles.push({owners,mine:owners.includes(who),sections});
  }
  const first=edges.filter(e=>e.first===who),after=edges.filter(e=>e.then.includes(who));
  if(!cycles.length&&!first.length&&!after.length)return {};
  return {sectionOrder:{cycles,first,after,
    advice:'Inspect files separate <section id> before staging. Independent peers may each stage only their reviewed projection on the same base. '+(submodule?
      'Check module changes first, then coordinate the exact pin and its consumers. ':'')+
      'Release clean indexes before waiting for another owner. Recheck HEAD and outstanding sections before continuing.'}};
}

export async function scanPublication(roots,args,read=readPublication,order){
  const plan=selection(roots,args);
  return {...inventory(await read(roots,plan)),...order?.(plan)};
}

function intent({sides,submodule},argv){
  const args=[...argv],consumers=[],noConsumer=[];
  const shared=args.at(-1)==='--reviewed-shared';
  if(shared)args.pop();
  const separate=[];
  while(args.at(-2)==='--separate'){
    const id=args.pop();
    args.pop();
    if(!shared||!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)||separate.includes(id)||separate.length>=8)
      throw Error('Use up to eight distinct --separate <section id> before --reviewed-shared.');
    separate.unshift(id);
  }
  const flags=separate.length?{shared,separate}:{shared};
  if(!submodule){
    if(args.length)throw Error('Register the module on the entire group before changing a gitlink.');
    return flags;
  }
  const [flag,value]=args.splice(0,2);
  if(flag==='--core'&&sides.includes(value)&&!args.length)return {core:value,...flags};
  if(flag!=='--pin'||!oid(value))throw Error('Use --core <role> or --pin <full commit ID> with consumer declarations.');
  while(args.length){
    const [option,side]=args.splice(0,2);
    if(!sides.includes(side)||noConsumer.includes(side))throw Error('Invalid consumer role or conflicting declarations.');
    if(option==='--no-consumer'&&!consumers.some(c=>c.side===side))noConsumer.push(side);
    else if(option==='--consumer'&&exactPath(args[0])&&args[0]!==submodule)consumers.push({side,path:args.shift()});
    else throw Error('Use --consumer <role> <path> or --no-consumer <role> for an explicitly reviewed pointer update.');
  }
  return {pin:value,consumers,noConsumer,...flags};
}

function assess(db,who,lock,repos,plan,expected,bindings,separate,documents,doc){
  const conflicts=[],changes=[],files=[];
  for(const row of repos){
    const {side,nested,head,staged,ref,key,pin}=row;
    const original=lock.base.find(r=>r.side===side&&r.nested===nested);
    const reject=(reason,path)=>conflicts.push({side,nested,reason,path});
    if(!original||key!==original.key)throw Error('Publication worktree changed.');
    if(expected&&staged.length)reject('index-not-empty-after-commit');
    const diff=expected?row.committed??[]:staged;
    if(nested&&plan.pin){
      if(head!==plan.pin)reject('module-checkout-mismatch');
      if(staged.length)reject('module-index-not-empty');
      continue;
    }
    if(original.ref!==ref)reject('branch-changed');
    if(!expected&&original.head!==head)reject('base-changed');
    if(expected&&head!==original.head&&!diff.length)reject('unexpected-commit');
    const selected=plan.core?nested&&side===plan.core:!nested;
    if(!selected){
      if(diff.length||head!==original.head)reject('outside-publication-phase');
      continue;
    }
    if(ref==='HEAD')reject('detached-publication');
    if(diff.length)changes.push({side,nested,base:original.head,ref,diff});
    for(const entry of diff){
      if(links(entry)){
        if(!plan.pin||entry.path!==lock.submodule||entry.mode!=='160000'||entry.fromMode!=='160000'||
           entry.from!==original.pin||entry.to!==plan.pin)reject('unexpected-gitlink',entry.path);
      }else files.push({side,entry,commit:original.head,relative:nested?lock.submodule+'/'+entry.path:entry.path});
    }
    if(plan.pin){
      const update=diff.find(c=>c.path===lock.submodule&&links(c));
      if((expected?pin:update?.to??pin)!==plan.pin)reject('parent-gitlink-mismatch',lock.submodule);
      const required=plan.consumers.filter(c=>c.side===side);
      if(update&&!required.length&&!plan.noConsumer.includes(side))reject('declare-consumers',lock.submodule);
      for(const {path} of required){
        const entry=diff.find(c=>c.path===path);
        if(entry?.kind==='D'&&!links(entry)){
          conflicts.push({side,nested,reason:'consumer-deleted',path,
            advice:'The deletion is already covered by the diff. Use --consumer only for changed files that remain, '+
              'including the destination of a rename. Only use --no-consumer '+side+' after confirming none apply.'});
        }else if(!entry||links(entry)||entry.from===entry.to)reject('consumer-not-in-same-change',path);
      }
    }
  }
  if(!changes.length)conflicts.push({reason:'no-changes'});
  const mismatch=doc!==undefined&&doc!==documents?.digest;
  if(mismatch||!doc&&(documents?.multiple||documents?.partial)){
    conflicts.push({reason:mismatch?'document-review-changed':'review-document-hunks',
      advice:expected?'Use the original review and verify the committed document objects.':
        'Review git diff --cached --unified=0 for the documents. Keep only your changes in the index. '+
        (documents?'If every hunk is intentional, repeat check with --doc-review <documentReview.digest> last.':
          'No modified documents remain. Remove the stale --doc-review after inspection.')});
  }
  const otherOwners=patchConflicts(db,who,files);
  const sections=publicationSections(db,who,files,conflicts,bindings,separate);
  if(!plan.shared&&(otherOwners.length||sections.some(s=>s.route==='split')))
    conflicts.push({reason:'review-shared-hunks'});
  const anchors=sections.filter(s=>s.anchored&&s.mine).map(s=>[s.id,s.commit,s.lines,s.expected]);
  const review=fingerprint({id:lock.id,plan,changes,...(anchors.length?{anchors}:{}),separate});
  if(expected&&review!==expected)conflicts.push({reason:'review-mismatch'});
  return {id:lock.id,repos,otherOwners,conflicts,...(sections.length?{sections}:{}),...(separate?{separate}:{}),
    ...(!conflicts.length?{review,verified:!!expected}:{})};
}

// Diagnose a missing alternate order only after the normal check failed.
// Never return the trial digest. The operator still has to review the hunks
// and explicitly repeat check and verify with the same ordered flags.
async function suggestSeparate(db,roots,who,lock,args,expected,bindings,result,read,readSection){
  const candidates=[];
  for(const conflict of result.conflicts){
    if(['review-shared-hunks','review-mismatch'].includes(conflict.reason))continue;
    if(!['section-blob-mismatch','section-head-changed','pending-reviewed-split','pending-anchored-split']
      .includes(conflict.reason))return;
    const item=result.sections?.find(s=>s.id===conflict.section);
    if(!item?.binding||item.state!=='reviewed'||item.route!=='split'||item.owners.length!==1||
       !item.mine&&item.owners[0].owner!==who||item.path!==conflict.path||item.side!==conflict.side)return;
    candidates.push({item,conflict});
  }
  const known=result.separate??[];
  if(!candidates.length||known.length+candidates.length>8)return;
  const flags=args.at(-1)==='--reviewed-shared'?args.slice(0,-1):[...args];
  for(const {item} of candidates)flags.push('--separate',item.id);
  flags.push('--reviewed-shared');
  const plan=intent(lock,flags);
  const proofs=[];
  for(const {item} of candidates){
    const proof=await separateSection(db,roots,who,item.id,lock,readSection);
    if(!proof.publish)return;
    proofs.push(proof);
  }
  // Historical reads can outlive an index or a registration. Compare the
  // same reserved Git snapshot again and repeat all publication checks.
  const repos=await read(roots,{...lock,adopt:plan.pin,checkObjects:true},!!expected);
  if(fingerprint(repos)!==fingerprint(result.repos))return;
  const trial=assess(db,who,lock,repos,plan,expected,bindings,[...known,...proofs]);
  if(trial.conflicts.length)return;
  for(const [i,{conflict}] of candidates.entries()){
    const {step,first,second,publish}=proofs[i],firstCommitted=step==='requester';
    const target=firstCommitted?second:first;
    Object.assign(conflict,{step,firstCommitted,base:target.from,expected:target.to,publish,
      advice:(firstCommitted?'The owner-only change is already at the reserved HEAD. The reviewed remainder matches. ':
        'The owner-only first change matches the reviewed split. ')+
        'Check the shared hunks and repeat with the indicated flags for both check and verify. No new section review needed.'});
  }
  result.retry=['publish',expected?'verify':'check',lock.id,...(expected?[expected]:[]),...flags];
}

const list=db=>db.sql('SELECT id,owner,started,mask,scope,submodule,base IS NOT NULL AS prepared FROM git_publications ORDER BY started').all();

export async function publicationCommand(db,roots,who,[action='status',...args],read=readPublication,observe,readSection,runGit,readDocDiff){
  if(action==='status'&&!args.length)return {owner:who,active:list(db),...publicationOrder(db,who)};
  if(process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
    throw Error('Coordinate Git publication outside Editor jobs.');
  const remove=(id,owner)=>db.sql('DELETE FROM git_publications WHERE id=? AND owner=?').run(id,owner).changes;
  if(action==='begin'){
    const plan=selection(roots,args),id=randomUUID();
    const overlapping=()=>list(db).filter(lock=>lock.mask&plan.mask);
    const denied=rows=>({...publicationOrder(db,who,plan),conflicts:rows.map(row=>({...row,reason:'publication-busy'}))});
    // An advisory read is never grounds to occupy an otherwise free index.
    // Check again atomically when requesting the actual reservation.
    let report={};
    if(hasReviewFiles(db,who,plan.sides)){
      const existing=overlapping();
      if(existing.length)return denied(existing);
      report=await sharedNotices(db,roots,who,{sides:plan.sides,observe});
    }
    const busy=db.transaction(()=>{
      const active=overlapping();
      if(active.length)return active;
      db.sql('INSERT INTO git_publications(id,owner,started,mask,scope,submodule) VALUES(?,?,?,?,?,?)')
        .run(id,who,Date.now(),plan.mask,plan.scope,plan.submodule??null);
    });
    if(busy)return denied(busy);
    // No commands or file reads in the transaction. A rejected inspection
    // removes only this ungranted reservation, never a new holder's.
    let granted=false;
    try{
      const result={...inventory(await read(roots,plan)),...report,...publicationOrder(db,who,plan)};
      if(result.conflicts.length)return result;
      const base=result.repos.map(({side,nested,key,ref,head,pin})=>({side,nested,key,ref,head,pin}));
      if(!db.sql('UPDATE git_publications SET base=? WHERE id=? AND owner=? AND base IS NULL')
        .run(JSON.stringify(base),id,who).changes)throw Error('Reservation changed during inspection.');
      granted=true;
      return {id,owner:who,scope:plan.scope,...result};
    }finally{if(!granted)remove(id,who);}
  }
  const id=args.shift();
  if(!id||!['release','recover','check','verify'].includes(action))throw Error('Use publish status, scan, begin, check, verify, release or recover.');
  const row=db.sql('SELECT * FROM git_publications WHERE id=?').get(id);
  if(!row)throw Error('Unknown or released Git reservation.');
  if(action==='recover'){
    if(args[0]!==row.owner||args[1]!=='--verified'||args.length!==2&&
        !(args.length===4&&args[2]==='--accept-index'&&/^[a-f0-9]{64}$/.test(args[3])))
      throw Error('Verify the interrupted owner and Git activity first. Use publish recover <id> <owner> --verified.');
  }else if(row.owner!==who)throw Error('This Git reservation belongs to another conversation.');
  const lock={id,...selection(roots,row.submodule?[row.scope,'--module',row.submodule]:[row.scope]),base:JSON.parse(row.base)};
  if(lock.mask!==row.mask)throw Error('Publication roles changed.');
  if(action==='recover'||action==='release'){
    if(action==='release'&&args.length)throw Error('Use publish release <id>.');
    if(action==='recover'){
      const result=inventory(await read(roots,lock));
      // A lost preflight has never granted ownership of a pre-existing
      // index. A real holder may have staged only part of its batch.
      if(lock.base&&result.repos.some(r=>!lock.base.some(b=>b.key===r.key&&b.side===r.side&&b.nested===r.nested)))
        throw Error('Publication worktree changed.');
      if(lock.base&&result.conflicts.length){
        const handoff=fingerprint({id,repos:result.repos});
        if(!args[3])return {...result,handoff};
        if(args[3]!==handoff)throw Error('Staged work changed since handoff review.');
        const replacement=randomUUID();
        if(!db.sql('UPDATE git_publications SET id=?,owner=?,started=? WHERE id=? AND owner=? AND base=?')
          .run(replacement,who,Date.now(),id,row.owner,row.base).changes)throw Error('Git reservation changed.');
        return {id:replacement,owner:who,previous:id,scope:row.scope,repos:result.repos};
      }
      if(args[3])throw Error('No matching handoff. Check the reservation and index again.');
      if(!db.sql('DELETE FROM git_publications WHERE id=? AND owner=? AND base IS ?')
        .run(id,row.owner,row.base).changes)throw Error('Git reservation changed during recovery.');
    }else db.transaction(()=>{
      if(!remove(id,row.owner))throw Error('Git reservation changed.');
      db.sql('UPDATE section_patches SET released=1 WHERE reservation=? AND commitId IS NOT NULL').run(id);
    });
    const receipt={released:id,owner:row.owner};
    if(action==='release'){
      // Git inspection is advisory and must never keep another publisher
      // waiting or turn a successful release into an ambiguous failure.
      try{receipt.claimReview=releaseSummary(await retainedClaims(db,roots,who,lock.sides,runGit),lock.scope);}
      catch{receipt.claimReview={unavailable:true,inspect:['files','retained',lock.scope]};}
    }
    return receipt;
  }
  if(!lock.base)throw Error('Publication inspection is still pending.');
  const expected=action==='verify'?args.shift():undefined;
  if(action==='verify'&&!/^[a-f0-9]{64}$/.test(expected??''))throw Error('Verify against the original review digest.');
  // A publisher reviews disjoint document edits at check time only. The
  // existing verify digest already covers all paths, modes and both blobs.
  const doc=args.at(-2)==='--doc-review'?args.splice(-2)[1]:undefined;
  if(doc!==undefined&&!/^[a-f0-9]{64}$/.test(doc))throw Error('Use --doc-review <documentReview.digest> last.');
  const plan=intent(lock,args);
  // During adoption, nested checkouts are read-only inputs. Their exact
  // target is verified independently of how many upstream commits arrived.
  const [repos,report]=await Promise.all([read(roots,{...lock,adopt:plan.pin,checkObjects:true},!!expected),
    sharedNotices(db,roots,who,{sides:lock.sides,observe})]);
  const documents=!expected||doc?await publicationDocuments(roots,id,repos,!!expected,readDocDiff):undefined;
  const bindings=await publicationBindings(db,who,roots,lock,repos,!!expected);
  const separate=plan.separate&&[];
  for(const section of plan.separate??[])
    separate.push(await separateSection(db,roots,who,section,lock,readSection));
  if(!db.sql('SELECT 1 FROM git_publications WHERE id=? AND owner=?').get(id,who))throw Error('Lost Git reservation.');
  const result=assess(db,who,lock,repos,plan,expected,bindings,separate,documents,doc);
  if(result.conflicts.length&&result.sections){
    try{await suggestSeparate(db,roots,who,lock,args,expected,bindings,result,read,readSection);}
    catch{/* Missing proof must leave the original refusal intact. */}
    if(!db.sql('SELECT 1 FROM git_publications WHERE id=? AND owner=?').get(id,who))throw Error('Lost Git reservation.');
  }
  if(documents&&!expected)result.documentReview=documents;
  if(result.retry&&doc)result.retry.push('--doc-review',doc);
  recordSecondCommit(db,lock,result);
  return {...result,...report,...publicationOrder(db,who,lock)};
}
