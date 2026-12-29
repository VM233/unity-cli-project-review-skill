// Persist only compiler locations and bounded identifiers, never a second copy of messages or logs.
// Neither this history nor the Pipeline fallback grants a write/repair permit.
import fs from 'node:fs';
import path from 'node:path';
import {deflateRawSync,inflateRawSync} from 'node:zlib';

const maxEntries=8192,maxBytes=1024*1024,maxStored=128*1024,pageSize=128;
const positive=n=>Number.isSafeInteger(n)&&n>0&&n<=999999999;

function site(root,file,line,column,code,privateView){
  if(typeof file!=='string'||file.length>512||!file.isWellFormed()||!positive(line)||
     column!=null&&!positive(column)||typeof code!=='string'||!/^CS\d{4,5}$/.test(code))return;
  file=file.replaceAll('\\','/');
  const prefix=root.replaceAll('\\','/')+'/';
  if(file.startsWith(prefix))file=file.slice(prefix.length);
  if(!file.endsWith('.cs')||!(file.startsWith('Assets/')||
    privateView&&/^(?:Packages|Library\/PackageCache)\//.test(file)))return;
  if(file.split('/').some(p=>!p||/^[. ]|[. ~]$|[:*?"<>|\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(p)||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p)))return;
  return {path:file,line,column:column??null,code};
}

export const siteKey=s=>[s.path,s.line,s.column,s.code].join('\0');

export function parseCompilerSite(root,raw,privateView=false){
  const m=/^(.{1,512}?\.cs)\((\d{1,9})(?:,(\d{1,9}))?\)\s*:?\s*(?:error\s+)?(CS\d{4,5})\b/.exec(raw.trim());
  if(m)return site(root,m[1],+m[2],m[3]?+m[3]:null,m[4],privateView);
}

// A short CLI result may be a prefix of this project's current Pipeline
// receipt. Never read a stale, replaced-during-read or unbound file.
const statusPath=root=>path.join(root,'Temp','pipeline_recompile_status.json');
function signature(s){
  return [s.dev,s.ino,s.size,s.ctimeNs,s.mtimeNs].join('/');
}
export function pipelineStamp(root){
  try{
    const parent=fs.lstatSync(path.join(root,'Temp'),{throwIfNoEntry:false});
    if(!parent)return null;
    if(!parent.isDirectory()||parent.isSymbolicLink())return;
    const s=fs.lstatSync(statusPath(root),{throwIfNoEntry:false,bigint:true});
    if(!s)return null;
    if(s.isFile()&&s.nlink===1n&&s.size<=4194304n)return signature(s);
  }catch{/* Optional evidence only. */}
}
function recoverPrefix(root,before,data,reported){
  if(before===undefined||data?.status!=='completed'||data.failed!==true||
    !Array.isArray(data.errors)||!data.errors.length||data.errors.length>=reported)return;
  try{
    const stamp=pipelineStamp(root);
    if(!stamp||stamp===before)return;
    const fd=fs.openSync(statusPath(root),'r');
    let bytes;
    try{
      const s=fs.fstatSync(fd,{bigint:true});
      if(!s.isFile()||s.nlink!==1n||signature(s)!==stamp)return;
      bytes=Buffer.alloc(Number(s.size));
      if(fs.readSync(fd,bytes,0,bytes.length,0)!==bytes.length||
         signature(fs.fstatSync(fd,{bigint:true}))!==stamp)return;
    }finally{fs.closeSync(fd);}
    if(pipelineStamp(root)!==stamp)return;
    const result=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
    if(result.status!=='completed'||result.failed!==true||!Array.isArray(result.errors)||
       result.errors.length!==reported||!result.errors.every(v=>typeof v==='string'&&v.length))return;
    if(data.errors.every((v,i)=>result.errors[i]===(typeof v==='string'?v:v?.raw)))return result.errors;
  }catch{/* Do not turn missing diagnostics into an uncertain compile. */}
}

// An IL postprocessor can fail without a C# site. Keep only identifiers
// from one compiler diagnostic. Never infer an assembly from neighboring
// log lines, a previous run, or another Editor's Pipeline status file.
function postprocessorFailure(text){
  if(typeof text!=='string'||text.length>65536||!text.includes('ILPostProcessor has thrown an exception:'))return;
  const lines=text.split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
  const headers=lines.filter(line=>line.startsWith('Processing assembly '));
  if(headers.length!==1)return;
  const assembly=/^Processing assembly Library\/Bee\/artifacts\/[A-Za-z0-9_.-]{1,128}\/([A-Za-z0-9_][A-Za-z0-9_.-]{0,126}\.dll), with \d+ defines and \d+ references$/.exec(headers[0])?.[1];
  const i=lines.findIndex(line=>line.includes(': ILPostProcessor has thrown an exception:'));
  if(!assembly||i<2||lines.indexOf(headers[0])>=i-1)return;
  const match=/^([A-Za-z_][\w.]{1,159}): ILPostProcessor has thrown an exception: ([A-Za-z_][\w.]{0,139}Exception)(?=:|$)/.exec(lines[i]);
  if(!match||lines[i-1]!=='running '+match[1])return;
  const [,processor,exception]=match;
  const prefix=processor.slice(0,processor.lastIndexOf('.')+1);
  let firstFrame,processorFrame;
  for(const line of lines.slice(i+1,i+17)){
    const frame=/^at ([A-Za-z_][\w.+]{1,199})\(/.exec(line)?.[1];
    if(!frame)break;
    firstFrame??=frame;
    if(prefix&&frame.startsWith(prefix)){processorFrame=frame;break;}
  }
  return {assembly,processor,exception,firstFrame,processorFrame};
}

export function collectCompilerErrors(root,reply,before,prior){
  const data=reply.data,count=data?.summary?.errors;
  const reported=Number.isSafeInteger(count)&&count>=0?count:null;
  const inner=Array.isArray(data?.errors)&&data.errors.length>0;
  const cli=inner?data.errors:Array.isArray(reply.errors)?reply.errors:[];
  const pipeline=recoverPrefix(root,before,data,reported);
  const entries=pipeline??cli,rows=[],processors=[];
  const notRecompiled=data==null&&reply.success!==true&&cli.length===1&&cli[0]?.code==='COMMAND_FAILED'&&
    typeof cli[0].message==='string'&&cli[0].message.includes('Scripts still have compile errors; nothing was recompiled.');
  const short=[reply,data,data?.summary].some(v=>v?.truncated===true||v?.errorsTruncated===true||v?.hasMore===true);
  let located=0,mapped=0,size=2,capped=false;
  // Keep the page and byte limits unchanged. Each public site needs only
  // its first retained offset, even when hundreds of diagnostics repeat.
  const first=new Map(),matches=[];
  function add(item){
    if(!item)return;
    located++;
    if(capped)return;
    const encoded=JSON.stringify(item);
    size+=Buffer.byteLength(encoded)+1;
    if(rows.length>=maxEntries||size>maxBytes){capped=true;return;}
    if(prior){
      const key=siteKey(item);
      if(prior.sites.has(key)){
        if(!first.has(key))first.set(key,rows.length);
        matches.push(rows.length);
      }
    }
    rows.push(encoded);
  }
  for(const item of entries){
    const start=located;
    const structured=site(root,item?.file,item?.line,item?.column,item?.code,true);
    if(structured)add(structured);
    else{
      const text=typeof item==='string'?item:typeof item?.raw==='string'?item.raw:item?.message;
      if(data?.failed===true&&data.status==='completed'&&reported>0&&processors.length<=8){
        const failure=postprocessorFailure(text);
        if(failure)processors.push(failure);
      }
      if(typeof text==='string')for(const line of text.matchAll(/[^\r\n]+/g))
        add(parseCompilerSite(root,line[0].slice(0,640),true));
    }
    if(located===start+1)mapped++;
  }
  // Bound both the uncompressed read and the per-ticket disk cost. Keep
  // duplicates in compiler order so counts are comparable to the CLI.
  let records;
  for(;;){
    records=deflateRawSync('['+rows.join(',')+']',{level:1});
    if(records.length<=maxStored)break;
    rows.length=Math.floor(rows.length/2);
    capped=true;
  }
  const matched=matches.filter(index=>index<rows.length).length;
  const priorNotice=prior&&{seq:prior.seq,observed:prior.observed,sampled:prior.sites.size,
    matched,notInNotice:rows.length-matched,firstOffsets:[...first.values()].filter(index=>index<rows.length)};
  return {records,summary:{
    ...(priorNotice?{priorNotice}:{}),
    ...(processors.length?{ilPostProcessing:processors.slice(0,8)}:{}),
    ...(processors.length>8?{morePostprocessors:true}:{}),
    ...(notRecompiled?{notRecompiled:true}:{}),
    source:pipeline?'pipeline':inner?'cli':'envelope',reported,received:cli.length,
    located,available:rows.length,capped,
    ...(short?{upstreamTruncated:true}:{}),
    complete:inner&&!processors.length&&!short&&reported>0&&reported===mapped&&entries.length===reported&&!capped
  }};
}

// Called in the same transaction as the verdict. The pass counter follows
// the per-Editor CLI attempts in compiler_times, including successful ones.
export function recordCompilerErrors(db,id,side,{summary,records}){
  const {stage,pass}=db.sql(`SELECT CASE WHEN j.kind='migration' THEN j.requested ELSE 'compile' END AS stage,
    1+COALESCE(json_extract(t.previous,'$.totals.passes'),0) AS pass
    FROM jobs j LEFT JOIN compiler_times t ON j.id=t.id AND t.side=? WHERE j.id=?`).get(side,id);
  const info={side,pass,stage,...summary,command:'errors '+id+' '+side+' --pass '+pass};
  if(summary.notRecompiled)info.historyCommand='errors '+id;
  db.sql('INSERT INTO compiler_error_sets VALUES(?,?,?,?,?)').run(id,side,pass,JSON.stringify(info),records);
  db.sql(`DELETE FROM compiler_error_sets WHERE id=? AND side=? AND pass IN
    (SELECT pass FROM compiler_error_sets WHERE id=? AND side=? ORDER BY pass DESC LIMIT -1 OFFSET 4)`).run(id,side,id,side);
  return info;
}

const usage='Use errors <ticket id> [<role> [--pass N] [--offset N] [--limit 1..512]].';
export function errorReceipt(db,id,[side,...args]){
  if(!id||side?.startsWith('--'))throw Error(usage);
  const opts={};
  for(let i=0;i<args.length;i+=2){
    const name=args[i].slice(2),n=Number(args[i+1]);
    if(!['--pass','--offset','--limit'].includes(args[i])||Object.hasOwn(opts,name)||
      !/^\d+$/.test(args[i+1])||!Number.isSafeInteger(n)||n<(name==='offset'?0:1)||name==='limit'&&n>512)throw Error(usage);
    opts[name]=n;
  }
  const row=db.mine(id);
  // Only the owner of an actually joined compile may read its compiler
  // receipt. Keep the follower's own id on every paging command.
  const source=row.kind==='compile'&&db.compileSource(id)?.id||id;
  const found=db.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='compiler_error_sets'").get();
  const sets=found?db.sql(`SELECT e.summary,json_extract(d.summary,'$.locations.pass')=e.pass AS current
    FROM compiler_error_sets e LEFT JOIN compiler_diagnostics d ON d.id=e.id AND d.side=e.side
    WHERE e.id=? ORDER BY e.pass DESC,e.side`).all(source)
    .map(r=>{
      const item={...JSON.parse(r.summary),current:!!r.current};
      if(source!==id){
        item.command='errors '+id+' '+item.side+' --pass '+item.pass;
        if(item.historyCommand)item.historyCommand='errors '+id;
      }
      return item;
    }):[];
  const identity={id,seq:row.seq,state:row.state};
  if(!side)return {...identity,sets,reason:sets.length?undefined:'No recorded errors. Earlier workers kept only the current preview.'};
  const set=sets.find(s=>s.side===side&&(!opts.pass||s.pass===opts.pass));
  if(!set)throw Error('No retained errors for that Editor/pass. List retained sets with errors '+id+'.');
  if(set.notRecompiled){
    // A previous pass is a navigation hint only. Never carry locations
    // or restart instructions across a skipped run or a successful pass.
    let previous=set;
    while(previous?.notRecompiled)previous=sets.find(s=>s.side===side&&s.pass===previous.pass-1);
    if(previous)set.previousFailure={pass:previous.pass,command:previous.command};
  }
  const {offset=0,limit=pageSize}=opts;
  if(offset>set.available)throw Error('Offset exceeds available locations.');
  const {records}=db.sql('SELECT records FROM compiler_error_sets WHERE id=? AND side=? AND pass=?').get(source,side,set.pass);
  const all=JSON.parse(inflateRawSync(records,{maxOutputLength:maxBytes}).toString());
  const items=all.slice(offset,offset+limit);
  if(set.priorNotice){
    const {seq,firstOffsets}=set.priorNotice;
    const seen=new Set(firstOffsets.map(index=>siteKey(all[index])));
    for(const item of items)if(seen.has(siteKey(item)))item.previousSeq=seq;
  }
  const nextOffset=offset+items.length<all.length?offset+items.length:null;
  return {...identity,...set,offset,items,nextOffset};
}
