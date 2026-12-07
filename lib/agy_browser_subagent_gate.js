'use strict';

/*
 * agy_browser_subagent_gate.js — Antigravity IDE browser sub-agent gates, decoded from the parent
 * conversation's own `browser_subagent` (step_type 85) row. Pure: no I/O.
 *
 * Native shape (Antigravity IDE 2.5.5; W60 investigation and live probe 2026-10-11):
 *   - `browser_subagent` runs as ONE step of the parent conversation. It is not a child
 *     conversation: no child DB, `parent_references` empty, no own conversation id.
 *   - The row's `steps.step_payload` is the whole step (gemini_coder.Step). Its field 6
 *     (`subtrajectory`) holds the browser sub-agent's own steps, rewritten as they change.
 *   - When the sub-agent wants to act on a site, the acting sub-step (OPEN_BROWSER_URL, type 56, in
 *     both native samples) goes to status 9 WAITING with `requested_interaction.browser_action` and
 *     a url. The IDE panel draws "Agent needs permission to act on <host>" from exactly that
 *     state (out/jetskiAgent/main.js `Tf`/`J2s`: status WAITING plus `sourceTrajectoryStepInfo`).
 *     The parent row itself stays at status 2 RUNNING, so the steps-table status column never
 *     shows the gate, and the sub-agent runs no hooks.
 *   - Live probe (conversation 91530547…, private observer sha256 598f24c3…): the waiting
 *     sub-step was in the DB 0.1 s after its own WAITING transition, unchanged through a 60 s hold
 *     and a WAL checkpoint. Deny took it 9 → 7. The agent retried with a new sub-step that went
 *     9 → 7 on the second Deny, then Stop ended the parent at 6.
 *   - Discovery run (7d6ad30e…): a WAITING sub-step that the user's Stop ended went 9 → 6 while
 *     the parent went 2 → 6.
 *   - First-use setup ("Antigravity would like to use the browser", `Gbs`/`Ibs`): the type-85
 *     step ITSELF is WAITING (row status 9) with an `open_browser_setup` interaction. Read from the
 *     IDE bundle; no native sample yet.
 *
 * Field numbers come from the IDE 2.5.5 bundle's own descriptors
 * (exa/gemini_coder/proto/trajectory.proto, exa/cortex_pb/cortex.proto, codeium_common.proto):
 *   Step: 1 type, 4 status, 5 metadata, 6 subtrajectory, 56 requested_interaction, plus the oneof
 *         payload fields of the browser steps (URL_FIELDS below).
 *   Trajectory: 1 trajectory_id, 2 steps (repeated Step), 6 cascade_id.
 *   CortexStepMetadata: 20 source_trajectory_step_info {1 trajectory_id, 2 step_index,
 *         4 cascade_id}, 26 internal_metadata {1 status_transitions: repeated {1 status,
 *         2 Timestamp {1 seconds, 2 nanos}}}.
 *   RequestedInteraction oneof cases: INTERACTION_CASES below.
 *   BrowserPageMetadata: 1 url.
 *
 * Every decoder fails closed: a payload that does not parse yields no gate, never a guessed one.
 */

const AGY_BROWSER_SUBAGENT_STEP_TYPE = 85;
const AGY_USER_INPUT_STEP_TYPE = 14;
const AGY_STEP_STATUS_RUNNING = 2;
const AGY_STEP_STATUS_DONE = 3;
const AGY_STEP_STATUS_CANCELED = 6;
const AGY_STEP_STATUS_ERROR = 7;
const AGY_STEP_STATUS_GENERATING = 8;
const AGY_STEP_STATUS_WAITING = 9;
// lib/antigravity_db_status.js: 3 DONE, 5 CLEARED, 6 CANCELED, 7 ERROR, 12 INTERRUPTED end a step.
const AGY_TERMINAL_STEP_STATUSES = new Set([3, 5, 6, 7, 12]);
// The transitions one answer writes land within this window of each other (a Deny: 9 → 2 → 7 in 1 ms).
const AGY_BROWSER_GATE_ANSWER_BURST_MS = 10;
// Bounds on what one decode may cost. A browser sub-trajectory carries page documents and
// screenshots (CortexStepOpenBrowserUrl fields 5 and 7), so the reader caps the payload it reads
// (AGY_BROWSER_GATE_MAX_PAYLOAD_BYTES) and the decoder caps the work inside it.
const AGY_BROWSER_GATE_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
// How often the reader may read one row's payload (R36-3; lib/antigravity_cli_tracker.js
// readAgyBrowserGateEvents has the rules). A row without an open gate is read at most once per
// (its length ÷ READ_BYTES_PER_SECOND), so a large row costs a bounded share of each second; a
// row that never turns quiet is still read every BUSY_REREAD_MS; and the reads of one poll that
// no open gate needs stop at POLL_READ_BUDGET_BYTES.
const AGY_BROWSER_GATE_READ_BYTES_PER_SECOND = 2 * 1024 * 1024;
const AGY_BROWSER_GATE_BUSY_REREAD_MS = 30 * 1000;
const AGY_BROWSER_GATE_POLL_READ_BUDGET_BYTES = AGY_BROWSER_GATE_MAX_PAYLOAD_BYTES;
const MAX_SUB_STEPS = 4096;
const MAX_FIELDS_PER_MESSAGE = 65536;
const MAX_TRANSITIONS = 256;

const INTERACTION_CASES = Object.freeze({
  2: 'deploy',
  3: 'run_command',
  4: 'open_browser_url',
  5: 'run_extension_code',
  7: 'execute_browser_javascript',
  8: 'capture_browser_screenshot',
  9: 'click_browser_pixel',
  13: 'browser_action',
  14: 'open_browser_setup',
  15: 'confirm_browser_setup',
  16: 'send_command_input',
  17: 'read_url_content',
  18: 'mcp',
  19: 'file_permission',
  20: 'elicitation',
  21: 'permission',
  22: 'ask_question',
  23: 'approval_interaction',
});

// Step oneof field -> where that browser step keeps its url (IDE 2.5.5 cortex.proto):
//   url: direct url field; page: BrowserPageMetadata field (whose field 1 is the url);
//   rejected: the step's `user_rejected` bool.
const URL_FIELDS = Object.freeze({
  67: { name: 'open_browser_url', url: 1, page: 6, rejected: 3 },
  73: { name: 'execute_browser_javascript', page: 6, rejected: 4 },
  75: { name: 'capture_browser_screenshot', page: 4, rejected: 2 },
  76: { name: 'click_browser_pixel', page: 5, rejected: 4 },
  79: { name: 'read_browser_page', page: 3 },
  80: { name: 'browser_get_dom', page: 4 },
  86: { name: 'browser_input', page: 6 },
  87: { name: 'browser_move_mouse', page: 6 },
  88: { name: 'browser_select_option', page: 6 },
  91: { name: 'browser_click_element', page: 6, rejected: 4 },
  92: { name: 'browser_press_key', page: 5 },
  109: { name: 'browser_resize_window', page: 5, rejected: 4 },
  110: { name: 'browser_drag_pixel_to_pixel', page: 7, rejected: 6 },
  125: { name: 'browser_mouse_wheel', page: 6 },
  134: { name: 'browser_mouse_up', page: 3 },
  135: { name: 'browser_mouse_down', page: 3 },
  139: { name: 'browser_refresh_page', page: 2 },
});

/**
 * One varint of at most 10 bytes, or null when it is truncated or longer. `value` is null when the
 * varint exceeds Number.MAX_SAFE_INTEGER: this proto family writes a negative int32/int64 (−1) as a
 * 10-byte varint (the discovery conversation's executor metadata carries one), so such a value is
 * skipped, never a reason to reject the message (R36-8).
 */
function readVarint(buf, pos) {
  let value = 0;
  let scale = 1;
  for (let i = pos; i < buf.length && i < pos + 10; i += 1) {
    const byte = buf[i];
    value += (byte & 0x7f) * scale;
    if ((byte & 0x80) === 0) return { value: Number.isSafeInteger(value) ? value : null, pos: i + 1 };
    scale *= 128;
  }
  return null;
}

/**
 * All fields of one protobuf message, or null when the bytes are not a well-formed message. A
 * varint field whose value is too large keeps its place with `value: null`; a key or a length that
 * large cannot be well-formed.
 */
function messageFields(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  const out = [];
  let pos = 0;
  while (pos < buf.length) {
    if (out.length >= MAX_FIELDS_PER_MESSAGE) return null;
    const key = readVarint(buf, pos);
    if (!key || key.value == null) return null;
    pos = key.pos;
    const field = Math.floor(key.value / 8);
    const wire = key.value % 8;
    if (field < 1) return null;
    if (wire === 0) {
      const v = readVarint(buf, pos);
      if (!v) return null;
      pos = v.pos;
      out.push({ field, value: v.value });
    } else if (wire === 2) {
      const len = readVarint(buf, pos);
      if (!len || len.value == null || len.pos + len.value > buf.length) return null;
      out.push({ field, bytes: buf.subarray(len.pos, len.pos + len.value) });
      pos = len.pos + len.value;
    } else if (wire === 1) {
      if (pos + 8 > buf.length) return null;
      pos += 8;
    } else if (wire === 5) {
      if (pos + 4 > buf.length) return null;
      pos += 4;
    } else {
      return null;
    }
  }
  return out;
}

const first = (fields, field) => (fields ? fields.find((f) => f.field === field) || null : null);
const firstString = (fields, field) => {
  const f = first(fields, field);
  return f && f.bytes ? f.bytes.toString('utf8') : '';
};
const firstVarint = (fields, field) => {
  const f = first(fields, field);
  return f && Number.isSafeInteger(f.value) ? f.value : null;
};

function timestampMs(bytes) {
  const fields = messageFields(bytes);
  if (!fields) return null;
  const seconds = firstVarint(fields, 1) || 0;
  const nanos = firstVarint(fields, 2) || 0;
  const ms = seconds * 1000 + Math.floor(nanos / 1e6);
  return seconds > 0 && Number.isSafeInteger(ms) ? ms : null;
}

function statusTransitions(metadataFields) {
  const internal = first(metadataFields, 26);
  const fields = internal ? messageFields(internal.bytes) : null;
  if (!fields) return [];
  const out = [];
  for (const f of fields) {
    if (f.field !== 1 || !f.bytes) continue;
    if (out.length >= MAX_TRANSITIONS) break;
    const t = messageFields(f.bytes);
    if (!t) continue;
    const ts = first(t, 2);
    out.push({ status: firstVarint(t, 1) ?? 0, at_ms: ts && ts.bytes ? timestampMs(ts.bytes) : null });
  }
  return out;
}

/** The url (and user_rejected flag) a browser sub-step carries, by its own oneof payload. */
function browserStepUrl(stepFields) {
  for (const [fieldNumber, spec] of Object.entries(URL_FIELDS)) {
    const payload = first(stepFields, Number(fieldNumber));
    if (!payload || !payload.bytes) continue;
    const fields = messageFields(payload.bytes) || [];
    let url = spec.url ? firstString(fields, spec.url) : '';
    if (!url && spec.page) {
      const page = first(fields, spec.page);
      const pageFields = page && page.bytes ? messageFields(page.bytes) : null;
      url = firstString(pageFields, 1);
    }
    const rejected = spec.rejected ? firstVarint(fields, spec.rejected) === 1 : false;
    return { url, tool: spec.name, user_rejected: rejected };
  }
  return { url: '', tool: '', user_rejected: false };
}

/** The bare hostname of a url ('' when it does not parse); the gate's display detail. */
function agyBrowserUrlHost(url) {
  const text = String(url || '').trim();
  if (!text) return '';
  try {
    return new URL(text).hostname || '';
  } catch {
    return '';
  }
}

function decodeSubStep(bytes, subIndex) {
  const fields = messageFields(bytes);
  if (!fields) return null;
  const metadata = first(fields, 5);
  const metadataFields = metadata && metadata.bytes ? messageFields(metadata.bytes) : [];
  if (!metadataFields) return null;
  const sourceInfo = first(metadataFields, 20);
  const sourceFields = sourceInfo && sourceInfo.bytes ? messageFields(sourceInfo.bytes) : null;
  const requested = first(fields, 56);
  const requestedFields = requested && requested.bytes ? messageFields(requested.bytes) || [] : [];
  const interaction = requestedFields.map((f) => INTERACTION_CASES[f.field]).filter(Boolean);
  const { url, tool, user_rejected: userRejected } = browserStepUrl(fields);
  return {
    sub_index: subIndex,
    type: firstVarint(fields, 1) ?? 0,
    status: firstVarint(fields, 4) ?? 0,
    has_source: !!sourceFields,
    source_trajectory_id: firstString(sourceFields, 1),
    source_step_index: firstVarint(sourceFields, 2),
    source_cascade_id: firstString(sourceFields, 4),
    transitions: statusTransitions(metadataFields),
    url,
    host: agyBrowserUrlHost(url),
    tool,
    user_rejected: userRejected,
    interaction: interaction[0] || '',
    requested_interaction: !!requested,
  };
}

/**
 * Decode one `browser_subagent` step payload (the `steps.step_payload` bytes of a type-85 row).
 * @returns {null | {type, status, subtrajectory_id, cascade_id, sub_steps: object[]}}
 */
function decodeAgyBrowserSubagentStep(payload) {
  const buf = Buffer.isBuffer(payload) ? payload : null;
  if (!buf || !buf.length || buf.length > AGY_BROWSER_GATE_MAX_PAYLOAD_BYTES) return null;
  const fields = messageFields(buf);
  if (!fields) return null;
  const type = firstVarint(fields, 1);
  if (type !== AGY_BROWSER_SUBAGENT_STEP_TYPE) return null;
  const out = {
    type,
    status: firstVarint(fields, 4) ?? 0,
    subtrajectory_id: '',
    cascade_id: '',
    sub_steps: [],
  };
  const sub = first(fields, 6);
  if (!sub || !sub.bytes) return out;
  const trajectory = messageFields(sub.bytes);
  if (!trajectory) return null;
  out.subtrajectory_id = firstString(trajectory, 1);
  out.cascade_id = firstString(trajectory, 6);
  let subIndex = 0;
  for (const f of trajectory) {
    if (f.field !== 2 || !f.bytes) continue;
    if (subIndex >= MAX_SUB_STEPS) return null;
    const step = decodeSubStep(f.bytes, subIndex);
    if (!step) return null;
    out.sub_steps.push(step);
    subIndex += 1;
  }
  return out;
}

function waitingSinceMs(subStep) {
  const waits = subStep.transitions.filter((t) => t.status === AGY_STEP_STATUS_WAITING && Number.isFinite(t.at_ms));
  return waits.length ? waits[waits.length - 1].at_ms : null;
}

/**
 * The site-permission gates open in one decoded `browser_subagent` step that belong to
 * `conversationId`: the sub-steps at status 9 that the IDE renders as a prompt. Ownership follows
 * the IDE's own predicate and the conversation identity:
 *   - the sub-trajectory names this conversation as its cascade (when it names one at all);
 *   - the waiting sub-step carries `source_trajectory_step_info` (the panel shows no prompt without
 *     it) whose trajectory is this sub-trajectory and whose cascade is this conversation.
 * The parent step must not have ended: a terminal parent closes every sub-step gate.
 */
function agyBrowserSubagentWaitingGates(decoded, conversationId) {
  const cid = String(conversationId || '').trim();
  if (!decoded || !cid || !decoded.subtrajectory_id) return [];
  if (AGY_TERMINAL_STEP_STATUSES.has(decoded.status)) return [];
  if (decoded.cascade_id && decoded.cascade_id !== cid) return [];
  const gates = [];
  for (const step of decoded.sub_steps) {
    if (step.status !== AGY_STEP_STATUS_WAITING || !step.has_source) continue;
    if (step.source_trajectory_id !== decoded.subtrajectory_id || step.source_cascade_id !== cid) continue;
    gates.push({
      kind: 'site',
      subtrajectory_id: decoded.subtrajectory_id,
      sub_index: step.sub_index,
      sub_step_type: step.type,
      url_host: step.host,
      interaction: step.interaction || (step.requested_interaction ? 'unknown' : ''),
      tool: step.tool,
      waiting_since_ms: waitingSinceMs(step),
    });
  }
  return gates;
}

function outcomeFromStatus(status) {
  if (status === AGY_STEP_STATUS_ERROR) return 'denied';
  if (status === AGY_STEP_STATUS_CANCELED) return 'cancelled';
  if (status === AGY_STEP_STATUS_RUNNING || status === AGY_STEP_STATUS_DONE || status === AGY_STEP_STATUS_GENERATING) {
    return 'approved';
  }
  return '';
}

/**
 * How a gate that is no longer waiting ended.
 *   episode: { kind: 'site'|'setup', subtrajectory_id, sub_index }
 *   decoded: the parent's decoded payload now, or null when it could not be read
 *   parent:  { present, status } of the parent row now
 * A site gate's sub-step decides by the status it settles at after its last WAITING (9), the last
 * transition of the answer's own burst (AGY_BROWSER_GATE_ANSWER_BURST_MS): 7 denied (live probe: Deny
 * took the sub-step 9 → 7; H26 ide-11: 9 → 2 → 7 within 1 ms), 6 cancelled (discovery: Stop took it
 * 9 → 6), 2, 3 or 8 approved; `user_rejected` is a deny. A sub-step still at 9 under an ended parent is cancelled.
 * A gate whose sub-step or row is gone, or that sits in a superseded turn, is `superseded`; a
 * superseded turn needs no payload, so an unreadable one closes as `superseded` too (R36-2).
 * @returns {{resolution: string, approved: boolean, sub_step_status: number|null}}
 */
function agyBrowserGateOutcome(episode, decoded, parent = {}) {
  const parentStatus = Number.isInteger(parent.status) ? parent.status : null;
  const parentEnded = parentStatus != null && AGY_TERMINAL_STEP_STATUSES.has(parentStatus);
  const done = (resolution, subStatus = null) => ({ resolution, approved: resolution === 'approved', sub_step_status: subStatus });
  if (!parent.present) return done('superseded');
  if (episode.kind === 'setup') {
    if (parentStatus === AGY_STEP_STATUS_WAITING) return done(parent.superseded ? 'superseded' : '');
    return done(outcomeFromStatus(parentStatus) || 'ended', parentStatus);
  }
  if (!decoded) {
    if (parentStatus === AGY_STEP_STATUS_CANCELED) return done('cancelled');
    if (parentEnded) return done('ended');
    return done(parent.superseded ? 'superseded' : '');
  }
  if (decoded.subtrajectory_id !== episode.subtrajectory_id) return done('superseded');
  const step = decoded.sub_steps[episode.sub_index];
  if (!step) return done('superseded');
  if (step.status === AGY_STEP_STATUS_WAITING) {
    if (parentEnded) return done('cancelled', step.status);
    return done(parent.superseded ? 'superseded' : '', step.status);
  }
  if (step.user_rejected) return done('denied', step.status);
  const lastWait = step.transitions.map((t) => t.status).lastIndexOf(AGY_STEP_STATUS_WAITING);
  const after = lastWait >= 0 ? step.transitions.slice(lastWait + 1) : [];
  // The answer is the status the sub-step settles at after its last WAITING: the last transition of the
  // burst that the answer writes. IDE 2.5.5 writes a Deny as 9 → 2 → 7 one millisecond apart (H26 ide-11,
  // error "user did not add URL to allowlist."); an approved action runs well beyond the burst before
  // its next status, so a later failure stays an approval.
  let settled = after[0] || null;
  if (settled && Number.isFinite(settled.at_ms)) {
    for (const t of after.slice(1)) {
      if (!Number.isFinite(t.at_ms) || t.at_ms - after[0].at_ms > AGY_BROWSER_GATE_ANSWER_BURST_MS) break;
      settled = t;
    }
  }
  const fromHistory = settled ? outcomeFromStatus(settled.status) : '';
  return done(fromHistory || outcomeFromStatus(step.status) || 'ended', step.status);
}

module.exports = {
  AGY_BROWSER_SUBAGENT_STEP_TYPE,
  AGY_USER_INPUT_STEP_TYPE,
  AGY_STEP_STATUS_WAITING,
  AGY_TERMINAL_STEP_STATUSES,
  AGY_BROWSER_GATE_MAX_PAYLOAD_BYTES,
  AGY_BROWSER_GATE_READ_BYTES_PER_SECOND,
  AGY_BROWSER_GATE_BUSY_REREAD_MS,
  AGY_BROWSER_GATE_POLL_READ_BUDGET_BYTES,
  INTERACTION_CASES,
  agyBrowserUrlHost,
  decodeAgyBrowserSubagentStep,
  agyBrowserSubagentWaitingGates,
  agyBrowserGateOutcome,
};
