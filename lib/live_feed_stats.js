'use strict';

/*
 * live_feed_stats.js — the U10/U11 extension point: what a platform STATES about the effort a turn
 * runs at and the usage it has consumed, read by one small reader per platform family.
 *
 * WHY A SEPARATE SEAM. The live-feed card shows `model · effort` on its status line (U10) and a
 * usage drop-down under the pixel character (U11). Each platform states these facts in its own
 * place (a Codex rollout's turn_context / token_count records, Grok's signals.json, the Claude usage
 * cache …), so each FAMILY gets its own reader file under lib/live_feed_stats/<family>.js, and the
 * core (lib/live_feed_service.js, public/live_feed_ui.js) only ever sees the normalized shape below.
 * A new family adds its own file plus ONE literal `require` line at the bottom of this module (a
 * literal require, so the public export's lib closure — scripts/public-release/export-public.js —
 * follows it).
 *
 * THE SHAPES (only what the platform states; never a placeholder, never a default):
 *
 *   stats = { effort?, model?, stated_at?, usage? }
 *     effort     the reasoning-effort word as the platform writes it ('low', 'high', 'xhigh' …)
 *     model      the model id the same record names
 *     stated_at  ISO time of the record that stated effort/model (lets a tail stamp its meta row)
 *
 *   usage = { context_used_tokens?, context_window_tokens?, input_tokens?, output_tokens?,
 *             cache_read_input_tokens?, turn_tokens_stated_at?, limits?: [limit], source?, stated_at? }
 *     context_used_tokens    tokens the model holds in context after the latest response (> 0)
 *     context_window_tokens  the model's context window (> 0)
 *     input_tokens / output_tokens / cache_read_input_tokens
 *                            the latest turn's summed per-call token counts, each only as stated
 *                            (a safe integer >= 0; the Auto Context usage names). A count the
 *                            platform does not state is absent, never 0. They travel as one group
 *                            (see advanceUsage) with their OWN acquisition time:
 *     turn_tokens_stated_at  ISO time the turn counts were read (their source's write time). Always
 *                            present with the counts; never borrowed from an older context reading.
 *     source                 which reader stated the context (or, with no context, the turn
 *                            counts, else the limits)
 *     stated_at              ISO time of the context reading (or, with no context, the newest limit)
 *   limit = { label, window_minutes, used_percent, resets_at?, source?, stated_at? }
 *     label          named by the window LENGTH, never by position: '5-hour', 'Weekly', '2-day' …,
 *                    plus a stated bucket name in parentheses ('Weekly (Fable)')
 *     window_minutes the window length in minutes (> 0)
 *     used_percent   percent of the window used (a finite number >= 0, as stated)
 *     resets_at      ISO time the window resets
 *     stated_at      ISO time of the reading (a stale reading is shown "as of" that time)
 *   A ChatGPT account limit or credit_balance (source chatgpt-account-usage-cache) is account-scoped (quota_scope
 *   'account') with observed_at, its conversation/thread account binding and the entry's hash
 *   (lib/chatgpt_account_usage_cache.js); only Codex Cloud and Work-cloud tasks get it, never Chat.
 *   extra_usage is qualified native account spend, with explicit units, freshness and local-sign-in scope; for a
 *   Codex Cloud, Work cloud or Work local task (source chatgpt-account-usage-cache, kind 'spend-control') it is instead
 *   the ChatGPT account's stated spend-control / credit-overage STATE, bound to the task's account, never money
 *   (lib/chatgpt_account_extra_usage.js; never Chat). No inferred balances, periods or task costs.
 *   account_limits_off = { source: 'claude-usage-cache', reason: 'switched_off' } (serve-time only, never recorded): the
 *   local Claude task's account limits are not read because Orchestra's own reading is switched off in Settings
 *   (lib/live_feed_stats/claude_account.js); the card says so instead of showing a reading.
 *   The whole `usage` object is omitted when nothing is stated.
 *
 *   stats.native_schedules (serve-time only, never recorded): the native scheduled tasks bound to the watch's own
 *   conversation/thread, shaped and admitted by lib/native_schedules.js (lib/live_feed_stats/native_schedules.js).
 *
 * THE API.
 *   registerStatsReader(platformIds, reader) → unregister()
 *     platformIds  one id or a list, as platformIdForWatch() names them (below)
 *     reader       { name, fromRecords?(records, ctx), forWatch?(watch, ctx) }
 *                   fromRecords: PURE; turns the platform's own raw records (rollout lines, a parsed
 *                     signals.json, …) into a raw stats object. It must ignore records it does not
 *                     recognise — several readers can serve one platform.
 *                   forWatch: serve-time facts that belong to no record of the task (e.g. the Claude
 *                     account limits read from a shared cache file). Called on every feed build, so
 *                     it must be cheap (memoize its own reads).
 *                   Either may return null. A throwing reader is ignored.
 *   statsFor(target, records?, ctx?) → stats | null
 *     target   a watch (tracking object) or a platform id
 *     records  given → every registered fromRecords for that platform runs over them (ctx.reader
 *              narrows to one reader by name); omitted → every forWatch runs. Results are
 *              normalized and merged.
 *   recordTaskStats(ring, taskId, watch, stats) → boolean
 *     A tail adapter records what it read for one task. Held per live-feed ring (the object every
 *     adapter already has), per task, LRU-bounded, and tied to the watch's binding: a task relinked
 *     to another session never serves the old binding's numbers. A new `usage` reading replaces the
 *     context fields it states and, when it states limits, the whole limit list.
 *   taskStats(ring, taskId, watch) → { effort, model, usage } | null   (what the service serves)
 *   mergeUsage(taskUsage, accountUsage) → usage | null   (limits unioned by label)
 *   normalizeUsage(raw) / normalizeStats(raw) / limitLabel(minutes, name) / platformIdForWatch(watch)
 */

const { bindingKeyForWatch } = require('./live_feed_archive_store');
const { isChatGptWorkWatch, isChatGptBrowserWatch, chatGptBrowserRoute } = require('./watch_attribution');
const { isBrowserCode } = require('./browser_code');
const { isBrowserCowork } = require('./browser_cowork');
const { isBrowserDesign } = require('./browser_design');
const { isBrowserCic } = require('./browser_cic');
const { agyPlatformIdForGeminiWatch } = require('./agy_frontend');

const DEFAULT_MAX_TASKS_PER_RING = 200;

/* ------------------------------------------------------------------ platform ids */

/**
 * The platform id a watch belongs to — the ids the Megalist and the platform packs use:
 *   codex, codex-desktop, codex-plugin, chatgpt-work, chatgpt-chrome,
 *   claude-code, claude-code-desktop, claude-code-plugin, claude-cowork, claude-cowork-cloud,
 *   claude-code-browser, claude-cowork-browser, claude-design-browser, claude-in-chrome,
 *   cursor-cli, cursor-ide, agy-cli, agy-app, grok-cli, browser-<provider>, terminal.
 * The id says WHICH product; whether the task runs over ssh stays on the watch (`source`), so a
 * reader that must behave differently over ssh reads it there. '' for an unknown watch.
 */
function platformIdForWatch(wt) {
  if (!wt || typeof wt !== 'object') return '';
  const provider = String(wt.provider || '').trim().toLowerCase();
  const surface = String(wt.surface || '').trim().toLowerCase();
  if (wt.kind === 'process') return 'terminal';
  if (wt.kind === 'browser_chat') {
    if (isBrowserCode(wt)) return 'claude-code-browser';
    if (isBrowserCowork(wt)) return 'claude-cowork-browser';
    if (surface === 'design' && isBrowserDesign(wt)) return 'claude-design-browser';
    if (isBrowserCic(wt)) return 'claude-in-chrome';
    // A chatgpt.com conversation is counted under the route its page's record states (lib/watch_attribution.js chatGptBrowserRoute): a
    // Work-tab conversation the browser route of chatgpt-work-cloud, never browser-chatgpt; a Chat-tab one browser-chatgpt; and, until
    // the record says Chat or Work, none ('', Kaj 2026-11-11), so one conversation is never counted under two surfaces.
    if (isChatGptBrowserWatch(wt)) return chatGptBrowserRoute(wt) || '';
    return provider ? `browser-${provider}` : 'browser';
  }
  if (wt.kind === 'cursor' || provider === 'cursor_cli' || provider === 'cursor_ide' || provider === 'cursor') {
    // A linked Cursor IDE watch carries surface 'desktop' (lib/cursor_cli_permission.js
    // cursorSurfaceFromVersion: a CalVer cursor_version is the CLI, anything else the IDE app).
    return provider === 'cursor_ide' || surface === 'ide' || surface === 'desktop' ? 'cursor-ide' : 'cursor-cli';
  }
  if (wt.kind !== 'ide_agent') return '';
  if (provider === 'codex') {
    if (surface === 'codex-desktop-cloud' && wt.execution_mode === 'cloud') return 'codex-desktop-cloud';
    if (isChatGptWorkWatch(wt)) return 'chatgpt-work';
    if (surface === 'chrome') return 'chatgpt-chrome';
    if (surface.includes('desktop')) return 'codex-desktop';
    if (surface.includes('plugin') || surface.includes('vscode')) return 'codex-plugin';
    return 'codex';
  }
  if (provider === 'claude') {
    if (surface === 'claude-code-desktop-cloud' && wt.execution_mode === 'cloud') return 'claude-code-desktop-cloud';
    if (surface.includes('desktop')) return 'claude-code-desktop';
    if (surface.includes('plugin') || surface.includes('vscode')) return 'claude-code-plugin';
    return 'claude-code';
  }
  if (provider === 'claude_cowork') return wt.execution_mode === 'cloud' ? 'claude-cowork-cloud' : 'claude-cowork';
  if (provider === 'grok') return 'grok-cli';
  // ChatGPT server conversations in the desktop app: the surface is the platform (Chat, Work cloud).
  if (provider === 'chatgpt_desktop') return surface === 'chatgpt-chat' || surface === 'chatgpt-work-cloud' ? surface : '';
  // AGY: data root + conversation-DB source decide (lib/agy_frontend.js); a shared-root watch of
  // unknown frontend gets '' rather than being assumed agy-app.
  if (provider === 'gemini' || provider === 'gemini_cli') return agyPlatformIdForGeminiWatch(wt, surface);
  return provider;
}

/* ------------------------------------------------------------------ registry */

/** @type {Map<string, object[]>} platform id → readers, in registration order */
const readersByPlatform = new Map();

function registerStatsReader(platformIds, reader) {
  const ids = (Array.isArray(platformIds) ? platformIds : [platformIds])
    .map((id) => String(id || '').trim())
    .filter(Boolean);
  if (!ids.length) throw new Error('registerStatsReader needs at least one platform id');
  if (!reader || typeof reader !== 'object' || !String(reader.name || '').trim()) {
    throw new Error('registerStatsReader needs a reader with a name');
  }
  if (typeof reader.fromRecords !== 'function' && typeof reader.forWatch !== 'function') {
    throw new Error('a stats reader needs fromRecords() or forWatch()');
  }
  for (const id of ids) {
    const list = readersByPlatform.get(id) || [];
    if (!list.includes(reader)) list.push(reader);
    readersByPlatform.set(id, list);
  }
  return function unregister() {
    for (const id of ids) {
      const list = (readersByPlatform.get(id) || []).filter((r) => r !== reader);
      if (list.length) readersByPlatform.set(id, list);
      else readersByPlatform.delete(id);
    }
  };
}

function readersFor(platformId) {
  return (readersByPlatform.get(String(platformId || '')) || []).slice();
}

/* ------------------------------------------------------------------ normalization */

/** A string the platform actually stated: non-empty, and never a sanitizer placeholder. */
function statedString(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text || /^\[redacted/i.test(text)) return '';
  return text;
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** ISO string for an epoch (seconds or ms) or a parseable date string; '' when unusable. */
function isoTime(value) {
  let ms = null;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    ms = value < 1e11 ? value * 1000 : value; // epoch seconds (Codex resets_at) vs epoch ms
  } else if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value.trim());
    ms = Number.isFinite(parsed) ? parsed : null;
  }
  if (ms == null || ms <= 0) return '';
  try {
    return new Date(ms).toISOString();
  } catch {
    return '';
  }
}

/** A window named by its LENGTH: 300 → '5-hour', 10080 → 'Weekly', plus '(name)' when stated. */
function limitLabel(windowMinutes, name) {
  const minutes = finiteNumber(windowMinutes);
  if (minutes == null || minutes <= 0) return '';
  let base;
  if (minutes === 10080) base = 'Weekly';
  else if (minutes === 1440) base = 'Daily';
  else if (minutes % 10080 === 0) base = `${minutes / 10080}-week`;
  else if (minutes % 1440 === 0) base = `${minutes / 1440}-day`;
  else if (minutes % 60 === 0) base = `${minutes / 60}-hour`;
  else base = `${Math.round(minutes)}-minute`;
  const bucket = statedString(name);
  return bucket ? `${base} (${bucket})` : base;
}

/** One limit, or null when it does not state a window length and a numeric percent. */
function normalizeLimit(raw, defaults = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const source = statedString(raw.source) || statedString(defaults.source);
  const windowMinutes = finiteNumber(raw.window_minutes);
  const usedPercent = finiteNumber(raw.used_percent);
  // ChatGPT account plan limits (the app's own wham/usage cache entry, lib/chatgpt_account_usage_cache.js):
  // account-scoped, observed at the entry's HTTP Date, bound to the task's conversation/thread account.
  if (source === 'chatgpt-account-usage-cache') return require('./chatgpt_account_usage_cache').normalizeAccountLimit(raw, limitLabel);
  if (source === 'claude-desktop-function-hook-session-usage') {
    const { RATE_WINDOWS } = require('./claude_desktop_context_window_source');
    const at = isoTime(raw.stated_at), reset = isoTime(raw.resets_at);
    if (!Object.hasOwn(RATE_WINDOWS, raw.native_kind) || windowMinutes !== RATE_WINDOWS[raw.native_kind]
      || raw.quota_scope !== 'native-desktop-session-reported' || raw.execution_account_verified !== false
      || usedPercent == null || usedPercent < 0 || usedPercent > 100 || !at || !reset || reset <= at) return null;
    return { label: 'Claude Desktop SDK · ' + limitLabel(windowMinutes), source,
      native_kind: raw.native_kind, window_minutes: windowMinutes, used_percent: usedPercent,
      resets_at: reset, stated_at: at, quota_scope: raw.quota_scope, execution_account_verified: false };
  }
  if (source === 'claude-cloud-cowork-native-query-limits') {
    const nativeKind = raw.native_kind, duration = nativeKind === 'five_hour' ? 300 : nativeKind === 'seven_day' ? 10080 : null;
    const at = isoTime(raw.stated_at), reset = isoTime(raw.resets_at);
    const id = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value);
    const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
    if (!duration || raw.window_minutes !== duration || usedPercent == null || usedPercent < 0
      || raw.quota_scope !== 'native-cloud-session-reported' || raw.execution_account_verified !== false
      || raw.historical !== true || !at || !reset || !/^cse_[A-Za-z0-9]{1,160}$/.test(raw.session_id || '')
      || !id(raw.query_id) || !id(raw.sdk_session_id) || !id(raw.native_event_id)
      || typeof raw.native_sequence !== 'string' || !/^\d{1,20}$/.test(raw.native_sequence) || !Number.isSafeInteger(raw.content_epoch) || raw.content_epoch < 0
      || !['source_key', 'source_epoch', 'cache_owner_sha256', 'native_key_sha256', 'native_value_sha256'].every(k => hash(raw[k]))) return null;
    return { label: 'Historical Cloud session · ' + limitLabel(duration), window_minutes: duration,
      used_percent: usedPercent, resets_at: reset, stated_at: at, source,
      quota_scope: raw.quota_scope, execution_account_verified: false, historical: true, native_kind: nativeKind,
      session_id: raw.session_id, query_id: raw.query_id, sdk_session_id: raw.sdk_session_id,
      native_event_id: raw.native_event_id, native_sequence: raw.native_sequence, content_epoch: raw.content_epoch,
      source_key: raw.source_key, source_epoch: raw.source_epoch, cache_owner_sha256: raw.cache_owner_sha256,
      native_key_sha256: raw.native_key_sha256, native_value_sha256: raw.native_value_sha256 };
  }
  if (source === 'agy-cli-native-account-quota') {
    const label = statedString(raw.label), observedAt = isoTime(raw.observed_at), reset = isoTime(raw.resets_at);
    const bucketName = statedString(raw.display_name), groupName = statedString(raw.group_display_name);
    const nativeLabel = groupName + ' · ' + bucketName;
    if (['host', 'remote_host', 'execution_route'].some(k => Object.hasOwn(raw, k))) return null;
    const historicalLabel = 'Historical local Antigravity CLI sign-in · ' + nativeLabel;
    const nativeWindow = statedString(raw.native_window), duration = nativeWindow === 'weekly' ? 10080 : nativeWindow === '5h' ? 300 : null;
    const remaining = finiteNumber(raw.remaining_fraction), remainingPercent = finiteNumber(raw.remaining_percent);
    if (!label || label.length > 600 || !bucketName || !groupName || ![nativeLabel, historicalLabel].includes(label)
      || !observedAt || !reset || !duration
      || raw.quota_scope !== 'current-local-native-sign-in' || raw.execution_account_verified !== false
      || raw.historical !== true || raw.disabled === true || remaining == null || remaining < 0 || remaining > 1
      || usedPercent == null || usedPercent !== 100 * (1 - remaining) || remainingPercent !== 100 * remaining
      || !statedString(raw.bucket_id) || !statedString(raw.group_display_name)
      || !['source_epoch', 'native_response_sha256', 'credential_owner_sha256'].every(k => /^[a-f0-9]{64}$/.test(raw[k] || ''))) return null;
    return { label: historicalLabel, window_minutes: duration,
      bucket_id: raw.bucket_id, display_name: bucketName, group_display_name: groupName,
      used_percent: usedPercent, remaining_percent: remainingPercent, remaining_fraction: remaining,
      resets_at: reset, observed_at: observedAt, source, quota_scope: raw.quota_scope,
      historical: true, execution_account_verified: false,
      ...(statedString(raw.native_version) ? { native_version: raw.native_version } : {}),
      native_window: nativeWindow, native_bucket_id: raw.bucket_id, native_group: raw.group_display_name,
      source_epoch: raw.source_epoch, native_response_sha256: raw.native_response_sha256,
      credential_owner_sha256: raw.credential_owner_sha256 };
  }
  if (raw.source === 'claude-code-browser-organization-usage') {
    const label = statedString(raw.label), observedAt = isoTime(raw.observed_at), reset = isoTime(raw.resets_at);
    if (raw.quota_scope !== 'current-local-native-sign-in-organization' || raw.execution_account_verified !== false
      || windowMinutes != null || usedPercent == null || usedPercent < 0 || usedPercent > 100
      || !label || label.length > 200 || !observedAt || !reset || !statedString(raw.native_kind)
      || !statedString(raw.native_group)) return null;
    return { label, used_percent: usedPercent, resets_at: reset, observed_at: observedAt,
      source: raw.source, quota_scope: raw.quota_scope, execution_account_verified: false,
      native_kind: raw.native_kind, native_group: raw.native_group,
      ...(statedString(raw.scope_model) ? { scope_model: raw.scope_model } : {}),
      ...(statedString(raw.scope_surface) ? { scope_surface: raw.scope_surface } : {}) };
  }
  // Native model quotas can state a percentage and reset without a window length.
  // Keep their explicit sign-in scope; never infer a duration from the reset date.
  if (source === 'agy-native-user-status') {
    const financial = require('../public/financial_usage');
    const label = statedString(raw.label), at = isoTime(raw.stated_at), reset = isoTime(raw.resets_at);
    if (!financial.localAgyScope(raw) || windowMinutes != null || usedPercent == null || usedPercent < 0 || usedPercent > 100
      || !label || label.length > 200 || !at || !reset) return null;
    return { label, used_percent: usedPercent, resets_at: reset, stated_at: at,
      source, quota_scope: raw.quota_scope, execution_account_verified: false };
  }
  if (windowMinutes == null || windowMinutes <= 0 || usedPercent == null || usedPercent < 0) return null;
  const label = limitLabel(windowMinutes, raw.name);
  if (!label) return null;
  const name = statedString(raw.name);
  const out = { label, ...(name ? { name } : {}), window_minutes: windowMinutes, used_percent: usedPercent };
  if (raw.quota_scope === 'exact-native-browser-request-account' && raw.source === 'claude-browser-message-limit') {
    out.label += ' (browser account)'; out.quota_scope = raw.quota_scope; out.execution_account_verified = false;
    if (statedString(raw.native_kind)) out.native_kind = raw.native_kind;
    if (statedString(raw.native_group)) out.native_group = raw.native_group;
  }
  const claudeAccount = source === 'claude-usage-cache';
  if (claudeAccount) {
    const observedAt = isoTime(raw.observed_at);
    if (raw.execution_account_verified !== false || !observedAt) return null;
    // A local reading never carries a host or the ssh route.
    if (claudeRemoteSigninScope(raw) === null) return null;
    out.label = 'Current local Claude sign-in · ' + out.label;
    Object.assign(out, { quota_scope: raw.quota_scope, execution_account_verified: false, observed_at: observedAt });
  }
  const resetsAt = isoTime(raw.resets_at);
  if (resetsAt) out.resets_at = resetsAt;
  if (source) out.source = source;
  const statedAt = claudeAccount ? '' : isoTime(raw.stated_at) || isoTime(defaults.stated_at);
  if (statedAt) out.stated_at = statedAt;
  return out;
}

function dedupeLimitsByLabel(limits) {
  const byLabel = new Map();
  for (const limit of limits) byLabel.set(limit.label, limit); // the later statement wins
  return [...byLabel.values()];
}

/** Native account period metadata is independent of measured percent/turn context. */
function normalizePeriod(raw) {
  if (!raw || typeof raw !== 'object' || raw.source !== 'grok-native-billing-period'
    || !['current-local-native-sign-in'].includes(raw.quota_scope) || raw.historical !== true || raw.execution_account_verified !== false
    || Object.hasOwn(raw, 'used_percent') || Object.hasOwn(raw, 'unlimited')) return null;
  if (['host', 'remote_host', 'execution_route'].some(k => Object.hasOwn(raw, k))) return null;
  const { nativeTime } = require('./grok_account_period');
  const start = nativeTime(raw.starts_at), end = nativeTime(raw.ends_at), at = nativeTime(raw.observed_at);
  const type = raw.native_period_type;
  if (start == null || end == null || at == null || end <= start || at < start || at >= end || at > Date.now()
    || !(type === 'USAGE_PERIOD_TYPE_WEEKLY' && end - start === 7 * 86400000
      || type === 'USAGE_PERIOD_TYPE_MONTHLY' && end - start >= 27 * 86400000 && end - start <= 32 * 86400000)
    || !['source_epoch', 'account_id_sha256', 'native_response_sha256'].every(k => /^[a-f0-9]{64}$/.test(raw[k] || ''))) return null;
  // Native credit use within this period (percent of the period's credit allowance, as stated).
  const percent = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100000;
  if (Object.hasOwn(raw, 'credit_usage_percent') && !percent(raw.credit_usage_percent)) return null;
  if (Object.hasOwn(raw, 'product_usage') && (!Array.isArray(raw.product_usage) || raw.product_usage.length > 16
    || raw.product_usage.some(e => !e || typeof e.product !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$/.test(e.product) || !percent(e.usage_percent)))) return null;
  return { label: 'Historical local Grok sign-in · ' + (type === 'USAGE_PERIOD_TYPE_WEEKLY' ? 'Weekly' : 'Monthly') + ' credit period',
    source: raw.source, quota_scope: raw.quota_scope,
    historical: true, execution_account_verified: false,
      ...(statedString(raw.native_version) ? { native_version: raw.native_version } : {}),
    native_period_type: type, starts_at: raw.starts_at, ends_at: raw.ends_at, observed_at: raw.observed_at,
    ...(Object.hasOwn(raw, 'credit_usage_percent') ? { credit_usage_percent: raw.credit_usage_percent } : {}),
    ...(Object.hasOwn(raw, 'product_usage') ? { product_usage: raw.product_usage.map(e => ({ product: e.product, usage_percent: e.usage_percent })) } : {}),
    source_epoch: raw.source_epoch, account_id_sha256: raw.account_id_sha256, native_response_sha256: raw.native_response_sha256 };
}
function mergePeriods(first, second) {
  const entries = new Map();
  for (const raw of [...(Array.isArray(first) ? first : []), ...(Array.isArray(second) ? second : [])].slice(-8)) {
    const p = normalizePeriod(raw); if (p) entries.set(p.source, p);
  }
  return [...entries.values()];
}

// A Claude account value's sign-in scope: false for the local sign-in (no host fields), null for anything else
// (refused; SSH tracking was removed, so a remote sign-in is refused too).
function claudeRemoteSigninScope(raw) {
  const extra = ['host', 'remote_host', 'execution_route', 'reading_shared_with'];
  if (raw.quota_scope === 'current-local-native-sign-in') return extra.some(k => Object.hasOwn(raw, k)) ? null : false;
  return null;
}

// Extra spend is a fresh local sign-in observation, never a task cost or inferred balance.
function normalizeExtraUsage(raw) {
  // A ChatGPT account's stated spend-control state (lib/chatgpt_account_extra_usage.js): never money.
  if (raw && raw.source === 'chatgpt-account-usage-cache') return require('./chatgpt_account_extra_usage').normalizeAccountExtraUsage(raw);
  // Claude Code in the browser: the page's own organization usage reply (lib/browser_code_usage.js codeExtraUsage),
  // the same money fields under the page's sign-in organization scope and the reply's 5-minute read lease.
  if (raw && raw.source === 'claude-code-browser-organization-usage') {
    if (raw.quota_scope !== 'current-local-native-sign-in-organization' || raw.execution_account_verified !== false
      || !Number.isSafeInteger(raw.used_minor) || raw.used_minor < 0 || !Number.isSafeInteger(raw.decimal_places)
      || raw.decimal_places < 0 || raw.decimal_places > 4 || typeof raw.currency !== 'string' || !/^[A-Z]{3}$/.test(raw.currency)
      || !/^[a-f0-9]{64}$/.test(raw.generation_sha256 || '')) return null;
    const at = isoTime(raw.observed_at), expiry = isoTime(raw.expires_at);
    if (!at || !expiry || Date.parse(expiry) <= Date.parse(at) || Date.parse(expiry) - Date.parse(at) > 300000) return null;
    const limit = Object.getOwnPropertyDescriptor(raw, 'limit_minor')?.value;
    return { used_minor: raw.used_minor, decimal_places: raw.decimal_places, currency: raw.currency,
      ...(Number.isSafeInteger(limit) && limit >= 0 ? { limit_minor: limit } : {}),
      source: raw.source, observed_at: at, expires_at: expiry, quota_scope: raw.quota_scope, execution_account_verified: false,
      generation_sha256: raw.generation_sha256 };
  }
  const remote = raw && typeof raw === 'object' ? claudeRemoteSigninScope(raw) : null;
  if (!raw || raw.source !== 'claude-usage-cache' || remote === null
    || raw.execution_account_verified !== false || !Number.isSafeInteger(raw.used_minor) || raw.used_minor < 0
    || !Number.isSafeInteger(raw.decimal_places) || raw.decimal_places < 0 || raw.decimal_places > 4
    || typeof raw.currency !== 'string' || !/^[A-Z]{3}$/.test(raw.currency) || !/^[a-f0-9]{64}$/.test(raw.generation_sha256 || '')) return null;
  const at = isoTime(raw.observed_at), expiry = isoTime(raw.expires_at);
  if (!at || !expiry || Date.parse(expiry) <= Date.parse(at) || Date.parse(expiry)-Date.parse(at) > 750000) return null;
  const limit = Object.getOwnPropertyDescriptor(raw, 'limit_minor')?.value;
  return { used_minor:raw.used_minor, decimal_places:raw.decimal_places, currency:raw.currency,
    ...(Number.isSafeInteger(limit) && limit >= 0 ? { limit_minor:limit } : {}),
    source:raw.source, quota_scope:raw.quota_scope, execution_account_verified:false,
    observed_at:at, expires_at:expiry, generation_sha256:raw.generation_sha256 };
}

// grok's own per-session cost (usage.json), native integer ticks (1 USD = 10^10 ticks). A served
// value is always a stated native number: 0 is a native zero, absence is "not reported".
function normalizeGrokSessionCost(raw) {
  if (!raw || raw.source !== 'grok-usage-json' || raw.native_field !== 'session.costUsdTicks' || raw.unit !== 'usd_ticks'
    || raw.ticks_per_usd !== 10000000000 || raw.scope !== 'native-session-total'
    || !Number.isSafeInteger(raw.cost_ticks) || raw.cost_ticks < 0
    || typeof raw.session_id !== 'string' || !raw.session_id || raw.session_id.length > 200) return null;
  const at = isoTime(raw.stated_at);
  if (!at) return null;
  const count = v => Number.isSafeInteger(v) && v >= 0;
  return { source: raw.source, native_field: raw.native_field, unit: 'usd_ticks', ticks_per_usd: 10000000000,
    cost_ticks: raw.cost_ticks, session_id: raw.session_id, stated_at: at, scope: 'native-session-total',
    ...(count(raw.turn_count) ? { turn_count: raw.turn_count } : {}), ...(count(raw.model_calls) ? { model_calls: raw.model_calls } : {}),
    ...(Number.isSafeInteger(raw.last_turn_number) && count(raw.last_turn_cost_ticks)
      ? { last_turn_number: raw.last_turn_number, last_turn_cost_ticks: raw.last_turn_cost_ticks } : {}) };
}
// A claude.ai /chat page bound to a Cowork session (lib/browser_cowork_displayed_items.js): the current turn's latest
// completed root result's total_cost_usd as stated, its SDK session's cumulative cost so far, in US dollars, with the
// model ids its modelUsage table names. No native identity: the row is the session's.
const CLAUDE_COWORK_SESSION_COST_SOURCE = 'claude-cowork-browser-sdk-session-cost';
const DESKTOP_COWORK_SESSION_COST_SOURCE = 'claude-cowork-desktop-sdk-session-cost';
const CLAUDE_COST_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:@/[\]+-]{0,95}$/;
function normalizeClaudeCoworkSessionCost(raw) {
  if (!raw || raw.native_field !== 'total_cost_usd' || raw.unit !== 'USD'
    || raw.scope !== 'sdk-session-cumulative' || raw.billing_account_verified !== false || typeof raw.cost_usd !== 'number'
    || !Number.isFinite(raw.cost_usd) || raw.cost_usd < 0 || raw.cost_usd > 10000 || !Array.isArray(raw.models) || !raw.models.length
    || raw.models.length > 20 || raw.models.some(model => typeof model !== 'string' || !CLAUDE_COST_MODEL.test(model))) return null;
  const at = isoTime(raw.stated_at);
  if (!at) return null;
  return { source: raw.source, native_field: raw.native_field, unit: 'USD', scope: raw.scope, cost_usd: raw.cost_usd,
    models: raw.models.slice(), billing_account_verified: false, stated_at: at };
}
function normalizeSessionCost(raw) {
  if (raw?.source === CLAUDE_COWORK_SESSION_COST_SOURCE || raw?.source === DESKTOP_COWORK_SESSION_COST_SOURCE) {
    return normalizeClaudeCoworkSessionCost(raw);
  }
  if (raw?.source !== 'claude-desktop-function-hook-session-usage') return normalizeGrokSessionCost(raw);
  const at = isoTime(raw.stated_at);
  if (!at || raw.native_field !== 'cost.usd' || raw.unit !== 'USD' || raw.scope !== 'native-sdk-session-estimate'
    || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(raw.session_id || '')
    || typeof raw.cost_usd !== 'number' || !Number.isFinite(raw.cost_usd) || raw.cost_usd < 0) return null;
  return { source: raw.source, native_field: raw.native_field, unit: raw.unit, scope: raw.scope,
    cost_usd: raw.cost_usd, session_id: raw.session_id, stated_at: at };
}
function newerSessionCost(a, b) {
  const x = normalizeSessionCost(a), y = normalizeSessionCost(b);
  if (!x) return y;
  if (!y) return x;
  return Date.parse(y.stated_at) >= Date.parse(x.stated_at) ? y : x;
}

function normalizeCodexCreditBalance(raw) {
  // The ChatGPT account balance (lib/chatgpt_account_usage_cache.js): quota_scope 'account', never a thread's.
  if (raw && raw.source === 'chatgpt-account-usage-cache') return require('./chatgpt_account_usage_cache').normalizeAccountCreditBalance(raw);
  if (!raw || raw.source !== 'codex-rollout' || raw.kind !== 'balance' || raw.native_field !== 'rate_limits.credits.balance'
    || raw.unit !== 'credits' || raw.quota_scope !== 'thread-model-response-account'
    || typeof raw.balance !== 'string' || !/^\d{1,15}(?:\.\d{1,12})?$/.test(raw.balance)
    || typeof raw.has_credits !== 'boolean' || typeof raw.unlimited !== 'boolean'
    || !/^[a-f0-9]{64}$/.test(raw.generation_sha256 || '')) return null;
  const at = isoTime(raw.observed_at);
  if (!at) return null;
  return { source: raw.source, kind: 'balance', native_field: raw.native_field, balance: raw.balance, unit: 'credits',
    has_credits: raw.has_credits, unlimited: raw.unlimited, quota_scope: raw.quota_scope, observed_at: at,
    generation_sha256: raw.generation_sha256 };
}

const claudeReportedCost=require('../public/claude_reported_cost');
function copyClaudeReportedCost(out,from){
  if(from&&Object.hasOwn(from,'claude_reported_cost'))out.claude_reported_cost=claudeReportedCost.normalize(from.claude_reported_cost);
}

const TURN_TOKEN_FIELDS = Object.freeze(['input_tokens', 'output_tokens', 'cache_read_input_tokens']);
const DESKTOP_TURN_TOKEN_FIELDS = Object.freeze([...TURN_TOKEN_FIELDS, 'cache_creation_input_tokens']);

/** The stated turn token counts of a usage-like object ({} when none). */
function turnTokens(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  const hasCacheCreation = raw.source === 'claude-desktop-function-hook-context-observed'
    || raw.turn_token_source === claudeReportedCost.DESKTOP_TURN_TOKEN_SOURCE;
  const fields = hasCacheCreation ? DESKTOP_TURN_TOKEN_FIELDS : TURN_TOKEN_FIELDS;
  for (const key of fields) {
    if (Number.isSafeInteger(raw[key]) && raw[key] >= 0) out[key] = raw[key];
  }
  return out;
}

function hasTurnTokens(usage) {
  return !!usage && DESKTOP_TURN_TOKEN_FIELDS.some(key => usage[key] != null);
}

/** Copy one usage object's turn-count group (counts + their own time) onto `out`. */
function assignTurnTokenGroup(out, from) {
  const counts = turnTokens(from);
  if (!Object.keys(counts).length) return;
  Object.assign(out, counts);
  const at = isoTime(from.turn_tokens_stated_at) || isoTime(from.stated_at);
  if (at) out.turn_tokens_stated_at = at;
  if (from.turn_token_source === claudeReportedCost.DESKTOP_TURN_TOKEN_SOURCE)
    out.turn_token_source = from.turn_token_source;
}

// An account's limits that Orchestra's own reading would state are switched off in Settings (Kaj, 2026-11-30;
// lib/live_feed_stats/claude_account.js): a served fact, never a reading and never recorded into a task's stats. Exactly
// { source, reason: 'switched_off' } from a source listed here, else null.
const ACCOUNT_LIMITS_OFF_REASON = 'switched_off';
const ACCOUNT_LIMITS_OFF_SOURCES = new Set(['claude-usage-cache', 'grok-native-billing-period', 'agy-cli-native-account-quota']);
function normalizeAccountLimitsOff(raw) {
  return raw && typeof raw === 'object' && ACCOUNT_LIMITS_OFF_SOURCES.has(raw.source) && raw.reason === ACCOUNT_LIMITS_OFF_REASON
    ? { source: raw.source, reason: ACCOUNT_LIMITS_OFF_REASON } : null;
}

// Serve-time account status comes from the same owner as the reading.
const ACCOUNT_UNAVAILABLE_REASONS = new Set(['checking', 'local_source', 'sign_in', 'unavailable', 'unrecognized_response']);
const AGY_PARTIAL_REASONS = new Set(['quota_unstated', 'credits_unstated', 'unrecognized_credits']);
// Grok's sign-in is its Cursor session and reading through it is off in Settings, or Grok uses a Cursor credential the
// reader does not use (a saved Cursor API key or a team sign-in), or Grok saved two x.ai sign-ins and its config names
// no client, so which one it uses is not stated (lib/grok_account_period.js).
const GROK_REASONS = new Set(['cursor_sign_in_off', 'cursor_sign_in_unsupported', 'xai_sign_in_ambiguous']);
function normalizeAccountLimitsUnavailable(raw) {
  if (!raw || !Array.isArray(raw.reasons) || raw.reasons.length > 2
    || !['grok-native-billing-period', 'agy-cli-native-account-quota'].includes(raw.source)) return null;
  const reasons = [...new Set(raw.reasons.filter(reason => ACCOUNT_UNAVAILABLE_REASONS.has(reason)
    || raw.source === 'agy-cli-native-account-quota' && AGY_PARTIAL_REASONS.has(reason)
    || raw.source === 'grok-native-billing-period' && GROK_REASONS.has(reason)))];
  return reasons.length ? { source: raw.source, reasons } : null;
}

/** The usage object, or null when it states nothing. See the header for the shape. */
function normalizeUsage(raw, defaults = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const source = statedString(raw.source) || statedString(defaults.source);
  const statedAt = isoTime(raw.stated_at) || isoTime(defaults.stated_at);
  const out = {};
  const used = finiteNumber(raw.context_used_tokens);
  const windowTokens = finiteNumber(raw.context_window_tokens);
  if (used != null && used > 0) out.context_used_tokens = Math.round(used);
  if (windowTokens != null && windowTokens > 0) out.context_window_tokens = Math.round(windowTokens);
  Object.assign(out, turnTokens(raw));
  if (hasTurnTokens(out)) {
    const tokensAt = isoTime(raw.turn_tokens_stated_at) || statedAt;
    if (tokensAt) out.turn_tokens_stated_at = tokensAt;
    if (raw.turn_token_source === claudeReportedCost.DESKTOP_TURN_TOKEN_SOURCE)
      out.turn_token_source = raw.turn_token_source;
  }
  const limits = dedupeLimitsByLabel((Array.isArray(raw.limits) ? raw.limits : [])
    .map((limit) => normalizeLimit(limit, { source,
      // A context/model clock cannot date a limit acquired by another source.
      // An explicit per-limit clock still wins inside normalizeLimit.
      stated_at: limit?.source && limit.source !== source ? undefined : statedAt }))
    .filter(Boolean));
  if (limits.length) out.limits = limits;
  const extra = normalizeExtraUsage(raw.extra_usage);
  if (extra) out.extra_usage = extra;
  const financial = require('../public/financial_usage').normalize(raw.financial);
  // A retained Cursor account row's money line keeps its stale label (lib/live_feed_stats/cursor_account.js).
  if (financial) out.financial = raw.financial.stale === true ? { ...financial, stale: true } : financial;
  const credit = normalizeCodexCreditBalance(raw.credit_balance);
  if (credit) out.credit_balance = credit;
  copyClaudeReportedCost(out,raw);
  const sessionCost = normalizeSessionCost(raw.session_cost);
  if (sessionCost) out.session_cost = sessionCost;
  const periods = mergePeriods([], raw.periods);
  if (periods.length) out.periods = periods;
  const accountOff = normalizeAccountLimitsOff(raw.account_limits_off);
  if (accountOff) out.account_limits_off = accountOff;
  const accountUnavailable = normalizeAccountLimitsUnavailable(raw.account_limits_unavailable);
  if (accountUnavailable) out.account_limits_unavailable = accountUnavailable;
  if (!Object.keys(out).length) return null;
  if (source) out.source = source;
  if (statedAt) out.stated_at = statedAt;
  return out;
}

function hasContext(usage) {
  return !!usage && (usage.context_used_tokens != null || usage.context_window_tokens != null);
}

function newestIso(...values) {
  let best = '';
  for (const value of values) {
    if (typeof value === 'string' && value && (!best || Date.parse(value) > Date.parse(best))) best = value;
  }
  return best;
}

/**
 * Serve-time merge of two usage objects from DIFFERENT sources (a task's own reading and the
 * account limits). Context comes from the first that states it; limits are unioned by label (the
 * second wins a tie). Returns null when neither states anything.
 */
function mergeUsage(first, second) {
  const a = first && typeof first === 'object' ? first : null;
  const b = second && typeof second === 'object' ? second : null;
  if (!a) {const out=b?{...b,...(b.limits?{limits:b.limits.slice()}:{}),...(b.periods?{periods:b.periods.map(p=>({...p}))}:{})}:null;if(out)copyClaudeReportedCost(out,b);return out;}
  if (!b) {const out={...a,...(a.limits?{limits:a.limits.slice()}:{}),...(a.periods?{periods:a.periods.map(p=>({...p}))}:{})};copyClaudeReportedCost(out,a);return out;}
  const contextFrom = hasContext(a) ? a : hasContext(b) ? b : null;
  const out = {};
  if (contextFrom && contextFrom.context_used_tokens != null) out.context_used_tokens = contextFrom.context_used_tokens;
  if (contextFrom && contextFrom.context_window_tokens != null) out.context_window_tokens = contextFrom.context_window_tokens;
  assignTurnTokenGroup(out, hasTurnTokens(a) ? a : b);
  const limits = dedupeLimitsByLabel([...(a.limits || []), ...(b.limits || [])]);
  if (limits.length) out.limits = limits;
  const extra = normalizeExtraUsage(b.extra_usage) || normalizeExtraUsage(a.extra_usage);
  if (extra) out.extra_usage = extra;
  const financialFrom = require('../public/financial_usage').normalize(b.financial) ? b : a;
  const financial = require('../public/financial_usage').normalize(financialFrom.financial);
  if (financial) out.financial = financialFrom.financial.stale === true ? { ...financial, stale: true } : financial;
  const credit = [normalizeCodexCreditBalance(a.credit_balance), normalizeCodexCreditBalance(b.credit_balance)].filter(Boolean)
    .sort((x, y) => Date.parse(y.observed_at) - Date.parse(x.observed_at))[0];
  if (credit) out.credit_balance = credit;
  // Task reading (including an explicit empty query boundary) wins; never
  // choose another query's report merely because its timestamp is newer.
  if(Object.hasOwn(a,'claude_reported_cost'))copyClaudeReportedCost(out,a);
  else if(!hasContext(a)&&!hasTurnTokens(a))copyClaudeReportedCost(out,b);
  const sessionCost = newerSessionCost(a.session_cost, b.session_cost);
  if (sessionCost) out.session_cost = sessionCost;
  const periods = mergePeriods(a.periods, b.periods);
  if (periods.length) out.periods = periods;
  const accountOff = normalizeAccountLimitsOff(b.account_limits_off) || normalizeAccountLimitsOff(a.account_limits_off);
  if (accountOff) out.account_limits_off = accountOff;
  const accountUnavailable = normalizeAccountLimitsUnavailable(b.account_limits_unavailable || a.account_limits_unavailable);
  if (accountUnavailable) out.account_limits_unavailable = accountUnavailable;
  const tokensFrom = !contextFrom && hasTurnTokens(a) ? a : !contextFrom && hasTurnTokens(b) ? b : null;
  const source = contextFrom ? contextFrom.source : tokensFrom ? tokensFrom.source : a.source || b.source;
  if (source) out.source = source;
  const statedAt = contextFrom ? contextFrom.stated_at : tokensFrom ? tokensFrom.stated_at : newestIso(a.stated_at, b.stated_at);
  if (statedAt) out.stated_at = statedAt;
  return Object.keys(out).length ? out : null;
}

/** A reader's raw output → { effort?, model?, stated_at?, usage? } or null when it states nothing. */
function normalizeStats(raw, defaults = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  const effort = statedString(raw.effort);
  const model = statedString(raw.model);
  if (effort) out.effort = effort;
  else if (raw.effort_cleared === true) out.effort_cleared = true;
  if (model) out.model = model;
  const statedAt = isoTime(raw.stated_at);
  if (statedAt && (effort || model)) out.stated_at = statedAt;
  const usage = normalizeUsage(raw.usage, { source: defaults.source });
  if (usage) out.usage = usage;
  const schedules = raw.native_schedules ? require('./native_schedules').normalizeNativeSchedules(raw.native_schedules) : null;
  if (schedules) out.native_schedules = schedules;
  return Object.keys(out).length ? out : null;
}

function mergeStats(a, b) {
  if (!a) return b;
  if (!b) return a;
  const out = { ...a };
  if (b.effort) { out.effort = b.effort; delete out.effort_cleared; }
  else if (b.effort_cleared) { delete out.effort; out.effort_cleared = true; }
  if (b.model) out.model = b.model;
  if (b.stated_at) out.stated_at = b.stated_at;
  const usage = mergeUsage(a.usage, b.usage);
  if (usage) out.usage = usage;
  if (b.native_schedules) out.native_schedules = b.native_schedules;
  return out;
}

/** Run the registered readers for a watch (or platform id). See the header. Never throws. */
function statsFor(target, records, ctx = {}) {
  const watch = target && typeof target === 'object' ? target : null;
  const platform = typeof target === 'string' ? target : platformIdForWatch(watch);
  if (!platform) return null;
  const only = ctx && typeof ctx.reader === 'string' ? ctx.reader : '';
  const withRecords = records !== undefined && records !== null;
  let merged = null;
  for (const reader of readersFor(platform)) {
    if (only && reader.name !== only) continue;
    let raw = null;
    try {
      if (withRecords) {
        if (typeof reader.fromRecords !== 'function') continue;
        raw = reader.fromRecords(records, { ...ctx, platform, watch });
      } else {
        if (typeof reader.forWatch !== 'function') continue;
        raw = reader.forWatch(watch, { ...ctx, platform });
      }
    } catch {
      raw = null; // a failing reader states nothing; it never breaks a feed
    }
    merged = mergeStats(merged, normalizeStats(raw, { source: reader.name }));
  }
  return merged;
}

/* ------------------------------------------------------------------ per-task store */

// Keyed by the live-feed ring each adapter already holds, so the service and its adapters share one
// store without new wiring. A WeakMap: a dropped ring (a test's, a rebuilt service's) takes its
// store with it.
const storesByRing = new WeakMap();

function storeFor(ring) {
  if (!ring || (typeof ring !== 'object' && typeof ring !== 'function')) return null;
  let store = storesByRing.get(ring);
  if (!store) {
    store = new Map();
    storesByRing.set(ring, store);
  }
  return store;
}

/** A new reading over the one held for the same binding: stated context fields and (when stated) the limit list replace. */
function advanceUsage(previous, next) {
  if (!previous) {if(!next||!Object.hasOwn(next,'claude_reported_cost'))return next;const out={...next};copyClaudeReportedCost(out,next);return out;}
  if (!next) {if(!Object.hasOwn(previous,'claude_reported_cost'))return previous;const out={...previous};copyClaudeReportedCost(out,previous);return out;}
  const out = {};
  const nextHasContext = hasContext(next);
  const contextFrom = nextHasContext ? next : previous;
  if (contextFrom.context_used_tokens != null) out.context_used_tokens = contextFrom.context_used_tokens;
  if (contextFrom.context_window_tokens != null) out.context_window_tokens = contextFrom.context_window_tokens;
  // Turn counts belong to one turn: a newer turn-end reading (context or counts) replaces the
  // group as a whole, so an earlier turn's counts never survive beside a newer context reading.
  // The group keeps its own acquisition time: counts read now beside an older context reading are
  // never labelled with that context reading's age (stated_at below stays the context's).
  assignTurnTokenGroup(out, hasTurnTokens(next) || nextHasContext ? next : previous);
  const limits = next.limits && next.limits.length ? next.limits : previous.limits;
  if (limits && limits.length) out.limits = limits.slice();
  // A credit balance is a separately clocked native reading: keep the newest one either side states.
  const credit = [normalizeCodexCreditBalance(previous.credit_balance), normalizeCodexCreditBalance(next.credit_balance)].filter(Boolean)
    .sort((x, y) => Date.parse(y.observed_at) - Date.parse(x.observed_at))[0];
  if (credit) out.credit_balance = credit;
  if(Object.hasOwn(next,'claude_reported_cost'))copyClaudeReportedCost(out,next);
  else if(!nextHasContext&&!hasTurnTokens(next))copyClaudeReportedCost(out,previous);
  const sessionCost = newerSessionCost(previous.session_cost, next.session_cost);
  if (sessionCost) out.session_cost = sessionCost;
  const source = next.source || previous.source;
  if (source) out.source = source;
  const statedAt = hasContext(out)
    ? (nextHasContext ? next.stated_at : previous.stated_at)
    : hasTurnTokens(out)
      ? (hasTurnTokens(next) ? next.stated_at : previous.stated_at)
      : newestIso(next.stated_at, previous.stated_at);
  if (statedAt) out.stated_at = statedAt;
  return out;
}

function recordTaskStats(ring, taskId, wt, stats, options = {}) {
  const store = storeFor(ring);
  const id = String(taskId || '');
  if (!store || !id) return false;
  const normalized = normalizeStats(stats);
  if (!normalized) return false;
  // Account period authority is serve-time only. Provider records/public tags
  // cannot persist it into task stats and survive the private reader lease.
  if (normalized.usage?.source === 'claude-desktop-function-hook-context-observed') delete normalized.usage;
  const transientLimit = limit => limit.source === 'claude-desktop-function-hook-session-usage'
    || limit.source === 'agy-cli-native-account-quota';
  if (normalized.usage?.financial || normalized.usage?.extra_usage || normalized.usage?.periods || normalized.usage?.limits?.some(transientLimit)
    || normalized.usage?.account_limits_off || normalized.usage?.account_limits_unavailable
    || normalized.usage?.session_cost?.source === 'claude-desktop-function-hook-session-usage') {
    const usage = normalizeUsage({ ...normalized.usage, extra_usage:undefined, financial:undefined, periods: [], account_limits_off:undefined, account_limits_unavailable:undefined,
      limits: (normalized.usage.limits || []).filter(limit => !transientLimit(limit)),
      session_cost: normalized.usage.session_cost?.source === 'claude-desktop-function-hook-session-usage'
        ? undefined : normalized.usage.session_cost });
    if (usage) normalized.usage = usage; else delete normalized.usage;
  }
  if (!Object.keys(normalized).length) return false;
  const binding = bindingKeyForWatch(wt);
  let entry = store.get(id);
  if (!entry || entry.binding !== binding) entry = { binding, effort: '', model: '', usage: null };
  if (normalized.effort) { entry.effort = normalized.effort; delete entry.effort_cleared; }
  else if (normalized.effort_cleared) { entry.effort = ''; entry.effort_cleared = true; }
  if (normalized.model) entry.model = normalized.model;
  if (normalized.usage) entry.usage = advanceUsage(entry.usage, normalized.usage);
  store.delete(id); // LRU touch
  store.set(id, entry);
  const maxTasks = Number.isInteger(options.maxTasks) && options.maxTasks > 0 ? options.maxTasks : DEFAULT_MAX_TASKS_PER_RING;
  while (store.size > maxTasks) store.delete(store.keys().next().value);
  return true;
}

function taskStats(ring, taskId, wt) {
  const store = ring && storesByRing.get(ring);
  if (!store) return null;
  const entry = store.get(String(taskId || ''));
  if (!entry || entry.binding !== bindingKeyForWatch(wt)) return null;
  return {
    effort: entry.effort || null,
    ...(entry.effort_cleared ? { effort_cleared: true } : {}),
    model: entry.model || null,
    usage: entry.usage ? { ...entry.usage, ...(entry.usage.limits ? { limits: entry.usage.limits.slice() } : {}) } : null,
  };
}

// Reader source loss clears its own context only. Other hook metadata and
// independently timestamped account limits sharing this watch remain available.
function clearTaskContextUsage(ring, taskId, wt, source) {
  const store = ring && storesByRing.get(ring), id = String(taskId || '');
  const entry = store && store.get(id);
  if (!entry || !source || entry.binding !== bindingKeyForWatch(wt) || entry.usage?.source !== source) return false;
  const limits = entry.usage.limits;
  entry.usage = Array.isArray(limits) && limits.length ? { limits: limits.slice() } : null;
  if (!entry.model && !entry.effort && !entry.effort_cleared && !entry.usage) store.delete(id);
  return true;
}

// Numeric metadata source loss cannot erase other readers' context, levels or limits.
function clearTaskAccountLimitsUsage(ring, taskId, wt, source) {
  const store = ring && storesByRing.get(ring), entry = store && store.get(String(taskId || ''));
  if (!entry || !source || entry.binding !== bindingKeyForWatch(wt) || !entry.usage?.limits) return false;
  const keep = entry.usage.limits.filter(limit => limit.source !== source);
  if (keep.length === entry.usage.limits.length) return false;
  if (keep.length) entry.usage.limits = keep; else delete entry.usage.limits;
  if (!hasContext(entry.usage) && !hasTurnTokens(entry.usage) && !keep.length) entry.usage = null;
  if (!entry.model && !entry.effort && !entry.effort_cleared && !entry.usage) store.delete(String(taskId || ''));
  return true;
}

function dropTaskStats(ring, taskId) {
  const store = ring && storesByRing.get(ring);
  if (store) store.delete(String(taskId || ''));
}

module.exports = {
  registerStatsReader,
  readersFor,
  statsFor,
  recordTaskStats,
  taskStats,
  dropTaskStats,
  clearTaskContextUsage,
  clearTaskAccountLimitsUsage,
  mergeUsage,
  normalizeUsage,
  ACCOUNT_LIMITS_OFF_REASON,
  normalizeStats,
  normalizeLimit,
  normalizePeriod,
  limitLabel,
  platformIdForWatch,
  statedString,
  isoTime,
  DEFAULT_MAX_TASKS_PER_RING,
};

// Family readers: each file registers itself once. One literal require per family.
require('./live_feed_stats/claude');
require('./live_feed_stats/claude_account');
require('./live_feed_stats/codex');
require('./live_feed_stats/grok');
require('./live_feed_stats/cursor');
require('./live_feed_stats/agy');
require('./live_feed_stats/claude_web');
require('./live_feed_stats/chatgpt_account');
require('./live_feed_stats/native_schedules');
