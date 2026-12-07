#!/usr/bin/env node
'use strict';

/**
 * Read current Claude subscription usage and, in `--check` mode, return a typed
 * decision a maintainer can act on without a human reading a table.
 *
 *   node scripts/claude_usage.js                    # human-readable table
 *   node scripts/claude_usage.js --json             # raw response, for jq
 *   node scripts/claude_usage.js --check --model claude-opus-5
 *                                                   # JSON decision + exit code
 *
 * Decision (`--check`), exit code in parentheses:
 *   ok (0) | stop:<bucket> (10) | unknown:<class> (20) | argument error (2)
 *
 * WHY THIS SHAPE — measured 2026-09-10/11, recorded in
 * docs/Maintenance/2026-09-10-claude-runner-usage-and-stopping.md:
 *
 * - `/api/oauth/usage` is internal and undocumented; its field names, its
 *   codename buckets and its rate-limit policy have already moved once inside a
 *   week. Re-discover the path with:
 *     strings -n 8 "$(readlink -f "$(which claude)")" | grep -oE '/api/[A-Za-z0-9_/{}.-]*usage[A-Za-z0-9_/{}.-]*'
 * - The limiter is a BURST bucket, not a cadence cap: ~4 requests inside ~5 s
 *   drains it and costs a hard 300 s lockout, while 15 consecutive reads at 60 s
 *   spacing were clean. So the protection is one shared on-disk reading behind a
 *   60 s floor plus an honoured `Retry-After`, NOT a slower heartbeat.
 * - Two credential stores exist and they are not copies. The keychain is
 *   primary, `~/.claude/.credentials.json` is the fallback used where the
 *   keychain is unreachable (SSH, remote-server extensions, a locked keychain).
 *   Each is refreshed only by the sessions that actually use it, so either one
 *   can be the dead one. Take the FRESHEST, never a fixed one.
 * - A pure reader never triggers a refresh, and `claude auth status --json`
 *   reports `loggedIn: true` over an hours-expired token. The only measured
 *   remedy is one minimal `claude` invocation that needs the token (§2.9).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { processStartToken, identifyProcess } = require('../lib/process_identity');
const {claudeCredentialSourceLease,sameClaudeSourceLease,sourceEnabled} = require('../lib/claude_account_limits');

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const KEYCHAIN_SERVICE = 'Claude Code-credentials';

const DEFAULTS = {
  timeoutMs: 10000,
  // One collector, one reading: no HTTP request while the cached reading is
  // younger than this. 60 s is the spacing measured clean over 15 serial reads.
  minIntervalMs: 60000,
  // R2 bar. 750 s is the retired controller's tested precedent and covers one
  // full 300 s lockout with room for the checkpoint interval around it.
  rideThroughMs: 750000,
  // R3 floor, percentage points per hour. ~5 pp/h was the recorded fleet burn
  // with seven live sessions; a solo maintainer is well under it, so using it as
  // a floor projects pessimistically.
  burnFloorPerHour: 5,
  stopPercent: 95,
  refreshModel: 'claude-haiku-4-5-20251001',
  refreshBudgetUsd: '0.05',
  refreshTimeoutMs: 120000,
};

// Labels for `limits[]`. Anything unlisted falls back to its raw `kind`, so a
// newly introduced limit still prints instead of being silently dropped.
const KIND_LABELS = {
  session: '5-hour session',
  weekly_all: 'Weekly (all models)',
  weekly_scoped: 'Weekly',
  weekly_oauth_apps: 'Weekly (OAuth apps)',
};

// Buckets this maintainer is governed by. `weekly_scoped` is conditional: it
// applies only when its model matches the model actually in use.
const APPLICABLE_KINDS = new Set(['session', 'weekly_all', 'weekly_scoped']);

const MODEL_FAMILIES = ['opus', 'sonnet', 'haiku', 'fable'];

const EXIT = { ok: 0, stop: 10, unknown: 20, args: 2 };

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function defaultCachePath() {
  return process.env.CLAUDE_USAGE_CACHE
    || path.join(os.homedir(), '.orchestra', 'maintenance', 'claude-usage.json');
}

function settings(overrides = {}) {
  const config = {
    timeoutMs: envInt('CLAUDE_USAGE_TIMEOUT_MS', DEFAULTS.timeoutMs),
    minIntervalMs: envInt('CLAUDE_USAGE_MIN_INTERVAL_MS', DEFAULTS.minIntervalMs),
    rideThroughMs: envInt('CLAUDE_USAGE_RIDE_THROUGH_MS', DEFAULTS.rideThroughMs),
    burnFloorPerHour: envInt('CLAUDE_USAGE_BURN_FLOOR_PPH', DEFAULTS.burnFloorPerHour),
    stopPercent: envInt('CLAUDE_USAGE_STOP_PERCENT', DEFAULTS.stopPercent),
    cachePath: defaultCachePath(),
    allowRefresh: process.env.CLAUDE_USAGE_NO_REFRESH !== '1',
    model: process.env.CLAUDE_USAGE_MODEL || process.env.ANTHROPIC_MODEL || null,
    ...overrides,
  };
  config.minIntervalMs = Number.isFinite(config.minIntervalMs)
    ? Math.max(DEFAULTS.minIntervalMs, config.minIntervalMs) : DEFAULTS.minIntervalMs;
  return config;
}

/* ------------------------------------------------------------------ credentials */

function readFileStore(homeDir = os.homedir()) {
  const file = path.join(homeDir, '.claude', '.credentials.json');
  try {
    const oauth = JSON.parse(fs.readFileSync(file, 'utf8')).claudeAiOauth;
    if (!oauth || !oauth.accessToken) return { source: 'file', path: file, error: 'no accessToken' };
    return { source: 'file', path: file, oauth, expiresAt: Number(oauth.expiresAt) || 0 };
  } catch (error) {
    return { source: 'file', path: file, error: error.code === 'ENOENT' ? 'absent' : error.message };
  }
}

function readKeychainStore() {
  let raw;
  try {
    raw = execFileSync('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: DEFAULTS.timeoutMs,
    });
  } catch (error) {
    // `User interaction is not allowed.` is the SSH/non-GUI case, and it is a
    // session-context limit, not a logged-out host: the entry's metadata stays
    // readable and may show a credential refreshed minutes ago.
    const detail = String(error.stderr || error.message || '').trim();
    return { source: 'keychain', error: detail || 'unreadable' };
  }
  try {
    const oauth = JSON.parse(raw).claudeAiOauth;
    if (!oauth || !oauth.accessToken) return { source: 'keychain', error: 'no accessToken' };
    return { source: 'keychain', oauth, expiresAt: Number(oauth.expiresAt) || 0 };
  } catch {
    return { source: 'keychain', error: 'not valid JSON' };
  }
}

function readCredentialSources(deps = {}) {
  const file = (deps.readFileStore || readFileStore)();
  const keychain = (deps.readKeychainStore || readKeychainStore)();
  return [file, keychain];
}

/**
 * Take the freshest usable store rather than a fixed preference order: the two
 * swapped freshness inside a single measured session, and on the integration
 * host the file fallback is empty while the keychain was refreshed today.
 */
function pickFreshestCredential(sources) {
  const usable = sources.filter(s => s.oauth && s.oauth.accessToken);
  if (!usable.length) return null;
  return usable.reduce((best, s) => (s.expiresAt > best.expiresAt ? s : best));
}

function credentialDoubt(credentials, nowMs = Date.now()) {
  if (!credentials) return 'credential unavailable';
  if (!credentials.expiresAt) return 'stored credential has no expiresAt, so expiry is uncheckable';
  if (credentials.expiresAt <= nowMs) return 'stored access token has expired';
  return null;
}

/**
 * One minimal `claude` turn to force a lazy token refresh. Measured: neither
 * `auth status --json`, `agents --json` nor `mcp list` refreshes — only a client
 * that actually needs the token does. Bounded by `--max-budget-usd`, which §3.1
 * verified the harness enforces itself.
 */
function forceCredentialRefresh(config = {}) {
  const binary = process.env.CLAUDE_USAGE_REFRESH_BIN
    || [path.join(os.homedir(), '.local', 'bin', 'claude')].find(p => fs.existsSync(p))
    || 'claude';
  const env = { ...process.env };
  for (const key of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID',
    'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
    'CLAUDE_CODE_HOST_SESSION_ID']) delete env[key];
  const result = spawnSync(binary, [
    '--print',
    '--model', process.env.CLAUDE_USAGE_REFRESH_MODEL || config.refreshModel || DEFAULTS.refreshModel,
    '--max-budget-usd', String(config.refreshBudgetUsd || DEFAULTS.refreshBudgetUsd),
    'ok',
  ], {
    encoding: 'utf8', env, cwd: os.tmpdir(), stdio: ['ignore', 'pipe', 'pipe'],
    timeout: config.refreshTimeoutMs || DEFAULTS.refreshTimeoutMs,
  });
  return {
    ok: result.status === 0,
    detail: String(result.stderr || result.error?.message || '').trim().slice(0, 200),
  };
}

/* ------------------------------------------------------------------- http */

function parseRetryAfterMs(headerValue, nowMs) {
  if (headerValue === null || headerValue === undefined || headerValue === '') return null;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(headerValue);
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : null;
}

/**
 * Classify a response the way §4's action table does. The three classes are not
 * cosmetic: transient and throttled may ride through on a cached reading,
 * credential and malformed never may.
 *
 * CORRECTION to this file's former comment: an expired token does NOT
 * masquerade as a rate limit. Measured today — no header and `Bearer ` (empty)
 * both return 429, but a real expired token returns a clean 401
 * `authentication_error`. Presence is therefore checked before the call so a
 * missing credential is never read as throttling; expiry is read off the 401.
 */
function classifyStatus(status) {
  if (status === 401 || status === 403) return 'credential';
  if (status === 429) return 'throttled';
  return 'transient';
}

async function fetchUsage(accessToken, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
  const doFetch = options.fetch || globalThis.fetch;
  let res;
  try {
    res = await doFetch(USAGE_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
      // Without this a black-holed connection hangs the caller forever, which
      // for a budget check means working on blindly instead of stopping.
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const aborted = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    throw Object.assign(new Error(
      aborted ? `GET /api/oauth/usage timed out after ${timeoutMs}ms` : `GET /api/oauth/usage failed: ${error.message}`,
    ), { usageClass: 'transient', timedOut: aborted });
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const retryAfter = res.headers.get('retry-after');
    throw Object.assign(new Error(
      `GET /api/oauth/usage → HTTP ${res.status}`
      + (retryAfter ? ` (Retry-After: ${retryAfter})` : '')
      + (body ? `: ${body.slice(0, 200)}` : ''),
    ), { usageClass: classifyStatus(res.status), status: res.status, retryAfter });
  }
  try {
    return await res.json();
  } catch (error) {
    throw Object.assign(new Error(`GET /api/oauth/usage returned unreadable JSON: ${error.message}`),
      { usageClass: 'malformed' });
  }
}

/* ------------------------------------------------------------------- buckets */

function normalizeModel(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function modelFamily(name) {
  const normalized = normalizeModel(name);
  return MODEL_FAMILIES.find(family => normalized.split(' ').includes(family)) || null;
}

/**
 * Does a scoped bucket apply to the model actually in use? Family-level, because
 * the display name ("Fable") and the id in use ("claude-opus-5") share no
 * version formatting. Matching by family errs toward applying a bucket rather
 * than ignoring it — the safe direction — while still keeping an exhausted
 * unused-model window from blocking an eligible model, which is the verified
 * case this rule exists for.
 */
function modelMatches(displayName, declaredModel) {
  if (!declaredModel) return null; // undeclared: caller must say, we must not guess
  const wanted = modelFamily(displayName);
  const have = modelFamily(declaredModel);
  if (wanted && have) return wanted === have;
  const a = normalizeModel(displayName);
  const b = normalizeModel(declaredModel);
  if (!a || !b) return false;
  return a.includes(b) || b.includes(a);
}

function bucketId(limit) {
  const model = limit.scope?.model?.display_name;
  return model ? `${limit.kind}:${model}` : limit.kind;
}

function labelFor(limit) {
  const base = KIND_LABELS[limit.kind] || limit.kind;
  const model = limit.scope?.model?.display_name;
  return model ? `${base} (${model})` : base;
}

/**
 * Reduce a raw response to the buckets that govern this maintainer.
 * Returns { buckets } or { malformed: <reason> }.
 */
function applicableBuckets(usage, model, stopPercent = DEFAULTS.stopPercent) {
  const limits = usage && Array.isArray(usage.limits) ? usage.limits : null;
  if (!limits || !limits.length) return { malformed: 'limits[] missing or empty' };

  const buckets = [];
  for (const limit of limits) {
    const percent = limit?.percent;
    if (typeof percent !== 'number' || !Number.isFinite(percent)) {
      return { malformed: `percent is not numeric for bucket ${bucketId(limit || {})}` };
    }
    const kind = limit.kind;
    let applicable = APPLICABLE_KINDS.has(kind);
    let modelScoped = null;
    if (kind === 'weekly_scoped') {
      modelScoped = modelMatches(limit.scope?.model?.display_name, model);
      // `is_active` deliberately does NOT gate this: it was true on a 97%
      // critical window for a model we were not running while eligible work
      // proceeded normally.
      applicable = modelScoped === true;
    }
    buckets.push({
      id: bucketId(limit),
      kind,
      label: labelFor(limit),
      percent,
      threshold: stopPercent,
      applicable,
      is_active: limit.is_active === true,
      severity: limit.severity ?? null,
      resets_at: limit.resets_at ?? null,
      model: limit.scope?.model?.display_name ?? null,
      model_match: modelScoped,
    });
  }

  // A scoped window at or over the bar with no declared model is genuinely
  // undecidable — it is either irrelevant or the exact reason to stop. Say so
  // rather than guessing in either direction.
  const undeclared = buckets.find(b => b.kind === 'weekly_scoped' && b.model_match === null && b.percent >= stopPercent);
  if (undeclared) {
    return { undecidableModel: `${undeclared.label} is at ${undeclared.percent}% and no model was declared; pass --model` };
  }

  const spend = usage.spend;
  if (spend && spend.enabled) {
    if (typeof spend.percent !== 'number' || !Number.isFinite(spend.percent)) {
      return { malformed: 'spend is enabled but spend.percent is not numeric' };
    }
    // Credits on means 100% weekly does not stop work — it starts spending
    // money against the monthly cap. So the cap is an applicable bucket.
    buckets.push({
      id: 'spend', kind: 'spend', label: 'Extra usage (credits)', percent: spend.percent,
      threshold: stopPercent, applicable: true, is_active: false,
      severity: spend.severity ?? null, resets_at: null, model: null, model_match: null,
    });
  }

  if (!buckets.some(b => b.applicable)) {
    return { malformed: 'no applicable bucket present in limits[]' };
  }
  return { buckets };
}

function creditsEnabled(usage) {
  return usage?.extra_usage?.is_enabled === true || usage?.spend?.enabled === true;
}

/**
 * Turn one reading into `ok` or `stop:<bucket>`, or an unknown when the reading
 * cannot support a decision. Pure — no clock, no I/O.
 */
function decide(usage, model, stopPercent = DEFAULTS.stopPercent) {
  const resolved = applicableBuckets(usage, model, stopPercent);
  if (resolved.malformed) {
    return { decision: 'unknown:malformed', state: 'unknown', reason: resolved.malformed, buckets: [] };
  }
  if (resolved.undecidableModel) {
    return { decision: 'unknown:model', state: 'unknown', reason: resolved.undecidableModel, buckets: [] };
  }
  const { buckets } = resolved;

  // Not overridable by --stop-percent: with credits enabled this is the exact
  // point at which allowance becomes money.
  const weeklyAll = buckets.find(b => b.kind === 'weekly_all');
  if (creditsEnabled(usage) && weeklyAll && weeklyAll.percent >= 100) {
    return {
      decision: 'stop:weekly_all', state: 'stop', buckets,
      reason: `weekly_all is at ${weeklyAll.percent}% with credits enabled — allowance is now spending money`,
    };
  }

  const tripped = buckets.filter(b => b.applicable && b.percent >= b.threshold)
    .sort((a, b) => b.percent - a.percent)[0];
  if (tripped) {
    return {
      decision: `stop:${tripped.id}`, state: 'stop', buckets,
      reason: `${tripped.label} is at ${tripped.percent}% (stop at ${tripped.threshold}%)`,
    };
  }
  return { decision: 'ok', state: 'ok', buckets, reason: 'every applicable bucket is below its stop threshold' };
}

/* -------------------------------------------------------------------- cache */

function loadCache(cachePath) {
  try { return JSON.parse(fs.readFileSync(cachePath, 'utf8')); }
  catch { return {}; }
}

function saveCache(cachePath, cache) {
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  const tmp = `${cachePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, cachePath);
}

// Publish a complete, nonempty directory atomically. Age is not ownership: an
// authorized native refresh can outlive the public caller's entire timeout.
// Unknown/malformed/legacy records stay closed; only an identified dead or
// reused owner is recoverable. No process is interrupted by lock recovery.
function claimRequestLock(cachePath) {
  const lockPath = `${cachePath}.lock`;
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  const startToken = processStartToken(process.pid);
  if (!startToken) return null;
  const id = randomUUID();
  const marker = `owner-${id}.json`;
  const contents = JSON.stringify({ pid: process.pid, process_start_token: startToken, host: os.hostname() });
  const candidate = `${lockPath}.${id}.tmp`;
  const lock = { lockPath, marker, contents };
  fs.mkdirSync(candidate, { mode: 0o700 });
  try {
    fs.writeFileSync(path.join(candidate, marker), contents, { flag: 'wx', mode: 0o600 });
    const publish = () => {
      try { fs.renameSync(candidate, lockPath); return true; }
      catch (error) {
        if (['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR'].includes(error.code)) return false;
        throw error;
      }
    };
    // rename can replace an empty directory left by an interrupted release,
    // but never a published (nonempty) owner's directory or a legacy PID file.
    if (publish()) return lock;
    try {
      const entries = fs.readdirSync(lockPath);
      if (entries.length !== 1 || !/^owner-[0-9a-f-]{36}\.json$/.test(entries[0])) return null;
      const old = { lockPath, marker: entries[0], contents: fs.readFileSync(path.join(lockPath, entries[0]), 'utf8') };
      const owner = JSON.parse(old.contents);
      if (!Number.isInteger(owner?.pid) || owner.pid <= 0 || owner.host !== os.hostname()
        || typeof owner.process_start_token !== 'string' || !Number.isFinite(Date.parse(owner.process_start_token))) return null;
      if (!['dead', 'reused'].includes(identifyProcess({ pid: owner.pid, process_start_token: owner.process_start_token }))) return null;
      // The unique marker is an atomic claim on this generation. Two stale
      // observers cannot both remove it; neither may remove a new owner's file.
      if (!releaseRequestLock(old)) return null;
    } catch { return null; }
    return publish() ? lock : null;
  } finally {
    fs.rmSync(candidate, { recursive: true, force: true });
  }
}

function ownsRequestLock(lock) {
  try { return fs.readFileSync(path.join(lock.lockPath, lock.marker), 'utf8') === lock.contents; }
  catch { return false; }
}

function releaseRequestLock(lock) {
  if (!ownsRequestLock(lock)) return false;
  try { fs.unlinkSync(path.join(lock.lockPath, lock.marker)); }
  catch { return false; }
  // A contender may already have published into the empty boundary. rmdir
  // refuses that nonempty replacement; never recursively remove this pathname.
  try { fs.rmdirSync(lock.lockPath); } catch { /* replaced or already removed */ }
  return true;
}

function recordHistory(cache, usage, nowMs) {
  const point = { at: nowMs, percents: {} };
  for (const limit of Array.isArray(usage?.limits) ? usage.limits : []) {
    if (typeof limit?.percent === 'number') point.percents[bucketId(limit)] = limit.percent;
  }
  if (typeof usage?.spend?.percent === 'number') point.percents.spend = usage.spend.percent;
  const history = Array.isArray(cache.history) ? cache.history : [];
  history.push(point);
  return history.slice(-20);
}

/** Observed percentage-points-per-hour for one bucket, from the cached history. */
function observedBurn(history, id, nowMs, windowMs = 2 * 3600000) {
  const points = (Array.isArray(history) ? history : [])
    .filter(p => p && nowMs - p.at <= windowMs && typeof p.percents?.[id] === 'number')
    .sort((a, b) => a.at - b.at);
  if (points.length < 2) return 0;
  const first = points[0];
  const last = points[points.length - 1];
  const hours = (last.at - first.at) / 3600000;
  if (hours <= 0) return 0;
  return Math.max(0, (last.percents[id] - first.percents[id]) / hours);
}

/**
 * R1-R4 from §4: keep working on the last good reading only while
 *   R1 the failure class is transient or throttled, never credential/malformed;
 *   R2 that reading is younger than the ride-through bar;
 *   R3 the last percentage projected forward over the gap, at the faster of the
 *      observed burn and a derived floor, still clears the threshold;
 *   R4 it never lifts a stop already in force for another reason.
 * R4 is evaluated first, because a cached stop must survive a failed refresh.
 */
function evaluateRideThrough({ cache, failureClass, nowMs, model, config }) {
  const reading = cache?.reading;
  const rules = { R1: null, R2: null, R3: null, R4: null };
  if (!reading || !reading.usage) {
    return { used: false, rules, failed_rule: 'R2', reason: 'no cached reading to ride through on' };
  }
  const ageMs = nowMs - reading.fetched_at;
  const cached = decide(reading.usage, model, config.stopPercent);

  rules.R4 = cached.state !== 'stop';
  if (!rules.R4) {
    return { used: false, rules, failed_rule: 'R4', reason: cached.reason, cachedDecision: cached, ageMs };
  }
  if (cached.state === 'unknown') {
    return { used: false, rules, failed_rule: 'R1', reason: `cached reading is itself ${cached.decision}`, cachedDecision: cached, ageMs };
  }

  rules.R1 = failureClass === 'transient' || failureClass === 'throttled';
  if (!rules.R1) {
    return { used: false, rules, failed_rule: 'R1', reason: `failure class ${failureClass} is never rideable`, cachedDecision: cached, ageMs };
  }

  rules.R2 = ageMs <= config.rideThroughMs;
  if (!rules.R2) {
    return {
      used: false, rules, failed_rule: 'R2', cachedDecision: cached, ageMs,
      reason: `last good reading is ${Math.round(ageMs / 1000)}s old, past the ${Math.round(config.rideThroughMs / 1000)}s bar`,
    };
  }

  const gapHours = ageMs / 3600000;
  const projections = [];
  for (const bucket of cached.buckets.filter(b => b.applicable)) {
    const burn = Math.max(observedBurn(cache.history, bucket.id, nowMs), config.burnFloorPerHour);
    const projected = bucket.percent + burn * gapHours;
    projections.push({ id: bucket.id, percent: bucket.percent, burn_per_hour: burn, projected: Number(projected.toFixed(2)), threshold: bucket.threshold });
  }
  const breached = projections.find(p => p.projected >= p.threshold);
  rules.R3 = !breached;
  if (breached) {
    return {
      used: false, rules, failed_rule: 'R3', cachedDecision: cached, ageMs, projections,
      reason: `${breached.id} projects to ${breached.projected}% over the gap, at or past ${breached.threshold}%`,
    };
  }
  return { used: true, rules, cachedDecision: cached, ageMs, projections, reason: 'rode through on the last good reading' };
}

/* -------------------------------------------------------------------- check */

function unknownFrom(failureClass, rideThrough, detail) {
  // A failed R2/R3 means the cached reading could not carry us; that is a
  // staleness answer, and it is more useful to the reader than repeating the
  // originating class. R1 and "no cache" report the originating class.
  const stale = rideThrough && (rideThrough.failed_rule === 'R2' || rideThrough.failed_rule === 'R3')
    && rideThrough.rules.R1 === true;
  const klass = stale ? 'stale' : failureClass;
  return {
    decision: `unknown:${klass}`, state: 'unknown',
    reason: rideThrough?.reason ? `${detail} — ${rideThrough.reason}` : detail,
  };
}

/**
 * The whole decision. Every dependency is injectable so the acceptance cases run
 * on fixtures without touching the keychain, the endpoint or the real cache.
 */
async function checkUsage(overrides = {}) {
  const config = settings(overrides);
  const now = overrides.now || (() => Date.now());
  const deps = overrides.deps || {};
  const doFetchUsage = deps.fetchUsage || fetchUsage;
  const doRefresh = deps.forceCredentialRefresh || forceCredentialRefresh;
  const cachePath = config.cachePath;
  const allowed = deps.sourceEnabled || sourceEnabled;

  let nowMs = now();
  const currentLease = () => {
    const lease = claudeCredentialSourceLease(readCredentialSources(deps));
    nowMs = now(); // The bounded native-store read can cross an expiry.
    return lease;
  };
  let cache = loadCache(cachePath);
  const base = {
    model: config.model || null,
    cache_path: cachePath,
    requested: false,
    stop_percent: config.stopPercent,
  };

  const serveCached = (why) => {
    const reading = cache.reading;
    const freshLease = currentLease();
    if (!allowed() || !freshLease || freshLease.expires_at <= nowMs || !sameClaudeSourceLease(reading?.source_lease,freshLease))
      return {...base,decision:'unknown:credential',state:'unknown',reason:'native credential source changed; cached usage withheld'};
    const ageMs = nowMs - reading.fetched_at;
    const result = decide(reading.usage, config.model, config.stopPercent);
    return {
      ...base, ...result,
      reason: `${result.reason} (${why}; reading is ${Math.round(ageMs / 1000)}s old)`,
      reading: { fetched_at: reading.fetched_at, age_ms: ageMs, source: reading.source, fresh: false },
      credits_enabled: creditsEnabled(reading.usage),
      usage: reading.usage,
    };
  };

  // Every "we cannot read right now" path resolves the same way, so the R1-R4
  // rules cannot drift between the throttled, floored and failed cases.
  const failureOutcome = (failureClass, detail, extra = {}) => {
    if (cache.auth?.valid === false) failureClass = 'credential';
    const ride = evaluateRideThrough({ cache, failureClass, nowMs, model: config.model, config });
    const payload = { ride_through: ride, ...extra };
    if (ride.used) return { ...serveCached(detail), ...payload };
    if (ride.failed_rule === 'R4') {
      return { ...base, ...ride.cachedDecision, ...payload, reason: `${ride.cachedDecision.reason} (held through: ${detail})` };
    }
    return { ...base, ...unknownFrom(failureClass, ride, detail), ...payload };
  };

  const heldOutcome = () => {
    const lease = currentLease();
    if (!allowed() || !lease || lease.expires_at <= nowMs || cache.reading && !sameClaudeSourceLease(cache.reading.source_lease,lease))
      return {...base,decision:'unknown:credential',state:'unknown',reason:'native credential source is not qualified for cached usage'};
    // Authentication/malformed failures must survive later rate-floor/lock reads.
    const failed = cache.last_failure
      && (!cache.reading || cache.last_failure.at >= cache.reading.fetched_at);
    if (failed && ['credential', 'malformed'].includes(cache.last_failure.class)) {
      return failureOutcome(cache.last_failure.class, cache.last_failure.detail);
    }
    if (cache.reading) return failureOutcome('transient', 'another collector is mid-request');
    return failureOutcome('transient', 'another collector holds the request lock and no cached reading exists');
  };

  // Hold the lock through credential checks, any authorized refresh, and the final
  // cache write. Re-read AFTER acquiring it: another process may have completed
  // between our initial read and acquisition. Never act on that old floor/backoff.
  const lock = (deps.claimRequestLock || claimRequestLock)(cachePath);
  if (!lock) return heldOutcome();
  const lostLock = new Error('request lock ownership changed');
  const requireOwnership = () => { if (!ownsRequestLock(lock)) throw lostLock; };
  const saveOwnedCache = () => { requireOwnership(); saveCache(cachePath, cache); };
  try {
    requireOwnership();
    cache = loadCache(cachePath);
    nowMs = now();
    if (!allowed()) {
      delete cache.reading; cache.history=[];
      cache.auth={valid:false,checked_at:nowMs,expires_at:cache.auth?.expires_at||null};
      cache.last_failure={at:nowMs,class:'credential',detail:'native usage collection disabled'};
      saveOwnedCache();
      return {...base,decision:'unknown:credential',state:'unknown',reason:'native usage collection disabled'};
    }
    let sources = readCredentialSources(deps);
    nowMs = now();
    let credential = pickFreshestCredential(sources);
    let lease = claudeCredentialSourceLease(sources);
    const matchesCredential = () => !!lease && lease.source===credential?.source && lease.expires_at===credential?.expiresAt
      && typeof credential?.oauth?.accessToken==='string' && credential.oauth.accessToken.length>0 && credential.oauth.accessToken.length<=65536;
    const sourceLost = detail => {
      delete cache.reading; cache.history=[];
      cache.auth={valid:false,checked_at:nowMs,expires_at:credential?.expiresAt||null};
      cache.last_failure={at:nowMs,class:'credential',detail}; saveOwnedCache();
      return {...base,decision:'unknown:credential',state:'unknown',reason:detail};
    };
    if (!allowed()) return sourceLost('native usage collection disabled');
    if (cache.reading && !sameClaudeSourceLease(cache.reading.source_lease,lease)) {
      delete cache.reading; cache.history=[];
      cache.auth={valid:false,checked_at:nowMs,expires_at:credential?.expiresAt||null};
      cache.last_failure={at:nowMs,class:'credential',detail:'native credential source changed; cached usage withheld'};
      saveOwnedCache();
    }
    let refreshed = null;
    const doubt = credentialDoubt(credential, nowMs);
    const invalidate = (detail) => {
      cache.auth = { valid: false, checked_at: nowMs, expires_at: credential?.expiresAt || null };
      cache.last_failure = { at: nowMs, class: 'credential', detail };
      saveOwnedCache();
    };
    // Check even inside the request floor: deleting/expiring sign-in invalidates
    // the publicly displayed reading without spending another endpoint request.
    if (doubt) {
      invalidate(doubt);
      if (!credential || !config.allowRefresh) return failureOutcome('credential', doubt);
    }

    if (typeof cache.throttled_until === 'number' && cache.throttled_until > nowMs) {
      const waitMs = cache.throttled_until - nowMs;
      const klass = cache.auth?.valid === false ? 'credential' : 'throttled';
      return failureOutcome(klass,
        `rate-limited; Retry-After has ${Math.round(waitMs / 1000)}s left, no request issued`,
        { throttled_until: cache.throttled_until });
    }
    const sinceRequest = typeof cache.last_request_at === 'number' ? nowMs - cache.last_request_at : Infinity;
    if (sinceRequest < config.minIntervalMs) {
      const why = `under the ${Math.round(config.minIntervalMs / 1000)}s request floor`;
      const failed = cache.last_failure
        && (!cache.reading || cache.last_failure.at >= cache.reading.fetched_at);
      if (failed) return failureOutcome(cache.last_failure.class, `${cache.last_failure.detail} (${why}, no new request)`);
      if (cache.reading) return serveCached(`cached, ${why}`);
      return failureOutcome('transient', `${why}, no reading yet`);
    }

    if (doubt && config.allowRefresh) {
      refreshed = doRefresh(config);
      if (refreshed.ok) {
        sources = readCredentialSources(deps);
        credential = pickFreshestCredential(sources) || credential;
        lease = claudeCredentialSourceLease(sources);
      }
    }

    lease = claudeCredentialSourceLease(sources);
    if (!allowed() || !matchesCredential() || !sameClaudeSourceLease(lease,currentLease()) || credentialDoubt(credential,nowMs))
      return sourceLost('native credential source changed before usage request');
    let usage = null;
    let failure = null;
    cache.last_request_at = now();
    saveOwnedCache();
    try {
      usage = await doFetchUsage(credential.oauth.accessToken, { ...config, credential });
    } catch (error) {
      requireOwnership();
      failure = error;
      if (!allowed() || !sameClaudeSourceLease(lease,currentLease()) || credentialDoubt(credential,nowMs))
        return sourceLost('native credential source changed during failed usage request');
      // Preserve the maintainer CLI's one authorized refresh + re-read. Public
      // app invocations always disable this with both --no-refresh and env.
      if (error.usageClass === 'credential' && config.allowRefresh && !refreshed) {
        invalidate(error.message);
        refreshed = doRefresh(config);
        if (refreshed.ok) {
          const retrySources = readCredentialSources(deps);
          const retry = pickFreshestCredential(retrySources);
          if (retry) {
            if (!allowed() || !sameClaudeSourceLease(claudeCredentialSourceLease(retrySources),currentLease()) || credentialDoubt(retry,nowMs))
              return sourceLost('native credential source changed before retry');
            credential=retry; sources=retrySources; lease=claudeCredentialSourceLease(retrySources);
            if (!matchesCredential()) return sourceLost('native retry credential is malformed');
            try {
              cache.last_request_at = now();
              saveOwnedCache();
              usage = await doFetchUsage(retry.oauth.accessToken, { ...config, credential: retry });
              failure = null;
            } catch (again) { failure = again; }
          }
        }
      }
    }

    requireOwnership();
    nowMs = now();
    if (!allowed() || !matchesCredential() || !sameClaudeSourceLease(lease,currentLease()))
      return sourceLost('native credential source changed during usage request');
    if (usage && credentialDoubt(credential,nowMs)) return sourceLost('native credential expired during usage request');
    if (cache.reading && !sameClaudeSourceLease(cache.reading.source_lease,lease)) { delete cache.reading; cache.history=[]; }
    const result = usage ? decide(usage, config.model, config.stopPercent) : null;
    if (result?.decision === 'unknown:malformed') {
      failure = { usageClass: 'malformed', message: result.reason };
      usage = null;
    }
    if (usage) {
      cache.auth = { valid: !credentialDoubt(credential, nowMs), checked_at: nowMs, expires_at: credential.expiresAt || null,source_lease:lease };
      cache.reading = { fetched_at: nowMs, source: credential.source,source_lease:lease, usage };
      cache.history = recordHistory(cache, usage, nowMs);
      delete cache.throttled_until;
      delete cache.last_failure;
      saveOwnedCache();
      return {
        ...base, ...result, requested: true,
        reading: {
          fetched_at: nowMs, age_ms: 0, source: credential.source, fresh: true,
          credential_expires_at: credential.expiresAt || null,
          credential_expires_iso: credential.expiresAt ? new Date(credential.expiresAt).toISOString() : null,
          refreshed: refreshed ? refreshed.ok : false,
        },
        credits_enabled: creditsEnabled(usage), usage,
      };
    }

    const failureClass = failure?.usageClass || 'transient';
    if (failureClass === 'credential') cache.auth = { valid: false, checked_at: nowMs, expires_at: credential.expiresAt || null };
    if (failureClass === 'throttled') {
      const waitMs = parseRetryAfterMs(failure.retryAfter, nowMs);
      if (waitMs !== null) cache.throttled_until = Math.max(cache.throttled_until || 0, nowMs + waitMs);
    }
    cache.last_failure = {
      at: nowMs, class: failureClass,
      detail: String(failure?.message || 'unknown failure').slice(0, 300),
    };
    saveOwnedCache();
    return failureOutcome(failureClass, String(failure?.message || 'usage read failed'), {
      requested: true,
      throttled_until: cache.throttled_until ?? null,
      credential_refresh_attempted: refreshed ? refreshed.ok : null,
    });
  } catch (error) {
    if (error !== lostLock) throw error;
    // A superseded request must not clear a replacement's floor/backoff/auth
    // state, or report its own late success as the current shared reading.
    cache = loadCache(cachePath);
    nowMs = now();
    return heldOutcome();
  } finally {
    releaseRequestLock(lock);
  }
}

function exitCodeFor(state) {
  return EXIT[state] ?? EXIT.unknown;
}

/* ------------------------------------------------------------------- render */

function formatReset(iso) {
  if (!iso) return '';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const hours = (at.getTime() - Date.now()) / 3600000;
  const when = hours < 48
    ? `${hours < 1 ? `${Math.max(0, Math.round(hours * 60))}m` : `${hours.toFixed(1)}h`}`
    : `${(hours / 24).toFixed(1)}d`;
  return `resets in ${when} (${at.toLocaleString()})`;
}

function bar(percent, width = 24) {
  const filled = Math.max(0, Math.min(width, Math.round((percent / 100) * width)));
  return `[${'█'.repeat(filled)}${'·'.repeat(width - filled)}]`;
}

function render(result) {
  const lines = [];
  const buckets = result.buckets || [];
  if (!buckets.length) {
    lines.push(`  ${result.reason}`);
  } else {
    const width = Math.max(...buckets.map(b => b.label.length));
    for (const b of buckets) {
      // The marker tracks APPLICABILITY, not `is_active`: an exhausted window
      // for a model we are not running must not read as the governing one.
      const marker = b.applicable ? '←' : ' ';
      const note = b.kind === 'weekly_scoped' && !b.applicable ? '  not applicable to this model' : '';
      lines.push(`  ${b.label.padEnd(width)}  ${bar(b.percent)} ${String(b.percent).padStart(3)}%  ${marker}  ${formatReset(b.resets_at)}${note}`);
    }
  }
  return lines.join('\n');
}

/* ---------------------------------------------------------------------- cli */

function parseArgs(argv = process.argv.slice(2)) {
  const args = { json: false, check: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') args.json = true;
    else if (arg === '--check') args.check = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--no-refresh') args.allowRefresh = false;
    else if (arg === '--model') args.model = argv[++i];
    else if (arg.startsWith('--model=')) args.model = arg.slice(8);
    else if (arg === '--cache') args.cachePath = argv[++i];
    else if (arg.startsWith('--cache=')) args.cachePath = arg.slice(8);
    else if (arg === '--timeout-ms') args.timeoutMs = Number(argv[++i]);
    else if (arg === '--stop-percent') args.stopPercent = Number(argv[++i]);
    else {
      process.stderr.write(`unknown argument: ${arg}\n`);
      process.exit(EXIT.args);
    }
  }
  return args;
}

const HELP = `usage: node scripts/claude_usage.js [--check] [--json] [--model <id>] [options]

  (no mode)   human-readable table of the governing buckets
  --check     typed decision as JSON; exit 0 ok, 10 stop:<bucket>, 20 unknown:<class>
  --json      with --check, same thing; alone, the raw endpoint response

options:
  --model <id>          model actually in use; required to judge weekly_scoped buckets
  --cache <path>        shared reading (default ~/.orchestra/maintenance/claude-usage.json)
  --timeout-ms <n>      request timeout (default 10000)
  --stop-percent <n>    stop threshold (default 95)
  --no-refresh          never spend a minimal \`claude\` turn to refresh an expired token

Reads the cached reading when it is under the 60s floor, honours Retry-After in
full, and rides through a transient or throttled failure on the last good
reading under the R1-R4 rules in docs/MAINTENANCE.md.
`;

async function main() {
  const args = parseArgs();
  if (args.help) { process.stdout.write(HELP); return; }

  const overrides = {};
  for (const key of ['model', 'cachePath', 'timeoutMs', 'stopPercent', 'allowRefresh']) {
    if (args[key] !== undefined) overrides[key] = args[key];
  }
  const result = await checkUsage(overrides);

  if (args.check) {
    const { usage, ...decision } = result;
    process.stdout.write(`${JSON.stringify(decision, null, 2)}\n`);
    process.exitCode = exitCodeFor(result.state);
    return;
  }
  if (args.json) {
    if (!result.usage) {
      process.stderr.write(`claude_usage: ${result.decision} — ${result.reason}\n`);
      process.exitCode = exitCodeFor(result.state);
      return;
    }
    process.stdout.write(`${JSON.stringify(result.usage, null, 2)}\n`);
    return;
  }

  const reading = result.reading;
  const age = reading ? `${Math.round(reading.age_ms / 1000)}s old` : 'no reading';
  process.stdout.write(`\nClaude usage — ${result.decision}`
    + (reading ? ` (source: ${reading.source}, ${age})` : '')
    + `${result.credits_enabled ? ', credits enabled' : ''}\n\n`);
  process.stdout.write(`${render(result)}\n\n  ${result.reason}\n\n`);
  process.exitCode = exitCodeFor(result.state);
}

// Guarded so the decision helpers can be required by a test without this script
// reaching for a credential store or the live endpoint.
if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`claude_usage: ${err.message}\n`);
    process.exit(EXIT.unknown);
  });
}

module.exports = {
  USAGE_URL, DEFAULTS, EXIT,
  credentialDoubt, classifyStatus, parseRetryAfterMs,
  readFileStore, readKeychainStore, readCredentialSources, pickFreshestCredential,
  forceCredentialRefresh, fetchUsage,
  modelFamily, modelMatches, applicableBuckets, decide,
  loadCache, saveCache, claimRequestLock, releaseRequestLock, observedBurn,
  evaluateRideThrough, checkUsage, exitCodeFor, render, parseArgs, settings,
};
