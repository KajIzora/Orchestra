'use strict';

// Money stated by the native shared usage reply. The account reader qualifies
// the exact cache snapshot first; no second file read can race that generation.
const { createHash } = require('node:crypto');
const { types } = require('node:util');
const { createClaudeAccountLimitsReader, sameClaudeSourceLease } = require('./claude_account_limits');

const plain = value => value && typeof value === 'object' && !types.isProxy(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const data = (value, key) => plain(value) ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
function moneyTuple(value) {
  if (!plain(value) || Reflect.ownKeys(value).length !== 3
    || !['amount_minor', 'currency', 'exponent'].every(key => Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) || {}, 'value'))) return null;
  const amount = data(value, 'amount_minor'), currency = data(value, 'currency'), exponent = data(value, 'exponent');
  return Number.isSafeInteger(amount) && amount >= 0 && typeof currency === 'string' && /^[A-Z]{3}$/.test(currency)
    && Number.isSafeInteger(exponent) && exponent >= 0 && exponent <= 4
    ? { amount_minor: amount, currency, exponent } : null;
}

// Only this explicit money source can state a limit. The agreeing spent tuple
// binds its units/source to extra_usage; monthly_limit and credit caps cannot.
// The returned closed source is also the financial recording's privacy projection.
function claudeExtraUsageLimitSource(usage) {
  const extra = data(usage, 'extra_usage'), spend = data(usage, 'spend');
  const used = moneyTuple(data(spend, 'used')), limit = moneyTuple(data(spend, 'limit'));
  if (data(extra, 'is_enabled') !== true || data(spend, 'enabled') !== true || !used || !limit
    || used.amount_minor !== data(extra, 'used_credits') || used.currency !== data(extra, 'currency')
    || used.exponent !== data(extra, 'decimal_places') || limit.currency !== used.currency || limit.exponent !== used.exponent) return null;
  return { enabled: true, used, limit };
}

function claudeExtraUsageFromCache(cache, nowMs, lease) {
  const at = cache?.reading?.fetched_at;
  if (!Number.isFinite(nowMs) || !Number.isFinite(at) || at <= 0 || at > nowMs || nowMs-at >= 750000
    || cache?.auth?.valid !== true || !Number.isFinite(cache.auth.expires_at) || cache.auth.expires_at <= nowMs
    || !sameClaudeSourceLease(cache?.reading?.source_lease, lease)
    || !sameClaudeSourceLease(cache?.auth?.source_lease, lease) || lease.expires_at <= nowMs) return null;
  const failure = cache.last_failure;
  if (failure && failure.at >= at && !['transient','throttled'].includes(failure.class)) return null;
  const extra = cache.reading.usage?.extra_usage;
  if (!extra || extra.is_enabled !== true || !Number.isSafeInteger(extra.used_credits) || extra.used_credits < 0
    || !Number.isSafeInteger(extra.decimal_places) || extra.decimal_places < 0 || extra.decimal_places > 4
    || typeof extra.currency !== 'string' || !/^[A-Z]{3}$/.test(extra.currency)) return null;
  const limitSource = claudeExtraUsageLimitSource(cache.reading.usage);
  return { used_minor: extra.used_credits, decimal_places: extra.decimal_places, currency: extra.currency,
    ...(limitSource ? { limit_minor: limitSource.limit.amount_minor } : {}),
    source:'claude-usage-cache', observed_at:new Date(at).toISOString(),
    expires_at:new Date(Math.min(at+750000, cache.auth.expires_at, lease.expires_at)).toISOString(),
    quota_scope:'current-local-native-sign-in', execution_account_verified:false,
    generation_sha256:createHash('sha256').update(JSON.stringify(cache.reading)).digest('hex') };
}

function createClaudeExtraUsageReader(options = {}) {
  return createClaudeAccountLimitsReader({ ...options, mapSnapshot(cache, nowMs, lease, limits, context) {
    const extra = claudeExtraUsageFromCache(cache, nowMs, lease);
    const usage = extra ? { ...limits, extra_usage:extra } : limits;
    const observer = context.recordingObserver || options.recordingObserver;
    if (typeof observer === 'function') {
      try { observer('claude_account_snapshot', {
        input:{ reading:cache.reading, extra_usage:cache.reading.usage?.extra_usage || null, fetched_at:cache.reading.fetched_at,
          auth_valid:cache.auth.valid, auth_expires_at:cache.auth.expires_at,
          source_lease:{ version:lease.version, epoch:lease.epoch, source:lease.source, expires_at:lease.expires_at },
          generation_sha256:createHash('sha256').update(JSON.stringify(cache.reading)).digest('hex'), now_ms:nowMs },
        output:usage,
      }); } catch (_) { /* recording cannot affect serving */ }
    }
    return usage;
  } });
}

module.exports = { claudeExtraUsageFromCache, claudeExtraUsageLimitSource, createClaudeExtraUsageReader };
