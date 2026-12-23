import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Store } from '../shared/store.ts';
import { AGENT_PAGE_BYTES, jsonBytes } from '../shared/agent-view.ts';
import { createHub } from '../apps/service/server.ts';
import { call } from '../shared/client.ts';

const human={id:'human',name:'You'};
test('short first joins preserve history, reconnect cursors, room returns and pending requests',()=>{
  const s=new Store(':memory:');try{
    const room=s.createRoom('Room'),other=s.createRoom('Other'),a=s.register('A','').participant;
    for(let n=0;n<30;n++)s.send(room.id,human,`Old ${n}`,[],false,randomUUID());
    s.assign(a.id,room.name,false,0,5);
    assert.deepEqual(s.unread(a.id,1).messages.map(m=>m.seq),[26,27,28,29,30]);
    assert.equal(s.history(room.id,0).messages[0].seq,1,'full old history still exists');
    s.send(room.id,human,'New request',[a.id],false,randomUUID());
    s.assign(a.id,room.name,false,1,0);
    assert.equal(s.unread(a.id,1).messages[0].seq,26,'rejoin cannot skip unread content');
    assert.equal(s.nextInvocation(a.id)!.seq,31);
    s.assign(a.id,other.name,true,1,0);s.assign(a.id,room.name,true,2,0);
    assert.equal(s.unread(a.id,3).messages[0].seq,26,'room return retains cursor');
    for(const bad of [-1,51,1.5,'5',null])assert.throws(()=>s.assign(a.id,other.name,true,3,bad),/recent_messages/);
    const b=s.register('B','').participant;s.assign(b.id,room.name,false,0,0);
    assert.equal(s.unread(b.id,1).messages.length,0,'zero starts at current head');
    const legacy=s.register('Legacy','').participant;s.assign(legacy.id,room.name);
    assert.equal(s.unread(legacy.id,1).messages[0].seq,1,'old clients retain full-join behavior');
  }finally{s.close();}
});

test('compact pages fit their byte budget, preserve identity/references and paginate without gaps',()=>{
  const s=new Store(':memory:');try{
    const room=s.createRoom('Room'),a=s.register('A','').participant;s.assign(a.id,room.name);
    const parent=s.send(room.id,human,'Original',[],false,randomUUID());
    for(let n=0;n<35;n++)s.send(room.id,human,'"\\\n😀'.repeat(35),[],false,randomUUID(),undefined,[parent.id]);
    const seen:number[]=[];let page;
    do{
      page=s.unread(a.id,1,36,true,true);assert.ok(jsonBytes(page)<=AGENT_PAGE_BYTES);
      for(const m of page.messages){seen.push(m.seq);assert.equal(m.sender_id,'human');assert.equal(m.sender_name,'You');assert.equal(m.request_key,undefined);assert.equal(m.room_id,undefined);}
    }while(page.has_more);
    assert.deepEqual(seen,Array.from({length:36},(_,i)=>i+1));
    assert.deepEqual(s.agentHistory(room.id,1,2).messages[0].reply_to,[{id:parent.id,seq:1}]);
    assert.equal(s.history(room.id,1,2).messages[0].reply_to[0].excerpt,'Original','web/full API keeps previews');
  }finally{s.close();}
});

test('an oversized Unicode body arrives whole, is flagged, and does not consume the next message',()=>{
  const s=new Store(':memory:');try{
    const room=s.createRoom('Room'),a=s.register('A','').participant;s.assign(a.id,room.name);
    const body='😀"\\\nא'.repeat(1600);s.send(room.id,human,body,[a.id],false,randomUUID());
    s.send(room.id,human,'Next message',[a.id],false,randomUUID());
    const page=s.unread(a.id,1,2,false,true);
    assert.equal(page.messages.length,1);assert.equal(page.messages[0].body,body);
    assert.equal(page.over_budget,true);assert.equal(page.has_more,true);assert.equal(page.next,1);
    assert.equal(s.unread(a.id,1,2,false,true).next,1,'unacknowledged preview is not consumed');
    s.acknowledge(a.id,1,page.receipt);
    const next=s.unread(a.id,1,2,true,true);assert.equal(next.messages[0].body,'Next message');assert.equal(next.has_more,false);
  }finally{s.close();}
});

test('a ten-message batch has a measured read-call bound at the compact budget',()=>{
  const s=new Store(':memory:');try{
    const room=s.createRoom('Batch'),a=s.register('A','').participant;s.assign(a.id,room.name);
    for(let i=0;i<10;i++)s.send(room.id,human,'x'.repeat(1500),[a.id],false,randomUUID());
    const wake=s.claim(a.id,1)!;assert.equal(wake.requests.length,10);
    let reads=0,page;
    do{page=s.unread(a.id,1,wake.through,true,true);reads++;assert.ok(jsonBytes(page)<=AGENT_PAGE_BYTES);}while(page.has_more);
    assert.equal(reads,4,'three 1.5KB bodies plus metadata fit per page');s.finish(a.id,1,wake.id);
  }finally{s.close();}
});

test('real MCP defaults to recent joins and compact reads and scopes history to assignment',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'relay-agent-view-')),s=new Store(':memory:'),hub=createHub(s,{adminToken:'admin',agentToken:'enroll'});
  const room=s.createRoom('Room');s.createRoom('Other');
  for(let i=0;i<12;i++)s.send(room.id,human,`Old ${i}`,[],false,randomUUID());
  hub.server.listen(0,'127.0.0.1');await once(hub.server,'listening');
  const base=`http://127.0.0.1:${(hub.server.address() as any).port}`,client=new Client({name:'agent-view-test',version:'1'});
  const invoke=async(name:string,args:any)=>{const r:any=await client.callTool({name,arguments:args});if(r.isError)throw new Error(r.content[0].text);return JSON.parse(r.content[0].text);};
  try{
    await client.connect(new StdioClientTransport({command:process.execPath,args:[resolve('apps/mcp/main.ts')],env:{PATH:process.env.PATH!,HUB_URL:base,HUB_AGENT_TOKEN:'enroll',HUB_STATE_DIR:dir,HUB_ADAPTER:'manual'},stderr:'ignore'}));
    const p=await invoke('join_conversation',{conversation:'Room',name:'A',role:''}),scope={participant_id:p.id,epoch:p.epoch};
    assert.equal(p.context.earlier_messages,7);assert.equal(p.context.unread_after,7);assert.match(p.context.instructions,/read_history/);
    const page=await invoke('read_unread',{...scope,acknowledge:true});assert.equal(page.compact,true);assert.deepEqual(page.messages.map((m:any)=>m.seq),[8,9,10,11,12]);
    const old=await invoke('read_history',{...scope,after:0,through:1});assert.equal(old.messages[0].body,'Old 0');
    await invoke('switch_conversation',{...scope,conversation:'Other'});
    await assert.rejects(()=>invoke('read_history',{...scope,after:0}),/Assignment/);
    assert.equal((await invoke('read_history',{...scope,epoch:2,after:0})).messages.length,0);
    // HTTP callers can opt into the same compact protocol, while old clients retain the old shape.
    const r=await call(base,'enroll','/register',{name:'HTTP',role:''});await call(base,r.token,'/join',{epoch:0,conversation:'Room',recent_messages:1});
    assert.deepEqual((await call(base,r.token,'/unread',{epoch:1,compact:true})).messages.map((m:any)=>m.seq),[12]);
  }finally{await client.close();hub.closeStreams();await new Promise<void>(resolve=>hub.server.close(()=>resolve()));s.close();rmSync(dir,{recursive:true});}
});
