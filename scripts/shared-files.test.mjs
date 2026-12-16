import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createStore} from './queue/store.mjs';
import {fileCommand} from './queue/file-claims.mjs';
import {observeShares} from './queue/shared-files.mjs';
import {publicationCommand} from './queue/publication.mjs';

const sha=n=>String(n).repeat(40);
const side='project',file='Assets/Surface/Example.shader';
const source=Buffer.from('first\nold include\nlast\n');
const work=Buffer.from('first\r\nnew include\r\nlast\r\n');
const blob=bytes=>createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
const owner='paint',second='migration';
function fixture(t){
  const root=path.resolve('share-fixture'),roots={project:root};
  const {Queue}=createStore('unused',1),db=new Queue(':memory:');
  t.after(()=>db.close());
  const f={db,head:sha(1),base:null,index:null,working:work,time:Date.now(),staged:[],commands:[]};
  const real=fs.lstatSync,read=fs.readFileSync,canonical=fs.realpathSync.native;
  const target=path.join(root,file);
  t.mock.method(fs,'lstatSync',(name,...args)=>{
    if(name===target)return f.working?{isSymbolicLink:()=>false,isFile:()=>true,nlink:1,size:f.working.length}:undefined;
    if(name===path.join(root,'.git')||name===path.dirname(target)||name===path.join(root,'Assets'))
      return {isSymbolicLink:()=>false,isDirectory:()=>true};
    if(name.startsWith(root+path.sep))return;
    return real(name,...args);
  });
  t.mock.method(fs.realpathSync,'native',name=>name===target?name:canonical(name));
  t.mock.method(fs,'readFileSync',(name,...args)=>name===target?f.working:read(name,...args));
  const git=async(cwd,cmd,...args)=>{
    assert.equal(db.db.isTransaction,false);
    assert.equal(cwd,root);
    f.commands.push(cmd);
    if(f.block)await f.block.promise;
    if(f.error)throw Error('read failed');
    if(cmd==='rev-parse')return Buffer.from(f.head+'\n');
    if(cmd==='ls-tree'){
      assert.deepEqual(args,['-z',f.head,'--',file,file+'.meta']);
      const tree=Buffer.from(f.base?'100644 blob '+blob(f.base)+'\t'+file+'\0':'');
      if(f.moveDuringRead)f.head=sha(9);
      return tree;
    }
    if(cmd==='ls-files')return Buffer.from(f.index?'100644 '+blob(f.index)+' 0\t'+file+'\0':'');
    assert.equal(cmd,'cat-file');
    return [f.base,f.index].find(bytes=>bytes&&blob(bytes)===args[1]);
  };
  const observe=(roots,items,repo,details)=>observeShares(roots,items,repo,details,git);
  f.files=(who,...args)=>fileCommand(db,roots,who,args,{observe,now:()=>f.time,run:async()=>({stdout:''})});
  f.share=async()=>{
    await f.files(owner,'claim',side,file);
    return f.files(second,'share',side,file);
  };
  f.publish=(who,...args)=>publicationCommand(db,roots,who,args,async()=>[{
    side,nested:false,head:f.head,ref:'refs/heads/main',key:'checkout',staged:f.staged,committed:f.committed
  }],observe);
  return f;
}

test('a partial first commit remains visible to both owners and to a later unrelated publication',async t=>{
  const f=fixture(t);
  const shared=await f.share();
  assert.equal(shared.sharedBases[0].base.entries[0].blob,null);
  f.index=source;
  const first=await f.files(owner,'check',side,file);
  const staged=first.sharedReview[0];
  assert.equal(staged.reason,'partial-index');
  assert.equal(staged.vsHead.mode,'absent');
  assert.deepEqual(staged.vsIndex.ranges,[{oldStart:2,oldCount:1,newStart:2,newCount:1}]);
  f.head=sha(2);f.base=source;
  const before=await f.files(owner,'release',side,file);
  const after=await f.files(second);
  assert.deepEqual(before.sharedReview,after.sharedReview);
  const [report]=after.sharedReview;
  assert.equal(report.reason,'newly-tracked');
  assert.deepEqual(report.vsHead.ranges,staged.vsIndex.ranges);
  assert.equal(report.blob,blob(source));
  assert.equal((await f.files(second,'share',side,file)).sharedBases[0].base.head,sha(1));
  const begin=await f.publish(second,'begin',side);
  assert.deepEqual(begin.sharedReview,after.sharedReview);
  f.staged=[{path:'Tools/Other.mjs',kind:'M',from:sha(7),to:sha(8),mode:'100644',fromMode:'100644'}];
  const checked=await f.publish(second,'check',begin.id);
  assert.deepEqual(checked.conflicts,[]);
  assert.deepEqual(checked.sharedReview,after.sharedReview);
  f.head=sha(3);f.committed=f.staged;f.staged=[];
  const verified=await f.publish(second,'verify',begin.id,checked.review);
  assert.equal(verified.verified,true);
  assert.equal(verified.sharedReview[0].head,sha(3));
  assert.deepEqual(verified.sharedReview[0].vsHead.ranges,staged.vsIndex.ranges);
  const records=f.db.sql('SELECT baseline FROM file_shares').all();
  assert.doesNotMatch(JSON.stringify([records,verified]),/old include|new include/);
  assert.equal(records.length,1);
  await f.publish(second,'release',begin.id);
  f.head=sha(4);f.base=f.index=work;
  assert.equal((await f.files(second)).sharedReview[0].vsHead,undefined);
  await f.files(second,'release',side,file);
  assert.equal(f.db.sql('SELECT count(*) n FROM file_shares').get().n,0);
});

test('shared receipts distinguish unrelated HEAD changes, content changes, deletions and unavailable Git',async t=>{
  const f=fixture(t);
  f.base=f.index=f.working=source;
  await f.share();
  assert.equal((await f.files(owner)).sharedReview,undefined);
  const reason=async()=>(await f.files(second)).sharedReview[0].reason;
  f.head=sha(2);
  assert.equal(await reason(),'head-moved');
  f.base=f.index=work;
  assert.equal(await reason(),'head-blob-changed');
  f.base=f.index=null;
  assert.equal(await reason(),'removed-from-head');
  f.moveDuringRead=true;
  assert.equal(await reason(),'shared-git-unavailable');
  f.error=true;
  assert.equal(await reason(),'shared-git-unavailable');
  assert.equal((await f.files('stranger')).sharedReview,undefined);
  f.time+=24*60*60*1000;
  assert.equal((await f.files(owner)).sharedReview,undefined);
});

test('a delayed advisory scan takes no Git reservation and cannot supersede a later holder',async t=>{
  const f=fixture(t);
  await f.share();
  f.block=Promise.withResolvers();
  const delayed=f.publish(second,'begin',side);
  try{
    assert.equal(f.db.db.isTransaction,false);
    const available=await f.publish('third','begin',side);
    assert.ok(available.id);
    assert.equal((await f.publish(owner,'begin',side)).conflicts[0].id,available.id);
    f.block.resolve();
    const denied=await delayed;
    assert.equal(denied.conflicts[0].reason,'publication-busy');
    assert.equal(denied.conflicts[0].id,available.id);
    assert.equal((await f.publish('third','status')).active.length,1);
    await f.publish('third','release',available.id);
  }finally{f.block.resolve();await delayed;}
});

test('a paused Git reader cannot hold an Editor or delay another file claim',async t=>{
  const f=fixture(t);
  await f.share();
  f.block=Promise.withResolvers();
  const reading=f.files(second);
  try{
    assert.equal(f.db.db.isTransaction,false);
    const change=await f.files('third','claim',side,'Assets/Other.cs');
    assert.equal(change.changed.length,1);
    const id=f.db.create({kind:'compile',mask:1,token:'local',version:null});
    assert.ok(f.db.register(id,'local')&&f.db.claim(id,'local'));
  }finally{f.block.resolve();await reading;}
});
