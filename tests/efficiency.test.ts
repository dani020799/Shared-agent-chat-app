import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Store } from '../shared/store.ts';
import { createHub } from '../apps/service/server.ts';
import { call } from '../shared/client.ts';

test('a wake can be handled in two calls: read with acknowledge, reply with completion',async()=>{
  const s=new Store(':memory:'),hub=createHub(s,{adminToken:'admin',agentToken:'enroll'});
  hub.server.listen(0,'127.0.0.1');await once(hub.server,'listening');
  const base=`http://127.0.0.1:${(hub.server.address() as any).port}`;
  try {
    const room=await call(base,'admin','/admin/rooms',{name:'Room'});
    const r=await call(base,'enroll','/register',{name:'Agent',role:''});
    await call(base,r.token,'/join',{conversation:'Room',epoch:0});
    await call(base,'admin','/admin/messages',{room_id:room.id,text:'Do it',recipients:[r.participant.id],request_key:'one'});
    const job=await call(base,r.token,'/claim',{epoch:1});
    const page=await call(base,r.token,'/unread',{epoch:1,through:job.through,acknowledge:true});
    assert.equal(page.acknowledged_through,1);assert.equal(page.receipt,undefined);
    assert.equal((await call(base,r.token,'/unread',{epoch:1})).messages.length,0,'cursor already advanced');
    const reply={epoch:1,text:'Done',request_key:'reply',reply_to:[page.messages[0].id],complete_invocation_id:job.id};
    const sent=await call(base,r.token,'/send',reply);
    assert.equal(sent.completed,job.id);assert.equal(sent.seq,2);
    assert.equal(s.jobs(room.id).find(j=>j.id===job.id)!.status,'completed');
    await assert.rejects(()=>call(base,r.token,'/send',reply),/not active/,'a retry is rejected before posting; the original reply stands');
    assert.equal(s.history(room.id).messages.length,2);
    await call(base,'admin','/admin/messages',{room_id:room.id,text:'Again',recipients:[r.participant.id],request_key:'two'});
    await call(base,'admin','/admin/messages',{room_id:room.id,text:'And again',recipients:[r.participant.id],request_key:'three'});
    const next=await call(base,r.token,'/claim',{epoch:1});assert.deepEqual(next.requests,[3],'connectors that do not ask for a batch get one request');
    await assert.rejects(()=>call(base,r.token,'/send',{epoch:1,text:'Early',request_key:'early',complete_invocation_id:next.id}),/acknowledge/);
    await assert.rejects(()=>call(base,r.token,'/send',{epoch:1,text:'Wrong',request_key:'wrong',complete_invocation_id:'not-an-invocation'}),/not active/);
    await assert.rejects(()=>call(base,r.token,'/send',{epoch:1,text:'Stale',request_key:'stale',complete_invocation_id:job.id}),/not active/);
    assert.deepEqual(s.history(room.id).messages.map(m=>m.body),['Do it','Done','Again','And again'],'rejected completions post nothing');
    assert.equal(s.jobs(room.id).find(j=>j.id===next.id)!.status,'notified');
  } finally {hub.closeStreams();hub.server.close();s.close();}
});
