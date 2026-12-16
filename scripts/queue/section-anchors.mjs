// Coordinates refer to gaps after N complete working lines. Only hashes
// and coordinates travel to the queue, never the source or projected file.
import {createHash} from 'node:crypto';

const radius=3;
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ending=row=>row?.match(/\r?\n$/)?.[0]??'';
const normalized=row=>row.replace(/\r\n$/,'\n');
const coordinate=({after,insert,remove})=>'after:'+after+(insert?'+'+insert:'-'+remove);

function parse(selection){
  if(selection.length>1024||selection.split(',').length>32)throw Error('Use at most 32 anchors.');
  let total=0;
  return selection.split(',').map(part=>{
    const match=/^after:(0|[1-9]\d{0,4})([+-])([1-9]\d{0,2})$/.exec(part);
    if(!match)throw Error('Use after:10+2,after:90-3 for whole-line insertions and deletions.');
    const [,line,sign,count]=match;
    if((total+=Number(count))>128)throw Error('Select at most 128 inserted or deleted lines.');
    return {after:Number(line),insert:sign==='+'?Number(count):0,remove:sign==='-'?Number(count):0};
  });
}

// Revisit the originally agreed gaps after applying the earlier changes.
export function appliedSelection(mapping){
  let shift=0;
  return mapping.map(m=>{
    const after=m.after+shift;
    shift+=m.insert-m.remove;
    return coordinate({...m,after});
  }).join(',');
}

// Locate each flank independently. A pair alone could misidentify a run
// of identical lines as an already-applied deletion in a clean file.
function flank(source,start,length,target,boundary){
  let found;
  const first=length===radius?0:boundary,last=length===radius?target.length-length:boundary;
  scan:for(let i=first;i<=last;i++){
    for(let j=0;j<length;j++)if(source[start+j]!==target[i+j])continue scan;
    if(found!==undefined)throw Error('Ambiguous anchor context. Review the repeated blocks.');
    found=i;
  }
  if(found===undefined)throw Error('Anchor context changed or is not present on both sides.');
  return found;
}

// A file boundary is part of the match near the start or end.
function locate(source,start,skip,target,span){
  if(start<0||start+skip>source.length)throw Error('Anchor outside the file.');
  const left=Math.min(radius,start),right=Math.min(radius,source.length-start-skip);
  if(!left&&!right)throw Error('An anchor needs surviving context.');
  const match=flank(source,start-left,left,target,0)+left;
  if(flank(source,start+skip,right,target,target.length-right)!==match+span)
    throw Error('Unexpected line count between anchors.');
  return match;
}

function decoded(rows){
  const result=rows.slice();
  if(result.length)result[0]=result[0].replace(/^\uFEFF/,'');
  return result;
}

export function anchoredEdits(head,working,selection,existing,priorMapping){
  const bom=head[0]?.startsWith('\uFEFF')??false;
  if(!head.length||!working.length||bom!==working[0].startsWith('\uFEFF'))
    throw Error('Preserve the tracked file and its UTF-8 marker.');
  const original=decoded(head),current=decoded(working);
  const a=original.map(normalized),b=current.map(normalized);
  const mapping=[],outside=[],projected=[],changes=[];
  let oldEnd=0,newEnd=0;
  const edits=parse(selection);
  if(priorMapping&&priorMapping.length!==edits.length)throw Error('Missing anchor mapping.');
  for(const [index,edit] of edits.entries()){
    const {insert,remove}=edit,span=existing?insert:remove;
    const prior=priorMapping?.[index];
    const after=prior?locate(a,prior.baseAfter,remove,b,span):edit.after;
    const baseAfter=locate(b,after,span,a,remove);
    if(prior&&(prior.baseAfter!==baseAfter||prior.insert!==insert||prior.remove!==remove)||
       locate(a,baseAfter,remove,b,span)!==after)throw Error('Anchor moved to a different base.');
    if(index&&(after-newEnd<radius||baseAfter-oldEnd<radius))
      throw Error('Order anchors and leave three unchanged lines between them.');
    if(!existing&&remove&&a.slice(baseAfter,baseAfter+remove).some((row,i)=>row!==b[after+i]))
      throw Error('Cannot delete another working change.');
    if(insert&&after&&!ending(current[after-1])||insert&&baseAfter&&!ending(original[baseAfter-1]))
      throw Error('Cannot insert after an unterminated line.');
    const context=digest([current.slice(Math.max(0,after-radius),after),
      current.slice(after+span,after+span+radius)]);
    const added=existing?current.slice(after,after+insert):[];
    const eol=ending(original[baseAfter-1])||ending(original[baseAfter])||'\n';
    const local=ending(current[after-1])||ending(current[after+span])||'\n';
    if(added.some(row=>ending(row)!==local||row.startsWith('\uFEFF')))
      throw Error('Inserted lines must be complete and preserve local line endings.');
    mapping.push({after,baseAfter,insert,remove,context});
    changes.push([baseAfter,remove,insert,context,added]);
    for(let i=oldEnd;i<baseAfter;i++)projected.push(original[i]);
    for(const row of added)projected.push(row.slice(0,-ending(row).length)+eol);
    for(let i=newEnd;i<after;i++)outside.push(current[i]);
    oldEnd=baseAfter+remove;
    newEnd=after+span;
  }
  for(let i=oldEnd;i<original.length;i++)projected.push(original[i]);
  for(let i=newEnd;i<current.length;i++)outside.push(current[i]);
  const bytes=Buffer.from((bom?'\uFEFF':'')+projected.join(''));
  if(!projected.length||projected.length>65535||bytes.length>2*1024*1024)
    throw Error('Projected file exceeds the section limits.');
  return {mapping,selection:mapping.map(coordinate).join(','),lines:digest(changes),outside:digest(outside),bytes};
}

// Check the reserved gap, removed bytes and both flanks on immutable
// objects. Keep the original approval and working coordinates untouched.
export function mapAnchorBase(before,after,mapping,span){
  return mapping.map(({baseAfter,insert,remove})=>{
    const first=Math.max(1,baseAfter-radius+1),last=Math.min(before.length,baseAfter+remove+radius);
    const offset=span(first,last,true),next=baseAfter+offset;
    try{
      if(locate(before,baseAfter,remove,after,remove)!==next||
         locate(after,next,remove,before,remove)!==baseAfter||
         Math.min(radius,baseAfter)!==Math.min(radius,next)||
         Math.min(radius,before.length-baseAfter-remove)!==Math.min(radius,after.length-next-remove))
        throw Error();
    }catch{throw Error('anchor-context');}
    return {baseAfter:next,insert,remove};
  });
}

// An insertion touches a gap, a deletion also consumes every line in
// its span. Do not allow a second agreement to consume the same context.
export function anchorOverlap(plan,other){
  if(plan.route!=='split'||other.route!=='split'||!plan.anchored&&!other.anchored)return false;
  if(plan.base!==other.base)return true;
  if(!plan.anchored)return anchorOverlap(other,plan);
  return plan.mapping.some(a=>other.mapping.some(b=>{
    if(!other.anchored)return b.baseLine>a.baseAfter-radius&&b.baseLine<=a.baseAfter+a.remove+radius;
    return b.baseAfter<a.baseAfter+a.remove+radius&&a.baseAfter<b.baseAfter+b.remove+radius;
  }));
}
