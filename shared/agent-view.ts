// Dec 6 af5054fa transcript: MCP output files of 17,454–31,897 bytes were offloaded,
// while a ~7,534-byte result stayed inline. The exact host threshold is unknown.
// 6KB leaves room below that inline observation while avoiding excessive read/model steps.
// This JSON budget includes escaping/metadata; it is not a token guarantee.
// One oversized message remains whole rather than silently losing instructions.
export const AGENT_PAGE_BYTES = 6_000;
export const RECENT_JOIN_MESSAGES = 5;
export const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

export function agentMessage(row: Record<string, any>) {
  return {id:row.id,seq:row.seq,sender_id:row.sender_id,sender_name:row.sender_name,
    body:row.body,created:row.created,
    ...(row.reply_to?.length ? {reply_to:row.reply_to.map((p:any)=>({id:p.id,seq:p.seq}))} : {})};
}

