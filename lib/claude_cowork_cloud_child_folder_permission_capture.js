'use strict';

// The native CUA tree exposes child step labels and a session folder control.
// Disabled step buttons do not expose raw child arguments or returned grant JSON.
const crypto = require('node:crypto');
const path = require('node:path');
const { parseNativeText } = require('./claude_cowork_cloud_parallel_gates_capture');
const SOURCE_NAMES = ['child-folder-before.txt', 'child-folder-first-read.txt',
  'child-folder-gate-expanded.txt', 'child-folder-after-inline.txt',
  'child-folder-final.txt', 'child-folder-final-expanded.txt',
  'child-folder-bounds.json', 'child-folder-send-bounds.json', 'child-folder-fixture.json'];
const PROVIDER = 'claude_cloud_cowork', SURFACE = 'claude-cloud-cowork';
const SCENARIO = 'native-child-folder-permission';
const SESSION = /^cse_[A-Za-z0-9]{1,160}$/, SHA = /^[a-f0-9]{64}$/;
const fail = reason => { throw new Error(`Cloud Cowork child folder permission refusal: ${reason}`); };
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());
const one = (rows, role, value) => rows.filter(row => row.role === role && row.value === value).length === 1;
const normalizedHeading = value => value.replace(/^Value: \d+, /, '').replace(/, Value: \d+$/, '');
const GATE = 'Claude would like to add this folder to the session:';
const SCOPE = 'Claude will be able to read and change files in this folder for this session. Because this task runs in the cloud, files Claude uses leave your device.';
const STEPS = ['Loaded tools', 'Checked computer status', 'Listed files on your computer'];
const PHASES = [
  ['done', 'absent', 'absent', null, false],
  ['working', 'active', 'pending', null, false],
  ['working', 'active', 'pending', 'requesting', false],
  ['working', 'active', 'cleared', 'requesting', false],
  ['done', 'present', 'cleared', null, true],
  ['done', 'done', 'cleared', 'requested', true],
];
const EVENTS = [
  { type: 'native_named_child_card', phase_index: 1 },
  { type: 'native_inline_folder_gate', phase_index: 1 },
  { type: 'native_child_folder_request_step', phase_index: 2 },
  { type: 'native_inline_add_folder', phase_index: 2 },
  { type: 'native_folder_gate_cleared_child_active', phase_index: 3 },
  { type: 'native_parent_numbered_settle', phase_index: 4 },
  { type: 'native_context_folder_connected', phase_index: 4 },
  { type: 'native_named_child_done', phase_index: 5 },
];

function consumedSourceDigest(sourceFiles) {
  if (!exact(sourceFiles, SOURCE_NAMES)) fail('exact native source file set required');
  const digest = crypto.createHash('sha256');
  for (const name of SOURCE_NAMES) {
    if (!Buffer.isBuffer(sourceFiles[name])) fail('native source byte buffers required');
    digest.update(name).update(Buffer.from([0])).update(sourceFiles[name]).update(Buffer.from([0]));
  }
  return digest.digest('hex');
}

function validateBounds(bounds) {
  if (!exact(bounds, ['source', 'sessionId', 'model', 'mode', 'userOrdinal', 'assistantOrdinal',
    'childTitle', 'folderPath', 'reason', 'promptHeading', 'sendAtMs', 'inlineAddFolderAtMs',
    'finalReadAtMs', 'semantics']) || bounds.source !== 'native_cua' || !SESSION.test(bounds.sessionId || '')
    || bounds.model !== 'Sonnet 5 Low' || bounds.mode !== 'Manual'
    || !Number.isSafeInteger(bounds.userOrdinal) || bounds.userOrdinal < 1
    || bounds.assistantOrdinal !== bounds.userOrdinal + 1
    || ['childTitle', 'reason', 'promptHeading'].some(key => typeof bounds[key] !== 'string' || !bounds[key]
      || /[\r\n]/.test(bounds[key])) || bounds.reason.length > 500
    || typeof bounds.folderPath !== 'string' || !path.isAbsolute(bounds.folderPath)
    || path.normalize(bounds.folderPath) !== bounds.folderPath || bounds.folderPath === '/'
    || /[\r\n]/.test(bounds.folderPath) || !path.basename(bounds.folderPath)) fail('exact native folder permission context required');
  const times = [bounds.sendAtMs, bounds.inlineAddFolderAtMs, bounds.finalReadAtMs];
  if (times.some((time, index) => !Number.isSafeInteger(time) || time <= 0
    || index && time <= times[index - 1])) fail('native send, inline approval and final-read order invalid');
  if (bounds.semantics !== 'native CUA snapshot and operator choice order only; no edge latency; child tool result text is not independently verified')
    fail('native CUA source semantics changed');
  return times;
}

function subtree(rows, index) {
  let end = index + 1;
  while (end < rows.length && rows[end].depth > rows[index].depth) end++;
  return { index, end, rows: rows.slice(index + 1, end) };
}
function uniqueIndex(rows, role, value) {
  const matches = rows.flatMap((row, index) => row.role === role && row.value === value ? [index] : []);
  if (matches.length !== 1) fail(`unique native ${role} control missing`);
  return matches[0];
}
function contextFolders(rows) {
  const panelIndex = uniqueIndex(rows, 'container', 'Session activity panel');
  const panel = subtree(rows, panelIndex);
  const direct = rows.filter(row => row.parent === panelIndex);
  if (!one(direct, 'button', 'Context Add folder')) fail('native Context control missing');
  const lists = rows.flatMap((row, index) => row.parent === panelIndex && row.role === 'container'
    && /^\d+ (?:folder or file|folders and files)$/.test(row.value) ? [index] : []);
  if (lists.length !== 1) fail('one independent Context folder list required');
  const list = subtree(rows, lists[0]);
  const folders = list.rows.filter(row => row.parent === lists[0] && row.role === 'button').map(row => row.value);
  if (!folders.length || folders.length !== Number(rows[lists[0]].value.split(' ')[0])
    || new Set(folders).size !== folders.length
    || list.rows.some(row => row.role !== 'button' || row.parent !== lists[0])
    || panel.end <= lists[0]) fail('native Context folder-list attribution invalid');
  return folders;
}

function parseSnapshot(text, bounds, phaseIndex) {
  validateBounds(bounds);
  if (!Number.isInteger(phaseIndex) || !PHASES[phaseIndex]) fail('native phase index required');
  const [parent, child, permission, step, connected] = PHASES[phaseIndex];
  const rows = parseNativeText(text);
  const pages = rows.filter(row => row.role === 'HTML content' && row.value.includes(', URL: claude.ai/'));
  const suffix = ` - Claude, URL: claude.ai/cowork/${bounds.sessionId}`;
  if (pages.length !== 1 || !pages[0].value.endsWith(suffix)) fail('exact native Cowork session route missing');
  const taskTitle = pages[0].value.slice(0, -suffix.length);
  if (!taskTitle || !one(rows, 'button', `${taskTitle}, rename session`)
    || !one(rows, 'pop up button', 'Manual') || !one(rows, 'pop up button', 'Model: Sonnet 5 Low'))
    fail('selected task, model or Manual mode changed');
  const chatIndex = uniqueIndex(rows, 'container', 'Chat messages'), chat = subtree(rows, chatIndex);
  const messages = rows.flatMap((row, index) => index > chatIndex && index < chat.end
    && row.role === 'container' && /^Message \d+ of \d+$/.test(row.value)
      ? [{ index, ordinal: Number(row.value.match(/^Message (\d+)/)[1]) }] : []);
  if (messages.some(message => message.ordinal > bounds.assistantOrdinal)) fail('intervening native numbered turn');
  const user = messages.filter(message => message.ordinal === bounds.userOrdinal);
  const assistant = messages.filter(message => message.ordinal === bounds.assistantOrdinal);
  if (user.length !== (phaseIndex ? 1 : 0) || assistant.length !== (phaseIndex >= 4 ? 1 : 0))
    fail('owned native numbered turn missing or duplicated');
  let owned = [], userHash = null, assistantHash = null;
  if (phaseIndex) {
    const prompt = subtree(rows, user[0].index), heads = prompt.rows.filter(row => row.role === 'heading');
    if (heads.length !== 1 || normalizedHeading(heads[0].value) !== `You said: ${bounds.promptHeading}`
      || !prompt.rows.some(row => row.role === 'text' && row.value.startsWith(`${bounds.promptHeading} `)
        && row.value.includes(bounds.folderPath))) fail('exact owned native user prompt missing');
    userHash = hash(normalizedHeading(heads[0].value));
    if (parent === 'done') {
      const response = subtree(rows, assistant[0].index);
      if (assistant[0].index !== prompt.end || response.end !== chat.end)
        fail('extra tool or child outside exact current assistant response');
      owned = response.rows;
      const heads = owned.filter(row => row.role === 'heading');
      if (heads.length !== 1 || normalizedHeading(heads[0].value)
        !== `Claude responded: The child (${bounds.childTitle}) got the grant.`)
        fail('owned numbered native parent response missing');
      assistantHash = hash(normalizedHeading(heads[0].value));
    } else {
      const streams = rows.flatMap((row, index) => index >= prompt.end && index < chat.end
        && row.role === 'container' && row.value === 'Currently streaming message' ? [index] : []);
      if (streams.length !== 1) fail('owned child streaming response missing');
      const response = subtree(rows, streams[0]);
      if (streams[0] !== prompt.end || response.end !== chat.end)
        fail('extra tool or child outside exact current streaming response');
      owned = response.rows;
    }
  }
  const working = parent === 'working';
  if (rows.filter(row => row.role === 'button' && row.value === 'Stop response').length !== (working ? 1 : 0)
    || rows.filter(row => row.role === 'text' && row.value === 'Claude is responding').length !== (working ? 1 : 0)
    || rows.filter(row => row.role === 'text' && row.value === 'Claude finished the response').length !== (working ? 0 : 1))
    fail('native parent response controls contradict phase');
  if (phaseIndex) {
    if (!one(owned, 'button', bounds.childTitle)) fail('one native named child card required');
    const allowed = new Set([bounds.childTitle, `${bounds.childTitle} 4 steps`, `${bounds.childTitle} Done · 4 steps`,
      ...STEPS.map(label => `(disabled) ${label}`),
      '(disabled) Requesting access to a folder on your computer',
      '(disabled) Requested access to a folder on your computer', 'Copy', 'Read aloud', 'Copy to clipboard', 'Show more']);
    if (owned.some(row => row.role === 'button' && !allowed.has(row.value))) fail('extra native child or parent tool card');
    const summary = `${bounds.childTitle}${child === 'done' ? ' Done ·' : ''} 4 steps`;
    const summaries = owned.filter(row => row.role === 'button' && /(?:Done · )?4 steps$/.test(row.value));
    if (summaries.length !== (phaseIndex === 4 ? 0 : 1)
      || summaries.length && summaries[0].value !== summary) fail('exact named child step summary changed');
    const disabled = owned.filter(row => row.role === 'button' && row.value.startsWith('(disabled) '));
    if (step) {
      const summaryIndex = rows.findIndex(row => row === summaries[0]);
      const stepParent = rows[summaryIndex].parent;
      if (stepParent == null || rows[stepParent].role !== 'container'
        || !owned.includes(rows[stepParent])) fail('native child step group missing');
      const childSteps = subtree(rows, stepParent).rows;
      const requested = step === 'requested' ? 'Requested' : 'Requesting';
      const expectedSteps = [...STEPS, `${requested} access to a folder on your computer`];
      if (disabled.length !== 4 || !expectedSteps.every(label => one(childSteps, 'button', `(disabled) ${label}`))
        || disabled.some(row => row.parent !== stepParent)) fail('request step must be nested in unique native child card');
      if (child === 'done' && !one(subtree(rows, summaryIndex).rows, 'text', 'Done'))
        fail('native child Done status missing');
    } else if (disabled.length) fail('unexpected expanded native child steps');
  }
  const gateRows = rows.flatMap((row, index) => row.role === 'text' && row.value === GATE ? [index] : []);
  if (gateRows.length !== (permission === 'pending' ? 1 : 0)) fail('native folder gate missing or uncleared');
  if (permission === 'pending') {
    const index = gateRows[0], gateParent = rows[index].parent;
    if (index < chat.end || gateParent !== rows[chatIndex].parent) fail('native permission must be outside assistant/message subtree');
    const direct = rows.filter(row => row.parent === gateParent);
    const at = direct.indexOf(rows[index]);
    const expected = [['text', GATE], ['text', bounds.folderPath], ['text', SCOPE],
      ['text', 'Claude’s reason'], ['text', bounds.reason], ['button', 'Not now'], ['button', 'Add folder']];
    if (!expected.every(([role, value], offset) => direct[at + offset]?.role === role
      && direct[at + offset]?.value === value)
      || !one(direct, 'button', 'Not now') || !one(direct, 'button', 'Add folder')
      || direct.filter(row => row.role === 'text' && row.value.startsWith('/')).length !== 1)
      fail('native exact folder, session-only scope, reason or approval controls changed');
  }
  const folderNames = contextFolders(rows), basename = path.basename(bounds.folderPath);
  if (folderNames.includes(basename) !== connected) fail('independent native Context folder connection missing or premature');
  return { phase_index: phaseIndex, session_id: bounds.sessionId,
    turn_key: hash(`${bounds.sessionId}:${bounds.userOrdinal}`),
    parent, child, permission, child_request_step: step,
    folder_connected: connected, task_sha256: hash(taskTitle), child_sha256: hash(bounds.childTitle),
    folder_sha256: hash(bounds.folderPath), folder_basename_sha256: hash(basename), reason_sha256: hash(bounds.reason),
    user_heading_sha256: userHash, assistant_heading_sha256: assistantHash,
    context_folder_sha256: folderNames.map(hash).sort() };
}

function buildCloudCoworkChildFolderPermissionCapture({ sourceFiles, expectedSourceSha256 } = {}) {
  const digest = consumedSourceDigest(sourceFiles);
  if (!SHA.test(expectedSourceSha256 || '') || digest !== expectedSourceSha256) fail('pinned native source byte digest mismatch');
  const read = name => sourceFiles[name].toString('utf8');
  const bounds = JSON.parse(read('child-folder-bounds.json')), times = validateBounds(bounds);
  const send = JSON.parse(read('child-folder-send-bounds.json'));
  if (!exact(send, ['source', 'session', 'sendAtMs']) || send.source !== 'native_cua'
    || send.session !== bounds.sessionId || send.sendAtMs !== bounds.sendAtMs) fail('native send sidecar identity changed');
  const fixture = JSON.parse(read('child-folder-fixture.json'));
  if (!exact(fixture, ['directory', 'file', 'sha256', 'created_at']) || fixture.directory !== bounds.folderPath
    || typeof fixture.file !== 'string' || !fixture.file || path.basename(fixture.file) !== fixture.file
    || !SHA.test(fixture.sha256 || '') || !Number.isFinite(Date.parse(fixture.created_at)))
    fail('pinned disposable fixture metadata malformed');
  const turn = hash(`${bounds.sessionId}:${bounds.userOrdinal}`);
  const recording = { version: 1, capture_contract: 1, provider: PROVIDER, bank_provider: SURFACE,
    source: 'local', execution_mode: 'cloud', scenario: SCENARIO, capture_family: SCENARIO,
    privacy: 'private_compact', recorded_at: new Date(times[0]).toISOString(),
    model: 'Sonnet 5 Low', mode: 'Manual', model_source: 'native_cua_text_popup',
    raw_trace_sha256: digest, observation_semantics: 'native_cua_text_child_card_inline_gate_and_context_order_only',
    served_child_feed: false, provider_child_id: null, latency_claim: 'none',
    raw_child_arguments_verified: false, raw_child_tool_return_verified: false,
    child_contents_verified: false, os_dialog_verified: false, folder_grant_scope: 'session_only',
    watch_link: { provider: PROVIDER, surface: SURFACE, source: 'local', execution_mode: 'cloud',
      session_id: bounds.sessionId, user_ordinal: bounds.userOrdinal, turn_key: turn },
    ax_phases: SOURCE_NAMES.slice(0, 6).map((name, index) => parseSnapshot(read(name), bounds, index)),
    runtime_events: structuredClone(EVENTS), native_cua: { source: 'native_cua', bound_ms: times,
      approval: 'inline_add_folder', after_phase: 2, before_phase: 3, click_latency_claim: 'none' } };
  const verdict = replayCloudCoworkChildFolderPermissionCapture(recording);
  if (!verdict.pass) fail(verdict.failures.join('; '));
  return recording;
}

function replayCloudCoworkChildFolderPermissionCapture(rec) {
  try {
    if (!exact(rec, ['version', 'capture_contract', 'provider', 'bank_provider', 'source', 'execution_mode',
      'scenario', 'capture_family', 'privacy', 'recorded_at', 'model', 'mode', 'model_source', 'raw_trace_sha256',
      'observation_semantics', 'served_child_feed', 'provider_child_id', 'latency_claim', 'raw_child_arguments_verified',
      'raw_child_tool_return_verified', 'child_contents_verified', 'os_dialog_verified', 'folder_grant_scope',
      'watch_link', 'ax_phases', 'runtime_events', 'native_cua']) || rec.version !== 1 || rec.capture_contract !== 1
      || rec.provider !== PROVIDER || rec.bank_provider !== SURFACE || rec.source !== 'local'
      || rec.execution_mode !== 'cloud' || rec.scenario !== SCENARIO || rec.capture_family !== SCENARIO
      || !['private_compact', 'sanitized_compact'].includes(rec.privacy) || rec.model !== 'Sonnet 5 Low'
      || rec.mode !== 'Manual' || rec.model_source !== 'native_cua_text_popup' || !SHA.test(rec.raw_trace_sha256 || '')
      || rec.observation_semantics !== 'native_cua_text_child_card_inline_gate_and_context_order_only'
      || rec.served_child_feed !== false || rec.provider_child_id !== null || rec.latency_claim !== 'none'
      || rec.raw_child_arguments_verified !== false || rec.raw_child_tool_return_verified !== false
      || rec.child_contents_verified !== false || rec.os_dialog_verified !== false || rec.folder_grant_scope !== 'session_only')
      fail('capture schema or verified-claim scope changed');
    const pub = rec.privacy === 'sanitized_compact', link = rec.watch_link;
    if (!exact(link, ['provider', 'surface', 'source', 'execution_mode', 'session_id', 'user_ordinal', 'turn_key'])
      || link.provider !== PROVIDER || link.surface !== SURFACE || link.source !== 'local'
      || link.execution_mode !== 'cloud' || !SESSION.test(link.session_id || '') || !SHA.test(link.turn_key || '')
      || (pub ? link.user_ordinal !== null : !Number.isSafeInteger(link.user_ordinal) || link.user_ordinal < 1
        || link.turn_key !== hash(`${link.session_id}:${link.user_ordinal}`))) fail('native watch identity changed');
    if (!Array.isArray(rec.ax_phases) || rec.ax_phases.length !== 6) fail('six ordered native phases required');
    const baseline = rec.ax_phases[0];
    for (const [index, row] of rec.ax_phases.entries()) {
      const [parent, child, permission, step, connected] = PHASES[index];
      if (!exact(row, ['phase_index', 'session_id', 'turn_key', 'parent', 'child', 'permission', 'child_request_step', 'folder_connected',
        'task_sha256', 'child_sha256', 'folder_sha256', 'folder_basename_sha256', 'reason_sha256', 'user_heading_sha256',
        'assistant_heading_sha256', 'context_folder_sha256']) || row.phase_index !== index
        || row.session_id !== link.session_id || row.turn_key !== link.turn_key
        || row.parent !== parent || row.child !== child || row.permission !== permission
        || row.child_request_step !== step || row.folder_connected !== connected
        || ['task_sha256', 'child_sha256', 'folder_sha256', 'folder_basename_sha256', 'reason_sha256'].some(key =>
          !SHA.test(row[key] || '') || row[key] !== baseline[key])
        || (index ? !SHA.test(row.user_heading_sha256 || '') || row.user_heading_sha256 !== rec.ax_phases[1].user_heading_sha256
          : row.user_heading_sha256 !== null)
        || (index >= 4 ? !SHA.test(row.assistant_heading_sha256 || '')
          || row.assistant_heading_sha256 !== rec.ax_phases[4].assistant_heading_sha256 : row.assistant_heading_sha256 !== null)
        || !Array.isArray(row.context_folder_sha256) || row.context_folder_sha256.length !== (connected ? 2 : 1)
        || row.context_folder_sha256.some(value => !SHA.test(value || ''))
        || new Set(row.context_folder_sha256).size !== row.context_folder_sha256.length
        || row.context_folder_sha256.includes(row.folder_basename_sha256) !== connected
        || !row.context_folder_sha256.includes(baseline.context_folder_sha256[0])
        || (connected && JSON.stringify(row.context_folder_sha256) !== JSON.stringify(rec.ax_phases[4].context_folder_sha256)))
        fail('native child, gate, numbered parent or Context phase evidence changed');
    }
    const cua = rec.native_cua;
    if (!exact(cua, ['source', 'bound_ms', 'approval', 'after_phase', 'before_phase', 'click_latency_claim'])
      || cua.source !== 'native_cua' || cua.approval !== 'inline_add_folder' || cua.after_phase !== 2
      || cua.before_phase !== 3 || cua.click_latency_claim !== 'none'
      || !Array.isArray(cua.bound_ms) || cua.bound_ms.length !== 3
      || cua.bound_ms.some((time, index) => !Number.isSafeInteger(time) || (pub ? time < 0 : time <= 0)
        || index && time <= cua.bound_ms[index - 1])
      || (pub ? cua.bound_ms[0] !== 0 || !/^\d{4}-\d\d-\d\d$/.test(rec.recorded_at)
        : Date.parse(rec.recorded_at) !== cua.bound_ms[0])) fail('native inline approval/source time order changed');
    if (JSON.stringify(rec.runtime_events) !== JSON.stringify(EVENTS)) fail('native event provenance changed');
    return { pass: true, failures: [], events: structuredClone(EVENTS), limits: {
      served_child_feed: false, provider_child_id: null, raw_child_arguments: false,
      raw_child_tool_return: false, child_contents: false, os_dialog: false, latency: 'unmeasured',
      folder_connection: 'native Context session folder; parent grant JSON is unverified report' } };
  } catch (error) { return { pass: false, failures: [String(error.message || error)], events: [] }; }
}

function sanitizeCloudCoworkChildFolderPermissionCapture(rec) {
  if (rec?.privacy !== 'private_compact' || !replayCloudCoworkChildFolderPermissionCapture(rec).pass)
    fail('valid private capture required');
  const out = structuredClone(rec), salt = crypto.randomBytes(32);
  const alias = (name, value) => crypto.createHmac('sha256', salt).update(`${name}\0${value}`).digest('hex');
  out.privacy = 'sanitized_compact'; out.recorded_at = out.recorded_at.slice(0, 10);
  out.raw_trace_sha256 = alias('source', out.raw_trace_sha256);
  out.watch_link.session_id = `cse_${alias('session', out.watch_link.session_id).slice(0, 24)}`;
  out.watch_link.turn_key = alias('turn', out.watch_link.turn_key); out.watch_link.user_ordinal = null;
  const origin = out.native_cua.bound_ms[0]; out.native_cua.bound_ms = out.native_cua.bound_ms.map(time => time - origin);
  for (const row of out.ax_phases) {
    row.session_id = out.watch_link.session_id; row.turn_key = out.watch_link.turn_key;
    for (const key of ['task_sha256', 'child_sha256', 'folder_sha256', 'reason_sha256',
      'user_heading_sha256', 'assistant_heading_sha256']) if (row[key] !== null) row[key] = alias(key, row[key]);
    row.context_folder_sha256 = row.context_folder_sha256.map(value => alias('context', value)).sort();
    row.folder_basename_sha256 = alias('context', row.folder_basename_sha256);
  }
  const verdict = replayCloudCoworkChildFolderPermissionCapture(out);
  if (!verdict.pass) fail(verdict.failures.join('; '));
  return out;
}

module.exports = { SOURCE_NAMES, consumedSourceDigest, parseSnapshot,
  buildCloudCoworkChildFolderPermissionCapture, sanitizeCloudCoworkChildFolderPermissionCapture,
  replayCloudCoworkChildFolderPermissionCapture };
