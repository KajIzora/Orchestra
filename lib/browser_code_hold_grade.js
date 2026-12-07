'use strict';

/*
 * Grading a claude-code-browser capture's served state under the 2026-11-07 hold policy (HOLD_V2,
 * lib/browser_code_hold_policy.js), from the capture's own native records. Everything here is restated from the raw
 * records the armed log holds (the page's posts, in order, on the capture's envelope clock), never through the policy
 * module, the task reducer or the store the served state comes from.
 *
 * WHAT IS COMPARED
 *   The page's own state is not the served state any more. The Code page shows its own busy indicators while a root
 *   background task runs and shows the parent's early reply settled while a background agent runs; the policy serves
 *   neither. So the page's ground truth stays graded against the native turns exactly as before (lib/claude_web_recording.js
 *   reduces the page-equivalent timeline under LEGACY_HOLD_POLICY for that), and the SERVED transitions (working <-> done)
 *   are graded against the transitions this module expects from the native records under the policy:
 *     working  from a client query until its first root result; while a sub-agent's task (local_agent) is running
 *              (whichever turn started it: silence through a later turn is no end), and from a root background agent's natural end (completed or failed) until the next root result
 *              (its hand-back), in either case until a root record of another worker SDK follows (the worker replaced); from
 *              a woken turn's first root assistant/user record of the settled SDK naming no other query, after the settle,
 *              while a task of that SDK that ran at the settle still runs or ended naturally, or after a natural end of a task
 *              the root launched that fell after the settled turn's last root assistant/user record (the turn came too late to
 *              take it), or after a scheduled delivery (its waking event), until that SDK's next root result or the worker
 *              replaced; and for up to HOLD_MS after a
 *              root result that left background work (a backgrounded local_bash task) running, while that work still runs
 *              (no terminal of it in the post's records: work that ends inside the hold releases it at its end, main's
 *              hold-v2 rule), or a scheduled wake pending (a send_later call whose queued_notification had not arrived by
 *              the settle and that no delete_trigger call naming its trigger ended, whenever the delete) whose next fire the
 *              row serves (the latest update_trigger record naming its trigger states it, where one does: its next_run_at after its
 *              own updated_at; a wake whose latest record states a trigger that does not fire, enabled false or an ended or
 *              suspension reason, or that repeats, a cron_expression, holds nothing, whenever the update): its own receipt ({fire_at, now, trigger_id}, the call's result
 *              text) in the capture's opt-in bodies, on a result record with its own clock. A wake whose fire time the
 *              bodies do not state holds nothing (the contract's no-signal wake-up rule, Kaj 2026-11-09); browser Cowork reads its
 *              wakes the same way (expectedFromPage). After a cancelled root result (the user's Stop: a cancel terminal reason,
 *              or error_during_execution after the worker acknowledged the client's interrupt) only a sub-agent still running
 *              holds (Kaj, 2026-11-09: working until it ends, then cancelled), and a turn the parent runs on its own after it
 *              (the woken turns above, after the latest root result: the one that takes a surviving sub-agent's hand-back, a
 *              left-behind job's end, a Monitor's event) is working while it runs; the row is cancelled (done here) until such a
 *              turn ends after the latest end of a sub-agent that survived the Stop, or when that turn was itself stopped, and
 *              from that turn's result on the rules above apply as at any root result (Kaj, 2026-11-10, "Working, then Done", and
 *              the lane's reading of it; afterStopAt). A hand-back settles at a completed reply only, as the route's task joins
 *              settle it (a hand-back turn that ends in an error leaves it due, with or without a Stop). A Stop after the parent's
 *              reply (Kaj, 2026-11-11: cancelled): a client interrupt after the latest query's root result with no woken turn
 *              open at it, acknowledged by the worker, that every local_agent task running at it ends killed or stopped (each
 *              one's first end record after it), those records before anything else of the parent, with no hand-back due at it, is
 *              done here (cancelled) at once, with no hold for the background work it leaves, until a turn the parent runs on its
 *              own after it (the woken turns above); that turn's result is done when it was itself stopped and is otherwise read as
 *              any root result (lateStopAt). A Stop's interrupt stops no later turn of the same query (cancelledSettle).
 *     done     otherwise once a root result settled the latest query.
 *              The hold counts from where no agent is in flight any more: the root result, or the end of the last sub-agent
 *              that ended after it (killed or stopped: Kaj, 2026-11-10; agentFreePoint).
 *   THE BOUND  A held settle's served done is due at   until = min(the settle record's created_at, the page's observation
 *              time of the first post that carried it) + HOLD_MS   (the anchor the store fixes, on the server clock; put on
 *              the envelope clock through the posts' own server stamps), or at the first post whose records end the last of
 *              its background work, when no wake is held, if that comes first. The replay of the native posts must serve each
 *              transition exactly when this module expects it (it evaluates the store at each post and at each `until`).
 *              The live served rows (the app trace) must show each expected transition, in order, no earlier than
 *              `earlyMs` before it (clock offsets between the trace and the log) and no later than `lateMs` after it (the
 *              surface's served-done bound, 15 000 ms on Code: the watch tick and the poller's cadence).
 *   Gated and cancelled turns are not hold transitions: a served blocked row counts as working and a cancelled one as
 *   done, an unknown row is a refusal of its own (not graded here).
 */

const HOLD_MS = 15000;
const TERMINALS = new Set(['completed', 'failed', 'killed', 'stopped', 'cancelled']);
const SEND_LATER = /^mcp__claude[-_]code[-_]remote__send_later$/i;
const UPDATE_TRIGGER = /^mcp__claude[-_]code[-_]remote__update_trigger$/i;
const DELETE_TRIGGER = /^mcp__claude[-_]code[-_]remote__delete_trigger$/i;
const seq = event => Number(event?.sequence_num);
const blocks = event => Array.isArray(event?.payload?.message?.content) ? event.payload.message.content : [];
const root = p => !Object.hasOwn(p || {}, 'parent_tool_use_id') || p.parent_tool_use_id === null;
const isQuery = e => e?.source === 'client' && e.payload?.type === 'user' && e.payload.shouldQuery !== false && !!e.payload.uuid;
const isRootResult = e => e?.source === 'worker' && e.payload?.type === 'result' && root(e.payload) && !e.payload.invalid_attribution;
const names = p => [...(p.user_message_uuid != null ? [p.user_message_uuid] : []), ...(Array.isArray(p.user_message_uuids) ? p.user_message_uuids : [])];

/**
 * The posts of a capture's armed log on its envelope clock, each with its sorted events and clocks, plus each event's first post.
 * A capture whose posts state no clock (no server stamp, no observation time: a constructed one) is graded only when no settle
 * of it holds (no background work running at it, no wake pending), since nothing then needs the server clock; otherwise null.
 */
function capturePosts(envelopes) {
  const rows = (Array.isArray(envelopes) ? envelopes : []).filter(row => Number.isFinite(row?.t_ms) && Array.isArray(row?.body?.events));
  const anchor = rows.find(row => Number.isFinite(Date.parse(row.server_timestamp || row.body.source_observed_at || '')));
  if (!anchor && !rows.length) return null;
  const origin = anchor ? Date.parse(anchor.server_timestamp || anchor.body.source_observed_at) - anchor.t_ms : 0;
  const first = new Map(), seen = new Map();
  // The opt-in bodies the Code store holds by each post: every post's own `content` records (the page discloses each record's
  // body once, under the body opt-in), kept across posts until a post withholds them (stream_optin false) or states its source
  // unavailable or its history incomplete, as the store drops them then.
  let bodies = {};
  // The bound /chat page's research statements stated by each post (a Cowork capture; researchStatements): task id -> its statement.
  let research = new Map();
  // Each post's history is every record first seen by then: a Code post restates the whole history, a Cowork post is an
  // incremental batch (often empty), so the records accumulate across posts.
  const posts = rows.map((row, index) => {
    research = researchStatements(research, row.body);
    for (const e of row.body.events) if (e && e.event_id && Number.isSafeInteger(seq(e))) seen.set(e.event_id, e);
    const events = [...seen.values()].sort((a, b) => seq(a) - seq(b));
    // The page's observation clock (Code); a Cowork post states none, and its store's first sight is the post's own server clock.
    const observedMs = Date.parse(row.body.source_observed_at || row.server_timestamp || '');
    for (const event of events) if (event.event_id && !first.has(event.event_id)) first.set(event.event_id, { index, t_ms: row.t_ms, observed_ms: observedMs });
    const withheld = row.body.stream_optin === false || row.body.surface === 'code' && (row.body.source_available !== true || row.body.history_complete !== true);
    if (withheld) bodies = {};
    else if (row.body.content && typeof row.body.content === 'object' && !Array.isArray(row.body.content)) {
      bodies = { ...bodies };
      for (const [id, record] of Object.entries(row.body.content)) {
        if (!record || typeof record !== 'object' || !seen.has(id)) continue;
        const results = { ...(bodies[id]?.results || {}) }, tools = { ...(bodies[id]?.tools || {}) };
        for (const [tool, result] of Object.entries(record.results && typeof record.results === 'object' ? record.results : {}))
          if (typeof result?.text === 'string' && result.text) results[tool] = { text: result.text };
        // A call's one-line input detail: where an update_trigger or delete_trigger call names its trigger.
        for (const [tool, entry] of Object.entries(record.tools && typeof record.tools === 'object' ? record.tools : {}))
          if (typeof entry?.detail === 'string' && entry.detail) tools[tool] = { detail: entry.detail };
        bodies[id] = { results, tools };
      }
    }
    return { index, t_ms: row.t_ms, events, bodies, research };
  });
  if (!anchor) for (const post of posts) {
    const facts = postFacts(post.events, first, origin, { bodies: post.bodies });
    if (facts.results.some(result => settleHolds(facts, result))) return null;
  }
  return { origin, posts, first, clocked: !!anchor };
}

// The research statements held after one post (restated, not through the store, by the store's own rule: a research's statement joins it
// to one launcher call, its terminal word stands, its launch replaces nothing and is replaced by any status read, the reader's unreadable
// replaces only a running statement its own tab stated (the post's tab_id, noted beside each statement as the store notes it) and is
// replaced by an end or a running word no older than it, an older answer never replaces a newer one: cowork-watch-signals.js
// researchSupersedes), with the post's own statement (a bound /chat page's research_status, as the page's boundary cleans it:
// cowork-watch-signals.js packetResearch) applied.
function researchStatements(held, body) {
  const { packetResearch, cleanChatBinding, researchSupersedes } = require('../extensions/chat-watch/cowork-watch-signals');
  const statement = packetResearch(body, cleanChatBinding(body?.chat_binding));
  if (!statement) return held;
  const stated = { ...statement, tab_id: Number.isInteger(body.tab_id) && body.tab_id > 0 ? body.tab_id : null };
  if (!researchSupersedes(held.get(statement.task_id), stated)) return held;
  const next = new Map(held);
  next.set(statement.task_id, stated);
  return next;
}
// The researches the latest query's window launched (its root claude.ai Research launcher calls, closed by their own root results, not
// errors) whose status a statement held at the post states: [{ tool_use_id, status, end }] in launch order (RESEARCH, Kaj 2026-11-12).
function researchesAt(windowEvents, held) {
  const { RESEARCH_LAUNCHER, researchEnd } = require('../extensions/chat-watch/cowork-watch-signals');
  const byCall = new Map([...(held?.values() || [])].map(s => [s.tool_use_id, s]));
  const launches = [], closed = new Set();
  for (const e of windowEvents) {
    if (e.source !== 'worker' || e.payload?.invalid_attribution || !root(e.payload)) continue;
    for (const b of blocks(e)) {
      if (e.payload.type === 'assistant' && b?.type === 'tool_use' && b.name === RESEARCH_LAUNCHER && typeof b.id === 'string' && !launches.includes(b.id)) launches.push(b.id);
      else if (e.payload.type === 'user' && b?.type === 'tool_result' && launches.includes(b.tool_use_id) && b.is_error !== true) closed.add(b.tool_use_id);
    }
  }
  return launches.filter(id => closed.has(id) && byCall.has(id)).map(id => ({ tool_use_id: id, status: byCall.get(id).status, end: researchEnd(byCall.get(id).status) }))
    .filter(r => r.end);
}
const researchRunningAt = facts => (facts?.research || []).some(r => r.end === 'running');
const researchStoppedAt = facts => (facts?.research || []).at(-1)?.end === 'stopped';
// A research the bound reader can no longer read (its unreadable, Chat Watch 0.9.69): the route serves it unknown, so no done is due.
const researchUnreadableAt = facts => (facts?.research || []).some(r => r.end === 'unreadable');

// A send_later call's own receipt (the page's body of its result, under the body opt-in): JSON {fire_at, now, trigger_id} whose
// fire_at is after its now: the time the row serves as "wakes at" (restated from the records, never through the store's reader).
const RECEIPT_TOKEN = /^[A-Za-z0-9_.:-]{1,200}$/;
// Its clocks are ISO-8601 instants only (Date.parse alone accepts strings carrying free text).
const RECEIPT_CLOCK = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/;
function receiptStatesFire(text) {
  return !!receiptFire(text);
}
/** A body that is one JSON object (a receipt, a trigger record, a call's input detail), or null: prose, a cut record, a record and prose. */
function bodyObject(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 65536) return null;
  let value = null;
  try { value = JSON.parse(text); } catch { return null; }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}
/**
 * What a result's body states of its trigger: a send_later receipt {fire_at, now, trigger_id}, or the trigger record an update_trigger
 * result states (live 2026-11-10: {trigger: {id, next_run_at, updated_at, enabled, ended_reason, suspension_reason, cron_expression,
 * ...}}), as { trigger_id, fire_at (canonical; '' unless after its own clock), fires, recurring }: a record stating enabled false or a
 * non-empty ended_reason or suspension_reason does not fire; one stating a non-empty cron_expression repeats. Null for neither shape.
 */
function triggerStated(text) {
  const value = bodyObject(text);
  if (!value) return null;
  const record = value.trigger && typeof value.trigger === 'object' && !Array.isArray(value.trigger) ? value.trigger : null;
  const id = record ? record.id : value.trigger_id, fireAt = record ? record.next_run_at : value.fire_at, nowAt = record ? record.updated_at : value.now;
  if (typeof id !== 'string' || !RECEIPT_TOKEN.test(id)) return null;
  const clock = v => typeof v === 'string' && RECEIPT_CLOCK.test(v) ? Date.parse(v) : NaN;
  const fire = clock(fireAt), now = clock(nowAt), nonEmpty = v => typeof v === 'string' && v.trim() !== '';
  return { trigger_id: id, fire_at: Number.isFinite(fire) && fire > 0 && Number.isFinite(now) && now > 0 && fire > now ? new Date(fire).toISOString() : '',
    fires: !record || record.enabled !== false && !nonEmpty(record.ended_reason) && !nonEmpty(record.suspension_reason),
    recurring: !!record && nonEmpty(record.cron_expression) };
}
/**
 * The receipt's own trigger_id and fire time ({ trigger_id, fire_at } with fire_at canonical), or null (receiptStatesFire's rule): a
 * send_later receipt, or a record of a one-shot trigger that fires.
 */
function receiptFire(text) {
  const stated = triggerStated(text);
  return stated && stated.fire_at && stated.fires && !stated.recurring ? { trigger_id: stated.trigger_id, fire_at: stated.fire_at } : null;
}
/** A JSON object's trigger_id (a call's one-line input detail, or a receipt's text), or ''. */
function statedTrigger(text) {
  const value = bodyObject(text);
  if (!value) return '';
  const id = typeof value.trigger_id === 'string' ? value.trigger_id : value.trigger && typeof value.trigger === 'object' ? value.trigger.id : '';
  return typeof id === 'string' && RECEIPT_TOKEN.test(id) ? id : '';
}

/**
 * The native hold facts one post's history states (restated from its raw records). `bodies` (Code only): the opt-in bodies held
 * by that post (capturePosts), from which a scheduled wake's served fire is read; none on a route that never serves it.
 */
function postFacts(events, firstSeen, origin, { bodies = null } = {}) {
  const calls = new Map();
  for (const e of events) if (e.source === 'worker' && e.payload?.type === 'assistant' && !e.payload.invalid_attribution)
    for (const block of blocks(e)) if (block?.type === 'tool_use' && typeof block.id === 'string' && !calls.has(block.id))
      calls.set(block.id, { name: block.name, parent: e.payload.parent_tool_use_id ?? null });
  // Task generations: a task_started opens one, the first terminal record of that task after it closes it.
  const generations = [], open = new Map();
  for (const e of events) {
    const p = e.payload || {};
    if (e.source !== 'worker' || p.type !== 'system' || p.invalid_attribution || typeof p.task_id !== 'string' || !p.task_id) continue;
    if (p.subtype === 'task_started') {
      const call = calls.get(p.tool_use_id) || null;
      // A Monitor's own kind (monitor_mcp, 2.1.320) states no is_backgrounded and is a background Monitor: a local_bash task here.
      const monitorKind = p.task_type === 'monitor_mcp';
      const g = { task_id: p.task_id, task_type: monitorKind ? 'local_bash' : p.task_type, backgrounded: p.is_backgrounded === true || monitorKind,
        root_launch: !!call && call.parent === null, tool: typeof p.tool_use_id === 'string' ? p.tool_use_id : null,
        sdk: typeof p.session_id === 'string' ? p.session_id : null, started: seq(e), terminal: null, end_status: null };
      generations.push(g); open.set(p.task_id, g);
    } else if ((p.subtype === 'task_updated' || p.subtype === 'task_notification') && TERMINALS.has(p.status)) {
      const g = open.get(p.task_id);
      if (g && g.terminal === null && seq(e) > g.started) { g.terminal = seq(e); g.end_status = p.status; open.delete(p.task_id); }
    }
  }
  // Scheduled wakes: successful send_later results, taken in order by queued notifications; each with whether the row serves its
  // next fire (its own receipt in the post's bodies, on a result record with its own clock). The worker's own update_trigger and
  // delete_trigger calls change the wake whose receipt states the trigger they name (their input's trigger_id, the call's detail, or
  // their receipt's, from the post's bodies; none binds without them): a delete ends the wake at its result (`deleted`), an update
  // serves the fire time its own record states, or none (`fire_served`), and its record's state is the wake's from its result on
  // (`states`: a trigger that does not fire is not pending, and one that repeats is listed but never held; neither takes a delivery).
  const launched = new Map(), scheduled = [], deliveries = [];
  const kindOf = name => SEND_LATER.test(name) ? 'schedule' : UPDATE_TRIGGER.test(name) ? 'update' : DELETE_TRIGGER.test(name) ? 'delete' : '';
  for (const e of events) {
    const p = e.payload || {};
    if (p.invalid_attribution) continue;
    if (e.source === 'worker' && p.type === 'assistant') for (const b of blocks(e)) {
      const kind = b?.type === 'tool_use' ? kindOf(b.name || '') : '';
      if (kind && !launched.has(b.id)) launched.set(b.id, { kind, event_id: e.event_id, parent: p.parent_tool_use_id ?? null, done: false });
    } else if (e.source === 'worker' && p.type === 'user') for (const b of blocks(e)) {
      const call = b?.type === 'tool_result' ? launched.get(b.tool_use_id) : null;
      if (!call || call.done || (p.parent_tool_use_id ?? null) !== call.parent) continue;
      call.done = true;
      if (b.is_error === true) continue;
      const clocked = Date.parse(e.created_at || '') > 0, receipt = bodies ? receiptFire(bodies[e.event_id]?.results?.[b.tool_use_id]?.text) : null;
      if (call.kind === 'schedule') { scheduled.push({ sequence: seq(e), fire_served: !!receipt && clocked, trigger: receipt?.trigger_id || '', deleted: null, states: [] }); continue; }
      const input = bodies ? statedTrigger(bodies[call.event_id]?.tools?.[b.tool_use_id]?.detail) : '';
      const stated = bodies ? statedTrigger(bodies[e.event_id]?.results?.[b.tool_use_id]?.text) : '';
      const trigger = input && stated && input !== stated ? '' : input || stated;
      const target = trigger ? scheduled.filter(s => s.trigger === trigger && s.deleted === null && !deliveries.some(d => d > s.sequence && d < seq(e)
        && s === pendingByDelivery(scheduled, deliveries, d))).at(-1) : null;
      if (!target) continue;
      if (call.kind === 'delete') target.deleted = seq(e);
      else {
        // A result stating no record of that trigger (cut, prose) leaves the time not served and the wake's state as it was.
        const stated = bodies ? triggerStated(bodies[e.event_id]?.results?.[b.tool_use_id]?.text) : null, own = !!stated && stated.trigger_id === trigger;
        target.fire_served = own && !!stated.fire_at && clocked;
        if (own) target.states.push({ at: seq(e), fires: stated.fires, recurring: stated.recurring });
      }
    } else if (e.source === 'client' && p.type === 'queued_notification') deliveries.push(seq(e));
  }
  const queries = events.filter(isQuery), results = events.filter(isRootResult);
  return { events, generations, scheduled, deliveries, queries, results, firstSeen, origin };
}

const NATURAL_ENDS = new Set(['completed', 'failed']);
/** Whether a root record (assistant, user or result) after `after` states a worker SDK other than `sdk` (the worker replaced). */
function workerReplaced(facts, sdk, after) {
  return typeof sdk === 'string' && !!sdk && facts.events.some(e => seq(e) > after && e.source === 'worker'
    && ['assistant', 'user', 'result'].includes(e.payload?.type) && root(e.payload) && !e.payload.invalid_attribution
    && typeof e.payload.session_id === 'string' && e.payload.session_id && e.payload.session_id !== sdk);
}
// A root result of the done shape: a completed end_turn reply that is no error (the one the Code route's task joins settle a hand-back by,
// lib/claude_code_browser_background_tasks.js parent_settled).
const completedReply = r => r?.payload?.subtype === 'success' && r.payload.terminal_reason === 'completed' && r.payload.stop_reason === 'end_turn'
  && r.payload.is_error === false;
/**
 * A sub-agent task holding at the latest root result: running (any turn's, with no end in the records), or its natural end awaiting the
 * hand-back. `completedSettle` (Code): only a completed reply settles a hand-back, as the route's task joins settle it, so a hand-back turn
 * that ends in an error or makes no model request leaves it due; on Cowork any root result does (lib/browser_cowork_hold_policy.js).
 */
function subagentHolds(facts, { completedSettle = false } = {}) {
  if (facts.generations.some(g => g.task_type === 'local_agent' && g.terminal === null
    && !workerReplaced(facts, g.sdk, g.started))) return true;
  // A root background agent's natural end (completed or failed) awaits the next root result (its hand-back); a killed or stopped
  // agent awaits none.
  return facts.generations.some(g => g.task_type === 'local_agent' && g.backgrounded && g.root_launch && g.terminal !== null
    && NATURAL_ENDS.has(g.end_status) && !facts.results.some(r => seq(r) > g.terminal && (!completedSettle || completedReply(r)))
    && !workerReplaced(facts, g.sdk, g.terminal));
}

/** A scheduled wake's state at native sequence `at` (the latest update's record before it; Infinity: its latest): { fires, recurring }. */
function wakeStateAt(s, at = Infinity) {
  return (Array.isArray(s.states) ? s.states : []).filter(x => x.at < at).at(-1) || { fires: true, recurring: false };
}
/**
 * The scheduled wake a delivery at native sequence `d` takes: the earliest scheduled before it, neither delivered nor deleted before it,
 * that fires once by then (a trigger stated not firing, or repeating, takes none).
 */
function pendingByDelivery(scheduled, deliveries, d) {
  const delivered = new Set();
  for (const x of deliveries.filter(x => x <= d).sort((a, b) => a - b)) {
    const call = scheduled.filter(s => s.sequence < x && !delivered.has(s) && !(s.deleted !== null && s.deleted < x)
      && wakeStateAt(s, x).fires && !wakeStateAt(s, x).recurring).sort((a, b) => a.sequence - b.sequence)[0];
    if (call) delivered.add(call);
    if (x === d) return call || null;
  }
  return null;
}
/** The scheduled wakes pending at native sequence `at`: scheduled before it, neither deleted nor stated not firing before it, the deliveries before it taking them in order. */
function pendingWakesAt(facts, at) {
  const pending = facts.scheduled.filter(s => s.sequence < at && !(s.deleted !== null && s.deleted < at) && wakeStateAt(s, at).fires)
    .sort((a, b) => a.sequence - b.sequence);
  const delivered = new Set(facts.deliveries.filter(d => d < at).map(d => pendingByDelivery(facts.scheduled, facts.deliveries, d)).filter(Boolean));
  return pending.filter(s => !delivered.has(s));
}
function wakesPendingAt(facts, at) {
  return pendingWakesAt(facts, at).length;
}
/**
 * The wakes a settle at `at` holds for: pending at it, with their next fire served; a deleted wake holds nothing, whenever the delete, and
 * neither does one whose latest record states a trigger that does not fire or repeats (recurring schedules are never held).
 */
function wakesHeldAt(facts, at) {
  return pendingWakesAt(facts, at).filter(s => s.fire_served && s.deleted === null && wakeStateAt(s).fires && !wakeStateAt(s).recurring).length;
}

/** Whether a root result holds (anchors a hold): background work (a backgrounded local_bash task) running at it, or a wake held. */
function settleHolds(facts, result) {
  const at = seq(result);
  return facts.generations.some(g => g.task_type === 'local_bash' && g.backgrounded && g.started < at && (g.terminal === null || g.terminal > at))
    || wakesHeldAt(facts, at) > 0;
}
/** Whether a root result's hold still has something outstanding by this post: its background work still running, or a wake held. */
function settleOutstanding(facts, result) {
  const at = seq(result);
  return facts.generations.some(g => g.task_type === 'local_bash' && g.backgrounded && g.started < at && g.terminal === null)
    || wakesHeldAt(facts, at) > 0;
}

/** The hold `until` of a root result on the envelope clock, or null when the settle holds nothing. */
function settleUntil(facts, result) {
  if (!settleHolds(facts, result)) return null;
  const seen = facts.firstSeen.get(result.event_id);
  const own = Date.parse(result.created_at || '');
  const anchor = Number.isFinite(own) && Number.isFinite(seen?.observed_ms) ? Math.min(own, seen.observed_ms)
    : Number.isFinite(own) ? own : seen?.observed_ms;
  return Number.isFinite(anchor) ? anchor + HOLD_MS - facts.origin : null;
}

/** A sub-agent task (local_agent) still running natively (no end in the records), its worker not replaced. */
function subagentRunning(facts) {
  return facts.generations.some(g => g.task_type === 'local_agent' && g.terminal === null && !workerReplaced(facts, g.sdk, g.started));
}
const CANCEL_REASONS = new Set(['cancelled', 'canceled', 'aborted', 'interrupted', 'stopped']);
/**
 * Whether a root result is the user's Stop of its turn: a cancel terminal reason, or an execution error after an interrupt acknowledged
 * within its turn (after the latest query before it and the root result before it: an interrupt of an earlier turn of the same query, a
 * Stop after the parent's reply, stops no later turn; the stores' own reading, lib/browser_code_hold_policy.js stoppedResult).
 */
function cancelledSettle(facts, result) {
  const p = result?.payload || {}, at = seq(result);
  const from = Math.max(seq(facts.queries.filter(q => seq(q) < at).at(-1) || { sequence_num: 0 }), seq(facts.results.filter(r => seq(r) < at).at(-1) || { sequence_num: 0 }));
  if (CANCEL_REASONS.has(p.terminal_reason)) return true;
  if (p.subtype !== 'error_during_execution') return false;
  const interrupts = new Set(facts.events.filter(e => e.source === 'client' && e.payload?.type === 'control_request' && e.payload.request?.subtype === 'interrupt'
    && seq(e) > from && seq(e) < at).map(e => e.payload.request_id).filter(Boolean));
  return facts.events.some(e => e.source === 'worker' && e.payload?.type === 'control_response' && e.payload.response?.subtype === 'success'
    && interrupts.has(e.payload.response.request_id) && seq(e) < at);
}
/**
 * Whether a root result ended its turn by the user's Stop, restated from a post's history: a cancel terminal reason, or an execution error
 * after a client interrupt the worker acknowledged within that turn, which starts after `from` (the root result before it, or the turn's
 * own init). A turn that ends in any other error is not stopped.
 */
function stoppedWithin(events, result, from) {
  const p = result?.payload || {}, at = seq(result);
  if (CANCEL_REASONS.has(p.terminal_reason)) return true;
  if (p.subtype !== 'error_during_execution') return false;
  const within = e => seq(e) > from && seq(e) < at;
  const asked = new Set(events.filter(e => within(e) && e.source === 'client' && e.payload?.type === 'control_request' && e.payload.request?.subtype === 'interrupt')
    .map(e => e.payload.request_id).filter(Boolean));
  return events.some(e => within(e) && e.source === 'worker' && e.payload?.type === 'control_response' && e.payload.response?.subtype === 'success'
    && asked.has(e.payload.response.request_id));
}
/**
 * After the user's Stop (`stop`, its own root result; Kaj, 2026-11-10), restated from a post's whole history `events`: the sub-agents that
 * survived it (a local_agent task_started before the Stop's result with no terminal record of that task, by task id or by its tool, between
 * that start and the Stop, its worker not replaced) and `survivor_end`, the latest terminal record of any of them after the Stop (-Infinity
 * while none ended); `last`, the latest root result of the Stop's SDK after it (a turn the parent ran on its own), and `stopped`, whether
 * that turn was itself stopped. On Cowork (`route` 'cowork') a turn the parent runs on its own opens at its own root system/init naming no
 * query, stated by that SDK (`opener`, the latest such init after the Stop; `open` while no root result of that SDK follows it, as the route's
 * resumes are read), and `ended` is how its result reads as a resume's: done on the done shape with its origin stated, cancelled when
 * stopped, unknown otherwise (an error). On Code the parent's turns are the woken turns (wokenTurnOpen).
 */
function afterStopAt(events, stop, route) {
  const sdk = stop?.payload?.session_id, at = seq(stop), facts = { events };
  const sys = (e, subtypes) => e.source === 'worker' && e.payload?.type === 'system' && subtypes.includes(e.payload.subtype) && !e.payload.invalid_attribution;
  const status = e => e.payload.status ?? e.payload.patch?.status;
  const ends = [];
  for (const start of events) {
    const p = start.payload || {};
    if (!(seq(start) < at && sys(start, ['task_started']) && p.task_type === 'local_agent' && !!p.task_id) || workerReplaced(facts, p.session_id, seq(start))) continue;
    const own = e => sys(e, ['task_updated', 'task_notification']) && TERMINALS.has(status(e))
      && (e.payload.task_id === p.task_id || !!p.tool_use_id && e.payload.tool_use_id === p.tool_use_id);
    if (events.some(e => seq(e) > seq(start) && seq(e) < at && own(e))) continue;
    for (const e of events) if (seq(e) > at && own(e)) ends.push(seq(e));
  }
  const ownRoot = e => seq(e) > at && e.source === 'worker' && root(e.payload) && !e.payload?.invalid_attribution && typeof sdk === 'string' && e.payload?.session_id === sdk;
  const isInit = e => ownRoot(e) && e.payload.type === 'system' && e.payload.subtype === 'init' && !Object.hasOwn(e.payload, 'user_message_uuid')
    && !Object.hasOwn(e.payload, 'user_message_uuids');
  let opener = null, last = null;
  for (const e of events) { if (route === 'cowork' && isInit(e)) opener = e; if (ownRoot(e) && isRootResult(e)) last = e; }
  let from = at;
  if (last) for (const e of events) if (seq(e) < seq(last) && (ownRoot(e) && isRootResult(e) || route === 'cowork' && isInit(e))) from = Math.max(from, seq(e));
  const stopped = !!last && stoppedWithin(events, last, from);
  const p = last?.payload || {};
  const ended = !last ? null : stopped ? 'cancelled' : typeof p.terminal_origin === 'string' && !!p.terminal_origin && p.terminal_origin !== 'human'
    && p.subtype === 'success' && p.is_error === false && (p.terminal_reason === 'completed' && p.stop_reason === 'end_turn'
      || (!Object.hasOwn(p, 'terminal_reason') || p.terminal_reason === null) && p.stop_reason === null) ? 'done' : 'unknown';
  return { survivor_end: ends.length ? Math.max(...ends) : -Infinity, last, stopped, ended, opener,
    open: route === 'cowork' && !!opener && !(last && seq(last) > seq(opener)) };
}

/**
 * The user's Stop after the parent's reply (Kaj, 2026-11-11: cancelled), restated from a post's records `events` (Code: the whole history;
 * Cowork: the latest query's own window, with `whole` the post's whole history for an earlier turn's agents and `from` the window's first
 * sequence): the first client interrupt after the latest query (the window's, on Cowork) that
 *   came after the parent's turn ended: after a root result of that query's turn (`settle`, the latest before it) with no turn of the parent
 *     open at it (Code: a woken turn, wokenTurnOpen over the records before it; Cowork: a root init naming no query of that result's SDK
 *     between them);
 *   came while sub-agents held the row: one or more local_agent task starts before it with no end record of their own before it (and their
 *     worker not replaced before it), and no root background agent's natural end awaiting its hand-back there (Code: no completed reply of
 *     its SDK after that end and before it; Cowork: no root result);
 *   ended every one of them: each one's first end record after it (task_updated or task_notification with a terminal status, by task id;
 *     on Cowork also by its tool) killed or stopped, its worker not replaced before that end;
 *   and that the worker acknowledged (its control_response success naming the request);
 * the acknowledgement and every such end before the parent's next record after it (Code: a root result, a client query or a root
 * assistant/user record of that SDK; Cowork: a root result or root init naming no query of that SDK). Returns null or { sequence, sdk,
 * point (the sequence the cancel rests on: the latest of the acknowledgement and those ends), last (the latest root result of that SDK after
 * it), opener (Cowork: the latest such init after it), open, turned }.
 */
function lateStopAt(events, route, { whole = events, from = NaN } = {}) {
  const cowork = route === 'cowork';
  const sys = (e, subtypes) => e.source === 'worker' && e.payload?.type === 'system' && subtypes.includes(e.payload.subtype) && !e.payload.invalid_attribution;
  const status = e => e.payload.status ?? e.payload.patch?.status;
  const replacedAfter = (sdk, after) => { const at = whole.find(e => seq(e) > after && e.source === 'worker' && ['assistant', 'user', 'result'].includes(e.payload?.type)
    && root(e.payload) && !e.payload.invalid_attribution && typeof e.payload.session_id === 'string' && !!e.payload.session_id && e.payload.session_id !== sdk);
  return at ? seq(at) : Infinity; };
  const rootAgentCall = tool => !!tool && whole.some(e => e.source === 'worker' && e.payload?.type === 'assistant' && root(e.payload) && !e.payload.invalid_attribution
    && blocks(e).some(b => b?.type === 'tool_use' && b.id === tool && ['Agent', 'Task'].includes(b.name)));
  const opens = (e, sdk) => cowork && e.source === 'worker' && !e.payload?.invalid_attribution && e.payload?.session_id === sdk && root(e.payload)
    && e.payload.type === 'system' && e.payload.subtype === 'init' && !Object.hasOwn(e.payload, 'user_message_uuid') && !Object.hasOwn(e.payload, 'user_message_uuids');
  const queryAt = cowork ? -Infinity : seq(events.filter(isQuery).at(-1) || { sequence_num: -Infinity });
  const starts = (cowork && Number.isFinite(from) ? whole.filter(e => seq(e) < from) : []).concat(events)
    .filter(e => sys(e, ['task_started']) && e.payload.task_type === 'local_agent' && !!e.payload.task_id);
  for (const ask of events) {
    const p = ask.payload || {};
    if (!(seq(ask) > queryAt) || ask.source !== 'client' || p.type !== 'control_request' || p.request?.subtype !== 'interrupt' || !p.request_id || p.invalid_attribution) continue;
    const at = seq(ask), settle = events.filter(e => seq(e) < at && isRootResult(e)).at(-1), sdk = settle?.payload?.session_id;
    if (!settle || !(seq(settle) > queryAt) || typeof sdk !== 'string' || !sdk) continue;
    if (cowork ? events.some(e => seq(e) > seq(settle) && seq(e) < at && opens(e, sdk))
      : wokenTurnOpen(postFacts(events.filter(e => seq(e) < at), new Map(), 0), settle, events.filter(isQuery).at(-1))) continue;
    const next = events.find(e => seq(e) > at && (cowork ? isRootResult(e) && e.payload.session_id === sdk || opens(e, sdk)
      : isRootResult(e) || isQuery(e) || e.source === 'worker' && ['assistant', 'user'].includes(e.payload?.type) && root(e.payload) && !e.payload.invalid_attribution
        && e.payload.session_id === sdk));
    const before = e => !!e && seq(e) > at && (!next || seq(e) < seq(next));
    const ack = events.find(e => before(e) && e.source === 'worker' && e.payload?.type === 'control_response' && e.payload.response?.subtype === 'success'
      && e.payload.response.request_id === p.request_id);
    if (!ack) continue;
    const ends = [];
    let holds = true;
    for (const s of starts) {
      if (!(seq(s) < at)) continue;
      const sp = s.payload, own = e => sys(e, ['task_updated', 'task_notification']) && TERMINALS.has(status(e))
        && (e.payload.task_id === sp.task_id || cowork && !!sp.tool_use_id && e.payload.tool_use_id === sp.tool_use_id);
      const first = whole.find(e => seq(e) > seq(s) && own(e)), replaced = replacedAfter(sp.session_id, seq(s));
      if (first && seq(first) < at || replaced < at) {
        if (sp.is_backgrounded === true && rootAgentCall(sp.tool_use_id) && first && seq(first) < at && NATURAL_ENDS.has(status(first)) && !(replaced < seq(first))
          && !whole.some(e => seq(e) > seq(first) && seq(e) < at && isRootResult(e) && (cowork || completedReply(e) && e.payload.session_id === sp.session_id))) { holds = false; break; }
        continue;
      }
      if (!before(first) || !['killed', 'stopped'].includes(status(first)) || replaced < seq(first)) { holds = false; break; }
      ends.push(seq(first));
    }
    if (!holds || !ends.length) continue;
    let last = null, opener = null;
    for (const e of events) { if (!(seq(e) > at)) continue; if (isRootResult(e) && e.payload.session_id === sdk) last = e; if (opens(e, sdk)) opener = e; }
    return { sequence: at, sdk, point: Math.max(seq(ack), ...ends), last, opener, open: !!opener && !(last && seq(last) > seq(opener)), turned: !!opener || !!last };
  }
  return null;
}
/** Whether a turn the parent ran on its own after a Stop of its reply (`late`, lateStopAt) was itself stopped (Code): its own interrupt. */
function lateTurnStopped(events, late) {
  if (!late?.last) return false;
  const prior = events.filter(e => seq(e) < seq(late.last) && isRootResult(e)).at(-1);
  return stoppedWithin(events, late.last, Math.max(late.point, prior ? seq(prior) : -Infinity));
}

/** The last root assistant/user record of `sdk` before the settle at `at`, after the root result before it, or null. */
function lastTurnRecord(facts, sdk, at) {
  let last = null;
  for (const e of facts.events) {
    if (!(seq(e) < at)) break;
    if (isRootResult(e)) last = null;
    else if (e.source === 'worker' && ['assistant', 'user'].includes(e.payload?.type) && root(e.payload) && !e.payload.invalid_attribution
      && e.payload.session_id === sdk) last = seq(e);
  }
  return last;
}

/**
 * A woken turn open after the root result `result`: the first root assistant/user record of the settled SDK after it, naming no other query
 * than the latest one, at which a task of that SDK that ran at the settle still runs or ended naturally, or a natural end the settled turn
 * came too late to take, or a scheduled delivery after the settle came first (its waking event; a killed or stopped task wakes nothing),
 * with no root result after it yet and its worker not replaced.
 */
function wokenTurnOpen(facts, result, query) {
  const sdk = result.payload.session_id, turn = query?.payload?.uuid || '', at = seq(result);
  const lastOwn = lastTurnRecord(facts, sdk, at);
  const wakers = facts.generations.filter(g => g.sdk === sdk && g.started < at && (g.terminal === null || g.terminal > at
    || g.root_launch && lastOwn !== null && g.terminal > lastOwn && NATURAL_ENDS.has(g.end_status)));
  const delivered = facts.deliveries.filter(d => d > at);
  const opener = wakers.length || delivered.length ? facts.events.find(e => seq(e) > at && e.source === 'worker' && ['assistant', 'user'].includes(e.payload?.type)
    && root(e.payload) && !e.payload.invalid_attribution && typeof sdk === 'string' && e.payload.session_id === sdk
    && (!names(e.payload).length || names(e.payload).every(id => id === turn))
    && (delivered.some(d => d < seq(e)) || wakers.some(g => g.terminal === null || g.terminal > seq(e) || NATURAL_ENDS.has(g.end_status)))) : null;
  return !!opener && !workerReplaced(facts, sdk, seq(opener));
}

/** The served state the policy expects from one post's history at instant `t` (envelope clock). */
function expectedState(facts, t) {
  const query = facts.queries.at(-1), result = facts.results.at(-1);
  if (query && (!result || seq(result) < seq(query))) return 'working';
  if (!result) return 'done';
  // The user's Stop of the latest query (its first root result that is a cancel; Kaj, 2026-11-10): working while a sub-agent the app kept
  // running is still in flight, and while a turn the parent runs on its own (a woken turn after the latest root result) runs; cancelled
  // (done here) until such a turn ends after the latest survivor's end, or when that turn was itself stopped; from that turn's result on,
  // every rule below, as at any root result.
  const stop = query ? facts.results.find(r => seq(r) > seq(query) && cancelledSettle(facts, r)) : cancelledSettle(facts, result) ? result : null;
  if (stop) {
    if (subagentRunning(facts) || wokenTurnOpen(facts, result, query)) return 'working';
    const after = afterStopAt(facts.events, stop, 'code');
    if (!after.last || after.survivor_end > seq(after.last) || after.stopped) return 'done';
  }
  // The user's Stop after the parent's reply (Kaj, 2026-11-11), which ended every sub-agent that held the row: cancelled (done here), with
  // no 15 s hold for the background work it left, until a turn the parent runs on its own after it (working while it runs: the woken turns
  // below); that turn's result is cancelled when it was itself stopped, and is otherwise read as any root result (lateStopAt).
  const late = lateStopAt(facts.events, 'code');
  if (late && !wokenTurnOpen(facts, result, query) && (late.last ? lateTurnStopped(facts.events, late) : !subagentHolds(facts, { completedSettle: true }))) return 'done';
  // A root background agent's hand-back settles at a completed reply only (the route's task joins).
  if (subagentHolds(facts, { completedSettle: true }) || wokenTurnOpen(facts, result, query)) return 'working';
  const point = agentFreePoint(facts, result), until = settleUntil(facts, point);
  return until !== null && t < until && settleOutstanding(facts, point) ? 'working' : 'done';
}

/**
 * Where no agent is in flight any more after a root result (the Code route's hold point): the result, or the first end record of
 * the last sub-agent ending after it (a killed or stopped one awaits no hand-back settle). Its background and wake-up holds count
 * from there (Kaj, 2026-11-10: "when no agent is in flight any more", not the parent's settle when the last sub-agent is killed later
 * while a job still runs); settleHolds, settleOutstanding and settleUntil read that record in the result's place.
 */
function agentFreePoint(facts, result) {
  let point = result;
  for (const g of facts.generations) if (g.task_type === 'local_agent' && g.terminal !== null && g.terminal > seq(point)) {
    const end = facts.events.find(e => seq(e) === g.terminal);
    if (end) point = end;
  }
  return point;
}

/**
 * The served transitions the policy expects over a capture: [{ t_ms, state, why }] from the first working on. Evaluated at
 * each post and at each held settle's `until` before the next post (where the store's release on read falls).
 */
function expectedTransitions(envelopes) {
  const capture = capturePosts(envelopes);
  if (!capture) return null;
  const out = [];
  const push = (t, state, why) => {
    if (!out.length && state !== 'working') return;
    if (out.at(-1)?.state !== state) out.push({ t_ms: t, state, why });
  };
  capture.posts.forEach((post, i) => {
    const facts = postFacts(post.events, capture.first, capture.origin, { bodies: post.bodies });
    push(post.t_ms, expectedState(facts, post.t_ms), `post ${i}`);
    const result = facts.results.at(-1), point = result ? agentFreePoint(facts, result) : null, until = point ? settleUntil(facts, point) : null;
    const next = capture.posts[i + 1]?.t_ms ?? Infinity;
    if (until !== null && until > post.t_ms && until < next)
      push(until, expectedState(facts, until), `hold ${HOLD_MS} ms after the settle seq ${result.sequence_num}${point !== result
        ? ` (counted from the last sub-agent's end, seq ${point.sequence_num})` : ''} ran out`);
  });
  return out;
}

const servedState = state => state === 'blocked' || state === 'working' || state === 'generating' || state === 'needs_input' ? 'working'
  : state === 'done' || state === 'cancelled' ? 'done' : '';

/** Working/done transitions of served rows [{ t_ms, state }] (blocked as working, cancelled as done, others skipped). */
function servedTransitions(rows) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const state = servedState(row.state);
    if (!state || !Number.isFinite(row.t_ms)) continue;
    if (!out.length && state !== 'working') continue;
    if (out.at(-1)?.state !== state) out.push({ t_ms: row.t_ms, state, ...(row.app_trace_seq != null ? { app_trace_seq: row.app_trace_seq } : {}) });
  }
  return out;
}

/**
 * Compare served transitions with the expected ones: the same states in the same order, each served no earlier than
 * `earlyMs` before and no later than `lateMs` after its expected time. A replay is compared exactly (both 0). The live
 * served rows come from the watch's 2 s tick and the poller's 1-2 s reads, so an expected window shorter than
 * `skipShortMs` (a Monitor event's done between two woken turns, a woken turn seen in one post only) may be absent
 * from them: such a window and its closing transition may be skipped, never reordered. The served rows must end in
 * the expected final state. Returns { status, checks, failures, expected, served, skipped }.
 */
function gradeHoldTransitions({ envelopes, rows, earlyMs = 0, lateMs = 0, skipShortMs = 0, expected: given }) {
  const expected = given === undefined ? expectedTransitions(envelopes) : given, served = servedTransitions(rows);
  const failures = [], checks = [], skipped = [];
  if (!expected) return { status: 'fail', checks, failures: ['the capture states no clocked native post, and a settle of it holds (background work running or a wake pending), so the hold cannot be placed'], expected: [], served, skipped };
  const short = j => j + 1 < expected.length && expected[j + 1].t_ms - expected[j].t_ms < skipShortMs;
  const matches = (s, e) => !!s && !!e && e.state === s.state && s.t_ms - e.t_ms >= -earlyMs && s.t_ms - e.t_ms <= lateMs;
  let i = 0, j = 0;
  while (i < served.length && j < expected.length) {
    const e = expected[j], s = served[i], delta = s.t_ms - e.t_ms;
    const ok = matches(s, e);
    // A short window the served rows passed over: its transition and the one closing it are skipped when the served transition
    // is not this one, or is the one after the window (the same state, served once for both). A served transition that matches
    // both is the window's own when the next served one closes the window: the rows showed it (a done close to the final one,
    // inside the early allowance, under load), so it is graded, not skipped.
    const showsWindow = ok && matches(served[i + 1], expected[j + 1]);
    if (j > 0 && short(j) && (!ok || matches(s, expected[j + 2]) && !showsWindow)) { skipped.push(e, expected[j + 1]); j += 2; continue; }
    checks.push({ id: `hold_transition_${checks.length + 1}`, expected: e.state, served: s.state, expected_t_ms: e.t_ms, served_t_ms: s.t_ms,
      delta_ms: delta, why: e.why, ok, ...(s.app_trace_seq != null ? { app_trace_seq: s.app_trace_seq } : {}) });
    if (!ok) failures.push(`transition ${checks.length}: served ${s.state} at ${s.t_ms} ms, the policy expects ${e.state} at ${e.t_ms} ms (${e.why}; allowed -${earlyMs}..+${lateMs} ms)`);
    i += 1; j += 1;
  }
  while (j < expected.length && j > 0 && short(j)) { skipped.push(expected[j], expected[j + 1]); j += 2; }
  if (i < served.length) failures.push(`served ${served.length - i} working/done transition(s) the policy does not expect, from ${served[i].state} at ${served[i].t_ms} ms`);
  if (j < expected.length) failures.push(`the policy expects ${expected.length - j} more transition(s), from ${expected[j].state} at ${expected[j].t_ms} ms (${expected[j].why}), never served`);
  if (!served.length && expected.length) failures.push('no working/done transition served');
  return { status: failures.length ? 'fail' : 'pass', checks, failures, expected, served, skipped };
}

/*
 * A route whose own reduction already serves its woken turns (browser Cowork: the reducer's resumes, each opened at its woken turn's
 * own root init) is graded from its page-equivalent served timeline (its replay under the legacy policy, which held nothing on that
 * route) and the capture's own native records: every working stretch stays, and each done of that timeline is where hold-v2 would
 * serve it, or nowhere: no earlier than the first instant in its interval (each post, and each held settle's end) at which no
 * sub-agent's task runs natively, no root background agent's natural end awaits a root result after it, and the latest settle's
 * 15 s hold (background work running at it, whichever turn started it) has run out or holds nothing any more (that work ended:
 * its terminal in the post's records); merged into the working stretches around it when no such instant comes before the next
 * working. A pending wake whose next fire the row serves (its receipt in the capture's opt-in bodies), whichever turn set it, holds
 * the settle its ordinary 15 s as on Code; one whose time the bodies do not state holds nothing. A cancel is graded as a done, each
 * instant of its stretch by what the route's store serves after a Stop (Kaj, 2026-11-10, "Working, then Done", and the lane's reading
 * of it): working while a sub-agent the Stop left running still runs, and while a turn the parent runs on its own runs (from its own root
 * init naming no query until a root result: the one that takes a survivor's hand-back, or any other); done (cancelled) until such a turn
 * ends after the latest survivor's end, or when it was stopped, with no 15 s hold after the Stop itself; a turn ending in an error reads
 * unknown, as the route reads a resume's (not graded here); from a done-shaped end on, as at any settle above (afterStopAt). A Stop after a
 * reply that ended every sub-agent holding the row (Kaj, 2026-11-11; lateStopAt over the window and the post's whole history) makes the
 * done due at the first instant it is stated with no turn of the parent after it, with no 15 s hold for the work it left; a turn after it
 * is the page's own resume, then as at any settle. A research the window launched (its root claude.ai Research launcher call closed by
 * its own result) whose status the bound page states (each post's research_status, restated by researchStatements; Kaj, 2026-11-12,
 * "Working until report") holds every done while its newest status is no terminal word; its report (a completed or failed word) is due
 * as at any settle, and its Stop (a stopped or cancelled word) is a cancel, due at that post with no 15 s hold. The bound reader states
 * the launch itself (started, from the launcher's own result) before the post that carries the turn's settle, so the research holds
 * that settle: a done at the settle and working again at a later first statement (the flash the batch 9 review's M1 removed) is
 * never expected, and a capture serving it fails. A research no statement states holds nothing (it cannot be read); one the reader
 * states unreadable (its own status reads lost, Chat Watch 0.9.69) over a running statement of its own tab is served unknown, so no done
 * is due while it lasts (not graded here); another tab's unreadable leaves that statement held (Chat Watch 0.9.70, the fix review's S1).
 */
// The window's facts are the latest query's own, so every sub-agent task in it is of the current root turn. An earlier turn's agent
// whose lane states records in the window (its Agent call before it) and no task_notification of that lane with a terminal status
// after them is undecidable from the window: the route serves it unknown, so no done is due while it lasts.
function earlierLaneOpen(facts) {
  const calls = new Set(), last = new Map(), ends = new Map();
  for (const e of facts.events) {
    const p = e.payload || {};
    if (e.source !== 'worker' || p.invalid_attribution) continue;
    for (const b of blocks(e)) if (b?.type === 'tool_use' && typeof b.id === 'string') calls.add(b.id);
    if (typeof p.parent_tool_use_id === 'string' && p.parent_tool_use_id) last.set(p.parent_tool_use_id, seq(e));
    if (p.type === 'system' && p.subtype === 'task_notification' && typeof p.tool_use_id === 'string' && TERMINALS.has(p.status)) ends.set(p.tool_use_id, seq(e));
  }
  return [...last].some(([lane, at]) => !calls.has(lane) && !(ends.get(lane) > at));
}
// An earlier turn's agent (its task_started before the window, in the post's whole history), its worker not replaced, still holds:
// with no terminal record of that task after its start (silence is no end), or, launched by a root background Agent call, after
// its natural end (completed or failed) until a root result follows (its hand-back). The route's store reads it the same way.
function earlierAgentOpen(events, from) {
  const sys = (e, subtypes) => e.source === 'worker' && e.payload?.type === 'system' && subtypes.includes(e.payload.subtype) && !e.payload.invalid_attribution;
  const status = e => e.payload.status ?? e.payload.patch?.status;
  const replacedAfter = (sdk, after) => typeof sdk === 'string' && !!sdk && events.some(e => seq(e) > after && e.source === 'worker'
    && ['assistant', 'user', 'result'].includes(e.payload?.type) && root(e.payload) && !e.payload.invalid_attribution
    && typeof e.payload.session_id === 'string' && !!e.payload.session_id && e.payload.session_id !== sdk);
  return events.some(start => {
    const p = start.payload;
    if (!(seq(start) < from && sys(start, ['task_started']) && p.task_type === 'local_agent' && !!p.task_id) || replacedAfter(p.session_id, seq(start))) return false;
    const ends = events.filter(e => seq(e) > seq(start) && sys(e, ['task_updated', 'task_notification']) && TERMINALS.has(status(e))
      && (e.payload.task_id === p.task_id || !!p.tool_use_id && e.payload.tool_use_id === p.tool_use_id));
    if (!ends.length) return true;
    const last = ends.at(-1);
    const rootLaunch = p.is_backgrounded === true && events.some(e => e.source === 'worker' && e.payload?.type === 'assistant' && root(e.payload)
      && !e.payload.invalid_attribution && blocks(e).some(b => b?.type === 'tool_use' && b.id === p.tool_use_id && ['Agent', 'Task'].includes(b.name)));
    return rootLaunch && ends.every(e => NATURAL_ENDS.has(status(e))) && !events.some(e => seq(e) > seq(last) && isRootResult(e))
      && !replacedAfter(p.session_id, seq(last));
  });
}
function subagentHeldAt(facts) {
  return subagentHolds(facts) || earlierLaneOpen(facts) || facts.earlier_agent_open === true;
}
// An earlier turn's background task (a backgrounded local_bash task_started before the window, or a Monitor's own monitor_mcp kind, in
// the post's whole history), its worker not replaced, as one of the window's generations: whichever turn started it, a settle it ran
// at is held as for the window's own (the route's store reads it the same way). Its end is the first terminal record of that task
// (by id or by its tool) after its start.
function earlierBackgroundGenerations(events, from) {
  const sys = (e, subtypes) => e.source === 'worker' && e.payload?.type === 'system' && subtypes.includes(e.payload.subtype) && !e.payload.invalid_attribution;
  const status = e => e.payload.status ?? e.payload.patch?.status;
  const replacedAfter = (sdk, after) => typeof sdk === 'string' && !!sdk && events.some(e => seq(e) > after && e.source === 'worker'
    && ['assistant', 'user', 'result'].includes(e.payload?.type) && root(e.payload) && !e.payload.invalid_attribution
    && typeof e.payload.session_id === 'string' && !!e.payload.session_id && e.payload.session_id !== sdk);
  return events.filter(start => seq(start) < from && sys(start, ['task_started']) && !!start.payload.task_id
    && (start.payload.task_type === 'monitor_mcp' || start.payload.task_type === 'local_bash' && start.payload.is_backgrounded === true)
    && !replacedAfter(start.payload.session_id, seq(start))).map(start => {
    const p = start.payload, end = events.find(e => seq(e) > seq(start) && sys(e, ['task_updated', 'task_notification']) && TERMINALS.has(status(e))
      && (e.payload.task_id === p.task_id || !!p.tool_use_id && e.payload.tool_use_id === p.tool_use_id));
    return { task_id: p.task_id, task_type: 'local_bash', backgrounded: true, root_launch: false, tool: typeof p.tool_use_id === 'string' ? p.tool_use_id : null,
      sdk: typeof p.session_id === 'string' ? p.session_id : null, started: seq(start), terminal: end ? seq(end) : null, end_status: end ? status(end) : null };
  });
}
// An earlier turn's agent still running at a post: its task_started before the window in the post's whole history, its worker not
// replaced, with no terminal record of that task after its start (earlierAgentOpen's first clause, without the hand-back's).
function earlierAgentRunning(events, from) {
  const sys = (e, subtypes) => e.source === 'worker' && e.payload?.type === 'system' && subtypes.includes(e.payload.subtype) && !e.payload.invalid_attribution;
  const status = e => e.payload.status ?? e.payload.patch?.status;
  return events.some(start => {
    const p = start.payload;
    if (!(seq(start) < from && sys(start, ['task_started']) && p.task_type === 'local_agent' && !!p.task_id)) return false;
    const facts = { events };
    return !workerReplaced(facts, p.session_id, seq(start)) && !events.some(e => seq(e) > seq(start) && sys(e, ['task_updated', 'task_notification'])
      && TERMINALS.has(status(e)) && (e.payload.task_id === p.task_id || !!p.tool_use_id && e.payload.tool_use_id === p.tool_use_id));
  });
}
// A sub-agent visibly in flight at a post (Kaj, 2026-11-10: where the parent's own state cannot be read, the route serves it working),
// restated from the records: a local_agent generation of the window with no terminal in the post's records whose own Agent call the
// window states, its worker not replaced; or an earlier turn's agent still running (earlierAgentRunning).
function visibleAgentAt(facts, postEvents, from) {
  const calls = new Set();
  for (const e of facts.events) if (e.source === 'worker' && e.payload?.type === 'assistant' && !e.payload.invalid_attribution)
    for (const b of blocks(e)) if (b?.type === 'tool_use' && typeof b.id === 'string' && ['Agent', 'Task'].includes(b.name)) calls.add(b.id);
  return facts.generations.some(g => g.task_type === 'local_agent' && g.terminal === null && !!g.tool && calls.has(g.tool)
    && !workerReplaced(facts, g.sdk, g.started)) || Number.isFinite(from) && earlierAgentRunning(postEvents, from);
}
// Where no agent is in flight any more after a root result on this route (Kaj, 2026-11-10), restated as its store reads it: the result,
// or the first end record of the last sub-agent that ended after it, the window's own (agentFreePoint over its generations) or an earlier
// turn's (its first terminal record after its start in the post's whole history).
function coworkAgentFreePoint(facts, postEvents, from, result) {
  let point = agentFreePoint(facts, result);
  const sys = (e, subtypes) => e.source === 'worker' && e.payload?.type === 'system' && subtypes.includes(e.payload.subtype) && !e.payload.invalid_attribution;
  const status = e => e.payload.status ?? e.payload.patch?.status;
  if (Number.isFinite(from)) for (const start of postEvents) {
    const p = start.payload;
    if (!(seq(start) < from && sys(start, ['task_started']) && p.task_type === 'local_agent' && !!p.task_id)) continue;
    const end = postEvents.find(e => seq(e) > seq(start) && sys(e, ['task_updated', 'task_notification']) && TERMINALS.has(status(e))
      && (e.payload.task_id === p.task_id || !!p.tool_use_id && e.payload.tool_use_id === p.tool_use_id));
    if (end && seq(end) > seq(result) && seq(end) > seq(point)) point = end;
  }
  return point;
}
// The page-equivalent timeline's transitions with its unknown rows kept (servedTransitions drops them): a stretch the page reads unknown
// is graded by what the route serves there, working while a sub-agent is visibly in flight, ungraded otherwise.
function pageTransitions(rows) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const state = row?.state === 'unknown' ? 'unknown' : servedState(row?.state);
    if (!state || !Number.isFinite(row.t_ms)) continue;
    if (!out.length && state !== 'working') continue;
    if (out.at(-1)?.state !== state) out.push({ t_ms: row.t_ms, state });
  }
  return out;
}
function expectedFromPage({ pageTimeline, envelopes }) {
  const capture = capturePosts(envelopes);
  if (!capture) return null;
  const page = pageTransitions(pageTimeline);
  // The latest query's own window, the records the route's store holds by (lib/browser_cowork.js servedHold).
  const { nativeQueryId } = require('../extensions/chat-watch/cowork-watch-signals');
  const factsAt = t => {
    const post = capture.posts.filter(p => p.t_ms <= t).at(-1);
    if (!post) return null;
    const opening = [...post.events].reverse().find(event => nativeQueryId(event));
    const facts = postFacts(opening ? post.events.filter(e => seq(e) >= seq(opening)) : [], capture.first, capture.origin);
    if (!opening) return facts;
    // The session's scheduled wakes and their deliveries over the post's whole history, each with whether the row serves its next
    // fire (its receipt in the bodies the post holds): whichever turn set it, a wake whose time is served is held its ordinary settle.
    const whole = postFacts(post.events, capture.first, capture.origin, { bodies: post.bodies });
    const held = { ...facts, generations: [...earlierBackgroundGenerations(post.events, seq(opening)), ...facts.generations],
      scheduled: whole.scheduled, deliveries: whole.deliveries, earlier_agent_open: earlierAgentOpen(post.events, seq(opening)) };
    // The settle's hold counts from where no agent is in flight any more (coworkAgentFreePoint); a sub-agent visibly in flight is read too.
    const result = held.results.at(-1);
    // The user's Stop of the window's query (its first root result that is a cancel), and what followed it (afterStopAt); a Stop after a
    // reply of the window that ended the sub-agents holding the row (lateStopAt, Kaj 2026-11-11).
    const stop = held.results.find(r => cancelledSettle(held, r)) || null;
    return { ...held, research: researchesAt(facts.events, post.research), free_point: result ? coworkAgentFreePoint(held, post.events, seq(opening), result) : null,
      visible_agent: visibleAgentAt(held, post.events, seq(opening)), stop, after_stop: stop ? afterStopAt(post.events, stop, 'cowork') : null,
      earlier_running: earlierAgentRunning(post.events, seq(opening)), late_stop: lateStopAt(facts.events, 'cowork', { whole: post.events, from: seq(opening) }) };
  };
  // The Stop after a reply that ended every sub-agent holding the row, with no turn of the parent after it: cancelled (done here) at once,
  // with no 15 s hold for the background work it left (a turn after it is the page's own resume, then as at any settle).
  const lateCancelled = facts => !!facts?.late_stop && !facts.late_stop.turned;
  const pointOf = facts => facts?.free_point || facts?.results.at(-1) || null;
  // After the user's Stop (Kaj, 2026-11-10, "Working, then Done", and the lane's reading of it), as the route's store serves it: working
  // while a sub-agent the Stop left running still runs, or while a turn the parent runs on its own (opened at its own init) runs; cancelled
  // (done here) until such a turn ends after the latest survivor's end, or when it was stopped; a turn ending in an error reads unknown (not
  // graded here); from a done-shaped end on, as at any settle below.
  const settledAfterStop = facts => { const a = facts?.after_stop; return !!a?.last && !a.open && a.survivor_end < seq(a.last) && a.ended === 'done'; };
  const afterStop = (facts, t) => {
    if (!facts) return ['done', 'no post'];
    if (subagentRunning(facts) || facts.earlier_running) return ['working', 'a sub-agent the Stop left running'];
    // A research the stopped turn launched, its status read running (RESEARCH, Kaj 2026-11-12): in flight like a surviving sub-agent.
    if (researchRunningAt(facts)) return ['working', 'a research the Stop left running'];
    const a = facts.after_stop;
    if (a?.open) return ['working', 'a turn of the parent after the Stop'];
    if (researchUnreadableAt(facts)) return [null, 'a research the Stop left running that the reader can no longer read (unknown)'];
    if (!a?.last || a.survivor_end > seq(a.last) || a.ended === 'cancelled') return ['done', 'the Stop (cancelled)'];
    if (a.ended !== 'done') return [null, 'a turn after the Stop that ended in an error (unknown)'];
    if (subagentHeldAt(facts)) return ['working', 'a sub-agent in flight after that turn\'s settle'];
    if (lateCancelled(facts)) return ['done', 'a Stop after that turn\'s reply (cancelled)'];
    const point = pointOf(facts), until = point ? settleUntil(facts, point) : null;
    if (until !== null && t < until && settleOutstanding(facts, point)) return ['working', 'that turn\'s settle held'];
    return ['done', until !== null && t < until ? 'the background work it held for ended' : 'that turn\'s settle'];
  };
  const out = [];
  const push = (t, state, why) => { if (out.at(-1)?.state !== state) out.push({ t_ms: t, state, why }); };
  page.forEach((transition, i) => {
    if (transition.state === 'working') { push(transition.t_ms, 'working', 'the page-equivalent working'); return; }
    const end = page[i + 1]?.t_ms ?? Infinity;
    const instants = [transition.t_ms, ...capture.posts.map(p => p.t_ms).filter(t => t > transition.t_ms && t < end)];
    if (transition.state === 'unknown') {
      // The parent's own state unreadable: working wherever a sub-agent is visibly in flight (Kaj, 2026-11-10); an unknown row is
      // otherwise not graded here.
      for (const t of instants) {
        const facts = factsAt(t);
        if (facts?.visible_agent === true) push(t, 'working', 'a sub-agent visibly in flight, the parent unreadable');
        else if (researchRunningAt(facts)) push(t, 'working', 'a research read running, the parent unreadable');
      }
      return;
    }
    if (factsAt(transition.t_ms)?.stop) {
      // A cancel: each instant of its stretch by what is served after a Stop, with the end of each held settle of a turn after it.
      for (const t of [...instants]) {
        const facts = factsAt(t);
        if (!settledAfterStop(facts)) continue;
        const point = pointOf(facts), until = point ? settleUntil(facts, point) : null;
        if (until !== null && until > transition.t_ms && until < end && !instants.includes(until)) instants.push(until);
      }
      instants.sort((a, b) => a - b);
      for (const t of instants) { const [state, why] = afterStop(factsAt(t), t); if (state) push(t, state, why); }
      return;
    }
    for (const t of instants) {
      const facts = factsAt(t), point = pointOf(facts), until = point ? settleUntil(facts, point) : null;
      if (until !== null && until > transition.t_ms && until < end && !instants.includes(until)) instants.push(until);
    }
    instants.sort((a, b) => a - b);
    let why = 'the hold ran out';
    const at = instants.find(t => {
      const facts = factsAt(t);
      if (!facts || subagentHeldAt(facts)) return false;
      // A research the window launched, its status read running, holds the row until its status ends it (RESEARCH, Kaj 2026-11-12).
      if (researchRunningAt(facts)) { why = 'the research\'s report (its status ended it)'; return false; }
      // One the reader can no longer read is served unknown (not graded here): no done is due until a status read states it again.
      if (researchUnreadableAt(facts)) { why = 'the research\'s report (its status ended it)'; return false; }
      if (lateCancelled(facts)) { why = 'the Stop after the reply (cancelled)'; return true; }
      if (researchStoppedAt(facts)) { why = 'the research was stopped (cancelled)'; return true; }
      const point = pointOf(facts), until = point ? settleUntil(facts, point) : null;
      if (until === null || t >= until) return true;
      if (settleOutstanding(facts, point)) return false;
      why = 'the background work it held for ended';
      return true;
    });
    if (at !== undefined) push(at, 'done', at === transition.t_ms ? 'the page-equivalent done' : why);
  });
  return out;
}

/** gradeHoldTransitions against an expectation built from the page-equivalent timeline (expectedFromPage). */
function gradeHoldFromPage({ pageTimeline, envelopes, rows, earlyMs = 0, lateMs = 0, skipShortMs = 0 }) {
  return gradeHoldTransitions({ envelopes, rows, earlyMs, lateMs, skipShortMs, expected: expectedFromPage({ pageTimeline, envelopes }) });
}

module.exports = { HOLD_MS, capturePosts, postFacts, expectedState, expectedTransitions, expectedFromPage, servedTransitions, gradeHoldTransitions,
  gradeHoldFromPage, wakesPendingAt, wakesHeldAt, settleUntil, settleOutstanding, receiptStatesFire, afterStopAt, stoppedWithin, lateStopAt };
