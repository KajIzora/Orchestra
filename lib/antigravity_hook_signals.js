const path = require('path');
const os = require('os');
const { agyDataRootKindFromPath, agyFrontendHintsFromBody } = require('./agy_frontend');

const AGY_HOOK_EVENTS = new Set(['PreInvocation', 'PostInvocation', 'PreToolUse', 'PostToolUse', 'Stop']);

const AGY_CLI_BRAIN_SEGMENT = `${path.sep}antigravity-cli${path.sep}brain${path.sep}`;
const AGY_APP_BRAIN_SEGMENT = `${path.sep}antigravity${path.sep}brain${path.sep}`;
const AGY_IDE_BRAIN_SEGMENT = `${path.sep}antigravity-ide${path.sep}brain${path.sep}`;
const AGY_TRANSCRIPT_SUFFIX = `${path.sep}.system_generated${path.sep}logs${path.sep}transcript.jsonl`;

function expandHomePath(value, homeDir = os.homedir()) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('~/')) return path.join(homeDir, trimmed.slice(2));
  if (trimmed === '~') return homeDir;
  return trimmed;
}

// Data-root kind from a brain path: 'cli' (antigravity-cli), 'ide' (antigravity-ide) or 'app' for
// the SHARED ~/.gemini/antigravity root. The shared root is written by both the Antigravity app and
// the Google Antigravity Cursor extension hub, so 'app' here only names the root; frontend
// attribution must use resolveAgyFrontend (lib/agy_frontend.js), which reads trajectory_meta.source.
function agyAgentKindFromArtifactPath(artifactPath) {
  const normalized = String(artifactPath || '').replace(/\\/g, '/');
  if (!/\/brain(?:\/|$)/.test(normalized)) return '';
  const root = agyDataRootKindFromPath(normalized);
  if (root === 'cli' || root === 'ide') return root;
  if (root === 'shared') return 'app';
  return '';
}

function transcriptPathFromArtifactDirectory(artifactDirectoryPath, homeDir = os.homedir()) {
  const expanded = expandHomePath(artifactDirectoryPath, homeDir);
  if (!expanded) return '';
  const normalized = path.resolve(expanded);
  const suffix = path.join('.system_generated', 'logs', 'transcript.jsonl');
  if (normalized.endsWith(suffix)) return normalized;
  return path.join(normalized, suffix);
}

function isAntigravityTranscriptPath(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) return false;
  const normalized = transcriptPath.replace(/\\/g, '/');
  return (
    normalized.includes('/antigravity-cli/brain/') ||
    normalized.includes('/antigravity/brain/') ||
    normalized.includes('/antigravity-ide/brain/')
  );
}

function getAntigravityBrainRoots(homeDir = os.homedir()) {
  const root = path.join(homeDir, '.gemini');
  return [
    path.join(root, 'antigravity-cli', 'brain'),
    path.join(root, 'antigravity', 'brain'),
    path.join(root, 'antigravity-ide', 'brain'),
  ];
}

function getAgyPayload(body) {
  if (!body || typeof body !== 'object') return {};
  if (body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)) {
    return body.payload;
  }
  return body;
}

function normalizeAgyHookBody(body = {}, homeDir = os.homedir()) {
  const payload = getAgyPayload(body);
  const conversationId =
    (typeof body.conversationId === 'string' && body.conversationId.trim()) ||
    (typeof body.conversation_id === 'string' && body.conversation_id.trim()) ||
    (typeof payload.conversationId === 'string' && payload.conversationId.trim()) ||
    (typeof body.session_id === 'string' && body.session_id.trim()) ||
    (typeof body.sessionId === 'string' && body.sessionId.trim()) ||
    '';

  const artifactDirectoryPath =
    (typeof body.artifactDirectoryPath === 'string' && body.artifactDirectoryPath) ||
    (typeof payload.artifactDirectoryPath === 'string' && payload.artifactDirectoryPath) ||
    '';

  let transcriptPath =
    (typeof body.transcript_path === 'string' && body.transcript_path.trim()) ||
    (typeof body.transcriptPath === 'string' && body.transcriptPath.trim()) ||
    '';
  if (!transcriptPath && artifactDirectoryPath) {
    transcriptPath = transcriptPathFromArtifactDirectory(artifactDirectoryPath, homeDir);
  }

  const workspacePaths = Array.isArray(body.workspacePaths)
    ? body.workspacePaths
    : Array.isArray(payload.workspacePaths)
      ? payload.workspacePaths
      : [];
  const workspacePath =
    (typeof body.workspace_path === 'string' && body.workspace_path.trim()) ||
    (typeof body.cwd === 'string' && body.cwd.trim()) ||
    (typeof workspacePaths[0] === 'string' && workspacePaths[0].trim()) ||
    '';

  const invocationNumRaw = payload.invocationNum ?? body.invocationNum;
  const invocationNum = Number.isFinite(Number(invocationNumRaw)) ? Number(invocationNumRaw) : null;
  const initialValues = [payload, body].filter((v, i, all) => all.indexOf(v) === i)
    .filter(v => Object.hasOwn(v, 'initialNumSteps')).map(v => v.initialNumSteps);
  const initialNumSteps = initialValues.length && initialValues.every(v => Number.isSafeInteger(v)
    && v >= 0 && v === initialValues[0]) ? initialValues[0] : null;

  const terminationReason =
    (typeof payload.terminationReason === 'string' && payload.terminationReason) ||
    (typeof body.terminationReason === 'string' && body.terminationReason) ||
    '';

  const fullyIdleRaw = payload.fullyIdle ?? body.fullyIdle;
  const fullyIdle = fullyIdleRaw === true || fullyIdleRaw === 'true';

  const toolCall =
    payload.toolCall && typeof payload.toolCall === 'object'
      ? payload.toolCall
      : body.toolCall && typeof body.toolCall === 'object'
        ? body.toolCall
        : null;

  const toolStepIdxRaw = toolCall?.stepIdx ?? payload.stepIdx ?? body.stepIdx;
  const toolStepIdx = Number.isFinite(Number(toolStepIdxRaw)) ? Number(toolStepIdxRaw) : null;

  return {
    conversationId,
    transcriptPath,
    workspacePath,
    artifactDirectoryPath,
    // Root-only kind (see agyAgentKindFromArtifactPath); the hook store resolves the frontend.
    agy_agent_kind: agyAgentKindFromArtifactPath(artifactDirectoryPath || transcriptPath),
    agy_frontend_hints: agyFrontendHintsFromBody(body),
    agy_invocation_num: invocationNum,
    agy_initial_num_steps: initialNumSteps,
    agy_termination_reason: terminationReason,
    agy_fully_idle: fullyIdle,
    agy_tool_call: toolCall,
    agy_tool_step_idx: toolStepIdx,
    agy_payload: payload,
  };
}

function isAgyStopDone(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const reason = String(p.terminationReason || p.termination_reason || '').toUpperCase();
  const fullyIdle = p.fullyIdle === true || p.fully_idle === true;
  return reason === 'NO_TOOL_CALL' && fullyIdle;
}

function isAgyStopCancel(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const reason = String(p.terminationReason || p.termination_reason || '').toUpperCase();
  return reason === 'USER_CANCELED' || reason === 'USER_CANCELLED';
}

function isAgyStopPartialIdle(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  return p.fullyIdle === false || p.fully_idle === false;
}

function isBackgroundRunCommand(toolCall, payload) {
  const tc = toolCall && typeof toolCall === 'object' ? toolCall : {};
  const p = payload && typeof payload === 'object' ? payload : {};
  const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
  const waitMs = Number(
    tc.waitMsBeforeAsync ??
      p.waitMsBeforeAsync ??
      tc.WaitMsBeforeAsync ??
      args.waitMsBeforeAsync ??
      args.WaitMsBeforeAsync ??
      0
  );
  return Number.isFinite(waitMs) && waitMs > 5000;
}

function isPermissionGatedPreToolUse(toolCall, payload) {
  const tc = toolCall && typeof toolCall === 'object' ? toolCall : {};
  const name = String(tc.name || '').trim();
  if (!name) return false;
  if (name === 'ask_question') return false;
  if (isBackgroundRunCommand(tc, payload)) return false;
  if (tc.toolAction || tc.toolSummary) return false;
  return AGY_PERMISSION_GATED_TOOL_NAMES.has(name);
}

// Tool calls whose PreToolUse can open a native permission prompt, so the store anchors the gate to
// that step (agy_pending_pre_tool_step) and only the same step's close resolves it. The AGY CLI 1.4.x
// names its file tools write_file / edit_file (live 2026-10-20, agy 1.4.2 over SSH: a write_file
// PreToolUse at step 10 opened "Allow creation of this file?"); the older/app names stay.
// multi_replace_file_content shares the path-scoped write gate (antigravity_cli_tracker
// AGY_APP_GENERIC_WRITE_GATE_TOOLS).
const AGY_PERMISSION_GATED_TOOL_NAMES = new Set([
  'run_command',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_file',
  'edit_file',
  'view_file',
  'read_file',
]);

function isAskQuestionPreToolUse(toolCall) {
  return String(toolCall?.name || '').trim() === 'ask_question';
}

// `invoke_subagent` is how agy DELEGATES work to a sub-agent. Unlike a normal tool, the parent
// does not block-and-return for it — the spawn's PreToolUse often has NO matching PostToolUse
// (the sub-agent's own Stop is the completion). So treating it as an "in-flight tool the parent
// is waiting on" is wrong: the marker would never clear and would jam the idle-completion backup
// (under hold-v2 the in-flight hold has no time cap at all; under the legacy policy until the 5-min
// DEFAULT_INFLIGHT_MAX_MS cap). Cascade-wide quiescence already tracks the spawned sub-agents
// independently, so the parent's delegation call must NOT set an in-flight marker.
function isSubagentInvocationToolCall(toolCall) {
  return String(toolCall?.name || '').trim() === 'invoke_subagent';
}

// The `schedule` tool is how agy defers a turn ("wake me in N seconds to continue"),
// e.g. while waiting on a foreground `sleep`/poll. A pending schedule means the agent
// is NOT done, so partial-stop idle detection must wait at least until the wakeup.
const AGY_SCHEDULE_DEFAULT_SECONDS = 60; // used when DurationSeconds is missing/unparseable
const AGY_SCHEDULE_MAX_SECONDS = 1800; // cap so a pathological duration can't hang the watch

function agyScheduleWakeupAtMs(toolCall, nowMs = Date.now()) {
  if (String(toolCall?.name || '').trim() !== 'schedule') return 0;
  const args = toolCall && typeof toolCall.args === 'object' && toolCall.args ? toolCall.args : {};
  const raw = Number(args.DurationSeconds ?? args.durationSeconds);
  let seconds = Number.isFinite(raw) && raw > 0 ? raw : AGY_SCHEDULE_DEFAULT_SECONDS;
  if (seconds > AGY_SCHEDULE_MAX_SECONDS) seconds = AGY_SCHEDULE_MAX_SECONDS;
  return nowMs + seconds * 1000;
}

function parseHookDebugPayloadLine(block) {
  const match = block.match(/PAYLOAD:\s*(\{[\s\S]*?\})(?=\n(?:ALL_ENV|HOOK_ENV):|\n=== HOOK END ===|$)/m);
  if (!match) return {};
  try {
    const parsed = JSON.parse(match[1]);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function parseHookDebugBlocks(text) {
  const events = [];
  const chunks = String(text || '').split('=== HOOK START ===');
  for (const chunk of chunks) {
    if (!chunk.trim()) continue;
    const hookMatch = chunk.match(/HOOK:\s*(\S+)/);
    const hookName = hookMatch ? hookMatch[1].trim() : '';
    if (!hookName || hookName === 'unknown') continue;
    const payload = parseHookDebugPayloadLine(chunk);
    const dateMatch = chunk.match(/DATE:\s*(\S+)/);
    events.push({
      hook_event_name: hookName,
      event_name: hookName,
      payload,
      ...payload,
      hook_debug_at: dateMatch ? dateMatch[1] : '',
    });
  }
  return events;
}

module.exports = {
  AGY_HOOK_EVENTS,
  AGY_CLI_BRAIN_SEGMENT,
  AGY_APP_BRAIN_SEGMENT,
  AGY_IDE_BRAIN_SEGMENT,
  AGY_TRANSCRIPT_SUFFIX,
  expandHomePath,
  agyAgentKindFromArtifactPath,
  transcriptPathFromArtifactDirectory,
  isAntigravityTranscriptPath,
  getAntigravityBrainRoots,
  getAgyPayload,
  normalizeAgyHookBody,
  isAgyStopDone,
  isAgyStopCancel,
  isAgyStopPartialIdle,
  isBackgroundRunCommand,
  isPermissionGatedPreToolUse,
  isAskQuestionPreToolUse,
  isSubagentInvocationToolCall,
  agyScheduleWakeupAtMs,
  parseHookDebugBlocks,
};
