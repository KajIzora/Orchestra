'use strict';

// ChatGPT Work (surface chatgpt-work, originator `codex_work_desktop`): a SUB-AGENT's open
// permission request, shown on the parent Work watch as needs-input (Megalist C15, 2026-09-24).
//
// Work has no hooks, so Orchestra follows a Work task by reading the parent conversation's rollout.
// A child's permission request is not in that file. The child asks for the escalation in ITS OWN
// rollout (`rollout-<ts>-<agent_thread_id>.jsonl`), and the parent just sits in `wait_agent` while
// the user answers. Measured on the retained Work gauntlet row 2 (2026-09-15, 26.908): the child's
// escalated `exec` opened at +328036 ms and its output landed at +332274 ms, while the parent file
// said nothing until +441308 ms. Orchestra showed no needs-input for it, and the grader paired the
// child's gate with the next parent gate, so one gate read "missing".
//
// Orchestra already reads that child file: the done hold reads a hookless worker's rollout by its
// agent id (codex_tracker codexAgentRolloutFacts / findCodexAgentRolloutPath), and the parent
// rollout already names the child (`SubAgentActivity.agent_thread_id` on 26.901+, the spawn output's
// `agent_id` before that). This module reads the same file for one more fact: does the child have an
// escalation waiting for an answer? It answers with the SAME scan the parent uses
// (codexTranscriptShouldClearWatch), run over the child's text, so a child gate opens and clears on
// exactly the records a parent gate does.
//
// SCOPE, ON PURPOSE: only a local, surface-less codex binding (how a Work picker row binds) whose
// parent rollout is a Work rollout. Codex CLI, Desktop and the plugin have their own child-gate
// channel (the PermissionRequest hook carries the child's agent_id) and are never read here. An
// unknown originator fails closed, like lib/codex_completed_watch_generation.js.
//
// ONE DECISION FOR PRODUCTION AND REPLAY. `codexWorkChildGatesFromText` is the whole decision. The
// live server feeds it the files (readCodexWorkChildGates); the bank replay feeds it the recorded
// parent phase and the recorded child rows (lib/signal_replay.js buildCodexDeps).
//
// THE DONE HOLD (sub-agent-parent-early-done, same scope, same reader). A Work parent can end its
// turn (`task_complete`) while a child it spawned is still working. The parent's rollout is all the
// done decision used to read, so the task showed done as soon as the parent stopped — measured on a
// Work-shaped replay: done at +5.2 s, the child's own end at +70.2 s. The holds the other Codex
// surfaces use do not fire on Work: the parent scan's hold needs an `agent_id` in the spawn output
// and a `<subagent_notification>` in the parent rollout (neither is written on Work 26.901+), and
// the sub-agent hold (watch_tracker codexSubagentDoneHoldActive) starts from hook-seen workers (Work
// has no hooks). `codexWorkChildDoneHoldFromText` holds the parent's done while a child of the turn
// that just ended has not finished in its OWN rollout, releasing on the child's task_complete /
// turn_aborted. It is bounded by the stale windows that sub-agent hold already uses
// (codex_hook_store codexSubagentIsOpen): a child whose rollout has gone quiet for 30 s (120 s with a
// tool call in flight), or whose rollout never appears within 30 s of the parent record that named
// it, stops holding. Those windows are the legacy policy: live serving runs hold-v2 (codex_tracker
// CODEX_HOLD_POLICY), where a child holds until its own end with no window, and a child that cannot
// be read holds as Unknown. If the parent starts a new turn while the hold keeps its watch open, the watch
// is re-anchored at that turn's start and stays working until that turn's own end, exactly as a
// re-arm would leave it (see parent_turn_open / parent_turn_started_at). The live server feeds it
// the files (readCodexWorkChildDoneHold); the bank replay feeds it the recorded rows
// (lib/signal_replay.js buildCodexDeps).
// Local Chrome uses this same done-hold dependency, but separately authenticates the native root,
// current spawn/activity join and child header. It does not enable Work's permission reader.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  assertAllowedCodexTranscriptPath,
  codexAgentIdFromSpawnOutput,
  codexAgentRolloutFactsFromRecords,
  codexSubAgentActivityStart,
  codexTranscriptShouldClearWatch,
  extractCodexSessionMeta,
  findCodexAgentRolloutPath,
  isCodexPermissionRequestFunctionCall,
  isCodexSpawnAgentCall,
  isCodexHoldV2,
} = require('./codex_tracker');
const { codexSubagentIsOpen } = require('./codex_hook_store');
const { isChatGptWorkParentRollout } = require('./chatgpt_work_send_verify');

const HEAD_BYTES = 256 * 1024;
const CHILD_TAIL_BYTES = 512 * 1024;
// A turn with more children than this is read for its first MAX_CHILDREN only; the rest keep
// today's behaviour (no child gate shown). Bounds the per-tick file reads.
const MAX_CHILDREN = 16;
// Rollout filenames end in `-<agent id>.jsonl`; anything else is not an id this reader will look for.
const AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// Cheap necessary condition before any JSON parsing: a Work rollout names its originator. The real
// test (isWorkParentMeta on the parsed session_meta) always follows.
const WORK_ORIGINATOR_HINT_RE = /codex[\s_-]*work[\s_-]*desktop/i;
const CHROME_ORIGINATOR = 'codex-chrome-extension-sidepanel';
const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function chromeRefused(value) {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(chromeRefused);
  for (const key of ['invalid_attribution', 'invalidAttribution'])
    if (Object.hasOwn(value, key) && value[key] !== false) return true;
  return Object.values(value).some(chromeRefused);
}
// Native structural containers can repeat identity. Every stated alias must agree;
// choosing only the first alias would let a foreign terminal release an owned child.
function chromeProofOwned(record, { threadId, sessionId, turnId = '', rootTurnId = '', parentId = null, subagent }) {
  if (chromeRefused(record)) return false;
  const layers = [record, record.payload], seen = new Set(layers);
  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i];
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) return false;
    for (const key of ['metadata', 'internal_chat_message_metadata_passthrough']) if (Object.hasOwn(layer, key)) {
      const nested = layer[key];
      if (!nested || typeof nested !== 'object' || Array.isArray(nested) || seen.has(nested) || layers.length >= 32) return false;
      seen.add(nested); layers.push(nested);
    }
    for (const [keys, expected] of [
      [['thread_id', 'threadId'], threadId], [['session_id', 'sessionId', 'root_thread_id', 'rootThreadId'], sessionId],
      [['turn_id', 'turnId'], turnId], [['root_turn_id', 'rootTurnId'], rootTurnId],
      [['parent_thread_id', 'parentThreadId'], parentId], [['is_subagent', 'isSubagent'], subagent],
    ]) for (const key of keys) if (Object.hasOwn(layer, key) && layer[key] !== expected) return false;
    // On child records this names the actor. On parent activity items it names
    // the target child, so only apply this equality to the child proof layers.
    if (subagent === true) for (const key of ['agent_thread_id', 'agentThreadId'])
      if (Object.hasOwn(layer, key) && layer[key] !== threadId) return false;
    for (const [keys, expected] of [
      [['thread_ids', 'threadIds'], threadId], [['session_ids', 'sessionIds'], sessionId],
      [['turn_ids', 'turnIds'], turnId], [['root_turn_ids', 'rootTurnIds'], rootTurnId],
    ]) for (const key of keys) if (Object.hasOwn(layer, key) && (!Array.isArray(layer[key]) || !layer[key].length ||
      layer[key].some(value => value !== expected))) return false;
    if (layer.host || layer.remote_host) return false;
  }
  return true;
}
function chromeParentProofOwned(record, watch, turnId) {
  return chromeProofOwned(record, { threadId: watch.thread_id, sessionId: watch.thread_id,
    turnId, rootTurnId: turnId, subagent: false });
}

// The picker stamp is only a candidate. Read the native header again before granting a hold.
function isChromeParentBinding(watch) {
  return !!watch && watch.kind === 'ide_agent' && watch.provider === 'codex'
    && watch.surface === 'chrome' && watch.codex_originator === CHROME_ORIGINATOR
    && watch.source === 'local' && !watch.host && !watch.remote_host
    && UUID_RE.test(watch.thread_id || '')
    && (!Object.hasOwn(watch, 'session_id') || watch.session_id === watch.thread_id)
    && (!Object.hasOwn(watch, 'is_subagent') || watch.is_subagent === false)
    && !watch.parent_thread_id && !watch.agent_id && !watch.agent_path;
}
function nativeHeader(text) {
  const rows = [...records(text)];
  if (rows.some(r => !r || typeof r !== 'object' || Array.isArray(r))) return null;
  const headers = rows.filter(r => r.type === 'session_meta');
  return headers.length === 1 && rows[0]?.type === 'session_meta' ? headers[0] : null;
}
function isChromeParentText(watch, text) {
  if (!isChromeParentBinding(watch)) return false;
  const header = nativeHeader(text), p = header?.payload, meta = extractCodexSessionMeta(text);
  return !!p && chromeProofOwned(header, { threadId: watch.thread_id, sessionId: watch.thread_id, subagent: false })
    && p.originator === CHROME_ORIGINATOR && p.source === 'vscode'
    && p.thread_source === 'user' && p.id === watch.thread_id && p.session_id === p.id
    && !p.parent_thread_id && !p.agent_path && !p.agent_id
    && !p.host && !p.remote_host && (!Object.hasOwn(p, 'is_subagent') || p.is_subagent === false)
    && meta.surface === 'chrome' && meta.is_subagent === false;
}

function scanChromeParentChildren(watch, text) {
  let turnId = '', startedAtMs = 0, endedBy = '', children = [];
  const calls = new Set();
  for (const r of records(text)) {
    const p = r.payload || {};
    if (r.type === 'event_msg' && p.type === 'task_started') {
      if (!chromeParentProofOwned(r, watch, p.turn_id)) return { invalid: true };
      turnId = UUID_RE.test(p.turn_id || '') && p.root_turn_id === p.turn_id ? p.turn_id : '';
      startedAtMs = Date.parse(r.timestamp || '') || 0;
      endedBy = ''; children = []; calls.clear(); continue;
    }
    if (!turnId) continue;
    if (r.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(p.type)) {
      if (!chromeParentProofOwned(r, watch, turnId)) return { invalid: true };
      if (p.turn_id === turnId && (p.root_turn_id === undefined || p.root_turn_id === turnId)
        && (p.thread_id === undefined || p.thread_id === watch.thread_id)) { endedBy = p.type; calls.clear(); }
      continue;
    }
    if (endedBy) continue;
    if (isCodexSpawnAgentCall(r)) {
      if (!chromeParentProofOwned(r, watch, turnId)) return { invalid: true };
      if (p.internal_chat_message_metadata_passthrough?.turn_id === turnId && typeof p.call_id === 'string') calls.add(p.call_id);
      continue;
    }
    const a = codexSubAgentActivityStart(r);
    if (a && !chromeParentProofOwned(r, watch, turnId)) return { invalid: true };
    if (a && a.threadId === watch.thread_id && a.turnId === turnId && calls.has(a.callId)
      && (p.root_turn_id === undefined || p.root_turn_id === turnId)
      && UUID_RE.test(a.agentId) && a.agentId !== watch.thread_id && /^\/root\/[A-Za-z0-9_/-]+$/.test(a.agentPath)
      && !children.some(c => c.agentId === a.agentId)) {
      children.push({ agentId: a.agentId, agentPath: a.agentPath, atMs: Date.parse(r.timestamp || '') || 0 });
    }
  }
  return { turnId, startedAtMs, endedBy, turn: children, started: !!turnId };
}

function chromeChildFacts(text, watch, child, rootTurnId) {
  const header = nativeHeader(text), p = header?.payload, spawn = p?.source?.subagent?.thread_spawn;
  if (!p || !chromeProofOwned(header, { threadId: child.agentId, sessionId: watch.thread_id, parentId: watch.thread_id, subagent: true })
    || p.originator !== CHROME_ORIGINATOR || p.id !== child.agentId || p.session_id !== watch.thread_id
    || p.parent_thread_id !== watch.thread_id || p.thread_source !== 'subagent'
    || p.host || p.remote_host || (Object.hasOwn(p, 'is_subagent') && p.is_subagent !== true)
    || spawn?.parent_thread_id !== watch.thread_id || spawn.depth !== 1
    || spawn.agent_path !== child.agentPath || p.agent_path !== child.agentPath) return null;
  let turnId = '', startMs = 0, rows = [], runtime = false;
  const execCalls = new Set();
  for (const r of records(text)) {
    const q = r.payload || {};
    if (chromeRefused(r)) return null;
    if (r.type === 'event_msg' && q.type === 'task_started') {
      if (!UUID_RE.test(q.turn_id || '') || q.root_turn_id !== rootTurnId) return null;
      startMs = Date.parse(r.timestamp || '') || 0;
      if (!startMs || startMs < child.atMs) return null;
      turnId = q.turn_id; rows = []; runtime = false; execCalls.clear();
    }
    if (!turnId) continue;
    if (!chromeProofOwned(r, { threadId: child.agentId, sessionId: watch.thread_id, turnId,
      rootTurnId, parentId: watch.thread_id, subagent: true })) return null;
    if ((q.turn_id !== undefined && q.turn_id !== turnId)
      || (q.thread_id !== undefined && q.thread_id !== child.agentId)
      || (q.root_turn_id !== undefined && q.root_turn_id !== rootTurnId)
      || (q.session_id !== undefined && q.session_id !== watch.thread_id)
      || (q.parent_thread_id !== undefined && q.parent_thread_id !== watch.thread_id)
      || (q.agent_thread_id !== undefined && q.agent_thread_id !== child.agentId)
      || (q.internal_chat_message_metadata_passthrough?.turn_id !== undefined
        && q.internal_chat_message_metadata_passthrough.turn_id !== turnId)) return null;
    rows.push(r);
    if (r.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(q.type)
      && (q.turn_id !== turnId || (Date.parse(r.timestamp || '') || 0) < startMs)) return null;
    // exec's first result can return a still-running cell rather than a completed operation.
    if (r.type === 'response_item' && q.type === 'custom_tool_call' && q.name === 'exec'
      && typeof q.call_id === 'string') execCalls.add(q.call_id);
    if (r.type === 'response_item' && q.type === 'custom_tool_call_output' && execCalls.has(q.call_id)
      && typeof q.output === 'string' && /^Script running with cell ID [1-9][0-9]*\n/.test(q.output)) runtime = true;
  }
  if (!turnId) return null;
  const facts = codexAgentRolloutFactsFromRecords(rows);
  // A native child terminal is authoritative; intermediate results never substitute for it.
  if (runtime && !facts.terminal_ms) facts.open_call = true;
  return facts;
}

/**
 * A local codex binding with no surface — the only binding a Work parent rollout is read for. Work
 * LOCAL only: a non-local execution mode (Work cloud, Codex Cloud) is never read as a Work parent.
 */
function isWorkParentBinding(watch) {
  return !!watch && watch.kind === 'ide_agent' && watch.provider === 'codex'
    && !watch.surface
    && (!watch.source || watch.source === 'local') && !watch.host && !watch.remote_host
    && (!watch.execution_mode || watch.execution_mode === 'local');
}

// The Work parent test every Work rollout reader shares (lib/chatgpt_work_send_verify.js).
function isWorkParentMeta(meta) {
  return isChatGptWorkParentRollout(meta);
}

function* records(text) {
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      yield JSON.parse(t);
    } catch {
      /* partial or foreign line */
    }
  }
}

/**
 * THE CHILD-FINDING READER — one pass over the parent rollout's turns, shared by the gate and the
 * done hold. Children register from the spawn output's `agent_id` (before 26.901) or from
 * `SubAgentActivity.agent_thread_id` (26.901+), in spawn order, each with the time of the parent
 * record that named it.
 *   current  the turn in progress: a new `task_started` AND the turn's own end empty it;
 *   turn     every child since the latest `task_started` (the turn's end does not empty it);
 *   endedBy  '' while that turn runs, else the record that ended it ('task_complete'/'turn_aborted');
 *   started  whether any `task_started` was seen at all;
 *   startedAtMs  the latest `task_started`'s own time (0 when undated — never an older turn's).
 * @param {string} parentText
 * @returns {{current:{agentId:string, atMs:number}[], turn:{agentId:string, atMs:number}[], endedBy:string,
 *   started:boolean, startedAtMs:number}}
 */
function scanParentTurnChildren(parentText) {
  let current = [];
  let turn = [];
  let endedBy = '';
  let started = false;
  let startedAtMs = 0;
  const spawnCallIds = new Set();
  const add = (id, obj) => {
    const v = String(id || '').trim();
    if (!v || !AGENT_ID_RE.test(v)) return;
    const atMs = Date.parse(obj?.timestamp || '') || 0;
    if (!current.some((c) => c.agentId === v)) current.push({ agentId: v, atMs });
    if (!turn.some((c) => c.agentId === v)) turn.push({ agentId: v, atMs });
  };
  for (const obj of records(parentText)) {
    const payload = obj?.payload;
    if (obj?.type === 'event_msg' && payload?.type === 'task_started') {
      current = [];
      turn = [];
      endedBy = '';
      started = true;
      // As the completed-watch re-arm reads a start (codex_completed_watch_generation.js).
      startedAtMs = Date.parse(obj.timestamp || payload.timestamp || '') || 0;
      spawnCallIds.clear();
      continue;
    }
    if (obj?.type === 'event_msg' && (payload?.type === 'task_complete' || payload?.type === 'turn_aborted')) {
      current = [];
      endedBy = payload.type;
      spawnCallIds.clear();
      continue;
    }
    if (isCodexSpawnAgentCall(obj)) {
      const callId = typeof payload.call_id === 'string' ? payload.call_id.trim() : '';
      if (callId) spawnCallIds.add(callId);
      continue;
    }
    if (obj?.type === 'response_item' && payload?.type === 'function_call_output') {
      const callId = typeof payload.call_id === 'string' ? payload.call_id.trim() : '';
      if (callId && spawnCallIds.has(callId)) {
        spawnCallIds.delete(callId);
        add(codexAgentIdFromSpawnOutput(payload), obj);
      }
      continue;
    }
    const activity = codexSubAgentActivityStart(obj);
    if (activity) add(activity.agentId, obj);
  }
  return { current, turn, endedBy, started, startedAtMs };
}

/**
 * The children the parent's CURRENT turn spawned, in spawn order. A new parent `task_started`
 * starts the list again, the same turn boundary codexTranscriptShouldClearWatch uses for its own
 * sub-agent tracking, so a child left over from an earlier turn is never read. A parent turn that
 * has ended (`task_complete` / `turn_aborted`) has no current children either: its watch is done or
 * cancelled on the parent's own record, and a child that never wrote its own end must not pin the
 * task at needs-input past that.
 * @param {string} parentText
 * @returns {string[]}
 */
function codexWorkCurrentTurnChildIds(parentText) {
  return scanParentTurnChildren(parentText).current.map((c) => c.agentId).slice(0, MAX_CHILDREN);
}

/**
 * The children of the parent turn that just FINISHED (its latest turn ended with `task_complete`),
 * in spawn order, each with the time of the parent record that named it. Empty while the turn runs,
 * after a `turn_aborted` (a cancel is never held) and once a new turn starts.
 * @param {string} parentText
 * @returns {{agentId:string, atMs:number}[]}
 */
function codexWorkFinishedTurnChildren(parentText) {
  const scan = scanParentTurnChildren(parentText);
  return scan.endedBy === 'task_complete' ? scan.turn.slice(0, MAX_CHILDREN) : [];
}

/** A child's rollout text from the caller's map or lookup; undefined = could not be read. */
function childTextFor(childTexts, agentId) {
  if (typeof childTexts === 'function') return childTexts(agentId);
  if (childTexts && Object.prototype.hasOwnProperty.call(childTexts, agentId)) return childTexts[agentId];
  return undefined;
}

/** The record time (ms) of the first record in `text` that `match` accepts; 0 when none or undated. */
function firstRecordMs(text, match) {
  for (const obj of records(text)) {
    if (match(obj)) return Date.parse(obj?.timestamp || '') || 0;
  }
  return 0;
}

/** The escalated call (the gate's raise) with this rollout call id. */
const isEscalationRaise = (callId) => (obj) => isCodexPermissionRequestFunctionCall(obj)
  && obj.payload.call_id === callId;

/** The call's own output record (the gate's resolution), in either output shape. */
const isCallOutput = (callId) => (obj) => obj?.type === 'response_item'
  && (obj.payload?.type === 'function_call_output' || obj.payload?.type === 'custom_tool_call_output')
  && obj.payload.call_id === callId;

/**
 * THE DECISION, shared by production and replay.
 *
 * THE HANDOFF (GF-W20, ChatGPT.app 26.1016, 2026-10-23). Every child asks in its OWN rollout, so two
 * children can be waiting at once. Measured on GF-W20 (four children, twelve owner-approved cards):
 * child B's escalation opened at +55259 ms while child A's (opened at +39487 ms) was still waiting;
 * A's output landed at +77149 ms and B's at +135984 ms, and A opened and closed another one
 * (+91410/+108896 ms) inside B's wait, so the task needed input without a break from +39487 to
 * +135984 ms. A watch paused on A resumed when A's output landed and paused on B one poll later: the
 * live board read Working at +79032 ms and Needs input again at +81068 ms while its own feed still
 * listed B blocked. `waiting_at_answer` lets the poller hold instead. When the watch is paused on a
 * child gate whose output has landed, it lists the other open escalations whose own call record is
 * OLDER than that output: they were already waiting when the paused one was answered. One that
 * opened after the output is a new gate, and the poller resumes and pauses on it as before. Both
 * times are the rollouts' own record clocks — the same records the gate's ground truth is cut from.
 *
 * @param {object} watch the watch binding (only a local surface-less codex binding qualifies)
 * @param {string} parentText the parent rollout, from its first byte (session_meta), whole records
 * @param {Record<string,string>|((agentId:string)=>string|undefined)} childTexts child rollout text
 *   by agent id (a map, or a lookup called only for the current turn's children); undefined means
 *   "could not be read", an empty string means "read, nothing in it yet"
 * @returns {null | {agent_ids:string[], read:string[], open:{agent_id:string, call_id:string}[],
 *   waiting_at_answer?:{agent_id:string, call_id:string}[]}}
 *   null when this is not a Work parent; otherwise the current turn's children, which of them were
 *   read, and each read child whose own rollout shows an escalation still waiting for an answer.
 *   `call_id` is the child's rollout id for that call, or '' when the child has more than one open
 *   (the parent scan's "ambiguity is silence" rule). `waiting_at_answer` (present only when not
 *   empty) is the handoff list above, in spawn order; only identified gates qualify.
 */
function codexWorkChildGatesFromText(watch, parentText, childTexts) {
  if (!isWorkParentBinding(watch)) return null;
  const text = String(parentText || '');
  if (!WORK_ORIGINATOR_HINT_RE.test(text)) return null;
  if (!isWorkParentMeta(extractCodexSessionMeta(text))) return null;
  const agentIds = codexWorkCurrentTurnChildIds(text);
  const pausedAgentId = typeof watch.codex_child_gate_agent_id === 'string' ? watch.codex_child_gate_agent_id.trim() : '';
  const pausedCallId = pausedAgentId && typeof watch.codex_gate_scan_call_id === 'string'
    ? watch.codex_gate_scan_call_id.trim()
    : '';
  const read = [];
  const open = [];
  const raisedAtMs = new Map();
  let pausedAnsweredAtMs = 0;
  for (const agentId of agentIds) {
    const childText = childTextFor(childTexts, agentId);
    if (typeof childText !== 'string') continue;
    read.push(agentId);
    const detail = {};
    if (codexTranscriptShouldClearWatch(childText, '', { detail }) === 'permission') {
      const callId = typeof detail.gate_call_id === 'string' ? detail.gate_call_id : '';
      open.push({ agent_id: agentId, call_id: callId });
      if (pausedCallId && callId && callId !== pausedCallId) {
        raisedAtMs.set(callId, firstRecordMs(childText, isEscalationRaise(callId)));
      }
    }
    if (pausedCallId && agentId === pausedAgentId) {
      pausedAnsweredAtMs = firstRecordMs(childText, isCallOutput(pausedCallId));
    }
  }
  const waiting = pausedAnsweredAtMs > 0
    ? open.filter((gate) => (raisedAtMs.get(gate.call_id) || 0) > 0 && raisedAtMs.get(gate.call_id) < pausedAnsweredAtMs)
    : [];
  return { agent_ids: agentIds, read, open, ...(waiting.length ? { waiting_at_answer: waiting } : {}) };
}

/**
 * Where a child's OWN latest turn stands: the existing worker-rollout facts
 * (codex_tracker codexAgentRolloutFactsFromRecords — finished on task_complete / turn_aborted, last
 * record time, a tool call in flight), taken over the records from the child's latest `task_started`
 * on. A Work child's rollout opens with a copy of the parent's history (the fork header, re-stamped
 * at the fork), so an earlier parent turn's copied `task_complete` must not read as the child's end.
 * Text with no `task_started` (a tail that starts mid-turn) is taken whole.
 * @param {string} childText
 */
function codexWorkChildTurnFacts(childText) {
  let turnRecords = [];
  for (const obj of records(childText)) {
    if (obj?.type === 'event_msg' && obj.payload?.type === 'task_started') turnRecords = [];
    turnRecords.push(obj);
  }
  return codexAgentRolloutFactsFromRecords(turnRecords);
}

/**
 * THE DONE-HOLD DECISION, shared by production and replay.
 *
 * @param {object} watch the watch binding (only a local surface-less codex binding qualifies)
 * @param {string} parentText the parent rollout, from its first byte (session_meta), whole records
 * @param {Record<string,string>|((agentId:string)=>string|undefined)} childTexts as for
 *   codexWorkChildGatesFromText; undefined = could not be read
 * @param {{nowMs?:number, holdPolicy?:string}} [opts] "now" on the clock the records' timestamps use;
 *   `holdPolicy` CODEX_HOLD_POLICY (hold-v2, live serving) drops both stale windows: a child holds
 *   until its own turn ends, and a child whose records cannot be read holds too and is listed in
 *   `unknown` (the parent is served Unknown, never Done). Default: the legacy windows below.
 * @returns {null | {agent_ids:string[], read:string[], running:string[], parent_turn_open:boolean,
 *   parent_turn_started_at:string}}
 *   null when this is not a Work parent; otherwise the children of the parent turn that just
 *   finished, which of them were read, and which still hold the parent's done. A child holds until
 *   its own turn ends (task_complete / turn_aborted), and only while it is inside the sub-agent
 *   hold's stale windows (codexSubagentIsOpen: a record in the last 30 s, or a tool call in flight
 *   for under 120 s). A child with no readable records yet holds for 30 s from the parent record
 *   that named it. So a child that never finishes, or whose file never appears, cannot hold forever.
 *
 *   `parent_turn_open`: the parent's latest turn is running again (a `task_started` after the turn
 *   whose `task_complete` the parent scan still reports — the scan keeps its last terminal across a
 *   new turn). That happens when the parent starts a new turn while this hold keeps the watch open,
 *   e.g. a follow-up while the child still works. It holds too: clearing there would stamp done
 *   AFTER the new turn's start, and the completed-watch re-arm only fires on a start strictly after
 *   done, so the running turn would read done to its end. It ends with the parent's own next
 *   terminal record, like any running turn.
 *
 *   `parent_turn_started_at`: that open turn's own `task_started` time (ISO; '' when no turn is open
 *   or the start is undated). The poller moves the watch's `linked_at` to it
 *   (watch_tracker codexWorkChildDoneHoldActive), the same anchoring the completed-watch re-arm
 *   does, so the parent scan stops reporting the earlier turn's `task_complete` and the new turn's
 *   child gates, done and hold are read exactly as after a re-arm — measured counterexample: a child
 *   of the new turn asking for permission stayed hidden behind the old turn's done.
 */
function codexWorkChildDoneHoldFromText(watch, parentText, childTexts, { nowMs, holdPolicy } = {}) {
  const v2 = isCodexHoldV2(holdPolicy);
  const text = String(parentText || '');
  const chrome = isChromeParentText(watch, text);
  if (!chrome && (!isWorkParentBinding(watch) || !WORK_ORIGINATOR_HINT_RE.test(text)
    || !isWorkParentMeta(extractCodexSessionMeta(text)))) return null;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const scan = chrome ? scanChromeParentChildren(watch, text) : scanParentTurnChildren(text);
  if (scan.invalid) return null;
  const parentTurnOpen = scan.started && scan.endedBy === '';
  const parentTurnStartedAt = parentTurnOpen && scan.startedAtMs > 0 ? new Date(scan.startedAtMs).toISOString() : '';
  const children = scan.endedBy === 'task_complete' ? scan.turn.slice(0, MAX_CHILDREN) : [];
  const read = [];
  const running = [];
  const unknown = [];
  for (const child of children) {
    const { agentId, atMs } = child;
    const childText = childTextFor(childTexts, agentId);
    const facts = typeof childText === 'string'
      ? chrome ? chromeChildFacts(childText, watch, child, scan.turnId) : codexWorkChildTurnFacts(childText) : null;
    if (facts) read.push(agentId);
    if (facts && facts.found) {
      if (facts.terminal_ms) continue; // the child's own turn ended
      if (codexSubagentIsOpen({ last_ms: facts.last_record_ms, open_call_count: facts.open_call ? 1 : 0 }, now, holdPolicy)) {
        running.push(agentId);
      }
      continue; // legacy: went quiet past the stale window: abandoned, no longer holds
    }
    if (chrome || v2) unknown.push(agentId);
    if (v2 || codexSubagentIsOpen({ last_ms: atMs }, now)) running.push(agentId);
  }
  return {
    agent_ids: children.map((c) => c.agentId),
    read,
    running,
    parent_turn_open: parentTurnOpen,
    parent_turn_started_at: parentTurnStartedAt,
    ...(chrome || v2 ? { unknown } : {}),
  };
}

/**
 * The child gate to pause on, if any: the first open one whose id has not already been answered on
 * this watch (the caller's ledger). An id-less gate is always eligible.
 */
function pickCodexWorkChildGate(gates, isAlreadyAnswered = () => false) {
  if (!gates || !Array.isArray(gates.open)) return null;
  for (const gate of gates.open) {
    if (!gate || !gate.agent_id) continue;
    if (gate.call_id && isAlreadyAnswered(gate.call_id)) continue;
    return gate;
  }
  return null;
}

/**
 * Has the child gate this watch is paused on been answered?
 *   'answered' — the owning child's rollout was read and no longer shows that escalation waiting
 *                (its output landed, or the child's turn ended);
 *   'open'     — it still shows it waiting;
 *   'unknown'  — not a child-gate pause, or the child could not be read this tick; the caller keeps
 *                its ordinary resume paths.
 */
function codexWorkChildGateResumeVerdict(pausedWatch, gates) {
  const agentId = typeof pausedWatch?.codex_child_gate_agent_id === 'string'
    ? pausedWatch.codex_child_gate_agent_id.trim()
    : '';
  if (!agentId) return 'unknown';
  if (!gates || !Array.isArray(gates.read) || !gates.read.includes(agentId)) return 'unknown';
  const callId = typeof pausedWatch.codex_gate_scan_call_id === 'string'
    ? pausedWatch.codex_gate_scan_call_id.trim()
    : '';
  const stillOpen = (gates.open || []).some((g) => g && g.agent_id === agentId
    && (!callId || !g.call_id || g.call_id === callId));
  return stillOpen ? 'open' : 'answered';
}

// ---- Production read ---------------------------------------------------------------------------

// Which parent rollouts are Work parents. The originator never changes for a file, so the head read
// is paid once per transcript, not once per tick — a Codex CLI/Desktop binding with no surface costs
// one head read in its lifetime and then nothing.
const workParentByPath = new Map();
const WORK_PARENT_CACHE_MAX = 256;
// Child rollout locations by agent id. Positive hits are stable (the file does not move); a miss is
// retried no sooner than CHILD_MISS_RETRY_MS so a child whose file is not there yet does not cost a
// full sessions-tree walk every tick.
const childPathById = new Map();
const childMissAt = new Map();
const CHILD_PATH_CACHE_MAX = 256;
const CHILD_MISS_RETRY_MS = 10_000;

function rememberBounded(map, key, value, max) {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

async function readRange(file, start, length) {
  const buf = Buffer.alloc(length);
  const { bytesRead } = await file.read(buf, 0, length, start);
  return buf.subarray(0, bytesRead).toString('utf8');
}

function findChildRolloutPath(agentId, parentDir, homeDir, nowMs) {
  const cached = childPathById.get(agentId);
  if (cached && fs.existsSync(cached)) return cached;
  const suffix = `-${agentId}.jsonl`;
  // The child is spawned mid-turn, so it is almost always filed under the parent's own day.
  try {
    for (const name of fs.readdirSync(parentDir)) {
      if (name.endsWith(suffix)) {
        const hit = path.join(parentDir, name);
        rememberBounded(childPathById, agentId, hit, CHILD_PATH_CACHE_MAX);
        childMissAt.delete(agentId);
        return hit;
      }
    }
  } catch {
    /* fall through to the full lookup */
  }
  const lastMiss = childMissAt.get(agentId) || 0;
  if (lastMiss && nowMs - lastMiss < CHILD_MISS_RETRY_MS) return '';
  const found = findCodexAgentRolloutPath(agentId, homeDir);
  if (found) {
    rememberBounded(childPathById, agentId, found, CHILD_PATH_CACHE_MAX);
    childMissAt.delete(agentId);
    return found;
  }
  rememberBounded(childMissAt, agentId, nowMs, CHILD_PATH_CACHE_MAX);
  return '';
}

async function readChildTail(childPath, sessionsRoot, includeHeader = false) {
  let file;
  try {
    const real = await fs.promises.realpath(childPath);
    if (!real.startsWith(`${sessionsRoot}${path.sep}`) || !real.endsWith('.jsonl')) return undefined;
    file = await fs.promises.open(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = await file.stat();
    if (!stat.isFile()) return undefined;
    const start = Math.max(0, stat.size - CHILD_TAIL_BYTES);
    let raw = await readRange(file, start, stat.size - start);
    if (start > 0) {
      const newline = raw.indexOf('\n');
      raw = newline < 0 ? '' : raw.slice(newline + 1); // never parse a partial record
      if (includeHeader) {
        const head = await readRange(file, 0, Math.min(stat.size, HEAD_BYTES));
        const header = [...records(head)].find(r => r.type === 'session_meta');
        // Also retain the child's own turn start/context when they fall outside the tail.
        const admission = [...records(head)].filter(r => r.type === 'event_msg' && r.payload?.type === 'task_started');
        raw = [header, ...admission].filter(Boolean).map(r => JSON.stringify(r)).join('\n') + '\n' + raw;
      }
    }
    return raw;
  } catch {
    return undefined; // unreadable = not read; the verdict stays 'unknown' for this child
  } finally {
    if (file) await file.close().catch(() => {});
  }
}

/**
 * The production file read both decisions share: the Work parent's rollout, and the tail of each
 * child rollout `childIdsOf(parentText)` names (at most MAX_CHILDREN, CHILD_TAIL_BYTES each). Null
 * whenever the binding is not a local surface-less codex binding, the parent file is missing,
 * unreadable, outside ~/.codex/sessions, or not a Work parent rollout.
 */
async function readWorkParentAndChildren(watch, { homeDir, nowMs }, childIdsOf, allowChrome = false) {
  const chrome = allowChrome && isChromeParentBinding(watch);
  if ((!isWorkParentBinding(watch) && !chrome) || !path.isAbsolute(watch.transcript_path || '')) return null;
  let file;
  try {
    const allowed = assertAllowedCodexTranscriptPath(watch.transcript_path, homeDir);
    const [realFile, realRoot] = await Promise.all([
      fs.promises.realpath(allowed),
      fs.promises.realpath(path.join(homeDir, '.codex', 'sessions')),
    ]);
    if (!realFile.startsWith(`${realRoot}${path.sep}`)) return null;
    file = await fs.promises.open(realFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = await file.stat();
    if (!stat.isFile() || stat.size <= 0) return null;
    let isWork = chrome ? undefined : workParentByPath.get(realFile);
    if (isWork === undefined) {
      const head = await readRange(file, 0, Math.min(stat.size, HEAD_BYTES));
      isWork = chrome ? isChromeParentText(watch, head) : isWorkParentMeta(extractCodexSessionMeta(head));
      if (!chrome) rememberBounded(workParentByPath, realFile, isWork, WORK_PARENT_CACHE_MAX);
    }
    if (!isWork) return null;
    const parentText = await readRange(file, 0, stat.size);
    await file.close().catch(() => {});
    file = null;
    const childTexts = {};
    for (const agentId of childIdsOf(parentText).slice(0, MAX_CHILDREN)) {
      const childPath = findChildRolloutPath(agentId, path.dirname(realFile), homeDir, nowMs);
      if (!childPath) continue;
      const text = await readChildTail(childPath, realRoot, chrome);
      if (typeof text === 'string') childTexts[agentId] = text;
    }
    return { parentText, childTexts };
  } catch {
    return null;
  } finally {
    if (file) await file.close().catch(() => {});
  }
}

/** Production read for `codexWorkChildGatesFromText` (null as for readWorkParentAndChildren). */
async function readCodexWorkChildGates(watch, { homeDir = os.homedir(), nowMs = Date.now() } = {}) {
  const read = await readWorkParentAndChildren(watch, { homeDir, nowMs }, codexWorkCurrentTurnChildIds);
  return read ? codexWorkChildGatesFromText(watch, read.parentText, read.childTexts) : null;
}

/** Production read for `codexWorkChildDoneHoldFromText` (null as for readWorkParentAndChildren). */
async function readCodexWorkChildDoneHold(watch, { homeDir = os.homedir(), nowMs = Date.now(), holdPolicy } = {}) {
  const read = await readWorkParentAndChildren(
    watch, { homeDir, nowMs }, (text) => isChromeParentText(watch, text)
      ? (scanChromeParentChildren(watch, text).turn || []).map(c => c.agentId)
      : codexWorkFinishedTurnChildren(text).map((c) => c.agentId), true);
  return read ? codexWorkChildDoneHoldFromText(watch, read.parentText, read.childTexts, { nowMs, holdPolicy }) : null;
}

function resetCodexWorkChildGateCachesForTest() {
  workParentByPath.clear();
  childPathById.clear();
  childMissAt.clear();
}

module.exports = {
  codexWorkChildDoneHoldFromText,
  codexWorkChildGatesFromText,
  codexWorkChildTurnFacts,
  codexWorkCurrentTurnChildIds,
  codexWorkChildGateResumeVerdict,
  codexWorkFinishedTurnChildren,
  pickCodexWorkChildGate,
  readCodexWorkChildDoneHold,
  readCodexWorkChildGates,
  resetCodexWorkChildGateCachesForTest,
};
