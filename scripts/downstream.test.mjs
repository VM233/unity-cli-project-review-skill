import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {advisorySource,dependencyOrder,downstream,headroom,parseResponse} from './queue/downstream.mjs';
import {powerShell} from './queue/idle-memory.mjs';
import {createStore} from './queue/store.mjs';
import {collectCompilerErrors} from './queue/compiler-errors.mjs';
import {minimumFree,recoveredFree,MiB} from './queue/compile-budget.mjs';

const dir='Library/Bee/artifacts/123EDbg.dag';
function response(name,deps=[],extra=''){
  return parseResponse(dir,name,['-out:"'+dir+'/'+name+'.dll"','-define:UNITY_EDITOR','-langversion:9.0','/unsafe+',
    ...deps.map(d=>'-r:"'+dir+'/'+d+'.ref.dll"'),'"Assets/'+name+'.cs"',extra].join('\r\n'));
}
const core=response('Base'),client=response('App',['Base']),editor=response('Tools',['Base','App']);
const nodes=[editor,response('Unrelated'),client,core];
const paths=['Assets/Base.cs'];
const graph=dependencyOrder(nodes,paths);

test('follow direct and indirect project consumers in dependency order, never by DLL basename',()=>{
  assert.deepEqual(graph.map(n=>[n.name,n.origin,n.rebound.map(r=>r.name)]),[
    ['Base',true,[]],['App',false,['Base']],['Tools',false,['Base','App']]]);
  assert.equal(dependencyOrder(nodes,['Assets/Unknown.cs']),undefined);
  assert.equal(dependencyOrder([...nodes,{...core,name:'Other'}],paths),undefined);
  assert.equal(dependencyOrder([core,response('Other',[],'-r:"Assets/Plugins/Base.ref.dll"')],paths).length,1);
  assert.throws(()=>dependencyOrder([response('Base',['App']),client],paths),/Cyclic/);
  assert.equal(parseResponse(dir,'Base','-out:"'+dir+'/Base.dll"\n"Assets/Base.cs"'),undefined);
  assert.equal(response('Base',[],'@outside.rsp').unsupported,true);
  assert.equal(response('Base',[],'-r:alias=outside.dll').unsupported,true);
  assert.deepEqual(response('Base',[],'-analyzer:"tool.dll"\n/additionalfile:"unknown"').flags,core.flags);
});

test('only a current failed official migration pass of the caller can seed a preview, including later pages',t=>{
  const {Queue}=createStore('.',1,{one:process.cwd()});
  const db=new Queue(':memory:');
  t.after(()=>db.close());
  const id=db.create({kind:'migration',mask:1,token:'test',version:null});
  db.sql("UPDATE jobs SET state='held',pid=? WHERE id=?").run(process.pid,id);
  const read=()=>advisorySource(db,id,'one');
  assert.throws(read,/No retained/);
  db.requestMigration(id,'checkpoint');
  const errors=Array.from({length:513},(_,i)=>'Assets/'+(i<512?'Base':'Other')+'.cs(5,7): error CS1061: hidden');
  const locations=collectCompilerErrors(process.cwd(),{data:{status:'completed',failed:true,summary:{errors:513},errors}});
  db.child(id,null,{side:'one',phase:'failed',diagnostics:{messages:[]},locations,timing:{cliStartedAt:1,cliExitedAt:2}});
  const changes=()=>db.sql('SELECT total_changes() AS n').get().n;
  const n=changes();
  assert.deepEqual(read().paths,['Assets/Base.cs','Assets/Other.cs']);
  assert.equal(changes(),n);
  db.resumeMigration(id,'test',{code:1,output:'',reason:'done'});
  assert.equal(read().pass,1);
  db.requestMigration(id,'final');
  assert.throws(read,/No current/);
  db.sql("UPDATE jobs SET owner='peer' WHERE id=?").run(id);
  assert.throws(read,/another conversation/);
});

for(const mode of ['plan','low','reservation','drop','changed pass','changed rsp','changed source','busy','complete'])
test('read-only downstream analysis: '+mode,async()=>{
  let reads=0,plans=0,prepares=0,launches=0;
  const read=()=>({paths,pass:++reads===3&&mode==='changed pass'?2:1,complete:true,pending:mode==='reservation'?MiB:0});
  const result=downstream('.', 'own','one',mode!=='plan',read,{
    plan:()=>({nodes:graph,stamp:++plans===2&&mode==='changed rsp'?'new':'original'}),
    free:()=>mode==='low'||mode==='drop'&&prepares?minimumFree:recoveredFree,
    prepare:()=>({payload:'inputs',stamp:++prepares===2&&mode==='changed source'?'edited':'unchanged'}),
    run:async payload=>{
      launches++;
      assert.equal(payload,'inputs');
      return mode==='busy'?{skipped:'diagnostic-busy'}:{total:3};
    }
  });
  if(mode.startsWith('changed'))return assert.rejects(result,/Discard/);
  const out=await result;
  assert.equal(out.advisory,true);
  assert.equal(out.assemblies.length,3);
  assert.equal(launches,['complete','busy'].includes(mode)?1:0);
  if(mode==='plan')assert.equal(out.command,'downstream own one --roslyn');
  else if(mode==='complete')assert.equal(out.roslyn.total,3);
  else assert.equal(out.skipped,mode==='busy'?'diagnostic-busy':'insufficient-headroom');
  assert.equal(headroom(minimumFree-1,0,false),false);
  assert.equal(headroom(NaN,0,true),false);
});

test('a failed in-memory dependency still exposes both layers of missing callers without emitting',t=>{
  if(process.platform!=='win32')return t.skip('PowerShell 7 fixture');
  let shell;
  try{shell=powerShell();}catch{return t.skip('PowerShell 7 unavailable');}
  const script=String.raw`
. (Resolve-Path -LiteralPath './queue/diagnose-bee.ps1').Path
function Read-DiagnosticSource([string]$File){
  switch($File){
    'core' {'public class Contract { public int NewField; void Test(){ MissingRoot(); } }'}
    'run' {"#if UNITY_EDITOR"+[char]10+'public class Client { public Contract Expose() => new Contract(); int Test() => Expose().OldField; }'+[char]10+'#endif'}
    'tools' {'public class Inspect { int Test() => new Client().Expose().OldField; }'}
  }
}
$units=@()
foreach($name in 'core','run','tools'){
  $units+=@{name=$name;metadata=@(0);flags=@('-define:UNITY_EDITOR','-langversion:9.0','/unsafe+');rebound=@($units |ForEach-Object {$_.name});sources=@(@{name="Assets/$name.cs";file=$name})}
}
Measure-ConsumerErrors @{modules=$units;references=@([object].Assembly.Location)} | ConvertTo-Json -Depth 7 -Compress
`;
  const output=execFileSync(shell,['-NoLogo','-NoProfile','-NonInteractive','-Command',script],{
    cwd:fileURLToPath(new URL('.',import.meta.url)),windowsHide:true,timeout:25000,encoding:'utf8'});
  const report=JSON.parse(output);
  assert.equal(report.total,3);
  assert.equal(report.omitted,0);
  assert.deepEqual(report.items.map(i=>[i.assembly,i.code,i.line]),[
    ['core','CS0103',1],['run','CS1061',2],['tools','CS1061',1]]);
  assert.doesNotMatch(output,/OldField|MissingRoot/);
});
