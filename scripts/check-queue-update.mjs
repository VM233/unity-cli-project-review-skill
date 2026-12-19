// Link a proposed save to the shared queue before changing the live file.
// Only load source text and Node's own export names. Never run queue code.
import fs from 'node:fs';
import {posix} from 'node:path';
import {isBuiltin} from 'node:module';
import vm from 'node:vm';

const [option,target,...extra]=process.argv.slice(2);
const valid=name=>/^(?:(?:editor-queue|unity-cli-client)|queue\/[a-z0-9-]+)\.mjs$/.test(name);
if(!vm.SourceTextModule||option!==undefined&&(option!=='--next'||!valid(target)||extra.length))
  throw Error('Use node --experimental-vm-modules scripts/check-queue-update.mjs [--next queue/module.mjs < proposed source].');
const draft=target&&fs.readFileSync(0,'utf8');
if(target&&!draft.trim())throw Error('Missing proposed module text.');

const modules=new Map();
function load(name){
  if(!modules.has(name)){
    if(!valid(name))throw Error('Unexpected queue dependency '+name);
    const code=name===target?draft:fs.readFileSync(new URL(name,import.meta.url),'utf8');
    modules.set(name,new vm.SourceTextModule(code,{identifier:name}));
  }
  return modules.get(name);
}
async function link(specifier,source){
  if(specifier.startsWith('node:')&&isBuiltin(specifier)){
    const names=Object.keys(await import(specifier));
    if(!modules.has(specifier))modules.set(specifier,new vm.SyntheticModule(names,()=>{},{identifier:specifier}));
    return modules.get(specifier);
  }
  if(!/^\.{1,2}\//.test(specifier))throw Error('Unexpected import '+specifier+' in '+source.identifier);
  return load(posix.join(posix.dirname(source.identifier),specifier));
}
await load('editor-queue.mjs').link(link);
// Also check a new provider before wiring it into the public entry.
if(target&&!modules.has(target))await load(target).link(link);
console.log(JSON.stringify({linked:true,entry:'editor-queue.mjs',proposed:target,
  files:[...modules.keys()].filter(valid).length}));
