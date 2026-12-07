'use strict';

// Scoped native AX witness for one Cloud Cowork one-shot self-wakeup. The
// assistant's schedule report is never promoted to a provider trigger-ID or
// latency claim. A separate native Upcoming control and a later native
// Read-notifications card with its system origin corroborate the lifecycle.
const crypto = require('node:crypto');

const PROVIDER = 'claude_cloud_cowork';
const SURFACE = 'claude-cloud-cowork';
const SCENARIO = 'native-self-wakeup-cowork';
const MECHANISM = 'self-wakeup';
const MODEL = 'Sonnet 5 Low';
const PROMPT = 'P25-COWORK-SELF-WAKEUP-ONE-SHOT';
const DELIVERY = 'P25-COWORK-SELF-WAKEUP-DELIVERY: respond once with '
  + 'P25-COWORK-SELF-WAKEUP-FIRED; do not use files, commands, or other action tools.';
const FIRED = 'P25-COWORK-SELF-WAKEUP-FIRED';
const SHA = /^[a-f0-9]{64}$/;
const SESSION = /^cse_[A-Za-z0-9]{1,160}$/;
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const fail = reason => { throw new Error(`Cloud Cowork self-wakeup capture refusal: ${reason}`); };
const exactKeys = (value, expected) => value && typeof value === 'object'
  && !Array.isArray(value) && Object.keys(value).sort().join('|')
    === expected.slice().sort().join('|');
const count = (rows, role, field, value) => rows.filter(row => row?.role === role
  && row[field] === value).length;

function validateOptions(options) {
  if (!SESSION.test(options?.sessionId || '')
    || options.promptMarker !== PROMPT || options.model !== MODEL
    || options.userOrdinal !== 6 || options.assistantOrdinal !== 7) {
    fail('exact Cowork task, Manual Sonnet route and numbered turn required');
  }
}

function ownedRows(rows, options, allowOffscreen = false) {
  validateOptions(options);
  if (!Array.isArray(rows)) fail('native AX rows required');
  const pages = rows.filter(row => row?.role === 'AXWebArea'
    && /^https:\/\/claude\.ai\//.test(String(row.url || '')));
  const exactPage = `https://claude.ai/cowork/${options.sessionId}`;
  if (pages.length !== 1 || pages[0].url !== exactPage) {
    if (allowOffscreen && pages.length <= 1) return null;
    fail('exact Cowork task source absent or ambiguous');
  }
  const manual = count(rows, 'AXPopUpButton', 'title', 'Manual');
  const model = count(rows, 'AXPopUpButton', 'description', `Model: ${MODEL}`);
  const otherModel = rows.some(row => row?.role === 'AXPopUpButton'
    && /^Model: /.test(String(row.description || ''))
    && row.description !== `Model: ${MODEL}`);
  if (otherModel || manual > 1 || model > 1) {
    fail('Manual or Sonnet 5 Low route changed');
  }
  if (manual !== 1 || model !== 1) {
    if (allowOffscreen) return null; // Native control loading after tab switch.
    fail('Manual or Sonnet 5 Low route not visible');
  }
  const userHeading = rows.filter(row => row?.role === 'AXHeading'
    && row.title === `You said: ${PROMPT}.`);
  if (!userHeading.length && allowOffscreen) return null;
  if (userHeading.length !== 1) fail('owned user heading absent or ambiguous');
  const userIndex = rows.indexOf(userHeading[0]);
  if (rows.slice(userIndex + 1).some(row => row?.role === 'AXHeading'
    && String(row.title || '').startsWith('You said:'))) {
    fail('newer user turn intruded');
  }
  const userGroup = rows.findIndex((row, index) => index < userIndex
    && row?.role === 'AXGroup'
    && [ `Message ${options.userOrdinal} of 7`,
      'Currently streaming message' ].includes(row.description));
  if (userGroup < 0) fail('numbered user turn detached');
  const assistantGroup = rows.findIndex((row, index) => index > userIndex
    && row?.role === 'AXGroup'
    && row.description === `Message ${options.assistantOrdinal} of 7`);
  if (assistantGroup >= 0 && rows.slice(assistantGroup + 1).some(row =>
    row?.role === 'AXGroup' && /^Message [89] of/.test(row.description || ''))) {
    fail('later numbered assistant or user turn intruded');
  }
  const composer = rows.findIndex((row, index) => index > userIndex
    && row?.role === 'AXTextArea'
    && row.description === 'Write your prompt to Claude');
  const end = composer < 0 ? rows.length : composer;
  const promptRows = rows.slice(userIndex + 1, assistantGroup < 0 ? end : assistantGroup);
  if (count(promptRows, 'AXStaticText', 'value_preview',
    `You said: ${PROMPT}.`) !== 1
    || !promptRows.some(row => row?.role === 'AXStaticText'
      && String(row.value_preview || '').startsWith(`${PROMPT}. In this exact disposable`)
      && String(row.value_preview || '').includes(DELIVERY))) {
    fail('owned prompt content or delivery marker missing');
  }
  const assistantStart = assistantGroup >= 0 ? assistantGroup : userIndex;
  if (assistantStart < 0 || assistantStart >= end) fail('assistant turn source absent');
  const assistant = rows.slice(assistantStart + 1, end);
  return { rows, assistant, numbered: assistantGroup >= 0 };
}

function parseFrame(frame, options) {
  if (!Number.isSafeInteger(frame?.poll_index)
    || !Number.isSafeInteger(frame?.t_ms) || !Array.isArray(frame?.rows)) {
    fail('indexed native AX poll required');
  }
  const base = { poll_index: frame.poll_index, t_ms: frame.t_ms,
    ax_sha256: hash(JSON.stringify(frame.rows)) };
  const owned = ownedRows(frame.rows, options, true);
  if (!owned) return { ...base, source_available: false,
    schedule_card: false, upcoming_one: false, numbered: false,
    terminal: false, response_active: false, read_card: false,
    fired_marker: false };
  const { rows, assistant, numbered } = owned;
  const schedule = count(assistant, 'AXButton', 'title', 'Scheduled a message');
  const upcoming = count(rows, 'AXButton', 'title', 'Upcoming 1');
  const read = count(assistant, 'AXButton', 'title', 'Used a tool')
    + count(assistant, 'AXButton', 'title', 'Read notifications');
  const fired = count(assistant, 'AXStaticText', 'value_preview', FIRED);
  const streaming = count(rows, 'AXGroup', 'description', 'Currently streaming message');
  const stop = count(rows, 'AXButton', 'description', 'Stop response');
  const responding = count(rows, 'AXStaticText', 'value_preview', 'Claude is responding');
  const finished = count(rows, 'AXStaticText', 'value_preview', 'Claude finished the response');
  const response = count(assistant, 'AXHeading', 'title', 'Claude responded: Scheduled successfully.');
  if ([schedule, upcoming, read, fired, streaming, stop, responding, finished, response]
    .some(value => value > 1)
    || read && !schedule || fired && !read
    || numbered && response !== 1 || !numbered && response && !read
    || streaming && (!stop || !responding || finished)
    || !streaming && (stop || responding)
    || fired && (!numbered || finished !== 1)) {
    fail('native card, response control or fired-marker ownership ambiguous');
  }
  const active = streaming === 1;
  return { ...base, source_available: true,
    schedule_card: schedule === 1, upcoming_one: upcoming === 1,
    numbered, terminal: numbered && !active,
    response_active: active, read_card: read === 1,
    fired_marker: fired === 1 };
}

function parseScheduledRows(rows, options) {
  const owned = ownedRows(rows, options);
  if (!owned.numbered || count(owned.assistant, 'AXButton', 'title',
    'Scheduled a message') !== 1
    || count(rows, 'AXButton', 'title', 'Upcoming 1') !== 1
    || count(owned.assistant, 'AXStaticText', 'value_preview',
      'Scheduled a message') !== 1) {
    fail('native one-shot schedule and Upcoming 1 snapshot required');
  }
  const report = owned.assistant.filter(row => row?.role === 'AXStaticText'
    && /^Scheduled successfully\. Native tool result: fire_at /.test(row.value_preview || ''));
  const match = /^Scheduled successfully\. Native tool result: fire_at (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ) \(now (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)\), trigger_id (trig_[A-Za-z0-9]+) — a one-shot reminder targeting this same session, ~1 minute out\.$/
    .exec(report[0]?.value_preview || '');
  if (report.length !== 1 || !match
    || !Number.isFinite(Date.parse(match[1]))
    || !Number.isFinite(Date.parse(match[2]))
    || Date.parse(match[1]) <= Date.parse(match[2])) {
    fail('assistant schedule report inconsistent with native Upcoming card');
  }
  return { native_upcoming_one: true, reported_trigger_id: match[3],
    reported_fire_at_ms: Date.parse(match[1]) };
}

function parseFiredRows(rows, options, reportedTriggerId) {
  const owned = ownedRows(rows, options);
  if (!owned.numbered || count(owned.assistant, 'AXButton', 'title',
    'Scheduled a message') !== 1
    || count(owned.assistant, 'AXButton', 'title', 'Read notifications') !== 1
    || count(owned.assistant, 'AXStaticText', 'value_preview', FIRED) !== 1) {
    fail('same numbered turn, native Read notifications card and fired response required');
  }
  const card = owned.assistant.findIndex(row => row?.role === 'AXButton'
    && row.title === 'Read notifications');
  const marker = owned.assistant.findIndex(row => row?.role === 'AXStaticText'
    && row.value_preview === FIRED);
  const response = owned.assistant.findIndex((row, index) => index > card
    && row?.role === 'AXStaticText' && row.value_preview === 'Response');
  if (response < 0 || marker <= response) fail('native notification response detached');
  const parts = owned.assistant.slice(response + 1, marker)
    .filter(row => row?.role === 'AXStaticText')
    .map(row => row.value_preview || '');
  const body = parts.join('');
  const header = 'Exactly 1 notification was queued for this session, listed oldest first.';
  const delimiters = [...body.matchAll(/--- Notification \d+ of \d+ · id:/g)];
  const origin = /--- Notification 1 of 1 · id: [0-9a-f-]{36} · origin: scheduled trigger \(a check-in you or your owner scheduled\) · queued at: (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ) ---/g;
  const matches = [...body.matchAll(origin)];
  const trigger = /\(trigger_id: (trig_[A-Za-z0-9]+)\)\.<\/system-reminder>/g;
  const triggers = [...body.matchAll(trigger)];
  if (!body.startsWith('[SYSTEM NOTIFICATION - NOT USER INPUT]')
    || !body.includes(header) || delimiters.length !== 1 || matches.length !== 1
    || triggers.length !== 1 || triggers[0][1] !== reportedTriggerId
    || !body.includes(DELIVERY)
    || !body.endsWith('0 notifications remain queued.')
    || !Number.isFinite(Date.parse(matches[0][1]))
    || body.indexOf(header) > matches[0].index
    || body.indexOf(DELIVERY) < matches[0].index
    || body.indexOf('0 notifications remain queued.') < body.indexOf(DELIVERY)) {
    fail('native system notification count, origin, body or trigger join invalid');
  }
  return { origin: 'scheduled_trigger', queued_at_ms: Date.parse(matches[0][1]),
    notification_count: 1, remaining_count: 0,
    assistant_fired: true, reported_trigger_match: true };
}

function reduceTrace(trace, notification) {
  if (!Array.isArray(trace) || trace.length < 30) fail('native poll lifecycle too short');
  let previous = null;
  let firstSchedule = null, firstUpcoming = null, firstTerminal = null;
  let firstRead = null, firstFired = null, unavailable = 0;
  let afterTerminalAvailable = 0, reopened = false, offscreenAfterTerminal = false;
  for (const row of trace) {
    if (!exactKeys(row, ['poll_index', 't_ms', 'ax_sha256', 'source_available',
      'schedule_card', 'upcoming_one', 'numbered', 'terminal',
      'response_active', 'read_card', 'fired_marker'])
      || !Number.isSafeInteger(row.poll_index) || !Number.isSafeInteger(row.t_ms)
      || !SHA.test(row.ax_sha256 || '')
      || ['source_available', 'schedule_card', 'upcoming_one', 'numbered',
        'terminal', 'response_active', 'read_card', 'fired_marker']
        .some(key => typeof row[key] !== 'boolean')) {
      fail('compact AX trace malformed');
    }
    if (previous && (row.poll_index !== previous.poll_index + 1
      || row.t_ms <= previous.t_ms || row.t_ms - previous.t_ms > 5000)) {
      fail('native poll cadence or index broken');
    }
    if (!row.source_available) {
      if (['schedule_card', 'upcoming_one', 'numbered', 'terminal',
        'response_active', 'read_card', 'fired_marker'].some(key => row[key])) {
        fail('offscreen source created a native event');
      }
      if (firstTerminal && !firstFired) offscreenAfterTerminal = true;
      unavailable++;
      previous = row;
      continue;
    }
    if (row.terminal && (!row.numbered || row.response_active)
      || row.read_card && !row.schedule_card
      || row.fired_marker && (!row.read_card || !row.terminal)
      || firstFired && (!row.fired_marker || !row.terminal)
      || firstRead && !row.read_card
      || firstSchedule && !row.schedule_card) {
      fail('native schedule, read, response or fired state regressed');
    }
    if (row.schedule_card && !firstSchedule) firstSchedule = row;
    if (row.upcoming_one && !firstUpcoming) firstUpcoming = row;
    if (row.terminal && !firstTerminal) {
      if (!firstSchedule || !firstUpcoming || row.read_card || row.fired_marker) {
        fail('parent settled before the native one-shot schedule');
      }
      firstTerminal = row;
    }
    if (firstTerminal && !row.read_card && !row.fired_marker) {
      if (row.response_active || !row.terminal) {
        fail('parent response reopened before native notification');
      }
      afterTerminalAvailable++;
    }
    if (row.read_card && !firstRead) {
      if (!firstTerminal || row.t_ms - firstTerminal.t_ms < 30000) {
        fail('native wake occurred without a settled wait');
      }
      firstRead = row;
      reopened = row.response_active;
    }
    if (row.fired_marker && !firstFired) {
      if (!firstRead || row.t_ms <= firstRead.t_ms) {
        fail('fired marker preceded native notification read');
      }
      firstFired = row;
    }
    previous = row;
  }
  if (!firstSchedule || !firstUpcoming || !firstTerminal || !firstRead || !firstFired
    || afterTerminalAvailable < 20 || !offscreenAfterTerminal || unavailable < 10
    || !reopened || !exactKeys(notification,
      ['origin', 'queued_at_ms', 'notification_count', 'remaining_count',
        'assistant_fired', 'reported_trigger_match'])
    || notification.origin !== 'scheduled_trigger'
    || notification.notification_count !== 1 || notification.remaining_count !== 0
    || notification.assistant_fired !== true || notification.reported_trigger_match !== true
    || !Number.isSafeInteger(notification.queued_at_ms)
    || notification.queued_at_ms < firstTerminal.t_ms + 30000
    || notification.queued_at_ms > firstRead.t_ms) {
    fail('one-shot native wake lifecycle incomplete');
  }
  return [
    ['native_schedule_card', firstSchedule.t_ms, 'native_ax_poll'],
    ['native_upcoming_one', firstUpcoming.t_ms, 'native_ax_poll'],
    ['native_parent_numbered', firstTerminal.t_ms, 'native_ax_poll'],
    ['native_scheduled_trigger_queued', notification.queued_at_ms,
      'native_system_notification'],
    ['native_notification_read', firstRead.t_ms, 'native_ax_poll'],
    ['native_assistant_wake_response', firstFired.t_ms, 'native_ax_poll'],
  ].map(([type, t_ms, source]) => ({ type, t_ms, source }));
}

function replayCloudCoworkWakeupCapture(recording) {
  const failures = [];
  let events = [];
  try {
    if (!exactKeys(recording, ['version', 'capture_contract', 'provider',
      'bank_provider', 'scenario', 'mechanism', 'source', 'execution_mode',
      'recorded_at', 'privacy', 'model', 'model_source', 'raw_trace_sha256',
      'watch_link', 'cua_send', 'ax_lifecycle', 'poll_count', 'native_schedule',
      'native_notification', 'runtime_events', 'observation_semantics',
      'served_event_feed', 'provider_trigger_id', 'wakeup_latency_claim'])
      || recording.version !== 1 || recording.capture_contract !== 1
      || recording.provider !== PROVIDER || recording.bank_provider !== SURFACE
      || recording.scenario !== SCENARIO || recording.mechanism !== MECHANISM
      || recording.source !== 'local' || recording.execution_mode !== 'cloud'
      || !['private_compact', 'sanitized_compact'].includes(recording.privacy)
      || recording.model !== MODEL || recording.model_source !== 'native_ax_popup'
      || recording.observation_semantics !== 'native_ax_poll_with_offscreen_gap_and_system_notification'
      || recording.served_event_feed !== false || recording.provider_trigger_id !== null
      || recording.wakeup_latency_claim !== 'none'
      || !exactKeys(recording.raw_trace_sha256, ['poll', 'scheduled', 'fired'])
      || Object.values(recording.raw_trace_sha256).some(value => !SHA.test(value || ''))
      || !exactKeys(recording.watch_link, ['provider', 'surface', 'source',
        'execution_mode', 'session_id', 'native_turn_id'])
      || recording.watch_link.provider !== PROVIDER
      || recording.watch_link.surface !== 'cowork'
      || recording.watch_link.source !== 'local'
      || recording.watch_link.execution_mode !== 'cloud'
      || !(recording.privacy === 'private_compact'
        ? SESSION.test(recording.watch_link.session_id || '')
          && recording.watch_link.native_turn_id
            === `ax-cowork:${recording.watch_link.session_id}:6`
        : /^cse_[a-f0-9]{24}$/.test(recording.watch_link.session_id || '')
          && /^ax-cowork-turn:[a-f0-9]{32}$/.test(
            recording.watch_link.native_turn_id || ''))
      || !exactKeys(recording.cua_send, ['source', 'semantics', 't_ms', 'session_id'])
      || recording.cua_send.source !== 'native_cua'
      || recording.cua_send.semantics !== 'native_send_click'
      || recording.cua_send.session_id !== recording.watch_link.session_id
      || !Number.isSafeInteger(recording.cua_send.t_ms)
      || !Array.isArray(recording.ax_lifecycle)
      || recording.poll_count !== recording.ax_lifecycle.length
      || recording.ax_lifecycle[0]?.t_ms < recording.cua_send.t_ms
      || recording.ax_lifecycle[0]?.t_ms - recording.cua_send.t_ms > 10000
      || !exactKeys(recording.native_schedule,
        ['native_upcoming_one', 'assistant_report_consistent'])
      || recording.native_schedule.native_upcoming_one !== true
      || recording.native_schedule.assistant_report_consistent !== true) {
      fail('capture contract or exact task malformed');
    }
    if (recording.privacy === 'private_compact') {
      if (!Number.isFinite(Date.parse(recording.recorded_at || ''))
        || Math.abs(Date.parse(recording.recorded_at) - recording.cua_send.t_ms)
          > 60000) fail('private turn timestamp malformed');
    } else if (!/^\d{4}-\d\d-\d\d$/.test(recording.recorded_at || '')
      || recording.cua_send.t_ms !== 0
      || recording.ax_lifecycle[0]?.poll_index !== 0
      || recording.ax_lifecycle[0]?.t_ms > 10000) {
      fail('sanitized capture retains absolute clock or poll index');
    }
    events = reduceTrace(recording.ax_lifecycle, recording.native_notification);
    if (JSON.stringify(events) !== JSON.stringify(recording.runtime_events)) {
      fail('stored native events differ from replay');
    }
  } catch (error) { failures.push(String(error.message || error)); }
  return { pass: failures.length === 0, failures, events,
    limits: { served_event_feed: false, provider_trigger_id_verified: false,
      wakeup_latency: 'unmeasured',
      source: 'Cloud Cowork task temporarily offscreen during one-shot wait',
      hold_policy: 'capture only; no served wake/rearm or clear timing certified' } };
}

function buildCloudCoworkWakeupCapture({ frames, scheduledRows, firedRows,
  options, rawTraceSha256, sendAtMs } = {}) {
  validateOptions(options);
  if (!Array.isArray(frames) || frames.length < 30
    || !Number.isSafeInteger(sendAtMs) || sendAtMs <= 0
    || !exactKeys(rawTraceSha256, ['poll', 'scheduled', 'fired'])
    || Object.values(rawTraceSha256).some(value => !SHA.test(value || ''))
    || !Array.isArray(scheduledRows) || !Array.isArray(firedRows)) {
    fail('private raw polls, native snapshots, digests and send click required');
  }
  const schedule = parseScheduledRows(scheduledRows, options);
  const notification = parseFiredRows(firedRows, options, schedule.reported_trigger_id);
  const trace = frames.map(frame => parseFrame(frame, options));
  const recording = { version: 1, capture_contract: 1,
    provider: PROVIDER, bank_provider: SURFACE, scenario: SCENARIO,
    mechanism: MECHANISM, source: 'local', execution_mode: 'cloud',
    recorded_at: new Date(sendAtMs).toISOString(), privacy: 'private_compact',
    model: MODEL, model_source: 'native_ax_popup', raw_trace_sha256: rawTraceSha256,
    watch_link: { provider: PROVIDER, surface: 'cowork', source: 'local',
      execution_mode: 'cloud', session_id: options.sessionId,
      native_turn_id: `ax-cowork:${options.sessionId}:6` },
    cua_send: { source: 'native_cua', semantics: 'native_send_click',
      t_ms: sendAtMs, session_id: options.sessionId },
    ax_lifecycle: trace, poll_count: trace.length,
    native_schedule: { native_upcoming_one: schedule.native_upcoming_one,
      assistant_report_consistent: true },
    native_notification: notification,
    runtime_events: reduceTrace(trace, notification),
    observation_semantics: 'native_ax_poll_with_offscreen_gap_and_system_notification',
    served_event_feed: false, provider_trigger_id: null,
    wakeup_latency_claim: 'none' };
  const verdict = replayCloudCoworkWakeupCapture(recording);
  if (!verdict.pass) fail(verdict.failures.join('; '));
  return recording;
}

function sanitizeCloudCoworkWakeupCapture(recording) {
  const verdict = replayCloudCoworkWakeupCapture(recording);
  if (!verdict.pass || recording.privacy !== 'private_compact') {
    fail(`private capture invalid: ${verdict.failures.join('; ')}`);
  }
  const key = crypto.randomBytes(32);
  const alias = (kind, value, chars) => crypto.createHmac('sha256', key)
    .update(`${kind}\0${value}`).digest('hex').slice(0, chars);
  const origin = recording.cua_send.t_ms;
  const firstIndex = recording.ax_lifecycle[0].poll_index;
  const link = recording.watch_link;
  const trace = recording.ax_lifecycle.map(row => ({ ...row,
    poll_index: row.poll_index - firstIndex,
    t_ms: row.t_ms - origin,
    ax_sha256: alias('ax', row.ax_sha256, 64) }));
  const notification = { ...recording.native_notification,
    queued_at_ms: recording.native_notification.queued_at_ms - origin };
  const session = `cse_${alias('session', link.session_id, 24)}`;
  const result = { ...recording,
    recorded_at: recording.recorded_at.slice(0, 10), privacy: 'sanitized_compact',
    raw_trace_sha256: Object.fromEntries(Object.entries(recording.raw_trace_sha256)
      .map(([kind, value]) => [kind, alias(`raw-${kind}`, value, 64)])),
    watch_link: { ...link, session_id: session,
      native_turn_id: `ax-cowork-turn:${alias('turn', link.native_turn_id, 32)}` },
    cua_send: { ...recording.cua_send, t_ms: 0, session_id: session },
    ax_lifecycle: trace, native_notification: notification,
    runtime_events: reduceTrace(trace, notification) };
  const publicVerdict = replayCloudCoworkWakeupCapture(result);
  if (!publicVerdict.pass) fail(`sanitized replay: ${publicVerdict.failures.join('; ')}`);
  return result;
}

module.exports = { parseFrame, parseScheduledRows, parseFiredRows,
  buildCloudCoworkWakeupCapture, sanitizeCloudCoworkWakeupCapture,
  replayCloudCoworkWakeupCapture };
