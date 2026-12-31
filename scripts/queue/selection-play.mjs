// A Play session borrows a single unissued position at a time. A candidate
// never owns a ticket, never waits for I/O and never reserves an Editor.
// Keep the unique leader ticket and join its actual, ordered participants.
// Sessions are optional. Older, already sealed selections have no offers.
export const maxPlayCases=4;
export const playSchema=`
  CREATE TABLE IF NOT EXISTS selection_play(
    selection TEXT NOT NULL, position INTEGER NOT NULL, family TEXT NOT NULL,
    host TEXT, ordinal INTEGER, sealed INTEGER, PRIMARY KEY(selection,position),
    FOREIGN KEY(selection,position) REFERENCES selection_items(selection,position) ON DELETE CASCADE,
    UNIQUE(host,ordinal)
  );
  CREATE VIEW IF NOT EXISTS selection_slots AS
    SELECT i.selection,i.position,i.mask,i.play,i.profile,i.policy,i.after_id,i.run,i.issue,
      coalesce(i.ticket,p.host) AS ticket,i.receipt,p.family
    FROM selection_items i LEFT JOIN selection_play p USING(selection,position);`;

// The filtered view is for reads. Write through to the source table only
// if no child has adopted the position in the meantime.
export const unclaimed=`ticket IS NULL AND issue IS NULL AND NOT EXISTS(
  SELECT 1 FROM selection_play p WHERE p.selection=selection_items.selection
    AND p.position=selection_items.position AND p.host IS NOT NULL)`;

export class SelectionPlay {
  constructor(groups){
    this.groups=groups;
    this.db=groups.db;
  }
  register(id,items){
    const requested=[];
    for(const [position,{session,play}] of items.entries()){
      if(session===undefined)continue;
      if(!play||typeof session!=='string'||!(/^[a-z][a-z0-9-]{0,31}$/).test(session))
        throw Error('Invalid shared Play environment.');
      requested.push([position,session]);
    }
    if(requested.length)this.db.sql(`INSERT INTO selection_play(selection,position,family)
      SELECT ?,value->>0,value->>1 FROM json_each(?)`).run(id,JSON.stringify(requested));
  }
  // Inspect only the next position in the same allocation lane, never
  // skip a mutator to find a later reader. Leave a different lane alone.
  #next(lead){
    const {selection,mask,play,profile}=lead;
    const prior=this.db.sql('SELECT position,ordinal FROM selection_play WHERE host=? ORDER BY ordinal DESC LIMIT 1')
      .get(lead.ticket);
    const ordinal=(prior?.ordinal??0)+1;
    if(ordinal>=maxPlayCases)return;
    // Seek from the actual last admission. Filtering out issued rows
    // here would skip a different case and sort the entire backlog.
    const next=this.db.sql(`SELECT i.position,i.run,i.policy,p.family,i.ticket,i.issue,i.after_id,p.host
      FROM selection_items i LEFT JOIN selection_play p USING(selection,position)
      WHERE i.selection=? AND i.mask=? AND i.play=? AND i.profile=? AND i.position>?
      ORDER BY i.position LIMIT 1`).get(selection,mask,play,profile,prior?.position??lead.position);
    if(!next?.run||next.family!==lead.family||next.ticket||next.host||next.issue!==null||next.after_id)return;
    const {position,run,policy,family}=next;
    return {position,run,policy,family,selection,seal:lead.seal,ordinal};
  }
  #leader(ticket){
    const {owner,binding}=this.groups;
    return this.db.sql(`SELECT i.selection,i.position,i.ticket,i.mask,i.play,i.profile,p.family,s.seal
      FROM selection_items i JOIN selection_play p USING(selection,position)
      JOIN test_selections s ON s.id=i.selection
      WHERE i.ticket=? AND p.sealed IS NULL AND i.after_id IS NULL AND s.owner=? AND s.binding=?
        AND s.closed IS NULL AND s.error IS NULL`).get(ticket,owner,binding);
  }
  // The producer need not start a second worker when the currently
  // running script can take the next position. A yield wakes it immediately.
  reserving({mask,play,profile},selection){
    if(!selection||!play||!this.db.hasSelectionPlay)return;
    const live=this.db.sql(`SELECT j.id,j.seq FROM jobs j JOIN selection_items i ON i.ticket=j.id
      WHERE j.finished IS NULL AND j.owner=? AND i.selection=? AND i.mask=? AND i.play=? AND i.profile=?
        AND j.state IN ('checking','running') ORDER BY j.seq DESC LIMIT 1`)
      .get(this.groups.owner,selection,mask,play,profile);
    const lead=live&&this.#leader(live.id);
    if(lead&&this.#next(lead)&&!this.db.playDemand(live.id))return live.seq;
  }
  #runner(ticket,token){
    const db=this.db,row=db.mine(ticket);
    if(row.kind!=='script'||row.child!==process.pid||row.requested||!db.owns(ticket,token,row.mask)||
        db.testReport(ticket)?.scriptExitCode!==null)
      throw Error('Only the active test runner can extend a settled Play session.');
    return row;
  }
  peek(ticket,token){
    this.#runner(ticket,token);
    const lead=this.#leader(ticket);
    if(lead&&!this.db.playDemand(ticket))return this.#next(lead);
  }
  release(ticket,token){
    this.#runner(ticket,token);
    this.db.sql(`UPDATE selection_play SET sealed=1 WHERE (selection,position) IN
      (SELECT selection,position FROM selection_items WHERE ticket=?) AND sealed IS NULL`).run(ticket);
  }
  take(ticket,token,expected,spec,policy){
    // All inventory, policy and script checks have completed off the lock.
    // A competing request arriving during them wins this boundary.
    const db=this.db;
    return db.transaction(()=>{
      const next=this.peek(ticket,token);
      if(!next||!['selection','seal','position','run','ordinal','family'].every(k=>expected[k]===next[k]))return false;
      const row=db.read(ticket),entry=db.testEntry(ticket),plan=entry?.casePlan;
      const {mask,play,profile,policy:stamp,session}=policy;
      const head=this.#leader(ticket),key=spec.casePlan?.keys?.[0];
      if(!head||mask!==head.mask||play!==head.play||profile!==head.profile||mask!==row.mask||
         stamp!==next.policy||session!==next.family||next.run!==spec.args[0]||spec.casePlan?.entry!==plan?.entry||
         spec.casePlan?.keys?.length!==1||plan?.keys?.length!==next.ordinal||plan.keys.includes(key))
        throw Error('Play candidate no longer matches its registered case or environment.');
      const cases=db.sql('SELECT name,passed FROM test_cases WHERE id=? ORDER BY rowid').all(ticket);
      if(cases.length!==next.ordinal||cases.some((c,i)=>c.name!==plan.keys[i]||c.passed!==1))
        throw Error('All previous operations must have succeeded before extending Play.');
      const run=db.sql('SELECT run FROM selection_items WHERE ticket=?').get(ticket).run;
      const sessionCases=entry.sessionCases??[{key:plan.keys[0],run}];
      if(sessionCases.length!==next.ordinal)throw Error('Incomplete Play admission history.');
      sessionCases.push({key,run:next.run});
      const saved=db.sql(`UPDATE selection_play SET host=?,ordinal=? WHERE selection=? AND position=?
        AND host IS NULL AND sealed IS NULL`).run(ticket,next.ordinal,next.selection,next.position);
      if(!saved.changes)throw Error('Concurrent Play admission.');
      db.sql('INSERT INTO job_runs(id,run) VALUES(?,?)').run(ticket,next.run);
      plan.keys.push(key);
      Object.assign(plan.cases,spec.casePlan.cases);
      db.sql(`UPDATE test_entries SET context=json_set(context,'$.casePlan',json(?),'$.sessionCases',json(?))
        WHERE id=?`).run(JSON.stringify(plan),JSON.stringify(sessionCases),ticket);
      this.groups.settle(next.selection);
      return true;
    });
  }
}


// A mixed ticket can establish a per-case pass only if every admitted
// position and every recorded verdict matches the runner's terminal line.
// The worker also requires stable inputs, successful restoration and no
// independent diagnostic or lifecycle failure.
export function sessionSummary(members,cases,outcome){
  if(!Array.isArray(members)||members.length<2||members.length>maxPlayCases||
     !Array.isArray(cases)||cases.length!==members.length||
     new Set(members.map(m=>m.run)).size!==members.length||
     new Set(members.map(m=>m.key)).size!==members.length)return false;
  let doc;
  try{doc=JSON.parse(outcome.output.trimEnd().split('\n').at(-1));}catch{return false;}
  const failed=cases.filter(c=>!c.passed).map(c=>c.key);
  return doc?.id===members[0].run&&doc.passed===!failed.length&&outcome.code===(failed.length?1:0)&&
    !doc.interrupted&&!doc.remaining?.length&&Array.isArray(doc.planned)&&Array.isArray(doc.reports)&&
    Array.isArray(doc.retry)&&doc.retry.length===failed.length&&failed.every((k,i)=>doc.retry[i]===k)&&
    doc.planned.length===members.length&&doc.reports.length===members.length&&members.every(({run,key},i)=>
      doc.planned[i]===key&&doc.reports[i]?.run===run&&doc.reports[i].key===key&&!doc.reports[i].interrupted&&
      doc.reports[i].passed===cases[i].passed&&cases[i].key===key);
}
