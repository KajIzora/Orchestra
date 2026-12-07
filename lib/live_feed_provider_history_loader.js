'use strict';

/*
 * Local, read-only bridge from an attributed watch to provider-owned durable artifacts.
 *
 * The parsers live in live_feed_provider_backfill.js and deliberately perform no I/O. This layer
 * applies the production path guards, bounds every read, and returns a normalized reconstruction
 * for one exact watch binding. SSH watches are absent-honest here (SSH tracking was removed).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { assertAllowedClaudeTranscriptPath } = require('./claude_tracker');
const { assertAllowedCoworkAuditPath } = require('./claude_cowork_tracker');
const { assertAllowedCodexTranscriptPath } = require('./codex_tracker');
const { loadLocalAgyHistoryWithLease } = require('./agy_history_source_lease');
const {questionFileLease,hasNativeParentQuestion,tagQuestionHistory,watchSourceScope}=require('./grok_native_question');
const {
  assertAllowedGrokSessionDir,
  grokEventsPath,
  grokUpdatesPath,
  grokSummaryPath,
} = require('./grok_session_tracker');
const {
  ARTIFACT_FAMILIES,
  artifactFamilyForWatch,
  reconstructProviderHistory,
  leaseClaudeNativeHumanPrompts,
} = require('./live_feed_provider_backfill');

const DEFAULT_MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;

// The bounded tail plus whether it starts at byte 0 (complete_from_start): a tail that dropped the
// file's head also dropped its first records.
function readBoundedJsonlTailInfo(filePath, maxBytes, withSourceMtime = false) {
  const pathStat = fs.statSync(filePath);
  if (!pathStat.isFile() || pathStat.size <= 0) return { text: '', complete_from_start: true };
  const descriptor = fs.openSync(filePath, 'r');
  try {
    const stat = withSourceMtime ? fs.fstatSync(descriptor) : pathStat;
    if (!stat.isFile() || stat.size <= 0) return { text: '', complete_from_start: true };
    const length = Math.min(stat.size, maxBytes);
    const start = stat.size - length;
    const buffer = Buffer.alloc(length);
    const bytesRead = fs.readSync(descriptor, buffer, 0, length, start);
    let text = buffer.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const newline = text.indexOf('\n');
      text = newline === -1 ? '' : text.slice(newline + 1);
    }
    if (!withSourceMtime) return { text, complete_from_start: start === 0 };
    const end = fs.fstatSync(descriptor);
    const unchanged = bytesRead === length && end.size === stat.size && end.mtimeMs === stat.mtimeMs
      && end.ctimeMs === stat.ctimeMs;
    return { text, complete_from_start: start === 0, source_mtime_ms: unchanged ? stat.mtimeMs : null };
  } finally {
    fs.closeSync(descriptor);
  }
}
function readBoundedJsonlTail(filePath, maxBytes) {
  return readBoundedJsonlTailInfo(filePath, maxBytes).text;
}

function readOptionalJson(filePath, maxBytes) {
  try {
    const text = readBoundedJsonlTail(filePath, maxBytes);
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// Bounded same-user output-descriptor observation. Failure or partial reads are unknown,
// never an empty census; remote watches must use their own attributed source acquisition.
function acquireClaudeTaskOutputs(options = {}) {
  const platform = options.platform || process.platform;
  const paths = new Set();
  if (platform === 'darwin') {
    try {
      const args = ['-nP', '-Fpn', '-a', '-u', String(process.getuid()), '-d', '1,2'];
      const limits = { encoding: 'utf8', timeout: 1000, maxBuffer: 2 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] };
      const result = options.execFileSync ? { status: 0, stdout: options.execFileSync('/usr/sbin/lsof', args, limits), stderr: '' }
        : (options.spawnSync || spawnSync)('/usr/sbin/lsof', args, limits);
      if (result.status !== 0 || result.error || String(result.stderr || '').trim()) return null;
      for (const line of String(result.stdout).split('\n')) if (line.startsWith('n') && /\/tasks\/[^/]+\.output(?: \(deleted\))?$/.test(line.slice(1))) paths.add(line.slice(1));
      return paths;
    } catch { return null; }
  }
  if (platform !== 'linux') return null;
  const started = Date.now();
  try {
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      if (Date.now() - started > 500) return null;
      try {
        if (fs.statSync(`/proc/${pid}`).uid !== process.getuid()) continue;
        for (const fd of ['1', '2']) {
          let target;
          try { target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`); }
          catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) continue; return null; }
          if (/\/tasks\/[^/]+\.output(?: \(deleted\))?$/.test(target)) paths.add(target);
        }
      } catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) return null; }
    }
    return paths;
  } catch { return null; }
}
function idsForSession(paths, sessionId) {
  if (!(paths instanceof Set) || !/^[A-Za-z0-9_-]+$/.test(String(sessionId || ''))) return null;
  const pattern = new RegExp(`/${sessionId}/tasks/([^/]+)\\.output(?: \\(deleted\\))?$`);
  return new Set([...paths].flatMap(target => { const match = pattern.exec(target); return match ? [match[1]] : []; }));
}
function openClaudeTaskOutputIds(sessionId, options = {}) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(sessionId || ''))) return null;
  return idsForSession(acquireClaudeTaskOutputs(options), sessionId);
}

// One Grok session's history from its acquired texts, local or SSH. Ordinary history uses only the
// acquired text; a native primary question is tagged only under a lease over exactly those bytes.
function grokSessionHistory(wt, eventsText, updatesText, summary, acquireLease) {
  const history=reconstructProviderHistory({ watch: wt,eventsText,updatesText,summary });
  let questionRecords=[];
  if(history.generations.some(g=>g.events.some(e=>e.kind==='gate_open' && e.gate_kind==='question')))
    try {questionRecords=eventsText.split('\n').filter(Boolean).map(JSON.parse);} catch { /* unqualified */ }
  const source=watchSourceScope(wt);
  if(!source || !hasNativeParentQuestion(questionRecords,{...source,sessionId:wt.session_id}))return history;
  const questionLease=acquireLease();
  return questionLease ? tagQuestionHistory(history,eventsText,wt,questionLease) : history;
}

function createLocalProviderHistoryLoader(options = {}) {
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const maxBytes =
    Number.isInteger(options.maxArtifactBytes) && options.maxArtifactBytes > 0
      ? options.maxArtifactBytes
      : DEFAULT_MAX_ARTIFACT_BYTES;

  const questionLeases=new Map();
  // Grok 2.0.9 (unified store): the unified feed's own path guard (exactly <grok home>/agent-host/sessions/<uuid>, the
  // folder named by the watch's own session id), store read and row builder (lib/grok_unified_live_adapter.js).
  let grokUnifiedHistory = options.grokUnifiedHistory || null;
  const unifiedHistory = () => grokUnifiedHistory
    || (grokUnifiedHistory = require('./grok_unified_live_adapter').createGrokUnifiedHistoryReader({ homeDir }));
  // One bounded acquisition shared by every local session, including failed attempts.
  const acquisitionNow = typeof options.now === 'function' ? options.now : Date.now;
  let backgroundAcquisition = null;

  function load(watch, selection) {
    const wt = watch && typeof watch === 'object' ? watch : {};
    // SSH tracking was removed: an SSH watch has no history here, and never a local one.
    if (wt.source === 'ssh') return null;
    const family = artifactFamilyForWatch(wt);
    try {
      if (family === ARTIFACT_FAMILIES.CLAUDE_TRANSCRIPT) {
        const transcriptPath = assertAllowedClaudeTranscriptPath(wt.transcript_path, homeDir);
        // A cold archived hook clock needs a private lease over the acquired
        // native prefix. Benign appends keep that human; replacement, rewritten
        // bytes or a later human invalidate it. Reuse this same bounded reader.
        const stamp = () => fs.statSync(transcriptPath, { bigint: true });
        const signature = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
        const before = stamp(), acquired = readBoundedJsonlTailInfo(transcriptPath, maxBytes);
        const history = reconstructProviderHistory({ watch: wt, text: acquired.text });
        if (!acquired.complete_from_start || history.malformed_lines || signature(stamp()) !== signature(before)) return history;
        const humans = h => JSON.stringify(h.generations.flatMap(g => g.events).filter(e => e.kind === 'prompt' && !e.agent_id));
        const originalHumans = humans(history);
        let accepted = signature(before), prefix = acquired.text;
        return leaseClaudeNativeHumanPrompts(history, () => {
          try {
            const next = stamp();
            if (next.dev !== before.dev || next.ino !== before.ino || next.size < before.size) return false;
            if (signature(next) === accepted) return true;
            const read = readBoundedJsonlTailInfo(transcriptPath, maxBytes);
            if (!read.complete_from_start || !read.text.startsWith(prefix)
              || signature(stamp()) !== signature(next)) return false;
            const fresh = reconstructProviderHistory({ watch: wt, text: read.text });
            if (fresh.malformed_lines || humans(fresh) !== originalHumans) return false;
            prefix = read.text;
            accepted = signature(next);
            return true;
          } catch { return false; }
        });
      }
      if (family === ARTIFACT_FAMILIES.COWORK_AUDIT) {
        const auditPath = assertAllowedCoworkAuditPath(wt.audit_path || wt.transcript_path, homeDir);
        return reconstructProviderHistory({
          watch: wt,
          text: readBoundedJsonlTail(auditPath, maxBytes),
        });
      }
      if (family === ARTIFACT_FAMILIES.CODEX_ROLLOUT) {
        const transcriptPath = assertAllowedCodexTranscriptPath(wt.transcript_path, homeDir);
        return reconstructProviderHistory({
          watch: wt,
          text: readBoundedJsonlTail(transcriptPath, maxBytes),
        });
      }
      if (family === ARTIFACT_FAMILIES.AGY_TRANSCRIPT) {
        return loadLocalAgyHistoryWithLease(wt, {homeDir,maxBytes});
      }
      if (family === ARTIFACT_FAMILIES.GROK_SESSION) {
        // A 2.0.9 session store, told apart by its folder's shape (never a build): its rows as the unified feed builds
        // them. The 1.x guard below refuses that folder, and a 1.x folder is never claimed here.
        const unified = unifiedHistory();
        if (unified.claims(wt)) {
          const read = unified.history(wt);
          return read ? reconstructProviderHistory({ watch: wt, family: ARTIFACT_FAMILIES.GROK_UNIFIED_STORE, ops: read.ops,
            complete: read.complete }) : null;
        }
        const sessionDir = assertAllowedGrokSessionDir(wt.session_dir, homeDir);
        let updatesText = '';
        try { updatesText = readBoundedJsonlTail(grokUpdatesPath(sessionDir), maxBytes); } catch { /* optional */ }
        const eventsText=readBoundedJsonlTail(grokEventsPath(sessionDir), maxBytes);
        // Ordinary history uses only its existing acquired text. No extra
        // source hashing is performed unless a native primary question exists.
        return grokSessionHistory(wt, eventsText, updatesText, readOptionalJson(grokSummaryPath(sessionDir), maxBytes), () => {
          let questionLease=questionLeases.get(sessionDir);
          if(!questionLease?.current())questionLease=questionFileLease(sessionDir);
          if(!questionLease || !questionLease.matchesTexts([eventsText,updatesText]))return null;
          questionLeases.delete(sessionDir);questionLeases.set(sessionDir,questionLease);
          while(questionLeases.size>50)questionLeases.delete(questionLeases.keys().next().value);
          return questionLease;
        });
      }
    } catch {
      return null;
    }
    return null;
  }

  function observeBackgroundTasks(watch, tasks, nowMs) {
    const identity = { session_id: String(watch?.session_id || ''), source_host: '' };
    if (watch?.source === 'ssh') return { name: 'SourceObservation', body: { session_id: identity.session_id, source_host: String(watch?.host || watch?.remote_host || ''), available: false, open_ids: [] } };
    const at = acquisitionNow();
    if (!backgroundAcquisition || at < backgroundAcquisition.observed_ms || at - backgroundAcquisition.observed_ms >= 10000) {
      let paths = null;
      try { paths = (options.acquireTaskOutputs || acquireClaudeTaskOutputs)(); } catch { /* cache failure too */ }
      backgroundAcquisition = { paths: paths instanceof Set ? paths : null, observed_ms: at };
    }
    const ids = idsForSession(backgroundAcquisition.paths, identity.session_id);
    return { name: 'SourceObservation', body: { ...identity, available: ids instanceof Set,
      open_ids: ids instanceof Set ? [...ids] : [], acquired_ms: backgroundAcquisition.observed_ms } };
  }
  return { load, observeBackgroundTasks, maxArtifactBytes: maxBytes };
}

module.exports = {
  createLocalProviderHistoryLoader,
  openClaudeTaskOutputIds,
  acquireClaudeTaskOutputs,
  readBoundedJsonlTail,
  readBoundedJsonlTailInfo,
  DEFAULT_MAX_ARTIFACT_BYTES,
};
