const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { createHash, randomUUID } = require('crypto');
const { glogLocalUs } = require('./agy_cli_log_clock');
const { decodeAgyStepMetadata } = require('./agy_background_tasks');
const { rowModifiedMs } = require('./agy_child_summary_state');
const { AGY_TRAJECTORY_SOURCE, readAgyTrajectorySource } = require('./agy_frontend');
const {
  AGY_APP_PARENT_TRAJECTORY_SOURCES,
  appPermissionDbStamp,
  readAppPermissionDbRows,
  readAppPermissionTrajectorySource,
} = require('./agy_app_permission_db');
const {
  agyDbReadTarget: agyDbSidecarReadTarget,
  agyCliNativeStore,
  agyDbProtoStore,
  agyDbProtoStoreError,
  isAgyDbWalWithoutShmError,
  AGY_DB_ROLLBACK_WRITE,
} = require('./agy_db_sidecars');
const {
  AGY_BROWSER_SUBAGENT_STEP_TYPE,
  AGY_USER_INPUT_STEP_TYPE,
  AGY_STEP_STATUS_WAITING,
  AGY_BROWSER_GATE_MAX_PAYLOAD_BYTES,
  AGY_BROWSER_GATE_READ_BYTES_PER_SECOND,
  AGY_BROWSER_GATE_BUSY_REREAD_MS,
  AGY_BROWSER_GATE_POLL_READ_BUDGET_BYTES,
  decodeAgyBrowserSubagentStep,
  agyBrowserSubagentWaitingGates,
  agyBrowserGateOutcome,
} = require('./agy_browser_subagent_gate');

// The CLI's own log lines, each matched as a whole physical glog line: the header (`I1124 05:20:00.952876    7493
// conversation_manager.go:2167] `) and then the CLI's own message. AGY CLI 1.5.14 logs every typed prompt word for word
// inside its own HandleUserInput line (JSON-escaped, so a prompt never starts a physical line); a phrase matched
// anywhere in a line therefore read a prompt that quoted it (the cancel phrase and the conversation's own id) as the
// CLI's statement: a false Cancelled, a false gate, or a conversation switch. The capture kit's own cancel reader
// (lib/signal_session/agy_cli_cancel_ground_truth.js CANCEL_LINE_RE) anchors the same way, independently.
const GLOG_LINE = String.raw`^[IWEF]\d{4} \d\d:\d\d:\d\d(?:\.\d+)?\s+(?:\d+\s+)?[^\]\s]+\]\s+`;
const CLI_UUID = String.raw`([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})`;
const CANCEL_RE = new RegExp(GLOG_LINE + String.raw`Cancelling in-progress response for conversation ` + CLI_UUID + String.raw`\s*$`, 'i');
const CREATED_CONVERSATION_RE = new RegExp(GLOG_LINE + String.raw`Created conversation ` + CLI_UUID + String.raw`(?:\s|$)`, 'i');
// A `context canceled` the CLI states in its own message: a glog line whose message reaches the phrase before any
// quoted text (a quoted string is echoed input or output, never the CLI's own statement).
const CONTEXT_CANCELED_RE = new RegExp(GLOG_LINE + String.raw`[^"\n]*?\bcontext canceled(?: by user)?`, 'i');
// Every `context canceled` occurrence with its optional attribution (`… by <cause>`). Antigravity
// attributes a cancellation it did not take on the user's behalf: the model killing its own
// background job with manage_task {"Action":"kill"} writes status 6 with
// `context canceled by manage_task` (IDE 2.5.5 background-wakeup steps 103/112/119; CLI DBs too),
// while a user stop writes a bare `context canceled` (IDE foreground stop, app ask_question) or
// `context canceled by user` (CLI/app run_command and generation rows).
// `by user` ends at a word boundary, so `by user.` (log punctuation) is still the user. Any other
// ` by <token>` is an attribution to someone else, whatever bytes follow it (a protobuf tag byte
// after a free-text match must not turn the user into a cause, nor a cause into a bare cancel).
// ` by ` followed by no token at all names nobody: a bare cancel (R10-4).
const CONTEXT_CANCELED_CAUSE_RE = /context canceled(?: by (?:(user)\b|(\S*)))?/gi;
// The exact native error string, as the step's error message holds it: `context canceled` with an
// optional ` by <cause>` and nothing else (an empty cause is bare, R10-4).
const CONTEXT_CANCELED_EXACT_RE = /^context canceled(?: by ([A-Za-z0-9_.-]*))?$/;

// Occurrence flags: `bare` (no attribution), `byUser` (`by user`), `other` (any other cause).
function addCause(out, cause) {
  if (!cause) out.bare = true;
  else if (cause.toLowerCase() === 'user') out.byUser = true;
  else out.other = true;
}

function contextCanceledCauses(text) {
  const out = { bare: false, byUser: false, other: false };
  for (const match of String(text || '').matchAll(CONTEXT_CANCELED_CAUSE_RE)) {
    // match[1]: `by user`; match[2]: any other attribution; an empty token names nobody (bare).
    if (match[1]) out.byUser = true;
    else if (match[2]) out.other = true;
    else out.bare = true;
  }
  return out;
}

// One verdict from a set of occurrences: any other cause wins ('other'), then an explicit `by user`
// ('user'), then a bare cancel ('bare'); '' when there is none.
function causeVerdict(c) {
  if (c.other) return 'other';
  if (c.byUser) return 'user';
  return c.bare ? 'bare' : '';
}

function toLatin1(value) {
  if (Buffer.isBuffer(value)) return value.toString('latin1');
  return String(value || '');
}

// Native AGY step error messages are protobufs whose field 2 (tag 0x12) is the short error string,
// length-prefixed: `12 10 "context canceled"`, `12 18 "… by user"`, `12 1f "… by manage_task"`
// (census of every status-6 step in the retained app 2.22, IDE 2.5.5 and CLI DBs). Reading the exact
// framed string means a following tag byte can never be absorbed into the cause. `stepErrorField`
// additionally requires the enclosing step-payload field 31 (`fa 01 <len>`), which is where the step
// payload embeds that same error message; command lines and output are UTF-8 strings and cannot
// carry the 0xfa byte, so they can never fake this framing.
function framedContextCanceledCauses(value, { stepErrorField = false } = {}) {
  const text = toLatin1(value);
  const out = { bare: false, byUser: false, other: false, found: false };
  for (const match of text.matchAll(/context canceled/g)) {
    const at = match.index;
    if (at < 2 || text.charCodeAt(at - 2) !== 0x12) continue;
    const len = text.charCodeAt(at - 1);
    if (len >= 0x80) continue;
    const exact = text.slice(at, at + len);
    if (exact.length !== len) continue;
    const m = exact.match(CONTEXT_CANCELED_EXACT_RE);
    if (!m) continue;
    if (stepErrorField) {
      // Walk back over the enclosing field's length varint: last byte < 0x80, earlier bytes >= 0x80.
      let k = at - 3;
      if (k < 0 || text.charCodeAt(k) >= 0x80) continue;
      while (k - 1 >= 0 && text.charCodeAt(k - 1) >= 0x80) k -= 1;
      if (k < 2 || text.charCodeAt(k - 1) !== 0x01 || text.charCodeAt(k - 2) !== 0xfa) continue;
      let outer = 0;
      for (let i = k, shift = 0; i <= at - 3; i += 1, shift += 7) outer += (text.charCodeAt(i) & 0x7f) * 2 ** shift;
      if (outer < len + 2) continue;
    }
    out.found = true;
    addCause(out, m[1] || '');
  }
  return out;
}

// Which cancelled steps are a user-interruptible RUNNING EXECUTION, whose bare `context canceled` is
// the user's stop on its own: the dedicated RUN_COMMAND step (type 21: IDE foreground stop,
// mech/ide-canceled-01 1d46b61f#27, mech/ide-canceled-03 fded83f6#19) and the GENERIC step (type 132)
// whose tool call is run_command (app 2.22 / CLI, 9d9952f0#10). Every other step type and GENERIC
// tool (schedule, manage_task, ask_question (138), browser (85), …) needs corroboration for a BARE
// cancel; an explicit `by user` attribution is the user's cancel on any step.
const AGY_STEP_RUN_COMMAND = 21;
const AGY_STEP_GENERIC = 132;
const AGY_NONEXEC_CANCEL_CONFIRM_MS = 3000;

// The GENERIC step's tool name, from its tool call message near the payload start:
// `0a <len> <call id> 12 <len> <name> 1a` (`call_18801 / schedule`, `inqmkv6h / send_message`,
// `call_17443 / manage_task`). Both lengths must match exactly. '' when no call header parses.
function agyGenericStepToolCall(payload) {
  const text = toLatin1(payload).slice(0, 256);
  for (let at = text.indexOf('\x0a'); at >= 0; at = text.indexOf('\x0a', at + 1)) {
    const idLen = text.charCodeAt(at + 1);
    if (!(idLen > 0 && idLen < 0x80)) continue;
    const id = text.slice(at + 2, at + 2 + idLen);
    if (id.length !== idLen || !/^[\x21-\x7e]+$/.test(id)) continue;
    let p = at + 2 + idLen;
    if (text.charCodeAt(p) !== 0x12) continue;
    const nameLen = text.charCodeAt(p + 1);
    if (!(nameLen > 0 && nameLen < 0x80)) continue;
    const name = text.slice(p + 2, p + 2 + nameLen);
    p += 2 + nameLen;
    if (name.length !== nameLen || !/^[a-z_][a-z0-9_]*$/.test(name) || text.charCodeAt(p) !== 0x1a) continue;
    return { name, argsTagAt: p };
  }
  return null;
}
function agyGenericStepToolName(payload) {
  return agyGenericStepToolCall(payload)?.name || '';
}

// The step index a GENERIC manage_task step kills in conversation `conversationId`, or null. Its tool
// call header is followed by the JSON args field (`1a <varint len> {"Action":"kill","TaskId":
// "<cid>/task-<idx>",…}`, app 2.22 113c65d9#9, CLI 1e410b3c, IDE background-wakeup); the task index is
// the step index of the job it kills.
function agyManageTaskKilledStep(payload, conversationId) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload || ''), 'latin1');
  const call = agyGenericStepToolCall(buf);
  if (call?.name !== 'manage_task') return null;
  return agyKillArgsTaskStep(buf, call.argsTagAt, conversationId);
}

// The JSON args field at `argsTagAt` (`1a <varint len> {…}`) of a manage_task call: the step index its
// `{"Action":"kill","TaskId":"<cid>/task-<idx>"}` kills in `conversationId`, or null.
function agyKillArgsTaskStep(buf, argsTagAt, conversationId) {
  if (buf[argsTagAt] !== 0x1a) return null;
  let p = argsTagAt + 1;
  let len = 0;
  for (let shift = 0; p < buf.length && shift < 28; shift += 7, p += 1) {
    const b = buf[p];
    len += (b & 0x7f) * 2 ** shift;
    if (b < 0x80) { p += 1; break; }
  }
  if (!(len > 0) || p + len > buf.length) return null;
  let args;
  try { args = JSON.parse(buf.subarray(p, p + len).toString('utf8')); } catch { return null; }
  if (String(args?.Action || '').toLowerCase() !== 'kill') return null;
  const m = /^([0-9a-f-]{36})\/task-(\d+)$/i.exec(String(args?.TaskId || ''));
  if (!m || m[1].toLowerCase() !== String(conversationId || '').toLowerCase()) return null;
  return Number.parseInt(m[2], 10);
}

// R11-5: the PLANNER_RESPONSE step (type 15) that issued the kill. The model's response embeds the same
// tool call message the GENERIC step executes, `0a <len> <call id> 12 0b "manage_task" 1a <len> {args}`,
// deeper in its payload (app 113c65d9#8 issues the kill of task-3 that #9 executes, at byte 0x19d).
// The planner is always written before its GENERIC step (every kill in the 341-DB census is a 15/132
// pair, planner first), so it names the kill even when the cancelled job flips to status 6 before the
// GENERIC kill step exists. Returns every step index a manage_task kill call in the payload names in
// `conversationId` (a planner may issue several calls).
const AGY_STEP_PLANNER_RESPONSE = 15;
const AGY_MANAGE_TASK_NAME_FIELD = Buffer.from('\x12\x0bmanage_task\x1a', 'latin1');
function agyPlannerManageTaskKilledSteps(payload, conversationId) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload || ''), 'latin1');
  const out = [];
  for (let q = buf.indexOf(AGY_MANAGE_TASK_NAME_FIELD); q >= 0; q = buf.indexOf(AGY_MANAGE_TASK_NAME_FIELD, q + 1)) {
    // The call id field must end exactly where the name field starts: `0a <idLen> <id>`.
    let idOk = false;
    for (let idLen = 1; idLen < 0x80 && q - idLen - 2 >= 0; idLen += 1) {
      if (buf[q - idLen - 1] !== idLen || buf[q - idLen - 2] !== 0x0a) continue;
      if (/^[\x21-\x7e]+$/.test(buf.subarray(q - idLen, q).toString('latin1'))) { idOk = true; break; }
    }
    if (!idOk) continue;
    const killed = agyKillArgsTaskStep(buf, q + AGY_MANAGE_TASK_NAME_FIELD.length - 1, conversationId);
    if (Number.isInteger(killed)) out.push(killed);
  }
  return out;
}

// Byte filter for the rows agyManageTaskKills inspects: GENERIC steps and planner responses naming
// `"kill"` (the executed kill and the model call that issued it).
const AGY_KILL_STEP_SQL = `(step_type IN (${AGY_STEP_GENERIC}, ${AGY_STEP_PLANNER_RESPONSE}) AND instr(step_payload, X'226B696C6C22') > 0)`;

// killed step index -> the first later step that kills it with manage_task (the GENERIC kill step, or
// the planner response that issued the call), over rows carrying kill_hex.
function agyManageTaskKills(rows, conversationId) {
  const out = new Map();
  for (const row of rows || []) {
    const idx = Number(row?.idx);
    if (!Number.isInteger(idx) || !row?.kill_hex) continue;
    const payload = Buffer.from(String(row.kill_hex), 'hex');
    const killedSteps = Number(row.step_type) === AGY_STEP_PLANNER_RESPONSE
      ? agyPlannerManageTaskKilledSteps(payload, conversationId)
      : [agyManageTaskKilledStep(payload, conversationId)];
    for (const killed of killedSteps) {
      if (!Number.isInteger(killed) || killed >= idx) continue;
      if (!out.has(killed) || out.get(killed) > idx) out.set(killed, idx);
    }
  }
  return out;
}

// A GENERIC step whose tool call header does not parse is an unseen layout (every retained native
// GENERIC row parses: 474 rows across the app, IDE and CLI census) and keeps the prior rule.
function isAgyUserInterruptibleExecutionStep(stepType, payload) {
  const type = Number(stepType);
  if (type === AGY_STEP_RUN_COMMAND) return true;
  if (type !== AGY_STEP_GENERIC) return false;
  const tool = agyGenericStepToolName(payload);
  return !tool || tool === 'run_command';
}

// The GENERIC (type 132) run_command step's structured error line, written when the step's own
// error_details stay empty (app 2.22 / CLI: `Encountered error in step execution: context canceled`).
const STEP_EXECUTION_PREFIX = 'Encountered error in step execution: ';

// The error strings of the payload's step-execution lines, each bounded by its line end. Every
// retained native row frames the line as field 1, `0a <len> "\nEncountered …: <error>\n"` (followed by
// field 6, `32 …`), so the field ends exactly where the line does. Census of the 341 retained app/IDE/CLI
// DBs (2026-10-10): all 11 framed lines carry tag 0x0a and end just after the line's newline; none is
// unterminated. Only errors that start with `context canceled`.
// R11-6: R10-4 also bounded the line by the end of ANY length-delimited field that appeared to hold it.
// The bytes before a line can be command output, which can forge that framing: "output: ab8\nEncountered
// …: context canceled by manage_task\n" read `b` as a tag and `8` as a length that cut the cause to
// `context canceled `, turning the tool's kill into a bare user cancel. A framing is now native only with
// tag 0x0a and a field that ends with the line (at its newline or just past it), and such a field bounds
// nothing the line end does not; any other apparent field ending mid-line is output, so the line end is
// the only bound. An unterminated field (never retained) followed by a letter/digit tag byte therefore
// reads that byte into the cause, i.e. as another cause: never a false user cancel.
function stepExecutionCancelErrors(text) {
  const out = [];
  for (let i = text.indexOf(STEP_EXECUTION_PREFIX); i >= 0; i = text.indexOf(STEP_EXECUTION_PREFIX, i + 1)) {
    const from = i + STEP_EXECUTION_PREFIX.length;
    const newline = text.indexOf('\n', from);
    const error = text.slice(from, newline >= 0 ? newline : text.length);
    if (error.startsWith('context canceled')) out.push(error);
  }
  return out;
}

// The cause flags of one bounded error string: exact when it is the bare native string, else the pattern.
function boundedErrorCauses(error) {
  const exact = error.match(CONTEXT_CANCELED_EXACT_RE);
  if (!exact) return contextCanceledCauses(error);
  const out = { bare: false, byUser: false, other: false };
  addCause(out, exact[1] || '');
  return out;
}

// The cause of a cancellation ('bare' | 'user' | 'other' | ''). isAgyUserCancelText: is it a USER
// cancel? Only a bare or `by user` cause is; any other attributed
// cause (manage_task, or a cause not yet seen) is a model/tool kill and never the user's cancel.
// `errorText` (the step's own error_details) decides when it names a cause. Otherwise the payload
// decides, and only through its STRUCTURED error, never through the command line or output it also
// carries (a `grep "context canceled by manage_task"` must not reject the user's real stop):
//   1. the step-error field (31) holding the exact framed error string (every retained native row);
//   2. else the LAST `Encountered error in step execution: context canceled…` line (the native error
//      line follows the command line; for an unseen layout);
//   3. else, only when neither structure exists, the legacy whole-payload rule.
// `payload` may be a Buffer (the raw step_payload) or a latin1/ASCII string.
function agyCancelCause(errorText, payload = '') {
  const errFramed = framedContextCanceledCauses(errorText);
  if (errFramed.found) return causeVerdict(errFramed);
  const err = causeVerdict(contextCanceledCauses(toLatin1(errorText)));
  if (err) return err;
  const framed = framedContextCanceledCauses(payload, { stepErrorField: true });
  if (framed.found) return causeVerdict(framed);
  const text = toLatin1(payload);
  const lines = stepExecutionCancelErrors(text);
  if (lines.length) return causeVerdict(boundedErrorCauses(lines[lines.length - 1]));
  return causeVerdict(contextCanceledCauses(text));
}

function isAgyUserCancelText(errorText, payload = '') {
  const cause = agyCancelCause(errorText, payload);
  return cause === 'user' || cause === 'bare';
}
// Foreground gate lines, whole glog lines too (see GLOG_LINE): a prompt quoting "Surfacing tool confirmation" or
// "Responding to tool confirmation: convID=…" opens or answers no gate.
const PERMISSION_REQUEST_RE = new RegExp(GLOG_LINE + String.raw`Surfacing tool confirmation:\s*"([^"]+)"\s*at step\s*(\d+)\s*$`, 'i');
const PERMISSION_RESPONSE_RE = new RegExp(GLOG_LINE
  + String.raw`Responding to tool confirmation:\s*convID=` + CLI_UUID + String.raw`,\s*stepIdx=(\d+),\s*approved=(true|false)(?:,|\s*$)`, 'i');
const PERMISSION_STREAM_PREFIX = String.raw`^[IWEF]\d{4} \d\d:\d\d:\d\d(?:\.\d+)?\s+(?:\d+\s+)?(?:[^\]\s/]+/)*conversation_manager\.go:\d+\]\s+`;
const PERMISSION_STREAM_START_RE = new RegExp(PERMISSION_STREAM_PREFIX + 'Streaming conversation ' + CLI_UUID + String.raw`\s*$`, 'i');
const PERMISSION_STREAM_STOP_RE = new RegExp(PERMISSION_STREAM_PREFIX + String.raw`Stopping conversation stream\s*$`, 'i');
// A delegated sub-agent's gate normally goes through subagent_manager.go.
// Focusing that agent can resurface the same gate through the foreground path.
//   request: "addFromDiff: added to queue: <sub-convID> step N"   (the gate becomes pending — the
//            sub-agent is awaiting-user, mirrored by the sub-agent DB's status=9)
//   grant:   "TriggerSubagentApprovalFast: sending approval for <who> (<sub-convID>) step N"
// Both lines carry the SUB-AGENT conversation id explicitly, so the signal keeps the child scope and
// the gemini hook store routes it to the parent watch via the cascade subAgentIds path
// (getPermissionPendingHintForTracking → snapshotMatchesTrackingOrSubAgent). Without this the parent
// watch never flips to needs-input while a sub-agent is blocked on the user (per-platform sub-agent
// gate detection gap). See scripts/sessions/agy_cli_signal_session.js sub-agent-permission grading.
// AGY CLI 1.5.14 writes "updatePendingApprovalsQueue: added to queue and marked seen: <sub-convID> step N" (live agy-cli
// child captures, 2026-11-24) for a child's tool permission AND for a child's ask_question (question capture: the
// child's ask_question PreToolUse, then this line, then "AskQuestion response for conversation <child> step N" and no
// approval line). That queue line alone therefore names no gate kind: its signal carries awaits_own_tool, and the hook
// store opens a permission only once the child's own PreToolUse at that step is a tool other than ask_question
// (lib/agy_cli_approval_queue.js). Both wordings are matched as whole glog lines of subagent_manager.go, each with its
// own function, so a line quoting the text ("not added to queue and marked seen: …") is no request.
// The queue's closes, also whole lines: "AskQuestion response for conversation <c> step N" (a question answered),
// "updatePendingApprovalsQueue: adding to removed list: <c> step N" and "… pruned seenApproval for <c> step N" (an
// entry removed, after its approval); each is an approval_queue_closed signal naming the child and step.
const GLOG_PREFIX = String.raw`^[IWEF]\d{4} \d\d:\d\d:\d\d(?:\.\d+)?\s+(?:\d+\s+)?`;
const SUBAGENT_PERMISSION_REQUEST_RE = new RegExp(GLOG_PREFIX + String.raw`subagent_manager\.go:\d+\]\s+`
  + String.raw`(?:addFromDiff: added to queue|(updatePendingApprovalsQueue): added to queue and marked seen):\s*([0-9a-f-]{36})\s+step\s+(\d+)\s*$`, 'i');
const SUBAGENT_APPROVAL_QUEUE_CLOSE_RE = new RegExp(GLOG_PREFIX + String.raw`(?:server\.go:\d+\]\s+AskQuestion response for conversation ([0-9a-f-]{36}) step (\d+) \(\d+ responses?\)`
  + String.raw`|subagent_manager\.go:\d+\]\s+updatePendingApprovalsQueue: (?:adding to removed list:|pruned seenApproval for) ([0-9a-f-]{36}) step (\d+))\s*$`, 'i');
const SUBAGENT_PERMISSION_GRANT_RE = new RegExp(GLOG_PREFIX + String.raw`subagent_manager\.go:\d+\]\s+`
  + String.raw`TriggerSubagentApprovalFast: sending approval for [^()"\n]*\(` + CLI_UUID + String.raw`\)\s+step\s+(\d+)\s*$`, 'i');
// How many of the newest cli-*.log files to tail for permission/cancel signals.
// Each concurrent agy-cli conversation writes its own log, so this must cover the
// number of agents that can be active at once. 3 was too low for the test harness,
// which launches a full wave of agy-cli jobs in parallel (--no-max): a gate/cancel
// scenario whose log fell outside the 3 newest never had its signal read, so its
// watch never cleared. Reads are incremental (offsets) and unchanged files are
// skipped, so a higher cap is cheap even for normal single-agent use.
const DEFAULT_MAX_FILES = 32;
const DEFAULT_MAX_APP_DBS = 5;
const AGY_APP_PERMISSION_WAL_READ_MAX_BYTES = 512 * 1024;
// WAL-scanned permission events held while their conversation DB cannot be read (W48/R24-3), per WAL.
const AGY_APP_PERMISSION_WAL_PENDING_MAX = 64;
// Tool-type tags scanned in the conversation DB/WAL bytes to catch a gate the instant it is written
// (the real-time path — the row poll only sees the gate once it lands in the main DB, often already
// answered). `read_file` is here because agy gates file reads too ("Surfacing tool confirmation:
// ReadFile …"): the agent is genuinely blocked ~2-3s waiting for the user, so Orchestra must surface
// it as needs-input like command/write gates. The blob encoding is identical (0x0a tag / 0x12 detail
// / optional 0x10 0x01 approved), so the same scan handles it.
const AGY_APP_PERMISSION_TOOL_TYPES = ['command', 'write_file', 'read_file'];
const DEFAULT_APP_LANGUAGE_SERVER_LOG = path.join(
  os.homedir(),
  'Library',
  'Logs',
  'Antigravity',
  'language_server.log'
);
const SQLITE_BIN = '/usr/bin/sqlite3';
const execFileAsync = promisify(execFile);

function getAgyCliLogDir(homeDir = os.homedir()) {
  return path.join(homeDir, '.gemini', 'antigravity-cli', 'log');
}

function getAgyAppConversationsDir(homeDir = os.homedir()) {
  return path.join(homeDir, '.gemini', 'antigravity', 'conversations');
}

// Antigravity IDE (agy-ide) data root. Its conversation DBs use the same steps/permission
// encoding as the app's (verified on an IDE 2.5.5 DB), so the app decoders are reused with this dir.
function getAgyIdeConversationsDir(homeDir = os.homedir()) {
  return path.join(homeDir, '.gemini', 'antigravity-ide', 'conversations');
}

function getAgyCliConversationsDir(homeDir = os.homedir()) {
  return path.join(homeDir, '.gemini', 'antigravity-cli', 'conversations');
}

function parseCliCancelSignals(chunk = '', options = {}) {
  const out = [];
  let latestConversationId = options.conversationId || '';
  for (const line of String(chunk || '').split('\n')) {
    const created = line.match(CREATED_CONVERSATION_RE);
    if (created) latestConversationId = created[1];
    const m = line.match(CANCEL_RE);
    if (m) {
      latestConversationId = m[1];
      out.push({
        kind: 'cancel_in_progress',
        conversationId: m[1],
        raw: line,
      });
      continue;
    }
    if (latestConversationId && CONTEXT_CANCELED_RE.test(line) && isAgyUserCancelText(line)) {
      out.push({
        kind: 'context_canceled',
        conversationId: latestConversationId,
        raw: line,
      });
    }
  }
  return out;
}

function latestCliConversationId(chunk = '') {
  let conversationId = '';
  for (const line of String(chunk || '').split('\n')) {
    const created = line.match(CREATED_CONVERSATION_RE);
    if (created) conversationId = created[1];
  }
  return conversationId;
}

function parseCliPermissionSignals(chunk = '', focus = null) {
  const out = [];
  for (const line of String(chunk || '').split('\n')) {
    if (focus) {
      const created = line.match(CREATED_CONVERSATION_RE);
      const stream = line.match(PERMISSION_STREAM_START_RE);
      if (created) focus.created = created[1];
      if (stream) focus.stream = stream[1];
      if (PERMISSION_STREAM_STOP_RE.test(line)) focus.stream = '';
    }
    const req = line.match(PERMISSION_REQUEST_RE);
    if (req) {
      const foreground = focus && (focus.stream ?? focus.created);
      out.push({
        kind: 'permission_requested',
        tool_label: req[1],
        step_index: Number.parseInt(req[2], 10),
        ...(focus ? { conversationId: foreground || '',
          ...(foreground && focus.children.has(foreground.toLowerCase()) ? { subagent: true } : {}) } : {}),
        raw: line,
      });
      continue;
    }
    const resp = line.match(PERMISSION_RESPONSE_RE);
    if (resp) {
      out.push({
        kind: 'permission_granted',
        conversationId: resp[1],
        step_index: Number.parseInt(resp[2], 10),
        approved: String(resp[3]).toLowerCase() === 'true',
        ...(focus?.children.has(resp[1].toLowerCase()) ? { subagent: true } : {}),
        raw: line,
      });
      continue;
    }
    // Sub-agent gate request/grant lines (see the RE comments above). These carry the SUB-AGENT
    // conversation id, so the signal stays child-scoped and is routed to the parent watch by the
    // cascade subAgentIds path. `subagent: true` lets the session cross-check count child gates by
    // (conversationId, step) rather than folding them into the parent's step set.
    const subReq = line.match(SUBAGENT_PERMISSION_REQUEST_RE);
    if (subReq) {
      focus?.children.add(subReq[2].toLowerCase());
      out.push({
        kind: 'permission_requested',
        tool_label: 'sub_agent',
        conversationId: subReq[2],
        step_index: Number.parseInt(subReq[3], 10),
        subagent: true,
        ...(subReq[1] ? { awaits_own_tool: true } : {}),
        raw: line,
      });
      continue;
    }
    const queueClose = line.match(SUBAGENT_APPROVAL_QUEUE_CLOSE_RE);
    if (queueClose) {
      focus?.children.add((queueClose[1] || queueClose[3]).toLowerCase());
      out.push({
        kind: 'approval_queue_closed',
        conversationId: queueClose[1] || queueClose[3],
        step_index: Number.parseInt(queueClose[2] || queueClose[4], 10),
        close: queueClose[1] ? 'question-answered' : 'removed',
        subagent: true,
        raw: line,
      });
      continue;
    }
    const subGrant = line.match(SUBAGENT_PERMISSION_GRANT_RE);
    if (subGrant) {
      focus?.children.add(subGrant[1].toLowerCase());
      out.push({
        kind: 'permission_granted',
        conversationId: subGrant[1],
        step_index: Number.parseInt(subGrant[2], 10),
        approved: true,
        subagent: true,
        raw: line,
      });
    }
  }
  return out;
}

function parseAppLanguageServerCancelSignals(chunk = '') {
  const out = [];
  for (const line of String(chunk || '').split('\n')) {
    const raw = line.trim();
    if (!raw) continue;
    const cancelMatch = raw.match(/Cancelling in-progress response for conversation ([0-9a-f-]{36})/i);
    if (cancelMatch) {
      out.push({
        kind: 'cancel_in_progress',
        conversationId: cancelMatch[1],
        raw,
      });
      continue;
    }
    if (/context canceled(?: by user)?/i.test(raw) && isAgyUserCancelText(raw)) {
      out.push({ kind: 'context_canceled', raw });
      continue;
    }
    if (/signal:\s*killed/i.test(raw) && /hook/i.test(raw)) {
      out.push({ kind: 'hook_killed', raw });
      continue;
    }
    if (/task-app-hooks_Stop_0_0": executing command/.test(raw)) {
      out.push({ kind: 'stop_hook_executing', raw });
    }
  }
  return out;
}

function readVarint(buf, pos) {
  let out = 0;
  let shift = 0;
  let i = pos;
  while (i < buf.length && shift <= 28) {
    const byte = buf[i];
    out |= (byte & 0x7f) << shift;
    i += 1;
    if ((byte & 0x80) === 0) return { value: out, pos: i };
    shift += 7;
  }
  return null;
}

function mostlyPrintable(text) {
  if (!text || text.length < 3) return false;
  let printable = 0;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) return false;
    if (code === 9 || code === 10 || code === 13 || (code >= 32 && code <= 126)) printable += 1;
  }
  return printable / text.length > 0.85;
}

function parsePermissionBlobFields(buf, depth = 0) {
  const strings = [];
  let approved = false;
  let pos = 0;
  while (pos < buf.length) {
    const key = readVarint(buf, pos);
    if (!key) break;
    pos = key.pos;
    const wire = key.value & 0x7;
    if (wire === 0) {
      const value = readVarint(buf, pos);
      if (!value) break;
      if (value.value === 1) approved = true;
      pos = value.pos;
      continue;
    }
    if (wire === 2) {
      const len = readVarint(buf, pos);
      if (!len) break;
      pos = len.pos;
      const end = pos + len.value;
      if (end > buf.length) break;
      const slice = buf.subarray(pos, end);
      const text = slice.toString('utf8');
      if (mostlyPrintable(text)) strings.push(text);
      if (depth < 4) {
        const nested = parsePermissionBlobFields(slice, depth + 1);
        strings.push(...nested.strings);
        approved = approved || nested.approved;
      }
      pos = end;
      continue;
    }
    if (wire === 1) {
      pos += 8;
      continue;
    }
    if (wire === 5) {
      pos += 4;
      continue;
    }
    break;
  }
  return { strings, approved };
}

function parseAgyAppPermissionBlob(hex = '') {
  const clean = String(hex || '').trim();
  if (!clean || !/^[a-f0-9]+$/i.test(clean) || clean.length % 2 !== 0) return null;
  let buf;
  try {
    buf = Buffer.from(clean, 'hex');
  } catch {
    return null;
  }
  const parsed = parsePermissionBlobFields(buf);
  const strings = [...new Set(parsed.strings.map((s) => s.trim()).filter(Boolean))];
  const toolType = strings.find((s) => ['command', 'write_file'].includes(s)) || strings[0] || '';
  const detail = strings.find((s) => s !== toolType && (s.startsWith('/') || /\s/.test(s))) || '';
  if (!toolType && !detail) return null;
  return {
    tool_type: toolType,
    detail,
    approved: parsed.approved,
  };
}

// File-edit permission gates (write_to_file / edit_file) are NOT stored as a `permissions` blob like
// shell-command gates are — they are a step_type=5 step whose step_payload carries the tool call, and
// the gate is "open" while status=9 (awaiting the user). The payload is protobuf with an embedded JSON
// tool-args object; pull a tool name + target file out of the ASCII bits for display.
const AGY_APP_FILE_EDIT_TOOLS = ['write_to_file', 'edit_file', 'replace_in_file', 'create_file', 'apply_diff'];
const AGY_APP_FILE_EDIT_STEP_TYPE = 5;

function parseAgyAppFileEditGate(payloadHex = '') {
  const out = { tool_type: 'file_edit', detail: '' };
  const clean = String(payloadHex || '').trim();
  if (!clean || !/^[a-f0-9]+$/i.test(clean) || clean.length % 2 !== 0) return out;
  let text = '';
  try {
    text = Buffer.from(clean, 'hex').toString('utf8');
  } catch {
    return out;
  }
  const tool = AGY_APP_FILE_EDIT_TOOLS.find((t) => text.includes(t));
  if (tool) out.tool_type = tool;
  const target = text.match(/"TargetFile"\s*:\s*"([^"]+)"/);
  const summary = text.match(/"toolSummary"\s*:\s*"([^"]+)"/);
  out.detail = (target && target[1]) || (summary && summary[1]) || '';
  return out;
}

// File-read permission gates (view_file / read_file) are a step_type=8 step — "Allow read access to
// this path?" — analogous to the step_type=5 file-edit gate but with the path under "AbsolutePath"
// (not "TargetFile"). The agent is genuinely blocked at status=9 awaiting the user, so this must be
// surfaced as needs-input like the write/command gates. Returns null for a step_type=8 row that is
// NOT a recognizable file read, so over-selecting every step_type=8 row is safe (type 8 is reused for
// non-gate steps; only rows whose payload names a read tool become a signal). The canonical tag is
// `read_file` (matches AGY_APP_PERMISSION_TOOL_TYPES + the WAL-blob read gate), so list it first.
// The new toolset's GENERIC read_file{Path} gate is read by agyAppNewToolsetPathGate first.
const AGY_APP_FILE_READ_TOOLS = ['read_file', 'view_file'];
const AGY_APP_FILE_READ_STEP_TYPE = 8;

function parseAgyAppFileReadGate(payloadHex = '') {
  const clean = String(payloadHex || '').trim();
  if (!clean || !/^[a-f0-9]+$/i.test(clean) || clean.length % 2 !== 0) return null;
  let text = '';
  try {
    text = Buffer.from(clean, 'hex').toString('utf8');
  } catch {
    return null;
  }
  const tool = AGY_APP_FILE_READ_TOOLS.find((t) => text.includes(t));
  if (!tool) return null;
  const abs = text.match(/"AbsolutePath"\s*:\s*"([^"]+)"/);
  const summary = text.match(/"toolSummary"\s*:\s*"([^"]+)"/);
  return { tool_type: tool, detail: (abs && abs[1]) || (summary && summary[1]) || '' };
}

// Shell/command permission gates (run_command — "Allow running this command?") are step_type=21. The
// `permissions` blob the granted-side branch keys off is NOT written while the gate is still awaiting
// the user: at status=9 the row is step_type=21 with NO blob, and the blob only lands once the gate is
// answered (status flips to 2/3, blob re-stamped approved). So — exactly like the file-edit/read gates
// — the AWAITING command gate must be detected by status=9 + the step_payload, otherwise the request
// is invisible until it is already granted. The command lives in the payload's "CommandLine" (JSON tool
// args), with "toolSummary" as a display fallback.
const AGY_APP_RUN_COMMAND_STEP_TYPE = 21;

// Antigravity v2.3.1 encodes several tool gates through a generic step_type (132) instead of the plain
// file-edit (5) / file-read (8) rows the older app used. The type is also reused for non-permission UI
// interactions such as structured `ask_question`, so status=9 alone is not a permission predicate. A
// real permission row pends at status=9 while awaiting the user, exactly like the type-21 command gate, and the
// auto-approve driver already lists it (lib/agy_app_auto_flow.js AGY_PERMISSION_GATE_STEP_TYPES=[5,8,21,
// 132]) — but the signal emitter below never recognized it, so on v2.3.1 those file gates were APPROVED
// yet emitted NO needs-input signal (the request/continue pair went missing and gate grading failed).
// Recognize it here so the recorder + live watch surface the gate, mirroring the blob-less type-21 branch
// (requested at status=9; other statuses fall through so the request/grant dedup pairs the clear when the
// pending boolean drops). Observed live 2026-07-03 and again on the v2.3.1 permission recapture 2026-07-20.
const AGY_APP_FILE_GATE_VARIANT_STEP_TYPE = 132;

// Native CORTEX step statuses that end a step (lib/antigravity_db_status.js: 3 DONE, 5 CLEARED,
// 6 CANCELED, 7 ERROR, 12 INTERRUPTED). A gate row at one of these is no longer awaiting the user.
const AGY_TERMINAL_STEP_STATUSES = new Set([3, 5, 6, 7, 12]);

// Exact protobuf string fields of a step_payload (the native tool-call name is one such field: the
// tool-call message is {1: call id, 2: tool name, 3: JSON args}). An exact field — not a substring of
// the payload text — is the identity, so a question/command that merely MENTIONS a tool name in its
// text or arguments cannot qualify. Empty set for an unparseable payload.
function agyPayloadStringFields(payloadHex = '') {
  const clean = String(payloadHex || '').trim();
  if (!clean || !/^[a-f0-9]+$/i.test(clean) || clean.length % 2 !== 0) return new Set();
  try {
    return new Set(parsePermissionBlobFields(Buffer.from(clean, 'hex')).strings);
  } catch {
    return new Set();
  }
}

// The native tool call of a step_payload: the first protobuf message (depth-first, payload order)
// whose field 1 is a `call_…` id string and whose field 2 is an identifier string (ChatToolCall
// 1 id / 2 name), with that SAME message's field 3 (3 arguments JSON) as `argsText` ('' when
// absent). Observed on every GENERIC (132) tool row in the app/IDE/CLI stores (Antigravity app
// 2.22.0, agy-cli 1.3.x, and the service-delivered new toolset: agy-cli 1.3.4 2026-10-20 write_file /
// read_file / invoke_subagent rows at payload 5.4). null when the payload is not protobuf-shaped or
// carries no tool call.
function agyPayloadToolCall(payloadHex = '', { includeCallId = false } = {}) {
  const clean = String(payloadHex || '').trim();
  if (!clean || !/^[a-f0-9]+$/i.test(clean) || clean.length % 2 !== 0) return null;
  let buf;
  try {
    buf = Buffer.from(clean, 'hex');
  } catch {
    return null;
  }
  const visit = (msg, depth) => {
    let pos = 0;
    let callId = '';
    let name = '';
    let args = null;
    const nested = [];
    while (pos < msg.length) {
      const key = readVarint(msg, pos);
      if (!key) return null;
      pos = key.pos;
      const field = Math.floor(key.value / 8);
      const wire = key.value & 0x7;
      if (wire === 0) {
        const value = readVarint(msg, pos);
        if (!value) return null;
        pos = value.pos;
      } else if (wire === 1) {
        pos += 8;
      } else if (wire === 5) {
        pos += 4;
      } else if (wire === 2) {
        const len = readVarint(msg, pos);
        if (!len) return null;
        const end = len.pos + len.value;
        if (end > msg.length) return null;
        const slice = msg.subarray(len.pos, end);
        if (field === 1 && !callId && slice.length <= 64) {
          const text = slice.toString('utf8');
          if (/^call_[A-Za-z0-9_-]+$/.test(text)) callId = text;
        } else if (field === 2 && !name && slice.length <= 64) {
          const text = slice.toString('utf8');
          if (/^[a-z][a-z0-9_]*$/.test(text)) name = text;
        } else if (field === 3 && args === null) {
          args = slice;
        }
        if (depth < 4 && slice.length > 2) nested.push(slice);
        pos = end;
      } else {
        return null;
      }
    }
    if (callId && name) return { ...(includeCallId ? { callId } : {}), name, argsText: args ? args.toString('utf8') : '' };
    for (const child of nested) {
      const found = visit(child, depth + 1);
      if (found) return found;
    }
    return null;
  };
  try {
    return visit(buf, 0);
  } catch {
    return null;
  }
}

// The native tool-call name of a step_payload (agyPayloadToolCall). '' when the payload is not
// protobuf-shaped or carries no tool call, so callers can keep their structure-light fallback for
// such payloads.
function agyPayloadToolCallName(payloadHex = '') {
  return agyPayloadToolCall(payloadHex)?.name || '';
}

// The tool call's OWN arguments: its arguments JSON text decoded to a plain object, or null (absent,
// unparseable, or not an object). Never a value read from any other part of the payload.
function agyToolCallOwnArgs(call) {
  if (!call || typeof call.argsText !== 'string' || !call.argsText) return null;
  let args;
  try {
    args = JSON.parse(call.argsText);
  } catch {
    return null;
  }
  return args && typeof args === 'object' && !Array.isArray(args) ? args : null;
}

function decodeJsonStringValue(raw) {
  try {
    const value = JSON.parse(`"${raw}"`);
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

// GENERIC (132) write-access gate — "Allow write access to this path?". Live on Antigravity app
// 2.22.0 (2026-10-10 permission-request recheck, step 18): a write_to_file outside the workspace
// pends at status=9 with NO permissions blob; its payload's tool-call name field is write_to_file and
// its JSON args carry "TargetFile". After the answer the row gains a `permissions` blob that decodes
// (parseAgyAppPermissionBlob) to { tool_type: 'write_file', detail: <TargetFile> }. So the request is
// tagged with the same canonical `write_file` kind and the decoded TargetFile path as detail: the
// request/grant pair then shares tool_type AND detail, and filterStaleWalPermissionRequests (joined
// on detail) reconciles the WAL byte-scan of the same gate against this row.
//
// The edit tools (replace_file_content / multi_replace_file_content) take the same TargetFile
// argument and are classified as permission-gated by the hook reader (isPermissionGatedPreToolUse);
// the native write gate is path-scoped and its blob kind is `write_file` regardless of the tool. No
// gated edit-tool row has been observed natively yet (every banked/native edit row ran inside the
// workspace without a gate), so their inclusion is by that shared gate contract, not a recording.
const AGY_APP_GENERIC_WRITE_GATE_TOOLS = ['write_to_file', 'replace_file_content', 'multi_replace_file_content'];

// The service-delivered NEW toolset (every AGY app and CLI conversation since about 2026-10-20,
// independent of the client build: the same agy-cli 1.3.4 binary offered the old tools on 2026-10-13
// and these on 2026-10-20; the app 2.24.0 O4-A01 run too) writes with
// write_file{Path,Content,Overwrite,ArtifactMetadata} and edits with
// edit_file{Path,Target,Replacement,ArtifactMetadata}: no TargetFile and no toolSummary. Native shape
// (agy-cli 1.3.4, 2026-10-26 C1-02 child step 2): a write_file outside the workspace pended at status 9
// (transitions 1>2>9>2>3) with its tool call at payload 5.4 {1 call id, 2 "write_file", 3 args JSON};
// after the answer the row gained the `write_file` permissions blob whose detail is that call's Path.
// So the request is the canonical `write_file` kind with the call's OWN Path argument (its arguments
// JSON, decoded) as detail — never a path borrowed from the payload's permission-request strings, its
// effect params or any other text — and only when the payload's own step record (5.20 {2 step,
// 4 conversation}) names this row's step (agyPayloadOwnStep). A call without a non-empty string Path is
// not a recognizable gate. No gated edit_file row has been observed yet: it shares the path-scoped
// write gate by the same contract as the old edit tools.
const AGY_APP_PATH_WRITE_GATE_TOOLS = ['write_file', 'edit_file'];

function parseAgyAppPathWriteGate(payloadHex = '') {
  const call = agyPayloadToolCall(payloadHex);
  if (!call || !AGY_APP_PATH_WRITE_GATE_TOOLS.includes(call.name)) return null;
  const args = agyToolCallOwnArgs(call);
  const detail = args && typeof args.Path === 'string' ? args.Path.trim() : '';
  return detail ? { tool_type: 'write_file', tool_name: call.name, detail } : null;
}

// The step a GENERIC step_payload states as its own: payload 5.20 (CortexStep source step info,
// the same {1 trajectory, 2 step, 4 conversation} message as steps.metadata 20, decodeAgyStepMetadata),
// as { step, conversationId } (an absent step field is proto3 step 0), or null when the payload does not
// carry it. Every gate-candidate row (types 5/8/21/132 or a permissions blob) of the 2026-10-26 native
// corpus (220 app + 300 CLI conversation stores, 4,218 rows) names exactly its own row and conversation.
function agyPayloadOwnStep(payloadHex = '') {
  const clean = String(payloadHex || '').trim();
  if (!clean || !/^[a-f0-9]+$/i.test(clean) || clean.length % 2 !== 0) return null;
  const sub = (msg, wanted) => {
    let pos = 0;
    const out = { bytes: null, varint: null };
    while (pos < msg.length) {
      const key = readVarint(msg, pos);
      if (!key) return null;
      pos = key.pos;
      const field = Math.floor(key.value / 8);
      const wire = key.value & 0x7;
      if (wire === 0) {
        const value = readVarint(msg, pos);
        if (!value) return null;
        if (field === wanted && out.varint === null) out.varint = value.value;
        pos = value.pos;
      } else if (wire === 1) {
        pos += 8;
      } else if (wire === 5) {
        pos += 4;
      } else if (wire === 2) {
        const len = readVarint(msg, pos);
        if (!len) return null;
        const end = len.pos + len.value;
        if (end > msg.length) return null;
        if (field === wanted && out.bytes === null) out.bytes = msg.subarray(len.pos, end);
        pos = end;
      } else {
        return null;
      }
    }
    return pos === msg.length ? out : null;
  };
  try {
    const step = sub(Buffer.from(clean, 'hex'), 5);
    const info = step?.bytes ? sub(step.bytes, 20) : null;
    if (!info?.bytes) return null;
    const stepField = sub(info.bytes, 2);
    const conversationField = sub(info.bytes, 4);
    if (!stepField || !conversationField?.bytes) return null;
    const conversationId = conversationField.bytes.toString('utf8');
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(conversationId)) return null;
    return { step: stepField.varint === null ? 0 : stepField.varint, conversationId };
  } catch {
    return null;
  }
}

// A pending GENERIC gate of the NEW toolset (AGY_APP_PATH_WRITE_GATE_TOOLS, and read_file{Path} with no
// AbsolutePath): its signal, null when it is such a call but not a recognizable gate, or undefined when
// the call is not a new-toolset path tool (the caller's older decoders then apply, unchanged). The gate
// is recognized only from the exact tool call's OWN Path argument, and only when the payload's own step
// record names this row's step (and, when the caller states it, this conversation): a path is never
// taken from the permission-request strings, the effect params, a toolSummary or another step's row.
// A read_file call without a Path stays a read gate with no detail (the old read rule); a write/edit
// call without one is no gate (the old write rule).
function agyAppNewToolsetPathGate(row, call, conversationId = '') {
  if (!call) return undefined;
  const write = AGY_APP_PATH_WRITE_GATE_TOOLS.includes(call.name);
  const args = agyToolCallOwnArgs(call);
  const read = call.name === 'read_file' && !!args && !Object.hasOwn(args, 'AbsolutePath');
  if (!write && !read) return undefined;
  const own = agyPayloadOwnStep(row?.payload_hex);
  const idx = Number.parseInt(row?.idx, 10);
  if (!own || (Number.isInteger(idx) && own.step !== idx)
    || (conversationId && own.conversationId.toLowerCase() !== String(conversationId).toLowerCase())) return null;
  const detail = args && typeof args.Path === 'string' ? args.Path.trim() : '';
  if (write) return detail ? { status: 'requested', tool_type: 'write_file', detail, approved: false } : null;
  return { status: 'requested', tool_type: 'read_file', detail, approved: false };
}

function parseAgyAppGenericWriteGate(payloadHex = '', fields = null) {
  const names = fields instanceof Set ? fields : agyPayloadStringFields(payloadHex);
  const tool = AGY_APP_GENERIC_WRITE_GATE_TOOLS.find((name) => names.has(name));
  if (!tool) return parseAgyAppPathWriteGate(payloadHex);
  const clean = String(payloadHex || '').trim();
  let text = '';
  try {
    text = Buffer.from(clean, 'hex').toString('utf8');
  } catch {
    return null;
  }
  const target = text.match(/"TargetFile"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  const detail = target ? decodeJsonStringValue(target[1]).trim() : '';
  if (!detail) return null;
  return { tool_type: 'write_file', tool_name: tool, detail };
}

function parseAgyAppRunCommandGate(payloadHex = '') {
  const out = { tool_type: 'run_command', detail: '' };
  const clean = String(payloadHex || '').trim();
  if (!clean || !/^[a-f0-9]+$/i.test(clean) || clean.length % 2 !== 0) return out;
  let text = '';
  try {
    text = Buffer.from(clean, 'hex').toString('utf8');
  } catch {
    return out;
  }
  const cmd = text.match(/"CommandLine"\s*:\s*"([^"]+)"/);
  const summary = text.match(/"toolSummary"\s*:\s*"([^"]+)"/);
  out.detail = (cmd && cmd[1]) || (summary && summary[1]) || '';
  return out;
}

// Normalize one steps-table row into a permission signal, covering ALL gate encodings:
//   - shell / command gates: a `permissions` blob whose approved flag drives requested vs granted
//   - file-edit gates: step_type=5 with NO blob; status=9 = awaiting the user (requested), else granted
//   - file-read gates: step_type=8 with NO blob; same status semantics — "Allow read access to this path?"
//   - generic (132) gates: status=9 only, identified by the payload (write/edit, read, run_command,
//     ask_permission); a structured ask_question in the same encoding is excluded; both the old
//     toolset (write_to_file{TargetFile}, view_file{AbsolutePath}) and the service-delivered new one
//     (write_file / edit_file / read_file with Path, agyAppNewToolsetPathGate)
// Returns null for rows that are not a gate, so a row reader can over-select (e.g. every step_type=5/8)
// and let this filter — non-gated writes never hit status=9, a step_type=8 row that isn't a recognizable
// file read is dropped by parseAgyAppFileReadGate, and the caller's request/grant dedup drops a row first
// seen already-granted. `conversationId` (optional; default row.conversationId) is the conversation whose
// store the row was read from: a new-toolset gate whose payload names another conversation is no gate.
function agyAppPermissionRowSignal(row, { conversationId = row?.conversationId || '' } = {}) {
  if (row && row.permissions_hex) {
    const parsed = parseAgyAppPermissionBlob(row.permissions_hex);
    if (!parsed) return null;
    return {
      status: parsed.approved ? 'granted' : 'requested',
      tool_type: parsed.tool_type,
      detail: parsed.detail,
      approved: parsed.approved,
    };
  }
  if (row && Number.parseInt(row.step_type, 10) === AGY_APP_FILE_EDIT_STEP_TYPE) {
    const requested = Number.parseInt(row.status, 10) === 9;
    const fe = parseAgyAppFileEditGate(row.payload_hex);
    return { status: requested ? 'requested' : 'granted', tool_type: fe.tool_type, detail: fe.detail, approved: !requested };
  }
  if (row && Number.parseInt(row.step_type, 10) === AGY_APP_FILE_READ_STEP_TYPE) {
    const fr = parseAgyAppFileReadGate(row.payload_hex);
    if (!fr) return null;
    const requested = Number.parseInt(row.status, 10) === 9;
    return { status: requested ? 'requested' : 'granted', tool_type: fr.tool_type, detail: fr.detail, approved: !requested };
  }
  // v2.3.1 generic variant: an AWAITING row is a permission only when its payload proves a known
  // write-access gate (exact write/edit tool name + TargetFile), file-read gate, a nonempty
  // run_command gate, or the explicit ask_permission wrapper. In particular,
  // structured ask_question rows use the same type/status and must not open a permission episode.
  // Other statuses are not pending gates; the request/grant dedup emits the clear when the pending
  // boolean drops (same shape as the type-21 branch below).
  if (row && Number.parseInt(row.step_type, 10) === AGY_APP_FILE_GATE_VARIANT_STEP_TYPE) {
    if (Number.parseInt(row.status, 10) !== 9) return null;
    const call = agyPayloadToolCall(row.payload_hex);
    const toolName = call ? call.name : '';
    const fields = agyPayloadStringFields(row.payload_hex);
    // A structured question persisted as type 132 is a question gate, never a permission episode,
    // whatever its text mentions (same exact-name rule as readRemoteAgyPendingPermission).
    if (toolName === 'ask_question' || fields.has('ask_question')) return null;
    // Write-access gate (write_to_file / edit tools with TargetFile), identified by the exact native
    // tool-call name and checked before the substring-based read check, so file CONTENT that mentions
    // view_file cannot turn a write gate into a read gate. A write tool without a TargetFile is not a
    // recognizable gate (null), never a guessed one.
    if (AGY_APP_GENERIC_WRITE_GATE_TOOLS.includes(toolName)) {
      const wg = parseAgyAppGenericWriteGate(row.payload_hex, new Set([toolName]));
      return wg ? { status: 'requested', tool_type: wg.tool_type, detail: wg.detail, approved: false } : null;
    }
    // The new toolset's write_file / edit_file / read_file{Path} gate: the exact call's own Path at this
    // row's own step (agyAppNewToolsetPathGate); undefined leaves every older encoding to the rules below.
    const fresh = agyAppNewToolsetPathGate(row, call, conversationId);
    if (fresh !== undefined) return fresh;
    // When the payload names its tool call exactly, that name alone selects the read / command
    // branch: a run_command whose arguments MENTION view_file is a command gate, and a view_file
    // whose path mentions run_command is a read gate. The substring checks remain only for a payload
    // without a decodable tool-call name (older encodings).
    const readByName = !toolName || AGY_APP_FILE_READ_TOOLS.includes(toolName);
    const commandByName = !toolName || toolName === 'run_command';
    const fr = readByName ? parseAgyAppFileReadGate(row.payload_hex) : null;
    if (fr) {
      return { status: 'requested', tool_type: fr.tool_type, detail: fr.detail, approved: false };
    }
    const clean = String(row.payload_hex || '').trim();
    let payloadText = '';
    if (clean && /^[a-f0-9]+$/i.test(clean) && clean.length % 2 === 0) {
      try { payloadText = Buffer.from(clean, 'hex').toString('utf8'); } catch { payloadText = ''; }
    }
    const rc = parseAgyAppRunCommandGate(row.payload_hex);
    if (commandByName
      && (toolName === 'run_command' || /\brun_command\b/.test(payloadText))
      && /"CommandLine"\s*:\s*"[^"]+"/.test(payloadText)
      && rc.detail) {
      return { status: 'requested', tool_type: rc.tool_type, detail: rc.detail, approved: false };
    }
    if (/\bask_permission\b/.test(payloadText)) {
      return { status: 'requested', tool_type: 'file', detail: '', approved: false };
    }
    return null;
  }
  // Blob-less step_type=21: a command gate that is still AWAITING the user (status=9, blob not yet
  // written). Surface it as `requested` so the live needs-input guard + the recorder both see the gate
  // while it is held — the granted side is emitted by the blob branch above once the gate is answered
  // and the permissions blob lands. A blob-less type-21 row at any other status is not an awaiting gate
  // (the blob branch handles the granted side), so return null and let the request/grant dedup ignore it.
  if (row && Number.parseInt(row.step_type, 10) === AGY_APP_RUN_COMMAND_STEP_TYPE) {
    if (Number.parseInt(row.status, 10) !== 9) return null;
    const rc = parseAgyAppRunCommandGate(row.payload_hex);
    return { status: 'requested', tool_type: rc.tool_type, detail: rc.detail, approved: false };
  }
  return null;
}

// Reconcile WAL byte-scan results against the authoritative SQLite `steps` snapshot.
//
// When a permission gate is answered, SQLite rewrites the step row (status flips, blob re-stamped) and
// that rewrite lands in the WAL still carrying the request blob. The byte-scan can't tell a fresh
// request from a grant-time rewrite, so it re-emits a `permission_requested` for a step the `steps`
// table already shows resolved — a phantom second gate at the instant the real one clears (observed:
// a 6th permission needs-input after a clean 5-gate run, which then fails signal grading as a gate
// "without a matching user checkpoint"). The transactional `steps` snapshot is authoritative, so drop
// a WAL `permission_requested` for any `detail` whose LATEST indexed row currently reports granted.
// The join is on `detail` (file path / command) because the WAL blob and the steps row can
// label the same gate with different tool_type strings (e.g. WAL `write_file` vs a step_type=5 row's
// `write_to_file`). The latest row matters when a path/command is gated more than once: an old grant
// must not mask a newer pending step (or vice versa). A WAL-only request the snapshot doesn't know
// about (SQLite unreadable / WAL ahead of checkpoint) has no authoritative row and is kept.
function filterStaleWalPermissionRequests(walEvents, rows, { conversationId } = {}) {
  if (!Array.isArray(walEvents) || walEvents.length === 0) {
    return Array.isArray(walEvents) ? walEvents : [];
  }
  const latestByDetail = new Map();
  let hasAuthoritativePendingRow = false;
  let rowOrder = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    rowOrder += 1;
    const sig = agyAppPermissionRowSignal(row, conversationId ? { conversationId } : undefined);
    if (!sig || !sig.detail) continue;
    if (sig.status === 'requested') hasAuthoritativePendingRow = true;
    const parsedIndex = Number.parseInt(row?.idx, 10);
    const indexed = Number.isFinite(parsedIndex);
    const previous = latestByDetail.get(sig.detail);
    const isLater =
      !previous ||
      (indexed && (!previous.indexed || parsedIndex >= previous.index)) ||
      (!indexed && !previous.indexed && rowOrder >= previous.order);
    if (isLater) {
      latestByDetail.set(sig.detail, {
        status: sig.status,
        indexed,
        index: parsedIndex,
        order: rowOrder,
      });
    }
  }
  if (latestByDetail.size === 0) return walEvents;
  return walEvents.filter((ev) => {
    if (!ev) return true;
    const detail = typeof ev.detail === 'string' ? ev.detail : '';
    const authoritativeStatus = detail ? latestByDetail.get(detail)?.status : '';
    if (ev.kind === 'permission_requested') {
      return authoritativeStatus !== 'granted';
    }
    // Inverse of the stale-request rule: a WAL byte-scan `permission_granted` for a detail the
    // steps snapshot reports as STILL AWAITING (status=9, not granted) is a phantom — the 32-byte
    // `approved` marker scan misreads a request-time blob. Live it flipped the watch
    // needs-input→working for ~55-800ms at the instant every agy-app command gate OPENED (the
    // per-gate double-fire). Permission pending is a conversation-level state, so ANY authoritative
    // awaiting row in this conversation also dominates a WAL-only grant whose detail differs because
    // the row parser truncated the command or omitted its environment prefix. The real grant re-emits
    // row-backed (step-indexed) once every pending row resolves, so a genuine approval is never lost.
    if (ev.kind === 'permission_granted') {
      return !hasAuthoritativePendingRow && authoritativeStatus !== 'requested';
    }
    return true;
  });
}

function decodeAgyWalPermissionDetail(bytes) {
  let detail = '';
  try {
    // A WAL scan is deliberately structure-light, so invalid UTF-8 is strong evidence that the
    // apparent protobuf tag/length pair was found inside unrelated SQLite page bytes.
    detail = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
  } catch {
    return '';
  }
  // Preserve legitimate tabs/newlines in commands, but reject binary control bytes that cannot be
  // part of a usable path/command. This prevents page fragments from becoming step-less gates.
  if (
    !detail ||
    detail.includes('\ufffd') ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(detail)
  ) {
    return '';
  }
  return detail;
}

// A WAL match is a permission resource only when it is its own message: the field-1 wrapper
// (0x0a <varint length>) right before the kind tag spans exactly the kind and the detail (native
// steps.permissions blobs and step payloads: 0x0a 0x56 { 0x0a 0x0a write_file 0x12 0x48 <path> }), or
// those plus an inline allow flag (0x10 0x01). The new AGY toolset (service-delivered since about
// 2026-10-20) names two tools exactly like two resource kinds, write_file and read_file, and every
// conversation stores its offered tools in gen_metadata as ChatToolDefinition {1: name, 2: description,
// 3: schema}: that `0x0a <len> write_file 0x12 <len> <description>` sits inside a much longer message, so
// without this check each tool definition the WAL re-wrote was read as a permission blob whose detail is
// the tool's description (live AGY app 2.24.0 A1a, 2026-10-26: a read_file definition published as a
// request served blocked/permission for 11 s with no native gate). Over 572 native app, CLI and IDE
// conversation DBs this rule keeps all 839 real resource matches and drops exactly the 48 definitions.
function agyWalMatchIsPermissionResource(buf, found, detailEnd) {
  const size = detailEnd - found;
  for (let width = 1; width <= 3; width += 1) {
    const lengthStart = found - width;
    if (lengthStart - 1 < 0 || buf[lengthStart - 1] !== 0x0a) continue;
    const length = readVarint(buf, lengthStart);
    if (!length || length.pos !== found) continue;
    if (length.value === size) return true;
    if (length.value === size + 2 && buf[detailEnd] === 0x10 && buf[detailEnd + 1] === 0x01) return true;
  }
  return false;
}

function parseAgyAppPermissionBlobsFromBytes(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input || ''), 'latin1');
  const events = [];
  const seenAtOffset = new Set();

  for (const toolType of AGY_APP_PERMISSION_TOOL_TYPES) {
    const tag = Buffer.concat([Buffer.from([0x0a, toolType.length]), Buffer.from(toolType, 'utf8')]);
    let idx = 0;
    while (idx < buf.length) {
      const found = buf.indexOf(tag, idx);
      if (found === -1) break;
      idx = found + 1;
      if (seenAtOffset.has(found)) continue;
      seenAtOffset.add(found);

      let pos = found + tag.length;
      if (pos >= buf.length || buf[pos] !== 0x12) continue;
      const len = readVarint(buf, pos + 1);
      if (!len || len.value < 0) continue;
      const detailStart = len.pos;
      const detailEnd = detailStart + len.value;
      if (detailEnd > buf.length) continue;
      if (!agyWalMatchIsPermissionResource(buf, found, detailEnd)) continue;
      const detail = decodeAgyWalPermissionDetail(buf.subarray(detailStart, detailEnd));
      if (!detail) continue;
      const windowEnd = Math.min(buf.length, detailEnd + 32);
      const approved = buf.indexOf(Buffer.from([0x10, 0x01]), detailEnd, windowEnd) !== -1;
      events.push({
        kind: approved ? 'permission_granted' : 'permission_requested',
        tool_type: toolType,
        detail,
        approved,
        blob_offset: found,
      });
    }
  }

  return events;
}

async function listRecentCliLogs(homeDir = os.homedir(), maxFiles = DEFAULT_MAX_FILES) {
  const dir = getAgyCliLogDir(homeDir);
  let entries = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const files = entries
    .filter((ent) => ent.isFile() && /^cli-.*\.log$/i.test(ent.name))
    .map((ent) => path.join(dir, ent.name));
  const withStats = [];
  for (const file of files) {
    try {
      const st = await fsp.stat(file);
      withStats.push({ file, mtimeMs: st.mtimeMs || 0, size: st.size || 0 });
    } catch {
      // ignore racey file
    }
  }
  withStats.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return withStats.slice(0, maxFiles);
}

async function listRecentAgyConversationDbs(conversationsDir, maxFiles = DEFAULT_MAX_APP_DBS) {
  const dir = conversationsDir;
  let entries = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const files = entries
    .filter((ent) => ent.isFile() && /^[0-9a-f-]{36}\.db$/i.test(ent.name))
    .map((ent) => path.join(dir, ent.name));
  const withStats = [];
  for (const file of files) {
    try {
      const st = await fsp.stat(file);
      let mtimeMs = st.mtimeMs || 0;
      const wal = `${file}-wal`;
      try {
        const walSt = await fsp.stat(wal);
        mtimeMs = Math.max(mtimeMs, walSt.mtimeMs || 0);
      } catch {
        // WAL is absent once SQLite checkpoints the database.
      }
      withStats.push({
        file,
        conversationId: path.basename(file, '.db'),
        mtimeMs,
      });
    } catch {
      // ignore racey file
    }
  }
  withStats.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return withStats.slice(0, maxFiles);
}

async function listRecentAgyAppConversationDbs(homeDir = os.homedir(), maxFiles = DEFAULT_MAX_APP_DBS) {
  return listRecentAgyConversationDbs(getAgyAppConversationsDir(homeDir), maxFiles);
}

async function listRecentAgyCliConversationDbs(homeDir = os.homedir(), maxFiles = DEFAULT_MAX_FILES) {
  return listRecentAgyConversationDbs(getAgyCliConversationsDir(homeDir), maxFiles);
}

function parseSqliteJsonRows(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return [];
  const rows = JSON.parse(trimmed);
  return Array.isArray(rows) ? rows : [];
}

// The immutable-retry gate for readAgyDbRowsWithImmutableFallback: -wal/-shm presence, checked AT
// RETRY TIME (after the plain read-only open already failed), never before the first attempt.
async function agyDbHasWalSidecar(dbPath) {
  for (const suffix of ['-wal', '-shm']) {
    try {
      await fsp.stat(`${dbPath}${suffix}`);
      return true;
    } catch {
      // absent — keep checking
    }
  }
  return false;
}

// SQLite URI for a lock-free, shm-free read of a checkpointed DB. In the URI path only %, ? and #
// are special; everything else passes through literally (incl. spaces).
function sqliteImmutableReadOnlyUri(dbPath) {
  const encoded = String(dbPath).replace(/%/g, '%25').replace(/\?/g, '%3F').replace(/#/g, '%23');
  return `file:${encoded}?immutable=1`;
}

// The shared row reader's open target: an AGY CLI conversation DB that is not the conversation's record
// (lib/agy_db_sidecars.js agyCliNativeStore: only a native hub's placeholder rows, 'no-own-record'; or a `<C>.pb`
// beside it and no CLI-written row, 'proto-store') is refused with agyDbProtoStoreError (code EAGYDBPROTOSTORE,
// reason the state) and never read as its 0 steps; every caller's per-DB skip treats that as unreadable. Otherwise
// the sidecar rule (agyDbReadTarget there).
function agyDbReadTarget(dbPath, opts) {
  const store = agyCliNativeStore(dbPath);
  if (store) throw agyDbProtoStoreError(store);
  return agyDbSidecarReadTarget(dbPath, opts);
}

// Read `sql` from one agy conversation DB read-only, returning the parsed JSON rows. Every local
// conversation-DB reader (step-status AND permission gates) funnels its open through here, so the
// checkpoint-blindness fallback and its invariant are defined and enforced at this ONE point.
//
// Checkpoint-blindness fallback (InFlightAgentFix agy-cli/findings4.md Run A): agy 1.1.1
// checkpoints a GATE-BLOCKED conversation DB ~30 s into the block — WAL contents folded into the
// main file, -wal/-shm sidecars unlinked — while the status-9 gate is still pending. A plain
// `sqlite3 -readonly` open of that sidecar-less WAL-mode DB fails (a read-only connection cannot
// create the missing -shm wal-index ⇒ SQLITE_CANTOPEN), which made cold discovery go dark on a
// gate pending >~30 s. When — and ONLY when — the plain read-only open failed AND the DB has no
// -wal/-shm sidecars (re-checked at retry time), retry via `immutable=1`, which reads without
// locks or a wal-index.
//
// Invariant (hard rule): a DB WITH sidecars is NEVER opened immutable. Sidecars present means a
// live SQLite connection may exist, and immutable=1 ignores the WAL entirely — a stale/torn read
// (the update1.MD §4 Step-4 objection, still correct for that case). Sidecars ABSENT means no live
// WAL writer: the checkpointed main file IS the current state, so the immutable read is neither
// stale nor torn. (Exception: a lone rollback journal beside a non-WAL DB, a new DB's schema init, goes
// straight to this immutable read so no lock fails that writer; a read during the write can fail or
// return rows the next scan corrects, as before when the locked attempt failed first.) The residual race (agy re-opens the DB between the sidecar check and the exec)
// is bounded: each call here is one short-lived sqlite3 process, an interleaved write makes that
// one read error (caught by every caller's per-DB skip) or return a vector the next scan corrects.
//
// No sidecar writes (W48, R24-4, lib/agy_db_sidecars.js): the first open is `file:…?mode=ro&
// readonly_shm=1` (it replaced the plain path), which merges the WAL like the plain open did but
// can never create or write a -shm. A DB whose -wal exists without a -shm is not opened at all: it
// rejects with the transient agyDbWalWithoutShmError (code EAGYDBWALWITHOUTSHM), this reader's
// existing "unreadable now, retry" shape. Every caller's per-DB skip/retry handles it, and none
// treats it as an absent row (see the callers' notes). The immutable retry below is unchanged:
// only after the read-only open failed and only with no -wal/-shm at all.
async function readAgyDbRowsWithImmutableFallback(dbPath, sql, opts = {}) {
  // Larger reads (e.g. gen_metadata model blobs, lib/agy_app_model.js) may exceed execFile's 1 MB
  // default stdout buffer, so callers can raise timeout/maxBuffer; the tiny status/gate reads leave
  // them at the defaults.
  const execOpts = {
    timeout: Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 2500,
    ...(Number.isFinite(opts.maxBuffer) ? { maxBuffer: opts.maxBuffer } : {}),
  };
  // Throws the transient error for a -wal without a -shm. A rollback-mode write in progress (a -journal alone, as in a
  // new DB's schema init) is refused only because a locking read there fails the writer: the lock-free immutable read
  // below stays available to the callers that allow it.
  let target = null, rollbackWrite = null;
  try {
    target = agyDbReadTarget(dbPath, { immutable: opts.checkpointedImmutable === true });
  } catch (err) { if (err?.reason !== AGY_DB_ROLLBACK_WRITE) throw err; rollbackWrite = err; }
  try {
    if (rollbackWrite) throw rollbackWrite;
    const { stdout } = await execFileAsync(SQLITE_BIN, ['-readonly', '-json', target, sql], execOpts);
    return parseSqliteJsonRows(stdout);
  } catch (err) {
    if (opts.allowImmutableFallback === false) throw err; // active source requires a true read-only snapshot
    if (await agyDbHasWalSidecar(dbPath)) throw err; // live/sidecar-bearing DB: skip, never immutable
    const { stdout } = await execFileAsync(
      SQLITE_BIN,
      ['-readonly', '-json', sqliteImmutableReadOnlyUri(dbPath), sql],
      execOpts
    );
    return parseSqliteJsonRows(stdout);
  }
}

// Full step-status vector for one conversation DB. Tiny tables (tens of rows) + an index on
// status make this a cheap query; callers gate on file/WAL mtime so unchanged DBs are never read.
//
// The immutable=1 checkpoint-blindness fallback (readAgyDbRowsWithImmutableFallback above) is
// applied for every caller of this reader, not gated behind a discovery-only option, deliberately:
// both callers of readLocalAgyDbStepStatusSignals re-open per scan and tolerate a frozen
// snapshot-per-open — discoverLocalAgyRuns rebuilds from a FRESH state map each scan and applies
// its own mtime staleness tiers unchanged, and the signal-session poller is mtime-gated so a
// checkpointed DB is read once per mtime bump (the fallback turns its silent post-checkpoint skip
// into the correct status-9 baseline event). agy's next real write recreates the sidecars and
// bumps mtimes, putting the plain -readonly path back in charge.
async function readAgyStepStatusRows(dbPath) {
  const sql = 'SELECT idx, step_type, status FROM steps ORDER BY idx ASC;';
  return readAgyDbRowsWithImmutableFallback(dbPath, sql);
}

/**
 * Poll recent agy conversation DBs for step-STATUS transitions (the candidate DB done channel;
 * currently the measurement probe for it). Emits one event per OBSERVED CHANGE of a
 * conversation's per-step status vector — first read of a DB emits its baseline. Reads are
 * mtime-gated: a DB (and its WAL sidecar) that has not changed since the last poll is not
 * queried at all, so steady state costs one stat() per DB per tick.
 *
 * Event shape (kind: 'db_step_status'):
 *   conversationId, steps (row count), statuses ({status: count}), last_step {idx, step_type,
 *   status}, non_terminal_steps ([{idx, step_type, status}] for every row whose status is not
 *   3/terminal — the analysis and any future done-hint key on this), status_vector (compact
 *   'idx:type:status' list, capped).
 *
 * @param {Map<string, any>} state
 * @param {{ conversationsDir?: string, homeDir?: string, maxFiles?: number, sinceMs?: number }} [options]
 */
async function readLocalAgyDbStepStatusSignals(state, options = {}) {
  const seen = state instanceof Map ? state : new Map();
  const conversationsDir =
    typeof options.conversationsDir === 'string' && options.conversationsDir.trim()
      ? options.conversationsDir.trim()
      : getAgyCliConversationsDir(options.homeDir);
  const files = await listRecentAgyConversationDbs(conversationsDir, options.maxFiles || DEFAULT_MAX_APP_DBS);
  const sinceMs = Number.isFinite(options.sinceMs) ? options.sinceMs : 0;
  const events = [];
  for (const item of files) {
    // Only conversations touched during the caller's window (children included — they have
    // their own DBs and appear here the moment agy creates them).
    if (sinceMs && item.mtimeMs < sinceMs - 1000) continue;
    const mtimeKey = `${item.file}::status_mtime`;
    if (seen.get(mtimeKey) === item.mtimeMs) continue;
    seen.set(mtimeKey, item.mtimeMs);
    let rows = [];
    try {
      if (!(await isReadableSqliteDb(item.file))) continue;
      rows = await readAgyStepStatusRows(item.file);
    } catch (err) {
      // W48: a -wal without a -shm was not opened. Forget this mtime so the next tick checks again
      // (two lstats, no sqlite3) rather than waiting for the DB's next write; no event, no vector change.
      if (isAgyDbWalWithoutShmError(err)) seen.delete(mtimeKey);
      continue;
    }
    if (!rows.length) continue;
    const vector = rows.map((r) => `${r.idx}:${r.step_type}:${r.status}`).join(',');
    const vectorKey = `${item.file}::status_vector`;
    if (seen.get(vectorKey) === vector) continue;
    seen.set(vectorKey, vector);
    const statuses = {};
    for (const r of rows) statuses[r.status] = (statuses[r.status] || 0) + 1;
    const nonTerminal = rows.filter((r) => Number(r.status) !== 3);
    const last = rows[rows.length - 1];
    events.push({
      kind: 'db_step_status',
      conversationId: item.conversationId,
      steps: rows.length,
      statuses,
      last_step: { idx: last.idx, step_type: last.step_type, status: last.status },
      non_terminal_steps: nonTerminal.slice(0, 12).map((r) => ({ idx: r.idx, step_type: r.step_type, status: r.status })),
      non_terminal_count: nonTerminal.length,
      status_vector: vector.length > 2000 ? `${vector.slice(0, 2000)}…` : vector,
      source_file: item.file,
    });
  }
  return { events };
}

async function isReadableSqliteDb(dbPath) {
  try {
    const st = await fsp.stat(dbPath);
    if (!st.size || st.size < 16) return false;
    const fh = await fsp.open(dbPath, 'r');
    try {
      const buf = Buffer.alloc(16);
      await fh.read(buf, 0, 16, 0);
      return buf.toString('utf8', 0, 16) === 'SQLite format 3\u0000';
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}

// readAgyAppPermissionRows' query (W64: the gate rows UNION the browser_subagent pre-check rows).
// The pre-check scans a row's payload for the WAITING marker only while the row can still hold a
// gate: not ended, and after the latest USER_INPUT (R36-3: a row of an earlier turn is skipped).
// The browser_subagent pre-check rows alone (no ORDER BY): the UNION arm of the local query below, and the
// same arm the SSH readers run on the remote host (readRemoteAgyCliDbPermissionSignals, the joining-permission
// read and the agy-plugin parent read), so a local and a remote pre-check are the same SQL.
const AGY_BROWSER_PRECHECK_ROWS_SELECT =
  'SELECT idx, step_type, status, NULL, NULL, 1, length(step_payload), ' +
  'CASE WHEN status IN (3, 5, 6, 7, 12) THEN 0 ' +
  `WHEN idx <= coalesce((SELECT max(idx) FROM steps WHERE step_type = ${AGY_USER_INPUT_STEP_TYPE}), -1) THEN 0 ` +
  `WHEN length(step_payload) > ${AGY_BROWSER_GATE_MAX_PAYLOAD_BYTES} THEN -1 ` +
  "ELSE instr(step_payload, X'2009') END, " +
  `(SELECT max(idx) FROM steps WHERE step_type = ${AGY_USER_INPUT_STEP_TYPE}) ` +
  `FROM steps WHERE step_type = ${AGY_BROWSER_SUBAGENT_STEP_TYPE}`;
const AGY_PERMISSION_AND_BROWSER_ROWS_SQL =
  'SELECT idx, step_type, status, hex(permissions) AS permissions_hex, hex(step_payload) AS payload_hex, ' +
  '0 AS agy_browser_precheck, NULL AS payload_len, NULL AS waiting_marker, NULL AS last_user_input_idx ' +
  `FROM steps WHERE (permissions IS NOT NULL AND length(permissions) > 0) OR step_type IN (5, 8, 21, ${AGY_APP_FILE_GATE_VARIANT_STEP_TYPE}) ` +
  'UNION ALL ' + AGY_BROWSER_PRECHECK_ROWS_SELECT + ' ORDER BY idx ASC;';

async function readAgyAppPermissionRows(dbPath) {
  // Select shell/command gates AND every app file-gate encoding (step_type=5/8/132). Two ways a
  // gate appears: a granted command gate carries a `permissions` blob; an AWAITING gate (command =
  // step_type=21, file-edit=5, file-read=8) has NO blob yet and lives in status=9 + step_payload — so
  // the command step_type (21) must be selected too, not just the blob, or an awaiting command gate is
  // invisible until it is already granted. agyAppPermissionRowSignal() filters non-gate rows (incl.
  // step_type=8 rows whose payload is not a recognizable file read, and blob-less type-21/132 rows
  // that are not at status=9).
  //
  // W64: the same query also returns one PRE-CHECK row per `browser_subagent` (type 85) row, marked
  // agy_browser_precheck = 1 and never carrying its payload (splitAgyBrowserPrecheckRows separates
  // them; agyAppPermissionRowSignal returns null for them). The pre-check costs no extra sqlite3
  // process: its length, its status and, only while the row has not ended and is in the current
  // turn, whether its payload holds the bytes `20 09` (Step.status = 9, which every WAITING
  // sub-step must encode; a match can be a false positive, a miss cannot be a WAITING sub-step),
  // and the latest USER_INPUT index. The payload itself is fetched separately, bounded and paced
  // (readAgyBrowserSubagentPayload, readAgyBrowserGateEvents).
  // Route through the shared read helper so a checkpointed sidecar-less conversation DB (agy
  // checkpoints a gate-blocked conversation ~30 s in — exactly the long-pending gates this reader
  // exists to surface) is read via the immutable=1 fallback instead of going dark; a sidecar-
  // bearing DB whose plain open fails still rethrows and is skipped (invariant lives in the helper).
  return readAgyDbRowsWithImmutableFallback(dbPath, AGY_PERMISSION_AND_BROWSER_ROWS_SQL);
}

// App 2.35.2 can start the approved command without populating its permission
// blob. Only a committed view of the same typed call can release that pause
// before the tool ends. The actor must have its own standalone App trajectory.
async function readAgyAppCommandPermissionStep(item, stepIndex, status, expectedIdentity) {
  const dbPath = item.file;
  const before = appPermissionDbStamp(dbPath);
  if (!before || expectedIdentity !== before.identity) return null;
  const sql = `SELECT hex(step_payload) AS payload_hex, hex(permissions) AS permissions_hex,
    (SELECT max(idx) FROM steps WHERE step_type = ${AGY_USER_INPUT_STEP_TYPE}) AS user_idx
    FROM steps WHERE idx = ${stepIndex} AND step_type = ${AGY_APP_FILE_GATE_VARIANT_STEP_TYPE}
      AND status = ${status} AND coalesce(length(permissions), 0) <= 16384
      AND length(step_payload) BETWEEN 1 AND 131072 LIMIT 2;`;
  try {
    const rows = await readAppPermissionDbRows(readAgyDbRowsWithImmutableFallback, dbPath, sql, 340 * 1024);
    if (rows?.length !== 1) return null;
    const row = rows[0];
    const call = agyPayloadToolCall(row.payload_hex, { includeCallId: true });
    const command = agyToolCallOwnArgs(call)?.CommandLine;
    if (call?.name !== 'run_command' || typeof command !== 'string' || !command.trim()
      || (row.user_idx != null && (!Number.isSafeInteger(row.user_idx) || row.user_idx >= stepIndex))) return null;
    if (!(await readAppPermissionTrajectorySource(readAgyDbRowsWithImmutableFallback, dbPath,
      item.conversationId, AGY_APP_PARENT_TRAJECTORY_SOURCES))) return null;
    if (appPermissionDbStamp(dbPath)?.signature !== before.signature) return null;
    return {
      call: call.callId,
      argumentsHash: createHash('sha256').update(call.argsText).digest('hex'),
      commandHash: createHash('sha256').update(command).digest('hex'),
      userIndex: row.user_idx,
      permissionsHex: row.permissions_hex,
    };
  } catch {
    return null;
  }
}

/** Identity of a conversation DB and its WAL at one instant ('' parts for an absent file). */
async function agyDbStoreFingerprint(file) {
  const parts = [];
  for (const suffix of ['', '-wal']) {
    try {
      const st = await fsp.stat(`${file}${suffix}`);
      parts.push(`${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`);
    } catch {
      parts.push('');
    }
  }
  return parts.join('|');
}

/** The gate rows the permission decoders read, and the browser_subagent pre-check rows (W64). */
function splitAgyBrowserPrecheckRows(rows) {
  const gateRows = [];
  const browserRows = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (Number(row?.agy_browser_precheck) === 1) browserRows.push(row);
    else gateRows.push(row);
  }
  return { gateRows, browserRows };
}

/**
 * One `browser_subagent` row's payload, bounded: only a row whose pre-check length is at most
 * AGY_BROWSER_GATE_MAX_PAYLOAD_BYTES is read, through the shared read-only open point (W48), with
 * an output buffer sized to that length. null when it is too large or empty; a read failure
 * rethrows (the caller keeps that row's state unknown, never a negative fact).
 */
async function readAgyBrowserSubagentPayload(dbPath, idx, payloadLen) {
  const len = Number(payloadLen);
  if (!Number.isInteger(idx) || idx < 0 || !Number.isFinite(len) || len <= 0
    || len > AGY_BROWSER_GATE_MAX_PAYLOAD_BYTES) return null;
  const rows = await readAgyDbRowsWithImmutableFallback(dbPath,
    `SELECT hex(step_payload) AS payload_hex FROM steps WHERE idx = ${idx} AND step_type = ${AGY_BROWSER_SUBAGENT_STEP_TYPE};`,
    { maxBuffer: 2 * len + 64 * 1024, timeoutMs: 5000 });
  const hex = rows && rows[0] && typeof rows[0].payload_hex === 'string' ? rows[0].payload_hex : '';
  return hex && /^[0-9a-f]+$/i.test(hex) && hex.length % 2 === 0 ? Buffer.from(hex, 'hex') : null;
}

/**
 * W64: the browser sub-agent gates of one conversation DB, as permission events on the shared AGY
 * permission channel (lib/agy_browser_subagent_gate.js has the native shape and evidence).
 *
 *   - Site gate: a sub-step at status 9 inside this conversation's own `browser_subagent` row
 *     ("Agent needs permission to act on <host>"). permission_requested when it appears;
 *     permission_granted when it leaves 9, with `permission_resolution` approved / denied /
 *     cancelled / superseded / ended and `approved` true only for approved.
 *   - Setup gate: the `browser_subagent` row itself at status 9 ("Antigravity would like to use the
 *     browser"); requested while 9, resolved by the row's next status.
 *
 * Ownership: the row is a step of this conversation's own DB, it is in the current turn (no
 * USER_INPUT after it), and a site gate's sub-step names this conversation and this sub-trajectory
 * (agyBrowserSubagentWaitingGates). Each gate is its own episode (`permission_identity` names the
 * row, the sub-trajectory, the sub-step and its WAITING time).
 *
 * Unknown is never an answer. The caller runs this only on a pass that read the DB (R36-1). A row
 * whose payload cannot be read now keeps its open gates as they were, except that a newer
 * USER_INPUT supersedes them without the payload (R36-2).
 * Resolutions are listed before new requests, so a deny followed by a retry in one pass ends on the
 * retry's pending state.
 *
 * Reads (R36-3). The pre-check row (status, payload length and first `20 09` offset) is this
 * poll's view of each row; the payload is read only when it can matter:
 *   - never while the store (DB and WAL, `options.fingerprint`) is unchanged since the row's last
 *     decode: that decode is reused;
 *   - a row with an open site gate as soon as its pre-check differs from its last read (an answer
 *     rewrites the row, so it closes the gate on the next poll), otherwise every
 *     AGY_BROWSER_GATE_BUSY_REREAD_MS while other writes change the store; outside the pacing and
 *     the budget below, but counted against the budget;
 *   - a row seen for the first time, or whose marker has just appeared, at once;
 *   - any other row once it is quiet (the same status, length and marker as on the previous poll),
 *     or when its last read is AGY_BROWSER_GATE_BUSY_REREAD_MS old, and never sooner than its
 *     length ÷ AGY_BROWSER_GATE_READ_BYTES_PER_SECOND after its last read. A WAITING sub-step
 *     blocks the browser sub-agent, so a prompt's row turns quiet and is read at most one poll late,
 *     while a working sub-agent rewrites its row between polls and costs only the pre-check (live
 *     probe 2026-10-11: the row changed every 0.25-0.76 s while working, never during either wait);
 *   - the reads one call makes for rows without an open gate stop at `options.readBudget.remaining`
 *     bytes; a row that does not fit waits for a later poll.
 * `options.nowMs` is the pacing clock (tests and replays); production uses Date.now().
 *
 * `options.report`, when an object, receives `unknown`: the idx of every row this call could not judge — a payload
 * read that failed, a payload that did not decode on a row that has not ended, or a row that may hold a gate whose
 * read was deferred for the budget or the pacing. A caller that needs a definite "no gate" (the joining read) must
 * treat a non-empty list as unknown.
 */
async function readAgyBrowserGateEvents(item, browserRows, seen, options = {}) {
  const readPayload = typeof options.readPayload === 'function' ? options.readPayload : readAgyBrowserSubagentPayload;
  const fingerprint = typeof options.fingerprint === 'string' ? options.fingerprint : '';
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const budget = options.readBudget && Number.isFinite(options.readBudget.remaining) ? options.readBudget : null;
  const openKey = `${item.file}::browser_gates`;
  const trackedKey = `${item.file}::browser_rows`;
  const rowStateKey = (idx) => `${item.file}::browser_row::${idx}`;
  const saved = seen.get(openKey);
  const open = new Map(Array.isArray(saved) ? saved : []);
  const rowsByIdx = new Map();
  let lastUserIdx = -1;
  for (const row of Array.isArray(browserRows) ? browserRows : []) {
    const idx = Number(row?.idx);
    if (!Number.isInteger(idx) || idx < 0) continue;
    rowsByIdx.set(idx, row);
    const userIdx = Number(row.last_user_input_idx);
    if (row.last_user_input_idx != null && Number.isInteger(userIdx)) lastUserIdx = Math.max(lastUserIdx, userIdx);
  }
  const current = new Map();
  const decodedByIdx = new Map();
  const unknownIdx = new Set();
  const deferredIdx = new Set();
  const tracked = [];
  for (const [idx, row] of rowsByIdx) {
    const status = Number(row.status);
    const inTurn = idx > lastUserIdx;
    const ended = AGY_TERMINAL_STEP_STATUSES.has(status);
    if (status === AGY_STEP_STATUS_WAITING && inTurn) {
      current.set(`${idx}:setup`, { kind: 'setup', idx, subtrajectory_id: '', sub_index: null, sub_step_type: null,
        url_host: '', interaction: 'open_browser_setup', waiting_since_ms: null });
    }
    const siteOpen = [...open.values()].some((ep) => ep.idx === idx && ep.kind === 'site');
    // A row that can neither raise a site gate (ended, or an earlier turn) nor close one is not tracked.
    if (!siteOpen && (!inTurn || ended)) continue;
    const lenValue = Number(row.payload_len);
    const len = Number.isFinite(lenValue) && lenValue > 0 ? lenValue : 0;
    const marker = Number(row.waiting_marker) || 0;
    const key = `${status}:${len}:${marker}`;
    const prev = seen.get(rowStateKey(idx)) || null;
    // `key` is this poll's view of the row, `readKey` the view its last read decoded.
    const state = {
      key,
      marker,
      readAt: prev ? prev.readAt : null,
      readKey: prev ? prev.readKey : '',
      fingerprint: prev ? prev.fingerprint : '',
      len: prev ? prev.len : null,
      decoded: prev ? prev.decoded : null,
    };
    seen.set(rowStateKey(idx), state);
    tracked.push(idx);
    const mayWait = inTurn && !ended && marker > 0;
    if (!mayWait && !siteOpen) continue;
    let decoded = null;
    if (state.readAt != null && fingerprint && state.fingerprint === fingerprint && state.len === len) {
      decoded = state.decoded;
    } else {
      const sinceRead = state.readAt == null ? Infinity : nowMs - state.readAt;
      let due;
      if (siteOpen) {
        // An answer rewrites the row: read it as soon as it differs from its last read, outside the
        // pacing and the budget. Writes elsewhere in the store re-read it only every BUSY_REREAD_MS.
        due = state.readKey !== key || sinceRead >= AGY_BROWSER_GATE_BUSY_REREAD_MS;
      } else {
        const quiet = !!prev && prev.key === key;
        const appeared = !!prev && prev.marker <= 0;
        const minGapMs = (len / AGY_BROWSER_GATE_READ_BYTES_PER_SECOND) * 1000;
        due = (sinceRead === Infinity || appeared
          || ((quiet || sinceRead >= AGY_BROWSER_GATE_BUSY_REREAD_MS) && sinceRead >= minGapMs))
          && !(budget && len > budget.remaining);
      }
      if (!due) {
        // Not read now. With no open gate there is nothing to keep or close on this row; an open
        // gate's row is as its last read found it. Either way this call has not judged it.
        deferredIdx.add(idx);
        if (!siteOpen) continue;
        decoded = state.decoded;
      } else {
        if (budget) budget.remaining -= len;
        state.readAt = nowMs;
        // A deferred reader can answer with a read of an earlier view of this row (taken after the request): the gates
        // are judged from it, and the row keeps that view's key, so a newer view is read again (review delta M-C).
        let readKey = key;
        try {
          const payload = await readPayload(item.file, idx, row.payload_len, { key, open: siteOpen,
            onReadKey: (k) => { if (typeof k === 'string') readKey = k; } });
          decoded = payload ? decodeAgyBrowserSubagentStep(payload) : null;
        } catch {
          // Unknown now: the gates on this row stay as they were, and the next poll may read again.
          Object.assign(state, { readKey: '', fingerprint: '', len: null, decoded: null });
          unknownIdx.add(idx);
          continue;
        }
        Object.assign(state, readKey === key ? { readKey: key, fingerprint, len, decoded }
          : { readKey, fingerprint: '', len: null, decoded });
      }
    }
    if (decoded) decodedByIdx.set(idx, decoded);
    else if (!ended) unknownIdx.add(idx);
    if (!decoded || !mayWait) continue;
    for (const gate of agyBrowserSubagentWaitingGates(decoded, item.conversationId)) {
      current.set(`${idx}:site:${gate.subtrajectory_id}:${gate.sub_index}`, { ...gate, idx });
    }
  }
  const before = seen.get(trackedKey);
  if (Array.isArray(before)) {
    for (const idx of before) if (!tracked.includes(idx)) seen.delete(rowStateKey(idx));
  }
  if (tracked.length) seen.set(trackedKey, tracked);
  else seen.delete(trackedKey);
  const resolved = [];
  const requested = [];
  const gateFields = (ep) => ({
    kind: ep.kind,
    sub_step_index: ep.sub_index,
    sub_step_type: ep.sub_step_type,
    subtrajectory_id: ep.subtrajectory_id,
    interaction: ep.interaction,
    waiting_since_ms: ep.waiting_since_ms,
  });
  for (const [key, ep] of open) {
    if (current.has(key)) continue;
    const row = rowsByIdx.get(ep.idx);
    const superseded = !!row && ep.idx <= lastUserIdx;
    // A newer USER_INPUT ends the gate's turn whether or not its payload is readable now (R36-2).
    if (unknownIdx.has(ep.idx) && !superseded) continue;
    const parent = { present: !!row, status: row ? Number(row.status) : null, superseded };
    const out = agyBrowserGateOutcome(ep, decodedByIdx.get(ep.idx) || null, parent);
    if (!out.resolution) continue;
    open.delete(key);
    resolved.push({
      kind: 'permission_granted',
      conversationId: item.conversationId,
      step_index: ep.idx,
      permission_identity: ep.identity,
      tool_type: ep.tool_type,
      detail: ep.detail,
      approved: out.approved,
      permission_resolution: out.resolution,
      ...(out.sub_step_status != null ? { step_status: out.sub_step_status } : {}),
      browser_gate: gateFields(ep),
      source_file: item.file,
    });
  }
  for (const [key, gate] of current) {
    if (open.has(key)) continue;
    const toolType = gate.kind === 'setup' ? 'browser_setup' : 'browser_action';
    const identity = [gate.idx, 'browser', gate.kind, gate.subtrajectory_id || '-', gate.sub_index ?? '-',
      gate.waiting_since_ms ?? 'unknown'].join(':');
    const episode = { ...gate, identity, tool_type: toolType, detail: gate.url_host || '' };
    open.set(key, episode);
    requested.push({
      kind: 'permission_requested',
      conversationId: item.conversationId,
      step_index: gate.idx,
      permission_identity: identity,
      tool_type: toolType,
      detail: episode.detail,
      approved: false,
      browser_gate: gateFields(episode),
      source_file: item.file,
    });
  }
  if (open.size) seen.set(openKey, [...open]);
  else seen.delete(openKey);
  if (options.report && typeof options.report === 'object') {
    options.report.unknown = [...new Set([...unknownIdx, ...deferredIdx])].sort((a, b) => a - b);
  }
  return [...resolved, ...requested];
}

async function readFileRange(file, startOffset, endOffset) {
  const len = Math.max(0, endOffset - startOffset);
  if (!len) return Buffer.alloc(0);
  const fh = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, startOffset);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

async function readLatestCliConversationId(file, endOffset) {
  const maxBytes = 512 * 1024;
  const end = Number.isFinite(endOffset) && endOffset > 0 ? endOffset : 0;
  const start = Math.max(0, end - maxBytes);
  try {
    const buf = await readFileRange(file, start, end);
    return latestCliConversationId(buf.toString('utf8'));
  } catch {
    return '';
  }
}

/**
 * Incrementally scan local agy CLI logs for cancel lines.
 *
 * @param {Map<string, number>} offsets
 * @param {{ homeDir?: string, maxFiles?: number }} [options]
 */
async function readLocalAgyCliCancelSignals(offsets, options = {}) {
  const state = offsets instanceof Map ? offsets : new Map();
  const files = await listRecentCliLogs(options.homeDir, options.maxFiles);
  const events = [];
  for (const item of files) {
    const known = state.get(item.file);
    const startOffset = Number.isFinite(known) ? known : item.size;
    if (item.size <= startOffset) {
      state.set(item.file, item.size);
      continue;
    }
    let chunk = '';
    try {
      const fh = await fsp.open(item.file, 'r');
      try {
        const len = item.size - startOffset;
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, startOffset);
        chunk = buf.slice(0, bytesRead).toString('utf8');
      } finally {
        await fh.close();
      }
    } catch {
      continue;
    }
    state.set(item.file, item.size);
    // Per line: the pattern is anchored at a physical line's start (a whole-chunk test sees only the chunk's first line).
    const fallbackConversationId = chunk.split('\n').some((line) => CONTEXT_CANCELED_RE.test(line))
      ? await readLatestCliConversationId(item.file, item.size)
      : '';
    for (const signal of parseCliCancelSignals(chunk, { conversationId: fallbackConversationId })) {
      events.push({ ...signal, source_file: item.file });
    }
  }
  return { events };
}

/**
 * Incrementally scan local agy CLI logs for permission request/response lines.
 *
 * @param {Map<string, number>} offsets
 * @param {{ homeDir?: string, maxFiles?: number }} [options]
 */
async function readLocalAgyCliPermissionSignals(offsets, options = {}) {
  const state = offsets instanceof Map ? offsets : new Map();
  const files = await listRecentCliLogs(options.homeDir, options.maxFiles);
  const events = [];
  for (const item of files) {
    const known = state.get(item.file);
    const startOffset = Number.isFinite(known) ? known : item.size;
    if (item.size <= startOffset) {
      state.set(item.file, item.size);
      continue;
    }
    let chunk = '', completeOffset = startOffset;
    try {
      const fh = await fsp.open(item.file, 'r');
      try {
        const len = item.size - startOffset;
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, startOffset);
        const lastNewline = buf.subarray(0, bytesRead).lastIndexOf(10);
        if (lastNewline < 0) continue;
        completeOffset += lastNewline + 1;
        chunk = buf.subarray(0, lastNewline + 1).toString('utf8');
      } finally {
        await fh.close();
      }
    } catch {
      continue;
    }
    state.set(item.file, completeOffset);
    let signals = parseCliPermissionSignals(chunk);
    if (signals.some(signal => signal.kind === 'permission_requested' && !signal.conversationId
      || signal.kind === 'permission_granted' && !signal.subagent)) {
      // A request names no conversation. Resolve it against the foreground at
      // that line, using only earlier bytes. Creation is a legacy fallback
      // until the file first records a foreground stream boundary.
      const focus = { created: '', stream: null, children: new Set() };
      const offset = Math.max(0, startOffset - 512 * 1024);
      try {
        const prefix = (await readFileRange(item.file, offset, startOffset)).toString('utf8');
        const first = offset ? prefix.indexOf('\n') : -1;
        const last = prefix.lastIndexOf('\n');
        if (last >= 0 && (!offset || first < last))
          parseCliPermissionSignals(prefix.slice(first + 1, last + 1), focus);
      } catch { /* unreadable context does not assign an owner */ }
      signals = parseCliPermissionSignals(chunk, focus);
    }
    for (const signal of signals) events.push({ ...signal, conversationId: signal.conversationId || '', source_file: item.file });
  }
  return { events };
}

const APP_SUMMARY_CANCEL_WINDOW_MS = 8000;

async function readAgyAppCancelSummaries(dir, files, sinceMs, nowMs) {
  const summaries = new Map();
  if (!sinceMs || !files.length) return summaries;
  const ids = files.map(file => `'${file.conversationId}'`).join(',');
  try {
    const rows = await readAgyDbRowsWithImmutableFallback(path.join(dir, '..', 'conversation_summaries.db'),
      'SELECT conversation_id, status, last_modified_time, last_user_input_time, step_count '
      + "FROM conversation_summaries WHERE status IN ('CASCADE_RUN_STATUS_RUNNING','CASCADE_RUN_STATUS_CANCELING') "
      + `AND not_fully_idle = 1 AND killed = 0 AND conversation_id IN (${ids});`);
    for (const row of rows) {
      const modifiedMs = rowModifiedMs(row.last_modified_time);
      const userMs = rowModifiedMs(row.last_user_input_time);
      const stepIndex = Number(row.step_count) - 1;
      if (Number.isSafeInteger(stepIndex) && stepIndex >= 0 && userMs != null && modifiedMs != null
        && userMs <= modifiedMs && modifiedMs <= nowMs) summaries.set(row.conversation_id, {
        observedMs: nowMs, modifiedMs, userMs, stepIndex, running: row.status === 'CASCADE_RUN_STATUS_RUNNING',
      });
    }
  } catch { /* older or temporarily unreadable summaries index */ }
  return summaries;
}

// App 2.34.0 can end a foreground tool with no Stop hook, error text or generation cancel.
// The exact app summary goes CANCELING before its current foreground step moves RUNNING → CANCELED.
// Neither the transient summary nor an unattributed status-6 step alone is enough.
async function isAgyAppSummaryForegroundCancel(item, row, latestUserIdx, summary, maxIdx) {
  const idx = Number(row.idx);
  if (!summary || latestUserIdx < 0 || latestUserIdx >= idx || idx !== summary.stepIndex || idx !== maxIdx
    || Number(row.step_type) !== AGY_STEP_GENERIC) return false;
  let user, tool;
  try {
    // The two rows must still be the latest user and latest step in the same read-only snapshot.
    // Keep this supplemental read separate so older layouts cannot interrupt the regular channel.
    const rows = await readAgyDbRowsWithImmutableFallback(item.file,
      'SELECT idx, hex(metadata) AS md FROM steps WHERE length(metadata) <= 32768 AND '
      + `((idx = ${idx} AND status = 6 AND step_type = ${AGY_STEP_GENERIC} AND coalesce(length(task_details),0) = 0 `
      + 'AND idx = (SELECT max(idx) FROM steps)) OR '
      + `(idx = ${latestUserIdx} AND step_type = 14 AND idx = (SELECT max(idx) FROM steps WHERE step_type = 14))) ORDER BY idx;`,
      { allowImmutableFallback: false, maxBuffer: 132 * 1024 });
    if (rows.length !== 2) return false;
    [user, tool] = rows.map(record => decodeAgyStepMetadata(Buffer.from(record.md || '', 'hex')));
  } catch { return false; }
  if (user?.created_ms !== summary.userMs || tool?.tool_name !== 'run_command'
    || tool.owner_step !== idx || tool.owner_conversation !== item.conversationId) return false;
  const [running, stopped] = tool.transitions.slice(-2);
  return running?.status === 2 && stopped?.status === 6 && tool.started_ms != null
    && tool.started_ms <= summary.modifiedMs && running.at_ms <= summary.observedMs
    && stopped.at_ms === tool.ended_ms && stopped.at_ms >= summary.observedMs
    && stopped.at_ms - summary.observedMs <= APP_SUMMARY_CANCEL_WINDOW_MS;
}

async function readLocalAgyAppCancelSignals(state, options = {}) {
  const seen = state instanceof Map ? state : new Map();
  // `conversationsDir` (optional) points the same app-schema reader at another Antigravity store —
  // the operator-captured agy-ide frontend's ~/.gemini/antigravity-ide (lib/signal_session/agy_frontends.js).
  // Absent, the app store is read exactly as before.
  const appDir = getAgyAppConversationsDir(options.homeDir);
  const dir = typeof options.conversationsDir === 'string' && options.conversationsDir.trim()
    ? options.conversationsDir.trim() : appDir;
  const files = await listRecentAgyConversationDbs(dir, options.maxFiles || DEFAULT_MAX_APP_DBS);
  const sinceMs = Number.isFinite(options.sinceMs) ? options.sinceMs : 0;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const summaries = dir === appDir ? await readAgyAppCancelSummaries(dir, files, sinceMs, nowMs) : new Map();
  const events = [];
  for (const item of files) {
    let dbStat;
    let walStat = null;
    try {
      dbStat = await fsp.stat(item.file);
      try { walStat = await fsp.stat(`${item.file}-wal`); } catch { /* checkpointed */ }
    } catch { continue; }
    const fingerprint = [dbStat.ino, dbStat.size, dbStat.mtimeMs, dbStat.ctimeMs,
      walStat?.ino, walStat?.size, walStat?.mtimeMs, walStat?.ctimeMs].join(':');
    const saved = seen.get(item.file);
    const previous = saved?.dbIno === dbStat.ino ? saved : null;
    const summary = summaries.get(item.conversationId);
    const runningUserMs = summary?.running ? summary.userMs : previous?.runningUserMs;
    const newPulse = summary && !summary.running && summary.stepIndex > 0
      && (summary.modifiedMs >= sinceMs || runningUserMs === summary.userMs) ? summary : null;
    const priorSummary = previous?.cancelSummary;
    const samePulse = newPulse && priorSummary && newPulse.modifiedMs === priorSummary.modifiedMs
      && newPulse.userMs === priorSummary.userMs && newPulse.stepIndex === priorSummary.stepIndex;
    const knownSummary = newPulse && !samePulse ? newPulse : priorSummary;
    const cancelSummary = knownSummary && nowMs - knownSummary.observedMs <= APP_SUMMARY_CANCEL_WINDOW_MS ? knownSummary : null;
    // An unchanged snapshot is skipped unless a non-execution cancel is still waiting out its
    // confirmation window (that decision depends on time, not only on the bytes).
    if (previous?.fingerprint === fingerprint && !previous.pendingNonExec?.size && !cancelSummary) {
      if (summary?.running && runningUserMs !== previous.runningUserMs) previous.runningUserMs = runningUserMs;
      continue;
    }
    let rows;
    try {
      // A WAL frame/page rewrite can repeat old "context canceled" bytes during a later turn.
      // Only the current logical steps establish a cancellation, never the physical copy offset.
      // Native app N07 has USER_INPUT=14 and CANCELED=6; do not promote active/unknown statuses.
      // Also the GENERIC steps whose payload names a kill (`"kill"`): the agent's own manage_task kill
      // of a background job, which can leave a bare `context canceled` on the killed run_command (R10-3).
      rows = await readAgyDbRowsWithImmutableFallback(item.file,
        'SELECT idx, step_type, status, CASE WHEN status = 6 THEN hex(step_payload) ELSE \'\' END AS payload_hex, ' +
        'CASE WHEN status = 6 THEN hex(error_details) ELSE \'\' END AS error_hex, ' +
        `CASE WHEN ${AGY_KILL_STEP_SQL} THEN hex(step_payload) ELSE '' END AS kill_hex, ` +
        '(SELECT MAX(idx) FROM steps) AS max_idx ' +
        `FROM steps WHERE step_type = 14 OR status = 6 OR ${AGY_KILL_STEP_SQL} ORDER BY idx ASC;`,
        { maxBuffer: 4 * 1024 * 1024, allowImmutableFallback: false });
    } catch {
      // Do not advance the fingerprint on a transient read failure: retry the current snapshot.
      if (cancelSummary || summary?.running) seen.set(item.file, {
        ...previous, dbIno: dbStat.ino, fingerprint: null, cancelSummary, runningUserMs,
      });
      continue;
    }
    const latestUserIdx = rows.reduce((latest, row) =>
      Number(row.step_type) === 14 && Number.isInteger(Number(row.idx))
        ? Math.max(latest, Number(row.idx)) : latest, -1);
    const killedBy = agyManageTaskKills(rows, item.conversationId);
    const maxIdx = rows.reduce((max, row) => Math.max(max, Number.isInteger(Number(row.max_idx)) ? Number(row.max_idx) : -1), -1);
    // Only the newest native step can corroborate this summary. Other status-6 rows retain the old rules.
    const candidate = cancelSummary && rows.find(row => Number(row.idx) === maxIdx && Number(row.status) === 6);
    const source = candidate && !previous?.cancelSteps?.has(maxIdx)
      && !agyCancelCause(Buffer.from(candidate.error_hex || '', 'hex'), Buffer.from(candidate.payload_hex || '', 'hex'))
      && await isAgyAppSummaryForegroundCancel(item, candidate, latestUserIdx, cancelSummary, maxIdx)
      ? readAgyTrajectorySource(item.file, item.conversationId) : null;
    const appSummaryConfirmed = source === AGY_TRAJECTORY_SOURCE.CASCADE_CLIENT || source === AGY_TRAJECTORY_SOURCE.AGENT_API;
    const causeOf = new Map();
    const cancelled = rows.filter((row) => {
      const idx = Number(row.idx);
      if (!Number.isInteger(idx) || idx < 0 || Number(row.status) !== 6) return false;
      // Keep a decided occurrence while the same step still has status 6. The app summary
      // is transient, and losing its classification would emit the same cancel again.
      if (previous?.cancelSteps?.has(idx)) return true;
      // A status-6 step is the user's cancel only when its cause is: a model/tool kill
      // (`context canceled by manage_task`) ends that background job (lib/agy_background_tasks.js
      // census: terminal 'cancelled'), not the turn.
      // Raw bytes (not UTF-8-decoded text): the cause is read from the length-framed native error.
      const cause = appSummaryConfirmed && row === candidate ? 'user' : agyCancelCause(Buffer.from(String(row.error_hex || ''), 'hex'),
        Buffer.from(String(row.payload_hex || ''), 'hex'));
      causeOf.set(idx, cause);
      return cause === 'user' || cause === 'bare';
    });
    const pendingNonExec = new Map();
    // Rows decided this read. A non-execution cancel still inside its confirmation window stays
    // undecided (out of this set) so the next read re-evaluates it.
    const cancelSteps = new Set();
    const baselineOnly = previous?.gen == null && !(sinceMs && item.mtimeMs >= sinceMs - 1000);
    // Per-DB-inode generation cancel state (agyGenCancelState below): the gen_metadata cursor, the
    // step index each generation request was made at, and the exact rows already decided.
    const gen = previous?.gen || agyGenCancelState(baselineOnly);
    const emittedSteps = new Set(previous?.emittedSteps || []);
    for (const row of cancelled) {
      const idx = Number(row.idx);
      if (baselineOnly || idx <= latestUserIdx || previous?.cancelSteps?.has(idx)) {
        cancelSteps.add(idx);
        continue;
      }
      // R10-3: a bare cancel on a step that a LATER manage_task step of this conversation kills by name
      // (`<cid>/task-<idx>`) is the agent ending its own background job, not the user's stop (app 2.22
      // 113c65d9#3 killed by #9; also 19e28faf, 31c49548, 4ce3d011, a65d8ddb, c509cb07 and CLI 1e410b3c,
      // decd7f6d). The kill step is written when the tool call starts, before it cancels the job, so
      // the user's own stop (no kill step names it) stays immediate.
      if (causeOf.get(idx) === 'bare' && (killedBy.get(idx) ?? -1) > idx) {
        cancelSteps.add(idx);
        continue;
      }
      if (causeOf.get(idx) === 'bare'
        && !isAgyUserInterruptibleExecutionStep(row.step_type, Buffer.from(String(row.payload_hex || ''), 'hex'))) {
        // A bare cancel on a step that is not a running execution (a schedule timer, ask_question,
        // manage_task, browser…) is not the user's stop on its own: Antigravity cancels a pending
        // timer when the conversation is re-invoked or the agent kills it (IDE 2.5.5
        // mech/ide-monitor-01, conversation 31dd660b step 73: schedule, bare `context canceled`,
        // with the wake-up notification and the agent's own manage_task kill already written after it).
        // Corroboration is an absent re-invocation: the step must remain the conversation's newest
        // step for AGY_NONEXEC_CANCEL_CONFIRM_MS. A later step settles it as not a user cancel. A
        // generation-level user cancel (gen_metadata `context canceled by user`, below) still emits
        // on its own.
        if (idx < maxIdx) {
          cancelSteps.add(idx);
          continue;
        }
        const firstSeenMs = previous?.pendingNonExec?.get(idx) ?? nowMs;
        if (nowMs - firstSeenMs < AGY_NONEXEC_CANCEL_CONFIRM_MS) {
          pendingNonExec.set(idx, firstSeenMs);
          continue;
        }
      }
      cancelSteps.add(idx);
      emittedSteps.add(idx);
      // One logical cancel, two native markers: a status-6 step already covered by a fired
      // generation-cancel row (the same generation's request preceded it) is not a second cancel.
      if ([...gen.fired].some((genIdx) => agyGenOwnsStep(gen, genIdx, idx, latestUserIdx))) continue;
      events.push({
        kind: 'context_canceled_by_user',
        conversationId: item.conversationId,
        source_file: item.file,
        source: 'db_rows',
        step_index: idx,
        latest_user_step_index: latestUserIdx,
        // R11-1: the newest step the DB held at this read, so the synthetic cancel can tell the hook store
        // how many steps the conversation had reached (a late header of the cancelled turn names no more).
        ...(maxIdx >= 0 ? { max_step_index: maxIdx } : {}),
      });
    }
    const genOk = await readAgyGenMetadataCancelRows(item, gen, {
      latestUserIdx,
      emittedSteps,
      onCancel: (row) => events.push({
        kind: 'context_canceled_by_user',
        conversationId: item.conversationId,
        source_file: item.file,
        source: 'gen_metadata',
        gen_metadata_index: row.idx,
        ...(row.lastStepIndex != null ? { last_step_index: row.lastStepIndex } : {}),
        latest_user_step_index: latestUserIdx,
        ...(maxIdx >= 0 ? { max_step_index: maxIdx } : {}),
      }),
    });
    // Keep exact step occurrences across WAL reset/checkpoint. A later cancelled step with the
    // identical error text remains new; a row returning to active and cancelling again is new too.
    // A transient gen_metadata read failure keeps the step state but not the fingerprint, so the
    // unchanged snapshot is read again (the step sets above prevent a repeated step event).
    seen.set(item.file, { dbIno: dbStat.ino, fingerprint: genOk ? fingerprint : null,
      cancelSteps, emittedSteps, gen, pendingNonExec, cancelSummary, runningUserMs });
  }
  return { events };
}

// ---- Generation-level cancel (Antigravity app 2.22.0) ---------------------------------------------
// A user cancel that lands while the agent waits in a planner invocation (for example beside a
// still-running background command) writes no status-6 step, no hook and no language-server line.
// Its only native marker is the cancelled generation's gen_metadata row: a protobuf whose TOP-LEVEL
// field 5 is the generation error, e.g. `stream reading error: context canceled by user` or
// `request failed: Post "https://…:streamGenerateContent?alt=sse": context canceled by user`
// (observed on 2026-10-10 in every app cancel row, idx = the newest row). The same row embeds the
// request (top-level field 1), whose history can quote cancel text from earlier steps (the IDE store
// holds such rows with no field 5), so a byte match alone is never a cancel. The request metadata
// map entry `last_step_index` names the newest step when the request was made; a row is current only
// while that is at or after the latest USER_INPUT step.
const AGY_GEN_CANCEL_PHRASE = 'context canceled by user';
const AGY_GEN_ERROR_FIELD = 5;
// `\n\x0flast_step_index\x12` — the map entry key with its length prefix, then the value tag.
const AGY_GEN_LAST_STEP_KEY_HEX = '0A0F6C6173745F737465705F696E64657812';
// Re-read the newest rows of the previous read too: a generation's row is rewritten in place
// (its request is compacted, its error is filled in when the generation ends).
const AGY_GEN_REREAD_WINDOW = 2;
const AGY_GEN_VERIFY_MAX_STEPS = 4;
const AGY_GEN_VERIFY_CHUNK_BYTES = 16 * 1024;
const AGY_GEN_VERIFY_MAX_ROWS = 8;

function agyGenCancelState(baselineOnly) {
  // cursor: lowest idx the next read scans; lsi: idx -> last_step_index (null when unstated);
  // decided: idx -> { len, cancel } for rows verified at that exact length; fired: rows that
  // produced (or, at baseline, were deemed to have produced) their cancel.
  return { cursor: 0, maxIdx: -1, lsi: new Map(), decided: new Map(), fired: new Set(), baselinePending: !!baselineOnly };
}

// The generation that produced step `stepIdx`: the newest request made before that step existed.
function agyGenOwnerOfStep(gen, stepIdx) {
  let owner = null;
  for (const [idx, lsi] of gen.lsi) {
    if (!Number.isInteger(lsi) || lsi >= stepIdx) continue;
    if (!owner || lsi > owner.lsi || (lsi === owner.lsi && idx > owner.idx)) owner = { idx, lsi };
  }
  return owner;
}

// Two markers describe one cancel only when that generation owns the step and both belong to the
// current human turn (its request was made at or after the latest USER_INPUT step).
function agyGenOwnsStep(gen, genIdx, stepIdx, latestUserIdx) {
  const owner = agyGenOwnerOfStep(gen, stepIdx);
  return owner?.idx === genIdx && owner.lsi >= latestUserIdx;
}

function parseAgyGenLastStepIndex(hexValue) {
  const buf = Buffer.from(String(hexValue || ''), 'hex');
  const len = buf[0];
  if (!Number.isInteger(len) || len < 1 || len > 10 || buf.length < len + 1) return null;
  const digits = buf.subarray(1, len + 1).toString('latin1');
  return /^\d+$/.test(digits) ? Number(digits) : null;
}

function readAgyProtoVarint(buf, offset) {
  let value = 0;
  let scale = 1;
  for (let i = offset; i < buf.length && i < offset + 10; i += 1) {
    value += (buf[i] & 0x7f) * scale;
    if (buf[i] < 0x80) return Number.isSafeInteger(value) ? { value, next: i + 1 } : null;
    scale *= 128;
  }
  return null;
}

// Does the gen_metadata row's top-level error field (5) carry the user-cancel phrase? Walks only the
// top-level field headers, reading bounded chunks (AGY_GEN_VERIFY_CHUNK_BYTES) from the row start
// toward the phrase — never the whole 100 KB+ row. A phrase inside any other top-level field (the
// request history in field 1) is skipped: the walk jumps past that field and looks for a later one.
async function agyGenRowHasUserCancelError(file, idx, firstHit, rowLength) {
  const phraseLen = Buffer.byteLength(AGY_GEN_CANCEL_PHRASE);
  const read = (sql, maxBuffer) => readAgyDbRowsWithImmutableFallback(file, sql,
    { allowImmutableFallback: false, ...(maxBuffer ? { maxBuffer } : {}) });
  let hit = firstHit; // 1-based SQLite offset of the phrase occurrence being classified
  let cur = 1; // 1-based offset of the next top-level field header
  let chunk = Buffer.alloc(0);
  let chunkAt = 1; // 1-based offset of chunk[0]
  for (let reads = 0; reads < AGY_GEN_VERIFY_MAX_STEPS * 2;) {
    if (!(cur <= hit && cur <= rowLength)) return false;
    // Need the header at `cur` in the buffer (a header is at most 2 varints, 20 bytes).
    if (cur < chunkAt || cur + 20 > chunkAt + chunk.length) {
      const size = Math.min(AGY_GEN_VERIFY_CHUNK_BYTES, Math.max(20, hit + phraseLen - cur));
      const rows = await read(`SELECT hex(substr(data, ${cur}, ${size})) AS head FROM gen_metadata WHERE idx = ${idx};`,
        2 * size + 4096);
      reads += 1;
      chunk = Buffer.from(String(rows[0]?.head || ''), 'hex');
      chunkAt = cur;
      if (!chunk.length) return false;
    }
    const off = cur - chunkAt;
    const tag = readAgyProtoVarint(chunk, off);
    if (!tag) return false;
    const field = Math.floor(tag.value / 8);
    const wire = tag.value % 8;
    let next;
    if (wire === 0) {
      const v = readAgyProtoVarint(chunk, tag.next);
      if (!v) return false;
      next = chunkAt + v.next;
    } else if (wire === 1) next = chunkAt + tag.next + 8;
    else if (wire === 5) next = chunkAt + tag.next + 4;
    else if (wire === 2) {
      const length = readAgyProtoVarint(chunk, tag.next);
      if (!length) return false;
      const start = chunkAt + length.next;
      const end = start + length.value; // exclusive, 1-based
      if (start > hit) return false; // the phrase overlaps a header: not inside any string field
      if (hit < end) {
        if (field === AGY_GEN_ERROR_FIELD) return hit + phraseLen <= end;
        // Inside another field (request history): classify the next occurrence after this field.
        if (end > rowLength) return false;
        const rows = await read(`SELECT instr(substr(data, ${end}), CAST('${AGY_GEN_CANCEL_PHRASE}' AS BLOB)) AS h ` +
          `FROM gen_metadata WHERE idx = ${idx};`);
        reads += 1;
        const h = Number(rows[0]?.h);
        if (!Number.isInteger(h) || h < 1) return false;
        hit = end + h - 1;
      }
      next = end;
    } else return false;
    if (next > hit) return false; // the phrase sits inside a fixed-width or varint field
    cur = next;
  }
  return false;
}

// One read of a conversation's gen_metadata (I/O only): the privacy-safe FACTS of every row at or
// after the cursor (the previous newest rows plus anything new) — idx, row length, whether its
// top-level error field 5 carries the user-cancel phrase, and its request's last_step_index — never
// any request/prompt content. Per row it reads only the length, the phrase position (instr inside
// SQLite) and the 11 bytes of the last_step_index value; a row whose phrase is present is verified
// structurally once per exact length (cached in gen.decided). Rows already fired are not re-verified.
// Returns { status: 'ok' | 'no_table' | 'error', complete, rows: [{ idx, len, cancel, last_step_index }] }
// where `cancel` is null for a row left undecided this read (verification budget or a failed read),
// which makes the read incomplete. Shared by the live reader (readAgyGenMetadataCancelRows) and the
// signal-tail snapshot exporter (lib/agy_app_db_tail_export.js), so a recording carries exactly the
// facts the live decision consumes.
async function readAgyGenMetadataFacts(file, gen) {
  let rows;
  try {
    rows = await readAgyDbRowsWithImmutableFallback(file,
      'SELECT idx, length(data) AS len, ' +
      `instr(CAST(data AS BLOB), CAST('${AGY_GEN_CANCEL_PHRASE}' AS BLOB)) AS hit, ` +
      'CASE WHEN lp > 0 THEN hex(substr(data, lp + 18, 11)) ELSE \'\' END AS lsi_hex ' +
      `FROM (SELECT idx, data, instr(CAST(data AS BLOB), X'${AGY_GEN_LAST_STEP_KEY_HEX}') AS lp ` +
      `FROM gen_metadata WHERE idx >= ${Math.max(0, Math.floor(gen.cursor) || 0)}) ORDER BY idx ASC;`,
      { maxBuffer: 1024 * 1024, allowImmutableFallback: false });
  } catch (err) {
    if (/no such table: gen_metadata/i.test(String(err?.stderr || err?.message || ''))) {
      return { status: 'no_table', complete: true, rows: [] };
    }
    return { status: 'error', complete: false, rows: [] };
  }
  const valid = (Array.isArray(rows) ? rows : []).filter((row) =>
    Number.isInteger(Number(row.idx)) && Number(row.idx) >= 0 && Number.isInteger(Number(row.len)));
  const out = [];
  let verified = 0;
  let complete = true;
  for (const row of valid) {
    const idx = Number(row.idx);
    const len = Number(row.len);
    const hit = Number(row.hit);
    const fact = { idx, len, cancel: false, last_step_index: parseAgyGenLastStepIndex(row.lsi_hex) };
    out.push(fact);
    if (!Number.isInteger(hit) || hit < 1) continue;
    if (gen.fired.has(idx)) { fact.cancel = true; continue; }
    const known = gen.decided.get(idx);
    let cancel = known && known.len === len ? known.cancel : null;
    if (cancel == null) {
      if (verified >= AGY_GEN_VERIFY_MAX_ROWS) { complete = false; fact.cancel = null; continue; }
      verified += 1;
      try {
        cancel = await agyGenRowHasUserCancelError(file, idx, hit, len);
      } catch {
        complete = false;
        fact.cancel = null;
        continue;
      }
      gen.decided.set(idx, { len, cancel });
    }
    fact.cancel = cancel;
  }
  return { status: 'ok', complete, rows: out };
}

// Record each row's last_step_index and the newest idx seen (shared by the applier and the exporter).
function noteAgyGenRows(gen, rows) {
  for (const row of rows || []) {
    const idx = Number(row.idx);
    if (!Number.isInteger(idx) || idx < 0) continue;
    const lsi = Number.isInteger(row.last_step_index) ? row.last_step_index : null;
    if (lsi != null || !gen.lsi.has(idx)) gen.lsi.set(idx, lsi);
    gen.maxIdx = Math.max(gen.maxIdx, idx);
  }
}

// After a complete read: advance the cursor (keeping the re-read window) and drop stale decisions.
function advanceAgyGenCursor(gen) {
  gen.cursor = Math.max(gen.cursor, gen.maxIdx - AGY_GEN_REREAD_WINDOW, 0);
  for (const idx of [...gen.decided.keys()]) if (idx < gen.cursor) gen.decided.delete(idx);
}

/**
 * The generation-cancel DECISION (pure): apply one read's gen_metadata facts to the per-DB state and
 * call `onCancel({ idx, lastStepIndex })` for each NEW user-cancel row of the current human turn
 * that no emitted status-6 step of the same generation already served. Used by the live reader and
 * by the recording converter (tail snapshots carry the same facts), so both decide identically.
 * Returns false when the facts were incomplete (the caller re-reads the same snapshot).
 */
function applyAgyGenCancelFacts(gen, facts, { latestUserIdx, emittedSteps, onCancel }) {
  const rows = Array.isArray(facts?.rows) ? facts.rows : [];
  noteAgyGenRows(gen, rows);
  const baseline = gen.baselinePending;
  for (const row of rows) {
    const idx = Number(row.idx);
    if (!Number.isInteger(idx) || idx < 0 || row.cancel !== true || gen.fired.has(idx)) continue;
    gen.fired.add(idx);
    if (baseline) continue;
    const lsi = gen.lsi.get(idx);
    // A cancel row from before the latest human turn is history, never this turn's cancel.
    if (lsi != null ? lsi < latestUserIdx : idx !== gen.maxIdx) continue;
    // Same cancel already served through its status-6 step (this poll or earlier).
    if ([...(emittedSteps || [])].some((stepIdx) => stepIdx > latestUserIdx && agyGenOwnsStep(gen, idx, stepIdx, latestUserIdx))) continue;
    onCancel({ idx, lastStepIndex: lsi });
  }
  if (facts?.complete === false) return false;
  gen.baselinePending = false;
  advanceAgyGenCursor(gen);
  return true;
}

// One poll of a conversation's gen_metadata for NEW generation-cancel rows (live reader): read the
// facts, then apply the shared decision. Returns false on a transient read failure (the caller
// retries the snapshot); a store without the table has no such marker.
async function readAgyGenMetadataCancelRows(item, gen, { latestUserIdx, emittedSteps, onCancel }) {
  const facts = await readAgyGenMetadataFacts(item.file, gen);
  if (facts.status === 'no_table') {
    gen.baselinePending = false;
    return true;
  }
  if (facts.status !== 'ok') return false;
  return applyAgyGenCancelFacts(gen, facts, { latestUserIdx, emittedSteps, onCancel });
}

async function readLocalAgyAppLanguageServerCancelSignals(state, options = {}) {
  const file =
    typeof options.logPath === 'string' && options.logPath.trim()
      ? options.logPath.trim()
      : DEFAULT_APP_LANGUAGE_SERVER_LOG;
  const holder = state && typeof state === 'object' ? state : {};
  let st;
  try {
    st = await fsp.stat(file);
  } catch {
    return { events: [] };
  }
  if (!Number.isFinite(holder.offset)) holder.offset = st.size;
  if (st.size < holder.offset) holder.offset = st.size;
  if (st.size <= holder.offset) return { events: [] };
  let chunk = '';
  try {
    const buf = await readFileRange(file, holder.offset, st.size);
    chunk = buf.toString('utf8');
  } catch {
    holder.offset = st.size;
    return { events: [] };
  }
  holder.offset = st.size;
  const events = parseAppLanguageServerCancelSignals(chunk).map((event) => ({
    ...event,
    source_file: file,
  }));
  return { events };
}

/**
 * Poll recent Antigravity app conversation DBs for permission rows.
 *
 * @param {Map<string, string>} state
 * @param {{ homeDir?: string, maxFiles?: number, conversationIds?: Iterable<string>, sinceMs?: number,
 *   nowMs?: number, browserReadBudgetBytes?: number, readBrowserPayload?: Function }} [options]
 *   nowMs, browserReadBudgetBytes and readBrowserPayload drive the browser_subagent branch
 *   (readAgyBrowserGateEvents) in tests; production leaves them unset.
 */
async function readLocalAgyDbPermissionSignals(state, options = {}) {
  const seen = state instanceof Map ? state : new Map();
  const conversationsDir =
    typeof options.conversationsDir === 'string' && options.conversationsDir.trim()
      ? options.conversationsDir.trim()
      : getAgyAppConversationsDir(options.homeDir);
  const allFiles = await listRecentAgyConversationDbs(conversationsDir, options.maxFiles);
  // Optional per-conversation scope: when the caller knows which conversation(s) belong to it
  // (e.g. one signal:session child), restrict the scan to those DBs. Without this, every concurrent
  // caller re-reads every conversation's DB+WAL each poll; past a handful of agents that overruns
  // the poll interval and the gate (permission/question) is detected late or missed. Empty/absent
  // ⇒ scan all (unchanged single-agent behavior).
  const onlyConvIds =
    options.conversationIds && typeof options.conversationIds[Symbol.iterator] === 'function'
      ? new Set(options.conversationIds)
      : null;
  const files =
    onlyConvIds && onlyConvIds.size
      ? allFiles.filter((item) => onlyConvIds.has(item.conversationId))
      : allFiles;
  const sinceMs = Number.isFinite(options.sinceMs) ? options.sinceMs : 0;
  // W64/R36-3: one clock and one payload byte budget for every browser_subagent row this call reads
  // (readAgyBrowserGateEvents); `nowMs` and `browserReadBudgetBytes` exist for tests.
  const browserNowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const browserReadBudget = {
    remaining: Number.isFinite(options.browserReadBudgetBytes)
      ? options.browserReadBudgetBytes
      : AGY_BROWSER_GATE_POLL_READ_BUDGET_BYTES,
  };
  const events = [];
  for (const item of files) {
    const walFile = `${item.file}-wal`;
    const walOffsetKey = `${walFile}::permission_wal_offset`;
    const walEmittedPrefix = `${walFile}::permission_wal_emitted::`;
    // Collect this conversation's WAL + row events separately so the authoritative `steps` snapshot
    // (rows) can reconcile away grant-time WAL phantoms before either is published. WAL events stay
    // ahead of row events in the merged stream, preserving the prior emit order.
    const walEvents = [];
    const rowEvents = [];
    const commandStateKey = `${item.file}::app_command_permissions`;
    const appCommands = options.appCommandPermissionResume === true
      ? seen.get(commandStateKey) || new Map()
      : null;
    let fenceUnboundGrants = appCommands && [...appCommands.values()].some(gate => gate.step);
    const walHeldKey = `${walFile}::permission_wal_held`;
    try {
      const st = await fsp.stat(walFile);
      const previousOffset = seen.get(walOffsetKey);
      const shouldScanNewWal = !Number.isFinite(previousOffset) && sinceMs && st.mtimeMs >= sinceMs - 1000;
      const startOffset = Number.isFinite(previousOffset)
        ? previousOffset
        : shouldScanNewWal
          ? Math.max(0, st.size - AGY_APP_PERMISSION_WAL_READ_MAX_BYTES)
          : st.size;
      if (st.size < startOffset) {
        seen.set(walOffsetKey, st.size);
      } else if (st.size > startOffset) {
        const readStart = Math.max(0, st.size - startOffset > AGY_APP_PERMISSION_WAL_READ_MAX_BYTES
          ? st.size - AGY_APP_PERMISSION_WAL_READ_MAX_BYTES
          : startOffset);
        const chunk = await readFileRange(walFile, readStart, st.size);
        seen.set(walOffsetKey, st.size);
        for (const parsed of parseAgyAppPermissionBlobsFromBytes(chunk)) {
          const dedupeKey = `${walEmittedPrefix}${parsed.kind}:${parsed.tool_type}:${parsed.detail}`;
          if (seen.has(dedupeKey)) continue;
          seen.set(dedupeKey, true);
          walEvents.push({
            kind: parsed.kind,
            conversationId: item.conversationId,
            tool_type: parsed.tool_type,
            detail: parsed.detail,
            approved: parsed.approved,
            source_file: walFile,
            source: 'wal',
          });
        }
      } else {
        seen.set(walOffsetKey, st.size);
      }
    } catch {
      // WAL may be absent between checkpoints; SQLite row polling below is still authoritative.
    }

    let rows = [];
    let browserRows = [];
    // R36-1: only a pass that read the DB may judge its browser gates. A DB that cannot be opened
    // now (EACCES, EMFILE, a replace race) yields no rows, which must not read as "every row gone".
    let dbRead = false;
    // Taken before the read, so a write landing during the read changes the next pass's value.
    const storeFingerprint = await agyDbStoreFingerprint(item.file);
    try {
      // A proto-store conversation's stale DB (H44-C3) is not read: no request body, as over SSH.
      if (!agyDbProtoStore(item.file) && await isReadableSqliteDb(item.file)) {
        ({ gateRows: rows, browserRows } = splitAgyBrowserPrecheckRows(await readAgyAppPermissionRows(item.file)));
        dbRead = true;
      }
    } catch (err) {
      // W48/R24-3: the DB has a -wal without a -shm and was not opened, so the rows that reconcile
      // this pass's WAL events are unknown. Hold the parsed events (their dedupe keys stay set, the
      // WAL offset advances as usual) and publish them with the next readable pass's rows, so a WAL
      // truncated, reset or grown past the scan window meanwhile cannot lose a request edge.
      if (isAgyDbWalWithoutShmError(err) && walEvents.length) {
        seen.set(walHeldKey, [...(seen.get(walHeldKey) || []), ...walEvents].slice(-AGY_APP_PERMISSION_WAL_PENDING_MAX));
      }
      continue;
    }
    const held = seen.get(walHeldKey);
    if (Array.isArray(held)) {
      seen.delete(walHeldKey);
      walEvents.unshift(...held); // older WAL events first, then this pass's
    }
    for (const row of rows) {
      const stepIndex = Number.parseInt(row.idx, 10);
      if (!Number.isInteger(stepIndex)) continue;
      const key = `${item.file}::${stepIndex}`;
      const episodeKey = `${key}::permission_episode_identity`;
      const previous = seen.get(key);
      const stepStatus = Number.parseInt(row.status, 10);
      const terminal = AGY_TERMINAL_STEP_STATUSES.has(stepStatus);
      let sig = agyAppPermissionRowSignal(row, { conversationId: item.conversationId });
      let commandRunning = false;
      if (appCommands) {
        let commandGate = appCommands.get(stepIndex);
        if (row.step_type === AGY_APP_FILE_GATE_VARIANT_STEP_TYPE && !row.permissions_hex
          && sig?.status === 'requested' && sig.tool_type === 'run_command') {
          if (previous !== 'requested') {
            const db = appPermissionDbStamp(item.file);
            commandGate = db ? { dbIdentity: db.identity, detail: sig.detail } : null;
            if (commandGate) appCommands.set(stepIndex, commandGate);
            else appCommands.delete(stepIndex);
          }
          if (commandGate && !commandGate.step && commandGate.detail === sig.detail) {
            const waiting = await readAgyAppCommandPermissionStep(item, stepIndex, AGY_STEP_STATUS_WAITING,
              commandGate.dbIdentity);
            if (waiting && !waiting.permissionsHex) {
              commandGate.step = waiting;
              fenceUnboundGrants = true;
            }
          }
        }
        if (previous === 'requested' && commandGate?.step && seen.get(episodeKey)) {
          // Legacy terminal/blob paths must meet the same committed source
          // requirement as the new RUNNING close for this qualified episode.
          if (stepStatus === 2 || terminal || sig?.status === 'granted') {
            if (stepStatus === AGY_STEP_STATUS_WAITING) continue;
            const observed = await readAgyAppCommandPermissionStep(item, stepIndex, stepStatus, commandGate.dbIdentity);
            if (!observed || observed.call !== commandGate.step.call
              || observed.argumentsHash !== commandGate.step.argumentsHash || observed.userIndex !== commandGate.step.userIndex
              || observed.permissionsHex !== row.permissions_hex) continue;
            if (observed.permissionsHex && (sig?.status !== 'granted'
              || !['command', 'run_command'].includes(sig.tool_type)
              || createHash('sha256').update(sig.detail).digest('hex') !== commandGate.step.commandHash)) continue;
          }
          if (!sig && stepStatus === 2 && !row.permissions_hex) {
            commandRunning = true;
            sig = { status: 'granted', tool_type: 'run_command', detail: commandGate.detail, approved: true };
          }
        }
      }
      if (!sig) {
        // A blob-less gate this reader saw REQUESTED that has since reached a terminal step status
        // without ever writing an approved permissions blob (a GENERIC 132 write/read gate, or a
        // type-21 command gate, denied or cancelled — app 2.22 leaves a write_to_file row at status 7
        // with no blob) would otherwise hold needs-input forever: the decoders only recognise the
        // pending (status 9) and approved-blob shapes. Close the episode it opened. Whether status 7
        // is a deny or a cancel is not established natively, so the close says only that the row left
        // the pending state unapproved. A row never seen requested keeps the old silent behaviour.
        if (previous === 'requested' && terminal) {
          const pendingShape = agyAppPermissionRowSignal({ ...row, status: 9 }, { conversationId: item.conversationId }) || {};
          const permissionIdentity = String(seen.get(episodeKey) || '');
          seen.set(key, 'resolved_unapproved');
          rowEvents.push({
            kind: 'permission_granted',
            conversationId: item.conversationId,
            step_index: stepIndex,
            ...(permissionIdentity ? { permission_identity: permissionIdentity } : {}),
            tool_type: pendingShape.tool_type || '',
            detail: pendingShape.detail || '',
            approved: false,
            permission_resolution: 'terminal_without_approval',
            step_status: stepStatus,
            source_file: item.file,
          });
          seen.delete(episodeKey);
          appCommands?.delete(stepIndex);
        }
        continue;
      }
      seen.set(key, sig.status);
      if (previous === sig.status) continue;
      if (!previous && sig.status === 'granted') continue;
      if (previous === 'resolved_unapproved' && sig.status === 'granted') continue;
      // The persisted permission revision is the source identity for a visible episode. A grant
      // rewrites the permissions blob, so it must retain the identity captured while that row was
      // pending; otherwise request/answer from one episode would receive two unrelated ids. A
      // later same-step request sees a different pending revision and therefore mints a distinct
      // identity instead of collapsing into the first episode.
      let permissionIdentity = '';
      if (sig.status === 'requested') {
        permissionIdentity = `${stepIndex}:${String(row.permissions_hex || '') || 'unanswered'}`;
        seen.set(episodeKey, permissionIdentity);
      } else {
        permissionIdentity = String(seen.get(episodeKey) || '');
      }
      rowEvents.push({
        kind: sig.status === 'granted' ? 'permission_granted' : 'permission_requested',
        conversationId: item.conversationId,
        step_index: stepIndex,
        ...(permissionIdentity ? { permission_identity: permissionIdentity } : {}),
        tool_type: sig.tool_type,
        detail: sig.detail,
        approved: sig.approved,
        ...(commandRunning ? { permission_resolution: 'command_running', step_status: 2 } : {}),
        source_file: item.file,
      });
      if (sig.status === 'granted') {
        seen.delete(episodeKey);
        appCommands?.delete(stepIndex);
      }
    }
    const browserEvents = !dbRead ? [] : await readAgyBrowserGateEvents(item, browserRows, seen, {
      readPayload: options.readBrowserPayload,
      fingerprint: storeFingerprint,
      nowMs: browserNowMs,
      readBudget: browserReadBudget,
    });
    for (const ev of filterStaleWalPermissionRequests(walEvents, rows, { conversationId: item.conversationId })) {
      // WAL fragments carry no step identity. While an exact App gate is
      // known, only a qualified row can authorize a close for this actor.
      if (ev.kind !== 'permission_granted' || !fenceUnboundGrants) events.push(ev);
    }
    if (appCommands?.size) seen.set(commandStateKey, appCommands);
    else if (appCommands) seen.delete(commandStateKey);
    for (const ev of rowEvents) events.push(ev);
    for (const ev of browserEvents) events.push(ev);
  }
  return { events };
}

async function readLocalAgyAppPermissionSignals(state, options = {}) {
  const result = await readLocalAgyDbPermissionSignals(state, {
    ...options,
    appCommandPermissionResume: true,
    // Optional explicit store for a frontend that shares the app schema (see the cancel reader).
    conversationsDir: typeof options.conversationsDir === 'string' && options.conversationsDir.trim()
      ? options.conversationsDir.trim()
      : getAgyAppConversationsDir(options.homeDir),
  });
  return stampAgyPermissionObservationBatch(result?.events, options.permissionBatchId);
}

// agy-ide: same decoders over ~/.gemini/antigravity-ide/conversations (own state map per caller).
async function readLocalAgyIdePermissionSignals(state, options = {}) {
  const result = await readLocalAgyDbPermissionSignals(state, {
    ...options,
    conversationsDir: getAgyIdeConversationsDir(options.homeDir),
  });
  return stampAgyPermissionObservationBatch(result?.events, options.permissionBatchId);
}

async function readLocalAgyIdeCancelSignals(state, options = {}) {
  return readLocalAgyAppCancelSignals(state, {
    ...options,
    conversationsDir: getAgyIdeConversationsDir(options.homeDir),
  });
}

function agyPermissionEpisodeId(signal) {
  const conversationId = String(signal?.conversationId || '').trim();
  const stepIndex = Number(signal?.step_index);
  const permissionIdentity = String(signal?.permission_identity || '').trim();
  if (conversationId && Number.isInteger(stepIndex) && stepIndex >= 0) {
    const revision = permissionIdentity
      ? createHash('sha256').update(permissionIdentity).digest('hex').slice(0, 16)
      : 'unversioned';
    return `step:${conversationId}:${stepIndex}:${revision}`;
  }
  const sourceFile = String(signal?.source_file || '').trim();
  const toolType = String(signal?.tool_type || '').trim();
  const detail = String(signal?.detail || '').trim();
  if (!conversationId || (!sourceFile && !toolType && !detail)) return '';
  const digest = createHash('sha256')
    .update(JSON.stringify([conversationId, sourceFile, toolType, detail]))
    .digest('hex')
    .slice(0, 24);
  return `source:${digest}`;
}

/**
 * Stamp one authoritative Antigravity-app permission-reader result with its source observation
 * boundary. The id is minted by the reader, never inferred later from wall-clock time. Every row
 * retains original order and carries its ordinal/size/final receipt plus the strongest source
 * episode identity constructible from that row. Empty results still return a nonempty batch id so
 * callers can prove a reader observation occurred without inventing an event.
 */
function stampAgyPermissionObservationBatch(events, suppliedBatchId = '') {
  const rows = Array.isArray(events) ? events : [];
  const batchId = String(suppliedBatchId || '').trim()
    || `agy-permission-read-v1:${randomUUID()}`;
  const size = rows.length;
  return {
    observation_batch_id: batchId,
    events: rows.map((event, index) => ({
      ...event,
      agy_permission_batch_id: batchId,
      agy_permission_batch_index: index,
      agy_permission_batch_size: size,
      agy_permission_batch_final: index === size - 1,
      ...(agyPermissionEpisodeId(event)
        ? {
            agy_permission_episode_id: agyPermissionEpisodeId(event),
            agy_permission_episode_basis:
              Number.isInteger(Number(event?.step_index)) ? 'step_index' : 'source_identity',
          }
        : {}),
    })),
  };
}

// CLI 1.5.14 writes the shutdown marker before stopping each child stream. A status-6 gate
// by itself can be an agent action, so only the same log's shutdown and child-stream pair
// can turn its exact cancelled DB step into a cancellation of the watched conversation.
const CLI_SHUTDOWN_CLOCK = String.raw`^[IWEF](\d\d)(\d\d) (\d\d):(\d\d):(\d\d)\.(\d{6}) +\d+ `;
const CLI_SHUTDOWN_LINE = new RegExp(CLI_SHUTDOWN_CLOCK + String.raw`common\.go:\d+\] CLI program exited, shutting down\s*$`);
const CLI_STOPPED_CHILD_LINE = new RegExp(CLI_SHUTDOWN_CLOCK + String.raw`conversation_manager\.go:\d+\] Stopping subagent conversation stream for ` + CLI_UUID + String.raw`\s*$`, 'i');
const CLI_SHUTDOWN_CLOSE_MAX_MS = 15_000;
function cliShutdownChildren(logText, nowMs) {
  const nowUs = nowMs * 1000;
  const recent = ms => ms !== null && nowUs - ms >= 0 && nowUs - ms <= CLI_SHUTDOWN_CLOSE_MAX_MS * 1000;
  let shutdownUs = null;
  const children = new Set();
  for (const line of logText.split('\n')) {
    if (CREATED_CONVERSATION_RE.test(line)) {
      shutdownUs = null;
      children.clear();
      continue;
    }
    const shutdown = line.match(CLI_SHUTDOWN_LINE);
    if (shutdown) {
      shutdownUs = glogLocalUs(shutdown.slice(1, 7).map(Number), nowUs);
      children.clear();
      continue;
    }
    const child = recent(shutdownUs) && line.match(CLI_STOPPED_CHILD_LINE);
    if (!child) continue;
    const stopUs = glogLocalUs(child.slice(1, 7).map(Number), nowUs);
    if (recent(stopUs) && stopUs >= shutdownUs) children.add(child[7].toLowerCase());
  }
  return children;
}

async function classifyAgyCliShutdownClosures(events, { homeDir, nowMs = Date.now(), maxFiles } = {}) {
  const cancelledGate = e => e.kind === 'permission_granted' && e.approved === false
    && e.permission_resolution === 'terminal_without_approval' && e.step_status === 6;
  if (!events.some(cancelledGate)) return events;
  const children = new Set();
  const logs = await listRecentCliLogs(homeDir, maxFiles).catch(() => []);
  for (const item of logs) {
    if (!item.mtimeMs || item.mtimeMs > nowMs || nowMs - item.mtimeMs > CLI_SHUTDOWN_CLOSE_MAX_MS) continue;
    try {
      const start = Math.max(0, item.size - 64 * 1024);
      const text = (await readFileRange(item.file, start, item.size)).toString('utf8');
      const log = start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
      for (const child of cliShutdownChildren(log, nowMs)) children.add(child);
    } catch { /* an unreadable log grants no shutdown authority */ }
  }
  return events.map(e => cancelledGate(e) && children.has(String(e.conversationId || '').toLowerCase())
    ? { ...e, kind: 'cancel_in_progress' } : e);
}

async function readLocalAgyCliDbPermissionSignals(state, options = {}) {
  const result = await readLocalAgyDbPermissionSignals(state, {
    ...options,
    maxFiles: Number.isInteger(options.maxFiles) && options.maxFiles > 0 ? options.maxFiles : DEFAULT_MAX_FILES,
    conversationsDir: getAgyCliConversationsDir(options.homeDir),
  });
  return { ...result, events: await classifyAgyCliShutdownClosures(result.events, options) };
}

/**
 * True when the conversation DB still has at least one step with an unapproved permissions blob.
 * Used on watch-link and cancel guards so a pending prompt is not missed after the poll cursor
 * already recorded the request before the user linked tracking.
 *
 * Returns true (a pending gate row), false (none read; also a missing DB or a failed read, as
 * before, and a CLI DB that is not the conversation's record, which the shared reader refuses: false as when its 0 steps were read,
 * so the link and cancel decisions are unchanged; whether a gate was open before the link is unknown there, which the
 * watch states as agy_details_unavailable 'pending_permission') or null (W48): the DB has a -wal without a -shm and was not opened, so whether a gate is
 * pending is unknown right now. server.js never reads null as "no gate": the watch-link check
 * (completeGeminiPermissionWatchIfPending) queues a re-check that the local AGY poll repeats until a
 * definite answer (R24-2), and the cancel guard (applyGeminiCancelSnapshot) defers the cancel for a
 * bounded window (R24-5).
 */
async function agySessionHasPendingPermission(sessionId, options = {}) {
  const sid = String(sessionId || '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(sid)) return false;
  const conversationsDir =
    typeof options.conversationsDir === 'string' && options.conversationsDir.trim()
      ? options.conversationsDir.trim()
      : getAgyAppConversationsDir(options.homeDir);
  const dbPath = path.join(conversationsDir, `${sid}.db`);
  try {
    if (!(await isReadableSqliteDb(dbPath))) return false;
    const { gateRows, browserRows } = splitAgyBrowserPrecheckRows(await readAgyAppPermissionRows(dbPath));
    for (const row of gateRows) {
      const sig = agyAppPermissionRowSignal(row, { conversationId: sid });
      if (sig && sig.status === 'requested') return true;
    }
    // W64: an open browser sub-agent gate of this conversation (fresh state: nothing is recorded).
    // A payload that cannot be read now is unknown (null), never "no gate".
    if (browserRows.length) {
      let unknown = false;
      const events = await readAgyBrowserGateEvents({ file: dbPath, conversationId: sid }, browserRows, new Map(), {
        readPayload: async (file, idx, len) => {
          try {
            return await readAgyBrowserSubagentPayload(file, idx, len);
          } catch (err) {
            unknown = true;
            throw err;
          }
        },
      });
      if (events.some((ev) => ev.kind === 'permission_requested')) return true;
      if (unknown) return null;
    }
  } catch (err) {
    if (isAgyDbWalWithoutShmError(err)) return null; // not readable now: unknown, never "no gate"
    // missing DB or transient sqlite read error
  }
  return false;
}

async function agyAppSessionHasPendingPermission(sessionId, options = {}) {
  return agySessionHasPendingPermission(sessionId, {
    ...options,
    conversationsDir: getAgyAppConversationsDir(options.homeDir),
  });
}

async function agyIdeSessionHasPendingPermission(sessionId, options = {}) {
  return agySessionHasPendingPermission(sessionId, {
    ...options,
    conversationsDir: getAgyIdeConversationsDir(options.homeDir),
  });
}

async function agyCliSessionHasPendingPermission(sessionId, options = {}) {
  return agySessionHasPendingPermission(sessionId, {
    ...options,
    conversationsDir: getAgyCliConversationsDir(options.homeDir),
  });
}

module.exports = {
  agyGenCancelState,
  agyGenOwnsStep,
  readAgyGenMetadataFacts,
  noteAgyGenRows,
  advanceAgyGenCursor,
  applyAgyGenCancelFacts,
  AGY_GEN_CANCEL_PHRASE,
  getAgyCliLogDir,
  getAgyCliConversationsDir,
  getAgyAppConversationsDir,
  getAgyIdeConversationsDir,
  parseCliCancelSignals,
  isAgyUserCancelText,
  agyCancelCause,
  isAgyUserInterruptibleExecutionStep,
  agyManageTaskKilledStep,
  agyPlannerManageTaskKilledSteps,
  agyManageTaskKills,
  agyGenericStepToolName,
  latestCliConversationId,
  parseCliPermissionSignals,
  parseAppLanguageServerCancelSignals,
  parseAgyAppPermissionBlob,
  parseAgyAppFileEditGate,
  parseAgyAppFileReadGate,
  parseAgyAppRunCommandGate,
  parseAgyAppGenericWriteGate,
  parseAgyAppPathWriteGate,
  agyPayloadToolCall,
  agyPayloadToolCallName,
  agyAppPermissionRowSignal,
  filterStaleWalPermissionRequests,
  parseAgyAppPermissionBlobsFromBytes,
  listRecentCliLogs,
  listRecentAgyCliConversationDbs,
  listRecentAgyAppConversationDbs,
  readAgyDbRowsWithImmutableFallback,
  readLocalAgyCliCancelSignals,
  readLocalAgyCliPermissionSignals,
  readLocalAgyCliDbPermissionSignals,
  classifyAgyCliShutdownClosures,
  readLocalAgyDbStepStatusSignals,
  readLocalAgyAppCancelSignals,
  readLocalAgyAppLanguageServerCancelSignals,
  readLocalAgyAppPermissionSignals,
  readLocalAgyIdePermissionSignals,
  readLocalAgyIdeCancelSignals,
  readLocalAgyDbPermissionSignals,
  AGY_PERMISSION_AND_BROWSER_ROWS_SQL,
  AGY_BROWSER_PRECHECK_ROWS_SELECT,
  splitAgyBrowserPrecheckRows,
  readAgyBrowserGateEvents,
  agyPermissionEpisodeId,
  stampAgyPermissionObservationBatch,
  agySessionHasPendingPermission,
  agyAppSessionHasPendingPermission,
  agyCliSessionHasPendingPermission,
  agyIdeSessionHasPendingPermission,
};
