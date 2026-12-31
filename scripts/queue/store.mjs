// One store per checkout. No Editor call or child process happens inside a transaction.
import {createHash,randomUUID} from 'node:crypto';
import fs,{mkdirSync,lstatSync} from 'node:fs';
import path from 'node:path';
import {observeUnityDispatch,UnityCliError} from '../unity-cli-client.mjs';
import {nativeOperation} from './native-operation.mjs';
import {casePolls} from './case-polls.mjs';
import {availableBytes,MiB,offlineGrant} from './compile-budget.mjs';
import {timingView,passTotals,recheckTail} from './compiler-timing.mjs';
import {parkSectionPatch} from './section-patch.mjs';
import {recordPublication,sectionOwnersMatch} from './file-claims.mjs';
import {toolKey} from './tool-activity.mjs';
import {compilerSites,recordNotice} from './compile-notices.mjs';
import {recordCompilerErrors} from './compiler-errors.mjs';
import {matchingWaiters,publishCase} from './case-reuse.mjs';
import {beginResults,finishResults} from './result-processing.mjs';
import {selectionSchema,TestSelections} from './atomic-tests.mjs';
import {finishConflicts} from './submission.mjs';
import {turnPolicy,registerTurn,startedTurn,returnTurn,turnBlocker} from './fair-turns.mjs';
import {startHold,returnHold,holdLimit,offerWindow,automaticWindow,trackReviewWait,endReviewWait,advanceAdmissions} from './hold-progress.mjs';

export const digest=text=>createHash('sha256').update(text).digest('hex');
export const terminal=state=>['succeeded','failed','cancelled','stale'].includes(state);
export const owner=digest(process.env.CODEX_THREAD_ID||'local-terminal').slice(0,16);
export const alive=pid=>{
  if(!pid)return false;
  try{process.kill(pid,0);return true;}
  catch(e){if(e.code==='ESRCH')return false;throw e;}
};

// Writers are snapshotted in FIFO order in the reservation transaction.
// A later unqualified writer is a barrier, never a reason to search backwards.
export function listenerWriter(link){
  const host=link?.listener;
  if(host?.allowHost&&link.mask===3&&link.allowed===host.build&&[1,2].includes(host.build))
    return link.writers?.findLast(w=>w.seq>link.seq&&(w.mask&~host.build));
}

function pressure(d){
  if(d.grant)return;
  if(d.shortfallMiB==null)return 'unknown';
  return d.editorBusy?(d.shortfallMiB?'both':'editor'):'memory';
}

// Sum only adjacent, agreeing observations in this denial streak. The
// first lane keeps working. These samples cannot measure time lost.
function pressureWindow(prior,decision,now){
  const cause=pressure(decision);
  if(!cause)return;
  const gap=now-prior?.at;
  const same=prior?.window&&gap>=0&&gap<15000&&
    ['active','remaining','workerMiB'].every(k=>prior[k]===decision[k]);
  const span=same?{...prior.window}:{since:now,memoryMs:0,editorMs:0,bothMs:0,unknownMs:0};
  if(same&&pressure(prior)===cause)span[cause+'Ms']+=gap;
  return span;
}

export function createStore(directory,allMask,roots={},presentJobs){
  const polls=casePolls();
  const protectedOn=(guard,side)=>guard?.versions?.[side]&&guard.files?.some(f=>f.side===side&&!f.hashOnly);
  const protectsPair=guard=>Object.keys(roots).every(side=>protectedOn(guard,side));
  function requirePair(guard){
    const missing=Object.keys(roots).filter(side=>!protectedOn(guard,side));
    if(missing.length)throw Error('Missing a protected source or input version on '+missing.join(', ')+
      '. Supply ordinary source entries for both Editors. Hash-only entries do not qualify.');
  }
  const editOnlyScope=(mask,build,allowHost,auto)=>mask===3&&allowHost&&
    (auto?build===3:build===1||build===2);
  function databasePath(readOnly=false){
    const folder=directory;
    if(!readOnly)mkdirSync(folder,{recursive:true});
    else if(!lstatSync(folder,{throwIfNoEntry:false}))return;
    const file=path.join(folder,'EditorQueue.sqlite');
    if(lstatSync(folder).isSymbolicLink())throw Error('Queue folder must be local.');
    for(const suffix of ['','-journal','-wal','-shm']){
      const info=lstatSync(file+suffix,{throwIfNoEntry:false});
      if(readOnly&&!suffix&&!info)return;
      if(info&&(!info.isFile()||info.nlink!==1))throw Error('Unsafe queue database path.');
    }
    return file;
  }

  const fields='seq,id,owner,kind,mask,state,reason,created,started,finished,pid,child,code,requested,version';
  const maxActive=16,history=64;
  const patchKey=({side,relative,base})=>digest(JSON.stringify([side,relative,base]));
  const targetKey=(side,name)=>digest(JSON.stringify([side,name.toLowerCase()]));
  const patchTargets=files=>JSON.stringify(files.map(({side,relative})=>targetKey(side,relative)));
  // Recompute rank from the live link. Cancellation, replacement or a
  // returned builder removes priority without changing either ticket number.
  const turnJoin=`LEFT JOIN preparation_turns t ON t.ticket=j.id AND t.mask=j.mask
    LEFT JOIN test_preparations p ON p.id=t.parent AND p.ticket=j.id AND p.began IS NOT NULL
      AND (p.product IS NULL OR p.product=t.product) AND p.ended IS NULL AND (p.mask & j.mask)=j.mask
    LEFT JOIN jobs origin ON origin.id=p.id AND origin.owner=j.owner AND origin.seq<j.seq
      AND origin.state='waiting' AND origin.requested='preparing' AND origin.finished IS NULL
      AND (origin.mask & j.mask)=j.mask`;
  class Queue {
    static projectBinding=digest(JSON.stringify(roots));
    static snapshot(read,prepare){
      const file=databasePath(true);
      if(!file)return [];
      const db=new Queue(file,true);
      try{
        const project=prepare?.(db);
        db.db.exec('BEGIN');
        if(typeof project==='function')project();
        return read(db);
      }finally{db.close();}
    }
    constructor(file=databasePath(),readOnly=false){
      const {DatabaseSync}=process.getBuiltinModule('node:sqlite');
      this.db=new DatabaseSync(file,{timeout:5000,readOnly});
      if(!readOnly&&typeof file==='string'&&path.isAbsolute(file))this.signalFile=file;
      this.queries=new Map();
      const tables=readOnly&&new Set(this.sql("SELECT name FROM sqlite_schema WHERE type='table'").all().map(t=>t.name));
      const exists=name=>!readOnly||tables.has(name);
      this.hasClaimRequests=exists('claim_requests');
      this.hasChecks=exists('admission_checks');
      this.hasExportChecks=exists('export_checks');
      this.hasTestRunners=exists('test_runners');
      this.hasSectionPatches=exists('section_patches');
      this.hasPatchLinks=exists('patch_dependencies');
      this.hasPatchInputs=exists('pending_patch_inputs');
      this.hasIndependentPatches=exists('independent_patches');
      this.hasScopedWrites=exists('scoped_writes');
      this.hasParallelWindows=exists('parallel_windows');
      this.hasPatchReviews=exists('patch_input_reviews');
      this.hasPatchReceipts=exists('patch_receipts');
      this.hasReloadPasses=exists('worker_reload_passes');
      this.hasListenerTimes=exists('listener_times');
      this.hasListenerOrigins=exists('listener_origins');
      this.hasListenerChoices=exists('listener_choices');
      this.hasListenerRequests=exists('verification_listener_requests');
      this.hasWithoutListener=exists('verification_without_listener');
      this.hasRepairLinks=exists('verification_repairs');
      this.hasSettingsWrites=exists('settings_writes');
      this.hasNativeOperations=exists('native_operations');
      this.hasPlayerAdmissions=exists('player_admissions');
      this.hasPlayerResults=exists('player_results');
      this.hasPlayerInputs=exists('player_input_observations');
      this.hasEntryGuards=exists('entry_guards');
      this.hasPreparationChanges=exists('preparation_changes');
      this.hasPreparationRefreshes=!readOnly||exists('preparation_refreshes');
      this.hasPreparationPlans=exists('preparation_plans');
      this.hasPreparationBudgets=exists('preparation_budgets');
      this.hasTurns=exists('preparation_turns');
      this.hasQueueTurns=exists('queue_turns');
      this.hasTestReuse=exists('test_reuse');
      this.hasResultProcessing=exists('result_processing');
      this.hasSelections=exists('test_selections');
      this.hasSelectionPlay=exists('selection_play');
      this.selections=new TestSelections(this,owner,Queue.projectBinding,Object.keys(roots),alive);
      this.hasFailedInputs=exists('compiler_failed_inputs');
      this.hasCompileRequests=exists('compile_requests');
      if(readOnly)return;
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
        CREATE INDEX IF NOT EXISTS active_jobs ON jobs(seq) WHERE finished IS NULL;
        ${selectionSchema}
        CREATE TABLE IF NOT EXISTS queue_turns(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,policy TEXT NOT NULL,slot INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS turn_slots ON queue_turns(slot);
        CREATE TABLE IF NOT EXISTS export_checks(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
          product TEXT NOT NULL,submitted TEXT NOT NULL,admitted TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS admission_checks(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
          mask INTEGER NOT NULL,retryAt INTEGER NOT NULL,history TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS test_reopen_waits(
          id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
          mask INTEGER NOT NULL,closed_by INTEGER NOT NULL,PRIMARY KEY(id,mask)
        );
        CREATE TABLE IF NOT EXISTS player_input_observations(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,report TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS player_results(
          id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,side TEXT NOT NULL,
          observed INTEGER NOT NULL,result TEXT NOT NULL,sites TEXT NOT NULL,PRIMARY KEY(id,side)
        );
        CREATE INDEX IF NOT EXISTS player_results_recent ON player_results(side,observed DESC);
        CREATE TABLE IF NOT EXISTS player_admissions(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,admitted INTEGER NOT NULL,decision TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS native_editors(
          id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,side TEXT NOT NULL,binding TEXT NOT NULL,
          pid INTEGER NOT NULL,operation TEXT,receipt TEXT,cleanup TEXT,PRIMARY KEY(id,side)
        );
        CREATE TABLE IF NOT EXISTS settings_writes(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
          side TEXT NOT NULL,tool TEXT NOT NULL,file TEXT NOT NULL,calls INTEGER NOT NULL DEFAULT 0,receipt TEXT
        );
        CREATE TABLE IF NOT EXISTS native_operations(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,operation TEXT NOT NULL,side TEXT NOT NULL,
          started INTEGER NOT NULL,observed INTEGER,progressed INTEGER NOT NULL,deadline INTEGER,
          status TEXT NOT NULL,can_cancel INTEGER NOT NULL,cancellation TEXT
        );
        CREATE TABLE IF NOT EXISTS worker_reloads(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
          generation INTEGER NOT NULL,source TEXT NOT NULL,at INTEGER NOT NULL,nonce TEXT
        );
        CREATE TABLE IF NOT EXISTS worker_reload_passes(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,baseline INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS edit_holds(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
          since INTEGER,reviewAt INTEGER,event TEXT,stage TEXT,reported INTEGER,done INTEGER,total INTEGER
        );
        CREATE TABLE IF NOT EXISTS git_publications(
          id TEXT PRIMARY KEY,owner TEXT NOT NULL,started INTEGER NOT NULL,
          mask INTEGER NOT NULL,scope TEXT NOT NULL,submodule TEXT,base TEXT
        );
        CREATE TABLE IF NOT EXISTS file_claims(
          side TEXT NOT NULL,name TEXT NOT NULL,path TEXT NOT NULL,owner TEXT NOT NULL,
          tag TEXT,seq INTEGER,expires INTEGER NOT NULL,PRIMARY KEY(side,name,owner)
        );
        CREATE INDEX IF NOT EXISTS file_expiry ON file_claims(expires);
        CREATE TABLE IF NOT EXISTS claim_requests(
          id TEXT PRIMARY KEY,side TEXT NOT NULL,name TEXT NOT NULL,owner TEXT NOT NULL,
          requester TEXT NOT NULL,tag TEXT NOT NULL,pendingSince INTEGER NOT NULL,expires INTEGER NOT NULL,
          acknowledged INTEGER,condition TEXT,UNIQUE(side,name,owner,requester),
          FOREIGN KEY(side,name,owner) REFERENCES file_claims(side,name,owner) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS claim_inbox ON claim_requests(owner,expires);
        CREATE INDEX IF NOT EXISTS claim_sent ON claim_requests(requester,expires);
        CREATE TABLE IF NOT EXISTS claim_baselines(
          side TEXT NOT NULL,name TEXT NOT NULL,owner TEXT NOT NULL,observed INTEGER NOT NULL,
          baseline TEXT NOT NULL,PRIMARY KEY(side,name,owner),
          FOREIGN KEY(side,name,owner) REFERENCES file_claims(side,name,owner) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS file_shares(
          side TEXT NOT NULL,name TEXT NOT NULL,owner TEXT NOT NULL,baseline TEXT NOT NULL,
          PRIMARY KEY(side,name,owner),
          FOREIGN KEY(side,name,owner) REFERENCES file_claims(side,name,owner) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS section_registrations(
          side TEXT NOT NULL,name TEXT NOT NULL,owner TEXT NOT NULL,identity TEXT NOT NULL,
          PRIMARY KEY(side,name,owner),
          FOREIGN KEY(side,name,owner) REFERENCES file_claims(side,name,owner) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS file_sections(
          id TEXT PRIMARY KEY,side TEXT NOT NULL,name TEXT NOT NULL,requester TEXT NOT NULL,
          expires INTEGER NOT NULL,body TEXT NOT NULL,UNIQUE(side,name,requester)
        );
        CREATE TABLE IF NOT EXISTS section_rechecks(
          section TEXT PRIMARY KEY REFERENCES file_sections(id) ON DELETE CASCADE,
          side TEXT NOT NULL,name TEXT NOT NULL,owner TEXT NOT NULL,
          stamp TEXT NOT NULL,observed INTEGER NOT NULL,action TEXT NOT NULL,
          FOREIGN KEY(side,name,owner) REFERENCES file_claims(side,name,owner) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS section_acknowledgements(
          section TEXT NOT NULL REFERENCES file_sections(id) ON DELETE CASCADE,
          side TEXT NOT NULL,name TEXT NOT NULL,owner TEXT NOT NULL,
          stamp TEXT NOT NULL,observed INTEGER NOT NULL,condition TEXT NOT NULL,
          PRIMARY KEY(section,owner),
          FOREIGN KEY(side,name,owner) REFERENCES file_claims(side,name,owner) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS section_closures(
          id TEXT PRIMARY KEY,requester TEXT NOT NULL,closed_by TEXT NOT NULL,closed_at INTEGER NOT NULL,
          side TEXT NOT NULL,path TEXT NOT NULL,tag TEXT NOT NULL,reason TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS section_releases(
          section TEXT PRIMARY KEY REFERENCES file_sections(id) ON DELETE CASCADE,
          observed INTEGER NOT NULL,head TEXT NOT NULL,blob TEXT,staged TEXT
        );
        CREATE TABLE IF NOT EXISTS section_receipts(
          section TEXT PRIMARY KEY REFERENCES file_sections(id) ON DELETE CASCADE,
          id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,hash TEXT NOT NULL,ranges TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS source_receipts(
          side TEXT NOT NULL,path TEXT NOT NULL,id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
          hash TEXT NOT NULL,basis TEXT NOT NULL,PRIMARY KEY(side,path)
        );
        CREATE TABLE IF NOT EXISTS job_tools(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,tool TEXT NOT NULL,policy TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS tool_plans(
          tool TEXT NOT NULL,owner TEXT NOT NULL,tag TEXT NOT NULL,lines TEXT NOT NULL,
          version TEXT NOT NULL,expires INTEGER NOT NULL,PRIMARY KEY(tool,owner)
        );
        CREATE TABLE IF NOT EXISTS entry_guards(
          tool TEXT PRIMARY KEY,owner TEXT NOT NULL,lease TEXT UNIQUE NOT NULL,expires INTEGER NOT NULL
        );
        -- A worker already waiting before this upgrade also has to win the
        -- queued/waiting -> checking transition. Never touch admitted work.
        CREATE TRIGGER IF NOT EXISTS protect_entry_save BEFORE UPDATE OF state ON jobs
        WHEN OLD.state IN ('queued','waiting') AND NEW.state='checking' AND EXISTS(
          SELECT 1 FROM job_tools t JOIN entry_guards g USING(tool)
          WHERE t.id=OLD.id AND g.expires>unixepoch('subsec')*1000)
        BEGIN SELECT RAISE(IGNORE); END;
        CREATE TABLE IF NOT EXISTS test_entry_reviews(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,path TEXT NOT NULL,observed TEXT,
          changed INTEGER NOT NULL,deadline INTEGER NOT NULL,binding TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS test_entry_changes(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,path TEXT NOT NULL,observed TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS test_input_changes(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,report TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS test_prerequisites(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,stage TEXT NOT NULL,issues TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS compiler_notices(
          side TEXT PRIMARY KEY,id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
          observed INTEGER NOT NULL,report TEXT
        );
        CREATE TABLE IF NOT EXISTS compiler_failed_inputs(
          side TEXT PRIMARY KEY,id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
          editor INTEGER NOT NULL,stamp TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS section_patches(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,section TEXT NOT NULL,plan TEXT NOT NULL,
          reservation TEXT,commitId TEXT,released INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS pending_patch_inputs(
          id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,input TEXT NOT NULL,PRIMARY KEY(id,input)
        );
        CREATE INDEX IF NOT EXISTS by_patch_input ON pending_patch_inputs(input);
        CREATE TABLE IF NOT EXISTS migration_windows(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,pid INTEGER NOT NULL,pass INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS independent_patches(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,targets TEXT NOT NULL,host TEXT
        );
        CREATE TABLE IF NOT EXISTS parallel_windows(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,throughSeq INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS scoped_writes(
          id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,target TEXT NOT NULL,parallel INTEGER NOT NULL,
          PRIMARY KEY(id,target)
        );
        CREATE INDEX IF NOT EXISTS by_write_target ON scoped_writes(target);
        CREATE TABLE IF NOT EXISTS patch_receipts(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,binding TEXT NOT NULL,guard TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS patch_dependencies(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,parent TEXT NOT NULL,
          seq INTEGER NOT NULL,mask INTEGER NOT NULL,version TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS patch_input_reviews(
          id TEXT PRIMARY KEY REFERENCES patch_dependencies(id) ON DELETE CASCADE,
          binding TEXT NOT NULL,fingerprint TEXT NOT NULL,files TEXT NOT NULL,
          observed INTEGER NOT NULL,deadline INTEGER NOT NULL,confirmed INTEGER
        );
        CREATE TABLE IF NOT EXISTS patch_changes(
          id TEXT NOT NULL REFERENCES patch_dependencies(id) ON DELETE CASCADE,
          stage TEXT NOT NULL,observed INTEGER NOT NULL,items TEXT NOT NULL,compilers TEXT NOT NULL,
          PRIMARY KEY(id,stage)
        );
        CREATE TABLE IF NOT EXISTS patch_batches(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
          parent TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,stage TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS compile_requests(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,policy TEXT NOT NULL,
          source TEXT REFERENCES jobs(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS exclusive_migrations(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS migration_repairs(
          id TEXT REFERENCES jobs(id) ON DELETE CASCADE,side TEXT NOT NULL,pass TEXT NOT NULL,
          editor_pid INTEGER NOT NULL,stamp TEXT NOT NULL,paths TEXT NOT NULL,
          state TEXT NOT NULL,pid INTEGER,guard TEXT,PRIMARY KEY(id,side)
        );
        CREATE TABLE IF NOT EXISTS preparation_rechecks(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,ticket TEXT NOT NULL,
          seq INTEGER NOT NULL,kind TEXT NOT NULL,began INTEGER NOT NULL,elapsed INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS test_preparations(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,mask INTEGER,
          began INTEGER,ended INTEGER,issues TEXT,ticket TEXT,
          phase TEXT,product TEXT,observed INTEGER,total INTEGER,updated INTEGER
        );
        CREATE TABLE IF NOT EXISTS preparation_refreshes(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
          parent TEXT NOT NULL,side TEXT NOT NULL,began INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS preparation_changes(
          id TEXT PRIMARY KEY REFERENCES test_preparations(id) ON DELETE CASCADE,
          began INTEGER NOT NULL,product TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS preparation_plans(
          id TEXT PRIMARY KEY REFERENCES test_preparations(id) ON DELETE CASCADE,
          began INTEGER NOT NULL,product TEXT NOT NULL,total INTEGER NOT NULL,
          original INTEGER NOT NULL,compile INTEGER NOT NULL,cacheHits INTEGER NOT NULL,shared INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS preparation_budgets(
          id TEXT PRIMARY KEY REFERENCES test_preparations(id) ON DELETE CASCADE,
          began INTEGER NOT NULL,product TEXT NOT NULL,observed INTEGER NOT NULL,decision TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS preparation_turns(
          parent TEXT NOT NULL REFERENCES test_preparations(id) ON DELETE CASCADE,
          ticket TEXT UNIQUE NOT NULL,product TEXT NOT NULL,step TEXT NOT NULL,mask INTEGER NOT NULL,
          PRIMARY KEY(parent,product,step,mask)
        );
        CREATE TABLE IF NOT EXISTS verification_links(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
          parent TEXT NOT NULL,seq INTEGER NOT NULL,mask INTEGER NOT NULL,versions TEXT
        );
        CREATE TABLE IF NOT EXISTS verification_workers(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,pid INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS verification_requests(
          id TEXT PRIMARY KEY REFERENCES verification_links(id) ON DELETE CASCADE,signature TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS verification_policies(
          id TEXT PRIMARY KEY REFERENCES verification_links(id) ON DELETE CASCADE,
          writers TEXT NOT NULL,guard TEXT,allowed INTEGER NOT NULL,files INTEGER NOT NULL,adopted INTEGER
        );
        CREATE TABLE IF NOT EXISTS verification_repairs(
          id TEXT PRIMARY KEY REFERENCES verification_links(id) ON DELETE CASCADE,
          side TEXT NOT NULL,files INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS verification_listeners(
          id TEXT PRIMARY KEY REFERENCES verification_links(id) ON DELETE CASCADE,
          side TEXT NOT NULL,build INTEGER NOT NULL,allow_host INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS verification_listener_requests(
          id TEXT PRIMARY KEY REFERENCES verification_listeners(id) ON DELETE CASCADE,
          requested NOT NULL,via TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS verification_without_listener(
          id TEXT PRIMARY KEY REFERENCES verification_links(id) ON DELETE CASCADE,
          via TEXT NOT NULL CHECK(via IN ('finish','verify'))
        );
        CREATE TABLE IF NOT EXISTS verification_reuse(
          id TEXT PRIMARY KEY REFERENCES verification_listeners(id) ON DELETE CASCADE,
          assemblies TEXT
        );
        CREATE TABLE IF NOT EXISTS listener_plans(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
          side TEXT NOT NULL,scene TEXT NOT NULL,binding TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS listener_choices(
          id TEXT PRIMARY KEY REFERENCES verification_listeners(id) ON DELETE CASCADE,
          migration TEXT NOT NULL,seq INTEGER NOT NULL,binding TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS listener_builds(
          id TEXT PRIMARY KEY REFERENCES listener_handoffs(id) ON DELETE CASCADE,
          binding TEXT NOT NULL,version TEXT NOT NULL,assemblies TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS verification_input_reviews(
          id TEXT PRIMARY KEY REFERENCES verification_links(id) ON DELETE CASCADE,
          binding TEXT NOT NULL,fingerprint TEXT NOT NULL,files TEXT NOT NULL,
          observed INTEGER NOT NULL,deadline INTEGER NOT NULL,confirmed INTEGER
        );
        CREATE TABLE IF NOT EXISTS verification_changes(
          id TEXT NOT NULL REFERENCES verification_links(id) ON DELETE CASCADE,
          stage TEXT NOT NULL,observed INTEGER NOT NULL,items TEXT NOT NULL,compilers TEXT NOT NULL,
          PRIMARY KEY(id,stage)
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
        CREATE TABLE IF NOT EXISTS compiler_diagnostics(
          id TEXT NOT NULL,side TEXT NOT NULL,summary TEXT NOT NULL,PRIMARY KEY(id,side),
          FOREIGN KEY(id,side) REFERENCES editor_compilers(id,side) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS admission_progress(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,credit INTEGER NOT NULL,through INTEGER NOT NULL,via INTEGER
        );
        CREATE TABLE IF NOT EXISTS admission_returns(
          id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
          blocker TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
          since INTEGER NOT NULL,PRIMARY KEY(id,blocker)
        );
        CREATE TABLE IF NOT EXISTS offer_waits(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,blocker TEXT,since INTEGER,credit INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS migration_editors(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,editors TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS migration_pauses(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,since INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS ticket_handoffs(
          id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,previous TEXT NOT NULL,successor TEXT NOT NULL,
          transferred INTEGER NOT NULL,tag TEXT NOT NULL,files INTEGER NOT NULL,requests INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS review_events(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,entered INTEGER,acknowledged INTEGER
        );
        CREATE TABLE IF NOT EXISTS compiler_error_sets(
          id TEXT NOT NULL,side TEXT NOT NULL,pass INTEGER NOT NULL,summary TEXT NOT NULL,records BLOB NOT NULL,
          PRIMARY KEY(id,side,pass),FOREIGN KEY(id,side) REFERENCES editor_compilers(id,side) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS listener_times(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
          taken INTEGER NOT NULL,granted INTEGER,timing TEXT
        );
        CREATE TABLE IF NOT EXISTS listener_handoffs(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
          side TEXT NOT NULL,editor_pid INTEGER NOT NULL,scene TEXT NOT NULL,stage TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS listener_peers(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
          side TEXT NOT NULL,editor_pid INTEGER NOT NULL,scene TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS listener_receipts(
          id TEXT REFERENCES listener_handoffs(id) ON DELETE CASCADE,
          action TEXT NOT NULL,polling TEXT NOT NULL,PRIMARY KEY(id,action)
        );
        CREATE TABLE IF NOT EXISTS listener_origins(
          side TEXT PRIMARY KEY,id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
          editor_pid INTEGER NOT NULL,scene TEXT NOT NULL,observed INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS idle_memory(
          slot INTEGER PRIMARY KEY CHECK(slot=1),binding TEXT NOT NULL,enabledAt INTEGER,
          nonce TEXT,pid INTEGER,until INTEGER,lastAt INTEGER,summary TEXT
        );
        CREATE TABLE IF NOT EXISTS offline_starts(
          second INTEGER PRIMARY KEY,bytes INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS burst_notices(
          side TEXT PRIMARY KEY,id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
          observed INTEGER NOT NULL,domain TEXT NOT NULL,summary TEXT,guard TEXT
        );
        CREATE TABLE IF NOT EXISTS burst_evidence(
          id TEXT REFERENCES jobs(id) ON DELETE CASCADE,side TEXT NOT NULL,summary TEXT NOT NULL,PRIMARY KEY(id,side)
        );
        CREATE TABLE IF NOT EXISTS result_processing(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
          mask INTEGER NOT NULL,verdict TEXT NOT NULL,code INTEGER NOT NULL,reason TEXT NOT NULL,
          released INTEGER NOT NULL,finished INTEGER,failed INTEGER
        );
        CREATE TABLE IF NOT EXISTS test_reuse(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,name TEXT NOT NULL,run TEXT NOT NULL,
          inputs TEXT NOT NULL,accept INTEGER NOT NULL,ordinal INTEGER,load TEXT,proved INTEGER,source INTEGER,method TEXT
        );
        CREATE INDEX IF NOT EXISTS reuse_inputs ON test_reuse(inputs,ordinal);
        CREATE TABLE IF NOT EXISTS test_entries(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,context TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS startup_evidence(
          id TEXT REFERENCES jobs(id) ON DELETE CASCADE,side TEXT NOT NULL,site TEXT NOT NULL,
          signature TEXT,PRIMARY KEY(id,side)
        );
        CREATE TABLE IF NOT EXISTS test_cases(
          id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,entry TEXT NOT NULL,name TEXT NOT NULL,
          passed INTEGER NOT NULL,files TEXT NOT NULL,observed INTEGER NOT NULL,PRIMARY KEY(id,name)
        );
        CREATE TABLE IF NOT EXISTS test_case_stacks(
          id TEXT NOT NULL,name TEXT NOT NULL,evidence TEXT NOT NULL,PRIMARY KEY(id,name),
          FOREIGN KEY(id,name) REFERENCES test_cases(id,name) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS queue_memory(
          id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,phase TEXT NOT NULL,
          mask INTEGER NOT NULL,observed INTEGER NOT NULL,available INTEGER,PRIMARY KEY(id,phase)
        );
        CREATE TABLE IF NOT EXISTS test_case_samples(
          id TEXT NOT NULL,name TEXT NOT NULL,runner TEXT,at REAL,cpu INTEGER,rss INTEGER,available INTEGER,
          offline INTEGER,peers TEXT NOT NULL,PRIMARY KEY(id,name),
          FOREIGN KEY(id,name) REFERENCES test_cases(id,name) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS test_case_polls(
          id TEXT NOT NULL,name TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(id,name),
          FOREIGN KEY(id,name) REFERENCES test_cases(id,name) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS test_case_contacts(
          id TEXT NOT NULL,name TEXT NOT NULL,side TEXT NOT NULL,source TEXT NOT NULL,
          contact TEXT NOT NULL,path TEXT NOT NULL,tag TEXT,linked INTEGER NOT NULL,
          PRIMARY KEY(id,name),FOREIGN KEY(id,name) REFERENCES test_cases(id,name) ON DELETE CASCADE,
          FOREIGN KEY(side,source,contact) REFERENCES file_claims(side,name,owner) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS test_play_requests(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,mask INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS test_listener_requests(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,mask INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS test_case_listeners(
          id TEXT NOT NULL,name TEXT NOT NULL,summary TEXT NOT NULL,PRIMARY KEY(id,name),
          FOREIGN KEY(id,name) REFERENCES test_cases(id,name) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS test_first_exceptions(
          id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,side TEXT NOT NULL,summary TEXT NOT NULL,
          PRIMARY KEY(id,side)
        );
        CREATE TABLE IF NOT EXISTS test_request_waits(
          id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,side TEXT NOT NULL,summary TEXT NOT NULL,
          PRIMARY KEY(id,side)
        );
        CREATE TABLE IF NOT EXISTS test_exceptions(
          id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,side TEXT NOT NULL,summary TEXT NOT NULL,
          PRIMARY KEY(id,side)
        );
        CREATE TABLE IF NOT EXISTS test_reports(
          id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
          script_code INTEGER,evidence TEXT,plan TEXT,released INTEGER
        );
        CREATE TABLE IF NOT EXISTS test_runners(
          id TEXT PRIMARY KEY REFERENCES test_reports(id) ON DELETE CASCADE,
          pid INTEGER NOT NULL,entered INTEGER NOT NULL,heartbeat INTEGER NOT NULL,
          native_since INTEGER,native_returns INTEGER NOT NULL DEFAULT 0,last_return INTEGER
        )`);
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
    // Only public polling needs the caller's live file inbox. Admission
    // must never depend on reading file agreements or blocker projections.
    list(activeOnly=false){
      const rows=this.jobRows(activeOnly);
      presentJobs?.(this,rows);
      return rows;
    }
    jobRows(activeOnly=false){
      return this.sql(`SELECT ${fields} FROM jobs ${activeOnly?'WHERE finished IS NULL ':''}ORDER BY seq`).all();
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
    // Only a worker that accepted the actual plain compile contract can
    // join. Retain the real compiler as the sole producer of diagnostics.
    acceptSharedCompile(id,token,policy){
      this.sql(`INSERT OR REPLACE INTO compile_requests(id,policy)
        SELECT id,? FROM jobs WHERE id=? AND proof=? AND pid=? AND kind='compile'
          AND state='queued' AND requested IS NULL AND started IS NULL
          AND NOT EXISTS(SELECT 1 FROM preparation_refreshes WHERE id=jobs.id)
          AND NOT EXISTS(SELECT 1 FROM preparation_turns WHERE ticket=jobs.id)`)
        .run(policy,id,digest(token),process.pid);
    }
    compileSource(id){
      if(this.hasCompileRequests)return this.sql(`SELECT p.id,p.seq FROM compile_requests r
        JOIN jobs p ON p.id=r.source WHERE r.id=?`).get(id);
    }
    #compilePeer(host,row,policy){
      return (row.seq>host.seq||row.rotated)&&row.mask===host.mask&&row.kind==='compile'&&row.state==='queued'&&row.pid&&
        !!this.sql(`SELECT 1 FROM compile_requests r JOIN jobs j USING(id)
          WHERE r.id=? AND r.policy=? AND j.requested IS NULL AND j.started IS NULL
          AND NOT EXISTS(SELECT 1 FROM worker_reloads w WHERE w.id=r.id AND nonce IS NOT NULL)`).get(row.id,policy);
    }
    // Snapshot only current eligible neighbours before dispatch. Re-read at
    // publication, since a builder may have returned or a waiter cancelled.
    compileFollowers(host,policy){
      if(!this.sql(`SELECT 1 FROM jobs WHERE finished IS NULL AND id<>? AND mask=? AND kind='compile'
          AND state='queued' LIMIT 1`).get(host.id,host.mask))return;
      const followers=this.#sharingPrefix(host,rows=>{
        const ids=[];
        for(const row of rows){
          if(!this.#compilePeer(host,row,policy))break;
          ids.push(row.id);
        }
        return ids;
      });
      if(followers.length)return {followers,policy,started:Date.now()};
    }
    shareCompile(id,token,batch,version,{code,output,errors,reason}){
      if(!batch||!version||![0,1].includes(code))return;
      if(!this.db.isTransaction)return this.transaction(()=>this.shareCompile(id,token,batch,version,{code,output,errors,reason}));
      const host=this.read(id);
      if(!this.ownsWorker(id,token)||host.state!=='running'||host.requested!=null||host.child||
         this.window(id)?.pending!==0||this.writer(host.mask))return;
      // A skipped side, uncertain reload or an absent receipt cannot settle a peer.
      const compilers=this.sql(`SELECT c.side,c.phase FROM editor_compilers c JOIN compiler_times t USING(id,side)
        WHERE c.id=? AND c.pid IS NULL AND c.phase IN ('succeeded','failed')
          AND json_extract(t.timing,'$.verifiedAt') IS NOT NULL AND
          (json_type(t.timing,'$.peerCheck') IS NULL OR json_extract(t.timing,'$.peerCheck.verifiedAt') IS NOT NULL)`).all(id);
      if(compilers.some(c=>c.phase==='failed')!==!!code||
         !Object.keys(roots).every((side,i)=>!(host.mask&(1<<i))||compilers.some(c=>c.side===side)))return;
      const end=Date.now(),invited=new Set(batch.followers);
      for(const peer of this.compileFollowers(host,batch.policy)?.followers??[]){
        if(!invited.has(peer)||!automaticWindow(this,{id:peer},end)?.remainingMs)break;
        this.sql('UPDATE compile_requests SET source=? WHERE id=?').run(id,peer);
        this.sql(`UPDATE jobs SET state=?,code=?,version=?,started=?,finished=?,reason=?,output=?,errors=?
          WHERE id=? AND state='queued'`).run(code?'failed':'succeeded',code,version,batch.started,end,
          (reason??'').slice(0,1200),(output??'').slice(-65536),(errors??'').slice(-32768),peer);
      }
    }
    // Only an already sealed owner can offer its last
    // pre-refresh window. No patch text or worker proofs cross tickets.
    pendingPatch(row){
      return !!this.sql("SELECT 1 FROM jobs WHERE seq>? AND kind='patch' AND mask=? AND state='queued' LIMIT 1")
        .get(row.seq,row.mask);
    }
    batchHost(id){
      const row=this.read(id);
      return (row.kind==='edit'&&row.state==='finishing'&&row.requested==='compile'||
        row.kind==='compile'&&row.state==='running'||
        row.kind==='migration'&&row.state==='finishing'&&row.requested==='final'&&this.exclusiveListener(id)&&
          this.listener(id)?.stage==='stopped'&&!this.sql('SELECT 1 FROM verification_links WHERE parent=?').get(id))&&
        this.window(id)&&!this.writer(row.mask)?row:null;
    }
    #batchQueue(host){
      // A builder with no reservation cannot split a batch. A returning
      // test or scoped child can regain priority at any point before join.
      return this.sql(`SELECT j.seq,j.id,j.kind,j.state,j.mask,j.created,j.pid,origin.seq AS inherited FROM jobs j ${turnJoin}
        WHERE j.finished IS NULL AND (j.mask & ?)<>0 AND j.id<>?
          AND NOT (j.state='waiting' AND j.requested IS 'preparing' AND j.started IS NULL
            AND NOT EXISTS(SELECT 1 FROM refresh_windows w WHERE w.id=j.id)
            AND EXISTS(SELECT 1 FROM test_preparations b WHERE b.id=j.id AND b.began IS NOT NULL AND b.ended IS NULL))
        ORDER BY coalesce(origin.seq,j.seq),j.seq`).all(host.mask,host.id);
    }
    // A later ticket can win a real turn. Only extend the batch backwards
    // if the entire overtaken prefix is eligible on both reads. Never let a
    // later member skip another request from its own conversation, and never
    // expose this permission to publication of patches.
    #sharingPrefix(host,select){
      const rows=this.#batchQueue(host);
      let earlier=0;
      for(const row of rows){
        if((row.inherited??row.seq)>=host.seq)break;
        if(row.inherited||!this.sql(`SELECT 1 FROM admission_returns a
          JOIN jobs h ON h.id=a.blocker JOIN jobs w ON w.id=a.id
          JOIN queue_turns t ON t.id=h.id JOIN queue_turns u ON u.id=w.id
          WHERE a.id=? AND a.blocker=? AND a.since=h.started AND h.owner<>w.owner AND t.slot<u.slot`)
          .get(row.id,host.id))return [];
        row.rotated=true;
        earlier++;
      }
      const matches=select(rows);
      return matches.length>=earlier?matches:[];
    }
    caseFollowers(host,proof){
      return this.#sharingPrefix(host,rows=>matchingWaiters(this,host,proof,rows));
    }
    // A plain compiler is already a consumer of this exact pass. In
    // C1 P1 C2 P2 C3, let disjoint P1 and P2 publish before *one* refresh.
    // Re-evaluate the prefix inside invite, grant and the writer's join.
    *#patchPrefix(host,parallel=false){
      const policy=host.kind==='compile'&&this.sql('SELECT policy FROM compile_requests WHERE id=?').get(host.id)?.policy;
      let crossed=false,disjoint=true;
      const targets=new Set();
      for(const row of this.#batchQueue(host)){
        if(policy&&disjoint&&this.#compilePeer(host,row,policy)){
          crossed=true;
          continue;
        }
        const joined=parallel&&row.state==='running'&&
          this.sql("SELECT 1 FROM patch_batches WHERE parent=? AND id=? AND stage='joined'").get(host.id,row.id);
        if(row.seq<host.seq||row.kind!=='patch'||row.mask!==host.mask||row.state!=='queued'&&!joined||!row.pid||
           host.kind==='edit'&&row.created>=host.started||
           this.sql('SELECT 1 FROM section_patches WHERE id=?').get(row.id))return;
        const claim=this.sql('SELECT targets FROM independent_patches WHERE id=? AND host IS NULL').get(row.id);
        if(!claim&&(parallel||host.kind==='migration'))return;
        if(policy||parallel){
          if(!claim)disjoint=false;
          else for(const key of JSON.parse(claim.targets)){
            if(targets.has(key))disjoint=false;
            targets.add(key);
          }
          if((parallel||crossed)&&!disjoint)return;
        }
        yield row;
      }
    }
    invitePatches(id,token){
      return this.transaction(()=>{
        const host=this.batchHost(id);
        if(!host||!this.ownsWorker(id,token)||
           this.sql('SELECT 1 FROM editor_compilers WHERE id=?').get(id)||
           this.sql("SELECT 1 FROM patch_batches WHERE parent=? AND stage='joined'").get(id))return [];
        // A registered manifest already pinned the pre-compile revision.
        // Leave patches in FIFO so independently verified changes can follow it.
        if(host.kind==='edit'&&this.sql(`SELECT 1 FROM verification_links v
          JOIN verification_policies p ON p.id=v.id JOIN jobs j ON j.id=v.id
          WHERE v.parent=? AND p.allowed<>0 AND j.finished IS NULL`).get(id))return [];
        const invited=[];
        for(const row of this.#patchPrefix(host)){
          this.sql("INSERT INTO patch_batches(id,parent,stage) VALUES(?,?,'offered')").run(row.id,id);
          invited.push(row.id);
        }
        return invited;
      });
    }
    ownsWorker(id,token){
      return !!this.sql('SELECT 1 FROM jobs WHERE id=? AND pid=? AND proof=?').get(id,process.pid,digest(token));
    }
    patchInvitation(id){
      return this.sql(`SELECT b.parent,b.stage,p.seq,p.pid FROM patch_batches b JOIN jobs p ON p.id=b.parent
        JOIN jobs j ON j.id=b.id WHERE b.id=? AND j.state='queued' AND p.state IN ('finishing','running')`).get(id);
    }
    acknowledgePatch(id,token,parent){
      return !!this.sql(`UPDATE patch_batches SET stage='ready' WHERE id=? AND parent=? AND stage='offered'
        AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND pid=? AND proof=? AND state='queued' AND kind='patch')`)
        .run(id,parent,id,process.pid,digest(token)).changes;
    }
    // Grant only a contiguous, target-disjoint prefix in one transaction.
    // An unresponsive invitee stays queued and has no right to publish.
    grantIndependent(parent,token){
      return this.transaction(()=>{
        const host=this.batchHost(parent);
        if(!host||!this.ownsWorker(parent,token))return;
        const members=[],granted=[];
        for(const row of this.#patchPrefix(host,true)){
          const invite=this.patchInvitation(row.id);
          if(invite?.parent!==parent||!['ready','offered'].includes(invite.stage))break;
          members.push(row.id);
          if(invite.stage==='ready')granted.push(row.id);
        }
        if(members.length<2)return;
        for(const id of granted)
          this.sql("UPDATE patch_batches SET stage='granted' WHERE id=? AND parent=? AND stage='ready'").run(id,parent);
        return {members,granted};
      });
    }
    grantPatch(parent,token,id){
      return this.transaction(()=>{
        const host=this.batchHost(parent);
        // An exact verification can be bound while the refresh-state read
        // is in flight. Withdraw unclaimed invites instead of disturbing it.
        if(!host&&this.exclusiveListener(parent)&&this.ownsWorker(parent,token)&&
           this.sql('SELECT 1 FROM verification_links WHERE parent=?').get(parent))return false;
        if(!host||!this.ownsWorker(parent,token))throw Error('Lost pre-compile ownership.');
        const first=this.#patchPrefix(host).next().value;
        return first?.id===id&&!!this.sql("UPDATE patch_batches SET stage='granted' WHERE parent=? AND id=? AND stage='ready'")
          .run(parent,id).changes;
      });
    }
    joinPatch(id,token,parent,version,files){
      return this.transaction(()=>{
        const offer=this.patchInvitation(id),host=this.batchHost(parent);
        if(offer?.parent!==parent||offer.stage!=='granted'||!host||!alive(offer.pid))return false;
        if(host.kind==='migration'&&!files?.length)return false;
        if(this.#patchPrefix(host).next().value?.id!==id&&
           !Array.from(this.#patchPrefix(host,true)).some(row=>row.id===id)){
          // A preparation regained rank after the grant. Decline this
          // invitation once rather than retrying the same file read.
          if(this.ownsWorker(id,token))this.sql("DELETE FROM patch_batches WHERE id=? AND parent=? AND stage='granted'").run(id,parent);
          return false;
        }
        const claimed=this.sql(`UPDATE jobs SET state='running',started=?,reason='' WHERE id=? AND pid=? AND proof=?
          AND kind='patch' AND state='queued' AND version=?`).run(Date.now(),id,process.pid,digest(token),version);
        if(!claimed.changes)return false;
        const claim=this.sql('SELECT targets FROM independent_patches WHERE id=?').get(id);
        if(claim&&(!files?.length||claim.targets!==patchTargets(files)))throw Error('Independent patch targets changed.');
        if(claim||files?.some(f=>f.metadata))this.reserveTargets(id,this.mine(id).owner,files);
        this.sql("UPDATE patch_batches SET stage='joined' WHERE id=?").run(id);
        return true;
      });
    }
    closeInvitations(parent){
      // Serialized against joinPatch. Either the publisher owns its file
      // writes and must be drained, or no late worker can start publishing.
      this.sql("DELETE FROM patch_batches WHERE parent=? AND stage<>'joined'").run(parent);
    }
    // A receipt is tied to this checkout and the original worker's readback.
    // A different patch (even of the same path) cannot satisfy a dependency.
    patchPending(id){
      return this.sql(`SELECT p.id FROM patch_dependencies d JOIN jobs p ON p.id=d.parent
        WHERE d.id=? AND p.finished IS NULL`).get(id)?.id;
    }
    patchDependency(id,includeGuard=false){
      if(!this.hasPatchLinks)return;
      const link=this.sql(`SELECT d.parent AS id,d.seq,d.mask,p.state,
        (p.kind='patch' AND p.owner=c.owner AND d.seq=p.seq AND p.seq<c.seq AND d.mask=p.mask
          AND d.version=p.version AND p.state='succeeded' AND p.code=0 AND p.started IS NOT NULL
          AND p.finished IS NOT NULL AND r.binding=?) AS confirmed,
        CASE WHEN ? THEN r.guard END AS guard
        FROM patch_dependencies d JOIN jobs c ON c.id=d.id LEFT JOIN jobs p ON p.id=d.parent
        LEFT JOIN patch_receipts r ON r.id=d.parent WHERE d.id=?`).get(Queue.projectBinding,Number(includeGuard),id);
      if(!link)return;
      link.confirmed=!!link.confirmed;
      if(includeGuard&&link.confirmed){
        link.guard=JSON.parse(link.guard);
        // Each dependent test has its own optional consent. Never rewrite
        // the publication receipt or borrow a sibling's accepted version.
        const saved=this.hasPatchReviews&&this.sql(`SELECT fingerprint,files,binding FROM patch_input_reviews
          WHERE id=? AND confirmed IS NOT NULL`).get(id);
        if(saved){
          const files=JSON.parse(saved.files);
          if(saved.binding!==Queue.projectBinding||!Array.isArray(files)||!files.length||
             saved.fingerprint!==digest(JSON.stringify([id,link.guard,files])))link.confirmed=false;
          else for(const change of files){
            const file=link.guard.files.find(f=>f.side===change.side&&f.path===change.path);
            if(!file||file.hash!==change.from||change.section?.patchSeq!==link.seq||
               !/^[a-f0-9]{64}$/.test(change.to)){link.confirmed=false;break;}
            file.hash=change.to;
          }
          if(!link.confirmed)delete link.guard;
        }
      }
      else delete link.guard;
      return link;
    }
    earlierPatches(row){
      if(!this.hasPatchInputs||row.kind!=='patch'||row.owner!==owner||row.started!=null||row.finished!=null)return;
      const earlier=this.sql(`SELECT j.seq,j.owner,count(*) AS files FROM pending_patch_inputs a
        JOIN pending_patch_inputs b USING(input) JOIN jobs j ON j.id=b.id
        WHERE a.id=? AND j.finished IS NULL AND j.seq<? GROUP BY j.seq ORDER BY j.seq`).all(row.id,row.seq);
      if(earlier.length)return earlier.map(({seq,owner:who,files})=>({seq,mine:who===owner,files}));
    }
    #retireChangedPatches(row,files,proof){
      // This is a negative proof only. An exact patch covers every byte
      // of every target, including line endings. Never try to rebase it.
      const changed=files.filter((file,i)=>{
        const saved=proof.files?.[i];
        return saved&&saved.side===file.side&&saved.path===file.relative&&saved.hash===file.published&&
          file.base!==file.published&&/^[a-f0-9]{64}$/.test(file.base)&&/^[a-f0-9]{64}$/.test(file.published);
      }).map(patchKey);
      if(!changed.length)return;
      const stale=this.sql(`SELECT DISTINCT j.id FROM pending_patch_inputs k JOIN jobs j USING(id)
        WHERE k.input IN (SELECT value FROM json_each(?)) AND j.kind='patch' AND j.id<>?
          AND j.state IN ('queued','waiting') AND j.finished IS NULL AND j.started IS NULL AND j.child IS NULL
          AND j.requested IS NULL AND NOT EXISTS(SELECT 1 FROM section_patches s WHERE s.id=j.id)`)
        .all(JSON.stringify(changed),row.id);
      for(const {id} of stale)this.complete(id,'stale',{reason:'Source changed since submission. Verified patch #'+
        row.seq+' replaced a queued input. Recheck the original text. Patch not applied.'},['queued','waiting']);
    }
    settlePatch(row,state,proof,published){
      if(proof){
        this.sql('INSERT INTO patch_receipts VALUES(?,?,?)').run(row.id,Queue.projectBinding,JSON.stringify(proof));
        this.#retireChangedPatches(row,published,proof);
        return;
      }
      // Never reinterpret review or a later manual resolution as publication.
      this.sql(`UPDATE jobs SET state='stale',code=1,finished=?,reason=?
        WHERE id IN (SELECT id FROM patch_dependencies WHERE parent=?)
        AND state IN ('queued','waiting') AND started IS NULL`)
        .run(Date.now(),'Cannot verify patch #'+row.seq+' ('+(state==='succeeded'?'no readback':state)+'). No test dispatched.',row.id);
    }
    patchBatch(id){
      const patches=this.sql(`SELECT j.id,j.seq,j.state FROM patch_batches b JOIN jobs j ON b.id=j.id
        WHERE b.parent=? AND b.stage='joined' ORDER BY j.seq`).all(id);
      const parent=this.sql(`SELECT j.id,j.seq,j.state FROM patch_batches b JOIN jobs j ON b.parent=j.id
        WHERE b.id=? AND b.stage='joined'`).get(id);
      const host=this.hasIndependentPatches&&this.sql(`SELECT j.id,j.seq,j.state FROM independent_patches p
        JOIN jobs j ON j.id=p.host WHERE p.id=?`).get(id);
      return host?{duringMigration:host}:patches.length?{patches}:parent?{compileTicket:parent}:{};
    }
    rebindCompile(id,token,version){
      if(!this.sql(`UPDATE jobs SET version=? WHERE id=? AND pid=? AND proof=? AND state='running' AND kind='compile'
        AND NOT EXISTS(SELECT 1 FROM editor_compilers WHERE id=?)`).run(version,id,process.pid,digest(token),id).changes)
        throw Error('Cannot bind the combined compilation inputs.');
    }
    verification(id,includeGuard=false){
      const link=this.sql(`SELECT v.parent AS id,v.seq,v.mask,v.versions,p.writers,p.allowed,p.files,p.adopted,
        ${this.hasWithoutListener?'n.via AS withoutListener,':''}
        ${this.hasRepairLinks?'r.side AS repairSide,r.files AS repairCount,':''}
        CASE WHEN ? THEN p.guard END AS guard FROM verification_links v
        ${this.hasRepairLinks?'LEFT JOIN verification_repairs r ON r.id=v.id':''}
        ${this.hasWithoutListener?'LEFT JOIN verification_without_listener n ON n.id=v.id':''}
        LEFT JOIN verification_policies p ON p.id=v.id WHERE v.id=?`).get(Number(includeGuard),id);
      if(!link)return;
      if(!link.withoutListener)delete link.withoutListener;
      if(link.repairSide)link.repairRetry={side:link.repairSide,files:link.repairCount};
      delete link.repairSide;
      delete link.repairCount;
      for(const key of ['versions','writers','guard'])if(link[key])link[key]=JSON.parse(link[key]);
      // Read-only status can run against a store created by older workers.
      if(this.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='verification_listeners'").get()){
        const saved=this.hasListenerRequests?
          this.sql(`SELECT side,build,allow_host,requested,via FROM verification_listeners
            LEFT JOIN verification_listener_requests USING(id) WHERE id=?`).get(id):
          this.sql('SELECT side,build,allow_host FROM verification_listeners WHERE id=?').get(id);
        if(saved){
          link.listener={side:saved.side,build:saved.build,allowHost:!!saved.allow_host};
          if(saved.via)link.listener.request={value:saved.requested,via:saved.via};
          const proof=this.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='verification_reuse'").get()&&
            this.sql('SELECT assemblies FROM verification_reuse WHERE id=?').get(id);
          if(proof)link.listener.reuse=proof;
          if(this.hasListenerChoices){
            const choice=this.listenerChoice(id,link,includeGuard);
            if(choice)link.listener.choice=choice;
          }
        }
      }
      return link;
    }
    // Persist manifest indices, optional line ranges and observed ticket relations.
    // Scanning sources is done before the transaction. A compiler that
    // used the same Editor is not evidence of authorship of any file.
    recordChanges(row,report){
      if(!report?.changes.length)return;
      const {changes,stage,observed}=report;
      const finish=this.verification(row.id),link=finish??this.patchDependency(row.id);
      const sides=new Set(changes.map(c=>c.side)),tickets=new Map();
      const runs=this.sql(`SELECT j.id,j.seq,j.kind,c.side,c.phase FROM editor_compilers c
        JOIN jobs j ON c.id=j.id WHERE c.phase IN ('succeeded','failed')
        AND (j.id=? OR j.id=? OR c.finished BETWEEN ? AND ?) ORDER BY j.seq,c.side`)
        .all(link.id,row.id,row.created,observed);
      for(const {id,seq,kind,side,phase} of runs){
        if(!sides.has(side))continue;
        if(!tickets.has(id)){
          const relation=id===link.id?'finish':id===row.id?'verification':
            link.writers?.some(w=>w.seq===seq)?'prior-writer':'same-editor';
          const {patches}=this.patchBatch(id);
          tickets.set(id,{id,seq,kind,relation,patches:patches?.map(p=>p.seq),sides:[]});
        }
        tickets.get(id).sides.push({side,phase});
      }
      const items=changes.map(c=>[c.index,Number(c.metadata),c.change,...(c.lines?[c.lines]:[])]);
      this.sql(finish?'INSERT INTO verification_changes VALUES(?,?,?,?,?)':'INSERT INTO patch_changes VALUES(?,?,?,?,?)')
        .run(row.id,stage,observed,JSON.stringify(items),JSON.stringify([...tickets.values()]));
    }
    protectedChanges(id){
      const patch=this.patchDependency(id);
      const reports=this.sql(`SELECT c.stage,c.observed,c.items,c.compilers FROM ${patch?'patch_changes':'verification_changes'} c
        JOIN jobs j ON j.id=c.id WHERE j.owner=? AND c.id=? ORDER BY c.observed,c.rowid`).all(owner,id);
      if(!reports.length)return;
      const guard=(patch?this.patchDependency(id,true):this.verification(id,true))?.guard;
      if(!guard)return;
      return reports.map(({stage,observed,items,compilers})=>({
        stage,observed,compilerTickets:JSON.parse(compilers),
        files:JSON.parse(items).map(([index,metadata,change,lines])=>{
          const {side,path}=guard.files[index];
          return {side,path:path+(metadata?'.meta':''),change,...(lines?{lines}:{})};
        })
      }));
    }
    finalizing(row){
      if(row.kind==='edit')return row.state==='finishing'&&row.requested==='compile';
      if(row.kind!=='migration')return false;
      if(row.state==='finishing')return row.requested==='final';
      // A failed acquisition may also be restoring the listener. Only a
      // migration which actually granted a source window can be finishing.
      return row.state==='running'&&!!this.window(row.id)?.loaded&&
        ['checking_restore','restoring','restored'].includes(this.listener(row.id)?.stage);
    }
    verificationParent(mask,who=owner){
      const edits=this.jobRows().filter(r=>r.finished===null&&r.owner===who&&(r.mask&mask)&&
        ['edit','migration','write'].includes(r.kind));
      if(edits.length===1&&this.finalizing(edits[0]))return edits[0];
    }
    heldFinish(id,mask,who=owner){
      const row=this.mine(id,who);
      if(row.state!=='held'||!['edit','migration'].includes(row.kind)||!(row.mask&mask))
        throw Error('Combined submission requires a held exclusive edit or migration in the verification scope.');
      return row;
    }
    autoBuild(id){
      const parent=this.heldFinish(id,3),host=this.listener(id);
      if(parent.mask!==3||Object.keys(roots).length!==2)throw Error('auto needs a paired finish.');
      if(!host)return 3;
      if(host.stage!=='stopped'||!Object.hasOwn(roots,host.side))throw Error('auto needs a settled borrowed listener.');
      return 3&~(1<<Object.keys(roots).indexOf(host.side));
    }
    #activeJobs(){
      return this.sql('SELECT id,seq,owner,mask,kind,state,requested,started FROM jobs WHERE finished IS NULL ORDER BY seq').all();
    }
    // Charge each requested Editor independently. A paired ticket consumes
    // both budgets, but cannot exhaust the last single-side service slot.
    // The admission budget never grants dispatch or changes FIFO rank.
    #atCapacity(active,mask,preparingFor,newPlay,who){
      if(active.length<maxActive)return false;
      const parked=new Set(this.sql(`SELECT j.id FROM jobs j JOIN test_play_requests p USING(id)
        WHERE j.finished IS NULL AND j.state='waiting' AND j.requested='preparing'`).all().map(r=>r.id));
      return Object.keys(roots).some((_,index)=>{
        const role=1<<index;
        if(!(mask&role))return false;
        const lane=active.filter(j=>j.mask&role);
        if(lane.length<maxActive)return false;
        // Count only the parents on this side. One publishing step can
        // still join when all replacement slots are already in use.
        const off=lane.filter(j=>parked.has(j.id)).length;
        const credit=preparingFor?Math.min(maxActive,lane.filter(j=>j.requested==='preparing').length)+(off?1:0):
          newPlay?0:Math.min(off,maxActive);
        if(lane.length<maxActive+credit)return false;
        // A saturated single conversation cannot prevent a second owner
        // from joining the rotation. Never increase the budget recursively.
        if(lane.length===maxActive+credit&&lane[0].owner!==who&&lane.every(j=>j.owner===lane[0].owner))return false;
        return mask!==role||lane.some(j=>j.mask===role);
      });
    }
    // Project only the actual release. A paired waiter behind a busy
    // peer cannot displace independent work on the current side.
    playDemand(ticket){
      const all=this.#activeBlockers(),head=all.find(j=>j.id===ticket);
      if(!head)return true;
      const peers=all.filter(j=>j.id!==ticket);
      return peers.some(j=>j.mask&head.mask&&!j.saving&&
        (j.state==='queued'||j.state==='waiting'&&(j.sealed||!j.requested&&j.retryAt<=Date.now()))&&
        !this.#pendingBlocker(j,peers));
    }
    selectionRoom(lane,control){
      return this.selections.available(lane,control?.id)&&
        !this.#atCapacity(this.#activeJobs(),lane.mask,undefined,lane.play,owner);
    }
    pauseSelection(control,lane,pause,ms=3000){
      return this.#pauseUntil(()=>!this.selections.active(control)||this.selectionRoom(lane,control),pause,ms);
    }
    async waitSelection(id,seal,positions,seconds,pause){
      if(!Number.isSafeInteger(seconds)||seconds<0||seconds>86400)throw Error('Expected 0..86400 seconds.');
      const probe=this.selections.waitProbe(id,seal,positions);
      const deadline=Date.now()+seconds*1000;
      for(;;){
        const reason=probe(seconds>0);
        if(reason)return reason;
        const remaining=deadline-Date.now();
        if(remaining<=0)return 'timeout';
        await this.#pauseUntil(probe,pause,Math.min(3000,remaining));
      }
    }
    #sourceWriters(active,overlap,exclude){
      return active.filter(p=>p.id!==exclude&&(p.mask&overlap)&&['edit','migration','patch','write'].includes(p.kind))
        .map(({seq,kind,mask})=>({seq,kind,mask:mask&overlap}));
    }
    #verificationWriters(active,parent,overlap,host,build,eligible){
      const writers=this.#sourceWriters(active,overlap,parent.id);
      // Publish only the matching role, never another ticket's scene.
      // A plan identifies a candidate. Only a completed handoff proves it.
      if(host&&eligible&&overlap===3&&[1,2].includes(build)){
        const plans=this.sql(`SELECT j.seq,x.id AS exclusiveId FROM jobs j JOIN listener_plans p USING(id)
          LEFT JOIN exclusive_migrations x USING(id)
          WHERE j.finished IS NULL AND j.seq>? AND j.mask=3 AND j.kind='migration'
            AND p.side=? AND p.scene=? AND p.binding=?`).all(parent.seq,host.side,host.scene,Queue.projectBinding);
        for(const {seq,exclusiveId} of plans){
          const w=writers.find(item=>item.seq===seq);
          if(!w)continue;
          w.plannedListener=host.side;
          if(exclusiveId)w.exclusiveListener=true;
        }
      }
      return writers;
    }
    // The plan is read-only. Assume maximum source coverage until the real
    // reservation checks the manifest and takes a new FIFO snapshot.
    previewVerification(spec){
      if(!this.hasListenerChoices)return;
      const active=this.#activeJobs();
      const edits=active.filter(j=>j.owner===owner&&(j.mask&spec.mask)&&['edit','migration','write'].includes(j.kind));
      const parent=edits[0];
      if(edits.length!==1||parent.id!==spec.latest||!['edit','migration'].includes(parent.kind)||
         (parent.state!=='held'&&!this.finalizing(parent)))return;
      const mask=parent.mask&spec.mask,host=parent.kind==='migration'&&this.listener(parent.id);
      if(spec.autoListener&&(mask!==3||parent.state!=='held'||host&&host.stage!=='stopped'))return;
      const build=spec.autoListener?this.autoBuild(parent.id):spec.build;
      return {id:parent.id,seq:parent.seq,mask,allowed:mask&build,
        ...(!host&&spec.acceptListener==='latest'&&editOnlyScope(mask,build,spec.allowHost,spec.autoListener)?
          {withoutListener:'plan'}:{}),
        listener:host?{side:host.side,build,allowHost:spec.allowHost,reuse:spec.autoListener}:undefined,
        writers:this.#verificationWriters(active,parent,mask,host,build,spec.allowHost)};
    }
    confirmsNoListener(link,spec){
      return !!link?.withoutListener&&!link.listener&&!this.listener(link.id)&&spec.acceptListener==='latest'&&
        editOnlyScope(link.mask,spec.build,spec.allowHost,spec.autoListener)&&spec.mask===3&&
        link.allowed===spec.build&&link.guard?.mask===link.allowed&&protectsPair(link.guard);
    }
    listenerSelectionOpen(row){
      return ['queued','waiting'].includes(row.state)&&!row.started&&!row.requested&&
        !this.window(row.id)&&!this.preparation(row.id)?.began;
    }
    // Receipt only. Preserve the submitted choice even when latest resolves
    // to the original finish. Only listener_choices can select another build.
    #listenerRequest(id,requested,via){
      this.sql(`INSERT INTO verification_listener_requests VALUES(?,?,?)
        ON CONFLICT(id) DO UPDATE SET requested=excluded.requested,via=excluded.via`).run(id,requested,via);
    }
    // One owner-approved exception to the listener's exact finish. The peer
    // still compiles under its original manifest. Resolve "latest" exactly
    // once from the original reservation, never from later queue activity.
    acceptListener(id,seq,who=owner,via='accept-listener'){
      if(!this.db.isTransaction)return this.transaction(()=>this.acceptListener(id,seq,who,via));
      this.#selectListener(id,seq,who);
      this.#listenerRequest(id,seq,via);
    }
    #selectListener(id,seq,who){
      const row=this.mine(id,who),link=this.verification(id,true),host=link?.listener;
      if(!this.listenerSelectionOpen(row))
        throw Error('Choose a listener only while your verification is queued, before preparation or admission.');
      if(host?.choice)throw Error('Listener migration already selected for this verification.');
      const roles=Object.keys(roots);
      if(!host)throw Error(link?'Finish #'+link.seq+' borrowed no listener. Cannot select a migration. '+
        'Keep the existing input policy or omit --accept-listener when submitting.':
        'Listener selection requires a verification linked to a paired migration.');
      if(row.mask!==3||link.mask!==3||!host.allowHost||!roles.includes(host.side))
        throw Error('A paired migration and a paired test supporting the borrowed '+host.side+' listener are required.');
      if(host.build!==(3&~(1<<roles.indexOf(host.side)))||link.allowed!==host.build||link.guard?.mask!==link.allowed)
        throw Error('Borrowed '+host.side+' listener. Compile only '+roles.find(role=>role!==host.side)+
          ' with --follow-latest and a protected source on both Editors.');
      requirePair(link.guard);
      if(seq==='latest'){
        const last=listenerWriter(link);
        if(!last)return; // No intervening writer. Keep the original exact listener.
        if(last.plannedListener!==host.side)
          throw Error('Last '+host.side+' writer #'+last.seq+' has no matching paired listener plan. '+
            'No automatic selection. Keep the original exact listener or review the intervening writers.');
        seq=last.seq;
      }
      if(!Number.isSafeInteger(seq)||seq<=link.seq||seq>=row.seq||
         !link.writers?.some(w=>w.seq===seq&&w.mask===3&&w.kind==='migration'))
        throw Error('Select a paired migration listed between the original finish and this verification.');
      const target=this.sql("SELECT id,state FROM jobs WHERE seq=? AND kind='migration' AND mask=3").get(seq);
      if(!target||terminal(target.state)&&target.state!=='succeeded')
        throw Error('Migration #'+seq+' is not an eligible paired migration.');
      this.sql('INSERT INTO listener_choices VALUES(?,?,?,?)').run(id,target.id,seq,Queue.projectBinding);
      if(target.state==='succeeded'&&!this.listenerChoice(id,link).confirmed)
        throw Error('No matching verified listener build from migration #'+seq+'. Original verification unchanged.');
    }
    // A candidate can end or be cancelled before the owner sees the prompt.
    // Test the same restoration evidence without inserting a choice.
    canSuggestListener(row,link,seq){
      if(!this.listenerSelectionOpen(row))return false;
      const target=this.#listenerRecord(link,false,
        "SELECT id AS migration,seq,? AS binding FROM jobs WHERE seq=? AND kind='migration' AND mask=3",
        [Queue.projectBinding,seq]);
      return !!target&&(!terminal(target.state)||target.confirmed);
    }
    listenerChoice(id,link,details=false){
      const pin=this.#listenerRecord(link,details,'SELECT migration,seq,binding FROM listener_choices WHERE id=?',[id]);
      if(pin?.state!=='cancelled'||link.listener.request?.value!=='latest'||!link.versions||
         listenerWriter(link)?.seq!==pin.seq)return pin;
      // Only peel a contiguous suffix of unstarted listener plans from the
      // original FIFO snapshot. start() and beginListener() stamp started
      // atomically with the first write grant or permission to stop Play.
      const skipped=[],side=link.listener.side;
      let source=link.seq;
      for(let i=link.writers.length-1;i>=0;i--){
        const w=link.writers[i];
        if(w.seq<=link.seq||!(w.mask&~link.allowed))continue;
        if(w.kind!=='migration'||w.mask!==3||w.plannedListener!==side)return pin;
        const unused=this.sql(`SELECT j.id FROM jobs j JOIN listener_plans p ON p.id=j.id
          JOIN listener_handoffs original ON original.id=? JOIN listener_choices c ON c.id=?
          WHERE j.seq=? AND j.mask=3 AND j.kind='migration' AND j.state='cancelled'
            AND j.code=130 AND j.finished IS NOT NULL AND j.started IS NULL AND j.child IS NULL
            AND p.binding=? AND c.binding=p.binding AND p.side=original.side AND p.scene=original.scene
            AND NOT EXISTS(SELECT 1 FROM edit_holds WHERE id=j.id)
            AND NOT EXISTS(SELECT 1 FROM listener_handoffs WHERE id=j.id)
            AND NOT EXISTS(SELECT 1 FROM editor_compilers WHERE id=j.id)
            AND NOT EXISTS(SELECT 1 FROM native_operations WHERE id=j.id)
            AND NOT EXISTS(SELECT 1 FROM refresh_windows WHERE id=j.id AND loaded IS NOT NULL)`)
          .get(link.id,id,w.seq,Queue.projectBinding);
        if(!unused){source=w.seq;break;}
        if(!skipped.length&&unused.id!==pin.id)return pin;
        skipped.push(w.seq);
      }
      if(!skipped.length)return pin;
      // The first remaining writer is a barrier even if it failed, is
      // parked, or has no receipt. Never search past it for an older build.
      const prior=this.#listenerRecord(link,true,
        'SELECT id AS migration,seq,? AS binding FROM jobs WHERE seq=?',[Queue.projectBinding,source]);
      if(!prior?.confirmed||!prior.assemblies||!prior.version||
         source===link.seq&&(prior.id!==link.id||prior.version!==link.versions[side]))return pin;
      return details?{...prior,skipped}:{id:prior.id,seq:source,state:prior.state,confirmed:true,skipped};
    }
    #listenerRecord(link,details,source,params){
      const selected=this.sql(`SELECT l.migration AS id,l.seq,j.state,
        CASE WHEN j.state='succeeded' AND j.code=0 AND j.finished IS NOT NULL AND j.kind='migration' AND j.mask=3
          AND original.stage='restored' AND h.stage='restored' AND original.side=h.side AND h.side=?
          AND h.editor_pid=original.editor_pid AND h.scene=original.scene AND l.binding=b.binding AND b.binding=?
          THEN 1 ELSE 0 END AS confirmed,h.editor_pid AS pid,h.scene,b.version,b.assemblies
        FROM (${source}) l LEFT JOIN jobs j ON j.id=l.migration AND j.seq=l.seq
        LEFT JOIN listener_handoffs original ON original.id=?
        LEFT JOIN listener_handoffs h ON h.id=j.id LEFT JOIN listener_builds b ON b.id=j.id`)
        .get(link.listener.side,Queue.projectBinding,...params,link.id);
      if(!selected)return;
      const {seq,state,confirmed,pid,scene,version,assemblies}=selected;
      return {id:selected.id,seq,state,confirmed:!!confirmed,...(details&&confirmed?{pid,scene,version,assemblies}:{})};
    }
    // A test can yield both Editors for an offline build. Only the current
    // restored listener started during that yield may be proposed. Do not
    // reinterpret latest, walk past a writer, or change an existing pin.
    preparedListener(id,link){
      const host=link?.listener,guard=link?.guard,roles=Object.keys(roots);
      if(!host?.allowHost||host.choice||!['original','latest'].includes(host.request?.value)||
         link.mask!==3||!roles.includes(host.side)||host.build!==(3&~(1<<roles.indexOf(host.side)))||
         link.allowed!==host.build||guard?.mask!==host.build||!protectsPair(guard)||listenerWriter(link)||
         !roles.every(side=>guard.versions[side]===link.versions?.[side]))return;
      const target=this.#listenerRecord(link,true,`SELECT m.id AS migration,m.seq,plan.binding
        FROM jobs j JOIN test_preparations p ON p.id=j.id
        JOIN listener_origins o ON o.side=? JOIN jobs m ON m.id=o.id
        JOIN listener_plans plan ON plan.id=m.id AND plan.side=o.side AND plan.scene=o.scene
        JOIN listener_plans original ON original.id=? AND original.binding=plan.binding
          AND original.side=plan.side AND original.scene=plan.scene
        JOIN listener_handoffs h ON h.id=m.id AND h.editor_pid=o.editor_pid AND h.scene=o.scene
        WHERE j.id=? AND j.mask=3 AND j.started IS NULL AND j.finished IS NULL
          AND p.phase='returned' AND m.seq>j.seq AND m.started BETWEEN p.began AND p.ended`,[host.side,link.id,id]);
      if(!target?.confirmed||!target.version||!target.assemblies)return;
      const listener={side:host.side,fromSeq:link.seq,requested:host.request.value,...target};
      return {listener,files:[],digest:digest(JSON.stringify([Queue.projectBinding,id,link.id,guard,listener]))};
    }
    // Record only a verified final compile. Never hold a transaction while
    // hashing DLLs, and never make restoring Play depend on the optional proof.
    captureListener(parent,read){
      const host=this.listener(parent);
      if(host?.stage!=='stopped')return;
      const automatic=this.sql(`SELECT 1 FROM verification_reuse r JOIN verification_links v USING(id)
        JOIN jobs j USING(id) WHERE v.parent=? AND j.state='queued' AND v.versions IS NULL`).get(parent);
      // A queued owner can still select this build after restoration. Only
      // scan the listener if a protected successor exists in this interval.
      // A paired exclusive update uses the same final compile and listener
      // handoff. Exclusivity only changes who may write before that compile.
      const eligible=this.sql(`SELECT 1 FROM verification_links v
        JOIN verification_listeners l USING(id) JOIN verification_policies p USING(id) JOIN jobs j USING(id)
        JOIN jobs m ON m.id=? LEFT JOIN listener_choices c ON c.id=j.id
        LEFT JOIN verification_listener_requests r ON r.id=j.id
        WHERE j.finished IS NULL AND v.mask=3 AND (m.seq<j.seq OR
          (m.seq>j.seq AND c.id IS NULL AND r.requested IN ('original','latest') AND
            EXISTS(SELECT 1 FROM test_preparations t WHERE t.id=j.id AND m.started>=t.began
              AND (t.ended IS NULL OR m.started<=t.ended))))
        AND p.allowed=l.build AND l.build IN (1,2) AND l.allow_host=1 AND l.side=?
        AND ((v.seq<m.seq AND (c.id IS NULL OR c.migration=m.id))
          OR (r.requested='latest' AND c.binding=? AND c.seq>m.seq AND
            (m.id=v.parent OR (v.seq<m.seq AND EXISTS(SELECT 1 FROM json_each(p.writers) w
              WHERE json_extract(w.value,'$.seq')=m.seq AND json_extract(w.value,'$.plannedListener')=l.side)))))
        AND (SELECT count(*) FROM json_each(p.guard,'$.versions'))=2`).get(parent,host.side,Queue.projectBinding);
      if(!automatic&&!eligible)return;
      const compilers=this.compilers(parent,false);
      const verified=side=>compilers.some(c=>c.side===side&&c.phase==='succeeded'&&c.editorCheck==='verified'&&!c.pid&&c.finishedAt);
      const paired=eligible&&Object.keys(roots).every(verified);
      if(!paired&&(!automatic||!verified(host.side)))return;
      let hash;
      try{hash=read(host.side);}catch{return;}
      if(typeof hash!=='string'||!/^[a-f0-9]{64}$/.test(hash))return;
      if(automatic)this.sql(`UPDATE verification_reuse SET assemblies=? WHERE assemblies IS NULL
        AND id IN (SELECT id FROM verification_links WHERE parent=? AND versions IS NULL)`).run(hash,parent);
      if(paired)return {side:host.side,assemblies:hash};
    }
    // Preview and commit use the same conditions. Only commit holds the
    // writer lock, including the loss of the old worker's dispatch grant.
    exchangeable(id,mask){
      const row=this.mine(id),ready=row.state==='ready',at=Date.now(),seal=this.window(id);
      if(!['edit','migration','patch'].includes(row.kind)||row.started!==null||row.child!==null||
         row.finished!==null||!['queued','waiting','ready'].includes(row.state)||
         seal?.pending||seal?.loaded!=null||!alive(row.pid)||this.reloadInfo(id)?.pending||
         (ready?(row.kind==='patch'||!seal||!(Number(row.requested)>at)):row.requested!==null))
        throw Error('Cannot exchange this ticket. Check status. Use only your unstarted queued, waiting or untaken ready write request.');
      const budget=row.kind==='patch'?automaticWindow(this,row,at):offerWindow(this,row,at);
      if(!ready&&at>=(budget?.deadline??row.created+holdLimit))
        throw Error('The exchange window expired. Check the original ticket.');
      if(this.sql(`SELECT 1 FROM test_preparations WHERE ticket=$id
          UNION ALL SELECT 1 FROM preparation_turns WHERE ticket=$id
          UNION ALL SELECT 1 FROM native_operations WHERE id=$id
          UNION ALL SELECT 1 FROM listener_handoffs WHERE id=$id
          UNION ALL SELECT 1 FROM patch_batches WHERE id=$id OR parent=$id
          UNION ALL SELECT 1 FROM section_patches WHERE id=$id
          UNION ALL SELECT 1 FROM patch_dependencies d JOIN jobs j USING(id) WHERE d.parent=$id AND j.finished IS NULL
          UNION ALL SELECT 1 FROM verification_links v JOIN jobs j USING(id) WHERE v.parent=$id AND j.finished IS NULL
          UNION ALL SELECT 1 FROM listener_choices c JOIN jobs j USING(id) WHERE c.migration=$id AND j.finished IS NULL`).get({$id:id}))
        throw Error('Cannot exchange a linked ticket. Check its preparation, listener, section or dependent verification first.');
      const conflict=this.sql("SELECT seq FROM jobs WHERE id<>? AND owner=? AND finished IS NULL "+
        "AND kind IN ('write','edit','migration') AND (mask & ?)<>0 ORDER BY seq LIMIT 1").get(id,owner,mask);
      if(conflict)throw Error('Cannot exchange into the scope of existing edit batch #'+conflict.seq+'.');
      return row;
    }
    create(request){
      const {kind,mask,version,token,who=owner,file,args=[],followFinish=false,test,retryCases,playMask,build,allowHost,autoListener,acceptListener,latest,guard,finishWith,expectedFinish,afterPatch,sectionPlan,afterSection,patchFiles,writeFiles,independent,requireAll,trackPreparation=false,preparingFor,refreshFor,prepare,exportProduct,offer,exclusiveListener=false,listener,replaceEdit,exchange,ifNoWriters}=request;
      if(exclusiveListener&&(kind!=='migration'||mask!==3))throw Error('Expected a paired exclusive listener handoff.');
      if(!Number.isInteger(mask)||mask<=0||(mask&allMask)!==mask)throw Error('Unknown Editor scope.');
      if(requireAll&&(!latest||!guard||guard.mask!==mask||build!==mask))
        throw Error('--require-all needs protected sources and explicit recompilation on every test Editor. No test submitted.');
      const runs=new Set(JSON.stringify(args).toLowerCase().match(/run-[0-9a-f]{32}/g)??[]);
      if(runs.size>32)throw Error('At most 32 run directories per ticket.');
      // A different compile policy does not make the same invocation a
      // different test. Keep only the digest, never its private arguments.
      const signature=followFinish?digest(JSON.stringify([kind,file,args])):undefined;
      const tool=typeof file==='string'&&path.isAbsolute(file)?toolKey(file):undefined;
      // dispatchSpec supplies exportProduct only for a registered, fixed
      // one-role Edit action with a dependency seal and its own compilation.
      const combined=tool&&build===mask&&mask!==3&&!test&&!offer&&!prepare&&!allowHost&&exportProduct;
      const id=exchange?.next??randomUUID();
      return this.transaction(()=>{
        // Writers may have arrived during the disk scan. The second check
        // shares the insertion transaction. No worker or receipt exists yet.
        if(ifNoWriters)this.sourceWriters(mask,true);
        if(exchange){
          if(who!==owner||!exchange.previous||!exchange.next||exchange.previous===id||replaceEdit||
             test||followFinish||finishWith||afterPatch||afterSection||sectionPlan||preparingFor||prepare||
             !(kind==='patch'&&!offer&&version&&!listener||['edit','migration'].includes(kind)&&offer===true))
            throw Error('Exchange only into an independent patch or a new edit offer.');
          const old=this.exchangeable(exchange.previous,mask);
          if(!this.complete(old.id,'cancelled',{code:130,reason:'Replaced before dispatch by '+kind+' ticket '+id+'.'},[old.state]))
            throw Error('Ticket changed during exchange. Check the original ticket.');
        }
        let patch;
        if(afterPatch!==undefined){
          patch=this.mine(afterPatch,who);
          if(!test||followFinish||finishWith||latest||retryCases||autoListener||!build||
             patch.kind!=='patch'||!patch.version||(mask&build&patch.mask)!==patch.mask)
            throw Error('--after-patch needs your patch and an explicit verification compiling every patched Editor.');
          if(!['queued','waiting','checking','running','succeeded'].includes(patch.state))
            throw Error('Patch #'+patch.seq+' is '+patch.state+'. No test queued.');
        }
        if(replaceEdit){
          const pending=this.mine(replaceEdit.id);
          const offer=this.sourceWindow(pending);
          if(kind!=='write'||who!==owner||pending.mask!==mask||!offer||offer.migration!==replaceEdit.migration||
             !this.complete(pending.id,'cancelled',{code:130,reason:'Replaced before dispatch by source batch '+id+'.'},
               ['queued','waiting']))throw Error('Source window unavailable. Keep the original edit and check status.');
        }
        // The parent worker can only observe the final request together with
        // its FIFO successor. Any admission or insert error rolls back both.
        if(autoListener&&(!finishWith||mask!==3||!allowHost||requireAll||this.autoBuild(finishWith)!==build))
          throw Error('auto needs the same paired finish, test and listener policy. No test queued.');
        if(finishWith!==undefined){
          const parent=this.heldFinish(finishWith,mask,who);
          if(!followFinish||test!==true||!build||latest&&latest!==finishWith)
            throw Error('Combined submission requires a verification of this finish.');
          if(parent.kind==='migration')this.#beginMigrationPass(finishWith,'final',who);
          else this.finishEdit(finishWith,true,who);
        }
        const active=this.#activeJobs();
        const edits=active.filter(job=>job.owner===who&&['edit','migration','write'].includes(job.kind)&&(job.mask&mask));
        if((latest||guard)&&(!latest||!followFinish||!guard?.files?.length||!guard.mask||!test||!build||
           edits.length!==1||edits[0].id!==latest||(guard.mask&mask&build&edits[0].mask)!==guard.mask))
          throw Error('--follow-latest requires the specified active finish and a protected source manifest. No test submitted.');
        if(finishWith!==undefined&&(edits.length!==1||edits[0].id!==finishWith))
          throw Error('Cannot bind this verification to exactly one edit batch.');
        // A possibly asynchronous check ran outside the transaction. Never
        // silently switch to another finish or an unbound test on return.
        if(expectedFinish&&(!followFinish||edits.length!==1||edits[0].id!==expectedFinish||!this.finalizing(edits[0])))
          throw Error('Original finish changed while checking prerequisites. No test queued. Check the finish result before submitting a new test.');
        if(followFinish&&!edits.length)return;
        let earlierTest;
        if(preparingFor){
          const p=this.activePreparation(preparingFor,who);
          if(!p||test||(p.mask&mask)!==mask)throw Error('No active preparation in this scope.');
          // A later edit may still be queued between builder steps, or
          // already finishing when a product lock wakes the first compiler.
          // Only enqueue a scoped turn. An occupied Editor still blocks claim,
          // including a failed finish returning to held or review.
          if(edits.length&&!active.some(j=>j.id===p.ticket)){
            const order=this.read(preparingFor).seq;
            const firstCompile=(kind==='compile'||combined&&p.product===combined)&&
              !p.ticket&&p.phase==='building'&&p.observed==null;
            // The offline stage may outlast a later edit. Its first
            // publisher can wait behind a sealed final pass just as the
            // first compile can. #linkPreparation enforces scope and quota.
            const publisher=kind==='edit'&&offer&&p.phase==='publishing';
            if(edits.every(j=>j.seq>order&&(
              j.state==='queued'&&j.kind!=='write'&&j.started===null&&j.requested===null&&!this.window(j.id)||
              (firstCompile||publisher)&&this.finalizing(j))))earlierTest=order;
          }
          // A parked test may need an independent publisher even at capacity.
          // Extra capacity alone never changes dispatch order.
          if(active.length>=maxActive&&active.some(j=>j.id===p.ticket))
            throw Error('Preparation already has an active ticket at capacity.');
        }
        const full=this.#atCapacity(active,mask,preparingFor,playMask&&!finishWith,who);
        if(refreshFor){
          const {parent:origin,side,began}=refreshFor;
          if(kind!=='compile'||preparingFor||test||mask!==(1<<Object.keys(roots).indexOf(side))||
             !Object.hasOwn(roots,side)||who!==owner)throw Error('Invalid preparation refresh.');
          if(full||edits.length||
             this.sql(`SELECT 1 FROM preparation_refreshes r JOIN jobs j USING(id)
               WHERE r.side=? AND j.finished IS NULL`).get(side)||!this.#needsRefresh(origin,side,began))return;
        }
        const parent=earlierTest?undefined:edits[0];
        if(request.selection){
          if(who!==owner||exchange||finishWith||preparingFor||afterPatch||!runs.has(args[0])||runs.size!==1)
            throw Error('Invalid test selection binding.');
          this.selections.bind(request.selection,id,request,parent,full);
        }
        if(full)
          throw Error('Queue is full. Inspect status before submitting again.');
        if(parent){
          if(!followFinish||edits.length!==1||test!==true||!build||!this.finalizing(parent))
            throw Error('Finish your existing edit batch before starting another job.'+
              (['queued','waiting','ready'].includes(parent.state)&&!parent.started&&['patch','edit','migration'].includes(kind)?
                ' Check plan replace '+parent.id+' patch '+(mask===3?'both':Object.keys(roots)[Math.log2(mask)])+' before exchanging an unstarted write.':''));
          const siblings=this.sql(`SELECT v.id,r.signature FROM verification_links v JOIN jobs j ON j.id=v.id
            LEFT JOIN verification_requests r ON r.id=v.id WHERE v.parent=? AND j.finished IS NULL`).all(parent.id);
          const duplicate=siblings.find(r=>r.signature===signature);
          if(duplicate)throw Error('This verification is already queued for this finish. Check '+duplicate.id+'.');
          // An existing supervisor can still be running the single-child
          // protocol. Only the worker that granted the edit knows how it settles.
          if(siblings.length&&(siblings.some(r=>!r.signature)||!this.sql(`SELECT 1 FROM verification_workers w
            JOIN jobs j USING(id) WHERE w.id=? AND w.pid=j.pid`).get(parent.id)))
            throw Error('This finish uses an older queue worker. Wait for it to finish before submitting another test.');
        }
        if(kind==='write'&&this.writeBlocker(mask)){
          if(replaceEdit)throw Error('Source window closed. Keep the original edit.');
          return null;
        }
        const now=Date.now();
        this.sql(`INSERT INTO jobs(id,owner,kind,mask,proof,state,created,version)
          VALUES(?,?,?,?,?,?,?,?)`)
          .run(id,who,kind,mask,digest(token),kind==='write'?'held':'queued',now,version);
        if(kind!=='write')registerTurn(this,id,turnPolicy(request,!!parent,request.observer));
        if(kind==='write'&&writeFiles)this.reserveTargets(id,who,writeFiles);
        // Retain only a role/path/base digest per queued target. Neither
        // the source text nor the proposed replacements leave the pipe.
        if(kind==='patch'&&patchFiles&&!afterSection)
          for(const file of patchFiles)this.sql('INSERT INTO pending_patch_inputs VALUES(?,?)').run(id,patchKey(file));
        if(independent){
          if(kind!=='patch'||!patchFiles?.length||sectionPlan||afterSection||preparingFor)
            throw Error('Only an ordinary patch can declare independent source changes.');
          this.sql('INSERT INTO independent_patches(id,targets) VALUES(?,?)').run(id,patchTargets(patchFiles));
        }
        if(sectionPlan||afterSection){
          if(kind!=='patch'||!sectionPlan||sectionPlan.section!==afterSection?.id||sectionPlan.owner!==who||
             sectionPlan.version!==version||sectionPlan.side!==afterSection.role||sectionPlan.selection!==afterSection.selection||
             preparingFor||afterPatch)throw Error('Section follow-up must be its own bound patch.');
          parkSectionPatch(this,id,sectionPlan);
        }
        if(patch){
          this.sql('INSERT INTO patch_dependencies VALUES(?,?,?,?,?)').run(id,patch.id,patch.seq,patch.mask,patch.version);
          if(patch.state==='succeeded'&&!this.patchDependency(id).confirmed)
            throw Error('No verified publication receipt for patch #'+patch.seq+'. No test queued.');
        }
        if(kind==='patch'||kind==='compile'||kind==='edit'||kind==='migration'||kind==='automation'||test)
          this.sql('INSERT INTO admission_progress VALUES(?,0,?,NULL)').run(id,now);
        if(tool)this.sql('INSERT INTO job_tools VALUES(?,?,?)').run(id,tool,!test?'action':retryCases?'exact':'test');
        if(exclusiveListener)this.sql('INSERT INTO exclusive_migrations VALUES(?)').run(id);
        if(kind==='migration'&&mask===3&&listener)
          this.sql('INSERT INTO listener_plans VALUES(?,?,?,?)').run(id,listener.side,listener.scene,Queue.projectBinding);
        if(test&&playMask){
          if(!Number.isInteger(playMask)||playMask<1||playMask>mask||(playMask&mask)!==playMask)
            throw Error('Play notices require a subset of the registered test roles.');
          this.sql('INSERT INTO test_play_requests VALUES(?,?)').run(id,playMask);
          // A paired test can depend on an existing host without starting
          // Play there. Keep this advisory role out of the action mask.
          if(allowHost&&mask===3&&playMask!==mask)
            this.sql('INSERT INTO test_listener_requests VALUES(?,?)').run(id,mask&~playMask);
        }
        if(trackPreparation&&test)this.sql('INSERT INTO test_preparations(id) VALUES(?)').run(id);
        if(refreshFor)this.sql('INSERT INTO preparation_refreshes VALUES(?,?,?,?)')
          .run(id,refreshFor.parent,refreshFor.side,refreshFor.began);
        if(preparingFor){
          this.#linkPreparation(preparingFor,id,mask,kind,tool&&!build&&!allowHost&&kind!=='open',offer,prepare,combined);
          if(earlierTest&&this.preparationOrder(id)!==earlierTest)
            throw Error('Finish your existing edit batch before starting another job. No eligible preparation turn.');
        }
        if(parent){
          const overlap=parent.mask&mask;
          this.sql('INSERT INTO verification_links(id,parent,seq,mask) VALUES(?,?,?,?)')
            .run(id,parent.id,parent.seq,overlap);
          this.sql('INSERT INTO verification_requests VALUES(?,?)').run(id,signature);
          // Preserve the restoration obligation even if the parent finishes
          // before the submitter prints its receipt. This grants no Play access.
          const host=parent.kind==='migration'&&this.listener(parent.id);
          if(host)this.sql('INSERT INTO verification_listeners VALUES(?,?,?,?)')
            .run(id,host.side,build,Number(allowHost===true));
          if(host&&guard&&acceptListener===undefined)this.#listenerRequest(id,'original',finishWith?'finish':'verify');
          if(host&&autoListener)this.sql('INSERT INTO verification_reuse(id) VALUES(?)').run(id);
          // Snapshot possible writers in the same transaction that reserves
          // the real queue position. A writer can still cancel or change nothing.
          const writers=this.#verificationWriters(active,parent,overlap,host,build,
            allowHost&&guard?.mask===build&&protectsPair(guard));
          if(request.preflight){
            const conflicts=finishConflicts(request,{seq:parent.seq,mask:overlap,allowed:guard?.mask??0,writers,
              listener:host&&{side:host.side,build,allowHost}},Object.keys(roots));
            if(conflicts.length)throw Error(conflicts.map(c=>c.reason).join(' ')+
              (finishWith?' Finish not sent. Original edit still held.':'')+' No test queued.');
          }
          if(writers.length||guard)this.sql('INSERT INTO verification_policies(id,writers,guard,allowed,files) VALUES(?,?,?,?,?)')
            .run(id,JSON.stringify(writers),guard?JSON.stringify(guard):null,guard?.mask??0,guard?.files.length??0);
          const via=finishWith?'finish':'verify';
          if(acceptListener==='latest'&&!host){
            // A plan is not a handoff. With no actual loan the option has
            // nothing to select. Preserve the exact mask and all FIFO risks.
            if(!editOnlyScope(overlap,build,allowHost,autoListener)||guard?.mask!==build)
              throw Error('Finish #'+parent.seq+' borrowed no listener. Use a paired finish with --follow-latest, '+
                'a protected source on each Editor and the requested compile scope, or omit --accept-listener.');
            requirePair(guard);
            this.sql('INSERT INTO verification_without_listener VALUES(?,?)').run(id,via);
          }else if(acceptListener!==undefined)this.acceptListener(id,acceptListener,who,via);
        }else if(acceptListener!==undefined)throw Error('Listener selection needs a protected paired finish.');
        if(kind==='write'){
          this.sql('UPDATE jobs SET started=? WHERE id=?').run(now,id);
          startHold(this,id,now);
        }
        for(const run of runs)this.sql('INSERT INTO job_runs(id,run) VALUES(?,?)').run(id,run);
        return id;
      });
    }
    #linkPreparation(parent,ticket,mask,kind,action,offer,prepare,combined){
      const p=this.preparation(parent);
      this.sql('UPDATE test_preparations SET ticket=? WHERE id=?').run(ticket,parent);
      // Bind only a step of a product identified by the original admission
      // check. A builder's progress report cannot add a product or a role.
      const issues=JSON.parse(p.issues);
      const product=p.product??(prepare&&new Set(issues.map(i=>i.product)).size===1?issues[0].product:null);
      if(!product)return;
      const scope=Object.keys(roots).reduce((bits,side,index)=>
        issues.some(i=>i.side===side&&i.product===product)?bits|(1<<index):bits,0);
      if((mask&scope)!==mask)return;
      const building=p.phase==='building'&&p.observed==null;
      const step=building&&combined===product?'compile-export':
        building&&kind==='compile'?'compile':
        action&&(prepare||building)?'action':
        p.phase==='publishing'&&kind==='edit'&&offer?'publish':null;
      if(!step)return;
      // One turn per product, step and affected role, including retries.
      // Retain the charge until the parent expires, even if a child ages out.
      // One sealed export consumes both original allocations. The converse
      // matters on a worker upgrade after a split builder has already run.
      const overlap=step==='compile-export'?['compile','action']:
        step==='compile'||step==='action'?['compile-export',step]:[step,step];
      this.sql(`INSERT INTO preparation_turns(parent,ticket,product,step,mask)
        SELECT ?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM preparation_turns
          WHERE parent=? AND product=? AND step IN (?,?,?) AND (mask & ?)<>0)`)
        .run(parent,ticket,product,step,mask,parent,product,step,...overlap,mask);
    }
    preparationOrder(id){
      if(this.hasTurns)return this.sql(`SELECT origin.seq FROM jobs j ${turnJoin}
        WHERE j.id=? AND j.finished IS NULL`).get(id)?.seq??undefined;
    }
    preparation(id){
      return this.sql('SELECT * FROM test_preparations WHERE id=?').get(id);
    }
    // Capture only the jobs which took a shared side while this test
    // was yielding. Never promote an arbitrary later ticket to a predecessor.
    #rejoinAdmission(id,now){
      this.sql('DELETE FROM admission_returns WHERE id=?').run(id);
      this.sql('UPDATE admission_progress SET through=max(through,?) WHERE id=?').run(now,id);
      this.sql(`INSERT INTO admission_returns(id,blocker,since)
        SELECT w.id,h.id,? FROM jobs w JOIN jobs h ON h.seq>w.seq AND (w.mask & h.mask)<>0
        WHERE w.id=? AND w.started IS NULL AND w.state='queued' AND w.requested IS NULL
        AND h.finished IS NULL AND h.kind NOT IN ('write','probe')
        AND h.state IN ('checking','running','ready','held','finishing')`).run(now,id);
    }
    preparationRecheck(id){
      return this.sql('SELECT ticket,seq,kind,began,elapsed FROM preparation_rechecks WHERE id=?').get(id);
    }
    // Only an unstarted source-only mismatch in the currently recorded
    // builder action can be signalled back to the independent builder.
    buildingInput(ticket){
      return this.sql(`SELECT j.id FROM test_preparations p JOIN jobs j ON j.id=p.id
        JOIN jobs c ON c.id=p.ticket WHERE p.ticket=? AND j.owner=? AND c.owner=j.owner
        AND j.state='waiting' AND j.requested='preparing' AND c.started IS NULL AND c.child IS NULL
        AND p.phase='building' AND p.product IS NOT NULL AND p.observed IS NULL AND p.ended IS NULL
        AND (c.mask & p.mask)=c.mask`).get(ticket,owner);
    }
    // Called only after the builder returned the agreed status. Do not
    // infer a safe retry from stderr, an arbitrary failure, or elapsed time.
    recheckPreparation(id,token){
      return this.transaction(()=>{
        const p=this.activePreparation(id);
        if(!p?.ticket||this.buildingInput(p.ticket)?.id!==id)return;
        const c=this.read(p.ticket);
        if(c.state!=='stale'||c.code!==75)return;
        const issues=JSON.parse(p.issues);
        if(this.preparationRecheck(id)||!issues.length||issues.some(i=>i.reason!=='inputs-changed')||
           !issues.some(i=>i.product===p.product))return {retry:false,seq:c.seq,issues};
        if(!this.sql(`UPDATE jobs SET state='queued',requested=NULL,reason='Rechecking inputs after unstarted preparation'
          WHERE id=? AND proof=? AND pid=? AND started IS NULL AND child IS NULL`).run(id,digest(token),process.pid).changes)return;
        this.sql('INSERT INTO preparation_rechecks VALUES(?,?,?,?,?,?)')
          .run(id,c.id,c.seq,c.kind,p.began,Math.max(0,Date.now()-p.began));
        // Reacquire in original order, revalidate the entry and protected
        // inputs, then use normal preparation only if still necessary.
        this.sql("UPDATE test_preparations SET phase='rechecking',began=NULL,ended=NULL WHERE id=?").run(id);
        this.#rejoinAdmission(id,Date.now());
        return {retry:true};
      });
    }
    preparationError(id,side,product,now=Date.now()){
      if(!this.hasFailedInputs)return;
      const p=this.activePreparation(id);
      if(!p||!JSON.parse(p.issues).some(i=>i.side===side&&i.product===product))return;
      return this.recentCompilerError(side,now);
    }
    // Only the current notice can identify a verified, fully restored
    // failure. Never expose another caller's arguments or diagnostics.
    recentCompilerError(side,now=Date.now()){
      if(!this.hasFailedInputs)return;
      const row=this.sql(`SELECT f.stamp,f.editor,j.seq,j.kind,j.mask,n.observed FROM compiler_failed_inputs f
        JOIN compiler_notices n USING(side,id) JOIN jobs j ON j.id=f.id
        WHERE f.side=? AND j.state='failed' AND j.code=1 AND n.report IS NOT NULL
        AND n.observed>? AND n.observed<=?`).get(side,now-120000,now);
      if(row)return {...row,until:row.observed+120000};
    }
    // Only an unconsumed C# write warrants an extra refresh. A compiler
    // attempt suppresses redundant work, never authorizes a Play session.
    #needsRefresh(parent,side,began){
      const p=this.activePreparation(parent);
      return p&&p.began===began&&this.sql(`SELECT 1 FROM source_receipts r JOIN jobs w ON w.id=r.id
        WHERE r.side=? AND r.path LIKE '%.cs' AND w.state='succeeded' AND w.finished<=? AND w.finished>coalesce((
          SELECT max(started) FROM editor_compilers WHERE side=? AND phase IN ('succeeded','failed')
        ),0) LIMIT 1`).get(side,began,side);
    }
    #retireRefresh(id,token){
      const row=this.sql('SELECT * FROM preparation_refreshes WHERE id=?').get(id);
      if(!row||!this.ownsWorker(id,token)||this.#needsRefresh(row.parent,row.side,row.began))return false;
      return this.complete(id,'cancelled',{code:130,reason:'Preparation ended or a compiler already covered the pending writes.'},
        ['queued','waiting','checking']);
    }
    activePreparation(id,who=owner){
      return this.sql(`SELECT p.* FROM test_preparations p JOIN jobs j ON j.id=p.id
        WHERE p.id=? AND j.owner=? AND j.state='waiting' AND j.requested='preparing'
        AND p.began IS NOT NULL AND p.ended IS NULL`).get(id,who);
    }
    beginPreparation(id,token,mask,issues){
      return this.transaction(()=>{
        const row=this.read(id);
        if(row.state!=='checking'||!this.reloadable(id,token)||!mask||(row.mask&mask)!==mask||
           !this.window(id)||this.window(id).loaded!==null)return false;
        if(!this.sql(`UPDATE test_preparations SET began=?,mask=?,issues=?,phase='preparing',ticket=NULL,product=NULL,observed=NULL,total=NULL,updated=NULL
          WHERE id=? AND began IS NULL`).run(Date.now(),mask,JSON.stringify(issues),id).changes)return false;
        // Relinquish the reservation AND the writer seal before invoking project code.
        this.unseal(id);
        this.sql(`UPDATE jobs SET state='waiting',requested='preparing',
          reason='Preparing test inputs. No Editor reserved by this ticket.' WHERE id=?`).run(id);
        return true;
      });
    }
    endPreparation(id,token){
      return this.transaction(()=>{
        if(!this.activePreparation(id)||!this.sql(`UPDATE jobs SET state='queued',requested=NULL,reason=''
          WHERE id=? AND proof=? AND pid=? AND started IS NULL AND child IS NULL`).run(id,digest(token),process.pid).changes)
          return false;
        const now=Date.now();
        this.sql("UPDATE test_preparations SET ended=?,phase='returned' WHERE id=?").run(now,id);
        this.#rejoinAdmission(id,now);
        return true;
      });
    }
    checkCleanup(run){
      if(!/^run-[0-9a-f]{32}$/i.test(run))throw Error('Expected a verification run identifier.');
      const row=this.sql(`SELECT j.id FROM jobs j JOIN job_runs r ON j.id=r.id
        WHERE j.finished IS NULL AND r.run=? LIMIT 1`).get(run.toLowerCase());
      if(row)throw Error('Run is still referenced by Editor ticket '+row.id);
      this.selections?.protect(run.toLowerCase());
    }
    reloadInfo(id){
      const row=this.sql('SELECT generation,source,at,nonce IS NOT NULL AS pending FROM worker_reloads WHERE id=?').get(id);
      if(!row)return;
      const baseline=this.hasReloadPasses?this.sql('SELECT baseline FROM worker_reload_passes WHERE id=?').get(id)?.baseline:0;
      return {...row,pending:!!row.pending,consecutive:row.generation-(baseline??0)};
    }
    reloadable(id,token){
      return this.sql("SELECT 1 FROM jobs WHERE id=? AND pid=? AND owner=? AND proof=? AND started IS NULL "+
        "AND child IS NULL AND requested IS NULL AND state IN ('queued','waiting','checking')").get(id,process.pid,owner,digest(token));
    }
    reserveReload(id,token,source,confirmed=false){
      return this.transaction(()=>{
        if(!this.reloadable(id,token))return;
        const current=this.reloadInfo(id);
        if(current?.pending)throw Error('A replacement worker already owns this handoff.');
        // One last bounded handoff for a taken offer. The caller checks
        // the original Editor identities and the replacement checks again.
        if(current?.consecutive>=2){
          const row=this.read(id);
          if(current.consecutive!==2||!confirmed||row.state!=='checking'||!['edit','migration'].includes(row.kind)||
             this.window(id)?.loaded!==null||this.writer(row.mask)||this.listener(id))return {limit:true};
        }
        const nonce=randomUUID();
        // A new worker must register its own loaded inputs. In particular,
        // it may no longer be eligible for the previous case policy.
        if(this.hasTestReuse)this.sql('DELETE FROM test_reuse WHERE id=? AND ordinal IS NULL').run(id);
        this.sql('INSERT OR REPLACE INTO worker_reloads(id,generation,source,at,nonce) VALUES(?,?,?,?,?)')
          .run(id,(current?.generation??0)+1,source.slice(0,128),Date.now(),digest(nonce));
        return {nonce};
      });
    }
    adoptReload(id,token,nonce){
      return this.transaction(()=>!!this.reloadable(id,token)&&!!this.sql(
        'UPDATE worker_reloads SET nonce=NULL WHERE id=? AND nonce=?').run(id,digest(nonce)).changes);
    }
    register(id,token){
      return this.sql("UPDATE jobs SET pid=? WHERE id=? AND proof=? AND pid IS NULL AND "+
        "(state='queued' OR (kind='patch' AND state='waiting' AND requested='section'))")
        .run(process.pid,id,digest(token)).changes===1;
    }
    owns(id,token,required){
      const row=this.sql('SELECT state,mask,owner,pid FROM jobs WHERE id=? AND proof=?').get(id,digest(token));
      return !!row&&row.owner===owner&&row.state==='running'&&(row.mask&required)===required&&alive(row.pid);
    }
    entryGuard(id){
      if(this.hasEntryGuards)return this.sql(`SELECT g.expires FROM job_tools t JOIN entry_guards g USING(tool)
        WHERE t.id=? AND g.expires>unixepoch('subsec')*1000`).get(id);
    }
    // A public projection can reuse the bounded active set. Never pass a
    // snapshot to the worker's ownership, scheduling or seal checks.
    admissionView(activeOnly=true){
      let active;
      const latest=new Map();
      if(this.hasChecks){
        const rows=this.sql(`SELECT c.id,json_extract(c.history,'$[#-1]') AS detail
          FROM admission_checks c JOIN jobs j USING(id) ${activeOnly?'WHERE j.finished IS NULL':''}`).all();
        for(const row of rows)latest.set(row.id,JSON.parse(row.detail));
      }
      return {latest,blocker:row=>this.blocker(row,()=>active??=this.#activeBlockers())};
    }
    blocker(row,snapshot){
      if(row.kind==='write'||['section','preparing','entry-review','input-review'].includes(row.requested))return null;
      if((row.state==='checking'&&this.window(row.id))||(row.kind==='migration'&&row.state==='finishing'))return this.writer(row.mask);
      if(!['queued','waiting'].includes(row.state))return null;
      return this.#pendingBlocker(row,snapshot?.());
    }
    #activeBlockers(){
      // A blocked multi-Editor request must not reserve the unused side.
      // Inspect at most the active set, never history or result payloads.
      const active=this.sql(`SELECT j.seq,j.id,j.kind,j.state,j.mask,j.owner,j.reason,j.pid,j.child,j.requested,w.id AS sealed
        ${this.hasScopedWrites?`,(SELECT targets FROM independent_patches WHERE id=j.id) AS targets,
          EXISTS(SELECT 1 FROM scoped_writes WHERE id=j.id AND parallel=1) AS parallel`:''}
        ${this.hasEntryGuards?`,EXISTS(SELECT 1 FROM job_tools jt JOIN entry_guards g USING(tool)
          WHERE jt.id=j.id AND g.expires>unixepoch('subsec')*1000) AS saving`:''}
        ${this.hasTurns?',origin.seq AS inheritedSeq':''}
        ${this.hasQueueTurns?',rr.slot,rr.policy':''}
        ${this.hasSelections?',EXISTS(SELECT 1 FROM selection_items si WHERE si.ticket=j.id) AS atomic':''}
        ${this.hasChecks?',a.mask AS blockedMask,a.retryAt':''}
        ${this.hasPatchLinks?',d.parent AS required':''}${this.hasListenerChoices?',l.migration AS selected':''}
        FROM jobs j LEFT JOIN refresh_windows w ON w.id=j.id
        ${this.hasTurns?turnJoin:''}
        ${this.hasQueueTurns?'LEFT JOIN queue_turns rr ON rr.id=j.id':''}
        ${this.hasChecks?'LEFT JOIN admission_checks a ON a.id=j.id AND j.requested IS NULL AND j.started IS NULL':''}
        ${this.hasPatchLinks?'LEFT JOIN patch_dependencies d ON d.id=j.id':''}
        ${this.hasListenerChoices?'LEFT JOIN listener_choices l ON l.id=j.id':''}
        WHERE j.finished IS NULL AND j.requested IS NOT 'entry-review' AND j.requested IS NOT 'input-review' ORDER BY j.seq`).all();
      // Only a verified --after-patch pins its publisher's files alone.
      // A whole-version reader keeps its normal barrier. Resolve evidence
      // only for contested turns, never from source files or test output.
      if(this.hasParallelWindows&&this.hasPatchReceipts&&active.some(t=>t.required&&t.state==='queued')){
        const writers=active.filter(w=>w.targets&&w.state==='queued'&&w.pid&&!w.requested);
        for(const w of writers)w.readyPublisher=
          !this.sql('SELECT 1 FROM worker_reloads WHERE id=? AND nonce IS NOT NULL').get(w.id);
        for(const test of active){
          if(!test.required||test.policy!=='fixed'||test.state!=='queued'||test.requested||
             !writers.some(w=>w.readyPublisher&&w.seq>test.seq&&w.slot<test.slot&&(w.mask&test.mask)))continue;
          const link=this.patchDependency(test.id);
          if(!link?.confirmed)continue;
          const source=this.sql(`SELECT p.throughSeq,i.targets FROM parallel_windows p
            JOIN independent_patches i USING(id) WHERE p.id=? AND i.host IS NULL`).get(link.id);
          if(source)test.publication={mask:link.mask,throughSeq:source.throughSeq,targets:new Set(JSON.parse(source.targets))};
        }
      }
      return active;
    }
    #pendingBlocker(row,active=this.#activeBlockers()){
      const current=active.find(j=>j.id===row.id);
      // Only independent patches with disjoint targets can pass a paused
      // publisher. Every compiler, observer and exclusive edit still sees it.
      let keys;
      const occupied=active.filter(p=>{
        if(p.id===row.id||p.kind==='write'||['queued','waiting'].includes(p.state))return false;
        if(!current?.targets||!p.parallel||p.state!=='running')return true;
        keys??=new Set(JSON.parse(current.targets));
        return JSON.parse(p.targets).some(k=>keys.has(k));
      });
      const busy=mask=>occupied.find(p=>p.mask&mask);
      const writing=mask=>active.find(p=>p.kind==='write'&&(p.mask&mask));
      const owner=busy(row.mask);
      if(owner)return owner;
      // Once a compiler has sealed a role and is draining its writers,
      // independent publishers must observe the same cutoff as begin.
      if(current?.targets&&!current.sealed){
        const drain=active.find(p=>p.sealed&&p.state==='waiting'&&writing(p.mask&row.mask));
        if(drain)return drain;
      }
      // A paired test behind a parked single-role patch reserves neither
      // Editor until publication. Other eligible work keeps its FIFO order.
      // A nominated earlier migration may itself be parked for external
      // Play. Neither it nor its dependent can reserve the free peer.
      const required=p=>(p?.required||p?.selected)&&active.find(j=>j.id===(p.required||p.selected));
      const prerequisite=required(current);
      if(prerequisite)return prerequisite;
      if(row.state==='waiting'&&this.window(row.id)&&writing(row.mask))return writing(row.mask);
      const rank=p=>p.inheritedSeq??p.seq;
      const now=Date.now(),ready=[];
      for(const p of active.slice().sort((a,b)=>rank(a)-rank(b))){
        if(p.saving||p.kind==='write'||busy(p.mask)||required(p))continue;
        // A cohort wakes at the same deadline. Give an eligible older
        // worker one poll on the *blocked role only*, never the free peer.
        const waking=p.state==='waiting'&&!p.sealed&&p.pid&&p.blockedMask&&
          row.kind!=='probe'&&row.kind!=='open'&&now>=p.retryAt&&now-p.retryAt<500;
        if(p.id!==row.id&&!waking&&p.state!=='queued'&&!(p.state==='waiting'&&p.sealed&&!writing(p.mask)))continue;
        const need=(waking||p.state==='queued')&&p.blockedMask?p.blockedMask:p.mask;
        ready.push({job:p,need});
      }
      return turnBlocker(ready,current??row);
    }
    // Keep only target digests. An unfinished review keeps its reservation,
    // including after a claim expires. The terminal job releases it atomically.
    activeTarget(side,name){
      if(this.hasScopedWrites)return this.sql(`SELECT j.seq FROM scoped_writes s JOIN jobs j USING(id)
        WHERE s.target=? AND j.finished IS NULL LIMIT 1`).get(targetKey(side,name));
    }
    targetIssue(who,files,at=Date.now()){
      for(const {side,relative} of files){
        const name=relative.toLowerCase(),active=this.activeTarget(side,name);
        if(active)return 'File in use by #'+active.seq+': '+side+'/'+relative;
        const claims=this.sql('SELECT owner,path FROM file_claims WHERE side=? AND name=? AND expires>? LIMIT 2').all(side,name,at);
        // A request to release after delivery grants no write rights. The
        // owner may still need this write to complete that delivery.
        if(claims.length!==1||claims[0].owner!==who||claims[0].path!==relative||
           this.sql('SELECT 1 FROM file_sections WHERE side=? AND name=? AND expires>?').get(side,name,at))
          return 'Expected sole ownership of '+side+'/'+relative+'. Check files claim and sections.';
      }
    }
    reserveTargets(id,who,files,parallel=false){
      if(!this.db.isTransaction)throw Error('File reservations require the admission transaction.');
      const issue=this.targetIssue(who,files);
      if(issue)throw Error(issue);
      this.#recordTargets(id,files,parallel);
    }
    #recordTargets(id,files,parallel){
      for(const {side,relative} of files)
        this.sql('INSERT INTO scoped_writes VALUES(?,?,?)').run(id,targetKey(side,relative),Number(parallel));
    }
    startPatch(id,token,plan,independent){
      return this.transaction(()=>{
        const claim=this.sql('SELECT targets FROM independent_patches WHERE id=?').get(id);
        if(independent&&(!claim||claim.targets!==patchTargets(plan.files)))throw Error('Independent patch targets changed.');
        if(!this.start(id,token,plan.version))return false;
        const parallel=!!independent&&!this.window(id);
        if(independent||plan.files.some(f=>f.metadata))this.reserveTargets(id,owner,plan.files,parallel);
        // Snapshot the last queued patch within this grant. Clock ties,
        // later arrivals and workers without a proven window confer no turn.
        if(parallel)this.sql(`INSERT INTO parallel_windows SELECT ?,max(seq) FROM jobs
          WHERE finished IS NULL AND state='queued' AND kind='patch' HAVING max(seq) IS NOT NULL`).run(id);
        return true;
      });
    }
    // Only a supervisor that advertises the drain protocol may lend its
    // manual-refresh window. Never infer support from an older held ticket.
    patchWindow(id,token,attempted){
      const host=this.sql(`SELECT m.id,w.pass,p.targets,j.mask FROM jobs j JOIN independent_patches p ON p.id=j.id
        JOIN jobs m ON m.seq<j.seq AND (m.mask&j.mask)=j.mask
        JOIN migration_windows w ON w.id=m.id AND w.pid=m.pid
        WHERE j.id=? AND j.state='queued' AND j.requested IS NULL AND j.started IS NULL AND j.child IS NULL
          AND j.kind='patch' AND p.host IS NULL AND m.kind='migration' AND m.state='held'
          AND NOT EXISTS(SELECT 1 FROM exclusive_migrations e WHERE e.id=m.id)`).get(id);
      if(!host||(host.id===attempted?.id&&host.pass===attempted.pass)||!this.ownsWorker(id,token)||this.window(id))return;
      // Only explicitly independent patches may pass each other. Keep the
      // FIFO boundary of every earlier observer of this particular role.
      const targets=new Set(JSON.parse(host.targets));
      for(const earlier of this.#batchQueue(host)){
        if(earlier.id===id)return this.writeBlocker(host.mask)?undefined:host;
        if(earlier.kind==='write'&&earlier.state==='held')continue;
        if(earlier.kind!=='patch')return;
        const prior=this.sql('SELECT targets FROM independent_patches WHERE id=?').get(earlier.id);
        if(!prior||JSON.parse(prior.targets).some(k=>targets.has(k)))return;
      }
    }
    joinMigrationPatch(id,token,parent,plan){
      return this.transaction(()=>{
        const host=this.patchWindow(id,token);
        if(!host||host.id!==parent.id||host.pass!==parent.pass||host.targets!==patchTargets(plan.files))return false;
        const at=Date.now();
        if(this.targetIssue(owner,plan.files,at))return false;
        if(!this.sql(`UPDATE jobs SET state='running',started=?,reason=''
          WHERE id=? AND owner=? AND version=? AND state='queued'`).run(at,id,owner,plan.version).changes)return false;
        this.#recordTargets(id,plan.files,false);
        this.sql('UPDATE independent_patches SET host=? WHERE id=?').run(parent.id,id);
        return true;
      });
    }
    writer(mask){
      const joined=this.hasIndependentPatches?" OR id IN (SELECT id FROM independent_patches WHERE host IS NOT NULL)":"";
      return this.sql(`SELECT id,seq,kind,state,owner FROM jobs WHERE (kind='write'${joined}) AND finished IS NULL
        AND (mask & ?)<>0 ORDER BY seq LIMIT 1`).get(mask);
    }
    settledWriters(job){
      if(this.window(job.id)||this.entryGuard(job.id))return;
      // Bind the whole interval, including a second writer that started and
      // finished during the inventory. Timestamps alone can tie. A queued
      // patch or parked edit cannot yet write, so neither blocks the read.
      return this.sql(`SELECT group_concat(seq ORDER BY seq) FILTER (WHERE finished IS NOT NULL) AS receipts
        FROM jobs WHERE (mask&?)<>0 AND kind IN ('edit','migration','patch','write')
          AND (finished IS NULL OR (finished>=? AND started IS NOT NULL))
        HAVING count(*) FILTER (WHERE state='succeeded' AND seq<?)>0
          AND count(*) FILTER (WHERE finished IS NULL AND (started IS NOT NULL OR state NOT IN ('queued','waiting')))=0`)
        .get(job.mask,job.created,job.seq)?.receipts;
    }
    sourceWriters(mask,requireClear=false){
      const rows=this.#sourceWriters(this.#activeJobs(),mask);
      if(requireClear&&rows.length)throw Error('Pending source writers '+rows.map(w=>'#'+w.seq+' '+w.kind).join(', ')+
        '. No submission. Recheck plan inputs for the selected scope after they finish.');
      return rows;
    }
    writeBlocker(mask){
      // No source writer may rely on a migration's manual-refresh check
      // after the edit window or its supervising worker has ended.
      for(const row of this.sql(`SELECT j.id,j.state,j.owner,j.pid,h.reviewAt,w.loaded FROM jobs j
          LEFT JOIN edit_holds h ON h.id=j.id LEFT JOIN refresh_windows w ON w.id=j.id
          WHERE j.kind='migration' AND j.state='held' AND (j.mask & ?)<>0`).all(mask))
        if(!row.loaded||!(row.reviewAt>Date.now())||!alive(row.pid))return {id:row.id,state:row.state,owner:row.owner};
      return this.sql(`SELECT j.id,j.state,j.owner FROM jobs j LEFT JOIN refresh_windows w ON j.id=w.id
        WHERE j.finished IS NULL AND (j.mask & ?)<>0 AND j.kind NOT IN ('write','probe') AND
        (j.state IN ('ready','finishing','review') OR (j.state='held' AND (j.kind<>'migration' OR
          EXISTS(SELECT 1 FROM exclusive_migrations e WHERE e.id=j.id))) OR (j.state='checking' AND w.id IS NOT NULL)
        OR (j.state='waiting' AND w.id IS NOT NULL AND EXISTS(SELECT 1 FROM jobs source
          WHERE source.kind='write' AND source.finished IS NULL AND (source.mask & j.mask & ?)<>0))
        OR (j.state='running'${this.hasScopedWrites?' AND NOT EXISTS(SELECT 1 FROM scoped_writes WHERE id=j.id AND parallel=1)':''}${this.hasIndependentPatches?` AND NOT EXISTS(SELECT 1 FROM independent_patches ip
          JOIN jobs m ON m.id=ip.host WHERE ip.id=j.id AND m.state='held')`:''})) ORDER BY j.seq LIMIT 1`).get(mask,mask);
    }
    window(id){
      return this.sql('SELECT loaded,pending FROM refresh_windows WHERE id=?').get(id);
    }
    exclusiveListener(id){
      return !!this.sql('SELECT 1 FROM exclusive_migrations WHERE id=?').get(id);
    }
    // An exclusive request is never silently weakened. Its owner may
    // exchange it for a fresh, synchronous source-only batch in an
    // already confirmed migration window. Never give the old worker a lease.
    sourceWindow(row,blocking){
      if(row.kind!=='edit'||row.owner!==owner||row.started||row.child||row.requested||
         !['queued','waiting'].includes(row.state))return;
      const now=Date.now();
      if(now>=((offerWindow(this,row,now)?.deadline)??row.created+holdLimit)||!alive(row.pid))return;
      blocking??=this.blocker(row);
      if(blocking?.kind!=='migration'||blocking.state!=='held'||(blocking.mask&row.mask)!==row.mask||
         this.window(row.id)||!this.window(blocking.id)?.loaded||this.exclusiveListener(blocking.id)||
         this.writeBlocker(row.mask))return;
      return {migration:blocking.id,seq:blocking.seq,command:'source-only '+row.id+' '+blocking.id+' --verified'};
    }
    sharedMask(){
      let mask=0;
      for(const row of this.sql(`SELECT j.mask FROM jobs j JOIN refresh_windows w ON w.id=j.id
        WHERE j.kind='migration' AND j.state='held' AND w.loaded IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM exclusive_migrations e WHERE e.id=j.id)`).all())mask|=row.mask;
      return mask;
    }
    sealAfterInspection(id,token){
      // Both a preparation child and the original test can become eligible
      // during a read-only probe. Never wait for a builder that hasn't returned.
      // Yield only before the first seal, never during an offer or dispatch.
      return this.transaction(()=>{
        const row=this.read(id);
        if(row.state!=='checking'||this.window(id)||!this.ownsWorker(id,token))return false;
        const prior=this.#pendingBlocker(row);
        const returned=prior?.state==='queued'&&(this.preparation(prior.id)?.phase==='returned'||
          this.sql('SELECT 1 FROM admission_returns WHERE id=? AND blocker=?').get(prior.id,id));
        if((prior?.inheritedSeq||returned)&&row.started===null&&row.child===null&&row.requested===null){
          // An empty reason lets status follow the live blocker as multiple
          // tests return from the same build, possibly in reverse order.
          this.sql("UPDATE jobs SET state='queued',reason=? WHERE id=?")
            .run(returned?'':'Waiting for preparation #'+prior.seq+' of test #'+prior.inheritedSeq+'.',id);
          return 'queued';
        }
        return this.seal(id,token);
      });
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
    publish(id,token,loaded,sharePatches=false){
      if(!this.sql(`UPDATE refresh_windows SET loaded=? WHERE id=? AND loaded IS NULL
        AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND (state='running' OR (kind='migration' AND state='held')) AND proof=? AND pid=?)`)
        .run(loaded,id,id,digest(token),process.pid).changes)throw Error('Lost test ownership before publishing Editor inputs.');
      if(sharePatches)this.sql(`INSERT INTO migration_windows SELECT id,pid,1 FROM jobs WHERE id=?
        AND kind='migration' AND state='held' AND pid=? AND proof=?`).run(id,process.pid,digest(token));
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
    // Record the exact waiting cohort in the same transaction that returns
    // a verified closed side. This is permission to defer a refusal only.
    recordTestClosure(seq,mask){
      if(!this.db.isTransaction)throw Error('A closed test must be resolved atomically.');
      this.sql(`INSERT OR REPLACE INTO test_reopen_waits(id,mask,closed_by)
        SELECT id,?,? FROM jobs WHERE (mask&?)<>0 AND state IN ('queued','waiting')
          AND started IS NULL AND finished IS NULL AND child IS NULL
          AND kind NOT IN ('write','edit','migration','patch','probe','open')`).run(mask,seq,mask);
    }
    testClosure(id,mask){
      // A live preparation step can inherit its parent's wait, never an
      // unrelated job's. A closed side cannot defer work on the free peer.
      return this.sql(`SELECT max(w.closed_by) AS seq FROM jobs j ${turnJoin}
        JOIN test_reopen_waits w ON (w.id=j.id OR w.id=origin.id) AND w.mask=?
        WHERE j.id=? AND (j.mask&?)<>0 AND j.started IS NULL AND j.finished IS NULL`).get(mask,id,mask).seq;
    }
    admissionCheck(id,details=false){
      if(!this.hasChecks)return;
      const row=this.sql('SELECT history FROM admission_checks WHERE id=?').get(id);
      if(!row)return;
      const recent=JSON.parse(row.history);
      return details?{...recent.at(-1),recent}:recent.at(-1);
    }
    #recordCheck(id,mask,check){
      const history=this.admissionCheck(id,true)?.recent.slice(-5)??[];
      history.push(check);
      this.sql('INSERT OR REPLACE INTO admission_checks(id,mask,retryAt,history) VALUES(?,?,?,?)')
        .run(id,mask,check.retryAt,JSON.stringify(history));
    }
    park(id,token,reason,check){
      // No Editor command has been dispatched. Release both roles while one
      // is externally busy. A later owner must finish before this can resume.
      const park=()=>this.sql(`UPDATE jobs SET state='waiting',reason=? WHERE id=? AND proof=? AND pid=?
        AND state='checking'`).run(reason,id,digest(token),process.pid).changes===1;
      if(!check)return park();
      return this.transaction(()=>{
        if(!park())return false;
        const {mask,...timing}=check;
        this.#recordCheck(id,mask,{...timing,sourceSeq:this.read(id).seq,reason:reason.slice(0,256)});
        return true;
      });
    }
    // Only a live, directly observed refusal can defer a second probe.
    // Never extend the observation by passing it along a chain of waiters.
    #deferProbe(row,token,probe){
      if(!(probe?.mask||probe?.reopen)||row.requested!==null||row.started!==null||row.child!==null||this.window(row.id))return false;
      const now=Date.now();
      const recent=this.sql(`SELECT a.mask,a.history,j.seq FROM admission_checks a JOIN jobs j ON j.id=a.id
        WHERE j.state='waiting' AND j.started IS NULL AND j.requested IS NULL AND j.finished IS NULL
        AND j.id<>? AND j.pid IS NOT NULL AND (a.mask&?)<>0 AND a.retryAt>? AND a.retryAt<=?
        AND NOT EXISTS(SELECT 1 FROM refresh_windows w WHERE w.id=j.id)
        ORDER BY a.retryAt DESC`).all(row.id,probe.reopen?row.mask:probe.mask&row.mask,now,now+probe.interval);
      for(const r of recent){
        const check=JSON.parse(r.history).at(-1);
        if(check.shared||check.sourceSeq!==r.seq||check.at>now)continue;
        // An idle-host consumer can also wait for its closed host. It must
        // never inherit an incompatible Play or Edit-only refusal instead.
        if(check.closedBy){
          if(!probe.reopen||this.testClosure(row.id,r.mask)!==check.closedBy)continue;
        }else if(!(probe.mask&r.mask))continue;
        // A listener is compatible with some callers which would still
        // have to wait for an unrelated Play. Never defer those here.
        if(check.idleSide&&(!(probe.editOnly&r.mask)||!probe.idleReason))continue;
        if(!this.ownsWorker(row.id,token))return false;
        probe.until=check.retryAt;
        const last=this.admissionCheck(row.id);
        if(row.state==='waiting'&&last?.shared&&last.sourceSeq===r.seq&&last.at===check.at)return true;
        const reason=check.idleSide?probe.idleReason(check.idleSide,r.seq):check.reason;
        this.sql("UPDATE jobs SET state='waiting',reason=? WHERE id=?").run(reason,row.id);
        this.#recordCheck(row.id,r.mask,{...check,reason,shared:true});
        return true;
      }
      return false;
    }
    parkStorage(id,token){
      // This work has no Editor input. Start it now, even while a previous
      // owner is running, so it need not give away a later service turn.
      return this.transaction(()=>{
        const parked=this.sql(`UPDATE jobs SET state='waiting',reason='Checking storage outside the Editor queue.'
          WHERE id=? AND owner=? AND proof=? AND pid=? AND state IN ('queued','checking') AND requested IS NULL
            AND started IS NULL AND child IS NULL AND NOT EXISTS(SELECT 1 FROM refresh_windows WHERE id=jobs.id)`)
          .run(id,owner,digest(token),process.pid).changes;
        if(parked)this.sql('UPDATE admission_checks SET mask=0 WHERE id=? AND mask<>0').run(id);
        return !!parked;
      });
    }
    retryAdmission(id,token){
      // Only the worker returning from a transient check may recover its
      // original FIFO position. A sleeping worker reserves neither Editor.
      return this.sql(`UPDATE jobs SET state='queued',reason='' WHERE id=? AND owner=? AND proof=? AND pid=?
        AND state='waiting' AND requested IS NULL AND started IS NULL AND child IS NULL
        AND NOT EXISTS(SELECT 1 FROM refresh_windows WHERE id=jobs.id)`)
        .run(id,owner,digest(token),process.pid).changes===1;
    }
    // A journal notification only prompts a read. Subscribe before checking
    // to cover a release during registration. Always keep the normal timer.
    #pauseUntil(changed,pause,ms){
      const file=this.signalFile;
      if(!file)return pause(ms);
      const journal=path.basename(file)+'-journal';
      return new Promise(resolve=>{
        let watcher,pending,done=false;
        const deadline=setTimeout(finish,ms);
        function finish(){
          if(done)return;
          done=true;
          clearTimeout(deadline);
          if(pending)clearImmediate(pending);
          watcher?.close();
          resolve();
        }
        const read=()=>{
          if(done)return;
          try{if(changed())finish();}
          catch{/* The normal loop owns errors and recovery. */}
        };
        try{
          watcher=fs.watch(path.dirname(file),{persistent:false},(event,name)=>{
            if(!done&&!pending&&event==='rename'&&name===journal)
              pending=setImmediate(()=>{pending=undefined;if(!fs.existsSync(file+'-journal'))read();});
          });
          watcher.on('error',()=>{ /* Fall back to the timer. */ });
        }catch{/* File events unavailable. */}
        read();
      });
    }
    pauseWhile(id,state,pause,ms=500){
      return this.#pauseUntil(()=>!this.sql('SELECT 1 FROM jobs WHERE id=? AND state=?').get(id,state),pause,ms);
    }
    pauseBehind(id,blocker,pause,opportunity){
      if(!blocker)return pause(500);
      return this.#pauseUntil(()=>{
        const row=this.sql(`SELECT w.id,w.seq,w.kind,w.mask,w.state,w.requested,b.state AS prior,p.stage,
          d.parent AS required FROM jobs w
          LEFT JOIN jobs b ON b.id=? AND b.finished IS NULL AND (b.mask&w.mask)<>0
          LEFT JOIN patch_batches p ON p.id=w.id
          LEFT JOIN patch_dependencies d ON d.id=w.id AND d.parent=b.id
          WHERE w.id=? AND w.finished IS NULL`).get(blocker,id);
        if(!row||row.stage==='offered'&&this.patchInvitation(id)||opportunity?.())return true;
        if(row.required||row.prior&&!['queued','waiting'].includes(row.prior))return false;
        // A handoff can change the owner of every waiter. Only contenders
        // with a real opportunity should race for the write transaction.
        if(!['queued','waiting'].includes(row.state))return true;
        const next=this.blocker(row);
        if(!next)return true;
        blocker=next.id;
        return false;
      },pause,500);
    }
    claim(id,token,offer=false,probe){
      // A waiting worker writes only on a review transition. A read-only
      // observation can decline but cannot grant or award time.
      const busy=this.sql(`SELECT h.id,CASE WHEN h.state='review' THEN h.id END AS review,o.blocker,
          w.state='queued' AND w.requested IS NULL AND w.started IS NULL
            AND a.id IS NOT NULL AND coalesce(o.credit,0)<? AS automatic
        FROM jobs w JOIN jobs h ON (w.mask & h.mask)<>0 LEFT JOIN offer_waits o ON o.id=w.id
        LEFT JOIN admission_progress a ON a.id=w.id
        WHERE w.id=? AND w.kind<>'write' AND w.state IN ('queued','waiting') AND h.finished IS NULL
        AND h.kind<>'write' AND h.state NOT IN ('queued','waiting') AND h.requested IS NOT 'entry-review'
        AND NOT (h.state='running' AND EXISTS(SELECT 1 FROM scoped_writes WHERE id=h.id AND parallel=1)
          AND EXISTS(SELECT 1 FROM independent_patches WHERE id=w.id))
        ORDER BY h.seq LIMIT 1`).get(holdLimit,id);
      if(busy&&(busy.review===busy.blocker||!offer&&!(probe&&busy.automatic))){
        if(probe)probe.blocker=busy.id;
        return false;
      }
      if(this.entryGuard(id))return false;
      // Rotate eligible heads only. A younger job may already own the Editor
      // when an older parked ticket wakes up. Never preempt that owner.
      return this.transaction(()=>{
        const row=this.read(id);
        if(!['queued','waiting'].includes(row.state)||['section','preparing','entry-review','input-review'].includes(row.requested))return false;
        const blocking=this.blocker(row);
        const track=offer&&['edit','migration'].includes(row.kind)||probe&&row.state==='queued'&&
          row.requested===null&&row.started===null&&blocking?.state==='review'&&
          this.sql('SELECT 1 FROM admission_progress WHERE id=?').get(id);
        if(track&&this.ownsWorker(id,token))trackReviewWait(this,row,blocking);
        if(blocking&&probe)probe.blocker=blocking.id;
        if(blocking||this.#deferProbe(row,token,probe))return false;
        if(row.kind==='compile'&&this.#retireRefresh(id,token))return false;
        const acquired=this.sql(`UPDATE jobs SET state='checking',reason='' WHERE id=? AND proof=? AND pid=?
          AND state IN ('queued','waiting')`).run(id,digest(token),process.pid).changes===1;
        // Count churn within one admission, not across the whole queue
        // lifetime. Only winning a fresh turn after yielding both the
        // reservation and seal rotates the budget. No timer, poll, take,
        // preparation heartbeat or worker replacement can do this.
        if(acquired)this.sql('UPDATE admission_checks SET mask=0 WHERE id=? AND mask<>0').run(id);
        if(acquired)this.sql(`INSERT OR REPLACE INTO worker_reload_passes(id,baseline)
          SELECT r.id,r.generation FROM worker_reloads r WHERE r.id=? AND r.nonce IS NULL
          AND NOT EXISTS(SELECT 1 FROM refresh_windows w WHERE w.id=r.id)`).run(id);
        return acquired;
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
      if(!this.db.isTransaction)return this.transaction(()=>this.take(id,who));
      const at=Date.now();
      if(!this.sql(`UPDATE jobs SET state='checking',requested=NULL,reason='' WHERE id=? AND owner=?
          AND state='ready' AND CAST(requested AS INTEGER)>?`).run(id,who,at).changes)
        throw Error('A current ready ticket from this conversation is required.');
      this.sql('INSERT OR IGNORE INTO listener_times(id,taken) SELECT id,? FROM listener_plans WHERE id=?').run(at,id);
    }
    startExport(id,token,submitted,admitted,product){
      return this.transaction(()=>{
        if(this.read(id).version!==submitted)throw Error('Export ticket changed before admission.');
        if(!this.start(id,token,admitted))return false;
        this.sql('INSERT INTO export_checks(id,product,submitted,admitted) VALUES(?,?,?,?)')
          .run(id,product,submitted,admitted);
        return true;
      });
    }
    start(id,token,version,adopted=0,editOrigin){
      if(adopted)return this.transaction(()=>{
        if(!this.start(id,token,version))return false;
        if(!this.sql('UPDATE verification_policies SET adopted=? WHERE id=? AND (allowed & ?)=? AND guard IS NOT NULL')
            .run(adopted,id,adopted,adopted).changes)throw Error('Verification scope changed.');
        return true;
      });
      if(!this.db.isTransaction)return this.transaction(()=>this.start(id,token,version,0,editOrigin));
      const at=Date.now();
      if(this.#retireRefresh(id,token))return false;
      const grant=this.sql(`UPDATE jobs SET state=CASE WHEN kind IN ('edit','migration') THEN 'held' ELSE 'running' END,
        started=?,reason='',version=? WHERE id=? AND proof=? AND pid=? AND state='checking' RETURNING state`)
        .get(at,version,id,digest(token),process.pid);
      if(grant){
        startedTurn(this,id,at);
        // Real dispatch order can differ from submission sequence.
        this.sql(`UPDATE test_reuse SET ordinal=1+(SELECT coalesce(max(ordinal),0) FROM test_reuse) WHERE id=?`).run(id);
        this.sampleMemory(id,'admitted',at);
      }
      if(grant?.state==='held'){
        this.startEditHold(id,at);
        // A later offline release needs the exact project and process from
        // admission. Never reconstruct this from the last Editor we saw.
        const e=editOrigin;
        if(e?.stable===true&&!e.closed&&e.paused===false&&e.playing===false&&e.dirty===false&&
           Number.isInteger(e.pid)&&e.pid>0&&e.pid<=0x7fffffff&&Object.hasOwn(roots,e.side))
          this.sql(`INSERT INTO native_editors(id,side,binding,pid)
            SELECT id,?,?,? FROM jobs WHERE id=? AND kind='edit' AND mask=?`)
            .run(e.side,Queue.projectBinding,e.pid,id,1<<Object.keys(roots).indexOf(e.side));
      }
      return !!grant;
    }
    startEditHold(id,at,event){
      this.sql('INSERT OR REPLACE INTO verification_workers VALUES(?,?)').run(id,process.pid);
      if(!event||event==='granted')
        this.sql('UPDATE listener_times SET granted=? WHERE id=? AND granted IS NULL').run(at,id);
      startHold(this,id,at,event);
    }
    listenerTiming(row){
      if(!this.hasListenerTimes||row.kind!=='migration')return;
      const record=this.sql('SELECT taken,granted,timing FROM listener_times WHERE id=?').get(row.id);
      if(!record)return;
      const {taken,granted,timing}=record;
      const live=granted==null&&['checking','running'].includes(row.state);
      return {takenAt:taken,...(granted!=null?{grantedAt:granted,takeToHeldMs:Math.max(0,granted-taken)}:
        live?{sinceTakeMs:Math.max(0,Date.now()-taken)}:{}),...(timing?JSON.parse(timing):{})};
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
      // logs or stdout. Prior recovery attempts expire with this ticket.
      const data=JSON.stringify(polling);
      if(data.length>65536||!this.sql(`INSERT INTO listener_receipts(id,action,polling)
          SELECT id,?,? FROM jobs WHERE id=? AND proof=? AND pid=? AND kind='migration'
          AND state='running' AND requested='native'`).run(action,data,id,digest(token),process.pid).changes)
        throw Error('Cannot preserve the listener receipt.');
    }
    listenerPeer(id){
      return this.sql('SELECT side,editor_pid AS pid,scene FROM listener_peers WHERE id=?').get(id);
    }
    reborrowListener(id,token,host){
      this.transaction(()=>{
        const previous=this.listener(id);
        if(previous?.stage!=='stopped'||previous.side!==host.side||previous.editorPid!==host.pid||
           previous.scene!==host.scene||this.writer(3)||this.compilers(id,false).length||
           !this.sql(`UPDATE jobs SET requested=NULL,reason='Reacquiring verified idle listener'
             WHERE id=? AND proof=? AND pid=? AND owner=? AND mask=3 AND state='running' AND child IS NULL
             AND kind='migration' AND requested='checkpoint' AND EXISTS(SELECT 1 FROM migration_pauses WHERE id=jobs.id)`)
             .run(id,digest(token),process.pid,owner).changes)
          throw Error('Original preflight changed during idle listener verification.');
        // Preserve the terminal receipt separately from this new operation.
        this.sql("UPDATE listener_receipts SET action='initial-stop' WHERE id=? AND action='stop'").run(id);
        this.sql("UPDATE listener_handoffs SET stage='stopping' WHERE id=?").run(id);
        this.sql('DELETE FROM migration_pauses WHERE id=?').run(id);
      });
    }
    beginListener(id,token,host,peer){
      return this.transaction(()=>{
        const changed=this.sql(`UPDATE jobs SET state='running',started=?,reason='Stopping verified idle listener'
          WHERE id=? AND proof=? AND pid=? AND mask=3 AND kind='migration' AND state='checking'
          AND requested IS NULL AND EXISTS(SELECT 1 FROM refresh_windows WHERE id=jobs.id)`)
          .run(Date.now(),id,digest(token),process.pid).changes;
        if(!changed)return false;
        startedTurn(this,id,Date.now());
        this.sampleMemory(id,'admitted');
        this.sql('INSERT INTO listener_handoffs VALUES(?,?,?,?,?)').run(id,host.side,host.pid,host.scene,'stopping');
        if(peer)this.sql('INSERT INTO listener_peers VALUES(?,?,?,?)').run(id,peer.side,peer.pid,peer.scene);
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
    admitMigration(id,token,loaded,recovered=false,pass=null,sharePatches=false){
      this.transaction(()=>{
        const listener=this.listener(id);
        const settled=listener?listener.stage==='stopped':recovered==='resume'&&
          this.sql("SELECT 1 FROM migration_editors WHERE id=?").get(id);
        if(!settled||pass!==null&&(recovered!=='resume'||!['checkpoint','final'].includes(pass))||
           this.writer(this.read(id).mask)||!this.sql(`UPDATE jobs SET state='held',reason='',code=NULL,requested=NULL
            WHERE id=? AND kind='migration' AND state='running' AND proof=? AND pid=?
            AND child IS NULL AND requested IS ?`).run(id,digest(token),process.pid,pass).changes)
          throw Error('Cannot grant migration before the listener is settled.');
        if(pass&&!this.sql('DELETE FROM migration_pauses WHERE id=?').run(id).changes)
          throw Error('Missing original migration pass.');
        if(!recovered)advanceAdmissions(this,this.read(id),'stage',Date.now());
        if(recovered)this.sql('UPDATE refresh_windows SET loaded=NULL WHERE id=?').run(id);
        this.publish(id,token,loaded,sharePatches&&!recovered&&!this.exclusiveListener(id));
        this.startEditHold(id,Date.now(),recovered==='resume'?'migration-resumed':recovered?'listener-recovered':'granted');
      });
    }
    child(id,pid,progress){
      if(!progress){
        this.sql("UPDATE jobs SET child=? WHERE id=? AND state IN ('running','finishing')").run(pid,id);
        return;
      }
      const {phase,side,diagnostics}=progress;
      const sample=phase==='failed'&&diagnostics&&Object.hasOwn(roots,side)&&this.read(id).requested!=='checkpoint'?
        compilerSites(roots[side],diagnostics):undefined;
      const correlate=this.transaction(()=>this.compilerProgress(id,pid,progress,sample));
      return correlate?.();
    }
    compilerProgress(id,pid,{side,phase,reason='',timing,diagnostics,locations},sample){
      const now=Date.now(),done=['succeeded','failed','uncertain','skipped'].includes(phase);
      const verified=['succeeded','failed'].includes(phase)&&timing?.verifiedAt!=null&&
        (!timing.peerCheck||timing.peerCheck.verifiedAt!=null)&&pid==null;
      // The command verdict precedes the reload. Engine timing and peer
      // checks can publish the same verifiedAt again after that first read.
      const fresh=verified&&!this.sql(`SELECT 1 FROM compiler_times
        WHERE id=? AND side=? AND json_extract(timing,'$.verifiedAt') IS NOT NULL`).get(id,side);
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
      // Publish once with the verdict. Probe updates never rewrite the sample.
      if(diagnostics){
        if(phase==='failed'&&locations)diagnostics={...diagnostics,locations:recordCompilerErrors(this,id,side,locations)};
        this.sql('INSERT INTO compiler_diagnostics VALUES(?,?,?)').run(id,side,JSON.stringify(diagnostics));
      }
      if(timing||phase==='waiting'||phase==='preparing'){
        this.sql(`INSERT INTO compiler_times(id,side,timing) VALUES(?,?,?)
          ON CONFLICT(id,side) DO UPDATE SET previous=CASE WHEN excluded.timing IS NULL
            THEN COALESCE(timing,previous) ELSE previous END,timing=excluded.timing`)
          .run(id,side,timing?JSON.stringify(timing):null);
      }
      if(fresh)advanceAdmissions(this,this.read(id),'stage',now);
      return recordNotice(this,id,side,phase,timing,sample,now,roots[side]);
    }
    // History is explanatory only. A patch can be queued before the prior
    // build and land after it. Use actual dispatch times, never FIFO numbers
    // or comparisons of metadata-only and full-content fingerprints.
    compileHistory(id,side){
      if(!this.hasPatchReceipts)return;
      const prior=this.sql(`SELECT p.seq,p.state,p.finished,j.started,c.phase,
          json_extract(t.timing,'$.verifiedAt') AS verified,
          json_extract(t.timing,'$.peerCheck') IS NULL OR
          json_extract(t.timing,'$.peerCheck.verifiedAt') IS NOT NULL AS checked
        FROM jobs j JOIN jobs p ON p.id<>j.id AND p.finished<=j.started
        JOIN editor_compilers c ON c.id=p.id AND c.side=? AND c.started IS NOT NULL
        LEFT JOIN compiler_times t ON t.id=c.id AND t.side=c.side
        WHERE j.id=? ORDER BY p.finished DESC,p.seq DESC LIMIT 1`).get(side,id);
      if(prior?.state!=='succeeded'||prior.phase!=='succeeded'||!prior.verified||!prior.checked)return;
      const patches=this.sql(`SELECT p.seq,count(*) AS files,
          sum(lower(substr(json_extract(f.value,'$.path'),-3))='.cs') AS csharp
        FROM jobs p JOIN patch_receipts r ON p.id=r.id AND r.binding=?
        JOIN json_each(r.guard,'$.files') f
        WHERE p.kind='patch' AND p.state='succeeded' AND p.code=0 AND p.started>=? AND p.finished<=?
          AND json_extract(f.value,'$.side')=?
        GROUP BY p.id ORDER BY p.finished DESC,p.seq DESC LIMIT 9`)
        .all(Queue.projectBinding,prior.finished,prior.started,side).map(row=>({...row}));
      if(patches.length)return {previousSeq:prior.seq,patches:patches.slice(0,8),...(patches.length>8?{truncated:true}:{})};
    }
    // A current Unity incremental verdict needs no historical guess.
    // Attribute it to the preceding test only when both final entry
    // fingerprints exist and no intervening dispatch occupied this scope.
    previousLoad(id){
      if(!this.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='test_entries'").get())return;
      // Do not fetch script output, release plans or diagnostic details on
      // every poll. Select the nearest dispatch before checking its result.
      return this.sql(`SELECT p.seq FROM jobs j JOIN test_entries e ON e.id=j.id JOIN test_reports r ON r.id=j.id
        JOIN jobs p ON p.id=(SELECT n.id FROM jobs n WHERE n.id<>j.id AND (n.mask & j.mask)<>0
          AND n.started IS NOT NULL AND n.finished<=j.started ORDER BY n.finished DESC,n.seq DESC LIMIT 1)
        JOIN test_entries pe ON pe.id=p.id JOIN test_reports pr ON pr.id=p.id
        WHERE j.id=? AND r.released IS NULL AND pr.released IS NULL AND p.mask=j.mask
        AND p.state='succeeded' AND pr.script_code=0 AND json_extract(e.context,'$.binding')=?
        AND json_extract(pe.context,'$.binding')=json_extract(e.context,'$.binding')
        AND length(json_extract(e.context,'$.signature'))=64
        AND json_extract(pe.context,'$.signature')=json_extract(e.context,'$.signature')`).get(id,Queue.projectBinding)?.seq;
    }
    // Waiters need the current activity only. Extract scalars in SQLite so
    // previous passes, compiler diagnostics and sample histories stay out
    // of the half-second polling path.
    compilerSteps(id){
      return this.sql(`SELECT c.side,c.phase,c.pid,c.reason,
        json_extract(t.timing,'$.step') AS step,json_extract(t.timing,'$.peerCheck.step') AS peer,
        json_extract(t.timing,'$.admission.recoveryFloorMiB') AS floor,
        json_extract(t.timing,'$.cliExitedAt','$.probes','$.reloadProgress.stage','$.reloadProgress.serverAt',
          '$.reloadSamples.serverAt','$.reloadSamples.domainAt','$.reloadSamples.refreshAt',
          '$.reloadSamples.unloadAt','$.reloadSamples.unloadedAt') AS marks
        FROM editor_compilers c LEFT JOIN compiler_times t USING(id,side)
        WHERE c.id=? ORDER BY c.side`).all(id).map(({step,peer,floor,marks,...row})=>{
          const [cliExitedAt,probes,stage,restart,serverAt,domainAt,refreshAt,unloadAt,unloadedAt]=marks?JSON.parse(marks):[];
          return {...row,timing:{step,peerCheck:peer?{step:peer}:undefined,admission:floor!=null?{recoveryFloorMiB:floor}:undefined,
            cliExitedAt,probes,reloadProgress:{stage,serverAt:restart},reloadSamples:{serverAt,domainAt,refreshAt,unloadAt,unloadedAt}}};
        });
    }
    compilers(id,details=true){
      const rows=this.sql(`SELECT c.side,c.phase,c.pid,c.started AS startedAt,c.finished AS finishedAt,
        c.reason,t.timing,t.previous,j.state,j.kind,
        CASE WHEN j.owner=? AND ? THEN d.summary END AS diagnostics
        FROM editor_compilers c JOIN jobs j ON j.id=c.id
        LEFT JOIN compiler_times t ON t.id=c.id AND t.side=c.side
        LEFT JOIN compiler_diagnostics d ON d.id=c.id AND d.side=c.side
        WHERE c.id=? ORDER BY c.side`).all(owner,Number(details),id);
      let priorLoad;
      return recheckTail(rows.map(({timing,previous,state,kind,diagnostics,...row})=>{
        if(diagnostics)row.diagnostics=JSON.parse(diagnostics);
        if(previous)row.previousTiming=timingView(JSON.parse(previous),false);
        if(timing){
          const live=['running','finishing'].includes(state);
          row.timing=timingView(JSON.parse(timing),live);
          if(row.timing.peerCheck&&!row.timing.peerCheck.verifiedAt)
            row.editorCheck=live?'rechecking':'unconfirmed';
          else if(row.timing.exitToResultMs!=null)row.editorCheck=row.timing.verifiedAt!=null?'verified':
            live?'pending':'unconfirmed';
        }else if(['succeeded','failed','skipped'].includes(row.phase)||row.phase==='confirming'&&!alive(row.pid)){
          // Older workers retained the departed recompile PID here.
          row.pid=null;
        }
        if(details&&kind==='compile'&&row.timing?.cliStatus){
          const context=this.compileHistory(id,row.side);
          if(context)row.timing.sinceCompile=context;
        }
        if(row.phase==='succeeded'&&row.timing?.cliStatus==='up_to_date'){
          row.timing.incremental={recompiled:false};
          if(kind==='migration')row.timing.incremental.previousVerified=row.previousTiming?.verifiedSuccess??null;
          else if(row.editorCheck==='verified'){
            priorLoad??=this.previousLoad(id)??false;
            if(priorLoad)row.timing.incremental.sameLoadAs=priorLoad;
          }
        }
        if(kind==='migration'&&(previous||timing)){
          row.totals=passTotals(row.previousTiming,row.timing);
          if(row.previousTiming)delete row.previousTiming.totals;
        }
        return row;
      }));
    }
    recordPlayerInputs(id,token,report){
      this.sql(`INSERT OR REPLACE INTO player_input_observations(id,report)
        SELECT j.id,? FROM jobs j JOIN player_admissions p ON p.id=j.id
        WHERE j.id=? AND j.proof=? AND j.pid=? AND j.state='running' AND p.admitted=1`)
        .run(JSON.stringify(report),id,digest(token),process.pid);
    }
    playerInputWarning(id){
      if(!this.hasPlayerInputs)return;
      const row=this.sql(`SELECT p.report FROM player_input_observations p JOIN jobs j ON j.id=p.id
        WHERE p.id=? AND j.owner=?`).get(id,owner);
      if(row)return JSON.parse(row.report);
    }
    playerResults(id){
      if(!this.hasPlayerResults)return;
      const results=this.sql('SELECT side,result FROM player_results WHERE id=? ORDER BY side').all(id);
      if(results.length)return results.map(row=>({side:row.side,...JSON.parse(row.result)}));
    }
    playerAdmission(id){
      if(!this.hasPlayerAdmissions)return;
      const row=this.sql('SELECT decision FROM player_admissions WHERE id=?').get(id);
      if(row)return JSON.parse(row.decision);
    }
    pendingBytes(now=Date.now()){
      return this.sql('SELECT COALESCE(SUM(bytes),0) AS bytes FROM offline_starts WHERE second BETWEEN ? AND ?')
        .get(Math.floor(now/1000)-5,Math.floor(now/1000)).bytes;
    }
    offlineBudget(active,remaining,workerMiB,free,now=Date.now()){
      // A successful CLI can leave a large domain reload in flight. Keep
      // the first offline lane, but defer expansion until verification.
      // A later paired identity read cannot reopen this reservation.
      const busy=this.hasPlayerAdmissions&&!!this.sql(`SELECT 1 FROM jobs j JOIN player_admissions b USING(id)
        WHERE j.finished IS NULL AND b.admitted=1 AND j.state IN ('checking','running','finishing') LIMIT 1`).get()||
        !!this.sql(`SELECT 1 FROM jobs j WHERE j.finished IS NULL AND EXISTS(
        SELECT 1 FROM editor_compilers c LEFT JOIN compiler_times t USING(id,side)
        WHERE c.id=j.id AND (c.phase IN ('preparing','waiting','compiling','confirming') OR
          (j.state IN ('running','finishing') AND c.phase='succeeded' AND
           json_extract(t.timing,'$.cliStatus')='completed' AND json_extract(t.timing,'$.verifiedAt') IS NULL
           AND json_extract(t.timing,'$.step') IS NOT NULL))) LIMIT 1`).get();
      const pending=this.pendingBytes(now);
      return {...offlineGrant(active,remaining,workerMiB,(free??availableBytes())-pending,busy),pendingMiB:pending/MiB};
    }
    lastOffline(id,began,product){
      if(!this.hasPreparationBudgets)return;
      const row=this.sql('SELECT observed,decision FROM preparation_budgets WHERE id=? AND began=? AND product=?')
        .get(id,began,product);
      if(row)return {at:row.observed,...JSON.parse(row.decision)};
    }
    offlineSample(preparingFor,decision,now){
      if(!preparingFor)return;
      const p=this.activePreparation(preparingFor);
      if(p?.phase!=='building'||!p.product)return;
      const prior=this.lastOffline(p.id,p.began,p.product);
      if(!prior||decision.grant||now<prior.at||now-prior.at>=10000||
          ['reason','active','remaining','workerMiB'].some(k=>prior[k]!==decision[k])||
          pressure(prior)!==pressure(decision))return {p,prior};
    }
    // A read-only snapshot can decline an extra lane. Never return a
    // positive grant from it. Re-evaluate inside the reservation transaction.
    offlineDecline(active,remaining,workerMiB,preparingFor){
      if(!this.hasPreparationBudgets||!active)return;
      const now=Date.now(),decision=this.offlineBudget(active,remaining,workerMiB,undefined,now);
      if(!decision.grant&&!this.offlineSample(preparingFor,decision,now))return decision;
    }
    admitOffline(active,remaining,workerMiB,free,preparingFor){
      return this.transaction(()=>{
        const now=Date.now(),second=Math.floor(now/1000);
        const decision=this.offlineBudget(active,remaining,workerMiB,free,now);
        // One sample per independent builder. Reading a sample must never
        // update progress, extend a wait, or reserve a launch.
        const sample=this.offlineSample(preparingFor,decision,now);
        if(sample){
          const {p,prior}=sample;
          const window=pressureWindow(prior,decision,now);
          this.sql(`INSERT INTO preparation_budgets(id,began,product,observed,decision) VALUES(?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET began=excluded.began,product=excluded.product,
            observed=excluded.observed,decision=excluded.decision`).run(p.id,p.began,p.product,now,JSON.stringify({...decision,window}));
        }
        if(decision.grant){
          this.sql('DELETE FROM offline_starts WHERE second NOT BETWEEN ? AND ?').run(second-5,second);
          this.sql(`INSERT INTO offline_starts(second,bytes) VALUES(?,?)
            ON CONFLICT(second) DO UPDATE SET bytes=bytes+excluded.bytes`).run(second,decision.grant*workerMiB*MiB);
        }
        return decision;
      });
    }
    hasLiveProcess(row,isAlive=alive){
      const repairs=this.sql("SELECT pid FROM migration_repairs WHERE id=? AND state='writing'").all(row.id);
      return [row.pid,row.child,...this.compilers(row.id,false).map(c=>c.pid),...repairs.map(r=>r.pid)].some(pid=>pid&&isAlive(pid));
    }
    recordBurst(id,report){
      this.sql(`INSERT INTO burst_evidence VALUES(?,?,?) ON CONFLICT(id,side) DO UPDATE SET summary=excluded.summary
        WHERE json_extract(summary,'$.state')='clear' OR
          (json_extract(summary,'$.state')='unavailable' AND json_extract(excluded.summary,'$.stage')='during-test'
           AND (json_extract(excluded.summary,'$.state') IN ('observed','incomplete') OR
                json_type(excluded.summary,'$.crash')='object'))`).run(id,report.side,JSON.stringify(report));
    }
    burst(id){
      const entries=this.sql('SELECT summary FROM burst_evidence WHERE id=? ORDER BY side').all(id);
      return entries.length?entries.map(r=>JSON.parse(r.summary)):undefined;
    }
    testEntry(id){
      const entry=this.sql('SELECT context FROM test_entries WHERE id=?').get(id);
      if(entry)return JSON.parse(entry.context);
    }
    recordStartup(id,site){
      const entry=this.testEntry(id);
      if(!entry?.initialEditors?.[site.side])return;
      this.sql('INSERT OR IGNORE INTO startup_evidence VALUES(?,?,?,?)')
        .run(id,site.side,JSON.stringify(site),entry.signature);
    }
    startupSites(id){
      const rows=this.sql('SELECT site FROM startup_evidence WHERE id=? ORDER BY side').all(id);
      if(rows.length)return rows.map(r=>JSON.parse(r.site));
    }
    // One local counter per actual transition, in the same units as case
    // samples. No helper process, polling, sleep or pressure relief here.
    sampleMemory(id,phase,at=Date.now()){
      let free;
      try{free=availableBytes();}catch{/* Missing memory counters do not affect admission. */}
      this.sql('INSERT OR IGNORE INTO queue_memory SELECT id,?,mask,?,? FROM jobs WHERE id=?')
        .run(phase,at,Number.isSafeInteger(free)&&free>=0?free:null,id);
    }
    // A nested script also inherits the ticket. Only the child recorded by
    // execute() can attest to its own event loop. One timer per test at most.
    runnerPulse(id,token,attached){
      const at=Date.now();
      return this.sql(`INSERT INTO test_runners(id,pid,entered,heartbeat)
        SELECT j.id,j.child,?,? FROM jobs j JOIN test_reports r USING(id) JOIN test_entries e USING(id)
        WHERE j.id=? AND j.proof=? AND j.owner=? AND j.child=? AND j.state='running'
          AND j.finished IS NULL AND r.script_code IS NULL
          AND json_type(e.context,'$.casePlan') IS NULL AND json_type(e.context,'$.caseProgress') IS NULL
        ON CONFLICT(id) DO UPDATE SET heartbeat=excluded.heartbeat WHERE test_runners.pid=excluded.pid AND ?`)
        .run(at,at,id,digest(token),owner,process.pid,attached?1:0).changes===1;
    }
    armTest(id,token,plan,entry){
      if(!this.db.isTransaction)return this.transaction(()=>this.armTest(id,token,plan,entry));
      const result=this.sql(`INSERT INTO test_reports(id,plan)
        SELECT id,? FROM jobs WHERE id=? AND proof=? AND pid=? AND state='running'`)
        .run(plan?JSON.stringify(plan):null,id,digest(token),process.pid);
      if(!result.changes)throw Error('Lost test before dispatch.');
      if(entry)this.sql('INSERT INTO test_entries VALUES(?,?)').run(id,JSON.stringify(entry));
      if(entry)this.sampleMemory(id,'armed');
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
      if(code!=null&&evidence===undefined)this.sampleMemory(id,'scriptExit');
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
    abortRelease(id,token,drift,report){
      this.transaction(()=>{
        const row=this.sql(`UPDATE jobs SET requested=NULL WHERE id=? AND proof=? AND child=?
          AND state='running' AND requested='releasing'`).run(id,digest(token),process.pid);
        if(row.changes&&drift){
          this.sql('UPDATE refresh_windows SET pending=2 WHERE id=?').run(id);
          this.recordChanges(this.read(id),report);
        }
      });
    }
    releaseSide(id,token,evidence){
      return this.transaction(()=>{
        const {plan,releasedAt}=this.testReport(id,true);
        if(!plan||releasedAt||!this.owns(id,token,3))throw Error('Lost paired test during release.');
        const {mask,version,loaded,assemblies}=plan.keep;
        advanceAdmissions(this,this.read(id),'stage',Date.now());
        const result=this.sql(`UPDATE jobs SET mask=?,version=?,requested=NULL WHERE id=? AND proof=? AND child=?
          AND state='running' AND mask=3 AND requested='releasing'`).run(mask,version,id,digest(token),process.pid);
        if(!result.changes)throw Error('Release no longer owned by this script.');
        returnTurn(this,this.read(id),3^mask);
        this.sql('UPDATE test_reports SET released=?,evidence=? WHERE id=?').run(Date.now(),JSON.stringify(evidence),id);
        this.sql('UPDATE refresh_windows SET loaded=? WHERE id=?').run(loaded+'@'+assemblies,id);
      });
    }
    settingsWrite(id){
      if(this.hasSettingsWrites)return this.sql('SELECT side,tool,file,calls,receipt FROM settings_writes WHERE id=?').get(id);
    }
    pinNativeEditors(id,token,editors,settings){
      // Keep the verified project/PID on the ticket, not in a child-provided
      // receipt. Never refresh an original identity from subsequent discovery.
      this.transaction(()=>{
        const job=this.read(id);
        if(job.pid!==process.pid||!this.owns(id,token,job.mask)||job.requested)throw Error('Lost native Editor scope.');
        for(const {side,pid,closed,stable} of editors){
          const index=Object.keys(roots).indexOf(side);
          if(index<0||!(job.mask&(1<<index))||closed||stable!==true||
             !Number.isInteger(pid)||pid<=0||pid>0x7fffffff)continue;
          this.sql('INSERT INTO native_editors(id,side,binding,pid) VALUES(?,?,?,?)')
            .run(id,side,Queue.projectBinding,pid);
        }
        if(settings){
          const {side,tool,file}=settings;
          if(job.kind!=='automation'||job.mask!==1<<Object.keys(roots).indexOf(side)||
             !this.sql('SELECT 1 FROM native_editors WHERE id=? AND side=?').get(id,side))
            throw Error('A settings write requires a bound original Editor.');
          this.sql('INSERT INTO settings_writes(id,side,tool,file) VALUES(?,?,?,?)').run(id,side,tool,file);
        }
      });
    }
    native(id,token,begin){
      if(!this.db.isTransaction)return this.transaction(()=>this.native(id,token,begin));
      // A previously spawned helper cannot keep submitting jobs after its
      // inherited paired guard has been retired. Polls remain protected.
      const required=begin&&process.env.UNITY_QUEUE_TEST_INPUTS?
        JSON.parse(process.env.UNITY_QUEUE_TEST_INPUTS).mask??0:0;
      const changed=this.sql(`UPDATE jobs SET requested=? WHERE id=? AND proof=? AND owner=?
        AND state='running' AND requested IS ? AND (mask & ?)=?`)
        .run(begin?'native':null,id,digest(token),owner,begin?null:'native',required,required);
      if(!changed.changes)throw Error('Native job ownership is missing or a previous operation is still unresolved.');
      // Observe the gate in the transaction that actually moved it. A return
      // includes known failures and local rejections. It is not a verdict.
      this.sql(begin?
        'UPDATE test_runners SET native_since=? WHERE id=?':
        'UPDATE test_runners SET native_since=NULL,native_returns=native_returns+1,last_return=? WHERE id=? AND native_since IS NOT NULL')
        .run(Date.now(),id);
      if(begin)this.sql("UPDATE player_admissions SET decision=json_set(decision,'$.nativeCalls',"+
        "COALESCE(json_extract(decision,'$.nativeCalls'),0)+1) WHERE id=? AND admitted=1").run(id);
      this.sql('DELETE FROM native_operations WHERE id=?').run(id);
    }
    requestMigration(id,stage,who=owner){
      if(!['checkpoint','final'].includes(stage))throw Error('Invalid migration stage.');
      this.transaction(()=>this.#beginMigrationPass(id,stage,who));
    }
    #beginMigrationPass(id,stage,who){
      if(!this.sql(`UPDATE jobs SET state='finishing',code=NULL,reason='',requested=?
          WHERE id=? AND owner=? AND kind='migration' AND state='held'`).run(stage,id,who).changes)
        throw Error('Only an open migration batch can request compilation.');
      const at=Date.now(),hold=this.sql('SELECT reviewAt FROM edit_holds WHERE id=?').get(id);
      if(hold?.reviewAt!=null&&at>=hold.reviewAt)throw Error('Migration edit time expired. Check reviews before continuing.');
      advanceAdmissions(this,this.read(id),'stage',at);
      this.sql('INSERT OR REPLACE INTO migration_pauses VALUES(?,?)').run(id,at);
      this.#resetMigrationPass(id);
    }
    // Only an untouched, same-owner guarded successor can be nominated.
    // Never transfer an active preparation or a previously rebound test.
    pendingRepairTest(parent,id,mask){
      if(!this.hasRepairLinks||![1,2].includes(mask))return;
      return this.sql(`SELECT j.seq,p.guard,p.files,p.allowed FROM jobs j
        JOIN verification_links v ON v.id=j.id JOIN verification_policies p ON p.id=j.id
        JOIN jobs m ON m.id=v.parent AND m.seq=v.seq AND m.owner=j.owner
        WHERE m.id=? AND m.kind='migration' AND m.state='finishing' AND m.requested='final'
          AND m.mask=3 AND j.id=? AND j.owner=? AND j.seq>m.seq AND j.mask=3 AND j.state='queued'
          AND j.started IS NULL AND j.child IS NULL AND j.requested IS NULL AND j.finished IS NULL
          AND v.mask=3 AND v.versions IS NULL AND (p.allowed & ?)<>0 AND p.guard IS NOT NULL AND p.adopted IS NULL
          AND NOT EXISTS(SELECT 1 FROM test_preparations t WHERE t.id=j.id AND t.began IS NOT NULL)
          AND NOT EXISTS(SELECT 1 FROM verification_repairs r WHERE r.id=j.id)`)
        .get(parent,id,owner,mask);
    }
    // Continue the same final request without exposing held or resetting
    // the writable-time clock. Never assign a failed pass's compiled inputs.
    retryMigration(id,token,retries,retained){
      return this.transaction(()=>{
        if(!this.sql(`SELECT 1 FROM jobs JOIN migration_pauses USING(id)
            WHERE id=? AND proof=? AND owner=? AND pid=? AND kind='migration' AND mask=3
              AND state='finishing' AND requested='final' AND child IS NULL`)
            .get(id,digest(token),owner,process.pid)||this.writer(3))
          throw Error('Lost migration ownership before automatic repair recompile.');
        const compilers=this.compilers(id,false),failed=compilers.filter(c=>c.phase==='failed');
        if(compilers.length!==2||!failed.length||compilers.some(c=>c.pid||!c.finishedAt||
            !['failed','succeeded'].includes(c.phase)||c.editorCheck!=='verified'))
          throw Error('Both Editor results must be verified before recompiling a repair.');
        if(failed.some(c=>!retries.some(r=>r.side===c.side)))return false;
        if(retries.length!==failed.length||retries.some(r=>!this.sql(`SELECT 1 FROM migration_repairs
            WHERE id=? AND side=? AND pass=? AND state='applied' AND pid IS NULL AND guard=?`)
            .get(id,r.side,r.pass,JSON.stringify(r.guard))||r.guard.recompile!==true))
          throw Error('Repair authorization changed before automatic recompile.');
        let keep;
        const repair=retries.length===1&&retries[0].guard;
        if(retained&&repair?.keepVerify){
          const nominated=repair.keepVerify;
          const test=this.pendingRepairTest(id,nominated.id,repair.mask);
          if(test&&test.seq===nominated.seq&&test.guard===retained.original&&digest(test.guard)===nominated.policy){
            this.sql('UPDATE verification_policies SET guard=? WHERE id=?').run(retained.next,nominated.id);
            this.sql('INSERT INTO verification_repairs VALUES(?,?,?)').run(nominated.id,retries[0].side,repair.files.length);
            keep=nominated.id;
          }
        }
        this.settleVerification(id,'failed pass before repair recompile'+(repair?.keepVerify&&!keep?
          ', could not confirm the nominated test and protected inputs':''),undefined,keep);
        this.#resetMigrationPass(id,true);
        this.sql("UPDATE jobs SET reason='Private repair verified. Recompiling.' WHERE id=?").run(id);
        return true;
      });
    }
    #resetMigrationPass(id,recompile=false){
      // A new wait can start before the worker sees the request or the
      // writers finish. Do not present the previous pass as this one.
      this.sql('DELETE FROM compiler_diagnostics WHERE id=?').run(id);
      this.sql('DELETE FROM burst_evidence WHERE id=?').run(id);
      this.sql('DELETE FROM migration_repairs WHERE id=?').run(id);
      for(const {side,timing,previous,phase} of this.sql(`SELECT side,timing,previous,phase FROM compiler_times
        JOIN editor_compilers USING(id,side) WHERE id=? AND timing IS NOT NULL`).all(id)){
        const pass=JSON.parse(timing);
        if(recompile)pass.recompileAfterRepair=true;
        pass.verifiedSuccess=phase==='succeeded'&&pass.verifiedAt!=null&&(!pass.peerCheck||pass.peerCheck.verifiedAt!=null);
        pass.totals=passTotals(previous&&timingView(JSON.parse(previous),false),timingView(pass,false));
        this.sql('UPDATE compiler_times SET previous=?,timing=NULL WHERE id=? AND side=?').run(JSON.stringify(pass),id,side);
      }
      this.sql(`UPDATE editor_compilers SET phase='pending',started=NULL,finished=NULL,reason='',pid=NULL
        WHERE id=? AND finished IS NOT NULL`).run(id);
    }
    // Resolve every still-queued child inside its parent's transaction.
    // A failed pass going back to held must never lend its tests to a retry.
    settleVerification(parent,state,versions,keep=null){
      if(state==='succeeded'&&versions){
        this.sql(`UPDATE verification_links SET versions=? WHERE parent=? AND versions IS NULL
          AND EXISTS(SELECT 1 FROM jobs j WHERE j.id=verification_links.id AND j.state='queued')`)
          .run(JSON.stringify(versions),parent);
      }else{
        const stale=this.sql(`UPDATE jobs SET state='stale',code=1,finished=?,
          reason='Cannot verify finish #'||(SELECT seq FROM jobs WHERE id=?)||' ('||?||'). No test dispatched.'
          WHERE state='queued' AND id IS NOT ? AND id IN (SELECT id FROM verification_links WHERE parent=? AND versions IS NULL) RETURNING id`)
          .all(Date.now(),parent,state,keep,parent);
        for(const {id} of stale)this.selections.capture(id);
      }
    }
    resumeMigration(id,token,{code,output,reason}){
      this.transaction(()=>{
        const {requested}=this.read(id);
        if(!this.sql(`UPDATE jobs SET state='held',requested=NULL,child=NULL,code=?,output=?,reason=?
            WHERE id=? AND proof=? AND pid=? AND kind='migration' AND state='finishing'`)
          .run(code,output.slice(-65536),reason.slice(0,1200),id,digest(token),process.pid).changes)
          throw Error('Lost migration ticket.');
        advanceAdmissions(this,this.read(id),'stage',Date.now());
        returnHold(this,id,requested);
        // A read overtaken by a checkpoint cannot join the new window.
        this.sql('UPDATE migration_windows SET pass=pass+1 WHERE id=? AND pid=?').run(id,process.pid);
        this.settleVerification(id,'final compile failed');
        this.trimHistory();
      });
    }
    finishEdit(id,compile,who=owner){
      if(!this.db.isTransaction)return this.transaction(()=>this.finishEdit(id,compile,who));
      const edit=this.mine(id,who);
      if(!this.sql(`UPDATE jobs SET requested=?,state='finishing'
          WHERE id=? AND state='held' AND kind='edit' AND owner=?`).run(compile?'compile':'release',id,who).changes)
        throw Error('Only an acquired edit ticket can be finished.');
      if(compile)advanceAdmissions(this,edit,'stage',Date.now());
    }
    withdrawCommand(row){
      if(row.owner!==owner||row.started!=null||row.child!=null||
         !(row.state==='queued'&&row.requested==null||row.state==='waiting'&&row.requested==='preparing'))return;
      const p=this.preparation(row.id);
      if(!p||p.ticket||p.ended!=null||this.window(row.id)||
         (row.state==='queued'?p.began!=null:!['waiting','input-error'].includes(p.phase)))return;
      return ['withdraw-test',row.id];
    }
    withdrawTest(id){
      this.mine(id);
      // No selection by product name, test name or position. Check again
      // under the same reservation as the transition to a terminal state.
      if(!this.complete(id,'cancelled',{reason:'Waiting test withdrawn by its owner.',code:130,
          reviewCheck:row=>!!this.withdrawCommand(row)},['queued','waiting']))
        throw Error('Only your queued test or passive product waiter without a preparation ticket can be withdrawn. Check status.');
    }
    cancel(id,who=owner){
      this.mine(id,who);
      if(!this.complete(id,'cancelled',{reason:'Cancelled before execution.',code:130},['queued','waiting','checking','ready']))
        throw Error('Cancellation is only safe before dispatch. A running job retains ownership through cleanup.');
    }
    trimHistory(completed){
      if(completed)this.selections.capture(completed);
      // Retain a single bounded receipt while a dependent is still visible.
      this.sql(`DELETE FROM jobs WHERE seq IN (SELECT seq FROM jobs WHERE finished IS NOT NULL
        ORDER BY finished DESC,seq DESC LIMIT -1 OFFSET ?) AND id NOT IN (SELECT parent FROM patch_dependencies)
        AND id NOT IN (SELECT source FROM compile_requests WHERE source IS NOT NULL)
        AND id NOT IN (SELECT migration FROM listener_choices UNION SELECT v.parent FROM verification_links v
          JOIN listener_choices l USING(id))`)
        .run(history);
    }
    // The requester of a reviewed split may be the patch author. Bind
    // both sides of that exact replacement to the worker's publication.
    // A changed outside region needs a fresh files recheck before consent.
    #patchSection(id,file,to,requireMapping){
      const patch=this.patchDependency(id),now=Date.now(),row=this.mine(id);
      if(!patch?.confirmed||!file.before||!file.hash||file.hash===to||!to||
         !/\.cs$/i.test(file.path)||file.hashOnly||file.rows)return;
      const parent=this.read(patch.id);
      const rows=this.sql(`SELECT id,body FROM file_sections WHERE side=? AND name=?
        AND requester=? AND expires>? LIMIT 2`).all(file.side,file.path.toLowerCase(),row.owner,now);
      if(rows.length!==1)return;
      const item=JSON.parse(rows[0].body),approval=item.approval;
      const proof=item.anchored?approval?.anchoredChange:approval?.replacement;
      if(!proof||item.id!==rows[0].id||item.path!==file.path||item.side!==file.side||
         item.requester!==row.owner||item.state!=='reviewed'||item.route!=='split'||
         !item.binding||!item.base||!item.expected||!approval.lines||!approval.commit||
         proof.from!==file.before||proof.to!==file.hash||item.meta!==file.meta||
         !Number.isSafeInteger(proof.acceptedThrough)||proof.acceptedThrough>=patch.seq||
         !Number.isSafeInteger(proof.reviewedAt)||proof.reviewedAt<parent.started||proof.reviewedAt>now||
         !item.owners.length||!item.owners.every(c=>item.accepted.includes(c.owner))||
         !sectionOwnersMatch(this,item,now))return;
      if(requireMapping&&(item.version!==to||item.lines!==approval.lines))return;
      // A successful recheck may move working offsets. Its Git projection,
      // original approvals, metadata and selected contents must survive.
      return {id:item.id,patchSeq:patch.seq,selection:proof.selection,expected:item.expected,
        proof:digest(JSON.stringify([item.binding,item.base,item.mode,item.expected,item.meta,
          item.owners.map(c=>c.owner),approval]))};
    }
    reviewedInput(id,file,to,requireMapping=false){
      const row=this.mine(id),link=this.verification(id),side=file.side;
      if(!link)return this.#patchSection(id,file,to,requireMapping);
      // Only the owner who accepted this exact split before submitting can
      // review its change. A listener proof covers one nominated build,
      // never the latest arbitrary bytes on the non-compiling side.
      const index=Object.keys(roots).indexOf(side),mask=1<<index;
      if(index<0||!link?.allowed||!(link.mask&mask)||file.hashOnly||file.rows||
         !file.hash||!to||file.hash===to||!/\.cs$/i.test(file.path))return;
      const host=link.listener,choice=host?.choice;
      const listener=!(link.allowed&mask);
      if(listener&&(!choice?.confirmed||host.side!==side||!host.allowHost||host.build!==link.allowed))return;
      const now=Date.now();
      // Writers were frozen by the same transaction as the verification.
      // Use the exact requester and ticket, not the nearest compile time.
      const candidates=this.sql(`SELECT s.id,s.body,s.requester,j.seq,j.started,j.finished FROM file_sections s
        JOIN jobs j ON j.owner=s.requester AND j.seq>? AND j.seq<? AND (j.mask & ?)<>0
        WHERE s.side=? AND s.name=? AND s.expires>? AND j.state='succeeded' AND j.code=0
          AND j.finished IS NOT NULL AND j.kind IN ('edit','migration') ORDER BY j.seq`)
        .all(link.seq,row.seq,mask,side,file.path.toLowerCase(),now);
      let found;
      for(const candidate of candidates){
        const {seq,body,requester}=candidate;
        if(listener&&choice.seq!==seq||!link.writers?.some(w=>w.seq===seq&&(w.mask&mask)))continue;
        const item=JSON.parse(body),proof=item.anchored?item.approval?.anchoredChange:item.approval?.replacement;
        // A later recheck may relocate an earlier approval onto the exact
        // guarded pre-image. Never infer consent from the new offsets alone.
        const remap=proof?.remapped;
        const preserved=Number.isSafeInteger(remap?.acceptedThrough)&&remap.acceptedThrough>=0&&
          remap.acceptedThrough<row.seq&&remap.acceptedThrough<=proof.acceptedThrough&&
          remap.selection&&remap.version===file.hash;
        // Only anchored review stores the post-edit mapping. A proposal
        // submitted as --existing never receives a pre-edit proof.
        if(!proof||item.id!==candidate.id||item.side!==side||item.path!==file.path||item.requester!==requester||
           item.state!=='reviewed'||item.route!=='split'||!item.binding||
           !item.expected||proof.from!==file.hash||proof.to!==to||item.version!==to||item.meta!==file.meta||
           !Number.isSafeInteger(proof.acceptedThrough)||proof.acceptedThrough>=row.seq&&!preserved||
           !Number.isSafeInteger(proof.reviewedAt)||!candidate.started||proof.reviewedAt<candidate.started||
           proof.reviewedAt>candidate.finished||
           item.outside!==proof.outside||!proof.selection||
           !item.owners.some(c=>c.owner===row.owner)||!item.owners.every(c=>item.accepted.includes(c.owner))||
           !sectionOwnersMatch(this,item,now))continue;
        if(item.anchored){
          if(!item.existing||item.selection!==proof.appliedSelection||!proof.ranges?.length||
             item.mapping.length!==proof.ranges.length)continue;
          let shift=0;
          if(item.mapping.some(({after,insert,remove},i)=>{
            const r=proof.ranges[i],before=after-shift;
            shift+=insert-remove;
            return !r||r.oldStart!==before+1||r.oldCount!==remove||r.newStart!==after+1||r.newCount!==insert;
          }))continue;
        }else if(item.existing||item.selection!==proof.selection)continue;
        if(found)return; // No unique association with a preceding writer.
        found={id:item.id,selection:proof.selection,writerSeq:seq,proof:digest(body),
          ...(preserved?{originalSelection:remap.selection}:{}),
          ...(item.anchored?{appliedSelection:proof.appliedSelection,ranges:proof.ranges}:{}),
          ...(listener?{listenerSeq:seq}:{})};
      }
      return found;
    }
    #currentSections(id,guard,files,requireMapping=false){
      return files.every(file=>{
        if(!file.section)return true;
        const old=guard.files.find(f=>f.side===file.side&&f.path===file.path&&f.hash===file.from);
        return old&&JSON.stringify(this.reviewedInput(id,old,file.to,requireMapping))===JSON.stringify(file.section);
      });
    }
    #reviewTable(id){
      return this.hasPatchReviews&&this.sql('SELECT 1 FROM patch_dependencies WHERE id=?').get(id)?
        'patch_input_reviews':'verification_input_reviews';
    }
    // No Editor work has started. Drop the tentative seal and let other
    // tickets pass. A ticket can request exactly one bounded review.
    pauseInputs(id,token,guard,proposal,limit){
      return this.transaction(()=>{
        const row=this.mine(id),now=Date.now(),deadline=Math.min(limit,now+300000);
        if(!this.ownsWorker(id,token)||row.state!=='checking'||row.requested!==null||row.started!==null||
          row.child!==null||this.window(id)?.loaded!=null||now>=deadline||
          this.sql(`SELECT 1 FROM ${this.#reviewTable(id)} WHERE id=?`).get(id))return false;
        const ready=this.sql(`SELECT 1 FROM verification_links v JOIN verification_policies p USING(id)
          WHERE v.id=? AND v.versions IS NOT NULL AND p.guard=? AND p.allowed=? AND p.adopted IS NULL`)
          .get(id,JSON.stringify(guard),guard.mask);
        if(!ready){
          const patch=this.patchDependency(id,true);
          if(!patch?.confirmed||proposal.listener||JSON.stringify(patch.guard)!==JSON.stringify(guard)||
             !proposal.files.length||!proposal.files.every(f=>f.section?.patchSeq===patch.seq))return false;
        }
        if(!this.#currentSections(id,guard,proposal.files))return false;
        const listener=proposal.listener;
        if(listener&&this.preparedListener(id,this.verification(id,true))?.digest!==proposal.digest)return false;
        const details=listener?{listener}:proposal.files;
        this.sql(`INSERT INTO ${this.#reviewTable(id)} VALUES(?,?,?,?,?,?,NULL)`)
          .run(id,Queue.projectBinding,proposal.digest,JSON.stringify(details),now,deadline);
        this.unseal(id);
        this.sql("UPDATE jobs SET state='waiting',requested='input-review',reason=? WHERE id=?")
          .run(listener?'Listener changed during preparation. Owner review of migration #'+listener.seq+' required in inputReview.':
            proposal.files[0].guid?'New C# metadata. Check the initial GUID and source in inputReview before dispatch.':
            'Protected C# inputs changed. Waiting for the owner to inspect inputReview before dispatch.',id);
        return deadline;
      });
    }
    inputReview(id){
      if(!this.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='verification_input_reviews'").get())return;
      const review=this.sql(`SELECT r.fingerprint AS digest,r.files,r.observed,r.deadline,r.confirmed
        FROM ${this.#reviewTable(id)} r JOIN jobs j USING(id)
        WHERE j.id=? AND j.owner=? AND r.binding=?`).get(id,owner,Queue.projectBinding);
      if(!review)return;
      const details=JSON.parse(review.files);
      review.files=Array.isArray(details)?details:[];
      if(details.listener)review.listener=details.listener;
      const row=this.mine(id);
      if(!review.confirmed&&Date.now()<review.deadline&&row.requested==='input-review'&&row.state==='waiting'&&
         row.started===null&&row.child===null&&alive(row.pid)){
        const sections=review.files.filter(f=>f.section?.patchSeq);
        if(sections.length){
          const patch=this.patchDependency(id,true);
          if(!patch?.confirmed||!this.#currentSections(id,patch.guard,sections,true)){
            review.recheck=['files','recheck',...sections.map(f=>f.section.id)];
            return review;
          }
        }
        review.confirm=['review-inputs',id,review.digest,'--verified'];
      }
      return review;
    }
    confirmInputs(id,pid,guard,proposal){
      // All file reads finished outside this transaction. Recheck the entire
      // guard and the worker. The worker repeats normal admission afterwards.
      this.transaction(()=>{
        const row=this.mine(id),review=this.inputReview(id);
        if(!review?.confirm||review.digest!==proposal.digest||row.pid!==pid||this.window(id))
          throw Error('Input review changed or expired. Inspect status again.');
        if(review.listener){
          const link=this.verification(id,true),fresh=this.preparedListener(id,link);
          if(!fresh||fresh.digest!==review.digest||link.adopted!=null||
             JSON.stringify(link.guard)!==JSON.stringify(guard))
            throw Error('Listener restoration changed. No consent recorded. Inspect status again.');
          const {id:migration,seq}=fresh.listener;
          this.sql('INSERT INTO listener_choices VALUES(?,?,?,?)').run(id,migration,seq,Queue.projectBinding);
          this.#listenerRequest(id,seq,'preparation-review');
        }else if(proposal.files.some(f=>f.section?.patchSeq)){
          const patch=this.patchDependency(id,true);
          if(!patch?.confirmed||proposal.listener||!proposal.files.every(f=>f.section?.patchSeq===patch.seq)||
             JSON.stringify(patch.guard)!==JSON.stringify(guard)||!this.#currentSections(id,guard,proposal.files,true))
            throw Error('Patch publication or reviewed section changed. No consent recorded.');
        }else if(proposal.listener||!this.#currentSections(id,guard,proposal.files)||
            !this.sql('UPDATE verification_policies SET guard=? WHERE id=? AND guard=? AND allowed=? AND adopted IS NULL')
              .run(JSON.stringify(proposal.next),id,JSON.stringify(guard),guard.mask).changes)
          throw Error('Input review changed or expired. Inspect status again.');
        const now=Date.now();
        this.sql(`UPDATE ${this.#reviewTable(id)} SET confirmed=? WHERE id=?`).run(now,id);
        this.sql("UPDATE jobs SET state='queued',requested=NULL,reason='' WHERE id=?").run(id);
        this.#rejoinAdmission(id,now);
      });
    }
    // An unresolved child must remain queued for its parent's settlement,
    // including when that parent still runs the previous worker. The marker
    // removes its FIFO reservation. Once settled it can yield as a plain waiter.
    pauseEntry(id,token,version,path,observed,deadline){
      return this.transaction(()=>{
        const row=this.mine(id);
        if(!this.ownsWorker(id,token)||!['queued','waiting','checking'].includes(row.state)||
           row.started!==null||row.child!==null||row.version!==version||this.window(id)?.loaded!=null||
           (row.requested!==null&&row.requested!=='entry-review'))return false;
        const prior=row.requested==='entry-review'&&this.entryReview(id);
        if(row.requested==='entry-review'&&(!prior||prior.path!==path||this.window(id)||
           Date.now()>=Math.min(deadline,prior.deadline)))return false;
        // The original worker observed the already approved bytes again.
        // Clear only the pause. Never adopt a new digest or extend the wait.
        if(version===observed){
          if(!prior||!version||!/^[a-f0-9]{64}$/.test(version))return false;
          this.#queueEntry(id,version);
          return true;
        }
        const unresolved=this.sql('SELECT 1 FROM verification_links WHERE id=? AND versions IS NULL').get(id);
        const state=unresolved?'queued':'waiting';
        // Waiting for the caller's own consent never pauses admission.
        trackReviewWait(this,row,null);
        this.unseal(id);
        if(!prior||prior.observedSha256!==observed)
          this.sql('INSERT OR REPLACE INTO test_entry_reviews VALUES(?,?,?,?,?,?)')
            .run(id,path,observed,Date.now(),deadline,Queue.projectBinding);
        if(!prior||prior.observedSha256!==observed||state!==row.state)
          this.sql("UPDATE jobs SET state=?,requested='entry-review',reason=? WHERE id=?")
            .run(state,observed?'Test entry changed. Owner review required before admission.':
              'Test entry unavailable. Waiting for a readable entry and owner review.',id);
        return true;
      });
    }
    entryReview(id){
      const review=this.sql(`SELECT e.path,j.version AS queuedSha256,e.observed AS observedSha256,
        e.changed AS changedAt,e.deadline FROM test_entry_reviews e JOIN jobs j USING(id)
        WHERE j.id=? AND j.owner=? AND j.state IN ('queued','waiting') AND j.requested='entry-review'
        AND j.started IS NULL AND j.child IS NULL AND e.binding=?`).get(id,owner,Queue.projectBinding);
      if(!review)return;
      if(review.observedSha256&&Date.now()<review.deadline)
        review.confirm=['review-entry',id,review.queuedSha256,review.observedSha256,'--verified'];
      return review;
    }
    #queueEntry(id,version){
      this.sql("UPDATE jobs SET state='queued',requested=NULL,version=?,reason='' WHERE id=?").run(version,id);
      this.sql('DELETE FROM test_entry_reviews WHERE id=?').run(id);
    }
    confirmEntry(id,pid,review){
      // The script was read outside the transaction. The worker checks it
      // again before any dispatch. No scopes, guard, order or times are reset.
      this.transaction(()=>{
        const row=this.mine(id),current=this.entryReview(id);
        if(!current?.confirm||row.pid!==pid||current.path!==review.path||current.changedAt!==review.changedAt||
           row.version!==review.queuedSha256||current.observedSha256!==review.observedSha256||this.window(id))
          throw Error('Entry review changed or expired. Inspect status again.');
        if(this.hasTestReuse)this.sql('DELETE FROM test_reuse WHERE id=? AND ordinal IS NULL').run(id);
        this.#queueEntry(id,current.observedSha256);
      });
    }
    entryChange(id){
      if(!this.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='test_entry_changes'").get())return;
      return this.sql(`SELECT e.path,j.version AS queuedSha256,e.observed AS observedSha256
        FROM test_entry_changes e JOIN jobs j ON j.id=e.id WHERE e.id=? AND j.owner=?`).get(id,owner);
    }
    beforeTestChanges(id){
      if(!this.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='test_input_changes'").get())return;
      const row=this.sql(`SELECT c.report FROM test_input_changes c JOIN jobs j ON j.id=c.id
        WHERE c.id=? AND j.owner=? AND j.state='stale'`).get(id,owner);
      if(row)return JSON.parse(row.report);
    }
    prerequisiteReport(id){
      const row=this.sql('SELECT stage,issues FROM test_prerequisites WHERE id=?').get(id);
      if(!row)return;
      const issues=JSON.parse(row.issues),now=Date.now();
      // Changes are a snapshot. Contacts must reflect live registrations,
      // including shared claims and releases made since the failure.
      for(const issue of issues)for(const input of issue.inputs??[]){
        input.claims=this.sql('SELECT owner,tag,seq,expires FROM file_claims '+
          'WHERE side=? AND name=? AND expires>? ORDER BY owner')
          .all(issue.side,input.path.replace(/\.meta$/i,'').toLowerCase(),now);
      }
      return {stage:row.stage,issues};
    }
    complete(id,state,{reason='',code=1,output='',errors='',pending=false,compiled,failedCompile,sharedPass,casePass,processing,sessionVerified,listenerBuild,published,publication,protectedReport,prerequisites,entryChange,inputChanges,firstScriptWait,testPhysicalMemory,testEnvironment,reviewOwner,reviewCheck}={},from=['running','finishing']){
      if(!terminal(state)&&state!=='review')throw Error('Invalid outcome.');
      const commit=()=>{
        const current=this.read(id);
        if(!from.includes(current.state)||reviewOwner!==undefined&&current.owner!==reviewOwner||
           reviewCheck&&!reviewCheck(current))return false;
        this.sql('UPDATE worker_reloads SET nonce=NULL WHERE id=? AND nonce IS NOT NULL').run(id);
        if(current.requested==='preparing')this.sql(
          'UPDATE test_preparations SET ended=?,phase=? WHERE id=? AND ended IS NULL').run(Date.now(),state,id);
        this.recordChanges(current,protectedReport);
        if(testEnvironment)this.sql("UPDATE test_entries SET context=json_set(context,'$.testEnvironment',json(?)) WHERE id=?")
          .run(JSON.stringify(testEnvironment),id);
        if(testPhysicalMemory)this.sql("UPDATE test_entries SET context=json_set(context,'$.physicalMemory',json(?)) WHERE id=?")
          .run(JSON.stringify(testPhysicalMemory),id);
        if(state==='failed'&&firstScriptWait)this.sql("UPDATE test_entries SET context=json_set(context,'$.firstScriptWait',json(?)) WHERE id=?")
          .run(JSON.stringify(firstScriptWait),id);
        if(state==='stale'&&inputChanges){
          // Do not manufacture a test entry for a run rejected before armTest.
          if(inputChanges.stage==='admission'||inputChanges.stage==='before-test'||!this.sql('SELECT 1 FROM test_entries WHERE id=?').get(id))
            this.sql('INSERT INTO test_input_changes VALUES(?,?)')
            .run(id,JSON.stringify(inputChanges));
          else this.sql("UPDATE test_entries SET context=json_set(context,'$.inputChanges',json(?)) WHERE id=?")
            .run(JSON.stringify(inputChanges),id);
        }
        if(state==='stale'&&entryChange)this.sql('INSERT INTO test_entry_changes VALUES(?,?,?)')
          .run(id,entryChange.path,entryChange.observed);
        if((state==='stale'||state==='failed')&&prerequisites)this.sql('INSERT INTO test_prerequisites VALUES(?,?,?)')
          .run(id,prerequisites.stage,JSON.stringify(prerequisites.issues));
        if(current.kind==='patch'){
          if(state==='succeeded'&&published)recordPublication(this,current,published);
          this.sql('DELETE FROM pending_patch_inputs WHERE id=?').run(id);
          this.settlePatch(current,state,current.state==='running'&&state==='succeeded'&&code===0&&published&&publication,published);
        }
        if(pending)this.sql('UPDATE refresh_windows SET pending=1 WHERE id=?').run(id);
        const end=terminal(state)?Date.now():null;
        advanceAdmissions(this,current,state,end);
        if(end)returnTurn(this,current);
        if(sharedPass&&current.kind==='compile'&&(state==='succeeded'||state==='failed'))
          this.shareCompile(id,sharedPass.token,sharedPass.batch,current.version,{code,output,errors,reason});
        this.sql(`UPDATE jobs SET state=?,reason=?,code=?,finished=?,output=?,errors=? WHERE id=?`)
          .run(state,reason.slice(0,1200),code,end,(output??'').slice(-65536),(errors??'').slice(-32768),id);
        // Named test actions also report their script exit. Never infer a
        // release time for an interrupted runner or manual review.
        if(end&&current.state==='running'&&
           this.sql("SELECT 1 FROM queue_memory WHERE id=? AND phase='scriptExit'").get(id))this.sampleMemory(id,'released',end);
        if(current.state==='review')endReviewWait(this,id);
        if(state==='review')this.sql('INSERT OR REPLACE INTO review_events(id,entered) VALUES(?,?)').run(id,Date.now());
        // Reuse a failure as a short backoff only after restoration and a
        // matching final input check. Never infer one from text or a timeout.
        if(failedCompile&&state==='failed'&&code===1&&current.state!=='review'){
          for(const {side,pid} of failedCompile.editors){
            const stamp=failedCompile.versions[side];
            if(!Number.isSafeInteger(pid)||pid<=0||!/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(stamp))continue;
            this.sql(`INSERT OR REPLACE INTO compiler_failed_inputs(side,id,editor,stamp)
              SELECT n.side,n.id,?,? FROM compiler_notices n JOIN editor_compilers c USING(id,side)
              JOIN compiler_times t USING(id,side) JOIN compiler_diagnostics d USING(id,side)
              WHERE n.side=? AND n.id=? AND n.report IS NOT NULL AND json_array_length(n.report)>0
              AND c.phase='failed' AND c.pid IS NULL AND json_extract(t.timing,'$.verifiedAt') IS NOT NULL
              AND coalesce(json_extract(d.summary,'$.locations.notRecompiled'),0)<>1`).run(pid,stamp,side,id);
          }
        }
        if(current.kind==='edit'||current.kind==='compile'||current.kind==='migration')this.closeInvitations(id);
        // Publish the proof atomically with success, never for a checkpoint,
        // a failed startup, a review resolution, or a partially restored pair.
        if(listenerBuild&&state==='succeeded'&&code===0&&current.kind==='migration'&&current.mask===3&&
           current.state==='running'&&!current.requested&&!current.child&&
           Object.keys(roots).every(side=>/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(compiled?.[side]))){
          const {side,assemblies}=listenerBuild;
          this.sql(`INSERT INTO listener_builds SELECT h.id,?,?,? FROM listener_handoffs h
            JOIN listener_origins o ON o.id=h.id AND o.side=h.side AND o.editor_pid=h.editor_pid AND o.scene=h.scene
            WHERE h.id=? AND h.side=? AND h.stage='restored'`).run(Queue.projectBinding,compiled[side],assemblies,id,side);
        }
        if(current.kind==='migration'||current.kind==='edit')this.settleVerification(id,state,code===0&&compiled);
        if(sessionVerified&&current.state==='running'&&current.kind==='script'&&end&&current.pid===process.pid)
          this.sql(`UPDATE test_entries SET context=json_set(context,'$.sessionVerified',1)
            WHERE id=? AND json_extract(context,'$.restoration.confirmed')=1`).run(id);
        if(processing)beginResults(this,current,state,end);
        else if(casePass&&state==='succeeded'&&code===0&&current.kind==='script')
          publishCase(this,current,casePass,end,this.caseFollowers(current,casePass));
        this.trimHistory(id);
        return true;
      };
      // A source-only exchange cancels and grants in one transaction.
      return this.db.isTransaction?commit():this.transaction(commit);
    }
    reap(isAlive=alive,only){
      // A blocked poll needs just its direct owner. Intake, status and
      // unbound checks still reap the whole queue, including orphans.
      const live=this.sql(`SELECT id,kind,state,requested,pid,child,created,started FROM jobs
        WHERE finished IS NULL AND state<>'review'${only?' AND id=?':''} ORDER BY seq`).all(...(only?[only]:[]));
      for(const row of live){
        if(row.state==='ready'&&Number(row.requested)<=Date.now()){
          this.complete(row.id,'cancelled',{reason:'Unclaimed edit offer expired.',code:130},['ready']);
          continue;
        }
        if(row.kind==='write'){
          if(Date.now()-row.created>=holdLimit)
            this.complete(row.id,'review',{reason:'Open source batch timed out. Check its writer before refreshing.'},['held']);
          continue;
        }
        if(row.pid?isAlive(row.pid):Date.now()-row.created<30000)continue;
        if(row.state==='processing'){
          if(!row.child||!isAlive(row.child))finishResults(this,row.id,row.pid,'Result worker lost after Editor release.');
          continue;
        }
        // The process check runs outside the write transaction. A worker
        // may register, be replaced or start while this reader is paused.
        const dispatched=row.started!=null;
        this.complete(row.id,dispatched?'review':'failed',
          {reviewCheck:current=>current.pid===row.pid&&current.started===row.started,
            reason:dispatched?'Worker lost during execution. Verify the original job and both Editors.':'Worker lost before execution.'},
          [row.state]);
      }
    }
  }

  // Mark the ticket *before* submission. Even a killed subprocess or a wrapper
  // that swallows a polling error cannot release the Editor for a new compile.
  async function nativeJob(action,store,id=process.env.UNITY_QUEUE_TICKET,token=process.env.UNITY_QUEUE_PROOF,onFailure){
    const db=store??new Queue();
    try{
      db.native(id,token,true);
      let pending=true;
      const settled=()=>{
        if(operation.unresolved())throw new UnityCliError('native_job_pending','Check the original native job before continuing.');
        if(pending)db.native(id,token,false);
        pending=false;
      };
      const operation=nativeOperation(db,id,token,roots,settled,polls,onFailure,alive);
      settled.waitForJob=operation.waitForJob;
      settled.cancelOnInvalidIL=operation.cancelOnInvalidIL;
      let dispatched=false;
      try{
        const result=await observeUnityDispatch(()=>{dispatched=true;},()=>action(settled),operation);
        settled();
        return result;
      }catch(error){
        const rejectedLocally=!dispatched&&error instanceof UnityCliError&&
          ['invalid_deadline','invalid_argv','invalid_native_arguments','client_request_limit','listener_preflight','stale_test_inputs','outside_test_scope','burst_compile_error','repeated_editor_exception','fatal_editor_exception'].includes(error.code);
        if(rejectedLocally&&error.code==='stale_test_inputs')
          db.sql('UPDATE refresh_windows SET pending=2 WHERE id=?').run(id);
        if(!operation.unresolved()&&(rejectedLocally||error.code==='automation_failed'))settled();
        throw error;
      }
    }finally{if(!store)db.close();}
  }

  function nativePending(){
    const db=new Queue();
    try{return db.mine(process.env.UNITY_QUEUE_TICKET).requested==='native';}
    finally{db.close();}
  }
  return {Queue,nativeJob,nativePending,polls};
}
