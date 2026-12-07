'use strict';

/*
 * agy_hook_delivery.js — one delivery per agy hook, whichever path brings it first.
 *
 * A remote agy-cli hook reaches Orchestra twice while the reverse tunnel is up: the hook script's
 * forwarder POSTs the stamped body to /api/gemini-hooks/event, and server.js polls the same hook's
 * block out of the remote hook-debug.log over ssh (lib/remote_gemini_hook_tracker.js). Both copies
 * used to be tapped into the hook event log, so the live feed served every tool start, tool end,
 * Stop and question gate twice, and a late poll copy could reopen a store generation the POST had
 * already closed. With the tunnel down the poll is the only path, and it fed the store alone: a
 * finished watch never re-armed on a follow-up (knownGaps ssh-hook-debug-poll-no-rearm).
 *
 * Identity. The hook script's stamp step gives every hook one source observation before it forwards
 * or logs anything: hook_event_name, agy_hook_source_observed_ms (the hook process's own wall clock)
 * and agy_hook_clock_source. The POST body carries them; the hook-debug block carries them on the
 * STAMP line, which names the sha256 of the raw PAYLOAD it stamped. The poll builds the same body
 * from that pair, so both copies share
 *   (machine, conversation, hook name, agy_hook_source_observed_ms, sha256 of the native payload)
 * where the native payload is the body without the keys the stamp step, the forwarder or a poll
 * adds. Two hooks of one conversation stamped in the same millisecond still differ by payload.
 *
 * Dedup. createGeminiHookIngest claims each stamped body before anything else sees it. The first
 * copy, by either path, is tapped, stored, re-armed and completed exactly as the POST route always
 * did; any later copy with the same identity is dropped whole. Bodies without a stamp are never
 * deduped: server-made signal bodies, POSTs from scripts installed before 2026-10-03, and hook-debug
 * blocks without a STAMP line. The poll delivers such a block as it did before W90 (tap and store
 * only: no re-arm, no completion), because its name comes from the block's HOOK line, which an
 * interleaved multi-write block can get wrong (review R14).
 *
 * Staleness (createAgyHookDeliveryDedup). A poll copy read while the reader is catching up (a read
 * that hit its size cap, or the first read after more than 10 s without a successful read) is
 * dropped as stale when the hook was written more than 30 minutes before it arrived. That age is
 * arrival time on the server's clock, minus the stamp on the machine's clock, minus the machine's
 * clock offset: the median of (arrival - stamp) over its last 15 prompt deliveries, i.e. every POST
 * and every poll copy read promptly (not catching up). Prompt deliveries are never judged stale (a
 * hook read within seconds of being written is live by construction), and only they update the
 * offset, so a backlog cannot shift it and one bad stamp cannot move a median of three or more.
 * Until a machine has 3 prompt deliveries its offset is unknown and nothing from it is judged stale
 * (one bad first stamp cannot make a seconds-old catching-up copy stale).
 * Known limit: the offset follows a real clock jump only as fast as the median moves. A machine
 * whose clock jumps 2 h forward has its median moved after 8 more prompt deliveries; a catching-up
 * copy written about 6 minutes before it arrives, but stamped before the jump, is then judged stale
 * (review R59). Prompt copies are never affected.
 * The dedup memory forgets an identity 31 minutes after its first copy ARRIVED (server clock), so a
 * copy of a forgotten hook is either judged stale or, if prompt, cannot be a copy of it.
 *
 * Order. Claims happen in arrival order. The POST copy then waits for the machine's sub-agent
 * refresh (an ssh read), while a later hook's poll copy needs none; so each machine's store,
 * re-arm and completion run in claim order: a delivery waits for the previous claimed delivery of
 * the same machine to finish (at most 5 s, so a hung ssh read cannot stall the machine's hooks).
 * Refreshes still run concurrently.
 *
 * Replay. Recordings made before W90 carry both copies, the poll copy in its old shape (the native
 * payload nested under `payload`, plus hook_debug_at). withoutLegacyAgyHookPollCopies drops an old
 * poll copy that has a POST copy of the same machine and native payload, as the deduplicated server
 * would have; an old poll copy with no POST copy is kept (it was the only delivery).
 */

const crypto = require('crypto');

const AGY_HOOK_CLOCK_SOURCE = 'hook-process-wall-clock';
// The hook script's frontend hints (lib/gemini_hook_script.js): set from the hook process's
// environment, removed when absent, never native input.
const AGY_HOOK_HINT_KEYS = Object.freeze(['agy_host_bundle_id', 'agy_vscode_host', 'agy_hub']);
const AGY_HOOK_HINT_RE = /^[A-Za-z0-9.-]{1,128}$/;
// Keys added to the native payload by the stamp step (name, clock, hints) and by the forwarder or
// the poll (remote_host). Everything else is the native payload.
const STAMP_DELIVERY_KEYS = new Set(['hook_event_name', 'agy_hook_source_observed_ms', 'agy_hook_clock_source',
  ...AGY_HOOK_HINT_KEYS, 'remote_host']);
// The pre-W90 poll copy also carried an event_name alias, source_kind, hook_debug_at and the nested payload.
const LEGACY_POLL_DELIVERY_KEYS = new Set([...STAMP_DELIVERY_KEYS, 'event_name', 'source_kind', 'hook_debug_at', 'payload']);

const DEFAULT_WINDOW_MS = 30 * 60 * 1000;
// The dedup memory outlives the stale window by a minute of arrival time (see Staleness above).
const MEMORY_MARGIN_MS = 60 * 1000;
const DEFAULT_MAX_ENTRIES = 20000;
const CLOCK_SAMPLES = 15;
// Below this many prompt samples a machine's offset is unknown and nothing from it is judged stale.
const MIN_CLOCK_SAMPLES = 3;
// How long a claimed delivery waits for the previous one of its machine before it applies anyway.
const DEFAULT_ORDER_WAIT_MS = 5000;

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function withoutKeys(body, keys) {
  const out = {};
  for (const [key, value] of Object.entries(body)) if (!keys.has(key)) out[key] = value;
  return out;
}

function stampedClock(body) {
  const ms = body?.agy_hook_source_observed_ms;
  return body?.agy_hook_clock_source === AGY_HOOK_CLOCK_SOURCE && Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

function conversationOf(body) {
  for (const key of ['conversationId', 'conversation_id']) {
    if (typeof body[key] === 'string' && body[key].trim()) return body[key].trim();
  }
  return '';
}

/**
 * The delivery identity of a stamped agy hook body, or null for a body without the hook script's
 * stamp (no dedup applies to it).
 * @returns {{ key: string, host: string, ms: number, name: string } | null}
 */
function agyHookDeliveryIdentity(body) {
  if (!isPlainObject(body)) return null;
  const ms = stampedClock(body);
  const name = typeof body.hook_event_name === 'string' ? body.hook_event_name.trim() : '';
  if (ms == null || !name) return null;
  const host = typeof body.remote_host === 'string' ? body.remote_host.trim() : '';
  const nativeDigest = sha256(stableStringify(withoutKeys(body, STAMP_DELIVERY_KEYS)));
  return { key: JSON.stringify([host, conversationOf(body), name, ms, nativeDigest]), host, ms, name };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

/**
 * createAgyHookDeliveryDedup — first copy wins, by identity; catching-up poll copies older than the
 * window are stale (see Staleness in the header).
 * claim(body, { via, prompt, nowMs }) → { accept, reason: 'first' | 'unstamped' | 'duplicate' | 'stale', identity?, age_ms? }
 *   via     'post' | 'poll'
 *   prompt  true when the copy was delivered promptly (default: true for a POST, false for a poll copy)
 *   nowMs   the arrival time on the server's clock (default: options.nowMs())
 */
function createAgyHookDeliveryDedup({ windowMs = DEFAULT_WINDOW_MS, maxEntries = DEFAULT_MAX_ENTRIES, nowMs = Date.now } = {}) {
  const seen = new Map(); // identity key -> arrival time (server clock) of the first copy
  const clocks = new Map(); // machine -> last CLOCK_SAMPLES prompt (arrival - stamp) values
  const stats = { first: 0, unstamped: 0, duplicate: 0, stale: 0, by_via: {} };
  let sinceSweep = 0;
  let lastSweepMs = 0;

  function sweep(now) {
    sinceSweep = 0;
    lastSweepMs = now;
    for (const [key, arrivedMs] of seen) if (arrivedMs < now - windowMs - MEMORY_MARGIN_MS) seen.delete(key);
    while (seen.size > maxEntries) seen.delete(seen.keys().next().value);
  }

  function count(via, reason) {
    stats[reason] += 1;
    const v = (stats.by_via[via] ||= { first: 0, unstamped: 0, duplicate: 0, stale: 0 });
    v[reason] += 1;
  }

  /**
   * The machine's clock offset (server minus machine, delivery delay included): the median of its
   * last CLOCK_SAMPLES prompt samples, or null (unknown) below MIN_CLOCK_SAMPLES of them.
   */
  function clockOffset(host) {
    const samples = clocks.get(host);
    return samples && samples.length >= MIN_CLOCK_SAMPLES ? median(samples) : null;
  }

  function sample(host, value) {
    const samples = clocks.get(host) || [];
    samples.push(value);
    while (samples.length > CLOCK_SAMPLES) samples.shift();
    clocks.set(host, samples);
  }

  function claim(body, { via = 'post', prompt = via !== 'poll', nowMs: at = undefined } = {}) {
    const now = Number.isFinite(at) ? at : nowMs();
    const identity = agyHookDeliveryIdentity(body);
    if (!identity) {
      count(via, 'unstamped');
      return { accept: true, reason: 'unstamped' };
    }
    if (prompt) sample(identity.host, now - identity.ms);
    if (seen.has(identity.key)) {
      count(via, 'duplicate');
      return { accept: false, reason: 'duplicate', identity };
    }
    if (!prompt) {
      const offset = clockOffset(identity.host);
      const age = offset == null ? null : now - identity.ms - offset;
      if (age != null && age > windowMs) {
        count(via, 'stale');
        return { accept: false, reason: 'stale', identity, age_ms: age };
      }
    }
    seen.set(identity.key, now);
    sinceSweep += 1;
    if (sinceSweep >= 256 || seen.size > maxEntries || now - lastSweepMs > MEMORY_MARGIN_MS) sweep(now);
    count(via, 'first');
    return { accept: true, reason: 'first', identity };
  }

  return { claim, stats, size: () => seen.size, clockOffset };
}

/*
 * createGeminiHookIngest — the one ingestion both deliveries share (the POST route's body, unchanged
 * for the first copy). All side effects are injected; server.js binds its real ones:
 *   hookEventLog                 raw tap (push('gemini', body))
 *   geminiHookStore              ingestEvent(body) → { ok, snapshot, error }
 *   refreshSubAgentCache(host)   async; the POST refreshes the machine's sub-agent ids per body
 *   applyResume(snapshot)        done→working re-arm (server.js applyGeminiHookResume, pre-bound)
 *   applyCompletion(snapshot)    server.js applyGeminiHookCompletion, pre-bound
 *   save()                       persist after a re-arm or completion (not awaited, as the POST did)
 *   trace(line)                  optional diagnostic sink: the first drop or first poll-first copy per
 *                                machine and kind (later ones are only counted in stats)
 *   traceEach(line)              optional per-delivery sink (live diagnosis), one line per claim:
 *                                [agy-hook-delivery] at=<ISO> via=<post|poll> <reason> name=<hook> stamp_ms=<ms|-> key=<12 hex|->[ host=<machine>]
 *                                (key: the first 12 hex of the sha256 of the delivery identity)
 *   orderWaitMs                  the longest a delivery waits for the previous one of its machine
 * ingest(body, { via, refreshSubAgents, prompt }) → { ok, deduped?, reason?, error?, resumed, completed, snapshot }
 * A poll copy without a stamp is applied store-only (tap and store, as before W90).
 */
function createGeminiHookIngest({
  hookEventLog,
  geminiHookStore,
  refreshSubAgentCache = async () => {},
  applyResume = () => 0,
  applyCompletion = () => 0,
  save = () => {},
  dedup = createAgyHookDeliveryDedup(),
  trace = null,
  traceEach = null,
  orderWaitMs = DEFAULT_ORDER_WAIT_MS,
} = {}) {
  const traced = new Set();
  const orderStats = { waits: 0, wait_timeouts: 0 };
  const lastApply = new Map(); // machine -> promise settled when its last claimed delivery has applied
  function traceOnce(key, line) {
    if (typeof trace !== 'function' || traced.has(key)) return;
    traced.add(key);
    trace(line);
  }
  // Take the machine's next turn: returns the previous delivery's promise (or null) and a release.
  function takeTurn(machine) {
    const previous = lastApply.get(machine) || null;
    let release;
    const mine = new Promise((resolve) => { release = resolve; });
    lastApply.set(machine, mine);
    return { previous, release: () => { release(); if (lastApply.get(machine) === mine) lastApply.delete(machine); } };
  }
  async function waitTurn(previous, machine) {
    if (!previous) return;
    orderStats.waits += 1;
    let timer;
    const timedOut = await Promise.race([
      previous.then(() => false),
      new Promise((resolve) => { timer = setTimeout(() => resolve(true), orderWaitMs); }),
    ]);
    clearTimeout(timer);
    if (timedOut) {
      orderStats.wait_timeouts += 1;
      traceOnce(`order-timeout:${machine}`, `[agy-hook-delivery] a delivery${machine ? ` from ${machine}` : ''} waited ${orderWaitMs} ms`
        + ' for the previous one (a slow sub-agent refresh) and was applied out of turn (first of its kind)');
    }
  }
  async function ingest(body, { via = 'post', refreshSubAgents = true, prompt = undefined } = {}) {
    if (!isPlainObject(body)) return { ok: false, error: 'invalid body', resumed: 0, completed: 0, snapshot: null };
    const claim = dedup.claim(body, { via, ...(prompt === undefined ? {} : { prompt }) });
    if (typeof traceEach === 'function') {
      traceEach(`[agy-hook-delivery] at=${new Date().toISOString()} via=${via} ${claim.reason}`
        + ` name=${claim.identity?.name || body.hook_event_name || '?'} stamp_ms=${claim.identity?.ms ?? '-'}`
        + ` key=${claim.identity ? sha256(claim.identity.key).slice(0, 12) : '-'}`
        + `${claim.identity?.host ? ` host=${claim.identity.host}` : ''}`);
    }
    if (!claim.accept) {
      traceOnce(`${via}:${claim.reason}:${claim.identity?.host || ''}`,
        `[agy-hook-delivery] dropped a ${claim.reason} ${via} copy of ${claim.identity?.name || 'a hook'}`
        + `${claim.identity?.host ? ` from ${claim.identity.host}` : ''} (first of its kind; later drops are counted, not logged)`);
      return { ok: true, deduped: true, reason: claim.reason, resumed: 0, completed: 0, snapshot: null };
    }
    if (via === 'poll' && claim.reason === 'first') {
      traceOnce(`poll:first:${claim.identity?.host || ''}`,
        `[agy-hook-delivery] a hook-debug poll copy arrived first${claim.identity?.host ? ` from ${claim.identity.host}` : ''}`
        + ' and was applied (first of its kind; later ones are counted, not logged)');
    }
    // A poll copy without a stamp: as before W90, tap and store only.
    const storeOnly = via === 'poll' && claim.reason === 'unstamped';
    const remoteHost = typeof body.remote_host === 'string' ? body.remote_host.trim() : '';
    const turn = takeTurn(remoteHost);
    try {
      if (hookEventLog) hookEventLog.push('gemini', body);
      if (remoteHost && refreshSubAgents) await refreshSubAgentCache(remoteHost);
      await waitTurn(turn.previous, remoteHost);
      const result = geminiHookStore.ingestEvent(body);
      if (!result || !result.ok) {
        return { ok: false, error: result?.error || 'ingest failed', resumed: 0, completed: 0, snapshot: null };
      }
      if (storeOnly) return { ok: true, storeOnly: true, resumed: 0, completed: 0, snapshot: result.snapshot };
      let resumed = 0;
      if (result.snapshot?.generating) resumed = applyResume(result.snapshot) || 0;
      const completed = applyCompletion(result.snapshot) || 0;
      if (resumed > 0 || completed > 0) save();
      return { ok: true, resumed, completed, snapshot: result.snapshot };
    } finally {
      turn.release();
    }
  }
  return { ingest, stats: dedup.stats, orderStats };
}

/**
 * The POST-equivalent body for one hook-debug PAYLOAD/STAMP pair: what the hook script's stamp step
 * built from the same raw payload, plus the forwarder's remote_host.
 * @param {object} native parsed raw PAYLOAD ({} when it was empty, invalid or not an object)
 * @param {object} stamp  validated STAMP line
 * @param {string} host   the machine (remote_host)
 */
function agyStampedHookBody(native, stamp, host) {
  const body = { ...(isPlainObject(native) ? native : {}) };
  if (typeof stamp.hook_event_name === 'string' && stamp.hook_event_name && stamp.hook_event_name !== 'unknown') {
    body.hook_event_name = stamp.hook_event_name;
  }
  body.agy_hook_source_observed_ms = stamp.agy_hook_source_observed_ms;
  body.agy_hook_clock_source = stamp.agy_hook_clock_source;
  for (const key of AGY_HOOK_HINT_KEYS) {
    delete body[key];
    if (typeof stamp[key] === 'string' && AGY_HOOK_HINT_RE.test(stamp[key])) body[key] = stamp[key];
  }
  if (host) body.remote_host = host;
  return body;
}

function isLegacyAgyHookPollCopy(body) {
  return isPlainObject(body) && Object.hasOwn(body, 'hook_debug_at') && isPlainObject(body.payload)
    && typeof body.remote_host === 'string' && body.remote_host !== '';
}

/**
 * Drop the pre-W90 poll copies of POSTed hooks. An old poll copy is a re-delivery when a POST copy
 * from the same machine carries the same native payload (every delivery-added key removed, the hook
 * name too: an interleaved block could mislabel it) from 10 s after it to 15 min before it. Old poll
 * copies carry no stamp, so this matches on content, not on one occurrence: the deduplicated server
 * drops every later copy of a hook, a re-read included (the July 2026 captures re-read the same
 * blocks up to three times). An old poll copy without such a POST copy is kept: it was the only
 * delivery. Returns the same array when nothing is dropped.
 */
function collapseLegacyAgyHookPollCopies(hookEvents, { earlyMs = 10_000, lateMs = 15 * 60_000 } = {}) {
  const events = Array.isArray(hookEvents) ? hookEvents : [];
  const legacy = [];
  const posts = new Map(); // machine + native payload -> POST copy times
  events.forEach((ev, index) => {
    const body = ev?.body;
    if (!isPlainObject(body) || typeof body.remote_host !== 'string' || !body.remote_host) return;
    const t = Number(ev.t_ms);
    if (isLegacyAgyHookPollCopy(body)) {
      legacy.push({ index, key: `${body.remote_host}\0${stableStringify(withoutKeys(body.payload, LEGACY_POLL_DELIVERY_KEYS))}`, t });
    } else if (typeof body.hook_event_name === 'string' && body.hook_event_name
      && !Object.hasOwn(body, 'payload') && !Object.hasOwn(body, 'hook_debug_at')) {
      const key = `${body.remote_host}\0${stableStringify(withoutKeys(body, LEGACY_POLL_DELIVERY_KEYS))}`;
      if (!posts.has(key)) posts.set(key, []);
      posts.get(key).push(t);
    }
  });
  if (!legacy.length || !posts.size) return events;
  const drop = new Set();
  for (const poll of legacy) {
    const times = posts.get(poll.key);
    if (!times) continue;
    const covered = times.some((t) => {
      if (!Number.isFinite(poll.t) || !Number.isFinite(t)) return true;
      const lag = poll.t - t;
      return lag >= -earlyMs && lag <= lateMs;
    });
    if (covered) drop.add(poll.index);
  }
  return drop.size ? events.filter((_, index) => !drop.has(index)) : events;
}

/**
 * A recording (or parallel bundle) whose hook_events no longer carry a pre-W90 poll copy of a POSTed
 * hook. The input is never mutated; it is returned as is when nothing changes.
 */
function withoutLegacyAgyHookPollCopies(rec) {
  if (!isPlainObject(rec)) return rec;
  let out = rec;
  if (Array.isArray(rec.hook_events)) {
    const collapsed = collapseLegacyAgyHookPollCopies(rec.hook_events);
    if (collapsed !== rec.hook_events) out = { ...out, hook_events: collapsed };
  }
  if (Array.isArray(rec.agents)) {
    const agents = rec.agents.map((leg) => withoutLegacyAgyHookPollCopies(leg));
    if (agents.some((leg, i) => leg !== rec.agents[i])) out = { ...out, agents };
  }
  return out;
}

/*
 * Local hook-debug envelope copies (W93). The recording conversion (scripts/tail_to_signal_recording.js
 * hookCandidates → agyHookDebugEvents) reads the local hook-debug.log tail and adds one envelope per
 * PAYLOAD line: { event_name, hook_event_name, payload: <native>, ...<native> } with no hook_debug_at
 * and no remote_host. Where the recorder also tapped the hook's POST, the recording holds the hook
 * twice; production's local feed and store see only the POST (nothing in server.js reads the local
 * hook-debug log), so replay drops an envelope that has a POST twin: a genuine hook body (a
 * hook_event_name and no `payload` key) with the same native payload (every delivery-added key
 * removed, the stamp and the hook name too: a pre-W90 interleaved block can mislabel it) from 10 s
 * after it to 15 min before it. The match is one to one (W93b): each POST absorbs at most one
 * envelope, a pair whose two copies both carry the hook stamp must share it, and a stamp match, then
 * the same hook name, then the nearest time wins. An envelope with no POST twin is kept: it is the
 * recording's only copy of that hook (older captures recorded hooks from the hook-debug tail alone).
 */
function isAgyHookDebugEnvelopeCopy(body) {
  return isPlainObject(body) && isPlainObject(body.payload) && typeof body.hook_event_name === 'string'
    && body.hook_event_name !== '' && body.event_name === body.hook_event_name
    && !Object.hasOwn(body, 'hook_debug_at') && !Object.hasOwn(body, 'remote_host');
}

// Offline copy reconciliation only. This verifies a payload join, never a live process
// attestation. Sanitized copies use a separate closed marker that live acquisition ignores.
function replayCopyPayloadHash(body) {
  const value = { ...body }; delete value.agy_hook_producer; delete value.agy_hook_replay_copy;
  return require('./agy_hook_producer').payloadHash(value);
}
function agyReplayCopyMetadata(body) {
  if (isAgyHookDebugEnvelopeCopy(body)) {
    const nested = agyReplayCopyMetadata(body.payload);
    if (nested !== undefined && Object.entries(body.payload).some(([k,v]) =>
      !['agy_hook_producer','agy_hook_replay_copy'].includes(k) && stableStringify(body[k]) !== stableStringify(v))) return null;
    if (['agy_hook_producer','agy_hook_replay_copy'].some(k => Object.hasOwn(body,k)
      && stableStringify(body[k]) !== stableStringify(body.payload[k]))) return null;
    return nested;
  }
  const producer = Object.hasOwn(body, 'agy_hook_producer'), replay = Object.hasOwn(body, 'agy_hook_replay_copy');
  if (!producer && !replay) return undefined;
  const r = producer ? body.agy_hook_producer : body.agy_hook_replay_copy;
  const replayKeys = 'conversation_id,hook_event_name,kind,observed_at_ms,payload_sha256,source_metadata_sha256,version';
  if (producer && replay || !isPlainObject(r) || r.version !== 1
    || r.kind !== (producer ? 'local-native-hook-ancestry' : 'sanitized-native-hook-payload-copy')
    || replay && Object.keys(r).sort().join(',') !== replayKeys
    || typeof r.conversation_id !== 'string' || !r.conversation_id
    || typeof r.hook_event_name !== 'string' || !r.hook_event_name
    || !Number.isSafeInteger(r.observed_at_ms) || r.observed_at_ms <= 0
    || r.hook_event_name !== body.hook_event_name || stampedClock(body) !== r.observed_at_ms
    || !/^[a-f0-9]{64}$/.test(r.payload_sha256 || '')
    || replay && !/^[a-f0-9]{64}$/.test(r.source_metadata_sha256 || '')
    || ['conversationId','conversation_id','session_id','sessionId'].some(k => Object.hasOwn(body,k) && body[k] !== r.conversation_id)
    || !['conversationId','conversation_id','session_id','sessionId'].some(k => body[k] === r.conversation_id)
    || ['host','hostId','host_id','remote_host','remoteHost','parentConversationId','parent_conversation_id','parent_thread_id','parentThreadId'].some(k => body[k])) return null;
  try { if (replayCopyPayloadHash(body) !== r.payload_sha256) return null; } catch { return null; }
  return r;
}
function sanitizeAgyReplayCopyMetadata(body, out) {
  const metadata = agyReplayCopyMetadata(body);
  if (metadata === undefined) return out;
  delete out.agy_hook_producer; delete out.agy_hook_replay_copy;
  // Refusal survives sanitization: a contradictory receipt must never become a match.
  if (!metadata) { out.agy_hook_replay_copy = { version: 1, kind: 'invalid-native-hook-payload-copy' }; return out; }
  if (isAgyHookDebugEnvelopeCopy(body)) { out.agy_hook_clock_source = out.payload.agy_hook_clock_source; return out; }
  out.agy_hook_clock_source = AGY_HOOK_CLOCK_SOURCE;
  out.agy_hook_replay_copy = { version: 1, kind: 'sanitized-native-hook-payload-copy',
    conversation_id: out.conversationId ?? out.conversation_id ?? out.session_id ?? out.sessionId,
    hook_event_name: out.hook_event_name, observed_at_ms: out.agy_hook_source_observed_ms,
    source_metadata_sha256: Object.hasOwn(body, 'agy_hook_producer') ? sha256(stableStringify(metadata)) : metadata.source_metadata_sha256,
    payload_sha256: replayCopyPayloadHash(out) };
  return out;
}

function collapseAgyHookDebugEnvelopeCopies(hookEvents, { earlyMs = 10_000, lateMs = 15 * 60_000 } = {}) {
  const events = Array.isArray(hookEvents) ? hookEvents : [];
  const stampOf = (o) => (Number.isFinite(Number(o?.agy_hook_source_observed_ms)) ? Number(o.agy_hook_source_observed_ms) : null);
  const envelopes = [];
  const posts = [];
  events.forEach((ev, index) => {
    const body = ev?.body;
    if (!isPlainObject(body)) return;
    const t = Number(ev.t_ms);
    const metadata = agyReplayCopyMetadata(body);
    if (metadata === null) return;
    const keys = metadata ? new Set([...LEGACY_POLL_DELIVERY_KEYS, 'agy_hook_producer', 'agy_hook_replay_copy']) : LEGACY_POLL_DELIVERY_KEYS;
    if (isAgyHookDebugEnvelopeCopy(body)) {
      const nestedMetadata = agyReplayCopyMetadata(body.payload);
      if (nestedMetadata === null) return;
      envelopes.push({ index, t, body, name: body.hook_event_name, stamp: stampOf(body.payload) ?? stampOf(body),
        metadata: metadata || nestedMetadata, key: stableStringify(withoutKeys(body.payload, keys)) });
    } else if (typeof body.hook_event_name === 'string' && body.hook_event_name && !Object.hasOwn(body, 'payload')) {
      posts.push({ index, t, body, name: body.hook_event_name, stamp: stampOf(body),
        metadata, key: stableStringify(withoutKeys(body, keys)) });
    }
  });
  if (!envelopes.length || !posts.length) return events;
  // Every envelope/POST pair that can be the same hook: the same native payload within the window,
  // and, when both carry the hook stamp, the same stamp.
  const byKey = new Map();
  for (const post of posts) {
    if (!byKey.has(post.key)) byKey.set(post.key, []);
    byKey.get(post.key).push(post);
  }
  const pairs = [];
  for (const envelope of envelopes) {
    for (const post of byKey.get(envelope.key) || []) {
      if ((envelope.metadata || post.metadata) && (!Number.isFinite(envelope.t) || !Number.isFinite(post.t)
        || envelope.name !== post.name || envelope.metadata && post.metadata
          && stableStringify(envelope.metadata) !== stableStringify(post.metadata)
        || Object.entries(envelope.body.payload).some(([k,v]) => !['agy_hook_producer','agy_hook_replay_copy'].includes(k)
          && stableStringify(envelope.body[k]) !== stableStringify(v))
        || [...AGY_HOOK_HINT_KEYS, 'agy_hook_clock_source'].some(k => envelope.body[k] != null && post.body[k] != null
          && envelope.body[k] !== post.body[k])
        || [envelope.body, envelope.body.payload].some(b => Object.hasOwn(b,'agy_hook_source_observed_ms')
          && !Number.isSafeInteger(b.agy_hook_source_observed_ms)))) continue;
      const dt = Number.isFinite(envelope.t) && Number.isFinite(post.t) ? envelope.t - post.t : 0;
      if (dt < -earlyMs || dt > lateMs) continue;
      const stamped = envelope.stamp != null && post.stamp != null;
      if (stamped && envelope.stamp !== post.stamp) continue;
      pairs.push({ envelope, post, stamped, sameName: envelope.name === post.name, gap: Math.abs(dt) });
    }
  }
  // One to one: a stamp match first, then the same hook name, then the nearest in time. Each POST
  // absorbs at most one envelope, so an envelope whose own POST is missing is kept even when another
  // hook with the same payload (a PreInvocation and its PostInvocation, say) was POSTed nearby.
  pairs.sort((a, b) => (b.stamped - a.stamped) || (b.sameName - a.sameName) || (a.gap - b.gap)
    || (a.envelope.index - b.envelope.index) || (a.post.index - b.post.index));
  const usedPosts = new Set();
  const drop = new Set();
  for (const { envelope, post } of pairs) {
    if (drop.has(envelope.index) || usedPosts.has(post.index)) continue;
    drop.add(envelope.index);
    usedPosts.add(post.index);
  }
  return drop.size ? events.filter((_, index) => !drop.has(index)) : events;
}

function isAgyRecording(rec) {
  return isPlainObject(rec) && (rec.provider === 'gemini' || rec.provider === 'gemini_cli'
    || /^agy-/.test(String(rec.bank_provider || '')));
}

/**
 * A recording (or parallel bundle) holding each agy hook as production received it: without a
 * pre-W90 SSH poll copy of a POSTed hook, and (agy recordings) without a local hook-debug envelope
 * copy of a POSTed hook. Never mutates its input; returns it unchanged when nothing is dropped.
 */
function withoutDuplicateAgyHookCopies(rec, { agy = isAgyRecording(rec) } = {}) {
  if (!isPlainObject(rec)) return rec;
  let out = rec;
  if (Array.isArray(rec.hook_events)) {
    let events = collapseLegacyAgyHookPollCopies(rec.hook_events);
    if (agy) events = collapseAgyHookDebugEnvelopeCopies(events);
    if (events !== rec.hook_events) out = { ...out, hook_events: events };
  }
  if (Array.isArray(rec.agents)) {
    const agents = rec.agents.map((leg) => withoutDuplicateAgyHookCopies(leg, { agy: agy || isAgyRecording(leg) }));
    if (agents.some((leg, i) => leg !== rec.agents[i])) out = { ...out, agents };
  }
  return out;
}

/*
 * Store-only bodies (W93). server.js applies the CLI-log, app DB and language-server cancel signal
 * through applyGeminiCancelSnapshot, which ingests agyAppCancelHookBody into the gemini hook store
 * and never pushes it into the hook-event log the live feed reads: production serves the cancel as
 * the watch's `cancelled` state, never as a feed stop. Recordings carry that body among their hook
 * events (the session writes it from its own cancel channel), so the live-feed replay must skip it;
 * the watch replay still ingests it into the store, as production does.
 */
function isStoreOnlyAgyBody(body) {
  return isPlainObject(body) && body.agy_cancel_hint === true;
}

/*
 * Hook-debug tool copies named by their own shape (W93b). Before W90 the hook script appended each
 * hook-debug block in several writes, so concurrent hooks interleaved and the block's HOOK line could
 * name another hook (review R14: 156 of 5,885 poll bodies). A recording made only from that log can
 * therefore hold a step's PostToolUse body under the name PreToolUse, which a feed replay serves as a
 * second start of the call, and the reverse. Production named those hooks from their POSTs. The
 * `error` key tells the two apart: every PostToolUse POST in the bank carries it (736 of 736) and no
 * PreToolUse POST does (0 of 647). So a hook-debug copy (an envelope or a pre-W90 poll copy) of a
 * tool call (stepIdx and toolCall) labelled PreToolUse or PostToolUse takes the name its shape gives.
 * Other labels and POST bodies are left as they are. Used by the live-feed replay only.
 */
function agyToolCopyNameFromShape(body) {
  if (!isPlainObject(body) || !(isAgyHookDebugEnvelopeCopy(body) || isLegacyAgyHookPollCopy(body))) return '';
  const name = body.hook_event_name;
  if (name !== 'PreToolUse' && name !== 'PostToolUse') return '';
  const tool = isPlainObject(body.toolCall) ? body.toolCall : null;
  const step = body.stepIdx ?? tool?.stepIdx;
  if (!tool || !Number.isSafeInteger(step)) return '';
  const byShape = Object.hasOwn(body, 'error') ? 'PostToolUse' : 'PreToolUse';
  return byShape === name ? '' : byShape;
}

function withAgyToolCopyNamesFromShape(hookEvents) {
  const events = Array.isArray(hookEvents) ? hookEvents : [];
  let changed = false;
  const out = events.map((ev) => {
    const name = agyToolCopyNameFromShape(ev?.body);
    if (!name) return ev;
    changed = true;
    return { ...ev, body: { ...ev.body, hook_event_name: name, event_name: name } };
  });
  return changed ? out : events;
}

module.exports = {
  AGY_HOOK_CLOCK_SOURCE,
  DEFAULT_WINDOW_MS,
  AGY_HOOK_HINT_KEYS,
  agyHookDeliveryIdentity,
  createAgyHookDeliveryDedup,
  createGeminiHookIngest,
  agyStampedHookBody,
  isLegacyAgyHookPollCopy,
  collapseLegacyAgyHookPollCopies,
  withoutLegacyAgyHookPollCopies,
  isAgyHookDebugEnvelopeCopy,
  collapseAgyHookDebugEnvelopeCopies,
  isAgyRecording,
  withoutDuplicateAgyHookCopies,
  isStoreOnlyAgyBody,
  agyToolCopyNameFromShape,
  withAgyToolCopyNamesFromShape,
  agyReplayCopyMetadata,
  sanitizeAgyReplayCopyMetadata,
};
