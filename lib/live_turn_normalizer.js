'use strict';

const { createHash } = require('node:crypto');
const { stripKnownClaudeBrowserPreamble } = require('./human_prompt_preview');
const { normalizeClaudePermissionHistory, normalizeClaudePermissionDecision, observeClaudeToolUse, permissionToolUseId, matchesClaudeToolDecision, inputHash } = require('./claude_tool_decision');
const desktopPlan = require('./claude_desktop_plan');

/*
 * live_turn_normalizer.js — raw hook body → LiveTurnEvent[] (Lane C §4, Phase 2a shared core).
 *
 * One module, per-provider mapping tables, sourced from what flows through the raw hook tap
 * (lib/hook_event_log.js — server.js pushes EVERY /api/<provider>-hooks/event body before the
 * store ingests, so this sees fields the lossy per-session stores drop: claude question
 * payloads, tool_input/tool_response, Stop.last_assistant_message, agy toolCall.args).
 *
 * LiveTurnEvent schema (LiveFeedDataRequirements.MD §Schema; `seq`/`t` are assigned by the ring
 * — this module emits `abs_ms` (epoch ms of the raw event) and the ring converts to turn-relative):
 *
 *   kind = 'prompt'        { text }
 *        | 'tool_start'    { name, detail }
 *        | 'tool_end'      { name, detail, ok }
 *        | 'note'          { text }
 *        | 'todo'          { done, total, active }
 *        | 'gate_open'     { gate_kind, command?, justification?, questions? }
 *        | 'gate_answered' { answers?, waited_ms }
 *        | 'stop'          { text }
 *        | 'meta'          { model?, cwd?, remote_host?, effort? }
 *
 * DATA HONESTY: emit only what the wired source actually carries — an absent field is an absent
 * field, never a placeholder. A lifecycle-only platform (cowork audit, browser chat) has NO raw
 * hook flow, so providerLogKey() returns '' and its task serves state + lifecycle only.
 *
 * Per-provider reality TODAY (verified against committed signal-lab recordings — see
 * docs/TestingFrameworkUpdate/FinalSteps/LiveFeed/core-implementation-notes.md):
 *  - codex   (richest): prompt, tool_start/tool_end, gate_open permission (command+justification)
 *             and question (full questions[] from request_user_input tool_input), gate_answered
 *             (answers map), stop text, meta. request_user_input is emitted BOTH as the gate pair
 *             AND as a register pair (it IS a codex tool call — the register shows "asking").
 *  - claude  : prompt, tool_start (PreToolUse) + tool_end (PostToolUse / PostToolUseFailure ok:false),
 *             note (MessageDisplay), todo (TodoWrite), gate_open permission/question
 *             (PermissionRequest tool_input carries the FULL AskUserQuestion payload incl.
 *             multiSelect + option descriptions), gate_answered (answers map from the gated
 *             tool's PostToolUse), stop text (Stop.last_assistant_message — raw body only, the
 *             store drops it). PreToolUse/MessageDisplay/PostToolUseFailure landed in the production
 *             hook profile in Phase 2b (signal_registry claude hookCatalog.captured) → tier 3.
 *             MessageDisplay's text field (`delta`, render at final=true) is PROVISIONAL — see the
 *             MessageDisplay case + docs/.../LiveFeed/claude-2b-notes.md (Phase-3 must confirm).
 *  - cursor  : prompt (beforeSubmitPrompt), tool_start/tool_end (preToolUse/postToolUse/
 *             postToolUseFailure — subscribed in the production profile; NOTE they fire
 *             unreliably in interactive sessions, see signal_registry cursor caveats), stop
 *             (status only, no text), meta (model). Question payloads are transcript-pull (2b).
 *  - gemini/agy: tool_start/tool_end for gated tools (PreToolUse carries toolCall{name,args};
 *             plain tools often surface only a toolCall:null PostToolUse ping — skipped),
 *             gate_open question with the FULL ask_question payload (args.questions incl.
 *             is_multi_select — in the hook body, verified in the 2026-07-11T01-49 recording),
 *             gate_answered (no answers — those are transcript-only, 2b), stop (no text), meta.
 *             Permission gate_open is NOT emitted from hooks alone (a gated PreToolUse also fires
 *             when auto-approved — only the transcript tail can tell, 2b); the task-level
 *             state/gate_kind still reports blocked via the production watch pipeline.
 *
 * Cross-platform truncation caps (Lane C §4): never re-emit tool_response/transcript blobs raw.
 */

const { isTaskNotification, isClaudeTaskNotificationBody, classifyClaudePromptOrigin } = require('./done_detection');
const { isUserRequestInterruptedPreview } = require('./request_interrupted_preview');
const {
  createCodexAsyncQuestionState,
  consumeCodexAsyncHook,
  isCodexAsyncQuestionReply,
  isLocalCodexAsyncBinding,
  CODEX_CHROME_ASYNC_ORIGINATOR,
  isCodexChromeAsyncHookForWatch,
} = require('./codex_async_questions');
const { codexChromeRequestText, codexHeartbeatInstructions, codexHeartbeatAnswerText, parseCodexRolloutName,
  assertAllowedCodexTranscriptPath } = require('./codex_tracker');
const path = require('node:path');
const { isChatGptWorkWatch, isChatGptWorkOriginator } = require('./watch_attribution');
// U10: the effort a Cursor hook body (`model_params`) or an agy model id suffix states. Pure helpers
// owned by the family stats readers (lib/live_feed_stats/cursor.js, agy.js).
const { cursorEffortFromHookBody } = require('./live_feed_stats/cursor');
const { effortFromAgyModel } = require('./live_feed_stats/agy');

const LIVE_TURN_EVENT_KINDS = Object.freeze([
  'prompt', 'tool_start', 'tool_end', 'note', 'todo', 'gate_open', 'gate_answered', 'stop', 'meta',
]);

// Per-field truncation caps. `detail` (one-line arg summary) and prompt text stay short;
// assistant messages share a larger bounded document cap for readable Markdown history.
const CAPS = Object.freeze({
  promptText: 200,
  detail: 200,
  // Agent messages are readable documents in the expanded history, not one-line previews.
  // Keep the same bounded payload as final messages while preserving Markdown line breaks.
  noteText: 8000,
  stopText: 8000,
  command: 2048,
  justification: 2048,
  questionText: 300,
  questionHeader: 80,
  optionLabel: 120,
  optionDescription: 160,
  answerValue: 200,
  maxQuestions: 12,
  maxOptions: 12,
});

// MessageDisplay streaming accumulation bounds (claude): the emitted note is clamped to
// CAPS.noteText anyway, so raw fragments beyond MD_ACCUM_MAX_CHARS add nothing; the in-flight
// message cap bounds scratch when a stream is abandoned mid-message (never finalized).
const MD_ACCUM_MAX_MESSAGES = 8;
const MD_ACCUM_MAX_CHARS = CAPS.noteText;

// TaskCreate/TaskUpdate accumulation bound (claude): the current CLI answers TodoWrite-style
// nudges with incremental per-task Task* calls (V1 2026-07-12 drift finding — see the pack's
// events.todo declaration), so the todo row needs cross-call state: a per-turn task list keyed
// by the platform's own task id. The cap bounds scratch on a pathological run; a turn's real
// checklist is single digits. Tasks past the cap are ignored (not evicted — eviction would make
// done/total lie about tasks we already rendered).
const CLAUDE_TASKS_MAX = 100;

// cursor fires afterAgentThought TWICE per thought (bodies differ only by model params — same
// text, ~same instant; Phase-3 cursor-cli findings1 §3). Fold the double-fire inside this window;
// a genuinely repeated thought later in the turn still renders.
const CURSOR_THOUGHT_DEDUPE_MS = 2000;

function clamp(value, max) {
  const text = typeof value === 'string' ? value : value == null ? '' : String(value);
  const one = text.replace(/\s+/g, ' ').trim();
  if (one.length <= max) return one;
  return `${one.slice(0, max - 1)}…`;
}

// Final assistant messages are documents, not one-line labels. Preserve their Markdown-significant
// newlines and indentation while retaining the same bounded-string guarantee as clamp().
function clampBlock(value, max) {
  const text = typeof value === 'string' ? value : value == null ? '' : String(value);
  const block = text.replace(/\r\n?/g, '\n').trim();
  if (block.length <= max) return block;
  return `${block.slice(0, max - 1)}…`;
}

/** Canonical event name from a raw hook body (hook_event_name | event_name, either casing). */
function rawEventName(body) {
  const b = body && typeof body === 'object' ? body : {};
  const raw =
    (typeof b.hook_event_name === 'string' && b.hook_event_name.trim()) ||
    (typeof b.event_name === 'string' && b.event_name.trim()) ||
    (typeof b.hookEventName === 'string' && b.hookEventName.trim()) ||
    '';
  return raw;
}

/** One-line human summary of a tool_input object (command, path, url, else first pairs).
 * Claude's native question text is an explicit projection; other providers keep
 * their existing scalar-only fallback, even when their arguments contain questions.
 */
function summarizeToolInput(toolInput, options = {}) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : null;
  if (!input) return '';
  if (typeof input.command === 'string' && input.command.trim()) return clamp(input.command, CAPS.detail);
  const pathLike = input.file_path || input.path || input.filePath;
  if (typeof pathLike === 'string' && pathLike.trim()) return clamp(pathLike, CAPS.detail);
  if (typeof input.url === 'string' && input.url.trim()) return clamp(input.url, CAPS.detail);
  if (typeof input.pattern === 'string' && input.pattern.trim()) return clamp(input.pattern, CAPS.detail);
  if (typeof input.description === 'string' && input.description.trim()) return clamp(input.description, CAPS.detail);
  const questions = options?.questionSummary === true ? normalizeQuestions(input.questions) : null;
  if (questions) return clamp(questions.map(q => q.header ? `${q.header}: ${q.question}` : q.question).join('; '), CAPS.detail);
  const pairs = [];
  for (const [k, v] of Object.entries(input)) {
    if (v == null) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      pairs.push(`${k}=${String(v)}`);
    }
    if (pairs.length >= 3) break;
  }
  return clamp(pairs.join(' '), CAPS.detail);
}

function normalizeClaudeQuestions(rawQuestions) {
  const questions = require('./claude_code_question_answers').claudeQuestionDefaults(rawQuestions);
  return questions ? normalizeQuestions(questions) : null;
}

/** Normalize a questions[] payload (claude/codex object options; agy string options). */
function normalizeQuestions(rawQuestions) {
  if (!Array.isArray(rawQuestions) || !rawQuestions.length) return null;
  const out = [];
  for (const q of rawQuestions.slice(0, CAPS.maxQuestions)) {
    if (!q || typeof q !== 'object') continue;
    const question = clamp(q.question || q.prompt || '', CAPS.questionText);
    if (!question) continue;
    const norm = { question };
    const header = clamp(q.header || q.title || '', CAPS.questionHeader);
    if (header) norm.header = header;
    if (typeof q.id === 'string' && q.id.trim()) norm.id = q.id.trim();
    // Multi-select flag: claude `multiSelect` (explicit true/false), agy `is_multi_select`,
    // cowork `multiSelect` (present only when true). Codex has NO flag — callers may pass an
    // inferred value via q.__inferred_multi (see inferMultiFromQuestionText).
    if (typeof q.multiSelect === 'boolean') norm.multi = q.multiSelect;
    else if (typeof q.is_multi_select === 'boolean') norm.multi = q.is_multi_select;
    else if (typeof q.allow_multiple === 'boolean') norm.multi = q.allow_multiple;
    // Ring validation also receives this function's canonical output. Preserve
    // its typed flag; declared native flags above retain their precedence.
    else if (typeof q.multi === 'boolean') norm.multi = q.multi;
    else if (q.__inferred_multi === true) norm.multi = true;
    const rawOptions = Array.isArray(q.options) ? q.options : null;
    if (rawOptions && rawOptions.length) {
      const options = [];
      for (const opt of rawOptions.slice(0, CAPS.maxOptions)) {
        if (typeof opt === 'string') {
          if (opt.trim()) options.push({ label: clamp(opt, CAPS.optionLabel) });
          continue;
        }
        if (!opt || typeof opt !== 'object') continue;
        const label = clamp(opt.label || opt.id || '', CAPS.optionLabel);
        if (!label) continue;
        const row = { label };
        const description = clamp(opt.description || '', CAPS.optionDescription);
        if (description) row.description = description;
        options.push(row);
      }
      if (options.length) norm.options = options;
    }
    out.push(norm);
  }
  return out.length ? out : null;
}

// Codex request_user_input carries no multiSelect flag — infer from the question text only when
// it plainly announces multi-select (Lane C §4b "infer from text"). False stays absent (unknown).
function inferMultiFromQuestionText(text) {
  return /select all|choose (?:all|any)|multiple (?:choices|options|selections)/i.test(String(text || ''));
}

/** Compact an answers payload (map or list) with per-value clamping. */
function normalizeAnswers(raw) {
  if (raw == null) return null;
  if (Array.isArray(raw)) {
    const list = raw.map((v) => clamp(typeof v === 'string' ? v : JSON.stringify(v), CAPS.answerValue)).filter(Boolean);
    return list.length ? list : null;
  }
  if (typeof raw === 'string') {
    const v = clamp(raw, CAPS.answerValue);
    return v ? { answer: v } : null;
  }
  if (typeof raw !== 'object') return null;
  const out = {};
  let any = false;
  for (const [k, v] of Object.entries(raw).slice(0, CAPS.maxQuestions)) {
    const key = clamp(k, CAPS.questionText);
    if (!key) continue;
    let value;
    if (typeof v === 'string') value = clamp(v, CAPS.answerValue);
    else if (Array.isArray(v)) value = v.map((x) => clamp(typeof x === 'string' ? x : JSON.stringify(x), CAPS.answerValue));
    else if (v && typeof v === 'object' && Array.isArray(v.answers)) {
      // codex shape {answers: {<id>: {answers: [..]}}} — flatten one level.
      value = v.answers.map((x) => clamp(typeof x === 'string' ? x : JSON.stringify(x), CAPS.answerValue));
    } else if (v != null) value = clamp(JSON.stringify(v), CAPS.answerValue);
    if (value == null) continue;
    out[key] = value;
    any = true;
  }
  return any ? out : null;
}

function metaEvent(absMs, { model, cwd, remoteHost, effort } = {}) {
  const ev = { abs_ms: absMs, kind: 'meta' };
  let any = false;
  if (typeof model === 'string' && model.trim()) { ev.model = model.trim(); any = true; }
  if (typeof cwd === 'string' && cwd.trim()) { ev.cwd = cwd.trim(); any = true; }
  if (typeof remoteHost === 'string' && remoteHost.trim()) { ev.remote_host = remoteHost.trim(); any = true; }
  // effort: an EXPLICIT reasoning-effort knob where the platform states one (codex
  // turn_context.effort, grok summary.json.reasoning_effort, a claude child's sibling meta.json
  // reasoning_effort — filled by the transcript/summary readers). Three HOOK paths state it too
  // (U10, 2026-09-25 correction of the earlier "no hook body carries it"): Cursor's `model_params`
  // `{id: 'effort'|'reasoning', value}` entries, agy's `modelName` level suffix
  // (`gemini-3.8-flash-high`), and the Claude Code parent hook body's `effort: {level}`;
  // normalizeCursorEvent / normalizeGeminiEvent / normalizeClaudeEvent (claudeParentEffortLevel)
  // pass those. Codex hook bodies carry none. Absent-honest: omitted entirely when the platform does
  // not state it (Kaj serving rule: absent over placeholder).
  if (typeof effort === 'string' && effort.trim()) { ev.effort = effort.trim(); any = true; }
  return any ? ev : null;
}

// A new turn wipes scratch (pending gate, open steps, meta dedup key). Codex
// child steering with explicit same-turn identity restores only proven state below.
// The object identity is preserved — the ring entry keeps holding the same scratch object.
function wipeScratch(scratch) {
  for (const key of Object.keys(scratch)) delete scratch[key];
}

// Fold prompt ECHOES: an identical consecutive prompt text is treated as a reopened session
// re-sending its prompt, not a new turn (the store's samePromptPreview precedent). Returns the
// clamped text when this is a REAL new prompt, '' otherwise.
// `turnId` (Codex and validated parent-human Claude prompt IDs; other events pass none): a prompt naming a different turn than the
// last prompt is a new turn whatever its words, so "continue" typed twice gets its own row and
// clears the previous turn's open state. The same assumption, evidence and risk as the hook
// store's namesNewTurn (lib/codex_hook_store.js). With no turn id on either side, the words decide.
function newPromptText(scratch, rawText, turnId = '') {
  const clamped = clamp(rawText, CAPS.promptText);
  if (!clamped) return '';
  const turn = typeof turnId === 'string' ? turnId.trim() : '';
  const newTurn = !!turn && !!scratch.lastPromptTurnId && turn !== scratch.lastPromptTurnId;
  if (scratch.lastPromptText === clamped && !newTurn) return '';
  wipeScratch(scratch);
  scratch.lastPromptText = clamped;
  if (turn) scratch.lastPromptTurnId = turn;
  return clamped;
}

// Emit meta only when it says something NEW for this turn (avoid a meta per hook — agy stamps
// modelName on every event). scratch.metaKey is wiped with the turn (see wipeScratch).
function metaIfChanged(scratch, absMs, fields) {
  const ev = metaEvent(absMs, fields);
  if (!ev) return null;
  const key = `${ev.model || ''}|${ev.cwd || ''}|${ev.remote_host || ''}|${ev.effort || ''}`;
  if (scratch.metaKey === key) return null;
  scratch.metaKey = key;
  return ev;
}

/* ------------------------------------------------------------------ claude */

/**
 * The reasoning-effort level a PARENT Claude Code hook body states, or ''.
 *
 * Claude Code writes `effort: { level }` on its PreToolUse, PostToolUse, PostToolBatch,
 * PermissionRequest, Stop and SubagentStop bodies (never on UserPromptSubmit or SessionStart), and
 * only when the model supports effort — a Haiku session states none (research-claude.md; banked
 * desktop and plugin recordings, local and ssh: over ssh the hooks reach us through the tunnel).
 * A body that names a child (agent_id) is the child's own statement and is left to the child lane.
 * A sanitizer placeholder ('[redacted:5]' in banked recordings) is never a level.
 */
/*
 * U10 model-aware effort rows: an effort belongs to the model it was stated with (the service's
 * model-switch rule, lib/live_feed_service.js statedEffortLevel). A Claude hook body names no model
 * (only SessionStart does), so its effort row carries the model the task last stated in its
 * transcript — noted per task by the transcript reader (lib/live_feed_stats/claude.js) against the
 * task's scratch object, which a turn's wipe keeps (WeakMap: a dropped task takes it along) — else
 * the watch's own model, else none (as before).
 */
const claudeStatedModelByScratch = new WeakMap();

function noteClaudeStatedModel(scratch, model) {
  if (!scratch || typeof scratch !== 'object') return;
  const id = typeof model === 'string' ? model.trim() : '';
  if (id && id !== '<synthetic>' && !/^\[redacted/i.test(id)) claudeStatedModelByScratch.set(scratch, id);
}

function claudeEffortRowModel(body, scratch, tracking) {
  const own = typeof body.model === 'string' ? body.model.trim() : '';
  if (own) return own;
  // A plug-in watch over SSH is never lent a prior scratch/watch model (its SSH model reader was removed).
  if (tracking?.kind === 'ide_agent' && tracking.provider === 'claude' && tracking.surface === 'plugin' && tracking.source === 'ssh') return '';
  const noted = scratch && typeof scratch === 'object' ? claudeStatedModelByScratch.get(scratch) : '';
  if (noted) return noted;
  return tracking && typeof tracking.model === 'string' ? tracking.model.trim() : '';
}

function claudeParentEffortLevel(body) {
  if (!body || typeof body !== 'object' || subagentIdentityFromBody(body)) return '';
  const effort = body.effort;
  // `{ level }` is the shape Claude Code writes; a bare string is accepted the same way.
  const raw = effort && typeof effort === 'object' ? effort.level : effort;
  const level = typeof raw === 'string' ? raw.trim() : '';
  return level && !/^\[redacted/i.test(level) ? level : '';
}

// TaskCreate/TaskUpdate → todo (claude). The current CLI's incremental task-list calls
// (V1 2026-07-12 drift: TodoWrite replaced by Task* on this build — TaskCreate carries
// tool_input {subject, description?, activeForm?} + tool_response.task.id; TaskUpdate carries
// tool_input {taskId, status?, activeForm?...} + tool_response.statusChange) are accumulated in
// scratch.claudeTasks (wiped with the turn, like every scratch key) and rendered to the same
// {done, total, active} shape TodoWrite produced. One todo event per RENDERED change — an update
// that alters nothing visible (e.g. description-only) emits nothing, mirroring a TodoWrite body
// with no todos array. Returns the todo event or null.
function claudeTaskListTodoEvent(scratch, absMs, toolName, input, resp, digest = null) {
  // A resolved TaskUpdate can report a native failure through PostToolUse.
  // Its requested input is not evidence of a change to the native list.
  if (resp && resp.success === false) return null;
  if (!scratch.claudeTasks) scratch.claudeTasks = { order: [], byId: {}, lastKey: '' };
  const tasks = scratch.claudeTasks;
  const respTask = resp && resp.task && typeof resp.task === 'object' ? resp.task : null;
  if (toolName === 'TaskCreate') {
    // The platform-assigned id rides tool_response.task.id; a response-less body (older capture,
    // sanitizer edge) falls back to a synthetic ordinal so the create still renders.
    const id = respTask && respTask.id != null && String(respTask.id).trim()
      ? String(respTask.id).trim()
      : `(created-${tasks.order.length + 1})`;
    if (!tasks.byId[id]) {
      if (tasks.order.length >= CLAUDE_TASKS_MAX) return null;
      tasks.order.push(id);
      tasks.byId[id] = { status: 'pending', active: '' };
    }
    const active = clamp((input && (input.activeForm || input.subject)) || (respTask && respTask.subject) || '', CAPS.detail);
    if (active) tasks.byId[id].active = active;
  } else {
    const statusChange = resp && resp.statusChange && typeof resp.statusChange === 'object' ? resp.statusChange : null;
    const id = input && input.taskId != null && String(input.taskId).trim()
      ? String(input.taskId).trim()
      : resp && resp.taskId != null && String(resp.taskId).trim() ? String(resp.taskId).trim() : '';
    if (!id) return null;
    // Only the native successful deletion receipt removes an item. Never
    // discover a phantom task from a deletion of an unseen ID.
    if (resp && resp.success === true && statusChange && statusChange.to === 'deleted') {
      if (!tasks.byId[id]) return null;
      delete tasks.byId[id];
      tasks.order = tasks.order.filter((taskId) => taskId !== id);
    } else {
      // An update for a task we never saw created (capture started mid-list) still discovers it —
      // rendering what we know beats dropping the row entirely.
      if (!tasks.byId[id]) {
        if (tasks.order.length >= CLAUDE_TASKS_MAX) return null;
        tasks.order.push(id);
        tasks.byId[id] = { status: 'pending', active: '' };
      }
      const status = (input && typeof input.status === 'string' && input.status.trim())
        || (statusChange && typeof statusChange.to === 'string' && statusChange.to.trim()) || '';
      if (status) tasks.byId[id].status = status.toLowerCase();
      const active = clamp((input && input.activeForm) || '', CAPS.detail);
      if (active) tasks.byId[id].active = active;
    }
  }
  const total = tasks.order.length;
  const done = tasks.order.filter((id) => tasks.byId[id].status === 'completed').length;
  const activeId = tasks.order.find((id) => tasks.byId[id].status === 'in_progress');
  const active = activeId ? tasks.byId[activeId].active : '';
  const key = `${done}|${total}|${active}`;
  // The proof belongs to the items the badge projects, even if an older or
  // unqualified input had already touched the legacy display's scratch state.
  if (digest) {
    const native = scratch.claudeNativeTasks;
    const items = [...native.items.values()];
    if (items.length !== total || !items.every(([id,,status],index)=>
      tasks.order[index] === id && tasks.byId[id].status === status)) {
      native.complete = false;
      digest = null;
    }
  }
  const priorDigest = tasks.nativeDigest || null;
  if (tasks.lastKey === key && digest === priorDigest) return null;
  tasks.lastKey = key;
  if (digest) tasks.nativeDigest = digest;
  else delete tasks.nativeDigest;
  const ev = { abs_ms: absMs, kind: 'todo', done, total };
  if (active) ev.active = active;
  if (digest) ev.native_todo_sha256 = digest;
  return ev;
}

// Keep a separate native list for digest custody. The ordinary display still
// accepts older hooks with incomplete receipts, which cannot prove item identity.
function claudeNativeTaskListOwner(tracking, body, prompt) {
  if (tracking?.provider !== 'claude' || tracking.surface !== 'cli' || tracking.source !== 'local'
    || !rawEventMatchesWatch('claude',body,tracking) || (body.source != null && body.source !== 'local')
    || ['agent_id','agentId','subagent_id','subagentId','parent_agent_id','parentAgentId','parent_tool_use_id','parentToolUseId']
      .some(key=>body[key]) || body.isSidechain === true
    || !tracking.workspace_path || body.cwd !== tracking.workspace_path
    || (body.workspace_path != null && body.workspace_path !== body.cwd)
    || !body.session_id || body.session_id !== tracking.session_id || body.transcript_path !== tracking.transcript_path
    || !prompt || body.prompt_id !== prompt || (body.promptId != null && body.promptId !== prompt)) return '';
  return JSON.stringify([body.session_id, body.transcript_path, body.cwd, prompt]);
}

function claudeNativeTaskListDigest(scratch, owner, tool, input, response) {
  if (scratch.claudeNativeTasks?.owner !== owner) scratch.claudeNativeTasks = { owner, items: new Map(), complete: true };
  const state = scratch.claudeNativeTasks;
  if (!state.complete) return null;
  const status = ['pending', 'in_progress', 'completed'];
  if (tool === 'TaskCreate') {
    const { id, subject, status:createdStatus } = response?.task || {};
    if (typeof id !== 'string' || !/^[1-9][0-9]{0,11}$/.test(id) || state.items.has(id)
      || typeof subject !== 'string' || !subject || subject.length > 4096 || input?.subject !== subject
      || (createdStatus !== undefined && createdStatus !== 'pending')
      || (input?.status !== undefined && input.status !== 'pending') || state.items.size >= CLAUDE_TASKS_MAX) state.complete = false;
    else state.items.set(id, [id, subject, 'pending']);
  } else {
    const item = state.items.get(input?.taskId), transition = response?.statusChange;
    if (!item || response?.success !== true || response.taskId !== item[0] || transition?.from !== item[2]
      || transition.to !== input.status || !status.includes(transition.to)
      || !Array.isArray(response.updatedFields) || response.updatedFields.length !== 1
      || response.updatedFields[0] !== 'status') state.complete = false;
    else item[2] = transition.to;
  }
  return state.complete ? createHash('sha256').update(JSON.stringify([...state.items.values()])).digest('hex') : null;
}

function claudeDesktopPlanEvents(scratch, query, absMs, tool, callId, input, response) {
  const previous = scratch.claudeDesktopPlan?.query === query ? scratch.claudeDesktopPlan : null;
  const items = desktopPlan.applyClaudeDesktopPlan(tool, input, response, previous?.items);
  if (!items) return [];
  const sha256 = createHash('sha256').update(JSON.stringify(items.map(({content,status}) => [content,status]))).digest('hex');
  const cleared = tool !== desktopPlan.PLAN;
  const changed = !previous || previous.sha256 !== sha256;
  scratch.claudeDesktopPlan = {query, items, sha256, cleared};
  const fact = {native_todo_source:desktopPlan.SOURCE, native_todo_query_id:query};
  const events = [];
  if (changed || previous.cleared && !cleared) {
    const done = items.filter(item => item.status === 'completed').length;
    const active = clamp(items.find(item => item.status === 'in_progress')?.content, CAPS.detail);
    events.push({abs_ms:absMs, kind:'todo', done, total:items.length, ...(active ? {active} : {}), ...fact,
      native_todo_sha256:sha256, native_todo_call_id:callId});
  }
  if (cleared && (changed || !previous.cleared)) {
    events.push({abs_ms:absMs, kind:'meta', native_todo_cleared:true, ...fact});
  }
  return events;
}

function normalizeClaudeEvent(body, absMs, scratch, ctx = {}) {
  const name = rawEventName(body);
  const originKey = JSON.stringify([body.session_id || body.sessionId || '',
    body.transcript_path || body.transcriptPath || '', body.remote_host || body.host || '',
    ctx.tracking?.linked_at || '', ctx.tracking?.source_epoch || '', ctx.tracking?.native_turn_id || ctx.tracking?.query_id || '']);
  const currentOrigin = scratch.claude_prompt_origin?.key === originKey
    ? scratch.claude_prompt_origin : { key: originKey, crons: [], humanQuery: '', query: '' };
  const toolUses = scratch.claude_tool_uses ||= [];
  const events = [];
  const toolName = typeof body.tool_name === 'string' ? body.tool_name.trim() : '';
  // Exact own Ask identity is optional structural evidence. Missing or conflicting
  // IDs keep ordinary gate rendering, but cannot qualify source-born continuity.
  const explicitQuestionToolUseId = typeof body.tool_use_id === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(body.tool_use_id)
    && ['toolUseId','toolUseID','tool_call_id','call_id'].every(k => !Object.hasOwn(body,k) || body[k] === body.tool_use_id)
    ? body.tool_use_id : '';
  let questionToolUseId = require('./claude_question_hook_identity').questionHookIdentity(
    scratch, body, name, absMs, ctx.tracking, explicitQuestionToolUseId, ctx.claudeCurrentPromptId);
  // Root Ask calls may overlap within one awaited tool batch. A PermissionRequest
  // without an ID joins only a unique own preceding native Pre with exact input.
  // This is blocking invocation identity, never an async-return handle.
  const rootQuestion = toolName === 'AskUserQuestion' && !subagentIdentityFromBody(body)
    && (!ctx.tracking || ctx.tracking.provider === 'claude' && ctx.tracking.source === 'local' && ctx.tracking.surface === 'cli')
    && (!currentOrigin.query || !(body.prompt_id || body.promptId) || (body.prompt_id || body.promptId) === currentOrigin.query);
  if (rootQuestion && name === 'PermissionRequest' && !questionToolUseId
    && ['tool_use_id','toolUseId','toolUseID','tool_call_id','call_id'].every(k => !Object.hasOwn(body,k)))
    questionToolUseId = permissionToolUseId(toolUses,body);
  if (toolName === 'AskUserQuestion' && !subagentIdentityFromBody(body) && currentOrigin.query
    && (body.prompt_id || body.promptId) && (body.prompt_id || body.promptId) !== currentOrigin.query) return events;
  const questionKey = id => JSON.stringify([body.session_id || body.sessionId || '',
    body.transcript_path || body.transcriptPath || '', body.remote_host || body.host || '',
    currentOrigin.query || '', body.cwd || body.workspace_path || ctx.tracking?.workspace_path || '', id]);
  const questionState = scratch.claudePendingQuestions ||= {pending:new Map(),settled:new Set()};
  const ownQuestionKey = rootQuestion && questionToolUseId ? questionKey(questionToolUseId) : '';
  // Task-list rendering and tool execution are separate facts. Keep the
  // invocation identity so repeated identical updates cannot close a different
  // same-name tool (or emit a second completion on duplicate hook delivery).
  const planQuery = body.prompt_id;
  const isDesktopPlan = desktopPlan.isClaudeDesktopPlanTool(body)
    && desktopPlan.ownsClaudeDesktopPlanHook(ctx.tracking, body)
    && planQuery === scratch.claudeDesktopPlanQuery;
  const taskListTool = toolName === 'TaskCreate' || toolName === 'TaskUpdate' || isDesktopPlan;
  const taskHasId = ['tool_use_id','toolUseId','toolUseID','tool_call_id','call_id'].some(k => Object.hasOwn(body, k));
  const nativeTodoOwner = taskListTool && !isDesktopPlan
    ? claudeNativeTaskListOwner(ctx.tracking,body,ctx.claudeCurrentPromptId || currentOrigin.humanQuery) : '';
  let taskCall = null;
  if (taskListTool && ['PreToolUse','PostToolUse','PostToolUseFailure'].includes(name)) {
    if (taskHasId && !explicitQuestionToolUseId) return events;
    if (taskHasId) {
      const owner = JSON.stringify([originKey, currentOrigin.query, subagentIdentityFromBody(body)?.id || '']);
      if (scratch.claudeTaskToolOwner !== owner) {
        scratch.claudeTaskToolOwner = owner;
        scratch.claudeTaskToolCalls = new Map();
      }
      const calls = scratch.claudeTaskToolCalls ||= new Map();
      const key = explicitQuestionToolUseId;
      const fingerprint = JSON.stringify([toolName, inputHash(body.tool_input)]);
      taskCall = calls.get(key);
      if (taskCall && (taskCall.closed || taskCall.ambiguous)) return events;
      if (taskCall && (taskCall.toolName !== toolName
        || body.tool_input != null && taskCall.fingerprint !== fingerprint)) { taskCall.ambiguous = true; return events; }
      if (!taskCall) {
        if (calls.size >= 512) return events;
        taskCall = { fingerprint, toolName, started: name === 'PreToolUse', closed: false };
        calls.set(key, taskCall);
      } else if (name === 'PreToolUse' && taskCall.started) return events;
      if (name === 'PreToolUse') {
        taskCall.started = true;
        taskCall.nativeTodoOwner = nativeTodoOwner;
      }
      else taskCall.closed = true;
    }
  }
  // A settled outcome may add answer/annotation fields, but cannot contradict the
  // original question payload or its own source. Missing echoed input stays optional.
  const candidateQuestion = questionToolUseId && [...questionState.pending.values()].find(q=>q.tool_use_id===questionToolUseId);
  if (candidateQuestion && !subagentIdentityFromBody(body) && ['PostToolUse','PostToolUseFailure'].includes(name)) {
    const pending = questionState.pending.get(ownQuestionKey);
    const input = body.tool_input;
    if (!pending || input != null && (typeof input !== 'object' || Array.isArray(input)
      || Object.hasOwn(input,'questions') && inputHash({questions:input.questions})!==pending.questions_hash)) return events;
  }
  if (name === 'Stop' && !subagentIdentityFromBody(body) && questionState.pending.size) {
    const stopQuery = body.prompt_id || body.promptId || '';
    const owner = JSON.stringify(JSON.parse(questionKey('')).slice(0,-1));
    if (stopQuery && currentOrigin.query && stopQuery!==currentOrigin.query
      || ![...questionState.pending.keys()].some(k=>JSON.stringify(JSON.parse(k).slice(0,-1))===owner)) return events;
  }
  observeClaudeToolUse(toolUses, body, name);

  // U10: the turn's effort as a primary meta LEVEL (with the same cwd/host facts the prompt's meta
  // row carries, so the turn's newest meta anchor stays whole), paired with the model it was stated
  // for (claudeEffortRowModel). metaIfChanged emits it once per level per turn. It goes BEFORE the
  // body's own events so a Stop's level lands inside its turn; a prompt body (none carries effort
  // today) would state it AFTER the prompt that opens the turn.
  const effortLevel = claudeParentEffortLevel(body);
  const effortMeta = () => (effortLevel
    ? metaIfChanged(scratch, absMs, {
      model: claudeEffortRowModel(body, scratch, ctx && ctx.tracking),
      cwd: body.cwd || body.workspace_path,
      remoteHost: body.remote_host,
      effort: effortLevel,
    })
    : null);
  if (effortLevel && name !== 'UserPromptSubmit') {
    const meta = effortMeta();
    if (meta) events.push(meta);
  }
  switch (name) {
    case 'UserPromptSubmit': {
      const text = typeof body.prompt === 'string' && body.prompt.trim() ? body.prompt : body.prompt_preview || '';
      // <task-notification> resumes and "[Request interrupted…]" synthetic rows are not human prompts.
      if (!text || isUserRequestInterruptedPreview(text)) break;
      if (isTaskNotification(text) || isClaudeTaskNotificationBody(body)) {
        // The owning native query advances, but a completed-task callback is not a human
        // prompt/turn and does not consume the still-current cron roster before its own Stop.
        if (!subagentIdentityFromBody(body)) {
          currentOrigin.query = body.prompt_id || body.promptId || currentOrigin.query;
          scratch.claude_prompt_origin = currentOrigin;
        }
        break;
      }
      const childPrompt = !!subagentIdentityFromBody(body);
      const parentOrigin = scratch.claude_prompt_origin;
      const localPlugin = !childPrompt && ctx.tracking?.surface === 'plugin' && ['local','ssh'].includes(ctx.tracking?.source);
      const pluginWake = localPlugin && ctx.claudePluginWakeRole;
      const hint = classifyClaudePromptOrigin(body, childPrompt ? [] : currentOrigin.crons);
      const sourceJoinedCron = !childPrompt && ctx.tracking?.surface === 'cli' && ctx.tracking.source === 'local'
        && ctx.claudeCliCronId && hint.source !== 'native-origin-contradiction' && hint.source !== 'native-human-hint';
      let origin = hint;
      if (sourceJoinedCron) {
        origin = { origin: 'native_pending_cron_match', source: 'native-pending-cron-match', cronId: ctx.claudeCliCronId };
      }
      if (pluginWake === 'native_system') origin = { origin: 'native_system', source: 'native-system-hint' };
      else if (pluginWake === 'human') origin = { origin: 'human', source: 'native-human-hint' };
      else if (pluginWake === 'origin_unresolved' || localPlugin && ['native_system', 'native_pending_cron_match'].includes(hint.origin)) {
        origin = { origin: 'origin_unresolved' };
      }
      const nativePromptId = body.prompt_id || body.promptId;
      const desktopPlanPrompt = desktopPlan.ownsClaudeDesktopPlanHook(ctx.tracking, body);
      const replayDesktopPrompt = desktopPlanPrompt && /^id_[a-f0-9]{12}$/.test(nativePromptId || '')
        && /^sess_[a-f0-9]{12}$/.test(ctx.tracking.session_id)
        && /^~\/\.signal-bank\/replay\/path_[a-f0-9]{12}(?:\.[A-Za-z0-9._-]+)?$/.test(ctx.tracking.transcript_path);
      const hasHumanPromptId = !childPrompt && origin.origin === 'human'
        && typeof nativePromptId === 'string'
        && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(nativePromptId)
        && (body.prompt_id == null || body.promptId == null || body.prompt_id === body.promptId);
      // Preserve the native injected turn's ID as identity, not human consent.
      // Scheduled ownership still needs original job/fire/transcript/producer
      // proof at qualification; a pending-prompt text match cannot mint it.
      const hasScheduledPromptId = !childPrompt && (pluginWake==='native_system' || sourceJoinedCron
        || body.source === 'schedule_wakeup' && !!origin.cronId)
        && typeof nativePromptId === 'string'
        && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(nativePromptId)
        && (body.prompt_id == null || body.promptId == null || body.prompt_id === body.promptId)
        && !body.agentId && !body.parent_tool_use_id && !body.parentToolUseID && !body.parentToolUseId
        && body.isSidechain !== true;
      const canNameParentTurn = (hasHumanPromptId || hasScheduledPromptId && (sourceJoinedCron || pluginWake==='native_system')) && !body.agentId
        && !body.parent_tool_use_id && !body.parentToolUseID && !body.parentToolUseId
        && body.isSidechain !== true;
      // A known native human prompt is an echo even if its presentation was cleaned or clamped.
      const promptText = canNameParentTurn && scratch.lastPromptTurnId === nativePromptId
        ? '' : newPromptText(scratch, text, canNameParentTurn ? nativePromptId : '');
      if (!childPrompt && origin.origin === 'human') {
        const query = body.prompt_id || body.promptId || '';
        if (promptText || query && query !== currentOrigin.humanQuery) currentOrigin.crons = [];
        currentOrigin.humanQuery = query;
      } else if (!childPrompt && origin.cronId) currentOrigin.crons = currentOrigin.crons.filter(c => c.id !== origin.cronId || c.recurring !== false);
      if (!childPrompt) {
        currentOrigin.query = body.prompt_id || body.promptId || currentOrigin.query;
        scratch.claude_prompt_origin = currentOrigin;
        if (desktopPlanPrompt) scratch.claudeDesktopPlanQuery = nativePromptId;
      } else if (parentOrigin) scratch.claude_prompt_origin = parentOrigin;
      if (promptText) {
        // Only a complete source-validated recording can mint this capability.
        // It changes presentation, never the raw UUID predicate/turn admission above.
        const presentation = require('./signal_session/claude_parent_prompt_privacy')
          .presentationFor(body, absMs, ctx.tracking);
        // The native transcript's USER.promptId names this hook prompt. Keep
        // that identifier separate from USER.uuid and from the feed turn number.
        events.push({ abs_ms: absMs, kind: 'prompt', text: presentation ? presentation.text : origin.origin === 'human'
          ? clamp(stripKnownClaudeBrowserPreamble(text), CAPS.promptText) : promptText,
          full_prompt: presentation ? presentation.full_prompt : origin.origin === 'human' ? stripKnownClaudeBrowserPreamble(text).slice(0, 4000) : null, prompt_origin: origin.origin,
          ...(hasHumanPromptId || hasScheduledPromptId || presentation
            ? { native_prompt_id: presentation ? presentation.native_prompt_id : nativePromptId } : {}),
          // SAFE checklist receipts may join on their private projected query
          // without granting the full native prompt presentation identity.
          ...(replayDesktopPrompt && origin.origin === 'human' ? { native_todo_query_id: nativePromptId } : {}),
          ...(origin.source ? { prompt_origin_source: origin.source } : {}) });
        // SessionStart can predate task linking (notably an already-open Claude plugin composer),
        // so its meta row is outside the captured/live turn even though UserPromptSubmit carries
        // the same real cwd/remote-host facts. Re-emit those observed fields after the prompt reset.
        // Transcript-backed model enrichment remains separately source-bound; nothing is invented.
        const meta = metaIfChanged(scratch, absMs, {
          cwd: body.cwd || body.workspace_path,
          remoteHost: body.remote_host,
        });
        if (meta) events.push(meta);
      }
      break;
    }
    case 'SessionStart': {
      const ev = metaIfChanged(scratch, absMs, { model: body.model, cwd: body.cwd || body.workspace_path, remoteHost: body.remote_host });
      if (ev) events.push(ev);
      break;
    }
    case 'PermissionRequest': {
      const input = body.tool_input && typeof body.tool_input === 'object' ? body.tool_input : null;
      if (toolName === 'AskUserQuestion') {
        const questions = normalizeClaudeQuestions(input ? input.questions : null);
        const gate = { abs_ms: absMs, kind: 'gate_open', gate_kind: 'question' };
        if (questions) gate.questions = questions;
        if (questionToolUseId) gate.claude_question_tool_use_id = questionToolUseId;
        if (ownQuestionKey) {
          if (questionState.pending.has(ownQuestionKey) || questionState.settled.has(ownQuestionKey)) break;
          if (questionState.pending.size + questionState.settled.size >= 512) break;
          questionState.pending.set(ownQuestionKey,{kind:'question',tool_name:toolName,abs_ms:absMs,tool_use_id:questionToolUseId,questions_hash:inputHash({questions:body.tool_input?.questions})});
        } else scratch.pendingGate = { kind: 'question', tool_name: toolName, abs_ms: absMs,
          ...(questionToolUseId ? { tool_use_id: questionToolUseId } : {}) };
        events.push(gate);
      } else {
        const gate = { abs_ms: absMs, kind: 'gate_open', gate_kind: 'permission' };
        const command = input && typeof input.command === 'string' && input.command.trim()
          ? clamp(input.command, CAPS.command)
          : summarizeToolInput(input, { questionSummary: true });
        if (toolName && command) gate.command = `${toolName}: ${command}`.slice(0, CAPS.command);
        else if (command) gate.command = command;
        else if (toolName) gate.command = toolName;
        if (input && typeof input.description === 'string' && input.description.trim())
          gate.justification = clamp(input.description, CAPS.justification);
        const suggestions = normalizeClaudePermissionSuggestions(body.permission_suggestions);
        if (suggestions.length) gate.permission_suggestions = suggestions;
        events.push(gate);
        scratch.pendingGate = { kind: 'permission', tool_name: toolName, abs_ms: absMs,
          session_id: body.session_id || body.sessionId, agent_id: body.agent_id || '',
          tool_use_id: permissionToolUseId(toolUses, body) };
      }
      break;
    }
    case 'ToolDecision': {
      if(body.permission_history_only===true)break; // Historical source fact, never another lifecycle transition.
      const pending = scratch.pendingGate;
      if (pending?.kind === 'permission' && matchesClaudeToolDecision(pending, body)) {
        events.push({ abs_ms: absMs, kind: 'gate_answered',
          waited_ms: Math.max(0, absMs - pending.abs_ms) });
        scratch.pendingGate = null;
      }
      break; // acceptance resolves input waiting; execution remains unfinished
    }
    case 'Notification': {
      const type = String(body.notification_type || body.notificationType || '').trim().toLowerCase();
      if (type !== 'permission_prompt') break;
      if (scratch.pendingGate || questionState.pending.size) break; // A native request already opened a blocking gate
      const gate = { abs_ms: absMs, kind: 'gate_open', gate_kind: 'permission',
        gate_source: 'claude-notification-permission-prompt' };
      const msg = clamp(body.message || '', CAPS.command);
      if (msg) gate.command = msg;
      events.push(gate);
      scratch.pendingGate = { kind: 'permission', tool_name: '', abs_ms: absMs };
      break;
    }
    case 'PreToolUse': {
      // Not in the production claude profile today (2b adds it) — mapped so richer profiles work.
      if (!toolName) break;
      events.push({ abs_ms: absMs, kind: 'tool_start', name: toolName, detail: summarizeToolInput(body.tool_input, { questionSummary: true }),
        ...(taskListTool && taskHasId ? { tool_use_id: explicitQuestionToolUseId } : {}) });
      break;
    }
    case 'PostToolUse': {
      const input = body.tool_input && typeof body.tool_input === 'object' ? body.tool_input : null;
      if (toolName === 'TodoWrite') {
        const todos = input && Array.isArray(input.todos) ? input.todos : null;
        if (todos) {
          const total = todos.length;
          const done = todos.filter((t) => t && String(t.status || '').toLowerCase() === 'completed').length;
          const activeTodo = todos.find((t) => t && String(t.status || '').toLowerCase() === 'in_progress');
          const ev = { abs_ms: absMs, kind: 'todo', done, total };
          const active = activeTodo ? clamp(activeTodo.activeForm || activeTodo.content || '', CAPS.detail) : '';
          if (active) ev.active = active;
          events.push(ev);
        }
        break; // the todo event IS the TodoWrite rendering — no tool_end double
      }
      if (toolName === 'TaskCreate' || toolName === 'TaskUpdate') {
        const resp = body.tool_response && typeof body.tool_response === 'object' ? body.tool_response : null;
        const ok = !Array.isArray(body.tool_response) && (!resp || (!Object.hasOwn(resp, 'success') || resp.success === true)
          && !resp.error && resp.is_error !== true);
        events.push({ abs_ms: absMs, kind: 'tool_end', name: toolName, detail: summarizeToolInput(input, { questionSummary: true }), ok,
          ...(taskHasId ? { tool_use_id: explicitQuestionToolUseId } : {}) });
        if (!ok) break;
        // Ordinary task progress remains available for older/incomplete hooks.
        // They must never stamp a digest or allow a later claim over a partial list.
        if (nativeTodoOwner && taskCall?.nativeTodoOwner !== nativeTodoOwner) {
          scratch.claudeNativeTasks = { owner:nativeTodoOwner, items:new Map(), complete:false };
        }
        const digest = nativeTodoOwner && taskCall?.nativeTodoOwner === nativeTodoOwner
          ? claudeNativeTaskListDigest(scratch, nativeTodoOwner, toolName, input, resp) : null;
        const ev = claudeTaskListTodoEvent(scratch, absMs, toolName, input, resp, digest);
        if (ev) {
          if (ev.native_todo_sha256) Object.assign(ev, { native_todo_query_id: body.prompt_id, native_todo_call_id: body.tool_use_id });
          events.push(ev);
        }
        break; // One execution end and at most one visible list change.
      }
      const identified = ownQuestionKey && questionState.pending.get(ownQuestionKey);
      const pending = identified || scratch.pendingGate;
      const unresolvedPeer = pending?.kind === 'question' && !pending.tool_use_id && rootQuestion
        && toolUses.some(c=>!c.closed&&!c.ambiguous&&c.session_id===(body.session_id||body.sessionId)&&c.agent_id===''&&c.tool_name==='AskUserQuestion');
      if (!unresolvedPeer && pending && absMs >= pending.abs_ms && (!pending.tool_use_id || pending.tool_use_id === body.tool_use_id)
        && (!pending.tool_name || pending.tool_name === toolName)) {
        const answered = { abs_ms: absMs, kind: 'gate_answered', waited_ms: Math.max(0, absMs - pending.abs_ms) };
        if (pending.kind === 'question') {
          if (questionToolUseId && questionToolUseId === pending.tool_use_id)
            answered.claude_question_tool_use_id = questionToolUseId;
          const resp = body.tool_response && typeof body.tool_response === 'object' ? body.tool_response : null;
          const answers = normalizeAnswers(resp ? resp.answers : null);
          if (answers) answered.answers = answers;
        }
        events.push(answered);
        if (identified) { questionState.pending.delete(ownQuestionKey); questionState.settled.add(ownQuestionKey); }
        else scratch.pendingGate = null;
        if (toolName && toolName !== 'AskUserQuestion') {
          // The gated tool ran once approved — that IS the register's tool completion.
          events.push({ abs_ms: absMs, kind: 'tool_end', name: toolName, detail: summarizeToolInput(input, { questionSummary: true }), ok: true });
        }
        break;
      }
      if (toolName) {
        events.push({ abs_ms: absMs, kind: 'tool_end', name: toolName, detail: summarizeToolInput(input, { questionSummary: true }), ok: true,
          ...(isDesktopPlan && taskHasId ? { tool_use_id: explicitQuestionToolUseId } : {}) });
      }
      if (isDesktopPlan && taskCall?.started && !body.is_error) {
        // A transcript-first fill may already have this exact plan result.
        // Seeded input state is still advanced by any newer, uncovered hook.
        events.push(...claudeDesktopPlanEvents(scratch,planQuery,absMs,toolName,explicitQuestionToolUseId,input,body.tool_response));
      }
      break;
    }
    case 'PostToolUseFailure': {
      const permission=scratch.pendingGate;
      if(permission?.kind==='permission'&&permission.tool_use_id&&permission.tool_use_id===body.tool_use_id
        &&permission.tool_name===toolName&&permission.session_id===(body.session_id||body.sessionId)
        &&permission.agent_id===(body.agent_id||'')&&absMs>=permission.abs_ms){
        events.push({abs_ms:absMs,kind:'gate_answered',waited_ms:Math.max(0,absMs-permission.abs_ms),resolution:'tool_failure'});
        scratch.pendingGate=null;
      }
      const pending = ownQuestionKey && questionState.pending.get(ownQuestionKey);
      if (pending && absMs >= pending.abs_ms) {
        questionState.pending.delete(ownQuestionKey); questionState.settled.add(ownQuestionKey);
        events.push({abs_ms:absMs,kind:'note',claude_question_tool_use_id:questionToolUseId,
          claude_question_closed:true,text:'Question closed without an answer'});
      }
      // 2b profile add. Body carries `tool_name` + `error` (docs/internal/LiveFeedDataInventory.md
      // §1) — some failures also echo the attempted `tool_input`. Prefer the arg summary for the
      // detail (so the red row shows WHAT failed), fall back to the error string.
      if (!toolName) break;
      const detail = summarizeToolInput(body.tool_input, { questionSummary: true })
        || clamp(typeof body.error === 'string' ? body.error : (body.error && body.error.message) || '', CAPS.detail);
      events.push({ abs_ms: absMs, kind: 'tool_end', name: toolName, detail, ok: false,
        ...(taskListTool && taskHasId ? { tool_use_id: explicitQuestionToolUseId } : {}) });
      break;
    }
    case 'MessageDisplay': {
      // 2b profile add → mid-turn assistant text note. Phase 3 CONFIRMED the streaming shape
      // against real captures (claude-code findings1 F1 + messagedisplay-verdict.json): the text
      // rides `delta` as a TRUE incremental stream keyed by `message_id` + `index`, and
      // `final:true` marks only the LAST fragment, carrying only that fragment. So accumulate
      // fragments per message in scratch and emit ONE note = the full concatenation (ordered by
      // index) when the final fragment lands. Bodies with no `final` flag are the non-streaming
      // shape and still emit directly (message/text/content fallbacks kept).
      // Lifecycle/bounds: a new prompt wipes scratch (partial accumulations never span turns);
      // a never-finalized message is capped per-message (MD_ACCUM_MAX_CHARS) and the in-flight
      // set is capped (MD_ACCUM_MAX_MESSAGES, oldest evicted) so scratch can never grow unboundedly.
      if (typeof body.final !== 'boolean') {
        const text = clampBlock(body.delta || body.message || body.text || body.content || '', CAPS.noteText);
        if (text) events.push({ abs_ms: absMs, kind: 'note', text });
        break;
      }
      const messageKey =
        (typeof body.message_id === 'string' && body.message_id.trim()) ||
        (body.message_id != null ? String(body.message_id) : '(no-id)');
      const index = Number.isFinite(Number(body.index)) ? Number(body.index) : null;
      const fragment =
        typeof body.delta === 'string'
          ? body.delta
          : (typeof body.message === 'string' && body.message) ||
            (typeof body.text === 'string' && body.text) ||
            (typeof body.content === 'string' && body.content) ||
            '';
      if (!scratch.mdStreams) scratch.mdStreams = {};
      let stream = scratch.mdStreams[messageKey];
      if (!stream) {
        const keys = Object.keys(scratch.mdStreams);
        if (keys.length >= MD_ACCUM_MAX_MESSAGES) delete scratch.mdStreams[keys[0]];
        stream = { parts: [], chars: 0, ...(subagentIdentityFromBody(body) ? { child: true } : {}) };
        scratch.mdStreams[messageKey] = stream;
      }
      if (fragment && stream.chars < MD_ACCUM_MAX_CHARS) {
        stream.parts.push({ index: index == null ? stream.parts.length : index, text: fragment });
        stream.chars += fragment.length;
      }
      // 2.1.325 can deliver an indexed message's pieces out of order (final index 1 BEFORE index
      // 0). Emit only once every index 0..final has arrived, in any order, so the note is the
      // whole message (and dedupes against the Stop text). Unindexed fragments keep the old rule.
      const ordinal = Number.isSafeInteger(index) && index >= 0 ? index : null;
      if (ordinal != null) {
        if (!stream.seen) stream.seen = {};
        stream.seen[ordinal] = true;
      }
      if (body.final === true && ordinal != null) stream.final_index = ordinal;
      if (body.final === false && stream.final_index == null) break; // mid-stream: nothing emitted yet
      if (stream.final_index != null) {
        let n = 0;
        while (n <= stream.final_index && stream.seen?.[n]) n += 1;
        if (n <= stream.final_index) break; // final seen, an earlier index still in flight
      }
      delete scratch.mdStreams[messageKey];
      const full = stream.parts
        .slice()
        .sort((a, b) => a.index - b.index)
        .map((p) => p.text)
        .join('');
      const text = clampBlock(full, CAPS.noteText);
      if (text) events.push({ abs_ms: absMs, kind: 'note', text });
      break;
    }
    case 'Stop': {
      const stopQuery = body.prompt_id || body.promptId || '';
      if (!subagentIdentityFromBody(body) && (!stopQuery || !currentOrigin.query || stopQuery === currentOrigin.query)) {
        // A root message whose final piece arrived but an earlier index never did (dropped hook,
        // 1-based indexes) is flushed as received at its turn's own Stop rather than held forever.
        for (const [key, stream] of Object.entries(scratch.mdStreams || {})) {
          if (stream.child || stream.final_index == null) continue;
          delete scratch.mdStreams[key];
          const text = clampBlock(stream.parts.slice().sort((a, b) => a.index - b.index).map((p) => p.text).join(''), CAPS.noteText);
          if (text) events.push({ abs_ms: absMs, kind: 'note', text });
        }
        const stopOwner = JSON.stringify(JSON.parse(questionKey('')).slice(0,-1));
        for (const key of questionState.pending.keys()) if (JSON.stringify(JSON.parse(key).slice(0,-1)) === stopOwner) questionState.pending.delete(key);
        for (const key of questionState.settled) if (JSON.stringify(JSON.parse(key).slice(0,-1)) === stopOwner) questionState.settled.delete(key);
        currentOrigin.crons = Array.isArray(body.session_crons) && (body.session_id || body.sessionId)
          && (body.transcript_path || body.transcriptPath) ? body.session_crons.filter(c => c && c.id && c.prompt) : [];
        scratch.claude_prompt_origin = currentOrigin;
      }
      events.push({ abs_ms: absMs, kind: 'stop', text: clampBlock(body.last_assistant_message || '', CAPS.stopText) });
      break;
    }
    default:
      break;
  }
  if (effortLevel && name === 'UserPromptSubmit') {
    const meta = effortMeta();
    if (meta) events.push(meta);
  }
  return events;
}

/* ------------------------------------------------------------------- codex */

const CODEX_QUESTION_TOOL = 'request_user_input';
const CODEX_CHILD_OPEN_TOOLS_MAX = 64;

// Keep async identity on the wire: several questions can coexist with each other
// and with a blocking permission. A delivery acknowledgment is never an answer.
// Native rollout readers use the same converter for cold history and closures.
function codexAsyncTransitionsToFeedEvents(transitions) {
  const events = [];
  for (const transition of Array.isArray(transitions) ? transitions : []) {
    const gateId = JSON.stringify([
      transition.session_id, transition.turn_id, transition.call_id, transition.question_index,
    ]);
    const identity = {
      gate_id: gateId, async_question: true, call_id: transition.call_id,
      question_index: transition.question_index, question_turn_id: transition.turn_id,
    };
    const absMs = transition.at;
    if (transition.type === 'opened') {
      const questions = normalizeQuestions([{
        id: gateId, question: transition.question?.title, options: transition.question?.options,
      }]);
      if (questions) events.push({
        abs_ms: absMs, kind: 'gate_open', gate_kind: 'question', ...identity, questions,
      });
    } else if (transition.type === 'answered') {
      const answers = normalizeAnswers({ [gateId]: transition.answer });
      events.push({
        abs_ms: absMs, kind: 'gate_answered', ...identity,
        waited_ms: Math.max(0, absMs - transition.opened_at), ...(answers ? { answers } : {}),
      });
    } else if (transition.type === 'closed') {
      events.push({
        abs_ms: absMs, kind: 'note', ...identity, async_question_closed: true,
        text: transition.reason === 'turn_aborted'
          ? 'Turn cancelled; question closed without an answer.'
          : 'Turn ended; question closed without an answer.',
      });
    }
  }
  return events;
}

function codexChildTurnKey(body) {
  const child = subagentIdentityFromBody(body);
  const parts = [body.session_id, body.turn_id, child && child.id];
  return parts.every((part) => typeof part === 'string' && part.trim())
    ? JSON.stringify(parts) : '';
}

function codexCommandKey(body) {
  const command = body.tool_input && body.tool_input.command;
  // Compare complete raw commands, not truncated register text. Retain only a
  // fixed-size digest in scratch, even for a very large command.
  return typeof command === 'string' && command.length
    ? createHash('sha256').update(command).digest('hex') : '';
}

function codexChildTools(scratch, key) {
  if (!key) return null;
  if (!scratch.codexChildTools || scratch.codexChildTools.key !== key) {
    scratch.codexChildTools = { key, calls: Object.create(null), overflow: false };
  }
  return scratch.codexChildTools;
}


// A successful native update_plan supplies the whole plan; it is not prose inference.
function codexPlanTodoEvent(input, absMs) {
  if (!Array.isArray(input?.plan) || input.plan.length > 500
    || !input.plan.every(step => step && typeof step.step === 'string'
      && ['pending', 'in_progress', 'completed'].includes(step.status))) return null;
  const todo = { abs_ms: absMs, kind: 'todo', total: input.plan.length,
    done: input.plan.filter(step => step.status === 'completed').length };
  const active = input.plan.find(step => step.status === 'in_progress');
  if (active?.step) todo.active = clamp(active.step, CAPS.detail);
  return todo;
}


function codexPlanResultSucceeded(value, explicitSuccess) {
  if (explicitSuccess === false) return false;
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.startsWith('{')) { try { return codexPlanResultSucceeded(JSON.parse(text), explicitSuccess); } catch { return false; } }
    if (/^(?:error|failed|failure)\b/i.test(text)) return false;
    return text === 'Plan updated' || explicitSuccess === true;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return explicitSuccess === true;
  if (value.success === false || value.is_error === true || value.error) return false;
  return value.success === true || value.result === 'Plan updated' || explicitSuccess === true;
}

function normalizeCodexEvent(body, absMs, scratch) {
  const name = rawEventName(body);
  const events = [];
  const toolName = typeof body.tool_name === 'string' ? body.tool_name.trim() : '';
  const isChildEvent = !!subagentIdentityFromBody(body);
  const childTurnKey = codexChildTurnKey(body);
  const toolId = typeof body.tool_use_id === 'string' ? body.tool_use_id : '';
  // Retained independently from blocking gates and ordinary tool activity. Native
  // task_complete, not a Stop hook or a timer result, owns unanswered closure.
  // Hook-carried async cards are opened here only for a LOCAL parent binding (isLocalCodexAsyncBinding):
  // a child, or a binding the attention service rejects opens no card. A remote hook body or an SSH
  // binding opens none here either, but that is no longer a missing card: an SSH task's feed card comes
  // from the attention service's feed pump (codex_async_attention createCodexAsyncFeedPump), read from
  // the remote rollout copy, and it closes on the same native evidence as local — its answer,
  // turn_aborted and task_complete (tests/codex_async_remote_attention.test.js "SSH feed"). Opening a
  // second, hook-carried copy here would only duplicate it. `codexAsyncEligible` is stamped from the
  // task binding by normalizeHookEvent; a caller without a binding (unit tests) is treated as eligible.
  let asyncState = scratch.codexAsyncQuestions;
  const asyncEligible = scratch.codexAsyncEligible !== false && !body.remote_host && !body.host;
  if (!isChildEvent && asyncEligible) {
    if (!asyncState) asyncState = createCodexAsyncQuestionState({ sessionId: body.session_id, chromeParent: scratch.codexChromeParent === true,
      plainReplies: scratch.codexAsyncPlainReplies === true });
    scratch.codexAsyncQuestions = asyncState;
    events.push(...codexAsyncTransitionsToFeedEvents(consumeCodexAsyncHook(asyncState, body, absMs)));
  }
  if ((name === 'Stop' || name === 'SubagentStop') && childTurnKey) {
    // A child that stopped has no running tool call. codex 0.162 sends no PostToolUse for a call whose command the
    // child left running as a background job (the exec cell yielded; the job is served as the child's own background
    // task, lib/codex_background_tasks.js): end those calls at the stop, and drop a late PostToolUse for them
    // (local captures c23/d29: each child's yielded job kept its tool open for good).
    const open = scratch.codexChildTools?.key === childTurnKey && !scratch.codexChildTools.overflow ? scratch.codexChildTools.calls : null;
    for (const [id, call] of Object.entries(open || {})) {
      events.push({ abs_ms: absMs, kind: 'tool_end', name: call.name, detail: call.detail || '', ok: true, ended_at_stop: true });
      const closed = scratch.codexChildStopClosed || (scratch.codexChildStopClosed = []);
      closed.push(id);
      if (closed.length > CODEX_CHILD_OPEN_TOOLS_MAX) closed.shift();
    }
    if (scratch.codexChildTools?.key === childTurnKey) delete scratch.codexChildTools;
    if (scratch.pendingGate?.child_turn === childTurnKey) scratch.pendingGate = null;
  }
  switch (name) {
    case 'SessionStart': {
      const ev = metaIfChanged(scratch, absMs, { model: body.model, cwd: body.cwd || body.workspace_path, remoteHost: body.remote_host });
      if (ev) events.push(ev);
      break;
    }
    case 'UserPromptSubmit': {
      const rawText = typeof body.prompt === 'string' && body.prompt.trim() ? body.prompt : body.prompt_preview || '';
      // ChatGPT for Chrome: the row shows the user's own words, not the injected "# Chrome tabs:"
      // block (the same strip the board preview uses; the whole text when no words follow it).
      const text = codexChromeRequestText(rawText) || rawText;
      if (!text) break;
      // Even malformed/unmatched protocol replies are not new human prompts.
      // Matching above emits only actual answers and leaves all other gates intact.
      if (isCodexAsyncQuestionReply(text)) break;
      // A heartbeat wake: Codex Desktop fires this hook with the envelope (lib/codex_tracker.js
      // codexHeartbeatInstructions; a hook states no content kind). The row is the automation's prompt
      // with the scheduled origin, the row the rollout reader makes of the same message.
      const scheduled = codexHeartbeatInstructions(rawText);
      // Codex steering: input typed into a RUNNING turn is delivered as a prompt hook naming that same turn (codex-tui
      // 0.162: UserPromptSubmit with the current turn_id; native: that turn's own UserMessage, the agent's clock sleep
      // "interrupted by new input"). It continues the turn — its prompt, tools, open calls and clock — and is never a
      // new turn (a CLI async-question answer arrives this way; codex_async_questions.js answers it above).
      const steerTurn = typeof body.turn_id === 'string' ? body.turn_id.trim() : '';
      // (Parent turns only: an identified child turn keeps its own steering rule below.)
      if (!isChildEvent && steerTurn && scratch.lastParentPromptTurnId === steerTurn) break;
      const tools = scratch.codexChildTools;
      const sameChildTurn = !!childTurnKey && tools?.key === childTurnKey;
      const pending = scratch.pendingGate;
      const retainedGate = sameChildTurn && !tools.ambiguousPermission && pending?.kind === 'permission'
        && pending.child_turn === childTurnKey && pending.tool_use_id ? pending : null;
      // A steering prompt in an explicitly identified child turn is not a new
      // execution. Keep only proven permission identity and open-call tracking.
      // Changed/missing identity also defeats same-text prompt echo folding.
      if (tools && !sameChildTurn) wipeScratch(scratch);
      const promptText = newPromptText(scratch, scheduled || text, body.turn_id);
      if (asyncState) scratch.codexAsyncQuestions = asyncState;
      if (sameChildTurn) scratch.codexChildTools = tools;
      if (retainedGate) scratch.pendingGate = { ...retainedGate, retained_across_prompt: true };
      if (!promptText) break; // session-reopen echo of the same prompt — not a new turn
      if (!isChildEvent && typeof body.turn_id === 'string' && body.turn_id.trim()) scratch.lastParentPromptTurnId = body.turn_id.trim();
      events.push({ abs_ms: absMs, kind: 'prompt', text: promptText, full_prompt: scheduled ? null : text.slice(0, 4000),
        prompt_origin: scheduled ? 'native_system' : 'human', ...(scheduled ? { prompt_origin_source: 'native-system-hint' } : {}) });
      // The wake's turn, for its Stop's final text (the next prompt's newPromptText wipes it).
      if (scheduled && !isChildEvent) scratch.codexHeartbeatTurn = steerTurn || true;
      const ev = metaIfChanged(scratch, absMs, { model: body.model, cwd: body.cwd, remoteHost: body.remote_host });
      if (ev) events.push(ev);
      break;
    }
    case 'PreToolUse': {
      const input = body.tool_input && typeof body.tool_input === 'object' ? body.tool_input : null;
      const tools = codexChildTools(scratch, childTurnKey);
      if (tools && toolId && !tools.overflow) {
        if (!Object.hasOwn(tools.calls, toolId) && Object.keys(tools.calls).length >= CODEX_CHILD_OPEN_TOOLS_MAX) {
          // Eviction could make two matching calls falsely appear unique. Once
          // incomplete, inference stays disabled for the rest of this turn.
          tools.overflow = true;
          tools.calls = Object.create(null);
        } else {
          tools.calls[toolId] = { name: toolName, command: codexCommandKey(body), abs_ms: absMs, detail: summarizeToolInput(input) };
        }
      }
      if (toolName === 'update_plan' && toolId && codexPlanTodoEvent(input, absMs)) {
        const calls = scratch.codexPlanCalls || (scratch.codexPlanCalls = new Map());
        calls.set(toolId, { input: JSON.stringify(input.plan), at: absMs });
        while (calls.size > 32) calls.delete(calls.keys().next().value);
      }
      if (toolName === CODEX_QUESTION_TOOL) {
        // The question gate IS a codex tool call: emit the register pair around the gate pair so
        // the activity register shows "asking" while blocked (tool_start here, tool_end at answer).
        const rawQs = input && Array.isArray(input.questions) ? input.questions : null;
        const inferred = rawQs
          ? rawQs.map((q) => (q && typeof q === 'object'
            ? { ...q, __inferred_multi: inferMultiFromQuestionText(q.question) || undefined }
            : q))
          : null;
        const questions = normalizeQuestions(inferred);
        events.push({
          abs_ms: absMs, kind: 'tool_start', name: CODEX_QUESTION_TOOL,
          detail: questions ? `${questions.length} question${questions.length === 1 ? '' : 's'}` : '',
        });
        // Current Codex exposes request_user_input only at the root. A child attempt still emits
        // PreToolUse with agent_id before Codex rejects it and the child relays the question to its
        // parent. Keep that attempt as child register activity, but do not invent a visible child
        // gate or pending-gate state; the later root request carries the real gate lifecycle.
        if (isChildEvent) break;
        const gate = { abs_ms: absMs, kind: 'gate_open', gate_kind: 'question' };
        if (questions) gate.questions = questions;
        events.push(gate);
        scratch.pendingGate = {
          kind: 'question', tool_name: toolName, abs_ms: absMs,
          tool_use_id: typeof body.tool_use_id === 'string' ? body.tool_use_id : '',
        };
        break;
      }
      if (toolName) {
        events.push({ abs_ms: absMs, kind: 'tool_start', name: toolName, detail: summarizeToolInput(input) });
      }
      break;
    }
    case 'PermissionRequest': {
      const input = body.tool_input && typeof body.tool_input === 'object' ? body.tool_input : null;
      const gate = { abs_ms: absMs, kind: 'gate_open', gate_kind: 'permission' };
      const command = input && typeof input.command === 'string' ? clamp(input.command, CAPS.command) : '';
      const justification = input && typeof input.description === 'string' ? clamp(input.description, CAPS.justification) : '';
      if (command) gate.command = command;
      else if (toolName) gate.command = toolName;
      if (justification) gate.justification = justification;
      events.push(gate);
      const previousGate = scratch.pendingGate;
      scratch.pendingGate = { kind: 'permission', tool_name: toolName, abs_ms: absMs };
      const tools = codexChildTools(scratch, childTurnKey);
      if (tools) {
        const commandKey = codexCommandKey(body);
        const matches = !tools.overflow && commandKey
          ? Object.entries(tools.calls).filter(([, call]) => call.name === toolName
            && call.command === commandKey && call.abs_ms <= absMs)
          : [];
        scratch.pendingGate.child_turn = childTurnKey;
        scratch.pendingGate.tool_use_id = toolId || (matches.length === 1 ? matches[0][0] : '');
        if (previousGate?.kind === 'permission' && previousGate.child_turn === childTurnKey
            && !(previousGate.tool_use_id && previousGate.tool_use_id === scratch.pendingGate.tool_use_id)) {
          // The feed currently has one pending-gate slot. Do not let retaining
          // its latest value certify that every overlapping gate was answered.
          tools.ambiguousPermission = true;
        }
      }
      break;
    }
    case 'PostToolUse': {
      const input = body.tool_input && typeof body.tool_input === 'object' ? body.tool_input : null;
      const pending = scratch.pendingGate;
      if (scratch.codexChildTools?.key === childTurnKey && toolId) {
        delete scratch.codexChildTools.calls[toolId];
      }
      if (toolName === CODEX_QUESTION_TOOL) {
        if (isChildEvent) {
          // Register-only counterpart to the root-ineligible child PreToolUse above. Current Codex
          // does not emit this edge for the rejected call, but if it does, it is not a gate answer.
          events.push({ abs_ms: absMs, kind: 'tool_end', name: CODEX_QUESTION_TOOL, detail: '', ok: true });
          break;
        }
        const answered = {
          abs_ms: absMs, kind: 'gate_answered',
          waited_ms: pending && pending.tool_name === toolName ? Math.max(0, absMs - pending.abs_ms) : 0,
        };
        let resp = body.tool_response;
        if (typeof resp === 'string') { try { resp = JSON.parse(resp); } catch { resp = null; } }
        const answers = normalizeAnswers(resp && typeof resp === 'object' ? resp.answers : null);
        if (answers) answered.answers = answers;
        events.push(answered);
        events.push({ abs_ms: absMs, kind: 'tool_end', name: CODEX_QUESTION_TOOL, detail: '', ok: true });
        if (pending && pending.tool_name === toolName) scratch.pendingGate = null;
        break;
      }
      const retainedCallMatches = !pending?.retained_across_prompt
        || (pending.child_turn === childTurnKey && pending.tool_use_id === toolId && absMs >= pending.abs_ms);
      if (pending && pending.kind === 'permission' && pending.tool_name && pending.tool_name === toolName && retainedCallMatches) {
        // The gated tool completed ⇒ the permission was answered (codex emits no resolve hook).
        events.push({ abs_ms: absMs, kind: 'gate_answered', waited_ms: Math.max(0, absMs - pending.abs_ms) });
        scratch.pendingGate = null;
      }
      if (toolName && toolId && scratch.codexChildStopClosed?.includes(toolId)) break; // already ended at its child's stop
      if (toolName) {
        events.push({ abs_ms: absMs, kind: 'tool_end', name: toolName, detail: summarizeToolInput(input), ok: true });
        if (toolName === 'update_plan') {
          const call = scratch.codexPlanCalls?.get(toolId);
          scratch.codexPlanCalls?.delete(toolId);
          const todo = call && absMs >= call.at && JSON.stringify(input?.plan) === call.input
            && codexPlanResultSucceeded(body.tool_response) ? codexPlanTodoEvent(input, absMs) : null;
          if (todo) events.push(todo);
        }
      }
      break;
    }
    case 'Stop': {
      scratch.codexPlanCalls?.clear();
      const finalText = body.last_assistant_message || '';
      // A heartbeat wake's own Stop: its decision block shows as the app shows it, the rollout reader's
      // final text for the same answer (lib/codex_tracker.js codexHeartbeatAnswerText).
      const wake = scratch.codexHeartbeatTurn;
      const stopTurn = typeof body.turn_id === 'string' ? body.turn_id.trim() : '';
      const shown = wake && !isChildEvent && typeof finalText === 'string' && (wake === true || !stopTurn || stopTurn === wake)
        ? codexHeartbeatAnswerText(finalText) : null;
      events.push({ abs_ms: absMs, kind: 'stop', text: clampBlock(shown ?? finalText, CAPS.stopText) });
      break;
    }
    default:
      break; // SubagentStart/SubagentStop carry no per-turn content for the feed
  }
  return events;
}

/* ------------------------------------------------------------------ cursor */

// Native Cursor can deliver two preToolUse copies followed by an ID-less
// beforeShellExecution for the SAME Shell call. The ID-less event borrows a
// start only when exactly one still-open pretool call has the same native
// conversation, generation and full command. Two candidates are ambiguous:
// emit the shell start rather than silently discard real activity.
function cursorShellStart(events, body, absMs, scratch, command, fromPreTool = false) {
  const rawCommand = typeof command === 'string' ? command : '';
  if (!rawCommand.trim()) return;
  const conversation = String(body.conversation_id || body.session_id || '').trim();
  const generation = String(body.generation_id || '').trim();
  const toolUseId = String(body.tool_use_id || '').trim();
  const open = scratch.cursorOpenShellStarts || (scratch.cursorOpenShellStarts = []);
  if (conversation && generation) {
    if (toolUseId) {
      const existing = open.find(row => row.conversation === conversation
        && row.generation === generation && row.toolUseId === toolUseId
        && row.command === rawCommand);
      if (existing) {
        if (fromPreTool) existing.fromPreTool = true;
        return;
      }
      open.push({ conversation, generation, toolUseId, command: rawCommand,
        fromPreTool, claimedByShell: false });
      if (open.length > 128) open.shift(); // overflow only loses dedupe, never a native event
    } else if (!fromPreTool) {
      const candidates = open.filter(row => row.conversation === conversation
        && row.generation === generation && row.command === rawCommand
        && row.fromPreTool && !row.claimedByShell);
      if (candidates.length === 1) {
        candidates[0].claimedByShell = true;
        return;
      }
    }
  }
  events.push({ abs_ms: absMs, kind: 'tool_start', name: 'Shell',
    detail: clamp(rawCommand, CAPS.detail) });
}

function cursorShellFinished(body, scratch) {
  const open = scratch.cursorOpenShellStarts;
  if (!Array.isArray(open) || !open.length) return;
  const conversation = String(body.conversation_id || body.session_id || '').trim();
  const generation = String(body.generation_id || '').trim();
  const toolUseId = String(body.tool_use_id || '').trim();
  const command = body.tool_input?.command;
  if (!conversation || !generation || !toolUseId || typeof command !== 'string') return;
  scratch.cursorOpenShellStarts = open.filter(row => !(row.conversation === conversation
    && row.generation === generation && row.toolUseId === toolUseId
    && row.command === command));
}

// True when `slug` is `base` plus only cursor-agent model-parameter tokens ('-thinking', an effort level,
// '-fast'): the parameterised slug of that same base model (see normalizeCursorEvent deriveMeta).
const CURSOR_MODEL_PARAMETER_TOKENS = new Set(['thinking', 'fast', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
// The cursor-agent 2026.10.16 tool hooks that name the base model id.
const CURSOR_BASE_MODEL_TOOL_HOOKS = new Set(['preToolUse', 'postToolUse', 'postToolUseFailure', 'beforeShellExecution',
  'afterShellExecution', 'beforeReadFile', 'afterFileEdit', 'beforeMCPExecution', 'afterMCPExecution']);
function cursorSlugOfBaseModel(slug, base) {
  if (typeof slug !== 'string' || typeof base !== 'string' || !base || base === 'default' || !slug.startsWith(base + '-')) return false;
  const tokens = slug.slice(base.length + 1).split('-');
  return tokens.length > 0 && tokens.every(token => CURSOR_MODEL_PARAMETER_TOKENS.has(token));
}

function normalizeCursorEvent(body, absMs, scratch) {
  if(!require('./cursor_ide_native_callback_logical_source').ordinaryCursorAttribution(body))return [];
  const name = rawEventName(body);
  const events = [];
  const toolName = typeof body.tool_name === 'string' ? body.tool_name.trim() : '';
  // meta rides EVERY cursor hook body, not only beforeSubmitPrompt: all cursor bodies carry
  // model/cursor_version/workspace_roots (docs/internal/LiveFeedDataInventory.md §4), and Cursor
  // 3.11 stopped firing beforeSubmitPrompt for IDE (Agents window) conversations entirely
  // (recapture round 2026-07-12, engine-log-proven: the cursor.hooks window log shows all 20
  // steps loaded and 44 hooks executed with ZERO beforeSubmitPrompt steps, while cursor-agent CLI
  // 2026.07.09 still fires it) — deriving meta only from the hook that no longer fires there
  // served model/cwd-less rows for every IDE watch.
  //
  // cursor hook bodies carry the workspace as workspace_roots[] and never a `cwd` field
  // (docs/internal/LiveFeedDataInventory.md §4; live-verified 2026-07-12) — body.cwd alone
  // left meta.cwd permanently empty on a channel whose declared folder source is
  // workspace_roots[0] (platforms/cursor-cli manifest header.folder). Real field, real slot,
  // missing wire (V1 fix; locked in tests/live_turn_normalizer.test.js).
  //
  // Model-flap guard: agent bodies alternate between the literal 'default' and the real composer
  // model id (raw-verified in one run: preToolUse model 'default', afterAgentThought model
  // 'cursor-grok-4.5-high') — once a concrete model is seen, 'default' no longer overwrites it,
  // else metaIfChanged would emit a meta flip on every alternation.
  //
  // The meta derivation runs AFTER the switch (deriveMeta below) so beforeSubmitPrompt keeps its
  // historical same-call event order [prompt, meta] — a prompt wipes the scratch (new turn), and
  // meta emitted before it would land pre-wipe and be re-keyed anyway.
  const deriveMeta = () => {
    const workspaceRoot = Array.isArray(body.workspace_roots)
      ? body.workspace_roots.find((r) => typeof r === 'string' && r.trim())
      : '';
    let model = typeof body.model === 'string' ? body.model.trim() : '';
    const child = !!subagentIdentityFromBody(body);
    // 2026-10-17: cursor-agent 2026.10.16 names the BASE model id on its tool hooks (preToolUse, shell and
    // file hooks: 'claude-sonnet-5') and the parameterised slug on its prompt, thought, response and stop
    // hooks ('claude-sonnet-5-thinking-high'). A primary body naming the base of the turn's concrete slug is
    // that same model: keep the slug, so the meta row (served model) and the U10 effort bookkeeping do not
    // flip mid-turn (q3-cancel2 turn 2 served carried -> configured -> carried; R6b's model flicker). Only
    // pure parameter suffixes qualify, so 'gpt-5.6' never collapses into 'gpt-5.6-luna-high'.
    // Parent and child bodies share this scratch, so the slug is the one a PRIMARY body named
    // (cursorPrimaryModel): a parent body is never mapped onto a child's model.
    // Only a TOOL hook's base name is mapped (the shape 10.16 emits); a prompt, thought, response or stop hook
    // naming a base model is a real statement and is never collapsed (review 2026-10-17: a same-text prompt
    // keeps the scratch, so mapping it would hide a genuine switch from 'gpt-5-high' to 'gpt-5').
    if (!child && CURSOR_BASE_MODEL_TOOL_HOOKS.has(name) && cursorSlugOfBaseModel(scratch.cursorPrimaryModel, model)) model = scratch.cursorPrimaryModel;
    else if (model && model !== 'default') {
      scratch.cursorConcreteModel = model;
      if (!child) scratch.cursorPrimaryModel = model;
    } else if (model === 'default' && scratch.cursorConcreteModel) model = scratch.cursorConcreteModel;
    // U10 effort: `model_params` effort/reasoning (lib/live_feed_stats/cursor.js). Sticky within the
    // turn like the concrete model: the CLI states it only on the afterAgentThought twin that also
    // carries model_id, so the twin without model_params must not flip the meta row back and forth.
    // The turn's scratch wipe drops it, so a new turn states its own (or none — the service then
    // keeps the task's last stated effort). Only a PRIMARY body sets it, and it rides only a body
    // that names a model: parent and child bodies share this scratch (and its meta key), so a
    // model-less body (no meta before U10) must not start emitting effort-only meta rows, and a
    // child's row never carries the parent's level (the key still includes it, so a child body
    // emits a meta row exactly when it did before).
    const effort = cursorEffortFromHookBody(body);
    if (effort && !child) scratch.cursorEffort = effort;
    const ev = metaIfChanged(scratch, absMs, {
      model,
      cwd: body.cwd || workspaceRoot,
      remoteHost: body.remote_host || body.host,
      effort: model ? scratch.cursorEffort || '' : '',
    });
    if (ev && child) delete ev.effort;
    if (ev) events.push(ev);
  };
  switch (name) {
    case 'beforeSubmitPrompt': {
      scratch.cursorOpenShellStarts = [];
      const text = typeof body.prompt === 'string' ? body.prompt : '';
      if (text && !isUserRequestInterruptedPreview(text)) {
        const promptText = newPromptText(scratch, text);
        if (promptText) events.push({ abs_ms: absMs, kind: 'prompt', text: promptText, full_prompt: text.slice(0, 4000), prompt_origin: 'human' });
      }
      break;
    }
    case 'preToolUse': {
      if (!toolName) break;
      if (toolName === 'Shell' && typeof body.tool_input?.command === 'string'
        && body.tool_input.command.trim()) {
        cursorShellStart(events, body, absMs, scratch, body.tool_input.command, true);
      } else {
        events.push({ abs_ms: absMs, kind: 'tool_start', name: toolName,
          detail: summarizeToolInput(body.tool_input) });
      }
      break;
    }
    case 'beforeShellExecution': {
      // Native Cursor background Shell calls can omit preToolUse entirely.
      // The actual pre-execution hook still carries the command and precedes
      // the separately observed postToolUse Shell completion.
      cursorShellStart(events, body, absMs, scratch, body.command);
      break;
    }
    case 'postToolUse': {
      if (!toolName) break;
      if (toolName === 'Shell') cursorShellFinished(body, scratch);
      events.push({ abs_ms: absMs, kind: 'tool_end', name: toolName, detail: summarizeToolInput(body.tool_input), ok: true });
      break;
    }
    case 'postToolUseFailure': {
      if (!toolName) break;
      if (toolName === 'Shell') cursorShellFinished(body, scratch);
      events.push({ abs_ms: absMs, kind: 'tool_end', name: toolName, detail: summarizeToolInput(body.tool_input), ok: false });
      break;
    }
    case 'afterAgentResponse': {
      // 2b (cursor-cli notes): the agent's mid-turn chat message → note. Field name is not carried
      // by any committed recording (production shape) — read the plausible candidates defensively;
      // Phase-3 confirms the exact field against a real capture.
      const text = clampBlock(body.text || body.response || body.message || '', CAPS.noteText);
      if (text) events.push({ abs_ms: absMs, kind: 'note', text });
      break;
    }
    case 'afterAgentThought': {
      // 2b (cursor-cli): the model's mid-turn reasoning → note (the feed has no distinct "thought"
      // kind; pipeline-ui-writeup groups thoughts under `note`). afterAgentThought is a reliable
      // conversation-lifecycle hook (fires even when the per-tool hooks don't). Phase 3 pinned the
      // body field: `text` carried 100% across all runs (findings1 §3); fallbacks kept defensively.
      const text = clampBlock(body.text || body.thought || body.message || body.response || '', CAPS.noteText);
      if (!text) break;
      // Double-fire dedupe (Phase-3 cursor findings1 §3): cursor emits each thought TWICE (one
      // body with model_id+model_params, one without — identical text at ~identical t), which
      // rendered duplicate note pairs. Same text within the window ⇒ the same thought, one note.
      const last = scratch.lastThoughtNote;
      if (last && last.text === text && Math.abs(absMs - last.abs_ms) <= CURSOR_THOUGHT_DEDUPE_MS) break;
      scratch.lastThoughtNote = { text, abs_ms: absMs };
      events.push({ abs_ms: absMs, kind: 'note', text });
      break;
    }
    case 'afterFileEdit': {
      // 2b (cursor-cli): a completed file edit → an ENDS-ONLY tool_end register event (there is no
      // paired preToolUse for afterFileEdit; the grouping reducer handles a start_t-less end, same
      // as claude's ends-only tool_end). ok:true — a failed edit arrives via postToolUseFailure.
      const filePath = typeof body.file_path === 'string' ? body.file_path : (typeof body.path === 'string' ? body.path : '');
      const name = toolName || 'Edit';
      events.push({ abs_ms: absMs, kind: 'tool_end', name, detail: clamp(filePath, CAPS.detail), ok: true });
      break;
    }
    case 'stop': {
      scratch.cursorOpenShellStarts = [];
      // Cursor's stop is per-GENERATION (continuations may follow) and carries no assistant text.
      events.push({ abs_ms: absMs, kind: 'stop', text: '' });
      break;
    }
    default:
      break; // sessionStart/sessionEnd/subagentStart/subagentStop: no per-turn feed content
  }
  deriveMeta();
  return events;
}

/* -------------------------------------------------------------- gemini/agy */

// agy hook bodies carry fields both flat and under body.payload — read either.
function agyField(body, key) {
  if (body && body[key] !== undefined) return body[key];
  const payload = body && body.payload && typeof body.payload === 'object' ? body.payload : null;
  return payload ? payload[key] : undefined;
}

function stripUserRequestXml(text) {
  let one = String(text || '');
  const matches = [...one.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi)];
  if (matches.length) one = matches.map((m) => m[1] || '').join(' ');
  one = one.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ');
  one = one.replace(/<[^>]+>/g, ' ');
  return one.replace(/\s+/g, ' ').trim();
}

// The conversation-DB permission channel's request (lib/agy_app_signal_channel.js
// agyAppSignalToGeminiHookBody): the waiting native step, the gated tool and its target, as the
// reader named them. null for a body that names no request (a recording made before the fields
// existed opens no gate, exactly as before).
function agyPermissionRequest(body) {
  const tool = typeof body.agy_permission_tool === 'string' ? body.agy_permission_tool.trim() : '';
  const detail = typeof body.agy_permission_detail === 'string' ? body.agy_permission_detail.trim() : '';
  if (!tool && !detail) return null;
  return {
    tool,
    detail,
    command: clamp(tool && detail ? `${tool}: ${detail}` : tool || detail, CAPS.command),
    step: agyPermissionNumber(body.agy_permission_step_index),
    sub: agyPermissionNumber(body.agy_permission_sub_step_index),
    episode: typeof body.agy_permission_episode_id === 'string' ? body.agy_permission_episode_id.trim() : '',
  };
}

function agyPermissionNumber(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// One episode per open permission gate: a same-step repeat (a second reader, or the WAL scan before
// its SQLite row) is the open gate, unless the source names another episode or sub-step. A request
// without a step is the open gate when it names the same tool and target.
function agySamePermissionGate(pending, request) {
  if (pending.episode && request.episode) return pending.episode === request.episode;
  if (pending.stepIdx != null && request.step != null) {
    return pending.stepIdx === request.step && (pending.sub == null || request.sub == null || pending.sub === request.sub);
  }
  return pending.tool === request.tool && pending.detail === request.detail;
}

// The channel's close names the step (and episode) it resolved; a close for another gate (a late
// answer of an earlier step) leaves the open gate open, as the hook store does
// (gemini_hook_store isForeignAgyPermissionClose). A close without a step keeps the legacy close.
function agyForeignPermissionClose(pending, body) {
  const step = agyPermissionNumber(body.agy_permission_step_index);
  const episode = typeof body.agy_permission_episode_id === 'string' ? body.agy_permission_episode_id.trim() : '';
  if (pending.episode && episode) return pending.episode !== episode;
  return pending.stepIdx != null && step != null && pending.stepIdx !== step;
}

function agyPermissionAnswered(pending, absMs) {
  const answered = { abs_ms: absMs, kind: 'gate_answered', waited_ms: Math.max(0, absMs - pending.abs_ms) };
  if (pending.stepIdx != null) answered.agy_native_step_index = pending.stepIdx;
  if (pending.episode) answered.agy_permission_episode_id = pending.episode;
  return answered;
}

function agyToolDetail(toolCall) {
  const args = toolCall && typeof toolCall.args === 'object' && toolCall.args ? toolCall.args : {};
  const summary = toolCall && (toolCall.toolSummary || toolCall.toolAction);
  if (typeof summary === 'string' && summary.trim()) return clamp(summary, CAPS.detail);
  return summarizeToolInput(args);
}

// The hook process's own stamped wall clock (lib/gemini_hook_script.js), or null. Every layer that
// states it must agree, and the producer label must be the hook process's; a partial, aliased or
// mislabelled stamp is no clock at all (the receipt clock then stays the only one).
function agyHookSourceClockMs(body) {
  const layers = [body, body && body.payload].filter((v, i, a) => v && typeof v === 'object' && !Array.isArray(v) && a.indexOf(v) === i);
  const clocks = layers.filter(v => Object.hasOwn(v, 'agy_hook_source_observed_ms')).map(v => v.agy_hook_source_observed_ms);
  const sources = layers.filter(v => Object.hasOwn(v, 'agy_hook_clock_source')).map(v => v.agy_hook_clock_source);
  if (!clocks.length || !sources.length) return null;
  if (!clocks.every(v => Number.isSafeInteger(v) && v > 0 && v === clocks[0])) return null;
  if (!sources.every(v => v === 'hook-process-wall-clock')) return null;
  return clocks[0];
}

/**
 * A transcript-delivered AGY prompt (the tail adapter appends it straight to the ring) resets the
 * turn without passing through this normalizer, so the scratch still holds the previous turn's meta
 * key and the new turn's identical hook modelName would be deduped away. Forget that key, then
 * restate the level from the given own native hook body of the NEW turn (null: none received yet,
 * the next own PreInvocation states it). Returns the meta event or null.
 */
function restateAgyTurnMeta(scratch, body, absMs) {
  if (!scratch || typeof scratch !== 'object') return null;
  delete scratch.metaKey;
  if (!body || typeof body !== 'object') return null;
  const model = agyField(body, 'modelName');
  if (typeof model !== 'string' || !model.trim()) return null;
  const workspacePaths = agyField(body, 'workspacePaths');
  const cwd = Array.isArray(workspacePaths) && typeof workspacePaths[0] === 'string' ? workspacePaths[0] : body.cwd;
  return metaIfChanged(scratch, absMs, { model, cwd, remoteHost: body.remote_host, effort: effortFromAgyModel(model) });
}

function normalizeGeminiEvent(body, absMs, scratch) {
  const name = rawEventName(body);
  const events = [];
  const model = agyField(body, 'modelName') || body.model;
  const workspacePaths = agyField(body, 'workspacePaths');
  const cwd = Array.isArray(workspacePaths) && typeof workspacePaths[0] === 'string' ? workspacePaths[0] : body.cwd;
  const toolCall = agyField(body, 'toolCall');
  const nativeCallNames = [body,body.payload].filter(layer=>layer && typeof layer==='object'
    && Object.hasOwn(layer,'toolCall') && layer.toolCall != null)
    .map(layer=>layer.toolCall && typeof layer.toolCall==='object' && !Array.isArray(layer.toolCall)
      && typeof layer.toolCall.name==='string' ? layer.toolCall.name.trim() : null);
  const nativeCallNamesAgree = nativeCallNames.every(value=>value && value===nativeCallNames[0]);
  if (['PreToolUse','PostToolUse'].includes(name) && !nativeCallNamesAgree) return events;
  const stepValues = [body, body.payload, body.toolCall, body.payload?.toolCall]
    .filter(value => value && typeof value === 'object' && !Array.isArray(value))
    .flatMap(value => ['stepIdx','step_index'].filter(key => Object.hasOwn(value,key)).map(key => value[key]));
  const stepAliasesValid = stepValues.every(value => Number.isSafeInteger(value) && value >= 0 && value === stepValues[0]);
  const stepIdx = stepValues.length && stepAliasesValid ? stepValues[0] : null;
  if (['PreToolUse','PostToolUse'].includes(name) && stepValues.length && !stepAliasesValid) return events;
  switch (name) {
    case 'UserPromptSubmit':
    case 'PreInvocation': {
      // agy-cli hooks carry NO prompt today; gemini-cli legacy bodies may (XML-wrapped).
      const rawPrompt = body.prompt || body.prompt_preview || agyField(body, 'prompt') || '';
      if (typeof rawPrompt === 'string' && rawPrompt.trim()) {
        const text = newPromptText(scratch, stripUserRequestXml(rawPrompt));
        if (text) events.push({ abs_ms: absMs, kind: 'prompt', text, full_prompt: stripUserRequestXml(rawPrompt).slice(0, 4000), prompt_origin: 'human' });
      }
      // U10: agy states effort only as the model id's level suffix (lib/live_feed_stats/agy.js);
      // `-tiered` and suffix-less ids state none.
      const ev = metaIfChanged(scratch, absMs, {
        model, cwd, remoteHost: body.remote_host, effort: effortFromAgyModel(model),
      });
      if (ev) events.push(ev);
      break;
    }
    case 'PreToolUse': {
      if (!toolCall || typeof toolCall !== 'object') break;
      const toolName = String(toolCall.name || '').trim();
      if (!toolName) break;
      if (toolName === 'ask_question') {
        const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};
        const questions = normalizeQuestions(Array.isArray(args.questions) ? args.questions : null);
        events.push({
          abs_ms: absMs, kind: 'tool_start', name: toolName,
          detail: questions ? `${questions.length} question${questions.length === 1 ? '' : 's'}` : '',
        });
        const gate = { abs_ms: absMs, kind: 'gate_open', gate_kind: 'question' };
        if (questions) gate.questions = questions;
        events.push(gate);
        scratch.pendingGate = { kind: 'question', tool_name: toolName, abs_ms: absMs, stepIdx, native_step_invalid: !stepAliasesValid };
        break;
      }
      // A permission-GATED PreToolUse also fires when the tool is auto-approved — hooks alone
      // cannot tell (transcript tail can, 2b), so no gate_open here; the register still shows it.
      events.push({ abs_ms: absMs, kind: 'tool_start', name: toolName, detail: agyToolDetail(toolCall) });
      if (stepIdx != null) scratch.openSteps = { ...(scratch.openSteps || {}), [stepIdx]: { name: toolName, detail: agyToolDetail(toolCall) } };
      break;
    }
    case 'Notification': {
      // A permission wait from the conversation-DB channel: the reader's permission_requested for a
      // native step WAITING on the user, carrying the gated tool and its target. Served as the open
      // permission gate with its identity (native step, browser sub-step, episode) and request body.
      if (body.agy_permission_pending !== true || body.notification_type !== 'ToolPermission') break;
      // An AGY CLI 1.5.14 queued child step names no gate kind until its own tool does (lib/agy_cli_approval_queue.js):
      // the store taps it again, unflagged, once it is a permission.
      if (body.agy_permission_awaits_own_tool === true) break;
      const request = agyPermissionRequest(body);
      if (!request) break;
      const pending = scratch.pendingGate;
      if (pending && pending.kind === 'permission' && agySamePermissionGate(pending, request)) {
        if (pending.stepIdx == null && request.step != null) pending.stepIdx = request.step;
        if (!pending.episode && request.episode) pending.episode = request.episode;
        break;
      }
      const gate = { abs_ms: absMs, kind: 'gate_open', gate_kind: 'permission', command: request.command };
      if (request.tool) gate.tool_name = request.tool;
      if (request.step != null) gate.agy_native_step_index = request.step;
      if (request.sub != null) gate.agy_permission_sub_step_index = request.sub;
      if (request.episode) gate.agy_permission_episode_id = request.episode;
      events.push(gate);
      scratch.pendingGate = { kind: 'permission', abs_ms: absMs, tool: request.tool, detail: request.detail,
        stepIdx: request.step, sub: request.sub, episode: request.episode };
      break;
    }
    case 'PostToolUse': {
      const err = agyField(body, 'error');
      const failed = typeof err === 'string' && err.trim().length > 0;
      const pending = scratch.pendingGate;
      const echoName = nativeCallNames[0] || '';
      if (body.agy_permission_pending === false && !nativeCallNames.length) {
        // The channel's close of a permission gate (approved, denied, or the row left WAITING).
        if (pending && pending.kind === 'permission' && !agyForeignPermissionClose(pending, body)) {
          events.push(agyPermissionAnswered(pending, absMs));
          scratch.pendingGate = null;
        }
        break;
      }
      if (pending && pending.kind === 'permission' && pending.stepIdx != null && stepIdx === pending.stepIdx) {
        // The gated step's own tool result: the wait is over even if the channel's close was not read.
        events.push(agyPermissionAnswered(pending, absMs));
        scratch.pendingGate = null;
      }
      if (pending && pending.kind === 'question' && stepAliasesValid && !pending.native_step_invalid && (pending.stepIdx != null
        ? stepIdx === pending.stepIdx && (!echoName || echoName === 'ask_question')
        : stepIdx == null && echoName === 'ask_question')) {
        // Answers are transcript-only for agy (A1:/A2:/… lines) — waited_ms is what hooks know.
        events.push({ abs_ms: absMs, kind: 'gate_answered', waited_ms: Math.max(0, absMs - pending.abs_ms) });
        events.push({ abs_ms: absMs, kind: 'tool_end', name: 'ask_question', detail: '', ok: !failed });
        scratch.pendingGate = null;
        break;
      }
      const open = stepIdx != null && scratch.openSteps ? scratch.openSteps[stepIdx] : null;
      if (open) {
        events.push({ abs_ms: absMs, kind: 'tool_end', name: open.name, detail: open.detail, ok: !failed });
        const next = { ...scratch.openSteps };
        delete next[stepIdx];
        scratch.openSteps = next;
        break;
      }
      if (echoName) {
        events.push({ abs_ms: absMs, kind: 'tool_end', name: echoName, detail: agyToolDetail(toolCall), ok: !failed });
      }
      // toolCall:null with no tracked open step = a lifecycle ping — nothing to render.
      break;
    }
    case 'Stop': {
      // agy emits per-invocation Stops (a turn can carry several); no assistant text in hooks.
      const stop = { abs_ms: absMs, kind: 'stop', text: '' };
      // The current hook script stamps its own wall clock once, before forwarding/retries. Keep
      // that source-host observation beside the receipt clock (abs_ms stays the ordering clock):
      // the served AGY turn duration ends at it, so an independent reader of the same stamped
      // hook-debug PAYLOAD reproduces the value exactly. Unstamped (older script) Stops carry none.
      const sourceClock = agyHookSourceClockMs(body);
      if (sourceClock != null) stop.agy_hook_source_observed_ms = sourceClock;
      events.push(stop);
      break;
    }
    default:
      break; // PostInvocation and gemini legacy lifecycle events carry no feed content
  }
  // Native step indices join hook tools/gates to the transcript's USER_INPUT
  // segment. Do not infer a step from null, a string, or an arrival timestamp.
  const indices = [body, body.payload, toolCall].filter(v => v && typeof v === 'object')
    .filter(v => Object.hasOwn(v, 'stepIdx')).map(v => v.stepIdx);
  if (indices.length && indices.every(v => Number.isSafeInteger(v) && v >= 0 && v === indices[0])) {
    for (const event of events) event.agy_native_step_index = indices[0];
  }
  return events;
}

/* ---------------------------------------------------------------- dispatch */

const PROVIDER_NORMALIZERS = Object.freeze({
  claude: normalizeClaudeEvent,
  codex: normalizeCodexEvent,
  cursor: normalizeCursorEvent,
  gemini: normalizeGeminiEvent,
});

/**
 * Child identity exposed directly on a hook body. Empty ids are ignored; callers should omit the
 * disclosure rather than invent a child. Codex uses agent_id/agent_type, while Cursor uses
 * subagent_id/subagent_type. Claude lifecycle hooks can carry either shape.
 *
 * PHANTOM-CHILD GUARD (merge blocker): a cursor_ide root `stop` hook stamps
 * `subagent_id == conversation_id == parent_conversation_id` — the PARENT reporting itself, not a
 * real child (verified against real bytes on cursor_ide/happy-path/baseline AND every cursor_ide
 * sub-agent slot: the phantom is the ONLY id == conversation-id shape; genuine children carry
 * `subagentStart`/`subagentStop` with `subagent_id != conversation_id`). Dropping any identity
 * whose child id equals the body's own conversation/parent-conversation id kills ONLY the phantom:
 * real cursor children never collide, and codex/claude bodies carry no conversation_id at all
 * (verified: zero conversation-id fields → guard strictly inert for them). Placed here at the
 * single identity-normalization layer so BOTH consumers — normalizeHookEvent's agent_id stamping
 * and live_feed_service's observeSubagent — inherit it.
 */
function subagentIdentityFromBody(body) {
  const b = body && typeof body === 'object' ? body : {};
  const id = String(b.agent_id || b.subagent_id || b.subagentId || '').trim();
  if (!id) return null;
  const convId = String(b.conversation_id || b.conversationId || '').trim();
  const parentConvId = String(b.parent_conversation_id || b.parentConversationId || '').trim();
  if (id === convId || id === parentConvId) return null; // phantom: parent reporting itself
  const type = String(b.agent_type || b.subagent_type || b.subagentType || '').trim();
  const nativeName = String(b.nickname || b.agent_name || b.subagent_name || '').trim();
  const name = nativeName || type;
  // A role placeholder (Codex hooks carry only agent_type:'default') is a display fallback, not
  // a native name: the ring must not let it replace a nickname read from the child's own source.
  return name && !nativeName ? { id, type, name, name_from_type: true } : { id, type, name };
}

/**
 * Normalize ONE raw hook-tap event into zero-or-more LiveTurnEvents (without seq/t — the ring
 * assigns those; events carry abs_ms).
 *
 * @param {string} provider  hook_event_log provider key: claude | codex | cursor | gemini
 * @param {{t_ms?: number, t_iso?: string, body?: object}} rawEvent  a hookEventLog.since() row
 * @param {{state?: object}} ctx  per-task-turn scratch state owned by the ring entry
 *   (pending gate, open agy steps, last meta key). Cleared by the ring on turn reset.
 * @returns {object[]} LiveTurnEvents (kind ∈ LIVE_TURN_EVENT_KINDS, each with abs_ms)
 */
function normalizeHookEvent(provider, rawEvent, ctx = {}) {
  const fn = PROVIDER_NORMALIZERS[provider];
  if (!fn) return [];
  const raw = rawEvent && typeof rawEvent === 'object' ? rawEvent : {};
  const body = raw.body && typeof raw.body === 'object' ? raw.body : {};
  const absMs = Number.isFinite(raw.t_ms) ? raw.t_ms : Date.parse(raw.t_iso || '') || Date.now();
  const scratch = ctx.state && typeof ctx.state === 'object' ? ctx.state : {};
  if (ctx.tracking !== undefined) {
    const chrome = ctx.tracking?.surface === 'chrome' || ctx.tracking?.codex_originator === CODEX_CHROME_ASYNC_ORIGINATOR;
    scratch.codexAsyncEligible = isLocalCodexAsyncBinding(ctx.tracking) &&
      (!chrome || isCodexChromeAsyncHookForWatch(ctx.tracking, body));
    scratch.codexChromeParent = chrome && scratch.codexAsyncEligible;
    // The local Codex CLI answers an async question with a plain same-turn message (codex_async_questions.js).
    scratch.codexAsyncPlainReplies = ctx.tracking?.surface === 'cli' && scratch.codexAsyncEligible;
  }
  try {
    const events = fn(body, absMs, scratch, ctx) || [];
    const child = subagentIdentityFromBody(body);
    if (!child) return events;
    return events.map((event) => ({
      ...event,
      agent_id: child.id,
      ...(child.name ? { agent_name: child.name } : {}),
      ...(child.type ? { agent_type: child.type } : {}),
    }));
  } catch {
    return []; // a malformed body must never break the feed
  }
}

/* --------------------------------------------------- watch identity + tier */

/**
 * Which hook_event_log provider slice a watch reads. '' = no raw hook flow (lifecycle-only
 * platforms: cowork audit, browser chat, process/notification watches).
 */
function providerLogKey(wt) {
  if (!wt || typeof wt !== 'object') return '';
  if (wt.kind === 'cursor') return 'cursor';
  if (wt.kind !== 'ide_agent') return '';
  const p = wt.provider;
  // Claude Code Desktop Cloud runs on Anthropic's machines. Its local observer is
  // native Accessibility, so unrelated local Claude hooks must never enter this feed.
  if (p === 'claude' && wt.surface === 'claude-code-desktop-cloud'
    && wt.execution_mode === 'cloud') return '';
  if (p === 'claude') return 'claude';
  // Codex Desktop Cloud runs on a remote host; local Codex hooks with its id are not its events.
  if (p === 'codex' && (wt.surface === 'codex-desktop-cloud' || wt.execution_mode === 'cloud')) return '';
  // ChatGPT Work runs Codex but fires no hooks, so it has no raw hook slice: its feed comes from
  // the rollout (lib/live_feed_work_rollout.js). The watch is recognized by its link-time stamp.
  if (p === 'codex') return isChatGptWorkWatch(wt) ? '' : 'codex';
  if (p === 'gemini' || p === 'gemini_cli') return 'gemini';
  // claude_cowork (audit-tail adapter), grok (session-tail adapter — the fake-HOME shim keeps the
  // vendor-bug claude/cursor taps quiet, so no grok bytes ride the raw hook log), and anything
  // unknown: no raw hook slice.
  return '';
}

function lc(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

// The stock picker can link a just-created rollout by its filename before the
// first hook supplies the UUID. Admit that alias only beside its exact own
// rollout path; extracting an arbitrary trailing UUID would mix roots/segments.
// Keep the watch untouched: archives, served session_key and recording digests
// still identify the actual picker binding.
//
// SSH tracking was removed: an SSH watch has no rollout alias (nativeRawSourceMatchesWatch then refuses it).
function codexRolloutAliasId(wt, wantedPaths, nativePaths) {
  const source = wt.source || 'local';
  if (wt.kind !== 'ide_agent' || wt.provider !== 'codex' || source !== 'local'
    || wt.execution_mode === 'cloud' || wt.surface === 'codex-desktop-cloud'
    || isChatGptWorkOriginator(wt.codex_originator) || wantedPaths.length !== 1
    || !nativePaths.length || nativePaths.some(value => value !== wantedPaths[0])) return '';
  if (source === 'local' && (wt.host || wt.remote_host)) return '';
  const alias = wt.session_id;
  const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
  if (typeof alias !== 'string' || !new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-${uuid}(?:_${uuid})?$`, 'i').test(alias)) return '';
  const transcript = wantedPaths[0];
  try {
    if (!path.isAbsolute(transcript) || assertAllowedCodexTranscriptPath(transcript) !== transcript
      || path.basename(transcript) !== `${alias}.jsonl`) return '';
  } catch { return ''; }
  const parsed = parseCodexRolloutName(alias);
  return parsed?.thread_id || '';
}

// A transcript is a legacy fallback, not authority to override a stated foreign
// native identity. AGY additionally states envelope aliases in payload; other
// providers use top-level hook identities, not IDs in tool inputs or outputs.
function nativeRawSourceMatchesWatch(provider, body, wt) {
  const layers = [body];
  if (provider === 'gemini' && Object.hasOwn(body, 'payload')) {
    if (!body.payload || typeof body.payload !== 'object' || Array.isArray(body.payload)) return false;
    layers.push(body.payload);
  }
  const ids = provider === 'gemini' || provider === 'cursor'
    ? ['conversationId', 'conversation_id', 'session_id', 'sessionId'] : ['session_id', 'sessionId'];
  const paths = ['transcriptPath', 'transcript_path'];
  const values = (objects, keys, valid, watchDefaults = false) => {
    const result = [];
    for (const object of objects) for (const key of keys) {
      if (!Object.hasOwn(object, key)) continue;
      // Normalized watches carry empty optional aliases; they state no identity.
      // Native ID aliases stay strict; nullable transcript slots state no path.
      if (watchDefaults && (object[key] == null || object[key] === '')) continue;
      if (!valid(object[key])) return null;
      result.push(object[key].trim());
    }
    return result;
  };
  const validId = value => typeof value === 'string'
    && !/[\0\r\n]/.test(value) && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(value.trim());
  const validPath = value => typeof value === 'string' && !!value.trim() && !/[\0\r\n]/.test(value);
  let wantedIds = values([wt], ids, validId, true);
  let nativeIds = values(layers, ids, validId);
  const wantedPaths = values([wt], paths, validPath, true);
  const nativePaths = values(layers, paths, validPath, true);
  if (!wantedIds || !nativeIds || !wantedPaths || !nativePaths) return false;
  // SSH tracking was removed: an SSH Codex watch's rollout alias is refused.
  if (provider === 'codex' && wt.source === 'ssh' && wantedIds.some(value => value.startsWith('rollout-'))) return false;
  if (provider === 'codex' && ['local'].includes(wt.source || 'local')
    && wantedIds.some(value => value.startsWith('rollout-'))) {
    const canonical = codexRolloutAliasId(wt, [...new Set(wantedPaths)], nativePaths);
    if (!canonical) return false;
    for (const object of [wt, ...layers]) for (const key of ['thread_id', 'threadId']) {
      if (Object.hasOwn(object, key) && object[key] != null && object[key] !== ''
        && (typeof object[key] !== 'string' || object[key].toLowerCase() !== canonical)) return false;
    }
    wantedIds = wantedIds.map(value => value === wt.session_id ? canonical : value);
  }
  const agree = (items, folded = false) => !items.length
    || items.every(value => (folded ? value.toLowerCase() : value)
      === (folded ? items[0].toLowerCase() : items[0]));
  if (!agree(wantedIds, true) || !agree(nativeIds, true)
    || !agree(wantedPaths) || !agree(nativePaths)) return false;
  const source = wt.source || 'local';
  if (!['local', 'ssh'].includes(source)) return false;
  for (const object of layers) if (Object.hasOwn(object, 'source')) {
    const nativeSource = object.source;
    // Native source can be a vendor role (startup/resume/etc.) rather than
    // execution provenance. Only local/ssh states transport provenance;
    // other nonempty strings never provide the required SSH host.
    if (nativeSource === 'local' || nativeSource === 'ssh') {
      if (nativeSource !== source) return false;
    } else if (typeof nativeSource !== 'string' || !nativeSource.trim()
      || /[\0\r\n]/.test(nativeSource)) return false;
  }
  const hostValues = objects => {
    const result = [];
    for (const object of objects) for (const key of ['host', 'remote_host']) {
      if (!Object.hasOwn(object, key) || object[key] == null || object[key] === '') continue;
      if (typeof object[key] !== 'string' || !object[key].trim()
        || /[\0\r\n]/.test(object[key])) return null;
      result.push(object[key].trim().toLowerCase());
    }
    return result;
  };
  const wantedHosts = hostValues([wt]), nativeHosts = hostValues(layers);
  if (!wantedHosts || !nativeHosts || !agree(wantedHosts) || !agree(nativeHosts)) return false;
  if (source === 'local' && (wantedHosts.length || nativeHosts.length)) return false;
  if (source === 'ssh' && (!wantedHosts.length || !nativeHosts.length
    || nativeHosts.some(value => value !== wantedHosts[0]))) return false;
  // A parent hook may describe its child's rollout path. Exact native IDs and
  // host provenance decide that wrapper; paths only identify ID-less legacy rows.
  if (nativeIds.length) return !!wantedIds.length
    && nativeIds[0].toLowerCase() === wantedIds[0].toLowerCase();
  return !!wantedPaths.length && !!nativePaths.length && wantedPaths[0] === nativePaths[0];
}

/**
 * Does this raw hook body belong to the task's watch identity? (session/transcript/conversation
 * match + host discipline). Used to filter a provider's hook_event_log slice down to one task.
 */
function rawEventMatchesWatch(provider, body, wt) {
  if (!body || typeof body !== 'object' || !wt || typeof wt !== 'object') return false;
  if (!['gemini', 'cursor', 'claude', 'codex'].includes(provider)) return false;
  return nativeRawSourceMatchesWatch(provider, body, wt);
}

// Native PermissionRequest suggestions are proposals, not installed policy or an answer.
// Retain only the measured addRules shape, bounded independently of arbitrary hook metadata.
function normalizeClaudePermissionSuggestions(value) {
  if (!Array.isArray(value) || value.length > 8) return [];
  const plain = (v, keys) => v && typeof v === 'object' && !Array.isArray(v)
    && [Object.prototype, null].includes(Object.getPrototypeOf(v))
    && Object.entries(Object.getOwnPropertyDescriptors(v)).every(([k, d]) => keys.includes(k) && 'value' in d);
  let rules = 0, chars = 0;
  const out = [];
  for (const suggestion of value) {
    if (!plain(suggestion, ['type', 'behavior', 'destination', 'rules'])
      || suggestion.type !== 'addRules' || !['allow', 'ask', 'deny'].includes(suggestion.behavior)
      || !['localSettings', 'projectSettings', 'userSettings', 'session'].includes(suggestion.destination)
      || !Array.isArray(suggestion.rules) || !suggestion.rules.length) return [];
    const entries = [];
    for (const rule of suggestion.rules) {
      if (!plain(rule, ['toolName', 'ruleContent']) || typeof rule.toolName !== 'string'
        || !rule.toolName.trim() || rule.toolName.length > 120
        || Object.hasOwn(rule, 'ruleContent') && (typeof rule.ruleContent !== 'string' || rule.ruleContent.length > 2048)) return [];
      chars += rule.toolName.length + (rule.ruleContent || '').length;
      if (++rules > 32 || chars > 8000) return [];
      entries.push({ toolName: rule.toolName, ...(Object.hasOwn(rule, 'ruleContent') ? { ruleContent: rule.ruleContent } : {}) });
    }
    out.push({ type: 'addRules', behavior: suggestion.behavior, destination: suggestion.destination, rules: entries });
  }
  return out;
}

/**
 * The tier this watch's live feed serves TODAY (probe expectation ceiling, §Tiers):
 * the highest rung whose REQUIREMENTS the wired hook sources fully meet. tier>=1 means "expect a
 * register" (tool_start + tool_end pairs) — that is what tier-aware consumers key on.
 *
 *  - codex  → 3: register pairs + structured question payloads + stop text, all hook-carried.
 *  - gemini → 3: register pairs for content-bearing toolCalls + FULL ask_question payload in the
 *           PreToolUse hook body (verified in the committed agy-cli complex-question recording).
 *  - cursor → 2: per-tool hooks (register, T1; fire-reliability caveat documented) PLUS the 2b
 *           afterAgentResponse/-Thought notes (T2, reliable lifecycle hooks). Structured question
 *           payloads flow best-effort via the 2b store.db/transcript pull adapter (above the rung,
 *           delayed — see cursor_live_question_adapter.js), so they ship as events but do not
 *           promote the strict rung to 3 (unlike codex/gemini whose question payloads ride hooks).
 *  - claude → 3 (Phase 2b): the PreToolUse/MessageDisplay/PostToolUseFailure profile adds landed
 *           (signal_registry claude hookCatalog.captured), so the register (tool_start+tool_end) and
 *           notes are now hook-carried — completing every rung: T1 register, T2 note+todo (TodoWrite),
 *           T3 the FULL AskUserQuestion payload (explicit multiSelect + option descriptions) that
 *           already flowed. Matches codex/gemini: the provider's structured-question capability is the
 *           ceiling, present whenever a question occurs (the register-grade gate only cares tier>=1).
 *  - cowork → 3 WHEN an audit is attached (audit_path linked): the 2b audit-tail adapter
 *           (lib/cowork_live_adapter.js) serves register pairs + FULL AskUserQuestion payloads +
 *           stop text, all T3-class. UNLINKED (no audit_path) → 0: honest degradation, the audit is
 *           cowork's only channel, so no attach means lifecycle-only. Attachment is the recorded
 *           LINKAGE fact (audit_path), not optimism — a failed read still fails safe to the ring.
 *  - grok   → 2 WHEN a session dir is attached (session_dir linked — the link path always stamps
 *           it): the R2c session-tail adapter (lib/grok_live_adapter.js) serves register pairs
 *           (names only — events.jsonl carries no args), kind-level gate rows and stop text from
 *           the LIVE events.jsonl, PLUS (L5 T2 upgrade) prompt + note rows from a second live
 *           tail on updates.jsonl — its incremental message-boundary flush was re-verified live
 *           2026-07-12 (headless/ACP/TUI on 0.2.93), superseding the R2a "turn-end flush" claim
 *           that had capped grok at rung 1. The T2-via-native-hooks route was probed the same
 *           day and is DEAD in 0.2.93 (no hook event carries assistant text). T3 stays blocked
 *           (question payloads are RPC-only). session_dir-less → 0 (belt-and-suspenders;
 *           unreachable via the link path).
 *  - browser → 0 by default (lifecycle only — Orchestra does not read browser conversations). BUT
 *           → 2 WHEN the user turns on the explicit body-streaming opt-in (FollowUps §3.3): the
 *           recorded LINKAGE fact wt.stream_optin (set by /api/browser-chats/stream-body, the browser
 *           analog of cowork's audit_path) means the chat-watch extension is piping the assistant's
 *           reply text in, so lib/browser_stream_adapter.js serves a prompt + one evolving note +
 *           final stop = the declared tier-2 cell. T2 is the honest ceiling (a browser page yields no
 *           tool register and no structured gates). Opt-in absent → 0, exactly as today.
 *  - process (terminal) → 2 WHEN an output source is attached (terminal_source stamped — §3.1
 *           Terminal output capture): the terminal tail adapter (lib/live_terminal_adapter.js)
 *           serves register pairs from command lifecycle (command = tool_start/tool_end) + notes
 *           from the output tail, pushed by the Cursor shell-integration extension / Terminal.app
 *           / iTerm2 poller / file-redirect fallback. Attachment is stamped dynamically on the
 *           first real event (never optimistically), so an attached-but-silent source never shows
 *           an empty register. No source → 0: honest degradation, exactly as today (PID liveness
 *           only). Terminals never emit gate_open, so T2 is the ceiling.
 *  - ChatGPT Work → 2 (Megalist C18): a codex watch carrying the link-time Work stamp
 *           (lib/watch_attribution.js isChatGptWorkWatch). Work fires no hooks, so the feed is read
 *           from its rollout by lib/live_feed_work_rollout.js: prompt, register pairs, assistant
 *           notes, permission gates and the turn-end stop. Not tier 3 — Work has no BLOCKING
 *           question tool (question/complex-question are exercised-absent), so there is no blocking
 *           question payload for the rung to promise. Async questions (Megalist C19) come from the
 *           rollout and, like permission gates, are served above the rung (the cursor precedent:
 *           question payloads that ship as events without promoting the rung). An unstamped Work
 *           watch (linked before the stamp existed) reads as plain codex.
 *  - anything else → 0 (lifecycle only).
 */
function liveTierForWatch(wt) {
  if (isChatGptWorkWatch(wt)) return 2;
  if (wt?.kind === 'ide_agent' && wt.provider === 'claude' && wt.surface === 'claude-code-desktop-cloud' && wt.execution_mode === 'cloud') return wt.stream_optin === true ? 2 : 0;
  const key = providerLogKey(wt);
  if (key === 'codex' || key === 'gemini' || key === 'claude') return 3;
  if (key === 'cursor') return 2;
  if (wt && wt.kind === 'ide_agent' && wt.provider === 'claude_cowork') {
    return wt.execution_mode === 'cloud' ? (wt.stream_optin === true ? 2 : 0) : typeof wt.audit_path === 'string' && wt.audit_path.trim() ? 3 : 0;
  }
  if (wt && wt.kind === 'ide_agent' && wt.provider === 'grok') {
    return typeof wt.session_dir === 'string' && wt.session_dir.trim() ? 2 : 0;
  }
  if (wt && wt.kind === 'browser_chat') {
    return wt.stream_optin === true ? 2 : 0;
  }
  if (wt && wt.kind === 'process') {
    return typeof wt.terminal_source === 'string' && wt.terminal_source.trim() ? 2 : 0;
  }
  return 0;
}

module.exports = {
  normalizeClaudePermissionHistory,
  normalizeClaudePermissionDecision,
  LIVE_TURN_EVENT_KINDS,
  CAPS,
  clamp,
  clampBlock,
  rawEventName,
  summarizeToolInput,
  normalizeQuestions,
  normalizeClaudeQuestions,
  normalizeClaudePermissionSuggestions,
  claudeTaskListTodoEvent,
  codexPlanTodoEvent,
  codexPlanResultSucceeded,
  normalizeAnswers,
  codexAsyncTransitionsToFeedEvents,
  inferMultiFromQuestionText,
  stripUserRequestXml,
  agyHookSourceClockMs,
  restateAgyTurnMeta,
  subagentIdentityFromBody,
  claudeParentEffortLevel,
  noteClaudeStatedModel,
  normalizeHookEvent,
  claudeDesktopPlanEvents,
  providerLogKey,
  rawEventMatchesWatch,
  liveTierForWatch,
};
