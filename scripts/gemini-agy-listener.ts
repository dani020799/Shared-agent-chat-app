import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { call, subscribe } from '../shared/client.ts';
import { pushAgyWake } from '../shared/agy-native.ts';
import { MAX_BATCH, wakePrompt } from '../shared/wake.ts';

const base = process.env.HUB_URL ?? 'http://127.0.0.1:4310';
const participantId = '2823f7d3-11db-4ba2-8cf6-565b20a0910f';
const file = `/home/daniel2026/.local/share/relay/antigravity-session-1/${participantId}.json`;

const saved = JSON.parse(readFileSync(file, 'utf8'));
const { token, host_session_id } = saved;

console.log(`Starting Gemini AGY listener for participant ${participantId}, host session ${host_session_id}`);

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
  const job = await call(base, token, '/claim', { epoch: current.epoch, max_requests: MAX_BATCH });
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
