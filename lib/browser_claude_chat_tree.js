'use strict';
// claude.ai /chat, never upgraded: the conversation's own chat tree as Chat Watch read it from the page
// (extensions/chat-watch/claude-chat-tree-main.js), the source of the browser-claude row's prompt, notes, final text, tool calls
// (Chat Watch 0.9.62) and retained history since claude.ai stopped sending /chat turns through /completion (the merged transport,
// first retained evidence 2026-11-04T08:17:55Z; live 2026-11-11 an old text-only chat still answers its tree same-origin). Content
// only: lifecycle stays the page DOM's (history_only, lifecycle_available false).
//   - Admitted only under the tab's current exact body consent (the revision its own /chat snapshot registered), never for a
//     chat bound to a workspace session (a bound chat is claude-cowork-browser's: one row per conversation), and the packet
//     re-checked by the extension's own normalizer (no settings, thinking, tool result content, attachments or files can be in it;
//     a reply's tool calls only as the projection states them: name, id, input JSON, clocks, the result's error state).
//   - One tree per conversation and tab: a later read of the same document replaces it; an older one is stale. A loss the page
//     states (its record turned out upgraded) drops it.
//   - Read back only while that consent holds (its revision and document), the chat is still unbound, and for the watch of that
//     exact local page; no read-age bound (the record is retained content, bound to the turn by its own message identities).
//   - Each reply's first settled read: the page's read clock (read_at) of the first accepted read whose tree states that reply with a
//     stop_reason, by the reply's uuid, kept for the conversation and tab across later reads and documents and read back beside the
//     tree (settled_read_at, for the tree's own replies). The feed adapter orders a re-arm by it (lib/browser_claude_chat_tree_adapter.js
//     olderThanArm): a feed poll sees only the newest read, which can be later than the one that first stated the reply settled.
//   - Every post the normalizer admits is noted in a STRUCTURAL post log (listPosts): what the store decided (accepted, stale,
//     revoked, refused and why) and the tree's shape (message uuids, clocks, text LENGTHS, stop reasons), NEVER its text, as the
//     /stream-body metadata log is kept (lib/browser_chat.js streamBodyMetaLog). The lane capture records it (GET
//     /api/browser-chats/claude-chat-tree-meta, token-gated; scripts/sessions/browser_chat_signal_session.js), so a recording holds
//     the body posts the served rows came from without holding the conversation.
const signals = require('../extensions/chat-watch/claude-chat-tree-signals');
const MAX_SCOPES = 100, STALE_MS = 75000, MAX_POSTS = 500, MAX_SETTLED = 200;
const POST_OUTCOMES = Object.freeze(['accepted', 'stale', 'revoked', 'refused']);
const REFUSALS = Object.freeze(['bound_chat', 'consent', 'clock', 'foreign_withdrawal']);

/** The tree's shape as the post log keeps it: identities, clocks and lengths, never a word of text. */
function treeShape(tree) {
  return { leaf: tree.leaf, turn_count: tree.turn_count, turns: tree.turns.map(t => ({ index: t.index,
    human: { uuid: t.human.uuid, created_at: t.human.created_at, text_length: t.human.text_length },
    assistant: t.assistant ? { uuid: t.assistant.uuid, created_at: t.assistant.created_at, end_at: t.assistant.end_at,
      stop_reason: t.assistant.stop_reason, text_length: t.assistant.text_length, text_blocks: t.assistant.text_blocks.length,
      ...(t.assistant.text_truncated ? { text_truncated: true } : {}) } : null })) };
}

function createBrowserClaudeChatTreeStore({ now = Date.now, getConsent, boundSession } = {}) {
  const scopes = new Map();
  const posts = [];
  let postSeq = 0;
  const key = (cid, tab) => JSON.stringify([cid, tab]);
  const call = (fn, ...args) => { try { return fn?.(...args); } catch (_) { return undefined; } };
  const bound = cid => { try { return !!boundSession?.(cid); } catch (_) { return true; } };
  function clear(cid, tab) { const scope = scopes.get(key(cid, tab)); if (scope) { scope.tree = null; scope.retired = true; } }
  // One normalized post and what the store decided about it (header). The reason of a refusal is one of REFUSALS.
  function note(p, outcome, reason = '') {
    posts.push({ seq: ++postSeq, received_at: new Date(now()).toISOString(), provider: 'claude', conversation_id: p.conversation_id,
      tab_id: p.tab_id, source_epoch: p.source_epoch, read_id: p.read_id, read_sequence: p.read_sequence, read_started_at: p.read_started_at,
      read_at: p.read_at, t: p.t, event_kind: p.event_kind, outcome, ...(reason ? { reason } : {}),
      ...(p.event_kind === 'source_loss' ? { loss_reason: p.reason } : { tree: treeShape(p.tree) }) });
    if (posts.length > MAX_POSTS) posts.splice(0, posts.length - MAX_POSTS);
  }
  function ingest(raw) {
    const p = signals.normalizePacket(raw, { requireTab: true });
    if (!p) return { ok: false, error: 'Exact claude.ai chat tree packet required' };
    const id = key(p.conversation_id, p.tab_id), old = scopes.get(id);
    if (bound(p.conversation_id)) {
      clear(p.conversation_id, p.tab_id); note(p, 'refused', 'bound_chat');
      return { ok: false, error: 'This conversation is served by its bound workspace session' };
    }
    const consent = call(getConsent, 'claude', p.conversation_id, p.tab_id);
    if (consent?.allowed !== true || consent.epoch !== p.body_source_epoch || typeof consent.source_key !== 'string' || !consent.source_key) {
      note(p, 'refused', 'consent'); return { ok: false, error: 'Current exact claude.ai body consent required' };
    }
    const clock = now();
    if (p.t > clock + 1000 || clock - p.t > STALE_MS) { note(p, 'refused', 'clock'); return { ok: false, error: 'Stale claude.ai chat tree read' }; }
    if (p.event_kind === 'source_loss') {
      if (!old || old.source !== p.source_epoch) { note(p, 'refused', 'foreign_withdrawal'); return { ok: false, error: 'Foreign claude.ai chat tree withdrawal' }; }
      clear(p.conversation_id, p.tab_id); note(p, 'revoked'); return { ok: true, revoked: true };
    }
    // A later read of the same page document supersedes; an earlier one never replaces it.
    if (old && !old.retired && old.source === p.source_epoch && old.epoch === p.body_source_epoch && p.read_sequence <= old.sequence) {
      note(p, 'stale'); return { ok: true, stale: true };
    }
    scopes.delete(id);
    // Each reply's first settled read (header), kept across this conversation and tab's later reads.
    const settled = old?.settled || new Map();
    for (const turn of p.tree.turns) {
      const uuid = turn.assistant && turn.assistant.stop_reason !== null ? turn.assistant.uuid : '';
      if (uuid && !(settled.get(uuid) <= p.read_at)) settled.set(uuid, p.read_at);
    }
    while (settled.size > MAX_SETTLED) settled.delete(settled.keys().next().value);
    scopes.set(id, { cid: p.conversation_id, tab: p.tab_id, url: p.url, source: p.source_epoch, epoch: p.body_source_epoch,
      sourceKey: consent.source_key, sequence: p.read_sequence, readId: p.read_id, readStartedAt: p.read_started_at, readAt: p.read_at,
      tree: p.tree, retired: false, settled });
    while (scopes.size > MAX_SCOPES) scopes.delete(scopes.keys().next().value);
    note(p, 'accepted');
    return { ok: true, accepted: p.tree.turns.length };
  }
  /** The post log, oldest first (copies: a caller cannot change it). Structural only (header). */
  function listPosts() { return posts.map(e => JSON.parse(JSON.stringify(e))); }
  function clearPosts() { posts.length = 0; }
  function read(cid, tab, watch = null) {
    const scope = scopes.get(key(cid, tab));
    if (!scope || scope.retired || !scope.tree) return null;
    if (watch && (watch.kind !== 'browser_chat' || watch.provider !== 'claude' || watch.surface && watch.surface !== 'chat'
      || watch.conversation_id !== cid || watch.tab_id !== tab || signals.pageChat(watch.url) !== cid
      || watch.source === 'ssh' || watch.host || watch.remote_host)) return null;
    if (bound(cid)) { clear(cid, tab); return null; }
    const consent = call(getConsent, 'claude', cid, tab);
    if (consent?.allowed !== true || consent.epoch !== scope.epoch || consent.source_key !== scope.sourceKey) { clear(cid, tab); return null; }
    const settled = {};
    for (const turn of scope.tree.turns) if (turn.assistant && scope.settled?.has(turn.assistant.uuid)) settled[turn.assistant.uuid] = scope.settled.get(turn.assistant.uuid);
    return { provider: 'claude', surface: 'chat', source: signals.SOURCE, conversation_id: cid, tab_id: tab, url: scope.url,
      body_source_epoch: scope.epoch, body_source_key: scope.sourceKey, source_epoch: scope.source, read_id: scope.readId,
      read_sequence: scope.sequence, read_started_at: scope.readStartedAt, read_at: scope.readAt, history_only: true, lifecycle_available: false,
      tree: JSON.parse(JSON.stringify(scope.tree)), settled_read_at: settled };
  }
  function removeTab(tab) { for (const [id, scope] of scopes) if (scope.tab === tab) scopes.delete(id); }
  return { ingest, read, clear, removeTab, listPosts, clearPosts };
}

module.exports = { createBrowserClaudeChatTreeStore, treeShape, SOURCE: signals.SOURCE, STALE_MS, MAX_POSTS, POST_OUTCOMES, REFUSALS };
