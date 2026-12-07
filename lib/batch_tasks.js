'use strict';
const { taskLiveState } = require('./signal_session/orchestra_live_poller');

const isUnobserved = task => taskLiveState(task)?.phase === 'unknown';

function isBatchTask(task) {
  return !!task && task.is_batch === true && Array.isArray(task.batch_child_ids);
}

// An async Codex question (watch_finished.async_question) is pending user attention while the
// agent keeps executing; it is attention on a checked task too, so it counts as needs_input rather
// than green regardless of the tick.
function isNeedsInput(task) {
  return !isUnobserved(task) &&
    (task?.status === 'todo' || (task?.status === 'done' && task?.watch_finished?.async_question === true)) &&
    task?.watch_finished?.needs_input === true;
}

function isGreen(task) {
  if (isNeedsInput(task) && task?.watch_finished?.async_question === true) return false;
  return task?.status === 'done' ||
    (!isUnobserved(task) && task?.status === 'todo' && !!task?.watch_finished && task.watch_finished.needs_input !== true);
}

/**
 * A child with a real watcher attached. Same predicate as the UI's `taskHasWatcher`
 * (public/app.js) and `taskHasLinkedWatcher` (public/task_interactions.js) — restated here so the
 * counting rules below live in ONE place instead of being re-derived per surface.
 */
function hasWatcher(task) {
  const tracking = task?.watch_tracking || task?.cursor_tracking || null;
  return !!(
    tracking &&
    (tracking.transcript_path || tracking.pid || tracking.provider || tracking.conversation_id)
  );
}

/** "Tracking" in the UI's words: waiting on a watcher, not on a person. */
function isWatching(task) {
  return task?.status === 'waiting' && hasWatcher(task);
}

/**
 * Whether a child counts toward the batch's n/n at all.
 *
 * ACTIVE = something is genuinely being tracked on that row: it is green/done, an agent is working
 * on it, or an agent stopped and needs input. A child that is a MANUAL wait (status `waiting` with
 * no watcher — the yellow hourglass pill) or that has nothing set at all is PASSIVE: it is in
 * neither half of the fraction, because "2/5" on a batch where three rows were never started reads
 * as progress that does not exist.
 *
 * `needs_input` is active (an agent is mid-flight on it) but not done, so it lands in the
 * denominator only. The three predicates are mutually exclusive by status, so nothing double-counts.
 */
function isCountedChild(task) {
  return isUnobserved(task) || isGreen(task) || isNeedsInput(task) || isWatching(task);
}

/**
 * The parent's own manual display override of its children's roll-up, if the user set one.
 *
 *  - 'done'    — the popup's "Set to done": a dedicated `done_override` flag on the parent. The
 *                pill shows a plain green done (no count) regardless of the children; re-clicking
 *                the popup button clears it. Deliberately NOT the parent's status: `status: 'done'`
 *                is the CHECKBOX tick, which crosses the note off but never changes the pill.
 *  - 'waiting' — the popup's "Waiting": the parent's own status, exactly a manual wait.
 *
 * Anything else means "no override, use the children".
 */
function overrideStatusFor(batch) {
  if (batch?.done_override === true) return 'done';
  return batch?.status === 'waiting' ? 'waiting' : null;
}

function gateKindFor(children) {
  const kinds = new Set(
    children
      .filter(isNeedsInput)
      .map((task) => String(task.watch_finished?.gate_kind || '').trim().toLowerCase())
      .filter((kind) => kind === 'question' || kind === 'permission')
  );
  if (kinds.size > 1) return 'mixed';
  return kinds.values().next().value || null;
}

/**
 * The batch parent's whole derived state, and the single source of truth for it — the board, the
 * tray and the menu bar all read this object rather than re-counting children themselves.
 *
 * The ORIGINAL six fields are frozen in name (lib/tray_state.js and the menu bar read them):
 * `status` / `gate_kind` / `child_count` / `done_count` / `needs_input_count` / `working_count`.
 * Everything below them is additive. One deliberate meaning change: `status` flips to `done` when
 * every COUNTED child is green (the pill's own denominator), not every child — so the board, tray
 * and menu bar all say "done n/n" at the same moment the fraction fills.
 *
 * @param {Array<object>} children the batch's child tasks, in order
 * @param {object} [batch] the batch PARENT task — only needed for `override_status`
 */
function deriveBatchState(children, batch) {
  const rows = Array.isArray(children) ? children.filter(Boolean) : [];
  const childCount = rows.length;
  const doneCount = rows.filter(isGreen).length;
  const needsInputCount = rows.filter(isNeedsInput).length;
  const workingCount = rows.filter((task) => task.status === 'waiting' && !isUnobserved(task)).length;
  // The n/n the pill shows. Its denominator is the ACTIVE children only (see isCountedChild), so a
  // batch of five where two agents are running and three rows are untouched reads 0/2, not 0/5.
  // Every green child is active by definition, so the numerator is `doneCount` unchanged.
  const countedTotal = rows.filter(isCountedChild).length;
  let status = 'open';
  if (needsInputCount > 0) status = 'needs_input';
  // `done` is judged against the SAME denominator the pill prints: when every counted child is
  // green the batch reads "done n/n", even if passive rows (manual waits, untouched tasks) remain.
  // Judging it against child_count instead is what made a finished batch read "open 2/2".
  else if (countedTotal > 0 && doneCount === countedTotal) status = 'done';
  else if (workingCount > 0) status = 'working';
  return {
    status,
    gate_kind: needsInputCount > 0 ? gateKindFor(rows) : null,
    child_count: childCount,
    done_count: doneCount,
    needs_input_count: needsInputCount,
    working_count: workingCount,
    counted_done: doneCount,
    counted_total: countedTotal,
    // Nothing is being tracked underneath: no children at all, or every child is a manual wait or
    // has no state set. The pill then shows the same neutral eye an untracked task shows, and a
    // count would be a meaningless "0/0".
    all_passive: countedTotal === 0,
    override_status: overrideStatusFor(batch),
  };
}

function batchChildren(project, batch) {
  if (!project || !Array.isArray(project.tasks) || !isBatchTask(batch)) return [];
  const byId = new Map(project.tasks.map((task) => [task.id, task]));
  return batch.batch_child_ids.map((id) => byId.get(id)).filter(Boolean);
}

function normalizeBatchMembership(project) {
  if (!project || !Array.isArray(project.tasks)) return project;
  const byId = new Map(project.tasks.map((task) => [task.id, task]));
  const claimed = new Set();
  for (const task of project.tasks) {
    task.is_batch = task.is_batch === true;
    if (!task.is_batch) {
      if (task.batch_child_ids !== undefined) delete task.batch_child_ids;
      continue;
    }
    const ids = Array.isArray(task.batch_child_ids) ? task.batch_child_ids : [];
    task.batch_child_ids = [...new Set(ids)].filter((id) => id !== task.id && byId.has(id) && !claimed.has(id));
    task.batch_child_ids.forEach((id) => claimed.add(id));
  }
  for (const task of project.tasks) {
    task.batch_parent_id = claimed.has(task.id)
      ? project.tasks.find((parent) => parent.is_batch && parent.batch_child_ids.includes(task.id))?.id || null
      : null;
  }
  return project;
}

function projectWithBatchState(project) {
  const copy = JSON.parse(JSON.stringify(project));
  normalizeBatchMembership(copy);
  for (const task of copy.tasks || []) {
    // The parent is handed in as well as its children: `override_status` is the parent's own
    // status, so the aggregate cannot be computed from the children alone.
    if (isBatchTask(task)) task.batch_state = deriveBatchState(batchChildren(copy, task), task);
    else if (task.batch_state !== undefined) delete task.batch_state;
  }
  return copy;
}

module.exports = {
  batchChildren,
  deriveBatchState,
  isBatchTask,
  isCountedChild,
  isGreen,
  isNeedsInput,
  isWatching,
  normalizeBatchMembership,
  overrideStatusFor,
  projectWithBatchState,
};
