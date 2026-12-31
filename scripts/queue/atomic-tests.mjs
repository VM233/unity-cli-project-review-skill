// One immutable selection, many independent queue tickets. Never store command
// arguments here. The private project journal owns names, flags and artifacts.
// A controller only owns unissued positions. It never holds an Editor.
import {resultProgress} from './result-processing.mjs';
import {reusedCase} from './case-reuse.mjs';
import {playSchema,SelectionPlay,unclaimed,maxPlayCases} from './selection-play.mjs';

export const selectionSchema=`
  CREATE TABLE IF NOT EXISTS test_selections(
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, binding TEXT NOT NULL, seal TEXT NOT NULL,
    generation INTEGER NOT NULL, since INTEGER NOT NULL, pid INTEGER, error TEXT, closed INTEGER, cancelled INTEGER
  );
  CREATE INDEX IF NOT EXISTS retired_selections ON test_selections(closed);
  CREATE TABLE IF NOT EXISTS selection_items(
    selection TEXT NOT NULL REFERENCES test_selections(id) ON DELETE CASCADE,
    position INTEGER NOT NULL, mask INTEGER NOT NULL, play INTEGER NOT NULL, profile TEXT NOT NULL,
    policy TEXT NOT NULL, after_id TEXT, run TEXT UNIQUE, ticket TEXT UNIQUE, issue TEXT, receipt TEXT,
    PRIMARY KEY(selection,position)
  );
  CREATE INDEX IF NOT EXISTS pending_selection ON selection_items(selection,mask,play,profile,position)
    WHERE ticket IS NULL AND issue IS NULL;
  ${playSchema}`;

const runId=/^run-[a-f0-9]{32}$/;
const sha=/^[a-f0-9]{64}$/;
const pending='ticket IS NULL AND issue IS NULL';
const summary=error=>String(error?.message??error).slice(0,500)||'Unknown selection error.';
const busy=()=>Object.assign(Error('Selection slot changed. No ticket created.'),{code:'SELECTION_BUSY'});

// Collect only the fields needed for verified inspection and targeted retry.
// Do this on the terminal transition, including delayed output completion.
// Reading summary files, output, editor diagnostics or the inbox here would
// hold the writer lock and make the cost proportional to the user's history.
function receipt(db,row,scope){
  const {id,seq,state,code,requested,finished,reason,version}=row;
  const report=db.sql('SELECT script_code FROM test_reports WHERE id=?').get(id);
  const entry=db.sql(`SELECT json_extract(context,'$.restoration.confirmed') AS restored,
    json_array_length(context,'$.casePlan.keys') AS planned,json_extract(context,'$.selectionInputs') AS inputs,
    json_extract(context,'$.sessionCases') AS members,json_extract(context,'$.sessionVerified') AS verified,
    json_extract(context,'$.sessionOutputFailed') AS failedOutputs
    FROM test_entries WHERE id=?`).get(id);
  const session=entry?.members&&JSON.parse(entry.members);
  const cases=entry?.planned===1||session?db.sql('SELECT name,passed FROM test_cases WHERE id=? ORDER BY rowid LIMIT ?')
    .all(id,maxPlayCases+1):[];
  const ref=!entry&&state==='succeeded'?reusedCase(db,id):undefined;
  const source=ref&&db.sql('SELECT version FROM jobs WHERE seq=?').get(ref.sourceSeq);
  const stamp=ref?source?.version:entry?version:undefined;
  return {id,seq,state,code,finishedAt:finished,reason:reason?.slice(0,500),nativePending:requested==='native',
    testStage:!report?'not-armed':report.script_code==null?'armed':'script-exited',
    scriptExitCode:report?.script_code,restoration:entry?{confirmed:entry.restored===1}:undefined,
    caseResults:cases.length?cases.map(c=>({key:c.name,passed:c.passed===1})):undefined,
    ...(session?{session:{members:session,verified:entry.verified===1,
      failedOutputs:entry.failedOutputs?JSON.parse(entry.failedOutputs):undefined}}:{}),
    reusedTest:ref,resultProcessing:resultProgress(db,id,scope),
    version:stamp,versions:entry?.inputs?JSON.parse(entry.inputs):
      stamp&&[1,2].includes(row.mask)?{[scope(row.mask)]:stamp}:undefined};
}

export class TestSelections {
  constructor(db,owner,binding,roles,alive){
    this.db=db;
    this.owner=owner;
    this.binding=binding;
    this.play=new SelectionPlay(this);
    this.slots=db.hasSelectionPlay?'selection_slots':'selection_items';
    this.alive=alive;
    this.scope=mask=>mask===3?'both':roles[Math.log2(mask)];
  }
  #get(id,seal){
    const group=this.db.sql('SELECT * FROM test_selections WHERE id=? AND owner=? AND binding=?')
      .get(id,this.owner,this.binding);
    if(!group||seal!==undefined&&group.seal!==seal)throw Error('Unknown, foreign or changed test selection.');
    return group;
  }
  register(id,seal,items){
    if(!runId.test(id)||!sha.test(seal)||!Array.isArray(items)||!items.length||items.length>4096||
       items.some(x=>!sha.test(x.policy)||![1,2,3].includes(x.mask)||!Number.isInteger(x.play)||
         (x.play&x.mask)!==x.play||typeof x.profile!=='string'||x.profile.length>64))
      throw Error('Expected a sealed selection of 1..4096 single tests.');
    const db=this.db,plan=JSON.stringify(items.map(({mask,play,profile,policy})=>[mask,play,profile,policy]));
    const masks=[...new Set(items.map(i=>i.mask))];
    return db.transaction(()=>{
      const now=Date.now();
      // Limit retirement work even after a long idle interval. No active
      // ticket or resumable plan is evicted by history compaction.
      db.sql(`DELETE FROM test_selections WHERE id IN (SELECT id FROM test_selections s
        WHERE closed<? AND NOT EXISTS(SELECT 1 FROM selection_items i JOIN jobs j ON j.id=i.ticket
          WHERE i.selection=s.id AND j.finished IS NULL) ORDER BY closed LIMIT 1)`).run(now-30*86400000);
      db.sql(`INSERT INTO test_selections(id,owner,binding,seal,generation,since) VALUES(?,?,?,?,1,?)`)
        .run(id,this.owner,this.binding,seal,now);
      const parents={};
      for(const mask of masks){
        const parent=db.verificationParent(mask);
        if(parent)parents[mask]=parent.id;
      }
      db.sql(`INSERT INTO selection_items(selection,position,mask,play,profile,policy,after_id)
        SELECT ?,key,value->>0,value->>1,value->>2,value->>3,json_extract(?, '$.' || (value->>0))
        FROM json_each(?)`).run(id,JSON.stringify(parents),plan);
      this.play.register(id,items);
      return {id,generation:1};
    });
  }
  #lost(group){
    return group.error||!(group.pid?this.alive(group.pid):Date.now()-group.since<30000);
  }
  resume(id,seal){
    const group=this.#get(id,seal);
    // Inspect the old process outside the transaction. Compare its generation
    // and PID again on write, so late launch and concurrent resume cannot race.
    if(group.closed||!this.#lost(group))throw Error('Selection is already active or closed.');
    const changed=this.db.sql(`UPDATE test_selections SET generation=generation+1,since=?,pid=NULL,error=NULL
      WHERE id=? AND generation=? AND pid IS ? AND closed IS NULL`)
      .run(Date.now(),id,group.generation,group.pid);
    if(!changed.changes)throw Error('Selection controller changed.');
    return {id,generation:group.generation+1};
  }
  attach({id,generation},seal){
    this.#get(id,seal);
    const claimed=this.db.sql(`UPDATE test_selections SET pid=? WHERE id=? AND generation=? AND pid IS NULL
      AND error IS NULL AND closed IS NULL`).run(process.pid,id,generation);
    if(!claimed.changes)throw Error('Selection already claimed, stopped or superseded.');
  }
  active({id,generation}){
    return !!this.db.sql(`SELECT 1 FROM test_selections WHERE id=? AND generation=? AND pid=? AND owner=?
      AND binding=? AND closed IS NULL AND error IS NULL`).get(id,generation,process.pid,this.owner,this.binding);
  }
  pause({id,generation},error){
    this.db.sql(`UPDATE test_selections SET pid=NULL,error=? WHERE id=? AND owner=? AND generation=?
      AND closed IS NULL AND (pid IS NULL OR pid=?)`).run(summary(error),id,this.owner,generation,process.pid);
  }
  cancel(id){
    this.#get(id);
    return this.db.transaction(()=>{
      const now=Date.now();
      // Issued tickets are independent. Never cancel Play, output or a
      // verification of a finish here, even when its worker has not started.
      const stopped=this.db.sql('UPDATE test_selections SET closed=?,cancelled=1 WHERE id=? AND closed IS NULL')
        .run(now,id).changes;
      return stopped?this.db.sql('SELECT count(*) AS n FROM selection_slots WHERE selection=? AND '+pending).get(id).n:0;
    });
  }
  settle(id){
    // Admissions normally consume the head. Check for remaining work
    // from the far end, without revisiting the settled prefix each time.
    this.db.sql(`UPDATE test_selections SET closed=? WHERE id=? AND closed IS NULL AND (
      SELECT position FROM selection_slots WHERE selection=? AND ${pending}
      ORDER BY position DESC LIMIT 1) IS NULL`).run(Date.now(),id,id);
  }
  lanes(control){
    if(!this.active(control))return [];
    return this.db.sql(`SELECT mask,play,profile FROM selection_slots WHERE selection=? AND ${pending}
      GROUP BY mask,play,profile ORDER BY min(position)`).all(control.id);
  }
  next(control,{mask,play,profile},after=-1){
    if(!this.active(control))return [];
    return this.db.sql(`SELECT position,run,after_id AS parent FROM selection_slots
      WHERE selection=? AND mask=? AND play=? AND profile=? AND position>? AND ${pending} ORDER BY position LIMIT 8`)
      .all(control.id,mask,play,profile,after);
  }
  ahead({mask,play,profile},selection){
    // A running test can already have one successor. A paired waiter never
    // consumes the client-only slot, and offline preparation returns its turn.
    return this.db.sql(`SELECT j.seq FROM jobs j JOIN selection_items i ON i.ticket=j.id
      WHERE j.finished IS NULL AND j.owner=? AND i.mask=? AND i.play=? AND i.profile=?
      AND j.state IN ('queued','waiting') AND j.requested IS NULL ORDER BY j.seq LIMIT 1`)
      .get(this.owner,mask,play,profile)?.seq??this.play.reserving({mask,play,profile},selection);
  }
  available(lane,selection){
    return !this.ahead(lane,selection);
  }
  allocate(control,positions,runs){
    if(!Array.isArray(runs)||!positions.length||positions.length>8||positions.length!==runs.length||
       runs.some(r=>!runId.test(r)||r===control.id))throw Error('Invalid selection run allocation.');
    this.db.transaction(()=>{
      // Even when cancelled during a directory allocation, retain the new
      // IDs for cleanup. A retired generation can never claim a ticket.
      if(this.#get(control.id).generation!==control.generation)throw Error('Controller superseded.');
      const insert=this.db.sql(`UPDATE selection_items SET run=? WHERE selection=? AND position=?
        AND run IS NULL AND ${unclaimed}`);
      for(const [i,pos] of positions.entries()){
        if(!insert.run(runs[i],control.id,pos).changes)throw Error('Run already allocated.');
      }
    });
  }
  reject(control,position,error){
    this.db.transaction(()=>{
      if(!this.active(control))return;
      // An exception after insertion cannot overwrite a lost acknowledgement.
      this.db.sql(`UPDATE selection_items SET issue=? WHERE selection=? AND position=? AND ${unclaimed}`)
        .run(summary(error),control.id,position);
      this.settle(control.id);
    });
  }
  // Called only inside the same transaction as jobs and job_runs.
  bind(item,ticket,request,parent,full){
    const {control,position,policy,profile}=item;
    const {kind,test,mask,playMask=0,args,casePlan,build}=request;
    if(!this.active(control)||kind!=='script'||!test||!build||casePlan?.keys?.length!==1)
      throw Error('Inactive selection or invalid atomic job.');
    const inserted=this.db.sql(`UPDATE selection_items SET ticket=? WHERE selection=? AND position=? AND mask=?
      AND play=? AND profile=? AND policy=? AND run=? AND after_id IS ? AND ${unclaimed}`)
      .run(ticket,control.id,position,mask,playMask,profile,policy,args[0],parent?.id??null);
    if(!inserted.changes)throw Error('Changed selection input, original finish or already issued test.');
    // Only an unchanged, unissued position can retry for capacity. The
    // containing transaction rolls this binding back on either error.
    if(full||!this.available({mask,play:playMask,profile}))throw busy();
    this.settle(control.id);
  }
  protect(run){
    if(!this.db.hasSelections)return;
    if(this.db.sql(`SELECT 1 FROM test_selections s WHERE s.id=? AND (s.closed IS NULL OR EXISTS(
      SELECT 1 FROM selection_items i JOIN jobs j ON j.id=i.ticket WHERE i.selection=s.id AND j.finished IS NULL))
      UNION ALL SELECT 1 FROM ${this.slots} i JOIN test_selections s ON s.id=i.selection
      WHERE i.run=? AND i.ticket IS NULL AND i.issue IS NULL AND s.closed IS NULL LIMIT 1`).get(run,run))
      throw Error('Run belongs to an active test selection.');
  }
  capture(id){
    if(!this.db.sql('SELECT 1 FROM selection_items WHERE ticket=? AND receipt IS NULL').get(id))return;
    const row=this.db.read(id);
    if(row.finished==null)return;
    const proof=JSON.stringify(receipt(this.db,row,this.scope));
    this.db.sql('UPDATE selection_items SET receipt=? WHERE ticket=?').run(proof,id);
    this.db.sql(`UPDATE selection_items SET receipt=? WHERE (selection,position) IN
      (SELECT selection,position FROM selection_play WHERE host=?)`).run(proof,id);
  }
  related(ticket){
    if(!this.db.hasSelections)return;
    const link=this.db.sql(`SELECT i.selection AS id,i.position FROM selection_items i JOIN test_selections s ON s.id=i.selection
      WHERE i.ticket=? AND s.owner=? AND s.binding=?`).get(ticket,this.owner,this.binding);
    return link&&{selection:link};
  }
  overview(){
    if(!this.db.hasSelections)return [];
    // Only live selections of this conversation, including those that have
    // not received their first ticket. No journals or result payloads.
    const groups=this.db.sql(`SELECT id,since,pid,closed,error,cancelled FROM test_selections
      WHERE owner=? AND binding=? AND (closed IS NULL OR id IN (
        SELECT i.selection FROM jobs j JOIN selection_items i ON i.ticket=j.id WHERE j.finished IS NULL))
      ORDER BY since`).all(this.owner,this.binding);
    const counts=this.db.sql(`SELECT count(*) AS total,count(i.ticket) AS issued,count(i.issue) AS rejected,
      count(DISTINCT j.id) AS active FROM ${this.slots} i LEFT JOIN jobs j ON j.id=i.ticket AND j.finished IS NULL
      WHERE i.selection=?`);
    return groups.map(group=>{
      const {total,issued,rejected,active}=counts.get(group.id);
      const rest=total-issued-rejected;
      return {id:group.id,total,issued,active,rejected,deferred:group.cancelled?0:rest,
        cancelled:group.cancelled?rest:0,paused:!group.closed&&!!this.#lost(group)};
    });
  }
  waitProbe(id,seal,positions){
    if(!positions.length)throw Error('Expected selection positions.');
    // Watch only selected live states. No per-case summaries, complete
    // receipts, disk scans or subprocesses on queue notifications.
    const selected=JSON.stringify(positions);
    const activity=this.db.sql(`SELECT count(*) AS total,count(j.id) AS active,
      count(*) FILTER (WHERE i.ticket IS NULL AND i.issue IS NULL) AS deferred,
      count(*) FILTER (WHERE j.state='review' OR j.requested IN ('entry-review','input-review')) AS review
      FROM ${this.slots} i LEFT JOIN jobs j ON j.id=i.ticket AND j.finished IS NULL
      WHERE i.selection=? AND i.position IN (SELECT value FROM json_each(?))`);
    const issued=this.db.sql(`SELECT DISTINCT j.id FROM ${this.slots} i JOIN jobs j ON j.id=i.ticket
      WHERE i.selection=? AND i.position IN (SELECT value FROM json_each(?)) AND j.finished IS NULL`);
    const probe=(sweep=false)=>{
      const group=this.#get(id,seal);
      const {total,active,deferred,review}=activity.get(id,selected);
      if(total!==positions.length)throw Error('Missing selection positions.');
      if(review)return 'review';
      if(deferred&&!group.closed){
        if(this.#lost(group))return 'paused';
      }else if(!active)return 'settled';
      // Only the timed wait loop checks processes. Notifications and
      // zero-time probes stay read-only, even under unrelated activity.
      if(sweep&&active){
        for(const {id:ticket} of issued.all(id,selected))this.db.reap(undefined,ticket);
        return probe();
      }
    };
    return probe;
  }
  // Legacy selections can still be inspected through a single snapshot.
  inspectTicket(id){
    return {...receipt(this.db,this.db.mine(id),this.scope),mine:true};
  }
  inspect(id,seal,positions){
    const group=this.#get(id,seal);
    const state=group.cancelled?'cancelled':group.closed?'issued':this.#lost(group)?'paused':'deferred';
    const rows=this.db.sql(`SELECT position,run,ticket,issue,receipt,mask,play,profile FROM ${this.slots}
      WHERE selection=? AND position IN (SELECT value FROM json_each(?)) ORDER BY position`)
      .all(id,JSON.stringify(positions));
    const lanes=new Map();
    return rows.map(({position,run,ticket,issue,receipt:stored,mask,play,profile})=>{
      let proof;
      if(ticket){
        if(stored)proof={...JSON.parse(stored),mine:true};
        else if(this.db.sql('SELECT 1 FROM jobs WHERE id=?').get(ticket))proof=this.inspectTicket(ticket);
      }
      const status=issue?'rejected':ticket?'unconfirmed':state;
      let waitingFor;
      if(status==='deferred'){
        const lane={mask,play,profile},key=JSON.stringify(lane);
        if(!lanes.has(key)){
          const seq=this.ahead(lane,id);
          lanes.set(key,seq?{queued:seq}:!this.db.selectionRoom(lane)?{capacity:true}:null);
        }
        waitingFor=lanes.get(key)??(run?{admission:true}:{allocation:true});
      }
      return {position,run,ticket,proof,status,waitingFor,editors:this.scope(mask),
        error:issue??(!ticket&&state==='paused'?group.error||'Selection controller stopped.':undefined)};
    });
  }
}
