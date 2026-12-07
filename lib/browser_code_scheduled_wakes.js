'use strict';

/*
 * Claude Code in the browser: the session's own self-scheduled wakes (displayed item native_schedules, served as
 * lifecycle.native_schedules beside the lifecycle; lib/native_schedules.js source SOURCE) and the wakes the served hold
 * policy holds a settle for: only those whose next fire the row serves (lib/browser_code_hold_policy.js WAKE-UPS).
 *
 * SOURCE  The session's complete durable history the Code store holds (/v1/code/sessions/<id>/events, posted
 *         structurally by the page observer):
 *   CALL      an assistant tool_use of the worker's send_later tool (mcp__claude-code-remote__send_later; the page has
 *             also shown it as mcp__Claude_Code_Remote__send_later) and the same lane's tool_result for it that is not an
 *             error: the wake is scheduled.
 *   DELIVERY  a client queued_notification (the scheduled delivery the shared notification rule opens the wake's own
 *             turn at). Deliveries take the scheduled calls in order (the earliest still-pending call first): the
 *             structural records name no trigger, so which call a delivery answers is that order, never inferred from
 *             text. A delivery with no pending call before it delivers nothing scheduled here.
 *   TIME      the call's own receipt states when it fires ({fire_at, now, trigger_id}, the tool result's text, live
 *             R9/R10 2026-11-04), and the page sends that text only under the user's explicit body opt-in. With it the
 *             wake is 'active' with next_run_at = fire_at (the "wakes at" time); without it the wake is still pending
 *             natively but its time is not stated ('unknown', state_reason 'no_next_run'), never guessed from a delay.
 *   CHANGE    the worker's own update_trigger and delete_trigger calls (mcp__claude-code-remote__update_trigger and
 *             __delete_trigger, listed beside send_later in every retained init's tools; live 2026-11-10, private probes
 *             code-WK1-trigger and code-WK2-trigger: a delete's input {trigger_id}, an update's {run_once_at, trigger_id}; an
 *             update's result is the trigger record, {trigger: {id, name, cron_expression, enabled, next_run_at, created_at,
 *             updated_at, ..., run_once_at, ended_reason, created_via, suspension_reason, ...}}, and a delete's is that record followed
 *             by a line of prose saying it no longer applies), read as the receipt is: a call that is not an error names a trigger by
 *             its native trigger_id, in its input (the call's one-line detail, the input as JSON, which the page sends only under the
 *             body opt-in) or else in its own receipt (a result that is one JSON object: a delete's record and prose name nothing),
 *             and the wake whose receipt states that trigger_id is changed at that call's result: a delete ends it (it leaves the
 *             list and holds nothing, and no later delivery is taken as its own); an update's record states the trigger as it now is
 *             (triggerState): its time is the record's next_run_at when that is after the record's own updated_at, else not stated
 *             (an earlier time is never kept); a record stating the trigger disabled (enabled false), ended or suspended (a
 *             non-empty ended_reason or suspension_reason) does not fire, so the wake is not pending while that is its latest
 *             record (it leaves the list, holds nothing and takes no delivery; an update whose record states it enabled again
 *             brings it back); a record stating a cron_expression repeats, so the wake is listed as recurring (schedule
 *             'recurring', one_shot false: the board marks it repeating) at its next fire, holds nothing (recurring schedules are
 *             never held) and takes no delivery (a repeating trigger's fires are not told apart from a one-shot wake's delivery:
 *             with both pending, a delivery is taken as the one-shot wake's). A result the page cut before its end (Chat Watch
 *             0.9.52 and earlier sent at most 2000 characters of any result, and the record states the wake's message twice, so a
 *             message longer than about 390 characters cut it) states no record: the wake's time is then not stated and its other
 *             state as its latest record left it. From Chat Watch 0.9.53 the page sends a trigger record as its id, next_run_at,
 *             updated_at, enabled, ended_reason, suspension_reason and cron_expression only (code-watch-signals.js
 *             projectTriggerRecord), so a record of any length is read. Without the body opt-in nothing binds a change: the records
 *             state each trigger call's name, its tool_use id, its lane and whether its result was an error, but neither the
 *             trigger it names (its input) nor the trigger a send_later scheduled (its receipt), so such a wake stays listed,
 *             its time not stated, until its delivery. A change naming a trigger no pending wake here states (another session's
 *             routine) changes nothing, and a call whose input and receipt name two triggers binds none.
 * A wake leaves the list at its delivery, its delete, or an update stating it does not fire. Nothing here reads a file, the page
 * or the network.
 */

const crypto = require('node:crypto');

const SOURCE = 'code-browser-send-later';
const PLATFORM = 'claude-code-browser';
// The browser Cowork route's own (a bound /chat page's or a /cowork page's session): the same calls, read the same way.
const COWORK_SOURCE = 'cowork-browser-send-later';
const COWORK_PLATFORM = 'claude-cowork-browser';
const SOURCES = Object.freeze([SOURCE, COWORK_SOURCE]);
const BINDING = 'session-send-later-call';
const SEND_LATER = /^mcp__claude[-_]code[-_]remote__send_later$/i;
// The worker's own calls that change a trigger it created (the same claude-code-remote server's tools).
const UPDATE_TRIGGER = /^mcp__claude[-_]code[-_]remote__update_trigger$/i;
const DELETE_TRIGGER = /^mcp__claude[-_]code[-_]remote__delete_trigger$/i;
const TRIGGER_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const TITLE = 'Scheduled message';
const SCHEDULE = 'once';
// A trigger whose latest record states a cron_expression (CHANGE above): it repeats. Its expression itself is never served.
const RECURRING = 'recurring';
const ID = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_TASKS = 10;

const seq = event => Number(event?.sequence_num);
const blocks = event => Array.isArray(event?.payload?.message?.content) ? event.payload.message.content : [];
const iso = value => { const ms = Date.parse(value || ''); return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : ''; };

// A receipt clock is an ISO-8601 instant and nothing else (the native receipt states "2026-11-04T14:12:00Z"): Date.parse alone accepts
// strings carrying free text ("dentist Nov 3 2026"), which a sanitized copy would otherwise bank word for word.
// A send_later receipt is one short line; an update result states the whole trigger record, its stored message twice.
const RECEIPT_MAX = 65536;
const RECEIPT_CLOCK = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const receiptClock = value => typeof value === 'string' && RECEIPT_CLOCK.test(value) ? iso(value) : '';
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
// A record field the native states as a non-empty string (a reason, a cron expression): only whether it is stated is read.
const stated = value => typeof value === 'string' && value.trim() !== '';

/** A consented body that is one JSON object (a receipt, a trigger record, a call's input detail), or null. */
function jsonObject(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > RECEIPT_MAX) return null;
  try { const value = JSON.parse(text); return object(value) ? value : null; } catch { return null; }
}

/**
 * What a consented tool result states of its trigger (CHANGE above): a send_later receipt ({fire_at, now, trigger_id}) or a trigger
 * record ({trigger: {id, next_run_at, updated_at, enabled, ended_reason, suspension_reason, cron_expression, ...}}), as { trigger_id,
 * fire_at, now, fires, recurring }: fire_at its next fire as an ISO instant when that is after its own clock (now), else ''; fires false
 * when a record states the trigger disabled, ended or suspended; recurring when a record states a cron_expression. Null when the text
 * is neither shape with a trigger id of its own (prose, a record the page cut, a record followed by prose).
 */
function triggerState(text) {
  const value = jsonObject(text);
  if (!value) return null;
  const record = object(value.trigger) ? value.trigger : null;
  const id = record ? record.id : value.trigger_id;
  if (typeof id !== 'string' || !TRIGGER_ID.test(id)) return null;
  const fire = receiptClock(record ? record.next_run_at : value.fire_at), now = receiptClock(record ? record.updated_at : value.now);
  return { trigger_id: id, fire_at: fire && now && Date.parse(fire) > Date.parse(now) ? fire : '', now,
    fires: !record || record.enabled !== false && !stated(record.ended_reason) && !stated(record.suspension_reason),
    recurring: !!record && stated(record.cron_expression) };
}
/**
 * The receipt's canonical clocks, from the consented tool result text only: { fire_at, now, trigger_id } with both clocks as ISO
 * instants (fire after now) for a send_later receipt ({fire_at, now, trigger_id}) or a trigger record of a one-shot trigger that fires
 * (triggerState), else null.
 */
function receiptClocks(text) {
  const state = triggerState(text);
  return state && state.fire_at && state.fires && !state.recurring ? { fire_at: state.fire_at, now: state.now, trigger_id: state.trigger_id } : null;
}
/** The receipt's fire time, or ''. */
function receiptFireAt(text) {
  return receiptClocks(text)?.fire_at || '';
}

/** A JSON object's trigger_id, from a consented body (a call's one-line input detail, or a receipt's text), or ''. */
function statedTriggerId(text) {
  const value = jsonObject(text);
  if (!value) return '';
  // An update's result names its trigger inside the trigger record (triggerState).
  const id = typeof value.trigger_id === 'string' ? value.trigger_id : object(value.trigger) ? value.trigger.id : '';
  return typeof id === 'string' && TRIGGER_ID.test(id) ? id : '';
}
/**
 * The trigger an update_trigger or delete_trigger call names (CHANGE above), from the consented bodies only: its input's trigger_id (the
 * call's own detail) or its receipt's; '' when neither states one, or when the two name different triggers.
 */
function changedTrigger(content, change) {
  const input = statedTriggerId(content?.[change.call_event_id]?.tools?.[change.tool_use_id]?.detail);
  const receipt = statedTriggerId(content?.[change.result_event_id]?.results?.[change.tool_use_id]?.text);
  return input && receipt && input !== receipt ? '' : input || receipt;
}

// A wake's trigger state at native sequence `at` (the latest record an update stated before it; Infinity: its latest): { fires,
// recurring }, a send_later's own (it fires once) while no update's record stated one.
function stateAt(call, at = Infinity) {
  let state = { fires: true, recurring: false };
  for (const s of Array.isArray(call?.states) ? call.states : []) if (s.sequence < at) state = s;
  return state;
}
// A wake a delivery may be: one that fires once (a repeating trigger's fires are not told apart from it, CHANGE above).
const deliverable = call => { const state = stateAt(call); return state.fires !== false && state.recurring !== true; };

/**
 * The history's scheduled wakes in native order, with the trigger changes the consented `content` binds (CHANGE above; none without
 * it): { calls: [call], deliveries: [delivery], changes: [change], pending: [call] }, each call { tool_use_id, call_event_id,
 * call_sequence, result_event_id, result_sequence, scheduled_at, parent, trigger_id (its receipt's, '' when not disclosed), delivered_by,
 * deleted_by, deleted_sequence, updated_by, updated_sequence, updated_at, fire_at (the time an update's record states, '' when it states
 * none; absent while no update changed it), states (each update's record that stated the trigger: { sequence, fires, recurring }) };
 * each change { kind ('update' | 'delete'), tool_use_id, ..., trigger_id, call (the wake it changed, or null) }. A delivery takes the
 * earliest call still pending that fires once: neither delivered nor deleted before it, its latest record before it (if any) stating a
 * trigger that fires and does not repeat. `pending` lists the calls neither delivered nor deleted whose latest record (if any) states a
 * trigger that fires.
 */
function scheduledWakes(events, content = null) {
  const bodies = content && typeof content === 'object' && !Array.isArray(content) ? content : {};
  const ordered = (Array.isArray(events) ? events : []).filter(e => Number.isSafeInteger(seq(e)))
    .slice().sort((a, b) => seq(a) - seq(b));
  const launched = new Map(), calls = [], deliveries = [], changes = [];
  const kindOf = name => SEND_LATER.test(name) ? 'schedule' : UPDATE_TRIGGER.test(name) ? 'update' : DELETE_TRIGGER.test(name) ? 'delete' : '';
  for (const event of ordered) {
    const p = event.payload || {};
    if (p.invalid_attribution) continue;
    if (event.source === 'worker' && p.type === 'assistant') {
      for (const block of blocks(event)) {
        const kind = block?.type === 'tool_use' ? kindOf(block.name || '') : '';
        if (kind && ID.test(block.id || '') && !launched.has(block.id)) launched.set(block.id, { event, kind, parent: p.parent_tool_use_id ?? null, done: false });
      }
    } else if (event.source === 'worker' && p.type === 'user') {
      for (const block of blocks(event)) {
        const call = block?.type === 'tool_result' ? launched.get(block.tool_use_id) : null;
        if (!call || call.done || (p.parent_tool_use_id ?? null) !== call.parent) continue;
        call.done = true;
        if (block.is_error === true) continue;
        const record = { tool_use_id: block.tool_use_id, call_event_id: call.event.event_id, call_sequence: seq(call.event),
          result_event_id: event.event_id, result_sequence: seq(event), parent: call.parent };
        if (call.kind === 'schedule') {
          calls.push({ ...record, scheduled_at: iso(event.created_at),
            trigger_id: receiptClocks(bodies[event.event_id]?.results?.[block.tool_use_id]?.text)?.trigger_id || '',
            delivered_by: null, deleted_by: null, updated_by: null, states: [] });
          continue;
        }
        const trigger = changedTrigger(bodies, record);
        // The wake still pending whose own receipt states that trigger (the latest, should a trigger id ever be stated twice); one whose
        // latest record states it does not fire is still that trigger's, so an update stating it enabled again finds it.
        const target = trigger ? calls.filter(c => c.trigger_id === trigger && c.delivered_by === null && c.deleted_by === null).at(-1) : null;
        changes.push({ ...record, kind: call.kind, trigger_id: trigger, call: target ? target.tool_use_id : null });
        if (!target) continue;
        if (call.kind === 'delete') Object.assign(target, { deleted_by: event.event_id, deleted_sequence: seq(event) });
        else {
          // The trigger as the update's own record states it (triggerState): its time, or none; whether it fires; whether it repeats. A
          // result that states no record of that trigger (cut, prose) leaves the time not stated and the rest as the latest record left it.
          const state = triggerState(bodies[event.event_id]?.results?.[block.tool_use_id]?.text), at = iso(event.created_at);
          const own = !!state && state.trigger_id === trigger;
          Object.assign(target, { updated_by: event.event_id, updated_sequence: seq(event), updated_at: at, fire_at: own && at ? state.fire_at : '' });
          if (own) target.states.push({ sequence: seq(event), fires: state.fires, recurring: state.recurring });
        }
      }
    } else if (event.source === 'client' && p.type === 'queued_notification') {
      const delivery = { event_id: event.event_id, sequence: seq(event), delivered_at: iso(event.created_at) };
      const call = calls.find(c => c.delivered_by === null && c.deleted_by === null && c.result_sequence < delivery.sequence && deliverable(c));
      if (call) { call.delivered_by = delivery.event_id; delivery.call = call.tool_use_id; }
      deliveries.push(delivery);
    }
  }
  return { calls, deliveries, changes, pending: calls.filter(c => c.delivered_by === null && c.deleted_by === null && stateAt(c).fires !== false) };
}

/**
 * The scheduled wakes still pending at native sequence `at` (scheduled before it, neither delivered nor deleted before it, its latest
 * record before it, if any, stating a trigger that fires).
 */
function pendingAt(wakes, at) {
  const deliveredAt = new Map((wakes?.deliveries || []).filter(d => d.call).map(d => [d.call, d.sequence]));
  return (wakes?.calls || []).filter(c => c.result_sequence < at && !(deliveredAt.get(c.tool_use_id) < at) && !(c.deleted_sequence < at)
    && stateAt(c, at).fires !== false);
}
/** How many scheduled wakes are still pending at native sequence `at` (pendingAt). */
function wakesPendingAt(wakes, at) {
  return pendingAt(wakes, at).length;
}
/**
 * The fire time the row serves for a scheduled call ("wakes at"), from the consented `content` only: the time its latest update's record
 * states when an update changed it (CHANGE above; '' when that record states none, or the result states no record), else its own
 * receipt's; '' when the row does not serve one: no receipt disclosed (no body opt-in), a receipt that states no fire time, or a result
 * record with no clock of its own (the served reading below dates every task by it).
 */
function callFireAt(call, content) {
  if (call?.updated_by) return call.fire_at || '';
  return call?.scheduled_at ? receiptFireAt(content?.[call.result_event_id]?.results?.[call.tool_use_id]?.text) : '';
}
/**
 * How many of the wakes pending at native sequence `at` have their next fire served (callFireAt): the wakes a settle at `at` is
 * held for (lib/browser_code_hold_policy.js WAKE-UPS). A wake whose time the row does not state holds nothing, and neither does a deleted
 * one, whenever the delete, nor one whose latest record states a trigger that does not fire or repeats (recurring schedules are never
 * held), whenever the update: the records that state it end the ordinary settle the wake was holding.
 */
function wakesWithServedFireAt(wakes, at, content) {
  return pendingAt(wakes, at).filter(call => !call.deleted_by && deliverable(call) && callFireAt(call, content)).length;
}

/**
 * The served native_schedules value (lib/native_schedules.js shape) for one Code session's history, or null when no
 * wake is pending. `content` is the store's opt-in content records (empty without the body consent).
 */
function codeBrowserScheduledWakes(history, { source = SOURCE, platform = PLATFORM } = {}) {
  if (!history || !Array.isArray(history.events)) return null;
  const content = history.content && typeof history.content === 'object' ? history.content : {};
  const { pending } = scheduledWakes(history.events, content);
  if (!pending.length) return null;
  const all = pending.map(call => {
    // A trigger whose latest record states a cron_expression repeats: listed as recurring at its next fire (the board marks it repeating).
    const fireAt = callFireAt(call, content), recurring = stateAt(call).recurring === true;
    const observedAt = call.scheduled_at, updatedAt = call.updated_by ? call.updated_at || observedAt : observedAt;
    return { task_id: call.tool_use_id, title: TITLE, native_state: fireAt ? 'active' : 'unknown',
      ...(fireAt ? {} : { state_reason: 'no_next_run' }), schedule: recurring ? RECURRING : SCHEDULE, one_shot: !recurring,
      ...(fireAt ? { next_run_at: fireAt } : {}),
      updated_at: updatedAt, observed_at: observedAt, executor: 'cloud', thread_mode: 'session',
      generation_sha256: crypto.createHash('sha256').update(JSON.stringify([source, call.call_event_id, call.result_event_id,
        call.tool_use_id, fireAt || null, ...(recurring ? [RECURRING] : [])])).digest('hex'),
      // A sub-agent's own call (its lane's parent_tool_use_id): the row's detail names that sub-agent as the wake's owner.
      ...(typeof call.parent === 'string' && call.parent ? { owning_child_id: call.parent } : {}) };
  });
  // A call whose receipt carries no clock of its own cannot be dated: the whole reading is withheld (never partial).
  if (all.some(task => !task.observed_at)) return null;
  const tasks = all.slice(0, MAX_TASKS);
  return { source, platform, binding: BINDING, account_binding: 'session-store',
    pending_count: all.filter(task => task.native_state === 'active').length, observed_at: tasks.map(t => t.observed_at).sort()[0], tasks,
    ...(all.length > MAX_TASKS ? { tasks_truncated: true } : {}) };
}

/**
 * A served value as a recording keeps it (lib/signal_recording.js, Code browser rows): each task's id is the send_later call's
 * native tool_use id, and its owner (owning_child_id) the lane's Agent tool_use id, each mapped to the recording's own Claude web
 * pseudonym (lib/claude_web_recording.js identityToken, the token its envelopes give the same id); clocks, states, counts and
 * digests are kept. Anything that is not this source's shape
 * refuses (never passed through with raw identities).
 */
function sanitizeServed(value, pseudo) {
  const clean = require('./native_schedules').normalizeNativeSchedules(value);
  if (!clean || !SOURCES.includes(clean.source)) throw new Error('UnsupportedCodeBrowserScheduledWakes: shape');
  const { identityToken } = require('./claude_web_recording');
  return { ...clean, tasks: clean.tasks.map(task => ({ ...task, task_id: identityToken(task.task_id, pseudo),
    ...(task.owning_child_id ? { owning_child_id: identityToken(task.owning_child_id, pseudo) } : {}) })) };
}

module.exports = { SOURCE, PLATFORM, COWORK_SOURCE, COWORK_PLATFORM, SOURCES, BINDING, SEND_LATER, UPDATE_TRIGGER, DELETE_TRIGGER, TITLE, SCHEDULE,
  RECURRING, scheduledWakes, wakesPendingAt, callFireAt, wakesWithServedFireAt, receiptFireAt, receiptClocks, triggerState, statedTriggerId,
  changedTrigger, codeBrowserScheduledWakes, sanitizeServed };
