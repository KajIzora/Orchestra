'use strict';

// Decoders for owned native acquisitions, not transcript/default-model calculators. The caller
// must bind its actual source/process/channel, and a query for turn-scoped observations.
// No registration, disk, network, provider call or lifecycle mutation occurs in this module.
const BINDING_KEYS = Object.freeze([
  'platform', 'remote_host', 'source_id', 'source_epoch', 'session_id', 'query_id',
  'model', 'native_surface', 'native_version', 'native_sha256',
  'process_id', 'process_start', 'cwd', 'root', 'query_sha256',
]);
const object = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value) => typeof value === 'string' && value.trim() === value && value.length > 0;
const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const parent = (value) => object(value) && value.parent_tool_use_id == null
  && value.parent_agent_id == null && value.agentId == null && value.agent_id == null
  && value.isSidechain !== true && value.isApiErrorMessage !== true
  && value.teamName == null && value.origin?.kind !== 'task-notification';
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;

function qualifiedObservation(observation, current, { nowMs, maxAgeMs } = {}, loaded = false) {
  if (!object(observation) || !object(observation.binding) || !object(current)
      || current.consent !== true || observation.binding.consent !== true
      || current.source_available !== true || observation.binding.source_available !== true) return null;
  if (!['claude-code', 'claude-code-plugin'].includes(current.platform)) return null;
  if (typeof current.remote_host !== 'string' || current.remote_host.trim() !== current.remote_host) return null;
  const keys = loaded ? BINDING_KEYS.filter(key => !['query_id', 'query_sha256'].includes(key)) : BINDING_KEYS;
  if (loaded && ['query_id', 'query_sha256'].some(key => Object.hasOwn(current, key) || Object.hasOwn(observation.binding, key))) return null;
  if (!keys.every((key) => observation.binding[key] === current[key])) return null;
  if (!keys.filter((key) => !['remote_host', 'process_id'].includes(key)).every((key) => text(current[key]))) return null;
  if (!positiveInteger(current.process_id) || (!loaded && !hash(current.query_sha256))) return null;
  if (!hash(current.native_sha256) || !hash(observation.raw_sha256)) return null;
  // observed_at is the collector's receipt time, not a fabricated native measurement timestamp.
  const observedMs = Date.parse(observation.observed_at);
  if (!Number.isFinite(observedMs) || new Date(observedMs).toISOString() !== observation.observed_at
      || !Number.isFinite(nowMs) || !Number.isFinite(maxAgeMs) || maxAgeMs < 0
      || observedMs > nowMs || nowMs - observedMs > maxAgeMs) return null;
  return observation.binding;
}

function stats(window, model, source, observedAt, used) {
  return { model, usage: { ...(used == null ? {} : { context_used_tokens: used }),
    context_window_tokens: window, source, stated_at: observedAt } };
}

/** A native register(on) callback's before/after companions around $.session.usage() (no args). */
function decodeClaudeFunctionWindow(observation, current, timing) {
  if (observation?.event_name === 'session.context') return decodeLoadedSessionWindow(observation, current, timing);
  const binding = qualifiedObservation(observation, current, timing);
  if (!binding || observation.source_kind !== 'claude-function-hook'
      || observation.event_name !== 'turn.complete' || !parent(observation.event)
      || observation.turn_id !== binding.query_id
      || observation.event.reason !== 'answer' || observation.event.isAborted !== false
      || observation.response_model !== binding.model
      || observation.event.turnId !== binding.query_id
      || observation.turn_start?.turnId !== binding.query_id
      || observation.turn_start?.text_sha256 !== binding.query_sha256) return null;
  const before = observation.native_before;
  const after = observation.native_after;
  if (!object(before) || !object(after)) return null;
  for (const row of [before, after]) {
    if (row.id !== binding.session_id || row.model !== binding.model
        || row.surface !== binding.native_surface || row.version !== binding.native_version
        || !positiveInteger(row.turns) || row.cwd !== binding.cwd || row.root !== binding.root
        || row.root_user_sha256 !== binding.query_sha256 || row.has_root_assistant !== true) return null;
  }
  if (before.turns !== after.turns) return null;
  const window = observation.context?.window;
  const used = observation.context?.tokens;
  if (!positiveInteger(window) || !positiveInteger(used)) return null;
  return stats(window, binding.model, 'claude-function-hook-context-observed', observation.observed_at, used);
}

// Field-only reading of the bound loaded session for its configured model. The SDK
// projection has no original human UUID/origin; its digest is only a stability control.
function decodeLoadedSessionWindow(observation, current, timing) {
  const binding = qualifiedObservation(observation, current, timing, true);
  if (!binding || binding.platform !== 'claude-code' || binding.native_surface !== 'terminal'
      || observation.source_kind !== 'claude-function-hook'
      || observation.context_scope !== 'current-loaded-session'
      || !parent(observation.startup) || observation.startup.cwd !== binding.cwd
      || observation.startup.surface !== 'terminal' || observation.startup.isInteractive !== true
      || ['event', 'turn_id', 'turn_start', 'response_model'].some(key => Object.hasOwn(observation, key))) return null;
  const before = observation.native_before, after = observation.native_after;
  for (const row of [before, after]) {
    if (!object(row) || row.id !== binding.session_id || row.model !== binding.model
        || row.surface !== binding.native_surface || row.version !== binding.native_version
        || row.cwd !== binding.cwd || row.root !== binding.root
        || !Number.isSafeInteger(row.turns) || row.turns < 0
        || !Number.isSafeInteger(row.message_count) || row.message_count < 0 || !hash(row.messages_sha256)
        || ['root_user_sha256', 'has_root_assistant'].some(key => Object.hasOwn(row, key))) return null;
  }
  if (before.turns !== after.turns || before.message_count !== after.message_count
      || before.messages_sha256 !== after.messages_sha256) return null;
  const used = observation.context?.tokens, window = observation.context?.window;
  if (!positiveInteger(used) || !positiveInteger(window)) return null;
  return stats(window, binding.model, 'claude-function-hook-loaded-context-observed', observation.observed_at, used);
}

/** A literal full native plugin result, with channel-bound init, submitted user and own assistant. */
function decodeClaudePluginResultWindow(observation, current, timing) {
  const binding = qualifiedObservation(observation, current, timing);
  if (!binding || binding.platform !== 'claude-code-plugin'
      || binding.native_surface !== 'claude-vscode'
      || observation.source_kind !== 'claude-plugin-io-message') return null;
  const init = observation.init;
  const query = observation.query_input;
  const assistant = observation.assistant;
  const result = observation.result;
  if (!parent(init) || init.type !== 'system' || init.subtype !== 'init'
      || init.session_id !== binding.session_id
      || !parent(query) || query.type !== 'user' || query.uuid !== binding.query_id
      || query.message?.role !== 'user'
      || (query.session_id != null && query.session_id !== binding.session_id)
      || !parent(assistant) || assistant.type !== 'assistant'
      || assistant.parent_tool_use_id !== null || assistant.session_id !== binding.session_id
      || assistant.message?.model !== binding.model
      || !parent(result) || result.type !== 'result' || result.session_id !== binding.session_id
      || result.user_message_uuid !== binding.query_id || !positiveInteger(result.num_turns)
      || !object(result.modelUsage) || observation.query_sha256 !== binding.query_sha256) return null;
  // Exact model only. Native aliases can be added only with separate literal alias proof;
  // suffix removal, one-entry fallback, cumulative child usage and maxOutputTokens are unsafe.
  if (!Object.hasOwn(result.modelUsage, binding.model)) return null;
  const entry = result.modelUsage[binding.model];
  if (!object(entry) || !positiveInteger(entry.contextWindow)) return null;
  return stats(entry.contextWindow, binding.model, 'claude-plugin-result-window-observed', observation.observed_at);
}

module.exports = { BINDING_KEYS, decodeClaudeFunctionWindow, decodeClaudePluginResultWindow };
