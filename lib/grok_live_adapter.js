'use strict';

/*
 * grok_live_adapter.js — Seam B pull adapter for grok CLI sessions (live-feed campaign R2c).
 *
 * grok has NO raw hook flow in production (the fake-HOME shim keeps the vendor-bug claude/cursor
 * taps quiet, and no grok-native tap is installed this wave), so live_turn_normalizer.
 * providerLogKey() returns '' for grok watches and the base live feed would serve lifecycle-only.
 * This adapter closes the gap the sanctioned way (the cowork audit-tail precedent,
 * lib/cowork_live_adapter.js): read the session's LIVE events.jsonl off disk OUTSIDE the
 * synchronous response path, map it (lib/grok_session_tracker.parseGrokSessionEvents), and append
 * LiveTurnEvents to the task's ring — the ring assigns seq/t and owns turn/FIFO.
 *
 * What the ring receives (tier 2 + gate kinds — the R2b-reviewed mapping, T2-upgraded by the L5
 * closure wave after the updates.jsonl liveness re-verification):
 *   meta          — model from events.jsonl turn_started.model_id, model+cwd from summary.json
 *   tool_start /  — events.jsonl tool_started/tool_completed (names + outcome only: the file
 *   tool_end        carries no args — detail stays '' by DATA HONESTY)
 *   gate_open     — native gate kind; retained questions (local, and SSH under a remote byte-range
 *                   lease) additionally join accepted ACP rawInput to the exact independently
 *                   completed native episode. Instant permission
 *                   pairs (wait_ms < GROK_INSTANT_GATE_MS) are folded away, never rendered.
 *   gate_answered — {waited_ms} (grok's own permission_resolved.wait_ms / question span)
 *   prompt / note — a SECOND live tail on updates.jsonl (parseGrokUpdatesRecords):
 *                   user_message_chunk → prompt, agent_thought_chunk / agent_message_chunk → note.
 *                   updates.jsonl is flushed INCREMENTALLY at message/tool boundaries — LIVE
 *                   mid-turn, re-verified 2026-07-12 (L5) in headless, ACP and TUI modes on
 *                   0.2.93 with a 100ms sampler; this supersedes the R2a "turn-end flush" claim.
 *                   NB grok's NATIVE hooks were probed the same day and carry NO assistant text
 *                   in 0.2.93 (evidence/l5/t2-liveness/) — the hook-tap route to T2 is dead; the
 *                   live updates tail is the real note channel.
 *   stop          — on turn_ended {outcome:'completed'}; text = the updates tail's last
 *                   agent_message_chunk (already read by the note channel). If the final message
 *                   has not landed yet the stop is HELD for a few polls (then emitted with its
 *                   text; after the retry budget it emits with '' rather than never). Cancelled
 *                   turns emit no stop row (cancel clears via task state — the cowork precedent).
 *   todo          — exact current-query native ACP plan after an independently successful
 *                   Todo tool result; no plan.json or task prose inference.
 *
 * RULES honored (core-implementation-notes §5, same as cowork):
 *   - poll_guard: wrapShortTtlMemo shares one disk read across the ~1s live-feed polls.
 *   - FAIL SAFE everywhere: missing/unlinked/unreadable session ⇒ append NOTHING (lifecycle-only).
 *   - bounded incremental reads: cold read is TAIL-bounded, then byte-offset resume on complete
 *     lines only (readAuditForward — the shared forward reader).
 */

const os = require('os');
const path = require('path');
const {SOURCE: GROK_QUESTION_SOURCE,collectGrokNativeQuestion,questionFileLease,questionSourceStat,hasNativeParentQuestion,tagQuestionEvents}=require('./grok_native_question');
const { assertValidSshHost } = require('./remote_cursor_tracker');
const { MAX_FILE_BYTES: GROK_REMOTE_MAX_BYTES } = require('./remote_grok_tracker');
const { wrapShortTtlMemo } = require('./poll_guard');
const { readAuditForward } = require('./cowork_live_adapter');
const {
  DEFAULT_TAIL_BYTES,
  assertAllowedGrokSessionDir,
  grokEventsPath,
  grokUpdatesPath,
  parseGrokSessionEvents,
  parseGrokUpdatesRecords,
  seedGrokWakeWork,
  enrichGrokToolDetails,
  readGrokSummary,
  grokStopTextFromUpdates,
  eventTimeMs: grokEventTimeMs,
} = require('./grok_session_tracker');
const { GROK_TURN_ENDED_SOURCE, GROK_CANCELLED_OUTCOMES, markCancelledTurn } = require('./live_feed_turn_outcome');
const { clamp, clampBlock, CAPS } = require('./live_turn_normalizer');
const { statsFor, recordTaskStats } = require('./live_feed_stats');
const { readGrokSignalsFile, readGrokUsageFile, grokTurnTokensFromUpdate } = require('./live_feed_stats/grok');
const { SOURCE: GROK_TODO_SOURCE, collectGrokNativeTodo } = require('./grok_native_todo');

const DEFAULT_POLL_DEBOUNCE_MS = 750; // ≈ one live-feed poll (mirrors the cowork adapter)
const STOP_TEXT_MAX_RETRIES = 4; // polls to wait for the updates.jsonl turn-end flush
// SSH reads updates.jsonl forward from its cursor in bounded chunks, so a cold or re-armed read of a
// large session reaches the turn's final message several polls after events.jsonl has ended the turn.
// The stop waits (up to this many polls) until the updates cursor has caught up with the file, so its
// text is the turn's own final message, as the local one-pass tail read gives it.
const STOP_TEXT_REMOTE_CATCHUP_POLLS = 60;
// A cold or re-armed SSH read consumes both channels from byte 0 in bounded chunks, so events.jsonl can
// reach the current turn while updates.jsonl is still turns behind. Served that way, the late prompts
// open turns after their own tool rows and the ACP join and question payload never meet their rows. The
// local poll reads both channels in one pass. While either SSH cursor is provably behind its file, the
// poll consumes and proves the chunk but holds it; once both have caught up, every held record is
// parsed in one batch, as the local one-pass read would. Bounded like the local verification bound.
const REMOTE_CATCHUP_HOLD_BYTES = 16 * 1024 * 1024;
const REMOTE_CATCHUP_HOLD_POLLS = 64;
// A held SSH question lease whose remote proof cannot be obtained (ssh transport, timeout) is unknown, not
// revoked: the poll serves nothing and keeps its cursors, and the next poll retries (review grok MEDIUM 2).
// After this many consecutive unknown polls the lease is revoked and the cursors re-read, as on a mismatch.
const QUESTION_LEASE_UNKNOWN_POLLS = 8;
// SSH forward-read failures that say nothing about the source itself: a transport error (no code), a
// timeout, a garbled reply, or a read that kept straddling appends. The poll is unknown: it keeps the served
// question payload, TODO and cursors (and any held catch-up), and the next poll re-reads the same bytes
// (review delta M-B, L-F). Any other code (a reset or identity code, an absent file, a malformed source, a
// line or size cap) is a real answer about the source and is handled as before. Bounded like the lease.
const GROK_REMOTE_TRANSIENT_CODES = new Set(['SOURCE_TIMEOUT', 'SOURCE_CHANGED', 'MALFORMED_RESPONSE', 'SOURCE_READ_FAILED', 'SOURCE_OUTPUT_CAP']);
function grokRemoteReadTransient(error) {
  const code = error && error.code;
  return !(typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code)) || GROK_REMOTE_TRANSIENT_CODES.has(code);
}

// An SSH forward read is provably behind its file only when it stopped at its byte limit with unread bytes
// left. A read that took everything available and left only a trailing partial line (grok mid-write, or a
// producer killed mid-line) has every complete record: it is caught up (review grok LOW 10).
function remoteReadBehind(read, limit) {
  return !!read && Number.isSafeInteger(read.offset) && Number.isSafeInteger(read.nextOffset) && Number.isSafeInteger(read.size)
    && read.nextOffset < read.size && read.size - read.offset > limit;
}

function isGrokSessionWatch(wt) {
  return !!(
    wt &&
    typeof wt === 'object' &&
    wt.kind === 'ide_agent' &&
    wt.provider === 'grok' &&
    typeof wt.session_dir === 'string' &&
    wt.session_dir.trim()
  );
}
function grokSourceAliasesValid(wt) {
  const source = wt?.source || 'local';
  if (!['local','ssh'].includes(source)) return false;
  // watch-link uses host:null for a local watch. This is an absent execution
  // host, not a native record alias or a valid SSH destination.
  if (source === 'local') return ['host','remote_host'].every(key => !Object.hasOwn(wt,key)
    || wt[key] === '' || key === 'host' && wt[key] === null);
  return typeof wt.host === 'string' && !!wt.host
    && (!Object.hasOwn(wt,'remote_host') || wt.remote_host === wt.host);
}

const GROK_BINDING_FIELDS = ['kind', 'provider', 'source', 'host', 'session_id', 'session_dir',
  'remote_host', 'model', 'linked_at', 'state_location', 'projects_root'];
// One native TODO occurrence: its own session, writer tool call, ACP plan event and content.
function grokTodoKey(event) {
  return JSON.stringify([event?.native_todo_cid || '', event?.native_todo_writer_tool_id || '',
    event?.native_todo_plan_event_id || '', event?.native_todo_content_sha256 || '']);
}
// The native TODO occurrences a task's ring already serves (any binding of the task's current turn entry).
function servedGrokTodoKeys(ring, taskId) {
  const keys = new Set();
  try {
    for (const event of ring.snapshot(taskId, null).events || []) {
      if (event && event.kind === 'todo' && !event.agent_id && event.native_todo_source === GROK_TODO_SOURCE) keys.add(grokTodoKey(event));
    }
  } catch { /* an unreadable ring serves nothing to skip */ }
  return keys;
}
// A fresh reader (a server restarted over its retained ring) re-reads the session from the start: the TODO plans the
// task's current turn already serves from this native source (this binding, or a sibling one whose linked_at an
// answered gate's resume re-stamped) since its last clear are the same native occurrences, and the latest of them is
// still the current TODO when no other row followed it (H29 G03, grok 1.0.62: a restart served the first plan again).
function retainedGrokTodo(ring, taskId, binding) {
  try {
    const entry = ring.ensure(taskId);
    let keys = new Set(), latest = null;
    for (const row of ring.threadSnapshot(taskId).events) {
      if (!row || row.agent_id || row.turn_id !== entry.turn_id) continue;
      if (row.kind === 'meta' && row.native_todo_cleared) { keys = new Set(); latest = null; continue; }
      if (row.kind !== 'todo' || row.native_todo_source !== GROK_TODO_SOURCE) continue;
      const own = row.native_todo_source_key === binding || grokSiblingBinding(row.native_todo_source_key, binding);
      if (own) keys.add(grokTodoKey(row));
      latest = own ? row : null;
    }
    return keys.size ? { servedTodoKeys: keys, todoProjection: latest, todoTurn: latest ? entry.turn_id : null } : null;
  } catch { return null; }
}
// The parent question payloads a binding's earlier reader served (row seq -> payload sha256), read before a fresh
// reader's first read withdraws them.
function retainedGrokQuestionPayloads(ring, taskId, binding) {
  try {
    const rows = ring.threadSnapshot(taskId).events.filter(row => row && row.kind === 'gate_open' && row.gate_kind === 'question'
      && !row.agent_id && !row.manual && row.source == null && row.grok_question_source === GROK_QUESTION_SOURCE
      && row.grok_question_source_key === binding && row.questions?.length && row.grok_question_payload_sha256);
    return rows.length ? new Map(rows.map(row => [row.seq, row.grok_question_payload_sha256])) : null;
  } catch { return null; }
}
function grokLiveBindingKey(wt) {
  return JSON.stringify(GROK_BINDING_FIELDS.map(key => wt?.[key] || ''));
}

// A resumed pause (a permission gate answered, watch_tracker.resumeWatchTracking) re-stamps
// linked_at without changing the native source: the same session file, host and identity. Rows a
// sibling binding already served are the same native occurrences, never new ones.
const GROK_LINKED_AT_INDEX = GROK_BINDING_FIELDS.indexOf('linked_at');
function grokSiblingBinding(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || a === b) return false;
  try {
    const x = JSON.parse(a), y = JSON.parse(b);
    return Array.isArray(x) && Array.isArray(y) && x.length === GROK_BINDING_FIELDS.length && y.length === x.length
      && x.every((value, i) => i === GROK_LINKED_AT_INDEX || value === y[i]);
  } catch { return false; }
}

// Two question-lease identities ([[dev:ino, prefix sha256], ...] for events/updates) name the same
// two files when every dev:ino matches; each lease separately proves its own prefix is current.
function sameQuestionFiles(a, b) {
  try {
    const x = JSON.parse(a), y = JSON.parse(b);
    return Array.isArray(x) && Array.isArray(y) && x.length === 2 && y.length === 2
      && x.every((pair, i) => Array.isArray(pair) && Array.isArray(y[i]) && typeof pair[0] === 'string' && pair[0] && pair[0] === y[i][0]);
  } catch { return false; }
}

function grokRecordHasExpectedSession(record, sessionId) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  return [record, record.params].every(obj => !obj || typeof obj !== 'object'
    || ['session_id', 'sessionId'].every(key => !Object.hasOwn(obj, key) || obj[key] === sessionId));
}

function grokCursorNeedsReset(error) {
  return error && ['SOURCE_TRUNCATED', 'INVALID_LINE_OFFSET'].includes(error.code);
}

function grokLiveSessionDir(wt, homeDir, remoteTracker) {
  if (wt.source !== 'ssh') {
    const dir = assertAllowedGrokSessionDir(wt.session_dir, homeDir);
    if (wt.session_id && path.basename(dir) !== wt.session_id) throw Error('Grok session identity mismatch');
    return dir;
  }
  if (!remoteTracker) throw Error('Remote Grok reader unavailable');
  assertValidSshHost(wt.host);
  const dir = String(wt.session_dir || '');
  if (!dir.startsWith('/') || /[\0\r\n]/.test(dir) || path.posix.normalize(dir) !== dir
      || !wt.session_id || path.posix.basename(dir) !== wt.session_id) throw Error('Invalid remote Grok binding');
  // The remote reader additionally validates this against its own genuine sessions root.
  return dir;
}

// History hydration may precede the first live read. Grok stamps updates in whole seconds, so
// an older configuration prompt and the current request can share a clock. Replaying that old
// prompt resets the ring, while exact artifact dedup then skips the already-hydrated request
// and its gate. Trim only a positively identified source prefix before the retained prompt;
// a timestamp floor alone cannot distinguish the two prompts or preserve a later same-second one.
function alignColdUpdates(records, ring, taskId, sessionId) {
  if (!Array.isArray(records) || typeof ring.ensure !== 'function' || !sessionId) return records;
  const entry = ring.ensure(taskId);
  const current = entry.events.findLast(row => row.kind === 'prompt' && !row.agent_id);
  const currentMs = current && entry.event_abs_ms.get(current.seq);
  if (!current || !Number.isFinite(currentMs) || currentMs <= 0) return records;
  const matches = [];
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    const stamp = Number(record && record.timestamp);
    if (!Number.isFinite(stamp) || stamp <= 0 || record.params?.sessionId !== sessionId
        || record.params?.update?.sessionUpdate !== 'user_message_chunk') continue;
    // A fresh parser for this record cannot borrow a missing clock or suppress a repeated prompt.
    const candidate = parseGrokUpdatesRecords([record], {}).events.find(row => row.kind === 'prompt');
    if (candidate && candidate.abs_ms === currentMs && candidate.text === current.text) matches.push(i);
  }
  return matches.length === 1 ? records.slice(matches[0]) : records;
}

// A re-armed binding (cancel -> same-session follow-up stamps a new linked_at) starts a fresh
// cursor and re-reads events.jsonl from its start. The retained ring already holds the earlier
// turns and the current prompt; their native tool/gate/stop rows replayed now carry the NEW
// binding's source key, so exact dedup cannot match them, and they would land in the CURRENT turn
// clamped to its start. On a cold events read keep only those rows at or after the retained current
// prompt's native clock (grok stamps prompts in whole seconds, so the floor only keeps rows; meta
// levels and child rows pass unchanged). Returns the clock used, or null when nothing is retained.
function alignColdEvents(events, ring, taskId) {
  if (!Array.isArray(events) || typeof ring.ensure !== 'function') return { events, currentMs: null };
  const entry = ring.ensure(taskId);
  const current = entry.events.findLast(row => row.kind === 'prompt' && !row.agent_id);
  const currentMs = current && entry.event_abs_ms.get(current.seq);
  if (!current || !Number.isFinite(currentMs) || currentMs <= 0) return { events, currentMs: null };
  const replayed = new Set(['tool_start', 'tool_end', 'gate_open', 'gate_answered', 'stop']);
  return { currentMs, events: events.filter(event => event.agent_id || !replayed.has(event.kind)
    || !Number.isFinite(event.abs_ms) || event.abs_ms >= currentMs) };
}

const grokToolStartGroup = (event, absMs) => JSON.stringify([event.grok_generation_start_ms, absMs, event.name]);
const grokToolStartOccurrence = event => event.grok_tool_start_native_id ?? event.grok_tool_start_ordinal;

// Grok can write coincident starts with or without a native ID. Keep the native IDs distinct from
// the file-order ordinals of bare starts, even after the ACP join has added an ID to a bare row.
function markCoincidentGrokToolStarts(events, parser) {
  const starts = parser.toolStartOccurrences ??= new Map();
  for (const event of events) {
    if (event.kind !== 'tool_start' || event.grok_generation_start_ms <= 0
      || !Number.isFinite(event.abs_ms)) continue;
    const key = grokToolStartGroup(event, event.abs_ms);
    const group = starts.get(key) ?? { bare: 0, nativeIds: new Set() };
    if (event.grok_tool_call_id) {
      event.grok_tool_start_native_id = event.grok_tool_call_id;
      group.nativeIds.add(event.grok_tool_call_id);
    } else {
      event.grok_tool_start_ordinal = group.bare++;
    }
    starts.set(key, group);
    if (starts.size > 256) starts.delete(starts.keys().next().value);
  }
}

// Reconcile parent starts before cold same-binding filtering removes the first occurrence.
// Source-tagged archives from the older reader can contain several copies without ordinals. Use
// them for uncovered native occurrences at this exact clock and leave any surplus history in place.
function withoutServedGrokParentStarts(ring, taskId, events, st) {
  const start = event => event.kind === 'tool_start' && !event.agent_id && event.grok_tool_channel === 'events';
  const currentStart = event => start(event) && !event.replaces_seq && event.grok_tool_source_key === st.binding
    && grokToolStartOccurrence(event) != null;
  if (!events.some(currentStart)) return events;
  const entry = ring.ensure(taskId);
  const rows = ring.threadSnapshot(taskId).events.filter(row => row.turn_id === entry.turn_id);
  const replaced = new Set(rows.map(row => row.replaces_seq).filter(Number.isFinite));
  const groups = new Map();
  for (const row of rows) {
    if (!start(row) || replaced.has(row.seq) || row.grok_tool_source_key !== st.binding
      && !grokSiblingBinding(row.grok_tool_source_key, st.binding)) continue;
    const key = grokToolStartGroup(row, entry.event_abs_ms.get(row.seq) ?? entry.t0_abs_ms + row.t);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return events.filter(event => {
    if (!currentStart(event)) return true;
    const key = grokToolStartGroup(event, event.abs_ms);
    const candidates = groups.get(key) || [];
    const occurrence = grokToolStartOccurrence(event);
    const exact = candidates.filter(row => grokToolStartOccurrence(row) === occurrence);
    const legacy = candidates.filter(row => grokToolStartOccurrence(row) == null);
    const parsed = st.parser.toolStartOccurrences.get(key);
    let retained = exact[0];
    let unique = exact.length === 1;
    if (!retained && typeof occurrence === 'string') {
      const matches = legacy.filter(row => row.grok_tool_call_id === occurrence);
      [retained] = matches;
      unique = matches.length === 1;
    } else if (!retained) {
      const used = new Set(candidates.map(row => row.grok_tool_start_ordinal));
      const earlier = [...used].filter(index => Number.isInteger(index) && index < occurrence).length;
      // An old bare start could gain an ID from ACP before the next same-clock start arrived.
      // Its recorded ACP provenance allows it to cover a bare occurrence unless that ID now
      // belongs to an explicit native start. Neither input text nor its ordering identifies a call.
      const bare = legacy.filter(row => !row.grok_tool_call_id || row.grok_tool_prompt_id
        && parsed && !parsed.nativeIds.has(row.grok_tool_call_id));
      retained = bare[occurrence - earlier];
      unique = bare.length === 1;
      if (retained && !unique) {
        // Let the ACP join see the ambiguity across bindings. No legacy row is assigned an ordinal or input.
        for (const row of bare) {
          st.hydratedTools.set(row.seq, { event: { grok_tool_source_key: st.binding },
            signature: grokRetainedToolSignature(row), absMs: event.abs_ms });
        }
      }
    }
    if (!retained) return true;
    if (unique && (retained.grok_tool_source_key !== st.binding || grokToolStartOccurrence(retained) == null)) {
      st.hydratedTools.set(retained.seq, { event, signature: grokRetainedToolSignature(retained), absMs: event.abs_ms });
    }
    return false;
  });
}

// A cold read (a restarted server over its retained ring, a dropped or reset reader) reads the generation's native tool
// records from their start again under the same source. The ring can already serve each of them in a form exact replay
// dedup cannot match: the ACP join gave a start its call id and input in place, or a delayed output replaced an end
// (replaces_seq). Appended again, every such tool is served twice (H29 g02, grok 1.0.62: a restart over the retained
// ring served the wake turn's tools and the woken child's lane again, "4 tools" for 2 and 6 for 3). A served row is the
// same native record when its source key passes `sameSource` and it has the record's kind, name, outcome, native clock
// and generation, and an end's call id. Provenanced parent starts are reconciled before this pass.
// A cold read holds every record of the generation, so per identity the first as many re-read rows as the ring
// serves are those rows, and only the rest are new: a genuinely new record is never dropped.
function withoutServedGrokTools(ring, taskId, events, { agentId = null, sourceKey, sameSource = key => key === sourceKey } = {}) {
  const tool = event => (event?.kind === 'tool_start' || event?.kind === 'tool_end') && (event.agent_id || null) === agentId
    && event.grok_tool_channel === 'events' && (agentId !== null || grokToolStartOccurrence(event) == null);
  if (!Array.isArray(events) || typeof sourceKey !== 'string' || !sourceKey || typeof ring?.threadSnapshot !== 'function'
    || !events.some(event => tool(event) && event.grok_tool_source_key === sourceKey)) return events;
  const entry = ring.ensure(taskId);
  // The whole current turn: a long generation's early rows can sit outside the bounded current-turn window.
  const rows = ring.threadSnapshot(taskId).events.filter(row => row.turn_id === entry.turn_id);
  const replaced = new Set(rows.map(row => row.replaces_seq).filter(Number.isFinite));
  const identity = (event, absMs) => JSON.stringify([event.kind, event.name || '', typeof event.ok === 'boolean' ? event.ok : null,
    absMs, event.grok_generation_start_ms ?? null, event.kind === 'tool_end' ? event.grok_tool_call_id || '' : '']);
  const served = new Map();
  for (const row of rows) {
    if (!tool(row) || replaced.has(row.seq) || !sameSource(row.grok_tool_source_key)) continue;
    const key = identity(row, entry.event_abs_ms.get(row.seq) ?? entry.t0_abs_ms + row.t);
    served.set(key, (served.get(key) || 0) + 1);
  }
  if (!served.size) return events;
  return events.filter(event => {
    if (!tool(event) || event.replaces_seq || event.grok_tool_source_key !== sourceKey || !Number.isFinite(event.abs_ms)) return true;
    const key = identity(event, event.abs_ms), left = served.get(key) || 0;
    if (left) served.set(key, left - 1);
    return !left;
  });
}

// One native parent permission gate is one served gate_open: a re-read of a gate the current turn already serves (same
// tool, same native clock) is dropped whether either copy carries the joined request body or only the tool name (a
// cold re-read, a restart, or an archive from the name-only reader), so the body join never duplicates a gate.
function withoutServedGrokPermissionGates(ring, taskId, events) {
  const gate = event => event?.kind === 'gate_open' && event.gate_kind === 'permission' && !event.agent_id;
  if (!Array.isArray(events) || !events.some(gate) || typeof ring?.threadSnapshot !== 'function') return events;
  const entry = ring.ensure(taskId);
  const rows = ring.threadSnapshot(taskId).events.filter(row => row.turn_id === entry.turn_id);
  const replaced = new Set(rows.map(row => row.replaces_seq).filter(Number.isFinite));
  const key = (event, absMs) => JSON.stringify([event.tool_name || event.command || '', absMs]);
  const served = new Set(rows.filter(row => gate(row) && !replaced.has(row.seq))
    .map(row => key(row, entry.event_abs_ms.get(row.seq) ?? entry.t0_abs_ms + row.t)));
  if (!served.size) return events;
  return events.filter(event => !gate(event) || event.replaces_seq || !Number.isFinite(event.abs_ms) || !served.has(key(event, event.abs_ms)));
}

const grokRetainedToolSignature = e => JSON.stringify([e.kind, e.name || '', e.detail || '', typeof e.ok === 'boolean' ? e.ok : null]);

// Cold legacy archives predate provenance tags. Adding those tags changes the
// artifact dedup key, so exact native occurrences must not be appended twice.
// Keep the binding only in this reader's scratch; archive bytes/seq/clocks remain
// unchanged until independently owned RPC data can enrich that exact occurrence.
// The same holds for rows a sibling binding (a pause resume re-stamped only linked_at)
// served in this native generation: the cold re-read re-tags them with the new binding, so
// exact dedup misses and every gate resume would replay the turn's tools (grok 1.0.62 r02).
// Their detail may already be enriched, so they match on kind, name, outcome, clock, generation and call id.
function alignHydratedGrokTools(ring, taskId, events, st, host) {
  const entry = ring.ensure(taskId), retained = ring.snapshot(taskId, null).events;
  const replaced = new Set(retained.map(e => e.replaces_seq).filter(Number.isFinite));
  const core = grokRetainedToolSignature;
  const bare = e => JSON.stringify([e.kind, e.name || '', typeof e.ok === 'boolean' ? e.ok : null]);
  const sibling = (old, event) => grokSiblingBinding(old.grok_tool_source_key, st.binding)
    && old.grok_tool_channel === 'events' && old.grok_generation_start_ms === event.grok_generation_start_ms
    && grokToolStartOccurrence(event) == null && bare(old) === bare(event)
    && ((old.grok_tool_call_id || '') === (event.grok_tool_call_id || '')
      // A native start row carries no call id; the served one may hold the id its detail join added.
      || event.kind === 'tool_start' && !event.grok_tool_call_id);
  const nativeClock = e => entry.event_abs_ms.get(e.seq) ?? entry.t0_abs_ms + e.t;
  const sameHost = old => ([...retained].reverse().find(e => e.seq < old.seq && e.kind === 'meta'
    && !e.agent_id && Object.hasOwn(e, 'remote_host'))?.remote_host || '') === host;
  const out = [];
  for (const event of events) {
    if (!['tool_start','tool_end'].includes(event.kind) || event.agent_id || event.replaces_seq
      || event.grok_tool_source_key !== st.binding) { out.push(event); continue; }
    const matches = retained.filter(old => !replaced.has(old.seq) && !old.agent_id && nativeClock(old) === event.abs_ms
      && (old.grok_tool_source_key ? sibling(old, event)
        : core(old) === core(event) && (!old.grok_tool_call_id || old.grok_tool_call_id === event.grok_tool_call_id) && sameHost(old)));
    const unique = matches.length === 1 && events.filter(other => !other.agent_id && other.abs_ms === event.abs_ms
      && (matches[0].grok_tool_source_key ? bare(other) === bare(event)
        && (other.grok_tool_call_id || '') === (event.grok_tool_call_id || '') : core(other) === core(event))).length === 1;
    if (!unique) { out.push(event); continue; }
    st.hydratedTools.set(matches[0].seq, { event, signature: core(matches[0]), absMs: event.abs_ms });
  }
  while (st.hydratedTools.size > 256) st.hydratedTools.delete(st.hydratedTools.keys().next().value);
  return out;
}
function grokEnrichmentRing(ring, taskId, st) {
  return { ...ring, snapshot(id, since) {
    const snapshot = ring.snapshot(id, since);
    if (id !== taskId) return snapshot;
    return { ...snapshot, events: snapshot.events.map(old => {
      const source = st.hydratedTools.get(old.seq);
      const signature = grokRetainedToolSignature(old);
      const nativeMs = ring.ensure(taskId).event_abs_ms.get(old.seq) ?? snapshot.t0_abs_ms + old.t;
      if (!source || source.event.grok_tool_source_key !== st.binding
        || old.grok_tool_source_key && old.grok_tool_source_key !== st.binding && !grokSiblingBinding(old.grok_tool_source_key, st.binding)
        || source.signature !== signature || source.absMs !== nativeMs) return old;
      return { ...old, ...Object.fromEntries(Object.entries(source.event).filter(([key]) => key.startsWith('grok_'))) };
    }) };
  } };
}

/**
 * Build the grok session-tail adapter. `ring` is the shared live_turn_ring (append target).
 * Same seam contract as createCoworkAuditTailAdapter: { prime, pump, drop, size }.
 */
function createGrokSessionTailAdapter(opts = {}) {
  const ring = opts.ring;
  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir ? opts.homeDir : os.homedir();
  const maxBytes = opts.maxBytes;
  const debounceMs = Number.isFinite(opts.debounceMs) ? opts.debounceMs : DEFAULT_POLL_DEBOUNCE_MS;
  const readForward = typeof opts.readForward === 'function' ? opts.readForward : readAuditForward;
  const readSummary = typeof opts.readSummary === 'function' ? opts.readSummary : readGrokSummary;
  const readStopText = typeof opts.readStopText === 'function' ? opts.readStopText : grokStopTextFromUpdates;
  const readSignals = typeof opts.readSignals === 'function' ? opts.readSignals : readGrokSignalsFile;
  const readUsageFile = typeof opts.readUsage === 'function' ? opts.readUsage : readGrokUsageFile;
  const remoteTracker = opts.remoteTracker || null;
  if (!ring || typeof ring.append !== 'function') {
    throw new Error('createGrokSessionTailAdapter requires a ring with append()');
  }

  /** @type {Map<string, {sessionDir:string, offset:?number, parser:object, updOffset:?number, updParser:object, wt:object, read:Function}>} */
  const byTask = new Map();
  let todoSequence = 0;
  const enabled = () => (typeof opts.enabled === 'function' ? opts.enabled() : opts.enabled !== false)
    && !/^(?:0|false|off|no)$/i.test(process.env.ORCHESTRA_LIVEFEED_GROK || '');
  function clearTodo(taskId, st) {
    const p = st?.todoProjection;
    if (!p || ring.ensure(taskId) !== st.ringEntry || st.todoTurn !== st.ringEntry.turn_id) return;
    const latest = [...ring.snapshot(taskId,null).events].reverse().find(e => !e.agent_id && (e.kind === 'todo' || e.native_todo_cleared));
    if (latest?.kind === 'todo' && latest.native_todo_source === GROK_TODO_SOURCE
      && latest.native_todo_query_id === p.native_todo_query_id && latest.native_todo_content_sha256 === p.native_todo_content_sha256)
      ring.append(taskId,[{kind:'meta',native_todo_cleared:true,native_todo_source:GROK_TODO_SOURCE,
        native_todo_query_id:p.native_todo_query_id,todo_observation_seq:++todoSequence}]);
    st.todoProjection = null;
  }

  const questionAllowed=wt => wt?.stream_optin!==false
    && (typeof opts.contentAllowed==='function' ? opts.contentAllowed(wt)===true : opts.contentAllowed!==false);
  function clearQuestion(taskId,st) {
    if(!st || ring.ensure(taskId)!==st.ringEntry)return;
    ring.withdrawGrokParentQuestion?.(taskId,{sourceKey:st.binding,sessionId:st.questionSessionId || st.wt?.session_id},
      {ringEntry:st.ringEntry,current:()=>byTask.get(String(taskId))===st && ring.ensure(taskId)===st.ringEntry});
    st.questionState={};st.questionProjectionKey='';
  }
  function applyQuestion(taskId,st,projection,current) {
    const entry=st.ringEntry,turnId=entry.turn_id;
    const identity=st.questionLease?.identity;
    const episode=row=>row.kind==='gate_open' && row.gate_kind==='question' && !row.agent_id && !row.manual && row.source==null
      && row.grok_question_source===GROK_QUESTION_SOURCE && row.turn_id===turnId
      && row.grok_question_native_open_ms===projection.native_open_ms
      && row.grok_question_session_id===projection.session_id
      && row.grok_question_generation_start_ms===projection.generation_start_ms
      && row.grok_question_generation_number===projection.generation_number;
    const all=ring.threadSnapshot(taskId).events;
    const rows=all.filter(row=>episode(row) && row.grok_question_source_key===st.binding && row.grok_question_file_identity===identity);
    // A sibling re-arm (a resumed gate re-stamps only linked_at) withdrew the row its earlier binding
    // served. The same native episode, re-proved from the same files (same inodes, under this binding's
    // own current lease), is re-adopted rather than left without its payload. So is a row a fresh reader of
    // the SAME binding withdrew on its first read (a server restarted over its retained ring, H29 G03), but
    // only with the identical payload it served before: its new lease proves a longer prefix of the same
    // files, so only the inodes can match (a same-inode rewrite after that first read is never adopted).
    const adoptable=rows.length ? [] : all.filter(row=>episode(row) && row.grok_question_revoked===true && !row.questions?.length
      && (grokSiblingBinding(row.grok_question_source_key,st.binding) || row.grok_question_source_key===st.binding
        && st.retainedQuestionPayloads?.get(row.seq)===projection.payload_sha256)
      && sameQuestionFiles(row.grok_question_file_identity,identity));
    const target=rows.length===1 ? rows[0] : !rows.length && adoptable.length===1 ? adoptable[0] : null;
    if(!target)return false;
    return ring.patchGrokParentQuestion?.(taskId,target.seq,{ringEntry:entry,turnId,
      fileIdentity:identity,current:()=>current() && st.questionLease.current() && questionAllowed(st.wt),
      sourceHost:st.wt?.source==='ssh' ? st.wt.host : '',
      ...(target===adoptable[0] ? {adoptFrom:{sourceKey:target.grok_question_source_key,fileIdentity:target.grok_question_file_identity}} : {})},projection)===true;
  }

  function resetCursors(st) {
    st.offset = null;
    st.parser = {};
    st.updOffset = null;
    st.updParser = {};
    st.eventsIdentity = null;
    st.updatesIdentity = null;
    st.signalsSig = '';
    st.usageSig = '';
    st.lastSignals = null; st.contextChanged = false; st.turnTokens = null; st.turnTokensKey = '';
    st.hydratedTools = new Map();
    st.todoParser = {};
    st.questionState = {};st.questionLease=null;st.questionNativeFacts=[];st.questionFactsKey='';
    st.retainedQuestionPayloads = null;
    st.remoteHeld = null;
    st.questionAcquireUnknown = false;
    st.remoteReadUnknown = 0;
  }

  /*
   * U11: Grok's context meter — signals.json contextTokensUsed / contextWindowTokens, written at the
   * end of each turn (lib/live_feed_stats/grok.js). Locally the small file is re-read only when its
   * size or mtime changed; over ssh it rides the snapshot the remote reader already fetched for the
   * events read above (no ssh call of its own). The reading is recorded for the task and served as
   * lifecycle.usage. Fail-safe: a missing or unreadable file states nothing.
   */
  async function readUsage(taskId, st, wt, sessionDir, remoteResult, isCurrent) {
    try {
      let signals = null, usageRecord = null;
      if (remoteResult) {
        const remoteSignals = remoteResult.signals && typeof remoteResult.signals === 'object' ? remoteResult.signals : null;
        const sig = remoteSignals ? JSON.stringify(remoteSignals) : '';
        if (remoteSignals && sig !== st.signalsSig) { st.signalsSig = sig; signals = remoteSignals; }
        const remoteUsage = remoteResult.usage && typeof remoteResult.usage === 'object' ? remoteResult.usage : null;
        const usageSig = remoteUsage ? JSON.stringify(remoteUsage) : '';
        if (remoteUsage && usageSig !== st.usageSig) {
          st.usageSig = usageSig;
          if (remoteUsage.grok_usage?.session_id === wt.session_id) usageRecord = remoteUsage;
        }
        if (!signals && !usageRecord) return;
      } else {
        const read = await readSignals(sessionDir, st.signalsSig);
        if (read && !read.unchanged && read.signals) { st.signalsSig = read.sig; signals = read.signals; }
        // Per-session cost: grok's own usage.json, re-read only when its size/mtime changes.
        const usage = await readUsageFile(sessionDir, st.usageSig);
        if (usage && !usage.unchanged && usage.usage) {
          st.usageSig = usage.sig;
          // usage.json names its own session; another session's bill is never this watch's.
          if (usage.usage.grok_usage?.session_id === wt.session_id) usageRecord = usage.usage;
        }
        if (!signals && !usageRecord) return;
      }
      if (!isCurrent()) return;
      const stats = statsFor(wt, [signals, usageRecord].filter(Boolean), { reader: 'grok' });
      if (stats && stats.usage && recordTaskStats(ring, taskId, wt, { usage: stats.usage }) && signals) {
        // A new context reading replaced the turn-count group (lib/live_feed_stats.js advanceUsage);
        // applyTurnTokens restores the counts this poll proves belong beside it.
        st.lastSignals = signals;
        st.contextChanged = true;
      }
    } catch {
      /* a usage reading can never break the feed */
    }
  }

  /*
   * U11 latest turn tokens: the newest own `turn_completed` of updates.jsonl (lib/live_feed_stats/grok.js
   * grokTurnTokensFromUpdate). grok writes, at each turn end, usage.json, then the turn_completed (-1..24 ms
   * later), then signals.json (14..108 ms after the turn_completed; 76 measured 1.0.62 sessions, never
   * before it), so a poll can read the counts before or after their turn's context reading. Run after this poll's updates read: when that read reached the end of what the snapshot holds
   * (`caughtUp`; a local read always does), the newest turn_completed seen is the newest one written before
   * the signals.json this poll read. Its counts are recorded with their own clock when they are new, and
   * re-recorded after a new context reading of the same turn (which replaced the group). A context reading
   * of a turn that started after the counts never stands beside them (the earlier counts stay the latest
   * stated only until then); a newest turn_completed with no complete usage records nothing.
   */
  function applyTurnTokens(taskId, st, wt, caughtUp) {
    const contextChanged = st.contextChanged === true;
    st.contextChanged = false;
    const t = st.turnTokens;
    if (!caughtUp || !t || !t.counts) return;
    const key = JSON.stringify([t.at_ms, t.prompt_id, t.counts]);
    if (st.turnTokensKey === key && !contextChanged) return;
    const startedMs = Number(st.parser?.currentTurnStartedMs) || 0;
    const contextMs = Number(st.lastSignals?.mtime_ms) || 0;
    if (startedMs > t.at_ms && contextMs > startedMs) return;
    try {
      const stats = statsFor(wt, [st.lastSignals, { grok_turn_tokens: t }].filter(Boolean), { reader: 'grok' });
      if (stats && stats.usage && recordTaskStats(ring, taskId, wt, { usage: stats.usage })) st.turnTokensKey = key;
    } catch { /* a usage reading can never break the feed */ }
  }

  async function readAndAppend(taskId, st) {
    if (!st || !st.wt) return null;
    const wt = { ...st.wt };
    const readTurn = st.ringEntry.turn_id;
    const isCurrent = () => enabled() && grokSourceAliasesValid(st.wt) && byTask.get(taskId) === st && grokLiveBindingKey(st.wt) === st.binding
      && ring.ensure(taskId) === st.ringEntry && st.ringEntry.turn_id === readTurn;
    if (!isCurrent()) return null;
    const remote = wt.source === 'ssh';
    const readLimit = remote ? Math.min(maxBytes || DEFAULT_TAIL_BYTES, GROK_REMOTE_MAX_BYTES)
      : maxBytes || DEFAULT_TAIL_BYTES;
    let sessionDir;
    try {
      // Path guard: only ever read under <grok home>/sessions (auth.json lives outside it).
      sessionDir = grokLiveSessionDir(wt, homeDir, remoteTracker);
    } catch {
      clearQuestion(taskId,st);
      return { appended: 0 }; // unlinked / foreign path → lifecycle-only, never throw
    }
    if (st.sessionDir !== sessionDir) {
      // A fresh reader's first read withdraws the question payloads its binding served before (a restart over the
      // retained ring); applyQuestion may re-adopt each only with the identical payload re-proved from the same files.
      const retainedQuestions = st.sessionDir ? null : retainedGrokQuestionPayloads(ring, taskId, st.binding);
      clearQuestion(taskId,st);
      // A relinked session resets the incremental cursors + parser carries (both channels).
      st.sessionDir = sessionDir;
      resetCursors(st);
      st.retainedQuestionPayloads = retainedQuestions;
    }
    let questionLease=st.questionLease;
    if(questionLease && !questionLease.current()) {
      clearQuestion(taskId,st);resetCursors(st);questionLease=null;
    }
    if(!questionAllowed(wt))clearQuestion(taskId,st);
    // On renewed consent reacquire originals through the actual ACP parser.
    if(st.questionOptin===false && questionAllowed(wt)){resetCursors(st);questionLease=null;}
    st.questionOptin=questionAllowed(wt);
    const questionBefore=!remote && !questionLease && questionAllowed(wt) ? questionSourceStat(sessionDir) : null;
    const questionOwner=()=>enabled() && grokSourceAliasesValid(st.wt) && byTask.get(taskId)===st
      && grokLiveBindingKey(st.wt)===st.binding && ring.ensure(taskId)===st.ringEntry
      && questionAllowed(st.wt) && !!questionLease?.current();
    const questionCurrent=()=>isCurrent() && questionOwner();
    let questionRecords=[], questionUpdatesAvailable=false, questionUpdatesOffset=null, updatesBehind=false, updatesRead=false;
    const coldEvents = st.remoteHeld ? st.remoteHeld.coldEvents : st.offset == null || st.offset === 0;
    let result, prefetchedUpdates = null;
    try {
      result = remote
        ? await remoteTracker.readForward(wt, wt.session_id, 'events', st.offset ?? 0, readLimit)
        : await readForward(grokEventsPath(sessionDir), st.offset, maxBytes || DEFAULT_TAIL_BYTES);
    } catch (error) {
      if (remote && isCurrent() && grokRemoteReadTransient(error)
        && (st.remoteReadUnknown = (st.remoteReadUnknown || 0) + 1) <= QUESTION_LEASE_UNKNOWN_POLLS) return { appended: 0, read_unknown: true };
      if (isCurrent()) {clearTodo(taskId,st);clearQuestion(taskId,st);}
      if (remote && isCurrent() && grokCursorNeedsReset(error)) resetCursors(st);
      return { appended: 0 }; // ENOENT (pre-first-turn) / read error → serve the retained ring
    }
    if (!isCurrent()) return { appended: 0 };
    if (!result || !Array.isArray(result.records)) { clearTodo(taskId,st);clearQuestion(taskId,st); return { appended: 0 }; }
    if (remote && st.eventsIdentity && result.identity !== st.eventsIdentity) {
      clearTodo(taskId,st);
      resetCursors(st);
      return { appended: 0 };
    }
    if (remote) {
      // Read the updates chunk now, so the hold below can see both cursors (used once, further down).
      try {
        prefetchedUpdates = { value: await remoteTracker.readForward(wt, wt.session_id, 'updates', st.updOffset ?? 0, readLimit) };
      } catch (error) {
        prefetchedUpdates = { error };
      }
      if (!isCurrent()) return { appended: 0 };
      // A transient updates failure leaves this poll unknown before anything is committed: the events chunk is
      // re-read with it next poll, so a held catch-up and the served payload survive (review delta M-B, L-F).
      if (prefetchedUpdates.error && grokRemoteReadTransient(prefetchedUpdates.error)
        && (st.remoteReadUnknown = (st.remoteReadUnknown || 0) + 1) <= QUESTION_LEASE_UNKNOWN_POLLS) return { appended: 0, read_unknown: true };
      if (!prefetchedUpdates.error) st.remoteReadUnknown = 0;
      const upd = prefetchedUpdates.value;
      const behind = read => remoteReadBehind(read, readLimit);
      const chunkBytes = read => Number.isSafeInteger(read?.nextOffset) && Number.isSafeInteger(read?.offset) ? read.nextOffset - read.offset : 0;
      const held = st.remoteHeld;
      if (upd && Array.isArray(upd.records) && !(st.updatesIdentity && upd.identity !== st.updatesIdentity)
        && (behind(result) || behind(upd))
        && (held ? held.bytes : 0) + chunkBytes(result) + chunkBytes(upd) <= REMOTE_CATCHUP_HOLD_BYTES
        && (held ? held.polls : 0) < REMOTE_CATCHUP_HOLD_POLLS) {
        const next = held || (st.remoteHeld = { events: [], updates: [], bytes: 0, polls: 0,
          coldEvents, coldUpdates: st.updOffset == null || st.updOffset === 0 });
        next.events.push(...result.records); next.updates.push(...upd.records);
        next.bytes += chunkBytes(result) + chunkBytes(upd); next.polls += 1;
        st.eventsIdentity = result.identity; st.offset = result.nextOffset;
        st.updatesIdentity = upd.identity; st.updOffset = upd.nextOffset;
        return { appended: 0, held_catchup: true };
      }
      if (held) {
        // Held updates that can no longer be continued (read error, replaced file) are never served
        // in part: restart both cursors from byte 0, as an identity change does.
        if (!upd || !Array.isArray(upd.records) || st.updatesIdentity && upd.identity !== st.updatesIdentity) {
          clearTodo(taskId,st);clearQuestion(taskId,st);resetCursors(st);return { appended: 0 };
        }
        // Both cursors have caught up (or the hold bound is spent): release every held record at once.
        result = { ...result, records: held.events.concat(result.records) };
        prefetchedUpdates = { value: { ...upd, records: held.updates.concat(upd.records) }, coldUpdates: held.coldUpdates };
        st.remoteHeld = null;
      }
    }
    st.eventsIdentity = result.identity;
    st.offset = remote ? result.nextOffset : result.offset;
    const questionEventsOffset = remote ? result.nextOffset : result.offset;
    await readUsage(taskId, st, wt, sessionDir, remote ? result : null, isCurrent);
    if (!isCurrent()) return { appended: 0 };
    let events = [], nativeRecords = [], questionNativeRecords = [];
    if (result.records && result.records.length) {
      // summary.json is the meta side-channel (model + cwd); small and read only when the batch
      // carries records. A failed read degrades meta, never the batch.
      let summary = null;
      try {
        summary = remote ? await remoteTracker.readSummary(wt, wt.session_id) : await readSummary(sessionDir);
      } catch {
        summary = null;
      }
      if (!isCurrent()) return { appended: 0 };
      try {
        const records = result.records.filter(record => grokRecordHasExpectedSession(record, wt.session_id));
        nativeRecords = records;questionNativeRecords = result.records;
        ({ events } = parseGrokSessionEvents(records, st.parser, { summary, toolDetails: true, toolSourceKey: st.binding }));
        markCoincidentGrokToolStarts(events, st.parser);
        if (remote) events = events.map(event => event.kind === 'meta' ? { ...event, remote_host: wt.host } : event);
      } catch {
        return { appended: 0 }; // a malformed record must never break the feed
      }
    }
    const todoScope = {
      sessionId: wt.session_id, source: remote ? 'ssh' : 'local', sourceHost: remote ? wt.host : '',
      generationStartMs: st.parser.currentTurnStartedMs, generationEndMs: st.parser.currentTurnEndedMs,
      generationNumber: st.parser.currentTurnNumber, sourceKey: st.binding,
    };
    const earlyTodo = collectGrokNativeTodo([], st.todoParser || (st.todoParser = {}), todoScope, nativeRecords);
    if (earlyTodo.invalid) clearTodo(taskId,st);
    const unservedTodo = list => (st.servedTodoKeys ? list.filter(event => !st.servedTodoKeys.has(grokTodoKey(event))) : list);
    if (earlyTodo.events.length) events = events.concat(unservedTodo(earlyTodo.events));
    // T2 narrative channel: the SECOND live tail, on updates.jsonl (prompt + note rows). Flushed
    // incrementally at message/tool boundaries (liveness re-verified 2026-07-12 — see the module
    // header). Fail-safe: a missing/unreadable updates.jsonl degrades narration, never the batch.
    try {
      const coldUpdates = prefetchedUpdates?.coldUpdates ?? (st.updOffset == null || st.updOffset === 0);
      if (prefetchedUpdates?.error) throw prefetchedUpdates.error;
      const upd = remote
        ? prefetchedUpdates?.value || await remoteTracker.readForward(wt, wt.session_id, 'updates', st.updOffset ?? 0, readLimit)
        : await readForward(grokUpdatesPath(sessionDir), st.updOffset, maxBytes || DEFAULT_TAIL_BYTES);
      if (!isCurrent()) return { appended: 0 };
      if (remote && st.updatesIdentity && upd.identity !== st.updatesIdentity) {
        clearTodo(taskId,st);
        resetCursors(st);
        return { appended: 0 };
      }
      questionUpdatesAvailable=Array.isArray(upd.records);questionUpdatesOffset=remote ? upd.nextOffset : upd.offset;
      st.updatesIdentity = upd.identity;
      st.updOffset = remote ? upd.nextOffset : upd.offset;
      // Provably behind: this read succeeded and stopped at its byte limit with unread bytes left. A read that
      // took everything available and left only a trailing partial line is caught up (review grok LOW 10).
      if (remote) updatesBehind = remoteReadBehind(upd, readLimit);
      updatesRead = Array.isArray(upd.records);
      if (upd.records && upd.records.length) {
        const ownedRecords = upd.records.filter(record => grokRecordHasExpectedSession(record, wt.session_id));
        // The newest own turn end of the whole read (applyTurnTokens), file order.
        for (const record of ownedRecords) {
          const turnEnd = grokTurnTokensFromUpdate(record, wt.session_id);
          if (turnEnd) st.turnTokens = turnEnd;
        }
        const records = coldUpdates
          ? alignColdUpdates(ownedRecords, ring, taskId, wt.session_id)
          : ownedRecords;
        // The skipped prefix still vouches for the retained prompt's origin: a completion-wake
        // prompt whose finish record precedes it must stay automatic on this re-read, or the ring
        // keys it as a new (human) prompt and serves the wake turn twice (census02, r10, p1).
        if (records !== ownedRecords) seedGrokWakeWork(ownedRecords.slice(0, ownedRecords.length - records.length), st.updParser);
        const { events: narrative } = parseGrokUpdatesRecords(records, st.updParser, { toolDetails: {
          sessionId: wt.session_id, generationStartMs: st.parser.currentTurnStartedMs,
          generationEndMs: st.parser.currentTurnEndedMs,
          generationNumber: st.parser.currentTurnNumber,
          sourceKey: st.binding, sourceHost: remote ? wt.host : '',
        } });
        questionRecords=records;
        if (narrative.length) events = events.concat(narrative);
        const todo = collectGrokNativeTodo(records, st.todoParser || (st.todoParser = {}), todoScope);
        if (todo.invalid) clearTodo(taskId,st);
        if (todo.events.length) events = events.concat(unservedTodo(todo.events));
      }
    } catch (error) {
      if (isCurrent()) {clearTodo(taskId,st);clearQuestion(taskId,st);}
      if (remote && isCurrent() && grokCursorNeedsReset(error)) {
        resetCursors(st);
        return { appended: 0 };
      }
      /* pre-first-flush ENOENT / read error — narration absent this poll */
    }
    if (isCurrent()) applyTurnTokens(taskId, st, wt, updatesRead && !(remote && updatesBehind));
    const factsKey=JSON.stringify([todoScope.generationStartMs,todoScope.generationNumber]);
    if(st.questionFactsKey!==factsKey){st.questionNativeFacts=[];st.questionFactsKey=factsKey;st.questionAcquireUnknown=false;}
    const facts=st.questionNativeFacts || (st.questionNativeFacts=[]);
    for(const record of questionNativeRecords)if(['turn_started','turn_ended'].includes(record?.type)
      || ['tool_started','tool_completed'].includes(record?.type) && record.tool_name==='ask_user_question') {
      if(Date.parse(record.ts)>=todoScope.generationStartMs && facts.length<259)facts.push(record);
    }
    if(!questionLease && questionAllowed(wt) && hasNativeParentQuestion(facts,todoScope)) {
      if (remote) {
        // SSH: no question lease (the SSH lease was removed 2026-11-23); an SSH question never acquires a payload.
      } else {
        questionLease=questionBefore ? questionFileLease(sessionDir,questionBefore) : null;
        if(!questionLease)resetCursors(st);
      }
      // Header/start may precede the ACP flush. Reuse only original acquired
      // native facts when starting this question-only qualification epoch.
      questionNativeRecords=facts;
    }
    st.questionLease=questionLease;
    questionUpdatesAvailable=questionUpdatesAvailable && !!questionLease
      && questionEventsOffset>=questionLease.stats[0].size && questionUpdatesOffset>=questionLease.stats[1].size;
    const questionScope={...todoScope,queryId:st.updParser.toolPromptId || '',
      fileIdentity:questionLease?.identity,sourceAvailable:questionUpdatesAvailable && !!questionLease,
      contentOptin:questionAllowed(wt),current:questionCurrent};
    const projectionKey=JSON.stringify([questionScope.queryId,questionScope.generationStartMs,
      questionScope.generationNumber,questionScope.fileIdentity]);
    if(st.questionProjectionKey && st.questionProjectionKey!==projectionKey)
      ring.withdrawGrokParentQuestion?.(taskId,{sourceKey:st.binding,sessionId:st.questionSessionId},
        {ringEntry:st.ringEntry,current:()=>isCurrent()});
    st.questionProjectionKey=projectionKey;
    const question=collectGrokNativeQuestion(questionRecords,st.updParser,questionNativeRecords,
      st.questionState || (st.questionState={}),questionScope);
    if(!question.projections.length) {
      // Incomplete input has no body; an old body cannot survive a missing or
      // changed episode, query or source. Keep pending admission only if valid.
      ring.withdrawGrokParentQuestion?.(taskId,{sourceKey:st.binding,sessionId:wt.session_id},
        {ringEntry:st.ringEntry,current:()=>isCurrent()});
    }
    events=tagQuestionEvents(events,st.questionState.native || [],questionScope);
    // A retired source-born row still owns its native lifecycle. Replaying
    // another binding/file epoch must not add a second gate at the same clock.
    const retainedQuestions=ring.threadSnapshot(taskId).events.filter(row=>row.grok_question_source===GROK_QUESTION_SOURCE
      && row.kind==='gate_open' && row.gate_kind==='question' && !row.agent_id && !row.manual && row.source==null);
    events=events.filter(event=>event.kind!=='gate_open' || event.gate_kind!=='question' || event.agent_id
      || !retainedQuestions.some(row=>row.grok_question_session_id===wt.session_id
        && row.grok_question_generation_start_ms===questionScope.generationStartMs
        && row.grok_question_generation_number===questionScope.generationNumber
        && row.grok_question_native_open_ms===event.abs_ms
        && (row.grok_question_source_key!==event.grok_question_source_key
          || row.grok_question_file_identity!==event.grok_question_file_identity)));
    // Cold re-read after a re-arm: earlier turns' rows stay where the ring already served them.
    if (coldEvents) {
      const aligned = alignColdEvents(events, ring, taskId);
      events = aligned.events;
      if (aligned.currentMs != null && st.parser?.pendingStop && st.parser.pendingStop.abs_ms < aligned.currentMs) st.parser.pendingStop = null;
    }
    // Held completed stop: text = the updates tail's last agent_message_chunk (already read
    // above); fall back to the whole-file pull for a relink/rotation edge. Empty ⇒ retry next
    // poll up to the budget, then emit with '' (never never).
    const pending = st.parser && st.parser.pendingStop;
    if (pending && remote && updatesBehind && (pending.catchup = (pending.catchup || 0) + 1) <= STOP_TEXT_REMOTE_CATCHUP_POLLS) {
      // Hold: this turn's final message may sit in updates bytes the cursor has not reached yet. Only while
      // the last updates read succeeded and is provably behind; a failed read falls through to the
      // snapshot-tail fallback below at once (review grok LOW 10).
    } else if (pending) {
      let text = (st.updParser && typeof st.updParser.lastAgentText === 'string') ? st.updParser.lastAgentText : '';
      if (!text) {
        try {
          // SSH: no stop-text fallback read (removed 2026-11-23); never the local file.
          if (!remote) text = await readStopText(sessionDir);
        } catch {
          text = '';
        }
      }
      if (!isCurrent()) return { appended: 0 };
      if (text || pending.retries >= STOP_TEXT_MAX_RETRIES) {
        events.push({ abs_ms: pending.abs_ms, kind: 'stop', text: clampBlock(text || '', CAPS.stopText) });
        st.parser.pendingStop = null;
      } else {
        pending.retries += 1;
      }
    }
    if (!isCurrent()) return { appended: 0 };
    events = withoutServedGrokParentStarts(ring, taskId, events, st);
    // A cold read under this same binding re-reads the tools this binding already served (a sibling's rows align below).
    if (coldEvents) events = withoutServedGrokTools(ring, taskId, events, { sourceKey: st.binding });
    events = alignHydratedGrokTools(ring, taskId, events, st, remote ? wt.host : '');
    events = enrichGrokToolDetails(grokEnrichmentRing(ring, taskId, st), taskId, events, st.updParser);
    events = withoutServedGrokPermissionGates(ring, taskId, events);
    if (!events.length) {
      for(const projection of question.projections)applyQuestion(taskId,st,projection,questionOwner);
      return { appended: 0 };
    }
    // A prompt resets the ring. Restate the current model/host level after any prompt sharing
    // its native clock, preserving the relative order of all other source events.
    events.sort((a, b) => (a.abs_ms || 0) - (b.abs_ms || 0));
    for (let start = 0; start < events.length;) {
      let end = start + 1;
      while (end < events.length && events[end].abs_ms === events[start].abs_ms) end++;
      const sameClock = events.slice(start, end);
      if (sameClock.some(event => event.kind === 'prompt')) {
        events.splice(start, sameClock.length, ...sameClock.filter(event => event.kind !== 'meta'),
          ...sameClock.filter(event => event.kind === 'meta'));
      }
      start = end;
    }
    // A served row takes its turn from this ring and its state from the watch, which the watch poller
    // re-arms on its own clock (a completed binding re-arms on the new turn_started, stamping a new
    // linked_at). While the binding the feed serves is the completed one, a primary prompt newer than
    // the ring's current turn prompt is held, rows and turn opening alike, until the watch adopts it;
    // otherwise a pump that runs first serves the new turn id with the previous turn's Done (g1/g2-hpa
    // over SSH; the Grok Bot GBR3 analog, b36cc4a3f). Earlier rows still land. The cursors restart so
    // the held records are re-read, and the re-armed binding's own cold read serves them.
    if (st.finished) {
      const entry = ring.ensure(taskId), current = entry.turn_prompt;
      const currentMs = current && !current.agent_id ? entry.event_abs_ms?.get(current.seq) : null;
      const next = Number.isFinite(currentMs) && currentMs > 0
        ? events.find(event => event.kind === 'prompt' && !event.agent_id && Number.isFinite(event.abs_ms) && event.abs_ms > currentMs)
        : null;
      if (next) {
        const before = events.filter(event => Number.isFinite(event.abs_ms) && event.abs_ms < next.abs_ms);
        try { if (before.length) ring.append(taskId, before); } catch { /* fail-safe */ }
        resetCursors(st);
        return { appended: 0, held_turn_ms: next.abs_ms };
      }
    }
    let appended = 0;
    try {
      appended = ring.append(taskId, events);
      appended += restateGrokTurnModel(ring, taskId);
    } catch {
      return { appended: 0 };
    }
    // A turn the session ended cancelled (or interrupted) states it on its own prompt row, so the thread keeps it
    // after a later turn and a restart (lib/live_feed_turn_outcome.js).
    for (const record of nativeRecords) {
      if (record?.type !== 'turn_ended' || !GROK_CANCELLED_OUTCOMES.includes(record.outcome)) continue;
      const endedAt = grokEventTimeMs(record);
      if (Number.isFinite(endedAt) && endedAt > 0) markCancelledTurn(ring, taskId, { at_ms: endedAt, source: GROK_TURN_ENDED_SOURCE });
    }
    for(const projection of question.projections)applyQuestion(taskId,st,projection,questionOwner);
    const todo = events.filter(event => event.kind === 'todo' && event.native_todo_source === GROK_TODO_SOURCE).at(-1);
    if (todo) { st.todoProjection = todo; st.todoTurn = st.ringEntry.turn_id;
      if (!todo.total) clearTodo(taskId,st); }
    return { appended };
  }

  /**
   * Grok states the model on every turn_started, but the parser emits a meta row only when the
   * level changes, and a primary prompt resets the ring's turn. turn_started is written about a
   * second before its prompt, so the new turn of a same-model follow-up or automatic wake can open
   * with no model row at all (1.0.77 wake turns served model null). Restate the ring's last primary
   * level once per turn, at the turn's own prompt time, when the turn has a primary prompt and no
   * primary meta of its own. Restating a level is not inventing an event (live_turn_ring restateMeta).
   */
  function restateGrokTurnModel(ring, taskId) {
    const entry = ring.ensure(taskId), prompt = entry.turn_prompt;
    if (!prompt || prompt.agent_id || !entry.last_primary_meta || !entry.last_primary_meta.model) return 0;
    // turn_meta is the turn's own primary level and survives the bounded event window (300 rows).
    if (entry.turn_meta || entry.events.some(event => event.kind === 'meta' && !event.agent_id)) return 0;
    const promptMs = entry.event_abs_ms?.get(prompt.seq);
    if (!Number.isFinite(promptMs) || promptMs <= 0) return 0;
    return ring.append(taskId, [{ ...entry.last_primary_meta, abs_ms: promptMs }]) || 0;
  }

  /** Poll-guarded read for one grok task; non-grok/unlinked watches resolve null (no-op). */
  function prime(taskId, wt, task = null) {
    const id = String(taskId || '');
    if (!enabled() || !isGrokSessionWatch(wt) || !grokSourceAliasesValid(wt) || (wt.source === 'ssh' && !remoteTracker)) {
      drop(id);
      return Promise.resolve(null);
    }
    const binding = grokLiveBindingKey(wt), ringEntry = ring.ensure(id);
    let st = byTask.get(id);
    if (!st || st.binding !== binding || st.ringEntry !== ringEntry) {
      // A resumed pause re-stamps only linked_at (grokSiblingBinding): the same native source and files. The TODO
      // plans the previous binding already served are the same native occurrences: keep the served TODO current
      // and never re-serve them from the fresh state's cold re-read (H29 G01, grok 1.0.62: answering a question
      // gate re-served every earlier plan as a new todo event).
      const sibling = !!st && st.ringEntry === ringEntry && grokSiblingBinding(st.binding, binding);
      const kept = sibling && st.todoProjection && st.todoTurn === ringEntry.turn_id ? { projection: st.todoProjection, turn: st.todoTurn } : null;
      if (!sibling) clearTodo(id,st);
      clearQuestion(id,st);
      const retained = !st ? retainedGrokTodo(ring, id, binding) : null;
      st = { sessionDir: '', offset: null, parser: {}, updOffset: null, updParser: {}, wt,
        binding, ringEntry, questionSessionId:wt.session_id, read: null, eventsIdentity: null, updatesIdentity: null, signalsSig: '', hydratedTools: new Map(), todoParser: {},
        ...(sibling ? { servedTodoKeys: servedGrokTodoKeys(ring, id), todoProjection: kept ? kept.projection : null, todoTurn: kept ? kept.turn : null }
          : retained || {}) };
      st.read = wrapShortTtlMemo(() => readAndAppend(id, st), debounceMs);
      byTask.set(id, st);
    }
    if(!questionAllowed(wt))clearQuestion(id,st);
    st.wt = wt;
    // The feed serves the completed binding only after the watch finished (live_feed_service
    // liveFeedWatchBinding): its state is that finished turn's until the poller re-arms.
    st.finished = !!task && typeof task === 'object' && wt === task.completed_watch_tracking;
    return st.read().catch(() => null);
  }

  /** Generic tailAdapters seam entry — SYNC fire-and-forget, never throws. */
  function pump(taskId, wt, nowMs, task) {
    try {
      prime(taskId, wt, task);
    } catch {
      /* fail safe: an adapter can never break a task's feed */
    }
  }

  function drop(taskId) {
    const id = String(taskId || ''); clearTodo(id,byTask.get(id));clearQuestion(id,byTask.get(id));byTask.delete(id);
  }

  return { prime, pump, drop, size: () => byTask.size, _byTask: byTask };
}

module.exports = {
  createGrokSessionTailAdapter,
  isGrokSessionWatch,
  DEFAULT_POLL_DEBOUNCE_MS,
  STOP_TEXT_MAX_RETRIES,
  grokLiveBindingKey,
  grokRecordHasExpectedSession,
  grokLiveSessionDir,
  GROK_REMOTE_MAX_BYTES,
  grokCursorNeedsReset,
  alignColdEvents,
  grokSiblingBinding,
  withoutServedGrokTools,
};
