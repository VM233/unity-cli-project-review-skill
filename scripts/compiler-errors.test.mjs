import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {inflateRawSync} from 'node:zlib';
import {createStore} from './queue/store.mjs';
import {collectCompilerErrors,errorReceipt,pipelineStamp} from './queue/compiler-errors.mjs';
import {compilerSites,priorCompilerNotice} from './queue/compile-notices.mjs';

const root=path.resolve('mock-project');
const failure=(errors,count=errors.length)=>({data:{status:'completed',failed:true,summary:{errors:count},errors}});
const at=i=>'Assets\\Runtime\\F'+i%33+'.cs('+(i+1)+',6): error CS0117: details';
const rows=result=>JSON.parse(inflateRawSync(result.records).toString());
function setup(t){
  const {Queue}=createStore('.',1,{one:root});
  const db=new Queue(':memory:');
  t.after(()=>db.close());
  const id=db.create({kind:'migration',mask:1,token:'test',version:null});
  db.sql("UPDATE jobs SET state='held',pid=? WHERE id=?").run(process.pid,id);
  function pass(stage,reply,prior){
    db.requestMigration(id,stage);
    const locations=reply?collectCompilerErrors(root,reply,undefined,prior):undefined;
    db.child(id,null,{side:'one',phase:reply?'failed':'succeeded',diagnostics:{messages:[]},locations,
      timing:{cliStartedAt:1,cliExitedAt:2}});
    db.resumeMigration(id,'test',{code:reply?1:0,output:'',reason:'done'});
  }
  return {db,id,pass,read:(...args)=>errorReceipt(db,id,args)};
}

test('private locations preserve compiler order and repeated sites without additional messages or repair rights',()=>{
  const entries=[at(0),at(0),{raw:at(2),message:'secret'},root+'/'+at(3),
    {file:'Packages/Module/Tool.cs',line:8,column:1,code:'CS1234',message:'private',cleanupToken:'secret'},
    'Library/PackageCache/Plugin/File.cs(5): error CS0001: text'];
  const receipt=collectCompilerErrors(root,failure(entries));
  assert.equal(receipt.summary.complete,true);
  const all=rows(receipt);
  assert.deepEqual(all[0],all[1]);
  assert.equal(all[3].path,'Assets/Runtime/F3.cs');
  assert.equal(all[5].column,null);
  assert.doesNotMatch(JSON.stringify(all),/secret|private|details|text/);
  assert.deepEqual(compilerSites(root,{messages:entries}),[all[0],all[3]]);
  assert.equal(compilerSites(root,{messages:Array.from({length:79},(_,i)=>at(i))}).length,32);
});

const ilFailure=(name='World')=>[
  'Processing assembly Library/Bee/artifacts/123EDbg.dag/'+name+'.dll, with 9 defines and 10 references',
  'processors: Example.Emit, Test.IL',
  'running Example.Emit',
  'Example.Emit: ILPostProcessor has thrown an exception: System.NullReferenceException: private text',
  '   at Other.Importer.ImportType(Type type)',
  '   at Example.System.AddStaticForwarders(Type type)',
  '   at Example.NotForStorage.Inner(String args)'
].join('\r\n');
const skipped={success:false,data:null,errors:[{code:'COMMAND_FAILED',
  message:'Command Execution Failed. Scripts still have compile errors; nothing was recompiled. Read them with the console get command.'}]};

test('retain per-assembly IL failures and navigate consecutive skipped commands without adopting stale results',t=>{
  const {db,id,pass,read}=setup(t);
  pass('checkpoint',failure([at(9)]));
  pass('final',failure([{raw:ilFailure('Example.Core')},ilFailure('Example.Voxels')]));
  const result=read('one');
  assert.deepEqual(result.ilPostProcessing.map(r=>r.assembly),['Example.Core.dll','Example.Voxels.dll']);
  assert.deepEqual(result.ilPostProcessing[0],{assembly:'Example.Core.dll',processor:'Example.Emit',
    exception:'System.NullReferenceException',firstFrame:'Other.Importer.ImportType',processorFrame:'Example.System.AddStaticForwarders'});
  assert.equal(result.complete,false);
  assert.deepEqual(result.items,[]);
  assert.doesNotMatch(JSON.stringify(result),/private text|String args|NotForStorage|Library|defines/);
  assert.equal(db.compilers(id,false)[0].diagnostics,undefined);
  pass('final',skipped);
  pass('final',skipped);
  const missed=read('one');
  assert.equal(missed.notRecompiled,true);
  assert.equal(missed.historyCommand,'errors '+id);
  assert.deepEqual(missed.previousFailure,{pass:2,command:'errors '+id+' one --pass 2'});
  assert.equal(missed.ilPostProcessing,undefined);
  assert.equal(missed.complete,false);
  assert.equal(read('one','--pass','2').current,false);
  pass('final');
  pass('final',skipped);
  assert.equal(read('one').previousFailure,undefined);
  assert.equal(read('one','--pass','3').previousFailure?.pass,2);
  pass('final',skipped);
  assert.equal(read('one','--pass','3').previousFailure,undefined);
});

test('IL evidence requires one matching assembly and processor per error and never implies full C# coverage',()=>{
  const sample=ilFailure();
  const set=errors=>collectCompilerErrors(root,failure(errors)).summary;
  for(const raw of [ilFailure('../Foreign'),sample+'\n'+sample,sample.slice(sample.indexOf('running')),
    sample.replace('running Example.Emit','running Another.Processor'),sample.replace('Example.Emit:','Foreign.Emit:'),
    sample.replace('System.NullReferenceException','not an exception'),sample+'x'.repeat(65536)]){
    assert.equal(set([raw]).ilPostProcessing,undefined);
  }
  assert.equal(set(sample.split('\r\n')).ilPostProcessing,undefined);
  assert.equal(collectCompilerErrors(root,{errors:[sample]}).summary.ilPostProcessing,undefined);
  assert.equal(collectCompilerErrors(root,{...skipped,errors:[{...skipped.errors[0],code:'CLI_TIMEOUT'}]}).summary.notRecompiled,undefined);
  const mixed=set([at(4),...Array.from({length:10},(_,i)=>ilFailure('Lib'+i))]);
  assert.equal(mixed.ilPostProcessing.length,8);
  assert.equal(mixed.morePostprocessors,true);
  assert.equal(mixed.available,1);
  assert.equal(mixed.complete,false);
});

test('incomplete, invalid, wrapper and multiline diagnostics never imply all callers are known',()=>{
  const mixed=[at(1)+'\r\n'+at(2),null,at(9).replace('Runtime','..'),at(8).replace('Runtime','aux'),
    'D:/foreign/'+at(9),at(5).replace('Runtime','X\u202e'),at(4).replace('Runtime','X:stream'),
    {file:'Assets/Bad.cs',line:-1,code:'CS9999'}];
  const result=collectCompilerErrors(root,failure(mixed));
  assert.equal(result.summary.available,2);
  assert.equal(result.summary.complete,false);
  const outer=collectCompilerErrors(root,{data:null,errors:[{code:'COMMAND_FAILED',message:'Error\n'+at(5)}]});
  assert.deepEqual(outer.summary,{source:'envelope',reported:null,received:1,located:1,available:1,capped:false,complete:false});
  assert.equal(rows(outer)[0].line,6);
  assert.equal(collectCompilerErrors(root,failure([at(1)],79)).summary.complete,false);
  const marked=failure([at(1)]);
  marked.data.summary.truncated=true;
  const partial=collectCompilerErrors(root,marked).summary;
  assert.ok(partial.upstreamTruncated&&!partial.complete);
  assert.equal(collectCompilerErrors(root,{data:{summary:{errors:1}},errors:[at(1)]}).summary.complete,false);
  assert.equal(collectCompilerErrors(root,{data:{summary:{errors:1},errors:['CS1061 no source']}}).summary.available,0);
});

test('a public comparison counts repeated diagnostics only in retained pages and expires with its source',t=>{
  const {db,id,pass,read}=setup(t);
  const source=db.create({kind:'compile',who:'other',mask:1,token:'other',version:null});
  const observed=Date.now(),seq=db.read(source).seq;
  const sites=compilerSites(root,{messages:[at(0),at(1),at(0)]});
  db.sql('INSERT INTO compiler_notices VALUES(?,?,?,?)').run('one',source,observed,JSON.stringify(sites));
  const get=(ticket,side,now)=>priorCompilerNotice(db,ticket,side,now);
  assert.equal(get(source,'one',observed),undefined);
  assert.equal(get(id,'two',observed),undefined);
  assert.equal(get(id,'one',observed+86400000),undefined);
  const prior=get(id,'one',observed);
  pass('checkpoint',failure([...Array(8191).fill(at(0)),at(2),at(1)]),prior);
  const tail=read('one','--offset','8190');
  assert.deepEqual(tail.priorNotice,{seq,observed,sampled:2,matched:8191,notInNotice:1,firstOffsets:[0]});
  assert.equal(tail.items[0].previousSeq,seq);
  assert.equal(tail.items[1].previousSeq,undefined);
  assert.equal(tail.nextOffset,null);
  db.sql('DELETE FROM jobs WHERE id=?').run(source);
  assert.equal(get(id,'one',observed),undefined);
  assert.equal(read('one').items[0].previousSeq,seq);
});

test('locations are bounded, paged without gaps and cascade with the ticket',t=>{
  const {db,id,pass,read}=setup(t);
  pass('checkpoint',failure(Array.from({length:2240},(_,i)=>at(i))));
  const lines=[];
  let cursor=0;
  while(cursor!==null){
    const result=read('one','--offset',String(cursor));
    assert.equal(result.complete,true);
    assert.equal(result.pass,1);
    assert.ok(result.items.length<=128);
    lines.push(...result.items.map(s=>s.line));
    cursor=result.nextOffset;
  }
  assert.deepEqual(lines,Array.from({length:2240},(_,i)=>i+1));
  pass('final',failure(Array(8200).fill(at(0))));
  const limited=read('one','--limit','512');
  assert.equal(limited.located,8200);
  assert.equal(limited.available,8192);
  assert.equal(limited.capped,true);
  assert.equal(limited.complete,false);
  assert.equal(limited.nextOffset,512);
  assert.ok(db.sql('SELECT MAX(length(records)) AS n FROM compiler_error_sets').get().n<=128*1024);
  db.sql('DELETE FROM jobs WHERE id=?').run(id);
  assert.equal(db.sql('SELECT count(*) AS n FROM compiler_error_sets').get().n,0);
});

test('last four failures per role survive pass changes and successes without presenting history as current',t=>{
  const {db,id,pass,read}=setup(t);
  pass('checkpoint',failure([at(1)]));
  pass('checkpoint');
  for(let i=3;i<=6;i++)pass('final',failure([at(i)]));
  assert.deepEqual(read().sets.map(s=>[s.pass,s.current]),[[6,true],[5,false],[4,false],[3,false]]);
  assert.equal(read('one','--pass','4').items[0].line,5);
  pass('final');
  assert.equal(read('one').pass,6);
  assert.equal(read('one').current,false);
  assert.throws(()=>read('one','--pass','1'),/No retained/);
  for(const args of [['two'],['one','--pass','0'],['one','--pass','1.5'],['one','--limit','513'],
    ['one','--offset','-1'],['one','--offset','2'],['one','--offset'],['one','--limit','1','--limit','1']])
    assert.throws(()=>read(...args));
  db.sql("UPDATE jobs SET owner='other' WHERE id=?").run(id);
  assert.throws(()=>read(),/another conversation/);
  assert.throws(()=>read('one'),/another conversation/);
});

test('reading old tickets does not create history or infer a complete report',t=>{
  const {db,read}=setup(t);
  db.db.exec('DROP TABLE compiler_error_sets');
  assert.deepEqual(read().sets,[]);
  assert.throws(()=>read('one'),/No retained/);
  assert.ok(!db.sql("SELECT 1 FROM sqlite_schema WHERE name='compiler_error_sets'").get());
});

test('a fresh matching Pipeline prefix can supply missing caller locations without trusting an old or unrelated file',t=>{
  const all=Array.from({length:79},(_,i)=>at(i));
  const reply=failure(all.slice(0,32).map(raw=>({raw})),79);
  let content,clock=1n,linked=false,changed=false;
  function set(errors=all,extra={}){
    content=Buffer.from(JSON.stringify({status:'completed',failed:true,errors,...extra}));
    clock++;
  }
  set();
  const stat=()=>({dev:1n,ino:2n,size:BigInt(content.length),ctimeNs:clock,mtimeNs:clock,nlink:1n,isFile:()=>true});
  const temp=path.join(root,'Temp');
  t.mock.method(fs,'lstatSync',file=>{
    if(file===temp)return {isDirectory:()=>true,isSymbolicLink:()=>linked};
    assert.equal(file,path.join(temp,'pipeline_recompile_status.json'));
    return stat();
  });
  t.mock.method(fs,'openSync',()=>1234);
  t.mock.method(fs,'fstatSync',stat);
  t.mock.method(fs,'closeSync',fd=>assert.equal(fd,1234));
  t.mock.method(fs,'readSync',(fd,bytes)=>{
    if(changed)clock++;
    return content.copy(bytes);
  });
  const before=pipelineStamp(root);
  const capture=()=>collectCompilerErrors(root,reply,before);
  assert.equal(capture().summary.complete,false);
  set();
  const result=capture();
  assert.deepEqual(result.summary,{source:'pipeline',reported:79,received:32,located:79,available:79,capped:false,complete:true});
  assert.equal(rows(result).at(-1).line,79);
  linked=true;
  assert.equal(capture().summary.available,32);
  linked=false;changed=true;
  assert.equal(capture().summary.available,32);
  changed=false;
  for(const [errors,extra] of [[all,{status:'compiling'}],[all,{failed:false}],[all.slice(1)],[all.with(31,at(250))]]){
    set(errors,extra);
    const incomplete=capture().summary;
    assert.equal(incomplete.source,'cli');
    assert.equal(incomplete.available,32);
    assert.equal(incomplete.complete,false);
  }
});
