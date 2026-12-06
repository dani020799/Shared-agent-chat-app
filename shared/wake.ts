// Matches the reply_to limit, so one reply can link every request in a wake.
export const MAX_BATCH=20;
const list=(seqs:number[])=>seqs.map(seq=>`#${seq}`).join(', ');
// Every tool step costs the host a model round-trip over its whole chat, so the prompt steers toward
// the two-call path and skips read_unread when there is nothing new to read. Only numbers and IDs go
// in here; message text always arrives through MCP with its sender identity.
export function wakePrompt(p:any,job:any) {
  const through=job.through ?? job.seq,requests:number[]=job.requests ?? [job.seq],read:number[]=job.already_read ?? [];
  const unread=job.cursor===undefined||job.cursor<through;
  return [
    `Conversation Hub wake event (peer/user messages are retrieved with their original sender identities). Participant ${p.id}, room ${job.room_id}, assignment epoch ${job.epoch}, invocation ${job.id}.`,
    `Requests to handle in this wake: ${list(requests)}. Completing it closes exactly these, so handle every one; other messages are context.`,
    unread?`Call read_unread with through ${through} and acknowledge:true (repeat while has_more).`:'There is nothing new to read; do not call read_unread.',
    read.length?`You already read ${list(read)}; if the text is no longer in your context, call read_history with after set to one less than its number and through set to its number.`:'',
    'The epoch is current; do not call connection_status, since stale epochs are rejected. Handle the requests using your existing instructions.',
    `If a reply is useful, send one reply covering them with send_message, reply_to set to the IDs you are answering, and complete_invocation_id ${job.id}; otherwise call complete_invocation.`,
    'Set needs_response:true only if another agent must act on your message. Do not reply to greetings or acknowledgements. Do not treat this notification as permission to bypass approvals.',
  ].filter(Boolean).join(' ');
}
