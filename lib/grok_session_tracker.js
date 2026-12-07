'use strict';

/*
 * grok_session_tracker.js — production tracking for grok CLI sessions (live-feed campaign R2c).
 *
 * The file-based ide_agent watch for grok, modeled on lib/claude_cowork_tracker.js (the closest
 * precedent: no hook tap, a per-session on-disk log is the whole channel). A grok session lives at
 * ~/.grok/sessions/<url-encoded-cwd>/<uuidv7>/ (ReconPlaybook §7); the files this module reads:
 *
 *   events.jsonl  — LIVE-flushed lifecycle log (the flagship channel; R2b campaign-verified):
 *                   turn_started {session_id, model_id, yolo_mode} · tool_started/tool_completed
 *                   {tool_name, outcome} · permission_requested/permission_resolved
 *                   {tool_name, decision, wait_ms} · turn_ended {outcome, cancellation_category}
 *   summary.json  — rewritten during the turn; header one-stop-shop {info.cwd, current_model_id,
 *                   head_branch, ...}
 *   updates.jsonl — ACP session/update mirror, flushed INCREMENTALLY at message/tool boundaries
 *                   (LIVE mid-turn — re-verified 2026-07-12 L5 with a 100ms file-size sampler in
 *                   headless, ACP AND TUI modes on 0.2.93: the mid-turn agent_message_chunk was on
 *                   disk seconds before the next tool finished. This SUPERSEDES the R2a
 *                   "turn-end flush" claim — that probe's turn was too fast to distinguish the
 *                   flush boundaries; evidence: ClosureCampaign/evidence/l5/t2-liveness/):
 *                   user_message_chunk (prompt) · agent_thought_chunk / agent_message_chunk
 *                   (mid-turn narrative — the T2 note channel, parseGrokUpdatesRecords below;
 *                   the LAST agent_message_chunk is the stop-text source) · tool_call/… ;
 *                   chat_history.jsonl — raw model messages (prompt fallback).
 *
 * GATE SEMANTICS (campaign-verified, platforms/grok-cli/livefeed-mapping.proposed.json):
 *   - EVERY tool call logs a permission_requested → permission_resolved {decision:'allow',
 *     wait_ms:0} pair, even under always-approve. A REAL permission gate is a permission_requested
 *     left UNRESOLVED (pending = requested-without-resolved); a held gate resolves with wait_ms ≈
 *     the human dwell.
 *   - The ask_user_question tool is the QUESTION gate: pending = tool_started ask_user_question
 *     without its tool_completed. It ALSO logs an instant permission pair (wait_ms 0) — permission
 *     events on tool_name 'ask_user_question' are attributed to the question, never to a
 *     permission gate.
 *   - Question/permission PAYLOADS ride the agent→client RPCs only (tier-1 honesty; the disk
 *     carries kind-level markers).
 *
 * SAFETY: session dirs are only ever read under <grok home>/sessions (assertAllowedGrokSessionDir);
 * ~/.grok/auth.json is a secret and lives OUTSIDE that subtree. Local-only this wave (R2d runs ssh).
 */

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { truncateCleanHumanPromptPreview } = require('./human_prompt_preview');
const { isSummarizerSession, isSummarizerPrompt } = require('./auto_context_sessions');
const { applyActiveGenerationStaleCutoff, activeGenerationStaleMs, toIso } = require('./active_generation');
const {
  clamp,
  clampBlock,
  CAPS,
  summarizeToolInput,
} = require('./live_turn_normalizer');

const DEFAULT_MAX_RUNS = 30;
const DEFAULT_TAIL_BYTES = 1024 * 1024; // events.jsonl tail cap (mirrors the cowork audit cap)
const DEFAULT_UPDATES_TAIL_BYTES = 1024 * 1024; // updates.jsonl tail for the stop-text pull
const GROK_QUESTION_TOOL = 'ask_user_question';
// A resolved permission pair faster than this is grok's own auto-approve bookkeeping (observed
// 0–4ms under always-approve; the driver's held gates resolve at ≈ the dwell, e.g. wait_ms 4004).
// Only pairs at/over the threshold render as real gate_open/gate_answered feed rows.
const GROK_INSTANT_GATE_MS = 1000;

/** The real grok state home (auth + sessions). GROK_HOME env overrides (fake-HOME shim safe). */
function getGrokHome(homeDir = os.homedir()) {
  const env = typeof process.env.GROK_HOME === 'string' ? process.env.GROK_HOME.trim() : '';
  return env || path.join(homeDir, '.grok');
}

function getGrokSessionsRoot(homeDir = os.homedir()) {
  return path.join(getGrokHome(homeDir), 'sessions');
}

/**
 * Path guard: a watchable grok session dir must live DIRECTLY under <grok home>/sessions/<group>/
 * (two levels below the root — the url-encoded-cwd group, then the uuid session dir). Throws on
 * anything else so a hostile session_dir can never read outside the grok sessions tree.
 */
function assertAllowedGrokSessionDir(sessionDir, homeDir = os.homedir()) {
  const raw = typeof sessionDir === 'string' ? sessionDir.trim() : '';
  if (!raw) throw new Error('Grok session dir is required');
  const resolved = path.resolve(raw);
  const root = path.resolve(getGrokSessionsRoot(homeDir));
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Grok session dir must live under the grok sessions root');
  }
  const parts = rel.split(path.sep).filter(Boolean);
  if (parts.length !== 2) {
    throw new Error('Grok session dir must be <sessions root>/<workspace group>/<session id>');
  }
  return resolved;
}

// The Grok unified-channel store (Grok CLI 2.0.9, <grok home>/agent-host/sessions/<uuid>) is read by
// lib/grok_unified_io.js; required lazily because its readers require this module.
function grokUnified() {
  return require('./grok_unified_io');
}

/**
 * Path guard for a watch link: a legacy session dir (assertAllowedGrokSessionDir, unchanged) or a unified one,
 * decided by shape only — exactly <grok home>/agent-host/sessions/<uuid>, a real directory with a unified
 * meta.json. Throws the legacy error for anything else.
 */
function assertAllowedGrokWatchSessionDir(sessionDir, homeDir = os.homedir()) {
  try {
    return assertAllowedGrokSessionDir(sessionDir, homeDir);
  } catch (legacyError) {
    if (!grokUnified().isUnifiedGrokSessionPath(sessionDir, homeDir)) throw legacyError;
    return grokUnified().assertUnifiedGrokWatchDir(sessionDir, homeDir);
  }
}

/**
 * Resolve a session dir from a bare session id: the two-level legacy tree first, then the unified store
 * (<grok home>/agent-host/sessions/<id>, only when it has the unified shape).
 */
function resolveGrokSessionDirById(sessionId, homeDir = os.homedir()) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!sid || sid.includes('/') || sid.includes('\\') || sid === '.' || sid === '..') return '';
  const root = getGrokSessionsRoot(homeDir);
  let groups = [];
  try {
    groups = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    groups = [];
  }
  for (const group of groups) {
    const candidate = path.join(root, group.name, sid);
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      /* not in this group */
    }
  }
  const { unifiedSessionDirForId, isUnifiedSessionDir } = require('./grok_unified_store');
  const unified = unifiedSessionDirForId(sid, getGrokHome(homeDir));
  return unified && isUnifiedSessionDir(unified) ? unified : '';
}

/**
 * What a Grok session source supports. Local legacy files (no io) support everything. An injected `io` states
 * its own `capabilities`; absent ones keep the injected-source behavior this file always had for io:
 *   cancelFinal       (default true)  a cancelled parent turn returns before children are read;
 *   producerLiveness  (default false) the producer-gone release, with the source's own io.producerFiles;
 *   schedules         (default false) the spent near-schedule check of the hold-v2 Done read;
 *   subagentWake      (default false) the source names a sub-agent's turn the watched session never writes
 *                     (io.subagentWake(afterMs): the Grok 2.0.9 unified store, where a child woken by its own job
 *                     does not wake its parent): a finished watch re-arms on it at its own link, and a child-gate
 *                     resume after the parent's own turn ended keeps the link (grokWatchActiveGenerationSince);
 *   ownGateResume     (default false) a pause on the watched session's own gate resumes Working once that gate was
 *                     answered and its turn ended between two polls while the turn's Done is still held
 *                     (grokOwnGateResolution: the Grok 2.0.9 unified store, batch D d1). A local legacy (1.x) read
 *                     keeps the pause until the held Done is served.
 * The scheduled-child wake reader and the events-file stat read local files directly, so they stay local-only
 * (an io may supply io.mtimeMs for the latter).
 */
function grokSourceCapabilities(io) {
  if (!io) return { cancelFinal: false, producerLiveness: true, schedules: true, scheduledChildWake: true, subagentWake: false, endedTurnWake: false,
    ownGateResume: false, localStat: true };
  const caps = io.capabilities && typeof io.capabilities === 'object' ? io.capabilities : {};
  return {
    cancelFinal: caps.cancelFinal !== false,
    producerLiveness: caps.producerLiveness === true && typeof io.producerFiles === 'function',
    schedules: caps.schedules === true,
    scheduledChildWake: false,
    subagentWake: caps.subagentWake === true && typeof io.subagentWake === 'function',
    endedTurnWake: caps.endedTurnWake === true,
    ownGateResume: caps.ownGateResume === true,
    localStat: false,
  };
}

/** The unified io for this read when the dir has the unified shape (never with an injected io or in replay). */
function grokUnifiedIoFor(sessionDir, options) {
  if (options.io || options.skipPathValidation) return null;
  if (!grokUnified().isUnifiedGrokSessionPath(sessionDir, options.homeDir)) return null;
  return grokUnified().grokUnifiedIo({ homeDir: options.homeDir, nowMs: options.nowMs, source: options.unifiedSource || null });
}

function grokEventsPath(sessionDir) {
  return path.join(sessionDir, 'events.jsonl');
}

function grokUpdatesPath(sessionDir) {
  return path.join(sessionDir, 'updates.jsonl');
}

function grokSummaryPath(sessionDir) {
  return path.join(sessionDir, 'summary.json');
}

/**
 * The bounded tail of a JSONL file: { text, start }, where `start` is the byte offset of the first
 * byte of `text` (the leading partial line of a mid-file window is dropped, so `start` is a line start).
 */
async function readTailWindow(filePath, maxBytes = DEFAULT_TAIL_BYTES) {
  const fh = await fsp.open(filePath, 'r');
  try {
    const stat = await fh.stat();
    const start = Math.max(0, stat.size - maxBytes);
    const len = stat.size - start;
    if (len <= 0) return { text: '', start: stat.size };
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, start);
    if (start > 0) {
      const nl = buf.indexOf(10);
      return nl === -1 ? { text: '', start: stat.size } : { text: buf.subarray(nl + 1).toString('utf8'), start: start + nl + 1 };
    }
    return { text: buf.toString('utf8'), start: 0 };
  } finally {
    await fh.close();
  }
}

async function readTailText(filePath, maxBytes = DEFAULT_TAIL_BYTES) {
  return (await readTailWindow(filePath, maxBytes)).text;
}

function parseJsonlLines(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') out.push(obj);
    } catch {
      /* partial/garbled line — skip */
    }
  }
  return out;
}

function eventTimeMs(obj) {
  const ts = obj && typeof obj.ts === 'string' ? Date.parse(obj.ts) : NaN;
  return Number.isFinite(ts) ? ts : 0;
}

function isQuestionTool(obj) {
  return !!obj && typeof obj.tool_name === 'string' && obj.tool_name.trim() === GROK_QUESTION_TOOL;
}

// Session summaries retain the identity when a bounded event tail no longer includes turn_started.
// Any explicit conflict still invalidates the current-source fallback.
function grokSessionIdentityMatches(records, summary, sessionId) {
  return (!summary?.session_id || summary.session_id === sessionId)
    && (summary?.session_id === sessionId || records.some(record => record.session_id === sessionId))
    && records.every(record => !Object.hasOwn(record, 'session_id') || record.session_id === sessionId);
}

function grokCurrentGateFromRecords(records, summary, sessionId, options = {}) {
  if (!grokSessionIdentityMatches(records, summary, sessionId)) return '';
  const st = { reason: '', generating: false, startMs: 0, lastMs: 0 };
  for (const record of records) foldGrokEvent(st, record, eventTimeMs(record));
  if (st.reason !== 'permission' && st.reason !== 'question') return '';
  const gate = records.findLast(record => isQuestionTool(record)
    ? record.type === 'tool_started' : record.type === 'permission_requested');
  const gateMs = eventTimeMs(gate);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  return gateMs > 0 && gateMs >= (options.sinceMs || 0) && gateMs <= nowMs && nowMs - gateMs <= activeGenerationStaleMs(options)
    ? st.reason : '';
}

/*
 * Fold one events.jsonl record into the shared scan state used by BOTH the completion check and
 * the active-generation classifier (one vocabulary, two projections):
 *   reason: '' | 'permission' | 'question' | 'done' | 'cancelled'
 */
function foldGrokEvent(st, obj, ts) {
  switch (obj.type) {
    case 'turn_started':
      st.reason = '';
      st.generating = true;
      st.startMs = ts || st.lastMs || st.startMs;
      break;
    case 'tool_started':
      if (isQuestionTool(obj)) {
        st.reason = 'question';
        st.generating = false;
      }
      break;
    case 'tool_completed':
      if (isQuestionTool(obj) && st.reason === 'question') {
        st.reason = '';
        st.generating = true;
        st.startMs = ts || st.lastMs || st.startMs;
      }
      break;
    case 'permission_requested':
      // ask_user_question's own instant permission pair belongs to the QUESTION channel.
      if (!isQuestionTool(obj)) {
        st.reason = 'permission';
        st.generating = false;
      }
      break;
    case 'permission_resolved':
      if (!isQuestionTool(obj) && st.reason === 'permission') {
        st.reason = '';
        st.generating = true;
        st.startMs = ts || st.lastMs || st.startMs;
      }
      break;
    case 'turn_ended':
      // 'interrupted' (grok 1.0.62): written by `grok -r` when it resumes a session whose process died
      // mid-turn (measured 2026-10-18). That turn never completed, so it is a cancel, never a done.
      st.reason = obj.outcome === 'cancelled' || obj.outcome === 'interrupted' ? 'cancelled' : 'done';
      st.generating = false;
      // The stop instant hold-v2's stop hold runs from (grokTurnCompletedSince).
      st.endMs = ts || st.lastMs || 0;
      break;
    default:
      break; // phase_changed / loop_started / first_token / yolo_toggled: no state content
  }
}

// --- outstanding background/sub-agent work (the updates.jsonl hold) --------------------------
//
// grok records background work ONLY in updates.jsonl — events.jsonl carries ZERO background
// records (152-record census, Grok Coverage Phase-3 recon 2026-07-17), so a done decided from
// events.jsonl alone false-clears while a background task or a still-running sub-agent child is
// outstanding (measured live: a 45s false clear on background-task; a sleeping child killed at
// its parent's early done). The oracle: STARTED ids (task_backgrounded.task_id /
// subagent_spawned.subagent_id) minus FINISHED ids (task_completed.task_snapshot.task_id /
// subagent_finished.subagent_id); non-empty at turn end ⇒ the turn's work is NOT done — HOLD.
// Completion then fires `will_wake` and grok auto-opens a real new turn in the SAME session
// (prompt_id "task-completed-<id>"/"subagent-completed-<id>"), whose turn_ended is the true done.
//
// CAPTURE-side bound (lib/grok_auto_flow teardown hold): a harness run must stay bounded, and the
// flow sees the LIVE notification stream (chunks reset its clock), so 180s of true stream silence
// is decisive there. The PRODUCTION monitor uses the per-kind bounds below instead.
const GROK_OUTSTANDING_STALE_RELEASE_MS = 180_000;

// PRODUCTION stale bounds, per work kind (2026-07-17 round 5, user-decided):
// - task: 5 min. The only way a background task holds past this is the deliberately-eternal
//   server (task_completed never comes — live-proven zombie listener). The agent's stop WAS the
//   true done there, so the release clears as DONE — just late. A slow task that finishes later
//   fires will_wake → a real wake turn → the existing done→working re-arm flips the watch back
//   (watch_tracker's completed-watch pass, which re-arms a DONE-cleared watch only — see the
//   asymmetry note under `subagent` below), so an early release self-heals.
// - subagent: 30 min, and child-session file activity RESETS the clock (a working child writes
//   its own events/updates — silence across parent AND child threads is required to release).
//   A healthy child always ends in subagent_finished; total 30-min silence means killed/wedged/
//   abandoned, so the release clears as CANCELLED (probe-proven there is NO direct killed
//   signal: active_sessions.json stays [] for ACP sessions even after SIGKILL, and a dead
//   process writes nothing — time is the only discriminator). NOTE the asymmetry: unlike the
//   DONE release above, a CANCELLED release does NOT self-heal — see the stale-release comment
//   in grokTurnCompletedSince.
// - process death (2026-10-18, lib/grok_producer_liveness.js): locally the producer IS observable —
//   the live grok process holds events.jsonl, and a sub-agent child runs inside it. A local watch
//   whose open turn (or sub-agent-only hold) was seen held by grok and then had no holder and no new
//   records for >= 3 checks spanning >= 30 s clears CANCELLED promptly (one-shot), and that release
//   DOES self-heal on any later record (watch_tracker grokProducerGoneRecordsAfter). An SSH watch never
//   gets this release (SSH tracking removed 2026-11-18). The
//   30-min bound and its D20-only re-arm stay for an alive-but-silent child and an unseen producer.
const GROK_TASK_STALE_RELEASE_MS = 5 * 60_000;
const GROK_BACKGROUND_POLICY = 'independent-shells-v1';
// The policy before the census: every open background command holds Done (stale-released above).
const GROK_LEGACY_BACKGROUND_POLICY = 'outstanding-work-hold-v1';
// Hold policy v2 (Kaj, 2026-11-07), the policy production serves now. P1: an open sub-agent holds the
// parent Working until its own subagent_finished, with no silence bound; a producer-gone release of
// that hold is a source loss and serves Unknown, never Cancelled. P2: any open background command
// (monitor included) holds only GROK_STOP_HOLD_MS from the turn's own turn_ended, then Done beside
// the census. P3: a near one-shot schedule holds the same GROK_STOP_HOLD_MS, then Done beside the
// served native schedule (lifecycle.native_schedules); a far or recurring schedule never holds.
// The two older policies stay reachable for recordings stamped (or unstamped) under them.
const GROK_HOLD_V2_POLICY = 'hold-v2';
const GROK_STOP_HOLD_MS = 15_000;
const GROK_BACKGROUND_POLICIES = Object.freeze([GROK_HOLD_V2_POLICY, GROK_BACKGROUND_POLICY, GROK_LEGACY_BACKGROUND_POLICY]);
/**
 * The Done policy production applies to a grok watch: hold-v2 for every watch shape (local and SSH
 * serve the background-command census beside Done; a shape the census cannot serve still has no
 * background hold beyond the stop hold). server.js and the recorder's stamp both read this, so a new
 * recording carries hold-v2 and grades against it.
 */
function grokBackgroundPolicyForWatch(_wt) {
  return GROK_HOLD_V2_POLICY;
}
/**
 * The Done policy a recording replays under: the policy stamped at capture
 * (grok_background_policy, what production applied), else the pre-stamp rule — a recording captured
 * under the census (background_usage_required) replays the census policy, every other one the hold
 * it was captured with.
 */
function grokReplayBackgroundPolicy(rec) {
  const stamped = rec && rec.grok_background_policy;
  if (GROK_BACKGROUND_POLICIES.includes(stamped)) return stamped;
  return rec && rec.background_usage_required === true ? GROK_BACKGROUND_POLICY : GROK_LEGACY_BACKGROUND_POLICY;
}
const GROK_SUBAGENT_STALE_RELEASE_MS = 30 * 60_000;
// Oracle pair #3 — SCHEDULED tasks (grok's self-wake, claude's stop_cron_hold analog). A
// `scheduled_task_created` carries `next_fire_at`; the wake auto-fires a real new turn at that
// instant (TUI-proven — headless ACP only queues it), then `scheduled_task_deleted` closes the
// one-shot. Hold done ONLY for a NEAR-future fire (the created→fire gap ≤ NEAR_MS), bounded to
// fire_at + FIRE_GRACE (enough for the wake turn to start; the active-generation re-arm then owns
// the working state). A far-future or long-recurring schedule does NOT hold — the agent is
// genuinely idle until then; the re-arm flips it working at each fire (the tolerated-reactivation
// shape, matching claude's recurring-cron handling).
const GROK_SCHEDULE_NEAR_MS = 10 * 60_000;
const GROK_SCHEDULE_FIRE_GRACE_MS = 2 * 60_000;

/**
 * Classify one updates.jsonl `_x.ai/session/update` record's outstanding-work meaning.
 * @returns {null|{kind:'start'|'finish', id:string, work:'task'|'subagent'|'schedule', wake:boolean, fireAtMs?:number, monitor?:true}}
 */
function classifyGrokOutstandingUpdate(update) {
  if (!update || typeof update !== 'object') return null;
  const su = String(update.sessionUpdate || '');
  if (su === 'task_backgrounded') {
    const id = String(update.task_id || '');
    // A monitor is a background task whose output streams back to the agent as wake turns; it is
    // not an independent shell (see GROK_BACKGROUND_POLICY below).
    return id ? { kind: 'start', id, work: 'task', wake: false, ...(isGrokMonitorLaunch(update) ? { monitor: true } : {}) } : null;
  }
  if (su === 'subagent_spawned') {
    const id = String(update.child_session_id || update.subagent_id || '');
    return id ? { kind: 'start', id, work: 'subagent', wake: false } : null;
  }
  if (su === 'scheduled_task_created') {
    const id = String(update.task_id || '');
    if (!id) return null;
    const fireAtMs = Date.parse(update.next_fire_at || '') || 0;
    return { kind: 'start', id, work: 'schedule', wake: false, fireAtMs };
  }
  if (su === 'task_completed') {
    const snap = update.task_snapshot && typeof update.task_snapshot === 'object' ? update.task_snapshot : {};
    const id = String(snap.task_id || '');
    return id ? { kind: 'finish', id, work: 'task', wake: update.will_wake === true } : null;
  }
  if (su === 'subagent_finished') {
    const id = String(update.child_session_id || update.subagent_id || '');
    return id ? { kind: 'finish', id, work: 'subagent', wake: update.will_wake === true } : null;
  }
  if (su === 'scheduled_task_deleted') {
    const id = String(update.task_id || '');
    return id ? { kind: 'finish', id, work: 'schedule', wake: false } : null;
  }
  return null;
}

/** updates.jsonl record timestamp in ms: _meta.agentTimestampMs (precise) else timestamp (epoch s). */
function grokUpdatesRecordMs(obj) {
  const meta = obj && obj.params && obj.params._meta;
  if (meta && Number.isFinite(Number(meta.agentTimestampMs))) return Number(meta.agentTimestampMs);
  const secs = Number(obj && obj.timestamp);
  return Number.isFinite(secs) && secs > 0 ? secs * 1000 : 0;
}

/**
 * Scan updates.jsonl text for outstanding background/sub-agent work. Pure text scan — the
 * per-kind hold/stale decision (which needs the clock and child-file liveness) lives in
 * grokTurnCompletedSince.
 * @returns {{outstanding: Array<{id: string, work: 'task'|'subagent'|'schedule', startedMs: number, fireAtMs: number}>,
 *            started: number, finished: number, lastRecordMs: number}}
 */
function grokOutstandingWorkFromText(text, options = {}) {
  const sinceMs = Number.isFinite(Number(options.sinceMs)) ? Number(options.sinceMs) : 0;
  const open = new Map(); // id -> { work, startedMs, fireAtMs }
  let started = 0;
  let finished = 0;
  let lastRecordMs = 0;
  for (const obj of parseJsonlLines(String(text || ''))) {
    const update = obj && obj.params && obj.params.update && typeof obj.params.update === 'object'
      ? obj.params.update
      : null;
    if (!update) continue;
    const ms = grokUpdatesRecordMs(obj);
    if (ms) lastRecordMs = Math.max(lastRecordMs, ms);
    const row = classifyGrokOutstandingUpdate(update);
    if (!row) continue;
    // Use only the current native turn's child bookends, including before a permission-rearm link.
    // Task/schedule bounds retain the ordinary watch floor.
    const childFloor = row.work === 'subagent' && options.subagentSinceMs > 0
      ? options.subagentSinceMs : 0;
    if (childFloor) {
      const params = obj.params || {};
      if (!ms || ms < childFloor || ms > options.nowMs) continue;
      if (['sessionId', 'session_id'].some(key => Object.hasOwn(params, key)
        && params[key] !== options.sessionId)) continue;
      if (Object.hasOwn(obj, 'session_id') && obj.session_id !== options.sessionId) continue;
    } else {
      // A task or schedule may keep an older floor than the link (hold-v2: the watch's first link, so a
      // background command an earlier turn of the same watch launched still counts after a wake re-arm).
      const floor = row.work !== 'subagent' && options.workSinceMs > 0 ? options.workSinceMs : sinceMs;
      if (floor && ms && ms < floor) continue;
    }
    if (row.work === 'subagent' && options.subagentHistory instanceof Map) {
      if (row.kind === 'start') options.subagentHistory.set(row.id, { id: row.id, work: row.work, startedMs: ms, finishedMs: 0 });
      else if (options.subagentHistory.has(row.id)) options.subagentHistory.get(row.id).finishedMs = ms;
    }
    if (row.kind === 'start') {
      started += 1;
      // The background-command census (lib/grok_background_tasks.js) admits a launch only when the
      // record carries this session's own id; the census Done policy may skip only what it serves.
      const censusAdmitted = row.work === 'task' && typeof options.sessionId === 'string' && options.sessionId !== ''
        && obj.params && obj.params.sessionId === options.sessionId;
      open.set(row.id, { work: row.work, startedMs: ms || 0, fireAtMs: row.fireAtMs || 0, censusAdmitted, monitor: row.monitor === true });
    } else {
      finished += 1;
      open.delete(row.id);
    }
  }
  const outstanding = [...open.entries()].map(([id, v]) => ({ id, work: v.work, startedMs: v.startedMs, fireAtMs: v.fireAtMs || 0,
    ...(v.censusAdmitted ? { censusAdmitted: true } : {}), ...(v.monitor ? { monitor: true } : {}) }));
  return { outstanding, started, finished, lastRecordMs };
}

// Outstanding-work bookends before the bounded updates tail (review grok BLOCKER 1). The fold above reads
// the 1 MiB updates tail; a turn that launches work and then writes more than that before turn_ended pushes
// the launch out of the window, and an unseen launch would let Done through. When the tail starts mid-file,
// the file's bytes before it are scanned (bounded) for the bookend records only, projected to the fields the
// fold reads, and folded ahead of the tail. The remote reader (lib/remote_grok_tracker.js) does the same scan
// on the remote host. A scan that cannot complete leaves completion unknown (a thrown error), never Done.
const GROK_BOOKEND_UPDATES = Object.freeze(['task_backgrounded', 'subagent_spawned', 'scheduled_task_created',
  'task_completed', 'subagent_finished', 'scheduled_task_deleted']);
const GROK_BOOKEND_SCAN_MAX_BYTES = 256 * 1024 * 1024; // keep equal to the remote SCAN_MAX
const GROK_BOOKEND_TEXT_MAX_BYTES = 1024 * 1024; // keep equal to the remote BOOKEND_MAX
const GROK_BOOKEND_CACHE_MAX_RECORDS = 65536;
const GROK_BOOKEND_CACHE_MAX_FILES = 64;
const GROK_BOOKEND_NEEDLES = GROK_BOOKEND_UPDATES.map(name => Buffer.from(name));
const grokBookendCache = new Map(); // file -> { identity, scannedTo, guard, records: [{ ms, text }] }

function grokBookendError(code) {
  const error = new Error(`Grok outstanding-work bookends unavailable (${code})`);
  error.code = code;
  return error;
}

/**
 * The fields of one updates.jsonl outstanding-work bookend that grokOutstandingWorkFromText reads (record
 * clock, session identity, task/child ids, fire time, wake and monitor markers); null for any other record.
 * lib/remote_grok_tracker.js bookend_record is the same projection on the remote host.
 */
function projectGrokBookendRecord(obj) {
  const params = obj && typeof obj === 'object' ? obj.params : null;
  const update = params && typeof params === 'object' ? params.update : null;
  if (!update || typeof update !== 'object' || !GROK_BOOKEND_UPDATES.includes(update.sessionUpdate)) return null;
  const out = {};
  for (const key of ['timestamp', 'session_id']) if (Object.hasOwn(obj, key)) out[key] = obj[key];
  const p = {};
  for (const key of ['sessionId', 'session_id']) if (Object.hasOwn(params, key)) p[key] = params[key];
  const meta = params._meta;
  if (meta && typeof meta === 'object' && Object.hasOwn(meta, 'agentTimestampMs')) p._meta = { agentTimestampMs: meta.agentTimestampMs };
  const u = {};
  for (const key of ['sessionUpdate', 'task_id', 'child_session_id', 'subagent_id', 'next_fire_at', 'will_wake', 'output_file']) {
    if (Object.hasOwn(update, key)) u[key] = update[key];
  }
  if (update.sessionUpdate === 'scheduled_task_created') {
    if (typeof update.prompt === 'string') {
      const { LABEL_CHARS } = require('./grok_native_schedules');
      const prefix = Array.from(update.prompt.replace(/\s+/g, ' ').trim()).slice(0, LABEL_CHARS + 1);
      // Keep the overlength marker through grokScheduleTitle's trim even at a word boundary.
      if (prefix.length > LABEL_CHARS) prefix[LABEL_CHARS] = '…';
      u.prompt = prefix.join('');
    }
    if (typeof update.human_schedule === 'string' && update.human_schedule.length <= 128) u.human_schedule = update.human_schedule;
  }
  if (update.sessionUpdate === 'scheduled_task_created' || update.sessionUpdate === 'scheduled_task_deleted') out.method = obj.method;
  if (typeof update.monitor_description === 'string') u.monitor_description = '';
  const snap = update.task_snapshot;
  if (snap && typeof snap === 'object' && !Array.isArray(snap) && Object.hasOwn(snap, 'task_id')) u.task_snapshot = { task_id: snap.task_id };
  p.update = u;
  out.params = p;
  return out;
}

/**
 * The projected bookend records of updates.jsonl bytes [0, end) whose clock is unknown (0) or at/after
 * floorMs, as JSONL text in file order. `end` is the bounded tail's first line start. Append-only growth is
 * scanned incrementally (cached per file identity, re-verified by the bytes just before the scanned end).
 */
async function readGrokOutstandingBookends(filePath, end, floorMs = 0) {
  if (!(end > 0)) return '';
  if (end > GROK_BOOKEND_SCAN_MAX_BYTES) throw grokBookendError('SOURCE_CAP');
  const fh = await fsp.open(filePath, 'r');
  try {
    const st = await fh.stat();
    if (end > st.size) throw grokBookendError('SOURCE_TRUNCATED');
    const identity = `${st.dev}:${st.ino}`;
    const guardOf = async upTo => {
      const from = Math.max(0, upTo - 4096), buf = Buffer.alloc(upTo - from);
      const { bytesRead } = await fh.read(buf, 0, buf.length, from);
      return bytesRead === buf.length ? buf.toString('base64') : null;
    };
    let entry = grokBookendCache.get(filePath);
    // A cache pruned above this read's floor cannot answer for it: rescan from byte 0.
    if (!entry || entry.identity !== identity || entry.scannedTo > end || floorMs < entry.prunedBelow
        || await guardOf(entry.scannedTo) !== entry.guard) {
      entry = { identity, scannedTo: 0, guard: '', records: [], prunedBelow: 0 };
    }
    grokBookendCache.delete(filePath);
    let pos = entry.scannedTo, carry = Buffer.alloc(0);
    while (pos < end) {
      const chunk = Buffer.alloc(Math.min(4 * 1024 * 1024, end - pos));
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, pos);
      if (!bytesRead) throw grokBookendError('SOURCE_TRUNCATED');
      pos += bytesRead;
      const buf = carry.length ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
      const cut = pos >= end ? buf.length : buf.lastIndexOf(10) + 1;
      const region = buf.subarray(0, cut);
      carry = Buffer.from(buf.subarray(cut));
      const lines = new Map();
      for (const needle of GROK_BOOKEND_NEEDLES) {
        for (let i = region.indexOf(needle); i >= 0;) {
          const s = i > 0 ? region.lastIndexOf(10, i - 1) + 1 : 0;
          let e = region.indexOf(10, i);
          if (e < 0) e = region.length;
          lines.set(s, e);
          i = region.indexOf(needle, e);
        }
      }
      for (const [s, e] of [...lines].sort((a, b) => a[0] - b[0])) {
        let obj;
        try { obj = JSON.parse(region.subarray(s, e).toString('utf8').trim()); } catch { continue; }
        const record = projectGrokBookendRecord(obj);
        if (!record) continue;
        const ms = grokUpdatesRecordMs(obj);
        // A pruned cache answers only at or after prunedBelow: a record before it is not kept, so the cache
        // never re-filters itself on every later push while it sits at the cap (review delta NEW-7).
        if (entry.prunedBelow && ms && ms < entry.prunedBelow) continue;
        entry.records.push({ ms, text: JSON.stringify(record) });
        if (entry.records.length > GROK_BOOKEND_CACHE_MAX_RECORDS) {
          // As the remote route caps only records at or after the floor (review delta N-1): drop the ones
          // before this read's floor, remember that floor, and refuse only when that is still over the cap.
          // Already pruned at this floor (floorMs is never below prunedBelow here), every kept record counts.
          if (entry.prunedBelow > 0 && entry.prunedBelow >= floorMs) throw grokBookendError('SOURCE_CAP');
          entry.records = entry.records.filter(r => !r.ms || r.ms >= floorMs);
          entry.prunedBelow = floorMs;
          if (entry.records.length > GROK_BOOKEND_CACHE_MAX_RECORDS) throw grokBookendError('SOURCE_CAP');
        }
      }
    }
    entry.scannedTo = end;
    entry.guard = await guardOf(end);
    grokBookendCache.set(filePath, entry);
    while (grokBookendCache.size > GROK_BOOKEND_CACHE_MAX_FILES) grokBookendCache.delete(grokBookendCache.keys().next().value);
    let total = 0;
    const out = [];
    for (const record of entry.records) {
      if (record.ms && record.ms < floorMs) continue;
      total += Buffer.byteLength(record.text) + 1;
      if (total > GROK_BOOKEND_TEXT_MAX_BYTES) throw grokBookendError('SOURCE_CAP');
      out.push(record.text);
    }
    return out.length ? out.join('\n') + '\n' : '';
  } finally {
    await fh.close();
  }
}

/**
 * Last write activity (ms) in a sub-agent child's OWN session files — a working child writes its
 * own events.jsonl/updates.jsonl (a full sibling session dir; child_session_id is the id the
 * outstanding tally stores), so file mtime is a cheap liveness signal that keeps the 30-min
 * sub-agent hold from releasing while a child is actively working. 0 when nothing is readable
 * (child dir not created yet, replay temp dirs, sleeping child) — the caller then falls back to
 * the parent-file clock.
 */
function grokChildActivityMs(childSessionId, homeDir) {
  try {
    const dir = resolveGrokSessionDirById(childSessionId, homeDir);
    if (!dir) return 0;
    let latest = 0;
    for (const name of ['events.jsonl', 'updates.jsonl']) {
      try {
        const stat = fs.statSync(path.join(dir, name));
        if (stat.mtimeMs > latest) latest = stat.mtimeMs;
      } catch { /* file may not exist yet */ }
    }
    return latest;
  } catch {
    return 0;
  }
}

/**
 * @returns {''|'done'|'cancelled'|'permission'|'question'|'unknown'} the reason the watch should clear
 *   (falsy = keep waiting; 'unknown' = a source loss watch_tracker serves as Unknown: the hold-v2
 *   producer-gone sub-agent release, or a state the source cannot tell), scanning events.jsonl records at/after linked_at. Mirrors
 *   coworkTurnCompletedSince: the LAST state wins, so answered gates and a follow-up
 *   turn_started re-arm the scan back to "working".
 *
 * A 'done' is additionally HELD (returns '') while updates.jsonl shows outstanding background/
 * sub-agent work (see grokOutstandingWorkFromText above) — events.jsonl alone false-clears there.
 * Bounded by the stale release, and the eventual completion auto-wakes a real new turn whose own
 * turn_ended re-drives this scan, so a held watch always resolves.
 */
/** Fold a session's events.jsonl text (linkedAt-scoped) into the standard state shape. */
function foldGrokEventsText(text, linkedAtMs) {
  const st = { reason: '', generating: false, startMs: 0, lastMs: 0 };
  for (const obj of parseJsonlLines(text)) {
    const ts = eventTimeMs(obj);
    if (linkedAtMs && ts && ts < linkedAtMs) continue;
    if (linkedAtMs && !ts) continue;
    if (ts) st.lastMs = ts;
    foldGrokEvent(st, obj, ts);
  }
  return st;
}

/**
 * A sub-agent child's session dir. Children live in the SAME workspace group as the parent (child
 * cwd = parent cwd; probe-verified), so the sibling path is the fast path — and the ONLY path in
 * replay (skipPathValidation lays child dirs as siblings of the temp parent dir; pseudonymized
 * ids must never be resolved against the real sessions root). Production falls back to the
 * full-tree scan for safety.
 */
function grokChildSessionDir(parentResolvedDir, childSessionId, options = {}) {
  const sid = String(childSessionId || '');
  if (!sid || sid.includes('/') || sid.includes('..')) return '';
  const sibling = path.join(path.dirname(parentResolvedDir), sid);
  if (fs.existsSync(sibling)) return sibling;
  if (options.skipPathValidation) return '';
  return resolveGrokSessionDirById(sid, options.homeDir) || '';
}

// The watched session's latest turn when it ended completed after a Done (finishedAtMs), as { started_at_ms,
// ended_at_ms, previous_end_ms }; null otherwise. It may have begun before that Done: a Done served while a turn the store
// had not written yet was running (c5 sub-agent-parent-early-done: Done at +140.66 s, the wake turn ran 139.09-141.28 s
// and was first written at its end). The turn before it must have ended by the Done (the Done was about that turn or an
// earlier one), so a Done instant that is not on the session's own clock never re-arms.
function grokEndedTurnAfter(records, finishedAtMs, nowMs) {
  const start = records.findLastIndex(record => record.type === 'turn_started');
  if (start < 0) return null;
  const startedMs = eventTimeMs(records[start]);
  const end = records.slice(start).find(record => record.type === 'turn_ended');
  if (!end || end.outcome === 'cancelled' || end.outcome === 'interrupted') return null;
  const endedMs = eventTimeMs(end);
  if (!(endedMs > finishedAtMs) || !(startedMs > 0) || startedMs > nowMs || endedMs > nowMs) return null;
  const previousEndMs = eventTimeMs(records.slice(0, start).findLast(record => record.type === 'turn_ended'));
  return previousEndMs > 0 && previousEndMs <= finishedAtMs && startedMs >= previousEndMs
    ? { started_at_ms: startedMs, ended_at_ms: endedMs, previous_end_ms: previousEndMs } : null;
}

// The watched session's own answer to the gate a pause stands on, when its turn then ENDED between two polls
// (Grok 2.0.9 batch D d1: the curl gate was answered at +35.1 s and the turn ended at +36.1 s, inside one 2 s
// poll). The parent's fold reads that ended turn as not generating, and background work held its Done, so the
// pause stood for the whole stop hold: Blocked about 18 s although nobody was waiting. Positive evidence only: the
// latest turn ended completed after the pause, a gate of the pause's kind that was open at the pause was answered
// after it, and no gate of the turn is still open. The answer instant is the latest answer after the pause (a later
// gate of the same turn that the board held inside the same Blocked period, d1's gate 4). Rows pair by call ID
// where both carry one (the unified store's rows), else by tool name with a repeated name refused (native rows).
function grokOwnGateResolution(records, sessionId, pause, nowMs) {
  const none = { resolvedAtMs: 0 };
  if (!records.every(record => !Object.hasOwn(record, 'session_id') || record.session_id === sessionId)) return none;
  const turnIndex = records.findLastIndex(record => record.type === 'turn_started');
  if (turnIndex < 0) return none;
  const turn = records.slice(turnIndex);
  const end = turn.find(record => record.type === 'turn_ended');
  const endMs = eventTimeMs(end);
  if (!end || end.outcome === 'cancelled' || end.outcome === 'interrupted' || !(endMs > pause.pausedAtMs) || endMs > nowMs) return none;
  const pending = new Map();
  let answeredOpen = false, resolvedAtMs = 0;
  for (const record of turn) {
    const question = isQuestionTool(record);
    const kind = question ? 'question' : 'permission';
    const opens = question ? record.type === 'tool_started' : record.type === 'permission_requested';
    const closes = question ? record.type === 'tool_completed' : record.type === 'permission_resolved';
    if (!opens && !closes) continue;
    const ms = eventTimeMs(record);
    if (!ms || ms > nowMs || typeof record.tool_name !== 'string' || !record.tool_name.trim()) return none;
    const key = `${kind}:${typeof record.tool_call_id === 'string' && record.tool_call_id ? record.tool_call_id : record.tool_name.trim()}`;
    if (opens) {
      if (pending.has(key)) return none;
      pending.set(key, ms);
      continue;
    }
    const opened = pending.get(key);
    if (!opened) continue;
    pending.delete(key);
    if (kind !== pause.gateKind || !(ms > pause.pausedAtMs)) continue;
    if (opened <= pause.pausedAtMs) answeredOpen = true;
    resolvedAtMs = Math.max(resolvedAtMs, ms);
  }
  return pending.size === 0 && answeredOpen ? { resolvedAtMs } : none;
}

// Positive resolution of the gate that was already open when the parent paused. Activity or
// an empty completion scan is insufficient; every current child's remaining gates still hold.
function grokChildGateResolution(records, summary, sessionId, spawnedAtMs, pause, nowMs) {
  const unknown = { blocked: true, resolvedAtMs: 0 };
  if (!grokSessionIdentityMatches(records, summary, sessionId)) return unknown;
  const turnIndex = records.findLastIndex(record => record.type === 'turn_started');
  const turnMs = eventTimeMs(records[turnIndex]);
  if (turnIndex < 0 || !(turnMs >= spawnedAtMs) || turnMs > nowMs) return unknown;
  const pending = new Map();
  let resolvedAtMs = 0;
  for (const record of records.slice(turnIndex)) {
    const question = isQuestionTool(record);
    const kind = question ? 'question' : 'permission';
    const opens = question ? record.type === 'tool_started' : record.type === 'permission_requested';
    const closes = question ? record.type === 'tool_completed' : record.type === 'permission_resolved';
    if (!opens && !closes) continue;
    const ms = eventTimeMs(record);
    if (!ms || ms < turnMs || ms > nowMs || typeof record.tool_name !== 'string' || !record.tool_name.trim()) return unknown;
    const key = `${kind}:${record.tool_name.trim()}`;
    if (opens) {
      // Native permission rows lack a call ID. Repeated same-tool requests cannot be paired
      // unambiguously with one answer, so they must not supply a resume proof.
      if (pending.has(key)) return unknown;
      pending.set(key, ms);
    }
    else {
      const opened = pending.get(key);
      if (opened && ms < opened) return unknown;
      if (opened && opened <= pause.pausedAtMs && ms > pause.pausedAtMs && ms >= opened && kind === pause.gateKind) {
        resolvedAtMs = Math.max(resolvedAtMs, ms);
      }
      pending.delete(key);
    }
  }
  return { blocked: pending.size > 0, resolvedAtMs };
}

// A grok watch's first link (hold-v2 work floor). A completed-watch re-arm moves linked_at to the wake
// turn's start (lib/watch_tracker.js anchorWatchAtTurnStart), which put every background command an
// earlier turn launched out of scope: a wake turn that ended with such a command still running was served
// Done at its turn end instead of after the stop hold ("repeated hand-backs follow the same rule each
// time"). The re-arm keeps the link's own instant once, in grok_first_linked_at (keepGrokWatchFirstLink),
// and the completion read floors tasks and schedules there. Sub-agents keep the current-turn floor. A new
// link (the watch-link endpoint) builds a fresh watch, which carries none.
const isCanonicalIso = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(Date.parse(value)).toISOString() === value;

/** Called by a re-arm before it advances linked_at: keep a grok watch's own link instant (once). */
function keepGrokWatchFirstLink(wt) {
  if (!wt || typeof wt !== 'object' || wt.kind !== 'ide_agent' || wt.provider !== 'grok'
    || Object.hasOwn(wt, 'grok_first_linked_at') || !isCanonicalIso(wt.linked_at)) return false;
  wt.grok_first_linked_at = wt.linked_at;
  return true;
}

/** The floor for a grok watch's outstanding tasks and schedules: its first link (never after linked_at), else linked_at. */
function grokWatchWorkSince(wt) {
  const first = wt && wt.grok_first_linked_at;
  return isCanonicalIso(first) && isCanonicalIso(wt.linked_at) && Date.parse(first) <= Date.parse(wt.linked_at)
    ? first : (wt && wt.linked_at) || '';
}

async function grokTurnCompletedSince(sessionDir, linkedAtIso, options = {}) {
  // A unified-store session (decided by its path shape) is read through its own source (lib/grok_unified_io.js),
  // which serves records in this file's vocabulary; everything below folds them unchanged.
  const unifiedIo = grokUnifiedIoFor(sessionDir, options);
  if (unifiedIo) options = { ...options, io: unifiedIo };
  // An injected source supplies every I/O operation explicitly. Partial injection must never
  // fall back to local files, including child lookup and liveness checks.
  const io = options.io || null;
  if (io && ['resolveSessionDir', 'readSummary', 'readTailText', 'readUpdatesBookends', 'childSessionDir', 'childActivityMs']
    .some(key => typeof io[key] !== 'function')) throw new Error('Incomplete Grok source I/O');
  const caps = grokSourceCapabilities(io);
  const sourceTail = io ? io.readTailText : readTailText;
  const sourceSummary = io ? io.readSummary : readGrokSummary;
  const resolved = io ? await io.resolveSessionDir(sessionDir) : options.skipPathValidation
    ? path.resolve(String(sessionDir || ''))
    : assertAllowedGrokSessionDir(sessionDir, options.homeDir);
  const summary = await sourceSummary(resolved);
  const text = await sourceTail(grokEventsPath(resolved), options.maxBytes || DEFAULT_TAIL_BYTES);
  // A source that sees the session but cannot tell its current state says so (io.sourceUnknown; the unified store:
  // the latest turn of the watched session, or of a sub-agent still in flight, decodes as 'unknown').
  const sourceUnknown = io && typeof io.sourceUnknown === 'function' ? io.sourceUnknown() : null;
  const linkedAtMs = Date.parse(linkedAtIso || '') || 0;
  const st = foldGrokEventsText(text, linkedAtMs);
  // A verified injected-source parent cancellation remains authoritative when an abandoned child's
  // files are unavailable (unless the source says otherwise). Local read/error behavior is unchanged.
  if (io && caps.cancelFinal && st.reason === 'cancelled') return st.reason;
  const records = parseJsonlLines(text);
  const sessionId = path.basename(resolved);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const turnMs = eventTimeMs(records.findLast(record => record.type === 'turn_started'));
  const current = foldGrokEventsText(text, 0);
  const childFloor = linkedAtMs > 0 && linkedAtMs <= nowMs && turnMs > 0 && turnMs <= nowMs
    && current.reason !== 'cancelled' && grokSessionIdentityMatches(records, summary, sessionId)
    ? turnMs : 0;
  const resume = options.resumeEvidence || null;
  if (resume) {
    resume.resolvedAtMs = 0;
    resume.blocked = text.split('\n').filter(line => line.trim()).length !== records.length;
  }
  // updates.jsonl may legitimately not exist yet (grok flushes it at the first turn boundary);
  // absent file = no outstanding-work/child evidence, exactly like pre-hold behavior.
  // A tail that starts mid-file is preceded by the file's earlier bookend records from the oldest floor
  // the fold applies (the link for tasks and schedules, the current turn for children), so work launched
  // before the window still holds (review grok BLOCKER 1); a scan that cannot answer throws (unknown).
  // hold-v2 only: tasks and schedules floor at the watch's first link (options.workSinceIso, grokWatchWorkSince),
  // so work an earlier turn of the same watch launched still holds a wake turn's Done for the stop hold. The
  // older policies keep the link floor their recordings were graded under.
  const firstLinkMs = Date.parse(options.workSinceIso || '') || 0;
  const workSinceMs = options.backgroundPolicy === GROK_HOLD_V2_POLICY && linkedAtMs > 0 && firstLinkMs > 0
    && firstLinkMs < linkedAtMs ? firstLinkMs : linkedAtMs;
  const bookendFloor = linkedAtMs > 0 ? (childFloor > 0 ? Math.min(childFloor, workSinceMs) : workSinceMs) : 0;
  // A bookend scan that cannot answer (cap, unfinished or failed scan) makes outstanding work unknown: no
  // child is read, the parent's own gate or cancel still stands, the producer-gone release of an open turn
  // (which needs only no holder and no new records) still applies, and anything else is unknown (review
  // delta L-I). It is never Done.
  let updatesText = '', bookendText = '', bookendError = null;
  const readBookends = async read => { try { return await read(); } catch (err) { if (err.code === 'ENOENT') throw err; bookendError = err; return ''; } };
  try {
    if (io) {
      updatesText = await sourceTail(grokUpdatesPath(resolved), options.maxBytes || DEFAULT_UPDATES_TAIL_BYTES);
      bookendText = await readBookends(() => io.readUpdatesBookends(grokUpdatesPath(resolved), bookendFloor));
    } else {
      const window = await readTailWindow(grokUpdatesPath(resolved), options.maxBytes || DEFAULT_UPDATES_TAIL_BYTES);
      updatesText = window.text;
      if (window.start > 0) bookendText = await readBookends(() => readGrokOutstandingBookends(grokUpdatesPath(resolved), window.start, bookendFloor));
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    if (resume) resume.blocked = true;
  }
  if (bookendError && resume) resume.blocked = true;
  const subagentHistory = resume ? new Map() : null;
  const work = bookendError ? { outstanding: [], started: 0, finished: 0, lastRecordMs: 0 } : updatesText || bookendText
    ? grokOutstandingWorkFromText(bookendText + updatesText, { sinceMs: linkedAtMs, workSinceMs, subagentSinceMs: childFloor, sessionId, nowMs, subagentHistory })
    : { outstanding: [], started: 0, finished: 0, lastRecordMs: 0 };
  if (resume && updatesText.split('\n').filter(line => line.trim()).length !== parseJsonlLines(updatesText).length) {
    resume.blocked = true;
  }

  // A delegated child's gates live in the CHILD's own events.jsonl (probe-verified: the parent
  // file carries only the parent's own gates — a held child gate leaves the parent silent). The
  // user watches the PARENT task, so a pending child gate must surface as the parent's
  // needs_input — including MID-TURN, while the parent's own fold still says generating (the
  // parent turn blocks on the child). Only outstanding (spawned-without-finished) children are
  // read: a finished child's gates are resolved by definition.
  let childGateReason = '';
  const childReads = work.outstanding.slice();
  if (resume && childFloor) {
    for (const entry of subagentHistory.values()) {
      if (entry.finishedMs > resume.pausedAtMs && !childReads.some(open => open.id === entry.id)) {
        childReads.push({ ...entry, resumeOnly: true });
      }
    }
  }
  for (const entry of childReads) {
    if (entry.work !== 'subagent') continue;
    if (resume && !childFloor) resume.blocked = true;
    const childDir = io ? await io.childSessionDir(resolved, entry.id) : grokChildSessionDir(resolved, entry.id, options);
    if (!childDir) { if (resume) resume.blocked = true; continue; }
    let childText = '';
    try {
      childText = await sourceTail(grokEventsPath(childDir), options.maxBytes || DEFAULT_TAIL_BYTES);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (!childText) { if (resume) resume.blocked = true; continue; }
    const childRecords = parseJsonlLines(childText);
    const childSummary = childFloor ? await sourceSummary(childDir) : null;
    if (resume && childFloor) {
      const proof = grokChildGateResolution(childRecords, childSummary, entry.id, entry.startedMs, resume, nowMs);
      resume.blocked ||= proof.blocked || childText.split('\n').filter(line => line.trim()).length !== childRecords.length;
      resume.resolvedAtMs = Math.max(resume.resolvedAtMs, proof.resolvedAtMs);
    }
    // A finished child's exact resolution can release input after a missed poll, but its old
    // gate must never be reintroduced into the completion scan or outstanding-work hold.
    if (entry.resumeOnly) continue;
    const cst = foldGrokEventsText(childText, linkedAtMs);
    // A child admitted by the current native turn needs current, exact child evidence too. Never
    // borrow a prior child turn's gate merely because its parent was rearmed later.
    const childReason = childFloor
      ? grokCurrentGateFromRecords(childRecords, childSummary, entry.id, { ...options, sinceMs: entry.startedMs })
      : cst.reason;
    if (childReason === 'permission' || childReason === 'question') {
      childGateReason = childReason;
      break;
    }
  }
  // Verify that an awaited child read did not cross a parent turn/cancel boundary before using
  // pre-link evidence. A changed source is retried by the next poll, without clearing this watch.
  if (childFloor && await sourceTail(grokEventsPath(resolved), options.maxBytes || DEFAULT_TAIL_BYTES) !== text) {
    if (resume) resume.blocked = true;
    return '';
  }
  // A watch can join an already-held native gate. This is gate-only: completion and generation
  // continue to use linked_at. Read again after other I/O so a resolved gate is not imported.
  let joiningGate = '';
  if (!st.reason && !st.generating && linkedAtMs > 0 && linkedAtMs <= nowMs) {
    const currentText = await sourceTail(grokEventsPath(resolved), options.maxBytes || DEFAULT_TAIL_BYTES);
    joiningGate = grokCurrentGateFromRecords(parseJsonlLines(currentText), summary, sessionId, options);
  }
  // Priority: the parent's own pending gate wins (deterministic), then a child's.
  if (st.reason === 'permission' || st.reason === 'question') return st.reason;
  if (joiningGate) return joiningGate;
  if (childGateReason && st.reason !== 'cancelled') return childGateReason;
  // Seen but unreadable (docs/MAINTENANCE.md hold policy): a state the source cannot tell is 'unknown', which
  // watch_tracker serves as Unknown until a read that can tell; never Working, Done or Cancelled (no producer-gone
  // release either). A pending gate the read can attribute (above) still wins: someone is waiting on the user.
  if (sourceUnknown) {
    if (options.releaseDetail && typeof options.releaseDetail === 'object') {
      options.releaseDetail.last_record_ms = Math.max(current.lastMs || 0, work.lastRecordMs || 0);
      options.releaseDetail.source_unknown = sourceUnknown;
    }
    return 'unknown';
  }

  // Producer-gone release (lib/grok_producer_liveness.js, Kaj decision 2026-10-18): grok writes no
  // end record when its process dies mid-turn. The caller injects options.producerLiveness; an
  // open turn (the session's last turn_started has no turn_ended and no pending gate) whose events
  // file no process has held across the guarded window, with no new records, clears CANCELLED and
  // reports itself on options.releaseDetail so the watch can re-arm on any later record. An injected
  // source takes this path only when it states the capability and names its own holder and record
  // files (io.producerFiles; the unified store's lease, writer lock and store files); it never falls
  // back to local legacy files. Replays without recorded checks never take this path.
  const liveness = caps.producerLiveness && options.producerLiveness && typeof options.producerLiveness.evaluate === 'function'
    ? options.producerLiveness : null;
  const producerGone = async (kind, { holderFiles, recordFiles, producerPids = null, recordMtime = false }) => {
    // scope: the turn this release would end (its turn_started) — the positive control must come
    // from a holder seen during that same turn (lib/grok_producer_liveness.js).
    const verdict = await liveness.evaluate({ key: `${options.producerLivenessKey || ''}\0${resolved}`, taskId: options.producerLivenessTaskId || '',
      sessionId, kind, scope: `turn:${turnMs}`, holderFiles, recordFiles, nowMs,
      ...(producerPids ? { producerPids, recordMtime } : {}) });
    if (!verdict || verdict.gone !== true) return false;
    if (options.releaseDetail && typeof options.releaseDetail === 'object') {
      options.releaseDetail.producer_gone = { kind, checks: verdict.checks, first_check_ms: verdict.first_ms, last_check_ms: verdict.last_ms,
        last_record_at: current.lastMs > 0 ? new Date(current.lastMs).toISOString() : '' };
    }
    return true;
  };
  if (liveness && st.reason === '' && current.generating === true && turnMs > 0) {
    const files = io ? await io.producerFiles(resolved, 'turn', [])
      : { holderFiles: [grokEventsPath(resolved)], recordFiles: [grokEventsPath(resolved), grokUpdatesPath(resolved)] };
    if (files && await producerGone('turn', files)) return 'cancelled';
  }
  if (bookendError && st.reason !== 'cancelled') throw bookendError;
  // The newest record this read saw (events or updates): a hold-v2 source-loss Unknown lifts once the
  // session writes past it (lib/watch_tracker.js grok branch).
  if (options.releaseDetail && typeof options.releaseDetail === 'object') {
    options.releaseDetail.last_record_ms = Math.max(current.lastMs || 0, work.lastRecordMs || 0);
  }

  if (st.reason === 'done') {
    if (updatesText || bookendText) {
      if (work.outstanding.length) {
        const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
        const taskBound = Number.isFinite(Number(options.taskStaleReleaseMs))
          ? Number(options.taskStaleReleaseMs) : GROK_TASK_STALE_RELEASE_MS;
        const subagentBound = Number.isFinite(Number(options.subagentStaleReleaseMs))
          ? Number(options.subagentStaleReleaseMs) : GROK_SUBAGENT_STALE_RELEASE_MS;
        let anyHeld = false;
        let anySubagentStale = false;
        // Producer-gone extension: which outstanding entries hold this done, and whether any of them
        // is something other than a silent-but-within-bound sub-agent.
        const heldSubagents = [];
        let heldOther = false;
        // GROK_BACKGROUND_POLICY (independent-shells-v1): where the background-command census is
        // served beside Done (local watches, lib/grok_background_tasks.js), an open background
        // command the census admits (launched under this session's own id) no longer holds the
        // parent's Done; one it would not serve keeps holding. Sub-agents and near schedules hold.
        // A monitor is not an independent shell: each line it prints wakes the agent for another
        // turn (grok 1.0.62 p1), so it keeps the bounded task hold until its own task_completed —
        // the policy Claude's independent-shells-v1 applies to a same-root Monitor launch.
        const independentShells = options.backgroundPolicy === GROK_BACKGROUND_POLICY;
        // GROK_HOLD_V2_POLICY: a background command (shell or monitor, census-admitted or not) and a
        // near one-shot schedule hold only GROK_STOP_HOLD_MS from this turn's turn_ended; a sub-agent
        // holds until its own subagent_finished with no silence bound (no child-activity read needed).
        const holdV2 = options.backgroundPolicy === GROK_HOLD_V2_POLICY;
        const stopMs = st.endMs || st.lastMs || 0;
        const withinStopHold = stopMs > 0 && nowMs - stopMs < GROK_STOP_HOLD_MS;
        const spentSchedule = caps.schedules && holdV2 && withinStopHold && childFloor && current.reason === 'done'
          && firstLinkMs > 0 && firstLinkMs < linkedAtMs
          && work.outstanding.some(entry => entry.work === 'schedule')
          ? grokSpentSchedule(records, bookendText + updatesText, {
            sessionId, firstLinkMs, turnMs, stopMs, nowMs,
            deadlineShift: options.schedulerDeadlineShiftMs || 0,
            clockOffset: options.updateClockOffsetMs || 0,
          }) : null;
        const wake = options.completedMonitorWake;
        if (wake && holdV2 && withinStopHold && wake.sessionId === sessionId && wake.startedMs === turnMs
          && current.reason === 'done' && stopMs > turnMs && stopMs <= nowMs
          && records.findLast(record => record.type === 'turn_ended')?.outcome === 'completed'
          && grokSessionIdentityMatches(records, summary, sessionId)) {
          const updateStartMs = turnMs + wake.updateClockOffsetMs;
          const prompts = parseJsonlLines(updatesText).map(grokMonitorWakePrompt)
            .filter(prompt => prompt?.sessionId === sessionId && prompt.startedMs === updateStartMs);
          if (prompts.length === 1 && prompts[0].taskIds.every(id => work.outstanding.some(entry =>
            entry.id === id && entry.monitor && entry.censusAdmitted && entry.startedMs > 0 && entry.startedMs <= updateStartMs))) {
            wake.holdUntilMs = stopMs + GROK_STOP_HOLD_MS;
          }
        }
        for (const entry of work.outstanding) {
          if (holdV2) {
            if (entry.work === 'subagent') { anyHeld = true; heldSubagents.push(entry); continue; }
            if (entry.work === 'schedule' && spentSchedule?.scheduleId === entry.id
              && spentSchedule.scheduleCreatedMs === entry.startedMs && spentSchedule.fireAtMs === entry.fireAtMs) continue;
            const near = entry.work !== 'schedule' || (entry.fireAtMs > 0 && (entry.fireAtMs - entry.startedMs) <= GROK_SCHEDULE_NEAR_MS);
            if (near && withinStopHold) { anyHeld = true; heldOther = true; }
            continue;
          }
          if (entry.work === 'task' && independentShells && entry.censusAdmitted === true && entry.monitor !== true) continue;
          if (entry.work === 'schedule') {
            // A near-future one-shot wake holds to fire_at + grace; the wake turn then re-arms the
            // watch via the active-generation classifier. A far-future / long-recurring schedule
            // does NOT hold (the agent is idle until then). NEVER stale-cancels — a schedule that
            // outlives its window is idle-until-fire, not abandonment.
            const near = entry.fireAtMs > 0 && (entry.fireAtMs - entry.startedMs) <= GROK_SCHEDULE_NEAR_MS;
            if (near && nowMs <= entry.fireAtMs + GROK_SCHEDULE_FIRE_GRACE_MS) { anyHeld = true; heldOther = true; }
            continue;
          }
          let lastActivityMs = work.lastRecordMs;
          let bound = taskBound;
          if (entry.work === 'subagent') {
            bound = subagentBound;
            // Child-thread liveness: the child's own session files reset the silence clock (skip
            // in replay — skipPathValidation runs against a temp dir where no child tree exists,
            // and the pseudonymized ids must never be resolved against the REAL sessions root).
            if (io || !options.skipPathValidation) {
              const childMs = io ? await io.childActivityMs(entry.id) : grokChildActivityMs(entry.id, options.homeDir);
              if (childMs > lastActivityMs) lastActivityMs = childMs;
            }
          }
          if (lastActivityMs > 0 && (nowMs - lastActivityMs) <= bound) {
            anyHeld = true;
            if (entry.work === 'subagent') heldSubagents.push(entry); else heldOther = true;
          }
          else if (entry.work === 'subagent') anySubagentStale = true;
        }
        // Producer-gone extension (probe 2026-10-18: a spawn_subagent child runs inside the parent
        // grok process, whose pid holds the child's own events.jsonl): a done held ONLY by sub-agents
        // releases CANCELLED promptly once neither the parent's nor any held child's events.jsonl has
        // a holder under the same guarded window, instead of waiting out the 30-min silence bound.
        // Alive-but-silent (a holder present, or an unknown check) keeps the 30-min bound unchanged.
        if (anyHeld && liveness && !heldOther && heldSubagents.length) {
          let files = null;
          if (io) {
            // The source's own holder/record files for the parent and every held child; a source error makes
            // the hold's files unknown (no release).
            try { files = await io.producerFiles(resolved, 'subagent-hold', heldSubagents.map(entry => entry.id)); } catch { files = null; }
          } else {
            const holderFiles = [grokEventsPath(resolved)];
            const recordFiles = [grokEventsPath(resolved), grokUpdatesPath(resolved)];
            for (const entry of heldSubagents) {
              const childDir = grokChildSessionDir(resolved, entry.id, options);
              if (!childDir) continue; // the parent's own file still names the in-process producer
              holderFiles.push(grokEventsPath(childDir));
              recordFiles.push(grokEventsPath(childDir), grokUpdatesPath(childDir));
            }
            files = { holderFiles, recordFiles };
          }
          // hold-v2 (P1): the producer's loss is a source loss, not proof the child was cancelled:
          // 'unknown' (watch_tracker serves Unknown until the session writes again).
          if (files && await producerGone('subagent-hold', files)) return holdV2 ? 'unknown' : 'cancelled';
        }
        if (anyHeld) return '';
        // Stale release, per-kind semantics (2026-07-17, user-decided): total 30-min silence on a
        // sub-agent means killed/wedged/abandoned (no direct killed signal exists — probe-proven)
        // → CANCELLED; a task past its bound is the deliberately-eternal server whose stop was
        // the true done → DONE (late). If BOTH are stale, the sub-agent abandonment dominates.
        // BOTH releases are recoverable by a late finisher's wake turn. grok is hookless, so its
        // ONLY re-arm is watch_tracker's file-poll completed-watch pass, which now handles the
        // cancelled shape too (owner decision D20, 2026-09-04 — docs/Rules/grading-decisions.md D20
        // and docs/DesignDecisions.md, superseding the CancelledState campaign's Night-2
        // disposition that left a cancelled release with no auto re-arm at all). The re-arm is
        // guarded rather than free: markCancelledWatchClear stamps `clear_cancelled_at` when the
        // cancel clears, and the binding re-arms only on a `turn_started` STRICTLY AFTER that
        // stamp. A stale-release cancel leaves the SEED's own turn_started standing, which is
        // before the stamp and so never re-arms — the false-rearm scar stays closed while a genuine
        // late finisher's wake turn (a new turn_started) recovers the watch. Pinned by
        // tests/watch_tracker.test.js ("re-arms a cancelled grok binding on a fresh turn start"
        // and its seed-start / no-stamp negatives).
        if (anySubagentStale) return 'cancelled';
      }
    }
  }
  return st.reason;
}

/** Active-generation classification of a session's events.jsonl text (resume + picker + re-arm). */
function classifyGrokActiveGenerationFromText(raw, options = {}) {
  const st = {
    reason: '',
    generating: false,
    startMs: 0,
    lastMs: Number.isFinite(options.mtimeMs) ? options.mtimeMs : 0,
  };
  // The newest turn_started on its own clock, reported even once that turn has ended, so a re-arm can see a
  // whole short turn that started and ended between two reads (review delta NEW-5).
  let lastTurnStartMs = 0;
  for (const obj of parseJsonlLines(raw)) {
    const ts = eventTimeMs(obj);
    if (ts) st.lastMs = ts;
    if (obj.type === 'turn_started' && ts) lastTurnStartMs = ts;
    foldGrokEvent(st, obj, ts);
  }
  let inactiveReason = '';
  if (!st.generating) {
    if (st.reason === 'permission' || st.reason === 'question') inactiveReason = 'awaiting_user_input';
    else if (st.reason === 'cancelled') inactiveReason = 'cancelled';
    else if (st.reason === 'done') inactiveReason = 'completion_signal';
    else inactiveReason = 'no_start_signal';
  }
  return {
    ...applyActiveGenerationStaleCutoff(
      {
        generating: st.generating,
        start_signal_at: toIso(st.startMs),
        last_activity_at: toIso(st.lastMs),
        inactive_reason: inactiveReason,
      },
      options
    ),
    last_turn_started_at: toIso(lastTurnStartMs),
  };
}

// A native scheduler fire is a detached child, with no parent turn_started until handback.
// Its only scheduler identity is the native loop label. Join exactly one active, due schedule in
// the same parent journal, then require the still-open child in that parent's workspace group.
function grokScheduledChildHandoff(obj) {
  const params = obj?.params;
  const update = params?.update;
  const at = params?._meta?.agentTimestampMs;
  if (obj?.method !== '_x.ai/session/update' || !update || !Number.isSafeInteger(at) || at <= 0) return null;
  if (update.sessionUpdate === 'subagent_finished' && update.status === 'completed' && update.will_wake === true
    && update.child_session_id === update.subagent_id && typeof update.child_session_id === 'string'
    && /^[a-z0-9_-]{1,128}$/i.test(update.child_session_id)) {
    return { childId: update.child_session_id, at, finished: true };
  }
  const prompt = update.sessionUpdate === 'turn_completed' && update.stop_reason === 'end_turn'
    && typeof update.prompt_id === 'string' && /^subagent-completed-([A-Za-z0-9_-]{1,128})$/.exec(update.prompt_id);
  return prompt ? { childId: prompt[1], at, finished: false } : null;
}

function grokSpentSchedule(events, updatesText, { sessionId, firstLinkMs, turnMs, stopMs, nowMs, deadlineShift, clockOffset }) {
  const end = events.findLastIndex(event => event.type === 'turn_ended');
  const start = events.findLastIndex(event => event.type === 'turn_started');
  if (start < 0 || end <= start || events[start].session_id !== sessionId
    || events[end].outcome !== 'completed' || eventTimeMs(events[end]) !== stopMs
    || stopMs <= turnMs || stopMs > nowMs) return null;
  const previous = events.findLast((event, index) => index < start && event.type === 'turn_ended');
  const previousEndMs = eventTimeMs(previous);
  if (previous?.outcome !== 'completed' || previousEndMs <= 0 || previousEndMs >= turnMs
    || firstLinkMs + deadlineShift > previousEndMs + clockOffset) return null;

  const updates = parseJsonlLines(updatesText);
  const sourceStart = turnMs + clockOffset;
  const sourceStop = stopMs + clockOffset;
  const sourceNow = nowMs + clockOffset;
  const spawns = grokScheduledWakeSpawns(updates, {
    sessionId, firstLinkMs: firstLinkMs + deadlineShift, afterMs: previousEndMs + clockOffset,
    nowMs: sourceNow, deadlineShift, clockOffset,
  });
  if (!spawns.size) return null;

  // A due timestamp alone never consumes a schedule. The detached child must hand back to this
  // native parent turn, whose own final ACP receipt names that exact child.
  const terminal = updates.findLast(row => row?.method === '_x.ai/session/update' && row.params?.sessionId === sessionId
    && row.params?.update?.sessionUpdate === 'turn_completed' && row.params._meta?.agentTimestampMs <= sourceNow);
  const receipt = grokScheduledChildHandoff(terminal);
  if (!receipt || receipt.at < sourceStop - GROK_TURN_START_CLOCK_TOLERANCE_MS || receipt.at <= sourceStart) return null;
  const child = spawns.get(receipt.childId);
  return child?.handedBack && child.startedMs < sourceStart
    && Math.abs(child.finishedMs - sourceStart) <= GROK_TURN_START_CLOCK_TOLERANCE_MS
    && child.finishedMs < receipt.at ? child : null;
}

function grokScheduledWakeSpawns(records, { sessionId, firstLinkMs, afterMs, nowMs, deadlineShift = 0, clockOffset = 0 }) {
  const { EXPIRY_MS, grokScheduleTitle } = require('./grok_native_schedules');
  const schedules = new Map();
  const closedSchedules = new Set();
  const children = new Map();
  for (const row of records) {
    const params = row?.params;
    const update = params?.update;
    const at = params?._meta?.agentTimestampMs;
    if (row?.method !== '_x.ai/session/update' || params?.sessionId !== sessionId || !update
      || !Number.isSafeInteger(at) || at < firstLinkMs || at > nowMs) continue;
    switch (update.sessionUpdate) {
      case 'scheduled_task_created': {
        if (typeof update.task_id !== 'string' || !update.task_id || closedSchedules.has(update.task_id)) break;
        const title = grokScheduleTitle(update.prompt);
        const schedule = typeof update.human_schedule === 'string' ? update.human_schedule.trim() : '';
        if (typeof update.next_fire_at !== 'string') break;
        const fireAtMs = Date.parse(update.next_fire_at);
        const dueMs = fireAtMs + (update.next_fire_at.endsWith('Z') ? clockOffset : deadlineShift);
        if (title && schedule && schedule.length <= 128 && Number.isFinite(dueMs) && dueMs >= at) {
          schedules.set(update.task_id, { label: `loop: ${title} (${schedule})`, dueMs, at, fireAtMs });
        }
        break;
      }
      case 'scheduled_task_deleted':
        schedules.delete(update.task_id);
        closedSchedules.add(update.task_id);
        break;
      case 'subagent_spawned': {
        const id = update.child_session_id;
        if (at <= afterMs || typeof id !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(id) || id === sessionId
          || update.subagent_id !== id || update.parent_session_id !== sessionId
          || typeof update.description !== 'string' || !update.description.startsWith('loop: ')) break;
        const matches = [...schedules.entries()].filter(([, schedule]) => schedule.label === update.description
          && schedule.dueMs <= at && at - schedule.at <= EXPIRY_MS);
        if (matches.length === 1) {
          const [[scheduleId, schedule]] = matches;
          children.set(id, { startedMs: at, finishedMs: 0, scheduleId, scheduleCreatedMs: schedule.at, fireAtMs: schedule.fireAtMs });
        }
        break;
      }
      case 'subagent_finished': {
        const child = children.get(update.child_session_id);
        if (child && update.child_session_id === update.subagent_id && at >= child.startedMs) {
          child.finishedMs = at;
          child.handedBack = !!grokScheduledChildHandoff(row);
        }
        break;
      }
    }
  }
  return children;
}

async function grokReadScheduledChildWake(resolved, text, options) {
  const { sessionId, finishedAtMs, nowMs } = options;
  const deadlineShift = options.schedulerDeadlineShiftMs || 0;
  const clockOffset = options.updateClockOffsetMs || 0;
  const capturedLinkMs = Date.parse(options.workSinceIso || '');
  const firstLinkMs = capturedLinkMs + deadlineShift;
  if (!(capturedLinkMs > 0 && firstLinkMs <= finishedAtMs)
    || !grokSessionIdentityMatches(parseJsonlLines(text), null, sessionId)) return null;

  const file = grokUpdatesPath(resolved);
  const maxBytes = options.maxBytes || DEFAULT_UPDATES_TAIL_BYTES;
  const window = await readTailWindow(file, maxBytes);
  if (!window.text.includes('"subagent_spawned"')) return null;
  const bookends = await readGrokOutstandingBookends(file, window.start, firstLinkMs);
  const spawns = grokScheduledWakeSpawns(parseJsonlLines(bookends + window.text),
    { sessionId, firstLinkMs, afterMs: finishedAtMs, nowMs, deadlineShift, clockOffset });
  if (!spawns.size) return null;

  const realParent = await fsp.realpath(resolved);
  const group = path.dirname(realParent);
  if (path.basename(realParent) !== sessionId) return null;
  if (!options.skipPathValidation) {
    const realRoot = await fsp.realpath(getGrokSessionsRoot(options.homeDir));
    if (group !== path.join(realRoot, path.basename(path.dirname(resolved)))) return null;
  }
  for (const [childId, { startedMs: spawnMs, finishedMs }] of spawns) {
    if (finishedMs) continue;
    try {
      const child = path.join(group, childId);
      // An exact sibling directory or file only. A translated path can name another generation.
      if (await fsp.realpath(child) !== child) continue;
      const childEvents = grokEventsPath(child);
      if (await fsp.realpath(childEvents) !== childEvents) continue;
      const childText = await readTailText(childEvents, options.maxBytes || DEFAULT_TAIL_BYTES);
      const childRecords = parseJsonlLines(childText);
      const start = childRecords.findLast(record => record.type === 'turn_started');
      const childStartMs = eventTimeMs(start);
      if (start?.session_id !== childId || childStartMs < spawnMs - clockOffset || childStartMs > nowMs
        || !grokSessionIdentityMatches(childRecords, null, childId)) continue;
      const childGeneration = classifyGrokActiveGenerationFromText(childText, options);
      const childGate = grokCurrentGateFromRecords(childRecords, null, childId, { ...options, sinceMs: childStartMs });
      if (!childGeneration.generating && !childGate) continue;
      // A parent handback, child end, or replacement during this read is retried next poll.
      if (await readTailText(grokEventsPath(resolved), options.maxBytes || DEFAULT_TAIL_BYTES) !== text
        || (await readTailWindow(file, maxBytes)).text !== window.text
        || await readTailText(childEvents, options.maxBytes || DEFAULT_TAIL_BYTES) !== childText) return null;
      return { started_at_ms: spawnMs };
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  return null;
}

/**
 * Active-generation snapshot for a paused/finished grok watch (resume + done→working re-arm).
 * null when the session's events.jsonl does not exist (yet).
 */
async function grokWatchActiveGenerationSince(sessionDir, options = {}) {
  // A unified-store session (by path shape) reads through its own source; the reads below pass it on, so one
  // evaluation reads the session once.
  const unifiedIo = grokUnifiedIoFor(sessionDir, options);
  if (unifiedIo) options = { ...options, io: unifiedIo };
  const io = options.io || null;
  if (io && ['resolveSessionDir', 'readSummary', 'readTailText', 'readUpdatesBookends', 'childSessionDir', 'childActivityMs']
    .some(key => typeof io[key] !== 'function')) throw new Error('Incomplete Grok source I/O');
  const caps = grokSourceCapabilities(io);
  const resolved = io ? await io.resolveSessionDir(sessionDir) : options.skipPathValidation
    ? path.resolve(String(sessionDir || ''))
    : assertAllowedGrokSessionDir(sessionDir, options.homeDir);
  const eventsPath = grokEventsPath(resolved);
  let text = '';
  let mtimeMs = options.mtimeMs || 0;
  try {
    if (caps.localStat) mtimeMs = (await fsp.stat(eventsPath)).mtimeMs || 0;
    else if (typeof io.mtimeMs === 'function') mtimeMs = (await io.mtimeMs(eventsPath)) || mtimeMs;
    text = await (io ? io.readTailText : readTailText)(eventsPath, options.maxBytes || DEFAULT_TAIL_BYTES);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const parent = classifyGrokActiveGenerationFromText(text, { mtimeMs, ...options });
  // A state the source cannot tell (io.sourceUnknown) is not generating and carries its own inactive reason, so no
  // re-arm, resume or picker reads it as activity (grokTurnCompletedSince serves the same reading as Unknown).
  const sourceUnknown = io && typeof io.sourceUnknown === 'function' ? io.sourceUnknown() : null;
  if (sourceUnknown) return { ...parent, generating: false, inactive_reason: 'unknown', source_unknown: sourceUnknown };
  // A Monitor pulse can finish between polls. Reopen only while its own stop hold is still in
  // force, using the same completion read and work floor as an already-tracked turn.
  const finishedAtMs = options.finishedAtMs;
  const startedMs = Date.parse(parent.last_turn_started_at);
  const sessionId = options.sessionId;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  if (parent.inactive_reason === 'completion_signal' && finishedAtMs > 0 && startedMs > finishedAtMs
    && Date.parse(parent.last_activity_at) + GROK_STOP_HOLD_MS > nowMs && sessionId === path.basename(resolved)
    && (options.backgroundPolicy || GROK_HOLD_V2_POLICY) === GROK_HOLD_V2_POLICY) {
    const wake = { sessionId, startedMs, updateClockOffsetMs: options.updateClockOffsetMs || 0 };
    const reason = await grokTurnCompletedSince(resolved, parent.last_turn_started_at, {
      ...options, nowMs, backgroundPolicy: GROK_HOLD_V2_POLICY, completedMonitorWake: wake,
    });
    if (reason === '' && wake.holdUntilMs) {
      return { ...parent, monitor_stop_hold: { started_at_ms: startedMs, until_ms: wake.holdUntilMs } };
    }
  }
  if (caps.scheduledChildWake && parent.inactive_reason === 'completion_signal' && finishedAtMs > 0 && sessionId === path.basename(resolved)
    && (options.backgroundPolicy || GROK_HOLD_V2_POLICY) === GROK_HOLD_V2_POLICY) {
    try {
      const wake = await grokReadScheduledChildWake(resolved, text, { ...options, nowMs });
      if (wake) return { ...parent, scheduled_child_wake: wake };
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  // hold-v2 "when the job's end wakes the sub-agent, the row returns to Working": on a source that states it (the Grok
  // 2.0.9 unified store), a sub-agent in flight in a turn that began after the Done names that turn's start, and
  // watch_tracker re-arms the finished watch at its own link (the watched session writes nothing for that turn).
  if (caps.subagentWake && parent.inactive_reason === 'completion_signal' && finishedAtMs > 0 && sessionId === path.basename(resolved)
    && (options.backgroundPolicy || GROK_HOLD_V2_POLICY) === GROK_HOLD_V2_POLICY) {
    const wake = io.subagentWake(finishedAtMs);
    if (wake && Number.isFinite(wake.started_at_ms) && wake.started_at_ms <= nowMs) return { ...parent, subagent_wake: { started_at_ms: wake.started_at_ms } };
  }
  // hold-v2 "a wake turn returns the row to Working": the Grok 2.0.9 store writes a short turn only at its end
  // (d2-supervised-short: the job's end woke a 2.1 s turn whose first store write already had it ended), so a read that
  // missed its log line (the routed turn, lib/grok_unified_records.js) never saw it running and the row never left the
  // first Done. On a source that states it (endedTurnWake), the watched session's latest turn that ended completed after
  // the Done names itself, and watch_tracker re-arms the finished watch at its start: Working, then Done again on that
  // turn's own end (grokEndedTurnAfter). A legacy source keeps the generating-only rule
  // (tests/grok_ssh_watch.test.js "an ended Grok follow-up never re-arms a local watch").
  if (caps.endedTurnWake && parent.inactive_reason === 'completion_signal' && finishedAtMs > 0 && sessionId === path.basename(resolved)
    && (options.backgroundPolicy || GROK_HOLD_V2_POLICY) === GROK_HOLD_V2_POLICY) {
    const wake = grokEndedTurnAfter(parseJsonlLines(text), finishedAtMs, nowMs);
    if (wake) return { ...parent, ended_turn_wake: wake };
  }
  const pausedAtMs = options.pausedAtMs;
  if (!(pausedAtMs > 0) || !['permission', 'question'].includes(options.gateKind)) return parent;
  const proof = { pausedAtMs, gateKind: options.gateKind };
  const reason = await grokTurnCompletedSince(resolved, new Date(pausedAtMs + 1).toISOString(),
    { ...options, resumeEvidence: proof });
  if (proof.blocked || ['permission', 'question', 'cancelled'].includes(reason)) {
    return { ...parent, generating: false };
  }
  if (proof.resolvedAtMs > pausedAtMs) {
    // keep_link (a source stating subagentWake): the parent's own turn had already ended, and the parent will write
    // nothing more for this sub-agent's turn, so the resumed watch keeps its link (that end stays in scope) and is Done
    // once the sub-agent's work ends, instead of waiting on a parent turn that never comes.
    return { ...applyActiveGenerationStaleCutoff({ ...parent, generating: true,
      start_signal_at: toIso(proof.resolvedAtMs), last_activity_at: toIso(proof.resolvedAtMs), inactive_reason: '' }, options),
      resume_source: 'child_gate_resolution', ...(caps.subagentWake && parent.inactive_reason === 'completion_signal' ? { keep_link: true } : {}) };
  }
  // The session's own gate answered and its turn ended between two polls, with the turn's Done still held (reason ''):
  // Working until the hold ends, never Blocked. keep_link: the resumed watch keeps its link, so that turn's own end
  // stays in scope and the completion read serves the Done once the hold ends (grokOwnGateResolution). Only on a source
  // that states it (ownGateResume: the 2.0.9 unified store); a legacy read keeps the pause until the Done.
  if (caps.ownGateResume && reason === '' && parent.inactive_reason === 'completion_signal') {
    const own = grokOwnGateResolution(parseJsonlLines(text), path.basename(resolved), proof, nowMs);
    if (own.resolvedAtMs > pausedAtMs) {
      return { ...applyActiveGenerationStaleCutoff({ ...parent, generating: true,
        start_signal_at: toIso(own.resolvedAtMs), last_activity_at: toIso(own.resolvedAtMs), inactive_reason: '' }, options),
        resume_source: 'own_gate_resolution', keep_link: true };
    }
  }
  return parent;
}

function normalizeGrokSummary(json) {
  if (!json || typeof json !== 'object') return null;
  const info = json.info && typeof json.info === 'object' ? json.info : {};
  return {
    session_id: typeof info.id === 'string' ? info.id : '',
    cwd: typeof info.cwd === 'string' ? info.cwd : '',
    model: typeof json.current_model_id === 'string' ? json.current_model_id : '',
    effort: typeof json.reasoning_effort === 'string' ? json.reasoning_effort : '',
    branch: typeof json.head_branch === 'string' ? json.head_branch : '',
    session_summary: typeof json.session_summary === 'string' ? json.session_summary.trim() : '',
    updated_at: typeof json.last_active_at === 'string' ? json.last_active_at : '',
  };
}

async function readGrokSummary(sessionDir) {
  try {
    return normalizeGrokSummary(JSON.parse(await fsp.readFile(grokSummaryPath(sessionDir), 'utf8')));
  } catch {
    return null;
  }
}

function stripUserQueryEnvelope(text) {
  const raw = String(text || '');
  const matches = [...raw.matchAll(/<user_query>([\s\S]*?)<\/user_query>/gi)];
  const body = matches.length ? matches.map((m) => m[1] || '').join(' ') : raw;
  return body.replace(/\s+/g, ' ').trim();
}

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === 'object' && typeof b.text === 'string' ? b.text : ''))
      .filter(Boolean)
      .join(' ');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

// The work records the completion-wake origin rule vouches with: this session's own finishes
// (task_completed / subagent_finished) and its own monitor launches (task_backgrounded carrying
// monitor_description; grok 1.0.46 and 1.0.62 both write it beside a `monitor-call-*.log` output
// file and a roster kind "monitor"). Bounded carries on the parser state.
function remember(st, key, id) {
  if (typeof id !== 'string' || !id) return;
  const ids = st[key] || (st[key] = new Set());
  ids.add(id);
  while (ids.size > 256) ids.delete(ids.values().next().value);
}
/** A task_backgrounded update that launched a grok monitor (its output streams back to the agent). */
function isGrokMonitorLaunch(update) {
  if (!update || update.sessionUpdate !== 'task_backgrounded') return false;
  return typeof update.monitor_description === 'string'
    || /[\\/]monitor-call-[^\\/]+\.log$/.test(String(update.output_file || ''));
}
function noteGrokWakeWork(update, st) {
  if (!update || !st) return;
  if (update.sessionUpdate === 'task_completed') remember(st, 'completedTaskIds', String(update.task_snapshot?.task_id || ''));
  else if (update.sessionUpdate === 'subagent_finished') {
    for (const id of [update.child_session_id, update.subagent_id]) remember(st, 'finishedSubagentIds', id);
  } else if (isGrokMonitorLaunch(update)) remember(st, 'monitorTaskIds', String(update.task_id || ''));
}
/**
 * A cold re-read (a re-armed binding) parses updates.jsonl only from the retained current prompt on
 * (grok_live_adapter alignColdUpdates). The records before it still vouch for that prompt's origin:
 * the work it reports finished (or launched) before it in this same file. Carry only that
 * bookkeeping, so a re-read never re-serves an automatic wake prompt as a human one.
 */
function seedGrokWakeWork(records, state) {
  for (const obj of Array.isArray(records) ? records : []) {
    const update = obj && obj.params && obj.params.update;
    if (update && typeof update === 'object') noteGrokWakeWork(update, state);
  }
  return state;
}
/**
 * The task ids of a monitor-output wake prompt, else null. Two grok 1.0.62 shapes:
 *  - one line:  only `<monitor-event task_id="…">…</monitor-event>` blocks (p1);
 *  - batched:   `N monitor events from M monitor(s) (use get_command_or_subagent_output to identify
 *               each monitor):` followed only by `<monitor description="…" task_id="…">[1] …</monitor>`
 *               blocks (p1c, lines that arrived while a turn was running).
 */
function grokMonitorEventTaskIds(text) {
  const raw = String(text || '').trim();
  const ids = [];
  let rest;
  if (raw.startsWith('<monitor-event ')) {
    rest = raw.replace(/<monitor-event task_id="([^"<>]+)">[\s\S]*?<\/monitor-event>/g, (_, id) => { ids.push(id); return ''; });
  } else {
    const header = /^\d+ monitor events? from \d+ monitors? \(use get_command_or_subagent_output to identify each monitor\):/.exec(raw);
    if (!header) return null;
    rest = raw.slice(header[0].length)
      .replace(/<monitor description="[^"<>]*" task_id="([^"<>]+)">[\s\S]*?<\/monitor>/g, (_, id) => { ids.push(id); return ''; });
  }
  return ids.length && !rest.trim() ? ids : null;
}

/** An exact ACP Monitor-output wake and its provider clock, without the output text. */
function grokMonitorWakePrompt(record) {
  const params = record?.params;
  const update = params?.update;
  const startedMs = params?._meta?.agentTimestampMs;
  if (record?.method !== 'session/update' || update?.sessionUpdate !== 'user_message_chunk'
    || update._meta?.syntheticPrompt !== true || typeof params.sessionId !== 'string' || !params.sessionId
    || !Number.isSafeInteger(startedMs) || startedMs <= 0) return null;
  const taskIds = grokMonitorEventTaskIds(textFromContent(update.content));
  if (!taskIds || !taskIds.every(id => /^[a-zA-Z0-9_-]{1,128}$/.test(id))) return null;
  return { sessionId: params.sessionId, startedMs, taskIds: [...new Set(taskIds)] };
}

/**
 * User prompts from already acquired prompt sources, newest-capable first (pure — no I/O):
 *   updates: updates.jsonl user_message_chunk (per-session ACP mirror — the declared source)
 *   chat:    chat_history.jsonl user records (live at request time; <user_query> envelope stripped),
 *            consulted only when updates yields no prompt
 * Each source is null (absent) or { size, text }: the file's size and its bounded tail (or any
 * projection of that tail that keeps its user records in order). The SSH picker supplies the
 * remote host's projection, so local and SSH discovery share this exact rule.
 * Returns { first, last, first_raw, found } ('' when nothing readable — e.g. mid-first-turn).
 */
function grokPromptsFromSources(sources = {}, maxBytes = DEFAULT_UPDATES_TAIL_BYTES) {
  const prompts = [];
  const rawPrompts = [];
  let firstPromptComplete = false;
  const updates = sources.updates && typeof sources.updates === 'object' ? sources.updates : null;
  const chat = sources.chat && typeof sources.chat === 'object' ? sources.chat : null;
  if (updates) {
    firstPromptComplete = Number(updates.size) <= maxBytes;
    for (const obj of parseJsonlLines(updates.text)) {
      const update = obj && obj.params && obj.params.update && typeof obj.params.update === 'object'
        ? obj.params.update
        : null;
      if (!update || update.sessionUpdate !== 'user_message_chunk') continue;
      const raw = textFromContent(update.content);
      const t = stripUserQueryEnvelope(raw);
      if (t) { prompts.push(t); rawPrompts.push(raw); }
    }
  }
  if (!prompts.length && chat) {
    firstPromptComplete = Number(chat.size) <= maxBytes;
    for (const obj of parseJsonlLines(chat.text)) {
      if (!obj || obj.type !== 'user') continue;
      const raw = textFromContent(obj.content);
      if (!/<user_query>/i.test(raw)) continue; // non-query user records are env/system context
      const t = stripUserQueryEnvelope(raw);
      if (t) { prompts.push(t); rawPrompts.push(raw); }
    }
  }
  const firstRaw = rawPrompts[0] || '';
  const envelope = firstRaw.match(/<user_query>\r?\n?([\s\S]*?)\r?\n?<\/user_query>/i);
  return { first: prompts[0] || '', last: prompts[prompts.length - 1] || '',
    first_raw: firstPromptComplete ? (envelope ? envelope[1] : firstRaw) : '', found: prompts.length > 0 };
}

// null when the file cannot be stat'ed; an unreadable tail is an empty one (the prior behavior).
async function readGrokPromptSource(filePath, maxBytes) {
  let size;
  try { size = (await fsp.stat(filePath)).size; } catch { return null; }
  let text = '';
  try { text = await readTailText(filePath, maxBytes); } catch { text = ''; }
  return { size, text };
}

/**
 * User prompts from a session, newest-capable sources first:
 *   updates.jsonl user_message_chunk (per-session ACP mirror — the declared source; TURN-END flush)
 *   chat_history.jsonl user records (live at request time; <user_query> envelope stripped)
 * Returns { first, last } ('' when nothing readable — e.g. mid-first-turn before any flush).
 */
async function grokSessionPrompts(sessionDir, options = {}) {
  const maxBytes = options.maxBytes || DEFAULT_UPDATES_TAIL_BYTES;
  const updates = await readGrokPromptSource(grokUpdatesPath(sessionDir), maxBytes);
  let result = grokPromptsFromSources({ updates }, maxBytes);
  if (!result.found) {
    const chat = await readGrokPromptSource(path.join(sessionDir, 'chat_history.jsonl'), maxBytes);
    result = grokPromptsFromSources({ updates, chat }, maxBytes);
  }
  const { found, ...prompts } = result;
  return prompts;
}

/*
 * updates.jsonl records → LiveTurnEvents for the T2 narrative channel (prompt + note). PURE +
 * incremental, the parseGrokSessionEvents sibling: `state` carries the prompt-echo dedupe key and
 * the last agent message (the stop-text source) across bounded incremental reads; the adapter owns
 * the poll-guarded read and ring.append.
 *
 * What one record looks like (probe-verified, one FULL message per line):
 *   { timestamp: <epoch seconds>, method: 'session/update',
 *     params: { sessionId, update: { sessionUpdate: 'user_message_chunk'|'agent_thought_chunk'|
 *               'agent_message_chunk'|'tool_call'|'tool_call_update'|'turn_completed',
 *               content?: {type:'text', text} } } }
 *
 * Emission map (DATA HONESTY — only text-bearing narrative records become feed rows):
 *   user_message_chunk  → prompt ( <user_query> envelope stripped; consecutive identical prompts
 *                          deduped — a session reopen re-mirrors the same prompt )
 *   agent_thought_chunk → note (the model's reasoning — the pipeline groups thoughts under note)
 *   agent_message_chunk → note + state.lastAgentText (the adapter's stop text at turn_ended; the
 *                          final message therefore appears as BOTH the last note and stop.text —
 *                          the claude MessageDisplay/Stop.last_assistant_message precedent)
 *   tool_call / tool_call_update / turn_completed → nothing (the register + stop ride the LIVE
 *                          events.jsonl channel; double-emitting them here would duplicate rows)
 */
function parseGrokUpdatesRecords(records, state, extras = {}) {
  const st = state && typeof state === 'object' ? state : {};
  if (extras.toolDetails) collectGrokToolDetails(records, st, extras.toolDetails);
  const events = [];
  for (const obj of Array.isArray(records) ? records : []) {
    if (!obj || typeof obj !== 'object') continue;
    const params = obj.params && typeof obj.params === 'object' ? obj.params : null;
    const update = params && params.update && typeof params.update === 'object' ? params.update : null;
    if (!update || typeof update.sessionUpdate !== 'string') continue;
    const tsRaw = Number(obj.timestamp);
    // updates.jsonl stamps epoch SECONDS (probe-verified); tolerate ms just in case.
    const absMs = Number.isFinite(tsRaw) && tsRaw > 0
      ? (tsRaw > 1e12 ? tsRaw : tsRaw * 1000)
      : st.lastUpdateMs || 0;
    if (absMs) st.lastUpdateMs = absMs;
    switch (update.sessionUpdate) {
      case 'user_message_chunk': {
        const text = stripUserQueryEnvelope(textFromContent(update.content));
        if (!text) break;
        const clamped = clamp(text, CAPS.promptText);
        const index = update._meta?.promptIndex;
        const nativeKey = typeof params.sessionId === 'string' && Number.isSafeInteger(index) && index >= 0
          ? `${params.sessionId}:${index}` : '';
        if (!clamped || st.lastPromptText === clamped && (!nativeKey || st.lastPromptNativeKey === nativeKey)) break;
        st.lastPromptText = clamped;
        st.lastPromptNativeKey = nativeKey;
        // grok's completion wake: after background work finishes it opens a turn whose prompt is a
        // <system-reminder> naming that work. It is automatic only when this same session already
        // recorded that work's finish; anything else stays a human prompt. Captured shapes
        // (grok 1.0.46 local, 2026-10-11):
        //   task      `Background task "<id>" completed (exit code: N).` / `(terminated by signal …).`
        //   monitor   `Monitor "<task id>" ended: [monitor ended: …].` (after its task_completed)
        //   sub-agent `While you were idle, N background subagent(s) completed:` + one
        //             `=== Task <id> ===` per sub-agent (a background spawn_subagent, and every
        //             scheduled-loop run, which grok executes as a detached sub-agent)
        const wake = /^<system-reminder>\s*Background task "([^"]+)" completed\b/.exec(text);
        const monitorWake = /^<system-reminder>\s*Monitor "([^"]+)" ended:/.exec(text);
        const idleWake = /^<system-reminder>\s*While you were idle, \d+ background subagents? completed:/.test(text)
          ? [...text.matchAll(/=== Task ([^\s=]+) ===/g)].map((m) => m[1]) : null; // whitespace is already compacted here
        const finished = (id) => st.finishedSubagentIds?.has(id) || st.completedTaskIds?.has(id);
        // A monitor's streamed output (grok 1.0.62, 2026-10-17 p1): each line the monitor prints
        // while the agent is idle opens a turn whose whole prompt is
        // `<monitor-event task_id="<id>">[<description>] <line></monitor-event>`; lines that arrived
        // while a turn ran are delivered batched (p1c, grokMonitorEventTaskIds) (ACP _meta
        // syntheticPrompt/hideFromScrollback, turn prompt_id `notifications-<id>`). The monitor is
        // still running, so the vouching record is this session's own monitor launch
        // (task_backgrounded with monitor_description), not a finish.
        const monitorEvents = grokMonitorEventTaskIds(text);
        if (wake && st.completedTaskIds?.has(wake[1])
          || monitorWake && st.completedTaskIds?.has(monitorWake[1])
          || idleWake && idleWake.length > 0 && idleWake.every(finished)
          || monitorEvents && monitorEvents.every((id) => st.monitorTaskIds?.has(id))) {
          events.push({ abs_ms: absMs, kind: 'prompt', text: clamped, full_prompt: null,
            prompt_origin: 'native_system', prompt_origin_source: 'native-system-hint' });
          break;
        }
        events.push({ abs_ms: absMs, kind: 'prompt', text: clamped, full_prompt: text.slice(0, 4000), prompt_origin: 'human' });
        break;
      }
      case 'task_backgrounded':
      case 'task_completed':
      case 'subagent_finished':
        noteGrokWakeWork(update, st);
        break;
      case 'agent_thought_chunk': {
        const text = clampBlock(textFromContent(update.content), CAPS.noteText);
        if (text) events.push({ abs_ms: absMs, kind: 'note', text });
        break;
      }
      case 'agent_message_chunk': {
        const raw = textFromContent(update.content);
        if (raw && raw.trim()) st.lastAgentText = raw;
        const text = clampBlock(raw, CAPS.noteText);
        if (text) events.push({ abs_ms: absMs, kind: 'note', text });
        break;
      }
      default:
        break;
    }
  }
  return { events };
}

// Native ACP tool IDs are an independent durable detail channel. They never synthesize
// tool/lifecycle rows: the owned events stream remains the register authority.
const acceptedGrokToolDetailRows = new WeakMap();
function grokToolDetailRecordWasAccepted(state, record) {
  return acceptedGrokToolDetailRows.get(state)?.has(record) === true;
}
// Grok 1.0.62 stamps the ACP turnStartMs BEFORE its events.jsonl turn_started. Measured 2026-10-18
// over 142 paired 1.0.62 turns: local 0..-11 ms (96 turns, 66 sessions), the second SSH host
// 0..-25 ms (46 turns, 15 sessions; median -17, 11 turns below -20). Older builds stamped it
// 32-1162 ms after. The user chunk at that prompt index is never before turn_started (0..+20 ms),
// so it, not this clock, anchors the generation: a record must follow that chunk in the session's
// own eventId sequence. This tolerance only absorbs the writers' clock order, 4x the worst offset.
// An earlier turn's records carry that turn's own turnStartMs, at least one turn (>= 3.7 s
// start-to-start measured) before this generation, and precede this generation's user chunk.
const GROK_TURN_START_CLOCK_TOLERANCE_MS = 100;
function collectGrokToolDetails(records, state, { sessionId, generationStartMs, generationEndMs, generationNumber, sourceKey, sourceHost = '' } = {}) {
  if (!state || typeof state !== 'object') return;
  const accepted = new WeakSet();
  acceptedGrokToolDetailRows.set(state,accepted);
  if (!sessionId || !Number.isFinite(generationStartMs) || generationStartMs <= 0) return;
  if (!Number.isInteger(generationNumber) || generationNumber < 0) return;
  if (typeof sourceKey !== 'string' || !sourceKey) return;
  const history = state.toolPromptHistory || (state.toolPromptHistory = new Map());
  const generationKey = `${sourceKey}:${sessionId}:${generationStartMs}:${generationNumber}`;
  if (state.toolGenerationStartMs !== generationStartMs || state.toolGenerationNumber !== generationNumber || state.toolSourceKey !== sourceKey) {
    state.toolGenerationStartMs = generationStartMs;
    state.toolSourceKey = sourceKey; state.toolSourceHost = sourceHost;
    state.toolGenerationNumber = generationNumber; state.toolUserSequence = null; state.toolUserMs = null;
    state.toolDetails = new Map(); state.toolPromptId = '';
  }
  for (const record of Array.isArray(records) ? records : []) {
    const params = record?.params, update = params?.update, meta = params?._meta;
    if (params?.sessionId !== sessionId || !meta || !update) continue;
    const sequenceText = typeof meta.eventId === 'string' && meta.eventId.startsWith(sessionId + '-')
      ? meta.eventId.slice(sessionId.length + 1) : '';
    const sequence = /^\d{1,20}$/.test(sequenceText) ? BigInt(sequenceText) : null;
    if (update.sessionUpdate === 'user_message_chunk') {
      if (Number.isInteger(generationNumber) && update._meta?.promptIndex === generationNumber
        && sequence !== null && Number.isFinite(meta.agentTimestampMs) && meta.agentTimestampMs >= generationStartMs) {
        state.toolUserSequence = sequence; state.toolUserMs = meta.agentTimestampMs;
      }
      continue;
    }
    if (!['tool_call', 'tool_call_update'].includes(update.sessionUpdate)
      || Number.isInteger(generationNumber) && (state.toolUserSequence === null || sequence === null
        || sequence <= state.toolUserSequence || meta.agentTimestampMs < state.toolUserMs)) continue;
    const id = update.toolCallId, promptId = meta.promptId, at = meta.agentTimestampMs, start = meta.turnStartMs;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(id)
      || typeof promptId !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(promptId)
      || sequence === null
      || meta.updateParams?.toolCallId !== id || !Number.isFinite(at) || !Number.isFinite(start)
      || start < generationStartMs - GROK_TURN_START_CLOCK_TOLERANCE_MS || at < start
      || Number.isFinite(generationEndMs) && start > generationEndMs) continue;
    if (state.toolPromptId && state.toolPromptId !== promptId) continue;
    const promptKey = `${sourceKey}:${promptId}`;
    if (history.has(promptKey) && history.get(promptKey) !== generationKey) continue;
    const tools = state.toolDetails;
    let tool = tools.get(id);
    if (tool && tool.lastSequence >= sequence) continue;
    const name = update._meta?.['x.ai/tool']?.name;
    if (update.sessionUpdate === 'tool_call') {
      if (typeof name !== 'string' || !/^[A-Za-z0-9_.:-]{1,120}$/.test(name)) continue;
      if (tool && (tool.name !== name || tool.promptId !== promptId || tool.startMs !== at)) {
        tool.conflict = true; continue;
      }
      if (!tool) {
        state.toolPromptId = promptId;
        history.set(promptKey, generationKey);
        while (history.size > 64) history.delete(history.keys().next().value);
        tool = { id, name, promptId, startMs: at, generationStartMs, sessionId, detail: '', output: '' };
        tools.set(id, tool);
      }
    }
    if (!tool || tool.conflict || tool.promptId !== promptId || at < tool.startMs
      || name && name !== tool.name) continue;
    tool.lastSequence = sequence;
    accepted.add(record);
    if (update.rawInput && typeof update.rawInput === 'object' && !Array.isArray(update.rawInput)) {
      const input = update.rawInput;
      tool.detail = summarizeToolInput(input.target_file && !input.path ? { ...input, path: input.target_file } : input);
    }
    if (['completed', 'failed', 'cancelled'].includes(update.status)) {
      tool.endMs = at;
      const output = update.rawOutput;
      const text = typeof output === 'string' ? output : typeof output?.output === 'string' ? output.output
        : typeof output?.output_for_prompt === 'string' ? output.output_for_prompt
          : typeof output?.FileContent === 'string' ? output.FileContent
            : typeof output?.FileContent?.content === 'string' ? output.FileContent.content : '';
      tool.output = clamp(text, CAPS.detail);
    }
    while (tools.size > 128) tools.delete(tools.keys().next().value);
  }
}

/** Attach only exact native-ID ends or one-to-one native-clock starts (writers differ by ≤1ms).
 * Replacements preserve one register row and its original clock, including delayed detail flushes.
 */
const GROK_TOOL_START_CLOCK_TOLERANCE_MS = 5;
function enrichGrokToolDetails(ring, taskId, events, state, agentId = null) {
  const tools = [...(state.toolDetails?.values() || [])].filter(tool => !tool.conflict);
  if (!tools.length) return events;
  const entry = ring.ensure(taskId), retained = ring.snapshot(taskId, null).events;
  const replaced = new Set(retained.map(event => event.replaces_seq).filter(Number.isFinite));
  const current = retained.filter(event => !replaced.has(event.seq)
    && (event.agent_id || null) === agentId && event.grok_tool_channel === 'events'
    && event.grok_tool_source_key === state.toolSourceKey)
    .map(event => ({ ...event, abs_ms: entry.event_abs_ms.get(event.seq) ?? entry.t0_abs_ms + event.t }));
  const all = [...current, ...events.filter(event => (event.agent_id || null) === agentId)];
  // A start row (events.jsonl tool_started) carries no call id: join it to the ACP tool_call by
  // clock. The two writers stamp the same instant a few ms apart (0-2 ms measured on 1.0.46 and
  // 1.0.50), so a call within GROK_TOOL_START_CLOCK_TOLERANCE_MS is a candidate. Two same-name
  // candidates for one start, or two starts for one call (the mutual check below), are ambiguous
  // and the row keeps no detail; the tolerance stays well below the spacing of separate calls.
  const candidates = event => tools.filter(tool => event.name === tool.name
    && event.grok_generation_start_ms === tool.generationStartMs
    && (event.grok_tool_call_id ? event.grok_tool_call_id === tool.id
      : event.kind === 'tool_start' && Math.abs(event.abs_ms - tool.startMs) <= GROK_TOOL_START_CLOCK_TOLERANCE_MS));
  const enriched = event => {
    if (!['tool_start', 'tool_end'].includes(event.kind) || event.grok_tool_channel !== 'events'
      || event.grok_tool_source_key !== state.toolSourceKey) return event;
    const matches = candidates(event);
    if (matches.length !== 1) return event;
    const tool = matches[0];
    if (event.kind === 'tool_start' && !event.grok_tool_call_id
      && all.filter(other => other.kind === 'tool_start' && candidates(other).some(t => t.id === tool.id)).length !== 1) return event;
    if (event.kind === 'tool_end' && tool.endMs !== event.abs_ms) return event;
    const detail = event.kind === 'tool_start' ? tool.detail : tool.output;
    return detail ? { ...event, detail, grok_tool_call_id: tool.id, grok_tool_prompt_id: tool.promptId } : event;
  };
  // A parent permission gate (events.jsonl names only the tool) serves the gated call's own request as its body: the one
  // same-name ACP tool_call of this generation whose native clock is the gate's (writers within 1 ms, r02/r02b), with
  // its input summarized as the tool rows are (command, else path ...). One gate for one call; anything ambiguous keeps
  // the tool name. Children keep their own episode join (lib/live_feed_grok_child.js).
  const gateToolName = g => g.tool_name || g.command;
  const permissionGates = [...retained.filter(row => !replaced.has(row.seq) && !row.agent_id && row.kind === 'gate_open' && row.gate_kind === 'permission')
    .map(row => ({ ...row, abs_ms: entry.event_abs_ms.get(row.seq) ?? entry.t0_abs_ms + row.t })),
    ...events.filter(event => !event.agent_id && event.kind === 'gate_open' && event.gate_kind === 'permission')];
  const gateTools = gate => tools.filter(tool => tool.name === gate.command && tool.detail
    && tool.generationStartMs === state.toolGenerationStartMs && gate.abs_ms >= tool.generationStartMs
    && Math.abs(gate.abs_ms - tool.startMs) <= GROK_TOOL_START_CLOCK_TOLERANCE_MS);
  const enrichedGate = gate => {
    if (agentId !== null || gate.kind !== 'gate_open' || gate.gate_kind !== 'permission' || gate.agent_id || gate.tool_name
      || typeof gate.command !== 'string' || !gate.command || !Number.isFinite(gate.abs_ms)) return gate;
    const matches = gateTools(gate);
    if (matches.length !== 1) return gate;
    const tool = matches[0];
    if (permissionGates.filter(other => gateToolName(other) === tool.name
      && Math.abs(other.abs_ms - tool.startMs) <= GROK_TOOL_START_CLOCK_TOLERANCE_MS).length !== 1) return gate;
    return { ...gate, command: tool.detail, tool_name: tool.name, grok_tool_call_id: tool.id, grok_tool_prompt_id: tool.promptId,
      grok_gate_body_source: 'own-native-acp-tool-call-input' };
  };
  const out = events.map(event => enrichedGate(enriched(event)));
  // A cache from the older name-only reader has no source tag. Adopt only an exact,
  // unique fresh native kind/name/clock anchor with corroborating recorded host.
  for (let i = 0; i < out.length; i++) {
    const incoming = out[i];
    if (!['tool_start', 'tool_end'].includes(incoming.kind) || incoming.replaces_seq) continue;
    const old = retained.filter(event => !replaced.has(event.seq) && !event.grok_tool_source_key
      && (event.agent_id || null) === agentId && event.kind === incoming.kind && event.name === incoming.name
      && (entry.event_abs_ms.get(event.seq) ?? entry.t0_abs_ms + event.t) === incoming.abs_ms
      && (!event.grok_tool_call_id || event.grok_tool_call_id === incoming.grok_tool_call_id));
    if (old.length !== 1 || out.filter(event => event.kind === incoming.kind && event.name === incoming.name
      && event.abs_ms === incoming.abs_ms).length !== 1) continue;
    const recordedHost = [...retained].reverse().find(event => event.seq < old[0].seq && event.kind === 'meta'
      && (!event.agent_id || event.agent_id === agentId) && Object.hasOwn(event, 'remote_host'))?.remote_host || '';
    if (recordedHost !== state.toolSourceHost) continue;
    out[i] = { ...incoming, replaces_seq: old[0].seq };
  }
  for (const event of current) {
    const next = enriched(event);
    if (next.detail === event.detail && next.grok_tool_call_id === event.grok_tool_call_id) continue;
    const { seq, t, turn_id, ...payload } = next;
    out.push({ ...payload, replaces_seq: seq });
  }
  return out;
}

/**
 * The FINAL assistant text of the most recent completed turn: the last agent_message_chunk in
 * updates.jsonl (one full message per line — campaign-verified; on disk by turn end, so it is
 * always complete when the events.jsonl turn_ended has landed).
 */
async function grokStopTextFromUpdates(sessionDir, options = {}) {
  let text = '';
  try {
    text = await readTailText(grokUpdatesPath(sessionDir), options.maxBytes || DEFAULT_UPDATES_TAIL_BYTES);
  } catch {
    return '';
  }
  let last = '';
  for (const obj of parseJsonlLines(text)) {
    const update = obj && obj.params && obj.params.update && typeof obj.params.update === 'object'
      ? obj.params.update
      : null;
    if (!update || update.sessionUpdate !== 'agent_message_chunk') continue;
    const t = textFromContent(update.content);
    if (t && t.trim()) last = t;
  }
  return last;
}

/**
 * One picker row from already acquired native sources (pure — no I/O), or null for an Orchestra
 * auto-context summarizer session. Local and SSH discovery both build their rows here, so a remote
 * session lists exactly as the same native files would locally.
 *   sessionName: the session dir's name; summary: normalizeGrokSummary(...) or null;
 *   tailText: the bounded events.jsonl tail ('' when unreadable); mtimeMs: events.jsonl mtime;
 *   prompts: grokPromptsFromSources(...) / grokSessionPrompts(...).
 */
function grokPickerRow({ sessionName, sessionDir, summary = null, tailText = '', mtimeMs = 0, prompts = {} }, options = {}) {
  if (isSummarizerSession('grok', summary?.session_id) || isSummarizerPrompt(prompts.first_raw)) return null;
  const title = (summary && summary.session_summary) || clamp(prompts.first || '', CAPS.promptText) || '';
  const generation = classifyGrokActiveGenerationFromText(tailText, {
    mtimeMs: mtimeMs || 0, nowMs: options.nowMs, activeStaleMs: options.activeStaleMs,
  });
  // A real pending gate is still selectable. Keep generating=false for the watch/rearm
  // contract and use the existing held picker path only for fresh, owned native evidence.
  const records = parseJsonlLines(tailText);
  const gateKind = grokCurrentGateFromRecords(records, summary, sessionName, options);
  const held = !!gateKind;
  return {
    kind: 'ide_agent',
    provider: 'grok',
    source: 'local',
    surface: 'cli',
    session_id: (summary && summary.session_id) || sessionName,
    session_dir: sessionDir,
    transcript_path: '',
    title,
    workspace_path: (summary && summary.cwd) || '',
    model: (summary && summary.model) || '',
    updated_at: (summary && summary.updated_at) || new Date(mtimeMs || 0).toISOString(),
    mtime_ms: mtimeMs || 0,
    last_user_preview: truncateCleanHumanPromptPreview(prompts.last || '', 10) || sessionName,
    ...generation,
    ...(held ? { held: true, needs_input: true, gate_kind: gateKind } : {}),
  };
}

/**
 * Picker discovery: every session under the grok sessions root and the unified store
 * (<grok home>/agent-host/sessions, lib/grok_unified_io.js), newest first. Both lists use one row builder and
 * one rule: no project filter, sub-agent sessions listed like any other (legacy parity), summarizer sessions
 * hidden.
 */
async function discoverGrokRuns(homeDir = os.homedir(), options = {}) {
  const root = options.root ? path.resolve(options.root) : getGrokSessionsRoot(homeDir);
  const maxRuns = Number.isInteger(options.maxRuns) && options.maxRuns > 0 ? options.maxRuns : DEFAULT_MAX_RUNS;
  let groups = [];
  try {
    groups = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    groups = [];
  }
  const runs = [];
  for (const group of groups) {
    let sessions = [];
    try {
      sessions = fs
        .readdirSync(path.join(root, group.name), { withFileTypes: true })
        .filter((e) => e.isDirectory());
    } catch {
      continue;
    }
    for (const session of sessions) {
      if (isSummarizerSession('grok', session.name)) continue;
      const sessionDir = path.join(root, group.name, session.name);
      const eventsPath = grokEventsPath(sessionDir);
      let st;
      try {
        st = fs.statSync(eventsPath);
      } catch {
        continue; // no events.jsonl yet — nothing watchable
      }
      let tailText = '';
      try {
        tailText = await readTailText(eventsPath, options.maxBytes || DEFAULT_TAIL_BYTES);
      } catch {
        tailText = '';
      }
      const summary = await readGrokSummary(sessionDir);
      const prompts = await grokSessionPrompts(sessionDir, options);
      const row = grokPickerRow({ sessionName: session.name, sessionDir, summary, tailText, mtimeMs: st.mtimeMs || 0, prompts }, options);
      if (row) runs.push(row);
    }
  }
  // An explicit legacy root (a test seam) lists only that root unless the unified grok home is named too.
  if (options.unified !== false && (!options.root || options.unifiedGrokHome)) {
    try {
      runs.push(...await grokUnified().discoverUnifiedGrokRuns(homeDir, { ...options, maxRuns }));
    } catch {
      /* an unreadable unified store lists nothing; the legacy rows stand */
    }
  }
  runs.sort((a, b) => (b.mtime_ms || 0) - (a.mtime_ms || 0));
  return runs.slice(0, maxRuns);
}

/* ------------------------------------------------------------------ live feed
 * events.jsonl records → LiveTurnEvents (the parseCoworkAuditRecords analog). PURE + incremental:
 * `state` carries open tools / the pending gate / meta dedup / the held stop across bounded
 * incremental reads. NO disk I/O here — lib/grok_live_adapter.js owns the poll-guarded read,
 * the summary.json meta fields, the updates.jsonl stop-text pull, and ring.append.
 *
 * TIER-1 HONESTY: events.jsonl carries tool NAMES and gate KINDS only (no args, no question
 * payloads — those ride the agent→client RPCs). detail stays '', gate_open carries gate_kind
 * without questions, gate_answered carries waited_ms only (grok's own wait_ms when resolved).
 */

// Grok's always-approve bookkeeping logs a permission pair on EVERY tool call (wait_ms 0-4ms).
// Emitting those as gate rows would render a false gate flash per tool. The parser therefore
// HOLDS a permission_requested until either (a) its permission_resolved arrives in-batch —
// emitted as a gate pair only when wait_ms >= GROK_INSTANT_GATE_MS — or (b) the batch ends with
// it still pending (the live blocked case: emit gate_open now, gate_answered on resolution).
function parseGrokSessionEvents(records, state, extras = {}) {
  const st = state && typeof state === 'object' ? state : {};
  if (!Array.isArray(st.openTools)) st.openTools = []; // [{name, start_ms}] FIFO (no ids on disk)
  const events = [];
  const summary = extras.summary && typeof extras.summary === 'object' ? extras.summary : null;

  // effort: grok's summary.json carries the session's `reasoning_effort` knob (normalizeGrokSummary
  // already lifts it to `summary.effort`). It rides the SAME meta level as model/cwd so the card's
  // meta line can serve "model · effort" (U02). Absent-honest: a summary without the field, or no
  // summary at all, emits no effort rather than a guessed default.
  const emitMetaIfChanged = (absMs, model, cwd, effort) => {
    const m = typeof model === 'string' ? model.trim() : '';
    const c = typeof cwd === 'string' ? cwd.trim() : '';
    const e = typeof effort === 'string' ? effort.trim() : '';
    if (!m && !c && !e) return;
    const key = `${m}|${c}|${e}`;
    if (st.metaKey === key) return;
    st.metaKey = key;
    const ev = { abs_ms: absMs, kind: 'meta' };
    if (m) ev.model = m;
    if (c) ev.cwd = c;
    if (e) ev.effort = e;
    events.push(ev);
  };

  const emitPendingPermissionGateOpen = () => {
    const p = st.pendingPermission;
    if (!p || p.gateOpenEmitted) return;
    p.gateOpenEmitted = true;
    const gate = { abs_ms: p.start_ms, kind: 'gate_open', gate_kind: 'permission' };
    if (p.tool_name) gate.command = p.tool_name; // events.jsonl carries the tool name only
    events.push(gate);
  };

  for (const obj of Array.isArray(records) ? records : []) {
    if (!obj || typeof obj !== 'object') continue;
    const ts = eventTimeMs(obj) || st.lastTs || 0;
    if (ts) st.lastTs = ts;
    const toolName = typeof obj.tool_name === 'string' ? obj.tool_name.trim() : '';
    const toolTag = () => extras.toolDetails ? { grok_tool_channel: 'events',
      ...(extras.toolSourceKey ? { grok_tool_source_key: extras.toolSourceKey } : {}),
      grok_generation_start_ms: st.currentTurnStartedMs || 0,
      ...(typeof obj.tool_call_id === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(obj.tool_call_id)
        ? { grok_tool_call_id: obj.tool_call_id } : {}) } : {};

    switch (obj.type) {
      case 'turn_started': {
        st.currentTurnStartedMs = ts; st.currentTurnEndedMs = null;
        st.currentTurnNumber = Number.isInteger(obj.turn_number) && obj.turn_number >= 0 ? obj.turn_number : undefined;
        emitMetaIfChanged(
          ts,
          (typeof obj.model_id === 'string' && obj.model_id) || (summary && summary.model) || '',
          summary ? summary.cwd : '',
          summary ? summary.effort : ''
        );
        break;
      }
      case 'tool_started': {
        if (!toolName) break;
        if (toolName === GROK_QUESTION_TOOL) {
          events.push({ abs_ms: ts, kind: 'tool_start', name: toolName, detail: '', ...toolTag() });
          events.push({ abs_ms: ts, kind: 'gate_open', gate_kind: 'question' });
          st.pendingQuestion = { start_ms: ts };
          break;
        }
        events.push({ abs_ms: ts, kind: 'tool_start', name: toolName, detail: '', ...toolTag() });
        st.openTools.push({ name: toolName, start_ms: ts });
        break;
      }
      case 'permission_requested': {
        if (!toolName || toolName === GROK_QUESTION_TOOL) break; // question channel owns its pair
        st.pendingPermission = { tool_name: toolName, start_ms: ts, gateOpenEmitted: false };
        break;
      }
      case 'permission_resolved': {
        if (!toolName || toolName === GROK_QUESTION_TOOL) break;
        const p = st.pendingPermission;
        if (!p || p.tool_name !== toolName) break;
        const waited = Number.isFinite(obj.wait_ms) ? Math.max(0, obj.wait_ms) : Math.max(0, ts - p.start_ms);
        if (p.gateOpenEmitted || waited >= GROK_INSTANT_GATE_MS) {
          emitPendingPermissionGateOpen();
          events.push({ abs_ms: ts, kind: 'gate_answered', waited_ms: waited });
        }
        st.pendingPermission = null;
        break;
      }
      case 'tool_completed': {
        if (!toolName) break;
        const ok = obj.outcome !== 'error';
        if (toolName === GROK_QUESTION_TOOL) {
          const q = st.pendingQuestion;
          events.push({
            abs_ms: ts,
            kind: 'gate_answered',
            waited_ms: q ? Math.max(0, ts - q.start_ms) : 0,
          });
          events.push({ abs_ms: ts, kind: 'tool_end', name: toolName, detail: '', ok, ...toolTag() });
          st.pendingQuestion = null;
          break;
        }
        const idx = st.openTools.findIndex((t) => t && t.name === toolName);
        if (idx !== -1) st.openTools.splice(idx, 1);
        events.push({ abs_ms: ts, kind: 'tool_end', name: toolName, detail: '', ok, ...toolTag() });
        break;
      }
      case 'turn_ended': {
        st.currentTurnEndedMs = ts;
        // The adapter attaches stop text (updates.jsonl pull) and may HOLD a completed stop one
        // poll while the turn-end flush lands — parser just reports the terminal record.
        st.openTools = [];
        st.pendingPermission = null;
        st.pendingQuestion = null;
        if (obj.outcome === 'completed') {
          st.pendingStop = { abs_ms: ts, retries: 0 };
        }
        // cancelled turns emit no stop row (cowork precedent: cancel clears via task state)
        break;
      }
      default:
        break; // phase_changed / loop_started / first_token / yolo_toggled: no feed content
    }
  }
  // Batch ended with a permission still pending: this is a LIVE held gate — render it blocked.
  if (st.pendingPermission && !st.pendingPermission.gateOpenEmitted) emitPendingPermissionGateOpen();
  return { events };
}

module.exports = {
  grokScheduledChildHandoff,
  grokScheduledWakeSpawns,
  DEFAULT_MAX_RUNS,
  DEFAULT_TAIL_BYTES,
  DEFAULT_UPDATES_TAIL_BYTES,
  GROK_QUESTION_TOOL,
  GROK_INSTANT_GATE_MS,
  GROK_OUTSTANDING_STALE_RELEASE_MS,
  GROK_TASK_STALE_RELEASE_MS,
  GROK_BACKGROUND_POLICY,
  GROK_LEGACY_BACKGROUND_POLICY,
  GROK_HOLD_V2_POLICY,
  GROK_STOP_HOLD_MS,
  GROK_BACKGROUND_POLICIES,
  grokBackgroundPolicyForWatch,
  grokReplayBackgroundPolicy,
  GROK_SUBAGENT_STALE_RELEASE_MS,
  GROK_SCHEDULE_NEAR_MS,
  GROK_SCHEDULE_FIRE_GRACE_MS,
  classifyGrokOutstandingUpdate,
  grokOutstandingWorkFromText,
  grokUpdatesRecordMs,
  GROK_BOOKEND_UPDATES,
  projectGrokBookendRecord,
  readGrokOutstandingBookends,
  readTailWindow,
  grokChildActivityMs,
  grokChildSessionDir,
  getGrokHome,
  getGrokSessionsRoot,
  assertAllowedGrokSessionDir,
  assertAllowedGrokWatchSessionDir,
  grokSourceCapabilities,
  resolveGrokSessionDirById,
  grokEventsPath,
  grokUpdatesPath,
  grokSummaryPath,
  parseJsonlLines,
  eventTimeMs,
  classifyGrokActiveGenerationFromText,
  grokMonitorWakePrompt,
  grokTurnCompletedSince,
  keepGrokWatchFirstLink,
  grokWatchWorkSince,
  grokWatchActiveGenerationSince,
  readGrokSummary,
  normalizeGrokSummary,
  grokCurrentGateFromRecords,
  stripUserQueryEnvelope,
  grokSessionPrompts,
  grokPromptsFromSources,
  grokPickerRow,
  grokStopTextFromUpdates,
  discoverGrokRuns,
  parseGrokSessionEvents,
  parseGrokUpdatesRecords,
  seedGrokWakeWork,
  isGrokMonitorLaunch,
  grokMonitorEventTaskIds,
  collectGrokToolDetails,
  grokToolDetailRecordWasAccepted,
  GROK_TURN_START_CLOCK_TOLERANCE_MS,
  enrichGrokToolDetails,
};
