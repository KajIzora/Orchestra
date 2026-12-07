const fs = require('fs');
const fsp = fs.promises;
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const { execFile } = require('child_process');
const { applyActiveGenerationStaleCutoff, toIso } = require('./active_generation');
const {
  getAntigravityBrainRoots,
  isAntigravityTranscriptPath,
} = require('./antigravity_hook_signals');
const { evaluateAgyTranscriptIdleCompletion, DEFAULT_INFLIGHT_MAX_MS } = require('./antigravity_transcript_idle');
const { getAgyAppConversationsDir, getAgyIdeConversationsDir } = require('./antigravity_cli_tracker');
const { cachedAgyAppConversationModel } = require('./agy_app_model');

const DEFAULT_MAX_RUNS = 20;
const DEFAULT_TAIL_BYTES = Math.max(
  256 * 1024,
  Number.parseInt(process.env.GEMINI_LOG_TAIL_BYTES || String(4 * 1024 * 1024), 10) || 4 * 1024 * 1024
);
const execFileAsync = promisify(execFile);

function getGeminiRoot(homeDir = os.homedir()) {
  return path.resolve(path.join(homeDir, '.gemini'));
}

function getGeminiProjectsIndexPath(homeDir = os.homedir()) {
  return path.resolve(path.join(getGeminiRoot(homeDir), 'projects.json'));
}

function getGeminiTmpRoot(homeDir = os.homedir()) {
  return path.resolve(path.join(getGeminiRoot(homeDir), 'tmp'));
}

// The old Gemini CLI kept its chats under ~/.gemini/tmp; it is not supported (Kaj, 2026-11-21). True only for a path
// whose resolved form is that root or inside it. Antigravity (agy-cli, agy-app) writes under its brain folders.
function isLegacyGeminiCliTranscriptPath(transcriptPath, homeDir = os.homedir()) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) return false;
  return isUnderAllowedRoot(path.resolve(transcriptPath.trim()), getGeminiTmpRoot(homeDir));
}


function isUnderAllowedRoot(resolved, allowedRoot) {
  const prefix = allowedRoot.endsWith(path.sep) ? allowedRoot : `${allowedRoot}${path.sep}`;
  return resolved === allowedRoot || resolved.startsWith(prefix);
}

function assertAllowedGeminiTranscriptPath(transcriptPath, homeDir = os.homedir()) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) {
    throw new Error('transcript_path is required');
  }
  const resolved = path.resolve(transcriptPath.trim());
  const tmpRoot = getGeminiTmpRoot(homeDir);
  const brainRoots = getAntigravityBrainRoots(homeDir);
  const allowed =
    isUnderAllowedRoot(resolved, tmpRoot) ||
    brainRoots.some((root) => isUnderAllowedRoot(resolved, root));
  if (!allowed) {
    throw new Error('transcript_path must be under ~/.gemini/tmp or antigravity brain');
  }
  if (!resolved.endsWith('.json') && !resolved.endsWith('.jsonl')) {
    throw new Error('transcript_path must be a .json or .jsonl file');
  }
  return resolved;
}

/**
 * Gemini CLI may emit AfterAgent between tool rounds while the JSONL transcript still shows an
 * active user turn. Do not let hook "idle" overwrite transcript-based "still generating".
 */
function applyGeminiHookHintMerge(run, hint) {
  if (!hint || !run) return;
  const transcriptGenerating = !!run.generating;
  if (hint.generating === true) {
    run.generating = true;
  } else if (!transcriptGenerating) {
    run.generating = false;
  }
  if (hint.last_user_preview) run.last_user_preview = hint.last_user_preview;
  if (hint.updated_at) {
    run.updated_at = hint.updated_at;
    run.mtime_ms = Math.max(run.mtime_ms || 0, Date.parse(hint.updated_at) || 0);
  }
}

function firstWords(text, maxWords = 10) {
  const one = sanitizeGeminiUserText(String(text || ''));
  if (!one) return '';
  const words = one.split(' ');
  if (words.length <= maxWords) return one;
  return `${words.slice(0, maxWords).join(' ')}…`;
}

function sanitizeGeminiUserText(text) {
  let one = String(text || '');
  const userRequestMatches = [...one.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi)];
  if (userRequestMatches.length) {
    one = userRequestMatches
      .map((m) => (typeof m[1] === 'string' ? m[1] : ''))
      .join(' ')
      .trim();
  }
  one = one.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ');
  one = one.replace(/<[^>]+>/g, ' ');
  one = one.replace(/\s+/g, ' ').trim();
  return one;
}


function extractGeminiRecordContent(message) {
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  if (typeof content === 'string') return sanitizeGeminiUserText(content);
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (typeof block.text === 'string') parts.push(block.text);
      if (typeof block.content === 'string') parts.push(block.content);
    }
    return sanitizeGeminiUserText(parts.join(' '));
  }
  return '';
}

function extractGeminiUserText(message) {
  if (!message || message.type !== 'user') return '';
  return extractGeminiRecordContent(message);
}

function latestGeminiUserPreviewFromConversation(conversation, maxWords = 10) {
  const messages = Array.isArray(conversation?.messages) ? conversation.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const text = extractGeminiUserText(messages[i]);
    if (text) return firstWords(text, maxWords);
  }
  return '';
}


function geminiMessageHasCancelledTool(msg) {
  if (!msg || msg.type !== 'gemini') return false;
  const calls = Array.isArray(msg.toolCalls) ? msg.toolCalls : [];
  return calls.some((t) => String(t?.status || '').toLowerCase() === 'cancelled');
}

/** True when Gemini is mid-tool (including ask_user waiting for an answer). */
function geminiMessageHasPendingToolCalls(msg) {
  if (!msg || msg.type !== 'gemini') return false;
  const calls = Array.isArray(msg.toolCalls) ? msg.toolCalls : [];
  if (!calls.length) return false;
  return calls.some((tool) => {
    const status = String(tool?.status || '').toLowerCase();
    if (status === 'cancelled') return false;
    const result = tool?.result;
    if (result == null) return true;
    if (Array.isArray(result) && !result.length) return true;
    return false;
  });
}

/** Gemini CLI quick-cancel writes type "info" with content "Request cancelled." */
function geminiMessageIsRequestCancelled(msg) {
  if (!msg || msg.type !== 'info') return false;
  const text = extractGeminiRecordContent(msg).toLowerCase();
  return text === 'request cancelled.' || text === 'request cancelled';
}

function geminiMessageSignalsCancel(msg) {
  return geminiMessageHasCancelledTool(msg) || geminiMessageIsRequestCancelled(msg);
}

/** Cancel info may land a few ms before or after the user line in jsonl file order. */
const GEMINI_CANCEL_TURN_WINDOW_MS = 30_000;

function geminiConversationLastUserTurnHasCancel(conversation, linkedAtIso = '', options = {}) {
  const messages = Array.isArray(conversation?.messages) ? conversation.messages : [];
  if (!messages.length) return false;
  const linkedAtMs = Date.parse(linkedAtIso || '') || 0;
  const windowMs =
    Number.isFinite(options.cancelTurnWindowMs) && options.cancelTurnWindowMs >= 0
      ? options.cancelTurnWindowMs
      : GEMINI_CANCEL_TURN_WINDOW_MS;

  let lastUserIndex = -1;
  let lastUserMs = 0;
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.type === 'user') {
      lastUserIndex = i;
      lastUserMs = Date.parse(messages[i].timestamp || '') || lastUserMs;
    }
  }
  if (lastUserIndex === -1) return false;

  for (let i = lastUserIndex + 1; i < messages.length; i += 1) {
    const msg = messages[i];
    const ts = Date.parse(msg?.timestamp || '') || 0;
    if (linkedAtMs && ts && ts < linkedAtMs) continue;
    if (geminiMessageSignalsCancel(msg)) return true;
  }

  // Very fast cancel: Gemini CLI may append "Request cancelled." before the user line.
  for (let i = 0; i < lastUserIndex; i += 1) {
    const msg = messages[i];
    if (!geminiMessageIsRequestCancelled(msg)) continue;
    const ts = Date.parse(msg?.timestamp || '') || 0;
    if (linkedAtMs && ts && ts < linkedAtMs) continue;
    if (!lastUserMs || !ts || Math.abs(ts - lastUserMs) <= windowMs) return true;
  }
  return false;
}

function geminiConversationCancelledSince(conversation, linkedAtIso) {
  return geminiConversationLastUserTurnHasCancel(conversation, linkedAtIso);
}

function geminiConversationDoneSince(conversation, linkedAtIso, options = {}) {
  const messages = Array.isArray(conversation?.messages) ? conversation.messages : [];
  if (!messages.length) return false;
  const linkedAtMs = Date.parse(linkedAtIso || '') || 0;
  let lastUserIndex = -1;
  let lastUserTs = 0;
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg || msg.type !== 'user') continue;
    const ts = Date.parse(msg.timestamp || '') || 0;
    lastUserIndex = i;
    lastUserTs = ts;
  }
  if (lastUserIndex === -1) return false;
  const updatedMs = Date.parse(conversation?.lastUpdated || conversation?.updated_at || '') || 0;
  const lastMessage = messages[messages.length - 1];
  if (!lastMessage || lastMessage.type !== 'gemini') return false;
  // Current AGY tool shape: a running tool row or a planner whose requested tools have not produced
  // their rows yet is mid-turn; a fresh DONE/ERROR result holds only within AGY_TOOL_RESULT_HOLD_MS.
  if (agyMessageAwaitsModel(lastMessage, options)) return false;
  const responseMs = Date.parse(lastMessage.timestamp || '') || updatedMs || 0;
  if (linkedAtMs && (!responseMs || responseMs < linkedAtMs)) return false;
  if (lastUserTs && responseMs && responseMs < lastUserTs) return false;
  return true;
}


function classifyGeminiActiveGenerationFromConversation(conversation, options = {}) {
  const messages = Array.isArray(conversation?.messages) ? conversation.messages : [];
  let lastUserIndex = -1;
  let lastUserMs = 0;
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg || msg.type !== 'user') continue;
    lastUserIndex = i;
    lastUserMs = Date.parse(msg.timestamp || '') || lastUserMs;
  }
  const updatedMs =
    Date.parse(conversation?.lastUpdated || conversation?.updated_at || '') ||
    (Number.isFinite(options.mtimeMs) ? options.mtimeMs : 0);
  const lastMessage = messages[messages.length - 1] || null;
  const lastMessageMs = Date.parse(lastMessage?.timestamp || '') || 0;
  const lastActivityMs = Math.max(updatedMs || 0, lastMessageMs || 0, Number.isFinite(options.mtimeMs) ? options.mtimeMs : 0);
  if (lastUserIndex === -1) {
    return applyActiveGenerationStaleCutoff(
      {
        generating: false,
        start_signal_at: '',
        last_activity_at: toIso(lastActivityMs),
        inactive_reason: 'no_start_signal',
      },
      options
    );
  }

  let generating = true;
  let inactiveReason = '';
  if (geminiConversationLastUserTurnHasCancel(conversation)) {
    generating = false;
    inactiveReason = 'cancelled';
  }
  if (generating && lastMessage?.type === 'gemini') {
    const agyToolShape = !!(lastMessage.agyToolResult || lastMessage.agyPlannedTools);
    if (!agyToolShape && geminiMessageHasPendingToolCalls(lastMessage)) {
      const pendingActivityMs = Math.max(lastMessageMs || 0, lastUserMs || 0);
      return {
        generating: true,
        start_signal_at: toIso(lastUserMs || pendingActivityMs),
        last_activity_at: toIso(pendingActivityMs),
        inactive_reason: '',
      };
    }
    const responseMs = lastMessageMs || updatedMs || lastActivityMs;
    // A current-shape AGY tool row the model has not answered (running, a fresh answered result or
    // a planner whose calls have no rows yet) keeps the turn open, subject to the stale cutoff below.
    if (!agyMessageAwaitsModel(lastMessage, options) && (!lastUserMs || !responseMs || responseMs >= lastUserMs)) {
      generating = false;
      inactiveReason = 'completion_signal';
    }
  }

  return applyActiveGenerationStaleCutoff(
    {
      generating,
      start_signal_at: toIso(lastUserMs || updatedMs || lastActivityMs),
      last_activity_at: toIso(lastActivityMs),
      inactive_reason: inactiveReason,
    },
    options
  );
}


async function readGeminiProjectsIndex(homeDir = os.homedir()) {
  const p = getGeminiProjectsIndexPath(homeDir);
  let raw = '';
  try {
    raw = await fsp.readFile(p, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && parsed.projects && typeof parsed.projects === 'object'
      ? parsed.projects
      : {};
  } catch {
    return {};
  }
}

function normalizeWorkspacePathForLookup(workspacePath) {
  const resolved = path.resolve(String(workspacePath || '').trim());
  if (process.platform === 'win32') return resolved.toLowerCase();
  return resolved;
}

async function resolveGeminiProjectSlug(workspacePath, homeDir = os.homedir()) {
  if (typeof workspacePath !== 'string' || !workspacePath.trim()) return '';
  const projects = await readGeminiProjectsIndex(homeDir);
  const target = normalizeWorkspacePathForLookup(workspacePath);
  for (const [projectPath, slug] of Object.entries(projects)) {
    if (normalizeWorkspacePathForLookup(projectPath) === target && typeof slug === 'string' && slug.trim()) {
      return slug.trim();
    }
  }
  return '';
}

/** Gemini A2A server sessions (e.g. session-*-a2a-serv.jsonl, thread title "a2a-server") are not user chats — hide from watch picker. */
const GEMINI_A2A_TITLE_RE = /\ba2a[-\s]?serv(er)?\b/i;
const GEMINI_A2A_PATH_RE = /[-_]a2a[-_]?serv/i;

function isGeminiA2aServerExcludedFromWatch(fields = {}) {
  const title = typeof fields.title === 'string' ? fields.title : '';
  const sessionId = typeof fields.session_id === 'string' ? fields.session_id : '';
  const threadId = typeof fields.id === 'string' ? fields.id : '';
  const transcriptPath = typeof fields.transcript_path === 'string' ? fields.transcript_path : '';
  const preview = typeof fields.last_user_preview === 'string' ? fields.last_user_preview : '';
  const base = transcriptPath ? path.basename(transcriptPath) : '';
  const hay = `${title}\n${sessionId}\n${threadId}\n${preview}\n${base}`;
  return GEMINI_A2A_TITLE_RE.test(hay) || GEMINI_A2A_PATH_RE.test(hay);
}

function parseGeminiChatFileName(fileName) {
  const ext = path.extname(fileName);
  const base = path.basename(fileName, ext);
  const chatMatch = base.match(/^chat-(.+)-([a-f0-9]{8})$/i);
  if (chatMatch) return chatMatch[2];
  const sessionMatch = base.match(/^session-(.+)-([a-f0-9]{8})$/i);
  if (sessionMatch) return sessionMatch[2];
  return base;
}

// Current Antigravity (app 2.22.0, IDE 2.5.5, CLI 1.3.x) persists every tool as a GENERIC step:
// the MODEL PLANNER_RESPONSE row names the calls in `tool_calls`, and each call's execution is a
// later `type:"GENERIC"` row (e.g. "Tool is running as a background task with task id: …").
// Transcript rows are written once: a backgrounded call's GENERIC row keeps status RUNNING even
// after the conversation DB marks the step DONE/CANCELED, so live tool state belongs to the DB
// channel (lib/antigravity_db_status.js). Here a RUNNING/PENDING-like row counts as in-flight only
// while it is the newest message, exactly like an old RUN_COMMAND row without a result. A DONE or
// ERROR row as the newest message is usually a tool result the model is about to answer (the native
// sample shows a planner after both), but finished conversations also END on one: plugin 961b8175
// (last row GENERIC DONE view_file) and CLI b29afb6c (last row GENERIC DONE manage_task) never
// write a closing planner. Such a row therefore holds the turn open only while it is fresh — within
// AGY_TOOL_RESULT_HOLD_MS of the row's own timestamp or the transcript file's mtime, whichever is
// newer — and never indefinitely. 30 s comfortably covers the native result→planner gap (≤ 2 s in
// every sample) while letting the transcript-done fallback fire when the Stop hook is lost.
// CANCELED/CLEARED/INTERRUPTED rows have no native sample yet: they keep the earlier reading (the
// turn's newest assistant-side row) and are never a cancel signal.
const AGY_GENERIC_TERMINAL_STATUSES = new Set(['DONE', 'ERROR', 'CANCELED', 'CANCELLED', 'CLEARED', 'INTERRUPTED']);
const AGY_GENERIC_ANSWERED_STATUSES = new Set(['DONE', 'ERROR']);
const AGY_TOOL_RESULT_HOLD_MS = 30 * 1000;

function agyToolResultHoldMs(options = {}) {
  return Number.isFinite(options.agyToolResultHoldMs) && options.agyToolResultHoldMs >= 0
    ? options.agyToolResultHoldMs
    : AGY_TOOL_RESULT_HOLD_MS;
}

/**
 * True when the newest message is current-shape AGY tool work the model has yet to answer:
 * a running (non-terminal) GENERIC row or a planner whose requested calls have no rows yet hold
 * indefinitely (the caller's stale cutoff still applies); a DONE/ERROR result holds only while
 * fresh (options.nowMs, options.mtimeMs, options.agyToolResultHoldMs).
 */
function agyMessageAwaitsModel(msg, options = {}) {
  if (!msg || msg.type !== 'gemini') return false;
  if (msg.agyToolResult) {
    if (!AGY_GENERIC_TERMINAL_STATUSES.has(msg.agyToolStatus)) return true;
    if (!AGY_GENERIC_ANSWERED_STATUSES.has(msg.agyToolStatus)) return false;
    const freshMs = Math.max(
      Date.parse(msg.timestamp || '') || 0,
      Number.isFinite(options.mtimeMs) ? options.mtimeMs : 0
    );
    if (!freshMs) return false;
    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    return nowMs - freshMs <= agyToolResultHoldMs(options);
  }
  return !!msg.agyPlannedTools && geminiMessageHasPendingToolCalls(msg);
}

function agyPlannerToolCalls(rec) {
  const calls = Array.isArray(rec?.tool_calls) ? rec.tool_calls : [];
  return calls
    .map((call) => (call && typeof call.name === 'string' ? call.name.trim() : ''))
    .filter(Boolean);
}

function parseGeminiJsonlConversation(text) {
  const messages = [];
  let sessionId = '';
  let lastUpdated = '';
  let startTime = '';
  let plannedToolNames = [];
  const tsOf = (rec) => rec?.timestamp || rec?.createdAt || rec?.created_at || '';
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== 'object') continue;
    if (rec.kind === 'main' && typeof rec.sessionId === 'string') {
      sessionId = rec.sessionId.trim() || sessionId;
      if (typeof rec.lastUpdated === 'string') lastUpdated = rec.lastUpdated;
      if (typeof rec.startTime === 'string') startTime = rec.startTime;
      continue;
    }
    if (rec.$set && typeof rec.$set === 'object' && typeof rec.$set.lastUpdated === 'string') {
      lastUpdated = rec.$set.lastUpdated;
      continue;
    }
    if (rec.type === 'USER_INPUT' && typeof rec.content === 'string') {
      const ts = tsOf(rec);
      messages.push({
        type: 'user',
        timestamp: ts,
        content: rec.content,
      });
      if (typeof ts === 'string' && ts && (!lastUpdated || ts > lastUpdated)) {
        lastUpdated = ts;
      }
      continue;
    }
    if (rec.type === 'ASK_QUESTION' || rec.type === 'RUN_COMMAND') {
      const ts = tsOf(rec);
      messages.push({
        type: 'gemini',
        timestamp: ts,
        toolCalls: [
          {
            name: rec.type === 'ASK_QUESTION' ? 'ask_question' : 'run_command',
            status: String(rec.status || '').toLowerCase() === 'done' ? 'completed' : 'pending',
            result: rec.answerPreview || rec.output || rec.content || null,
          },
        ],
      });
      if (typeof ts === 'string' && ts && (!lastUpdated || ts > lastUpdated)) {
        lastUpdated = ts;
      }
      continue;
    }
    // Current native tool execution step (see AGY_GENERIC_TERMINAL_STATUSES above). Only MODEL
    // rows: sanitized/type-only historical rows carry no source and stay ignored, as before.
    if (rec.type === 'GENERIC' && rec.source === 'MODEL') {
      const ts = tsOf(rec);
      const status = String(rec.status || '').trim().toUpperCase();
      const terminal = AGY_GENERIC_TERMINAL_STATUSES.has(status);
      const content = typeof rec.content === 'string' && rec.content ? rec.content : null;
      const error = typeof rec.error === 'string' && rec.error ? rec.error : null;
      messages.push({
        type: 'gemini',
        timestamp: ts,
        agyToolResult: true,
        agyToolStatus: status,
        toolCalls: [
          {
            name: plannedToolNames.shift() || 'generic',
            status: terminal ? 'completed' : 'running',
            // A running (incl. backgrounded) step has no result yet: it is in-flight tool work.
            result: terminal ? content || error || status.toLowerCase() : null,
          },
        ],
      });
      if (typeof ts === 'string' && ts && (!lastUpdated || ts > lastUpdated)) {
        lastUpdated = ts;
      }
      continue;
    }
    // Antigravity transcripts often end with model planner/code/view messages.
    // Treat them as assistant output so completion detection can close the turn.
    if (
      rec.source === 'MODEL' &&
      (rec.type === 'PLANNER_RESPONSE' || rec.type === 'VIEW_FILE' || rec.type === 'CODE_ACTION')
    ) {
      const ts = tsOf(rec);
      const message = {
        type: 'gemini',
        timestamp: ts,
        content: typeof rec.content === 'string' ? rec.content : '',
      };
      if (rec.type === 'PLANNER_RESPONSE') {
        plannedToolNames = agyPlannerToolCalls(rec);
        // The planner requested tools whose execution rows have not been written yet.
        if (plannedToolNames.length) {
          message.agyPlannedTools = true;
          message.toolCalls = plannedToolNames.map((name) => ({ name, status: 'pending', result: null }));
        }
      }
      messages.push(message);
      if (typeof ts === 'string' && ts && (!lastUpdated || ts > lastUpdated)) {
        lastUpdated = ts;
      }
      continue;
    }
    if (
      rec.type === 'user' ||
      rec.type === 'gemini' ||
      (rec.type === 'info' && geminiMessageIsRequestCancelled(rec))
    ) {
      messages.push(rec);
      if (typeof rec.timestamp === 'string' && (!lastUpdated || rec.timestamp > lastUpdated)) {
        lastUpdated = rec.timestamp;
      }
    }
  }
  return { sessionId, lastUpdated, startTime, messages };
}

function parseGeminiTranscriptText(text, fileName = '') {
  const isJsonl = String(fileName || '').toLowerCase().endsWith('.jsonl');
  if (isJsonl) return parseGeminiJsonlConversation(text);
  try {
    const parsed = JSON.parse(String(text || ''));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // Fall through to JSONL parsing as a best-effort recovery so partial files
    // (e.g. a truncated tail or a future jsonl path passed without a suffix)
    // still surface their messages instead of returning nothing.
    return parseGeminiJsonlConversation(text);
  }
  return null;
}



const DEFAULT_DISCOVERY_DEPTH = 2;

async function collectGeminiTranscriptFiles(rootDir, maxDepth = DEFAULT_DISCOVERY_DEPTH) {
  const out = [];
  async function walk(dir, depth) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return;
      throw err;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth + 1 <= maxDepth) await walk(abs, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!entry.name.endsWith('.json') && !entry.name.endsWith('.jsonl')) continue;
      out.push(abs);
    }
  }
  await walk(rootDir, 0);
  return out;
}

async function discoverGeminiRuns(workspacePath = process.cwd(), options = {}) {
  console.warn('[deprecation] Discovering legacy Gemini CLI runs from ~/.gemini/tmp. Support for legacy Gemini CLI is deprecated and will be removed in a future release.');
  const maxRuns =
    Number.isInteger(options.maxRuns) && options.maxRuns > 0 ? options.maxRuns : DEFAULT_MAX_RUNS;
  const homeDir = options.homeDir || os.homedir();
  const slug = await resolveGeminiProjectSlug(workspacePath, homeDir);
  const runs = [];
  if (!slug) {
    return [];
  }
  const chatsDir = path.join(getGeminiTmpRoot(homeDir), slug, 'chats');
  const transcriptPaths = await collectGeminiTranscriptFiles(chatsDir);
  for (const transcriptPath of transcriptPaths) {
    const fileName = path.basename(transcriptPath);
    let st;
    try {
      st = await fsp.stat(transcriptPath);
    } catch {
      continue;
    }
    let raw = '';
    try {
      raw = await fsp.readFile(transcriptPath, 'utf8');
    } catch {
      raw = '';
    }
    const convo = parseGeminiTranscriptText(raw, fileName);
    const sessionId =
      typeof convo?.sessionId === 'string' && convo.sessionId.trim()
        ? convo.sessionId.trim()
        : parseGeminiChatFileName(fileName);
    const preview = latestGeminiUserPreviewFromConversation(convo, 10);
    const lastUserPreview = preview || sessionId;
    if (
      isGeminiA2aServerExcludedFromWatch({
        transcript_path: transcriptPath,
        last_user_preview: lastUserPreview,
        session_id: sessionId,
      })
    )
      continue;
    const activityMs = Date.parse(convo?.lastUpdated || '') || st.mtimeMs || 0;
    const run = {
      kind: 'ide_agent',
      provider: 'gemini',
      source: 'local',
      session_id: sessionId,
      transcript_path: transcriptPath,
      title: '',
      workspace_path: workspacePath,
      updated_at: typeof convo?.lastUpdated === 'string' ? convo.lastUpdated : toIso(activityMs),
      mtime_ms: activityMs,
      last_user_preview: lastUserPreview,
      ...classifyGeminiActiveGenerationFromConversation(convo, {
        mtimeMs: activityMs,
        nowMs: options.nowMs,
        activeStaleMs: options.activeStaleMs,
        completionQuietMs: options.completionQuietMs,
      }),
    };
    if (typeof options.getGeminiCompletionHint === 'function') {
      const hint = options.getGeminiCompletionHint(run);
      applyGeminiHookHintMerge(run, hint);
    }
    runs.push(run);
  }
  runs.sort((a, b) => (b.mtime_ms || 0) - (a.mtime_ms || 0));
  return runs.slice(0, maxRuns);
}



async function geminiTaskCancelledSince(transcriptPath, linkedAtIso, homeDir = os.homedir()) {
  const resolved = assertAllowedGeminiTranscriptPath(transcriptPath, homeDir);
  let raw = '';
  try {
    raw = await fsp.readFile(resolved, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  const conversation = parseGeminiTranscriptText(raw, resolved);
  if (!conversation) return false;
  return geminiConversationCancelledSince(conversation, linkedAtIso);
}

async function geminiTaskCompletedSince(transcriptPath, linkedAtIso, homeDir = os.homedir(), options = {}) {
  const resolved = assertAllowedGeminiTranscriptPath(transcriptPath, homeDir);
  let raw = '';
  let mtimeMs = Number.isFinite(options.mtimeMs) ? options.mtimeMs : 0;
  try {
    raw = await fsp.readFile(resolved, 'utf8');
    if (!mtimeMs) mtimeMs = (await fsp.stat(resolved)).mtimeMs || 0;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  const conversation = parseGeminiTranscriptText(raw, resolved);
  if (!conversation) return false;
  // File freshness bounds how long a trailing AGY tool result holds the turn open.
  return geminiConversationDoneSince(conversation, linkedAtIso, { ...options, mtimeMs });
}

function geminiLogRunMatchesTracking(run, ideTracking) {
  if (!run || !ideTracking) return false;
  const requestId = typeof ideTracking.log_request_id === 'string' ? ideTracking.log_request_id.trim() : '';
  if (requestId && run.log_request_id === requestId) return true;
  const sessionId = typeof ideTracking.session_id === 'string' ? ideTracking.session_id.trim() : '';
  if (sessionId && run.session_id === sessionId) return true;
  const preview = normalizePreviewKey(ideTracking.last_user_preview);
  if (preview && normalizePreviewKey(run.last_user_preview) === preview) return true;
  return false;
}

function geminiLogRunsCompletedForTracking(runs, ideTracking) {
  for (const run of runs || []) {
    if (!geminiLogRunMatchesTracking(run, ideTracking)) continue;
    if (run.log_done_at || run.inactive_reason === 'cancelled') return true;
  }
  return false;
}


function geminiRunActivityMs(run) {
  if (!run || typeof run !== 'object') return 0;
  return Math.max(
    Date.parse(run.updated_at || '') || 0,
    Date.parse(run.last_activity_at || '') || 0,
    Number.isFinite(run.mtime_ms) ? run.mtime_ms : 0
  );
}

function findGeminiHookSnapshotForRun(run, snapshots) {
  if (!run || !Array.isArray(snapshots) || !snapshots.length) return null;
  const wantedSession = typeof run.session_id === 'string' ? run.session_id.trim() : '';
  const wantedTranscript = typeof run.transcript_path === 'string' ? run.transcript_path.trim() : '';
  const matches = snapshots.filter((snap) => {
    if (!snap) return false;
    const snapSession = typeof snap.session_id === 'string' ? snap.session_id.trim() : '';
    const snapTranscript = typeof snap.transcript_path === 'string' ? snap.transcript_path.trim() : '';
    if (wantedSession && snapSession && wantedSession === snapSession) return true;
    return !!(wantedTranscript && snapTranscript && wantedTranscript === snapTranscript);
  });
  if (!matches.length) return null;
  matches.sort((a, b) => (Date.parse(b.updated_at || '') || 0) - (Date.parse(a.updated_at || '') || 0));
  return matches.find((snap) => snap.generating === true) || matches[0];
}

// agy leaves snap.generating=true after a partial Stop (NO_TOOL_CALL, fullyIdle:false),
// e.g. when the foreground turn is done with a background task still running. Reuse the
// watch's idle check so the picker stops treating a quiet partial stop as live too.
// See lib/antigravity_transcript_idle.js.
function agySnapshotQuietPartialStop(snap, nowMs = Date.now()) {
  if (!snap) return false;
  const partialStopAtMs = Date.parse(snap.agy_last_partial_stop_at || '') || 0;
  if (!partialStopAtMs) return false;
  const hookActivityAtMs = Date.parse(snap.agy_last_hook_activity_at || '') || 0;
  const scheduledWakeupAtMs = Date.parse(snap.agy_scheduled_wakeup_at || '') || 0;
  // Picker enrichment is per-snapshot (no sub-agent tree), so the conversation's own last hook
  // activity is the quiescence anchor: a partial-stopped run that resumed but then went quiet for
  // the window reads as done (matching the watch poller's tree-wide rule for a single conversation).
  const inflightSinceMs = snap.agy_inflight_tool_step != null ? Date.parse(snap.agy_inflight_tool_at || '') || 0 : 0;
  // An open generation (fresh PreInvocation, no tool call or close yet) is the model thinking: never
  // quiet, within the same in-flight cap the watch's conversationBusyUntil applies.
  const openGenerationSinceMs = Date.parse(snap.agy_open_generation_at || '') || 0;
  if (openGenerationSinceMs && nowMs - openGenerationSinceMs < DEFAULT_INFLIGHT_MAX_MS) return false;
  return !!evaluateAgyTranscriptIdleCompletion({
    partialStopAtMs,
    treeLastActivityMs: hookActivityAtMs,
    scheduledWakeupAtMs,
    inflightToolCall: inflightSinceMs > 0,
    inflightSinceMs,
    questionPending: !!snap.question_pending,
    permissionPending: !!snap.permission_pending,
    nowMs,
  });
}

function enrichGeminiPickerRunWithHook(run, snap) {
  if (!run || typeof run !== 'object') return run;
  if (!snap) return run;
  const snapMs = Date.parse(snap.updated_at || '') || 0;
  const runMs = geminiRunActivityMs(run);
  const antigravityTranscript = isAntigravityTranscriptPath(run.transcript_path || '');
  // Once an agy partial stop has gone quiet, the foreground turn is done — show it as
  // completed in the picker rather than live (hooks are the source of truth for agy).
  if (antigravityTranscript && agySnapshotQuietPartialStop(snap)) {
    return {
      ...run,
      generating: false,
      completion_hint: true,
      inactive_reason: run.inactive_reason || 'completion_signal',
      last_activity_at: run.last_activity_at || toIso(Math.max(runMs, snapMs)),
    };
  }
  const permissionPending =
    (snap.event_name === 'Notification' && snap.notification_type === 'ToolPermission') ||
    snap.permission_pending === true;
  const questionPending = snap.question_pending === true;
  if (permissionPending || questionPending) {
    return {
      ...run,
      generating: true,
      start_signal_at: run.start_signal_at || toIso(snapMs || runMs),
      last_activity_at: run.last_activity_at || toIso(Math.max(runMs, snapMs)),
      inactive_reason: '',
      completion_hint: false,
      notification_type: permissionPending ? 'ToolPermission' : run.notification_type || '',
      permission_pending: permissionPending,
      question_pending: questionPending,
    };
  }
  // For agy/app transcripts, hooks are the source of truth for live state.
  // Transcript appends can race and transiently look "idle" while hooks still
  // indicate active generation, so do not require snap timestamp dominance.
  const hookStillLive =
    !!snap.generating &&
    snap.event_source_kind !== 'scan' &&
    (antigravityTranscript || !runMs || !snapMs || snapMs >= runMs);
  const pickerGenerating = hookStillLive || !!run.generating;
  if (hookStillLive) {
    return {
      ...run,
      generating: true,
      start_signal_at: run.start_signal_at || toIso(snapMs || runMs),
      last_activity_at: run.last_activity_at || toIso(Math.max(runMs, snapMs)),
      inactive_reason: '',
      completion_hint: false,
    };
  }
  const activeGen = applyActiveGenerationStaleCutoff(
    {
      generating: pickerGenerating,
      start_signal_at: run.start_signal_at || toIso(snapMs || runMs),
      last_activity_at: run.last_activity_at || toIso(Math.max(runMs, snapMs)),
      inactive_reason: pickerGenerating ? '' : run.inactive_reason || 'completion_signal',
    },
    { mtimeMs: run.mtime_ms, nowMs: Date.now() }
  );
  return {
    ...run,
    ...activeGen,
    completion_hint: pickerGenerating ? false : !!run.completion_hint,
  };
}

async function enrichGeminiPickerRunWithTranscript(run, snap, options = {}) {
  if (!run || typeof run !== 'object') return run;
  const out = { ...run };
  if (run.source === 'ssh') return enrichGeminiPickerRunWithHook(out, snap);
  const transcriptPath = typeof run.transcript_path === 'string' ? run.transcript_path.trim() : '';
  if (transcriptPath) {
    try {
      let raw = '';
      let mtimeMs = Number.isFinite(run.mtime_ms) ? run.mtime_ms : 0;
      const resolved = assertAllowedGeminiTranscriptPath(transcriptPath, options.homeDir);
      const st = await fsp.stat(resolved);
      mtimeMs = st.mtimeMs || mtimeMs;
      raw = await fsp.readFile(resolved, 'utf8');
      if (raw.length > DEFAULT_TAIL_BYTES) raw = raw.slice(-DEFAULT_TAIL_BYTES);
      if (String(raw || '').trim()) {
        const convo = parseGeminiTranscriptText(String(raw || ''), transcriptPath) || {};
        const preview = latestGeminiUserPreviewFromConversation(convo, 10);
        if (preview) out.last_user_preview = preview;
        Object.assign(
          out,
          classifyGeminiActiveGenerationFromConversation(convo, {
            mtimeMs,
            nowMs: options.nowMs,
            activeStaleMs: options.activeStaleMs,
            completionQuietMs: options.completionQuietMs,
          })
        );
        if (out.generating) out.completion_hint = false;
      }
    } catch {
      // Keep hook-derived generation when the transcript is missing or unreadable.
    }
  }
  // agy transcripts carry no chat title; resolve it from Antigravity's summary stores (agy-app proto
  // hub + agy-cli sqlite). Local: cached + mtime-gated Map lookup on the hot poll path.
  // Never throws (returns '' when unknown).
  if (!out.title) {
    const convId = out.session_id || out.conversation_id || run.session_id;
    // An agy-cli run is titled from the CLI's own summaries store (lib/agy_summaries.js), never the app hub's prompt prefix.
    const surface = out.surface || run.surface || (snap && snap.agy_agent_kind) || '';
    out.title = require('./agy_summaries').titleForConversation(convId, undefined, { surface }) || '';
  }
  // agy-app model (E-lite Lane M): the desktop app's hook packets carry NO modelName (unlike agy-cli),
  // so the picker/live-feed header model is otherwise absent for a warm (snapshot-present) run. Recover
  // it from the conversation DB (gen_metadata field #28), cached per-conversation so this stays off the
  // hot poll cost after the first read. LOCAL desktop only — agy-cli's model rides its hooks, and the
  // remote agy read is unsupported. Fail-open to '' → model stays absent, exactly today's behavior.
  // The conversation DB is read from the run's own data root (app/plugin share ~/.gemini/antigravity;
  // the IDE uses ~/.gemini/antigravity-ide), never another frontend's root.
  const modelSurface = ['desktop', 'plugin', 'ide'].includes(out.surface) ? out.surface
    : ['desktop', 'plugin', 'ide'].includes(run.surface) ? run.surface : '';
  if (!out.model && run.source !== 'ssh' && modelSurface) {
    const convId = out.session_id || out.conversation_id || run.session_id || '';
    if (convId) {
      try {
        const conversationsDir = modelSurface === 'ide'
          ? getAgyIdeConversationsDir(options.homeDir)
          : getAgyAppConversationsDir(options.homeDir);
        out.model = (await cachedAgyAppConversationModel(path.join(conversationsDir, `${convId}.db`))) || '';
      } catch {
        // fail-open — a locked / missing / model-less DB leaves the header model absent
      }
    }
  }
  return enrichGeminiPickerRunWithHook(out, snap);
}

async function enrichGeminiHookPickerRuns(runs, snapshots, options = {}) {
  if (!Array.isArray(runs) || !runs.length) return runs || [];
  const snaps = Array.isArray(snapshots) ? snapshots : [];
  return Promise.all(
    runs.map((run) => {
      const snap = findGeminiHookSnapshotForRun(run, snaps);
      return enrichGeminiPickerRunWithTranscript(run, snap, options);
    })
  );
}

module.exports = {
  DEFAULT_MAX_RUNS,
  applyGeminiHookHintMerge,
  assertAllowedGeminiTranscriptPath,
  isLegacyGeminiCliTranscriptPath,
  discoverGeminiRuns,
  geminiConversationCancelledSince,
  geminiMessageHasCancelledTool,
  geminiMessageHasPendingToolCalls,
  geminiMessageIsRequestCancelled,
  findGeminiHookSnapshotForRun,
  enrichGeminiPickerRunWithHook,
  enrichGeminiPickerRunWithTranscript,
  enrichGeminiHookPickerRuns,
  geminiTaskCancelledSince,
  geminiConversationDoneSince,
  AGY_TOOL_RESULT_HOLD_MS,
  agyMessageAwaitsModel,
  geminiTaskCompletedSince,
  latestGeminiUserPreviewFromConversation,
  parseGeminiJsonlConversation,
  parseGeminiTranscriptText,
  classifyGeminiActiveGenerationFromConversation,
  isAntigravityTranscriptPath,
  getAntigravityBrainRoots,
};
