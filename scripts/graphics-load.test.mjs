import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {setImmediate as flush} from 'node:timers/promises';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {graphicsSummary,installedPython,observeGraphics,signalsDuring} from './queue/graphics-load.mjs';

test('only a foreground 3D interval or an exclusive Direct3D point suggests a game',()=>{
  const summary=graphicsSummary(100);
  summary.sample(200,0,-1,-1,0);
  summary.sample(2200,200,19,19,0);
  summary.sample(4200,2200,99,0,0);
  summary.sample(6200,4200,83,-1,0);
  summary.sample(8200,6200,20,20,0);
  summary.sample(10200,8200,52,39,0);
  summary.sample(12200,10200,10,1,1);
  const result=summary.finish(12500);
  assert.equal(result.classification,'possible-game');
  assert.equal(result.coveredMs,12000);
  assert.equal(result.uncoveredMs,400);
  assert.equal(result.peakOther3DPct,99);
  assert.equal(result.peakForeground3DPct,39);
  assert.deepEqual(result.windows,[
    {signal:'external-3d',from:2200,to:6200},
    {signal:'foreground-3d',from:6200,to:10200},
    {signal:'fullscreen-d3d',from:12200,to:12200}]);
  assert.equal(signalsDuring(result,0,2200),undefined);
  assert.deepEqual(signalsDuring(result,6000,8000),['external-3d','foreground-3d']);
  assert.equal(signalsDuring(result,10200,12199),undefined);
  assert.deepEqual(signalsDuring(result,10200,12200),['fullscreen-d3d']);
  assert.equal(signalsDuring(result,12200,13000),undefined);
});

test('a fullscreen switch at the endpoint keeps the preceding load without backdating gameplay',()=>{
  const data=graphicsSummary(1);
  data.sample(2,0,-1,-1,0);
  data.sample(2002,2,37,-1,1);
  const result=data.finish(2012);
  assert.deepEqual(signalsDuring(result,2,1800),['external-3d']);
  assert.deepEqual(signalsDuring(result,1800,2002),['external-3d','fullscreen-d3d']);
});

test('background pressure is separate and missing or stale intervals do not count as clean',()=>{
  const data=graphicsSummary(1);
  data.sample(2,0,-1,-1,0);
  data.sample(6000,2,95,95,0);
  data.sample(8000,6000,-1,-1,0);
  assert.equal(data.finish(8000).classification,'unknown');
  data.sample(10000,8000,0,-1,0);
  assert.equal(data.finish(10000).classification,'no-signal');
  data.sample(12000,10000,94,-1,0);
  const result=data.finish(12000);
  assert.equal(result.classification,'external-3d');
  assert.equal(result.peakForeground3DPct,null);
  assert.equal(result.intervals,2);
  assert.equal(result.coveredMs,4000);
});

test('a long run retains a bounded timeline, signal and peak even for omitted windows',()=>{
  const data=graphicsSummary(1);
  data.sample(1,0,-1,-1,0);
  for(let i=0;i<100;i++){
    const at=1+2000*i;
    data.sample(at+2000,at,i===16?98:i%2?1:40,i===16?98:-1,0);
  }
  const r=data.finish(200001);
  assert.equal(r.windows.length,8);
  assert.equal(r.windows[0].from,1);
  assert.equal(r.windows.at(-1).to,198001);
  assert.equal(r.omittedWindows,42);
  assert.equal(r.classification,'possible-game');
  assert.equal(r.peakForeground3DPct,98);
  assert.equal(r.coveredMs,200000);
});

function helper(){
  const task=new EventEmitter(),writes=[];
  task.pid=500;
  task.stdin=new PassThrough();
  task.stdout=new PassThrough();
  task.stdin.on('data',d=>writes.push(String(d)));
  let killed=0,at=1000;
  task.kill=()=>{killed++;};
  const options={platform:'win32',python:async()=>'isolated',now:()=>at,
    launch(exe,argv,config){
      assert.equal(exe,'isolated');
      assert.deepEqual(argv.slice(-2),['7','8']);
      assert.equal(config.windowsHide,true);
      assert.deepEqual(config.stdio,['pipe','pipe','ignore']);
      assert.ok(!('UNITY_QUEUE_PROOF' in config.env));
      return task;
    }};
  const watcher=observeGraphics({a:{pid:7},b:{pid:8}},false,options);
  return {watcher,writes,task,killed:()=>killed,emit(line){at+=2000;task.stdout.write(line);}};
}

test('one in-flight observation and no wait at script exit even if the collector stalls',async()=>{
  const {watcher,writes,killed,emit}=helper();
  await flush();
  for(let i=0;i<100;i++)watcher.sample();
  assert.deepEqual(writes,['sample\n']);
  emit('3000 0 -1 -1 0\n');
  watcher.sample();
  emit('5000 3000 95 ');
  emit('95 0\n');
  watcher.sample();
  const original=watcher.finish();
  assert.equal(original.classification,'possible-game');
  assert.equal(original.samples,2);
  emit('9000 5000 0 -1 0\n');
  watcher.sample();
  assert.equal(watcher.finish(),original);
  assert.equal(writes.length,3);
  assert.equal(killed(),1);
});

test('memory binds ordered Editor handles and system page-in peaks without inventing a game',async()=>{
  const {watcher,emit}=helper();
  await flush();
  emit('3000 0 -1 -1 0 -1 3900 800 950 450 680\n');
  watcher.sample();
  emit('5000 3000 4 2 0 2718 985 921 1230 600 975\n');
  watcher.sample();
  emit('7000 5000 3 3 0 310 1500 -1 -1 520 1040\n');
  const result=watcher.finish(),m=result.memory;
  assert.equal(result.classification,'no-signal');
  assert.equal(m.samples,3);
  assert.equal(m.editors.a.samples,2);
  assert.equal(m.editors.a.lastAt,5000);
  assert.equal(m.editors.a.firstWorkingSetMiB,800);
  assert.equal(m.editors.a.lastPrivateCommitMiB,1230);
  assert.equal(m.editors.b.peakWorkingSetMiB,600);
  assert.equal(m.editors.b.lastWorkingSetMiB,520);
  assert.equal(m.editors.b.peakPrivateCommitMiB,1040);
  assert.equal(m.minimum.at,5000);
  assert.deepEqual(m.minimum.editors.b,{workingSetMiB:600,privateCommitMiB:975});
  assert.deepEqual(m.systemPagesInput,{intervals:2,coveredMs:4000,uncoveredMs:2000,
    peakPerSecond:2718,from:3000,to:5000,freeMiB:985});
});

test('missing memory never retrofits an interval, changes graphics classification or becomes zero',async()=>{
  const {watcher,emit}=helper();
  await flush();
  emit('3000 0 -1 -1 0 -1 -1 -1 -1 -1 -1\n');
  watcher.sample();
  emit('5000 3000 95 84 0\n');
  watcher.sample();
  emit('7000 5000 94 60 0 920 -1 -1 -1 -1 -1\n');
  watcher.sample();
  emit('9000 7000 50 -1 0 888 900 12 608\n');
  const result=watcher.finish(),m=result.memory;
  assert.equal(result.classification,'possible-game');
  assert.equal(result.samples,4);
  assert.equal(m.samples,2);
  assert.equal(m.minimum,undefined);
  assert.deepEqual(Object.keys(m.editors),[]);
  assert.equal(m.systemPagesInput.intervals,0);
  assert.equal(m.systemPagesInput.peakPerSecond,null);
});

test('pressure samples survive missing GPU counters and storage remains bounded',async()=>{
  const {watcher,emit}=helper();
  await flush();
  for(let i=0;i<500;i++){
    watcher.sample();
    emit((3000+i*2000)+' 0 -1 -1 0 '+i+' 1000 -1 -1 20 130\n');
  }
  const result=watcher.finish();
  assert.equal(result.classification,'unknown');
  assert.equal(result.memory.systemPagesInput.peakPerSecond,499);
  assert.equal(result.memory.editors.b.samples,500);
  assert.equal(result.memory.editors.a,undefined);
  assert.ok(JSON.stringify(result.memory).length<1200);
});

test('Windows memory reader rejects PID reuse and an exited process without reading unrelated applications',async t=>{
  if(process.platform!=='win32')return t.skip('Windows');
  const exe=await installedPython();
  if(!exe)return t.skip('Python 3 unavailable');
  const script=fileURLToPath(new URL('./queue/graphics-load.py',import.meta.url));
  const code=String.raw`
import ctypes as c, os, runpy, sys, time
m=runpy.run_path(sys.argv[1])
memory=m['Memory'](1)
try:
    pid=os.getpid()
    assert memory.editor(pid)==(-1,-1)
    assert memory.editor(0)==(-1,-1)
    memory.started=time.time_ns()//1000000
    reading=memory.sample(memory.started,[pid,0])
    assert len(reading)==6 and reading[0]==-1 and reading[1]>=0
    assert reading[2]>0 and reading[3]>0 and reading[4:]==[-1,-1]
    memory.api.WaitForSingleObject=lambda handle,delay:0
    assert memory.editor(pid)==(-1,-1)
finally:
    memory.close()
`;
  execFileSync(exe,['-I','-S','-B','-c',code,script],{windowsHide:true,timeout:15000});
});

test('collector unavailable, player ownership unknown and late discovery never delay a test',async()=>{
  let launches=0;
  const launch=()=>{launches++;throw Error('no launch');};
  const opts={platform:'win32',launch,python:async()=>null};
  const group={test:{pid:133}};
  for(const [editors,player,overrides,issue] of [
    [group,true,{},'untracked-test-player'],[{},false,{},'unbound-editor'],
    [group,false,{platform:'linux'},'unsupported-platform'],[group,false,{},'python-unavailable']
  ]){
    const watcher=observeGraphics(editors,player,{...opts,...overrides});
    await flush();
    assert.equal(watcher.finish().classification,'unknown');
    assert.equal(watcher.finish().issue,issue);
  }
  observeGraphics(group,false,{...opts,python:async()=>'late'}).finish();
  await flush();
  assert.equal(launches,0);
  const missing=observeGraphics(group,false,{...opts,python:async()=>'denied'});
  await flush();
  assert.equal(missing.finish().issue,'observer-unavailable');
});

test('a closed pipe or untrusted helper output cannot change a verdict or disclose text',async()=>{
  for(const fault of ['corrupt','pipe','split','future','overflow']){
    const {watcher,task,emit}=helper();
    await flush();
    if(fault==='pipe')task.stdin.emit('error',Error('private'));
    if(fault==='corrupt')emit('private title\n');
    if(fault==='split')emit('3000 0 -1 -1 0\nprivate\n');
    if(fault==='future')emit('9000 0 -1 -1 1\n');
    if(fault==='overflow')emit('x'.repeat(97));
    const result=watcher.finish();
    assert.equal(result.classification,'unknown');
    assert.doesNotMatch(JSON.stringify(result),/private/);
  }
});

test('Windows PDH reduction excludes both Editors, ignores video engines and never sums engines',async t=>{
  if(process.platform!=='win32')return t.skip('Windows');
  const exe=await installedPython();
  if(!exe)return t.skip('Python 3 unavailable');
  const script=fileURLToPath(new URL('./queue/graphics-load.py',import.meta.url));
  const code=String.raw`
import runpy,sys
m=runpy.run_path(sys.argv[1])
Item,Value,peaks=(m[k] for k in ('Item','Value','peaks'))
def item(pid,pct,kind='3D',status=0):
    return Item('pid_%d_luid_0x1_0x2_phys_0_eng_2_engtype_%s'%(pid,kind),Value(status,pct))
rows=[item(10,100),item(11,95),item(12,97,'VideoDecode'),item(13,98,status=4)]
assert peaks(rows,{10,11},10)==(0,None)
rows.extend([item(12,32),item(12,45),item(13,50,status=1)])
assert peaks(rows,{10,11},12)==(50,45)
assert peaks(rows,{10,11},None)==(50,None)
assert peaks([item(12,float('nan')),item(10,17,'Copy')],{10},12)==(None,None)
`;
  execFileSync(exe,['-I','-S','-B','-c',code,script],{windowsHide:true,timeout:15000});
});
