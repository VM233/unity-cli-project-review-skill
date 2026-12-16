// Local, advisory correlation only. Keep identifiers and source coordinates,
// never exception messages, absolute paths or arguments from a different run.
import path from 'node:path';
import {createHash} from 'node:crypto';

export function startupTrace(root,side,start){
  const prefix=Buffer.from(path.join(root,'Assets')+path.sep).toString('latin1').replaceAll('\\','/');
  let exception,remaining=0,origin,offset,first;
  function line(text,at){
    if(first||at<start)return;
    const header=/^((?:[A-Za-z_][\w.]{0,96})?Exception):(?:\s|$)/.exec(text);
    if(header){
      exception=header[1];origin=undefined;offset=at;remaining=48;
      return;
    }
    if(!remaining)return;
    remaining--;
    if(!text||text==='--- End of stack trace from previous location where exception was thrown ---')return;
    if(!text.startsWith('at ')){remaining=0;return;}
    const frame=/^at ([A-Za-z_][\w.+]{1,190}) \(.{0,1536}\) \[0x[a-fA-F0-9]{1,12}\] in (.{1,1536}\.cs):([1-9]\d{0,7})$/.exec(text);
    if(!frame)return;
    const file=frame[2].replaceAll('\\','/');
    if(!file.startsWith(prefix))return;
    const relative=file.slice(prefix.length);
    if(relative.length>300||!relative.split('/').every(p=>/^[\w-][\w. -]*$/.test(p)))return;
    const site={method:frame[1],path:'Assets/'+relative,line:Number(frame[3])};
    origin??=site;
    if(/\.(?:Start|Awake)$/.test(site.method))
      first={side,exception,origin,entry:site,offset};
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
    found.push({seq:row.seq,match:context?'same-load':'recent',...JSON.parse(row.site)});
  }
  return found.length?found:undefined;
}

export function startupMessage(notice){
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
export const startupNotices=()=>handoff().startupNotices??[];
