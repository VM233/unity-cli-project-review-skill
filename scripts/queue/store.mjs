// One store per checkout. No Editor call or child process happens inside a transaction.
import {createHash,randomUUID} from 'node:crypto';
import {mkdirSync,lstatSync} from 'node:fs';
import path from 'node:path';
import {observeUnityDispatch,UnityCliError} from '../unity-cli-client.mjs';
import {availableBytes,MiB,offlineGrant} from './compile-budget.mjs';

export const digest=text=>createHash('sha256').update(text).digest('hex');
export const terminal=state=>['succeeded','failed','cancelled','stale'].includes(state);
export const owner=digest(process.env.CODEX_THREAD_ID||'local-terminal').slice(0,16);
export const alive=pid=>{
  if(!pid)return false;
  try{process.kill(pid,0);return true;}
  catch(e){if(e.code==='ESRCH')return false;throw e;}
};

export function createStore(directory,allMask){
  function databasePath(){
    const folder=directory;
    mkdirSync(folder,{recursive:true});
    const file=path.join(folder,'EditorQueue.sqlite');
    if(lstatSync(folder).isSymbolicLink())throw Error('Queue folder must be local.');
    for(const suffix of ['','-journal','-wal','-shm']){
      const info=lstatSync(file+suffix,{throwIfNoEntry:false});
      if(info&&(!info.isFile()||info.nlink!==1))throw Error('Unsafe queue database path.');
    }
    return file;
  }

  const fields='seq,id,owner,kind,mask,state,reason,created,started,finished,pid,child,code,requested,version';
  const maxActive=16,history=64;
  class Queue {
    constructor(file=databasePath()){
      const {DatabaseSync}=process.getBuiltinModule('node:sqlite');
      this.db=new DatabaseSync(file,{timeout:5000});
      this.db.exec(`
        PRAGMA busy_timeout=5000;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS jobs(
          seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,
          owner TEXT NOT NULL,kind TEXT NOT NULL,mask INTEGER NOT NULL,proof TEXT NOT NULL,
          state TEXT NOT NULL,reason TEXT NOT NULL DEFAULT '',created INTEGER NOT NULL,
          started INTEGER,finished INTEGER,pid INTEGER,child INTEGER,code INTEGER,
          requested TEXT,version TEXT,output TEXT,errors TEXT
        );
        CREATE TABLE IF NOT EXISTS job_runs(
          id TEXT REFERENCES jobs(id) ON DELETE CASCADE,run TEXT NOT NULL,PRIMARY KEY(id,run)
        );
        CREATE TABLE IF NOT EXISTS refresh_windows(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
          loaded TEXT, pending INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS editor_compilers(
          id TEXT REFERENCES jobs(id) ON DELETE CASCADE,side TEXT NOT NULL,
          phase TEXT NOT NULL,pid INTEGER,started INTEGER,finished INTEGER,reason TEXT NOT NULL,
          PRIMARY KEY(id,side)
        );
        CREATE TABLE IF NOT EXISTS compiler_times(
          id TEXT NOT NULL,side TEXT NOT NULL,timing TEXT,previous TEXT,PRIMARY KEY(id,side),
          FOREIGN KEY(id,side) REFERENCES editor_compilers(id,side) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS listener_handoffs(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
          side TEXT NOT NULL,editor_pid INTEGER NOT NULL,scene TEXT NOT NULL,stage TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS listener_receipts(
          id TEXT REFERENCES listener_handoffs(id) ON DELETE CASCADE,
          action TEXT NOT NULL,polling TEXT NOT NULL,PRIMARY KEY(id,action)
        );
        CREATE TABLE IF NOT EXISTS listener_origins(
          side TEXT PRIMARY KEY,id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
          editor_pid INTEGER NOT NULL,scene TEXT NOT NULL,observed INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS offline_starts(
          second INTEGER PRIMARY KEY,bytes INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS test_reports(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
          script_code INTEGER,evidence TEXT,plan TEXT,released INTEGER
        )`);
      this.queries=new Map();
    }
    sql(query){
      if(!this.queries.has(query))this.queries.set(query,this.db.prepare(query));
      return this.queries.get(query);
    }
    close(){this.queries.clear();this.db.close();}
    transaction(fn){
      this.db.exec('BEGIN IMMEDIATE');
      try{const result=fn();this.db.exec('COMMIT');return result;}
      catch(error){this.db.exec('ROLLBACK');throw error;}
    }
    list(){
      return this.sql(`SELECT ${fields} FROM jobs ORDER BY seq`).all();
    }
    read(id){
      const row=this.sql(`SELECT ${fields} FROM jobs WHERE id=?`).get(id);
      if(!row)throw Error('Unknown or expired ticket '+id);
      return row;
    }
    mine(id,who=owner){
      const row=this.read(id);
      if(row.owner!==who)throw Error('This ticket belongs to another conversation.');
      return row;
    }
    result(id,who=owner){
      this.mine(id,who);
      return this.sql('SELECT output,errors FROM jobs WHERE id=? AND owner=?').get(id,who);
    }
    create({kind,mask,version,token,who=owner,args=[]}){
      if(!Number.isInteger(mask)||mask<=0||(mask&allMask)!==mask)throw Error('Unknown Editor scope.');
      const runs=new Set(JSON.stringify(args).toLowerCase().match(/run-[0-9a-f]{32}/g)??[]);
      if(runs.size>32)throw Error('At most 32 run directories per ticket.');
      const id=randomUUID();
      return this.transaction(()=>{
        const active=this.sql('SELECT owner,mask,kind FROM jobs WHERE finished IS NULL').all();
        if(active.length>=maxActive)throw Error('Queue is full. Inspect status before submitting again.');
        if(active.some(job=>job.owner===who&&['edit','migration','write'].includes(job.kind)&&(job.mask&mask)))
          throw Error('Finish your existing edit batch before starting another job.');
        if(kind==='write'&&this.writeBlocker(mask))return null;
        const now=Date.now();
        this.sql(`INSERT INTO jobs(id,owner,kind,mask,proof,state,created,version)
          VALUES(?,?,?,?,?,?,?,?)`)
          .run(id,who,kind,mask,digest(token),kind==='write'?'held':'queued',now,version);
        if(kind==='write')this.sql('UPDATE jobs SET started=? WHERE id=?').run(now,id);
        for(const run of runs)this.sql('INSERT INTO job_runs(id,run) VALUES(?,?)').run(id,run);
        return id;
      });
    }
    checkCleanup(run){
      if(!/^run-[0-9a-f]{32}$/i.test(run))throw Error('Expected a verification run identifier.');
      const row=this.sql(`SELECT j.id FROM jobs j JOIN job_runs r ON j.id=r.id
        WHERE j.finished IS NULL AND r.run=? LIMIT 1`).get(run.toLowerCase());
      if(row)throw Error('Run is still referenced by Editor ticket '+row.id);
    }
    register(id,token){
      return this.sql("UPDATE jobs SET pid=? WHERE id=? AND proof=? AND state='queued' AND pid IS NULL")
        .run(process.pid,id,digest(token)).changes===1;
    }
    owns(id,token,required){
      const row=this.sql('SELECT state,mask,owner,pid FROM jobs WHERE id=? AND proof=?').get(id,digest(token));
      return !!row&&row.owner===owner&&row.state==='running'&&(row.mask&required)===required&&alive(row.pid);
    }
    blocker(row){
      if(row.kind==='write')return null;
      if((row.state==='checking'&&this.window(row.id))||(row.kind==='migration'&&row.state==='finishing'))return this.writer(row.mask);
      if(!['queued','waiting'].includes(row.state))return null;
      // A blocked multi-Editor request must not reserve the unused side.
      // Inspect at most the active set, never history or result payloads.
      const active=this.sql(`SELECT j.seq,j.id,j.kind,j.state,j.mask,j.owner,j.reason,w.id AS sealed
        FROM jobs j LEFT JOIN refresh_windows w ON w.id=j.id WHERE j.finished IS NULL ORDER BY j.seq`).all();
      const occupied=active.filter(p=>p.kind!=='write'&&!['queued','waiting'].includes(p.state));
      const busy=mask=>occupied.find(p=>p.mask&mask);
      const writing=mask=>active.find(p=>p.kind==='write'&&(p.mask&mask));
      const owner=busy(row.mask);
      if(owner)return owner;
      if(row.state==='waiting'&&this.window(row.id)&&writing(row.mask))return writing(row.mask);
      return active.find(p=>p.seq<row.seq&&p.kind!=='write'&&(p.mask&row.mask)&&
        (p.state==='queued'||p.state==='waiting'&&p.sealed&&!writing(p.mask))&&!busy(p.mask));
    }
    writer(mask){
      return this.sql(`SELECT id,seq,kind,state,owner FROM jobs WHERE kind='write' AND finished IS NULL
        AND (mask & ?)<>0 ORDER BY seq LIMIT 1`).get(mask);
    }
    editAhead(mask){
      return this.sql(`SELECT id,kind,state FROM jobs WHERE kind IN ('edit','write','migration','patch')
        AND finished IS NULL AND (mask & ?)<>0 ORDER BY seq LIMIT 1`).get(mask);
    }
    writeBlocker(mask){
      return this.sql(`SELECT j.id,j.state,j.owner FROM jobs j LEFT JOIN refresh_windows w ON j.id=w.id
        WHERE j.finished IS NULL AND (j.mask & ?)<>0 AND j.kind NOT IN ('write','probe') AND
        (j.state IN ('ready','finishing','review') OR (j.state='held' AND j.kind<>'migration') OR (j.state='checking' AND w.id IS NOT NULL)
        OR (j.state='waiting' AND w.id IS NOT NULL AND EXISTS(SELECT 1 FROM jobs source
          WHERE source.kind='write' AND source.finished IS NULL AND (source.mask & j.mask & ?)<>0))
        OR j.state='running') ORDER BY j.seq LIMIT 1`).get(mask,mask);
    }
    window(id){
      return this.sql('SELECT loaded,pending FROM refresh_windows WHERE id=?').get(id);
    }
    sharedMask(){
      let mask=0;
      for(const row of this.sql(`SELECT j.mask FROM jobs j JOIN refresh_windows w ON w.id=j.id
        WHERE j.kind='migration' AND j.state='held' AND w.loaded IS NOT NULL`).all())mask|=row.mask;
      return mask;
    }
    seal(id,token){
      // Once the Editor is ready, close admission to new disk writers. Any earlier
      // writer can still finish independently, without waiting on the Editor.
      return this.sql(`INSERT INTO refresh_windows(id)
        SELECT id FROM jobs WHERE id=? AND proof=? AND state='checking' AND pid=?`)
        .run(id,digest(token),process.pid).changes===1;
    }
    unseal(id){
      this.sql('DELETE FROM refresh_windows WHERE id=? AND loaded IS NULL').run(id);
    }
    publish(id,token,loaded){
      if(!this.sql(`UPDATE refresh_windows SET loaded=? WHERE id=? AND loaded IS NULL
        AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND (state='running' OR (kind='migration' AND state='held')) AND proof=? AND pid=?)`)
        .run(loaded,id,id,digest(token),process.pid).changes)throw Error('Lost test ownership before publishing Editor inputs.');
    }
    releaseWrite(id,who=owner){
      const row=this.mine(id,who);
      if(row.kind!=='write'||!this.complete(id,'succeeded',{code:0},['held']))
        throw Error('Only an open source batch can be released.');
      return row.mask;
    }
    recoverLateWrite(id,who,interruptedAt){
      const row=this.mine(id,who);
      // Only the last command of an interrupted turn, granted AFTER that
      // turn ended, can be proved unused by its timestamp. Allow for rounding.
      if(row.kind!=='write'||row.state!=='held'||row.pid||row.child||row.requested||
         !Number.isSafeInteger(interruptedAt)||interruptedAt<=0||
         (interruptedAt+1)*1000>=row.created||row.started!==row.created||row.created>Date.now())
        throw Error('Expected a verified, unclaimed late source batch. Keep all other tickets intact.');
      if(!this.complete(id,'cancelled',{reason:'Verified interrupted writer before acquisition at '+interruptedAt+'s. Reacquire before editing.',code:130},['held']))
        throw Error('Source batch already changed.');
    }
    park(id,token,reason){
      // No Editor command has been dispatched. Release both roles while one
      // is externally busy. A later owner must finish before this can resume.
      return this.sql(`UPDATE jobs SET state='waiting',reason=? WHERE id=? AND proof=? AND pid=?
        AND state='checking'`).run(reason,id,digest(token),process.pid).changes===1;
    }
    claim(id,token){
      // FIFO among eligible jobs. A younger job may already own the Editor
      // when an older parked ticket wakes up. Never preempt that owner.
      return this.transaction(()=>{
        const row=this.read(id);
        if(!['queued','waiting'].includes(row.state)||this.blocker(row))return false;
        return this.sql(`UPDATE jobs SET state='checking' WHERE id=? AND proof=? AND pid=?
          AND state IN ('queued','waiting')`).run(id,digest(token),process.pid).changes===1;
      });
    }
    note(id,reason){
      this.sql("UPDATE jobs SET reason=? WHERE id=? AND state IN ('checking','running','finishing') AND reason<>?").run(reason,id,reason);
    }
    offer(id,token,expires){
      return this.sql(`UPDATE jobs SET state='ready',requested=?,reason='Use take before expiry. Do not write yet.'
        WHERE id=? AND proof=? AND pid=? AND state='checking' AND kind IN ('migration','edit')`)
        .run(String(expires),id,digest(token),process.pid).changes===1;
    }
    take(id,who=owner){
      if(!this.sql(`UPDATE jobs SET state='checking',requested=NULL,reason='' WHERE id=? AND owner=?
          AND state='ready' AND CAST(requested AS INTEGER)>?`).run(id,who,Date.now()).changes)
        throw Error('A current ready ticket from this conversation is required.');
    }
    start(id,token,version){
      return this.sql(`UPDATE jobs SET state=CASE WHEN kind IN ('edit','migration') THEN 'held' ELSE 'running' END,
        started=?,reason='',version=? WHERE id=? AND proof=? AND pid=? AND state='checking'`)
        .run(Date.now(),version,id,digest(token),process.pid).changes===1;
    }
    listener(id){
      return this.sql('SELECT side,editor_pid AS editorPid,scene,stage FROM listener_handoffs WHERE id=?').get(id);
    }
    listenerOrigin(s){
      // A PID and scene identify an Editor, not an uninterrupted Play session.
      // Invalidate on observed exits. Never use history as proof of idleness.
      const old=this.sql(`SELECT j.seq,j.id,j.owner,o.editor_pid AS pid,o.scene,o.observed
        FROM listener_origins o JOIN jobs j ON o.id=j.id WHERE o.side=?`).get(s.side);
      if(!old||s.pending)return;
      if(s.closed||s.pid!==old.pid||s.stable&&(!s.playing||s.scene!==old.scene)){
        this.sql('DELETE FROM listener_origins WHERE side=? AND id=?').run(s.side,old.id);
      }else if(s.idleHost===true&&s.playing&&s.stable&&s.scene===old.scene)return old;
    }
    rememberListener(id,token,s){
      if(!s.playing||!s.stable||s.idleHost!==true||!Number.isInteger(s.pid)||!s.scene)return;
      this.sql(`INSERT INTO listener_origins(side,id,editor_pid,scene,observed)
        SELECT ?,id,?,?,? FROM jobs WHERE id=? AND proof=? AND pid=? AND state='running'
        AND kind IN ('open','migration') AND requested IS NULL
        ON CONFLICT(side) DO UPDATE SET id=excluded.id,editor_pid=excluded.editor_pid,
          scene=excluded.scene,observed=excluded.observed`)
        .run(s.side,s.pid,s.scene,Date.now(),id,digest(token),process.pid);
    }
    listenerReceipt(id,token,action,polling){
      // Keep the complete private poll route with the ticket, never in status,
      // logs or stdout. Bounded by two native jobs and normal history expiry.
      const data=JSON.stringify(polling);
      if(data.length>65536||!this.sql(`INSERT INTO listener_receipts(id,action,polling)
          SELECT id,?,? FROM jobs WHERE id=? AND proof=? AND pid=? AND kind='migration'
          AND state='running' AND requested='native'`).run(action,data,id,digest(token),process.pid).changes)
        throw Error('Cannot preserve the listener receipt.');
    }
    beginListener(id,token,host){
      return this.transaction(()=>{
        const changed=this.sql(`UPDATE jobs SET state='running',started=?,reason='Stopping verified idle listener'
          WHERE id=? AND proof=? AND pid=? AND mask=3 AND kind='migration' AND state='checking'
          AND requested IS NULL AND EXISTS(SELECT 1 FROM refresh_windows WHERE id=jobs.id)`)
          .run(Date.now(),id,digest(token),process.pid).changes;
        if(!changed)return false;
        this.sql('INSERT INTO listener_handoffs VALUES(?,?,?,?,?)').run(id,host.side,host.pid,host.scene,'stopping');
        return true;
      });
    }
    listenerStep(id,token,stage){
      const from={stopped:['stopping'],checking_restore:['stopped'],restoring:['checking_restore','stopped'],
        restored:['restoring','checking_restore','stopped']}[stage];
      this.transaction(()=>{
        const row=this.read(id);
        const final=stage==='checking_restore';
        if(!from?.includes(this.listener(id)?.stage)||row.state!==(final?'finishing':'running')||
           row.requested!==(final?'final':null)||row.child||row.pid!==process.pid||!this.sql(
          "UPDATE jobs SET state='running',requested=NULL,reason=? WHERE id=? AND proof=?")
          .run('Listener '+stage,id,digest(token)).changes)throw Error('Listener transition is not owned or still pending.');
        this.sql('UPDATE listener_handoffs SET stage=? WHERE id=?').run(stage,id);
      });
    }
    admitMigration(id,token,loaded){
      this.transaction(()=>{
        if(this.listener(id)?.stage!=='stopped'||!this.sql(`UPDATE jobs SET state='held',reason=''
            WHERE id=? AND kind='migration' AND state='running' AND proof=? AND pid=?
            AND child IS NULL AND requested IS NULL`).run(id,digest(token),process.pid).changes)
          throw Error('Cannot grant migration before the listener is settled.');
        this.publish(id,token,loaded);
      });
    }
    child(id,pid,progress){
      if(!progress){
        this.sql("UPDATE jobs SET child=? WHERE id=? AND state IN ('running','finishing')").run(pid,id);
        return;
      }
      this.transaction(()=>this.compilerProgress(id,pid,progress));
    }
    compilerProgress(id,pid,{side,phase,reason='',timing}){
      const now=Date.now(),done=['succeeded','failed','uncertain','skipped'].includes(phase);
      // NULL explicitly retires a drained process. A lost worker never makes
      // that transition, so recovery still checks every outstanding PID.
      const result=this.sql(`INSERT INTO editor_compilers(id,side,phase,pid,started,finished,reason)
        SELECT id,?,?,?,?,?,? FROM jobs WHERE id=? AND pid=? AND state IN ('running','finishing')
        ON CONFLICT(id,side) DO UPDATE SET phase=excluded.phase,pid=excluded.pid,
          started=CASE WHEN excluded.phase IN ('waiting','preparing') THEN excluded.started ELSE started END,
          finished=CASE WHEN excluded.finished IS NULL THEN NULL ELSE COALESCE(finished,excluded.finished) END,
          reason=excluded.reason`)
        .run(side,phase,pid,phase==='waiting'?null:now,done?now:null,reason.slice(0,320),id,process.pid);
      if(!result.changes)throw Error('Lost Editor ownership during compilation.');
      if(timing||phase==='waiting'||phase==='preparing'){
        this.sql(`INSERT INTO compiler_times(id,side,timing) VALUES(?,?,?)
          ON CONFLICT(id,side) DO UPDATE SET previous=CASE WHEN excluded.timing IS NULL
            THEN COALESCE(timing,previous) ELSE previous END,timing=excluded.timing`)
          .run(id,side,timing?JSON.stringify(timing):null);
      }
    }
    compilers(id){
      const rows=this.sql(`SELECT c.side,c.phase,c.pid,c.started AS startedAt,c.finished AS finishedAt,
        c.reason,t.timing,t.previous,j.state FROM editor_compilers c JOIN jobs j ON j.id=c.id
        LEFT JOIN compiler_times t ON t.id=c.id AND t.side=c.side
        WHERE c.id=? ORDER BY c.side`).all(id);
      return rows.map(({timing,previous,state,...row})=>{
        if(previous)row.previousTiming=JSON.parse(previous);
        if(timing){
          row.timing=JSON.parse(timing);
          if(row.timing.step&&['running','finishing'].includes(state))
            row.timing.stepElapsedMs=Math.max(0,Date.now()-row.timing.stepSince);
        }else if(['succeeded','failed','skipped'].includes(row.phase)||row.phase==='confirming'&&!alive(row.pid)){
          // Older workers retained the departed recompile PID here.
          row.pid=null;
        }
        return row;
      });
    }
    pendingBytes(now=Date.now()){
      return this.sql('SELECT COALESCE(SUM(bytes),0) AS bytes FROM offline_starts WHERE second BETWEEN ? AND ?')
        .get(Math.floor(now/1000)-5,Math.floor(now/1000)).bytes;
    }
    admitOffline(active,remaining,workerMiB,free=availableBytes()){
      return this.transaction(()=>{
        const now=Date.now(),second=Math.floor(now/1000);
        const busy=!!this.sql(`SELECT 1 FROM editor_compilers c JOIN jobs j ON j.id=c.id
          WHERE j.finished IS NULL AND c.phase IN ('preparing','waiting','compiling','confirming') LIMIT 1`).get();
        const decision=offlineGrant(active,remaining,workerMiB,free-this.pendingBytes(now),busy);
        if(decision.grant){
          this.sql('DELETE FROM offline_starts WHERE second NOT BETWEEN ? AND ?').run(second-5,second);
          this.sql(`INSERT INTO offline_starts(second,bytes) VALUES(?,?)
            ON CONFLICT(second) DO UPDATE SET bytes=bytes+excluded.bytes`).run(second,decision.grant*workerMiB*MiB);
        }
        return decision;
      });
    }
    hasLiveProcess(row,isAlive=alive){
      return [row.pid,row.child,...this.compilers(row.id).map(c=>c.pid)].some(pid=>pid&&isAlive(pid));
    }
    armTest(id,token,plan){
      const result=this.sql(`INSERT INTO test_reports(id,plan)
        SELECT id,? FROM jobs WHERE id=? AND proof=? AND pid=? AND state='running'`)
        .run(plan?JSON.stringify(plan):null,id,digest(token),process.pid);
      if(!result.changes)throw Error('Lost test before dispatch.');
    }
    testReport(id,internal=false){
      const row=this.sql('SELECT script_code,evidence,plan,released FROM test_reports WHERE id=?').get(id);
      if(!row)return {};
      const plan=row.plan&&JSON.parse(row.plan);
      return {scriptExitCode:row.script_code,evidence:row.evidence?JSON.parse(row.evidence):[],
        releasedEditor:row.released?plan.side:undefined,releasedAt:row.released??undefined,
        ...(internal?{plan}:{})};
    }
    recordTest(id,code,evidence){
      this.sql('UPDATE test_reports SET script_code=?,evidence=COALESCE(?,evidence) WHERE id=?')
        .run(code,evidence?JSON.stringify(evidence):null,id);
    }
    reserveRelease(id,token,side){
      return this.transaction(()=>{
        const {plan,releasedAt}=this.testReport(id,true);
        if(!plan||plan.side!==side||releasedAt||!this.owns(id,token,3))
          throw Error('This paired test has no remaining release for that Editor.');
        const result=this.sql(`UPDATE jobs SET requested='releasing' WHERE id=? AND proof=? AND child=?
          AND state='running' AND mask=3 AND requested IS NULL AND kind='script'
          AND EXISTS (SELECT 1 FROM refresh_windows WHERE id=? AND pending=0 AND loaded IS NOT NULL)`)
          .run(id,digest(token),process.pid,id);
        if(!result.changes)throw Error('Release requires the original script, a stable version and no native job.');
        return plan;
      });
    }
    abortRelease(id,token,drift){
      this.transaction(()=>{
        const row=this.sql(`UPDATE jobs SET requested=NULL WHERE id=? AND proof=? AND child=?
          AND state='running' AND requested='releasing'`).run(id,digest(token),process.pid);
        if(row.changes&&drift)this.sql('UPDATE refresh_windows SET pending=2 WHERE id=?').run(id);
      });
    }
    releaseSide(id,token,evidence){
      return this.transaction(()=>{
        const {plan,releasedAt}=this.testReport(id,true);
        if(!plan||releasedAt||!this.owns(id,token,3))throw Error('Lost paired test during release.');
        const {mask,version,loaded,assemblies}=plan.keep;
        const result=this.sql(`UPDATE jobs SET mask=?,version=?,requested=NULL WHERE id=? AND proof=? AND child=?
          AND state='running' AND mask=3 AND requested='releasing'`).run(mask,version,id,digest(token),process.pid);
        if(!result.changes)throw Error('Release no longer owned by this script.');
        this.sql('UPDATE test_reports SET released=?,evidence=? WHERE id=?').run(Date.now(),JSON.stringify(evidence),id);
        this.sql('UPDATE refresh_windows SET loaded=? WHERE id=?').run(loaded+'@'+assemblies,id);
      });
    }
    native(id,token,begin){
      // A previously spawned helper cannot keep submitting jobs after its
      // inherited paired guard has been retired. Polls remain protected.
      const required=begin&&process.env.UNITY_QUEUE_TEST_INPUTS?
        JSON.parse(process.env.UNITY_QUEUE_TEST_INPUTS).mask??0:0;
      const changed=this.sql(`UPDATE jobs SET requested=? WHERE id=? AND proof=? AND owner=?
        AND state='running' AND requested IS ? AND (mask & ?)=?`)
        .run(begin?'native':null,id,digest(token),owner,begin?null:'native',required,required);
      if(!changed.changes)throw Error('Native job ownership is missing or a previous operation is still unresolved.');
    }
    requestMigration(id,stage,who=owner){
      if(!['checkpoint','final'].includes(stage))throw Error('Invalid migration stage.');
      if(!this.sql(`UPDATE jobs SET state='finishing',code=NULL,reason='',requested=?
          WHERE id=? AND owner=? AND kind='migration' AND state='held'`).run(stage,id,who).changes)
        throw Error('Only an open migration batch can request compilation.');
    }
    resumeMigration(id,token,{code,output,reason}){
      if(!this.sql(`UPDATE jobs SET state='held',requested=NULL,child=NULL,code=?,output=?,reason=?
          WHERE id=? AND proof=? AND pid=? AND kind='migration' AND state='finishing'`)
        .run(code,output.slice(-65536),reason.slice(0,1200),id,digest(token),process.pid).changes)
        throw Error('Lost migration ticket.');
    }
    finishEdit(id,compile,who=owner){
      this.mine(id,who);
      if(!this.sql(`UPDATE jobs SET requested=?,state='finishing'
          WHERE id=? AND state='held' AND kind='edit' AND owner=?`).run(compile?'compile':'release',id,who).changes)
        throw Error('Only an acquired edit ticket can be finished.');
    }
    cancel(id,who=owner){
      this.mine(id,who);
      if(!this.complete(id,'cancelled',{reason:'Cancelled before execution.',code:130},['queued','waiting','checking','ready']))
        throw Error('Cancellation is only safe before dispatch. A running job retains ownership through cleanup.');
    }
    complete(id,state,{reason='',code=1,output='',errors='',pending=false}={},from=['running','finishing']){
      if(!terminal(state)&&state!=='review')throw Error('Invalid outcome.');
      return this.transaction(()=>{
        const current=this.read(id);
        if(!from.includes(current.state))return false;
        if(pending)this.sql('UPDATE refresh_windows SET pending=1 WHERE id=?').run(id);
        this.sql(`UPDATE jobs SET state=?,reason=?,code=?,finished=?,output=?,errors=? WHERE id=?`)
          .run(state,reason.slice(0,1200),code,terminal(state)?Date.now():null,output.slice(-65536),errors.slice(-32768),id);
        this.sql('DELETE FROM jobs WHERE seq IN (SELECT seq FROM jobs WHERE finished IS NOT NULL ORDER BY finished DESC,seq DESC LIMIT -1 OFFSET ?)')
          .run(history);
        return true;
      });
    }
    reap(isAlive=alive){
      // Never infer release from elapsed time. Death before dispatch cannot
      // produce a side effect. After dispatch the operator must verify recovery.
      for(const row of this.list()){
        if(row.finished||row.state==='review')continue;
        if(row.state==='ready'&&Number(row.requested)<=Date.now()){
          this.complete(row.id,'cancelled',{reason:'Unclaimed edit offer expired.',code:130},['ready']);
          continue;
        }
        if(row.kind==='write'){
          if(Date.now()-row.created>=1800000)
            this.complete(row.id,'review',{reason:'Open source batch timed out. Check its writer before refreshing.'},['held']);
          continue;
        }
        if(row.pid?isAlive(row.pid):Date.now()-row.created<30000)continue;
        const dispatched=!!row.started;
        this.complete(row.id,dispatched?'review':'failed',
          {reason:dispatched?'Worker lost during execution. Verify the original job and both Editors.':'Worker lost before execution.'},
          [row.state]);
      }
    }
  }

  // Mark the ticket *before* submission. Even a killed subprocess or a wrapper
  // that swallows a polling error cannot release the Editor for a new compile.
  async function nativeJob(action,store,id=process.env.UNITY_QUEUE_TICKET,token=process.env.UNITY_QUEUE_PROOF){
    const db=store??new Queue();
    try{
      db.native(id,token,true);
      let pending=true;
      const settled=()=>{
        if(pending)db.native(id,token,false);
        pending=false;
      };
      let dispatched=false;
      try{
        const result=await observeUnityDispatch(()=>{dispatched=true;},()=>action(settled));
        settled();
        return result;
      }catch(error){
        const rejectedLocally=!dispatched&&error instanceof UnityCliError&&
          ['invalid_deadline','invalid_argv','invalid_native_arguments','client_request_limit','stale_test_inputs','outside_test_scope'].includes(error.code);
        if(rejectedLocally&&error.code==='stale_test_inputs')
          db.sql('UPDATE refresh_windows SET pending=2 WHERE id=?').run(id);
        if(rejectedLocally||error.code==='automation_failed')settled();
        throw error;
      }
    }finally{if(!store)db.close();}
  }

  function nativePending(){
    const db=new Queue();
    try{return db.mine(process.env.UNITY_QUEUE_TICKET).requested==='native';}
    finally{db.close();}
  }
  return {Queue,nativeJob,nativePending};
}
