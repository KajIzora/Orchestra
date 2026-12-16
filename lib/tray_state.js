/**
 * Pure helpers for menu bar tray labels (shared with tests).
 * @param {object} project
 * @param {Array<{ text?: string, status?: string, created_at?: string, cursor_tracking?: object|null }>} project.tasks
 */

const { batchChildren, deriveBatchState, isBatchTask } = require('./batch_tasks.js');
const { taskLiveState } = require('./signal_session/orchestra_live_poller');
const { bindingKeyForWatch } = require('./live_feed_archive_store');
const { createHash } = require('node:crypto');
const { autoSortRows, taskAutoSortGroup, batchAutoSortGroup, taskOnHold } = require('../public/task_interactions');
const { compactUsageRows } = require('../public/live_feed_ui');

function parseCreatedMs(task) {
  if (!task || !task.created_at) return 0;
  const t = new Date(task.created_at).getTime();
  return Number.isFinite(t) ? t : 0;
}

function byCreatedAtDesc(a, b) {
  return parseCreatedMs(b) - parseCreatedMs(a);
}

function isBacklogTask(task) {
  return !!task?.is_task_backlog;
}

/**
 * Newest non-done task by created_at; if all done, newest task overall.
 * @param {{ tasks?: object[] }} project
 * @returns {object|null}
 */
function selectLatestTask(project) {
  const tasks = (Array.isArray(project?.tasks) ? project.tasks : []).filter((t) => !isBacklogTask(t));
  if (tasks.length === 0) return null;
  const current = [...tasks].sort(byCreatedAtDesc).find((t) => t && t.status !== 'done');
  if (current) return current;
  return [...tasks].sort(byCreatedAtDesc)[0] || null;
}

/**
 * Plain waiting: waiting status without Cursor transcript link.
 * @param {{ status?: string, cursor_tracking?: object|null }} task
 */
function isPlainWaiting(task) {
  if (!task || task.status !== 'waiting') return false;
  return !task.watch_tracking && !task.cursor_tracking;
}

/**
 * Watching: waiting status with a Cursor transcript link.
 * @param {{ status?: string, cursor_tracking?: object|null }} task
 */
function isWatching(task) {
  if (!task || task.status !== 'waiting') return false;
  if (taskLiveState(task)?.phase === 'unknown') return false;
  return !!task.watch_tracking || !!task.cursor_tracking;
}

function getTaskTrayStatus(task) {
  if (!task) return 'none';
  if (taskLiveState(task)?.phase === 'unknown' && task.status !== 'done') return 'todo';
  // A pending async Codex question is attention even on a checked task (execution continues).
  if (task.watch_finished?.async_question === true && task.watch_finished.needs_input) return 'needs_input';
  if (task.status === 'todo' && task.watch_finished?.needs_input) return 'needs_input';
  if (task.status === 'todo' && task.watch_finished) return 'done';
  if (isWatching(task)) return 'watching';
  if (isPlainWaiting(task)) return 'waiting';
  if (task.status === 'done') return 'done';
  return 'todo';
}

function getTaskTrayStatusDot(status) {
  switch (status) {
    case 'needs_input':
      return '●';
    case 'watching':
      return '●';
    case 'waiting':
      return '●';
    case 'done':
      return '●';
    default:
      return '';
  }
}

function getTaskTrayStatusColor(status) {
  switch (status) {
    case 'needs_input':
      return '#e06a5a';
    case 'watching':
      return '#4a7dc9';
    case 'waiting':
      return '#d79a2a';
    case 'done':
      return '#2d9d78';
    default:
      return '';
  }
}

const COMPACT_TRAY_ATTENTION_COLORS = Object.freeze({
  needs_input: '#e06a5a',
  ready_to_review: '#2d9d78',
  deep: '#a855c9',
  working: '#4a7dc9',
  waiting: '#d79a2a',
  untracked: '',
});

const COMPACT_TRAY_PROVIDER_KINDS = new Set([
  'claude',
  'openai',
  'cursor',
  'gemini',
  'grok',
  'process',
]);

const COMPACT_TRAY_PROVIDER_LABELS = Object.freeze({
  claude: 'Claude',
  openai: 'Codex',
  cursor: 'Cursor',
  gemini: 'Gemini',
  grok: 'Grok',
  process: 'Terminal process',
  task: 'Task',
});

function getCompactTrayAttentionState(task) {
  if (!task || typeof task !== 'object') return 'untracked';
  if (task.watch_finished?.async_question === true && task.watch_finished.needs_input) return 'needs_input';
  if (taskLiveState(task)?.phase === 'unknown') return 'untracked';
  if (task.status === 'todo' && task.watch_finished?.needs_input) return 'needs_input';
  if (task.deep === true) return 'deep';
  if (task.status === 'todo' && task.watch_finished) return 'ready_to_review';
  if (task.status === 'waiting' && (task.watch_tracking || task.cursor_tracking)) return 'working';
  if (task.status === 'waiting' || taskOnHold(task)) return 'waiting';
  return 'untracked';
}

function getCompactTrayAttentionColor(attentionState) {
  return COMPACT_TRAY_ATTENTION_COLORS[attentionState] || '';
}

function getCompactTrayTaskLine(text) {
  const lines = String(text || '').split(/\r?\n/);
  const firstActive = lines.find((line) => {
    const trimmed = line.trim();
    return trimmed && !/^\[[xX]\](?:\s+|$)/.test(trimmed);
  });
  return firstActive ? firstActive.trim() : '';
}

function getCompactTrayTaskTitle(task, taskLine = getCompactTrayTaskLine(task?.text)) {
  if (!task || typeof task !== 'object') return taskLine || 'Untitled task';
  return (
    String(task.manual_title || '').trim() ||
    String(task.live_chat_title || '').trim() ||
    String(task.chat_title || '').trim() ||
    taskLine ||
    'Untitled task'
  );
}

function getCompactTrayProvider(task) {
  const rawKind = String(task?.provider_kind || '').trim();
  const kind = COMPACT_TRAY_PROVIDER_KINDS.has(rawKind) ? rawKind : 'task';
  const customLabel = String(task?.title_provider || '').trim();
  return {
    providerKind: kind,
    providerLabel: customLabel || COMPACT_TRAY_PROVIDER_LABELS[kind],
  };
}

function compactTrayOrder(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

const COMPACT_TRAY_BATCH_STATUS_LABELS = Object.freeze({
  needs_input: 'Needs input',
  done: 'Done',
  working: 'Working',
  open: 'Open',
  // The two DISPLAY-only states, which no `deriveBatchState()` status is ever spelled as:
  // `waiting` is the parent's own manually-set status, `monitor` is "nothing tracked underneath".
  waiting: 'Waiting',
  monitor: 'Monitoring',
});

/** Human label for a batch row's display state (a `deriveBatchState()` status, or one of the two
 * display-only states above). Anything unrecognised reads as an open batch. */
function getCompactTrayBatchStatusLabel(status) {
  return COMPACT_TRAY_BATCH_STATUS_LABELS[status] || COMPACT_TRAY_BATCH_STATUS_LABELS.open;
}

/** The rail colour an override borrows: the same one the equivalent single task would light up. */
const COMPACT_TRAY_BATCH_OVERRIDE_ATTENTION = Object.freeze({
  waiting: 'waiting',
  done: 'ready_to_review',
});

/**
 * How a batch row PRESENTS itself, which is a second thing from what its children add up to. This
 * is the board's pill precedence (public/app.js `buildBatchStatusPill`) restated for the tray, so
 * the two surfaces cannot disagree about what a batch is showing:
 *
 *  1. `override_status` — the user set the PARENT's own status (Waiting / Done) from the popup. It
 *     wins over everything the children say and carries NO count: the fraction would be describing
 *     children the label is no longer about.
 *  2. `all_passive` — nothing underneath is being tracked (every child is a manual wait, or was
 *     never started). Shows the neutral `monitor` state an untracked task shows, again with no
 *     count, because "0/0" is noise rather than progress.
 *  3. otherwise the derived status, with `counted_done`/`counted_total` riding along.
 *
 * The `counted_*` pair falls back to the original `done_count`/`child_count` so a payload from a
 * server that has not been restarted onto the new aggregate still renders something true-ish.
 *
 * @param {object} state a `deriveBatchState()` result (or the server's `batch_state`)
 */
function getCompactTrayBatchDisplay(state) {
  const aggregate = state && typeof state === 'object' ? state : {};
  const countedDone = Number.isFinite(aggregate.counted_done)
    ? aggregate.counted_done
    : Number.isFinite(aggregate.done_count)
      ? aggregate.done_count
      : 0;
  const countedTotal = Number.isFinite(aggregate.counted_total)
    ? aggregate.counted_total
    : Number.isFinite(aggregate.child_count)
      ? aggregate.child_count
      : 0;
  const overrideStatus =
    aggregate.override_status === 'waiting' || aggregate.override_status === 'done'
      ? aggregate.override_status
      : null;
  const allPassive =
    aggregate.all_passive === undefined ? countedTotal === 0 : aggregate.all_passive === true;
  const showCount = !overrideStatus && !allPassive;
  let displayState;
  if (overrideStatus) displayState = overrideStatus;
  else if (allPassive) displayState = 'monitor';
  else displayState = String(aggregate.status || 'open');
  return {
    displayState,
    overrideStatus,
    allPassive,
    countedDone,
    countedTotal,
    showCount,
    // Same fraction the board prints inside the pill; the tray keeps its own trailing word because
    // this one is read as a sentence beside the status ("Needs input · 1/2 done").
    countLabel: showCount ? `${countedDone}/${countedTotal} done` : '',
  };
}

/**
 * The batch row's rail state. The children's roll-up is the answer only while the children are
 * what the row is showing — an override speaks for the parent alone, and a passive batch is
 * untracked by definition, exactly as the board drops the header tint for both.
 */
function getCompactTrayBatchAttention(display, childRollup) {
  if (display.overrideStatus) return COMPACT_TRAY_BATCH_OVERRIDE_ATTENTION[display.overrideStatus];
  if (display.allPassive) return 'untracked';
  return childRollup;
}

/**
 * Roll-up precedence, which is deliberately NOT the row sort order above.
 *
 * `ready_to_review` (the green rail) is ranked LAST here, because green on a batch means "this
 * batch is finished" — and one finished child does not finish the batch. Ranked with the sort
 * order, a single green child outranked its still-working siblings and painted the parent green
 * while the label beside it still read "Working · 1/3 done". Landing it last makes green reachable
 * only when no child is in any other state, i.e. when every child that HAS a state is green —
 * the same rule `deriveBatchState()` (lib/batch_tasks.js) uses to print "Done".
 *
 * `untracked` is absent on purpose: a child with no state set is skipped rather than ranked, so a
 * batch of two greens and three untouched rows still rolls up green.
 */
const COMPACT_TRAY_ROLLUP_RANK = Object.freeze({
  needs_input: 0,
  working: 1,
  waiting: 2,
  ready_to_review: 3,
  deep: 4,
});

/**
 * The batch row's rail colour: the most-attention-worthy state among its children, ranked by
 * COMPACT_TRAY_ROLLUP_RANK. An empty batch — or one whose children have no state at all — rolls
 * up to 'untracked'.
 * @param {Array<{ attentionState: string }>} childEntries
 */
function getCompactTrayBatchRollup(childEntries) {
  let rollup = 'untracked';
  let bestRank = Infinity;
  for (const entry of Array.isArray(childEntries) ? childEntries : []) {
    const rank = COMPACT_TRAY_ROLLUP_RANK[entry?.attentionState];
    if (Number.isFinite(rank) && rank < bestRank) {
      bestRank = rank;
      rollup = entry.attentionState;
    }
  }
  return rollup;
}

/**
 * The row's hover card: the todo lines still open (checked-off lines dropped, note/prompt bodies shown as a marker as the
 * board's previews do) and the Auto context summary. withCompactTrayFeedMetadata adds the chat's usage rows (ctx, 5h,
 * weekly) from the live feed; the renderer adds the background work it confirms running at hover time.
 */
function getCompactTrayHover(task) {
  const todo = String(task.text || '')
    .replace(/#(NOTE|PROMPT)(?:\{\{[\s\S]*?\}\})?/g, (_full, kw) => (kw === 'PROMPT' ? '[Prompt]' : '[Note]'))
    .split('\n')
    .filter((line) => line.trim() && !/^\s*\[(x|X)\]/.test(line));
  return {
    todo,
    autoContext: (!task.auto_context_off && String(task.auto_context?.text || '').trim()) || '',
    usage: [],
  };
}

/** The per-task row shape the tray renderer consumes. Batch rows carry `kind: 'batch'`; task rows carry no `kind`. */
function buildCompactTrayTaskEntry(task, options = {}) {
  const rawTaskLine = getCompactTrayTaskLine(task.text);
  const hasExplicitTitle = !!(
    String(task.manual_title || '').trim() ||
    String(task.live_chat_title || '').trim() ||
    String(task.chat_title || '').trim()
  );
  const title = getCompactTrayTaskTitle(task, rawTaskLine);
  const { providerKind, providerLabel } = getCompactTrayProvider(task);
  return {
    id: task.id,
    title,
    taskLine: hasExplicitTitle ? rawTaskLine : '',
    providerKind,
    providerLabel,
    attentionState: getCompactTrayAttentionState(task),
    location: String(task.manual_location || '').trim(),
    hover: getCompactTrayHover(task),
  };
}

/**
 * A batch parent row plus its children, for the tray's disclosure dropdown.
 * `batch_state` is derived on read by the server (`projectWithBatchState`, server.js:2648);
 * it is recomputed here when absent so the model never depends on that one call site.
 *
 * The entry is ADDITIVE over the shape the renderer already consumed: every original key keeps its
 * name and meaning (`batchState` is still the model's word, never the display's), and the display
 * precedence arrives beside them as `displayState` / `overrideStatus` / `allPassive` / `showCount`
 * plus the `counted*` pair. Only `statusLabel`, `countLabel` and `attentionState` changed VALUE,
 * because those three are the row's display and the display is what this lane is fixing.
 *
 * @param {object} project
 * @param {object} batch
 * @returns {object}
 */
function buildCompactTrayBatchEntry(project, batch, options = {}) {
  const children = batchChildren(project, batch).filter((child) => child && !isBacklogTask(child));
  const tasks = children
    .filter((child) => typeof child.id === 'string' && child.id)
    .map((child) => buildCompactTrayTaskEntry(child, options));
  const state =
    batch.batch_state && typeof batch.batch_state === 'object'
      ? batch.batch_state
      : // The PARENT rides along with its children: `override_status` is the parent's OWN status,
        // so the aggregate cannot be recomputed from the children alone. Calling this with one
        // argument silently dropped every manual Waiting/Done a batch carried.
        deriveBatchState(children, batch);
  const childCount = Number.isFinite(state.child_count) ? state.child_count : children.length;
  const doneCount = Number.isFinite(state.done_count) ? state.done_count : 0;
  const batchState = String(state.status || 'open');
  const display = getCompactTrayBatchDisplay(state);
  const childRollup = getCompactTrayBatchRollup(tasks);
  return {
    kind: 'batch',
    id: batch.id,
    title: getCompactTrayTaskTitle(batch, getCompactTrayTaskLine(batch.text)),
    attentionState: getCompactTrayBatchAttention(display, childRollup),
    // The unfiltered roll-up of the children, kept beside the display state so nothing that wants
    // "what are the children actually doing" has to re-walk them.
    childRollup,
    batchState,
    displayState: display.displayState,
    overrideStatus: display.overrideStatus,
    allPassive: display.allPassive,
    statusLabel: getCompactTrayBatchStatusLabel(display.displayState),
    showCount: display.showCount,
    countLabel: display.countLabel,
    countedDone: display.countedDone,
    countedTotal: display.countedTotal,
    childCount,
    doneCount,
    needsInputCount: Number.isFinite(state.needs_input_count) ? state.needs_input_count : 0,
    workingCount: Number.isFinite(state.working_count) ? state.working_count : 0,
    tasks,
  };
}

const isUnobserved = (task) => taskLiveState(task)?.phase === 'unknown';
const withRunning = (task, entry, options) => ({ ...task,
  background_running: options.backgroundTasks?.(task)?.length ?? entry?.backgroundCount ?? task.background_running ?? 0,
});

function buildCompactTrayModel(projects, options = {}) {
  const visibleProjects = getMenuBarProjects(projects)
    .map((project, projectIndex) => ({ project, projectIndex }))
    .sort((a, b) => {
      return (
        compactTrayOrder(a.project?.order, a.projectIndex) -
        compactTrayOrder(b.project?.order, b.projectIndex)
      );
    });

  const modelProjects = [];
  for (const { project } of visibleProjects) {
    if (!project || typeof project.id !== 'string' || !project.id) continue;
    const batchParentIds = new Set(
      (Array.isArray(project.tasks) ? project.tasks : [])
        .filter((task) => isBatchTask(task) && typeof task.id === 'string' && task.id)
        .map((task) => task.id)
    );

    const rows = [];
    getVisibleTasks(project).forEach((task, taskIndex) => {
      if (!task || typeof task.id !== 'string' || !task.id) return;
      // A batched child is shown inside its parent's dropdown, never as a sibling row.
      if (task.batch_parent_id && batchParentIds.has(task.batch_parent_id)) return;
      if (isBatchTask(task)) {
        // A batch disappears from the tray on the same rule a task does: nothing left open.
        // Its dropdown still lists every child, done ones included, so the counts read true.
        // Note this asks the CHILDREN, not the parent's own status: a batch the user marked Done
        // while agents are still running under it stays in the tray (reading "Done"), because its
        // children are only reachable through that row and one of them may be asking for input.
        const openChildren = batchChildren(project, task).filter(
          (child) => child && !isBacklogTask(child) &&
            (child.status !== 'done' || child.watch_finished?.async_question === true)
        );
        if (openChildren.length === 0) return;
        const entry = buildCompactTrayBatchEntry(project, task, options);
        const childById = new Map(entry.tasks.map((child) => [child.id, child]));
        const children = batchChildren(project, task).map((child) => withRunning(child, childById.get(child.id), options));
        const group = batchAutoSortGroup({ ...task, batch_state: task.batch_state || deriveBatchState(children, task) }, children, isUnobserved);
        rows.push({ entry, group, taskIndex, order: task.order });
        return;
      }
      if (task.status === 'done' && task.watch_finished?.async_question !== true) return;
      const entry = buildCompactTrayTaskEntry(task, options);
      rows.push({ entry, group: taskAutoSortGroup(withRunning(task, entry, options), isUnobserved), taskIndex, order: task.order });
    });

    // The board's Auto sort order (public/task_interactions.js), stored order within a group.
    rows.sort((a, b) => compactTrayOrder(a.order, a.taskIndex) - compactTrayOrder(b.order, b.taskIndex));
    const sortedRows = autoSortRows(rows, (row) => row.group);

    if (sortedRows.length === 0) continue;
    modelProjects.push({
      id: project.id,
      name: String(project.name || '').trim() || 'Untitled project',
      tasks: sortedRows.map(({ entry }) => entry),
    });
  }

  return { projects: modelProjects };
}

function unavailableCompactTrayFeed(feed) {
  return {now:feed?.now,tasks:(feed?.tasks || []).map(row=>({task_id:row.task_id,session_key:row.session_key,
    watch_binding_sha256:row.watch_binding_sha256,watch_linked_at:row.watch_linked_at,watch_execution_mode:row.watch_execution_mode,
    lifecycle:{...(row.lifecycle?.background_source_status ? {background_source_status:'unavailable'} : {}),background_tasks:(row.lifecycle?.background_tasks || []).map(task=>({...task,
      confirmed_running:false,observation_state:'last_observed',source_status:'unavailable'}))}}))};
}

/** Attach metadata only when the served parent has the state snapshot's exact watch binding. */
function withCompactTrayFeedMetadata(model, projects, feeds) {
  const tasks=new Map((projects || []).flatMap(project=>(project.tasks || []).map(task=>[project.id+'\0'+task.id,task])));
  function attach(projectId, entry) {
    if(entry.kind === 'batch'){for(const child of entry.tasks || [])attach(projectId,child);return;}
    const task=tasks.get(projectId+'\0'+entry.id), watch=task && (task.watch_tracking || task.cursor_tracking || task.paused_watch_tracking || task.completed_watch_tracking);
    const feed=feeds instanceof Map ? feeds.get(projectId) : null;
    const row=feed && Array.isArray(feed.tasks) && feed.tasks.find(row=>row.task_id === entry.id);
    if(!watch || !row || row.session_key !== (watch.session_id || watch.conversation_id || '')
      || row.watch_binding_sha256 !== createHash('sha256').update(bindingKeyForWatch(watch)).digest('hex')
      || row.watch_linked_at !== (watch.linked_at || null)
      || row.watch_execution_mode !== (watch.execution_mode || ''))return;
    const host=watch.host || watch.remote_host || '';
    entry.backgroundTasks=(Array.isArray(row.lifecycle?.background_tasks) ? row.lifecycle.background_tasks : []).filter(t=>t && t.session_id === row.session_key && t.source_host === host).slice(0,128).map(t=>({...t}));
    if(['pending','available','unavailable'].includes(row.lifecycle?.background_source_status))entry.backgroundSourceStatus=row.lifecycle.background_source_status;
    if(Array.isArray(row.agents))entry.activeChildren=row.agents.filter(child=>child.state === 'working' || child.state === 'blocked').length;
    // Local native sign-in metadata never acquires an SSH or browser execution-account claim.
    const local=watch.kind === 'ide_agent' && ['claude','claude_cowork'].includes(watch.provider)
      && (!watch.source || watch.source === 'local') && !host && watch.execution_mode !== 'cloud';
    if(local && row.lifecycle?.usage?.extra_usage)entry.extraUsage={...row.lifecycle.usage.extra_usage};
    // The hover card's usage rows: the same served usage the board's drop-down and logo hover read.
    if(entry.hover)entry.hover.usage=compactUsageRows(row.lifecycle?.usage,Date.now());
  }
  for(const project of model.projects || [])for(const entry of project.tasks || [])attach(project.id,entry);
  return model;
}

// The live-feed fields the menu bar reads, from one project's served feed (GET /api/projects/:id/live-feed).
function compactTrayFeedMetadata(payload) {
  return {now:payload?.now,tasks:(payload?.tasks || []).map(row=>({task_id:row.task_id,session_key:row.session_key,
    watch_binding_sha256:row.watch_binding_sha256,watch_linked_at:row.watch_linked_at,watch_execution_mode:row.watch_execution_mode,
    lifecycle:{background_tasks:row.lifecycle?.background_tasks || [],background_source_status:row.lifecycle?.background_source_status,usage:row.lifecycle?.usage},
    agents:(row.agents || []).map(child=>({state:child.state}))}))};
}

/**
 * The menu bar's model with each project's live-feed metadata attached (background work, active sub-agents, extra usage,
 * the hover's usage rows). `fetchFeed(projectId, taskIds)` resolves to the project's served live feed; a project whose
 * fetch fails keeps its last feed in `cache`, marked unavailable. Shared by the Electron menu bar (electron/main.cjs) and
 * any other host that serves the same panel.
 */
async function buildCompactTrayModelWithFeeds(projects, fetchFeed, cache = new Map()) {
  const model=buildCompactTrayModel(projects),feeds=new Map();
  const projectIds=new Set(model.projects.map(project=>project.id));
  for(const id of cache.keys())if(!projectIds.has(id))cache.delete(id);
  await Promise.allSettled(model.projects.map(async project=>{
    const ids=project.tasks.flatMap(entry=>entry.kind === 'batch' ? (entry.tasks || []).map(task=>task.id) : [entry.id]);
    try {
      const metadata=compactTrayFeedMetadata(await fetchFeed(project.id,ids));
      cache.set(project.id,metadata);feeds.set(project.id,metadata);
    } catch {
      const retained=cache.get(project.id);
      if(retained)feeds.set(project.id,unavailableCompactTrayFeed(retained));
    }
  }));
  return withCompactTrayFeedMetadata(model,projects,feeds);
}

function withStatusDot(label, status, opts = {}) {
  if (!opts.statusDots) return label;
  const dot = getTaskTrayStatusDot(status);
  return dot ? `${dot} ${label}` : label;
}

function isBacklogProject(project) {
  return !!project?.is_backlog;
}

function getVisibleTasks(project) {
  return (Array.isArray(project?.tasks) ? project.tasks : []).filter((t) => !isBacklogTask(t));
}

function getOpenVisibleTasks(project) {
  return getVisibleTasks(project).filter((t) => t && t.status !== 'done');
}

function getMenuBarProjects(projects) {
  if (!Array.isArray(projects)) return [];
  return projects.filter((project) => !isBacklogProject(project));
}

function truncate(s, maxLen) {
  const str = String(s || '');
  if (str.length <= maxLen) return str;
  if (maxLen <= 1) return '…';
  return `${str.slice(0, maxLen - 1)}…`;
}

/**
 * @param {{ name?: string, tasks?: object[] }} project
 * @param {{ maxTaskLen?: number }} [opts]
 */
function formatProjectTrayLabel(project, opts = {}) {
  const maxTaskLen = opts.maxTaskLen ?? 70;
  const name = (project && project.name) || 'Untitled';
  const task = selectLatestTask(project);
  if (!task) return `${name} - (no tasks)`;
  const status = getTaskTrayStatus(task);
  const taskPart = truncate(task.text, maxTaskLen);
  return withStatusDot(`${name} - ${taskPart}`, status, opts);
}

function formatTaskTrayLabel(project, task, opts = {}) {
  const maxTaskLen = opts.maxTaskLen ?? 70;
  const name = (project && project.name) || 'Untitled';
  const status = getTaskTrayStatus(task);
  const taskPart = truncate(task?.text, maxTaskLen);
  return withStatusDot(`${name} - ${taskPart}`, status, opts);
}

/**
 * One item per open task. If none are open, falls back to latest task or no tasks.
 * @param {{ name?: string, tasks?: object[] }} project
 * @param {{ maxTaskLen?: number }} [opts]
 * @returns {Array<{ label: string, status: string, task: object|null }>}
 */
function getProjectTrayItems(project, opts = {}) {
  const openTasks = getOpenVisibleTasks(project);
  if (openTasks.length === 0) {
    const task = selectLatestTask(project);
    return [{ label: formatProjectTrayLabel(project, opts), status: getTaskTrayStatus(task), task }];
  }
  return openTasks.map((task) => ({
    label: formatTaskTrayLabel(project, task, opts),
    status: getTaskTrayStatus(task),
    task,
  }));
}

/**
 * One label per open (non-done) task. If none are open, falls back to latest task or no tasks.
 * @param {{ name?: string, tasks?: object[] }} project
 * @param {{ maxTaskLen?: number }} [opts]
 * @returns {string[]}
 */
function formatProjectTrayLabels(project, opts = {}) {
  return getProjectTrayItems(project, opts).map((item) => item.label);
}

module.exports = {
  selectLatestTask,
  isPlainWaiting,
  isWatching,
  getTaskTrayStatus,
  getTaskTrayStatusDot,
  getTaskTrayStatusColor,
  getCompactTrayAttentionState,
  getCompactTrayAttentionColor,
  getCompactTrayTaskLine,
  getCompactTrayTaskTitle,
  getCompactTrayProvider,
  getCompactTrayBatchRollup,
  getCompactTrayBatchStatusLabel,
  getCompactTrayBatchDisplay,
  getCompactTrayBatchAttention,
  buildCompactTrayModel,
  withCompactTrayFeedMetadata,
  unavailableCompactTrayFeed,
  compactTrayFeedMetadata,
  buildCompactTrayModelWithFeeds,
  isBacklogProject,
  getVisibleTasks,
  getOpenVisibleTasks,
  getMenuBarProjects,
  getProjectTrayItems,
  formatProjectTrayLabel,
  formatProjectTrayLabels,
  parseCreatedMs,
};
