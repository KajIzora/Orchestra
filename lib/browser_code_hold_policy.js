'use strict';

/*
 * Claude Code in the browser: the served hold policy (Kaj's decision, 2026-11-07; policy version
 * HOLD_V2, 'hold-v2', lib/hold_policy_version.js). The Code store (lib/browser_code.js) applies it to the shared conversation reducer's
 * state (lib/browser_cowork.js reduceCoworkEvents) and the session's own native task joins
 * (lib/claude_code_browser_background_tasks.js, read unchanged: this module never re-joins a record).
 *
 *   SUB-AGENTS   the parent is served working while any sub-agent (an Agent/Task task generation, local_agent,
 *                foreground or background) is natively running, with no timer or cap. A root background Agent's
 *                natural end (completed or failed) then holds it until the root's same-SDK hand-back settle
 *                (resume_settle); a killed or stopped agent awaits none. An agent of an earlier root turn holds every later
 *                settle exactly as one of the current turn does: a background agent busy in one long tool call states no
 *                record while the user chats on, and silence is no end (no silence release). Every end is read from the
 *                records: the task's own terminal, the teardown's killed/stopped pair (both the joins'), and the worker
 *                replaced (a root record stating another worker SDK after it: a restart or a handoff to another worker,
 *                which ends every task the earlier one ran). A terminal lost in a gap of the records is a source gap
 *                (served unknown, below), not a silent agent. An agent the worker starts again (a woken generation: its
 *                own background job's end started it with no SendMessage; or a SendMessage resume) is in flight again from
 *                that start, and each of its hand-backs follows the same rule (Kaj, 2026-11-09): working while it runs,
 *                its natural end holding until the root's hand-back settle, then the background and wake-up rules.
 *   BACKGROUND   a root settle that leaves background work running (a backgrounded local_bash task: a Bash shell,
 *                a Monitor, a server; the root's own or a child's) is served working while that work still runs, until
 *                HOLD_MS after that settle, then done, with the running work served beside it in the census
 *                (lib/browser_code_background_census.js). Work that ends natively inside the HOLD_MS (its own
 *                terminal: completed, failed, killed, stopped, cancelled) releases the hold at the post that states
 *                that end: with nothing still running the row is served as it is without a hold (done, or the woken
 *                turn its end's notification opens), main's hold-v2 rule on every platform (Grok, Cursor, Codex and
 *                AGY hold only while their own work still runs; lib/signal_session/expected_hold_registry.js
 *                stopHoldV2Anchors: "nothing still running within the hold behaves as normal"). The census entry
 *                leaves when its task ends natively.
 *   WAKE-UPS     a root settle with a self-scheduled wake pending (a successful send_later call, the root's own or a
 *                sub-agent's, whose scheduled delivery, a client queued_notification, had not arrived by the settle, and that
 *                no delete_trigger call naming its trigger ended: a deleted wake holds nothing, whenever the delete; nor one whose
 *                latest update_trigger record states it disabled, ended or suspended, or repeating: recurring schedules are never
 *                held) whose next fire the row serves (the call's own receipt states it in the session's consented bodies, or the
 *                trigger record of the latest update_trigger call naming its trigger: the board's "wakes at HH:MM", only under the
 *                body opt-in; lib/browser_code_scheduled_wakes.js callFireAt, CHANGE) is
 *                served the ordinary settle: working until HOLD_MS after the settle, then done with the wake served
 *                as a scheduled task (lifecycle.native_schedules, shown whatever the row's state, its owner named where the
 *                call's own lane states it). The wake's own turn is working when it fires: the shared notification rule's
 *                own generation, unchanged. A wake whose next fire the row does not serve ("scheduled (time not stated)": no
 *                body opt-in, or a receipt stating no fire time) follows the contract's no-signal wake-up rule (Kaj,
 *                2026-11-09, which ended the 2026-11-08 deferral; no route keeps an earlier wake hold, and this route held
 *                none): done at the settle with no "next" line, working when the wake fires.
 *   WOKEN TURNS  after the parent settled done, a turn the worker runs on its own is served working, bound to the waking
 *                event's own turn: a task of the settled SDK running at that settle wakes the worker (a running Monitor's
 *                events, a running agent's messages, and its natural end's notification; a killed or stopped task wakes
 *                nothing), and so does the natural end of a task the root launched that the settled turn came too late to
 *                take (one after that turn's last root assistant or user record: the worker delivers it to the root once the
 *                settle ends the turn; live 2026-11-09 R8v3, an agent's fourth hand-back after the root's final text and before
 *                its result, which the root took in a turn of its own), and so does a scheduled delivery after the settle (a
 *                client queued_notification, whose turn the
 *                shared notification rule serves itself when it recognizes it). The turn opens at the first root assistant or
 *                user record of that SDK after the settle that names no other query and follows such a waking event, and is
 *                open until that SDK's next root result (or the worker replaced); then the rules above apply at that settle
 *                (so a Monitor's woken turns show working, then done again: the accepted flicker). With no waking event no
 *                record opens one: a stray root record after a settle with nothing running and nothing delivered is no woken
 *                turn, and a task's end alone opens nothing either (a task killed with its torn-down worker has no woken
 *                turn, so it never holds the parent).
 *   CANCELLED    a turn the user stopped (the conversation reducer's cancelled) while a sub-agent the app keeps running is
 *                still in flight (its local_agent generation running, its worker not replaced) is served working until that
 *                sub-agent ends, blocked while its own lane waits on the user, then cancelled; background work it leaves
 *                shows only in the census (Kaj, 2026-11-09). A sub-agent the Stop ended (its killed/stopped pair) holds
 *                nothing: cancelled at once, as before. A turn the parent runs on its own after the Stop (the one that takes a
 *                surviving sub-agent's hand-back, or any other a waking event opens: a left-behind job's end, a Monitor's
 *                event) is working while it runs, opened as WOKEN TURNS open after the latest root result (blocked while a
 *                gate asked in it waits on the user), and its result decides the row: stopped by the user (a cancel terminal
 *                reason, or error_during_execution after an interrupt the worker acknowledged within the turn), cancelled;
 *                otherwise the Stop no longer decides the row, and that result is served as the route serves any root result
 *                (done, with the holds and woken turns above; an error end as the route serves one: the joins settle a
 *                hand-back only on a completed reply, so a hand-back turn that ends in an error leaves it due, as without a
 *                Stop). Until such a turn ends after the latest end of a sub-agent that survived the Stop, the row is
 *                cancelled: between that end and the turn's first record, when no turn follows it, and when a survivor ends
 *                after an intervening turn with no turn after it (Kaj, 2026-11-10, "Working, then Done", and the lane's
 *                reading of it the same day; afterStop). No hold is invented for a turn that has not opened.
 *   LATE STOP    a Stop the user presses after the parent replied, while the row is held working only because sub-agents run,
 *                that ends them (Kaj, 2026-11-11, his choice "Cancelled": the Stop ended the work the row was waiting on; the
 *                shape live on the Cowork route, private run merged-ST1-stop-20261111), is cancelled. Exactly: a client interrupt
 *                after the latest query's root result, with no woken turn open at it, that the worker acknowledged (its
 *                control_response success naming the request), while one or more local_agent generations ran (no end record of
 *                their own before it) and no root background agent's natural end awaited its hand-back, where each of those
 *                generations' first end record after it is killed or stopped (the worker's killed/stopped pair) and the
 *                acknowledgement and those ends come before any root result, client query or root assistant or user record of
 *                the parent after it. The cancel rests on the latest of those records and takes its clock (the snapshot's
 *                stop_after_reply; a read that carried an agent's end before the acknowledgement served done, and the watch takes
 *                the cancel). Background work it leaves shows only in the census (no 15 s hold). A turn the parent runs on its own
 *                after it (a left-behind job's end or a Monitor's event waking it) follows the after-Stop rules above: working
 *                while it runs (blocked while a gate asked in it waits on the user), cancelled if it was itself stopped (an
 *                interrupt of its own), otherwise served from its result as any root result (lateStop). Until 2026-11-11 such a
 *                Stop was served done (the sub-agent hold released at the agent's killed/stopped pair; its lane cancelled).
 *                Served as before, the decision not covering them: an interrupt the worker never acknowledges; a Stop while only
 *                background work holds the row (its 15 s, then done) or at a hand-back awaiting its turn; the natural end of a held
 *                sub-agent a Stop left running (working while it runs, then served as without the Stop, its hand-back). Decided by
 *                Kaj (2026-11-11, asked after the batch-3 review), a case the first decision did not name: that sub-agent's later killed or
 *                stopped end with nothing of the parent between is this Stop's (cancelled), where it was done before.
 *   PRECEDENCE   blocked over working over done or cancelled: the conversation reducer serves a gate of any agent (the
 *                parent's or a sub-agent's, before or after the parent's own settle) as needs_input, which no hold above
 *                overrides. A sub-agent visibly in flight is working even where the parent's own state cannot be read (the
 *                conversation reducer's unknown, or a gap of the task records that is not the sub-agent's own: Kaj,
 *                2026-11-10); unknown stays for a sub-agent whose own records are refused, or a row with nothing in flight seen.
 *   NO AGENT     the background and wake-up holds count their 15 s from when no agent is in flight any more: the settle, or
 *   IN FLIGHT    the end of the last sub-agent stopped after it while a job still runs (Kaj, 2026-11-10; agentFreePoint).
 *
 * The settle's clock: the hold runs from min(the settle record's own created_at, the page's observation time of the
 * post that first carried it) and ends HOLD_MS later on the server clock, or earlier at the post whose records end the
 * last background work it held for (with no wake held). A settle the store first sees after that (a hidden tab's
 * throttled reads) is served done at once. The release at HOLD_MS is applied on read (lib/browser_code.js view),
 * so no post is needed for it; a capture's replay evaluates it at that instant (lib/claude_web_recording.js
 * reduceNative). The HOLD_MS settle is the only timer here: every other hold ends only by what the records state, and a
 * lost page (no post for SOURCE_FRESH_MS) is served unavailable, never done because time passed.
 * Every other state (a working or gated turn, a cancel with no sub-agent still in flight and no hand-back turn after it, a
 * source gap, an unknown) is served as the conversation reducer and the task joins state it, as before. LEGACY_HOLD_POLICY keeps the reducer's previous
 * hold exactly (a running root Bash/Monitor held with no timer, a running background Agent never held): the policy
 * banked captures recorded before this one replay under (claude_web recordings without served_hold_policy), and the
 * page-equivalent reduction a capture's own page state is graded against. Its one addition (2026-11-09): the root's own
 * turn that takes a natural end its settled turn came too late to take (openWokenTurn lateOnly), which the page shows as a
 * turn of its own; no banked recording holds such an end, so each replays as it did.
 * The policy is a required argument of the Code store (normalizePolicy): the live server's store passes the live one
 * (lib/browser_chat.js), and every replay, grade and validator the policy its recording was banked under.
 */

const HOLD_MS = 15000;
// The policy versions (lib/hold_policy_version.js: one name per policy, whichever surface serves it).
const { HOLD_V2, LEGACY_HOLD_POLICY, HOLD_POLICIES } = require('./hold_policy_version');
// An agent's natural ends: its completion notifies the root, which hands back in a turn of its own. A killed or stopped agent (a
// TaskStop inside the root's own turn, the user's Stop of the task, the worker torn down with it) awaits no hand-back: if the root
// is woken after all, the woken-turn rule serves that turn.
const NATURAL_ENDS = new Set(['completed', 'failed']);

const seq = event => Number(event?.sequence_num);
const rootRecord = p => !Object.hasOwn(p || {}, 'parent_tool_use_id') || p.parent_tool_use_id === null;
// A record of the woken turn names no query, or only the current one (a woken result may name the settled query).
function namesNoOtherQuery(p, turnId) {
  const named = [...(p.user_message_uuid != null ? [p.user_message_uuid] : []),
    ...(Array.isArray(p.user_message_uuids) ? p.user_message_uuids : [])];
  return !named.length || !!turnId && named.every(id => id === turnId);
}
const rootResult = event => event?.source === 'worker' && event.payload?.type === 'result' && rootRecord(event.payload)
  && !event.payload.invalid_attribution;
const generationsOf = facts => Array.isArray(facts?.task_generations) ? facts.task_generations : Array.isArray(facts?.tasks) ? facts.tasks : [];

function normalizePolicy(value) {
  if (value === undefined || value === null) throw new TypeError('a Code served hold policy is required (the live store\'s, or the one a recording was banked under)');
  if (!HOLD_POLICIES.includes(value)) throw new TypeError(`unknown Code served hold policy: ${value}`);
  return value;
}

/**
 * The sequence of the first root record (assistant, user or result) after `after` that states a worker SDK other than `sdk`: the
 * session's worker was replaced there (restarted, or handed off to another worker), which ends every task the earlier one ran
 * (its agents and shells run inside it). Infinity when the records state none.
 */
function workerReplacedAfter(events, sdk, after) {
  if (typeof sdk !== 'string' || !sdk || !Number.isFinite(after)) return Infinity;
  for (const e of Array.isArray(events) ? events : []) {
    const p = e?.payload;
    if (seq(e) > after && e.source === 'worker' && ['assistant', 'user', 'result'].includes(p?.type) && rootRecord(p)
      && !p.invalid_attribution && typeof p.session_id === 'string' && p.session_id && p.session_id !== sdk) return seq(e);
  }
  return Infinity;
}

/**
 * The sub-agent hold the task joins state (HOLD_V2), over the session's records `events`: a local_agent generation still running
 * (whichever root turn started it), whose worker the records do not state replaced; or a root background Agent generation whose
 * natural end still awaits the root's same-SDK hand-back settle (the worker not replaced since that end).
 */
/** The local_agent generations still running natively whose worker the records do not state replaced (sub-agents in flight). */
function runningSubagents(facts, events = []) {
  return generationsOf(facts).filter(t => t?.task_type === 'local_agent' && t.state === 'running'
    && workerReplacedAfter(events, t.session_id, t.started_sequence) === Infinity);
}

// The joins' problems that leave no task readable (they stop before any join).
const HISTORY_PROBLEMS = new Set(['incomplete_or_ambiguous_history', 'invalid_scope_or_history']);
/**
 * The sub-agents visibly in flight: running (runningSubagents) with none of their own records refused (its task, its launch or its
 * own lane's records, as the joins' refusals name them). A refused record of anything else (another task, the root's own) leaves a
 * sub-agent visible (Kaj, 2026-11-10: a sub-agent in flight is Working even where the parent's own state cannot be read; Unknown
 * stays for a sub-agent whose own source is unreadable, or a row where nothing in flight can be seen).
 */
function visibleSubagents(facts, events = []) {
  if (!facts || (Array.isArray(facts.problems) ? facts.problems : []).some(p => HISTORY_PROBLEMS.has(p))) return [];
  const refusals = Array.isArray(facts.refusals) ? facts.refusals : [];
  return runningSubagents(facts, events).filter(t => !refusals.some(r => r.task_id === t.task_id || r.tool_use_id === t.tool_id
    || r.launch_tool_id === t.tool_id || r.parent_tool_use_id === t.child_id || r.tool_use_id === t.child_id));
}

const END_STATUSES = new Set(['completed', 'failed', 'killed', 'stopped', 'cancelled']);
/**
 * Where no agent is in flight any more after a settle: the settle itself, or the first end record of the last sub-agent that ended
 * after it (one killed or stopped awaits no hand-back settle, and one that ended naturally is only reached here once its hand-back
 * settled before it). The background and wake-up holds count their 15 s from it (Kaj, 2026-11-10: the frozen text's "when no agent is
 * in flight any more", not the parent's settle when the last sub-agent is killed later while a job still runs).
 */
function agentFreePoint(facts, events, settle) {
  const list = Array.isArray(events) ? events : [];
  let point = settle;
  for (const t of generationsOf(facts)) {
    if (t?.task_type !== 'local_agent' || t.state === 'unknown' || !Number.isFinite(t.terminal_sequence) || !(t.terminal_sequence > seq(settle))) continue;
    const end = list.find(e => seq(e) > t.started_sequence && seq(e) <= t.terminal_sequence && e.source === 'worker' && e.payload?.type === 'system'
      && ['task_updated', 'task_notification'].includes(e.payload.subtype) && e.payload.task_id === t.task_id && END_STATUSES.has(e.payload.status));
    if (end && seq(end) > seq(point)) point = end;
  }
  return point;
}

function subagentHold(facts, events = []) {
  const generations = generationsOf(facts);
  const replaced = (t, after) => workerReplacedAfter(events, t.session_id, after) < Infinity;
  const running = runningSubagents(facts, events).length > 0;
  const handBack = generations.some(t => t?.resume_settle === true && NATURAL_ENDS.has(t.native_status) && t.parent_settled === false
    && !replaced(t, t.terminal_sequence));
  return { running, hand_back: handBack, held: running || handBack };
}

/** Background work running at native sequence `at`: a backgrounded local_bash generation started before it, not ended by it. */
function backgroundRunningAt(facts, at) {
  return generationsOf(facts).filter(t => t?.task_type === 'local_bash' && t.is_backgrounded === true && t.state !== 'unknown'
    && t.started_sequence < at && (t.terminal_sequence === null || t.terminal_sequence > at)).map(t => t.task_id);
}

/**
 * The background work a settle at native sequence `at` is still held for: a backgrounded local_bash generation started before
 * it whose records state no end yet (still running: no native terminal so far). Work that ended after the settle holds nothing.
 */
function backgroundStillRunning(facts, at) {
  return generationsOf(facts).filter(t => t?.task_type === 'local_bash' && t.is_backgrounded === true && t.state === 'running'
    && t.terminal_sequence === null && t.started_sequence < at).map(t => t.task_id);
}

/** The latest root result of the history (the settle the current state rests on), or null. */
function latestRootResult(events) {
  let last = null;
  for (const event of Array.isArray(events) ? events : []) if (rootResult(event)) last = event;
  return last;
}

/**
 * The sequence of the last root worker assistant or user record of `sdk` before native sequence `at` (the settle), after the root
 * result before it (the settled turn's own records), or null when that turn states none.
 */
function lastRootTurnRecord(events, sdk, at) {
  let last = null;
  for (const event of events) {
    const n = seq(event);
    if (!(n < at)) break;
    if (rootResult(event)) last = null;
    else if (event.source === 'worker' && ['assistant', 'user'].includes(event.payload?.type) && rootRecord(event.payload)
      && !event.payload.invalid_attribution && event.payload.session_id === sdk) last = n;
  }
  return last;
}

/**
 * `lateOnly` (the legacy policy's page-equivalent reduction, lib/browser_code.js): only a natural end the settled turn came too late
 * to take wakes the worker (the page shows the root's turn that takes it as a turn of its own; the legacy policy's other holds are
 * unchanged, and no banked recording holds such an end).
 * The woken turn open after the latest root result, or null: the turn a waking event runs (see WOKEN TURNS above). A task of the
 * settled SDK running at the settle (started before it, not ended by it) is what wakes the worker: while it still runs, and after
 * its natural end (its notification); one killed or stopped before the opener wakes nothing. So is a task the root launched whose
 * natural end fell after the settled turn's last root assistant or user record (lastRootTurnRecord): that turn could not take it,
 * and the worker delivers it to the root after the settle (live 2026-11-09 R8v3; a sub-agent's own job's end goes to that agent). A scheduled delivery after the settle
 * (a client queued_notification) wakes it too. The opener is the first root assistant or worker user record of that SDK after the
 * settle naming no other query at which such a waking event stands; the turn is open until that SDK's next root result, or until
 * the records state the worker replaced after it. Bookkeeping (system, notification, rate-limit, control) records never open one.
 */
function openWokenTurn(events, turnId, facts = null, { lateOnly = false } = {}) {
  const settle = latestRootResult(events);
  const sdk = settle?.payload?.session_id;
  if (!settle || typeof sdk !== 'string' || !sdk) return null;
  const at = seq(settle), list = Array.isArray(events) ? events : [];
  // The settled turn's last root assistant or user record of that SDK: a natural end after it came too late for the turn to take.
  const lastOwn = lastRootTurnRecord(list, sdk, at);
  const late = t => t.parent_id === null && lastOwn !== null && t.terminal_sequence !== null && t.terminal_sequence < at
    && t.terminal_sequence > lastOwn && NATURAL_ENDS.has(t.native_status);
  const wakers = generationsOf(facts).filter(t => t?.session_id === sdk && t.state !== 'unknown' && t.started_sequence < at
    && (lateOnly ? late(t) : t.terminal_sequence === null || t.terminal_sequence > at || late(t)));
  const deliveries = lateOnly ? [] : list.filter(e => seq(e) > at && e.source === 'client' && e.payload?.type === 'queued_notification' && !e.payload.invalid_attribution).map(seq);
  if (!wakers.length && !deliveries.length) return null;
  const waking = sequence => deliveries.some(d => d < sequence)
    || wakers.some(t => t.terminal_sequence === null || t.terminal_sequence > sequence || NATURAL_ENDS.has(t.native_status));
  const opener = list.find(event => seq(event) > at && event.source === 'worker'
    && ['assistant', 'user'].includes(event.payload?.type) && rootRecord(event.payload) && !event.payload.invalid_attribution
    && event.payload.session_id === sdk && namesNoOtherQuery(event.payload, turnId) && waking(seq(event)));
  if (!opener || workerReplacedAfter(events, sdk, seq(opener)) < Infinity) return null;
  return { opened_sequence: String(opener.sequence_num), opened_event_id: opener.event_id, sdk_session_id: sdk,
    after_settle_event_id: settle.event_id };
}

/**
 * After the user's Stop (CANCELLED above; Kaj, 2026-11-10): `base` is the conversation reducer's cancelled snapshot (its
 * native_terminal_event_id the Stop's own root result), `facts` the task joins, `events` the session's records. The sub-agents that
 * survived the Stop are the local_agent tasks one of whose generations started before the Stop's result and was not ended by it, their
 * worker not replaced; `survivor_end` is the latest terminal of any of their generations after the Stop (natural or killed: -Infinity
 * while none ended); `last` the latest root result of the stopped turn's SDK after the Stop (the end of a turn the parent ran on its own
 * after it), or null. Null when the records hold no Stop result.
 */
function afterStop(events, base, facts) {
  const list = Array.isArray(events) ? events : [];
  const stop = list.find(e => e.event_id === base?.native_terminal_event_id && rootResult(e)) || null;
  const sdk = stop?.payload?.session_id;
  if (!stop || typeof sdk !== 'string' || !sdk) return null;
  const at = seq(stop), agents = generationsOf(facts).filter(t => t?.task_type === 'local_agent' && t.state !== 'unknown');
  const survivors = new Set(agents.filter(t => t.started_sequence < at && (t.terminal_sequence === null || t.terminal_sequence > at)
    && workerReplacedAfter(list, t.session_id, t.started_sequence) === Infinity).map(t => t.task_id));
  const ends = agents.filter(t => survivors.has(t.task_id) && Number.isFinite(t.terminal_sequence) && t.terminal_sequence > at).map(t => t.terminal_sequence);
  let last = null;
  for (const e of list) if (seq(e) > at && rootResult(e) && e.payload.session_id === sdk) last = e;
  return { stop, survivor_end: ends.length ? Math.max(...ends) : -Infinity, last };
}

// The shared cancel rule's terminal reasons (extensions/chat-watch/cowork-watch-signals.js rootTerminalState).
const CANCEL_REASONS = new Set(['cancelled', 'canceled', 'aborted', 'interrupted', 'stopped']);
/**
 * Whether a root result ended its turn by the user's Stop: a cancel terminal reason, or error_during_execution after a client interrupt
 * the worker acknowledged within that turn (after the root result before it, and after `floor`: a turn the parent runs on its own after a
 * Stop of the parent's reply runs from that Stop's own records on, LATE STOP below). A turn that ends in any other error is not stopped.
 */
function stoppedResult(events, result, floor = -Infinity) {
  const list = Array.isArray(events) ? events : [], p = result?.payload || {}, at = seq(result);
  if (CANCEL_REASONS.has(p.terminal_reason)) return true;
  if (p.subtype !== 'error_during_execution') return false;
  let from = Number.isFinite(floor) ? floor : -Infinity;
  for (const e of list) if (seq(e) < at && rootResult(e)) from = Math.max(from, seq(e));
  const within = e => seq(e) > from && seq(e) < at;
  const asked = new Set(list.filter(e => within(e) && e.source === 'client' && e.payload?.type === 'control_request'
    && e.payload.request?.subtype === 'interrupt').map(e => e.payload.request_id).filter(Boolean));
  return list.some(e => within(e) && e.source === 'worker' && e.payload?.type === 'control_response' && e.payload.response?.subtype === 'success'
    && asked.has(e.payload.response.request_id));
}

const STOP_ENDS = new Set(['killed', 'stopped']);
const endStatus = e => e?.payload?.status ?? e?.payload?.patch?.status;
// One end record of a task (its own id): its task_updated or task_notification stating a terminal status.
const isTaskEnd = (e, taskId) => e?.source === 'worker' && e.payload?.type === 'system' && ['task_updated', 'task_notification'].includes(e.payload.subtype)
  && !e.payload.invalid_attribution && e.payload.task_id === taskId && END_STATUSES.has(endStatus(e));
const isClientQuery = e => e?.source === 'client' && e.payload?.type === 'user' && e.payload.shouldQuery !== false && rootRecord(e.payload)
  && !e.payload.invalid_attribution;
const completedReply = e => rootResult(e) && e.payload.subtype === 'success' && e.payload.terminal_reason === 'completed'
  && e.payload.stop_reason === 'end_turn' && e.payload.is_error === false;
/**
 * The user's Stop after the parent's reply (LATE STOP, CANCELLED above; Kaj, 2026-11-11), over the session's records `events` and the
 * task joins `facts`: the first client interrupt after the latest query (a client control_request, subtype interrupt) that
 *   came after the parent's turn ended: after a root result of the latest query's turn (`settle`, the latest before it), with no woken
 *     turn open at it (openWokenTurn over the records before it);
 *   came while sub-agents held the row: one or more local_agent generations running at it (started before it, no end record of their
 *     own before it, their worker not stated replaced before it), and no root background agent's natural end still awaiting its hand-back
 *     there (no completed reply of its SDK between that end and the interrupt: that one holds the row and this Stop did not end it);
 *   ended every one of them: each one's first end record after it is killed or stopped (the worker's killed/stopped pair), its worker not
 *     replaced before that end;
 *   and that the worker acknowledged (its control_response success naming the request);
 * the acknowledgement and every such end stated before anything else of the parent follows the interrupt (a root result, a root assistant
 * or user record of the settle's SDK, a client query). Returns null, or { interrupt, sequence, settle, sdk, point (the latest of the
 * acknowledgement and those ends: the record the cancel rests on), last (the latest root result of that SDK after the interrupt: the end
 * of a turn the parent ran on its own after the Stop), or null }.
 */
function lateStop(events, facts, turnId = '') {
  const list = Array.isArray(events) ? events : [];
  let queryAt = -Infinity;
  for (const e of list) if (isClientQuery(e)) queryAt = seq(e);
  const agents = generationsOf(facts).filter(t => t?.task_type === 'local_agent');
  for (const ask of list) {
    const p = ask?.payload;
    if (!(seq(ask) > queryAt) || ask.source !== 'client' || p?.type !== 'control_request' || p.request?.subtype !== 'interrupt'
      || typeof p.request_id !== 'string' || !p.request_id || p.invalid_attribution) continue;
    const at = seq(ask), prior = list.filter(e => seq(e) < at), settle = latestRootResult(prior), sdk = settle?.payload?.session_id;
    if (!settle || !(seq(settle) > queryAt) || typeof sdk !== 'string' || !sdk || openWokenTurn(prior, turnId, facts)) continue;
    const next = list.find(e => seq(e) > at && (rootResult(e) || isClientQuery(e) || e.source === 'worker' && ['assistant', 'user'].includes(e.payload?.type)
      && rootRecord(e.payload) && !e.payload.invalid_attribution && e.payload.session_id === sdk));
    const before = e => !!e && seq(e) > at && (!next || seq(e) < seq(next));
    const ack = list.find(e => before(e) && e.source === 'worker' && e.payload?.type === 'control_response' && e.payload.response?.subtype === 'success'
      && e.payload.response.request_id === p.request_id);
    if (!ack) continue;
    const ends = [];
    let holds = true;
    for (const t of agents) {
      if (!(t.started_sequence < at)) continue;
      const first = list.find(e => seq(e) > t.started_sequence && isTaskEnd(e, t.task_id)), replaced = workerReplacedAfter(list, t.session_id, t.started_sequence);
      if (first && seq(first) < at || replaced < at) {
        // Ended before the Stop; a natural end still awaiting its hand-back held the row there, and this Stop did not end it.
        if (t.resume_settle === true && first && seq(first) < at && NATURAL_ENDS.has(endStatus(first)) && !(replaced < seq(first))
          && !list.some(e => seq(e) > seq(first) && seq(e) < at && completedReply(e) && e.payload.session_id === t.session_id)) { holds = false; break; }
        continue;
      }
      if (!before(first) || !STOP_ENDS.has(endStatus(first)) || replaced < seq(first)) { holds = false; break; }
      ends.push(first);
    }
    if (!holds || !ends.length) continue;
    const point = [ack, ...ends].reduce((a, b) => seq(b) > seq(a) ? b : a);
    let last = null;
    for (const e of list) if (seq(e) > at && rootResult(e) && e.payload.session_id === sdk) last = e;
    return { interrupt: ask, sequence: at, settle, sdk, point, last };
  }
  return null;
}
/** What a served late Stop states (the record its cancel rests on, its own clock): the store's snapshot and the watch read it. */
function lateStopFacts(late) {
  return { interrupt_event_id: late.interrupt.event_id, interrupt_sequence: String(late.interrupt.sequence_num), from_event_id: late.point.event_id,
    from_sequence: String(late.point.sequence_num), at: late.point.created_at || null };
}

/** Whether a gate the conversation reducer states pending (`base.pending_gates`) was asked after native sequence `after`. */
function gatePendingAfter(base, events, after) {
  const list = Array.isArray(events) ? events : [];
  return (Array.isArray(base?.pending_gates) ? base.pending_gates : []).some(gate => list.some(e => e.payload?.type === 'control_request'
    && e.payload.request_id === gate?.request_id && seq(e) > after));
}

/**
 * The served state of one Code session under `policy` (HOLD_V2). `base` is the conversation reducer's
 * snapshot, `facts` the task joins (null for a history with no task record), `wakesHeldAt(sequence)` the number of
 * self-scheduled wakes pending at a native sequence whose next fire the row serves (lib/browser_code_scheduled_wakes.js
 * wakesWithServedFireAt; a wake whose time the row does not state is not counted), `anchor(settleEvent)` the store's anchor for
 * a settle ({ anchor_ms, until_ms }, fixed once first seen). Returns { state, hold, woken, resume_hold, subagent, after_stop[, late_stop] }:
 *   hold   null, { kind: 'sub_agent' } (no timer), or { kind: 'background' | 'wake', settle_event_id,
 *          settle_sequence, settled_at, anchor_ms, until_ms, tasks, wakes } (released on read at until_ms; `tasks` the
 *          background work still running, released at the post whose records end the last of it with no wake held).
 *   after_stop  true where a Stop's cancel no longer decides the row: a turn the parent runs on its own after it, and every state
 *          served from such a turn's result on (CANCELLED above); the watch re-arms or corrects a cancelled clear on it.
 *   late_stop  on the cancel a Stop after the parent's reply serves (LATE STOP above): { interrupt_event_id, interrupt_sequence,
 *          from_event_id, from_sequence, at } (the record the cancel rests on and its clock); the store serves its time as the cancel's.
 */
function servedCodeState({ base, facts = null, events = [], wakesHeldAt = () => 0, anchor, blockedLanes = new Set() }) {
  let state = base?.native_state || 'unknown';
  let out = (value, extra = {}) => ({ state: value, hold: null, woken: null, resume_hold: false, subagent: false, after_stop: false, ...extra });
  // A sub-agent visibly in flight wins over a done, cancelled or unreadable parent state (Kaj, 2026-11-10, "which state wins"): a Stop
  // the app let a sub-agent survive (CANCELLED above), or a parent whose own state cannot be read (the conversation reducer's unknown,
  // or a gap of the task records that is not the sub-agent's own) is served working, blocked while that sub-agent's own lane waits on
  // the user. A sub-agent whose own records are refused is not visible: the row stays unknown.
  if (state === 'cancelled' || state === 'unknown' || state === 'done' && facts?.source_gap) {
    const visible = visibleSubagents(facts, events);
    if (visible.length) return out(visible.some(t => blockedLanes.has(t.child_id)) ? 'needs_input' : 'working', {
      hold: { kind: 'sub_agent', running: true, hand_back: false, ...(state === 'cancelled' ? { after_cancel: true } : { parent_unreadable: true }) },
      resume_hold: true, subagent: true });
  }
  // After the Stop, with no sub-agent in flight any more (CANCELLED above, Kaj 2026-11-10): a turn the parent runs on its own is working,
  // as a woken turn after the latest root result (blocked while a gate asked in it waits on the user); the row stays cancelled until such
  // a turn ends after the latest end of a sub-agent that survived the Stop, unless that turn was itself stopped; from that turn's result
  // on it is served as the route serves any root result (below).
  if (state === 'cancelled' && facts && !facts.source_gap) {
    const after = afterStop(events, base, facts);
    if (after) {
      const woken = openWokenTurn(events, base.native_turn_id || '', facts);
      if (woken) return out(gatePendingAfter(base, events, Number(woken.opened_sequence) - 1) ? 'needs_input' : 'working',
        { woken: { ...woken, after_stop: true }, resume_hold: true, after_stop: true });
      if (!after.last || after.survivor_end > seq(after.last) || stoppedResult(events, after.last)) return out('cancelled');
      state = 'done';
      const plain = out;
      out = (value, extra = {}) => ({ ...plain(value, extra), after_stop: true });
    }
  }
  // The user's Stop after the parent's reply (LATE STOP above, Kaj 2026-11-11): it ended every sub-agent that held the row once the
  // parent's turn had ended, so the row is cancelled (background work left behind shows only in the census: no 15 s hold), until a turn
  // the parent runs on its own after it: working while that turn runs (blocked while a gate asked in it waits on the user), and its result
  // decides the row as after a Stop of the parent's own turn: stopped, cancelled; otherwise served as any root result (below).
  if (['done', 'working', 'needs_input'].includes(state) && facts && !facts.source_gap) {
    const late = lateStop(events, facts, base.native_turn_id || '');
    if (late) {
      const woken = openWokenTurn(events, base.native_turn_id || '', facts);
      if (woken && Number(woken.opened_sequence) > late.sequence) return out(gatePendingAfter(base, events, Number(woken.opened_sequence) - 1) ? 'needs_input' : 'working',
        { woken: { ...woken, after_stop: true }, resume_hold: true, after_stop: true });
      if (late.last) {
        if (stoppedResult(events, late.last, seq(late.point))) return { ...out('cancelled'), after_stop: false };
        const plain = out;
        out = (value, extra = {}) => ({ ...plain(value, extra), after_stop: true });
      } else if (state === 'done' && !subagentHold(facts, events).held) return { ...out('cancelled', { late_stop: lateStopFacts(late) }), after_stop: false };
    }
  }
  if (state !== 'done') return out(state);
  if (facts && facts.source_gap) return out('unknown');
  const sub = facts ? subagentHold(facts, events) : { held: false };
  if (sub.held) return out('working', { hold: { kind: 'sub_agent', running: !!sub.running, hand_back: !!sub.hand_back },
    resume_hold: true, subagent: true });
  const woken = openWokenTurn(events, base.native_turn_id || '', facts);
  if (woken) return out('working', { woken, resume_hold: true });
  const settle = latestRootResult(events);
  if (!settle) return out('done');
  // Held only while something it holds for is still outstanding: background work that ran when no agent was in flight any more and
  // still runs, or a wake pending then whose next fire the row serves (its ordinary settle). Nothing outstanding: served as without a
  // hold. That moment is the settle, or the end of the last sub-agent stopped after it (agentFreePoint), which the 15 s count from.
  const point = facts ? agentFreePoint(facts, events, settle) : settle;
  const tasks = facts ? backgroundStillRunning(facts, seq(point)) : [];
  const wakes = Math.max(0, Number(wakesHeldAt(seq(point))) || 0);
  if (!tasks.length && !wakes) return out('done');
  const anchored = typeof anchor === 'function' ? anchor(point) : null;
  if (!anchored || !Number.isFinite(anchored.until_ms)) return out('done');
  return out('working', { resume_hold: true, hold: { kind: tasks.length ? 'background' : 'wake', settle_event_id: settle.event_id,
    settle_sequence: String(settle.sequence_num), settled_at: settle.created_at || null,
    ...(point !== settle ? { from_event_id: point.event_id, from_sequence: String(point.sequence_num), from_at: point.created_at || null } : {}),
    anchor_ms: anchored.anchor_ms, until_ms: anchored.until_ms, tasks, wakes } });
}

/** The anchor of a settle first seen at `observedMs` (the page's observation clock): min(own clock, observation). */
function settleAnchor(settle, observedMs) {
  const own = Date.parse(settle?.created_at || '');
  const seen = Number.isFinite(observedMs) ? observedMs : NaN;
  const anchorMs = Number.isFinite(own) && Number.isFinite(seen) ? Math.min(own, seen) : Number.isFinite(own) ? own : seen;
  return Number.isFinite(anchorMs) ? { event_id: settle.event_id, anchor_ms: anchorMs, until_ms: anchorMs + HOLD_MS } : null;
}

/** A timed hold (background or wake) that has run out by `nowMs`. */
function holdReleased(hold, nowMs) {
  return !!hold && (hold.kind === 'background' || hold.kind === 'wake') && Number.isFinite(hold.until_ms) && Number.isFinite(nowMs)
    && nowMs >= hold.until_ms;
}

module.exports = { HOLD_MS, HOLD_V2, LEGACY_HOLD_POLICY, HOLD_POLICIES, NATURAL_ENDS, normalizePolicy, subagentHold, runningSubagents,
  visibleSubagents, agentFreePoint,
  backgroundRunningAt, backgroundStillRunning, latestRootResult, lastRootTurnRecord, openWokenTurn, afterStop, stoppedResult, lateStop, lateStopFacts,
  gatePendingAfter, servedCodeState, settleAnchor, holdReleased, workerReplacedAfter };
