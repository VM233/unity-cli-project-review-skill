import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {createStore} from './queue/store.mjs';
import {fileCommand} from './queue/file-claims.mjs';
import {sectionCommand,sectionList,callerPreview} from './queue/file-sections.mjs';
import {hasCallerCheck,selectedMethods,scanCallers} from './queue/section-callers.mjs';

const root=path.resolve('fixture'),cwd=path.join(root,'Assets','Module'),roots={client:root};
const file='Assets/Module/Actions.cs',caller='Assets/Module/Client Input.cs',name='Client Input.cs';
const commit='1'.repeat(40),head='2'.repeat(40),staged='3'.repeat(40);
const source=Buffer.from('public static class Actions\n{\n    public static int Other()=>2;\n    public static int Read(int a)=>a;\n    public static int Keep()=>3;\n}\n');
const plan={path:file,route:'split',mapping:[{after:2,baseAfter:3,insert:0,remove:1}]};
const methods=[{member:'Actions.Read',baseLine:4}];
const record=(n,code='Actions.Read(42)',file=name)=>file+'\0'+n+'\0    '+code+'\n';
function fixtureGit({index=record(42),working='',stage=0,blob=head}={}){
  const count={};
  return async args=>{
    if(args[0]==='grep'){
      assert.ok(args.includes('--no-textconv'));
      assert.ok(args.includes('-F'));
      if(args.includes(commit))return commit+':'+record(42);
      const key=args.includes('--cached')?'index':'working';
      const value=key==='index'?index:working;
      count[key]=(count[key]??0)+1;
      return typeof value==='function'?value(count[key]):value;
    }
    assert.equal(args[0],'--literal-pathspecs');
    assert.ok(args.includes(name));
    if(args[1]==='ls-tree')return '100644 blob '+head+'\t'+name+'\0';
    assert.equal(args[1],'ls-files');
    return blob?'100644 '+blob+' '+stage+'\t'+name+'\0':'';
  };
}
const scan=(options={})=>scanCallers(root,plan,commit,methods,fixtureGit(options),cwd);

test('only approved HEAD rows select declarations, not the raw worktree offset or a neighboring deletion',()=>{
  assert.deepEqual(selectedMethods(plan,source),methods);
  assert.deepEqual(selectedMethods({...plan,mapping:[{line:3,baseLine:4}]},source),methods);
  assert.equal(hasCallerCheck({...plan,mapping:[{after:1,baseAfter:1,remove:0,insert:3}]}),false);
  assert.equal(hasCallerCheck({...plan,path:'Assets/Example.shader'}),false);
  assert.deepEqual(selectedMethods({...plan,path:'Assets/Mismatch.cs'},source),[]);
  assert.deepEqual(selectedMethods(plan,Buffer.from(source.toString().replace('public static int Read','// public static int Read'))),[]);
});

test('a worktree migration does not hide the committed and indexed call or leak its text',async()=>{
  const report=await scan({working:record(44,'OtherActions.Read(1)')+record(45,'Actions.Reader(1)')});
  const [hit]=report.consumers;
  assert.equal(hit.path,caller);
  assert.equal(hit.headBlob,head);
  assert.equal(hit.indexBlob,head);
  assert.deepEqual([hit.headLines,hit.indexLines,hit.worktreeLines],[[42],[42],[]]);
  assert.equal(hit.unstagedReferences,true);
  assert.match(hit.advice,/same change/);
  assert.doesNotMatch(JSON.stringify(report),/Read\(42\)|Reader\(1\)/);
});

test('distinguishes a staged migration, a staged deletion and a local-only new caller',async()=>{
  for(const blob of [staged,null]){
    const [old,added]=(await scan({index:'',blob,working:record(16,'Space.Actions . Read(1)','New.cs')})).consumers;
    assert.equal(old.indexBlob,blob);
    assert.deepEqual(old.indexLines,[]);
    assert.match(old.advice,/staged consumer/);
    assert.deepEqual(added.worktreeLines,[16]);
    assert.equal(added.headBlob,null);
    assert.match(added.advice,/Only local/);
  }
});

test('changed arguments at the same line, racing scans and unmerged or unsafe paths stay visible',async()=>{
  const [hit]=(await scan({working:record(42,'Actions.Read(99)')})).consumers;
  assert.equal(hit.unstagedReferences,true);
  await assert.rejects(scan({index:n=>record(n)}),/evidence changed/);
  await assert.rejects(scan({working:n=>record(n)}),/evidence changed/);
  await assert.rejects(scan({stage:2}),/Unmerged/);
  await assert.rejects(scan({working:record(1,'Actions.Read(1)','../outside.cs')}),/exact forward-slash/);
});

async function fixture(t){
  const {Queue}=createStore('unused',1),db=new Queue(':memory:');
  t.after(()=>db.close());
  const snap={base:createHash('sha1').update('blob '+source.length+'\0').update(source).digest('hex'),
    commit,mode:'100644',binding:'repo',meta:'meta',original:source,bytes:source};
  const read=async()=>{assert.equal(db.db.isTransaction,false);return snap;};
  const claim=(who,relative)=>fileCommand(db,roots,who,['claim','client','--tag','feature',relative]);
  const ask=(who,args,scan)=>sectionCommand(db,roots,who,args,{read,scan});
  await claim('author',file);
  await claim('author',caller);
  const {id}=await ask('mover',['propose','client',file,'4','--tag','method']);
  const approved=await ask('author',['accept',id]);
  assert.deepEqual(approved.callerPreview,['files','callers',id]);
  snap.bytes=Buffer.from(source.toString().replace('Read(int','Next(int'));
  const review=scan=>ask('mover',['review',id],scan);
  const preview=scan=>callerPreview({snapshot:fn=>db.transaction(()=>fn(db))},roots,'peer',id,{read,scan});
  return {db,snap,id,review,preview,claim,ask};
}

test('review commits before scanning. A paused reader allows another registration and read-only previews never renew rights',async t=>{
  const {db,review,claim,preview}=await fixture(t);
  const entered=Promise.withResolvers(),resume=Promise.withResolvers();
  const pending=review(async(_root,item,tip,selected)=>{
    entered.resolve({item,tip,selected});
    await resume.promise;
    return scan();
  });
  const {item,tip,selected}=await Promise.race([entered.promise,pending.then(()=>{throw Error('missing scan');})]);
  assert.equal(db.db.isTransaction,false);
  assert.equal(item.state,'reviewed');
  assert.equal(tip,commit);
  assert.deepEqual(selected,methods);
  assert.equal(sectionList(db,'mover')[0].state,'reviewed');
  await claim('unrelated','Assets/Other.cs');
  const state=()=>db.sql('SELECT * FROM file_sections').all();
  const before=state();
  resume.resolve();
  const result=await pending;
  assert.equal(result.consumerReview.status,'observed');
  assert.equal(result.consumerReview.expected,result.expected);
  assert.deepEqual(result.consumerReview.consumers[0].registrations,[{owner:'author',tag:'feature'}]);
  assert.deepEqual(await preview(()=>scan()),result.consumerReview);
  assert.deepEqual(state(),before);
  assert.doesNotMatch(JSON.stringify(before),/consumerReview|Client Input|Actions\.Read/);
});

test('an unavailable scan never undoes review or authorizes publication. Recheck provider, HEAD and request races',async t=>{
  const {db,review,snap,preview,ask,id}=await fixture(t);
  const result=await review(async()=>{throw Error('private details');});
  assert.equal(result.state,'reviewed');
  assert.equal(result.consumerReview.status,'incomplete');
  assert.doesNotMatch(JSON.stringify(result),/private details/);
  assert.equal(sectionList(db,'mover')[0].state,'reviewed');
  const changed=await preview(async()=>{snap.commit='4'.repeat(40);return scan();});
  assert.equal(changed.status,'incomplete');
  assert.equal(changed.consumers,undefined);
  const moved=await preview(()=>scan());
  assert.equal(moved.sectionCommit,commit);
  assert.equal(moved.head,snap.commit);
  const closed=await preview(async()=>{await ask('mover',['close',id]);return scan();});
  assert.equal(closed.status,'incomplete');
  await assert.rejects(preview(()=>scan()),/accepted or reviewed/);
});
