'use strict';

// ChatGPT account extra-usage STATE for Codex Cloud, Work cloud and Work local (codex-desktop-cloud, chatgpt-work-cloud,
// chatgpt-work). Owner decision 2026-10-25 ("Bring it into scope": Work-local spend-control / extra-usage state), applied
// by the lead's consistency decision of the same day to every route whose served account values already come from this
// entry or this Usage & billing page under Kaj's account-scope decisions (2026-10-24). G19 (eight-surface finish lane,
// 2026-10-26): also the local Codex routes, codex-desktop (ChatGPT.app in Codex mode) and codex (Codex CLI), whose own
// rollouts state their rate limits with spend_control_reached and individual_limit null (no statement), bound exactly as
// Work local by their own rollout's creator (lib/chatgpt_account_plan_cache.js ROLLOUT_ROUTES); the credits that carry
// usage past the plan limits are the page's "continue using Work and Codex". Measured on ChatGPT.app
// 26.1016.62342 (21477), 2026-10-25, against the app's own bundle (read only, nothing executed: webview/assets/page-*.js
// Wl/Gl and the Credits section, app-initial-*.js rate-limit status schema, app-primary-*.js usage availability,
// rail-menu-*.js, queries-*.js) and its HTTP cache.
//
// WHAT THE APP SHOWS AS USAGE BEYOND THE PLAN:
//   Credits      Settings -> Usage & billing "Credits — Buy credits or turn on automatic reload to continue using Work and
//                Codex when you reach usage limits": "{n} credits remaining" (the balance, served as credit_balance: from
//                this entry for Codex Cloud and Work cloud, from its own rollout for Work local) and the "Automatic
//                reload" toggle.
//   Spend limit  when GET backend-api/wham/usage states spend_control.individual_limit, the page adds a "Monthly usage
//                limit" row ("{used} of {limit} credits used", "{remaining}% remaining", "Resets …"); with individual_limit
//                null it shows no such row: no spend limit is set (this Pro account).
//   Blocking     spend_control.reached or credits.overage_limit_reached puts the app's usage availability at 'limited'
//                (credits no longer carry usage past the plan; the rail's "Out of usage" covers "a spending limit blocks
//                usage").
//   The app shows no spent amount for a personal account without a spend limit. Its Analytics credit history
//   (wham/usage/credit-usage-events) names no account, so it cannot be bound to a task and is not read.
//
// WHAT IS SERVED (usage.extra_usage; source chatgpt-account-usage-cache, kind 'spend-control'), from that one cached
// wham/usage entry (~/Library/Caches/Codex/Default/Cache/Cache_Data/<hash>_0, the entry and freshness rules of
// lib/chatgpt_account_usage_cache.js):
//   spend_limit                   'none': spend_control.individual_limit stated null (no spend limit set). A stated limit
//                                 is NOT served: its amount and unit shape has not been observed on a qualified account,
//                                 so the reading is refused whole (extra_usage_spend_limit_unqualified), never in part.
//   spend_limit_reached           spend_control.reached, as stated (boolean)
//   credit_overage_limit_reached  credits.overage_limit_reached, as stated (boolean); absent when the entry states it not
//   quota_scope 'account', account_binding (the route's own, below), account_id_sha256 = SHA-256 of
//   'chatgpt:<account>:<user>' (the catalog-host form every ChatGPT account value carries), generation_sha256 = SHA-256 of
//   the exact entry bytes, observed_at = the entry's HTTP Date (when the app fetched it, never the read time) and
//   expires_at = observed_at + MAX_AGE_MS (the same 15-minute bound as the entry's limits and credits: after it nothing is
//   served and the board drops the line).
// NEVER SERVED: a spent amount (none is shown); automatic reload (subscriptions/auto_top_up/settings names no account in
//   its URL or body — the app sends the account as a request header — so it cannot be bound to a task's account);
//   usage-limit resets (their own "Usage limit resets" allowance, not extra usage); the credit history (no account).
//
// ACCOUNT BINDING (fail closed). The entry states its own account_id and user_id (the signed-in identity the app fetched
// it with); that identity must own the task's conversation or thread, by each route's existing binding:
//   chatgpt-work-cloud   'conversation-catalog-account-user': the watch's catalog account_id_sha256 equals SHA-256 of
//                        'chatgpt:<account>:<user>' (lib/chatgpt_account_usage_cache.js bindAccountUsage, as its limits);
//   codex-desktop-cloud  'cloud-thread-account': the app's per-account Cloud-thread map lists the thread under exactly that
//                        account (the app keys Cloud threads by account only; bindAccountUsage, as its limits);
//   chatgpt-work         'rollout-creator-account-user': the Work rollout's own session_meta names that account as
//                        creator_account_id and that user as creator_user_id (createWorkRolloutCreatorReader in
//                        lib/chatgpt_account_plan_cache.js, as its plan row).
//   codex-desktop, codex 'rollout-creator-account-user' too: a local watch of production's attributed surface (desktop /
//                        cli) whose own root rollout states that surface's originator and that account and user as creator.
// NOT CHAT (chatgpt-chat is refused, like its limits and credits): the page's credits continue "using Work and Codex when
// you reach usage limits", and the plan limits are "Shared across Codex, Work, Workspace Agents, and ChatGPT for Excel.
// Chat conversations are not included." A spend control or the credit overage limit governs usage past those plan limits,
// which a Chat conversation does not draw on, so the state says nothing about a Chat task. Every other platform is refused
// as well. The ids never leave this module.
//
// Robustness: bounded entry and body sizes; the simple-cache framing and CRCs are checked by parseSimpleCacheEntry;
// HTTP 200 only; a malformed spend_control or credits refuses the reading; synchronous reads memoized per file and
// redone only after the file changed, at most once per memo interval, because the stats seam calls forWatch on every
// feed build.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { parseSimpleCacheEntry } = require('./chatgpt_server_conversation_cache');
const usageCache = require('./chatgpt_account_usage_cache');
const { accountPlanPlatform, createWorkRolloutCreatorReader,
  BINDING_WORK_LOCAL, ROLLOUT_PLATFORMS } = require('./chatgpt_account_plan_cache');

const { USAGE_CACHE_KEY, usageCacheFile, accountHostSha256, bindAccountUsage, cloudThreadAccounts, BINDING_WORK_CLOUD,
  BINDING_CODEX_CLOUD, MAX_ENTRY_BYTES, MAX_BODY_BYTES, MAX_STATE_BYTES, FUTURE_SKEW_MS, CLOCK_SKEW_MS, MEMO_MS, STATE_MEMO_MS } = usageCache;
const SOURCE = usageCache.SOURCE;
const READER_NAME = 'chatgpt-account-extra-usage';
const KIND = 'spend-control';
const QUOTA_SCOPE = 'account';
const MAX_AGE_MS = usageCache.MAX_AGE_MS;
const EXTRA_USAGE_PLATFORMS = Object.freeze(['codex-desktop-cloud', 'chatgpt-work-cloud', 'chatgpt-work', 'codex-desktop', 'codex']);
const BINDINGS = Object.freeze([BINDING_WORK_CLOUD, BINDING_CODEX_CLOUD, BINDING_WORK_LOCAL]);
const THREADS_ATOM = 'cloud-thread-prototype-threads-by-account-v1';
const SERVED_KEYS = new Set(['source', 'kind', 'quota_scope', 'account_binding', 'account_id_sha256', 'generation_sha256',
  'observed_at', 'expires_at', 'spend_limit', 'spend_limit_reached', 'credit_overage_limit_reached']);

const DEFAULT_CACHE_DIR = () => path.join(os.homedir(), 'Library', 'Caches', 'Codex', 'Default', 'Cache', 'Cache_Data');
const DEFAULT_STATE_PATH = () => path.join(os.homedir(), '.codex', '.codex-global-state.json');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USER_ID = /^user-[A-Za-z0-9]{1,64}$/;
const SHA256 = /^[a-f0-9]{64}$/;

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const fail = error => ({ ok: false, error });
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const iso = ms => new Date(ms).toISOString();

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

/**
 * Decode the wham/usage entry's spend-control state (pure but for the buffer): `{ ok, error, usage }`. `usage.identity`
 * (account_id, user_id) exists only for the binding check and is never part of a served value.
 */
function decodeExtraUsageEntry(buffer, { mtimeMs = 0 } = {}) {
  if (!Buffer.isBuffer(buffer)) return fail('extra_usage_malformed');
  if (buffer.length > MAX_ENTRY_BYTES) return fail('extra_usage_oversized');
  const entry = parseSimpleCacheEntry(buffer, USAGE_CACHE_KEY);
  if (!entry.ok) return fail(entry.error === 'conversation_cache_foreign' ? 'extra_usage_foreign_key' : 'extra_usage_malformed');
  if (entry.status !== 200) return fail('extra_usage_not_ok');
  if (!(entry.date_ms > 0)) return fail('extra_usage_date_missing');
  if (Number.isFinite(mtimeMs) && mtimeMs > 0 && Math.abs(mtimeMs - entry.date_ms) > CLOCK_SKEW_MS) return fail('extra_usage_clock_mismatch');
  let json;
  try { json = JSON.parse(decodeBody(entry).toString('utf8')); } catch { return fail('extra_usage_malformed'); }
  if (!object(json)) return fail('extra_usage_malformed');
  const accountId = json.account_id;
  const userId = json.user_id;
  if (typeof accountId !== 'string' || !UUID.test(accountId) || typeof userId !== 'string' || !USER_ID.test(userId)) {
    return fail('extra_usage_identity_missing');
  }
  const control = json.spend_control;
  if (control === undefined || control === null) return fail('extra_usage_spend_control_missing');
  if (!object(control) || typeof control.reached !== 'boolean') return fail('extra_usage_malformed');
  // The app reads `individual_limit ?? null`; only an explicitly stated null is "no spend limit set" here.
  if (!Object.hasOwn(control, 'individual_limit')) return fail('extra_usage_spend_limit_unstated');
  if (control.individual_limit !== null && !object(control.individual_limit)) return fail('extra_usage_malformed');
  let overage;
  if (json.credits !== undefined && json.credits !== null) {
    if (!object(json.credits)) return fail('extra_usage_malformed');
    if (Object.hasOwn(json.credits, 'overage_limit_reached')) {
      if (typeof json.credits.overage_limit_reached !== 'boolean') return fail('extra_usage_malformed');
      overage = json.credits.overage_limit_reached;
    }
  }
  return { ok: true, error: '', usage: { observed_ms: entry.date_ms, generation_sha256: sha256(buffer),
    account_id_sha256: accountHostSha256(accountId, userId), identity: { account_id: accountId, user_id: userId },
    spend_limit_set: control.individual_limit !== null, spend_limit_reached: control.reached,
    ...(overage === undefined ? {} : { credit_overage_limit_reached: overage }) } };
}

/**
 * The raw stats object (lib/live_feed_stats.js normalizeStats input) for one bound, fresh reading (pure):
 * `{ stats, reason }`; stats is null with the reason when nothing may be served.
 */
function extraUsageStats(usage, binding, nowMs, { maxAgeMs = MAX_AGE_MS } = {}) {
  const refuse = reason => ({ stats: null, reason });
  if (!usage || !binding?.ok || !BINDINGS.includes(binding.kind)) return refuse('extra_usage_binding_missing');
  if (!Number.isFinite(nowMs)) return refuse('extra_usage_no_clock');
  const bound = Math.min(Number.isFinite(maxAgeMs) && maxAgeMs > 0 ? maxAgeMs : MAX_AGE_MS, MAX_AGE_MS);
  const observed = usage.observed_ms;
  if (!(observed > 0) || observed > nowMs + FUTURE_SKEW_MS) return refuse('extra_usage_from_future');
  if (nowMs - observed > bound) return refuse('extra_usage_stale');
  if (usage.spend_limit_set) return refuse('extra_usage_spend_limit_unqualified');
  const extra = { source: SOURCE, kind: KIND, quota_scope: QUOTA_SCOPE, account_binding: binding.kind,
    account_id_sha256: usage.account_id_sha256, generation_sha256: usage.generation_sha256,
    observed_at: iso(observed), expires_at: iso(observed + bound), spend_limit: 'none', spend_limit_reached: usage.spend_limit_reached,
    ...(typeof usage.credit_overage_limit_reached === 'boolean' ? { credit_overage_limit_reached: usage.credit_overage_limit_reached } : {}) };
  return { stats: { usage: { source: SOURCE, stated_at: extra.observed_at, extra_usage: extra } }, reason: '' };
}

function isoOf(value) {
  if (typeof value !== 'string' || !value) return '';
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? iso(ms) : '';
}

/**
 * lib/live_feed_stats.js normalizeExtraUsage for this source: the served state, or null. Never money: any key outside the
 * served shape (an amount, a currency, a host, …) refuses the value.
 */
function normalizeAccountExtraUsage(raw) {
  if (!object(raw) || raw.source !== SOURCE || raw.kind !== KIND || raw.quota_scope !== QUOTA_SCOPE || !BINDINGS.includes(raw.account_binding)
    || Object.keys(raw).some(key => !SERVED_KEYS.has(key))
    || !SHA256.test(raw.account_id_sha256 || '') || !SHA256.test(raw.generation_sha256 || '')
    || raw.spend_limit !== 'none' || typeof raw.spend_limit_reached !== 'boolean'
    || (Object.hasOwn(raw, 'credit_overage_limit_reached') && typeof raw.credit_overage_limit_reached !== 'boolean')) return null;
  const observedAt = isoOf(raw.observed_at);
  const expiresAt = isoOf(raw.expires_at);
  if (!observedAt || !expiresAt) return null;
  const span = Date.parse(expiresAt) - Date.parse(observedAt);
  if (!(span > 0) || span > MAX_AGE_MS) return null;
  return { source: SOURCE, kind: KIND, quota_scope: QUOTA_SCOPE, account_binding: raw.account_binding,
    account_id_sha256: raw.account_id_sha256, generation_sha256: raw.generation_sha256, observed_at: observedAt, expires_at: expiresAt,
    spend_limit: 'none', spend_limit_reached: raw.spend_limit_reached,
    ...(Object.hasOwn(raw, 'credit_overage_limit_reached') ? { credit_overage_limit_reached: raw.credit_overage_limit_reached } : {}) };
}

const sourceEnabled = (env = process.env) => !/^(0|false|off|no)$/i.test(String(env.ORCHESTRA_LIVEFEED_CHATGPT_ACCOUNT_EXTRA_USAGE || ''));

/**
 * The live reader: `read(watch)` -> `{ stats, reason }` (never throws). Synchronous and memoized: the entry is stat'ed
 * at most once per memoMs and decoded only when it changed; the global state file (Codex Cloud binding only) at most
 * once per stateMemoMs and parsed only when it changed; a Work rollout's first line once per file identity.
 */
function createChatGptAccountExtraUsageReader(options = {}) {
  const cacheDir = options.cacheDir || DEFAULT_CACHE_DIR();
  const statePath = options.statePath || DEFAULT_STATE_PATH();
  const homeDir = options.homeDir || os.homedir();
  const fsx = options.fs || fs;
  const now = options.now || Date.now;
  const memoMs = options.memoMs ?? MEMO_MS;
  const stateMemoMs = options.stateMemoMs ?? STATE_MEMO_MS;
  const maxStateBytes = Math.min(options.maxStateBytes ?? MAX_STATE_BYTES, MAX_STATE_BYTES);
  const maxAgeMs = Math.min(options.maxAgeMs ?? MAX_AGE_MS, MAX_AGE_MS);
  const env = options.env || process.env;
  const creators = createWorkRolloutCreatorReader({ homeDir, fs: fsx, memoMs });
  let entry = { at: -Infinity, key: '', usage: null, error: 'extra_usage_not_read' };
  let state = { at: -Infinity, key: '', map: null };

  const statKey = st => `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;

  /** The app's per-account Cloud-thread map (only that atom is kept), or null when unavailable. */
  function threadAccounts(threadId, t) {
    if (!(t >= state.at && t - state.at < stateMemoMs)) {
      try {
        const st = fsx.statSync(statePath);
        if (!st.isFile() || st.size > maxStateBytes) state = { at: t, key: '', map: null };
        else if (!(state.map && state.key === statKey(st))) {
          const parsed = JSON.parse(fsx.readFileSync(statePath, 'utf8'));
          const atoms = object(parsed) ? parsed['electron-persisted-atom-state'] : null;
          const map = object(atoms) && object(atoms[THREADS_ATOM]) ? atoms[THREADS_ATOM] : null;
          // Only the Cloud-thread map is kept; the rest of the state file is dropped at once.
          state = { at: t, key: map ? statKey(st) : '', map: map ? { 'electron-persisted-atom-state': { [THREADS_ATOM]: map } } : null };
        } else state = { ...state, at: t };
      } catch {
        state = { at: t, key: '', map: null };
      }
    }
    return state.map ? cloudThreadAccounts(state.map, threadId) : null;
  }

  /** Does the entry's identity own the task's conversation or thread, by the route's own binding? `{ ok, kind, error }`. */
  function bind(platform, watch, usage, t) {
    if (ROLLOUT_PLATFORMS.includes(platform)) {
      const creator = creators.read(watch, t, platform);
      if (!creator.ok) return { ok: false, kind: '', error: creator.error };
      if (creator.creator.account_id !== usage.identity.account_id || creator.creator.user_id !== usage.identity.user_id) {
        return { ok: false, kind: '', error: 'account_binding_foreign' };
      }
      return { ok: true, kind: BINDING_WORK_LOCAL, error: '' };
    }
    // Work cloud and Codex Cloud: exactly the binding their limits and credits from this entry use.
    return bindAccountUsage(watch, usage, { threadAccounts: id => threadAccounts(id, t) });
  }

  function readEntry(t) {
    if (t >= entry.at && t - entry.at < memoMs) return entry;
    let fd;
    try {
      fd = fsx.openSync(path.join(cacheDir, usageCacheFile()), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const st = fsx.fstatSync(fd);
      if (!st.isFile()) entry = { at: t, key: '', usage: null, error: 'extra_usage_unreadable' };
      else if (st.size > MAX_ENTRY_BYTES) entry = { at: t, key: '', usage: null, error: 'extra_usage_oversized' };
      else if (entry.usage && entry.key === statKey(st)) entry = { ...entry, at: t };
      else {
        const buffer = Buffer.alloc(st.size);
        const read = fsx.readSync(fd, buffer, 0, st.size, 0);
        const decoded = decodeExtraUsageEntry(buffer.subarray(0, read), { mtimeMs: st.mtimeMs });
        // A failed decode (a torn read while the app rewrites the entry) is retried after the memo interval.
        entry = { at: t, key: decoded.ok ? statKey(st) : '', usage: decoded.ok ? decoded.usage : null, error: decoded.error || '' };
      }
    } catch (error) {
      entry = { at: t, key: '', usage: null, error: error?.code === 'ENOENT' ? 'extra_usage_missing' : 'extra_usage_unreadable' };
    } finally {
      if (fd !== undefined) try { fsx.closeSync(fd); } catch { /* closing cannot change the reading */ }
    }
    return entry;
  }

  function read(watch) {
    const refuse = reason => ({ stats: null, reason });
    try {
      if (!sourceEnabled(env)) return refuse('extra_usage_disabled');
      // accountPlanPlatform names Chat too (its plan row); Chat is not one of these platforms.
      const platform = accountPlanPlatform(watch);
      if (!EXTRA_USAGE_PLATFORMS.includes(platform)) return refuse('extra_usage_platform_excluded');
      const t = now();
      const current = readEntry(t);
      if (!current.usage) return refuse(current.error || 'extra_usage_unavailable');
      const binding = bind(platform, watch, current.usage, t);
      if (!binding.ok) return refuse(binding.error);
      return extraUsageStats(current.usage, binding, t, { maxAgeMs });
    } catch {
      return refuse('extra_usage_unavailable');
    }
  }

  return { read, file: () => path.join(cacheDir, usageCacheFile()), statePath: () => statePath };
}

module.exports = {
  SOURCE, READER_NAME, KIND, QUOTA_SCOPE, MAX_AGE_MS, EXTRA_USAGE_PLATFORMS, BINDINGS,
  decodeExtraUsageEntry, extraUsageStats, normalizeAccountExtraUsage, createChatGptAccountExtraUsageReader, sourceEnabled,
};
