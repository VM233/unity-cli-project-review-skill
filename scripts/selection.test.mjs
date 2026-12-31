import test from 'node:test';
import assert from 'node:assert/strict';
import {createStore,owner} from './queue/store.mjs';
import {finishResults} from './queue/result-processing.mjs';

const token='test',seal='a'.repeat(64);
const id=n=>'run-'+String(n).padStart(32,'0');
const lane=(mask=1,play=0,profile='small')=>({mask,play,profile,policy:'c'.repeat(64)});
const client=lane(),both=lane(3,1,'capture');
function fixture(t){
  const {Queue}=createStore('',3,{client:'one',server:'two'});
  const db=new Queue(':memory:'),groups=db.selections;
  t.after(()=>db.close());
  let index=0;
  function open(items=[client]){
    const group=id(++index),control=groups.register(group,seal,items);
    groups.attach(control,seal);
    const runs=items.map(()=>id(++index));
    for(let i=0;i<runs.length;i+=8)
      groups.allocate(control,runs.slice(i,i+8).map((_,j)=>i+j),runs.slice(i,i+8));
    const status=(...p)=>groups.inspect(group,seal,p.length?p:items.map((_,i)=>i));
    function args(i,extra={}){
      const item=items[i];
      return {kind:'script',test:true,build:1,mask:item.mask,playMask:item.play,token,version:'queued',
        casePlan:{keys:['leaf']},args:[runs[i],'leaf'],selection:{...item,control,position:i},...extra};
    }
    return {control,group,runs,status,args,submit:(i=0)=>add(args(i))};
  }
  function add(options={}){
    const ticket=db.create({kind:'script',test:true,mask:1,token,version:'queued',...options});
    assert.ok(db.register(ticket,token));
    return ticket;
  }
  function start(ticket){
    assert.ok(db.claim(ticket,token));
    assert.ok(db.sealAfterInspection(ticket,token));
    assert.ok(db.start(ticket,token,'loaded'));
  }
  function arm(ticket,passed=true){
    db.armTest(ticket,token,null,{casePlan:{keys:['leaf']},restoration:{confirmed:true}});
    db.sql("INSERT INTO test_cases VALUES(?,'check','leaf',?,'[]',?)").run(ticket,+passed,Date.now());
    db.recordTest(ticket,passed?0:1,[]);
  }
  const done=ticket=>assert.ok(db.complete(ticket,'succeeded',{code:0}));
  return {db,groups,open,start,arm,done,add};
}

test('an issued selection position is atomic with the ticket, including rollback and a lost acknowledgement',t=>{
  const {db,groups,open,start,done}=fixture(t);
  const s=open([client,client]);
  for(const mutation of [{args:[id(881),'leaf']},{mask:3},{playMask:1},{test:false},{who:'foreign'},
      {casePlan:{keys:['leaf','extra']}},{selection:{...s.args(0).selection,policy:'b'.repeat(64)}}])
    assert.throws(()=>db.create(s.args(0,mutation)));
  assert.equal(db.jobRows().length,0);
  assert.throws(()=>db.checkCleanup(s.group),/selection/);
  assert.throws(()=>db.checkCleanup(s.runs[0]),/selection/);
  const ticket=s.submit();
  groups.reject(s.control,0,Error('lost ack after commit'));
  assert.equal(s.status()[0].ticket,ticket);
  assert.equal(s.status()[0].error,undefined);
  start(ticket);
  assert.throws(()=>s.submit(0),/already issued/);
  assert.equal(db.jobRows().length,1);
  assert.equal(groups.cancel(s.group),1);
  assert.throws(()=>s.submit(1),/Inactive/);
  assert.equal(s.status()[1].status,'cancelled');
  assert.equal(db.read(ticket).state,'running');
  assert.throws(()=>db.checkCleanup(s.group),/selection/);
  db.checkCleanup(s.runs[1]);
  done(ticket);
  db.checkCleanup(s.group);
  db.checkCleanup(s.runs[0]);
  assert.equal(groups.cancel(s.group),0);
  assert.throws(()=>groups.resume(s.group,seal),/closed/);
});

test('controller takeover checks owner, selection seal, generation and pending positions',t=>{
  const {db,groups,open,start,done}=fixture(t);
  const s=open([client,client]);
  assert.throws(()=>groups.inspect(s.group,'f'.repeat(64),[0]),/changed/);
  assert.throws(()=>groups.resume(s.group,seal),/already active/);
  assert.throws(()=>groups.attach(s.control,seal),/already claimed/);
  const a=s.submit();start(a);done(a);
  db.sql("UPDATE test_selections SET owner='foreign' WHERE id=?").run(s.group);
  assert.throws(()=>groups.cancel(s.group),/foreign/);
  assert.throws(()=>s.status(),/foreign/);
  db.sql("UPDATE test_selections SET owner=? WHERE id=?").run(owner,s.group);
  groups.pause(s.control,Error('interrupted intake'));
  assert.equal(s.status(1)[0].status,'paused');
  const next=groups.resume(s.group,seal);
  assert.throws(()=>groups.attach(s.control,seal),/superseded/);
  groups.attach(next,seal);
  assert.deepEqual(groups.next(next,client).map(i=>i.position),[1]);
  assert.throws(()=>s.submit(1),/Inactive/);
  groups.reject(s.control,1,Error('late rejection'));
  assert.equal(s.status(1)[0].status,'deferred');
  const options=s.args(1);
  options.selection.control=next;
  assert.ok(db.create(options));
  assert.equal(groups.active(next),false);
  assert.equal(db.jobRows().length,2);
});

test('selection pressure is per owner and actual demand, including an insertion race at normal capacity',t=>{
  const {db,open,add,start,done}=fixture(t);
  const s=open([client,client]),q=open(),p=open([both]);
  const a=s.submit();
  assert.equal(db.selectionRoom(client),false);
  assert.equal(db.selectionRoom(both),true);
  assert.throws(()=>db.create(q.args(0,{selection:{...q.args(0).selection,policy:'d'.repeat(64)}})),
    /Changed selection input/);
  assert.throws(()=>q.submit(),{code:'SELECTION_BUSY'});
  start(a);
  assert.equal(db.selectionRoom(client),true);
  const b=s.submit(1);
  const paired=p.submit();
  const normal=Array.from({length:13},()=>add());
  assert.equal(db.jobRows(true).length,16);
  const other=add({who:'B'});
  assert.equal(db.jobRows(true).length,17);
  done(a);
  start(other);done(other);
  start(b);
  assert.equal(db.selectionRoom(client),true);
  const extra=add();
  assert.equal(db.selectionRoom(client),false);
  assert.throws(()=>db.create(q.args(0,{args:[id(999),'leaf']})),/Changed selection input/);
  assert.throws(()=>q.submit(),{code:'SELECTION_BUSY'});
  assert.equal(q.status()[0].ticket,null);
  done(b);
  assert.equal(db.selectionRoom(client),true);
  assert.ok(q.submit());
  for(const r of [paired,extra,...normal])assert.equal(db.read(r).state,'queued');
});

test('a suspended server does not retain client service, a real conversation still rotates in',t=>{
  const {db,add,open,start,done}=fixture(t);
  const server=add({mask:2,who:'server'});start(server);
  const s=open([both,client,client]);
  const a=s.submit(0),b=s.submit(1);
  assert.equal(db.claim(a,token),false);
  start(b);
  const c=s.submit(2),other=add({who:'other'});
  done(b);
  assert.equal(db.claim(c,token),false);
  start(other);done(other);
  start(c);done(c);
  assert.equal(db.read(a).state,'queued');
  assert.equal(db.read(server).state,'running');
  done(server);
  start(a);done(a);
});

test('terminal receipts survive ordinary history retirement without retaining raw jobs or output',t=>{
  const {db,open,start,done,arm}=fixture(t);
  const s=open(Array(81).fill(client));
  for(let i=0;i<81;i++){
    const ticket=s.submit(i);start(ticket);
    const ok=i!==0;
    arm(ticket,ok);
    if(ok)done(ticket);
    else assert.ok(db.complete(ticket,'failed',{code:1,output:'private diagnostic'}));
  }
  assert.equal(db.jobRows().length,64);
  const rows=s.status();
  assert.equal(rows.length,81);
  assert.throws(()=>db.read(rows[0].ticket),/expired/);
  assert.equal(rows[0].proof.state,'failed');
  assert.equal(rows[0].proof.scriptExitCode,1);
  assert.equal(rows[0].proof.version,'loaded');
  assert.deepEqual(rows[0].proof.caseResults,[{key:'leaf',passed:false}]);
  assert.ok(rows.slice(1).every(r=>r.proof.state==='succeeded'&&r.proof.restoration.confirmed));
  assert.ok(!JSON.stringify(rows).includes('private diagnostic'));
  assert.equal(db.sql('PRAGMA foreign_key_check').all().length,0);
});

test('an offline publisher cannot hold the next slot and its failure is never reported as a success',t=>{
  const {db,open,start,done,arm}=fixture(t);
  const s=open([client,client]);
  const a=s.submit();
  start(a);arm(a);
  assert.ok(db.complete(a,'succeeded',{code:0,processing:true}));
  assert.equal(s.status(0)[0].proof.state,'processing');
  assert.equal(s.status(0)[0].proof.resultProcessing.state,'processing');
  const b=s.submit(1);start(b);done(b);
  assert.throws(()=>db.checkCleanup(s.runs[0]),/referenced/);
  assert.equal(db.read(a).mask,0);
  assert.ok(finishResults(db,a,process.pid,'failed output'));
  const proof=s.status(0)[0].proof;
  assert.equal(proof.state,'failed');
  assert.equal(proof.scriptExitCode,0);
  assert.equal(proof.resultProcessing.state,'failed');
  db.checkCleanup(s.runs[0]);
});

test('a later writer cannot become the original exact finish, or a finished parent turn into a plain test',t=>{
  const {db,open,add,start}=fixture(t);
  const plain=open();
  const writer=add({kind:'edit',test:false});
  start(writer);
  db.finishEdit(writer,true);
  assert.throws(()=>db.create(plain.args(0,{followFinish:true})),/original finish/);
  const exact=open();
  assert.equal(db.selections.next(exact.control,client)[0].parent,writer);
  assert.ok(db.complete(writer,'failed',{code:1},['finishing']));
  assert.throws(()=>exact.submit(),/original finish/);
  assert.equal(exact.status()[0].ticket,null);
});

test('a failed finish retains the dependent stale reason after job retirement',t=>{
  const {db,open,add,start,done}=fixture(t);
  const writer=add({kind:'edit',test:false});
  start(writer);
  db.finishEdit(writer,true);
  const s=open();
  const child=add(s.args(0,{followFinish:true}));
  assert.ok(db.complete(writer,'failed',{code:1},['finishing']));
  assert.equal(db.read(child).state,'stale');
  for(let i=0;i<65;i++){
    const task=add();start(task);done(task);
  }
  assert.throws(()=>db.read(child),/expired/);
  const [{proof}]=s.status();
  assert.equal(proof?.state,'stale');
  assert.match(proof.reason,/Cannot verify finish/);
  assert.equal(proof.testStage,'not-armed');
});

test('waiting is scoped to the selected positions, including launch, review and cancellation',async t=>{
  const {db,groups,open,start,done}=fixture(t);
  const s=open([client,client]);
  const wait=(positions,seconds=0,sleep=assert.fail)=>db.waitSelection(s.group,seal,positions,seconds,sleep);
  assert.deepEqual(groups.overview(),[{id:s.group,total:2,issued:0,active:0,rejected:0,deferred:2,cancelled:0,paused:false}]);
  assert.deepEqual(s.status()[0].waitingFor,{admission:true});
  assert.equal(await wait([0]),'timeout');
  await assert.rejects(wait([2]),/Missing/);
  await assert.rejects(wait([0],-1),/seconds/);
  const ticket=s.submit();
  assert.deepEqual(groups.related(ticket).selection.id,s.group);
  assert.equal(groups.related(ticket).selection.position,0);
  assert.equal(s.status(1)[0].waitingFor.queued,db.read(ticket).seq);
  assert.equal(await wait([0],20,async()=>{start(ticket);done(ticket);}), 'settled');
  assert.equal(await wait([1]),'timeout');
  const other=s.submit(1);
  start(other);
  assert.ok(db.complete(other,'review',{reason:'verify recovery'}));
  assert.equal(await wait([0,1]),'review');
  assert.equal(await wait([0]),'settled');
  assert.ok(db.complete(other,'failed',{},['review']));
  assert.equal(await wait([0,1]),'settled');
  assert.deepEqual(groups.overview(),[]);
  const q=open();
  groups.pause(q.control,Error('lost'));
  assert.equal(await db.waitSelection(q.group,seal,[0],10,assert.fail),'paused');
  groups.cancel(q.group);
  assert.equal(await db.waitSelection(q.group,seal,[0],10,assert.fail),'settled');
});

test('a timed wait detects only its missing workers, distinguishing unstarted work from an acquired Editor',async t=>{
  const {db,open,start}=fixture(t);
  const s=open([client,client]),a=s.submit();
  start(a);
  const b=s.submit(1);
  db.sql('UPDATE jobs SET pid=NULL,created=0 WHERE id IN (?,?)').run(a,b);
  const wait=(i,n=5)=>db.waitSelection(s.group,seal,[i],n,assert.fail);
  assert.equal(await wait(1,0),'timeout');
  assert.equal(db.read(b).state,'queued');
  assert.equal(await wait(1),'settled');
  assert.equal(db.read(b).state,'failed');
  assert.equal(db.read(a).state,'running');
  assert.equal(await wait(0),'review');
  assert.equal(db.read(a).state,'review');
  assert.throws(()=>db.checkCleanup(s.group),/selection/);
});

test('only this owner can locate the backlog, and issued tickets retain their actual scope',t=>{
  const {db,groups,open,start}=fixture(t);
  const s=open([both,client]);
  const ticket=s.submit(0);
  start(ticket);
  db.armTest(ticket,token,null,{casePlan:{keys:['leaf']},restoration:{confirmed:true},
    selectionInputs:{client:'one',server:'two'}});
  assert.ok(db.complete(ticket,'succeeded',{code:0}));
  assert.deepEqual(s.status(0)[0].proof.versions,{client:'one',server:'two'});
  assert.equal(s.status(0)[0].editors,'both');
  db.sql("UPDATE test_selections SET owner='other' WHERE id=?").run(s.group);
  assert.deepEqual(groups.overview(),[]);
  assert.equal(groups.related(ticket),undefined);
  assert.throws(()=>groups.waitProbe(s.group,seal,[0])(),/foreign/);
});

test('an earlier atomic turn is not trapped behind a conversation’s own backlog and its later edit offer',t=>{
  const {db,add,open,start,done}=fixture(t);
  const active=add({who:'legacy',mask:3});
  const backlog=Array.from({length:10},()=>add({who:'legacy',mask:3}));
  const writer=add({who:'legacy',kind:'migration',mask:3,test:false,offer:true});
  const selected=open([client,client]);
  const atom=selected.submit(0);
  start(active);done(active);
  const all=()=>db.jobRows(true).filter(row=>!db.blocker(row)).map(row=>row.id);
  assert.deepEqual(all(),[atom]);
  assert.equal(db.claim(backlog[0],token),false);
  start(atom);
  const next=selected.submit(1);
  const later=add({who:'another',kind:'edit',mask:1,test:false,offer:true});
  done(atom);
  assert.deepEqual(all(),[backlog[0]]);
  start(backlog[0]);done(backlog[0]);
  assert.deepEqual(all(),[next]);
  start(next);done(next);
  for(const entry of backlog.slice(1)){
    assert.deepEqual(all(),[entry]);start(entry);done(entry);
  }
  assert.deepEqual(all(),[writer]);
  assert.equal(db.claim(later,token),false);
});

for(const mode of ['ready','patch','pin','compile','earlier writer','ordinary','late','same owner'])
test('an atomic turn still respects real writer ordering: '+mode,t=>{
  const {db,add,open,start,done}=fixture(t);
  const who='earlier';
  const active=add({who});
  const backlog=mode==='ready'?null:add({who});
  if(mode==='pin')add({who,kind:'automation',test:false,observer:true});
  if(mode==='compile')add({who,kind:'compile',test:false});
  if(mode==='earlier writer')add({who:'barrier',kind:'patch',test:false});
  const writer=add({who,kind:mode==='patch'?'patch':'edit',test:false,offer:mode!=='patch'});
  if(mode==='late'){start(active);done(active);}
  const atom=mode==='ordinary'?add({who:'third'}):open().submit();
  if(mode==='same owner')db.sql('UPDATE jobs SET owner=? WHERE id IN (?,?)').run(owner,backlog,writer);
  if(mode!=='late'){start(active);done(active);}
  assert.equal(db.claim(atom,token),false);
  assert.equal(db.read(writer).state,'queued');
});
