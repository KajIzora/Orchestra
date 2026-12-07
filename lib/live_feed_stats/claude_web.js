'use strict';

/*
 * live_feed_stats/claude_web.js — U10/U11 reader for the Claude surfaces Orchestra watches through a
 * browser page or the Claude app's cloud-session cache:
 *
 *   claude-code-browser, claude-cowork-browser   Chat Watch posts the page's own cloud-session
 *       events (`/v1/code/sessions/<id>/events`); the page projector carries each event's stated
 *       levels beside it as `stats` (extensions/chat-watch/cowork-watch-signals.js
 *       projectEventStats), and the server keeps them as small records apart from the lifecycle
 *       history (lib/browser_cowork.js statsEnvelope; lib/browser_code.js / lib/browser_cowork.js
 *       stats()). Code web's init events name the model but NO effort (live run 2026-09-26), so a
 *       Code session's effort comes from its session object instead: the page script reads
 *       `config.effort_level` with `config.model` from the metadata it already fetches
 *       (code-watch-signals.js sessionLevel), relays them as `level`, and lib/browser_code.js keeps
 *       them as a `session_metadata` record.
 *   claude-cowork-cloud   the same event stream, read raw from the Claude app's HTTP cache, plus the
 *       session object's own statement (lib/claude_cloud_cowork_tracker.js stats()).
 *   claude-design-browser   the composer's model control, read by the page script beside every
 *       native observation (design-watch-signals.js projectModelSelector → snapshot.model_selector).
 *       Model/effort selected labels are bound to the exact active native chat and visible composer, with native_composer_label provenance; legacy readings state effort only.
 *
 * It never reads a page, a file or the network: lib/claude_web_stats_adapter.js hands it the
 * records each store already holds.
 *
 * WHAT A RECORD STATES (field names measured in research-claude.md):
 *   session_event, system/init   stats.effort, stats.model. Claude Code writes an init at the start
 *                                of every query, so the newest one is the turn's effort. Haiku
 *                                states none: the key is absent, never a placeholder. AN EFFORT
 *                                BELONGS TO THE MODEL IT WAS STATED WITH (the core rule in
 *                                lib/live_feed_service.js statedEffortLevel): the newest stated
 *                                effort is served only while the newest model named is the one it
 *                                was stated with — Sonnet `high` then a Haiku init serves none.
 *   session_event, assistant     stats.usage: the API usage of ONE request. CONTEXT USED = input +
 *                                cache_creation_input + cache_read_input tokens of the newest
 *                                MAIN-lane assistant event (a sub-agent's own requests carry
 *                                parent_tool_use_id and are its context, not the session's).
 *   session_event, result        stats.model_usage.<model>.contextWindow: the WINDOW, taken for the
 *                                session's model (the newest init's) and never guessed from several.
 *                                `result.usage` is the query's cumulative total and is NOT context.
 *   code_query_result_tokens     the cache's validated SDK310/311 tool-free result, or an empty
 *                                boundary before that query's result.
 *   code_query_result_tokens_direct_ordinary  four owned native result counts for an ordinary
 *                                Desktop Cloud Bash turn. Per-result counts retain their own
 *                                time and stay separate from cumulative modelUsage.
 *   code_browser_turn_result     Code web only (lib/browser_code_displayed_items.js): the current turn's
 *                                latest completed root result in the page's own events, or an empty
 *                                boundary; the same three counts with the result's own time, and its
 *                                list cost (claude_reported_cost, browser source) for the session's model.
 *   cowork_browser_turn_result   browser Cowork, a bound /chat page only (lib/browser_cowork_displayed_items.js):
 *                                the same turn in the bound session's own records, or an empty boundary; the
 *                                same three counts with the result's own time, and its SDK session's cumulative
 *                                cost as total_cost_usd states it (session_cost, source
 *                                claude-cowork-browser-sdk-session-cost; these records state no per-result cost).
 *   session_metadata             the cloud session object (effort_level, config.model,
 *                                context_usage {used_tokens, max_tokens}; from Code web, the effort
 *                                and its model only). Only as fresh as the last fetch, so a value
 *                                the events state wins; its effort fills in only while the model
 *                                it names is the session's current one.
 *   ui_readback                  {model, effort} as the page control or panel chip shows it; the
 *                                effort word is lowercased ('Medium' → 'medium', like every other
 *                                platform's level), the model name kept as shown.
 *
 * NO ACCOUNT LIMITS here or for any of these platforms: a browser may be signed in to another
 * account than this Mac's Claude Code, and cloud Cowork does not run on this Mac (maintainer
 * decision 4; lib/live_feed_stats/claude_account.js registers only the local platforms). The usage
 * drop-down therefore shows context only, where the session states it; Design and Claude in Chrome
 * state no token figures at all (known gap: reopen when a Design response or the panel's AX tree is
 * found carrying one).
 */

const { registerStatsReader, statedString } = require('../live_feed_stats');
const { types } = require('node:util');
const reportedCost = require('../../public/claude_reported_cost');
const codeBrowserItems = require('../browser_code_displayed_items');
const coworkBrowserItems = require('../browser_cowork_displayed_items');

const CLAUDE_WEB_PLATFORMS = Object.freeze([
  'claude-code-browser',
  'claude-cowork-browser',
  'claude-cowork-cloud',
  'claude-code-desktop-cloud',
  'claude-design-browser',
]);
const EVENTS_SOURCE = 'claude-session-events';
const METADATA_SOURCE = 'claude-session-metadata';

// Only the cache's already-validated current-query level projects this
// group. Generic session results and cumulative model_usage do not establish a
// current query boundary. This is data, not a source/admission capability.
function codeQueryResultTokens(record, model) {
  const dataObject=(value,keys)=>{
    if (!value||typeof value!=='object'||types.isProxy(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value))) return false;
    const descriptors=Object.getOwnPropertyDescriptors(value);
    return Reflect.ownKeys(descriptors).length===keys.length
      &&keys.every(key=>Object.hasOwn(descriptors,key)&&Object.hasOwn(descriptors[key],'value'));
  };
  const keys=['kind','query_id','sdk_session_id','sdk_version','model','query_sequence','query_at','result_sequence','result_at','usage'];
  if (!dataObject(record,keys) || !model || record.model!==model) return null;
  const direct=record.kind===reportedCost.DIRECT_TOKEN_KIND;
  if (record.kind!==reportedCost.TOKEN_KIND || !['2.1.310','2.1.311'].includes(record.sdk_version)) return null;
  const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  if (typeof record.query_id!=='string'||!uuid.test(record.query_id)||typeof record.sdk_session_id!=='string'||!uuid.test(record.sdk_session_id)
    || typeof record.query_sequence!=='string'||!/^\d{1,20}$/.test(record.query_sequence)
    || typeof record.result_sequence!=='string'||!/^\d{1,20}$/.test(record.result_sequence)
    || BigInt(record.result_sequence)<=BigInt(record.query_sequence)) return null;
  const nativeTime=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value)
    &&Number.isFinite(Date.parse(value))&&new Date(Date.parse(value)).toISOString()===value.slice(0,23)+'Z';
  if (!nativeTime(record.query_at)||!nativeTime(record.result_at)||record.result_at<record.query_at) return null;
  const base=['input_tokens','output_tokens','cache_read_input_tokens'],usage=record.usage;
  const fields=direct?[...base,'cache_creation_input_tokens']:base;
  if (!dataObject(usage,fields)||!fields.every(key=>Number.isSafeInteger(usage[key])&&usage[key]>=0)) return null;
  return {...usage,turn_tokens_stated_at:record.result_at,
    ...(direct?{turn_token_source:reportedCost.DESKTOP_TURN_TOKEN_SOURCE}:{})};
}

function count(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/** Tokens the model saw on the request `usage` describes, or null (see the header). */
function claudeContextUsedTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  let sum = 0;
  let stated = false;
  for (const key of ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) {
    const value = usage[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      sum += value;
      stated = true;
    }
  }
  return stated && sum > 0 ? sum : null;
}

// 'claude-opus-5-5[1m]' and 'claude-opus-5-5' name the same model.
const baseModel = (id) => String(id || '').replace(/\[[^\]]*\]$/, '');

/**
 * The context window a result states for `model`, or null. With a known model only its own entry
 * counts; with none known, a result that names exactly one model is unambiguous.
 */
function contextWindowFor(modelUsage, model) {
  if (!modelUsage || typeof modelUsage !== 'object') return null;
  const entries = Object.entries(modelUsage).filter(([, usage]) => usage && count(usage.contextWindow) != null);
  if (!entries.length) return null;
  if (model) {
    const exact = entries.find(([id]) => id === model);
    if (exact) return exact[1].contextWindow;
    const loose = entries.filter(([id]) => baseModel(id) === baseModel(model));
    return loose.length === 1 ? loose[0][1].contextWindow : null;
  }
  return entries.length === 1 ? entries[0][1].contextWindow : null;
}

/** Records (see the header) → the raw stats shape lib/live_feed_stats.js normalizes, or null. */
function claudeWebStatsFromRecords(records) {
  const list = Array.isArray(records) ? records : [];
  let effort = '';
  let effortModel = ''; // the model `effort` was stated with ('' when none was named)
  let model = '';
  let statedAt = '';
  const stateLevel = (stateModel, stateEffort, at) => {
    if (stateModel) model = stateModel;
    if (stateEffort) {
      effort = stateEffort;
      effortModel = stateModel || model;
    }
    if ((stateEffort || stateModel) && at) statedAt = at;
  };
  let used = null;
  let usedAt = '';
  const results = []; // main-lane result model_usage objects, oldest first
  let queryResultTokens = null;
  let queryResultCost = null;
  let browserTurn = null;
  const metadata = {};
  const clear = list.findLast(record => record?.kind === 'session_metadata' && record.effort_clears);
  for (const record of list) {
    if (!record || typeof record !== 'object') continue;
    if (record.kind === reportedCost.KIND) { queryResultCost=record; continue; }
    // The newest one wins, an empty boundary included: it withholds an earlier turn's counts and cost.
    if (record.kind === codeBrowserItems.TURN_RESULT_KIND || record.kind === coworkBrowserItems.TURN_RESULT_KIND) { browserTurn = record; continue; }
    if (record.kind === reportedCost.TOKEN_KIND || record.kind === reportedCost.DIRECT_TOKEN_KIND) {
      // The last current-query boundary wins even when empty or malformed: it
      // must withhold older result counts without clearing legitimate context.
      queryResultTokens = record;
      continue;
    }
    if (record.kind === 'session_metadata') {
      // Kept aside: it only fills what the events leave unstated (see the header).
      for (const key of ['effort', 'model', 'context_used_tokens', 'context_window_tokens', 'stated_at']) {
        if (record[key] !== undefined) metadata[key] = record[key];
      }
      continue;
    }
    if (record.kind === 'ui_readback') {
      stateLevel(statedString(record.model), statedString(record.effort).toLowerCase(), statedString(record.stated_at));
      continue;
    }
    if (record.kind !== 'session_event' || !record.stats || typeof record.stats !== 'object') continue;
    // Child levels belong to their own lane, including model and effort.
    if (record.main !== true) continue;
    const stats = record.stats;
    const boundaries = [clear?.effort_clears[stats.model || model], clear?.effort_clears['']];
    const beforeClear = /^\d+$/.test(String(record.sequence_num)) && boundaries.some(sequence =>
      /^\d+$/.test(String(sequence)) && BigInt(record.sequence_num) <= BigInt(sequence));
    stateLevel(statedString(stats.model), beforeClear ? '' : statedString(stats.effort), statedString(record.created_at));
    if (record.type === 'assistant') {
      const tokens = claudeContextUsedTokens(stats.usage);
      if (tokens != null) {
        used = tokens;
        usedAt = statedString(record.created_at);
      }
    } else if (record.type === 'result' && stats.model_usage && typeof stats.model_usage === 'object') {
      results.push(stats.model_usage);
    }
  }
  // The newest effort, only while the newest model is the one it was stated with (see the header).
  if (effort && effortModel && model && effortModel !== model) effort = '';
  // The session object's effort fills in only for the model it names (or when no model is known).
  const metaModel = statedString(metadata.model);
  if (!effort && statedString(metadata.effort) && (!model || !metaModel || metaModel === model)) {
    effort = statedString(metadata.effort);
  }
  if (!model && metaModel) model = metaModel;
  if (!statedAt && (effort || model) && statedString(metadata.stated_at)) statedAt = metadata.stated_at;
  let windowTokens = null;
  for (let i = results.length - 1; i >= 0 && windowTokens == null; i -= 1) {
    windowTokens = contextWindowFor(results[i], model);
  }
  // Context used and window, each from the events when they state it, else from the metadata.
  const design = list.findLast(r => r?.kind === 'design_native_metadata');
  const usage = {};
  const tokens=codeQueryResultTokens(queryResultTokens,model);
  if (tokens) Object.assign(usage,tokens);
  if (queryResultCost) usage.claude_reported_cost=reportedCost.fromLevel(queryResultCost,model);
  const browserResult = !browserTurn ? null : browserTurn.kind === coworkBrowserItems.TURN_RESULT_KIND
    ? coworkBrowserItems.turnResultUsage(browserTurn) : codeBrowserItems.turnResultUsage(browserTurn, model);
  if (browserResult?.tokens) Object.assign(usage, browserResult.tokens);
  if (browserResult?.cost) usage.claude_reported_cost = browserResult.cost;
  if (browserResult?.session_cost) usage.session_cost = browserResult.session_cost;
  if (design?.account_limits?.length) usage.limits = design.account_limits;
  const usedFromMetadata = used == null ? count(metadata.context_used_tokens) : null;
  if (used != null) usage.context_used_tokens = used;
  else if (usedFromMetadata != null) usage.context_used_tokens = usedFromMetadata;
  else if (count(design?.context_used_tokens) != null) usage.context_used_tokens = design.context_used_tokens;
  if (windowTokens != null) usage.context_window_tokens = windowTokens;
  else if (count(metadata.context_window_tokens) != null) usage.context_window_tokens = metadata.context_window_tokens;
  const out = {};
  if (effort) out.effort = effort;
  // This is explicit source evidence, never inferred from a default-null normalized snapshot.
  else if (clear?.effort_cleared && (!clear.model || !model || clear.model === model)) out.effort_cleared = true;
  if (model) out.model = model;
  if (statedAt) out.stated_at = statedAt;
  if (Object.keys(usage).length) {
    usage.source = design && used == null && windowTokens == null && usedFromMetadata == null
      ? (design.context_source || design.source) : used != null || windowTokens != null || tokens || queryResultCost
        || browserResult?.tokens || browserResult?.cost || browserResult?.session_cost ? EVENTS_SOURCE : METADATA_SOURCE;
    // The time of the context reading: the request that stated it, or the metadata object's.
    const at = used != null ? usedAt : usedFromMetadata != null ? statedString(metadata.stated_at) : statedString(design?.context_stated_at);
    if (at) usage.stated_at = at;
    out.usage = usage;
  }
  return Object.keys(out).length ? out : null;
}

const claudeWebStatsReader = Object.freeze({
  name: 'claude-web',
  fromRecords(records) {
    return claudeWebStatsFromRecords(records);
  },
});

registerStatsReader(CLAUDE_WEB_PLATFORMS, claudeWebStatsReader);

module.exports = {
  CLAUDE_WEB_PLATFORMS,
  claudeWebStatsFromRecords,
  claudeContextUsedTokens,
  contextWindowFor,
  claudeWebStatsReader,
};
