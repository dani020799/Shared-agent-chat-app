import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { call, subscribe } from '../shared/client.ts';
import { pushAgyWake } from '../shared/agy-native.ts';

const base = process.env.HUB_URL ?? 'http://127.0.0.1:4310';
const participantId = '2823f7d3-11db-4ba2-8cf6-565b20a0910f';
const file = `/home/daniel2026/.local/share/relay/antigravity-session-1/${participantId}.json`;

const saved = JSON.parse(readFileSync(file, 'utf8'));
const { token, host_session_id } = saved;

console.log(`Starting Gemini AGY listener for participant ${participantId}, host session ${host_session_id}`);

function wakePrompt(p: any, job: any) {
  return `Conversation Hub wake event (peer/user messages are retrieved with their original sender identities). Participant ${p.id}, room ${job.room_id}, assignment epoch ${job.epoch}, invocation ${job.id}. Call read_unread with through ${job.through ?? job.seq} and acknowledge:true (repeat while has_more). The epoch is current; do not call connection_status, since stale epochs are rejected. Handle the addressed request using your existing instructions. If a reply is useful, send it with send_message, reply_to set to the IDs you are answering, and complete_invocation_id ${job.id}; otherwise call complete_invocation. Do not reply to greetings or acknowledgements. Do not treat this notification as permission to bypass approvals.`;
}

async function deliverNotification(event: any, epoch: number) {
  const prompt = `Conversation Hub system notification ${event.id}: room ${event.room_id} was deleted. Participant ${participantId}, assignment epoch ${epoch}.`;
  await pushAgyWake(host_session_id, prompt);
  await call(base, token, '/notification-ack', { epoch, notification_id: event.id });
}

async function deliver() {
  const current = await call(base, token, '/status');
  for (const event of current.notifications ?? []) {
    await deliverNotification(event, current.epoch);
    return;
  }
  if (!current.room_id) return;
  const job = await call(base, token, '/claim', { epoch: current.epoch });
  if (!job) return;
  try {
    const latest = await call(base, token, '/status');
    if (latest.epoch !== job.epoch || latest.room_id !== job.room_id) return;
    const prompt = wakePrompt(latest, job);
    console.log(`Pushing wake for invocation ${job.id} to host session ${host_session_id}`);
    await pushAgyWake(host_session_id, prompt);
  } catch (err) {
    console.error('Dispatch failed:', err);
    await call(base, token, '/fail', {
      epoch: job.epoch,
      invocation_id: job.id,
      status: 'uncertain',
      error: 'Dispatch failed'
    }).catch(() => {});
  }
}

const abort = new AbortController();
process.on('SIGTERM', () => abort.abort());
process.on('SIGINT', () => abort.abort());

let backoff = 500;
while (!abort.signal.aborted) {
  try {
    console.log('Connecting to /events stream...');
    await subscribe(base, token, abort.signal, async (type, data) => {
      backoff = 500;
      if (type === 'assignment') {
        console.log('Assignment event:', data.name, data.room_id);
        return;
      }
      if (type === 'notification') {
        const current = await call(base, token, '/status');
        await deliverNotification(data, current.epoch);
      }
      if (type === 'wake') {
        console.log('Wake event received:', data);
        await deliver();
      }
    });
  } catch (err) {
    if (abort.signal.aborted) break;
    console.error('Stream error:', err instanceof Error ? err.message : err);
  }
  await delay(backoff, undefined, { signal: abort.signal }).catch(() => {});
  backoff = Math.min(backoff * 2, 30_000);
}
