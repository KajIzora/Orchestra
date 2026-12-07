'use strict';

// agy-cli late title (CLI 1.5.14, 2026-11-24). The CLI names a conversation in its own conversation_summaries.db
// (~/.gemini/antigravity-cli; the row's `title`, keyed by conversation id) and most often only AFTER Orchestra linked
// it: of the day's 54 links, 7 were titled 15-29 ms before the link and 47 after it, none stayed untitled. The watch
// link reads the title once (the picker row, lib/agy_summaries.js), so those 47 rows kept an empty header for their
// whole life. This follower serves the CLI's own title after the link, the way the app's follower does
// (lib/agy_plugin_title.js createAgyAppNativeTitles): once it appears and when the CLI changes it, while the watch is
// live, paused or re-armed, and for the app's settle bound after it ended. The user's own bold title wins, and so does any
// edit of the header: the marker holds the digests of the header it may replace, so a header the user changed is never
// overwritten.
//
// What is served: the row of exactly the watched conversation (its id, a root row: no parent), its `title` trimmed. The
// row's `preview` (the prompt's start, present before the title) is never read, and an empty title is no title. The
// binding is the conversation (not the link epoch): a re-arm keeps following; a re-link re-notes the marker, and a read
// begun for the old binding is dropped when it lands.
//
// Cost, per /api/state poll, whatever the number of followed rows (up to 64 per read): an in-memory pass over the
// tasks; at most one write-signature check of the summaries store (two lstats: the main file and its -wal) per 500 ms;
// at most one async sqlite3 read (only the followed ids, by primary key) per signature change, one at a time. Nothing
// else: never the app's hub (agyhub_summaries_proto.pb), never a conversation DB, never a synchronous read, and nothing
// at all while no agy-cli row is followed.
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { agyDbReadTarget, agyDbWriteSignature } = require('./agy_db_sidecars');

const SQLITE_BIN = '/usr/bin/sqlite3';
const SOURCE = 'agy-cli-own-summaries-title';
const MARKER = 'agy_cli_native_title';
const SETTLE_MS = 600000; // the app follower's bound after the watch ended
const RECHECK_FLOOR_MS = 500;
const RETRY_MAX_MS = 8000; // the longest pause between reads of a store that cannot be read
const MAX_IDS = 64;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const text = x => typeof x === 'string' ? x.trim() : '';
const sha = x => crypto.createHash('sha256').update(x).digest('hex');
const watchOf = task => task?.watch_tracking || task?.paused_watch_tracking || task?.completed_watch_tracking;

// The exact local CLI root conversation a watch names, or null. The CLI's own root is what makes it agy-cli (a recorded
// CLI watch states no surface; a stated one must be the CLI's).
function agyCliTitleTarget(w, { homeDir = os.homedir() } = {}) {
  if (!w || w.kind !== 'ide_agent' || !['gemini', 'gemini_cli'].includes(w.provider)) return null;
  if (w.surface != null && !['', 'cli', 'agy-cli'].includes(w.surface)) return null;
  if ((w.source || 'local') !== 'local' || ['host', 'remote_host', 'remoteHost'].some(k => w[k])
    || (w.hostId && w.hostId !== 'local') || ['execution_mode', 'executionMode'].some(k => w[k] != null && w[k] !== 'local')
    || w.parent_thread_id || w.parentThreadId || w.is_subagent || w.isSubagent || !UUID.test(w.session_id || '')) return null;
  const cid = w.session_id.toLowerCase();
  if (['sessionId', 'conversation_id', 'conversationId', 'thread_id', 'threadId'].some(k => w[k] != null && w[k] !== '' && String(w[k]).toLowerCase() !== cid)
    || !Number.isFinite(Date.parse(w.linked_at || ''))) return null;
  const root = path.join(homeDir, '.gemini', 'antigravity-cli');
  const transcript = path.join(root, 'brain', cid, '.system_generated', 'logs', 'transcript_full.jsonl');
  if (w.transcript_path !== transcript || (w.transcriptPath != null && w.transcriptPath !== transcript)) return null;
  return { cid, summaries: path.join(root, 'conversation_summaries.db'), binding: JSON.stringify(['local', 'agy-cli', cid, transcript]) };
}

/** server.js watch-link, after the picker's link-time title is seeded: the CLI's own title is followed from here. */
function noteAgyCliTitleLink(task, watch, options) {
  delete task[MARKER];
  const t = agyCliTitleTarget(watch, options);
  if (t) task[MARKER] = { binding: t.binding, pending: true, replaces_sha256: text(task.chat_title) ? sha(text(task.chat_title)) : null,
    watch_title_sha256: text(watch.title) ? sha(text(watch.title)) : null, source: SOURCE };
}

// The user's own edit of the header stops the follower for this conversation, as on the app's follower
// (lib/agy_plugin_title.js noteAgyAppTitleUserEdit): Remove header, an empty save, or any changed text, and it stays
// stopped when the user later types the old text back. Saving the unchanged form (or the text it opened with) is not
// an edit. The header digests in the marker alone cannot see a clear of an empty header, nor an edit typed back.
const isTitleEdit = ({ before = '', after = '', cleared = false, opened, submitted }) => cleared || !text(after)
  || !(text(after) === text(before) || (typeof opened === 'string' && text(opened) === text(submitted === undefined ? after : submitted)));
function noteAgyCliTitleUserEdit(task, { before = '', after = '', cleared = false, binding, opened, submitted, homeDir } = {}) {
  const target = agyCliTitleTarget(watchOf(task), { homeDir });
  if (!target) return false;
  if (binding !== undefined && !(binding && typeof binding === 'object' && String(binding.session_id || '').toLowerCase() === target.cid
    && (!binding.host || binding.host === 'local') && (!binding.source || binding.source === 'local'))) return false;
  if (!isTitleEdit({ before, after, cleared, opened, submitted })) return false;
  task[MARKER] = { binding: target.binding, user_edited: true, source: SOURCE };
  return true;
}

// One async read of the followed ids' rows: Map<id, row>. Throws when the store cannot be read now (busy, a -wal without
// a -shm, no table): unknown, never "no title".
function readCliSummaryRows(dbPath, ids) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = agyDbReadTarget(dbPath, { immutable: true }); } catch (err) { reject(err); return; }
    const list = ids.filter(id => UUID.test(id)).map(id => `'${id}'`).join(',');
    execFile(SQLITE_BIN, ['-readonly', '-json', target,
      `SELECT conversation_id, title, instr(title, char(0)) AS title_nul, parent_conversation_id FROM conversation_summaries WHERE conversation_id IN (${list});`],
    { timeout: 2500, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) { reject(err); return; }
      const out = String(stdout || '').trim();
      try {
        const rows = out ? JSON.parse(out) : [];
        if (!Array.isArray(rows)) throw new Error('unexpected sqlite output');
        resolve(new Map(rows.filter(r => typeof r?.conversation_id === 'string').map(r => [r.conversation_id, r])));
      } catch (e) { reject(e); }
    });
  });
}

// A served title is one ordinary line: none of the C0 or C1 control characters (U+0000-U+001F, U+007F-U+009F: a newline,
// a tab, NUL, DEL, an escape sequence) and no replacement character. A title with one is refused whole, never stripped.
// The rule is shared by every native title follower (lib/served_title_rule.js).
const { UNSERVABLE_TITLE_RE: UNSERVABLE, TITLE_MAX } = require('./served_title_rule');
/** The CLI's own title of one row, or '' (no row, a child row, an empty or unusable title). */
/** Whether a (trimmed) CLI title may be served as a header: non-empty, one ordinary line, within TITLE_MAX. */
function servableCliTitle(title) {
  const t = text(title);
  return !!t && !UNSERVABLE.test(t) && t.length <= TITLE_MAX;
}
function ownTitle(row) {
  if (!row || text(row.parent_conversation_id)) return ''; // rows are keyed by the exact id read
  // sqlite3's output ends a text value at a NUL, so the read names a NUL itself (the shown text would be a prefix).
  if (Number(row.title_nul) > 0) return '';
  const title = text(row.title);
  return servableCliTitle(title) ? title : '';
}

function createAgyCliNativeTitles({ homeDir = os.homedir(), now = Date.now, getState, onChanged,
  readRows = readCliSummaryRows, signature = agyDbWriteSignature } = {}) {
  let closed = false, flight = null, checkedAt = -Infinity, readSig = null, readIds = new Set(), failures = 0, retryAt = -Infinity;
  const eligible = (task, target) => {
    if (!target) return false;
    const w = watchOf(task), marker = task[MARKER];
    if (!marker || marker.binding !== target.binding || marker.pending !== true || marker.user_edited) return false;
    if (text(task.manual_title)) return false;
    if ((text(w.title) ? sha(text(w.title)) : null) !== (marker.watch_title_sha256 ?? null)) return false;
    if ((text(task.chat_title) ? sha(text(task.chat_title)) : null) !== marker.replaces_sha256) return false;
    if (!task.watch_tracking && !task.paused_watch_tracking) {
      const ended = Date.parse(task.watch_finished?.at || '');
      if (!Number.isFinite(ended) || ended > now() || now() - ended > SETTLE_MS) return false;
    }
    return true;
  };
  const followed = state => {
    const out = [];
    for (const project of state.projects || []) for (const task of project.tasks || []) {
      const watch = watchOf(task), target = agyCliTitleTarget(watch, { homeDir });
      if (!eligible(task, target)) continue;
      out.push({ projectId: project.id, task, watch, target, marker: task[MARKER] });
      if (out.length >= MAX_IDS) return out;
    }
    return out;
  };
  const apply = (entry, rows) => {
    const { task, watch, target, marker } = entry;
    const state = getState ? getState() : null;
    const current = state ? state.projects?.find(p => p.id === entry.projectId)?.tasks?.find(t => t.id === task.id) : task;
    // The binding the read was begun for must still be the task's: same task, same watch, same marker, still eligible.
    if (current !== task || watchOf(task) !== watch || task[MARKER] !== marker || !eligible(task, target)
      || agyCliTitleTarget(watch, { homeDir })?.binding !== target.binding) return 'dropped';
    const title = ownTitle(rows.get(target.cid));
    if (!title || (text(task.chat_title) === title && text(watch.title) === title)) return 'same';
    task.title = title; task.chat_title = title; watch.title = title;
    task[MARKER] = { binding: target.binding, pending: true, replaces_sha256: sha(title), watch_title_sha256: sha(title), source: SOURCE };
    return 'applied';
  };
  const refresh = state => {
    if (closed || flight) return;
    const t = now();
    if (t - checkedAt < RECHECK_FLOOR_MS || t < retryAt) return;
    const entries = followed(state);
    if (!entries.length) return;
    checkedAt = t;
    const sig = signature(entries[0].target.summaries);
    const ids = [...new Set(entries.map(e => e.target.cid))];
    // Unchanged store, and every followed id was in the last read: its titles are already applied.
    if (sig === readSig && ids.every(id => readIds.has(id))) return;
    flight = (async () => {
      try {
        const rows = await readRows(entries[0].target.summaries, ids);
        if (closed) return;
        failures = 0; retryAt = -Infinity;
        const results = entries.map(entry => apply(entry, rows));
        // The signature taken BEFORE the read (a write during it is read next time); a read dropped for any row (its
        // binding moved meanwhile) leaves the store unread for the next floor.
        if (results.includes('dropped')) readSig = null; else { readSig = sig; readIds = new Set(ids); }
        if (results.includes('applied')) onChanged?.();
      } catch {
        // Unreadable now: unknown, never "no title". Read again after a growing pause (0.5, 1, 2, 4, then every 8 s).
        readSig = null; failures++; retryAt = t + Math.min(RECHECK_FLOOR_MS * 2 ** (failures - 1), RETRY_MAX_MS);
      }
    })().finally(() => { flight = null; });
  };
  const close = async () => { closed = true; await flight; };
  return { refresh, close, drain: async () => { await flight; } };
}

module.exports = { SOURCE, MARKER, RECHECK_FLOOR_MS, TITLE_MAX, servableCliTitle, agyCliTitleTarget, noteAgyCliTitleLink, noteAgyCliTitleUserEdit, readCliSummaryRows,
  createAgyCliNativeTitles };
