// Used at ticket admission, before entering Play, and after restoration.
// Input stamps intentionally exclude generated output and dynamic fonts.
import fs from 'node:fs';
import {testBoundary} from './burst-evidence.mjs';
import {importKind,ordinarySource} from './import-files.mjs';
import path from 'node:path';
import {createHash} from 'node:crypto';

export function entryRevision(spec){
  if(!spec.file)return null;
  if(fs.statSync(spec.file).size>2*1024*1024)throw Error('Test script exceeds 2 MiB.');
  return createHash('sha256').update(fs.readFileSync(spec.file)).digest('hex');
}

// Keep the bounded inventory inside the worker. It is diagnostic only:
// neither the queue database nor the child environment gets the full map.
export function inputTrace(){
  return {files:new Map(),chars:0,truncated:false};
}

export function inputChanges(roots,file,before,after){
  if(!before||!after)return;
  const changes=[];
  let count=0;
  function record(side,name,change){
    count++;
    if(changes.length<32)changes.push({side,path:name.slice(0,512).replaceAll('\\','/'),change,
      ...(name.length>512?{shortened:true}:{})});
  }
  const [primary,root]=Object.entries(roots)[0];
  if(file&&before.entry!==after.entry)record(primary,path.relative(root,file),'script');
  const sides=new Map(Object.entries(roots).map(([side,dir])=>[dir,side]));
  for(const [name,now] of after.files){
    const prior=before.files.get(name);
    const change=!prior?(before.truncated?null:'added'):
      now.digest!==prior.digest?'content':now.size!==prior.size?'size':
      now.mtime!==prior.mtime?'mtime':now.revision!==prior.revision?'file-identity':null;
    if(change)record(sides.get(now.root),name.slice(now.root.length+1),change);
  }
  // An early release drops one side from the final scan. It is no longer
  // part of the comparison, even if every file on that side was replaced.
  if(!after.truncated)for(const [name,prior] of before.files)
    if(after.roots?.includes(prior.root)&&!after.files.has(name))
      record(sides.get(prior.root),name.slice(prior.root.length+1),'removed');
  return {stage:'restore',changes,count,truncated:before.truncated||after.truncated||count>changes.length};
}

// A separate entry read can see the approved revision between two scans
// of the same unapproved bytes. Report that mismatch even in this case.
export function beforeTestChanges(roots,file,before,after,approved){
  const from=file&&after.entry&&after.entry!==approved&&before.entry===after.entry?
    {...before,entry:approved}:before;
  const report=inputChanges(roots,file,from,after);
  const categories=[];
  if(file&&from.entry!==after.entry)categories.push('script');
  if(before.metadata!==after.metadata)categories.push('metadata');
  if(before.sources!==after.sources)categories.push('sources');
  return {...report,stage:'before-test',categories:categories.length?categories:['unclassified']};
}

function addContent(hash,name,expected,buffer,individual,project){
  const fd=fs.openSync(name,'r');
  try{
    let remaining=expected;
    while(remaining){
      const size=fs.readSync(fd,buffer,0,Math.min(remaining,buffer.length),null);
      if(!size)throw Error('Input changed during readback.');
      const chunk=buffer.subarray(0,size);
      hash.update(chunk);
      project?.update(chunk);
      individual?.update(chunk);
      remaining-=size;
    }
    if(fs.fstatSync(fd).size!==expected)throw Error('Input changed during readback.');
  }finally{fs.closeSync(fd);}
}

export function inputRevision(roots,spec,shared){
  // Collect only the project metadata. Never drop it along with the test
  // script prefix when comparing loads across different consumers.
  const metadata=shared&&spec.test&&!spec.ordinaryBoundary?createHash('sha256'):undefined;
  // A test also hashes source contents and its own entry. Derive the
  // ordinary compiler's exact, entry-free stamp in the same traversal.
  const compileSources=metadata&&shared.compileStamp&&!spec.playerBuild&&!spec.settingsWrite?createHash('sha256'):null;
  const hash=createHash('sha256'),sources=createHash('sha256');
  const settings=spec.settingsWrite;
  const automation=spec.kind==='automation';
  const trace=(spec.test||spec.playerBuild||automation)&&shared?.trace;
  if(trace)trace.roots=roots;
  const script=entryRevision(spec);
  if(script){
    if(spec.expectedEntry&&spec.expectedEntry!==script)throw Error('Test entry script changed before Play.');
    if(trace)trace.entry=script;
    hash.update(script);
  }
  const player=spec.playerBuild===true;
  const strict=player||!!settings;
  const bindSources=spec.test||strict||!!spec.exportProduct;
  const buffer=bindSources||automation?Buffer.allocUnsafe(1024*1024):null;
  // The declared file is still part of the ticket version. Keep its bytes
  // on this worker only and compare a separate, untruncated peer digest.
  const target=settings&&path.join(roots[0],settings.file);
  let targetStamp;
  let count=0,chars=0,bytes=0;
  for(const root of roots){
    // A finish binds a compile without the script. A retained test side
    // includes it. Derive both scopes from the bytes of this scan only.
    const part=spec.test&&!spec.ordinaryBoundary&&!spec.omitSources?shared?.perRoot?.get(root):undefined;
    const project=part&&createHash('sha256'),projectSources=part&&createHash('sha256');
    if(part?.withEntry&&script)project.update(script);
    // Piggyback on this admission's existing C# inventory. Ambiguous
    // names and over-budget inventories never route a generated stack.
    let contacts=shared?.sourceNames&&new Map();
    const assets=path.join(root,'Assets')+path.sep;
    const settingsRoot=path.join(root,'ProjectSettings')+path.sep;
    const generated=player&&new Set((spec.playerOutputs??[]).map(name=>path.join(root,name)));
    const stack=['Assets','ProjectSettings','Packages'].map(key=>[path.join(root,key),0]);
    while(stack.length){
      const [dir,depth]=stack.pop();
      if(depth>64||fs.lstatSync(dir).isSymbolicLink())throw Error('Unsafe version input '+dir);
      const stream=fs.opendirSync(dir);
      try{
        for(let entry;(entry=stream.readSync());){
          const file=path.join(dir,entry.name);
          if(++count>524288||(chars+=file.length)>128000000)throw Error('Editor input inventory exceeds queue budget.');
          if(entry.isSymbolicLink())throw Error('Link in Editor inputs: '+file);
          if(entry.isDirectory()){
            if(entry.name!=='.git'){
              stack.push([file,depth+1]);
              if(spec.ordinaryBoundary)hash.update('directory\0'+file+'\n');
            }
            continue;
          }
          // The repair manifest independently verifies every diagnosed
          // replacement and its metadata. Never omit the containing folder.
          if(spec.omitSources?.has(file))continue;
          if(strict&&(entry.name==='.git'||generated&&generated.has(file)))continue;
          // An import is a data dependency, never permission to adopt
          // arbitrary source changes. Track identity without reading large
          // art files. Patch receipts also bind exact content and sidecars.
          const source=ordinarySource(file),inAssets=file.startsWith(assets);
          const imported=inAssets&&!source&&importKind(file.slice(assets.length));
          if(!spec.ordinaryBoundary&&!strict&&!source&&!imported&&!/\.(asmdef|asmref|rsp|dll|bytes|unity|prefab|uxml|uss|json)$/i.test(file)&&
              !file.startsWith(settingsRoot))continue;
          const stat=fs.lstatSync(file,{bigint:true});
          const destination=source&&(!spec.ordinaryBoundary||inAssets)?sources:hash;
          // An exclusive edit can publish plugins, assets or import settings.
          // Include the entire layout and non-source metadata in its boundary.
          if(spec.ordinaryBoundary){
            if(!stat.isFile())throw Error('Unknown Editor input '+file);
            hash.update('file\0'+file+'\n');
            destination.update(stat.ino+'\0'+stat.ctimeNs+'\0');
          }
          if(contacts&&file.startsWith(assets)&&/\.cs$/i.test(entry.name)){
            const name=entry.name.toLowerCase();
            if(contacts.size>=32768)contacts=null;
            else contacts.set(name,contacts.has(name)?null:'Assets/'+file.slice(assets.length).split(path.sep).join('/'));
          }
          if(strict&&!stat.isFile())throw Error('Unknown '+(settings?'Editor':'Player')+' input '+file);
          const revision=strict||imported?stat.ino+'\0'+stat.ctimeNs+'\0':'';
          const identity=file+'\0'+revision+stat.size+'\0'+stat.mtimeNs+'\n';
          if(file===target){
            if(targetStamp||roots.length!==1||stat.nlink!==1n||stat.size>1048576n)
              throw Error('Expected one unlinked project setting of at most 1 MiB.');
            const raw=fs.readFileSync(file);
            const text=raw.toString('utf8'),end=fs.lstatSync(file,{bigint:true});
            if(!raw.equals(Buffer.from(text))||text.includes('\0')||BigInt(raw.length)!==stat.size||
              !end.isFile()||end.ino!==stat.ino||end.ctimeNs!==stat.ctimeNs||end.mtimeNs!==stat.mtimeNs||
              end.nlink!==1n||end.mode!==stat.mode)throw Error('Project setting changed during readback or is not UTF-8.');
            const digest=createHash('sha256').update(raw).digest('hex');
            hash.update('setting\0'+file+'\0'+stat.mode+'\n');
            targetStamp=identity+digest;
            if(trace){
              trace.setting=text;
              trace.files.set(file,{root,size:stat.size,mtime:stat.mtimeNs,revision,digest});
            }
            continue;
          }
          destination.update(identity);
          if(part)(destination===sources?projectSources:project).update(identity);
          if(metadata&&destination===hash)metadata.update(identity);
          if(compileSources&&destination===sources)compileSources.update(identity);
          if(trace&&(trace.files.size>=32768||(trace.chars+=file.length)>2097152))trace.truncated=true;
          const track=trace&&!trace.truncated;
          let individual;
          // Even an unregistered automation must not be able to change
          // equal-length settings under a preserved timestamp.
          if(automation&&destination===hash&&file.startsWith(settingsRoot)){
            if(!stat.isFile()||(bytes+=Number(stat.size))>1024**3)throw Error('Invalid or oversized settings inventory.');
            if(track)individual=createHash('sha256');
            addContent(hash,file,Number(stat.size),buffer,individual);
          }
          if(bindSources&&destination===sources){
            if(!stat.isFile()||(bytes+=Number(stat.size))>1024**3)throw Error('Invalid or oversized test source inventory.');
            if(track)individual=createHash('sha256');
            addContent(sources,file,Number(stat.size),buffer,individual,projectSources);
          }
          if(track)trace.files.set(file,{root,size:stat.size,mtime:stat.mtimeNs,revision,digest:individual?.digest('hex')});
        }
      }finally{stream.closeSync();}
    }
    if(part)part.version=project.digest('hex')+'.'+projectSources.digest('hex');
    if(contacts)shared.sourceNames.set(root,contacts);
  }
  if(metadata)shared.metadata=metadata.digest('hex');
  if(compileSources)shared.compileVersion=shared.metadata+'.'+compileSources.digest('hex');
  const sourceStamp=sources.digest('hex');
  if(settings){
    if(!targetStamp)throw Error('Missing registered project setting '+settings.file);
    if(trace)trace.otherInputs=hash.copy().digest('hex')+'.'+sourceStamp;
    hash.update(targetStamp);
  }
  if(trace){
    // Retain the two independent digests even beyond the inventory cap.
    trace.metadata=shared.metadata;
    trace.sources=sourceStamp;
  }
  return hash.digest('hex')+'.'+sourceStamp;
}

// The Editor's import/compilation counters can survive a normal Play reload.
// Independently bind the actual ScriptAssemblies output, even if those
// counters do not move. Read one bounded buffer, never load the DLLs.
export function assemblyRevision(roots,perRoot){
  const hash=createHash('sha256'),buffer=Buffer.allocUnsafe(1024*1024);
  let bytes=0,count=0;
  for(const root of roots){
    const part=perRoot?.get(root),project=part&&createHash('sha256');
    const dir=path.join(root,'Library','ScriptAssemblies');
    if(fs.lstatSync(dir).isSymbolicLink())throw Error('Linked script assemblies directory.');
    const files=fs.readdirSync(dir).filter(f=>/\.dll$/i.test(f)).sort();
    if(!files.length)throw Error('No script assemblies for '+root);
    for(const file of files){
      const name=path.join(dir,file),stat=fs.lstatSync(name);
      if(!stat.isFile()||++count>8192||(bytes+=stat.size)>1024**3)
        throw Error('Invalid or oversized script assemblies inventory.');
      const identity=name+'\0'+stat.size+'\0';
      hash.update(identity);
      project?.update(identity);
      addContent(hash,name,stat.size,buffer,undefined,project);
    }
    if(part)part.assemblies=project.digest('hex');
  }
  return hash.digest('hex');
}

// The adapter can spend time in catalog discovery and storage checks after
// the worker's admission scan. Reject drift at the last local boundary,
// before calling BuildPlayer. No additional Editor request is needed.
export function checkPlayerInputs(text,project){
  const {roots,file,version,assemblies,player}=JSON.parse(text);
  if(!player)return;
  if(roots.length!==1||path.relative(roots[0],project))throw Error('Wrong Player project. No build dispatched.');
  const spec={kind:player.kind,file,test:player.test,playerBuild:true,playerOutputs:player.playerOutputs};
  if(inputRevision(roots,spec)!==version)throw Error('Player inputs changed before submission. No build dispatched.');
  if(assemblyRevision(roots)!==assemblies)throw Error('Player assemblies changed before submission. No build dispatched.');
}

export function checkPlayInputs(text){
  const {roots,file,version,assemblies,expectedEntry,editOnly}=JSON.parse(text);
  if(editOnly)throw Error('Edit-only ticket. Register the Play action before requesting Play Mode.');
  if(inputRevision(roots,{file,test:true,expectedEntry})!==version)throw Error('Test inputs changed before Play.');
  if(assemblyRevision(roots)!==assemblies)throw Error('Script assemblies changed before Play.');
}

// Never block the owner's stop/cleanup on the version that is being discarded.
export function isPlayRequest(source){
  const json=source.arguments_json??fs.readFileSync(source.arguments_file,'utf8');
  const {action}=JSON.parse(json.replace(/^\uFEFF/,''));
  return String(action??'play').trim().toLowerCase()==='play';
}
export function checkPlayRequest(source,text){
  if(isPlayRequest(source)){
    testBoundary(text);
    checkPlayInputs(text);
  }
}
