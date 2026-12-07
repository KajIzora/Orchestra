'use strict';

const { buildAutoContextDigest } = require('./auto_context_digest');
const { liveFeedWatchBinding } = require('./live_feed_service');
const { runSummary, AGY_TOOL_PERMISSION } = require('./auto_context_backends');
const { enqueueSummaryJob, bindingKey, bindingHash, sameWatchBinding, generationSourceConsent, previousGeneratedSummary } = require('./auto_context');
const { buildProcessTodoDigest, validateTodo } = require('./auto_todo_digest');

// The automatic first TODO waits briefly for the feed to fill after a link, then polls for the
// first usable evidence (a linked agent often has no prompt yet). A result whose evidence changed
// during its call is discarded and retried. After the window it gives up.
// Timers live in memory only: a restart does not resume a pending first TODO. Its task keeps
// first_status 'pending' on disk, which recoverInterruptedFirstTodos turns into 'interrupted'.
const FIRST_TODO_DELAY_MS = 5000;
const FIRST_TODO_POLL_MS = 10000;
const FIRST_TODO_WINDOW_MS = 5 * 60 * 1000;

const MESSAGES = {
  unavailable: 'Choose an Auto Context tool in Settings to use Auto TODO.',
  unlinked: 'Link an agent or process to this task first.',
  'no-evidence': 'No agent or process activity is visible yet, so the text was left unchanged.',
  'watch-changed': "The task's watch changed before Auto TODO finished, so the text was left unchanged.",
  // The evidence (or the chosen tool) moved during the one call a manual request makes: almost always the agent wrote
  // more, or answered a prompt and went on.
  superseded: 'The agent kept working while Auto TODO was running, so the text was left unchanged. Try again when it stops.',
  'task-missing': 'The task changed before Auto TODO finished, so the text was left unchanged.',
  busy: 'Auto TODO is already running for this task.',
  timeout: 'Auto TODO timed out, so the text was left unchanged.',
  setup_error: 'The selected tool could not start. Check its installation and login.',
  parse_error: 'The tool did not return a usable TODO, so the text was left unchanged.',
  failed: 'Auto TODO failed, so the text was left unchanged.',
};

function watchFor(task) {
  return liveFeedWatchBinding(task) || task?.completed_watch_tracking || null;
}

// The instant of the link a watch belongs to. linked_at is the watch's current scope: a gate resume or a Done -> Working
// re-arm moves it (lib/watch_tracker.js resumeWatchTracking), and Auto Context keys on that move (lib/auto_context.js
// bindingKey). Before linked_at first moves, the re-arm keeps the link's own instant once: a grok, AGY or ordinary browser
// chat watch for its owner (grok_first_linked_at, agy_first_linked_at, first_linked_at; each owner's epoch reader below),
// every other watch in watch_first_linked_at (lib/watch_link_epoch.js; Megalist O47: Claude Code and Desktop, Codex CLI
// and Desktop, browser Cowork, a process). So a re-arm of the same link keeps this epoch while a relink (the watch-link
// endpoint builds a fresh watch, which carries none) starts a new one. A watch no re-arm has moved: linked_at.
function watchLinkEpoch(wt) {
  if (!wt) return undefined;
  let epoch = wt.linked_at;
  if (wt.kind === 'ide_agent' && wt.provider === 'grok') epoch = require('./grok_session_tracker').grokWatchWorkSince(wt);
  else if (wt.kind === 'ide_agent' && ['gemini', 'gemini_cli'].includes(wt.provider)) epoch = require('./agy_background_tasks').agyWatchLinkEpoch(wt);
  else if (wt.kind === 'browser_chat') epoch = require('./browser_chat_link').browserChatLinkEpoch(wt);
  // No owner's own first link (every other watch, and a browser Cowork watch, whose re-arm keeps no first_linked_at).
  if (!epoch || epoch === wt.linked_at) epoch = require('./watch_link_epoch').watchFirstLinkEpoch(wt);
  return epoch || wt.linked_at;
}
// Auto TODO's ownership key: lib/auto_context.js bindingKey with the link's epoch in place of linked_at, so a gate
// answered (or a follow-up turn) while a request runs is the same watch, and a relink is not (live capture 2026-12-04,
// grok e3-generated: a permission answered while the first TODO waited to retry moved linked_at and the first TODO
// ended 'watch-changed'; the same sequence on every other agent, Megalist O47). Every other field (kind, provider,
// source, host, session, conversation, thread, path, run, pid) stays exact. Equal to bindingKey for a watch no re-arm
// has kept a first link for. The apply step's binding hash (targetBindingHash) keeps bindingKey: it is checked at once
// after the phrase is served.
function linkBindingKey(wt) {
  if (!wt) return '';
  const key = JSON.parse(bindingKey(wt));
  key[10] = watchLinkEpoch(wt);
  return JSON.stringify(key);
}

// The earliest human message names the whole assignment; the Auto Context digest carries only
// the latest one. History previews can be shortened; they are still the user's own words.
function firstHumanPrompt(feed) {
  if([...(feed?.events||[])].reverse().find(e=>e.kind==='prompt'&&!e.agent_id)?.prompt_origin==='native_autonomous')return '';
  const first = (feed?.history_events || []).find((event) => event && !event.agent_id
    && event.kind === 'prompt' && (!event.prompt_origin || event.prompt_origin === 'human')
    && String(event.text || '').trim());
  if (!first || first.turn_id === feed.turn_id) return '';
  return String(first.text).trim().slice(0, 1500);
}

function createAutoTodo({ getTask, projectForTask, buildTaskFeed, ring, save,
  getBackend = () => null, runBackend = runSummary, onCall = () => {},
  setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now, getSourceConsent } = {}) {
  const keys = new WeakMap();
  const manualRunning = new Set();
  const firsts = new Map();
  const persisted = () => { if (typeof save === 'function') save(); };
  const fail = (status) => ({ ok: false, status, error: MESSAGES[status] || MESSAGES.failed });
  const keyFor = (task) => {
    if (!keys.has(task)) keys.set(task, { autoTodoFor: task?.id });
    return keys.get(task);
  };
  const ownershipProblem = (task, project, binding) => {
    if ((typeof getTask === 'function' && getTask(task) !== task) || projectForTask(task) !== project) return 'task-missing';
    // A transcript path the tracker filled in after the link is the same watch (lib/auto_context.js sameWatchBinding), and
    // so is a re-arm of the same link (a gate answered, a follow-up turn) where the watch keeps its link's own instant
    // (linkBindingKey); a relink, another session or a replaced path is not.
    return sameWatchBinding(binding, linkBindingKey(watchFor(task))) ? '' : 'watch-changed';
  };
  const targetBindingHash = task => {
    const watch = watchFor(task), consent = generationSourceConsent(task, watch, ring, getSourceConsent, true), backend = getBackend();
    return consent && backend?.tool && backend?.model ? bindingHash(JSON.stringify([bindingKey(watch),consent,backend.tool,backend.model])) : '';
  };
  const evidenceFor = (task, project) => {
    const wt = watchFor(task);
    if (!wt) return null;
    // An acknowledged finish keeps only its retained binding. Read it as finished, like Auto
    // Context's finish marker, without changing the task itself.
    const view = liveFeedWatchBinding(task) ? task : { ...task, watch_finished: { at: '' } };
    generationSourceConsent(task, wt, ring, getSourceConsent, true);
    let feed = null;
    try { feed = typeof buildTaskFeed === 'function' ? buildTaskFeed(view, {}, now(), true) : null; }
    catch { feed = null; }
    const sourceConsent = generationSourceConsent(task, wt, ring, getSourceConsent, true);
    if (!sourceConsent) return null;
    if (wt.kind === 'process') {
      const finished = !task.watch_tracking || !!task.watch_finished;
      return { ...buildProcessTodoDigest({ task, project, watch: wt, feed, finished }),
        promptMode: 'terminal', sourceConsent };
    }
    const autonomous=[...(feed?.events||[])].reverse().find(e=>e.kind==='prompt'&&!e.agent_id)?.prompt_origin==='native_autonomous';
    const previous = autonomous?'':String(previousGeneratedSummary(task,wt,sourceConsent));
    const digest = buildAutoContextDigest({ task: view, project, feed,
      promptEvidence: ring?.promptForAutoContext ? ring.promptForAutoContext(task.id, feed?.turn_id) : undefined,
      fullPrompt: ring?.latestFullPrompt?.(task.id) || '',
      previous, nowMs: now() });
    // Hub generation requires its currently admitted retained body, not a
    // previous summary or an unrelated ring/archive prompt on its own.
    if (digest.mode === 'retained' && !digest.hasText) return null;
    const first = digest.mode === 'retained' ? '' : firstHumanPrompt(feed);
    return { text: first ? `SESSION'S FIRST MESSAGE: ${first}\n${digest.text}` : digest.text,
      hasText: digest.hasText || !!first || !!previous.trim(), mode: digest.mode,
      sourceConsent,
      promptMode: digest.mode === 'terminal' ? 'finished' : digest.mode };
  };
  const evidenceKey = evidence => evidence?.hasText ? bindingHash(JSON.stringify([
    evidence.text, evidence.mode, evidence.promptMode, evidence.sourceConsent])) : '';
  const evidenceCurrent = (task, project, evidence) => {
    const current = evidenceFor(task, project);
    return !!current && evidenceKey(current) === evidenceKey(evidence);
  };
  // One queued call per request, recorded once in the ledger under its own trigger.
  const runJob = ({ task, project, evidence, backend, trigger, priority, isSuperseded }) => new Promise((resolve) => {
    let recorded = false;
    const metadata = (record) => ({ project_id: project?.id, task_id: task?.id,
      task_label: String(task?.manual_title || task?.text || task?.chat_title || task?.title || '').slice(0, 100),
      task_platform: task?.provider_kind || task?.surface_kind || '', trigger, mode: evidence.mode,
      digest_chars: evidence.text.length, output_chars: record?.output_chars ?? null,
      started_at: record?.started_at, finished_at: record?.finished_at });
    const recordOnce = (record) => {
      if (recorded) return;
      recorded = true;
      try { onCall(record, metadata(record)); } catch { /* recorder is optional */ }
    };
    const failed = { tool: backend.tool, model: backend.model, status: 'error', duration_ms: 0, usage: null, cost_usd: null };
    enqueueSummaryJob({
      task: keyFor(task), tool: backend.tool, priority: () => priority,
      fail: () => { recordOnce(failed); resolve({ ok: false, status: 'failed' }); },
      start: async () => {
        // Nothing was sent, so there is no call to record.
        const stale = () => isSuperseded() || !evidenceCurrent(task, project, evidence)
          || getBackend()?.tool !== backend.tool || getBackend()?.model !== backend.model;
        if (stale()) { resolve({ ok: false, status: 'superseded' }); return; }
        let result;
        try {
          result = await runBackend({ ...backend, digest: evidence.text, mode: evidence.promptMode,
            contract: 'todo', isSuperseded: stale, onCall: recordOnce });
        } catch { result = null; }
        if (!recorded) recordOnce(result?.record || { ...failed, status: result?.ok ? 'success' : 'error',
          usage: result?.usage || null });
        if (stale()) { resolve({ ok: false, status: 'superseded' }); return; }
        // A replaced runner is held to the same one-line contract as the built-in parsers.
        const phrase = result?.ok ? validateTodo(result.text) : '';
        if (phrase) resolve({ ok: true, phrase });
        else resolve({ ok: false, status: result?.ok ? 'parse_error'
          : ['timeout', 'setup_error', 'parse_error'].includes(result?.status) ? result.status : 'failed',
          // agy's toolPermission refusal keeps its own message (W100); every other failure keeps the fixed text.
          ...(!result?.ok && result?.status === 'parse_error' && result?.reason === AGY_TOOL_PERMISSION
            && typeof result.error === 'string' ? { reason: AGY_TOOL_PERMISSION, error: result.error } : {}) });
      },
    });
  });

  // Right-click Auto TODO. The caller owns the target line; this returns only the phrase, after
  // proving the task and its watch are the ones the request was made for.
  async function manual(task) {
    const project = projectForTask(task);
    if (!project) return fail('task-missing');
    const backend = getBackend();
    if (!backend?.tool || !backend?.model) return fail('unavailable');
    const binding = linkBindingKey(watchFor(task));
    if (!binding) return fail('unlinked');
    if (manualRunning.has(task)) return fail('busy');
    const evidence = evidenceFor(task, project);
    if (!evidence?.hasText) return fail('no-evidence');
    manualRunning.add(task);
    try {
      const result = await runJob({ task, project, evidence, backend, trigger: 'auto_todo_manual',
        priority: 2, isSuperseded: () => !!ownershipProblem(task, project, binding) });
      const problem = ownershipProblem(task, project, binding);
      if (problem) return fail(problem);
      if (!evidenceCurrent(task,project,evidence) || getBackend()?.tool !== backend.tool || getBackend()?.model !== backend.model) return fail('superseded');
      if (!result.ok) return result.reason === AGY_TOOL_PERMISSION
        ? { ...fail(result.status), reason: result.reason, error: `${result.error} The text was left unchanged.` }
        : fail(result.status);
      return { ok: true, phrase: result.phrase, binding_hash: targetBindingHash(task) };
    } finally {
      manualRunning.delete(task);
    }
  }

  const firstProblem = (entry) => {
    const problem = ownershipProblem(entry.task, entry.project, entry.binding);
    if (problem) return problem;
    if (entry.project.auto_todo === false) return 'off';
    if (!getBackend()) return 'unavailable';
    return String(entry.task.text || '').trim() ? 'user-text' : '';
  };
  const recordFirst = (task, status) => {
    task.auto_todo = { first_status: status, first_at: new Date(now()).toISOString() };
    persisted();
  };
  const settleFirst = (entry, status) => {
    if (firsts.get(entry.task) !== entry) return;
    firsts.delete(entry.task);
    if (entry.timer) clearTimer(entry.timer);
    entry.timer = null;
    if (status === 'task-missing') return;
    recordFirst(entry.task, status);
  };
  // Every timer path settles a thrown attempt as failed; nothing escapes to the process.
  const scheduleFirst = (entry, ms) => {
    entry.timer = setTimer(() => { attemptFirst(entry).catch(() => settleFirst(entry, 'failed')); }, ms);
  };
  // Polls again while the window lasts; after it, the first TODO settles with the given status.
  const pollFirst = (entry, status) => {
    const remaining = entry.deadline - now();
    if (remaining <= 0) { settleFirst(entry, status); return; }
    scheduleFirst(entry, Math.min(FIRST_TODO_POLL_MS, remaining));
  };
  async function attemptFirst(entry) {
    entry.timer = null;
    if (firsts.get(entry.task) !== entry) return;
    const problem = firstProblem(entry);
    if (problem) { settleFirst(entry, problem); return; }
    const evidence = evidenceFor(entry.task, entry.project);
    // After a superseded result, the next call waits for a read that matches the one before it.
    const retrying = entry.retryKey !== null;
    if (!evidence?.hasText || (retrying && evidenceKey(evidence) !== entry.retryKey)) {
      if (retrying) entry.retryKey = evidenceKey(evidence);
      pollFirst(entry, retrying ? 'superseded' : 'no-evidence');
      return;
    }
    const current = () => firsts.get(entry.task) === entry && !firstProblem(entry);
    const backend = getBackend();
    const result = await runJob({ task: entry.task, project: entry.project, evidence, backend,
      trigger: 'auto_todo_first', priority: 1, isSuperseded: () => !current() });
    if (firsts.get(entry.task) !== entry) return;
    const late = firstProblem(entry);
    if (late) { settleFirst(entry, late); return; }
    // A result whose evidence or tool changed during its call is discarded, never applied. On a
    // streaming turn the evidence grows during every call, so retrying at once would pay for calls
    // that are discarded in turn. The retry waits instead until two reads a poll apart agree (the
    // turn paused or finished), when a few-second call can return before the evidence moves again.
    // Each retry is its own recorded call; once the window has passed the status is 'superseded'.
    const fresh = evidenceKey(evidenceFor(entry.task, entry.project));
    if (result.status === 'superseded' || fresh !== evidenceKey(evidence)
      || getBackend()?.tool !== backend.tool || getBackend()?.model !== backend.model) {
      entry.retryKey = fresh;
      pollFirst(entry, 'superseded');
      return;
    }
    if (!result.ok) { settleFirst(entry, result.status); return; }
    entry.task.text = `[ ] ${result.phrase}`;
    settleFirst(entry, 'applied');
  }
  // A newer link replaces a pending first TODO; its status says so until that link records its own.
  const cancelFirst = (task) => {
    const entry = firsts.get(task);
    if (!entry) return;
    firsts.delete(task);
    if (entry.timer) clearTimer(entry.timer);
    if (projectForTask(task)) recordFirst(task, 'replaced');
  };
  // Called once for each user watch link. Only an empty text box on a project with Auto TODO on,
  // with a chosen tool, gets a first TODO; a later link replaces any pending one.
  function onLinked(task) {
    cancelFirst(task);
    const project = projectForTask(task);
    if (!project) return { skipped: 'task-missing' };
    if (project.auto_todo === false) return { skipped: 'off' };
    if (!getBackend()) return { skipped: 'unavailable' };
    if (String(task.text || '').trim()) return { skipped: 'user-text' };
    const binding = linkBindingKey(watchFor(task));
    if (!binding) return { skipped: 'unlinked' };
    // retryKey: the key of the last evidence read since a superseded result, or null before one.
    const entry = { task, project, binding, deadline: now() + FIRST_TODO_WINDOW_MS, timer: null, retryKey: null };
    firsts.set(task, entry);
    recordFirst(task, 'pending');
    scheduleFirst(entry, FIRST_TODO_DELAY_MS);
    return { scheduled: true };
  }

  return {
    manual, onLinked, cancel: cancelFirst,
    bindingHashFor: targetBindingHash,
    pendingFirstCount: () => firsts.size,
  };
}

// Called once at startup: a first TODO still marked pending belonged to a previous process and
// can no longer complete. Returns true when a task was changed (the caller saves).
function recoverInterruptedFirstTodos(projects) {
  let changed = false;
  for (const project of projects || []) for (const task of project.tasks || []) {
    if (task.auto_todo?.first_status === 'pending') {
      task.auto_todo = { ...task.auto_todo, first_status: 'interrupted' };
      changed = true;
    }
  }
  return changed;
}

module.exports = { createAutoTodo, recoverInterruptedFirstTodos, linkBindingKey, MESSAGES,
  FIRST_TODO_DELAY_MS, FIRST_TODO_POLL_MS, FIRST_TODO_WINDOW_MS };
