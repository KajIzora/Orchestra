'use strict';

// Late names of exact Antigravity shared-root (~/.gemini/antigravity) conversations, read from that root's own
// conversation_summaries.db row: the Cursor-plugin hub (trajectory_meta.source 22; local and SSH) and the desktop
// app (agy-app: source 1 CASCADE_CLIENT or 19 AGENT_API, as lib/agy_frontend.js attributes them; local only).
// Shared-store titles are never borrowed across frontends or from the CLI: the own source, own CID (no parent
// reference, no summaries parent) and native workspace must agree. Each frontend has its own task marker, source
// label and manager. The app's link-time title stays the picker's snapshot (server.js watch-link): its manager
// only follows the own summaries title after the link, once it appears and when it changes (H26 app-11).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { readAgyDbRowsWithImmutableFallback: readRows } = require('./antigravity_cli_tracker');
const { agyOwnTrajectoryMetaRow } = require('./agy_trajectory_meta');
const { AGY_TRAJECTORY_SOURCE } = require('./agy_frontend');
const { servableTitle } = require('./served_title_rule');
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const SOURCE = 'agy-plugin-own-source22-summaries-title';
const APP_SOURCE = 'agy-app-own-summaries-title';
const SETTLE_MS = 600000;
const text = x => typeof x === 'string' ? x.trim() : '';
const sha = x => crypto.createHash('sha256').update(x).digest('hex');
const watchOf = task => task?.watch_tracking || task?.paused_watch_tracking || task?.completed_watch_tracking;
const geminiAgent = w => !!w && w.kind === 'ide_agent' && ['gemini', 'gemini_cli'].includes(w.provider);

// The exact LOCAL shared-root conversation a watch names, or null: no host or remote execution, not a child, its
// own UUID with no contradicting alias, an absolute normalized workspace, a real link time and exactly the root's
// own transcript path for that UUID.
function localSharedRoot(w, homeDir, allowCompact = false) {
  if ((w.source || 'local') !== 'local' || ['host', 'remote_host', 'remoteHost'].some(k => w[k])
    || (w.hostId && w.hostId !== 'local') || ['execution_mode', 'executionMode'].some(k => w[k] != null && w[k] !== 'local')
    || w.parent_thread_id || w.parentThreadId || w.is_subagent || w.isSubagent
    || ['thread_source', 'threadSource'].some(k => w[k] != null && !['root', 'user'].includes(w[k]))
    || !UUID.test(w.session_id || '')) return null;
  const cid = w.session_id.toLowerCase(), workspace = w.workspace_path;
  if (['sessionId', 'conversation_id', 'conversationId', 'thread_id', 'threadId'].some(k => w[k] != null && w[k] !== '' && String(w[k]).toLowerCase() !== cid)
    || typeof workspace !== 'string' || !path.isAbsolute(workspace) || path.normalize(workspace) !== workspace
    || (w.workspacePath != null && w.workspacePath !== workspace) || !Number.isFinite(Date.parse(w.linked_at || ''))) return null;
  const root = path.join(homeDir, '.gemini', 'antigravity');
  const logs = path.join(root, 'brain', cid, '.system_generated', 'logs');
  const transcript = w.transcript_path;
  if ((transcript !== path.join(logs, 'transcript_full.jsonl') && (!allowCompact || transcript !== path.join(logs, 'transcript.jsonl')))
    || (w.transcriptPath != null && w.transcriptPath !== transcript)) return null;
  return { cid, root, transcript, workspace, db: path.join(root, 'conversations', cid + '.db'),
    summaries: path.join(root, 'conversation_summaries.db') };
}

function agyPluginTitleTarget(w, { homeDir = os.homedir() } = {}) {
  if (!geminiAgent(w) || w.surface !== 'plugin' || (w.agy_agent_kind && w.agy_agent_kind !== 'plugin')) return null;
  const t = localSharedRoot(w, homeDir);
  return t && { ...t, binding: JSON.stringify(['local', 'agy-plugin', t.cid, t.transcript, t.workspace, w.linked_at]) };
}

// The production picker stamps an app row 'desktop' (lib/agy_frontend.js SURFACE_FOR_KIND); a shared-root row whose
// frontend was unknown at pick time, or an API link, states none. A stated 'desktop' never decides app versus plugin
// (an older picker stamped plugin rows 'desktop' too): the own DB source decides at every read.
const APP_SURFACES = Object.freeze(['desktop', 'app', 'agy-app', 'agy_app', '']);
function agyAppTitleTarget(w, { homeDir = os.homedir() } = {}) {
  if (!geminiAgent(w) || !APP_SURFACES.includes(w.surface ?? '') || (w.agy_agent_kind && w.agy_agent_kind !== 'app')) return null;
  // A newly committed App conversation may link through its compact log before the full log exists.
  const t = localSharedRoot(w, homeDir, true);
  // The binding is the conversation, not the link epoch: a gate resume or follow-up re-arm (a new linked_at on the
  // same watch) keeps following its title; a relink re-notes the marker (noteAgyAppTitleLink).
  return t && { ...t, binding: JSON.stringify(['local', 'agy-app', t.cid, t.transcript, t.workspace]) };
}

function custody(file, root) {
  try {
    const s = fs.lstatSync(file), realRoot = fs.realpathSync(root), real = fs.realpathSync(file);
    if (!s.isFile() || s.isSymbolicLink() || s.uid !== process.getuid() || real !== file || !real.startsWith(realRoot + path.sep)) return null;
    return [s.dev, s.ino, s.uid];
  } catch { return null; }
}
function workspaceUri(value) {
  try { const u = new URL(value); return u.protocol === 'file:' && !u.hostname && !u.search && !u.hash ? decodeURIComponent(u.pathname) : ''; } catch { return ''; }
}

function sameAppWorkspace(nativePath, watchedPath) {
  if (nativePath === watchedPath) return true;
  const folded = watchedPath.toLowerCase();
  if (nativePath.toLowerCase() !== folded) return false;
  // Finder can give the App the filesystem's spelling while the picker keeps the configured spelling.
  // Confirm the case alias against disk so separate directories on a case-sensitive volume stay separate.
  try {
    const real = fs.realpathSync.native(watchedPath);
    return real.toLowerCase() === folded && fs.realpathSync.native(nativePath) === real && fs.statSync(real).isDirectory();
  } catch { return false; }
}

function agyAppSummaryWorkspaceMatches(workspaceUris, watchedPath) {
  if (typeof watchedPath !== 'string' || !path.isAbsolute(watchedPath) || path.normalize(watchedPath) !== watchedPath) return false;
  try {
    const uris = JSON.parse(workspaceUris);
    return Array.isArray(uris) && uris.length === 1 && sameAppWorkspace(workspaceUri(uris[0]), watchedPath);
  } catch { return false; }
}

/** Own source and summary reads only; no production import of the independent GT oracle. */
async function readOwnRootTitle(target, own, { read = readRows, current = () => true } = {}) {
  try {
    if (target?.remote) return null;
    const before = [custody(target.db, target.root), custody(target.summaries, target.root)];
    if (before.some(x => !x) || !current()) return null;
    const options = { timeoutMs: 1500, maxBuffer: 16384 };
    // The frontend's own row by what it says (lib/agy_trajectory_meta.js): a native hub placeholder (type 0, source 0)
    // beside it is ignored; two own rows, none, another cascade's row or another frontend's source refuse.
    const identitySql = 'SELECT *, (SELECT count(*) FROM parent_references) AS parents FROM trajectory_meta;';
    const ownRoot = rows => agyOwnTrajectoryMetaRow(rows, { conversationId: target.cid, sources: own.sources }).row?.parents === 0;
    if (!ownRoot(await read(target.db, identitySql, options)) || !current()) return null;
    const rows = await read(target.summaries, `SELECT conversation_id, title, workspace_uris, parent_conversation_id FROM conversation_summaries WHERE conversation_id = '${target.cid}' LIMIT 2;`, options);
    if (!Array.isArray(rows) || rows.length !== 1 || rows[0].conversation_id !== target.cid || rows[0].parent_conversation_id) return null;
    const title = text(rows[0].title), uris = JSON.parse(rows[0].workspace_uris || 'null');
    // One ordinary line within 500 code units (lib/served_title_rule.js): a control or replacement character refuses it.
    if (!servableTitle(title) || !Array.isArray(uris) || uris.length !== 1) return null;
    const nativeWorkspace = workspaceUri(uris[0]);
    if (!(own.matchesWorkspace ? own.matchesWorkspace(nativeWorkspace, target.workspace) : nativeWorkspace === target.workspace) || !current()) return null;
    if (!ownRoot(await read(target.db, identitySql, options)) || !current()) return null;
    const after = [custody(target.db, target.root), custody(target.summaries, target.root)];
    if (JSON.stringify(before) !== JSON.stringify(after)) return null;
    return { title, source: own.source };
  } catch { return null; } // Includes live WAL-without-SHM: no unsafe fallback or sidecar creation.
}
const PLUGIN_ROOT = Object.freeze({ sources: Object.freeze([AGY_TRAJECTORY_SOURCE.VSCODE]), source: SOURCE });
const APP_ROOT = Object.freeze({ sources: Object.freeze([AGY_TRAJECTORY_SOURCE.CASCADE_CLIENT, AGY_TRAJECTORY_SOURCE.AGENT_API]),
  source: APP_SOURCE, matchesWorkspace: sameAppWorkspace });
const readAgyPluginNativeTitle = (target, options) => readOwnRootTitle(target, PLUGIN_ROOT, options);
const readAgyAppNativeTitle = (target, options) => readOwnRootTitle(target, APP_ROOT, options);

// One frontend's late-title contract. manualTitleWins (agy-app): while the user's own bold title is set, its manager
// neither reads nor writes (the header shows the manual title); it follows the native title again once cleared.
const PLUGIN = Object.freeze({ target: agyPluginTitleTarget, marker: 'agy_plugin_native_title', source: SOURCE, read: readAgyPluginNativeTitle, manualTitleWins: false });
const APP = Object.freeze({ target: agyAppTitleTarget, marker: 'agy_app_native_title', source: APP_SOURCE, read: readAgyAppNativeTitle, manualTitleWins: true });

function noteTitleLink(kind, task, watch, options) {
  delete task[kind.marker];
  const t = kind.target(watch, options);
  // The native summary can initially be a prompt preview and acquire its generated
  // title later. Both linked and initially empty native titles stay managed until
  // a user edit, binding change, or the existing completed-watch settle bound.
  if (t) task[kind.marker] = { binding: t.binding, pending: true,
    replaces_sha256: text(task.chat_title) ? sha(text(task.chat_title)) : null,
    watch_title_sha256: text(watch.title) ? sha(text(watch.title)) : null, source: kind.source };
}
function noteAgyPluginTitleLink(task, watch, linkedTitle, options) { noteTitleLink(PLUGIN, task, watch, options); }
/** server.js watch-link, after the picker's link-time title is seeded: the app's own title is followed from here. */
function noteAgyAppTitleLink(task, watch, linkedTitle, options) { noteTitleLink(APP, task, watch, options); }

function agyPluginTitleEditBindingMatches(task, binding, options) {
  const w = watchOf(task), target = agyPluginTitleTarget(w, options);
  if (!target) return true;
  return !!binding && String(binding.session_id || '').toLowerCase() === target.cid
    && (!binding.linked_at || binding.linked_at === w.linked_at)
    && (!binding.host || binding.host === (target.remote ? target.host : 'local'))
    && (!binding.source || binding.source === (target.remote ? 'ssh' : 'local'));
}
// The app binding is the local conversation (see agyAppTitleTarget): an edit issued for it, whichever link epoch the
// client showed, is the user's edit of this conversation's header. No 409: the PATCH contract is unchanged.
function agyAppTitleEditBindingMatches(task, binding, options) {
  const target = agyAppTitleTarget(watchOf(task), options);
  if (!target) return true;
  return !!binding && typeof binding === 'object' && String(binding.session_id || '').toLowerCase() === target.cid
    && (!binding.host || binding.host === 'local') && (!binding.source || binding.source === 'local');
}
// Saving an unchanged populated form is not an edit; an explicit empty save/clear is.
const isTitleEdit = ({ before = '', after = '', cleared = false, opened, submitted }) => cleared || !text(after)
  || !(text(after) === text(before) || (typeof opened === 'string' && text(opened) === text(submitted === undefined ? after : submitted)));
function noteTitleUserEdit(kind, matches, task, { before = '', after = '', cleared = false, binding, opened, submitted, homeDir } = {}) {
  const target = kind.target(watchOf(task), { homeDir });
  if (!target || (binding !== undefined && !matches(task, binding, { homeDir }))) return false;
  if (!isTitleEdit({ before, after, cleared, opened, submitted })) return false;
  task[kind.marker] = { binding: target.binding, user_edited: true, source: kind.source };
  return true;
}
function noteAgyPluginTitleUserEdit(task, edit) { return noteTitleUserEdit(PLUGIN, agyPluginTitleEditBindingMatches, task, edit); }
function noteAgyAppTitleUserEdit(task, edit) { return noteTitleUserEdit(APP, agyAppTitleEditBindingMatches, task, edit); }

function createNativeTitles(kind, { homeDir = os.homedir(), now = Date.now, getState, onChanged, readTitle = kind.read } = {}) {
  const entries = new Map(), flights = new Set(); let closed = false;
  const eligible = (task, target) => {
    if (!target) return false;
    const w = watchOf(task), marker = task[kind.marker];
    if (!marker || marker.binding !== target.binding || marker.pending !== true || marker.user_edited) return false;
    if (kind.manualTitleWins && text(task.manual_title)) return false;
    if ((text(w.title) ? sha(text(w.title)) : null) !== (marker.watch_title_sha256 ?? null)) return false;
    const current = text(task.chat_title);
    if ((current ? sha(current) : null) !== marker.replaces_sha256) return false;
    if (!task.watch_tracking && !task.paused_watch_tracking) {
      const ended = Date.parse(task.watch_finished?.at || '');
      if (!Number.isFinite(ended) || ended > now() || now() - ended > SETTLE_MS) return false;
    }
    return true;
  };
  const refresh = state => {
    if (closed) return;
    const live = new Set();
    for (const project of state.projects || []) for (const task of project.tasks || []) {
      const target = kind.target(watchOf(task), { homeDir });
      if (!eligible(task, target)) continue;
      const key = JSON.stringify([project.id, task.id]); live.add(key);
      let entry = entries.get(key);
      if (entry && entry.binding !== target.binding) { entries.delete(key); entry = null; }
      if (!entry) { if (entries.size >= 32) continue; entry = { binding: target.binding, at: -Infinity, flight: null }; entries.set(key, entry); }
      if (entry.flight || now() - entry.at < 1500 || flights.size >= 4) continue;
      entry.at = now(); const marker = task[kind.marker], watch = watchOf(task);
      const flight = (async () => {
        try {
          const currentBinding = () => {
            const current = (getState ? getState() : state).projects?.find(p => p.id === project.id)?.tasks?.find(t => t.id === task.id);
            return !closed && entries.get(key) === entry && current === task && watchOf(current) === watch
              && current[kind.marker] === marker && eligible(current, kind.target(watch, { homeDir }))
              && kind.target(watch, { homeDir })?.binding === target.binding;
          };
          const result = await readTitle(target, { current: currentBinding });
          if (!currentBinding() || result?.source !== kind.source) return;
          const current = task;
          const title = servableTitle(result.title); if (!title) return;
          if (text(current.chat_title) === title && text(watch.title) === title) return;
          current.title = title; current.chat_title = title; watch.title = title;
          current[kind.marker] = { binding: target.binding, pending: true,
            replaces_sha256: sha(title), watch_title_sha256: sha(title), source: kind.source };
          onChanged?.();
        } catch { /* one unreadable native source never blocks the state response */ }
      })().finally(() => { entry.flight = null; flights.delete(flight); });
      entry.flight = flight; flights.add(flight);
    }
    for (const key of entries.keys()) if (!live.has(key)) entries.delete(key);
  };
  const close = async () => { closed = true; entries.clear(); await Promise.allSettled([...flights]); };
  return { refresh, close, drain: () => Promise.allSettled([...flights]), stats: () => ({ pending: entries.size, active: flights.size }) };
}
const createAgyPluginNativeTitles = options => createNativeTitles(PLUGIN, options);
/** agy-app: local only (an app target is never remote), its own marker, source label and flight bounds. */
const createAgyAppNativeTitles = options => createNativeTitles(APP, options);
module.exports = { SOURCE, APP_SOURCE, agyPluginTitleTarget, agyAppTitleTarget, readAgyPluginNativeTitle, readAgyAppNativeTitle, agyAppSummaryWorkspaceMatches,
  noteAgyPluginTitleLink, noteAgyAppTitleLink, agyPluginTitleEditBindingMatches, agyAppTitleEditBindingMatches,
  noteAgyPluginTitleUserEdit, noteAgyAppTitleUserEdit, createAgyPluginNativeTitles, createAgyAppNativeTitles };
