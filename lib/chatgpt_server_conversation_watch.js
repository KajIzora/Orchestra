'use strict';

// ChatGPT server conversations (desktop Chat and Work "In the cloud"): how a reading moves a task.
// The binding is an ide_agent watch with provider 'chatgpt_desktop', surface 'chatgpt-chat' or
// 'chatgpt-work-cloud', execution_mode 'cloud' and the server conversation id as session_id, never a
// transcript, workspace or host: the conversation runs on OpenAI's servers and this Mac only observes
// the desktop app's log and catalog. Every Codex reader (hooks, rollouts, Work local, Codex Cloud)
// keys on provider 'codex' and so never claims this binding, and this module refuses every other
// binding, so ids never cross between Chat, Work cloud, Work local and Codex Cloud.
//
// Each turn is identified by its observed start (the first turn's route) or, for a later finished
// turn, by its catalog completion time. A finished binding re-arms only on a newer turn. Unknown
// marks the source and leaves the task where it was (a Working task stays Working with the source
// disclosed as unknown; a finished one keeps its result). A Stop the core recognises (its surface's
// stop signature, lib/chatgpt_server_conversation_core.js) finishes the turn as Cancelled: the watch
// clears back to monitor with no done marker and keeps the binding, so a newer turn re-arms it. A
// client-choice card (26.1016.62342 Chat routing card "Continue in ChatGPT Work", GF-CH16) or a Work-cloud
// request_user_input card (an outstanding card in the entry its own refetch wrote, GF-WC2 shapes,
// lib/chatgpt_server_conversation_core.js) is Needs input: the watch clears with a question gate and keeps the binding,
// and the choice's continuation or the card's answer (the next turn) re-arms it. A Chat question widget in a final reply
// does not block (the turn is Done; its questions ride the feed, lib/chatgpt_server_conversation_feed.js). No
// permission is observable on this route.
//
// Prompt (26.1016, turn-end): `last_user_preview` (what the live feed serves as the prompt preview) holds
// the current turn's own user message once the app's HTTP cache has it for that exact turn
// (lib/chatgpt_server_conversation_cache.js, read by the tracker after the turn ended). It is bound to the
// turn it was read for (native_prompt_turn_id); a binding that moves to another turn drops it, so a
// previous turn's prompt is never served for the next one.

const PROVIDER = 'chatgpt_desktop';
const SURFACE_CHAT = 'chatgpt-chat';
const SURFACE_WORK_CLOUD = 'chatgpt-work-cloud';
const SURFACES = new Set([SURFACE_CHAT, SURFACE_WORK_CLOUD]);
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STATES = new Set(['working', 'needs_input', 'done', 'cancelled']);
const localSessions = values => Array.isArray(values)
  ? [...new Set(values.filter(value => typeof value === 'string' && THREAD_ID.test(value)))].slice(0, 64) : [];

/** Any watch that claims this provider or one of its surfaces (valid or not). */
function isChatGptServerBinding(wt) {
  return !!wt && wt.kind === 'ide_agent' && (wt.provider === PROVIDER || SURFACES.has(wt.surface));
}

/** An exact, well-formed ChatGPT server-conversation binding. */
function isChatGptServerTracking(wt) {
  return isChatGptServerBinding(wt) && wt.provider === PROVIDER && SURFACES.has(wt.surface)
    && wt.execution_mode === 'cloud' && wt.source === 'local' && !wt.host && !wt.remote_host
    && THREAD_ID.test(String(wt.session_id || ''))
    && !wt.transcript_path && !wt.audit_path && !wt.session_dir && !wt.codex_originator;
}

/** What the tracker needs from a saved binding to continue it. */
function chatGptServerReadOptions(task, wt) {
  return { surface: wt.surface, title: wt.chatgpt_title || '', turn_id: wt.native_turn_id || '',
    state: wt.native_state || '', turn_started_ms: Number(wt.native_turn_started_ms) || 0,
    baseline_updated_ms: Number(wt.chatgpt_baseline_updated_ms) || 0,
    done_updated_ms: Number(wt.chatgpt_done_updated_ms) || 0, account_sha256: wt.account_id_sha256 || '',
    local_sessions: wt.surface === SURFACE_WORK_CLOUD ? localSessions(wt.chatgpt_local_sessions) : [] };
}

/**
 * The binding fields a link writes from the tracker's link-time snapshot. The turn identity is left
 * empty so applying that same snapshot right after the link moves the task to Working.
 */
function chatGptServerLinkFields(snapshot) {
  return { provider: PROVIDER, surface: snapshot.surface, execution_mode: 'cloud', source: 'local', host: null,
    state_location: 'desktop-log-catalog', transcript_path: '', audit_path: '', session_dir: '', workspace_path: '',
    session_id: snapshot.session_id, title: snapshot.title || '', chatgpt_title: snapshot.title || '',
    account_id_sha256: snapshot.account_sha256 || '', chatgpt_baseline_updated_ms: snapshot.baseline_updated_ms || 0,
    chatgpt_local_sessions: snapshot.surface === SURFACE_WORK_CLOUD ? localSessions(snapshot.local_sessions) : [],
    chatgpt_done_updated_ms: 0, chatgpt_project_id: snapshot.project_id || '', chatgpt_project_name: snapshot.project_name || '',
    native_source_state: 'observed', native_turn_id: '', native_turn_started_ms: 0,
    native_state: '', native_completed_ms: 0 };
}

/**
 * The served location, in the app's own words: the ChatGPT project chip the conversation header shows
 * (its sidebar project name, lib/chatgpt_server_conversation_projects.js) when the conversation is in a
 * project; otherwise, for Work, the run-location the composer names ("In the cloud"), and for Chat,
 * which has no location of its own, the app name. A project whose name is not readable falls back the
 * same way (the project id stays on the binding).
 */
function chatGptServerLocationLabel(wt) {
  if (!isChatGptServerTracking(wt)) return '';
  if (typeof wt.chatgpt_project_name === 'string' && wt.chatgpt_project_name.trim()) return wt.chatgpt_project_name.trim();
  return wt.surface === SURFACE_WORK_CLOUD ? 'In the cloud' : 'ChatGPT';
}

const PROMPT_PREVIEW_CHARS = 300;

// The snapshot's turn-end prompt when it was read for the binding's own current turn; a preview this
// applier read for another turn is cleared. Returns whether the binding changed.
function applyTurnPrompt(wt, snapshot) {
  const turnId = String(wt.native_turn_id || '');
  const prompt = turnId && snapshot.turn_prompt_turn_id === turnId && typeof snapshot.turn_prompt === 'string'
    ? snapshot.turn_prompt.slice(0, PROMPT_PREVIEW_CHARS) : '';
  if (prompt && (wt.last_user_preview !== prompt || wt.native_prompt_turn_id !== turnId)) {
    wt.last_user_preview = prompt;
    wt.native_prompt_turn_id = turnId;
    return true;
  }
  if (!prompt && wt.native_prompt_turn_id && wt.native_prompt_turn_id !== turnId) {
    wt.last_user_preview = '';
    wt.native_prompt_turn_id = '';
    return true;
  }
  return false;
}

function applyChatGptServerSnapshot(task, snapshot, applyTaskStatusChange, nowMs = Date.now()) {
  const watch = require('./watch_tracker');
  const wt = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
  if (!isChatGptServerBinding(wt)) return false;
  const finished = !task.watch_tracking && !task.paused_watch_tracking;
  let sourceState = 'observed';
  let error = '';
  if (!isChatGptServerTracking(wt)) {
    sourceState = 'unknown'; error = 'Invalid ChatGPT conversation binding';
  } else if (!snapshot) {
    sourceState = 'unavailable'; error = 'ChatGPT conversation source unavailable';
  } else if (snapshot.session_id !== wt.session_id || snapshot.provider !== PROVIDER
    || snapshot.surface !== wt.surface || snapshot.execution_mode !== 'cloud' || snapshot.source !== 'local'
    || (wt.account_id_sha256 && snapshot.account_sha256 && snapshot.account_sha256 !== wt.account_id_sha256)) {
    sourceState = 'unknown'; error = 'ChatGPT conversation snapshot identity mismatch';
  } else if (snapshot.source_available !== true || !STATES.has(snapshot.native_state)) {
    sourceState = 'unknown'; error = snapshot.native_reason || snapshot.source_error || 'ChatGPT conversation state unknown';
  }
  if (finished && sourceState !== 'observed') return false;
  error = String(error).slice(0, 500);
  let changed = wt.native_source_state !== sourceState || wt.last_error !== (error || null);
  wt.native_source_state = sourceState;
  wt.last_error = error || null;
  wt.last_seen_at = new Date(nowMs).toISOString();
  if (sourceState !== 'observed') return changed;
  // The catalog title (written at completion) and the account the row belongs to are adopted as
  // they appear, also on a finished binding.
  if (snapshot.title && snapshot.title !== wt.chatgpt_title) {
    wt.chatgpt_title = snapshot.title;
    wt.title = snapshot.title;
    task.live_chat_title = snapshot.title;
    changed = true;
  }
  if (snapshot.account_sha256 && !wt.account_id_sha256) { wt.account_id_sha256 = snapshot.account_sha256; changed = true; }
  // The project (route at link, catalog row later) and its name; the served location follows it unless
  // the user has set a different location.
  if ((snapshot.project_id && snapshot.project_id !== wt.chatgpt_project_id)
    || (snapshot.project_name && snapshot.project_name !== wt.chatgpt_project_name)) {
    const before = chatGptServerLocationLabel(wt);
    if (snapshot.project_id) wt.chatgpt_project_id = snapshot.project_id;
    if (snapshot.project_name) wt.chatgpt_project_name = snapshot.project_name;
    if (!task.manual_location || task.manual_location === before) task.manual_location = chatGptServerLocationLabel(wt);
    changed = true;
  }
  // Only a successfully checked snapshot can publish the chain established by its own route.
  const sessions = wt.surface === SURFACE_WORK_CLOUD ? localSessions(snapshot.local_sessions) : [];
  if (sessions.length && JSON.stringify(sessions) !== JSON.stringify(wt.chatgpt_local_sessions || [])) {
    wt.chatgpt_local_sessions = sessions; changed = true;
  }
  const state = snapshot.native_state;
  const turnStarted = Number(snapshot.native_turn_started_ms) || 0;
  const sameTurn = wt.native_turn_id === snapshot.native_turn_id;
  const newer = turnStarted > (Number(wt.native_turn_started_ms) || 0);
  // While a Work-cloud row is held at Working after its parent's turn ended (lib/chatgpt_server_conversation_tracker.js, THE
  // HOLD WHILE THE STATUS FETCH ANSWERS), the parent turn's own end state, for the live feed's values (servedState).
  const holding = sameTurn && state === 'working' && snapshot.native_reason === 'child_in_flight' && wt.surface === SURFACE_WORK_CLOUD
    ? String(snapshot.native_held_parent_state || '') : '';
  // A finished turn stays finished: only a newer turn re-arms the binding, with one exception: a Work-cloud turn served Done
  // before its own turn-end value (its sub-agents) was read (the core's read wait ran out; `chatgpt_done_children_read`,
  // kept with the binding) is Working again when the status fetch then holds it for a sub-agent, until that sub-agent's
  // verdict releases it. A turn whose Done was served with its sub-agents known is never reopened, so a restart (verdicts are
  // kept in memory only, and an unanswered sub-agent is pending again) does not reopen a finished row; nor is a row finished
  // before this rule existed (no flag at all). Nothing else read later about the same turn reopens it.
  const childReopen = finished && sameTurn && wt.native_state === 'done' && state === 'working' && !!holding
    && wt.chatgpt_done_children_read === false;
  const heldParent = !finished || childReopen ? holding : '';
  if (sameTurn && (wt.chatgpt_held_parent_state || '') !== heldParent) {
    if (heldParent) wt.chatgpt_held_parent_state = heldParent; else delete wt.chatgpt_held_parent_state;
    changed = true;
  }
  const heldCompleted = heldParent ? Number(snapshot.native_held_parent_completed_ms) || 0 : 0;
  if (sameTurn && (Number(wt.chatgpt_held_parent_completed_ms) || 0) !== heldCompleted) {
    if (heldCompleted) wt.chatgpt_held_parent_completed_ms = heldCompleted; else delete wt.chatgpt_held_parent_completed_ms;
    changed = true;
  }
  if (finished && (sameTurn || !newer) && !childReopen) {
    if (sameTurn && applyTurnPrompt(wt, snapshot)) changed = true;
    if (sameTurn && snapshot.done_updated_ms && wt.chatgpt_done_updated_ms !== snapshot.done_updated_ms) {
      wt.chatgpt_done_updated_ms = snapshot.done_updated_ms;
      changed = true;
    }
    return changed;
  }
  if (!sameTurn && wt.native_turn_id && !newer) return changed;
  const unchanged = sameTurn && wt.native_state === state;
  if (unchanged) return applyTurnPrompt(wt, snapshot) || changed;
  if (!task.watch_tracking) watch.resumeWatchTracking(task, wt, applyTaskStatusChange, { preserveLinkedAt: true });
  Object.assign(wt, { native_turn_id: snapshot.native_turn_id, native_turn_started_ms: turnStarted,
    native_state: state, native_completed_ms: Number(snapshot.native_completed_ms) || 0,
    // A follow-up must keep the previous turn's catalog row behind its completion fence after restart.
    chatgpt_baseline_updated_ms: Number(snapshot.baseline_updated_ms) || 0,
    chatgpt_done_updated_ms: Number(snapshot.done_updated_ms) || 0 });
  applyTurnPrompt(wt, snapshot);
  if (state === 'working') return true;
  if (state === 'needs_input') {
    // The card waits for the user: a question gate on this exact conversation (lib/codex_desktop_cloud_watch.js does
    // the same for a Cloud question card).
    const at = new Date(nowMs).toISOString();
    watch.markHumanGateWatchClear(wt, 'question', { session_id: wt.session_id, tool_use_id: '', updated_at: at }, at);
    task.last_watch_clear = watch.watchClearInfo(wt);
  }
  if (state === 'cancelled') watch.markCancelledWatchClear(wt, new Date(Number(snapshot.native_completed_ms) || nowMs).toISOString());
  // Whether this turn's Done (or Cancelled) was served with its own turn-end value read (the reopen rule above).
  if (wt.surface === SURFACE_WORK_CLOUD) wt.chatgpt_done_children_read = snapshot.native_children_read === true;
  if (task.status === 'waiting') applyTaskStatusChange(task, 'todo');
  else task.waiting_since = null;
  task.watch_tracking = null;
  task.cursor_tracking = null;
  watch.recordWatchFinished(task, wt);
  return true;
}

module.exports = { isChatGptServerBinding, isChatGptServerTracking, chatGptServerReadOptions,
  chatGptServerLinkFields, chatGptServerLocationLabel, applyChatGptServerSnapshot,
  PROVIDER, SURFACE_CHAT, SURFACE_WORK_CLOUD };
