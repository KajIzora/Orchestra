'use strict';

// ChatGPT account plan and price (ChatGPT.app 26.1016.62342, 2026-10-24): the "Your plan" row of the app's Settings ->
// Usage & billing page — the plan name over its monthly price ("ChatGPT Pro 200" / "$200 / month") — rebuilt from the
// same entries of the app's own Chromium HTTP cache that the page renders from (~/Library/Caches/Codex/Default/Cache/
// Cache_Data; simple-cache framing and file-name rule of lib/chatgpt_server_conversation_cache.js). Owner decisions
// 2026-10-24: account-scoped values on that page are in scope for codex-desktop-cloud and chatgpt-work-cloud, and their
// financial amounts (plan and price) also for chatgpt-work (Work local). Owner decision 2026-10-25 ("Serve it on Chat
// too"): the plan row also for chatgpt-chat — the plan is the account's ChatGPT subscription, which Chat runs on; the
// page's "Chat conversations are not included" concerns the plan LIMITS, which stay unserved on Chat.
//
// HOW THE PAGE BUILDS THE ROW (the app's own bundle, read 2026-10-24, nothing executed: webview/assets/page-*.js ac, sc;
// app-initial-*.js COo, MKo, ZKo, fG; .vite/build/main-*.js readAccounts):
//   plan   the current account's plan_type from its account list: the main process's readAccounts fetches
//          GET backend-api/wham/accounts/check and the page takes accounts[id === account_ordering[0]].plan_type.
//   name   that plan's settings.usage.plan.* message (public/financial_usage.js CHATGPT_PLAN_LABELS: free, go, plus and
//          the numbered Pro tiers prolite "Pro 100", pro "Pro 200", promax "Pro 500" — fixed SKU names, not prices);
//          any other plan has no plan row at all.
//   price  "{price} / month" (settings.usage.plan.monthlyPrice): currency_config[<plan>].month.amount of the checkout
//          pricing config (GET backend-api/checkout_pricing_config/configs/<code>), formatted as a currency with
//          currency_config.minor_unit_exponent digits. With an active paid subscription (accounts/check/v4-2023-04-27
//          accounts[<id>].entitlement.has_active_subscription and .billing_currency, last_active_subscription not a
//          chatgpt_no_payment_trial purchase) the page fetches configs/<billing currency> and configs/<user country>
//          together (one Promise.all), takes the amounts from the country's config when both state the same currency
//          (symbol_code), else from the currency's, and shows them in the billing currency.
//
// WHAT IS SERVED (usage.financial; the shape is validated by public/financial_usage.js for this source): one amount —
// kind 'price', native_kind 'plan-monthly-price', label = the plan name, native_field 'currency_config.<plan>.month.amount',
// value_minor / decimal_places / currency — with quota_scope 'account', the account binding, SHA-256 of the catalog-host
// form of the page's account (account_id_sha256), SHA-256 over the four entries' own SHA-256s, in the order accounts,
// account check, currency config, country config (generation_sha256), and observed_at = the OLDEST of their HTTP Dates
// (normally the price list: the page fetches it when it first renders in an app run). "/ month" is the price's own
// period; the subscription's billing period, renewal and seats are not on that page and are not served.
//
// FAIL CLOSED. The user's country is in no cache entry, so the country config is recognised by the render that fetched
// it: configs/<the country the currency config names> must carry a Date within SAME_RENDER_MS of configs/<billing
// currency>, and both must state the billing currency and the same amount and digits for the plan. Anything else serves
// nothing: no active paid subscription or a no-payment trial (the page then prices from the user's country alone), a
// plan without a plan row, a missing, malformed, foreign-keyed, non-200, oversized, future-dated or clock-mismatched
// entry, account state older than ACCOUNT_MAX_AGE_MS or a price list older than PRICE_MAX_AGE_MS, or account replies
// that disagree on the account, user or plan.
//
// ACCOUNT BINDING. The page's account (account_ordering[0]) and its user (account_user_id '<user>__<account>', stated
// identically by both account replies) must own the task's conversation or thread:
//   chatgpt-work-cloud   the watch's catalog account_id_sha256 equals SHA-256('chatgpt:<account>:<user>');
//   chatgpt-chat         the same check (binding 'conversation-catalog-account-user'): the Chat conversation's own
//                        catalog row (host 'chatgpt:<account>:<user>', adopted at link as the watch's account_id_sha256 —
//                        the account binding Chat's native schedules carry) names that account AND that user; a Chat
//                        binding with no catalog account yet is refused (account_binding_missing);
//   codex-desktop-cloud  the app's per-account Cloud-thread map lists the thread under exactly that account
//                        (shared with the account usage reader: lib/chatgpt_account_usage_cache.js bindAccountUsage);
//   chatgpt-work         the Work rollout's own session_meta (its first line; the file under ~/.codex/sessions,
//                        originator codex_work_desktop, id = the rollout's thread, not a sub-agent) names that account
//                        as creator_account_id and that user as creator_user_id (createWorkRolloutCreatorReader, shared
//                        with the Work-local extra-usage state: lib/chatgpt_account_extra_usage.js).
//   codex-desktop, codex (G19, eight-surface finish lane 2026-10-26: the local Codex routes, ChatGPT.app in Codex mode and
//                        the Codex CLI) the same rollout-creator binding: a local watch with production's own attributed
//                        surface (desktop / cli) whose own root rollout's session_meta has that surface's originator
//                        (lib/codex_tracker.js normalizeCodexSurface) and names the page's account and user as creator. Their
//                        own rollouts state the plan type and the creator but no price (and null spend-control fields); on
//                        this Mac every Codex Desktop (cores 0.162.0-alpha.17.2 to 0.163.0-alpha.11.2) and codex-tui 0.162.1
//                        rollout states a creator equal to the app's page account and user (finish-line receipt
//                        ui-h30-codex-money). The plan is the account's subscription, which Codex runs on (the page's plan
//                        limits are "Shared across Codex, Work, ..."). A worker rollout: refused.
// Every other platform is refused. The ids never leave this module.
//
// Robustness: bounded entry, body and header-line sizes; the simple-cache framing and CRCs are checked by
// parseSimpleCacheEntry; strict field validation; synchronous reads memoized per file and redone only after the file
// changed, at most once per memo interval, because the stats seam calls forWatch on every feed build.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { parseSimpleCacheEntry } = require('./chatgpt_server_conversation_cache');
const { accountHostSha256, accountUsagePlatform, bindAccountUsage, cloudThreadAccounts, BINDING_WORK_CLOUD, BINDING_CODEX_CLOUD,
  MAX_STATE_BYTES } = require('./chatgpt_account_usage_cache');
const { isChatGptServerTracking, SURFACE_CHAT } = require('./chatgpt_server_conversation_watch');
const { isChatGptWorkWatch } = require('./watch_attribution');
const { assertAllowedCodexTranscriptPath, rolloutThreadId, normalizeCodexSurface } = require('./codex_tracker');
const { CHATGPT_PLAN_LABELS } = require('../public/financial_usage');

const SOURCE = 'chatgpt-account-plan-cache';
const QUOTA_SCOPE = 'account';
const BINDING_WORK_LOCAL = 'rollout-creator-account-user';
const WORK_ORIGINATOR = 'codex_work_desktop';
// The rollout-creator binding is the same for every local rollout route; Work local named it first.
const BINDING_ROLLOUT_CREATOR = BINDING_WORK_LOCAL;
// The local rollout routes and the originator each one's own root rollout must state (Work: its own originator; Codex
// Desktop and CLI: the surface production attributes the originator to, lib/codex_tracker.js normalizeCodexSurface).
const ROLLOUT_ROUTES = Object.freeze({
  'chatgpt-work': Object.freeze({ originatorOk: p => p.originator === WORK_ORIGINATOR }),
  'codex-desktop': Object.freeze({ originatorOk: p => typeof p.originator === 'string' && normalizeCodexSurface(p.originator, p.source) === 'desktop' }),
  codex: Object.freeze({ originatorOk: p => typeof p.originator === 'string' && normalizeCodexSurface(p.originator, p.source) === 'cli' }),
});
const ROLLOUT_PLATFORMS = Object.freeze(Object.keys(ROLLOUT_ROUTES));
// Chat and Work cloud bind the same way: the conversation's own catalog row names the account and the user.
const BINDING_CONVERSATION_CATALOG = BINDING_WORK_CLOUD;
const BINDINGS = Object.freeze([BINDING_WORK_CLOUD, BINDING_CODEX_CLOUD, BINDING_WORK_LOCAL]);
const PLAN_PLATFORMS = Object.freeze(['codex-desktop-cloud', 'chatgpt-work-cloud', 'chatgpt-work', 'chatgpt-chat', 'codex-desktop', 'codex']);
const ACCOUNTS_URL = 'https://chatgpt.com/backend-api/wham/accounts/check';
const ACCOUNT_CHECK_URL = 'https://chatgpt.com/backend-api/accounts/check/v4-2023-04-27';
const PRICING_URL = 'https://chatgpt.com/backend-api/checkout_pricing_config/configs/';
const cacheKey = url => `1/0/_dk_https://chatgpt.com https://chatgpt.com ${url}`;
const THREADS_ATOM = 'cloud-thread-prototype-threads-by-account-v1';
const NO_PAYMENT_TRIAL = 'chatgpt_no_payment_trial';

const DEFAULT_CACHE_DIR = () => path.join(os.homedir(), 'Library', 'Caches', 'Codex', 'Default', 'Cache', 'Cache_Data');
const DEFAULT_STATE_PATH = () => path.join(os.homedir(), '.codex', '.codex-global-state.json');
const MAX_ENTRY_BYTES = 256 * 1024;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_ACCOUNTS = 64;
// session_meta carries base_instructions (~23 KB measured on 26.1016 Work rollouts); its line must end within this.
const MAX_HEADER_LINE_BYTES = 256 * 1024;
const ACCOUNT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// Under a week, so the board's weekday-and-time "observed" stamp is unambiguous.
const PRICE_MAX_AGE_MS = 6 * 24 * 60 * 60 * 1000;
const FUTURE_SKEW_MS = 60 * 1000;
// The entry's file time (local clock, written as the response arrives) and its Date header (server clock, 1 s).
const CLOCK_SKEW_MS = 5 * 60 * 1000;
// The page's two pricing requests leave in one Promise.all; their server Dates (1 s resolution) land together.
const SAME_RENDER_MS = 5000;
const MEMO_MS = 2000;
const STATE_MEMO_MS = 5000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USER_ID = /^user-[A-Za-z0-9]{1,64}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const PLAN = /^[a-z][a-z0-9_]{0,63}$/;
const CURRENCY = /^[A-Z]{3}$/;
const COUNTRY = /^[A-Z]{2}$/;

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const fail = error => ({ ok: false, error });
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const iso = ms => new Date(ms).toISOString();
const upper = value => (typeof value === 'string' ? value.trim().toUpperCase() : '');

/** The cache file name of one entry key (lib/chatgpt_server_conversation_cache.js rule). */
function cacheFileForKey(key) {
  const digest = crypto.createHash('sha1').update(key).digest();
  return `${digest.readBigUInt64LE(0).toString(16).padStart(16, '0')}_0`;
}

/** The pricing config entry key for one path code (a currency or a country, as the page passes it). */
const pricingKey = code => cacheKey(`${PRICING_URL}${code}`);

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

/** One entry decoded (pure but for the buffer): `{ ok, error, entry: { date_ms, sha, json } }`. */
function decodeEntry(buffer, key, { mtimeMs = 0 } = {}) {
  if (!Buffer.isBuffer(buffer)) return fail('plan_entry_malformed');
  if (buffer.length > MAX_ENTRY_BYTES) return fail('plan_entry_oversized');
  const entry = parseSimpleCacheEntry(buffer, key);
  if (!entry.ok) return fail(entry.error === 'conversation_cache_foreign' ? 'plan_entry_foreign_key' : 'plan_entry_malformed');
  if (entry.status !== 200) return fail('plan_entry_not_ok');
  if (!(entry.date_ms > 0)) return fail('plan_entry_date_missing');
  if (Number.isFinite(mtimeMs) && mtimeMs > 0 && Math.abs(mtimeMs - entry.date_ms) > CLOCK_SKEW_MS) return fail('plan_entry_clock_mismatch');
  let json;
  try { json = JSON.parse(decodeBody(entry).toString('utf8')); } catch { return fail('plan_entry_malformed'); }
  if (!object(json)) return fail('plan_entry_malformed');
  return { ok: true, error: '', entry: { date_ms: entry.date_ms, sha: sha256(buffer), json } };
}

/** The user id an account_user_id states for `accountId` ('<user>__<account>'), or ''. */
function accountUser(accountUserId, accountId) {
  const suffix = `__${accountId}`;
  if (typeof accountUserId !== 'string' || !accountUserId.endsWith(suffix)) return '';
  const user = accountUserId.slice(0, -suffix.length);
  return USER_ID.test(user) ? user : '';
}

/**
 * The page's account from the wham/accounts/check reply (pure): `{ ok, error, account: { account_id, user_id,
 * plan_type } }` — the account the page shows is account_ordering[0].
 */
function pageAccountFacts(json) {
  if (!object(json) || !Array.isArray(json.accounts) || json.accounts.length > MAX_ACCOUNTS || !Array.isArray(json.account_ordering)) {
    return fail('plan_accounts_malformed');
  }
  const current = json.account_ordering[0];
  if (typeof current !== 'string' || !UUID.test(current)) return fail('plan_account_missing');
  const listed = json.accounts.filter(account => object(account) && account.id === current);
  if (listed.length !== 1) return fail(listed.length ? 'plan_accounts_malformed' : 'plan_account_missing');
  const user = accountUser(listed[0].account_user_id, current);
  if (!user) return fail('plan_account_user_missing');
  const plan = listed[0].plan_type;
  if (typeof plan !== 'string' || !PLAN.test(plan)) return fail('plan_type_missing');
  return { ok: true, error: '', account: { account_id: current, user_id: user, plan_type: plan } };
}

/**
 * The subscription facts the page prices from, from the accounts/check v4 reply for the same account and user (pure):
 * `{ ok, error, subscription: { paid, billing_currency } }`. paid = an active subscription that is not a no-payment
 * trial (the page's own condition for pricing in the billing currency).
 */
function subscriptionFacts(json, account) {
  if (!object(json) || !object(json.accounts) || Object.keys(json.accounts).length > MAX_ACCOUNTS) return fail('plan_account_check_malformed');
  const row = Object.hasOwn(json.accounts, account.account_id) ? json.accounts[account.account_id] : null;
  if (!object(row) || !object(row.account) || !object(row.entitlement)) return fail('plan_account_check_missing');
  if (row.account.account_id !== account.account_id || accountUser(row.account.account_user_id, account.account_id) !== account.user_id) {
    return fail('plan_account_check_foreign');
  }
  if (row.account.plan_type !== account.plan_type) return fail('plan_type_disagrees');
  const entitlement = row.entitlement;
  if (typeof entitlement.has_active_subscription !== 'boolean') return fail('plan_account_check_malformed');
  const last = row.last_active_subscription;
  if (last !== undefined && last !== null && !object(last)) return fail('plan_account_check_malformed');
  const origin = object(last) ? last.purchase_origin_platform : null;
  if (origin !== undefined && origin !== null && typeof origin !== 'string') return fail('plan_account_check_malformed');
  const currency = entitlement.billing_currency;
  if (currency !== undefined && currency !== null && typeof currency !== 'string') return fail('plan_account_check_malformed');
  const paid = entitlement.has_active_subscription === true && origin !== NO_PAYMENT_TRIAL;
  // The page fetches configs/<billing_currency as stated> and compares currencies upper-cased (its iKo).
  const path = paid && typeof currency === 'string' && /^[A-Za-z]{3}$/.test(currency) ? currency : '';
  return { ok: true, error: '', subscription: { paid, billing_currency: path ? path.toUpperCase() : '', pricing_path: path } };
}

/** One pricing config reply (pure): `{ ok, error, pricing: { country_code, symbol_code, minor_unit_exponent, config } }`. */
function pricingFacts(json) {
  const config = object(json) ? json.currency_config : null;
  if (!object(config)) return fail('plan_pricing_malformed');
  const country = upper(json.country_code);
  const symbol = upper(config.symbol_code);
  const exponent = config.minor_unit_exponent;
  if (!COUNTRY.test(country) || !CURRENCY.test(symbol) || !Number.isSafeInteger(exponent) || exponent < 0 || exponent > 4) {
    return fail('plan_pricing_malformed');
  }
  return { ok: true, error: '', pricing: { country_code: country, symbol_code: symbol, minor_unit_exponent: exponent, config } };
}

/** The plan's stated monthly amount in minor units, or null (absent, malformed or not an exact amount at those digits). */
function monthlyMinor(pricing, plan) {
  const tier = Object.hasOwn(pricing.config, plan) ? pricing.config[plan] : null;
  const month = object(tier) ? tier.month : null;
  const amount = object(month) ? month.amount : null;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) return null;
  const scaled = amount * 10 ** pricing.minor_unit_exponent;
  const minor = Math.round(scaled);
  return Number.isSafeInteger(minor) && minor <= 2147483647 && Math.abs(scaled - minor) < 1e-6 ? minor : null;
}

/**
 * The served financial value for one bound reading (pure): `{ financial, reason }`; financial is null with the reason
 * when nothing may be served. `entries` = { accounts, check, currency, country } decoded entries; `account` from
 * pageAccountFacts; `binding` = { ok, kind } for that account.
 */
function planFinancial(entries, account, binding, nowMs) {
  const refuse = reason => ({ financial: null, reason });
  if (!binding?.ok || !BINDINGS.includes(binding.kind)) return refuse('plan_binding_missing');
  if (!Number.isFinite(nowMs)) return refuse('plan_no_clock');
  // '' when the entry's own Date is usable, else why not.
  const clock = (part, maxAgeMs, stale) => (!(part.date_ms > 0) || part.date_ms > nowMs + FUTURE_SKEW_MS ? 'plan_entry_from_future'
    : nowMs - part.date_ms > maxAgeMs ? stale : '');
  for (const part of [entries.accounts, entries.check]) {
    const why = clock(part, ACCOUNT_MAX_AGE_MS, 'plan_account_stale');
    if (why) return refuse(why);
  }
  const label = Object.hasOwn(CHATGPT_PLAN_LABELS, account.plan_type) ? CHATGPT_PLAN_LABELS[account.plan_type] : '';
  if (!label) return refuse('plan_without_plan_row');
  const subscription = subscriptionFacts(entries.check.json, account);
  if (!subscription.ok) return refuse(subscription.error);
  if (!subscription.subscription.paid) return refuse('plan_priced_by_country');
  const currency = subscription.subscription.billing_currency;
  if (!CURRENCY.test(currency)) return refuse('plan_billing_currency_missing');
  if (!entries.currency) return refuse('plan_pricing_missing');
  const own = pricingFacts(entries.currency.json);
  if (!own.ok) return refuse(own.error);
  if (own.pricing.symbol_code !== currency) return refuse('plan_pricing_currency_mismatch');
  if (!entries.country) return refuse('plan_pricing_country_missing');
  for (const part of [entries.currency, entries.country]) {
    const why = clock(part, PRICE_MAX_AGE_MS, 'plan_pricing_stale');
    if (why) return refuse(why);
  }
  if (Math.abs(entries.country.date_ms - entries.currency.date_ms) > SAME_RENDER_MS) return refuse('plan_pricing_not_same_render');
  const country = pricingFacts(entries.country.json);
  if (!country.ok) return refuse(country.error);
  if (country.pricing.symbol_code !== currency) return refuse('plan_pricing_currency_mismatch');
  const minor = monthlyMinor(country.pricing, account.plan_type);
  if (minor === null) return refuse('plan_price_missing');
  if (monthlyMinor(own.pricing, account.plan_type) !== minor || own.pricing.minor_unit_exponent !== country.pricing.minor_unit_exponent) {
    return refuse('plan_pricing_disagrees');
  }
  const parts = [entries.accounts, entries.check, entries.currency, entries.country];
  return { reason: '', financial: { version: 1, source: SOURCE, quota_scope: QUOTA_SCOPE, account_binding: binding.kind,
    account_id_sha256: accountHostSha256(account.account_id, account.user_id),
    generation_sha256: sha256(parts.map(part => part.sha).join(':')),
    observed_at: iso(Math.min(...parts.map(part => part.date_ms))),
    amounts: [{ kind: 'price', native_kind: 'plan-monthly-price', label, native_field: `currency_config.${account.plan_type}.month.amount`,
      value_minor: minor, decimal_places: country.pricing.minor_unit_exponent, currency }] } };
}

/**
 * A local Codex Desktop or Codex CLI watch (G19): 'codex-desktop' / 'codex', or ''. Production's own attributed surface
 * (desktop / cli, never the unattributed fallback), local only (no SSH, host or remote host, local or unstated execution
 * mode) and a rollout path to read; the rollout's own header must then agree (ROLLOUT_ROUTES).
 */
function localCodexPlatform(watch) {
  if (!object(watch) || watch.kind !== 'ide_agent' || watch.provider !== 'codex') return '';
  const platform = watch.surface === 'desktop' ? 'codex-desktop' : watch.surface === 'cli' ? 'codex' : '';
  if (!platform || (watch.source || 'local') !== 'local' || ['host', 'remote_host', 'remoteHost'].some(key => watch[key])
    || (watch.hostId && watch.hostId !== 'local') || ![undefined, null, '', 'local'].includes(watch.execution_mode)
    || typeof watch.transcript_path !== 'string' || !watch.transcript_path.trim()) return '';
  return platform;
}

/** The served plan's platform for an exact binding: one of PLAN_PLATFORMS, or '' (refused). */
function accountPlanPlatform(watch) {
  // An exact Chat binding (lib/chatgpt_server_conversation_watch.js); the account usage reader refuses Chat on purpose.
  if (isChatGptServerTracking(watch) && watch.surface === SURFACE_CHAT) return 'chatgpt-chat';
  const cloud = accountUsagePlatform(watch);
  if (cloud) return cloud;
  if (isChatGptWorkWatch(watch) && typeof watch.transcript_path === 'string' && watch.transcript_path.trim()) return 'chatgpt-work';
  return localCodexPlatform(watch);
}

/**
 * The creator a local rollout's own first line states (pure but for the text): `{ ok, error, creator: { account_id,
 * user_id } }`. Only a root header for `threadId` with the route's own originator (ROLLOUT_ROUTES; Work by default).
 */
function rolloutCreator(firstLine, threadId, platform = 'chatgpt-work') {
  const route = Object.hasOwn(ROLLOUT_ROUTES, platform) ? ROLLOUT_ROUTES[platform] : null;
  if (!route) return fail('plan_rollout_header_foreign');
  let record;
  try { record = JSON.parse(firstLine); } catch { return fail('plan_rollout_header_malformed'); }
  const p = object(record) && record.type === 'session_meta' ? record.payload : null;
  if (!object(p)) return fail('plan_rollout_header_malformed');
  if (!route.originatorOk(p) || p.id !== threadId || p.host || p.remote_host || p.parent_thread_id
    || p.thread_source === 'subagent' || (object(p.source) && p.source.subagent)) return fail('plan_rollout_header_foreign');
  const accountId = p.creator_account_id;
  const userId = p.creator_user_id;
  if (typeof accountId !== 'string' || !UUID.test(accountId) || typeof userId !== 'string' || !USER_ID.test(userId)) {
    return fail('plan_rollout_creator_missing');
  }
  return { ok: true, error: '', creator: { account_id: accountId, user_id: userId } };
}
/** The Work rollout's creator (Work local's own originator): rolloutCreator for 'chatgpt-work'. */
const workRolloutCreator = (firstLine, threadId) => rolloutCreator(firstLine, threadId, 'chatgpt-work');

/**
 * A Chat conversation's account binding (pure): the watch's catalog account_id_sha256 — SHA-256 of the conversation's own
 * catalog host_id 'chatgpt:<account>:<user>', adopted at link (lib/chatgpt_server_conversation_watch.js) — must be the
 * page account's (account AND user). `{ ok, kind, error }`.
 */
function bindChatConversation(watch, account) {
  const bound = typeof watch?.account_id_sha256 === 'string' ? watch.account_id_sha256 : '';
  if (!SHA256.test(bound)) return { ok: false, kind: '', error: 'account_binding_missing' };
  if (!account || bound !== accountHostSha256(account.account_id, account.user_id)) return { ok: false, kind: '', error: 'account_binding_foreign' };
  return { ok: true, kind: BINDING_CONVERSATION_CATALOG, error: '' };
}

/**
 * The local rollout creator reader shared by the plan row and the extra-usage state (lib/chatgpt_account_extra_usage.js):
 * `read(watch, t, platform = 'chatgpt-work')` -> `{ ok, error, creator: { account_id, user_id } }` for a local watch of
 * that rollout route (ROLLOUT_ROUTES: Work local, Codex Desktop, Codex CLI) whose transcript is its own root rollout under
 * ~/.codex/sessions (never throws). The first line is read once per file identity (session_meta is written once, first);
 * the file is re-stat'ed at most once per memoMs.
 */
function createWorkRolloutCreatorReader(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const fsx = options.fs || fs;
  const memoMs = options.memoMs ?? MEMO_MS;
  const rollouts = new Map();

  function read(watch, t, platform = 'chatgpt-work') {
    if (!ROLLOUT_PLATFORMS.includes(platform)) return fail('plan_rollout_header_foreign');
    let resolved;
    try { resolved = assertAllowedCodexTranscriptPath(watch?.transcript_path, homeDir); } catch { return fail('plan_rollout_path_refused'); }
    const threadId = rolloutThreadId(resolved);
    const sid = String(watch.session_id || watch.thread_id || '');
    const base = path.basename(resolved, '.jsonl');
    if (!threadId || ![threadId, base, `${base}.jsonl`].includes(sid)) return fail('plan_rollout_thread_mismatch');
    // One memo per file and route: the header check depends on the route's originator.
    const memoKey = `${platform}\0${resolved}`;
    const memo = rollouts.get(memoKey);
    if (memo && t >= memo.at && t - memo.at < memoMs) return memo.result;
    let result;
    let fd;
    try {
      fd = fsx.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const st = fsx.fstatSync(fd);
      const identity = `${st.dev}:${st.ino}`;
      if (!st.isFile()) result = fail('plan_rollout_unreadable');
      // session_meta is written once, first: one read per file identity.
      else if (memo?.result.ok && memo.identity === identity) result = memo.result;
      else {
        const length = Math.min(st.size, MAX_HEADER_LINE_BYTES);
        const buffer = Buffer.alloc(length);
        const read = fsx.readSync(fd, buffer, 0, length, 0);
        const end = buffer.subarray(0, read).indexOf(0x0a);
        result = end < 0 ? fail('plan_rollout_header_malformed') : rolloutCreator(buffer.subarray(0, end).toString('utf8'), threadId, platform);
      }
      rollouts.set(memoKey, { at: t, identity, result });
    } catch (error) {
      result = fail(error?.code === 'ENOENT' ? 'plan_rollout_missing' : 'plan_rollout_unreadable');
      rollouts.set(memoKey, { at: t, identity: '', result });
    } finally {
      if (fd !== undefined) try { fsx.closeSync(fd); } catch { /* closing cannot change the reading */ }
    }
    while (rollouts.size > 200) rollouts.delete(rollouts.keys().next().value);
    return result;
  }

  return { read };
}

const sourceEnabled = (env = process.env) => !/^(0|false|off|no)$/i.test(String(env.ORCHESTRA_LIVEFEED_CHATGPT_ACCOUNT_PLAN || ''));

/**
 * The live reader: `read(watch)` -> `{ stats, reason }` (never throws). Synchronous and memoized: each cache entry is
 * stat'ed at most once per memoMs and decoded only when it changed; the global state file (Codex Cloud binding only)
 * at most once per stateMemoMs; a Work rollout's first line once per file identity.
 */
function createChatGptAccountPlanReader(options = {}) {
  const cacheDir = options.cacheDir || DEFAULT_CACHE_DIR();
  const statePath = options.statePath || DEFAULT_STATE_PATH();
  const homeDir = options.homeDir || os.homedir();
  const fsx = options.fs || fs;
  const now = options.now || Date.now;
  const memoMs = options.memoMs ?? MEMO_MS;
  const stateMemoMs = options.stateMemoMs ?? STATE_MEMO_MS;
  const env = options.env || process.env;
  const entries = new Map();
  const creators = createWorkRolloutCreatorReader({ homeDir, fs: fsx, memoMs });
  let state = { at: -Infinity, key: '', map: null };

  const statKey = st => `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;

  function readEntry(key, t) {
    const memo = entries.get(key);
    if (memo && t >= memo.at && t - memo.at < memoMs) return memo;
    let next;
    let fd;
    try {
      fd = fsx.openSync(path.join(cacheDir, cacheFileForKey(key)), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const st = fsx.fstatSync(fd);
      if (!st.isFile()) next = { at: t, stat: '', entry: null, error: 'plan_entry_unreadable' };
      else if (st.size > MAX_ENTRY_BYTES) next = { at: t, stat: '', entry: null, error: 'plan_entry_oversized' };
      else if (memo?.entry && memo.stat === statKey(st)) next = { ...memo, at: t };
      else {
        const buffer = Buffer.alloc(st.size);
        const read = fsx.readSync(fd, buffer, 0, st.size, 0);
        const decoded = decodeEntry(buffer.subarray(0, read), key, { mtimeMs: st.mtimeMs });
        // A failed decode (a torn read while the app rewrites the entry) is retried after the memo interval.
        next = { at: t, stat: decoded.ok ? statKey(st) : '', entry: decoded.ok ? decoded.entry : null, error: decoded.error };
      }
    } catch (error) {
      next = { at: t, stat: '', entry: null, error: error?.code === 'ENOENT' ? 'plan_entry_missing' : 'plan_entry_unreadable' };
    } finally {
      if (fd !== undefined) try { fsx.closeSync(fd); } catch { /* closing cannot change the reading */ }
    }
    entries.set(key, next);
    // Bounded: the account replies plus the few pricing codes the readings name.
    while (entries.size > 16) entries.delete(entries.keys().next().value);
    return next;
  }

  function threadAccounts(threadId, t) {
    if (!(t >= state.at && t - state.at < stateMemoMs)) {
      try {
        const st = fsx.statSync(statePath);
        if (!st.isFile() || st.size > MAX_STATE_BYTES) state = { at: t, key: '', map: null };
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

  function bind(platform, watch, account, t) {
    if (ROLLOUT_PLATFORMS.includes(platform)) {
      const creator = creators.read(watch, t, platform);
      if (!creator.ok) return { ok: false, kind: '', error: creator.error };
      if (creator.creator.account_id !== account.account_id || creator.creator.user_id !== account.user_id) {
        return { ok: false, kind: '', error: 'account_binding_foreign' };
      }
      return { ok: true, kind: BINDING_ROLLOUT_CREATOR, error: '' };
    }
    if (platform === 'chatgpt-chat') return bindChatConversation(watch, account);
    return bindAccountUsage(watch, { account_id_sha256: accountHostSha256(account.account_id, account.user_id),
      identity: { account_id: account.account_id, user_id: account.user_id } }, { threadAccounts: id => threadAccounts(id, t) });
  }

  function read(watch) {
    const refuse = reason => ({ stats: null, reason });
    try {
      if (!sourceEnabled(env)) return refuse('plan_disabled');
      const platform = accountPlanPlatform(watch);
      if (!platform) return refuse('plan_platform_excluded');
      const t = now();
      const accounts = readEntry(cacheKey(ACCOUNTS_URL), t);
      if (!accounts.entry) return refuse(accounts.error);
      const page = pageAccountFacts(accounts.entry.json);
      if (!page.ok) return refuse(page.error);
      const binding = bind(platform, watch, page.account, t);
      if (!binding.ok) return refuse(binding.error);
      const check = readEntry(cacheKey(ACCOUNT_CHECK_URL), t);
      if (!check.entry) return refuse(check.error);
      // Only the billing currency's config and the country that config names are ever opened, and only for a plan
      // with a plan row priced from the billing currency (planFinancial states every other refusal).
      let currency = null;
      let country = null;
      const subscription = subscriptionFacts(check.entry.json, page.account);
      const code = subscription.ok && subscription.subscription.paid ? subscription.subscription.pricing_path : '';
      if (Object.hasOwn(CHATGPT_PLAN_LABELS, page.account.plan_type) && code) {
        const own = readEntry(pricingKey(code), t);
        if (!own.entry) return refuse(own.error === 'plan_entry_missing' ? 'plan_pricing_missing' : own.error);
        currency = own.entry;
        const named = pricingFacts(currency.json);
        if (named.ok) {
          const sibling = readEntry(pricingKey(named.pricing.country_code), t);
          if (!sibling.entry && sibling.error !== 'plan_entry_missing') return refuse(sibling.error);
          country = sibling.entry;
        }
      }
      const { financial, reason } = planFinancial({ accounts: accounts.entry, check: check.entry, currency, country }, page.account, binding, t);
      if (!financial) return refuse(reason);
      return { stats: { usage: { source: SOURCE, stated_at: financial.observed_at, financial } }, reason: '' };
    } catch {
      return refuse('plan_unavailable');
    }
  }

  return { read, file: url => path.join(cacheDir, cacheFileForKey(cacheKey(url))), statePath: () => statePath };
}

module.exports = {
  SOURCE, QUOTA_SCOPE, BINDING_WORK_LOCAL, BINDING_ROLLOUT_CREATOR, ROLLOUT_PLATFORMS, BINDING_CONVERSATION_CATALOG, BINDINGS, PLAN_PLATFORMS, ACCOUNTS_URL, ACCOUNT_CHECK_URL,
  PRICING_URL, MAX_ENTRY_BYTES, MAX_BODY_BYTES, MAX_HEADER_LINE_BYTES, ACCOUNT_MAX_AGE_MS, PRICE_MAX_AGE_MS, FUTURE_SKEW_MS,
  CLOCK_SKEW_MS, SAME_RENDER_MS, MEMO_MS, STATE_MEMO_MS,
  cacheKey, pricingKey, cacheFileForKey, decodeEntry, pageAccountFacts, subscriptionFacts, pricingFacts, monthlyMinor,
  planFinancial, accountPlanPlatform, localCodexPlatform, rolloutCreator, workRolloutCreator, bindChatConversation, createWorkRolloutCreatorReader,
  createChatGptAccountPlanReader, sourceEnabled,
};
