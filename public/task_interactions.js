(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.TaskInteractions = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function visibleTasks(project, showBacklog) {
    const tasks = Array.isArray(project?.tasks) ? project.tasks : [];
    return tasks.filter((task) => showBacklog || !task?.is_task_backlog);
  }

  function taskHasLinkedWatcher(task) {
    const tracking = task?.watch_tracking || task?.cursor_tracking || null;
    return !!(
      tracking &&
      (tracking.transcript_path || tracking.pid || tracking.provider || tracking.conversation_id)
    );
  }

  // Bulk hide/show is intentionally narrower than the per-task shortcuts. It operates only on
  // status pills that report agent progress: working, finished, or needs-input. Idle, manual-wait,
  // cancelled, and ordinary checked-off rows are left exactly as the user set them.
  function taskHasHideableProgress(task) {
    const finishedOrNeedsInput = task?.status === 'todo' && !!task?.watch_finished;
    const working = task?.status === 'waiting' && taskHasLinkedWatcher(task);
    return finishedOrNeedsInput || working;
  }

  function hideableProgressTasks(project, showBacklog) {
    return visibleTasks(project, showBacklog).filter(taskHasHideableProgress);
  }

  function adjacentVisibleTaskId(project, selectedTaskId, delta, showBacklog) {
    const tasks = visibleTasks(project, showBacklog);
    if (tasks.length === 0) return null;

    const direction = delta < 0 ? -1 : 1;
    const selectedIndex = tasks.findIndex((task) => task?.id === selectedTaskId);
    if (selectedIndex === -1) {
      return direction < 0 ? tasks[tasks.length - 1]?.id || null : tasks[0]?.id || null;
    }

    const nextIndex = Math.max(0, Math.min(tasks.length - 1, selectedIndex + direction));
    return tasks[nextIndex]?.id || null;
  }

  // Arrow-key movement over the rows the board is ACTUALLY showing, top to bottom — the order
  // `orderedSelectableTaskIds()` reads out of the DOM: top-level rows in board order, an expanded
  // batch's children right after their parent, a collapsed batch's children not present at all.
  // `adjacentVisibleTaskId` above walks the FLAT `project.tasks` instead, which for a board with
  // batches is not the order anything is drawn in (a child lives wherever it lived before it was
  // batched) — so arrow keys use this one whenever the list has been rendered.
  // Clamped at both ends: the ends of the board are stops, not wrap-around points.
  function adjacentSelectableTaskId(orderedIds, currentId, delta) {
    const list = (Array.isArray(orderedIds) ? orderedIds : []).filter((id) => typeof id === 'string' && id);
    if (list.length === 0) return null;
    const direction = delta < 0 ? -1 : 1;
    const index = list.indexOf(currentId);
    if (index === -1) return direction < 0 ? list[list.length - 1] : list[0];
    return list[Math.max(0, Math.min(list.length - 1, index + direction))];
  }

  function selectionAfterTaskDelete(project, deletedTaskId, showBacklog) {
    const tasks = visibleTasks(project, showBacklog);
    const deletedIndex = tasks.findIndex((task) => task?.id === deletedTaskId);
    if (deletedIndex === -1) return null;
    if (deletedIndex > 0) return tasks[deletedIndex - 1]?.id || null;
    if (tasks.length > 1) return tasks[1]?.id || null;
    return null;
  }

  // Shift-click selection is an ORDERED RANGE (T7): with an anchor already selected, shift-clicking
  // another row selects every row between them in board order. Returned anchor-first so the caller
  // can keep the target as the "current" row — clicking C then shift-clicking A yields C, B, A.
  // An unknown target selects nothing; a missing/unknown anchor degrades to a plain single select.
  function taskSelectionRangeIds(orderedIds, anchorId, targetId) {
    const list = (Array.isArray(orderedIds) ? orderedIds : []).filter((id) => typeof id === 'string' && id);
    const to = list.indexOf(targetId);
    if (to === -1) return [];
    const from = list.indexOf(anchorId);
    if (from === -1) return [targetId];
    const step = from <= to ? 1 : -1;
    const out = [];
    for (let i = from; ; i += step) {
      out.push(list[i]);
      if (i === to) break;
    }
    return out;
  }

  // Which selection gesture a mouse event asks for. Plain shift = ordered range fill;
  // shift + command/control = exact toggle of just the clicked row (the pre-T7 shift behaviour).
  function taskSelectionMode(eventLike = {}, platform = '') {
    if (!eventLike.shiftKey) return 'replace';
    return commandModifierActive(eventLike, platform) ? 'exact' : 'range';
  }

  // Three arrow gestures, told apart by modifier:
  //   plain          → 'select'  : move the single selection one row.
  //   shift          → 'extend'  : grow/shrink the contiguous selection one row (Finder-style).
  //   command/ctrl   → 'reorder' : move the selected row itself one place.
  // shift + command is deliberately UNCLAIMED (null) — it is not a third reorder mode, and leaving
  // it unhandled lets the browser keep whatever it normally does with it.
  function taskArrowAction(eventLike = {}) {
    if ((eventLike.key !== 'ArrowUp' && eventLike.key !== 'ArrowDown') || eventLike.altKey) {
      return null;
    }
    const delta = eventLike.key === 'ArrowUp' ? -1 : 1;
    const command = !!(eventLike.metaKey || eventLike.ctrlKey);
    if (eventLike.shiftKey) return command ? null : { type: 'extend', delta };
    return { type: command ? 'reorder' : 'select', delta };
  }

  function commandModifierActive(eventLike = {}, platform = '') {
    const isMac = /(?:mac|darwin)/i.test(String(platform));
    return !!(eventLike.metaKey || (!isMac && eventLike.ctrlKey));
  }

  // Command-click hides a row's progress. Shift+command-click is a DIFFERENT gesture — the exact
  // selection toggle (T7) — so it must not be swallowed here; the capture-phase progress listener
  // stops propagation, and without this exclusion the selection handler would never run.
  // Command-H (selectedTaskShortcutAction) already excludes shift the same way.
  function shouldToggleTaskProgressOnClick(eventLike = {}, platform = '') {
    const primaryButton = eventLike.button == null || eventLike.button === 0;
    return primaryButton && !eventLike.shiftKey && commandModifierActive(eventLike, platform);
  }

  function selectedTaskShortcutAction(eventLike = {}, platform = '') {
    if (
      !commandModifierActive(eventLike, platform) ||
      eventLike.altKey ||
      eventLike.shiftKey
    ) {
      return null;
    }
    return String(eventLike.key || '').toLowerCase() === 'h' ? 'toggle-progress' : null;
  }

  /* ------------------------------------------------------------------- Reordering rows (⌘↑/⌘↓).
   *
   * The board is a TWO-LEVEL list drawn out of a FLAT array. `project.tasks` holds every task;
   * a row is top-level unless it carries `batch_parent_id`, and a batch parent's children are
   * drawn nested inside it in `batch_child_ids` order, wherever those children happen to sit in
   * the flat array. `POST /tasks/reorder` accepts nothing but a FULL permutation of the flat
   * array, so any "move one row" gesture has to be translated back into one.
   *
   * That translation is the whole reason these are pure functions: the old keyboard path spliced
   * the flat array (children included) and then handed the result to an expander that added every
   * batch's children a SECOND time, so the permutation was too long and the server answered 400.
   */

  // The board's top-level rows in board order. Batch children are drawn inside their parent, so
  // they are not top-level rows; the backlog filter applies to top-level rows only, because an
  // expanded batch draws all of its children regardless.
  function topLevelTaskIds(project, showBacklog) {
    return visibleTasks(project, showBacklog)
      .filter((task) => !task?.batch_parent_id)
      .map((task) => task.id)
      .filter(Boolean);
  }

  // Turn a reordered list of TOP-LEVEL ids back into a full permutation of `project.tasks`. Each
  // batch parent is immediately followed by its own children, so a batch always travels as one
  // block and a row can never end up silently "inside" one. Rows the board is not showing (hidden
  // backlog rows) keep the absolute slot they already had.
  //
  // The result is always exactly `project.tasks.length` long and contains every id exactly once —
  // ids are de-duplicated and unknown ids dropped on the way in, and the walk emits one id per
  // existing slot — which is the shape POST /tasks/reorder demands.
  function fullTaskOrderFromTopLevel(project, orderedTopLevelIds) {
    const tasks = Array.isArray(project?.tasks) ? project.tasks : [];
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const moved = new Set();
    const queue = [];
    const push = (id) => {
      if (!byId.has(id) || moved.has(id)) return;
      moved.add(id);
      queue.push(id);
    };
    for (const id of Array.isArray(orderedTopLevelIds) ? orderedTopLevelIds : []) {
      push(id);
      const task = byId.get(id);
      if (task?.is_batch) for (const childId of task.batch_child_ids || []) push(childId);
    }
    let cursor = 0;
    return tasks.map((task) => (moved.has(task.id) ? queue[cursor++] : task.id));
  }

  /**
   * What ⌘↑/⌘↓ on `selectedTaskId` should ask the server for. Returns `null` when the gesture is a
   * no-op, otherwise one of:
   *
   *   { kind: 'reorder', ids }                      → POST /tasks/reorder (full permutation)
   *   { kind: 'batch-member', batchId, taskId, index } → POST /batches/:id/members (reposition)
   *
   * The three cases:
   *   - a top-level row moves one place in TOP-LEVEL order, so it steps over a whole batch as a
   *     single unit and lands above or below it, never inside it;
   *   - a batch parent moves the same way and carries its children with it;
   *   - a batch CHILD moves within its own batch. At the first/last child position the gesture is
   *     a no-op: ⌘↑/⌘↓ reorders, it never changes membership, so a child is never popped out of
   *     its batch by an arrow key (dragging it out is still the way to do that).
   */
  function taskMoveOrderPlan(project, selectedTaskId, delta, showBacklog) {
    const tasks = Array.isArray(project?.tasks) ? project.tasks : [];
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const task = byId.get(selectedTaskId);
    if (!task) return null;
    const direction = delta < 0 ? -1 : 1;

    if (task.batch_parent_id) {
      const parent = byId.get(task.batch_parent_id);
      if (!parent?.is_batch) return null; // a dangling parent link is not a list to move inside
      const childIds = (parent.batch_child_ids || []).filter((id) => byId.has(id));
      const from = childIds.indexOf(task.id);
      const to = from + direction;
      if (from === -1 || to < 0 || to >= childIds.length) return null;
      // The members route removes the id first and re-inserts it at `index`, so for a one-step
      // move the post-removal index and the target index are the same number.
      return { kind: 'batch-member', batchId: parent.id, taskId: task.id, index: to };
    }

    const topLevel = topLevelTaskIds(project, showBacklog);
    const from = topLevel.indexOf(task.id);
    const to = from + direction;
    if (from === -1 || to < 0 || to >= topLevel.length) return null;
    const reordered = topLevel.slice();
    reordered.splice(to, 0, reordered.splice(from, 1)[0]);
    return { kind: 'reorder', ids: fullTaskOrderFromTopLevel(project, reordered) };
  }

  /* ------------------------------------------------ Continuing a TODO line (Shift+Control+Return).
   *
   * In a text box, Shift+Control+Return on a checkbox line starts the next item: a newline plus a
   * fresh `[ ] ` at the caret. A ticked `[x]` line counts too — the task text renders `[ ]` and
   * `[x]` as the same checklist (renderLineInto), and the new item is always unchecked. Leading
   * indentation (Tab writes 4 spaces) is carried onto the new line so a nested item stays nested.
   * Control means the literal Control key on every platform, never Command.
   */
  function isTodoContinueKey(eventLike = {}) {
    return eventLike.key === 'Enter' && !!eventLike.shiftKey && !!eventLike.ctrlKey &&
      !eventLike.metaKey && !eventLike.altKey && !eventLike.isComposing;
  }

  // The edit the shortcut makes, or null when it does not apply — then the caller keeps whatever
  // the key already did there. The line is the one the selection STARTS on; the edit replaces the
  // selection exactly as typing would, and the caret lands right after the new `[ ] `. A caret
  // still inside the line's indent or its `[ ]` box is not in the item's text, so it is null too.
  function todoLineContinuation(value, selectionStart, selectionEnd) {
    const text = String(value == null ? '' : value);
    const clamp = (n, fallback) => (Number.isInteger(n) ? Math.max(0, Math.min(text.length, n)) : fallback);
    const start = clamp(selectionStart, text.length);
    const end = Math.max(start, clamp(selectionEnd, start));
    // lastIndexOf with a negative start would still inspect index 0, so line 0 is special-cased.
    const lineStart = start === 0 ? 0 : text.lastIndexOf('\n', start - 1) + 1;
    const newline = text.indexOf('\n', start);
    const line = text.slice(lineStart, newline === -1 ? text.length : newline);
    const box = /^(\s*)\[[ xX]\]/.exec(line);
    if (!box || start < lineStart + box[0].length) return null;
    const insert = `\n${box[1]}[ ] `;
    return { start, end, insert, caret: start + insert.length };
  }

  function pillContextActions(kind, options = {}) {
    switch (kind) {
      case 'monitor':
        // A batch's "Set to done" is its own flag, so clearing it is its own action — the plain
        // clear below patches `status`, which on a batch is the checkbox tick, not this pill.
        if (options.batchDoneOverride) return [{ id: 'clear-batch-done', label: 'Clear' }];
        return [{
          id: options.dismiss ? 'dismiss-monitor' : 'clear-monitor',
          label: options.dismiss ? 'Dismiss' : 'Clear',
        }];
      case 'focus':
        return [
          { id: 'edit-focus', label: 'Edit focus commands' },
          { id: 'remove-focus', label: 'Remove focus', danger: true },
        ];
      case 'stuck':
        return [{ id: 'clear-stuck', label: 'Clear stuck' }];
      case 'backlog':
        return [{ id: 'remove-backlog', label: 'Remove from backlog' }];
      case 'context':
        return [{ id: 'clear-context', label: 'Clear context note' }];
      default:
        return [];
    }
  }

  return {
    visibleTasks,
    taskHasLinkedWatcher,
    taskHasHideableProgress,
    hideableProgressTasks,
    adjacentVisibleTaskId,
    adjacentSelectableTaskId,
    selectionAfterTaskDelete,
    taskSelectionRangeIds,
    taskSelectionMode,
    taskArrowAction,
    commandModifierActive,
    shouldToggleTaskProgressOnClick,
    selectedTaskShortcutAction,
    topLevelTaskIds,
    fullTaskOrderFromTopLevel,
    taskMoveOrderPlan,
    isTodoContinueKey,
    todoLineContinuation,
    pillContextActions,
  };
});
