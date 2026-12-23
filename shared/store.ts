import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { MAX_BATCH } from './wake.ts';
import { AGENT_PAGE_BYTES, agentMessage, jsonBytes } from './agent-view.ts';

export type Row = Record<string, any>;
export class HubError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}
export const digest = (text: string) => createHash('sha256').update(text).digest('hex');
export function requireText(value: unknown, label: string, max = 120): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new HubError(`${label} must contain 1–${max} characters`);
  return value.trim();
}
export class Store {
  db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE,
        head INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0,
        created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS participants (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, token_hash TEXT NOT NULL,
        room_id TEXT REFERENCES rooms(id), epoch INTEGER NOT NULL DEFAULT 0,
        adapter TEXT NOT NULL DEFAULT 'manual'
      );
      CREATE TABLE IF NOT EXISTS cursors (
        participant_id TEXT REFERENCES participants(id), room_id TEXT REFERENCES rooms(id),
        seq INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(participant_id,room_id)
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), seq INTEGER NOT NULL,
        sender_id TEXT NOT NULL, sender_name TEXT NOT NULL, body TEXT NOT NULL,
        request_key TEXT NOT NULL, routing TEXT NOT NULL, created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(room_id,seq), UNIQUE(sender_id,request_key)
      );
      CREATE INDEX IF NOT EXISTS messages_room_seq ON messages(room_id,seq);
      CREATE TABLE IF NOT EXISTS message_replies (
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        parent_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        PRIMARY KEY(message_id,parent_id)
      );
      CREATE INDEX IF NOT EXISTS message_replies_parent ON message_replies(parent_id);
      CREATE TABLE IF NOT EXISTS invocations (
        id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES messages(id),
        participant_id TEXT NOT NULL REFERENCES participants(id), epoch INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', error TEXT, created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(message_id,participant_id)
      );
      CREATE INDEX IF NOT EXISTS invocations_recipient_status ON invocations(participant_id,status);
      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY, participant_id TEXT NOT NULL REFERENCES participants(id),
        room_id TEXT NOT NULL REFERENCES rooms(id), epoch INTEGER NOT NULL,
        from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY, participant_id TEXT NOT NULL REFERENCES participants(id),
        kind TEXT NOT NULL, room_id TEXT NOT NULL, room_name TEXT NOT NULL, epoch INTEGER NOT NULL,
        acknowledged INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS notifications_pending ON notifications(participant_id,acknowledged);
    `);
    // Rooms created before turn ordering existed have no order: recipients respond in parallel.
    if (!this.all('PRAGMA table_info(rooms)').some(c => c.name === 'turn_order')) this.run('ALTER TABLE rooms ADD COLUMN turn_order TEXT');
    // batch_id is the ID of the invocation that leads a wake; NULL until a request is first claimed.
    if (!this.all('PRAGMA table_info(invocations)').some(c => c.name === 'batch_id')) this.run('ALTER TABLE invocations ADD COLUMN batch_id TEXT');
    this.db.exec('CREATE INDEX IF NOT EXISTS invocations_batch ON invocations(batch_id)');
  }
  all(sql: string, ...args: any[]): Row[] { return this.db.prepare(sql).all(...args) as Row[]; }
  one(sql: string, ...args: any[]): Row | undefined { return this.db.prepare(sql).get(...args) as Row | undefined; }
  run(sql: string, ...args: any[]) { return this.db.prepare(sql).run(...args); }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  rooms() { return this.all('SELECT * FROM rooms ORDER BY created,id'); }
  room(id: string) { const r = this.one('SELECT * FROM rooms WHERE id=?', id); if (!r) throw new HubError('Conversation not found', 404); return r; }
  createRoom(name: unknown) {
    const clean = requireText(name, 'Conversation name');
    if (this.one('SELECT id FROM rooms WHERE name=?', clean)) throw new HubError('Conversation name already exists', 409);
    const id = randomUUID(); this.run('INSERT INTO rooms(id,name) VALUES(?,?)', id, clean); return this.room(id);
  }
  turnOrder(roomId: string): string[] { const raw = this.room(roomId).turn_order; return raw ? JSON.parse(raw) : []; }
  setTurnOrder(roomId: string, order: unknown) {
    return this.transaction(() => {
      this.room(roomId);
      if (!Array.isArray(order) || order.length > 50 || order.some(id => typeof id !== 'string')) throw new HubError('Turn order must be a list of participant IDs');
      if (new Set(order).size !== order.length) throw new HubError('Turn order lists a participant twice');
      const members = this.members(roomId);
      if (order.some(id => !members.some(p => p.id === id))) throw new HubError('Turn order may only list participants assigned to this room', 409);
      this.run('UPDATE rooms SET turn_order=? WHERE id=?', order.length ? JSON.stringify(order) : null, roomId);
      return this.room(roomId);
    });
  }
  // An ordered recipient waits until every earlier-ordered recipient of the same message has completed or been canceled.
  // failed/uncertain earlier turns keep blocking so the human can inspect and retry them. Unordered recipients never wait.
  waitingForTurn(job: Row, roomId: string) {
    const order = this.turnOrder(roomId), index = order.indexOf(job.participant_id);
    if (index <= 0) return false;
    const earlier = order.slice(0, index);
    return !!this.one(`SELECT id FROM invocations WHERE message_id=? AND participant_id IN (${earlier.map(() => '?').join(',')}) AND status NOT IN ('completed','canceled') LIMIT 1`, job.message_id, ...earlier);
  }
  register(name: unknown, role: unknown, adapter = 'manual') {
    if (!['manual','claude-channel','claude-bridge','codex-queue','codex-worker','agy-native','grok-monitor','copilot-extension','wait'].includes(adapter)) throw new HubError('Unknown adapter');
    if (typeof role !== 'string' || role.length > 240) throw new HubError('Role must be plain text, at most 240 characters');
    const id = randomUUID(), token = randomBytes(32).toString('hex');
    this.run('INSERT INTO participants(id,name,role,token_hash,adapter) VALUES(?,?,?,?,?)', id, requireText(name, 'Name'), role, digest(token), adapter);
    return { participant: this.participant(id), token };
  }
  deleteRoom(id:string) {
    return this.transaction(()=>{
      const room=this.room(id),members=this.members(id);
      for(const member of members){
        this.run('UPDATE participants SET room_id=NULL,epoch=epoch+1 WHERE id=?',member.id);
        this.run('INSERT INTO notifications(id,participant_id,kind,room_id,room_name,epoch) VALUES(?,?,?,?,?,?)',randomUUID(),member.id,'conversation_deleted',id,room.name,member.epoch+1);
      }
      this.run('DELETE FROM deliveries WHERE room_id=?',id);
      this.run('DELETE FROM cursors WHERE room_id=?',id);
      this.run('DELETE FROM invocations WHERE message_id IN (SELECT id FROM messages WHERE room_id=?)',id);
      this.run('DELETE FROM messages WHERE room_id=?',id);
      this.run('DELETE FROM rooms WHERE id=?',id);
      return {deleted:id,detached_agents:members.length};
    });
  }
  notifications(id:string) {return this.all('SELECT * FROM notifications WHERE participant_id=? AND acknowledged=0 ORDER BY created,id',id);}
  acknowledgeNotification(id:string,notificationId:string) {
    const event=this.one('SELECT id FROM notifications WHERE id=? AND participant_id=?',notificationId,id);
    if(!event)throw new HubError('Notification not found',404);
    this.run('UPDATE notifications SET acknowledged=1 WHERE id=?',notificationId);
    return {acknowledged:notificationId};
  }
  participant(id: string): Row {
    const p = this.one('SELECT id,name,role,room_id,epoch,adapter FROM participants WHERE id=?', id);
    if (!p) throw new HubError('Participant not found', 404); return p;
  }
  authenticate(token: string): Row {
    const p = this.one('SELECT id FROM participants WHERE token_hash=?', digest(token));
    if (!p) throw new HubError('Invalid agent credential', 401); return this.participant(p.id);
  }
  active(id: string, epoch: number): Row {
    const p = this.participant(id);
    if (!Number.isSafeInteger(epoch) || p.epoch !== epoch || !p.room_id) throw new HubError('Assignment changed or disconnected; refresh status', 409);
    return p;
  }
  assign(id: string, name: string | null, switchRoom = false, expectedEpoch?: number, recentMessages?: unknown) {
    if(recentMessages!==undefined&&(!Number.isSafeInteger(recentMessages)||(recentMessages as number)<0||(recentMessages as number)>50))throw new HubError('recent_messages must be an integer between 0 and 50');
    return this.transaction(() => {
      const p = this.participant(id);
      if (expectedEpoch !== undefined && p.epoch !== expectedEpoch) throw new HubError('Stale assignment', 409);
      const room = name === null ? null : this.one('SELECT * FROM rooms WHERE name=? OR id=?', name, name);
      if (name !== null && !room) throw new HubError('Create this conversation in the web app first', 404);
      const roomId = room?.id ?? null;
      if (p.room_id === roomId) return p;
      if (p.room_id && roomId && !switchRoom) throw new HubError('Already assigned. Use switch_conversation explicitly.', 409);
      this.run("UPDATE invocations SET status='canceled' WHERE participant_id=? AND status IN ('pending','notified','failed','uncertain')", id);
      this.run('DELETE FROM deliveries WHERE participant_id=?', id);
      this.run('UPDATE participants SET room_id=?,epoch=epoch+1 WHERE id=?', roomId, id);
      // A short join applies only when this identity has never had a cursor in this room.
      // Reconnects and room returns must retain every unread request and its original cursor.
      if (roomId) this.run('INSERT OR IGNORE INTO cursors(participant_id,room_id,seq) VALUES(?,?,?)', id, roomId,
        recentMessages===undefined?0:Math.max(0,room!.head-(recentMessages as number)));
      return this.participant(id);
    });
  }
  members(roomId: string) { return this.all('SELECT id,name,role,epoch,adapter FROM participants WHERE room_id=? ORDER BY name,id', roomId); }
  joinContext(id:string) {
    const p=this.participant(id),cursor=this.one('SELECT seq FROM cursors WHERE participant_id=? AND room_id=?',id,p.room_id)!;
    return {unread_after:cursor.seq,earlier_messages:cursor.seq,
      instructions:'Earlier messages remain available with read_history(after:0); follow next while has_more. Reconnecting never advances your unread cursor.'};
  }
  send(roomId: string, sender: { id: string; name: string }, body: unknown, recipients: unknown, all: boolean, requestKey: unknown, epoch?: number, replyTo:unknown=[], needsResponse:unknown=false):Row & {reply_to:Row[];woken:Row[]} {
    const text = requireText(body, 'Message', 16_000), key = requireText(requestKey, 'Request key', 100);
    if (!Array.isArray(recipients) || recipients.some(id => typeof id !== 'string')) throw new HubError('Recipients must be participant IDs');
    if(!Array.isArray(replyTo)||replyTo.length>20||replyTo.some(id=>typeof id!=='string'||!id))throw new HubError('reply_to must contain at most 20 message IDs');
    if (typeof needsResponse !== 'boolean') throw new HubError('needs_response must be true or false');
    const parentIds=[...new Set<string>(replyTo)].sort();
    // The human always wakes whoever they address. Agents must ask for it, so status updates cost nobody a turn.
    const wakes = sender.id === 'human' || needsResponse;
    const routing = JSON.stringify({all,recipients:all?[]:[...new Set(recipients)].sort(),...(sender.id === 'human' ? {} : {needs_response:needsResponse})});
    return this.transaction(() => {
      this.room(roomId);
      if (sender.id !== 'human') {
        const p = this.active(sender.id, epoch!);
        if (p.room_id !== roomId) throw new HubError('Not assigned to this conversation', 403);
      }
      const existing = this.one('SELECT * FROM messages WHERE sender_id=? AND request_key=?', sender.id, key);
      if (existing) {
        const previous=this.all('SELECT parent_id FROM message_replies WHERE message_id=? ORDER BY parent_id',existing.id).map(r=>r.parent_id);
        if (existing.room_id !== roomId || existing.body !== text || existing.routing !== routing || JSON.stringify(previous)!==JSON.stringify(parentIds)) throw new HubError('Request key reused for another message', 409);
        return {...existing,reply_to:this.replyContext(existing.id),woken:this.woken(existing.id)};
      }
      const parents=parentIds.map(id=>{
        const parent=this.one('SELECT id,sender_id FROM messages WHERE id=? AND room_id=?',id,roomId);
        if(!parent)throw new HubError('Reply targets must be existing messages in this conversation',400);
        return parent;
      });
      const members = this.members(roomId);
      const ids = [...new Set<string>(all ? members.map(p => p.id).filter(id => id !== sender.id) : recipients)];
      if (ids.some(id => !members.some(p => p.id === id))) throw new HubError('A recipient is no longer assigned to this room', 409);
      if (ids.includes(sender.id)) throw new HubError('Self-invocation is not supported');
      // Replies address authors still assigned here; never wake an agent in another room.
      for(const parent of parents)if(parent.sender_id!==sender.id&&members.some(p=>p.id===parent.sender_id)&&!ids.includes(parent.sender_id))ids.push(parent.sender_id);
      this.run('UPDATE rooms SET head=head+1 WHERE id=?', roomId);
      const seq = this.room(roomId).head, id = randomUUID();
      this.run('INSERT INTO messages(id,room_id,seq,sender_id,sender_name,body,request_key,routing) VALUES(?,?,?,?,?,?,?,?)', id, roomId, seq, sender.id, sender.name, text, key,routing);
      for(const parentId of parentIds)this.run('INSERT INTO message_replies(message_id,parent_id) VALUES(?,?)',id,parentId);
      if (wakes) for (const recipient of ids) {
        const p = members.find(p => p.id === recipient)!;
        this.run('INSERT INTO invocations(id,message_id,participant_id,epoch) VALUES(?,?,?,?)', randomUUID(), id, p.id, p.epoch);
      }
      return {...this.one('SELECT * FROM messages WHERE id=?', id)!,reply_to:this.replyContext(id),woken:this.woken(id)};
    });
  }
  woken(id: string) { return this.all('SELECT p.id,p.name FROM invocations i JOIN participants p ON p.id=i.participant_id WHERE i.message_id=? ORDER BY p.name,p.id', id).map(({id,name}) => ({id,name})); }
  replyContext(id:string) {return this.all(`SELECT p.id,p.seq,p.sender_id,p.sender_name,substr(p.body,1,240) AS excerpt
    FROM message_replies r JOIN messages p ON p.id=r.parent_id WHERE r.message_id=? ORDER BY p.seq`,id);}
  history(roomId: string, after = 0, through?: number, limit = 50) {
    const room = this.room(roomId);
    if (!Number.isSafeInteger(after) || after < 0 || (through !== undefined && (!Number.isSafeInteger(through) || through < 0))) throw new HubError('Invalid history position');
    const end = Math.min(through ?? room.head, room.head);
    const rows = this.all('SELECT * FROM messages WHERE room_id=? AND seq>? AND seq<=? ORDER BY seq LIMIT ?', roomId, after, end, Math.max(1,Math.min(100,limit)));
    const fetchedThrough=rows.at(-1)?.seq??after;
    // Named recipients stay visible as labels even when the message woke nobody.
    const mentions = this.all(`SELECT i.message_id,p.id,p.name FROM invocations i
      JOIN participants p ON p.id=i.participant_id JOIN messages m ON m.id=i.message_id
      WHERE m.room_id=?1 AND m.seq>?2 AND m.seq<=?3
      UNION SELECT m.id,p.id,p.name FROM messages m, json_each(m.routing,'$.recipients') r JOIN participants p ON p.id=r.value
      WHERE m.room_id=?1 AND m.seq>?2 AND m.seq<=?3 ORDER BY 3,2`,roomId,after,fetchedThrough);
    for (const message of rows) message.mentions=mentions.filter(p=>p.message_id===message.id).map(({id,name})=>({id,name}));
    const replies=this.all(`SELECT r.message_id,p.id,p.seq,p.sender_id,p.sender_name,substr(p.body,1,240) AS excerpt
      FROM message_replies r JOIN messages p ON p.id=r.parent_id JOIN messages m ON m.id=r.message_id
      WHERE m.room_id=? AND m.seq>? AND m.seq<=? ORDER BY p.seq`,roomId,after,fetchedThrough);
    for(const message of rows)message.reply_to=replies.filter(r=>r.message_id===message.id).map(({message_id,...parent})=>parent);
    const messages:Row[]=[];let bytes=0;
    for(const row of rows){
      const size=Buffer.byteLength(JSON.stringify(row),'utf8');
      if(messages.length&&bytes+size>32_000)break;
      messages.push(row);bytes+=size;
    }
    const next=messages.at(-1)?.seq??after;
    return { messages, next, through: end, has_more: next < end };
  }
  agentHistory(roomId:string,after=0,through?:number) {
    const source=this.history(roomId,after,through),messages:Row[]=[];
    // Reserve space for unread's epoch, room, receipt/ack fields and the MCP content envelope.
    const budget=AGENT_PAGE_BYTES-300;
    let overBudget=false;
    const page=()=>({messages,next:messages.at(-1)?.seq??after,through:source.through,
      has_more:(messages.at(-1)?.seq??after)<source.through,compact:true,...(overBudget?{over_budget:true}: {})});
    for(const row of source.messages){
      const message:Row=agentMessage(row);
      messages.push(message);
      if(jsonBytes(page())<=budget)continue;
      if(messages.length>1){messages.pop();break;}
      // Preserve the complete body even if a single message exceeds the requested budget.
      overBudget=true;
      break;
    }
    return page();
  }
  unread(id: string, epoch: number, through?: number, acknowledge = false, compact = false): Row & { messages: Row[] } {
    const p = this.active(id, epoch);
    const cursor = this.one('SELECT seq FROM cursors WHERE participant_id=? AND room_id=?', id, p.room_id)!.seq;
    const page = compact?this.agentHistory(p.room_id,cursor,through):this.history(p.room_id, cursor, through);
    // Opt-in: advance the cursor now and save the agent a separate acknowledge round-trip.
    if (acknowledge) {
      this.run('UPDATE cursors SET seq=MAX(seq,?) WHERE participant_id=? AND room_id=?', page.next, id, p.room_id);
      return { ...page, acknowledged_through: page.next, epoch, room_id: p.room_id };
    }
    const receipt = randomUUID();
    this.run('INSERT INTO deliveries VALUES(?,?,?,?,?,?)', receipt, id, p.room_id, epoch, cursor, page.next);
    return { ...page, receipt, epoch, room_id: p.room_id };
  }
  acknowledge(id: string, epoch: number, receipt: string) {
    return this.transaction(() => {
      const p = this.active(id, epoch);
      const d = this.one('SELECT * FROM deliveries WHERE id=? AND participant_id=? AND epoch=? AND room_id=?', receipt, id, epoch, p.room_id);
      if (!d) throw new HubError('Unknown or stale receipt', 409);
      this.run('UPDATE cursors SET seq=MAX(seq,?) WHERE participant_id=? AND room_id=?', d.to_seq, id, p.room_id);
      this.run('DELETE FROM deliveries WHERE participant_id=? AND room_id=? AND to_seq<=?', id, p.room_id, d.to_seq);
      return { acknowledged_through: d.to_seq };
    });
  }
  // The requests one wake covers, oldest first. A batch never skips ahead: it stops at the first request
  // still waiting for an earlier agent's turn. A retried batch is claimed again with exactly its original
  // members, so a reply to the old batch can never close a newer request.
  nextBatch(id: string, max = MAX_BATCH): Row[] {
    const p = this.participant(id);
    if (!p.room_id || this.room(p.room_id).paused) return [];
    if (this.one("SELECT id FROM invocations WHERE participant_id=? AND epoch=? AND status IN ('notified','uncertain')", id,p.epoch)) return [];
    const pending = this.all(`SELECT i.*,m.seq,m.room_id FROM invocations i JOIN messages m ON m.id=i.message_id
      WHERE i.participant_id=? AND i.epoch=? AND i.status='pending' AND m.room_id=? ORDER BY m.seq`, id,p.epoch,p.room_id);
    const retried = pending[0]?.batch_id;
    if (retried) {
      const members = pending.filter(job => job.batch_id === retried);
      return members.some(job => this.waitingForTurn(job, p.room_id)) ? [] : members;
    }
    const batch: Row[] = [];
    for (const job of pending) {
      if (batch.length >= max || job.batch_id || this.waitingForTurn(job, p.room_id)) break;
      batch.push(job);
    }
    return batch;
  }
  nextInvocation(id: string, max = MAX_BATCH): Row | undefined {
    const batch = this.nextBatch(id, max), lead = batch[0];
    if (!lead) return undefined;
    const cursor = this.one('SELECT seq FROM cursors WHERE participant_id=? AND room_id=?', id, lead.room_id)!.seq, requests = batch.map(job => job.seq);
    // The lead invocation's ID stands for the whole batch; through lets a later turn read replies posted by earlier turns.
    // Having read a request does not mean it was handled, so already-read ones are still listed.
    return { ...lead, through: this.room(lead.room_id).head, cursor, requests, already_read: requests.filter(seq => seq <= cursor) };
  }
  claim(id: string, epoch: number, max: unknown = MAX_BATCH): Row | null {
    if (!Number.isSafeInteger(max) || (max as number) < 1 || (max as number) > MAX_BATCH) throw new HubError(`max_requests must be between 1 and ${MAX_BATCH}`);
    return this.transaction(() => {
      this.active(id,epoch); const job = this.nextInvocation(id, max as number);
      if (!job) return null;
      const lead = job.batch_id ?? job.id;
      for (const member of this.nextBatch(id, max as number)) this.run("UPDATE invocations SET status='notified',batch_id=? WHERE id=?", lead, member.id);
      return { ...job, id: lead, batch_id: lead, status: 'notified' };
    });
  }
  // Throws unless finish() would succeed; lets send-and-complete reject before posting anything.
  checkFinish(id: string, epoch: number, invocationId: unknown) {
    const p = this.active(id,epoch);
    const job = this.one('SELECT i.*,m.seq FROM invocations i JOIN messages m ON m.id=i.message_id WHERE i.id=? AND i.participant_id=? AND i.epoch=? AND m.room_id=?', invocationId,id,epoch,p.room_id);
    if (!job || job.status !== 'notified' || (job.batch_id && job.batch_id !== job.id)) throw new HubError('Invocation is not active',409);
    const cursor = this.one('SELECT seq FROM cursors WHERE participant_id=? AND room_id=?',id,p.room_id)!.seq;
    const last = this.one('SELECT MAX(m.seq) AS seq FROM invocations i JOIN messages m ON m.id=i.message_id WHERE i.id=?1 OR i.batch_id=?1', job.id)!.seq;
    if (cursor < last) throw new HubError(`Read and acknowledge context through message #${last} first`,409);
  }
  finish(id: string, epoch: number, invocationId: string) {
    this.checkFinish(id,epoch,invocationId);
    this.run("UPDATE invocations SET status='completed' WHERE (id=?1 OR batch_id=?1) AND status='notified'", invocationId);
    return { completed: invocationId };
  }
  fail(id: string, epoch: number, invocationId: unknown, status: unknown, error: unknown) {
    this.active(id,epoch);
    if (status !== 'failed' && status !== 'uncertain') throw new HubError('Invalid failure status');
    // Only the wake's own ID matches (batch_id is NULL on wakes claimed before batching), so a batch never fails in part.
    const changed = this.run("UPDATE invocations SET status=?1,error=?2 WHERE (batch_id=?3 OR (id=?3 AND batch_id IS NULL)) AND participant_id=?4 AND epoch=?5 AND status='notified'",status,String(error).slice(0,500),invocationId as string,id,epoch).changes;
    if (!changed) throw new HubError('Invocation is not active',409);
    return { ok: true };
  }
  jobs(roomId: string): Row[] {
    return this.all(`SELECT i.id,i.message_id,i.participant_id,i.status,i.error,m.seq,p.name FROM invocations i JOIN messages m ON m.id=i.message_id JOIN participants p ON p.id=i.participant_id WHERE m.room_id=? ORDER BY m.seq DESC LIMIT 100`,roomId)
      .map(({message_id,...job}) => ({...job,waiting_for_turn:job.status==='pending'&&this.waitingForTurn({...job,message_id},roomId)}));
  }
  retry(id: string) {
    const job = this.one('SELECT i.*,m.room_id FROM invocations i JOIN messages m ON m.id=i.message_id WHERE i.id=?',id);
    if (!job) throw new HubError('Invocation not found',404);
    const p = this.active(job.participant_id,job.epoch);
    if (p.room_id !== job.room_id || !['failed','uncertain'].includes(job.status)) throw new HubError('Only failed or uncertain active-room invocations can be retried',409);
    // Retry the whole wake; batch_id is kept so the same requests are claimed together again.
    this.run("UPDATE invocations SET status='pending',error=NULL WHERE (id=?1 OR batch_id=?2) AND status IN ('failed','uncertain')",id,job.batch_id);
  }
  recover() { this.run("UPDATE invocations SET status='uncertain',error='Service restarted after notification; inspect the agent before retrying.' WHERE status='notified'"); }
  close() { this.db.close(); }
}
