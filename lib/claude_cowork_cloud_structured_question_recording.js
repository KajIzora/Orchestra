'use strict';

// A separate, fail-closed projection of the native Cloud Cowork AX channel. The
// ordinary question reducer handles one card; a multi-step AskUserQuestion must
// retain the parent gate while the card changes from step 1 to step 2.
const crypto = require('node:crypto');

const sha = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const SESSION = /^cse_[A-Za-z0-9]{1,160}$/;
const LATENCY_MS = 10000;
const TYPES = ['parent_working', 'needs_input_1', 'needs_input_2', 'continue', 'parent_done'];
const CUA_MARKERS = ['send_click', 'first_two_option_card_visible',
  'second_two_option_card_visible', 'second_answer_click',
  'numbered_assistant_terminal_visible'];
const fail = reason => { throw new Error(`cloud Cowork structured question refusal: ${reason}`); };
const strings = row => [row?.title, row?.description, row?.value_preview]
  .filter(value => typeof value === 'string' && value && value !== 'missing value');
const exact = (rows, value) => rows.filter(row => strings(row).includes(value));
const frameContains = (outer, inner) => outer && inner
  && ['x', 'y', 'w', 'h'].every(key => Number.isFinite(outer[key]) && Number.isFinite(inner[key]))
  && outer.w > 0 && outer.h > 0 && inner.w > 0 && inner.h > 0
  && inner.x >= outer.x && inner.y >= outer.y
  && inner.x + inner.w <= outer.x + outer.w
  && inner.y + inner.h <= outer.y + outer.h;

function messageGroups(rows) {
  const groups = [];
  for (let i = 0; i < rows.length; i += 1) {
    const match = String(rows[i]?.description || '').match(/^Message ([1-9][0-9]*) of ([1-9][0-9]*)$/);
    if (!match) continue;
    const next = rows.findIndex((row, index) => index > i
      && /^Message [1-9][0-9]* of [1-9][0-9]*$/.test(String(row?.description || '')));
    const segment = rows.slice(i + 1, next < 0 ? rows.length : next);
    groups.push({ ordinal: Number(match[1]), total: Number(match[2]), segment });
  }
  if (!groups.length || groups.some(group => group.total !== groups[0].total)
    || groups.some((group, i) => group.ordinal !== i + 1)) fail('numbered message inventory ambiguous');
  return groups;
}

function context(rows, receipt) {
  if (!Array.isArray(rows)) fail('missing native AX frame');
  const pages = rows.filter(row => row?.role === 'AXWebArea'
    && /^https:\/\/claude\.ai\/cowork\/cse_[A-Za-z0-9]{1,160}$/.test(String(row.url || '')));
  if (pages.length !== 1 || pages[0].url !== `https://claude.ai/cowork/${receipt.session_id}`) {
    fail('foreign or ambiguous exact Cowork session');
  }
  const models = rows.filter(row => row?.role === 'AXPopUpButton'
    && row.description === `Model: ${receipt.model}`);
  if (models.length !== 1 || rows.filter(row => row?.role === 'AXPopUpButton'
    && /^Model: /.test(String(row.description || ''))).length !== 1) fail('native model drift');
  if (rows.filter(row => row?.role === 'AXPopUpButton' && row.title === 'Manual').length !== 1) {
    fail('native Manual mode missing');
  }
  if (rows.filter(row => ['AXButton', 'AXPopUpButton'].includes(row?.role)
    && (row.title === receipt.folder || row.description === receipt.folder)).length !== 1) {
    fail('connected disposable folder missing');
  }
  const stop = rows.filter(row => row?.role === 'AXButton' && row.description === 'Stop response').length;
  if (stop > 1) fail('ambiguous parent Stop control');
  return { groups: messageGroups(rows), stop: stop === 1 };
}

function questionCard(rows, streaming) {
  const candidates = rows.filter(row => row?.role === 'AXGroup'
    && typeof row.description === 'string' && row.description.trim().endsWith('?')
    && row.description.length <= 500 && row.frame?.y >= streaming.y + streaming.h
    && rows.filter(item => item?.role === 'AXStaticText'
      && item.value_preview === row.description && frameContains(row.frame, item.frame)).length === 1);
  if (candidates.length === 0) return null;
  if (candidates.length !== 1) fail('multiple native question cards');
  const card = candidates[0];
  const inside = (role, predicate) => rows.filter(row => row?.role === role
    && frameContains(card.frame, row.frame) && predicate(row));
  const steps = inside('AXStaticText', row => /^[1-9][0-9]* of [1-9][0-9]*$/.test(String(row.value_preview || '')));
  if (steps.length !== 1 || !['1 of 2', '2 of 2'].includes(steps[0].value_preview)
    || inside('AXButton', row => row.description === 'Previous question').length !== 1
    || inside('AXButton', row => row.description === 'Next question').length !== 1
    || inside('AXButton', row => row.description === 'Minimize').length !== 1) {
    fail('native two-step question controls incomplete');
  }
  const step = Number(steps[0].value_preview[0]);
  const controls = inside('AXCheckBox', () => true);
  if (controls.length === 0) return { kind: 'partial_question', step };
  if (controls.length !== 2 || controls.some(row => row.value_preview !== '0')
    || inside('AXTextField', row => row.description === 'Something else').length !== 1
    || inside('AXButton', row => row.title === 'Skip').length !== 1) {
    fail('native question options incomplete or ambiguous');
  }
  const labels = controls.map(row => {
    const match = String(row.title || '').match(/^(.{1,80}) Choose (.{1,80})$/);
    return match && match[1].toLowerCase() === match[2].toLowerCase() ? match[1] : '';
  });
  if (labels.some(label => !label) || new Set(labels).size !== 2) fail('native question labels ambiguous');
  return { kind: 'question', step, question_hash: sha(card.description),
    option_hashes: labels.map(sha).sort() };
}

function projectFrame(raw, receipt, answers) {
  if (!Number.isFinite(raw?.t_ms) || !Number.isSafeInteger(raw.t_ms)) fail('invalid native AX time');
  const rows = raw.rows;
  const { groups, stop } = context(rows, receipt);
  const latest = groups.at(-1);
  const baseline = latest.ordinal === receipt.user_ordinal - 1
    && latest.ordinal % 2 === 0 && latest.total === latest.ordinal && !stop;
  if (baseline) return { t_ms: raw.t_ms, kind: 'baseline', prior_ordinal: latest.ordinal };
  const user = groups.find(group => group.ordinal === receipt.user_ordinal);
  // The first active frame can omit the user's numbered AXGroup while its
  // Current streaming message already exposes the exact heading and prompt.
  const virtualUser = !user && latest.ordinal === receipt.user_ordinal - 1
    && latest.total === receipt.user_ordinal && stop;
  const userSegment = user?.segment || rows.slice(rows.findIndex(row =>
    row?.role === 'AXGroup' && row.description === 'Currently streaming message') + 1);
  if ((!user && !virtualUser)
    || (user && ![receipt.user_ordinal, receipt.user_ordinal + 1].includes(user.total))
    || receipt.user_ordinal % 2 !== 1
    || userSegment.filter(row => row?.role === 'AXHeading'
      && String(row.title || '').startsWith(`You said: ${receipt.prompt_marker}`)).length !== 1
    || !userSegment.some(row => row?.role === 'AXStaticText'
      && String(row.value_preview || '').startsWith(receipt.prompt_marker))) {
    fail('exact numbered parent prompt missing');
  }
  const turn = `ax-cowork:${receipt.session_id}:${receipt.user_ordinal}`;
  const assistant = groups.find(group => group.ordinal === receipt.user_ordinal + 1);
  if (assistant) {
    if (groups.at(-1) !== assistant || stop
      || assistant.segment.filter(row => row?.role === 'AXHeading'
        && String(row.title || '').startsWith('Claude responded:')).length !== 1
      || assistant.segment.filter(row => row?.role === 'AXStaticText'
        && row.value_preview === receipt.response_marker).length !== 1
      || assistant.segment.filter(row => row?.role === 'AXStaticText'
        && row.value_preview === `You chose ${answers[0].choice} and ${answers[1].choice}.`).length !== 1) {
      fail('numbered parent terminal does not bind both answers');
    }
    return { t_ms: raw.t_ms, kind: 'terminal', native_turn_id: turn,
      response_hash: sha(`You chose ${answers[0].choice} and ${answers[1].choice}.`),
      marker_hash: sha(receipt.response_marker) };
  }
  if (!stop || (!virtualUser && latest !== user)) fail('parent active identity or Stop control missing');
  const streaming = rows.filter(row => row?.role === 'AXGroup'
    && row.description === 'Currently streaming message');
  if (streaming.length !== 1 || !streaming[0].frame) fail('current streaming parent missing');
  const card = questionCard(rows, streaming[0].frame);
  if (card) return { t_ms: raw.t_ms, native_turn_id: turn, ...card };
  if (rows.some(row => row?.role === 'AXCheckBox'
    && / Choose /.test(String(row.title || '')))) fail('unbound native question controls');
  return { t_ms: raw.t_ms, kind: 'parent_active', native_turn_id: turn };
}

function questionId(turn, card) {
  return `ax-cowork-structured-question:${sha(JSON.stringify([
    turn, card.step, card.question_hash, card.option_hashes,
  ])).slice(0, 32)}`;
}

function reduce(rows, answers) {
  if (!Array.isArray(rows) || rows.length < 5) fail('missing native AX lifecycle');
  let phase = 'baseline', turn = '', prior = -1, q1 = '', q2 = '';
  const events = [];
  const emit = (type, row, question_id = '') => events.push({ type, t_ms: row.t_ms,
    state: type === 'parent_working' || type === 'continue' ? 'working'
      : type === 'parent_done' ? 'done' : 'needs_input',
    native_turn_id: turn, ...(question_id ? { question_id } : {}) });
  for (const row of rows) {
    if (!Number.isSafeInteger(row?.t_ms) || row.t_ms <= prior) fail('non-monotonic native AX time');
    prior = row.t_ms;
    if (phase === 'baseline') {
      if (row.kind !== 'baseline') fail('missing settled baseline');
      phase = 'await_parent';
      continue;
    }
    if (phase === 'await_parent') {
      if (row.kind !== 'parent_active' || !row.native_turn_id.endsWith(`:${rows[0].prior_ordinal + 1}`)) {
        fail('missing exact active parent turn');
      }
      turn = row.native_turn_id; phase = 'working'; emit('parent_working', row); continue;
    }
    if (row.native_turn_id !== turn) fail('native parent turn drift');
    if (phase === 'working') {
      if (row.kind === 'parent_active') continue;
      if (row.kind !== 'question' || row.step !== 1) fail('first native question missing');
      q1 = questionId(turn, row); phase = 'question_1'; emit('needs_input_1', row, q1); continue;
    }
    if (phase === 'question_1') {
      if (row.kind === 'question' && row.step === 1 && questionId(turn, row) === q1) continue;
      if (row.t_ms <= answers[0].t_ms) fail('first native gate cleared before first CUA answer');
      if (row.kind === 'partial_question' && row.step === 2) { phase = 'question_2_partial'; continue; }
      if (row.kind !== 'question' || row.step !== 2) fail('first answer did not lead to second native question');
      q2 = questionId(turn, row); phase = 'question_2'; emit('needs_input_2', row, q2); continue;
    }
    if (phase === 'question_2_partial') {
      if (row.kind === 'partial_question' && row.step === 2) continue;
      if (row.kind !== 'question' || row.step !== 2) fail('second question partial frame did not settle');
      q2 = questionId(turn, row); phase = 'question_2'; emit('needs_input_2', row, q2); continue;
    }
    if (phase === 'question_2') {
      if (row.kind === 'question' && row.step === 2 && questionId(turn, row) === q2) continue;
      if (row.t_ms <= answers[1].t_ms) fail('second native gate cleared before second CUA answer');
      if (row.kind !== 'parent_active') fail('second answer lacks active parent continuation');
      phase = 'answered'; emit('continue', row); continue;
    }
    if (phase === 'answered') {
      if (row.kind === 'parent_active') continue;
      if (row.kind !== 'terminal') fail('parent completion lacks numbered terminal');
      phase = 'done'; emit('parent_done', row); continue;
    }
    if (phase === 'done' && row.kind !== 'terminal') fail('parent terminal regressed');
  }
  if (phase !== 'done' || !q1 || !q2 || q1 === q2 || events.length !== 5) {
    fail('incomplete two-question parent lifecycle');
  }
  return { events, turn, questions: [q1, q2] };
}

function groundTruth(receipt, rows, derived) {
  const gt = receipt.ground_truth;
  if (gt?.source !== 'native_cua' || !Number.isSafeInteger(gt.send_at)
    || !Number.isSafeInteger(gt.terminal_at)
    || !Array.isArray(gt.views) || gt.views.length !== 2
    || !Array.isArray(gt.answers) || gt.answers.length !== 2) fail('missing independent CUA journal');
  const [v1, v2] = gt.views, [a1, a2] = gt.answers;
  if (gt.send_at <= rows[0].t_ms || gt.send_at >= rows[1].t_ms
    || ![v1, v2].every((view, i) => view?.step === i + 1
      && Number.isSafeInteger(view.t_ms) && typeof view.question === 'string'
      && Array.isArray(view.options) && view.options.length === 2
      && view.options.every(option => typeof option === 'string' && option))
    || ![a1, a2].every((answer, i) => answer?.step === i + 1
      && Number.isSafeInteger(answer.t_ms) && typeof answer.choice === 'string')
    || !(gt.send_at < v1.t_ms && v1.t_ms <= a1.t_ms && a1.t_ms <= v2.t_ms
      && v2.t_ms < a2.t_ms && a2.t_ms < gt.terminal_at)) {
    fail('native CUA action order invalid');
  }
  for (let i = 0; i < 2; i += 1) {
    const view = gt.views[i], answer = gt.answers[i];
    const card = rows.find(row => row.kind === 'question' && row.step === i + 1);
    if (!card || card.question_hash !== sha(view.question)
      || JSON.stringify(card.option_hashes) !== JSON.stringify(view.options.map(sha).sort())
      || !view.options.includes(answer.choice)
      || questionId(derived.turn, card) !== derived.questions[i]) {
      fail('native CUA question or answer does not join exact AX card');
    }
  }
  const terminal = rows.find(row => row.kind === 'terminal');
  if (terminal?.response_hash !== sha(`You chose ${a1.choice} and ${a2.choice}.`)) {
    fail('native terminal differs from two selected answers');
  }
  const times = [gt.send_at, v1.t_ms, v2.t_ms, a2.t_ms, gt.terminal_at];
  return derived.events.map((event, i) => ({ type: TYPES[i], t_ms: times[i],
    native_turn_id: derived.turn,
    ...(i === 1 || i === 2 ? { question_id: derived.questions[i - 1] } : {}),
    source: 'native_cua', marker_semantics: CUA_MARKERS[i] }));
}

function replayCloudCoworkStructuredQuestionRecording(recording) {
  const failures = [];
  let derived;
  try {
    if (recording?.capture_contract !== 1 || recording?.provider !== 'claude_cloud_cowork'
      || recording?.scenario !== 'complex-question' || recording?.source !== 'local'
      || recording?.execution_mode !== 'cloud' || recording?.model_source !== 'native_ax_popup'
      || recording?.expected?.max_signal_latency_ms !== LATENCY_MS
      || recording?.expected?.outcome !== 'done' || recording?.expected?.clears !== true
      || !SESSION.test(recording?.watch_link?.session_id || '')
      || recording?.watch_link?.provider !== 'claude_cloud_cowork'
      || !recording.model) fail('wrong structured question contract');
    const rows = recording.ax_lifecycle;
    const answers = recording.question_answers;
    if (!Array.isArray(rows) || rows.some(row => row?.model_hash !== sha(recording.model)
      || !/^[0-9a-f]{64}$/.test(String(row.folder_hash || '')))
      || new Set(rows.map(row => row.folder_hash)).size !== 1) {
      fail('native model or connected folder source changed');
    }
    if (!Array.isArray(answers) || answers.length !== 2
      || answers.some((answer, i) => answer?.step !== i + 1
        || answer.source !== 'native_cua' || !Number.isSafeInteger(answer.t_ms)
        || !/^[0-9a-f]{64}$/.test(String(answer.choice_hash || '')))
      || answers[0].t_ms >= answers[1].t_ms) {
      fail('missing independent answer receipts');
    }
    derived = reduce(rows, answers);
    if (derived.turn !== recording.native_turn_id
      || derived.turn !== `ax-cowork:${recording.watch_link.session_id}:${recording.user_ordinal}`
      || JSON.stringify(recording.runtime_events) !== JSON.stringify(derived.events)
      || JSON.stringify(recording.question_ids) !== JSON.stringify(derived.questions)) {
      fail('stored runtime events or native question identities differ from replay');
    }
    const cards = derived.questions.map((id, i) => rows.find(row =>
      row.kind === 'question' && row.step === i + 1 && questionId(derived.turn, row) === id));
    if (cards.some((card, i) => !card?.option_hashes.includes(answers[i].choice_hash))
      || answers[0].t_ms < derived.events[1].t_ms
      || answers[1].t_ms < derived.events[2].t_ms
      || rows.at(-1)?.response_hash !== recording.final_response_hash
      || rows.at(-1)?.marker_hash !== recording.response_marker_hash) {
      fail('answers or numbered terminal are not bound to native source');
    }
    const signals = recording.user_signals;
    if (!Array.isArray(signals) || signals.length !== TYPES.length
      || signals.some((signal, i) => signal?.type !== TYPES[i]
        || signal?.source !== 'native_cua'
        || signal?.marker_semantics !== CUA_MARKERS[i]
        || signal?.native_turn_id !== derived.turn
        || !Number.isSafeInteger(signal.t_ms)
        || (i === 1 || i === 2 ? signal.question_id !== derived.questions[i - 1]
          : signal.question_id !== undefined))
      || signals[0].t_ms >= derived.events[0].t_ms
      || signals[1].t_ms > answers[0].t_ms
      || signals[2].t_ms < answers[0].t_ms
      || signals[3].t_ms !== answers[1].t_ms
      || signals[4].t_ms <= answers[1].t_ms) fail('native CUA signal identity or order invalid');
    const deltas = signals.map((signal, i) => {
      const delta_ms = derived.events[i].t_ms - signal.t_ms;
      if (Math.abs(delta_ms) > LATENCY_MS) failures.push(`${signal.type} exceeds native latency bound`);
      return { type: signal.type, user_t_ms: signal.t_ms,
        orchestra_t_ms: derived.events[i].t_ms, delta_ms,
        status: Math.abs(delta_ms) <= LATENCY_MS ? 'ok' : 'fail' };
    });
    return { provider: 'claude_cloud_cowork', scenario: 'complex-question', mode: 'ax',
      cleared: derived.events.at(-1).type === 'parent_done', outcome: 'done',
      false_clear: false, pass: failures.length === 0, failures,
      orchestra_signals: derived.events, signal_deltas: deltas };
  } catch (error) {
    failures.push(String(error.message || error));
    return { provider: 'claude_cloud_cowork', scenario: 'complex-question', mode: 'ax',
      cleared: false, outcome: 'unknown', false_clear: null, pass: false,
      failures, orchestra_signals: derived?.events || [], signal_deltas: [] };
  }
}

function buildCloudCoworkStructuredQuestionRecording(receipt) {
  if (receipt?.capture_contract !== 1 || receipt?.provider !== 'claude_cloud_cowork'
    || receipt?.scenario !== 'complex-question' || receipt?.source !== 'local'
    || receipt?.execution_mode !== 'cloud' || !SESSION.test(receipt?.session_id || '')
    || !Number.isInteger(receipt?.user_ordinal) || receipt.user_ordinal < 3
    || receipt.user_ordinal % 2 !== 1 || !receipt?.created_at
    || !receipt?.model || !receipt?.folder || !receipt?.prompt_marker
    || !receipt?.response_marker) fail('wrong structured question capture contract');
  const answers = receipt.ground_truth?.answers;
  if (!Array.isArray(answers) || answers.length !== 2) fail('missing two CUA answers');
  const rows = (receipt.observations || []).map(raw => ({
    ...projectFrame(raw, receipt, answers),
    model_hash: sha(receipt.model), folder_hash: sha(receipt.folder),
  }));
  const derived = reduce(rows, answers);
  const signals = groundTruth(receipt, rows, derived);
  const recording = { version: 1, capture_contract: 1,
    provider: 'claude_cloud_cowork', bank_provider: 'claude-cloud-cowork',
    scenario: 'complex-question', source: 'local', execution_mode: 'cloud',
    run_id: `cloud-cowork-structured-${sha(`${receipt.session_id}:${receipt.created_at}`).slice(0, 16)}`,
    recorded_at: receipt.created_at,
    watch_link: { kind: 'ide_agent', provider: 'claude_cloud_cowork',
      source: 'local', surface: 'cowork', execution_mode: 'cloud',
      session_id: receipt.session_id, linked_at: receipt.created_at },
    model: receipt.model, model_source: 'native_ax_popup',
    user_ordinal: receipt.user_ordinal, native_turn_id: derived.turn,
    question_ids: derived.questions,
    question_answers: answers.map(answer => ({ step: answer.step,
      t_ms: answer.t_ms, choice_hash: sha(answer.choice), source: 'native_cua' })),
    final_response_hash: rows.at(-1).response_hash,
    response_marker_hash: rows.at(-1).marker_hash,
    ax_lifecycle: rows, runtime_events: derived.events, user_signals: signals,
    expected: { clears: true, outcome: 'done', max_signal_latency_ms: LATENCY_MS } };
  const result = replayCloudCoworkStructuredQuestionRecording(recording);
  if (!result.pass) fail(result.failures.join('; '));
  return recording;
}

function sanitizeCloudCoworkStructuredQuestionRecording(recording) {
  const source = replayCloudCoworkStructuredQuestionRecording(recording);
  if (!source.pass) fail('cannot sanitize non-replayable recording');
  const copy = structuredClone(recording);
  const oldSession = copy.watch_link.session_id;
  const session = `cse_${sha(oldSession).slice(0, 24)}`;
  const oldTurn = copy.native_turn_id, turn = `ax-cowork:${session}:${copy.user_ordinal}`;
  copy.watch_link.session_id = session;
  copy.native_turn_id = turn;
  for (const row of copy.ax_lifecycle) {
    if (row.native_turn_id) row.native_turn_id = turn;
  }
  copy.question_ids = copy.ax_lifecycle.filter(row => row.kind === 'question')
    .reduce((ids, row) => { if (!ids[row.step - 1]) ids[row.step - 1] = questionId(turn, row); return ids; }, []);
  for (const event of [...copy.runtime_events, ...copy.user_signals]) {
    event.native_turn_id = turn;
    if (event.question_id) event.question_id = copy.question_ids[event.type.endsWith('_1') ? 0 : 1];
  }
  if (JSON.stringify(copy).includes(oldSession)
    || !replayCloudCoworkStructuredQuestionRecording(copy).pass) fail('sanitized replay lost native joins');
  return copy;
}

module.exports = { buildCloudCoworkStructuredQuestionRecording,
  replayCloudCoworkStructuredQuestionRecording,
  sanitizeCloudCoworkStructuredQuestionRecording,
  projectCloudCoworkStructuredQuestionFrame: projectFrame };
