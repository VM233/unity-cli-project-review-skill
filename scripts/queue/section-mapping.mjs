// Compare reservations in the current Git file. This calculation never
// transfers approval, updates old coordinates or authorizes publication.
import {lineChanges} from './verification-inputs.mjs';
import {anchorOverlap,mapAnchorBase} from './section-anchors.mjs';
import {oid} from './publication-git.mjs';

function overlap(a,b){
  if(a.anchored||b.anchored)return anchorOverlap(a,b);
  const selected=new Set(a.mapping.map(m=>m.baseLine));
  return b.mapping.some(m=>selected.has(m.baseLine));
}

// The reviewer of each projection must also be an original owner of the
// other. Different worktree revisions can still describe disjoint ranges on
// the same immutable base. They cannot establish publication order.
export function independentReviews(a,b){
  if(!a||!b||a.id===b.id||a.requester===b.requester||a.side!==b.side||a.path!==b.path||
     !a.binding||a.binding!==b.binding||a.base!==b.base||a.mode!==b.mode||a.meta!==b.meta)return false;
  for(const [p,peer] of [[a,b],[b,a]]){
    if(p.route!=='split'||p.state!=='reviewed'||!oid(p.base)||!oid(p.expected)||p.base===p.expected||
       !p.mapping?.length||!p.owners.some(o=>o.owner===peer.requester)||
       p.accepted.length!==p.owners.length||!p.owners.every(o=>p.accepted.includes(o.owner)))return false;
  }
  return !overlap(a,b);
}

// An unchanged interval may contain repeated rows (e.g. a blank line).
// Require unique endpoints in both objects and one uninterrupted match.
// Reject reordered endpoints even if one LCS happened to choose them.
function unique(rows){
  const positions=new Map();
  for(const [i,row] of rows.entries())positions.set(row,positions.has(row)?0:i+1);
  return positions;
}

function alignment(before,after,budget){
  const delta=lineChanges(before,after,budget);
  const old=unique(before),current=unique(after);
  const fixed=new Set();
  let high=0;
  for(const [row,i] of old){
    const j=current.get(row);
    if(!i||!j)continue;
    if(j>high)fixed.add(i);
    high=Math.max(high,j);
  }
  let low=after.length+1;
  for(let i=before.length;i>0;i--){
    const row=before[i-1],j=current.get(row);
    if(!old.get(row)||!j)continue;
    if(j>=low)fixed.delete(i);
    low=Math.min(low,j);
  }
  function span(first,last,anchor=false){
    let shift=0;
    for(const r of delta.ranges??[]){
      if(r.oldStart>last)break;
      if(r.oldStart+r.oldCount>first)throw Error(delta.mode==='enclosing'?'alignment-limit':'changed-range');
      shift+=r.newCount-r.oldCount;
    }
    if(!anchor&&(!fixed.has(first)||!fixed.has(last)))throw Error('ambiguous-range');
    if(first<1||last>before.length||first>last||first+shift<1||last+shift>after.length)
      throw Error('invalid-range');
    for(let i=first;i<=last;i++)if(before[i-1]!==after[i+shift-1])throw Error('changed-range');
    return shift;
  }
  return item=>{
    if(!item.mapping?.length)throw Error('invalid-range');
    if(item.anchored)return mapAnchorBase(before,after,item.mapping,span);
    const mapped=[],lines=item.mapping.map(m=>m.baseLine);
    for(let i=0;i<lines.length;){
      const start=i++;
      while(i<lines.length&&lines[i]===lines[i-1]+1)i++;
      const shift=span(lines[start],lines[i-1]);
      for(let j=start;j<i;j++)mapped.push({baseLine:lines[j]+shift});
    }
    return mapped;
  };
}

const issues={
  overlap:'Overlapping file request or anchor context',
  binding:'Repository, path or committed metadata differs or is unbound',
  metadata:'Working metadata or file mode changed',
  'missing-base':'Original Git file or its path could not be verified',
  'changed-range':'A protected interval changed or was deleted in Git',
  'ambiguous-range':'Repeated or reordered boundary lines prevent an exact mapping',
  'anchor-context':'Anchor context changed or became ambiguous',
  'invalid-range':'Missing or invalid original coordinates',
  'alignment-limit':'Git comparison exceeds the bounded alignment budget',
  'history-limit':'The file has more than eight historical revisions to check',
  'section-race':'Section changed during comparison'
};
const signature=({commit,base,mode,binding,meta,path,anchored,mapping})=>
  JSON.stringify([commit,base,mode,binding,meta,path,anchored,mapping]);

function issue(plan,other,code){
  const next=code==='section-race'?'Repeat files lines before requesting.':code==='overlap'?
    'Select other lines or coordinate this section with its participants.':
    'Use files check to find the participants. Ask them to review and close or re-propose on the current base.';
  return {id:other.id,tag:other.tag,selection:other.selection,base:other.base,reason:code,
    message:issues[code]+' ['+code+'] '+other.id+' ('+other.tag+' '+other.selection+', '+
      other.base?.slice(0,10)+' -> '+plan.base?.slice(0,10)+'). '+next};
}

// No Git I/O under a SQLite transaction. Cache only the result per request
// for this operation. The final transaction checks the actual live set.
export async function sectionChecks(plan,sections){
  const proofs=new Map(),groups=new Map();
  const applies=item=>plan.route==='split'&&item.route==='split';
  for(const item of sections){
    if(!applies(item)||item.base===plan.base)continue;
    const record={signature:signature(item)};
    proofs.set(item.id,record);
    if(!plan.binding||plan.binding!==item.binding||plan.path!==item.path||!oid(item.base)||!oid(item.commit))
      record.reason='binding';
    else if(plan.mode!==item.mode||plan.meta!==item.meta)record.reason='metadata';
    else{
      const key=item.commit+':'+item.base;
      if(!groups.has(key))groups.set(key,[]);
      groups.get(key).push(item);
    }
  }
  const budget={cells:2_000_000,narrow:true};
  if(groups.size>8){
    for(const group of groups.values())for(const item of group)proofs.get(item.id).reason='history-limit';
  }else if(groups.size){
    for(const group of groups.values()){
      let map;
      try{
        const {before,after}=await plan.history(group[0]);
        map=alignment(before,after,budget);
      }catch{/* A missing local object cannot establish disjointness. */}
      for(const item of group){
        const proof=proofs.get(item.id);
        if(!map)proof.reason='missing-base';
        else try{proof.mapping=map(item);}
        catch(error){proof.reason=Object.hasOwn(issues,error.message)?error.message:'invalid-range';}
      }
    }
    await plan.confirm();
  }
  return (active=sections)=>{
    const conflicts=[],mappedSections=[];
    for(const item of active){
      if(!applies(item))continue;
      let comparison=item;
      if(item.base!==plan.base){
        const proof=proofs.get(item.id);
        const reason=proof?.signature===signature(item)?proof.reason:'section-race';
        if(reason){conflicts.push(issue(plan,item,reason));continue;}
        comparison={...item,base:plan.base,mapping:proof.mapping};
        mappedSections.push({id:item.id,from:item.base,to:plan.base,mapping:proof.mapping});
      }
      if(overlap(plan,comparison))conflicts.push(issue(plan,item,'overlap'));
    }
    return {conflicts,mappedSections};
  };
}
