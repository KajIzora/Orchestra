'use strict';

/*
 * live_feed_stats/grok.js — U11 reader for grok-cli (local and over ssh).
 *
 * Grok writes `signals.json` in the session directory at the end of each turn (research-other.md:
 * ≤ 0.3 s after the turn's last events.jsonl write). Two of its fields are the context meter:
 *   contextTokensUsed    tokens in context (Grok's own count — not usage.json's input tokens)
 *   contextWindowTokens  the model's window (500,000 on grok-4.x)
 * Nothing is stated before a session's first turn ends. Grok states no session or weekly limits
 * per session (account credits appear only in a sporadic log line — a known gap), so a Grok usage
 * reading is context only. Effort is already served from summary.json `reasoning_effort` (the grok
 * live adapter's meta row) and is not read here.
 *
 * Reading: the grok live adapter (lib/grok_live_adapter.js) passes the parsed file — locally from
 * readGrokSignalsFile below, over ssh from the snapshot the remote reader already fetches (one
 * bounded read inside the same ssh command; lib/remote_grok_tracker.js). Only the two numbers and
 * the file time ever leave either reader.
 *
 * LATEST TURN TOKENS (grok 1.0.62, 2026-10-26). At the end of every native turn grok appends one
 * `_x.ai/session/update` record to the session's updates.jsonl: params.update { sessionUpdate:
 * 'turn_completed', prompt_id, stop_reason, usage?: { inputTokens, outputTokens, totalTokens,
 * cachedReadTokens, cacheCreationTokens, reasoningTokens, modelCalls, apiDurationMs, costUsdTicks?,
 * modelUsage, numTurns, usageIsIncomplete? }, elapsed_ms }, params._meta.agentTimestampMs. It is the
 * turn's OWN model calls (measured read-only: 121 turn_completed records in 87 sessions;
 * totalTokens = inputTokens + outputTokens on all 111 with usage, inputTokens includes the cached
 * part, a turn with no model call (an interrupt, an empty prompt) states no usage, and a turn that
 * left a background sub-agent running flags usageIsIncomplete). The newest such record of the watch's
 * own session is served as `input_tokens`, `output_tokens` and `cache_read_input_tokens`
 * (= cachedReadTokens) exactly as stated, with agentTimestampMs as `turn_tokens_stated_at`. A record
 * that flags its usage partial/incomplete, or states none, states no counts (the earlier turn's
 * counts stay the latest stated until the new turn's context reading). usage.json `turns[]` is NOT
 * this: its rows fold a cancelled turn's calls and a finished background sub-agent's calls into the
 * next row (measured on two retained sessions), so it is never read as a turn's tokens. A completion
 * wake opens its own native turn, so the counts carry no background re-invocations.
 */

const fs = require('fs');
const path = require('path');

const { ACCOUNT_LIMITS_OFF_REASON, registerStatsReader } = require('../live_feed_stats');
const { createGrokAccountPeriodReader, SOURCE: ACCOUNT_PERIOD_SOURCE } = require('../grok_account_period');

const SOURCE = 'grok-signals';
const MAX_SIGNALS_BYTES = 16 * 1024; // the file is a few hundred bytes; anything larger is not it

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Only the numeric context fields (plus the file time) — the projection both readers return. */
function projectGrokSignals(json, mtimeMs) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const out = {};
  const used = num(json.contextTokensUsed);
  const windowTokens = num(json.contextWindowTokens);
  if (used != null) out.contextTokensUsed = used;
  if (windowTokens != null) out.contextWindowTokens = windowTokens;
  if (!Object.keys(out).length) return null;
  const at = num(mtimeMs);
  if (at != null && at > 0) out.mtime_ms = at;
  return out;
}

// Per-session cost: grok's own usage.json (one per session dir) states the session totals in exact
// integer ticks, 1 USD = 10^10 ticks (docs: `grok usage <id>`; headless total_cost_usd_ticks), plus
// one row per turn. Served in those native units. A missing costUsdTicks is unreported/incomplete
// and states nothing; a native 0 is served as 0. Totals cover the whole native session (including
// history inherited by resume/fork), never "this task's" spend.
const USAGE_SOURCE = 'grok-usage-json';
const TICKS_PER_USD = 10000000000;
const MAX_USAGE_BYTES = 256 * 1024;
const tickCount = v => Number.isSafeInteger(v) && v >= 0 ? v : null;
/** Only the cost/turn numbers, the session id and the native clock leave this projection. */
function projectGrokUsageFile(json, mtimeMs) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const session = json.session && typeof json.session === 'object' && !Array.isArray(json.session) ? json.session : null;
  const sessionId = typeof json.sessionId === 'string' ? json.sessionId : '';
  const updatedAt = typeof json.updatedAt === 'string' && Number.isFinite(Date.parse(json.updatedAt)) ? new Date(Date.parse(json.updatedAt)).toISOString() : '';
  if (!session || !sessionId || !updatedAt) return null;
  // Never sum around an incomplete or partial native bill.
  const flagged = obj => obj && typeof obj === 'object' && Object.entries(obj).some(([k, v]) => /partial|incomplete/i.test(k) && v === true);
  const ticks = tickCount(session.costUsdTicks);
  if (ticks == null || flagged(json) || flagged(session)) return null;
  const turns = Array.isArray(json.turns) ? json.turns.filter(t => t && typeof t === 'object' && Number.isSafeInteger(t.turnNumber)) : [];
  const last = turns.length ? turns.reduce((a, b) => (b.turnNumber > a.turnNumber ? b : a)) : null;
  const lastTicks = last && !flagged(last) ? tickCount(last.costUsdTicks) : null;
  const out = { grok_usage: { session_id: sessionId, cost_ticks: ticks, stated_at: updatedAt,
    ...(Number.isSafeInteger(session.turnCount) && session.turnCount >= 0 ? { turn_count: session.turnCount } : {}),
    ...(Number.isSafeInteger(session.modelCalls) && session.modelCalls >= 0 ? { model_calls: session.modelCalls } : {}),
    ...(last && lastTicks != null ? { last_turn_number: last.turnNumber, last_turn_cost_ticks: lastTicks } : {}) } };
  const at = num(mtimeMs);
  if (at != null && at > 0) out.grok_usage.mtime_ms = at;
  return out;
}
function grokSessionCostFromUsage(projected) {
  const u = projected && projected.grok_usage;
  if (!u || typeof u !== 'object' || tickCount(u.cost_ticks) == null) return null;
  return { source: USAGE_SOURCE, native_field: 'session.costUsdTicks', unit: 'usd_ticks', ticks_per_usd: TICKS_PER_USD,
    cost_ticks: u.cost_ticks, session_id: u.session_id, stated_at: u.stated_at, scope: 'native-session-total',
    ...(u.turn_count != null ? { turn_count: u.turn_count } : {}), ...(u.model_calls != null ? { model_calls: u.model_calls } : {}),
    ...(u.last_turn_number != null ? { last_turn_number: u.last_turn_number, last_turn_cost_ticks: u.last_turn_cost_ticks } : {}) };
}

const TURN_TOKENS_SOURCE = 'grok-turn-completed';
// native usage key → served usage key (lib/live_feed_stats.js turn counts)
const TURN_TOKEN_KEYS = Object.freeze([['inputTokens', 'input_tokens'], ['outputTokens', 'output_tokens'],
  ['cachedReadTokens', 'cache_read_input_tokens']]);
const flaggedPartial = obj => !!obj && typeof obj === 'object' && Object.entries(obj).some(([k, v]) => /partial|incomplete/i.test(k) && v === true);

/**
 * Pure: one updates.jsonl record → the turn end it states for session `sessionId`, or null when it is not
 * that session's `turn_completed`. Returns { at_ms, prompt_id, counts } where `counts` is the served
 * counts ({ input_tokens?, output_tokens?, cache_read_input_tokens? }) or null when the record states no
 * complete usage (none, or flagged partial/incomplete). A turn end with no usable clock is null.
 */
function grokTurnTokensFromUpdate(record, sessionId) {
  const params = record && typeof record === 'object' && record.params && typeof record.params === 'object' ? record.params : null;
  const update = params && params.update && typeof params.update === 'object' ? params.update : null;
  if (!update || update.sessionUpdate !== 'turn_completed' || !sessionId || params.sessionId !== sessionId) return null;
  const meta = params._meta && typeof params._meta === 'object' ? params._meta : {};
  const stamp = Number.isSafeInteger(meta.agentTimestampMs) && meta.agentTimestampMs > 0 ? meta.agentTimestampMs
    : Number.isFinite(record.timestamp) && record.timestamp > 0 ? Math.round(record.timestamp < 1e11 ? record.timestamp * 1000 : record.timestamp) : 0;
  if (!stamp) return null;
  const promptId = typeof update.prompt_id === 'string' ? update.prompt_id : '';
  const usage = update.usage && typeof update.usage === 'object' && !Array.isArray(update.usage) ? update.usage : null;
  if (!usage || flaggedPartial(usage) || flaggedPartial(update)) return { at_ms: stamp, prompt_id: promptId, counts: null };
  const counts = {};
  for (const [nativeKey, key] of TURN_TOKEN_KEYS) {
    if (Number.isSafeInteger(usage[nativeKey]) && usage[nativeKey] >= 0) counts[key] = usage[nativeKey];
  }
  return { at_ms: stamp, prompt_id: promptId, counts: Object.keys(counts).length ? counts : null };
}

/** Pure: a projected signals.json → a raw stats object ({ usage }), or null when it states nothing. */
function grokStatsFromSignals(signals) {
  const sig = signals && typeof signals === 'object' ? signals : null;
  if (!sig) return null;
  if (sig.grok_usage) {
    const cost = grokSessionCostFromUsage(sig);
    return cost ? { usage: { session_cost: cost } } : null;
  }
  if (sig.grok_turn_tokens) {
    const t = sig.grok_turn_tokens;
    if (!t || typeof t !== 'object' || !t.counts || !Number.isSafeInteger(t.at_ms) || t.at_ms <= 0) return null;
    const statedAt = new Date(t.at_ms).toISOString();
    return { usage: { ...t.counts, turn_tokens_stated_at: statedAt, source: TURN_TOKENS_SOURCE, stated_at: statedAt } };
  }
  const usage = {};
  const used = num(sig.contextTokensUsed);
  const windowTokens = num(sig.contextWindowTokens);
  if (used != null && used > 0) usage.context_used_tokens = used;
  if (windowTokens != null && windowTokens > 0) usage.context_window_tokens = windowTokens;
  if (!Object.keys(usage).length) return null;
  usage.source = SOURCE;
  const at = num(sig.mtime_ms);
  if (at != null && at > 0) usage.stated_at = new Date(at).toISOString();
  return { usage };
}

/** Local read of `<sessionDir>/usage.json` (size/mtime change key, bounded, never throws). */
async function readGrokUsageFile(sessionDir, previousSig = '') {
  const file = path.join(String(sessionDir || ''), 'usage.json');
  let st;
  try { st = await fs.promises.lstat(file); } catch { return null; }
  if (!st.isFile() || st.size > MAX_USAGE_BYTES) return null;
  const sig = `${st.size}:${st.mtimeMs}`;
  if (previousSig && sig === previousSig) return { usage: null, sig, unchanged: true };
  try {
    const usage = projectGrokUsageFile(JSON.parse(await fs.promises.readFile(file, 'utf8')), st.mtimeMs);
    return usage ? { usage, sig } : null;
  } catch { return null; }
}

/**
 * Local read of `<sessionDir>/signals.json` (the caller has already path-guarded sessionDir).
 * Returns { signals, sig } where `sig` is a change key (size + mtime) so the adapter re-reads only
 * when the file changed, or null when the file is absent, oversized or malformed. Never throws.
 */
async function readGrokSignalsFile(sessionDir, previousSig = '') {
  const file = path.join(String(sessionDir || ''), 'signals.json');
  let st;
  try {
    st = await fs.promises.lstat(file);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size > MAX_SIGNALS_BYTES) return null;
  const sig = `${st.size}:${st.mtimeMs}`;
  if (previousSig && sig === previousSig) return { signals: null, sig, unchanged: true };
  try {
    const signals = projectGrokSignals(JSON.parse(await fs.promises.readFile(file, 'utf8')), st.mtimeMs);
    return signals ? { signals, sig } : null;
  } catch {
    return null;
  }
}

// A buildApp/service owns this private handle. Watch/event source strings cannot
// enroll an account reader or borrow the reader installed by another app build.
let periodReader = null;
function installGrokAccountPeriodReader(reader = createGrokAccountPeriodReader()) {
  if (reader === null) {
    periodReader?.reader.close(); periodReader = null;
    return { owner: null, close() {} };
  }
  if (!reader || typeof reader.read !== 'function' || typeof reader.close !== 'function') throw Error('Grok period reader required');
  periodReader?.reader.close();
  const entry = { reader, owner: Object.freeze({}) }; periodReader = entry;
  return { owner: entry.owner, close() { if (periodReader === entry) periodReader = null; reader.close(); } };
}

const grokStatsReader = Object.freeze({
  name: 'grok',
  // `records` is one projected signals.json object (or a list; the newest of each kind wins: a
  // signals projection states context, a usage.json projection states the session cost, a
  // `{ grok_turn_tokens }` projection (grokTurnTokensFromUpdate) states the latest turn's counts).
  // Counts beside a context reading keep their own clock; the context keeps its source and time.
  fromRecords: (records) => {
    const list = Array.isArray(records) ? records : [records];
    const newest = test => [...list].reverse().find(r => r && typeof r === 'object' && test(r));
    const signals = newest(r => !r.grok_usage && !r.grok_turn_tokens);
    const usage = newest(r => r.grok_usage);
    const turn = newest(r => r.grok_turn_tokens);
    const a = signals ? grokStatsFromSignals(signals) : null, b = usage ? grokStatsFromSignals(usage) : null;
    const c = turn ? grokStatsFromSignals(turn) : null;
    const parts = [a, b].filter(Boolean);
    if (c) {
      const { source, stated_at: statedAt, ...counts } = c.usage;
      if (a) parts.push({ usage: counts });
      else parts.push(c);
    }
    if (!parts.length) return null;
    return parts.length === 1 ? parts[0] : { usage: Object.assign({}, ...parts.map(p => p.usage)) };
  },
  forWatch(watch, ctx) {
    const entry = periodReader;
    if (!entry || ctx?.grokAccountPeriodOwner !== entry.owner) return null;
    const reading = entry.reader.read(watch);
    if (entry.reader.switchedOff?.(watch))
      return { usage: { account_limits_off: { source: ACCOUNT_PERIOD_SOURCE, reason: ACCOUNT_LIMITS_OFF_REASON } } };
    const reason = !reading && entry.reader.unavailable?.(watch);
    return reason ? { usage: { account_limits_unavailable: { source: ACCOUNT_PERIOD_SOURCE, reasons: [reason] } } } : reading;
  },
});

registerStatsReader(['grok-cli'], grokStatsReader);

module.exports = {
  grokStatsFromSignals,
  grokTurnTokensFromUpdate,
  TURN_TOKENS_SOURCE,
  projectGrokUsageFile,
  grokSessionCostFromUsage,
  readGrokUsageFile,
  USAGE_SOURCE,
  TICKS_PER_USD,
  projectGrokSignals,
  readGrokSignalsFile,
  grokStatsReader,
  MAX_SIGNALS_BYTES,
  installGrokAccountPeriodReader,
};
