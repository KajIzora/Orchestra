'use strict';
const desktopChildDuration = require('./claude_desktop_child_duration');
const { browserStreamBinding } = require('./browser_stream_adapter');
const { geminiHistoryBinding } = require('./browser_gemini_history_adapter');
const { exactGeminiChatUrl } = require('./browser_gemini_limits');
const { productionRecordingMembership } = require('./production_recording');
const desktopLocalStatsScopes=new WeakMap();
// Native child activity and its terminal callback can have distinct prompt IDs.
// A new own query retires displaced IDs; a promoted callback ID starts a new
// ownership and clock boundary. These are observer fences, never state proof.
const claudeChildHookQueries=new WeakMap();
const claudePluginBackgroundRoots = new WeakMap();
const claudeHookRootKey=root=>root?JSON.stringify([root.query,root.turn,root.seq]):'';
const claudeChildHookScopeKey = (watch, task) => JSON.stringify([bindingKeyForWatch(watch),
  watch.workspace_path ?? null, watch.source_epoch ?? null, watch.linked_at ?? null, task?.created_at ?? null]);
function claudeCallbackAliases(body, watch, childId, prompt) {
  try {
    require('./claude_cli310_fork_metadata').aliases(body, {
      sid: watch.session_id, cwd: watch.workspace_path, childId, root: !childId,
      host: '', prompt,
    });
    return true;
  } catch { return false; }
}
function claudeCallbackHookScope(body, watch, childId = null, toolResult = false) {
  // A failed result can close invocation custody. Its outcome still has to
  // pass the separate tool proof before it can change job state.
  const identity = toolResult ? Object.fromEntries(Object.entries(body)
    .filter(([key]) => !/^(error|iserror|interrupted|isinterrupted|cancelled|iscancelled|canceled|iscanceled|isapierrormessage)$/
      .test(key.replace(/[_-]/g, '').toLowerCase()))) : body;
  return claudeCallbackAliases(identity, watch, childId, body.prompt_id)
    && (!watch.transcript_path || body.transcript_path === watch.transcript_path)
    && (!watch.workspace_path || body.cwd === watch.workspace_path);
}
function claudeScheduledHookScope(body, watch) {
  if (rawEventName(body) === 'UserPromptSubmit' && ['schedule_wakeup', 'loop_wakeup'].includes(body.source)) {
    // The native injector tag is a role, not a source-route alias.
    const { source, ...identity } = body;
    return claudeCallbackHookScope(identity, watch);
  }
  return claudeCallbackHookScope(body, watch);
}
const CLAUDE_CLI_CRON_PENDING = Symbol('Claude CLI cron native source pending');
const claudeSourceEpochMatches = (body, watch) => ['source_epoch', 'sourceEpoch']
  .every(key => !Object.hasOwn(body, key) || body[key] === watch.source_epoch);
function exactClaudePluginBackgroundHook(watch, name, body, at) {
  if (!['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure'].includes(name)) return false;
  const human = name === 'UserPromptSubmit';
  return Number.isSafeInteger(at) && watch.kind === 'ide_agent' && watch.provider === 'claude' && watch.surface === 'plugin'
    && !watch.source_kind && watch.source === 'local'
    && (!watch.execution_mode || watch.execution_mode === 'local')
    && watch.session_id && watch.workspace_path && watch.transcript_path && watch.linked_at
    && body.session_id === watch.session_id && body.manual !== true
    && !watch.host && !watch.remote_host
    && ['hook_event_name', 'event_name', 'hookEventName'].every(key => !Object.hasOwn(body, key) || body[key] === name)
    && body.transcript_path === watch.transcript_path && body.cwd === watch.workspace_path
    && require('./claude_tool_decision').matchesClaudeBackgroundSourceHeaders(body, watch, {
      prompt:body.prompt_id, toolId:human ? undefined : body.tool_use_id, toolName:human ? undefined : body.tool_name,
      phase:human ? 'prompt' : name === 'PreToolUse' ? 'invocation' : 'result-hook',
    });
}
function observeClaudePluginBackgroundPrompt(entry, task, watch, row, current = null) {
  const { body, t_ms: at } = row;
  if (!body.prompt_id || !exactClaudePluginBackgroundHook(watch, 'UserPromptSubmit', body, at)) return;
  return prompt => {
    if (prompt !== entry.turn_prompt || prompt.kind !== 'prompt' || prompt.prompt_origin !== 'human'
      || prompt.agent_id || prompt.manual || prompt.source === 'manual' || prompt.native_prompt_id !== body.prompt_id) return;
    claudePluginBackgroundRoots.set(prompt, { binding: claudeChildHookScopeKey(watch, task),
      turn: entry.turn_id, query: body.prompt_id, at, calls: new Map(), current });
  };
}
function observedClaudePluginLaunch(entry, task, watch, name, body, at) {
  if (!['PreToolUse', 'PostToolUse', 'PostToolUseFailure'].includes(name) || !['Bash', 'Monitor'].includes(body.tool_name)) return false;
  const prompt = entry.turn_prompt, root = claudePluginBackgroundRoots.get(prompt);
  if (!root || root.turn !== entry.turn_id || root.binding !== claudeChildHookScopeKey(watch, task)
    || prompt.prompt_origin !== 'human' || root.query !== prompt.native_prompt_id || root.query !== body.prompt_id
    || at < root.at || !exactClaudePluginBackgroundHook(watch, name, body, at)) return false;
  if (root.current && !root.current()) {
    claudePluginBackgroundRoots.delete(prompt);
    return false;
  }
  const proof = observeClaudeBackgroundTool(root.calls, name, body, at,
    response => require('./claude_tool_decision').matchesClaudeBackgroundSourceHeaders(response, watch, {
      prompt:root.query, toolId:body.tool_use_id, toolName:body.tool_name, phase:'result',
    }), { repeatExactLaunch: true });
  return !!proof?.launch;
}
function currentClaudeChildCallback(entry, id, handback) {
  const owner = claudeChildHookQueries.get(entry), query = owner?.children.get(id), proof = handback?.callback;
  return !!proof && !handback.invalid && handback === query?.handback && proof.root === owner.root
    && proof.scope === owner.scope && proof.root.candidates.get(id) === handback
    && query.active === handback.query && query.callbacks.has(proof.root.query)
    && proof.root.turn === entry.turn_id && proof.root.seq === entry.turn_prompt?.seq
    && proof.root.query === entry.turn_prompt?.native_prompt_id;
}
function claudeCallbackStopCorroborated(entry,id,p){
  const query = claudeChildHookQueries.get(entry)?.children.get(id), handback = query?.handback;
  return currentClaudeChildCallback(entry, id, handback) && p.claudeCallback === handback.callback
    && query.stopAt === p.abs_ms;
}

// Both native summary and prompt-suggestion forks explicitly deny their attempted
// tools. A later SubagentStop is still that internal fork, not new child evidence.
// Own transcript activity, a real start/result or the native roster revokes this
// classification through the existing evidence/row path.
function claudeSummaryOnlyChild(events, observation, rosterIds) {
  const proof = events.filter(e => typeof e.claude_summary_only === 'boolean').at(-1);
  return proof?.claude_summary_only === true && !observation?.name && !observation?.type
    && !rosterIds?.has(observation?.id || proof.agent_id)
    && !events.some(e => e.seq > proof.seq);
}
function claudeInternalQueryScope(body) {
  return JSON.stringify([body.session_id, body.transcript_path ?? null, body.prompt_id ?? null,
    body.remote_host ?? null, body.host ?? null]);
}
function claudeInternalQueryBatchMatches(calls, attempts, scope) {
  return calls.length > 0 && calls.length === attempts.size
    && ['No tools needed for summary','No tools needed for suggestion'].includes(calls[0]?.tool_response)
    && new Set(calls.map(call => call?.tool_use_id)).size === calls.length
    && calls.every(call => {
      const attempt=attempts.get(call?.tool_use_id);
      return attempt && attempt.scope === scope && call.tool_response === calls[0].tool_response
        && call.tool_name === attempt.name && isDeepStrictEqual(call.tool_input,attempt.input);
    });
}
const desktopOwn=(o,k)=>o&&typeof o==='object'&&!require('node:util').types.isProxy(o)?Object.getOwnPropertyDescriptor(o,k)?.value:undefined;
function desktopLocalStatsScope(token){return desktopLocalStatsScopes.get(token)||null;}
function desktopStatsWatch(task){const w=desktopOwn(task,'completed_watch_tracking');return desktopOwn(task,'watch_tracking')||desktopOwn(task,'cursor_tracking')||desktopOwn(task,'paused_watch_tracking')||(desktopOwn(task,'watch_finished')?w:null)||(desktopOwn(w,'clear_cancelled')?w:null)||null;}



/*
 * live_feed_service.js — assembles GET /api/projects/:id/live-feed responses (Lane C §0 contract).
 *
 * Built from the raw hook tap, the per-task normalized ring, and the task's own watch fields
 * (watch_tracking / paused_watch_tracking / watch_finished — the same fields the pill reads).
 * An optional providerHistoryLoader performs one bounded, path-guarded local artifact read per
 * exact binding at cold open; ongoing transcript tails still enter through poll_guard adapters.
 *
 * FAIL SAFE: a failing cache/artifact/lazy pull for one task degrades that task to its retained
 * ring (or a lifecycle-only row); it never 500s the response or blocks other tasks.
 *
 * Response per task (locked probe contract, lib/livefeed_probe.js):
 *   { task_id, session_key, provider, surface, tier, state, gate_kind, turn_id,
 *     base_seq, head_seq, reset, events: [{seq, t, kind, ...payload}],
 *     lifecycle: { elapsed_ms, tool_count, model, cwd, remote_host, prompt_preview,
 *                  stop_text, waiting_since, effort, usage? },
 *     agents: [{ id, name, type, state, events, lifecycle }],
 *     history_events?: [{seq, t, turn_id, kind, ...payload}] }
 */

const {
  normalizeHookEvent,
  providerLogKey,
  rawEventMatchesWatch,
  liveTierForWatch,
  clamp,
  clampBlock,
  CAPS,
  rawEventName,
  subagentIdentityFromBody,
} = require('./live_turn_normalizer');
const { createLiveTurnRing } = require('./live_turn_ring');
const { codexAliasChildHookMatchesWatch } = require('./codex_alias_child_hook');
const { codexCellsFromHistory, createCodexCellJoin, codexCellJoinedRows, codexCellRetainedRows } = require('./codex_cell_hook_join');
const { reduceClaudeBackgroundTasks, snapshotClaudeBackgroundTasks, completeClaudeBackgroundCensus, canonicalBackgroundTaskId, observeClaudeBackgroundTool } = require('./claude_background_tasks');
const { bindingKeyForWatch } = require('./live_feed_archive_store');
const { markCancelledTurn } = require('./live_feed_turn_outcome');
const { watchSignature: pluginWindowWatchSignature } = require('./claude_plugin_context_window_protocol');
const { watchTrackingProviderKind, watchTrackingSurfaceKind, isChatGptWorkWatch } = require('./watch_attribution');
const { isChatGptServerTracking } = require('./chatgpt_server_conversation_watch');
const { taskLiveState } = require('./signal_session/orchestra_live_poller');
const { reportedGateKind, projectClaudeCoworkHookChildren, isClaudeCoworkCommandCancelPolicy, isClaudeCoworkForkBackgroundPolicy,
  isClaudeCoworkMonitorWorkPolicy, projectClaudeCoworkHookBackgroundTasks, isClaudeCoworkOneShotCronPolicy, projectClaudeCoworkHookScheduledTasks } = require('./watch_tracker');
const { statsFor, taskStats, mergeUsage, normalizeUsage, platformIdForWatch } = require('./live_feed_stats');
const { isClaudeCoworkHookTracking } = require('./claude_cowork_hook_tracker');
const { isClaudeHubTracking } = require('./claude_hub_tracker');
const { cloudPermissionSurface } = require('./claude_cloud_permission_route');
const { isDeepStrictEqual } = require('node:util');
const { agyDoneDecision, IDLE_BASES: AGY_IDLE_DONE_BASES } = require('./agy_done_basis');
// How long after an idle-based AGY Done a DB-RUNNING job is still read as the native kill→CANCELED
// lag (measured ~2.5 s) rather than as a running job (see the AGY background serving branch).
const AGY_DONE_DB_SETTLE_MS = 10000;
const { createHash } = require('node:crypto');
const { agyHistoryProvenance, reconcileAgyParentInvocations } = require('./agy_parent_invocation_reconciliation');
const { agyHistorySourceLease } = require('./agy_history_source_lease');
const { agyTailEnvFlagEnabled, agyHistoryNativeCalls, agyHookIsHistoryCall } = require('./live_agy_tail_adapter');

function rawEventMatchesFeedWatch(provider, body, wt) {
  return rawEventMatchesWatch(provider, body, wt)
    || provider === 'codex' && codexAliasChildHookMatchesWatch(body, wt);
}

// Tasks whose last stated effort is remembered (LRU). Far above the ring's own task cap.
const MAX_CARRIED_EFFORT_TASKS = 500;
// Hold bound for a child lane under a FINISHED parent (Done or Cancelled). A lane may outlive its
// parent's end (parent-early-done), so its own working/waiting state is kept; but with no own
// activity at all (a row or an observation of its own) for this long past the later of its last
// activity and the parent's end, nothing supports "working" any more: its terminal was never
// observed (missed, lost, or after the watch ended or the server restarted). It is served unknown,
// without a clock, instead of working with an endless clock (stock-board witnesses 2026-10-26:
// Cursor CLI p1-saq, r5b-ped, h10-ped2 and Grok gk4 lanes served working 3 h to 9.3 days after their
// parents ended, as their runs' own last live rows already did). Its own later activity reopens it.
// Expected delay: this bound. Cost: a lane that really runs silently this long after its parent
// ended reads unknown (never done) until its next own row or observation.
// Never for a lane blocked on its OWN open, unanswered gate (independent review C3, 2026-10-27): time
// passing does not answer a gate, so it keeps Needs input and its waiting clock until the gate's answer
// or closure, its own stop or new query, or its own later activity. Cost: a gate whose answer or closure
// is never observed (for example a child killed without its own terminal) stays Needs input.
const CHILD_UNOBSERVED_AFTER_PARENT_END_MS = 30 * 60 * 1000;
// R25-10: a hook start counts as a history-served call's only within this time of the history's newest
// native time (the latest planner's PreToolUse lands 3-12 s after its created_at): a later one with a
// reused step (a hypothetical rewind) stays a call of its own.
const AGY_HISTORY_CALL_HOOK_WINDOW_MS = 120 * 1000;

/** A meta row's model id for effort bookkeeping ('' for none, and for Cursor's literal 'default'). */
function effortModelKey(model) {
  const id = typeof model === 'string' ? model.trim() : '';
  return id === 'default' ? '' : id;
}

/** True when both models are known and differ — a model switch (U10). */
function effortModelSwitched(current, statedFor) {
  const a = effortModelKey(current);
  const b = effortModelKey(statedFor);
  return !!a && !!b && a !== b;
}

/**
 * The newest reasoning effort PRIMARY meta rows state in `events`, with the model it was stated
 * for, and the newest model any primary row names (`current`). A NEWER row naming a different model
 * without an effort of its own ends that level (U10 model switch: e.g. agy
 * `gemini-3.8-flash-high` → `gemini-3.8-flash-tiered`), so `effort` is then ''.
 */
function statedEffortLevel(events) {
  const list = Array.isArray(events) ? events : [];
  let newerModel = '';
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const event = list[i];
    if (!event || event.agent_id || event.kind !== 'meta') continue;
    const model = effortModelKey(event.model);
    const effort = typeof event.effort === 'string' ? event.effort.trim() : '';
    if (effort) {
      if (effortModelSwitched(newerModel, model)) return { effort: '', model: '', current: newerModel };
      return { effort, model: model || newerModel, current: newerModel || model };
    }
    if (event.effort_cleared === true) return { effort: '', model: '', current: newerModel || model, cleared: true };
    if (model && !newerModel) newerModel = model;
  }
  return { effort: '', model: '', current: newerModel };
}

/** The tracking binding a live-feed row keys off (active > paused > finished/cancelled re-arm binding). */
// AGY hooks carry no prompt, so a watch's preview is the link-time picker preview. A later own
// native USER turn (typed, or delivered from the app's message queue / "send now") opens a new ring
// turn from its transcript USER_INPUT; that turn's preview comes from its own prompt row, in the
// same 10-word shape the link-time preview used. A turn that began before the link keeps the link
// preview. Other providers are unchanged.
function agyCurrentTurnPromptPreview(wt, snap, turnEvents) {
  if (!wt || providerLogKey(wt) !== 'gemini') return '';
  const tracker = require('./gemini_tracker');
  if (!tracker.isAntigravityTranscriptPath(String(wt.transcript_path || ''))) return '';
  const linkedAt = Date.parse(wt.linked_at || '');
  const t0 = snap && snap.t0_abs_ms;
  if (!Number.isFinite(linkedAt) || !Number.isFinite(t0) || t0 <= linkedAt) return '';
  const prompt = (turnEvents || []).find(event => event && event.kind === 'prompt' && !event.agent_id && event.t === 0
    && (!event.prompt_origin || event.prompt_origin === 'human') && typeof event.text === 'string' && event.text.trim());
  if (!prompt) return '';
  return tracker.latestGeminiUserPreviewFromConversation({ messages: [{ type: 'user', content: prompt.text }] }, 10);
}

function liveFeedWatchBinding(task) {
  if (!task || typeof task !== 'object') return null;
  return (
    task.watch_tracking ||
    task.cursor_tracking ||
    task.paused_watch_tracking ||
    (task.watch_finished ? task.completed_watch_tracking || null : null) ||
    // A cancelled turn nulls watch_finished but retains the binding marked clear_cancelled, so the
    // done clause above resolves null. Bind on the cancel marker too, else the cancelled row is
    // dropped from the feed entirely (StateContract F2).
    (task.completed_watch_tracking && task.completed_watch_tracking.clear_cancelled
      ? task.completed_watch_tracking
      : null)
  );
}

// state served on the wire: taskLiveState phases → working | blocked | done | cancelled | idle.
function liveStateForTask(task) {
  const watch = liveFeedWatchBinding(task);
  if (isClaudeHubTracking(watch)) return 'unknown';
  if (watch?.source_kind === 'claude-desktop-cowork-chrome' && watch.native_source_state !== 'observed') return 'unknown';
  // Codex family, hold-v2 P1: the parent's done is held by a sub-agent whose state no source can read
  // (lib/watch_tracker.js codexSubagentDoneHoldActive / codexWorkChildDoneHoldActive): Unknown, not Working or Done.
  if (task?.watch_tracking?.provider === 'codex' && task.watch_tracking.codex_child_source_state === 'unavailable') return 'unknown';
  const cls = taskLiveState(task);
  if (!cls) return 'idle';
  if (cls.phase === 'unknown') return 'unknown';
  if (cls.phase === 'active') return 'working';
  if (cls.phase === 'needs_input') return 'blocked';
  if (cls.phase === 'done') return 'done';
  if (cls.phase === 'cancelled') return 'cancelled';
  return 'idle';
}

// gate_kind: only for blocked rows. Prefer the kind Orchestra REPORTED (watch_finished.gate_kind,
// born from reportedGateKind in the marker); fall back to computing it from the paused watcher.
function liveGateKind(task, wt) {
  const wf = task.watch_finished;
  if (wf && (wf.gate_kind === 'permission' || wf.gate_kind === 'question' || wf.gate_kind === 'unknown')) {
    return wf.gate_kind;
  }
  const source = task.paused_watch_tracking || wt || null;
  const computed = reportedGateKind(source);
  return computed || 'unknown';
}

function providerKindFallback(wt) {
  return watchTrackingProviderKind(wt);
}

// The `surface` a live-feed row serves: the watched session's frontend. ide_agent/cursor watches carry a
// discovered surface ('cli' | 'desktop' | 'plugin', stamped onto task.surface_kind at link). A plain browser_chat
// watch (ChatGPT, Gemini, Grok, Claude chat) has NO tracking surface (watchTrackingSurfaceKind maps only the
// Claude web surfaces among browser watches) so real browser
// rows served '' and the UI's window-dots accessory (public/live_feed_ui.js, keys on
// surface === 'browser') never rendered — the ui-checks seed (scripts/ui_checks/seed-tableau.js) masked it by hardcoding
// surface_kind (Phase-3 verify-lane findings1 §2). Deriving from the watch KIND here fixes
// already-linked watches with no data migration and without touching task.surface_kind's
// task-board consumers.
//
// task.surface_kind is also the header's platform field. A surface the user chose in "Add Header" stays in it and
// wins. When the field is empty (clearTaskTitle cleared the title block, or an "Add Header" edit arrived without a
// surface_kind), the row serves the same link-time mapping, watchTrackingSurfaceKind, before the raw wt.surface,
// as the provider column already does (providerKindFallback). A header edit therefore cannot change the served
// frontend: Cursor IDE and the Antigravity IDE (raw `ide`) stay 'desktop' instead of serving 'ide', and the Claude
// web, Claude in Chrome and ChatGPT for Chrome watches stay 'browser' instead of their raw tags.
function liveFeedSurface(task, wt) {
  return (
    (task && task.surface_kind) ||
    watchTrackingSurfaceKind(wt) ||
    (wt && typeof wt.surface === 'string' && wt.surface) ||
    (wt && wt.kind === 'browser_chat' ? 'browser' : wt && wt.kind === 'process' ? 'terminal' : '')
  );
}

// Codex and Claude can each persist the final turn text TWICE: once as a terminal `note` and once
// as `stop.text`. The streaming adapters have no look-ahead, so the dedupe happens at assembly:
// drop the LAST note in each generation when its text equals that generation's served stop text.
// Position- and equality-guarded so a mid-run note that resembles the final answer is never dropped.
// Both messages pass through the bounded document clamp. Re-clamping the served stop defensively
// preserves compatibility with older retained notes that used the shorter preview cap.
// Scoped by the caller to providers with this known double-write. AGY deliberately rides completion
// on the final note (empty stop), and other providers keep their native shapes.
function withoutRedundantTerminalNote(events, fullEvents) {
  const groups = new Map();
  for (const ev of fullEvents || []) {
    if (!ev) continue;
    const turn = Number.isInteger(ev.turn_id) ? ev.turn_id : 'current';
    const agent = ev.agent_id == null ? 'primary' : String(ev.agent_id);
    const key = `${turn}:${agent}`;
    const group = groups.get(key) || { stopText: '', lastNote: null };
    if (ev.kind === 'stop' && typeof ev.text === 'string' && ev.text) group.stopText = ev.text;
    else if (ev.kind === 'note') group.lastNote = ev;
    groups.set(key, group);
  }
  const duplicateSeqs = new Set();
  for (const group of groups.values()) {
    if (!group.stopText || !group.lastNote) continue;
    if (
      group.lastNote.text === group.stopText ||
      group.lastNote.text === clampBlock(group.stopText, CAPS.noteText)
    ) {
      duplicateSeqs.add(group.lastNote.seq);
    }
  }
  if (!duplicateSeqs.size) return events;
  const filtered = events.filter((ev) => !(ev && ev.kind === 'note' && duplicateSeqs.has(ev.seq)));
  return filtered.length === events.length ? events : filtered;
}

// Only the source-qualified AGY terminal projection duplicates a final note.
// Legacy empty Stops and child lanes keep their native shapes. Callers invoke
// this only when the owning task is Done; a Working task still needs its note.
function withoutAgyRedundantTerminalNote(events, fullEvents) {
  const latestStops = new Map();
  const turnKey = ev => Number.isInteger(ev.turn_id) ? ev.turn_id : 'current';
  for (const ev of fullEvents || []) if (ev && !ev.agent_id && ev.kind === 'stop') latestStops.set(turnKey(ev), ev);
  const qualified = (fullEvents || []).filter(ev => ev && !ev.agent_id
    && (ev.kind !== 'stop' || (latestStops.get(turnKey(ev)) === ev
      && ev.agy_terminal_text_source === 'agy-native-terminal-planner'
      && typeof ev.text === 'string' && ev.text
      && require('node:crypto').createHash('sha256').update(ev.text).digest('hex') === ev.agy_terminal_text_sha256)));
  const kept = withoutRedundantTerminalNote(qualified, qualified);
  const keepSeqs = new Set(kept.map(ev => ev.seq));
  const removed = new Set(qualified.filter(ev => ev.kind === 'note' && !keepSeqs.has(ev.seq)).map(ev => ev.seq));
  return removed.size ? events.filter(ev => !(ev && !ev.agent_id && ev.kind === 'note' && removed.has(ev.seq))) : events;
}

function parsedToolResponse(body) {
  let response = body && body.tool_response;
  if (typeof response === 'string') {
    try { response = JSON.parse(response); } catch { response = null; }
  }
  return response && typeof response === 'object' ? response : null;
}

function spawnedSubagentFromBody(body) {
  if (!body || rawEventName(body) !== 'PostToolUse' || body.tool_name !== 'spawn_agent') return null;
  const response = parsedToolResponse(body);
  const id = String(response && response.agent_id || '').trim();
  if (!id) return null;
  return {
    id,
    name: String(response.nickname || '').trim(),
    type: String(response.agent_type || '').trim(),
  };
}

// Per-TURN sub-agent scratch, owned by the ring entry (like norm_state) but re-created whenever the
// turn rolls (entry.turn_id changes) so cursor counts / claude roster / deferred child stops never
// span generations. Holds the cross-event state the streaming child-done wiring needs:
//   - pending_stop:    childId → buffered SubagentStop (codex idle-guard, item 4) awaiting the
//                      end-of-fill flush; renewed same-child activity deletes it (yield ≠ done).
//   - committed_stop:  childId → seq of an already-flushed child stop, so a LATER-fill resume can
//                      retract it (replaces_seq) instead of leaving a stale done.
function subagentAux(entry) {
  if (!entry.subagent_aux || entry.subagent_aux.turn_id !== entry.turn_id) {
    entry.subagent_aux = {
      turn_id: entry.turn_id,
      pending_stop: {},
      committed_stop: {},
      desktop_child_restart: new Map(),
      desktop_child_durations: new Map(),
    };
  }
  return entry.subagent_aux;
}

// claude roster carry (item 3a). TASK-scoped (on the entry, NOT the per-turn aux) because claude
// background sub-agents span MULTIPLE parent prompts — a "spawn N agents" turn, then check-in turns
// while they run — and successive Stop.background_tasks[] snapshots (the ONLY claude child-done
// channel) straddle those turn boundaries. A per-turn carry would reset the running-set diff on
// every check-in prompt and never observe a completion. The ring still wipes the per-child `agents[]`
// rows per turn (children belong to one generation), so the roster count is surfaced as the
// task-level `subagent_summary`, which is turn-independent.
function claudeRoster(entry) {
  if (!entry.claude_roster) {
    entry.claude_roster = { prev: null, ids: new Set(), done: 0, peak: 0, single_done_ms: 0 };
  }
  return entry.claude_roster;
}

/**
 * The task-row aggregate sub-agent lane (item 5 + item 3a count-level degrade). Distinct from
 * `agents[]` (per-child rows): it carries only a COUNT + done total for channels that cannot honestly
 * attribute per-child done. Returns null when there is nothing aggregate to report.
 *   - claude → { count, done, attribution, source: claude_roster } — the roster's done COUNT +
 *     timestamps. attribution is 'per_child' when a single roster child ran (the trivial unambiguous
 *     join, ALSO flipped on the agents[] row when it is in the current turn) and 'count' for the
 *     multi-child ambiguous case (disjoint ids; hook children carry no description → no honest
 *     per-child join). The summary is task-scoped so it survives the per-turn ring reset that wipes
 *     agents[] for background sub-agents spanning multiple parent prompts.
 */
function subagentSummary(providerKey, entry, agents) {
  const aux = entry && entry.subagent_aux;
  if (providerKey === 'claude') {
    const roster = entry && entry.claude_roster;
    if (!roster || roster.ids.size < 1) return null;
    return {
      count: Math.max((agents || []).length, roster.ids.size),
      done: roster.done,
      attribution: roster.ids.size === 1 ? 'per_child' : 'count',
      source: 'claude_roster',
    };
  }
  return null;
}

function replacementFiltered(events, fullEvents) {
  const replaced = new Set();
  for (const event of fullEvents || events || []) {
    if (event && Number.isFinite(event.replaces_seq)) replaced.add(event.replaces_seq);
  }
  if (!replaced.size) return events;
  return (events || []).filter((event) => event && !replaced.has(event.seq));
}

function primaryEvents(events) {
  return (events || []).filter((event) => event && !event.agent_id);
}

function eventsForAgent(events, agentId) {
  return (events || []).filter((event) => event && event.agent_id === agentId);
}

// An independently observed new query to one child lane: its parent's own instruction ('child'), or a turn the
// native app itself opened in that lane ('native_system': a Grok 2.0.9 sub-agent woken by its own finished
// background shell, lib/grok_unified_live_adapter.js promptRow). Either starts a new child episode (hold-v2: a
// sub-agent woken again is in flight again); only the board's label differs.
function isNewChildQuery(event) {
  return event.kind === 'prompt' && event.native_child_query === true
    && (event.prompt_origin === 'child' || event.prompt_origin === 'native_system')
    && event.native_child_query_state_reset !== false;
}

function agentStateFromEvents(events, observedState, observation = {}) {
  // A killed/drained child is observed as 'cancelled' (SubagentFeedParity decision 7) — a terminal
  // pass-through of the observed state, no event re-interpretation (a trailing stop must NOT re-read
  // it as 'done', an open gate must NOT re-read it as 'blocked'). No new detection here.
  if (observedState === 'cancelled') return 'cancelled';
  let state = observedState || 'working';
  // A terminal observation may be newer than retained rows. Only its own later,
  // clock-qualified tool start can reopen this child; trailing results/notes cannot.
  const eventClock = event => Number.isFinite(event.abs_ms) && event.abs_ms > 0 ? event.abs_ms
    : Number.isFinite(observation.t0_abs_ms) && observation.t0_abs_ms > 0 && Number.isFinite(event.t) && event.t >= 0
      ? observation.t0_abs_ms + event.t : null;
  let terminalAt = observedState === 'done' && Number.isFinite(observation.last_ms) && observation.last_ms > 0
    ? observation.last_ms : null;
  const unclockedTerminal = observedState === 'done' && terminalAt == null;
  const linkedAt = Date.parse(observation.linked_at || '');
  let openGate = false;
  const asyncGates = new Set();
  const settledAsyncGates = new Set();
  for (const event of events || []) {
    if (!event) continue;
    if (event.async_question && event.gate_id) {
      if (event.kind === 'gate_open' && !settledAsyncGates.has(event.gate_id)) asyncGates.add(event.gate_id);
      else if (event.kind === 'gate_answered' || event.async_question_closed) {
        asyncGates.delete(event.gate_id);
        settledAsyncGates.add(event.gate_id);
      }
      continue;
    }
    if (isNewChildQuery(event)) {
      // An independently observed new query supersedes the prior child episode.
      // This is not evidence that its old gate was answered.
      const queryAt = Number.isFinite(event.abs_ms) ? event.abs_ms
        : Number.isFinite(observation.t0_abs_ms) && Number.isFinite(event.t) ? observation.t0_abs_ms + event.t : null;
      if (observedState !== 'done' || !Number.isFinite(observation.last_ms)
        || Number.isFinite(queryAt) && queryAt > observation.last_ms) { state = 'working'; openGate = false; }
    } else if (event.kind === 'prompt' && typeof event.code_task_generation_start === 'string' && /^\d{1,20}$/.test(event.code_task_generation_start)) {
      // Claude Code in the browser: a background agent the worker started again (a woken generation or a SendMessage resume,
      // joined by the native task records) is in flight from that generation's own start until its own stop row (hold-v2,
      // Kaj 2026-11-09: a sub-agent is in flight until it hands back, each hand-back by the same rule), not done by an earlier
      // generation's stop. A terminal observation newer than the start still wins, as for an independent child query.
      const startAt = eventClock(event);
      if (observedState !== 'done' || !Number.isFinite(observation.last_ms)
        || Number.isFinite(startAt) && startAt > observation.last_ms) { state = 'working'; openGate = false; }
    } else if (event.kind === 'gate_open') openGate = true;
    else if (event.kind === 'gate_answered') openGate = false;
    // T24: a `stop` closes the gate FOR STATE PURPOSES too — an agent that stopped is not waiting on
    // anyone. Codex answers a child's permission gate with no resolve hook of its own: the answer is
    // INFERRED from the gated tool's PostToolUse while the normalizer's pendingGate survives
    // (live_turn_normalizer.js:606), and a child's own mid-turn UserPromptSubmit wipes that scratch
    // (:527 → newPromptText → wipeScratch :248). So a real codex child that answered every gate can
    // still carry a `gate_open` the feed will never see closed (wb-05 row_2 child 01a0793c…: 3 gates
    // opened, 2 answered, then its own SubagentStop) — and the openGate return below overrode the
    // recorded stop→done fold, serving it `blocked` with `done_ms: null` against a ring that had
    // already observed it done. This is ORDER-AWARE, not a blanket "a stop anywhere wins": a stop
    // that PRECEDES a later gate_open leaves that later gate open, so a child blocked after a
    // previous turn's stop still reads blocked.
    else if (event.kind === 'tool_start' && state === 'done') {
      const at = eventClock(event);
      if (!unclockedTerminal && Number.isFinite(at) && Number.isFinite(terminalAt) && at > terminalAt
        && Number.isFinite(observation.now_ms) && at <= observation.now_ms
        && (!Number.isFinite(linkedAt) || at > linkedAt)
        && (!observation.id || event.agent_id === observation.id)) state = 'working';
    } else if (event.kind === 'stop') {
      const at = eventClock(event);
      if (Number.isFinite(at)) terminalAt = Math.max(terminalAt || 0, at);
      state = 'done'; openGate = false;
    }
  }
  // A cancelled child is TERMINAL-BUT-NOT-DONE (SubagentFeedParity decision 7 / CancelledState
  // contract): the killed/drained observation (ring.observeSubagent state:'cancelled') is sticky
  // — a trailing stop must not flip it green-done, and it carries no needs_input, so an open gate
  // cannot re-block it. So cancelled wins over both the stop→done fold above and the openGate below.
  if (observedState === 'cancelled') return 'cancelled';
  // A Stop hook can precede the authoritative native turn completion. Async
  // cards close only on their identified answer or native closure note, never
  // because another tool, timer, or unrelated gate completed.
  return openGate || asyncGates.size ? 'blocked' : state;
}

// These events are already restricted to one exact child lane. An answered
// identified card cannot move that child's waiting clock to a different card.
// The lane's own gates still open: not answered, not closed, not ended by its stop or new query.
// firstLegacy (parent row only): ID-less requests share one entry; keep the episode's first, never a later one.
function pendingChildGates(events, firstLegacy = false) {
  const pending = new Map(), settledAsync = new Set();
  const keyFor = event => {
    if (event.async_question && typeof event.gate_id === 'string' && event.gate_id) return 'async:' + event.gate_id;
    if (typeof event.claude_question_tool_use_id === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(event.claude_question_tool_use_id))
      return 'claude:' + JSON.stringify([event.agent_id || '', event.claude_question_tool_use_id]);
    return 'legacy';
  };
  for (const event of events || []) {
    if (event.kind === 'gate_open') {
      const key = keyFor(event);
      if (key && !settledAsync.has(key) && !(firstLegacy && key === 'legacy' && pending.has(key))) pending.set(key, event);
    } else if (event.kind === 'gate_answered' || event.async_question_closed || event.claude_question_closed) {
      const key = event.async_question_closed && event.gate_id ? 'async:' + event.gate_id : keyFor(event);
      if (key) { pending.delete(key); if (key.startsWith('async:')) settledAsync.add(key); }
    } else if (event.kind === 'stop' || isNewChildQuery(event)) {
      // Existing child state semantics: independent async cards close only on
      // their own answer/closure, while a stopped/new legacy episode ends its gate.
      for (const key of pending.keys()) if (!key.startsWith('async:')) pending.delete(key);
    }
  }
  return [...pending.values()];
}
function pendingChildWaitingGate(events, firstLegacy = false) {
  const gates = pendingChildGates(events, firstLegacy);
  if (gates.some(event => !Number.isFinite(event.t) || event.t < 0)) return null;
  return gates.sort((a, b) => a.t - b.t || a.seq - b.seq)[0] || null;
}

function lifecycleForEvents(events, state, t0AbsMs, nowMs, fallback = {}) {
  let toolStarts = 0;
  let toolEnds = 0;
  let model = null;
  let modelCleared = false;
  let modelSource = null;
  let modelLabel = null;
  let cwd = null;
  let remoteHost = null;
  let effort = null;
  let effortMetadata = null;
  let effortCleared = false;
  let effortModel = '';
  let requestedEffort = null;
  let lastStop = null;
  let lastPromptText = '';
  for (const event of events || []) {
    if (!event) continue;
    if (event.kind === 'tool_start' || event.kind === 'tool_end') {
      if (event.kind==='tool_start') toolStarts += 1;
      else toolEnds += 1;
    }
    else if (event.kind === 'meta') {
      if (typeof event.requested_effort === 'string' && event.requested_effort.trim()
        && event.requested_effort_semantics === 'native-stated-requested-child-effort-option'
        && event.requested_effort_source === 'native-own-Task-model-selector-and-firstparty-catalog') {
        requestedEffort = {
          requested_effort: event.requested_effort,
          requested_effort_label: event.requested_effort_label,
          requested_effort_source: event.requested_effort_source,
          requested_effort_semantics: event.requested_effort_semantics,
          requested_effort_provenance: event.requested_effort_provenance
        };
      }
      if (event.model_cleared === true) { model = null; modelCleared = true; modelSource = null; modelLabel = null; }
      else if (event.model) { model = event.model; modelCleared = false; modelSource = event.model_source || null; modelLabel = event.model_label || null; }
      if (event.cwd) cwd = event.cwd;
      if (typeof event.remote_host === 'string' && event.remote_host.trim()) remoteHost = event.remote_host.trim();
      // effort: the reasoning-effort knob, where the platform states one. Sub-agent children carry
      // it (codex worker-rollout turn_context.effort, a claude child's sibling meta.json
      // reasoning_effort); on the PARENT lane it arrives from grok's summary.json reasoning_effort
      // and a codex rollout's turn_context (cold open, and every live turn through the notes/Work
      // tails — U10). A turn that states none falls back to the task's last stated value
      // (fallback.effort, see carriedEffort). Platforms that state no effort leave it null —
      // absent-honest, never a default.
      // A later row naming a DIFFERENT model with no effort ends the earlier level: the status line
      // never pairs a new model with another model's effort (U10 model switch).
      if (event.effort) {
        effort = event.effort;
        effortMetadata = (event.effort_semantics === 'native-configured-child-reasoning-effort'
          && event.effort_source === 'native-owned-child-model-config')
          && typeof event.effort_label === 'string' && event.effort_label.trim()
          ? { effort_source: event.effort_source, effort_semantics: event.effort_semantics,
            effort_label: event.effort_label, effort_provenance: event.effort_provenance }
          // ChatGPT Chat/Work cloud: the app's picker wording for this row's own (model, effort token), from its model
          // catalog (lib/chatgpt_server_conversation_feed.js); it travels only with the effort the same row states.
          : event.effort_label_source === 'chatgpt-model-catalog-intelligence-preset'
            && typeof event.effort_label === 'string' && event.effort_label.trim()
            ? { effort_label: event.effort_label, effort_label_source: event.effort_label_source } : null;
        effortCleared = false;
        effortModel = effortModelKey(event.model) || effortModelKey(model);
      } else if (event.effort_cleared === true || event.model_cleared === true && effortMetadata) {
        effort = null;
        effortMetadata = null;
        effortCleared = true;
        effortModel = '';
      } else if (effort && effortModelSwitched(event.model, effortModel)) {
        effort = null;
        effortMetadata = null;
        effortModel = '';
      }
    } else if (event.kind === 'stop') lastStop = event;
    else if (event.kind === 'prompt') lastPromptText = event.text || '';
  }
  // t0 = 0 means "no clock was ever established" (a timestamp-less artifact — see recordMs in
  // live_feed_provider_backfill.js and the clock-less branch in live_turn_ring.append). Unknown
  // stays unknown: elapsed_ms is null and the pill renders no timer, rather than the
  // "496394:27:15" a record index used to produce once it reached `now - t0`.
  // NOTE deliberately no epoch FLOOR here: banked replays legitimately drive this with relative
  // t_ms (see tests/subagent_livefeed_recordings.js stubHookLog), so magnitude proves nothing.
  let elapsedMs = null;
  // AGY: a Stop forwarded by the current hook script carries the hook process's own wall clock
  // (agy_hook_source_observed_ms). A Done turn opened by its native prompt (t0 = the transcript
  // USER_INPUT created_at, written on the same execution host) ends at that stamp rather than at
  // Orchestra's receipt, so the turn interval uses one host's clocks (also over SSH) and equals
  // stamp(Stop PAYLOAD) - USER_INPUT created_at exactly. Unstamped Stops (older installed script)
  // keep the receipt clock (lastStop.t). No other provider states this field.
  const agyStopClockMs = t0AbsMs && state === 'done' && lastStop && lastPromptText
    && Number.isSafeInteger(lastStop.agy_hook_source_observed_ms) && lastStop.agy_hook_source_observed_ms >= t0AbsMs
    ? lastStop.agy_hook_source_observed_ms : null;
  if (t0AbsMs) {
    const observedEnd = Number.isFinite(fallback.observed_finished_ms)
      && fallback.observed_finished_ms >= t0AbsMs && fallback.observed_finished_ms <= nowMs
      ? fallback.observed_finished_ms : null;
    const observedCancelled = Number.isFinite(fallback.observed_cancelled_ms)
      && fallback.observed_cancelled_ms >= t0AbsMs && fallback.observed_cancelled_ms <= nowMs
      ? fallback.observed_cancelled_ms : null;
    // Parent cancellation has no completed Stop. Freeze at this binding's existing server-observed
    // clear clock, not the native interrupt timestamp; an unavailable terminal clock stays unknown.
    elapsedMs = state === 'cancelled' && Object.hasOwn(fallback, 'observed_cancelled_ms')
      ? (observedCancelled == null ? null : observedCancelled - t0AbsMs)
      : agyStopClockMs != null ? agyStopClockMs - t0AbsMs
      : state === 'done' && lastStop ? lastStop.t
      : state === 'done' && observedEnd != null ? observedEnd - t0AbsMs : Math.max(0, nowMs - t0AbsMs);
  }
  return {
    elapsed_ms: elapsedMs,
    // A tracked terminal process has a clock the turn ring cannot give it — see processElapsedMs.
    // The pill displays this separately from the turn and its event offsets.
    process_elapsed_ms: Number.isFinite(fallback.process_elapsed_ms) ? fallback.process_elapsed_ms : null,
    ...(agyStopClockMs != null && state === 'done' ? { elapsed_source: 'agy-hook-process-stop-clock' } : {}),
    ...(t0AbsMs && state === 'done' && !lastStop && Number.isFinite(fallback.observed_finished_ms)
      && fallback.observed_finished_ms >= t0AbsMs && fallback.observed_finished_ms <= nowMs
      ? { elapsed_source: 'orchestra-observed-completion' } : {}),
    tool_count: Math.max(toolStarts, toolEnds),
    model: model || (modelCleared ? null : fallback.model) || null,
    ...(modelSource ? { model_source: modelSource, model_label: modelLabel } : {}),
    cwd: fallback.cwd || cwd || null,
    // Parent bindings (including an explicit local/null host) win; child calls have no fallback.
    remote_host: Object.hasOwn(fallback, 'remote_host') ? fallback.remote_host || null : remoteHost,
    effort: effort || (effortCleared ? null : fallback.effort) || null,
    ...(effort && effortMetadata || {}),
    ...(requestedEffort || {}),
    prompt_preview: fallback.prompt_preview || lastPromptText || '',
    stop_text: state === 'done' && lastStop && lastStop.text ? lastStop.text : null,
    waiting_since: fallback.waiting_since || null,
  };
}

const GEMINI_OBSERVED_COMPLETION = 'gemini-browser-observed-completion';

function geminiObservedCompletion(watch, snap, events, nowMs) {
  const started = snap.t0_abs_ms, linked = Date.parse(watch.linked_at || '');
  if (watch.stream_optin !== true || !Number.isSafeInteger(watch.tab_id) || watch.tab_id <= 0
    || !Number.isSafeInteger(started) || !Number.isFinite(linked) || linked <= 0
    || started < linked || started > nowMs) return null;
  // A primary snapshot already holds the current ring turn. Exported rows can
  // also state their own turn ID, and that explicit identity must agree.
  const sameTurn = e => e.turn_id == null || e.turn_id === snap.turn_id;
  const owned = e => sameTurn(e) && !e.manual && e.source !== 'manual'
    && e.browser_stream_provider === 'gemini' && e.browser_stream_conversation_id === watch.conversation_id
    && e.browser_stream_tab_id === watch.tab_id;
  const prompts = events.filter(e => e.kind === 'prompt' && sameTurn(e));
  const stops = events.filter(e => e.kind === 'stop' && sameTurn(e));
  if (prompts.length !== 1 || stops.length !== 1) return null;
  const [prompt] = prompts, [stop] = stops;
  const { gemini_dom_query_id: query, gemini_dom_response_id: response } = stop;
  const binding = browserStreamBinding(watch), epoch = stop.browser_stream_epoch;
  if (!owned(prompt) || !owned(stop) || !/^r_[a-f0-9]{16}$/.test(query || '') || !/^rc_[a-f0-9]{16}$/.test(response || '')
    || prompt.prompt_time_basis !== 'ingestion' || prompt.browser_stream_content !== true || prompt.browser_stream_revoked === true
    || !/^[A-Za-z0-9_-]{8,100}:(?:0|[1-9]\d{0,15})$/.test(epoch || '') || epoch !== prompt.browser_stream_epoch
    || stop.browser_turn_id !== 'gemini-dom:' + query || stop.browser_stream_binding !== binding
    || !Number.isSafeInteger(prompt.seq) || !Number.isSafeInteger(stop.seq) || prompt.seq >= stop.seq
    || !Number.isSafeInteger(stop.t) || stop.t < 0 || started + stop.t > nowMs) return null;

  const endpoints = { opening_seq: prompt.seq, terminal_seq: stop.seq, started_ms: started, terminal_offset_ms: stop.t,
    body_source_epoch: epoch, native_query_id: query, native_response_id: response };
  if (stop.browser_stream_content === true && stop.browser_stream_revoked !== true) {
    return prompt.t === 0 && prompt.browser_stream_binding === binding && prompt.browser_turn_id === stop.browser_turn_id
      && prompt.gemini_dom_query_id === query && prompt.gemini_dom_response_id === response ? endpoints : null;
  }

  // The retained prompt can replace that same DOM turn without becoming its clock.
  // Its selected reply and original body epoch must still agree with the redacted DOM Stop.
  const retained = geminiHistoryBinding(watch);
  const selectedHistory = e => owned(e) && e.history_only === true && e.lifecycle_available === false
    && e.browser_stream_content === true && e.browser_stream_revoked !== true && e.browser_stream_binding === retained
    && e.browser_stream_epoch === epoch && e.browser_turn_id === 'gemini-history:' + query + ':' + response
    && e.gemini_native_query_id === query && e.gemini_native_response_id === response;
  const sameRead = e => e.gemini_history_source_epoch === prompt.gemini_history_source_epoch
    && e.gemini_history_request_id === prompt.gemini_history_request_id
    && e.gemini_history_request_sequence === prompt.gemini_history_request_sequence
    && e.gemini_history_generation_sequence === prompt.gemini_history_generation_sequence
    && e.gemini_history_request_started_at === prompt.gemini_history_request_started_at;
  return stop.browser_stream_revoked === true && stop.browser_stream_content === false
    && prompt.t === null && prompt.clock_source === 'retained-history-without-native-clock'
    && selectedHistory(prompt) && typeof prompt.gemini_history_source_epoch === 'string' && !!prompt.gemini_history_source_epoch
    && /^\d{1,30}$/.test(prompt.gemini_history_request_id || '')
    && Number.isSafeInteger(prompt.gemini_history_request_sequence) && prompt.gemini_history_request_sequence > 0
    && Number.isSafeInteger(prompt.gemini_history_generation_sequence) && prompt.gemini_history_generation_sequence >= 0
    && Number.isFinite(prompt.gemini_history_request_started_at) && prompt.gemini_history_request_started_at > 0
    && events.some(e => e.kind === 'note' && !e.question_source && e.gemini_native_final === true
      && selectedHistory(e) && sameRead(e)) ? endpoints : null;
}

function projectParentElapsed(lifecycle, state, elapsedMs, source, nowMs, eventStartMs) {
  // The activity register compares its clock with the ring's event offsets.
  // A parent interval can start earlier without moving any of those events.
  if (state === 'working' && eventStartMs > 0 && Number.isFinite(eventStartMs)) {
    const eventElapsedMs = Math.max(0, nowMs - eventStartMs);
    if (eventElapsedMs !== elapsedMs) lifecycle.event_elapsed_ms = eventElapsedMs;
    else delete lifecycle.event_elapsed_ms;
  }
  lifecycle.elapsed_ms = elapsedMs;
  lifecycle.elapsed_source = source;
}

// ChatGPT Work local lanes (lib/live_feed_work_rollout.js workChildOwnMetadata, same tag): the worker's
// OWN turn records state its cwd (turn_context), its context reading (token_count) and its reported turn
// interval (task_complete.duration_ms). Only rows with that tag, this lane's id and an own turn count; the
// root's cwd, context and clock never stand in, and a lane with no tagged cwd row serves cwd null. A
// reported interval stands only while its turn is the lane's newest own turn.
const WORK_CHILD_METADATA_SOURCE = 'work-native-own-child-rollout';
function applyWorkChildOwnMetadata(lifecycle, events, childId) {
  const mine = (events || []).filter(e => e && e.agent_id === childId && typeof e.work_child_turn === 'string' && e.work_child_turn);
  const own = mine.filter(e => e.kind === 'meta' && e.work_child_metadata_source === WORK_CHILD_METADATA_SOURCE);
  const cwdRow = own.findLast(e => e.work_child_metadata_record === 'turn_context' && typeof e.cwd === 'string' && e.cwd.startsWith('/'));
  lifecycle.cwd = cwdRow ? cwdRow.cwd : null;
  if (cwdRow) lifecycle.cwd_provenance = { source: WORK_CHILD_METADATA_SOURCE, native_record: 'turn_context',
    child_thread_id: childId, child_turn_id: cwdRow.work_child_turn, stated_at: cwdRow.work_child_metadata_stated_at };
  const usageRow = own.findLast(e => e.work_child_metadata_record === 'token_count' && e.usage && typeof e.usage === 'object');
  const usage = usageRow && usageRow.usage.source === 'codex-rollout' ? normalizeUsage({
    context_used_tokens: usageRow.usage.context_used_tokens, context_window_tokens: usageRow.usage.context_window_tokens,
    source: usageRow.usage.source, stated_at: usageRow.usage.stated_at }) : null;
  if (usage && (usage.context_used_tokens != null || usage.context_window_tokens != null)) {
    lifecycle.usage = usage;
    lifecycle.usage_provenance = { source: WORK_CHILD_METADATA_SOURCE, native_record: 'token_count',
      child_thread_id: childId, child_turn_id: usageRow.work_child_turn };
  }
  const latestTurn = mine.at(-1)?.work_child_turn || '';
  const durationRow = own.findLast(e => e.work_child_metadata_record === 'task_complete');
  const provenance = durationRow?.reported_turn_duration_provenance;
  if (durationRow && durationRow.work_child_turn === latestTurn
    && Number.isSafeInteger(durationRow.reported_turn_duration_ms) && durationRow.reported_turn_duration_ms >= 0
    && durationRow.reported_turn_duration_source === 'native-own-child-reported-turn-duration'
    && durationRow.reported_turn_duration_semantics === 'native-reported-turn-interval'
    && provenance && provenance.source === WORK_CHILD_METADATA_SOURCE && provenance.child_thread_id === childId
    && provenance.child_turn_id === durationRow.work_child_turn) {
    lifecycle.reported_turn_duration_ms = durationRow.reported_turn_duration_ms;
    lifecycle.reported_turn_duration_source = durationRow.reported_turn_duration_source;
    lifecycle.reported_turn_duration_semantics = durationRow.reported_turn_duration_semantics;
    lifecycle.reported_turn_duration_provenance = { ...provenance };
  }
}

// ChatGPT Work cloud lanes (lib/chatgpt_server_conversation_feed.js, same tag): the child's OWN turn record (the app's
// cached flora subagent turns entry, read once the owner opened the child in the Subagents panel) states its turn duration
// (durationMs). Only this lane's completed stop row carrying that record's final response states it; it is the lane's
// reported turn interval beside its elapsed, which stays the parent spawn-record interval (neither replaces the other).
// The provenance says how that record was read. The app's cached entry: `observed_at`, the entry's Date (what an
// independent read of the same entry states). Orchestra's own live read of a child that outlived its parent's turn (the stop
// row's child_end_source CHILD_END_LIVE_SOURCE; lib/chatgpt_subagent_turns_live.js): `read: 'live'` instead, and no
// observed_at: that read's Date is Orchestra's own request's, kept on the stop row (child_final_observed_at), and any other
// read of the record is another request with another Date, so the provenance names only the record (2026-11-29).
const WORK_CLOUD_CHILD_TURNS_SOURCE = 'chatgpt-work-cloud-subagent-turns';
const { CHILD_END_LIVE_SOURCE: WORK_CLOUD_CHILD_END_LIVE_SOURCE } = require('./chatgpt_server_conversation_cache');
// Claude Code in the browser: a lane's own context reading and Agent-invocation interval (lib/browser_code_displayed_items.js).
const { CHILD_SOURCE: CODE_BROWSER_CHILD_SOURCE } = require('./browser_code_displayed_items');
const isChatGptWorkCloudWatch = wt => isChatGptServerTracking(wt) && wt.surface === 'chatgpt-work-cloud';
function applyWorkCloudChildTurn(lifecycle, events, childId) {
  const row = (events || []).findLast(e => e && e.kind === 'stop' && e.agent_id === childId
    && e.child_final_source === WORK_CLOUD_CHILD_TURNS_SOURCE && typeof e.child_final_observed_at === 'string');
  if (!row || !Number.isSafeInteger(row.child_final_duration_ms) || row.child_final_duration_ms < 0) return;
  const live = row.child_end_source === WORK_CLOUD_CHILD_END_LIVE_SOURCE;
  lifecycle.reported_turn_duration_ms = row.child_final_duration_ms;
  lifecycle.reported_turn_duration_source = 'native-own-child-reported-turn-duration';
  lifecycle.reported_turn_duration_semantics = 'native-reported-turn-interval';
  lifecycle.reported_turn_duration_provenance = { source: WORK_CLOUD_CHILD_TURNS_SOURCE, native_record: 'flora-subagent-thread-turn',
    ...(live ? { read: 'live' } : {}), child_thread_id: childId,
    child_turn_id: typeof row.child_final_turn_id === 'string' ? row.child_final_turn_id : '',
    ...(live ? {} : { observed_at: row.child_final_observed_at }) };
}

// A lane's OWN folder, context reading and natively reported turn interval from a platform producer
// (displayed claims child_location_context / child_duration, 2026-10-26). Codex Desktop / CLI: the worker
// rollout's own turn records (lib/live_feed_codex_notes.js codexChildOwnMetadataFromRecords). Grok CLI
// and AGY app/CLI name their own sources; a platform whose producer states nothing serves its
// lanes no folder, context or interval from here (never another source's or the root's). Each value
// rides on a meta row under child_own_* keys, tagged with the watch platform's source and naming its child;
// nothing else folds those keys into a lifecycle. Only rows with this platform's tag whose lane and named
// child are both this lane count: the root's cwd, context and clock never stand in, and a lane with no own
// folder row serves cwd null. A reported interval stands only while its turn is the lane's newest own turn
// (a re-engaged lane withdraws it until the new turn completes). The rows never start the lane's elapsed clock.
const CHILD_OWN_METADATA_SOURCES = Object.freeze({
  codex: 'codex-native-own-child-rollout',
  'codex-desktop': 'codex-native-own-child-rollout',
  'grok-cli': 'grok-native-own-child-session',
  'agy-app': 'agy-native-own-child-conversation',
  'agy-cli': 'agy-native-own-child-conversation',
});
function childOwnMetadataSource(wt) {
  const platform = wt ? platformIdForWatch(wt) : '';
  return Object.hasOwn(CHILD_OWN_METADATA_SOURCES, platform) ? CHILD_OWN_METADATA_SOURCES[platform] : '';
}
const isChildOwnMetadataRow = e => !!e && e.kind === 'meta' && typeof e.child_own_metadata_source === 'string';
// An SSH lane's own rows name the host their native sources live on (child_own_host; lib/agy_child_own_metadata.js):
// '' for a row that names none, null for a row naming anything but a valid ssh host (never served).
const childOwnHostOf = e => (!Object.hasOwn(e, 'child_own_host') ? ''
  : typeof e.child_own_host === 'string' && e.child_own_host.length <= 255 && e.child_own_host[0] !== '-'
    && /^[A-Za-z0-9._-]+(?:@[A-Za-z0-9._-]+)?$/.test(e.child_own_host) ? e.child_own_host : null);
function applyChildOwnMetadata(lifecycle, events, childId, source) {
  const own = (events || []).filter(e => isChildOwnMetadataRow(e) && e.agent_id === childId && e.child_own_thread_id === childId
    && e.child_own_metadata_source === source
    && typeof e.child_own_metadata_record === 'string' && e.child_own_metadata_record
    && typeof e.child_own_metadata_stated_at === 'string' && Number.isFinite(Date.parse(e.child_own_metadata_stated_at))
    && e.manual !== true && e.source !== 'manual' && childOwnHostOf(e) !== null);
  const turnOf = e => (typeof e.child_own_turn === 'string' ? e.child_own_turn : '');
  // A value read on an SSH host is bound to it (a folder there is a path on that host, never a local one).
  const provenanceOf = row => ({ source, native_record: row.child_own_metadata_record, child_thread_id: childId,
    ...(turnOf(row) ? { child_turn_id: turnOf(row) } : {}), stated_at: row.child_own_metadata_stated_at,
    ...(childOwnHostOf(row) ? { host: childOwnHostOf(row), execution_route: 'ssh' } : {}) });
  const cwdRow = own.findLast(e => typeof e.child_own_cwd === 'string' && e.child_own_cwd.startsWith('/')
    && Buffer.byteLength(e.child_own_cwd) <= 4096 && !/[\x00-\x1f\x7f]/.test(e.child_own_cwd));
  lifecycle.cwd = cwdRow ? cwdRow.child_own_cwd : null;
  if (cwdRow) lifecycle.cwd_provenance = provenanceOf(cwdRow);
  else delete lifecycle.cwd_provenance;
  const usageRow = own.findLast(e => e.child_own_usage && typeof e.child_own_usage === 'object' && !Array.isArray(e.child_own_usage));
  const usage = usageRow ? normalizeUsage({ context_used_tokens: usageRow.child_own_usage.context_used_tokens,
    context_window_tokens: usageRow.child_own_usage.context_window_tokens, source: usageRow.child_own_usage.source,
    stated_at: usageRow.child_own_usage.stated_at }) : null;
  if (usage && (usage.context_used_tokens != null || usage.context_window_tokens != null)) {
    lifecycle.usage = usage;
    lifecycle.usage_provenance = provenanceOf(usageRow);
  }
  // The lane's own model statement (AGY: the child's conversation DB, lib/agy_child_own_metadata.js) fills a lane
  // whose model no other source states, e.g. a finished child after a restart, whose live hook statement is gone.
  const modelRow = own.findLast(e => e.child_own_model && typeof e.child_own_model === 'object' && !Array.isArray(e.child_own_model)
    && typeof e.child_own_model.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(e.child_own_model.model));
  if (modelRow && !lifecycle.model) {
    lifecycle.model = modelRow.child_own_model.model;
    const effort = modelRow.child_own_model.effort;
    if (!lifecycle.effort && typeof effort === 'string' && /^[a-z][a-z-]{0,31}$/.test(effort)) lifecycle.effort = effort;
    lifecycle.model_provenance = provenanceOf(modelRow);
  }
  // A nested lane's parent link (its own header, codexChildParentLinkRow) names no turn: it never decides the newest one.
  const turnRows = own.filter(e => !(source === CHILD_OWN_METADATA_SOURCES.codex && e.child_own_metadata_record === 'session_meta'));
  const latestTurn = turnRows.length ? turnOf(turnRows.at(-1)) : '';
  const durationRow = own.findLast(e => Object.hasOwn(e, 'reported_turn_duration_ms'));
  const provenance = durationRow && durationRow.reported_turn_duration_provenance;
  if (durationRow && turnOf(durationRow) === latestTurn
    && Number.isSafeInteger(durationRow.reported_turn_duration_ms) && durationRow.reported_turn_duration_ms >= 0
    && durationRow.reported_turn_duration_source === 'native-own-child-reported-turn-duration'
    && durationRow.reported_turn_duration_semantics === 'native-reported-turn-interval'
    && provenance && typeof provenance === 'object' && !Array.isArray(provenance) && provenance.source === source
    && provenance.child_thread_id === childId && (provenance.child_turn_id || '') === turnOf(durationRow)) {
    lifecycle.reported_turn_duration_ms = durationRow.reported_turn_duration_ms;
    lifecycle.reported_turn_duration_source = durationRow.reported_turn_duration_source;
    lifecycle.reported_turn_duration_semantics = durationRow.reported_turn_duration_semantics;
    lifecycle.reported_turn_duration_provenance = { ...provenance };
  }
}

// A Codex lane nested under another lane of the same row (a sub-agent's own sub-agent; hold-v2 "Nested sub-agents"): the
// parent its own header names (lib/live_feed_codex_notes.js codexChildLineage / codexChildParentLinkRow), served as the
// lane's parent_agent_id only while that parent is itself a lane of this row, with the header's own provenance. A lane of
// the watched root names no parent here (the row is its parent). The same contract serves a Grok 2.0.9 nested lane: its
// own first user message "subagent-task-<the spawning lane's Task call id>" (lib/grok_unified_live_adapter.js).
const CHILD_OWN_PARENT_RECORDS = Object.freeze({
  [CHILD_OWN_METADATA_SOURCES.codex]: 'session_meta',
  [CHILD_OWN_METADATA_SOURCES['grok-cli']]: 'subagent-task-link',
});
function codexOwnParentLink(events, childId, source, laneIds) {
  const record = Object.hasOwn(CHILD_OWN_PARENT_RECORDS, source) ? CHILD_OWN_PARENT_RECORDS[source] : '';
  if (!record) return null;
  const row = (events || []).findLast(e => isChildOwnMetadataRow(e) && e.agent_id === childId && e.child_own_thread_id === childId
    && e.child_own_metadata_source === source && e.child_own_metadata_record === record
    && typeof e.child_own_metadata_stated_at === 'string' && Number.isFinite(Date.parse(e.child_own_metadata_stated_at))
    && e.manual !== true && e.source !== 'manual' && childOwnHostOf(e) === ''
    && typeof e.child_own_parent_thread_id === 'string' && e.child_own_parent_thread_id && e.child_own_parent_thread_id !== childId);
  if (!row || !laneIds.has(row.child_own_parent_thread_id)) return null;
  return { parent: row.child_own_parent_thread_id, provenance: { source, native_record: record, child_thread_id: childId,
    parent_thread_id: row.child_own_parent_thread_id, stated_at: row.child_own_metadata_stated_at } };
}

/**
 * The hook rows a cold-open history rebuild already covers (they are skipped, not replayed): every
 * row up to the newest rebuilt row's time plus a 2 s grace for late deliveries.
 *
 * A Codex rebuild can leave out its last turn because that turn has not produced any model output
 * yet (lib/live_feed_provider_backfill.js createCodexRolloutParser; `withheldFromMs` is when that
 * turn began). That turn's hooks are then NOT covered: the grace stops at the first PARENT prompt
 * hook after the newest rebuilt row, and never reaches the withheld turn's start. Otherwise a
 * follow-up sent within 2 s of the previous stop would lose its prompt — its UserPromptSubmit is
 * the only source of that prompt until the model answers. A SUB-AGENT's prompt hook does not end
 * the range: Desktop child hooks carry the parent session id (with their own agent_id), and ending
 * there would replay the parent's own late hooks, such as its Stop, a second time.
 */
// A rebuilt tool call is not a permission/question observation. Preserve an
// unresolved current-query hook gate unless the rebuilt current query actually
// represents its request. This uses native query identity and source order, not
// another delivery-time tolerance. Completed history stays completed; its old
// hooks are not replayed to manufacture a current gate or duplicate tool counts.
function currentClaudeHistoryPrompt(nativeEvents, wt) {
  if (!Array.isArray(nativeEvents) || providerLogKey(wt) !== 'claude') return null;
  const prompt = nativeEvents.findLast(e => e?.kind === 'prompt' && !e.agent_id);
  const proof = prompt && require('./live_feed_provider_backfill').claudeNativeHumanPromptEvidence(prompt);
  const host = '';
  return proof && proof.session_id === wt.session_id && proof.source_host === host ? prompt : null;
}

function uncoveredCurrentHookGate(rows, nativeEvents, wt) {
  if (!Array.isArray(nativeEvents)) return null;
  const prompt = currentClaudeHistoryPrompt(nativeEvents,wt);
  if (!prompt) return null;
  const current = nativeEvents.slice(nativeEvents.indexOf(prompt));
  if (current.some(e => e.kind === 'stop' && !e.agent_id)) return null;
  const provider = providerLogKey(wt), scratch = {}, pending = new Map();
  let query = null;
  const gateKey = e => e.claude_question_tool_use_id || e.gate_id || e.gate_kind || '';
  for (const row of rows) {
    if (!row?.body || subagentIdentityFromBody(row.body) || !rawEventMatchesWatch(provider,row.body,wt)) continue;
    const name = rawEventName(row.body);
    if (name === 'UserPromptSubmit') {query = row.body.prompt_id || row.body.native_prompt_id || null;pending.clear();}
    const own = query === prompt.native_prompt_id
      && (row.body.prompt_id == null || row.body.prompt_id === prompt.native_prompt_id);
    if (!own) continue;
    const events = normalizeHookEvent(provider,row,{state:scratch,tracking:wt,claudeCurrentPromptId:query});
    for (const event of events) {
      if (event.agent_id) continue;
      if (event.kind === 'gate_open') pending.set(gateKey(event),{row,event});
      else if (event.kind === 'gate_answered') {
        const key = event.claude_question_tool_use_id || event.gate_id;
        if (key) pending.delete(key); else if(pending.size===1) pending.clear();
        else pending.delete('permission');
      } else if (event.kind === 'stop') pending.clear();
    }
  }
  const fields = ['gate_kind','command','justification','questions','answers','permission_suggestions','async_question','message'];
  const questionEvidence = require('./live_feed_provider_backfill').claudeNativeQuestionHistoryEvidence;
  const represents = event => current.some(e => {
    if (e.agent_id) return false;
    const id = event.claude_question_tool_use_id;
    if (id) {
      const proof = questionEvidence(e);
      if (!proof || proof.tool_use_id !== id || proof.native_prompt_id !== prompt.native_prompt_id) return false;
      if (e.kind === 'gate_answered') return true; // Already settled in this exact native query.
    }
    return e.kind === 'gate_open'
      && fields.every(k => event[k] === undefined || require('node:util').isDeepStrictEqual(event[k],e[k]));
  });
  return [...pending.values()].filter(({event}) => !represents(event))
    .sort((a,b) => a.row.seq-b.row.seq)[0]?.row.seq ?? null;
}

// The same coverage decision has two outcomes: replay an unrepresented current
// request, or retain its settled historical semantics without replaying tools or
// lifecycle. A transcript tool result means settled, never a claimed user choice.
function claudeHistoryHookSemantics(rows, nativeEvents, wt) {
  const result = { uncoveredFromSeq: uncoveredCurrentHookGate(rows,nativeEvents,wt), before: new Map() };
  if (!Array.isArray(nativeEvents) || providerLogKey(wt) !== 'claude') return result;
  const backfill = require('./live_feed_provider_backfill');
  const {permissionToolUseId,inputHash} = require('./claude_tool_decision');
  const host = '';
  const prompts = nativeEvents.filter(event => event.kind === 'prompt' && !event.agent_id);
  const add = (anchor,event) => result.before.set(anchor,[...(result.before.get(anchor) || []),event]);
  for (const prompt of prompts) {
    const proof = backfill.claudeNativeHumanPromptEvidence(prompt);
    if (!proof || proof.session_id !== wt.session_id || proof.source_host !== host
      || prompts.filter(p=>p.native_prompt_id===proof.native_prompt_id).length !== 1) continue;
    const from = nativeEvents.indexOf(prompt), next = nativeEvents.findIndex((event,index) => index>from && event.kind==='prompt' && !event.agent_id);
    const own = nativeEvents.slice(from,next<0?undefined:next);
    const stop = own.findIndex(event=>event.kind==='stop' && !event.agent_id);
    if (stop < 0) continue;
    const calls = own.slice(0,stop).map(event=>({event,proof:backfill.claudeNativeToolHistoryEvidence(event)}))
      .filter(call=>call.proof && call.proof.session_id===wt.session_id && call.proof.source_host===host
        && call.proof.native_prompt_id===proof.native_prompt_id && call.proof.transcript_path===wt.transcript_path
        && call.proof.workspace_path===wt.workspace_path);
    const scratch = {}, retained = new Set();
    let query = null;
    for (const row of rows) {
      const body = row?.body;
      if (!body || subagentIdentityFromBody(body) || !rawEventMatchesWatch('claude',body,wt)
        || !claudeCallbackHookScope(body,wt)) continue;
      const name = rawEventName(body);
      if (name==='UserPromptSubmit') query=body.prompt_id || null;
      if (query!==proof.native_prompt_id || body.prompt_id!==query) continue;
      if (['toolUseId','toolUseID','tool_call_id','call_id'].some(k=>Object.hasOwn(body,k)&&body[k]!==body.tool_use_id)
        || ['toolInput','tool_input_json'].some(k=>Object.hasOwn(body,k)
          && !isDeepStrictEqual(body[k],body.tool_input))) continue;
      const request = name==='PermissionRequest' && body.tool_name!=='AskUserQuestion';
      const id = request ? permissionToolUseId(scratch.claude_tool_uses || [],body) : '';
      const events = normalizeHookEvent('claude',row,{state:scratch,tracking:wt,claudeCurrentPromptId:query});
      if (!request || !id || retained.has(id)
        || ['tool_use_id','toolUseId','toolUseID','tool_call_id','call_id'].some(k=>Object.hasOwn(body,k)&&body[k]!==id)) continue;
      const matched = calls.filter(call=>call.proof.tool_use_id===id);
      const starts = matched.filter(call=>call.event.kind==='tool_start'), ends=matched.filter(call=>call.event.kind==='tool_end');
      const opened=events.find(event=>event.kind==='gate_open' && event.gate_kind==='permission');
      if (!opened || starts.length!==1 || ends.length!==1
        || matched.some(call=>call.proof.tool_name!==body.tool_name || call.proof.input_hash!==inputHash(body.tool_input))) continue;
      const start=starts[0].event,end=ends[0].event;
      if (!Number.isFinite(opened.abs_ms) || start.abs_ms>opened.abs_ms || opened.abs_ms>end.abs_ms
        || own.indexOf(start)>=own.indexOf(end) || end.abs_ms>own[stop].abs_ms) continue;
      // Existing native gates own their display. No text-based upgrade or merge
      // of an already served advisory is attempted here.
      if (own.slice(own.indexOf(start),own.indexOf(end)).some(event=>event.kind==='gate_open')) continue;
      const anchor=own.slice(own.indexOf(start)+1,own.indexOf(end)+1).find(event=>event.abs_ms>=opened.abs_ms) || end;
      add(anchor,opened);
      add(end,{abs_ms:end.abs_ms,kind:'gate_answered',waited_ms:end.abs_ms-opened.abs_ms});
      retained.add(id);
    }
  }
  return result;
}

function hookRowsCoveredByHistory(rows, { newestNativeMs = 0, nativeSourceMtimeMs = null,
  withheldFromMs = NaN, wt = null, nativeEvents = null } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  let covered = newestNativeMs ? list.filter((row) => Number(row.t_ms) <= newestNativeMs + 2000) : list;
  if (Number.isFinite(withheldFromMs) && withheldFromMs > 0) {
    const logKey = providerLogKey(wt);
    const promptAt = covered.findIndex((row) => Number(row.t_ms) > newestNativeMs
      && row.body && typeof row.body === 'object'
      && rawEventName(row.body) === 'UserPromptSubmit'
      && !subagentIdentityFromBody(row.body)
      && rawEventMatchesWatch(logKey, row.body, wt));
    if (promptAt >= 0) covered = covered.slice(0, promptAt);
    covered = covered.filter((row) => Number(row.t_ms) < withheldFromMs);
  }
  const missingGate = claudeHistoryHookSemantics(list,nativeEvents,wt).uncoveredFromSeq;
  if (missingGate !== null) covered = covered.filter(row => Number(row.seq) < missingGate);
  return covered;
}

function createLiveFeedService(options = {}) {
  if(options.codeSourcePublicationFence!==undefined&&typeof options.codeSourcePublicationFence!=='function')throw Error('Code publication fence requires a trusted replay callback');
  // This service is shared by buildApp instances. A configuration handle belongs
  // to one app only: replacement and close invalidate its owner immediately.
  // Metadata is read anew per serve and is never placed in the retained ring.
  let cloudQueryMetadata = null;
  function configureCloudCoworkQueryMetadata(read) {
    if (cloudQueryMetadata) { cloudQueryMetadata.bindings.clear(); cloudQueryMetadata.read = null; }
    const configured = typeof read === 'function' ? { read, owner: Symbol('cloud-query-metadata-owner'), bindings: new Map() } : null;
    cloudQueryMetadata = configured;
    return Object.freeze({ owner: configured?.owner || null, close: () => {
      if (cloudQueryMetadata === configured) cloudQueryMetadata = null;
      if (configured) { configured.bindings.clear(); configured.read = null; }
    } });
  }
  let grokAccountPeriod = null;
  function configureGrokAccountPeriodReader(reader) {
    grokAccountPeriod?.close();
    const configured = require('./live_feed_stats/grok').installGrokAccountPeriodReader(reader);
    grokAccountPeriod = configured;
    return Object.freeze({ owner: configured.owner, close: () => {
      configured.close();
      if (grokAccountPeriod === configured) grokAccountPeriod = null;
    } });
  }
  let agyCliAccountLimits = null;
  function configureAgyCliAccountLimitsReader(reader) {
    agyCliAccountLimits?.close();
    const configured = require('./live_feed_stats/agy').installAgyCliAccountLimitsReader(reader);
    agyCliAccountLimits = configured;
    return Object.freeze({ owner: configured.owner, close() {
      configured.close();
      if (agyCliAccountLimits === configured) agyCliAccountLimits = null;
    } });
  }
  const hookEventLog = options.hookEventLog || null;
  const promptPresentationModule = require('./claude_parent_prompt_presentation');
  const promptPresentation = promptPresentationModule.isReader(options.claudePromptPresentationReader)
    ? options.claudePromptPresentationReader : typeof options.isTaskCurrent === 'function' && hookEventLog
      ? promptPresentationModule.create({hookEventLog,isTaskCurrent:options.isTaskCurrent,homeDir:options.claudePromptHomeDir,now:options.now,enabled:options.claudePromptPresentationEnabled,onInput:input=>{try{options.recordingObserver?.('retained-source-input',{task_id:input.task_id,source_kind:'claude-parent-prompt-presentation',input});}catch{}},onObservation:observation=>{try{options.recordingObserver?.('retained-source-input',{task_id:observation.task_id,source_kind:'claude-parent-prompt-presentation-serving',input:{contract:promptPresentationModule.captureContract(observation.watch),observation}});}catch{}}}) : null;
  const historyStore = options.historyStore || null;
  const providerHistoryLoader = options.providerHistoryLoader || null;
  const bindingByTaskId = new Map();
  // Task scoped, deliberately outside the turn ring: human turns and cold hydration may replace it.
  const claudeBackgroundByTaskId = new Map();
  const backgroundCheckedByTaskId = new Map();

  const recordBackground = (kind, payload) => { try { options.recordingObserver?.(kind, payload); } catch { /* capture never changes product behavior */ } };
  const backgroundIdentity = wt => ({ session_id: String(wt.session_id || ''), source_host: wt.source === 'ssh' ? String(wt.host || wt.remote_host || '') : '' });
  function observeBackground(taskId, wt, event, observation, accept = null) {
    const child=subagentIdentityFromBody(event?.body);
    if (platformIdForWatch(wt)==='claude-code' && child
      && !claudeCallbackHookScope(event.body,wt,child.id)) return false;
    const id = String(taskId);
    const reducerOptions = { ...observation, identity: backgroundIdentity(wt) };
    const output = reduceClaudeBackgroundTasks(claudeBackgroundByTaskId.get(id), event, reducerOptions);
    if (accept && !accept(output)) return false;
    claudeBackgroundByTaskId.delete(id);
    claudeBackgroundByTaskId.set(id, output);
    while (claudeBackgroundByTaskId.size > MAX_CARRIED_EFFORT_TASKS) {
      const oldest = claudeBackgroundByTaskId.keys().next().value;
      claudeBackgroundByTaskId.delete(oldest); backgroundCheckedByTaskId.delete(oldest);
    }
    if (historyStore?.put && bindingByTaskId.get(id)) {
      try { historyStore.put(id, bindingByTaskId.get(id), { ...ring.exportTask(id), claude_background_state: output }); } catch { /* cache fail safe */ }
    }
    recordBackground('background-input', { task_id: id, watch: wt, t_ms: reducerOptions.nowMs, event, options: reducerOptions, output });
    return true;
  }
  function currentBackground(taskId, wt, nowMs) {
    const id = String(taskId), state = claudeBackgroundByTaskId.get(id);
    let checked = backgroundCheckedByTaskId.get(id);
    if (state?.tasks.some(task => ['shell', 'monitor'].includes(task.kind) && (task.source !== 'hook' || task.confirmed_running !== true || nowMs < task.observed_ms || nowMs - task.observed_ms >= 10000))
      && (!checked || nowMs < checked.requestedMs || nowMs - checked.requestedMs >= 10000)) {
      let event = { name: 'SourceObservation', body: { ...backgroundIdentity(wt), available: false, open_ids: [] } };
      try { event = providerHistoryLoader?.observeBackgroundTasks?.(wt, state.tasks, nowMs) || event; } catch { /* unavailable */ }
      const acquiredMs = Number.isSafeInteger(event.body?.acquired_ms) ? event.body.acquired_ms : nowMs;
      observeBackground(id, wt, event, { nowMs: acquiredMs, source: 'process' });
      checked = { requestedMs: nowMs, acquiredMs };
      backgroundCheckedByTaskId.set(id, checked);
    }
    // A process observation made while building this response can postdate
    // request start. Use its native acquisition clock for the background
    // snapshot, including a second draft of the same response.
    const snapshotMs = checked && checked.requestedMs <= nowMs ? Math.max(nowMs, checked.acquiredMs) : nowMs;
    return { tasks: snapshotClaudeBackgroundTasks(claudeBackgroundByTaskId.get(id), snapshotMs), snapshotMs };
  }
  const backfillAttemptByTaskId = new Map();
  // Private cold-source precedence: explicit row sets, never a receipt-time identity join.
  const agyHistoryPlans = new Map();
  // Untyped AGY history rebuilds (no typed lease, lib/agy_parent_invocation_reconciliation.js): the
  // native calls the hydrated history serves, for the ring entry and binding it hydrated.
  const agyHistoryCallCoverage = new Map();
  // taskId → { abs_ms, turn_id } of a Codex turn-end the cold-open rebuild served from the rollout.
  // The turn's Stop HOOK can land a moment later (after the rebuild ran), and it would otherwise add
  // a second stop row to the same turn (see fillRingFromHookLog).
  const nativeStopByTaskId = new Map();
  // The archive payload for one task: the ring export plus the private retained states it carries.
  function archivePayload(taskId, snapshot) {
    const turnId = snapshot && Number.isInteger(snapshot.turn_id) ? snapshot.turn_id : null;
    return { ...snapshot, claude_background_state: claudeBackgroundByTaskId.get(String(taskId)) };
  }
  // taskId → { entry, ids, open } for a Codex cold open: the parent tool calls whose PreToolUse hook
  // the rebuild covered (skipped) while their PostToolUse had not arrived yet, and how many parent
  // tool starts the rebuild left open. A code-mode cell the rollout already started AND ended (it
  // yielded) must not gain a second, hook-named end when that command's PostToolUse lands after the
  // link: the served tool_count is max(starts, ends), so the orphan end counted one tool twice.
  const codexCoveredCallsByTaskId = new Map();
  // taskId → { entry, join } for a Codex cold open that rebuilt code-mode cells: each cell and its own command's hooks
  // are one served tool (lib/codex_cell_hook_join.js). The join is kept for the ring entry it hydrated.
  const codexCellJoinsByTaskId = new Map();
  // taskId → { entry, byId } for a Codex watch: the ring rows each parent tool hook delivery produced, by its
  // tool_use_id ({ start, end } seqs). A cold open that keeps those rows instead of its rebuild (the SSH route) renames
  // a cell-served tool's rows through them (codexCellRetainedRows).
  const codexHookToolRowsByTaskId = new Map();
  function noteCodexHookToolRows(taskId, entry, toolUseId, fromSeq) {
    const id = String(taskId || '');
    let held = codexHookToolRowsByTaskId.get(id);
    if (!held || held.entry !== entry) {
      held = { entry, byId: new Map() };
      codexHookToolRowsByTaskId.delete(id);
      codexHookToolRowsByTaskId.set(id, held);
      while (codexHookToolRowsByTaskId.size > MAX_CARRIED_EFFORT_TASKS)
        codexHookToolRowsByTaskId.delete(codexHookToolRowsByTaskId.keys().next().value);
    }
    const rows = held.byId.get(toolUseId) || { start: null, end: null };
    for (let i = entry.thread_events.length - 1; i >= 0 && entry.thread_events[i].seq >= fromSeq; i--) {
      const event = entry.thread_events[i];
      if (event.agent_id) continue;
      if (event.kind === 'tool_start') rows.start = event.seq;
      else if (event.kind === 'tool_end') rows.end = event.seq;
    }
    held.byId.delete(toolUseId);
    held.byId.set(toolUseId, rows);
    while (held.byId.size > 256) held.byId.delete(held.byId.keys().next().value);
  }
  function codexHookToolRows(taskId, toolUseId) {
    const held = codexHookToolRowsByTaskId.get(String(taskId || ''));
    const entry = ring.ensure(String(taskId || ''));
    const rows = held && held.entry === entry ? held.byId.get(toolUseId) : null;
    const row = (seq) => {
      const event = Number.isInteger(seq) ? entry.thread_events.find((e) => e.seq === seq) : null;
      return event ? { seq, abs_ms: entry.event_abs_ms.get(seq), detail: event.detail || '', ok: event.ok } : null;
    };
    return rows ? { start: row(rows.start), end: row(rows.end) } : null;
  }
  // taskId → { entry, seqs } for a Claude/Codex cold open whose covered hook window holds CHILD rows: the root rebuild
  // serves only the parent (child rollouts are separate artifacts), so the covered child rows are still read — the raw
  // high-water stops before the first of them — while the covered PARENT rows, which the rebuild did serve, are skipped
  // by seq (local capture c23: a watch linked after two children had finished never showed their lanes).
  const coveredParentSeqsByTaskId = new Map();
  const externalRingChange =
    options.ringOptions && typeof options.ringOptions.onChange === 'function'
      ? options.ringOptions.onChange
      : null;
  const ring = options.ring || createLiveTurnRing(options.ringOptions || {});
  const ordinaryContentFeed = require('./claude_ordinary_content_feed').create({
    ring, getRows: () => hookEventLog?.since('claude', '') || [],
    accepted: options.ordinaryClaudeBodyAccepted,
    matches: (body, watch) => rawEventMatchesFeedWatch('claude', body, watch),
    isChild: subagentIdentityFromBody,
  });
  const logicalRows = new WeakMap();
  const claudeBoundaryReceipts = new WeakMap();
  const hookFingerprint = require('./claude_ordinary_content_acceptance').fingerprint;
  function claudeBoundaryOwner(body, watch) {
    return claudeCallbackHookScope(body, watch) && claudeSourceEpochMatches(body, watch);
  }
  function claudeBoundaryObserver(entry, row, watch, kind) {
    // The tap can advance over skipped or deduplicated rows. Only the append
    // that emitted the actual boundary can give that event a receipt.
    try {
      if (!Number.isSafeInteger(row.seq) || !Number.isSafeInteger(row.t_ms) || !claudeBoundaryOwner(row.body, watch)) return;
      const receipt = {entry, scope:require('./claude_cli310_fork_metadata').watchView(watch),
        seq:row.seq, at:row.t_ms, body:new WeakRef(row.body), hash:hookFingerprint(row.body)};
      return event => { if (event.kind === kind && !event.agent_id) claudeBoundaryReceipts.set(event, receipt); };
    } catch { /* A malformed receipt cannot authorize a display refinement. */ }
  }
  function ownsClaudeBoundary({entry,scope}, event, row, retained) {
    const receipt = claudeBoundaryReceipts.get(event);
    return !!receipt && receipt.entry === entry && receipt.scope === scope
      && receipt.seq === row.seq && receipt.at === row.t_ms
      && receipt.at === entry.event_abs_ms.get(event.seq) && receipt.body.deref() === row.body
      && retained?.t_ms === receipt.at && retained.body === row.body
      && receipt.hash === hookFingerprint(row.body);
  }
  function ownsCliLogicalDisplay(watch) {
    const F = require('./claude_cli310_fork_metadata');
    return watch?.surface === 'cli' && F.logicalClockConsent(watch) && watch.execution_mode !== 'cloud'
      && typeof options.ordinaryClaudeBodyAccepted === 'function'
      && typeof options.isTaskCurrent === 'function'
      && F.local(watch);
  }
  function sampleClaudeLogicalDisplay(task, watch, row, nowMs, eventStartMs) {
    if (!ownsCliLogicalDisplay(watch)) return;
    const entry = ring.ensure(String(task.id));
    const logical = ring.claudeLogicalContinuation(task, watch);
    if (!logical) return;
    const F = require('./claude_cli310_fork_metadata');
    logicalRows.set(row, {task, watch, entry, logical, generation:task.created_at,
      scope:F.watchView(watch), nowMs, eventStartMs,
      identity:logicalDisplayIdentity(row), head:entry.next_seq, prompt:entry.turn_prompt});
  }
  function logicalDisplayIdentity(row) {
    return JSON.stringify([row.task_id,row.session_key,row.provider,row.surface,row.turn_id,
      row.watch_binding_sha256,row.watch_linked_at,row.state,row.head_seq]);
  }
  function logicalDisplayBound(owner, row, project) {
    const {task,watch,entry,generation,scope,identity,head,prompt,eventStartMs} = owner;
    return ownsCliLogicalDisplay(watch)
      && (!project || project.tasks.includes(task) && project.tasks.filter(t=>t?.id===task.id).length===1)
      && liveFeedWatchBinding(task) === watch && task.created_at === generation
      && require('./claude_cli310_fork_metadata').watchView(watch) === scope
      && ring.ensure(String(task.id)) === entry
      && entry.turn_prompt === prompt && entry.turn_id === row.turn_id && entry.next_seq === head
      && entry.t0_abs_ms === eventStartMs
      && logicalDisplayIdentity(row) === identity && liveStateForTask(task) === row.state
      && ['working','blocked','done'].includes(row.state);
  }
  function stageClaudeLogicalDisplay(original, row, project) {
    const owner = logicalRows.get(original);
    if (!owner) return;
    const {task,watch,entry,logical,generation,nowMs,prompt} = owner;
    const {human,callback,terminal} = logical;
    try {
      if (options.isTaskCurrent(task) !== true || !logicalDisplayBound(owner,row,project)) return;
      const hooks = (hookEventLog?.since('claude','') || []).filter(h => Number.isSafeInteger(h.t_ms)
        && h.t_ms <= nowMs && h.body?.session_id === watch.session_id && !subagentIdentityFromBody(h.body)
        && rawEventMatchesWatch('claude',h.body,watch))
        .map(row => ({row,name:rawEventName(row.body),at:row.t_ms,body:row.body}));
      const boundaries = require('./claude_cli310_fork_metadata').logicalBoundaries(logical,hooks,{
        accepted:options.ordinaryClaudeBodyAccepted,done:row.state === 'done',
      });
      if (!boundaries || human.at < Date.parse(generation)
        || prompt.native_prompt_id!=null && prompt.native_prompt_id!==callback.id
        || prompt.text!==clamp(callback.text,CAPS.promptText)) return;
      const prior = entry.thread_events.filter(e=>e.kind==='prompt' && !e.agent_id && e.prompt_origin==='human'
        && e.native_prompt_id===human.id && e.seq<prompt.seq);
      const preview = clamp(human.text,CAPS.promptText);
      if (prior.length!==1 || !preview || prior[0].text!==preview
        || ![human.at,boundaries.first.at].includes(entry.event_abs_ms.get(prior[0].seq))) return;
      // Never inherit a different human across a later prompt or borrow a
      // Stop that was never consumed by this exact ring segment.
      if (entry.thread_events.some(e=>e.kind==='prompt'&&!e.agent_id&&e.prompt_origin==='human'
        && e.seq>prior[0].seq&&e.seq<prompt.seq)) return;
      let elapsed = nowMs-human.at;
      let stopBoundary;
      if (boundaries.stop) {
        const firstStop = boundaries.stop.row;
        const servedStop=entry.events.findLast(e=>e.kind==='stop'&&!e.agent_id);
        if (!servedStop
          || row.lifecycle.stop_text!==clampBlock(terminal.text,CAPS.stopText)) return;
        stopBoundary = {event:servedStop, row:firstStop};
        elapsed=firstStop.t_ms-human.at;
      }
      return {owner,row,preview,elapsed,resumed:boundaries.resumed.row,stopBoundary};
    } catch { /* This private display refinement cannot make the feed unavailable. */ }
  }
  function finishClaudeLogicalDisplays(staged, project) {
    if (!staged.some(Boolean)) return;
    const retained = new Map();
    try {
      for (const raw of hookEventLog?.since('claude','') || []) {
        // An ambiguous raw sequence cannot serve as a receipt.
        retained.set(raw.seq, retained.has(raw.seq) ? null : raw);
      }
    } catch { return; }
    for (const item of staged) {
      if (!item) continue;
      const {owner,row,preview,elapsed,resumed,stopBoundary} = item;
      try {
        if (!logicalDisplayBound(owner,row,project) || ring.claudeLogicalContinuation(owner.task,owner.watch)!==owner.logical) continue;
        if (!ownsClaudeBoundary(owner,owner.prompt,resumed,retained.get(resumed.seq))) continue;
        if (stopBoundary && (owner.entry.events.findLast(e=>e.kind==='stop'&&!e.agent_id)!==stopBoundary.event
          || !ownsClaudeBoundary(owner,stopBoundary.event,stopBoundary.row,retained.get(stopBoundary.row.seq)))) continue;
        projectParentElapsed(row.lifecycle, row.state, elapsed, 'native-human-continuation-clock',
          owner.nowMs, owner.eventStartMs);
        row.lifecycle.prompt_preview=preview;
      } catch { /* Binding or consent changed during final assembly. */ }
    }
  }
  const now = typeof options.now === 'function' ? options.now : Date.now;
  // taskId → { binding, turnId, effort }: the last effort a PRIMARY row stated for the task (U10).
  // Effort is per turn, but a turn that states none (a Codex prompt hook opens the turn before its
  // rollout's turn_context is read; Grok restates its summary level only when it changes) keeps the
  // last stated value rather than going blank. Tied to the exact binding, so a relinked task never
  // inherits another session's effort.
  const carriedEffortByTaskId = new Map();
  if (historyStore && typeof ring.setOnChange === 'function') {
    ring.setOnChange((taskId, snapshot) => {
      if (externalRingChange) {
        try { externalRingChange(taskId, snapshot); } catch { /* observer is fail-safe */ }
      }
      const bindingKey = bindingByTaskId.get(String(taskId || ''));
      if (!bindingKey || typeof historyStore.put !== 'function') return;
      // This opt-in hook body contract is memory-only. Its independent metadata
      // journal and explicitly requested recordings retain their own policies.
      if([...(snapshot.events||[]),...(snapshot.thread_events||[])].some(e=>(e.event||e).cowork_hook_content==='cowork-hook-owned-content-v1'))return;
      try { historyStore.put(taskId, bindingKey, archivePayload(taskId, snapshot)); } catch { /* local cache is fail-safe */ }
    });
  }
  // A ring entry evicted by the task cap returns from its binding's archive on its next access (the
  // ring's restoreEvictedEntry). restoreHistory skips an unchanged binding, so without this the entry
  // restarted empty and its next write archived that emptier ring over the binding's history.
  if (historyStore && typeof historyStore.get === 'function' && typeof ring.setRestoreEvicted === 'function') {
    ring.setRestoreEvicted((taskId) => {
      const bindingKey = bindingByTaskId.get(String(taskId || ''));
      if (!bindingKey) return null;
      try { return historyStore.get(taskId, bindingKey); } catch { return null; }
    });
  }
  // Phase-2b pull adapters (disk/transcript-tail sources hooks don't carry — codex rollout notes,
  // cowork audit tail, …). Each is `{ pump(taskId, wt, nowMs) }`: a SYNC, non-blocking scheduler
  // that appends to `ring` in the background (its events land on the next poll). Held by reference
  // so wiring can push an adapter that itself needs `ring` after this service is built. Fail-safe
  // per adapter — a throwing pump never breaks a task's feed (§5 Seam B: cold/failed read ⇒ lower
  // tier, never a block or 500). The array is provider-agnostic so every pull-adapter lane shares
  // one seam.
  const tailAdapters = Array.isArray(options.tailAdapters) ? options.tailAdapters : [];
  // Second Seam-B shape: a map providerKey → pull({ taskId, wt, ring }) for adapters that read
  // synchronously within the tick off an already-debounced shared reader (e.g. the cursor chat
  // store.db head, which the watch poller reads anyway). Same fail-safe guarantee as tailAdapters.
  const pullAdapters = options.pullAdapters && typeof options.pullAdapters === 'object' ? options.pullAdapters : null;

  // Live Codex goal turns (lib/codex_goal_live.js): no hook carries the user's goal or a goal turn's start, so the bound
  // rollout's goal records become ring operations (the goal's prompt row, a goal turn's promptless boundary) applied IN
  // TIME ORDER with what this service appends: before each hook row at or after them (fillRingFromHookLog) and before
  // the rollout tail's notes (tailContext.codexGoalSync). `codexGoalLive: false` turns it off.
  const { createCodexGoalLiveReader, isCodexGoalLiveWatch } = require('./codex_goal_live');
  const codexGoalLive = options.codexGoalLive === false ? null
    : createCodexGoalLiveReader(options.codexGoalHomeDir ? { homeDir: options.codexGoalHomeDir } : {});
  // taskId -> the ring generation a goal operation opened and its start (the tail's note floor for that generation).
  const codexGoalOpenedByTaskId = new Map();
  function applyCodexGoalOps(taskId, wt, untilMs, throughTurnId = '') {
    if (!codexGoalLive) return;
    if (isCodexGoalLiveWatch(wt)) {
      try { codexGoalLive.sync(taskId, wt); } catch { return; }
    } else return;
    for (const op of codexGoalLive.drain(taskId, untilMs, throughTurnId)) {
      if (op.op === 'end') {
        const opened = codexGoalOpenedByTaskId.get(String(taskId));
        if (opened && opened.native_turn_id && opened.native_turn_id === op.turn_id) opened.ended = true;
        continue;
      }
      if (op.op === 'prompt') ring.append(taskId, [op.event]);
      else if (op.op === 'boundary' && typeof ring.beginTurn === 'function') ring.beginTurn(taskId, op.at);
      else continue;
      codexGoalOpenedByTaskId.set(String(taskId), { turn: ring.ensure(taskId).turn_id, t0: op.at, native_turn_id: op.turn_id || null, ended: false });
      while (codexGoalOpenedByTaskId.size > MAX_CARRIED_EFFORT_TASKS) codexGoalOpenedByTaskId.delete(codexGoalOpenedByTaskId.keys().next().value);
    }
  }
  // A goal turn that a native goal record opened and that has not ended, while the watch still holds the Done of an
  // EARLIER turn: the poller re-arms it on its next tick (up to ~2 s later), and until then the row must not read Done
  // (H25-D02: each goal turn's new generation was served Done for one poll first). The Done is the earlier turn's when
  // it names another turn (codex_done_turn_id), or, unnamed, when it predates this generation's start.
  function codexGoalTurnRunning(task, wt) {
    if (!codexGoalLive || !isCodexGoalLiveWatch(wt)) return false;
    const opened = codexGoalOpenedByTaskId.get(String(task.id));
    if (!opened || opened.ended || opened.turn !== ring.ensure(task.id).turn_id) return false;
    const wf = task.watch_finished;
    if (!wf || wf.needs_input) return false;
    const doneTurn = typeof task.completed_watch_tracking?.codex_done_turn_id === 'string' ? task.completed_watch_tracking.codex_done_turn_id : '';
    if (doneTurn && opened.native_turn_id) return doneTurn !== opened.native_turn_id;
    return opened.t0 > (Date.parse(wf.at || '') || 0);
  }
  // The start of the current generation when a goal operation opened it, else 0: a note older than it belongs to an
  // earlier turn (whose stop row already holds its final text).
  function codexGoalNoteFloorMs(taskId) {
    const opened = codexGoalOpenedByTaskId.get(String(taskId));
    return opened && opened.turn === ring.ensure(taskId).turn_id ? opened.t0 : 0;
  }

  function restoredPromptCount(snapshot) {
    return snapshot && Array.isArray(snapshot.thread_events)
      ? snapshot.thread_events.filter((row) => row && row.event && row.event.kind === 'prompt').length
      : 0;
  }

  function restoredGenerationCount(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.thread_events)) return 0;
    const substantiveTurnIds = new Set(
      snapshot.thread_events
        .filter((row) => row && row.event && row.event.kind !== 'meta')
        .map((row) => row.event.turn_id)
        .filter((turnId) => Number.isInteger(turnId) && turnId >= 0)
    );
    // A metadata-only cold start is one partial generation candidate, not zero history. Once
    // substantive rows exist, ignore metadata-only turn 0 because the client joins it to the first
    // real prompt rather than displaying a synthetic generation.
    return substantiveTurnIds.size || (snapshot.thread_events.length ? 1 : 0);
  }

  function restoreHistory(taskId, wt, task = null) {
    const id = String(taskId || '');
    const bindingKey = bindingKeyForWatch(wt);
    if (!id || !bindingKey || bindingByTaskId.get(id) === bindingKey) return;
    // A task id can be reused or relinked. Never merge one provider/session's retained rows into
    // another; swap the in-memory entry before looking up the exact binding-scoped cache.
    if (bindingByTaskId.has(id)) {
      const oldEntry = ring.ensure(id);
      ring.drop(id);
      claudeBackgroundByTaskId.delete(id);
      backgroundCheckedByTaskId.delete(id);
      nativeStopByTaskId.delete(id);
      codexCoveredCallsByTaskId.delete(id);
      codexCellJoinsByTaskId.delete(id);
      codexHookToolRowsByTaskId.delete(id);
      coveredParentSeqsByTaskId.delete(id);
      carriedEffortByTaskId.delete(id);
    }
    bindingByTaskId.set(id, bindingKey);
    backfillAttemptByTaskId.delete(id);
    agyHistoryPlans.delete(id);
    agyHistoryCallCoverage.delete(id);
    if(isClaudeCoworkHookTracking(wt))return;
    if (!historyStore || typeof historyStore.get !== 'function' || typeof ring.hydrate !== 'function') return;
    try {
      const cached = historyStore.get(id, bindingKey);
      if (cached) {
        ring.hydrate(id, cached);
        if(providerLogKey(wt)==='claude')ring.adoptClaudePermissionDecisions?.(id,[],wt);
        if (providerLogKey(wt) === 'claude' && cached.claude_background_state)
          observeBackground(id, wt, { name: 'SourceRestored', body: { background_state: cached.claude_background_state } }, { nowMs: now(), source: 'transcript' });
      }
    } catch {
      // Missing/malformed/unreadable cache means ordinary native-artifact/live-hook behavior.
    }
  }

  // Retry only an unresolved exact-query native start through the existing reader.
  const claudeNativeStarts=new WeakMap();
  function reconcileClaudeNativeStart(task,wt,nowMs) {
    const id=String(task.id),withdrawDecision=()=>ring.adoptClaudePermissionDecisions?.(id,[],wt);
    if(!providerHistoryLoader||providerLogKey(wt)!=='claude'||wt.kind!=='ide_agent'
      ||!['cli','desktop','plugin'].includes(wt.surface)||!['local'].includes(wt.source)
      ||wt.execution_mode==='cloud'||wt.stream_optin===false){if(providerLogKey(wt)==='claude')withdrawDecision();return;}
    try{require('./claude_cli310_fork_metadata').aliases(wt,{sid:wt.session_id,cwd:wt.workspace_path,
      root:true,host:''});}catch{withdrawDecision();return;}
    const entry=ring.ensure(id),prompt=entry.turn_prompt;
    const scheduledPrompt=prompt?.prompt_origin==='native_pending_cron_match'&&prompt.prompt_origin_source==='native-pending-cron-match';
    if((!prompt?.native_prompt_id||prompt.prompt_origin!=='human')&&!scheduledPrompt||prompt?.agent_id){withdrawDecision();return;}
    const generation=task.created_at,binding=bindingKeyForWatch(wt),turn=entry.turn_id;
    const watchScope=()=>JSON.stringify(['kind','provider','surface','source','host','remote_host','session_id',
      'transcript_path','workspace_path','linked_at','source_epoch','source_kind','execution_mode',
      'stream_optin','ordinary_content_optin'].map(key=>[key,wt[key]??null]));
    const scope=watchScope();
    const current=()=>liveFeedWatchBinding(task)===wt&&task.created_at===generation
      &&wt.stream_optin!==false&&watchScope()===scope&&bindingKeyForWatch(wt)===binding&&bindingByTaskId.get(id)===binding
      &&ring.ensure(id)===entry&&entry.turn_id===turn&&entry.turn_prompt===prompt
      &&(typeof options.isTaskCurrent!=='function'||options.isTaskCurrent(task)===true);
    if(!current()||!Number.isSafeInteger(nowMs)||!Number.isSafeInteger(Date.parse(generation))){withdrawDecision();return;}
    const hookScope = scheduledPrompt && wt.surface === 'cli' ? claudeScheduledHookScope : claudeCallbackHookScope;
    const sourceHooks=(hookEventLog?.since?.('claude','')||[]).filter(row=>row.body&&!subagentIdentityFromBody(row.body)
      &&rawEventMatchesWatch('claude',row.body,wt)
      &&hookScope(row.body,wt)&&['source_epoch','sourceEpoch'].every(k=>!Object.hasOwn(row.body,k)||row.body[k]===wt.source_epoch)
      &&row.t_ms<=nowMs);
    const ownHooks=sourceHooks.filter(row=>scheduledPrompt||row.body.prompt_id===prompt.native_prompt_id);
    const latestPre=ownHooks.filter(r=>rawEventName(r.body)==='PreToolUse'&&r.body.tool_name==='Bash').at(-1);
    // Current metadata must describe the latest owned call even if the native
    // read is pending, failed, throttled or already complete. Recheck after
    // adoption too: an older readable transcript cannot restore that decision.
    const validateLatestCall=()=>{if(latestPre&&ring.claudePermissionDecision?.(id,wt)?.tool_use_id!==latestPre.body.tool_use_id)withdrawDecision();};
    validateLatestCall();
    const phase=ownHooks.map(r=>[r.seq,rawEventName(r.body)]).slice(-1).join(':');
    let held=claudeNativeStarts.get(entry);
    if(held?.clockComplete&&!ring.claudeNativeStartClock?.(id)){
      held.clockComplete=false;held.complete=false;held.next=0;
    }
    if(held?.task===task&&held.watch===wt&&held.prompt===prompt&&held.binding===binding&&held.scope===scope&&held.generation===generation
      &&held.phase===phase&&(held.complete||nowMs<held.next))return;
    const clockComplete=held?.scope===scope&&held?.prompt===prompt&&held.clockComplete===true;
    held={task,watch:wt,prompt,binding,scope,generation,phase,next:nowMs+1000,complete:false,clockComplete};claudeNativeStarts.set(entry,held);
    // The existing bounded read serves both native clocks and explicit decisions.
    // Once the human clock is known, own hook phase changes can expose a later
    // result. A pending requested call keeps this same read unresolved.
    const hooks=ownHooks.filter(row=>rawEventName(row.body)==='UserPromptSubmit').sort((a,b)=>a.t_ms-b.t_ms||a.seq-b.seq);
    const selection={nativePromptId:prompt.native_prompt_id};
    let result;try{result=typeof providerHistoryLoader==='function'?providerHistoryLoader(wt,selection):providerHistoryLoader.load(wt,selection);}catch{return;}
    if(!current()){withdrawDecision();return;}
    if(result?.pending)return;
    withdrawDecision();
    const events=(result?.generations||[]).flatMap(g=>g.events||[]);
    const humans=events.filter(e=>e.kind==='prompt'&&!e.agent_id);
    const native=humans.at(-1);
    const nativeProof=require('./live_feed_provider_backfill').claudeNativeCurrentPromptEvidence(native);
    let scheduledHook;
    if(scheduledPrompt){
      try{if(!nativeProof?.scheduled_origin||sourceHooks.some(e=>['PermissionRequest','SubagentStart'].includes(rawEventName(e.body))))return;
        scheduledHook=sourceHooks.length?require('./signal_session/claude_cli318_schedule').originHooks(nativeProof.scheduled_origin,sourceHooks,wt)
          :{promptId:nativeProof.native_prompt_id,hookAt:entry.event_abs_ms.get(prompt.seq),cold:true};
        if(prompt.native_prompt_id!=null&&prompt.native_prompt_id!==scheduledHook.promptId)return;
        const expected=require('./live_turn_normalizer').clamp(nativeProof.scheduled_origin.callback.message.content,require('./live_turn_normalizer').CAPS.promptText);
        if(prompt.text!==expected)return;
      }catch{return;}
    }else if(!native||native.native_prompt_id!==prompt.native_prompt_id
      ||humans.filter(e=>e.native_prompt_id===prompt.native_prompt_id).length!==1)return;
    const retainedEndMs=task.completed_watch_tracking===wt&&task.watch_finished?.needs_input!==true
      ?Date.parse(task.watch_finished?.at||''):NaN;
    const retainedHeader=task.watch_finished,retainedHeaderView=JSON.stringify(retainedHeader);
    const retainedEndCurrent=()=>task.completed_watch_tracking===wt&&task.watch_finished?.needs_input!==true
      &&task.watch_finished===retainedHeader&&JSON.stringify(retainedHeader)===retainedHeaderView
      &&Date.parse(task.watch_finished?.at||'')===retainedEndMs
      &&['kind','provider','source','host'].every(k=>!Object.hasOwn(retainedHeader||{},k)||retainedHeader[k]===
        (k==='host'?'':wt[k]||''));
    held.clockComplete=held.clockComplete||ring.reconcileClaudeNativeStart?.(id,native,{entry,turn,prompt,current,retainedEndMs,retainedEndCurrent,
      session:wt.session_id,host:'',
      path:wt.transcript_path,cwd:wt.workspace_path,hookAt:scheduledHook?.hookAt??hooks[0]?.t_ms,scheduledHook,sourceHooks,generationMs:Date.parse(generation),acquiredMs:Math.min(nowMs,now())})===true;
    ring.adoptClaudePermissionDecisions?.(id,events,wt);
    validateLatestCall();
    const tools=require('./claude_tool_decision'),calls=[],requests=[];
    for(const r of ownHooks){const name=rawEventName(r.body);
      if(name==='PermissionRequest'&&r.body.tool_name!=='AskUserQuestion')requests.push({row:r,id:tools.permissionToolUseId(calls,r.body)});
      tools.observeClaudeToolUse(calls,r.body,name);
    }
    const evidence=require('./live_feed_provider_backfill').claudeNativeToolHistoryEvidence;
    const unresolved=requests.some(({row:r,id:callId})=>!callId||!events.some(e=>{const p=e.kind==='tool_end'&&evidence(e);return p&&p.native_prompt_id===prompt.native_prompt_id
      &&p.tool_use_id===callId&&p.tool_name===r.body.tool_name&&p.input_hash===tools.inputHash(r.body.tool_input);}));
    held.complete=held.clockComplete&&!unresolved;
  }

  /*
   * One synchronous, bounded cold-open pass per exact binding. Native provider artifacts win when
   * they preserve more prompt boundaries than the local cache; otherwise the cache retains the
   * richer live-only facts (for example transient gates and browser response-body events).
   */
  function backfillProviderHistory(taskId, wt, task = null) {
    if (!providerHistoryLoader || typeof ring.hydrate !== 'function') return;
    if (providerLogKey(wt) === 'gemini' && !agyTailEnvFlagEnabled()) return;
    const id = String(taskId || '');
    const bindingKey = bindingByTaskId.get(id) || bindingKeyForWatch(wt);
    if (!id || !bindingKey || backfillAttemptByTaskId.get(id) === bindingKey) return;
    backfillAttemptByTaskId.set(id, bindingKey);
    let result = null;
    try {
      result =
        typeof providerHistoryLoader === 'function'
          ? providerHistoryLoader(wt)
          : providerHistoryLoader.load(wt);
    } catch {
      return;
    }
    // A remote source still being read (SSH Codex): no attempt is spent; a later poll asks again.
    if (result && result.pending === true) { backfillAttemptByTaskId.delete(id); return; }
    if (providerLogKey(wt) === 'claude' && Array.isArray(result?.background_inputs)) {
      for (const input of result.background_inputs) observeBackground(id, wt, input.event,
        { nowMs: input.options.nowMs, source: 'transcript' });
    }
    let nativeGenerations = result && Array.isArray(result.generations) ? result.generations : [];
    if (providerLogKey(wt)==='claude' && hookEventLog?.since) {
      try {
        const events=nativeGenerations.flatMap(generation=>generation.events || []);
        const semantics=claudeHistoryHookSemantics(hookEventLog.since('claude','') || [],events,wt);
        if (semantics.before.size) nativeGenerations=nativeGenerations.map(generation=>({...generation,
          events:(generation.events || []).flatMap(event=>[...(semantics.before.get(event) || []),event])}));
      } catch { /* Missing retained hook semantics never changes native lifecycle. */ }
    }
    const nativeEvents = nativeGenerations
      .flatMap((generation) => Array.isArray(generation && generation.events) ? generation.events : [])
      .filter((event) => event && typeof event === 'object' && event.kind);
    if (!nativeEvents.length) return;

    let agyPlan = null;
    const lease = agyHistorySourceLease(result);
    const provenance = agyHistoryProvenance(result);
    if (providerLogKey(wt) === 'gemini' && agyTailEnvFlagEnabled() && lease && provenance && hookEventLog?.since) {
      const rows = hookEventLog.since('gemini', '') || [];
      const query = provenance.queries.at(-1);
      const entryBefore = ring.ensure(id);
      const current = () => agyTailEnvFlagEnabled() && bindingByTaskId.get(id) === bindingKey
        && ring.ensure(id) === entryBefore
        && lease.current(wt, { query_step: query?.user_step, query_sha256: query?.user_sha256 });
      const qualified = lease.qualifyHookRows(rows, wt, {query_step:query?.user_step,query_sha256:query?.user_sha256});
      const reconciliation = reconcileAgyParentInvocations({ history: result, rows: qualified?.rows || [],
        watch: lease.effective_watch, enabled: true, sourceAvailable: true, current,
        expectedBinding: lease.effective_binding_sha256, expectedSourceSha256: lease.source_sha256,
        expectedQuerySha256: query?.user_sha256, queryStep: query?.user_step });
      if (current()) {
        const joined = new Map(reconciliation.joins.map(join => [join.hook_seq, join]));
        const suppressed = new Set(reconciliation.suppress_history_event_orders);
        // A native artifact call without an exact invocation join owns its fallback.
        // Withholding that overlapping raw start does not establish an answer or coverage.
        const held = new Set(rows.filter(row => query?.calls.length && row?.body
          && rawEventMatchesWatch('gemini', row.body, wt)
          && !subagentIdentityFromBody(row.body) && rawEventName(row.body) === 'PreToolUse'
          && !joined.has(row.seq)).map(row => row.seq));
        agyPlan = { lease, bindingKey, query, reconciliation, joined, suppressed, held,
          covered: new Set(), processed: new Set(), entry: null, nativeEvents, history: result, rowLease: null, sourceStatus: 'current',nativeAnswerOrders:new Set(),
          knownHistoryOrders:new Set(query.calls.flatMap(call=>call.event_orders)),initialPlannerStep:Math.max(-1,...query.calls.map(call=>call.planner_step)) };
      }
    }
    // Codex: each rebuilt code-mode cell and its own command's hooks are one served tool (lib/codex_cell_hook_join.js).
    // Every hook of the watch received so far is joined now; a cell its hook serves (received after the link) is left
    // out of the rebuild, and its hook rows are read below even inside the covered window. Only the cells of the
    // rebuild's last generation (the turn the ring is on once hydrated) are joined: an earlier turn's hook rows were
    // covered by its own rows, and reading them now would land in the current turn. Every cell still counts when two
    // cells of a turn ran the same command.
    let codexJoin = null;
    const codexHookRows = [];
    const codexCellSeqs = new Map();
    const lastGeneration = nativeGenerations.length ? nativeGenerations[nativeGenerations.length - 1] : null;
    const lastGenerationEvents = new Set(Array.isArray(lastGeneration && lastGeneration.events) ? lastGeneration.events : []);
    const codexCells = providerLogKey(wt) === 'codex' && hookEventLog && typeof hookEventLog.since === 'function'
      ? codexCellsFromHistory(nativeEvents, require('./live_feed_provider_backfill').codexNativeCellEvidence)
        .filter((cell) => lastGenerationEvents.has(cell.start)) : [];
    if (codexCells.length) {
      try {
        const join = createCodexCellJoin(codexCells, Date.parse(wt.linked_at || ''));
        for (const row of hookEventLog.since('codex', '') || []) {
          const body = row && row.body;
          if (!body || typeof body !== 'object' || subagentIdentityFromBody(body) || !rawEventMatchesWatch('codex', body, wt)) continue;
          const name = rawEventName(body);
          if (name !== 'PreToolUse' && name !== 'PostToolUse') continue;
          codexHookRows.push(row);
          if (name === 'PreToolUse') join.claim(body, Number(row.t_ms));
        }
        codexJoin = join;
      } catch {
        codexHookRows.length = 0; // no join: the rebuild and the hooks are served as before
      }
    }
    const codexHookServed = new Set(codexJoin ? codexCells.filter((cell) => cell.owner === 'hook')
      .flatMap((cell) => [cell.start, cell.end].filter(Boolean)) : []);
    const codexCellEvents = new Set(codexJoin ? codexCells.flatMap((cell) => [cell.start, cell.end].filter(Boolean)) : []);
    let nativeOrder = 0;
    const nativeEventSeqs = new Map();
    const nativeRing = createLiveTurnRing({ ...(options.ringOptions || {}), onChange: null });
    for (const generation of nativeGenerations) {
      const events = (Array.isArray(generation && generation.events) ? generation.events : [])
        .filter((event) => { const order = nativeOrder++;
          return event && typeof event === 'object' && event.kind && !agyPlan?.suppressed.has(order) && !codexHookServed.has(event); });
      if (!events.length) continue;
      if (!events.some((event) => event.kind === 'prompt')) {
        nativeRing.beginTurn(id, Number(generation.started_at_ms) || Number(events[0].abs_ms) || 0);
      }
      for (const event of events) {
        const appended = nativeRing.append(id, [event]);
        if (appended === 1 && ['tool_start','gate_open'].includes(event.kind))
          nativeEventSeqs.set(nativeEvents.indexOf(event), nativeRing.ensure(id).next_seq-1);
        if (appended === 1 && codexCellEvents.has(event)) codexCellSeqs.set(event, nativeRing.ensure(id).next_seq - 1);
      }
    }
    const nativeSnapshot = nativeRing.exportTask(id);
    const currentSnapshot = typeof ring.exportTask === 'function' ? ring.exportTask(id) : null;
    // Equal-coverage archives may carry live-only gates but predate prompt provenance. Native
    // bytes can upgrade exactly matching prompt rows in place without discarding those gates.
    ring.adoptPromptEvidence?.(id, nativeRing);
    if(providerLogKey(wt)==='claude')ring.adoptClaudePermissionDecisions?.(id,nativeEvents,wt);
    const nativeGenerationCount = restoredGenerationCount(nativeSnapshot);
    const currentGenerationCount = restoredGenerationCount(currentSnapshot);
    const nativePrompts = restoredPromptCount(nativeSnapshot);
    const currentPrompts = restoredPromptCount(currentSnapshot);
    // A richer equal-coverage archive can retain its display while fresh source proves its identity.
    function seedClaudeNativePromptIdentity() {
      if (providerLogKey(wt) !== 'claude' || bindingByTaskId.get(id) !== bindingKey) return;
      const native = nativeRing.ensure(id), retained = ring.ensure(id);
      const prompt = native.turn_prompt, held = retained.turn_prompt;
      if (!prompt || !held || prompt.prompt_origin !== 'human' || held.prompt_origin !== 'human'
          || prompt.agent_id || held.agent_id || held.manual === true || held.source === 'manual'
          || retained.turn_id !== native.turn_id
          || retained.event_abs_ms.get(held.seq) !== native.event_abs_ms.get(prompt.seq)
          || retained.t0_abs_ms !== native.t0_abs_ms
          || (held.native_prompt_id != null && held.native_prompt_id !== prompt.native_prompt_id)) return;
      const sources = nativeEvents.filter(event => event.kind === 'prompt'
        && event.native_prompt_id === prompt.native_prompt_id
        && event.abs_ms === native.event_abs_ms.get(prompt.seq));
      if (sources.length !== 1) return;
      const proof = require('./live_feed_provider_backfill').claudeNativeHumanPromptEvidence(sources[0]);
      const host = '';
      if (!proof || proof.session_id !== wt.session_id || proof.source_host !== host
          || proof.abs_ms !== retained.event_abs_ms.get(held.seq)
          || (held.text !== proof.clean_preview && held.text !== proof.raw_preview)) return;
      retained.norm_state.lastPromptTurnId = proof.native_prompt_id;
      return { proof, entry: retained, prompt: held, nativePrompt: sources[0] };
    }
    function seedColdPluginLaunch(seed, rows, coveredRows) {
      if (!seed || currentEvents || nativePrompts !== 1 || !task || wt.surface !== 'plugin' || wt.source !== 'local'
        || wt.stream_optin === false || task.watch_tracking !== wt
        || typeof options.isTaskCurrent !== 'function' || typeof options.ordinaryClaudeBodyAccepted !== 'function'
        || nativeEvents.some(event => event !== seed.nativePrompt && event.kind !== 'meta')) return;
      const { proof, entry, prompt, nativePrompt } = seed;
      const birth = Date.parse(task.created_at), linked = Date.parse(wt.linked_at);
      if (!Number.isSafeInteger(birth) || !Number.isSafeInteger(linked)
        || proof.clock_eligible !== true || proof.transcript_path !== wt.transcript_path || proof.workspace_path !== wt.workspace_path
        || proof.abs_ms < birth || proof.abs_ms >= linked || prompt.native_prompt_id !== proof.native_prompt_id) return;
      const boundaries = rows.filter(({ body }) => body?.session_id === wt.session_id
        && body.transcript_path === wt.transcript_path && body.cwd === wt.workspace_path && !subagentIdentityFromBody(body)
        && ['UserPromptSubmit', 'Stop', 'SessionStart', 'SessionEnd'].includes(rawEventName(body)));
      const submit = boundaries.at(-1);
      if (!submit || !coveredRows.includes(submit) || !Number.isSafeInteger(submit.seq) || submit.seq < 1
        || !Number.isSafeInteger(submit.t_ms) || submit.t_ms < birth || submit.t_ms >= linked
        || rawEventName(submit.body) !== 'UserPromptSubmit' || submit.body.prompt_id !== proof.native_prompt_id
        || boundaries.filter(({ body }) => rawEventName(body) === 'UserPromptSubmit' && body.prompt_id === proof.native_prompt_id).length !== 1
        || !exactClaudePluginBackgroundHook(wt, 'UserPromptSubmit', submit.body, submit.t_ms)
        || require('./done_detection').classifyClaudePromptOrigin(submit.body).origin !== 'human'
        || !nativePrompt.full_prompt || require('./human_prompt_preview').cleanHumanPromptPreview(submit.body.prompt) !== nativePrompt.full_prompt) return;
      const scope = claudeChildHookScopeKey(wt, task), turn = entry.turn_id;
      const current = () => options.isTaskCurrent(task) === true && task.watch_tracking === wt && wt.stream_optin !== false
        && claudeChildHookScopeKey(wt, task) === scope && bindingByTaskId.get(id) === bindingKey
        && ring.ensure(id) === entry && entry.turn_id === turn && entry.turn_prompt === prompt
        && options.ordinaryClaudeBodyAccepted(submit.body) === true && proof.source_current?.() === true;
      if (!current()) return;
      // History already emitted this prompt. Retain its original ingested hook
      // for the existing launch observer and recording replay without appending it.
      observeClaudePluginBackgroundPrompt(entry, task, wt, submit, current)?.(prompt);
      observeBackground(id, wt, { name: 'UserPromptSubmit', body: submit.body }, { nowMs: submit.t_ms, source: 'hook' });
    }
    const currentEvents = currentSnapshot && Array.isArray(currentSnapshot.thread_events)
      ? currentSnapshot.thread_events.length
      : 0;
    // Prefer provider-owned bytes for a genuinely wider thread. At equal prompt coverage, retain
    // the cache because hook-only gates and browser content can be strictly richer.
    if (
      nativeGenerationCount < currentGenerationCount ||
      (
        nativeGenerationCount === currentGenerationCount &&
        (
          nativePrompts < currentPrompts ||
          (nativePrompts === currentPrompts && currentEvents > 0)
        )
      )
    ) {
      if (nativeGenerationCount === currentGenerationCount && nativePrompts === currentPrompts)
        seedClaudeNativePromptIdentity();
      // A cancelled turn has no Stop row: its native outcome rides on the native rebuild's own prompt row
      // (lib/live_feed_turn_outcome.js). A retained archive (one written before that existed) keeps its rows and
      // adopts the outcome onto its own turn by the rule the live rollout tail uses, with the vendor's stop reason.
      for (const event of nativeEvents) {
        if (event.kind === 'prompt' && !event.agent_id && event.turn_outcome === 'cancelled')
          markCancelledTurn(ring, id, { at_ms: event.turn_outcome_ms, source: event.turn_outcome_source, reason: event.turn_outcome_reason });
      }
      // Codex: the rows kept here were served from the hooks (an SSH cold open lands a poll or more after the link's
      // first reads). The cell-to-hook join still names each joined command as a cold open that took the rebuild would.
      if (codexJoin) {
        const renamed = codexCellRetainedRows(codexCells, (toolUseId) => codexHookToolRows(id, toolUseId));
        if (renamed.length) ring.append(id, renamed);
        codexCellJoinsByTaskId.set(id, { entry: ring.ensure(id), join: codexJoin });
        while (codexCellJoinsByTaskId.size > MAX_CARRIED_EFFORT_TASKS)
          codexCellJoinsByTaskId.delete(codexCellJoinsByTaskId.keys().next().value);
      }
      if (agyPlan) {
        // A retained archive has no reacquired private ownership tags. Preserve
        // it rather than removing rows by text/name; withhold overlapping starts.
        for (const seq of agyPlan.joined.keys()) agyPlan.held.add(seq);
        agyPlan.joined.clear();
        agyPlan.reconciliation = {status:'attribution-hold',reason:'retained-contribution-ownership-unproved'};
        agyPlan.entry = ring.ensure(id);
        agyHistoryPlans.set(id, agyPlan);
      }
      return;
    }
    if (agyPlan && !agyPlan.lease.current(wt, {query_step: agyPlan.query.user_step, query_sha256: agyPlan.query.user_sha256})) return;
    const liveBeforeHydration = ring.ensure(id);
    ring.hydrate(id, nativeSnapshot);
    if(providerLogKey(wt)==='claude')ring.adoptClaudePermissionDecisions?.(id,nativeEvents,wt);
    const seededClaudePrompt = seedClaudeNativePromptIdentity();
    // R25-4/R25-5: hooks count as covered only up to 2 s after the newest native time
    // (hookRowsCoveredByHistory), but a planner's created_at precedes its call's PreToolUse by 3-12 s.
    // So without a typed lease, the hook start of a call this history already serves could land beside
    // it: the call served twice (a duplicate tool start, or an open question twice) and counted twice.
    // Remember the served calls; their hook starts then add no second start or gate (fill below).
    agyHistoryCallCoverage.delete(id);
    const historyCalls = !agyPlan && providerLogKey(wt) === 'gemini' ? agyHistoryNativeCalls(result) : null;
    const newestHistoryMs = nativeEvents.reduce((max, event) => Number(event.abs_ms) > max ? Number(event.abs_ms) : max, 0);
    if (historyCalls && historyCalls.size && newestHistoryMs > 1e12) {
      agyHistoryCallCoverage.set(id, { entry: ring.ensure(id), bindingKey, calls: historyCalls, newestHistoryMs });
      while (agyHistoryCallCoverage.size > MAX_CARRIED_EFFORT_TASKS) agyHistoryCallCoverage.delete(agyHistoryCallCoverage.keys().next().value);
    }
    if (agyPlan) {
      agyPlan.entry = ring.ensure(id);
      const rows = [...nativeEventSeqs].map(([order,seq]) => ({order,seq,
        event: agyPlan.entry.thread_events.find(event=>event.seq===seq),
        abs_ms: agyPlan.entry.event_abs_ms.get(seq)}));
      agyPlan.rowLease = ring.claimAgyHistoryRows?.(id, agyPlan.entry, rows,
        () => agyPlan.lease.current(wt,{query_step:agyPlan.query.user_step,query_sha256:agyPlan.query.user_sha256}));
      agyHistoryPlans.set(id, agyPlan);
    }
    // Native reconstruction uses a temporary ring. Its raw parent prompt is an in-memory side
    // value and cannot ride through exportTask/hydrate (the persistent archive is wire-shaped).
    ring.copyLatestFullPrompt(id, nativeRing);
    nativeStopByTaskId.delete(id);
    codexCoveredCallsByTaskId.delete(id);
    codexCellJoinsByTaskId.delete(id);
    coveredParentSeqsByTaskId.delete(id);
    if (codexJoin) {
      // The hydrated rows keep the rebuild's seqs: a later hook of a cell still served from the rebuild replaces them.
      for (const cell of codexCells) {
        cell.startSeq = codexCellSeqs.has(cell.start) ? codexCellSeqs.get(cell.start) : null;
        cell.endSeq = cell.end && codexCellSeqs.has(cell.end) ? codexCellSeqs.get(cell.end) : null;
      }
      codexCellJoinsByTaskId.set(id, { entry: ring.ensure(id), join: codexJoin });
      while (codexCellJoinsByTaskId.size > MAX_CARRIED_EFFORT_TASKS)
        codexCellJoinsByTaskId.delete(codexCellJoinsByTaskId.keys().next().value);
    }
    if (providerLogKey(wt) === 'codex') {
      const thread = Array.isArray(nativeSnapshot && nativeSnapshot.thread_events) ? nativeSnapshot.thread_events : [];
      const lastPrimary = [...thread].reverse().find((row) => row && row.event && !row.event.agent_id);
      if (lastPrimary && lastPrimary.event.kind === 'stop' && Number.isFinite(Number(lastPrimary.abs_ms))) {
        nativeStopByTaskId.set(id, { abs_ms: Number(lastPrimary.abs_ms), turn_id: ring.ensure(id).turn_id });
      }
    }
    if (historyStore && typeof historyStore.put === 'function') {
      try { historyStore.put(id, bindingKey, nativeSnapshot); } catch { /* cache is fail-safe */ }
    }
    // Advance the raw high-water through the artifact's newest epoch timestamp (with a small
    // hook-delivery grace). Later hook rows still append, preserving current in-flight facts that
    // have not flushed to the artifact. Clockless histories use file order.
    if (hookEventLog && typeof hookEventLog.since === 'function') {
      try {
        const rows = hookEventLog.since(providerLogKey(wt), '');
        // Codex only: model/effort/cwd rows are levels, not hook deliveries, so they do not extend
        // what the rebuild covers, and a rebuild that found nothing but them (a rollout holding only
        // its header) covers no hook row at all — its prompt hook must still be read. Every other
        // provider keeps counting all rebuilt rows, unchanged (measured: dropping meta there made
        // Claude cold opens worse).
        const isCodex = providerLogKey(wt) === 'codex';
        const counted = isCodex ? nativeEvents.filter((event) => event.kind !== 'meta') : nativeEvents;
        const nativeAbsTimes = counted.map((event) => Number(event.abs_ms)).filter((value) => value > 1e12);
        const newestNativeMs = nativeAbsTimes.length ? Math.max(...nativeAbsTimes) : 0;
        const coverageRows = rows;
        const coveredRows = !counted.length ? [] : hookRowsCoveredByHistory(coverageRows, {
          newestNativeMs,
          nativeSourceMtimeMs: result?.source_mtime_ms,
          nativeEvents,
          withheldFromMs: Number(result && result.withheld_turn_from_ms),
          wt,
        });
        seedColdPluginLaunch(seededClaudePrompt, coverageRows, coveredRows);
        const desktopHandbacks = providerLogKey(wt) === 'claude'
          ? require('./claude_desktop_cancellation').desktopChildHandbackNotice : null;
        const preserveClaudeHandback = row => desktopHandbacks && desktopHandbacks(wt, row.body);
        // Covered output still has normalizer state. Seed only the exact
        // current native human query, never an older/clock-only history epoch:
        // its represented question must suppress advisory Notification and pair
        // the eventual answer without appending another open row.
        if (providerLogKey(wt) === 'claude') {
          const prompt = currentClaudeHistoryPrompt(nativeEvents,wt);
          const completed = prompt && nativeEvents.slice(nativeEvents.indexOf(prompt)).some(event=>event.kind==='stop' && !event.agent_id);
          const backfill = require('./live_feed_provider_backfill');
          const planCalls = prompt ? nativeEvents.map(backfill.claudeDesktopHistoryPlanCall)
            .filter(call=>call?.query===prompt.native_prompt_id && bindingKeyForWatch(call.watch)===bindingKey) : [];
          const historyPlan = planCalls.at(-1);
          const begin = prompt && !completed
            ? coveredRows.findLastIndex(row => rawEventName(row.body) === 'UserPromptSubmit'
              && row.body?.prompt_id === prompt.native_prompt_id && !subagentIdentityFromBody(row.body)
              && rawEventMatchesWatch('claude',row.body,wt)) : -1;
          const scratch = ring.ensure(id).norm_state;
          if (begin >= 0) for (const row of coveredRows.slice(begin)) {
            if (row.body && (row.body.prompt_id == null || row.body.prompt_id === prompt.native_prompt_id)
              && !subagentIdentityFromBody(row.body) && rawEventMatchesWatch('claude',row.body,wt)) {
              const plan = require('./claude_desktop_plan');
              const planResult = plan.isClaudeDesktopPlanTool(row.body)
                && rawEventName(row.body) === 'PostToolUse';
              const matched = planResult && planCalls.find(call=>call.id===row.body.tool_use_id
                && call.tool===row.body.tool_name && call.input_hash===require('./claude_tool_decision').inputHash(row.body.tool_input));
              if (planResult && !matched && historyPlan && row.t_ms >= historyPlan.at) {
                scratch.claudeDesktopPlan ||= structuredClone(historyPlan.plan);
                scratch.claudeDesktopPlanQuery ||= historyPlan.query;
              }
              const events = normalizeHookEvent('claude',row,{state:scratch,tracking:wt,
                claudeCurrentPromptId:prompt.native_prompt_id});
              if (planResult && !matched) {
                const own = plan.ownsClaudeDesktopPlanHook(wt,row.body) && row.body.prompt_id === prompt.native_prompt_id;
                ring.append(id,events.filter(event=>event.native_todo_source===plan.SOURCE
                  || own && event.kind==='tool_end' && event.tool_use_id===row.body.tool_use_id));
              }
            }
          }
          if (historyPlan && !completed) {
            // The transcript supplies state through its latest owned result. A
            // later hook can still finish a call the transcript only opened.
            if (!scratch.claudeDesktopPlan || scratch.claudeDesktopPlan.query !== historyPlan.query) {
              scratch.claudeDesktopPlan = structuredClone(historyPlan.plan);
              scratch.claudeDesktopPlanQuery = historyPlan.query;
            }
          }
          // An answer can have reached the durable transcript while its hook was
          // never delivered. Settle only the exact parsed own current-query call;
          // matching question text alone cannot distinguish two identical Asks.
          const questions = ring.ensure(id).norm_state.claudePendingQuestions;
          if (begin >= 0 && questions?.pending.size) {
            const host = '';
            const evidence = require('./live_feed_provider_backfill').claudeNativeQuestionHistoryEvidence;
            for (const event of nativeEvents) {
              const proof = event.kind === 'gate_answered' && evidence(event);
              if (!proof || proof.session_id !== wt.session_id || proof.source_host !== host
                || proof.native_prompt_id !== prompt.native_prompt_id) continue;
              for (const [key,pending] of questions.pending) if (pending.tool_use_id === proof.tool_use_id) {
                questions.pending.delete(key);questions.settled.add(key);
              }
            }
          }
        }
        const latest = coveredRows.length ? Number(coveredRows[coveredRows.length - 1].seq) : 0;
        if (agyPlan) {
          // A timestamp grace cannot establish native coverage of a result.
          // Keep Post tools available to the exact own normalizer scratch.
          for (const row of coveredRows) if (rawEventName(row.body) !== 'PostToolUse'
            && !agyPlan.joined.has(row.seq) && !agyPlan.held.has(row.seq)) agyPlan.covered.add(row.seq);
        } else if (latest > 0) {
          // A root artifact covers parent events only. Its clock (including the
          // hook-delivery grace) cannot cover a separately identified child's
          // hooks. Reuse the same preserved-child path for Claude and Codex.
          const provider = providerLogKey(wt);
          const coveredChild = ['claude','codex'].includes(provider) ? coveredRows.find((row) => {
            if (preserveClaudeHandback(row)) return true;
            const child = row.body && typeof row.body === 'object' && subagentIdentityFromBody(row.body);
            return child && rawEventMatchesFeedWatch(provider,row.body,wt)
              && (provider !== 'claude' || claudeCallbackHookScope(row.body,wt,child.id));
          }) : null;
          // The covered hook rows of a joined code-mode cell that still serve it: every row of a hook-served cell (the
          // rebuild left that cell out), and the PostToolUse that ends a cell the rebuild left open.
          const reopened = new Set();
          for (const row of codexHookRows) {
            const cell = codexJoin && codexJoin.joined(row.body.tool_use_id);
            if (cell && (cell.owner === 'hook' || (rawEventName(row.body) === 'PostToolUse' && !cell.end))) reopened.add(Number(row.seq));
          }
          const firstReadSeq = Math.min(coveredChild && Number(coveredChild.seq) > 0 ? Number(coveredChild.seq) : Infinity,
            ...coveredRows.filter((row) => reopened.has(Number(row.seq))).map((row) => Number(row.seq)));
          if (Number.isFinite(firstReadSeq)) {
            const seqs = new Set(coveredRows.filter((row) => Number(row.seq) >= firstReadSeq && !reopened.has(Number(row.seq))
              && !preserveClaudeHandback(row)
              && !(row.body && typeof row.body === 'object' && subagentIdentityFromBody(row.body))).map((row) => Number(row.seq)));
            ring.ensure(id).last_raw_seq = firstReadSeq - 1;
            coveredParentSeqsByTaskId.set(id, { entry: ring.ensure(id), seqs });
          } else ring.ensure(id).last_raw_seq = latest;
        }
        if (isCodex && coveredRows.length) {
          const toolId = (row) => (typeof row.body?.tool_use_id === 'string' ? row.body.tool_use_id : '');
          const parentTool = (row, name) => row.body && typeof row.body === 'object' && rawEventName(row.body) === name
            && !subagentIdentityFromBody(row.body) && toolId(row) && rawEventMatchesWatch('codex', row.body, wt);
          const ended = new Set(coveredRows.filter((row) => parentTool(row, 'PostToolUse')).map(toolId));
          // A joined code-mode cell's own hooks are settled by the join (fill below), not by this count.
          const joinedCell = (row) => !!(codexJoin && codexJoin.joined(toolId(row)));
          const joinedEvents = new Set(codexJoin ? codexCells.filter((cell) => cell.toolUseId)
            .flatMap((cell) => [cell.start, cell.end].filter(Boolean)) : []);
          const ids = new Set(coveredRows.filter((row) => parentTool(row, 'PreToolUse') && !ended.has(toolId(row))
            && !joinedCell(row)).map(toolId));
          const parentEvents = nativeEvents.filter((event) => !event.agent_id && !joinedEvents.has(event));
          const open = Math.max(0, parentEvents.filter((event) => event.kind === 'tool_start').length
            - parentEvents.filter((event) => event.kind === 'tool_end').length);
          if (ids.size) codexCoveredCallsByTaskId.set(id, { entry: ring.ensure(id), ids, open });
          // The rebuild served the turn's prompt from the rollout and skipped its prompt hook, so the normalizer never
          // saw that turn: seed it, so a later prompt hook naming the same running turn reads as the steer it is
          // (live_turn_normalizer.js; local capture c21: a CLI answer typed into the running turn opened a new served turn).
          const lastPrompt = [...coveredRows].reverse().find((row) => row.body && typeof row.body === 'object'
            && rawEventName(row.body) === 'UserPromptSubmit' && !subagentIdentityFromBody(row.body)
            && rawEventMatchesWatch('codex', row.body, wt));
          const promptTurn = typeof lastPrompt?.body?.turn_id === 'string' ? lastPrompt.body.turn_id.trim() : '';
          if (promptTurn) ring.ensure(id).norm_state.lastParentPromptTurnId = promptTurn;
        }
      } catch {
        /* no raw high-water is still safe: replay keys suppress exact duplicates */
      }
    }
  }

  /**
   * Lazy pull: drain the task's provider slice of the raw hook tap into its normalized ring.
   * Seq-based high-water dedup (hook_event_log seq is globally monotonic) so a same-millisecond
   * boundary can never skip or duplicate an event. Any error leaves the retained ring intact.
   */
  // Claude's Stop.background_tasks[] is heterogeneous: `type:'subagent'` rows are Task/Agent
  // children, while `type:'shell'` rows are supervised commands. Only the former belong in the
  // child roster. The no-type fallback preserves older captures that predate the discriminator;
  // an explicit non-subagent type is never guessed into the child lane.
  function isClaudeSubagentRosterEntry(task) {
    if (!task || typeof task !== 'object') return false;
    const type = String(task.type || '').trim().toLowerCase();
    if (type) return type === 'subagent';
    return !!String(task.id || '').trim() && !Object.prototype.hasOwnProperty.call(task, 'command');
  }

  // claude roster-diff (item 3a): fold one Stop's SUBAGENT running-set into the aux carry.
  // A roster id present at the previous Stop but absent now = that child finished, at this Stop's ts.
  function observeClaudeRosterDiff(entry, body, absMs) {
    const roster = claudeRoster(entry);
    const tasks = Array.isArray(body.background_tasks) ? body.background_tasks : [];
    const running = new Set();
    for (const t of tasks) {
      if (!t || String(t.status || '').trim().toLowerCase() !== 'running') continue;
      if (!isClaudeSubagentRosterEntry(t)) continue;
      const id = String(t.id || '').trim();
      if (id) { running.add(id); roster.ids.add(id); }
    }
    roster.peak = Math.max(roster.peak, running.size);
    if (roster.prev) {
      for (const id of roster.prev) {
        if (!running.has(id)) { roster.done += 1; roster.single_done_ms = absMs; }
      }
    }
    roster.prev = running;
  }

  // End-of-fill flush of the idle-guarded child stops (item 4 / P6). A SubagentStop still buffered
  // here had NO renewed same-child activity after it in the rows just processed → it is the child's
  // real terminal stop. Commit it: mark the child done and (when it carried a final message) append
  // the child's green terminal row. The committed seq is remembered so a later-fill resume can retract.
  function flushPendingChildStops(taskId, entry) {
    const aux = entry.subagent_aux;
    if (!aux || !aux.pending_stop) return;
    // Corroboration guard (SubagentGrading Lane 3 canary, claude 2.1.215): the platform emits
    // SubagentStop for PHANTOM agent_ids that never spawned a real child — no SubagentStart, no
    // child-tagged tool hook, absent from Stop.background_tasks[]. Byte census of the canary
    // (claude/basic-sub-agent/baseline, one session): 5 hook agent_ids = 1 FULLY-corroborated child
    // (agent_0d49: SubagentStart + 16 tool hooks + SubagentStop) + 1 TOOL-ONLY corroborated fragment
    // (agent_f0cf: a lone PreToolUse, no Start, no Stop) + 3 STOP-ONLY phantoms (agent_0d17/b57b/e56d:
    // SubagentStop with no Start/tool). The single roster child (a70…, Stop.background_tasks[]) is a
    // DISJOINT namespace — it does not join to any agent_id (ground_truth_subagents.channel_summary:
    // roster_children 1, hook_agent_ids 5, join_clean false). A buffered stop for a phantom id would
    // otherwise paint a phantom DONE child on every replay (only the 3 stop-only ids buffer a stop;
    // the tool-only fragment never does — it has no Stop). So
    // commit a buffered stop ONLY when its child is corroborated by same-session evidence: it was
    // already observed via a NON-stop child event (a child-tagged tool hook / SubagentStart /
    // PermissionRequest drove observeSubagent → it is in the ring snapshot) OR it appears in the
    // claude roster (Stop.background_tasks[]). Real codex/claude children always qualify (they do
    // tool work / enter the roster); the stop-only phantoms do not. Same spirit as the Lane-0
    // phantom-child identity guard (subagentIdentityFromBody).
    const corroboratedIds = new Set(ring.subagentSnapshot(taskId).map((a) => a.id));
    const rosterIds = (entry.claude_roster && entry.claude_roster.ids) || null;
    if (rosterIds) for (const id of rosterIds) corroboratedIds.add(id);
    for (const id of Object.keys(aux.pending_stop)) {
      const p = aux.pending_stop[id];
      // A yielded child can have its own positively observed work still live.
      // Silence/Handback is not a terminal for that work. A later exact child
      // terminal replaces this buffered stop after the shared reducer settles
      // those same owner-scoped jobs.
      if (claudeSummaryOnlyChild(ring.snapshot(taskId, null).events.filter(e => e.agent_id === id),
        ring.subagentSnapshot(taskId).find(a => a.id === id), rosterIds)) {
        delete aux.pending_stop[id];
        continue;
      }
      if (!corroboratedIds.has(id) && !claudeCallbackStopCorroborated(entry,id,p)) {
        delete aux.pending_stop[id]; // uncorroborated stop-only id — never paint a phantom child
        continue;
      }
      if (p.desktopHandbackPending) continue;
      if (p.claudeBackgroundPending) {
        if (ring.subagentSnapshot(taskId).find(a=>a.id===id)?.state === 'cancelled') {
          delete aux.pending_stop[id]; continue;
        }
        ring.observeSubagent(taskId, { id, name:p.name, type:p.type, abs_ms:p.abs_ms, state:'working',
          ...(p.name_from_type ? {name_from_type:true} : {}) });
        continue;
      }
      ring.observeSubagent(taskId, { id, name: p.name, type: p.type, abs_ms: p.abs_ms, state: 'done',
        ...(p.name_from_type ? { name_from_type: true } : {}) });
      const lam = clampBlock(p.lam || '', CAPS.stopText);
      if (lam || p.blankClaudeStop) {
        ring.append(taskId, [{
          abs_ms: p.abs_ms,
          kind: 'stop',
          text: lam,
          agent_id: id,
          ...(p.name ? { agent_name: p.name } : {}),
          ...(p.type ? { agent_type: p.type } : {}),
        }]);
        aux.committed_stop[id] = entry.next_seq - 1;
        if (p.desktopChildDuration) {
          aux.desktop_child_durations.set(id, { ...p.desktopChildDuration, stopSeq: aux.committed_stop[id] });
        }
      }
      delete aux.pending_stop[id];
    }
  }

  // Single-child claude: the ONLY unambiguous roster→hook-child join (item 3a). When exactly one
  // roster child ran this turn AND exactly one hook child is observed, they are the same child →
  // flip it done at the recorded roster-disappearance ts. Multi-child slots do NOT flip here; they
  // surface the count-level subagent_summary instead (roster ids are disjoint from hook agent_ids
  // and hook children carry no description, so per-child attribution would be a fabricated join).
  function flushClaudeSingleChildDone(taskId, entry, providerKey) {
    if (providerKey !== 'claude') return;
    const roster = entry.claude_roster;
    if (!roster || roster.ids.size !== 1 || roster.done < 1) return;
    const observed = ring.subagentSnapshot(taskId);
    if (observed.length !== 1 || ['done','cancelled'].includes(observed[0].state)) return;
    if (entry.subagent_aux?.pending_stop?.[observed[0].id]?.desktopHandbackPending) return;
    const restart = entry.subagent_aux?.desktop_child_restart?.get(observed[0].id);
    const restartAt = restart?.at ?? restart;
    if (Number.isFinite(restartAt) && roster.single_done_ms < restartAt) return;
    // Parent roster disappearance cannot overrule positively owned child work
    // or its still-unresolved yielded terminal episode.
    if (claudeChildHookQueries.has(entry) && (entry.subagent_aux?.pending_stop?.[observed[0].id]?.claudeBackgroundPending
      || claudeBackgroundByTaskId.get(String(taskId))?.tasks.some(t=>t.agent_id===observed[0].id))) return;
    ring.observeSubagent(taskId, { id: observed[0].id, abs_ms: roster.single_done_ms || undefined, state: 'done' });
  }

  // Claude 2.1.267 summary and 2.1.317 prompt-suggestion forks can emit child-tagged
  // PreToolUse followed by PostToolBatch explicitly denying all tools. The installed
  // writers use the exact messages below and skipTranscript/skipCacheWrite. Match the complete
  // attempted batch, not merely an unknown agent_id: real late-attached children often
  // lack SubagentStart in the retained hook window. Keep raw/normalized attempts intact.
  function observeClaudeSummaryQuery(taskId, entry, wt, body, absMs) {
    if (!wt.session_id || body.session_id !== wt.session_id) return;
    const aux = subagentAux(entry);
    if (!aux.claude_child_evidence) aux.claude_child_evidence = new Map();
    const evidenceFor = (id) => {
      if (!aux.claude_child_evidence.has(id)) aux.claude_child_evidence.set(id, { real: false, attempts: new Map() });
      return aux.claude_child_evidence.get(id);
    };
    const corroborate = (id) => {
      const evidence = evidenceFor(id);
      if (evidence.real) return;
      evidence.real = true;
      evidence.attempts.clear();
      delete evidence.completedSummary;
      delete evidence.completedSummaryScope;
      // A start need not emit any normalized content. Preserve its revocation across cache
      // restore as well as the original positive classification; neither is a made-up stop.
      if (ring.snapshot(taskId, null).events.some((e) => e.agent_id === id && e.claude_summary_only === true)) {
        ring.append(taskId, [{ abs_ms: absMs, kind: 'meta', agent_id: id, claude_summary_only: false }]);
      }
    };
    const eventName = rawEventName(body);
    if (!body.agent_id && eventName === 'PostToolUse' && /^(Agent|Task)$/.test(body.tool_name || '')) {
      const response = parsedToolResponse(body);
      const launchedId = String(response?.agentId || response?.agent_id || '').trim();
      if (launchedId) corroborate(launchedId);
    }
    const child = subagentIdentityFromBody(body);
    if (!child) return;
    const evidence = evidenceFor(child.id);
    const scope = claudeInternalQueryScope(body);
    if (child.name || child.type || entry.claude_roster?.ids.has(child.id)) corroborate(child.id);
    if (evidence.real) return;
    if (eventName === 'SubagentStop') return; // an uncorroborated stop alone is already guarded
    if (eventName === 'PreToolUse') {
      if (!body.tool_use_id || !body.tool_name) corroborate(child.id);
      else evidence.attempts.set(body.tool_use_id, { name: body.tool_name, input: body.tool_input, scope });
      return;
    }
    if (eventName !== 'PostToolBatch') { corroborate(child.id); return; }
    const calls = Array.isArray(body.tool_calls) ? body.tool_calls : [];
    // The native hook forwarder can deliver the same completed batch twice.
    if (!evidence.attempts.size && scope === evidence.completedSummaryScope
      && isDeepStrictEqual(calls, evidence.completedSummary)) return;
    const matched = claudeInternalQueryBatchMatches(calls,evidence.attempts,scope);
    if (!matched) { corroborate(child.id); return; }
    const existing = ring.snapshot(taskId, null).events.filter((e) => e.agent_id === child.id);
    if (evidence.real || existing.some((e) => e.kind !== 'tool_start' && e.claude_summary_only !== true)) return;
    ring.append(taskId, [{ abs_ms: absMs, kind: 'meta', agent_id: child.id,
      claude_summary_only: true, tool_use_ids: calls.map((call) => call.tool_use_id) }]);
    evidence.completedSummary = calls;
    evidence.completedSummaryScope = scope;
    evidence.attempts.clear();
  }

  const pendingPluginWakePrompts = new WeakMap();
  function localPluginWakeRole(task, watch, row, entry, captureNative = null) {
    if (!task || watch.surface!=='plugin' || watch.source !== 'local') return null;
    let attempted = false, classification = 'origin_unresolved';
    try {
      const schedule=require('./claude_native_schedules');
      const prior=schedule.pluginWakeSubmit(hookEventLog.since('claude',''),watch,row,row.t_ms,Date.parse(task.created_at));
      if(!prior)return null;
      attempted = true;
      if(!providerHistoryLoader)return 'origin_unresolved';
      const turn=entry.turn_id, watchView=JSON.stringify(watch), generation=task.created_at, query=row.body.prompt_id;
      const selection={nativePromptId:query};
      const history=typeof providerHistoryLoader==='function'?providerHistoryLoader(watch,selection):providerHistoryLoader.load(watch,selection);
      const prompt=history?.generations?.flatMap(g=>g.events||[]).findLast(e=>e.kind==='prompt'&&!e.agent_id);
      const proof=require('./live_feed_provider_backfill').claudeNativeCurrentPromptEvidence(prompt);
      if(typeof options.isTaskCurrent==='function'&&options.isTaskCurrent(task)!==true
        ||!proof?.clock_eligible||proof.source_current?.()!==true||proof.native_prompt_id!==query||proof.abs_ms>row.t_ms
        ||proof.session_id!==watch.session_id||proof.source_host!==''||proof.transcript_path!==watch.transcript_path
        ||proof.workspace_path!==watch.workspace_path||liveFeedWatchBinding(task)!==watch||JSON.stringify(watch)!==watchView
        ||task.created_at!==generation||ring.ensure(task.id)!==entry||entry.turn_id!==turn)return 'origin_unresolved';
      const origin=proof.scheduled_origin;
      if(!origin) {
        classification = prompt.prompt_origin==='human' && proof.raw_preview===row.body.prompt ? 'human' : 'origin_unresolved';
        return classification;
      }
      const body=prior.body, [job]=body.session_crons;
      const matched=origin.callback.message.content===row.body.prompt&&origin.rootPrompt===body.prompt_id
        &&origin.jobId===job.id&&origin.cron===job.schedule&&origin.finalText===body.last_assistant_message
        &&origin.stopAt>=prior.t_ms&&origin.stopAt<proof.abs_ms;
      if(matched) captureNative?.(prompt);
      classification = matched ? 'native_system' : 'origin_unresolved';
      return classification;
    } catch { return 'origin_unresolved'; }
    finally {
      if (attempted) recordBackground('retained-source-attempt', { task_id:String(task.id),
        source_kind:'claude-plugin-scheduled-prompt-origin', input:{ hook_seq:row.seq, hook_at_ms:row.t_ms,
          at_ms:now(), result:classification } });
    }
  }

  function recoverPluginWakePrompt(task, watch, entry) {
    const pending = pendingPluginWakePrompts.get(entry);
    if (!pending) return;
    const { row, prompt, turn, scope, generation, fingerprint } = pending;
    const current = () => {
      try {
        const rows = hookEventLog.since('claude', '');
        return task === pending.task && task?.watch_tracking === watch && watch === pending.watch
          && typeof options.isTaskCurrent === 'function' && options.isTaskCurrent(task) === true
          && task.created_at === generation && pluginWindowWatchSignature(watch) === scope && ring.ensure(task.id) === entry
          && entry.turn_id === turn && entry.turn_prompt === prompt && prompt.prompt_origin === 'origin_unresolved'
          && row.body && hookFingerprint(row.body) === fingerprint
          && rows.some(retained => retained.seq === row.seq && retained.t_ms === row.t_ms && retained.body === row.body)
          && !rows.some(later => later.seq > row.seq && later.body?.session_id === watch.session_id
            && later.body.transcript_path === watch.transcript_path && !subagentIdentityFromBody(later.body)
            && ['UserPromptSubmit', 'Stop', 'SessionStart', 'SessionEnd'].includes(rawEventName(later.body)));
      } catch { return false; }
    };
    if (!current()) { pendingPluginWakePrompts.delete(entry); return; }
    let native;
    const role = localPluginWakeRole(task, watch, row, entry, prompt => { native = prompt; });
    if (role === 'native_system' && current()
      && ring.adoptClaudePluginWakePrompt(task.id, native, { entry, prompt, turn, row, watch, current })) {
      pendingPluginWakePrompts.delete(entry);
    }
    if (role === 'human') pendingPluginWakePrompts.delete(entry);
  }

  function claudeCliRelinkedCron(task, watch, row, entry, lastConsumedSeq) {
    if (!task || !providerHistoryLoader || watch.kind !== 'ide_agent' || watch.provider !== 'claude'
      || watch.surface !== 'cli' || watch.source !== 'local' || watch.host || watch.remote_host
      || watch.source_kind || watch.execution_mode && watch.execution_mode !== 'local'
      || watch.ordinary_content_optin !== true || watch.stream_optin === false) return null;
    const generation = task.created_at;
    const birth = Date.parse(generation);
    const linked = Date.parse(watch.linked_at);
    const oldPrompt = entry.turn_prompt;
    const previousScheduled = oldPrompt?.prompt_origin === 'native_pending_cron_match'
      && oldPrompt.prompt_origin_source === 'native-pending-cron-match';
    const oldStop = entry.events.findLast(event => event.kind === 'stop' && !event.agent_id);
    const stopped = entry.event_abs_ms.get(oldStop?.seq);
    const observed = now();
    const query = row.body?.prompt_id;
    const hint = require('./done_detection').classifyClaudePromptOrigin(row.body);
    // Native submit and automatic relink may arrive in either order. Both must
    // follow the consumed Stop and already exist when we read the callback.
    if (!Number.isSafeInteger(stopped) || !(birth <= stopped && stopped < linked && linked <= observed
        && stopped < row.t_ms && row.t_ms <= observed)
      || (oldPrompt?.prompt_origin !== 'human' && !previousScheduled) || !oldPrompt.native_prompt_id || oldPrompt.native_prompt_id === query
      || oldPrompt.seq >= oldStop.seq || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(query || '')
      || row.body.manual === true || hint.source === 'native-human-hint' || hint.source === 'native-origin-contradiction') return null;

    try {
      const hooks = hookEventLog.since('claude', new Date(birth).toISOString()).filter(hook =>
        hook.t_ms <= row.t_ms && hook.seq <= row.seq && !subagentIdentityFromBody(hook.body)
        && rawEventMatchesWatch('claude', hook.body, watch) && claudeScheduledHookScope(hook.body, watch)
        && claudeSourceEpochMatches(hook.body, watch));
      const submit = hooks.find(hook => hook.seq === row.seq && hook.t_ms === row.t_ms && hook.body === row.body);
      if (!submit) return null;
      const stops = hooks.filter(hook => rawEventName(hook.body) === 'Stop');
      const stop = stops.at(-1);
      const pending = stop?.body.session_crons;
      if (stop?.t_ms !== stopped || stop.seq > lastConsumedSeq || stop.body.prompt_id !== oldPrompt.native_prompt_id
        || !Array.isArray(pending) || pending.length !== 1 || pending[0].recurring !== false
        || pending[0].prompt !== row.body.prompt) return null;

      const turn = entry.turn_id;
      const watchView = JSON.stringify(watch);
      const current = () => liveFeedWatchBinding(task) === watch && task.created_at === generation
        && JSON.stringify(watch) === watchView && ring.ensure(task.id) === entry
        && entry.turn_id === turn && entry.turn_prompt === oldPrompt
        && (typeof options.isTaskCurrent !== 'function' || options.isTaskCurrent(task) === true);
      const selection = { nativePromptId: query };
      let history;
      try {
        history = typeof providerHistoryLoader === 'function'
          ? providerHistoryLoader(watch, selection) : providerHistoryLoader.load(watch, selection);
      } catch { /* The bounded source can still be unavailable. */ }
      if (!current()) return null;
      const native = history?.generations?.flatMap(generation => generation.events || [])
        .findLast(event => event.kind === 'prompt' && !event.agent_id);
      const proof = require('./live_feed_provider_backfill').claudeNativeCurrentPromptEvidence(native);
      // A prior census and equal text only make the missing query worth another
      // read. Do not consume its hook or publish an inferred human turn yet.
      const currentSource = proof?.source_current?.() === true;
      if (!current()) return null;
      if (history?.pending || !native || native.native_prompt_id !== query && native.abs_ms <= stopped
        || native.native_prompt_id === query && !currentSource) return CLAUDE_CLI_CRON_PENDING;
      const origin = proof?.scheduled_origin;
      if (!origin || !proof.clock_eligible || !currentSource
        || proof.native_prompt_id !== query || proof.abs_ms < stopped || proof.abs_ms > row.t_ms
        || proof.session_id !== watch.session_id || proof.source_host !== ''
        || proof.transcript_path !== watch.transcript_path || proof.workspace_path !== watch.workspace_path
        || origin.fire.taskId !== pending[0].id) return null;

      // The original consumed Stop belongs to the previous link. The regular
      // native schedule check also binds the tool/result, fire and exact submit.
      // Each loop arm carries its own Stop, including the earlier arms.
      const priorPrompt = origin.loop ? origin.prompt : origin.human;
      if (priorPrompt.promptId !== oldPrompt.native_prompt_id
        || previousScheduled !== (origin.loop === true && origin.arms.length > 1)) return null;
      const receipt = require('./signal_session/claude_cli318_schedule').originHooks(
        origin, origin.loop ? hooks : hooks.filter(hook => rawEventName(hook.body) !== 'Stop' || hook === stop), watch);
      if (origin.loop && (receipt.consumed.at(-1) !== submit || receipt.consumed.at(-2) !== stop
        || receipt.consumed.slice(0, -1).some(hook => hook.seq > lastConsumedSeq))) return null;
      return receipt.hookAt === row.t_ms && receipt.promptId === query ? origin.fire.taskId : null;
    } catch { return null; }
  }

  function fillRingFromHookLog(taskId, wt, retainedRows = null, task = null) {
    if (!hookEventLog) return;
    const providerKey = providerLogKey(wt);
    if (!providerKey) return; // lifecycle-only platform: no raw hook flow
    const entry = ring.ensure(taskId);
    const lastConsumedSeq = entry.last_raw_seq;
    recoverPluginWakePrompt(task, wt, entry);
    const desktop = providerKey === 'claude' && require('./claude_desktop_cancellation');
    const acquiredWake = task?.watch_tracking === wt && desktop && desktop.currentPluginBackgroundChildWake(wt,now());
    if (acquiredWake && acquiredWake.parentPrompt === entry.turn_prompt?.native_prompt_id && acquiredWake.seq <= entry.last_raw_seq) {
      // A previous fill consumed the raw wake while its own child source was
      // pending. Apply the same admitted interval, with the original clock.
      const aux = subagentAux(entry), {child,at} = acquiredWake;
      const older = aux.desktop_child_restart.get(child.id);
      const lane = ring.subagentSnapshot(taskId).find(row=>row.id===child.id);
      if (lane && lane.state !== 'cancelled' && (!older || (older.at ?? older) < at) && !(lane.state === 'done' && lane.last_ms > at)) {
        aux.desktop_child_restart.set(child.id,acquiredWake);
        delete aux.committed_stop[child.id];
        delete aux.pending_stop[child.id];
        if (lane.last_ms <= at) ring.observeSubagent(taskId,{...child,abs_ms:at,state:'working'});
        ring.append(taskId,[{abs_ms:at,kind:'meta',agent_id:child.id}]);
      }
    }
    let cliQueries=null;
    if(providerKey==='claude'&&platformIdForWatch(wt)==='claude-code'){
      // Private live hook custody, never serialized or restored from an archive.
      // Relink, task replacement, source loss and host changes cannot lend an old invocation.
      const scope = claudeChildHookScopeKey(wt, task);
      cliQueries=claudeChildHookQueries.get(entry);
      if(!cliQueries||cliQueries.scope!==scope){cliQueries={scope,root:null,children:new Map()};claudeChildHookQueries.set(entry,cliQueries);}
      // A cold-open native history can cover the original prompt hook. Its
      // current ring identity is still the parent of later admitted tool hooks.
      const p=entry.turn_prompt;
      if(cliQueries.root&&(cliQueries.root.seq!==p?.seq||cliQueries.root.turn!==entry.turn_id
        ||cliQueries.root.query!==p?.native_prompt_id)){
        for(const q of cliQueries.children.values()){for(const id of q.callbacks)if(id!==q.active)q.retired.add(id);q.callbacks.clear();q.handback=null;}
        cliQueries.root=null;
      }
      if(!cliQueries.root&&typeof p?.native_prompt_id==='string')cliQueries.root={query:p.native_prompt_id,
        seq:p.seq,turn:entry.turn_id,at:entry.event_abs_ms.get(p.seq),candidates:new Map()};
    }
    const callbackCarries = [...(cliQueries?.root?.candidates.values() || [])]
      .filter(handback => handback.workingCarry?.delivery);
    try {
      // Keep the exact delivery receipt in range while its prior child is carried.
      // The seq high-water still prevents reprocessing any older hook.
      const retainedAgyPlan = providerKey === 'gemini' ? agyHistoryPlans.get(String(taskId)) : null;
      const sinceMs = Math.min(entry.last_raw_t_ms, ...callbackCarries.map(h => h.workingCarry.delivery.t_ms));
      const sinceIso = !retainedAgyPlan && sinceMs ? new Date(sinceMs - 1).toISOString() : '';
      const rows = retainedRows || hookEventLog.since(providerKey, sinceIso) || [];
      if (!retainedRows && callbackCarries.length) {
        const retained = new Map(rows.map(row => [row?.seq, row?.t_ms]));
        for (const handback of callbackCarries) {
          const delivery = handback.workingCarry.delivery;
          if (retained.get(delivery.seq) !== delivery.t_ms) delete handback.workingCarry;
        }
      }
      if (retainedAgyPlan?.entry === entry && agyTailEnvFlagEnabled()
        && retainedAgyPlan.lease.sourceStatus(wt) === 'source-changed' && retainedAgyPlan.lease.sameFile(wt)) {
        const plan = retainedAgyPlan;
        let refreshed = null;
        try {refreshed = typeof providerHistoryLoader === 'function' ? providerHistoryLoader(wt) : providerHistoryLoader?.load(wt);} catch {}
        const lease = agyHistorySourceLease(refreshed), provenance = agyHistoryProvenance(refreshed), query = provenance?.queries.at(-1);
        const compatible = query?.user_step === plan.query.user_step && query?.user_sha256 === plan.query.user_sha256
          && plan.query.calls.every(old => query.calls.some(next => JSON.stringify(next) === JSON.stringify(old)))
          && plan.query.entry_roles.every(old => query.entry_roles.some(next => JSON.stringify(next) === JSON.stringify(old)));
        if (lease && compatible && lease.current(wt,{query_step:query.user_step,query_sha256:query.user_sha256})) {
          plan.lease=lease;plan.query=query;plan.history=refreshed;
          plan.nativeEvents=refreshed.generations.flatMap(generation=>generation.events || []);
          for (const role of query.entry_roles.filter(role=>role.role==='supersede' && role.event_kind==='gate_answered')) {
            if (plan.nativeAnswerOrders.has(role.event_order)) continue;
            const calls=query.calls.filter(call=>call.planner_step<role.step_index);
            const call=calls.at(-1), ownJoin=[...plan.joined.values()].find(join=>join.planner_step===call?.planner_step && join.tool_ordinal===call?.tool_ordinal);
            const event=plan.nativeEvents[role.event_order];
            if (!ownJoin || call?.name!=='ask_question' || event?.kind!=='gate_answered' || !Number.isFinite(event.abs_ms)
              || !lease.current(wt,{query_step:query.user_step,query_sha256:query.user_sha256}) || ring.ensure(taskId)!==entry) continue;
            ring.append(taskId,[event]);plan.nativeAnswerOrders.add(role.event_order);
            if (entry.norm_state.pendingGate?.stepIdx===ownJoin.tool_step) entry.norm_state.pendingGate=null;
          }
        }
      }
      if (retainedAgyPlan?.entry === entry && retainedAgyPlan.rowLease
        && agyTailEnvFlagEnabled() && retainedAgyPlan.lease.signatureCurrent(wt)) {
        const plan = retainedAgyPlan;
        const current = () => ring.ensure(taskId) === entry && bindingByTaskId.get(String(taskId)) === plan.bindingKey
          && agyTailEnvFlagEnabled() && plan.lease.current(wt,{query_step:plan.query.user_step,query_sha256:plan.query.user_sha256});
        const qualified=plan.lease.qualifyHookRows(rows,wt,{query_step:plan.query.user_step,query_sha256:plan.query.user_sha256});
        const next = reconcileAgyParentInvocations({history:plan.history,rows:qualified?.rows || [],watch:plan.lease.effective_watch,
          enabled:true,sourceAvailable:true,current,expectedBinding:plan.lease.effective_binding_sha256,
          expectedSourceSha256:plan.lease.source_sha256,expectedQuerySha256:plan.query.user_sha256,queryStep:plan.query.user_step});
        const newJoins = next.joins.filter(join => !plan.joined.has(join.hook_seq));
        for (const join of newJoins) {
          const whollyNew = join.planner_step > plan.initialPlannerStep
            && join.history_event_orders.every(order=>!plan.knownHistoryOrders.has(order));
          if (whollyNew && current() || ring.retireAgyHistoryRows?.(taskId,plan.rowLease,join.history_event_orders,current) === true) {
            for (const order of join.history_event_orders) plan.knownHistoryOrders.add(order);
            plan.joined.set(join.hook_seq,join);plan.held.delete(join.hook_seq);
          } else plan.held.add(join.hook_seq);
        }
        for (const row of rows) if (plan.query.calls.length && rawEventMatchesWatch('gemini',row?.body,wt)
          && !subagentIdentityFromBody(row.body) && rawEventName(row.body)==='PreToolUse' && !plan.joined.has(row.seq)) plan.held.add(row.seq);
        plan.reconciliation=next;
      }
      for (const row of rows) {
        if (!row || !Number.isFinite(row.seq)) continue;
        const plan = providerKey === 'gemini' ? agyHistoryPlans.get(String(taskId)) : null;
        if (plan) {
          if (plan.bindingKey !== bindingByTaskId.get(String(taskId))) continue;
          if (plan.entry !== entry) {
            // Keep exact former overlay refusals through a ring reset. Loss of
            // in-memory ownership cannot grant raw standalone admission.
            for (const seq of plan.joined.keys()) plan.held.add(seq);
            plan.entry=entry;plan.rowLease=null;
            plan.reconciliation={status:'attribution-hold',reason:'ring-source-not-reacquired'};
            if (plan.lease.signatureCurrent(wt)) backfillAttemptByTaskId.delete(String(taskId));
          }
          plan.sourceStatus = agyTailEnvFlagEnabled() ? plan.lease.sourceStatus(wt) : 'source-disabled';
          if (plan.sourceStatus === 'current' && ['PreToolUse','PostToolUse'].includes(rawEventName(row.body))
            && rawEventMatchesWatch('gemini',row.body,wt) && !subagentIdentityFromBody(row.body)) {
            const values=[row.body,row.body?.payload,row.body?.toolCall,row.body?.payload?.toolCall]
              .filter(value=>value && typeof value==='object' && !Array.isArray(value))
              .flatMap(value=>['stepIdx','step_index'].filter(key=>Object.hasOwn(value,key)).map(key=>value[key]));
            // Explicit older native positions cannot belong to the latest USER.
            // Receipt time and the two-second grace never move a prior result.
            if (values.length && values.every(value=>Number.isSafeInteger(value) && value>=0 && value===values[0])
              && values[0] <= plan.query.user_step) {plan.covered.add(row.seq);continue;}
          }
          if (plan.held.has(row.seq) || plan.covered.has(row.seq) || plan.processed.has(row.seq)) continue;
          // A previously qualified overlay cannot become standalone merely
          // because its source disappeared, changed, or was disabled.
          if (plan.sourceStatus !== 'current' && plan.joined.has(row.seq)) continue;
          plan.processed.add(row.seq);
        } else if (row.seq <= entry.last_raw_seq) continue;
        const coveredParent = coveredParentSeqsByTaskId.get(String(taskId));
        if (coveredParent && coveredParent.entry !== entry) coveredParentSeqsByTaskId.delete(String(taskId));
        else if (coveredParent?.seqs.has(Number(row.seq))) {
          // The rebuild served this parent row; only the covered child rows around it are read.
          entry.last_raw_seq = Math.max(entry.last_raw_seq, row.seq);
          entry.last_raw_t_ms = Number.isFinite(row.t_ms) ? row.t_ms : entry.last_raw_t_ms || 0;
          coveredParent.seqs.delete(Number(row.seq));
          if (!coveredParent.seqs.size) coveredParentSeqsByTaskId.delete(String(taskId));
          continue;
        }
        const heldFrom = { seq: entry.last_raw_seq, t_ms: entry.last_raw_t_ms };
        entry.last_raw_seq = Math.max(entry.last_raw_seq, row.seq);
        entry.last_raw_t_ms = Number.isFinite(row.t_ms) ? row.t_ms : entry.last_raw_t_ms || 0;
        if (!rawEventMatchesFeedWatch(providerKey, row.body, wt)) continue;
        const body = row.body && typeof row.body === 'object' ? row.body : {};
        const absMs = Number.isFinite(row.t_ms) ? row.t_ms : Date.parse(row.t_iso || '') || now();
        const eventName = rawEventName(body);
        // A goal turn's prompt or boundary from the rollout, when it is older than this hook row (lib/codex_goal_live.js).
        if (providerKey === 'codex') {
          const nativeTurnId = typeof body.turn_id === 'string' ? body.turn_id : '';
          applyCodexGoalOps(taskId, wt, absMs, '');
        }

        // ---- CODEX / CLAUDE / GEMINI: per-child observation + idle-guarded child done. ----
        const aux = subagentAux(entry);
        const directChild = subagentIdentityFromBody(body);
        const spawnedChild = spawnedSubagentFromBody(body);
        const child = directChild || spawnedChild;
        const claudeCliCronId = providerKey === 'claude' && !child && eventName === 'UserPromptSubmit'
          ? claudeCliRelinkedCron(task, wt, row, entry, lastConsumedSeq) : null;
        if (claudeCliCronId === CLAUDE_CLI_CRON_PENDING) {
          entry.last_raw_seq = heldFrom.seq;
          entry.last_raw_t_ms = heldFrom.t_ms;
          break;
        }
        const isChildStop = !!directChild && /^(SubagentStop|subagentStop|Stop|stop)$/.test(eventName);
        const isChildBlocked = !!child && eventName === 'PermissionRequest';
        const restart = directChild && aux.desktop_child_restart.get(directChild.id);
        if (isChildStop && restart?.plugin) {
          if (!desktop.pluginBackgroundChildStop(wt,row,restart)) continue;
          aux.desktop_child_restart.set(directChild.id, restart.at);
        }
        if (desktop && !child && eventName === 'UserPromptSubmit') {
          const notice = desktop.desktopChildHandbackNotice(wt, body);
          const pending = notice && aux.pending_stop[notice.id];
          if (pending?.desktopHandbackPending && pending.abs_ms < absMs) {
            const sameQuery = pending.desktopHandbackPending === body.prompt_id;
            const ownsDesktopDuration = desktop.desktopCancellationWatch(wt);
            // The feed cursor advances past the Agent launch while its child runs.
            const hooks = sameQuery || ownsDesktopDuration ? hookEventLog.since(providerKey, '') || [] : [];
            if (!sameQuery || desktop.desktopSameQueryChildHandback(wt, body, pending.abs_ms, hooks)) {
              const candidate = ownsDesktopDuration
                && desktopChildDuration.candidate(wt, body, pending.desktopHandbackPending, pending.abs_ms, absMs, hooks);
              if (candidate) pending.desktopChildDuration = { candidate, scope: claudeChildHookScopeKey(wt, task) };
              delete pending.desktopHandbackPending;
              pending.abs_ms = absMs;
            }
          }
        }
        const cliChild = cliQueries && directChild;
        const priorChildQuery = cliChild && cliQueries.children.get(directChild.id);
        const pendingBackground = cliChild && aux.pending_stop[directChild.id]?.claudeBackgroundPending;
        const background = () => claudeBackgroundByTaskId.get(String(taskId));
        const ownedWork = (state = background()) => (state?.tasks || []).filter(t => t.agent_id === directChild.id);
        const hookSourceMs = cliChild && (Number.isFinite(row.t_ms) ? row.t_ms : Date.parse(row.t_iso || ''));
        const scopedWork = cliChild && body.agent_id === directChild.id
          && typeof body.prompt_id === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(body.prompt_id)
          && Number.isFinite(hookSourceMs)
          && claudeCallbackHookScope(body, wt, directChild.id, ['PostToolUse', 'PostToolUseFailure'].includes(eventName));
        const workOutstanding = cliChild && (pendingBackground?.length || ownedWork().length);
        const cancelledWork = workOutstanding && ring.subagentSnapshot(taskId)
          .some(agent => agent.id === directChild.id && agent.state === 'cancelled');
        // Sparse historical child hooks still supply ordinary child and gate
        // evidence. An exactly bound CLI work episode requires its own scope.
        if (workOutstanding && !scopedWork) continue;
        // The reused callback ID no longer identifies the old execution. All
        // later rows for this child must prove exact ownership and a source
        // clock strictly after promotion, including sparse tool carriers.
        if (Number.isFinite(priorChildQuery?.callbackRenewedAt)
          && (!scopedWork || hookSourceMs <= priorChildQuery.callbackRenewedAt)) continue;
        if (providerKey === 'claude' && !cliChild) {
          const launchOwner = observedClaudePluginLaunch(entry, task, wt, eventName, body, row.t_ms);
          const admitted = observeBackground(taskId, wt, { name: eventName, body }, {
            nowMs: absMs, source: 'hook', ...(launchOwner ? { launch_owner_observed: true } : {}),
          });
          if (admitted && (eventName === 'Stop' || eventName === 'UserPromptSubmit'
            || eventName === 'PostToolUse' && ['TaskStop', 'KillShell'].includes(body.tool_name))) backgroundCheckedByTaskId.delete(String(taskId));
          if (eventName === 'Stop') observeClaudeRosterDiff(entry, body, absMs);
        }
        if (providerKey === 'claude') observeClaudeSummaryQuery(taskId, entry, wt, body, absMs);

        // CLI callback queries use the observed Handback batch binding. SDK
        // Plugin/Desktop stops use their own peer-query namespace instead.
        let callbackCorroboration=null, settledOwnedWork=false;
        if (cliQueries && directChild && typeof body.prompt_id === 'string' && body.prompt_id) {
          const queries=cliQueries.children;
          let query = priorChildQuery;
          if (!query) {
            if(queries.size>=256)queries.delete(queries.keys().next().value);
            query = { active: null, callbacks: new Set(), retired: new Set(), handback: null, stopAt: null,
              callbackRenewedAt: -Infinity,
              backgroundCalls: new Map(), backgroundAt: -Infinity }; queries.set(directChild.id, query);
          }
          if (query.retired.size > 256) continue; // bounded ambiguity refuses until this source entry is replaced
          const orderedWork = scopedWork && absMs >= query.backgroundAt;
          if (query.retired.has(body.prompt_id) || workOutstanding && !orderedWork) continue;
          const handbackBatch=eventName==='PostToolBatch'&&Array.isArray(body.tool_calls)
            &&body.tool_calls.length===1&&body.tool_calls[0]?.tool_name==='SubagentHandback';
          if(handbackBatch&&!query.active)continue; // a lost invocation cannot be rebuilt from delivery alone
          const opensQuery = ['SubagentStart','UserPromptSubmit','PreToolUse'].includes(eventName);
          if (!isChildStop && (!query.active || opensQuery && query.active !== body.prompt_id)) {
            // The incoming ID can be a callback with its own earlier Stop.
            const promotesCallback = query.callbacks.has(body.prompt_id);
            if (promotesCallback && !scopedWork) continue;
            query.callbackRenewedAt = promotesCallback ? hookSourceMs : -Infinity;
            if (query.active) query.retired.add(query.active);
            for (const id of query.callbacks) {
              if (id !== body.prompt_id) query.retired.add(id);
            }
            query.callbacks.clear(); query.handback = null; query.active = body.prompt_id;
            query.backgroundCalls.clear();
          }
          if(!isChildStop&&opensQuery&&query.handback){
            for(const id of query.callbacks)if(id!==query.active)query.retired.add(id);
            query.callbacks.clear();query.handback=null;
          }
          if (eventName === 'PreToolUse' && body.prompt_id === query.active && body.tool_name === 'SubagentHandback'
            && typeof body.tool_use_id === 'string' && body.tool_use_id && body.tool_input && typeof body.tool_input.message === 'string'
            && Buffer.byteLength(body.tool_input.message)<=32768&&Buffer.byteLength(JSON.stringify(body.tool_input))<=65536
            &&claudeCallbackHookScope(body,wt,directChild.id))
            query.handback = { id: body.tool_use_id, inputHash:createHash('sha256').update(JSON.stringify(body.tool_input)).digest('hex'),
              reportShape:{length:body.tool_input.message.length,lines:body.tool_input.message.split('\n').length,sha256:createHash('sha256').update(body.tool_input.message).digest('hex')},query:query.active,root:claudeHookRootKey(cliQueries.root),at:absMs,
              current:absMs>=Date.parse(wt.linked_at||'') };
          if(eventName==='PostToolUse'&&body.tool_name==='SubagentHandback'&&query.handback){
            const h=query.handback,response=body.tool_response;
            if(body.tool_use_id!==h.id||createHash('sha256').update(JSON.stringify(body.tool_input)??'').digest('hex')!==h.inputHash
              ||!require('./claude_child_handback').successfulResult({type:'tool_result',content:typeof response==='string'||Array.isArray(response)?response:JSON.stringify(response)})){
              h.invalid=true;
            }
          }
          // The native delivered batch names the callback query separately. Bind
          // it through the exact observed own handback call and success result;
          // an arbitrary first unknown terminal ID is never current-query proof.
          let handbackDelivery = false;
          if (handbackBatch && query.handback && !query.handback.invalid) {
            const call = body.tool_calls[0];
            if (call.tool_name === 'SubagentHandback' && call.tool_use_id === query.handback.id
              && createHash('sha256').update(JSON.stringify(call.tool_input)??'').digest('hex') === query.handback.inputHash
              && require('./claude_child_handback').successfulResult({type:'tool_result',content:call.tool_response})) {
              if(query.callbacks.size>=256&&!query.callbacks.has(body.prompt_id))continue;
              query.callbacks.add(body.prompt_id); handbackDelivery = true;
              const root=cliQueries.root;
              if(root&&root.query===body.prompt_id&&root.turn===entry.turn_id&&root.seq===entry.turn_prompt?.seq
                &&root.candidates.get(directChild.id)===query.handback&&root.at<=absMs
                &&claudeCallbackHookScope(body,wt,directChild.id)) {
                query.handback.callback={scope:cliQueries.scope,root};
                const carry = query.handback.workingCarry;
                if (carry && !carry.delivery && Number.isFinite(row.t_ms)) carry.delivery = { seq: row.seq, t_ms: row.t_ms };
              }
            }
          }
          if(handbackBatch&&!handbackDelivery&&query.handback?.id===body.tool_calls[0].tool_use_id){
            query.handback.invalid=true;query.handback.callback=null;query.callbacks.clear();
          }
          const activeQuery = body.prompt_id === query.active;
          const admittedQuery = activeQuery || query.callbacks.has(body.prompt_id);
          if (!admittedQuery && (workOutstanding || isChildStop && query.active)) continue;
          let settled = false;
          if (orderedWork && admittedQuery && (!handbackBatch || handbackDelivery)) {
            // Work mutation uses the same query fence as lifecycle. Only an
            // exact preceding invocation can publish a tool's job result.
            query.backgroundAt = absMs;
            const tools = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'].includes(eventName);
            const proof = tools && activeQuery
              ? observeClaudeBackgroundTool(query.backgroundCalls, eventName, body, absMs,
                response => claudeCallbackAliases(response, wt, directChild.id, body.prompt_id)) : null;
            const job = proof && background()?.tasks.find(t => t.id === (proof.launch || proof.stop));
            const applies = isChildStop || proof?.launch && !job
              || proof?.stop && job?.agent_id === directChild.id && job.command === proof.command;
            if (applies) {
              const accepted = observeBackground(taskId, wt, { name: eventName, body }, { nowMs: absMs, source: 'hook' }, output => {
                if (!isChildStop) return true;
                settled = pendingBackground?.length > 0 && ownedWork(output).length === 0
                  && completeClaudeBackgroundCensus(body, pendingBackground)
                  && !body.background_tasks.some(t => pendingBackground.some(job => job.id === canonicalBackgroundTaskId(t.id)))
                  && pendingBackground.every(job => output.ended.some(e => e.id === job.id
                    && e.observed_ms >= job.observed_ms && e.observed_ms <= absMs));
                return query.stopAt == null || settled;
              });
              if (accepted && (isChildStop || proof?.stop)) {
                backgroundCheckedByTaskId.delete(String(taskId));
              }
            }
          }
          if (isChildStop) {
            if (settled) { query.stopAt = null; settledOwnedWork = true; }
            if (query.stopAt != null) continue;
            query.stopAt = absMs;
            if(claudeCallbackHookScope(body,wt,directChild.id))
              callbackCorroboration=query.handback?.callback||null;
          } else if (handbackBatch) continue; // delivery/control is not renewed child work
          else query.stopAt = null;
        }

        if (cancelledWork) continue;
        if (cliChild && !workOutstanding && eventName === 'Stop') observeClaudeRosterDiff(entry, body, absMs);
        const ownedBackground = cliChild ? ownedWork() : [];
        const hookRows = desktop && directChild && eventName === 'SubagentStart' && (retainedRows || hookEventLog.since('claude'));
        const restartCandidate = hookRows && desktop.desktopBackgroundChildStart(wt,body,hookRows,absMs);
        const resumedChild = restartCandidate && (!restartCandidate.plugin
          || restartCandidate.parentPrompt === entry.turn_prompt?.native_prompt_id) && restartCandidate;
        if (!resumedChild && hookRows && task?.completed_watch_tracking === wt
          && desktop.preparePluginBackgroundChildWake(task,body,hookRows,absMs)) continue;
        if (child && !isChildStop) {
          // Ongoing / renewed child activity. A buffered stop for this child was a mid-turn YIELD,
          // not the end → drop it (idle-guard, item 4).
          if (directChild) delete aux.pending_stop[directChild.id];
          ring.observeSubagent(taskId, {
            ...child, abs_ms: absMs, state: isChildBlocked ? 'blocked' : 'working',
          });
        }

        let normState = entry.norm_state;
        if (directChild) {
          if (!entry.subagent_norm_states[directChild.id]) entry.subagent_norm_states[directChild.id] = {};
          normState = entry.subagent_norm_states[directChild.id];
        }
        let normalizationRow = row;
        const agyPlan = providerKey === 'gemini' ? agyHistoryPlans.get(String(taskId)) : null;
        const agyJoin = agyPlan?.joined.get(row.seq);
        if (agyJoin) {
          if (!agyPlan.lease.current(wt, {query_step: agyPlan.query.user_step, query_sha256: agyPlan.query.user_sha256})) continue;
          const native = agyJoin.history_event_orders.map(order => agyPlan.nativeEvents[order])
            .find(event => event?.kind === 'tool_start' && Number.isFinite(event.abs_ms));
          if (!native) continue;
          normalizationRow = { ...row, t_ms: native.abs_ms };
        }
        const claudePrompt = providerKey === 'claude' ? entry.turn_prompt : null;
        const claudePluginWakeRole=providerKey==='claude'&&!directChild&&eventName==='UserPromptSubmit'
          ?localPluginWakeRole(task,wt,row,entry):null;
        let normalized = normalizeHookEvent(providerKey, normalizationRow, { state: normState, tracking: wt,
          claudePluginWakeRole, claudeCliCronId,
          claudeCurrentPromptId: claudePrompt?.kind === 'prompt' && claudePrompt.prompt_origin === 'human'
            && !claudePrompt.agent_id ? claudePrompt.native_prompt_id : null });
        // Both child Stop spellings defer to the same admitted work hold.
        if (isChildStop && ownedBackground.length) normalized = normalized.filter(e => e.kind !== 'stop');
        // R25-4/R25-5: the hook start of a call the untyped history rebuild already serves (same native
        // step, tool and arguments) adds no second tool start or open question. It is still normalized,
        // so its result and answer pair exactly as before (tool_end detail, gate_answered).
        if (providerKey === 'gemini' && !directChild && !agyPlan && eventName === 'PreToolUse') {
          const coverage = agyHistoryCallCoverage.get(String(taskId));
          if (coverage && (coverage.entry !== entry || coverage.bindingKey !== bindingByTaskId.get(String(taskId)))) {
            agyHistoryCallCoverage.delete(String(taskId)); // R25-11: the ring or binding it was hydrated for is gone
          } else if (coverage && absMs <= coverage.newestHistoryMs + AGY_HISTORY_CALL_HOOK_WINDOW_MS
            && agyHookIsHistoryCall(coverage.calls, body)) {
            normalized = normalized.filter((event) => event.kind !== 'tool_start' && event.kind !== 'gate_open');
          }
        }
        // A Codex turn-end the cold-open rebuild already served from the rollout: the same turn's
        // Stop hook, arriving within the usual 2 s delivery grace after it and before any new
        // turn, is that same stop — do not add it twice.
        const nativeStop = providerKey === 'codex' && !directChild && eventName === 'Stop'
          ? nativeStopByTaskId.get(String(taskId)) : null;
        if (nativeStop) {
          nativeStopByTaskId.delete(String(taskId));
          if (entry.turn_id === nativeStop.turn_id && absMs >= nativeStop.abs_ms && absMs - nativeStop.abs_ms <= 2000) {
            normalized = normalized.filter((event) => event.kind !== 'stop');
          }
        }
        // A rebuilt code-mode cell and its own command's hooks are one served tool (lib/codex_cell_hook_join.js): a
        // hook-served start replaces the rebuilt start, a cell-served tool gains no second start and its end keeps
        // the cell's name. A hook the cold open did not join yet is joined on arrival.
        const cellJoin = providerKey === 'codex' && !directChild && (eventName === 'PreToolUse' || eventName === 'PostToolUse')
          ? codexCellJoinsByTaskId.get(String(taskId)) : null;
        let joinedCell = null;
        if (cellJoin && cellJoin.entry !== entry) codexCellJoinsByTaskId.delete(String(taskId));
        else if (cellJoin) {
          joinedCell = eventName === 'PreToolUse' ? cellJoin.join.claim(body, absMs) : cellJoin.join.joined(body.tool_use_id);
          if (joinedCell) normalized = codexCellJoinedRows(joinedCell, eventName, normalized);
        }
        // The PostToolUse of a parent call whose PreToolUse the rebuild covered: the rollout already
        // served that call. Its end closes a start the rebuild left open; otherwise it is not a tool.
        const covered = providerKey === 'codex' && !directChild && !joinedCell && eventName === 'PostToolUse'
          ? codexCoveredCallsByTaskId.get(String(taskId)) : null;
        if (covered && covered.entry !== entry) codexCoveredCallsByTaskId.delete(String(taskId));
        else if (covered && covered.ids.delete(String(body.tool_use_id || ''))) {
          if (covered.open > 0) covered.open -= 1;
          else normalized = normalized.filter((event) => event.kind !== 'tool_end');
          if (!covered.ids.size) codexCoveredCallsByTaskId.delete(String(taskId));
        }
        // Cross-fill retraction also applies to contentless SubagentStart hooks.
        // A child meta row carries only the existing replacement marker when this
        // admitted activity has no renderable prompt/tool event of its own.
        if (directChild && !isChildStop && Number.isFinite(aux.committed_stop[directChild.id])) {
          if (!normalized.length) normalized.push({ abs_ms: absMs, kind: 'meta', agent_id: directChild.id });
          if (!resumedChild?.plugin) normalized[0] = { ...normalized[0], replaces_seq: aux.committed_stop[directChild.id] };
          delete aux.committed_stop[directChild.id];
          aux.desktop_child_durations.delete(directChild.id);
        }
        if (resumedChild) {
          // Keep the original hand-back in history. The current child fold
          // starts at this independently observed continuation.
          aux.desktop_child_restart.set(directChild.id, resumedChild.plugin ? resumedChild : absMs);
        }
        const priorChildTurn = cliQueries && !directChild && eventName === 'UserPromptSubmit'
          ? { agents: entry.subagents, events: entry.events, t0_abs_ms: entry.t0_abs_ms } : null;
        if (normalized.length) {
          const kind = eventName === 'UserPromptSubmit' ? 'prompt' : eventName === 'Stop' ? 'stop' : null;
          let observe;
          if (kind && providerKey === 'claude' && !directChild) {
            if (ownsCliLogicalDisplay(wt)) observe = claudeBoundaryObserver(entry, row, wt, kind);
            else if (kind === 'prompt') observe = observeClaudePluginBackgroundPrompt(entry, task, wt, row);
          }
          const seqBefore = entry.next_seq;
          ring.append(taskId, normalized, observe);
          if (claudePluginWakeRole === 'origin_unresolved' && task?.watch_tracking === wt
            && entry.turn_prompt?.prompt_origin === 'origin_unresolved'
            && entry.event_abs_ms.get(entry.turn_prompt.seq) === row.t_ms
            && require('./claude_native_schedules').pluginWakeSubmit(hookEventLog.since('claude', ''), wt,
              row, row.t_ms, Date.parse(task.created_at))) {
            pendingPluginWakePrompts.set(entry, { task, watch:wt, row, prompt:entry.turn_prompt, turn:entry.turn_id,
              scope:pluginWindowWatchSignature(wt), generation:task.created_at, fingerprint:hookFingerprint(row.body) });
          }
          if (providerKey === 'codex' && !directChild && (eventName === 'PreToolUse' || eventName === 'PostToolUse')
            && typeof body.tool_use_id === 'string' && body.tool_use_id) noteCodexHookToolRows(taskId, entry, body.tool_use_id, seqBefore);
        }
        if(cliQueries&&!directChild&&eventName==='UserPromptSubmit'){
          const previous=claudeHookRootKey(cliQueries.root),prompt=entry.turn_prompt;
          const root=typeof body.prompt_id==='string'&&prompt?.native_prompt_id===body.prompt_id
            &&claudeCallbackHookScope(body,wt)
            ?{query:body.prompt_id,seq:prompt.seq,turn:entry.turn_id,at:absMs,candidates:new Map()}:null;
          for(const [id,query]of cliQueries.children){const h=query.handback;
            if(root&&h?.current&&h.root===previous&&h.query===query.active&&root.query!==h.query&&h.at<=absMs
              &&!h.invalid&&h.reportShape&&typeof body.prompt==='string'&&Buffer.byteLength(body.prompt)<=65536){
              try {
                require('./claude_cli310_fork_metadata').peerHandbackFrame(body.prompt, { childId:id, reportShape:h.reportShape });
              } catch { continue; } // text never supplies ownership
              root.candidates.set(id, h);
              const prior = priorChildTurn.agents.get(id);
              if (prior?.state !== 'working' || agentStateFromEvents(eventsForAgent(priorChildTurn.events, id),
                prior.state, { ...prior, t0_abs_ms: priorChildTurn.t0_abs_ms, now_ms: absMs, linked_at: wt.linked_at }) !== 'working') continue;
              const jobs = snapshotClaudeBackgroundTasks(background(), absMs)
                .filter(job => job.agent_id === id && job.confirmed_running === true);
              if (jobs.length) h.workingCarry = { jobs: new Map(jobs.map(job => [job.id, job.started_ms])) };

            }
          }
          cliQueries.root=root;
        }

        // Child STOP: DEFER (do not commit done here). Buffer it; renewed activity above clears it;
        // the end-of-fill flush commits only a stop with no renewed same-child activity after it.
        if (isChildStop) {
          if (Number.isFinite(aux.committed_stop[directChild.id])) continue;
          // Repeated deliveries are one terminal episode. Keep its first
          // source-delivered clock; real renewed activity above clears it.
          if (settledOwnedWork) delete aux.pending_stop[directChild.id];
          const awaitingHandback = desktop && desktop.desktopPendingChildHandback(wt, body, directChild.id);
          const pending = aux.pending_stop[directChild.id];
          if (pending?.desktopHandbackPending && !awaitingHandback
            && desktop.desktopOwnChildStop(wt, body, directChild.id)
            && body.prompt_id === pending.desktopHandbackPending) delete aux.pending_stop[directChild.id];
          aux.pending_stop[directChild.id] ||= {
            blankClaudeStop: providerKey === 'claude' && eventName === 'SubagentStop',
            abs_ms: absMs,
            lam: typeof body.last_assistant_message === 'string' ? body.last_assistant_message : '',
            name: directChild.name || '',
            type: directChild.type || '',
            ...(callbackCorroboration?{claudeCallback:callbackCorroboration}:{}),
            ...(awaitingHandback ? { desktopHandbackPending: body.prompt_id } : {}),
            ...(directChild.name_from_type ? { name_from_type: true } : {}),
            ...(providerKey === 'claude' && ownedBackground.length
              ? { claudeBackgroundPending: ownedBackground.map(t => ({id:t.id,kind:t.kind,command:t.command,observed_ms:t.observed_ms})) } : {}),
          };
        }
      }
      const appPrompt = providerKey === 'gemini' ? ring.agyNativePromptIdentity(taskId) : null;
      if (appPrompt) {
        const plan = require('./agy_app_native_plan');
        const current = entry.events.findLast(event => event.kind === 'todo' && event.native_todo_source === plan.SOURCE);
        const promptAt = entry.event_abs_ms.get(entry.turn_prompt?.seq);
        if (plan.ownsAppPlan(wt)) {
          const planRows = sinceIso ? hookEventLog.since(providerKey, '') || [] : rows;
          const todo = plan.latestOwnPlan(planRows, wt, appPrompt, promptAt);
          if (todo && (!current || Date.parse(todo.native_todo_stated_at) > Date.parse(current.native_todo_stated_at))) {
            ring.append(taskId, [todo]);
          }
        }
      }
      if (providerKey === 'codex') applyCodexGoalOps(taskId, wt, Infinity);
      flushPendingChildStops(taskId, entry);
      flushClaudeSingleChildDone(taskId, entry, providerKey);
    } catch (err) {
      for (const handback of cliQueries?.root?.candidates.values() || []) delete handback.workingCarry;
      // fail safe: serve whatever the ring retains; never block or throw into the route
      if (process.env.LF_DEBUG) process.stderr.write(`fillRingFromHookLog: ${err && err.stack || err}\n`);
    }
  }

  /**
   * How long a TRACKED PROCESS has been running, measured from its real OS start time (read from
   * `ps` when the watch linked) to now, or to the poll that saw it exit — after which it is frozen.
   *
   * Why not the turn ring's t0, which every agent's elapsed_ms uses: a process emits no prompt, so
   * t0 is either absent (no timer at all, the state before this) or the first line of captured
   * terminal output, which says when Orchestra started listening rather than when the process
   * started. The terminal push path emits a `prompt` per command, which restarts the turn — right
   * for a per-command register, wrong for "how long has this been running", so the process clock
   * deliberately ignores the ring entirely.
   *
   * Null whenever the start time is unknown: an absent timer is honest, an invented one is not.
   */
  function processElapsedMs(wt, nowMs) {
    if (!wt || wt.kind !== 'process') return null;
    const startedAt = Number(wt.started_at_ms);
    if (!Number.isFinite(startedAt) || startedAt <= 0) return null;
    const endedAt = Number(wt.ended_at_ms);
    const at = Number.isFinite(endedAt) && endedAt > 0 ? endedAt : nowMs;
    return Math.max(0, at - startedAt);
  }

  /**
   * The effort to serve when the current turn states none: the task's last stated effort (U10,
   * maintainer decision 1 — "a turn that states none keeps the last stated value for that task").
   * Updated from the current turn whenever it states one. On the first look at a turn that states
   * none (a new turn, or the first build after a restart restored earlier generations from the
   * history cache) the retained thread is scanned ONCE for the newest stated effort, so a level
   * stated in a turn no build happened to see is not lost. Then the per-task stats a tail recorded.
   * '' when the platform never stated any.
   */
  function qualifiedCloudStatsEvents(wt, events) {
    if (platformIdForWatch(wt) !== 'claude-cowork-cloud') return events;
    const binding = bindingKeyForWatch(wt);
    return events.map(event => {
      if (event?.kind !== 'meta' || event.agent_id || event.manual === true || event.source === 'manual'
        || !Number.isInteger(event.stats_revision) || !Number.isInteger(event.stats_turn)) return event;
      const qualified = event.cloud_cowork_stats_source === 'claude-cloud-cowork-stats'
        && event.cloud_cowork_stats_binding === binding && event.cloud_cowork_stats_session === wt.session_id
        && event.cloud_cowork_stats_revoked !== true;
      if (qualified) return event;
      const copy = { ...event };
      for (const key of ['model', 'effort', 'usage', 'model_source', 'model_label', 'model_cleared', 'effort_cleared']) delete copy[key];
      return copy;
    });
  }

  function carriedEffort(taskId, wt, turnEvents, recorded, turnId) {
    const id = String(taskId || '');
    const binding = bindingKeyForWatch(wt);
    let memo = carriedEffortByTaskId.get(id);
    // Cloud metadata is revocable; do not resurrect a withdrawn contribution
    // from this display memo after the producer has removed its rows.
    if (platformIdForWatch(wt) === 'claude-cowork-cloud') memo = null;
    if (memo && memo.binding !== binding) memo = null;
    const stated = statedEffortLevel(turnEvents);
    if (stated.effort || stated.cleared) {
      memo = { binding, turnId, effort: stated.effort, model: stated.model, current: stated.current, cleared: stated.cleared };
    } else if (!memo || memo.turnId !== turnId) {
      let fromThread = { effort: '', model: '', current: '' };
      try {
        if (typeof ring.threadSnapshot === 'function') {
          fromThread = statedEffortLevel(qualifiedCloudStatsEvents(wt, primaryEvents(ring.threadSnapshot(id).events)));
        }
      } catch {
        fromThread = { effort: '', model: '', current: '' };
      }
      memo = fromThread.effort || fromThread.cleared
        ? { binding, turnId, effort: fromThread.effort, model: fromThread.model, current: fromThread.current, cleared: fromThread.cleared }
        : {
          binding,
          turnId,
          effort: (memo && memo.effort) || '',
          model: (memo && memo.model) || '',
          current: fromThread.current || (memo && memo.current) || '',
          cleared: memo?.cleared,
        };
    }
    // The newest model this task names. A carried level belongs to the model it was stated for: a
    // turn on a DIFFERENT model that states no effort serves none (U10 model switch), and so does a
    // recorded fallback stated for another model.
    if (stated.current) memo.current = stated.current;
    carriedEffortByTaskId.delete(id); // LRU touch
    carriedEffortByTaskId.set(id, memo);
    while (carriedEffortByTaskId.size > MAX_CARRIED_EFFORT_TASKS) {
      carriedEffortByTaskId.delete(carriedEffortByTaskId.keys().next().value);
    }
    if (memo.effort && !effortModelSwitched(memo.current, memo.model)) return memo.effort;
    if (memo.cleared || recorded?.effort_cleared) return '';
    if (recorded && recorded.effort && !effortModelSwitched(memo.current, recorded.model)) return recorded.effort;
    return '';
  }

  /**
   * The usage the card's drop-down shows (U11), or null: the task's own reading, recorded by its
   * tail adapter (lib/live_feed_stats.js recordTaskStats), merged with any serve-time facts a
   * registered reader states for the watch (the Claude account limits for a local Claude task).
   * Fail-safe: a failing reader contributes nothing.
   */
  function usageForTask(wt, recorded, accountPeriodOwner = null, agyAccountOwner = null, taskId = null) {
    let account = null;
    try {
      account = statsFor(wt, undefined, { nowMs: now(), grokAccountPeriodOwner:
        grokAccountPeriod?.owner === accountPeriodOwner ? accountPeriodOwner : null,
        agyCliAccountLimitsOwner: agyCliAccountLimits?.owner === agyAccountOwner ? agyAccountOwner : null,
        recordingObserver: typeof options.recordingObserver === 'function'
          ? (kind, payload) => recordBackground('financial-input', { ...payload, source_kind: kind, task_id: String(taskId || '') }) : null });
    } catch {
      account = null;
    }
    const retained = recorded?.usage;
    // Current account figures come from the currently admitted lease reader.
    // A saved turn's stats cannot keep a revoked sign-in quota alive.
    const transientAccount = limit => ['claude-usage-cache', 'agy-cli-native-account-quota'].includes(limit.source);
    let base = retained?.limits?.some(transientAccount)
      ? { ...retained, limits: retained.limits.filter(limit => !transientAccount(limit)) } : retained;
    // A currently enrolled native callback states used/window in one snapshot.
    // Read it anew on every build; retained transcript usage cannot hide its
    // window or retain that window once the producer lease disappears.
    if (['claude-function-hook-context-observed', 'claude-function-hook-loaded-context-observed', 'claude-desktop-function-hook-context-observed'].includes(account?.usage?.source)) {
      return mergeUsage(account.usage,base);
    }
    return mergeUsage(base, account && account.usage);
  }

  const desktopUsageSource = 'claude-desktop-function-hook-context-observed';
  const originalDesktopUsageWatches = new WeakMap();
  function refreshDesktopUsageForPublication(row, original, project) {
    if (original?.lifecycle?.usage?.source !== desktopUsageSource) return false;
    const matches = project.tasks.filter(candidate => candidate.id === row.task_id);
    const task = matches.length === 1 ? matches[0] : null;
    const watch = task && liveFeedWatchBinding(task);
    const owner = originalDesktopUsageWatches.get(original);
    if (!watch || watch.kind !== 'ide_agent' || watch.provider !== 'claude'
      || watch.surface !== 'claude-code-desktop' || watch.source === 'ssh'
      || watch.session_id !== row.session_key || bindingKeyForWatch(watch) !== bindingByTaskId.get(row.task_id)
      || task !== owner?.task || watch !== owner.watch || watch.linked_at !== owner.linkedAt
      || typeof options.isTaskCurrent === 'function' && !options.isTaskCurrent(task)) {
      delete row.lifecycle.usage;
      return false;
    }
    const current = usageForTask(watch, taskStats(ring, task.id, watch), null, null, task.id);
    if (current) row.lifecycle.usage = current;
    else delete row.lifecycle.usage;
    return current?.source === desktopUsageSource;
  }

  function expireDesktopUsageAtPublication(row, at) {
    const usage = row.lifecycle.usage;
    const observed = Date.parse(usage.stated_at);
    const expired = !Number.isFinite(observed) || observed > at || at - observed >= 120000;
    if (usage.limits) {
      const limits = usage.limits.filter(limit => limit.source !== 'claude-desktop-function-hook-session-usage'
        || !expired && Date.parse(limit.resets_at) > at);
      if (limits.length) usage.limits = limits;
      else delete usage.limits;
    }
    if (!expired) return;
    for (const key of ['context_used_tokens', 'context_window_tokens', 'input_tokens', 'output_tokens',
      'cache_read_input_tokens', 'cache_creation_input_tokens', 'turn_tokens_stated_at', 'stated_at', 'source']) delete usage[key];
    if (usage.session_cost?.source === 'claude-desktop-function-hook-session-usage') delete usage.session_cost;
    if (!Object.keys(usage).length) delete row.lifecycle.usage;
  }

  // Ring-less local observers of vendor-cloud turns (ChatGPT desktop Chat / Work cloud, Codex Desktop
  // Cloud) write no turn events, so the turn ring has no clock. Their exact bindings carry the native turn
  // start and completion read from the app's own sources; those bound the turn interval instead.
  function nativeTurnClock(wt) {
    const exact = wt?.kind === 'ide_agent' && wt.execution_mode === 'cloud' && wt.source === 'local' && !wt.host
      && (wt.provider === 'chatgpt_desktop' && (wt.surface === 'chatgpt-chat' || wt.surface === 'chatgpt-work-cloud')
        || wt.provider === 'codex' && wt.surface === 'codex-desktop-cloud');
    const started = exact ? Number(wt.native_turn_started_ms) : NaN;
    if (!Number.isSafeInteger(started) || started <= 0) return null;
    const completed = Number(wt.native_completed_ms);
    return { started, completed: Number.isSafeInteger(completed) && completed >= started ? completed : NaN };
  }

  function lifecycleForTask(task, wt, state, snap, nowMs, metadataOwner = null, accountPeriodOwner = null, agyAccountOwner = null) {
    const wf = task.watch_finished || null;
    // A ring opened at the native turn start (the Codex Desktop Cloud notes feed) keeps the native clock.
    const nativeClock = !snap.t0_abs_ms || snap.t0_abs_ms === nativeTurnClock(wt)?.started ? nativeTurnClock(wt) : null;
    const turnEvents = qualifiedCloudStatsEvents(wt, primaryEvents(snap.events));
    const geminiDone = state === 'done' && wt?.kind === 'browser_chat' && wt.provider === 'gemini'
      && (!wt.surface || wt.surface === 'chat') && !wt.host && !wt.remote_host && wt.source !== 'ssh'
      && exactGeminiChatUrl(wt.conversation_id, wt.url);
    const geminiCompletion = geminiDone ? geminiObservedCompletion(wt, snap, turnEvents, nowMs) : null;
    if (geminiCompletion && options.isTaskCurrent?.(task) === true
      && productionRecordingMembership(options.recordingObserver, task.id)
      && snap.base_seq <= geminiCompletion.opening_seq && liveFeedWatchBinding(task) === wt) {
      // Record the complete inputs to this fold, separately from the served
      // result. The disposable task recorder owns the only copy of these IDs.
      const toolEvents = turnEvents.filter(e => e.kind === 'tool_start' || e.kind === 'tool_end');
      if (toolEvents.every(e => !e.manual && e.source !== 'manual' && Number.isSafeInteger(e.seq)
        && e.seq > geminiCompletion.opening_seq && e.seq < geminiCompletion.terminal_seq
        && e.browser_stream_provider === 'gemini' && e.browser_stream_tab_id === wt.tab_id
        && e.browser_stream_conversation_id === wt.conversation_id && e.browser_stream_binding === browserStreamBinding(wt)
        && e.browser_stream_content === true && e.browser_stream_revoked !== true
        && e.browser_stream_epoch === geminiCompletion.body_source_epoch
        && e.gemini_dom_query_id === geminiCompletion.native_query_id)) {
        options.recordingObserver('retained-source-input', { task_id: task.id, source_kind: GEMINI_OBSERVED_COMPLETION,
          input: { conversation_id: wt.conversation_id, tab_id: wt.tab_id, linked_at: wt.linked_at, turn_id: snap.turn_id,
            base_seq: snap.base_seq, head_seq: snap.head_seq, ...geminiCompletion,
            tool_events: toolEvents.map(({ seq, kind }) => ({ seq, kind })) } });
      }
    }
    let recorded = null;
    try {
      recorded = taskStats(ring, task.id, wt);
    } catch {
      recorded = null;
    }
    const lifecycle = lifecycleForEvents(turnEvents, state, snap.t0_abs_ms || nativeClock?.started || 0, nowMs, {
      observed_finished_ms: Number.isFinite(nativeClock?.completed) ? nativeClock.completed
        : wf && !wf.needs_input ? Date.parse(wf.at || '') : NaN,
      observed_cancelled_ms: state === 'cancelled' && wt === task.completed_watch_tracking && wt.clear_cancelled === true
        ? Date.parse(wt.clear_cancelled_at || '') : NaN,
      process_elapsed_ms: processElapsedMs(wt, nowMs),
      model: claudePluginOverSsh(wt) || platformIdForWatch(wt) === 'claude-cowork-cloud' ? null : wt && typeof wt.model === 'string' && wt.model.trim() ? wt.model
        : null,
      cwd: wt && typeof wt.workspace_path === 'string' ? wt.workspace_path : null,
      remote_host: wt && wt.source === 'ssh' ? wt.host : null,
      effort: carriedEffort(task.id, wt, turnEvents, recorded, snap.turn_id)
        // Codex Desktop Cloud: the effort word read off the visible composer pill (P26).
        || (wt?.provider === 'codex' && wt?.surface === 'codex-desktop-cloud' && wt?.execution_mode === 'cloud'
          ? wt.native_effort || null : null) || null,
      prompt_preview: ring.sdk300HumanPromptPreview(task,wt) || agyCurrentTurnPromptPreview(wt, snap, turnEvents)
        || (wt && typeof wt.last_user_preview === 'string' ? wt.last_user_preview : ''),
      waiting_since:
        state === 'blocked'
          ? (wf && wf.paused_at) || (task.paused_watch_tracking && task.paused_watch_tracking.clear_signal_at) || null
          : null,
    });
    if (geminiDone) {
      lifecycle.elapsed_ms = geminiCompletion?.terminal_offset_ms ?? null;
      if (geminiCompletion) lifecycle.elapsed_source = GEMINI_OBSERVED_COMPLETION;
      else delete lifecycle.elapsed_source;
    }
    const permissionDecision=providerLogKey(wt)==='claude'?ring.claudePermissionDecision?.(task.id,wt):null;
    if(permissionDecision)lifecycle.native_permission_decision=permissionDecision;
    // The event stream keeps its original hook offsets. Elapsed is the whole
    // native human turn, including permission/question waiting. Preserve the
    // existing terminal/cancellation endpoint and refine only its start.
    const claudeStart=providerLogKey(wt)==='claude'?ring.claudeNativeStartClock?.(task.id):null;
    if(claudeStart&&Number.isFinite(lifecycle.elapsed_ms)) {
      const source=claudeStart.scheduled
        ?claudeStart.retained_endpoint?'native-scheduled-start-retained-endpoint':'native-scheduled-turn-clock'
        :claudeStart.retained_endpoint?'native-human-start-retained-endpoint':'native-human-turn-clock';
      const elapsedMs = lifecycle.elapsed_ms + (claudeStart.ring_started - claudeStart.started);
      projectParentElapsed(lifecycle, state, elapsedMs, source, nowMs, snap.t0_abs_ms);
    }
    // Identified blocking Ask calls keep their original remaining onset, not a sibling's answer time.
    // A permission/approval request serves the agent's own request time the same way (owner, 2026-11-21);
    // not AGY, whose permission row is stamped when Orchestra's poller reads the conversation DB, and never
    // Claude's generic permission notification (its arrival, not a request), which is left out of the choice.
    if (state === 'blocked') {
      const gate = pendingChildWaitingGate(turnEvents.filter(e => !(e.kind === 'gate_open'
        && e.gate_source === 'claude-notification-permission-prompt')), true);
      if (gate && snap.t0_abs_ms && (gate.gate_kind === 'permission' && providerLogKey(wt) !== 'gemini'
        || turnEvents.some(e=>e.claude_question_tool_use_id)))
        lifecycle.waiting_since = new Date(snap.t0_abs_ms + gate.t).toISOString();
    }
    // The end came from the binding's native completion witness, not Orchestra's own Done (also when a
    // turn-end stop row was placed at that completion, as the ChatGPT conversation-cache adapter does).
    if (Number.isFinite(nativeClock?.completed) && (lifecycle.elapsed_source === 'orchestra-observed-completion'
      || (!lifecycle.elapsed_source && state === 'done' && lifecycle.elapsed_ms === nativeClock.completed - nativeClock.started))) {
      lifecycle.elapsed_source = 'native-turn-completion';
    }
    // Only what the platform states: the whole object is omitted when nothing is (U11).
    let usage = usageForTask(wt, recorded, accountPeriodOwner, agyAccountOwner, task.id);
    if (usage) lifecycle.usage = usage;
    // The native scheduled tasks bound to this exact conversation/thread, read anew on every build (serve-time only:
    // lib/live_feed_stats/native_schedules.js). A failing reader contributes nothing.
    let schedules = null;
    try { schedules = statsFor(wt, undefined, { reader: require('./live_feed_stats/native_schedules').READER_NAME })?.native_schedules || null; } catch { schedules = null; }
    if (schedules) lifecycle.native_schedules = schedules;
    applyCloudQueryMetadata(lifecycle, task, wt, snap, nowMs, metadataOwner);
    return lifecycle;
  }

  // Shared acquisition validator. Header reads do not fill/pump/reconcile the ring.
  function readCloudQueryMetadata(task, wt, snap, nowMs, owner, locationHeader = false) {
    const configured = cloudQueryMetadata;
    if (!configured || owner !== configured.owner || /^(0|false|no|off)$/i.test(String(process.env.ORCHESTRA_LIVEFEED_CLAUDE_WEB_STATS || ''))) return null;
    const watchKey = JSON.stringify([bindingKeyForWatch(wt), wt.execution_mode, wt.linked_at || null]);
    const expectedQueryId = (snap.events || []).findLast(event => !event.agent_id
      && event.cowork_session === wt.session_id && event.cowork_query)?.cowork_query || '';
    let metadata;
    try { metadata = configured.read({ task_id: String(task.id), watch: wt, watch_key: watchKey, expected_query_id: expectedQueryId }); }
    catch { return null; }
    if (locationHeader && !require('./claude_cloud_cowork_location').safeCloudMetadata(metadata)) return null;
    const id = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value);
    const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
    if (cloudQueryMetadata !== configured || !metadata || metadata.watch_key !== watchKey
      || metadata.source !== 'claude-cloud-cowork-native-query-metadata' || metadata.source_kind !== 'claude-cowork-native-disk-tree'
      || metadata.scope !== 'retained-cloud-query' || metadata.historical !== true || metadata.execution_account_verified !== false
      || metadata.session_id !== wt.session_id || !/^cse_[A-Za-z0-9]{1,160}$/.test(metadata.session_id)
      || !id(metadata.query_id) || !id(metadata.sdk_session_id) || expectedQueryId && expectedQueryId !== metadata.query_id
      || !Number.isSafeInteger(metadata.content_epoch) || metadata.content_epoch < 0
      || !['source_key', 'source_epoch', 'cache_owner_sha256', 'native_key_sha256', 'native_value_sha256'].every(k => hash(metadata[k]))
      || !Number.isFinite(metadata.lease_expires_at_ms) || metadata.lease_expires_at_ms <= nowMs
      || !Number.isFinite(Date.parse(metadata.source_observed_at)) || Date.parse(metadata.source_observed_at) > nowMs) return null;
    const taskKey = String(task.id), previous = configured.bindings.get(taskKey);
    const acquiredAt = Date.parse(metadata.source_observed_at);
    // A new link epoch must acquire the native source again. Echoing a new
    // watch key around the previous link's still-leased header is insufficient.
    if (previous && previous.watchKey !== watchKey && acquiredAt <= previous.acquiredAt) return null;
    configured.bindings.delete(taskKey);
    configured.bindings.set(taskKey, { watchKey, acquiredAt });
    while (configured.bindings.size > MAX_CARRIED_EFFORT_TASKS) configured.bindings.delete(configured.bindings.keys().next().value);
    return metadata;
  }

  function cloudCoworkLocationForTask(task, { owner = null, nowMs = now() } = {}) {
    const leaf = require('./claude_cloud_cowork_location');
    const wt = liveFeedWatchBinding(task);
    if (!leaf.safeCloudWatch(wt)) return null;
    const binding = JSON.stringify(wt);
    const query = ring.peekCloudCoworkQuery?.(task.id, wt.session_id);
    // Cold reads ask the opaque tracker for its latest qualified query; a warm ring query is only a fence.
    const metadata = readCloudQueryMetadata(task, wt, { events: query ? [{cowork_session:wt.session_id,cowork_query:query}] : [] }, nowMs, owner, true);
    if (!metadata || cloudQueryMetadata?.owner !== owner
      || /^(0|false|no|off)$/i.test(String(process.env.ORCHESTRA_LIVEFEED_CLAUDE_WEB_STATS || ''))
      || liveFeedWatchBinding(task) !== wt || !leaf.safeCloudWatch(wt) || JSON.stringify(wt) !== binding
      || (() => { const after=ring.peekCloudCoworkQuery?.(task.id, wt.session_id)||'';return query ? after!==query : !!after&&after!==metadata.query_id; })()) return null;
    return leaf.projectCloudCoworkLocation(metadata, wt, String(task.id), nowMs);
  }

  function applyCloudQueryMetadata(lifecycle, task, wt, snap, nowMs, owner) {
    const exact = wt?.kind === 'ide_agent' && wt.provider === 'claude_cowork' && wt.surface === 'desktop'
      && wt.execution_mode === 'cloud' && wt.source === 'local' && !wt.host && !wt.remote_host;
    if (!exact) return;
    // No watch path or archived header substitutes for a leased cloud statement.
    lifecycle.cwd = null;
    if (lifecycle.usage?.limits) {
      const limits = lifecycle.usage.limits.filter(limit => limit.source !== 'claude-cloud-cowork-native-query-limits');
      lifecycle.usage = normalizeUsage({ ...lifecycle.usage, limits });
      if (!lifecycle.usage) delete lifecycle.usage;
    }
    const metadata = readCloudQueryMetadata(task, wt, snap, nowMs, owner);
    if (!metadata) return;
    const acquiredAt = Date.parse(metadata.source_observed_at);
    const id = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value);
    const proof = { source: metadata.source, source_kind: metadata.source_kind, scope: metadata.scope,
      historical: true, execution_account_verified: false, session_id: metadata.session_id, query_id: metadata.query_id,
      sdk_session_id: metadata.sdk_session_id, source_key: metadata.source_key, source_epoch: metadata.source_epoch,
      cache_owner_sha256: metadata.cache_owner_sha256, native_key_sha256: metadata.native_key_sha256,
      native_value_sha256: metadata.native_value_sha256, content_epoch: metadata.content_epoch };
    const location = metadata.location;
    if (location && typeof location.cwd === 'string' && location.cwd.startsWith('/')
      && Buffer.byteLength(location.cwd) <= 4096 && !/[\x00-\x1f\x7f]/.test(location.cwd)
      && id(location.native_event_id) && typeof location.native_sequence === 'string' && /^\d{1,20}$/.test(location.native_sequence)
      && Number.isFinite(Date.parse(location.stated_at)) && Date.parse(location.stated_at) <= acquiredAt) {
      lifecycle.cwd = location.cwd;
      lifecycle.cwd_provenance = { ...proof, native_event_id: location.native_event_id,
        native_sequence: location.native_sequence, stated_at: location.stated_at };
    }
    const limits = (Array.isArray(metadata.limits) ? metadata.limits.slice(0, 2) : [])
      .filter(limit => Number.isFinite(Date.parse(limit?.stated_at)) && Date.parse(limit.stated_at) <= acquiredAt)
      .map(limit => ({ ...limit, ...proof,
      source: 'claude-cloud-cowork-native-query-limits', quota_scope: 'native-cloud-session-reported' }));
    const quota = normalizeUsage({ limits, source: 'claude-cloud-cowork-native-query-limits' });
    if (quota) lifecycle.usage = mergeUsage(lifecycle.usage, quota);
  }

  /**
   * A child lane still working or waiting under a finished (Done/Cancelled) parent, with no own
   * activity for CHILD_UNOBSERVED_AFTER_PARENT_END_MS past the later of its newest own row or
   * observation and the parent's end (see the constant). Never a lane blocked on its own open gate.
   */
  function childUnobservedAfterParentEnd(task, state, observation, events, taskId, snap, nowMs) {
    if (!task || !['working', 'blocked'].includes(state) || !Number.isFinite(nowMs)) return false;
    if (state === 'blocked' && pendingChildGates(events).length) return false;
    const parentState = liveStateForTask(task);
    if (parentState !== 'done' && parentState !== 'cancelled') return false;
    const parentEnd = Date.parse(parentState === 'done' ? task.watch_finished?.at || ''
      : task.completed_watch_tracking?.clear_cancelled_at || '');
    const absMs = ring.ensure(taskId).event_abs_ms;
    let lastActivity = Number.isFinite(observation?.last_ms) && observation.last_ms > 0 ? observation.last_ms : 0;
    for (const event of events) {
      const at = absMs.get(event.seq) ?? (snap.t0_abs_ms && Number.isFinite(event.t) ? snap.t0_abs_ms + event.t : null);
      if (Number.isFinite(at) && at > lastActivity) lastActivity = at;
    }
    const quietSince = Math.max(lastActivity, Number.isFinite(parentEnd) ? parentEnd : 0);
    return quietSince > 0 && nowMs - quietSince > CHILD_UNOBSERVED_AFTER_PARENT_END_MS;
  }

  const plainFreeze = value => {if(value&&typeof value==='object'){Object.values(value).forEach(plainFreeze);Object.freeze(value);}return value;};
  // Only serving identity, not presentation or mutable elapsed/count fields.
  const agyRowIdentityKeys=['task_id','session_key','watch_binding_sha256','watch_linked_at','watch_execution_mode','provider','surface','tier','turn_id',
    'session_id','sessionId','conversation_id','conversationId','thread_id','threadId','provider_kind','source','source_kind','host','remote_host','source_host',
    'transcript_path','transcriptPath','workspace_path','workspacePath','execution_source','execution_mode','execution_route'];

  // A retained child can span a parent turn boundary. Its wire `t` values
  // belong to the parent epoch at append time (and late rows can clamp to 0),
  // so only the ring's original per-sequence clocks measure its own interval.
  function applyObservedChildClock(lifecycle, events, state, entry, nowMs, observation = {}, retainedSdk = false) {
    // Neither the child's own metadata rows nor an AGY child-model row (stamped at Orchestra's receipt of the child's hook,
    // lib/live_feed_child_tail.js agy_child_metadata_source agy-native-child-hook) start its clock: a receipt can precede the
    // child's own first record (live agy-cli robust-sub-agent run-03: 56 ms before its opening's whole-second time).
    const observerEvents = events.filter(event => !isChildOwnMetadataRow(event) && !(event?.kind === 'meta' && event.agy_child_metadata_source === 'agy-native-child-hook'));
    const at = event => entry.event_abs_ms.get(event.seq);
    const clocked = observerEvents.length > 0 && observerEvents.every(event => Number.isFinite(at(event)));
    const firstAt = clocked ? Math.min(...observerEvents.map(at)) : null;
    const spawnAt = Number.isFinite(observation.native_spawn_ms) ? observation.native_spawn_ms : null;
    const fromSpawn = spawnAt != null && (firstAt == null || spawnAt <= firstAt);
    const started = fromSpawn ? spawnAt : firstAt;
    if (entry.t0_abs_ms && started != null) {
      const terminals = events.filter(event => event.kind === 'stop');
      // Grok rounds a vouched completion-wake prompt to whole seconds. Its
      // carried spawn clock historically ends no earlier than that wake epoch;
      // unmarked child terminals retain their original absolute source clocks.
      const grokWake = fromSpawn && terminals.length
        && terminals.every(event => event.grok_completion_wake_ms === entry.t0_abs_ms);
      const terminalAt = terminals.length && terminals.every(event => Number.isFinite(at(event)))
        ? Math.max(...terminals.map(at), grokWake ? entry.t0_abs_ms : -Infinity) : null;
      lifecycle.elapsed_ms = ['done', 'cancelled'].includes(state) && terminals.length
        ? terminalAt == null ? null : Math.max(0, terminalAt - started)
        : Math.max(0, nowMs - started);
      lifecycle.elapsed_source = fromSpawn ? 'native-parent-spawn-record' : 'first-attributable-child-event';
    } else lifecycle.elapsed_ms = null;
    const gate = state === 'blocked' ? pendingChildWaitingGate(events) : null;
    lifecycle.waiting_since = gate && Number.isFinite(at(gate)) ? new Date(at(gate)).toISOString() : null;
    if (retainedSdk && !['done', 'cancelled'].includes(state)) {
      const sdkEvents = events.filter(event => event.cowork_session && event.cowork_query);
      const lastAt = sdkEvents.length && sdkEvents.every(event => Number.isFinite(at(event)))
        ? Math.max(...sdkEvents.map(at)) : null;
      lifecycle.elapsed_ms = started != null && lastAt != null ? Math.max(0, lastAt - started) : null;
      lifecycle.elapsed_source = 'retained-native-child-event-interval';
      lifecycle.waiting_since = null;
    }
  }

  const readDesktopChildDuration = desktopChildDuration.create({ homeDir: options.claudePromptHomeDir });
  const reportedDurationFields = ['reported_turn_duration_ms', 'reported_turn_duration_source',
    'reported_turn_duration_semantics', 'reported_turn_duration_provenance'];
  function nativeDesktopChildDuration(entry, task, watch, id, state, events) {
    const saved = entry?.subagent_aux?.desktop_child_durations?.get(id);
    if (!watch || !saved || state !== 'done'
      || typeof options.isTaskCurrent === 'function' && options.isTaskCurrent(task) !== true
      || entry.subagent_aux.turn_id !== entry.turn_id
      || saved.scope !== claudeChildHookScopeKey(watch, task)
      || events.findLast(event => event.kind === 'stop')?.seq !== saved.stopSeq
      || entry.event_abs_ms.get(saved.stopSeq) !== saved.candidate.callbackAt) return null;
    return readDesktopChildDuration(watch, saved.candidate);
  }

  const desktopCoworkChildPublications = new WeakMap();
  function projectDesktopCoworkChildren(row, watch, nowMs, previous) {
    const adapter = tailAdapters.find(candidate => typeof candidate?.desktopCoworkStructuralChildren === 'function');
    let scope;
    try { scope = adapter?.desktopCoworkStructuralChildren(watch); } catch { /* withdraw unavailable lanes */ }
    const bodies = new Map(row.agents.map(agent => [agent.id, agent]));
    const current = !previous || previous.query === scope?.query;
    row.agents = (current ? scope?.children || [] : []).map(({ id, state, name, bodyRows, desktop_lifecycle, desktop_result_metrics }) => {
      const { tool_count, started_ms, terminal_ms, waiting_since_ms, usage, effort, effort_source } = desktop_lifecycle;
      const end = state === 'done' || state === 'cancelled' ? terminal_ms : nowMs;
      const elapsed = Number.isFinite(started_ms) && Number.isFinite(end) && end >= started_ms && end <= nowMs
        ? end - started_ms : null;
      const nativeLifecycle = {
        tool_count, elapsed_ms: elapsed,
        ...(usage && Date.parse(usage.stated_at) <= nowMs ? { usage } : {}),
        ...(effort ? { effort, effort_source } : {}),
        ...(state === 'blocked' && Number.isFinite(waiting_since_ms)
          && waiting_since_ms >= started_ms && waiting_since_ms <= nowMs
          ? { waiting_since: new Date(waiting_since_ms).toISOString() } : {}),
      };
      const bodyCurrent = scope.bodyEpoch && (!previous || previous.bodyEpoch === scope.bodyEpoch);
      if (bodyCurrent && desktop_result_metrics) Object.assign(nativeLifecycle, desktop_result_metrics);
      const child = { id, state, name: 'Agent', type: 'Agent', events: [], lifecycle: nativeLifecycle };
      if (!bodyCurrent || !bodyRows?.length) return child;
      const candidates = bodies.get(id)?.events || [];
      let timeOrigin = null;
      for (const observed of bodyRows) {
        const matching = candidates.filter(event => event.source_kind === watch.source_kind
          && event.cowork_session === scope.sessionId && event.cowork_query === scope.query
          && event.cowork_binding === scope.binding && event.agent_id === id
          && event.cowork_event_id === observed.cowork_event_id && event.cowork_part === observed.cowork_part
          && event.cowork_native_task_id === observed.cowork_native_task_id
          && event.cowork_native_task_started_sequence === observed.cowork_native_task_started_sequence
          && Number.isSafeInteger(event.seq) && Number.isFinite(event.t) && event.t >= 0
          && event.manual !== true && event.source == null && !event.generated_source_revoked);
        if (matching.length !== 1) continue;
        const { abs_ms: absoluteMs, full_prompt: _prompt, cowork_browser_adapter: _browser, ...verified } = observed;
        const [{ seq, t }] = matching;
        timeOrigin ??= absoluteMs - t;
        child.events.push({ ...verified, seq, t, source_kind: watch.source_kind, cowork_binding: scope.binding });
      }
      if (!child.events.length) return child;
      child.name = name || 'Agent';
      child.lifecycle = { ...lifecycleForEvents(child.events, state, timeOrigin, nowMs), ...nativeLifecycle };
      return child;
    });
    return { query: scope?.query, bodyEpoch: scope?.bodyEpoch ?? null };
  }

  function subagentsForTask(taskId, snap, nowMs, wt, task, backgroundTasks, nestedParentage) {
    const observed = ring.subagentSnapshot(taskId);
    const ids = new Set(observed.map((agent) => agent.id));
    for (const event of snap.events || []) if (event && event.agent_id) ids.add(event.agent_id);
    const entry = ring.ensure(taskId), callbacks = claudeChildHookQueries.get(entry);
    const agyChildReader = providerLogKey(wt) === 'gemini' && wt.source !== 'ssh' && !wt.host && !wt.remote_host
      ? tailAdapters.find(adapter => typeof adapter?.agyChildGenerationAt === 'function') : null;
    if (callbacks?.root && callbacks.scope === claudeChildHookScopeKey(wt, task)) {
      for (const [id, handback] of callbacks.root.candidates) {
        const carry = handback.workingCarry;
        if (!carry?.delivery || !currentClaudeChildCallback(entry, id, handback)) continue;
        if (ids.has(id) || !backgroundTasks?.some(job => job.agent_id === id && job.confirmed_running === true
          && carry.jobs.get(job.id) === job.started_ms)) {
          delete handback.workingCarry;
          continue;
        }
        // Structural carry only. Current child events own content, clocks, and any new state.
        observed.push({ id, state: 'working' });
        ids.add(id);
      }
    }
    for (const [id, proof] of nestedParentage || []) {
      if (!(proof.current || proof.unavailable) || !ids.has(proof.parent_id)) ids.delete(id);
    }
    const rows = [];
    let index = 0;
    for (const id of ids) {
      const parentage = nestedParentage?.get(id);
      if (parentage?.unavailable) {
        rows.push({ id, state: 'unknown', name: '', type: null, events: [], lifecycle: {} });
        index += 1;
        continue;
      }
      const observation = observed.find((agent) => agent.id === id) || {};
      const nativeAgyOpening = agyChildReader?.agyCliChildNativeOpeningAt?.(taskId, wt, task, id);
      const childEvents = eventsForAgent(snap.events, id).filter(event =>
        event.agy_child_terminal_source !== 'agy-native-retained-child-completion'
          || observation.agy_retained_completion_source === 'agy-native-retained-child-completion'
            && observation.source_available === true && event.agy_child_terminal_binding === observation.binding
            && event.agy_child_terminal_query === observation.query_sha256).filter(event =>
        !observation.native_child_started_ms || (ring.ensure(taskId).event_abs_ms.get(event.seq)
          ?? snap.t0_abs_ms + event.t) >= observation.native_child_started_ms).filter(event =>
        event.agy_child_reopen_step == null || Number.isFinite(nativeAgyOpening));
      if (claudeSummaryOnlyChild(childEvents, observation, ring.ensure(taskId).claude_roster?.ids)) continue;
      // Order a child's lane by event time, seq as a stable tiebreak. The ring stores events in
      // APPEND order; a child's hook-fed tools/stop and its transcript-tail notes (codex worker
      // rollouts, cowork audit text) arrive on different passes, so append order does not track the
      // child's narrative. Sorting by (t, seq) interleaves them faithfully — and is a NO-OP for a
      // lane that was already appended in time order (single-source hook children, cowork audit).
      const ordered = replacementFiltered(childEvents, snap.events)
        .slice()
        .sort((a, b) => (a.t - b.t) || (a.seq - b.seq));
      // A child final message can arrive once as a note and once as its terminal lifecycle row.
      // Keep the readable message once, in the green terminal treatment.
      const events = withoutRedundantTerminalNote(ordered, ordered);
      // Pre-upgrade Code caches cannot distinguish an async launch ACK from a
      // native task completion. Keep the historical row, but require fresh typed
      // task proof before it can establish current Done after a cold restore.
      const legacyCodeCache = ring.ensure(taskId).restored_from_cache === true
        && wt?.kind === 'browser_chat' && wt.provider === 'claude' && wt.surface === 'code'
        && !(observation.code_state_source === 'code-native-sdk-task' && observation.source_available === true);
      const legacyCodeStops = legacyCodeCache ? events.filter(event => event.kind === 'stop'
        && event.code_session === wt.conversation_id && !event.code_task_generation_start
        && event.manual !== true && event.source !== 'manual') : [];
      const restart = entry.subagent_aux?.desktop_child_restart?.get(id);
      const agyGenerationAt = agyChildReader?.agyChildGenerationAt(taskId, wt, task, id);
      const restartAt = agyGenerationAt ?? restart?.at ?? restart;
      const stateEvents = legacyCodeStops.length || Number.isFinite(restartAt)
        ? events.filter(event => !legacyCodeStops.includes(event)
          && (!Number.isFinite(restartAt) || (entry.event_abs_ms.get(event.seq) ?? snap.t0_abs_ms + event.t) >= restartAt))
        : events;
      const lifecycleEvents = Number.isFinite(nativeAgyOpening) ? events.filter(event =>
        (entry.event_abs_ms.get(event.seq) ?? snap.t0_abs_ms + event.t) >= nativeAgyOpening)
        : Number.isFinite(agyGenerationAt) ? stateEvents : events;
      const currentIndependentCode = observation.current_independent_observation === true
        && typeof observation.independent_source === 'string' && observation.last_ms > 0
        && observation.last_ms > legacyCodeStops.reduce((at, event) =>
          Math.max(at, ring.ensure(taskId).event_abs_ms.get(event.seq) || 0), 0);
      let state = agentStateFromEvents(stateEvents,
        legacyCodeStops.length && !currentIndependentCode ? 'unknown' : observation.state,
        { ...observation, t0_abs_ms: snap.t0_abs_ms, now_ms: nowMs, linked_at: wt?.linked_at });
      const desktopStoppedAt = wt?.claude_desktop_cancel?.stopped_children?.[id];
      const desktopStopped = Number.isFinite(desktopStoppedAt) && desktopStoppedAt <= nowMs;
      if (desktopStopped) state = 'cancelled';
      if(observation.agy_retained_completion_source==='agy-native-retained-child-completion'
        && observation.current_independent_observation!==true)state=observation.source_available===true?'done':'unknown';
      const sdkScope = observation.cowork_native_state_scope || events.findLast(event => event.cowork_native_state_scope)?.cowork_native_state_scope;
      const sdkEvents = events.filter(event => event.cowork_session && event.cowork_query);
      const lastSdkMs = sdkEvents.reduce((at, event) => Math.max(at,
        ring.ensure(taskId).event_abs_ms.get(event.seq) || (snap.t0_abs_ms + event.t) || 0), 0);
      const newerIndependent = observation.current_independent_observation === true
        && (sdkEvents.length > 0 || !!sdkScope) && observation.last_ms > lastSdkMs;
      if (newerIndependent) state = agentStateFromEvents(events.filter(event => !event.cowork_session), observation.state, { ...observation, t0_abs_ms: snap.t0_abs_ms, now_ms: nowMs, linked_at: wt?.linked_at });
      const retainedSdk = !newerIndependent && sdkScope === 'retained_history' && (sdkEvents.length > 0
        || observation.cowork_session && observation.cowork_query && observation.cowork_binding);
      if (retainedSdk && !['done', 'cancelled'].includes(state)) state = 'unknown';
      const unobservedAfterParentEnd = childUnobservedAfterParentEnd(task, state, observation, events, taskId, snap, nowMs);
      if (unobservedAfterParentEnd) state = 'unknown';
      const first = events[0] || null;
      const name =
        observation.name ||
        (first && first.agent_name) ||
        observation.type ||
        (first && first.agent_type) ||
        `Subagent ${index + 1}`;
      const lifecycle = lifecycleForEvents(lifecycleEvents, state, snap.t0_abs_ms || 0, nowMs);
      const childLevel=ring.claudeChildNativeMetadata?.(taskId,id,task,wt);
      if(childLevel){
        for(const key of ['model','effort','cwd']){
          const own=events.findLast(e=>e.kind==='meta'&&(Object.hasOwn(e,key)||e[key+'_cleared']===true));
          const manual=!childLevel.available&&events.findLast(e=>e.kind==='meta'&&(e.manual===true||e.source==='manual')&&(Object.hasOwn(e,key)||e[key+'_cleared']===true));
          // Native withdrawal cannot erase independently manual fields behind refused native meta.
          if(manual){lifecycle[key]=manual[key+'_cleared']===true?null:manual[key]??null;continue;}
          if(own&&(own.manual===true||own.source==='manual'))continue;
          lifecycle[key]=childLevel.available?childLevel[key]:null;
        }
        if(childLevel.available){
          lifecycle.native_child_metadata_provenance={...childLevel.provenance};
          if(childLevel.usage&&lifecycle.model===childLevel.model)lifecycle.usage={...childLevel.usage};
          else delete lifecycle.native_child_metadata_provenance.usage_observed_at;
        }
      }
      require('./claude_cli310_child_metadata').observeLifecycle(childLevel,lifecycle);
      if(wt?.provider==='claude'&&wt.surface==='cli'&&wt.source==='local'){lifecycle.native_child_prompt=null;lifecycle.native_child_prompt_status=null;}
      // Only the optional local Cowork own-child source contributes this input count.
      // No parent/account/window fallback; revocation removes the tagged events.
      if (wt?.provider === 'claude_cowork' && (!wt.source || wt.source === 'local')
        && !wt.host && !wt.remote_host && (!wt.execution_mode || wt.execution_mode === 'local')) {
        const ownUsage = events.findLast(e => e.kind === 'meta'
          && e.cowork_child_source === 'cowork-native-own-child-transcript' && e.usage);
        const lastUsage = events.findLast(e => e.kind === 'meta' && Object.hasOwn(e,'usage'));
        if (ownUsage && !(lastUsage?.manual === true || lastUsage?.source === 'manual')
          && ownUsage.model === lifecycle.model
          && Object.keys(ownUsage.usage).length === 3
          && Number.isSafeInteger(ownUsage.usage.context_used_tokens) && ownUsage.usage.context_used_tokens > 0
          && ownUsage.usage.source === 'claude-transcript'
          && typeof ownUsage.usage.stated_at === 'string' && typeof ownUsage.cowork_child_usage_observed_at === 'string'
          && Number.isFinite(Date.parse(ownUsage.usage.stated_at))
          && Date.parse(ownUsage.usage.stated_at) <= Date.parse(ownUsage.cowork_child_usage_observed_at)
          && Date.parse(ownUsage.cowork_child_usage_observed_at) <= nowMs) {
          lifecycle.usage = { ...ownUsage.usage };
          lifecycle.native_child_metadata_provenance = {
            source:'cowork-native-own-child-transcript',
            usage_observed_at:ownUsage.cowork_child_usage_observed_at
          };
        }
      }
      applyObservedChildClock(lifecycle, lifecycleEvents, state, ring.ensure(taskId),
        desktopStopped ? desktopStoppedAt : nowMs,
        observation, retainedSdk);
      // ChatGPT Work in the cloud: a sub-agent with only a started record is served Unknown (lib/chatgpt_server_conversation_feed.js).
      // No source says it still runs, so an elapsed counted from its start states a duration nothing supports, for as long as
      // the row exists (86,405 s a day after the parent's Done, Megalist O41); and none says when it stopped, so there is no
      // interval to freeze. A completed record read later serves its real interval (the lane is then Done, not Unknown).
      const unreadableWorkCloudChild = state === 'unknown' && !!wt && isChatGptWorkCloudWatch(wt);
      if (unobservedAfterParentEnd || unreadableWorkCloudChild) {
        // An unobserved lane has no current clock: no elapsed (live or frozen) and no waiting episode.
        lifecycle.elapsed_ms = null;
        delete lifecycle.elapsed_source;
        lifecycle.waiting_since = null;
      }
      const desktopDuration = nativeDesktopChildDuration(entry, task, wt, id, state, stateEvents);
      if (desktopDuration) {
        lifecycle.reported_turn_duration_ms = desktopDuration.duration;
        lifecycle.reported_turn_duration_source = 'native-own-child-reported-turn-duration';
        lifecycle.reported_turn_duration_semantics = 'native-reported-turn-interval';
        lifecycle.reported_turn_duration_provenance = { source:desktopChildDuration.SOURCE, interval:'Agent-invocation',
          native_record:'owned-task-notification', child_thread_id:id, stated_at:new Date(desktopDuration.nativeAt).toISOString() };
      }
      if (wt && isChatGptWorkWatch(wt)) applyWorkChildOwnMetadata(lifecycle, events, id);
      if (wt && isChatGptWorkCloudWatch(wt)) applyWorkCloudChildTurn(lifecycle, events, id);
      const ownMetadataSource = childOwnMetadataSource(wt);
      if (ownMetadataSource) applyChildOwnMetadata(lifecycle, events, id, ownMetadataSource);
      const agyParent = nestedParentage?.get(id)?.parent_id;
      const parentLink = agyParent
        ? { parent: agyParent, provenance: { source: 'agy_native_parent_child', parent_id: agyParent, child_id: id } }
        : ownMetadataSource ? codexOwnParentLink(events, id, ownMetadataSource, ids) : null;
      if (parentLink) lifecycle.parent_provenance = parentLink.provenance;
      const independentName = observation.name || (first && first.agent_name)
        || observation.type || (first && first.agent_type);
      const agentRow={

        id,
        ...(parentLink ? { parent_agent_id: parentLink.parent } : {}),
        name: independentName || name,
        type: observation.type || (first && first.agent_type) || null,
        state,
        events,
        lifecycle,
      };
      rows.push(agentRow);
      index += 1;
    }
    return rows;
  }

  /**
   * One task's live-feed row, or null when the task is not tracked. Never throws.
   */
  function buildTaskFeed(task, sinceMap, nowMs, includeHistory = false, metadataOwner = null, accountPeriodOwner = null, agyAccountOwner = null) {
    return buildTaskFeedDraft(task, sinceMap, nowMs, includeHistory, metadataOwner, accountPeriodOwner, agyAccountOwner, null);
  }
  // The SSH plug-in model reader was removed: a Claude plug-in watch over SSH is never served a model
  // (not its watch's, not a hook's), exactly as when that reader had no current reading.
  const claudePluginOverSsh=w=>!!w&&w.kind==='ide_agent'&&w.provider==='claude'&&w.surface==='plugin'&&w.source==='ssh';
  const registeredTaskHeader=require('./claude_registered_title_recording').create(options.recordingObserver);
  const cliNativeSchedules=require('./claude_native_schedules').create({hookEventLog,isTaskCurrent:options.isTaskCurrent,recordingObserver:options.recordingObserver,now});
  const localNativeUsage=require('./claude_local_native_usage_source').create({isTaskCurrent:options.isTaskCurrent,ring,homeDir:options.claudePromptHomeDir,now,recordingObserver:options.recordingObserver,runSsh:options.claudeNativeUsageRunSsh});
  function clearPluginRootModel(row){if(row?.lifecycle){row.lifecycle.model=null;for(const k of ['model_source','model_label','model_observed_at','model_semantics'])delete row.lifecycle[k];}return row;}
  function buildTaskFeedDraft(task, sinceMap, nowMs, includeHistory, metadataOwner, accountPeriodOwner, agyAccountOwner, deferredServed) {
    const wt = liveFeedWatchBinding(task);
    // An Antigravity plug-in watch over SSH is never served (SSH tracking was removed).
    if(wt?.source==='ssh'&&['plugin','agy-plugin','agy_plugin'].includes(wt.surface)&&typeof wt.transcript_path==='string'&&/\/\.gemini\/antigravity\/brain\//.test(wt.transcript_path))return null;
    const directRecords=(claudePluginOverSsh(wt)||ordinaryContentFeed.enabled(task,wt)||ownsCliLogicalDisplay(wt)&&ring.claudeLogicalContinuation(task,wt))&&!deferredServed?[]:null;
    const run=()=>{try{return buildTaskFeedInner(task,sinceMap,nowMs,includeHistory,metadataOwner,accountPeriodOwner,agyAccountOwner,wt,directRecords||deferredServed);}catch(error){ordinaryContentFeed.revoke(task);throw error;}};
    const row=run();
    if(!row){ordinaryContentFeed.revoke(task);return row;}
    if (row.lifecycle?.usage?.source === desktopUsageSource) originalDesktopUsageWatches.set(row, { task, watch: wt, linkedAt: wt.linked_at });
    if(claudePluginOverSsh(wt))clearPluginRootModel(row);
    cliNativeSchedules.sample(task,wt,row,nowMs);
    if(!directRecords){const scheduleTicket=cliNativeSchedules.stageOwners([row]);cliNativeSchedules.checkSources(scheduleTicket);cliNativeSchedules.finish(row,row);return row;}
    // Direct builds have no HTTP publisher. Freeze their exact point-in-time
    // result at this final source fence, then synchronously observe that snapshot.
    try{
      const snapshot=JSON.parse(JSON.stringify(row));
      const scheduleTicket=cliNativeSchedules.stageOwners([row]);cliNativeSchedules.checkSources(scheduleTicket);ordinaryContentFeed.fence(row,snapshot);cliNativeSchedules.finish(row,snapshot);finishClaudeLogicalDisplays([stageClaudeLogicalDisplay(row,snapshot)]);
      plainFreeze(snapshot);
      for(const record of directRecords)record.write(snapshot,null);
      return snapshot;
    }finally{ordinaryContentFeed.release(row);}
  }
  function buildTaskFeedInner(task,sinceMap,nowMs,includeHistory,metadataOwner,accountPeriodOwner,agyAccountOwner,wt,deferredServed){
    if (!wt) return null;
    const recordServed = payload => {
      if (!deferredServed) return recordBackground('served-row', payload);
      // Capture the original Code serving scope (including its acquired checks),
      // rather than inventing a new scope when the final row is recorded.
      deferredServed.push({payload,write:require('node:async_hooks').AsyncResource.bind((row,publicationClock,registeredHeader)=>{recordBackground('served-row',{...payload,...(publicationClock?{publication_clock:publicationClock}:{}),...(registeredHeader?{registered_task_header:registeredHeader}:{}),row});require('./claude_desktop_local_stats_capture').publication(task,wt,row,publicationClock);})});
    };
    try {
      restoreHistory(task.id, wt, task);
      backfillProviderHistory(task.id, wt, task);
      fillRingFromHookLog(task.id, wt, null, task);
      reconcileClaudeNativeStart(task,wt,nowMs);
      void promptPresentation?.pump(String(task.id),wt,nowMs,task);
      // Live state (done/blocked/working/idle) is a task-level fact (no ring/pull dependency), so it
      // is computed here and passed into the pull adapters — the cursor pull needs it for its
      // POST-DONE final-message step (append the closing message as stop text on the done flip).
      // A goal turn a native goal record opened after an earlier turn's Done is served Working from its first poll
      // (codexGoalTurnRunning), not Done until the poller's re-arm.
      const state = (() => { const live = liveStateForTask(task); return live === 'done' && codexGoalTurnRunning(task, wt) ? 'working' : live; })();
      // Schedule any transcript-tail pull adapters (codex rollout notes, cowork audit tail, …).
      // Sync + fail-safe: pump appends in the background for the next poll and never throws here.
      const tailContext = { ...(desktopTaskScope.has(task)?{desktopLocalStatsScope:desktopTaskScope.get(task)}:{}),
        codexGoalSync: (untilMs) => applyCodexGoalOps(task.id, wt, untilMs),
        codexGoalNoteFloorMs: () => codexGoalNoteFloorMs(task.id) };
      for (const adapter of tailAdapters) {
        try {
          if (adapter && typeof adapter.pump === 'function') adapter.pump(task.id, wt, nowMs, task, tailContext);
        } catch {
          /* an adapter can never break a task's feed */
        }
      }
      // AGY orchestra-idle-decision Done (partial Stop, then Orchestra's own DB-verified idle decision): publish the
      // already source-qualified final before this poll's snapshot, so the first Done row carries it.
      let agyAppFinal = null;
      if (state === 'done' && providerLogKey(wt) === 'gemini') {
        for (const adapter of tailAdapters) {
          try {
            const final = adapter?.promoteNativeIdleTerminalText?.(task.id, wt, task);
            if (final?.source === 'native-app-summary-idle') agyAppFinal = final;
          } catch { /* fail-safe */ }
        }
      }
      if (!agyAppFinal && providerLogKey(wt) === 'gemini') ring.clearAgyAppSummaryStop?.(task.id);
      // Provider-keyed pull adapters (cursor store.db question head + post-done stop text, …):
      // synchronous within the tick off an already-debounced shared reader; same fail-safe guarantee.
      if (pullAdapters) {
        const pull = pullAdapters[providerLogKey(wt)];
        if (typeof pull === 'function') {
          try { pull({ taskId: task.id, wt, ring, state }); } catch { /* pull is fail-safe; ignore */ }
        }
      }
      const sinceRaw = sinceMap && Object.prototype.hasOwnProperty.call(sinceMap, task.id) ? Number(sinceMap[task.id]) : null;
      const snap = ring.snapshot(task.id, Number.isFinite(sinceRaw) ? sinceRaw : null);
      // Lifecycle is a fact about the WHOLE retained turn, not the delta slice — a steady-state
      // delta poll (events: []) must still report tool_count/model/stop_text.
      const fullSnap = snap.reset || sinceRaw == null ? snap : ring.snapshot(task.id, null);
      // codex/claude/ChatGPT Work only: drop a redundant terminal note that duplicates stop.text (see
      // withoutRedundantTerminalNote). Judged against the FULL turn so a delta poll that carries
      // the late note (the stop landed a poll earlier) filters it too.
      const scopedDelta = primaryEvents(replacementFiltered(snap.events, fullSnap.events));
      const scopedFull = primaryEvents(replacementFiltered(fullSnap.events, fullSnap.events));
      const providerKey = providerLogKey(wt);
      let nestedParentage;
      if (providerKey === 'gemini' && wt.source !== 'ssh' && !wt.host && !wt.remote_host) {
        const nestedReader = tailAdapters.find(adapter => typeof adapter?.nestedChildParentage === 'function');
        nestedParentage = nestedReader?.nestedChildParentage(task.id, wt, task);
      }
      // ChatGPT Work has no hook slice (providerKey '') but reads the same Codex rollout, whose last
      // assistant message is also the task_complete stop text — the same double write.
      const dedupeTerminalNote = providerKey === 'codex' || providerKey === 'claude' || isChatGptWorkWatch(wt);
      const dedupeAgyTerminalNote = providerKey === 'gemini' && state === 'done';
      const events = dedupeTerminalNote
        ? withoutRedundantTerminalNote(scopedDelta, scopedFull)
        : dedupeAgyTerminalNote ? withoutAgyRedundantTerminalNote(scopedDelta, scopedFull) : scopedDelta;
      let claudeBackground;
      if (providerKey === 'claude') {
        // Read own child terminal inputs before publishing either the background
        // work or a callback child whose continuity relies on that work.
        for (const adapter of tailAdapters) try {
          for (const input of adapter?.claudeChildBackgroundInputs?.(task.id, wt, nowMs, task) || []) {
            const existing = claudeBackgroundByTaskId.get(String(task.id))?.tasks.find(job => job.id === input.launch?.id);
            if (require('./claude_child_background_attachment').matchesTask(input, existing))
              observeBackground(task.id, wt, input.event, input.options);
          }
        } catch { /* unavailable child source cannot alter background state */ }
        claudeBackground = currentBackground(task.id, wt, nowMs);
      }
      const row = {
        task_id: task.id,
        session_key: wt.session_id || wt.conversation_id || '',
        watch_binding_sha256: createHash('sha256').update(bindingKeyForWatch(wt)).digest('hex'),
        watch_linked_at: wt.linked_at || null,
        watch_execution_mode: wt.execution_mode || '',
        provider: task.provider_kind || providerKindFallback(wt),
        surface: liveFeedSurface(task, wt),
        tier: liveTierForWatch(wt),
        state,
        gate_kind: state === 'blocked' ? liveGateKind(task, wt) : null,
        turn_id: snap.turn_id,
        base_seq: snap.base_seq,
        head_seq: snap.head_seq,
        reset: snap.reset,
        events,
        lifecycle: lifecycleForTask(task, wt, state, { ...fullSnap, events: scopedFull }, nowMs, metadataOwner, accountPeriodOwner, agyAccountOwner),
        agents: subagentsForTask(task.id, fullSnap, nowMs, wt, task, claudeBackground?.tasks, nestedParentage),
      };
      if (wt.source_kind === 'claude-desktop-cowork-chrome') {
        desktopCoworkChildPublications.set(row, projectDesktopCoworkChildren(row, wt, nowMs));
        // The watch's structural turn survives when body consent keeps the ring empty.
        const ordinal = wt.desktop_cowork_turn_ordinal;
        row.turn_id = Number.isSafeInteger(ordinal) && ordinal >= 0 ? ordinal : 0;
        row.lifecycle.source_kind = wt.source_kind;
        row.lifecycle.source_available = wt.native_source_state === 'observed';
        row.lifecycle.source_error = wt.last_error || null;
        row.lifecycle.native_client_platform = row.lifecycle.source_available ? wt.native_client_platform || null : null;
        row.lifecycle.tool_count = row.lifecycle.source_available && Number.isSafeInteger(wt.native_parent_tool_count)
          && wt.native_parent_tool_count >= 0 ? wt.native_parent_tool_count : null;
      }
      if (agyAppFinal) {
        if (agyAppFinal.text) row.lifecycle.stop_text = agyAppFinal.text;
        row.lifecycle.elapsed_ms = agyAppFinal.elapsed_ms;
        row.lifecycle.elapsed_source = agyAppFinal.source;
        // The root planner of this qualified local turn fills a cold watch
        // whose picker and current hooks have no model or effort statement.
        if (agyAppFinal.model && !row.lifecycle.model && !row.lifecycle.effort
          && !scopedFull.some(event => event.model_cleared === true || event.effort_cleared === true)) {
          row.lifecycle.model = agyAppFinal.model;
          row.lifecycle.model_source = 'agy-native-terminal-planner';
          row.lifecycle.effort = require('./live_feed_stats/agy').effortFromAgyModel(agyAppFinal.model) || null;
        }
      }
      if (isClaudeCoworkHookTracking(wt)) {
        row.reset=true; // Complete memory-only body replacement also retracts revoked content.
        row.turn_id = wt.native_turn_id || null;
        row.enrollment_id = wt.enrollment_id;
        row.gate_kind = null; row.events = []; row.history_events = []; row.agents = [];
        row.lifecycle = {source_kind:wt.source_kind, tracking_scope:'latest_observed_foreground_turn',
          lifecycle_available:wt.lifecycle_available === true && state !== 'unknown',
          source_available:wt.native_source_state === 'observed', native_state:state, source_error:wt.last_error || null};
        if (wt.mechanism_policy_version === 2) {
          row.gate_kind = state === 'blocked' ? task.watch_finished?.gate_kind || null : null;
          row.lifecycle.mechanism_policy_version = 2;
          const workSet = isClaudeCoworkForkBackgroundPolicy(wt);
          const scopes = ['latest_observed_foreground_turn','latest_observed_sdk_tool',...(workSet?['observed_sdk_work_set']:[])];
          if(workSet) Object.assign(row.lifecycle,{scope:'observed_sdk_work_set',tracking_scope:'observed_sdk_work_set',currentness_claim:false,native_sequence:wt.native_sequence,native_turn_sequence:wt.native_turn_sequence});
          const cancelEnabled = isClaudeCoworkCommandCancelPolicy(wt);
          if(cancelEnabled){
            const available=wt.native_source_state==='observed'&&wt.lifecycle_available===true&&wt.lease_expires_at_ms>nowMs
              &&wt.cancellation_scope==='latest_observed_sdk_tool'&&wt.currentness_claim===false
              &&scopes.includes(wt.tracking_scope);
            Object.assign(row.lifecycle,{mechanism_features:[...wt.mechanism_features],cancellation_scope:'latest_observed_sdk_tool',
              currentness_claim:false,tracking_scope:scopes.includes(wt.tracking_scope)?wt.tracking_scope:'latest_observed_foreground_turn',
              scope:scopes.includes(wt.tracking_scope)?wt.tracking_scope:'latest_observed_foreground_turn',source_epoch:wt.source_epoch,
              lease_expires_at_ms:wt.lease_expires_at_ms,native_sequence:wt.native_sequence});
            if(!available || state==='cancelled'&&wt.tracking_scope!=='latest_observed_sdk_tool'){
              row.state='unknown';row.lifecycle.native_state='unknown';row.lifecycle.source_available=false;row.lifecycle.lifecycle_available=false;
            }
          }
          const childrenEnabled = Array.isArray(wt.mechanism_features) && wt.mechanism_features.includes('children');
          if (childrenEnabled) {
            const children = projectClaudeCoworkHookChildren({...wt,source_available:wt.native_source_state === 'observed'});
            const available = children && row.lifecycle.source_available===true && row.lifecycle.lifecycle_available===true
              && wt.native_source_state === 'observed' && wt.lifecycle_available === true
              && wt.lease_expires_at_ms > nowMs && (!workSet || wt.currentness_claim===false && wt.scope===wt.tracking_scope
                && wt.tracking_scope===(state==='cancelled'?'latest_observed_sdk_tool':'observed_sdk_work_set'));
            row.lifecycle.mechanism_features = [...wt.mechanism_features];
            row.lifecycle.pending_child_count = children?.pending_child_count || 0;
            row.lifecycle.native_children = children?.native_children.map(c => available ? c
              : {...c,native_state:'unknown',source_available:false,lifecycle_available:false}) || [];
            row.lifecycle.lease_expires_at_ms = wt.lease_expires_at_ms;
            row.lifecycle.source_epoch = wt.source_epoch;
            if (!available || ['done','cancelled'].includes(state) && (children.pending_child_count > 0
              || children.native_children.some(c => c.native_state !== 'done' || !c.source_available || !c.lifecycle_available))) {
              row.state = 'unknown'; row.lifecycle.native_state = 'unknown';
              row.lifecycle.lifecycle_available = false; row.lifecycle.source_available = false;
            }
          }
          if (isClaudeCoworkMonitorWorkPolicy(wt)) {
            const jobs = projectClaudeCoworkHookBackgroundTasks({...wt,source_available:wt.native_source_state === 'observed'});
            const available = jobs && row.lifecycle.source_available === true && row.lifecycle.lifecycle_available === true
              && wt.lease_expires_at_ms > nowMs;
            row.lifecycle.pending_background_task_count = jobs?.pending_background_task_count || 0;
            row.lifecycle.native_background_tasks = jobs?.native_background_tasks.map(job => available ? job
              : {...job,native_state:'unknown',source_available:false,lifecycle_available:false}) || [];
            // Hold policy v2 (P2): a Done root serves its still-running Monitor work beside it.
            const holdV2 = Array.isArray(wt.mechanism_features) && wt.mechanism_features.includes('hold-v2');
            if (!available || (state==='cancelled' || state==='done' && !holdV2) && (jobs.pending_background_task_count > 0
              || jobs.native_background_tasks.some(job => job.native_state !== 'done' || !job.source_available || !job.lifecycle_available))) {
              row.state = 'unknown'; row.lifecycle.native_state = 'unknown';
              row.lifecycle.lifecycle_available = false; row.lifecycle.source_available = false;
            }
          }
          if(isClaudeCoworkOneShotCronPolicy(wt)){
            const schedules=projectClaudeCoworkHookScheduledTasks({...wt,source_available:wt.native_source_state==='observed'});
            const available=schedules&&row.lifecycle.source_available===true&&row.lifecycle.lifecycle_available===true&&wt.lease_expires_at_ms>nowMs;
            row.lifecycle.pending_schedule_count=schedules?.pending_schedule_count||0;
            row.lifecycle.native_scheduled_tasks=schedules?.native_scheduled_tasks.map(job=>available?job
              :{...job,native_state:'unknown',source_available:false,lifecycle_available:false})||[];
            if(!available||['done','cancelled'].includes(state)&&(schedules.pending_schedule_count>0
              ||schedules.native_scheduled_tasks.some(job=>job.native_state!=='done'||!job.source_available||!job.lifecycle_available))){
              row.state='unknown';row.lifecycle.native_state='unknown';row.lifecycle.source_available=false;row.lifecycle.lifecycle_available=false;
            }
          }
          row.lifecycle.pending_gates = wt.native_source_state === 'observed' && (!(childrenEnabled || cancelEnabled) || row.lifecycle.source_available) && Array.isArray(wt.pending_gates)
            ? wt.pending_gates.map(g => ({kind:g.kind,request_id:g.request_id,tool_use_id:g.tool_use_id,
              tool_name:g.tool_name,at:g.at,...(g.question_shape ? {question_shape:g.question_shape} : {}),
              ...(childrenEnabled && typeof g.agent_id === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(g.agent_id) ? {agent_id:g.agent_id} : {})})) : [];
        }
        if(row.state==='cancelled'&&!isClaudeCoworkCommandCancelPolicy(wt)){
          row.state='unknown';row.lifecycle.native_state='unknown';row.lifecycle.source_available=false;row.lifecycle.lifecycle_available=false;
        }
        // Body decoration has no authority over the metadata lifecycle above.
        let hookBody=null;
        for(const adapter of tailAdapters){try{hookBody=adapter?.coworkHookContent?.(String(task.id),wt)||hookBody;}catch{}}
        if(hookBody?.contract==='cowork-hook-owned-content-v1'&&hookBody.native_turn_id===row.turn_id
          &&hookBody.source_epoch===wt.source_epoch&&row.lifecycle.source_available&&row.lifecycle.lifecycle_available){
          row.events=hookBody.events;row.head_seq=hookBody.head_seq;row.tier=2;
          row.hook_content={contract:hookBody.contract,source_key_hash:hookBody.source_key_hash,
            native_turn_id:hookBody.native_turn_id,source_epoch:hookBody.source_epoch};
          row.lifecycle.source_epoch=hookBody.source_epoch;
          const own=row.events.filter(e=>!e.agent_id),prompt=own.findLast(e=>e.kind==='prompt'),stop=own.findLast(e=>e.kind==='stop'),meta=own.findLast(e=>e.kind==='meta'&&e.model);
          if(prompt)row.lifecycle.prompt_preview=prompt.text;
          if(stop)row.lifecycle.stop_text=stop.text;
          if(meta){row.lifecycle.model=meta.model;row.lifecycle.model_source=meta.model_source;}
          row.lifecycle.tool_count=own.filter(e=>e.kind==='tool_start').length;
        }
        recordServed({task_id:String(task.id),nowMs,identity:backgroundIdentity(wt),row});
        return row;
      }
      if (isClaudeHubTracking(wt)) {
        // Current child state uses its own native signal. Retained message bodies
        // carry no authority over current prompt, tool, gate or stop events.
        row.state = 'unknown'; row.gate_kind = null; row.events = []; row.agents = [];
        row.lifecycle = { source_kind: wt.source_kind, source_freshness: 'retained_history_only',
          lifecycle_available: false, source_available: wt.native_source_state !== 'unavailable' };

        for (const adapter of tailAdapters) {
          try {
            const history = adapter?.claudeHubRetainedHistory?.(task.id, wt);
            if (!history) continue;
            row.retained_claude_hub_history = history;
            const observation = adapter.claudeHubChildLifecycle?.(task.id, wt, nowMs);
            if (!observation || observation.native_turn_id !== history.native_turn_id) continue;
            const { child } = observation;
            row.state = observation.state;
            row.agents = [{ id: child.id, name: child.name || 'Sub-agent', type: 'subagent',
              state: child.state, events: [], lifecycle: {} }];
            row.lifecycle = { ...row.lifecycle, source_freshness: 'current_native_child_task',
              lifecycle_available: true, source_available: true, parent_state_available: true,
              child_state_available: true, native_turn_id: observation.native_turn_id,
              native_parent_ended_at: observation.native_parent_ended_at,
              pending_child_count: child.state === 'working' ? 1 : 0,
              child_observation_epoch: observation.child_observation_epoch,
              lease_expires_at_ms: observation.lease_expires_at_ms };
          } catch { /* withdrawn or unreadable content remains absent */ }
        }
        recordServed({ task_id: String(task.id), nowMs, identity: backgroundIdentity(wt), row });
        return row;
      }
      const agyPlan = agyHistoryPlans.get(String(task.id));
      if (agyPlan && agyPlan.entry === ring.ensure(task.id)) {
        const available = agyTailEnvFlagEnabled() && agyPlan.lease.signatureCurrent(wt);
        const held = agyPlan.held.size > 0 || !available || agyPlan.reconciliation.status === 'attribution-hold';
        row.lifecycle.source_reconciliation = {source:'native-artifact-hook-invocation',
          status:held ? 'attribution-hold' : 'joined',
          reason:!available ? 'native-source-unavailable-or-changed' : agyPlan.reconciliation.reason || null};
      }
      if(wt.kind==='browser_chat'&&wt.provider==='chatgpt'&&(!wt.surface||wt.surface==='chat')&&wt.stream_optin===true){
        for(const adapter of tailAdapters){try{const source=adapter?.chatgptMetadata?.(task.id,wt);
          if(source?.model){row.lifecycle.model=source.model;row.lifecycle.model_source=source.metadata_source;row.lifecycle.model_label='Native selected assistant message';
            if(source.native_effort){row.lifecycle.effort=source.native_effort;row.lifecycle.effort_source='native-selected-assistant-message-metadata-raw';row.lifecycle.native_effort=source.native_effort;}}
          if(state==='done'){
            const text=adapter?.chatgptFinalText?.(task.id,wt);
            if(typeof text==='string'&&text){row.lifecycle.stop_text=text;row.lifecycle.final_text_source='chatgpt-native-selected-current-node-completed-final';}
          }
          if(row.state==='done'){
            const elapsed=adapter?.chatgptElapsed?.(task.id,wt);
            if(Number.isSafeInteger(elapsed)&&elapsed>=0)projectParentElapsed(row.lifecycle,row.state,elapsed,'native-turn-completion',nowMs);
          }
        }catch(_){}}
      }
      if(state==='done'&&wt.kind==='browser_chat'&&wt.provider==='gemini'){
        for(const adapter of tailAdapters){try{
          const text=adapter?.geminiFinalText?.(task.id,wt);
          if(typeof text==='string'&&text){row.lifecycle.stop_text=text;row.lifecycle.final_text_source='gemini-native-selected-candidate-and-complete-footer';break;}
        }catch(_){}}
      }
      // Aggregate sub-agent lane (item 5 cursor stories + item 3a claude count-level degrade):
      // a COUNT + done total for channels that cannot honestly attribute per-child done. Additive to
      // `agents[]` — cursor emits ONLY the summary (agents[] empty), claude multi-child emits BOTH.
      const summary = subagentSummary(providerLogKey(wt), ring.ensure(task.id), row.agents);
      if (summary) row.subagent_summary = summary;
      if (claudeBackground) {
        const { tasks, snapshotMs } = claudeBackground;
        row.lifecycle.background_tasks = tasks;
        if (snapshotMs > nowMs) row.lifecycle.background_snapshot_ms = snapshotMs;
        recordBackground('background-served', { task_id: String(task.id), nowMs: snapshotMs, identity: backgroundIdentity(wt), background_tasks: tasks });
      }
      if (wt.kind === 'ide_agent' && wt.provider === 'codex') {
        const adapter = tailAdapters.find(adapter => typeof adapter?.codexBackgroundTasks === 'function');
        if (adapter && require('./codex_background_tasks').isCodexCensusWatch(wt, platformIdForWatch(wt))) {
          const tasks = adapter.codexBackgroundTasks(task.id, wt);
          const status = adapter.codexBackgroundSourceStatus?.(task.id, wt) || 'unavailable';
          row.lifecycle.background_source_status = status;
          if (tasks.length || status === 'available') row.lifecycle.background_tasks = tasks;
          recordBackground('background-served', { task_id: String(task.id), nowMs,
            identity: { session_id: String(wt.session_id || ''), source_host: '' },
            background_source_status: status, background_tasks: row.lifecycle.background_tasks || [] });
        }
      }
      // grok CLI (local and SSH): background commands from the session's own updates.jsonl roster, served
      // beside Done (lib/grok_background_tasks.js); never a parent hold or a lifecycle input.
      if (wt.kind === 'ide_agent' && wt.provider === 'grok') {
        const adapter = tailAdapters.find(adapter => typeof adapter?.grokBackgroundTasks === 'function');
        if (adapter && require('./grok_background_tasks').isGrokCensusWatch(wt)) {
          const tasks = adapter.grokBackgroundTasks(task.id, wt);
          const status = adapter.grokBackgroundSourceStatus?.(task.id, wt) || 'unavailable';
          row.lifecycle.background_source_status = status;
          if (tasks.length || status === 'available') row.lifecycle.background_tasks = tasks;
          recordBackground('background-served', { task_id: String(task.id), nowMs,
            identity: { session_id: String(wt.session_id || ''), source_host: wt.source === 'ssh' ? String(wt.host || wt.remote_host || '') : '' },
            background_source_status: status, background_tasks: row.lifecycle.background_tasks || [] });
        }
      }
      // AGY-family background commands (lib/agy_background_tasks.js), served beside — never
      // instead of — the AGY lifecycle. AGY natively re-invokes the agent when a background job
      // finishes and its Stop says fullyIdle:false while one runs, so the existing completion rule
      // keeps the watch working (a DB-RUNNING job holds it busy) until a fully-idle Stop, a verified
      // quiet window, or the bounded in-flight cap. An agy-cli SSH watch is read on its own host (W96);
      // other remote watches are 'unavailable'; an unavailable source keeps last-observed jobs.
      if (providerLogKey(wt) === 'gemini') {
        const adapter = tailAdapters.find(adapter => typeof adapter?.agyBackgroundTasks === 'function');
        if (adapter && adapter.isAgyBackgroundWatch?.(wt) === true) {
          let tasks = adapter.agyBackgroundTasks(task.id, wt);
          const status = adapter.agyBackgroundSourceStatus?.(task.id, wt) || 'unavailable';
          // Only a young native-idle decision speaks to the root conversation's own RUNNING rows.
          // A background hold can release Done while independent jobs run, and a parent idle decision
          // says nothing about a child conversation's own jobs.
          if (state === 'done' && tasks.some(t => t.confirmed_running === true && !t.owning_child_id)) {
            const finishedAt = Date.parse(task.watch_finished?.at || '');
            const young = Number.isFinite(finishedAt) && nowMs >= finishedAt && nowMs - finishedAt <= AGY_DONE_DB_SETTLE_MS;
            if (young) {
              let decision = agyDoneDecision(task, null);
              if (decision?.basis === 'unknown') {
                let rows = null;
                try { rows = hookEventLog?.since?.('gemini', '') || null; } catch { rows = null; }
                decision = agyDoneDecision(task, rows);
              }
              if (decision && AGY_IDLE_DONE_BASES.includes(decision.basis)) {
                tasks = tasks.map(t => t.confirmed_running === true && !t.owning_child_id ? { ...t, confirmed_running: false,
                  observation_state: 'last_observed', source_status: 'stale', stale_reason: 'native-db-running-beside-agent-done' } : t);
                try { adapter.agyBackgroundRefresh?.(task.id, wt); } catch { /* serving never fails on a refresh */ }
              }
            }
          }
          const ended = adapter.agyBackgroundEndedTasks?.(task.id, wt) || [];
          if (ended.length) row.lifecycle.background_ended_tasks = ended;
          row.lifecycle.background_source_status = status;
          if (tasks.length || status === 'available') row.lifecycle.background_tasks = tasks;
          recordBackground('background-served', { task_id:String(task.id), nowMs,
            identity:{session_id:String(wt.session_id || ''),source_host:wt.source === 'ssh' ? wt.host || wt.remote_host || '' : ''},
            background_tasks:row.lifecycle.background_tasks,
            ...(ended.length ? { background_ended_tasks: ended } : {}) });
        }
      }
      // Claude Code in the browser: background work from the session's own native task records
      // (lib/browser_code_background_census.js), served beside — never instead of — the lifecycle,
      // whose parent hold stays the store's. A session with no open background task (none launched, or
      // every launch natively ended) gets no census keys at all.
      if (wt.kind === 'browser_chat' && wt.provider === 'claude' && wt.surface === 'code') {
        const adapter = tailAdapters.find(adapter => typeof adapter?.codeBrowserBackground === 'function');
        let census = null;
        try { census = adapter ? adapter.codeBrowserBackground(task.id, wt, nowMs) : null; } catch { census = null; }
        if (census?.source === 'code-native-task-records' && ['available', 'unavailable'].includes(census.status)
          && Array.isArray(census.tasks)) {
          row.lifecycle.background_source_status = census.status;
          row.lifecycle.background_tasks = census.tasks;
        }
        // The session's own self-scheduled wakes ("wakes at"; lib/browser_code_scheduled_wakes.js), served beside the lifecycle
        // like the census, only while the source is current and only as lib/native_schedules.js admits them.
        let wakes = null;
        try { wakes = adapter?.codeBrowserScheduledWakes?.(task.id, wt, nowMs) || null; } catch { wakes = null; }
        const schedules = wakes ? require('./native_schedules').normalizeNativeSchedules(wakes) : null;
        if (schedules) row.lifecycle.native_schedules = schedules;
        // The page's own usage reply's extra usage, serve-time only like every account money figure.
        let extraUsage = null;
        try { extraUsage = adapter?.codeBrowserExtraUsage?.(task.id, wt, nowMs) || null; } catch { extraUsage = null; }
        const extra = extraUsage ? require('./live_feed_stats').normalizeUsage({ extra_usage: extraUsage })?.extra_usage : null;
        if (extra) row.lifecycle.usage = { ...(row.lifecycle.usage || {}), extra_usage: extra };
        // Each child lane's own context reading and reported Agent-invocation interval (displayed items
        // child_location_context, child_duration), read from the same store at serve time; never a folder.
        let childMetadata = null;
        try { childMetadata = adapter?.codeBrowserChildMetadata?.(task.id, wt, nowMs) || null; } catch { childMetadata = null; }
        if (childMetadata instanceof Map) for (const agent of row.agents || []) {
          const own = childMetadata.get(agent.id);
          if (!own || !agent.lifecycle) continue;
          if (own.usage) { agent.lifecycle.usage = own.usage; agent.lifecycle.usage_provenance = own.usage_provenance; }
          if (agent.state === 'done' && Number.isSafeInteger(own.reported_turn_duration_ms)) for (const key of ['reported_turn_duration_ms',
            'reported_turn_duration_source', 'reported_turn_duration_semantics', 'reported_turn_duration_provenance']) agent.lifecycle[key] = own[key];
        }
      }
      if (includeHistory) {
        const thread = ring.threadSnapshot(task.id);
        const supported = nestedParentage?.size
          ? thread.events.filter(event => !nestedParentage.has(event.agent_id)
            || (nestedParentage.get(event.agent_id).current && row.agents.some(agent => agent.id === event.agent_id)))
          : thread.events;
        const historyEvents = replacementFiltered(supported, supported);
        row.history_events = dedupeTerminalNote
          ? withoutRedundantTerminalNote(historyEvents, historyEvents)
          : dedupeAgyTerminalNote ? withoutAgyRedundantTerminalNote(historyEvents, historyEvents) : historyEvents;
      }
      // A source may disappear between the full snapshot and the optional
      // archive snapshot. Recheck the already built native interval immediately
      // before returning; copied lifecycle/history values cannot outlive it.
      const revokedDurations = new Set();
      // A Work lane's duration is its own immutable rollout record (applyWorkChildOwnMetadata), a Work-cloud lane's its
      // own turn record (applyWorkCloudChildTurn), a platform producer's lane its own native record
      // (applyChildOwnMetadata). A Code browser lane uses its own Agent result read above, and Desktop
      // uses its physically verified native async handback.
      for (const agent of row.agents) if (agent.lifecycle.reported_turn_duration_ms != null
        && !(wt.kind === 'browser_chat' && wt.provider === 'claude' && wt.surface === 'code'
          && agent.lifecycle.reported_turn_duration_provenance?.source === CODE_BROWSER_CHILD_SOURCE)
        && !(isChatGptWorkWatch(wt) && agent.lifecycle.reported_turn_duration_provenance?.source === WORK_CHILD_METADATA_SOURCE)
        && !(isChatGptWorkCloudWatch(wt) && agent.lifecycle.reported_turn_duration_provenance?.source === WORK_CLOUD_CHILD_TURNS_SOURCE)
        && agent.lifecycle.reported_turn_duration_provenance?.source !== desktopChildDuration.SOURCE
        && !(childOwnMetadataSource(wt) && agent.lifecycle.reported_turn_duration_provenance?.source === childOwnMetadataSource(wt))) {
        revokedDurations.add(agent.id);
        for (const key of reportedDurationFields) delete agent.lifecycle[key];
      }
      if (revokedDurations.size) {
        row.reset = true; row.head_seq = ring.snapshot(task.id, null).head_seq;
      }
      if(task.watch_tracking===wt && cloudPermissionSurface(wt)==='claude-cloud-cowork') {
        for(const adapter of tailAdapters) {try {
          const permissions=adapter?.coworkRetainedSseChildPermissions?.(task.id,wt);
          if(permissions?.source==='native-claude-cloud-cowork-sse-permissions' && permissions.history_only===true
            && permissions.lifecycle_available===false && permissions.current_gate_available===false) {
            row.retained_cowork_sse_child_permissions=permissions;break;
          }
        }catch{}}
      }
      if (task.watch_tracking === wt && cloudPermissionSurface(wt)) {
        for (const adapter of tailAdapters) { try {
          const permission = adapter?.currentNativeChildPermissionObservation?.(task.id, wt);
          if (permission?.source === 'native-claude-cloud-current-child-permission-observation'
            && permission.task_id === task.id && permission.watch_binding === JSON.stringify(wt)
            && permission.execution_source === 'local' && permission.metadata_enabled === true
            && permission.source_available === true && permission.current_permission_observation === true
            && permission.metadata_only === true && permission.history_only === false
            && permission.lifecycle_available === false && permission.parent_state_available === false
            && permission.child_state_available === false
            && permission.native_worker_status === 'requires_action'
            && permission.native_connection_status === 'connected'
            && Number.isFinite(permission.lease_expires_at_ms) && permission.lease_expires_at_ms > nowMs) {
            row.current_native_child_permission_observation = permission;
            break;
          }
        } catch {} }
      }
      if (wt.kind === 'browser_chat' && wt.provider === 'claude' && wt.surface === 'cowork') {
        for (const adapter of tailAdapters) {
          try {
            const retained = adapter?.coworkBrowserRetainedChildProgress?.(task, wt, row);
            if (retained?.source === 'browser-cowork-native-task-progress' && retained.history_only === true
              && retained.lifecycle_available === false) {
              row.retained_cowork_browser_child_progress = retained;
              // Each lane also carries its own statements (2026-11-06): child_notes is a child lane's field, so its witness
              // reads the lane (scripts/capture_served_checkpoint.js); the row keeps the whole statement as before.
              for (const lane of Array.isArray(row.agents) ? row.agents : []) {
                const statements = (retained.statements || []).filter(p => p?.tool_id === lane?.id);
                if (statements.length) lane.retained_cowork_browser_child_progress = Object.freeze({ ...retained, statements: Object.freeze(statements) });
              }
              break;
            }
          } catch {}
        }
        if ((!wt.source || wt.source === 'local') && (!wt.host || wt.host === 'local') && !wt.remote_host
          && !/^(0|false|off|no)$/i.test(String(process.env.ORCHESTRA_LIVEFEED_CLAUDE_WEB_STATS || ''))) {
          for (const adapter of tailAdapters) {
            try {
              const retained = adapter?.coworkBrowserRetainedChildPermissions?.(task, wt, row);
              if (retained?.source === 'browser-cowork-retained-child-permissions' && retained.history_only === true
                && retained.lifecycle_available === false) { row.retained_cowork_browser_child_permissions = retained; break; }
            } catch {}
          }
          for(const adapter of tailAdapters){try{
            const limits=adapter?.coworkBrowserRetainedQueryLimits?.(task,wt,row);
            if(limits?.source==='browser-cowork-native-query-limits'&&limits.history_only===true
              &&limits.lifecycle_available===false&&limits.current_account_limits===false
              &&limits.execution_account_verified===false){row.retained_cowork_browser_query_limits=limits;break;}
          }catch{}}
        }
      }
      if (wt.kind === 'browser_chat' && wt.provider === 'gemini') {
        for (const adapter of tailAdapters) {
          try {
            const usage = adapter?.geminiBrowserRetainedLimits?.(task, wt);
            if (usage?.source === 'gemini-browser-usage-dom') {
              row.retained_gemini_browser_limits = usage;
              break;
            }
          } catch {}
        }
      }
      // Claude Cowork in the browser under hold-v2 (lib/browser_cowork_hold_policy.js): the session's background work from its own
      // task records (lib/cowork_content_feed.js coworkBrowserBackground), served beside the lifecycle like the Code census, and its
      // pending scheduled messages as native_schedules. A session with nothing open gets neither.
      if ((wt.kind === 'browser_chat' && wt.provider === 'claude' && wt.surface === 'cowork'
        && (!wt.source || wt.source === 'local') && (!wt.host || wt.host === 'local') && !wt.remote_host)
        || wt.source_kind === 'claude-desktop-cowork-chrome') {
        for (const adapter of tailAdapters) {
          if (typeof adapter?.coworkBrowserBackground !== 'function') continue;
          let census = null;
          try { census = adapter.coworkBrowserBackground(task.id, wt, nowMs); } catch { census = null; }
          if (census?.source === 'cowork-native-task-records' && ['available', 'unavailable'].includes(census.status) && Array.isArray(census.tasks)) {
            row.lifecycle.background_source_status = census.status;
            row.lifecycle.background_tasks = census.tasks;
          }
          let wakes = null;
          try { wakes = adapter.coworkBrowserScheduledWakes?.(task.id, wt, nowMs) || null; } catch { wakes = null; }
          const schedules = wakes ? require('./native_schedules').normalizeNativeSchedules(wakes) : null;
          if (schedules) row.lifecycle.native_schedules = schedules;
          break;
        }
      }
      // The claude.ai browser routes' native-records statement (lib/browser_chat.js claudeBrowserNativeRecordsFor): the
      // build the page's own records name and the fields a record check left unset, with their reasons. Inert beside the row.
      if (wt.kind === 'browser_chat' && wt.provider === 'claude' && ['cowork', 'code'].includes(wt.surface)
        && (!wt.source || wt.source === 'local') && (!wt.host || wt.host === 'local') && !wt.remote_host) {
        for (const adapter of tailAdapters) { try {
          const records = adapter?.claudeBrowserNativeRecords?.(task, wt, row);
          if (records?.source === 'claude-browser-native-records' && records.surface === wt.surface) { row.claude_browser_native_records = records; break; }
        } catch {} }
      }
      if(wt.kind==='ide_agent'&&['gemini','gemini_cli'].includes(wt.provider)&&['cli','agy-cli'].includes(wt.surface)){
        for(const adapter of tailAdapters){try{const retained=adapter?.agyCliRetainedTodo?.(task.id,wt);
          if(wt.source!=='ssh'&&retained?.source==='agy-cli-native-task-artifact'&&retained.history_only===true&&retained.lifecycle_available===false){row.retained_agy_cli_todo=retained;break;}
        }catch{}}
      }
      if (wt.kind === 'ide_agent' && wt.provider === 'gemini') {
        const plan = require('./agy_app_native_plan');
        const ownPlan = event => event.native_todo_source === plan.SOURCE && !event.agent_id;
        // The plan is a level, like the other retained projections. A request
        // for events after its sequence still needs the current list.
        if (plan.ownsAppPlan(wt) && ring.agyNativePromptIdentity(task.id)) {
          const current = fullSnap.events.findLast(ownPlan);
          if (current?.native_todo_cid === wt.session_id) row.agy_app_native_plan = current;
        } else {
          row.events = row.events.filter(event => !ownPlan(event));
          if (Array.isArray(row.history_events)) row.history_events = row.history_events.filter(event => !ownPlan(event));
        }
      }
      if(wt.kind==='browser_chat'&&wt.provider==='grok'&&(!wt.surface||wt.surface==='chat')){
        for(const adapter of tailAdapters){try{const retained=adapter?.grokRetainedHistory?.(task.id,wt);
          if(retained?.history_only===true&&retained.lifecycle_available===false){row.retained_native_history=retained;break;}
        }catch{}}
      }
      const promptLevel=promptPresentation?.presentation(task,wt,nowMs);
      if(promptLevel?.peer_origin){
        // The source names this exact callback; only presentation is projected.
        // Keep ring/store ownership, turn numbering and lifecycle unchanged.
        const at=promptLevel.event_at_ms??promptLevel.hook_at_ms,entry=ring.ensure(task.id),prompt=entry.turn_prompt;
        if(prompt?.kind==='prompt'&&!prompt.agent_id&&prompt.prompt_origin==='human'
          &&entry.event_abs_ms.get(prompt.seq)===at
          &&entry.norm_state.claude_prompt_origin?.query===promptLevel.peer_origin.native_query
          &&(prompt.native_prompt_id==null||prompt.native_prompt_id===promptLevel.peer_origin.native_query)){
          const project=events=>events.map(event=>event.seq===prompt.seq?{...event,
            native_prompt_id:promptLevel.peer_origin.native_query,prompt_origin:promptLevel.peer_origin.origin,
            prompt_origin_source:'native-owned-parent-peer-presentation'}:event);
          row.events=project(row.events);
          if(Array.isArray(row.history_events))row.history_events=project(row.history_events);
          row.lifecycle.prompt_preview=promptLevel.preview;
        }
      }else if(promptLevel)row.lifecycle.prompt_preview=promptLevel.preview;
      if (!promptLevel?.peer_origin) ordinaryContentFeed.attach(task,wt,row);
      sampleClaudeLogicalDisplay(task,wt,row,nowMs,fullSnap.t0_abs_ms);
      // Record the actual local Plugin call, not a cursor from another Task (or its prototype).
      // This is capture metadata only; the HTTP row and its lifecycle stay unchanged.
      const localPluginRequest = wt.kind === 'ide_agent' && wt.provider === 'claude' && wt.surface === 'plugin'
        && wt.source === 'local' && (wt.execution_mode == null || wt.execution_mode === '' || wt.execution_mode === 'local')
        && [wt.host, wt.remote_host, wt.remoteHost, wt.source_host].every(host => host == null || host === '');
      const desktopCoworkRequest = wt.source_kind === 'claude-desktop-cowork-chrome';
      const servingRequest = localPluginRequest || desktopCoworkRequest
        ? { since: Number.isFinite(sinceRaw) ? sinceRaw : null, include_history: !!includeHistory } : null;
      recordServed({ task_id: String(task.id), nowMs, identity: backgroundIdentity(wt),
        ...(desktopCoworkRequest ? { source_kind: wt.source_kind } : {}),
        ...(servingRequest ? { serving_request: servingRequest } : {}), row });
      return row;
    } catch {
      return null; // fail safe: omit this task's feed rather than break the response
    }
  }

  /**
   * The full endpoint payload for one project. `sinceMap` = decoded ?since cursor
   * ({taskId: headSeq}); `taskIds` = optional narrowing set/array from ?tasks=.
   */
  function associateDesktopStats(project,task){
    try{if(!require('./production_recording').desktopStatsRecordingMembership(options.recordingObserver,desktopOwn(task,'id')))return;const watch=desktopStatsWatch(task);if(desktopOwn(watch,'kind')!=='ide_agent'||desktopOwn(watch,'provider')!=='claude'||desktopOwn(watch,'surface')!=='desktop'||desktopOwn(watch,'source')!=='local')return;
      const tasks=desktopOwn(project,'tasks');if(!Array.isArray(tasks)||require('node:util').types.isProxy(tasks))return;
      const values=[];for(let i=0;i<tasks.length;i++){const d=Object.getOwnPropertyDescriptor(tasks,String(i));if(d&&!Object.hasOwn(d,'value'))return;if(d)values.push(d.value);}
      if(values.filter(t=>desktopOwn(t,'id')===desktopOwn(task,'id')).length!==1||!values.includes(task))return;
      const old=desktopTaskScope.get(task);if(old&&desktopScopeOwners.get(old)?.project===project&&desktopScopeOwners.get(old)?.tasks===tasks&&desktopScopeOwners.get(old)?.watch===watch&&desktopScopeOwners.get(old)?.birth===desktopOwn(task,'created_at'))return;
      const token=Object.freeze({}),own={project,tasks,task,watch,id:desktopOwn(task,'id'),birth:desktopOwn(task,'created_at'),current(){try{const now=desktopOwn(project,'tasks');if(now!==tasks||!Array.isArray(now)||require('node:util').types.isProxy(now))return false;let matches=0,found=false;for(let i=0;i<now.length;i++){const d=Object.getOwnPropertyDescriptor(now,String(i));if(!d||!Object.hasOwn(d,'value'))continue;if(desktopOwn(d.value,'id')===own.id){matches++;if(d.value===task)found=true;}}return found&&matches===1&&desktopOwn(task,'id')===own.id&&desktopOwn(task,'created_at')===own.birth&&desktopStatsWatch(task)===watch&&desktopOwn(watch,'stream_optin')!==false;}catch{return false;}}};Object.freeze(own);desktopLocalStatsScopes.set(token,own);desktopTaskScope.set(task,token);desktopScopeOwners.set(token,own);
    }catch{}
  }
  const desktopTaskScope=new WeakMap(),desktopScopeOwners=new WeakMap();
  function buildProjectFeed(project, { sinceMap = {}, taskIds = null, nowMs = now(), includeHistory = false, cloudCoworkMetadataOwner = null, grokAccountPeriodOwner = null, agyCliAccountLimitsOwner = null } = {}) {
    const narrowing = taskIds
      ? new Set((Array.isArray(taskIds) ? taskIds : [...taskIds]).map(String).filter(Boolean))
      : null;
    const tasks = [];
    for (const task of (project && project.tasks) || []) {
      if (!task || !task.id) continue;
      if (narrowing && narrowing.size && !narrowing.has(String(task.id))) continue;
      associateDesktopStats(project,task);
      ordinaryContentFeed.associate(project,task);
      const row = buildTaskFeed(task, sinceMap, nowMs, includeHistory, cloudCoworkMetadataOwner, grokAccountPeriodOwner, agyCliAccountLimitsOwner);
      if (row) tasks.push(row);
    }
    return { now: nowMs, tasks };
  }

  // The caller supplies its synchronous serialization callback. Returning a DTO
  // through another await would create a gap after the final passive fence.
  async function buildProjectFeedAsync(project, { sinceMap = {}, taskIds = null, nowMs = now(), includeHistory = false,
    cloudCoworkMetadataOwner = null, grokAccountPeriodOwner = null, agyCliAccountLimitsOwner = null,
    beforePublish = null, publish, publicationNow = Date.now } = {}) {
    require('./feed_publication_clock').requireSynchronousPublisher(publish);
    if (beforePublish != null) require('./feed_publication_clock').requireSynchronousPublisher(beforePublish);
    const records = [], tasks = [], slots = [], claudeChildScopes = [], ordinaryContentRows = [];
    const desktopCoworkHistoryOwners = new WeakMap();
    const desktopHistory = tailAdapters.find(adapter => typeof adapter?.desktopCoworkFullThread === 'function');
    const registeredHeaderScopes=new WeakMap(),registeredHeaders=new WeakMap(),localUsageTokens=new WeakMap(),localUsageOwners=new WeakMap(),localUsagePublications=new WeakMap();
    const narrowing = taskIds ? new Set((Array.isArray(taskIds) ? taskIds : [...taskIds]).map(String).filter(Boolean)) : null;
    const clone = value => JSON.parse(JSON.stringify(value));
    function build(task,at=nowMs) {
      const watch = liveFeedWatchBinding(task);
      const registeredScope=registeredTaskHeader.begin(project,task);
      associateDesktopStats(project,task);
      ordinaryContentFeed.associate(project,task);
      const row=buildTaskFeedDraft(task,sinceMap,at,includeHistory,cloudCoworkMetadataOwner,grokAccountPeriodOwner,agyCliAccountLimitsOwner,records);
      if (!row) return null;
      if(registeredScope)registeredHeaderScopes.set(row,registeredScope);
      if (watch?.source_kind === 'claude-desktop-cowork-chrome') {
        const authority = desktopHistory?.desktopCoworkPublicationAuthority?.(watch);
        desktopCoworkHistoryOwners.set(row, { task, watch, linkedAt: watch.linked_at, worker: watch.session_id,
          turn: watch.native_turn_id, sequence: watch.native_sequence, state: watch.native_state,
          requestId: watch.native_request_id || '', authority });
      }
      ordinaryContentRows.push(row);
      return row;
    }
    function childScopeCurrent(scope, passive = false) {
      try { return project.tasks === scope.list && scope.list.includes(scope.task)
        && scope.task.id === scope.id && scope.task.created_at === scope.created
        && (passive || typeof options.isTaskCurrent !== 'function' || options.isTaskCurrent(scope.task) === true)
        && liveFeedWatchBinding(scope.task) === scope.watch
        && scope.watchView(scope.watch) === scope.signature
        && ring.ensure(scope.id) === scope.entry && scope.entry.turn_id === scope.turn;
      } catch { return false; }
    }
    try {
    for (const task of project?.tasks || []) {
      if (!task?.id || narrowing?.size && !narrowing.has(String(task.id))) continue;
      const slot={task,row:null,buildLater:true};slots.push(slot);
    }
    // A draft establishes the genuine hook/roster context and starts the normal
    // tail. Join that exact source operation before rendering the published row.
    // A current whole-file proof is still required by every final source fence.
    for (const slot of slots) {
      const watch = liveFeedWatchBinding(slot.task), F = require('./claude_cli310_fork_metadata');
      const desktop = watch?.source === 'local' && require('./claude_desktop_cancellation').desktopCancellationWatch(watch);
      const plugin = require('./claude_child_metadata_observation').local(watch);
      if ((!F.selected(watch) && !desktop && !plugin) || !tailAdapters.some(a => typeof a?.prepareClaudeChildMetadata === 'function')) continue;
      const watchView = desktop || plugin ? pluginWindowWatchSignature : F.watchView;
      let signature;
      try { signature = watchView(watch); } catch { continue; }
      const entry = ring.ensure(slot.task.id), scope = {task:slot.task,id:slot.task.id,created:slot.task.created_at,
        list:project.tasks,watch,watchView,signature,entry,turn:entry.turn_id,row:null,pluginMetadata:plugin};
      slot.row=build(slot.task);slot.buildLater=false;
      // The genuine first hook may open a turn while the draft is initialized.
      scope.entry=ring.ensure(scope.id);scope.turn=scope.entry.turn_id;
      claudeChildScopes.push(scope);
      if (!slot.row || !childScopeCurrent(scope)) { slot.row=null;continue; }
      const preparing=tailAdapters.filter(adapter=>typeof adapter?.prepareClaudeChildMetadata==='function'
        &&adapter.canPrepareClaudeChildMetadata?.(scope.id,watch,slot.task)===true);
      if(!preparing.length){scope.row=slot.row;continue;}
      await Promise.allSettled(preparing.map(adapter=>adapter.prepareClaudeChildMetadata(scope.id,watch,nowMs,slot.task)));
      slot.row=childScopeCurrent(scope)?build(slot.task):null;
      scope.row=slot.row;
      if (plugin && slot.row) scope.childLevels=new Map((slot.row.agents||[]).map(child=>
        [child.id,ring.claudeChildNativeMetadata?.(scope.id,child.id,scope.task,watch)]));
    }
    // Stage selected local and SSH plug-in/CLI rows to establish their genuine ordinary
    // hook/history ring before retained-source acquisition. Keep every other
    // provider's ordinary source/getter build AFTER all added awaits.
    // Preserve requested response order.
    for(const slot of slots){const w=liveFeedWatchBinding(slot.task);
      if(w?.kind!=='ide_agent'||w.provider!=='claude'||!['plugin','cli'].includes(w.surface)||w.source !== 'local'
        ||typeof options.isTaskCurrent!=='function')continue;
      if(slot.buildLater){slot.row=build(slot.task);slot.buildLater=false;}
      if(!slot.row)continue;
      const owner=localNativeUsage.begin(project,slot.task);if(!owner)continue;
      localUsageOwners.set(slot.task,owner);
      const token=await localNativeUsage.prepare(project,slot.task,owner);if(token)localUsageTokens.set(slot.task,token);
    }
    // Run every newly configured current-owner callback before other ordinary
    // builders and ALL existing shared final source fences. Keep the result in
    // a one-use private cohort ticket; serialized flags cannot restore it.
    const localUsageStage=localNativeUsage.stageCohort(slots.filter(slot=>slot.row&&localUsageOwners.has(slot.task))
      .map(slot=>({owner:localUsageOwners.get(slot.task),input:localUsageTokens.get(slot.task),row:slot.row})));
    // The Desktop-over-SSH usage verifier (a fresh remote read per response) went with SSH tracking.
    // Its await stays where it was, so this response interleaves with others as before (D-core-4).
    const desktopVerifier = tailAdapters.find(adapter => typeof adapter?.prepareDesktopTurnUsage === 'function');
    if (desktopVerifier) await Promise.allSettled([]);
    for(const slot of slots){
      const row=slot.buildLater?build(slot.task,nowMs):slot.row;slot.row=row;if(row)tasks.push(row);
    }
    const cli310Stage=require('./claude_cli310_child_metadata').stage(tasks,project);
    const payload={now:nowMs,tasks};
    if (beforePublish) require('./feed_publication_clock').requireSynchronousResult(beforePublish(payload));
    const invalidRows=new Set();
    for (const scope of claudeChildScopes) if (!childScopeCurrent(scope)) invalidRows.add(scope.row);
    payload.tasks=payload.tasks.filter(row=>!invalidRows.has(row));
    // Publish and capture the same immutable plain-data snapshot. Capture runs
    // only after successful synchronous serialization, so observer reentry cannot
    // withdraw an earlier row between its recording and the actual response.
    const snapshot=clone(payload),freeze=value=>{if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;};
    const snapshotOrigins=new WeakMap();
    snapshot.tasks=snapshot.tasks.map((row,index)=>{
      const original=payload.tasks[index];
      snapshotOrigins.set(row,original);return row;
    }).filter(Boolean);
    // Collect schedule owner callbacks before one shared retained-log snapshot.
    // Later passive finalizers cannot borrow an earlier per-row source check.
    const scheduleTicket=cliNativeSchedules.stageOwners(snapshot.tasks.map(row=>snapshotOrigins.get(row)));
    cliNativeSchedules.checkSources(scheduleTicket);
    for(const row of snapshot.tasks) ordinaryContentFeed.fence(snapshotOrigins.get(row),row);
    // Metadata only: the selected registered Task header at this successful
    // publication input. Reuse the reached final owner result even without a
    // current model; no new source read, ownership callback or clock sample.
    for(const row of snapshot.tasks){const original=snapshotOrigins.get(row);const header=registeredTaskHeader.finish(registeredHeaderScopes.get(original),row);if(header)registeredHeaders.set(row,header);}
    // Discard any copied/stored DTO contribution. Only this actual source ticket
    // may attach the new field, after ALL callbacks and JSON conversion.
    const localUsageCohort=[];
    for(const row of snapshot.tasks){
      if(row.lifecycle?.usage)delete row.lifecycle.usage.claude_native_usage;
      const original=snapshotOrigins.get(row);localUsageCohort.push({original,row});
    }
    const localUsageFinal=localNativeUsage.finalizeCohort(localUsageStage,localUsageCohort);
    snapshot.tasks=snapshot.tasks.filter(row=>!localUsageFinal.invalid.has(row));
    for(const [row,receipt]of localUsageFinal.receipts)localUsagePublications.set(row,receipt);
    const cli310Publications=require('./claude_cli310_child_metadata').finalize(cli310Stage,snapshot.tasks.map(row=>({original:snapshotOrigins.get(row),row})));
    for (const row of snapshot.tasks) for (const receipt of cli310Publications.get(row) || []) {
      const body = receipt.fields.native_child_prompt;
      const child = row.agents.find(agent => agent.id === receipt.child_id);
      if (child && receipt.projection) {
        const events = receipt.projection.events,entry = ring.ensure(row.task_id);
        const folded = lifecycleForEvents(events, child.state, entry.t0_abs_ms, nowMs);
        child.lifecycle.tool_count = folded.tool_count;
        if (receipt.projection.content) {
          child.lifecycle.prompt_preview = folded.prompt_preview;
          child.lifecycle.stop_text = folded.stop_text;
        } else {
          child.events = [];
          child.lifecycle.prompt_preview = '';
          child.lifecycle.stop_text = null;
        }
        applyObservedChildClock(child.lifecycle, events, child.state, entry, nowMs);
        continue;
      }
      if (!body || !child || child.lifecycle.elapsed_source !== 'first-attributable-child-event') continue;
      const entry = ring.ensure(row.task_id);
      const prompts = child.events.filter(event => event.kind === 'prompt' && event.agent_id === child.id
        && event.prompt_origin === 'child' && event.native_child_query === true
        && event.native_child_query_uuid === body.bootstrap_uuid);
      if (entry.turn_id !== row.turn_id || prompts.length !== 1 || !Number.isFinite(entry.event_abs_ms.get(prompts[0].seq))
        || !entry.thread_events.some(event => event.seq === prompts[0].seq && event.agent_id === child.id && event.kind === 'prompt')) continue;
      // The current physical-source finalizer can restore this exact child's
      // already-emitted prompt after a parent callback. Measure the independently
      // derived state against that original clock, without granting state or
      // borrowing the parent's new epoch or a native-reported duration.
      applyObservedChildClock(child.lifecycle, child.events, child.state, entry, nowMs);
    }
    for(const row of snapshot.tasks)cliNativeSchedules.finish(snapshotOrigins.get(row),row,project);
    snapshot.tasks=snapshot.tasks.filter(row=>{
      const scope=claudeChildScopes.find(s=>s.row===snapshotOrigins.get(row));
      return !scope || childScopeCurrent(scope);
    });
    finishClaudeLogicalDisplays(snapshot.tasks.map(row=>stageClaudeLogicalDisplay(snapshotOrigins.get(row),row,project)),project);
    const desktopUsageRows = snapshot.tasks.filter(row => refreshDesktopUsageForPublication(row, snapshotOrigins.get(row), project));
    if (desktopUsageRows.length) {
      const desktopUsageAt = now();
      for (const row of desktopUsageRows) expireDesktopUsageAtPublication(row, desktopUsageAt);
    }
    for (const adapter of tailAdapters) {
      if (!adapter?.desktopVisibleAccount) continue;
      for (const row of snapshot.tasks) {
        const task = project.tasks.find(candidate => candidate.id === row.task_id);
        const account = task && adapter.desktopVisibleAccount.get(task);
        if (account) row.desktop_visible_account = account;
      }
    }
    // The awaited plug-in child read owns only this publication. A native append,
    // replacement or loss after the draft must still withdraw that old level.
    snapshot.tasks=snapshot.tasks.filter(row=>{
      const scope=claudeChildScopes.find(s=>s.pluginMetadata&&s.row===snapshotOrigins.get(row));
      if(!scope)return true;
      if(!childScopeCurrent(scope,true))return false;
      for(const child of row.agents||[]){
        const expected=scope.childLevels?.get(child.id);
        if(!expected?.available)continue;
        const current=ring.claudeChildNativeMetadata?.(scope.id,child.id,scope.task,scope.watch);
        if(current?.available&&JSON.stringify(current)===JSON.stringify(expected))continue;
        for(const key of ['model','effort','cwd']){
          const own=child.events?.findLast(event=>event.kind==='meta'&&(Object.hasOwn(event,key)||event[key+'_cleared']===true));
          if(own?.manual===true||own?.source==='manual')continue;
          child.lifecycle[key]=null;
        }
        if(expected.usage&&JSON.stringify(child.lifecycle.usage)===JSON.stringify(expected.usage))delete child.lifecycle.usage;
        delete child.lifecycle.native_child_metadata_provenance;
      }
      return true;
    });
    for (const row of snapshot.tasks) {
      const agents = (row.agents || []).filter(agent => agent.lifecycle.reported_turn_duration_provenance?.source === desktopChildDuration.SOURCE);
      if (!agents.length) continue;
      const task = project.tasks.find(candidate => candidate.id === row.task_id);
      const watch = liveFeedWatchBinding(task);
      const entry = task && ring.ensure(task.id);
      for (const agent of agents) {
        const current = nativeDesktopChildDuration(entry, task, watch, agent.id, agent.state, agent.events);
        if (current?.duration === agent.lifecycle.reported_turn_duration_ms
          && new Date(current.nativeAt).toISOString() === agent.lifecycle.reported_turn_duration_provenance.stated_at) continue;
        for (const key of reportedDurationFields) delete agent.lifecycle[key];
      }
    }
    for (const row of snapshot.tasks) {
      const original = snapshotOrigins.get(row);
      const owner = desktopCoworkHistoryOwners.get(original);
      if (!owner) continue;
      const { task, watch, linkedAt, worker } = owner;
      let retained;
      const ownsWatch = project.tasks.includes(task) && task.id === row.task_id
        && (typeof options.isTaskCurrent !== 'function' || options.isTaskCurrent(task) === true)
        && liveFeedWatchBinding(task) === watch
        && linkedAt === watch.linked_at && linkedAt === row.watch_linked_at
        && worker === watch.session_id && worker === row.session_key;
      const authority = ownsWatch ? desktopHistory?.desktopCoworkPublicationAuthority?.(watch) : null;
      const nativeState = authority?.state === 'needs_input' ? 'blocked'
        : authority?.state === 'error' ? 'unknown' : authority?.state;
      const current = authority?.available === true && authority.turn === owner.turn
        && row.state === nativeState && (row.state !== 'blocked' || authority.requestId === owner.requestId)
        && authority.sequence === owner.authority?.sequence && authority.state === owner.authority?.state
        && authority.requestId === owner.authority?.requestId
        && watch.native_sequence === owner.sequence && watch.native_state === owner.state
        && (watch.native_request_id || '') === owner.requestId
        && (watch.desktop_cowork_turn_ordinal ?? 0) === row.turn_id;
      const bodyEpoch = owner.authority?.bodyEpoch;
      const currentText = current && !!bodyEpoch && bodyEpoch === authority.bodyEpoch;
      if (row.lifecycle.usage?.session_cost?.source === 'claude-cowork-desktop-sdk-session-cost') {
        delete row.lifecycle.usage.session_cost;
      }
      // Reject a detached draft superseded by a native event, gate change,
      // timed settle, grant withdrawal, or source loss during assembly.
      if (!current || (bodyEpoch && !currentText)) {
        row.reset = row.reset || row.lifecycle.source_available === true || row.events.length > 0
          || !!row.history_events?.length;
        row.events = [];
        if (Array.isArray(row.history_events)) row.history_events = [];
        row.lifecycle = {
          source_kind: 'claude-desktop-cowork-chrome', source_available: current,
          source_error: current ? null : authority?.error || null,
          native_client_platform: current ? row.lifecycle.native_client_platform : null,
          tool_count: current ? row.lifecycle.tool_count : null,
        };
        if (!current) { row.state = 'unknown'; row.gate_kind = null; }
      }
      if (currentText) {
        const nativeBinding = `${worker}:${linkedAt}:local`;
        const events = row.events.filter(event => event.source_kind !== watch.source_kind
          || event.cowork_session === worker && event.cowork_binding === nativeBinding && event.cowork_query === authority.turn);
        if (events.length !== row.events.length) {
          row.events = events;
          for (const key of ['prompt_preview', 'last_note', 'stop_text', 'stop_message']) delete row.lifecycle[key];
        }
        try { retained = desktopHistory?.desktopCoworkFullThread(watch, row.history_events); } catch { /* withdraw history */ }
        if (retained?.epoch === bodyEpoch && authority.promptBody) row.lifecycle.desktop_cowork_prompt = authority.promptBody;
      }
      if (retained) {
        row.lifecycle.desktop_cowork_history_epoch = retained.epoch;
        if (retained.events) row.history_events = retained.events;
        if (retained.title) row.lifecycle.desktop_cowork_title = retained.title;
      } else if (Array.isArray(row.history_events)) {
        row.history_events = row.history_events.filter(event => event.source_kind !== 'claude-desktop-cowork-chrome');
      }
      if (current) {
        const gateAt = Date.parse(authority.gate?.at);
        if (authority.workerLevel && authority.workerLevel.model === row.lifecycle.model) {
          row.lifecycle.effort = authority.workerLevel.effort;
          row.lifecycle.effort_source = 'desktop-cowork-worker-config';
        }
        row.lifecycle.waiting_since = row.state === 'blocked' && row.gate_kind === authority.gate?.kind
          && Number.isFinite(gateAt) && gateAt <= nowMs ? new Date(gateAt).toISOString() : null;
        if (authority.turnTokens && Date.parse(authority.turnTokens.turn_tokens_stated_at) <= nowMs) {
          row.lifecycle.usage = { ...row.lifecycle.usage, ...authority.turnTokens };
        }
        if (currentText && authority.sessionCost && Date.parse(authority.sessionCost.stated_at) <= nowMs) {
          row.lifecycle.usage = { ...row.lifecycle.usage, session_cost: authority.sessionCost };
        }
        projectDesktopCoworkChildren(row, watch, nowMs, desktopCoworkChildPublications.get(original));
      } else row.agents = [];
    }
    freeze(snapshot);
    // Native wall-clock sample after all final source/owner fences and snapshot
    // freezing. No observer runs until synchronous publication has succeeded.
    const publicationClock=Object.freeze(require('./feed_publication_clock').validatePublicationClock({contract:require('./feed_publication_clock').CONTRACT,at_ms:publicationNow()}));
    const result=publish(snapshot);
    require('./feed_publication_clock').requireSynchronousResult(result);
    for (const row of snapshot.tasks) {
      if (row.desktop_visible_account?.native_session_id) {
        const task = project.tasks.find(candidate=>candidate.id===row.task_id);
        for (const adapter of tailAdapters) adapter?.desktopVisibleAccount?.recordPublication?.(task,row,publicationClock);
      }
      cliNativeSchedules.publication(snapshotOrigins.get(row),row,publicationClock);
      localNativeUsage.publication(localUsagePublications.get(row),row,publicationClock);
      require('./claude_cli310_child_metadata').publication(cli310Publications.get(row),row,publicationClock,options.recordingObserver);
      const record=records.find(item=>item.payload.row.task_id===row.task_id);
      if (record) {
        const recorded = clone(row);
        // Desktop settings amounts never enter the generic feed recording, a local Desktop row's
        // included (Kaj, 2026-11-21). The explicit private component above owns its inputs and publication.
        if (recorded.desktop_visible_account?.source==='claude-desktop-visible-settings') delete recorded.desktop_visible_account;
        if (recorded.lifecycle?.usage?.session_cost?.source === 'claude-cowork-desktop-sdk-session-cost') {
          delete recorded.lifecycle.usage.session_cost;
          if (!Object.keys(recorded.lifecycle.usage).length) delete recorded.lifecycle.usage;
        }
        if (recorded.lifecycle?.source_kind === 'claude-desktop-cowork-chrome') for (const agent of recorded.agents || []) {
          const lifecycle = agent.lifecycle;
          if (lifecycle?.model_provenance?.source !== 'structured-agent-tool-use-result') continue;
          for (const field of ['model', 'model_source', 'model_label', 'model_semantics', 'model_provenance',
            ...reportedDurationFields]) delete lifecycle[field];
        }
        if (recorded.lifecycle?.desktop_cowork_history_epoch) {
          delete recorded.lifecycle.desktop_cowork_history_epoch;
          delete recorded.lifecycle.desktop_cowork_title;
          delete recorded.lifecycle.desktop_cowork_prompt;
          if (Array.isArray(recorded.history_events))
            recorded.history_events = recorded.history_events.filter(event =>
              event.source_kind !== 'claude-desktop-cowork-chrome' || event.seq >= 0);
        }
        record.write(recorded,publicationClock,registeredHeaders.get(row));
      }
    }
    return result;
    } finally {for(const row of ordinaryContentRows)ordinaryContentFeed.release(row);}
  }

  function buildTaskFeedAsync(task, options = {}) {
    const publish=options.publish;
    require('./feed_publication_clock').requireSynchronousPublisher(publish);
    return buildProjectFeedAsync({tasks:[task]},{...options,publish:payload=>publish(payload.tasks[0]||null)});
  }

  function runningBackgroundTasks(task, nowMs = now()) {
    const wt = liveFeedWatchBinding(task);
    if (!wt || providerLogKey(wt) !== 'claude') return [];
    try { restoreHistory(task.id, wt); backfillProviderHistory(task.id, wt, task); fillRingFromHookLog(task.id, wt, null, task);
      return currentBackground(task.id, wt, nowMs).tasks; } catch { return []; }
  }
  // Lifecycle acquisition can run before any UI request. Do not schedule tails
  // or borrow another retained watch while preparing its original hook ring.
  function prepareClaudeCliQuestionResume(task, watch, boundaryMs) {
    try {
      const F = require('./claude_cli310_fork_metadata');
      // Metadata source eligibility does not own ordinary hook lifecycle.
      if (!F.local(watch)) return 'not-applicable';
      F.inert(task);
      const marker = task?.watch_finished;
      F.inert(watch); F.inert(marker);
      if (task.paused_watch_tracking !== watch || task.watch_tracking
        || task.cursor_tracking || marker?.needs_input !== true || marker.gate_kind !== 'question'
        || watch.clear_gate !== 'question' || watch.clear_cancelled === true
        || liveFeedWatchBinding(task) !== watch || !Number.isSafeInteger(boundaryMs) || boundaryMs < 0
        || boundaryMs > now() || typeof hookEventLog?.since !== 'function'
        || typeof options.ordinaryClaudeBodyAccepted !== 'function') return false;
      const id = task.id, born = task.created_at, status = task.status;
      const completed = task.completed_watch_tracking, view = JSON.stringify(watch), markerView = JSON.stringify(marker);
      const current = () => { F.inert(task); return task.id === id && task.created_at === born && task.status === status
        && task.paused_watch_tracking === watch && task.watch_finished === marker
        && task.completed_watch_tracking === completed && !task.watch_tracking && !task.cursor_tracking
        && liveFeedWatchBinding(task) === watch && JSON.stringify(watch) === view
        && JSON.stringify(marker) === markerView
        && (typeof options.isTaskCurrent !== 'function' || options.isTaskCurrent(task) === true); };
      // Snapshot the retained receipt sequence while the exact question watch is
      // still paused. A later receipt must never become pre-resume evidence.
      const snapshot = [];
      for (const row of hookEventLog.since('claude', '') || []) {
        F.inert(row);
        if (!Number.isFinite(row.t_ms) || row.t_ms > boundaryMs) break;
        snapshot.push({row, body:row.body, view:JSON.stringify(row), copy:{...row}});
      }
      const rows = snapshot.filter(({body}) => !['PreToolUse', 'PostToolUse'].includes(rawEventName(body))
        || options.ordinaryClaudeBodyAccepted(body) === true).map(value => value.copy);
      if (!current() || !snapshot.every(({row,body,view}) => {
        F.inert(row); return row.body === body && JSON.stringify(row) === view;
      })) return false;
      restoreHistory(id, watch);
      fillRingFromHookLog(id, watch, rows, task);
      return current() && bindingByTaskId.get(String(id)) === bindingKeyForWatch(watch);
    } catch { return false; }
  }
  return {
    prepareClaudeCliQuestionResume,
    prepareSdk300BackgroundReconciliation(token,task,watch){
      const facts=require('./claude_sdk300_background_source').reconciliationFacts(token,task,watch);
      if(!facts||liveFeedWatchBinding(task)!==watch)return null;
      // The watch poller also runs with Live closed. Reconstruct only its exact
      // retained hook ring, without scheduling tails or recording a served row.
      try{restoreHistory(task.id,watch);fillRingFromHookLog(task.id,watch,null,task);}catch{return null;}
      if(!require('./claude_sdk300_background_source').reconciliationFacts(token,task,watch)
        ||bindingByTaskId.get(String(task.id))!==bindingKeyForWatch(watch))return null;
      return ring.prepareSdk300BackgroundReconciliation(task,watch,token);
    },
    revokeOrdinaryContent: task => {ordinaryContentFeed.revoke(task);require('./claude_cli310_child_metadata').revokeBodies(task);},
    runningBackgroundTasks,
    configureCloudCoworkQueryMetadata,
    cloudCoworkLocationForTask,
    configureGrokAccountPeriodReader,
    configureAgyCliAccountLimitsReader,
    buildProjectFeedAsync,
    buildTaskFeedAsync,
    buildProjectFeed,
    buildTaskFeed,
    ring,
    historyStore,
    flushHistory: () => {
      if (!historyStore || typeof historyStore.flush !== 'function') return false;
      try { return historyStore.flush(); } catch { return false; }
    },
  };
}

module.exports = {
  claudeInternalQueryScope,
  exactClaudePluginBackgroundHook,
  claudeInternalQueryBatchMatches,
  desktopLocalStatsScope,
  createLiveFeedService,
  hookRowsCoveredByHistory,
  liveFeedWatchBinding,
  liveStateForTask,
  agentStateFromEvents,
  pendingChildGates, pendingChildWaitingGate,
  liveGateKind,
  liveFeedSurface,
  withoutRedundantTerminalNote,
  withoutAgyRedundantTerminalNote,
};
