'use strict';

/*
 * live_feed_stats/codex.js — U10/U11 reader for every surface that writes a Codex rollout:
 * codex (CLI), codex-desktop, codex-plugin, chatgpt-work and chatgpt-chrome, local and over ssh.
 *
 * It reads the rollout LINES Orchestra already fetches (the notes tail, lib/live_feed_codex_notes.js,
 * local and ssh; the Work tail, lib/live_feed_work_rollout.js) — it never opens a file or starts an
 * ssh command of its own.
 *
 * WHAT A ROLLOUT STATES (field names measured on 2026-09 rollouts, research-codex.md):
 *   turn_context            payload.model, payload.effort — written at the start of EVERY turn, so
 *                           the newest one is the turn's effort (values seen: low medium high xhigh
 *                           ultra).
 *   event_msg/token_count   payload.info.last_token_usage.{input_tokens, output_tokens,
 *                           reasoning_output_tokens, total_tokens} and payload.info.model_context_window
 *                           (info is null on a session's first reading), payload.rate_limits.{primary,
 *                           secondary}.{used_percent, window_minutes, resets_at (epoch seconds)},
 *                           rate_limits.limit_name (a model-specific bucket's name, else null).
 *
 * CONTEXT USED = last_token_usage.total_tokens − last_token_usage.reasoning_output_tokens: the
 * context after the latest response, the same figure Codex itself shows (codex-rs TokenUsage::
 * tokens_in_context_window — reasoning from earlier turns is dropped from the context). The
 * cumulative `total_token_usage` is NOT context (it sums every request of the thread).
 *
 * LIMITS are labelled by window length (300 → 5-hour, 10080 → Weekly), never by primary/secondary:
 * this Mac reports only a weekly primary while other hosts report a 5-hour primary plus a weekly
 * secondary. `secondary: null` simply adds no limit.
 *
 * CREDIT BALANCE (Codex family refresh, 2026-10-10): `rate_limits.credits` {balance (decimal string),
 * has_credits, unlimited} is the account's credit BALANCE as the backend stated it on this thread's
 * own model response. It is served as `usage.credit_balance` for codex / codex-desktop / codex-plugin
 * only, in native units ('credits'), with the exact native string, the record's own clock and a hash
 * of that exact record. It is a balance: never a spend, never converted to money, never an allowance.
 * Measured: account/rateLimits/read returned the same balance (62474.3283312500) as the rollout;
 * account/usage/read returned threadUsage:null, so no native per-thread spend exists to serve.
 * Recording stat sanitization still drops raw rollout credits (lib/recording_stat_fields.js).
 *
 * LATEST TURN TOKENS (ChatGPT Work local only, 2026-10-24). codex_work_desktop 0.163 writes a
 * `token_usage_record` after each model response: {thread_id, turn_id, session_id, root_turn_id,
 * response_id, usage, turn_token_usage, thread_token_usage}, each a {input_tokens, cached_input_tokens,
 * cache_write_input_tokens, output_tokens, reasoning_output_tokens, total_tokens}. turn_token_usage is the
 * native running SUM of the turn's own responses: on all 53 retained 26.1013/26.1016 Work rollouts (codex
 * 0.163.0-alpha.10.x/alpha.11.1, roots and children, 1-3 turns each) it starts at the turn's first `usage`
 * and adds each later `usage`, every record names its rollout's thread and the current task_started turn,
 * and the next token_count restates the same response (last_token_usage = usage, total_token_usage =
 * thread_token_usage). token_count's last_token_usage is ONE response, not the
 * turn, so it is never served as turn tokens. The newest own record of the current turn is served as
 * `input_tokens`, `output_tokens` and `cache_read_input_tokens` (= cached_input_tokens) exactly as stated
 * (OpenAI usage: input includes the cached part, output includes reasoning) with the record's own clock as
 * `turn_tokens_stated_at`. Only when the caller names the rollout's own thread (ctx.threadId): a record of
 * another thread, or of another turn than the batch's newest task_started, states nothing. After a new
 * task_started the earlier turn's counts remain the latest stated ones (with their own clock) until a
 * context reading of the new turn, which never stands beside them.
 *
 * Codex Desktop and Codex CLI (2026-10-26) write the same record with the same meaning, so they serve it
 * the same way (the notes tail, lib/live_feed_codex_notes.js, names the rollout's own filename thread).
 * Measured read-only on retained rollouts (distinct threads): every record of every root rollout of Desktop
 * 0.162.0-alpha.17.2 (ChatGPT.app 26.1007.30912; 34 roots, 275 records), 0.163.0-alpha.10.2 (26.1013;
 * 4 roots, 31 records) and 0.163.0-alpha.11.2 (26.1016, the installed build; 1 root, 4 records) and CLI
 * codex-tui 0.162.1 (27 roots, 193 records) restarts turn_token_usage at each task_started turn's first
 * usage and adds each later usage, names the rollout's own thread as thread and session and the current
 * task_started turn, and is restated by the next token_count. A spawned worker writes its records into
 * its OWN rollout (session_id = the root; 45 worker rollouts, 113 records), never into the root's, so a
 * root's turn counts are its own responses only.
 * codex-plugin and chatgpt-chrome keep their current fields until their own rollouts are measured.
 *
 * A sanitizer placeholder ('[redacted:4]' in older banked recordings) is never a value.
 */

const crypto = require('node:crypto');
const { registerStatsReader, statedString } = require('../live_feed_stats');

const CODEX_ROLLOUT_PLATFORMS = Object.freeze([
  'codex',
  'codex-desktop',
  'codex-plugin',
  'chatgpt-work',
  'chatgpt-chrome',
]);
const SOURCE = 'codex-rollout';
const CREDIT_PLATFORMS = Object.freeze(['codex', 'codex-desktop', 'codex-plugin', 'chatgpt-work']);
const CREDIT_BALANCE_RE = /^\d{1,15}(?:\.\d{1,12})?$/;
const TURN_TOKEN_PLATFORMS = Object.freeze(['chatgpt-work', 'codex', 'codex-desktop']);
// native turn_token_usage key → served usage key (lib/live_feed_stats.js turn counts)
const TURN_TOKEN_KEYS = Object.freeze([['input_tokens', 'input_tokens'], ['output_tokens', 'output_tokens'],
  ['cached_input_tokens', 'cache_read_input_tokens']]);

/**
 * The turn counts one token_usage_record states for `threadId`'s turn `turnId` ('' = the batch named no
 * turn), as served usage keys, or null. Absent or malformed counts are absent, never 0.
 */
function codexTurnTokenCounts(payload, threadId, turnId = '') {
  if (!payload || typeof payload !== 'object' || !threadId || payload.thread_id !== threadId) return null;
  // A root rollout is its own session; a child's records name the root as session (never read here).
  if (payload.session_id != null && payload.session_id !== threadId) return null;
  const recordTurn = statedString(payload.turn_id);
  if (!recordTurn || (turnId && recordTurn !== turnId)) return null;
  const turn = payload.turn_token_usage;
  if (!turn || typeof turn !== 'object' || Array.isArray(turn)) return null;
  const out = {};
  for (const [nativeKey, key] of TURN_TOKEN_KEYS) {
    if (Number.isSafeInteger(turn[nativeKey]) && turn[nativeKey] >= 0) out[key] = turn[nativeKey];
  }
  return Object.keys(out).length ? out : null;
}

function parseRolloutLine(line) {
  try {
    const r = JSON.parse(line);
    return r && typeof r === 'object' && !Array.isArray(r) ? r : null;
  } catch {
    return null;
  }
}

/**
 * The rollout lines one read hands to the stats reader when it serves turn counts. Each response's
 * token_usage_record (the turn token counts) is written seconds BEFORE the token_count that restates that
 * response's context, and a context reading replaces the whole turn-count group (lib/live_feed_stats.js
 * advanceUsage): a read ending between the two would drop the counts until the next record. So the newest
 * record of `threadId`'s current turn, with that turn's task_started, is carried (in `carry`, the caller's
 * per-file state { turn, record }) in front of the next read that holds a token_count. Stats input only,
 * never feed rows. A task_started naming another thread, or another thread's record, is never carried.
 */
function codexTurnTokenStatsLines(carry, threadId, lines) {
  const list = Array.isArray(lines) ? lines : [];
  const prefix = [carry.turn, carry.record].filter(Boolean);
  const out = prefix.length && list.some(line => typeof line === 'string' && line.includes('"token_count"')) ? prefix.concat(list) : list;
  for (const line of list) {
    if (typeof line !== 'string' || !(line.includes('"task_started"') || line.includes('"token_usage_record"'))) continue;
    const r = parseRolloutLine(line), p = r?.payload;
    if (!p || typeof p !== 'object') continue;
    if (r.type === 'event_msg' && p.type === 'task_started' && (p.thread_id == null || p.thread_id === threadId)) {
      carry.turn = line;
      carry.record = '';
    } else if (r.type === 'token_usage_record' && p.thread_id === threadId) carry.record = line;
  }
  return out;
}

/** The native credit balance stated with one token_count record, or null. */
function codexCreditBalance(rateLimits, statedAt, generationSha256) {
  const credits = rateLimits && typeof rateLimits === 'object' ? rateLimits.credits : null;
  if (!credits || typeof credits !== 'object' || !statedAt || !/^[a-f0-9]{64}$/.test(generationSha256 || '')) return null;
  const balance = typeof credits.balance === 'string' ? credits.balance.trim() : '';
  if (!CREDIT_BALANCE_RE.test(balance) || typeof credits.has_credits !== 'boolean' || typeof credits.unlimited !== 'boolean') return null;
  return { source: SOURCE, kind: 'balance', native_field: 'rate_limits.credits.balance', balance, unit: 'credits',
    has_credits: credits.has_credits, unlimited: credits.unlimited, quota_scope: 'thread-model-response-account',
    observed_at: statedAt, generation_sha256: generationSha256 };
}

function asRecord(item) {
  if (item && typeof item === 'object' && !Array.isArray(item)) return item;
  if (typeof item !== 'string') return null;
  const text = item.trim();
  if (!text || text[0] !== '{') return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null; // a partial first line of a bounded tail read, or anything malformed
  }
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Tokens in context after the response `usage` describes (see the header), or null. */
function codexContextUsedTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const total = num(usage.total_tokens);
  const reasoning = num(usage.reasoning_output_tokens) || 0;
  if (total != null) return total - reasoning > 0 ? total - reasoning : null;
  const input = num(usage.input_tokens);
  if (input == null) return null;
  const used = input + (num(usage.output_tokens) || 0) - reasoning;
  return used > 0 ? used : null;
}

function codexLimits(rateLimits, statedAt) {
  if (!rateLimits || typeof rateLimits !== 'object') return [];
  const name = statedString(rateLimits.limit_name);
  const out = [];
  for (const key of ['primary', 'secondary']) {
    const window = rateLimits[key];
    if (!window || typeof window !== 'object') continue;
    const windowMinutes = num(window.window_minutes);
    const usedPercent = num(window.used_percent);
    if (windowMinutes == null || windowMinutes <= 0 || usedPercent == null) continue;
    const limit = { window_minutes: windowMinutes, used_percent: usedPercent, source: SOURCE };
    if (name) limit.name = name;
    if (num(window.resets_at) != null) limit.resets_at = window.resets_at;
    if (statedAt) limit.stated_at = statedAt;
    out.push(limit);
  }
  return out;
}

/**
 * Pure: the newest effort/model level and the newest usage reading in a batch of rollout records
 * (parsed objects or raw JSONL lines, in file order). Returns a raw stats object for
 * lib/live_feed_stats.js normalizeStats, or null when the batch states nothing.
 */
function codexStatsFromRecords(records, ctx = {}) {
  let effort = '';
  let model = '';
  let levelMs = 0;
  let levelSeen = false;
  let info = null;
  let infoMs = 0;
  let rateLimits = null;
  let rateMs = 0;
  let rateGeneration = '';
  const threadId = ctx && typeof ctx.threadId === 'string' ? ctx.threadId : '';
  const turnTokensStated = !!threadId && TURN_TOKEN_PLATFORMS.includes(ctx && ctx.platform);
  let turnId = '';
  let turnTokens = null;
  let turnTokensMs = 0;
  // A task_started after the counts' record: they stay the latest stated turn counts until a context
  // reading of the new turn arrives, which never stands beside an earlier turn's counts.
  let turnTokensEnded = false;
  for (const item of Array.isArray(records) ? records : []) {
    const record = asRecord(item);
    if (!record) continue;
    const payload = record.payload && typeof record.payload === 'object' ? record.payload : null;
    if (!payload) continue;
    const ms = Date.parse(record.timestamp || '') || 0;
    if (record.type === 'turn_context') {
      const m = statedString(payload.model);
      const e = statedString(payload.effort);
      if (!m && !e) continue;
      // Per turn: the newest turn_context is the level. A turn that states no effort leaves effort
      // empty here, and the service keeps the last stated value for the task.
      model = m;
      effort = e;
      levelMs = ms;
      levelSeen = true;
    } else if (record.type === 'event_msg' && payload.type === 'token_count') {
      if (payload.info && typeof payload.info === 'object') {
        info = payload.info;
        infoMs = ms;
        if (turnTokensEnded) {
          turnTokens = null;
          turnTokensMs = 0;
          turnTokensEnded = false;
        }
      }
      if (payload.rate_limits && typeof payload.rate_limits === 'object') {
        rateLimits = payload.rate_limits;
        rateMs = ms;
        rateGeneration = crypto.createHash('sha256').update(typeof item === 'string' ? item.trim() : JSON.stringify(record)).digest('hex');
      }
    } else if (turnTokensStated && record.type === 'event_msg' && payload.type === 'task_started') {
      turnId = statedString(payload.turn_id);
      if (turnTokens) turnTokensEnded = true;
    } else if (turnTokensStated && record.type === 'token_usage_record') {
      const counts = ms ? codexTurnTokenCounts(payload, threadId, turnId) : null;
      if (counts) {
        turnTokens = counts;
        turnTokensMs = ms;
        turnTokensEnded = false;
      }
    }
  }
  const out = {};
  if (levelSeen) {
    if (effort) out.effort = effort;
    if (model) out.model = model;
    if (levelMs) out.stated_at = new Date(levelMs).toISOString();
  }
  const usage = {};
  if (info) {
    const used = codexContextUsedTokens(info.last_token_usage);
    const windowTokens = num(info.model_context_window);
    if (used != null) usage.context_used_tokens = used;
    if (windowTokens != null && windowTokens > 0) usage.context_window_tokens = windowTokens;
  }
  const hasContextReading = usage.context_used_tokens != null || usage.context_window_tokens != null;
  const limits = codexLimits(rateLimits, rateMs ? new Date(rateMs).toISOString() : '');
  if (limits.length) usage.limits = limits;
  const credit = CREDIT_PLATFORMS.includes(ctx && ctx.platform)
    ? codexCreditBalance(rateLimits, rateMs ? new Date(rateMs).toISOString() : '', rateGeneration) : null;
  if (credit) usage.credit_balance = credit;
  if (turnTokens) {
    Object.assign(usage, turnTokens);
    usage.turn_tokens_stated_at = new Date(turnTokensMs).toISOString();
  }
  if (hasContextReading || limits.length || credit || turnTokens) {
    usage.source = SOURCE;
    // With no context reading, the counts' own clock (lib/live_feed_stats.js), else the limits'.
    const statedMs = hasContextReading ? infoMs : turnTokens ? turnTokensMs : rateMs;
    if (statedMs) usage.stated_at = new Date(statedMs).toISOString();
    out.usage = usage;
  }
  return Object.keys(out).length ? out : null;
}

const codexStatsReader = Object.freeze({
  name: 'codex',
  fromRecords: (records, ctx) => codexStatsFromRecords(records, ctx),
});

registerStatsReader(CODEX_ROLLOUT_PLATFORMS, codexStatsReader);

module.exports = {
  CODEX_ROLLOUT_PLATFORMS,
  TURN_TOKEN_PLATFORMS,
  codexStatsFromRecords,
  codexContextUsedTokens,
  codexCreditBalance,
  codexTurnTokenCounts,
  codexTurnTokenStatsLines,
  codexStatsReader,
};
