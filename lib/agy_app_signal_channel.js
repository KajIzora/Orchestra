'use strict';

/**
 * agy-app signal channel.
 *
 * The Antigravity *desktop app* surfaces permission / cancel state in its SQLite
 * conversation DBs (step_type=21 + permissions blob = permission, plus WAL/log cancel markers),
 * NOT as hook POSTs. The live server reads those DBs (see the readLocalAgyApp* readers
 * in antigravity_cli_tracker.js) and *synthesizes* Gemini hook-store events from them,
 * applying them directly to the in-memory store — so they never reach the HTTP raw tap
 * and the signal recorder can't see them for replay.
 *
 * This module is the single source of truth for that DB-signal -> Gemini-hook-body
 * mapping, shared by:
 *   - server.js (live: applyLocalAgyAppPermissionSignals / applyGeminiCancelSnapshot)
 *   - scripts/signal_session.js (capture: feed the same synthetic bodies into the tail
 *     stream so a recording reproduces what the live server would feed its poller).
 *
 * agy-app's *done/generating/Stop* hooks are real Gemini hooks written to disk at
 * ~/.gemini/antigravity-cli/scratch/hook-debug.log (see gemini_hook_script.js), so those
 * are captured from disk like agy-cli — this channel only fills the DB-only gap.
 *
 * Ignored in production: `stop_hook_executing` (language-server Stop line on normal
 * turn ends as well as cancel). Explicit cancel markers that carry a conversationId ARE mapped.
 */

const {
  readLocalAgyAppPermissionSignals,
  readLocalAgyAppCancelSignals,
  readLocalAgyAppLanguageServerCancelSignals,
} = require('./antigravity_cli_tracker');

const AGY_PERMISSION_BATCH_FIELDS = [
  'agy_permission_batch_id',
  'agy_permission_batch_index',
  'agy_permission_batch_size',
  'agy_permission_batch_final',
  'agy_permission_episode_id',
  'agy_permission_episode_basis',
];

function agyPermissionReceiptFields(signal) {
  const out = {};
  for (const field of AGY_PERMISSION_BATCH_FIELDS) {
    if (signal && Object.prototype.hasOwnProperty.call(signal, field)) out[field] = signal[field];
  }
  return out;
}

// The native step a permission signal names (the conversation-DB row's step; the agy-cli log line's
// "at step N" / "stepIdx=N" / sub-agent "step N"), carried on its body so the hook store can tell a late
// close of an EARLIER gate from the open gate's own (gemini_hook_store isForeignAgyPermissionClose).
// Live 2026-10-26 (local agy-cli 1.3.4, C1 attempt sub-agent-permission-02): with no step on these
// bodies, a child's step-2 approval line resolved its step-3 gate. A signal with no step (a WAL blob)
// names none and keeps the legacy close.
function agyPermissionStepField(signal) {
  const step = signal?.step_index;
  return Number.isSafeInteger(step) && step >= 0 ? { agy_permission_step_index: step } : {};
}

// The request a permission_requested signal names, read by its reader from the waiting native step:
// the gated tool (`tool_type`; the agy-cli log line's `tool_label`), its target (`detail`: the file
// path, the command line, the browser host) and, for a browser site gate, the waiting sub-step. The
// hook store ignores these fields; the live feed serves them as the open gate's identity and request
// body (lib/live_turn_normalizer.js normalizeGeminiEvent). A signal that names none adds none.
function agyPermissionRequestFields(signal) {
  const tool = String(signal?.tool_type || signal?.tool_label || '').trim();
  const detail = String(signal?.detail || '').trim();
  const sub = signal?.browser_gate?.sub_step_index;
  return {
    ...(tool ? { agy_permission_tool: tool } : {}),
    ...(detail ? { agy_permission_detail: detail } : {}),
    ...(Number.isSafeInteger(sub) && sub >= 0 ? { agy_permission_sub_step_index: sub } : {}),
  };
}

function exactOneString(values) {
  const set = new Set(values.map((value) => String(value || '').trim()).filter(Boolean));
  return set.size === 1 ? [...set][0] : '';
}

function exactOneScalar(values, predicate) {
  const present = values.filter((value) => value !== undefined && value !== null);
  if (!present.length || present.some((value) => !predicate(value))) return null;
  const first = present[0];
  return present.every((value) => value === first) ? first : null;
}

function agyPermissionRowMeta(row) {
  const body = row?.body && typeof row.body === 'object' ? row.body : null;
  const payload = body?.payload && typeof body.payload === 'object' ? body.payload : null;
  const conversationId = exactOneString([
    row?.conversationId,
    row?.conversation_id,
    row?.session_id,
    body?.conversationId,
    body?.conversation_id,
    body?.session_id,
    payload?.conversationId,
    payload?.conversation_id,
    payload?.session_id,
  ]);
  const batchId = exactOneString([
    row?.agy_permission_batch_id,
    body?.agy_permission_batch_id,
  ]);
  const episodeId = exactOneString([
    row?.agy_permission_episode_id,
    body?.agy_permission_episode_id,
  ]);
  const episodeBasis = exactOneString([
    row?.agy_permission_episode_basis,
    body?.agy_permission_episode_basis,
  ]);
  const index = exactOneScalar([
    row?.agy_permission_batch_index,
    body?.agy_permission_batch_index,
  ], Number.isInteger);
  const size = exactOneScalar([
    row?.agy_permission_batch_size,
    body?.agy_permission_batch_size,
  ], (value) => Number.isInteger(value) && value > 0);
  const final = exactOneScalar([
    row?.agy_permission_batch_final,
    body?.agy_permission_batch_final,
  ], (value) => typeof value === 'boolean');
  const kind = String(row?.kind || '').trim();
  const pending = body?.agy_permission_pending;
  const permissionRow = kind === 'permission_requested'
    || kind === 'permission_granted'
    || typeof pending === 'boolean';
  return {
    conversationId, batchId, episodeId, episodeBasis, index, size, final, permissionRow,
  };
}

/**
 * Plan only complete, contiguous source-declared permission batches. No t_ms participates. A
 * missing/conflicting identity, a non-permission interloper, a broken ordinal/size/final receipt,
 * or a non-contiguous batch leaves every affected row unbatched and therefore on the strict legacy
 * one-row/one-observation path.
 */
function agyPermissionObservationPlan(events) {
  const rows = Array.isArray(events) ? events : [];
  const plan = new Map();
  let ordinal = 0;
  for (let i = 0; i < rows.length;) {
    const first = agyPermissionRowMeta(rows[i]);
    if (
      !first.permissionRow
      || !first.conversationId
      || !first.batchId
      || first.index !== 0
      || !Number.isInteger(first.size)
      || first.size < 1
    ) {
      i += 1;
      continue;
    }
    const end = i + first.size;
    if (end > rows.length) {
      i += 1;
      continue;
    }
    const metas = [];
    let valid = true;
    for (let index = i; index < end; index += 1) {
      const meta = agyPermissionRowMeta(rows[index]);
      const relative = index - i;
      if (
        !meta.permissionRow
        || !meta.conversationId
        || meta.batchId !== first.batchId
        || meta.index !== relative
        || meta.size !== first.size
        || meta.final !== (relative === first.size - 1)
      ) {
        valid = false;
        break;
      }
      metas.push(meta);
    }
    if (!valid) {
      i += 1;
      continue;
    }
    ordinal += 1;
    for (let index = i; index < end; index += 1) {
      plan.set(index, {
        batch_ordinal: ordinal,
        batch_id: first.batchId,
        batch_index: index - i,
        batch_size: first.size,
        final: index === end - 1,
        conversation_id: metas[index - i].conversationId,
        episode_id: metas[index - i].episodeId,
        episode_basis: metas[index - i].episodeBasis,
      });
    }
    i = end;
  }
  return plan;
}

/**
 * Shared production application contract. Every row is ingested in source order. For a valid
 * source batch, `observe` runs once per exact conversation after the whole batch is ingested, with
 * that conversation's final ingest result. Unbatched/invalid rows retain strict legacy behavior:
 * ingest then observe immediately.
 */
async function applyAgyPermissionObservationBatches(events, handlers = {}) {
  const rows = Array.isArray(events) ? events : [];
  const ingest = typeof handlers.ingest === 'function' ? handlers.ingest : async () => null;
  const observe = typeof handlers.observe === 'function' ? handlers.observe : async () => 0;
  const plan = agyPermissionObservationPlan(rows);
  let observed = 0;
  for (let i = 0; i < rows.length;) {
    const member = plan.get(i);
    if (!member) {
      const result = await ingest(rows[i], null);
      observed += Number(await observe(result, rows[i], null)) || 0;
      i += 1;
      continue;
    }
    const finalByConversation = new Map();
    for (let index = i; index < i + member.batch_size; index += 1) {
      const meta = plan.get(index);
      const result = await ingest(rows[index], meta);
      finalByConversation.set(meta.conversation_id, { result, row: rows[index], meta });
    }
    for (const value of finalByConversation.values()) {
      observed += Number(await observe(value.result, value.row, value.meta)) || 0;
    }
    i += member.batch_size;
  }
  return observed;
}

function agyPermissionPendingForRow(row) {
  const body = row?.body && typeof row.body === 'object' ? row.body : row;
  return typeof body?.agy_permission_pending === 'boolean'
    ? body.agy_permission_pending
    : null;
}

/**
 * Grade the two independent permission facts carried by an explicit-receipt Agy recording:
 *
 *   1. each visible driver request/answer pair names one exact source step episode; and
 *   2. the root hold is the interval union of pending state across the owned conversation tree.
 *
 * Source-identity WAL projections participate in pending-state observations but never mint a
 * second visible episode. Source batches, not timestamps, own observation boundaries. A malformed
 * explicit row engages this oracle and fails closed instead of falling back to legacy timing.
 */
function agyExplicitPermissionOracleEvidence({
  hookEvents = [],
  userSignals = [],
  rootConversationId = '',
  cascadeIds = [],
} = {}) {
  const hooks = Array.isArray(hookEvents) ? hookEvents : [];
  const users = Array.isArray(userSignals) ? userSignals : [];
  const permissionIndexes = [];
  let engaged = false;
  for (let index = 0; index < hooks.length; index += 1) {
    const meta = agyPermissionRowMeta(hooks[index]);
    if (!meta.permissionRow) continue;
    permissionIndexes.push(index);
    if (
      meta.batchId
      || hooks[index]?.agy_permission_batch_id
      || hooks[index]?.body?.agy_permission_batch_id
    ) engaged = true;
  }
  if (!engaged) {
    return {
      engaged: false,
      pass: true,
      violations: [],
      driver_episode_count: 0,
      source_episode_count: 0,
      root_hold_count: 0,
      driver_episodes: [],
      source_episodes: [],
      root_holds: [],
    };
  }

  const violations = [];
  const violation = (code, detail = {}) => violations.push({ code, ...detail });
  const plan = agyPermissionObservationPlan(hooks);
  const allowed = new Set([
    String(rootConversationId || '').trim(),
    ...(Array.isArray(cascadeIds) ? cascadeIds : []),
  ].map((value) => String(value || '').trim()).filter(Boolean));
  if (!allowed.size) {
    for (const index of permissionIndexes) {
      const conversationId = agyPermissionRowMeta(hooks[index]).conversationId;
      if (conversationId) allowed.add(conversationId);
    }
  }

  for (const index of permissionIndexes) {
    const meta = agyPermissionRowMeta(hooks[index]);
    if (!plan.has(index)) violation('permission_row_invalid_source_batch', { hook_index: index });
    if (!meta.conversationId) violation('permission_row_missing_conversation', { hook_index: index });
    if (!meta.episodeId) violation('permission_row_missing_episode', { hook_index: index });
    if (!['step_index', 'source_identity'].includes(meta.episodeBasis)) {
      violation('permission_row_invalid_episode_basis', {
        hook_index: index,
        episode_basis: meta.episodeBasis || null,
      });
    }
  }

  const sourceById = new Map();
  for (const index of permissionIndexes) {
    const meta = agyPermissionRowMeta(hooks[index]);
    if (!plan.has(index) || meta.episodeBasis !== 'step_index' || !meta.episodeId) continue;
    const pending = agyPermissionPendingForRow(hooks[index]);
    if (pending === null || !allowed.has(meta.conversationId)) continue;
    let episode = sourceById.get(meta.episodeId);
    if (!episode) {
      episode = {
        episode_id: meta.episodeId,
        conversation_id: meta.conversationId,
        request_rows: [],
        answer_rows: [],
      };
      sourceById.set(meta.episodeId, episode);
    }
    if (episode.conversation_id !== meta.conversationId) {
      violation('source_episode_conflicting_conversation', {
        episode_id: meta.episodeId,
        hook_index: index,
      });
      continue;
    }
    const row = {
      hook_index: index,
      t_ms: Number(hooks[index]?.t_ms) || 0,
      batch_id: meta.batchId,
    };
    (pending ? episode.request_rows : episode.answer_rows).push(row);
  }

  const sourceEpisodes = [...sourceById.values()].map((episode) => {
    const request = episode.request_rows[0] || null;
    const answer = episode.answer_rows[0] || null;
    const complete = episode.request_rows.length === 1
      && episode.answer_rows.length === 1
      && request.hook_index < answer.hook_index;
    if (!complete) {
      violation('source_episode_incomplete_or_duplicated', {
        episode_id: episode.episode_id,
        request_rows: episode.request_rows.length,
        answer_rows: episode.answer_rows.length,
      });
    }
    episode.request = request;
    episode.answer = answer;
    episode.complete = complete;
    episode.root_hold_index = null;
    return episode;
  }).sort((a, b) => (a.request?.hook_index ?? Infinity) - (b.request?.hook_index ?? Infinity));

  const pendingByConversation = new Map();
  const rootHolds = [];
  let openHold = null;
  const batchStarts = [...plan.entries()]
    .filter(([, meta]) => meta.batch_index === 0)
    .map(([index]) => index)
    .sort((a, b) => a - b);
  for (const start of batchStarts) {
    const first = plan.get(start);
    const finalByConversation = new Map();
    for (let index = start; index < start + first.batch_size; index += 1) {
      const meta = plan.get(index);
      const pending = agyPermissionPendingForRow(hooks[index]);
      if (!meta || pending === null || !allowed.has(meta.conversation_id)) continue;
      finalByConversation.set(meta.conversation_id, pending);
    }
    for (const [conversationId, pending] of finalByConversation) {
      pendingByConversation.set(conversationId, pending);
    }
    const active = [...pendingByConversation.entries()]
      .some(([conversationId, pending]) => allowed.has(conversationId) && pending === true);
    const finalIndex = start + first.batch_size - 1;
    const tMs = Number(hooks[finalIndex]?.t_ms) || 0;
    if (active && !openHold) {
      openHold = {
        open_t_ms: tMs,
        close_t_ms: null,
        open_batch_id: first.batch_id,
        close_batch_id: null,
      };
    } else if (!active && openHold) {
      openHold.close_t_ms = tMs;
      openHold.close_batch_id = first.batch_id;
      rootHolds.push(openHold);
      openHold = null;
    }
  }
  if (openHold) {
    rootHolds.push(openHold);
    violation('root_permission_hold_unclosed', { open_t_ms: openHold.open_t_ms });
  }

  for (const episode of sourceEpisodes) {
    if (!episode.complete) continue;
    const requestT = episode.request.t_ms;
    const answerT = episode.answer.t_ms;
    const holdIndex = rootHolds.findIndex((hold) =>
      requestT >= hold.open_t_ms
      && (hold.close_t_ms === null || answerT <= hold.close_t_ms));
    if (holdIndex < 0) {
      violation('source_episode_outside_root_hold', { episode_id: episode.episode_id });
    } else {
      episode.root_hold_index = holdIndex;
    }
  }

  const permissionUsers = users.filter((signal) =>
    ['needs_input', 'continue'].includes(String(signal?.type || ''))
    && String(signal?.gate || 'permission') === 'permission');
  const driverByOrdinal = new Map();
  for (const signal of permissionUsers) {
    const ordinal = Number(signal?.gate_ordinal);
    const key = Number.isInteger(ordinal) ? `ordinal:${ordinal}` : '';
    if (!key) {
      violation('driver_permission_missing_ordinal', { label: signal?.label || '' });
      continue;
    }
    if (!driverByOrdinal.has(key)) driverByOrdinal.set(key, { ordinal, requests: [], answers: [] });
    (signal.type === 'needs_input'
      ? driverByOrdinal.get(key).requests
      : driverByOrdinal.get(key).answers).push(signal);
  }
  const usedDriverEpisodeIds = new Set();
  const driverEpisodes = [...driverByOrdinal.values()].map((pair) => {
    const request = pair.requests[0] || null;
    const answer = pair.answers[0] || null;
    const requestId = String(request?.agy_permission_episode_id || '').trim();
    const answerId = String(answer?.agy_permission_episode_id || '').trim();
    const requestBasis = String(request?.agy_permission_episode_basis || '').trim();
    const answerBasis = String(answer?.agy_permission_episode_basis || '').trim();
    let source = null;
    if (pair.requests.length !== 1 || pair.answers.length !== 1) {
      violation('driver_episode_incomplete_or_duplicated', {
        gate_ordinal: pair.ordinal,
        request_rows: pair.requests.length,
        answer_rows: pair.answers.length,
      });
    } else if (!requestId || requestId !== answerId || requestBasis !== 'step_index'
        || answerBasis !== 'step_index') {
      violation('driver_episode_missing_or_conflicting_source_identity', {
        gate_ordinal: pair.ordinal,
        request_episode_id: requestId || null,
        answer_episode_id: answerId || null,
      });
    } else if (usedDriverEpisodeIds.has(requestId)) {
      violation('driver_episode_reused_source_identity', {
        gate_ordinal: pair.ordinal,
        episode_id: requestId,
      });
    } else {
      usedDriverEpisodeIds.add(requestId);
      source = sourceById.get(requestId) || null;
      if (!source || !source.complete) {
        violation('driver_episode_has_no_complete_source_episode', {
          gate_ordinal: pair.ordinal,
          episode_id: requestId,
        });
      } else {
        const requestConversation = String(request?.conversation_id || '').trim();
        const answerConversation = String(answer?.conversation_id || '').trim();
        if (
          requestConversation !== source.conversation_id
          || answerConversation !== source.conversation_id
        ) {
          violation('driver_episode_conflicting_conversation', {
            gate_ordinal: pair.ordinal,
            episode_id: requestId,
          });
        }
      }
    }
    return {
      gate_ordinal: pair.ordinal,
      episode_id: requestId || answerId || '',
      request,
      answer,
      source_episode: source?.episode_id || null,
      root_hold_index: source?.root_hold_index ?? null,
    };
  }).sort((a, b) => a.gate_ordinal - b.gate_ordinal);

  return {
    engaged: true,
    pass: violations.length === 0,
    violations,
    driver_episode_count: driverEpisodes.length,
    source_episode_count: sourceEpisodes.filter((episode) => episode.complete).length,
    root_hold_count: rootHolds.length,
    driver_episodes: driverEpisodes,
    source_episodes: sourceEpisodes,
    root_holds: rootHolds,
  };
}

/**
 * Gemini hook body for an agy-app cancel (matches the live applyGeminiCancelSnapshot body).
 *
 * R11-1: a DB-read cancel also carries the step facts of that read, so the hook store's
 * agy_step_high_water covers steps the hooks never named: `agy_cancel_step_index` (the cancelled
 * status-6 step, or the cancelled generation's last_step_index) and `agy_known_max_step_index` (the
 * newest step in the DB). A late copy of the cancelled turn's opening header names no more steps than
 * that and is refused even when the store never saw the turn's own hooks. Readers without step facts
 * (the CLI log, the app language-server log) send neither field.
 * @param {string} conversationId
 * @param {{ remoteHost?: string, stepIndex?: number, maxStepIndex?: number }} [opts]
 */
function agyAppCancelHookBody(conversationId, opts = {}) {
  const remoteHost = opts.remoteHost || '';
  const stepIndex = Number.isSafeInteger(opts.stepIndex) && opts.stepIndex >= 0 ? opts.stepIndex : null;
  const maxStepIndex = Number.isSafeInteger(opts.maxStepIndex) && opts.maxStepIndex >= 0 ? opts.maxStepIndex : null;
  return {
    event_name: 'Stop',
    conversationId,
    ...(remoteHost ? { remote_host: remoteHost } : {}),
    payload: { terminationReason: 'USER_CANCELED', fullyIdle: false },
    agy_cancel_hint: true,
    ...(stepIndex != null ? { agy_cancel_step_index: stepIndex } : {}),
    ...(maxStepIndex != null ? { agy_known_max_step_index: maxStepIndex } : {}),
    source_kind: 'hook',
  };
}

// The step facts a cancel signal carries (DB readers only): the cancelled step (or the cancelled
// generation's last_step_index) and the DB's newest step at that read.
function agyCancelSignalStepFacts(signal) {
  const stepIndex = Number.isSafeInteger(signal?.step_index) ? signal.step_index
    : Number.isSafeInteger(signal?.last_step_index) ? signal.last_step_index : undefined;
  const maxStepIndex = Number.isSafeInteger(signal?.max_step_index) ? signal.max_step_index : undefined;
  return { stepIndex, maxStepIndex };
}

/**
 * Map one emitted agy-app DB signal to the Gemini hook body the live server ingests.
 * Returns null for signals with no direct body (e.g. language-server stop_hook_executing).
 *
 * Permission bodies match server.js applyLocalAgyAppPermissionSignals exactly (note the
 * intentional session_id vs conversationId asymmetry the live store relies on).
 */
function agyAppSignalToGeminiHookBody(signal) {
  if (!signal || typeof signal !== 'object') return null;
  const remoteHost = signal.remoteHost || signal.remote_host || signal.source_host || '';
  switch (signal.kind) {
    case 'permission_requested':
      if (!signal.conversationId) return null;
      return {
        event_name: 'Notification',
        session_id: signal.conversationId,
        ...(remoteHost ? { remote_host: remoteHost } : {}),
        notification_type: 'ToolPermission',
        source_kind: 'hook',
        agy_permission_pending: true,
        ...agyPermissionStepField(signal),
        ...agyPermissionRequestFields(signal),
        ...agyPermissionReceiptFields(signal),
        // AGY CLI 1.5.14's pending-approvals queue line names no gate kind (a question queues too): the hook store
        // opens it as a permission only by the child's own tool at that step (lib/agy_cli_approval_queue.js).
        ...(signal.awaits_own_tool === true ? { agy_permission_awaits_own_tool: true } : {}),
      };
    case 'permission_granted':
      if (!signal.conversationId) return null;
      return {
        event_name: 'PostToolUse',
        conversationId: signal.conversationId,
        ...(remoteHost ? { remote_host: remoteHost } : {}),
        source_kind: 'hook',
        agy_permission_pending: false,
        ...agyPermissionStepField(signal),
        ...agyPermissionReceiptFields(signal),
      };
    // agy-app DB readers emit 'context_canceled_by_user'; the agy-cli log reader
    // (parseCliCancelSignals) emits the bare 'context_canceled'. Both mean the same thing.
    case 'context_canceled':
    case 'context_canceled_by_user':
    case 'cancel_in_progress':
      if (!signal.conversationId) return null;
      return agyAppCancelHookBody(signal.conversationId, { remoteHost, ...agyCancelSignalStepFacts(signal) });
    default:
      return null;
  }
}

/**
 * A capture-side poller that mirrors the server's agy-app DB poll loop, but instead of
 * applying signals it hands each synthesized Gemini hook body to `onEvent`.
 *
 * Owns the same stateful reader cursors the server keeps, and reads in the same order
 * (DB permission, cancel, language-server cancel) so the emitted timeline matches live
 * behavior.
 *
 * `conversationsDir` (optional) reads another store with the app schema (the operator-captured
 * agy-ide frontend's ~/.gemini/antigravity-ide); `languageServerLog: false` skips Antigravity.app's
 * language_server.log, which never carries a non-app frontend's turns. Both default to the app
 * behavior.
 *
 * @param {{ onEvent: (body: object, signal: object) => (void|Promise<void>), homeDir?: string,
 *           logPath?: string, sinceMs?: number, conversationsDir?: string,
 *           languageServerLog?: boolean }} options
 */
function createAgyAppSignalPoller(options = {}) {
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
  const homeDir = options.homeDir;
  const conversationsDir = typeof options.conversationsDir === 'string' && options.conversationsDir.trim()
    ? options.conversationsDir.trim()
    : undefined;
  const readLanguageServerLog = options.languageServerLog !== false;
  const cancelState = new Map();
  const permissionState = new Map();
  const languageServerCancelState = {};
  // Baseline so we only emit cancel signals that appear after capture starts (mirrors the
  // server using Date.now() at construction for the cancel since-cursor).
  const sinceMs = Number.isFinite(options.sinceMs) ? options.sinceMs : Date.now();

  const emit = async (signal) => {
    const body = agyAppSignalToGeminiHookBody(signal);
    if (body) await onEvent(body, signal);
  };

  async function pollOnce() {
    try {
      const out = await readLocalAgyAppPermissionSignals(permissionState, { homeDir, sinceMs, conversationsDir });
      // Preserve the reader's authoritative order in the capture. In particular, a same-poll
      // WAL observation followed by its SQLite row must not race two appendFile promises and land
      // reversed in the recording.
      for (const signal of out.events || []) await emit(signal);
    } catch {
      // keep polling despite app DB read errors
    }
    try {
      const out = await readLocalAgyAppCancelSignals(cancelState, { homeDir, sinceMs, conversationsDir });
      for (const signal of out.events || []) await emit(signal);
    } catch {
      // keep polling despite transient app cancel DB/WAL read errors
    }
    if (!readLanguageServerLog) return;
    try {
      const out = await readLocalAgyAppLanguageServerCancelSignals(languageServerCancelState, {
        logPath: options.logPath,
      });
      for (const signal of out.events || []) await emit(signal);
    } catch {
      // keep polling despite language-server cancel read errors
    }
  }

  return { pollOnce };
}

module.exports = {
  agyAppSignalToGeminiHookBody,
  agyAppCancelHookBody,
  agyCancelSignalStepFacts,
  createAgyAppSignalPoller,
  agyPermissionRowMeta,
  agyPermissionObservationPlan,
  applyAgyPermissionObservationBatches,
  agyExplicitPermissionOracleEvidence,
};
