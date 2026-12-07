'use strict';

/*
 * live_feed_stats/chatgpt_account.js — serves the ChatGPT ACCOUNT usage the desktop app's Usage & billing page shows
 * (plan limits shared across Codex and Work, and the prepaid credit balance), read from the app's own wham/usage
 * HTTP cache entry by lib/chatgpt_account_usage_cache.js, to the two routes whose conversations that account
 * owns and whose plan limits it governs: codex-desktop-cloud and chatgpt-work-cloud (owner decision 2026-10-24).
 *
 * As `usage.limits` (quota_scope 'account', window, used_percent, resets_at, observed_at) and `usage.credit_balance`
 * (quota_scope 'account', unit 'credits'), each carrying its account binding and the SHA-256 of the exact entry.
 *
 * Never served to chatgpt-chat: the page states "Chat conversations are not included" in the plan limits. Never to
 * Work local (chatgpt-work), whose own rollout states its limits and balance (lib/live_feed_stats/codex.js), nor to
 * any other platform. The reader itself refuses every binding but an exact Codex Cloud or Work-cloud one.
 *
 * The same page's "Your plan" row (plan name and monthly price) is served as `usage.financial` by a second reader
 * (lib/chatgpt_account_plan_cache.js) to those two routes, to chatgpt-work (Work local, owner decision 2026-10-24) and to
 * chatgpt-chat (owner decision 2026-10-25: the plan is the account's ChatGPT subscription), each bound to the task's own
 * conversation/thread account.
 *
 * A third reader (lib/chatgpt_account_extra_usage.js) serves `usage.extra_usage` to codex-desktop-cloud, chatgpt-work-cloud
 * and chatgpt-work (owner decision 2026-10-25 for Work local, applied to the routes this entry already serves): the same
 * wham/usage entry's stated spend-control / credit-overage state ("no spend limit set", reached or not), bound by each
 * route's own account binding (Work local: the rollout's creator account and user); never money, never Chat (its
 * conversations draw on no plan limit that credits or a spend control continue past).
 *
 * G19 (eight-surface finish lane, 2026-10-26): the plan row and the extra-usage state also reach the local Codex routes,
 * codex-desktop and codex, bound exactly as Work local by their own root rollout's creator account and user (their own
 * rollouts state no price and null spend-control fields). Their limits and credit balance stay their own rollout's
 * (lib/live_feed_stats/codex.js); the account usage reader is not registered for them.
 *
 * A test runner (ORCHESTRA_TEST_MODE=1 or node --test) never reads this Mac's real cache or state through the
 * module's default readers: tests inject them over disposable files (useAccountUsageReader, useAccountPlanReader,
 * useAccountExtraUsageReader).
 */

const { registerStatsReader } = require('../live_feed_stats');
const { createChatGptAccountUsageReader, ACCOUNT_USAGE_PLATFORMS, SOURCE } = require('../chatgpt_account_usage_cache');
const { createChatGptAccountPlanReader, PLAN_PLATFORMS, SOURCE: PLAN_SOURCE } = require('../chatgpt_account_plan_cache');
const { createChatGptAccountExtraUsageReader, EXTRA_USAGE_PLATFORMS, READER_NAME: EXTRA_USAGE_READER } = require('../chatgpt_account_extra_usage');

const underTestRunner = (env = process.env) => env.ORCHESTRA_TEST_MODE === '1' || !!env.NODE_TEST_CONTEXT;

let injected = null;
let defaultReader = null;
let injectedPlan = null;
let defaultPlanReader = null;
let injectedExtra = null;
let defaultExtraReader = null;
function currentReader() {
  if (injected) return injected;
  if (underTestRunner()) return null;
  defaultReader ||= createChatGptAccountUsageReader();
  return defaultReader;
}

function currentPlanReader() {
  if (injectedPlan) return injectedPlan;
  if (underTestRunner()) return null;
  defaultPlanReader ||= createChatGptAccountPlanReader();
  return defaultPlanReader;
}

function currentExtraReader() {
  if (injectedExtra) return injectedExtra;
  if (underTestRunner()) return null;
  defaultExtraReader ||= createChatGptAccountExtraUsageReader();
  return defaultExtraReader;
}

const chatGptAccountStatsReader = Object.freeze({
  name: SOURCE,
  forWatch(watch) {
    const reader = currentReader();
    if (!reader) return null;
    const { stats } = reader.read(watch);
    return stats || null;
  },
});

const chatGptAccountPlanStatsReader = Object.freeze({
  name: PLAN_SOURCE,
  forWatch(watch) {
    const reader = currentPlanReader();
    if (!reader) return null;
    const { stats } = reader.read(watch);
    return stats || null;
  },
});

const chatGptAccountExtraUsageStatsReader = Object.freeze({
  name: EXTRA_USAGE_READER,
  forWatch(watch) {
    const reader = currentExtraReader();
    if (!reader) return null;
    const { stats } = reader.read(watch);
    return stats || null;
  },
});

registerStatsReader(ACCOUNT_USAGE_PLATFORMS, chatGptAccountStatsReader);
registerStatsReader(PLAN_PLATFORMS, chatGptAccountPlanStatsReader);
registerStatsReader(EXTRA_USAGE_PLATFORMS, chatGptAccountExtraUsageStatsReader);

/** Replace the reader (tests, replays; null restores the default). Returns the previous injected reader. */
function useAccountUsageReader(reader) {
  const previous = injected;
  injected = reader || null;
  return previous;
}

/** Replace the plan reader (tests, replays; null restores the default). Returns the previous injected reader. */
function useAccountPlanReader(reader) {
  const previous = injectedPlan;
  injectedPlan = reader || null;
  return previous;
}

/** Replace the extra-usage reader (tests, replays; null restores the default). Returns the previous injected reader. */
function useAccountExtraUsageReader(reader) {
  const previous = injectedExtra;
  injectedExtra = reader || null;
  return previous;
}

module.exports = { ACCOUNT_USAGE_PLATFORMS, PLAN_PLATFORMS, EXTRA_USAGE_PLATFORMS, chatGptAccountStatsReader, chatGptAccountPlanStatsReader,
  chatGptAccountExtraUsageStatsReader, useAccountUsageReader, useAccountPlanReader, useAccountExtraUsageReader, underTestRunner };
