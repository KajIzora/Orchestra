'use strict';
// The existing exact-session title reader also serves titles created after an
// explicit watch link. Only a new empty binding is enrolled: historical empties
// may be user clears. This is a one-time fill, retaining established rename and
// manual-header precedence rather than following names after the first fill.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tracker = require('./claude_tracker');
const { servableTitle } = require('./served_title_rule');
const text = v => typeof v === 'string' ? v.trim() : '';
const watchOf = t => t.watch_tracking || t.paused_watch_tracking || t.completed_watch_tracking;
function titleTarget(w, home = os.homedir()) {
  try {
    if (w?.kind !== 'ide_agent' || w.provider !== 'claude' || !['cli','desktop','plugin'].includes(w.surface)
      || w.source !== 'local' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(w.session_id || '')
      || !text(w.linked_at) || w.parent_session_id || w.parentSessionId || w.is_subagent || w.isSubagent
      || ['execution_mode','executionMode'].some(k => w[k] && !['local','ssh'].includes(w[k]))) return null;
    const host = '';
    if (w.host || w.remote_host || w.remoteHost || w.source_host || w.execution_mode === 'ssh' || w.executionMode === 'ssh') return null;
    if (w.hostId && w.hostId !== (host || 'local')) return null;
    const file = tracker.assertAllowedClaudeTranscriptPath(w.transcript_path, home);
    if (path.posix.basename(file, '.jsonl') !== w.session_id
      || (w.sessionId && w.sessionId !== w.session_id) || (w.transcriptPath && w.transcriptPath !== file)) return null;
    return { file, host, projectsRoot:path.join(home,'.claude/projects'), session: w.session_id, binding: JSON.stringify([w.session_id,file,w.linked_at,w.source,host,w.surface,w.workspace_path || '']) };
  } catch { return null; }
}
// One bounded physical reader for the fill and the independent standard
// checkpoint. Bytes are transient; the existing app trace retains the consumed
// title records, source digest and physical identity, never a served expectation.
const TITLE_SOURCE_CAP = 8 * 1024 * 1024;
const sha = bytes => require('node:crypto').createHash('sha256').update(bytes).digest('hex');
function titleSourceFromBytes(target, bytes, identity, acquiredAt) {
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
  if (bytes.length > TITLE_SOURCE_CAP || bytes.length && bytes.at(-1) !== 10) throw Error('incomplete or oversized native title source');
  const decoded = bytes.toString('utf8');
  if (!Buffer.from(decoded).equals(bytes)) throw Error('malformed native title encoding');
  const all = decoded.split('\n').filter(Boolean).map(JSON.parse);
  const records = all.filter(r => ['ai-title','custom-title'].includes(r.type) && r.sessionId === target.session);
  if (records.length > 512 || Buffer.byteLength(JSON.stringify(records)) > 256 * 1024
    || records.some(r => !ownTitleRecord(r,target.session))) throw Error('malformed native title records');
  const title = records.findLast(r => r.type === 'custom-title')?.customTitle?.trim()
    || records.findLast(r => r.type === 'ai-title')?.aiTitle?.trim() || '';
  if (title.length > 500) throw Error('oversized native title');
  // One ordinary line only (lib/served_title_rule.js): a control or replacement character refuses the read whole.
  if (title && !servableTitle(title)) throw Error('unservable native title');
  return { source:{available:true,session_id:target.session,transcript_path:target.file,host:target.host || 'local',
    identity,byte_length:bytes.length,sha256:sha(bytes),records,title,acquired_at_ms:acquiredAt}, bytes };
}
function ownTitleRecord(r, sid) {
  return r && ['ai-title','custom-title'].includes(r.type) && r.sessionId === sid && (!r.session_id || r.session_id === sid) && r.isSidechain !== true
    && !r.agentId && !r.agent_id && !r.parent_tool_use_id && !r.parentToolUseId
    && typeof r[r.type === 'custom-title' ? 'customTitle' : 'aiTitle'] === 'string';
}
function readClaudeLocalTitleSource(target, now = Date.now) {
  let fd;
  try {
    const physical = fs.realpathSync(target.file), root = fs.realpathSync(target.projectsRoot);
    if (!physical.startsWith(root + path.sep) || path.basename(physical,'.jsonl') !== target.session) throw Error('foreign physical native title source');
    fd = fs.openSync(target.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.size > TITLE_SOURCE_CAP || before.uid !== process.getuid() || before.mode & 0o022) throw Error('unsafe native title source');
    const bytes = Buffer.alloc(before.size); let offset = 0;
    while (offset < bytes.length) { const count = fs.readSync(fd,bytes,offset,bytes.length-offset,offset); if (!count) throw Error('truncated native title source'); offset += count; }
    const after = fs.fstatSync(fd), current = fs.lstatSync(target.file);
    if (fs.realpathSync(target.file) !== physical) throw Error('replaced physical native title source');
    if (!['dev','ino','size','mtimeMs','ctimeMs','mode','uid'].every(k => before[k] === after[k] && after[k] === current[k])) throw Error('changed native title source');
    return titleSourceFromBytes(target,bytes,`local:${before.dev}:${before.ino}`,now());
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
function noteClaudeTitleLink(task, watch) {
  delete task.claude_native_title;
  const target = titleTarget(watch);
  if (target && !text(task.chat_title) && !text(watch.title)) task.claude_native_title = { binding: target.binding, pending: true };
}
// Only the canonical automatic resume may advance a pending enrollment. Keep
// binding as the original explicit link, including in old recordings.
function sameClaudeTitleResumeBinding(before, after) {
  if (typeof before==='string' && before===after) return true;
  try {
    const a=JSON.parse(before), b=JSON.parse(after);
    return Array.isArray(a) && a.length===7 && Array.isArray(b) && b.length===7
      && a.every((v,i)=>i===2 || v===b[i])
      && Number.isFinite(Date.parse(a[2])) && Date.parse(a[2])<=Date.parse(b[2]);
  } catch { return false; }
}
function pendingTitleBindingMatches(marker, binding) {
  return marker?.binding===binding || marker?.resume_binding===binding
    && sameClaudeTitleResumeBinding(marker.binding,binding);
}
function noteClaudeTitleResume(task, watch, beforeBinding) {
  const marker=task.claude_native_title, target=titleTarget(watch);
  if (target && marker?.pending===true && !marker.user_edited && !text(task.chat_title) && !text(watch.title)
    && pendingTitleBindingMatches(marker,beforeBinding) && sameClaudeTitleResumeBinding(beforeBinding,target.binding))
    marker.resume_binding=target.binding;
}
function claudeTitleEditBindingMatches(task, binding) {
  const w = watchOf(task), target = titleTarget(w);
  return !target || !!binding && binding.session_id === target.session
    && (!binding.host || binding.host === target.host) && (!binding.source || binding.source === w.source)
    && (!binding.linked_at || binding.linked_at === w.linked_at);
}
function noteClaudeTitleUserEdit(task, { homeDir = os.homedir(), before = '', after = '', cleared = false, opened, submitted } = {}) {
  const target = titleTarget(watchOf(task), homeDir);
  // A form saved unchanged, including one opened before a newer native title,
  // does not suppress acquisition; an explicit empty submission/clear does.
  if (!target || !cleared && (text(after) && text(before) === text(after)
    || typeof opened === 'string' && text(opened) === text(submitted))) return;
  task.claude_native_title = { binding: target.binding, user_edited: true };
}
function createClaudeNativeTitles({ homeDir = os.homedir(), getState, onChanged, onObservation, now = Date.now } = {}) {
  const flights = new Set(), entries = new Map(), localChecks = new WeakMap(); let closed = false, remoteCursor = 0;
  function eligible(task, marker, binding) {
    const w = watchOf(task), target = titleTarget(w, homeDir);
    if (!target || !sameClaudeTitleResumeBinding(binding,target.binding) || task.claude_native_title !== marker || !pendingTitleBindingMatches(marker,target.binding) || marker.pending !== true
      || marker.user_edited || text(task.chat_title) || text(w.title)) return null;
    if (!task.watch_tracking && !task.paused_watch_tracking) {
      const ended = Date.parse(task.watch_finished?.at || '');
      if (!Number.isFinite(ended) || ended > now()) return null;
    }
    return { w, target };
  }
  function apply(task, marker, binding, source) {
    const title = source.title;
    const own = eligible(task, marker, binding);
    if (!own || !servableTitle(title)) return false;
    const acquiredWatch = structuredClone(own.w);
    const before = {chat_title:task.chat_title,live_chat_title:task.live_chat_title,manual_title:task.manual_title};
    own.w.title = text(title); task.chat_title = text(title);
    if (!text(task.title)) task.title = text(title);
    task.claude_native_title = { ...marker, pending: false };
    onObservation?.({task_id:task.id,task_created_at:task.created_at,source_kind:'claude-native-title',
      watch:acquiredWatch,marker:structuredClone(marker),before,source});
    return true;
  }
  function refresh(state) {
    if (closed) return 0;
    let changed = 0; const live = new Set(), remote = [];
    for (const project of state.projects || []) for (const task of project.tasks || []) {
      const marker = task.claude_native_title, target = titleTarget(watchOf(task), homeDir);
      if (!marker || !target) continue;
      const own = eligible(task, marker, target.binding);
      if (!target.host && !own) continue;
      if (!target.host) {
        // Qualified reads deliberately bypass the picker cache. Re-read a
        // pending miss only when this native file generation changes; a cold
        // reader or replaced file must still acquire its own current bytes.
        let generation;
        try { const st = fs.statSync(target.file); generation = JSON.stringify([st.dev,st.ino,st.size,st.mtimeMs,st.ctimeMs]); } catch { continue; }
        const checked = localChecks.get(task);
        if (checked?.binding === target.binding && checked.generation === generation) continue;
        localChecks.set(task, { binding:target.binding, generation });
        try { if (apply(task, marker, target.binding, readClaudeLocalTitleSource(target,now).source)) changed++; } catch { /* Unreadable is not native absence. */ }
        continue;
      }
    }
    return changed;
  }
  return { refresh, stats: () => ({ pending:entries.size, active:flights.size }), drain: () => Promise.allSettled([...flights]), close: async () => { closed = true; entries.clear(); await Promise.allSettled([...flights]); } };
}
module.exports = { sameClaudeTitleResumeBinding, pendingTitleBindingMatches, noteClaudeTitleResume, TITLE_SOURCE_CAP, ownTitleRecord, readClaudeLocalTitleSource, titleTarget, noteClaudeTitleLink, claudeTitleEditBindingMatches, noteClaudeTitleUserEdit, createClaudeNativeTitles };
