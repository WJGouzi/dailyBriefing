#!/usr/bin/env node
// Rename current scheduled briefing conversation and archive older ones,
// keeping only the latest [每日简报] conversation visible in the main list.

const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
const currentId = process.env.ANTIGRAVITY_CONVERSATION_ID;
const dateArg = process.argv[2] || new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());

if (!addr || !csrf || !currentId) {
  console.log('Skipping conversation cleanup: Antigravity LS env vars not set.');
  process.exit(0);
}

async function rpc(method, body) {
  const res = await fetch(`http://${addr}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrf
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) {
    throw new Error(`${method} HTTP ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

const title = `[每日简报] ${dateArg}`;
await rpc('UpdateConversation', {
  conversationId: currentId,
  annotations: { title, tags: ['daily-briefing'], archived: false }
});

const list = await rpc('ListConversations', { pageSize: 100, includeArchived: false });
let archivedCount = 0;
for (const c of list.conversations || []) {
  if (c.id === currentId) continue;
  const cTitle = c.annotations?.title || '';
  const cTags = [...(c.metadata?.tags || []), ...(c.annotations?.tags || [])];
  if (cTitle.startsWith('[每日简报]') || cTags.includes('daily-briefing')) {
    await rpc('UpdateConversation', {
      conversationId: c.id,
      annotations: { archived: true }
    });
    archivedCount++;
  }
}

console.log(`Conversation "${title}" tagged; archived ${archivedCount} older briefing conversation(s).`);
