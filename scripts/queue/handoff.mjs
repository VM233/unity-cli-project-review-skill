// A reviewed, stopped migration may outlive a conversation. This is a
// deliberate local handover, never a timeout-based takeover or a Git grant.
import {randomUUID} from 'node:crypto';
import {digest,owner} from './store.mjs';
import {checkTaskTag} from './task-tag.mjs';
import {directPath} from './file-claims.mjs';
import {resumeCandidate} from './listener-recovery.mjs';

const usage='Use handoff plan <ticket> <original thread UUID> <tag|--ticket-only> in the designated successor, then handoff accept with the same arguments and <review> --verified.';
const key=(side,name)=>side+'\0'+name;
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export function handoff(db,roles,[action,id,previous,tag,review,flag,...extra]){
  if(!uuid.test(previous)||!uuid.test(process.env.CODEX_THREAD_ID)||!id||!tag||
     extra.length||
     !(action==='plan'&&review===undefined||action==='accept'&&flag==='--verified'&&review)||
     process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)throw Error(usage);
  if(tag!=='--ticket-only')checkTaskTag(tag);
  const from=digest(previous).slice(0,16),to=owner;
  if(from===to)throw Error('Already the original owner. Check reviews.');
  function inspect(){
    const now=Date.now(),job=db.read(id);
    if(job.owner!==from)throw Error('Original conversation does not match this ticket.');
    const candidate=resumeCandidate(db,job,roles);
    if(!candidate||db.hasLiveProcess(job))throw Error('Only a stopped, paused or expired migration after a settled checkpoint or failed final is eligible.');
    if(db.sql('SELECT 1 FROM jobs WHERE owner IN (?,?) AND id<>? AND finished IS NULL AND (mask&?)<>0')
         .get(from,to,id,job.mask)||db.sql('SELECT 1 FROM git_publications WHERE owner IN (?,?) AND (mask&?)<>0')
         .get(from,to,job.mask))throw Error('Check other active tickets or Git publication of these participants first.');
    const claims=tag==='--ticket-only'?[]:db.sql('SELECT side,name,path,tag,seq,expires FROM file_claims WHERE owner=? AND expires>? AND tag=? ORDER BY side,name')
      .all(from,now,tag).filter(c=>!directPath(c.path));
    if(tag!=='--ticket-only'&&!claims.length)throw Error('No active declarations match that exact tag.');
    const selected=new Set();
    for(const c of claims){
      if(!roles.includes(c.side)||db.sql('SELECT 1 FROM file_claims WHERE side=? AND name=? AND owner=? AND expires>?')
        .get(c.side,c.name,to,now))throw Error('Conflicting declaration in successor: '+c.side+'/'+c.path);
      selected.add(key(c.side,c.name));
    }
    const requests=[];
    for(const r of db.sql('SELECT id,side,name,body FROM file_sections WHERE expires>? ORDER BY id').all(now)){
      if(!selected.has(key(r.side,r.name)))continue;
      const item=JSON.parse(r.body);
      if(!item.owners.some(o=>o.owner===from)&&item.requester!==from)continue;
      if(item.requester===to||item.owners.some(o=>o.owner===to))
        throw Error('Do not combine both sides of a file request. Review '+r.id+' first.');
      requests.push({id:r.id,side:r.side,path:item.path,state:item.state,selection:item.selection,stamp:digest(r.body)});
    }
    const plan={id,seq:job.seq,from,to,tag,claims,requests};
    const at=action==='plan'?now:Number(review.split('.')[0]);
    if(!Number.isSafeInteger(at)||at>now||now-at>300000)throw Error('Handoff review expired. Plan again.');
    const proof=db.sql('SELECT proof FROM jobs WHERE id=?').get(id).proof;
    const stamp=at+'.'+digest(JSON.stringify([at,plan,job.reason,job.pid,proof,candidate]));
    if(action==='plan')return {...plan,review:stamp,expires:at+300000};
    if(review!==stamp)throw Error('Handoff inputs changed. Plan again.');
    // Carry the original share baseline across the FK change. Never refresh
    // a declaration's age or turn old approvals into the successor's consent.
    for(const {side,name} of claims){
      db.sql('DELETE FROM file_claims WHERE side=? AND name=? AND owner=? AND expires<=?').run(side,name,to,now);
      db.sql('INSERT INTO file_claims SELECT side,name,path,?,tag,seq,expires FROM file_claims WHERE side=? AND name=? AND owner=?')
        .run(to,side,name,from);
      db.sql('INSERT INTO claim_baselines SELECT side,name,?,observed,baseline FROM claim_baselines WHERE side=? AND name=? AND owner=?')
        .run(to,side,name,from);
      db.sql('INSERT INTO file_shares SELECT side,name,?,baseline FROM file_shares WHERE side=? AND name=? AND owner=?')
        .run(to,side,name,from);
      db.sql('DELETE FROM file_claims WHERE side=? AND name=? AND owner=?').run(side,name,from);
    }
    for(const r of requests){
      const item=JSON.parse(db.sql('SELECT body FROM file_sections WHERE id=?').get(r.id).body);
      for(const partner of item.owners)if(partner.owner===from)partner.owner=to;
      item.owners.sort((a,b)=>a.owner<b.owner?-1:a.owner>b.owner?1:0);
      if(item.requester===from)item.requester=to;
      item.accepted=[];item.state='pending';delete item.expected;delete item.approval;delete item.pendingProof;
      db.sql('UPDATE file_sections SET requester=?,body=? WHERE id=?').run(item.requester,JSON.stringify(item),r.id);
    }
    if(!db.sql("UPDATE jobs SET owner=?,proof=? WHERE id=? AND owner=? AND state='review' AND proof=?")
      .run(to,digest(randomUUID()),id,from,proof).changes)throw Error('Handoff lost the original ticket.');
    db.sql('INSERT INTO ticket_handoffs(id,previous,successor,transferred,tag,files,requests) VALUES(?,?,?,?,?,?,?)')
      .run(id,from,to,now,tag,claims.length,requests.length);
    db.sql('UPDATE review_events SET acknowledged=NULL WHERE id=?').run(id);
    return {id,seq:job.seq,from,to,files:claims.length,requests:requests.length,state:'review',
      next:'Check files and the original Editors, then resume-migration '+id+' --verified'};
  }
  return action==='plan'?inspect():db.transaction(inspect);
}
