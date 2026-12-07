'use strict';

// Read-only re-arm reader for a COMPLETED Codex CLI/Desktop/plugin watch. Ported from the Linux
// branch's Lite-only `readLiteCodexDesktopGeneration` (c419612079aa) and enabled for every local
// parent binding: a reply to an async question that starts a new native turn never re-arms through
// the hook route (a late reply must not rearm old work), so the bound rollout's own `task_started`
// is the only fresh-turn anchor. The shared classifier also advances start_signal_at on tool and
// approval answers, which cannot safely distinguish a new turn from trailing activity after a
// completion or cancellation — hence this dedicated reader.
//
// Megalist C19 (plan D12): the server intercepts that reply hook on EVERY route, so the editor
// plugin (surface 'plugin') and SSH watches need this reader too, or a late answer that starts a new
// turn leaves the finished task finished. The plugin reads its local rollout like CLI/Desktop. An
// SSH watch's rollout lives on the other machine: the file reader below never opens a remote path
// itself; it asks an injected `readRemote(watch)` for the rollout's head and tail text, which the
// server answers from the background remote read (lib/codex_async_remote_attention.js). With no
// reader it returns null. Replay differs on purpose: lib/signal_replay.js (buildCodexDeps) hands the
// RECORDED rollout straight to the text predicate below, while the server reads the remote rollout
// every 2 s for a short window after an answer for that session arrived from that machine (plan
// D11) and, since the 2026-10-18 SSH parity change, otherwise on a slow batched cadence (at most one
// ssh exec per machine every 15 s; codex_async_remote_attention pumpCompleted). The decision is the
// same text predicate as local; only when its input is available differs, so production sees a
// hookless new SSH turn up to ~15 s (plus the copy catching up) later than a replay or a local watch.
// The 431 banked replays are identical before and after C19.
//
// ChatGPT Work (surface chatgpt-work, Megalist C15 / debt D11) runs local Codex under its own
// originator `codex_work_desktop` and has NO hook channel, so this rollout read is its only re-arm
// path after a done or a cancel. The decision lives in the text-only
// `codexCompletedWatchGenerationFromText`, which production (the file read below) and the bank
// replay (lib/signal_replay.js buildCodexDeps, fed the recorded rollout) both call — one predicate,
// never a replay-side copy.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  assertAllowedCodexTranscriptPath,
  classifyCodexActiveGenerationFromText,
  extractCodexSessionKey,
  extractCodexSessionMeta,
} = require('./codex_tracker');
const { isLocalCodexAsyncBinding, isRemoteCodexAsyncBinding, CODEX_ASYNC_PARENT_SURFACES,
  isCodexChromeAsyncNativeHeader,
  isCodexChromeAsyncParentRollout, CODEX_CHROME_ASYNC_ORIGINATOR } = require('./codex_async_questions');
// The Work parent test every Work rollout reader shares (originator, no surface, not a sub-agent).
const { isChatGptWorkParentRollout } = require('./chatgpt_work_send_verify');

const HEAD_BYTES = 256 * 1024;
const TAIL_BYTES = 512 * 1024;
// Codex CLI, Desktop and the plugin (the async-question list), plus the ChatGPT for Chrome side panel.
const PARENT_SURFACES = new Set([...CODEX_ASYNC_PARENT_SURFACES, 'chrome']);
// Over SSH only the Codex products that run on the remote machine: CLI, Desktop and the plugin.
// ChatGPT Work and the ChatGPT for Chrome side panel run locally only.
const REMOTE_PARENT_SURFACES = new Set(CODEX_ASYNC_PARENT_SURFACES);

// Chrome's native parent delivery and terminal closure are now observed. Its local re-arm and
// attention readers use the same qualified watch/header join; no native answer bridge is implied.
// Existing explicitly named local Chrome watches may reach the bounded native-header read without
// the newer stamp/thread_id fields. This candidate grants no attention and mutates no binding:
// sameSession plus the raw source/header check below must still authenticate the exact root.
function isLegacyLocalChromeRearmCandidate(watch) {
  return !!watch && watch.kind === 'ide_agent' && watch.provider === 'codex' && watch.surface === 'chrome' &&
    watch.source === 'local' && !watch.host && !watch.remote_host && !watch.agent_id && !watch.agentId &&
    !watch.parent_thread_id && (!Object.hasOwn(watch, 'is_subagent') || watch.is_subagent === false) &&
    (!Object.hasOwn(watch, 'thread_source') || typeof watch.thread_source === 'string' &&
      watch.thread_source.toLowerCase() !== 'subagent') &&
    (!Object.hasOwn(watch, 'codex_originator') || watch.codex_originator === undefined ||
      watch.codex_originator === '' || watch.codex_originator === CODEX_CHROME_ASYNC_ORIGINATOR) &&
    typeof watch.session_id === 'string' && !!watch.session_id && watch.session_id.trim() === watch.session_id &&
    (!Object.hasOwn(watch, 'thread_id') || watch.thread_id === undefined || watch.thread_id === '' ||
      typeof watch.thread_id === 'string' && watch.thread_id.trim() === watch.thread_id);
}

function isLocalCodexParentWatch(watch) {
  return isLocalCodexAsyncBinding(watch) || isLegacyLocalChromeRearmCandidate(watch);
}

// An SSH Codex CLI/Desktop/plugin parent binding: the same shape the other remote Codex readers use
// (source 'ssh', the machine in `host`, the remote rollout in transcript_path). `surface: ''` (an
// older binding) defers to the rollout header, like a local one. The async-question binding rule's
// SSH half, so the re-arm and the board agree on which SSH tasks count.
function isRemoteCodexParentWatch(watch) {
  return isRemoteCodexAsyncBinding(watch);
}

/**
 * Every binding the completed-watch re-arm asks this reader about: a local Codex parent, or an SSH
 * Codex CLI/Desktop/plugin parent. The poller's gate (lib/watch_tracker.js), so a binding added here
 * is re-armed there with no second list to update.
 */
function isCodexCompletedRearmWatch(watch) {
  return isLocalCodexParentWatch(watch) || isRemoteCodexParentWatch(watch);
}

// A parent rollout this binding may re-arm from. Codex CLI/Desktop/plugin/ChatGPT for Chrome are
// named by the surface enum, and a named binding only adopts a rollout of its own surface. An SSH
// binding adopts only a remote CLI/Desktop/plugin rollout (never Work or the Chrome side panel).
// A ChatGPT Work rollout is left unattributed by that enum (surface ''), and its watch binds with no
// surface, so it is accepted only for a surface-less binding: a Desktop or CLI binding never adopts a
// Work rollout, and an unknown originator still fails closed.
function isParentRolloutFor(watch, meta) {
  if (meta.is_subagent) return false;
  if (meta.surface === 'chrome' || watch.surface === 'chrome') {
    return isLegacyLocalChromeRearmCandidate(watch) && isCodexChromeAsyncParentRollout(meta);
  }
  if (isRemoteCodexParentWatch(watch)) {
    return REMOTE_PARENT_SURFACES.has(meta.surface) && (!watch.surface || meta.surface === watch.surface);
  }
  if (PARENT_SURFACES.has(meta.surface)) return !watch.surface || meta.surface === watch.surface;
  return !watch.surface && isChatGptWorkParentRollout(meta);
}

function sameSession(watch, meta, transcriptPath) {
  if (!isParentRolloutFor(watch, meta)) return false;
  const identities = new Set([meta.thread_id, meta.session_meta_session_id].filter(Boolean));
  if (!identities.size) return false;
  if (watch.thread_id && !identities.has(watch.thread_id)) return false;
  if (!watch.session_id) return true;
  const sessionId = String(watch.session_id).trim();
  if (identities.has(sessionId)) return true;
  // Discovery initially binds the rollout basename; hooks bind its internal UUID.
  // Accept the basename only when its UUID also agrees with the transcript metadata.
  return sessionId === path.basename(transcriptPath, '.jsonl') &&
    identities.has(extractCodexSessionKey(sessionId));
}

/**
 * The text-only decision shared by production and replay. `headText` must start at the rollout's
 * first byte (session_meta is its first line); `tailText` is whole records only, newest last. Returns
 * the latest parent `task_started` as a generation record the poller compares against the watch's
 * completion or cancel instant (`freshStartAfter`), or null when the binding is not a Codex parent
 * this reader re-arms (isCodexCompletedRearmWatch), the rollout is not this session, or no dated
 * start is outstanding.
 * A new turn already waiting on the user is outstanding work too: it re-arms so the ordinary
 * completion poll can present the precise gate.
 *
 * Native order (`started_after_done_turn_end`): true when the Done's own finished turn
 * (`watch.codex_done_turn_id`) has its end record in the text and the latest task_started, a DIFFERENT
 * turn, comes after that end record. Such a start is a new turn whatever the clocks say. An automatic
 * goal continuation starts 0-10 ms after the previous turn's task_complete (codex-cli 0.162.1 H25-C01:
 * 6 ms; Desktop 0.150 rollouts: 0 ms), before a Done the poller stamps from the rollout or a held Stop,
 * so `freshStartAfter` alone left that whole turn Done (H25-C01 goal 1: Done stamped 411 ms after the
 * continuation started, never re-armed). `done_turn_end_ms` is that end record's own time.
 */
function codexCompletedWatchGenerationFromText(watch, {
  headText = '', tailText = '', transcriptPath = '', mtimeMs, nowMs,
} = {}) {
  if (!isCodexCompletedRearmWatch(watch)) return null;
  const meta = extractCodexSessionMeta(headText);
  if (meta.surface === 'chrome' && !isCodexChromeAsyncNativeHeader(meta, headText)) return null;
  if (!sameSession(watch, meta, transcriptPath || watch.transcript_path || '')) return null;
  let nativeStartMs = 0;
  // Whether the FINISHED turn's own end record (task_complete / turn_aborted of the turn whose end
  // produced the Done, `watch.codex_done_turn_id`) is in the text (LOW-6 / delta review N1:
  // codexRearmAnchorMs admits its early rounding only then; any other turn's end proves nothing).
  const doneTurnId = typeof watch.codex_done_turn_id === 'string' ? watch.codex_done_turn_id.trim() : '';
  let finishedTurnEnded = false;
  // Native order: the done turn's end record and the latest start, by position in the text.
  let index = 0, doneTurnEndIndex = -1, doneTurnEndMs = 0, startIndex = -1, startTurnId = '';
  for (const line of String(tailText || '').split('\n')) {
    index += 1;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (record?.type !== 'event_msg') continue;
    const type = record.payload?.type;
    if (type === 'task_complete' || type === 'turn_aborted') {
      if (doneTurnId && record.payload.turn_id === doneTurnId) {
        finishedTurnEnded = true;
        doneTurnEndIndex = index;
        doneTurnEndMs = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) || 0 : 0;
      }
      continue;
    }
    if (type !== 'task_started') continue;
    // An undated latest start must not inherit an older turn's timestamp.
    const timestamp = record.timestamp || record.payload.timestamp;
    nativeStartMs = typeof timestamp === 'string' ? Date.parse(timestamp) || 0 : 0;
    startIndex = index;
    const turn = record.payload.turn_id ?? record.payload.turn_attribution?.turn_id;
    startTurnId = typeof turn === 'string' ? turn.trim() : '';
  }
  if (nativeStartMs <= 0) return null;
  const generation = classifyCodexActiveGenerationFromText(tailText, { mtimeMs, nowMs });
  const question = generation.inactive_reason === 'blocked_on_user_input';
  const permission = generation.inactive_reason === 'blocked_on_permission';
  if (!generation.generating && !question && !permission) return null;
  return {
    ...generation,
    generating: true,
    start_signal_at: new Date(nativeStartMs).toISOString(),
    finished_turn_end_seen: finishedTurnEnded,
    start_turn_id: startTurnId || null,
    started_after_done_turn_end: !!doneTurnId && !!startTurnId && startTurnId !== doneTurnId
      && doneTurnEndIndex >= 0 && startIndex > doneTurnEndIndex,
    done_turn_end_ms: doneTurnEndMs || null,
    blocked_on_user_input: question,
    blocked_on_permission: permission,
  };
}

function validRemoteClock(clock) {
  return !!clock && Number.isFinite(clock.remoteNowMs) && clock.remoteNowMs > 0
    && Number.isFinite(clock.localBeforeMs) && clock.localBeforeMs > 0
    && Number.isFinite(clock.localAfterMs) && clock.localAfterMs >= clock.localBeforeMs;
}

/**
 * The SSH half of the production read. `readRemote(watch)` returns the remote rollout's
 * `{ headText, tailText, clock, behind }` (head from the file's first byte; tail whole records only,
 * newest last; `clock` the remote `date +%s` read in the same ssh exec as that copy, with this Mac's
 * instants just before and after it; `behind` the bytes not fetched yet) or null, and never runs ssh
 * inside this call (it answers from a background cache). Anything else, a missing reader, a failed
 * read, a copy without its remote clock or one still catching up is null: the watch stays finished.
 *
 * TWO CLOCKS: the start this returns is the other Mac's time; the poller's Done/cancel instant is this
 * Mac's. The generation therefore carries `remote_clock`, and the poller converts its own instant
 * into the remote clock with codexRearmAnchorMs before comparing (freshStartAfter) and anchoring
 * (anchorWatchAtTurnStart), so a remote clock running behind or ahead no longer hides a quick
 * follow-up or exposes the finished turn.
 */
async function readRemoteCodexCompletedWatchGeneration(watch, readRemote, nowMs) {
  if (typeof readRemote !== 'function') return null;
  let snapshot;
  try { snapshot = await readRemote(watch); } catch { return null; }
  if (!snapshot || typeof snapshot.headText !== 'string' || typeof snapshot.tailText !== 'string') return null;
  if (!validRemoteClock(snapshot.clock) || snapshot.behind !== 0) return null;
  const generation = codexCompletedWatchGenerationFromText(watch, {
    headText: snapshot.headText, tailText: snapshot.tailText, transcriptPath: watch.transcript_path,
    mtimeMs: snapshot.mtimeMs, nowMs,
  });
  if (!generation) return null;
  const { remoteNowMs, localBeforeMs, localAfterMs } = snapshot.clock;
  return { ...generation, remote_clock: { remoteNowMs, localBeforeMs, localAfterMs } };
}

/**
 * The instant a re-arm generation's start must be strictly after, in that generation's own clock.
 * A local generation (no `remote_clock`) is on this Mac's clock: `localAnchorMs` unchanged. An SSH
 * generation's start is the remote clock, so this Mac's Done/cancel instant is converted with the
 * remote `date +%s` (R, whole seconds) read in the exec that produced the copy, between this Mac's
 * instants B (before) and A (after). The remote clock at some instant t in [B, A] was in
 * [R, R + 1 s), so the offset remote − local lies in (R − A, R + 1 s − B).
 *
 *  - 'done' rounds EARLY: localAnchorMs + R − A, the earliest remote instant the Done can have been.
 *    A turn that really started after Done is therefore never missed. Rounding early widens the
 *    window by at most (A − B) + 1 s, so the only extra re-arms are for a start inside that window
 *    before Done. That cannot be the turn whose end produced the Done: the copy is required to come
 *    from an exec that STARTED at or after Done (B ≥ localAnchorMs) and to be fully caught up, so
 *    that turn's own end record (on disk before the Done) is in the copy and the generation
 *    classifier reads that turn as finished. Only a start with no end after it, still open in a read
 *    made after Done, can re-arm: a turn that really is running. An older copy returns null and the
 *    next read (≤ 15 s, ≤ 2 s after an answer) decides. A hook-driven Done can come BEFORE the
 *    rollout writer appends that end record (2026-10-18 review LOW-6), so the early bound is used
 *    only when the copy holds the FINISHED turn's own task_complete/turn_aborted (the Done records
 *    that turn as `codex_done_turn_id`; `finished_turn_end_seen`). Another turn's end proves nothing
 *    about it (delta review N1); without the id or the record, 'done' rounds late like 'cancel'.
 *  - 'cancel' rounds LATE (lib/claude_tracker.js remoteClockBaselineMs: localAnchorMs + R + 1 s − B),
 *    the latest remote instant the cancel can have been. A cancelled turn's trailing records can
 *    still read as generating, so this shape never admits a start that might predate the cancel; a
 *    fresh turn starting within (A − B) + 1 s after the cancel waits for nothing better and is not
 *    re-armed (the cancel stays, as before this conversion).
 *
 * Null when the SSH generation has no usable clock, or (done) its copy predates the Done.
 */
function codexRearmAnchorMs(generation, localAnchorMs, { shape = 'done' } = {}) {
  if (!generation || !Object.hasOwn(generation, 'remote_clock')) return localAnchorMs;
  const clock = generation.remote_clock;
  if (!validRemoteClock(clock) || !Number.isFinite(localAnchorMs) || localAnchorMs <= 0) return null;
  // The Claude gate stale check's LATE conversion, shared (required lazily: claude_tracker is large).
  if (shape === 'cancel') return require('./claude_tracker').remoteClockBaselineMs(localAnchorMs, clock) || null;
  if (clock.localBeforeMs < localAnchorMs) return null;
  // LOW-6 / N1: early rounding is safe only when the finished turn's OWN end record is in the copy.
  // A hook-driven Done can precede the rollout's task_complete; then the anchor rounds LATE.
  if (generation.finished_turn_end_seen !== true) {
    return require('./claude_tracker').remoteClockBaselineMs(localAnchorMs, clock) || null;
  }
  return localAnchorMs + clock.remoteNowMs - clock.localAfterMs;
}

/**
 * The LOCAL-clock floor for the hook-hint filters of an SSH re-arm (2026-10-18 review HIGH-2). The
 * re-arm anchors `linked_at` at the remote start S, because the transcript scans compare remote
 * record times with it. The hook store stamps its hints (completion_hint_at, updated_at,
 * tool_use_id_at) with THIS Mac's clock, so those filters need the start in this Mac's clock instead,
 * rounded LATE: with the offset remote − local in (R − A, R + 1 s − B) (see codexRearmAnchorMs), the
 * local start was before S − R + A. Never earlier than this Mac's Done/cancel instant either, so the
 * finished turn's own Stop (stamped at or before that instant) is out of scope. A follow-up turn
 * shorter than the floor's rounding whose Stop lands under it is finished by the transcript scan
 * instead (its task_complete is after the remote linked_at). Null for a local generation (its
 * linked_at already is this Mac's clock) or one without a usable remote clock.
 */
function codexRearmHintFloorMs(generation, localAnchorMs) {
  if (!generation || !Object.hasOwn(generation, 'remote_clock')) return null;
  const clock = generation.remote_clock;
  const startMs = Date.parse(generation.start_signal_at || '') || 0;
  if (!validRemoteClock(clock) || !(startMs > 0)) return null;
  const lateLocalStartMs = startMs - clock.remoteNowMs + clock.localAfterMs;
  return Math.max(lateLocalStartMs, Number.isFinite(localAnchorMs) ? localAnchorMs : 0);
}

/**
 * Production read of the bound rollout for `codexCompletedWatchGenerationFromText`. Null whenever
 * the file is missing, unreadable, replaced, outside ~/.codex/sessions, or not this session. An SSH
 * binding is answered only through the injected `readRemote` (see above).
 */
async function readCodexCompletedWatchGeneration(watch, { homeDir = os.homedir(), nowMs, readRemote } = {}) {
  if (isRemoteCodexParentWatch(watch)) return readRemoteCodexCompletedWatchGeneration(watch, readRemote, nowMs);
  if (!isLocalCodexParentWatch(watch) || !path.isAbsolute(watch.transcript_path || '')) return null;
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
    const head = Buffer.alloc(Math.min(stat.size, HEAD_BYTES));
    const headRead = await file.read(head, 0, head.length, 0);
    const headText = head.subarray(0, headRead.bytesRead).toString('utf8');
    // Identity first, so a foreign rollout never costs the tail read.
    const meta = extractCodexSessionMeta(headText);
    if (!sameSession(watch, meta, allowed) || meta.surface === 'chrome' &&
      !isCodexChromeAsyncNativeHeader(meta, headText)) return null;
    const start = Math.max(0, stat.size - TAIL_BYTES);
    const tail = Buffer.alloc(stat.size - start);
    const tailRead = await file.read(tail, 0, tail.length, start);
    let raw = tail.subarray(0, tailRead.bytesRead).toString('utf8');
    if (start > 0) {
      const newline = raw.indexOf('\n');
      if (newline < 0) return null;
      raw = raw.slice(newline + 1); // never parse a partial record at the tail boundary
    }
    return codexCompletedWatchGenerationFromText(watch, {
      headText, tailText: raw, transcriptPath: allowed, mtimeMs: stat.mtimeMs, nowMs,
    });
  } catch {
    return null; // Missing, unreadable, replaced or disallowed files never re-arm.
  } finally {
    if (file) await file.close().catch(() => {});
  }
}

module.exports = {
  readCodexCompletedWatchGeneration,
  codexRearmAnchorMs,
  codexRearmHintFloorMs,
  codexCompletedWatchGenerationFromText,
  isLocalCodexParentWatch,
  isRemoteCodexParentWatch,
  isCodexCompletedRearmWatch,
};
