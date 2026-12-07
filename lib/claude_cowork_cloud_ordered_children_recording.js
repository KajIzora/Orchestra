'use strict';

const crypto = require('node:crypto');

const SESSION = /^cse_[A-Za-z0-9]{1,160}$/;
const SHA = /^[a-f0-9]{64}$/;
const MODEL = 'Sonnet 5 Low';
const SOURCE = 'native_ax_current_turn_cards';
const fail = reason => { throw new Error(`cloud Cowork ordered children refusal: ${reason}`); };
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const values = row => [row?.title, row?.description, row?.value_preview]
  .filter(value => typeof value === 'string' && value !== '');
const exact = (rows, value) => rows.filter(row => values(row).includes(value)).length;
const contains = (rows, value) => rows.some(row => values(row).some(text => text.includes(value)));
const frameContains = (outer, inner) => outer && inner &&
  ['x', 'y', 'w', 'h'].every(key => Number.isFinite(outer[key]) && Number.isFinite(inner[key])) &&
  outer.w > 0 && outer.h > 0 && inner.w > 0 && inner.h > 0 &&
  inner.x >= outer.x && inner.y >= outer.y &&
  inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;

function slices(rows) {
  const starts = [];
  rows.forEach((row, index) => {
    const match = String(row?.description || '').match(/^Message ([1-9][0-9]*) of ([1-9][0-9]*)$/);
    if (row?.role === 'AXGroup' && match) starts.push({ index, ordinal: Number(match[1]), total: Number(match[2]) });
  });
  return starts.map((item, index) => {
    const next = starts[index + 1]?.index ?? rows.length;
    const stream = rows.findIndex((row, i) => i > item.index && i < next
      && row?.role === 'AXGroup' && row.description === 'Currently streaming message');
    return { ...item, rows: rows.slice(item.index + 1, stream < 0 ? next : stream) };
  });
}

function cardState(rows, stream, first, second) {
  const owned = rows.filter(row => frameContains(stream.frame, row?.frame));
  const tabs = owned.filter(row => row?.role === 'AXTabGroup' && values(row).includes('Parallel agents'));
  const buttons = owned.filter(row => row?.role === 'AXButton');
  const radios = owned.filter(row => row?.role === 'AXRadioButton');
  if (!tabs.length) {
    if (radios.length || buttons.length === 0) {
      if (radios.length) fail('orphan child tab');
      return 'none';
    }
    if (buttons.length !== 2) fail('ambiguous single child card');
    if (buttons[0].title === 'Running an agent' && buttons[1].title === 'Running subagent') return 'unnamed_first';
    if (buttons[0].title !== first || !frameContains(stream.frame, buttons[0].frame)
      || buttons[1].frame.x <= buttons[0].frame.x
      || buttons[1].frame.y < buttons[0].frame.y + buttons[0].frame.h
      || buttons[1].frame.x + buttons[1].frame.w > buttons[0].frame.x + buttons[0].frame.w) {
      fail('single child card identity drift');
    }
    if (buttons[1].title === first && exact(owned, 'Done') === 0
      && exact(rows, 'Multitasking…') === 1) return 'first_running';
    if (buttons[1].title === `${first} Done` && exact(owned, 'Done') === 1) return 'first_done';
    fail('single child status ambiguous');
  }
  if (tabs.length !== 1 || radios.length !== 2 || !frameContains(stream.frame, tabs[0].frame)
    || radios.some(row => !frameContains(tabs[0].frame, row.frame))
    || ![first, 'Ran 2 agents'].includes(buttons[0]?.title)
    || buttons.length !== 1 || radios[0].title !== `${first} Done`) {
    fail('parallel container or first child changed');
  }
  if (radios[1].title === 'Agent Starting…') return 'second_unnamed';
  if (radios[1].title === `${second} Starting…`) return 'second_starting';
  if (radios[1].title === `${second} Done` && buttons[0].title === 'Ran 2 agents') return 'second_done';
  fail('second child status ambiguous');
}

function observeFrame(rows, options) {
  const { session_id: session, prompt_marker: prompt, done_marker: done,
    first_title: first, second_title: second } = options;
  if (!Array.isArray(rows) || !SESSION.test(session || '') || !prompt || !done || !first || !second
    || first === second) fail('missing exact AX capture context');
  const pages = rows.filter(row => row?.role === 'AXWebArea'
    && /^https:\/\/claude\.ai\/cowork\/cse_/.test(String(row.url || '')));
  if (pages.length !== 1 || pages[0].url !== `https://claude.ai/cowork/${session}`
    || rows.filter(row => row?.role === 'AXPopUpButton' && row.title === 'Manual').length !== 1
    || rows.filter(row => row?.role === 'AXPopUpButton' && row.description === `Model: ${MODEL}`).length !== 1) {
    fail('session, model or Manual drift');
  }
  const groups = slices(rows), total = groups[0]?.total;
  if (![7, 8, 9].includes(total) || groups.some((group, index) => group.ordinal !== index + 1
    || group.total !== total || group.rows.filter(row => row?.role === 'AXHeading'
      && /^(You said:|Claude responded:)/.test(String(row.title || ''))).length !== 1)) {
    fail('numbered message inventory ambiguous');
  }
  const headings = groups.map(group => group.rows.find(row => row?.role === 'AXHeading'
    && /^(You said:|Claude responded:)/.test(String(row.title || '')))?.title || '');
  if (headings.slice(0, 7).some((heading, index) =>
    !heading.startsWith(index % 2 ? 'You said:' : 'Claude responded:'))) {
    fail('historical message role drift');
  }
  const history = hash(JSON.stringify(headings.slice(0, 7)));
  const stop = rows.filter(row => row?.role === 'AXButton' && values(row).includes('Stop response')).length;
  const finished = exact(rows, 'Claude finished the response');
  if (groups.length === 7 && total === 7 && stop === 0 && finished === 0
    && !contains(rows, prompt) && !contains(rows, done)) return { state: 'baseline', history };
  const streams = rows.filter(row => row?.role === 'AXGroup'
    && row.description === 'Currently streaming message');
  if (stop === 1 && finished === 0 && streams.length === 1) {
    if (groups.length === 7 && total === 8) {
      if (!streams[0].frame || !rows.some(row => row?.role === 'AXHeading'
        && String(row.title || '').startsWith('You said:') && values(row).some(v => v.includes(prompt)))
        || !contains(rows.slice(rows.indexOf(streams[0])), prompt)) fail('active user turn missing');
      return { state: 'active_unrendered', history };
    }
    if (groups.length !== 8 || total !== 9 || !headings[7].startsWith('You said:')
      || !groups[7].rows.some(row => values(row).some(value => value.includes(prompt)))
      || groups.slice(0, 7).some(group => group.rows.some(row =>
        values(row).some(value => value.includes(prompt))))) fail('active turn owner missing');
    const state = cardState(rows, streams[0], first, second);
    return { state, history };
  }
  if (stop === 0 && finished === 1 && streams.length === 0 && groups.length === 9 && total === 9
    && headings[7].startsWith('You said:') && headings[8].startsWith('Claude responded:')
    && groups[7].rows.some(row => values(row).some(value => value.includes(prompt)))
    && exact(groups[8].rows, done) === 1) {
    // The settled assistant owns both child controls; stale cards elsewhere are insufficient.
    const tabs = groups[8].rows.filter(row => row?.role === 'AXTabGroup'
      && values(row).includes('Parallel agents'));
    const radios = groups[8].rows.filter(row => row?.role === 'AXRadioButton');
    if (tabs.length !== 1 || radios.length !== 2
      || radios[0].title !== `${first} Done` || radios[1].title !== `${second} Done`
      || radios.some(row => !frameContains(tabs[0].frame, row.frame))) fail('numbered terminal child proof missing');
    return { state: 'parent_done', history };
  }
  fail('native frame state ambiguous');
}

const RANK = Object.freeze({ baseline: 0, active_unrendered: 1, none: 2,
  unnamed_first: 3, first_running: 4, first_done: 5, second_unnamed: 6,
  second_starting: 7, second_done: 8, parent_done: 9 });
const REQUIRED = ['baseline', 'active_unrendered', 'unnamed_first', 'first_running',
  'first_done', 'second_unnamed', 'second_starting', 'second_done', 'parent_done'];
const EDGES = { active_unrendered: 'parent_working', first_running: 'first_child_running',
  first_done: 'first_child_done', second_starting: 'second_child_starting',
  second_done: 'second_child_done', parent_done: 'parent_done' };

function reduce(observations, context) {
  if (!Array.isArray(observations) || observations.length < REQUIRED.length
    || !SESSION.test(context?.session_id || '') || context?.model !== MODEL) fail('missing ordered source');
  let priorIndex = null, priorAt = -1, maxGap = 0, history = '', priorRank = -1;
  const seen = new Set(), edges = [], rows = [];
  for (const item of observations) {
    if (!Number.isInteger(item?.poll_index) || !Number.isFinite(item?.t_ms)
      || !Object.hasOwn(RANK, item?.state) || !SHA.test(String(item?.history_sha256 || ''))
      || item.session_id !== context.session_id || item.model !== MODEL
      || item.manual_mode !== true || item.native_turn_id !== `ax-cowork:${context.session_id}:8`
      || (priorIndex != null && item.poll_index !== priorIndex + 1)
      || item.t_ms <= priorAt || (priorAt >= 0 && item.t_ms - priorAt > 1000)) {
      fail('poll continuity or exact native context missing');
    }
    if (history && item.history_sha256 !== history) fail('history changed during child run');
    history = item.history_sha256;
    if (RANK[item.state] < priorRank || RANK[item.state] > priorRank + 1
      && !(priorRank === 1 && RANK[item.state] === 3)) fail('child state skipped or regressed');
    if (priorAt >= 0) maxGap = Math.max(maxGap, item.t_ms - priorAt);
    priorAt = item.t_ms; priorIndex = item.poll_index; priorRank = RANK[item.state];
    if (!seen.has(item.state)) {
      seen.add(item.state);
      if (EDGES[item.state]) edges.push({ type: EDGES[item.state], t_ms: item.t_ms,
        native_turn_id: item.native_turn_id,
        ...(item.state.startsWith('first_') ? { child_id: context.first_child_id } : {}),
        ...(item.state.startsWith('second_') ? { child_id: context.second_child_id } : {}) });
    }
    rows.push(item);
  }
  if (REQUIRED.some(state => !seen.has(state)) || priorRank !== 9 && rows.at(-1).state !== 'parent_done'
    || !/^ax-cowork-child:[a-f0-9]{32}$/.test(context.first_child_id || '')
    || !/^ax-cowork-child:[a-f0-9]{32}$/.test(context.second_child_id || '')
    || context.first_child_id === context.second_child_id || edges.length !== 6) {
    fail('incomplete distinct ordered child lifecycle');
  }
  return { rows, edges, max_poll_gap_ms: maxGap };
}

function replayCloudCoworkOrderedChildrenRecording(recording) {
  const failures = [];
  let derived;
  try {
    if (recording?.capture_contract !== 1 || recording?.provider !== 'claude_cloud_cowork'
      || recording?.scenario !== 'sequential-sub-agent' || recording?.source !== 'local'
      || recording?.execution_mode !== 'cloud' || recording?.model_source !== 'native_ax_popup'
      || recording?.served_child_feed_verified !== false
      || recording?.observation_time_semantics !== 'poll_command_start_lower_bound'
      || recording?.latency_claim !== 'none_ax_order_only'
      || recording?.expected?.clears !== true || recording?.expected?.outcome !== 'done'
      || recording?.expected?.max_signal_latency_ms !== null) fail('wrong ordered child contract');
    derived = reduce(recording.ax_lifecycle, recording);
    if (JSON.stringify(recording.runtime_events) !== JSON.stringify(derived.edges)
      || recording.max_poll_gap_ms !== derived.max_poll_gap_ms
      || recording.poll_count !== derived.rows.length) fail('stored events or poll accounting changed');
    const send = recording?.cua_bounds?.send, final = recording?.cua_bounds?.late_final;
    if (send?.source !== 'native_cua' || send.marker_semantics !== 'native_send_click'
      || send.session_id !== recording.session_id
      || !Number.isFinite(send.t_ms) || final?.source !== 'native_cua'
      || final.marker_semantics !== 'numbered_terminal_late_read'
      || final.session_id !== recording.session_id || final.done_marker_exact !== true
      || final.numbered_message_9_of_9 !== true || final.stop_absent !== true
      || !Number.isFinite(final.t_ms) || final.t_ms <= derived.rows.at(-1).t_ms
      || send.t_ms <= derived.rows[0].t_ms || send.t_ms >= derived.edges[1].t_ms) {
      fail('coarse CUA bounds invalid');
    }
  } catch (error) { failures.push(String(error.message || error)); }
  const cleared = failures.length === 0 && derived?.edges.at(-1)?.type === 'parent_done';
  return { provider: 'claude_cloud_cowork', scenario: 'sequential-sub-agent', mode: 'ax',
    cleared, outcome: cleared ? 'done' : 'unknown',
    pass: failures.length === 0, failures, orchestra_signals: derived?.edges || [],
    signal_deltas: [], latency_verified: false,
    observed_child_order: failures.length === 0 ? 'first_done_before_second_named_start' : 'unverified' };
}

function buildCloudCoworkOrderedChildrenRecording(receipt) {
  if (receipt?.capture_contract !== 1 || receipt?.provider !== 'claude_cloud_cowork'
    || receipt?.scenario !== 'sequential-sub-agent' || receipt?.source !== 'local'
    || receipt?.execution_mode !== 'cloud' || receipt?.model !== MODEL
    || !SESSION.test(receipt?.session_id || '') || !receipt?.created_at
    || !Array.isArray(receipt?.frames) || receipt.frames.length < REQUIRED.length) {
    fail('wrong ordered capture contract');
  }
  const first = receipt.first_title, second = receipt.second_title;
  if (!first || !second || first === second) fail('child titles missing or repeated');
  const observations = receipt.frames.map(frame => {
    const native = observeFrame(frame.rows, receipt);
    return { poll_index: frame.poll_index, t_ms: frame.t_ms,
      session_id: receipt.session_id, model: MODEL, manual_mode: true,
      native_turn_id: `ax-cowork:${receipt.session_id}:8`,
      history_sha256: native.history, state: native.state };
  });
  const firstId = `ax-cowork-child:${hash(JSON.stringify([receipt.session_id, 8, first])).slice(0, 32)}`;
  const secondId = `ax-cowork-child:${hash(JSON.stringify([receipt.session_id, 8, second])).slice(0, 32)}`;
  const context = { session_id: receipt.session_id, model: MODEL,
    first_child_id: firstId, second_child_id: secondId };
  const derived = reduce(observations, context);
  const recording = { version: 1, capture_contract: 1, provider: 'claude_cloud_cowork',
    bank_provider: 'claude-cloud-cowork', source: 'local', execution_mode: 'cloud',
    scenario: 'sequential-sub-agent', run_id: `cloud-cowork-ordered-${hash(`${receipt.session_id}:${receipt.created_at}`).slice(0, 16)}`,
    recorded_at: receipt.created_at, watch_link: { kind: 'ide_agent',
      provider: 'claude_cloud_cowork', source: 'local', surface: 'cowork',
      execution_mode: 'cloud', session_id: receipt.session_id, linked_at: receipt.created_at },
    session_id: receipt.session_id, model: MODEL, model_source: 'native_ax_popup',
    first_child_id: firstId, second_child_id: secondId,
    ax_lifecycle: derived.rows, poll_count: derived.rows.length,
    max_poll_gap_ms: derived.max_poll_gap_ms, runtime_events: derived.edges,
    cua_bounds: receipt.cua_bounds, served_child_feed_verified: false,
    observation_time_semantics: 'poll_command_start_lower_bound',
    latency_claim: 'none_ax_order_only',
    expected: { clears: true, outcome: 'done', max_signal_latency_ms: null } };
  const verdict = replayCloudCoworkOrderedChildrenRecording(recording);
  if (!verdict.pass) fail(verdict.failures.join('; '));
  return recording;
}

function sanitizeCloudCoworkOrderedChildrenRecording(input) {
  if (!replayCloudCoworkOrderedChildrenRecording(input).pass) fail('cannot sanitize invalid original');
  const session = 'cse_SanitizedOrderedFixture';
  const parent = `ax-cowork:${session}:8`;
  const children = [`ax-cowork-child:${'a'.repeat(32)}`, `ax-cowork-child:${'b'.repeat(32)}`];
  const canonicalTime = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
      || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
      fail('invalid timestamp in original');
    }
    return value;
  };
  const rows = input.ax_lifecycle.map(row => ({
    poll_index: row.poll_index, t_ms: row.t_ms, session_id: session,
    model: MODEL, manual_mode: true, native_turn_id: parent,
    history_sha256: 'c'.repeat(64), state: row.state,
  }));
  const derived = reduce(rows, { session_id: session, model: MODEL,
    first_child_id: children[0], second_child_id: children[1] });
  // Construct every level from known fields. A replay-green original may still carry
  // unknown private capture metadata, which must never cross into the bank candidate.
  const output = {
    version: 1, capture_contract: 1, provider: 'claude_cloud_cowork',
    bank_provider: 'claude-cloud-cowork', source: 'local', execution_mode: 'cloud',
    scenario: 'sequential-sub-agent', run_id: 'cloud-cowork-ordered-sanitized',
    recorded_at: canonicalTime(input.recorded_at),
    watch_link: { kind: 'ide_agent', provider: 'claude_cloud_cowork', source: 'local',
      surface: 'cowork', execution_mode: 'cloud', session_id: session,
      linked_at: canonicalTime(input.watch_link?.linked_at) },
    session_id: session, model: MODEL, model_source: 'native_ax_popup',
    first_child_id: children[0], second_child_id: children[1],
    ax_lifecycle: rows, poll_count: rows.length,
    max_poll_gap_ms: derived.max_poll_gap_ms, runtime_events: derived.edges,
    cua_bounds: {
      send: { source: 'native_cua', marker_semantics: 'native_send_click',
        session_id: session, t_ms: input.cua_bounds.send.t_ms },
      late_final: { source: 'native_cua', marker_semantics: 'numbered_terminal_late_read',
        session_id: session, done_marker_exact: true, numbered_message_9_of_9: true,
        stop_absent: true, t_ms: input.cua_bounds.late_final.t_ms },
    },
    served_child_feed_verified: false,
    observation_time_semantics: 'poll_command_start_lower_bound',
    latency_claim: 'none_ax_order_only',
    expected: { clears: true, outcome: 'done', max_signal_latency_ms: null },
  };
  if (!replayCloudCoworkOrderedChildrenRecording(output).pass
    || JSON.stringify(output).includes(input.session_id)
    || JSON.stringify(output).includes(input.first_child_id)
    || JSON.stringify(output).includes(input.second_child_id)) fail('sanitized replay or redaction failed');
  return output;
}

module.exports = { observeCloudCoworkOrderedChildrenFrame: observeFrame,
  buildCloudCoworkOrderedChildrenRecording, replayCloudCoworkOrderedChildrenRecording,
  sanitizeCloudCoworkOrderedChildrenRecording };
