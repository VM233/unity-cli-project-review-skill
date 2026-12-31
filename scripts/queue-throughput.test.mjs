import test from 'node:test';
import assert from 'node:assert/strict';
import {createStore} from './queue/store.mjs';
import {turnBlocker} from './queue/fair-turns.mjs';

const token='private';
function lane(t){
  const {Queue}=createStore('',3,{client:'one',server:'two'});
  const db=new Queue(':memory:');
  t.after(()=>db.close());
  const add=(who,mask=1,spec={kind:'script',test:true})=>{
    const id=db.create({who,mask,token,version:null,...spec});
    assert.ok(db.register(id,token));
    return id;
  };
  const start=id=>{
    assert.ok(db.claim(id,token),db.read(id).owner);
    assert.ok(db.sealAfterInspection(id,token));
    assert.ok(db.start(id,token,null));
  };
  const finish=id=>assert.ok(db.complete(id,'succeeded',{code:0}));
  return {db,add,start,finish};
}

test('a busy conversation yields after real use, including to a short report, regardless of poll order',t=>{
  const {db,add,start,finish}=lane(t);
  const a=add('A'),a2=add('A'),a3=add('A');
  start(a);
  const b=add('B',1,{kind:'automation',observer:true}),b2=add('B'),c=add('C');
  assert.equal(db.claim(b,token),false);
  finish(a);
  const order=[b,c,a2,b2,a3];
  for(const [i,id] of order.entries()){
    const view=db.admissionView();
    for(const other of order.slice(i+1).reverse()){
      assert.equal(view.blocker(db.read(other)).id,id);
      assert.equal(db.claim(other,token),false);
    }
    start(id);
    if(id===b)assert.equal(db.sql('SELECT 1 AS ok FROM admission_returns WHERE id=? AND blocker=?').get(a2,b).ok,1);
    finish(id);
  }
});

test('a skipped pair never costs the peer its turn, even while a holder is suspended',t=>{
  const {db,add,start,finish}=lane(t);
  const a=add('A'),a2=add('A',3),b=add('B'),c=add('C',2),d=add('D',2);
  start(a);finish(a);
  assert.equal(db.claim(a2,token),false);
  start(c);start(b);
  for(const id of [c,b])assert.equal(db.read(id).state,'running');
  finish(c);start(d);finish(d);
  assert.equal(db.blocker(db.read(a2)).id,b);
  finish(b);start(a2);finish(a2);
});

test('unstarted cancellation and a failed admission do not consume a turn',t=>{
  const {db,add,start,finish}=lane(t);
  const a=add('A'),cancelled=add('A'),next=add('A'),b=add('B');
  db.cancel(cancelled,'A');
  assert.ok(db.claim(a,token));
  assert.ok(db.complete(a,'stale',{reason:'failed inspection'},['checking']));
  assert.equal(db.blocker(db.read(b)).id,next);
  start(next);finish(next);
  start(b);finish(b);
});

test('rotating never moves an ordinary reader across a queued writer or a writer across pinned inputs',t=>{
  const {db,add,start,finish}=lane(t);
  const a=add('A'),pinned=add('A',1,{kind:'automation',observer:true});
  const writer=add('B',1,{kind:'patch'}),c=add('C');
  start(a);finish(a);
  assert.equal(db.blocker(db.read(writer)).id,pinned);
  assert.equal(db.blocker(db.read(c)).id,pinned);
  start(pinned);finish(pinned);
  assert.equal(db.blocker(db.read(c)).id,writer);
});

test('a saturated single owner cannot lock out a second one or open an unbounded bypass',t=>{
  const {db,add,start,finish}=lane(t);
  const ids=Array.from({length:16},()=>add('A'));
  assert.throws(()=>add('A'),/Queue is full/);
  const b=add('B');
  assert.throws(()=>add('C'),/Queue is full/);
  start(ids[0]);finish(ids[0]);
  assert.equal(db.blocker(db.read(ids[1])).id,b);
  start(b);finish(b);
});

test('all two-role four-ticket mixes keep every available lane productive without duplicate grants',()=>{
  let cases=0;
  for(let masks=0;masks<81;masks++)for(let owners=0;owners<16;owners++)for(let slots=0;slots<16;slots++){
    const ready=Array.from({length:4},(_,id)=>{
      const mask=1+Math.floor(masks/3**id)%3;
      return {job:{id,mask,owner:(owners>>id)&1,slot:(slots>>id)&1?10:id+1,state:'queued',policy:'latest'},need:mask};
    });
    const winners=ready.filter(({job})=>!turnBlocker(ready,job));
    const used=winners.reduce((m,{need})=>{assert.equal(m&need,0);return m|need;},0);
    assert.ok(ready.every(({need})=>need&used));
    cases++;
  }
  assert.equal(cases,20736);
});

for(const mode of ['overlap','undeclared','not registered','different policy','different scope','test','reload','late reload','cancel'])
test('interleaved compiler preserves patch barriers and checks again at grant: '+mode,t=>{
  const {db,add,start,finish}=lane(t);
  const compile={kind:'compile'},policy='same';
  const c=add('C',1,compile);
  db.acceptSharedCompile(c,token,policy);
  const edit=(who,relative,independent=true)=>add(who,1,{kind:'patch',independent,
    patchFiles:[{side:'client',relative,base:'original'}]});
  const first=edit('A','Assets/A.cs');
  const peer=add('D',mode==='different scope'?3:1,mode==='test'?{kind:'script',test:true}:compile);
  if(mode!=='not registered')db.acceptSharedCompile(peer,token,mode==='different policy'?'other':policy);
  const later=edit('B',mode==='overlap'?'assets/a.cs':'Assets/B.cs',mode!=='undeclared');
  const renew=()=>db.sql("INSERT INTO worker_reloads VALUES(?,1,'upgrade',?,'waiting')").run(peer,Date.now());
  if(mode==='reload')renew();
  start(c);
  assert.deepEqual(db.invitePatches(c,token),['late reload','cancel'].includes(mode)?[first,later]:[first]);
  if(!['late reload','cancel'].includes(mode))return;
  db.cancel(first,'A');
  assert.ok(db.acknowledgePatch(later,token,c));
  if(mode==='late reload')renew();
  else db.cancel(later,'B');
  assert.equal(db.grantPatch(c,token,later),false);
  db.closeInvitations(c);
  finish(c);
});

for(const mode of ['earlier','intervening test','different policy','no grant','lost grant','isolated'])
test('a rotated compiler serves only equivalent ready neighbours: '+mode,t=>{
  const {db,add,start,finish}=lane(t);
  const active=add('A'),earlier=add('A',1,{kind:'compile'});
  if(mode!=='isolated')db.acceptSharedCompile(earlier,token,mode==='different policy'?'other':'policy');
  if(mode==='intervening test')add('A');
  const host=add('B',1,{kind:'compile'});
  db.acceptSharedCompile(host,token,'policy');
  start(active);finish(active);
  start(host);
  const remove=()=>db.sql('DELETE FROM admission_returns WHERE id=? AND blocker=?').run(earlier,host);
  if(mode==='no grant')remove();
  const batch=db.compileFollowers(db.read(host),'policy');
  assert.deepEqual(batch?.followers,['earlier','lost grant'].includes(mode)?[earlier]:undefined);
  if(mode==='lost grant')remove();
  db.child(host,null,{side:'client',phase:'succeeded',timing:{verifiedAt:Date.now()}});
  db.shareCompile(host,token,batch,'version',{code:0,output:'shared'});
  assert.equal(db.read(earlier).state,mode==='earlier'?'succeeded':'queued');
  if(mode==='earlier')assert.equal(db.compileSource(earlier).id,host);
  finish(host);
});
