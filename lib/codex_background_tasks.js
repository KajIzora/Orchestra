'use strict';

/*
 * Codex unified-exec background terminals for a linked Codex thread (CLI, Desktop, Cursor plugin,
 * ChatGPT Work local). Done stays the turn's own task_complete; these jobs are independent work
 * shown alongside it.
 *
 * MEASURED (ChatGPT.app 26.1007.21159 / codex 0.162.0-alpha.17.2 app-server, Runner 1 discovery
 * 2026-10-10, plus 13,753 code-mode exec cells across 31 real rollouts):
 *
 *   LAUNCH  The exec tool's own output names a unified-exec session that is still running.
 *           - Code mode (Desktop, the CLI and the Cursor plugin): response_item `custom_tool_call` name `exec`,
 *             whose JavaScript calls `tools.exec_command({...})`; its `custom_tool_call_output` holds the
 *             result objects the cell printed. A result with `session_id` and no `exit_code` is a
 *             session still running when the cell returned. A cell may instead print the id as plain
 *             text: each text() call is its own output part, so `text(r.output); if (r.session_id)
 *             text(\`session_id=${r.session_id}\`)` leaves a whole part `session_id=61358` (Codex CLI 0.167.1
 *             and 0.169.0, Codex Desktop 0.169, 2026-11: om-brob-desk-01, om-rob-cli-01, live-rob-cli-01), and
 *             `text(r.output); text(r.session_id)` leaves the bare part `40260` (Codex CLI 0.169.0, 2026-11-17:
 *             om-rob-cli-02), which only the cell's own source can tell from a number the command printed.
 *             Every spelling names a session only up to the cell's exec_command calls still open.
 *           - A cell may print no session id at all (codex-cli 0.172.0, run r2-cli-bsr-01, 2026-11-28: two of four
 *             sub-agents ran `const r = await tools.exec_command({cmd:"python3 .../worker40.py a1",tty:true,
 *             yield_time_ms:1000}); text(r.output);`). Unified exec kept the command running past its 1 s yield, so the
 *             cell's output holds only the command's own text ("OM a1 job started pid=…"), no CommandExecution record
 *             comes before that output, and the command's exit came ~40 s later in the same child rollout as an
 *             item_completed CommandExecution with command ["/bin/zsh","-lc",<the cell's cmd literal>] and a process_id
 *             the rollout never stated. As in the running-cell join (lib/codex_cell_hook_join.js), such a call is a job
 *             that started at the cell's output, named `<call_id>#<index of the call in the cell>`. The census follows it
 *             only where it can know the call ran and can see its end: the writer records exits (WRITER), the script
 *             completed ("Script completed"), every exec_command call of the cell is a whole top-level statement whose
 *             own argument object states `cmd` as a plain quoted string, the cell made no session id visible, and the
 *             calls with no exit of their own command inside the cell are exactly the launches still open. A computed
 *             command, a call inside a block, condition or callback, or a mix with a printed id keeps the cell
 *             unaccounted (CENSUS).
 *           - Direct tools: response_item `function_call` `exec_command` / `write_stdin`, whose output
 *             text says `Process running with session ID N` (or `Process exited with code N`).
 *   EXIT    event_msg `item_completed`, item.type `CommandExecution`, `process_id` N, status, exit_code
 *           and duration. The owning app-server writes it when the process actually exits, including
 *           long after `task_complete` (D1: 0.6 s and 7 ms after the workers' own end markers).
 *           A job known only by its command (LAUNCH) ends on the first exit after its cell's output, in the same rollout,
 *           that ran exactly that command: the shell's `-lc` (or `-c`) script equals the literal (measured
 *           ["/bin/zsh","-lc",<cmd>]; the shell is the user's own), or, when the command states no such script, its one
 *           parsed_cmd entry does. Each exit ends at most one job, the oldest such job first, and the exit of a session
 *           the census already knows by its id never ends one. That exit is not a completion of a cell still open.
 *   OWNER   The producing codex process keeps the rollout open while it lives. A launch with no exit is
 *           CONFIRMED running only while that producer is observed alive; after it is gone no exit can
 *           be written, so the job is last-observed (current state unknown).
 *   WRITER  Exit records depend on the CLIENT that runs the thread, not only the codex version
 *           (rollouts on this Mac, 2026-09/10): `Codex Desktop` 0.151-0.162, `codex_exec` 0.156 and
 *           `codex-tui` >= 0.147 write CommandExecution items; the Cursor plugin's `codex_vscode`
 *           (0.153/0.154) and the Chrome side panel write none. ChatGPT Work local (`codex_work_desktop`,
 *           ChatGPT.app 26.1013/26.1016, codex 0.163.0-alpha.10.2 / alpha.11.1) writes them: every session
 *           id a banked Work exec cell (or the `wait` that continued it) printed — W10, GF-W20's four
 *           children, GF-W21, GF-W23 — has an item_completed CommandExecution exit with that process_id,
 *           written when the process ended (38 s to 12.5 min after the id was printed), and the Work app-server
 *           (ChatGPT.app codex-cli, lsof command `codex`) holds the thread's rollout open while it lives.
 *           The qualified 0.154 plugin instead uses
 *           exact owner-bound IPC canonical history (codex_plugin_background_source.js); it confirms/ends
 *           only rollout-launched process IDs, including while the target chat is hidden. Without either source a job could
 *           never be seen to end, so it is confirmed running only for a proven writer or once this
 *           rollout has shown an exit record; otherwise the source is unavailable.
 *   CENSUS  Complete only when the rollout was read from byte 0 without a cap and every exec cell is
 *           accounted for: its result objects cover its exec_command calls, or its calls all completed
 *           inside the cell (their CommandExecution records precede the cell output), or its visible
 *           running sessions cover the remainder, or its still-running calls are jobs known by their command
 *           (LAUNCH). 30 of 13,753 measured cells (0.2%) failed the first three; the source is then
 *           'unavailable' rather than a falsely empty list.
 *
 *   CHILDREN A sub-agent (spawn_agent child, any depth, including a re-engaged child) writes its OWN
 *           rollout, and a job it launches is recorded there, not in the linked root's rollout (W4,
 *           Local capture 2026-10-14, Codex Desktop 26.1007.30912 / codex 0.162.0-alpha.17.2: the child's
 *           exec cell launch and its CommandExecution exit 55 s after the child's and 52 s after the
 *           root's task_complete were both in the child rollout). The census therefore follows every
 *           child the root's own records name (SubAgentActivity agent_thread_id, or the older spawn
 *           output's agent_id), recursively through each child's own records, joining a child rollout
 *           only when its first session_meta names this root (or a joined child) as parent, or this
 *           root as its root session. A child rollout starts with forked parent history: only records of
 *           the child's own thread (an explicit payload.thread_id must be the child) and launches in
 *           turns the child itself started count. A job known only by its command (LAUNCH) is made only from
 *           a cell of such a turn, so a forked copy of a parent cell never takes an exit of the child's own
 *           run of that command. Child jobs carry agent_id (the child thread id, the
 *           same id as its lane), are confirmed by the producer holding the CHILD rollout open under the
 *           same writer gate, and end on the child rollout's own exit records. A named child whose
 *           rollout cannot be found or proven makes the census incomplete ('unavailable').
 *
 * The rollout states no separate job description; the command text is the native description.
 * Command text never decides whether a job runs or what it supervises.
 */

const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { assertAllowedCodexTranscriptPath, findCodexAgentRolloutPath, codexWatchParentThreadIds, codexAgentIdFromSpawnOutput } = require('./codex_tracker');
const { createCodexPluginBackgroundSource, pluginMetadataFacts, MAX_CHILD_SOURCES, VERSION: PLUGIN_VERSION } = require('./codex_plugin_background_source');

const FRESHNESS_MS = 30000;
const PRODUCER_CHECK_MS = 10000;
const MAX_ROLLOUT_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_TASKS = 128;
const MAX_CHILDREN = 256;
const CHILD_LOOKUP_MS = 5000;
const THREAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SOURCE = 'codex-rollout';
const CODEX_BACKGROUND_PLATFORMS = Object.freeze(['codex', 'codex-desktop', 'codex-plugin', 'chatgpt-work']);
// The clients whose rollouts record unified-exec exits (WRITER above). For Codex CLI and Codex Desktop this is a
// record-shape check: the rollout's own session_meta originator names the client, and its cli_version is a review hint,
// never a gate (MAINTENANCE.md: versions are review hints; their measured floors, Desktop 0.151, codex_exec 0.156 and
// codex-tui 0.147, predate every build in use, and an older rollout's producer is long gone, so its jobs read
// last-observed either way). ChatGPT Work local keeps its measured floor until its own surface is refreshed (its
// negative control: a pre-0.163 Work writer confirms nothing, tests/chatgpt_work_local_displayed_fields.test.js).
const EXIT_RECORD_WRITERS = Object.freeze({ 'Codex Desktop': '', codex_exec: '', 'codex-tui': '', codex_work_desktop: '0.163.0' });

function versionAtLeast(version, floor) {
  const a = String(version || '').split(/[.-]/).slice(0, 3).map(Number), b = floor.split('.').map(Number);
  if (a.length < 3 || a.some((n) => !Number.isFinite(n))) return false;
  for (let i = 0; i < 3; i += 1) { if (a[i] !== b[i]) return a[i] > b[i]; }
  return true;
}
/** Whether the rollout's writer (session_meta originator; Work local: and its cli_version) persists command exits. */
function writerPersistsExits(meta) {
  if (!meta || typeof meta.originator !== 'string' || !Object.hasOwn(EXIT_RECORD_WRITERS, meta.originator)) return false;
  const floor = EXIT_RECORD_WRITERS[meta.originator];
  return !floor || versionAtLeast(meta.cli_version, floor);
}

const sha = (value) => crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const freeze = (value) => { if (value && typeof value === 'object') { for (const v of Object.values(value)) freeze(v); Object.freeze(value); } return value; };
const clean = (value) => (typeof value === 'string' ? value.trim() : '');
const finite = (value) => Number.isFinite(value);

/** Every balanced top-level JSON object in `text` that parses as an object. */
function jsonObjectsIn(text) {
  const out = [];
  const s = String(text || '');
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let j = i; j < s.length; j += 1) {
      const c = s[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') inString = true;
      else if (c === '{') depth += 1;
      else if (c === '}') { depth -= 1; if (depth === 0) { end = j; break; } }
    }
    if (end < 0) break;
    try {
      const value = JSON.parse(s.slice(i, end + 1));
      if (value && typeof value === 'object' && !Array.isArray(value)) { out.push(value); i = end; }
    } catch { /* not a JSON object starting here; keep scanning */ }
  }
  return out;
}

function outputText(output) {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) return output.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('\n');
  if (output && typeof output === 'object') {
    if (typeof output.output === 'string') return output.output;
    if (typeof output.content === 'string') return output.content;
  }
  return '';
}

function sessionIdOf(value) {
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'string' && /^\d{1,12}$/.test(value.trim())) return value.trim();
  return '';
}

// A JavaScript string literal ("…" or '…') at the start of `src`, decoded, or null.
function jsStringLiteral(src) {
  const m = /^\s*("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')/.exec(src);
  if (!m) return null;
  const lit = m[1];
  if (lit[0] === '"') { try { return JSON.parse(lit); } catch { return null; } }
  try { return JSON.parse('"' + lit.slice(1, -1).replace(/\\'/g, "'").replace(/"/g, '\\"') + '"'); } catch { return null; }
}

// One string property of the object literal that starts `src` (quoted or bare key), or ''.
function literalProperty(src, key) {
  const [obj] = jsonObjectsIn(src);
  if (obj && typeof obj[key] === 'string') return obj[key];
  const re = new RegExp('(?:^|[{,\\s])["\']?' + key + '["\']?\\s*:', 'g');
  const body = src.slice(0, Math.min(src.length, 8192));
  const m = re.exec(body);
  if (!m) return '';
  const value = jsStringLiteral(body.slice(m.index + m[0].length));
  return typeof value === 'string' ? value : '';
}

/** The exec_command calls a code-mode cell's JavaScript makes: [{ cmd, workdir }] in source order.
 * The model writes object literals (JSON or bare keys); an argument it builds dynamically stays ''. */
function codeModeExecCalls(input) {
  const src = String(input || '');
  const calls = [];
  const re = /exec_command\s*\(/g;
  let m;
  while ((m = re.exec(src))) {
    const objStart = src.indexOf('{', m.index + m[0].length);
    let cmd = '';
    let workdir = '';
    if (objStart >= 0 && /^\s*$/.test(src.slice(m.index + m[0].length, objStart))) {
      const rest = src.slice(objStart);
      cmd = literalProperty(rest, 'cmd');
      workdir = cmd ? literalProperty(rest, 'workdir') : '';
    }
    calls.push({ cmd, workdir });
  }
  return calls;
}

// The source text of the balanced object literal starting at src[start] ('{'), string-aware, or ''.
function objectLiteralAt(src, start) {
  if (src[start] !== '{') return '';
  let depth = 0;
  let quote = '';
  for (let i = start; i < src.length && i - start < 8192; i += 1) {
    const c = src[i];
    if (quote) { if (c === '\\') i += 1; else if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '{') depth += 1;
    else if (c === '}') { depth -= 1; if (depth === 0) return src.slice(start, i + 1); }
  }
  return '';
}

/** Sessions a code-mode cell interrupts: write_stdin({session_id: N, chars: <Ctrl-C or Ctrl-\\>}),
 * read only from each call's OWN argument object with a literal session id (review R2-1). */
function codeModeInterrupts(input) {
  const src = String(input || '');
  const out = [];
  const re = /write_stdin\s*\(\s*/g;
  let m;
  while ((m = re.exec(src))) {
    const obj = objectLiteralAt(src, m.index + m[0].length);
    if (!obj) continue;
    const idMatch = /^\{\s*(?:[^{}]*?[,\s])?["']?session_id["']?\s*:\s*(\d{1,12})\s*[,}]/.exec(obj) || /[{,]\s*["']?session_id["']?\s*:\s*(\d{1,12})\s*[,}]/.exec(obj);
    const chars = literalProperty(obj, 'chars');
    if (idMatch && /[\u0003\u001c]/.test(chars) && !out.includes(idMatch[1])) out.push(idMatch[1]);
  }
  return out;
}

// A standalone poll may return an exit without repeating its session id. Admit
// only the literal native call whose unmodified result is the cell's sole text,
// directly or through the measured JSON.stringify(result) transport spelling.
function literalStdinArguments(input) {
  const src = String(input || '').trim();
  if (src.length > 8192 || src[0] !== '{' || src.at(-1) !== '}') return null;
  const args = Object.create(null), seen = new Set();
  const allowed = new Set(['session_id', 'chars', 'yield_time_ms', 'max_output_tokens']);
  let at = 1;
  const whitespace = () => { while (/\s/.test(src[at] || '') && at < src.length) at += 1; };
  for (let count = 0; count < allowed.size; count += 1) {
    whitespace();
    const keyMatch = /^("(?:[^"\\]|\\.)*"|[A-Za-z_$][\w$]*)\s*:\s*/.exec(src.slice(at));
    if (!keyMatch) return null;
    let key;
    try { key = keyMatch[1][0] === '"' ? JSON.parse(keyMatch[1]) : keyMatch[1]; } catch { return null; }
    if (!allowed.has(key) || seen.has(key)) return null;
    seen.add(key); at += keyMatch[0].length;
    const valueMatch = /^("(?:[^"\\]|\\.)*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?=\s*[,}])/.exec(src.slice(at));
    if (!valueMatch) return null;
    try { args[key] = JSON.parse(valueMatch[1]); } catch { return null; }
    at += valueMatch[0].length; whitespace();
    if (src[at] === '}' && at === src.length - 1) return args;
    if (src[at] !== ',') return null;
    at += 1;
  }
  return null;
}

function codeModeStdinPoll(input) {
  // Measured child code-mode polls may retain the unchanged result with one
  // store("literal-key", result) before printing it. Keep this a closed whole
  // cell: no dynamic key, other value, mutation, extra call or extra output.
  const match = /^\s*(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*await\s+tools\s*\.\s*write_stdin\s*\(\s*(\{[\s\S]*\})\s*\)\s*;?\s*(?:store\s*\(\s*("(?:[^"\\\n]|\\.){0,768}")\s*,\s*\1\s*\)\s*;\s*)?text\s*\(\s*(?:\1|JSON\s*\.\s*stringify\s*\(\s*\1\s*\))\s*\)\s*;?\s*$/.exec(String(input || ''));
  if (!match) return '';
  if (match[3]) {
    let key;
    try { key = JSON.parse(match[3]); } catch { return ''; }
    if (!key || key.length > 128 || /[\u0000-\u001f\u007f]/.test(key)) return '';
  }
  let args;
  // Native code-mode cells also use bare JavaScript argument keys. Parse only
  // these closed literal values; never evaluate code or search inside strings.
  try { args = JSON.parse(match[2]); } catch { args = literalStdinArguments(match[2]); }
  return args && typeof args === 'object' && !Array.isArray(args) ? sessionIdOf(args.session_id) : '';
}

// Numeric session ids a cell printed. The exec_command result object names its live session
// `session_id`; a cell may print it under its own key (D1/Q1: `session_id`, `shortSessionId`), inside a
// printed JSON object (printedSessionIds) or as plain text, one whole output part `<key>=<digits>` or
// `<key>: <digits>` (printedTextSessionIds; LAUNCH above), or bare, one whole part `<digits>` that the cell's
// own source says a text(r.session_id) statement printed (sourceTextSessionIds below). Only a key ending in
// session id counts; chunk ids, pids, exit codes, every other number and an id inside other text are ignored.
const SESSION_KEY_RE = /^(?:[A-Za-z0-9]*[_-]?)?session[_-]?id$/i;
const TEXT_SESSION_PART_RE = /^\s*(?:[A-Za-z0-9]*[_-]?)?session[_-]?id\s*[=:]\s*(\d{1,12})\s*$/i;
function printedSessionIds(objects) {
  const ids = [];
  const visit = (value, depth) => {
    if (!value || typeof value !== 'object' || depth > 4) return;
    for (const [key, v] of Object.entries(value)) {
      if (SESSION_KEY_RE.test(key)) { const id = sessionIdOf(v); if (id && !ids.includes(id)) ids.push(id); }
      else if (v && typeof v === 'object') visit(v, depth + 1);
    }
  };
  for (const o of objects) visit(o, 0);
  return ids;
}
/** Session ids a cell printed as plain text: output parts whose whole text is one `<session key>=<digits>`. */
function printedTextSessionIds(output) {
  const ids = [];
  for (const part of Array.isArray(output) ? output : []) {
    const m = part && typeof part.text === 'string' ? TEXT_SESSION_PART_RE.exec(part.text) : null;
    const id = m ? sessionIdOf(m[1]) : '';
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

// A bare id (om-rob-cli-02: `const r = await tools.exec_command({...}); text(r.output); text(r.session_id);` printed the
// parts [header, "OM a1 job started pid=52403\r\n", "40260"]) is read from the cell's own source, never from the number
// alone, which may be anything the command printed. Each text() call is one output part, in call order (1,057 of the 1,059
// completed cells in the retained 2026-10/11 captures whose every text() call is a top-level statement have exactly one part
// per call; the other two used `text` as a callback or had their output truncated into one part). So when every text() call is such a
// standalone statement (none in a block, loop, condition, callback or expression; `text` never used as a value), the
// parts after the "Script completed ... Output:" header map 1:1 onto the text() statements in source order, provided the
// counts match: a cell that printed parts before yielding, a truncated output or an early exit leaves them unmapped. A
// statement text(r.session_id), text(String(r.session_id)) or text(`${r.session_id}`) names its part when r is declared
// once, at top level, as `await tools.exec_command(...)` and never assigned again; the part is an id only when its whole
// text is an integer (a command that already exited prints `undefined`: e8s01-desktop-children).
const JS_REGEX_AFTER = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);
const JS_REGEX_AFTER_WORD = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'await', 'yield']);
const JS_IDENT = '[A-Za-z_$][\\w$]*';
const JS_ASSIGN = '(?:[-+*/%&|^]|\\*\\*|<<|>>>?|&&|\\|\\||\\?\\?)?=(?![=>])';
const EXEC_BINDING_RE = new RegExp(`(?<![\\w$.])(?:const|let|var)\\s+(${JS_IDENT})\\s*=\\s*await\\s+tools\\s*\\.\\s*exec_command\\s*\\(`, 'g');
const SESSION_TEXT_ARG_RE = new RegExp(`^\\s*(?:(${JS_IDENT})\\s*\\.\\s*session_id|String\\s*\\(\\s*(${JS_IDENT})\\s*\\.\\s*session_id\\s*\\)`
  + `|\`\\$\\{\\s*(${JS_IDENT})\\s*\\.\\s*session_id\\s*\\}\`)\\s*$`);

/** Two same-length views of a cell's JavaScript, or null when it does not tokenize: `code` blanks every string, template
 * text, comment and regex literal (template expressions stay); `top` also blanks everything inside a bracket pair, so only
 * the top-level code and its own brackets remain. Newlines stay in both. */
function codeModeViews(src) {
  const n = src.length, code = src.split(''), top = src.split(''), stack = [];
  const literal = (a, b) => { for (let k = a; k < b; k += 1) if (src[k] !== '\n') { code[k] = ' '; top[k] = ' '; } };
  const inner = (a, b) => { if (stack.length) for (let k = a; k < b; k += 1) if (src[k] !== '\n') top[k] = ' '; };
  let i = 0, prev = '', word = '';
  // A template literal's text from `from` (its backtick, or the } closing one of its ${...}) to its end or next ${.
  const template = (from) => {
    for (let j = from + 1; j < n; j += 1) {
      if (src[j] === '\\') { j += 1; continue; }
      if (src[j] === '`') { literal(from, j + 1); i = j + 1; prev = 'literal'; return true; }
      if (src[j] === '$' && src[j + 1] === '{') { literal(from, j + 2); i = j + 2; stack.push('${'); prev = '{'; return true; }
    }
    return false;
  };
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (/\s/.test(c)) { inner(i, i + 1); i += 1; continue; }
    if (c === '/' && d === '/') { const e = src.indexOf('\n', i); const end = e < 0 ? n : e; literal(i, end); i = end; continue; }
    if (c === '/' && d === '*') { const e = src.indexOf('*/', i + 2); if (e < 0) return null; literal(i, e + 2); i = e + 2; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      for (; j < n && src[j] !== c; j += src[j] === '\\' ? 2 : 1) if (src[j] === '\n') return null;
      if (j >= n) return null;
      literal(i, j + 1); i = j + 1; prev = 'literal'; word = ''; continue;
    }
    if (c === '`') { word = ''; if (!template(i)) return null; continue; }
    if (c === '/' && (JS_REGEX_AFTER.has(prev) || JS_REGEX_AFTER_WORD.has(word))) {
      let j = i + 1, cls = false;
      for (; j < n && (cls || src[j] !== '/'); j += 1) {
        if (src[j] === '\n') return null;
        if (src[j] === '\\') j += 1; else if (src[j] === '[') cls = true; else if (src[j] === ']') cls = false;
      }
      if (j >= n) return null;
      for (j += 1; j < n && /[A-Za-z]/.test(src[j]); j += 1);
      literal(i, j); i = j; prev = 'literal'; word = ''; continue;
    }
    if (c === '(' || c === '[' || c === '{') { inner(i, i + 1); stack.push(c); i += 1; prev = c; word = ''; continue; }
    if (c === ')' || c === ']' || c === '}') {
      const open = stack.pop();
      if (open === '${' && c === '}') { word = ''; if (!template(i)) return null; continue; }
      if (open !== (c === ')' ? '(' : c === ']' ? '[' : '{')) return null;
      inner(i, i + 1); i += 1; prev = c; word = ''; continue;
    }
    if (/[\w$]/.test(c)) { let j = i + 1; while (j < n && /[\w$]/.test(src[j])) j += 1; inner(i, j); word = src.slice(i, j); prev = 'word'; i = j; continue; }
    inner(i, i + 1); prev = c; word = ''; i += 1;
  }
  return stack.length ? null : { code: code.join(''), top: top.join('') };
}

// Whether the top-level code before `pos` ends a statement: nothing, `;` or a block's closing `}` (an unbraced if/else/loop
// body, an operand and an arrow body follow something else); and whether the code from `pos` ends one (`;` or the end).
const statementStart = (top, pos) => { let k = pos - 1; while (k >= 0 && /\s/.test(top[k])) k -= 1; return k < 0 || top[k] === ';' || top[k] === '}'; };
const statementEnd = (top, pos) => { let k = pos; while (k < top.length && /\s/.test(top[k])) k += 1; return k >= top.length || top[k] === ';'; };

/** The cell's text() statements in source order, { texts, sessionAt } (the statements that print an exec_command result's
 * session id), when every text() call is a standalone top-level statement and at least one prints such an id; else null. */
function codeModeSessionTexts(input) {
  const src = String(input || '');
  if (src.length > 65536 || !src.includes('session_id')) return null;
  const views = codeModeViews(src);
  if (!views) return null;
  const { code, top } = views;
  // every use of `text` (an object key aside) must be one of the top-level calls below: `.then(text)` prints a part no
  // statement accounts for (c16-robust-sub-agent), and a declaration or assignment replaces it
  const uses = (code.match(/(?<![\w$.])text(?![\w$])(?!\s*:)/g) || []).length;
  const calls = [];
  for (const m of top.matchAll(/(?<![\w$.])text\s*\(/g)) {
    // the call's own ( and its matching ) are the only top-level characters between them
    const open = m.index + m[0].length - 1, close = top.indexOf(')', open);
    if (!statementStart(top, m.index) || !statementEnd(top, close + 1)) return null;
    calls.push({ at: m.index, arg: src.slice(open + 1, close) });
  }
  if (!calls.length || calls.length !== uses) return null;
  // `const r = await tools.exec_command({...});` as a whole statement: r is that call's own result
  const bound = new Map(), assigned = new Map();
  for (const m of top.matchAll(EXEC_BINDING_RE)) {
    const whole = statementStart(top, m.index) && statementEnd(top, top.indexOf(')', m.index + m[0].length - 1) + 1);
    bound.set(m[1], bound.has(m[1]) || !whole ? -1 : m.index);
  }
  // its declaration is its only assignment
  const onceAssigned = (name) => {
    if (!assigned.has(name)) assigned.set(name, (code.match(new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}\\s*${JS_ASSIGN}`, 'g')) || []).length === 1);
    return assigned.get(name);
  };
  const sessionAt = [];
  calls.forEach((call, k) => {
    const m = SESSION_TEXT_ARG_RE.exec(call.arg), name = m && (m[1] || m[2] || m[3]);
    if (name && bound.get(name) >= 0 && bound.get(name) < call.at && onceAssigned(name)) sessionAt.push(k);
  });
  return sessionAt.length ? { texts: calls.length, sessionAt } : null;
}

/** Session ids a cell printed bare, by its own source (codeModeSessionTexts): the parts after its "Script completed ...
 * Output:" header, one per text() statement when the counts match, at the session statements' places, each an id only
 * when its whole text is an integer. */
function sourceTextSessionIds(map, output) {
  const parts = Array.isArray(output) ? output : [];
  if (!map || parts.length !== map.texts + 1 || !parts.every((p) => p && typeof p.text === 'string')
    || !/^Script completed\b[\s\S]*\bOutput:\s*$/.test(parts[0].text)) return [];
  const ids = [];
  for (const k of map.sessionAt) { const text = parts[1 + k].text; if (/^\d{1,12}$/.test(text) && !ids.includes(text)) ids.push(text); }
  return ids;
}

// A JavaScript string literal ("…" or '…') that is the whole of `src` (spaces around it aside), decoded, or null.
function wholeStringLiteral(src) {
  const m = /^\s*("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')\s*$/.exec(String(src || ''));
  return m ? jsStringLiteral(m[1]) : null;
}

/** The `cmd` (and `workdir`) an exec_command call's own argument states as plain quoted strings: { cmd, workdir }, or null
 * unless the argument is one object literal whose keys are all written out (no spread, computed key or shorthand, any of
 * which could set cmd) and whose one `cmd` is such a string. A template, a variable or an expression is no literal. */
function ownLiteralExecArgs(arg) {
  const s = String(arg || '').trim();
  if (s[0] !== '{' || objectLiteralAt(s, 0) !== s) return null;
  const parts = [];
  let depth = 0, quote = '', from = 1;
  for (let i = 1; i < s.length - 1; i += 1) {
    const c = s[i];
    if (quote) { if (c === '\\') i += 1; else if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '{' || c === '[' || c === '(') depth += 1;
    else if (c === '}' || c === ']' || c === ')') depth -= 1;
    else if (c === ',' && depth === 0) { parts.push(s.slice(from, i)); from = i + 1; }
  }
  parts.push(s.slice(from, s.length - 1));
  const values = new Map();
  for (const part of parts) {
    if (!part.trim()) continue;
    const m = /^\s*(?:"([^"\\]*)"|'([^'\\]*)'|([A-Za-z_$][\w$]*))\s*:/.exec(part);
    if (!m || values.has(m[1] ?? m[2] ?? m[3])) return null;
    values.set(m[1] ?? m[2] ?? m[3], part.slice(m[0].length));
  }
  const cmd = values.has('cmd') ? wholeStringLiteral(values.get('cmd')) : null;
  if (typeof cmd !== 'string' || !cmd.trim()) return null;
  const workdir = values.has('workdir') ? wholeStringLiteral(values.get('workdir')) : '';
  return { cmd, workdir: typeof workdir === 'string' ? workdir : '' };
}

// A whole `await tools.exec_command(...)` statement, bare or as one declaration (`const r = await tools.exec_command(...)`).
const EXEC_STATEMENT_RE = new RegExp(`(?<![\\w$.])(?:(?:const|let|var)\\s+${JS_IDENT}\\s*=\\s*)?await\\s+tools\\s*\\.\\s*exec_command\\s*\\(`, 'g');

/** A cell's exec_command calls that each run exactly once when its script completes, in source order ([{ cmd, workdir }]),
 * or null. Every exec_command call must be a whole top-level statement (EXEC_STATEMENT_RE: none inside a block, loop,
 * condition, callback or expression, the rule codeModeSessionTexts applies to text() statements) whose own argument states
 * its cmd as a plain string literal (ownLiteralExecArgs). */
function codeModeLiteralExecStatements(input) {
  const src = String(input || '');
  const count = src.length <= 65536 ? (src.match(/exec_command\s*\(/g) || []).length : 0;
  const views = count ? codeModeViews(src) : null;
  // a call spelled inside a string or comment would be counted by codeModeExecCalls but never runs
  if (!views || (views.code.match(/exec_command\s*\(/g) || []).length !== count) return null;
  const out = [];
  for (const m of views.top.matchAll(EXEC_STATEMENT_RE)) {
    const open = m.index + m[0].length - 1, close = views.top.indexOf(')', open + 1);
    if (close < 0 || !statementStart(views.top, m.index) || !statementEnd(views.top, close + 1)) return null;
    const args = ownLiteralExecArgs(src.slice(open + 1, close));
    if (!args) return null;
    out.push(args);
  }
  return out.length === count ? out : null;
}

/** The script a CommandExecution exit ran, spelled as a cell's cmd literal: the shell's `-lc` (or `-c`) script of its command
 * (measured ["/bin/zsh","-lc",<cmd>]; the shell is the user's own), else the cmd of its one parsed_cmd entry; '' when it
 * states neither. */
function exitScript(item) {
  const argv = item && Array.isArray(item.command) ? item.command : null;
  if (argv && argv.length === 3 && argv.every((v) => typeof v === 'string') && argv[0] && (argv[1] === '-lc' || argv[1] === '-c')) return argv[2];
  const parsed = item && Array.isArray(item.parsed_cmd) && item.parsed_cmd.length === 1 ? item.parsed_cmd[0] : null;
  return parsed && typeof parsed.cmd === 'string' ? parsed.cmd : '';
}

/** The calls of an unaccounted cell that are jobs known by their command (LAUNCH), [{ cmd, workdir, index }], or null: the
 * script completed, the cell's turn is one the rollout's own thread started (`ownTurn`, children), and the calls that saw no
 * exit of their own command inside the cell are exactly the `open` launches the cell's count leaves. */
function runningCellCalls(cell, text, open, ownTurn) {
  if (!cell.literals || !/^Script completed\b/.test(text) || (ownTurn && !ownTurn(cell.turnId))) return null;
  const ran = (cell.ran || []).slice(), running = [];
  cell.literals.forEach((call, index) => {
    const k = ran.indexOf(call.cmd);
    if (k >= 0) ran.splice(k, 1); else running.push({ ...call, index });
  });
  return running.length && running.length === open ? running : null;
}

function recordMs(record) {
  const ms = Date.parse(record && record.timestamp || '');
  return finite(ms) ? ms : null;
}

/**
 * Pure incremental scanner: rollout records (parsed objects, file order) → launch/exit/gap events.
 * `carry` holds open cells and pending direct calls between batches; pass the returned carry back in.
 * `options.exitWriter`: the rollout's writer records command exits (writerPersistsExits of its session_meta), so a cell's
 * still-running literal calls are jobs known by their command (LAUNCH); without it such a cell stays a census gap.
 * `options.ownTurn(turnId)`: for a child rollout, whether the child itself started that turn (forked history is not its own).
 */
function codexBackgroundEventsFromRecords(records, carry = null, options = {}) {
  const exitWriter = !!options && options.exitWriter === true;
  const ownTurn = options && typeof options.ownTurn === 'function' ? options.ownTurn : null;
  const state = carry ? { turnId: carry.turnId || '', cells: new Map(carry.cells || []), calls: new Map(carry.calls || []),
    cellIds: new Map(carry.cellIds || []), waits: new Map(carry.waits || []), gaps: (carry.gaps || []).map((g) => ({ ...g, cmds: g.cmds.slice() })),
    known: new Set(carry.known || []), launchTimes: new Map(carry.launchTimes || []), exited: new Map(carry.exited || []), pluginResolvedItems: (carry.pluginResolvedItems || []).slice(),
    cellJobs: (carry.cellJobs || []).map((j) => ({ ...j })) }
    : { turnId: '', cells: new Map(), calls: new Map(), cellIds: new Map(), waits: new Map(), gaps: [], known: new Set(), launchTimes: new Map(), exited: new Map(), cellJobs: [] };
  // Every process id's latest exit (any command): a session that exited at or after the start of the
  // call that names it is not running, however the call's output is ordered (review B1).
  const noteExit = (id, ms) => { if (!id || ms == null) return; state.exited.delete(id); state.exited.set(id, Math.max(ms, state.exited.get(id) || 0));
    while (state.exited.size > 4096) state.exited.delete(state.exited.keys().next().value); };
  const exitedSince = (id, ms) => state.exited.has(id) && (ms == null || state.exited.get(id) >= ms);
  const events = [];
  for (const record of Array.isArray(records) ? records : []) {
    if (!record || typeof record !== 'object') continue;
    const payload = record.payload && typeof record.payload === 'object' ? record.payload : null;
    if (!payload) continue;
    const at = recordMs(record);
    const sourceSha = sha(record);
    if (record.type === 'event_msg' && payload.type === 'task_started') {
      state.turnId = clean(payload.turn_id) || state.turnId;
    } else if (record.type === 'event_msg' && payload.type === 'item_completed') {
      const item = payload.item && typeof payload.item === 'object' ? payload.item : null;
      if (!item || item.type !== 'CommandExecution') continue;
      const id = sessionIdOf(item.process_id);
      const duration = item.duration && finite(item.duration.secs) ? Math.round(item.duration.secs * 1000 + (finite(item.duration.nanos) ? item.duration.nanos / 1e6 : 0)) : null;
      const command = Array.isArray(item.command) ? item.command.map(String).join(' ') : clean(item.command);
      const exitBody = (jobId) => ({ id: jobId, ended_ms: at, exit_code: Number.isInteger(item.exit_code) ? item.exit_code : null,
        status: clean(item.status), duration_ms: duration, command, item_id: clean(item.id), source_sha256: sourceSha });
      // The end of a job known only by its command (LAUNCH, EXIT): the oldest such job that ran exactly this script, unless
      // the census knows this exit's session by its id. That job's cell has already returned, so the exit completes no open cell.
      const ranScript = exitScript(item);
      const cellJob = ranScript && at != null && !state.known.has(id) ? state.cellJobs.find((j) => j.cmd === ranScript) : null;
      if (cellJob) {
        state.cellJobs.splice(state.cellJobs.indexOf(cellJob), 1);
        events.push({ name: 'NativeExit', body: exitBody(cellJob.id) });
      } else {
        const exitedCommand0 = Array.isArray(item.command) ? String(item.command.at(-1) || '') : clean(item.command);
        for (const cell of state.cells.values()) {
          cell.completions += 1;
          if (exitedCommand0) (cell.finished = cell.finished || []).push(exitedCommand0);
          if (cell.literals) (cell.ran = cell.ran || []).push(ranScript);
        }
        const exitedCommand = Array.isArray(item.command) ? String(item.command.at(-1) || '') : clean(item.command);
        if (state.gaps.length && !state.known.has(id)) {
          // A launch a cell did not make visible still writes its own exit. Close the oldest gap that
          // launched exactly this command; an exit outside every open cell may close an unparsed one.
          let gap = state.gaps.find((g) => exitedCommand && g.cmds.includes(exitedCommand));
          if (gap) gap.cmds.splice(gap.cmds.indexOf(exitedCommand), 1);
          else if (state.cells.size === 0 && (gap = state.gaps.find((g) => g.cmds.includes('')))) gap.cmds.splice(gap.cmds.indexOf(''), 1);
          if (gap && !gap.cmds.length) {
            state.gaps.splice(state.gaps.indexOf(gap), 1);
            events.push({ name: 'CensusGapResolved', body: { call_id: gap.call_id, ended_ms: at } });
          }
        }
      }
      if (!id || at == null) continue;
      noteExit(id, at);
      events.push({ name: 'NativeExit', body: exitBody(id) });
    } else if (record.type === 'response_item' && payload.type === 'custom_tool_call' && payload.name === 'exec') {
      for (const stop of codeModeInterrupts(payload.input)) {
        events.push({ name: 'NativeStopRequest', body: { id: stop, requested_ms: at, call_id: clean(payload.call_id), signal: 'interrupt', source_sha256: sourceSha } });
      }
      const calls = codeModeExecCalls(payload.input);
      const pollSessionId = !calls.length ? codeModeStdinPoll(payload.input) : '';
      if (!calls.length && (!pollSessionId || !state.known.has(pollSessionId) || state.exited.has(pollSessionId)
        || !finite(state.launchTimes.get(pollSessionId)) || at == null || state.launchTimes.get(pollSessionId) > at)) continue;
      const sessionTexts = calls.length ? codeModeSessionTexts(payload.input) : null;
      // Calls a job known by its command can come from (LAUNCH): only where the writer records the exits that end it.
      const literals = calls.length && exitWriter ? codeModeLiteralExecStatements(payload.input) : null;
      state.cells.set(clean(payload.call_id), { calls, completions: 0, finished: [], turnId: state.turnId, startedMs: at,
        ...(pollSessionId ? { pollSessionId } : {}), ...(sessionTexts ? { sessionTexts } : {}),
        ...(literals && literals.length === calls.length ? { literals } : {}) });
    } else if (record.type === 'response_item' && (payload.type === 'custom_tool_call_output' && state.cells.has(clean(payload.call_id))
      || payload.type === 'function_call_output' && state.waits && state.waits.has(clean(payload.call_id)))) {
      // A cell's result, either its own output or (for a cell still running at its yield) the output
      // of the `wait {cell_id}` call that continued it.
      const callId = payload.type === 'custom_tool_call_output' ? clean(payload.call_id) : state.waits.get(clean(payload.call_id));
      if (payload.type === 'function_call_output') state.waits.delete(clean(payload.call_id));
      const cell = state.cells.get(callId);
      if (!cell) continue;
      const text = outputText(payload.output);
      const stillRunning = /Script running with cell ID (\S+)/.exec(text);
      if (stillRunning) { state.cellIds.set(stillRunning[1], callId); continue; }
      state.cells.delete(callId);
      for (const [cellId, owner] of state.cellIds) if (owner === callId) state.cellIds.delete(cellId);
      if (at == null) { events.push({ name: 'CensusGap', body: { call_id: callId, reason: 'untimed-cell-output' } }); continue; }
      const objects = jsonObjectsIn(text);
      if (cell.pollSessionId) {
        const result = objects.length === 1 ? objects[0] : null;
        if (result && Number.isInteger(result.exit_code) && typeof result.chunk_id === 'string'
          && finite(result.wall_time_seconds) && typeof result.output === 'string'
          && (!Object.hasOwn(result, 'session_id') || sessionIdOf(result.session_id) === cell.pollSessionId)
          && cell.startedMs != null && at >= cell.startedMs && !state.exited.has(cell.pollSessionId)) {
          noteExit(cell.pollSessionId, at);
          events.push({ name: 'NativeExit', body: { id: cell.pollSessionId, ended_ms: at, exit_code: result.exit_code,
            status: 'exited', duration_ms: null, command: '', item_id: '', source_sha256: sourceSha } });
        }
        continue;
      }
      const results = objects.filter((o) => 'session_id' in o || 'exit_code' in o);
      const running = [];
      for (const result of results) {
        const id = sessionIdOf(result.session_id);
        if (!id) continue;
        if (Number.isInteger(result.exit_code)) { noteExit(id, at); events.push({ name: 'NativeExit', body: { id, ended_ms: at, exit_code: result.exit_code, status: 'exited', duration_ms: null, command: '', item_id: '', source_sha256: sourceSha } }); }
        else if (!running.includes(id)) running.push(id);
      }
      const candidates = Math.max(0, cell.calls.length - cell.completions);
      // Ids the cell printed under its own keys, in JSON or as plain-text parts, or bare where its own source says
      // so, count only up to the number of launches still open.
      if (running.length < candidates) for (const id of printedSessionIds(objects)) if (!running.includes(id) && running.length < candidates) running.push(id);
      if (running.length < candidates) for (const id of printedTextSessionIds(payload.output)) if (!running.includes(id) && running.length < candidates) running.push(id);
      if (running.length < candidates && cell.sessionTexts) for (const id of sourceTextSessionIds(cell.sessionTexts, payload.output)) if (!running.includes(id) && running.length < candidates) running.push(id);
      // A session that already exited during this cell (its exit precedes the cell's output) is no job.
      for (let i = running.length - 1; i >= 0; i -= 1) if (exitedSince(running[i], cell.startedMs)) running.splice(i, 1);
      // A cell launches at most its own unfinished exec_command calls; a surplus id is a re-sighting
      // (e.g. a write_stdin poll printing an older session): drop exited, then already-known ids.
      for (const drop of [(id) => state.exited.has(id), (id) => state.known.has(id)]) {
        for (let i = running.length - 1; i >= 0 && running.length > candidates; i -= 1) if (drop(running[i])) running.splice(i, 1);
      }
      const accounted = results.length >= cell.calls.length || candidates === 0 || running.length >= candidates;
      // A cell that made no session id visible: its still-running literal calls are jobs known by their command (LAUNCH),
      // launched at this output and named by the cell's call_id and the call's index.
      const commandJobs = !accounted && !running.length ? runningCellCalls(cell, text, candidates, ownTurn) : null;
      for (const call of commandJobs || []) {
        const jobId = `${callId}#${call.index}`;
        state.cellJobs.push({ id: jobId, cmd: call.cmd, turn_id: cell.turnId, started_ms: at });
        events.push({ name: 'NativeLaunch', body: { id: jobId, started_ms: at, command: call.cmd, cwd: call.workdir,
          turn_id: cell.turnId, call_id: callId, launch: 'code-mode-exec', source_sha256: sourceSha } });
      }
      while (state.cellJobs.length > 4096) state.cellJobs.shift();
      if (!accounted && !commandJobs) {
        // Unaccounted launches: the cell's calls minus the ones that finished inside it (by exact
        // command where the cell completed them) minus the launches it did make visible.
        const pending = cell.calls.map((c) => c.cmd).filter((cmd, i, all) => !cell.finished.includes(cmd) || all.indexOf(cmd) !== i);
        state.gaps.push({ call_id: callId, cmds: pending.slice(0, Math.max(0, candidates - running.length)),
          turn_id: cell.turnId, started_ms: cell.startedMs, completed_ms: at, calls: cell.calls.map(c => ({ cmd: c.cmd, cwd: c.workdir })) });
        events.push({ name: 'CensusGap', body: { call_id: callId, reason: 'exec-results-not-visible', calls: cell.calls.length, completions: cell.completions, visible: running.length } });
      }
      for (const id of running) { state.known.add(id); if (!state.launchTimes.has(id)) state.launchTimes.set(id, at); }
      const only = running.length === 1 && candidates === 1 && cell.calls.length === 1 ? cell.calls[0] : null;
      for (const id of running) {
        events.push({ name: 'NativeLaunch', body: { id, started_ms: at, command: only ? only.cmd : '', cwd: only ? only.workdir : '',
          turn_id: cell.turnId, call_id: callId, launch: 'code-mode-exec', source_sha256: sourceSha } });
      }
    } else if (record.type === 'response_item' && payload.type === 'function_call' && payload.name === 'wait') {
      let args = {};
      try { args = typeof payload.arguments === 'string' ? JSON.parse(payload.arguments) : (payload.arguments || {}); } catch { args = {}; }
      const owner = state.cellIds.get(String(args.cell_id || ''));
      if (owner) state.waits.set(clean(payload.call_id), owner);
    } else if (record.type === 'response_item' && payload.type === 'function_call' && (payload.name === 'exec_command' || payload.name === 'write_stdin')) {
      let args = {};
      try { args = typeof payload.arguments === 'string' ? JSON.parse(payload.arguments) : (payload.arguments || {}); } catch { args = {}; }
      state.calls.set(clean(payload.call_id), { name: payload.name, cmd: typeof args.cmd === 'string' ? args.cmd : '', workdir: typeof args.workdir === 'string' ? args.workdir : '',
        sessionId: sessionIdOf(args.session_id), turnId: state.turnId, startedMs: at });
      if (payload.name === 'write_stdin' && sessionIdOf(args.session_id) && typeof args.chars === 'string' && /[\u0003\u001c]/.test(args.chars)) {
        events.push({ name: 'NativeStopRequest', body: { id: sessionIdOf(args.session_id), requested_ms: at, call_id: clean(payload.call_id), signal: 'interrupt', source_sha256: sourceSha } });
      }
    } else if (record.type === 'response_item' && payload.type === 'function_call_output' && state.calls.has(clean(payload.call_id))) {
      const callId = clean(payload.call_id);
      const call = state.calls.get(callId);
      state.calls.delete(callId);
      if (at == null) continue;
      const text = outputText(payload.output);
      const runningId = sessionIdOf((/Process running with session ID (\d+)/.exec(text) || [])[1]);
      const exited = /Process exited with code (-?\d+)/.exec(text);
      if (runningId && !exitedSince(runningId, call.name === 'write_stdin' ? null : call.startedMs)) {
        state.known.add(runningId);
        if (!state.launchTimes.has(runningId)) state.launchTimes.set(runningId, at);
        events.push({ name: 'NativeLaunch', body: { id: runningId, started_ms: at, command: call.name === 'exec_command' ? call.cmd : '',
          cwd: call.name === 'exec_command' ? call.workdir : '', turn_id: call.turnId, call_id: callId, launch: call.name, source_sha256: sourceSha } });
      } else if (exited && call.sessionId) {
        noteExit(call.sessionId, at);
        events.push({ name: 'NativeExit', body: { id: call.sessionId, ended_ms: at, exit_code: Number(exited[1]), status: 'exited', duration_ms: null, command: '', item_id: '', source_sha256: sourceSha } });
      }
    }
  }
  return { events, carry: { turnId: state.turnId, cells: [...state.cells], calls: [...state.calls], cellIds: [...state.cellIds], waits: [...state.waits],
    gaps: state.gaps, known: [...state.known].slice(-4096), launchTimes: [...state.launchTimes].slice(-4096), exited: [...state.exited], pluginResolvedItems: state.pluginResolvedItems || [],
    cellJobs: state.cellJobs } };
}


/** Resolve an invisible exec result only from a unique native terminal command in the same cell window.
 * Native commandActions.command avoids guessing how a shell wrapper quotes the original command.
 * Dynamic commands, missing clocks, duplicate candidates and cross-turn/cwd matches remain gaps. */
function resolvePluginCensusGaps(carry, items, observation) {
  if (!carry?.gaps?.length) return { carry, events: [] };
  const gaps = carry.gaps.map(g => ({ ...g, cmds: g.cmds.slice() }));
  const used = new Set(carry.pluginResolvedItems || []), events = [];
  const units = gaps.flatMap(g => g.cmds.map((cmd, index) => ({ g, cmd, index })));
  const matches = unit => items.filter(item => {
    const g = unit.g, calls = (g.calls || []).filter(c => c.cmd === unit.cmd);
    return unit.cmd && calls.length === 1 && calls[0].cwd && item.cwd === calls[0].cwd
      && item.native_turn_id === g.turn_id && finite(g.started_ms) && finite(g.completed_ms)
      && finite(item.native_started_ms) && item.native_started_ms >= g.started_ms && item.native_started_ms <= g.completed_ms
      && ['completed', 'failed', 'interrupted'].includes(item.status)
      && Array.isArray(item.commandActions) && item.commandActions.length === 1 && item.commandActions[0].command === unit.cmd
      && !used.has(item.id);
  });
  const resolved = new Set();
  for (const unit of units) {
    const candidates = matches(unit);
    if (candidates.length !== 1 || units.some(other => other !== unit && matches(other).some(i => i.id === candidates[0].id))) continue;
    used.add(candidates[0].id); resolved.add(unit);
  }
  for (const g of gaps) {
    const before = g.cmds.length;
    g.cmds = g.cmds.filter((_, index) => !units.some(u => u.g === g && u.index === index && resolved.has(u)));
    if (before && !g.cmds.length) events.push({ name: 'CensusGapResolved', body: { call_id: g.call_id,
      ended_ms: observation.observed_at_ms, source_sha256: observation.source_sha256 } });
  }
  return { carry: { ...carry, gaps: gaps.filter(g => g.cmds.length), pluginResolvedItems: [...used].slice(-4096) }, events };
}

/**
 * Child threads a rollout's OWN records name, in order: a SubAgentActivity item (any kind — started,
 * interacted for a re-engaged child, completed) whose stated thread is one of `ownIds`, and the older
 * builds' spawn_agent output agent_id. `spawnCalls` (a Set) carries open spawn call ids across reads.
 * Naming a child proves nothing about membership; the child's own session_meta does (adapter).
 */
function codexChildThreadRefs(records, ownIds, spawnCalls = new Set()) {
  const own = new Set([...(ownIds || [])].map((v) => String(v || '').toLowerCase()).filter(Boolean));
  const out = [];
  const add = (id, agentPath) => { const v = clean(id); if (v && THREAD_ID_RE.test(v) && !own.has(v.toLowerCase())) out.push({ id: v, agent_path: clean(agentPath) }); };
  for (const record of Array.isArray(records) ? records : []) {
    const p = record && record.payload;
    if (!p || typeof p !== 'object') continue;
    // Forked history can carry another thread's spawn call/output as well as its activity items.
    if (p.thread_id != null && !own.has(String(p.thread_id).toLowerCase())) continue;
    if (record.type === 'response_item' && p.type === 'function_call' && p.name === 'spawn_agent') { if (clean(p.call_id)) spawnCalls.add(clean(p.call_id)); continue; }
    if (record.type === 'response_item' && p.type === 'function_call_output' && spawnCalls.has(clean(p.call_id))) {
      spawnCalls.delete(clean(p.call_id));
      add(codexAgentIdFromSpawnOutput(p), '');
      continue;
    }
    if (p.type === 'item_completed' && p.item && p.item.type === 'SubAgentActivity') {
      if (p.thread_id != null && !own.has(String(p.thread_id).toLowerCase())) continue;
      add(p.item.agent_thread_id, p.item.agent_path);
    }
  }
  return out;
}

/**
 * Pure reducer. State: { identity:{session_id, source_host}, tasks:[...], ended:[...], gaps }.
 * Events: NativeLaunch / NativeExit / CensusGap (from the scanner), ProducerObservation
 * { alive:boolean, pids:[...] }, SourceUnavailable.
 */
function reduceCodexBackgroundTasks(state, event = {}, options = {}) {
  const identity = { session_id: clean(options.identity && options.identity.session_id), source_host: clean(options.identity && options.identity.source_host) };
  const at = options.nowMs;
  const empty = { identity, tasks: [], ended: [], gaps: 0 };
  if (!identity.session_id || !finite(at)) return state || empty;
  // A new census for this task (different thread/rollout, or a replaced file) starts empty.
  if (event.name === 'SourceReset') return empty;
  if (state && (state.identity.session_id !== identity.session_id || state.identity.source_host !== identity.source_host)) return state;
  const tasks = new Map((state ? state.tasks : []).map((t) => [t.id, { ...t }]));
  const ended = (state ? state.ended : []).slice();
  let gaps = state ? state.gaps : 0;
  const result = () => ({ identity, tasks: [...tasks.values()].slice(-MAX_TASKS), ended: ended.slice(-1000), gaps });
  const body = event.body && typeof event.body === 'object' ? event.body : {};
  // The scanner admits only native numeric session ids; replay of a sanitized recording carries the
  // same ids pseudonymized, so the reducer accepts any bounded non-empty id string (review B3).
  const idOf = (value) => (typeof value === 'string' && value.trim() && value.length <= 128 ? value.trim() : sessionIdOf(value));
  if (event.name === 'NativeLaunch') {
    const id = idOf(body.id);
    if (!id || !finite(body.started_ms)) return result();
    if (ended.some((e) => e.id === id && e.ended_ms >= body.started_ms)) return result();
    const old = tasks.get(id);
    if (old) {
      // A later output naming the same live session is not a new launch: keep the first launch's
      // clock and identity, only filling a command the first sighting could not attribute.
      if (!old.command && clean(body.command)) tasks.set(id, { ...old, command: clean(body.command), cwd: old.cwd || clean(body.cwd) });
      return result();
    }
    tasks.set(id, { id, kind: 'shell', command: clean(body.command), description: '', cwd: clean(body.cwd), ...identity,
      started_ms: body.started_ms, observed_ms: at, confirmed_ms: null, source: SOURCE, source_status: 'historical',
      observation_state: 'last_observed', confirmed_running: false, launch: clean(body.launch), launch_turn_id: clean(body.turn_id),
      launch_call_id: clean(body.call_id), launch_sha256: clean(body.source_sha256),
      // A job a sub-agent launched names that child (its thread id, the same id as its lane).
      ...(clean(body.agent_id) ? { agent_id: clean(body.agent_id), agent_path: clean(body.agent_path), native_session_id: clean(body.native_session_id) } : {}) });
  } else if (event.name === 'NativeStopRequest') {
    const id = idOf(body.id);
    const old = id && tasks.get(id);
    if (old && finite(body.requested_ms) && body.requested_ms >= old.started_ms) tasks.set(id, { ...old, stop_requested_ms: body.requested_ms, stop_call_id: clean(body.call_id) });
  } else if (event.name === 'NativeExit') {
    const id = idOf(body.id);
    if (!id || !finite(body.ended_ms)) return result();
    const old = tasks.get(id);
    if (old && old.started_ms <= body.ended_ms) tasks.delete(id);
    if (!ended.some((e) => e.id === id && e.source_sha256 === body.source_sha256)) {
      ended.push({ id, ended_ms: body.ended_ms, exit_code: Number.isInteger(body.exit_code) ? body.exit_code : null, status: clean(body.status),
        duration_ms: finite(body.duration_ms) ? body.duration_ms : null, command: clean(body.command) || (old ? old.command : ''), source_sha256: clean(body.source_sha256),
        ...(old && finite(old.stop_requested_ms) && old.stop_requested_ms <= body.ended_ms ? { stop_requested_ms: old.stop_requested_ms } : {}) });
    }
  } else if (event.name === 'CensusGap') {
    gaps += 1;
  } else if (event.name === 'CensusGapResolved') {
    gaps = Math.max(0, gaps - 1);
  } else if (event.name === 'ProducerObservation') {
    // A holder that started after the launch is a later app-server that re-opened this rollout: it
    // did not launch the job and will not write its exit (review B4). An observation speaks only for
    // the rollout it read: the root's (no agent_id) or one child's (agent_id).
    const scope = clean(body.agent_id);
    for (const [id, task] of tasks) {
      if ((task.agent_id || '') !== scope) continue;
      if (body.alive === true && finite(body.holder_started_ms) && body.holder_started_ms <= task.started_ms) tasks.set(id, { ...task, observed_ms: at, confirmed_ms: at, source_status: 'available', observation_state: 'confirmed_running', confirmed_running: true, producer_confirmed: true });
      else tasks.set(id, { ...task, observed_ms: at, source_status: body.alive === false ? 'historical' : 'unavailable', observation_state: 'last_observed', confirmed_running: false, producer_confirmed: false });
    }
  } else if (event.name === 'PluginObservation') {
    const active = Array.isArray(body.active_ids) ? new Set(body.active_ids) : new Set();
    const scope=clean(body.agent_id);
    // A qualified child history speaks only for that child's independently launched jobs.
    for (const [id, task] of tasks) {
      if ((task.agent_id||'')!==scope) continue;
      const confirmed = body.available === true && active.has(id) && finite(body.holder_started_ms) && body.holder_started_ms <= task.started_ms;
      tasks.set(id, { ...task, observed_ms: at, confirmed_ms: confirmed ? at : task.confirmed_ms,
        source: confirmed ? 'codex-plugin-ipc' : task.source, source_status: confirmed ? 'available' : 'unavailable',
        observation_state: confirmed ? 'confirmed_running' : 'last_observed', confirmed_running: confirmed,
        producer_confirmed: confirmed });
    }
  } else if (event.name === 'SourceUnavailable') {
    const scope=clean(body.agent_id);
    for (const [id, task] of tasks) if(!scope||task.agent_id===scope)tasks.set(id, { ...task, source_status: 'unavailable', observation_state: 'last_observed', confirmed_running: false,
      ...(scope?{producer_confirmed:false}:{}) });
  }
  return result();
}

function snapshotCodexBackgroundTasks(state, nowMs, options = {}) {
  const freshnessMs = finite(options.freshnessMs) ? options.freshnessMs : FRESHNESS_MS;
  return (state ? state.tasks : []).map((task) => {
    const stale = task.confirmed_running && (nowMs < task.confirmed_ms || nowMs - task.confirmed_ms > freshnessMs);
    return { ...task, ...(stale ? { confirmed_running: false, observation_state: 'last_observed', source_status: 'stale' } : {}) };
  }).sort((a, b) => a.started_ms - b.started_ms || a.id.localeCompare(b.id));
}

// hold-v2 cancellation (docs/MAINTENANCE.md "Cancellation": background work left behind shows only in the indicator):
// on Codex CLI and Codex Desktop, local and SSH, a cancelled turn's binding keeps its census, so a job that survives the
// Stop (an interrupted yielded unified-exec session keeps running: D03, C02, C11) stays counted beside Cancelled. The
// other census platforms keep their own rule until their surfaces are refreshed under hold-v2.
const CANCELLED_CENSUS_PLATFORMS = Object.freeze(['codex', 'codex-desktop']);
const censusClosedByCancel = (wt, platformId) => !!wt.clear_cancelled && !CANCELLED_CENSUS_PLATFORMS.includes(platformId);

function isCodexBackgroundWatch(wt, platformId) {
  if (!wt || wt.kind !== 'ide_agent' || wt.provider !== 'codex' || wt.execution_mode === 'cloud') return false;
  if (!CODEX_BACKGROUND_PLATFORMS.includes(platformId)) return false;
  if (wt.stream_optin === false || censusClosedByCancel(wt, platformId)) return false;
  return (!wt.source || wt.source === 'local') && !wt.host && !wt.remote_host && clean(wt.session_id) && clean(wt.transcript_path);
}

function isCodexCensusWatch(wt, platformId) { return !!isCodexBackgroundWatch(wt, platformId); }


/** Start times (epoch ms, 1 s resolution) of `pids`, from ps lstart; null when unavailable. */
function processStartTimes(pids, { timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    if (!pids.length) { resolve(new Map()); return; }
    execFile('ps', ['-o', 'pid=,lstart=', '-p', pids.join(',')], { timeout: timeoutMs, maxBuffer: 1 << 20, env: { ...process.env, LC_ALL: 'C' } }, (err, stdout) => {
      if (err && !String(stdout || '').trim()) { resolve(null); return; }
      const out = new Map();
      for (const line of String(stdout || '').split('\n')) {
        const m = /^\s*(\d+)\s+\w{3}\s+(\w{3})\s+(\d+)\s+(\d+:\d+:\d+)\s+(\d{4})/.exec(line);
        if (!m) continue;
        const ms = Date.parse(`${m[2]} ${m[3]} ${m[5]} ${m[4]}`);
        if (Number.isFinite(ms)) out.set(Number(m[1]), ms);
      }
      resolve(out);
    });
  });
}

/** Pids of processes holding `file` open, with their command names (lsof -F pc). */
function lsofHolders(file, { timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    execFile('lsof', ['-F', 'pc', '--', file], { timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout) => {
      // lsof exits 1 when nobody holds the file: that is a valid "no holder" observation.
      if (err && !(err.code === 1 && !String(stdout || '').trim())) { resolve(null); return; }
      const holders = [];
      let pid = null;
      for (const line of String(stdout || '').split('\n')) {
        if (line[0] === 'p') pid = Number(line.slice(1));
        else if (line[0] === 'c' && Number.isSafeInteger(pid)) holders.push({ pid, command: line.slice(1) });
      }
      resolve(holders);
    });
  });
}

function createCodexBackgroundTaskAdapter(options = {}) {
  const states = new Map();
  const flights = new Set();
  let closed = false;
  const now = options.now || Date.now;
  const homeDir = options.homeDir || os.homedir();
  const ttl = Number.isFinite(options.ttlMs) ? options.ttlMs : 2500;
  const platformOf = options.platformIdForWatch || (() => '');
  const holdersOf = options.readHolders || lsofHolders;
  const startsOf = options.readStartTimes || processStartTimes;
  const pluginSource = options.pluginSource || createCodexPluginBackgroundSource({ homeDir, now, questionRecordingObserver:options.questionRecordingObserver,
    onNativeSource: payload => { try { options.onNativeSource?.(payload); } catch {} },
    onQuestionInterruption: (id,scope,receipt,consume) => questionInterruption(id,scope,receipt,consume),
    onUnavailable: (id, key, reason, agentId) => { const s = states.get(id); if (s && (s.pluginKey === key || agentId&&s.children.get(agentId)?.pluginKey===key)) {
      s.status = 'unavailable'; s.statusAt = now(); emit(s, { name: 'SourceUnavailable', body: { ...s.owner,...(agentId?{agent_id:agentId}:{}) } });
    } },
  });
  function questionInterruption(id,scope,receipt,consume) {
    let consumed = false, facts = null;
    const consumeObserved = (value,owner,commit) => {
      const result=consume(value,owner,(fact,current)=>{facts={...fact};return commit(fact,current);});
      if(result===true)consumed=true;return result;
    };
    try { options.onQuestionInterruption?.(id,scope,receipt,consumeObserved); } catch {}
    // Observation only. Never serialize a private receipt or use this as input authority.
    try { options.onNativeSource?.({task_id:id,source_kind:require('./codex_plugin_question_interruption').KIND,
      phase:consumed?'consumed':'refused',...(facts||{}),native_authority:false,mapper_supported:false}); } catch {}
    require('./codex_plugin_question_source_recording').outcome(receipt,consumed);
    return consumed;
  }
  // The census belongs to the thread's rollout, not to one link: a re-arm (new linked_at) or a surface
  // label change keeps it; a different thread, rollout or host starts a new one (Q3, 2026-10-10).
  const binding = (w) => JSON.stringify([w.kind, w.provider, w.source || 'local', w.host || '', w.remote_host || '', clean(w.session_id), clean(w.transcript_path)]);
  function valid(w) {
    return !closed && isCodexBackgroundWatch(w, platformOf(w));
  }
  function emit(s, event) {
    const reducerOptions = { identity: s.owner, nowMs: now() };
    s.data = freeze(reduceCodexBackgroundTasks(s.data, event, reducerOptions));
    try { options.onObservation && options.onObservation({ task_id: s.id, event: freeze(event), options: freeze(reducerOptions), output: s.data }); } catch { /* capture never changes product behavior */ }
  }
  function dropPluginSources(id){pluginSource.drop(id);}
  function remove(id) { dropPluginSources(id); states.delete(id); }
  function fresh(id, w) {
    const owner = { session_id: clean(w.session_id), source_host: '' };
    return { id, key: binding(w), owner, path: clean(w.transcript_path), remote: false, host: '', data: freeze({ identity: owner, tasks: [], ended: [], gaps: 0 }), offset: 0, carry: null,
      partialLine: '', fileId: null, last: -Infinity, producerAt: -Infinity, pending: false, status: 'pending', statusAt: null, complete: false,
      meta: null, exitSeen: false, turns: new Set(), spawnCalls: new Set(), children: new Map(), childOverflow: false };
  }
  function childRollout(id, agentPath) {
    return { id, agentPath, path: '', resolved: '', offset: 0, carry: null, partialLine: '', fileId: null, meta: null, exitSeen: false,
      verified: false, foreign: false, broken: '', issue: '', turns: new Set(), spawnCalls: new Set(), lookupAt: -Infinity, producerAt: -Infinity };
  }
  function scanLines(s, complete, records) {
    for (const line of complete.split('\n')) {
      if (!s.meta && line.includes('"session_meta"')) { try { const r = JSON.parse(line); if (r.type === 'session_meta') { const p = r.payload || {}; const spawn = p.source && typeof p.source === 'object' ? p.source.subagent?.thread_spawn : null;
        s.meta = { id: String(p.id || ''), cwd: String(p.cwd || ''), source: p.source, native:pluginMetadataFacts(p), originator: String(p.originator || ''), cli_version: String(p.cli_version || ''),
          session_id: String(p.session_id || ''), parent_thread_id: String(clean(p.parent_thread_id) || clean(spawn?.parent_thread_id) || '') }; } } catch { /* malformed */ } }
      if (!s.exitSeen && line.includes('"CommandExecution"') && line.includes('"item_completed"')) s.exitSeen = true;
      // Cheap prefilter: only lines that can carry a launch, an exit or a turn boundary are parsed.
      if (!line || !(line.includes('"custom_tool_call') || line.includes('"function_call') || line.includes('CommandExecution') || line.includes('"task_started"') || line.includes('"SubAgentActivity"'))) continue;
      try { records.push(JSON.parse(line)); } catch { /* a malformed line carries nothing usable */ }
    }
  }
  async function readForward(s, resolved) {
    const st = await fs.promises.stat(resolved);
    const fileId = `${st.dev}:${st.ino}`;
    if (s.fileId && s.fileId !== fileId || st.size < s.offset) return { replaced: true };
    s.fileId = fileId;
    if (st.size > MAX_ROLLOUT_BYTES) return { capped: true };
    const records = [];
    const fh = await fs.promises.open(resolved, 'r');
    let raw = '';
    try {
      while (s.offset < st.size) {
        const len = Math.min(CHUNK_BYTES, st.size - s.offset);
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, s.offset);
        if (!bytesRead) break;
        s.offset += bytesRead;
        const text = s.partialLine + buf.subarray(0, bytesRead).toString('utf8');
        const lastNl = text.lastIndexOf('\n');
        s.partialLine = lastNl < 0 ? text : text.slice(lastNl + 1);
        const complete = lastNl < 0 ? '' : text.slice(0, lastNl + 1);
        raw += complete.length <= 65536 ? complete : '';
        scanLines(s, complete, records);
      }
    } finally { await fh.close(); }
    return { records, size: st.size, raw_sample_sha256: sha(raw) };
  }
  const idleBinding = (w, resolved) => JSON.stringify([binding(w), w.linked_at || '', resolved]);
  function quietCensus(s) {
    const open = (c) => !!(c.partialLine || c.carry?.cells?.length || c.carry?.calls?.length || c.carry?.waits?.length || c.carry?.gaps?.length);
    return s.complete && s.data.tasks.length === 0 && s.data.gaps === 0 && !open(s) && !childIssue(s)
      && ![...s.children.values()].some((c) => !c.foreign && open(c));
  }
  function idleProofMatches(s, w, resolved, size) {
    return s.idleZero && s.idleZero.key === idleBinding(w, resolved) && s.idleZero.file_id === s.fileId
      && s.idleZero.size === size && s.idleZero.offset === s.offset && quietCensus(s);
  }
  // ---- Sub-agent rollouts (W4): every child the root names, at any depth -----------------------
  // A named child whose rollout is missing, unproven, unreadable, replaced or capped leaves the census
  // incomplete; a child proven to belong to another parent is simply not this root's (excluded).
  function childIssue(s) {
    return s.childOverflow || [...s.children.values()].some((c) => !c.foreign && (c.broken || c.issue));
  }
  function discoverChildren(s, refs, rootIds) {
    for (const ref of refs) {
      const key = ref.id.toLowerCase();
      if (rootIds.has(key)) continue;
      const old = s.children.get(key);
      if (old) { if (!old.agentPath && ref.agent_path) old.agentPath = ref.agent_path; continue; }
      if (s.children.size >= MAX_CHILDREN) { s.childOverflow = true; continue; }
      s.children.set(key, childRollout(ref.id, ref.agent_path));
    }
  }
  /** Read every known child's rollout forward and apply its own launches/exits, attributed to it. */
  async function scanChildren(s, id, w, rootIds) {
    // Map iteration visits children discovered during the walk, so a grandchild a child names is read
    // on the same pass.
    for (const c of s.children.values()) {
      if (c.foreign || c.broken) continue;
      if (!c.path) {
        if (now() >= c.lookupAt && now() - c.lookupAt < CHILD_LOOKUP_MS) continue;
        c.lookupAt = now();
        let found = '';
        try {
          found = findCodexAgentRolloutPath(c.id, homeDir);
        } catch { found = ''; }
        if (states.get(id) !== s) return false;
        if (!found) { c.issue = 'child-rollout-not-found'; continue; }
        c.path = found;
      }
      let read;
      try {
        c.resolved = assertAllowedCodexTranscriptPath(c.path, homeDir);
        read = await readForward(c, c.resolved);
      } catch { c.issue = 'child-rollout-unreadable'; continue; }
      if (states.get(id) !== s) return false;
      if (read.replaced || read.capped) {
        c.broken = read.replaced ? 'child-rollout-replaced' : 'child-rollout-capped';
        if (s.data.tasks.some((t) => t.agent_id === c.id)) emit(s, { name: 'SourceUnavailable', body: s.owner });
        continue;
      }
      if (!c.verified) {
        if (!c.meta) {
          // Nothing complete written yet is pending; complete records without a session_meta are no proof.
          if (read.records.length || c.offset > 0 && !c.partialLine) c.broken = 'child-meta-missing';
          else c.issue = 'child-meta-pending';
          continue;
        }
        const allowed = new Set([...rootIds, ...[...s.children.values()].filter((x) => x.verified).map((x) => x.id.toLowerCase())]);
        const m = c.meta, own = m.id.toLowerCase(), root = m.session_id.toLowerCase();
        if (own !== c.id.toLowerCase() || !(allowed.has(m.parent_thread_id.toLowerCase()) || rootIds.has(root) && root !== own)) { c.foreign = true; continue; }
        c.verified = true;
      }
      // Only the child's own thread: an explicitly foreign thread id (forked or other history) is skipped.
      const own = read.records.filter((r) => { const t = r && r.payload && r.payload.thread_id; return t == null || String(t).toLowerCase() === c.id.toLowerCase(); });
      // Turns the root or another joined rollout started are forked history, never this child's work.
      const foreign = new Set([...s.turns, ...[...s.children.values()].filter((x) => x !== c).flatMap((x) => [...x.turns])]);
      for (const r of own) {
        const turn = r.type === 'event_msg' && r.payload.type === 'task_started' ? clean(r.payload.turn_id) : '';
        if (turn && !foreign.has(turn)) c.turns.add(turn);
      }
      discoverChildren(s, codexChildThreadRefs(own, [c.id], c.spawnCalls), rootIds);
      // A job known only by its command comes only from a cell of a turn the child started (CHILDREN).
      const scanned = codexBackgroundEventsFromRecords(own, c.carry, { exitWriter: writerPersistsExits(c.meta), ownTurn: (turn) => c.turns.has(clean(turn)) });
      c.carry = scanned.carry;
      const childEvents = [], applied = [];
      for (const event of scanned.events) {
        const body = event.body;
        if (event.name === 'NativeLaunch') {
          if (!c.turns.has(clean(body.turn_id))) continue;
          // native_session_id is the unified-exec session id; a job known only by its command has none.
          childEvents.push({ name: event.name, body: { ...body, id: `${c.id}:${body.id}`, native_session_id: sessionIdOf(body.id), agent_id: c.id, agent_path: c.agentPath } });
        } else if (event.name === 'NativeExit' || event.name === 'NativeStopRequest') {
          childEvents.push({ name: event.name, body: { ...body, id: `${c.id}:${body.id}` } });
        } else if (event.name === 'CensusGap') {
          const gap = (c.carry.gaps || []).find((g) => g.call_id === body.call_id);
          if (gap && !c.turns.has(gap.turn_id)) { c.carry.gaps = c.carry.gaps.filter((g) => g !== gap); continue; }
          childEvents.push({ name: event.name, body: { ...body, agent_id: c.id } });
        } else childEvents.push({ name: event.name, body: { ...body, agent_id: c.id } });
      }
      for (const event of childEvents) {
        // As for the root: only exits/stops of a job this census saw launch (this batch included) apply.
        if ((event.name === 'NativeExit' || event.name === 'NativeStopRequest') && !s.data.tasks.some((t) => t.id === event.body.id)) continue;
        const before = s.data.tasks.length;
        emit(s, event);
        applied.push(event);
        if (event.name === 'NativeLaunch' && s.data.tasks.length > before) c.producerAt = -Infinity;
      }
      c.issue = '';
      try { options.onNativeSource && options.onNativeSource({ task_id: id, watch: { ...w }, path: c.resolved, agent_id: c.id, source_kind: 'codex-child-rollout',
        offset: c.offset, size: read.size, events: applied.length <= 200 ? applied : [], applied_count: applied.length,
        observed_at_ms: now(), source_sha256: sha({ path: c.resolved, offset: c.offset, events: applied }) }); } catch { /* capture only */ }
    }
    return true;
  }
  /** One producer-alive observation for one rollout scope (root: agentId '', or a child). */
  async function observeProducer(s, id, w, scope) {
    const holders = await holdersOf(scope.path);
    if (states.get(id) !== s) return false;
    scope.holder.producerAt = now();
    // The producer is a codex process (lsof command name `codex`; the Desktop app-server, the CLI and
    // the Cursor plugin's bundled binary all report it) holding the rollout open.
    const producers = Array.isArray(holders) ? holders.filter((h) => /^codex\b/i.test(h.command)) : null;
    const starts = !producers || !producers.length ? new Map()
        : await startsOf(producers.map((h) => h.pid));
    if (states.get(id) !== s) return false;
    const known = producers && starts ? producers.map((h) => starts.get(h.pid)).filter(Number.isFinite) : [];
    // A producer that never writes exit records cannot vouch that an unended launch still runs.
    const exitsObservable = scope.holder.exitSeen || writerPersistsExits(scope.holder.meta);
    const observation = { name: 'ProducerObservation', body: { alive: producers == null || starts == null || !exitsObservable ? null : producers.length > 0,
      pids: (producers || []).map((h) => h.pid), holder_started_ms: known.length ? Math.min(...known) : null,
      ...(exitsObservable ? {} : { reason: 'writer-does-not-record-exits' }), ...(scope.agentId ? { agent_id: scope.agentId } : {}) } };
    try { options.onNativeSource && options.onNativeSource({ task_id: id, watch: { ...w }, path: scope.path, holders, observed_at_ms: now(), source_kind: 'codex-rollout-producer',
      ...(scope.agentId ? { agent_id: scope.agentId } : {}), source_sha256: sha({ holders }) }); } catch { /* capture only */ }
    emit(s, observation);
    if (producers == null) throw Error('producer observation unavailable');
    return true;
  }
  const producerDue = (holder) => now() - holder.producerAt >= PRODUCER_CHECK_MS || now() < holder.producerAt;
  /** Producer checks for every child rollout that has listed jobs. */
  async function observeChildProducers(s, id, w) {
    for (const c of s.children.values()) {
      if (c.foreign || c.broken || !c.resolved || !s.data.tasks.some((t) => t.agent_id === c.id) || !producerDue(c)) continue;
      if (!await observeProducer(s, id, w, { path: c.resolved, holder: c, agentId: c.id })) return false;
    }
    return true;
  }
  function childPluginContext(s,c,resolved) {
    const root=s.meta?.native,meta=c.meta?.native;
    if(!root||!meta||!c.verified||c.foreign||c.broken)return null;
    const ancestors=[],seen=new Set([c.id]);let parent=c.meta.parent_thread_id;
    while(parent&&parent!==root.id){const p=s.children.get(parent.toLowerCase());
      if(!p?.verified||p.foreign||p.broken||!p.meta?.native||!p.resolved||seen.has(p.id)||ancestors.length>=MAX_CHILDREN)return null;
      seen.add(p.id);ancestors.unshift({path:p.resolved,meta:p.meta.native});parent=p.meta.parent_thread_id;
    }
    if(parent!==root.id)return null;
    return {rootPath:resolved,rootMeta:root,ancestors,path:c.resolved,meta};
  }
  const pluginSourceForLocal=pluginSource;
  function childLeasesAvailable(s,w){const pluginSource=pluginSourceForLocal;return typeof pluginSource.childAvailable!=='function'||![...s.children.values()].some(c=>c.pluginContext
    &&s.data.tasks.some(t=>t.agent_id===c.id)&&!pluginSource.childAvailable(s.id,w,c.pluginContext));}
  function stateWithChildLeaseLoss(s,w){const pluginSource=pluginSourceForLocal;let data=s.data;if(typeof pluginSource.childAvailable!=='function')return data;
    for(const c of s.children.values())if(c.pluginContext&&data.tasks.some(t=>t.agent_id===c.id)&&!pluginSource.childAvailable(s.id,w,c.pluginContext))
      data=reduceCodexBackgroundTasks(data,{name:'SourceUnavailable',body:{agent_id:c.id}},{identity:s.owner,nowMs:now()});return data;}
  /** Optional exact child IPC; no child UI is opened and an unregistered owner stays unknown. */
  async function observePluginChildren(s,id,w,resolved) {
    const pluginSource=pluginSourceForLocal;
    if(typeof pluginSource.readChild!=='function')return observeChildProducers(s,id,w);
    const active=[];
    for(const c of s.children.values()){
      if(s.data.tasks.some(t=>t.agent_id===c.id)&&c.verified&&!c.foreign&&!c.broken)active.push(c);
      else {c.pluginKey=null;c.pluginContext=null;pluginSource.dropChild?.(id,c.id);}
    }
    const selected=active.slice(0,MAX_CHILD_SOURCES);
    for(const c of active.slice(MAX_CHILD_SOURCES)){c.pluginKey=null;c.pluginContext=null;pluginSource.dropChild?.(id,c.id);
      emit(s,{name:'PluginObservation',body:{agent_id:c.id,available:false,active_ids:[]}});}
    await Promise.all(selected.map(async c=>{
      const context=childPluginContext(s,c,resolved);c.pluginContext=context;
      const observation=context?await pluginSource.readChild(id,w,context):{available:false};
      if(states.get(id)!==s||closed)return;
      if(!observation.available){emit(s,{name:'PluginObservation',body:{agent_id:c.id,available:false,active_ids:[]}});return;}
      c.pluginKey=observation.binding_key;
      const items=new Map(observation.items.map(i=>[String(i.processId),i]));let joined=true;const running=[];
      for(const job of s.data.tasks.slice().filter(t=>t.agent_id===c.id)){
        const item=items.get(job.native_session_id);
        if(!item||item.native_turn_id!==job.launch_turn_id||observation.holder_started_ms>job.started_ms
          ||(job.command&&item.command!==job.command&&!(Array.isArray(item.commandActions)&&item.commandActions.length===1
            &&item.commandActions[0]?.command===job.command))||(job.cwd&&item.cwd!==job.cwd)){joined=false;continue;}
        if(item.status==='inProgress')running.push(job.id);
        else if(['completed','failed','interrupted'].includes(item.status))emit(s,{name:'NativeExit',body:{id:job.id,agent_id:c.id,
          ended_ms:observation.observed_at_ms,exit_code:Number.isInteger(item.exitCode)?item.exitCode:null,status:item.status,
          duration_ms:item.durationMs,command:item.command,item_id:item.id,source_clock_basis:'plugin-ipc-observation-clock',source_sha256:observation.source_sha256}});
        else joined=false;
      }
      emit(s,{name:'PluginObservation',body:{agent_id:c.id,available:joined,active_ids:running,
        holder_started_ms:observation.holder_started_ms,revision:observation.revision,source_sha256:observation.source_sha256}});
      if(!s.data.tasks.some(t=>t.agent_id===c.id)){c.pluginKey=null;c.pluginContext=null;pluginSource.dropChild?.(id,c.id);}
    }));
    return states.get(id)===s&&!closed;
  }
  async function pumpOnce(taskId, w, suppliedQuestionScope) {
    const id = String(taskId || '');
    if (!id || !valid(w)) { remove(id); return false; }
    let s = states.get(id);
    if (!s || s.key !== binding(w)) {
      const replaced = !!s;
      if (s) dropPluginSources(id);
      s = fresh(id, w); states.set(id, s); while (states.size > 100) remove(states.keys().next().value);
      // A recording replays every reducer input in order; a new census must say so explicitly.
      if (replaced) emit(s, { name: 'SourceReset', body: { reason: 'binding-changed' } });
    }
    if (s.pending || now() - s.last < ttl) return false;
    s.last = now();
    s.pending = true;
    try {
      let resolved;
      try { resolved = assertAllowedCodexTranscriptPath(s.path, homeDir); } catch { throw Error('rollout path refused'); }
      const read = await readForward(s, resolved);
      if (states.get(id) !== s) return false;
      if (read.replaced) { dropPluginSources(id); states.set(id, fresh(id, w)); s = states.get(id); s.status = 'unavailable'; s.statusAt = now();
        emit(s, { name: 'SourceReset', body: { reason: 'rollout-replaced' } }); emit(s, { name: 'SourceUnavailable', body: s.owner }); return false; }
      if (read.capped) throw Error('rollout exceeds census cap');
      // The Cursor plugin's codex_vscode writes no exits, so its unprinted launches stay gaps for its own IPC source.
      const scanned = codexBackgroundEventsFromRecords(read.records, s.carry, { exitWriter: writerPersistsExits(s.meta) });
      s.carry = scanned.carry;
      // Every finished command writes a CommandExecution exit; only exits that close a job this census
      // saw launch change state, so ordinary foreground commands never enter the reducer or a trace.
      const applied = [];
      for (const event of scanned.events) {
        if ((event.name === 'NativeExit' || event.name === 'NativeStopRequest') && !s.data.tasks.some((t) => t.id === event.body.id)) continue;
        const before = s.data.tasks.length;
        emit(s, event);
        applied.push(event);
        // A newly applied launch is confirmed (or not) on this pass, not up to 10 s later.
        if (event.name === 'NativeLaunch' && s.data.tasks.length > before) s.producerAt = -Infinity;
      }
      s.complete = true;
      try { options.onNativeSource && options.onNativeSource({ task_id: id, watch: { ...w }, path: resolved, offset: s.offset, size: read.size,
        events: applied.length <= 200 ? applied : [], applied_count: applied.length, scanned_count: scanned.events.length,
        observed_at_ms: now(), source_sha256: sha({ path: resolved, offset: s.offset, events: applied }) }); } catch { /* capture only */ }
      // Sub-agent rollouts (W4): the children the root's own records name, then theirs, recursively.
      const rootIds = new Set(codexWatchParentThreadIds(w).map((v) => v.toLowerCase()));
      for (const r of read.records) if (r.type === 'event_msg' && r.payload?.type === 'task_started' && clean(r.payload.turn_id)) s.turns.add(clean(r.payload.turn_id));
      discoverChildren(s, codexChildThreadRefs(read.records, rootIds, s.spawnCalls), rootIds);
      if (!await scanChildren(s, id, w, rootIds)) return false;
      const childJobsConfirmed = () => s.data.tasks.every((t) => !t.agent_id || t.producer_confirmed === true);
      const pluginRoute = w.surface === 'plugin' && s.meta?.originator === 'codex_vscode' && s.meta.cli_version === PLUGIN_VERSION;
      if (pluginRoute) {
        const activePluginSource=pluginSource;s.activePluginSource=activePluginSource;
        if (idleProofMatches(s, w, resolved, read.size)) {
          s.status = 'available'; s.statusAt = now(); return true;
        }
        s.idleZero = null;
        s.pluginPath = resolved;
        s.pluginKey = JSON.stringify([w.session_id, resolved, w.linked_at || '', w.stream_optin !== false]);
        const capturedScope = suppliedQuestionScope || options.captureQuestionScope?.(id,w) || null;
        const recordingScope = require('./watch_tracker').codexPluginQuestionAcquisitionContext(capturedScope) ? capturedScope : null;
        const questionScope = recordingScope ? null : capturedScope;
        const observation = await activePluginSource.read(id, w, { path: resolved, meta: s.meta, questionScope, ...(recordingScope?{recordingScope}:{}) });
        if (states.get(id) !== s || closed) return false;
        if (!observation.available) { s.status = 'unavailable'; s.statusAt = now(); emit(s, { name: 'SourceUnavailable', body: s.owner }); return false; }
        const resolvedGaps = resolvePluginCensusGaps(s.carry, observation.items, observation);
        s.carry = resolvedGaps.carry;
        for (const event of resolvedGaps.events) emit(s, event);
        const items = new Map(observation.items.map(item => [String(item.processId), item]));
        let joined = true; const active = [];
        for (const job of s.data.tasks.slice()) {
          if (job.agent_id) continue; // a child's job is judged by its own rollout (below)
          const item = items.get(job.id);
          if (!item || item.native_turn_id !== job.launch_turn_id || observation.holder_started_ms > job.started_ms) { joined = false; continue; }
          if (item.status === 'inProgress') active.push(job.id);
          else if (['completed', 'failed', 'interrupted'].includes(item.status)) emit(s, { name: 'NativeExit', body: {
            id: job.id, ended_ms: observation.observed_at_ms, exit_code: Number.isInteger(item.exitCode) ? item.exitCode : null,
            status: item.status, duration_ms: item.durationMs, command: item.command, item_id: item.id,
            source_clock_basis: 'plugin-ipc-observation-clock', source_sha256: observation.source_sha256,
          } });
          else joined = false;
        }
        emit(s, { name: 'PluginObservation', body: { available: joined, active_ids: active,
          holder_started_ms: observation.holder_started_ms, revision: observation.revision, source_sha256: observation.source_sha256 } });
        if (!await observePluginChildren(s, id, w,resolved)) return false;
        s.status = joined && s.data.gaps === 0 && !childIssue(s) && childJobsConfirmed() ? 'available' : 'unavailable'; s.statusAt = now();
        if (s.status === 'available' && observation.native_idle === true && observation.native_idle_turn_id === s.carry?.turnId && quietCensus(s) && typeof activePluginSource.suspend === 'function') {
          s.idleZero = { key: idleBinding(w, resolved), file_id: s.fileId, size: read.size, offset: s.offset,
            native_source_sha256: observation.source_sha256, native_revision: observation.revision, native_idle_observed_at_ms: observation.observed_at_ms };
          s.pluginKey = null;
          try { options.onNativeSource?.({ task_id: id, source_kind: 'codex-plugin-idle-census', source_status: 'available',
            observed_at_ms: now(), path: resolved, watch: { ...w }, proof: { ...s.idleZero } }); } catch {}
          activePluginSource.suspend(id);
        }
        return true;
      }
      const open = s.data.tasks.length > 0;
      if (s.data.tasks.some((t) => !t.agent_id) && producerDue(s)) {
        if (!await observeProducer(s, id, w, { path: resolved, holder: s, agentId: '' })) return false;
      }
      if (!await observeChildProducers(s, id, w)) return false;
      s.status = s.data.gaps === 0 && !childIssue(s) && (!open || s.data.tasks.every((t) => t.producer_confirmed === true)) ? 'available' : 'unavailable';
      s.statusAt = now();
      return true;
    } catch {
      if (states.get(id) === s) { s.idleZero = null; s.status = 'unavailable'; s.statusAt = now(); emit(s, { name: 'SourceUnavailable', body: s.owner }); }
      return false;
    } finally { s.pending = false; }
  }
  function getState(taskId, w) {
    const s = states.get(String(taskId || ''));
    if (w && !valid(w)) { remove(String(taskId || '')); return null; }
    if (!s || w && binding(w) !== s.key) return null;
    if (s.idleZero && w && s.idleZero.key !== idleBinding(w, s.pluginPath)) return reduceCodexBackgroundTasks(s.data, { name: 'SourceUnavailable' }, { identity: s.owner, nowMs: now() });
    if (s.pluginKey && w && !(s.activePluginSource||pluginSource).available(s.id, w, s.pluginPath)) return reduceCodexBackgroundTasks(s.data, { name: 'SourceUnavailable' }, { identity: s.owner, nowMs: now() });
    return w?stateWithChildLeaseLoss(s,w):s.data;
  }
  function snapshot(taskId, w) { return snapshotCodexBackgroundTasks(getState(taskId, w), now()); }
  function sourceStatus(taskId, w) {
    const s = states.get(String(taskId || ''));
    if (w && !valid(w)) { remove(String(taskId || '')); return 'unavailable'; }
    if (!s || w && binding(w) !== s.key) return 'unavailable';
    if (s.idleZero && w && s.idleZero.key !== idleBinding(w, s.pluginPath)) return 'unavailable';
    if (s.pluginKey && w && !(s.activePluginSource||pluginSource).available(s.id, w, s.pluginPath)) return 'unavailable';
    if(w&&!childLeasesAvailable(s,w))return 'unavailable';
    if (s.status === 'pending') return 'pending';
    const at = now();
    return finite(s.statusAt) && at >= s.statusAt && at - s.statusAt <= FRESHNESS_MS ? s.status : 'unavailable';
  }
  function pump(taskId, w, questionScope) { const p = pumpOnce(taskId, w, questionScope); flights.add(p); p.finally(() => flights.delete(p)); return p; }
  function drop(taskId) { remove(String(taskId || '')); }
  async function close() { closed = true; await Promise.allSettled([pluginSource.close()]); states.clear(); await Promise.allSettled([...flights]); }
  return { pump, snapshot, getState, sourceStatus, drop, close, _states: states };
}

module.exports = {
  FRESHNESS_MS,
  PRODUCER_CHECK_MS,
  MAX_ROLLOUT_BYTES,
  CODEX_BACKGROUND_PLATFORMS,
  SOURCE,
  jsonObjectsIn,
  codeModeExecCalls,
  codeModeInterrupts,
  codeModeSessionTexts,
  codexBackgroundEventsFromRecords,
  codexChildThreadRefs,
  reduceCodexBackgroundTasks,
  resolvePluginCensusGaps,
  snapshotCodexBackgroundTasks,
  isCodexBackgroundWatch,
  isCodexCensusWatch,
  lsofHolders,
  processStartTimes,
  writerPersistsExits,
  EXIT_RECORD_WRITERS,
  createCodexBackgroundTaskAdapter,
};
