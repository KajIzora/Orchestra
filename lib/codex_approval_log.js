'use strict';

/**
 * Codex approval-submission log reader — the "the user answered the gate" signal.
 *
 * WHY THIS EXISTS. Every other channel we capture for the codex GUI surfaces marks a permission
 * gate's *end* rather than its *answer*:
 *
 *   PreToolUse → PermissionRequest (the gate OPENS; one hook per gate)
 *                  ├─ [the user clicks Allow once]  ← NO HOOK FIRES HERE
 *                  └─ PostToolUse (the approved command FINISHES)
 *
 * Orchestra clears its permission hold on PostToolUse, so its clear lands one command-duration
 * after the click. On a gauntlet row whose gated commands run ~100s that is a ~100s divergence
 * from ground truth — and it is NOT drift or latency, it is two legitimate definitions of
 * "answered" measuring different instants. This module supplies the missing middle: a non-AX,
 * session-attributable record stamped AT THE CLICK.
 *
 * WHERE. `~/.codex/logs_2.sqlite`, table `logs`. The codex core logs every Submission it receives
 * from the UI; an approval answer is a Submission whose op is an approval variant:
 *
 *   session_loop{thread_id=<uuid>}: Submission sub=Submission {
 *     id: "<submission uuid>",
 *     op: ExecApproval { id: "exec-<uuid>", turn_id: Some("<uuid>"), decision: Approved },
 *     ... }
 *
 * FOUR THINGS THAT ARE EASY TO GET WRONG, ALL LEARNED THE HARD WAY:
 *
 * 1. READ IT READ-ONLY, DO NOT COPY IT. The obvious defence against "the app holds the file open"
 *    is to copy the .sqlite plus its -wal before querying. That file is ~1 GB; the copy costs
 *    seconds per read and buys nothing. `file:<path>?mode=ro` reads the live WAL correctly — the
 *    newest row it returns is seconds old with the app running. The copy path survives only as a
 *    fallback for the case the readonly open genuinely fails (no -shm, foreign ownership).
 *
 * 2. TWO OP KINDS, NOT ONE. ExecApproval covers command gates. A gate raised by a FILE WRITE is a
 *    PatchApproval, and under `sandbox_mode = "read-only"` the report-writing phase raises several.
 *    Filtering on ExecApproval alone silently drops them: on the run this was validated against it
 *    matched 8 of 13 gates, and PatchApproval accounted for 2 more.
 *
 * 3. THE TIME WINDOW IS THE SCOPE; thread_id IS EVIDENCE, NOT A FILTER. The table holds every
 *    approval this machine has ever answered (136 rows at the time of writing), so an unwindowed
 *    query is meaningless. But scoping by thread_id ALONE is also wrong: the gauntlet's inner lab
 *    runs spawn child conversations, and one gate on the validation run was answered under a child
 *    thread_id. So the window bounds the query and every row carries its own thread_id plus an
 *    `attributed` flag saying whether it matches the run's session. A consumer that wants strict
 *    attribution filters on that flag; one that wants the child gates too does not.
 *
 * 4. COVERAGE IS ESSENTIALLY COMPLETE, AND THE ONE KNOWN LOSS IS THE VENDOR'S — NOT OUR WINDOW.
 *    Measured across all 8 post-v2 codex-desktop captures (90 gates): every gate joins to an
 *    approval row. Exactly one ROW is missing anywhere — wb-batch2's first gate — and it is absent
 *    from the WHOLE ~1GB db, not merely from our query window: its `exec-…` id returns 0 matches
 *    unwindowed while the next gate's returns 1. The core wrote NOTHING for 54 seconds (zero rows
 *    across every thread, same process_uuid either side), so that answer was never logged at all.
 *    No widening or re-scoping recovers it. A gate with no row DEGRADES SAFELY: the resume falls
 *    through to the old PostToolUse path, which is late but never wrong.
 *
 * (Two superseded claims, kept so they are not re-derived. (a) An earlier reading put the offset at
 * a constant −30s; that was a t0-origin error in the comparison, not a property of the signal.
 * (b) This once read "IT HAS A STARTUP BLIND SPOT — coverage begins at the thread's first logged
 * row", generalised from ONE 13-gate run whose miss happened to precede the thread's first line.
 * On wb-batch2 the thread had been logging for 56 SECONDS before the missed gate, so "the log is
 * not open yet" is not the mechanism, and "the first gate of a session is uncovered" is false —
 * 7 of 8 captures cover gate 1. That comment also said this channel "touches no grading and no
 * judge fence", which stopped being true at capture contract codex v2.)
 *
 * THE JOIN KEY, WHICH MAKES THIS GATE-ATTRIBUTABLE RATHER THAN MERELY TIME-ATTRIBUTABLE. There is
 * exactly ONE, and it has no fallback:
 *
 *   `approval_id` === the `tool_use_id` on the PreToolUse that opened the gate. Exact, one row per
 *   gate, no reliance on timestamps. `matchApprovalsToGates` (below) implements precisely this and
 *   nothing else, as do its production twins `server.js:5960` and `watch_tracker.js:374`. A gate
 *   whose id finds no row DEGRADES SAFELY — the resume falls through to the older PostToolUse path,
 *   which is late but never wrong.
 *
 * A SECOND KEY WAS ADDED AND THEN REVERTED (finding F109). Recorded here because the measurement
 * that motivated it is genuinely attractive and would otherwise be re-derived as an improvement:
 *
 *   The idea was to fall back to `turn_id === the gate hook's turn_id` when the id join missed,
 *   because key (1) rests on the gate's tool id being forward-filled from its OWN PreToolUse, and
 *   under `spawn_agent` that is false — child hooks interleave and can arrive wildly out of order.
 *   Measured on t7-official4 with two concurrent children: an approval at 372981 answers a gate
 *   whose PermissionRequest is not delivered until 393250, so the fill hands each gate the OTHER
 *   child's id and the id join misses both. The id key alone joined 84/90 gates; adding the turn
 *   key joined 90/90.
 *
 *   DO NOT RE-ADD IT. 90/90 was not 6 more CORRECT joins — a turn holds many gates, so the turn key
 *   answers "is there A gate in this turn?" when the question is "is this ITS gate?". The 6 it
 *   "recovered" are exactly the concurrent-child cases where the id was ambiguous, i.e. the cases
 *   where a wrong answer is most likely and most damaging: the wrong needs-input watch resumes and
 *   the gate that was really answered keeps waiting. A coverage number is not an accuracy number,
 *   and a join that cannot be wrong (84/90, misses declared) beats one that is confidently wrong
 *   (90/90, misses hidden). The right fix for the interleaving is on the FILL, not on the join.
 *
 * (Two superseded claims about this channel are kept in the note above so they are not re-derived.)
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const DEFAULT_LOGS_DB = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'logs_2.sqlite');

/** Approval Submission ops the codex core logs. Order is not significant. */
const APPROVAL_OPS = ['ExecApproval', 'PatchApproval'];

// A THIRD SHAPE, AND IT IS THE ONLY ONE THE DESKTOP APP WRITES NOW (CodexFamilyCovered T2 fix-05).
//
// MEASURED 2026-09-06 against the live `~/.codex/logs_2.sqlite`. wb-03a's `background-wakeup`
// answered three permission gates and this tap returned ZERO rows — which, once a capture is
// promoted and `approval_log` becomes a DECLARED channel at codex contract 2, is exactly the
// condition `assertDeclaredReplayChannels` refuses (`answered > 0 && usable rows === 0`). The rows
// were never missing. The core had renamed the op:
//
//   op: ResolveElicitation { server_name: "codex_app",
//                            request_id: String("mcp_tool_call_approval_exec-<uuid>"),
//                            decision: Accept, content: Some(Object {}), meta: None }
//
// The desktop app's tool-call approvals now travel as an MCP ELICITATION resolved by the UI, not as
// an `ExecApproval` submission. Dated from the db itself: thread `<thread uuid>` (the codex-desktop
// gauntlet fix-02 validated against, 2026-09-05 05:38–05:52Z) logged `ExecApproval`; the first
// `server_name: "codex_app"` elicitation appears 2026-09-05 18:25:03Z, and every desktop approval
// since — including all three of wb-03a's — is one. Both vocabularies still occur on this machine,
// because the CLI path keeps writing `ExecApproval`, so this is an ADDITION and never a swap.
//
// THE JOIN KEY SURVIVES INTACT, WHICH IS WHY THIS IS A RENAME AND NOT A NEW CHANNEL. The
// elicitation's `request_id` is the string `mcp_tool_call_approval_` followed by the gate's
// `tool_use_id` — byte-identical to the id the PreToolUse hook carries. Strip the prefix and the
// module's one and only join key (`approval_id === PreToolUse.tool_use_id`) is the same key it has
// always been. Verified on wb-03a run (a): its three request_ids (each `exec-<uuid>`) are precisely
// the tool_use_ids of the three PreToolUse hooks that preceded its three PermissionRequests.
//
// WHY THE PREFIX IS THE FILTER AND `ResolveElicitation` IS NOT. Ordinary MCP elicitations are
// logged with the same op and are NOT approvals — they carry `request_id: String("codex-mcp-
// elicitation-<n>")` and answer a different question entirely. Filtering on the op would sweep them
// into an approval channel; filtering on the prefix cannot, and the prefix is also the thing that
// carries the join key. Measured over every row since 2026-08-27: 4 rows carry the prefix, all four
// under `server_name: "codex_app"`, and no `codex_app` elicitation lacks it.
//
// DECISION VOCABULARY CHANGED TOO: `Accept` / `Decline`, where the older ops say `Approved` /
// `Denied`. Nothing in lib/ or scripts/ compares this field to a literal (replay only passes it
// through), so both vocabularies are recorded verbatim rather than normalised into one — a
// normalisation would erase which shape the core actually wrote, and that is the fact that dated
// this drift.
const APPROVAL_ELICITATION_OP = 'ResolveElicitation';
const APPROVAL_ELICITATION_REQUEST_PREFIX = 'mcp_tool_call_approval_';

/**
 * Parse one `feedback_log_body` into the structured approval fields, or null when the row is not
 * an approval submission. Exported for tests — the body format is the fragile part of this module,
 * so it is pinned directly rather than only through a live DB.
 */
function parseApprovalBody(body) {
  if (typeof body !== 'string' || !body) return null;
  const elicitation = parseApprovalElicitationBody(body);
  if (elicitation) return elicitation;
  // codex 0.162 logs `Submission thread_id=… submission_id=… op=ExecApproval { … }`; earlier builds `op: ExecApproval {`.
  const opMatch = body.match(/op[:=]\s*(ExecApproval|PatchApproval)\s*\{/);
  if (!opMatch) return null;
  const op = opMatch[1];
  // Scope the field scrape to the op's own brace group: the outer Submission carries an `id` too,
  // and the outer one is the submission id, not the approval id.
  const opBody = body.slice(opMatch.index + opMatch[0].length);
  const approvalId = opBody.match(/id:\s*"([^"]+)"/)?.[1] || null;
  const turnId = opBody.match(/turn_id:\s*Some\("([^"]+)"\)/)?.[1] || null;
  const decision = opBody.match(/decision:\s*([A-Za-z]+)/)?.[1] || null;
  const submissionId = body.match(/Submission\s*\{\s*id:\s*"([^"]+)"/)?.[1] || body.match(/\bsubmission_id=([0-9a-fA-F-]+)/)?.[1] || null;
  const threadId = body.match(/thread_id=([0-9a-fA-F-]+)/)?.[1] || null;
  return { op, approval_id: approvalId, turn_id: turnId, decision, submission_id: submissionId, body_thread_id: threadId };
}

/**
 * The desktop app's tool-call approval, logged as an MCP elicitation resolve (see the
 * APPROVAL_ELICITATION_* note above). Returns null for every other elicitation and for every other
 * body, so it is safe to try first.
 *
 * `approval_id` is the request_id with the `mcp_tool_call_approval_` prefix stripped, which makes it
 * byte-identical to the gate's PreToolUse `tool_use_id` — the module's single join key, unchanged.
 * `turn_id` is null because this shape does not carry one; the id join has never used it and the
 * header records why a turn key must not be re-added as a fallback.
 */
function parseApprovalElicitationBody(body) {
  const opMatch = body.match(new RegExp(`op[:=]\\s*${APPROVAL_ELICITATION_OP}\\s*\\{`));
  if (!opMatch) return null;
  const opBody = body.slice(opMatch.index + opMatch[0].length);
  const requestId = opBody.match(/request_id:\s*String\("([^"]+)"\)/)?.[1] || '';
  if (!requestId.startsWith(APPROVAL_ELICITATION_REQUEST_PREFIX)) return null;
  const approvalId = requestId.slice(APPROVAL_ELICITATION_REQUEST_PREFIX.length) || null;
  if (!approvalId) return null;
  return {
    op: APPROVAL_ELICITATION_OP,
    approval_id: approvalId,
    turn_id: null,
    decision: opBody.match(/decision:\s*([A-Za-z]+)/)?.[1] || null,
    submission_id: body.match(/Submission\s*\{\s*id:\s*"([^"]+)"/)?.[1] || body.match(/\bsubmission_id=([0-9a-fA-F-]+)/)?.[1] || null,
    body_thread_id: body.match(/thread_id=([0-9a-fA-F-]+)/)?.[1] || null,
  };
}

function runSqlite(dbUriOrPath, sql) {
  const options = {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: 30000,
  };
  try {
    return execFileSync('sqlite3', ['-json', dbUriOrPath, sql], options);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    // Linux desktop installations often include Python but not the sqlite3 CLI.
    // Keep the live WAL-aware read-only connection; missing a CLI is no reason
    // to copy a potentially multi-gigabyte user log database on every poll.
    return execFileSync('python3', ['-c', [
      'import json, sqlite3, sys',
      'with sqlite3.connect(sys.argv[1], uri=True, timeout=5) as db:',
      '    db.execute("PRAGMA query_only = ON")',
      '    db.row_factory = sqlite3.Row',
      '    print(json.dumps([dict(row) for row in db.execute(sys.argv[2])]))',
    ].join('\n'), dbUriOrPath, sql], options);
  }
}

/**
 * Copy fallback for the case `mode=ro` cannot open the live DB. Copies the main file plus its
 * sidecars so the copy is self-consistent; returns the temp .sqlite path (caller does not clean up
 * — it lands under the OS temp dir and is small enough to leave to the OS).
 */
function copyDbForRead(dbPath) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-logs-'));
  const dest = path.join(dir, path.basename(dbPath));
  fs.copyFileSync(dbPath, dest);
  for (const suffix of ['-wal', '-shm']) {
    try { fs.copyFileSync(`${dbPath}${suffix}`, `${dest}${suffix}`); } catch { /* sidecar may not exist */ }
  }
  return dest;
}

// ---------------------------------------------------------------------------
// The read surface — the ONE list of steps that reach the operator's own machine
// ---------------------------------------------------------------------------

/*
 * EVERYTHING in this module that touches the local disk, named ONCE here, including the default
 * path itself. It is exported so a test derives the members it must replace from the module rather
 * than keeping a hand-written copy that silently goes stale.
 *
 *   MEASURED 2026-09-18. tests/chatgpt_work_flow.test.js — "T7 wb-green: a run leaves a REAL
 *   recording — the NON-RUN verdict is structurally closed" — drives the offline chatgpt-work turn
 *   loop with a fake driver and a rollout written to a temp dir, then finalizes through the REAL
 *   codex finalizer, which is the point of that test. `finalizeSessionRun` calls
 *   `backfillCliApprovalLog`, which called `backfillCodexApprovals(recorder)` with no dbPath, which
 *   landed on the default below. Recorded with child_process and fs blocked from the test side:
 *
 *     fs.existsSync   ~/.codex/logs_2.sqlite                      (readCodexApprovals)
 *     execFileSync    sqlite3 -json file:~/.codex/logs_2.sqlite?mode=ro  SELECT ts, ts_nanos, …
 *
 *   Read-only, and it never broke a run — but a unit test whose result depends on what the
 *   operator's ~1 GB approval log happens to contain is not a unit test, and it cannot pass at all
 *   on a machine without codex installed.
 *
 * `defaultDbPath` is a FUNCTION rather than the bare string on purpose: that makes the one member
 * naming the operator's home obey the same "an injected surface is complete or it throws" rule as
 * the I/O calls, instead of being inert data an incomplete stub would silently inherit.
 */
const APPROVAL_LOG_IO = Object.freeze({
  defaultDbPath: () => DEFAULT_LOGS_DB,
  dbExists: (dbPath) => fs.existsSync(dbPath),
  runSqlite,
  copyDbForRead,
});

/** The error an unstubbed member throws, tagged so a caller can tell it from "the DB moved". */
function approvalLogSeamRefusal(name) {
  const err = new Error(
    `codex_approval_log: unstubbed read-surface member ${name} in test — an injected _io must cover `
    + `EVERY member of the read surface (${Object.keys(APPROVAL_LOG_IO).join(', ')}). Running the real `
    + `${name} here would read the operator's own ~/.codex/logs_2.sqlite from a unit test, which passes `
    + 'or fails on what that database happens to hold.',
  );
  err.approvalLogSeamRefusal = true;
  return err;
}

/**
 * Build the read surface one call will use.
 *
 * NO INJECTION (`_io` absent) = PRODUCTION, byte for byte: the same four members the module has
 * always called directly, so the real reader is unchanged.
 *
 * WITH INJECTION (tests only) every member the caller did not supply becomes a thrower that names
 * itself — `defaultDbPath` included, so a stub that forgets to say WHERE to read cannot fall
 * through to the operator's real log.
 */
function composeApprovalLogIo(injected) {
  if (injected == null) return { ...APPROVAL_LOG_IO };
  const composed = {};
  for (const name of Object.keys(APPROVAL_LOG_IO)) {
    composed[name] = () => { throw approvalLogSeamRefusal(name); };
  }
  return Object.assign(composed, injected);
}

/**
 * Read the approval submissions inside a time window.
 *
 * @param {object} opts
 * @param {number} opts.sinceMs  epoch ms — REQUIRED. Use the run's prompt_sent.
 * @param {number} [opts.untilMs] epoch ms, defaults to now.
 * @param {string} [opts.dbPath] defaults to ~/.codex/logs_2.sqlite
 * @param {object} [opts._io] TEST SEAM ONLY — the read surface above, complete or it throws.
 * @param {string[]} [opts.threadIds] session ids for this run; rows matching get attributed:true.
 *                                    NOT a filter — see note 3 in the module header.
 * @returns {{rows: object[], db_path: string, read_mode: 'readonly'|'copy', error: string|null}}
 */
/** Ids that may be embedded in the query text (the gate's tool_use_id shape: exec-<uuid>, call_…). */
const APPROVAL_ID_SQL_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

/**
 * The windowed approval query — one text, run locally or on a remote host. `approvalId` (optional)
 * narrows the rows to ONE gate's answer so a production poll ships at most that row; it only ever
 * narrows (the parsed row is still matched to the gate by exact equality), and an id outside the
 * plain charset is refused rather than quoted.
 */
function approvalWindowSql(sinceMs, untilMs, { approvalId } = {}) {
  // Second-resolution `ts` drives the index; widen by a second on each side so a row whose
  // sub-second nanos put it inside the window is not cut off by the floor/ceil.
  const loSec = Math.floor(sinceMs / 1000) - 1;
  const hiSec = Math.ceil(untilMs / 1000) + 1;
  // The elicitation clause matches the APPROVAL MARKER, not the op: `op: ResolveElicitation` also
  // covers ordinary MCP elicitations, which are not approvals and must never enter this channel.
  const likes = [
    ...APPROVAL_OPS.flatMap((op) => [`feedback_log_body LIKE '%op: ${op}%'`, `feedback_log_body LIKE '%op=${op}%'`]),
    `feedback_log_body LIKE '%${APPROVAL_ELICITATION_REQUEST_PREFIX}%'`,
  ].join(' OR ');
  let only = '';
  if (approvalId !== undefined) {
    if (!APPROVAL_ID_SQL_RE.test(String(approvalId))) throw new Error('approval id must be a plain id to narrow the query');
    only = `AND feedback_log_body LIKE '%${approvalId}%' `;
  }
  return `SELECT ts, ts_nanos, thread_id, feedback_log_body FROM logs `
    + `WHERE ts BETWEEN ${loSec} AND ${hiSec} AND (${likes}) ${only}`
    + 'ORDER BY ts, ts_nanos;';
}

/** sqlite3 -json output → approval rows (the same rows whether the db was local or remote). */
function approvalRowsFromSqliteJson(raw, threadIds = []) {
  let parsed;
  try {
    parsed = String(raw || '').trim() ? JSON.parse(raw) : [];
  } catch (err) {
    return { rows: [], error: `could not parse sqlite json output: ${err.message}` };
  }
  const known = new Set((threadIds || []).filter(Boolean));
  const rows = [];
  for (const row of parsed) {
    const fields = parseApprovalBody(row.feedback_log_body);
    if (!fields) continue;
    const tMs = row.ts * 1000 + Math.floor((row.ts_nanos || 0) / 1e6);
    const threadId = row.thread_id || fields.body_thread_id || null;
    rows.push({
      t_ms: tMs,
      thread_id: threadId,
      attributed: known.size ? known.has(threadId) : null,
      op: fields.op,
      decision: fields.decision,
      approval_id: fields.approval_id,
      turn_id: fields.turn_id,
      submission_id: fields.submission_id,
    });
  }
  return { rows, error: null };
}

function readCodexApprovals({ sinceMs, untilMs = Date.now(), dbPath, threadIds = [], _io } = {}) {
  const io = composeApprovalLogIo(_io);
  // `dbPath === undefined` keeps the old default-parameter semantics exactly; with no seam the
  // resolved path is DEFAULT_LOGS_DB, as it has always been.
  const resolvedDbPath = dbPath === undefined ? io.defaultDbPath() : dbPath;
  const out = { rows: [], db_path: resolvedDbPath, read_mode: 'readonly', error: null };
  if (!Number.isFinite(sinceMs)) {
    out.error = 'sinceMs is required (an unwindowed query returns every approval this machine ever answered)';
    return out;
  }
  if (!io.dbExists(resolvedDbPath)) {
    out.error = `codex log db not found at ${resolvedDbPath}`;
    return out;
  }
  const sql = approvalWindowSql(sinceMs, untilMs);

  let raw;
  try {
    raw = io.runSqlite(`${pathToFileURL(resolvedDbPath).href}?mode=ro`, sql);
  } catch (readonlyErr) {
    if (readonlyErr && readonlyErr.approvalLogSeamRefusal) throw readonlyErr;
    if (readonlyErr?.code === 'ENOENT') {
      out.error = 'Reading Codex approvals requires sqlite3 or python3 on PATH';
      return out;
    }
    try {
      const copy = io.copyDbForRead(resolvedDbPath);
      raw = io.runSqlite(copy, sql);
      out.read_mode = 'copy';
    } catch (copyErr) {
      if (copyErr && copyErr.approvalLogSeamRefusal) throw copyErr;
      out.error = `readonly read failed (${readonlyErr.message}); copy fallback failed (${copyErr.message})`;
      return out;
    }
  }

  const parsed = approvalRowsFromSqliteJson(raw, threadIds);
  if (parsed.error) out.error = parsed.error;
  else out.rows = parsed.rows;
  return out;
}

// --- the same read on the OTHER machine -----------------------------------------------------------
//
// A `--source ssh` run of the plugin or desktop route runs the codex core on the remote host, so its
// approvals land in THAT host's ~/.codex/logs_2.sqlite and the local read above returns nothing (or
// somebody else's rows). MEASURED 2026-09-15 on the SSH test host against C06 gauntlet attempt 8 (thread
// 01a0a49c-565b): `Submission { …, op: ExecApproval { id: "exec-…" } }` rows at 10:34:46Z and
// 10:34:56Z — the two clicks — while the rollout carries NOTHING between the PermissionRequest hook
// and the PostToolUse 40 s later. Read over the run's own ssh runner: read-only first, and when the
// live db refuses that, a private copy with its -wal/-shm sidecars (the local copyDbForRead, remotely).
const DEFAULT_REMOTE_LOGS_DB = '$HOME/.codex/logs_2.sqlite';
const REMOTE_NO_DB_MARK = '__NO_DB__';
const REMOTE_COPY_MARK = '__COPY__';
const REMOTE_RO_FAILED_MARK = '__RO_FAILED__';

/**
 * `allowCopy: false` is the PRODUCTION shape: when the read-only open fails it prints a failure
 * marker instead of copying a ~1 GB database, because a live poll must never pay that per tick.
 * The default (true) is the capture backfill's one-off read, unchanged.
 */
function remoteApprovalReadScript(sql, remoteDbPath = DEFAULT_REMOTE_LOGS_DB, { allowCopy = true } = {}) {
  if (/["\\`]|\$\(/.test(sql)) throw new Error('approval SQL must not carry double quotes, backslashes, backticks or $( for the remote shell');
  const q = `"${sql}"`;
  const fallback = allowCopy
    ? `else T=$(mktemp -d "\${TMPDIR:-/tmp}/codex-logs-XXXXXX") || exit 1; cp "$DB" "$T/logs_2.sqlite"; `
      + `[ -f "$DB-wal" ] && cp "$DB-wal" "$T/logs_2.sqlite-wal"; [ -f "$DB-shm" ] && cp "$DB-shm" "$T/logs_2.sqlite-shm"; `
      + `sqlite3 -json "$T/logs_2.sqlite" ${q}; printf '%s' ${REMOTE_COPY_MARK}; rm -rf "$T"; fi`
    : `else printf '%s' ${REMOTE_RO_FAILED_MARK}; fi`;
  return `DB="${remoteDbPath}"; if [ ! -f "$DB" ]; then printf '%s' ${REMOTE_NO_DB_MARK}; exit 0; fi; `
    + `if OUT=$(sqlite3 -readonly -json "$DB" ${q} 2>/dev/null); then printf '%s' "$OUT"; `
    + fallback;
}

/**
 * Remote analogue of readCodexApprovals. Same window, same rows, same attribution; `read_mode` says
 * remote-readonly or remote-copy, `db_path` names the host. Never throws. `approvalId` narrows the
 * query to one gate's row and `allowCopy: false` refuses the copy fallback (both: the production
 * answer poll, createRemoteCodexApprovalAnswerCache below).
 */
async function readCodexApprovalsRemote({ sinceMs, untilMs = Date.now(), threadIds = [], runSsh, host, remoteDbPath = DEFAULT_REMOTE_LOGS_DB, timeoutMs = 60_000, approvalId, allowCopy = true } = {}) {
  const out = { rows: [], db_path: `${host || '?'}:${remoteDbPath}`, read_mode: 'remote-readonly', error: null };
  if (!Number.isFinite(sinceMs)) {
    out.error = 'sinceMs is required (an unwindowed query returns every approval that machine ever answered)';
    return out;
  }
  if (typeof runSsh !== 'function' || !host) {
    out.error = 'a remote read needs the run\'s ssh runner and host';
    return out;
  }
  let raw;
  try {
    const sql = approvalWindowSql(sinceMs, untilMs, approvalId === undefined ? {} : { approvalId });
    raw = String(await runSsh(host, remoteApprovalReadScript(sql, remoteDbPath, { allowCopy }), timeoutMs) || '');
  } catch (err) {
    out.error = `remote sqlite read failed on ${host} (${err.message})`;
    return out;
  }
  if (raw.trim() === REMOTE_NO_DB_MARK) {
    out.error = `codex log db not found on ${host} at ${remoteDbPath}`;
    return out;
  }
  if (raw.trim() === REMOTE_RO_FAILED_MARK) {
    out.error = `read-only open of the codex log db failed on ${host} (copy fallback not allowed here)`;
    return out;
  }
  if (raw.trimEnd().endsWith(REMOTE_COPY_MARK)) {
    out.read_mode = 'remote-copy';
    raw = raw.trimEnd().slice(0, -REMOTE_COPY_MARK.length);
  }
  const parsed = approvalRowsFromSqliteJson(raw, threadIds);
  if (parsed.error) out.error = parsed.error;
  else out.rows = parsed.rows;
  return out;
}

// --- PRODUCTION: the answer for an ssh watch's open gate ------------------------------------------
//
// The server's getCodexApprovalAnswer used to return null for every ssh watch: the local db is this
// machine's codex core, and the remote read above was capture-only. So an answered gate on a remote
// codex watch stayed at needs-input until the approved command's PostToolUse hook (or the next
// transcript activity) — one command-duration late, the exact gap this channel exists to close.
//
// The remote host's own log carries the answer row (measured on the SSH test host, see the note
// above), keyed by the same single join: approval_id === the gate's tool_use_id. This cache serves
// it without ever blocking the watch tick: `get` is synchronous, a miss schedules ONE background
// read (read-only, narrowed to this gate's id, never the copy fallback), and the next tick sees the
// result. Per (host, gate id): an answered gate is final (no more reads); a failed read keeps the
// previous result and reports `unknown`, which the caller treats exactly like "not answered" — a
// failed or partial read is never evidence the gate was answered.
//
// CLOCKS: the row's time is the remote machine's clock and the pause is this Mac's. The caller
// still requires row time > pause (the forward-fill guard: a wrong id filled from an OLDER gate
// cannot resume a newer one), so a remote clock running behind by more than the answer delay only
// makes this resume late — the later hook/transcript paths still resume it. The query's upper
// bound is widened by `skewAllowanceMs` so a remote clock running AHEAD cannot hide the row.

/** Approval ids this cache will look up (the gate's tool_use_id; same charset as the SQL narrow). */
function isPlainApprovalId(value) {
  return APPROVAL_ID_SQL_RE.test(String(value || ''));
}

function createRemoteCodexApprovalAnswerCache(options = {}) {
  const runSsh = typeof options.runSsh === 'function' ? options.runSsh : null;
  const readRemote = typeof options.readRemote === 'function' ? options.readRemote : readCodexApprovalsRemote;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const pos = (v, d) => (Number.isFinite(v) && v > 0 ? v : d);
  const ttlMs = pos(options.ttlMs, 2000);
  const timeoutMs = pos(options.timeoutMs, 4000);
  const maxEntries = pos(options.maxEntries, 64);
  const skewAllowanceMs = Number.isFinite(options.skewAllowanceMs) && options.skewAllowanceMs >= 0
    ? options.skewAllowanceMs : 10 * 60_000;
  const hostOk = typeof options.validHost === 'function'
    ? options.validHost
    : (h) => /^[A-Za-z0-9][A-Za-z0-9._@-]*$/.test(String(h || ''));
  const entries = new Map(); // `${host}\0${gateId}` -> entry (Map order = least recently used first)
  const inFlight = new Set();

  function schedule(key, entry) {
    if (!runSsh || inFlight.has(key)) return;
    inFlight.add(key);
    entry.at = now();
    const { host, gateId, sinceMs } = entry;
    Promise.resolve()
      .then(() => readRemote({
        runSsh, host, sinceMs, untilMs: now() + skewAllowanceMs, approvalId: gateId, allowCopy: false, timeoutMs,
      }))
      .then((result) => {
        if (entries.get(key) !== entry) return;
        if (!result || result.error) {
          entry.error = (result && result.error) || 'remote approval read returned nothing';
          return; // keep any previous answer; a failed read is not "unanswered" and not "answered"
        }
        entry.error = null;
        entry.read = true;
        const hit = (result.rows || []).find((r) => r && r.approval_id === gateId);
        if (hit) entry.answer = hit;
      })
      .catch((err) => {
        if (entries.get(key) === entry) entry.error = (err && err.message) || 'remote approval read failed';
      })
      .finally(() => inFlight.delete(key));
  }

  /**
   * @returns {null|{state:'answered', row:object}|{state:'pending'}|{state:'unknown', error:string}}
   *   null = cold (no read finished yet) or not a readable request.
   */
  function get({ host, gateId, sinceMs } = {}) {
    const name = String(host || '').trim();
    const id = String(gateId || '');
    if (!name || !hostOk(name) || !isPlainApprovalId(id) || !Number.isFinite(sinceMs)) return null;
    const key = `${name}\0${id}`;
    let entry = entries.get(key);
    if (!entry) {
      entry = { host: name, gateId: id, sinceMs, answer: null, error: null, at: -Infinity, read: false };
      entries.set(key, entry);
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    } else {
      entries.delete(key);
      entries.set(key, entry);
      if (!entry.answer && sinceMs < entry.sinceMs) {
        entry.sinceMs = sinceMs; // an earlier window was asked for: read it on the next due tick
        entry.at = -Infinity;
      }
    }
    if (!entry.answer && now() - entry.at >= ttlMs) schedule(key, entry);
    if (entry.answer) return { state: 'answered', row: entry.answer };
    if (entry.error) return { state: 'unknown', error: entry.error };
    if (entry.read) return { state: 'pending' };
    return null;
  }

  async function idle() {
    while (inFlight.size) await new Promise((resolve) => setImmediate(resolve));
  }

  return { get, idle, _entries: entries };
}

/**
 * The ssh branch of the server's getCodexApprovalAnswer, as one testable function: the watch's own
 * host, the gate's own tool_use_id, the pause as the window start. Returns the generatedAfter shape
 * ({generating, updated_at, decision}) only for an answered row whose approval_id IS the gate id;
 * cold, pending and unknown (failed read) all return null, so the gate stays held.
 */
function remoteCodexApprovalAnswerForWatch(cache, ideTracking, { pausedAtMs } = {}) {
  if (!cache || typeof cache.get !== 'function') return null;
  const gateToolId = (ideTracking && ideTracking.clear_tool_use_id) || '';
  if (!gateToolId || !Number.isFinite(pausedAtMs)) return null;
  const host = (ideTracking && (ideTracking.host || ideTracking.remote_host)) || '';
  const answer = cache.get({ host, gateId: gateToolId, sinceMs: pausedAtMs });
  const row = answer && answer.state === 'answered' ? answer.row : null;
  if (!row || row.approval_id !== gateToolId || !Number.isFinite(row.t_ms)) return null;
  return { generating: true, updated_at: new Date(row.t_ms).toISOString(), decision: row.decision || '' };
}

/**
 * Append the window's approval submissions to a recorder as `codex_approval_submission` events.
 * They ride `extra_signals` (kind `db`) and are ignored by replay, so this is additive evidence and
 * cannot move a grade. Never throws — a capture must not die because a log DB moved.
 *
 * @returns {{appended: number, read_mode: string, error: string|null}}
 */
function recordCodexApprovals(recorder, { sinceMs, untilMs, dbPath, threadIds, _io } = {}) {
  const summary = { appended: 0, read_mode: null, error: null };
  if (!recorder || typeof recorder.append !== 'function') {
    summary.error = 'recorder does not support append()';
    return summary;
  }
  let result;
  try {
    result = readCodexApprovals({ sinceMs, untilMs, dbPath, threadIds, _io });
  } catch (err) {
    // "Never throws" covers the environment — a log DB that moved, a sqlite3 that is not there. It
    // does NOT cover a test that injected half a read surface: swallowing that would put the real
    // ~/.codex read back one layer down, silently, which is the bug this seam exists to end.
    if (err && err.approvalLogSeamRefusal) throw err;
    summary.error = err.message;
    return summary;
  }
  summary.read_mode = result.read_mode;
  summary.error = result.error;
  for (const row of result.rows) {
    try {
      recorder.append({
        type: 'codex_approval_submission',
        source: 'codex_logs_sqlite',
        path: result.db_path,
        ...row,
      });
      summary.appended += 1;
    } catch { /* never break capture */ }
  }
  return summary;
}

/**
 * Pair approval rows to the gates they answered, by IDENTITY not by clock.
 *
 * The PreToolUse hook that precedes a gate carries `tool_use_id`, and that string is byte-identical
 * to the approval row's `approval_id`. Timestamps are a fallback that a slow poll or a long command
 * can defeat; the id cannot be.
 *
 * @param {object[]} approvals rows from readCodexApprovals
 * @param {object[]} hookEvents recorder hook events (or recording.hook_events)
 * @returns {{approval: object, tool_use_id: string, opened_t_ms: number|null, command_seen: boolean}[]}
 */
function matchApprovalsToGates(approvals, hookEvents) {
  const opens = new Map(); // tool_use_id -> opening hook t_ms
  for (const ev of (hookEvents || [])) {
    const body = ev && (ev.body || ev);
    const id = body && typeof body.tool_use_id === 'string' ? body.tool_use_id : '';
    if (!id || opens.has(id)) continue;
    const tMs = Number.isFinite(ev.t_ms) ? ev.t_ms : null;
    opens.set(id, tMs);
  }
  return (approvals || []).map((approval) => ({
    approval,
    tool_use_id: approval.approval_id || '',
    opened_t_ms: opens.has(approval.approval_id) ? opens.get(approval.approval_id) : null,
    command_seen: opens.has(approval.approval_id),
  }));
}

// ---------------------------------------------------------------------------
// T16 IdentityStamp (CodexRebank, batch 3) — GATE IDENTITY FOR THE GUI SURFACES.
//
// The codex CLI gets its per-gate identity for free: the app server names the gated call in the
// JSON-RPC request, so the recorder can store an exact `call_id` at gate-open and again at
// answer-send. codex-desktop and codex-plugin have nothing of the kind. Their gate object is
// AX-derived and carries `{gate_type, ordinal}` — no id exists at the instant the card appears.
// So the OPEN side of those surfaces stays honestly `gate_identity_source:'none'`, and the only
// core-minted per-gate key available anywhere on them is the ANSWER: the approval Submission this
// module already reads. This is the join that puts that id on the answer record.
//
// WHY THE OBVIOUS JOIN IS FORBIDDEN. matchApprovalsToGates (above) pairs a row to a gate by
// `approval_id === the PreToolUse tool_use_id`, which is exact and is what PRODUCTION does. Ground
// truth may not use it. Production's gate identity is forward-filled out of Orchestra's own hook
// store (lib/codex_hook_store forward-fills `tool_use_id` from the previous row on the session), so
// a GT that joined through hooks would agree with production BY CONSTRUCTION and would grade
// nothing. The two channels here — the DRIVER's own click (an AX action the harness performed) and
// the CORE's approval log — are independent of each other and of the hook store. Nothing below
// reads hook_events; a test deletes the hook channel entirely and asserts the answer is unchanged.
//
// SO THE JOIN IS TIME + ORDER, AND THAT IS WEAKER THAN AN ID. It is disclosed as such: rows matched
// here are stamped `gate_identity_source:'approval_row'`, distinct from the CLI's
// `'app_server_call_id'`, and each carries the signed millisecond delta that justified it. A
// consumer can tell an exact identity from an inferred one without reading this file.
//
// THE TWO REAL SHAPES IT HAS TO SURVIVE, both measured on the bank, neither hypothetical:
//
//   (a) signal-bank/codex/gauntlet/desktop — 11 clicks, 12 rows, AND THEY DO NOT CORRESPOND.
//       Click 1 has no row anywhere in the ~1GB db (note 4 in the header above: the core wrote
//       nothing for 54 s and that answer was simply never logged). TWO rows belong to no click: one
//       on a child thread 3065 ms after click 4, and a trailing PatchApproval 37 s after the last
//       click. A blind zip of the two sequences mis-assigns every gate from the first hole onward,
//       which is the single worst failure available here — a confidently wrong per-gate identity.
//   (b) signal-bank/codex/gauntlet/plugin — the row lands 130 ms BEFORE its click. Not clock skew:
//       the plugin driver still returns Date.now() from inside its confirmation poll, so its click
//       stamp is LATE relative to the core's receipt of the submission (the desktop driver was
//       fixed to stamp the click itself — see approveSubmitGate's comment there, and the 20 s lag
//       it was measured making). Any nonnegative floor rejects this row.
//
// THE RULE: nearest-|delta| first, CONSUME-ONCE, ORDER-PRESERVING, inside an asymmetric window.
//
//   - consume-once means a row answers exactly one click and a click takes exactly one row. Same
//     reason the F109 note above gives for refusing the turn_id fallback: a key that can name two
//     gates is not identity.
//   - nearest-first (rather than sequential zip) is what makes a HOLE harmless. Click 1's absent
//     row cannot shift anything, because click 2 claims its own row on a 6 ms delta long before any
//     107-second candidate is considered, and the window then rejects the long one outright.
//   - order-preserving refuses any pair that would put the clicks and the rows in different orders.
//     The driver clicks under a keyboard/AX mutex, so clicks are strictly sequential, and the core
//     logs each submission on receipt; a crossing is therefore evidence that at least one of the
//     two pairs is wrong. Dropping both is the safe degradation this channel is built around — a
//     gate with no row falls through to the older PostToolUse path, late but never wrong.
//   - the window is ASYMMETRIC because the two directions have different mechanisms. A row LATER
//     than the click is bounded by the core's logging latency: measured +4..+9 ms across the 10
//     joinable desktop pairs, and the nearest false candidate in that run sits at +3065 ms, so
//     +250 ms is 27x the observed truth and 12x below the nearest distractor. A row EARLIER than
//     the click is bounded by the DRIVER's confirmation lag, which is a driver bug of known
//     magnitude: 130 ms on the plugin today, and ~20 s on pre-fix desktop. 2000 ms covers the
//     measured case with 15x headroom; a slower confirmation than that yields 'none', which is
//     correct — the honest fix for a late stamp is on the driver, not on this join.
//
// PERMISSION GATES ONLY. ExecApproval/PatchApproval are the codex core's record of an APPROVAL. A
// question card is not one, and the core logs nothing for it, so a question answer must never be
// able to claim a row that happens to be nearby.

/** Row later than the click: bounded by the core's logging latency (measured +4..+9 ms). */
const APPROVAL_MATCH_AFTER_MS = 250;
/** Row earlier than the click: bounded by the driver's confirmation lag (measured 130 ms). */
const APPROVAL_MATCH_BEFORE_MS = 2000;

/**
 * Pair a driver's click sequence to the core's approval rows. Pure — no recorder, no I/O, no hooks.
 *
 * @param {{t_ms:number}[]} clicks the driver's own answer records, any order
 * @param {{t_ms:number, approval_id?:string}[]} rows approval submissions, any order
 * @param {{beforeMs?:number, afterMs?:number}} [opts]
 * @returns {{pairs:{clickIndex:number,rowIndex:number,delta_ms:number}[],
 *            unmatchedClicks:number[], unmatchedRows:number[]}}
 *          indices are into the ARRAYS AS PASSED, so a caller can map straight back to its events.
 */
function matchApprovalRowsToGateAnswers(clicks, rows, { beforeMs = APPROVAL_MATCH_BEFORE_MS, afterMs = APPROVAL_MATCH_AFTER_MS } = {}) {
  const clickList = (Array.isArray(clicks) ? clicks : [])
    .map((c, index) => ({ index, t_ms: Number(c && c.t_ms) }))
    .filter((c) => Number.isFinite(c.t_ms))
    .sort((a, b) => a.t_ms - b.t_ms || a.index - b.index);
  // A duplicated approval_id would let one core-minted answer name two gates, so the first copy
  // wins. The SQL window is widened by a second on each side, and a re-run backfill appends again;
  // neither should be able to manufacture a second identity.
  const seenIds = new Set();
  const rowList = (Array.isArray(rows) ? rows : [])
    .map((r, index) => ({ index, t_ms: Number(r && r.t_ms), approval_id: (r && r.approval_id) || '' }))
    .filter((r) => Number.isFinite(r.t_ms) && r.approval_id)
    .filter((r) => (seenIds.has(r.approval_id) ? false : (seenIds.add(r.approval_id), true)))
    .sort((a, b) => a.t_ms - b.t_ms || a.index - b.index);

  const candidates = [];
  for (const click of clickList) {
    for (const row of rowList) {
      const delta = row.t_ms - click.t_ms;
      if (delta > afterMs || delta < -beforeMs) continue;
      candidates.push({ click, row, delta });
    }
  }
  // Deterministic: nearest first, then earliest click, then earliest row.
  candidates.sort((a, b) =>
    Math.abs(a.delta) - Math.abs(b.delta) || a.click.t_ms - b.click.t_ms || a.row.t_ms - b.row.t_ms);

  const takenClicks = new Set();
  const takenRows = new Set();
  const accepted = [];
  for (const cand of candidates) {
    if (takenClicks.has(cand.click.index) || takenRows.has(cand.row.index)) continue;
    // Order-preserving: reject anything that would cross an already-accepted pair.
    const crosses = accepted.some((a) =>
      (cand.click.t_ms > a.click.t_ms) !== (cand.row.t_ms > a.row.t_ms));
    if (crosses) continue;
    takenClicks.add(cand.click.index);
    takenRows.add(cand.row.index);
    accepted.push(cand);
  }
  accepted.sort((a, b) => a.click.t_ms - b.click.t_ms);
  return {
    pairs: accepted.map((a) => ({ clickIndex: a.click.index, rowIndex: a.row.index, delta_ms: a.delta })),
    unmatchedClicks: clickList.filter((c) => !takenClicks.has(c.index)).map((c) => c.index),
    unmatchedRows: rowList.filter((r) => !takenRows.has(r.index)).map((r) => r.index),
  };
}

/**
 * Stamp each answered GUI gate with the approval row it produced. Call it right after
 * backfillCodexApprovals and before buildRecording — the rows must already be on the recorder.
 *
 * Writes onto the driver's own `gate_cleared` event, which is the record buildRecording times the
 * CONTINUE ground truth from (codex_signal_session allGateClearedEvents):
 *   gate_call_id            the core's approval_id for the gate this click answered
 *   gate_identity_source    'approval_row' — inferred by time+order, NOT an exact key
 *   gate_identity_delta_ms  row.t_ms - click.t_ms, the signed receipt for the pairing
 * A clear that already carries an app-server `call_id` is left alone: that id is exact and this one
 * is not. A clear with no match is left with no id at all, and the GT row says 'none'.
 *
 * Never throws — a capture must not die because a join was inconclusive.
 *
 * @returns {{gate_type:string, clicks:number, rows:number, matched:number,
 *            unmatched_clicks:number, unmatched_rows:number, window_ms:[number,number],
 *            error:string|null}}
 */
function attachApprovalIdentityToGateAnswers(recorder, { gateType = 'permission', beforeMs, afterMs } = {}) {
  const summary = {
    gate_type: gateType,
    clicks: 0,
    rows: 0,
    matched: 0,
    unmatched_clicks: 0,
    unmatched_rows: 0,
    window_ms: [-(beforeMs ?? APPROVAL_MATCH_BEFORE_MS), afterMs ?? APPROVAL_MATCH_AFTER_MS],
    error: null,
  };
  try {
    const events = (recorder && Array.isArray(recorder.events)) ? recorder.events : [];
    const clicks = events.filter((e) => e && e.type === 'gate_cleared' && e.gate_type === gateType);
    // `attributed:false` means the core logged this submission under a thread this recorder never
    // observed. That is NOT the header's forbidden "scope the query by thread_id" — the query ran
    // unscoped and child threads pass, because threadIdsFromRecorder harvests them (both
    // child-thread rows in the banked desktop slot come out attributed:true). It is the gauntlet's
    // two-recorders-one-app case: without it, row_1's recorder can claim row_2's approval.
    const rows = events.filter((e) =>
      e && e.type === 'codex_approval_submission' && e.approval_id && e.attributed !== false);
    summary.clicks = clicks.length;
    summary.rows = rows.length;
    if (!clicks.length || !rows.length) {
      summary.unmatched_clicks = clicks.length;
      summary.unmatched_rows = rows.length;
      return summary;
    }
    const { pairs, unmatchedClicks, unmatchedRows } = matchApprovalRowsToGateAnswers(clicks, rows, { beforeMs, afterMs });
    for (const pair of pairs) {
      const click = clicks[pair.clickIndex];
      if (click.call_id) continue; // an exact app-server id already names this gate
      click.gate_call_id = rows[pair.rowIndex].approval_id;
      click.gate_identity_source = 'approval_row';
      click.gate_identity_delta_ms = pair.delta_ms;
      summary.matched += 1;
    }
    summary.unmatched_clicks = unmatchedClicks.length;
    summary.unmatched_rows = unmatchedRows.length;
  } catch (err) {
    summary.error = err.message;
  }
  return summary;
}

/**
 * Collect every codex thread id this recorder can see. `recorder.sessionId` is the bound thread and
 * is the answer on a healthy run — but it is not the ONLY place the id appears, and relying on it
 * alone silently produced `attributed: false` on every row of the first validation. The rollout's
 * `session_meta` record carries it nested at record.payload.session_id, which is what a recording
 * reloaded from disk has, so both are harvested.
 */
function threadIdsFromRecorder(recorder) {
  const ids = new Set();
  const add = (v) => { if (v && typeof v === 'string') ids.add(v); };
  add(recorder && recorder.sessionId ? String(recorder.sessionId) : null);
  const events = (recorder && Array.isArray(recorder.events)) ? recorder.events : [];
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    add(ev.session_id);
    const payload = ev.record && ev.record.payload;
    if (payload && typeof payload === 'object') {
      add(payload.session_id);
      if (ev.record.type === 'session_meta') add(payload.id);
    }
  }
  return [...ids];
}

/**
 * Driver-facing wrapper: work out the window and the run's thread ids from the recorder itself,
 * then append. Call it beside backfillTranscriptFromRollout, i.e. after the recorder has stopped
 * and before buildRecording — the rows are read out of the log DB retrospectively, so there is no
 * reason to poll for them during the run.
 *
 * The window ENDS at the recorder's last event (plus a minute of grace), not at `Date.now()`.
 * Live, those are the same instant. Re-running the backfill over an archived capture hours later
 * they are not, and a now-bounded window sweeps in every approval answered since — which is how a
 * later, unrelated session's gate first turned up inside a finished run's evidence.
 *
 * @returns {{appended: number, read_mode: string|null, error: string|null, since_ms: number|null}}
 */
function backfillWindow(recorder, minMs) {
  const events = (recorder && Array.isArray(recorder.events)) ? recorder.events : [];
  const promptSent = events.find((e) => e && e.type === 'checkpoint' && e.label === 'prompt_sent')?.t_ms;
  const sinceMs = Number.isFinite(minMs) ? minMs : promptSent;
  if (!Number.isFinite(sinceMs)) return null;
  let lastEventMs = sinceMs;
  for (const ev of events) if (ev && Number.isFinite(ev.t_ms) && ev.t_ms > lastEventMs) lastEventMs = ev.t_ms;
  const untilMs = Math.min(Date.now(), lastEventMs + 60_000);
  return { sinceMs, untilMs, threadIds: threadIdsFromRecorder(recorder) };
}

function backfillCodexApprovals(recorder, minMs, { dbPath, _io } = {}) {
  const window = backfillWindow(recorder, minMs);
  if (!window) return { appended: 0, read_mode: null, error: 'no prompt_sent checkpoint and no minMs', since_ms: null };
  const summary = recordCodexApprovals(recorder, { ...window, dbPath, _io });
  return { ...summary, since_ms: window.sinceMs, until_ms: window.untilMs };
}

module.exports = {
  DEFAULT_LOGS_DB,
  // The read surface's declaration. Exported so a test derives the members it must stub from the
  // module itself — a hand-copied list is what let a unit test read the operator's own approval
  // database on 2026-09-18 (see the APPROVAL_LOG_IO comment).
  APPROVAL_LOG_IO,
  composeApprovalLogIo,
  APPROVAL_OPS,
  APPROVAL_ELICITATION_OP,
  APPROVAL_ELICITATION_REQUEST_PREFIX,
  parseApprovalBody,
  parseApprovalElicitationBody,
  approvalWindowSql,
  approvalRowsFromSqliteJson,
  readCodexApprovals,
  recordCodexApprovals,
  backfillCodexApprovals,
  DEFAULT_REMOTE_LOGS_DB,
  remoteApprovalReadScript,
  readCodexApprovalsRemote,
  // Production ssh answer read (server.js getCodexApprovalAnswer, ssh branch).
  createRemoteCodexApprovalAnswerCache,
  remoteCodexApprovalAnswerForWatch,
  threadIdsFromRecorder,
  matchApprovalsToGates,
  APPROVAL_MATCH_AFTER_MS,
  APPROVAL_MATCH_BEFORE_MS,
  matchApprovalRowsToGateAnswers,
  attachApprovalIdentityToGateAnswers,
};
