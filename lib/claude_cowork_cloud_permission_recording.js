'use strict';

// This is a capture-only AX/CUA witness. It does not assert that Orchestra served a gate feed.
const crypto = require('node:crypto');
const SESSION = /^cse_[A-Za-z0-9]{1,160}$/;
const SHA = /^[a-f0-9]{64}$/;
const STATES = ['parent_working', 'tool_pending', 'permission_gate',
  'approval_clear', 'tool_resolved', 'parent_done'];
const DIALOG_TITLE = 'Claude would like to add this folder to the session:';
const DIALOG_NOTICE = 'Claude will be able to read and change files in this folder for this session. Because this task runs in the cloud, files Claude uses leave your device.';
const PENDING = 'Requesting access to a folder on your computer';
const RESOLVED = 'Requested access to a folder on your computer';
const fail = reason => { throw new Error(`cloud Cowork folder-permission recording refusal: ${reason}`); };
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const inside = (outer, inner) => outer && inner && ['x', 'y', 'w', 'h'].every(k =>
  Number.isFinite(outer[k]) && Number.isFinite(inner[k])) && outer.w > 0 && outer.h > 0
  && inner.w > 0 && inner.h > 0 && inner.x >= outer.x && inner.y >= outer.y
  && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;
const exact = (rows, role, key, value) => rows.filter(row => row?.role === role && row[key] === value);
const value = row => [row?.title, row?.description, row?.value_preview].filter(v => typeof v === 'string');
const idFor = (session, pathHash, reasonHash) =>
  `ax-cowork-folder:${hash(`${session}:13:${pathHash}:${reasonHash}`).slice(0, 32)}`;

function dialog(rows, path, reason) {
  const titles = exact(rows, 'AXStaticText', 'value_preview', DIALOG_TITLE);
  const candidates = rows.filter(row => row?.role === 'AXGroup' && titles.length === 1
    && inside(row.frame, titles[0].frame)
    && exact(rows, 'AXStaticText', 'value_preview', path).filter(v => inside(row.frame, v.frame)).length === 1
    && exact(rows, 'AXStaticText', 'value_preview', DIALOG_NOTICE).filter(v => inside(row.frame, v.frame)).length === 1
    && exact(rows, 'AXStaticText', 'value_preview', 'Claude’s reason').filter(v => inside(row.frame, v.frame)).length === 1
    && exact(rows, 'AXStaticText', 'value_preview', reason).filter(v => inside(row.frame, v.frame)).length === 1
    && exact(rows, 'AXButton', 'title', 'Not now').filter(v => inside(row.frame, v.frame)).length === 1
    && exact(rows, 'AXButton', 'title', 'Add folder').filter(v => inside(row.frame, v.frame)).length === 1);
  // The innermost containing group is the dialog; outer containers can also contain it.
  const inner = candidates.filter(row => !candidates.some(other => other !== row
    && inside(row.frame, other.frame) && (other.frame.w < row.frame.w || other.frame.h < row.frame.h)));
  if (titles.length > 1 || inner.length > 1) fail('ambiguous native folder dialog');
  const card = inner[0];
  if (!card && (titles.length || exact(rows, 'AXStaticText', 'value_preview', path).length
    || exact(rows, 'AXButton', 'title', 'Not now').length)) fail('partial or foreign native folder dialog');
  if (card && (exact(rows, 'AXButton', 'title', 'Not now').length !== 1
    || exact(rows, 'AXStaticText', 'value_preview', path).length !== 1
    || exact(rows, 'AXStaticText', 'value_preview', reason).length !== 1)) fail('duplicate native folder dialog control');
  if (card) {
    const buttonY = exact(rows, 'AXButton', 'title', 'Not now')[0].frame.y;
    const content = rows.filter(row => row?.role === 'AXStaticText'
      && row.frame?.y < buttonY && inside(card.frame, row.frame))
      .map(row => row.value_preview);
    if (JSON.stringify(content) !== JSON.stringify([DIALOG_TITLE, path, DIALOG_NOTICE,
      'Claude’s reason', reason])) fail('foreign content in native folder dialog');
  }
  return Boolean(card);
}

function observeCloudCoworkFolderPermissionFrame(rows, options) {
  if (!Array.isArray(rows) || !Number.isFinite(options?.t_ms)
    || !SESSION.test(options?.session_id || '') || !options.model || !options.prompt_marker
    || !options.done_marker || !options.folder || !options.reason || !options.connected_folder) {
    fail('missing native AX frame context');
  }
  const pages = rows.filter(row => row?.role === 'AXWebArea'
    && /^https:\/\/claude\.ai\/cowork\/cse_[A-Za-z0-9]+$/.test(String(row.url || '')));
  if (pages.length !== 1 || pages[0].url !== `https://claude.ai/cowork/${options.session_id}`) {
    fail('exact native session missing');
  }
  const finished = exact(rows, 'AXStaticText', 'value_preview', 'Claude finished the response').length === 1;
  const manualCount = exact(rows, 'AXPopUpButton', 'title', 'Manual').length;
  if ((finished ? manualCount > 1 : manualCount !== 1)
    || exact(rows, 'AXPopUpButton', 'description', `Model: ${options.model}`).length !== 1
    || rows.filter(row => row?.role === 'AXPopUpButton'
      && /^Model: /.test(String(row.description || ''))).length !== 1) fail('native model or mode drift');
  const context = rows.findIndex(row => row?.role === 'AXGroup'
    && /^(1 folder or file|2 folders and files)$/.test(String(row.description || '')));
  if (context < 0 || rows.filter(row => row?.role === 'AXGroup'
    && /^(1 folder or file|2 folders and files)$/.test(String(row.description || ''))).length !== 1) {
    fail('ambiguous connected-folder inventory');
  }
  const names = rows.slice(context + 1, context + 7).filter(row => row?.role === 'AXButton'
    && typeof row.description === 'string' && row.description).map(row => row.description);
  const expectedNames = rows[context].description === '1 folder or file'
    ? [options.connected_folder] : [options.connected_folder, options.folder.split('/').at(-1)];
  if (JSON.stringify(names) !== JSON.stringify(expectedNames)) fail('foreign connected folder');

  const promptHeads = exact(rows, 'AXHeading', 'title', `You said: ${options.prompt_marker}`);
  if (promptHeads.length !== 1) fail('current user prompt missing or duplicated');
  const lastPrompt = rows.indexOf(promptHeads[0]);
  if (rows.slice(lastPrompt + 1).some(row => row?.role === 'AXHeading' && /^You said:/.test(String(row.title || '')))) {
    fail('current user turn changed');
  }
  const numbered = rows.map((row, index) => ({ row, index })).filter(({ row }) =>
    /^Message [1-9][0-9]* of [1-9][0-9]*$/.test(String(row?.description || '')));
  if (!numbered.length) fail('numbered message source unavailable');
  const parsed = numbered.map(({ row, index }) => {
    const [, n, total] = row.description.match(/^Message (\d+) of (\d+)$/);
    return { ordinal: Number(n), total: Number(total), index };
  });
  if (parsed.some((item, i) => item.ordinal !== parsed[0].ordinal + i
    || item.total !== parsed[0].total)
    || ![[11, 12], [12, 13], [13, 13]].some(([last, total]) =>
      parsed.at(-1).ordinal === last && parsed[0].total === total)) fail('numbered inventory drift');
  const stream = exact(rows, 'AXGroup', 'description', 'Currently streaming message').length;
  const stop = exact(rows, 'AXButton', 'description', 'Stop response').length;
  const pending = exact(rows, 'AXButton', 'title', PENDING).length;
  const resolved = exact(rows, 'AXButton', 'title', RESOLVED).length;
  const gated = dialog(rows, options.folder, options.reason);
  let state;
  if (finished) {
    if (parsed.at(-1).ordinal !== 13 || parsed[0].total !== 13 || stream || stop || pending || resolved || gated
      || exact(rows.slice(parsed.at(-1).index + 1), 'AXStaticText', 'value_preview', options.done_marker).length !== 1
      || exact(rows.slice(0, parsed.at(-1).index), 'AXStaticText', 'value_preview', options.done_marker).length
      || rows.slice(parsed.at(-1).index + 1).filter(row => row?.role === 'AXHeading'
        && /^Claude responded:/.test(String(row.title || ''))).length !== 1) fail('missing exact numbered terminal');
    state = 'parent_done';
  } else {
    if (![11, 12].includes(parsed.at(-1).ordinal) || stream !== 1 || stop !== 1
      || exact(rows, 'AXStaticText', 'value_preview', options.done_marker).length) fail('active parent source unavailable');
    if (pending > 1 || resolved > 1 || (pending && resolved)) fail('ambiguous folder tool');
    state = gated ? 'permission_gate' : resolved ? 'tool_resolved'
      : pending ? 'tool_pending' : 'parent_working';
  }
  if (gated && pending !== 1) fail('folder dialog detached from pending native tool');
  if (state === 'parent_done' && rows[context].description !== '2 folders and files') {
    fail('approved folder absent from terminal context');
  }
  if (state === 'parent_done'
    && exact(rows.slice(parsed.at(-1).index + 1), 'AXButton', 'title', 'Read README.txt').length !== 1) {
    fail('numbered terminal lost inert README read provenance');
  }
  return { t_ms: options.t_ms, source_available: true, session_id: options.session_id,
    model: options.model, manual_mode: true,
    manual_mode_source: manualCount ? 'native_ax_popup' : 'prior_active_continuity',
    execution_mode: 'cloud', surface: 'cowork',
    native_turn_id: `ax-cowork:${options.session_id}:13`, native_sequence: String(parsed[0].total),
    native_state: gated ? 'needs_input' : state === 'parent_done' ? 'done' : 'working',
    generating: state !== 'parent_done' && !gated, done: state === 'parent_done',
    gate_visible: gated, tool_state: pending ? 'pending' : resolved ? 'resolved' : state === 'parent_done' ? 'terminal' : 'none',
    stage: state, prompt_sha256: hash(options.prompt_marker), folder_sha256: hash(options.folder),
    reason_sha256: hash(options.reason), done_sha256: hash(options.done_marker),
    gate_id: idFor(options.session_id, hash(options.folder), hash(options.reason)),
    ax_sha256: hash(JSON.stringify(rows)) };
}

// Each tuple carries only the six native poll fields used for continuity and
// terminal polarity. The raw `running` labels can contain user text and are not
// needed for this permission claim. Retain every tuple so distributed replay can
// recompute the digest and reject an early terminal between selected AX frames.
function pollSummary(evidence, activeIndex, terminalIndex) {
  if (!Array.isArray(evidence) || evidence.length < 503) fail('continuous poll evidence missing');
  if (!Number.isInteger(activeIndex) || activeIndex < 1
    || !Number.isInteger(terminalIndex) || terminalIndex <= activeIndex
    || terminalIndex >= evidence.length) fail('invalid continuous poll interval');
  let prior = -1;
  for (const [index, poll] of evidence.entries()) {
    if (!Array.isArray(poll) || poll.length !== 6 || poll[0] !== index
      || !Number.isFinite(poll[1]) || poll[1] <= prior
      || poll[2] !== 0 || poll[3] !== false || poll[4] !== 0) {
      fail('source gap in continuous native poll');
    }
    const expectedFinished = index < activeIndex || index >= terminalIndex;
    if (poll[5] !== expectedFinished) fail('false terminal in continuous native poll');
    prior = poll[1];
  }
  return { count: evidence.length, first_at: evidence[0][1], last_at: prior,
    active_from_i: activeIndex, terminal_from_i: terminalIndex,
    active_from_at: evidence[activeIndex][1], terminal_from_at: evidence[terminalIndex][1],
    sha256: hash(JSON.stringify(evidence)) };
}

function validatePolls(polls, frames, observations) {
  if (!Array.isArray(polls) || frames?.length < 6
    || observations?.length !== frames.length
    || observations[0]?.stage !== 'parent_working'
    || observations.at(-1)?.stage !== 'parent_done') fail('continuous raw poll witness missing');
  const activeIndex = frames[0].i;
  const terminalIndex = frames.at(-1).i;
  const evidence = polls.map(poll => [poll?.i, poll?.at, poll?.status,
    poll?.prompt, poll?.stop, poll?.finished]);
  const summary = pollSummary(evidence, activeIndex, terminalIndex);
  let previousIndex = -1;
  for (const frame of frames) {
    if (polls[frame.i]?.at !== frame.t_ms || frame.i <= previousIndex || frame.i >= polls.length) {
      fail('AX frame does not join continuous native poll');
    }
    previousIndex = frame.i;
  }
  return { ...summary, ax_frame_i: frames.map(frame => frame.i), evidence };
}

function reduce(observations, session, model) {
  if (!Array.isArray(observations) || observations.length < 6 || !SESSION.test(session || '')) {
    fail('incomplete permission lifecycle');
  }
  let previous = -1, phase = 0, gate = '', signature = '';
  const events = [];
  for (const row of observations) {
    if (!row || row.source_available !== true || !Number.isFinite(row.t_ms) || row.t_ms <= previous
      || row.session_id !== session || row.model !== model || row.manual_mode !== true
      || row.execution_mode !== 'cloud' || row.surface !== 'cowork'
      || row.native_turn_id !== `ax-cowork:${session}:13`
      || ![12, 13].includes(Number(row.native_sequence))
      || !['native_ax_popup', 'prior_active_continuity'].includes(row.manual_mode_source)
      || ![row.prompt_sha256, row.folder_sha256, row.reason_sha256, row.done_sha256, row.ax_sha256].every(v => SHA.test(v))) {
      fail('source gap, foreign session or nonmonotonic observation');
    }
    previous = row.t_ms;
    const sig = [row.prompt_sha256, row.folder_sha256, row.reason_sha256, row.done_sha256].join(':');
    if (signature && sig !== signature) fail('permission source identity drift');
    signature = sig;
    if (!gate) gate = idFor(session, row.folder_sha256, row.reason_sha256);
    if (row.gate_id !== gate) fail('native gate identity drift');
    let type = row.stage;
    if (phase === 3 && row.stage === 'tool_pending' && !row.gate_visible) type = 'approval_clear';
    const index = STATES.indexOf(type);
    const repeatedGate = index === phase - 1 && type === 'permission_gate';
    if (index < 0 || (index !== phase && !repeatedGate)
      || row.native_state !== (type === 'permission_gate' ? 'needs_input' : type === 'parent_done' ? 'done' : 'working')
      || row.generating !== (type !== 'permission_gate' && type !== 'parent_done')
      || row.done !== (type === 'parent_done') || row.gate_visible !== (type === 'permission_gate')
      || row.tool_state !== (type === 'parent_working' ? 'none' : type === 'tool_resolved' ? 'resolved'
        : type === 'parent_done' ? 'terminal' : 'pending')
      || Number(row.native_sequence) !== (type === 'parent_working' ? 12 : 13)
      || (type !== 'parent_done' && row.manual_mode_source !== 'native_ax_popup')) {
      fail('permission lifecycle transition invalid');
    }
    if (index === phase) {
      events.push({ type, t_ms: row.t_ms, native_turn_id: row.native_turn_id,
        ...(index > 0 && index < 5 ? { gate_id: gate } : {}) });
      phase += 1;
    }
  }
  if (phase !== STATES.length) fail('incomplete permission lifecycle');
  return events;
}

function validateCua(cua, events, observations = []) {
  const markers = ['native_cua_send_click', 'folder_dialog_visible', 'native_add_folder_click',
    'numbered_assistant_settled'];
  if (cua?.source !== 'native_cua' || !Array.isArray(cua.signals) || cua.signals.length !== 4) {
    fail('independent CUA boundary missing');
  }
  const event = type => events.find(row => row.type === type);
  let previous = -1;
  const signals = cua.signals.map((row, i) => {
    if (row?.source !== 'native_cua' || row.marker_semantics !== markers[i]
      || !Number.isFinite(row.t_ms) || row.t_ms <= previous
      || row.native_turn_id !== events[0].native_turn_id) fail('independent CUA marker invalid');
    previous = row.t_ms;
    return { source: 'native_cua', marker_semantics: markers[i], t_ms: row.t_ms,
      native_turn_id: row.native_turn_id };
  });
  if (signals[0].t_ms > event('parent_working').t_ms
    || Math.abs(signals[0].t_ms - event('parent_working').t_ms) > 10000
    || Math.abs(signals[1].t_ms - event('permission_gate').t_ms) > 10000
    || signals[2].t_ms <= event('permission_gate').t_ms
    || signals[2].t_ms > event('approval_clear').t_ms
    || event('approval_clear').t_ms - signals[2].t_ms > 10000
    || signals[3].t_ms < event('parent_done').t_ms) fail('CUA boundary contradicts native sequence');
  const gates = observations.filter(row => row.stage === 'permission_gate');
  if (gates.length > 1 && (signals[1].t_ms < gates[0].t_ms
    || signals[1].t_ms > gates.at(-1).t_ms)) {
    fail('CUA gate view not bracketed by native dialog');
  }
  return { signals, final_read_upper_bound_ms: signals[3].t_ms - event('parent_done').t_ms };
}

function replayCloudCoworkFolderPermissionRecording(recording) {
  const failures = [];
  let events, cua;
  try {
    if (recording?.capture_contract !== 1 || recording?.provider !== 'claude_cloud_cowork'
      || recording?.scenario !== 'permission' || recording?.source !== 'local'
      || recording?.execution_mode !== 'cloud' || recording?.served_gate_feed_verified !== false
      || recording?.watch_link?.session_id !== recording?.session_id
      || recording?.watch_link?.provider !== 'claude_cloud_cowork'
      || recording?.watch_link?.kind !== 'ide_agent'
      || recording?.watch_link?.source !== 'local'
      || recording?.watch_link?.execution_mode !== 'cloud'
      || recording?.watch_link?.surface !== 'cowork'
      || recording?.gate_source !== 'spatial_native_folder_dialog_controls'
      || recording?.gate_identity_kind !== 'exact_cse_turn_folder_reason_digest'
      || !recording?.poll_witness || !SHA.test(recording.poll_witness.sha256 || '')) {
      fail('wrong capture contract');
    }
    events = reduce(recording.ax_lifecycle, recording.session_id, recording.model);
    const witness = recording.poll_witness;
    const summary = pollSummary(witness.evidence, witness.active_from_i, witness.terminal_from_i);
    for (const [key, computed] of Object.entries(summary)) {
      if (witness[key] !== computed) fail(`continuous poll ${key} differs from replay`);
    }
    if (!Array.isArray(witness.ax_frame_i)
      || witness.ax_frame_i.length !== recording.ax_lifecycle.length
      || witness.ax_frame_i[0] !== witness.active_from_i
      || witness.ax_frame_i.at(-1) !== witness.terminal_from_i
      || witness.ax_frame_i.some((index, i) => !Number.isInteger(index)
        || index < 0 || index >= witness.evidence.length
        || (i > 0 && index <= witness.ax_frame_i[i - 1])
        || witness.evidence[index][1] !== recording.ax_lifecycle[i].t_ms)) {
      fail('continuous polls do not join selected native AX frames');
    }
    if (recording.poll_witness.active_from_at !== recording.ax_lifecycle[0].t_ms
      || recording.poll_witness.terminal_from_at !== recording.ax_lifecycle.at(-1).t_ms) {
      fail('continuous poll transition does not join native AX edges');
    }
    cua = validateCua({ source: 'native_cua', signals: recording.user_signals },
      events, recording.ax_lifecycle);
    if (JSON.stringify(events) !== JSON.stringify(recording.runtime_events)
      || cua.final_read_upper_bound_ms !== recording.final_read_upper_bound_ms) {
      fail('stored events differ from replay');
    }
  } catch (error) { failures.push(String(error.message || error)); }
  return { provider: 'claude_cloud_cowork', scenario: 'permission', mode: 'ax',
    pass: failures.length === 0, failures, outcome: events?.at(-1)?.type === 'parent_done' ? 'done' : 'unknown',
    false_clear: failures.length ? null : false, served_gate_feed_verified: false,
    orchestra_signals: events || [], final_read_upper_bound_ms: cua?.final_read_upper_bound_ms ?? null };
}

function buildCloudCoworkFolderPermissionRecording(receipt) {
  if (receipt?.capture_contract !== 1 || receipt?.provider !== 'claude_cloud_cowork'
    || receipt?.scenario !== 'permission' || receipt?.source !== 'local'
    || receipt?.execution_mode !== 'cloud' || !SESSION.test(receipt?.session_id || '')
    || !receipt?.created_at || !Array.isArray(receipt.frames)) fail('wrong private capture receipt');
  const observations = receipt.frames.map(frame => observeCloudCoworkFolderPermissionFrame(frame.rows,
    { ...receipt, t_ms: frame.t_ms }));
  const poll = validatePolls(receipt.polls, receipt.frames, observations);
  if (receipt.frames.some((frame, i) => receipt.polls[frame.i].finished
    !== (observations[i].stage === 'parent_done'))) fail('raw poll terminal disagrees with AX frame');
  const events = reduce(observations, receipt.session_id, receipt.model);
  const cua = validateCua(receipt.ground_truth, events, observations);
  const recording = { version: 1, capture_contract: 1, provider: 'claude_cloud_cowork',
    bank_provider: 'claude-cloud-cowork', source: 'local', execution_mode: 'cloud',
    scenario: 'permission', session_id: receipt.session_id, model: receipt.model,
    run_id: `cloud-cowork-folder-${hash(`${receipt.session_id}:${receipt.created_at}`).slice(0, 16)}`,
    recorded_at: receipt.created_at, watch_link: { kind: 'ide_agent',
      provider: 'claude_cloud_cowork', source: 'local', session_id: receipt.session_id,
      execution_mode: 'cloud', surface: 'cowork', linked_at: receipt.created_at },
    ax_lifecycle: observations, runtime_events: events, user_signals: cua.signals,
    poll_witness: poll, final_read_upper_bound_ms: cua.final_read_upper_bound_ms,
    gate_source: 'spatial_native_folder_dialog_controls',
    gate_identity_kind: 'exact_cse_turn_folder_reason_digest', served_gate_feed_verified: false };
  const result = replayCloudCoworkFolderPermissionRecording(recording);
  if (!result.pass) fail(result.failures.join('; '));
  return recording;
}

function sanitizeCloudCoworkFolderPermissionRecording(input) {
  if (!replayCloudCoworkFolderPermissionRecording(input).pass) fail('private recording does not replay');
  const session = 'cse_SanitizedFolderPermission';
  const promptHash = hash('sanitized-folder-permission-prompt');
  const folderHash = hash('/private/tmp/sanitized-folder-permission');
  const reasonHash = hash('sanitized inert README permission reason');
  const doneHash = hash('sanitized-folder-permission-done');
  const turn = `ax-cowork:${session}:13`;
  const gate = idFor(session, folderHash, reasonHash);
  const observations = input.ax_lifecycle.map(row => ({
    t_ms: row.t_ms, source_available: true, session_id: session, model: row.model,
    manual_mode: true, manual_mode_source: row.manual_mode_source,
    execution_mode: 'cloud', surface: 'cowork',
    native_turn_id: turn, native_sequence: row.native_sequence, native_state: row.native_state,
    generating: row.generating, done: row.done, gate_visible: row.gate_visible,
    tool_state: row.tool_state, stage: row.stage, prompt_sha256: promptHash,
    folder_sha256: folderHash, reason_sha256: reasonHash, done_sha256: doneHash,
    gate_id: gate, ax_sha256: row.ax_sha256 }));
  const events = reduce(observations, session, input.model);
  const signals = input.user_signals.map(row => ({ source: 'native_cua',
    marker_semantics: row.marker_semantics, t_ms: row.t_ms, native_turn_id: turn }));
  const output = { version: 1, capture_contract: 1, provider: 'claude_cloud_cowork',
    bank_provider: 'claude-cloud-cowork', source: 'local', execution_mode: 'cloud',
    scenario: 'permission', session_id: session, model: input.model,
    run_id: `cloud-cowork-folder-${hash(`${session}:${input.recorded_at}`).slice(0, 16)}`,
    recorded_at: input.recorded_at, watch_link: { kind: 'ide_agent',
      provider: 'claude_cloud_cowork', source: 'local', session_id: session,
      execution_mode: 'cloud', surface: 'cowork', linked_at: input.recorded_at },
    ax_lifecycle: observations, runtime_events: events, user_signals: signals,
    poll_witness: { count: input.poll_witness.count, first_at: input.poll_witness.first_at,
      last_at: input.poll_witness.last_at,
      active_from_i: input.poll_witness.active_from_i,
      terminal_from_i: input.poll_witness.terminal_from_i,
      active_from_at: input.poll_witness.active_from_at,
      terminal_from_at: input.poll_witness.terminal_from_at,
      sha256: input.poll_witness.sha256,
      ax_frame_i: input.poll_witness.ax_frame_i.slice(),
      evidence: input.poll_witness.evidence.map(row => row.slice()) },
    final_read_upper_bound_ms: input.final_read_upper_bound_ms,
    gate_source: 'spatial_native_folder_dialog_controls',
    gate_identity_kind: 'exact_cse_turn_folder_reason_digest', served_gate_feed_verified: false };
  if (!replayCloudCoworkFolderPermissionRecording(output).pass) fail('sanitized recording does not replay');
  return output;
}

function cloudCoworkFolderPermissionEvidenceFacts(recording) {
  const result = replayCloudCoworkFolderPermissionRecording(recording);
  const independent = result.pass && recording?.user_signals?.length === 4;
  const native = result.pass && recording?.ax_lifecycle?.length >= 6
    && result.orchestra_signals.some(signal => signal.type === 'permission_gate')
    && result.orchestra_signals.some(signal => signal.type === 'approval_clear')
    && result.orchestra_signals.at(-1)?.type === 'parent_done';
  return { independent_ground_truth: !!independent, raw_production_evidence: !!native,
    sanitized_recomputable: !!(independent && native), served_gate_feed_verified: false };
}

module.exports = { observeCloudCoworkFolderPermissionFrame,
  buildCloudCoworkFolderPermissionRecording, replayCloudCoworkFolderPermissionRecording,
  sanitizeCloudCoworkFolderPermissionRecording, cloudCoworkFolderPermissionEvidenceFacts };
