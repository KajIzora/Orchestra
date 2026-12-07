'use strict';

// Codex Desktop Cloud (P26): how a Cloud reading moves a task. The binding is a Codex ide_agent
// watch with surface 'codex-desktop-cloud', execution_mode 'cloud' and the Cloud thread id as
// session_id, and never a transcript: every local/SSH Codex reader (hooks, rollouts, the
// completed-watch re-arm, async questions) refuses this surface, and this module refuses every
// other binding, so the same id can never cross between them.
//
// Each turn is identified by its logged start. A finished binding re-arms only on a newer turn; a
// question pauses the current turn and its disappearance resumes it; Unknown marks the source and
// leaves the task where it was (a finished binding keeps its result).
//
// Prompt (26.1013): `last_user_preview` (what the live feed serves as the prompt preview) holds the
// prompt the tracker bound to the CURRENT turn (`native_prompt_turn_id`), and is cleared when a newer
// turn starts without one (an async-card answer or an auto-retry adds no prompt-history entry), so a
// previous turn's prompt is never shown for the next one.
//
// Clock (gap-fill 2026-10-22): `native_completed_ms` holds when the current turn ended by its native
// witness (lib/codex_desktop_cloud_core.js; 0 while it runs, after a newer turn starts, or when only
// the screen saw it end). With `native_turn_started_ms` it bounds the served turn interval
// (lib/live_feed_service.js nativeTurnClock), and a Cancelled clear is stamped with it.

const SURFACE = 'codex-desktop-cloud';
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STATES = new Set(['working', 'needs_input', 'done', 'cancelled', 'idle']);

/** Any watch that claims the Cloud surface (valid or not): other readers must leave it alone. */
function isCodexDesktopCloudBinding(wt) {
  return !!wt && wt.kind === 'ide_agent' && wt.provider === 'codex'
    && (wt.surface === SURFACE || wt.execution_mode === 'cloud');
}

/** An exact, well-formed Cloud binding. */
function isCodexDesktopCloudTracking(wt) {
  return isCodexDesktopCloudBinding(wt) && wt.surface === SURFACE && wt.execution_mode === 'cloud'
    && wt.source === 'local' && !wt.host && THREAD_ID.test(String(wt.session_id || ''))
    && !wt.transcript_path && !wt.audit_path && !wt.session_dir;
}

/** What the tracker needs from a saved binding to continue it. */
function codexDesktopCloudReadOptions(task, wt) {
  return { title: wt.cloud_title || wt.title || '', turn_id: wt.native_turn_id || '',
    state: wt.native_state || '', model: wt.model || '', effort: wt.native_effort || '',
    project: wt.cloud_project || '',
    phase: task.watch_tracking === wt ? 'active' : task.paused_watch_tracking === wt ? 'paused' : 'completed' };
}

/**
 * The binding fields a link writes from the tracker's link-time snapshot. The turn identity is
 * left empty so applying that same snapshot right after the link moves the task (Working, or
 * Needs input when a question is open).
 */
function codexDesktopCloudLinkFields(snapshot) {
  return { surface: SURFACE, execution_mode: 'cloud', source: 'local', host: null, state_location: 'log',
    transcript_path: '', audit_path: '', session_dir: '', workspace_path: '', session_id: snapshot.session_id,
    title: snapshot.title, cloud_title: snapshot.title, cloud_host_id: 'durable',
    environment_id: snapshot.environment_id || '', environment_kind: 'openai_cloud',
    cloud_project: snapshot.project || '', model: snapshot.model || '',
    native_effort: snapshot.effort ? snapshot.effort.toLowerCase() : '', native_source_state: 'observed',
    native_turn_id: '', native_turn_started_ms: 0, native_state: '', native_completed_ms: 0, last_user_preview: '',
    native_prompt_turn_id: '' };
}

function applyCodexDesktopCloudSnapshot(task, snapshot, applyTaskStatusChange, nowMs = Date.now()) {
  const watch = require('./watch_tracker');
  const wt = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
  if (!isCodexDesktopCloudBinding(wt)) return false;
  const finished = !task.watch_tracking && !task.paused_watch_tracking;
  let sourceState = 'observed';
  let error = '';
  if (!isCodexDesktopCloudTracking(wt)) {
    sourceState = 'unknown'; error = 'Invalid Codex Desktop Cloud binding';
  } else if (!snapshot) {
    sourceState = 'unavailable'; error = 'Codex Desktop Cloud source unavailable';
  } else if (snapshot.session_id !== wt.session_id || snapshot.provider !== 'codex'
    || snapshot.surface !== SURFACE || snapshot.execution_mode !== 'cloud' || snapshot.source !== 'local') {
    sourceState = 'unknown'; error = 'Codex Desktop Cloud snapshot identity mismatch';
  } else if (snapshot.source_available !== true || !STATES.has(snapshot.native_state)) {
    sourceState = 'unknown'; error = snapshot.source_error || 'Codex Desktop Cloud state unknown';
  }
  // A finished binding keeps its result; only a newer observed turn may re-arm it.
  if (finished && sourceState !== 'observed') return false;
  error = String(error).slice(0, 500);
  let changed = wt.native_source_state !== sourceState || wt.last_error !== (error || null);
  wt.native_source_state = sourceState;
  wt.last_error = error || null;
  wt.last_seen_at = new Date(nowMs).toISOString();
  if (sourceState !== 'observed') return changed;
  const state = snapshot.native_state;
  const turnStarted = Number(snapshot.native_turn_started_ms) || 0;
  const sameTurn = wt.native_turn_id === snapshot.native_turn_id;
  const newer = turnStarted > (Number(wt.native_turn_started_ms) || 0);
  if (finished && (sameTurn || !newer || state === 'idle')) return changed;
  if (!sameTurn && wt.native_turn_id && !newer) return changed;
  if (snapshot.title && snapshot.title !== wt.cloud_title) {
    wt.cloud_title = snapshot.title;
    wt.title = snapshot.title;
    task.live_chat_title = snapshot.title;
    changed = true;
  }
  const effort = snapshot.effort ? snapshot.effort.toLowerCase() : '';
  for (const [key, value] of [['model', snapshot.model], ['native_effort', effort], ['cloud_project', snapshot.project]]) {
    if (value && wt[key] !== value) { wt[key] = value; changed = true; }
  }
  // The prompt bound to this snapshot's own turn; a turn other than the one the preview belongs to
  // clears it.
  const turnId = String(snapshot.native_turn_id || '');
  const prompt = turnId && snapshot.prompt_turn_id === turnId && typeof snapshot.prompt === 'string'
    ? snapshot.prompt.slice(0, 300) : '';
  if (prompt && (wt.last_user_preview !== prompt || wt.native_prompt_turn_id !== turnId)) {
    wt.last_user_preview = prompt;
    wt.native_prompt_turn_id = turnId;
    changed = true;
  } else if (!prompt && turnId && (wt.last_user_preview || wt.native_prompt_turn_id) && wt.native_prompt_turn_id !== turnId) {
    wt.last_user_preview = '';
    wt.native_prompt_turn_id = '';
    changed = true;
  }
  if (state === 'idle') return changed;
  const gate = snapshot.gate;
  const unchanged = sameTurn && wt.native_state === state
    && (state !== 'needs_input' || wt.native_request_id === gate?.request_id);
  if (unchanged) return changed;
  if (!task.watch_tracking) watch.resumeWatchTracking(task, wt, applyTaskStatusChange, { preserveLinkedAt: true });
  const completed = Number(snapshot.native_completed_ms) || 0;
  Object.assign(wt, { native_turn_id: snapshot.native_turn_id, native_turn_started_ms: turnStarted,
    native_state: state, native_request_id: '',
    native_completed_ms: (state === 'done' || state === 'cancelled') && completed >= turnStarted ? completed : 0 });
  if (state === 'working') return true;
  const at = new Date(nowMs).toISOString();
  if (state === 'needs_input') {
    if (!gate?.request_id) return true;
    watch.markHumanGateWatchClear(wt, 'question', { session_id: wt.session_id, tool_use_id: '', updated_at: at }, at);
    wt.native_request_id = gate.request_id;
    task.last_watch_clear = watch.watchClearInfo(wt);
  } else if (state === 'cancelled') {
    watch.markCancelledWatchClear(wt, wt.native_completed_ms ? new Date(wt.native_completed_ms).toISOString() : at);
  }
  if (task.status === 'waiting') applyTaskStatusChange(task, 'todo');
  else task.waiting_since = null;
  task.watch_tracking = null;
  task.cursor_tracking = null;
  watch.recordWatchFinished(task, wt);
  return true;
}

module.exports = { isCodexDesktopCloudBinding, isCodexDesktopCloudTracking, codexDesktopCloudReadOptions,
  codexDesktopCloudLinkFields, applyCodexDesktopCloudSnapshot, SURFACE };
