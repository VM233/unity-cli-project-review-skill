// Read-only C# hints. Use the approved HEAD intervals, never the worktree
// line numbers: another owner may already have removed a preceding method.
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {pathsFor,repository} from './file-claims.mjs';
import {oid} from './publication-git.mjs';

const run=promisify(execFile);
const hash=text=>createHash('sha256').update(text).digest('hex');
const scope='Same Git repository, matching C# file/type name and single-line Type.Member references. Text hints only. Compile the proposed consumer versions.';
export function hasCallerCheck(item){
  return item.route==='split'&&/\.cs$/i.test(item.path)&&
    item.mapping?.some(m=>m.remove>0||m.baseLine>0);
}

export function selectedMethods(item,original){
  if(!hasCallerCheck(item))return [];
  const type=path.posix.parse(item.path).name;
  if(!/^[a-zA-Z_]\w{0,127}$/.test(type))return [];
  const lines=original.toString('utf8').split('\n'),found=new Map();
  const declaration=new RegExp('\\b(?:class|struct|record)\\s+'+type+'\\b');
  if(!lines.some(line=>declaration.test(line)))return [];
  for(const m of item.mapping){
    const first=m.baseLine??m.baseAfter+1,count=m.baseLine?1:m.remove;
    for(let i=first;i<first+count;i++){
      const line=lines[i-1]?.trim()??'';
      if(!/^(?:public|protected|internal|static)\s/.test(line)||!/\bstatic\s/.test(line))continue;
      const match=/^([^({;=]+?)\s+@?([A-Za-z_]\w{0,127})(?:<[^(){};=]+>)?\s*\(/.exec(line);
      if(!match||/\bprivate\b/.test(match[1])||match[2]===type)continue;
      const member=type+'.'+match[2];
      if(!found.has(member))found.set(member,{member,baseLine:i});
    }
  }
  return [...found.values()];
}

function reader(cwd){
  const end=Date.now()+5000;
  return async(args,grep=false)=>{
    const timeout=end-Date.now();
    if(timeout<1)throw Error('Caller scan deadline.');
    try{
      const {stdout,stderr}=await run('git',['--no-optional-locks','--no-replace-objects','-c','core.fsmonitor=false',
        '-c','grep.threads=1',...args],{cwd,windowsHide:true,encoding:'buffer',timeout,maxBuffer:2048*1024,
        env:{...process.env,GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'}});
      if(stderr.length)throw Error('Incomplete Git result.');
      return new TextDecoder('utf-8',{fatal:true}).decode(stdout);
    }catch(error){
      if(grep&&error.code===1&&!error.stdout?.length&&!error.stderr?.length)return '';
      throw error;
    }
  };
}

function objects(output,staged){
  const map=new Map();
  for(const row of output.split('\0')){
    if(!row)continue;
    const match=(staged?/^100(?:644|755) ([a-f0-9]+) 0\t(.+)$/:/^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/).exec(row);
    if(!match||!oid(match[1])||map.has(match[2]))throw Error('Unmerged or nonregular consumer.');
    map.set(match[2],match[1]);
  }
  return map;
}

export async function scanCallers(root,item,commit,methods,git,dir){
  const cwd=dir??repository(root,item.path);
  if(!cwd||!oid(commit)||!methods.length||methods.length>24)throw Error('Unsupported caller scan.');
  git??=reader(cwd);
  const prefix=path.relative(root,cwd).split(path.sep).join('/');
  const type=methods[0].member.split('.')[0];
  const match=new RegExp('\\b'+type+'\\s*\\.\\s*@?('+methods.map(m=>m.member.split('.')[1]).join('|')+')\\b','g');
  const files=prefix?['*.cs']:['Assets/*.cs','Packages/*.cs'];
  const search=(...options)=>git(['grep','--no-color','--no-textconv','--full-name','-I','-n','-z','-F','-e',type,
    ...options,'--',...files],true);
  const hits=new Map(),names=new Set();
  function collect(view,output){
    for(const record of output.split('\n')){
      if(!record)continue;
      const [raw,number,source,...rest]=record.split('\0');
      const name=view==='head'?raw.slice(commit.length+1):raw;
      if(rest.length||!source||!/^[1-9]\d*$/.test(number)||view==='head'&&!raw.startsWith(commit+':'))
        throw Error('Incomplete caller record.');
      const file=prefix?prefix+'/'+name:name;
      for(const method of new Set([...source.matchAll(match)].map(m=>m[1]))){
        const member=type+'.'+method,key=file+'\0'+member;
        if(!hits.has(key)){
          pathsFor([file]);
          names.add(name);
          if(hits.size>=64||[...names].join(' ').length>12000)throw Error('Large consumer set.');
          hits.set(key,{path:file,member,name,head:[],index:[],worktree:[]});
        }
        hits.get(key)[view].push([Number(number),hash(source.trim())]);
      }
    }
  }
  const cached=()=>search('--cached'),working=()=>search('--untracked','--exclude-standard');
  const [head,index,worktree]=await Promise.all([search(commit),cached(),working()]);
  collect('head',head);
  collect('index',index);
  collect('worktree',worktree);
  if(!names.size)return {scope,methods,consumers:[]};
  const [tree,staged]=await Promise.all([
    git(['--literal-pathspecs','ls-tree','-z',commit,'--',...names]),
    git(['--literal-pathspecs','ls-files','--stage','-z','--',...names])]);
  const from=objects(tree,false),to=objects(staged,true);
  const [again,latest]=await Promise.all([cached(),working()]);
  if(again!==index||latest!==worktree)throw Error('Caller evidence changed.');
  const consumers=[];
  for(const {name,path,member,head,index,worktree} of hits.values()){
    const headBlob=from.get(name)??null,indexBlob=to.get(name)??null;
    if(head.length&&!headBlob||index.length&&!indexBlob)throw Error('Missing consumer object.');
    const lines=matches=>matches.slice(0,16).map(m=>m[0]);
    consumers.push({path,member,headBlob,indexBlob,headLines:lines(head),indexLines:lines(index),
      worktreeLines:lines(worktree),truncated:[head,index,worktree].some(a=>a.length>16),
      unstagedReferences:JSON.stringify(index)!==JSON.stringify(worktree),
      advice:index.length?'Review the staged caller before publishing this provider. Publish its migration first if compatible or in the same change.':
        head.length?'Keep the staged consumer migration or deletion with the provider. Check the staged diff against HEAD.':
        'Only local references found. Coordinate with the caller owner before publishing.'});
  }
  return {scope,methods,consumers};
}
