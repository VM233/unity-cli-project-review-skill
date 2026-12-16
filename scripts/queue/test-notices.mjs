// Share case names only through a registered project binding. A declaration
// identifies a contact point, never causality, ownership or permission to edit.
import {validSource,exceptionReader} from './repeated-exceptions.mjs';

const label=name=>typeof name==='string'&&/^[A-Za-z0-9_][\w.-]{0,79}$/.test(name);
const has=(db,name)=>db.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
export function casePlan(entry,sources,roots,masks,mask){
  if(!sources)return;
  const items=Object.entries(sources);
  if(items.length>128||entry.length>320)throw Error('Too many registered cases or invalid test path.');
  const cases=Object.create(null);
  let total=0;
  for(const [key,rule] of items){
    const {stage,sources:byRole}=rule;
    if(!label(key)||stage!==undefined&&!label(stage))throw Error('Expected a registered case and optional stage.');
    const files=[];
    for(const [side,paths] of Object.entries(byRole)){
      if(!Object.hasOwn(roots,side)||!(masks[side]&mask)||!Array.isArray(paths)||paths.length>8)
        throw Error('Invalid test contact scope.');
      for(const path of paths){
        if(++total>64)throw Error('At most 64 source contacts per test suite.');
        if(!validSource(path))throw Error('Expected an Assets-relative C# test contact.');
        files.push({side,path,stage});
      }
    }
    cases[key]=files;
  }
  return {entry:'Tools/'+entry,cases};
}

export function recordCase(db,id,token,key,passed,stage){
  if(!label(key)||typeof passed!=='boolean'||!id||!token)throw Error('Expected an owned case name and boolean verdict.');
  db.transaction(()=>{
    const row=db.read(id);
    const plan=db.testEntry(id)?.casePlan;
    if(!plan||!db.owns(id,token,row.mask)||row.requested!=null||db.testReport(id).scriptExitCode!==null)
      throw Error('Only the running test can report a settled case.');
    const rule=Object.hasOwn(plan.cases,key)?plan.cases[key]:[];
    // A failure elsewhere in a mixed case neither assigns this contact nor
    // clears its last finding. Never store an unregistered stage string.
    const files=passed||rule[0]?.stage===undefined||rule[0].stage===stage?rule:[];
    const added=db.sql('INSERT OR IGNORE INTO test_cases(id,entry,name,passed,files,observed) '+
      'SELECT ?,?,?,?,?,? WHERE (SELECT count(*) FROM test_cases WHERE id=?)<128')
      .run(id,plan.entry,key,+passed,JSON.stringify(files),Date.now(),id);
    if(!added.changes)throw Error('Duplicate case or case limit exceeded.');
  });
}

export function caseResults(db,id){
  const rows=db.sql('SELECT name,passed FROM test_cases WHERE id=? ORDER BY rowid').all(id);
  return rows.length?rows.map(r=>({key:r.name,passed:!!r.passed})):undefined;
}

export function recordException(db,id,report,mask){
  // Recheck scope after I/O. Early release can complete in another process.
  db.sql("INSERT INTO test_exceptions(id,side,summary) SELECT id,?,? FROM jobs WHERE id=? AND state='running' AND (mask&?)<>0 "+
    "ON CONFLICT(id,side) DO UPDATE SET summary=excluded.summary "+
    "WHERE json_extract(summary,'$.sha256')=json_extract(excluded.summary,'$.sha256') "+
    "AND json_extract(summary,'$.count')<json_extract(excluded.summary,'$.count')").run(report.side,JSON.stringify(report),id,mask);
}
export function exceptions(db,id){
  if(!has(db,'test_exceptions'))return;
  const rows=db.sql('SELECT summary FROM test_exceptions WHERE id=? ORDER BY side').all(id);
  return rows.length?rows.map(r=>JSON.parse(r.summary)):undefined;
}

// The worker remains the owner of the complete scan, including cases whose
// child exits zero or misses the next safe boundary. Timers never dispatch CLI.
export function watchExceptions(db,id,logs,masks){
  if(!logs.length)return;
  const readers=logs.map(({root,cursor})=>({side:cursor.side,poll:exceptionReader(root,cursor)}));
  function sample(final){
    const row=db.read(id);
    if(row.state!=='running')return;
    for(const entry of readers){
      if(!(masks[entry.side]&row.mask))continue;
      const report=entry.poll(final?undefined:512*1024);
      if(!report||report.count===entry.count||!final&&Date.now()<entry.next)continue;
      recordException(db,id,report,masks[entry.side]);
      entry.count=report.count;
      entry.next=Date.now()+5000;
    }
  }
  const timer=setInterval(()=>{try{sample(false);}catch{/* Final read remains authoritative. */}},1000);
  timer.unref();
  return {stop:()=>clearInterval(timer),finish:()=>sample(true)};
}

// The original run and the live file registration remain separate facts.
// A later completed verdict clears only that suite's corresponding case.
export function testNotices(db,sides,who,now=Date.now()){
  if(!has(db,'test_cases')||!has(db,'test_exceptions'))return [];
  const since=now-86400000,seen=new Set(),output=[],cache=new Map();
  function publish(row,files,detail){
    const affected=[];
    for(const {side,path} of files){
      if(!sides.includes(side))continue;
      const name=path.toLowerCase(),key=side+'/'+name;
      if(!cache.has(key))cache.set(key,db.sql('SELECT owner FROM file_claims WHERE side=? AND name=? AND expires>? ORDER BY owner')
        .all(side,name,now).map(c=>c.owner));
      affected.push({side,path,contacts:cache.get(key)});
    }
    if(affected.length)output.push({seq:row.seq,state:row.state,ranByMe:row.owner===who,
      mine:affected.some(f=>f.contacts.includes(who)),...detail,files:affected});
  }
  for(const row of db.sql("SELECT j.seq,j.owner,j.state,c.* FROM test_cases c JOIN jobs j USING(id) "+
    "WHERE c.observed>? AND c.files<>'[]' AND j.state IN ('running','failed','succeeded','review') "+
    'ORDER BY c.observed DESC,j.seq DESC').all(since)){
    const key=JSON.stringify([row.entry,row.name]);
    if(seen.has(key))continue;
    if(row.passed&&row.state!=='succeeded'&&row.state!=='failed')continue;
    seen.add(key);
    if(!row.passed){
      const files=JSON.parse(row.files);
      publish(row,files,{kind:'case',entry:row.entry,key:row.name,stage:files[0]?.stage});
    }
  }
  for(const row of db.sql('SELECT j.seq,j.owner,j.state,e.summary FROM test_exceptions e JOIN jobs j USING(id) '+
    "WHERE (j.finished IS NULL OR j.finished>?) AND j.state<>'stale' ORDER BY j.seq DESC").all(since)){
    const {side,path,line,exception,count}=JSON.parse(row.summary);
    publish(row,[{side,path}],{kind:'exception',exception,line,count});
  }
  return output;
}

export function warnTests(notices,reported=new Set()){
  for(const n of notices??[]){
    const key=JSON.stringify([n.seq,n.kind,n.key,n.files[0].side]);
    if(reported.has(key))continue;
    reported.add(key);
    console.error('Editor queue test issue. Confirm the case and source before retrying.',JSON.stringify(n));
  }
}
