import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../shared/store.ts';

function fixture() {
  const s=new Store(':memory:'),room=s.createRoom('Ordered'),other=s.createRoom('Elsewhere');
  const [claude,codex,gemini]=['Claude','Codex','Gemini'].map(name=>{const id=s.register(name,'').participant.id;s.assign(id,room.name);return id;});
  const send=(text:string,recipients:string[]=[],all=false)=>s.send(room.id,{id:'human',name:'You'},text,recipients,all,randomUUID());
  // Finish one turn: read through the claimed range, acknowledge it, optionally reply, then complete.
  const turn=(id:string,reply?:string)=>{const job=s.claim(id,1)!;const page=s.unread(id,1,job.through,true);if(reply)s.send(room.id,{id,name:'x'},reply,[],false,randomUUID(),1);s.finish(id,1,job.id);return {job,page};};
  return {s,room,other,claude,codex,gemini,send,turn};
}
test('@all answers Claude → Codex → Gemini and later turns see earlier replies',()=>{
  const {s,room,claude,codex,gemini,send,turn}=fixture();try{
    s.setTurnOrder(room.id,[claude,codex,gemini]);send('Review this',[],true);
    assert.ok(s.nextInvocation(claude));assert.equal(s.nextInvocation(codex),undefined);assert.equal(s.nextInvocation(gemini),undefined);
    assert.equal(s.jobs(room.id).filter(j=>j.waiting_for_turn).length,2);
    const first=turn(claude,'Claude code');assert.equal(first.job.seq,1);assert.equal(first.job.through,1);
    assert.equal(s.nextInvocation(gemini),undefined);
    const second=turn(codex,'Codex review');assert.equal(second.job.seq,1);assert.equal(second.job.through,2);
    assert.deepEqual(second.page.messages.map(m=>m.body),['Review this','Claude code']);
    const third=turn(gemini);assert.equal(third.job.through,3);
    assert.deepEqual(third.page.messages.map(m=>m.body),['Review this','Claude code','Codex review']);
  }finally{s.close();}
});
test('failed and uncertain earlier turns block until retried; switching away releases the next turn',()=>{
  const {s,room,other,claude,codex,gemini,send,turn}=fixture();try{
    s.setTurnOrder(room.id,[claude,codex,gemini]);send('Go',[],true);
    const job=s.claim(claude,1)!;s.run("UPDATE invocations SET status='failed' WHERE id=?",job.id);
    assert.equal(s.nextInvocation(codex),undefined);
    s.run("UPDATE invocations SET status='uncertain' WHERE id=?",job.id);assert.equal(s.nextInvocation(codex),undefined);
    s.retry(job.id);turn(claude);
    s.claim(codex,1);s.assign(codex,other.name,true,1);
    assert.ok(s.nextInvocation(gemini),'a departed agent’s canceled turn releases the next one');
  }finally{s.close();}
});
test('unordered recipients, direct mentions and legacy rooms keep parallel delivery',()=>{
  const {s,room,claude,codex,gemini,send}=fixture();try{
    send('Parallel',[],true);for(const id of [claude,codex,gemini])assert.ok(s.nextInvocation(id));
    s.setTurnOrder(room.id,[claude,codex]);send('Direct',[codex]);
    assert.equal(s.nextInvocation(gemini)!.seq,1,'agents outside the order never wait');
    s.setTurnOrder(room.id,[]);assert.equal(s.room(room.id).turn_order,null);
  }finally{s.close();}
});
test('turn order validates membership and duplicates',()=>{
  const {s,room,claude,codex}=fixture();try{
    const outsider=s.register('Out','').participant.id;
    assert.throws(()=>s.setTurnOrder(room.id,[claude,outsider]),/assigned/);
    assert.throws(()=>s.setTurnOrder(room.id,[claude,claude]),/twice/);
    assert.throws(()=>s.setTurnOrder(room.id,'nope'),/list/);
    assert.deepEqual(s.turnOrder(s.setTurnOrder(room.id,[codex,claude]).id),[codex,claude]);
  }finally{s.close();}
});
test('existing databases gain the turn_order column on open',()=>{
  const dir=mkdtempSync(join(tmpdir(),'relay-order-')),path=join(dir,'hub.sqlite');
  try{
    const legacy=new DatabaseSync(path);legacy.exec("CREATE TABLE rooms(id TEXT PRIMARY KEY,name TEXT NOT NULL COLLATE NOCASE UNIQUE,head INTEGER NOT NULL DEFAULT 0,paused INTEGER NOT NULL DEFAULT 0,created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);INSERT INTO rooms(id,name) VALUES('r','Old');");legacy.close();
    const s=new Store(path);try{assert.deepEqual(s.turnOrder('r'),[]);}finally{s.close();}
    new Store(path).close();
  }finally{rmSync(dir,{recursive:true});}
});
