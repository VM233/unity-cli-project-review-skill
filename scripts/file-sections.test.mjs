import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createStore} from './queue/store.mjs';
import {fileCommand} from './queue/file-claims.mjs';
import {inspectLines,linePreview,sectionList,sectionCommand} from './queue/file-sections.mjs';
import {publicationCommand} from './queue/publication.mjs';

const side='project',roots={project:'local'},file='Assets/Surface/Example.shader';
const existing='paint',mover='migration';
const blob=bytes=>createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
const head=Buffer.from('\uFEFFfirst\nstable\nold path\ncenter\nold path\nlast\n');
const work=Buffer.from('\uFEFFfirst\r\nnew color\r\nstable\r\nold path\r\ncenter\r\nold path\r\nlast\r\n');
const edited=Buffer.from(work.toString().replaceAll('old path','new path'));
const expected=blob(Buffer.from(head.toString().replaceAll('old path','new path')));
const plan=[side,file,'4,6'],args=['propose',...plan,'--tag','move-includes'];
async function fixture(t){
  const {Queue}=createStore('unused',1),db=new Queue(':memory:');
  t.after(()=>db.close());
  const result={db,source:{base:blob(head),mode:'100644',original:head,bytes:work,meta:'a'},now:Date.now()};
  const now=()=>result.now;
  result.read=async()=>{assert.equal(db.db.isTransaction,false);return result.source;};
  result.files=(who,action)=>fileCommand(db,roots,who,[action,side,file],{now});
  result.ask=(who,...argv)=>sectionCommand(db,roots,who,argv,{read:result.read,now});
  result.list=who=>sectionList(db,who,now());
  await result.files(existing,'claim');
  const repo={side,nested:false,head:'1'.repeat(40),key:'root',ref:'refs/heads/main',staged:[]};
  result.publish=(...argv)=>publicationCommand(db,roots,mover,argv,async()=>[structuredClone(repo)]);
  result.stage=(to,path=file)=>repo.staged=[{path,kind:'M',from:blob(head),to,mode:'100644',fromMode:'100644'}];
  result.commit=()=>{repo.head='2'.repeat(40);repo.committed=repo.staged;repo.staged=[];};
  return result;
}

for(const late of [false,true])test('a tracked replacement is projected on HEAD without the other edits, existing = '+late,async t=>{
  const {source,ask,list,publish,stage,commit,db,read}=await fixture(t);
  if(late)source.bytes=edited;
  const flags=late?['--existing']:[];
  const preview=linePreview(db,mover,await inspectLines(roots,[...plan,...flags],read));
  assert.equal(preview.route,'split');
  assert.deepEqual(preview.mapping.map(m=>[m.line,m.baseLine]),[[4,3],[6,5]]);
  assert.equal(preview.owners[0].owner,existing);
  assert.deepEqual(list(existing),[]);
  const request=await ask(mover,...args,...flags);
  assert.equal(request.state,'pending');
  assert.equal(list(existing)[0].awaitingMe,true);
  assert.equal(list(mover)[0].mine,true);
  await assert.rejects(ask(mover,'accept',request.id),/participant/);
  await assert.rejects(ask('other','close',request.id),/participant/);
  await assert.rejects(ask(mover,'review',request.id),/accepted/);
  assert.equal((await ask(existing,'accept',request.id)).state,'accepted');
  if(!late)source.bytes=edited;
  const review=await ask(mover,'review',request.id);
  assert.equal(review.expected,expected);
  assert.doesNotMatch(db.sql('SELECT body FROM file_sections').get().body,/new color|old path|new path/);
  const lock=await publish('begin',side);
  const check=['check',lock.id,'--reviewed-shared'];
  stage(blob(edited));
  assert.equal((await publish(...check)).conflicts[0].reason,'section-blob-mismatch');
  stage(expected,file+'.meta');
  assert.equal((await publish(...check)).conflicts[0].reason,'section-blob-mismatch');
  stage(expected);
  assert.equal((await publish('check',lock.id)).conflicts[0].reason,'review-shared-hunks');
  const proof=await publish(...check);
  assert.ok(proof.review);
  commit();
  assert.ok((await publish('verify',lock.id,proof.review,'--reviewed-shared')).verified);
  await publish('release',lock.id);
  await ask(mover,'close',request.id);
  assert.equal(list(existing).length,0);
  assert.equal((await fileCommand(db,roots,existing,[])).claims.length,1);
  assert.deepEqual(db.list(),[]);
});

test('untracked files and their sidecars remain with the original owner, even after explicit acknowledgment',async t=>{
  const {source,ask,publish,stage}=await fixture(t);
  source.base=source.mode=source.original=null;
  await assert.rejects(ask(mover,...args,'--existing'),/one-for-one/);
  const request=await ask(mover,...args);
  assert.equal(request.reason,'untracked');
  assert.equal(request.route,'owner');
  const ack=await ask(existing,'accept',request.id);
  assert.equal(ack.state,'assigned');
  await assert.rejects(ask(mover,'review',request.id),/accepted/);
  const {id}=await publish('begin',side);
  for(const target of [file,file+'.meta']){
    stage(blob(work),target);
    const result=await publish('check',id,'--reviewed-shared');
    assert.equal(result.conflicts[0].reason,'handoff-to-file-owner');
    assert.equal(result.review,undefined);
  }
});

test('unrelated edits, inserted lines, metadata and base changes defeat the projected commit',async t=>{
  const {source,ask,read}=await fixture(t);
  assert.equal((await inspectLines(roots,[side,file,'2'],read)).route,'owner');
  await assert.rejects(ask(mover,'propose',side,file,'2','--tag','mine','--existing'),/one-for-one/);
  source.bytes=Buffer.from(edited.toString().replace('stable\r\n','stable\r\ninserted\r\n'));
  assert.equal((await inspectLines(roots,[side,file,'5','--existing'],read)).route,'owner');
  source.bytes=work;
  const {id}=await ask(mover,...args);
  source.bytes=edited;
  await assert.rejects(ask(existing,'accept',id),/changed/);
  source.bytes=work;
  await ask(existing,'accept',id);
  await assert.rejects(ask(mover,'review',id),/No change/);
  for(const change of [{meta:'b'},{base:'9'.repeat(40)},
    {bytes:Buffer.from(edited.toString().replace('new color','my color'))},
    {bytes:Buffer.from(edited.toString().replaceAll('\r\n','\n'))},
    {bytes:Buffer.concat([edited,Buffer.from('extra\n')])}]){
    const initial={...source};
    Object.assign(source,{bytes:edited},change);
    await assert.rejects(ask(mover,'review',id),/changed/);
    Object.assign(source,initial);
  }
});

test('acceptance is unanimous, expires with the earliest owner and rechecks coverage after a suspended Git read',async t=>{
  const f=await fixture(t),{ask,files,list,db}=f;
  await files('second','share');
  const {id,expires}=await ask(mover,...args);
  assert.equal((await ask(existing,'accept',id)).state,'pending');
  const paused=Promise.withResolvers(),resume=Promise.withResolvers();
  f.read=async()=>{paused.resolve();await resume.promise;return f.source;};
  const delayed=ask('second','accept',id);
  await paused.promise;
  try{
    assert.equal(db.db.isTransaction,false);
    await files('third','share');
    assert.equal(list(mover)[0].state,'recheck-owners');
    const ticket=db.create({kind:'compile',mask:1,token:'token',version:null});
    db.register(ticket,'token');
    assert.ok(db.claim(ticket,'token'));
  }finally{resume.resolve();}
  await assert.rejects(delayed,/owners changed/);
  f.now=expires;
  assert.deepEqual(list(existing),[]);
  await assert.rejects(ask(mover,'close',id),/expired/);
});

test('line requests reject ambiguous or unsafe selections, unknown or unregistered owners and binary data',async t=>{
  const {ask,read,files,source}=await fixture(t);
  for(const selection of ['0','-1','2,1','1,1','1-129','3-2','1,3-4,4','8','a']){
    await assert.rejects(inspectLines(roots,[side,file,selection],read));
  }
  for(const name of ['../file','Assets/link/../A.cs','Assets/X.meta','Assets/a.cs:alt','Assets/*.cs'])
    await assert.rejects(inspectLines(roots,[side,name,'1'],read));
  await assert.rejects(inspectLines(roots,['both',file,'1'],read));
  await files(existing,'release');
  await assert.rejects(ask(mover,...args),/owners/);
  source.bytes=Buffer.from([0,1]);
  await assert.rejects(inspectLines(roots,plan,read),/UTF-8/);
});
