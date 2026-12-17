// Read-only, on demand. A compiler failure can mask errors in consumers
// which Bee never attempted. Nothing from this module is a queue verdict.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {errorReceipt} from './compiler-errors.mjs';
import {availableBytes,MiB,minimumFree,recoveredFree} from './compile-budget.mjs';
import {powerShell} from './idle-memory.mjs';

const same=(a,b)=>path.relative(a,b)==='';
const slash=file=>file.replaceAll('\\','/');
const local=file=>!file.includes('\\')&&!/[:\x00-\x1f"]/.test(file)&&
  file.split('/').every(part=>part&&part!=='.'&&part!=='..'&&!/[. ]$/.test(part));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const helper=fileURLToPath(new URL('./diagnose-bee.ps1',import.meta.url));

function checked(file,folder=false){
  const stat=fs.lstatSync(file);
  if(!(folder?stat.isDirectory():stat.isFile())||!same(file,fs.realpathSync.native(file)))
    throw Error('Expected a regular local Bee input without redirection.');
  return stat;
}

// Read the Editor graph, not the newest file by mtime. In particular,
// a similarly named reference in a different DAG is not a direct edge.
export function parseResponse(dir,name,body){
  const sources=[],references=[],flags=[];
  let output,unsupported=false;
  for(const line of body.split(/\r?\n/)){
    if(!line)continue;
    let m;
    if((m=/^[-/]out:"([^"]+)"$/i.exec(line)))output=slash(m[1]);
    else if((m=/^[-/]r:"([^"]+)"$/i.exec(line)))references.push(slash(m[1]));
    else if((m=/^"([^"]+\.cs)"$/i.exec(line)))sources.push(slash(m[1]));
    else if(/^[-/](?:define:[\w.;,]+|langversion:[\w.]+|unsafe[+-]?|nullable(?::\w+)?|checked[+-]?)$/i.test(line))flags.push(line);
    else if(/^@|^[-/](?:r|reference|define|langversion|lib|recurse):|\.cs"?$/i.test(line))unsupported=true;
  }
  if(output!==dir+'/'+name+'.dll'||!flags.some(s=>/^[-/]define:UNITY_EDITOR$/.test(s)))return;
  return {name,output,sources,references,flags,unsupported};
}

export function dependencyOrder(nodes,failed){
  const byFile=new Map(),byOutput=new Map();
  for(const node of nodes){
    for(const file of node.sources){
      if(!file.startsWith('Assets/'))continue;
      const key=file.toLowerCase();
      byFile.set(key,byFile.has(key)?null:node);
    }
    byOutput.set(node.output,node);
    byOutput.set(node.output.slice(0,-4)+'.ref.dll',node);
  }
  const roots=new Set(failed.map(file=>byFile.get(file.toLowerCase())));
  if(!roots.size||roots.has(null)||roots.has(undefined))return;
  const active=new Set(roots);
  for(let n=-1;n!==active.size;){
    n=active.size;
    for(const node of nodes)if(!active.has(node)&&node.sources.some(s=>s.startsWith('Assets/'))&&
      node.references.some(ref=>active.has(byOutput.get(ref))))active.add(node);
  }
  const visiting=new Set(),done=new Set(),ordered=[];
  function visit(node){
    if(done.has(node))return;
    if(visiting.has(node))throw Error('Cyclic Bee references. Check the Editor graph.');
    visiting.add(node);
    const rebound=[];
    for(const ref of node.references){
      const dependency=byOutput.get(ref);
      if(!active.has(dependency))continue;
      visit(dependency);
      rebound.push({ref,name:dependency.name});
    }
    visiting.delete(node);
    done.add(node);
    ordered.push({...node,rebound,origin:roots.has(node)});
  }
  for(const node of active)visit(node);
  return ordered;
}

export function beePlan(root,paths){
  const folder='Library/Bee/artifacts';
  checked(path.join(root,folder),true);
  let result,count=0,bytes=0;
  const digest=createHash('sha256');
  for(const dag of fs.readdirSync(path.join(root,folder)).sort()){
    if(!/^[\w.-]+\.dag$/.test(dag))continue;
    const dir=folder+'/'+dag;
    checked(path.join(root,dir),true);
    const nodes=[];
    for(const file of fs.readdirSync(path.join(root,dir)).sort()){
      if(!/^[\w. -]+\.rsp$/i.test(file)||/\.dll\..*\.rsp$/i.test(file))continue;
      const full=path.join(root,dir,file),stat=checked(full);
      if(++count>1024||stat.size>4*MiB||(bytes+=stat.size)>64*MiB)throw Error('Editor graph exceeds diagnostic limits.');
      const body=fs.readFileSync(full,'utf8');
      const node=parseResponse(dir,file.slice(0,-4),body);
      if(!node)continue;
      node.unsupported||=fs.existsSync(full+'2')&&checked(full+'2').size>0;
      digest.update(node.output).update(hash(body)).update(String(node.unsupported));
      nodes.push(node);
    }
    const graph=dependencyOrder(nodes,paths);
    if(!graph)continue;
    if(result)throw Error('Multiple matching Editor DAGs. No downstream inference.');
    result=graph;
  }
  if(!result)throw Error('No unique Editor response graph for the reported Assets sources. Inspect the current Bee inputs.');
  return {nodes:result,stamp:digest.digest('hex')};
}

export function advisorySource(db,id,side){
  const row=db.mine(id);
  if(row.kind!=='migration'||!['held','finishing'].includes(row.state))throw Error('Expected your active migration.');
  const page=errorReceipt(db,id,[side,'--limit','512']);
  if(!page.current||!['checkpoint','final'].includes(page.stage)||
     !db.compilers(id,false).some(c=>c.side===side&&c.phase==='failed'&&!c.pid))
    throw Error('No current official failure for that side.');
  const paths=new Set();
  for(let part=page;;){
    for(const site of part.items)if(/^Assets\/.*\.cs$/i.test(site.path))paths.add(site.path);
    if(part.nextOffset==null)break;
    part=errorReceipt(db,id,[side,'--pass',String(page.pass),'--offset',String(part.nextOffset),'--limit','512']);
  }
  if(!paths.size)throw Error('No project C# locations in the official failure.');
  return {pass:page.pass,paths:[...paths],complete:page.complete,pending:db.pendingBytes()};
}

// Roslyn only receives validated paths and a small list of compiler switches.
// No response expansion, project analyzers, generators, callbacks or outputs.
export function analysisInputs(root,nodes){
  if(nodes.length>24||nodes.some(n=>n.unsupported))throw Error('Unsupported Bee flags, extra response inputs or too many assemblies.');
  const instance=path.join(root,'Library','EditorInstance.json');
  if(checked(instance).size>65536)throw Error('Unexpected Editor descriptor.');
  const {app_path:app,app_contents_path:data}=JSON.parse(fs.readFileSync(instance,'utf8'));
  if(!/^[A-Za-z]:\/.*\/Editor\/Data$/.test(slash(data))||!same(path.join(data,'..','Unity.exe'),app))
    throw Error('Cannot identify the local Unity data directory.');
  checked(app);checked(data,true);
  const files=new Map(),references=new Map();
  let bytes=0;
  function input(name,dll){
    const absolute=path.isAbsolute(name);
    if(absolute?(!dll||!name.startsWith(slash(data)+'/')||!local(name.slice(3))):
       (!local(name)||!/^(Assets|Packages|Library\/PackageCache|Library\/Bee\/artifacts)\//.test(name)))
      throw Error('Unsupported external or redirected input.');
    if(!(dll?/\.dll$/i:/\.cs$/i).test(name))throw Error('Unexpected input type.');
    const file=path.resolve(root,name);
    if(!files.has(file)){
      const stat=checked(file);
      if(files.size>=8192||stat.size>(dll?64:4)*MiB||(bytes+=stat.size)>256*MiB)
        throw Error('Inputs exceed the offline diagnostic budget.');
      files.set(file,[stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs]);
    }
    return file;
  }
  const modules=nodes.map(n=>{
    const rebound=new Map(n.rebound.map(r=>[r.ref,r.name]));
    const metadata=[];
    for(const ref of n.references)if(!rebound.has(ref)){
      const file=input(ref,true);
      if(!references.has(file))references.set(file,references.size);
      metadata.push(references.get(file));
    }
    return {name:n.name,flags:n.flags,metadata,rebound:[...rebound.values()],
      sources:n.sources.map(name=>({name,file:input(name,false)}))};
  });
  const payload={modules,references:[...references.keys()]};
  return {payload,stamp:hash(JSON.stringify([...files]))};
}

export function headroom(free,pending,launch){
  const available=free-pending;
  return Number.isFinite(available)&&available>=(launch?recoveredFree:minimumFree);
}

export function runRoslyn(payload,free=availableBytes){
  return new Promise((resolve,reject)=>{
    const proc=execFile(powerShell(),['-NoLogo','-NoProfile','-NonInteractive','-File',helper],
      {cwd:path.dirname(helper),windowsHide:true,timeout:60000,maxBuffer:256*1024,
        env:{...process.env,DOTNET_PROCESSOR_COUNT:'1',DOTNET_GCHeapHardLimit:'0x40000000'}},(err,stdout)=>{
        clearInterval(check);
        if(pressure)return resolve({skipped:'memory-pressure'});
        if(err)return reject(Error('Roslyn unavailable, timed out or exceeded its diagnostic budget.'));
        try{resolve(JSON.parse(stdout));}catch{reject(Error('No complete Roslyn report.'));}
      });
    let pressure=false;
    const check=setInterval(()=>{
      try{if(headroom(free(),0,false))return;}catch{/* Stop only this diagnostic. */}
      pressure=true;
      clearInterval(check);
      proc.kill();
    },500);
    proc.stdin.on('error',()=>{});
    proc.stdin.end(JSON.stringify(payload));
  });
}

export async function downstream(root,id,side,analyze,read,{plan=beePlan,prepare=analysisInputs,run=runRoslyn,free=availableBytes}={}){
  const first=read();
  if(!first?.paths)throw Error('No active migration error receipt.');
  const {nodes,stamp}=plan(root,first.paths);
  const result={id,side,pass:first.pass,advisory:true,officialLocationsComplete:first.complete,
    assemblies:nodes.map(n=>({name:n.name,origin:n.origin,files:n.sources.length,rebound:n.rebound.map(r=>r.name)}))};
  const check=()=>{
    const current=read();
    if(current?.pass!==first.pass)throw Error('The official failure changed. Discard this preview.');
    return current;
  };
  const current=check();
  if(!nodes.some(n=>!n.origin))return {...result,skipped:'no-project-consumers'};
  if(!analyze)return {...result,command:'downstream '+id+' '+side+' --roslyn'};
  if(!headroom(free(),current.pending,true))return {...result,skipped:'insufficient-headroom'};
  const inputs=prepare(root,nodes);
  if(!headroom(free(),check().pending,true))return {...result,skipped:'insufficient-headroom'};
  const answer=await run(inputs.payload);
  if(answer.skipped)return {...result,skipped:answer.skipped};
  if(!headroom(free(),0,false))return {...result,skipped:'memory-pressure'};
  const latest=plan(root,first.paths);
  if(latest.stamp!==stamp||prepare(root,latest.nodes).stamp!==inputs.stamp)
    throw Error('Bee inputs changed. Discard this preview.');
  check();
  return {...result,roslyn:answer};
}
