// node editor-queue.mjs --project <absolute Unity root> <action> [arguments...]
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createEditorQueue,projectRoot} from './queue/queue.mjs';

export {createEditorQueue,projectRoot};
export function standalone(root){
  const project=projectRoot(root);
  return createEditorQueue({projects:{project},entry:fileURLToPath(import.meta.url),entryArgs:['--project',project]});
}

// A group maps each member to the same project-owned adapter. Standalone
// branches never touch a sibling checkout or assume that it exists.
export async function bind(root){
  const project=projectRoot(root);
  const config=path.join(project,'Tools','EditorQueue.json');
  if(!fs.existsSync(config))return {queue:standalone(project),scope:'project'};
  const meta=fs.lstatSync(config);
  if(!meta.isFile()||meta.size>4096)throw Error('Invalid queue registration.');
  const {coordinator,scope}=JSON.parse(fs.readFileSync(config,'utf8'));
  if(typeof coordinator!=='string'||typeof scope!=='string'||path.isAbsolute(coordinator))
    throw Error('Invalid queue coordinator or scope.');
  const primary=projectRoot(path.resolve(project,coordinator));
  if(primary!==project&&path.dirname(primary)!==path.dirname(project))
    throw Error('A paired coordinator must be a sibling project.');
  const entry=path.join(primary,'Tools','Verification','EditorQueue.mjs');
  if(fs.realpathSync(entry)!==entry)throw Error('Linked queue adapter.');
  const {editorQueue,projects}=await import(pathToFileURL(entry));
  if(!Object.hasOwn(projects,scope)||projectRoot(projects[scope])!==project)
    throw Error('Queue registration does not match the requested project.');
  return {queue:editorQueue,scope};
}

if(import.meta.main){
  try{
    const [flag,project,...args]=process.argv.slice(2);
    if(flag!=='--project'||!project)throw Error('Use --project <absolute Unity project path> help.');
    const {queue,scope}=await bind(project);
    if(['begin','manual','refresh'].includes(args[0])&&(!args[1]||args[1].startsWith('--')))args.splice(1,0,scope);
    if(['run','submit'].includes(args[0])&&['compile','probe','patch'].includes(args[1])&&
       (!args[2]||args[1]==='compile'&&args[2]==='--isolated'))args.splice(2,0,scope);
    await queue.run(args);
  }catch(error){console.error(error.message);process.exitCode=1;}
}
