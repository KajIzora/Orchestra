'use strict';

// ChatGPT server conversations (desktop Chat and Work "In the cloud"): the ChatGPT app's own desktop
// log, read only. Measured on ChatGPT.app 26.1013.40934 (bundle com.openai.codex), 2026-10-20/21.
//
// A Chat or Work-cloud conversation lives on OpenAI's servers; nothing local runs it. The app still
// logs, on this Mac, the route it shows for the conversation and how it refreshes it:
//   [electron-message-handler] IAB_LIFECYCLE received browser sidebar owner sync … conversationId=<owner>
//       … ownerRoutePath=/c/<server conversation id>   (or, in a ChatGPT project, /g/<g-p-…>[-slug]/c/<id>,
//       seen live 2026-10-21 for a Work-cloud send with a project selected; the project id is kept)
//     <owner> is `client-new-thread:<uuid>` for the composer that just sent the conversation's
//     first turn; the same route line also repeats whenever a conversation is shown again, so a
//     route is a route witness (this conversation exists and is the window's), not a per-turn send.
//   [browser-session-registry] IAB_LIFECYCLE prepared local Work session route conversationId=local-chatgpt:<L>
//   [electron-message-handler] IAB_LIFECYCLE received browser sidebar owner sync … conversationId=<owner>
//       … ownerRoutePath=/c/local-chatgpt%3A<L>
//     a send from the Work tab prepares a local Work route first; its owner then routes to the server
//     conversation once Work runs in the cloud ("canceled local Work session route" follows, at
//     completion in every 26.1013 probe). Only the Work tab writes `prepared local Work session route`.
//   [electron-message-handler] chatgpt_conversation_refetch_started conversationId=<id> reason=<r> …
//   [electron-message-handler] chatgpt_conversation_refetch_completed asyncStatus=<a> conversationId=<id>
//       currentNodeApplied=<b> mappingSize=<n> reason=<r> …
//     reason=explicit_update is the app's own refetch when the server says the conversation changed
//     (a Work-cloud turn finished; also the Stop path's refetchAfterStop; on 26.1016.62342 also a Chat routing
//     card, GF-CH16; the started line's statusBefore says whether the reply was still streaming). reason=missed_messages and
//     the rest are background reconciles and never a completion. A plain Chat turn on 26.1013 wrote
//     no refetch line at all (probe CH1): its completion comes from the thread catalog
//     (lib/chatgpt_server_conversation_catalog.js).
//   [electron-message-handler] chatgpt_pubsub_conversation_update_received …   (no conversation id)
//   [electron-message-handler] chatgpt_conversation_message_update_applied conversationId=<id> …
//     a server push (26.1013/26.1016 bundle: conversation-update frames on the pubsub socket). The frame
//     line names no conversation; the app then refetches the pushed conversation (explicit_update, within
//     ~2 ms in every observed burst: WC-J, CH-I, WC-N, GF-CH2, GF-CH3 wakes) or, when it is loaded, applies
//     the update in place (`message_update_applied`, with the id). A client turn's own completion refetch
//     follows no push (GF-CH2/GF-CH3 finishes, CH-C/CH-F/CH-J stops).
//   [electron-message-handler] chatgpt_conversation_updates_subscription_mounted|unmounted …
//     the server-update subscription is mounted only while the app shows ChatGPT mode. While it is
//     unmounted (Codex mode) no refetch line and no catalog update arrive at all; on remount the
//     catalog row is backfilled with the true server time. Each window's renderer logs its own line
//     (rendererWebContentsId=<n> … rendererWindowId=<n>), so the state is per window (26.1120.50957, 2026-11-29: window
//     3 unmounted for Codex mode while window 2 stayed in ChatGPT mode; lib/chatgpt_server_conversation_core.js). Route
//     lines name their renderer as originWebContentsId=<n> … windowId=<n> and refetch lines as rendererWebContentsId=<n>
//     … rendererWindowId=<n>: the same webContents/window pairs on all three kinds that day (3/2, 5/3; 1/1 and 19/10 in
//     other runs), one id space, so those facts carry `renderer` (the webContents id, a small integer; absent when the
//     line names none). Closing a ChatGPT-mode window logs no unmount and no other line for its renderer (webContents 5,
//     2026-11-30 00:05Z).
//
// Identity. Only a bare UUID route under /c/ names a server conversation. Codex routes (/local/<id>,
// `?hostId=durable` for Codex Cloud), `local-chatgpt:` Work-local sessions and every other shape are
// never read as one, so this reader cannot admit Work local or Codex Cloud ids.
//
// Files: <root>/YYYY/MM/DD/codex-desktop-<appSession>-<pid>-t<n>-i<n>-<HHMMSS>-<part>.log; only the t0
// tier carries these lines. The app writes a RING of ~10 MB parts and rewrites a part IN PLACE after
// the last one, so a file is re-read from its start when it is a new file under an old name (another
// inode, shorter than what was read, or a different first line); facts are keyed by time, so a
// re-read is harmless.
//
// App identity. `<appSession>` names one RUN of the app (its own lines call it that:
// `browser_use_iab_backend_startup_started appSessionId=<the file name's id> … release=26.1120.50957`) and `<pid>` one
// PROCESS of that run: each process that logs writes its own t0 parts under the run's session id. 26.1106.51428 and
// 26.1111.21308 logged from the main process and a git worker that wrote little (26.1106: 2,632 lines in ten days).
// 26.1120.50957 moved the app-server connection (AppServerConnection, AppServerTransportSshWebsocket,
// host-app-server-manager) out of the main process into a utility process that writes more than the main process does
// (2026-11-29 00:00-13:00Z, one session: main pid 16033 38,480 lines, utility 16108 55,365, git utility 16134 92; both
// utilities are children of the main process). Every line parsed here was written by the main process (all 272 facts
// of those 13 h: 74 routes, 35 local Work routes, 22 prepared and 22 canceled Work routes, 92 refetch lines, 9
// subscription lines, 16 pushes, 2 in-place updates; none in the other two processes' parts), for every window (a
// subscription line names its rendererWindowId). A relaunch starts a new session: three runs, three ids (26.1106,
// 26.1111, 26.1120; the 26.1111 run's last line came 9 s before the 26.1120 run's first). So each fact carries `app`
// (`<appSession>-<pid>`, the process that wrote it) and the app run it belongs to is `appSession(app)`: a restarted app
// is a new session whose subscription state is unknown until it logs one, while another process of the same session
// writing last is still the same app. (Taken for another app on 26.1120, it read `subscription_state_unknown`: live
// on 2026-11-29 the board served Unknown in the middle of Working turns, ten times in nine runs for 2-5 s each, and
// refused twenty link attempts in five Work-cloud runs, seven in a row over 8 s after one send.)

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_ROOT = path.join(os.homedir(), 'Library', 'Logs', 'com.openai.codex');
const LOG_NAME = /^codex-desktop-([0-9a-f-]{36})-(\d+)-t0-i\d+-\d{6}-\d+\.log$/;
// An app identity as the file name states it: `<appSession>-<pid>`.
const APP_IDENTITY = /^([0-9a-f-]{36})-\d+$/;
const LINE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z) \S+ \[([^\]]{1,80})\] (.*)$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OWNER = /^(?:client-new-thread:)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REASON = /^[a-z_]{1,64}$/;
const MAX_AGE_MS = 26 * 60 * 60 * 1000;
const HEAD_BYTES = 256;
const MAX_FILES = 64;
const MAX_FIRST_READ = 32 * 1024 * 1024;
const READ_CHUNK = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const NEEDLES = ['ownerRoutePath=/c/', 'ownerRoutePath=/g/', 'local Work session route', 'chatgpt_conversation_refetch_',
  'chatgpt_conversation_updates_subscription_', 'chatgpt_pubsub_conversation_update_received',
  'chatgpt_conversation_message_update_applied'];

function field(text, key) {
  const match = new RegExp(`(?:^| )${key}=([^ ]*)`).exec(text);
  return match ? match[1] : '';
}

// A ChatGPT project (or GPT) id in a /g/ route: g-p-<32 hex> for a project, else g-<alnum>. The app
// writes /g/<id>-<slug>/c/… and /g/<id>/c/… for the same conversation; the slug is display text and is
// never read.
const GIZMO = /^(g-p-[0-9a-f]{32}|g-[A-Za-z0-9]{6,40})(?:-[a-z0-9-]{1,160})?$/;

/**
 * A conversation route: /c/<uuid> or /c/local-chatgpt:<uuid> (URL-encoded), optionally under a
 * project or GPT, /g/<gizmo>[-slug]/c/…. Returns { id } (a server conversation), { local } (a local
 * Work session) and the gizmo id as `project`, or null for anything else (Codex /local/ routes, /).
 */
function conversationRoute(raw) {
  let route;
  try { route = decodeURIComponent(String(raw || '')); } catch { return null; }
  const scoped = /^\/g\/([^/]{1,240})(\/c\/[^/?#]+)$/.exec(route);
  let project = '';
  if (scoped) {
    const gizmo = GIZMO.exec(scoped[1]);
    if (!gizmo) return null;
    project = gizmo[1];
    route = scoped[2];
  }
  const match = /^\/c\/(local-chatgpt:)?([0-9a-f-]{36})$/.exec(route);
  if (!match || !UUID.test(match[2])) return null;
  return match[1] ? { local: match[2], project } : { id: match[2], project };
}

const ownerOf = value => (OWNER.test(value) ? value : '');
const localOf = value => (/^local-chatgpt:/.test(value) && UUID.test(value.slice(14)) ? value.slice(14) : '');
// The renderer (an Electron webContents id: a small integer) a line names under `key`, as { renderer }, or nothing.
const rendererOf = (message, key) => {
  const value = field(message, key);
  return /^\d{1,6}$/.test(value) ? { renderer: Number(value) } : {};
};

/**
 * Parse one t0 log line into a fact, or null. Only the exact message shapes above are read; quoted
 * free text is removed first so an error message can never supply a key.
 */
function parseChatGptServerLogLine(line) {
  const match = LINE.exec(line);
  if (!match) return null;
  const at = Date.parse(match[1]);
  if (!Number.isFinite(at)) return null;
  const component = match[2];
  const message = match[3].replace(/"(?:[^"\\]|\\.)*"/g, '""');
  if (component === 'electron-message-handler') {
    if (message.startsWith('IAB_LIFECYCLE received browser sidebar owner sync ')) {
      const route = conversationRoute(field(message, 'ownerRoutePath'));
      if (!route) return null;
      const owner = ownerOf(field(message, 'conversationId'));
      const project = route.project ? { project: route.project } : {};
      if (route.id) {
        return { at, kind: 'route', id: route.id, owner, new_thread: owner.startsWith('client-new-thread:'), ...project,
          ...rendererOf(message, 'originWebContentsId') };
      }
      if (route.local && owner) return { at, kind: 'local_route', local: route.local, owner, ...project };
      return null;
    }
    if (message.startsWith('chatgpt_conversation_refetch_started ')
      || message.startsWith('chatgpt_conversation_refetch_completed ')) {
      const id = field(message, 'conversationId');
      const reason = field(message, 'reason');
      if (!UUID.test(id) || !REASON.test(reason)) return null;
      const completed = message.startsWith('chatgpt_conversation_refetch_completed ');
      const fact = { at, kind: completed ? 'refetch_completed' : 'refetch_started', id, reason,
        focused: field(message, 'rendererWindowFocused') === 'true', ...rendererOf(message, 'rendererWebContentsId') };
      // The renderer's stream state when the refetch began: `idle` (nothing streaming: after a Stop, a client-choice
      // card or a finish), `streaming` (a push while the reply streamed, GF-CH5) or `active-tpp-turn` (a Work-cloud
      // turn in flight, GF-WC1's asyncStatus=3 refetch). 73 of the 75 explicit_update starts in the retained logs
      // (2026-10-11..24) read idle; those two are the only others.
      const statusBefore = completed ? '' : field(message, 'statusBefore');
      if (/^[a-z][a-z-]{0,40}$/.test(statusBefore)) fact.status_before = statusBefore;
      if (completed) {
        const asyncStatus = field(message, 'asyncStatus');
        const mapping = Number(field(message, 'mappingSize'));
        Object.assign(fact, { applied: field(message, 'currentNodeApplied') === 'true',
          async_status: /^[A-Za-z0-9_-]{1,32}$/.test(asyncStatus) && asyncStatus !== 'null' ? asyncStatus : '',
          mapping_size: Number.isInteger(mapping) && mapping >= 0 ? mapping : null });
      }
      return fact;
    }
    if (message.startsWith('chatgpt_pubsub_conversation_update_received')) return { at, kind: 'push' };
    if (message.startsWith('chatgpt_conversation_message_update_applied ')) {
      const id = field(message, 'conversationId');
      return UUID.test(id) ? { at, kind: 'update_applied', id } : null;
    }
    if (message.startsWith('chatgpt_conversation_updates_subscription_mounted')
      || message.startsWith('chatgpt_conversation_updates_subscription_unmounted')) {
      return { at, kind: 'subscription', mounted: message.startsWith('chatgpt_conversation_updates_subscription_mounted'),
        ...rendererOf(message, 'rendererWebContentsId') };
    }
    return null;
  }
  if (component === 'browser-session-registry') {
    if (message.startsWith('IAB_LIFECYCLE prepared local Work session route ')) {
      const local = localOf(field(message, 'conversationId'));
      return local ? { at, kind: 'work_prepared', local } : null;
    }
    if (message.startsWith('IAB_LIFECYCLE canceled local Work session route ')) {
      const local = localOf(field(message, 'conversationId'));
      return local ? { at, kind: 'work_canceled', local } : null;
    }
  }
  return null;
}

function dayDirs(root, nowMs) {
  const dirs = new Set();
  for (const ms of [nowMs, nowMs - DAY_MS]) {
    const date = new Date(ms);
    const pad = value => String(value).padStart(2, '0');
    dirs.add(path.join(root, String(date.getUTCFullYear()), pad(date.getUTCMonth() + 1), pad(date.getUTCDate())));
    dirs.add(path.join(root, String(date.getFullYear()), pad(date.getMonth() + 1), pad(date.getDate())));
  }
  return [...dirs];
}

function defaultPidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}

/**
 * The app session (one run of the app, header) of an app identity `<appSession>-<pid>`: every process of a run shares
 * it, and a relaunch gets a new one. Any other value (a recording's pseudonym) names its own run.
 */
function appSession(app) {
  const value = typeof app === 'string' ? app : '';
  const match = APP_IDENTITY.exec(value);
  return match ? match[1] : value;
}

/**
 * Incremental, ring-safe tailer over the app's t0 log files. `readNew()` returns the facts appended
 * since the previous call (the recent past on the first call) plus the source status: whether the log
 * exists and is readable, the app identity whose part was written last (`app`: its session is the newest app
 * session) and whether that session is still running (`app_running`: the process that writes the lines read here
 * is alive; before the session has written one, any of its logging processes).
 */
function createChatGptServerLogTailer(options = {}) {
  const root = options.root || DEFAULT_ROOT;
  const now = options.now || Date.now;
  const fsp = (options.fs || fs).promises;
  const pidAlive = options.pidAlive || defaultPidAlive;
  const files = new Map();
  // Per app session, the processes that wrote a line parsed here: the main process on every build seen (header).
  const writers = new Map();

  async function readHead(handle, size) {
    const buffer = Buffer.alloc(Math.min(HEAD_BYTES, size));
    const { bytesRead } = buffer.length ? await handle.read(buffer, 0, buffer.length, 0) : { bytesRead: 0 };
    return buffer.subarray(0, bytesRead).toString('latin1');
  }

  async function readFile(file, { app, session, pid }, facts) {
    let stat;
    try { stat = await fsp.stat(file); } catch { files.delete(file); return; }
    let state = files.get(file);
    if (state && state.ino === stat.ino && state.size === stat.size && state.mtimeMs === stat.mtimeMs) return;
    const handle = await fsp.open(file, 'r');
    try {
      const head = await readHead(handle, stat.size);
      // While a file grows its first bytes only extend; anything else is a new file (the ring).
      const sameHead = state && (state.head.length <= head.length ? head.startsWith(state.head) : state.head.startsWith(head));
      if (!state || state.ino !== stat.ino || stat.size < state.offset || !sameHead) {
        const stale = !state && now() - stat.mtimeMs > MAX_AGE_MS;
        state = { ino: stat.ino, offset: stale ? stat.size : Math.max(0, stat.size - MAX_FIRST_READ), remainder: '',
          rewritten: !!state };
        files.set(file, state);
      }
      Object.assign(state, { head, size: stat.size, mtimeMs: stat.mtimeMs });
      while (state.offset < stat.size) {
        const length = Math.min(READ_CHUNK, stat.size - state.offset);
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, state.offset);
        if (bytesRead <= 0) break;
        state.offset += bytesRead;
        const text = state.remainder + buffer.subarray(0, bytesRead).toString('utf8');
        const lines = text.split('\n');
        state.remainder = lines.pop() || '';
        if (state.remainder.length > 64 * 1024) state.remainder = '';
        for (const line of lines) {
          if (!NEEDLES.some(needle => line.includes(needle))) continue;
          const fact = parseChatGptServerLogLine(line);
          if (!fact) continue;
          facts.push({ ...fact, app });
          writers.set(session, (writers.get(session) || new Set()).add(pid));
        }
      }
    } finally {
      await handle.close();
    }
  }

  async function readNew() {
    const facts = [];
    try {
      await fsp.access(root);
    } catch {
      return { status: { available: false, error: 'app_log_missing', files: 0, app: '', app_running: null }, facts };
    }
    const listed = [];
    for (const dir of dayDirs(root, now())) {
      let names;
      try { names = await fsp.readdir(dir); } catch { continue; }
      for (const name of names) {
        const match = LOG_NAME.exec(name);
        if (match) listed.push({ file: path.join(dir, name), app: `${match[1]}-${match[2]}`, session: match[1], pid: Number(match[2]) });
      }
    }
    const byFile = new Map(listed.map(item => [item.file, item]));
    const current = [...byFile.keys()].sort().slice(-MAX_FILES);
    for (const file of files.keys()) if (!current.includes(file)) files.delete(file);
    for (const session of writers.keys()) if (!listed.some(item => item.session === session)) writers.delete(session);
    let failed = 0;
    for (const file of current) {
      try { await readFile(file, byFile.get(file), facts); } catch { failed += 1; }
    }
    // Same-millisecond lines keep their file order (a stable sort).
    facts.sort((a, b) => a.at - b.at);
    // The newest app session is the one written last, by whichever of its processes (header): in the thirteen banked
    // 26.1120.50957 recordings a utility process's part is the newest in up to 26% of a run's reads.
    let newest = null;
    for (const file of current) {
      const state = files.get(file);
      if (state && (!newest || state.mtimeMs > newest.mtimeMs)) newest = { mtimeMs: state.mtimeMs, ...byFile.get(file) };
    }
    const app = newest?.app || '';
    // That session is running while the process that writes the lines read here is alive: the main process, whose
    // children the utility processes are. One of those writing last, dying alone or outliving it does not decide it
    // (nor does its process number once another program has it). A session that has written no such line yet (just
    // relaunched) is running while any of its logging processes is alive.
    const pids = !newest ? null : writers.get(newest.session)
      || new Set([newest.pid, ...listed.filter(item => item.session === newest.session).map(item => item.pid)]);
    const appRunning = pids ? [...pids].some(pid => !!pidAlive(pid)) : null;
    const status = !current.length
      ? { available: false, error: 'app_log_missing', files: 0, app, app_running: appRunning }
      : failed === current.length
        ? { available: false, error: 'app_log_unreadable', files: current.length, app, app_running: appRunning }
        : { available: true, error: '', files: current.length, app, app_running: appRunning };
    return { status, facts };
  }

  return { readNew };
}

module.exports = { createChatGptServerLogTailer, parseChatGptServerLogLine, conversationRoute, appSession, DEFAULT_ROOT };
