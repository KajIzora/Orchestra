'use strict';

// Served shape of `native_schedules` (displayed item native_schedules, lib/live_feed_stats.js): the scheduled
// tasks a native app states for the bound conversation or thread, read at serve time by one of two sources:
//   chatgpt-scheduled-tasks-cache  lib/chatgpt_scheduled_tasks_cache.js — ChatGPT desktop Chat and Work cloud
//                                  ("Scheduled" tasks; the app's own HTTP-cache entries of backend-api/automations)
//   codex-heartbeat-automations    lib/codex_heartbeat_automations.js — ChatGPT Work local and Codex Desktop (Codex
//                                  heartbeat automations bound to the thread; ~/.codex/automations + the scheduler row)
//   agy-schedule-steps             lib/agy_native_schedules.js — Antigravity app, CLI and IDE (the conversation's own
//                                  RUNNING `schedule` timer steps in its conversation DB)
//   grok-scheduler-updates         lib/grok_native_schedules.js — Grok CLI (the session's own scheduler records in its
//                                  updates.jsonl, while the grok process that created them runs)
//   code-browser-send-later        lib/browser_code_scheduled_wakes.js — Claude Code in the browser (the session's own send_later
//                                  calls not yet delivered, from its durable history; the fire time only from the call's own
//                                  receipt under the body opt-in, else 'unknown' with no_next_run; schedule 'recurring' and
//                                  one_shot false where the trigger's latest record states a cron expression)
//   cowork-browser-send-later      the same, for a browser Cowork session (a bound /chat page or a /cowork page)
//
//   native_schedules = { source, platform, binding, account_binding, account_id_sha256?,
//                        pending_count, observed_at, tasks: [task], tasks_truncated?, source_status? }
//   task = { task_id, title, native_state, state_reason?, schedule, frequency?, one_shot?, next_run_at?, run_at?,
//            last_run_at?, updated_at, observed_at, executor, thread_mode, generation_sha256, owning_child_id? }
//   owning_child_id  the sub-agent lane that set the schedule, where the source states it (the child's conversation id
//                  for Antigravity or the Agent tool_use id for send_later); absent for the main agent's own (Kaj, 2026-11-09:
//                  the row's detail names the owner where the source states it).
//
//   native_state   'active' (enabled, a future run is scheduled: pending), 'paused', 'completed' (no future run),
//                  or 'unknown' (the record no longer proves its state: its run came due after it was observed,
//                  a newer complete native list no longer shows it in that state, or no next run is recorded).
//   pending_count  how many known tasks are 'active'. It may exceed the listed tasks only when tasks_truncated.
//   source_status 'incomplete' when one or more Antigravity ownership or timer sources could not be read. An empty
//                 incomplete list has no known timers and its observed_at is the start of the source check.
//   observed_at    each task: the record's own time (the cache entry's HTTP Date for the ChatGPT cache; the
//                  scheduler record's newest own clock for Work local and Codex Desktop; the timer step's RUNNING
//                  transition for Antigravity; the scheduler's created record for Grok CLI). Top level: the oldest
//                  task observation.
//
// Nothing here reads a file; this only admits a fully qualified value (anything else is null, never partial).

const SOURCES = Object.freeze({
  // Own root session-memory census and source-bound next-run reports, including
  // the local Desktop one-shot creation result before its root Stop.
  'claude-cli-session-crons': Object.freeze({ platforms: ['claude-cli','claude-code-desktop'], binding: 'native-session-cron-list',
    accountBindings: ['session-store'], executor: 'local', threadMode: 'session' }),
  'chatgpt-scheduled-tasks-cache': Object.freeze({ platforms: ['chatgpt-chat', 'chatgpt-work-cloud'],
    binding: 'automation-conversation-id', accountBindings: ['conversation-catalog-account'], executor: 'cloud',
    threadMode: 'existing_chat' }),
  'codex-heartbeat-automations': Object.freeze({ platforms: ['chatgpt-work', 'codex-desktop'], binding: 'heartbeat-target-thread',
    accountBindings: ['automation-owner', 'local-unowned'], executor: 'local', threadMode: 'heartbeat' }),
  'agy-schedule-steps': Object.freeze({ platforms: ['agy-app', 'agy-cli', 'agy-ide'], binding: 'schedule-step-conversation',
    accountBindings: ['conversation-store'], executor: 'local', threadMode: 'timer', childOwner: 'agy-conversation' }),
  'grok-scheduler-updates': Object.freeze({ platforms: ['grok-cli'], binding: 'scheduler-session-record',
    accountBindings: ['session-store'], executor: 'local', threadMode: 'detached_subagent' }),
  // A Code browser session's own scheduled messages (send_later): they run on the cloud worker, into the same session.
  'code-browser-send-later': Object.freeze({ platforms: ['claude-code-browser'], binding: 'session-send-later-call',
    accountBindings: ['session-store'], executor: 'cloud', threadMode: 'session', childOwner: true }),
  // A browser Cowork session's own (a bound /chat page's or a /cowork page's): the same calls, the same reading.
  'cowork-browser-send-later': Object.freeze({ platforms: ['claude-cowork-browser'], binding: 'session-send-later-call',
    accountBindings: ['session-store'], executor: 'cloud', threadMode: 'session', childOwner: true }),
});
const STATES = new Set(['active', 'paused', 'completed', 'unknown']);
const STATE_REASONS = new Set(['run_due', 'superseded_by_newer_list', 'no_next_run']);
const MAX_TASKS = 10;
const MAX_PENDING = 1000;
const MAX_TITLE = 200;
const MAX_SCHEDULE = 500;
const SHA256 = /^[a-f0-9]{64}$/;
const TASK_ID = /^[A-Za-z0-9._-]{1,128}$/;
const CHILD_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const { AGY_CONVERSATION_ID } = require('./agy_pseudonym_ids');
const AGY_ROOT_TASK = /^task-\d+$/;
const AGY_CHILD_TASK = /^(.+)\.task-\d+$/;
const FREQUENCY = /^[a-z][a-z_]{0,31}$/;

const object = value => !!value && typeof value === 'object' && !Array.isArray(value);

/** The exact ISO form of a stated time, or ''. */
function isoOf(value) {
  if (typeof value !== 'string' || !value) return '';
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : '';
}

function boundedText(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return text && text.length <= max ? text : '';
}

function normalizeTask(raw, spec) {
  if (!object(raw)) return null;
  const taskId = typeof raw.task_id === 'string' && TASK_ID.test(raw.task_id) ? raw.task_id : '';
  const title = boundedText(raw.title, MAX_TITLE);
  const schedule = boundedText(raw.schedule, MAX_SCHEDULE);
  const updatedAt = isoOf(raw.updated_at);
  const observedAt = isoOf(raw.observed_at);
  if (!taskId || !title || !schedule || !updatedAt || !observedAt || !STATES.has(raw.native_state)
    || raw.executor !== spec.executor || raw.thread_mode !== spec.threadMode
    || typeof raw.generation_sha256 !== 'string' || !SHA256.test(raw.generation_sha256)) return null;
  const out = { task_id: taskId, title, native_state: raw.native_state };
  if (raw.state_reason !== undefined) {
    if (raw.native_state !== 'unknown' || !STATE_REASONS.has(raw.state_reason)) return null;
    out.state_reason = raw.state_reason;
  } else if (raw.native_state === 'unknown') return null;
  out.schedule = schedule;
  if (raw.frequency !== undefined) {
    if (typeof raw.frequency !== 'string' || !FREQUENCY.test(raw.frequency)) return null;
    out.frequency = raw.frequency;
  }
  if (raw.one_shot !== undefined) {
    if (typeof raw.one_shot !== 'boolean') return null;
    out.one_shot = raw.one_shot;
  }
  for (const key of ['next_run_at', 'run_at', 'last_run_at']) {
    if (raw[key] === undefined) continue;
    const at = isoOf(raw[key]);
    if (!at) return null;
    out[key] = at;
  }
  // An active task states the run it is waiting for.
  if (raw.native_state === 'active' && !out.next_run_at && !out.run_at) return null;
  Object.assign(out, { updated_at: updatedAt, observed_at: observedAt, executor: spec.executor,
    thread_mode: spec.threadMode, generation_sha256: raw.generation_sha256 });
  if (raw.owning_child_id !== undefined) {
    if (!spec.childOwner || typeof raw.owning_child_id !== 'string' || !CHILD_ID.test(raw.owning_child_id)) return null;
    out.owning_child_id = raw.owning_child_id;
  }
  if (spec.childOwner === 'agy-conversation') {
    const owner = out.owning_child_id;
    if (owner ? !AGY_CONVERSATION_ID.test(owner) || AGY_CHILD_TASK.exec(taskId)?.[1] !== owner : !AGY_ROOT_TASK.test(taskId)) return null;
  }
  return out;
}

/** lib/live_feed_stats.js normalizeStats for `native_schedules`: the qualified value, or null. */
function normalizeNativeSchedules(raw) {
  if (!object(raw)) return null;
  if (raw.source === 'claude-cli-session-crons') {
    try { return structuredClone(require('./claude_native_schedules').validateServed(raw)); } catch { return null; }
  }
  const source = Object.hasOwn(SOURCES, raw.source) ? SOURCES[raw.source] : null;
  // An SSH reading names its host or the ssh route: refused (SSH tracking was removed); a local reading names neither.
  const remote = ['host', 'execution_route'].some(key => Object.hasOwn(raw, key));
  if (remote) return null;
  const spec = source;
  if (!spec || !spec.platforms.includes(raw.platform) || raw.binding !== spec.binding
    || !spec.accountBindings.includes(raw.account_binding)) return null;
  if (raw.account_id_sha256 !== undefined && (typeof raw.account_id_sha256 !== 'string' || !SHA256.test(raw.account_id_sha256))) return null;
  // The conversation's catalog account is the binding itself on the ChatGPT cache route.
  if (raw.account_binding === 'conversation-catalog-account' && raw.account_id_sha256 === undefined) return null;
  const agySource = raw.source === 'agy-schedule-steps';
  const incomplete = agySource && raw.source_status === 'incomplete';
  if (agySource && raw.source_status !== undefined && !incomplete) return null;
  if (!Array.isArray(raw.tasks) || (!raw.tasks.length && !incomplete) || raw.tasks.length > MAX_TASKS) return null;
  const tasks = raw.tasks.map(task => normalizeTask(task, spec));
  if (tasks.some(task => !task) || new Set(tasks.map(task => task.task_id)).size !== tasks.length) return null;
  const active = tasks.filter(task => task.native_state === 'active').length;
  const truncated = raw.tasks_truncated === true;
  if ((raw.tasks_truncated !== undefined && typeof raw.tasks_truncated !== 'boolean') || (truncated && !tasks.length)) return null;
  const pending = raw.pending_count;
  if (!Number.isSafeInteger(pending) || pending < active || pending > MAX_PENDING || (!truncated && pending !== active)) return null;
  const observedAt = isoOf(raw.observed_at);
  const oldest = tasks.map(task => task.observed_at).sort()[0];
  if (!observedAt || (tasks.length && observedAt !== oldest)) return null;
  const out = { source: raw.source, platform: raw.platform, binding: raw.binding, account_binding: raw.account_binding };
  if (raw.account_id_sha256 !== undefined) out.account_id_sha256 = raw.account_id_sha256;
  Object.assign(out, { pending_count: pending, observed_at: observedAt, tasks });
  if (truncated) out.tasks_truncated = true;
  if (incomplete) out.source_status = 'incomplete';
  return out;
}

/** The oldest observation among served tasks (the whole set holds "as of" no later than that). */
function oldestObservedAt(tasks) {
  return tasks.map(task => task.observed_at).sort()[0] || '';
}

module.exports = { SOURCES, MAX_TASKS, MAX_TITLE, MAX_SCHEDULE, normalizeNativeSchedules, oldestObservedAt, isoOf };
