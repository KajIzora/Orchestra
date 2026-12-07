'use strict';

// A Grok CLI 2.0.9 (unified store) binding reads its meta.json title and its turns' prompts instead (readUnified).
//
// A local grok session names itself (summary.json session_summary) a few seconds after it starts
// and can rename itself after a later turn; each turn's prompt lands in updates.jsonl. The picker
// link seeds the task title (chat_title) and the binding's prompt preview (last_user_preview) once,
// from whatever the run was labelled with at that instant (its prompt, or its session id before the
// prompt flushed). This reader keeps both following the linked session's own native files for an
// active, paused or completed local binding:
//   - title   -> task.live_chat_title (the header already prefers it over the link-time chat_title;
//                a manual title still wins in the client)
//   - preview -> binding.last_user_preview = the latest HUMAN prompt row the production updates
//                parser emits (automatic prompts never replace it)
// Reads are bounded: the caller polls every local grok task (completed ones too) each watch pass, so
// each session keeps a small entry with the size/mtime signature of summary.json and updates.jsonl and
// nothing is reread while both are unchanged (two stats per session per pass); a changed summary is
// reread whole, a grown updates.jsonl forward from the last complete line (cold read tail-bounded).
// Entries are small (bounded title/preview, the parser's bounded state) and the cache is a large LRU,
// so a board with many grok tasks never falls back to cold reads.

const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const {
  assertAllowedGrokSessionDir, grokUpdatesPath, parseGrokUpdatesRecords, readGrokSummary,
} = require('./grok_session_tracker');
const { readAuditForward } = require('./cowork_live_adapter');
const { CAPS, clamp } = require('./live_turn_normalizer');

const MAX_SESSIONS = 4096;
const DEFAULT_MAX_BYTES = 512 * 1024;

function isLocalGrokBinding(wt) {
  return !!(wt && typeof wt === 'object' && wt.kind === 'ide_agent' && wt.provider === 'grok'
    && (wt.source == null || wt.source === '' || wt.source === 'local') && !wt.host && !wt.remote_host
    && typeof wt.session_dir === 'string' && wt.session_dir.trim()
    && typeof wt.session_id === 'string' && wt.session_id.trim());
}

function isGrokIdentityBinding(wt) { return isLocalGrokBinding(wt); }

function ownedBy(record, sessionId) {
  return [record, record && record.params].every(obj => !obj || typeof obj !== 'object'
    || ['session_id', 'sessionId'].every(key => !Object.hasOwn(obj, key) || obj[key] === sessionId));
}

function createGrokNativeIdentityReader(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_BYTES;
  const readForward = typeof options.readForward === 'function' ? options.readForward : readAuditForward;
  const readSummary = typeof options.readSummary === 'function' ? options.readSummary : readGrokSummary;
  const maxSessions = Number.isSafeInteger(options.maxSessions) && options.maxSessions > 0 ? options.maxSessions : MAX_SESSIONS;
  const cache = new Map();

  // A unified-store session (Grok CLI 2.0.9, <grok home>/agent-host/sessions/<uuid>): title = meta.json title
  // (else the listing projection's), preview = the latest human prompt of its turns (lib/grok_unified_io.js;
  // reads are cached by the store's file signature, so an unchanged session costs three stats).
  function readUnified(wt) {
    const identity = require('./grok_unified_io').readUnifiedGrokIdentity(wt, { homeDir, source: options.unifiedSource || null });
    return identity ? { session_id: identity.session_id, title: clamp(identity.title, CAPS.promptText),
      prompt_preview: clamp(identity.prompt_preview, CAPS.promptText) } : null;
  }

  async function read(wt) {
    if (!isLocalGrokBinding(wt)) return null;
    let dir;
    try { dir = assertAllowedGrokSessionDir(wt.session_dir, homeDir); } catch { return readUnified(wt); }
    if (path.basename(dir) !== wt.session_id) return null;
    const key = JSON.stringify([dir, wt.session_id]);
    let st = cache.get(key);
    if (st) cache.delete(key); // LRU: re-inserted below as most recent
    else st = { updOffset: null, updSig: '', parser: {}, prompt: '', title: '', summarySig: '' };
    cache.set(key, st);
    while (cache.size > maxSessions) cache.delete(cache.keys().next().value);
    const sigOf = stat => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    try {
      const stat = await fsp.stat(path.join(dir, 'summary.json'));
      const sig = sigOf(stat);
      if (sig !== st.summarySig) {
        const summary = await readSummary(dir);
        // An identity mismatch states nothing rather than borrowing another session's name.
        if (summary && (!summary.session_id || summary.session_id === wt.session_id)) st.title = clamp(summary.session_summary || '', CAPS.promptText);
        st.summarySig = sig;
      }
    } catch { /* absent summary: no native name yet */ }
    try {
      const updatesPath = grokUpdatesPath(dir);
      const stat = await fsp.stat(updatesPath);
      const sig = sigOf(stat);
      if (sig !== st.updSig) {
        // A replaced or truncated file restarts from a cold (tail-bounded) read with a fresh parser.
        const [dev, ino] = st.updSig.split(':');
        if (st.updSig && (`${stat.dev}` !== dev || `${stat.ino}` !== ino || (Number.isFinite(st.updOffset) && stat.size < st.updOffset))) {
          st.updOffset = null; st.parser = {};
        }
        const result = await readForward(updatesPath, st.updOffset, maxBytes);
        if (result && Number.isFinite(result.offset)) st.updOffset = result.offset;
        const records = (result && Array.isArray(result.records) ? result.records : []).filter(record => ownedBy(record, wt.session_id));
        const { events } = parseGrokUpdatesRecords(records, st.parser);
        for (const event of events) {
          if (event.kind === 'prompt' && (!event.prompt_origin || event.prompt_origin === 'human') && event.text) st.prompt = clamp(event.text, CAPS.promptText);
        }
        st.updSig = sig;
      }
    } catch { /* pre-first-flush or unreadable updates: keep the last native preview */ }
    return { session_id: wt.session_id, title: st.title, prompt_preview: st.prompt };
  }

  return { read, _cache: cache };
}

/** Apply one native identity reading to its own task/binding. Returns true when anything changed. */
function applyGrokNativeIdentity(task, binding, identity) {
  if (!task || !binding || !identity || identity.session_id !== binding.session_id) return false;
  let changed = false;
  if (identity.title && task.live_chat_title !== identity.title) {
    task.live_chat_title = identity.title;
    changed = true;
  }
  if (identity.prompt_preview && binding.last_user_preview !== identity.prompt_preview) {
    binding.last_user_preview = identity.prompt_preview;
    changed = true;
  }
  return changed;
}

module.exports = { MAX_SESSIONS, createGrokNativeIdentityReader, applyGrokNativeIdentity, isLocalGrokBinding, isGrokIdentityBinding };
