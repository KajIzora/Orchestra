'use strict';

// The local function collector's turn IDs, transcript user UUIDs and prompt IDs
// are different namespaces. The independent source supplies the latter two; a
// turn.start/complete pair supplies the former and must agree on the prompt digest.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const HASH = /^[a-f0-9]{64}$/;
const GUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const text = value => typeof value === 'string' && value.length > 0 && value.trim() === value;
const positive = value => Number.isSafeInteger(value) && value > 0;
const absolute = value => text(value) && path.isAbsolute(value) && !/[\0\r\n]/.test(value);
const SOURCE = 'claude-desktop-function-hook-context-observed';
const SDK_USAGE = 'claude-desktop-function-hook-session-usage';
const TOKEN_KEYS = Object.freeze(['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']);
const RATE_WINDOWS = Object.freeze({ five_hour: 300, seven_day: 10080 });
const utc = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(Date.parse(value)).toISOString() === value;
const nonnegative = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function compareVersions(left, right) {
  const a = VERSION.exec(left || '')?.slice(1).map(Number);
  const b = VERSION.exec(right || '')?.slice(1).map(Number);
  if (![a, b].every(parts => parts?.every(Number.isSafeInteger))) return NaN;
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function readOwnedNativeFile(file, maxBytes) {
  if (!absolute(file) || !positive(maxBytes) || fs.realpathSync(file) !== file) return null;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.uid !== process.getuid() || before.mode & 0o022
      || before.size === 0 || before.size > maxBytes) return null;
    const bytes = fs.readFileSync(fd), after = fs.fstatSync(fd);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
      || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs
      || bytes.length !== after.size || !Buffer.from(bytes.toString('utf8')).equals(bytes)) return null;
    return { bytes, sha256: sha(bytes), identity: `${before.dev}:${before.ino}` };
  } finally { fs.closeSync(fd); }
}

// Call only for an independently selected Desktop session and its exact SDK
// transcript. No directory scan, transcript body retention or credential source.
function readClaudeDesktopContextSource({ sessionPath, transcriptPath, desktopSessionId,
  sdkSessionId, cwd, nativeVersion, nowMs, maxTranscriptBytes = 16 * 1024 * 1024 } = {}) {
  try {
    if (!text(desktopSessionId) || !GUID.test(sdkSessionId) || !absolute(cwd) || !text(nativeVersion)
      || !Number.isFinite(nowMs) || !positive(maxTranscriptBytes) || maxTranscriptBytes > 32 * 1024 * 1024
      || path.basename(sessionPath || '') !== desktopSessionId + '.json'
      || path.basename(transcriptPath || '') !== sdkSessionId + '.jsonl') return null;
    const session = readOwnedNativeFile(sessionPath, 1024 * 1024);
    const transcript = readOwnedNativeFile(transcriptPath, maxTranscriptBytes);
    if (!session || !transcript || transcript.bytes.at(-1) !== 10) return null;
    const metadata = JSON.parse(session.bytes);
    if (metadata.sessionId !== desktopSessionId || metadata.cliSessionId !== sdkSessionId
      || metadata.cwd !== cwd || !absolute(metadata.originCwd) || !text(metadata.model) || metadata.isArchived === true
      || !Number.isFinite(metadata.createdAt) || metadata.createdAt > nowMs
      || !Number.isFinite(metadata.lastActivityAt) || metadata.lastActivityAt > nowMs) return null;
    let user = null, assistant = null;
    // Retained older SDK rows can establish history only. The current process
    // must own every row of the candidate query.
    let version = null, historicalAt = -Infinity;
    const currentAncestry = new Set(), parentByUuid = new Map();
    let ignoredCallback = new Set();
    for (const line of transcript.bytes.toString('utf8').split('\n')) {
      if (!line) continue;
      const row = JSON.parse(line);
      if (row.isSidechain === true || row.parent_tool_use_id != null || row.parent_agent_id != null
        || row.agentId != null || row.agent_id != null || row.teamName != null
        || !['user', 'assistant', 'attachment', 'system', 'progress'].includes(row.type)) continue;
      if (row.sessionId !== sdkSessionId || (row.session_id != null && row.session_id !== sdkSessionId)
        || row.cwd !== cwd || (row.parent_uuid != null && row.parent_uuid !== row.parentUuid)) return null;
      const relativeVersion = compareVersions(row.version, nativeVersion);
      const at = Date.parse(row.timestamp);
      if (!Number.isFinite(relativeVersion) || relativeVersion > 0
        || version !== null && compareVersions(row.version, version) < 0
        || !Number.isFinite(at) || at > nowMs) return null;
      version = row.version;
      if (GUID.test(row.uuid)) {
        const identity = JSON.stringify([row.type, row.parentUuid ?? null]);
        if (row.parentUuid === row.uuid || parentByUuid.has(row.uuid) && parentByUuid.get(row.uuid) !== identity) return null;
        parentByUuid.set(row.uuid, identity);
      }
      if (relativeVersion < 0) {
        historicalAt = Math.max(historicalAt, at);
        continue;
      }
      // Only the typed native record establishes a local-command barrier.
      if (row.type === 'system' && row.subtype === 'local_command') {
        const command = row.commandRun;
        if (row.isMeta !== false || !command || typeof command !== 'object' || Array.isArray(command)
          || Object.keys(command).sort().join(',') !== 'args,command'
          || typeof command.command !== 'string' || !command.command
          || typeof command.args !== 'string') return null;
        user = assistant = null; currentAncestry.clear(); continue;
      }
      const content = row.message?.content;
      const ownUser = row.type === 'user' && row.isMeta !== true && row.isVirtual !== true
        && row.message?.role === 'user' && GUID.test(row.uuid)
        && !(Array.isArray(content) && content.some(block => block?.type === 'tool_result'));
      // A native task callback is its own query. Its descendants must not
      // contribute usage or invalidate a later human query that follows it.
      if (ownUser && row.origin?.kind === 'task-notification') {
        if (row.promptSource !== 'system' || row.turnOrigin !== 'task_notification'
          || typeof content !== 'string' || !/^<task-notification(?:\s|>)/.test(content)) return null;
        user = assistant = null; currentAncestry.clear();
        ignoredCallback = new Set([row.uuid]);
        continue;
      }
      if (!ownUser && GUID.test(row.uuid) && ignoredCallback.has(row.parentUuid)) {
        ignoredCallback.add(row.uuid);
        continue;
      }
      const linked = user && GUID.test(row.uuid) && GUID.test(row.parentUuid) && currentAncestry.has(row.parentUuid);
      // Keep only the native bridge identity chain.
      if (linked) currentAncestry.add(row.uuid);
      if (ownUser) {
        if (Array.isArray(content) && content.some(block => block?.type === 'text' && typeof block.text !== 'string')) return null;
        const body = typeof content === 'string' ? content : Array.isArray(content)
          ? content.filter(block => block?.type === 'text').map(block => block.text).join('') : null;
        if (row.isReplay === true
          || row.promptSource != null && !['sdk', 'typed', 'human', 'user'].includes(row.promptSource)
          || row.turnOrigin != null && !['human', 'user'].includes(row.turnOrigin)
          || row.origin?.kind != null && !['human', 'user'].includes(row.origin.kind)
          || /^\s*<task-notification(?:\s|>)/i.test(body || '') || at < historicalAt) return null;
        if (typeof body !== 'string' || !body) return null;
        user = { user_uuid: row.uuid, prompt_id: row.promptId || '', user_sha256: sha(body), user_at: at };
        currentAncestry.clear(); currentAncestry.add(row.uuid);
        ignoredCallback.clear();
        assistant = null;
      } else if (row.type === 'assistant' && user && row.message?.role === 'assistant') {
        if (!linked || !GUID.test(row.uuid) || !Number.isFinite(at) || at < user.user_at || at > nowMs
          || !text(row.message.model)) return null;
        assistant = { assistant_uuid: row.uuid, assistant_model: row.message.model, assistant_at: at };
      }
    }
    if (!user) return null;
    // Desktop persists the same outer session by atomic replacement. Its inode
    // is per-read provenance; native session identity and creation generation
    // distinguish logical replacement from an ordinary metadata save.
    const sessionGeneration = sha(JSON.stringify([desktopSessionId, sdkSessionId, cwd, metadata.originCwd,
      metadata.model, metadata.createdAt, nativeVersion]));
    return Object.freeze({ desktop_session_id: desktopSessionId, session_id: sdkSessionId, cwd, root: metadata.originCwd,
      model: metadata.model, native_version: nativeVersion, ...user, ...assistant,
      session_path: sessionPath, transcript_path: transcriptPath,
      session_file_identity: session.identity, session_generation: sessionGeneration, transcript_file_identity: transcript.identity,
      // Append-only metadata may change while this user remains current. The query
      // generation changes on logical session/transcript replacement or a different native user UUID.
      query_generation: sha(JSON.stringify([sessionGeneration, transcript.identity, user])) });
  } catch { return null; }
}

const BINDING_KEYS = Object.freeze(['platform', 'remote_host', 'session_id', 'desktop_session_id',
  'process_id', 'process_start', 'native_sha256', 'native_version', 'native_surface', 'module_sha256',
  'source_id', 'source_epoch', 'model', 'cwd', 'root', 'query_generation', 'user_uuid', 'user_sha256']);

function desktopUsageMetadata(observation) {
  const output = {};
  const counts = observation.turn_tokens;
  if (counts && !Array.isArray(counts) && Object.keys(counts).length === TOKEN_KEYS.length
    && TOKEN_KEYS.every(key => Object.hasOwn(counts, key) && Number.isSafeInteger(counts[key]) && counts[key] >= 0)) {
    output.turn_tokens = Object.fromEntries(TOKEN_KEYS.map(key => [key, counts[key]]));
  }
  if (nonnegative(observation.session_cost_usd)) output.session_cost_usd = observation.session_cost_usd;
  if (Array.isArray(observation.rate_limits) && observation.rate_limits.length <= 2) {
    const valid = observation.rate_limits.filter(limit => limit && !Array.isArray(limit) && Object.keys(limit).length === 3
      && typeof limit.kind === 'string' && Object.hasOwn(RATE_WINDOWS, limit.kind)
      && nonnegative(limit.percentUsed) && limit.percentUsed <= 100 && utc(limit.resetsAt));
    if (valid.length && new Set(valid.map(limit => limit.kind)).size === valid.length) {
      output.rate_limits = valid.map(({ kind, percentUsed, resetsAt }) => ({ kind, percentUsed, resetsAt }));
    }
  }
  return output;
}

function desktopSessionUsage(observation, current, at, nowMs) {
  const usage = {};
  const meta = desktopUsageMetadata(observation);
  if (meta.turn_tokens) Object.assign(usage, meta.turn_tokens, { turn_tokens_stated_at: observation.observed_at });
  if (meta.session_cost_usd !== undefined) {
    usage.session_cost = { source: SDK_USAGE, native_field: 'cost.usd', unit: 'USD',
      scope: 'native-sdk-session-estimate', cost_usd: meta.session_cost_usd,
      session_id: current.session_id, stated_at: observation.observed_at };
  }
  const limits = (meta.rate_limits || []).filter(limit => Date.parse(limit.resetsAt) > Math.max(at, nowMs))
    .map(limit => ({ source: SDK_USAGE, native_kind: limit.kind, window_minutes: RATE_WINDOWS[limit.kind],
      used_percent: limit.percentUsed, resets_at: limit.resetsAt, stated_at: observation.observed_at,
      quota_scope: 'native-desktop-session-reported', execution_account_verified: false }));
  if (limits.length) usage.limits = limits;
  return usage;
}

function decodeClaudeDesktopFunctionWindow(observation, current, { nowMs, maxAgeMs = 120000, remoteHost = '', frontend = 'desktop' } = {}) {
  if (!['desktop','plugin'].includes(frontend)) return null;
  const platform = frontend === 'plugin' ? 'claude-code-plugin' : 'claude-code-desktop';
  const nativeSurface = frontend === 'plugin' ? 'vscode' : 'desktop';
  const sourceKind = frontend === 'plugin' ? 'claude-plugin-function-hook' : 'claude-desktop-function-hook';
  const b = observation?.binding;
  if (!current || !b || current.platform !== platform || current.remote_host !== remoteHost
    || current.native_surface !== nativeSurface || current.consent !== true || current.source_available !== true
    || b.consent !== true || b.source_available !== true
    || BINDING_KEYS.some(key => current[key] !== b[key])
    || !positive(current.process_id) || !GUID.test(current.session_id) || !GUID.test(current.user_uuid)
    || !absolute(current.cwd) || !absolute(current.root)
    || ['module_sha256', 'native_sha256', 'query_generation', 'user_sha256'].some(key => !HASH.test(current[key]))
    || BINDING_KEYS.filter(key => !['process_id', 'remote_host'].includes(key)).some(key => !text(current[key]))
    || observation.source_kind !== sourceKind
    || observation.event_name !== 'turn.complete' || observation.event?.reason !== 'answer'
    || observation.event.isAborted !== false || observation.event.agentId != null || observation.event.agent_id != null
    || observation.event.parent_tool_use_id != null || observation.event.parent_agent_id != null
    || observation.event.isSidechain === true || observation.event.teamName != null
    || observation.event.origin?.kind === 'task-notification'
    || !GUID.test(observation.turn_id) || observation.event.turnId !== observation.turn_id
    || observation.turn_start?.turnId !== observation.turn_id
    || observation.turn_start.text_sha256 !== current.user_sha256
    || observation.response_model !== current.model) return null;
  const at = Date.parse(observation.observed_at), start = Date.parse(observation.turn_start.observed_at);
  if (!Number.isFinite(nowMs) || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0 || maxAgeMs > 120000
    || !Number.isFinite(at) || new Date(at).toISOString() !== observation.observed_at
    || !Number.isFinite(start) || new Date(start).toISOString() !== observation.turn_start.observed_at
    || start > at || at > nowMs || nowMs - at > maxAgeMs
    || !Number.isFinite(current.user_at) || start < current.user_at - 1000
    || !Number.isFinite(current.assistant_at) || current.assistant_at < current.user_at
    || current.assistant_at < start
    || current.assistant_at > at || current.assistant_model !== current.model) return null;
  for (const row of [observation.native_before, observation.native_after]) {
    if (!row || row.id !== current.session_id || row.model !== current.model || row.surface !== nativeSurface
      || row.version !== current.native_version || row.cwd !== current.cwd || row.root !== current.root
      || !positive(row.turns)) return null;
  }
  if (observation.native_before.turns !== observation.native_after.turns
    || !positive(observation.context?.tokens) || !positive(observation.context?.window)
    || observation.context.tokens > observation.context.window) return null;
  return { model: current.model, usage: { context_used_tokens: observation.context.tokens,
    context_window_tokens: observation.context.window, source: frontend==='plugin'?'claude-plugin-function-hook-context-observed':SOURCE, stated_at: observation.observed_at,
    ...(frontend==='desktop'?desktopSessionUsage(observation, current, at, nowMs):{}) } };
}

module.exports = { readOwnedNativeFile, readClaudeDesktopContextSource,
  decodeClaudeDesktopFunctionWindow, BINDING_KEYS, SOURCE, SDK_USAGE, RATE_WINDOWS, desktopUsageMetadata };
