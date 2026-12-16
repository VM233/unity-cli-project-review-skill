// Used at ticket admission, before entering Play, and after restoration.
// Input stamps intentionally exclude generated output and dynamic fonts.
import fs from 'node:fs';
import {testBoundary} from './burst-evidence.mjs';
import path from 'node:path';
import {createHash} from 'node:crypto';

export function entryRevision(spec){
  if(!spec.file)return null;
  if(fs.statSync(spec.file).size>2*1024*1024)throw Error('Test script exceeds 2 MiB.');
  return createHash('sha256').update(fs.readFileSync(spec.file)).digest('hex');
}

function addContent(hash,name,expected,buffer){
  const fd=fs.openSync(name,'r');
  try{
    let remaining=expected;
    while(remaining){
      const size=fs.readSync(fd,buffer,0,Math.min(remaining,buffer.length),null);
      if(!size)throw Error('Input changed during readback.');
      hash.update(buffer.subarray(0,size));
      remaining-=size;
    }
    if(fs.fstatSync(fd).size!==expected)throw Error('Input changed during readback.');
  }finally{fs.closeSync(fd);}
}

export function inputRevision(roots,spec,shared){
  // Collect only the project metadata. Never drop it along with the test
  // script prefix when comparing loads across different consumers.
  const metadata=shared&&spec.test&&!spec.ordinaryBoundary?createHash('sha256'):undefined;
  const hash=createHash('sha256'),sources=createHash('sha256');
  if(spec.file)hash.update(entryRevision(spec));
  const buffer=spec.test?Buffer.allocUnsafe(1024*1024):null;
  let count=0,chars=0,bytes=0;
  for(const root of roots){
    // Piggyback on this admission's existing C# inventory. Ambiguous
    // names and over-budget inventories never route a generated stack.
    let contacts=shared?.sourceNames&&new Map();
    const assets=path.join(root,'Assets')+path.sep;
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
          if(!spec.ordinaryBoundary&&!/\.(cs|asmdef|asmref|rsp|dll|hlsl|cginc|shader|compute|bytes|unity|prefab|uxml|uss|json)$/i.test(file)&&
              !file.startsWith(path.join(root,'ProjectSettings')+path.sep))continue;
          const stat=fs.lstatSync(file,{bigint:true});
          const source=/\.(cs|shader|hlsl|cginc|compute)$/i.test(file);
          const destination=source&&(!spec.ordinaryBoundary||file.startsWith(path.join(root,'Assets')+path.sep))?sources:hash;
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
          const identity=file+'\0'+stat.size+'\0'+stat.mtimeNs+'\n';
          destination.update(identity);
          if(metadata&&destination===hash)metadata.update(identity);
          if(buffer&&destination===sources){
            if(!stat.isFile()||(bytes+=Number(stat.size))>1024**3)throw Error('Invalid or oversized test source inventory.');
            addContent(sources,file,Number(stat.size),buffer);
          }
        }
      }finally{stream.closeSync();}
    }
    if(contacts)shared.sourceNames.set(root,contacts);
  }
  if(metadata)shared.metadata=metadata.digest('hex');
  return hash.digest('hex')+'.'+sources.digest('hex');
}

// The Editor's import/compilation counters can survive a normal Play reload.
// Independently bind the actual ScriptAssemblies output, even if those
// counters do not move. Read one bounded buffer, never load the DLLs.
export function assemblyRevision(roots){
  const hash=createHash('sha256'),buffer=Buffer.allocUnsafe(1024*1024);
  let bytes=0,count=0;
  for(const root of roots){
    const dir=path.join(root,'Library','ScriptAssemblies');
    if(fs.lstatSync(dir).isSymbolicLink())throw Error('Linked script assemblies directory.');
    const files=fs.readdirSync(dir).filter(f=>/\.dll$/i.test(f)).sort();
    if(!files.length)throw Error('No script assemblies for '+root);
    for(const file of files){
      const name=path.join(dir,file),stat=fs.lstatSync(name);
      if(!stat.isFile()||++count>8192||(bytes+=stat.size)>1024**3)
        throw Error('Invalid or oversized script assemblies inventory.');
      hash.update(name+'\0'+stat.size+'\0');
      addContent(hash,name,stat.size,buffer);
    }
  }
  return hash.digest('hex');
}

export function checkPlayInputs(text){
  const {roots,file,version,assemblies}=JSON.parse(text);
  if(inputRevision(roots,{file,test:true})!==version)throw Error('Test inputs changed before Play.');
  if(assemblyRevision(roots)!==assemblies)throw Error('Script assemblies changed before Play.');
}

// Never block the owner's stop/cleanup on the version that is being discarded.
export function checkPlayRequest(source,text){
  const json=source.arguments_json??fs.readFileSync(source.arguments_file,'utf8');
  const {action}=JSON.parse(json.replace(/^\uFEFF/,''));
  if(String(action??'play').trim().toLowerCase()==='play'){
    testBoundary(text);
    checkPlayInputs(text);
  }
}
