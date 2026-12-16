// Cooperative reservation for a registered set of worktrees. It neither
// submits an Editor job nor runs a mutating Git command.
import {createHash,randomUUID} from 'node:crypto';
import {patchConflicts,sharedNotices} from './file-claims.mjs';
import {publicationSections} from './file-sections.mjs';
import {oid,readPublication} from './publication-git.mjs';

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

export async function scanPublication(roots,args,read=readPublication){
  return inventory(await read(roots,selection(roots,args)));
}

function intent({sides,submodule},argv){
  const args=[...argv],consumers=[],noConsumer=[];
  const shared=args.at(-1)==='--reviewed-shared';
  if(shared)args.pop();
  if(!submodule){
    if(args.length)throw Error('Register the module on the entire group before changing a gitlink.');
    return {shared};
  }
  const [flag,value]=args.splice(0,2);
  if(flag==='--core'&&sides.includes(value)&&!args.length)return {core:value,shared};
  if(flag!=='--pin'||!oid(value))throw Error('Use --core <role> or --pin <full commit ID> with consumer declarations.');
  while(args.length){
    const [option,side]=args.splice(0,2);
    if(!sides.includes(side)||noConsumer.includes(side))throw Error('Invalid consumer role or conflicting declarations.');
    if(option==='--no-consumer'&&!consumers.some(c=>c.side===side))noConsumer.push(side);
    else if(option==='--consumer'&&exactPath(args[0])&&args[0]!==submodule)consumers.push({side,path:args.shift()});
    else throw Error('Use --consumer <role> <path> or --no-consumer <role> for an explicitly reviewed pointer update.');
  }
  return {pin:value,consumers,noConsumer,shared};
}

function assess(db,who,lock,repos,plan,expected){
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
      }else files.push({side,entry,relative:nested?lock.submodule+'/'+entry.path:entry.path});
    }
    if(plan.pin){
      const update=diff.find(c=>c.path===lock.submodule&&links(c));
      if((expected?pin:update?.to??pin)!==plan.pin)reject('parent-gitlink-mismatch',lock.submodule);
      const required=plan.consumers.filter(c=>c.side===side);
      if(update&&!required.length&&!plan.noConsumer.includes(side))reject('declare-consumers',lock.submodule);
      for(const item of required)if(!diff.some(c=>c.path===item.path&&!links(c)&&c.from!==c.to&&c.kind!=='D'))
        reject('consumer-not-in-same-change',item.path);
    }
  }
  if(!changes.length)conflicts.push({reason:'no-changes'});
  const otherOwners=patchConflicts(db,who,files);
  const sections=publicationSections(db,who,files,conflicts);
  if(!plan.shared&&(otherOwners.length||sections.some(s=>s.route==='split')))
    conflicts.push({reason:'review-shared-hunks'});
  const review=fingerprint({id:lock.id,plan,changes});
  if(expected&&review!==expected)conflicts.push({reason:'review-mismatch'});
  return {id:lock.id,repos,otherOwners,conflicts,...(sections.length?{sections}:{}),...(!conflicts.length?{review,verified:!!expected}:{})};
}

const list=db=>db.sql('SELECT id,owner,started,mask,scope,submodule,base IS NOT NULL AS prepared FROM git_publications ORDER BY started').all();

export async function publicationCommand(db,roots,who,[action='status',...args],read=readPublication,observe){
  if(action==='status'&&!args.length)return {owner:who,active:list(db)};
  if(process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
    throw Error('Coordinate Git publication outside Editor jobs.');
  const remove=(id,owner)=>db.sql('DELETE FROM git_publications WHERE id=? AND owner=?').run(id,owner).changes;
  if(action==='begin'){
    const plan=selection(roots,args),id=randomUUID();
    const overlapping=()=>list(db).filter(lock=>lock.mask&plan.mask);
    const denied=rows=>({conflicts:rows.map(row=>({...row,reason:'publication-busy'}))});
    // An advisory read is never grounds to occupy an otherwise free index.
    // Check again atomically when requesting the actual reservation.
    let report={};
    if(db.sql('SELECT 1 FROM file_shares WHERE owner=? LIMIT 1').get(who)){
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
      const result={...inventory(await read(roots,plan)),...report};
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
    }else if(!remove(id,row.owner))throw Error('Git reservation changed.');
    return {released:id,owner:row.owner};
  }
  if(!lock.base)throw Error('Publication inspection is still pending.');
  const expected=action==='verify'?args.shift():undefined;
  if(action==='verify'&&!/^[a-f0-9]{64}$/.test(expected??''))throw Error('Verify against the original review digest.');
  const plan=intent(lock,args);
  // During adoption, nested checkouts are read-only inputs. Their exact
  // target is verified independently of how many upstream commits arrived.
  const [repos,report]=await Promise.all([read(roots,{...lock,adopt:plan.pin},!!expected),
    sharedNotices(db,roots,who,{sides:lock.sides,observe})]);
  if(!db.sql('SELECT 1 FROM git_publications WHERE id=? AND owner=?').get(id,who))throw Error('Lost Git reservation.');
  return {...assess(db,who,lock,repos,plan,expected),...report};
}
