const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { truncateCleanHumanPromptPreview } = require('./human_prompt_preview');
const { applyActiveGenerationStaleCutoff, toIso } = require('./active_generation');
const {
  CAPS,
  clamp,
  clampBlock,
  normalizeQuestions,
  normalizeAnswers,
  summarizeToolInput,
} = require('./live_turn_normalizer');

const DEFAULT_MAX_RUNS = 20;
const DEFAULT_TAIL_BYTES = 1024 * 1024;
const DEFAULT_MAIN_LOG_TAIL_BYTES = 512 * 1024;
const COWORK_ASK_USER_QUESTION_TOOL = 'AskUserQuestion';
const COWORK_PERMISSION_JOIN_MAX_DELTA_MS = 1000;
const COWORK_PERMISSION_JOIN_MAX_OPEN_TOOLS = 256;
const COWORK_PERMISSION_JOIN_MAX_INPUT_BYTES = 16 * 1024;
const COWORK_PERMISSION_JOIN_MAX_PATH_CHARS = 4096;
const COWORK_PERMISSION_DIRECTORY_TOOL = 'mcp__cowork__request_cowork_directory';
const COWORK_PERMISSION_DELETE_TOOL = 'mcp__cowork__allow_cowork_file_delete';

function providerHome(homeDir) {
  return homeDir || ((process.env.ORCHESTRA_TEST_MODE === '1'
    && String(process.env.ORCHESTRA_TEST_PROVIDER_ROOT || '').trim()) || os.homedir());
}

function getClaudeCoworkRoot(homeDir) {
  return path.resolve(
    path.join(providerHome(homeDir), 'Library', 'Application Support', 'Claude', 'local-agent-mode-sessions')
  );
}

function getClaudeMainLogPath(homeDir) {
  return path.resolve(path.join(providerHome(homeDir), 'Library', 'Logs', 'Claude', 'main.log'));
}

function assertAllowedCoworkAuditPath(auditPath, homeDir) {
  if (typeof auditPath !== 'string' || !auditPath.trim()) {
    throw new Error('audit_path is required');
  }
  const resolved = path.resolve(auditPath.trim());
  const allowedRoot = getClaudeCoworkRoot(homeDir);
  const prefix = allowedRoot.endsWith(path.sep) ? allowedRoot : `${allowedRoot}${path.sep}`;
  if (resolved !== allowedRoot && !resolved.startsWith(prefix)) {
    throw new Error('audit_path must be under Claude local-agent-mode-sessions');
  }
  if (path.basename(resolved) !== 'audit.jsonl') {
    throw new Error('audit_path must be an audit.jsonl file');
  }
  if (!path.basename(path.dirname(resolved)).startsWith('local_')) {
    throw new Error('audit_path must be inside a local_* Cowork session directory');
  }
  return resolved;
}

function getCoworkSessionIdFromAuditPath(auditPath) {
  return path.basename(path.dirname(auditPath));
}

function getLocalJsonPathForAuditPath(auditPath) {
  return `${path.dirname(auditPath)}.json`;
}

function walkCoworkAuditFiles(root) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const p = path.join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkCoworkAuditFiles(p));
    } else if (entry.isFile() && entry.name === 'audit.jsonl' && path.basename(path.dirname(p)).startsWith('local_')) {
      out.push(p);
    }
  }
  return out;
}

async function readTailText(filePath, maxBytes = DEFAULT_TAIL_BYTES) {
  let st;
  try {
    st = await fsp.stat(filePath);
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
  const start = Math.max(0, st.size - maxBytes);
  const len = st.size - start;
  if (len <= 0) return '';
  const fh = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, start);
    let text = buf.toString('utf8');
    if (start > 0 && text.length) {
      const nl = text.indexOf('\n');
      if (nl !== -1) text = text.slice(nl + 1);
    }
    return text;
  } finally {
    await fh.close();
  }
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.text === 'string') parts.push(item.text);
    if (typeof item.content === 'string') parts.push(item.content);
    if (Array.isArray(item.content)) parts.push(contentToText(item.content));
  }
  return parts.join(' ');
}

function compactText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function hasToolResultContent(content) {
  return Array.isArray(content) && content.some((item) => item && typeof item === 'object' && item.type === 'tool_result');
}

function getMessageContent(obj) {
  return obj && obj.message && typeof obj.message === 'object' ? obj.message.content : null;
}

function getHumanUserText(obj) {
  if (!obj || obj.type !== 'user') return '';
  const content = getMessageContent(obj);
  if (hasToolResultContent(content)) return '';
  if (obj.parent_tool_use_id || obj.tool_use_result != null) return '';
  return compactText(contentToText(content) || obj.prompt || '');
}

function parseJsonlLines(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // Ignore partial or malformed lines; Cowork keeps appending JSONL while running.
    }
  }
  return out;
}

function latestCoworkUserPreviewFromTail(tailText, maxWords = 10) {
  const events = parseJsonlLines(tailText);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const raw = getHumanUserText(events[i]);
    const preview = truncateCleanHumanPromptPreview(raw, maxWords);
    if (preview) return preview;
  }
  return '';
}

function eventTimeMs(obj) {
  return (
    Date.parse(obj?._audit_timestamp || '') ||
    Date.parse(obj?.timestamp || '') ||
    Date.parse(obj?.message?.timestamp || '') ||
    0
  );
}

function escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseClaudeMainLogLineTimeMs(line) {
  const match = String(line || '').match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\b/);
  if (!match) return 0;
  return Date.parse(match[1].replace(' ', 'T'));
}

function isCompletedCoworkResult(obj) {
  if (!obj || obj.type !== 'result') return false;
  const subtype = typeof obj.subtype === 'string' ? obj.subtype.trim().toLowerCase() : '';
  const terminalReason = typeof obj.terminal_reason === 'string' ? obj.terminal_reason.trim().toLowerCase() : '';
  const stopReason = typeof obj.stop_reason === 'string' ? obj.stop_reason.trim().toLowerCase() : '';
  return (
    subtype === 'success' &&
    terminalReason === 'completed' &&
    stopReason === 'end_turn' &&
    obj.is_error === false
  );
}

function isCoworkRateLimitRejection(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (obj.type === 'rate_limit_event') {
    const info = obj.rate_limit_info && typeof obj.rate_limit_info === 'object' ? obj.rate_limit_info : {};
    return String(info.status || '').trim().toLowerCase() === 'rejected';
  }
  if (obj.type === 'assistant' && String(obj.error || '').trim().toLowerCase() === 'rate_limit') {
    return true;
  }
  if (obj.type !== 'result') return false;
  const resultText = compactText(obj.result || contentToText(obj.message?.content || []));
  return (
    obj.is_error === true &&
    (obj.api_error_status === 429 ||
      /rate[_ -]?limit/i.test(String(obj.error || '')) ||
      /session limit|rate limit/i.test(resultText))
  );
}

const COWORK_CANCEL_TERMINAL_REASONS = new Set(['cancelled', 'canceled', 'aborted', 'interrupted', 'stopped']);

/** A result whose turn was cancelled/aborted/interrupted by the user (not a clean finish). */
function isCoworkCancelledResult(obj) {
  if (!obj || obj.type !== 'result') return false;
  const terminalReason = typeof obj.terminal_reason === 'string' ? obj.terminal_reason.trim().toLowerCase() : '';
  const stopReason = typeof obj.stop_reason === 'string' ? obj.stop_reason.trim().toLowerCase() : '';
  return COWORK_CANCEL_TERMINAL_REASONS.has(terminalReason) || COWORK_CANCEL_TERMINAL_REASONS.has(stopReason);
}

function claudeMainLogHasCoworkStopForSession(text, sessionId, linkedAtIso = '') {
  const id = String(sessionId || '').trim();
  if (!id) return false;
  const linkedAtMs = Date.parse(linkedAtIso || '') || 0;
  const idRe = escapeRegExp(id);
  const explicitStopRe = new RegExp(`\\bLocalAgentModeSessions\\.stop: sessionId=${idRe}\\b`);
  const lifecycleStopRe = new RegExp(`\\[Lifecycle\\] Session ${idRe}: running\\s+(?:→|->)\\s+stopping\\b`);
  for (const line of String(text || '').split('\n')) {
    if (!explicitStopRe.test(line) && !lifecycleStopRe.test(line)) continue;
    const ts = parseClaudeMainLogLineTimeMs(line);
    if (linkedAtMs && ts && ts < linkedAtMs) continue;
    if (linkedAtMs && !ts) continue;
    return true;
  }
  return false;
}

async function claudeCoworkMainLogCancelledSince(auditPath, linkedAtIso, options = {}) {
  const resolved = options.skipPathValidation ? auditPath : assertAllowedCoworkAuditPath(auditPath, options.homeDir);
  const sessionId = getCoworkSessionIdFromAuditPath(resolved);
  const logPath = options.mainLogPath || getClaudeMainLogPath(options.homeDir);
  const text = await readTailText(logPath, options.mainLogMaxBytes || DEFAULT_MAIN_LOG_TAIL_BYTES);
  return claudeMainLogHasCoworkStopForSession(text, sessionId, linkedAtIso);
}

/** Cowork blocks when any tool requires user permission (audit permission_request). */
function isCoworkAskUserQuestionPermissionRequest(obj) {
  if (!obj || obj.type !== 'system' || obj.subtype !== 'permission_request') return false;
  return true;
}

// The Cowork audit records BOTH a structured question and a tool-permission prompt under the same
// `permission_request` subtype, but the record carries `tool_name`: `AskUserQuestion` ⇒ a question
// gate, anything else (mcp__*, browser:*, computer:*, …) ⇒ a tool-permission gate. This is the
// distinguisher Lane D verified against 273 on-disk audits (72 AskUserQuestion / 262 permission).
// Equivalently the preceding assistant tool_use.name — but the gate record is authoritative.
function coworkPermissionRequestGateKind(obj) {
  const toolName = obj && typeof obj.tool_name === 'string' ? obj.tool_name.trim() : '';
  return toolName === COWORK_ASK_USER_QUESTION_TOOL ? 'question' : 'permission';
}

function isCoworkPermissionResponse(obj) {
  return obj != null && obj.type === 'system' && obj.subtype === 'permission_response';
}

function classifyCoworkActiveGenerationFromText(raw, options = {}) {
  let generating = false;
  let startMs = 0;
  let lastMs = Number.isFinite(options.mtimeMs) ? options.mtimeMs : 0;
  let inactiveReason = 'no_start_signal';

  for (const obj of parseJsonlLines(raw)) {
    const ts = eventTimeMs(obj);
    if (ts) lastMs = ts;
    const preview = truncateCleanHumanPromptPreview(getHumanUserText(obj), 10);
    if (preview) {
      generating = true;
      startMs = ts || lastMs || startMs;
      lastMs = ts || lastMs;
      inactiveReason = '';
      continue;
    }
    if (isCompletedCoworkResult(obj)) {
      generating = false;
      inactiveReason = 'completion_signal';
      continue;
    }
    if (isCoworkCancelledResult(obj)) {
      generating = false;
      inactiveReason = 'cancelled';
      continue;
    }
    if (isCoworkRateLimitRejection(obj)) {
      generating = false;
      inactiveReason = 'rate_limit';
      continue;
    }
    if (isCoworkAskUserQuestionPermissionRequest(obj)) {
      generating = false;
      inactiveReason = 'awaiting_user_input';
      continue;
    }
    if (isCoworkPermissionResponse(obj)) {
      generating = true;
      startMs = ts || lastMs || startMs;
      lastMs = ts || lastMs;
      inactiveReason = '';
      continue;
    }
  }

  return applyActiveGenerationStaleCutoff(
    {
      generating,
      start_signal_at: toIso(startMs),
      last_activity_at: toIso(lastMs),
      inactive_reason: inactiveReason,
    },
    options
  );
}

async function readLocalJsonMetadata(auditPath) {
  const localJsonPath = getLocalJsonPathForAuditPath(auditPath);
  try {
    const json = JSON.parse(await fsp.readFile(localJsonPath, 'utf8'));
    return {
      local_json_path: localJsonPath,
      title: typeof json.title === 'string' ? json.title.trim() : '',
      // cwd is the sandbox's per-session outputs dir, NOT the folder the user picked.
      workspace_path: typeof json.cwd === 'string' ? json.cwd : '',
      // The "Working folders" shown in the Cowork UI — absolute paths the user attached.
      working_folders: Array.isArray(json.userSelectedFolders)
        ? json.userSelectedFolders.filter((f) => typeof f === 'string' && f.trim())
        : [],
      updated_at:
        Number.isFinite(json.lastActivityAt) && json.lastActivityAt > 0
          ? new Date(json.lastActivityAt).toISOString()
          : '',
      initial_message: typeof json.initialMessage === 'string' ? json.initialMessage : '',
    };
  } catch {
    return {
      local_json_path: '',
      title: '',
      workspace_path: '',
      working_folders: [],
      updated_at: '',
      initial_message: '',
    };
  }
}

async function discoverClaudeCoworkRuns(homeDir, options = {}) {
  homeDir = providerHome(homeDir);
  const root = options.root ? path.resolve(options.root) : getClaudeCoworkRoot(homeDir);
  const maxRuns = Number.isInteger(options.maxRuns) && options.maxRuns > 0 ? options.maxRuns : DEFAULT_MAX_RUNS;
  const auditPaths = walkCoworkAuditFiles(root);
  const runs = [];
  for (const auditPath of auditPaths) {
    let st;
    try {
      st = fs.statSync(auditPath);
    } catch {
      continue;
    }
    let tailText = '';
    try {
      tailText = await readTailText(auditPath, options.maxBytes || DEFAULT_TAIL_BYTES);
    } catch {
      tailText = '';
    }
    const meta = await readLocalJsonMetadata(auditPath);
    const sessionId = getCoworkSessionIdFromAuditPath(auditPath);
    runs.push({
      kind: 'ide_agent',
      provider: 'claude_cowork',
      source: 'local',
      // Cowork is Claude Desktop's local-agent mode and has no CLI/plugin variant. Raw audit
      // records corroborate this as client_platform:"desktop_app". Stamp the normalized served
      // surface here so watch-link persists task.surface_kind='desktop' like the other trackers.
      surface: 'desktop',
      session_id: sessionId,
      audit_path: auditPath,
      transcript_path: '',
      title: meta.title || '',
      workspace_path: meta.workspace_path || '',
      working_folders: meta.working_folders || [],
      updated_at: meta.updated_at || st.mtime.toISOString(),
      mtime_ms: st.mtimeMs || 0,
      last_user_preview:
        latestCoworkUserPreviewFromTail(tailText, 10) ||
        truncateCleanHumanPromptPreview(meta.initial_message, 10) ||
        sessionId,
      ...classifyCoworkActiveGenerationFromText(tailText, {
        mtimeMs: st.mtimeMs || 0,
        nowMs: options.nowMs,
        activeStaleMs: options.activeStaleMs,
      }),
    });
    if (options.useMainLogCancelSignal !== false) {
      try {
        const cancelled = await claudeCoworkMainLogCancelledSince(auditPath, runs[runs.length - 1].start_signal_at, {
          homeDir,
          mainLogPath: options.mainLogPath,
          mainLogMaxBytes: options.mainLogMaxBytes,
        });
        if (cancelled) {
          runs[runs.length - 1].generating = false;
          runs[runs.length - 1].inactive_reason = 'cancelled';
        }
      } catch {
        // Picker discovery should keep working even if Claude has rotated/removed its log.
      }
    }
  }
  runs.sort((a, b) => (b.mtime_ms || 0) - (a.mtime_ms || 0));
  return runs.slice(0, maxRuns);
}

/**
 * @returns {''|'done'|'cancelled'|'permission'|'question'} reason the watch should clear (falsy =
 *   keep waiting). The Cowork audit records both a tool-permission prompt AND an AskUserQuestion
 *   under the same `permission_request` subtype; we split them by `tool_name`
 *   (coworkPermissionRequestGateKind) — `AskUserQuestion` ⇒ 'question', anything else ⇒
 *   'permission'. The watch_tracker cowork branch already accepts either (markHumanGateWatchClear),
 *   so `clear_gate` is now the honest gate kind and reportedGateKind reports it (Lane D un-fold).
 *   Rate-limit stops are treated as 'done' (not a question/permission you can answer).
 */
async function coworkTurnCompletedSince(auditPath, linkedAtIso, options = {}) {
  const resolved = options.skipPathValidation ? auditPath : assertAllowedCoworkAuditPath(auditPath, options.homeDir);
  const text = await readTailText(resolved, options.maxBytes || DEFAULT_TAIL_BYTES);
  const linkedAtMs = Date.parse(linkedAtIso || '') || 0;
  let reason = '';
  for (const obj of parseJsonlLines(text)) {
    const ts = eventTimeMs(obj);
    if (linkedAtMs && ts && ts < linkedAtMs) continue;
    if (linkedAtMs && !ts) continue;
    if (getHumanUserText(obj)) {
      reason = '';
      continue;
    }
    if (isCompletedCoworkResult(obj)) {
      reason = 'done';
      continue;
    }
    if (isCoworkRateLimitRejection(obj)) {
      reason = 'done';
      continue;
    }
    if (isCoworkCancelledResult(obj)) {
      reason = 'cancelled';
      continue;
    }
    if (isCoworkAskUserQuestionPermissionRequest(obj)) {
      reason = coworkPermissionRequestGateKind(obj);
      continue;
    }
    if (isCoworkPermissionResponse(obj)) {
      reason = '';
    }
  }
  if (!reason && options.useMainLogCancelSignal !== false) {
    try {
      if (await claudeCoworkMainLogCancelledSince(resolved, linkedAtIso, {
        ...options,
        skipPathValidation: true,
      })) {
        reason = 'cancelled';
      }
    } catch {
      // Keep the audit-based watcher resilient to missing/rotated Claude Desktop logs.
    }
  }
  return reason;
}

// Active-generation classification of a Cowork audit — used to detect that a paused
// (needs-input) watch has resumed (a permission_response after the AskUserQuestion).
async function coworkWatchActiveGenerationSince(auditPath, options = {}) {
  const resolved = options.skipPathValidation ? auditPath : assertAllowedCoworkAuditPath(auditPath, options.homeDir);
  let text = '';
  try {
    text = await readTailText(resolved, options.maxBytes || DEFAULT_TAIL_BYTES);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  return classifyCoworkActiveGenerationFromText(text, options);
}

/* ------------------------------------------------------------------ live feed
 * LiveTurnEvent parser (Lane D §2 seam) — turns the T3-capable Cowork audit into the same
 * normalized LiveTurnEvent stream the hook providers emit (lib/live_turn_normalizer.js schema), so
 * cowork's cell reflects what the audit actually carries instead of the lifecycle-only fold.
 *
 * PURE and incremental: `state` is the carry (pending assistant text, open tool_use ids, the open
 * gate, last prompt for echo-fold) so a bounded tail read can pick up mid-turn. NO disk I/O here —
 * lib/cowork_live_adapter.js owns the poll-guarded read + ring.append. DATA HONESTY: emit only what
 * the audit records carry; an absent field is absent, never a placeholder.
 */

// Multi-select answers arrive from Cowork in TWO shapes: the structured tool_use_result.answers
// (arrays for multi-select) and the tool_result content string of `"question"="answer"` pairs
// (multi-select comma-joined, e.g. `"Which suites…"="billing,auth"` — same convention as Claude's
// PostToolUse). Parse the string into a {question: answer|[answers]} map; a comma answer splits.
function parseCoworkQuestionAnswerPairs(text) {
  const out = {};
  let any = false;
  const re = /"([^"]+?)"\s*=\s*"([^"]*?)"/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const q = m[1];
    const a = m[2];
    if (!q) continue;
    out[q] = a.includes(',') ? a.split(',').map((s) => s.trim()).filter(Boolean) : a;
    any = true;
  }
  return any ? out : null;
}

function coworkAnswersFromToolResult(userRecord, block) {
  // Prefer the structured payload — it carries arrays for multi-select verbatim.
  const structured =
    userRecord && userRecord.tool_use_result && typeof userRecord.tool_use_result === 'object'
      ? userRecord.tool_use_result.answers
      : null;
  if (structured && typeof structured === 'object') {
    const norm = normalizeAnswers(structured);
    if (norm) return norm;
  }
  // Fallback: parse the tool_result content string of question="answer" pairs.
  const raw = block && typeof block.content === 'string' ? block.content : contentToText(block && block.content);
  const parsed = parseCoworkQuestionAnswerPairs(raw);
  return parsed ? normalizeAnswers(parsed) : null;
}

function coworkToolStartDetail(name, input) {
  if (name === COWORK_ASK_USER_QUESTION_TOOL) {
    const qs = input && Array.isArray(input.questions) ? input.questions : [];
    return qs.length ? `${qs.length} question${qs.length === 1 ? '' : 's'}` : '';
  }
  return summarizeToolInput(input, { questionSummary: true });
}

function boundedCoworkPermissionInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  try {
    return Buffer.byteLength(JSON.stringify(input), 'utf8') <= COWORK_PERMISSION_JOIN_MAX_INPUT_BYTES;
  } catch {
    return false;
  }
}

function boundedAbsoluteCoworkPath(value) {
  if (typeof value !== 'string' || !value || value.length > COWORK_PERMISSION_JOIN_MAX_PATH_CHARS) return '';
  return path.isAbsolute(value) ? path.resolve(value) : '';
}

function normalizedCoworkProvider(value) {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/-/g, '_') : '';
}

function coworkPermissionJoinProvenanceMatches(candidate, request) {
  const candidateSession = typeof candidate.sessionId === 'string' ? candidate.sessionId.trim() : '';
  const requestSession = typeof request?.session_id === 'string' ? request.session_id.trim() : '';
  if (!candidateSession || !requestSession || candidateSession !== requestSession) return false;

  const candidateProvider = normalizedCoworkProvider(candidate.provider);
  const requestProvider = normalizedCoworkProvider(request?.provider);
  if ((candidateProvider && candidateProvider !== 'claude_cowork')
    || (requestProvider && requestProvider !== 'claude_cowork')) return false;
  if (candidateProvider && requestProvider && candidateProvider !== requestProvider) return false;

  const candidateSource = typeof candidate.source === 'string' ? candidate.source.trim().toLowerCase() : '';
  const requestSource = typeof request?.source === 'string' ? request.source.trim().toLowerCase() : '';
  if ((candidateSource && candidateSource !== 'local') || (requestSource && requestSource !== 'local')) return false;
  return !(candidateSource && requestSource && candidateSource !== requestSource);
}

// Cowork's directory request retains the same absolute host path on the assistant tool-use and
// request records. Its delete request crosses the host→session mount boundary, so its exact scoped
// identity is the requested folder plus leaf file (the two fields Cowork itself retains on both
// sides). No generic prose/input similarity is accepted.
function coworkPermissionToolUseMatchesRequest(candidate, request) {
  if (!candidate || !request || candidate.name !== request.tool_name) return false;
  if (!boundedCoworkPermissionInput(candidate.input) || !boundedCoworkPermissionInput(request.tool_input)) return false;
  const toolInput = candidate.input;
  const requestInput = request.tool_input;

  if (request.tool_name === COWORK_PERMISSION_DIRECTORY_TOOL) {
    const toolPath = boundedAbsoluteCoworkPath(toolInput.path);
    const requestPath = boundedAbsoluteCoworkPath(requestInput.path);
    const requestHostPath = requestInput._hostPathForRequestDirectoryTool == null
      ? requestPath
      : boundedAbsoluteCoworkPath(requestInput._hostPathForRequestDirectoryTool);
    return !!toolPath && !!requestPath && !!requestHostPath
      && toolPath === requestPath && toolPath === requestHostPath;
  }

  if (request.tool_name === COWORK_PERMISSION_DELETE_TOOL) {
    const toolFile = boundedAbsoluteCoworkPath(toolInput.file_path);
    const requestFile = boundedAbsoluteCoworkPath(requestInput.file_path);
    const folder = typeof requestInput._folderName === 'string' ? requestInput._folderName : '';
    if (!toolFile || !requestFile || !folder || folder.length > COWORK_PERMISSION_JOIN_MAX_PATH_CHARS) return false;
    return path.basename(toolFile) === path.basename(requestFile)
      && path.basename(path.dirname(toolFile)) === folder
      && path.basename(path.dirname(requestFile)) === folder;
  }

  return false;
}

function resolveCoworkPermissionOrigin(openTools, request, requestMs) {
  const tools = Object.values(openTools || {});
  if (tools.length > COWORK_PERMISSION_JOIN_MAX_OPEN_TOOLS) return null;
  const candidates = tools.filter((candidate) => {
    if (!candidate?.toolUseId || candidate.joinAmbiguous || candidate.originValid !== true
      || !Number.isFinite(candidate.joinStartMs) || candidate.joinStartMs <= 0
      || !Number.isFinite(requestMs) || requestMs <= 0) return false;
    const delta = requestMs - candidate.joinStartMs;
    return delta >= 0 && delta <= COWORK_PERMISSION_JOIN_MAX_DELTA_MS
      && coworkPermissionJoinProvenanceMatches(candidate, request)
      && coworkPermissionToolUseMatchesRequest(candidate, request);
  });
  return candidates.length === 1 ? candidates[0] : null;
}

// Child identity + name from a spawning tool_use's input (subagent_type/description/name). The
// committed bank redacts the Agent `input` to a plain string, so this is empty there → the feed
// falls back to the ordinal "Subagent N"; a real (unredacted) capture yields the real label.
function coworkSpawnName(input) {
  if (!input || typeof input !== 'object') return '';
  return clamp(String(input.subagent_type || input.description || input.name || '').trim(), CAPS.optionLabel);
}

/**
 * Parse a batch of already-JSON-parsed Cowork audit records into LiveTurnEvents. Mutates `state`
 * (the incremental carry) and returns { events }. Each event: { abs_ms, kind, ...payload } — the
 * ring assigns seq/t. Records must be in file order.
 *
 * SUB-AGENTS (Lane 0 item 2): the Cowork audit carries child lifecycle inline — a parent `Agent`
 * tool_use SPAWNS a child whose identity IS that tool_use `id`; every record the child emits carries
 * `parent_tool_use_id == <that id>`; and the parent `Agent` tool_result marks the child DONE. The
 * parser preserves `parent_tool_use_id`: it registers a child the first time a record cites its
 * spawning tool as parent, STAMPS every child record's events with `agent_id` (so they land in the
 * child's own lane, not flattened into the parent register), and emits a child `stop` at the Agent
 * tool_result. Parent and children may interleave (parallel-sub-agent), so pending text / open tools
 * carry the lane id they belong to.
 */
const taskEvidenceObservers = new WeakMap();
function inspectCoworkTaskRecords(records) {
  const state = {}, observed = new WeakSet(); taskEvidenceObservers.set(state,observed);
  try { parseCoworkAuditRecords(records,state); } finally { taskEvidenceObservers.delete(state); }
  const calls = records.flatMap(r=>(Array.isArray(r.message?.content)?r.message.content:[])
    .filter(b=>b.type==='tool_use'&&b.name==='Task').map(b=>({record:r,block:b})));
  const ids=new Set(calls.map(x=>x.block.id));
  for(const r of records) {
    const related=ids.has(r.parent_tool_use_id)||(Array.isArray(r.message?.content)&&r.message.content.some(b=>
      b.type==='tool_use'&&b.name==='Task'||b.type==='tool_result'&&ids.has(b.tool_use_id)));
    if(related&&!observed.has(r))throw Error('unproven Task native association');
  }
  return calls.map(({record,block})=>{const o=state.taskChildSpawns?.[block.id];
    if(!o||o.ambiguous)throw Error('unproven Task native spawn');
    const childTexts=records.filter(r=>r.parent_tool_use_id===block.id&&r.type==='assistant')
      .flatMap(r=>Array.isArray(r.message?.content)?r.message.content.filter(b=>b.type==='text'&&typeof b.text==='string').map(b=>b.text.trim()):[]).filter(Boolean);
    const result=records.flatMap(r=>Array.isArray(r.message?.content)?r.message.content:[]).find(b=>b.type==='tool_result'&&b.tool_use_id===block.id);
    const last=childTexts.at(-1),returned=result?contentToText(result.content).trim():'';
    const folded=!!result&&!!last&&(!returned||clampBlock(last,CAPS.noteText)===returned||clampBlock(last,CAPS.noteText)===clampBlock(returned,CAPS.noteText));
    return {id:block.id,session:o.session,query:o.query,child_query:o.childQuery,prompt:o.prompt,
      narration_count:Math.max(0,childTexts.length-(folded?1:0)),

      assistant:o.assistant,spawn_ms:o.at,result_ms:o.resultAt??null,
      child_times:records.filter(r=>r.parent_tool_use_id===block.id).map(eventTimeMs)};
  });
}

function parseCoworkAuditRecords(records, state) {
  const st = state && typeof state === 'object' ? state : {};
  if (!st.openTools || typeof st.openTools !== 'object') st.openTools = {};
  if (!st.children || typeof st.children !== 'object') st.children = { byId: {}, count: 0 };
  const events = [];
  const taskSpawns = st.taskChildSpawns || (st.taskChildSpawns = Object.create(null));
  const taskHumans = st.taskChildHumanValidity || (st.taskChildHumanValidity = Object.create(null));
  const questionScope=st.questionScope||(st.questionScope={session:'',generation:0,queries:{}});
  if(!questionScope.seenQueries)questionScope.seenQueries=new Set();
  if(!questionScope.queryTimes)questionScope.queryTimes={};
  const questionLocal=obj=>(obj.provider==null||obj.provider===''||normalizedCoworkProvider(obj.provider)==='claude_cowork')
    &&(obj.source==null||obj.source===''||typeof obj.source==='string'&&obj.source.toLowerCase()==='local')
    &&['host','remote_host','hostname','remoteHost'].every(k=>obj[k]==null||obj[k]===''||['local','localhost'].includes(String(obj[k]).toLowerCase()));
  const questionOrigin=(obj,lane,missingParent=false)=>{
    if(!questionScope.session||obj.session_id!==questionScope.session||!questionLocal(obj))return null;
    if(Object.hasOwn(obj,'parent_tool_use_id')){
      if(obj.parent_tool_use_id!==(lane||null))return null;
    }else if(!missingParent)return null;
    if(lane){const spawn=st.openTools[lane];
      if(!/^toolu_[A-Za-z0-9_-]{1,180}$/.test(lane)||!spawn||spawn.name!=='Agent'||spawn.questionOrigin?.session!==questionScope.session
        ||spawn.questionOrigin?.generation!==questionScope.generation)return null;}
    return {session:questionScope.session,generation:questionScope.generation,lane:lane||null,
      query:questionScope.queries[lane||'root']||`init:${questionScope.generation}`};
  };
  const sameQuestionOrigin=(a,b)=>!!a&&!!b&&a.session===b.session&&a.generation===b.generation&&a.lane===b.lane&&a.query===b.query;
  const nativeHumanId=obj=>typeof obj.uuid==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(obj.uuid);
  const humanBodyKey=obj=>{
    if(!obj.message||typeof obj.message!=='object'||Array.isArray(obj.message))return '';
    const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'
      ?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
    try{const raw=JSON.stringify(canonical(obj.message));return Buffer.byteLength(raw,'utf8')<=DEFAULT_TAIL_BYTES
      ?require('crypto').createHash('sha256').update(raw).digest('hex'):'';}catch(_){return '';}
  };
  const advanceParentQuery=(uuid,at)=>{
    if(questionScope.queries.root===uuid||questionScope.seenQueries.has(uuid)||at<(questionScope.queryTimes.root||0))return false;
    if(questionScope.queries.root){questionScope.generation++;questionScope.queries={};questionScope.queryTimes={};}
    questionScope.queries.root=uuid;questionScope.queryTimes.root=at;questionScope.seenQueries.add(uuid);
    while(questionScope.seenQueries.size>1000)questionScope.seenQueries.delete(questionScope.seenQueries.values().next().value);
    return true;
  };
  const questionInputKey=input=>{
    if(!boundedCoworkPermissionInput(input)||!Array.isArray(input.questions)||!input.questions.length)return '';
    if(input.questions.some(q=>!q||typeof q!=='object'||Array.isArray(q)
      ||Object.hasOwn(q,'multiSelect')&&typeof q.multiSelect!=='boolean'))return '';
    const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'
      ?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
    // The native permission sheet adds false defaults absent from the original tool input.
    return JSON.stringify(canonical({...input,questions:input.questions.map(q=>({...q,multiSelect:q.multiSelect===true}))}));
  };
  const questionToolAliasesMatch=(obj,id)=>['tool_use_id','toolUseID','toolUseId','tool_call_id'].every(k=>
    !Object.hasOwn(obj,k)||obj[k]==null||obj[k]===''||typeof obj[k]==='string'&&obj[k]===id);
  const resolveQuestionTool=(obj)=>{
    const inputKey=questionInputKey(obj.tool_input);if(!inputKey)return null;
    const tools=Object.values(st.openTools);if(tools.length>COWORK_PERMISSION_JOIN_MAX_OPEN_TOOLS)return null;
    const candidates=tools.filter(open=>open.name===COWORK_ASK_USER_QUESTION_TOOL
      &&/^toolu_[A-Za-z0-9_-]{1,180}$/.test(open.toolUseId||'')&&!open.joinAmbiguous&&open.originValid&&sameQuestionOrigin(open.questionOrigin,questionOrigin(obj,open.agentId,true))
      &&coworkPermissionJoinProvenanceMatches(open,obj)&&questionToolAliasesMatch(obj,open.toolUseId)
      &&questionInputKey(open.input)===inputKey&&open.joinStartMs>0&&eventTimeMs(obj)>0&&eventTimeMs(obj)>=open.joinStartMs);
    return candidates.length===1?candidates[0]:null;
  };
  const questionReplyMatches=(obj,g,lane,missingParent=false)=>sameQuestionOrigin(g.questionOrigin,questionOrigin(obj,lane,missingParent))
    &&questionToolAliasesMatch(obj,g.toolUseId)&&(!obj.tool_name||obj.tool_name===COWORK_ASK_USER_QUESTION_TOOL)
    &&eventTimeMs(obj)>0&&eventTimeMs(obj)>=g.start_ms;
  // Native Task* bodies are independent of tool labels/lifecycle. Each list is
  // owned by an exact native session, human query UUID and parent/child lane.
  const todo = st.nativeTodo || (st.nativeTodo = { session: '', queries: {}, seenQueries: new Set(), tools: new Map(), seenTools: new Set(), lists: {} });
  const todoId = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(value);
  const todoOrigin = (obj, childId, initializer = false) => {
    if (!todoId(obj.session_id) || todo.session && obj.session_id !== todo.session
      || (!initializer && !Object.hasOwn(obj, 'parent_tool_use_id'))
      || (Object.hasOwn(obj, 'parent_tool_use_id') && obj.parent_tool_use_id !== (childId || null))
      || obj.provider && normalizedCoworkProvider(obj.provider) !== 'claude_cowork'
      || obj.source && String(obj.source).toLowerCase() !== 'local'
      || ['host', 'remote_host', 'hostname', 'remoteHost'].some(k => obj[k] != null && obj[k] !== '' && !['local', 'localhost'].includes(obj[k]))) return null;
    return JSON.stringify([obj.session_id, childId || null, obj.provider || '', obj.source || '', ...['host', 'remote_host', 'hostname', 'remoteHost'].map(k => obj[k] ?? null)]);
  };
  const beginTodoQuery = (obj, childId) => {
    const origin = todoOrigin(obj, childId);
    const at = eventTimeMs(obj);
    if (!todo.session || !origin || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(obj.uuid || '') || !Number.isFinite(at) || at <= 0 || at < (todo.generationAt || 0) || obj.isMeta === true || obj.isCompactSummary === true) return;
    const lane = childId || 'root', previous = todo.queries[lane];
    if (previous?.uuid === obj.uuid || todo.seenQueries.has(obj.uuid) || previous && at <= previous.at) return;
    // Repeated text with a new native UUID is still a new query. This sidecar
    // does not change the existing prompt/lifecycle reducer's behavior.
    if (!childId) { todo.generationAt = at; todo.queries = {}; todo.tools.clear(); todo.seenTools.clear(); todo.lists = {}; }
    else { delete todo.lists[lane]; for (const [id, tool] of todo.tools) if (tool.lane === lane) todo.tools.delete(id); }
    if (!todo.session) todo.session = obj.session_id;
    todo.seenQueries.add(obj.uuid); while (todo.seenQueries.size > 1000) todo.seenQueries.delete(todo.seenQueries.values().next().value);
    todo.queries[lane] = { uuid: obj.uuid, origin, at };
  };
  const beginTodoTool = (obj, block, childId, ts) => {
    if (!['TaskCreate', 'TaskUpdate'].includes(block.name) || !todoId(block.id) || !Number.isFinite(ts) || ts <= 0) return;
    const lane = childId || 'root', query = todo.queries[lane], origin = todoOrigin(obj, childId);
    if (!query || query.origin !== origin || todo.seenTools.has(block.id) || todo.seenTools.size >= 1000) {
      // Reusing an exact tool ID is ambiguous, including across sibling lanes.
      if (todo.seenTools.has(block.id)) todo.tools.delete(block.id); return;
    }
    const input = require('../extensions/chat-watch/code-watch-signals').projectTaskInput(block.name, block.input);
    if (!input || todo.tools.size >= 100) return;
    todo.seenTools.add(block.id); todo.tools.set(block.id, { name: block.name, input, lane, query: query.uuid, origin, ts });
  };
  const completeTodoTool = (obj, block, childId, ts, resultCount) => {
    const tool = todo.tools.get(block.tool_use_id); if (!tool) return;
    const lane = childId || 'root', query = todo.queries[lane], origin = todoOrigin(obj, childId);
    if (lane !== tool.lane || origin !== tool.origin || query?.uuid !== tool.query || !Number.isFinite(ts) || ts < tool.ts) return;
    todo.tools.delete(block.tool_use_id); if (block.is_error === true) return;
    const projector = require('../extensions/chat-watch/code-watch-signals').projectTaskResult;
    let body = block.content;
    if (typeof body === 'string' && body.length <= 16384) { try { body = JSON.parse(body); } catch { body = null; } }
    const result = projector(body) || (resultCount === 1 ? projector(obj.tool_use_result) : null);
    if (!result) return;
    const scratch = todo.lists[lane] || (todo.lists[lane] = { claudeTasks: { order: [], byId: Object.create(null), lastKey: '' } });
    if (tool.name === 'TaskUpdate' && !Object.hasOwn(scratch.claudeTasks.byId, tool.input.taskId)) return;
    const event = require('./cowork_content_feed').sdkTaskTodoEvent(scratch, ts, tool.name, tool.input, result);
    if (event) events.push(stamp({ ...event, cowork_native_todo_query_id: tool.query,
      cowork_native_todo_tool_use_id: block.tool_use_id, cowork_native_todo_session_id: obj.session_id,
      todo_source: 'native-cowork-audit-task-result' }, childId));
  };

  const stamp = (ev, agentId) => {
    if (!agentId) return ev;
    const child = st.children.byId[agentId];
    ev.agent_id = agentId;
    if (child && child.name) ev.agent_name = child.name;
    if (child && child.type) ev.agent_type = child.type;
    return ev;
  };
  // Task is a native declared spawn, not a name-only alias for Agent. Keep
  // Agent's retained behavior unchanged; admit this extra shape only with an
  // initialized local session/current human and exact typed inline association.
  const taskAliases = (obj, id) => ['parentToolUseID', 'parentToolUseId'].every(k =>
    !Object.hasOwn(obj, k) || obj[k] === id);
  const taskQuery = (obj, q) => (obj.user_message_uuid == null || obj.user_message_uuid === q)
    && (obj.user_message_uuids == null || Array.isArray(obj.user_message_uuids)
      && obj.user_message_uuids.length === 1 && obj.user_message_uuids[0] === q);
  // Task requires one canonical human body per exact native session/UUID.
  // Frontend/SDK echoes may repeat it, but a conflicting copy is sticky and
  // cannot recover a Task association by later repeating the original body.
  const taskHumanKey = (session, query) => JSON.stringify([session, query]);
  const taskHumanCurrent = (session, query, outerSession) => {
    const own = taskHumans[taskHumanKey(session, query)];
    if (!own || own.valid !== true || !own.body) return false;
    if (!outerSession || outerSession === session) return true;
    const outer = taskHumans[taskHumanKey(outerSession, query)];
    return outer?.valid === true && outer.body === own.body;
  };
  const taskScopeCurrent = o => o && !o.ambiguous && !o.closed && !questionScope.pendingFrontend
    && taskHumanCurrent(o.session, o.query, o.outerSession)
    && o.session === questionScope.session && o.generation === questionScope.generation
    && o.query === questionScope.queries.root;
  const taskTypedLocal = (obj, role) => obj.type === role && obj.message?.role === role
    && obj.session_id === questionScope.session && questionLocal(obj)
    && ['isMeta','isCompactSummary','isSidechain','isApiErrorMessage'].every(k=>obj[k]==null||obj[k]===false);
  const rememberTaskSpawn = (obj, block) => {
    const id = block.id;
    if (typeof id !== 'string' || !/^toolu_[A-Za-z0-9_-]{1,180}$/.test(id)) return;
    if (Object.hasOwn(taskSpawns, id)) { taskSpawns[id].ambiguous = true; return; }
    if (Object.keys(taskSpawns).length >= 1000) return;
    const input = block.input, inventory = st.taskChildInventory, at = eventTimeMs(obj);
    const q = questionScope.queries.root;
    const valid = inventory?.session === questionScope.session && inventory.task && inventory.generalPurpose
      && nativeHumanId({uuid:q}) && st.nativeParentPromptUuid === q
      && taskHumanCurrent(questionScope.session, q, questionScope.outerSession) && inventory.at > 0
      && inventory.at <= at && taskTypedLocal(obj, 'assistant') && nativeHumanId(obj)
      && obj.parent_tool_use_id === null && taskAliases(obj, null) && taskQuery(obj, q)
      && !questionScope.pendingFrontend && at > 0 && at >= (questionScope.queryTimes.root || 0)
      && block.caller?.type === 'direct' && boundedCoworkPermissionInput(input)
      && Object.keys(input).every(k => ['description','subagent_type','model','prompt','run_in_background'].includes(k))
      && input.subagent_type === 'general-purpose' && typeof input.prompt === 'string' && input.prompt.length > 0
      && (input.description == null || typeof input.description === 'string')
      && (input.model == null || typeof input.model === 'string')
      && (input.run_in_background == null || input.run_in_background === false);
    if (valid) taskEvidenceObservers.get(st)?.add(obj);
    taskSpawns[id] = { session:questionScope.session, outerSession:questionScope.outerSession, generation:questionScope.generation,
      query:q, at, assistant:obj.uuid, prompt:valid ? input.prompt : '', ambiguous:!valid, closed:false, childQuery:null };
  };
  const taskChildRow = (obj, id, open) => {
    const o = taskSpawns[id], at = eventTimeMs(obj);
    if (!taskScopeCurrent(o) || !open || open.name !== 'Task' || open.joinAmbiguous
      || !taskTypedLocal(obj, obj.type) || !['user','assistant'].includes(obj.type)
      || !taskAliases(obj,id) || at < o.at || at <= 0) return false;
    if (!o.childQuery) {
      if (obj.type !== 'user' || !nativeHumanId(obj) || hasToolResultContent(getMessageContent(obj))
        || contentToText(getMessageContent(obj)) !== o.prompt) return false;
      o.childQuery = obj.uuid; o.childAt = at;
    }
    return at >= o.childAt && at >= (o.lastChildAt || o.childAt) && taskQuery(obj,o.childQuery)
      && (obj.type !== 'user' || hasToolResultContent(getMessageContent(obj))
        || obj.uuid === o.childQuery && contentToText(getMessageContent(obj)) === o.prompt);
  };
  const taskParentResult = (obj, block, id) => {
    const o = taskSpawns[id], at = eventTimeMs(obj), status = obj.tool_use_result?.status;
    return taskScopeCurrent(o) && o.childQuery && taskTypedLocal(obj,'user')
      && obj.parent_tool_use_id === null && taskAliases(obj,null) && taskQuery(obj,o.query)
      && (obj.sourceToolAssistantUUID == null || obj.sourceToolAssistantUUID === o.assistant)
      && at >= o.childAt && at >= (o.lastChildAt || o.childAt)
      && (block.is_error == null || typeof block.is_error === 'boolean')
      && block.is_error !== true && (status == null || status === 'completed');
  };
  // A record belongs to a child lane when its parent_tool_use_id names a KNOWN spawn. Register the
  // child lazily the first time we see it (its spawning tool_use was already opened before it ran).
  const childIdFor = (obj) => {
    const ptu = obj && typeof obj.parent_tool_use_id === 'string' ? obj.parent_tool_use_id : '';
    if (!ptu) return null;
    const openTask = st.openTools[ptu];
    if (Object.hasOwn(taskSpawns,ptu)) {
      if (!taskChildRow(obj,ptu,openTask)) return null;
      taskSpawns[ptu].lastChildAt = eventTimeMs(obj);
      taskEvidenceObservers.get(st)?.add(obj);
      if (!st.children.byId[ptu]) st.children.byId[ptu] = { name:openTask.spawnName || '', type:'', order:st.children.count++ };
      return ptu;
    }
    if (!st.children.byId[ptu]) {
      const open = st.openTools[ptu];
      // Cowork also uses parent_tool_use_id on progress records for ordinary long-running tools.
      // Only an exact Agent spawn can create a child lane; otherwise a Bash progress/result pair
      // would be promoted into a phantom subagent as soon as an incremental consumer observed it.
      if (!open || open.name !== 'Agent') return null;
      st.children.byId[ptu] = { name: open.spawnName || '', type: '', order: st.children.count++ };
    }
    return ptu;
  };
  const flushPendingTextAsNote = () => {
    if (st.pendingText && st.pendingText.text) {
      events.push(stamp(
        { abs_ms: st.pendingText.abs_ms, kind: 'note', text: clampBlock(st.pendingText.text, CAPS.noteText) },
        st.pendingText.agentId
      ));
    }
    st.pendingText = null;
  };
  const emitMetaModel = (absMs, model) => {
    const m = typeof model === 'string' ? model.trim() : '';
    if (m && st.metaModel !== m) {
      st.metaModel = m;
      events.push({ abs_ms: absMs, kind: 'meta', model: m });
    }
  };
  // Per-child model (parity): a cowork child runs its OWN model (e.g. a haiku worker under a sonnet
  // parent). Emit a child-attributed meta once per model change so lifecycleForEvents surfaces the
  // child's model on its row. Absent-honest — never emitted when the child record carries no model.
  const emitChildMetaModel = (absMs, agentId, model) => {
    const m = typeof model === 'string' ? model.trim() : '';
    if (!m || !agentId) return;
    const child = st.children.byId[agentId];
    if (child && child.metaModel === m) return;
    if (child) child.metaModel = m;
    events.push(stamp({ abs_ms: absMs, kind: 'meta', model: m }, agentId));
  };
  const emitPrimaryPrompt=(promptRaw,at,uuid)=>{
    const promptText=clamp(promptRaw,CAPS.promptText);if(!promptText)return;
    st.lastPromptText=promptText;st.nativeParentPromptUuid=uuid||'';st.pendingText=null;st.pendingGate=null;st.openTools={};
    st.children={byId:{},count:0};st.metaModel=null;
    events.push({abs_ms:at,kind:'prompt',text:promptText,full_prompt:promptRaw.slice(0,4000),prompt_origin:'human'});
  };

  for (const obj of Array.isArray(records) ? records : []) {
    if (!obj || typeof obj !== 'object') continue;
    let nativeParentChanged=false,nativeParentEcho=false,nativeParentWithheld=false;
    const human=obj.type==='user'&&!hasToolResultContent(getMessageContent(obj))&&obj.isMeta!==true&&obj.isCompactSummary!==true;
    const parentHuman=human&&obj.parent_tool_use_id===null&&nativeHumanId(obj)&&questionLocal(obj)
      &&typeof obj.session_id==='string'&&/^[A-Za-z0-9._:-]{1,200}$/.test(obj.session_id)&&eventTimeMs(obj)>0;
    if (parentHuman) {
      const key = taskHumanKey(obj.session_id, obj.uuid), prior = taskHumans[key], body = humanBodyKey(obj);
      if (Object.hasOwn(taskHumans,key) || Object.keys(taskHumans).length < 1000) {
        const valid = (!prior || prior.valid === true && prior.body === body) && !!body
          && obj.message?.role === 'user'
          && ['isMeta','isCompactSummary','isSidechain','isApiErrorMessage'].every(k=>obj[k]==null||obj[k]===false)
          && (obj.origin == null || obj.origin.kind === 'human');
        taskHumans[key] = { body: prior?.body || body, valid };
        if (!valid) for (const spawn of Object.values(taskSpawns)) {
          if (spawn.query === obj.uuid && (spawn.session === obj.session_id || spawn.outerSession === obj.session_id))
            spawn.ambiguous = true;
        }
      }
    }
    if(parentHuman&&!obj.isReplay&&!questionScope.session){
      const key=humanBodyKey(obj);if(key&&!questionScope.pendingFrontend)questionScope.pendingFrontend={
        session:obj.session_id,uuid:obj.uuid,body:key,at:eventTimeMs(obj),prompt:getHumanUserText(obj).slice(0,4000),initial:true};
    }
    if(obj.type==='system'&&obj.subtype==='init'&&typeof obj.session_id==='string'&&/^[A-Za-z0-9._:-]{1,200}$/.test(obj.session_id)&&questionLocal(obj)
      &&(!Object.hasOwn(obj,'parent_tool_use_id')||obj.parent_tool_use_id===null)&&!questionScope.session){
      questionScope.session=obj.session_id;questionScope.generation=1;
    }
    if(parentHuman&&questionScope.session){
      const body=humanBodyKey(obj),pending=questionScope.pendingFrontend;
      if(obj.session_id===questionScope.session&&obj.isReplay===true&&pending&&body&&pending.body===body&&pending.uuid===obj.uuid
        &&(pending.initial&&!questionScope.outerSession||pending.session===questionScope.outerSession)){
        if(pending.initial&&pending.session!==questionScope.session)questionScope.outerSession=pending.session;
        questionScope.pendingFrontend=null;
        if(advanceParentQuery(obj.uuid,pending.at)){
          beginTodoQuery(obj,null);
          if(!pending.initial)emitPrimaryPrompt(pending.prompt,pending.at,obj.uuid);
        }
      }else if(obj.session_id===questionScope.session&&obj.isReplay===true&&!pending&&!questionScope.queries.root&&body){
        // A cold slice can contain only the initialized SDK's own replay. Its
        // UUID scopes later tools, but it supplies no new human prompt or clock.
        if(advanceParentQuery(obj.uuid,eventTimeMs(obj)))beginTodoQuery(obj,null);
      }else if(obj.session_id!==questionScope.session&&!obj.isReplay){
        nativeParentWithheld=true;
        if(obj.session_id===questionScope.outerSession&&body&&!questionScope.seenQueries.has(obj.uuid)
          &&eventTimeMs(obj)>=(questionScope.queryTimes.root||0)
          &&(!pending||eventTimeMs(obj)>=pending.at&&pending.uuid!==obj.uuid))questionScope.pendingFrontend={
            session:obj.session_id,uuid:obj.uuid,body,at:eventTimeMs(obj),prompt:getHumanUserText(obj).slice(0,4000),initial:false};
      }else if(obj.session_id===questionScope.session&&!obj.isReplay){
        nativeParentEcho=questionScope.queries.root===obj.uuid;
        nativeParentChanged=advanceParentQuery(obj.uuid,eventTimeMs(obj));
        nativeParentWithheld=!nativeParentEcho&&!nativeParentChanged;
        if(nativeParentChanged)questionScope.pendingFrontend=null;
      }
    }
    // Native replay echoes may establish the initial query UUID inside the initialized SDK
    // session. They still emit no duplicate prompt and cannot replace an already known query.
    if(obj.type==='user'&&obj.session_id===questionScope.session&&questionLocal(obj)
      &&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(obj.uuid||'')&&!hasToolResultContent(getMessageContent(obj))
      &&obj.isMeta!==true&&obj.isCompactSummary!==true){
      const lane=typeof obj.parent_tool_use_id==='string'?obj.parent_tool_use_id:null;
      const previous=questionScope.queries[lane||'root'],at=eventTimeMs(obj);
      if(lane&&questionOrigin(obj,lane)&&previous!==obj.uuid&&!questionScope.seenQueries.has(obj.uuid)
        &&(!obj.isReplay||!previous)&&Number.isFinite(at)&&at>0&&at>=(questionScope.queryTimes[lane||'root']||0)){
        questionScope.queries[lane||'root']=obj.uuid;
        questionScope.queryTimes[lane||'root']=at;questionScope.seenQueries.add(obj.uuid);
        while(questionScope.seenQueries.size>1000)questionScope.seenQueries.delete(questionScope.seenQueries.values().next().value);
      }
    }
    if (obj.isReplay === true) continue; // a replayed record duplicates one we already saw
    const ts = eventTimeMs(obj) || st.lastTs || 0;
    if (ts) st.lastTs = ts;
    const type = obj.type;
    if (type === 'system' && obj.subtype === 'init' && !obj.parent_tool_use_id && !todo.session && todoOrigin(obj, null, true)) todo.session = obj.session_id;
    if (type === 'system' && obj.subtype === 'init' && obj.session_id === questionScope.session
      && (!Object.hasOwn(obj,'parent_tool_use_id') || obj.parent_tool_use_id === null)) {
      const validTaskInit = questionLocal(obj) && taskAliases(obj,null)
        && ['isMeta','isCompactSummary','isSidechain','isApiErrorMessage'].every(k=>obj[k]==null||obj[k]===false);
      st.taskChildInventory = { session:obj.session_id, at:eventTimeMs(obj),
        task:validTaskInit && Array.isArray(obj.tools) && obj.tools.includes('Task'),
        generalPurpose:Array.isArray(obj.agents) && obj.agents.includes('general-purpose') };
    }
    const childId = childIdFor(obj); // null on the parent lane
    // A rejected/stale Task child record is not parent narration or metadata.
    if (!childId && typeof obj.parent_tool_use_id === 'string'
      && (Object.hasOwn(taskSpawns,obj.parent_tool_use_id) || st.openTools[obj.parent_tool_use_id]?.name === 'Task')) continue;
    if (type === 'user' && !hasToolResultContent(getMessageContent(obj)) && getHumanUserText({ ...obj, parent_tool_use_id: null })) beginTodoQuery(obj, childId);

    // The terminal result: the LAST assistant text before it is the stop (Cowork has no dedicated
    // last_assistant_message field). result.result echoes it — used only as a fallback. A child's
    // pending text is NOT the parent's stop → flush it as a child note first.
    if (type === 'result') {
      if (st.pendingText && st.pendingText.agentId) flushPendingTextAsNote();
      const stopText = (st.pendingText && st.pendingText.text) || String(obj.result || '').trim();
      const stopAbs = (st.pendingText && st.pendingText.abs_ms) || ts;
      if (stopText) events.push({ abs_ms: stopAbs, kind: 'stop', text: clampBlock(stopText, CAPS.stopText) });
      st.pendingText = null;
      continue;
    }

    if (type === 'assistant') {
      const content = getMessageContent(obj);
      if (!childId) emitMetaModel(ts, obj.message && obj.message.model); // parent-lane model
      else emitChildMetaModel(ts, childId, obj.message && obj.message.model); // per-child model (parity)
      const blocks = Array.isArray(content)
        ? content
        : typeof content === 'string' && content
          ? [{ type: 'text', text: content }]
          : [];
      for (const b of blocks) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text') {
          const txt = typeof b.text === 'string' ? b.text.trim() : '';
          if (!txt) continue;
          flushPendingTextAsNote(); // a superseded text was mid-turn narration → a note
          st.pendingText = { text: txt, abs_ms: ts, agentId: childId };
          // Remember a child's latest narration so its terminal `stop` (emitted at the Agent
          // tool_result) can carry the child's final message as stop-text (parity) — cowork has no
          // last_assistant field. Redacted-in-bank, real live; absent-honest when it never narrated.
          if (childId && st.children.byId[childId]) st.children.byId[childId].lastText = txt;
        } else if (b.type === 'tool_use') {
          beginTodoTool(obj, b, childId, eventTimeMs(obj));
          flushPendingTextAsNote(); // narration precedes the tool call → a note
          const name = typeof b.name === 'string' ? b.name.trim() : '';
          if (!name) continue;
          events.push(stamp({ abs_ms: ts, kind: 'tool_start', name, detail: coworkToolStartDetail(name, b.input) }, childId));
          const toolKey = b.id || `#${name}`;
          const rawParent = Object.prototype.hasOwnProperty.call(obj, 'parent_tool_use_id')
            ? obj.parent_tool_use_id
            : undefined;
          const originValid = rawParent === null
            || (typeof rawParent === 'string' && rawParent && childId === rawParent);
          if (name === 'Task') rememberTaskSpawn(obj,b);
          st.openTools[toolKey] = {
            name,
            start_ms: ts,
            agentId: childId,
            spawnName: coworkSpawnName(b.input),
            toolUseId: typeof b.id === 'string' && b.id ? b.id : '',
            joinAmbiguous: Boolean(st.openTools[toolKey]),
            joinStartMs: eventTimeMs(obj),
            originValid,
            input: b.input,
            sessionId: typeof obj.session_id === 'string' ? obj.session_id : '',
            provider: typeof obj.provider === 'string' ? obj.provider : '',
            source: typeof obj.source === 'string' ? obj.source : '',
            questionOrigin:questionOrigin(obj,childId),
          };
        }
      }
      continue;
    }

    // Any non-assistant, non-result record: a pending assistant text is now known to be mid-turn.
    flushPendingTextAsNote();

    if (type === 'user') {
      const content = getMessageContent(obj);
      if (hasToolResultContent(content)) {
        for (const b of content) {
          if (!b || typeof b !== 'object' || b.type !== 'tool_result') continue;
          completeTodoTool(obj, b, childId, eventTimeMs(obj), content.filter(c => c?.type === 'tool_result').length);
          const id = b.tool_use_id;
          const isErr = b.is_error === true;
          if (Object.hasOwn(taskSpawns,id)) {
            if (!taskParentResult(obj,b,id)) continue;
            taskEvidenceObservers.get(st)?.add(obj); taskSpawns[id].resultAt = ts;
          }
          // An Agent tool_result closes the parent's spawn tool AND terminates its child (done).
          if (id != null && st.children.byId[id]) {
            const open = st.openTools[id] || null;
            events.push({ abs_ms: ts, kind: 'tool_end', name: (open && open.name) || 'Agent', detail: '', ok: !isErr });
            // child terminal row + stop-text (parity). The child's final message is the Agent
            // tool_result CONTENT (what the parent receives — cowork's analog of codex's
            // last_assistant_message; redacted-in-bank, real live), falling back to the child's last
            // narration when the result has no text. An identical trailing note is folded by
            // withoutRedundantTerminalNote → shown once, in the green terminal. Absent-honest ('').
            const resultText = contentToText(b.content).trim();
            const childLastText = (st.children.byId[id] && st.children.byId[id].lastText) || '';
            const stopText = resultText || childLastText;
            events.push(stamp({ abs_ms: ts, kind: 'stop', text: stopText ? clampBlock(stopText, CAPS.stopText) : '' }, id));
            if (Object.hasOwn(taskSpawns,id)) taskSpawns[id].closed = true;
            if (id != null) delete st.openTools[id];
            continue;
          }
          const open = id != null && st.openTools[id] ? st.openTools[id] : null;
          const g = st.pendingGate;
          // A parent lane is a real null owner, not a reason to borrow a pending child's lane.
          const laneId = open ? open.agentId : childId;
          const closesGate = g && g.toolUseId && id === g.toolUseId;
          if(closesGate&&g.kind==='question'&&(!questionReplyMatches(obj,g,g.agentId,true)
            ||!open||open.joinAmbiguous||!sameQuestionOrigin(open.questionOrigin,g.questionOrigin)))continue;
          if (closesGate) {
            const answered = stamp({ abs_ms: ts, kind: 'gate_answered', waited_ms: Math.max(0, ts - g.start_ms) }, g.kind==='question'?g.agentId:laneId);
            if (g.kind === 'question') {
              const answerEnvelope=content.filter(block=>block?.type==='tool_result').length===1?obj:{...obj,tool_use_result:undefined};
              const answers = !isErr&&coworkAnswersFromToolResult(answerEnvelope, b);
              if (answers) answered.answers = answers;
            }
            events.push(answered);
            events.push(stamp({
              abs_ms: ts, kind: 'tool_end',
              name: (open && open.name) || g.tool_name || COWORK_ASK_USER_QUESTION_TOOL,
              detail: '', ok: !isErr,
            }, laneId));
            st.pendingGate = null;
            if (id != null) delete st.openTools[id];
          } else if (open) {
            events.push(stamp({ abs_ms: ts, kind: 'tool_end', name: open.name, detail: '', ok: !isErr }, laneId));
            delete st.openTools[id];
          }
        }
        continue;
      }
      // A child's own user instruction starts its child query, never a parent
      // turn. A parent human prompt starts a new turn: wipe the carry (gates/steps never span
      // prompts) and fold an identical consecutive prompt (echo).
      if (childId) {
        const childText = compactText(contentToText(content));
        if (childText && obj.isMeta !== true && obj.isCompactSummary !== true) events.push(stamp({ abs_ms: ts, kind: 'prompt',
          text: clamp(childText, CAPS.promptText), full_prompt: childText.slice(0, 4000),
          prompt_origin: 'child', native_child_query: true }, childId));
        continue;
      }
      const promptRaw = getHumanUserText(obj);
      if (promptRaw) {
        if(nativeParentWithheld||nativeParentEcho&&st.lastPromptText)continue;
        if(questionScope.session&&nativeHumanId(obj)&&(!parentHuman||obj.session_id!==questionScope.session))continue;
        const promptText = clamp(promptRaw, CAPS.promptText);
        if (promptText && (nativeParentChanged||promptText !== st.lastPromptText))emitPrimaryPrompt(promptRaw,ts,nativeHumanId(obj)?obj.uuid:'');
      }
      continue;
    }

    if (type === 'system' && obj.subtype === 'init') {
      emitMetaModel(ts, obj.model);
      continue;
    }

    if (type === 'system' && obj.subtype === 'permission_request') {
      const gateKind = coworkPermissionRequestGateKind(obj);
      let gateAgentId = childId;
      let gateTool = null;
      if(gateKind==='question'){
        gateTool=resolveQuestionTool(obj);if(!gateTool)continue;
        gateAgentId=gateTool.agentId||null;
      }
      // WB25's system permission requests omit parent_tool_use_id even though the immediately
      // preceding structured assistant tool-use retains it. Only reconstruct that absent field
      // through one exact, same-session/local-Cowork, bounded open-tool identity. A missing or
      // ambiguous candidate emits no gate pair: treating it as the parent lane would turn unknown
      // origin into false parent evidence in the raw composite verdict.
      else if (gateKind === 'permission'
        && !Object.prototype.hasOwnProperty.call(obj, 'parent_tool_use_id')) {
        const joined = resolveCoworkPermissionOrigin(st.openTools, obj, eventTimeMs(obj));
        if (!joined) continue;
        gateAgentId = joined.agentId || null;
        gateTool = joined;
      } else {
        // A native owner field identifies the lane. Bind its one matching open tool now, so
        // interleaved results or a denial cannot close another call with the same tool name.
        const candidates = Object.values(st.openTools).filter((open) =>
          open.toolUseId && !open.joinAmbiguous && open.name === obj.tool_name
          && (open.agentId || null) === gateAgentId);
        if (candidates.length === 1) gateTool = candidates[0];
        else {
          const joined = resolveCoworkPermissionOrigin(st.openTools, obj, eventTimeMs(obj));
          if (joined && (joined.agentId || null) === gateAgentId) gateTool = joined;
        }
      }
      const input = obj.tool_input && typeof obj.tool_input === 'object' ? obj.tool_input : null;
      const gate = { abs_ms: ts, kind: 'gate_open', gate_kind: gateKind };
      if (gateKind === 'question') {
        const questions = normalizeQuestions(input ? input.questions : null);
        if (questions) gate.questions = questions;
      } else {
        const toolName = typeof obj.tool_name === 'string' ? obj.tool_name.trim() : '';
        const summary = summarizeToolInput(input, { questionSummary: true });
        if (toolName && summary) gate.command = `${toolName}: ${summary}`.slice(0, CAPS.command);
        else if (summary) gate.command = summary;
        else if (toolName) gate.command = toolName;
      }
      // A child-originated permission/question request carries the same parent_tool_use_id as the
      // child's assistant/tool records. Preserve that lane on BOTH halves of the gate. Without
      // this stamp a Cowork child gate was flattened into the parent lane even though the audit had
      // exact attribution, making the Gauntlet child-origin checkpoint impossible to prove.
      events.push(stamp(gate, gateAgentId));
      st.pendingGate = {
        uuid: typeof obj.uuid === 'string' ? obj.uuid : '',
        kind: gateKind,
        start_ms: ts,
        tool_name: typeof obj.tool_name === 'string' ? obj.tool_name.trim() : '',
        agentId: gateAgentId,
        toolUseId: gateTool ? gateTool.toolUseId : '',
        sessionId: typeof obj.session_id === 'string' ? obj.session_id : '',
        ...(gateKind==='question'?{questionOrigin:gateTool.questionOrigin}:{}),
      };
      continue;
    }

    if (type === 'system' && obj.subtype === 'permission_response') {
      const g = st.pendingGate;
      if(g?.kind==='question'&&(!g.uuid||obj.uuid!==g.uuid||!questionReplyMatches(obj,g,g.agentId,true)))continue;
      if (g && !g.toolUseId) {
        // A bounded cold tail can contain the request/response but miss the earlier tool_use.
        // Exact native request identity resolves that gate; it does not identify a tool to end
        // or let a later unrelated tool_result supply answers for this question.
        const exactResponse = g.uuid && obj.uuid === g.uuid
          && g.sessionId && obj.session_id === g.sessionId
          && g.tool_name && obj.tool_name === g.tool_name;
        const resolved = obj.granted === false
          || (obj.granted === true && ['once', 'always'].includes(obj.decision));
        if (exactResponse && resolved) {
          events.push(stamp(
            { abs_ms: ts, kind: 'gate_answered', waited_ms: Math.max(0, ts - g.start_ms) },
            g.agentId,
          ));
          st.pendingGate = null;
        }
        continue;
      }
      if (g && (!g.uuid || !obj.uuid || g.uuid === obj.uuid)) {
        // A DENIED permission never yields a tool_result — close the gate here; a GRANT waits for
        // the tool_result (which carries the answers for a question).
        if (obj.granted === false) {
          events.push(stamp(
            { abs_ms: ts, kind: 'gate_answered', waited_ms: Math.max(0, ts - g.start_ms) },
            g.agentId,
          ));
          const deniedTool = g.toolUseId && st.openTools[g.toolUseId];
          if (deniedTool && (g.kind!=='question'||!deniedTool.joinAmbiguous&&sameQuestionOrigin(deniedTool.questionOrigin,g.questionOrigin))) {
            events.push(stamp(
              { abs_ms: ts, kind: 'tool_end', name: deniedTool.name, detail: '', ok: false },
              deniedTool.agentId,
            ));
            delete st.openTools[g.toolUseId];
          }
          st.pendingGate = null;
        } else {
          g.granted = true;
        }
      }
      continue;
    }
    // status / rate_limit / other lifecycle records carry no LiveTurnEvent content.
  }
  return { events };
}

module.exports = {
  DEFAULT_MAX_RUNS,
  DEFAULT_TAIL_BYTES,
  DEFAULT_MAIN_LOG_TAIL_BYTES,
  COWORK_ASK_USER_QUESTION_TOOL,
  coworkPermissionRequestGateKind,
  parseCoworkAuditRecords,
  inspectCoworkTaskRecords,
  parseCoworkQuestionAnswerPairs,
  parseJsonlLines,
  getHumanUserText,
  eventTimeMs,
  getClaudeCoworkRoot,
  getClaudeMainLogPath,
  assertAllowedCoworkAuditPath,
  discoverClaudeCoworkRuns,
  coworkTurnCompletedSince,
  claudeCoworkMainLogCancelledSince,
  claudeMainLogHasCoworkStopForSession,
  coworkWatchActiveGenerationSince,
  latestCoworkUserPreviewFromTail,
  classifyCoworkActiveGenerationFromText,
  isCoworkRateLimitRejection,
  isCoworkCancelledResult,
  isCoworkAskUserQuestionPermissionRequest,
  isCoworkPermissionResponse,
  isCompletedCoworkResult,
  getHumanUserText,
};
