'use strict';

// Codex plugin, Desktop and CLI names may arrive after watch-link (Desktop 26.1013 /
// core 0.163 writes session_index ~3 s after the rollout appears). Fill an empty header
// once from the exact native root's index entry, only when that root's own session_meta
// names the watch's surface; user edits/clears win for that binding. ChatGPT Work
// (codex_work_desktop) and the Chrome side panel are not covered.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const codex = require('./codex_tracker');
const { servableTitle } = require('./served_title_rule');
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const UUID_RE = new RegExp(`^${UUID}$`, 'i');
const ROLLOUT_RE = new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-(${UUID})(?:_${UUID})?(?:\\.jsonl)?$`, 'i');
const SETTLE_MS = 10 * 60 * 1000;
const text = value => typeof value === 'string' ? value.trim() : '';
// ChatGPT Work (local): a surface-less Codex watch stamped at link with the Work originator
// (server.js C18 codex_originator) names its title binding 'chatgpt-work'. Its root header keeps the
// Codex surface enum empty (normalizeCodexSurface → ''), so the header's own expected surface is ''.
const WORK_TITLE_SURFACE = 'chatgpt-work';
const WORK_ORIGINATOR = 'codex_work_desktop';
const TITLE_SURFACES = new Set(['plugin', 'desktop', 'cli', WORK_TITLE_SURFACE]);
function watchTitleSurface(w) {
  return !text(w?.surface) && text(w?.codex_originator) === WORK_ORIGINATOR ? WORK_TITLE_SURFACE : w?.surface;
}
const nativeSurfaceOf = surface => (surface === WORK_TITLE_SURFACE ? '' : surface);
// Plugin stays the exact literal it always was; Desktop/CLI take the originators the
// tracker's own surface normalizer maps to that surface (never a source-only fallback).
function originatorMatchesSurface(surface, originator) {
  const o = text(originator);
  if (!o || !TITLE_SURFACES.has(surface)) return false;
  if (surface === WORK_TITLE_SURFACE) return o === WORK_ORIGINATOR;
  return surface === 'plugin' ? o === 'codex_vscode' : codex.normalizeCodexSurface(o, '') === surface;
}
// Desktop and plugin both record source "vscode"; CLI builds record cli/exec (the watch
// harness records vscode). An object source is a spawned worker and never matches.
const HEADER_SOURCES = { plugin: ['vscode'], desktop: ['vscode'], cli: ['cli', 'exec', 'vscode'], [WORK_TITLE_SURFACE]: ['vscode'] };
function headerSurfaceMatches(payload, surface) {
  const source = payload?.source;
  return originatorMatchesSurface(surface, payload?.originator) && typeof source === 'string'
    && HEADER_SOURCES[surface].includes(source) && codex.normalizeCodexSurface(payload.originator, source) === nativeSurfaceOf(surface);
}
function canonicalRoot(value) {
  const s = text(value);
  if (UUID_RE.test(s)) return s.toLowerCase();
  return ROLLOUT_RE.exec(s)?.[1].toLowerCase() || '';
}
function titleTarget(watch, homeDir = os.homedir()) {
  try {
    const w = watch;
    const surface = watchTitleSurface(w);
    if (!w || w.kind !== 'ide_agent' || w.provider !== 'codex' || !TITLE_SURFACES.has(surface)
      || !['local', 'ssh'].includes(w.source || 'local')
      || ['execution_mode', 'executionMode'].some(k => w[k] != null && !['local', 'ssh'].includes(w[k]))
      || w.parent_thread_id || w.parentThreadId || w.is_subagent || w.isSubagent
      || ['thread_source', 'threadSource'].some(k => w[k] != null && !['user', 'root'].includes(w[k]))
      || (w.originator && !originatorMatchesSurface(surface, w.originator))) return null;
    if (w.source === 'ssh') return null; // SSH tracking was removed: an SSH binding has no title source
    if (w.host || w.remote_host || w.remoteHost || w.execution_mode === 'ssh' || w.executionMode === 'ssh') return null;
    if (w.hostId && w.hostId !== 'local') return null;
    const session = canonicalRoot(w.session_id);
    if (!session || ['conversation_id', 'conversationId', 'sessionId', 'thread_id', 'threadId'].some(k => w[k] && canonicalRoot(w[k]) !== session)) return null;
    const file = codex.assertAllowedCodexTranscriptPath(w.transcript_path, homeDir);
    if (!ROLLOUT_RE.test(path.basename(file)) || canonicalRoot(path.basename(file)) !== session) return null;
    if (['transcriptPath', 'rollout_path', 'rolloutPath'].some(k => w[k] != null && w[k] !== file)
      || (w.workspacePath != null && w.workspacePath !== w.workspace_path)) return null;
    // The binding names the surface (plugin bindings keep their historical shape).
    return { session, file, host: '', source: 'local', surface, workspace: w.workspace_path || '',
      binding: JSON.stringify([session, file, text(w.linked_at), 'local', surface]) };
  } catch { return null; }
}
function noteCodexTitleLink(task, watch) {
  delete task.codex_native_title;
  const target = titleTarget(watch);
  if (target && !text(task.chat_title) && !text(watch.title))
    task.codex_native_title = { binding: target.binding, pending: true };
}
function codexTitleEditBindingMatches(task, binding) {
  const w = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
  const target = titleTarget(w);
  // Other native title contracts keep their own behavior. SSH tracking was removed: an edit on a Codex watch that
  // claims an SSH source has no binding to match, so it stays refused.
  if (!target) return !(w && w.kind === 'ide_agent' && w.provider === 'codex' && w.source === 'ssh');
  return !!binding && canonicalRoot(binding.session_id) === target.session
    && (!binding.host || binding.host === target.host)
    && (!binding.source || binding.source === target.source)
    && (!binding.linked_at || binding.linked_at === w.linked_at);
}
function noteCodexTitleUserEdit(task, { before = '', after = '', cleared = false, binding } = {}) {
  const w = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
  const target = titleTarget(w);
  // An explicit empty submission can be a clear before the native name lands.
  // Preserve it even when the prior value was also empty.
  if (!target || (!cleared && text(before) === text(after) && text(after))) return false;
  if (binding !== undefined && !codexTitleEditBindingMatches(task, binding)) return false;
  task.codex_native_title = { binding: target.binding, user_edited: true };
  return true;
}
function nativeRootMatches(watch, target, homeDir) {
  let fd;
  try {
    // Reject a symlink escaping the same native source root before reading it.
    const realRoot = fs.realpathSync(path.join(homeDir, '.codex', 'sessions'));
    const realFile = fs.realpathSync(target.file);
    if (!realFile.startsWith(realRoot + path.sep)) return false;
    fd = fs.openSync(target.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const before = fs.fstatSync(fd);
    if (!before.isFile()) return false;
    const size = Math.min(before.size, 256 * 1024);
    const buffer = Buffer.alloc(size);
    fs.readSync(fd, buffer, 0, size, 0);
    const after = fs.statSync(target.file);
    if (before.dev !== after.dev || before.ino !== after.ino) return false;
    const firstLine = buffer.toString('utf8').split('\n')[0];
    const header = JSON.parse(firstLine);
    if (header?.type !== 'session_meta') return false;
    const meta = codex.extractCodexSessionMeta(firstLine);
    return headerSurfaceMatches(header.payload, target.surface) && meta.surface === nativeSurfaceOf(target.surface) && !meta.is_subagent
      && canonicalRoot(meta.thread_id) === target.session
      && (!meta.session_meta_session_id || canonicalRoot(meta.session_meta_session_id) === target.session)
      && (!watch.workspace_path || meta.workspace_path === watch.workspace_path);
  } catch { return false; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}
function refreshCodexNativeTitles(state, { homeDir = os.homedir(), nowMs = Date.now() } = {}) {
  let changed = 0;
  for (const project of state.projects || []) for (const task of project.tasks || []) {
    const w = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
    const target = titleTarget(w, homeDir);
    if (!target || target.source !== 'local' || text(task.chat_title) || text(w.title)) continue;
    const marker = task.codex_native_title;
    // No inferred migration: a historical empty title may be a user clear.
    if (!marker || marker.binding !== target.binding || marker.user_edited || marker.pending !== true) continue;
    if (!task.watch_tracking && !task.paused_watch_tracking) {
      // Native watch completion leaves the user's task open; its own finish
      // receipt, not the task's manual completed_at, bounds late naming.
      const ended = Date.parse(task.watch_finished?.at || '');
      if (!Number.isFinite(ended) || ended > nowMs || nowMs - ended > SETTLE_MS) continue;
    }
    const title = text(codex.codexThreadTitleForRun({ session_id: target.session }, homeDir));
    // One ordinary line within 500 code units (lib/served_title_rule.js); a refused title is no title.
    if (!servableTitle(title) || !nativeRootMatches(w, target, homeDir)) continue;
    // Synchronous lookup: no async result can land on a later task/watch binding.
    w.title = title;
    task.chat_title = title;
    if (!text(task.title)) task.title = title;
    task.codex_native_title = { binding: target.binding, pending: false };
    changed++;
  }
  return changed;
}
module.exports = { canonicalRoot, titleTarget, noteCodexTitleLink, codexTitleEditBindingMatches, noteCodexTitleUserEdit, refreshCodexNativeTitles };
