'use strict';

/*
 * lib/recording_stat_fields.js — the ONE allowlist of effort / model / usage fields a NEW signal
 * recording keeps through sanitize (U10/U11 build part B, maintainer decision 5), plus the evidence
 * reader the live-feed grader's dated `liveFeedStats` declarations (D7) look through.
 *
 * WHY A SEPARATE MODULE. The bank sanitizer (lib/signal_recording.js) is fail-closed: a string it
 * does not recognise is length-redacted. Since 2026-08 that turned every stated effort level into a
 * placeholder (`effort: {level: "[redacted:5]"}` on Claude Code hooks, codex parent `turn_context`
 * `effort: "[redacted:4]"`, cursor `model_params` / `model_id`), and codex `token_count` usage
 * collapsed to `info: "[redacted]"`. New recordings must keep those values, and ONLY those values —
 * so the keep rule is written as an explicit list of FIELD PATHS per platform (STAT_FIELD_PATHS),
 * each with a value validator, never as "keep any key named effort". A key called `effort` anywhere
 * else (a tool input, message content, function-call arguments, an unknown nested object) keeps the
 * treatment it had before, which is redaction.
 *
 * WHAT IS KEPT, by value class:
 *   - effort level: one short enum-like token (minimal / low / medium / high / xhigh / max and each
 *     platform's own level words) — EFFORT_LEVEL_RE; anything with a space, a path, or over 24
 *     characters is not a level and is redacted as before;
 *   - model id: one token of model-id characters — MODEL_ID_RE (no spaces, no absolute paths);
 *   - token counts, context window sizes, limit percentages, limit window lengths and reset times:
 *     finite NUMBERS only, read from the listed containers (numericProjection) — a string inside a
 *     usage container is dropped, not kept;
 *   - a rate-limit bucket's own label (`limit_id` / `limit_name`), because the panel labels a
 *     model-specific bucket by its name (LIMIT_LABEL_RE).
 * WHAT IS NEVER KEPT HERE: credits balances (codex `rate_limits.credits` is dropped whole), plan types,
 * (Separately, the app-recording v2 financial lane keeps the SERVED typed `usage.credit_balance` and its
 * consumed-record projection, like Cursor's served account amounts — lib/signal_session/app_feature_asserts.js.)
 * prompts, message text, paths, titles, and ids that identify people or sessions.
 *
 * Existing banked recordings are NOT re-sanitized or re-banked (decision 5). Every rule here is
 * idempotent over an already-sanitized value: a `[redacted:N]` placeholder is not a valid level or
 * model id, so it falls through to the old treatment, which passes a placeholder through unchanged.
 *
 * Pure; no fs.
 */

// The Claude in Chrome chip split, one rule for the product and the grader (module-level requires
// only; nothing here reads a file).
const { splitCicModelChip } = require('./browser_cic_panel');
const { isBrowserCode } = require('./browser_code');
const { isCoworkSessionId, coworkSessionFromUrl, boundChatUrl } = require('./browser_cowork');
const { parseDesignIdentity, designProjectFromUrl } = require('./browser_design');
const { isBrowserCic } = require('./browser_cic');

// One token, letters first, no whitespace. Covers every level word observed across platforms
// (codex minimal/low/medium/high/xhigh, Claude low/medium/high/xhigh/max, cursor effort/reasoning
// values, agy MINIMAL/LOW/MEDIUM/HIGH, grok low/high, claude.ai "Extra"/"Extended").
const EFFORT_LEVEL_RE = /^[A-Za-z][A-Za-z0-9_-]{0,23}$/;
// A model id: gpt-5.6-sol-xhigh, claude-opus-5-5[1m], cursor-grok-4.6-high, us.anthropic.claude-…,
// gemini-3.8-flash-high, grok-4.6, composer-2.5-fast, default. First character alphanumeric, so a
// leading-slash path can never qualify; no whitespace, so no prose can.
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/[\]+-]{0,95}$/;
// A rate-limit bucket label (codex `limit_id` "codex", `limit_name` e.g. "GPT-5.6 Sol").
const LIMIT_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 ._()+/-]{0,47}$/;
// Keys a numeric usage container may nest under (identifier-shaped; a map keyed by a path or a
// free-form string is dropped rather than copied).
const NUMERIC_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const PLACEHOLDER_RE = /^\[redacted/;
const BROWSER_SNAPSHOT_EFFORT_LEVELS = new Set([
  'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'extra', 'extended', 'standard',
]);
// Money is never a usage stat: a numeric container's cost / credit / balance / price / spend field
// is dropped even though it is a number (decision 2: "no credits balances anywhere").
const MONEY_KEY_RE = /cost|credit|balance|price|spend|usd/i;

function isPlaceholder(value) {
  return typeof value === 'string' && PLACEHOLDER_RE.test(value);
}

function isEffortLevel(value) {
  return typeof value === 'string' && !isPlaceholder(value) && EFFORT_LEVEL_RE.test(value);
}

// Ordinary browser snapshot readers use this finite vocabulary. A generic token such as
// "arbitrary" is permitted by some other providers' enums, but cannot become browser proof.
function browserSnapshotEffort(value) {
  if (!isEffortLevel(value)) return '';
  const level = value.toLowerCase();
  return BROWSER_SNAPSHOT_EFFORT_LEVELS.has(level) ? level : '';
}

// Model ids never look like a path (more than one '/', a home/system folder segment) or an email
// ('@' followed later by a dot; Vertex-style `claude-x@20260901` stays allowed).
const MODEL_ID_SHAPE_REFUSED = /\/.*\/|(^|\/)(Users|home|private|var|tmp|Volumes)(\/|$)|@[^@]*\./i;

function isModelId(value) {
  return typeof value === 'string' && !isPlaceholder(value) && MODEL_ID_RE.test(value)
    && !value.includes('//') && !/^[A-Za-z]:\//.test(value) && !MODEL_ID_SHAPE_REFUSED.test(value);
}

function isLimitLabel(value) {
  return typeof value === 'string' && !isPlaceholder(value) && LIMIT_LABEL_RE.test(value);
}

/**
 * Finite numbers only, recursively (objects up to `depth` levels). Strings, booleans and arrays are
 * dropped; keys must be identifier-shaped; money keys (MONEY_KEY_RE) are dropped. Returns undefined when nothing numeric survives, so a
 * caller can keep today's shape for an empty container.
 */
function numericProjection(value, depth = 3, dropKeys = null) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth <= 0) return undefined;
  const out = {};
  let any = false;
  for (const [key, nested] of Object.entries(value)) {
    if (!NUMERIC_KEY_RE.test(key) || MONEY_KEY_RE.test(key) || (dropKeys && dropKeys.has(key))) continue;
    const projected = numericProjection(nested, depth - 1, dropKeys);
    if (projected !== undefined) { out[key] = projected; any = true; }
  }
  return any ? out : undefined;
}

// ---------------------------------------------------------------------------------------------
// Per-channel projections (the sanitizer calls these; each returns undefined = "not a stat value,
// use the old treatment").
// ---------------------------------------------------------------------------------------------

/** Claude Code hook `effort`: `{ level }` (observed) or a bare level string. */
function projectHookEffort(value) {
  if (isEffortLevel(value)) return value;
  if (value && typeof value === 'object' && !Array.isArray(value) && isEffortLevel(value.level)) {
    return { level: value.level };
  }
  return undefined;
}

// Cursor hook `model_params` entry ids that state the effort, and the one that states the window.
const CURSOR_EFFORT_PARAM_IDS = new Set(['effort', 'reasoning', 'reasoning_effort', 'thinking_level']);
const CURSOR_CONTEXT_PARAM_IDS = new Set(['context']);
const CONTEXT_SIZE_RE = /^\d{1,7}(?:\.\d{1,3})?[kKmM]?$/;

/**
 * One cursor `model_params` entry `{id, value}` → the kept entry, or undefined when the entry is
 * not an effort/window parameter (the caller then applies the old nested treatment to it).
 */
function projectCursorModelParam(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
  const id = typeof entry.id === 'string' ? entry.id : '';
  const keys = Object.keys(entry);
  if (keys.some((k) => k !== 'id' && k !== 'value')) return undefined;
  if (CURSOR_EFFORT_PARAM_IDS.has(id) && isEffortLevel(entry.value)) return { id, value: entry.value };
  if (CURSOR_CONTEXT_PARAM_IDS.has(id) && typeof entry.value === 'string' && CONTEXT_SIZE_RE.test(entry.value)) {
    return { id, value: entry.value };
  }
  return undefined;
}

/** Claude transcript / Cowork audit / Claude web `message.usage` and `usage`: numbers only. */
function projectTokenUsage(value) {
  return numericProjection(value, 3);
}

/** Claude `result.modelUsage`: `{ <model id>: { inputTokens, …, contextWindow, maxOutputTokens } }`. */
function projectModelUsage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out = {};
  let any = false;
  for (const [model, usage] of Object.entries(value)) {
    if (!isModelId(model)) continue;
    const projected = numericProjection(usage, 2);
    if (projected !== undefined) { out[model] = projected; any = true; }
  }
  return any ? out : undefined;
}

/** Codex `token_count` `info`: total/last token usage + `model_context_window`, numbers only. */
function projectCodexTokenInfo(value) {
  return numericProjection(value, 3);
}

const CODEX_LIMIT_WINDOW_KEYS = ['used_percent', 'window_minutes', 'resets_at', 'resets_in_seconds'];

/**
 * Codex `token_count` `rate_limits`: per-window used percent, window length and reset time, plus
 * the bucket's own label. `credits` (has_credits / unlimited / balance), `plan_type` and every
 * unknown field are DROPPED.
 */
function projectCodexRateLimits(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out = {};
  let any = false;
  if (isLimitLabel(value.limit_id)) { out.limit_id = value.limit_id; any = true; }
  if (isLimitLabel(value.limit_name)) { out.limit_name = value.limit_name; any = true; }
  for (const windowKey of ['primary', 'secondary']) {
    const w = value[windowKey];
    if (w === null) { out[windowKey] = null; continue; }
    if (!w || typeof w !== 'object' || Array.isArray(w)) continue;
    const kept = {};
    for (const key of CODEX_LIMIT_WINDOW_KEYS) {
      if (typeof w[key] === 'number' && Number.isFinite(w[key])) kept[key] = w[key];
    }
    if (Object.keys(kept).length) { out[windowKey] = kept; any = true; }
  }
  return any ? out : undefined;
}

/** Grok `summary.json` → `{ reasoning_effort, current_model_id }` (only valid values). */
function projectGrokSummary(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out = {};
  if (isEffortLevel(value.reasoning_effort)) out.reasoning_effort = value.reasoning_effort;
  if (isModelId(value.current_model_id)) out.current_model_id = value.current_model_id;
  if (isModelId(value.model_id)) out.model_id = value.model_id;
  return Object.keys(out).length ? out : undefined;
}

const GROK_SIGNAL_KEYS = ['contextTokensUsed', 'contextWindowTokens', 'contextWindowUsage'];
/** Grok `signals.json` → context used / window / whole-number percent, numbers only. */
function projectGrokSignals(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out = {};
  for (const key of GROK_SIGNAL_KEYS) {
    if (typeof value[key] === 'number' && Number.isFinite(value[key])) out[key] = value[key];
  }
  return Object.keys(out).length ? out : undefined;
}

// ---------------------------------------------------------------------------------------------
// The declared field paths, per platform (documentation + the report's "what is kept" list). The
// sanitizer implements exactly these; tests/recording_stat_fields_sanitize.test.js pins each.
// ---------------------------------------------------------------------------------------------
const STAT_FIELD_PATHS = Object.freeze([
  // Claude Code (claude-code / claude-code-desktop / claude-code-plugin; local and ssh hooks).
  { platform: 'claude-code', channel: 'hook_events[].body', path: 'effort.level', value: 'effort level' },
  { platform: 'claude-code', channel: 'hook_events[].body', path: 'effort (bare string form)', value: 'effort level' },
  { platform: 'claude-code', channel: 'transcripts (record top level)', path: 'effort', value: 'effort level' },
  { platform: 'claude-code', channel: 'transcripts (record top level)', path: 'perTurnEffort', value: 'effort level or boolean' },
  { platform: 'claude-code', channel: 'transcripts (record)', path: 'message.usage.<numbers>', value: 'token counts' },
  // Codex family (codex / codex-desktop / codex-plugin / chatgpt-chrome / chatgpt-work rollouts).
  { platform: 'codex', channel: 'transcripts turn_context record', path: 'payload.model', value: 'model id' },
  { platform: 'codex', channel: 'transcripts turn_context record', path: 'payload.effort', value: 'effort level' },
  { platform: 'codex', channel: 'transcripts event_msg token_count', path: 'payload.info.{total_token_usage,last_token_usage}.<numbers>', value: 'token counts' },
  { platform: 'codex', channel: 'transcripts event_msg token_count', path: 'payload.info.model_context_window', value: 'context window' },
  { platform: 'codex', channel: 'transcripts event_msg token_count', path: 'payload.rate_limits.{primary,secondary}.{used_percent,window_minutes,resets_at,resets_in_seconds}', value: 'limit %, window length, reset time' },
  { platform: 'codex', channel: 'transcripts event_msg token_count', path: 'payload.rate_limits.{limit_id,limit_name}', value: 'limit bucket label' },
  { platform: 'codex', channel: 'extra_signals stat_levels (link-time rollout records)', path: 'body.record = the same turn_context / token_count projection', value: 'as above' },
  { platform: 'codex', channel: 'subagent_transcripts (child rollouts)', path: 'rate_limits.credits.balance dropped even when numeric', value: '(drop)' },
  // Cursor (cursor-cli / cursor-ide hook bodies).
  { platform: 'cursor', channel: 'hook_events[].body', path: 'model_id', value: 'model id' },
  { platform: 'cursor', channel: 'hook_events[].body', path: 'model_params[id ∈ effort|reasoning|reasoning_effort|thinking_level].{id,value}', value: 'effort level' },
  { platform: 'cursor', channel: 'hook_events[].body', path: 'model_params[id = context].{id,value}', value: 'context window ("272k")' },
  // Antigravity (agy-cli / agy-app): the level is the model-name suffix; kept verbatim since before.
  { platform: 'agy', channel: 'hook_events[].body (+ .payload)', path: 'modelName', value: 'model id with level suffix (unchanged, already kept)' },
  // Grok CLI (session files read by the recorder at capture end).
  { platform: 'grok-cli', channel: 'extra_signals stat_levels (summary.json)', path: 'body.summary.{reasoning_effort,current_model_id}', value: 'effort level, model id' },
  { platform: 'grok-cli', channel: 'extra_signals stat_levels (signals.json)', path: 'body.signals.{contextTokensUsed,contextWindowTokens,contextWindowUsage}', value: 'context used, window, percent' },
  // Claude cloud session events (claude-code-browser / claude-cowork-browser `/v1/code/sessions/*/events`).
  // The Chat Watch projector carries the stated levels BESIDE the lifecycle payload as `stats`; the
  // Claude web sanitizer keeps that object (its strings are projector-validated, its rest numbers).
  { platform: 'claude-web', channel: 'claude_web_events body.events[] (system/init)', path: 'stats.{effort, model}', value: 'effort level, model id' },
  { platform: 'claude-web', channel: 'claude_web_events body.events[] (assistant)', path: 'stats.usage.<numbers> (from message.usage)', value: 'token counts' },
  { platform: 'claude-web', channel: 'claude_web_events body.events[] (result)', path: 'stats.usage.<numbers>, stats.model_usage.<model id>.<numbers>', value: 'token counts, contextWindow' },
  // Claude Design: the composer's model control, read by the page beside each observation (U10 part
  // C2, design-watch-signals.js projectModelSelector); Claude in Chrome: the panel chip's trailing
  // effort word (lib/browser_cic_panel.js splitCicModelChip). Both already survive sanitize as shown.
  { platform: 'claude-web', channel: 'claude_web_events body.observations[] (Design)', path: 'model_selector.effort', value: 'effort level (lowercased)' },
  // Claude Code in the browser: Code web's init events name the model but no effort, so the page
  // relays the session object's `config.effort_level` with `config.model` as `level` beside each
  // live history (code-watch-signals.js sessionLevel; re-checked by cleanLevel at every hop and by
  // lib/claude_web_capture_log.js before it is recorded). Counted only as a pair, and only while the
  // envelope's events name no other current model (an effort belongs to the model it was stated with).
  { platform: 'claude-web', channel: 'claude_web_events body (Code)', path: 'level.{effort, model}', value: 'effort level with the model id it was stated for' },
  { platform: 'claude-web', channel: 'cic_panel_events[].line (Claude in Chrome)', path: 'model (the chip\'s trailing effort word)', value: 'effort level' },
  { platform: 'claude-cloud-cowork', channel: 'validated native AX recording', path: 'model (the native pill\'s trailing effort word)', value: 'effort level' },
  { platform: 'browser-chat', channel: 'browser_chat_events[type=snapshot].body', path: 'effort (owned provider, conversation and tab)', value: 'known effort level' },
  // Served rows (every platform): the live-feed meta event's effort.
  { platform: 'all', channel: 'live_feed_rows[].new_events[] (meta)', path: 'effort', value: 'effort level' },
]);

// ---------------------------------------------------------------------------------------------
// Evidence (the grader side). Reads ONLY the paths above plus served rows; placeholders never count.
// ---------------------------------------------------------------------------------------------

const AGY_LEVEL_SUFFIX_RE = /-(minimal|low|medium|high|xhigh)$/i;

function emptyEvidence() {
  return { effort: [], model: [], context_used: [], context_window: [], limits: [] };
}

function pushEffort(ev, value, where) {
  if (isEffortLevel(value)) ev.effort.push({ value, where });
}

function parseContextSize(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !CONTEXT_SIZE_RE.test(value)) return NaN;
  const n = parseFloat(value);
  const unit = value.slice(-1).toLowerCase();
  return unit === 'k' ? n * 1000 : unit === 'm' ? n * 1000000 : n;
}

function claudeContextUsed(usage) {
  if (!usage || typeof usage !== 'object') return NaN;
  const parts = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']
    .map((k) => usage[k]).filter((v) => typeof v === 'number' && Number.isFinite(v));
  return parts.length ? parts.reduce((a, b) => a + b, 0) : NaN;
}

function hookEvidence(body, ev, where) {
  if (!body || typeof body !== 'object') return;
  const effort = body.effort;
  if (typeof effort === 'string') pushEffort(ev, effort, `${where} effort`);
  else if (effort && typeof effort === 'object') pushEffort(ev, effort.level, `${where} effort.level`);
  if (Array.isArray(body.model_params)) {
    for (const entry of body.model_params) {
      if (!entry || typeof entry !== 'object') continue;
      if (CURSOR_EFFORT_PARAM_IDS.has(entry.id)) pushEffort(ev, entry.value, `${where} model_params.${entry.id}`);
      if (CURSOR_CONTEXT_PARAM_IDS.has(entry.id)) {
        const size = parseContextSize(entry.value);
        if (size > 0) ev.context_window.push({ value: size, where: `${where} model_params.context` });
      }
    }
  }
  for (const key of ['model_id', 'model', 'modelName']) {
    if (isModelId(body[key])) ev.model.push({ value: body[key], where: `${where} ${key}` });
  }
  if (isModelId(body.modelName)) {
    const m = body.modelName.match(AGY_LEVEL_SUFFIX_RE);
    if (m) pushEffort(ev, m[1].toLowerCase(), `${where} modelName suffix`);
  }
  if (body.payload && typeof body.payload === 'object' && body.payload !== body) {
    hookEvidence(body.payload, ev, `${where}.payload`);
  }
}

function codexRecordEvidence(record, ev, where) {
  if (!record || typeof record !== 'object') return;
  const p = record.payload && typeof record.payload === 'object' ? record.payload : null;
  if (!p) return;
  if (record.type === 'turn_context') {
    pushEffort(ev, p.effort, `${where} turn_context.effort`);
    if (isModelId(p.model)) ev.model.push({ value: p.model, where: `${where} turn_context.model` });
  }
  if (record.type === 'event_msg' && p.type === 'token_count') {
    const info = p.info && typeof p.info === 'object' ? p.info : null;
    const last = info && info.last_token_usage;
    if (last && typeof last.input_tokens === 'number' && last.input_tokens > 0) {
      ev.context_used.push({ value: last.input_tokens, where: `${where} token_count.last_token_usage.input_tokens` });
    }
    if (info && typeof info.model_context_window === 'number' && info.model_context_window > 0) {
      ev.context_window.push({ value: info.model_context_window, where: `${where} token_count.model_context_window` });
    }
    const rl = p.rate_limits && typeof p.rate_limits === 'object' ? p.rate_limits : null;
    for (const key of ['primary', 'secondary']) {
      const w = rl && rl[key];
      if (w && typeof w === 'object') {
        ev.limits.push({ window_minutes: w.window_minutes, used_percent: w.used_percent,
          resets_at: w.resets_at, where: `${where} rate_limits.${key}` });
      }
    }
  }
}

function claudeRecordEvidence(record, ev, where) {
  if (!record || typeof record !== 'object') return;
  pushEffort(ev, record.effort, `${where} effort`);
  if (typeof record.perTurnEffort === 'string') pushEffort(ev, record.perTurnEffort, `${where} perTurnEffort`);
  const m = record.message && typeof record.message === 'object' ? record.message : null;
  if (m && isModelId(m.model)) ev.model.push({ value: m.model, where: `${where} message.model` });
  const used = claudeContextUsed(m && m.usage);
  if (used > 0) ev.context_used.push({ value: used, where: `${where} message.usage` });
  if (record.modelUsage && typeof record.modelUsage === 'object') {
    for (const [model, u] of Object.entries(record.modelUsage)) {
      if (u && typeof u.contextWindow === 'number' && u.contextWindow > 0) {
        ev.context_window.push({ value: u.contextWindow, where: `${where} modelUsage.${model}.contextWindow` });
      }
    }
  }
}

// A Claude web session event as the Chat Watch projector posts it: the payload keeps its lifecycle
// shape and the stated levels ride BESIDE it as `stats` {effort, model, usage, model_usage}
// (extensions/chat-watch/cowork-watch-signals.js projectEventStats).
function claudeWebEventEvidence(event, ev, where) {
  if (!event || typeof event !== 'object') return;
  const stats = event.stats && typeof event.stats === 'object' ? event.stats : null;
  if (!stats) return;
  pushEffort(ev, stats.effort, `${where} stats.effort`);
  if (isModelId(stats.model)) ev.model.push({ value: stats.model, where: `${where} stats.model` });
  const used = claudeContextUsed(stats.usage);
  if (used > 0) ev.context_used.push({ value: used, where: `${where} stats.usage` });
  if (stats.model_usage && typeof stats.model_usage === 'object') {
    for (const [model, u] of Object.entries(stats.model_usage)) {
      if (u && typeof u.contextWindow === 'number' && u.contextWindow > 0) {
        ev.context_window.push({ value: u.contextWindow, where: `${where} stats.model_usage.${model}.contextWindow` });
      }
    }
  }
}

// A Code web envelope's `level` {effort, model}: the session object's effort WITH the model it was
// set for (see STAT_FIELD_PATHS). The same rule the served card applies to it
// (lib/live_feed_stats/claude_web.js, session_metadata): both halves must be valid (a `[redacted:N]`
// placeholder is neither), and the effort counts only while the newest model the envelope's own
// events name (their init `stats.model`) is that model or none is named — Sonnet `low` under a
// Haiku init states no effort. The model id itself is a stated model either way.
function claudeWebLevelEvidence(body, ev, where) {
  const level = body && typeof body === 'object' ? body.level : null;
  if (!level || typeof level !== 'object' || Array.isArray(level)) return;
  if (!isEffortLevel(level.effort) || !isModelId(level.model)) return;
  ev.model.push({ value: level.model, where: `${where} level.model` });
  let current = '';
  for (const e of Array.isArray(body.events) ? body.events : []) {
    const model = e && e.stats && typeof e.stats === 'object' ? e.stats.model : null;
    if (isModelId(model)) current = model;
  }
  if (current && current !== level.model) return;
  ev.effort.push({ value: level.effort, where: `${where} level.effort (${level.model})` });
}

function transcriptTextEvidence(text, ev, where) {
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (!t || t[0] !== '{') continue;
    let record;
    try { record = JSON.parse(t); } catch { continue; }
    codexRecordEvidence(record, ev, where);
    claudeRecordEvidence(record, ev, where);
  }
}

function servedRowEvidence(entry, ev, where) {
  const row = entry && typeof entry === 'object' ? entry.row : null;
  if (row && typeof row === 'object') {
    const lifecycle = row.lifecycle && typeof row.lifecycle === 'object' ? row.lifecycle : {};
    pushEffort(ev, lifecycle.effort, `${where} lifecycle.effort`);
    pushEffort(ev, row.effort, `${where} row.effort`);
    for (const usage of [row.usage, lifecycle.usage]) {
      if (!usage || typeof usage !== 'object') continue;
      if (typeof usage.context_used_tokens === 'number' && usage.context_used_tokens > 0) {
        ev.context_used.push({ value: usage.context_used_tokens, where: `${where} usage.context_used_tokens` });
      }
      if (typeof usage.context_window_tokens === 'number' && usage.context_window_tokens > 0) {
        ev.context_window.push({ value: usage.context_window_tokens, where: `${where} usage.context_window_tokens` });
      }
      for (const limit of Array.isArray(usage.limits) ? usage.limits : []) {
        if (limit && typeof limit === 'object') {
          ev.limits.push({ window_minutes: limit.window_minutes, used_percent: limit.used_percent,
            resets_at: limit.resets_at, where: `${where} usage.limits` });
        }
      }
    }
  }
  for (const e of Array.isArray(entry && entry.new_events) ? entry.new_events : []) {
    if (e && e.kind === 'meta') pushEffort(ev, e.effort, `${where} meta.effort`);
  }
}

function statLevelsEvidence(body, ev, where) {
  if (!body || typeof body !== 'object' || body.type !== 'stat_levels') return;
  if (body.record) codexRecordEvidence(body.record, ev, `${where} ${body.source || 'stat_levels'}`);
  if (body.summary && typeof body.summary === 'object') {
    pushEffort(ev, body.summary.reasoning_effort, `${where} summary.reasoning_effort`);
    const model = body.summary.current_model_id || body.summary.model_id;
    if (isModelId(model)) ev.model.push({ value: model, where: `${where} summary model` });
  }
  if (body.signals && typeof body.signals === 'object') {
    const s = body.signals;
    if (typeof s.contextTokensUsed === 'number' && s.contextTokensUsed > 0) {
      ev.context_used.push({ value: s.contextTokensUsed, where: `${where} signals.contextTokensUsed` });
    }
    if (typeof s.contextWindowTokens === 'number' && s.contextWindowTokens > 0) {
      ev.context_window.push({ value: s.contextWindowTokens, where: `${where} signals.contextWindowTokens` });
    }
  }
}

// A generic browser-chat bank, root and watch must agree on the ordinary local browser source.
// The conversation and tab are the snapshot's join keys. Unknown identity still enters a dated
// scoped check, but cannot provide its proof or claim a native-surface exemption.
function browserChatRecordingIdentity(rec) {
  const bank = typeof rec?.bank_provider === 'string' ? rec.bank_provider.match(/^browser-(chatgpt|claude|gemini|grok)$/) : null;
  const watch = rec?.watch_link;
  if (!bank || rec.provider !== bank[1] || rec.source !== 'local-browser'
      || (rec.surface !== undefined && rec.surface !== '')
      || watch?.kind !== 'browser_chat'
      || watch.provider !== bank[1] || typeof watch.conversation_id !== 'string'
      || !watch.conversation_id.trim()
      || (watch.source !== undefined && watch.source !== 'local-browser')
      || (watch.surface !== undefined && watch.surface !== '')
      || !Number.isInteger(watch.tab_id) || watch.tab_id <= 0) return '';
  return bank[1];
}

function nativeClaudeBrowserRecording(rec) {
  const watch = rec?.watch_link;
  if (watch?.kind !== 'browser_chat' || watch.provider !== 'claude'
      || typeof watch.conversation_id !== 'string' || !watch.conversation_id.trim()
      || (rec.surface !== undefined && rec.surface !== watch.surface)) return false;
  const surface = watch.surface;
  if (surface === 'cic') {
    return rec.provider === 'claude_in_chrome' && rec.bank_provider === 'claude-in-chrome'
      && rec.source === 'local' && (watch.source === undefined || watch.source === 'local')
      && watch.tab_id == null && isBrowserCic(watch);
  }
  if (!['code', 'cowork', 'design'].includes(surface) || rec.provider !== 'claude') return false;
  const legacyCowork = surface === 'cowork' && rec.bank_provider === 'browser-claude'
    && rec.source === 'local' && (watch.source === undefined || watch.source === 'local')
    && Number.isInteger(watch.tab_id) && watch.tab_id > 0;
  const nativeWeb = rec.bank_provider === `claude-${surface}-browser`
    && rec.source === 'local-browser' && watch.source === 'local-browser'
    && watch.tab_id == null;
  if (!legacyCowork && !nativeWeb) return false;
  if (surface === 'code') return isBrowserCode(watch);
  // A workspace session's page is its /cowork/<cse> route or its bound /chat/<uuid> page (merged transport).
  if (surface === 'cowork') return isCoworkSessionId(watch.conversation_id)
    && (coworkSessionFromUrl(watch.url) === watch.conversation_id
      || boundChatUrl(watch.url, watch.conversation_id, watch.chat_conversation_id));
  const design = parseDesignIdentity(watch.conversation_id);
  return !!design && designProjectFromUrl(watch.url) === design.project_id;
}

function ordinaryBrowserChatRecording(rec) {
  return !nativeClaudeBrowserRecording(rec);
}

function browserSnapshotEffortEvidence(rec, where = '') {
  const provider = browserChatRecordingIdentity(rec);
  if (!provider || !ordinaryBrowserChatRecording(rec) || !['chatgpt', 'claude'].includes(provider)) return [];
  const watch = rec.watch_link;
  const found = [];
  for (const row of Array.isArray(rec.browser_chat_events) ? rec.browser_chat_events : []) {
    if (row?.type !== 'snapshot') continue;
    const body = row.body;
    if (body?.provider !== provider || body.conversation_id !== watch.conversation_id
        || body.tab_id !== watch.tab_id) continue;
    const level = browserSnapshotEffort(body.effort);
    if (level) found.push({ value: level,
      where: `${where ? `${where} ` : ''}browser_chat_events snapshot.body.effort (${provider})` });
  }
  return found;
}

/**
 * Every effort / model / usage value a recording carries at a declared path (or in a served row).
 * Parallel bundles are read leg by leg (`agents[]`). Values are raw observations; the grader decides
 * what counts.
 */
function statEvidenceFromRecording(recording, ev = emptyEvidence(), where = '') {
  const nativeBrowser = require('./claude_browser_native_capture');
  if (nativeBrowser.isNativeClaudeBrowserCaptureCandidate(recording)) {
    if (nativeBrowser.replayNativeClaudeBrowserCapture(recording).pass)
      pushEffort(ev, typeof recording.effort === 'string' ? recording.effort.toLowerCase() : recording.effort,
        `${where}validated native browser effort metadata`);
    return ev;
  }
  const rec = recording && typeof recording === 'object' ? recording : {};
  const at = (label) => (where ? `${where} ${label}` : label);
  for (const e of Array.isArray(rec.hook_events) ? rec.hook_events : []) hookEvidence(e && e.body, ev, at('hook'));
  const transcripts = rec.transcripts && typeof rec.transcripts === 'object' ? rec.transcripts : {};
  for (const text of Object.values(transcripts)) {
    if (typeof text === 'string') transcriptTextEvidence(text, ev, at('transcript'));
  }
  // A Grok CLI 2.0.9 unified-store recording (grok_source "unified-store") states effort and context in its decoded
  // store (each turn's and the session's effort, root 5 {used, max}), not in summary.json / signals.json: read through
  // the production reader (lib/grok_unified_replay.js grokUnifiedChannelEvidence). Null for every other recording.
  const unified = require('./grok_unified_replay').grokUnifiedChannelEvidence(rec);
  for (const row of unified ? unified.effort : []) pushEffort(ev, row.value, at(row.where));
  for (const key of ['context_used', 'context_window']) {
    for (const row of unified ? unified[key] : []) if (row.value > 0) ev[key].push({ value: row.value, where: at(row.where) });
  }
  for (const s of Array.isArray(rec.extra_signals) ? rec.extra_signals : []) {
    if (!s || typeof s !== 'object') continue;
    if (s.kind === 'live_feed') servedRowEvidence(s.body, ev, at('served row'));
    else statLevelsEvidence(s.body, ev, at('extra_signals'));
  }
  for (const entry of Array.isArray(rec.live_feed_rows) ? rec.live_feed_rows : []) {
    servedRowEvidence(entry, ev, at('served row'));
  }
  for (const row of Array.isArray(rec.claude_web_events) ? rec.claude_web_events : []) {
    for (const e of Array.isArray(row && row.body && row.body.events) ? row.body.events : []) {
      claudeWebEventEvidence(e, ev, at('claude_web_events'));
    }
    for (const o of Array.isArray(row && row.body && row.body.observations) ? row.body.observations : []) {
      const selector = o && typeof o === 'object' ? o.model_selector : null;
      if (selector && typeof selector.effort === 'string') {
        pushEffort(ev, selector.effort.toLowerCase(), at('claude_web_events model_selector.effort'));
      }
    }
    claudeWebLevelEvidence(row && row.body, ev, at('claude_web_events'));
  }
  for (const row of Array.isArray(rec.cic_panel_events) ? rec.cic_panel_events : []) {
    const chip = row && row.line && typeof row.line.model === 'string' ? splitCicModelChip(row.line.model) : null;
    if (chip && chip.effort) pushEffort(ev, chip.effort, at('cic_panel_events model chip'));
  }
  ev.effort.push(...browserSnapshotEffortEvidence(rec, where));
  // Cloud Cowork's AX recorder retains the exact model pill at the recording root. Reuse its
  // lifecycle/model validator after qualifying the canonical source and watch link, rather than
  // treating arbitrary root model text as evidence. Replay performs no native reads.
  if (rec.provider === 'claude_cloud_cowork' && rec.bank_provider === 'claude-cloud-cowork'
    && (rec.scenario === 'native-child-folder-permission'
      || rec.scenario === 'native-self-wakeup-cowork'
      || rec.scenario === 'happy-path-parallel' && rec.capture_family === 'native-parallel-gates')) {
    const { dir, transcripts, main_logs, ...capture } = rec;
    const compact = (dir === undefined || typeof dir === 'string')
      && !Object.keys(transcripts || {}).length && !Object.keys(main_logs || {}).length;
    try {
      const replay = !compact ? { pass: false }
        : rec.scenario === 'native-child-folder-permission'
          ? require('./claude_cowork_cloud_child_folder_permission_capture').replayCloudCoworkChildFolderPermissionCapture(capture)
        : rec.scenario === 'native-self-wakeup-cowork'
          ? require('./claude_cowork_cloud_wakeup_capture').replayCloudCoworkWakeupCapture(capture)
          : require('./claude_cowork_cloud_parallel_gates_capture').replayCloudCoworkParallelGatesCapture(capture);
      if (replay.pass) {
        pushEffort(ev, splitCicModelChip(rec.model).effort, at('validated native Cowork model pill'));
      }
    } catch { /* malformed native proof states no effort */ }
  }
  const cloudLink = rec.watch_link;
  if (rec.provider === 'claude_cloud_cowork' && rec.bank_provider === 'claude-cloud-cowork'
    && rec.source === 'local' && rec.execution_mode === 'cloud'
    && cloudLink?.kind === 'ide_agent' && cloudLink.provider === 'claude_cloud_cowork'
    && cloudLink.source === 'local' && cloudLink.surface === 'cowork'
    && cloudLink.execution_mode === 'cloud') {
    const childCard = rec.scenario === 'basic-sub-agent';
    const chip = splitCicModelChip(rec.model);
    const orderedChildren = rec.scenario === 'sequential-sub-agent'
      && rec.observation_time_semantics === 'poll_command_start_lower_bound';
    const fileTool = rec.scenario === 'happy-path'
      && rec.tool_identity_kind === 'local_ax_cse_turn_file_card';
    const twoFields = rec.scenario === 'complex-question'
      && Array.isArray(rec.question_ids) && rec.question_ids.length === 2;
    const folderPermission = rec.scenario === 'permission'
      && rec.gate_identity_kind === 'exact_cse_turn_folder_reason_digest';
    const wakeupCapture = rec.scenario === 'native-self-wakeup-cowork';
    const delayedCheckinCapture = rec.scenario === 'native-delayed-checkin-cowork';
    const supervisionCapture = rec.scenario === 'native-monitor-supervision-stop';
    const monitorCapture = ['native-monitor-parent-background', 'native-monitor-stream']
      .includes(rec.scenario)
      && rec.hold_policy === 'hold_same_turn_through_monitor_completion';
    const { dir: monitorDir, transcripts: monitorTranscripts,
      main_logs: monitorMainLogs, ...monitorRecording } = rec;
    const monitorCompact = (monitorDir === undefined || typeof monitorDir === 'string')
      && !Object.keys(monitorTranscripts || {}).length
      && !Object.keys(monitorMainLogs || {}).length;
    const observed = childCard || orderedChildren || fileTool || twoFields || folderPermission
      || monitorCapture || wakeupCapture || supervisionCapture || delayedCheckinCapture
      || (Array.isArray(rec.ax_lifecycle) && rec.ax_lifecycle.length > 0
      && rec.ax_lifecycle.every(row => /^[0-9a-f]{64}$/.test(String(row?.observed_model_sha256 || ''))));
    if (chip.effort && observed) {
      try {
        const replay = childCard
          ? require('./claude_cowork_cloud_child_recording').replayCloudCoworkChildRecording(rec)
          : (wakeupCapture || supervisionCapture || delayedCheckinCapture)
            ? !monitorCompact ? { pass: false }
              : wakeupCapture
                ? require('./claude_cowork_cloud_wakeup_capture').replayCloudCoworkWakeupCapture(monitorRecording)
                : supervisionCapture
                  ? require('./claude_cowork_cloud_supervision_capture').replayCloudCoworkSupervisionCapture(monitorRecording)
                  : require('./claude_cowork_cloud_delayed_checkin_capture').replayCloudCoworkDelayedCheckinCapture(monitorRecording)
          : monitorCapture
            ? monitorCompact
              ? require('./claude_cowork_cloud_monitor_capture')
                .replayCloudCoworkMonitorCapture(monitorRecording)
              : { pass: false }
          : orderedChildren
            ? require('./claude_cowork_cloud_ordered_children_recording')
              .replayCloudCoworkOrderedChildrenRecording(rec)
          : folderPermission
            ? require('./claude_cowork_cloud_permission_recording')
              .replayCloudCoworkFolderPermissionRecording(rec)
          : fileTool
            ? require('./claude_cowork_cloud_tool_recording').replayCloudCoworkFileToolRecording(rec)
            : twoFields
              ? require('./claude_cowork_cloud_structured_question_recording')
                .replayCloudCoworkStructuredQuestionRecording(rec)
          : require('./claude_cowork_cloud_recording').replayCloudCoworkRecording(rec);
        if (replay.pass) {
          pushEffort(ev, chip.effort, at('cloud Cowork validated native AX model pill'));
        }
      } catch { /* malformed or incomplete native proof states no effort */ }
    }
  }
  for (const [index, agent] of (Array.isArray(rec.agents) ? rec.agents : []).entries()) {
    statEvidenceFromRecording(agent, ev, at(`agent ${index + 1}`));
  }
  return ev;
}

module.exports = {
  EFFORT_LEVEL_RE,
  MODEL_ID_RE,
  MONEY_KEY_RE,
  STAT_FIELD_PATHS,
  isPlaceholder,
  isEffortLevel,
  browserSnapshotEffort,
  browserChatRecordingIdentity,
  ordinaryBrowserChatRecording,
  browserSnapshotEffortEvidence,
  isModelId,
  isLimitLabel,
  numericProjection,
  projectHookEffort,
  projectCursorModelParam,
  projectTokenUsage,
  projectModelUsage,
  projectCodexTokenInfo,
  projectCodexRateLimits,
  projectGrokSummary,
  projectGrokSignals,
  statEvidenceFromRecording,
};
