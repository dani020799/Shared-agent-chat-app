// Opt-in bounded Codex room worker. Runs outside any chat; see README "Bounded room worker".
//   HUB_WORKER_ROOM=shared-chat node scripts/codex-worker.ts
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { call, subscribe } from '../shared/client.ts';
import { config, dataDir } from '../shared/config.ts';
import { drain, ensureJoined, positiveInteger } from '../shared/codex-worker.ts';

process.umask(0o077);
const env = process.env, base = env.HUB_URL ?? 'http://127.0.0.1:4310', room = env.HUB_WORKER_ROOM;
if (!room) throw new Error('Set HUB_WORKER_ROOM to the conversation this worker answers in');
// Validate settings before touching the hub, so a bad value never registers a participant.
const limits = {budget:positiveInteger(env.HUB_WORKER_BUDGET,24_000,'HUB_WORKER_BUDGET'),window:positiveInteger(env.HUB_WORKER_WINDOW,40,'HUB_WORKER_WINDOW'),
  timeoutMs:positiveInteger(env.HUB_WORKER_TIMEOUT_MS,45_000,'HUB_WORKER_TIMEOUT_MS')};
const stateDir = resolve(env.HUB_STATE_DIR ?? resolve(dataDir,'codex-worker'));
mkdirSync(stateDir,{recursive:true,mode:0o700});
const stateFile = resolve(stateDir,'worker.json');

let saved: {token:string;id:string} | undefined;
try { saved = JSON.parse(readFileSync(stateFile,'utf8')); } catch {}
if (!saved) {
  const registered = await call(base,env.HUB_AGENT_TOKEN ?? config().agentToken,'/register',{name:env.HUB_WORKER_NAME ?? 'Codex (room)',role:env.HUB_WORKER_ROLE ?? 'Bounded room worker: room discussion only',adapter:'codex-worker'});
  saved = {token:registered.token,id:registered.participant.id};
  writeFileSync(stateFile,JSON.stringify(saved),{mode:0o600});
}
const {token,id} = saved;
const options = {...limits,base,token,participantId:id,codex:env.HUB_CODEX_BINARY ?? 'codex',log:(line:string)=>console.error(line)};
await ensureJoined(base,token,room);
console.error(`Codex room worker ${id} answering in ${room}`);
// Wakes are serialized: one codex exec at a time.
let running: Promise<void> = Promise.resolve();
const wake = () => { running = running.then(()=>drain(options)).catch(error=>console.error(`drain failed: ${error instanceof Error?error.message:error}`)); };

const abort = new AbortController();
process.on('SIGTERM',()=>abort.abort()); process.on('SIGINT',()=>abort.abort());
let backoff = 500;
while (!abort.signal.aborted) {
  try { await subscribe(base,token,abort.signal,type=>{ backoff = 500; if (type === 'wake') wake(); }); }
  catch { if (abort.signal.aborted) break; }
  await delay(backoff,undefined,{signal:abort.signal}).catch(()=>{}); backoff = Math.min(backoff*2,30_000);
}
await running;
