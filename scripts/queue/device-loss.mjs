// Fixed native messages only. A device failure is test evidence, never a
// native job receipt, permission to stop Play, or proof of process exit.
export function deviceReader(start,onFault){
  const {side,name:file,waitFrom}=start;
  if(!onFault||!Number.isSafeInteger(waitFrom)||waitFrom<0)return;
  let reason,done=false;
  return (text,offset)=>{
    if(done||offset<waitFrom)return;
    if(text==='COMMAND LINE ARGUMENTS:'||text.startsWith('##utp:{"type":"ProjectInfo",')){
      done=true;
      return;
    }
    if(!text.startsWith('d3d12:'))return;
    const m=/^d3d12: Device removed reason \((?:0x)?(887a[0-9a-f]{4})\)\.$/i.exec(text);
    if(m){
      reason={code:'0x'+m[1].toLowerCase(),offset};
      return;
    }
    if(!reason||offset-reason.offset>65536||
       !/^d3d12: Unrecoverable GPU device error!(?: Run with -force-d3d12-debug and see logs for more info\.)?$/.test(text))return;
    done=true;
    onFault({side,file,...reason,fatalOffset:offset});
  };
}

export function deviceMessage(fault){
  return fault.side+' D3D12 GPU device lost ('+fault.code+'). Discard measurements. Verify the original Editor and native receipts. Do not replay.';
}

// Only the first observation matters. Do not attach data from a side
// already handed back or move the job's progress/timeout clocks.
export function recordDeviceLoss(db,id,mask,fault){
  const evidence={...fault,binding:'test-delta',observedAt:Date.now()};
  db.sql("UPDATE test_entries SET context=json_insert(context,'$.gpuDeviceLoss',json(?)) "+
    "WHERE id=? AND EXISTS (SELECT 1 FROM jobs WHERE id=? AND state='running' AND (mask&?)<>0)")
    .run(JSON.stringify(evidence),id,id,mask);
}

// Never read another owner's logs or project paths to explain a blocker.
export function deviceNotice(db,row,roles){
  if(!['running','review'].includes(row.state))return;
  const data=db.sql("SELECT json_extract(context,'$.gpuDeviceLoss') AS loss FROM test_entries WHERE id=?").get(row.id)?.loss;
  if(!data)return;
  const {side,code}=JSON.parse(data);
  if(roles.includes(side)&&/^0x887a[0-9a-f]{4}$/.test(code))
    return {seq:row.seq,side,code,kind:'gpu-device-lost'};
}
