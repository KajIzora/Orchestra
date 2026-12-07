'use strict';

/**
 * Antigravity (AGY) frontend attribution: which native frontend owns a conversation.
 *
 * Four frontends share one hook script and one hook payload shape (docs/Maintenance/
 * 2026-10-09-agy-family-refresh.md, "Native identities"):
 *
 *   frontend    data root                      trajectory_meta.source
 *   agy-cli     ~/.gemini/antigravity-cli      17 CLI
 *   agy-ide     ~/.gemini/antigravity-ide      1 CASCADE_CLIENT (UI)
 *   agy-app     ~/.gemini/antigravity          1 CASCADE_CLIENT (UI), 19 AGENT_API (agentapi driver)
 *   agy-plugin  ~/.gemini/antigravity          22 VSCODE (Google Antigravity extension hub in Cursor)
 *
 * The CLI and IDE data roots are private to their frontend, so the root decides. The app and the
 * Cursor plugin hub SHARE `~/.gemini/antigravity`; only the conversation DB's `trajectory_meta.source`
 * (written once at creation, never changed) tells them apart. A shared-root conversation whose
 * source cannot be read, is unknown, or is a SUBAGENT (16) without a resolvable parent stays
 * unattributed ('') — it is never assumed to be the app.
 *
 * Forwarded hook hints (`agy_host_bundle_id`, `agy_vscode_host`, `agy_hub`, stamped by
 * lib/gemini_hook_script.js from the hook process environment) never override a decision: the
 * hook process can inherit another app's environment (a CLI started from Cursor's terminal, an
 * IDE launched from a shell that exported ANTIGRAVITY_VSCODE_HOST), so
 *   - the antigravity-cli and antigravity-ide roots decide by root alone, whatever the hints say;
 *   - on the shared root a readable local DB source decides alone;
 *   - REMOTE shared-root plugin events require exact fresh host/root/CID/native source22 proof;
 *     hints never admit or override that remote source proof;
 *     absent or stale proof stays unknown, regardless of forwarded branding or hints.
 * Callers that keep a per-conversation kind (lib/gemini_hook_store.js) never downgrade an already
 * definite kind on a later event.
 *
 * Reads are strictly read-only (`/usr/bin/sqlite3 -readonly`, bounded timeout/output; an
 * `immutable=1` retry only for a sidecar-less checkpointed DB, the same invariant as
 * readAgyDbRowsWithImmutableFallback in lib/antigravity_cli_tracker.js). The first open is
 * `file:…?mode=ro&readonly_shm=1` (W48/R24-4, lib/agy_db_sidecars.js), which never creates or writes
 * a sidecar; a DB whose -wal has no -shm is not opened at all and reads as unreadable (null), like
 * any failed read. A definite source is
 * cached per (dbPath, conversation) for the process lifetime; failures are cached briefly so hot
 * callers do not respawn sqlite on every tick.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { agyDbWalWithoutShm, agyDbReadTarget } = require('./agy_db_sidecars');
const { isAgyHubPlaceholderRow } = require('./agy_trajectory_meta');

const SQLITE_BIN = '/usr/bin/sqlite3';
const READ_TIMEOUT_MS = 1000;
const READ_MAX_BUFFER = 64 * 1024;
const NEGATIVE_TTL_MS = 3000;
const SOURCE_CACHE_MAX = 4096;
const MAX_PARENT_DEPTH = 4;

const AGY_TRAJECTORY_SOURCE = Object.freeze({
  UNSPECIFIED: 0,
  CASCADE_CLIENT: 1,
  INTERACTIVE_CASCADE: 12,
  SDK: 15,
  SUBAGENT: 16,
  CLI: 17,
  JETBOX: 18,
  AGENT_API: 19,
  CIDER: 20,
  GEMINI_APP: 21,
  VSCODE: 22,
  VISUAL_STUDIO: 23,
});

const AGY_FRONTEND_KINDS = Object.freeze(['app', 'cli', 'plugin', 'ide']);

// data-root directory name under ~/.gemini → root kind. 'shared' = app + plugin hub.
const ROOT_DIRS = Object.freeze({
  'antigravity-cli': 'cli',
  'antigravity-ide': 'ide',
  antigravity: 'shared',
});
const ROOT_DIR_FOR_KIND = Object.freeze({ cli: 'antigravity-cli', ide: 'antigravity-ide', shared: 'antigravity' });

const PLATFORM_FOR_KIND = Object.freeze({ app: 'agy-app', cli: 'agy-cli', plugin: 'agy-plugin', ide: 'agy-ide' });
const SURFACE_FOR_KIND = Object.freeze({ app: 'desktop', cli: 'cli', plugin: 'plugin', ide: 'ide' });

const CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ROOT_PATH_RE = /^(.*?)[\\/](antigravity(?:-cli|-ide)?)[\\/](brain|conversations)(?:[\\/](.*))?$/;

const APP_BUNDLE_ID = 'com.google.antigravity';
const IDE_BUNDLE_ID = 'com.google.antigravity-ide';
const CURSOR_BUNDLE_ID = 'com.todesktop.230313mzl4w4u92';

function normalizeConversationId(value) {
  const id = String(value == null ? '' : value).trim();
  return CONVERSATION_ID_RE.test(id) ? id : '';
}

/**
 * Parse an AGY brain/conversations path into its data root.
 * @returns {{ rootKind: 'cli'|'ide'|'shared'|'', rootDir: string, parentDir: string, conversationId: string }}
 */
function agyDataRootFromPath(value) {
  const empty = { rootKind: '', rootDir: '', parentDir: '', conversationId: '' };
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) return empty;
  const m = value.trim().match(ROOT_PATH_RE);
  if (!m) return empty;
  const rootKind = ROOT_DIRS[m[2]] || '';
  if (!rootKind) return empty;
  const first = String(m[4] || '').split(/[\\/]/)[0] || '';
  const conversationId = normalizeConversationId(m[3] === 'conversations' ? first.replace(/\.db(?:-wal|-shm)?$/, '') : first);
  const sep = value.includes('\\') && !value.includes('/') ? '\\' : '/';
  return { rootKind, rootDir: `${m[1]}${sep}${m[2]}`, parentDir: m[1], conversationId };
}

/** 'cli' | 'ide' | 'shared' | '' from a brain or conversations path. */
function agyDataRootKindFromPath(value) {
  return agyDataRootFromPath(value).rootKind;
}

function agyConversationsDirForRoot(rootKind, homeDir = os.homedir()) {
  const dir = ROOT_DIR_FOR_KIND[rootKind];
  return dir ? path.join(homeDir, '.gemini', dir, 'conversations') : '';
}

function agyBrainRootForRoot(rootKind, homeDir = os.homedir()) {
  const dir = ROOT_DIR_FOR_KIND[rootKind];
  return dir ? path.join(homeDir, '.gemini', dir, 'brain') : '';
}

/** The conversation DB for a brain/conversations path (same data root), or ''. */
function agyConversationDbPathFromPath(value, conversationId = '') {
  const parsed = agyDataRootFromPath(value);
  const cid = normalizeConversationId(conversationId) || parsed.conversationId;
  if (!parsed.rootKind || !cid) return '';
  return path.join(parsed.rootDir, 'conversations', `${cid}.db`);
}

/* ------------------------------------------------------------- source reader */

const sourceCache = new Map(); // `${dbPath}\0${cid}` -> { source:number|null, atMs }

function cacheSet(key, value) {
  if (sourceCache.size >= SOURCE_CACHE_MAX) sourceCache.clear();
  sourceCache.set(key, value);
}

function hasWalSidecar(dbPath) {
  return ['-wal', '-shm'].some((suffix) => {
    try { fs.statSync(`${dbPath}${suffix}`); return true; } catch { return false; }
  });
}

function immutableUri(dbPath) {
  const encoded = String(dbPath).replace(/%/g, '%25').replace(/\?/g, '%3F').replace(/#/g, '%23');
  return `file:${encoded}?immutable=1`;
}

function runSqlite(target, sql) {
  return execFileSync(SQLITE_BIN, ['-readonly', '-json', target, sql], {
    timeout: READ_TIMEOUT_MS,
    maxBuffer: READ_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'ignore'],
    encoding: 'utf8',
  });
}

function parseSourceRows(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return null;
  const rows = JSON.parse(trimmed);
  if (!Array.isArray(rows)) return null;
  const values = new Set();
  for (const row of rows) {
    const n = Number(row && row.source);
    if (!Number.isSafeInteger(n) || n < 0) return null;
  }
  // A native hub's placeholder row (trajectory_type 0, source 0; lib/agy_trajectory_meta.js) beside the
  // frontend's own row is not a claim: the own row decides. A placeholder alone keeps its source 0 (no frontend).
  const own = rows.filter((row) => !isAgyHubPlaceholderRow(row));
  for (const row of own.length ? own : rows) values.add(Number(row.source));
  // One conversation, one creation source. Several distinct values are not a decision.
  return values.size === 1 ? [...values][0] : null;
}

/**
 * Read-only `trajectory_meta.source` for one conversation DB, or null when unreadable/absent/
 * ambiguous. Definite values are cached for the process lifetime (source is set at creation).
 * A -wal without a -shm is unreadable now (W48): null, without opening the DB, under the same
 * brief negative cache, and read again once the provider has recreated its -shm. null is never a
 * frontend decision (resolveAgyFrontend: basis 'source_unreadable', kind '').
 */
function readAgyTrajectorySource(dbPath, conversationId, options = {}) {
  const cid = normalizeConversationId(conversationId);
  if (!cid || typeof dbPath !== 'string' || !path.isAbsolute(dbPath) || dbPath.includes('\0')) return null;
  const key = `${dbPath}\0${cid}`;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const cached = sourceCache.get(key);
  if (cached && (cached.source != null || nowMs - cached.atMs < NEGATIVE_TTL_MS)) return cached.source;
  let source = null;
  try {
    const st = fs.statSync(dbPath);
    // W48: a -wal without a -shm is not opened (null, read again after the TTL); otherwise the read-only
    // URI (it cannot create or write the -shm), then the immutable retry only with no -wal/-shm at all.
    if (st.isFile() && st.size >= 16 && !agyDbWalWithoutShm(dbPath)) {
      // cid is validated to [A-Za-z0-9._-]: no quoting hazard inside the literal.
      // Every column (an older schema without trajectory_type still reads; such a row is never a placeholder).
      const sql = `SELECT * FROM trajectory_meta WHERE cascade_id = '${cid}';`;
      let stdout;
      try {
        // A rollback-mode write in progress (a -journal alone) is refused there: the immutable read below takes no lock.
        stdout = runSqlite(agyDbReadTarget(dbPath), sql);
      } catch (err) {
        if (hasWalSidecar(dbPath)) throw err; // live DB: never immutable-open
        stdout = runSqlite(immutableUri(dbPath), sql);
      }
      source = parseSourceRows(stdout);
    }
  } catch {
    source = null;
  }
  cacheSet(key, { source, atMs: nowMs });
  return source;
}

function clearAgyFrontendCache() {
  sourceCache.clear();
}

/* ----------------------------------------------------------------- hints */

/** Minimal non-secret frontend hints from a hook body (top level or nested payload). */
function agyFrontendHintsFromBody(body) {
  const b = body && typeof body === 'object' ? body : {};
  const p = b.payload && typeof b.payload === 'object' && !Array.isArray(b.payload) ? b.payload : {};
  const pick = (k) => (typeof b[k] === 'string' ? b[k] : typeof p[k] === 'string' ? p[k] : '').trim();
  const bundle = pick('agy_host_bundle_id');
  return {
    hostBundleId: /^[A-Za-z0-9.-]{1,128}$/.test(bundle) ? bundle : '',
    vscodeHost: pick('agy_vscode_host') === '1',
    hub: pick('agy_hub') === '1',
  };
}

/**
 * Diagnostic only (never used to change a decision): true when the hints contradict `kind`. Bundle ids alone never contradict 'cli' (a CLI may run in
 * any app's integrated terminal); ANTIGRAVITY_VSCODE_HOST is set only for the plugin hub.
 */
function agyHintsContradictKind(kind, hints) {
  const h = hints && typeof hints === 'object' ? hints : {};
  if (!kind) return false;
  if (h.vscodeHost) return kind !== 'plugin';
  const bundle = String(h.hostBundleId || '');
  if (kind === 'plugin') return bundle === APP_BUNDLE_ID || bundle === IDE_BUNDLE_ID;
  if (kind === 'app') return bundle === IDE_BUNDLE_ID || bundle === CURSOR_BUNDLE_ID;
  if (kind === 'ide') return bundle === APP_BUNDLE_ID || bundle === CURSOR_BUNDLE_ID;
  return false;
}

/* --------------------------------------------------------------- resolver */

function kindForSharedSource(source) {
  if (source === AGY_TRAJECTORY_SOURCE.VSCODE) return 'plugin';
  if (source === AGY_TRAJECTORY_SOURCE.CASCADE_CLIENT || source === AGY_TRAJECTORY_SOURCE.AGENT_API) return 'app';
  return '';
}

/**
 * Resolve the AGY frontend for a conversation.
 *
 * @param {object} input
 * @param {string} [input.path]            brain artifact dir, transcript or conversation DB path
 * @param {string} [input.conversationId]  required when `path` carries none
 * @param {string} [input.homeDir]         to probe the three local data roots when no path is known
 * @param {object} [input.hints]           agyFrontendHintsFromBody(...); evidence only for remote shared-root events
 * @param {string} [input.parentConversationId] SUBAGENT (16) children inherit their root's frontend
 * @param {boolean} [input.remote]         the data lives on another host: never read local DBs
 * @param {(dbPath:string, cid:string) => number|null} [input.readSource] injectable reader
 * @returns {{ kind: ''|'app'|'cli'|'plugin'|'ide', rootKind: string, source: number|null, basis: string }}
 */
function resolveAgyFrontend(input = {}) {
  const readSource = typeof input.readSource === 'function' ? input.readSource : readAgyTrajectorySource;
  const hints = input.hints || null;
  let parsed = agyDataRootFromPath(input.path);
  const conversationId = normalizeConversationId(input.conversationId) || parsed.conversationId;
  let dbPath = parsed.rootKind && conversationId ? path.join(parsed.rootDir, 'conversations', `${conversationId}.db`) : '';

  // No path: find the conversation's DB under exactly one local data root.
  if (!parsed.rootKind && conversationId && !input.remote) {
    const homeDir = typeof input.homeDir === 'string' && input.homeDir ? input.homeDir : os.homedir();
    const found = [];
    for (const rootKind of ['cli', 'ide', 'shared']) {
      const candidate = path.join(agyConversationsDirForRoot(rootKind, homeDir), `${conversationId}.db`);
      try { if (fs.statSync(candidate).isFile()) found.push({ rootKind, candidate }); } catch { /* absent */ }
    }
    if (found.length !== 1) return { kind: '', rootKind: '', source: null, basis: found.length ? 'ambiguous_root' : 'no_root' };
    parsed = agyDataRootFromPath(found[0].candidate);
    dbPath = found[0].candidate;
  }

  // Hints never override a root or DB decision (see the header).
  const out = (kind, source, basis) => ({ kind, rootKind: parsed.rootKind, source, basis });

  if (parsed.rootKind === 'cli') return out('cli', null, 'data_root');
  if (parsed.rootKind === 'ide') return out('ide', null, 'data_root');
  if (parsed.rootKind !== 'shared') return { kind: '', rootKind: '', source: null, basis: 'no_root' };
  if (input.remote) {
    if (typeof input.path !== 'string' || !path.posix.isAbsolute(input.path) || path.posix.normalize(input.path) !== input.path
      || /[\0\r\n]/.test(input.path) || parsed.conversationId && parsed.conversationId !== conversationId
      || input.host && input.sourceHost && input.host !== input.sourceHost)
      return { kind: '', rootKind: 'shared', source: null, basis: 'remote_source_contradiction' };
    return { kind: '', rootKind: 'shared', source: null, basis: 'remote_source_unavailable' };
  }
  if (!dbPath) return { kind: '', rootKind: 'shared', source: null, basis: 'source_unavailable' };

  let source = null;
  try { source = readSource(dbPath, conversationId); } catch { source = null; }
  if (!Number.isSafeInteger(source)) return { kind: '', rootKind: 'shared', source: null, basis: 'source_unreadable' };
  if (source === AGY_TRAJECTORY_SOURCE.SUBAGENT) {
    const depth = Number.isInteger(input._depth) ? input._depth : 0;
    const parentId = normalizeConversationId(input.parentConversationId);
    if (!parentId || parentId === conversationId || depth >= MAX_PARENT_DEPTH) {
      return { kind: '', rootKind: 'shared', source, basis: 'subagent_unlinked' };
    }
    const parent = resolveAgyFrontend({
      path: path.join(parsed.rootDir, 'conversations', `${parentId}.db`),
      conversationId: parentId,
      readSource,
      _depth: depth + 1,
    });
    return out(parent.kind, source, parent.kind ? 'subagent_parent' : 'subagent_parent_unknown');
  }
  const kind = kindForSharedSource(source);
  return out(kind, source, kind ? 'trajectory_source' : 'source_unknown');
}

/** Convenience: just the kind string. */
function resolveAgyFrontendKind(input = {}) {
  return resolveAgyFrontend(input).kind;
}

function agyPlatformIdForKind(kind) {
  return PLATFORM_FOR_KIND[kind] || '';
}

function agySurfaceForKind(kind) {
  return SURFACE_FOR_KIND[kind] || '';
}

/** Kind claimed by an already-stamped surface/platform string ('' when none). */
function agyKindFromSurface(surface) {
  const s = String(surface || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'plugin' || s === 'agy-plugin' || s === 'agy_plugin') return 'plugin';
  if (s === 'ide' || s === 'agy-ide' || s === 'agy_ide') return 'ide';
  if (s === 'cli' || s === 'agy-cli' || s === 'agy_cli') return 'cli';
  if (s === 'desktop' || s === 'app' || s === 'agy-app' || s === 'agy_app') return 'app';
  return '';
}

/* ------------------------------------------------- historical recordings (offline replay) */

/**
 * A banked recording's frontend is a historical fact: its bank surface (`bank_provider`
 * agy-app / agy-cli / agy-plugin / agy-ide) names it. Offline replay, grading and capture pass it
 * on the watch they build from the recording under this Symbol key, so the result never depends on
 * whether the replaying machine happens to hold (or lack) a conversation DB at the recorded path
 * (e.g. agy-app recordings whose watch_link names ~/.gemini/antigravity/... with no surface).
 * A Symbol cannot arrive in JSON (API bodies, persisted state), so a LIVE watch never carries it
 * and live attribution never falls back to agy-app from a path alone.
 */
const AGY_RECORDED_FRONTEND = Symbol('orchestra.agyRecordedFrontend');
const KIND_FOR_BANK_PROVIDER = Object.freeze({ 'agy-app': 'app', 'agy-cli': 'cli', 'agy-plugin': 'plugin', 'agy-ide': 'ide' });

/** 'app'|'cli'|'plugin'|'ide' for an AGY bank surface (recording.bank_provider), else ''. */
function agyKindForBankProvider(bankProvider) {
  return KIND_FOR_BANK_PROVIDER[String(bankProvider || '').trim().toLowerCase().replace(/_/g, '-')] || '';
}

/**
 * The watch an offline replay builds from a recording, carrying the recording's own frontend
 * (see AGY_RECORDED_FRONTEND). Non-AGY recordings and watches are returned unchanged (same object).
 * @param {object} watch       the watch built from recording.watch_link (copied, never mutated)
 * @param {string} bankProvider recording.bank_provider (a parallel leg passes its bundle's)
 */
function agyWatchWithRecordedFrontend(watch, bankProvider) {
  const kind = agyKindForBankProvider(bankProvider);
  const provider = String(watch?.provider || '').trim().toLowerCase();
  if (!kind || !watch || typeof watch !== 'object' || !['gemini', 'gemini_cli'].includes(provider)) return watch;
  return { ...watch, [AGY_RECORDED_FRONTEND]: kind };
}

/**
 * A resolveAgyFrontend replacement for a replay hook store: every conversation of the recording
 * (its root and its sub-agents) belongs to the recording's frontend. null for a non-AGY surface.
 */
function agyRecordedFrontendResolver(bankProvider) {
  const kind = agyKindForBankProvider(bankProvider);
  if (!kind) return null;
  return (input = {}) => ({ kind, rootKind: agyDataRootKindFromPath(input.path), source: null, basis: 'recording' });
}

function recordedKindOf(w) {
  const kind = w && w[AGY_RECORDED_FRONTEND];
  return AGY_FRONTEND_KINDS.includes(kind) ? kind : '';
}

/**
 * Frontend kind for an AGY watch / picker row. The transcript's data root and (for the shared
 * root) the conversation DB source decide; a surface stamped at link time is only used when the
 * DB cannot be read. Returns '' when the frontend is unknown — callers must not assume the app.
 * An offline-replay watch built from a recording carries the recording's own frontend, which wins.
 */
function agyFrontendKindForWatch(wt, options = {}) {
  const w = wt && typeof wt === 'object' ? wt : {};
  const recorded = recordedKindOf(w);
  if (recorded) return recorded;
  const claimed = agyKindFromSurface(options.surface !== undefined ? options.surface : w.surface);
  const transcript = String(w.transcript_path || '');
  const rootKind = agyDataRootKindFromPath(transcript);
  if (rootKind === 'cli' || rootKind === 'ide') return rootKind;
  if (rootKind === 'shared') {
    const remote = w.source === 'ssh' || !!w.host || !!w.remote_host;
    const resolved = resolveAgyFrontend({
      path: transcript,
      conversationId: w.session_id || w.conversation_id || '',
      remote, host: w.host || w.remote_host || '', workspace_path: w.workspace_path || w.workspacePath || '',
      parentConversationId:w.parent_session_id||w.parent_conversation_id||'',
      readSource: options.readSource,
    });
    if (resolved.kind) return resolved.kind;
    if (resolved.basis === 'source_unreadable' || resolved.basis === 'source_unavailable') {
      return claimed === 'app' || claimed === 'plugin' ? claimed : '';
    }
    return '';
  }
  return claimed;
}

/**
 * Frontend kind of a LOCAL Antigravity watch, for readers that admit only some frontends.
 * agyFrontendKindForWatch decides (the offline-replay recorded frontend, the transcript's data root,
 * the shared root's conversation-DB trajectory source, and an explicitly stated frontend only when
 * that DB cannot be read); the display surface never decides on its own. The production picker stamps
 * the app as surface 'desktop' (SURFACE_FOR_KIND), the same 'desktop' an older picker stamped for a
 * Cursor-plugin conversation, and an API or session-script link may state no surface at all.
 * So a stated 'desktop' never decides app versus plugin (R15-1): with the DB unreadable (sqlite
 * error or timeout, permissions, a missing file) or no AGY data root, a 'desktop' or surface-less
 * watch is unknown ('') and refused. An explicit 'app'/'agy-app'/'cli' keeps that fallback: before
 * W30 these readers admitted exactly those stated values with no DB read, and no picker ever stamped
 * a plugin conversation with them; a readable DB still overrides them (source 22 is the plugin).
 * A non-AGY, SSH or remote-host watch returns '': callers keep their own remote rules.
 */
function agyLocalWatchFrontendKind(wt, options = {}) {
  const w = wt && typeof wt === 'object' ? wt : null;
  if (!w || w.kind !== 'ide_agent' || !['gemini', 'gemini_cli'].includes(w.provider)) return '';
  if ((w.source || 'local') !== 'local' || w.host || w.remote_host) return '';
  const stated = options.surface !== undefined ? options.surface : w.surface;
  const surface = String(stated || '').trim().toLowerCase() === 'desktop' ? '' : stated;
  return agyFrontendKindForWatch(w, { ...options, surface });
}

/**
 * Platform id for a gemini-provider watch. The transcript's data root decides cli/ide; the shared
 * root is agy-app or agy-plugin by DB source; unknown shared-root frontend → ''. A watch with no AGY
 * data root keeps its stamped surface (legacy default agy-cli, e.g. Gemini CLI ~/.gemini/tmp).
 */
function agyPlatformIdForGeminiWatch(wt, surface, options = {}) {
  const w = wt && typeof wt === 'object' ? wt : {};
  const recorded = recordedKindOf(w);
  if (recorded) return agyPlatformIdForKind(recorded);
  const s = String(surface !== undefined ? surface : w.surface || '').trim().toLowerCase();
  const claimed = agyKindFromSurface(s) || (s.includes('plugin') ? 'plugin' : s.includes('app') ? 'app' : '');
  if (!agyDataRootKindFromPath(String(w.transcript_path || ''))) return agyPlatformIdForKind(claimed) || 'agy-cli';
  return agyPlatformIdForKind(agyFrontendKindForWatch(w, { surface: claimed, readSource: options.readSource }));
}

module.exports = {
  AGY_TRAJECTORY_SOURCE,
  AGY_FRONTEND_KINDS,
  APP_BUNDLE_ID,
  IDE_BUNDLE_ID,
  CURSOR_BUNDLE_ID,
  agyDataRootFromPath,
  agyDataRootKindFromPath,
  agyConversationsDirForRoot,
  agyBrainRootForRoot,
  agyConversationDbPathFromPath,
  readAgyTrajectorySource,
  clearAgyFrontendCache,
  agyFrontendHintsFromBody,
  agyHintsContradictKind,
  resolveAgyFrontend,
  resolveAgyFrontendKind,
  agyPlatformIdForKind,
  agySurfaceForKind,
  agyKindFromSurface,
  agyFrontendKindForWatch,
  agyLocalWatchFrontendKind,
  agyPlatformIdForGeminiWatch,
  AGY_RECORDED_FRONTEND,
  agyKindForBankProvider,
  agyWatchWithRecordedFrontend,
  agyRecordedFrontendResolver,
};
