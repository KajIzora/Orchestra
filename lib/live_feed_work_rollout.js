'use strict';

/*
 * live_feed_work_rollout.js — the ChatGPT Work live feed (Megalist C18).
 *
 * WHAT IT DOES. ChatGPT Work (the Work tab of the ChatGPT macOS app) runs Codex underneath but fires
 * none of Orchestra's hooks, so the hook-fed Codex feed never fills for it. What Work does write is
 * an ordinary Codex rollout file in ~/.codex/sessions, and it writes it live, record by record:
 * the user's prompt, the model's messages, each tool call and its result, the permission requests,
 * and the turn's end. This adapter follows that file for a linked Work task and turns the new
 * records into live-feed rows, using the SAME rollout reader the cold-open history uses
 * (lib/live_feed_provider_backfill.js createCodexRolloutParser). One reader means the rows it adds
 * and the rows the history rebuild added are identical, so the feed's ring drops the overlap.
 *
 * WHICH TASKS. Only a local watch carrying the link-time Work stamp (lib/watch_attribution.js
 * isChatGptWorkWatch). Every other Codex watch keeps its hook feed and the rollout NOTES adapter
 * (lib/live_feed_codex_notes.js), which now skips Work so the two never both read one file.
 *
 * SAFETY RULES (the same ones the other tail adapters follow):
 *  - PATH-GUARDED. The file must sit under ~/.codex/sessions (assertAllowedCodexTranscriptPath);
 *    anything else is never opened.
 *  - READS ONLY NEW BYTES. The first read catches up a bounded window before the end of the file;
 *    every later read starts at the byte after the last complete line. A partial last line is left
 *    for the next read, so a record is never split. A single read never takes more than `maxBytes`
 *    (older bytes past that cap are skipped and the gap is flagged).
 *  - NO DUPLICATES ACROSS THE COLD OPEN. On the first read, rows older than the current turn the
 *    ring already holds are dropped (the history rebuild already served them), and rows inside that
 *    turn are identical to the rebuild's and are dropped by the ring itself.
 *  - BOUNDED STATE. At most `maxTasks` files are followed (least recently used dropped first), and
 *    reads for one task never overlap (lib/poll_guard.js wrapNonOverlapping) and are debounced.
 *  - FAILS SAFE. A missing, unreadable or malformed file adds nothing and never throws into the
 *    feed; the task simply shows what it already had.
 *  - LOCAL ONLY. The Work tab is a desktop app; its rollout is never read over ssh.
 *  - OFF SWITCH. ORCHESTRA_LIVEFEED_CHATGPT_WORK_ROLLOUT=0 stops every read.
 *
 * Child lanes require a native parent spawn/activity join and the worker's own exact parent header.
 * Inherited parent history in worker files is excluded before the worker's own turn. A lane's location,
 * context and reported duration come from the worker's OWN turn records only (workChildOwnMetadata):
 * its own turn_context cwd, its own token_count context reading and its own task_complete duration_ms,
 * each tagged with WORK_CHILD_METADATA_SOURCE and the child's own turn; the root's cwd, context and
 * clock never reach a lane. There is no
 * BLOCKING question gate — the Work tab has no blocking question tool. Async questions (Megalist
 * C19) come from the rollout: the shared reader turns request_user_input_async records into the
 * question card and its closing note, and the async attention service (lib/codex_async_attention.js)
 * adds the same cards for the board; the ring keeps one copy. See
 * docs/internal/LiveFeedDataInventory.md "ChatGPT Work".
 */

const fs = require('fs');
const { createHash } = require('crypto');
const { normalizeQuestions, normalizeAnswers } = require('./live_turn_normalizer');
const os = require('os');
const path = require('path');

const { assertAllowedCodexTranscriptPath, findCodexAgentRolloutPath, codexSubAgentActivityStart,
  codexAgentIdFromSpawnOutput, isCodexSpawnAgentCall, rolloutThreadId } = require('./codex_tracker');
const { readNewRolloutBytes, readChildRolloutForward, codexChildFactsFromRecords } = require('./live_feed_codex_notes');
const { createCodexRolloutParser } = require('./live_feed_provider_backfill');
const { wrapNonOverlapping } = require('./poll_guard');
const { isChatGptWorkWatch } = require('./watch_attribution');
const { taskLiveState } = require('./signal_session/orchestra_live_poller');
const { statsFor, recordTaskStats } = require('./live_feed_stats');
const { codexContextUsedTokens, codexTurnTokenStatsLines } = require('./live_feed_stats/codex');

const FLAG_ENV = 'ORCHESTRA_LIVEFEED_CHATGPT_WORK_ROLLOUT';
const DEFAULT_INITIAL_TAIL_BYTES = 256 * 1024; // first catch-up window before the end of the file
const DEFAULT_MAX_DELTA_BYTES = 512 * 1024; // the most one read ever takes
const DEFAULT_TTL_MS = 1000; // debounce inside the ~2 s feed poll
const DEFAULT_MAX_TASKS = 100; // how many Work files are followed at once
const MAX_CHILDREN = 16;
const MAX_CHILD_QUESTION_CALLS = 256;
const NATIVE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
// The tag on a lane's own-record metadata rows (lib/live_feed_service.js serves only tagged rows).
const WORK_CHILD_METADATA_SOURCE = 'work-native-own-child-rollout';
const MAX_REPORTED_TURN_MS = 7 * 86400000;
const parseLine = line => { try { const r = JSON.parse(line); return r && typeof r === 'object' && !Array.isArray(r) ? r : null; } catch { return null; } };
const nativeIso = ms => new Date(ms).toISOString();

/**
 * One metadata row from a worker's OWN turn record (the caller has already admitted the record to the
 * child's own turn), or null: its turn_context cwd, its token_count context reading (the same
 * interpretation as the root, lib/live_feed_stats/codex.js) or its task_complete duration_ms. Each row
 * names the child's thread and own turn and carries the record's own clock.
 */
function workChildOwnMetadata(record, child, parentId) {
  const p = record?.payload, at = workQuestionNativeMs(record?.timestamp);
  if (!p || typeof p !== 'object' || !at || !child?.id || !child.ownTurn) return null;
  const base = { kind: 'meta', abs_ms: at, agent_id: child.id, work_child_turn: child.ownTurn,
    work_child_metadata_source: WORK_CHILD_METADATA_SOURCE, work_child_metadata_stated_at: nativeIso(at) };
  if (record.type === 'turn_context') {
    const cwd = typeof p.cwd === 'string' ? p.cwd : '';
    if (p.turn_id !== child.ownTurn || !cwd.startsWith('/') || Buffer.byteLength(cwd) > 4096 || /[\x00-\x1f\x7f]/.test(cwd)) return null;
    return { ...base, work_child_metadata_record: 'turn_context', cwd };
  }
  if (record.type === 'event_msg' && p.type === 'token_count' && p.info && typeof p.info === 'object') {
    const used = codexContextUsedTokens(p.info.last_token_usage), windowTokens = p.info.model_context_window;
    const usage = {};
    if (Number.isSafeInteger(used) && used > 0) usage.context_used_tokens = used;
    if (Number.isSafeInteger(windowTokens) && windowTokens > 0) usage.context_window_tokens = windowTokens;
    if (!Object.keys(usage).length) return null;
    return { ...base, work_child_metadata_record: 'token_count', usage: { ...usage, source: 'codex-rollout', stated_at: nativeIso(at) } };
  }
  if (record.type === 'event_msg' && p.type === 'task_complete' && p.turn_id === child.ownTurn
    && Number.isSafeInteger(p.duration_ms) && p.duration_ms >= 0 && p.duration_ms <= MAX_REPORTED_TURN_MS) {
    return { ...base, work_child_metadata_record: 'task_complete', reported_turn_duration_ms: p.duration_ms,
      reported_turn_duration_source: 'native-own-child-reported-turn-duration',
      reported_turn_duration_semantics: 'native-reported-turn-interval',
      reported_turn_duration_provenance: { source: WORK_CHILD_METADATA_SOURCE, native_record: 'task_complete',
        child_thread_id: child.id, child_turn_id: child.ownTurn, parent_thread_id: parentId, completed_at: nativeIso(at) } };
  }
  return null;
}
const bindingKey = wt => JSON.stringify([wt?.transcript_path, wt?.session_id, wt?.thread_id, wt?.linked_at,
  wt?.source || 'local', wt?.host || '', wt?.remote_host || '', wt?.codex_originator]);
// Cleanup can retract prior source-owned rows only from the same immutable read
// and exact native query. These metadata checks do not grant body authority.
function workQuestionSourceIdentity(file, homeDir) {
  try {
    const st = fs.lstatSync(file), real = fs.realpathSync(file);
    const root = fs.realpathSync(path.join(homeDir, '.codex/sessions'));
    if (!st.isFile() || st.isSymbolicLink() || !real.startsWith(root + path.sep)) return null;
    return { full: JSON.stringify([real, st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs]),
      birth: JSON.stringify([real, st.dev, st.ino]) };
  } catch { return null; }
}
function workQuestionNativeMs(value) {
  const m = typeof value === 'string' && value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?Z$/);
  const ms = m && Date.parse(value);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const d = new Date(ms);
  return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()]
    .every((v, i) => v === Number(m[i + 1])) ? ms : null;
}

function workRecordOwned(record, threadId, sessionId, turnId, rootTurnId) {
  const layers = [record, record?.payload];
  for (let i = 0; i < layers.length; i++) {
    const value = layers[i];
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    if (value.host || value.remote_host || value.invalid_attribution || value.invalidAttribution) return false;
    for (const key of ['metadata', 'internal_chat_message_metadata_passthrough']) if (Object.hasOwn(value, key)) {
      if (!value[key] || typeof value[key] !== 'object' || Array.isArray(value[key]) || layers.length >= 16) return false;
      layers.push(value[key]);
    }
    for (const [keys, expected] of [[['thread_id', 'threadId'], threadId], [['session_id', 'sessionId'], sessionId],
      [['turn_id', 'turnId'], turnId], [['root_turn_id', 'rootTurnId'], rootTurnId]])
      for (const key of keys) if (Object.hasOwn(value, key) && value[key] !== expected) return false;
  }
  return true;
}

function nativeWorkHeader(record, parentId, childId = null) {
  const p = record?.payload;
  if (record?.type !== 'session_meta' || !p || p.originator !== 'codex_work_desktop'
    || p.id !== (childId || parentId) || p.host || p.remote_host || p.invalid_attribution || p.invalidAttribution
    || p.thread_id && p.thread_id !== (childId || parentId) || p.threadId && p.threadId !== (childId || parentId)
    || p.sessionId && p.sessionId !== parentId || p.execution_mode && p.execution_mode !== 'local') return false;
  if (Object.hasOwn(p, 'parentThreadId') && p.parentThreadId !== (childId ? parentId : null)) return false;
  if (!childId) return (!p.session_id || p.session_id === parentId) && !p.parent_thread_id
    && p.thread_source !== 'subagent' && !p.source?.subagent;
  const spawn = p.source?.subagent?.thread_spawn;
  return (p.parent_thread_id === parentId || spawn?.parent_thread_id === parentId)
    && (!p.parent_thread_id || p.parent_thread_id === parentId)
    && (!spawn?.parent_thread_id || spawn.parent_thread_id === parentId)
    && (!p.session_id || p.session_id === parentId) && p.thread_source !== 'user';
}

// The native started activity must join an actual spawn call in this exact parent turn.
function workChildRegistrations(state, lines) {
  for (const line of lines) {
    const r = parseLine(line), p = r?.payload;
    if (!p) continue;
    if (r.type === 'session_meta' && !nativeWorkHeader(r, state.parentId)) {
      state.turn = ''; state.calls.clear(); state.children.clear(); state.invalid = true; break;
    }
    if (state.invalid) continue;
    if (p.thread_id && p.thread_id !== state.parentId || p.host || p.remote_host || p.invalid_attribution) continue;
    if (r.type === 'event_msg' && p.type === 'task_started') {
      if (!workRecordOwned(r, state.parentId, state.parentId, p.turn_id, p.turn_id)) continue;
      state.turn = NATIVE_ID.test(p.turn_id || '') ? p.turn_id : '';
      state.rootTurns.add(state.turn); state.calls.clear(); state.children.clear(); state.ended = false;
      state.turnAt = Date.parse(r.timestamp || '') || 0;
      while (state.rootTurns.size > 256) state.rootTurns.delete(state.rootTurns.values().next().value);
      continue;
    }
    if (!state.turn || state.ended) continue;
    if (!workRecordOwned(r, state.parentId, state.parentId, state.turn, state.turn)) continue;
    const statedTurn = p.turn_id || p.internal_chat_message_metadata_passthrough?.turn_id;
    if (p.thread_id && p.thread_id !== state.parentId || statedTurn && statedTurn !== state.turn) continue;
    if (r.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(p.type)) { state.ended = true; continue; }
    if (isCodexSpawnAgentCall(r)) {
      if (!NATIVE_ID.test(p.call_id || '')) continue;
      let input; try { input = JSON.parse(p.arguments || '{}'); } catch { input = {}; }
      const prompt = typeof input.message === 'string' ? input.message : typeof input.prompt === 'string' ? input.prompt : '';
      state.calls.set(p.call_id, { at: Date.parse(r.timestamp || '') || 0, prompt: /^gAAAAA/.test(prompt) ? '' : prompt.slice(0, 4000) });
      while (state.calls.size > 128) state.calls.delete(state.calls.keys().next().value);
      continue;
    }
    const activity = codexSubAgentActivityStart(r);
    let agentId = '', callId = '', name = '';
    if (activity && activity.threadId === state.parentId && activity.turnId === state.turn) {
      agentId = activity.agentId; callId = activity.callId; name = activity.agentPath;
    } else if (r.type === 'response_item' && p.type === 'function_call_output' && state.calls.has(p.call_id)) {
      agentId = codexAgentIdFromSpawnOutput(p); callId = p.call_id;
    }
    const call = state.calls.get(callId);
    const registeredAt = Date.parse(r.timestamp || '') || 0;
    if (!call || !call.at || registeredAt < call.at || !NATIVE_ID.test(agentId) || agentId === state.parentId
      || state.children.has(agentId) || state.children.size >= MAX_CHILDREN) continue;
    state.children.set(agentId, { id: agentId, name, at: registeredAt,
      prompt: call.prompt, rootTurn: state.turn, parser: createCodexRolloutParser(), offset: 0, path: '',
      admitted: false, ownTurn: '', candidate: '', pending: [], open: new Set(), gates: 0, state: 'unknown' });
  }
}

// Shared pure own-child admission/projection. Native file leases and refusal cleanup
// stay with the caller; offline replay supplies only recorded rows and no cleanup authority.
function workChildEventsFromLines(work, child, lines, cleanRefusedQuestion = () => {}) {
  const rows = [];
  // A context reading comes with every response: one row per read (the newest), so a long lane's
  // readings cannot crowd its tool and note rows out of the bounded turn window.
  let newestUsage = null;
  const consume = record => {
    const p = record.payload || {}, absMs = Date.parse(record.timestamp || '') || 0;
    if (!absMs || absMs < child.ownAt || !workRecordOwned(record, child.id, work.parentId, child.ownTurn, child.rootTurn)) return;
    const statedTurn = p.turn_id || p.internal_chat_message_metadata_passthrough?.turn_id;
    if (p.thread_id && p.thread_id !== child.id || statedTurn && statedTurn !== child.ownTurn
      || p.host || p.remote_host || p.invalid_attribution) return;
    child.lastMs = absMs || child.lastMs;
    cleanRefusedQuestion(record);
    for (const item of child.parser.push(record)) {
      const event = item?.event;
      if (!event?.kind) continue;
      if (event.kind === 'tool_start') child.open.add(`${event.name}:${event.abs_ms}`);
      if (event.kind === 'tool_end') {
        const key = [...child.open].find(k => k.startsWith(`${event.name}:`)); if (key) child.open.delete(key);
      }
      if (event.kind === 'gate_open' && !event.async_question) child.gates++;
      if (event.kind === 'gate_answered' && !event.async_question) child.gates = Math.max(0, child.gates - 1);
      if (event.kind === 'meta' && event.model) {
        if (child.model && child.model !== event.model && !event.effort) event.effort_cleared = true;
        child.model = event.model;
      }
      if (event.kind === 'stop') {
        if (child.open.size || child.gates) { child.state = 'unknown'; continue; }
        child.state = 'done';
      } else if (event.kind === 'gate_open' && !event.async_question) child.state = 'blocked';
      else if (event.kind === 'gate_answered' && !event.async_question && !child.gates) child.state = 'working';
      rows.push({ ...event, ...(event.kind === 'prompt' ? { native_child_query: true, prompt_origin: 'child' } : {}), agent_id: child.id, work_child_turn: child.ownTurn });
    }
    if (record.type === 'event_msg' && p.type === 'turn_aborted') child.state = 'cancelled';
    const own = workChildOwnMetadata(record, child, work.parentId);
    if (own?.usage) newestUsage = own;
    else if (own) rows.push(own);
  };
  for (const line of lines) {
    const r = parseLine(line), p = r?.payload;
    if (!p) continue;
    if (r.type === 'session_meta') {
      // Work copies the parent's history into a worker file before its own turn.
      if (p.id !== child.id && p.id !== work.parentId) child.admitted = false;
      child.ownTurn = ''; child.candidate = ''; child.pending = [];
      continue;
    }
    if (!child.admitted) break;
    if (r.type === 'event_msg' && p.type === 'task_started') {
      const at = Date.parse(r.timestamp || '') || 0;
      child.ownTurn = ''; child.pending = []; child.candidate = ''; child.rootOnlyQuestionCalls = new Map();
      if (NATIVE_ID.test(p.turn_id || '') && !work.rootTurns.has(p.turn_id) && at >= child.at
        && workRecordOwned(r, child.id, work.parentId, p.turn_id, child.rootTurn)) {
        child.candidate = p.turn_id; child.pending = [r];
      }
      continue;
    }
    if (!child.ownTurn && child.candidate) {
      child.pending.push(r);
      if (child.pending.length > 128) { child.pending = []; child.candidate = ''; continue; }
      if (r.type === 'turn_context' && p.turn_id === child.candidate) {
        if (!workRecordOwned(r, child.id, work.parentId, child.candidate, child.rootTurn)) { child.pending = []; child.candidate = ''; continue; }
        child.ownTurn = child.candidate; child.candidate = ''; child.state = 'working';
        child.ownAt = Date.parse(child.pending[0].timestamp || '') || 0;
        child.parser = createCodexRolloutParser({ workChildRootOnlyQuestion: true }); child.open.clear(); child.gates = 0;
        if (child.prompt && !child.promptEmitted) rows.push({ kind: 'prompt', abs_ms: Date.parse(child.pending[0].timestamp),
          text: child.prompt.slice(0, 200), full_prompt: child.prompt, prompt_origin: 'child', agent_id: child.id,
          work_child_turn: child.ownTurn });
        child.promptEmitted = true;
        for (const pending of child.pending) consume(pending);
        child.pending = [];
      }
      continue;
    }
    if (child.ownTurn) consume(r);
  }
  if (newestUsage) rows.push(newestUsage);
  return rows;
}

// Offline source adapter for the same production child registration and parser.
// This grants no filesystem acquisition or live-observation proof.
function createWorkChildRecordingReplay(watch) {
  const work = { parentId: workParentId(watch), turn: '', turnAt: 0, ended: false,
    rootTurns: new Set(), calls: new Map(), children: new Map() };
  let admitted = false;
  return { push(parentLines, recordedChildren, cutoffMs = Infinity) {
    if (!isWorkRolloutWatch({ ...watch, codex_originator: 'codex_work_desktop' })) return [];
    if (!admitted) {
      const header = parentLines.map(parseLine).find(r => r?.type === 'session_meta');
      if (!nativeWorkHeader(header, work.parentId)) return [];
      admitted = true;
    }
    workChildRegistrations(work, parentLines);
    const events = [];
    for (const child of work.children.values()) {
      const all = recordedChildren?.[child.id];
      if (!Array.isArray(all)) continue;
      const records = all.map(row => row?.record).filter(record => record
        && (!Number.isFinite(Date.parse(record.timestamp || '')) || Date.parse(record.timestamp) <= cutoffMs));
      if (!child.admitted) {
        if (!nativeWorkHeader(records[0], work.parentId, child.id)) continue;
        child.admitted = true;
      }
      const seen = child.recordingRows || 0;
      if (records.length < seen) continue;
      events.push(...workChildEventsFromLines(work, child, records.slice(seen).map(JSON.stringify)));
      child.recordingRows = records.length;
    }
    return events;
  } };
}

/**
 * The native parent thread id of a Work watch. The board's picker links a local Codex rollout with
 * session_id = that rollout's own basename ("rollout-<time>-<thread>", W1 2026-10-21), not the bare
 * thread id the rollout records carry; only that exact basename maps to the thread id its file name
 * states. Any other session_id is kept as is, so a foreign value still admits nothing.
 */
function workParentId(wt) {
  const sid = String(wt?.session_id || wt?.thread_id || '');
  const file = typeof wt?.transcript_path === 'string' ? wt.transcript_path : '';
  const base = path.basename(file, '.jsonl');
  const thread = file ? rolloutThreadId(file) : '';
  return thread && (sid === base || sid === `${base}.jsonl`) ? thread : sid;
}

/**
 * The root rollout lines one read hands to the stats reader (lib/live_feed_stats/codex.js): the newest
 * own record of the current root turn, with that turn's task_started, is carried in front of the next
 * read that holds a token_count (codexTurnTokenStatsLines, shared with the Codex Desktop/CLI notes tail).
 */
const workStatsLines = codexTurnTokenStatsLines;

/** ON unless the env var is explicitly an off token (read live, like the notes adapter's flag). */
function envFlagEnabled() {
  return !/^(0|false|no|off)$/i.test(String(process.env[FLAG_ENV] || '').trim());
}

/** A linked Work task this adapter follows: the Work stamp, local, with a rollout path. */
function isWorkRolloutWatch(wt) {
  return isChatGptWorkWatch(wt) && (!wt.source || wt.source === 'local') && !wt.host && !wt.remote_host
    && (!wt.execution_mode || wt.execution_mode === 'local')
    && typeof wt.transcript_path === 'string' && wt.transcript_path.trim() !== '';
}

/**
 * Synchronous resumed read for the terminal settle: complete lines from `fromOffset` (a prior
 * newline boundary) to EOF. Refuses (null) a first read, a shrunk/replaced file, or a delta larger
 * than `maxBytes` — those stay with the async reader and its catch-up/cap rules.
 */
function readResumedLinesSync(filePath, fromOffset, maxBytes) {
  if (!Number.isSafeInteger(fromOffset) || fromOffset < 0) return null;
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size < fromOffset || size - fromOffset > maxBytes) return null;
    const len = size - fromOffset;
    if (!len) return { lines: [], nextOffset: fromOffset };
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = fs.readSync(fd, buf, got, len - got, fromOffset + got);
      if (!n) break;
      got += n;
    }
    const lastNl = buf.subarray(0, got).lastIndexOf(0x0a);
    if (lastNl < 0) return { lines: [], nextOffset: fromOffset };
    const lines = buf.subarray(0, lastNl + 1).toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean);
    return { lines, nextOffset: fromOffset + lastNl + 1 };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Pure: feed whole rollout LINES through one parser and return the live-feed events they complete,
 * in order. A line that is not a JSON object is skipped. Rows dated before `floorMs` are parsed (the
 * reader still needs them to pair tool calls with their results) but not returned. Used by the
 * adapter below and by the offline grader (lib/signal_session/livefeed_asserts.js), so the two can
 * never read a Work rollout differently.
 */
function workRolloutEventsFromLines(parser, lines, { floorMs = 0 } = {}) {
  const events = [];
  for (const line of Array.isArray(lines) ? lines : []) {
    const text = typeof line === 'string' ? line.trim() : '';
    if (!text) continue;
    let record;
    try {
      record = JSON.parse(text);
    } catch {
      continue;
    }
    for (const item of parser.push(record)) {
      const event = item && item.event;
      if (!event || !event.kind) continue;
      if (floorMs && Number.isFinite(event.abs_ms) && event.abs_ms < floorMs) continue;
      events.push(event);
    }
  }
  return events;
}

/**
 * Create the Work rollout adapter. The live-feed service calls `pump(taskId, wt, nowMs)` for every
 * task on every poll; only a linked Work task does any work. `pump` never blocks: it schedules one
 * background read whose rows land in the ring for the next poll, and returns that read's promise
 * (tests await it; production ignores it), or null when nothing was scheduled.
 *
 * @param {object} options
 * @param {object} options.ring           the live-feed ring (append target)
 * @param {boolean|Function} [options.enabled] static bool or predicate; default = the env flag
 * @param {string} [options.homeDir]      home for the path guard (tests pass a temporary home)
 * @param {Function} [options.now]        clock (tests)
 * @param {number} [options.ttlMs]        debounce window (default 1000 ms)
 * @param {number} [options.initialBytes] first-read window (default 256 KB)
 * @param {number} [options.maxBytes]     most bytes one read takes (default 512 KB)
 * @param {number} [options.maxTasks]     files followed at once (default 100)
 */
function createChatGptWorkRolloutAdapter(options = {}) {
  const ring = options.ring || null;
  const homeDir = options.homeDir || os.homedir();
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs >= 0 ? options.ttlMs : DEFAULT_TTL_MS;
  const initialBytes =
    Number.isFinite(options.initialBytes) && options.initialBytes > 0 ? options.initialBytes : DEFAULT_INITIAL_TAIL_BYTES;
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_DELTA_BYTES;
  const maxTasks = Number.isInteger(options.maxTasks) && options.maxTasks > 0 ? options.maxTasks : DEFAULT_MAX_TASKS;
  const enabledOpt = options.enabled;

  function enabled() {
    if (typeof enabledOpt === 'function') return !!enabledOpt();
    if (typeof enabledOpt === 'boolean') return enabledOpt;
    return envFlagEnabled();
  }

  /** @type {Map<string, object>} taskId → { path, offset, parser, lastReadAt, growthFlagged, tail }. Map = LRU. */
  const states = new Map();

  function evictLru() {
    while (states.size > maxTasks) {
      const oldest = states.keys().next().value;
      if (oldest === undefined) break;
      states.delete(oldest);
    }
  }

  function ensureState(taskId, wt) {
    const key = String(taskId || '');
    const path = wt.transcript_path.trim();
    let s = states.get(key);
    const binding = bindingKey(wt);
    if (s && s.binding !== binding) {
      // Re-linked to a different rollout: start over, carrying nothing across.
      states.delete(key);
      s = null;
    }
    if (!s) {
      s = {
        path,
        binding, watchRef: wt,
        offset: null, // null = first read
        parser: createCodexRolloutParser(),
        lastReadAt: -Infinity,
        growthFlagged: false,
        // Terminal settle (settleTerminal) coordination: a synchronous catch-up bumps readEpoch so
        // an async read that began before it discards its now-stale bytes; childPhase marks the
        // async read's child step, during which settle does not run.
        readEpoch: 0,
        childPhase: false,
        parentAdmitted: null,
        wt: { ...wt }, // copy prevents an in-flight relink from altering stats attribution
        work: { parentId: workParentId(wt), turn: '', turnAt: 0, ended: false,
          rootTurns: new Set(), calls: new Map(), children: new Map() },
        statsCarry: { turn: '', record: '' }, // workStatsLines
        tail: null,
      };
      s.tail = wrapNonOverlapping(() => tailOnce(key));
      states.set(key, s);
      evictLru();
    } else {
      states.delete(key);
      states.set(key, s);
      s.wt = { ...wt }; s.watchRef = wt;
    }
    return s;
  }

  /** One read for a task: new bytes → rows → ring. Never throws; returns the number of rows added. */
  async function tailOnce(taskId) {
    const s = states.get(String(taskId || ''));
    if (!s || !ring) return 0;
    const current = () => enabled() && states.get(String(taskId || '')) === s && bindingKey(s.watchRef) === s.binding
      && isWorkRolloutWatch(s.watchRef);
    let resolved;
    try {
      resolved = assertAllowedCodexTranscriptPath(s.path, homeDir);
    } catch {
      return 0;
    }
    const cleanupParentBefore = workQuestionSourceIdentity(resolved, homeDir);
    const epoch = s.readEpoch;
    let head;
    try { head = await readChildRolloutForward(resolved, 0, { maxBytes: 64 * 1024 }); } catch { return 0; }
    if (!current() || s.readEpoch !== epoch) return 0;
    const parentAdmitted = nativeWorkHeader(parseLine(head.lines[0]), s.work.parentId);
    s.parentAdmitted = parentAdmitted;
    let res;
    try {
      res = await readNewRolloutBytes(resolved, s.offset, { initialBytes, maxBytes });
    } catch {
      return 0; // missing / unreadable: nothing added, position kept
    }
    // A terminal settle consumed bytes while this read was pending: these bytes are stale (the
    // parser already saw them). Drop them; the next read resumes at the settled offset.
    if (!current() || s.readEpoch !== epoch) return 0;
    // A file that shrank was replaced: read it as new, with a fresh reader.
    const restarted = s.offset != null && res.size < s.offset;
    if (restarted) {
      s.parser = createCodexRolloutParser();
      s.statsCarry = { turn: '', record: '' };
    }
    const firstRead = s.offset == null || restarted;
    let floorMs = 0;
    if (firstRead) {
      const turnStartMs = ring.snapshot(taskId, null).t0_abs_ms;
      floorMs = turnStartMs ? Math.max(0, turnStartMs - 1) : 0;
    }
    let events;
    try {
      events = workRolloutEventsFromLines(s.parser, res.lines, { floorMs });
    } catch {
      return 0;
    }
    s.offset = res.nextOffset;
    if (res.capped) s.growthFlagged = true;
    // U11: the same new lines carry the usage reading (event_msg/token_count) and the turn token counts
    // (token_usage_record, own thread only). Effort needs nothing here — the shared parser already turns
    // turn_context into the turn's meta row.
    try {
      const stats = statsFor(s.wt, workStatsLines(s.statsCarry, s.work.parentId, res.lines),
        { reader: 'codex', threadId: s.work.parentId });
      if (stats && stats.usage) recordTaskStats(ring, taskId, s.wt, { usage: stats.usage });
    } catch {
      /* a usage reading can never break the feed */
    }
    let appended = events.length ? ring.append(taskId, events) : 0;
    if (parentAdmitted) {
      workChildRegistrations(s.work, res.lines);
      const cleanupParentAfter = workQuestionSourceIdentity(resolved, homeDir);
      const cleanupParent = cleanupParentBefore?.full === cleanupParentAfter?.full ? cleanupParentAfter : null;
      s.childPhase = true;
      try { appended += await tailWorkChildren(taskId, s, current, cleanupParent); } finally { s.childPhase = false; }
    }
    return appended;
  }

  function observeWorkChild(taskId, child, current, state) {
    if (current()) ring.observeSubagent(taskId, { id: child.id, name: child.nickname || child.name || '',
      type: child.role || 'worker', state, abs_ms: child.lastMs || child.at });
  }

  // Root-only question refusal cleanup for one child read. `scope` (ring entry, ring turn, parent
  // turn) is captured before the read; cleanupParent/cleanupSource are the before/after identities
  // of the parent and child files around it, so a changed file grants no cleanup.
  function workChildQuestionCleaner(taskId, s, child, current, cleanupParent, cleanupFile, cleanupSource, scope) {
    const { cleanupEntry, cleanupTurn, parentTurn } = scope;
    return record => {
      const p = record.payload || {}, at = workQuestionNativeMs(record.timestamp), id = p.call_id;
      if (!cleanupParent || !cleanupSource || !at || !NATIVE_ID.test(id || '')) return;
      const calls = child.rootOnlyQuestionCalls || (child.rootOnlyQuestionCalls = new Map());
      if (record.type === 'response_item' && p.type === 'function_call' && p.name === 'request_user_input') {
        let args;
        try { if (typeof p.arguments !== 'string' || p.arguments.length > 131072) return; args = JSON.parse(p.arguments); } catch { return; }
        const questions = normalizeQuestions(args?.questions);
        if (!questions) return;
        const item = { at, questionsSha: createHash('sha256').update(JSON.stringify(questions)).digest('hex'),
          ownTurn: child.ownTurn, birth: cleanupSource.birth };
        const old = calls.get(id);
        if (old) { if (JSON.stringify(old) !== JSON.stringify(item)) calls.set(id, { invalid: true }); return; }
        if (calls.size < MAX_CHILD_QUESTION_CALLS) calls.set(id, item);
        return;
      }
      if (record.type !== 'response_item' || p.type !== 'function_call_output') return;
      const call = calls.get(id);
      if (!call || call.invalid || call.ownTurn !== child.ownTurn || call.birth !== cleanupSource.birth || at < call.at
        || p.success === true || p.output !== 'request_user_input can only be used by the root thread') return;
      const ownTurn = child.ownTurn;
      const cleanupCurrent = () => current() && ring.ensure(taskId) === cleanupEntry && cleanupEntry.turn_id === cleanupTurn
        && s.work.turn === parentTurn && s.work.children.get(child.id) === child && child.admitted && child.ownTurn === ownTurn
        && workQuestionSourceIdentity(s.path, homeDir)?.full === cleanupParent.full
        && workQuestionSourceIdentity(cleanupFile, homeDir)?.full === cleanupSource.full;
      ring.clearWorkChildRootOnlyQuestion?.(taskId, { source: 'work-child-root-only-question', native_root_only_refusal: true,
        agent_id: child.id, work_child_turn: ownTurn, call_id: id, open_abs_ms: call.at, answered_abs_ms: at,
        questions_sha256: call.questionsSha, tool_end_detail: '',
        // Legacy formats without an answer payload need no answer digest. If
        // any exact retained copy has one, require the native refusal digest;
        // never accept a coincident independently selected answer.
        ...([...cleanupEntry.events, ...cleanupEntry.thread_events].some(event => event.agent_id === child.id
          && event.work_child_turn === ownTurn && event.kind === 'gate_answered'
          && cleanupEntry.event_abs_ms.get(event.seq) === at && Object.hasOwn(event, 'answers'))
          ? { answers_sha256: createHash('sha256').update(JSON.stringify(normalizeAnswers(p.output))).digest('hex') } : {})
      }, { ringEntry: cleanupEntry, turnId: cleanupTurn, current: cleanupCurrent });
      calls.delete(id);
    };
  }

  const childCleanupScope = (taskId, s) => {
    const cleanupEntry = ring.ensure(taskId);
    return { cleanupEntry, cleanupTurn: cleanupEntry.turn_id, parentTurn: s.work.turn };
  };

  async function tailWorkChildren(taskId, s, current, cleanupParent) {
    let appended = 0;
    for (const child of s.work.children.values()) {
      if (!current()) break;
      const observe = state => observeWorkChild(taskId, child, current, state);
      if (!child.path) {
        try { child.path = findCodexAgentRolloutPath(child.id, homeDir) || ''; } catch {}
      }
      if (!child.path) { observe('unknown'); continue; }
      const scope = childCleanupScope(taskId, s);
      let cleanupFile = '', cleanupBefore = null;
      let result;
      try {
        const file = assertAllowedCodexTranscriptPath(child.path, homeDir);
        if (!path.basename(file).endsWith(`-${child.id}.jsonl`)) { observe('unknown'); continue; }
        cleanupFile = file; cleanupBefore = workQuestionSourceIdentity(file, homeDir);
        result = await readChildRolloutForward(file, child.offset, { maxBytes });
      } catch { observe('unknown'); continue; }
      if (!current()) break;
      const cleanupAfter = workQuestionSourceIdentity(cleanupFile, homeDir);
      const cleanupSource = cleanupBefore?.full === cleanupAfter?.full ? cleanupAfter : null;
      if (child.offset && result.size < child.offset) { observe('unknown'); continue; }
      if (!child.offset) {
        const header = parseLine(result.lines[0]);
        if (!nativeWorkHeader(header, s.work.parentId, child.id)) { observe('unknown'); continue; }
        const facts = codexChildFactsFromRecords([{ record: header }]);
        child.nickname = facts.nickname; child.role = facts.role; child.admitted = true;
      }
      if (!child.admitted) continue;
      child.offset = result.nextOffset;
      const cleanRefusedQuestion = workChildQuestionCleaner(taskId, s, child, current, cleanupParent, cleanupFile, cleanupSource, scope);
      const rows = workChildEventsFromLines(s.work, child, result.lines, cleanRefusedQuestion);
      if (current() && rows.length) appended += ring.append(taskId, rows);
      observe(child.admitted ? child.state : 'unknown');
    }
    return appended;
  }

  /**
   * The terminal settle's child step (GF-W7): a parent-early-done task turns Done on the poll where
   * the watcher sees the CHILD's task_complete, which the async child read has not yet turned into
   * the lane's stop row — the lane stayed Working for one poll after the task's Done. This applies
   * the child bytes already on disk, synchronously, so the same publication carries the lane's
   * terminal state. Only children an async read already admitted (native header, offset past it)
   * in the current parent turn, only a resumed delta of at most maxBytes from a still-grown file;
   * the same own-turn admission and parser (workChildEventsFromLines) apply, so a foreign or
   * replaced file or another turn's lines apply nothing, and a child that has not natively
   * finished keeps its state. Offsets are child-local: the async read takes child.offset only in
   * its child step, which settle never overlaps (childPhase).
   */
  function settleWorkChildren(taskId, s, current, cleanupParent) {
    let appended = 0;
    for (const child of s.work.children.values()) {
      if (!current()) break;
      if (!child.admitted || !child.offset || !child.path || child.rootTurn !== s.work.turn) continue;
      const scope = childCleanupScope(taskId, s);
      let file, res, cleanupSource;
      try {
        file = assertAllowedCodexTranscriptPath(child.path, homeDir);
        if (!path.basename(file).endsWith(`-${child.id}.jsonl`)) continue;
        const cleanupBefore = workQuestionSourceIdentity(file, homeDir);
        res = readResumedLinesSync(file, child.offset, maxBytes);
        const cleanupAfter = workQuestionSourceIdentity(file, homeDir);
        cleanupSource = cleanupBefore?.full === cleanupAfter?.full ? cleanupAfter : null;
      } catch { continue; }
      if (!res || !res.lines.length) continue;
      child.offset = res.nextOffset;
      const cleanRefusedQuestion = workChildQuestionCleaner(taskId, s, child, current, cleanupParent, file, cleanupSource, scope);
      const rows = workChildEventsFromLines(s.work, child, res.lines, cleanRefusedQuestion);
      if (rows.length) appended += ring.append(taskId, rows);
      observeWorkChild(taskId, child, current, child.admitted ? child.state : 'unknown');
    }
    return appended;
  }

  /**
   * Terminal settle: pump runs this synchronously on a poll that serves a Work task as Done (the
   * service pumps every tail adapter before taking the ring snapshot). The board's Done decision
   * comes from the watcher, which can see the rollout's task_complete before this adapter's background read has turned those same bytes into
   * the ring's stop row; that poll used to serve Done with stop_text null and an Orchestra-observed
   * elapsed clock, corrected one poll later (R12b/W4a). This reads the bytes already on disk past
   * the last complete line, through the same parser, so the first Done carries the native final
   * text and the stop clock. Bounded: only after a first read, only a resumed delta of at most
   * maxBytes, never while the async read is in its child step; any refusal leaves the old path.
   * Then the admitted child lanes settle the same way (settleWorkChildren), even when the parent
   * wrote nothing new. Never throws; returns the number of rows added.
   */
  function settleTerminal(taskId, wt) {
    try {
      if (!ring || !enabled() || !isWorkRolloutWatch(wt)) return 0;
      const key = String(taskId || '');
      const s = states.get(key);
      if (!s || s.offset == null || s.childPhase || s.binding !== bindingKey(wt) || bindingKey(s.watchRef) !== s.binding) return 0;
      const current = () => enabled() && states.get(key) === s && bindingKey(s.watchRef) === s.binding && isWorkRolloutWatch(s.watchRef);
      const resolved = assertAllowedCodexTranscriptPath(s.path, homeDir);
      const cleanupParentBefore = workQuestionSourceIdentity(resolved, homeDir);
      const res = readResumedLinesSync(resolved, s.offset, maxBytes);
      if (!res) return 0;
      let appended = 0;
      if (res.lines.length) {
        s.readEpoch += 1;
        s.offset = res.nextOffset;
        const events = workRolloutEventsFromLines(s.parser, res.lines);
        try {
          const stats = statsFor(s.wt, workStatsLines(s.statsCarry, s.work.parentId, res.lines),
            { reader: 'codex', threadId: s.work.parentId });
          if (stats && stats.usage) recordTaskStats(ring, key, s.wt, { usage: stats.usage });
        } catch { /* a usage reading can never break the feed */ }
        appended = events.length ? ring.append(key, events) : 0;
        if (s.parentAdmitted === true) workChildRegistrations(s.work, res.lines);
      }
      if (s.parentAdmitted === true) {
        const cleanupParentAfter = workQuestionSourceIdentity(resolved, homeDir);
        const cleanupParent = cleanupParentBefore?.full === cleanupParentAfter?.full ? cleanupParentAfter : null;
        appended += settleWorkChildren(key, s, current, cleanupParent);
      }
      return appended;
    } catch {
      return 0;
    }
  }

  function pump(taskId, wt, nowMs, task) {
    try {
      if (!enabled()) return null; // off switch: no reads at all
      if (!isWorkRolloutWatch(wt)) return null;
      const t = Number.isFinite(nowMs) ? nowMs : now();
      const s = ensureState(taskId, wt);
      // The service pumps before it snapshots the ring: a task the board now serves as Done gets its
      // already-written terminal records synchronously, so this poll's first Done row is complete.
      if (taskLiveState(task)?.phase === 'done') settleTerminal(taskId, wt);
      if (t - s.lastReadAt < ttlMs) return null;
      s.lastReadAt = t;
      return s.tail(); // null while a previous read for this task is still running
    } catch {
      return null; // never throw into the feed
    }
  }

  return {
    pump,
    settleTerminal,
    enabled,
    drop: (taskId) => {
      states.delete(String(taskId || ''));
    },
    // test surface:
    _states: states,
    _tailOnce: tailOnce,
  };
}

module.exports = {
  createChatGptWorkRolloutAdapter,
  workParentId,
  createWorkChildRecordingReplay,
  workRolloutEventsFromLines,
  workChildOwnMetadata,
  workStatsLines,
  WORK_CHILD_METADATA_SOURCE,
  isWorkRolloutWatch,
  envFlagEnabled,
  FLAG_ENV,
  DEFAULT_INITIAL_TAIL_BYTES,
  DEFAULT_MAX_DELTA_BYTES,
  DEFAULT_TTL_MS,
  DEFAULT_MAX_TASKS,
};
