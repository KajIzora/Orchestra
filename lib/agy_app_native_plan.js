'use strict';

const { createHash } = require('node:crypto');
const path = require('node:path');
const { agyLocalWatchFrontendKind } = require('./agy_frontend');
const { stripUserRequestXml, rawEventMatchesWatch } = require('./live_turn_normalizer');
const { hasLane } = require('./agy_parent_invocation_reconciliation');

const SOURCE = 'agy-app-native-plan';
const STATUSES = new Set(['pending', 'in_progress', 'done']);
const MAX_ITEMS = 1000;
const MAX_BYTES = 64 * 1024;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const sha256 = value => createHash('sha256').update(value).digest('hex');

function readPlan(args) {
  const items = args?.steps;
  if (!Array.isArray(items) || !items.length || items.length > MAX_ITEMS || Object.keys(args).length !== 1) return null;
  if (items.some(item => !item || typeof item.title !== 'string' || !item.title.trim()
    || !STATUSES.has(item.status) || Object.keys(item).length !== 2)) return null;
  const bytes = JSON.stringify(items.map(({ title, status }) => [title, status]));
  if (Buffer.byteLength(bytes) > MAX_BYTES) return null;
  const active = items.find(item => item.status === 'in_progress')?.title.trim().slice(0, 160);
  return { total: items.length, done: items.filter(item => item.status === 'done').length,
    ...(active ? { active } : {}), sha256: sha256(bytes) };
}

// App 2.34.0 emits the exact native update_steps request in both callbacks.
// The shared Antigravity directory alone does not establish the app's ownership.
function ownsAppPlan(tracking) {
  const cid = tracking?.session_id;
  const transcript = tracking?.transcript_path;
  return tracking?.provider === 'gemini' && tracking.stream_optin !== false
    && UUID.test(cid || '') && typeof transcript === 'string' && path.isAbsolute(transcript)
    && transcript.endsWith(`/.gemini/antigravity/brain/${cid}/.system_generated/logs/transcript_full.jsonl`)
    && agyLocalWatchFrontendKind(tracking, { surface: '' }) === 'app';
}

function appPlanCall(row, tracking, identity, promptAt) {
  const body = row?.body;
  const tool = body?.toolCall;
  const step = body?.stepIdx;
  const phase = body?.hook_event_name;
  if (tool?.name !== 'update_steps' || !['PreToolUse', 'PostToolUse'].includes(phase)
    || body.hookEventName !== phase || !Number.isSafeInteger(step) || step <= identity.native_user_step_index
    || !/^[A-Za-z0-9_-]{1,128}$/.test(tool.id || '') || body.payload != null || body.remote_host || body.host
    || hasLane(body) || hasLane(tool) || !rawEventMatchesWatch('gemini', body, tracking)
    || body.source_kind === 'scan' || body.event_source_kind === 'scan'
    || body.agy_host_bundle_id !== 'com.google.antigravity') return null;
  const conversation = tracking.session_id;
  const transcript = tracking.transcript_path;
  const clock = body.agy_hook_source_observed_ms;
  if (body.conversationId !== conversation || body.transcriptPath !== transcript
    || ['conversation_id', 'sessionId', 'session_id'].some(key => Object.hasOwn(body, key) && body[key] !== conversation)
    || (Object.hasOwn(body, 'transcript_path') && body.transcript_path !== transcript)
    || [body, tool].some(value => ['stepIdx', 'step_index'].some(key => Object.hasOwn(value, key) && value[key] !== step))
    || body.artifactDirectoryPath !== path.dirname(path.dirname(path.dirname(transcript)))
    || typeof body.modelName !== 'string' || !body.modelName || typeof body.lastUserInput !== 'string'
    || sha256(stripUserRequestXml(body.lastUserInput)) !== identity.ring_user_sha256
    || body.agy_hook_clock_source !== 'hook-process-wall-clock' || !Number.isSafeInteger(clock) || clock < promptAt
    || !Number.isFinite(row.t_ms) || clock > row.t_ms) return null;
  const plan = readPlan(tool.args);
  return plan && { ...plan, conversation, id: tool.id, clock, phase, step, model: body.modelName, error: body.error, receipt: row.t_ms };
}

function latestOwnPlan(rows, tracking, identity, promptAt) {
  if (!identity || !Number.isFinite(promptAt) || !Array.isArray(rows)) return null;
  const before = new Map(), after = new Map();
  for (const row of rows) {
    const call = appPlanCall(row, tracking, identity, promptAt);
    if (!call) continue;
    const key = JSON.stringify([call.step, call.id]);
    const byPhase = call.phase === 'PreToolUse' ? before : after;
    if (!byPhase.has(key)) byPhase.set(key, call);
    else {
      const previous = byPhase.get(key);
      if (previous && (previous.clock !== call.clock || previous.sha256 !== call.sha256
        || previous.model !== call.model || previous.error !== call.error)) byPhase.set(key, null);
    }
  }
  let next = null;
  for (const [key, call] of after) {
    const pre = before.get(key);
    if (call && pre && call.error === '' && pre.sha256 === call.sha256 && pre.model === call.model && pre.clock <= call.clock
      && (!next || call.clock > next.clock)) next = call;
  }
  if (!next) return null;
  return { kind: 'todo', abs_ms: next.receipt, total: next.total, done: next.done, ...(next.active ? { active: next.active } : {}),
    native_todo_source: SOURCE, native_todo_cid: next.conversation, native_todo_step_index: next.step,
    native_tool_call_id: next.id, native_todo_content_sha256: next.sha256,
    native_todo_stated_at: new Date(next.clock).toISOString() };
}

module.exports = { SOURCE, readPlan, ownsAppPlan, latestOwnPlan };
