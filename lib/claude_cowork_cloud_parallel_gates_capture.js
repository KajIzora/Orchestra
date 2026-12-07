'use strict';

// CUA native accessibility text, not JSON AX polls or a served parallel feed.
const crypto = require('node:crypto');
const SOURCE_NAMES = [
  'parallel-both-dashboard.txt', 'parallel-a-pending-again.txt',
  'parallel-a-done.txt', 'parallel-after-a-dashboard.txt',
  'parallel-b-pending-after-a.txt', 'parallel-b-done.txt', 'parallel-bounds.json',
];
const TIME_NAMES = ['sendA', 'sendB', 'bothPendingReadAt', 'answerAAt',
  'doneAReadAt', 'bPendingAfterAReadAt', 'answerBAt', 'doneBReadAt'];
const PROVIDER = 'claude_cloud_cowork';
const SURFACE = 'claude-cloud-cowork';
const FAMILY = 'native-parallel-gates';
const SESSION = /^cse_[A-Za-z0-9]{1,160}$/;
const SHA = /^[a-f0-9]{64}$/;
const fail = message => { throw new Error(`Cloud Cowork parallel gates refusal: ${message}`); };
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const exact = (item, keys) => item && typeof item === 'object' && !Array.isArray(item)
  && JSON.stringify(Object.keys(item).sort()) === JSON.stringify([...keys].sort());
const one = (rows, role, value) => rows.filter(row => row.role === role && row.value === value).length === 1;

function consumedSourceDigest(sourceFiles) {
  const digest = crypto.createHash('sha256');
  for (const name of SOURCE_NAMES) {
    if (!Buffer.isBuffer(sourceFiles?.[name])) fail('exact native text byte buffers required');
    digest.update(name).update(Buffer.from([0]));
    digest.update(sourceFiles[name]).update(Buffer.from([0]));
  }
  return digest.digest('hex');
}

function parseNativeText(text) {
  if (typeof text !== 'string' || !text.startsWith('Window: "Claude", App: Claude.\n'))
    fail('native Claude CUA text snapshot required');
  const rows = [], ids = new Set(), stack = [];
  for (const line of text.split('\n')) {
    const match = /^(\t*)(\d+) (.*)$/.exec(line);
    if (!match) continue; // Focus summaries repeat a node; they are not tree evidence.
    const id = Number(match[2]), depth = match[1].length;
    if (ids.has(id)) fail('duplicate native node index');
    ids.add(id);
    const role = /^(HTML content|text entry area \(settable\)|text field \(settable\)|toggle button|pop up button|radio button|container|heading|button|link|text)(?: |$)(.*)$/.exec(match[3]);
    while (stack.length && rows[stack.at(-1)].depth >= depth) stack.pop();
    const row = { depth, role: role?.[1] || 'other', value: role?.[2] || match[3],
      parent: stack.at(-1) ?? null };
    rows.push(row); stack.push(rows.length - 1);
  }
  if (!rows.length) fail('native accessibility tree missing');
  return rows;
}

function descendants(rows, index) {
  let end = index + 1;
  while (end < rows.length && rows[end].depth > rows[index].depth) end++;
  return rows.slice(index + 1, end);
}
const heading = value => value.replace(/^Value: \d+, /, '').replace(/, Value: \d+$/, '');
function validateRoute(rows, page) {
  const pages = rows.filter(row => row.role === 'HTML content' && row.value.includes(', URL: claude.ai/'));
  if (pages.length !== 1 || pages[0].value !== page) fail('exact native Cowork page route missing');
  if (!one(rows, 'pop up button', 'Manual')
    || !one(rows, 'pop up button', 'Model: Sonnet 5 Low')) fail('native model or Manual mode drift');
}

function validateBounds(bounds) {
  if (bounds?.source !== 'native_cua' || bounds.mode !== 'Manual'
    || bounds.model !== 'Sonnet 5 Low' || !Array.isArray(bounds.roots)
    || bounds.roots.length !== 2 || bounds.sessionA === bounds.sessionB
    || !SESSION.test(bounds.sessionA || '') || !SESSION.test(bounds.sessionB || ''))
    fail('two distinct native Cowork roots required');
  for (const [i, root] of bounds.roots.entries()) {
    if (root.sessionId !== bounds[i ? 'sessionB' : 'sessionA']
      || ['taskTitle', 'promptMarker', 'questionTitle', 'choice', 'doneMarker']
        .some(key => typeof root[key] !== 'string' || !root[key])
      || !Array.isArray(root.options) || root.options.length !== 2
      || root.options.some(value => typeof value !== 'string' || !value)
      || root.options[0] === root.options[1] || !root.options.includes(root.choice)
      || !Number.isSafeInteger(root.userOrdinal) || root.userOrdinal < 1
      || root.assistantOrdinal !== root.userOrdinal + 1) fail('exact root turn and gate options required');
  }
  for (const key of ['taskTitle', 'promptMarker', 'questionTitle', 'doneMarker'])
    if (bounds.roots[0][key] === bounds.roots[1][key]) fail('root identity markers must differ');
  const times = TIME_NAMES.map(name => bounds[name]);
  if (times.some((time, i) => !Number.isSafeInteger(time) || time <= 0
    || i && (i === 6 ? time < times[i - 1] : time <= times[i - 1])))
    fail('native CUA send, read and answer observation order invalid');
  return times;
}

function parseDashboard(text, bounds, afterA) {
  validateBounds(bounds);
  const rows = parseNativeText(text);
  validateRoute(rows, 'New task - Claude, URL: claude.ai/new');
  return bounds.roots.map((root, i) => {
    const expected = `Description: ${root.taskTitle}, Value: claude.ai/cowork/${root.sessionId}`;
    if (rows.some(row => row.role === 'link' && (row.value.startsWith(`Description: ${root.taskTitle}, Value: `)
      || row.value.includes(`claude.ai/cowork/${root.sessionId}`)) && row.value !== expected))
      fail('dashboard task title and route attribution drift');
    const links = rows.flatMap((row, index) => row.role === 'link' && row.value === expected ? [index] : []);
    if (afterA && i === 0) {
      if (links.length || rows.some(row => row.role === 'link'
        && row.value.includes(`claude.ai/cowork/${root.sessionId}`))) fail('A dashboard state is not absent after completion');
      return 'absent';
    }
    if (links.length !== 1) fail('dashboard exact task route missing or duplicated');
    const index = links[0], parent = rows[index].parent;
    if (parent == null || rows[parent].role !== 'container') fail('dashboard task group missing');
    const group = descendants(rows, parent);
    if (group.filter(row => row.role === 'link').length !== 1
      || !one(group, 'container', 'Awaiting answer')
      || group.filter(row => row.role === 'text'
        && row.value.startsWith(`${root.taskTitle} Needs attention · `)).length !== 1
      || !one(group, 'button', 'Review')) fail('dashboard Awaiting answer must belong to exact task link group');
    return 'awaiting_answer';
  });
}

function parseSelected(text, bounds, selected, terminal) {
  validateBounds(bounds);
  const root = bounds.roots[selected === 'A' ? 0 : 1], rows = parseNativeText(text);
  validateRoute(rows, `${root.taskTitle} - Claude, URL: claude.ai/cowork/${root.sessionId}`);
  if (!one(rows, 'button', `${root.taskTitle}, rename session`)) fail('selected task title changed');
  const messages = rows.flatMap((row, index) => row.role === 'container'
    && /^Message \d+ of \d+$/.test(row.value) ? [{ index,
      ordinal: Number(row.value.match(/^Message (\d+)/)[1]) }] : []);
  if (messages.some(message => message.ordinal > root.assistantOrdinal)) fail('intervening numbered turn');
  const user = messages.filter(message => message.ordinal === root.userOrdinal);
  const assistant = messages.filter(message => message.ordinal === root.assistantOrdinal);
  if (user.length !== 1 || assistant.length !== (terminal ? 1 : 0)) fail('owned numbered user or assistant turn missing');
  const userRows = descendants(rows, user[0].index);
  const userHead = userRows.filter(row => row.role === 'heading');
  if (userHead.length !== 1 || heading(userHead[0].value) !== `You said: ${root.promptMarker}.`
    || !userRows.some(row => row.role === 'text' && row.value.startsWith(`${root.promptMarker}. `)))
    fail('owned numbered prompt missing');
  const composers = rows.flatMap((row, index) => row.role === 'text entry area (settable)'
    && row.value === 'Description: Write your prompt to Claude, Value: ' ? [index] : []);
  if (composers.length !== 1 || composers[0] <= user[0].index) fail('native composer bounds missing');
  const owned = rows.slice(user[0].index + 1, composers[0]);
  const streams = owned.filter(row => row.role === 'container' && row.value === 'Currently streaming message');
  const stop = rows.filter(row => row.role === 'button' && row.value === 'Stop response').length;
  const finished = rows.filter(row => row.role === 'text' && row.value === 'Claude finished the response').length;
  const responding = rows.filter(row => row.role === 'text' && row.value === 'Claude is responding').length;
  if (terminal ? streams.length || stop || responding || finished !== 1
    : streams.length !== 1 || stop !== 1 || responding !== 1 || finished)
    fail('native response controls contradict gate state');
  let assistantHash = null;
  if (terminal) {
    if (assistant[0].index <= user[0].index) fail('assistant turn precedes user');
    const result = descendants(rows, assistant[0].index);
    const heads = result.filter(row => row.role === 'heading');
    if (heads.length !== 1 || heading(heads[0].value) !== `Claude responded: ${root.doneMarker}`
      || !one(result, 'text', root.doneMarker)
      || !one(result, 'text', `${root.questionTitle} ${root.choice}`))
      fail('owned numbered native answer and final marker missing');
    assistantHash = hash(heading(heads[0].value));
    if (owned.some(row => row.role === 'toggle button'
      && !row.value.startsWith('Description: '))) fail('native question controls survived completion');
  } else {
    const gates = rows.flatMap((row, index) => index > user[0].index && index < composers[0]
      && row.role === 'container'
      && row.value === root.questionTitle ? [index] : []);
    if (gates.length !== 1) fail('one native gate container required');
    const gate = descendants(rows, gates[0]);
    const gateParent = rows[gates[0]].parent;
    if (gateParent == null || gateParent <= user[0].index
      || rows[gateParent].role !== 'container') fail('owned native gate group missing');
    const gateGroup = descendants(rows, gateParent);
    if (!one(gate, 'text', root.questionTitle) || !one(gate, 'button', 'Minimize'))
      fail('native gate title controls missing');
    const choices = gateGroup.filter(row => row.role === 'toggle button');
    if (choices.length !== 2 || owned.filter(row => row.role === 'toggle button').length !== 2
      || !one(owned, 'button', 'Minimize') || !one(owned, 'button', 'Skip')
      || !one(owned, 'text field (settable)', 'Something else')
      || !root.options.every(choice => choices.filter(row =>
      row.value === `${choice} Choose ${choice}, Value: 0`
      || row.value === `${choice} ${choice}, Value: 0`).length === 1)
      || !one(gateGroup, 'text field (settable)', 'Something else')
      || !one(gateGroup, 'button', 'Skip')) fail('native gate toggle options changed or ambiguous');
  }
  return { selected, selected_session: root.sessionId,
    state: terminal ? 'done' : 'awaiting_answer', native_question_gate: !terminal,
    native_answer_result: terminal, turn_key: hash(`${root.sessionId}:${root.userOrdinal}`),
    task_sha256: hash(root.taskTitle), prompt_sha256: hash(root.promptMarker),
    gate_sha256: hash(root.questionTitle), user_heading_sha256: hash(heading(userHead[0].value)),
    assistant_heading_sha256: assistantHash };
}

const EVENTS = [
  { type: 'parallel_gate_overlap', phase_index: 0, roots: ['A', 'B'] },
  { type: 'root_a_native_gate', phase_index: 1, roots: ['A'] },
  { type: 'root_a_done_b_dashboard_pending', phase_index: 3, roots: ['A', 'B'] },
  { type: 'root_b_native_gate_after_a_done', phase_index: 4, roots: ['B'] },
  { type: 'both_roots_numbered_done', phase_index: 5, roots: ['A', 'B'] },
];

function buildCloudCoworkParallelGatesCapture({ sourceFiles, expectedSourceSha256 } = {}) {
  const digest = consumedSourceDigest(sourceFiles);
  if (!SHA.test(expectedSourceSha256 || '') || digest !== expectedSourceSha256) fail('pinned native text source digest mismatch');
  const read = name => sourceFiles[name].toString('utf8');
  const bounds = JSON.parse(read('parallel-bounds.json')), times = validateBounds(bounds);
  const phases = [
    { kind: 'dashboard', states: parseDashboard(read(SOURCE_NAMES[0]), bounds, false) },
    { kind: 'selected', ...parseSelected(read(SOURCE_NAMES[1]), bounds, 'A', false) },
    { kind: 'selected', ...parseSelected(read(SOURCE_NAMES[2]), bounds, 'A', true) },
    { kind: 'dashboard', states: parseDashboard(read(SOURCE_NAMES[3]), bounds, true) },
    { kind: 'selected', ...parseSelected(read(SOURCE_NAMES[4]), bounds, 'B', false) },
    { kind: 'selected', ...parseSelected(read(SOURCE_NAMES[5]), bounds, 'B', true) },
  ].map((phase, phase_index) => ({ phase_index, ...phase }));
  const recording = { version: 1, capture_contract: 1, provider: PROVIDER, bank_provider: SURFACE,
    source: 'local', execution_mode: 'cloud', scenario: 'happy-path-parallel', capture_family: FAMILY,
    privacy: 'private_compact', recorded_at: new Date(times[0]).toISOString(),
    model: 'Sonnet 5 Low', mode: 'Manual', model_source: 'native_cua_text_popup',
    raw_trace_sha256: digest, observation_semantics: 'native_cua_text_selected_task_and_dashboard_order_only',
    served_parallel_feed: false, latency_claim: 'none',
    watch_links: Object.fromEntries(bounds.roots.map((root, i) => [i ? 'B' : 'A', {
      provider: PROVIDER, surface: SURFACE, source: 'local', execution_mode: 'cloud',
      session_id: root.sessionId, user_ordinal: root.userOrdinal,
      turn_key: hash(`${root.sessionId}:${root.userOrdinal}`) }])),
    ax_phases: phases, runtime_events: structuredClone(EVENTS),
    native_cua: { source: 'native_cua', bound_ms: times, click_latency_claim: 'none',
      operator_clicks: bounds.roots.map((root, i) => ({ root: i ? 'B' : 'A',
        choice: root.choice, after_phase: i ? 4 : 1, before_phase: i ? 5 : 2, at_ms: null })) } };
  const verdict = replayCloudCoworkParallelGatesCapture(recording);
  if (!verdict.pass) fail(verdict.failures.join('; '));
  return recording;
}

function replayCloudCoworkParallelGatesCapture(recording) {
  try {
    if (!exact(recording, ['version', 'capture_contract', 'provider', 'bank_provider', 'source',
      'execution_mode', 'scenario', 'capture_family', 'privacy', 'recorded_at', 'model', 'mode',
      'model_source', 'raw_trace_sha256', 'observation_semantics', 'served_parallel_feed',
      'latency_claim', 'watch_links', 'ax_phases', 'runtime_events', 'native_cua'])
      || recording.version !== 1 || recording.capture_contract !== 1 || recording.provider !== PROVIDER
      || recording.bank_provider !== SURFACE || recording.source !== 'local' || recording.execution_mode !== 'cloud'
      || recording.scenario !== 'happy-path-parallel' || recording.capture_family !== FAMILY
      || !['private_compact', 'sanitized_compact'].includes(recording.privacy)
      || recording.model !== 'Sonnet 5 Low' || recording.mode !== 'Manual'
      || recording.model_source !== 'native_cua_text_popup'
      || recording.observation_semantics !== 'native_cua_text_selected_task_and_dashboard_order_only'
      || recording.served_parallel_feed !== false || recording.latency_claim !== 'none'
      || !SHA.test(recording.raw_trace_sha256 || '') || !exact(recording.watch_links, ['A', 'B'])
      || !Array.isArray(recording.ax_phases) || recording.ax_phases.length !== 6)
      fail('parallel capture identity or scope malformed');
    const pub = recording.privacy === 'sanitized_compact', links = recording.watch_links;
    for (const key of ['A', 'B']) {
      const link = links[key];
      if (!exact(link, ['provider', 'surface', 'source', 'execution_mode', 'session_id', 'user_ordinal', 'turn_key'])
        || link.provider !== PROVIDER || link.surface !== SURFACE || link.source !== 'local'
        || link.execution_mode !== 'cloud' || !SESSION.test(link.session_id || '')
        || !SHA.test(link.turn_key || '') || (pub ? link.user_ordinal !== null
          : !Number.isSafeInteger(link.user_ordinal) || link.user_ordinal < 1
            || link.turn_key !== hash(`${link.session_id}:${link.user_ordinal}`))) fail('root watch identity changed');
    }
    if (links.A.session_id === links.B.session_id || links.A.turn_key === links.B.turn_key) fail('distinct roots required');
    const seen = {};
    for (const [i, row] of recording.ax_phases.entries()) {
      if (i === 0 || i === 3) {
        if (!exact(row, ['phase_index', 'kind', 'states']) || row.phase_index !== i || row.kind !== 'dashboard'
          || JSON.stringify(row.states) !== JSON.stringify(i ? ['absent', 'awaiting_answer']
            : ['awaiting_answer', 'awaiting_answer'])) fail('dashboard phase attribution changed');
        continue;
      }
      const selected = i < 3 ? 'A' : 'B', terminal = i === 2 || i === 5;
      if (!exact(row, ['phase_index', 'kind', 'selected', 'selected_session', 'state', 'native_question_gate',
        'native_answer_result', 'turn_key', 'task_sha256', 'prompt_sha256', 'gate_sha256',
        'user_heading_sha256', 'assistant_heading_sha256']) || row.phase_index !== i || row.kind !== 'selected'
        || row.selected !== selected || row.selected_session !== links[selected].session_id
        || row.turn_key !== links[selected].turn_key || row.state !== (terminal ? 'done' : 'awaiting_answer')
        || row.native_question_gate !== !terminal || row.native_answer_result !== terminal
        || ['task_sha256', 'prompt_sha256', 'gate_sha256', 'user_heading_sha256'].some(key => !SHA.test(row[key] || ''))
        || (terminal ? !SHA.test(row.assistant_heading_sha256 || '') : row.assistant_heading_sha256 !== null))
        fail('selected native root phase changed');
      const identity = ['task_sha256', 'prompt_sha256', 'gate_sha256', 'user_heading_sha256'].map(key => row[key]);
      if (seen[selected] && JSON.stringify(seen[selected]) !== JSON.stringify(identity)) fail('selected root turn drift');
      seen[selected] = identity;
    }
    if (seen.A.some((value, i) => value === seen.B[i])) fail('root evidence aliases must differ');
    const cua = recording.native_cua;
    if (!exact(cua, ['source', 'bound_ms', 'click_latency_claim', 'operator_clicks'])
      || cua.source !== 'native_cua' || cua.click_latency_claim !== 'none'
      || !Array.isArray(cua.bound_ms) || cua.bound_ms.length !== 8
      || cua.bound_ms.some((time, i) => !Number.isSafeInteger(time) || (pub ? time < 0 : time <= 0)
        || i && (i === 6 ? time < cua.bound_ms[i - 1] : time <= cua.bound_ms[i - 1]))
      || pub && (cua.bound_ms[0] !== 0 || !/^\d{4}-\d\d-\d\d$/.test(recording.recorded_at))
      || !pub && Date.parse(recording.recorded_at) !== cua.bound_ms[0]
      || !Array.isArray(cua.operator_clicks) || cua.operator_clicks.length !== 2
      || cua.operator_clicks.some((click, i) => !exact(click, ['root', 'choice', 'after_phase', 'before_phase', 'at_ms'])
        || click.root !== (i ? 'B' : 'A') || click.choice !== (i ? 'Circle' : 'Red')
        || click.after_phase !== (i ? 4 : 1) || click.before_phase !== (i ? 5 : 2) || click.at_ms !== null))
      fail('native CUA observation or answer order changed');
    if (JSON.stringify(recording.runtime_events) !== JSON.stringify(EVENTS)) fail('native event order changed');
    return { pass: true, failures: [], events: structuredClone(EVENTS), limits: {
      served_parallel_feed: false, offscreen_exact_session_state: 'unknown',
      transition_latency: 'unmeasured', choice_click_latency: 'unmeasured',
      evidence: 'native CUA text selected-task plus grouped dashboard snapshots; observation order only' } };
  } catch (error) { return { pass: false, failures: [String(error.message || error)], events: [] }; }
}

function sanitizeCloudCoworkParallelGatesCapture(recording) {
  if (recording?.privacy !== 'private_compact' || !replayCloudCoworkParallelGatesCapture(recording).pass)
    fail('valid private capture required for sanitization');
  const out = structuredClone(recording), salt = crypto.randomBytes(32);
  const alias = (namespace, value) => crypto.createHmac('sha256', salt).update(`${namespace}\0${value}`).digest('hex');
  out.privacy = 'sanitized_compact'; out.recorded_at = out.recorded_at.slice(0, 10);
  out.raw_trace_sha256 = alias('raw', out.raw_trace_sha256);
  const origin = out.native_cua.bound_ms[0];
  out.native_cua.bound_ms = out.native_cua.bound_ms.map(time => time - origin);
  for (const selected of ['A', 'B']) {
    const link = out.watch_links[selected];
    link.session_id = `cse_${alias('session', link.session_id).slice(0, 24)}`;
    link.turn_key = alias('turn', link.turn_key); link.user_ordinal = null;
    for (const row of out.ax_phases.filter(row => row.selected === selected)) {
      row.selected_session = link.session_id; row.turn_key = link.turn_key;
      for (const key of ['task_sha256', 'prompt_sha256', 'gate_sha256', 'user_heading_sha256', 'assistant_heading_sha256'])
        if (row[key] !== null) row[key] = alias(key, row[key]);
    }
  }
  const verdict = replayCloudCoworkParallelGatesCapture(out);
  if (!verdict.pass) fail(verdict.failures.join('; '));
  return out;
}

module.exports = { SOURCE_NAMES, consumedSourceDigest, parseNativeText, parseDashboard, parseSelected,
  buildCloudCoworkParallelGatesCapture, sanitizeCloudCoworkParallelGatesCapture,
  replayCloudCoworkParallelGatesCapture };
