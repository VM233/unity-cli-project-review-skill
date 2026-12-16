// Voluntary file-level coordination. No Editor, index or object-store writes.
// Project a one-for-one replacement on the original Git blob after reviewing
// every other working-copy byte. Never retain source text in the queue.
import fs from 'node:fs';
import path from 'node:path';
import {isUtf8} from 'node:buffer';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash,randomUUID} from 'node:crypto';
import {pathsFor,repository} from './file-claims.mjs';
import {lineChanges} from './verification-inputs.mjs';
import {oid} from './publication-git.mjs';

const max=2*1024*1024;
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const stringify=JSON.stringify;
const digest=value=>sha(stringify(value));
const key=file=>file.replace(/\.meta$/i,'').toLowerCase();

function numbers(input){
  if(typeof input!=='string'||input.length>1024||!/^[1-9]\d{0,4}(?:-[1-9]\d{0,4})?(?:,[1-9]\d{0,4}(?:-[1-9]\d{0,4})?)*$/.test(input))
    throw Error('Specify ascending worktree lines such as 12,20-22.');
  const lines=[];
  for(const part of input.split(',')){
    const [from,to=from]=part.split('-').map(Number);
    if(to<from||from<=(lines.at(-1)??0)||lines.length+to-from+1>128)throw Error('Select 1 to 128 ordered, disjoint lines.');
    for(let i=from;i<=to;i++)lines.push(i);
  }
  return lines;
}

function readFile(file,optional=false){
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!stat&&optional)return null;
  if(!stat?.isFile()||stat.nlink!==1||stat.size>max||fs.realpathSync.native(file)!==file)
    throw Error('Expected a canonical, single-link file of at most 2 MiB.');
  return fs.readFileSync(file);
}
function rows(bytes){
  if(bytes.length>max||bytes.includes(0)||!isUtf8(bytes))throw Error('Expected UTF-8 text of at most 2 MiB.');
  const text=bytes.toString();
  if(/\r(?!\n)/.test(text))throw Error('Use LF or CRLF source.');
  const lines=text.match(/[^\n]*\n|[^\n]+$/g)??[];
  if(lines.length>65535)throw Error('File exceeds 65,535 lines.');
  return lines;
}
const normalized=row=>row.replace(/\r\n$/,'\n');
const ending=row=>row.match(/\r?\n$/)?.[0]??'';
const content=row=>row.slice(0,row.length-ending(row).length);
function blob(bytes,length){
  return createHash(length===40?'sha1':'sha256').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
}

async function observe(root,relative){
  const cwd=repository(root,relative);
  if(!cwd)throw Error('Could not identify the source repository.');
  for(const name of ['GIT_DIR','GIT_COMMON_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_PREFIX','GIT_OBJECT_DIRECTORY'])
    if(process.env[name])throw Error('Expected the normal working copy and index.');
  const file=path.join(root,relative),name=path.relative(cwd,file).split(path.sep).join('/');
  const run=promisify(execFile);
  async function git(...args){
    const {stdout}=await run('git',['--no-optional-locks','--literal-pathspecs','--no-replace-objects','-c','core.fsmonitor=false',...args],
      {cwd,windowsHide:true,encoding:'buffer',timeout:10000,maxBuffer:max,
        env:{...process.env,GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'}});
    return stdout;
  }
  const tree=async()=>(await git('ls-tree','-z','HEAD','--',name)).toString();
  const index=async()=>(await git('ls-files','--stage','-z','--',name)).toString();
  const [entry,staged]=await Promise.all([tree(),index()]);
  let base=null,mode=null,original=null;
  if(entry){
    const match=/^(100644|100755) blob ([a-f0-9]+)\t/.exec(entry);
    if(!match||!oid(match[2])||entry!==match[0]+name+'\0')throw Error('Expected one tracked regular file.');
    [,mode,base]=match;
    if(staged!==mode+' '+base+' 0\t'+name+'\0')throw Error('Review staged or unmerged changes first.');
    original=await git('cat-file','blob',base);
    if(blob(original,base.length)!==base)throw Error('Git source readback changed.');
  }else{
    const status=await git('status','--porcelain=v1','-z','--no-renames','--untracked-files=all','--ignored=matching','--',name);
    if(staged||status.toString()!=='?? '+name+'\0')throw Error('Expected an untracked, non-ignored file.');
  }
  const [finalEntry,finalStage]=await Promise.all([tree(),index()]);
  if(entry!==finalEntry||staged!==finalStage)throw Error('Git base or index changed. Inspect again.');
  const bytes=readFile(file),meta=readFile(file+'.meta',true);
  return {base,mode,original,bytes,meta:meta===null?null:sha(meta)};
}

export async function inspectLines(roots,[side,file,selection,...extra],read=observe){
  const existing=extra.length===1&&extra[0]==='--existing';
  if(!Object.hasOwn(roots,side)||extra.length&&!existing||pathsFor([file])[0]!==file)
    throw Error('Use files lines <one role> <exact file> <line numbers> [--existing].');
  const selected=numbers(selection),wanted=new Set(selected);
  const {base,mode,original,bytes,meta}=await read(roots[side],file);
  const working=rows(bytes),head=original===null?[]:rows(original);
  if(selected.at(-1)>working.length)throw Error('Line outside working file.');
  const outside=digest(working.map((row,i)=>wanted.has(i+1)?[ending(row),row.startsWith('\uFEFF')]:row));
  const hashes={version:sha(bytes),outside,meta};
  const info={side,path:file,selection,base,mode,existing,...hashes};
  if(!base)return {...info,route:'owner',reason:'untracked',mapping:[]};
  const a=head.map(normalized),b=working.map(normalized);
  const delta=lineChanges(a,b,{cells:2_000_000});
  const ranges=delta.ranges??[],mapping=[];
  for(const line of selected){
    let origin=line,changed=false;
    for(const r of ranges){
      if(line<r.newStart)break;
      if(line<r.newStart+r.newCount){
        changed=true;
        origin=delta.mode==='ranges'&&r.newCount===r.oldCount?r.oldStart+line-r.newStart:null;
        break;
      }
      origin+=r.oldCount-r.newCount;
    }
    if(!changed&&a[origin-1]!==b[line-1])throw Error('Line mapping changed during review.');
    mapping.push({line,baseLine:origin,changed});
  }
  const overlap=mapping.some(m=>!m.baseLine||m.changed!==existing);
  return {...info,mapping,route:overlap?'owner':'split',reason:overlap?
    delta.mode==='enclosing'?'alignment-limit':existing?'not-a-replacement':'existing-change':
    existing?'existing-replacement':'disjoint',
    changes:ranges.slice(0,64),omitted:Math.max(0,ranges.length-64),
    // In memory only, for projecting just the accepted replacements.
    project(previous){
      if(previous.base!==base||previous.mode!==mode||previous.outside!==outside||previous.meta!==meta)
        throw Error('Base, metadata or another worktree line changed. Review again.');
      if(previous.existing&&previous.version!==hashes.version)throw Error('The agreed replacement changed.');
      if(!previous.existing&&previous.version===hashes.version)throw Error('No change on the agreed lines.');
      const planned=head.slice();
      for(const {line,baseLine} of previous.mapping)
        planned[baseLine-1]=content(working[line-1])+ending(head[baseLine-1]);
      const expected=blob(Buffer.from(planned.join('')),base.length);
      if(expected===base)throw Error('No replacement to publish.');
      return expected;
    }};
}

const contacts=(db,side,name,who,now)=>db.sql('SELECT owner,tag,seq,expires FROM file_claims '+
  'WHERE side=? AND name=? AND owner<>? AND expires>? ORDER BY owner').all(side,name,who,now);
const table=(db,name)=>db.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);

function display(item,who){
  const {outside,project,owners,accepted,requester,...summary}=item;
  return {...summary,requester,owners,accepted,mine:requester===who,
    awaitingMe:item.state==='pending'&&owners.some(c=>c.owner===who)&&!accepted.includes(who)};
}

export function sectionList(db,who,now=Date.now(),targets){
  if(!table(db,'file_sections'))return [];
  const rows=db.sql('SELECT side,name,body FROM file_sections WHERE expires>? ORDER BY rowid').all(now);
  return rows.flatMap(({side,name,body})=>{
    if(targets&&!targets.some(f=>f.side===side&&key(f.path??f.relative)===name))return [];
    const item=JSON.parse(body);
    if(stringify(contacts(db,side,name,item.requester,now))!==stringify(item.owners))item.state='recheck-owners';
    return [display(item,who)];
  });
}

export function linePreview(db,who,plan,now=Date.now()){
  const owners=db&&table(db,'file_claims')?contacts(db,plan.side,key(plan.path),who,now):[];
  const {outside,project,...summary}=plan;
  return {...summary,owners,sections:db?sectionList(db,who,now,[plan]):[]};
}

export async function sectionCommand(db,roots,who,[action,...args],{read=observe,now=Date.now}={}){
  if(process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
    throw Error('Coordinate file sections outside Editor jobs.');
  if(action==='propose'){
    const existing=args.at(-1)==='--existing';
    if(existing)args.pop();
    const [side,file,selection,flag,tag]=args;
    if(args.length!==5||flag!=='--tag'||!/^[\p{L}\p{N}_.-]{1,48}$/u.test(tag))
      throw Error('Use files propose <role> <file> <lines> --tag <short task>.');
    const plan=await inspectLines(roots,[side,file,selection,...(existing?['--existing']:[])],read);
    if(existing&&plan.route!=='split')throw Error('An existing split requires only one-for-one replacements on tracked lines.');
    const name=key(file);
    return db.transaction(()=>{
      const at=now(),owners=contacts(db,side,name,who,at);
      if(!owners.length||plan.route==='owner'&&owners.length!==1)
        throw Error('Identify current file owners first. A whole-file handoff needs one other owner.');
      db.sql('DELETE FROM file_sections WHERE expires<=?').run(at);
      if(db.sql('SELECT 1 FROM file_sections WHERE side=? AND name=? AND requester=?').get(side,name,who))
        throw Error('Check and close your previous request for this file first.');
      if(db.sql('SELECT count(*) AS n FROM file_sections').get().n>=64)throw Error('Review outstanding file requests.');
      const expires=Math.min(at+86400000,...owners.map(c=>c.expires));
      const item={...plan,id:randomUUID(),requester:who,tag,owners,accepted:[],expires,state:'pending'};
      db.sql('INSERT INTO file_sections(id,side,name,requester,expires,body) VALUES(?,?,?,?,?,?)')
        .run(item.id,side,name,who,expires,stringify(item));
      return display(item,who);
    });
  }
  const [id]=args;
  if(!['accept','review','close'].includes(action)||args.length!==1)
    throw Error('Use files accept|review|close <section id>.');
  function lookup(){
    const row=db.sql('SELECT body FROM file_sections WHERE id=? AND expires>?').get(id,now());
    if(!row)throw Error('Unknown, closed or expired section request.');
    const item=JSON.parse(row.body);
    const partner=item.owners.some(c=>c.owner===who);
    const permitted=action==='accept'?partner:action==='review'?item.requester===who:partner||item.requester===who;
    if(!permitted)
      throw Error('Only the named participant can perform this step.');
    return item;
  }
  const original=lookup();
  if(action==='close'){
    db.sql('DELETE FROM file_sections WHERE id=?').run(id);
    return {id,closed:true};
  }
  const {side,path:file,selection}=original;
  const current=await inspectLines(roots,[side,file,selection,...(original.existing?['--existing']:[])],read);
  return db.transaction(()=>{
    const item=lookup();
    if(stringify(contacts(db,side,key(file),item.requester,now()))!==stringify(item.owners))
      throw Error('File owners changed. Review and propose again.');
    if(action==='accept'){
      if(item.state!=='pending'||item.accepted.includes(who))throw Error('Already answered.');
      if(['base','mode','version','meta','route'].some(k=>current[k]!==item[k]))
        throw Error('File or Git base changed since proposal.');
      item.accepted.push(who);
      if(item.accepted.length===item.owners.length)item.state=item.route==='split'?'accepted':'assigned';
    }else{
      if(item.route!=='split'||item.state!=='accepted'||!current.project)
        throw Error('Review only an accepted split on the original tracked file.');
      item.expected=current.project(item);
      item.state='reviewed';
    }
    db.sql('UPDATE file_sections SET body=? WHERE id=?').run(stringify(item),id);
    return display(item,who);
  });
}

// Bind only a proposer's opt-in split to its exact projected Git object.
// The original author's untracked file and sidecar stay with that author.
export function publicationSections(db,who,files,conflicts){
  const plans=sectionList(db,who,Date.now(),files);
  for(const plan of plans)if(plan.mine){
    for(const file of files)if(plan.side===file.side&&key(file.relative)===key(plan.path)){
      const entry=file.entry;
      const reason=plan.route==='owner'?'handoff-to-file-owner':plan.state!=='reviewed'?'review-file-section':
        file.relative!==plan.path||entry.kind!=='M'||entry.from!==plan.base||entry.to!==plan.expected||
        entry.mode!==plan.mode||entry.fromMode!==plan.mode?'section-blob-mismatch':null;
      if(reason)conflicts.push({side:file.side,path:file.relative,section:plan.id,reason});
    }
  }
  return plans;
}
