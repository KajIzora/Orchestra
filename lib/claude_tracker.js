const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { truncateCleanHumanPromptPreview } = require('./human_prompt_preview');
const { applyActiveGenerationStaleCutoff, toIso } = require('./active_generation');
const { isUserRequestInterruptedPreview } = require('./request_interrupted_preview');
const { isSummarizerSession, isSummarizerPrompt } = require('./auto_context_sessions');

const DEFAULT_MAX_RUNS = 20;
const DEFAULT_TAIL_BYTES = 512 * 1024;
// SSH tracking was cut (2026-11-18): no remote window read is sealed for a recorder. These
// lookups stay as refusals for their remaining callers.
function readRemoteWindowObservation(token){return null;}

function getClaudeRoot(homeDir = os.homedir()) {
  return path.resolve(path.join(homeDir, '.claude'));
}

function getClaudeProjectsRoot(homeDir = os.homedir()) {
  return path.resolve(path.join(getClaudeRoot(homeDir), 'projects'));
}

function assertAllowedClaudeTranscriptPath(transcriptPath, homeDir = os.homedir()) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) {
    throw new Error('transcript_path is required');
  }
  const resolved = path.resolve(transcriptPath.trim());
  const allowedRoot = getClaudeProjectsRoot(homeDir);
  const prefix = allowedRoot.endsWith(path.sep) ? allowedRoot : `${allowedRoot}${path.sep}`;
  if (resolved !== allowedRoot && !resolved.startsWith(prefix)) {
    throw new Error('transcript_path must be under ~/.claude/projects');
  }
  if (!resolved.endsWith('.jsonl')) {
    throw new Error('transcript_path must be a .jsonl file');
  }
  return relocatedClaudeTranscript(resolved, allowedRoot);
}

// Claude moves a session's transcript to another project folder when the session enters a worktree,
// and the watch keeps the old path. A missing session transcript is found again by its file name.
function relocatedClaudeTranscript(resolved, root) {
  if (path.dirname(path.dirname(resolved)) !== root || fs.existsSync(resolved)) return resolved;
  try {
    for (const dir of fs.readdirSync(root)) {
      const moved = path.join(root, dir, path.basename(resolved));
      if (fs.existsSync(moved)) return moved;
    }
  } catch { /* no projects folder */ }
  return resolved;
}

function walkProjectJsonl(projectsRoot) {
  const out = [];
  if (!fs.existsSync(projectsRoot)) return out;
  let projectDirs = [];
  try {
    projectDirs = fs.readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const proj of projectDirs) {
    if (!proj.isDirectory()) continue;
    const projectPath = path.join(projectsRoot, proj.name);
    let entries = [];
    try {
      entries = fs.readdirSync(projectPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      out.push(path.join(projectPath, entry.name));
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

// Byte cap for the remote (ssh) title grep output — see fetchRemoteClaudeTitle.
const TITLE_HEAD_BYTES = 256 * 1024;

// Pull the chat title out of a whole transcript. Claude Code's auto `ai-title` sits near the HEAD,
// but Claude Desktop's user/Desktop-assigned `custom-title` is appended whenever the title is set —
// so in a multi-turn chat it lands mid-file (past the head window, and buried before the tail by
// later turns). A windowed read misses it, so scan the whole file; to stay cheap on multi-MB
// transcripts, only JSON-parse the handful of lines carrying a title marker. A custom title wins
// over the auto ai-title (see extractClaudeSessionMetadata).
function titleFromTranscriptFullScan(text, expectedSessionId = '') {
  const str = String(text || '');
  if (str.indexOf('-title"') === -1) return ''; // no ai-title / custom-title record anywhere
  let aiTitle = '';
  let customTitle = '';
  for (const line of str.split('\n')) {
    if (line.indexOf('-title"') === -1) continue;
    let obj;
    try {
      obj = JSON.parse(line.trim());
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object' || expectedSessionId && obj.sessionId !== expectedSessionId) continue;
    if (obj.type === 'ai-title' && typeof obj.aiTitle === 'string') aiTitle = obj.aiTitle.trim();
    else if (obj.type === 'custom-title' && typeof obj.customTitle === 'string') customTitle = obj.customTitle.trim();
  }
  return customTitle || aiTitle;
}

// transcriptPath -> { mtimeMs, title }. A found title is treated as stable and cached (a Desktop
// mid-session rename won't reflect until the cache is evicted — a rare, cosmetic staleness we accept
// to keep the hot poll path off a full-file rescan while a chat is actively generating). An empty
// result is only re-read when the file changes (the title usually appears after the first turn).
// Bounded to avoid unbounded growth across sessions.
const claudeTitleCache = new Map();
const CLAUDE_TITLE_CACHE_MAX = 512;

function claudeTitleForTranscript(transcriptPath, homeDir = os.homedir(), expectedSessionId = '') {
  try {
    const resolved = assertAllowedClaudeTranscriptPath(transcriptPath, homeDir);
    if (expectedSessionId) {
      if (path.basename(resolved, '.jsonl') !== expectedSessionId) return '';
      const nativeFile = fs.realpathSync(resolved), nativeRoot = fs.realpathSync(getClaudeProjectsRoot(homeDir));
      if (!nativeFile.startsWith(nativeRoot + path.sep) || path.basename(nativeFile, '.jsonl') !== expectedSessionId) return '';
      // Link-time qualification must read the current source, never a prior positive cache.
      return titleFromTranscriptFullScan(fs.readFileSync(nativeFile, 'utf8'), expectedSessionId);
    }
    const cached = claudeTitleCache.get(resolved);
    if (cached && cached.title) return cached.title; // found → stable, done
    const mtimeMs = fs.statSync(resolved).mtimeMs || 0;
    if (cached && cached.mtimeMs === mtimeMs) return ''; // no title, file unchanged → skip re-read
    const title = titleFromTranscriptFullScan(fs.readFileSync(resolved, 'utf8'));
    if (claudeTitleCache.size >= CLAUDE_TITLE_CACHE_MAX) claudeTitleCache.clear();
    claudeTitleCache.set(resolved, { mtimeMs, title });
    return title;
  } catch {
    return '';
  }
}

function extractClaudeUserMessageRawText(obj) {
  if (!obj || obj.type !== 'user') return '';
  if (obj.isMeta === true) return '';
  if (obj.parent_tool_use_id || obj.tool_use_result != null) return '';
  const content = obj?.message?.content;
  if (typeof content === 'string') {
    return content.replace(/\s+/g, ' ').trim();
  }
  if (!Array.isArray(content)) return '';
  const pieces = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'tool_result') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      pieces.push(block.text.trim());
    }
  }
  return pieces.join(' ').replace(/\s+/g, ' ').trim();
}

function firstClaudeUserPromptFromText(raw) {
  for (const line of String(raw || '').split('\n')) {
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || obj.type !== 'user' || obj.isMeta === true || obj.parent_tool_use_id || obj.tool_use_result != null) continue;
    const content = obj.message?.content;
    if (typeof content === 'string' && content) return content;
    if (Array.isArray(content)) {
      const text = content.filter((b) => b?.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text).join('\n');
      if (text) return text;
    }
  }
  return '';
}

function isClaudeUserRequestInterrupted(obj) {
  if (!obj || obj.type !== 'user') return false;
  const raw = extractClaudeUserMessageRawText(obj);
  if (!raw) return false;
  return isUserRequestInterruptedPreview(raw);
}

function extractClaudeAskUserQuestionAnswerText(obj) {
  if (!obj || obj.type !== 'user') return '';
  const content = obj?.message?.content;
  if (!Array.isArray(content)) return '';
  for (const block of content) {
    if (!block || block.type !== 'tool_result' || typeof block.content !== 'string') continue;
    const text = block.content.replace(/\s+/g, ' ').trim();
    if (/^(?:User has answered your questions|Your questions have been answered):/i.test(text)) return text;
  }
  return '';
}

function isClaudeAskUserQuestionAnswer(obj) {
  return !!extractClaudeAskUserQuestionAnswerText(obj);
}

function claudeTranscriptHasUserStartAfter(raw, sinceIso) {
  const sinceMs = Date.parse(sinceIso || '') || 0;
  if (!sinceMs) return false;
  for (const line of String(raw || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    if (obj.type !== 'user') continue;
    const ts = claudeEventTimeMs(obj);
    if (!ts || ts <= sinceMs) continue;
    if (isClaudeAskUserQuestionAnswer(obj)) return true;
    if (isClaudeUserRequestInterrupted(obj)) continue;
    const rawUserText = extractClaudeUserMessageRawText(obj);
    if (truncateCleanHumanPromptPreview(rawUserText, 10)) return true;
  }
  return false;
}

/** True when the last substantive user row in a transcript tail is a stop/interrupt marker. */
function claudeTranscriptTailEndsWithUserInterrupt(tailText) {
  const lines = String(tailText || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let obj;
    try {
      obj = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (obj.type !== 'user') continue;
    if (isClaudeUserRequestInterrupted(obj)) return true;
    const raw = extractClaudeUserMessageRawText(obj);
    if (truncateCleanHumanPromptPreview(raw, 10)) return false;
  }
  return false;
}

/**
 * Whether the Claude session JSONL shows a finished turn after `linkedAtIso`:
 * terminal assistant `stop_reason`, or a `[Request interrupted by user]` user row.
 * @param {string} raw
 * @param {string} linkedAtIso
 * @returns {boolean}
 */
function claudeTranscriptTaskCompletedSince(raw, linkedAtIso) {
  const linkedAtMs = Date.parse(linkedAtIso || '') || 0;
  for (const line of String(raw || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    if (obj.type === 'user' && isClaudeUserRequestInterrupted(obj)) {
      const ts = Date.parse(obj.timestamp || '') || 0;
      if (linkedAtMs && ts < linkedAtMs) continue;
      return true;
    }
    if (obj.type !== 'assistant') continue;
    const maybeStop = obj.message && typeof obj.message === 'object' ? obj.message : null;
    if (!maybeStop) continue;
    const stopReason =
      typeof maybeStop.stop_reason === 'string' ? maybeStop.stop_reason.trim().toLowerCase() : '';
    if (!stopReason) continue;
    if (isClaudeAssistantMidTurnStopReason(stopReason)) continue;
    const ts = Date.parse(obj.timestamp || '') || 0;
    if (linkedAtMs && ts < linkedAtMs) continue;
    return stopReason !== 'error' && stopReason !== 'cancelled';
  }
  return false;
}

function latestClaudeUserPreviewFromTail(tailText, maxWords = 10) {
  if (!tailText) return '';
  const lines = tailText.split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let obj;
    try {
      obj = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    // Claude writes a dedicated `last-prompt` record carrying the latest human prompt verbatim,
    // re-emitted repeatedly toward the tail. Prefer it: in long tool-heavy chats the last real
    // `user` text row can scroll past the tail window while a `last-prompt` still sits inside it,
    // which is what left such chats showing the bare session id instead of a prompt/title.
    if (obj && obj.type === 'last-prompt' && typeof obj.lastPrompt === 'string') {
      const preview = truncateCleanHumanPromptPreview(obj.lastPrompt, maxWords);
      if (preview && !isUserRequestInterruptedPreview(preview)) return preview;
      continue;
    }
    if (isClaudeUserRequestInterrupted(obj)) continue;
    const raw = extractClaudeUserMessageRawText(obj);
    const preview = truncateCleanHumanPromptPreview(raw, maxWords);
    if (preview) return preview;
  }
  return '';
}

// Claude Code stamps an `entrypoint` on nearly every transcript record identifying the surface the
// session runs on. Map it to Orchestra's surface kinds: 'cli'/'sdk-cli' → command line, the desktop
// app → 'desktop', and the VS Code + Cursor editor extension → 'plugin'.
function normalizeClaudeSurface(entrypoint) {
  const e = String(entrypoint || '').trim().toLowerCase();
  if (e === 'cli' || e === 'sdk-cli') return 'cli';
  if (e === 'claude-desktop') return 'desktop';
  if (e === 'claude-vscode') return 'plugin';
  return '';
}

// Scan transcript text for the first record carrying an `entrypoint` and return its surface kind.
// Used by the picker-run enricher, which reads the tail for other reasons but not session metadata.
function claudeSurfaceFromTailText(text) {
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    if (typeof obj.entrypoint === 'string') {
      const s = normalizeClaudeSurface(obj.entrypoint);
      if (s) return s;
    }
  }
  return '';
}

function extractClaudeSessionMetadata(tailText, fallbackSessionId) {
  const out = {
    session_id: fallbackSessionId,
    title: '',
    workspace_path: '',
    model: '',
    updated_at: '',
    surface: '',
  };
  let aiTitle = '';
  let customTitle = '';
  const lines = tailText.split('\n').map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!out.updated_at && typeof obj.timestamp === 'string') out.updated_at = obj.timestamp;
    if (!out.workspace_path && typeof obj.cwd === 'string') out.workspace_path = obj.cwd;
    if (!out.session_id && typeof obj.sessionId === 'string') out.session_id = obj.sessionId;
    // The assistant `message.model` is the model the run actually executed under — the only channel
    // that carries it when the SessionStart hook omits `model` (Claude Desktop, and `claude -p`
    // print mode). Take the LATEST in-window value (overwrite, no first-wins guard) so a mid-session
    // model switch surfaces the current model. This is the production side of the live-feed model
    // fallback (E-lite L1 §3.1): tracking.model → live_feed_service lifecycleForTask wt.model,
    // mirroring workspace_path → cwd.
    if (obj.message && typeof obj.message.model === 'string' && obj.message.model.trim()) {
      out.model = obj.message.model.trim();
    }
    // Claude Code writes an auto `ai-title`; Claude Desktop writes a user/Desktop-assigned
    // `custom-title`. When a chat has both, the custom title is the deliberate name → it wins.
    // Take the last of each in-window (a rename re-emits custom-title; the latest is current).
    if (obj.type === 'ai-title' && typeof obj.aiTitle === 'string') aiTitle = obj.aiTitle.trim();
    else if (obj.type === 'custom-title' && typeof obj.customTitle === 'string') customTitle = obj.customTitle.trim();
    if (!out.surface && typeof obj.entrypoint === 'string') out.surface = normalizeClaudeSurface(obj.entrypoint);
  }
  out.title = customTitle || aiTitle;
  return out;
}

function claudeEventTimeMs(obj) {
  return Date.parse(obj?.timestamp || obj?.message?.timestamp || '') || 0;
}

function assistantStopReason(obj) {
  if (!obj || obj.type !== 'assistant') return '';
  return typeof obj?.message?.stop_reason === 'string' ? obj.message.stop_reason.trim().toLowerCase() : '';
}

/** Assistant paused to run tools — not a finished reply; transcript will continue. */
function isClaudeAssistantMidTurnStopReason(stopReason) {
  return String(stopReason || '').trim().toLowerCase() === 'tool_use';
}

/**
 * Stop reasons we ignore for **watch completion** via transcript (Stop hook remains primary).
 * `tool_use` is mid-turn; `end_turn` can appear before the user-visible reply is done.
 * @param {string} stopReason
 * @returns {boolean}
 */
function isClaudeAssistantWatchSkippedStopReason(stopReason) {
  const s = String(stopReason || '').trim().toLowerCase();
  return s === 'tool_use' || s === 'end_turn';
}

/**
 * Like {@link claudeTranscriptTaskCompletedSince}, but skips assistant `end_turn` so JSONL
 * alone does not clear a watch before the Stop hook; still treats user interrupt as done.
 * @param {string} raw
 * @param {string} linkedAtIso
 * @returns {boolean}
 */
/**
 * True when the session JSONL shows a user interrupt after `sinceIso` (e.g. permission gate pause).
 * Used for paused permission watches — must not reuse task `linked_at`, which can predate the gate.
 * @param {string} raw
 * @param {string} sinceIso
 * @returns {boolean}
 */
function claudeTranscriptCancelSince(raw, sinceIso) {
  const sinceMs = Date.parse(sinceIso || '') || 0;
  if (!sinceMs) return false;
  for (const line of String(raw || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    if (obj.type !== 'user' || !isClaudeUserRequestInterrupted(obj)) continue;
    const ts = claudeEventTimeMs(obj);
    if (!ts || ts <= sinceMs) continue;
    return true;
  }
  return false;
}

function claudeTranscriptWatchCompletionSince(raw, linkedAtIso) {
  const linkedAtMs = Date.parse(linkedAtIso || '') || 0;
  for (const line of String(raw || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    if (obj.type === 'user' && isClaudeUserRequestInterrupted(obj)) {
      const ts = claudeEventTimeMs(obj);
      if (linkedAtMs && ts < linkedAtMs) continue;
      // A `[Request interrupted by user]` row = the user cancelled the turn.
      return 'cancelled';
    }
    if (obj.type !== 'assistant') continue;
    const maybeStop = obj.message && typeof obj.message === 'object' ? obj.message : null;
    if (!maybeStop) continue;
    const stopReason =
      typeof maybeStop.stop_reason === 'string' ? maybeStop.stop_reason.trim().toLowerCase() : '';
    if (!stopReason) continue;
    if (isClaudeAssistantWatchSkippedStopReason(stopReason)) continue;
    const ts = Date.parse(obj.timestamp || '') || 0;
    if (linkedAtMs && ts < linkedAtMs) continue;
    // error / cancelled stop reasons are transient mid-turn states — do not clear.
    if (stopReason === 'error' || stopReason === 'cancelled') return '';
    return 'done';
  }
  return '';
}

const desktopDenialProofs = new WeakMap();

function readClaudeDesktopPermissionDenial(proof, watch) {
  const owned = desktopDenialProofs.get(proof);
  return owned && owned.session_id === watch.session_id && owned.host === (watch.host || '')
    && owned.source === watch.source && owned.transcript_path === watch.transcript_path
    && owned.workspace_path === watch.workspace_path && owned.linked_at === watch.linked_at ? proof : null;
}

function claudeDesktopTranscriptCompletion(raw, watch) {
  let cancelled = null;
  const stoppedChildren = [];
  const records = new Map();
  let deniedPermission = null;
  let followingHuman = null;
  const linkedAt = Date.parse(watch.linked_at);
  for (const line of String(raw || '').split('\n')) {
    if (!line) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (record?.isSidechain !== false || record.entrypoint !== 'claude-desktop'
      || record.sessionId !== watch.session_id || record.cwd !== watch.workspace_path
      || record.agentId || record.agent_id || record.subagentId || record.subagent_id || record.parent_agent_id
      || record.session_id && record.session_id !== watch.session_id
      || record.parent_tool_use_id || record.parentToolUseID || record.parentToolUseId
      || record.transcript_path && record.transcript_path !== watch.transcript_path
      || record.transcriptPath && record.transcriptPath !== watch.transcript_path
      || ['host', 'remote_host', 'remoteHost', 'source_host'].some(key => record[key] && record[key] !== (watch.host || ''))) continue;
    if (typeof record.uuid === 'string' && record.uuid) records.set(record.uuid, records.has(record.uuid) ? null : record);
    if (record.type !== 'user'
      || typeof record.promptId !== 'string' || !record.promptId || record.prompt_id && record.prompt_id !== record.promptId) continue;
    const at = claudeEventTimeMs(record);
    if (!at || at < linkedAt) continue;
    if (record.turnOrigin === 'human' && record.origin?.kind === 'human' && record.promptId !== cancelled?.query) {
      if (deniedPermission && record.promptId !== deniedPermission.query) followingHuman = record.promptId;
      cancelled = null;
      stoppedChildren.length = 0;
    } else if (isClaudeUserRequestInterrupted(record)) {
      cancelled = { query: record.promptId, native_at: new Date(at).toISOString() };
      const result = records.get(record.parentUuid);
      const call = records.get(result?.sourceToolAssistantUUID);
      const block = result?.message?.content?.[0];
      const tool = Array.isArray(call?.message?.content)
        ? call.message.content.filter(item => item?.type === 'tool_use' && item.id === block?.tool_use_id) : [];
      if (record.message?.role === 'user' && Array.isArray(record.message.content) && record.message.content.length === 1
        && record.message.content[0]?.type === 'text' && record.message.content[0].text === '[Request interrupted by user for tool use]'
        && result?.type === 'user' && result.promptId === record.promptId
        && result.parentUuid === call?.uuid && result.toolDenialKind === 'user-rejected'
        && result.toolUseResult === 'User rejected tool use' && result.message?.role === 'user'
        && Array.isArray(result.message.content) && result.message.content.length === 1
        && block?.type === 'tool_result' && block.is_error === true && typeof block.tool_use_id === 'string'
        && call?.type === 'assistant' && call.message.role === 'assistant' && tool.length === 1
        && (!call.promptId || call.promptId === record.promptId) && (!call.prompt_id || call.prompt_id === record.promptId)
        && claudeEventTimeMs(call) >= linkedAt && claudeEventTimeMs(call) <= claudeEventTimeMs(result)
        && claudeEventTimeMs(result) <= at) {
        deniedPermission = { ...cancelled, tool_use_id: tool[0].id, tool_name: tool[0].name,
          invocation_uuid: call.uuid, result_uuid: result.uuid, interruption_uuid: record.uuid,
          input_hash: require('./claude_tool_decision').inputHash(tool[0].input) };
        followingHuman = null;
      }
    } else if (record.promptSource === 'system' && record.turnOrigin === 'task_notification'
      && record.origin?.kind === 'task-notification' && record.origin.producer === 'session-task'
      && record.message?.role === 'user') {
      const { desktopKilledChildNotice } = require('./claude_desktop_cancellation');
      const notice = desktopKilledChildNotice({prompt:record.message.content});
      if (notice) stoppedChildren.push({ ...notice, query: record.promptId, at });
    }
  }
  const result = cancelled ? { interruption: cancelled }
    : claudeTranscriptWatchCompletionSince(raw, watch.linked_at) === 'done' ? { completion: 'done' } : {};
  if (deniedPermission?.input_hash) {
    const proof = Object.freeze({ ...deniedPermission, followingHuman });
    desktopDenialProofs.set(proof, { session_id: watch.session_id, host: watch.host || '', source: watch.source,
      transcript_path: watch.transcript_path, workspace_path: watch.workspace_path, linked_at: watch.linked_at });
    result.deniedPermission = proof;
  }
  if (stoppedChildren.length) result.stoppedChildren = stoppedChildren;
  return Object.keys(result).length ? result : '';
}

// Active-generation classification of a local Claude transcript — used to detect that
// a paused (needs-input) watch has resumed (AskUserQuestion answered / new prompt).
async function claudeWatchActiveGenerationSince(transcriptPath) {
  const resolved = assertAllowedClaudeTranscriptPath(transcriptPath);
  let raw = '';
  try {
    raw = await readTailText(resolved);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  return classifyClaudeActiveGenerationFromText(raw, {});
}

function classifyClaudeActiveGenerationFromText(raw, options = {}) {
  let generating = false;
  let startMs = 0;
  let lastMs = Number.isFinite(options.mtimeMs) ? options.mtimeMs : 0;
  let inactiveReason = 'no_start_signal';

  for (const line of String(raw || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    const ts = claudeEventTimeMs(obj);
    if (ts) lastMs = ts;
    if (obj.type === 'user' && isClaudeUserRequestInterrupted(obj)) {
      generating = false;
      inactiveReason = 'completion_signal';
      continue;
    }
    if (obj.type === 'user' && isClaudeAskUserQuestionAnswer(obj)) {
      generating = true;
      startMs = ts || lastMs || startMs;
      lastMs = ts || lastMs;
      inactiveReason = '';
      continue;
    }
    if (obj.type === 'user' && claudeUserRecordHasToolResult(obj)) {
      generating = true;
      startMs = ts || lastMs || startMs;
      lastMs = ts || lastMs;
      inactiveReason = '';
      continue;
    }
    const rawUserText = extractClaudeUserMessageRawText(obj);
    if (truncateCleanHumanPromptPreview(rawUserText, 10)) {
      generating = true;
      startMs = ts || lastMs || startMs;
      lastMs = ts || lastMs;
      inactiveReason = '';
      continue;
    }
    const stop = assistantStopReason(obj);
    if (stop && !isClaudeAssistantMidTurnStopReason(stop)) {
      generating = false;
      inactiveReason = 'completion_signal';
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

async function discoverClaudeRuns(homeDir = os.homedir(), options = {}) {
  const projectsRoot = getClaudeProjectsRoot(homeDir);
  const maxRuns =
    Number.isInteger(options.maxRuns) && options.maxRuns > 0 ? options.maxRuns : DEFAULT_MAX_RUNS;
  // Optional mtime prefilter (options.recentOnlyMs): stat is cheap, tailing 512KB per transcript
  // is not, and ~/.claude/projects can hold 1000+ transcripts. With a recency window set, only
  // transcripts touched within it are tailed/classified — a generating run necessarily has a
  // recent mtime, and applyActiveGenerationStaleCutoff would flip anything older to stale anyway
  // — and of those only the newest maxRuns are read (the local analogue of the remote
  // find|sort|head bound below). Without the option, behavior is unchanged: tail everything,
  // sort, slice.
  const recentOnlyMs =
    Number.isFinite(options.recentOnlyMs) && options.recentOnlyMs > 0 ? options.recentOnlyMs : 0;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  let candidates = [];
  for (const transcriptPath of walkProjectJsonl(projectsRoot)) {
    let st;
    try {
      st = fs.statSync(transcriptPath);
    } catch {
      continue;
    }
    if (recentOnlyMs && (st.mtimeMs || 0) < nowMs - recentOnlyMs) continue;
    candidates.push({ transcriptPath, st });
  }
  if (recentOnlyMs) {
    candidates.sort((a, b) => (b.st.mtimeMs || 0) - (a.st.mtimeMs || 0));
  }
  const runs = [];
  for (const { transcriptPath, st } of candidates) {
    if (recentOnlyMs && runs.length >= maxRuns) break;
    const fallbackSessionId = path.basename(transcriptPath, '.jsonl');
    let tailText = '';
    try {
      tailText = await readTailText(transcriptPath);
    } catch {
      tailText = '';
    }
    if (isSummarizerSession('claude', fallbackSessionId)
      || (st.size <= DEFAULT_TAIL_BYTES && isSummarizerPrompt(firstClaudeUserPromptFromText(tailText)))) continue;
    const meta = extractClaudeSessionMetadata(tailText, fallbackSessionId);
    runs.push({
      kind: 'ide_agent',
      provider: 'claude',
      source: 'local',
      session_id: meta.session_id || fallbackSessionId,
      transcript_path: transcriptPath,
      title: meta.title || '',
      workspace_path: meta.workspace_path || '',
      model: meta.model || '',
      updated_at: meta.updated_at || '',
      surface: meta.surface || '',
      mtime_ms: st.mtimeMs || 0,
      last_user_preview: latestClaudeUserPreviewFromTail(tailText, 10),
      transcript_tail: tailText,
      ...classifyClaudeActiveGenerationFromText(tailText, {
        mtimeMs: st.mtimeMs || 0,
        nowMs: options.nowMs,
        activeStaleMs: options.activeStaleMs,
      }),
    });
  }
  runs.sort((a, b) => (b.mtime_ms || 0) - (a.mtime_ms || 0));
  return runs.slice(0, maxRuns);
}

async function claudePausedWatchShouldCancel(ideTracking, pausedAtIso, options = {}) {
  if (!ideTracking?.transcript_path || !pausedAtIso) return false;
  if (ideTracking.source === 'ssh') return false;
  try {
    const resolved = assertAllowedClaudeTranscriptPath(ideTracking.transcript_path, options.homeDir);
    const raw = await fsp.readFile(resolved, 'utf8');
    return claudeTranscriptCancelSince(raw, pausedAtIso);
  } catch {
    return false;
  }
}

function normalizeClaudePickerSessionId(id) {
  if (typeof id !== 'string') return '';
  return id.trim();
}

function normalizeClaudePickerTranscriptPath(p) {
  if (typeof p !== 'string') return '';
  return p.trim();
}

function findClaudeHookSnapshotForRun(run, snapshots) {
  if (!run || !Array.isArray(snapshots) || !snapshots.length) return null;
  const wantedSession = normalizeClaudePickerSessionId(run.session_id);
  const wantedTranscript = normalizeClaudePickerTranscriptPath(run.transcript_path);
  for (const snap of snapshots) {
    if (!snap) continue;
    if (wantedSession && snap.session_id && wantedSession === normalizeClaudePickerSessionId(snap.session_id)) {
      return snap;
    }
    if (
      wantedTranscript &&
      snap.transcript_path &&
      wantedTranscript === normalizeClaudePickerTranscriptPath(snap.transcript_path)
    ) {
      return snap;
    }
  }
  return null;
}

function isClaudePermissionAttentionReason(reason) {
  const r = String(reason || '').trim();
  return r === 'permission_request' || r === 'permission_prompt';
}

function claudeUserRecordHasToolResult(obj) {
  if (!obj || obj.type !== 'user') return false;
  if (obj.tool_use_result != null) return true;
  if (obj.parent_tool_use_id) return true;
  const content = obj?.message?.content;
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (block && block.type === 'tool_result') return true;
  }
  return false;
}

const CLAUDE_TRANSCRIPT_NOISE_TYPES = new Set(['queue-operation', 'file-history-snapshot', 'ai-title', 'custom-title']);

/**
 * True when the session JSONL shows the user answered a permission prompt after `sinceIso`.
 * Only a user tool_result counts when the tail was read — assistant lines (including tool_use)
 * can be appended after the PermissionRequest hook while the prompt is still open.
 * When the tail is empty, fall back to transcript mtime growth after the hook.
 */
function claudeTranscriptPermissionResolvedSince(raw, sinceIso, options = {}) {
  const sinceMs = Date.parse(sinceIso || '') || 0;
  if (!sinceMs) return false;
  const mtimeSlackMs =
    Number.isFinite(options.mtimeSlackMs) && options.mtimeSlackMs >= 0 ? options.mtimeSlackMs : 750;
  const mtimeMs = Number.isFinite(options.mtimeMs) ? options.mtimeMs : 0;

  let scannedTranscriptLine = false;
  for (const line of String(raw || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    if (CLAUDE_TRANSCRIPT_NOISE_TYPES.has(obj.type)) continue;
    scannedTranscriptLine = true;
    const ts = claudeEventTimeMs(obj);
    if (!ts || ts <= sinceMs) continue;
    if (obj.type === 'user' && claudeUserRecordHasToolResult(obj)) return true;
  }
  if (!scannedTranscriptLine && mtimeMs > sinceMs + mtimeSlackMs) return true;
  return false;
}

/** Whether a hook completion_hint should still block picker / auto-clear (permission not answered yet). */
function claudePermissionCompletionHintStillBlocks(hint, options = {}) {
  if (!hint || !hint.completion_hint) return false;
  if (!isClaudePermissionAttentionReason(hint.attention_reason)) return true;
  // Current hook snapshots carry explicit outstanding gate lifecycles. While any authoritative
  // owner remains, a transcript heuristic cannot declare the hint stale; matching PostToolUse is
  // the resolution. Replays that prove the historical capture omitted that close mark only that
  // row requires_post_tool_use:false and retain the legacy transcript fallback.
  if (
    Array.isArray(hint.permission_gates)
    && hint.permission_gates.some((gate) => gate?.requires_post_tool_use !== false)
  ) return true;
  const tailText = typeof options.tailText === 'string' ? options.tailText : '';
  return !claudeTranscriptPermissionResolvedSince(tailText, hint.updated_at || '', {
    mtimeMs: options.mtimeMs,
    mtimeSlackMs: options.mtimeSlackMs,
  });
}

/**
 * The control-Mac instant `localMs` expressed in the remote clock, rounded LATE: the remote second
 * was read somewhere between localBeforeMs and localAfterMs and truncates up to 1s, so the latest
 * remote instant consistent with the bracket is used. 0 when the read carried no remote clock.
 */
function remoteClockBaselineMs(localMs, read) {
  if (!localMs || !read || !read.remoteNowMs || !read.localBeforeMs || !read.localAfterMs
    || read.localAfterMs < read.localBeforeMs) return 0;
  return localMs - read.localBeforeMs + read.remoteNowMs + 1000;
}

async function claudePermissionCompletionHintIsStale(ideTracking, hint, options = {}) {
  if (!hint || !hint.completion_hint || !isClaudePermissionAttentionReason(hint.attention_reason)) {
    return false;
  }
  if (
    Array.isArray(hint.permission_gates)
    && hint.permission_gates.some((gate) => gate?.requires_post_tool_use !== false)
  ) return false;
  const transcriptPath =
    typeof ideTracking?.transcript_path === 'string' ? ideTracking.transcript_path.trim() : '';
  if (!transcriptPath) return false;
  let tailText = '';
  let mtimeMs = 0;
  try {
    if (ideTracking.source === 'ssh') {
      return false;
    } else {
      const resolved = assertAllowedClaudeTranscriptPath(transcriptPath, options.homeDir);
      const st = fs.statSync(resolved);
      mtimeMs = st.mtimeMs || 0;
      tailText = await readTailText(resolved);
    }
  } catch {
    return false;
  }
  return claudeTranscriptPermissionResolvedSince(tailText, hint.updated_at || '', { mtimeMs });
}

/**
 * Merge Claude Code hook snapshots into transcript-discovered picker rows.
 * Stop hooks hide finished sessions; permission hooks clear the watcher but keep the picker row
 * available so the task can be re-linked after approve (no reliable post-approve signal required).
 */
function enrichClaudePickerRunWithHook(run, snap) {
  if (!run || typeof run !== 'object') return run;
  if (!snap) return run;
  const tailText = typeof run.transcript_tail === 'string' ? run.transcript_tail : '';
  const hint = {
    completion_hint: !!snap.completion_hint,
    attention_reason: snap.attention_reason || '',
    updated_at: snap.updated_at || '',
  };

  if (hint.completion_hint && isClaudePermissionAttentionReason(hint.attention_reason)) {
    const pickerGenerating = !!run.generating || !!snap.generating;
    return {
      ...run,
      generating: pickerGenerating,
      start_signal_at: run.start_signal_at,
      last_activity_at: run.last_activity_at || snap.updated_at,
      inactive_reason: pickerGenerating ? '' : run.inactive_reason || hint.attention_reason,
      completion_hint: false,
      attention_reason: hint.attention_reason,
    };
  }

  const transcriptInterrupted = claudeTranscriptTailEndsWithUserInterrupt(tailText);
  const hasTranscriptSignal = String(tailText || '').trim().length > 0;
  const completionHintSuperseded = claudeTranscriptHasUserStartAfter(tailText, hint.updated_at);
  const effectiveCompletionHint = hint.completion_hint && !completionHintSuperseded;
  const hookGenerating =
    !!snap.generating &&
    !effectiveCompletionHint &&
    !transcriptInterrupted &&
    (!hasTranscriptSignal || !!run.generating);
  const blocks = effectiveCompletionHint && claudePermissionCompletionHintStillBlocks(
    {
      ...hint,
      completion_hint: effectiveCompletionHint,
    },
    {
      tailText,
      mtimeMs: run.mtime_ms,
    }
  );
  const transcriptGenerating = transcriptInterrupted ? false : !!run.generating;
  const pickerGenerating = blocks ? false : hookGenerating || transcriptGenerating;
  const updatedMs = Date.parse(snap.updated_at || '') || run.mtime_ms || 0;
  const runLastMs = Date.parse(run.last_activity_at || '') || 0;
  const lastActivityMs = Math.max(updatedMs, runLastMs);
  if (pickerGenerating && completionHintSuperseded && transcriptGenerating) {
    return {
      ...run,
      generating: true,
      start_signal_at: run.start_signal_at,
      last_activity_at: toIso(lastActivityMs) || run.last_activity_at,
      inactive_reason: '',
      completion_hint: false,
      attention_reason: hint.attention_reason,
    };
  }
  const activeGen = applyActiveGenerationStaleCutoff(
    {
      generating: pickerGenerating,
      start_signal_at: run.start_signal_at,
      last_activity_at: toIso(lastActivityMs) || run.last_activity_at,
      inactive_reason: pickerGenerating ? '' : hint.attention_reason || 'completion_signal',
    },
    { mtimeMs: run.mtime_ms || updatedMs }
  );
  return {
    ...run,
    ...activeGen,
    completion_hint: blocks,
    attention_reason: hint.attention_reason,
  };
}

function enrichClaudePickerRunsWithHooks(runs, snapshots) {
  if (!Array.isArray(runs) || !runs.length) return runs || [];
  const snaps = Array.isArray(snapshots) ? snapshots : [];
  return runs.map((run) => {
    const enriched = enrichClaudePickerRunWithHook(run, findClaudeHookSnapshotForRun(run, snaps));
    if (!enriched || typeof enriched !== 'object') return enriched;
    const { transcript_tail, ...rest } = enriched;
    if (isUserRequestInterruptedPreview(rest.last_user_preview)) {
      rest.last_user_preview = '';
    }
    return rest;
  });
}

/**
 * Reconcile hook-store picker rows with the Claude session transcript so cancelled
 * or completed turns do not stay "active" when hooks never fired Stop.
 */
async function enrichClaudePickerRunWithTranscript(run, snap, options = {}) {
  if (!run || typeof run !== 'object') return run;
  const out = { ...run };
  const transcriptPath = typeof run.transcript_path === 'string' ? run.transcript_path.trim() : '';
  if (transcriptPath) {
    try {
      let tail = '';
      let mtimeMs = Number.isFinite(run.mtime_ms) ? run.mtime_ms : 0;
      if (run.source === 'ssh') {
        tail = '';
      } else {
        const resolved = assertAllowedClaudeTranscriptPath(transcriptPath, options.homeDir);
        const st = fs.statSync(resolved);
        mtimeMs = st.mtimeMs || mtimeMs;
        tail = await readTailText(resolved);
      }
      if (String(tail || '').trim()) {
        out.transcript_tail = tail;
        const preview = latestClaudeUserPreviewFromTail(tail, 10);
        if (preview) out.last_user_preview = preview;
        Object.assign(
          out,
          classifyClaudeActiveGenerationFromText(tail, {
            mtimeMs,
            nowMs: options.nowMs,
            activeStaleMs: options.activeStaleMs,
          })
        );
        if (out.generating) {
          out.completion_hint = false;
        } else if (out.inactive_reason === 'completion_signal') {
          out.completion_hint = true;
        }
      }
    } catch {
      // Keep hook-derived generation when the transcript is missing or unreadable.
    }
  }
  // Backfill the chat title (Claude's aiTitle) so linked Claude chats show a title like codex/gemini
  // do. Hook snapshots carry none, and the transcript read above targets the tail. Local: cached head
  // read, where the ai-title actually lives. SSH tracking was cut (2026-11-18): a remote run gets none.
  if (!out.title) {
    if (run.source !== 'ssh' && transcriptPath) {
      out.title = claudeTitleForTranscript(transcriptPath, options.homeDir) || '';
    }
  }
  // Backfill the surface (cli / desktop / plugin) from the transcript's `entrypoint`. Claude stamps
  // it on nearly every record, so the tail read above reliably carries it for local and remote alike.
  if (!out.surface) {
    const surf = claudeSurfaceFromTailText(typeof out.transcript_tail === 'string' ? out.transcript_tail : '');
    if (surf) out.surface = surf;
  }
  // Backfill the model (assistant message.model) from the same tail. The SessionStart hook omits
  // `model` in print mode (`claude -p`) and on Desktop, so a hook-only run carries none until the
  // transcript fills it — mirrors the surface/title backfill above and feeds tracking.model →
  // live_feed_service lifecycleForTask `wt.model` (E-lite L1 §3.1).
  if (!out.model) {
    const meta = extractClaudeSessionMetadata(
      typeof out.transcript_tail === 'string' ? out.transcript_tail : '',
      out.session_id
    );
    if (meta.model) out.model = meta.model;
  }
  const enriched = enrichClaudePickerRunWithHook(out, snap);
  if (!enriched || typeof enriched !== 'object') return enriched;
  const { transcript_tail, ...rest } = enriched;
  if (isUserRequestInterruptedPreview(rest.last_user_preview)) {
    rest.last_user_preview = '';
  }
  return rest;
}

async function enrichClaudeHookPickerRuns(runs, snapshots, options = {}) {
  if (!Array.isArray(runs) || !runs.length) return runs || [];
  const snaps = Array.isArray(snapshots) ? snapshots : [];
  return Promise.all(
    runs.map((run) => {
      const snap = findClaudeHookSnapshotForRun(run, snaps);
      const runOpts = options;
      return enrichClaudePickerRunWithTranscript(run, snap, runOpts);
    })
  );
}

module.exports = {
  DEFAULT_MAX_RUNS,
  normalizeClaudeSurface,
  extractClaudeSessionMetadata,
  assertAllowedClaudeTranscriptPath,
  discoverClaudeRuns,
  latestClaudeUserPreviewFromTail,
  readRemoteWindowObservation,
  claudeTranscriptTaskCompletedSince,
  claudeTranscriptCancelSince,
  claudeTranscriptWatchCompletionSince,
  claudeDesktopTranscriptCompletion,
  readClaudeDesktopPermissionDenial,
  claudePausedWatchShouldCancel,
  claudeWatchActiveGenerationSince,
  classifyClaudeActiveGenerationFromText,
  claudeTranscriptTailEndsWithUserInterrupt,
  isClaudeUserRequestInterrupted,
  isClaudeAssistantMidTurnStopReason,
  isClaudeAssistantWatchSkippedStopReason,
  findClaudeHookSnapshotForRun,
  isClaudePermissionAttentionReason,
  claudeTranscriptPermissionResolvedSince,
  claudePermissionCompletionHintStillBlocks,
  claudePermissionCompletionHintIsStale,
  remoteClockBaselineMs,
  enrichClaudePickerRunWithHook,
  enrichClaudePickerRunsWithHooks,
  enrichClaudePickerRunWithTranscript,
  enrichClaudeHookPickerRuns,
  claudeTitleForTranscript,
};
