// Only the proposed replacements travel through the worker's private stdin.
// No checkout copy, pending source file, executable patch or body in SQLite.
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';

const maxRequest=1024*1024,maxFile=4*maxRequest,maxBatch=16*maxRequest;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');

export async function readPatch(input){
  if(input.isTTY)throw Error('Pipe an array of source replacements to submit patch.');
  const chunks=[];
  let size=0;
  for await(const chunk of input){
    if((size+=chunk.length)>maxRequest)throw Error('Source patch exceeds 1 MiB.');
    chunks.push(chunk);
  }
  const bytes=Buffer.concat(chunks);
  if(!Buffer.from(bytes.toString()).equals(bytes))throw Error('Expected a UTF-8 source patch.');
  return bytes;
}

function readSource(root,relative,budget){
  const parts=relative.split('/');
  if(parts[0]!=='Assets'||parts.length>64||parts.some(p=>!p||/^[. ]|[. ~]$|[\\:*?"<>|\x00-\x1f]/.test(p))||
    !/\.(cs|shader|hlsl|cginc|compute)$/i.test(relative))throw Error('Expected an existing source under Assets/.');
  let file=root,stat;
  for(const part of parts){
    file=path.join(file,part);
    stat=fs.lstatSync(file);
    if(stat.isSymbolicLink())throw Error('Linked source path.');
  }
  if(!stat.isFile()||stat.nlink!==1||stat.size>maxFile||fs.realpathSync.native(file)!==file)
    throw Error('Expected a canonical single-link source of at most 4 MiB.');
  if(budget&&(budget.remaining-=stat.size)<0)throw Error('Source read budget exceeded.');
  const bytes=fs.readFileSync(file),text=bytes.toString();
  if(text.includes('\0')||!Buffer.from(text).equals(bytes))throw Error('Expected UTF-8 source.');
  return {file,text,mode:stat.mode,base:hash(bytes),size:bytes.length};
}

export function sourceDigest(root,relative,budget){
  return readSource(root,relative,budget).base;
}

// Translate a length in the LF search view to a boundary in the original
// string. An LF that represents CRLF starts at the CR and consumes both.
function advance(text,start,length){
  let end=start+length;
  for(let i=text.indexOf('\r\n',start);i>=0&&i<end;i=text.indexOf('\r\n',i+2))end++;
  return end;
}

function replaceContext(text,find,replace,relative){
  // Literal single-line searches need no copy of the source. Never prefer
  // an exact match if a second (even overlapping) match differs only by EOL.
  const folded=/[\r\n]/.test(find)&&text.includes('\r\n');
  const source=folded?text.replace(/\r\n/g,'\n'):text;
  const match=find.replaceAll('\r\n','\n'),at=source.indexOf(match);
  if(at<0||source.indexOf(match,at+1)>=0)throw Error('Source context missing or ambiguous in '+relative);
  const value=replace.replaceAll('\r\n','\n');
  // Leave common context on both ends intact, including its original
  // separators when whole lines are inserted or removed in the middle.
  let left=0,right=match.length,stop=value.length;
  while(left<right&&left<stop&&match[left]===value[left])left++;
  while(right>left&&stop>left&&match[right-1]===value[stop-1]){right--;stop--;}
  const start=folded?advance(text,0,at+left):at+left;
  const end=folded?advance(text,start,right-left):at+right;
  let middle=value.slice(left,stop);
  if(middle.includes('\n')){
    const ending=i=>text[i-1]==='\r'?'\r\n':'\n';
    let next=text.indexOf('\n',start);
    // Pair changed breaks in order. Extra lines inherit the last local
    // break, or the current line's terminator, then the preceding line's.
    let local=ending(left&&text[start-1]==='\n'?start-1:next>=0?next:text.lastIndexOf('\n',start-1));
    middle=middle.replace(/\n/g,()=>{
      if(next>=0&&next<end){
        local=ending(next);
        next=text.indexOf('\n',next+1);
      }
      return local;
    });
  }
  return text.slice(0,start)+middle+text.slice(end);
}

export function preparePatch(roots,masks,mask,bytes,authorize){
  let edits;
  try{edits=JSON.parse(bytes.toString().replace(/^\uFEFF/,''));}
  catch{throw Error('Invalid source patch JSON.');}
  if(!Array.isArray(edits)||!edits.length||edits.length>128)throw Error('Expected 1 to 128 source replacements.');
  const files=new Map(),version=createHash('sha256').update(bytes);
  let used=0,total=0;
  for(const edit of edits){
    const {path:relative,find,replace,side=Object.keys(roots).find(s=>masks[s]===mask)}=edit??{};
    if(typeof side!=='string'||!Object.hasOwn(roots,side)||!(masks[side]&mask)||typeof relative!=='string'||typeof find!=='string'||
       typeof replace!=='string'||!find||!find.isWellFormed()||find===replace||replace.includes('\0')||!replace.isWellFormed())
      throw Error('Expected side, path, unique find and replace in the selected scope.');
    used|=masks[side];
    const key=side+'\0'+relative;
    let item=files.get(key);
    if(!item){
      authorize?.(roots[side],relative);
      item={...readSource(roots[side],relative),relative,side,root:roots[side]};
      if((total+=item.size)>maxBatch)throw Error('Source patch inputs exceed 16 MiB.');
      files.set(key,item);
      version.update(item.base);
    }
    item.text=replaceContext(item.text,find,replace,relative);
    if(Buffer.byteLength(item.text)>maxFile)throw Error('Patched source exceeds 4 MiB.');
  }
  if(used!==mask)throw Error('Select only the Editors affected by this patch.');
  for(const item of files.values()){
    if(!item.text.trim()||hash(item.text)===item.base)throw Error('Empty or unchanged source '+item.relative);
  }
  return {version:version.digest('hex'),files:[...files.values()]};
}

export function publishPatch(plan){
  const written=[];
  for(const item of plan.files){
    const {file,text,mode,relative,root,base}=item;
    // No await between verification and replacement. A same-directory rename
    // publishes a complete file. An interrupted multi-file batch stays in review.
    const stage=path.join(path.dirname(file),'.editor-queue-'+randomUUID()+'~');
    fs.writeFileSync(stage,text,{flag:'wx',mode,flush:true});
    if(readSource(root,relative).base!==base)throw Error('Source changed before publication. Inspect '+stage);
    fs.renameSync(stage,file);
    const published=readSource(root,relative).base;
    if(published!==hash(text))throw Error('Source readback failed for '+file);
    item.published=published;
    written.push(file);
  }
  return {code:0,output:JSON.stringify({written,needsCompile:true})};
}
