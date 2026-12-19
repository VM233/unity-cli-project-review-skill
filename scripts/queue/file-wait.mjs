// Wait outside the Editor and publication queues. A local Git change is a
// reason to inspect, never proof of a push, ownership or permission to write.
import {setTimeout as sleep} from 'node:timers/promises';
import {clockMs} from './compiler-timing.mjs';
import {directPath,fileSelection,gitState,repository,sectionContacts} from './file-claims.mjs';
import {observeShares} from './shared-files.mjs';
import {acknowledgementView,sectionDecisions} from './file-sections.mjs';
import {releaseRequest} from './claim-requests.mjs';
import {readManifest} from './verification-inputs.mjs';

// Unlike a release wait, approval need not remove the original owner.
// Sample the specific proposals only and never keep a snapshot while asleep.
async function waitForDecisions(store,who,args,now,pause){
  const seconds=args.at(-2)==='--seconds'?args.splice(-2)[1]:'3600';
  if(!args.length||args.length>32||new Set(args).size!==args.length||
     args.some(id=>!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id))||
     !/^\d+$/.test(seconds)||Number(seconds)>86400)
    throw Error('Use files wait --section <1 to 32 distinct proposal ids> [--seconds 0..86400].');
  const started=now(),until=started+Number(seconds)*1000;
  let initial;
  for(;;){
    const at=now();
    const read=db=>({sections:sectionDecisions(db,who,args,at),held:ownReservation(db,who)});
    const current=store.snapshot?store.snapshot(read):read(store);
    if(Array.isArray(current))return {waitReason:'no-history'};
    const {sections,held}=current;
    const pending=sections.filter(s=>s.state==='pending').map(s=>s.id);
    const snapshot=JSON.stringify(sections);
    const waitReason=pending.length!==args.length||initial&&snapshot!==initial?'section-update':
      held?'own-reservation':at>=until?'timeout':undefined;
    if(waitReason)return {waitReason,elapsedMs:at-started,sections,
      ...(pending.length?{waitForPending:['files','wait','--section',...pending]}:{})};
    initial=snapshot;
    await pause(Math.min(until-at,at-started<30000?1000:3000));
  }
}

function ownReservation(db,who){
  return !!db.sql(`SELECT 1 FROM git_publications WHERE owner=?
    UNION ALL SELECT 1 FROM jobs WHERE finished IS NULL AND owner=? AND state IN ('ready','held') LIMIT 1`).get(who,who);
}

function registrations(store,who,targets,at,requestId){
  const read=db=>{
    const publications=db.sql('SELECT id,owner,mask FROM git_publications').all();
    const held=ownReservation(db,who);
    const sections=db.sql('SELECT id,requester FROM file_sections WHERE side=? AND name=? AND expires>? ORDER BY id');
    const acknowledged=db.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='section_acknowledgements'").get()&&
      db.sql('SELECT body FROM file_sections WHERE id=? AND EXISTS(SELECT 1 FROM section_acknowledgements WHERE section=?)');
    const claims=targets.map(({side,path})=>{
      const name=path.toLowerCase();
      const requests=sections.all(side,name,at);
      for(const request of requests){
        if(!acknowledged||request.requester!==who)continue;
        const row=acknowledged.get(request.id,request.id);
        if(row)Object.assign(request,acknowledgementView(db,JSON.parse(row.body),who,at));
      }
      return {owners:sectionContacts(db,side,name,who,at),sections:requests};
    });
    let request;
    if(requestId){
      const row=releaseRequest(db,requestId,at);
      if(row&&row.requester===who&&row.side===targets[0].side&&row.path===targets[0].path)
        request={id:row.id,owner:row.owner,expires:row.expires,acknowledged:row.acknowledged,condition:row.condition};
    }
    return {held,claims,publications,request};
  };
  const view=store.snapshot?store.snapshot(read):read(store);
  if(!Array.isArray(view))return view;
}

function changes(before,after){
  if(!before||!after||before.repo!==after.repo||before.entries.length!==after.entries.length||
     before.entries.some((entry,i)=>entry.name!==after.entries[i].name))return;
  return after.entries.flatMap(({name,blob},i)=>before.entries[i].blob===blob?[]:
    [{name,from:before.entries[i].blob,to:blob}]);
}

export async function waitForFiles(store,roots,who,[scope,...args],
  {now=clockMs,pause=sleep,observe=observeShares,status=gitState,input=process.stdin}={}){
  if(process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
    throw Error('Wait for file registration changes outside a queue job.');
  if(scope==='--section')return waitForDecisions(store,who,args,now,pause);
  const roles=Object.keys(roots);
  const sides=scope==='both'&&roles.length===2?roles:Object.hasOwn(roots,scope)?[scope]:[];
  let seconds,requestId,orCommit=false,onAck=false;
  while(args[0]?.startsWith('--')){
    const option=args.shift();
    if(option==='--seconds'&&seconds===undefined&&/^\d+$/.test(args[0])&&Number(args[0])<=86400)
      seconds=Number(args.shift());
    else if(option==='--request'&&!requestId&&/^[0-9a-f-]{36}$/.test(args[0]))requestId=args.shift();
    else if(option==='--or-commit'&&!orCommit)orCommit=true;
    else if(option==='--on-ack'&&!onAck)onAck=true;
    else throw Error('Use files wait <scope> [--seconds 0..86400] [--or-commit] [--on-ack] [--request <release id>] <file...|->.');
  }
  if(!sides.length)throw Error('Specify a project role or both for a paired queue.');
  const {paths,metadata}=fileSelection(args.length===1&&args[0]==='-'?await readManifest(input,'files wait'):args);
  if(paths.some(directPath))throw Error('Files outside Unity inputs need no registration. Edit them directly.');
  const targets=paths.flatMap(path=>sides.map(side=>({side,path,metaOnly:metadata.has(path.toLowerCase())})));
  const mask=sides.reduce((n,side)=>n|1<<roles.indexOf(side),0);
  const names=paths.map(path=>metadata.has(path.toLowerCase())?path+'.meta':path);
  const free=view=>names.filter((_,i)=>sides.every((_,j)=>!view.claims[i*sides.length+j].owners.length));
  if(requestId&&(targets.length!==1||metadata.size||onAck||orCommit))
    throw Error('Wait for one release request with its original role and path.');
  const sample=()=>registrations(store,who,targets,now(),requestId);
  const answered=view=>requestId&&(!view.request||view.request.acknowledged!=null);
  const received=view=>onAck&&view.claims.some(c=>c.sections.some(s=>s.acknowledgements?.length));
  const read=()=>observe(roots,targets,repository);
  const started=now(),until=started+(seconds??3600)*1000;
  let baseline,publishers=[],nextGit=Infinity;

  for(;;){
    const view=sample();
    if(!view)return {waitReason:'no-history'};
    const available=free(view),due=available.length||received(view)||answered(view)||now()>=until;
    if(!due&&view.held)return {waitReason:'own-reservation'};
    const active=view.publications.filter(p=>p.mask&mask).map(p=>p.id);
    const returned=publishers.some(id=>!active.includes(id));
    publishers=active;
    // No database snapshot spans Git or sleep. Normally read Git only at
    // entry and handoff. A publication return is a hint, with a slow fallback
    // for a short publication between samples or a commit outside the queue.
    if(!due&&!baseline){
      baseline=await read();
      nextGit=now()+30000;
      continue;
    }
    if(due||orCommit&&(returned||now()>=nextGit)){
      const snapshot=await read();
      nextGit=now()+30000;
      const diffs=targets.map(t=>changes(baseline?.get(t),snapshot.get(t)));
      const moved=diffs.some(diff=>diff?.length);
      if(due||orCommit&&moved){
        const states=new Map(await Promise.all(sides.map(async side=>
          [side,await status(roots[side],paths,undefined,metadata)])));
        const last=sample();
        if(!last)return {waitReason:'no-history'};
        // A different owner may already have picked up the file during Git.
        // Only signal paths observed without other owners on both reads.
        const released=free(last).filter(name=>available.includes(name));
        const pending=names.filter(name=>!released.includes(name));
        if(!released.length&&!(orCommit&&moved)&&!received(last)&&!answered(last)&&now()<until)continue;
        const files=targets.map((t,i)=>{
          const current=snapshot.get(t),initial=baseline?.get(t),contact=last.claims[i];
          const state=states.get(t.side).get(t.path);
          const reasons=[];
          if(contact.owners.length)reasons.push('other-owner');
          if(contact.sections.length)reasons.push('section');
          if(!current||baseline&&!diffs[i])reasons.push('baseline-unavailable');
          if(current&&!current.entries[0].blob)reasons.push('missing-in-head');
          if(current?.entries.some(e=>e.staged!==e.blob))reasons.push('index-changed');
          if(state.git!=='clean')reasons.push(state.git==='changed'?'local-changes':'git-unavailable');
          return {...t,...contact,...state,...current,initialHead:initial?.head,headChanges:diffs[i],review:reasons};
        });
        const clean=released.filter(name=>{
          const first=names.indexOf(name)*sides.length;
          const group=files.slice(first,first+sides.length);
          if(group.length===2&&group.every(f=>f.entries)&&
             JSON.stringify(group[0].entries.map(e=>e.blob))!==JSON.stringify(group[1].entries.map(e=>e.blob)))
            for(const file of group)file.review.push('different-head-blobs');
          return group.every(f=>!f.review.length);
        });
        const waitReason=clean.length?'unclaimed':released.length?'needs-review':
          answered(last)?last.request?'acknowledged':'request-ended':
          received(last)?'acknowledged':orCommit&&moved?'local-commit':'timeout';
        return {waitReason,scope,elapsedMs:now()-started,unclaimed:released,clean,files,
          ...(requestId?last.request?{request:last.request}:{inspectClosure:['files','closed',requestId]}:{}),
          ...(pending.length?{waitForRelease:['files','wait',scope,...pending]}:{}),
          inspect:['files','check',scope,...names]};
      }
    }
    const remaining=until-now();
    if(remaining>0)await pause(Math.min(remaining,now()-started<30000?1000:3000));
  }
}
