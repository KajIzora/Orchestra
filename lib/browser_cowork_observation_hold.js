'use strict';

/*
 * Whether a browser Cowork session's row still holds outstanding work, as the live feed serves it: the answer to each of the
 * session's /api/browser-chats/cowork-events posts states it (`observation_hold`, server.js), and the store reads the same work
 * for a page that stopped reading (lib/browser_chat.js, the frozen-tab rule: Kaj's decision of 2026-11-16).
 *
 * WHY     A claude.ai /chat page bound to its workspace session (extensions/chat-watch/cowork-chat-main.js) posts only what is
 *         new. In a hidden tab its reads keep their 5 s cadence only through the extension worker's pulse, which goes to a tab
 *         only while it is watched, while it keeps sending observations (extensions/chat-watch/background.js, the hidden-tab
 *         pulse, 15 minutes). A Done row with a job still running or a wake still pending sends nothing new, so its tab went
 *         unwatched 15 minutes after its last post and was then read once a minute at best: the job's end or the wake's turn
 *         was served late, and when it was caught up after its turn had ended, never Working. While the answer states the hold,
 *         the page states each read that found nothing new at most every 20 s, and the worker counts an accepted post so
 *         answered as an observation of the tab, so the watch lasts until the row settles, and lapses as before after that.
 * WHAT    The row of any task whose served watch (lib/live_feed_service.js liveFeedWatchBinding) is this local browser Cowork
 *         session, holding any of hold-v2's outstanding work (docs/MAINTENANCE.md, Hold policy):
 *           - its turn or a sub-agent in flight: the store's served state working or needs_input (the served hold included), or,
 *             where the frozen-tab rule serves the row unknown because no page of its session reads it (served_hold page_unread),
 *             the in-flight work that rule found under it;
 *           - a background job running in its census (lib/cowork_content_feed.js coworkBrowserBackground, the census the row
 *             serves: 'running' only, never a task the records cannot account for);
 *           - a one-shot wake pending in its native schedule (coworkBrowserScheduledWakes, as the row serves it, its time stated
 *             or not). A recurring schedule is always pending, so it holds nothing here (its tab would never be let go).
 *         No linked row, another route (SSH, a remote host) or an unreadable census holds nothing. The hold changes no served
 *         state: it only says that the row still expects its session to move.
 *         The hold is the row's own work as its records state it, never the frozen-tab rule's Unknown: that Unknown is the rule's word
 *         on the pages, not the row's state. Until the batch 10 re-review of 0.9.72 (M2) it was read as nothing in flight, so the
 *         answer to the extension's keep-alive at a show told the page of a row in flight (a research, the parent's own turn) no
 *         hold, the store took that page as reading again, and the row was served its stale read state (Working after the turn
 *         had ended unseen).
 * NO WORD A linked row whose snapshot states no source (the store holds none of the session's readable records: a restarted server,
 *         one that forgot the session, a history the page stated lost) cannot be read for its work: the answer states no hold word
 *         (null), and the page keeps its last one until a read restates the session (the batch 10 re-review of 0.9.72, M1: after a
 *         restart a Done row's job still runs, and the empty store's "no hold" told a page that states its reads to stop). Nor can a
 *         row whose store holds the session's records only from a read that does not reach its first record, joined into a store that
 *         held none of them (`historyPartial`: lib/browser_chat.js ingestCoworkEvents, until the page's whole read joins): the window
 *         may retain no query, no job's start and no wake (the third review of 0.9.72, M1: a restarted server's first post a read of a
 *         woken turn or a Monitor line, answered "no hold" while the job still ran).
 * UNREAD  The work the frozen-tab rule reads (unreadOutstanding): a row served working (its turn, a sub-agent, a research, a held
 *         settle, a woken turn), or served done with a background job running in its census or a one-shot wake pending. A row
 *         blocked on the user stays blocked (a gate waits on the user, so nothing of it can finish unseen: a choice of the lane,
 *         open for Kaj), and a cancelled or unknown row stays as it is (Kaj's rule covers a row whose own job or wake-up is still
 *         pending; a cancel is the user's own end of the turn). The hold above keeps blocked rows watched all the same.
 */

const { normalizeNativeSchedules } = require('./native_schedules');

const IN_FLIGHT = new Set(['working', 'needs_input']);

// The local browser Cowork watch of this session, as the live feed serves its census (lib/live_feed_service.js).
function localCoworkWatch(wt, sessionId) {
  return !!wt && typeof wt === 'object' && wt.kind === 'browser_chat' && wt.provider === 'claude' && wt.surface === 'cowork'
    && wt.conversation_id === sessionId && (!wt.source || wt.source === 'local') && (!wt.host || wt.host === 'local') && !wt.remote_host;
}

// The row's own turn or sub-agent in flight as its records state it: the served state working or needs_input, or, where the frozen-tab
// rule serves the row unknown because no page of its session reads it (lib/browser_chat.js: served_hold page_unread), the in-flight work
// the rule found under it (its `outstanding` working: the read state was working). '' otherwise.
function inFlight(snapshot) {
  const state = snapshot?.native_state;
  if (IN_FLIGHT.has(state)) return state;
  return state === 'unknown' && snapshot.served_hold?.kind === 'page_unread' && snapshot.served_hold.outstanding === 'working' ? 'working' : '';
}

/**
 * The outstanding work one served snapshot of a browser Cowork session states for a row, read as the live feed serves it:
 * { in_flight: the row's turn or sub-agent in flight as its records state it (inFlight: working or needs_input, '' otherwise),
 * jobs: the background jobs running in the row's census, wakes: the one-shot wakes pending in its native schedule }. `census` is the
 * live feed's own browser Cowork adapter (or the store's own one over the same records, lib/browser_chat.js); a census that throws or
 * reads as nothing states nothing.
 */
function coworkOutstandingWork({ snapshot, census = null, taskId, wt, nowMs = Date.now() } = {}) {
  const work = { in_flight: inFlight(snapshot), jobs: 0, wakes: 0 };
  let background = null;
  try { background = typeof census?.coworkBrowserBackground === 'function' ? census.coworkBrowserBackground(taskId, wt, nowMs) : null; } catch { background = null; }
  if (Array.isArray(background?.tasks)) work.jobs = background.tasks.filter(job => job && job.state === 'running').length;
  let wakes = null;
  try {
    wakes = typeof census?.coworkBrowserScheduledWakes === 'function' ? normalizeNativeSchedules(census.coworkBrowserScheduledWakes(taskId, wt, nowMs)) : null;
  } catch { wakes = null; }
  if (Array.isArray(wakes?.tasks)) work.wakes = wakes.tasks.filter(wake => wake && wake.one_shot === true).length;
  return work;
}

/**
 * @param {{ snapshot: object, tasks: Array<object>, watchFor: (task: object) => object|null,
 *   census: { coworkBrowserBackground?: Function, coworkBrowserScheduledWakes?: Function }|null, nowMs?: number,
 *   historyPartial?: boolean }} input
 *   `snapshot`: the store's served snapshot of the posted session (its conversation_id, native_state, served_hold and
 *   source_available); `tasks`: the board's tasks; `watchFor(task)`: the watch the live feed serves for a task; `census`: the live
 *   feed's own browser Cowork adapter; `historyPartial`: the store's answer states that it holds the session only from a read that does
 *   not reach its first record (NO WORD above).
 * @returns {boolean|null} true or false, or null (no word: NO WORD above) for a linked row whose snapshot states no source, or whose
 *   store's history of the session is partial.
 */
function coworkObservationHold({ snapshot, tasks, watchFor, census = null, nowMs = Date.now(), historyPartial = false } = {}) {
  const sessionId = snapshot && typeof snapshot.conversation_id === 'string' ? snapshot.conversation_id : '';
  if (!sessionId || typeof watchFor !== 'function' || !Array.isArray(tasks)) return false;
  const readable = snapshot.source_available === true && historyPartial !== true;
  let linkedUnreadable = false;
  for (const task of tasks) {
    let wt = null;
    try { wt = watchFor(task); } catch { wt = null; }
    if (!task || !localCoworkWatch(wt, sessionId)) continue;
    if (!readable) { linkedUnreadable = true; continue; }
    const work = coworkOutstandingWork({ snapshot, census, taskId: task.id, wt, nowMs });
    if (work.in_flight || work.jobs || work.wakes) return true;
  }
  return linkedUnreadable ? null : false;
}

/**
 * The outstanding work the frozen-tab rule reads for a served state (UNREAD above): 'working', 'jobs' or 'wakes', '' for none (a
 * settled row with nothing pending, a row blocked on the user, a cancelled or unknown row).
 */
function unreadOutstanding(state, work) {
  if (state === 'working') return 'working';
  if (state !== 'done') return '';
  return work?.jobs > 0 ? 'jobs' : work?.wakes > 0 ? 'wakes' : '';
}

module.exports = { coworkObservationHold, coworkOutstandingWork, unreadOutstanding, localCoworkWatch };
