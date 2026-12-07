'use strict';

// This is a READ projection, not a watch-state transition. An async question
// can remain answerable while Codex executes more tools, so its attention pill
// must not detach/pause the real watcher or overwrite a real blocking gate.
const { extractCodexSessionKey, parseCodexRolloutName } = require('./codex_tracker');
const { isCodexAsyncBinding, isRemoteCodexAsyncBinding } = require('./codex_async_questions');
const path = require('node:path');

function codexAsyncBinding(task) {
  const watch = task.watch_tracking || task.cursor_tracking ||
    task.paused_watch_tracking || task.completed_watch_tracking;
  // The attention service's own binding rule (Codex CLI/Desktop/plugin, local or SSH, and a local
  // ChatGPT Work binding, which has no surface name), so the board can never show a question for a
  // binding the service would not read. Which FILE counts (a Work one only by Work's originator) is
  // the service's check; `pending` below only ever holds what it accepted.
  if (!isCodexAsyncBinding(watch)) return null;
  // The shared rollout-name reader resolves a resumed segment basename
  // rollout-<time>-<thread UUID>_<segment UUID> to its THREAD UUID (what native
  // metadata, hooks and pending questions carry), never the trailing segment UUID.
  const sessionId = extractCodexSessionKey(watch.session_id || watch.thread_id);
  const threadId = extractCodexSessionKey(watch.thread_id);
  const named = typeof watch.session_id === 'string' ? parseCodexRolloutName(watch.session_id) : null;
  // Discovery binds that resumed basename: accept it only as the exact bound file's own name.
  // The service separately validates native transcript identity.
  if (named && named.segment_id && (typeof watch.transcript_path !== 'string' ||
      !path.isAbsolute(watch.transcript_path) ||
      path.basename(watch.transcript_path, '.jsonl') !== watch.session_id.trim())) return null;
  if (threadId && threadId !== sessionId) return null;
  if (!sessionId) return null;
  return { watch, sessionId };
}

function safeId(value) {
  return typeof value === 'string' && value.trim() && value.length <= 256 &&
    !/[\u0000-\u001f]/.test(value) ? value.trim() : '';
}

function pendingQuestionsFor(sessionId, pending) {
  const questions = [];
  const seen = new Set();
  for (const row of Array.isArray(pending) ? pending.slice(0, 1000) : []) {
    if (!row || extractCodexSessionKey(row.session_id) !== sessionId ||
        (row.status && row.status !== 'pending') || !safeId(row.turn_id) || !safeId(row.call_id) ||
        !Number.isInteger(row.question_index) || row.question_index < 0 || row.question_index >= 10 ||
        typeof row.question?.title !== 'string' || !row.question.title.trim()) continue;
    const at = typeof row.at === 'number' ? row.at : typeof row.at === 'string' ? Date.parse(row.at) : NaN;
    if (!Number.isFinite(at) || at < 0 || !Number.isFinite(new Date(at).getTime())) continue;
    const key = JSON.stringify([row.turn_id, row.call_id, row.question_index]);
    if (seen.has(key)) continue;
    seen.add(key);
    questions.push({
      session_id: sessionId,
      turn_id: row.turn_id,
      call_id: row.call_id,
      question_index: row.question_index,
      question: {
        title: row.question.title.trim().slice(0, 4000),
        options: (Array.isArray(row.question.options) ? row.question.options : [])
          .filter((option) => typeof option === 'string').slice(0, 20)
          .map((option) => option.trim().slice(0, 1000)).filter(Boolean),
      },
      at: new Date(at).toISOString(),
    });
  }
  return questions.sort((a, b) => a.at.localeCompare(b.at));
}

/**
 * Project only confirmed, still-pending questions for this task's exact Codex
 * CLI/Desktop/plugin binding (local, or SSH with its machine named on the marker) or local ChatGPT
 * Work binding.
 * The lifecycle reducer owns turn validity; an old
 * question is not guessed away because of elapsed time or a watch's link time.
 * Neither input is mutated. With no applicable question, return the exact task.
 */
function projectCodexAsyncQuestionTask(task, pending) {
  if (!task || typeof task !== 'object' || task.is_batch === true) return task;
  const binding = codexAsyncBinding(task);
  if (!binding) return task;
  const questions = pendingQuestionsFor(binding.sessionId, pending);
  if (!questions.length) return task;
  const remote = isRemoteCodexAsyncBinding(binding.watch);
  const realGate = task.watch_finished?.needs_input === true && task.watch_finished.async_question !== true;
  const asyncQuestion = {
    pending_count: questions.length,
    session_id: binding.sessionId,
    owning_turn_ids: [...new Set(questions.map((question) => question.turn_id))],
    questions,
    working: !!task.watch_tracking && !realGate && !task.paused_watch_tracking,
    execution_status: task.status,
    // Delete/undo may serialize this read view. Preserve the real marker under
    // the attention projection so undo never invents a stop or drops a prior one.
    execution_watch_finished: task.watch_finished ? { ...task.watch_finished } : null,
  };
  if (realGate) return { ...task, async_question: asyncQuestion };
  return {
    ...task,
    // Preserve the independent user checkbox. Todo is the existing attention
    // presentation vocabulary; the actual stored status/watch stay untouched.
    status: task.status === 'done' ? 'done' : 'todo',
    async_question: asyncQuestion,
    watch_finished: {
      at: questions[0].at,
      kind: 'ide_agent',
      provider: 'codex',
      // Where the question lives, like any other finished marker: the machine for an SSH task.
      source: remote ? 'ssh' : 'local',
      host: remote ? binding.watch.host.trim() : '',
      needs_input: true,
      gate_kind: 'question',
      async_question: true,
    },
  };
}

module.exports = { projectCodexAsyncQuestionTask };
