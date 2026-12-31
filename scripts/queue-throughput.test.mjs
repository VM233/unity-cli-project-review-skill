import test from 'node:test';
import assert from 'node:assert/strict';
import {createStore,owner} from './queue/store.mjs';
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

// Both publishers were queued before either could write. A short first
// publication must not cost the second owner its turn just because the
// first worker committed before the second could wake.
function publicationPair(t,mode){
  const {db,add,start,finish}=lane(t);
  const firstMask=mode==='narrow guard'?1:3;
  const otherMask=['narrow guard','paired'].includes(mode)?3:mode==='server'?2:1;
  const files=(mask,name)=>['client','server'].flatMap((side,i)=>mask&1<<i?
    [{side,relative:'Assets/'+name+'.cs',base:'0'.repeat(64),published:'1'.repeat(64)}]:[]);
  const plan=(mask,name,independent)=>({kind:'patch',version:name,independent,patchFiles:files(mask,name)});
  const first=plan(firstMask,'A',mode!=='normal parent');
  const earlier=add('A',firstMask,first);
  const reader=add('A',3,{kind:'script',test:true,build:3,afterPatch:earlier});
  const repeat=mode==='two readers'?add('A',3,{kind:'script',test:true,build:3,afterPatch:earlier}):null;
  const fence=mode==='compiler'?add('C',1,{kind:'compile'}):
    mode==='exact'?add('C',1,{kind:'automation',observer:true}):null;
  const second=plan(otherMask,mode==='overlap'?'a':'B',mode!=='normal peer');
  let peer,after;
  function enqueue(){
    const who=mode==='self'?'A':'B';
    peer=add(who,otherMask,second);
    after=add(who,otherMask,{kind:'script',test:true,build:otherMask,afterPatch:peer});
    assert.equal(db.blocker(db.read(after)).id,mode==='late peer'?earlier:peer);
  }
  if(mode!=='late peer')enqueue();
  function publish(id,source){
    for(const {side,relative} of source.patchFiles)
      db.sql('INSERT INTO file_claims(side,name,path,owner,tag,expires) VALUES(?,?,?,?,?,?)')
        .run(side,relative.toLowerCase(),relative,owner,'test',Date.now()+60000);
    assert.equal(db.claim(id,token),true);
    if(!source.independent||mode==='sealed parent')assert.equal(db.sealAfterInspection(id,token),true);
    assert.equal(db.startPatch(id,token,{version:source.version,files:source.patchFiles},source.independent),true);
    if(id===earlier&&mode==='late peer'){
      enqueue();
      // An equal timestamp cannot establish that the peer was present.
      db.sql('UPDATE jobs SET created=? WHERE id=?').run(db.read(earlier).started,peer);
    }
    // With the first publisher held, an independent peer already
    // has access. Finishing before it polls must not invert the result.
    if(id===earlier&&['client','server','paired','two readers'].includes(mode))assert.equal(db.blocker(db.read(peer)),undefined);
    if(id===earlier&&mode==='paused parent'){
      publish(peer,second);
      assert.equal(db.read(earlier).state,'running');
      assert.equal(db.read(peer).state,'succeeded');
      assert.equal(db.claim(after,token),false);
    }
    const publication={files:source.patchFiles.map(f=>({side:f.side,path:f.relative,hash:f.published}))};
    assert.equal(db.complete(id,'succeeded',{code:0,published:source.patchFiles,publication}),true);
  }
  publish(earlier,first);
  assert.equal(db.patchDependency(reader).confirmed,true);
  return {db,peer,reader,repeat,after,fence,start,finish,publishPeer:()=>publish(peer,second)};
}

test('a disjoint publisher can finish with the first publisher still paused',t=>{
  const {db,reader,after,start,finish}=publicationPair(t,'paused parent');
  assert.equal(db.patchDependency(after).confirmed,true);
  start(after);finish(after);
  start(reader);finish(reader);
});

for(const mode of ['client','server','paired','two readers'])
test('an earned disjoint publication precedes the patch-bound verification on '+mode,t=>{
  const {db,peer,reader,repeat,after,start,finish,publishPeer}=publicationPair(t,mode);
  const view=db.admissionView();
  assert.equal(view.blocker(db.read(reader))?.id,peer);
  assert.equal(view.blocker(db.read(peer)),undefined);
  assert.equal(db.claim(reader,token),false);
  publishPeer();
  assert.equal(db.patchDependency(reader).confirmed,true);
  assert.equal(db.patchDependency(after).confirmed,true);
  assert.equal(db.blocker(db.read(after)).id,reader);
  start(reader);finish(reader);
  if(repeat)assert.equal(db.blocker(db.read(repeat)).id,after);
  start(after);finish(after);
  if(repeat){start(repeat);finish(repeat);}
});

for(const mode of ['normal parent','normal peer','overlap','self','exact','compiler','narrow guard',
  'sealed parent','no window','missing proof','worker not ready','late peer','no earlier turn','blocked peer','worker reload','lost turn','write cancelled'])
test('a patch-bound turn respects the remaining barrier: '+mode,t=>{
  const {db,peer,reader,fence}=publicationPair(t,mode);
  if(mode==='worker reload')db.sql("INSERT INTO worker_reloads VALUES(?,1,'upgrade',?,'waiting')").run(peer,Date.now());
  if(mode==='lost turn'||mode==='write cancelled'){
    const old=db.admissionView();
    assert.equal(old.blocker(db.read(reader)).id,peer);
    if(mode==='write cancelled'){
      db.cancel(peer,'B');
      assert.equal(db.blocker(db.read(reader)),undefined);
      assert.equal(db.claim(reader,token),true);
      return;
    }
    db.sql("UPDATE patch_receipts SET binding='other project'").run();
  }
  if(mode==='no window')db.sql('DELETE FROM parallel_windows').run();
  if(mode==='missing proof')db.sql('DELETE FROM patch_receipts').run();
  if(mode==='worker not ready')db.sql('UPDATE jobs SET pid=NULL WHERE id=?').run(peer);
  if(mode==='no earlier turn')db.sql('UPDATE queue_turns SET slot=(SELECT slot FROM queue_turns WHERE id=?) WHERE id=?').run(reader,peer);
  if(mode==='blocked peer')db.sql('INSERT INTO admission_checks VALUES(?,1,0,?)').run(peer,'[]');
  assert.equal(db.blocker(db.read(peer))?.id,mode==='exact'?fence:reader);
  if(mode!=='worker not ready')assert.equal(db.claim(peer,token),false);
  if(['worker not ready','worker reload','blocked peer','late peer','no earlier turn'].includes(mode))
    assert.equal(db.claim(reader,token),true);
});
