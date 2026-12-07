'use strict';

// ChatGPT Chat: a live read of one conversation once a follow-up turn has ended (2026-11-30, ChatGPT.app 26.1120.50957;
// Kaj, 2026-11-30: "Yes: add the Chat follow-up request, one GET per finished follow-up with the conversation id only,
// behind the ChatGPT opt-in box"). With the Work-cloud sub-agent status fetch (lib/chatgpt_subagent_turns_live.js) it is
// one of Orchestra's two requests to chatgpt.com. The tracker asks through it (lib/chatgpt_server_conversation_tracker.js,
// LIVE FOLLOW-UP READ) only for a Chat conversation whose bound turn has ended (Done or Cancelled) while the app's saved
// copy of the conversation (its HTTP-cache entry, lib/chatgpt_server_conversation_cache.js) was fetched before that turn
// began and so ends at an earlier turn.
//
// Why: when a follow-up turn of a Chat conversation ends, ChatGPT.app 26.1120.50957 (like 26.1016.62342) does not reload
// the conversation, so the saved copy Orchestra reads still ends at an earlier turn, and that turn's model, prompt, tools,
// notes and reply stay missing until the app reloads it by itself (1.7 to 33.4 minutes after the follow-up's row on eight
// of ten test runs, never on two: the known limit of 2026-11-29, docs/Maintenance/Megalist.md). The server holds the turn
// when it ends:
//   GET https://chatgpt.com/backend-api/conversation/<id>
// Probed 2026-11-30 (a maintenance lane, round 2: one request right at a Chat follow-up's end, with the login the Codex CLI
// and the ChatGPT app keep in ~/.codex/auth.json and the status fetch's headers; private evidence
// round2/server-probe/chat-followup/): HTTP 200 with the conversation's tree { conversation_id, current_node, mapping:
// { <node id>: { id, message, parent, children } }, ... } holding the follow-up's user message, its model_slug, its python
// call and the call's output, its thoughts, reasoning recap and final text, while the saved copy still ended at turn 1. No
// thinking effort and no token counts (as in a saved copy on that build; the context window comes from the app's model
// catalog, as for a saved copy). Each node's message has the saved copy's message shape, and the messages on the path from
// the tree's root to current_node, in order, are the conversation as the app shows it. They decode through the cache
// reader's own decoder (conversationFromMessages) to the same turns and tail as the app's own later reloaded copy of the
// probed conversation (checked 2026-11-30: equal decoded turns and tail; the saved copy adds a hidden system message and, on
// its final replies, widget metadata that states no widget, neither of which the decoder serves). The app itself loads a
// conversation with GET backend-api/conversations/<id>?num_turns=10&include_has_versions=true (its log names that request;
// it is the saved copy's own key); this module does not use it. It is the candidate to probe next: bounded to ten turns, it
// would also fit a long conversation whose whole tree is over MAX_BODY_CHARS, which this read cuts off (`body_too_large`),
// so that such a conversation's follow-ups fall back to the known limit.
//
// Rules (the status fetch's):
//  - One GET per call, to chatgpt.com only: the URL is built here from one validated conversation id, and a redirect is an
//    error, so the token never follows one. No retry inside a call. The body is read up to MAX_BODY_CHARS (a whole
//    conversation can be large) and the read is cut off there (`body_too_large`).
//  - The token is read from the file for each request, in memory only. Neither it nor the account id nor any header is
//    returned, stored, logged or put in an error. What is returned is the conversation's decoded facts, the very shape a
//    saved-copy read keeps (per-turn facts and the tail's lifecycle facts), never raw text beyond what such a read keeps.
//  - Per ended turn (the conversation and the turn id the caller names): one request; after an answer that does not hold
//    the turn (a failed, refused or rate-limited request, a body that is not this conversation, a copy the turn-end
//    selection does not admit for the caller's binding) at most one more, no earlier than RETRY_AFTER_MS after that answer
//    and after any back-off below; nothing after that. An admitted answer ends the turn's asking. This budget is kept in
//    memory only; the tracker asks only for a turn it saw running in its own process (LIVE FOLLOW-UP READ), so a turn
//    restored as finished after a restart is never asked again.
//  - Back-off, as the status fetch: after HTTP 429 or 5xx no request for RETRY_MIN_MS, doubling per consecutive such answer
//    up to RETRY_MAX_MS, or the answer's Retry-After seconds when longer, within the same cap; after a refused credential
//    (missing, expired, HTTP 401 or 403) no request for AUTH_BACKOFF_MS. A turn's request waits for them (nothing is asked
//    meanwhile, and no attempt is spent).
//  - Switch: the ChatGPT box of the Settings tab, the stored setting `chatgpt_subagent_status_optin`
//    (lib/vendor_request_optins.js) the status fetch uses too, which the caller gives as `isEnabled` (server.js) and which is
//    asked at every call, so ticking or unticking the box takes effect at the next read with no restart.
//    ORCHESTRA_LIVEFEED_CHATGPT_SUBAGENT_END set to 1/true/on/yes forces it on for dev boards and tests (the installed app
//    bakes no such variable in, lib/runtime_env.js), as does a caller's `enabled: true` (tests and the capture kit). Under
//    ORCHESTRA_TEST_MODE=1 it asks nothing unless both the fetch and the login file are injected, so a test never reaches
//    the network or the real home. Switched off, it reads nothing and makes no request; `enabled()` says which.

const os = require('os');
const path = require('path');
const { conversationFromMessages, selectTurnEnd, MAX_MESSAGES, TURN_END_LIVE_SOURCE } = require('./chatgpt_server_conversation_cache');
const { readCredential, boundedText, retryAfterMs, USER_AGENT, REQUEST_MS, AUTH_BACKOFF_MS, RETRY_MIN_MS, RETRY_MAX_MS, SWITCH }
  = require('./chatgpt_subagent_turns_live');

const CONVERSATION_URL = 'https://chatgpt.com/backend-api/conversation/';
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ON = /^(1|true|on|yes)$/i;
const MAX_BODY_CHARS = 4 * 1024 * 1024;
// The tree's nodes walked from current_node to the root, at most (a longer path is refused, never cut).
const MAX_NODES = 100000;
const MAX_ATTEMPTS = 2;
const RETRY_AFTER_MS = 30 * 1000;
const MAX_TURNS = 256;
const TURN_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;

/**
 * The conversation as the app shows it, from a live body (pure): the messages on the path from the tree's root to its
 * current_node, in order (the latest MAX_MESSAGES of them, the bound a saved copy's decode keeps), or null when the body
 * is not that shape (no tree, no current node in it, a node that names another id, a parent missing from the tree, a
 * loop, or a path longer than MAX_NODES).
 */
function mappingMessages(json) {
  const mapping = json && typeof json === 'object' && json.mapping && typeof json.mapping === 'object' && !Array.isArray(json.mapping)
    ? json.mapping : null;
  if (!mapping || typeof json.current_node !== 'string' || !Object.hasOwn(mapping, json.current_node)) return null;
  const path = [];
  const seen = new Set();
  for (let id = json.current_node; id !== null && id !== undefined;) {
    if (typeof id !== 'string' || seen.has(id) || !Object.hasOwn(mapping, id) || seen.size >= MAX_NODES) return null;
    seen.add(id);
    const node = mapping[id];
    if (!node || typeof node !== 'object' || (node.id !== undefined && node.id !== id)) return null;
    if (node.message !== null && node.message !== undefined) {
      if (typeof node.message !== 'object' || Array.isArray(node.message)) return null;
      path.push(node.message);
    }
    id = node.parent;
  }
  return path.reverse().slice(-MAX_MESSAGES);
}

/**
 * One live body for one conversation id (pure): `{ ok, error, conversation }`, the conversation decoded by the cache
 * reader's own decoder (conversationFromMessages) with `fetched_ms` the answer's own time (its Date header).
 */
function decodeConversationBody(text, id, fetchedMs) {
  let json;
  try { json = JSON.parse(text); } catch { return { ok: false, error: 'conversation_malformed' }; }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { ok: false, error: 'conversation_malformed' };
  if (json.conversation_id !== id) return { ok: false, error: 'conversation_foreign' };
  const messages = mappingMessages(json);
  if (!messages) return { ok: false, error: 'conversation_malformed' };
  return { ok: true, error: '', conversation: conversationFromMessages(id, fetchedMs, messages) };
}

function createChatGptConversationLiveReader(opts = {}) {
  const doFetch = opts.fetch || globalThis.fetch;
  const authFile = opts.authFile || path.join(os.homedir(), '.codex', 'auth.json');
  const now = opts.now || Date.now;
  const injected = typeof opts.fetch === 'function' && typeof opts.authFile === 'string';
  // The stored setting, asked now (header, Switch); a predicate that throws reads as off.
  const settingOn = () => {
    try { return typeof opts.isEnabled === 'function' && opts.isEnabled() === true; } catch { return false; }
  };
  const enabled = () => (opts.enabled === true || ON.test(process.env[SWITCH] || '') || settingOn())
    && (process.env.ORCHESTRA_TEST_MODE !== '1' || injected);
  const turns = new Map(); // "<conversation>\n<turn id>" -> { attempts, busy, done, next }
  let refusedAt = -Infinity;
  let retryAt = -Infinity;
  let retries = 0;
  let requests = 0;

  // One request: { error, conversation } (decoded facts only; never the token, a header or the body).
  async function request(id) {
    const credential = readCredential(authFile, now());
    if (credential.error) { refusedAt = now(); return { error: credential.error, conversation: null }; }
    const headers = { Accept: 'application/json', 'User-Agent': USER_AGENT, Authorization: `Bearer ${credential.token}` };
    if (credential.account) headers['ChatGPT-Account-Id'] = credential.account;
    let res;
    let text;
    requests += 1;
    try {
      res = await doFetch(`${CONVERSATION_URL}${id}`, { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(REQUEST_MS) });
      text = res.status === 200 ? await boundedText(res, MAX_BODY_CHARS) : '';
    } catch { return { error: 'request_failed', conversation: null }; }
    const status = Number.isSafeInteger(res.status) ? res.status : 0;
    if (status === 401 || status === 403) refusedAt = now();
    if (status === 429 || (status >= 500 && status <= 599)) {
      retries += 1;
      retryAt = now() + Math.min(RETRY_MAX_MS, Math.max(RETRY_MIN_MS * 2 ** (retries - 1), retryAfterMs(res)));
    } else retries = 0;
    if (status !== 200) {
      // Not read: the body is cancelled so the connection is released at once.
      try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch { /* already closed */ }
      return { error: `http_${status}`, conversation: null };
    }
    if (typeof text !== 'string') return { error: 'body_too_large', conversation: null };
    const fetched = Date.parse((res.headers && typeof res.headers.get === 'function' && res.headers.get('date')) || '') || now();
    const decoded = decodeConversationBody(text, id, fetched);
    return decoded.ok ? { error: '', conversation: decoded.conversation } : { error: decoded.error, conversation: null };
  }

  /**
   * One read of a conversation for one ended turn: `{ admitted, attempt, source, status: { available, error }, conversation
   * (decoded, or null), reason (the turn-end selection's refusal when not admitted) }`, or null when nothing was asked
   * (switched off, an id or turn id that is not one, a request for this turn in flight, the turn's answer already admitted,
   * its two attempts spent, or its next one not due yet: RETRY_AFTER_MS after a failed answer, or a back-off of the header).
   * `binding` (lib/chatgpt_server_conversation_cache.js turnEndBinding of the caller's evaluation) decides `admitted` by the
   * same selection a saved copy goes through.
   */
  async function read(id, { turnId = '', binding = null } = {}) {
    if (!enabled() || !ID.test(String(id || '')) || !TURN_ID.test(String(turnId || ''))) return null;
    const key = `${id}\n${turnId}`;
    const state = turns.get(key) || { attempts: 0, busy: false, done: false, next: -Infinity };
    if (state.busy || state.done || state.attempts >= MAX_ATTEMPTS) return null;
    if (now() < Math.max(state.next, retryAt, refusedAt + AUTH_BACKOFF_MS)) return null;
    turns.delete(key);
    turns.set(key, state);
    while (turns.size > MAX_TURNS) turns.delete(turns.keys().next().value);
    state.busy = true;
    state.attempts += 1;
    try {
      const out = await request(id);
      const selected = out.conversation && binding ? selectTurnEnd(out.conversation, binding) : null;
      const admitted = !!selected?.value;
      if (admitted) state.done = true;
      else state.next = now() + RETRY_AFTER_MS;
      return { admitted, attempt: state.attempts, source: TURN_END_LIVE_SOURCE, status: { available: !out.error, error: out.error },
        conversation: out.conversation, reason: admitted || out.error ? '' : selected ? selected.reason : 'no_binding' };
    } finally { state.busy = false; }
  }

  return { read, enabled, requests: () => requests };
}

module.exports = { createChatGptConversationLiveReader, mappingMessages, decodeConversationBody, CONVERSATION_URL, MAX_BODY_CHARS,
  MAX_ATTEMPTS, RETRY_AFTER_MS, SWITCH };
