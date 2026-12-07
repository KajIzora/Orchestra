'use strict';

/*
 * Claude Cowork in the browser (a claude.ai /chat page bound to a workspace session, and the /cowork page): the served hold
 * policy hold-v2 (Kaj's 2026-11-07 decision, completed and frozen 2026-11-09; lib/hold_policy_version.js), applied by the browser
 * Cowork store (lib/browser_cowork.js createBrowserCoworkStore { browserCowork: true }) to the shared conversation reducer's state,
 * which already serves the session's woken turns (reduceCoworkEvents native_resumes: a woken turn opens at its own root init naming
 * no query in the settled turn's SDK and settles at that SDK's next root result), and to the session's own native task joins
 * (lib/claude_code_browser_background_tasks.js with sessionlessQueries and a retained window, read from the latest query's own
 * row on, the reading the route's served lanes and its notification rule already use), with the session's retained history for
 * what an earlier turn started and the latest query's window cannot show (earlierAgentsHeld, earlierBackgroundRunning).
 * Which state wins: a gate of any agent (the reducer's needs_input, or after a cancel a gate of a surviving sub-agent's own lane) is
 * blocked; otherwise working while any agent is in flight (below), also where the parent's own state cannot be read (the reducer's
 * unknown) while a sub-agent is visibly in flight (Kaj, 2026-11-10: unknown stays for a sub-agent whose own records are ambiguous or
 * refused, or a row with nothing in flight seen); otherwise done or cancelled, with the indicators beside the row. The background and
 * wake holds count their 15 s from when no agent is in flight any more: the settle, or the end of the last sub-agent stopped after it
 * (Kaj, 2026-11-10; coworkAgentFreePoint).
 *   SUB-AGENTS   the parent is served working while any sub-agent's task (local_agent) of the latest query is running, or an
 *                earlier turn's agent whose start the retained history holds with no end after it, or whose natural end still awaits its
 *                hand-back (earlierAgentsHeld), with no timer, cap or silence release, and from a root background Agent's natural end (completed or failed) until a root result after it
 *                (the hand-back's own woken turn settles; the woken turn itself is the reducer's resume). An agent killed or stopped
 *                (a TaskStop, or any killed/stopped pair of its task: the idle worker's teardown ~122 s after a turn ended a Monitor
 *                that way in live merged-CI1; no agent has been seen torn down) awaits no hand-back, and
 *                one whose worker the records state replaced (a root record of another worker SDK after it) has ended with it.
 *                The hold is decided per task, never per window: a record the joins cannot read that belongs to another task (an
 *                earlier turn's background job ending inside this turn, a workflow task) drops no sub-agent's hold. Where a
 *                sub-agent's own records are ambiguous (stated running with a record of its own task, tool or lane after its start
 *                refused, or its terminals conflicting and no settle after them; a sub-agent start the joins could not join, until a
 *                terminal of that task follows; an earlier turn's agent whose lane states records in this window and no end after
 *                them; a task record naming no task, or a window the joins cannot read at all, while the window holds sub-agent
 *                work) and no other sub-agent holds, the row is served unknown, as the Code route serves a source gap, never done.
 *   BACKGROUND   a settle that leaves a background task running (a local_bash Bash, Monitor or server, or the 2.1.320 Monitor's own
 *                monitor_mcp kind, which the joins read as one) is served working while that task still runs, until 15 s after
 *                min(the settle record's own created_at, the store's first sight of it), then done, with the task served beside the
 *                row in the census (lib/browser_code_background_census.js, source cowork-native-task-records) until its own native
 *                terminal. A task that ends inside the 15 s (its own terminal in the window) releases the hold at the post that
 *                carries that end: with nothing still running the row is served as the reducer states it (done, or the woken turn its
 *                end wakes), main's hold-v2 rule on every platform (lib/browser_code_hold_policy.js BACKGROUND). The worker's teardown
 *                ends a task (task_updated killed, then task_notification stopped) and opens no woken turn. Per task too: a joined
 *                task none of whose own records the joins refused. Whichever turn started it: an earlier turn's background task
 *                still running at a later settle (its start in the retained history before the latest query, no end after it,
 *                earlierBackgroundRunning) holds that settle the same way and is counted in the census, as the Code route's
 *                whole-history joins read it (before 2026-11-09 the latest query's window dropped it from both). The census lists
 *                jobs only, processes that are not agents (Kaj, 2026-11-10: a background sub-agent is in flight, its own lane).
 *   WAKE-UPS     no wake hold (hold-v2 as completed 2026-11-09: no route keeps an earlier wake hold; this one never held one): the
 *                pending wake (one neither delivered nor deleted: the worker's own delete_trigger and update_trigger calls are read
 *                as its receipt is, lib/browser_code_scheduled_wakes.js CHANGE; a deleted wake holds nothing, one whose latest trigger
 *                record states it disabled, ended or suspended is not pending, and one whose record states it repeating holds
 *                nothing) is served beside the
 *                row whatever its state, whichever turn or agent set it (lib/cowork_content_feed.js
 *                coworkBrowserScheduledWakes, over the session's retained history), and the wake's own turn is working when it fires
 *                (the shared notification rule's turn). Where the row serves its next fire ("wakes at HH:MM": the call's own receipt
 *                in the bodies the page's body opt-in disclosed, as the Code route reads it) a settle with it pending is served the
 *                ordinary settle: working until 15 s after the settle, then done with the wake beside it, as the Code route serves it
 *                (lib/browser_code_hold_policy.js WAKE-UPS). Where it does not ("scheduled (time not stated)": no body opt-in, or a
 *                receipt stating no fire time) the no-signal wake-up rule applies: done at the settle.
 *   CANCELLATION when the user stops the turn (the reducer's cancelled), a sub-agent the records still state running keeps the row
 *                working (the sub-agent rule above, `cancelled` on the hold) until it ends, then cancelled; one the Stop killed or
 *                stopped (its own killed/stopped pair, as the Code page's live Stop of a foreground agent states it, private probe
 *                code-S1probe) holds nothing. Background work left behind shows only in the census: no 15 s hold after a cancel.
 *                A turn the parent runs on its own after the Stop (the one that takes a surviving sub-agent's hand-back, or any
 *                other: a left-behind job's end waking it, a Monitor's event) is working while it runs, from its own root init naming
 *                no query in the stopped turn's SDK until a root result of that SDK, as the reducer serves a done turn's resumes
 *                (blocked while a gate asked in it waits on the user), and its result is read as the reducer reads a resume's
 *                (lib/browser_cowork.js resumeTerminalState): cancelled when it was stopped, unknown when it ended in an error, and
 *                on the done shape the Stop no longer decides the row: it is served as a settled done is (the holds above). Until
 *                such a turn ends after the latest end of a sub-agent that survived the Stop, the row is cancelled: between that
 *                end and the turn's init, when no turn follows it, and when a survivor ends after an intervening turn with no turn
 *                after it; a natural end holds nothing by itself after a Stop (Kaj, 2026-11-10, "Working, then Done", and the lane's
 *                reading of it the same day; coworkAfterStop; the Code route serves the same, lib/browser_code_hold_policy.js
 *                CANCELLED). Until 2026-11-10 a survivor's natural end held the row working to the hand-back turn's settle, then
 *                served cancelled.
 *                LATE STOP: a Stop the user presses after the parent replied, while the row is held working only because sub-agents
 *                run, that ends them is cancelled (Kaj, 2026-11-11, his choice "Cancelled": the Stop ended the work the row was
 *                waiting on; live merged-ST1, private run merged-ST1-stop-20261111: the client's interrupt, the agent's
 *                task_updated killed and task_notification stopped, the worker's control_response, no root result and no init
 *                after it). Exactly: a client interrupt of the latest query's window after a root result of it, with no root init
 *                naming no query of that result's SDK between them, that the worker acknowledged (its control_response success
 *                naming the request), while one or more sub-agents ran (a joined local_agent generation, or an earlier turn's agent
 *                from the retained history, with no end record of its own before it) and none awaited its hand-back after a natural
 *                end, where each one's first end record after it is killed or stopped and the acknowledgement and those ends come
 *                before the parent's next root result or root init after it. The cancel rests on the latest of those records and
 *                takes its clock (the snapshot's stop_after_reply; a read that carried an agent's end before the acknowledgement
 *                served done, and the watch takes the cancel). Background work it leaves shows only in the census (no 15 s hold).
 *                A turn the parent runs on its own after it follows the after-Stop rules above: working while it runs (the
 *                reducer's resume; blocked while a gate waits on the user), and its result read as a resume's (stopped, cancelled;
 *                an error, unknown; the done shape, served as a settled done is), each served with `after_stop` (coworkLateStop).
 *                Until 2026-11-11 such a Stop was served done (the agent's killed/stopped pair released its hold; its lane cancelled).
 *                Served as before, the decision not covering them: an interrupt the worker never acknowledges; a Stop while only
 *                background work holds the row (its 15 s, then done) or at a hand-back awaiting its turn; the natural end of a held
 *                sub-agent a Stop left running (working while it runs, then served as without the Stop, its hand-back). Decided by
 *                Kaj (2026-11-11, asked after the batch-3 review), a case the first decision did not name: that sub-agent's later killed or
 *                stopped end with nothing of the parent between is this Stop's (cancelled), where it was done before.
 *   RESEARCH     a research a bound /chat turn launched (Kaj, 2026-11-12: "Working until report"; the sub-agent rule, the research being
 *                an agent of its own whose native status is now read): the claude.ai Research launcher's root call of the latest query's
 *                window, closed by its own root result, whose research the bound page's own status reads state (lib/browser_cowork.js
 *                keeps the page's statements, cowork-watch-signals.js packetResearch: Chat Watch 0.9.66, joined to the call by the
 *                session's own launch result). While its newest status is no terminal word the row is working (its turn settled:
 *                served_hold research), with no timer, cap or silence release; at a terminal word the research is over: completed or
 *                failed (a natural end) holds nothing, and the row is served as it would be without it (done at the report); stopped
 *                or cancelled is the user's Stop of the work the row was waiting on (the CANCELLATION rule: a Stop after the parent's
 *                reply that ends what the row waits on is a cancel), served cancelled at that statement's clock with no 15 s hold for
 *                work left behind; a cancel of the turn itself with its research still running keeps the row working until it ends,
 *                then cancelled, as a surviving sub-agent does. The launcher's own result states that the research started and runs
 *                in the background: the bound reader states that launch itself (status started, cowork-watch-signals.js
 *                researchLaunchStatement) for each research the latest query launched, before the post that carries the turn's settle,
 *                so that settle is held (the batch 9 review's M1, 2026-11-16: until then the row was served done at the
 *                settle and working again at the page's first status read a moment later); a status read replaces that statement
 *                whatever its clock (researchSupersedes). That result says the research started, nothing of whether it still runs, so
 *                a page document states the launch where it saw it arrive (Chat Watch 0.9.69, the batch 9 re-review's M1: a reloaded
 *                or reopened document re-held an ended research working wherever the store held no statement of it, after a restart or
 *                for a research no 0.9.66+ reader saw): seen in a read after the first read of the session in that document's current
 *                visit to the chat, or in that first read after its own send of the visit (on the chat's page, or off a chat page with
 *                the page's own move to the chat within 10 s; Chat Watch 0.9.70, the batch 9 fix review's M1: until then a /new send
 *                counted for any chat the tab showed later, and the visit's first read was the document's first read ever). A document
 *                that finds the launch in the history states what its own status reads say, from Chat Watch 0.9.71 its first one read
 *                before that read's history, so the post that carries the settle finds it (the fix review of 0.9.70, M1 and N3: a tab
 *                that left the chat, or was reloaded, before its reader read the launch was served done at the settle on its return while
 *                the research ran and working a moment later), and the launch itself only where that read states nothing and the launch
 *                is that document's own (its own send of the chat in an earlier visit made the launch's query, and none of its earlier
 *                reads showed the launch): its loss is then served unknown, nothing showing it ended. Where no statement is held when
 *                the settle's post arrives (a reload in that window whose first status read states nothing; a launch found otherwise
 *                whose status cannot be read) the settle is served done. A launch first read in a later read of the
 *                same visit is still stated, after a pause in the page's reads too, until the reader's own status read made at once
 *                after it. A research whose status no statement states (an older Chat Watch, a launch result that states no task id,
 *                a document that has not read it yet) cannot be read: no hold is invented, the row is served as the
 *                reduction states it (done at the turn's settle, as before 2026-11-12). The reader's `unreadable` (its own status reads
 *                of the research failed four times in a row, or it had no status URL for 60 s: the re-review's S1) is the research's
 *                source lost mid-run (MAINTENANCE.md "Seen but unreadable", and the sub-agent rule: a sub-agent whose native source
 *                becomes unreadable is served unknown): a research the store held running is served unknown (served_hold research
 *                unreadable), never done or cancelled because time passed, while no other agent holds the row working; it replaces
 *                no end and only a running statement its own tab stated (Chat Watch 0.9.70, the batch 9 fix review's S1: another tab's
 *                page may still read it running, and posts a status only when it changes), alone it is no statement (nothing is
 *                invented for a research nothing held), and a later status read states the research again (researchSupersedes). The
 *                reader's bound on its own reads holds for one visit to the chat. The next query ends what an earlier turn's
 *                research held (the page offers Stop, not Send, while a research runs, and the research's report reaches the session
 *                with that send), so only the latest query's window is read. The statements this policy reads are the store's served
 *                ones (lib/browser_cowork.js servedResearch, Chat Watch 0.9.72: the batch 9 fix review of 0.9.70's N2 and the S1 gap): a
 *                held running statement whose own tab no longer reads the session gives way to a running statement of a tab that still
 *                reads it, and where no such tab states it running the research is read as unreadable (served unknown).
 * A task record the joins cannot read holds nothing by itself (the census states it, as 'unavailable'). Every state other than a
 * settled done or a cancel (a working or gated turn, a woken turn, an unknown) is served as the reducer states it. The 15 s release
 * is applied on read (lib/browser_chat.js findSnapshot), so no post is needed for it, and by the store itself at the post that
 * carries it: a settle the store first sees after its hold ran out (a hidden tab's throttled reads, a re-posted history) is served
 * done at once. The 15 s is the only timer here; every other hold ends only by what the records state. A held row rests on a page
 * observing the session: once none does (its tab closed, its history lost), the watch states its source unobserved
 * (lib/watch_tracker.js applyBrowserCoworkSnapshot), never working for good. A page that stopped reading (Kaj's decision 2026-11-16,
 * Chat Watch 0.9.72): while the row's own work is pending (served working, or done with a background job running or a one-shot wake
 * pending) and no page of the session is reading it (Chrome reports every one frozen or discarded, or every one was told to state its
 * reads and has not stated one for 60 s; the relay's own keep-alive is no read, a tab heard from only by it counts as a page that states
 * its reads until its own post says which it is, and a page told no hold counts as reading until another tab's post moves the session
 * past its last post), the browser-chat store serves the session unknown on read (lib/browser_chat.js, the frozen-tab rule), and with no
 * page at all a done row whose job or wake was pending reads unknown as a held row does; blocked, cancelled and settled rows are served
 * as above. The answer that tells a page to state its reads is the row's own work as its records state it, never that unknown
 * (lib/browser_cowork_observation_hold.js), and none while the store holds none of the session's records, or only a read that does not
 * reach the session's first record (after a restart, until the page's whole read: the store asks for it).
 */

const { HOLD_MS, NATURAL_ENDS, backgroundStillRunning, holdReleased, workerReplacedAfter, gatePendingAfter } = require('./browser_code_hold_policy');
const { HOLD_POLICIES } = require('./hold_policy_version');
const { nativeQueryId, RESEARCH_LAUNCHER, researchEnd } = require('../extensions/chat-watch/cowork-watch-signals');

const seq = event => Number(event?.sequence_num);
const rootResult = event => event?.source === 'worker' && event.payload?.type === 'result'
  && (!Object.hasOwn(event.payload, 'parent_tool_use_id') || event.payload.parent_tool_use_id === null) && !event.payload.invalid_attribution;
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'killed', 'stopped', 'cancelled']);
// Problems of the window itself (its records not contiguous, its scope refused): no record of it is joined at all.
const HISTORY_PROBLEMS = new Set(['invalid_scope_or_history', 'incomplete_or_ambiguous_history']);
const AGENT_TOOLS = new Set(['Agent', 'Task']);

function normalizePolicy(value) {
  if (value === undefined || value === null) throw new TypeError('a Cowork served hold policy is required (the live store\'s, or the one a recording was banked under)');
  if (!HOLD_POLICIES.includes(value)) throw new TypeError(`unknown Cowork served hold policy: ${value}`);
  return value;
}

const refusalsOf = facts => Array.isArray(facts?.refusals) ? facts.refusals : [];
const agentLanes = agents => new Set(agents.flatMap(t => [t.child_id, t.tool_id, t.original_tool_id]).filter(id => typeof id === 'string' && id));
/** The refused records naming a joined task's own identities (its task id, or its own tool or lane), after its start. */
function ownRefusals(facts, task) {
  const lanes = agentLanes([task]);
  return refusalsOf(facts).filter(r => (r.task_id && r.task_id === task.task_id || r.tool_use_id && lanes.has(r.tool_use_id))
    && !(Number(r.sequence) <= task.started_sequence));
}

/**
 * The lanes (parent_tool_use_id) the window holds worker records of whose Agent call is not in the window, i.e. an earlier
 * turn's agent active in this one, still open: no task_notification naming that lane with a terminal status follows its records.
 */
function earlierLanesActive(events) {
  const calls = new Set(), last = new Map(), ends = new Map();
  for (const e of Array.isArray(events) ? events : []) {
    const p = e?.payload;
    if (e?.source !== 'worker' || !p || p.invalid_attribution) continue;
    for (const b of Array.isArray(p.message?.content) ? p.message.content : []) if (b?.type === 'tool_use' && typeof b.id === 'string') calls.add(b.id);
    if (typeof p.parent_tool_use_id === 'string' && p.parent_tool_use_id) last.set(p.parent_tool_use_id, seq(e));
    if (p.type === 'system' && p.subtype === 'task_notification' && typeof p.tool_use_id === 'string' && TERMINAL_STATUSES.has(p.status))
      ends.set(p.tool_use_id, seq(e));
  }
  return [...last].filter(([lane, at]) => !calls.has(lane) && !(ends.get(lane) > at)).map(([lane]) => lane);
}

/**
 * The sub-agent hold the joins state on this route, decided per task (see SUB-AGENTS above): each joined local_agent generation is
 * running, awaiting its hand-back, ambiguous (stated running with a record of its own after its start refused, or its terminals
 * conflicting with no root result after them) or ended;
 * a sub-agent the joins could not join at all (its start refused, with no terminal of that task after it; an earlier turn's agent
 * active in this window; a task record naming no task, or a window the joins cannot read, while the window holds sub-agent work) is
 * ambiguous. `held` when any one runs or awaits its hand-back; `ambiguous` (read only when none holds) when any one is undecidable.
 */
function coworkSubagentHold(facts, events, { requireJoinedSubagents = false } = {}) {
  const list = Array.isArray(events) ? events : [];
  const agents = (Array.isArray(facts?.task_generations) ? facts.task_generations : []).filter(t => t?.task_type === 'local_agent');
  const results = list.filter(rootResult).map(seq);
  const replaced = (t, after) => workerReplacedAfter(list, t.session_id, after) < Infinity;
  // A joined agent is undecided while the joins state it running and a record of its own was refused (that record may be its end),
  // or while its terminals conflict and no root result followed its last own record (whether its hand-back is due is unknown).
  const lastOwn = t => Math.max(Number(t.terminal_sequence) || 0, ...ownRefusals(facts, t).map(r => Number(r.sequence) || 0));
  const undecided = agents.filter(t => t.state === 'running' && ownRefusals(facts, t).length > 0
    || t.state === 'unknown' && (requireJoinedSubagents || !results.some(r => r > lastOwn(t))));
  const decided = agents.filter(t => !undecided.includes(t));
  const running = decided.some(t => t.state === 'running' && !replaced(t, t.started_sequence));
  // The Desktop source requires the SDK join to certify the parent's hand-back.
  const handBack = decided.some(t => t.resume_settle === true && NATURAL_ENDS.has(t.native_status) && Number.isFinite(t.terminal_sequence)
    && (requireJoinedSubagents ? t.parent_settled !== true : !results.some(r => r > t.terminal_sequence))
    && !replaced(t, t.terminal_sequence));
  // `undecidable`: a sub-agent the joins cannot decide, whatever the others state (read after a Stop, where a natural end holds nothing).
  const undecidable = undecided.length > 0 || unjoinedSubagents(facts, list, agents, requireJoinedSubagents);
  const ambiguous = !running && !handBack && undecidable;
  return { running, hand_back: handBack, ambiguous, undecidable, held: running || handBack };
}

/** Whether the window holds a sub-agent the joins could not join (see coworkSubagentHold). */
function unjoinedSubagents(facts, events, agents, requireJoinedSubagents) {
  const refusals = refusalsOf(facts);
  const launches = events.some(e => e?.source === 'worker' && e.payload?.type === 'assistant' && !e.payload.invalid_attribution
    && (Array.isArray(e.payload.message?.content) ? e.payload.message.content : []).some(b => b?.type === 'tool_use' && AGENT_TOOLS.has(b.name)));
  const subagentWork = launches || agents.length > 0;
  // A later refused task event does not prove a Desktop child's ownership or end.
  const endedLater = r => refusals.some(x => x.task_id === r.task_id && TERMINAL_STATUSES.has(x.status) && Number(x.sequence) > Number(r.sequence));
  return refusals.some(r => HISTORY_PROBLEMS.has(r.problem) ? subagentWork
    : r.subtype === 'task_started' && r.task_type === 'local_agent' ? requireJoinedSubagents || !r.task_id || !endedLater(r)
    : r.problem === 'task_attribution_refused' && !r.task_id && subagentWork)
    || earlierLanesActive(events).length > 0;
}

const isTaskRecord = (e, subtypes) => e?.source === 'worker' && e.payload?.type === 'system' && subtypes.includes(e.payload.subtype)
  && !e.payload.invalid_attribution;
/**
 * The earlier turns' agents still held (independent review SF-3, 2026-11-09): a local_agent task_started before the latest query's
 * window (`from`, its first sequence) in the session's retained history `history`, its worker not stated replaced, that is
 *   running   no terminal record of that task after its start there (its task_updated, whose status the native patch states, or
 *             task_notification with a terminal status, by task id or by its tool): a background agent busy in one long tool call
 *             states no record while the user chats on, and silence is no end;
 *   hand_back a root background agent (its Agent call a root record) whose natural end (completed or failed) no root result has
 *             followed yet: its hand-back's own woken turn is still due, as for an agent of the current turn.
 * A killed or stopped agent awaits nothing. A history retained from after the agent's start states no start, so it holds nothing
 * here (the window's own reading then applies). Returns { running: [task id], hand_back: [task id] }.
 */
function earlierAgentsHeld(history, from) {
  const list = Array.isArray(history) ? history : [];
  const out = { running: [], hand_back: [] };
  if (!Number.isFinite(from)) return out;
  const rootRecordOf = e => !Object.hasOwn(e.payload || {}, 'parent_tool_use_id') || e.payload.parent_tool_use_id === null;
  for (const start of list) {
    if (!(seq(start) < from && isTaskRecord(start, ['task_started']) && start.payload.task_type === 'local_agent'
      && typeof start.payload.task_id === 'string' && start.payload.task_id)) continue;
    const p = start.payload, at = seq(start);
    if (workerReplacedAfter(list, p.session_id, at) < Infinity) continue;
    const ends = list.filter(e => seq(e) > at && isTaskRecord(e, ['task_updated', 'task_notification'])
      && TERMINAL_STATUSES.has(e.payload.status ?? e.payload.patch?.status)
      && (e.payload.task_id === p.task_id || typeof p.tool_use_id === 'string' && !!p.tool_use_id && e.payload.tool_use_id === p.tool_use_id));
    if (!ends.length) { out.running.push(p.task_id); continue; }
    const last = ends.at(-1), status = last.payload.status ?? last.payload.patch?.status;
    const rootLaunch = p.is_backgrounded === true && list.some(e => e.source === 'worker' && e.payload?.type === 'assistant' && rootRecordOf(e)
      && !e.payload.invalid_attribution && (Array.isArray(e.payload.message?.content) ? e.payload.message.content : [])
        .some(b => b?.type === 'tool_use' && b.id === p.tool_use_id && AGENT_TOOLS.has(b.name)));
    if (rootLaunch && NATURAL_ENDS.has(status) && ends.every(e => NATURAL_ENDS.has(e.payload.status ?? e.payload.patch?.status))
      && !list.some(e => seq(e) > seq(last) && rootResult(e)) && workerReplacedAfter(list, p.session_id, seq(last)) === Infinity) out.hand_back.push(p.task_id);
  }
  return out;
}

const MONITOR_KINDS = new Set(['monitor_mcp']);
const taskStatus = e => e.payload.status ?? e.payload.patch?.status;
/**
 * The background tasks an earlier turn started that are still running (BACKGROUND above, and the census beside the row): a backgrounded
 * task_started (a local_bash Bash, Monitor or server, the 2.1.320 Monitor's own monitor_mcp kind, or a local_agent) before the latest
 * query's window (`from`, its first sequence) in the session's retained history `history`, its worker not stated replaced, with no
 * terminal record of that task after that start (its task_updated, whose status the native patch states, or task_notification with a
 * terminal status, by task id or by its tool): silence is no end. A history retained from after a task's start states no start, so
 * it lists nothing here. Each is stated in the task joins' own shape (lib/claude_code_browser_background_tasks.js), so the census
 * serves it as it serves a joined one: its launching call's tool and lane (the owner, where the records state it) and the query
 * current at its start. Returns [task], oldest first.
 */
function earlierBackgroundRunning(history, from) {
  const list = Array.isArray(history) ? history : [];
  if (!Number.isFinite(from)) return [];
  const rootRecordOf = e => !Object.hasOwn(e.payload || {}, 'parent_tool_use_id') || e.payload.parent_tool_use_id === null;
  const byTask = new Map();
  for (const start of list) {
    if (!(seq(start) < from && isTaskRecord(start, ['task_started']) && typeof start.payload.task_id === 'string' && start.payload.task_id)) continue;
    const p = start.payload, at = seq(start), monitor = MONITOR_KINDS.has(p.task_type);
    const kind = monitor ? 'local_bash' : p.task_type;
    if (!['local_bash', 'local_agent'].includes(kind) || !(monitor || p.is_backgrounded === true)) continue;
    if (workerReplacedAfter(list, p.session_id, at) < Infinity) continue;
    const ended = list.some(e => seq(e) > at && isTaskRecord(e, ['task_updated', 'task_notification']) && TERMINAL_STATUSES.has(taskStatus(e))
      && (e.payload.task_id === p.task_id || typeof p.tool_use_id === 'string' && !!p.tool_use_id && e.payload.tool_use_id === p.tool_use_id));
    if (ended) { byTask.delete(p.task_id); continue; }
    const launch = typeof p.tool_use_id === 'string' && p.tool_use_id ? list.find(e => e.source === 'worker' && e.payload?.type === 'assistant'
      && !e.payload.invalid_attribution && (Array.isArray(e.payload.message?.content) ? e.payload.message.content : [])
        .some(b => b?.type === 'tool_use' && b.id === p.tool_use_id)) : null;
    const call = launch ? launch.payload.message.content.find(b => b?.type === 'tool_use' && b.id === p.tool_use_id) : null;
    const parent = launch && !rootRecordOf(launch) && typeof launch.payload.parent_tool_use_id === 'string' ? launch.payload.parent_tool_use_id : null;
    let query = null;
    for (const e of list) if (seq(e) < at && nativeQueryId(e)) query = nativeQueryId(e);
    const generation = list.filter(e => seq(e) <= at && isTaskRecord(e, ['task_started']) && e.payload.task_id === p.task_id).length;
    // Its launching call is stated only where the retained history holds that call (the call's own record states its lane, the
    // owner the board lists it under); a start whose call is not retained states no owner (tool_id null: "This conversation").
    byTask.set(p.task_id, { task_id: p.task_id, tool_id: launch ? p.tool_use_id : null, tool_name: call?.name || (monitor ? 'Monitor' : ''), query_id: query,
      parent_id: parent, child_id: kind === 'local_agent' ? p.tool_use_id || null : parent, session_id: p.session_id || null, task_type: kind,
      ...(monitor ? { native_task_type: p.task_type } : {}), ...(kind === 'local_agent' ? { generation } : {}), is_backgrounded: true,
      native_status: 'running', state: 'running', started_sequence: at, terminal_sequence: null, earlier_turn: true });
  }
  return [...byTask.values()].sort((a, b) => a.started_sequence - b.started_sequence);
}

/**
 * The sub-agents visibly in flight (Kaj, 2026-11-10: a sub-agent in flight is Working even where the parent's own state cannot be read):
 * a joined local_agent generation of the latest query's window the joins state running, none of whose own records they refused
 * (ownRefusals: its task, tool or lane), its worker not stated replaced; and an earlier turn's agent the retained history states
 * running (earlierAgentsHeld). None when the window's records cannot be read at all (a history problem of the joins): nothing in flight
 * is seen then. Returns [{ task_id, lane }], `lane` the sub-agent's own lane (its Agent call), where a gate of its own would block it.
 */
function visibleCoworkSubagents(facts, events, history, from) {
  if (refusalsOf(facts).some(r => HISTORY_PROBLEMS.has(r.problem)) || (Array.isArray(facts?.problems) ? facts.problems : []).some(p => HISTORY_PROBLEMS.has(p))) return [];
  const list = Array.isArray(events) ? events : [];
  const visible = (Array.isArray(facts?.task_generations) ? facts.task_generations : []).filter(t => t?.task_type === 'local_agent' && t.state === 'running'
    && !ownRefusals(facts, t).length && workerReplacedAfter(list, t.session_id, t.started_sequence) === Infinity)
    .map(t => ({ task_id: t.task_id, lane: t.child_id || t.tool_id || null }));
  const retained = Array.isArray(history) ? history : [];
  for (const id of earlierAgentsHeld(retained, from).running) {
    const start = retained.find(e => seq(e) < from && isTaskRecord(e, ['task_started']) && e.payload.task_id === id);
    visible.push({ task_id: id, lane: typeof start?.payload.tool_use_id === 'string' ? start.payload.tool_use_id : null });
  }
  return visible;
}
// Whether a visible sub-agent's own lane has a gate open (the reducer's pending gates name the lane they belong to): Blocked wins.
const blockedOn = (base, visible) => {
  const lanes = new Set(visible.map(v => v.lane).filter(Boolean));
  return (Array.isArray(base?.pending_gates) ? base.pending_gates : []).some(g => g && lanes.has(g.parent));
};

/**
 * Where no agent is in flight any more after a settle (Kaj, 2026-11-10, the frozen text's "when no agent is in flight any more"): the
 * settle itself, or the first end record of the last sub-agent that ended after it, the window's own (a joined generation's first
 * terminal record after its start) or an earlier turn's (its first terminal record after its start in the retained history). One that
 * ended naturally after the settle is only reached here once its hand-back settled after it, so the sub-agents that move it are the
 * ones killed or stopped later while a job still runs. The background and wake holds count their 15 s from it, as the Code route
 * counts them (lib/browser_code_hold_policy.js agentFreePoint).
 */
function coworkAgentFreePoint(facts, events, history, from, settle) {
  const list = Array.isArray(events) ? events : [];
  let point = settle;
  const consider = end => { if (end && seq(end) > seq(point)) point = end; };
  for (const t of Array.isArray(facts?.task_generations) ? facts.task_generations : []) {
    if (t?.task_type !== 'local_agent' || t.state === 'unknown' || !Number.isFinite(t.terminal_sequence) || !(t.terminal_sequence > seq(settle))) continue;
    consider(list.find(e => seq(e) > t.started_sequence && seq(e) <= t.terminal_sequence && isTaskRecord(e, ['task_updated', 'task_notification'])
      && e.payload.task_id === t.task_id && TERMINAL_STATUSES.has(taskStatus(e))));
  }
  const retained = Array.isArray(history) ? history : [];
  if (Number.isFinite(from)) for (const start of retained) {
    if (!(seq(start) < from && isTaskRecord(start, ['task_started']) && start.payload.task_type === 'local_agent' && start.payload.task_id)) continue;
    const p = start.payload;
    const end = retained.find(e => seq(e) > seq(start) && isTaskRecord(e, ['task_updated', 'task_notification']) && TERMINAL_STATUSES.has(taskStatus(e))
      && (e.payload.task_id === p.task_id || typeof p.tool_use_id === 'string' && !!p.tool_use_id && e.payload.tool_use_id === p.tool_use_id));
    if (end && seq(end) > seq(settle)) consider(end);
  }
  return point;
}

const isRootRecord = e => !Object.hasOwn(e?.payload || {}, 'parent_tool_use_id') || e.payload.parent_tool_use_id === null;
const namesNoQuery = p => !Object.hasOwn(p || {}, 'user_message_uuid') && !Object.hasOwn(p || {}, 'user_message_uuids');
/**
 * After the user's Stop (CANCELLATION above; Kaj, 2026-11-10): `base` is the reducer's cancelled snapshot (its native_terminal_event_id the
 * Stop's own root result, in the latest query's window `events`), `history` the session's retained history. The sub-agents that survived
 * the Stop are the local_agent tasks started before the Stop's result in the retained history with no terminal record of that task (by task
 * id or by its tool) between that start and the Stop, their worker not replaced; `survivor_end` is the latest terminal record of any of
 * them after the Stop (natural or killed: -Infinity while none ended). A turn the parent runs on its own after the Stop opens at its own
 * root system/init naming no query, stated by the stopped turn's SDK (as this route's woken turns open): `opener` the latest such init after
 * the Stop, `open` while no root result of that SDK follows it; `last` the latest root result of that SDK after the Stop, and `ended` how the
 * reducer reads it as a resume's own result (resumeTerminalState: done, cancelled or unknown; a client interrupt the worker acknowledged
 * within that turn makes an execution error a cancel). Null when the window holds no Stop result.
 */
function coworkAfterStop(events, history, base) {
  const list = Array.isArray(events) ? events : [];
  const retained = Array.isArray(history) && history.length ? history : list;
  const stop = list.find(e => e.event_id === base?.native_terminal_event_id && rootResult(e)) || null;
  const sdk = stop?.payload?.session_id;
  if (!stop || typeof sdk !== 'string' || !sdk) return null;
  const at = seq(stop), ends = [];
  for (const start of retained) {
    if (!(seq(start) < at && isTaskRecord(start, ['task_started']) && start.payload.task_type === 'local_agent' && start.payload.task_id)) continue;
    const p = start.payload;
    if (workerReplacedAfter(retained, p.session_id, seq(start)) < Infinity) continue;
    const own = e => isTaskRecord(e, ['task_updated', 'task_notification']) && TERMINAL_STATUSES.has(taskStatus(e))
      && (e.payload.task_id === p.task_id || typeof p.tool_use_id === 'string' && !!p.tool_use_id && e.payload.tool_use_id === p.tool_use_id);
    if (retained.some(e => seq(e) > seq(start) && seq(e) < at && own(e))) continue;
    for (const e of retained) if (seq(e) > at && own(e)) ends.push(seq(e));
  }
  let opener = null, last = null;
  for (const e of retained) {
    if (!(seq(e) > at) || e.source !== 'worker' || e.payload?.invalid_attribution || e.payload?.session_id !== sdk || !isRootRecord(e)) continue;
    if (e.payload.type === 'system' && e.payload.subtype === 'init' && namesNoQuery(e.payload)) opener = e;
    if (rootResult(e)) last = e;
  }
  let ended = null;
  if (last) {
    // The turn `last` ends runs from its own init, or from the root result before it when no init opened it.
    let from = at;
    for (const e of retained) if (seq(e) > at && seq(e) < seq(last) && e.source === 'worker' && !e.payload?.invalid_attribution
      && e.payload?.session_id === sdk && isRootRecord(e) && (rootResult(e) || e.payload.type === 'system' && e.payload.subtype === 'init'
        && namesNoQuery(e.payload))) from = seq(e);
    const within = e => seq(e) > from && seq(e) < seq(last);
    const asked = new Set(retained.filter(e => within(e) && e.source === 'client' && e.payload?.type === 'control_request'
      && e.payload.request?.subtype === 'interrupt').map(e => e.payload.request_id).filter(Boolean));
    const acknowledged = retained.some(e => within(e) && e.source === 'worker' && e.payload?.type === 'control_response'
      && e.payload.response?.subtype === 'success' && asked.has(e.payload.response.request_id));
    ended = require('./browser_cowork').resumeTerminalState(last.payload, { sdk }, acknowledged);
  }
  return { stop, sdk, survivor_end: ends.length ? Math.max(...ends) : -Infinity, opener, open: !!opener && !(last && seq(last) > seq(opener)), last, ended };
}

const STOP_ENDS = new Set(['killed', 'stopped']);
/**
 * The user's Stop after the parent's reply (LATE STOP in CANCELLATION above; Kaj, 2026-11-11), in the latest query's window `events` (its
 * joins `facts`; `from` its first sequence) and the session's retained history `history` (an earlier turn's agents): the first client
 * interrupt of the window (a client control_request, subtype interrupt) that
 *   came after the parent's turn ended: after a root result of the window (`settle`, the latest before it) with no turn of the parent opened
 *     between them (a root system/init naming no query in that result's SDK, as this route's woken turns open);
 *   came while sub-agents held the row: one or more running at it (a joined local_agent generation of the window started before it with no
 *     end record of its own before it, or an earlier turn's agent the retained history states started before the window with no end before
 *     it), and none awaiting its hand-back there (a root background agent's natural end with no root result after it before the interrupt:
 *     that one held the row, and this Stop did not end it);
 *   ended every one of them: each one's first end record after it (its task's task_updated or task_notification stating a terminal status,
 *     by task id or by its tool) is killed or stopped (the worker's killed/stopped pair), its worker not stated replaced before that end;
 *   and that the worker acknowledged (its control_response success naming the request);
 * the acknowledgement and every such end stated before the parent's next turn after the interrupt (a root result of that SDK, or its root
 * init naming no query). Returns null, or { interrupt, sequence, sdk, point (the latest of the acknowledgement and those ends: the record the
 * cancel rests on), opener (the latest such init after the interrupt), open (no root result of that SDK after the opener), last (the latest
 * root result of that SDK after the interrupt), turned (an opener or a root result after it), ended (how `last` reads as a resume's own
 * result, as coworkAfterStop reads one: done, cancelled or unknown) }.
 */
function coworkLateStop(facts, events, history, from) {
  const list = Array.isArray(events) ? events : [];
  const retained = Array.isArray(history) && history.length ? history : list;
  const blocks = e => Array.isArray(e?.payload?.message?.content) ? e.payload.message.content : [];
  // Each sub-agent that may hold the row: the window's joined local_agent generations, and an earlier turn's agents the retained history
  // states started before the window (`records`: where its own end records are read).
  const agents = (Array.isArray(facts?.task_generations) ? facts.task_generations : []).filter(t => t?.task_type === 'local_agent')
    .map(t => ({ start: t.started_sequence, task: t.task_id, tool: t.tool_id, sdk: t.session_id, rootBackground: t.resume_settle === true, records: list }));
  if (Number.isFinite(from)) for (const s of retained) {
    if (!(seq(s) < from && isTaskRecord(s, ['task_started']) && s.payload.task_type === 'local_agent' && s.payload.task_id)) continue;
    const tool = typeof s.payload.tool_use_id === 'string' && s.payload.tool_use_id ? s.payload.tool_use_id : null;
    agents.push({ start: seq(s), task: s.payload.task_id, tool, sdk: s.payload.session_id, records: retained,
      rootBackground: s.payload.is_backgrounded === true && !!tool && retained.some(e => e.source === 'worker' && e.payload?.type === 'assistant' && isRootRecord(e)
        && !e.payload.invalid_attribution && blocks(e).some(b => b?.type === 'tool_use' && b.id === tool && AGENT_TOOLS.has(b.name))) });
  }
  for (const ask of list) {
    const p = ask?.payload;
    if (ask.source !== 'client' || p?.type !== 'control_request' || p.request?.subtype !== 'interrupt' || typeof p.request_id !== 'string' || !p.request_id
      || p.invalid_attribution) continue;
    const at = seq(ask);
    let settle = null;
    for (const e of list) if (seq(e) < at && rootResult(e)) settle = e;
    const sdk = settle?.payload?.session_id;
    if (!settle || typeof sdk !== 'string' || !sdk) continue;
    const opens = e => e.source === 'worker' && !e.payload?.invalid_attribution && e.payload?.session_id === sdk && isRootRecord(e)
      && e.payload.type === 'system' && e.payload.subtype === 'init' && namesNoQuery(e.payload);
    if (list.some(e => seq(e) > seq(settle) && seq(e) < at && opens(e))) continue;
    const next = list.find(e => seq(e) > at && (rootResult(e) && e.payload.session_id === sdk || opens(e)));
    const before = e => !!e && seq(e) > at && (!next || seq(e) < seq(next));
    const ack = list.find(e => before(e) && e.source === 'worker' && e.payload?.type === 'control_response' && e.payload.response?.subtype === 'success'
      && e.payload.response.request_id === p.request_id);
    if (!ack) continue;
    const ends = [];
    let holds = true;
    for (const a of agents) {
      if (!(a.start < at)) continue;
      const own = e => isTaskRecord(e, ['task_updated', 'task_notification']) && TERMINAL_STATUSES.has(taskStatus(e))
        && (e.payload.task_id === a.task || !!a.tool && e.payload.tool_use_id === a.tool);
      const first = a.records.find(e => seq(e) > a.start && own(e)), replaced = workerReplacedAfter(a.records, a.sdk, a.start);
      if (first && seq(first) < at || replaced < at) {
        // Ended before the Stop; a natural end still awaiting its hand-back held the row there, and this Stop did not end it.
        if (a.rootBackground && first && seq(first) < at && NATURAL_ENDS.has(taskStatus(first)) && !(replaced < seq(first))
          && !a.records.some(e => seq(e) > seq(first) && seq(e) < at && rootResult(e))) { holds = false; break; }
        continue;
      }
      if (!before(first) || !STOP_ENDS.has(taskStatus(first)) || replaced < seq(first)) { holds = false; break; }
      ends.push(first);
    }
    if (!holds || !ends.length) continue;
    const point = [ack, ...ends].reduce((x, y) => seq(y) > seq(x) ? y : x);
    let opener = null, last = null;
    for (const e of list) { if (!(seq(e) > at)) continue; if (opens(e)) opener = e; if (rootResult(e) && e.payload.session_id === sdk) last = e; }
    let ended = null;
    if (last) {
      // The turn `last` ends runs from its own init, or from the root result before it (or this Stop's records) when no init opened it.
      let start = seq(point);
      for (const e of list) if (seq(e) > start && seq(e) < seq(last) && (rootResult(e) && e.payload.session_id === sdk || opens(e))) start = seq(e);
      const within = e => seq(e) > start && seq(e) < seq(last);
      const asked = new Set(list.filter(e => within(e) && e.source === 'client' && e.payload?.type === 'control_request'
        && e.payload.request?.subtype === 'interrupt').map(e => e.payload.request_id).filter(Boolean));
      const acknowledged = list.some(e => within(e) && e.source === 'worker' && e.payload?.type === 'control_response'
        && e.payload.response?.subtype === 'success' && asked.has(e.payload.response.request_id));
      ended = require('./browser_cowork').resumeTerminalState(last.payload, { sdk }, acknowledged);
    }
    return { interrupt: ask, sequence: at, sdk, point, opener, open: !!opener && !(last && seq(last) > seq(opener)), last, turned: !!opener || !!last, ended };
  }
  return null;
}
/**
 * The researches the latest query's window `events` launched whose status the bound page read (RESEARCH above): each root launcher call
 * of the window (a root worker tool_use named the claude.ai Research launcher, not refused) closed by its own root tool_result (not an
 * error), joined to the page's newest statement naming that call (`statements`, lib/browser_cowork.js). Returns, in launch order,
 * [{ tool_use_id, task_id, status, end, observed_at, launch_sequence }], `end` running, completed, failed, stopped or unreadable
 * (cowork-watch-signals.js researchEnd). A call whose research no statement names is not listed: it cannot be read.
 */
function coworkResearch(events, statements) {
  const byCall = new Map();
  for (const s of Array.isArray(statements) ? statements : []) if (s && typeof s.tool_use_id === 'string' && s.tool_use_id) byCall.set(s.tool_use_id, s);
  if (!byCall.size) return [];
  const launches = new Map(), closed = new Set();
  for (const e of Array.isArray(events) ? events : []) {
    if (e?.source !== 'worker' || e.payload?.invalid_attribution || !isRootRecord(e)) continue;
    for (const b of Array.isArray(e.payload.message?.content) ? e.payload.message.content : []) {
      if (e.payload.type === 'assistant' && b?.type === 'tool_use' && b.name === RESEARCH_LAUNCHER && typeof b.id === 'string' && !launches.has(b.id))
        launches.set(b.id, seq(e));
      else if (e.payload.type === 'user' && b?.type === 'tool_result' && launches.has(b.tool_use_id) && b.is_error !== true) closed.add(b.tool_use_id);
    }
  }
  return [...launches].filter(([call]) => closed.has(call) && byCall.has(call)).map(([call, at]) => {
    const s = byCall.get(call);
    return { tool_use_id: call, task_id: s.task_id, status: s.status, end: researchEnd(s.status), observed_at: s.observed_at, launch_sequence: at };
  }).filter(r => r.end);
}
// The hold a running research serves (no identities: the count), the unknown an unreadable one serves (the reader lost its source
// mid-run: RESEARCH above) and the cancel a stopped one serves (the statement it rests on).
const researchHold = (running, extra = {}) => ({ kind: 'research', running: true, count: running.length, ...extra });
const researchUnreadable = (lost, extra = {}) => ({ kind: 'research', unreadable: true, count: lost.length, ...extra });
const researchStopFacts = r => ({ research_tool_use_id: r.tool_use_id, research_task_id: r.task_id, at: r.observed_at || null });

/** What a served late Stop states (the record its cancel rests on, its own clock): the store's snapshot and the watch read it. */
function lateStopFacts(late) {
  return { interrupt_event_id: late.interrupt.event_id, interrupt_sequence: String(late.interrupt.sequence_num), from_event_id: late.point.event_id,
    from_sequence: String(late.point.sequence_num), at: late.point.created_at || null };
}

/**
 * The served state of one browser Cowork session under hold-v2. `base` is the reducer's snapshot, `facts` the task joins of the
 * latest query's window (null when the window states no task record), `events` that window, `history` the session's retained
 * history (the window's records and those before it), `wakesHeldAt(sequence)` the number of self-scheduled wakes pending at a
 * native sequence whose next fire the row serves (lib/browser_code_scheduled_wakes.js wakesWithServedFireAt over the retained history
 * and the store's consented bodies; a wake whose time the row does not state is not counted), `anchor(record)` the store's fixed
 * anchor of the record the hold counts from ({ anchor_ms, until_ms }). Returns { state, hold, resume_hold, subagent, after_stop[, late_stop] }:
 * `after_stop` true where a Stop's cancel no longer decides the row (a turn the parent runs on its own after it, and every state served
 * from such a turn's result on: CANCELLATION above), on which the watch re-arms or corrects a cancelled clear; `late_stop` on the cancel
 * a Stop after the parent's reply serves ({ interrupt_event_id, interrupt_sequence, from_event_id, from_sequence, at }: the record the
 * cancel rests on and its clock, which the store serves as the cancel's time).
 */
function servedCoworkState({ base, facts = null, events = [], history = null, wakesHeldAt = () => 0, anchor, research = [],
  requireJoinedSubagents = false }) {
  let state = base?.native_state || 'unknown';
  let out = (value, extra = {}) => ({ state: value, hold: null, resume_hold: false, subagent: false, after_stop: false, ...extra });
  const from = events.length ? seq(events[0]) : NaN;
  // The window's researches whose status the bound page read (RESEARCH above), those still running, and those it can no longer read.
  const researches = coworkResearch(events, research), researching = researches.filter(r => r.end === 'running');
  const unreadable = researches.filter(r => r.end === 'unreadable');
  // The parent's own state unreadable (the reducer's unknown: an uncertain resume or wake) while a sub-agent is visibly in flight: working,
  // blocked while that sub-agent's own lane waits on the user (Kaj, 2026-11-10). A research read running is an agent visibly in flight too.
  // Nothing in flight seen: unknown, as the reducer states it.
  if (state === 'unknown') {
    const visible = visibleCoworkSubagents(facts, events, history, from);
    if (visible.length) return out(blockedOn(base, visible) ? 'needs_input' : 'working', { hold: { kind: 'sub_agent', running: true, hand_back: false,
      parent_unreadable: true }, resume_hold: true, subagent: true });
    return researching.length ? out('working', { hold: researchHold(researching, { parent_unreadable: true }), resume_hold: true }) : out(state);
  }
  // The user's Stop after the parent's reply (LATE STOP in CANCELLATION above, Kaj 2026-11-11): a turn the parent runs on its own after it
  // is working while it runs (the reducer's resume; blocked while a gate waits on the user), and every state served from it on is served as
  // after a Stop of the parent's own turn (`after_stop`, on which the watch re-arms or corrects the Stop's cancelled clear).
  const afterLateStop = () => { const plain = out; out = (value, extra = {}) => ({ ...plain(value, extra), after_stop: true }); };
  let late = ['done', 'working', 'needs_input'].includes(state) ? coworkLateStop(facts, events, history, from) : null;
  if (late?.turned) afterLateStop();
  if (late?.open) return out(state === 'needs_input' || gatePendingAfter(base, events, seq(late.opener)) ? 'needs_input' : 'working', { resume_hold: true });
  if (state !== 'done' && state !== 'cancelled') return out(state);
  if (state === 'cancelled') {
    // A cancel keeps the row working while a sub-agent the Stop left running still runs (CANCELLATION above), blocked while that
    // sub-agent's own lane waits on the user; after a Stop a natural end holds nothing by itself. A turn the parent runs on its own is
    // working until its result, as the reducer serves a done turn's resume (no hold: it is the session's own turn), blocked while a gate
    // asked in it waits on the user. Until such a turn ends after the latest survivor's end the row is cancelled; then that turn's result
    // decides as a resume's would: stopped, cancelled; an error, unknown; the done shape, served as a settled done is (Kaj, 2026-11-10).
    const sub = coworkSubagentHold(facts, events, { requireJoinedSubagents }), earlier = earlierAgentsHeld(history, from);
    if (sub.running || earlier.running.length) return out(blockedOn(base, visibleCoworkSubagents(facts, events, history, from)) ? 'needs_input' : 'working', {
      hold: { kind: 'sub_agent', running: true, hand_back: false, ...(sub.running ? {} : { earlier_turn: true }), cancelled: true }, resume_hold: true, subagent: true });
    // A research the stopped turn launched that runs on after the Stop is in flight like a surviving sub-agent: working until it ends.
    if (researching.length) return out('working', { hold: researchHold(researching, { cancelled: true }), resume_hold: true });
    if (facts?.desktop_stop_teardown && !earlierBackgroundRunning(history, from).length
      && require('./claude_desktop_cowork_stop').hasOnlyDesktopCoworkStopCleanup(events, facts.desktop_stop_teardown)) return out('cancelled');
    const after = coworkAfterStop(events, history, base);
    if (after?.open) return out(gatePendingAfter(base, events, seq(after.opener)) ? 'needs_input' : 'working', { resume_hold: true, after_stop: true });
    // A sub-agent whose own records are undecidable: the honest state is unknown (the row states why: a sub-agent hold it cannot decide).
    if (sub.undecidable) return out('unknown', { hold: { kind: 'sub_agent', ambiguous: true, cancelled: true } });
    // A research the Stop left running whose source the reader lost (unreadable): unknown, never cancelled because time passed.
    if (unreadable.length) return out('unknown', { hold: researchUnreadable(unreadable, { cancelled: true }) });
    if (!after?.last || after.survivor_end > seq(after.last) || after.ended === 'cancelled') return out('cancelled');
    if (after.ended !== 'done') return out('unknown');
    state = 'done';
    const plain = out;
    out = (value, extra = {}) => ({ ...plain(value, extra), after_stop: true });
    // A Stop after the reply of that turn (or of a later one) is read from here on as after any reply.
    late = coworkLateStop(facts, events, history, from);
    if (late?.turned) afterLateStop();
    if (late?.open) return out(gatePendingAfter(base, events, seq(late.opener)) ? 'needs_input' : 'working', { resume_hold: true });
  }
  const sub = coworkSubagentHold(facts, events, { requireJoinedSubagents });
  if (sub.held) return out('working', { hold: { kind: 'sub_agent', running: !!sub.running, hand_back: !!sub.hand_back }, resume_hold: true, subagent: true });
  const earlier = earlierAgentsHeld(history, from);
  if (earlier.running.length || earlier.hand_back.length) return out('working', { hold: { kind: 'sub_agent',
    running: earlier.running.length > 0, hand_back: earlier.hand_back.length > 0, earlier_turn: true }, resume_hold: true, subagent: true });
  // A research the window launched, its newest status read no terminal word: working until its status ends it (RESEARCH above).
  if (researching.length) return out('working', { hold: researchHold(researching), resume_hold: true });
  // The sub-agent's own records ambiguous: the honest state is unknown (the row states why: a sub-agent hold it cannot decide).
  if (sub.ambiguous) return out('unknown', { hold: { kind: 'sub_agent', ambiguous: true } });
  // A research the window launched whose source the reader lost mid-run (its `unreadable`, RESEARCH above): unknown, never done because
  // time passed, until a status read states it again.
  if (unreadable.length) return out('unknown', { hold: researchUnreadable(unreadable) });
  if (late) {
    // The Stop after the parent's reply ended every sub-agent that held the row, and no turn of the parent followed: cancelled, at the
    // record it rests on (background work left behind shows only in the census: no 15 s hold after it).
    if (!late.turned) return { ...out('cancelled', { late_stop: lateStopFacts(late) }), after_stop: false };
    // A turn the parent ran on its own after it ended: its result read as a resume's own (stopped, cancelled; an error, unknown); the done
    // shape is served as a settled done is (below).
    if (late.ended === 'cancelled') return { ...out('cancelled'), after_stop: false };
    if (late.ended !== 'done') return { ...out('unknown'), after_stop: false };
  }
  // The window's last research was stopped (its own status states it): the Stop ended the work the row was waiting on, so the row is
  // cancelled at that statement (RESEARCH, CANCELLATION above; background work left behind shows only in the census, no 15 s hold).
  const lastResearch = researches.at(-1);
  if (lastResearch?.end === 'stopped') return { ...out('cancelled', { late_stop: researchStopFacts(lastResearch) }), after_stop: false };
  let settle = null;
  for (const event of Array.isArray(events) ? events : []) if (rootResult(event)) settle = event;
  if (!settle) return out('done');
  const joined = facts ? { task_generations: (Array.isArray(facts.task_generations) ? facts.task_generations : []).filter(t => !ownRefusals(facts, t).length) } : null;
  // Held only while something it holds for is outstanding, from when no agent was in flight any more (the settle, or the end of the
  // last sub-agent stopped after it: coworkAgentFreePoint), which the 15 s count from: background work running then that still runs,
  // whichever turn started it, or a wake pending then whose next fire the row serves (its ordinary settle, WAKE-UPS above). Nothing
  // outstanding: served as the reducer states it.
  const point = coworkAgentFreePoint(facts, events, history, from, settle);
  const tasks = [...(joined ? backgroundStillRunning(joined, seq(point)) : []),
    ...earlierBackgroundRunning(history, from).filter(t => t.task_type === 'local_bash').map(t => t.task_id)];
  const wakes = Math.max(0, Number(wakesHeldAt(seq(point))) || 0);
  if (!tasks.length && !wakes) return out('done');
  const anchored = typeof anchor === 'function' ? anchor(point) : null;
  if (!anchored || !Number.isFinite(anchored.until_ms)) return out('done');
  // The row states the hold, not its identities (as it states a resume's hold): the settle by its sequence and clock (and the record
  // it counts from, where a sub-agent stopped after it), the background tasks still running and the wakes it holds for by their count
  // (the census and the schedules serve each beside the row).
  return out('working', { resume_hold: true, hold: { kind: tasks.length ? 'background' : 'wake',
    settle_sequence: String(settle.sequence_num), settled_at: settle.created_at || null,
    ...(point !== settle ? { from_event_id: point.event_id, from_sequence: String(point.sequence_num), from_at: point.created_at || null } : {}),
    anchor_ms: anchored.anchor_ms, until_ms: anchored.until_ms, task_count: tasks.length, ...(wakes ? { wake_count: wakes } : {}) } });
}

/** A served Cowork snapshot with its timed hold released when it ran out by `nowMs` (the read-time release). */
function releaseCoworkHold(snapshot, nowMs) {
  if (!snapshot || snapshot.native_state !== 'working' || !holdReleased(snapshot.served_hold, nowMs)) return snapshot;
  const { task_resume_hold, ...rest } = snapshot;
  return { ...rest, native_state: 'done', generating: false, needs_input: false, completion_signal: true, cancel_signal: false,
    served_hold: { ...snapshot.served_hold, released: true } };
}

module.exports = { HOLD_MS, normalizePolicy, coworkSubagentHold, earlierLanesActive, earlierAgentsHeld, earlierBackgroundRunning, visibleCoworkSubagents,
  coworkAgentFreePoint, coworkAfterStop, coworkResearch, servedCoworkState, releaseCoworkHold };
