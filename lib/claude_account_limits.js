'use strict';

/*
 * claude_account_limits.js — the Claude account limits (5-hour session, weekly all models, weekly
 * per model) for the live-feed usage drop-down (U11), read ONLY from the shared cache file that
 * scripts/claude_usage.js writes.
 *
 * READ-ONLY, NO QUOTA RPC. The production reader checks a bounded private local
 * credential lease, never refreshes it, and never writes the cache. The endpoint locks out for 300 s after about four requests
 * in five seconds, so every reader shares the one on-disk reading that claude_usage.js keeps behind
 * its own 60 s floor. `public/` and `lib/` must not require `scripts/`, so the path rule below is a
 * copy of claude_usage.js defaultCachePath() — keep the two in step (a test pins them together).
 *
 * The public app starts the shared collector only for live local Claude watches,
 * with paid credential refresh disabled. This reader never starts a collector.
 *
 * WHICH TASKS (maintainer decision 4): only Claude tasks running on this Mac — claude-code,
 * claude-code-desktop, claude-code-plugin and claude-cowork, not over ssh — because the cache is the
 * account of this Mac's Claude Code sign-in. Browser surfaces may be signed in to another account
 * and ssh tasks run on another machine, so they never get these lines. The watch filter lives in
 * lib/live_feed_stats/claude_account.js.
 *
 * Readings expire after 750 seconds (the shared collector's default ride-through
 * bar), or earlier when sign-in expires/is refused. No inferred newer value.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const SOURCE = 'claude-usage-cache';
const DEFAULT_MEMO_MS = 2000; // one file stat per ~poll, however many Claude cards are open
const MAX_CACHE_BYTES = 1024 * 1024;
const MAX_READING_AGE_MS = 750000;

const SOURCE_LEASE_VERSION = 1;
const PRIVATE_SHA = /^[a-f0-9]{64}$/;
const sourceEnabled = (env=process.env) => !/^(0|false|off)$/i.test(env.ORCHESTRA_LIVEFEED_CLAUDE_ACCOUNT || '');
/** A revocation fence, NEVER an account ID. No access value leaves this helper. */
function claudeCredentialSourceLease(sources) {
  if (!Array.isArray(sources) || sources.length !== 2) return null;
  const ordered = ['file', 'keychain'].map(source => sources.filter(row => row?.source === source));
  if (ordered.some(rows => rows.length !== 1)) return null;
  const available = ordered.map(rows => rows[0]).filter(row => typeof row.oauth?.accessToken === 'string'
    && row.oauth.accessToken.length > 0 && row.oauth.accessToken.length <= 65536
    && Number.isFinite(row.expiresAt) && row.expiresAt > 0);
  if (!available.length) return null;
  const selected = available.reduce((best,row) => row.expiresAt > best.expiresAt ? row : best);
  const epoch = createHash('sha256').update(JSON.stringify(ordered.map(rows => {
    const row = rows[0];
    return available.includes(row) ? [row.source,row.oauth.accessToken,row.expiresAt] : [row.source,null];
  }))).digest('hex');
  return { version: SOURCE_LEASE_VERSION, epoch, source: selected.source, expires_at: selected.expiresAt };
}
function sameClaudeSourceLease(a,b) {
  return !!a && !!b && a.version === SOURCE_LEASE_VERSION && b.version === SOURCE_LEASE_VERSION
    && PRIVATE_SHA.test(a.epoch || '') && a.epoch === b.epoch && ['file','keychain'].includes(a.source) && a.source === b.source
    && Number.isFinite(a.expires_at) && a.expires_at>0
    && a.expires_at === b.expires_at;
}
/** Exact default native stores only, <=64KiB each /1s keychain timeout; no refresh/RPC. */
function readDefaultClaudeCredentialSources(options = {}) {
  if (!sourceEnabled() || ((process.env.ORCHESTRA_TEST_MODE === '1' || process.env.NODE_TEST_CONTEXT)
    && options.allowTest !== true)) return null;
  const home = options.homeDir || os.homedir();
  const run = options.execFileSync || execFileSync;
  let file = { source:'file' }, keychain = { source:'keychain' };
  try {
    const name = path.join(home,'.claude','.credentials.json'),before=fs.statSync(name);
    if (before.isFile() && before.size <= 65536) {
      const oauth = JSON.parse(fs.readFileSync(name,'utf8')).claudeAiOauth,after=fs.statSync(name);
      if (before.ino===after.ino && before.size===after.size && before.mtimeMs===after.mtimeMs && before.ctimeMs===after.ctimeMs)
        file = { source:'file',oauth,expiresAt:Number(oauth?.expiresAt)||0 };
    }
  } catch (_) { /* absent/locked/unreadable: never speculate or refresh */ }
  try {
    const raw=run('/usr/bin/security',['find-generic-password','-s','Claude Code-credentials','-w'],
      {encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:1000,maxBuffer:65536});
    const oauth=JSON.parse(raw).claudeAiOauth;
    keychain={source:'keychain',oauth,expiresAt:Number(oauth?.expiresAt)||0};
  } catch (_) { /* no user interaction and no logged native credential output */ }
  return [file,keychain];
}
function readDefaultClaudeSourceLease(options = {}) {
  return claudeCredentialSourceLease(readDefaultClaudeCredentialSources(options));
}

// The cache's limit kinds → the window length they name. An unknown kind has no known length and is
// left out rather than labelled by guess.
const KIND_WINDOWS = Object.freeze({
  session: 300,
  weekly_all: 10080,
  weekly_scoped: 10080,
  weekly_oauth_apps: 10080,
});

/**
 * The cache path claude_usage.js uses: $CLAUDE_USAGE_CACHE, else ~/.orchestra/maintenance/
 * claude-usage.json. Under ORCHESTRA_TEST_MODE=1 only an explicit $CLAUDE_USAGE_CACHE counts, so no
 * test ever reads this Mac's real reading.
 */
function claudeUsageCachePath(env = process.env, homeDir = os.homedir()) {
  if (env.CLAUDE_USAGE_CACHE) return env.CLAUDE_USAGE_CACHE;
  if (env.ORCHESTRA_TEST_MODE === '1' || env.NODE_TEST_CONTEXT) return '';
  return path.join(homeDir, '.orchestra', 'maintenance', 'claude-usage.json');
}

function isoFromMs(ms) {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : '';
}

/**
 * Pure: a parsed cache file → { limits, stated_at, source } in the lib/live_feed_stats.js raw usage
 * shape, or null when the file holds no usable reading. Credits (`spend`, `extra_usage`) are never
 * read (maintainer decision 2).
 */
function cacheIsUsable(cache, nowMs, lease) {
  const auth = cache?.auth;
  const at = cache?.reading?.fetched_at;
  if (lease !== undefined && (!sameClaudeSourceLease(cache?.reading?.source_lease,lease)
    || !sameClaudeSourceLease(cache?.auth?.source_lease,lease) || lease.expires_at <= nowMs)) return false;
  if (auth?.valid !== true || !Number.isFinite(auth.expires_at) || auth.expires_at <= nowMs) return false;
  if (!Number.isFinite(at) || at > nowMs || nowMs - at > MAX_READING_AGE_MS) return false;
  const failure = cache.last_failure;
  if (failure && failure.at >= at && !['transient', 'throttled'].includes(failure.class)) return false;
  return true;
}

function claudeAccountLimitsFromCache(cache, nowMs = Date.now(), lease) {
  if (!cacheIsUsable(cache, nowMs, lease)) return null;
  const reading = cache && typeof cache === 'object' ? cache.reading : null;
  const usage = reading && typeof reading === 'object' ? reading.usage : null;
  const fetchedAt = reading ? Number(reading.fetched_at) : NaN;
  if (!usage || !Array.isArray(usage.limits) || !Number.isFinite(fetchedAt) || fetchedAt <= 0) return null;
  const statedAt = isoFromMs(fetchedAt);
  const limits = [];
  for (const limit of usage.limits) {
    if (!limit || typeof limit !== 'object') continue;
    const windowMinutes = KIND_WINDOWS[limit.kind];
    const percent = typeof limit.percent === 'number' && Number.isFinite(limit.percent) ? limit.percent : null;
    if (!windowMinutes || percent == null) continue;
    let name = '';
    if (limit.kind === 'weekly_scoped') {
      const scopeModel = limit.scope && limit.scope.model;
      name = scopeModel && typeof scopeModel.display_name === 'string' ? scopeModel.display_name.trim() : '';
      if (!name) continue; // a per-model bucket that names no model would read as the all-models one
    } else if (limit.kind === 'weekly_oauth_apps') {
      name = 'OAuth apps';
    }
    const out = { window_minutes: windowMinutes, used_percent: percent, source: SOURCE,
      ...(lease ? { observed_at:statedAt,quota_scope:'current-local-native-sign-in',execution_account_verified:false } : { stated_at:statedAt }) };
    if (name) out.name = name;
    if (limit.resets_at) out.resets_at = limit.resets_at;
    limits.push(out);
  }
  if (!limits.length) return null;
  return { limits, source: SOURCE, ...(lease ? {} : {stated_at:statedAt}) };
}

/** One read of the cache file. Missing, oversized or malformed → null. Never throws. */
function readClaudeAccountLimits(options = {}) {
  const file = options.cachePath !== undefined ? options.cachePath : claudeUsageCachePath();
  if (!file) return null;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_CACHE_BYTES) return null;
    const lease=(options.sourceLease || readDefaultClaudeSourceLease)();
    if (!lease || !sameClaudeSourceLease(lease,lease) || !(options.enabled || sourceEnabled)()) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return claudeAccountLimitsFromCache(parsed, options.now ? options.now() : Date.now(), lease);
  } catch {
    return null;
  }
}

/**
 * A memoized reader for the serve path: at most one stat per `memoMs`, and a re-parse only when the
 * file's metadata changed. Expiry is checked on every read, including memo hits.
 * The path is resolved on each refresh, so tests can point
 * $CLAUDE_USAGE_CACHE at a temporary file.
 */
function createClaudeAccountLimitsReader(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const memoMs = Number.isFinite(options.memoMs) && options.memoMs >= 0 ? options.memoMs : DEFAULT_MEMO_MS;
  let checkedAt = -Infinity;
  let key = '';
  let cache = null;
  // One shared reader serves every local card. Credential acquisition is
  // synchronous/single-flight and memoized for <=2s; expiry and OFF still
  // apply on every serve. An injected current lease is already caller-owned.
  const nativeLeaseReader = options.nativeLeaseReader || readDefaultClaudeSourceLease;
  const leaseMemoMs = Number.isFinite(options.leaseMemoMs) ? Math.max(0,Math.min(2000,options.leaseMemoMs)) : 2000;
  let leaseCheckedAt=-Infinity,nativeLease=null;
  const leaseReader = options.sourceLease || (()=>{
    const at=now();
    if(at<leaseCheckedAt || at-leaseCheckedAt>=leaseMemoMs) {
      nativeLease=null; leaseCheckedAt=at;
      try { nativeLease=nativeLeaseReader(); } catch (_) { /* fail closed, never old lease fallback */ }
    }
    return nativeLease;
  });
  let revokedAt = -Infinity;
  const enabled = options.enabled || sourceEnabled;
  function read(context = {}) {
    let t = now();
    if (!enabled()) { revokedAt=t;nativeLease=null;leaseCheckedAt=-Infinity; return null; }
    const lease = leaseReader();
    if (!enabled()) { revokedAt=t;nativeLease=null;leaseCheckedAt=-Infinity; return null; }
    if (!lease) return null;
    t = now(); // Native source acquisition may cross expiry or the age boundary.
    if (t - checkedAt < memoMs) return qualifiedValue(context, lease);
    checkedAt = t;
    const file = options.cachePath !== undefined ? options.cachePath : claudeUsageCachePath();
    if (!file) {
      key = '';
      cache = null;
      return null;
    }
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      key = '';
      cache = null;
      return null;
    }
    const nextKey = `${file}\0${st.size}\0${st.mtimeMs}\0${st.ctimeMs}\0${st.ino}`;
    if (nextKey !== key) {
      key = nextKey;
      try {
        cache = st.isFile() && st.size <= MAX_CACHE_BYTES ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
      } catch { cache = null; }
    }
    t = now();
    return qualifiedValue(context, lease);
  }
  function qualifiedValue(context, lease) {
    if (!enabled() || !(cache?.reading?.fetched_at > revokedAt) || !cacheIsUsable(cache, now(), lease)) return null;
    const limits = claudeAccountLimitsFromCache(cache, now(), lease);
    if (!limits) return null;
    // Enrichment consumes this exact qualified parsed snapshot, including memo hits.
    const mapped = typeof options.mapSnapshot === 'function' ? options.mapSnapshot(cache, now(), lease, limits, context) : limits;
    return enabled() && cache?.reading?.fetched_at > revokedAt && cacheIsUsable(cache, now(), lease) ? mapped : null;
  }
  return { read, reset: () => { checkedAt = -Infinity; key = ''; cache = null; } };
}

module.exports = {
  claudeUsageCachePath,
  claudeAccountLimitsFromCache,
  readClaudeAccountLimits,
  createClaudeAccountLimitsReader,
  KIND_WINDOWS,
  SOURCE,
  SOURCE_LEASE_VERSION, claudeCredentialSourceLease, sameClaudeSourceLease, readDefaultClaudeSourceLease, readDefaultClaudeCredentialSources, sourceEnabled,
};
