import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../shared/store.ts';
import { wakePrompt } from '../shared/wake.ts';

function fixture(path=':memory:') {
  const s=new Store(path),room=s.createRoom('Batch'),other=s.createRoom('Elsewhere');
  const [a,b]=['A','B'].map(name=>{const id=s.register(name,'').participant.id as string;s.assign(id,room.name);return id;});
  const ask=(text:string,recipients:string[]=[a])=>s.send(room.id,{id:'human',name:'You'},text,recipients,false,randomUUID());
  const read=(id:string,through?:number)=>s.unread(id,1,through,true);
  const status=(id=a)=>s.jobs(room.id).filter(j=>j.participant_id===id).sort((x,y)=>x.seq-y.seq).map(j=>j.status);
  return {s,room,other,a,b,ask,read,status};
}
test('waiting requests share one wake; later arrivals stay queued even when already read',()=>{
  const {s,a,ask,read,status}=fixture();try{
    ask('First');ask('Context',[]);ask('Second');
    const wake=s.claim(a,1)!;assert.deepEqual(wake.requests,[1,3]);assert.equal(wake.seq,1);
    ask('Arrived during the wake');read(a);
    s.finish(a,1,wake.id);assert.deepEqual(status(),['completed','completed','pending']);
    const next=s.claim(a,1)!;assert.deepEqual(next.requests,[4]);assert.deepEqual(next.already_read,[4]);
    assert.equal(next.cursor,next.through,'nothing is left to read');
    s.finish(a,1,next.id);assert.equal(s.claim(a,1),null);
  }finally{s.close();}
});
test('a partly read batch cannot complete, and only the wake ID completes it',()=>{
  const {s,room,a,ask,read,status}=fixture();try{
    ask('x'.repeat(15_000));ask('y'.repeat(15_000));ask('z'.repeat(15_000));
    const wake=s.claim(a,1)!,page=read(a,wake.through);assert.equal(page.has_more,true);
    assert.throws(()=>s.finish(a,1,wake.id),/through message #3/);assert.deepEqual(status(),['notified','notified','notified']);
    read(a,wake.through);
    const member=s.jobs(room.id).find(j=>j.seq===2)!.id;assert.throws(()=>s.finish(a,1,member),/not active/);
    s.finish(a,1,wake.id);assert.deepEqual(status(),['completed','completed','completed']);
  }finally{s.close();}
});
test('a failed batch survives a restart and is retried with exactly its original requests',()=>{
  const dir=mkdtempSync(join(tmpdir(),'relay-batch-')),path=join(dir,'db');const f=fixture(path);let s=f.s;
  try{
    f.ask('One');f.ask('Two');const wake=s.claim(f.a,1)!;f.ask('Three');
    s.close();s=new Store(path);s.recover();
    const jobs=()=>s.jobs(f.room.id).sort((x,y)=>x.seq-y.seq);
    assert.deepEqual(jobs().map(j=>j.status),['uncertain','uncertain','pending']);assert.equal(s.claim(f.a,1),null);
    s.retry(jobs()[1].id);assert.deepEqual(jobs().map(j=>j.status),['pending','pending','pending']);
    const again=s.claim(f.a,1)!;assert.equal(again.id,wake.id);assert.deepEqual(again.requests,[1,2],'the newer request is not pulled in');
    assert.throws(()=>s.fail(f.a,1,jobs()[1].id,'failed','wrong ID'),/not active/);assert.deepEqual(jobs().map(j=>j.status),['notified','notified','pending'],'a member ID cannot split the batch');
    s.fail(f.a,1,again.id,'failed','boom');assert.deepEqual(jobs().map(j=>j.status),['failed','failed','pending']);
    const third=s.claim(f.a,1)!;assert.deepEqual(third.requests,[3],'a failed batch does not block newer work');
    s.unread(f.a,1,undefined,true);s.finish(f.a,1,third.id);
    s.retry(wake.id);s.finish(f.a,1,s.claim(f.a,1)!.id);
    assert.deepEqual(jobs().map(j=>j.status),['completed','completed','completed']);
  }finally{s.close();rmSync(dir,{recursive:true});}
});
test('a batch stops at the first request waiting for an earlier turn and never skips past it',()=>{
  const {s,room,a,b,ask,read}=fixture();try{
    s.setTurnOrder(room.id,[a,b]);
    ask('Only B',[b]);ask('Both',[a,b]);ask('Only B again',[b]);
    const first=s.claim(b,1)!;assert.deepEqual(first.requests,[1]);read(b);s.finish(b,1,first.id);
    assert.equal(s.claim(b,1),null,'B waits for A instead of skipping to #3');
    const turn=s.claim(a,1)!;read(a);s.finish(a,1,turn.id);
    assert.deepEqual(s.claim(b,1)!.requests,[2,3]);
  }finally{s.close();}
});
test('batches are capped, honor a smaller limit and are canceled together on a room switch',()=>{
  const {s,other,a,ask,read,status}=fixture();try{
    for(let i=0;i<23;i++)ask(`Request ${i}`);
    for(const bad of [0,21,1.5,'2'])assert.throws(()=>s.claim(a,1,bad),/max_requests/);
    const one=s.claim(a,1,1)!;assert.deepEqual(one.requests,[1]);read(a);s.finish(a,1,one.id);
    assert.equal(s.claim(a,1)!.requests.length,20);
    s.assign(a,other.name,true,1);assert.deepEqual([...new Set(status().slice(1))],['canceled']);
  }finally{s.close();}
});
test('databases from before batching finish and retry their in-flight wakes',()=>{
  const dir=mkdtempSync(join(tmpdir(),'relay-batch-old-')),path=join(dir,'db');const f=fixture(path);let s=f.s;
  try{
    f.ask('Old');const job=s.claim(f.a,1)!;
    s.db.exec('DROP INDEX invocations_batch; ALTER TABLE invocations DROP COLUMN batch_id');s.close();
    s=new Store(path);s.recover();s.retry(job.id);const again=s.claim(f.a,1)!;assert.equal(again.id,job.id);
    s.run('UPDATE invocations SET batch_id=NULL');s.unread(f.a,1,undefined,true);s.finish(f.a,1,job.id);
    assert.equal(s.jobs(f.room.id)[0].status,'completed');
  }finally{s.close();rmSync(dir,{recursive:true});}
});
test('agent messages wake others only with needs_response; labels, links and human routing are kept',()=>{
  const {s,room,a,b}=fixture();try{
    const from=(id:string,key:string,need?:unknown,to:string[]=[],all=false,reply:string[]=[])=>s.send(room.id,{id,name:'x'},'Update',to,all,key,1,reply,need);
    const status=from(a,'status',undefined,[b]);assert.deepEqual(status.woken,[]);assert.equal(s.nextInvocation(b),undefined);
    assert.deepEqual(s.history(room.id).messages[0].mentions,[{id:b,name:'B'}],'the named agent stays visible');
    assert.deepEqual(from(a,'all',false,[],true).woken,[]);assert.deepEqual(from(b,'reply',false,[],false,[status.id]).woken,[]);
    assert.equal(s.jobs(room.id).length,0);
    const handoff=from(a,'handoff',true,[b]);assert.deepEqual(handoff.woken,[{id:b,name:'B'}]);
    assert.deepEqual(s.history(room.id,handoff.seq-1).messages[0].mentions,[{id:b,name:'B'}],'a woken recipient is listed once');
    assert.deepEqual(from(b,'ask back',true,[],false,[status.id]).woken,[{id:a,name:'A'}]);
    assert.equal(from(a,'handoff',true,[b]).id,handoff.id);assert.throws(()=>from(a,'handoff',false,[b]),/Request key reused/);
    for(const bad of ['true',1,null])assert.throws(()=>from(a,randomUUID(),bad,[b]),/needs_response/);
    assert.deepEqual(s.send(room.id,{id:'human',name:'You'},'Reply',[],false,'h',undefined,[status.id]).woken,[{id:a,name:'A'}]);
  }finally{s.close();}
});
test('the wake prompt lists its requests and skips reading when nothing is new',()=>{
  const job={id:'inv',room_id:'room',epoch:1,seq:4,requests:[4,6],already_read:[4],cursor:5,through:7};
  const prompt=wakePrompt({id:'me'},job);
  assert.match(prompt,/this wake: #4, #6\./);assert.match(prompt,/through 7 and acknowledge:true/);assert.match(prompt,/already read #4;/);
  const nothing=wakePrompt({id:'me'},{...job,already_read:[4,6],cursor:7});
  assert.match(nothing,/do not call read_unread/);assert.doesNotMatch(nothing,/acknowledge:true/);assert.match(nothing,/already read #4, #6;/);
});
