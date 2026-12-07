'use strict';

// ChatGPT account usage (ChatGPT.app 26.1016.62342, 2026-10-24): the account-scoped values the app's Settings ->
// Usage & billing page shows for Codex and Work — "Plan limits / Shared across Codex, Work, Workspace Agents, and
// ChatGPT for Excel. Chat conversations are not included.", the "Weekly limit" row ("{remaining}% left",
// "Resets in {d}d {h}h") and the Credits row ("{n} credits remaining", n = max(0, ceil(balance)), or "Unlimited
// credit") — read from the app's own Chromium HTTP cache entry of `GET https://chatgpt.com/backend-api/wham/usage`
// (~/Library/Caches/Codex/Default/Cache/Cache_Data/<hash>_0; same simple-cache framing and file-name rule as the
// conversation entries, lib/chatgpt_server_conversation_cache.js). Owner decision 2026-10-24: account-scoped values
// on that page are in scope for the codex-desktop-cloud and chatgpt-work-cloud routes.
//
// THE ENTRY (field names measured 2026-10-24; no value is recorded here): { user_id, account_id, email, plan_type,
//   rate_limit: { allowed, limit_reached, primary_window: { used_percent, limit_window_seconds, reset_after_seconds,
//   reset_at (epoch s) }, secondary_window (null) }, code_review_rate_limit, additional_rate_limits, model_usage,
//   credits: { has_credits, unlimited, overage_limit_reached, balance (decimal string), approx_local_messages,
//   approx_cloud_messages }, spend_control: { reached, individual_limit }, rate_limit_reached_type, promo,
//   rate_limit_reset_credits }.
//   Weekly limit  window = limit_window_seconds / 60 (604800 s -> 10080 min, labelled "Weekly"); the page's
//                 "N% left" is 100 - used_percent; its "Resets in" counts down to reset_at.
//   Credits       credits.balance (the exact native string), has_credits, unlimited.
//   Not read      email (never), plan_type, model_usage, spend_control, approx_*, promo, reset credits.
//
// FRESHNESS. The app rewrites the entry only when it GETs /wham/usage itself: its rate-limit-status query fetches on
//   mount/focus and then polls on a server-flag interval while a view that shows usage is mounted (observed every
//   ~60 s on 2026-10-24 with the home view open; no rewrite for 27 min while it was not). So the reading's clock is
//   the entry's own HTTP Date header (observed_at), never the read time; a reading older than MAX_AGE_MS, dated in
//   the future, or whose file time disagrees with its Date header is not served, nor a window whose reset_at has
//   already passed (its percentage belongs to an earlier window).
//
// ACCOUNT BINDING (fail closed). The entry states its own account_id and user_id: the signed-in identity whose usage
//   it is (the app fetched it with that session). It is served for a task only when that identity owns the bound
//   conversation or thread:
//   - chatgpt-work-cloud: the watch's account_id_sha256 — SHA-256 of the catalog host_id 'chatgpt:<account>:<user>'
//     of the conversation's own catalog row (lib/chatgpt_server_conversation_catalog.js, adopted at link) — must
//     equal SHA-256 of 'chatgpt:<entry account_id>:<entry user_id>' (account AND user);
//   - codex-desktop-cloud: ~/.codex/.codex-global-state.json electron-persisted-atom-state
//     ['cloud-thread-prototype-threads-by-account-v1'][<account id>][<thread id>] = { environmentId } (written when
//     this Mac creates the Cloud thread) must list the bound thread under exactly one account, that account must be
//     the entry's account_id, and a stated environmentId must equal the watch's environment_id. The app keys Cloud
//     threads by account only, so this binds the account, not the user.
//   No binding hash, another account or user, an empty account_id, a thread under no or several accounts, or an
//   unreadable state file serves nothing. The ids and the email never leave this module: a served value carries
//   only SHA-256 of the exact entry bytes (generation_sha256) and of the catalog-host form (account_id_sha256).
//
// Chat (chatgpt-chat) is never served: the page itself states that Chat conversations are not included in the plan
// limits. Every other platform is refused here as well.
//
// Robustness: bounded entry, body and state sizes; the simple-cache framing and CRCs are checked by
// parseSimpleCacheEntry before decoding; HTTP 200 only; strict field validation (a malformed present field refuses
// the whole entry rather than serving part of it); reads are synchronous, memoized and redone only after the file
// changed, at most once per memo interval, because the stats seam calls forWatch on every feed build.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { parseSimpleCacheEntry } = require('./chatgpt_server_conversation_cache');
const { isChatGptServerTracking, SURFACE_WORK_CLOUD } = require('./chatgpt_server_conversation_watch');
const { isCodexDesktopCloudTracking } = require('./codex_desktop_cloud_watch');

const SOURCE = 'chatgpt-account-usage-cache';
const QUOTA_SCOPE = 'account';
const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const USAGE_CACHE_KEY = `1/0/_dk_https://chatgpt.com https://chatgpt.com ${USAGE_URL}`;
const PROTOTYPE_THREADS_ATOM = 'cloud-thread-prototype-threads-by-account-v1';
const PLATFORM_CODEX_CLOUD = 'codex-desktop-cloud';
const PLATFORM_WORK_CLOUD = 'chatgpt-work-cloud';
const ACCOUNT_USAGE_PLATFORMS = Object.freeze([PLATFORM_CODEX_CLOUD, PLATFORM_WORK_CLOUD]);
const BINDING_WORK_CLOUD = 'conversation-catalog-account-user';
const BINDING_CODEX_CLOUD = 'cloud-thread-account';
const BINDINGS = Object.freeze([BINDING_WORK_CLOUD, BINDING_CODEX_CLOUD]);
const NATIVE_WINDOWS = Object.freeze(['primary_window', 'secondary_window']);

const DEFAULT_CACHE_DIR = () => path.join(os.homedir(), 'Library', 'Caches', 'Codex', 'Default', 'Cache', 'Cache_Data');
const DEFAULT_STATE_PATH = () => path.join(os.homedir(), '.codex', '.codex-global-state.json');
const MAX_ENTRY_BYTES = 64 * 1024;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_STATE_BYTES = 32 * 1024 * 1024;
const MAX_AGE_MS = 15 * 60 * 1000;
const FUTURE_SKEW_MS = 60 * 1000;
// The entry's file time (local clock, written as the response arrives) and its Date header (server clock, 1 s).
const CLOCK_SKEW_MS = 5 * 60 * 1000;
// Date + reset_after_seconds and reset_at state the same instant (measured 1 s apart).
const RESET_SKEW_MS = 60 * 1000;
const MEMO_MS = 2000;
const STATE_MEMO_MS = 5000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USER_ID = /^user-[A-Za-z0-9]{1,64}$/;
const SHA256 = /^[a-f0-9]{64}$/;
// The native decimal string. The app shows a negative balance as zero credits, so a sign is kept as stated.
const BALANCE = /^-?\d{1,15}(?:\.\d{1,12})?$/;

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const fail = error => ({ ok: false, error });
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const iso = ms => new Date(ms).toISOString();

/** The cache file name of the wham/usage entry (the only cache file this module opens). */
function usageCacheFile() {
  const digest = crypto.createHash('sha1').update(USAGE_CACHE_KEY).digest();
  return `${digest.readBigUInt64LE(0).toString(16).padStart(16, '0')}_0`;
}

/** SHA-256 of the catalog-host form 'chatgpt:<account>:<user>' (lib/chatgpt_server_conversation_catalog.js). */
function accountHostSha256(accountId, userId) {
  return sha256(`chatgpt:${accountId}:${userId}`);
}

function decodeBody(entry) {
  const limit = { maxOutputLength: MAX_BODY_BYTES };
  if (entry.encoding === 'br') return zlib.brotliDecompressSync(entry.body, limit);
  if (entry.encoding === 'gzip') return zlib.gunzipSync(entry.body, limit);
  if (!entry.encoding || entry.encoding === 'identity') {
    if (entry.body.length > MAX_BODY_BYTES) throw new Error('oversized body');
    return entry.body;
  }
  throw new Error('unsupported encoding');
}

/** One stated rate-limit window, `undefined` when not stated (null/absent), or null when malformed. */
function parseWindow(raw, nativeWindow, dateMs) {
  if (raw === null || raw === undefined) return undefined;
  if (!object(raw)) return null;
  const used = raw.used_percent;
  const seconds = raw.limit_window_seconds;
  const resetAt = raw.reset_at;
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) return null;
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds % 60 !== 0) return null;
  if (!Number.isSafeInteger(resetAt) || resetAt <= 0) return null;
  if (raw.reset_after_seconds !== undefined && raw.reset_after_seconds !== null) {
    const after = raw.reset_after_seconds;
    if (!Number.isSafeInteger(after) || after < 0 || Math.abs(dateMs + after * 1000 - resetAt * 1000) > RESET_SKEW_MS) return null;
  }
  return { native_window: nativeWindow, window_minutes: seconds / 60, used_percent: used, reset_ms: resetAt * 1000 };
}

/**
 * Decode the wham/usage entry (pure but for the buffer): `{ ok, error, usage }`. `usage.identity` (account_id,
 * user_id) exists only for the binding check and is never part of a served value.
 */
function decodeAccountUsageEntry(buffer, { mtimeMs = 0 } = {}) {
  if (!Buffer.isBuffer(buffer)) return fail('account_usage_malformed');
  if (buffer.length > MAX_ENTRY_BYTES) return fail('account_usage_oversized');
  const entry = parseSimpleCacheEntry(buffer, USAGE_CACHE_KEY);
  if (!entry.ok) return fail(entry.error === 'conversation_cache_foreign' ? 'account_usage_foreign_key' : 'account_usage_malformed');
  if (entry.status !== 200) return fail('account_usage_not_ok');
  if (!(entry.date_ms > 0)) return fail('account_usage_date_missing');
  if (Number.isFinite(mtimeMs) && mtimeMs > 0 && Math.abs(mtimeMs - entry.date_ms) > CLOCK_SKEW_MS) return fail('account_usage_clock_mismatch');
  let json;
  try { json = JSON.parse(decodeBody(entry).toString('utf8')); } catch { return fail('account_usage_malformed'); }
  if (!object(json)) return fail('account_usage_malformed');
  const accountId = json.account_id;
  const userId = json.user_id;
  if (typeof accountId !== 'string' || !UUID.test(accountId) || typeof userId !== 'string' || !USER_ID.test(userId)) {
    return fail('account_usage_identity_missing');
  }
  const windows = [];
  if (json.rate_limit !== undefined && json.rate_limit !== null) {
    if (!object(json.rate_limit)) return fail('account_usage_malformed');
    for (const name of NATIVE_WINDOWS) {
      const window = parseWindow(json.rate_limit[name], name, entry.date_ms);
      if (window === null) return fail('account_usage_malformed');
      if (window) windows.push(window);
    }
  }
  let credits = null;
  if (json.credits !== undefined && json.credits !== null) {
    const raw = json.credits;
    if (!object(raw) || typeof raw.balance !== 'string' || !BALANCE.test(raw.balance)
      || typeof raw.has_credits !== 'boolean' || typeof raw.unlimited !== 'boolean') return fail('account_usage_malformed');
    credits = { balance: raw.balance, has_credits: raw.has_credits, unlimited: raw.unlimited };
  }
  return { ok: true, error: '', usage: { observed_ms: entry.date_ms, generation_sha256: sha256(buffer),
    account_id_sha256: accountHostSha256(accountId, userId), identity: { account_id: accountId, user_id: userId },
    windows, credits } };
}

/**
 * The accounts the app's own Cloud-thread map lists one thread under (pure): `[{ account, environment_id }]`, or
 * null when the map is absent or malformed (the binding is then unavailable, never assumed).
 */
function cloudThreadAccounts(state, threadId) {
  const atoms = object(state) ? state['electron-persisted-atom-state'] : null;
  const map = object(atoms) ? atoms[PROTOTYPE_THREADS_ATOM] : null;
  if (!object(map)) return null;
  const out = [];
  for (const [account, threads] of Object.entries(map)) {
    if (!object(threads) || !Object.hasOwn(threads, threadId)) continue;
    const entry = threads[threadId];
    out.push({ account, environment_id: object(entry) && typeof entry.environmentId === 'string' ? entry.environmentId : '' });
  }
  return out;
}

/** The account-usage platform of an exact binding: 'codex-desktop-cloud', 'chatgpt-work-cloud', or '' (refused). */
function accountUsagePlatform(watch) {
  if (isChatGptServerTracking(watch)) return watch.surface === SURFACE_WORK_CLOUD ? PLATFORM_WORK_CLOUD : '';
  if (isCodexDesktopCloudTracking(watch)) return PLATFORM_CODEX_CLOUD;
  return '';
}

/**
 * Does the decoded entry belong to the signed-in account that owns the watch's conversation/thread? (pure)
 * `threadAccounts(threadId)` returns cloudThreadAccounts for the current state file, or null when unavailable.
 * `{ ok, kind, error }`.
 */
function bindAccountUsage(watch, usage, { threadAccounts = () => null } = {}) {
  const refuse = error => ({ ok: false, kind: '', error });
  const platform = accountUsagePlatform(watch);
  if (!platform) return refuse('account_usage_platform_excluded');
  if (!usage || !SHA256.test(usage.account_id_sha256 || '') || !usage.identity) return refuse('account_usage_identity_missing');
  if (platform === PLATFORM_WORK_CLOUD) {
    const bound = typeof watch.account_id_sha256 === 'string' ? watch.account_id_sha256 : '';
    if (!SHA256.test(bound)) return refuse('account_binding_missing');
    if (bound !== usage.account_id_sha256) return refuse('account_binding_foreign');
    return { ok: true, kind: BINDING_WORK_CLOUD, error: '' };
  }
  let accounts = null;
  try { accounts = threadAccounts(watch.session_id); } catch { accounts = null; }
  if (!Array.isArray(accounts)) return refuse('account_binding_unavailable');
  if (!accounts.length) return refuse('account_binding_missing');
  if (accounts.length > 1) return refuse('account_binding_ambiguous');
  if (accounts[0].account !== usage.identity.account_id) return refuse('account_binding_foreign');
  const stated = accounts[0].environment_id;
  const bound = typeof watch.environment_id === 'string' ? watch.environment_id : '';
  if (stated && bound && stated !== bound) return refuse('account_binding_environment_mismatch');
  return { ok: true, kind: BINDING_CODEX_CLOUD, error: '' };
}

/**
 * The raw stats object (lib/live_feed_stats.js normalizeStats input) for one bound, fresh reading (pure):
 * `{ stats, reason }`; stats is null with the reason when nothing may be served.
 */
function accountUsageStats(usage, binding, nowMs, { maxAgeMs = MAX_AGE_MS } = {}) {
  const refuse = reason => ({ stats: null, reason });
  if (!usage || !binding?.ok || !BINDINGS.includes(binding.kind)) return refuse('account_binding_missing');
  if (!Number.isFinite(nowMs)) return refuse('account_usage_no_clock');
  const observed = usage.observed_ms;
  if (!(observed > 0) || observed > nowMs + FUTURE_SKEW_MS) return refuse('account_usage_from_future');
  if (nowMs - observed > maxAgeMs) return refuse('account_usage_stale');
  const observedAt = iso(observed);
  const common = { source: SOURCE, quota_scope: QUOTA_SCOPE, observed_at: observedAt, account_binding: binding.kind,
    account_id_sha256: usage.account_id_sha256, generation_sha256: usage.generation_sha256 };
  const limits = usage.windows.filter(window => window.reset_ms > nowMs).map(window => ({ ...common,
    native_window: window.native_window, window_minutes: window.window_minutes, used_percent: window.used_percent,
    resets_at: iso(window.reset_ms) }));
  const credit = usage.credits ? { ...common, kind: 'balance', native_field: 'credits.balance', balance: usage.credits.balance,
    unit: 'credits', has_credits: usage.credits.has_credits, unlimited: usage.credits.unlimited } : null;
  if (!limits.length && !credit) return refuse(usage.windows.length ? 'account_usage_window_elapsed' : 'account_usage_empty');
  const out = { source: SOURCE, stated_at: observedAt };
  if (limits.length) out.limits = limits;
  if (credit) out.credit_balance = credit;
  return { stats: { usage: out }, reason: '' };
}

function isoOf(value) {
  if (typeof value !== 'string' || !value) return '';
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? iso(ms) : '';
}

function provenanceValid(raw) {
  return raw.quota_scope === QUOTA_SCOPE && BINDINGS.includes(raw.account_binding)
    && SHA256.test(raw.account_id_sha256 || '') && SHA256.test(raw.generation_sha256 || '');
}

/** lib/live_feed_stats.js normalizeLimit for this source: the served limit, or null. `labelFor(minutes)` names it. */
function normalizeAccountLimit(raw, labelFor) {
  if (!object(raw) || raw.source !== SOURCE || !provenanceValid(raw) || !NATIVE_WINDOWS.includes(raw.native_window)) return null;
  const minutes = raw.window_minutes;
  const used = raw.used_percent;
  if (!Number.isSafeInteger(minutes) || minutes <= 0 || typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) return null;
  const observedAt = isoOf(raw.observed_at);
  const resetsAt = isoOf(raw.resets_at);
  const base = typeof labelFor === 'function' ? labelFor(minutes) : '';
  if (!observedAt || !resetsAt || !base) return null;
  return { label: `Plan limits · ${base}`, window_minutes: minutes, used_percent: used, resets_at: resetsAt,
    observed_at: observedAt, source: SOURCE, quota_scope: QUOTA_SCOPE, native_window: raw.native_window,
    account_binding: raw.account_binding, account_id_sha256: raw.account_id_sha256, generation_sha256: raw.generation_sha256 };
}

/** lib/live_feed_stats.js credit-balance normalization for this source: the served balance, or null. */
function normalizeAccountCreditBalance(raw) {
  if (!object(raw) || raw.source !== SOURCE || !provenanceValid(raw) || raw.kind !== 'balance'
    || raw.native_field !== 'credits.balance' || raw.unit !== 'credits' || typeof raw.balance !== 'string'
    || !BALANCE.test(raw.balance) || typeof raw.has_credits !== 'boolean' || typeof raw.unlimited !== 'boolean') return null;
  const observedAt = isoOf(raw.observed_at);
  if (!observedAt) return null;
  return { source: SOURCE, kind: 'balance', native_field: 'credits.balance', balance: raw.balance, unit: 'credits',
    has_credits: raw.has_credits, unlimited: raw.unlimited, quota_scope: QUOTA_SCOPE, observed_at: observedAt,
    account_binding: raw.account_binding, account_id_sha256: raw.account_id_sha256, generation_sha256: raw.generation_sha256 };
}

const sourceEnabled = (env = process.env) => !/^(0|false|off|no)$/i.test(String(env.ORCHESTRA_LIVEFEED_CHATGPT_ACCOUNT_USAGE || ''));

/**
 * The live reader: `read(watch)` -> `{ stats, reason }` (never throws). Synchronous and memoized: the entry is
 * stat'ed at most once per memoMs and decoded only when it changed; the global state file (Codex Cloud binding
 * only) at most once per stateMemoMs and parsed only when it changed.
 */
function createChatGptAccountUsageReader(options = {}) {
  const cacheDir = options.cacheDir || DEFAULT_CACHE_DIR();
  const statePath = options.statePath || DEFAULT_STATE_PATH();
  const fsx = options.fs || fs;
  const now = options.now || Date.now;
  const memoMs = options.memoMs ?? MEMO_MS;
  const stateMemoMs = options.stateMemoMs ?? STATE_MEMO_MS;
  const maxAgeMs = options.maxAgeMs ?? MAX_AGE_MS;
  const maxStateBytes = Math.min(options.maxStateBytes ?? MAX_STATE_BYTES, MAX_STATE_BYTES);
  const env = options.env || process.env;
  let entry = { at: -Infinity, key: '', usage: null, error: 'account_usage_not_read' };
  let state = { at: -Infinity, key: '', map: null, error: 'state_not_read' };

  function statKey(st) { return `${st.ino}:${st.size}:${st.mtimeMs}`; }

  function readEntry(t) {
    if (t >= entry.at && t - entry.at < memoMs) return entry;
    const file = path.join(cacheDir, usageCacheFile());
    let fd;
    try {
      fd = fsx.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const st = fsx.fstatSync(fd);
      if (!st.isFile()) entry = { at: t, key: '', usage: null, error: 'account_usage_unreadable' };
      else if (st.size > MAX_ENTRY_BYTES) entry = { at: t, key: '', usage: null, error: 'account_usage_oversized' };
      else if (entry.usage && entry.key === statKey(st)) entry = { ...entry, at: t };
      else {
        const buffer = Buffer.alloc(st.size);
        const read = fsx.readSync(fd, buffer, 0, st.size, 0);
        const decoded = decodeAccountUsageEntry(buffer.subarray(0, read), { mtimeMs: st.mtimeMs });
        // A failed decode (a torn read while the app rewrites the entry) is retried after the memo interval.
        entry = { at: t, key: decoded.ok ? statKey(st) : '', usage: decoded.ok ? decoded.usage : null, error: decoded.error || '' };
      }
    } catch (error) {
      entry = { at: t, key: '', usage: null, error: error?.code === 'ENOENT' ? 'account_usage_missing' : 'account_usage_unreadable' };
    } finally {
      if (fd !== undefined) try { fsx.closeSync(fd); } catch { /* closing cannot change the reading */ }
    }
    return entry;
  }

  function readState(t) {
    if (t >= state.at && t - state.at < stateMemoMs) return state;
    try {
      const st = fsx.statSync(statePath);
      if (!st.isFile()) state = { at: t, key: '', map: null, error: 'state_unreadable' };
      else if (st.size > maxStateBytes) state = { at: t, key: '', map: null, error: 'state_oversized' };
      else if (state.map && state.key === statKey(st)) state = { ...state, at: t };
      else {
        const parsed = JSON.parse(fsx.readFileSync(statePath, 'utf8'));
        const atoms = object(parsed) ? parsed['electron-persisted-atom-state'] : null;
        const map = object(atoms) && object(atoms[PROTOTYPE_THREADS_ATOM]) ? atoms[PROTOTYPE_THREADS_ATOM] : null;
        // Only the Cloud-thread map is kept; the rest of the state file is dropped at once.
        state = { at: t, key: map ? statKey(st) : '', map: map ? { 'electron-persisted-atom-state': { [PROTOTYPE_THREADS_ATOM]: map } } : null,
          error: map ? '' : 'state_thread_accounts_missing' };
      }
    } catch (error) {
      state = { at: t, key: '', map: null, error: error?.code === 'ENOENT' ? 'state_missing' : 'state_unreadable' };
    }
    return state;
  }

  function read(watch) {
    try {
      if (!sourceEnabled(env)) return { stats: null, reason: 'account_usage_disabled' };
      const platform = accountUsagePlatform(watch);
      if (!platform) return { stats: null, reason: 'account_usage_platform_excluded' };
      const t = now();
      const current = readEntry(t);
      if (!current.usage) return { stats: null, reason: current.error || 'account_usage_unavailable' };
      const binding = bindAccountUsage(watch, current.usage, { threadAccounts: id => {
        const s = readState(t);
        return s.map ? cloudThreadAccounts(s.map, id) : null;
      } });
      if (!binding.ok) return { stats: null, reason: binding.error };
      return accountUsageStats(current.usage, binding, t, { maxAgeMs });
    } catch {
      return { stats: null, reason: 'account_usage_unavailable' };
    }
  }

  return { read, file: () => path.join(cacheDir, usageCacheFile()), statePath: () => statePath };
}

module.exports = {
  SOURCE, QUOTA_SCOPE, USAGE_URL, USAGE_CACHE_KEY, ACCOUNT_USAGE_PLATFORMS, BINDING_WORK_CLOUD, BINDING_CODEX_CLOUD,
  MAX_ENTRY_BYTES, MAX_BODY_BYTES, MAX_STATE_BYTES, MAX_AGE_MS, FUTURE_SKEW_MS, CLOCK_SKEW_MS, MEMO_MS, STATE_MEMO_MS,
  usageCacheFile, accountHostSha256, decodeAccountUsageEntry, cloudThreadAccounts, accountUsagePlatform, bindAccountUsage,
  accountUsageStats, normalizeAccountLimit, normalizeAccountCreditBalance, createChatGptAccountUsageReader, sourceEnabled,
};
