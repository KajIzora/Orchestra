'use strict';

/*
 * agy_db_sidecars.js — how every LOCAL reader of an Antigravity (AGY) native SQLite store opens it with
 * /usr/bin/sqlite3, so that Orchestra never creates or writes a file in the provider's store (W48, R24-4).
 *
 * The open target (agyDbReadTarget):
 *   - a `-wal` with no `-shm`: not opened at all. The reader reports its own existing "unavailable,
 *     retry later" shape (the transient agyDbWalWithoutShmError, or null/[]/unknown where that is the
 *     reader's shape), never a negative fact, and reads again on its normal cadence. A provider that
 *     opens the DB normally recreates its `-shm`.
 *   - a `-journal` with neither a `-wal` nor a `-shm`, beside a DB whose header does not say WAL mode: not
 *     opened (the same transient error, reason 'rollback-write'). That is a rollback-mode write in progress,
 *     above all a new conversation DB's schema init before its switch to WAL; a reader's SHARED lock there
 *     fails the writer's commit "database is locked", and AGY CLI 1.3.4 then gives up its SQLite store for
 *     that conversation for good and writes only an opaque `.pb` (live agy-cli sub-agent-question-04,
 *     2026-10-20: "failed to create persistent trajectory in store 1 ... trajectory db schema init: database
 *     is locked"; root ef74f763 kept a 0-step DB). Scratch repro, three readers polling each new DB:
 *     1-4 of 40 schema inits failed with the old rule, 0 of 150 with this one and the next.
 *     Correction 2026-11-24 (agy lane DBLOCK diagnosis): the reader-lock cause was inferred from that scratch model,
 *     not observed. ef74f763's type-0/source-0 row is a second native writer's placeholder, and every fallback DB on
 *     the capture host carries one: a native Antigravity hub racing the CLI is the cause (see Proto store below).
 *     The rule is kept: readers stay lock-free during a rollback-mode init.
 *   - no sidecar at all beside a DB whose header does not say WAL mode (a new or rollback-mode DB):
 *     `immutable=1` for every reader, so no reader takes a lock a writer's journal switch would wait on. A
 *     reader that otherwise insists on a locked snapshot (allowImmutableFallback: false) gets this lock-free
 *     open too; it is only ever seen before a native store's switch to WAL, and a writer starting meanwhile can
 *     at worst make that one read fail or return rows the next read corrects.
 *   Caveat: a non-WAL DB kept in journal_mode TRUNCATE or PERSIST always has a -journal, so these rules refuse
 *   it for as long as it exists. No AGY store uses those modes (every native store switches to WAL at
 *   creation); a WAL-mode DB of any provider is unaffected. The header check counts a file shorter than a
 *   header as not WAL.
 *   - any other sidecar state (`-wal`, `-shm` or `-journal`, any size): `file:<db>?mode=ro&readonly_shm=1`. The main
 *     file AND the `-shm` are opened read-only, so SQLite can neither create a missing `-shm` (it fails
 *     SQLITE_CANTOPEN instead) nor write recovery data or read marks into an existing one; it still
 *     merges the WAL (with a live writer through its `-shm`, without one through a private heap index).
 *   - no sidecar at all beside a WAL-mode DB, for the readers that already read a quiescent DB lock-free:
 *     `immutable=1` (`{ immutable: true }`); the CLI summaries title read (lib/agy_summaries.js) opted in after H26 found it
 *     empty whenever the CLI had exited. Readers that did not (the step-status tracker, the capture probes) keep the read-only URI, which fails SQLITE_CANTOPEN on a checkpointed WAL-mode DB
 *     exactly as their plain open did; the shared row reader and the trajectory-source reader keep their
 *     own `immutable=1` retry after that failure, only when no `-wal`/`-shm` exists.
 *
 * Proto store (agyDbProtoStore, H44-C3): once AGY CLI gives a conversation's SQLite store up it writes only
 *   `conversations/<C>.pb` and leaves `<C>.db` stale (empty in every sample: s3 root 0f2e8025 on the SSH host,
 *   2026-10-27; 4 of the 306 CLI DBs on the capture host have a `.pb` beside them, each `.pb` newer). The DB-fed
 *   conversation readers (background census, native schedules, context and turn tokens, a child's own
 *   context, the SSH permission request body) refuse such a DB (agyDbProtoStoreError, code 'EAGYDBPROTOSTORE')
 *   and report their source unavailable instead of its empty or old rows. The rule
 *   applies to `<dir>/conversations/<C>.db` only; the app and IDE stores hold no `.pb` there.
 *   2026-11-24 (agy lane DBLOCK diagnosis, CLI 1.5.14): the cause is a native Antigravity hub that opens each new
 *   conversation DB as a second writer; when it wins the race the CLI logs "trajectory db schema init: database is
 *   locked" and keeps the conversation in the `.pb` only, and the DB holds just the hub's placeholder trajectory_meta
 *   row (type 0, source 0; lib/agy_trajectory_meta.js), 0 steps. All 10 `.pb` conversations on the capture host have
 *   that DB; no DB without a `.pb` holds only a placeholder (0 of 482 healthy DBs at rest). The `.pb` is written at or
 *   near the END of the turn, so the DB alone decides first: agyCliNativeStore names 'no-own-record' from the moment
 *   the DB has trajectory_meta rows and every one is a hub placeholder, and 'proto-store' once the `.pb` confirms it
 *   (a `.pb` beside a DB with no CLI-written row). A DB with no row or table yet (a healthy conversation's first
 *   milliseconds) stays the record, as before; so does a DB the CLI wrote, with or without a `.pb`. A healthy
 *   two-writer DB caught between the hub's row and the CLI's reads 'no-own-record' for that instant and the record
 *   from the next read after the CLI's row. Only the CLI's data root (lib/agy_frontend.js agyDataRootKindFromPath
 *   'cli'); the app, plug-in and IDE readers are unchanged (an app DB holding only a placeholder reads as on main:
 *   frontend source 0, unattributed). No age or freshness window. The readers that refuse either state: the shared
 *   row reader (lib/antigravity_cli_tracker.js
 *   readAgyDbRowsWithImmutableFallback: step status, cancel, permission rows, model, binder, identity), the background
 *   census, native schedules, the context-window read, a child's own context and the permission pass (all through
 *   agyDbProtoStore); the native to-do reader refuses by its own row rule (lib/agy_trajectory_meta.js). The local
 *   step-status tracker (lib/antigravity_db_status.js) marks the snapshot (nativeStore), which the watch carries as
 *   agy_native_store / agy_details_unavailable (AGY_PROTO_STORE_DETAILS_UNAVAILABLE below). Readers that do not
 *   take this rule: the CLI summaries titles and the capture tooling outside this module's callers.
 *
 * Measured on scratch DBs (R16-5, W48, R24 sqlite_states probe; /usr/bin/sqlite3 3.51.0, node:sqlite
 * 3.53.2): a plain `sqlite3 -readonly <path>` or `file:…?mode=ro` open creates a 32 KiB `-shm` next to a
 * `-wal` that has none (also a 0-byte `-wal`), and with both sidecars present but no live writer it
 * rewrites the existing `-shm`. With no sidecar, or a `-shm` alone, those opens fail SQLITE_CANTOPEN and
 * write nothing. `mode=ro&readonly_shm=1` wrote nothing in any state: SQLITE_CANTOPEN for `-wal` without
 * `-shm`, `-shm` alone and a checkpointed WAL-mode DB; correct rows (the WAL merged) with both sidecars,
 * with a 0-byte `-shm`, and with a live writer. `immutable=1` writes nothing and ignores any WAL. node:sqlite
 * (even `readOnly`) creates a 0-byte `-wal` on a checkpointed or `-shm`-only DB: never read a native
 * store with it.
 *
 * The lstat pre-check and the open are not atomic, but with the read-only URI the race can no longer
 * create anything: a `-shm` that disappears in between makes the open fail SQLITE_CANTOPEN (a failed read).
 * An `immutable=1` open chosen while no sidecar existed can read a stale or torn main file if the
 * provider reopens and checkpoints in between (the residual the immutable readers already accepted).
 * With no writer holding the DB, a `-wal` that has a header but no frames, or no valid header at all
 * (raw bytes), fails SQLITE_PROTOCOL under `readonly_shm=1`, a failed read, where a plain open wrote a
 * fresh `-shm` and read the main file. Native WALs carry frames (or are removed on close); this was seen
 * only with constructed fixtures (tests/helpers/sqlite_wal_header.js gives those a valid header).
 *
 * Readers routed here: lib/antigravity_cli_tracker.js (readAgyDbRowsWithImmutableFallback, the shared
 * open point of the permission, cancel, step-status, model, binder and identity readers),
 * lib/agy_frontend.js (readAgyTrajectorySource), lib/agy_ide_title.js, lib/antigravity_db_status.js,
 * lib/agy_background_tasks.js (and lib/live_feed_stats/agy.js through it), lib/agy_summaries.js, and the
 * capture tooling lib/agy_app_db_tail_export.js, lib/agy_app_auto_flow.js,
 * lib/signal_session/agy_native_ground_truth.js and lib/sqlite_delta_probe.js (any provider's DB).
 *
 * lib/live_feed_stats/cursor_account.js opens Cursor's state.vscdb with node:sqlite readOnly (not an AGY store).
 */

const fs = require('fs');
const { execFileSync } = require('child_process');
const { isAgyHubPlaceholderRow } = require('./agy_trajectory_meta');

const SQLITE_BIN = '/usr/bin/sqlite3';

const AGY_DB_WAL_WITHOUT_SHM = 'wal-without-shm';
const AGY_DB_WAL_WITHOUT_SHM_CODE = 'EAGYDBWALWITHOUTSHM';
const AGY_DB_ROLLBACK_WRITE = 'rollback-write';
const AGY_DB_PROTO_STORE = 'proto-store';
const AGY_DB_NO_OWN_RECORD = 'no-own-record';
const AGY_DB_PROTO_STORE_CODE = 'EAGYDBPROTOSTORE';
const SIDECAR_SUFFIXES = Object.freeze(['-wal', '-shm', '-journal']);

const pathExists = (p) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/** True when `<dbPath>-wal` exists and `<dbPath>-shm` does not (a non-read-only-shm open would create the -shm). */
function agyDbWalWithoutShm(dbPath) {
  return pathExists(`${dbPath}-wal`) && !pathExists(`${dbPath}-shm`);
}

/** True when any SQLite sidecar (-wal, -shm or -journal) exists, of any size, even 0 bytes. */
function agyDbHasSidecar(dbPath) {
  return SIDECAR_SUFFIXES.some((suffix) => pathExists(`${dbPath}${suffix}`));
}

/**
 * The transient "not readable now" error for readers whose unavailable shape is a thrown read error
 * (readAgyDbRowsWithImmutableFallback). Carries no path; `transient: true`, `reason: 'wal-without-shm'`.
 */
function agyDbWalWithoutShmError() {
  const err = new Error('SQLite DB has a -wal without a -shm: not opened (an open would create the -shm); retry later');
  err.code = AGY_DB_WAL_WITHOUT_SHM_CODE;
  err.reason = AGY_DB_WAL_WITHOUT_SHM;
  err.transient = true;
  return err;
}

/** The same transient "not readable now" error (same code) for a rollback-mode write in progress. */
function agyDbRollbackWriteError() {
  const err = new Error('SQLite DB has a -journal and is not in WAL mode: a write is in progress; not opened, retry later');
  err.code = AGY_DB_WAL_WITHOUT_SHM_CODE;
  err.reason = AGY_DB_ROLLBACK_WRITE;
  err.transient = true;
  return err;
}

/** True when the DB header says WAL mode (bytes 18 and 19 are 2), or cannot be read (the stricter answer). */
function agyDbWalHeader(dbPath) {
  let fd;
  try {
    fd = fs.openSync(dbPath, 'r');
    const header = Buffer.alloc(20);
    const n = fs.readSync(fd, header, 0, 20, 0);
    // A file shorter than a header is a DB being created: not WAL yet.
    return n < 20 ? false : header[18] === 2 || header[19] === 2;
  } catch {
    return true;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

function isAgyDbWalWithoutShmError(err) {
  return !!err && err.code === AGY_DB_WAL_WITHOUT_SHM_CODE;
}

/** A SQLite `file:` URI; in the path part only %, ? and # are special (everything else, spaces included, is literal). */
function sqliteFileUri(dbPath, query) {
  const encoded = String(dbPath).replace(/%/g, '%25').replace(/\?/g, '%3F').replace(/#/g, '%23');
  return `file:${encoded}?${query}`;
}

/** Read-only main file and read-only -shm: never creates or writes a sidecar (SQLITE_CANTOPEN instead). */
function agyDbReadOnlyUri(dbPath) {
  return sqliteFileUri(dbPath, 'mode=ro&readonly_shm=1');
}

/** Lock-free read of the main file only (any WAL is ignored): for a DB with no sidecar. */
function agyDbImmutableUri(dbPath) {
  return sqliteFileUri(dbPath, 'immutable=1');
}

// The facts the AGY CLI route reads from the conversation DB, none of which a DB that is not the record (agyCliNativeStore)
// holds: what a watch on such a conversation carries as agy_details_unavailable (each names its reader).
//   step_status         lib/antigravity_db_status.js (busy/settle refinement, the lost-PostToolUse release, late-link Done)
//   pending_permission  lib/antigravity_cli_tracker.js gate rows (a gate open before the link, browser sub-agent gates;
//                       the CLI log's request/grant lines are read apart from the DB)
//   background_jobs     lib/agy_background_tasks.js
//   schedules           lib/agy_native_schedules.js
//   context_window      lib/live_feed_stats/agy.js readAgyContextWindow
//   todo                lib/agy_cli_native_todo.js
const AGY_PROTO_STORE_DETAILS_UNAVAILABLE = Object.freeze(['step_status', 'pending_permission', 'background_jobs',
  'schedules', 'context_window', 'todo']);
const AGY_CLI_OWN_SOURCE = 17;
const NATIVE_STORE_CACHE_MAX = 1024;
const nativeStoreCache = new Map(); // dbPath -> { signature, state }: answers other than "own row", until a file changes
const ownRowFiles = new Map(); // dbPath -> identity of a DB file seen holding its own CLI row (written once at creation)

const fileSignature = (p) => {
  try {
    const st = fs.lstatSync(p);
    return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    return '-';
  }
};

// A database's write identity: its main file and its write-ahead file (-wal). AGY CLI 1.5.14 writes new rows into the
// -wal and leaves the main file alone until a checkpoint, so a cache keyed on the main file only never sees them. The
// -shm (the shared-memory index) is left out: a reader's own read marks rewrite it, so it would change on every read.
function agyDbWriteSignature(dbPath) {
  return [dbPath, `${dbPath}-wal`].map(fileSignature).join('|');
}

// What the DB's trajectory_meta says: 'own' (a CLI-written, source-17 row), 'placeholder-only' (rows, every one a hub
// placeholder), 'empty' (no row or no table yet), 'other' (rows, none of them source 17, not all placeholders), or
// null (it could not be read now). Read through agyDbReadTarget: never a lock during a rollback-mode init.
function agyCliTrajectoryMetaState(dbPath) {
  let stdout;
  try {
    stdout = execFileSync(SQLITE_BIN, ['-readonly', '-json', agyDbReadTarget(dbPath, { immutable: true }),
      'SELECT * FROM trajectory_meta;'], { timeout: 1000, maxBuffer: 256 * 1024, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  } catch (err) {
    return /no such table: trajectory_meta/i.test(String(err?.stderr || err?.message || '')) ? 'empty' : null;
  }
  let rows;
  try { rows = String(stdout || '').trim() ? JSON.parse(stdout) : []; } catch { return null; }
  if (!Array.isArray(rows)) return null;
  if (!rows.length) return 'empty';
  if (rows.some((row) => !isAgyHubPlaceholderRow(row) && row?.source === AGY_CLI_OWN_SOURCE)) return 'own';
  return rows.every(isAgyHubPlaceholderRow) ? 'placeholder-only' : 'other';
}

/**
 * Whether an AGY CLI conversation DB is NOT the conversation's record at this instant (see the header), as a named
 * state, or null when it is (or may be) the record. Only `<cli root>/conversations/<C>.db` (lib/agy_frontend.js
 * agyDataRootKindFromPath 'cli'); the app, plug-in and IDE stores always answer null (their readers are unchanged).
 *   'no-own-record'  the DB has trajectory_meta rows and every one is a native hub's placeholder (type 0, source 0):
 *                    the CLI has not written its own row. Either it lost the race (it stays so for good, and its
 *                    `<C>.pb` appears at about the end of the turn) or it is about to write it (the "both wrote"
 *                    outcome: the next read after its row lands answers null).
 *   'proto-store'    `<C>.pb` beside the DB and no CLI-written row in it (placeholders only, none, no table, another
 *                    source, no DB, or a DB that cannot be read): the CLI keeps the conversation in the `.pb`.
 * A DB with no row or no table yet and no `.pb` (a healthy conversation in its first milliseconds) answers null, as do
 * an unreadable DB and rows of another source without a `.pb` (the readers keep their own rules for those).
 * Cost: one lstat for a DB already seen with its own row (that row is never removed: cached per file identity); any
 * other answer is cached only until the DB, its -wal or the `.pb` changes, so a placeholder-only DB is read again on
 * its next write.
 */
function agyCliNativeStore(dbPath) {
  const p = String(dbPath || '');
  const m = /^(.*[\\/]conversations[\\/][^\\/]+)\.db$/.exec(p);
  if (!m || require('./agy_frontend').agyDataRootKindFromPath(p) !== 'cli') return null;
  const pbPath = `${m[1]}.pb`;
  let identity;
  try {
    const st = fs.lstatSync(p);
    identity = `${st.dev}:${st.ino}:${st.birthtimeMs}`;
  } catch {
    return pathExists(pbPath) ? AGY_DB_PROTO_STORE : null;
  }
  if (ownRowFiles.get(p) === identity) return null;
  const signature = [p, `${p}-wal`, pbPath].map(fileSignature).join('|');
  const cached = nativeStoreCache.get(p);
  if (cached && cached.signature === signature) return cached.state;
  const meta = agyCliTrajectoryMetaState(p);
  if (nativeStoreCache.size >= NATIVE_STORE_CACHE_MAX) nativeStoreCache.clear();
  if (meta === 'own') {
    if (ownRowFiles.size >= NATIVE_STORE_CACHE_MAX) ownRowFiles.clear();
    ownRowFiles.set(p, identity);
    nativeStoreCache.delete(p);
    return null;
  }
  const state = pathExists(pbPath) ? AGY_DB_PROTO_STORE : meta === 'placeholder-only' ? AGY_DB_NO_OWN_RECORD : null;
  nativeStoreCache.set(p, { signature, state });
  return state;
}

/** True when agyCliNativeStore names a state: the DB is not the conversation's record (both states refuse alike). */
function agyDbProtoStore(dbPath) {
  return agyCliNativeStore(dbPath) !== null;
}

/** The "source unavailable" error for a DB that is not the conversation's record: not transient for a proto store. */
function agyDbProtoStoreError(state = AGY_DB_PROTO_STORE) {
  const err = new Error(state === AGY_DB_NO_OWN_RECORD
    ? 'conversation DB holds only a native hub placeholder row (no CLI-written trajectory_meta row): source unavailable'
    : 'conversation kept in the AGY proto store (<C>.pb): its SQLite DB is stale; source unavailable');
  err.code = AGY_DB_PROTO_STORE_CODE;
  err.reason = state;
  err.transient = state === AGY_DB_NO_OWN_RECORD;
  return err;
}

/**
 * The sqlite3-CLI open target for a provider's native DB (see the header). Throws agyDbWalWithoutShmError()
 * for a -wal without a -shm. `{ immutable: true }`: a DB with no sidecar opens `immutable=1`.
 */
function agyDbReadTarget(dbPath, { immutable = false } = {}) {
  if (agyDbWalWithoutShm(dbPath)) throw agyDbWalWithoutShmError();
  const wal = pathExists(`${dbPath}-wal`) || pathExists(`${dbPath}-shm`);
  const journal = pathExists(`${dbPath}-journal`);
  if (!wal && !agyDbWalHeader(dbPath)) {
    if (journal) throw agyDbRollbackWriteError();
    return agyDbImmutableUri(dbPath);
  }
  return immutable && !agyDbHasSidecar(dbPath) ? agyDbImmutableUri(dbPath) : agyDbReadOnlyUri(dbPath);
}

module.exports = {
  agyDbWriteSignature,
  AGY_DB_WAL_WITHOUT_SHM,
  AGY_DB_WAL_WITHOUT_SHM_CODE,
  AGY_DB_ROLLBACK_WRITE,
  AGY_DB_PROTO_STORE,
  AGY_DB_PROTO_STORE_CODE,
  AGY_DB_NO_OWN_RECORD,
  AGY_PROTO_STORE_DETAILS_UNAVAILABLE,
  agyCliNativeStore,
  agyDbProtoStore,
  agyDbProtoStoreError,
  agyDbWalWithoutShm,
  agyDbWalHeader,
  agyDbRollbackWriteError,
  agyDbHasSidecar,
  agyDbWalWithoutShmError,
  isAgyDbWalWithoutShmError,
  sqliteFileUri,
  agyDbReadOnlyUri,
  agyDbImmutableUri,
  agyDbReadTarget,
};
