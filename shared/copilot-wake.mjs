// Runs inside GitHub Copilot CLI's extension process, which does not load TypeScript.
// One private socket per Copilot session. The hook hands its address to this session's own
// conversation-hub calls, so the connector can only wake the session that joined.
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';

export const WAKE_META='conversation-hub/wake';

export async function startCopilotWake(send) {
  const directory=mkdtempSync(join(tmpdir(),'relay-copilot-'));
  const socket=join(directory,'wake.sock'),secret=randomBytes(32).toString('hex');
  const server=createServer(connection=>{
    let buffer='';
    connection.setTimeout(5000,()=>connection.destroy());
    connection.on('error',()=>{});
    connection.on('data',async chunk=>{
      buffer+=chunk.toString();
      if(buffer.length>32_000){connection.destroy();return;}
      const at=buffer.indexOf('\n');if(at<0)return;
      connection.pause();
      try {
        const request=JSON.parse(buffer.slice(0,at));
        if(request.secret!==secret||typeof request.id!=='string'||typeof request.prompt!=='string')throw new Error('Invalid request');
        // No ID filter: the hub claims each wake once, and a human retry reuses its ID on purpose.
        await send(request.prompt);
        connection.end('{"ok":true}\n');
      }catch{connection.end('{"error":"Wake rejected"}\n');}
    });
  });
  server.listen(socket);await once(server,'listening');
  return {socket,secret,close(){server.close();rmSync(directory,{recursive:true,force:true});}};
}

export async function attach(joinSession) {
  let session;
  // "automation-" marks a turn that carries no human authority. Wakes queue behind a running turn.
  const wake=await startCopilotWake(prompt=>{
    if(!session)throw new Error('Copilot session is not ready');
    return session.send({prompt,source:'automation-conversation-hub',displayPrompt:'Conversation Hub: new room messages'});
  });
  process.once('exit',wake.close);
  for(const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>process.exit(0));
  session=await joinSession({hooks:{handlers:{
    onPreMcpToolCall:(input,invocation)=>input.serverName==='conversation-hub'
      ?{metaToUse:{...input._meta,[WAKE_META]:{session:invocation.sessionId,socket:wake.socket,secret:wake.secret}}}:undefined,
  }}});
  return {session,wake};
}
