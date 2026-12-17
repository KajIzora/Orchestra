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
    const hiddenBatches = new Set(tasks.filter((task) => task?.is_batch && task.is_task_backlog).map((task) => task.id));
    return tasks.filter((task) => showBacklog || (!task?.is_task_backlog && !hiddenBatches.has(task?.batch_parent_id)));
  }

  // Waiting set over a finished chat: a manual wait that keeps the chat binding, so the next
  // message to the chat flips it to working (the server clears on_hold_since on re-arm).
  function taskOnHold(task) {
    return !!task?.on_hold_since && task.status === 'todo' && !task.watch_finished && !taskHasLinkedWatcher(task);
  }

  function taskHasLinkedWatcher(task) {
    const tracking = task?.watch_tracking || task?.cursor_tracking || null;
    return !!(
      tracking &&
      (tracking.transcript_path || tracking.pid || tracking.provider || tracking.conversation_id)
    );
  }

  // Bulk hide/show is intentionally narrower than the per-task shortcuts. It operates only on
  // working, finished, needs-input and stuck pills. Idle, manual-wait, cancelled, and ordinary
  // checked-off rows keep their current visibility.
  function taskHasHideableProgress(task) {
    const finishedOrNeedsInput = task?.status === 'todo' && !!task?.watch_finished;
    const working = task?.status === 'waiting' && taskHasLinkedWatcher(task);
    return finishedOrNeedsInput || working || task?.stuck === true;
  }

  /* ------------------------------------------------------------------ Auto sort.
   *
   * Shared by the board's "Auto sort" view and the menu bar, top to bottom:
   *   HOME (a task titled HOME is pinned first) · needs input · done · deep (parked for a focused
   *   sit-down) · done but still running background work · working · stuck · waiting (manual waits and held chats) · no state.
   * A stuck row (blocked on another task) sits there whatever its agent state, unless it needs input.
   * A ticked-off row has no state. Within a group the stored (manual) order holds.
   * `task.background_running` is the served count of the agent's still-running background tasks.
   */
  const AUTO_SORT_RANK = Object.freeze({
    home: 0, needs_input: 1, done: 2, deep: 3, done_running: 4, working: 5, stuck: 6, waiting: 7, none: 8,
  });

  function isHomeTask(task) {
    return [task?.manual_title, task?.live_chat_title, task?.chat_title, String(task?.text || '').split('\n')[0]]
      .some((title) => String(title || '').trim().toUpperCase() === 'HOME');
  }

  // The agent's own state, before the HOME pin and the user's Deep flag.
  function taskAgentSortGroup(task, isUnobserved = () => false) {
    if (!task || isUnobserved(task)) return 'none';
    const finished = !!task.watch_finished && (task.status === 'todo' || task.status === 'done');
    if (finished && task.watch_finished.needs_input) return 'needs_input';
    if (task.status === 'done') return 'none';
    if (finished) return task.background_running > 0 ? 'done_running' : 'done';
    if (task.status === 'waiting') return taskHasLinkedWatcher(task) ? 'working' : 'waiting';
    return taskOnHold(task) ? 'waiting' : 'none';
  }

  function withPinAndDeep(task, group) {
    if (isHomeTask(task)) return 'home';
    if (group === 'needs_input') return group;
    if (task?.stuck) return 'stuck';
    return task?.deep === true ? 'deep' : group;
  }

  function taskAutoSortGroup(task, isUnobserved) {
    return withPinAndDeep(task, taskAgentSortGroup(task, isUnobserved));
  }

  // A batch moves as one row by its children: any child done-but-running puts it at the head of
  // working, any child working puts it in working, all done puts it in done.
  function batchAutoSortGroup(batch, children, isUnobserved) {
    const aggregate = batch?.batch_state || {};
    const childGroups = (Array.isArray(children) ? children : []).map((child) => taskAgentSortGroup(child, isUnobserved));
    let group = 'none';
    if (aggregate.override_status === 'done') group = 'done';
    else if (aggregate.override_status === 'waiting') group = 'waiting';
    // Nothing tracked underneath (the board's neutral eye): no state, like an untracked task.
    else if (aggregate.all_passive === true) group = 'none';
    else if (aggregate.status === 'needs_input') group = 'needs_input';
    else if (childGroups.includes('done_running')) group = 'done_running';
    else if (aggregate.status === 'working') group = 'working';
    else if (aggregate.status === 'done') group = 'done';
    return withPinAndDeep(batch, group);
  }

  // Stable: rows keep their incoming order inside a group.
  function autoSortRows(rows, groupOf) {
    return rows
      .map((row, index) => ({ row, index, rank: AUTO_SORT_RANK[groupOf(row)] ?? AUTO_SORT_RANK.none }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map(({ row }) => row);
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
  // they are not top-level rows. The backlog filter applies to parents and individual children.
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
      const visibleIds = new Set(visibleTasks(project, showBacklog).map((task) => task.id));
      const visibleChildren = childIds.filter((id) => visibleIds.has(id));
      const from = visibleChildren.indexOf(task.id);
      const to = from + direction;
      if (from === -1 || to < 0 || to >= visibleChildren.length) return null;
      // The API removes this member first; the target's stored index crosses hidden members too.
      return { kind: 'batch-member', batchId: parent.id, taskId: task.id, index: childIds.indexOf(visibleChildren[to]) };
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

  function stuckCountdown(deadline, now = Date.now()) {
    const seconds = Math.max(0, Math.ceil((deadline - now) / 1000));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;
    const padded = value => String(value).padStart(2, '0');
    return hours ? `${hours}:${padded(minutes)}:${padded(seconds % 60)}` : `${minutes}:${padded(seconds % 60)}`;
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
      case 'stuck': {
        const actions = [
          { id: 'clear-stuck', label: 'Clear stuck' },
          { id: 'stuck-clear-after', label: 'Auto-clear after…' },
          { id: 'stuck-clear-at', label: 'Auto-clear at…' },
        ];
        if (options.hasStuckTimer) actions.push({ id: 'cancel-stuck-timer', label: 'Remove auto-clear timer' });
        return actions;
      }
      case 'backlog':
        return [{ id: 'remove-backlog', label: 'Remove from backlog' }];
      case 'deep':
        return [{ id: 'clear-deep', label: 'Clear deep' }];
      case 'context':
        return [{ id: 'clear-context', label: 'Clear context note' }];
      default:
        return [];
    }
  }

  return {
    stuckCountdown,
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
    taskOnHold,
    AUTO_SORT_RANK,
    isHomeTask,
    taskAutoSortGroup,
    batchAutoSortGroup,
    autoSortRows,
  };
});
