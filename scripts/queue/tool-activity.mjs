// Optional coordination for directly editable Tools files. No ownership,
// Editor admission or version decision ever reads a planned line range.
import fs from 'node:fs';
import path from 'node:path';
import {checkTaskTag} from './task-tag.mjs';
import {isUtf8} from 'node:buffer';
import {createHash,randomUUID} from 'node:crypto';

const digest=input=>createHash('sha256').update(input).digest('hex');
const hour=3600000,limit=2*1024*1024;
export function toolKey(file){
  const name=path.resolve(file);
  return digest(process.platform==='win32'?name.toLowerCase():name);
}

function ranges(input){
  if(typeof input!=='string'||input.length>512||input.split(',').length>32)
    throw Error('Use up to 32 ascending line ranges.');
  let previous=0;
  return input.split(',').map(span=>{
    if(!/^[1-9]\d{0,5}(?:-[1-9]\d{0,5})?$/.test(span))throw Error('Use working line ranges such as 12,34-38.');
    const [start,end=start]=span.split('-').map(Number);
    if(start<=previous||end<start)throw Error('Use ascending, disjoint working lines.');
    previous=end;
    return [start,end];
  });
}

function snapshot(file,budget,measureLines=false){
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.nlink!==1||stat.size>limit||fs.realpathSync.native(file)!==file||
     (budget.remaining-=stat.size)<0)throw Error('Expected a canonical single-link tool file of at most 2 MiB.');
  const bytes=fs.readFileSync(file);
  if(bytes.length!==stat.size||!isUtf8(bytes)||bytes.includes(0))throw Error('Expected stable UTF-8 tool text.');
  let count=0;
  if(measureLines){
    if(bytes.length&&bytes.at(-1)!==10)count++;
    for(let i=bytes.indexOf(10);i>=0;i=bytes.indexOf(10,i+1))count++;
  }
  return {version:digest(bytes),count};
}

function overlap(own,theirs){
  const shared=[];
  for(const [a,b] of own)for(const [c,d] of theirs)
    if(a<=d&&b>=c)shared.push([Math.max(a,c),Math.min(b,d)]);
  return shared;
}

const saveTime=60000;
const entryPath=file=>/^Tools\/.+\.(mjs|ps1)$/i.test(file);
const saving=(db,tool)=>db.sql("SELECT owner,expires,lease FROM entry_guards WHERE tool=? AND expires>unixepoch('subsec')*1000").get(tool);

const usingEntry=job=>job.started!=null||job.sealed!=null||!['queued','waiting'].includes(job.state);

function conflicts(db,tool,who){
  const existing=saving(db,tool);
  if(existing)return {reason:'entry-reserved',mine:existing.owner===who,expires:existing.expires};
  // Old entries without a key cannot participate in the admission fence.
  // Never grant based only on a guessed legacy filename.
  const pending=db.sql(`SELECT j.seq,j.state,j.started,t.tool,w.id AS sealed FROM jobs j
    LEFT JOIN job_tools t USING(id) LEFT JOIN refresh_windows w USING(id)
    WHERE j.finished IS NULL AND (t.tool=? OR (t.tool IS NULL AND j.kind='script')) ORDER BY j.seq`).all(tool);
  const active=pending.filter(j=>!j.tool||usingEntry(j));
  if(active.length)return {reason:'entry-in-use',blocking:active.map(({seq,state})=>({seq,state}))};
}

function outsideJob(){
  if(process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
    throw Error('Manage entry saves outside Editor jobs.');
}

export function releaseEntry(db,who,args){
  outsideJob();
  if(args.length!==1||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(args[0]))
    throw Error('Use files release-entry <own guard id>.');
  const released=db.sql('DELETE FROM entry_guards WHERE owner=? AND lease=?').run(who,args[0]).changes===1;
  return {released};
}

// This is a short cooperative save window, never a file write or Editor
// ticket. File reads, waits and user output stay outside write transactions.
export async function guardEntry(db,roots,who,target,args,pause){
  outsideJob();
  const [expected,seconds='0']=args;
  if(!entryPath(target.path)||args.length>2||!/^[0-9a-f]{64}$/i.test(expected)||
     !/^(0|[1-9]\d{0,3})$/.test(seconds)||Number(seconds)>3600)
    throw Error('Use files guard-entry <role> <Tools/script.mjs|ps1> <SHA256> [0..3600 wait seconds].');
  const file=path.join(roots[target.side],target.path),tool=toolKey(file);
  const matches=()=>snapshot(file,{remaining:limit}).version===expected.toLowerCase();
  const deadline=Date.now()+Number(seconds)*1000;
  const changed={granted:false,reason:'entry-changed',next:'Read the new file and merge your edit before retrying.'};
  if(!matches())return changed;
  const lease=randomUUID();
  let notice;
  for(;;){
    const result=conflicts(db,tool,who)??db.transaction(()=>{
      const busy=conflicts(db,tool,who);
      if(busy)return busy;
      const now=Date.now(),expires=now+saveTime;
      db.sql('DELETE FROM entry_guards WHERE expires<=?').run(now);
      if(db.sql('SELECT count(*) AS n FROM entry_guards').get().n>=128)
        throw Error('Entry guard capacity reached. Retry after the current saves.');
      db.sql('INSERT INTO entry_guards VALUES(?,?,?,?)').run(tool,who,lease,expires);
      return {granted:true,expires,release:['files','release-entry',lease]};
    });
    if(result.granted){
      let keep=false;
      try{
        if(!matches())return changed;
        const activity=toolActivity(db,roots,who,[target],Date.now(),{tool,version:expected.toLowerCase()});
        if(Date.now()>=result.expires||saving(db,tool)?.lease!==lease)return {granted:false,reason:'entry-expired'};
        keep=true;
        return {...result,...activity};
      }finally{if(!keep)releaseEntry(db,who,[lease]);}
    }
    const delay=deadline-Date.now();
    if(delay<=0||result.mine)return {granted:false,...result};
    const reason=result.blocking?.map(r=>'#'+r.seq+' '+r.state).join(', ')??'another save';
    if(reason!==notice)console.error('Waiting to save this entry. Blocked by '+reason+'. No Editor reserved.');
    notice=reason;
    await pause(Math.min(delay,1000));
    if(Date.now()>=deadline)return {granted:false,...result,timeout:true};
  }
}

export function warnToolPlans(db,file){
  if(db.hasEntryGuards&&saving(db,toolKey(file)))
    console.error('This entry has a short save window. It cannot start until release or expiry. Check the queued version.');
  const count=db.sql('SELECT count(*) AS n FROM tool_plans WHERE tool=? AND expires>?')
    .get(toolKey(file),Date.now()).n;
  if(count)console.error('Test entry has '+count+' active edit plan(s). Inspect files check before changing this script. Entry checks remain in force.');
}

// Read only queue metadata inside the snapshot. Hashing scripts, including
// a slow or missing file, must never hold up a writer or an Editor handoff.
function usage(db,at){
  const uses=db.sql(`SELECT j.seq,j.kind,j.state,j.started,j.owner,j.requested,t.tool,t.policy,w.id AS sealed,
    CASE WHEN t.policy='action' THEN NULL WHEN j.started IS NULL THEN j.version
      ELSE json_extract(e.context,'$.entrySha256') END AS approved,
    COALESCE(r.path,json_extract(e.context,'$.casePlan.entry')) AS legacy
    FROM jobs j LEFT JOIN job_tools t USING(id) LEFT JOIN test_entry_reviews r USING(id)
    LEFT JOIN test_entries e USING(id) LEFT JOIN refresh_windows w USING(id) WHERE j.finished IS NULL ORDER BY j.seq`).all();
  const guards=db.hasEntryGuards?db.sql('SELECT owner,tool,expires FROM entry_guards WHERE expires>?').all(at):[];
  return {uses,guards,live:db.sql('SELECT * FROM tool_plans WHERE expires>? ORDER BY owner').all(at)};
}

export function toolActivity(store,roots,who,direct,at,checked){
  const targets=direct.filter(t=>/^Tools\//i.test(t.path));
  if(!targets.length)return {};
  const data=store.snapshot?store.snapshot(db=>{
    const tables=db.sql(`SELECT COUNT(*) AS n FROM sqlite_schema WHERE type='table'
      AND name IN ('job_tools','test_entry_reviews','test_entries','tool_plans','refresh_windows')`).get().n;
    return tables===5?usage(db,at):null;
  }):usage(store,at);
  if(Array.isArray(data))return {}; // No queue database for this checkout.
  if(!data)return {usageIncomplete:true};
  const {uses,guards,live}=data;
  const primary=Object.values(roots)[0];
  for(const use of uses)if(!use.tool&&use.legacy)use.tool=toolKey(path.join(primary,use.legacy));
  const result=[],budget={remaining:16*1024*1024};
  for(const {side,path:relative} of targets){
    const file=path.join(roots[side],relative),tool=toolKey(file);
    const jobs=uses.filter(u=>u.tool===tool),rows=live.filter(r=>r.tool===tool);
    const reserved=guards.find(r=>r.tool===tool);
    if(!jobs.length&&!rows.length&&!reserved)continue;
    let current;
    try{current=checked?.tool===tool?checked.version:snapshot(file,budget).version;}catch{/* Unknown bytes cannot establish a match. */}
    const entries=jobs.map(u=>({seq:u.seq,kind:u.kind,state:u.state,mine:u.owner===who,
        worktree:!current||!/^[a-f0-9]{64}$/.test(u.approved)?'unknown':current===u.approved?'same':'changed',
        inUse:usingEntry(u),
        impact:usingEntry(u)?(u.policy==='action'?'script-in-use':u.started==null?'admission-in-progress':'may-invalidate-run'):
          u.policy==='exact'?'exact-retry':u.requested==='entry-review'?'awaiting-entry-review':'check-before-start'}));
    const own=rows.find(r=>r.owner===who&&r.version===current);
    const plans=rows.map(({owner,tag,lines,version,expires})=>({
      owner,mine:owner===who,tag,lines,expires,worktree:!current?'unknown':version===current?'same':'changed',
      ...(own&&owner!==who&&version===current?{overlapWithMine:overlap(ranges(own.lines),ranges(lines))}:{})}));
    const inUse=entries.some(e=>e.inUse);
    result.push({side,path:relative,entries,plans,inUse,
      ...(reserved?{guard:{mine:reserved.owner===who,expires:reserved.expires}}:{}),
      ...(entryPath(relative)&&!reserved?{guardCommand:['files','guard-entry',side,relative,'<SHA256>']}:{})});
  }
  return result.length?{toolActivity:result}:{};
}

export function warnToolActivity(value){
  if(value?.usageIncomplete)console.error('Incomplete script history. Cannot check dependencies in this queue version.');
  if(!value?.toolActivity?.length)return;
  for(const item of value.toolActivity)if(item.guard&&!value.granted)
    console.error('Entry save reserved until '+new Date(item.guard.expires).toISOString()+'. Check toolActivity before saving.');
  const active=value.toolActivity.filter(item=>item.entries.length);
  if(!active.length){
    if(value.toolActivity.some(item=>item.plans.length))
      console.error('Check toolActivity for shared edit plans before saving. Plans are advisory.');
    return;
  }
  for(const item of active){
    const entries=item.entries.map(e=>'#'+e.seq+' '+e.state+' '+e.impact+' ('+e.worktree+')');
    const advise=item.inUse?' Do not save during admission, execution or restoration.':' Saving may require queued owners to review the new entry.';
    console.error('Before saving '+item.side+'/'+item.path+' check toolActivity for '+entries.join(', ')+'.'+advise+
      (item.guardCommand?' Use files guard-entry before writing.':''));
  }
}

export function planTool(db,roots,who,target,args,now){
  if(process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
    throw Error('Manage edit plans outside Editor jobs.');
  const file=path.join(roots[target.side],target.path),tool=toolKey(file);
  const [lines,flag,tag]=args;
  if(args.length===1&&lines==='--clear'){
    const cleared=db.sql('DELETE FROM tool_plans WHERE tool=? AND owner=?').run(tool,who).changes;
    return {...target,cleared};
  }
  if(args.length!==3||flag!=='--tag')
    throw Error('Use files plan <role> <Tools/file> <lines> --tag <task> or --clear.');
  checkTaskTag(tag);
  const selected=ranges(lines);
  const {version,count}=snapshot(file,{remaining:limit},true);
  if(selected.at(-1)[1]>count)throw Error('Planned line outside the working file.');
  const at=now();
  db.transaction(()=>{
    db.sql('DELETE FROM tool_plans WHERE expires<=?').run(at);
    if(db.sql('SELECT count(*) AS n FROM tool_plans WHERE tool<>? OR owner<>?').get(tool,who).n>=128)
      throw Error('Edit plan capacity reached. Direct edits remain available.');
    db.sql('INSERT OR REPLACE INTO tool_plans(tool,owner,tag,lines,version,expires) VALUES(?,?,?,?,?,?)')
      .run(tool,who,tag,lines,version,at+hour);
  });
  return {...target,...toolActivity(db,roots,who,[target],at)};
}
