const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { assertValidRemoteSource, createSshRunner } = require('./remote_cursor_tracker');
const { applyActiveGenerationStaleCutoff, toIso } = require('./active_generation');
const { isAgentOwnedRollout: isChatGptWorkRollout } = require('./chatgpt_work_send_verify');
const { isCodexChromeAsyncNativeHeader } = require('./codex_async_questions');
const { isSummarizerSession, isSummarizerPrompt } = require('./auto_context_sessions');

const DEFAULT_MAX_RUNS = 20;
const DEFAULT_TAIL_BYTES = 512 * 1024;
const CODEX_TURN_BOUNDARY = /"type":"(?:task_started|task_complete|turn_aborted|user_message)"/;
const REMOTE_CODEX_ROOT = '$HOME/.codex/sessions';

function normalizePosixAbsolute(p) {
  if (typeof p !== 'string') throw new Error('Path must be a string');
  const trimmed = p.trim();
  if (!trimmed.startsWith('/')) throw new Error('Path must be absolute');
  const normalized = path.posix.normalize(trimmed);
  if (normalized === '.') throw new Error('Path must be absolute');
  return normalized;
}

function posixPrefix(root) {
  return root.endsWith('/') ? root : `${root}/`;
}

function getCodexRoot(homeDir = os.homedir()) {
  return path.resolve(path.join(homeDir, '.codex'));
}

function getCodexSessionsRoot(homeDir = os.homedir()) {
  return path.resolve(path.join(getCodexRoot(homeDir), 'sessions'));
}

function assertAllowedCodexTranscriptPath(transcriptPath, homeDir = os.homedir()) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) {
    throw new Error('transcript_path is required');
  }
  const resolved = path.resolve(transcriptPath.trim());
  const allowedRoot = getCodexSessionsRoot(homeDir);
  const prefix = allowedRoot.endsWith(path.sep) ? allowedRoot : `${allowedRoot}${path.sep}`;
  if (resolved !== allowedRoot && !resolved.startsWith(prefix)) {
    throw new Error('transcript_path must be under ~/.codex/sessions');
  }
  if (!resolved.endsWith('.jsonl')) {
    throw new Error('transcript_path must be a .jsonl file');
  }
  return resolved;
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
  let text;
  try {
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, start);
    text = buf.toString('utf8');
    if (start > 0 && text.length) {
      const nl = text.indexOf('\n');
      if (nl !== -1) text = text.slice(nl + 1);
    }
  } finally {
    await fh.close();
  }
  // One long turn (an overnight run with subagents) can push its task_started out of the
  // tail; the classifier then reads "no_start_signal" and the run drops out of the picker.
  // ponytail: re-reads a 4x wider tail each step; cap at 32 MB, index turn offsets if that bites.
  if (start > 0 && maxBytes < 32 * 1024 * 1024 && !CODEX_TURN_BOUNDARY.test(text)) {
    return readTailText(filePath, maxBytes * 4);
  }
  return text;
}

function parseCodexSessionIndex(indexPath) {
  if (!fs.existsSync(indexPath)) return [];
  const raw = fs.readFileSync(indexPath, 'utf8');
  const out = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    const sessionId = typeof obj.id === 'string' ? obj.id.trim() : '';
    if (!sessionId) continue;
    out.push({
      session_id: sessionId,
      title: typeof obj.thread_name === 'string' ? obj.thread_name.trim() : '',
      updated_at: typeof obj.updated_at === 'string' ? obj.updated_at : '',
    });
  }
  return out;
}

// Codex records a session id in three shapes: the lifecycle hooks and the rollout's session_meta
// carry the bare session UUID (019f…-…); the rollout transcript FILE is named
// rollout-<timestamp>-<uuid>.jsonl. The on-disk thread index (~/.codex/session_index.jsonl) is
// keyed by the bare UUID. Normalize any of those forms to the bare UUID so a title lookup matches
// regardless of which the caller holds. When no UUID is present (older or synthetic ids) fall back
// to the trimmed value so an exact-id index still matches.
//
// RESUMED THREADS (Codex 0.161/0.162, paginated history): resuming a thread writes a NEW history
// segment named rollout-<timestamp>-<thread id>_<segment id>.jsonl. Its session_meta `id` and
// `session_id` are the THREAD id (the first UUID), hooks and spawned workers name the thread id too
// (workers' parent_thread_id), and session_index.jsonl lists only the thread id. The trailing
// segment UUID is a page id (the next segment's history_base.thread_id names it), never the thread.
// parseCodexRolloutName is the ONE reader of that shape; every id derived from a rollout name goes
// through it so the segment UUID is never mistaken for the thread.
const CODEX_UUID_SRC = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const CODEX_SESSION_UUID_RE = new RegExp(`(${CODEX_UUID_SRC})(?:\\.jsonl)?$`, 'i');
// Only the exact native resumed basename (optionally behind a directory, optionally .jsonl) reads as
// <thread>_<segment>; any other `x_<uuid>` keeps the plain trailing-UUID reading below.
const CODEX_RESUMED_ROLLOUT_RE = new RegExp(
  `(?:^|/)rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-(${CODEX_UUID_SRC})_(${CODEX_UUID_SRC})(?:\\.jsonl)?$`,
  'i'
);

/**
 * { thread_id, segment_id } (lowercased) for a rollout file name, basename or path, with or without
 * `.jsonl`; segment_id is '' for an ordinary rollout-<ts>-<uuid> name. null when the value does not
 * end in a UUID. Never falls back to the raw value.
 */
function parseCodexRolloutName(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) return null;
  const resumed = s.match(CODEX_RESUMED_ROLLOUT_RE);
  if (resumed) return { thread_id: resumed[1].toLowerCase(), segment_id: resumed[2].toLowerCase() };
  const m = s.match(CODEX_SESSION_UUID_RE);
  return m ? { thread_id: m[1].toLowerCase(), segment_id: '' } : null;
}

function extractCodexSessionKey(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) return '';
  const parsed = parseCodexRolloutName(s);
  return parsed ? parsed.thread_id : s;
}

// The thread id of a rollout FILE's name (rollout-<time>-<thread id>.jsonl, or a resumed segment's
// rollout-<time>-<thread id>_<segment id>.jsonl -> the thread id), lowercased, or '' when the name
// ends in anything else. Stricter than extractCodexSessionKey on purpose: it
// never falls back to the raw value, so a caller can stamp the result on a row as that row's
// `thread_id` without ever stamping a path or a made-up id.
//
// ONE COPY, TWO WRITERS (Megalist S23, 2026-09-25). ChatGPT Work marks every merged parent rollout
// row with this id live (scripts/sessions/chatgpt_work_signal_session.js recordRolloutLines, C15),
// and `codex_signal_session --rebuild-from-transcript` marks the same rows the same way when it
// rebuilds a Work capture. Both read it from here so a rebuilt recording cannot drift from a live one.
function rolloutThreadId(rolloutPath) {
  const s = String(rolloutPath || '');
  if (!/\.jsonl$/i.test(s)) return '';
  const parsed = parseCodexRolloutName(s);
  return parsed ? parsed.thread_id : '';
}

// mtime-cached reader for the Codex thread index. The picker enriches up to DEFAULT_MAX_RUNS rows on
// every refresh; re-reading and re-parsing session_index.jsonl per row would be wasteful, so we cache
// the parsed Map<sessionKey,{title,updated_at}> and reuse it until the file's mtime/size changes.
// Never throws — a missing or unreadable index yields an empty Map (callers then return '').
let codexSessionIndexCache = { path: '', mtimeMs: -1, size: -1, map: new Map() };
function loadCodexSessionIndexMap(homeDir = os.homedir()) {
  const indexPath = path.join(getCodexRoot(homeDir), 'session_index.jsonl');
  let st;
  try {
    st = fs.statSync(indexPath);
  } catch {
    return new Map();
  }
  if (
    codexSessionIndexCache.path === indexPath &&
    codexSessionIndexCache.mtimeMs === st.mtimeMs &&
    codexSessionIndexCache.size === st.size
  ) {
    return codexSessionIndexCache.map;
  }
  const map = new Map();
  try {
    for (const row of parseCodexSessionIndex(indexPath)) {
      const key = extractCodexSessionKey(row.session_id);
      if (!key) continue;
      // A session id should appear once, but if it repeats keep the newest updated_at.
      const prev = map.get(key);
      if (!prev || String(row.updated_at || '') >= String(prev.updated_at || '')) {
        map.set(key, { title: row.title || '', updated_at: row.updated_at || '' });
      }
    }
  } catch {
    return codexSessionIndexCache.map || new Map();
  }
  codexSessionIndexCache = { path: indexPath, mtimeMs: st.mtimeMs, size: st.size, map };
  return map;
}

// Real Codex thread title for a picker run, read from the on-disk thread index that Codex writes
// when a thread is named (the desktop app, the IDE/plugin, and the interactive TUI all populate
// thread_name). Keyed by the run's session UUID — taken from run.session_id (hooks + session_meta
// carry the bare UUID) and, as a fallback, from the rollout filename which embeds the same UUID.
// Returns '' when the session has no named-thread entry: `codex exec` and app-server-driven runs are
// never auto-named, and we must NOT fabricate a title from the first user prompt. Never throws.
function codexThreadTitleForRun(run, homeDir = os.homedir()) {
  try {
    if (!run || typeof run !== 'object') return '';
    const key =
      extractCodexSessionKey(run.session_id) ||
      extractCodexSessionKey(
        typeof run.transcript_path === 'string' ? path.basename(run.transcript_path) : ''
      );
    if (!key) return '';
    const hit = loadCodexSessionIndexMap(homeDir).get(key);
    return hit && typeof hit.title === 'string' ? hit.title : '';
  } catch {
    return '';
  }
}

function walkJsonlFiles(rootDir) {
  const out = [];
  if (!fs.existsSync(rootDir)) return out;
  const stack = [rootDir];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (entry.isFile() && full.endsWith('.jsonl')) {
        out.push(full);
      }
    }
  }
  return out;
}

function firstWords(text, maxWords = 10) {
  const one = String(text || '').replace(/\s+/g, ' ').trim();
  if (!one) return '';
  const words = one.split(' ');
  if (words.length <= maxWords) return one;
  return `${words.slice(0, maxWords).join(' ')}…`;
}

/**
 * Drop pasted terminal session lines (conda env, user@host, cwd, % prompt, command)
 * so the watch list shows the actual follow-up question when present on later lines.
 */
function stripLeadingShellSessionLines(text) {
  const raw = String(text || '');
  const lines = raw.split(/\r?\n/);
  const isShellPromptLine = (line) => {
    const t = line.trim();
    if (!t) return false;
    const withConda = /^\([^)]*\)\s+\S+@\S+\s+\S+\s+[%$#>]\s*/.test(t);
    const noConda = /^\S+@\S+\s+\S+\s+[%$#>]\s*/.test(t);
    if (!(withConda || noConda)) return false;
    // Same line as a real question (e.g. after `% python … Can you …`) — do not drop the whole line.
    if (/\b(Can|Could|Why|How|What|Please|Is|Does|Did|Will|Would|Should|Explain|Summarize|Help|Check|Review)\b/i.test(t)) {
      return false;
    }
    return true;
  };
  let i = 0;
  while (i < lines.length && isShellPromptLine(lines[i])) i += 1;
  while (i < lines.length && !lines[i].trim()) i += 1;
  return lines.slice(i).join('\n');
}

function stripInlineShellPromptPrefix(text) {
  const t = String(text || '');
  if (t.includes('\n')) return t;
  return t.replace(/^(?:\([^)]*\)\s+)?\S+@\S+\s+\S+\s+[%$#>]\s+/, '').trim();
}

/** After zsh-style prompt removal, drop a pasted `python path/script.py` when real prose follows. */
function stripLeadingInterpreterLineBeforeProse(text) {
  const t = String(text || '').trim();
  const startsAsRun =
    /^(python3?|conda(?:\s+run)?|pip|npm|npx|node|yarn|pnpm)\s+\S/i.test(t) && (t.includes('/') || /\.(py|sh|mjs|cjs)\b/i.test(t));
  if (!startsAsRun) return t;
  const prose = /\s+(Can|Could|Why|How|What|Please|Is|Does|Did|Will|Would|Should|If|When|Where|Explain|Summarize|Help|Look|Check|Review|Tell|Give|Show|Walk|Debug|Fix)\b/i;
  const idx = t.search(prose);
  if (idx === -1) return '';
  return t.slice(idx).trim();
}

// ChatGPT for Chrome's side panel (surface 'chrome') puts a tab-context block before every prompt,
// with the user's own words after a "## My request:" line. Live shape, from both the hooks and the
// rollout (P15 first live check, 2026-09-24):
//   # Chrome tabs:
//   - The user has the Chrome extension side panel open.
//   - Current URL: <url>
//   - Selected tab:
//     - [selected] Tab ID <n>: <url>
//
//   ## My request:
//   <the user's words>
// Only text that STARTS with that block is touched.
const CHROME_TABS_REQUEST = /^# Chrome tabs:\r?\n[\s\S]*?\n## My request:\s*([\s\S]*)$/;

/**
 * The user's own words inside a ChatGPT for Chrome prompt, as typed (line breaks kept), or '' when
 * the text is not that shape or nothing follows the marker. Shared with the live feed's prompt row
 * (lib/live_turn_normalizer.js), so the board preview and the feed agree.
 */
function codexChromeRequestText(text) {
  const match = String(text || '').trim().match(CHROME_TABS_REQUEST);
  return match ? match[1].trim() : '';
}

function cleanPromptBody(text) {
  let cleaned = String(text || '').trim();
  cleaned = stripLeadingShellSessionLines(cleaned);
  cleaned = stripInlineShellPromptPrefix(cleaned);
  cleaned = stripLeadingInterpreterLineBeforeProse(cleaned);
  const requestMatch = cleaned.match(/(?:^|\n)## My request for Codex:\s*([\s\S]*)$/i);
  if (requestMatch) cleaned = requestMatch[1].trim();
  const userQueryMatch = cleaned.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/i);
  if (userQueryMatch) cleaned = userQueryMatch[1].trim();
  return cleaned.replace(/\s+/g, ' ').trim();
}

function cleanCodexPromptText(text) {
  // A Chrome request is cleaned like any prompt. When that leaves nothing (no words after the
  // marker, or a request that is only a pasted shell prompt or a bare `python …` line, which the
  // shell clean-up drops), fall back to cleaning the whole text as before the strip existed: an
  // empty result would stop the rollout reader counting the message as the start of a turn.
  const request = codexChromeRequestText(text);
  return (request && cleanPromptBody(request)) || cleanPromptBody(text);
}

function extractCodexUserText(obj) {
  const payload = obj?.payload;
  if (!payload || payload.type !== 'message' || payload.role !== 'user') return '';
  const content = payload.content;
  if (typeof content === 'string') return cleanCodexPromptText(content);
  if (!Array.isArray(content)) return '';
  const pieces = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (typeof block.text === 'string') pieces.push(block.text);
    if (typeof block.content === 'string') pieces.push(block.content);
  }
  return cleanCodexPromptText(pieces.join('\n'));
}

function firstCodexUserPromptFromText(raw) {
  for (const line of String(raw || '').split('\n')) {
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const payload = obj?.payload;
    if (payload?.type !== 'message' || payload.role !== 'user') continue;
    if (typeof payload.content === 'string') return payload.content;
    if (Array.isArray(payload.content)) {
      return payload.content.map((part) => part?.text || part?.content || '').join('\n');
    }
  }
  return '';
}

/** Clean IDE scaffolding from a raw hook/transcript prompt, then truncate to maxWords. */
function codexPromptPreviewFromText(text, maxWords = 10) {
  const cleaned = cleanCodexPromptText(text);
  if (!cleaned) return '';
  return firstWords(cleaned, maxWords);
}

// Codex writes some context it injects as USER-role messages, each content item one whole tagged
// block. Codex Desktop 26.1013 / core 0.163 (native rollout, 2026-10-20) writes
// <environment_context> and <external_codex_apps_open_page> user messages before the human prompt;
// older cores wrote <user_instructions>. A row linked in that window previewed the context block.
// Preview-only: the turn classifier still reads every user message through extractCodexUserText.
const CODEX_INJECTED_USER_CONTEXT_TAGS = ['environment_context', 'external_codex_apps_open_page', 'user_instructions'];
const CODEX_INJECTED_USER_CONTEXT = new RegExp(
  `^<(${CODEX_INJECTED_USER_CONTEXT_TAGS.join('|')})>[\\s\\S]*</\\1>$`
);

function isCodexInjectedUserContextText(text) {
  return CODEX_INJECTED_USER_CONTEXT.test(String(text || '').trim());
}

// Heartbeat wakes: a thread's own scheduled automation (kind 'heartbeat', lib/codex_heartbeat_automations.js)
// starts a turn with no user send. Measured on ChatGPT.app 26.1016.62342 Work local (codex_work_desktop
// 0.163.0-alpha.11.x, GF-W22 2026-10-23 and GF-NS3 2026-10-24) and Codex Desktop (core 0.162.0-alpha.17.2,
// daily wakes 2026-10-14 to 2026-10-24), each wake writes, in order:
//   event_msg task_started   turn_attribution.turn_trigger "automation_heartbeat_scheduled"
//   developer message        "<heartbeat_instructions>## Heartbeats …" (how to answer one; never a prompt)
//   user message             one input_text item, content_item_kinds ['user.heartbeat']:
//     <heartbeat>
//       <automation_id>gfns-w1-wake</automation_id>
//       <current_time_iso>2026-10-24T20:49:10.675Z</current_time_iso>
//       <instructions>
//     <the automation's prompt, verbatim>
//       </instructions>
//     </heartbeat>
// Codex Desktop also fires UserPromptSubmit for the wake (the banked codex/background-wakeup/app-recording-mech-v1
// wake prompt is sanitized to 247 characters, a measured envelope's exact length). The app shows the turn's
// user row as the automation's prompt alone, labelled "Sent by scheduled task". Strict: exactly one envelope
// with one automation_id (the scheduler's id syntax), at most one current_time_iso and exactly one non-empty
// instructions block, in that order, with only whitespace between them. A stated content kind other than
// exactly ['user.heartbeat'] (the 'user.text' of a message the user typed), a second block, a nested or
// unclosed tag, text outside the tags or an oversized envelope is not a wake.
const CODEX_HEARTBEAT_ENVELOPE = /^<heartbeat>\s*<automation_id>([^<>]*)<\/automation_id>\s*(?:<current_time_iso>([^<>]*)<\/current_time_iso>\s*)?<instructions>([\s\S]*)<\/instructions>\s*<\/heartbeat>$/;
const CODEX_HEARTBEAT_TAGS = ['heartbeat', 'automation_id', 'current_time_iso', 'instructions'];
const CODEX_HEARTBEAT_AUTOMATION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/; // lib/codex_heartbeat_automations.js
const CODEX_HEARTBEAT_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const CODEX_HEARTBEAT_MAX_CHARS = 64 * 1024; // the app's own automation.toml cap

/**
 * The automation's prompt (trimmed, line breaks kept) when `text` is exactly one heartbeat wake envelope,
 * else ''. `contentItemKinds` is the rollout record's internal_chat_message_metadata_passthrough
 * content_item_kinds when it states one (a hook body states none: pass nothing). Shared by the rollout
 * reader (lib/live_feed_provider_backfill.js), the hook normalizer (lib/live_turn_normalizer.js) and the
 * picker preview below, so the prompt row and the preview agree.
 */
function codexHeartbeatInstructions(text, contentItemKinds) {
  if (contentItemKinds !== undefined && !(Array.isArray(contentItemKinds) && contentItemKinds.length === 1
    && contentItemKinds[0] === 'user.heartbeat')) return '';
  const value = typeof text === 'string' ? text.trim() : '';
  if (!value.startsWith('<heartbeat>') || value.length > CODEX_HEARTBEAT_MAX_CHARS) return '';
  for (const tag of CODEX_HEARTBEAT_TAGS) {
    const opens = value.split(`<${tag}>`).length - 1;
    if (opens !== value.split(`</${tag}>`).length - 1 || opens > 1 || (!opens && tag !== 'current_time_iso')) return '';
  }
  const match = value.match(CODEX_HEARTBEAT_ENVELOPE);
  if (!match || !CODEX_HEARTBEAT_AUTOMATION_ID.test(match[1])
    || (match[2] !== undefined && !CODEX_HEARTBEAT_TIME.test(match[2]))) return '';
  return match[3].trim();
}

// The answer to a heartbeat wake ends with the decision block the developer <heartbeat_instructions> ask for.
// Measured on the same rollouts (Work local GF-W22 2026-10-23 and GF-NS3 2026-10-24, Codex Desktop 2026-10-23;
// wakes before 2026-10-23 answered in plain text):
//     GFNS-W1-WOKE                                     visible text, optional (absent in GF-W22)
//
//     <heartbeat>
//       <automation_id>gfns-w1-wake</automation_id>    the wake's own id in all three
//       <decision>NOTIFY</decision>                    NOTIFY | DONT_NOTIFY
//       <message>Deleted the GFNS-W1 wake automation.</message>
//     </heartbeat>
// The app (ChatGPT.app 26.1016.62342 renderer, from the bundle) removes the block and shows the text outside it,
// else the block's message (CDATA unwrapped), else its own "Heartbeat completed quietly" for a quiet decision:
// GF-NS3's row read "GFNS-W1-WOKE" and GF-W22's "GFW22-WOKE-OK. One-time automation deleted." (its message).
// Strict, as for the wake envelope: exactly one trailing block with one automation_id (the scheduler's id
// syntax), one decision and at most one message, in that order, with only whitespace between them and none of
// its tags in the text before it. The app's looser cases (a block in a code fence or mid-text, several blocks,
// a bare DONT_NOTIFY) are not read.
const CODEX_HEARTBEAT_DECISION = /<heartbeat>\s*<automation_id>([^<>]*)<\/automation_id>\s*<decision>(NOTIFY|DONT_NOTIFY)<\/decision>\s*(?:<message>([\s\S]*)<\/message>\s*)?<\/heartbeat>$/;
const CODEX_HEARTBEAT_DECISION_TAGS = ['heartbeat', 'automation_id', 'decision', 'message'];

/**
 * What the app shows for a heartbeat turn's answer `text` that ends with exactly one decision block: the
 * text before the block (trimmed, line breaks kept), else the block's message, else '' (a quiet decision
 * with neither). null when `text` is not that shape, so the caller keeps it unchanged. Shared by the
 * rollout reader (notes and the final text) and the hook normalizer (the Stop's final text).
 */
function codexHeartbeatAnswerText(text) {
  const value = typeof text === 'string' ? text.trim() : '';
  if (!value.endsWith('</heartbeat>') || value.length > CODEX_HEARTBEAT_MAX_CHARS) return null;
  for (const tag of CODEX_HEARTBEAT_DECISION_TAGS) {
    const opens = value.split(`<${tag}>`).length - 1;
    if (opens !== value.split(`</${tag}>`).length - 1 || opens > 1 || (!opens && tag !== 'message')) return null;
  }
  const match = value.match(CODEX_HEARTBEAT_DECISION);
  if (!match || !CODEX_HEARTBEAT_AUTOMATION_ID.test(match[1])) return null;
  const visible = value.slice(0, match.index).trim();
  if (CODEX_HEARTBEAT_DECISION_TAGS.some((tag) => visible.includes(`<${tag}>`) || visible.includes(`</${tag}>`))) return null;
  const message = (match[3] ?? '').trim();
  return visible || (message.match(/^<!\[CDATA\[([\s\S]*)\]\]>$/)?.[1]?.trim() ?? message);
}

// Thread goals (`/goal`). Measured on codex-cli 0.162.1 (H25-C01, 2026-10-26: two goals, one automatic continuation
// each), whose core shares the goal extension with Codex Desktop 0.163.0-alpha.11.2. The core writes each goal input
// as ONE user-role input_text item wrapped in an internal envelope, and fires no UserPromptSubmit for either:
//   the user's own goal, written BEFORE the goal turn's task_started (content_item_kinds ['user.goal']):
//     <codex_internal_context source="user_goal">
//     User set the goal: "<objective, a TOML string>"
//     User set goal status: "active".
//     </codex_internal_context>
//   ("User cleared the goal." in the same envelope when a goal is replaced or cleared; "User set the goal:
//   [objective omitted; exceeds the evidence limit]." for an over-long objective);
//   every goal turn's first input, after its task_started (turn_attribution.turn_trigger "goal"; content_item_kinds
//   ['goal.internal_context']; the same kind and envelope on Codex Desktop 0.150 and the 0.154 plugin):
//     <codex_internal_context source="goal">
//     Continue working toward the active thread goal.
//     …the objective and the goals/continuation.md instructions…
//     </codex_internal_context>
// Neither has a UserMessage item of its own. The TUI shows the first as "Goal active / Objective: <objective>" and
// nothing for the second; the Desktop app labels the user's goal message "Sent as goal" and shows no bubble for a
// continuation. So the user's goal is a human prompt whose words are the objective, and the continuation input is never
// a prompt. Strict, as for the heartbeat envelope: exactly one envelope with only whitespace around it, and a stated
// content kind (rollout) must be exactly the one measured; a hook states none.
const CODEX_INTERNAL_CONTEXT_ENVELOPE = /^<codex_internal_context source="([a-z_]+)">\n?([\s\S]*?)\n?<\/codex_internal_context>$/;
const CODEX_GOAL_INPUT_MAX_CHARS = 256 * 1024;

function codexInternalContextEnvelope(text) {
  const value = typeof text === 'string' ? text.trim() : '';
  if (!value.startsWith('<codex_internal_context ') || value.length > CODEX_GOAL_INPUT_MAX_CHARS) return null;
  if (value.split('<codex_internal_context ').length !== 2 || value.split('</codex_internal_context>').length !== 2) return null;
  const match = value.match(CODEX_INTERNAL_CONTEXT_ENVELOPE);
  return match ? { source: match[1], body: match[2] } : null;
}

function statedKindsAre(contentItemKinds, kind) {
  return contentItemKinds === undefined
    || (Array.isArray(contentItemKinds) && contentItemKinds.length === 1 && contentItemKinds[0] === kind);
}

/**
 * Whether a user message is the core's goal-turn input (the "Continue working toward the active thread goal." envelope,
 * content kind ['goal.internal_context']). Never a prompt: the turn it opens has no user request of its own.
 */
function isCodexGoalContinuationInput(text, contentItemKinds) {
  if (!statedKindsAre(contentItemKinds, 'goal.internal_context')) return false;
  const envelope = codexInternalContextEnvelope(text);
  return !!envelope && envelope.source === 'goal';
}

// A TOML string at the start of `text` (basic "…", literal '…', multi-line """…""" or '''…''': the core formats the
// objective with a TOML string writer). Returns { value, rest } or null when `text` does not start with a complete one.
const TOML_SIMPLE_ESCAPES = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\u001b', '"': '"', '\\': '\\' };
function readTomlString(text) {
  const s = String(text);
  const quote = s.startsWith('"""') ? '"""' : s.startsWith("'''") ? "'''" : s.startsWith('"') ? '"' : s.startsWith("'") ? "'" : '';
  if (!quote) return null;
  const literal = quote[0] === "'";
  const multi = quote.length === 3;
  let i = quote.length;
  if (multi && s[i] === '\n') i += 1; // a newline right after the opening delimiter is trimmed
  else if (multi && s.startsWith('\r\n', i)) i += 2;
  let out = '';
  while (i < s.length) {
    if (s.startsWith(quote, i)) {
      let extra = 0; // up to two quote characters before a multi-line closing delimiter are content
      if (multi) while (extra < 2 && s[i + 3 + extra] === quote[0]) extra += 1;
      return { value: out + quote[0].repeat(extra), rest: s.slice(i + quote.length + extra) };
    }
    const ch = s[i];
    if (!multi && (ch === '\n' || ch === '\r')) return null;
    if (literal || ch !== '\\') { out += ch; i += 1; continue; }
    const next = s[i + 1];
    if (Object.hasOwn(TOML_SIMPLE_ESCAPES, next)) { out += TOML_SIMPLE_ESCAPES[next]; i += 2; continue; }
    const width = next === 'u' ? 4 : next === 'U' ? 8 : next === 'x' ? 2 : 0;
    const hex = width ? s.slice(i + 2, i + 2 + width) : '';
    if (width && hex.length === width && /^[0-9A-Fa-f]+$/.test(hex) && parseInt(hex, 16) <= 0x10ffff) {
      out += String.fromCodePoint(parseInt(hex, 16)); i += 2 + width; continue;
    }
    if (multi) { // a line-ending backslash drops the line break and the whitespace after it
      let j = i + 1;
      while (s[j] === ' ' || s[j] === '\t') j += 1;
      if (s[j] === '\n' || s.startsWith('\r\n', j)) {
        while (j < s.length && /[ \t\r\n]/.test(s[j])) j += 1;
        i = j; continue;
      }
    }
    return null;
  }
  return null;
}

/**
 * The user's own goal message (content kind ['user.goal'], the "user_goal" envelope): { kind: 'set', objective } for
 * "User set the goal: <objective>" (the objective decoded, line breaks kept; the core's own sentence when it omitted an
 * over-long objective), { kind: 'cleared' } for "User cleared the goal.", { kind: 'other' } for every other goal
 * record in that envelope (a status line), and null when the message is not a goal record (an ordinary user message).
 */
function codexUserGoalMessage(text, contentItemKinds) {
  if (!statedKindsAre(contentItemKinds, 'user.goal')) return null;
  const envelope = codexInternalContextEnvelope(text);
  if (!envelope || envelope.source !== 'user_goal') return null;
  const PREFIX = 'User set the goal: ';
  if (envelope.body.trim() === 'User cleared the goal.') return { kind: 'cleared' };
  if (!envelope.body.startsWith(PREFIX)) return { kind: 'other' };
  const after = envelope.body.slice(PREFIX.length);
  const parsed = readTomlString(after);
  if (parsed && (parsed.rest === '' || parsed.rest.startsWith('\n')) && parsed.value.trim()) {
    return { kind: 'set', objective: parsed.value.trim() };
  }
  // Not a string the core wrote (the omitted-objective sentence, or a shape this reader does not know): its first line
  // without the core's own prefix, so the user's request is never lost.
  const first = after.split('\n')[0].trim();
  return first ? { kind: 'set', objective: first } : { kind: 'other' };
}

/**
 * The objective of a goal the user set, from the core's `thread_goal_updated` record (event_msg payload
 * { threadId, goal: { objective, status, tokensUsed, timeUsedSeconds, createdAt, updatedAt } }): the objective
 * (trimmed) when the goal is active, else ''. Codex Desktop 0.163.0-alpha.11.2 (H25-D01, 2026-10-26) sets a goal
 * through thread/goal/set and writes NO user message for it: this record, just before the goal turn's
 * task_started, is the only rollout record of the user's "Sent as goal" request. codex-cli 0.162.1 writes it
 * after its user.goal message, with the same objective.
 */
function codexThreadGoalObjective(payload) {
  if (!payload || payload.type !== 'thread_goal_updated') return '';
  const goal = payload.goal;
  if (!goal || typeof goal !== 'object' || goal.status !== 'active' || typeof goal.objective !== 'string') return '';
  const objective = goal.objective.trim();
  return objective.length <= CODEX_GOAL_INPUT_MAX_CHARS ? objective : '';
}

/** A user message's text, joined as the rollout reader joins it (live_feed_provider_backfill textFromBlocks). */
function codexUserMessageText(payload) {
  const content = payload?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => (typeof block === 'string' ? block : !block || typeof block !== 'object' ? ''
    : typeof block.text === 'string' ? block.text : typeof block.content === 'string' ? block.content : ''))
    .filter(Boolean).join('\n');
}

/**
 * The user's own words for a picker preview: injected context items are dropped, real text kept. A
 * heartbeat wake previews as its automation's prompt (the row the app shows), never the envelope. A goal
 * previews as the user's objective; a goal turn's continuation input and the other goal records are not
 * the user's words (the reader falls back to the message before them).
 */
function extractCodexUserPreviewText(obj) {
  const payload = obj?.payload;
  if (!payload || payload.type !== 'message' || payload.role !== 'user') return '';
  const kinds = payload.internal_chat_message_metadata_passthrough?.content_item_kinds;
  const heartbeat = codexHeartbeatInstructions(codexUserMessageText(payload), kinds);
  if (heartbeat) return cleanCodexPromptText(heartbeat);
  if (isCodexGoalContinuationInput(codexUserMessageText(payload), kinds)) return '';
  const goal = codexUserGoalMessage(codexUserMessageText(payload), kinds);
  if (goal) return goal.kind === 'set' ? cleanCodexPromptText(goal.objective) : '';
  const content = payload.content;
  if (typeof content === 'string') {
    return isCodexInjectedUserContextText(content) ? '' : extractCodexUserText(obj);
  }
  if (!Array.isArray(content)) return '';
  const kept = content.filter((block) => !(block && typeof block === 'object'
    && [block.text, block.content].some((value) => typeof value === 'string' && isCodexInjectedUserContextText(value))));
  if (kept.length === content.length) return extractCodexUserText(obj);
  return extractCodexUserText({ ...obj, payload: { ...payload, content: kept } });
}

function latestCodexUserPreviewFromTailText(tailText, maxWords = 10) {
  if (!tailText) return '';
  const lines = tailText.split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let obj;
    try {
      obj = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    const text = extractCodexUserPreviewText(obj);
    if (text) return firstWords(text, maxWords);
  }
  return '';
}

// Codex records the surface in the rollout's `session_meta` (first line): `originator` +
// `source`. `originator` is authoritative: Codex Desktop itself records source:"vscode", so
// allowing that generic source to win mislabels Desktop as the editor plugin. Source is only a
// fallback for older/partial metadata with no recognized originator.
//
// Raw lab oracles:
//   Codex Desktop: { originator:"Codex Desktop", source:"vscode" }
//   Codex plugin:  { originator:"codex_vscode", source:"vscode" }
//   Codex CLI:     { originator:"codex_cli_rs", ... }
//   ChatGPT for Chrome side panel: { originator:"codex-chrome-extension-sidepanel" } — read from the
//     extension bundle's clientInfo.name, not yet seen in a live rollout (Megalist P12/P15,
//     docs/SignalSessionRunbook/chatgpt-chrome-extension.md).
function normalizeCodexSurface(originator, source) {
  const o = String(originator || '').trim().toLowerCase();
  const s = String(source || '').trim().toLowerCase();
  if (o === 'codex desktop' || o === 'codex_desktop' || o === 'codex-desktop') return 'desktop';
  if (o === 'codex_vscode') return 'plugin';
  // The "ChatGPT" Chrome extension's side panel in its default local mode: a `codex app-server`
  // over the same ~/.codex. Exact string only — no separator folding, no prefix match.
  if (o === 'codex-chrome-extension-sidepanel') return 'chrome';
  if (
    o === 'codex_cli_rs' ||
    o === 'codex-tui' ||
    o === 'codex_tui' ||
    o === 'codex_exec' ||
    o === 'orchestra-agent-watch-harness'
  ) {
    return 'cli';
  }
  // A non-empty future originator is stronger evidence than today's generic source enum. Leave it
  // unattributed until its exact surface is known instead of silently folding it into a plugin.
  if (o) return '';
  if (s === 'vscode') return 'plugin';
  if (s === 'cli' || s === 'exec') return 'cli';
  return '';
}

function extractCodexSessionMeta(tailText) {
  const out = {
    workspace_path: '',
    surface: '',
    // The raw session_meta originator, kept beside the normalized surface: a caller that must
    // recognize a product the surface enum deliberately leaves unattributed (ChatGPT Work's
    // `codex_work_desktop`) reads it here instead of re-parsing the record.
    originator: '',
    thread_id: '',
    session_meta_session_id: '',
    parent_thread_id: '',
    thread_source: '',
    is_subagent: false,
  };
  if (!tailText) return out;
  for (const line of tailText.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    if (obj?.type !== 'session_meta') continue;
    const payload = obj.payload && typeof obj.payload === 'object' ? obj.payload : {};
    const spawn =
      payload.source && typeof payload.source === 'object'
        ? payload.source.subagent?.thread_spawn
        : null;
    if (typeof payload.cwd === 'string') out.workspace_path = payload.cwd;
    out.surface = normalizeCodexSurface(payload.originator, payload.source);
    out.originator = typeof payload.originator === 'string' ? payload.originator.trim() : '';
    out.thread_id = typeof payload.id === 'string' ? payload.id.trim() : '';
    out.session_meta_session_id =
      typeof payload.session_id === 'string' ? payload.session_id.trim() : '';
    out.parent_thread_id =
      (typeof payload.parent_thread_id === 'string' && payload.parent_thread_id.trim()) ||
      (typeof spawn?.parent_thread_id === 'string' && spawn.parent_thread_id.trim()) ||
      '';
    out.thread_source = typeof payload.thread_source === 'string' ? payload.thread_source.trim() : '';
    out.is_subagent =
      out.thread_source.toLowerCase() === 'subagent' ||
      !!out.parent_thread_id ||
      !!spawn;
    break;
  }
  return out;
}

// session_meta is the FIRST line of a rollout, so the 512KB tail read misses it on long sessions.
// Read the head (session_meta carries base_instructions, so allow generous room) to recover the
// surface. Sync I/O, matching the tail reader; only a handful of picker rows are enriched per poll.
const CODEX_META_HEAD_BYTES = 256 * 1024;

function codexSessionMetaFromTranscriptHead(resolvedPath) {
  let fd;
  try {
    fd = fs.openSync(resolvedPath, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(CODEX_META_HEAD_BYTES, size);
    if (len <= 0) return extractCodexSessionMeta('');
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    const text = buf.toString('utf8');
    const meta = extractCodexSessionMeta(text);
    if (meta.surface === 'chrome') meta.chrome_async_native_header = isCodexChromeAsyncNativeHeader(meta, text);
    return meta;
  } catch {
    return extractCodexSessionMeta('');
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function codexSessionMetaHasIdentity(meta) {
  return !!(
    meta &&
    (meta.thread_id ||
      meta.session_meta_session_id ||
      meta.parent_thread_id ||
      meta.thread_source)
  );
}

function applyCodexSessionMetaToRun(run, meta) {
  if (!run || !meta) return run;
  if (meta.workspace_path) run.workspace_path = meta.workspace_path;
  if (meta.surface) run.surface = meta.surface;
  // ChatGPT Work (Megalist C18): the surface stays '' (the enum leaves Work unattributed on purpose),
  // so the picker learns "this is Work" from the originator itself and can name the product. Only a
  // Work originator is ever copied; the link handler re-reads the rollout rather than trusting this.
  if (!meta.surface && isChatGptWorkRollout(meta)) run.codex_originator = meta.originator;
  // Picker hint only; linking re-reads the native header before stamping a canonical Chrome root.
  if (meta.surface === 'chrome' && meta.chrome_async_native_header === true) run.codex_originator = meta.originator;
  run.thread_id = meta.thread_id || '';
  run.session_meta_session_id = meta.session_meta_session_id || '';
  run.parent_thread_id = meta.parent_thread_id || '';
  run.thread_source = meta.thread_source || '';
  run.is_subagent = meta.is_subagent === true;
  return run;
}

function codexEventTimeMs(obj) {
  return Date.parse(obj?.timestamp || obj?.payload?.timestamp || '') || 0;
}

function parseCodexFunctionArguments(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.arguments && typeof payload.arguments === 'object') return payload.arguments;
  if (typeof payload.arguments !== 'string' || !payload.arguments.trim()) return null;
  try {
    return JSON.parse(payload.arguments);
  } catch {
    return null;
  }
}

// The GUI codex surfaces (codex-desktop, codex-plugin) do not emit the classic `function_call`
// whose `arguments` JSON carries `sandbox_permissions`. They emit a `custom_tool_call` name=`exec`
// whose `input` is a JS SOURCE STRING calling `tools.exec_command({...})`, and the escalation
// parameter lives inside that source rather than in a parsed field:
//
//   const r = await tools.exec_command({cmd:"…", "sandbox_permissions":"require_escalated", …});
//
// Measured 2026-08-07 on BOTH GUI surfaces (2 of 2 gates on codex-plugin). Reading only
// `function_call.arguments` left every such gate unclassifiable, so an approved command could not
// resume the watch at the transcript edge and fell through to the far-later PostToolUse — the row
// reads "waiting for you" for the whole duration of a command the user already approved (~96s on
// the gauntlet's canonical long run).
//
// Matched as a STRING because the input is arbitrary JS, not JSON — there is nothing to parse. The
// pattern is anchored on the exact protocol key/value pair, so the system prompt's English prose
// about `sandbox_permissions` (which has no `"…":"…"` pairing) cannot trip it.
const CODEX_ESCALATED_INPUT_RE = /["']sandbox_permissions["']\s*:\s*["']require_escalated["']/;

// THE SAME PARAMETER WITH AN UNQUOTED KEY — a real app build this detector was BLIND to.
//
// The pattern above requires the KEY to be quoted, which is what the 2026-08-07 measurement saw.
// A newer build of the app (com.openai.codex 26.803.41515) emits the same call as idiomatic JS with
// a BARE key instead:
//
//   const r = await tools.exec_command({ cmd: "…", sandbox_permissions: "require_escalated", … });
//
// MEASURED 2026-08-28 (CodexRebank2 T7) over all 1,756 rollout files in ~/.codex/sessions:
//   258  function_call    quoted   (the CLI's JSON `arguments` — always quoted, unaffected)
//    31  custom_tool_call quoted   (the shape the original pattern was built on — still matches)
//    27  custom_tool_call BARE, inside a real `tools.exec_command(` call  <- MISSED, until now
//     3  custom_tool_call BARE, in ordinary text (agents editing THIS repo's own source: diff
//        lines like `+  sandbox_permissions: 'require_escalated',`), none of them inside a
//        `tools.exec_command(` call
//
// So 27 genuine permission gates across several recent sessions were unclassifiable, which is
// precisely the failure the docblock above describes paying for once already: the watch cannot
// resume at the transcript edge, and the row reads "waiting for you" for the whole duration of a
// command the user already approved. Found because the chatgpt-work capture IMPORTED this predicate
// instead of copying it (CodexRebank2 T7, ruling D-lane-8) — the parity rule earning its keep.
//
// WHY THE WIDENING IS GUARDED RATHER THAN A LOOSER PATTERN. An unquoted `foo: "bar"` is ordinary
// prose-and-code shaped, so on its own it would match the three source-edit cases above and invent
// a gate out of a turn that merely EDITED this file. The guard is the protocol shape the docblock
// already names: the input must actually be a call to `tools.exec_command(`. That discriminator
// separates all 27 real from all 3 false, measured, and it leaves the quoted path completely
// untouched — every input that matched before still matches, byte for byte.
const CODEX_ESCALATED_INPUT_BARE_KEY_RE = /(?<!["'])\bsandbox_permissions\s*:\s*["']require_escalated["']/;
const CODEX_EXEC_COMMAND_CALL_RE = /tools\s*\.\s*exec_command\s*\(/;

function isCodexEscalatedCustomToolCall(payload) {
  if (!payload || payload.type !== 'custom_tool_call') return false;
  const input = typeof payload.input === 'string' ? payload.input : '';
  if (CODEX_ESCALATED_INPUT_RE.test(input)) return true;
  return CODEX_EXEC_COMMAND_CALL_RE.test(input) && CODEX_ESCALATED_INPUT_BARE_KEY_RE.test(input);
}

function isCodexPermissionRequestFunctionCall(obj) {
  if (!obj || obj.type !== 'response_item') return false;
  const payload = obj.payload;
  if (isCodexEscalatedCustomToolCall(payload)) return true;
  if (!payload || payload.type !== 'function_call') return false;
  const args = parseCodexFunctionArguments(payload);
  return args?.sandbox_permissions === 'require_escalated';
}

// Codex sub-agent lifecycle in the PARENT rollout transcript:
//   spawn:  function_call name=spawn_agent → its function_call_output carries {"agent_id":"…"}
//   finish: a message whose text embeds <subagent_notification>{"agent_path":"<agent_id>",…}
// The notification is injected even when the parent turn already ended (task_complete), which is
// exactly what lets a watch held open for a still-running sub-agent clear at the real finish.
function isCodexSpawnAgentCall(obj) {
  return obj?.type === 'response_item'
    && obj?.payload?.type === 'function_call'
    && obj?.payload?.name === 'spawn_agent';
}

function codexSubagentNotificationId(obj) {
  const payload = obj?.payload;
  if (obj?.type !== 'response_item' || payload?.type !== 'message') return '';
  const content = Array.isArray(payload.content) ? payload.content : [];
  for (const part of content) {
    const text = typeof part?.text === 'string' ? part.text : '';
    if (!text.includes('<subagent_notification>')) continue;
    const m = text.match(/"agent_path"\s*:\s*"([^"]+)"/);
    if (m) return m[1];
  }
  return '';
}

function codexAgentIdFromSpawnOutput(payload) {
  const output = typeof payload?.output === 'string' ? payload.output : '';
  if (!output) return '';
  try {
    const parsed = JSON.parse(output);
    return typeof parsed?.agent_id === 'string' ? parsed.agent_id.trim() : '';
  } catch {
    const m = output.match(/"agent_id"\s*:\s*"([^"]+)"/);
    return m ? m[1] : '';
  }
}

/**
 * THE SUB-AGENT REGISTER AS ChatGPT.app 26.901.31953 WRITES IT (CodexFamilyCovered T4 R6).
 *
 * MEASURED, both banked composites, 2026-09-05: on this build the `spawn_agent`
 * `function_call_output` carries NO `agent_id` at all — its whole body is
 * `{"task_name":"/root/track_a_child"}`. `codexAgentIdFromSpawnOutput` therefore returns '' and
 * every downstream reader keyed on it (subagentIdsFromTranscript, chatgptWorkSubagentPairs, the
 * child-rollout tail) discovers nothing. That is an absence of the READER dressed as an absence of
 * the sub-agent.
 *
 * The identity is in the rollout, one record later, on a DIFFERENT channel:
 *
 *   {"type":"event_msg","payload":{"type":"item_completed","thread_id":…,"turn_id":…,
 *     "item":{"type":"SubAgentActivity","id":"call_<22 characters>","kind":"started",
 *             "agent_thread_id":"<child thread uuid>",
 *             "agent_path":"/root/track_a_child"}}}
 *
 * TWO IDS, AND BOTH ARE NEEDED, which is why this returns a record rather than a string:
 *   - `agent_thread_id` is the CHILD'S ROLLOUT identity. findCodexAgentRolloutPath matches
 *     `-<id>.jsonl`, and `rollout-<date>T<time>-<child thread uuid>.jsonl` is
 *     on disk — so this is the id that makes the child tail possible.
 *   - `agent_path` is what the FINISH signal names: codexSubagentNotificationId reads
 *     `"agent_path"` out of `<subagent_notification>`, so a register keyed only on the thread id
 *     could never pair with its own finish.
 *   - `id` is the SPAWN CALL_ID, which is what joins this record back to the `spawn_agent`
 *     function_call and therefore to the register INSTANT (the item's own completed_at_ms is when
 *     the activity row landed, not when the spawn was issued).
 *
 * ENVELOPE-TOLERANT ON PURPOSE. The `item_completed` payload is carried by an `event_msg` record on
 * this build; the record type is the envelope, not the fact, and a build that moved the same payload
 * onto `response_item` would still be describing the same register. The ITEM shape is what is
 * asserted. Only `kind: "started"` registers — it is the only kind observed across both banked
 * composites, and a kind nobody has seen must not be guessed into meaning "a child began".
 *
 * @param {object} obj a parsed rollout line
 * @returns {{callId:string, agentId:string, agentPath:string, threadId:string, turnId:string}|null}
 */
function codexSubAgentActivityStart(obj) {
  const payload = obj?.payload;
  if (!payload || payload.type !== 'item_completed') return null;
  const item = payload.item;
  if (!item || item.type !== 'SubAgentActivity') return null;
  if (String(item.kind || '').trim().toLowerCase() !== 'started') return null;
  const agentId = String(item.agent_thread_id || '').trim();
  const agentPath = String(item.agent_path || '').trim();
  // No thread id is no identity: a register without one resolves to no rollout, and inventing one
  // would point the tail at somebody else's session (the same rule codexAgentIdFromSpawnOutput
  // follows for a spawn whose output never landed).
  if (!agentId) return null;
  return {
    callId: String(item.id || '').trim(),
    agentId,
    agentPath,
    threadId: String(payload.thread_id || '').trim(),
    turnId: String(payload.turn_id || '').trim(),
  };
}

// ---------------------------------------------------------------------------
// Self-scheduled wakeup automations ("heartbeats").
//
// codex can schedule a heartbeat automation (rollout: function_call name=automation_update,
// namespace=codex_app; hooks: tool_name=codex_appautomation_update) to wake its own thread,
// then END the turn — the model's message literally says "not marking it complete before that
// check", but codex has no way to signal "yielding, not done", so a task_complete follows and
// Orchestra used to clear the watch (codex-desktop background-wakeup false-clear, −188s/−209s,
// 2/2). Unlike claude's background shells there IS tool-specific knowledge here: the automation
// carries its own fire time (DTSTART), so the hold is naturally bounded — no timeout guessing.
//   - HOLD: a done that lands while an ACTIVE near-future heartbeat is pending is held until the
//     heartbeat fires (fresh records after the stale task_complete void it) or DTSTART + grace
//     passes with no wake (app quit — bounded release).
//   - HORIZON: only near-future fires hold (fire − done ≤ 10min). A far-future automation is a
//     scheduled job, not "coming right back" — same semantics as claude's session_crons, which
//     never block done.
const CODEX_HEARTBEAT_HOLD_HORIZON_MS = 10 * 60_000;
const CODEX_HEARTBEAT_FIRE_GRACE_MS = 120_000;

// HOLD POLICY (Kaj, 2026-11-07; docs/MAINTENANCE.md "Hold policy"). Live serving of the Codex family
// (CLI, Desktop, the Cursor plugin, ChatGPT Work local and Chrome, ChatGPT Work cloud) uses
// CODEX_HOLD_POLICY:
//   P1 a sub-agent holds its parent Working until it ends (SubagentStop, the parent's
//      <subagent_notification> / SubAgentActivity end, or the child rollout's own terminal), with no
//      quiet, in-flight or wall-clock release; a child whose state cannot be read is Unknown, not Done;
//   P2 a Stop with confirmed-running background jobs holds CODEX_STOP_SETTLE_MS from the Stop, then
//      Done beside the census (`background_jobs`);
//   P3 a self-scheduled heartbeat does not hold past CODEX_STOP_SETTLE_MS from the yield: Done with the next fire on
//      the native-schedule indicator where the route serves it, Done with no "next" line where it has no schedule
//      source (codexWakeupHoldPolicy: Codex CLI and Codex Desktop on every route; the plugin and Chrome keep the
//      legacy hold until their own refresh).
// Recordings carry the policy they were captured under (`hold_policy`, stamped by the session
// builder); a recording without the stamp replays under CODEX_LEGACY_HOLD_POLICY (the 30 s / 120 s
// sub-agent windows, the near-fire heartbeat hold, no background hold), so the bank keeps grading
// against the behavior it recorded. Library defaults are legacy; the live server passes the policy.
const CODEX_HOLD_POLICY = 'hold-v2';
const CODEX_LEGACY_HOLD_POLICY = 'legacy';
const CODEX_STOP_SETTLE_MS = 15_000;
function isCodexHoldV2(policy) { return policy === CODEX_HOLD_POLICY; }
/** The hold policy a recording replays under: its own stamp, else legacy. */
function codexRecordingHoldPolicy(rec) {
  return rec && rec.hold_policy === CODEX_HOLD_POLICY ? CODEX_HOLD_POLICY : CODEX_LEGACY_HOLD_POLICY;
}
// P3 (docs/MAINTENANCE.md "Wake-ups"; Kaj, 2026-11-09: no route keeps an earlier wake hold). The rows that serve
// lifecycle.native_schedules for the thread's heartbeats (lib/live_feed_stats/native_schedules.js: the
// codex-heartbeat-automations reader binds a local ChatGPT Work or local Codex Desktop root watch only) are Done after the
// settle with the "next HH:MM" indicator. Codex CLI (local and SSH: the CLI has no automation tool, codex-cli 0.162.1
// through 0.167.1) and Codex Desktop over SSH (its remote core has no app tool) have no schedule source: they follow
// the no-schedule-source rule, the same settle and Done with no "next" line, then Working when a wake fires. The Cursor
// plugin and Chrome keep the legacy near-fire heartbeat hold until their own surfaces are refreshed under hold-v2.
const CODEX_SCHEDULE_INDICATOR_PLATFORMS = Object.freeze(['chatgpt-work', 'codex-desktop']);
const CODEX_WAKE_RULE_PLATFORMS = Object.freeze(['codex', 'codex-desktop']);
/** The heartbeat hold policy for one watch (`platformId` = lib/live_feed_stats.js platformIdForWatch(watch)). */
function codexWakeupHoldPolicy(policy, watch, platformId) {
  if (!isCodexHoldV2(policy)) return policy;
  // Codex CLI and Codex Desktop, on every route: indicator or not, the wake-up holds nothing past the settle.
  if (CODEX_WAKE_RULE_PLATFORMS.includes(platformId)) return policy;
  const local = !!watch && (!watch.source || watch.source === 'local') && !watch.host && !watch.remote_host;
  return local && CODEX_SCHEDULE_INDICATOR_PLATFORMS.includes(platformId) ? policy : CODEX_LEGACY_HOLD_POLICY;
}

function isCodexAutomationToolName(name) {
  const n = String(name || '').trim();
  // codex 0.162 Desktop exposes it as the codex_app MCP tool (hooks: mcp__codex_app__automation_update; local captures d15/d17,
  // where the unrecognized name left the hold unarmed and Done was served at the yield).
  return n === 'codex_appautomation_update' || n === 'automation_update' || n === 'mcp__codex_app__automation_update';
}

// The rollout's function_call arguments are a JSON STRING; hook bodies carry the same fields as
// an object (tool_input). Accept both.
function parseCodexAutomationArgs(value) {
  let args = value;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return null; }
  }
  if (!args || typeof args !== 'object') return null;
  return {
    mode: String(args.mode || '').toLowerCase(),
    kind: String(args.kind || '').toLowerCase(),
    status: String(args.status || '').toUpperCase(),
    id: String(args.id || '').trim(),
    name: String(args.name || '').trim(),
    rrule: String(args.rrule || ''),
  };
}

// Parse the automation's schedule. Both DTSTART forms occur in real rollouts:
//   "DTSTART:20260706T001251Z\nRRULE:FREQ=MINUTELY;COUNT=1"                       (UTC)
//   "DTSTART;TZID=America/Los_Angeles:20260706T094250\nRRULE:FREQ=DAILY;COUNT=1"  (local)
// The TZID form is parsed as THIS machine's local time (the codex app runs here; a remote in a
// different zone yields an imprecise fireAt, which the frequency-aware hold rule tolerates).
// period_ms is the RRULE FREQ's recurrence period — it decides what a MISSED first occurrence
// means (see codexHeartbeatHoldsDone).
const CODEX_RRULE_FREQ_PERIOD_MS = {
  SECONDLY: 1_000,
  MINUTELY: 60_000,
  HOURLY: 3_600_000,
  DAILY: 86_400_000,
  WEEKLY: 604_800_000,
  MONTHLY: 2_592_000_000,
  YEARLY: 31_536_000_000,
};

// Without a DTSTART (codex 0.162 creates e.g. "RRULE:FREQ=DAILY;BYHOUR=13;BYMINUTE=4;BYSECOND=0;COUNT=1"), the first
// occurrence is counted from the automation's creation (`createdMs`): the next machine-local BYHOUR/BYMINUTE/BYSECOND at
// or after it, or creation + INTERVAL periods. Without a creation clock it stays unknown (0), as before.
function codexHeartbeatScheduleFromRrule(rrule, createdMs = 0) {
  const text = String(rrule || '');
  const m = text.match(/DTSTART(?:;[^:\n]*)?:(\d{8}T\d{6})(Z?)/);
  let fireAtMs = 0;
  if (m) {
    const s = m[1];
    const iso = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}${m[2] ? 'Z' : ''}`;
    fireAtMs = Date.parse(iso) || 0; // Z → UTC; no zone → machine-local time
  }
  const f = text.match(/FREQ=([A-Z]+)/);
  const periodMs = f ? CODEX_RRULE_FREQ_PERIOD_MS[f[1]] || 0 : 0;
  if (!fireAtMs && Number.isFinite(createdMs) && createdMs > 0 && periodMs && !m) {
    // Only the measured single daily time or fixed sub-day interval can be inferred without DTSTART.
    // Other recurrence clauses need a native first-fire witness; never turn e.g. weekly BYDAY into today.
    const match = /^RRULE:([A-Z]+=[A-Z0-9]+(?:;[A-Z]+=[A-Z0-9]+)*)$/.exec(text);
    const parts = new Map();
    let valid = !!match;
    for (const field of match ? match[1].split(';') : []) {
      const [key, value] = field.split('=');
      if (parts.has(key) || !['FREQ', 'INTERVAL', 'COUNT', 'BYHOUR', 'BYMINUTE', 'BYSECOND'].includes(key)) valid = false;
      parts.set(key, value);
    }
    const number = key => parts.has(key) && /^\d+$/.test(parts.get(key)) ? Number(parts.get(key)) : null;
    const interval = parts.has('INTERVAL') ? number('INTERVAL') : 1;
    const count = parts.has('COUNT') ? number('COUNT') : 1;
    valid = valid && Number.isSafeInteger(interval) && interval > 0 && Number.isSafeInteger(count) && count > 0;
    const hour = number('BYHOUR'), minute = number('BYMINUTE'), second = number('BYSECOND');
    const hasTime = ['BYHOUR', 'BYMINUTE', 'BYSECOND'].some(key => parts.has(key));
    if (valid && hasTime && parts.get('FREQ') === 'DAILY' && interval === 1
      && hour !== null && hour <= 23 && (!parts.has('BYMINUTE') || minute !== null && minute <= 59)
      && (!parts.has('BYSECOND') || second !== null && second <= 59)) {
      {
        const at = new Date(createdMs);
        at.setHours(hour, minute ?? 0, second ?? 0, 0);
        if (at.getTime() < createdMs) at.setDate(at.getDate() + 1);
        fireAtMs = at.getTime();
      }
    } else if (valid && !hasTime && ['SECONDLY', 'MINUTELY', 'HOURLY'].includes(parts.get('FREQ'))) {
      const next = createdMs + interval * periodMs;
      if (Number.isSafeInteger(next)) fireAtMs = next;
    }
  }
  return { fire_at_ms: fireAtMs, period_ms: periodMs };
}

// Back-compat helper (tests + callers that only need the instant).
function codexHeartbeatFireAtMs(rrule) {
  return codexHeartbeatScheduleFromRrule(rrule).fire_at_ms;
}

// Shared hold rule (transcript + hook store) — HYBRID semantics (2026-07-06):
//   - NEAR-FUTURE fire → HOLD, window anchored at the YIELD: codex defers heartbeat delivery
//     until the turn ends (a DTSTART that passed mid-turn fires only after the Stop; observed
//     wake lags: yield+38–56s), so the wait is measured from the yield Stop/task_complete, NOT
//     from the automation's creation. The first shipped version anchored at creation and missed
//     a live run whose model scheduled the heartbeat 146s before yielding (created+grace had
//     already lapsed at the Stop). Window: max(fireAt, yield) + grace.
//   - FAR-FUTURE fire (fireAt − yield > horizon) → NO hold: a wake scheduled that far out is a
//     scheduled job, not "coming right back" — claude session_crons semantics. The watch clears
//     at the yield and the wake's UserPromptSubmit re-arms done→working (applyCodexHookResume),
//     which also serves as the safety net for any hold miss.
//
// Clock note: DTSTART is an absolute stamp on the RECORDING clock, while yield/now are on the
// CALLER's clock (live: wall; replay: virtual — the replay rebases event times but cannot
// rewrite the DTSTART embedded in the tool arguments, so fireAt can sit far behind the anchor
// there). max(fireAt, anchor) makes fireAt an EXTENSION only when it is coherently ahead on the
// caller clock; under skew it degrades to yield+grace, which covers every observed wake lag.
//
// MISSED FIRST OCCURRENCE (fireAt already behind the anchor), LEGACY policy only, is frequency-aware:
// codex delivers a missed short-period heartbeat (MINUTELY) as soon as the turn ends (observed
// yield+38–56s) — that is the genuine "coming right back" yield, hold anchor+grace. A missed
// LONG-period occurrence (DAILY etc. — the 16-41 live run scheduled a DAILY backup check and
// finished in-turn) was read as firing at the NEXT period (tomorrow), a scheduled job: never held.
// Replay skew lands in the same branch and therefore grades exactly like live.
// hold-v2 has no such exemption: Codex Desktop runs a one-shot occurrence that passed mid-turn at
// the turn's end whatever its period (0.169, om-bwk-desk-03: a COUNT=1 DAILY fire 2.25 s before
// the Stop ran 9.6 s after it), and the hold-v2 settle is bounded at CODEX_STOP_SETTLE_MS, so a
// missed fire settles like a near one and a leftover schedule delays a real Done by 15 s at most.
function codexHeartbeatHoldsDone(hb, yieldMs, nowMs, policy = CODEX_LEGACY_HOLD_POLICY) {
  if (!hb) return false;
  const anchor = yieldMs || hb.hold_started_ms || hb.holdStartedMs || hb.created_ms || hb.createdMs || 0;
  if (!anchor) return false;
  const fireAt = hb.fire_at_ms || hb.fireAtMs || 0;
  const periodMs = hb.period_ms || hb.periodMs || 0;
  if (fireAt && fireAt - anchor > CODEX_HEARTBEAT_HOLD_HORIZON_MS) return false;
  if (!isCodexHoldV2(policy) && fireAt && fireAt < anchor && periodMs > CODEX_HEARTBEAT_HOLD_HORIZON_MS) return false;
  // hold-v2 (P3): no wake-up hold. A yield with a pending wake-up settles like a Stop,
  // CODEX_STOP_SETTLE_MS from the yield itself (never from the creation), then Done with the next
  // fire on the board (lifecycle.native_schedules, codex-heartbeat-automations); the wake re-arms
  // Working (applyCodexHookResume / the completed-watch re-arm). A fire that already passed (any
  // period: Desktop runs it at the turn's end) settles the same way. Far-future schedules stay
  // unheld, as before.
  if (isCodexHoldV2(policy)) {
    const yieldAt = yieldMs || hb.hold_started_ms || hb.holdStartedMs || 0;
    return !!yieldAt && nowMs < yieldAt + CODEX_STOP_SETTLE_MS;
  }
  return nowMs < Math.max(fireAt, anchor) + CODEX_HEARTBEAT_FIRE_GRACE_MS;
}

/** A parent-rollout SubAgentActivity item of one of `kinds`: { ids:[agent_thread_id, agent_path], ms } or null. */
function codexSubAgentActivity(obj, kinds) {
  const payload = obj?.payload;
  if (obj?.type !== 'event_msg' || payload?.type !== 'item_completed') return null;
  const item = payload.item;
  if (!item || item.type !== 'SubAgentActivity' || !kinds.includes(item.kind)) return null;
  const ids = [item.agent_thread_id, item.agent_path].filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim());
  if (!ids.length) return null;
  const ms = Number.isFinite(payload.completed_at_ms) ? payload.completed_at_ms : (Date.parse(obj.timestamp || '') || 0);
  return { ids, ms };
}

/** A parent-rollout child turn end (Codex >= 0.162): { ids:[agent_thread_id, agent_path], ms } or null. */
function codexSubAgentActivityEnd(obj) {
  return codexSubAgentActivity(obj, ['completed', 'interrupted']);
}

/**
 * A parent re-engaging a child (`followup_task` / `send_message` → kind `interacted`; `started`):
 * { ids, ms } or null. Across 812 local rollouts a finished child given more work this way reported a
 * later completed/interrupted in 2,829 of 2,863 cases, so an earlier end no longer closes it.
 */
function codexSubAgentActivityReopen(obj) {
  return codexSubAgentActivity(obj, ['interacted', 'started']);
}

/**
 * Sub-agent lifecycle state parsed from a parent Codex rollout transcript.
 *
 * `in_flight`: the child thread ids this rollout shows started and not handed back (hold-v2 "in flight from its start
 * until it hands its result back"). A start is a spawn output naming its agent_id, or a SubAgentActivity kind 'started'
 * (agent_thread_id; on 0.167 the spawn output names only the task, live-rob-cli-01); a hand-back is that child's
 * completed / interrupted activity or a <subagent_notification> naming its thread id or agent path. The parent writes
 * the start before the worker's own SubagentStart hook lands (5 s later in live-rob-cli-01). Only children started or
 * re-engaged (SubAgentActivity 'interacted' / 'started' after a hand-back) in the parent's CURRENT turn (its latest
 * task_started) are in it: an earlier turn's child with no end written (a Codex Desktop 0.166 child re-engaged after
 * its hand-back, never ended, its rollout gone) must not hold every later turn of the thread; a child still running
 * from an earlier turn is held by its own hooks.
 * @returns {{spawned: Set<string>, pending: Set<string>, notified: Set<string>, last_notification_ms: number,
 *   in_flight: Set<string>}}
 */
function codexTranscriptSubagentState(raw) {
  const spawnCallIds = new Set();
  const spawned = new Set();
  const pending = new Set();
  const notified = new Set();
  // Child thread id -> the parent turn of its latest start or re-engage.
  const inFlight = new Map();
  const threadOfPath = new Map();
  const handBack = (id) => {
    inFlight.delete(id);
    if (threadOfPath.has(id)) inFlight.delete(threadOfPath.get(id));
  };
  // The parent's current turn: its latest task_started (else, in a window without one, the latest record naming a turn).
  let currentTurn = '';
  let lastNamedTurn = '';
  let lastNotificationMs = 0;
  for (const line of String(raw || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    const payload = obj?.payload;
    const namedTurn = typeof payload?.turn_id === 'string' ? payload.turn_id.trim() : '';
    if (namedTurn) {
      lastNamedTurn = namedTurn;
      if (obj?.type === 'event_msg' && payload.type === 'task_started') currentTurn = namedTurn;
    }
    if (isCodexSpawnAgentCall(obj)) {
      const callId = typeof payload.call_id === 'string' ? payload.call_id.trim() : '';
      if (callId) spawnCallIds.add(callId);
      continue;
    }
    if (obj?.type === 'response_item' && payload?.type === 'function_call_output') {
      const callId = typeof payload.call_id === 'string' ? payload.call_id.trim() : '';
      if (callId && spawnCallIds.has(callId)) {
        spawnCallIds.delete(callId);
        const agentId = codexAgentIdFromSpawnOutput(payload);
        if (agentId) {
          spawned.add(agentId);
          pending.add(agentId);
          inFlight.set(agentId, namedTurn || currentTurn);
        }
      }
      continue;
    }
    const notifiedId = codexSubagentNotificationId(obj);
    if (notifiedId) {
      pending.delete(notifiedId);
      notified.add(notifiedId);
      handBack(notifiedId);
      const ts = codexEventTimeMs(obj);
      if (ts > lastNotificationMs) lastNotificationMs = ts;
      continue;
    }
    // Codex 0.162 (ChatGPT.app 26.1007) writes no <subagent_notification> into the parent rollout;
    // the child's turn end is an item_completed SubAgentActivity kind completed/interrupted naming
    // the child's thread id and agent path (R1 Q5, 2026-10-10). Either id closes the child.
    const ended = codexSubAgentActivityEnd(obj);
    if (ended) {
      for (const id of ended.ids) { pending.delete(id); notified.add(id); handBack(id); }
      if (ended.ms > lastNotificationMs) lastNotificationMs = ended.ms;
      continue;
    }
    const started = codexSubAgentActivityStart(obj);
    if (started) {
      inFlight.set(started.agentId, started.turnId || currentTurn);
      if (started.agentPath) threadOfPath.set(started.agentPath, started.agentId);
    }
    // The latest activity per child wins: a finished child the parent hands more work is open
    // again (both of its ids) until it reports another end.
    const reopened = codexSubAgentActivityReopen(obj);
    if (reopened && reopened.ids.some((id) => notified.has(id))) {
      for (const id of reopened.ids) { notified.delete(id); pending.add(id); }
    }
    // Handed more work (also while still in flight from an earlier turn), the child is in flight in this turn until
    // its next end.
    const reengaged = reopened ? String(obj.payload.item.agent_thread_id || '').trim() : '';
    if (reengaged) inFlight.set(reengaged, namedTurn || currentTurn);
  }
  const turnNow = currentTurn || lastNamedTurn;
  const inFlightNow = new Set([...inFlight].filter(([, turn]) => !turnNow || turn === turnNow).map(([id]) => id));
  return { spawned, pending, notified, last_notification_ms: lastNotificationMs, in_flight: inFlightNow };
}

// Async local-file variant (watch poller): notified sub-agent ids from the watch's rollout file.
async function codexSubagentStateSince(transcriptPath, homeDir = os.homedir()) {
  const resolved = assertAllowedCodexTranscriptPath(transcriptPath, homeDir);
  let raw = '';
  try {
    raw = await fsp.readFile(resolved, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return codexTranscriptSubagentState('');
    throw err;
  }
  return codexTranscriptSubagentState(raw);
}

// ---- Spawned-worker rollout liveness -------------------------------------------------------
// A spawn_agent worker writes its OWN rollout (rollout-<ts>-<agent_id>.jsonl) but — on the desktop
// surface — fires NO hooks, even for its tool calls. While it runs, the parent transcript is silent
// too (the <subagent_notification> lands only at the end). That rollout is therefore the ONLY live
// channel for "is the worker still going": task_complete/turn_aborted = finished; a recent record =
// working; a function_call without its output = command in flight (observed 27s+ execs). The watch
// poller uses these facts to hold a parent-Stop done-clear without a blind fixed backstop.

// THE FORK IS NOT THE WORKER'S (census of 391 local worker rollouts, core 0.166 to 0.167, 2026-11-11). A spawned
// worker's rollout opens with its own session_meta and then the fork: the spawning thread's header (a second
// session_meta naming another thread) and its history, restated at the spawn instant. On 0.167 (codex-cli 0.167.1,
// Codex Desktop 26.1106) the fork ends with the spawning ROOT turn restated and closed, task_started of that turn
// (turn_id === root_turn_id) then turn_aborted reason 'interrupted' of it with no completed_at, about 15 ms before the
// worker's own first turn starts; some 0.166 forks close the copy with an abort that names no root_turn_id, or restate
// an earlier parent turn's task_complete. Every own turn of a worker is nested in the root turn that spawned or messaged
// it (turn_id !== root_turn_id: 391 of 391, none root-shaped after the first own start), and a stop of the worker aborts
// that nested turn. So a lifecycle record of the fork (after the restated header, before the worker's own first nested
// start), or one that states a root turn, neither ends nor reopens the worker. A read that stops at the spawn interrupt
// (inside the restart's 15 ms, or a cached or tail copy) reads the worker as just started, never as stopped.
const codexRestatesRootTurn = (payload) =>
  typeof payload.root_turn_id === 'string' && !!payload.root_turn_id && payload.turn_id === payload.root_turn_id;

/** Pure facts from a worker rollout's parsed records: [{t_ms?, record}] or raw record rows. */
function codexAgentRolloutFactsFromRecords(rows) {
  let lastRecordMs = 0;
  let terminalMs = 0;
  // How the worker's latest turn ended: 'complete' (task_complete: it handed its result back) or 'aborted'
  // (turn_aborted: the core's record of a stopped or killed turn, e.g. reason 'interrupted'); '' while none.
  let terminalKind = '';
  const openCalls = new Set();
  // The worker's own header id (its first session_meta), and whether the records read are the restated fork.
  let ownId = null;
  let ownStarted = false;
  let inFork = false;
  for (const rowEntry of rows || []) {
    const record = rowEntry && typeof rowEntry === 'object' && rowEntry.record ? rowEntry.record : rowEntry;
    if (!record || typeof record !== 'object') continue;
    const ts = Number(rowEntry?.t_ms) || codexEventTimeMs(record) || 0;
    if (ts > lastRecordMs) lastRecordMs = ts;
    const payload = record.payload || {};
    const payloadType = payload.type;
    if (record.type === 'session_meta') {
      const id = typeof payload.id === 'string' ? payload.id : '';
      if (ownId === null) ownId = id;
      else if (id && id !== ownId && !ownStarted) inFork = true;
      continue;
    }
    const lifecycle = record.type === 'event_msg'
      && (payloadType === 'task_started' || payloadType === 'task_complete' || payloadType === 'turn_aborted');
    if (lifecycle && payloadType === 'task_started' && !codexRestatesRootTurn(payload)) {
      ownStarted = true;
      inFork = false;
    }
    if (lifecycle && (inFork || codexRestatesRootTurn(payload))) {
      // A restated parent turn: its end closes the copied calls with it, never the worker.
      if (payloadType !== 'task_started') openCalls.clear();
      continue;
    }
    if (record.type === 'event_msg' && (payloadType === 'task_complete' || payloadType === 'turn_aborted')) {
      if (ts > 0 && ts >= terminalMs) {
        terminalMs = ts;
        terminalKind = payloadType === 'turn_aborted' ? 'aborted' : 'complete';
      }
      openCalls.clear();
      continue;
    }
    // A worker given more work (followup_task / send_message) starts a new turn in its own rollout:
    // the earlier end no longer closes it.
    if (record.type === 'event_msg' && payloadType === 'task_started') {
      if (terminalMs && ts >= terminalMs) { terminalMs = 0; terminalKind = ''; }
      continue;
    }
    if (record.type !== 'response_item') continue;
    const callId = typeof payload.call_id === 'string' ? payload.call_id.trim() : '';
    if (!callId) continue;
    if (payloadType === 'function_call' || payloadType === 'custom_tool_call') openCalls.add(callId);
    else if (payloadType === 'function_call_output' || payloadType === 'custom_tool_call_output') openCalls.delete(callId);
  }
  return {
    found: lastRecordMs > 0,
    terminal_ms: terminalMs,
    last_record_ms: lastRecordMs,
    open_call: openCalls.size > 0,
    ...(terminalMs ? { terminal_kind: terminalKind } : {}),
  };
}

/** Find a worker's rollout file by its agent id (rollout filenames end in the id). */
function findCodexAgentRolloutPath(agentId, homeDir = os.homedir()) {
  const id = String(agentId || '').trim();
  if (!id) return '';
  const root = getCodexSessionsRoot(homeDir);
  if (!fs.existsSync(root)) return '';
  const suffix = `-${id}.jsonl`;
  for (const file of walkJsonlFiles(root)) {
    if (file.endsWith(suffix)) return file;
  }
  return '';
}

/** Live facts for a spawned worker: read its rollout (when discoverable) and parse. */
async function codexAgentRolloutFacts(agentId, homeDir = os.homedir()) {
  const rolloutPath = findCodexAgentRolloutPath(agentId, homeDir);
  if (!rolloutPath) return { found: false, terminal_ms: 0, last_record_ms: 0, open_call: false };
  let raw = '';
  try {
    raw = await fsp.readFile(rolloutPath, 'utf8');
  } catch {
    return { found: false, terminal_ms: 0, last_record_ms: 0, open_call: false };
  }
  const rows = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try { rows.push(JSON.parse(t)); } catch { /* partial trailing line */ }
  }
  return { ...codexAgentRolloutFactsFromRecords(rows), path: rolloutPath };
}

// ---- Remote (ssh) worker-rollout reader ----------------------------------------------------
// codex over ssh (CLI and the codex-desktop watch-only surface): a hook-silent spawn_agent
// worker's rollout lives in the REMOTE ~/.codex/sessions, so the local reader above can never
// find it — which used to leave ssh watches with only the 30s quiet backstop (early/late clears).
// This reader locates the worker rollout on the remote host by its `…-<agent_id>.jsonl` filename
// suffix, keeps only a file whose session_meta names this parent (membership note below), and
// bounded-reads its tail in the SAME ssh exec, then parses via the same pure
// codexAgentRolloutFactsFromRecords the local reader and replay use. The records that decide the
// hold (terminal task_complete/turn_aborted, recent activity, in-flight calls) live at the end of
// the file, and the JSONL parser skips a partial first line, so a tail read is safe; the only
// tail-vs-full divergence is an open call whose function_call record scrolled out of the window,
// which degrades to the same recency-based quiet hold the hooks-only view uses.
const CODEX_AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// ---- Parent membership for a worker rollout found by agent id ------------------------------
// The filename suffix only says "a rollout for this agent id exists on that machine"; it does not
// say WHICH parent spawned it. A worker's own first line (session_meta) does: every spawned worker
// names its parent in `payload.source.subagent.thread_spawn.parent_thread_id` (all versions in a
// read-only census of 1,024 local worker rollouts, 0.136 → 0.159), newer ones repeat it as
// `payload.parent_thread_id`, and a deeper descendant (depth 2) carries the ROOT thread as its
// `session_id`. The parent's own thread id is its rollout filename id (rolloutThreadId) — which is
// what parent_thread_id names — and the watch's session id is accepted beside it.
//
// So the remote lookup proves membership instead of trusting the first filename match: a worker is
// joined only when its session_meta names this watch's thread as parent (or as root session). A
// rollout with the same agent id under a different parent is not joined, and a lookup that could
// not read the meta (empty/new file, failed read) is "not found" — never positive evidence.
const WORKER_META_MARK = 'ORCH_WORKER_META';
const WORKER_PATH_MARK = 'ORCH_WORKER_PATH';
const WORKER_TAIL_MARK = 'ORCH_WORKER_TAIL';
const WORKER_LOOKUP_MAX_CANDIDATES = 8;

/** Lowercased parent thread ids a worker of this watch may name (rollout filename id + session id). */
function codexWatchParentThreadIds(watch) {
  const ids = new Set();
  const fromPath = rolloutThreadId(watch && watch.transcript_path);
  if (fromPath) ids.add(fromPath);
  for (const value of [watch && watch.session_id, watch && watch.thread_id]) {
    const key = extractCodexSessionKey(typeof value === 'string' ? value : '').toLowerCase();
    if (key && CODEX_AGENT_ID_RE.test(key)) ids.add(key);
  }
  return [...ids];
}

/** `"key":"value"` pairs from a session_meta line (the remote side greps exactly these). */
function parseCodexWorkerMetaPairs(text) {
  const meta = { parent_thread_ids: [], session_ids: [], ids: [] };
  for (const m of String(text || '').matchAll(/"(parent_thread_id|session_id|id)":"([^"]*)"/g)) {
    const value = m[2].trim().toLowerCase();
    if (!value) continue;
    if (m[1] === 'parent_thread_id') meta.parent_thread_ids.push(value);
    else if (m[1] === 'session_id') meta.session_ids.push(value);
    else meta.ids.push(value);
  }
  return meta;
}

/**
 * True only when the worker's session_meta names one of `parentIds` as its spawning parent, or (a
 * deeper descendant) as its root session — and that root is not the rollout's own id.
 */
function codexWorkerMetaProvesParent(meta, parentIds) {
  const parents = new Set((parentIds || []).map((p) => String(p || '').trim().toLowerCase()).filter(Boolean));
  if (!parents.size || !meta) return false;
  if ((meta.parent_thread_ids || []).some((p) => parents.has(p))) return true;
  const own = new Set(meta.ids || []);
  return (meta.session_ids || []).some((s) => parents.has(s) && !own.has(s));
}

/**
 * ONE ssh exec: find up to 8 `…-<agentId>.jsonl` rollouts, print each one's session_meta id pairs,
 * and stop at the first whose meta names a parent id — printing its path and (unless pathOnly) its
 * bounded tail. Ids are validated against CODEX_AGENT_ID_RE by the caller, so they are safe inside
 * the single-quoted case patterns.
 */
function remoteCodexWorkerLookupCommand(agentId, parentIds, { tailBytes = DEFAULT_TAIL_BYTES, pathOnly = false } = {}) {
  const patterns = [];
  for (const p of parentIds) patterns.push(`*'"parent_thread_id":"${p}"'*`, `*'"session_id":"${p}"'*`);
  const onMatch = pathOnly
    ? `printf '${WORKER_PATH_MARK} %s\\n' "$f"; exit 0`
    : `printf '${WORKER_PATH_MARK} %s\\n${WORKER_TAIL_MARK}\\n' "$f"; tail -c ${String(tailBytes)} "$f" 2>/dev/null; exit 0`;
  return (
    `find ${REMOTE_CODEX_ROOT} -type f -name '*-${agentId}.jsonl' 2>/dev/null | head -n ${WORKER_LOOKUP_MAX_CANDIDATES} | ` +
    `while IFS= read -r f; do ` +
    `m=$(head -n 1 "$f" 2>/dev/null | grep -o -E '"(parent_thread_id|session_id|id)":"[^"]*"' | head -n 16 | tr '\\n' ' '); ` +
    `printf '${WORKER_META_MARK} %s\\n' "$m"; ` +
    `case "$m" in ${patterns.join('|')}) ${onMatch};; esac; ` +
    `done`
  );
}

/**
 * Parse remoteCodexWorkerLookupCommand output. Returns { path, tail, candidates } when a candidate
 * was proved (re-checked HERE with codexWorkerMetaProvesParent, not only by the remote pattern),
 * else { path: '', tail: '', candidates, reason }.
 */
function parseRemoteCodexWorkerLookup(raw, parentIds) {
  const text = String(raw || '');
  const tailAt = text.indexOf(`\n${WORKER_TAIL_MARK}\n`);
  const head = tailAt >= 0 ? text.slice(0, tailAt) : text;
  const tail = tailAt >= 0 ? text.slice(tailAt + WORKER_TAIL_MARK.length + 2) : '';
  let candidates = 0;
  let lastMeta = null;
  let provedPath = '';
  for (const line of head.split('\n')) {
    if (line.startsWith(`${WORKER_META_MARK} `) || line === WORKER_META_MARK) {
      candidates += 1;
      lastMeta = parseCodexWorkerMetaPairs(line.slice(WORKER_META_MARK.length));
    } else if (line.startsWith(`${WORKER_PATH_MARK} `)) {
      if (lastMeta && codexWorkerMetaProvesParent(lastMeta, parentIds)) provedPath = line.slice(WORKER_PATH_MARK.length + 1).trim();
      break;
    }
  }
  if (!provedPath) return { path: '', tail: '', candidates, reason: candidates ? 'foreign_parent' : 'not_found' };
  return { path: provedPath, tail, candidates };
}

/**
 * Locate a worker rollout on the remote host by agent id, PROVING it belongs to this parent (see
 * the membership note above). Resolves { path, reason }; throws only when ssh itself fails, so a
 * caller can keep "failed read" apart from "no proven rollout".
 */
async function remoteCodexWorkerRolloutPath(remote, agentId, options = {}) {
  const cfg = assertValidRemoteSource(remote);
  const id = String(agentId || '').trim();
  const parentIds = (options.parentIds || []).map((p) => String(p || '').trim().toLowerCase())
    .filter((p) => p && CODEX_AGENT_ID_RE.test(p));
  if (!id || !CODEX_AGENT_ID_RE.test(id)) return { path: '', reason: 'invalid_agent_id' };
  if (!parentIds.length) return { path: '', reason: 'no_parent_ids' };
  const runSsh = options.runSsh || createSshRunner();
  const raw = await runSsh(cfg.host, remoteCodexWorkerLookupCommand(id, parentIds, { pathOnly: true }), options.timeoutMs);
  const parsed = parseRemoteCodexWorkerLookup(raw, parentIds);
  if (!parsed.path) return { path: '', reason: parsed.reason };
  try {
    return { path: assertAllowedRemoteCodexTranscriptPath(parsed.path), reason: '' };
  } catch {
    return { path: '', reason: 'path_outside_sessions' };
  }
}

// `options.gateProgress` (the paused-watch readers only; picker rows never carry it): also report how
// the CURRENT native turn moved past its human gates, so a paused hookless watch whose answered turn
// ended between two polls can finish instead of waiting for a generating sample it will never see.
//   settled_gate_call_ids — gate call_ids this turn settled: the gate's own *_output landed, or the
//                           turn aborted while that gate was still pending. Identity, not clock: the
//                           pause saw these ids pending, so their settlement is after the pause.
//   terminal_signal_at / terminal_turn_id — this turn's task_complete / turn_aborted, if any.
// All reset at the next turn start (user text / user_message / task_started).
// A hooked blocking question may be cancelled without PostToolUse or Stop. Keep
// this stricter join separate from the legacy generation/quiet classifier: idle,
// absent requests and an arbitrary terminal never settle a hook-owned question.
// A missing first header (e.g. outside the bounded tail) supplies no such join.
function codexAbortedQuestionFromText(raw) {
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  let root = '', headerCount = 0, turn = '', started = 0, context = false;
  let gate = null, questionCount = 0, result = null, valid = true, rootValid = true;
  for (const line of String(raw || '').split('\n')) {
    let record; try { record = JSON.parse(line); } catch { continue; }
    const payload = record?.payload;
    if (!payload || typeof payload !== 'object') continue;
    const at = codexEventTimeMs(record);
    if (record.type === 'session_meta') {
      if (++headerCount !== 1 || !uuid.test(payload.id || '')) return null;
      root = payload.id;
      if (payload.parent_thread_id || payload.parentThreadId || payload.is_subagent === true
        || payload.thread_source === 'subagent' || payload.threadSource === 'subagent'
        || payload.isSubagent === true || payload.source?.subagent || payload.source?.subAgent
        || ['session_id','sessionId','thread_id','threadId','conversation_id','conversationId']
          .some(k => payload[k] != null && payload[k] !== root)) return null;
    }
    if (record.type === 'event_msg' && payload.type === 'task_started') {
      turn = typeof payload.turn_id === 'string' ? payload.turn_id : '';
      started = at; context = false; gate = null; questionCount = 0; result = null;
      valid = uuid.test(turn) && Number.isFinite(at) && at > 0;
    }
    // Root/session identity belongs to the source header even before the first
    // turn. Its contradictions must survive later per-turn state resets.
    // Native turn identity also appears in record/payload metadata layers.
    // Check every supplied known alias, not only the preferred payload key:
    // an own turn_id cannot excuse a foreign root_turn_id or request metadata.
    // Absent aliases remain supported; unrelated keys are not a new schema.
    const layers = [record, payload];
    for (let i = 0; i < layers.length; i++) {
      const value = layers[i];
      for (const key of ['metadata', 'internal_chat_message_metadata_passthrough']) {
        if (!Object.hasOwn(value, key)) continue;
        const layer = value[key];
        if (!layer || typeof layer !== 'object' || Array.isArray(layer) || layers.length >= 16) rootValid = false;
        else layers.push(layer);
      }
      for (const key of ['turn_id','turnId','root_turn_id','rootTurnId'])
        if (turn && Object.hasOwn(value, key) && value[key] !== turn) valid = false;
      for (const key of ['session_id','sessionId','thread_id','threadId','conversation_id','conversationId'])
        if (Object.hasOwn(value, key) && value[key] !== root) rootValid = false;
    }
    if (!turn) continue;
    if (record.type === 'turn_context') {
      if (payload.turn_id !== turn || at < started) valid = false;
      context = true;
    }
    if (record.type === 'response_item' && payload.type === 'function_call'
      && payload.name === 'request_user_input') {
      questionCount++;
      if (!context || at < started || !/^call_[A-Za-z0-9_-]{1,200}$/.test(payload.call_id || '')) valid = false;
      gate = { call_id: payload.call_id, opened_at_ms: at };
      result = null;
    }
    if (record.type === 'response_item' && ['function_call_output','custom_tool_call_output'].includes(payload.type)
      && gate && payload.call_id === gate.call_id) {
      // Native cancellation also emits this call's output immediately before
      // turn_aborted. The output text is not authority; keep only its identity.
      if (at < gate.opened_at_ms || payload.internal_chat_message_metadata_passthrough?.turn_id != null
        && payload.internal_chat_message_metadata_passthrough.turn_id !== turn) valid = false;
      gate.settled_at_ms = at; result = null;
    }
    if (record.type === 'event_msg' && payload.type === 'task_complete') { gate = null; result = null; }
    if (record.type === 'event_msg' && payload.type === 'turn_aborted') {
      result = valid && root && headerCount === 1 && context && questionCount === 1 && gate
        && payload.turn_id === turn && Number.isFinite(at) && at >= Math.max(gate.opened_at_ms, gate.settled_at_ms || 0)
        ? { session_id: root, turn_id: turn, ...gate, started_at_ms: started, aborted_at_ms: at } : null;
      gate = null;
    }
  }
  return rootValid && valid ? result : null;
}

function classifyCodexActiveGenerationFromText(raw, options = {}) {
  let generating = false;
  let startMs = 0;
  let lastMs = Number.isFinite(options.mtimeMs) ? options.mtimeMs : 0;
  let inactiveReason = 'no_start_signal';
  let pendingRequestCallId = null;
  let pendingPermissionCallId = null;
  let settledGateCallIds = [];
  let terminalMs = 0;
  let terminalTurnId = '';
  const settleGate = (callId) => {
    if (callId && !settledGateCallIds.includes(callId)) settledGateCallIds.push(callId);
  };

  for (const line of String(raw || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    const ts = codexEventTimeMs(obj);
    if (ts) lastMs = ts;
    const payload = obj?.payload;
    const payloadType = payload?.type;
    const userText = extractCodexUserText(obj);

    if (userText || payloadType === 'user_message' || payloadType === 'task_started') {
      generating = true;
      startMs = ts || lastMs || startMs;
      lastMs = ts || lastMs;
      inactiveReason = '';
      pendingRequestCallId = null;
      pendingPermissionCallId = null;
      settledGateCallIds = [];
      terminalMs = 0;
      terminalTurnId = '';
      continue;
    }

    if (payloadType === 'task_complete') {
      generating = false;
      inactiveReason = 'completion_signal';
      pendingRequestCallId = null;
      pendingPermissionCallId = null;
      terminalMs = ts || lastMs;
      terminalTurnId = typeof payload?.turn_id === 'string' ? payload.turn_id.trim() : '';
      continue;
    }

    if (payloadType === 'turn_aborted') {
      generating = false;
      inactiveReason = 'aborted';
      settleGate(pendingRequestCallId);
      settleGate(pendingPermissionCallId);
      pendingRequestCallId = null;
      pendingPermissionCallId = null;
      terminalMs = ts || lastMs;
      terminalTurnId = typeof payload?.turn_id === 'string' ? payload.turn_id.trim() : '';
      continue;
    }

    if (isCodexPermissionRequestFunctionCall(obj)) {
      const callId = typeof payload.call_id === 'string' && payload.call_id.trim()
        ? payload.call_id.trim()
        : '__permission_request__';
      pendingPermissionCallId = callId;
      generating = false;
      inactiveReason = 'blocked_on_permission';
      continue;
    }

    if (obj.type === 'response_item' && payloadType === 'function_call' && payload?.name === 'request_user_input') {
      pendingRequestCallId = typeof payload.call_id === 'string' && payload.call_id.trim()
        ? payload.call_id.trim()
        : '__request_user_input__';
      generating = false;
      inactiveReason = 'blocked_on_user_input';
      continue;
    }

    // A tool resolves with EITHER output shape, and the two are equivalent (the openCalls bookkeeping
    // elsewhere in this file already treats them so). The GUI surfaces resolve their `exec` tool
    // exclusively through the custom_ variant, so matching only the function_ variant would leave an
    // escalated GUI command pending forever — it would never resume here even once the gate above is
    // recognised.
    if (obj.type === 'response_item'
      && (payloadType === 'function_call_output' || payloadType === 'custom_tool_call_output')) {
      const outCallId = typeof payload.call_id === 'string' ? payload.call_id.trim() : '';
      if (outCallId && pendingRequestCallId && outCallId === pendingRequestCallId) {
        settleGate(pendingRequestCallId);
        pendingRequestCallId = null;
        generating = true;
        inactiveReason = '';
        startMs = ts || lastMs || startMs;
      }
      if (outCallId && pendingPermissionCallId && outCallId === pendingPermissionCallId) {
        settleGate(pendingPermissionCallId);
        pendingPermissionCallId = null;
        generating = true;
        inactiveReason = '';
        startMs = ts || lastMs || startMs;
      }
      continue;
    }
  }

  if (pendingPermissionCallId) {
    generating = false;
    inactiveReason = 'blocked_on_permission';
  } else if (pendingRequestCallId) {
    generating = false;
    inactiveReason = 'blocked_on_user_input';
  }

  const generation = applyActiveGenerationStaleCutoff(
    {
      generating,
      start_signal_at: toIso(startMs),
      last_activity_at: toIso(lastMs),
      inactive_reason: inactiveReason,
    },
    options
  );
  if (options.gateProgress !== true) return generation;
  const abortedQuestion = codexAbortedQuestionFromText(raw);
  return {
    ...generation,
    settled_gate_call_ids: settledGateCallIds,
    terminal_signal_at: toIso(terminalMs),
    terminal_turn_id: terminalTurnId,
    ...(abortedQuestion ? { aborted_question: abortedQuestion } : {}),
  };
}

async function discoverCodexRuns(homeDir = os.homedir(), options = {}) {
  const sessionsRoot = getCodexSessionsRoot(homeDir);
  const maxRuns =
    Number.isInteger(options.maxRuns) && options.maxRuns > 0 ? options.maxRuns : DEFAULT_MAX_RUNS;
  // Optional mtime prefilter (options.recentOnlyMs): statSync is cheap, tailing 512KB per rollout
  // is not, and ~/.codex/sessions holds ~1000 rollouts. With a recency window set, only rollouts
  // touched within it survive to be tailed/classified — a generating run necessarily has a recent
  // mtime, and applyActiveGenerationStaleCutoff would flip anything older to stale anyway. Without
  // the option, behavior is unchanged. (The sort+slice to maxRuns below already bounds the tail
  // either way; the prefilter just avoids ranking ~1000 stale rollouts on every picker poll.)
  const recentOnlyMs =
    Number.isFinite(options.recentOnlyMs) && options.recentOnlyMs > 0 ? options.recentOnlyMs : 0;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  // Keyed by the normalized session UUID; the rollout filename basename embeds the same UUID.
  const indexById = loadCodexSessionIndexMap(homeDir);
  const files = walkJsonlFiles(sessionsRoot);
  const runs = [];
  for (const transcriptPath of files) {
    let st;
    try {
      st = fs.statSync(transcriptPath);
    } catch {
      continue;
    }
    if (recentOnlyMs && (st.mtimeMs || 0) < nowMs - recentOnlyMs) continue;
    const sessionId = path.basename(transcriptPath, '.jsonl');
    if (isSummarizerSession('codex', sessionId)
      || isSummarizerSession('codex', extractCodexSessionKey(sessionId))) continue;
    const idx = indexById.get(extractCodexSessionKey(sessionId));
    runs.push({
      kind: 'ide_agent',
      provider: 'codex',
      source: 'local',
      session_id: sessionId,
      transcript_path: transcriptPath,
      title: idx?.title || '',
      workspace_path: '',
      updated_at: idx?.updated_at || '',
      mtime_ms: st.mtimeMs || 0,
      last_user_preview: '',
    });
  }
  runs.sort((a, b) => (b.mtime_ms || 0) - (a.mtime_ms || 0));
  const selected = [];
  for (let offset = 0; offset < runs.length && selected.length < maxRuns; offset += maxRuns) {
    const batch = runs.slice(offset, offset + maxRuns);
    await Promise.all(batch.map(async (run) => {
      try {
        const tail = await readTailText(run.transcript_path);
        if (fs.statSync(run.transcript_path).size <= DEFAULT_TAIL_BYTES
          && isSummarizerPrompt(firstCodexUserPromptFromText(tail))) run.summarizer_excluded = true;
        run.last_user_preview = latestCodexUserPreviewFromTailText(tail, 10);
        const headMeta = codexSessionMetaFromTranscriptHead(run.transcript_path);
        const meta = codexSessionMetaHasIdentity(headMeta)
          ? headMeta
          : extractCodexSessionMeta(tail);
        applyCodexSessionMetaToRun(run, meta);
        if (isSummarizerSession('codex', run.thread_id)
          || isSummarizerSession('codex', run.session_meta_session_id)) run.summarizer_excluded = true;
        Object.assign(
          run,
          classifyCodexActiveGenerationFromText(tail, {
            mtimeMs: run.mtime_ms,
            nowMs: options.nowMs,
            activeStaleMs: options.activeStaleMs,
          })
        );
        if (!run.last_user_preview) {
          run.last_user_preview = run.title || run.session_id;
        }
      } catch {
        run.last_user_preview = run.title || run.session_id;
        Object.assign(
          run,
          classifyCodexActiveGenerationFromText('', {
            mtimeMs: run.mtime_ms,
            nowMs: options.nowMs,
            activeStaleMs: options.activeStaleMs,
          })
        );
      }
    }));
    selected.push(...batch.filter((run) => !run.summarizer_excluded));
  }
  return selected.slice(0, maxRuns);
}

async function codexTaskCompletedSince(transcriptPath, linkedAtIso, homeDir = os.homedir()) {
  const resolved = assertAllowedCodexTranscriptPath(transcriptPath, homeDir);
  let raw = '';
  try {
    raw = await fsp.readFile(resolved, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  const linkedAtMs = Date.parse(linkedAtIso || '') || 0;
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    if (obj?.payload?.type !== 'task_complete') continue;
    const eventTs = Date.parse(obj.timestamp || '') || 0;
    if (!linkedAtMs || eventTs >= linkedAtMs) return true;
  }
  return false;
}

/**
 * The latest turn's own clocks in a parent rollout text: { started_ms, completed_ms } where
 * completed_ms is the task_complete / turn_aborted that follows the latest task_started (0 when that
 * turn is still open). Used to anchor a watch linked while its run is HELD (turn ended, a spawned
 * sub-agent or near wakeup still holding): see server.js watch-link.
 */
function codexLatestTurnBounds(raw) {
  let startedMs = 0;
  let completedMs = 0;
  for (const line of String(raw || '').split('\n')) {
    if (!line.includes('"task_started"') && !line.includes('"task_complete"') && !line.includes('"turn_aborted"')) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const type = obj?.type === 'event_msg' ? obj?.payload?.type : '';
    const ms = Date.parse(obj?.timestamp || '') || 0;
    if (!ms) continue;
    if (type === 'task_started') { startedMs = ms; completedMs = 0; }
    else if ((type === 'task_complete' || type === 'turn_aborted') && startedMs && ms >= startedMs) completedMs = ms;
  }
  return { started_ms: startedMs, completed_ms: completedMs };
}

/**
 * Whether a Codex session transcript indicates the watch should clear: task finished after link,
 * user cancelled the turn after link, or Codex is blocked on user action
 * (`request_user_input` or a permission request not yet answered in the log).
 * @param {string} raw full transcript JSONL text
 * @param {string} linkedAtIso watch linked_at ISO time
 * @param {{nowMs?:number, detail?:object, holdPolicy?:string}} [opts] `detail`, when given, receives the OPEN gate's
 *   own `call_id` as `detail.gate_call_id` (L9 — see below). Purely additive: the return value and
 *   every existing caller are untouched. `holdPolicy` selects the heartbeat rule (CODEX_HOLD_POLICY:
 *   the yield settles CODEX_STOP_SETTLE_MS; default legacy: the near-fire hold).
 *   With a terminal reported, `detail.terminal_at` is that end record's time and, when the parent has started
 *   another turn after it (a later `task_started`: the reason is kept across a new turn), `detail.later_turn_started_at`
 *   is that turn's start (ISO, the rollout's clock) and `detail.later_turn_id` its id. A hold-v2 watch held past the
 *   reported end follows that turn instead (watch_tracker codexFollowLaterParentTurn).
 * @returns {''|'done'|'permission'|'question'} reason the watch should clear (falsy = keep waiting)
 */
function codexTranscriptShouldClearWatch(raw, linkedAtIso, opts = {}) {
  const linkedAtMs = Date.parse(linkedAtIso || '') || 0;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  // Latest terminal reason after link: 'done' (task_complete) or 'cancelled' (turn_aborted).
  let terminalReason = '';
  /** @type {string|null} */
  let pendingRequestCallId = null;
  /** @type {string|null} */
  let pendingPermissionCallId = null;
  // L9 identity, AMBIGUITY-AWARE. The scalars above are single slots holding the LATEST open gate —
  // enough to answer "is a gate open?", which is all they were ever asked. They are NOT enough to
  // answer "which gate is THIS pause?": codex really does batch two escalated calls at once
  // (signal-bank/codex/gauntlet/baseline gates 10 and 11 open 14ms apart, both pending across the
  // permission_10 and permission_11 phases), and the scalar would hand the SECOND gate's id to the
  // first gate's pause. These sets carry the full open set so the identity report can stay silent
  // when it cannot tell the gates apart. Deliberately parallel to — never a replacement for — the
  // scalars, so the returned reason string is byte-identical to before.
  const openPermissionCallIds = new Set();
  const openRequestCallIds = new Set();
  // Sub-agent lifecycle: spawn_agent output opens an agent, its <subagent_notification> closes it.
  // A parent task_complete with a still-pending sub-agent must NOT clear the watch (the sub-agent
  // keeps working after the parent's Stop — the subagent-outlives-parent false clear).
  const spawnCallIds = new Set();
  const pendingSubagents = new Set();
  // Spawned children closed by a SubAgentActivity end; a later re-engagement reopens them.
  const endedSubagents = new Set();
  let sawSpawn = false;
  let sawTaskCompleteEver = false;
  let lastNotificationMs = 0;
  // Self-scheduled heartbeat automations (see the helpers above): call_id → pending entry while
  // the create's output has not landed; key (automationId|name|call_id) → entry once created.
  const heartbeatCalls = new Map();
  const pendingHeartbeats = new Map();
  let lastDoneMs = 0;
  // The turn whose end decided the latest terminal reason (reported on opts.detail.terminal_turn_id:
  // the SSH completed-watch re-arm ties its early bound to the finished turn, delta review N1).
  let terminalTurnId = '';
  let lastCompleteTurnId = '';
  // The record that set terminalReason, and the first parent turn started after it (file order: a goal
  // continuation can start in the end record's millisecond). A later end record resets both.
  let terminalMs = 0;
  let laterTurnStartedMs = 0;
  let laterTurnId = '';

  for (const line of String(raw || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    const ts = Date.parse(obj.timestamp || '') || 0;
    const payload = obj?.payload;
    const payloadType = payload?.type;

    // Heartbeat wake detection: fresh MEANINGFUL records after a task_complete while a heartbeat
    // is pending mean the wake landed — the stale done is no longer the session's last word.
    // Void it (the wake turn's own task_complete re-sets it) and consume the heartbeat. Scoped to
    // pending-heartbeat sessions so ordinary post-Stop bookkeeping never voids a real done.
    if (
      pendingHeartbeats.size &&
      terminalReason === 'done' &&
      lastDoneMs &&
      ts > lastDoneMs &&
      (obj.type === 'response_item' || payloadType === 'task_started' || payloadType === 'user_message' || payloadType === 'agent_message')
    ) {
      pendingHeartbeats.clear();
      heartbeatCalls.clear();
      terminalReason = '';
    }

    if (payloadType === 'task_complete') {
      sawTaskCompleteEver = true;
      lastCompleteTurnId = typeof payload?.turn_id === 'string' ? payload.turn_id : '';
      if (!linkedAtMs || ts >= linkedAtMs) {
        terminalReason = 'done';
        lastDoneMs = ts;
        terminalTurnId = lastCompleteTurnId;
        terminalMs = ts;
        laterTurnStartedMs = 0;
        laterTurnId = '';
      }
      pendingRequestCallId = null;
      pendingPermissionCallId = null;
      continue;
    }

    if (payloadType === 'turn_aborted') {
      if (!linkedAtMs || ts >= linkedAtMs) {
        terminalReason = 'cancelled';
        terminalTurnId = typeof payload?.turn_id === 'string' ? payload.turn_id : '';
        terminalMs = ts;
        laterTurnStartedMs = 0;
        laterTurnId = '';
      }
      pendingRequestCallId = null;
      pendingPermissionCallId = null;
      continue;
    }

    if (payloadType === 'user_message' || payloadType === 'task_started') {
      pendingRequestCallId = null;
      pendingPermissionCallId = null;
      // A genuinely new turn starts fresh sub-agent tracking; notification messages are
      // response_item/message records, so they never hit this reset.
      if (payloadType === 'task_started') {
        if (terminalReason && !laterTurnStartedMs && ts > 0) {
          laterTurnStartedMs = ts;
          laterTurnId = typeof payload?.turn_id === 'string' ? payload.turn_id : '';
        }
        spawnCallIds.clear();
        pendingSubagents.clear();
        endedSubagents.clear();
        sawSpawn = false;
        lastNotificationMs = 0;
      }
      continue;
    }

    if (isCodexSpawnAgentCall(obj)) {
      const callId = typeof payload.call_id === 'string' ? payload.call_id.trim() : '';
      if (callId) spawnCallIds.add(callId);
      continue;
    }

    if (isCodexPermissionRequestFunctionCall(obj)) {
      const callId = typeof payload.call_id === 'string' ? payload.call_id.trim() : '';
      pendingPermissionCallId = callId || '__permission_request__';
      openPermissionCallIds.add(pendingPermissionCallId);
      continue;
    }

    if (obj.type === 'response_item' && payloadType === 'function_call' && payload?.name === 'request_user_input') {
      const callId = typeof payload.call_id === 'string' ? payload.call_id.trim() : '';
      pendingRequestCallId = callId || '__request_user_input__';
      openRequestCallIds.add(pendingRequestCallId);
      continue;
    }

    if (obj.type === 'response_item' && payloadType === 'function_call' && isCodexAutomationToolName(payload?.name)) {
      const args = parseCodexAutomationArgs(payload.arguments);
      const callId = typeof payload.call_id === 'string' ? payload.call_id.trim() : '';
      if (args && args.mode === 'create' && args.kind === 'heartbeat' && args.status !== 'PAUSED') {
        const schedule = codexHeartbeatScheduleFromRrule(args.rrule, ts);
        const hb = { created_ms: ts, fire_at_ms: schedule.fire_at_ms, period_ms: schedule.period_ms, name: args.name, id: args.id };
        pendingHeartbeats.set(args.id || args.name || callId || `__hb_${ts}__`, hb);
        if (callId) heartbeatCalls.set(callId, hb);
      } else if (args && args.mode && args.mode !== 'create') {
        // delete / pause / update: the model changed its plan (or the wake turn cleaned up) —
        // release the matching pending heartbeat (by id, then name; a bare op releases all).
        if (args.id && pendingHeartbeats.has(args.id)) pendingHeartbeats.delete(args.id);
        else if (args.name && pendingHeartbeats.has(args.name)) pendingHeartbeats.delete(args.name);
        else if (!args.id && !args.name) pendingHeartbeats.clear();
      }
      continue;
    }

    // BOTH output shapes, exactly like classifyCodexActiveGenerationFromText above: a tool resolves
    // with function_call_output OR custom_tool_call_output, and the GUI surfaces resolve their
    // escalated `exec` (a custom_tool_call — see isCodexEscalatedCustomToolCall) EXCLUSIVELY through
    // the custom_ variant. Matching only the function_ variant let this scan OPEN a GUI gate it could
    // never CLOSE: pendingPermissionCallId stayed set until task_complete, so after every hook-driven
    // resume the next poll re-read 'permission' and re-paused the watch — a needs-input/working
    // oscillation emitting phantom gates the whole rest of the turn (wb-v7 row_2, gate 8: the gate's
    // answered custom_tool_call_output was ALREADY in the same snapshot each time it re-paused).
    if (obj.type === 'response_item'
      && (payloadType === 'function_call_output' || payloadType === 'custom_tool_call_output')) {
      const outCallId = typeof payload.call_id === 'string' ? payload.call_id.trim() : '';
      if (outCallId && pendingRequestCallId && outCallId === pendingRequestCallId) {
        pendingRequestCallId = null;
      }
      if (outCallId && pendingPermissionCallId && outCallId === pendingPermissionCallId) {
        pendingPermissionCallId = null;
      }
      // Close the open-set entry too. An output for a NON-latest batched gate clears only this —
      // the scalars, by design, only ever track the latest — which is exactly how a two-gate batch
      // becomes unambiguous again once one of them is answered.
      if (outCallId) {
        openPermissionCallIds.delete(outCallId);
        openRequestCallIds.delete(outCallId);
      }
      if (outCallId && spawnCallIds.has(outCallId)) {
        spawnCallIds.delete(outCallId);
        const agentId = codexAgentIdFromSpawnOutput(payload);
        if (agentId) {
          pendingSubagents.add(agentId);
          sawSpawn = true;
        }
      }
      if (outCallId && heartbeatCalls.has(outCallId)) {
        // The create's output carries the app-assigned automationId — re-key the pending entry
        // so a later delete/update (which references that id) can release it.
        const hb = heartbeatCalls.get(outCallId);
        heartbeatCalls.delete(outCallId);
        const output = Array.isArray(payload.output)
          ? payload.output.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n')
          : (typeof payload.output === 'string' ? payload.output : '');
        const m = output.match(/"automationId"\s*:\s*"([^"]+)"/);
        if (m && m[1]) {
          for (const [k, v] of pendingHeartbeats.entries()) {
            if (v === hb) pendingHeartbeats.delete(k);
          }
          pendingHeartbeats.set(m[1], { ...hb, id: m[1] });
        }
      }
      continue;
    }

    const notifiedId = codexSubagentNotificationId(obj);
    if (notifiedId) {
      pendingSubagents.delete(notifiedId);
      if (ts > lastNotificationMs) lastNotificationMs = ts;
      continue;
    }
    const activityEnd = codexSubAgentActivityEnd(obj);
    if (activityEnd) {
      for (const id of activityEnd.ids) {
        if (pendingSubagents.delete(id)) endedSubagents.add(id);
      }
      if (activityEnd.ms > lastNotificationMs) lastNotificationMs = activityEnd.ms;
      continue;
    }
    const activityReopen = codexSubAgentActivityReopen(obj);
    if (activityReopen) {
      for (const id of activityReopen.ids) {
        if (endedSubagents.delete(id)) pendingSubagents.add(id);
      }
      continue;
    }
  }

  // L9 — REPORT THE GATE'S IDENTITY, which this scan already computed.
  //
  // pendingPermissionCallId / pendingRequestCallId hold the OPEN gate's own `call_id` — the scan
  // needs it to decide the gate is still open (its matching *_output clears it). That id is
  // byte-identical to the `approval_id` the codex core logs when the user ANSWERS the gate, so it
  // is the join key the replay's exact, no-fallback identity matcher was built to consume.
  //
  // It used to be thrown away here: this returned the bare string, and watch_tracker then passed a
  // hardcoded `null` hint to markHumanGateWatchClear, so a transcript-first pause recorded
  // clear_tool_use_id = ''. Only the HOOK-first path (applyCodexHookCompletion, from the snapshot's
  // forward-filled PreToolUse id) stamped anything. The two detectors race, so which gates got an
  // identity was decided by which detector won — measured on the codex CLI A5 official capture
  // 2026-08-28T10-42-52-475Z: 8 gates, all 8 minted on the capture side, 4 hook-first ones stamped
  // and 4 transcript-first ones blank, and the exact join failed both halves of each blank gate.
  //
  // SENTINEL NEVER LEAKS. Both fields fall back to '__permission_request__' / '__request_user_input__'
  // when the record carries no call_id; that means "a gate is open", not "this gate's id". Reporting
  // it would manufacture an identity the exact join would match on, which is the mis-pairing the
  // no-fallback join exists to prevent. No id available ⇒ none claimed, and replay stipulates the
  // pairing as clock-based exactly as it does today.
  // AMBIGUITY IS SILENCE. An identity is reported only when exactly ONE gate of that kind is open,
  // so the id can only be this pause's. With two batched gates open the scalar would name the
  // later one for both pauses — a manufactured identity, and the exact join would match on it. The
  // honest degrade is no id: the pause keeps the clear-signal timestamp it has always had,
  // isNewGateRecord's timestamp fallback still tells the two gates apart, and replay stipulates the
  // pairing as clock-based instead of pretending to an identity.
  const reportGateCallId = (openIds) => {
    if (!opts || typeof opts.detail !== 'object' || opts.detail === null) return;
    const only = openIds && openIds.size === 1 ? [...openIds][0] : '';
    opts.detail.gate_call_id = only && !only.startsWith('__') ? only : '';
  };
  // A pending permission / input request means the agent stopped blocked on you;
  // otherwise the latest terminal event decides done vs cancelled.
  if (pendingPermissionCallId !== null) {
    reportGateCallId(openPermissionCallIds);
    return 'permission';
  }
  if (pendingRequestCallId !== null) {
    reportGateCallId(openRequestCallIds);
    return 'question';
  }
  reportGateCallId(null);
  if (opts && typeof opts.detail === 'object' && opts.detail !== null) {
    const turn = terminalReason ? terminalTurnId : lastCompleteTurnId;
    if (turn) opts.detail.terminal_turn_id = turn;
    if (terminalReason && terminalMs > 0) {
      opts.detail.terminal_at = new Date(terminalMs).toISOString();
      if (laterTurnStartedMs > 0) {
        opts.detail.later_turn_started_at = new Date(laterTurnStartedMs).toISOString();
        if (laterTurnId) opts.detail.later_turn_id = laterTurnId;
      }
    }
  }
  // Parent finished but a spawned sub-agent has no completion notification yet: hold the
  // done — the sub-agent is (or may still be) working. Cancel is never held.
  if (terminalReason === 'done' && pendingSubagents.size) return '';
  // Parent finished but an ACTIVE near-future heartbeat it scheduled has not fired yet: hold —
  // the agent told us it is coming right back (the yield is a pause, not a finish). Bounded by
  // the heartbeat's own DTSTART + grace; a wake voids the stale done above instead.
  if (terminalReason === 'done' && pendingHeartbeats.size) {
    for (const hb of pendingHeartbeats.values()) {
      if (codexHeartbeatHoldsDone(hb, lastDoneMs, nowMs, opts.holdPolicy)) return '';
    }
  }
  // Parent's task_complete predates the link (e.g. the watch resumed after a post-Stop
  // sub-agent gate) but every spawned sub-agent has now notified completion after the link:
  // the last notification is the fresh done evidence.
  if (
    !terminalReason &&
    sawSpawn &&
    !pendingSubagents.size &&
    sawTaskCompleteEver &&
    lastNotificationMs &&
    (!linkedAtMs || lastNotificationMs >= linkedAtMs)
  ) {
    return 'done';
  }
  return terminalReason;
}

async function codexWatchShouldClearSince(transcriptPath, linkedAtIso, homeDir = os.homedir(), opts = {}) {
  const resolved = assertAllowedCodexTranscriptPath(transcriptPath, homeDir);
  let raw = '';
  try {
    raw = await fsp.readFile(resolved, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  return codexTranscriptShouldClearWatch(raw, linkedAtIso, opts);
}

// Active-generation classification of a local Codex transcript — used to detect that
// a paused (needs-input) watch has resumed.
async function codexWatchActiveGenerationSince(transcriptPath, homeDir = os.homedir()) {
  const resolved = assertAllowedCodexTranscriptPath(transcriptPath, homeDir);
  let raw = '';
  try {
    raw = await readTailText(resolved);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  return classifyCodexActiveGenerationFromText(raw, { gateProgress: true });
}

function assertAllowedRemoteCodexTranscriptPath(transcriptPath, codexRoot = REMOTE_CODEX_ROOT) {
  const resolved = normalizePosixAbsolute(transcriptPath);
  const rawRoot = String(codexRoot || REMOTE_CODEX_ROOT);
  if (rawRoot.includes('$HOME')) {
    const marker = '/.codex/sessions/';
    const exact = '/.codex/sessions';
    if (!resolved.includes(marker) && !resolved.endsWith(exact)) {
      throw new Error('Remote Codex transcript path must stay under ~/.codex/sessions');
    }
  } else {
    const root = normalizePosixAbsolute(rawRoot);
    const allowedPrefix = posixPrefix(root);
    if (resolved !== root && !resolved.startsWith(allowedPrefix)) {
      throw new Error('Remote Codex transcript path must stay under ~/.codex/sessions');
    }
  }
  if (!resolved.endsWith('.jsonl')) {
    throw new Error('Remote Codex transcript path must be a .jsonl file');
  }
  return resolved;
}

/**
 * Reconcile hook-store picker rows with the Codex session transcript so cancelled or
 * completed turns do not stay "active" when hooks never fired Stop.
 */
// The human gate a classified Codex picker row is stopped on ('permission' / 'question'), or ''.
function codexPickerGateKind(run) {
  if (!run || run.generating === true) return '';
  if (run.inactive_reason === 'blocked_on_permission') return 'permission';
  if (run.inactive_reason === 'blocked_on_user_input') return 'question';
  return '';
}

async function enrichCodexPickerRunWithTranscript(run, options = {}) {
  if (!run || typeof run !== 'object') return run;
  const out = { ...run };
  // SSH tracking was removed: an SSH run has no title or transcript source, and never reads this Mac's files.
  if (run.source === 'ssh') return out;
  // Backfill the run's real thread title from the on-disk thread index when the hook-store row has
  // none (hook snapshots never carry a title). Real titles only — codexThreadTitleForRun returns ''
  // when the session was never named, so a `codex exec` / app-server run keeps title ''. Done before
  // the transcript read so a run with no readable transcript still gets its title.
  if (!out.title) {
    const title = codexThreadTitleForRun(out, options.homeDir);
    if (title) out.title = title;
  }
  const transcriptPath = typeof run.transcript_path === 'string' ? run.transcript_path.trim() : '';
  if (!transcriptPath) return out;

  try {
    let tail = '';
    const resolved = assertAllowedCodexTranscriptPath(transcriptPath, options.homeDir);
    // Picker identity (including root vs subagent) lives in the first-line session_meta, which
    // the tail read below can miss on long sessions.
    applyCodexSessionMetaToRun(out, codexSessionMetaFromTranscriptHead(resolved));
    tail = await readTailText(resolved);
    applyCodexPickerTailToRun(out, tail, run.mtime_ms, options);
  } catch {
    // Keep hook-derived generation when the transcript is missing or unreadable.
  }
  return out;
}

// The picker classification of one rollout tail (shared by the hook-row enrichment above and the
// batched SSH discovery below, so a discovered SSH row is classified exactly like an enriched one).
function applyCodexPickerTailToRun(out, tail, mtimeMs, options = {}) {
  if (!String(tail || '').trim()) return out;
  const preview = latestCodexUserPreviewFromTailText(tail, 10);
  if (preview) out.last_user_preview = preview;
  Object.assign(
    out,
    classifyCodexActiveGenerationFromText(tail, {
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
  // A turn stopped on a permission or question gate is still running natively, waiting on you:
  // the picker offers it as needs input (local capture D04b), however the hook row reads. Shared by the
  // local and SSH tail reads above.
  const gateKind = codexPickerGateKind(out);
  if (gateKind) {
    out.needs_input = true;
    out.gate_kind = gateKind;
  }
  return out;
}

module.exports = {
  DEFAULT_MAX_RUNS,
  assertAllowedCodexTranscriptPath,
  assertAllowedRemoteCodexTranscriptPath,
  discoverCodexRuns,
  applyCodexPickerTailToRun,
  codexTaskCompletedSince,
  codexTranscriptShouldClearWatch,
  codexTranscriptSubagentState,
  codexSubagentStateSince,
  codexAgentRolloutFactsFromRecords,
  findCodexAgentRolloutPath,
  codexAgentRolloutFacts,
  // Parent-membership proof for a worker rollout found by agent id over ssh (production hold read
  // and the ssh child narration tail share it).
  codexWatchParentThreadIds,
  parseCodexWorkerMetaPairs,
  codexWorkerMetaProvesParent,
  remoteCodexWorkerLookupCommand,
  parseRemoteCodexWorkerLookup,
  remoteCodexWorkerRolloutPath,
  codexSubagentNotificationId,
  // Exported 2026-09-05 (CodexFamilyCovered T4/M2): the chatgpt-work gauntlet evidence reader
  // (lib/chatgpt_work_gauntlet_evidence.js) needs the SAME two halves of the parent-rollout
  // sub-agent lifecycle that codexSubagentNotificationId already covers the finish half of — the
  // spawn_agent call and the agent_id its output carries. Both were already defined here and
  // already used by this file; re-implementing them one module over is exactly the capture-side
  // drift the predicate-parity rule forbids, so they are exported rather than copied.
  isCodexSpawnAgentCall,
  codexAgentIdFromSpawnOutput,
  codexSubAgentActivityStart,
  CODEX_HEARTBEAT_HOLD_HORIZON_MS,
  CODEX_HEARTBEAT_FIRE_GRACE_MS,
  CODEX_HOLD_POLICY,
  CODEX_LEGACY_HOLD_POLICY,
  CODEX_STOP_SETTLE_MS,
  isCodexHoldV2,
  codexRecordingHoldPolicy,
  CODEX_SCHEDULE_INDICATOR_PLATFORMS,
  CODEX_WAKE_RULE_PLATFORMS,
  codexWakeupHoldPolicy,
  isCodexAutomationToolName,
  parseCodexAutomationArgs,
  codexHeartbeatFireAtMs,
  codexHeartbeatScheduleFromRrule,
  codexHeartbeatHoldsDone,
  codexWatchShouldClearSince,
  codexWatchActiveGenerationSince,
  latestCodexUserPreviewFromTailText,
  normalizeCodexSurface,
  codexPromptPreviewFromText,
  codexChromeRequestText,
  codexHeartbeatInstructions,
  codexHeartbeatAnswerText,
  // Thread goals (H25 2026-10-26): the rollout reader, the hook normalizer and the picker preview share them.
  isCodexGoalContinuationInput,
  codexUserGoalMessage,
  codexThreadGoalObjective,
  isCodexInjectedUserContextText,
  classifyCodexActiveGenerationFromText,
  enrichCodexPickerRunWithTranscript,
  codexPickerGateKind,
  extractCodexSessionKey,
  parseCodexRolloutName,
  // Exported 2026-09-25 (Megalist S23): the ChatGPT Work live merge and the codex rebuild share it.
  rolloutThreadId,
  codexLatestTurnBounds,
  codexSubAgentActivityEnd,
  // Exported 2026-08-12 (CodexRebank T14): the chatgpt-work pack reads the SAME `session_meta`
  // first line for its own A22 verification, and a second private copy of this parser is how the
  // two silently drift. lib/chatgpt_work_send_verify.js keeps its own SHAPE (it needs the sub-agent
  // nickname/agent_path fields and a Work-mode originator set, neither of which belongs in the
  // tracker's surface enum) but tests/chatgpt_work_pack.test.js pins the two against ONE fixture,
  // so a change to the record format fails on both readers at once instead of on whichever is
  // exercised first.
  extractCodexSessionMeta,
  // Exported 2026-09-24 (Megalist C18): the watch-link handler reads a local rollout's first line
  // once, bounded, to stamp a ChatGPT Work watch — the same head read the picker already does.
  codexSessionMetaFromTranscriptHead,
  // Exported 2026-08-28 (CodexRebank2 T7, ruling D-lane-8): the chatgpt-work capture derives its
  // permission-gate ground truth from the SAME escalated-`exec` marker this tracker already detects
  // in production (CODEX_ESCALATED_INPUT_RE above, measured 2026-08-07 on both GUI codex surfaces —
  // and chatgpt-work IS one of them, com.openai.codex in its Work mode). The capture side must read
  // the record set production reads: a second private copy of this predicate is exactly how a
  // capture starts banking gates the live detector would not classify, or missing gates it would.
  // Same reasoning, and the same shape, as the T14 `extractCodexSessionMeta` export directly above.
  // `isCodexPermissionRequestFunctionCall` takes the WHOLE rollout record ({type:'response_item',
  // payload}) and covers both encodings (custom_tool_call source string + function_call arguments);
  // `isCodexEscalatedCustomToolCall` takes the payload alone, for a caller that has already narrowed.
  isCodexPermissionRequestFunctionCall,
  isCodexEscalatedCustomToolCall,
  loadCodexSessionIndexMap,
  codexThreadTitleForRun,
};
