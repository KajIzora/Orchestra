'use strict';

/*
 * browser_cowork_displayed_items.js — two displayed items a claude.ai /chat page bound to a Cowork workspace session
 * (claude-cowork-browser on the merged transport) states in that session's own records (/v1/code/sessions/<cse>/events,
 * which the bound reader posts: extensions/chat-watch/cowork-chat-main.js), served beside the lifecycle and never feeding
 * it. The turn is the Code route's (lib/browser_code_displayed_items.js currentTurn: from the session's newest human
 * query, a wake inside it opening a new turn; its latest root result naming no other query, only when it completed), so a
 * child's or sub-agent's result never states them and an earlier turn's never stands beside a newer turn:
 *
 *   latest_turn_tokens  that result's own usage input/output/cache-read counts (the projector's stats.usage), stated at the
 *                       result's clock, under the Code route's names usage.{input_tokens, output_tokens,
 *                       cache_read_input_tokens, turn_tokens_stated_at}. Per turn: a result's usage is its own query's
 *                       total over that query's requests, and the next turn's result states only its own (never summed).
 *   session_cost        that result's total_cost_usd (payload.cowork_result_cost, cowork-watch-signals.js projectResultCost),
 *                       exactly as stated: its SDK session's cumulative cost so far (each later result of the session
 *                       states the total so far, the sum of its modelUsage costUSD), never summed or differenced. Served as
 *                       usage.session_cost (source claude-cowork-browser-sdk-session-cost; public/live_feed_ui.js
 *                       claudeSessionCostText), amounts in dollars from 0 to the Code route's bound (RESULT_COST_MAX_USD).
 *                       The Code route's report (usage.claude_reported_cost) also states the result's own cost from
 *                       model_usage_since_last_result, which these records do not state.
 *
 * Both are metadata: the store derives them only from a bound page's history read that states the page's metadata consent
 * (lib/browser_cowork.js), the gate the Code route's turn results have (lib/browser_code.js), and the served cost names no
 * native identity (the row is the session's; the turn record keeps the identities for the store).
 */

const { projectEventStats, cleanResultCost } = require('../extensions/chat-watch/cowork-watch-signals');
const { RESULT_COST_MAX_USD } = require('../extensions/chat-watch/code-watch-signals');
const code = require('./browser_code_displayed_items');

const TURN_RESULT_KIND = 'cowork_browser_turn_result';
const SESSION_COST_SOURCE = 'claude-cowork-browser-sdk-session-cost';
const CSE = /^cse_[A-Za-z0-9]{1,160}$/;
const clock = value => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
const plainObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

/** A session cost statement the reader serves: the projector's closed shape, in dollars from 0 to the bound. */
function servedCost(value) {
  const cost = cleanResultCost(value);
  return cost && cost.cumulative_usd >= 0 && cost.cumulative_usd <= RESULT_COST_MAX_USD ? cost : null;
}

/**
 * The current turn's result statement in a bound page's retained session history (structural events carrying their
 * `stats` and their result's `cowork_result_cost`), or null when the history holds no human query. A turn without a
 * completed root result yet yields the record with result_event_id null: the explicit empty boundary.
 */
function turnResultLevel(events, { chatId, nativeSessionId } = {}) {
  if (!Array.isArray(events) || !code.UUID.test(chatId || '') || !CSE.test(nativeSessionId || '')) return null;
  const turn = code.currentTurn(events);
  if (!turn) return null;
  const { query, opening, result } = turn, p = result?.payload;
  const usage = result ? code.turnCounts(projectEventStats(result)?.usage) : null;
  const cost = result ? servedCost(p.cowork_result_cost) : null;
  return Object.freeze({ kind: TURN_RESULT_KIND, chat_id: chatId, native_session_id: nativeSessionId,
    query_id: query.payload.uuid, query_sequence: String(query.sequence_num), query_at: query.created_at,
    turn_id: opening === query ? query.payload.uuid : opening.event_id, turn_sequence: String(opening.sequence_num), turn_at: opening.created_at,
    result_event_id: result ? result.event_id : null, result_sequence: result ? String(result.sequence_num) : null,
    result_at: result ? result.created_at : null, sdk_session_id: result ? p.session_id : null,
    usage: usage ? Object.freeze(usage) : null, cost: cost ? Object.freeze({ ...cost, models: Object.freeze(cost.models) }) : null });
}

const RECORD_KEYS = Object.freeze(['kind', 'chat_id', 'native_session_id', 'query_id', 'query_sequence', 'query_at', 'turn_id', 'turn_sequence',
  'turn_at', 'result_event_id', 'result_sequence', 'result_at', 'sdk_session_id', 'usage', 'cost']);

/**
 * The session_cost a completed root result's cost statement serves, stated at that result's clock `statedAt`: its SDK
 * session's cumulative cost as stated, or null. One form for the turn reader below and the bank's protected check
 * (lib/signal_session/claude_cowork_browser_cost_recording.js), which matches a served cost with the record that states it.
 */
function sessionCost(value, statedAt) {
  const cost = servedCost(value);
  return cost && clock(statedAt) ? { source: SESSION_COST_SOURCE, native_field: 'total_cost_usd', unit: 'USD', scope: 'sdk-session-cumulative',
    cost_usd: cost.cumulative_usd, models: cost.models, billing_account_verified: false, stated_at: statedAt } : null;
}

/**
 * The served counterparts of a turn-result record: { tokens, session_cost } (each null when the record states none).
 * tokens: the Code route's usage names with the result's own clock; session_cost: the SDK session's cumulative cost as
 * the result states it, with that clock.
 */
function turnResultUsage(record) {
  const none = { tokens: null, session_cost: null };
  if (!plainObject(record) || record.kind !== TURN_RESULT_KIND || Object.keys(record).length !== RECORD_KEYS.length
    || !RECORD_KEYS.every(key => Object.hasOwn(record, key)) || !record.result_event_id || !clock(record.result_at)) return none;
  const counts = code.turnCounts(record.usage);
  const tokens = counts ? { ...counts, turn_tokens_stated_at: record.result_at } : null;
  return { tokens, session_cost: sessionCost(record.cost, record.result_at) };
}

module.exports = { TURN_RESULT_KIND, SESSION_COST_SOURCE, RECORD_KEYS, turnResultLevel, turnResultUsage, servedCost, sessionCost };
