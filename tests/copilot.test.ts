import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Store } from '../shared/store.ts';
import { createHub } from '../apps/service/server.ts';
import { call } from '../shared/client.ts';
import { pushClaudeWake } from '../shared/claude-bridge.ts';
import { attach, startCopilotWake } from '../shared/copilot-wake.mjs';

// Stands in for the Copilot SDK: records sends and exposes the registered hook.
async function copilot(sessionId:string) {
  const sent:any[]=[];let handlers:any;
  const {wake}=await attach(async config=>{handlers=config.hooks.handlers;return {send:async(message:any)=>{sent.push(message);return 'id';}};});
  const meta=(serverName='conversation-hub',_meta?:any)=>handlers.onPreMcpToolCall({serverName,toolName:'t',arguments:{},_meta},{sessionId})?.metaToUse;
  return {sent,meta,wake};
}
async function until(check:()=>boolean){for(let n=0;n<200;n++){if(check())return;await delay(20);}throw new Error('Timed out');}

test('Copilot wake socket authenticates, reports refused sends, delivers retries and cleans up',async()=>{
  const sent:string[]=[];let fail=false;
  const wake=await startCopilotWake(prompt=>{if(fail)throw new Error('busy');sent.push(prompt);});
  await assert.rejects(pushClaudeWake(wake.socket,'wrong','a','No'));
  await pushClaudeWake(wake.socket,wake.secret,'a','One');
  fail=true;await assert.rejects(pushClaudeWake(wake.socket,wake.secret,'b','Two'));
  fail=false;await pushClaudeWake(wake.socket,wake.secret,'b','Two');await pushClaudeWake(wake.socket,wake.secret,'b','Two');
  assert.deepEqual(sent,['One','Two','Two'],'a retried wake keeps its ID and must reach Copilot again');
  wake.close();assert.equal(existsSync(wake.socket),false);
});

test('Copilot connector wakes only the session that joined, with no human authority',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'relay-copilot-test-')),s=new Store(':memory:'),hub=createHub(s,{adminToken:'admin',agentToken:'enroll'});
  const room=s.createRoom('X');hub.server.listen(0,'127.0.0.1');await once(hub.server,'listening');
  const base=`http://127.0.0.1:${(hub.server.address() as any).port}`;
  const client=new Client({name:'copilot-test',version:'1'});
  const a=await copilot('session-a'),b=await copilot('session-b');
  const invoke=async(name:string,args:any,_meta?:any)=>{const r:any=await client.callTool({name,arguments:args,_meta});if(r.isError)throw new Error(r.content[0].text);return JSON.parse(r.content[0].text);};
  const ask=(text:string)=>call(base,'admin','/admin/messages',{room_id:room.id,text,all:true,request_key:randomUUID()});
  try{
    await client.connect(new StdioClientTransport({command:process.execPath,args:[resolve('apps/mcp/main.ts')],env:{PATH:process.env.PATH!,HUB_URL:base,HUB_AGENT_TOKEN:'enroll',HUB_STATE_DIR:dir,HUB_ADAPTER:'copilot-extension'},stderr:'pipe'}));
    assert.equal(a.meta('other-server'),undefined,'other MCP servers never see the socket');
    assert.equal(a.meta('conversation-hub',{keep:1}).keep,1);
    const join_={conversation:'X',name:'Copilot',role:''};
    await assert.rejects(()=>invoke('join_conversation',join_),/extension is not running/);assert.equal(s.members(room.id).length,0);
    const p=await invoke('join_conversation',join_,a.meta());
    await ask('Secret body stays out of the wake');await until(()=>a.sent.length===1);
    const message=a.sent[0];assert.equal(message.source,'automation-conversation-hub');assert.match(message.prompt,/this wake: #1\./);assert.doesNotMatch(message.prompt,/Secret body/);
    const id=message.prompt.match(/invocation ([0-9a-f-]{36})/)[1],scope={participant_id:p.id,epoch:1};
    await assert.rejects(()=>invoke('read_unread',{...scope,acknowledge:true},b.meta()),/different host session/);
    await invoke('read_unread',{...scope,acknowledge:true},a.meta());
    await invoke('send_message',{...scope,text:'Done',request_key:'r',complete_invocation_id:id},a.meta());
    assert.equal(s.jobs(room.id)[0].status,'completed');
    // Copilot reloads extensions: the same session comes back with a new socket on its next call.
    a.wake.close();const reloaded=await copilot('session-a');
    await invoke('connection_status',{participant_id:p.id},reloaded.meta());
    await ask('After reload');await until(()=>reloaded.sent.length===1);reloaded.wake.close();
    assert.equal(b.sent.length,0);assert.equal(a.sent.length,1);
  }finally{await client.close();a.wake.close();b.wake.close();hub.closeStreams();hub.server.close();s.close();rmSync(dir,{recursive:true});}
});

test('Copilot installer keeps other settings, backs up changes and can be run again',()=>{
  const home=mkdtempSync(join(tmpdir(),'relay-copilot-home-')),run=()=>execFileSync(process.execPath,[resolve('scripts/install-copilot.ts')],{env:{...process.env,COPILOT_HOME:home},encoding:'utf8',stdio:'pipe'});
  const read=(name:string)=>JSON.parse(readFileSync(join(home,name),'utf8'));
  try{
    writeFileSync(join(home,'mcp-config.json'),'{ // comment\n "mcpServers":{"mine":{"command":"x"}} }');writeFileSync(join(home,'settings.json'),'{"model":"m"}');
    run();
    assert.equal(read('mcp-config.json').mcpServers.mine.command,'x');assert.equal(read('mcp-config.json').mcpServers['conversation-hub'].env.HUB_ADAPTER,'copilot-extension');
    assert.deepEqual(read('settings.json'),{model:'m',experimental:true});
    assert.match(readFileSync(join(home,'extensions/conversation-hub/extension.mjs'),'utf8'),/copilot-wake\.mjs/);
    const backups=()=>readdirSync(home).filter(f=>f.includes('relay-backup')).length;assert.equal(backups(),2);
    run();assert.equal(backups(),2,'a second run changes nothing');
    writeFileSync(join(home,'settings.json'),'{broken');assert.throws(run);assert.equal(readFileSync(join(home,'settings.json'),'utf8'),'{broken');
  }finally{rmSync(home,{recursive:true});}
});
