'use strict';

// ChatGPT Work cloud: a live read of one sub-agent's last turn (2026-11-29, ChatGPT.app 26.1120.50957; Kaj: "Try it. Don't
// add it if it's super complicated, doesn't work, or adds friction to the UX"). With the Chat follow-up read
// (lib/chatgpt_conversation_live.js, 2026-11-30, behind the same box) it is one of Orchestra's two requests to chatgpt.com.
// The tracker asks through it (lib/chatgpt_server_conversation_tracker.js, LIVE CHILD END) only for a Work-cloud
// sub-agent with a started record and no completed record after its parent's turn has ended.
//
// Why: a sub-agent still running when its parent's turn ends keeps running and finishes, but its end is recorded nowhere on
// this Mac and the app shows it Working forever. The app's own request states it:
//   GET https://chatgpt.com/backend-api/flora/subagent/thread/turns?conversationId=<parent>&threadId=<child>&limit=1
// Measured 2026-11-29 (five requests: four with the login, the last of them through this module, and one without) with the
// login the Codex CLI and the ChatGPT app keep in ~/.codex/auth.json (tokens.access_token, a 10-day token only the vendor's
// own client renews): HTTP 200 in 0.7-1.2 s with no challenge, the same body the app caches for a child the owner opened
// ({ data: [turn], nextCursor, backwardsCursor }, decoded by the cache reader's own childTurnOf); for the outlived child of
// run r2b-wc-ped-02: status 'completed', completedAt 3 s after its command's marker file, and its final reply. Without a
// credential: HTTP 401 { detail: { message } }. Not seen: the answer to an expired token (it falls under "neither" below).
//
// Measured again 2026-11-29 (runner 3, runs r3-wc-run-01 and r3-wc-run-02, private evidence round2/wc-running/): while the
// sub-agent still runs the answer is HTTP 200 with its one turn { id, rootTurnId, status 'inProgress', startedAt, error null,
// items [], itemsView } and NO completedAt or durationMs (seven answers over 3.5 minutes, the same turn id as its later
// completed answer); a sub-agent its parent stopped answers status 'interrupted' with completedAt and durationMs, error null
// and no items (its shell command went on running on this Mac, as background work does).
//
// Rules:
//  - One GET per call, to chatgpt.com only: the URL is built here from two validated ids (the conversation and the child
//    thread, as the app sends them) and a redirect is an error, so the token never follows one. No retry inside a call. The
//    body is read up to MAX_BODY_CHARS and the read is cut off there.
//  - The token is read from the file for each request, in memory only. Neither it nor the account id nor any header is
//    returned, stored, logged or put in an error; what is returned is the turn's decoded facts, the shape a recording
//    already keeps for a cached child read.
//  - Three verdicts (`ended`, `running`, neither), never a state of their own; the caller (the tracker's hold, LIVE CHILD
//    END) decides what the row and the lane show:
//      ended    a completed turn with no error and a completion time, or an interrupted one (`interrupted: true`, also with
//               a completion time and no error), which began no earlier than CHILD_SKEW_MS before the child's started
//               record (`startedMs`) and which the response's own Date covers (no earlier than FRESH_SKEW_MS before the
//               completion: the selection's rules, so the reader never stops on an answer the selection refuses);
//      running  a turn with status 'inProgress', no error and no completion time, which began no earlier than CHILD_SKEW_MS
//               before the child's started record (the only running answer seen);
//      neither  every other answer (another status, an earlier turn, no turn, a failed or refused request, a redirect, any
//               other body), with its reason; also, with no request, `switched_off`, `invalid_id` and `given_up`, so a
//               caller that waits on this reader always gets a last answer and never waits on silence.
//  - A polling budget, not a state rule: `null` (nothing asked) for a request in flight for that sub-agent, inside its
//    interval (RUNNING_INTERVAL_MS while that sub-agent's last answer was running, at any age, so a held row is released
//    within it of the sub-agent's own end (2026-11-30, inside the replay grade's 30 s); otherwise MIN_INTERVAL_MS, and from
//    SLOW_AFTER_MS after the parent's turn ended (`sinceMs`) SLOW_INTERVAL_MS), within
//    STAGGER_MS of the last request for another sub-agent, or inside the back-off after a rate limit or server error (HTTP
//    429 or 5xx: RETRY_MIN_MS doubling per consecutive such answer up to RETRY_MAX_MS, or the answer's Retry-After seconds
//    when longer, within the same cap; a sub-agent never asked yet is answered `rate_backoff` there instead, with no request). From
//    GIVE_UP_MS after the parent's turn ended every call is `given_up`, with no
//    request. After a refused credential (missing, expired, HTTP 401 or 403) no request at all for AUTH_BACKOFF_MS
//    (`credential_backoff`). Once an end was read it is returned again with no request.
//  - Switch (Kaj, 2026-11-29, "Opt in", then "every request to a vendor's server is opt-in"): off unless switched on in the
//    Settings tab, the stored setting `chatgpt_subagent_status_optin` (lib/vendor_request_optins.js), which the caller
//    gives as `isEnabled` (server.js) and which is asked at every `enabled()`, so ticking or unticking the box takes effect
//    at the next read with no restart. ORCHESTRA_LIVEFEED_CHATGPT_SUBAGENT_END set to 1/true/on/yes forces it on for dev
//    boards and tests (the installed app bakes no such variable in, lib/runtime_env.js), as does a caller's `enabled:
//    true` (tests). Under ORCHESTRA_TEST_MODE=1 it asks nothing unless both the fetch and the login file are injected, so
//    a test never reaches the network or the real home. Switched off, it reads nothing and makes no request and every
//    read answers `switched_off` (final for the tracker's hold, so a held row is released, never stranded at Working);
//    `enabled()` says which.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { SUBAGENT_TURNS_URL, childTurnOf, CHILD_SKEW_MS, FRESH_SKEW_MS, CHILD_END_LIVE_SOURCE } = require('./chatgpt_server_conversation_cache');
const { VENDOR_REQUEST_OPTINS, CHATGPT_SUBAGENT_STATUS_OPTIN } = require('./vendor_request_optins');

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const JWT = /^[\w-]+\.[\w-]+\.[\w-]+$/;
const ACCOUNT_CLAIM = 'https://api.openai.com/auth';
const USER_AGENT = 'Orchestra (macOS)';
// The variable that forces the switch on (header): ORCHESTRA_LIVEFEED_CHATGPT_SUBAGENT_END.
const SWITCH = VENDOR_REQUEST_OPTINS[CHATGPT_SUBAGENT_STATUS_OPTIN];
const ON = /^(1|true|on|yes)$/i;
const MIN_INTERVAL_MS = 30 * 1000;
const RUNNING_INTERVAL_MS = 15 * 1000;
const SLOW_AFTER_MS = 10 * 60 * 1000;
const SLOW_INTERVAL_MS = 5 * 60 * 1000;
const GIVE_UP_MS = 6 * 60 * 60 * 1000;
const AUTH_BACKOFF_MS = 10 * 60 * 1000;
const EXPIRY_MARGIN_MS = 60 * 1000;
const REQUEST_MS = 10 * 1000;
const MAX_BODY_CHARS = 1024 * 1024;
const MAX_CHILDREN = 256;
const STAGGER_MS = 2 * 1000;
const RETRY_MIN_MS = 60 * 1000;
const RETRY_MAX_MS = 5 * 60 * 1000;
const RUNNING_STATUS = 'inProgress';
const INTERRUPTED_STATUS = 'interrupted';

// The bearer token of the vendor's login file and the account its own claims name: { token, account } or { error }. Shared
// with lib/chatgpt_conversation_live.js (the same login, the same rules).
function readCredential(file, nowMs) {
  let token = '';
  let claims = null;
  try {
    token = JSON.parse(fs.readFileSync(file, 'utf8')).tokens.access_token;
    claims = JWT.test(token) ? JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) : null;
  } catch { claims = null; }
  if (!claims || typeof claims !== 'object') return { error: 'credential_missing' };
  if (!Number.isFinite(claims.exp) || claims.exp * 1000 < nowMs + EXPIRY_MARGIN_MS) return { error: 'credential_expired' };
  const account = claims[ACCOUNT_CLAIM] && claims[ACCOUNT_CLAIM].chatgpt_account_id;
  return { token, account: typeof account === 'string' && /^[\w-]{1,64}$/.test(account) ? account : '' };
}

// A 200 body's one turn as the cache reader decodes it (limit=1): null when it holds none, undefined when it is not that shape.
function turnOfBody(text) {
  try {
    const json = text.length <= MAX_BODY_CHARS ? JSON.parse(text) : null;
    if (!json || typeof json !== 'object' || !Array.isArray(json.data) || json.data.length > 1) return undefined;
    return json.data.length ? childTurnOf(json.data[0]) : null;
  } catch { return undefined; }
}

// The body as text, read no further than `max` characters (MAX_BODY_CHARS unless given; undefined beyond it, the stream is
// cancelled there). Shared with lib/chatgpt_conversation_live.js.
async function boundedText(res, max = MAX_BODY_CHARS) {
  const stream = res && res.body && typeof res.body.getReader === 'function' ? res.body : null;
  if (!stream) {
    const text = await res.text();
    return typeof text === 'string' && text.length <= max ? text : undefined;
  }
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.length > max) { try { await reader.cancel(); } catch { /* already closed */ } return undefined; }
  }
  return text + decoder.decode();
}

// A Retry-After header in seconds, as milliseconds (0 when absent or not a number of seconds).
function retryAfterMs(res) {
  const value = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
  return /^\d{1,6}$/.test(String(value || '').trim()) ? Number(value) * 1000 : 0;
}

function createChatGptSubagentTurnsLiveReader(opts = {}) {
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
  const children = new Map(); // "<conversation>\n<child>\n<child start>" -> { at, busy, end, running }
  let refusedAt = -Infinity;
  let lastRequestAt = -Infinity;
  let lastRequestKey = '';
  let retryAt = -Infinity;
  let retries = 0;
  let requests = 0;
  const answer = (ended, error, child = null, extra = {}) => ({ ended, running: false, source: CHILD_END_LIVE_SOURCE,
    status: { available: !error, error }, child, ...extra });

  async function request(id, threadId, startedMs) {
    if (now() - refusedAt < AUTH_BACKOFF_MS) return answer(false, 'credential_backoff');
    const credential = readCredential(authFile, now());
    if (credential.error) { refusedAt = now(); return answer(false, credential.error); }
    const headers = { Accept: 'application/json', 'User-Agent': USER_AGENT, Authorization: `Bearer ${credential.token}` };
    if (credential.account) headers['ChatGPT-Account-Id'] = credential.account;
    let res;
    let text;
    requests += 1;
    try {
      res = await doFetch(`${SUBAGENT_TURNS_URL}?conversationId=${id}&threadId=${threadId}&limit=1`,
        { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(REQUEST_MS) });
      text = res.status === 200 ? await boundedText(res) : '';
    } catch { return answer(false, 'request_failed'); }
    const status = Number.isSafeInteger(res.status) ? res.status : 0;
    if (status === 401 || status === 403) refusedAt = now();
    if (status === 429 || (status >= 500 && status <= 599)) {
      retries += 1;
      retryAt = now() + Math.min(RETRY_MAX_MS, Math.max(RETRY_MIN_MS * 2 ** (retries - 1), retryAfterMs(res)));
    } else retries = 0;
    if (status !== 200) {
      // Not read: the body is cancelled so the connection is released at once.
      try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch { /* already closed */ }
      return answer(false, `http_${status}`);
    }
    const turn = text === undefined ? undefined : turnOfBody(text);
    if (turn === undefined) return answer(false, 'turns_malformed');
    const fetched = Date.parse((res.headers && typeof res.headers.get === 'function' && res.headers.get('date')) || '') || now();
    const own = !!turn && turn.started_ms > 0 && !turn.error && !(startedMs > 0 && turn.started_ms < startedMs - CHILD_SKEW_MS);
    const finished = own && (turn.status === 'completed' || turn.status === INTERRUPTED_STATUS) && turn.completed_ms >= turn.started_ms
      && fetched >= turn.completed_ms - FRESH_SKEW_MS;
    const running = own && turn.status === RUNNING_STATUS && !(turn.completed_ms > 0);
    const child = { id, thread_id: threadId, fetched_ms: fetched, turn };
    if (finished) return answer(true, '', child, turn.status === INTERRUPTED_STATUS ? { interrupted: true } : {});
    return answer(false, running ? '' : 'turn_not_running', child, { running });
  }

  /**
   * One sub-agent's last turn: `{ ended, source, status: { available, error }, child: { id, thread_id, fetched_ms (the
   * response's Date), turn } | null }`, or null when nothing was asked (switched off, an id that is not one, a request for
   * this sub-agent in flight, or the budget in the header). `startedMs` is the child's started record, `sinceMs` the end of
   * its parent's turn. Once an end was read it is returned again with no request.
   */
  async function read(id, threadId, { sinceMs = 0, startedMs = 0 } = {}) {
    if (!enabled()) return answer(false, 'switched_off');
    if (!ID.test(String(id || '')) || !ID.test(String(threadId || ''))) return answer(false, 'invalid_id');
    const started = Number.isSafeInteger(startedMs) && startedMs > 0 ? startedMs : 0;
    const key = `${id}\n${threadId}\n${started}`;
    const state = children.get(key) || { at: -Infinity, busy: false, end: null, running: false };
    if (state.end) return state.end;
    const age = Number.isSafeInteger(sinceMs) && sinceMs > 0 ? now() - sinceMs : 0;
    if (age >= GIVE_UP_MS) return answer(false, 'given_up');
    const interval = state.running ? RUNNING_INTERVAL_MS : age >= SLOW_AFTER_MS ? SLOW_INTERVAL_MS : MIN_INTERVAL_MS;
    // A sub-agent never asked yet, inside the back-off: answered at once, so a caller waiting on its first answer is not held
    // for the back-off (no request is made).
    if (now() < retryAt && state.at === -Infinity && !state.busy) {
      state.at = now();
      children.set(key, state);
      while (children.size > MAX_CHILDREN) children.delete(children.keys().next().value);
      return answer(false, 'rate_backoff');
    }
    if (state.busy || now() - state.at < interval || now() < retryAt
      || (lastRequestKey !== key && now() - lastRequestAt < STAGGER_MS)) return null;
    children.delete(key);
    children.set(key, state);
    while (children.size > MAX_CHILDREN) children.delete(children.keys().next().value);
    state.busy = true;
    state.at = now();
    lastRequestAt = now();
    lastRequestKey = key;
    try {
      const result = await request(id, threadId, started);
      if (result.ended) state.end = result;
      state.running = result.running === true;
      return result;
    } finally { state.busy = false; }
  }

  return { read, enabled, requests: () => requests };
}

module.exports = { createChatGptSubagentTurnsLiveReader, SUBAGENT_TURNS_LIVE_SOURCE: CHILD_END_LIVE_SOURCE, SWITCH,
  MIN_INTERVAL_MS, RUNNING_INTERVAL_MS, SLOW_AFTER_MS, SLOW_INTERVAL_MS, GIVE_UP_MS, AUTH_BACKOFF_MS, STAGGER_MS, RETRY_MIN_MS,
  RETRY_MAX_MS, MAX_BODY_CHARS, REQUEST_MS, USER_AGENT, readCredential, boundedText, retryAfterMs };
