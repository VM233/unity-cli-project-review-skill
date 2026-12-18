// Bring up a replacement without cancelling the pending job or holding the
// SQLite writer lock while the adapter loads and the private stdin drains.
import {finished} from 'node:stream/promises';
import {createHash} from 'node:crypto';

export function exchangeKey(id,token,owner,contract,bytes){
  return createHash('sha256').update(JSON.stringify([id,token,owner,contract])).update(bytes??'').digest('hex');
}

export async function commitWhenReady(worker,bytes,key,commit,timeout=30000){
  let timer;
  const ready=new Promise((resolve,reject)=>{
    const lost=()=>reject(Error('Replacement worker did not confirm this request. Check the original ticket.'));
    worker.once('error',reject);
    worker.once('exit',lost);
    worker.once('disconnect',lost);
    worker.once('message',value=>value===key?resolve():lost());
    timer=setTimeout(lost,timeout);
  });
  try{
    if(bytes){
      const sent=finished(worker.stdin);
      worker.stdin.end(bytes);
      await Promise.all([ready,sent]);
    }else await ready;
    if(!worker.connected||worker.exitCode!=null||worker.signalCode!=null)
      throw Error('Replacement worker exited before exchange. Check the original ticket.');
    // Synchronous. An exception rolls back both the cancellation and insert.
    return commit();
  }finally{
    clearTimeout(timer);
    if(worker.connected)worker.disconnect();
    worker.unref();
  }
}

// Disconnect is just a wake-up. Only the matching committed row can let
// register() succeed. A parent paused after COMMIT must not stall admission.
export async function awaitExchange(key,committed,channel=process){
  if(!channel.connected||!channel.send)throw Error('No replacement channel.');
  await new Promise((resolve,reject)=>{
    const done=error=>{
      clearInterval(check);
      channel.off('disconnect',done);
      if(error)reject(error);
      else resolve();
    };
    const check=setInterval(()=>{
      try{if(committed())done();}
      catch(error){done(error);}
    },1000);
    channel.once('disconnect',done);
    channel.send(key,error=>{if(error)done(error);});
  });
}
