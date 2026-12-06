import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../shared/store.ts';
import { createHub } from '../apps/service/server.ts';
import { call } from '../shared/client.ts';
import { buildPrompt, drain, ensureJoined, positiveInteger } from '../shared/codex-worker.ts';

const message = (seq:number,body:string,sender='human') => ({id:`m${seq}`,seq,sender_id:sender,sender_name:sender==='human'?'You':'Peer',body,request_key:`k${seq}`});

test('worker prompt keeps the trigger whole, fills newest-first within budget and rejects oversized triggers',()=>{
  const trigger=message(10,'Please answer this');
  const recent=[...Array.from({length:9},(_,i)=>message(i+1,`older ${i+1} `+'x'.repeat(400),'peer')),trigger];
  const prompt=buildPrompt(trigger,recent,2_500);
  assert.match(prompt,/TRIGGER:\n#10 You \(human\): Please answer this/);
  assert.ok(Buffer.byteLength(prompt)<=2_500);
  assert.match(prompt,/omitted for size/);assert.match(prompt,/older 9/);assert.doesNotMatch(prompt,/older 1 /);
  assert.ok(prompt.indexOf('older 8')<prompt.indexOf('older 9'),'kept messages read oldest first');
  assert.throws(()=>buildPrompt(message(11,'y'.repeat(5_000)),[],2_500),/larger than/);
});

test('worker settings must be positive integers',()=>{
  assert.equal(positiveInteger(undefined,40,'W'),40);assert.equal(positiveInteger('12',40,'W'),12);
  for(const bad of ['0','-5','1.5','abc','Infinity'])assert.throws(()=>positiveInteger(bad,40,'W'),/positive integer/);
});

test('worker answers each wake in one bounded codex exec run and never posts on failure',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'codex-worker-test-')),fake=join(dir,'codex'),promptFile=join(dir,'prompt.txt'),modeFile=join(dir,'mode');
  // Fake codex: records argv and stdin, then writes the -o file according to the mode file.
  writeFileSync(fake,`#!/usr/bin/env node
const fs=require('node:fs');const args=process.argv.slice(2);let stdin='';
process.stdin.on('data',d=>stdin+=d).on('end',()=>{
  fs.writeFileSync(${JSON.stringify(promptFile)},JSON.stringify({args,stdin}));
  const mode=fs.readFileSync(${JSON.stringify(modeFile)},'utf8');
  if(mode==='crash')process.exit(3);
  fs.writeFileSync(args[args.indexOf('-o')+1],mode==='null'?'{"reply":null}':JSON.stringify({reply:mode==='long'?'z'.repeat(5000):'Worker answer'}));
  console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1234}}));
});`);
  chmodSync(fake,0o755);
  const s=new Store(':memory:'),hub=createHub(s,{adminToken:'admin',agentToken:'enroll'});
  hub.server.listen(0,'127.0.0.1');await once(hub.server,'listening');
  const base=`http://127.0.0.1:${(hub.server.address() as any).port}`,logs:string[]=[];
  try{
    const room=await call(base,'admin','/admin/rooms',{name:'Room'});
    const peer=await call(base,'enroll','/register',{name:'Peer',role:''});await call(base,peer.token,'/join',{conversation:'Room',epoch:0});
    const w=await call(base,'enroll','/register',{name:'Codex (room)',role:'',adapter:'codex-worker'});await call(base,w.token,'/join',{conversation:'Room',epoch:0});
    const o={base,token:w.token,participantId:w.participant.id,codex:fake,budget:24_000,window:40,timeoutMs:10_000,log:(l:string)=>logs.push(l)};
    const jobOf=(seq:number)=>s.jobs(room.id).find(j=>j.seq===seq&&j.participant_id===w.participant.id)!;

    writeFileSync(modeFile,'reply');
    await call(base,'admin','/admin/messages',{room_id:room.id,text:'Earlier context',request_key:'a'});
    await call(base,'admin','/admin/messages',{room_id:room.id,text:'What do you think?',recipients:[w.participant.id],request_key:'b'});
    await drain(o);
    const run=JSON.parse(readFileSync(promptFile,'utf8'));
    for(const flag of ['--ephemeral','--ignore-user-config','--output-schema','--json'])assert.ok(run.args.includes(flag),flag);
    assert.equal(run.args[run.args.indexOf('-s')+1],'read-only');
    assert.match(run.stdin,/TRIGGER:\n#2 You \(human\): What do you think\?/);assert.match(run.stdin,/#1 You \(human\): Earlier context/);
    const posted=s.history(room.id).messages.at(-1)!;
    assert.equal(posted.body,'Worker answer');assert.equal(posted.request_key,`worker-${jobOf(2).id}`);
    assert.deepEqual(posted.reply_to.map((r:any)=>r.seq),[2],'replies link to the human trigger');
    assert.equal(jobOf(2).status,'completed');assert.ok(logs.some(l=>l.includes('input_tokens')),'usage is logged');
    assert.equal(s.nextInvocation(peer.participant.id),undefined,'a worker reply wakes nobody');

    await call(base,peer.token,'/send',{epoch:1,text:'Peer asks the worker',recipients:[w.participant.id],needs_response:true,request_key:'p'});
    await drain(o);
    assert.deepEqual(s.history(room.id).messages.at(-1)!.reply_to.map((r:any)=>r.seq),[4],'replies to agents are linked');
    assert.equal(s.nextInvocation(peer.participant.id),undefined,'but a linked reply does not wake the agent, so no ping-pong');

    writeFileSync(modeFile,'null');
    await call(base,'admin','/admin/messages',{room_id:room.id,text:'Thanks!',recipients:[w.participant.id],request_key:'c'});
    const before=s.history(room.id).messages.length;await drain(o);
    assert.equal(s.history(room.id).messages.length,before,'null reply posts nothing');assert.equal(jobOf(before).status,'completed');

    writeFileSync(modeFile,'crash');
    await call(base,'admin','/admin/messages',{room_id:room.id,text:'Will fail',recipients:[w.participant.id],request_key:'d'});
    await drain(o);
    assert.equal(s.history(room.id).messages.length,before+1,'a failed run posts nothing');
    assert.equal(jobOf(before+1).status,'failed');assert.match(jobOf(before+1).error,/codex exec failed/);

    // Backlog: 45 messages arrive after the addressed one before the worker claims it.
    writeFileSync(modeFile,'long');
    const asked=await call(base,'admin','/admin/messages',{room_id:room.id,text:'Old question',recipients:[w.participant.id],request_key:'e'});
    for(let i=0;i<45;i++)await call(base,'admin','/admin/messages',{room_id:room.id,text:`filler ${i}`,request_key:`f${i}`});
    await drain(o);
    assert.match(JSON.parse(readFileSync(promptFile,'utf8')).stdin,/TRIGGER:\n#\d+ You \(human\): Old question/);
    assert.equal(jobOf(asked.seq).status,'completed');
    const capped=s.history(room.id,0,undefined,100).messages.find(m=>m.request_key===`worker-${jobOf(asked.seq).id}`)!;
    assert.equal(capped.body.length,4000,'replies over 4,000 characters are cut to the cap');

    // A multi-request batch stored before the worker took over is refused whole, never answered in part.
    const two=[];for(const key of ['g','h'])two.push(await call(base,'admin','/admin/messages',{room_id:room.id,text:`Stored ${key}`,recipients:[w.participant.id],request_key:key}));
    const stored=await call(base,w.token,'/claim',{epoch:1,max_requests:2});assert.equal(stored.requests.length,2);
    await call(base,w.token,'/fail',{epoch:1,invocation_id:stored.id,status:'failed',error:'x'});s.retry(stored.id);
    const head=s.room(room.id).head;await drain(o);assert.equal(s.room(room.id).head,head);
    for(const m of two){assert.equal(jobOf(m.seq).status,'failed');assert.match(jobOf(m.seq).error,/one at a time/);}

    // A reused worker already in another room fails clearly instead of answering in the wrong room.
    await call(base,'admin','/admin/rooms',{name:'Other'});
    await assert.rejects(()=>ensureJoined(base,w.token,'Other'),/Already assigned/);
    assert.equal((await ensureJoined(base,w.token,'Room')).room_id,room.id,'rejoining the same room is a no-op');
  }finally{hub.closeStreams();hub.server.close();s.close();rmSync(dir,{recursive:true});}
});
