// Local, advisory correlation only. Keep identifiers and source coordinates,
// never exception messages, absolute paths or arguments from a different run.
import path from 'node:path';
import {createHash} from 'node:crypto';

// A MonoBehaviour may run a complete test inside Start. Only a direct
// initialization frame on the same component is positive startup evidence.
// A command deeper in that chain takes precedence. Ambiguous stacks stay local.
const lifecycle=/\.(?:Start|Awake)$/;
const commandMethod=/\.(?:Command|ExecuteCommand|RunCommand|SendCommand)(?:Async)?$/;
function initializing(entry,via){
  if(!via||entry.path!==via.path||!lifecycle.test(entry.method))return false;
  const type=entry.method.slice(0,entry.method.lastIndexOf('.')+1);
  return via.method.startsWith(type)&&/^(?:Init|Initialize|Initialise|Bootstrap)(?:[A-Z0-9_]\w*)?$/.test(via.method.slice(type.length));
}
function isStartup(site){
  return site.phase==='startup'&&initializing(site.entry,site.via)&&!commandMethod.test(site.origin.method);
}
export function confirmedStartups(sites){
  const known=sites?.filter(isStartup);
  return known?.length?known:undefined;
}

export function startupTrace(root,side,start){
  const prefix=Buffer.from(path.join(root,'Assets')+path.sep).toString('latin1').replaceAll('\\','/');
  let exception,detail,remaining=0,origin,caller,previous,command,offset,first;
  function line(text,at){
    if(first||at<start)return;
    const header=/^((?:[A-Za-z_][\w.]{0,96})?Exception):(?:\s|$)/.exec(text);
    if(header){
      exception=header[1];detail=text.slice(header[0].length).trim();
      origin=caller=previous=undefined;command=false;offset=at;remaining=48;
      return;
    }
    if(!remaining)return;
    remaining--;
    if(!text||text==='--- End of stack trace from previous location where exception was thrown ---')return;
    if(!text.startsWith('at ')){remaining=0;return;}
    const frame=/^at ([A-Za-z_][\w.+]{1,190}) \(.{0,1536}\) \[0x[a-fA-F0-9]{1,12}\] in (.{1,1536}\.cs):([1-9]\d{0,7})$/.exec(text);
    // An unparsed project frame cannot prove a direct initialization call.
    if(!frame){
      if(text.replaceAll('\\','/').includes(prefix))previous=undefined;
      return;
    }
    const file=frame[2].replaceAll('\\','/');
    if(!file.startsWith(prefix))return;
    const prior=previous;
    previous=undefined;
    const relative=file.slice(prefix.length);
    if(relative.length>300||!relative.split('/').every(p=>/^[\w-][\w. -]*$/.test(p)))return;
    const site={method:frame[1],path:'Assets/'+relative,line:Number(frame[3])};
    if(!origin)origin=site;
    else if(!lifecycle.test(site.method))caller??=site;
    command||=commandMethod.test(site.method);
    if(lifecycle.test(site.method)){
      const common={side,exception,origin,entry:site,offset};
      if(!command&&initializing(site,prior))first={...common,phase:'startup',via:prior};
      else{
        first={...common,phase:'runtime',caller};
        if(commandMethod.test(origin.method))first.resultHash=createHash('sha256').update(detail,'latin1').digest('hex');
      }
    }
    previous=site;
  }
  return {line,result:()=>first};
}

function editorView(s){
  return {pid:Number.isSafeInteger(s.pid)&&s.pid>0?s.pid:null,
    scene:typeof s.scene==='string'&&s.scene.length<=1024&&!path.isAbsolute(s.scene)?s.scene:null,
    stable:s.stable===true,playing:typeof s.playing==='boolean'?s.playing:null,
    paused:typeof s.paused==='boolean'?s.paused:null,dirty:typeof s.dirty==='boolean'?s.dirty:null,
    idleHost:s.playing===true&&s.idleHost===true};
}

// The test entry is deliberately different across consumers. A load match
// requires the same roots, saved Editors, counters and assembly bytes as
// well as project metadata and the source half of the existing stamp.
// It is never a write grant.
export function entryContext(editors,loaded,{version,assemblies},metadata){
  const initialEditors=Object.fromEntries(editors.map(s=>[s.side,editorView(s)]));
  const complete=loaded&&/^[a-f0-9]{64}$/.test(metadata)&&/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(version)&&assemblies&&
    editors.length&&Object.values(initialEditors).every(s=>s.pid&&s.stable&&s.scene&&
      s.dirty===false&&s.paused===false&&(s.playing===false||s.idleHost));
  const signature=complete?createHash('sha256').update(JSON.stringify(
    [initialEditors,loaded,assemblies,metadata,version.slice(65)])).digest('hex'):null;
  return {initialEditors,signature};
}

// The child receipt can corroborate a command. It must echo a result with
// the same exception and stack in this checkout. Never open a path supplied
// by the script or report command arguments, output text or another run's data.
function commandReceipt(root,site,errors){
  if(!root||!errors||!commandMethod.test(site.origin.method))return;
  const same=(a,b)=>a&&b&&a.method===b.method&&a.path===b.path&&a.line===b.line;
  let trace,operation,match;
  for(const raw of errors.slice(-32768).split('\n')){
    const text=raw.slice(0,4096).trim();
    const header=/^(?:[\w.-]{1,64}\s+)?((?:[A-Za-z_][\w.]{0,96})?Exception):\s+(([A-Za-z][\w-]{0,31})(?: [^:\r\n]{1,512})?:\s+\S.*)$/.exec(text);
    if(header&&(header[1]===site.exception||header[1]==='System.'+site.exception)){
      trace=startupTrace(root,site.side,site.offset);
      trace.line(site.exception+': '+Buffer.from(header[2]).toString('latin1'),site.offset);
      operation=header[3];
      continue;
    }
    if(!trace)continue;
    trace.line(Buffer.from(text).toString('latin1'),site.offset);
    const found=trace.result();
    if(!found)continue;
    if(found.resultHash&&same(found.origin,site.origin)&&same(found.entry,site.entry)&&
       found.caller&&(!site.phase||(same(found.caller,site.caller)&&found.resultHash===site.resultHash))){
      if(match)return; // Older receipts have no result digest. Never guess among multiple matches.
      match={caller:found.caller,operation};
    }
    trace=undefined;
  }
  return match;
}

function runtimeMessage(site){
  const {side,exception,origin,entry,caller,phase,operation}=site;
  const location=where=>where.method+' ('+where.path+':'+where.line+')';
  const label=phase==='command'?'test command'+(operation?' '+operation:''):'runtime';
  return side+' '+label+': '+exception+' at '+location(origin)+
    (caller?', called by '+location(caller):'')+', via '+entry.method+'.';
}

// Old receipts only recorded the outer callback. Correct their display
// without rewriting history. Only the original owner may read child output.
export function testDiagnostics(db,row,roots,own,detail){
  let reason=row.reason;
  if(!detail&&!reason?.includes(' startup: '))return {reason};
  const sites=db.startupSites(row.id);
  if(!sites)return {reason};
  const runtimeEvidence=[];
  let errors;
  for(const site of sites){
    if(isStartup(site))continue;
    const legacy=!site.phase;
    const {side,exception,origin,entry,offset,caller}=site;
    const local={side,exception,origin,entry,offset,caller,phase:'runtime'};
    if(own&&row.state==='failed'&&commandMethod.test(site.origin.method)){
      errors??=db.result(row.id).errors??'';
      const result=commandReceipt(roots[site.side],site,errors);
      if(result)Object.assign(local,result,{phase:'command'});
    }
    runtimeEvidence.push(local);
    if(reason&&(legacy||local.operation))
      reason=reason.replace(legacy?startupMessage(site):runtimeMessage(site),runtimeMessage(local));
  }
  return {reason,startupEvidence:detail?confirmedStartups(sites):undefined,
    runtimeEvidence:detail&&runtimeEvidence.length?runtimeEvidence:undefined};
}

export function recentStartups(db,roles,masks,context){
  const found=[];
  for(const side of roles){
    const row=db.sql("SELECT j.seq,e.site,e.signature FROM startup_evidence e JOIN jobs j ON j.id=e.id "+
      "JOIN test_reports r ON r.id=e.id WHERE e.side=? AND (j.mask & ?)<>0 AND j.state='failed' AND r.script_code<>0 "+
      "AND NOT EXISTS (SELECT 1 FROM jobs n WHERE n.finished>j.finished AND (n.mask & ?)<>0 AND "+
      "(n.kind IN ('edit','migration','patch','write','open') OR (n.state='succeeded' AND "+
      "EXISTS (SELECT 1 FROM test_reports x WHERE x.id=n.id AND x.script_code=0)))) "+
      "ORDER BY j.finished DESC,j.seq DESC LIMIT 1").get(side,masks[side],masks[side]);
    if(!row)continue;
    if(context&&(!context.signature||row.signature!==context.signature))continue;
    const site=JSON.parse(row.site);
    if(isStartup(site))found.push({seq:row.seq,match:context?'same-load':'recent',...site});
  }
  return found.length?found:undefined;
}

export function failureMessage(site){
  return isStartup(site)?startupMessage(site):runtimeMessage(site);
}

function startupMessage(notice){
  const {seq,side,exception,origin,entry,match}=notice;
  return (seq?'#'+seq+' '+match+' ':'')+side+' startup: '+exception+' at '+origin.method+
    ' ('+origin.path+':'+origin.line+'), via '+entry.method+'.';
}

export function warnStartups(notices,reported=new Set()){
  for(const notice of notices??[]){
    const key=['startup',notice.seq,notice.side,notice.match].join('/');
    if(reported.has(key))continue;
    reported.add(key);
    console.error('Editor queue',startupMessage(notice),notice.match==='recent'?
      'Inputs not yet compared. Check before repeating this startup.':
      'Same recorded load. Verify the shared entry point before repeating. The ticket continues.');
  }
}

// These snapshots only describe handoff. Inspect the live state before
// changing Play mode. In particular they cannot authorize stopping a host.
function handoff(){
  if(!process.env.UNITY_QUEUE_TICKET)return {};
  return JSON.parse(process.env.UNITY_QUEUE_TEST_INPUTS??'{}');
}
export const initialEditors=()=>handoff().initialEditors??{};
export const startupNotices=()=>confirmedStartups(handoff().startupNotices)??[];
