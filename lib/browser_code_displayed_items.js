'use strict';

/*
 * browser_code_displayed_items.js — four displayed items Claude Code in the browser (claude-code-browser) states in
 * the page's own session records (/v1/code/sessions/<session>/events, as the Chat Watch extension projects them),
 * served beside the lifecycle and never feeding it:
 *
 *   latest_turn_tokens      the latest root `result` of the current turn: its own usage input/output/cache-read
 *                           counts (stats.usage, which the projector already carries), stated at the result's clock;
 *                           served as usage.{input_tokens, output_tokens, cache_read_input_tokens, turn_tokens_stated_at}
 *                           (the Desktop cloud route's names, lib/live_feed_stats/claude_web.js).
 *   session_cost            the same result's list cost (payload.code_result_cost, code-watch-signals.js
 *                           projectResultCost: total_cost_usd and model_usage_since_last_result.costUSD), served as
 *                           usage.claude_reported_cost (public/claude_reported_cost.js, browser source).
 *   child_location_context  each child lane's own context occupancy: input + cache-creation + cache-read tokens of its
 *                           newest own assistant request (stats.usage of an assistant record whose parent_tool_use_id is
 *                           the lane's Agent call), served as the lane's lifecycle.usage with usage_provenance. No child
 *                           record states a window or a working directory of its own (children share the cloud
 *                           container; only the root init states a cwd), so the lane serves neither.
 *   child_duration          a foreground child's own Agent-invocation interval: the completed Agent result's
 *                           totalDurationMs (payload.code_agent_result.total_duration_ms), served as the lane's
 *                           reported_turn_duration_* with the shared native-own-child semantics.
 *
 * All four are metadata, never body: the Code store derives them only under the page's current metadata consent and
 * its current-query owner (lib/browser_code.js), the same fences as the session's context and child models.
 *
 * "Current turn": the window starts at the session's newest human query; a client queued_notification inside it (a
 * scheduled wake) opens a new turn. The turn's latest root result is the newest root result after the turn opened
 * that names no other query; one that did not complete (cancelled, error) states no result, and a turn with no result
 * yet states an explicit empty boundary, so an earlier turn's counts or cost are never served beside a newer turn.
 */

const { projectEventStats } = require('../extensions/chat-watch/cowork-watch-signals');
const code = require('../extensions/chat-watch/code-watch-signals');
const ReportedCost = require('../public/claude_reported_cost');

const TURN_RESULT_KIND = 'code_browser_turn_result';
const CHILD_SOURCE = 'claude-code-browser-native-child-records';
const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const TURN_COUNTS = Object.freeze(['input_tokens', 'output_tokens', 'cache_read_input_tokens']);
const CONTEXT_COUNTS = Object.freeze(['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']);

const seq = event => { try { return BigInt(String(event?.sequence_num)); } catch { return null; } };
const bySequence = (a, b) => (seq(a) < seq(b) ? -1 : seq(a) > seq(b) ? 1 : 0);
const clock = value => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));
const count = value => Number.isSafeInteger(value) && value >= 0;
const plainObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

function humanQuery(event) {
  const p = event?.payload;
  return event?.source === 'client' && p?.type === 'user' && p.shouldQuery !== false && p.parent_tool_use_id == null
    && !p.invalid_attribution && ID.test(p.uuid || '');
}
function wakeRecord(event) {
  const p = event?.payload;
  return event?.source === 'client' && p?.type === 'queued_notification' && !p.invalid_attribution && ID.test(event.event_id || '');
}
function rootResult(event) {
  const p = event?.payload;
  return event?.source === 'worker' && p?.type === 'result' && p.parent_tool_use_id == null && !p.invalid_attribution;
}
const namedQueries = p => [p.user_message_uuid, ...(Array.isArray(p.user_message_uuids) ? p.user_message_uuids : [])].filter(Boolean);

/** The stated turn counts of a (validated) usage object, or null when it states none. */
function turnCounts(usage) {
  if (!plainObject(usage)) return null;
  const out = {};
  for (const key of TURN_COUNTS) if (count(usage[key])) out[key] = usage[key];
  return Object.keys(out).length ? out : null;
}

/** Tokens the request `usage` describes the model as having seen (its context), or null. */
function contextTokens(usage) {
  if (!plainObject(usage)) return null;
  let sum = 0, stated = false;
  for (const key of CONTEXT_COUNTS) if (count(usage[key])) { sum += usage[key]; stated = true; }
  return stated && sum > 0 && Number.isSafeInteger(sum) ? sum : null;
}

/**
 * The current turn in a history (projected events in any order): its human query (the session's newest), the record that
 * opened the turn (that query, or a later wake inside it) and the turn's latest root result naming no other query when that
 * result completed (else null), or null when the history holds no human query. Shared with the Cowork browser route's bound
 * /chat pages (lib/browser_cowork_displayed_items.js), whose session's records are the same SDK records.
 */
function currentTurn(events) {
  if (!Array.isArray(events)) return null;
  const list = events.filter(e => seq(e) !== null).sort(bySequence);
  const query = list.filter(humanQuery).at(-1);
  if (!query || !clock(query.created_at)) return null;
  let opening = query, result = null;
  for (const event of list) {
    if (seq(event) <= seq(query)) continue;
    if (wakeRecord(event) && clock(event.created_at)) { opening = event; result = null; continue; }
    if (!rootResult(event)) continue;
    const named = namedQueries(event.payload);
    // A result that names queries settles one of them; one naming only another query belongs to that query.
    if (named.length && !named.includes(query.payload.uuid) && !(opening !== query && named.includes(opening.event_id))) continue;
    result = event;
  }
  const p = result?.payload;
  const completed = !!result && p.subtype === 'success' && p.is_error === false && p.terminal_reason === 'completed'
    && clock(result.created_at) && ID.test(result.event_id || '') && ID.test(p.session_id || '');
  return { query, opening, result: completed ? result : null };
}

/**
 * The current turn's result statement from the posted history window (the extension's projected events, from the
 * session's newest human query on), or null when the window holds no human query. A turn without a completed root
 * result yet yields the record with result_event_id null: the explicit empty boundary.
 */
function turnResultLevel(events, { frontendSessionId, nativeSessionId } = {}) {
  if (!Array.isArray(events) || !/^session_[A-Za-z0-9]{1,160}$/.test(frontendSessionId || '')
    || !/^cse_[A-Za-z0-9]{1,160}$/.test(nativeSessionId || '')) return null;
  const turn = currentTurn(events);
  if (!turn) return null;
  const { query, opening, result } = turn, completed = !!result;
  const p = result?.payload;
  const usage = completed ? turnCounts(projectEventStats(result)?.usage) : null;
  const cost = completed ? code.cleanResultCost(p.code_result_cost) : null;
  // A stated cost the record checks refuse (code-watch-signals.js resultCostProblem: the build's form, the amounts' range
  // and units) is unset with the check's reason, never a build list (owner decision 2026-11-06).
  const costUnset = completed && !cost && code.cleanResultCostShape(p.code_result_cost) ? code.resultCostProblem(p.code_result_cost) : null;
  return Object.freeze({ kind: TURN_RESULT_KIND, frontend_session_id: frontendSessionId, native_session_id: nativeSessionId,
    query_id: query.payload.uuid, query_sequence: String(query.sequence_num), query_at: query.created_at,
    turn_id: opening === query ? query.payload.uuid : opening.event_id, turn_sequence: String(opening.sequence_num), turn_at: opening.created_at,
    result_event_id: completed ? result.event_id : null, result_sequence: completed ? String(result.sequence_num) : null,
    result_at: completed ? result.created_at : null, sdk_session_id: completed ? p.session_id : null,
    usage: usage ? Object.freeze(usage) : null, cost: cost ? Object.freeze(cost) : null, cost_unset: costUnset });
}

const RECORD_KEYS = Object.freeze(['kind', 'frontend_session_id', 'native_session_id', 'query_id', 'query_sequence', 'query_at',
  'turn_id', 'turn_sequence', 'turn_at', 'result_event_id', 'result_sequence', 'result_at', 'sdk_session_id', 'usage', 'cost', 'cost_unset']);

/**
 * The served counterparts of a turn-result record for the session's `model`: { tokens, cost } (each null when the
 * record states none). tokens: the Desktop cloud route's usage names with their own clock; cost: the normalized
 * claude_reported_cost report (browser source), only for the session's own model, its build of the worker-build grammar
 * and its amounts inside the record checks' ranges (code-watch-signals.js resultCostProblem).
 */
function turnResultUsage(record, model) {
  const none = { tokens: null, cost: null };
  if (!plainObject(record) || record.kind !== TURN_RESULT_KIND || Object.keys(record).length !== RECORD_KEYS.length
    || !RECORD_KEYS.every(key => Object.hasOwn(record, key)) || !record.result_event_id || !clock(record.result_at)) return none;
  const counts = turnCounts(record.usage);
  const tokens = counts ? { ...counts, turn_tokens_stated_at: record.result_at } : null;
  const cost = code.cleanResultCost(record.cost);
  let report = null;
  if (cost && typeof model === 'string' && model && cost.model === model) {
    report = ReportedCost.normalize({ version: 1, source: ReportedCost.BROWSER_SOURCE, sdk_version: cost.sdk_version, unit: 'USD', basis: 'list',
      scope: 'sdk-reported-cumulative-interval-unverified', execution_account_verified: false, billing_account_verified: false,
      frontend_session_id: record.frontend_session_id, native_session_id: record.native_session_id, sdk_session_id: record.sdk_session_id,
      query_id: record.turn_id, model, query_sequence: record.turn_sequence, query_at: record.turn_at,
      result_event_id: record.result_event_id, result_sequence: record.result_sequence, stated_at: record.result_at,
      cumulative_native_field: 'total_cost_usd', cumulative_model_native_field: 'modelUsage.costUSD',
      latest_result_native_field: 'model_usage_since_last_result.costUSD', cumulative_usd: cost.cumulative_usd,
      latest_result_usd: cost.latest_result_usd });
  }
  return { tokens, cost: report };
}

/**
 * The child statements the posted history makes for the current query's lanes (lib/browser_code.js keeps them with
 * the metadata owner): each own assistant request's context occupancy and each completed Agent result's own
 * interval. `lanes` are the store's derived child lanes; `query` its nativeQueryIdentity of the post.
 */
function childStatements(events, { lanes = [], query = {} } = {}) {
  const usage = [], durations = [];
  if (!Array.isArray(events) || !query.query || !ID.test(query.sdk || '') || query.ambiguous) return { usage, durations };
  const from = (() => { try { return BigInt(query.querySequence || '0'); } catch { return null; } })();
  const lane = id => lanes.find(child => child.id === id && child.query === query.query && child.sdk_session_id === query.sdk);
  for (const raw of events) {
    const p = raw?.payload;
    if (!p || p.invalid_attribution || raw.source !== 'worker' || seq(raw) === null || from === null || seq(raw) < from
      || !ID.test(raw.event_id || '') || !clock(raw.created_at) || p.session_id !== query.sdk) continue;
    if (p.type === 'assistant' && ID.test(p.parent_tool_use_id || '') && lane(p.parent_tool_use_id)) {
      const used = contextTokens(projectEventStats(raw)?.usage);
      if (used !== null) usage.push({ event_id: raw.event_id, sequence_num: String(raw.sequence_num), agent_id: p.parent_tool_use_id,
        sdk_session_id: p.session_id, context_used_tokens: used, stated_at: raw.created_at });
    } else if (p.type === 'user' && p.parent_tool_use_id == null) {
      const result = code.projectAgentResult(raw);
      if (result?.status === 'completed' && count(result.total_duration_ms) && lane(result.tool_use_id))
        durations.push({ event_id: raw.event_id, sequence_num: String(raw.sequence_num), agent_id: result.tool_use_id,
          native_agent_id: result.native_agent_id, sdk_session_id: p.session_id, duration_ms: result.total_duration_ms, stated_at: raw.created_at });
    }
  }
  return { usage, durations };
}

/**
 * Per child lane, the served lifecycle fields its own statements carry (a Map child id -> fields): the newest own
 * context reading, and, for a lane that is done, its reported Agent-invocation interval.
 */
function childLaneFields(statements, { doneLanes = new Set() } = {}) {
  const out = new Map();
  const field = id => { if (!out.has(id)) out.set(id, {}); return out.get(id); };
  const newest = new Map();
  for (const s of Array.isArray(statements?.usage) ? statements.usage : []) {
    if (!ID.test(s?.agent_id || '') || !count(s.context_used_tokens) || !s.context_used_tokens || !clock(s.stated_at)) continue;
    const prior = newest.get(s.agent_id);
    if (!prior || bySequence(prior, s) < 0) newest.set(s.agent_id, s);
  }
  for (const [id, s] of newest) {
    const at = new Date(Date.parse(s.stated_at)).toISOString();
    Object.assign(field(id), { usage: { context_used_tokens: s.context_used_tokens, source: CHILD_SOURCE, stated_at: at },
      usage_provenance: { source: CHILD_SOURCE, native_record: 'own-assistant-usage', native_record_uuid: s.event_id,
        native_sequence: s.sequence_num, child_thread_id: id, stated_at: at } });
  }
  for (const s of Array.isArray(statements?.durations) ? statements.durations : []) {
    if (!ID.test(s?.agent_id || '') || !doneLanes.has(s.agent_id) || !count(s.duration_ms) || !clock(s.stated_at)) continue;
    const at = new Date(Date.parse(s.stated_at)).toISOString();
    Object.assign(field(s.agent_id), { reported_turn_duration_ms: s.duration_ms,
      reported_turn_duration_source: 'native-own-child-reported-turn-duration', reported_turn_duration_semantics: 'native-reported-turn-interval',
      reported_turn_duration_provenance: { source: CHILD_SOURCE, native_record: 'agent-result', native_record_uuid: s.event_id,
        native_sequence: s.sequence_num, child_thread_id: s.agent_id, native_agent_id: s.native_agent_id, parent_tool_use_id: s.agent_id,
        interval: 'Agent-invocation', stated_at: at } });
  }
  return out;
}

module.exports = { TURN_RESULT_KIND, CHILD_SOURCE, TURN_COUNTS, turnCounts, contextTokens, currentTurn, turnResultLevel, turnResultUsage,
  childStatements, childLaneFields, humanQuery, wakeRecord, rootResult, UUID };
