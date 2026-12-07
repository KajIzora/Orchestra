'use strict';

// A native user-facing task.md is an artifact, not a shell/scheduler task.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { fileURLToPath } = require('node:url');
const { agyLocalWatchFrontendKind } = require('./agy_frontend');
const { agyWatchLinkEpoch } = require('./agy_background_tasks');

const SOURCE = 'agy-native-task-artifact';
const MAX_FILE_BYTES = 64 * 1024;
const MAX_ITEMS = 1000;
const MAX_STEPS = 512;
const CLOCK_SKEW_MS = 2000;
const MAX_RECEIPT_AGE_MS = 10000;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const SHA = /^[a-f0-9]{64}$/;
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const time = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(v)
  && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null;

function artifactPath(expected) {
  if (!['agy-app', 'agy-plugin'].includes(expected?.frontend) || expected.source !== 'local' || expected.host || expected.remote_host
    || !UUID.test(expected.session_id || '')) return null;
  const root = expected.brain_root || path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0')
    || !path.resolve(root).endsWith(path.join('.gemini', 'antigravity', 'brain'))) return null;
  return path.join(path.resolve(root), expected.session_id, 'task.md');
}

function nativeFileUri(uri, expectedPath) {
  try {
    const u = new URL(uri);
    return u.protocol === 'file:' && !u.host && !u.search && !u.hash
      && fileURLToPath(u) === expectedPath;
  } catch (_) { return false; }
}

function ownStep(step, index, trajectory) {
  const m = step?.metadata, info = m?.sourceTrajectoryStepInfo;
  return m && info && info.cascadeId === trajectory.cascadeId && info.trajectoryId === trajectory.trajectoryId
    && (info.stepIndex === undefined ? index === 0 : info.stepIndex === index)
    && !step.invalid_attribution && !m.invalid_attribution;
}

/** Metadata only: admit a successful native artifact write in the exact current query: the user's own execution or
 * a SYSTEM_MESSAGE wake-up that continues the same turn (no later USER_INPUT; lib/agy_native_information.js
 * agyNativeSameTurnWakeUps: this conversation's own contiguous execution on the query's model, W79). */
function projectAgyNativeTodoAdmission(response, expected) {
  const target = artifactPath(expected);
  // The SSH transport exports a closed metadata-only trajectory. Keep that
  // boundary in the pure projector too; a foreign optional source field must
  // not disappear merely because the required IDs agree.
  if (expected?.source === 'ssh') return null;
  if (!target || (!UUID.test(expected.native_query_id || '')
    && !Number.isInteger(expected.native_user_step_index) && !Number.isInteger(expected.native_invocation_cursor)
    && expected.retained_snapshot !== true)) return null;
  if (expected.native_query_id !== undefined && !UUID.test(expected.native_query_id || '')) return null;
  if (expected.native_user_step_index !== undefined
    && (!Number.isInteger(expected.native_user_step_index) || expected.native_user_step_index < 0)) return null;
  const cursor = expected.native_invocation_cursor;
  if (cursor !== undefined && (!Number.isInteger(cursor) || cursor < 1
    || !Number.isInteger(expected.native_invocation_num) || expected.native_invocation_num < 0)) return null;
  if (cursor === undefined && expected.native_invocation_num !== undefined) return null;
  const t = response?.trajectory;
  if (!t || !Array.isArray(t.steps) || !t.steps.length || t.steps.length > MAX_STEPS
    || response.numTotalSteps !== t.steps.length) return null;
  const identity = require('./agy_native_information').projectAgyNativeAppIdentity(response, expected);
  if (!identity) return null;
  let userIndex = -1;
  for (let i = 0; i < t.steps.length; i++) if (t.steps[i]?.type === 'CORTEX_STEP_TYPE_USER_INPUT') userIndex = i;
  const userAt = time(identity.native_query_at);
  if (expected.frontend === 'agy-plugin') {
    // Source22 also describes children. The native root, opening USER and both
    // workspace declarations must independently name this exact watched root.
    const workspace = expected.workspace_path, metadata = t.metadata;
    const ownWorkspace = list => Array.isArray(list) && list.length === 1 && nativeFileUri(list[0], workspace);
    if (typeof workspace !== 'string' || !path.isAbsolute(workspace) || path.normalize(workspace) !== workspace
      || metadata?.rootConversationId !== expected.session_id
      || metadata.parentConversationId || metadata.parentTrajectoryId
      || t.steps[0]?.type !== 'CORTEX_STEP_TYPE_USER_INPUT'
      || t.steps[0]?.metadata?.source !== 'CORTEX_STEP_SOURCE_USER_EXPLICIT'
      || t.steps[userIndex]?.metadata?.source !== 'CORTEX_STEP_SOURCE_USER_EXPLICIT'
      || !ownWorkspace(metadata.workspaceUris)
      || !ownWorkspace(metadata.workspaces?.map(w => w?.workspaceFolderAbsoluteUri))) return null;
  }
  if (userAt == null || !ownStep(t.steps[userIndex], userIndex, t)
    || expected.native_user_step_index !== undefined && expected.native_user_step_index !== userIndex
    || Number.isFinite(expected.query_started_at_ms) && userAt < expected.query_started_at_ms - CLOCK_SKEW_MS) return null;

  // The SYSTEM_MESSAGE-opened executions continuing this turn (empty when none follows or the rest of the turn is not
  // this conversation's own continuation on the query's model).
  let turnWakeUps = null;
  const wakeUps = () => turnWakeUps || (turnWakeUps = require('./agy_native_information')
    .agyNativeSameTurnWakeUps(t, userIndex, identity.native_query_id, identity.native_model_alias).wakeUps || new Set());
  const ownExecution = execution => execution === identity.native_query_id || wakeUps().has(execution);

  let invocationBinding = {};
  if (cursor !== undefined) {
    // Native initialNumSteps is the step COUNT before this invocation, not
    // the index of its USER_INPUT. Resolve that USER from native steps, then
    // match the exact generator's first step and the invocation ordinal of
    // the invocation's own execution. The user's query numbers its invocations
    // from 0; a SYSTEM_MESSAGE wake-up of the same turn opens its own execution
    // and numbers them from 0 again (W79). The language server inserts such a
    // SYSTEM_MESSAGE at the invocation cursor, before the invocation's planner
    // response: agy-app-v2-01's wake-up invocation 0 at 5 is SYSTEM_MESSAGE 5,
    // generator [6]; app-picker-si-B01's parent invocation 4 at 9 is its own
    // execution's SYSTEM_MESSAGE 9, generator [10].
    // The language server writes a generator's row when its generation ends, so while the hook's invocation is still
    // generating the read holds the steps before it, and perhaps its own first steps, but not its generator: that
    // invocation is pending. A pending invocation of this turn admits the turn's writes so far, each still bound to
    // its own written generator (a write of the pending invocation has none yet and refuses), W79.
    if (cursor > t.steps.length) return null; // the read predates the hook's invocation
    let cursorUser = -1;
    for (let i = 0; i < cursor; i++) if (t.steps[i]?.type === 'CORTEX_STEP_TYPE_USER_INPUT') cursorUser = i;
    if (cursorUser !== userIndex) return null;
    // An execution's written generators after the turn's USER_INPUT, each a run of its own steps after the
    // previous one's (null when any is not); `end` is the last written step (the USER_INPUT when none is).
    const writtenGenerators = execution => {
      const generators = t.generatorMetadata.filter(g => g.executionId === execution);
      let previousEnd = userIndex;
      for (const g of generators) {
        if (!Array.isArray(g.stepIndices) || !g.stepIndices.length
          || g.stepIndices.some((index, j) => !Number.isInteger(index) || index <= userIndex || index >= t.steps.length
            || j > 0 && index <= g.stepIndices[j - 1] || !ownStep(t.steps[index], index, t)
            || t.steps[index].metadata.executionId !== execution)
          || g.stepIndices[0] <= previousEnd) return null;
        previousEnd = g.stepIndices.at(-1);
      }
      return { generators, end: previousEnd };
    };
    let pending = cursor === t.steps.length; // nothing of the invocation written yet
    // R49-2: with nothing written, the invocation's execution is not known yet, but its ordinal still has to be
    // one it can have: 0 opens a new execution (a same-turn SYSTEM_MESSAGE wake-up, or the query's first
    // invocation); any other ordinal must be the next invocation of an execution this turn already owns, its
    // written generators valid and ending before the cursor.
    if (pending && expected.native_invocation_num !== 0
      && ![identity.native_query_id, ...wakeUps()].some(execution => {
        const own = writtenGenerators(execution);
        return own && own.generators.length === expected.native_invocation_num && own.end < cursor;
      })) return null;
    if (!pending) {
      const execution = t.steps[cursor]?.metadata?.executionId;
      if (!ownExecution(execution)) return null;
      const own = writtenGenerators(execution);
      if (!own) return null;
      const { generators, end: previousEnd } = own;
      const generator = generators[expected.native_invocation_num], first = generator?.stepIndices[0];
      if (generator) {
        if (first < cursor || t.steps.slice(cursor, first).some((step, k) => step?.type !== 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE'
            || step.metadata?.executionId !== execution || !ownStep(step, cursor + k, t))
          || generator.chatModel?.model !== identity.native_model_alias
          || generator.plannerConfig?.modelName && generator.plannerConfig.modelName !== identity.native_model_id) return null;
      } else {
        // Only the execution's next invocation, after its last written generator, with every step from the cursor on
        // its own.
        if (expected.native_invocation_num !== generators.length || previousEnd >= cursor
          || t.steps.slice(cursor).some((step, k) => step?.metadata?.executionId !== execution || !ownStep(step, cursor + k, t))) return null;
        pending = true;
      }
    }
    invocationBinding = { native_invocation_cursor: cursor, native_invocation_num: expected.native_invocation_num,
      ...(pending ? { native_invocation_pending: true } : {}) };
  }

  const writes = [];
  let userFacingOrigin = false;
  for (let i = 0; i < t.steps.length; i++) {
    const step = t.steps[i], c = step?.codeAction, m = step?.metadata;
    if (step?.type !== 'CORTEX_STEP_TYPE_CODE_ACTION') continue;
    const create = c?.actionSpec?.createFile;
    const edit = c?.actionSpec?.command;
    const uri = create?.path?.absoluteUri || edit?.file?.absoluteUri;
    if (!nativeFileUri(uri, target)) continue;
    // A path mentioned in prose or a failed attempted write is not admission.
    if (!ownStep(step, i, t) || step.status !== 'CORTEX_STEP_STATUS_DONE' || c.isArtifactFile !== true
      || !nativeFileUri(c.actionResult?.edit?.absoluteUri, target) || step.errorDetails || c.actionResult?.error) return null;
    const started = time(m.createdAt), completed = time(m.completedAt);
    if (started == null || completed == null || completed < started) return null;
    if (create) {
      if (c.artifactMetadata?.userFacing !== true || time(c.artifactMetadata.updatedAt) == null) return null;
      userFacingOrigin = true;
    } else if (!edit?.isEdit || !userFacingOrigin) return null;
    if (!userFacingOrigin || i <= userIndex || !ownExecution(m.executionId)) continue;
    if (started < userAt || m.generatorModel !== identity.native_model_alias) return null;
    const memberships = t.generatorMetadata.map((generator, index) => ({ generator, index }))
      .filter(({ generator }) => generator.executionId === m.executionId && generator.stepIndices?.includes(i));
    // Index zero may be omitted by native protobuf JSON. Exact unique native
    // step membership still establishes the generator; no time/name-only join.
    const generatorIndex = m.sourceTrajectoryStepInfo.metadataIndex;
    if (memberships.length !== 1 || generatorIndex !== undefined && generatorIndex !== memberships[0].index) return null;
    const generator = memberships[0].generator;
    if (generator.chatModel?.model !== identity.native_model_alias
      || generator.plannerConfig?.modelName && generator.plannerConfig.modelName !== identity.native_model_id) return null;
    const statedAt = create ? time(c.artifactMetadata.updatedAt) : completed;
    if (statedAt < started - CLOCK_SKEW_MS || statedAt > completed + CLOCK_SKEW_MS) return null;
    writes.push({ native_step_index: i, native_started_at_ms: started, native_write_at_ms: statedAt,
      native_write_at: create ? c.artifactMetadata.updatedAt : m.completedAt, native_completed_at_ms: completed });
  }
  if (!writes.length) return null;
  return { ...identity, ...invocationBinding, native_user_step_index: userIndex, artifact_path: target,
    ...(expected.frontend === 'agy-plugin' ? { workspace_path: expected.workspace_path } : {}),
    artifact_origin: 'native-user-facing-task.md', source: identity.source, native_todo_source: SOURCE, writes };
}

/** Markdown list boxes outside fenced examples. Only a native slash means active. */
function taskArtifactSummary(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_FILE_BYTES) return null;
  let fence = null, total = 0, done = 0, active = '';
  for (const line of text.split(/\r?\n/)) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (marker) {
      if (!fence) fence = { char: marker[1][0], length: marker[1].length };
      else if (marker[1][0] === fence.char && marker[1].length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;
    const m = /^\s{0,12}[-*+]\s+\[([ xX/])\]\s+(\S.*)$/.exec(line);
    if (!m) continue;
    if (++total > MAX_ITEMS) return null;
    if (m[1].toLowerCase() === 'x') done++;
    if (m[1] === '/' && !active) active = m[2].replace(/\s+/g, ' ').trim().slice(0, 160);
  }
  return { total, done, ...(active ? { active } : {}) };
}

/** Exact owned observed bytes must match an admitted native write clock. */
function projectAgyNativeTodoReceipt(admission, receipt) {
  if (!admission || admission.native_todo_source !== SOURCE || !receipt
    || admission.source === 'ssh' || receipt.source !== 'local' || receipt.host || receipt.remote_host
    || receipt.path !== admission.artifact_path
    || typeof receipt.content !== 'string' || !SHA.test(receipt.sha256 || '')
    || hash(Buffer.from(receipt.content)) !== receipt.sha256 || !Number.isFinite(receipt.native_mtime_ms)) return null;
  const observed = Number.isFinite(receipt.observed_at_ms) ? receipt.observed_at_ms : time(receipt.observed_at);
  if (observed == null || receipt.native_mtime_ms > observed + CLOCK_SKEW_MS) return null;
  const eligible = admission.writes.filter(w => w.native_started_at_ms <= observed + 1);
  const writer = eligible.at(-1);
  // Do not find an older matching write if a newer current-query write superseded it.
  if (!writer || receipt.native_mtime_ms < writer.native_started_at_ms - 1
    || Math.abs(writer.native_write_at_ms - receipt.native_mtime_ms) > CLOCK_SKEW_MS) return null;
  const summary = taskArtifactSummary(receipt.content);
  if (!summary) return null;
  return { ...summary, native_todo_source: SOURCE, native_todo_query_id: admission.native_query_id,
    native_todo_cid: admission.session_id, native_todo_step_index: writer.native_step_index,
    native_todo_content_sha256: receipt.sha256, native_todo_stated_at: writer.native_write_at };
}

async function readNativeTaskArtifact(admission, { now = Date.now } = {}) {
  if (admission?.source !== 'local') return null; // SSH files use the separate authenticated transport.
  const file = admission?.artifact_path;
  if (!file || file !== artifactPath({ ...admission, brain_root: path.dirname(path.dirname(file)) })) return null;
  let handle;
  try {
    // Reject symlinks in every component, including the configured brain root.
    const parsed = path.parse(file); let component = parsed.root;
    for (const part of file.slice(parsed.root.length).split(path.sep)) {
      component = path.join(component, part);
      const stat = await fs.promises.lstat(component);
      if (stat.isSymbolicLink() || (component !== file && !stat.isDirectory())) return null;
    }
    const before = await fs.promises.lstat(file, { bigint: true });
    if (!before.isFile() || before.size > BigInt(MAX_FILE_BYTES)) return null;
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const opened = await handle.stat({ bigint: true });
    const same = (a, b) => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(k => a[k] === b[k]);
    if (!same(before, opened)) return null;
    const bytes = Buffer.alloc(MAX_FILE_BYTES + 1);
    const result = await handle.read(bytes, 0, bytes.length, 0);
    if (result.bytesRead > MAX_FILE_BYTES || BigInt(result.bytesRead) !== opened.size) return null;
    if (!same(opened, await handle.stat({ bigint: true })) || !same(opened, await fs.promises.lstat(file, { bigint: true }))) return null;
    const value = bytes.subarray(0, result.bytesRead), content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value);
    return { path: file, source: 'local', content, sha256: hash(value), native_mtime_ms: Number(opened.mtimeNs) / 1e6,
      observed_at_ms: now() };
  } catch (_) { return null; } finally { await handle?.close().catch(() => {}); }
}

function createAgyNativeTodoAdapter(options = {}) {
  const { ring, getSnapshot, now = Date.now } = options;
  const frontend = options.frontend || 'agy-app';
  if (!['agy-app', 'agy-plugin'].includes(frontend)) throw new Error('unsupported AGY native TODO frontend');
  const kind = frontend === 'agy-plugin' ? 'plugin' : 'app';
  let observationSequence = 0;
  const states = new Map();
  const ttl = Number.isFinite(options.ttlMs) && options.ttlMs >= 0 ? Math.min(options.ttlMs, 60000) : 2000;
  const maxTasks = Number.isInteger(options.maxTasks) && options.maxTasks > 0 ? Math.min(options.maxTasks, 1000) : 100;
  const enabled = () => (typeof options.enabled === 'function' ? options.enabled() : options.enabled !== false)
    && !/^(0|false|off)$/i.test(process.env.ORCHESTRA_LIVEFEED_AGY_TODO || '');
  const brain = options.brainRoot || path.join(options.homeDir || os.homedir(), '.gemini', 'antigravity', 'brain');
  // The link, keyed on its epoch (lib/agy_background_tasks.js agyWatchLinkEpoch): a Done -> Working or gate re-arm of the
  // same watch moves linked_at but is the same link, so the checklist is not cleared and re-read at the re-arm (it
  // blanked until the next read); a new link (a fresh watch) still starts empty.
  const binding = wt => JSON.stringify([wt?.kind, wt?.provider, wt?.surface, wt?.source, wt?.host, wt?.remote_host,
    wt?.session_id, wt?.transcript_path, agyWatchLinkEpoch(wt), wt?.model]);
  function scope(wt) {
    // Resolve the explicit adapter frontend from the data root and native DB
    // source. The app and plugin share a brain directory; neither borrows the other.
    if (wt?.kind !== 'ide_agent' || !['gemini', 'gemini_cli'].includes(wt.provider) || wt.source !== 'local'
      || wt.host || wt.remote_host || !UUID.test(wt.session_id || '') || agyLocalWatchFrontendKind(wt) !== kind) return null;
    let snap;
    try { snap = getSnapshot?.(wt); } catch (_) { return null; }
    if (!snap) return null;
    // The exact hook generation must agree with this adapter's frontend.
    if (typeof snap.agy_agent_kind === 'string' && snap.agy_agent_kind !== kind) return null;
    if (snap.session_id !== wt.session_id || snap.host || snap.remote_host || snap.invalid_attribution
      || snap.source !== undefined && snap.source !== 'local' || snap.source_kind === 'scan' || snap.event_source_kind === 'scan'
      || snap.conversation_id !== undefined && snap.conversation_id !== wt.session_id
      || !Number.isInteger(snap.agy_initial_num_steps) || snap.agy_initial_num_steps < 1
      || !Number.isInteger(snap.agy_invocation_num) || snap.agy_invocation_num < 0
      || !['PreInvocation', 'PostInvocation', 'Stop', 'PreToolUse', 'PostToolUse'].includes(snap.event_name)) return null;
    if (frontend === 'agy-plugin') {
      const workspace = snap.workspace_path;
      if (typeof options.getProducerReceipt !== 'function' || !options.getProducerReceipt(wt)
        || !['plugin', 'agy-plugin', 'agy_plugin'].includes(wt.surface)
        || wt.transcriptPath !== undefined && wt.transcriptPath !== wt.transcript_path
        || typeof workspace !== 'string' || !path.isAbsolute(workspace) || path.normalize(workspace) !== workspace
        || ['workspace_path', 'workspacePath'].some(k => wt[k] !== undefined && wt[k] !== workspace)
        || ['host', 'remote_host', 'remoteHost', 'hostId', 'host_id', 'parent_thread_id', 'parentThreadId', 'parent_conversation_id', 'parentConversationId', 'parent_session_id', 'subagent_path', 'subagentPath'].some(k => wt[k] || snap[k])
        || ['isSubagent', 'is_subagent'].some(k => [wt, snap].some(v => v[k] !== undefined && v[k] !== false))
        || ['execution_mode', 'executionMode'].some(k => [wt, snap].some(v => v[k] && v[k] !== 'local'))
        || ['thread_source', 'threadSource', 'role'].some(k => [wt, snap].some(v => v[k] && !['root', 'user'].includes(v[k])))
        || snap.workspacePath !== undefined && snap.workspacePath !== workspace
        || ['conversationId', 'conversation_id', 'sessionId', 'thread_id', 'threadId'].some(k => [wt, snap].some(v => v[k] !== undefined && v[k] !== wt.session_id))) return null;
    }
    return { frontend, source: 'local', session_id: wt.session_id, brain_root: brain,
      ...(frontend === 'agy-plugin' ? { workspace_path: snap.workspace_path } : {}),
      native_invocation_cursor: snap.agy_initial_num_steps, native_invocation_num: snap.agy_invocation_num,
      hook_source_epoch: JSON.stringify([snap.agy_invocation_num, snap.agy_last_fresh_generation_at]), ...(wt.model ? { native_model_id: wt.model } : {}) };
  }
  function clear(id, state) {
    if (!state?.projection || ring.ensure(id) !== state.entry || ring.snapshot(id, null).turn_id !== state.turn) return;
    const latest = [...(ring.snapshot(id, null).events || [])].reverse().find(e => !e.agent_id && (e.kind === 'todo' || e.native_todo_cleared));
    if (latest?.kind === 'todo' && latest.native_todo_source === SOURCE
      && latest.native_todo_query_id === state.projection.native_todo_query_id
      && latest.native_todo_content_sha256 === state.projection.native_todo_content_sha256) ring.append(id, [{ kind: 'meta',
        native_todo_cleared: true, native_todo_source: SOURCE, native_todo_query_id: state.projection.native_todo_query_id,
        todo_observation_seq: ++observationSequence }]);
    state.projection = null; state.lastProjection = '';
  }
  function drop(taskId) { const id = String(taskId || ''); clear(id, states.get(id)); states.delete(id); }
  async function pump(taskId, wt) {
    const id = String(taskId || '');
    if (!id || !ring) return false;
    const expected = scope(wt);
    if (!enabled() || !expected) { drop(id); return false; }
    const key = binding(wt), entry = ring.ensure(id), turn = ring.snapshot(id, null).turn_id;
    const scopeKey = JSON.stringify(expected);
    let state = states.get(id);
    if (!state || state.key !== key || state.entry !== entry || state.turn !== turn || state.scopeKey !== scopeKey) {
      // W79: a new hook invocation (cursor, ordinal or epoch) of the same watch, ring entry and turn keeps the served
      // checklist until that invocation's own read decides: the same projection appends nothing, anything else
      // replaces or clears it. Any other change clears at once.
      const previous = state, same = !!previous && previous.key === key && previous.entry === entry && previous.turn === turn;
      if (!same) clear(id, previous);
      state = { key, entry, turn, scopeKey, last: -Infinity, pending: false, projection: same ? previous.projection : null,
        lastProjection: same ? previous.lastProjection : '' };
      states.set(id, state);
    }
    while (states.size > maxTasks) drop(states.keys().next().value);
    if (state.pending || now() - state.last < ttl) return false;
    state.pending = true; state.last = now();
    const producerReceipt = frontend === 'agy-plugin' ? options.getProducerReceipt(wt) : null;
    let owner = null;
    const current = () => enabled() && states.get(id) === state && binding(wt) === key && ring.ensure(id) === entry
      && ring.snapshot(id, null).turn_id === turn && JSON.stringify(scope(wt)) === scopeKey
      && (frontend !== 'agy-plugin' || options.getProducerReceipt(wt) === producerReceipt
        && (!owner || owner.validateProducer?.() === true));
    try {
      const read = options.readAdmission || (async (_watch, identity) => {
        const account = require('./live_feed_stats/agy_account');
        owner = await (options.discoverOwner || (frontend === 'agy-plugin' ? account.discoverLocalPluginOwner : account.discoverLocalAppOwner))(
          { watch: _watch, producerReceipt, requireProducer: frontend === 'agy-plugin' });
        if (!current() || frontend === 'agy-plugin' && (owner?.frontend !== frontend || owner.validateProducer?.() !== true)) return null;
        return owner && require('./agy_native_information').readAgyNativeAppInformation(owner, { ...identity, todo_artifact: true });
      });
      const snapshot = await read({ ...wt }, { ...expected });
      if (!current()) { if (states.get(id) === state) clear(id, state); return false; }
      if (snapshot?.source !== 'local' || snapshot.host || snapshot.remote_host
        || (snapshot.frontend || 'agy-app') !== frontend || !SHA.test(snapshot.source_binding_sha256 || '')
        || !Number.isInteger(snapshot.native_pid) || snapshot.native_pid < 1 || !Number.isInteger(snapshot.native_port)
        || snapshot.native_port < 1 || snapshot.native_port > 65535 || !Number.isFinite(snapshot.acquired_at_ms)
        || snapshot.acquired_at_ms > now() + CLOCK_SKEW_MS || now() - snapshot.acquired_at_ms > MAX_RECEIPT_AGE_MS) { clear(id, state); return false; }
      const admission = snapshot?.todo_artifact_admission;
      if (!admission || admission.frontend !== frontend || admission.source !== 'local' || admission.host || admission.remote_host
        || frontend === 'agy-plugin' && admission.workspace_path !== expected.workspace_path
        || admission.artifact_path !== artifactPath(expected) || !UUID.test(admission.native_query_id || '')
        || admission.session_id !== expected.session_id || admission.native_invocation_cursor !== expected.native_invocation_cursor
        || admission.native_invocation_num !== expected.native_invocation_num
        || expected.native_model_id && admission.native_model_id !== expected.native_model_id) { clear(id, state); return false; }
      const receipt = await (options.readArtifact || (value => readNativeTaskArtifact(value, { now })))(admission);
      if (!current()) { if (states.get(id) === state) clear(id, state); return false; }
      const observed = Number.isFinite(receipt?.observed_at_ms) ? receipt.observed_at_ms : time(receipt?.observed_at);
      if (observed == null || now() - observed > MAX_RECEIPT_AGE_MS || observed > now() + CLOCK_SKEW_MS
        || observed < snapshot.acquired_at_ms - 1) { clear(id, state); return false; }
      const projection = projectAgyNativeTodoReceipt(admission, receipt);
      if (!projection || !projection.total) { clear(id, state); return false; }
      const stamp = JSON.stringify(projection);
      if (stamp !== state.lastProjection) {
        ring.append(id, [{ kind: 'todo', ...projection, todo_observation_seq: ++observationSequence, abs_ms: Date.parse(projection.native_todo_stated_at) }]); state.lastProjection = stamp;
      }
      state.projection = projection;
      return true;
    } catch (_) { if (current()) clear(id, state); return false; }
    finally { state.pending = false; }
  }
  return { pump, drop };
}

module.exports = { SOURCE, MAX_FILE_BYTES, MAX_ITEMS, CLOCK_SKEW_MS, MAX_RECEIPT_AGE_MS, artifactPath,
  projectAgyNativeTodoAdmission, taskArtifactSummary, projectAgyNativeTodoReceipt,
  readNativeTaskArtifact, createAgyNativeTodoAdapter };
