// Voluntary file-level coordination. No Editor, index or object-store writes.
// Project only accepted replacements or anchored edits on the original Git
// blob after reviewing every other working byte. Never retain source text.
import fs from 'node:fs';
import path from 'node:path';
import {isUtf8} from 'node:buffer';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash,randomUUID} from 'node:crypto';
import {pathsFor,repository,directEdit,directPath,sectionContacts as contacts,registrationKeys,sectionOwnersMatch,claimReleased} from './file-claims.mjs';
import {initialGuid,lineChanges} from './verification-inputs.mjs';
import {oid} from './publication-git.mjs';
import {anchoredEdits,appliedSelection,mixedContext} from './section-anchors.mjs';
import {checkTaskTag} from './task-tag.mjs';
import {releaseRequest,releaseInbox,acknowledgeRelease} from './claim-requests.mjs';
import {independentReviews,sectionChecks} from './section-mapping.mjs';
import {hasCallerCheck,scanCallers,selectedMethods} from './section-callers.mjs';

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

// HEAD can advance independently. Bind the actual checkout, file and
// committed sidecar at an immutable revision instead of the whole tree.
async function fileContext(root,relative,commit){
  const cwd=repository(root,relative);
  if(!cwd||!oid(commit))throw Error('Cannot bind the section repository.');
  const name=path.relative(cwd,path.join(root,relative)).split(path.sep).join('/');
  const {stdout}=await promisify(execFile)('git',['--no-optional-locks','--literal-pathspecs','--no-replace-objects',
    'ls-tree','-z',commit,'--',name+'.meta'],{cwd,windowsHide:true,timeout:10000,encoding:'buffer',maxBuffer:8192,
    env:{...process.env,GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'}});
  if(stdout.length&&!/^(100644|100755) blob [a-f0-9]+\t[^\0]+\0$/.test(stdout.toString()))
    throw Error('Unexpected tracked metadata entry.');
  const entry=/^100644 blob ([a-f0-9]+)\t/.exec(stdout.toString());
  const metaBlob=entry&&oid(entry[1])&&stdout.toString()===entry[0]+name+'.meta\0'?entry[1]:undefined;
  return {binding:digest([cwd,name,sha(stdout)]),metaBlob};
}

async function contextAt(root,relative,commit){
  return (await fileContext(root,relative,commit)).binding;
}

// Matching a pair does not replace either side's raw working hash. Require
// the exact canonical Git object, including its final newline, on each side.
export function scriptMetaEol(file,bytes,metaBlob){
  if(!/\.cs$/i.test(file)||!metaBlob||!oid(metaBlob)||!bytes||bytes.at(-1)!==10||!initialGuid(bytes))return;
  const lf=Buffer.from(bytes.toString('latin1').replaceAll('\r\n','\n'),'latin1');
  if(blob(lf,metaBlob.length)===metaBlob)
    return {ending:lf.length===bytes.length?'LF':'CRLF',lf:sha(lf),blob:metaBlob};
}

function sameBase(previous,current){
  return previous.binding?previous.binding===current.binding:previous.commit===current.commit;
}

// A split projects a commit on HEAD, never on a mutable third-party index.
export function checkSectionIndex(name,mode,base,staged){
  if(staged===(base?mode+' '+base+' 0\t'+name+'\0':''))return;
  if(/^\d{6} [0-9a-f]+ [123]\t/.test(staged))
    throw Error('Unmerged index for '+name+'. Coordinate conflict resolution with the owner before reviewing sections.');
  const kind=!staged?'Staged deletion':base?'Staged changes':'Staged addition';
  throw Error(kind+' for '+name+'. Preserve the index. Check publish status and wait for its owner to finish. '+
    'Retry files review for an accepted split if the HEAD file and metadata are unchanged. '+
    'For a verified owner-first commit, use files separate <section id>. Otherwise check changed files with files lines --existing and obtain fresh approval.');
}

async function observe(root,relative,lockedCommit){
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
  // Publication checks supply an immutable reservation base. The staged or
  // committed object is checked separately against both projections.
  const tree=async()=>(await git('ls-tree','-z',lockedCommit??'HEAD','--',name)).toString();
  const index=async()=>(await git('ls-files','--stage','-z','--',name)).toString();
  const head=async()=>lockedCommit??(await git('rev-parse','--verify','HEAD')).toString().trim();
  const [entry,staged,commit]=await Promise.all([tree(),index(),head()]);
  let base=null,mode=null,original=null;
  if(entry){
    const match=/^(100644|100755) blob ([a-f0-9]+)\t/.exec(entry);
    if(!match||!oid(match[2])||entry!==match[0]+name+'\0')throw Error('Expected one tracked regular file.');
    [,mode,base]=match;
  }
  if(!lockedCommit)checkSectionIndex(name,mode,base,staged);
  else if(!base)throw Error('Missing tracked file on reserved commit.');
  if(base){
    original=await git('cat-file','blob',base);
    if(blob(original,base.length)!==base)throw Error('Git source readback changed.');
  }else{
    const status=await git('status','--porcelain=v1','-z','--no-renames','--untracked-files=all','--ignored=matching','--',name);
    if(status.toString()!=='?? '+name+'\0')throw Error('Expected an untracked, non-ignored file.');
  }
  const [finalEntry,finalStage,tip,context]=await Promise.all([tree(),index(),head(),base?fileContext(root,relative,commit):null]);
  const binding=context?.binding??null;
  if(!oid(commit)||entry!==finalEntry||staged!==finalStage||commit!==tip&&
      (!base||binding!==await contextAt(root,relative,tip)||(await git('ls-tree','-z',tip,'--',name)).toString()!==entry))
    throw Error('Git base or index changed. Inspect again.');
  function workingFile(){
    const bytes=readFile(file),meta=readFile(file+'.meta',true);
    return {bytes,meta:meta===null?null:sha(meta),metaEol:scriptMetaEol(relative,meta,context?.metaBlob)};
  }
  async function history(item){
    const entry=(await git('ls-tree','-z',item.commit,'--',name)).toString();
    if(entry!==item.mode+' blob '+item.base+'\t'+name+'\0')throw Error('Original path changed.');
    return git('cat-file','blob',item.base);
  }
  async function refresh(checkSidecar=false){
    const independent=checkSidecar==='independent';
    const [last,stage,sidecar]=await Promise.all([head(),index(),independent?
      git('status','--porcelain=v1','-z','--no-renames','--untracked-files=all','--ignored=matching','--',name+'.meta'):
      checkSidecar?git('diff-index','--cached','--name-only','-z',tip,'--',name+'.meta'):null]);
    if(independent&&(sidecar.length||last!==tip||stage!==staged))
      throw Error('HEAD, index or metadata changed. Recheck before independent registration.');
    if(sidecar?.length)throw Error('Staged or unmerged metadata. Review the sidecar before separate publication.');
    if(last!==tip||stage!==staged||repository(root,relative)!==cwd)return observe(root,relative);
    // Same immutable tip and index. Only the working file and sidecar
    // need rereading after a potentially slow historical comparison.
    return {commit:tip,base,mode,binding,...workingFile()};
  }
  async function contains(revision){
    if(!oid(revision))throw Error('Missing verified second commit.');
    if(revision!==tip)try{await git('merge-base','--is-ancestor',revision,tip);}
    catch{throw Error('Cannot prove the verified second commit is still in the checkout history.');}
  }
  return {commit:tip,base,mode,original,binding,history,refresh,contains,...workingFile()};
}

export {observe as observeSection,rows as sectionRows,blob as sectionBlob};

export async function inspectLines(roots,[side,file,selection,...extra],read=observe,priorMapping){
  const existing=extra.length===1&&extra[0]==='--existing';
  if(!Object.hasOwn(roots,side)||extra.length&&!existing||pathsFor([file])[0]!==file)
    throw Error('Use files lines <one role> <exact file> <lines,after:N+K,after:M-K> [--existing].');
  if(directPath(file))return {...directEdit(roots,side,file),selection,existing};
  const anchored=typeof selection==='string'&&/(?:^|,)after:/.test(selection);
  let selected=anchored?null:numbers(selection);
  const {base,mode,original,bytes,meta,metaEol,commit,binding,history,refresh}=await read(roots[side],file);
  const working=rows(bytes),head=original===null?[]:rows(original);
  // Keep file contents and Git readers out of receipts and persisted plans.
  function tracked(plan){
    if(metaEol)plan.metaEol=metaEol;
    return Object.defineProperties(plan,{
      history:{value:async item=>{
        const previous=await history(item);
        if(blob(previous,item.base.length)!==item.base)throw Error('Historical file object mismatch.');
        return {before:rows(previous),after:head};
      }},
      confirm:{value:async(checkMeta=false)=>{
        const fresh=await (refresh?refresh(checkMeta):read(roots[side],file));
        if(fresh.base!==base||fresh.mode!==mode||fresh.binding!==binding||fresh.meta!==meta||sha(fresh.bytes)!==plan.version)
          throw Error('File, metadata or Git base changed during comparison. Repeat files lines.');
      }}
    });
  }
  if(anchored){
    if(!base||!commit)throw Error('Anchors require a tracked file and a known HEAD.');
    let plan;
    try{plan=anchoredEdits(head,working,selection,existing,priorMapping);}
    catch(error){
      if(!error.anchorMismatch||priorMapping)throw error;
      const mixed=mixedContext(selection,existing,working.length);
      if(!mixed)throw error;
      // Use the same immutable read and both real split checks. Pure
      // groups cannot recurse here. Do not infer changes from an envelope.
      const snapshot=async()=>({base,mode,original,bytes,meta,commit,binding});
      const valid=[];
      for(const part of mixed.groups){
        let view;
        try{view=await inspectLines(roots,[side,file,part,...extra],snapshot);}
        catch{continue;}
        if(view.route!=='split')continue;
        valid.push(part);
        if(view.changes){
          const conflicts=[];
          for(const {newStart,newCount,oldStart,oldCount} of view.changes){
            if(newCount!==oldCount)continue;
            for(const line of mixed.context){
              const i=line-newStart;
              if(i>=0&&i<newCount&&normalized(head[oldStart+i-1])!==normalized(working[line-1]))conflicts.push(line);
            }
          }
          if(conflicts.length)error.message+=' Changes on neighboring working lines '+conflicts.sort((a,b)=>a-b).join(', ')+'.';
        }
      }
      if(valid.length)error.message+=' The following groups passed separate previews on this snapshot. '+
        valid.map(part=>part+(existing?' --existing':'')).join(' | ')+
        '. Coordinate one group at a time and recheck positions after publication. No approval granted.';
      throw error;
    }
    const {mapping,lines,outside}=plan,version=sha(bytes);
    const expected=existing?blob(plan.bytes,base.length):undefined;
    if(existing&&expected===base)throw Error('No independent anchored change to publish.');
    const span=digest(mapping.map(m=>working.slice(m.after,m.after+(existing?m.insert:m.remove))));
    return tracked({side,path:file,selection:plan.selection,commit,binding,base,mode,existing,version,outside,meta,span,
      anchored:true,...(mapping.some(m=>m.insert&&m.remove)?{mixed:true}:{}),route:'split',reason:'anchored',mapping,lines,
      project(previous){
        if(!existing||!previous.anchored||!sameBase(previous,{commit,binding})||previous.base!==base||previous.mode!==mode||
           previous.meta!==meta||previous.outside!==outside||previous.existing&&previous.version!==version||
           previous.mapping.length!==mapping.length||previous.mapping.some((m,i)=>
             ['baseAfter','insert','remove','context'].some(k=>m[k]!==mapping[i][k])))
          throw Error('HEAD, anchor context, metadata or another worktree line changed. Review again.');
        return expected;
      }});
  }
  const a=head.map(normalized),b=working.map(normalized);
  const delta=base?lineChanges(a,b,{cells:2_000_000,narrow:true}):null;
  if(priorMapping){
    if(!delta)throw Error('Tracked file changed.');
    selected=existing?locateReplacements(delta,priorMapping):locateUnchanged(delta,priorMapping,a,b);
    selection=selected.join(',');
    numbers(selection);
  }
  const wanted=new Set(selected);
  if(selected.at(-1)>working.length)throw Error('Line outside working file.');
  const outside=digest(working.map((row,i)=>wanted.has(i+1)?[ending(row),row.startsWith('\uFEFF')]:row));
  const hashes={version:sha(bytes),outside,meta};
  const info={side,path:file,selection,commit,binding,base,mode,existing,...hashes};
  if(!base)return {...info,route:'owner',reason:'untracked',mapping:[]};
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
  const blockedLines=mapping.filter(m=>!m.baseLine||m.changed!==existing).map(m=>m.line);
  const overlap=blockedLines.length>0;
  const lines=digest(mapping.map(({line,baseLine})=>[baseLine,head[baseLine-1],working[line-1]]));
  return tracked({...info,mapping,lines,...(overlap?{blockedLines}:{}),route:overlap?'owner':'split',reason:overlap?
    delta.mode==='enclosing'?'alignment-limit':existing?'not-a-replacement':'existing-change':
    existing?'existing-replacement':'disjoint',
    changes:ranges.slice(0,64),omitted:Math.max(0,ranges.length-64),
    // In memory only, for projecting just the accepted replacements.
    project(previous){
      if(previous.binding&&previous.binding!==binding||previous.base!==base||previous.mode!==mode||previous.outside!==outside||previous.meta!==meta)
        throw Error('Base, metadata or another worktree line changed. Review again.');
      if(previous.existing&&previous.version!==hashes.version)throw Error('The agreed replacement changed.');
      if(!previous.existing&&previous.version===hashes.version)throw Error('No change on the agreed lines.');
      const planned=head.slice();
      for(const {line,baseLine} of previous.mapping)
        planned[baseLine-1]=content(working[line-1])+ending(head[baseLine-1]);
      const expected=blob(Buffer.from(planned.join('')),base.length);
      if(expected===base)throw Error('No replacement to publish.');
      return expected;
    }});
}

const table=(db,name)=>db.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);

function display(item,who){
  const {outside,project,approval,pendingProof,owners,accepted,requester,...summary}=item;
  const pendingSnapshot=(item.state==='pending'||item.state==='recheck-owners'&&pendingProof)&&
    (who===requester||owners.some(o=>o.owner===who))?
    {mapping:'proposal',worktree:'unchecked',recheck:pendingProof?'files recheck '+item.id:undefined}:undefined;
  return {...summary,requester,owners,accepted,mine:requester===who,pendingSnapshot,
    ...(hasCallerCheck(item)&&['accepted','reviewed'].includes(item.state)?{callerPreview:['files','callers',item.id]}:{}),
    awaitingMe:item.state==='pending'&&owners.some(c=>c.owner===who)&&!accepted.includes(who)};
}

export function sectionList(db,who,now=Date.now(),targets){
  if(!table(db,'file_sections'))return [];
  if(targets&&!targets.length)return [];
  // Filter before materialising a mapping. One unrelated section can
  // contain hundreds of anchors. An empty write set is never a list.
  const rows=targets?db.sql(`WITH wanted(side,name) AS (
      SELECT DISTINCT value->>0,value->>1 FROM json_each(?)
    ) SELECT s.side,s.name,s.body FROM wanted JOIN file_sections s USING(side,name)
      WHERE s.expires>? ORDER BY s.rowid`)
    .all(stringify(targets.map(f=>[f.side,key(f.path??f.relative)])),now):
    db.sql('SELECT side,name,body FROM file_sections WHERE expires>? ORDER BY rowid').all(now);
  return sectionViews(db,who,now,rows);
}

// Whole-file sharing creates no section request. Surface both contacts
// independently of approval, without opening a checkout or renewing a claim.
export function fileOverlaps(db,who,sides,full=false,now=Date.now(),targets){
  if(!table(db,'file_claims')||targets&&!targets.length)return;
  const selected=targets&&new Set(targets.map(t=>t.side+'/'+key(t.path)));
  const baselines=table(db,'claim_baselines');
  const rows=db.sql(`SELECT m.side,m.name,m.path,m.tag AS mine,o.owner,o.tag,o.seq
    ${baselines?',b.observed':''}
    FROM file_claims m JOIN file_claims o ON o.side=m.side AND o.name=m.name AND o.owner<>m.owner
    ${baselines?'LEFT JOIN claim_baselines b ON b.side=o.side AND b.name=o.name AND b.owner=o.owner':''}
    WHERE m.owner=? AND m.expires>? AND o.expires>? ORDER BY m.side,m.name,o.owner`).all(who,now,now);
  const byFile=new Map();
  for(const {side,name,path,mine,...other} of rows){
    if(!sides.includes(side)||directPath(path))continue;
    const slot=side+'/'+name;
    if(selected&&!selected.has(slot))continue;
    if(!byFile.has(slot))byFile.set(slot,{side,path,tag:mine,others:[],sections:[]});
    byFile.get(slot).others.push(other);
  }
  if(!byFile.size)return;
  const files=[...byFile.values()];
  for(const item of sectionList(db,who,now,files)){
    const file=byFile.get(item.side+'/'+key(item.path));
    const {id,requester,selection,route,state}=item;
    file.sections.push({id,requester,selection,route,state,
      first:state==='reviewed'&&route==='split'?requester:undefined});
  }
  for(const file of files){
    const one=file.sections.length===1&&file.sections[0];
    file.inspect=['files','check',file.side,file.path];
    if(one?.first){
      // Preview only. Re-evaluate all live contacts and the two objects
      // before ever offering a different publication order.
      try{separateItem(db,who,one.id,now,true);one.preview=['files','separate',one.id];}
      catch{} // Older or incomplete agreements have no owner-first proof.
    }
  }
  const count=files.length,shown=full?files:files.slice(0,12);
  return {count,withoutSections:files.filter(file=>!file.sections.length).length,
    version:digest(files),files:shown,omitted:count-shown.length,
    advice:'Shared registration does not approve edits. Coordinate overlapping changes before writing. '+
      'Inspect files overlaps and review independent sections before staging.'};
}

// Optional coordination notes are private to the original requester. Neither
// a note nor its absence is an approval, a claim or a publication dependency.
const closureLifetime=86400000;
export function closedSections(db,who,now,targets,id){
  if(!table(db,'section_closures'))return [];
  const rows=db.sql(`SELECT id,closed_by AS closedBy,closed_at AS closedAt,side,path,tag,reason
    FROM section_closures WHERE requester=? AND closed_at>? AND (? IS NULL OR id=?)
    ORDER BY rowid DESC LIMIT 64`).all(who,now-closureLifetime,id??null,id??null);
  return targets?rows.filter(r=>targets.some(f=>f.side===r.side&&key(f.path??f.relative)===key(r.path))):rows;
}

// A new task may have a different label or target different lines. This
// private, path-scoped hint must never flow into the next agreement.
function lastFileClosure(db,who,at,plan){
  const note=db&&closedSections(db,who,at,[plan]).find(r=>r.closedBy!==who);
  return note?{lastFileClosure:note}:{};
}

// Bind the note to one actual proposal. A different owner's vote need not
// interrupt this participant, but a remap, transfer or new proposal must.
const ackStamp=item=>digest([item.id,item.requester,item.revision,item.pendingSince,item.tag,
  item.side,item.path,item.route,item.selection,item.anchored,item.existing,item.base,item.meta,
  item.version,item.owners,item.pendingProof?.contacts]);

export function acknowledgementView(db,item,who,at){
  if(item.state!=='pending'||directPath(item.path))return;
  const requester=who===item.requester;
  if(!requester&&(!item.owners.some(c=>c.owner===who)||item.accepted.includes(who)))return;
  // A caller reading raw rows (files wait) must also verify live contacts.
  if(at!==undefined&&!sectionOwnersMatch(db,item,at))return;
  const stamp=ackStamp(item);
  const receipts=table(db,'section_acknowledgements')?
    db.sql(`SELECT owner,observed,condition FROM section_acknowledgements
      WHERE section=? AND stamp=? AND (? OR owner=?) ORDER BY owner`)
      .all(item.id,stamp,Number(requester),who).filter(row=>!item.accepted.includes(row.owner)):[];
  return {...(receipts.length?{acknowledgements:receipts}:{}),
    ...(!requester?{acknowledge:['files','ack',item.id,stamp,'--until','<condition>'],
      closeWithReason:['files','close',item.id,'--reason']}:{})};
}

const shortNote=value=>typeof value==='string'&&value.trim()&&[...value].length<=120&&
  !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);

function acknowledgeSection(db,who,args,now){
  const [id,stamp,option,note]=args;
  if(args.length!==4||!/^[0-9a-f]{64}$/.test(stamp)||option!=='--until'||!shortNote(note))
    throw Error('Use the acknowledge arguments in files pending with a one-line condition of up to 120 characters.');
  return db.transaction(()=>{
    const at=now(),request=releaseRequest(db,id,at);
    if(request)return acknowledgeRelease(db,request,who,stamp,note,at);
    const row=db.sql('SELECT body FROM file_sections WHERE id=? AND expires>?').get(id,at);
    if(!row)throw Error('Unknown, closed or expired section request.');
    const item=JSON.parse(row.body);
    if(item.state!=='pending'||directPath(item.path)||who===item.requester||
       item.accepted.includes(who)||!item.owners.some(o=>o.owner===who))
      throw Error('Only a named owner still awaiting a decision can acknowledge this request.');
    if(ackStamp(item)!==stamp||!sectionOwnersMatch(db,item,at))
      throw Error('Request scope or contacts changed. Check files pending and files check again.');
    db.sql(`INSERT INTO section_acknowledgements(section,side,name,owner,stamp,observed,condition)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(section,owner) DO UPDATE SET stamp=excluded.stamp,
      observed=excluded.observed,condition=excluded.condition`)
      .run(id,item.side,key(item.path),who,stamp,at,note.trim());
    return {id,state:item.state,acknowledged:true,observed:at,condition:note.trim(),accepted:item.accepted};
  });
}

// Poll only the inbox owner's active files. Approval, expiration and
// registration identities are still checked against current contacts.
export function incomingSections(db,who,sides,now,includeAcknowledged=false){
  if(!table(db,'file_sections'))return [];
  const rows=db.sql(`SELECT s.side,s.name,s.body FROM file_sections s JOIN file_claims c USING(side,name)
    WHERE c.owner=? AND s.requester<>? AND c.expires>? AND s.expires>? AND json_extract(s.body,'$.state')='pending'
    ORDER BY s.rowid`).all(who,who,now,now);
  const pending=sectionViews(db,who,now,rows.filter(r=>sides.includes(r.side)))
    .filter(item=>item.awaitingMe&&(includeAcknowledged||!item.acknowledgements?.length));
  for(const item of pending){
    if(!item.pair||item.paired)continue;
    const peer=pending.find(p=>p.pair===item.pair&&p.requester===item.requester&&p.tag===item.tag&&sameSelection(item,p));
    if(peer)item.paired=peer.paired={inspect:['files','check','both',item.path],accept:['files','accept',item.id,peer.id]};
  }
  return pending.concat(releaseInbox(db,who,now,includeAcknowledged).filter(r=>sides.includes(r.side)));
}

function sectionViews(db,who,now,rows){
  return rows.flatMap(({side,name,body})=>{
    // Legacy requests stay available for an explicit close by a participant,
    // but never generate reminders, publishing dependencies or approval gates.
    if(directPath(name))return [];
    const item=JSON.parse(body);
    if(!sectionOwnersMatch(db,item,now)){
      if(item.state==='reviewed'&&item.route==='split'&&
         (item.requester===who||item.owners.length===1&&item.owners[0].owner===who))item.recheck=['files','recheck',item.id];
      item.state='recheck-owners';
    }
    return [{...display(item,who),...acknowledgementView(db,item,who)}];
  });
}

// Read only proposals made by this conversation. A private decision
// snapshot is never a refreshed approval or a substitute for files check.
export function sectionDecisions(db,who,ids,at){
  const lookup=table(db,'file_sections')&&db.sql(
    'SELECT side,name,body FROM file_sections WHERE id=? AND requester=? AND expires>?');
  return ids.map(id=>{
    const row=lookup?.get(id,who,at);
    const item=row&&sectionViews(db,who,at,[row])[0];
    if(!item||!item.mine||item.id!==id){
      const [note]=closedSections(db,who,at,undefined,id);
      return note?{id,state:'closed',reason:note.reason}:{id,state:'unavailable'};
    }
    const {side,path,state,route,revision,acknowledgements,pendingSince,expires}=item;
    return {id,side,path,state,route,revision,expires,pendingSince,acknowledgements,
      accepted:item.accepted.length,required:item.owners.length,inspect:['files','check',side,path]};
  });
}

// The proposal's mapping.changed describes a Git delta at proposal time.
// A files check is read-only. Report drift separately without touching the
// agreement, querying Git again or reading files during queue polling.
function worktreeCheck(roots,read){
  let budget=16*1024*1024;
  const seen=new Map();
  return item=>{
    const name=path.join(roots[item.side],item.path);
    if(!seen.has(name)){
      let result;
      if(budget>=2*max)try{
        const source=read(name),meta=read(name+'.meta',true);
        budget-=source.length+(meta?.length??0);
        result={version:sha(source),meta:meta===null?null:sha(meta)};
      }catch{budget-=2*max;}
      seen.set(name,result);
    }
    const current=seen.get(name);
    return !current?'unknown':item.meta!==current.meta?'metadata-changed':
      item.version!==current.version?'file-changed':'same';
  };
}

export function checkPendingFiles(roots,sections,read=readFile){
  const compare=worktreeCheck(roots,read);
  for(const item of sections)if(item.pendingSnapshot&&Object.hasOwn(roots,item.side))
    item.pendingSnapshot.worktree=compare(item);
}

// A hint on the requester's explicit write receipts, never a Git probe,
// an approval or a scan on the worker's queue polling path.
export function acceptedDrift(db,roots,who,sides,now=Date.now(),targets,read=readFile){
  const snapshots=db.sql(`SELECT s.body FROM file_sections s
    WHERE s.requester=? AND s.expires>? AND json_extract(s.body,'$.state')='accepted'
      AND EXISTS(SELECT 1 FROM file_claims c WHERE c.side=s.side AND c.name=s.name AND c.owner<>? AND c.expires>?)
    ORDER BY s.rowid`).all(who,now,who,now);
  const compare=worktreeCheck(roots,read),changes=[];
  for(const {body} of snapshots){
    const item=JSON.parse(body),{id,side,path:file,selection}=item;
    if(!sides.includes(side)||item.requester!==who||item.route!=='split'||directPath(file)||
       targets&&!targets.some(t=>t.side===side&&key(t.path)===key(file)))continue;
    const worktree=compare(item),ownersChanged=!sectionOwnersMatch(db,item,now);
    if(worktree!=='same'||ownersChanged)changes.push({id,side,path:file,selection,worktree,ownersChanged});
  }
  if(changes.length)return {changes,recheck:['files','recheck',...changes.map(c=>c.id)]};
}

function requestBlock(db,who,plan,owners,at){
  if(!owners.length||plan.route==='owner'&&owners.length!==1)
    return {reason:'missing-owner',message:'Identify current file owners first. A whole-file handoff needs one other owner.'};
  if(!db||!table(db,'file_sections'))return;
  const previous=db.sql('SELECT id FROM file_sections WHERE side=? AND name=? AND requester=? AND expires>?')
    .get(plan.side,key(plan.path),who,at);
  if(previous)return {reason:'existing-request',id:previous.id,
    message:'Check and close your previous request for this file first. '+previous.id};
  if(db.sql('SELECT count(*) AS n FROM file_sections WHERE expires>?').get(at).n>=64)
    return {reason:'request-limit',message:'Review outstanding file requests.'};
}

export async function linePreview(store,who,plan,now=Date.now){
  if(plan.route==='direct')return plan;
  // Separate read-only snapshots. Do not pin a database reader while Git
  // resolves an old object. Recheck late changes just as registration does.
  function sample(){
    const at=now();
    const read=db=>{
      const owners=db&&table(db,'file_claims')?contacts(db,plan.side,key(plan.path),who,at):[];
      const sections=db?sectionList(db,who,at,[plan]):[];
      return {owners,sections,block:requestBlock(db,who,plan,owners,at),prior:lastFileClosure(db,who,at,plan)};
    };
    if(!store?.snapshot)return read(store);
    const result=store.snapshot(read);
    return Array.isArray(result)?read(null):result;
  }
  const initial=sample(),check=await sectionChecks(plan,initial.sections);
  const {owners,sections,block,prior}=initial.sections.some(s=>s.base!==plan.base)?sample():initial;
  const {conflicts,mappedSections}=check(sections);
  if(block)conflicts.unshift(block);
  const {outside,project,...summary}=plan;
  return {...prior,...summary,owners,sections,conflicts,mappedSections,canRequest:!conflicts.length&&plan.route==='split',
    ...(owners.length&&plan.route==='owner'?{waitForRelease:['files','wait',plan.side,plan.path]}:{}),
    ...(conflicts.length&&plan.route==='split'?{route:'blocked',reason:conflicts[0].reason}:{})};
}

async function checkOtherSections(db,who,plan,now,exclude){
  const live=at=>sectionList(db,who,at,[plan]).filter(other=>other.id!==exclude);
  const check=await sectionChecks(plan,live(now()));
  return at=>{
    const {conflicts,mappedSections}=check(live(at));
    if(conflicts.length)throw Error(conflicts.map(c=>c.message).join('\n'));
    return mappedSections;
  };
}

// Recompute previously agreed one-for-one replacements. A shifted
// worktree line is usable only when it maps to the very same HEAD line.
function lineError(baseLine,reason){
  return Object.assign(Error('HEAD line '+baseLine+': '+reason+' Inspect the diff before proposing again.'),{baseLine});
}
function locateReplacements(delta,mapping){
  return mapping.map(({baseLine})=>{
    const range=delta.ranges?.find(r=>baseLine>=r.oldStart&&baseLine<r.oldStart+r.oldCount);
    if(range&&delta.mode==='enclosing')throw lineError(baseLine,'Exact alignment exceeded the comparison budget.');
    if(!range||range.oldCount!==range.newCount)throw lineError(baseLine,'Protected replacement deleted, reverted or merged.');
    return range.newStart+baseLine-range.oldStart;
  });
}

// Pending lines name the unchanged row in the Git blob. Never infer a
// line's identity by searching for similar text elsewhere in the file.
function locateUnchanged(delta,mapping,a,b){
  const selected=new Map(mapping.map(m=>[a[m.baseLine-1],0]));
  for(const line of a)if(selected.has(line))selected.set(line,selected.get(line)+1);
  for(const line of b)if(selected.has(line))selected.set(line,selected.get(line)+1);
  return mapping.map(({baseLine})=>{
    let line=baseLine;
    for(const r of delta.ranges??[]){
      if(baseLine<r.oldStart)break;
      if(baseLine<r.oldStart+r.oldCount)throw lineError(baseLine,delta.mode==='enclosing'?
        'Exact alignment exceeded the comparison budget.':'Requested line changed or deleted.');
      line+=r.newCount-r.oldCount;
    }
    if(a[baseLine-1]!==b[line-1]||selected.get(a[baseLine-1])!==2)
      throw lineError(baseLine,'Ambiguous or repeated content. If the range includes unchanged context, use files lines with only the exact replacement rows (comma-separated). Do not omit any intended edits.');
    return line;
  });
}

function checkBase(item,current){
  if(item.base!==current.base)throw Error('Git file object changed. Review the new base and propose again. '+
    'For edits already in the worktree, inspect files lines --existing and request approval against the new HEAD.');
  if(item.mode!==current.mode)throw Error('Git file mode changed. Review and propose again.');
  if(item.anchored&&!item.binding&&item.commit!==current.commit)
    throw Error('Git base changed. This older anchor has no repository or metadata binding. Review and propose again.');
  if(item.binding&&!sameBase(item,current))
    throw Error('Repository or committed metadata changed. Review and propose again.');
  if(item.meta!==current.meta)throw Error('Working metadata changed. Review and propose again.');
}

// A patch updates the ticket number on a continuing file registration.
// The number alone cannot identify its writer or prove the resulting bytes.
function ownerPatch(db,item,claim,confirmed){
  // Multiple contacts can keep their approvals only for a single writer
  // whose receipt identifies the exact snapshot read twice by recheckOne.
  if(item.owners.length!==1&&!confirmed||!db.hasPatchReceipts||!Number.isSafeInteger(claim.seq)||
     claim.seq<1||!item.accepted.includes(claim.owner)||confirmed&&confirmed.seq!==claim.seq)return false;
  const proof=db.sql(`SELECT r.guard,j.mask FROM patch_receipts r JOIN jobs j ON j.id=r.id
    WHERE j.seq=? AND j.owner=? AND j.kind='patch' AND j.state='succeeded' AND j.code=0
      AND j.started IS NOT NULL AND j.finished IS NOT NULL AND r.binding=?`)
    .get(claim.seq,claim.owner,db.constructor.projectBinding);
  if(!proof)return false;
  const guard=JSON.parse(proof.guard);
  if(guard?.mask!==proof.mask||!Array.isArray(guard.files)||guard.files.length>128)return false;
  const matches=guard.files.filter(f=>f.side===item.side&&f.path===item.path);
  return matches.length===1&&matches[0].meta===item.meta&&/^[0-9a-f]{64}$/.test(matches[0].hash)&&
    (!confirmed||matches[0].hash===confirmed.version);
}

function renewedOwners(db,item,at,keys,reviewed=false,confirmed){
  // A display tag or verified patch may move within one continuous
  // registration. The UUID never survives release and reclaim.
  const renewable=reviewed&&item.state==='reviewed'&&item.route==='split'&&item.binding&&item.expected&&
    item.approval?.lines&&keys?.length===item.owners.length&&keys.every(Boolean);
  const owners=contacts(db,item.side,key(item.path),item.requester,at);
  if(owners.length!==item.owners.length||!owners.every((c,i)=>{
    const prior=item.owners[i];
    return c.owner===prior.owner&&c.expires>=prior.expires&&(c.tag===prior.tag||renewable)&&
      (c.seq===prior.seq||renewable&&ownerPatch(db,item,c,confirmed));
  })||stringify(registrationKeys(db,item,false))!==stringify(keys))
    throw Error('File registration changed. Obtain new approval.');
  return owners;
}

// The approved lines bind the original Git coordinates (including anchor
// context and edit counts). Only the working offsets and outside bytes may move.
const approvalScope=item=>digest([item.id,item.requester,item.side,item.path,item.base,item.mode,
  item.binding,item.meta,item.anchored===true,item.lines,item.span,item.pendingProof.contacts]);

// Before the requester writes, both pending and fully accepted proposals
// still describe the original selection. A changed target needs review,
// never a new pre-edit baseline inferred from a post-edit worktree.
async function recheckSelection(db,roots,item,saved,read,now){
  const {id,side,path:file,pendingProof:proof}=item;
  const accepted=item.state==='accepted';
  if(item.route!=='split'||!item.binding||!proof?.contacts||!item.lines)
    throw Error('Remapping needs a tracked split and an original registration proof. Review and propose again.');
  if(accepted&&(!item.owners.length||!item.owners.every(c=>item.accepted.includes(c.owner))||
     !proof.contacts.every(Boolean)||proof.contacts.length!==item.owners.length||item.approval||item.expected))
    throw Error('Cannot confirm the original accepted selection. Check files pending.');
  const current=await inspectLines(roots,[side,file,item.selection,...(item.existing?['--existing']:[])],
    async(root,path)=>{
      const snapshot=await read(root,path);
      checkBase(item,snapshot);
      return snapshot;
    },item.mapping);
  if(current.route!=='split'||current.lines!==item.lines||current.span!==item.span||
     item.existing&&current.project(current)!==proof.expected)
    throw Error('Target lines, line endings, anchor context or projected object changed. Review and propose again.');
  const checkOthers=await checkOtherSections(db,item.requester,current,now,id);
  if(accepted)await current.confirm(true);
  return db.transaction(()=>{
    const at=now(),row=db.sql('SELECT body FROM file_sections WHERE id=? AND expires>?').get(id,at);
    if(row?.body!==saved.body)throw Error('The section request changed or expired during review.');
    const owners=renewedOwners(db,item,at,proof.contacts);
    checkOthers(at);
    const previous=item.selection;
    const changed=current.version!==item.version||stringify(item.owners)!==stringify(owners);
    const cleared=changed&&!accepted?item.accepted.length:0;
    if(changed){
      if(!accepted)Object.assign(item,{accepted:[],pendingSince:at});
      // Record the new snapshot separately from the original consent.
      if(accepted&&!item.existing&&current.version!==item.version&&Number.isSafeInteger(proof.acceptedThrough)){
        proof.originalScope??={acceptedThrough:proof.acceptedThrough,selection:item.selection,signature:approvalScope(item)};
        proof.acceptedThrough=db.sql('SELECT coalesce(max(seq),0) AS seq FROM jobs').get().seq;
      }
      Object.assign(item,current,{owners,revision:(item.revision??0)+1});
      db.sql('UPDATE file_sections SET body=? WHERE id=?').run(stringify(item),id);
    }
    return {id,side,path:file,previous,selection:item.selection,state:item.state,changed,cleared,
      mapping:item.mapping,accepted:item.accepted,expires:item.expires,next:accepted?'files review '+id:'files accept '+id};
  });
}

// Issuing or taking an Editor ticket must not wait for Git. This hint is
// only for the requester. Its release-time observation cannot grant a claim.
export function releasedSections(db,who,sides,now=Date.now(),targets){
  const rows=db.sql(`SELECT s.id,s.side,s.name,s.body,r.observed,r.head,r.blob,r.staged,own.path AS claimed
    FROM file_sections s LEFT JOIN section_releases r ON r.section=s.id
    LEFT JOIN file_claims own ON own.side=s.side AND own.name=s.name AND own.owner=s.requester AND own.expires>?
    WHERE s.requester=? AND s.expires>? AND json_extract(s.body,'$.state') IN ('accepted','reviewed')
      AND NOT EXISTS(SELECT 1 FROM file_claims c WHERE c.side=s.side AND c.name=s.name AND c.owner<>? AND c.expires>?)
    ORDER BY s.rowid`).all(now,who,now,who,now);
  const result=[];
  for(const row of rows){
    const {id,side,name,observed,head,blob,staged}=row;
    if(!sides.includes(side)||directPath(name)||targets&&!targets.some(f=>f.side===side&&key(f.path)===name))continue;
    const item=JSON.parse(row.body);
    if(item.route!=='split')continue;
    result.push({id,side,path:item.path,state:item.state,selection:item.selection,base:item.base,
      ...(row.claimed===item.path&&blob&&staged===blob?{closeReleased:['files','recheck','--close-released',id]}:{}),
      atRelease:observed?{observed,head,blob,fileChanged:item.base!==blob,indexChanged:staged!==blob}:null,
      ...(row.claimed===item.path?{wholeFileClaim:true}:{}),inspect:['files','recheck',id]});
  }
  return result.length?result:undefined;
}

function acceptedRecord(db,id,at,includeReviewed=false){
  const row=db.sql('SELECT * FROM file_sections WHERE id=? AND expires>?').get(id,at);
  const item=row&&JSON.parse(row.body);
  const reviewed=includeReviewed&&item?.state==='reviewed'&&oid(item.expected)&&oid(item.approval?.commit)&&item.approval.lines;
  const proof=reviewed?item.approval:item?.pendingProof;
  if(!item||item.requester!==row.requester||item.id!==id||item.side!==row.side||!reviewed&&item.state!=='accepted'||
     item.route!=='split'||!item.binding||!oid(item.base)||!oid(item.commit)||!item.lines||
     item.owners.length!==1||item.accepted.length!==1||item.accepted[0]!==item.owners[0].owner||
     !proof?.contacts?.[0]||proof.contacts.length!==1||item.expires!==row.expires||
     directPath(item.path)||pathsFor([item.path])[0]!==item.path||key(item.path)!==row.name)
    throw Error('Requires your live accepted split with one original owner and a tracked file binding.');
  if(db.sql('SELECT 1 FROM file_sections WHERE side=? AND name=? AND expires>? AND id<>?').get(row.side,row.name,at,id))
    throw Error('Another section is active on this file. Coordinate with the other requester.');
  return {...row,item};
}

function releasedRecord(db,who,id,at){
  const row=acceptedRecord(db,id,at,true),{item}=row;
  if(item.requester!==who)throw Error('Requires your live accepted split.');
  if(contacts(db,row.side,row.name,who,at).length)
    throw Error('A file owner is still registered. Keep the split and coordinate files review with that owner.');
  const own=db.sql('SELECT path,tag,seq,expires FROM file_claims WHERE side=? AND name=? AND owner=? AND expires>?')
    .get(row.side,row.name,who,at);
  if(own&&own.path!==item.path)throw Error('Registered path differs from the accepted path. Inspect files check first.');
  if(db.sql('SELECT 1 FROM section_patches WHERE section=? AND released=0').get(id))
    throw Error('An outstanding patch still depends on the original section.');
  const release=db.sql('SELECT * FROM section_releases WHERE section=?').get(id);
  // Only an earlier, successful readback can identify an unchanged, unused
  // proposal with a pre-existing delta. It cannot establish authorship.
  const readback=own?.seq&&item.state==='accepted'&&item.existing===false&&
    Number.isSafeInteger(item.pendingSince)&&own.seq<=item.pendingProof.acceptedThrough&&db.sql(`SELECT j.seq FROM source_receipts r JOIN jobs j USING(id)
      WHERE r.side=? AND r.path=? AND r.hash=? AND r.basis='readback'
      AND j.owner=? AND j.seq=? AND j.state='succeeded' AND j.finished<=?`)
    .get(item.side,item.path,item.version,who,own.seq,item.pendingSince)?.seq;
  return {item,wholeFileClaim:!!own,release,readback,identity:digest([row.body,own,release,readback])};
}

// A preapproved replacement binds positions before the edit. A fresh diff
// can pair a moved brace across the block or omit unchanged selected lines.
// Undo just those positions and reproduce the accepted plan from the Git
// object. No searching for similar text, and no new permission for --existing.
async function replayReplacement(roots,item,snapshot,applied){
  if(item.anchored||item.existing!==false)return;
  const {side,path:file,selection,approval}=item;
  const head=rows(snapshot.original),work=rows(snapshot.bytes);
  const selected=numbers(selection),mapping=[];
  if(!item.lines||selected.length!==item.mapping.length||applied.outside!==item.outside)
    throw Error('Unapproved worktree changes or a different line mapping. Inspect the entire file.');
  for(const [i,{line,baseLine,changed}] of item.mapping.entries()){
    if(line!==selected[i]||changed!==false||!Number.isSafeInteger(baseLine)||!head[baseLine-1]||!work[line-1])
      throw Error('Cannot reproduce the approved replacement mapping. Check the original selection.');
    const old=head[baseLine-1];
    mapping.push({line,baseLine:line,changed:content(old)!==content(work[line-1])});
    work[line-1]=content(old)+ending(work[line-1]);
  }
  const plan=await inspectLines(roots,[side,file,selection],async()=>({...snapshot,bytes:Buffer.from(work.join(''))}));
  const proof=approval?.replacement;
  const invalidProof=proof&&(plan.version!==proof.from||applied.version!==proof.to||
    proof.selection!==selection||proof.outside!==item.outside);
  if(plan.route!=='split'||plan.outside!==item.outside||plan.lines!==item.lines||
     plan.mapping.some((m,i)=>m.baseLine!==item.mapping[i].baseLine)||
     (!approval&&plan.version!==item.version)||invalidProof)
    throw Error('Cannot reproduce the accepted lines on the original file. Recheck the base and worktree.');
  const expected=applied.project(plan);
  if(approval&&(applied.version!==item.version||applied.lines!==approval.lines||expected!==item.expected))
    throw Error('Reviewed lines or projected Git object changed.');
  return {plan,mapping,expected};
}

// Once the complete owner-only blob has been proved, every replacement
// sits on its working row. Apply it forward and verify the entire result.
function projectRemainder(remaining,replay){
  if(replay)return remaining.project({...remaining,outside:replay.plan.outside,mapping:replay.mapping});
  if(remaining.route==='split')return remaining.project(remaining);
}

// Reproduce the owner's complete blob, both before editing and after applying
// exactly the accepted edits. No original registration or approval is revived.
async function releasedProjection(roots,item,read,confirmations,initial,readback){
  const {side,path:file,selection,base,mode,binding,meta}=item;
  if(!Object.hasOwn(roots,side))throw Error('Unknown project.');
  const root=roots[side],current=initial??await read(root,file);
  if(!oid(current.commit)||!oid(current.base)||current.mode!==mode||current.binding!==binding||current.meta!==meta)
    throw Error('File mode, repository or metadata changed after acceptance.');
  const original=current.base===base?current.original:await current.history(item);
  if(blob(original,base.length)!==base||blob(current.original,base.length)!==current.base)
    throw Error('Original or current Git file object mismatch.');
  const version=sha(current.bytes),applied=item.existing||version!==item.version;
  const chosen=applied&&item.anchored&&!item.existing?appliedSelection(item.mapping):selection;
  const args=[side,file,chosen,...(applied?['--existing']:[])];
  const snapshot={...current,original,base,commit:item.commit};
  const observed=await inspectLines(roots,args,async()=>snapshot);
  const replay=applied?await replayReplacement(roots,item,snapshot,observed):undefined;
  const prior=replay?.plan??observed;
  if(prior.route!=='split'||prior.outside!==item.outside||prior.mapping.length!==item.mapping.length||
     prior.mapping.some((m,i)=>m.baseLine!==item.mapping[i].baseLine||m.line!==item.mapping[i].line))
    throw Error('Unapproved worktree changes or a different line mapping. Inspect the entire file.');
  if(applied){
    const expected=replay?.expected??observed.project(item);
    if(item.existing&&expected!==item.pendingProof.expected)throw Error('Accepted projection changed.');
  }else if(prior.lines!==item.lines||prior.span!==item.span)throw Error('Original selection or anchor changed.');
  const objects=ownerObjects(original,current.bytes,applied?prior:{mapping:[]});
  const residual=blob(objects.remainder,base.length)!==current.base;
  if(residual&&(!readback||applied||item.anchored||current.base===base))
    throw Error('HEAD does not exactly match the owner-only file. Check overlaps, missing commits and unrelated edits.');
  const remaining=await inspectLines(roots,args,async()=>current);
  const expected=blob(objects.combined,base.length);
  if(applied?projectRemainder(remaining,replay)!==expected:remaining.route!=='split'||
     (residual?!remaining.changes?.length||remaining.omitted||remaining.mapping.some(m=>m.changed):expected!==current.base))
    throw Error('Remaining diff does not exactly match the accepted selection.');
  const confirm=async()=>{
    const fresh=await (current.refresh?current.refresh('independent'):read(root,file));
    if(fresh.commit!==current.commit||fresh.base!==current.base||fresh.mode!==mode||fresh.binding!==binding||
       fresh.meta!==meta||sha(fresh.bytes)!==version)throw Error('Git or working file changed during inspection.');
  };
  if(confirmations)confirmations.push(confirm);
  else await confirm();
  return {commit:current.commit,base:current.base,version,applied,expected,selection:remaining.selection,
    ...(residual?{priorReadback:readback,requiresDiffReview:true}:{}),
    mapping:replay?.mapping??remaining.mapping,changes:remaining.changes,omitted:remaining.omitted};
}

// Only the registered owner can return a finished, unmodified claim.
// Approval stays with the requester, who must independently verify and
// adopt. Git observations run outside the SQLite transaction.
async function handoffSections(db,roots,who,ids,read,now){
  if(!ids.length||ids.length>2||new Set(ids).size!==ids.length)
    throw Error('Use files handoff <accepted id> [matching second role id].');
  function source(id,at){
    const record=acceptedRecord(db,id,at),{item,name,body}=record;
    if(item.owners[0].owner!==who||item.requester===who||item.existing||!Object.hasOwn(roots,item.side))
      throw Error('Only the sole original owner may hand off a split accepted before editing.');
    const [owner]=renewedOwners(db,item,at,item.pendingProof.contacts);
    if(contacts(db,item.side,name,who,at).length||
       db.sql('SELECT path FROM file_claims WHERE side=? AND name=? AND owner=?').get(item.side,name,who)?.path!==item.path)
      throw Error('Another registration or a different path is present. Check files check first.');
    return {item,identity:digest([body,owner])};
  }
  const start=now(),records=ids.map(id=>source(id,start));
  const [{item:first},second]=records;
  if(second&&(first.side===second.item.side||['path','requester','tag'].some(k=>first[k]!==second.item[k])))
    throw Error('Paired handoff requires the same file, requester and task on two distinct roles.');
  // Complete both historical comparisons before sampling the two tips,
  // indices, files and sidecars again, even when one checkout is slow.
  const confirmations=[];
  const checked=await Promise.all(records.map(async({item})=>{
    const proof=await releasedProjection(roots,item,read,confirmations);
    if(proof.applied)throw Error('Requester changes already present. Keep the split for files review.');
    return proof;
  }));
  await Promise.all(confirmations.map(confirm=>confirm()));
  return db.transaction(()=>{
    const at=now();
    for(const {item,identity} of records)
      if(source(item.id,at).identity!==identity)throw Error('Registration or split changed during handoff. Check again.');
    const changed=records.map(({item:{id,side,path:file}},i)=>{
      const {commit,base}=checked[i];
      if(db.sql('DELETE FROM file_claims WHERE side=? AND name=? AND owner=?').run(side,key(file),who).changes!==1)
        throw Error('File registration changed during handoff.');
      db.sql('INSERT OR REPLACE INTO section_releases(section,observed,head,blob,staged) VALUES(?,?,?,?,?)')
        .run(id,at,commit,base,base);
      return {id,side,path:file,commit,base};
    });
    return {owner:who,requester:first.requester,changed,nextForRequester:['files','recheck',...ids]};
  });
}

// Reviewed edits bind the exact resulting bytes. Reproduce the original
// split and its owner-first objects, then re-read the independent index.
async function releasedReview(roots,item,current,read){
  const {side,path:file,version}=item;
  const {first,second,step,mapping}=await separateProjection(roots,item,current,read);
  if(step==='owner')throw Error('Original edits are not committed. Inspect the remaining diff before publishing.');
  const fresh=await (current.refresh?current.refresh('independent'):read(roots[side],file));
  if(fresh.commit!==current.commit||fresh.base!==current.base||fresh.mode!==item.mode||
     fresh.binding!==item.binding||fresh.meta!==item.meta||sha(fresh.bytes)!==version)
    throw Error('Git or working file changed during inspection.');
  return {commit:current.commit,base:current.base,version,applied:step!=='complete',expected:(second??first).to,
    selection:item.selection,mapping:mapping??item.mapping,step};
}

async function releasedClaim(db,roots,who,id,read,now,confirmation,detail,close=false){
  const {item,identity,wholeFileClaim,release,readback}=releasedRecord(db,who,id,now());
  const {side,path:file}=item;
  const confirm=()=>{
    const at=now();
    if(releasedRecord(db,who,id,at).identity!==identity)throw Error('Request or claim changed. Check files recheck again.');
    return at;
  };
  let proof;
  let recorded;
  try{
    const current=await read(roots[side],file);
    recorded=wholeFileClaim&&oid(release?.head)&&release.blob===current.base&&release.staged===current.base;
    if(close&&!recorded)throw Error('Automatic closure needs your sole claim and a matching release observation. Preview files recheck first.');
    if(recorded&&current.contains)await current.contains(release.head);
    proof=item.state==='reviewed'?await releasedReview(roots,item,current,read):
      await releasedProjection(roots,item,read,undefined,current,recorded?readback:undefined);
  }
  catch(error){
    if(wholeFileClaim&&detail){
      confirm(); // Do not suggest sole ownership after a concurrent handoff.
      detail.wholeFileClaim=true;
      detail.advice='Your whole-file claim left the split open. Compare HEAD, index, full diff, .meta and live claims. Resolve conflicts before any further write. No verified adoption.';
    }
    throw error;
  }
  const hash=digest([identity,proof]);
  const result={id,side,path:file,previous:item.selection,previousBase:item.base,...proof};
  if(close&&proof.requiresDiffReview){
    Object.assign(detail,{priorReadback:proof.priorReadback,changes:proof.changes,inspect:['files','recheck',id]});
    throw Error('Prior changes remain outside the unused selection. Inspect the entire diff before verified adoption.');
  }
  if(!close&&!confirmation){
    confirm();
    return {...result,state:item.state,...(recorded&&!proof.requiresDiffReview?{closeReleased:['files','recheck','--close-released',id]}:{}),
      adopt:['files','adopt',id,hash,'--verified'],
      ...(wholeFileClaim?{wholeFileClaim:true,beforeWrite:'adopt'}:{}),
      advice:proof.requiresDiffReview?
        'This unused selection is unchanged. Earlier readback does not identify the author of the remaining edits. Review all changed ranges against HEAD before files adopt.':
        wholeFileClaim?
        'You hold the whole file. Before writing, verify the full diff and metadata. Run the returned files adopt command to close the open split and keep your claim. No files review needed.':
        'Review the whole remaining diff and metadata first. Adoption closes only your request and registers this file. No write or staging permission.'};
  }
  if(!close&&hash!==confirmation)throw Error('Preview changed. Inspect files recheck again before adopting.');
  return db.transaction(()=>{
    const at=confirm();
    const baseline=proof.applied?{git:'changed',entries:[{path:file,xy:' M',blob:proof.base,staged:proof.base,
      working:proof.version,vsHead:proof.changes?{mode:'ranges',ranges:proof.changes,omitted:proof.omitted}:{mode:'unavailable'}}]}:
      {git:'clean',entries:[]};
    const expires=claimReleased(db,item,at,baseline);
    if(!db.sql('DELETE FROM file_sections WHERE id=? AND requester=?').run(id,who).changes)throw Error('Request no longer active.');
    return {...result,state:'claimed',owner:who,expires,closedSection:id,claimRetained:wholeFileClaim,fileWatch:['files','watch']};
  });
}

// A local notice asks the requester to inspect the original agreement.
// Only one notice can survive per request. Never persist Git output or paths.
function originalParticipant(db,item,who,at){
  const proof=item.approval??item.pendingProof;
  if(item.requester===who||item.route!=='split'||!['accepted','reviewed'].includes(item.state)||
     !item.binding||item.owners.length!==1||item.owners[0].owner!==who||
     item.accepted.length!==1||item.accepted[0]!==who||!proof?.contacts?.[0])return false;
  renewedOwners(db,item,at,proof.contacts,true);
  return true;
}

function requestInspection(db,item,who,saved,at,action,detail){
  db.transaction(()=>{
    const row=db.sql('SELECT body FROM file_sections WHERE id=? AND expires>?').get(item.id,at);
    if(row?.body!==saved.body||!originalParticipant(db,item,who,at))return;
    const stamp=sha(saved.body);
    db.sql(`INSERT INTO section_rechecks(section,side,name,owner,stamp,observed,action) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(section) DO UPDATE SET owner=excluded.owner,stamp=excluded.stamp,
        observed=excluded.observed,action=excluded.action
      WHERE stamp<>excluded.stamp OR action<>excluded.action`)
      .run(item.id,item.side,key(item.path),who,stamp,at,action);
    detail.requesterAction=['files',action,item.id];
    detail.requester=item.requester;
  });
}

export function requesterInspections(db,who,sides,now){
  if(!table(db,'section_rechecks'))return [];
  const notices=[];
  for(const row of db.sql(`SELECT s.body,r.stamp,r.action,r.observed,r.owner FROM section_rechecks r
    JOIN file_sections s ON s.id=r.section WHERE s.requester=? AND s.expires>? ORDER BY r.observed`).all(who,now)){
    if(sha(row.body)!==row.stamp)continue;
    const item=JSON.parse(row.body);
    if(!sides.includes(item.side)||directPath(item.path)||item.requester!==who)continue;
    try{if(!originalParticipant(db,item,row.owner,now))continue;}catch{continue;}
    notices.push({id:item.id,side:item.side,path:item.path,selection:item.selection,tag:item.tag,
      state:item.state,requestedBy:row.owner,pendingSince:row.observed,expires:item.expires,
      inspect:['files','check',item.side,item.path],requesterAction:['files',row.action,item.id]});
  }
  return notices;
}

async function recheckOne(db,roots,who,id,read,now,detail,close){
  const saved=db.sql('SELECT body FROM file_sections WHERE id=? AND expires>?').get(id,now());
  const item=saved&&JSON.parse(saved.body);
  const owner=item&&item.id===id&&originalParticipant(db,item,who,now());
  if(!item||item.id!==id||item.requester!==who&&!owner&&!(item.state==='pending'&&item.owners.some(o=>o.owner===who)))
    throw Error('Unknown, expired or foreign section.');
  if(directPath(item.path))return {id,...directEdit(roots,item.side,item.path),state:'not-required'};
  Object.assign(detail,{side:item.side,path:item.path,selection:item.selection});
  if(close||item.requester===who&&['accepted','reviewed'].includes(item.state)&&
     !contacts(db,item.side,key(item.path),who,now()).length)
    return releasedClaim(db,roots,who,id,read,now,undefined,detail,close);
  if(item.state==='pending')return recheckSelection(db,roots,item,saved,read,now);
  if(item.state==='accepted'){
    if(!owner)return recheckSelection(db,roots,item,saved,read,now);
    requestInspection(db,item,who,saved,now(),'review',detail);
    throw Error('Only the requester can complete the initial files review after writing the accepted section.');
  }
  const {side,path:file,approval}=item;
  if(item.state!=='reviewed'||item.route!=='split'||!item.expected||!approval?.commit||!approval.lines||
     !item.owners.every(c=>item.accepted.includes(c.owner)))throw Error('Requires a reviewed split with its original commit and line hashes.');
  if(!Object.hasOwn(roots,side)||pathsFor([file])[0]!==file)throw Error('Invalid section path.');
  const snapshot=await read(roots[side],file);
  // The original offsets refer to the old blob. Once the other participant
  // has committed, prove both objects before applying any line mapping.
  if(snapshot.base!==item.base){
    if(!item.binding)throw Error('Changed Git file without an original binding. Review and propose again.');
    try{return await recheckSeparate(db,roots,who,item,snapshot,read,now);}
    catch(error){
      if(owner)requestInspection(db,item,who,saved,now(),'recheck',detail);
      throw error;
    }
  }
  let current;
  try{
    current=await reviewedMapping(roots,item,snapshot);
  }catch(error){
    if(owner)requestInspection(db,item,who,saved,now(),'recheck',detail);
    throw error;
  }
  // Either participant must prove an intervening patch against a second
  // working-file and index read. Never accept a new ticket during that read.
  const live=contacts(db,side,key(file),item.requester,now());
  const moved=live.filter((contact,index)=>contact.seq!==item.owners[index]?.seq);
  const seq=moved.length===1?moved[0].seq:null;
  if(owner||seq!==null){
    const fresh=await (snapshot.refresh?snapshot.refresh(true):read(roots[side],file));
    checkBase(item,fresh);
    if(sha(fresh.bytes)!==current.version)throw Error('Working file changed during recheck. Inspect the diff again.');
  }
  return db.transaction(()=>{
    const at=now(),row=db.sql('SELECT body FROM file_sections WHERE id=? AND expires>?').get(id,at);
    if(row?.body!==saved.body)throw Error('The original request changed or expired during review.');
    const owners=renewedOwners(db,item,at,approval.contacts,true,{seq,version:current.version});
    const retagged=owners.some((c,i)=>c.tag!==item.owners[i].tag);
    const patchSeq=owners.find((c,i)=>c.seq!==item.owners[i].seq)?.seq;
    const previous=item.selection;
    Object.assign(item,current,{owners});
    db.sql('UPDATE file_sections SET body=? WHERE id=?').run(stringify(item),id);
    db.sql('DELETE FROM section_rechecks WHERE section=?').run(id);
    return {id,side,path:file,previous,selection:item.selection,expected:item.expected,expires:item.expires,
      ...(retagged?{retagged:true}:{}),...(patchSeq?{patchSeq}:{}),
      ...(owner?{next:'files separate '+id}:{})};
  });
}

// Identical projection for both participants. Only the working offsets and
// outside bytes may move. The original reviewed object remains authoritative.
async function reviewedMapping(roots,item,snapshot){
  const {side,path:file,approval}=item;
  let current;
  if(item.binding&&!item.anchored&&item.existing===false&&sha(snapshot.bytes)===item.version){
    checkBase(item,snapshot);
    const applied=await inspectLines(roots,[side,file,item.selection,'--existing'],async()=>snapshot);
    await replayReplacement(roots,item,snapshot,applied);
    current=item; // Preserve the accepted coordinates and pre-edit hashes.
  }else{
    current=await inspectLines(roots,[side,file,item.selection,'--existing'],async()=>snapshot,item.mapping);
    if(current.route!=='split'||!sameBase({...item,commit:approval.commit},current)||current.base!==item.base||current.mode!==item.mode||
       current.meta!==item.meta||current.lines!==approval.lines||current.anchored&&current.span!==item.span||
       current.project(current)!==item.expected)
      throw Error('HEAD, metadata, protected lines or projected Git object changed.');
  }
  return current;
}

async function recheckSections(db,roots,who,ids,read,now){
  const close=ids[0]==='--close-released';
  if(close)ids=ids.slice(1);
  if(!ids.length||ids.length>64||new Set(ids).size!==ids.length)throw Error('Use files recheck [--close-released] <1 to 64 distinct section ids>.');
  const checked=[],conflicts=[];
  let next=0;
  async function run(){
    while(next<ids.length){
      const id=ids[next++],detail={id};
      try{checked.push(await recheckOne(db,roots,who,id,read,now,detail,close));}
      catch(error){
        if(error.baseLine)detail.baseLine=error.baseLine;
        conflicts.push({...detail,reason:error.message.slice(0,256)});
      }
    }
  }
  await Promise.all([run(),run()]);
  return {checked,conflicts};
}

// The file owner may publish the exact remainder before the requester.
// Both participants keep their original agreement. No rewritten proposal,
// Git object or source text is stored by the queue.
function separateItem(db,who,id,at=Date.now(),preview=false){
  const record=db.sql('SELECT body FROM file_sections WHERE id=? AND expires>?').get(id,at);
  const item=record&&JSON.parse(record.body);
  if(!item||item.id!==id||item.state!=='reviewed'||item.route!=='split'||directPath(item.path)||
     !item.binding||!oid(item.commit)||!oid(item.base)||!oid(item.expected)||!item.approval?.lines||
     !item.owners.length||item.accepted.length!==item.owners.length||
     !item.owners.every(o=>item.accepted.includes(o.owner))||
     who!==item.requester&&!item.owners.some(o=>o.owner===who))
    throw Error('Requires a current reviewed split and approval by every original file owner.');
  if(!preview&&item.owners.length!==1)
    throw Error('Multiple original file owners. Only the requester may publish the approved object first. Check files separate '+id+' before staging. Do not use --separate.');
  renewedOwners(db,item,at,item.approval.contacts);
  const peers=db.sql('SELECT id,requester,body FROM file_sections WHERE side=? AND name=? AND expires>? AND id<>? ORDER BY rowid')
    .all(item.side,key(item.path),at,id);
  if(peers.length){
    // Only the original projected object is meaningful with several
    // requesters. Never issue a proof for an owner to stage the remainder.
    if(preview&&peers.every(row=>{
      const other=JSON.parse(row.body);
      return row.id===other.id&&row.requester===other.requester&&independentReviews(item,other);
    }))return {...item,requesterOnly:true,peers:digest(peers)};
    throw Error('Multiple live requests on this file. Check the independent reviewed sections before staging.');
  }
  return item;
}

// Project the working file with only the reviewed edits undone. Preserve
// the committed EOL convention. Never guess through a mixed conversion.
function ownerObjects(original,bytes,plan){
  const head=rows(original),working=rows(bytes);
  const eol=lines=>new Set(lines.map(ending).filter(Boolean));
  const endings=eol(head),bom=head[0]?.startsWith('\uFEFF');
  if(endings.size>1||eol(working).size>1||!head.length||!working.length||bom!==working[0].startsWith('\uFEFF'))
    throw Error('Separate publication requires consistent line endings and the original UTF-8 marker.');
  const join=lines=>Buffer.from((bom?'\uFEFF':'')+lines.join('').replace(/\r?\n/g,[...endings][0]??'\n'));
  if(bom){head[0]=head[0].slice(1);working[0]=working[0].slice(1);}
  const combined=join(working);
  for(const m of [...plan.mapping].reverse()){
    if(plan.anchored)working.splice(m.after,m.insert,...head.slice(m.baseAfter,m.baseAfter+m.remove));
    else working[m.line-1]=head[m.baseLine-1];
  }
  return {remainder:join(working),combined};
}

// A third party may already have published part of the original outside
// edits. Accept only a strict subset of complete, byte-identical hunks at
// their original offsets. Rebuild HEAD from the reviewed bytes, never by
// overlaying the proposed changes on an unrecognised Git blob.
function landedOutside(original,remainder,committed){
  const base=rows(original),owner=rows(remainder),head=rows(committed);
  const budget={cells:2_000_000,narrow:true};
  const all=lineChanges(base,owner,budget),part=lineChanges(base,head,budget);
  if(all.mode!=='ranges'||part.mode!=='ranges'||!part.ranges.length||
      part.ranges.length>=all.ranges.length)return;
  let cursor=0,i=0;
  const projected=[];
  for(const r of part.ranges){
    while(i<all.ranges.length&&all.ranges[i].oldStart<r.oldStart)i++;
    const full=all.ranges[i++];
    if(!full||full.oldStart!==r.oldStart||full.oldCount!==r.oldCount||full.newCount!==r.newCount)return;
    const start=full.oldStart-1,from=full.newStart-1;
    projected.push(base.slice(cursor,start).join(''),owner.slice(from,from+full.newCount).join(''));
    cursor=start+full.oldCount;
  }
  projected.push(base.slice(cursor).join(''));
  if(Buffer.from(projected.join('')).equals(committed))return part.ranges.length;
}

async function separateProjection(roots,item,current,read,locked){
  const {side,path:file,mode,base,selection}=item;
  if(!current.base||!oid(current.commit)||locked&&current.commit!==locked||current.mode!==mode||
     current.binding!==item.binding||current.meta!==item.meta||sha(current.bytes)!==item.version)
    throw Error('File, mode, sidecar or repository changed since review. Before staging use files recheck '+item.id+
      ' as the requester or sole original owner, then repeat files separate.');
  if(current.base!==base&&!current.history)throw Error('Missing original Git history. Inspect the changed base.');
  const original=current.base===base?current.original:await current.history(item);
  if(blob(original,base.length)!==base||blob(current.original,base.length)!==current.base)
    throw Error('Missing or mismatched original Git objects.');
  const project=async(original,base)=>inspectLines(roots,[side,file,selection,'--existing'],
    async()=>({...current,original,base}));
  const observed=await project(original,base);
  const replay=await replayReplacement(roots,item,{...current,original,base},observed);
  const before=replay?.plan??observed;
  const fields=before.anchored?['after','baseAfter','insert','remove','context']:['line','baseLine'];
  if(!replay&&(before.route!=='split'||before.lines!==item.approval.lines||before.project(before)!==item.expected||
     before.mapping.length!==item.mapping.length||before.mapping.some((m,i)=>fields.some(k=>m[k]!==item.mapping[i][k]))))
    throw Error('Cannot reproduce the reviewed selection on the original file.');
  const {remainder,combined}=ownerObjects(original,current.bytes,before);
  const middle=blob(remainder,base.length),last=blob(combined,base.length);
  // No one owns the combined remainder of multiple owners. Prove the
  // original requester-only target without granting an alternate order.
  if(!locked&&item.expected!==base&&(item.requesterOnly||item.owners.length>1||middle===base&&last===item.expected)){
    if(current.base!==base)throw Error('Original file changed. Recheck the remaining edits with all owners.');
    const fresh=await (current.refresh?current.refresh(true):read(roots[side],file));
    if(fresh.base!==base||fresh.mode!==mode||fresh.binding!==item.binding||fresh.meta!==item.meta||
       sha(fresh.bytes)!==item.version)throw Error('File or metadata changed during requester-first preview.');
    return {first:{owner:item.requester,from:base,to:item.expected},step:'requester-first'};
  }
  if(new Set([base,middle,last,item.expected]).size!==4)
    throw Error('No distinct pair of changes. Use the original reviewed publication order.');
  // A second forward projection must reproduce every final byte including
  // the approved insertions and deletions at their shifted working gaps.
  const after=await project(remainder,middle);
  if(projectRemainder(after,replay)!==last)
    throw Error('Cannot isolate the requester on the owner-only file.');
  const first={owner:item.owners[0].owner,from:base,to:middle},second={owner:item.requester,from:middle,to:last};
  let step=current.base===base?'owner':current.base===middle?'requester':current.base===last?'complete':null;
  let partial;
  if(!step){
    const landed=item.owners.length===1&&current.contains&&current.base!==item.expected&&
      landedOutside(original,remainder,current.original);
    if(!landed)throw Error('Current file is neither the approved base nor either projected object, nor an exact subset of reviewed outside hunks.');
    await current.contains(item.commit);
    // The two reviewed targets are unchanged. Only the first parent advances.
    first.from=current.base;
    partial={original:base,landed};
    step='owner';
  }
  if(step==='requester'||partial){
    // Reading history can be slow. Check the same live projection again,
    // outside SQLite. A reserved publication checks its own staged entries.
    const fresh=await (current.refresh?current.refresh(!locked):read(roots[side],file,locked));
    if(fresh.base!==current.base||partial&&fresh.commit!==current.commit||fresh.mode!==mode||fresh.binding!==item.binding||
       fresh.meta!==item.meta||sha(fresh.bytes)!==item.version)
      throw Error('Working file, metadata or Git base changed during inspection. Check the remainder again.');
  }
  return {first,second,step,partial,mapping:replay?.mapping??after.mapping};
}

// Retain the original approval. The alternate target is valid only with
// --separate, which repeats the same proof on the reserved commit.
async function recheckSeparate(db,roots,who,item,snapshot,read,now){
  const {id,side,path:file,selection,expires}=item;
  const agreement=digest(item);
  function confirm(at){
    if(digest(separateItem(db,who,id,at))!==agreement)throw Error('Section changed during inspection.');
  }
  confirm(now());
  const {first,second,step,mapping,partial}=await separateProjection(roots,item,snapshot,read);
  if(!partial&&who!==item.requester)
    throw Error('Git file object changed. The requester must check the remaining section before staging.');
  if(!partial&&step!=='requester')throw Error('Combined file already committed. Verify the publication before closing this request.');
  return db.transaction(()=>{
    const at=now();
    confirm(at);
    db.sql('DELETE FROM section_rechecks WHERE section=?').run(id);
    const owners=renewedOwners(db,item,at,item.approval.contacts);
    if(stringify(owners)!==stringify(item.owners))
      db.sql('UPDATE file_sections SET body=? WHERE id=?').run(stringify({...item,owners}),id);
    if(partial)return {id,side,path:file,selection,expires,step,partial,base:first.from,expected:first.to,
      originalExpected:item.expected,next:'files separate '+id,
      ...(who===first.owner?{publish:['--separate',id,'--reviewed-shared']}:{waitingFor:first.owner})};
    return {id,side,path:file,previous:selection,selection,expires,step,mapping,
      base:second.from,expected:second.to,originalExpected:item.expected,
      next:'files separate '+id,publish:['--separate',id,'--reviewed-shared'],
      advice:'Review the remaining diff against this base. Use the separate flags for both publish check and verify.'};
  });
}

export async function separateSection(db,roots,who,id,lock,read=observe){
  const inspect=()=>separateItem(db,who,id,Date.now(),!lock);
  const item=inspect(),{side,path:file,mode,selection}=item;
  const nested=!!lock?.submodule&&file.startsWith(lock.submodule+'/');
  const locked=lock?.base.find(b=>b.side===side&&b.nested===nested)?.head;
  if(lock&&!oid(locked))throw Error('Missing the reserved base for this section.');
  const current=await read(roots[side],file,locked);
  const {first,second,step,partial}=await separateProjection(roots,item,current,read,locked);
  if(digest(inspect())!==digest(item))throw Error('Section changed during inspection.');
  if(step==='requester-first'){
    if(lock||!sectionOwnersMatch(db,item,Date.now()))throw Error('Recheck the current registrations before staging.');
    return {id,side,path:file,selection,mode,commit:current.commit,step,first,
      after:item.owners.map(o=>o.owner),...(who===item.requester?{publish:['--reviewed-shared']}:{}),
      advice:'Only the requester stages first.to on first.from using the normal reviewed order. '+
        'Do not use --separate. After verification and closure, recheck all remaining edits with their owners.'};
  }
  const target=step==='owner'?first:step==='requester'?second:null;
  return {id,side,path:file,selection,mode,commit:current.commit,agreement:digest(item),first,second,step,...(partial?{partial}:{}),
    ...(target?.owner===who?{publish:['--separate',id,'--reviewed-shared']}:{})};
}

// Advisory only. Do not keep a database transaction open across Git work,
// persist references on an agreement, or turn a committed review into a retry.
export async function callerPreview(store,roots,who,id,{read=observe,scan=scanCallers,now=Date.now,review}={}){
  function sample(fn){
    return store?.snapshot?store.snapshot(fn):fn(store);
  }
  function lookup(db,at){
    return db&&sectionList(db,who,at).find(s=>s.id===id);
  }
  const item=review??sample(db=>lookup(db,now()));
  if(!item?.id||!hasCallerCheck(item)||!['accepted','reviewed'].includes(item.state))
    throw Error('Use files callers <accepted or reviewed C# split id> for a deletion or replacement. Check files recheck if owners changed.');
  const reference={id,side:item.side,path:item.path,sectionCommit:item.commit,base:item.base,expected:item.expected,
    advisory:true};
  let reason='Check the provider Git object, index and metadata with files recheck before staging.';
  try{
    const root=roots[item.side],snapshot=await read(root,item.path);
    checkBase(item,snapshot);
    const methods=selectedMethods(item,snapshot.original);
    if(!methods.length)return {...reference,status:'no-selected-static-method',
      advice:'No supported static method header in the selected HEAD lines. Check other consumers independently.'};
    reason='Caller scan incomplete. Inspect Git references, staged or unmerged callers and local edits before publishing.';
    const head=snapshot.commit,version=sha(snapshot.bytes);
    const report=await scan(root,item,head,methods);
    reason='Section, provider or HEAD changed. Recheck the section and repeat files callers before staging.';
    const fresh=await (snapshot.refresh?snapshot.refresh(true):read(root,item.path));
    checkBase(item,fresh);
    if(fresh.commit!==head||sha(fresh.bytes)!==version)throw Error();
    const result=sample(db=>{
      const at=now(),current=lookup(db,at);
      if(!current||current.state!==item.state||current.revision!==item.revision||
        current.version!==item.version||current.expected!==item.expected||current.base!==item.base||
        current.commit!==item.commit||stringify(current.mapping)!==stringify(item.mapping))throw Error();
      const linked=report.consumers.length?sectionList(db,who,at,report.consumers.map(c=>({side:item.side,path:c.path}))):[];
      for(const caller of report.consumers){
        caller.registrations=contacts(db,item.side,key(caller.path),'',at).map(({owner,tag})=>({owner,tag}));
        caller.sections=linked.filter(s=>s.id!==id&&key(s.path)===key(caller.path)).map(s=>({
          id:s.id,state:s.state,requester:s.requester,base:s.base,expected:s.expected,
          sameBase:!!s.base&&s.base===caller.headBlob,staged:!!s.expected&&s.expected===caller.indexBlob
        }));
      }
      return {...reference,status:'observed',head,worktreeChanged:version!==item.version,...report};
    });
    if(result?.id===id)return result;
  }catch{}
  return {...reference,status:'incomplete',reason};
}

// One convenience request, two independently bound proposals. Never copy
// an observation, Git binding or approval from the other checkout.
function pairDifferences(a,b){
  const differences=[];
  if(a.side===b.side)differences.push('same checkout role');
  for(const s of [a,b]){
    if(!s.binding)differences.push(s.side+' missing Git binding');
    if(s.route!=='split')differences.push(s.side+' '+s.route+' ('+s.reason+')');
  }
  const fields={path:'path',base:'Git blob',mode:'Git mode',version:'working source',selection:'selection',
    existing:'existing flag',lines:'selected lines or context',span:'anchor span'};
  for(const [field,label] of Object.entries(fields))if(a[field]!==b[field])differences.push(label);
  if(stringify(a.mapping)!==stringify(b.mapping))differences.push('line or anchor mapping');
  if(a.meta!==b.meta){
    const x=a.metaEol,y=b.metaEol;
    if(!x||!y||x.ending===y.ending||x.blob!==y.blob||x.lf!==y.lf)
      differences.push('working .meta ('+a.side+' '+(a.meta?.slice(0,12)??'missing')+', '+b.side+' '+(b.meta?.slice(0,12)??'missing')+')');
  }
  return differences;
}

const sameSelection=(a,b)=>!pairDifferences(a,b).length;

async function confirmPair(plans){
  const checkMeta=plans[0].meta!==plans[1].meta;
  await Promise.all(plans.map(async plan=>{
    try{await plan.confirm(checkMeta);}
    catch(error){throw Error(plan.side+': '+error.message);}
  }));
}

async function sectionPlans(roots,[scope,...args],read){
  const roles=Object.keys(roots);
  if(scope!=='both'||roles.length!==2)return [await inspectLines(roots,[scope,...args],read)];
  return Promise.all(roles.map(async side=>{
    try{return await inspectLines(roots,[side,...args],read);}
    catch(error){throw Error(side+': '+error.message);}
  }));
}

export async function sectionPreview(store,roots,who,args,read=observe,now=Date.now){
  const plans=await sectionPlans(roots,args,read);
  const sides=await Promise.all(plans.map(plan=>linePreview(store,who,plan,now)));
  if(sides.length===1)return sides[0];
  if(sides[0].route==='direct')return {route:'direct',sides};
  const count=db=>db&&table(db,'file_sections')?db.sql('SELECT COUNT(*) AS n FROM file_sections WHERE expires>?').get(now()).n:0;
  const differences=pairDifferences(...plans);
  if(differences.length)return {scope:'both',route:'blocked',canRequest:false,reason:'pair-mismatch',differences,sides};
  if(plans[0].meta!==plans[1].meta)await confirmPair(plans);
  const capacity=(store?.snapshot?store.snapshot(count):count(store))<=62;
  const canRequest=capacity&&sides.every(s=>s.canRequest);
  return {scope:'both',route:canRequest?'split':'blocked',canRequest,sides,...(!capacity?{reason:'request-limit'}:{})};
}

async function proposeSections(db,roots,who,plans,tag,splitOnly,now){
  const paired=plans.length===2;
  if(plans[0].route==='direct')return paired?{route:'direct',sides:plans}:plans[0];
  if(paired){
    const differences=pairDifferences(...plans);
    if(differences.length)throw Error('Paired sections need identical inputs. Check '+differences.join(', ')+'. Inspect files lines both before coordinating separate requests.');
  }
  const checks=await Promise.all(plans.map(async plan=>{
    const {side,path:file,selection,existing}=plan;
    if(splitOnly&&plan.route!=='split')
      throw Error('Cannot split this selection ('+plan.reason+') on '+side+'/'+file+' at working lines '+
        (plan.blockedLines?.join(',')??selection)+'. Check files lines before coordinating with the owner. No request created.');
    if(existing&&plan.route!=='split')throw Error('An existing split requires only one-for-one replacements on tracked lines.');
    const expected=plan.binding&&existing?plan.project(plan):undefined;
    const checkOthers=await checkOtherSections(db,who,plan,now);
    return {plan,expected,checkOthers};
  }));
  if(paired)await confirmPair(plans);
  return db.transaction(()=>{
    const at=now(),pair=paired?randomUUID():undefined;
    db.sql('DELETE FROM file_sections WHERE expires<=?').run(at);
    const sections=checks.map(({plan,expected,checkOthers})=>{
      const {side,path:file}=plan,name=key(file),owners=contacts(db,side,name,who,at);
      const block=requestBlock(db,who,plan,owners,at);
      if(block)throw Error((paired?side+': ':'')+block.message);
      const mappedSections=checkOthers(at);
      const expires=Math.min(at+86400000,...owners.map(c=>c.expires));
      const item={...plan,id:randomUUID(),requester:who,tag,owners,accepted:[],expires,pendingSince:at,state:'pending',
        ...(pair?{pair}:{})};
      if(plan.route==='split'&&plan.binding)item.pendingProof={contacts:registrationKeys(db,item,true),expected};
      db.sql('INSERT INTO file_sections(id,side,name,requester,expires,body) VALUES(?,?,?,?,?,?)')
        .run(item.id,side,name,who,expires,stringify(item));
      return {...lastFileClosure(db,who,at,plan),...display(item,who),mappedSections};
    });
    const ids=sections.map(s=>s.id),waitForDecision=['files','wait','--section',...ids];
    return paired?{scope:'both',pair,sections,recheck:['files','recheck',...ids],waitForDecision}:
      {...sections[0],waitForDecision};
  });
}

export async function sectionCommand(db,roots,who,[action,...args],{read=observe,now=Date.now,scan}={}){
  if(process.env.UNITY_QUEUE_TICKET||process.env.UNITY_QUEUE_PREPARING_TEST)
    throw Error('Coordinate file sections outside Editor jobs.');
  if(action==='separate'){
    if(args.length!==1)throw Error('Use files separate <reviewed section id>.');
    return separateSection(db,roots,who,args[0],undefined,read);
  }
  if(action==='ack')return acknowledgeSection(db,who,args,now);
  if(action==='handoff')return handoffSections(db,roots,who,args,read,now);
  if(action==='recheck')return recheckSections(db,roots,who,args,read,now);
  if(action==='adopt'){
    if(args.length!==3||!/^\w[\w-]*$/.test(args[0])||!/^[a-f0-9]{64}$/.test(args[1])||args[2]!=='--verified')
      throw Error('Use files adopt <accepted section id> <preview hash> --verified after files recheck.');
    return releasedClaim(db,roots,who,args[0],read,now,args[1]);
  }
  const splitOnly=action==='claim';
  if(action==='propose'||splitOnly){
    const existing=args.at(-1)==='--existing';
    if(existing)args.pop();
    if(splitOnly){
      const [role,option,task,lines,range,relative]=args;
      if(args.length!==6||option!=='--tag'||lines!=='--lines')
        throw Error('Use files claim <role> --tag <task> --lines <selection> <file> [--existing].');
      args=[role,relative,range,option,task];
    }
    const [side,file,selection,flag,tag]=args;
    if(args.length!==5||flag!=='--tag')throw Error('Use files propose <role> <file> <lines> --tag <short task>.');
    checkTaskTag(tag);
    const plans=await sectionPlans(roots,[side,file,selection,...(existing?['--existing']:[])],read);
    return proposeSections(db,roots,who,plans,tag,splitOnly,now);
  }
  const [id]=args;
  let reason;
  if(action==='close'&&args.length>1){
    if(args.length!==3||args[1]!=='--reason'||!shortNote(args[2]))
      throw Error('Use files close <section id> --reason "one short line" (up to 120 characters).');
    reason=args[2].trim();
  }else if(!['accept','review','close'].includes(action)||args.length!==1&&!(action==='accept'&&args.length===2))
    throw Error('Use files accept|review|close <section id>.');
  function lookup(id){
    const row=db.sql('SELECT body FROM file_sections WHERE id=? AND expires>?').get(id,now());
    if(!row){
      if(closedSections(db,who,now(),undefined,id).length)throw Error('Request closed. See files closed '+id+'.');
      throw Error('Unknown, closed or expired section request.');
    }
    const item=JSON.parse(row.body);
    const partner=item.owners.some(c=>c.owner===who);
    const permitted=action==='accept'?partner:action==='review'?item.requester===who:partner||item.requester===who;
    if(!permitted)
      throw Error('Only the named participant can perform this step.');
    return item;
  }
  if(action==='close')return db.transaction(()=>{
    const at=now(),request=releaseRequest(db,id,at),item=request??lookup(id);
    if(request&&item.owner!==who&&item.requester!==who)throw Error('Only a named participant may close this request.');
    const remove=request?'DELETE FROM claim_requests WHERE id=? AND expires>?':'DELETE FROM file_sections WHERE id=? AND expires>?';
    if(!db.sql(remove).run(id,at).changes)
      throw Error('Request expired before closure.');
    if(!reason)return {id,closed:true};
    db.sql('INSERT INTO section_closures(id,requester,closed_by,closed_at,side,path,tag,reason) VALUES(?,?,?,?,?,?,?,?)')
      .run(id,item.requester,who,at,item.side,item.path,item.tag,reason);
    db.sql(`DELETE FROM section_closures WHERE closed_at<=? OR rowid NOT IN
      (SELECT rowid FROM section_closures ORDER BY rowid DESC LIMIT 64)`).run(at-closureLifetime);
    return {id,closed:true,reason};
  });
  const checks=await Promise.all(args.map(id=>prepareDecision(db,roots,who,action,id,lookup,read,now)));
  if(checks.length===1&&checks[0].route==='direct')return checks[0];
  if(checks.length===2){
    const [a,b]=checks.map(c=>c.original);
    if(!a?.pair||a.pair!==b?.pair||a.tag!==b.tag||a.requester!==b.requester||!sameSelection(a,b))
      throw Error('Accept only the two matching proposals from one paired request. Inspect files pending.');
    await confirmPair(checks.map(c=>c.current));
    return db.transaction(()=>({scope:'both',pair:a.pair,sections:checks.map(c=>c.apply())}));
  }
  const {apply,provider}=checks[0];
  const result=db.transaction(apply);
  if(action==='review'&&result.callerPreview){
    const observed=provider.refresh?async()=>provider:read;
    result.consumerReview=await callerPreview(db,roots,who,id,{read:observed,scan,now,review:result});
  }
  return result;
}

async function prepareDecision(db,roots,who,action,id,lookup,read,now){
  const original=lookup(id);
  if(action==='review'&&original.state==='accepted'&&original.route==='split'){
    const at=now(),name=key(original.path);
    if(!contacts(db,original.side,name,who,at).length){
      const own=db.sql('SELECT path FROM file_claims WHERE side=? AND name=? AND owner=? AND expires>?')
        .get(original.side,name,who,at);
      if(own?.path===original.path)throw Error('You hold the whole file but the split is open. Before writing, use files recheck '+id+
        ' and verify the complete diff and metadata. Only on success use the returned files adopt command to close the split and keep your claim.');
      throw Error('No other active file registration. Check files recheck '+id+' for the current Git object before adopting.');
    }
  }
  const {side,path:file,selection}=original;
  if(directPath(file))return {id,...directEdit(roots,side,file),state:'not-required'};
  const applied=original.anchored&&action==='review'&&!original.existing;
  let provider;
  const current=await inspectLines(roots,[side,file,applied?appliedSelection(original.mapping):selection,
    ...(applied||original.existing?['--existing']:[])],async(root,path)=>{
      const observed=await read(root,path);
      provider=observed;
      checkBase(original,observed);
      if(action==='accept'){
        if(sha(observed.bytes)!==original.version)throw Error('Working file changed since proposal. '+
          (original.pendingProof?'Check the remapped selection with files recheck '+id+' before accepting.':'Review and propose again.'));
      }
      return observed;
    });
  const checkOthers=action==='accept'?await checkOtherSections(db,who,current,now,id):null;
  function apply(){
    const item=lookup(id);
    if(item.requester!==original.requester||item.selection!==original.selection||item.version!==original.version||
       item.revision!==original.revision)
      throw Error('Section identity changed during inspection.');
    if(stringify(contacts(db,side,key(file),item.requester,now()))!==stringify(item.owners)||
       item.pendingProof&&stringify(registrationKeys(db,item,false))!==stringify(item.pendingProof.contacts))
      throw Error('File owners changed. '+(item.pendingProof&&item.state==='pending'?
        'Check registration continuity with files recheck '+id+'.':'Review and propose again.'));
    if(action==='accept'){
      if(item.state!=='pending'||item.accepted.includes(who))throw Error('Already answered.');
      checkOthers(now());
      checkBase(item,current);
      if(current.version!==item.version||current.route!==item.route||item.anchored&&current.lines!==item.lines)
        throw Error('Selected file section changed since proposal. Review and propose again.');
      if(item.binding)item.commit=current.commit;
      item.accepted.push(who);
      if(item.accepted.length===item.owners.length){
        item.state=item.route==='split'?'accepted':'assigned';
        if(item.state==='accepted'&&item.pendingProof&&!item.existing&&/\.cs$/i.test(file))
          item.pendingProof.acceptedThrough=db.sql('SELECT coalesce(max(seq),0) AS seq FROM jobs').get().seq;
      }
    }else{
      if(item.route!=='split'||item.state!=='accepted'||!current.project)
        throw Error('Review only an accepted split on the original tracked file.');
      item.expected=current.project(item);
      // Future rechecks refer to the resulting working gaps, including
      // the cumulative shift at each anchor, and the approved HEAD gaps.
      if(item.anchored)Object.assign(item,current);
      else item.version=current.version;
      if(item.commit&&sameBase(item,current)){
        item.commit=current.commit;
        item.approval={commit:current.commit,lines:current.lines,contacts:registrationKeys(db,item,true)};
        // project() proved unchanged outside bytes and the HEAD mapping.
        // Anchored review moves item to the post-edit coordinates. Use the
        // original proposal for the approval time, offsets and pre-image.
        if(Number.isSafeInteger(original.pendingProof?.acceptedThrough)&&!original.existing&&original.binding&&
           original.outside===current.outside&&original.version!==current.version){
          const proof={acceptedThrough:original.pendingProof.acceptedThrough,reviewedAt:now(),
            from:original.version,to:current.version,selection:original.selection,outside:original.outside};
          const prior=original.pendingProof.originalScope;
          if(prior&&prior.signature===approvalScope(original))
            proof.remapped={acceptedThrough:prior.acceptedThrough,selection:prior.selection,version:original.version};
          if(applied){
            const ranges=original.mapping.map(({after,remove,insert},i)=>({
              oldStart:after+1,oldCount:remove,newStart:current.mapping[i].after+1,newCount:insert
            }));
            item.approval.anchoredChange={...proof,appliedSelection:current.selection,ranges};
          }else if(original.mapping.every(m=>m.baseLine&&!m.changed))item.approval.replacement=proof;
        }
      }
      delete item.pendingProof;
      item.state='reviewed';
    }
    db.sql('UPDATE file_sections SET body=? WHERE id=?').run(stringify(item),id);
    return display(item,who);
  }
  return {apply,original,current,provider};
}

// Bind only a proposer's opt-in split to its exact projected Git object.
// The original author's untracked file and sidecar stay with that author.
export async function publicationBindings(db,who,roots,lock,repos,verified,read=contextAt){
  const files=repos.flatMap(r=>(verified?r.committed??[]:r.staged).map(entry=>({side:r.side,
    relative:r.nested?lock.submodule+'/'+entry.path:entry.path,
    commit:lock.base.find(b=>b.side===r.side&&b.nested===r.nested)?.head})));
  const plans=sectionList(db,who,Date.now(),files).filter(p=>p.mine&&p.binding&&p.state==='reviewed');
  const observed=new Map();
  let next=0;
  async function worker(){
    while(next<plans.length){
      const item=plans[next++];
      const file=files.find(f=>f.side===item.side&&f.relative===item.path);
      if(!file||file.commit===item.commit)continue;
      try{
        const root=roots[item.side],source=path.join(root,item.path);
        const binding=await read(root,item.path,file.commit);
        const meta=readFile(source+'.meta',true);
        if(binding===item.binding&&sha(readFile(source))===item.version&&
           (meta===null?null:sha(meta))===item.meta)
          observed.set(item.id,{commit:file.commit,binding,version:item.version});
      }catch{/* The original approval cannot follow an unconfirmed base. */}
    }
  }
  await Promise.all([worker(),worker()]);
  return observed;
}

export function publicationSections(db,who,files,conflicts,observed,separate=[]){
  const plans=sectionList(db,who,Date.now(),files);
  for(const proof of separate){
    const {side,path,mode,commit,id:section}=proof;
    const target=proof.step==='owner'?proof.first:proof.step==='requester'?proof.second:null;
    const affected=files.filter(f=>f.side===side&&key(f.relative)===key(path));
    const [file]=affected,entry=file?.entry;
    if(!target||target.owner!==who||digest(separateItem(db,who,section))!==proof.agreement||
       !plans.some(p=>p.id===section)||affected.length!==1||file.relative!==path||file.commit!==commit||
       entry.kind!=='M'||entry.fromMode!==mode||entry.mode!==mode||entry.from!==target.from||entry.to!==target.to)
      conflicts.push({side,path,section,reason:'separate-section-mismatch',step:proof.step});
  }
  for(const plan of plans){
    if(separate.some(p=>p.id===plan.id))continue;
    for(const file of files)if(plan.side===file.side&&key(file.relative)===key(plan.path)){
      if(!plan.mine){
        // A reviewed independent split can publish its own exact object
        // first. A whole-file commit would also pick up the new lines.
        if((plan.anchored&&plan.state!=='pending'||plan.route==='split'&&plan.expected)&&
           !plans.some(p=>p.mine&&p.route==='split'&&p.state==='reviewed'&&p.side===plan.side&&key(p.path)===key(plan.path)))
          conflicts.push({side:file.side,path:file.relative,section:plan.id,
            reason:plan.anchored?'pending-anchored-split':'pending-reviewed-split',
            preview:plan.state==='reviewed'?['files','separate',plan.id]:undefined});
        continue;
      }
      const entry=file.entry,checked=observed?.get(plan.id);
      const bound=checked&&checked.commit===file.commit&&checked.binding===plan.binding&&checked.version===plan.version;
      const reason=plan.route==='owner'?'handoff-to-file-owner':plan.state!=='reviewed'?'review-file-section':
        (plan.anchored||plan.binding)&&plan.commit!==file.commit&&!bound?'section-head-changed':
        file.relative!==plan.path||entry.kind!=='M'||entry.from!==plan.base||entry.to!==plan.expected||
        entry.mode!==plan.mode||entry.fromMode!==plan.mode?'section-blob-mismatch':null;
      if(reason)conflicts.push({side:file.side,path:file.relative,section:plan.id,reason,
        ...(plan.state==='recheck-owners'?{beforeStaging:['files','recheck',plan.id],
          advice:'Inspect releasedSections before staging. A sole requester can use closeReleased after a matching handoff.'}:{})});
    }
  }
  return plans;
}
