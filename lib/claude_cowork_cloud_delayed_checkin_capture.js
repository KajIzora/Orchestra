'use strict';

// Capture-only card/notification observation. The Read result and Monitor
// request/result are unavailable; assistant reports never become output proof.
const crypto = require('node:crypto');
const PROVIDER = 'claude_cloud_cowork';
const SURFACE = 'claude-cloud-cowork';
const SCENARIO = 'native-delayed-checkin-cowork';
const MODEL = 'Sonnet 5 Low';
const PROMPT = 'P25-COWORK-DELAYED-CHECKIN-START';
const FILE = 'p25-cowork-checkin-ready.txt';
const DONE = 'P25-COWORK-DELAYED-CHECKIN-DONE';
const DELIVERY = 'P25-COWORK-DELAYED-CHECKIN-WAKE: use native Read on '
  + `/tmp/${FILE}, verify P25-COWORK-CHECKIN-READY, and reply ${DONE}; do not start a new command.`;
const COMPLETION_REPORT = 'The Monitor command has completed (P25-COWORK-CHECKIN-COMMAND-DONE), '
  + 'so the file write should be in place. Waiting for the scheduled trigger to fire before reading it, as instructed.';
const SHA = /^[a-f0-9]{64}$/;
const SESSION = /^cse_[A-Za-z0-9]{1,160}$/;
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const shape = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('|') === keys.slice().sort().join('|');
const fail = reason => { throw new Error(`Cloud Cowork delayed check-in capture refusal: ${reason}`); };
const count = (rows, role, field, value) => rows.filter(row => row?.role === role && row[field] === value).length;
const report = options => `Monitor task ID: ${options.reportedMonitorTaskId} (finite command, timeout 55s)`;
function validateOptions(options) {
  if (!SESSION.test(options?.sessionId || '') || options.model !== MODEL
    || options.promptMarker !== PROMPT || options.userOrdinal !== 10 || options.assistantOrdinal !== 11
    || !/^[a-z0-9]{6,32}$/.test(options.reportedMonitorTaskId || '')
    || !/^trig_[A-Za-z0-9]{8,80}$/.test(options.reportedTriggerId || ''))
    fail('exact Manual/Sonnet Cowork task and owned turn context required');
}
function owned(rows, options) {
  validateOptions(options);
  if (!Array.isArray(rows)) fail('native AX rows required');
  const pages = rows.filter(row => row?.role === 'AXWebArea' && /^https:\/\/claude\.ai\//.test(row.url || ''));
  if (pages.length !== 1 || pages[0].url !== `https://claude.ai/cowork/${options.sessionId}`
    || count(rows, 'AXPopUpButton', 'title', 'Manual') !== 1
    || count(rows, 'AXPopUpButton', 'description', `Model: ${MODEL}`) !== 1
    || rows.some(row => row?.role === 'AXPopUpButton' && /^Model: /.test(row.description || '')
      && row.description !== `Model: ${MODEL}`)) fail('source absent, foreign task or route drift');
  const users = rows.flatMap((row, index) => row?.role === 'AXHeading'
    && row.title === `You said: ${PROMPT}.` ? [index] : []);
  if (users.length !== 1) fail('owned prompt missing or ambiguous');
  const start = users[0];
  if (rows.slice(start + 1).some(row => row?.role === 'AXHeading' && /^You said:/.test(row.title || '')))
    fail('newer user turn appeared');
  const groups = rows.flatMap((row, index) => row?.role === 'AXGroup'
    && (/^Message \d+ of \d+$/.test(row.description || '') || row.description === 'Currently streaming message')
    ? [{ index, description: row.description }] : []);
  const userGroup = groups.filter(group => group.index < start).at(-1);
  if (!userGroup || !['Message 10 of 11', 'Currently streaming message'].includes(userGroup.description)
    || groups.some(group => /^Message (?:1[2-9]|[2-9]\d|\d{3,}) of/.test(group.description)))
    fail('owned numbered turn detached or changed');
  const end = rows.findIndex((row, index) => index > start && row?.role === 'AXTextArea'
    && row.description === 'Write your prompt to Claude');
  if (end < 0) fail('owned composer boundary missing');
  const assistantGroups = groups.filter(group => group.index > start && group.index < end);
  if (assistantGroups.length > 1 || assistantGroups.some(group =>
    !['Message 11 of 11', 'Currently streaming message'].includes(group.description)))
    fail('assistant source ambiguous');
  const assistantStart = assistantGroups[0]?.index ?? end;
  const prompt = rows.slice(start + 1, assistantStart);
  if (count(prompt, 'AXStaticText', 'value_preview', `You said: ${PROMPT}.`) !== 1
    || !prompt.some(row => row?.role === 'AXStaticText' && (row.value_preview || '').startsWith(`${PROMPT}. In this exact disposable`)
      && row.value_preview.includes('use native Monitor') && row.value_preview.includes(DELIVERY)))
    fail('owned prompt content missing');
  return { rows, assistant: rows.slice(assistantStart + 1, end),
    numbered: assistantGroups[0]?.description === 'Message 11 of 11' };
}

const BOOLS = ['monitor_card', 'send_card', 'upcoming_one', 'numbered', 'terminal', 'response_active',
  'completion_report', 'trigger_report', 'file_read_summary', 'checkin_report', 'exact_file_card', 'notification_payload'];
function observe(frame, options) {
  const { rows, assistant, numbered } = owned(frame.rows, options);
  const terminal = numbered && count(rows, 'AXStaticText', 'value_preview', 'Claude finished the response') === 1;
  const active = rows.some(row => row?.role === 'AXGroup' && row.description === 'Currently streaming message'
    || row?.role === 'AXButton' && row.description === 'Stop response'
    || row?.role === 'AXStaticText' && row.value_preview === 'Claude is responding');
  if (terminal && active || numbered && count(assistant, 'AXHeading', 'title', `Claude responded: ${report(options)}`) !== 1)
    fail('ambiguous native assistant controls');
  for (const title of ['Monitor', 'Send later', 'Read a file, used a tool', `Read ${FILE}`, 'Read notifications'])
    if (count(assistant, 'AXButton', 'title', title) > 1) fail('ambiguous native tool card');
  if (assistant.some(row => row?.role === 'AXButton' && /^Read .+\.txt$/.test(row.title || '')
    && row.title !== `Read ${FILE}`)) fail('foreign native file Read card');
  const text = assistant.filter(row => row?.role === 'AXStaticText').map(row => row.value_preview || '').join('');
  return { poll_index: frame.poll_index, t_ms: frame.t_ms, ax_sha256: hash(JSON.stringify(frame.rows)),
    monitor_card: count(assistant, 'AXButton', 'title', 'Monitor') === 1,
    send_card: count(assistant, 'AXButton', 'title', 'Send later') === 1,
    upcoming_one: count(rows, 'AXButton', 'title', 'Upcoming 1') === 1,
    numbered, terminal, response_active: active,
    completion_report: count(assistant, 'AXStaticText', 'value_preview', COMPLETION_REPORT) === 1,
    trigger_report: text.includes(`Scheduled trigger: ${options.reportedTriggerId}, fires `),
    file_read_summary: count(assistant, 'AXButton', 'title', 'Read a file, used a tool') === 1,
    checkin_report: count(assistant, 'AXStaticText', 'value_preview', DONE) === 1,
    exact_file_card: count(assistant, 'AXButton', 'title', `Read ${FILE}`) === 1,
    notification_payload: text.includes('[SYSTEM NOTIFICATION - NOT USER INPUT]') };
}
function scheduleEvidence(rows, options) {
  const context = owned(rows, options);
  if (!context.numbered || count(rows, 'AXButton', 'title', 'Upcoming 1') !== 1
    || count(context.assistant, 'AXButton', 'title', 'Managed scheduled tasks, used a tool') !== 1
    || count(context.assistant, 'AXStaticText', 'value_preview', report(options)) !== 1)
    fail('native Upcoming and numbered schedule snapshot missing');
  const reports = context.assistant.filter(row => row?.role === 'AXStaticText'
    && (row.value_preview || '').startsWith('Scheduled trigger: '));
  const match = /^Scheduled trigger: (trig_[A-Za-z0-9]+), fires (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)$/.exec(reports[0]?.value_preview || '');
  if (reports.length !== 1 || !match || match[1] !== options.reportedTriggerId || !Number.isFinite(Date.parse(match[2])))
    fail('assistant schedule report does not join native snapshot');
  return Date.parse(match[2]);
}
function notificationEvidence(rows, options) {
  const { assistant, numbered } = owned(rows, options);
  const card = assistant.findIndex(row => row?.role === 'AXButton' && row.title === 'Read notifications');
  const file = assistant.findIndex(row => row?.role === 'AXButton' && row.title === `Read ${FILE}`);
  if (!numbered || card < 0 || file <= card
    || count(assistant, 'AXButton', 'title', 'Read notifications') !== 1
    || count(assistant, 'AXButton', 'title', `Read ${FILE}`) !== 1
    || count(assistant, 'AXStaticText', 'value_preview', DONE) !== 1)
    fail('native notification/file card or assistant check-in missing');
  const segment = assistant.slice(card + 1, file);
  const response = segment.findIndex(row => row?.role === 'AXStaticText' && row.value_preview === 'Response');
  if (response < 0 || count(segment, 'AXStaticText', 'value_preview', 'Response') !== 1)
    fail('native notification Response boundary missing');
  const body = segment.slice(response + 1).filter(row => row?.role === 'AXStaticText').map(row => row.value_preview || '').join('');
  const headers = [...body.matchAll(/--- Notification \d+ of \d+ · id:/g)];
  const match = /--- Notification 1 of 1 · id: [0-9a-f-]{36} · origin: scheduled trigger \(the stored prompt of a routine or task on this account\) · queued at: (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ) ---\n/.exec(body);
  const countHeader = 'Exactly 1 notification was queued for this session, listed oldest first.';
  const triggers = [...body.matchAll(/\(trigger_id: (trig_[A-Za-z0-9]+)\)\.<\/system-reminder>/g)];
  if (!body.startsWith('[SYSTEM NOTIFICATION - NOT USER INPUT]') || headers.length !== 1 || !match
    || body.indexOf(countHeader) < 0 || body.indexOf(countHeader) > match.index
    || body.split(countHeader).length !== 2
    || body.slice(match.index + match[0].length).split('\n')[0] !== DELIVERY
    || triggers.length !== 1 || triggers[0][1] !== options.reportedTriggerId
    || !body.endsWith('0 notifications remain queued.') || !Number.isFinite(Date.parse(match[1])))
    fail('native notification count, origin, payload or exact trigger join invalid');
  return { origin: 'scheduled_trigger', queued_at_ms: Date.parse(match[1]),
    notification_count: 1, remaining_count: 0, reported_trigger_match: true,
    exact_file_card_observed: true, file_contents_verified: false };
}

function reduce(trace, notification) {
  if (!Array.isArray(trace) || trace.length < 80) fail('continuous native lifecycle required');
  let prior = null, monitor, send, upcoming, stable, read, done, file, payload;
  for (const row of trace) {
    if (!shape(row, ['poll_index', 't_ms', 'ax_sha256', ...BOOLS])
      || !Number.isSafeInteger(row.poll_index) || !Number.isSafeInteger(row.t_ms) || !SHA.test(row.ax_sha256 || '')
      || BOOLS.some(key => typeof row[key] !== 'boolean')
      || prior && (row.poll_index !== prior.poll_index + 1 || row.t_ms <= prior.t_ms || row.t_ms - prior.t_ms > 5000)
      || row.terminal && (!row.numbered || row.response_active)) fail('native indexed lifecycle or controls malformed');
    if (row.monitor_card && !monitor) monitor = row;
    if (row.send_card && !send) send = row;
    if (row.upcoming_one && !upcoming) upcoming = row;
    // Earlier settlement may reopen for the Monitor completion report. Only
    // this later settled report anchors the continuously quiet pre-check-in.
    if (!stable && row.completion_report && row.trigger_report && row.terminal) stable = row;
    if (row.file_read_summary && !read) read = row;
    if (stable && !read && !row.terminal) {
      // Native continuation can begin up to one poll before its Read summary.
      if (!row.response_active || row.t_ms - stable.t_ms < 60000
        || notification.queued_at_ms > row.t_ms || prior && !prior.terminal && prior.response_active)
        fail('pre-check-in settled interval interrupted');
    }
    if (row.checkin_report && row.terminal && !done) done = row;
    if (row.exact_file_card && !file) file = row;
    if (row.notification_payload && !payload) payload = row;
    if (row.file_read_summary && !stable || row.checkin_report && !read
      || row.exact_file_card && !row.file_read_summary || row.notification_payload && !row.exact_file_card)
      fail('read/check-in evidence order invalid');
    if (prior?.file_read_summary && !row.file_read_summary || prior?.checkin_report && !row.checkin_report
      || done && !row.terminal) fail('check-in evidence regressed');
    prior = row;
  }
  if (!monitor || !send || !upcoming || !stable || !read || !done || !file || !payload
    || !(monitor.t_ms < send.t_ms && send.t_ms <= upcoming.t_ms && upcoming.t_ms < stable.t_ms
      && stable.t_ms < notification.queued_at_ms && notification.queued_at_ms <= read.t_ms
      && read.t_ms < done.t_ms && done.t_ms <= file.t_ms && file.t_ms <= payload.t_ms)
    || notification.queued_at_ms - stable.t_ms < 60000 || !prior.terminal || !prior.checkin_report
    || !shape(notification, ['origin', 'queued_at_ms', 'notification_count', 'remaining_count',
      'reported_trigger_match', 'exact_file_card_observed', 'file_contents_verified'])
    || notification.origin !== 'scheduled_trigger' || !Number.isSafeInteger(notification.queued_at_ms)
    || notification.notification_count !== 1 || notification.remaining_count !== 0
    || notification.reported_trigger_match !== true || notification.exact_file_card_observed !== true
    || notification.file_contents_verified !== false) fail('scoped scheduled Read-card check-in incomplete');
  return [
    ['native_monitor_card_observed', monitor.t_ms], ['native_send_later_card_observed', send.t_ms],
    ['native_upcoming_one_observed', upcoming.t_ms], ['assistant_precheckin_report_settled', stable.t_ms],
    ['native_scheduled_trigger_queued', notification.queued_at_ms], ['native_file_read_summary_observed', read.t_ms],
    ['assistant_checkin_report_settled', done.t_ms], ['native_exact_file_card_observed', file.t_ms],
    ['native_notification_payload_observed', payload.t_ms],
  ].map(([type, t_ms]) => ({ type, t_ms, source: type === 'native_scheduled_trigger_queued'
    ? 'native_system_notification' : 'native_ax_poll_read' }));
}
const LIMITS = Object.freeze({ served_event_feed: false, served_child_feed: false, raw_stdout: false,
  raw_exit_status: false, native_file_contents_verified: false, exact_command_verified: false,
  provider_background_task_id: null, provider_trigger_id: null, latency_claim: 'none' });
const KEYS = ['version', 'capture_contract', 'provider', 'bank_provider', 'source', 'execution_mode', 'scenario',
  'mechanism', 'privacy', 'recorded_at', 'model', 'model_source', 'watch_link', 'raw_trace_sha256',
  'native_poll_bounds', 'ax_lifecycle', 'poll_count', 'native_notification', 'runtime_events',
  'observation_semantics', 'limits'];
function replayCloudCoworkDelayedCheckinCapture(recording) {
  try {
    if (!shape(recording, KEYS) || recording.version !== 1 || recording.capture_contract !== 1
      || recording.provider !== PROVIDER || recording.bank_provider !== SURFACE || recording.source !== 'local'
      || recording.execution_mode !== 'cloud' || recording.scenario !== SCENARIO || recording.mechanism !== 'delayed-checkin'
      || !['private_compact', 'sanitized_compact'].includes(recording.privacy)
      || recording.model !== MODEL || recording.model_source !== 'native_ax_popup'
      || recording.observation_semantics !== 'native_scheduled_notification_and_read_card_assistant_report'
      || !shape(recording.limits, Object.keys(LIMITS)) || Object.keys(LIMITS).some(key => recording.limits[key] !== LIMITS[key])
      || !shape(recording.raw_trace_sha256, ['poll', 'frames', 'scheduled', 'fired'])
      || Object.values(recording.raw_trace_sha256).some(value => !SHA.test(value || '')))
      fail('capture contract or unsupported claim');
    const link = recording.watch_link;
    if (!shape(link, ['kind', 'provider', 'surface', 'source', 'execution_mode', 'session_id', 'native_turn_id', 'turn_key'])
      || link.kind !== 'ide_agent' || link.provider !== PROVIDER || link.surface !== 'cowork'
      || link.source !== 'local' || link.execution_mode !== 'cloud' || !SESSION.test(link.session_id || '')
      || link.native_turn_id !== `ax-cowork:${link.session_id}:10` || !SHA.test(link.turn_key || '')) fail('watch link malformed');
    const bounds = recording.native_poll_bounds;
    if (!shape(bounds, ['source', 'semantics', 'first_owned_poll_ms', 'last_poll_ms'])
      || bounds.source !== 'native_ax_poll' || bounds.semantics !== 'observation_bounds_not_send'
      || bounds.first_owned_poll_ms !== recording.ax_lifecycle?.[0]?.t_ms
      || bounds.last_poll_ms !== recording.ax_lifecycle?.at(-1)?.t_ms
      || recording.poll_count !== recording.ax_lifecycle?.length) fail('native observation bounds malformed');
    if (recording.privacy === 'private_compact'
      ? new Date(bounds.first_owned_poll_ms).toISOString() !== recording.recorded_at
      : !/^\d{4}-\d\d-\d\d$/.test(recording.recorded_at || '') || bounds.first_owned_poll_ms !== 0
        || recording.ax_lifecycle[0].poll_index !== 0 || !/^cse_[a-f0-9]{24}$/.test(link.session_id))
      fail('capture clock semantics malformed');
    const events = reduce(recording.ax_lifecycle, recording.native_notification);
    if (JSON.stringify(events) !== JSON.stringify(recording.runtime_events)) fail('stored events differ from replay');
    return { pass: true, failures: [], scenario: SCENARIO, outcome: 'done', cleared: true, events,
      limits: { ...LIMITS }, observation: 'same-task delayed notification and Read card; assistant report only' };
  } catch (error) { return { pass: false, failures: [String(error.message || error)],
    scenario: recording?.scenario, outcome: 'unknown', cleared: false, events: [], limits: { ...LIMITS } }; }
}

// Authenticate and parse these exact buffers once. A raw-poll summary alone
// cannot authenticate the separate AX frames or expanded snapshots it omits.
function buildCloudCoworkDelayedCheckinCapture({ rawPollBytes, frameSources, scheduledBytes, firedBytes,
  rawTraceSha256, options } = {}) {
  validateOptions(options);
  if (![rawPollBytes, scheduledBytes, firedBytes].every(Buffer.isBuffer)
    || !Array.isArray(frameSources) || frameSources.length < 80
    || !shape(rawTraceSha256, ['poll', 'frames', 'scheduled', 'fired'])
    || Object.values(rawTraceSha256).some(value => !SHA.test(value || '')))
    fail('authenticated source buffers and digests required');
  const framesHash = crypto.createHash('sha256');
  for (const source of frameSources) {
    if (!shape(source, ['name', 'bytes']) || !/^ax-\d{3}\.json$/.test(source.name || '') || !Buffer.isBuffer(source.bytes))
      fail('named exact frame bytes required');
    framesHash.update(source.name); framesHash.update(Buffer.from([0]));
    framesHash.update(source.bytes); framesHash.update(Buffer.from([0]));
  }
  const actual = { poll: hash(rawPollBytes), frames: framesHash.digest('hex'), scheduled: hash(scheduledBytes), fired: hash(firedBytes) };
  if (Object.keys(actual).some(key => actual[key] !== rawTraceSha256[key])) fail('raw bytes differ from retained source pins');
  const polls = rawPollBytes.toString('utf8').trim().split('\n').map(JSON.parse);
  if (polls.some((poll, i) => poll.i !== i || !Number.isSafeInteger(poll.t_ms) || poll.error
    || i && poll.t_ms <= polls[i - 1].t_ms)) fail('raw indexed poll source malformed');
  const frames = frameSources.map(source => {
    const index = Number(source.name.slice(3, 6));
    if (!polls[index] || polls[index].page_count !== 1) fail('frame lacks exact indexed poll bound');
    return { poll_index: index, t_ms: polls[index].t_ms, rows: JSON.parse(source.bytes.toString('utf8')) };
  });
  const trace = frames.map(frame => observe(frame, options));
  const fireAt = scheduleEvidence(JSON.parse(scheduledBytes.toString('utf8')), options);
  const notification = notificationEvidence(JSON.parse(firedBytes.toString('utf8')), options);
  if (fireAt >= notification.queued_at_ms) fail('scheduled report is inconsistent with native later queue');
  const recording = { version: 1, capture_contract: 1, provider: PROVIDER, bank_provider: SURFACE,
    source: 'local', execution_mode: 'cloud', scenario: SCENARIO, mechanism: 'delayed-checkin',
    privacy: 'private_compact', recorded_at: new Date(trace[0].t_ms).toISOString(), model: MODEL,
    model_source: 'native_ax_popup', watch_link: { kind: 'ide_agent', provider: PROVIDER,
      surface: 'cowork', source: 'local', execution_mode: 'cloud', session_id: options.sessionId,
      native_turn_id: `ax-cowork:${options.sessionId}:10`, turn_key: hash(`${options.sessionId}:10:${PROMPT}`) },
    raw_trace_sha256: { ...actual }, native_poll_bounds: { source: 'native_ax_poll',
      semantics: 'observation_bounds_not_send', first_owned_poll_ms: trace[0].t_ms, last_poll_ms: trace.at(-1).t_ms },
    ax_lifecycle: trace, poll_count: trace.length, native_notification: notification,
    runtime_events: reduce(trace, notification),
    observation_semantics: 'native_scheduled_notification_and_read_card_assistant_report', limits: { ...LIMITS } };
  const verdict = replayCloudCoworkDelayedCheckinCapture(recording);
  if (!verdict.pass) fail(verdict.failures.join('; '));
  return recording;
}
function sanitizeCloudCoworkDelayedCheckinCapture(input) {
  if (input?.privacy !== 'private_compact' || !replayCloudCoworkDelayedCheckinCapture(input).pass)
    fail('cannot sanitize invalid private capture');
  const secret = crypto.randomBytes(32);
  const alias = (kind, value) => crypto.createHmac('sha256', secret).update(`${kind}:${value}`).digest('hex');
  const session = `cse_${alias('session', input.watch_link.session_id).slice(0, 24)}`;
  const origin = input.native_poll_bounds.first_owned_poll_ms;
  const trace = input.ax_lifecycle.map((row, index) => ({ ...row,
    poll_index: index, t_ms: row.t_ms - origin, ax_sha256: alias('ax', `${index}:${row.ax_sha256}`) }));
  const notification = { ...input.native_notification, queued_at_ms: input.native_notification.queued_at_ms - origin };
  const output = { ...input, privacy: 'sanitized_compact', recorded_at: input.recorded_at.slice(0, 10),
    watch_link: { ...input.watch_link, session_id: session, native_turn_id: `ax-cowork:${session}:10`,
      turn_key: alias('turn', input.watch_link.turn_key) },
    raw_trace_sha256: Object.fromEntries(Object.entries(input.raw_trace_sha256).map(([key, value]) => [key, alias(key, value)])),
    native_poll_bounds: { ...input.native_poll_bounds, first_owned_poll_ms: 0,
      last_poll_ms: input.native_poll_bounds.last_poll_ms - origin }, ax_lifecycle: trace,
    native_notification: notification, runtime_events: reduce(trace, notification) };
  const text = JSON.stringify(output);
  if (!replayCloudCoworkDelayedCheckinCapture(output).pass
    || [input.watch_link.session_id, input.watch_link.turn_key, input.recorded_at,
      ...Object.values(input.raw_trace_sha256)].some(value => text.includes(value))) fail('sanitized replay or redaction failed');
  return output;
}
module.exports = { buildCloudCoworkDelayedCheckinCapture, sanitizeCloudCoworkDelayedCheckinCapture,
  replayCloudCoworkDelayedCheckinCapture };
