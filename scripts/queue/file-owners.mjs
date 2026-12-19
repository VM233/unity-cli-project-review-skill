// File registrations outlive a single CLI process. Consult only local
// lifecycle metadata for the owners found in this checkout. No ticket,
// Git index, worktree or conversation state is changed by this observer.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';

const hash=id=>createHash('sha256').update(id).digest('hex').slice(0,16);
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const day=86400000;
const plain=file=>{
  const stat=fs.lstatSync(file);
  return stat.isFile()&&stat.nlink===1&&!stat.isSymbolicLink();
};

// Only the last complete record can establish a stopped turn. Do not
// search backwards past a resumed turn or a partial write. Do not read
// titles, prompts or messages into queue records.
function terminal(row,home){
  if(row.archived===1&&Number.isSafeInteger(row.archived_at)&&row.archived_at>0)
    return {state:'archived',at:row.archived_at*1000};
  if(row.archived!==0||!row.rollout_path)return;
  // Codex stores both ordinary and extended drive paths on Windows. Never
  // strip device paths or UNC prefixes. A resumed rollout can append a UUID
  // to the thread UUID; the registered thread must remain the first one.
  const recorded=row.rollout_path;
  const file=path.resolve(process.platform==='win32'&&/^\\\\\?\\[a-z]:\\/i.test(recorded)?recorded.slice(4):recorded);
  const base=path.basename(file,'.jsonl'),suffix=base.slice(-36);
  if(path.extname(file)!=='.jsonl'||!(base.endsWith('-'+row.id)||
       uuid.test(suffix)&&base.endsWith('-'+row.id+'_'+suffix))||
     !file.startsWith(path.join(home,'sessions')+path.sep)||!plain(file)||
     fs.realpathSync.native(file)!==file)return;
  const fd=fs.openSync(file,'r');
  try{
    const initial=fs.fstatSync(fd);
    const bytes=Buffer.alloc(Math.min(initial.size,16384));
    if(fs.readSync(fd,bytes,0,bytes.length,initial.size-bytes.length)!==bytes.length||
       bytes.at(-1)!==10)return;
    const start=bytes.lastIndexOf(10,-2)+1;
    if(!start&&initial.size>bytes.length)return;
    const prefix=bytes.toString('utf8',start,Math.min(bytes.length,start+256));
    if(!/^\{"timestamp":"[^"]+",(?:"ordinal":\d+,)?"type":"event_msg","payload":\{"type":"(?:turn_aborted|task_complete)"/.test(prefix))return;
    const {timestamp,type,payload}=JSON.parse(bytes.toString('utf8',start));
    const final=fs.fstatSync(fd);
    if(type!=='event_msg'||!['turn_aborted','task_complete'].includes(payload?.type)||
       !uuid.test(payload.turn_id)||final.size!==initial.size||final.mtimeMs!==initial.mtimeMs)return;
    return {state:payload.type==='turn_aborted'?'stopped':'completed',at:Date.parse(timestamp)};
  }finally{fs.closeSync(fd);}
}

export function conversationEnds(owners,now,home=process.env.CODEX_HOME||path.join(os.homedir(),'.codex'),
  open=file=>new (process.getBuiltinModule('node:sqlite').DatabaseSync)(file,{readOnly:true,timeout:0})){
  const result=new Map();
  if(!owners.size||owners.size>256||!path.isAbsolute(home))return result;
  const file=path.join(home,'state_5.sqlite');
  let state;
  try{
    if(!plain(file))return result;
    state=open(file);
    state.function('registered_thread',id=>Number(typeof id==='string'&&uuid.test(id)&&owners.has(hash(id))));
    const rows=state.prepare('SELECT id,archived,archived_at,rollout_path FROM threads WHERE registered_thread(id)').all();
    const seen=new Set();
    for(const row of rows){
      const owner=hash(row.id);
      if(seen.has(owner)){result.delete(owner);continue;}
      seen.add(owner);
      try{
        const ended=terminal(row,home);
        if(ended&&Number.isSafeInteger(ended.at)&&ended.at>0&&ended.at<=now)result.set(owner,ended);
      }catch{/* Unknown remains registered. */}
    }
  }catch{return new Map();}
  finally{state?.close();}
  return result;
}

// At most 24 hours per claim. A terminal event before the registration
// cannot retire a later lease. Recheck this and all work reservations
// under the same queue snapshot as the change. Never wait for Codex with
// a queue write transaction held.
export function inspectFileOwners(db,who,projectOnly=false,observe=conversationEnds,now=Date.now()){
  const sql=db.db;
  const has=name=>!!sql.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'").get(name);
  if(!['file_claims','file_sections','jobs','git_publications'].every(has))return [];
  const releases=has('claim_requests'),guards=has('entry_guards');
  const eligible=sql.prepare(`SELECT person,MAX(started) AS newest FROM (
    SELECT owner person,expires-${day} started FROM file_claims WHERE expires>$now
    UNION ALL SELECT requester,coalesce(json_extract(body,'$.pendingSince'),expires-${day})
      FROM file_sections WHERE expires>$now
    ${releases?'UNION ALL SELECT requester,pendingSince FROM claim_requests WHERE expires>$now':''}
  ) WHERE person<>$who AND NOT EXISTS(SELECT 1 FROM jobs WHERE owner=person AND finished IS NULL)
      AND NOT EXISTS(SELECT 1 FROM git_publications WHERE owner=person)
      ${guards?'AND NOT EXISTS(SELECT 1 FROM entry_guards WHERE owner=person AND expires>$now)':''}
    GROUP BY person`);
  const candidates=()=>eligible.all({$now:now,$who:who});
  const ends=observe(new Set(candidates().map(x=>x.person)),now);
  if(!ends.size)return [];
  function apply(){
    const inactive=candidates().flatMap(({person,newest})=>{
      const end=ends.get(person);
      if(!end||!Number.isSafeInteger(newest)||newest>end.at||end.at>now||!/^[a-f0-9]{16}$/.test(person))return [];
      return [{owner:person,state:end.state}];
    });
    if(!inactive.length)return [];
    const ids=inactive.map(x=>"'"+x.owner+"'").join(',');
    const retired='owner IN ('+ids+')',sent='requester IN ('+ids+')';
    // Preserve the applicant's evidence on an accepted or reviewed split.
    // A pending request with no owner left is not permission to write.
    const orphan=`json_extract(body,'$.state')='pending' AND EXISTS(
      SELECT 1 FROM main.file_claims c WHERE c.side=s.side AND c.name=s.name
        AND c.owner<>s.requester AND c.expires>${now} AND c.${retired})
      AND NOT EXISTS(SELECT 1 FROM main.file_claims c WHERE c.side=s.side AND c.name=s.name
        AND c.owner<>s.requester AND c.expires>${now} AND NOT (c.${retired}))`;
    const rules=[['file_sections','s.'+sent+' OR ('+orphan+')'],
      ...(releases?[['claim_requests',sent+' OR '+retired]]:[]),['file_claims',retired]];
    for(const [table,condition] of rules){
      if(projectOnly)sql.exec(`CREATE TEMP VIEW ${table} AS SELECT s.rowid,s.* FROM main.${table} s WHERE NOT (${condition})`);
      else sql.prepare(`UPDATE ${table} AS s SET expires=? WHERE expires>? AND (${condition})`).run(now,now);
    }
    return inactive;
  }
  return projectOnly==='snapshot'?apply:projectOnly?apply():db.transaction(apply);
}
