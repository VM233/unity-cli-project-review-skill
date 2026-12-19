// Local requests are tied to the current registration. They are independent
// of line approvals, Git reservations, publication order and Editor jobs.
import {createHash,randomUUID} from 'node:crypto';
import {checkTaskTag} from './task-tag.mjs';

const digest=values=>createHash('sha256').update(JSON.stringify(values)).digest('hex');
const stamp=(who,c)=>digest([who,c.side,c.path,c.owner,c.tag,c.seq,c.expires]);
const receipt=r=>digest([r.id,r.side,r.name,r.owner,r.requester,r.tag,r.pendingSince,r.expires]);
const base=`SELECT r.*,c.path FROM claim_requests r JOIN file_claims c USING(side,name,owner)
  WHERE r.expires>? AND c.expires>?`;
const reply=r=>r.acknowledged==null?{}:{acknowledgements:[
  {owner:r.owner,observed:r.acknowledged,condition:r.condition}]};

// Read-only snapshots from before installation need no schema change.
export function releaseInbox(db,who,at,includeAcknowledged=false){
  if(!db.hasClaimRequests)return [];
  return db.sql(base+' AND r.owner=? ORDER BY r.pendingSince,r.id').all(at,at,who)
    .filter(r=>includeAcknowledged||r.acknowledged==null)
    .map(r=>({id:r.id,side:r.side,path:r.path,requester:r.requester,tag:r.tag,
      pendingSince:r.pendingSince,expires:r.expires,route:'release-request',state:'pending',
      acknowledge:['files','ack',r.id,receipt(r),'--until','<condition>'],...reply(r),
      retained:['files','retained',r.side],closeWithReason:['files','close',r.id,'--reason']}));
}

export function sentRequests(db,who,at){
  if(!db.hasClaimRequests)return [];
  return db.sql(base+' AND r.requester=? ORDER BY r.pendingSince,r.id').all(at,at,who)
    .map(r=>({id:r.id,side:r.side,path:r.path,owner:r.owner,tag:r.tag,pendingSince:r.pendingSince,
      expires:r.expires,...reply(r),close:['files','close',r.id],
      waitForReply:['files','wait',r.side,'--request',r.id,r.path]}));
}

export function releaseContacts(db,who,claims,at,tag){
  if(!claims.length)return {};
  const sent=sentRequests(db,who,at);
  const contacts=claims.map(c=>{
    const {side,path,owner,expires}=c;
    const request=sent.find(r=>r.side===side&&r.owner===owner&&r.path===path);
    return {side,path,owner,expires,remainingMs:Math.max(0,expires-at),
      ...(request?{pending:request}:{requestRelease:['files','request-release',side,path,stamp(who,c),'--tag',tag??'<task>']}),
      waitForRelease:['files','wait',side,'--seconds',String(Math.min(86400,Math.max(0,Math.ceil((expires-at)/1000)))),path]};
  });
  return {releaseContacts:contacts};
}

export function requestRelease(db,who,side,path,[target,flag,tag,...extra],now){
  if(extra.length||flag!=='--tag'||!/^[a-f0-9]{64}$/.test(target))
    throw Error('Use the requestRelease arguments from files check with a short task tag.');
  checkTaskTag(tag);
  return db.transaction(()=>{
    const at=now(),name=path.toLowerCase();
    const to=db.sql('SELECT * FROM file_claims WHERE side=? AND name=? AND owner<>? AND expires>?')
      .all(side,name,who,at).find(c=>c.path===path&&stamp(who,c)===target);
    if(!to)throw Error('Registration expired or changed. Run files check again.');
    db.sql('DELETE FROM claim_requests WHERE expires<=?').run(at);
    const prior=sentRequests(db,who,at).find(r=>r.side===side&&r.path===path&&r.owner===to.owner);
    if(prior){
      if(prior.tag!==tag)throw Error('A request already exists. Review files check before closing '+prior.id+'.');
      return prior;
    }
    if(db.sql('SELECT count(*) AS n FROM claim_requests WHERE requester=?').get(who).n>=64)
      throw Error('Review outstanding release requests first.');
    const id=randomUUID();
    db.sql(`INSERT INTO claim_requests(id,side,name,owner,requester,tag,pendingSince,expires)
      VALUES(?,?,?,?,?,?,?,?)`).run(id,side,name,to.owner,who,tag,at,Math.min(at+86400000,to.expires));
    return sentRequests(db,who,at).find(r=>r.id===id);
  });
}

// Called inside the existing files ack / close transaction. A reply can
// never approve a section, renew the claim or return it on behalf of its owner.
export function releaseRequest(db,id,at){
  if(db.hasClaimRequests)return db.sql(base+' AND r.id=?').get(at,at,id);
}

export function acknowledgeRelease(db,r,who,stamp,note,at){
  if(r.owner!==who||receipt(r)!==stamp)throw Error('Check your current request in files pending.');
  db.sql('UPDATE claim_requests SET acknowledged=?,condition=? WHERE id=?').run(at,note.trim(),r.id);
  return {id:r.id,state:'pending',acknowledged:true,observed:at,condition:note.trim()};
}
