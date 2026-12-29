// A follow-up may adopt new inputs only on explicitly compiled Editors.
// This is a read-only inventory. No source bodies or absolute paths are stored.
import fs from 'node:fs';
import {isUtf8} from 'node:buffer';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {importKind,ordinarySource} from './import-files.mjs';

export async function readManifest(stream,target='--follow-latest'){
  if(stream.isTTY)throw Error('Pipe a JSON array of paths into '+target+'.');
  let length=0;
  const chunks=[];
  for await(const chunk of stream){
    if((length+=chunk.length)>256*1024)throw Error('Path manifest exceeds 256 KiB.');
    chunks.push(chunk);
  }
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}
  catch{throw Error('Expected a UTF-8 JSON array of paths.');}
}

function checkPath(relative,hashOnly=false,publication=false){
  const invalid='Expected an Assets-relative source, or a supported hashOnly asset or metadata file.';
  const extension=hashOnly?/\.(asset|mat|shader|hlsl|cginc|compute|shadergraph|shadersubgraph|shadervariants|meta)$/i:
    /\.(asmdef|asmref|rsp)$/i;
  if(typeof relative!=='string'||relative.length>512||!relative.isWellFormed()||!relative.startsWith('Assets/')||
     /\.meta\.meta$/i.test(relative)||
     relative.split('/').some(p=>!p||/^[. ]|[. ~]$|[\\:*?"<>|\x00-\x1f]/.test(p)||
       /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p)))
    throw Error(invalid);
  if(!hashOnly&&/\.meta$/i.test(relative))
    throw Error('A standalone .meta entry needs "hashOnly":true with "absent":true for a deleted file or "sha256" for a present file. '+
      'An ordinary source entry already tracks the current state of its .meta.');
  if(extension.test(relative)||!hashOnly&&ordinarySource(relative))return;
  // Only a checked publication may supply an import as a primary input.
  // A user-provided supplementary hash never grants a new Editor scope.
  const kind=importKind(relative);
  if(!(kind&&(hashOnly||publication&&kind!=='art')))throw Error(invalid);
}

const inventoryBytes=256*1024;
const maxRows=Math.floor(inventoryBytes/47); // 44 base64 characters + JSON framing per SHA-256
const digest=bytes=>bytes===null?null:createHash('sha256').update(bytes).digest('hex');

// Optional diagnostics only. Hash exactly the bytes used for the whole-file
// verdict, including a UTF-8 BOM, each LF/CRLF and a missing final newline.
function lineHashes(bytes,budget){
  if(bytes===null)return [];
  if(!isUtf8(bytes)||bytes.includes(0))throw Error('reviewLines requires UTF-8 text.');
  const rows=[];
  for(let at=0;at<bytes.length;){
    if(++budget.rows>maxRows)throw Error('reviewLines exceeds the 256 KiB diagnostic budget. Select fewer files.');
    const lf=bytes.indexOf(10,at),end=lf<0?bytes.length:lf+1;
    const row=bytes.subarray(at,end);
    const cr=row.indexOf(13);
    if(cr>=0&&cr!==lf-at-1)throw Error('reviewLines requires LF or CRLF endings.');
    rows.push(createHash('sha256').update(row).digest('base64'));
    at=end;
  }
  return rows;
}

// A sparse diff only needs a band around both endpoint diagonals.
// Any path leaving [lo,hi] uses at least hi-lo+2 insertions/deletions.
// Accept only scores proving that *all* optimal paths fit, including ties.
// Sentinel columns keep the full matrix's down/right reconstruction order.
function narrowAlignment(before,after,start,n,m,budget){
  for(let extra=4;;extra*=2){
    const lo=Math.min(0,m-n)-extra,hi=Math.max(0,m-n)+extra;
    const width=hi-lo+2,cells=(n-start+1)*(width+1);
    if(cells>budget.cells)return;
    budget.cells-=cells;
    const lengths=new Int32Array(cells).fill(-1);
    const offset=(i,j)=>(i-start)*width+j-start+1-lo;
    for(let i=n;i>=start;i--){
      const first=Math.max(start,i+lo);
      for(let j=Math.min(m,i+hi);j>=first;j--){
        const k=offset(i,j);
        lengths[k]=i===n||j===m?0:before[i]===after[j]?1+lengths[k+width+1]:
          Math.max(lengths[k+width],lengths[k+1]);
      }
    }
    if(n+m-2*start-2*lengths[offset(start,start)]<=hi-lo)return {width,lengths,offset};
  }
}

// Trim equal edges, then align unchanged lines by longest common subsequence.
// Bound work across the entire check. Large rewrites get an explicitly
// enclosing interval, never a claim that every line inside it changed.
export function lineChanges(before,after,budget){
  let start=0,n=before.length,m=after.length;
  while(start<n&&start<m&&before[start]===after[start])start++;
  while(n>start&&m>start&&before[n-1]===after[m-1]){n--;m--;}
  const range=(i,j,x,y)=>({oldStart:i+1,oldCount:x-i,newStart:j+1,newCount:y-j});
  const outer=mode=>({mode,ranges:[range(start,start,n,m)]});
  if(n===start||m===start)return n===m?{mode:'unavailable'}:outer('ranges');
  let width=m-start+1,lengths,offset;
  const cells=(n-start+1)*width;
  if(cells>budget.cells){
    const band=budget.narrow&&narrowAlignment(before,after,start,n,m,budget);
    if(!band)return outer('enclosing');
    ({width,lengths,offset}=band);
  }else{
    budget.cells-=cells;
    lengths=new Uint16Array(cells);
    offset=(i,j)=>(i-start)*width+j-start;
    for(let i=n-1;i>=start;i--)for(let j=m-1;j>=start;j--){
      const k=offset(i,j);
      lengths[k]=before[i]===after[j]?1+lengths[k+width+1]:Math.max(lengths[k+width],lengths[k+1]);
    }
  }
  const ranges=[];
  for(let i=start,j=start;i<n||j<m;){
    if(i<n&&j<m&&before[i]===after[j]){i++;j++;continue;}
    const a=i,b=j;
    while((i<n||j<m)&&(i===n||j===m||before[i]!==after[j])){
      const k=offset(i,j);
      if(j===m||i<n&&lengths[k+width]>=lengths[k+1])i++;
      else j++;
    }
    ranges.push(range(a,b,i,j));
  }
  return {mode:'ranges',ranges};
}

function readInput(root,relative,budget){
  let file=root,stat;
  for(const part of relative.split('/')){
    file=path.join(file,part);
    stat=fs.lstatSync(file,{throwIfNoEntry:false});
    if(!stat)return null;
    if(stat.isSymbolicLink())throw Error('Linked verification input.');
  }
  if(!stat.isFile()||stat.nlink!==1||stat.size>8*1024*1024||fs.realpathSync.native(file)!==file)
    throw Error('Expected a canonical single-link file of at most 8 MiB.');
  if(budget.limit&&budget.bytes+stat.size>budget.limit)throw Error('Display read budget exhausted.');
  if((budget.bytes+=stat.size)>128*1024*1024)throw Error('Protected inputs exceed 128 MiB.');
  return fs.readFileSync(file);
}

// One optional display pass. Share reads across waiting tests, never across
// commands or with admission. Return no bytes, line inventories or digests.
export function protectedWorktree(roots){
  const budget={bytes:0,limit:16*1024*1024},seen=new Map();
  function compare(side,file,expected){
    const name=side+'\0'+file;
    if(!seen.has(name)){
      if(seen.size>=128||!Object.hasOwn(roots,side))return;
      try{seen.set(name,digest(readInput(roots[side],file,budget)));}
      catch{seen.set(name,undefined);}
    }
    const current=seen.get(name);
    if(current!==undefined)return current===expected;
  }
  return ({side,path,hash,meta,hashOnly=false})=>{
    try{checkPath(path,hashOnly,true);}catch{return 'unverified';}
    const file=compare(side,path,hash);
    const metadata=hashOnly||compare(side,path+'.meta',meta);
    if(file===false||metadata===false)return 'changed';
    return file&&metadata?'same':'unverified';
  };
}

export function captureManifest(roots,masks,scope,build,items,stamp){
  if(!Array.isArray(items)||!items.length||items.length>2048)throw Error('Register 1 to 2048 protected paths within the 256 KiB limit.');
  const files=[],seen=new Set(),versions={},budget={bytes:0,rows:0};
  let mask=0;
  for(const item of items){
    const {side,path:relative,sha256,absent=false,reviewLines=false,hashOnly=false,reviewChanges=false}=item??{};
    if(typeof side!=='string'||!Object.hasOwn(roots,side)||!(scope&masks[side])||typeof absent!=='boolean'||
       typeof reviewLines!=='boolean'||typeof hashOnly!=='boolean'||reviewLines&&(absent||hashOnly)||
       typeof reviewChanges!=='boolean'||reviewChanges&&(absent||hashOnly||!/(?:\.cs)$/i.test(relative)||!(build&masks[side]))||
       hashOnly&&!absent&&sha256===undefined||
       Object.keys(item).some(k=>!['side','path','sha256','absent','reviewLines','hashOnly','reviewChanges'].includes(k))||
       sha256!==undefined&&(absent||typeof sha256!=='string'||!/^[0-9a-f]{64}$/i.test(sha256)))
      throw Error('Expected side and path in the finishing scope. A hashOnly item needs sha256 or absent and cannot use reviewLines. reviewChanges requires an existing .cs file on a side to compile.');
    checkPath(relative,hashOnly);
    const key=side+'\0'+relative.toLowerCase();
    if(seen.has(key))throw Error('Duplicate protected path '+relative);
    seen.add(key);
    const bytes=readInput(roots[side],relative,budget),hash=digest(bytes);
    if((hash===null)!==absent||sha256!==undefined&&sha256.toLowerCase()!==hash)
      throw Error('Protected input did not match at submission: '+side+'/'+relative);
    // An exact leaf adds a veto only. It never allows a new scope to
    // adopt later input, or makes a standalone sidecar a source file.
    const entry={side,path:relative,hash};
    if(hashOnly)entry.hashOnly=true;
    else entry.meta=digest(readInput(roots[side],relative+'.meta',budget));
    if(reviewLines||reviewChanges)entry.rows=lineHashes(bytes,budget);
    if(reviewChanges)entry.reviewChanges=true;
    files.push(entry);
    if(!hashOnly)mask|=masks[side];
  }
  if(!(mask&build))throw Error('Protect at least one source on an Editor that this verification will compile.');
  for(const side of Object.keys(roots))if(mask&masks[side])versions[side]=stamp(side);
  const guard={files,versions,mask:mask&build};
  if(Buffer.byteLength(JSON.stringify(guard))>inventoryBytes)throw Error('Protected inventory exceeds 256 KiB.');
  return guard;
}

// Missing does not prove a file is new, or that Unity wrote its sidecar.
// Keep the null hash strict and make the risk visible before the first import.
export function missingSourceMetadata(guard){
  const items=guard?.files.filter(f=>f.hash&&f.meta===null&&!f.hashOnly&&/\.cs$/i.test(f.path));
  if(items?.length)return {count:items.length,examples:items.slice(0,8).map(f=>f.side+'/'+f.path+'.meta'),
    warning:'Missing .cs metadata at submission. Check inputReview after import. Only the owner can confirm a first GUID on a recompiled side. Other metadata changes invalidate the test.'};
}

export function initialGuid(bytes){
  if(bytes.length>64)return;
  const match=/^fileFormatVersion: 2(\r?\n)guid: ([a-f0-9]{32})(?:\1)?$/.exec(bytes.toString('latin1'));
  if(match&&match[2]!=='0'.repeat(32))return match[2];
}

// The patch publisher already verified each complete file against the
// exact emitted bytes. Read only its sidecar here, outside the transaction.
// Missing proof disables dependent verification, never a completed write.
export function publicationGuard(roots,masks,scope,published){
  const files=[],budget={bytes:0};
  let mask=0;
  try{
    for(const {side,relative,published:hash,base,metadata} of published){
      checkPath(relative,false,true);
      if(!Object.hasOwn(roots,side)||!/^[a-f0-9]{64}$/.test(hash))return;
      mask|=masks[side];
      const meta=digest(readInput(roots[side],relative+'.meta',budget));
      if(importKind(relative)&&(!metadata||meta!==metadata))return;
      files.push({side,path:relative,hash,meta,
        ...(/\.cs$/i.test(relative)&&/^[a-f0-9]{64}$/.test(base)?{before:base}:{})});
    }
  }catch{return;}
  if(mask===scope&&files.length===published.length&&files.length<=128)return {mask,files};
}

// One bounded pass. Even when the source changed or could not be read,
// its metadata and all other protected inputs still need their own verdict.
export function manifestIssue(roots,masks,scope,guard,changes=[],updates){
  if(!guard)return '';
  const budget={bytes:0,rows:0,cells:4*1024*1024};
  for(const [index,{side,path:relative,hash,meta,rows,hashOnly=false}] of guard.files.entries()){
    if(Object.hasOwn(roots,side)&&!(scope&masks[side]))continue;
    let valid=Object.hasOwn(roots,side);
    try{checkPath(relative,hashOnly,true);}catch{valid=false;}
    for(const metadata of hashOnly?[false]:[false,true]){
      const expected=metadata?meta:hash;
      let change='unverified',bytes;
      if(valid)try{
        bytes=readInput(roots[side],relative+(metadata?'.meta':''),budget);
        const actual=digest(bytes);
        if(actual===expected)continue;
        change=actual===null?'removed':expected===null?'added':'modified';
      }catch{/* Preserve the failure without exposing local paths or contents. */}
      const item={index,side,metadata,change};
      if(updates&&metadata&&change==='added'&&meta===null&&hash&&/\.cs$/i.test(relative)&&
         (guard.mask&masks[side])&&guard.versions?.[side]){
        const guid=initialGuid(bytes);
        if(guid)updates.set(index,{guid,meta:digest(bytes)});
      }
      // A reviewed replacement may supply a two-hash proof instead of
      // persisting a line inventory for every large shared C# file.
      if(updates&&!metadata&&!rows&&!hashOnly&&change==='modified'&&/\.cs$/i.test(relative))
        updates.set(index,{...guard.files[index],hash:digest(bytes)});
      if(!metadata&&rows){
        try{
          const after=change==='unverified'?null:lineHashes(bytes,budget);
          item.lines=after?lineChanges(rows,after,budget):{mode:'unavailable'};
          if(updates&&guard.files[index].reviewChanges&&change==='modified'&&item.lines.mode==='ranges'&&
              (guard.mask&masks[side])&&/\.cs$/i.test(relative)&&!hashOnly)
            updates.set(index,{...guard.files[index],hash:digest(bytes),rows:after});
        }catch{item.lines={mode:'unavailable'};}
      }
      changes.push(item);
    }
  }
  if(!changes.length)return '';
  const {index,side,metadata,change}=changes[0];
  const label=change==='unverified'?'Cannot confirm protected input':
    metadata?'Protected metadata changed':'Protected input changed';
  return label+': '+side+'/'+guard.files[index].path+(metadata?'.meta':'')+
    (changes.length>1?' (+'+(changes.length-1)+' more, see protectedChanges)':'');
}

// New GUIDs require a separate owner review with every source unchanged.
// Never mix that review with source edits, existing metadata or exact sides.
// Derive the replacement and its review evidence from the very same reads.
export function inputProposal(id,guard,changes,updates,reviewed){
  if(!updates?.size||updates.size!==changes.length||changes.length>32)return;
  const next={...guard,files:guard.files.slice()},files=[];
  for(const {index,metadata,change,lines} of changes){
    const old=guard.files[index],fresh=updates.get(index);
    if(metadata){
      if(change!=='added'||old.meta!==null||!fresh?.guid||changes.some(c=>!c.metadata))return;
      files.push({side:old.side,path:old.path+'.meta',from:null,to:fresh.meta,guid:fresh.guid,sourceSha256:old.hash});
      next.files[index]={...old,meta:fresh.meta};
      continue;
    }
    if(change!=='modified'||!fresh)return;
    const file={side:old.side,path:old.path,from:old.hash,to:fresh.hash};
    if(old.reviewChanges&&lines?.mode==='ranges')file.ranges=lines.ranges;
    else{
      const section=!old.rows&&reviewed?.(old,fresh.hash);
      if(!section)return;
      file.section=section;
    }
    next.files[index]=fresh;
    files.push(file);
  }
  const serialized=JSON.stringify(next);
  if(Buffer.byteLength(serialized)>inventoryBytes||Buffer.byteLength(JSON.stringify(files))>32768)return;
  return {files,next,digest:digest(JSON.stringify([id,guard,files]))};
}
