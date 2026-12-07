'use strict';

const crypto = require('node:crypto');
const { cloudCoworkTurnIdentity, reduceCloudCoworkAxLifecycle } = require('./claude_cowork_cloud_runtime');

const sha = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const fail = message => { throw new Error(`cloud Cowork recording refusal: ${message}`); };

const EXPECTED = Object.freeze({
  'happy-path': { prompts: 1, responses: 1, cancel: false },
  'happy-path-again': { prompts: 2, responses: 2, cancel: false },
  canceled: { prompts: 2, responses: 1, cancel: true },
  question: { prompts: 1, responses: 1, cancel: false },
});

const EXPECTED_SIGNALS = Object.freeze({
  'happy-path': ['prompt', 'done'],
  'happy-path-again': ['prompt', 'done', 'prompt', 'done'],
  canceled: ['prompt', 'cancel', 'done_to_working', 'prompt', 'done'],
  question: ['prompt', 'needs_input', 'continue', 'done'],
});

function independentGroundTruth(receipt) {
  const journal = receipt.ground_truth;
  if (!journal || journal.source !== 'native_driver_action_journal'
    || journal.session_id !== receipt.session_id || journal.scenario !== receipt.scenario
    || journal.model !== semanticObservations(receipt).model || !Array.isArray(journal.actions)
    || !Array.isArray(journal.signals)) fail('missing independent ground truth journal');
  const promptActions = journal.actions.filter(item => item?.type === 'prompt_send');
  const cancelActions = journal.actions.filter(item => item?.type === 'cancel_send');
  const answerActions = journal.actions.filter(item => item?.type === 'question_answer');
  if (promptActions.length !== EXPECTED[receipt.scenario].prompts
    || cancelActions.length !== (EXPECTED[receipt.scenario].cancel ? 1 : 0)
    || answerActions.length !== (receipt.scenario === 'question' ? 1 : 0)
    || (receipt.scenario === 'question' && (answerActions[0]?.source !== 'native_cua'
      || !/^ax-cowork-question:[a-f0-9]{32}$/.test(String(answerActions[0]?.request_id || ''))
      || !/^ax-cowork:cse_[A-Za-z0-9]{1,160}:[1-9][0-9]*$/.test(String(answerActions[0]?.native_turn_id || ''))))
    || journal.actions.some(item => !Number.isFinite(item?.t_ms))) fail('invalid native action journal');
  let prior = -1;
  const signals = journal.signals.map(item => {
    if (!item || !EXPECTED_SIGNALS[receipt.scenario].includes(item.type)
      || typeof item.label !== 'string' || !item.label
      || !Number.isFinite(item.t_ms) || item.t_ms < prior) fail('invalid ground truth journal');
    prior = item.t_ms;
    const identity = cloudCoworkTurnIdentity(item, receipt.session_id);
    return { type: item.type, label: item.label, t_ms: item.t_ms,
      identity_observed_t_ms: Number.isFinite(item.identity_observed_t_ms) ? item.identity_observed_t_ms : item.t_ms,
      ...identity,
      gt_source: 'driver_action_journal', gt_precision: 'definitive' };
  });
  if (JSON.stringify(signals.map(item => item.type)) !== JSON.stringify(EXPECTED_SIGNALS[receipt.scenario])) {
    fail('ground truth journal does not match scenario');
  }
  if (receipt.scenario === 'question' && (signals[1].t_ms > answerActions[0].t_ms
    || signals[2].t_ms !== answerActions[0].t_ms
    || signals[2].identity_observed_t_ms < signals[2].t_ms
    || signals[1].native_turn_id !== signals[2].native_turn_id
    || answerActions[0].native_turn_id !== signals[1].native_turn_id)) {
    fail('question answer is not bound to the observed native gate');
  }
  return signals;
}

function validatedObservationSeries(receipt) {
  if (!Array.isArray(receipt?.observations) || receipt.observations.length < 2) fail('missing lifecycle observations');
  let prior = -1;
  const rows = [], gaps = [], pending = [];
  const structural = Array.isArray(receipt.structural_observations)
    ? receipt.structural_observations : [];
  const fresh = structural.filter(item => item?.source === 'native_ax_fresh_task'
    && item.ready === true && item.url === 'https://claude.ai/new'
    && item.manual_mode === true && item.message_count === 0);
  const freshFolder = fresh[0]?.folder;
  for (const [index, item] of receipt.observations.entries()) {
    if (!item || !Number.isFinite(item.t_ms) || item.t_ms < prior) fail('non-monotonic observation time');
    prior = item.t_ms;
    if (item.source_available !== true) {
      if (rows.length) pending.push({ index, item });
      continue;
    }
    if (pending.length) {
      const before = rows.at(-1), after = item;
      const questionAnswer = receipt.ground_truth?.actions?.find(action =>
        action?.type === 'question_answer');
      // After the independently timed native answer, Electron can expose a
      // virtualized assistant placeholder before committing the numbered
      // terminal. Those reads carry no lifecycle edge. Permit only this exact
      // gate→same-turn terminal interval with a structurally pinned source.
      const answeredQuestionGap = receipt.scenario === 'question'
        && before?.needs_input === true && before.pending_gates?.length === 1
        && questionAnswer?.source === 'native_cua'
        && questionAnswer.request_id === before.pending_gates[0].request_id
        && questionAnswer.native_turn_id === before.native_turn_id
        && Number.isFinite(questionAnswer.t_ms)
        && questionAnswer.t_ms >= before.t_ms
        && questionAnswer.t_ms < pending[0].item.t_ms
        && after?.done === true && after.generating === false
        && after.session_id === receipt.session_id
        && after.native_turn_id === before.native_turn_id
        && Number(after.native_sequence) === Number(before.native_sequence) + 1
        && before.prompt_observed_count === 1 && before.response_observed_count === 0
        && after.prompt_observed_count === 1 && after.response_observed_count === 1
        && before.model === after.model && before.manual_mode && after.manual_mode;
      if (answeredQuestionGap) {
        const gateProof = structural[receipt.observations.indexOf(before)];
        const afterProof = structural[index];
        // This recovery is only valid when the last available gate frame
        // exposed the owned folder name. Match every unavailable frame and
        // the terminal back to that frame, not merely to each other.
        const ownedFolder = gateProof?.context_folder_rows?.[0];
        const ownedOrdinal = Number(before.native_sequence);
        const terminalGroups = Array.isArray(afterProof?.message_groups)
          ? afterProof.message_groups : [];
        const terminalAssistant = terminalGroups.filter(group =>
          group?.ordinal === ownedOrdinal + 1);
        if (gateProof?.source !== 'native_ax_structure'
          || gateProof.t_ms !== before.t_ms
          || gateProof.session_match !== true
          || gateProof.session_id !== receipt.session_id
          || gateProof.model_count !== 1 || gateProof.model !== before.model
          || gateProof.manual_mode !== true || gateProof.folder_count !== 0
          || !Array.isArray(gateProof.context_folder_rows)
          || gateProof.context_folder_rows.length !== 1
          || typeof ownedFolder !== 'string' || !ownedFolder
          || afterProof?.source !== 'native_ax_structure'
          || afterProof.t_ms !== after.t_ms
          || afterProof.session_match !== true
          || afterProof.session_id !== receipt.session_id
          || afterProof.model_count !== 1 || afterProof.model !== after.model
          || afterProof.manual_mode !== true || afterProof.stop_count !== 0
          || afterProof.folder_count !== gateProof.folder_count
          || JSON.stringify(afterProof.context_folder_rows)
            !== JSON.stringify(gateProof.context_folder_rows)
          || terminalAssistant.length !== 1
          || terminalAssistant[0].user_heading_count !== 0
          || terminalAssistant[0].assistant_heading_count !== 1
          || terminalAssistant[0].prompt_marker_indexes?.length !== 0) {
          fail('source unavailable after lifecycle observation');
        }
        for (const { index: gapIndex, item: gap } of pending) {
          const proof = structural[gapIndex];
          const groups = Array.isArray(proof?.message_groups) ? proof.message_groups : [];
          if (gap.source_error !== 'native_message_inventory_virtualized'
            || gap.t_ms <= questionAnswer.t_ms || gap.t_ms >= after.t_ms
            || proof?.source !== 'native_ax_structure' || proof.t_ms !== gap.t_ms
            || proof.session_match !== true || proof.session_id !== receipt.session_id
            || proof.manual_mode !== true || proof.model_count !== 1
            || proof.model !== before.model || ![0, 1].includes(proof.stop_count)
            || proof.folder_count !== gateProof.folder_count
            || JSON.stringify(proof.context_folder_rows)
              !== JSON.stringify(gateProof.context_folder_rows)
            || groups.some(group => group?.ordinal > ownedOrdinal + 1
              || (group?.ordinal === ownedOrdinal + 1
                && (group.user_heading_count !== 0
                  || group.prompt_marker_indexes?.length > 0)))
            || !groups.some(group => group?.ordinal === ownedOrdinal
              && group.user_heading_count === 1
              && group.prompt_marker_indexes?.includes(0))) {
            fail('source unavailable after lifecycle observation');
          }
          gaps.push({ t_ms: gap.t_ms, source_error: gap.source_error,
            source: 'native_ax_structure', phase: 'after_question_answer' });
        }
        pending.length = 0;
        rows.push(item);
        continue;
      }
      // Only the observed seed-done -> same-cse follow-up-active transition may
      // contain incomplete native render frames. They supply NO lifecycle edge.
      // Unknowns during an active turn, foreign context and trailing loss refuse.
      if (receipt.scenario !== 'happy-path-again' || !before?.done || before.generating
        || before.prompt_observed_count !== 1 || before.response_observed_count !== 1
        || before.native_sequence !== '2' || before.session_id !== receipt.session_id
        || !after.generating || after.done || after.prompt_observed_count !== 2
        || after.response_observed_count !== 1 || after.native_sequence !== '3'
        || after.session_id !== receipt.session_id || before.model !== after.model
        || !before.manual_mode || !after.manual_mode || !freshFolder
        || fresh.some(proof => proof.folder !== freshFolder || proof.model !== before.model)) {
        fail('source unavailable after lifecycle observation');
      }
      for (const { index: gapIndex, item: gap } of pending) {
        const proof = structural[gapIndex];
        const folders = Array.isArray(proof?.context_folder_rows)
          ? proof.context_folder_rows : [];
        const groups = Array.isArray(proof?.message_groups) ? proof.message_groups : [];
        const folderMatch = (proof?.folder_count === 1 && folders.length === 0)
          || (proof?.folder_count === 0 && folders.length === 1 && folders[0] === freshFolder);
        if (!['prompt_marker_ambiguous', 'native_message_heading_ambiguous'].includes(gap.source_error)
          || gap.t_ms <= before.t_ms || gap.t_ms >= after.t_ms
          || proof?.source !== 'native_ax_structure' || proof.t_ms !== gap.t_ms
          || proof.session_match !== true || proof.session_id !== receipt.session_id
          || proof.manual_mode !== true || proof.model_count !== 1
          || proof.model !== before.model || ![0, 1].includes(proof.stop_count)
          || !folderMatch
          || groups.some(group => ![1, 2, 3].includes(group?.ordinal))) {
          fail('source unavailable after lifecycle observation');
        }
        gaps.push({ t_ms: gap.t_ms, source_error: gap.source_error,
          source: 'native_ax_structure' });
      }
      pending.length = 0;
    }
    // Available rows are never trimmed: foreign or malformed identity/source data is validated
    // by semanticObservations and the production reducer below.
    rows.push(item);
  }
  if (pending.length) fail('source unavailable after lifecycle observation');
  if (!rows.length) fail('no available lifecycle observations');
  Object.defineProperty(rows, 'source_gaps', { value: gaps });
  return rows;
}

function semanticObservations(receipt) {
  if (!receipt || receipt.capture_contract !== 1 || receipt.provider !== 'claude_cloud_cowork'
    || receipt.execution_mode !== 'cloud' || receipt.source !== 'local') fail('wrong contract or source');
  const expected = EXPECTED[receipt.scenario];
  if (!expected) fail('unsupported scenario');
  if (!/^cse_[A-Za-z0-9]{1,160}$/.test(receipt.session_id || '')) fail('invalid session identity');
  let model = '', carriedModel = false;
  const observations = validatedObservationSeries(receipt);
  const freshModelProofs = Array.isArray(receipt.structural_observations)
    ? receipt.structural_observations.filter(item => item?.source === 'native_ax_fresh_task'
      && item.ready === true && item.url === 'https://claude.ai/new'
      && item.manual_mode === true && item.message_count === 0) : [];
  // Repeated consistent /new reads are corroboration, not competing model
  // identities. A changed model or folder still makes the carried claim fail.
  const freshProof = freshModelProofs.at(-1) || null;
  const consistentFreshProof = freshProof && freshModelProofs.every(proof =>
    proof.model === freshProof.model && proof.folder === freshProof.folder
    && Number.isFinite(proof.t_ms) && proof.t_ms <= freshProof.t_ms);
  const rows = observations.map(item => {
    if (item.source_available !== true || item.session_id !== receipt.session_id
      || item.execution_mode !== 'cloud') fail('unavailable or mismatched observation');
    if (item.model_observation_exact) {
      if (!item.model || (model && model !== item.model)) fail('missing or drifting model');
      model = item.model;
    } else if (item.model_identity_source === 'verified_presend_same_first_action') {
      // The popup can be absent after Enter. A carried model is only as strong as this same
      // production observer's retained fresh /new source; the journal cannot supply it.
      const proof = consistentFreshProof ? freshProof : null;
      if (!item.source_qualified_presend_context || item.native_turn_sequence !== '1'
        || item.prompt_observed_count !== 1 || !item.model || !proof
        || proof.model !== item.model || !proof.folder
        || item.presend_folder_sha256 !== sha(proof.folder)) fail('unverified presend model provenance');
      if (model && model !== item.model) fail('missing or drifting model');
      model = item.model;
      carriedModel = true;
    }
    const identity = cloudCoworkTurnIdentity(item, receipt.session_id);
    return {
      t_ms: item.t_ms,
      prompt_count: Number(item.prompt_observed_count) || 0,
      response_count: Number(item.response_observed_count) || 0,
      generating: item.generating === true,
      ...(receipt.scenario === 'question' ? {
        needs_input: item.needs_input === true,
        native_state: item.needs_input === true ? 'needs_input' : item.native_state,
      } : {}),
      ...(item.needs_input === true && receipt.scenario === 'question' ? {
        native_gate_source: item.native_gate_source,
        pending_gates: Array.isArray(item.pending_gates) ? item.pending_gates.map(gate => ({
          kind: gate.kind, request_id: gate.request_id, native_turn_id: gate.native_turn_id,
        })) : [],
      } : {}),
      done: item.done === true,
      cancelled: item.cancel_observed === true,
      manual: item.manual_mode === true,
      model_observation_exact: item.model_observation_exact === true,
      observed_model_sha256: sha(item.model),
      ...(item.model_identity_source === 'verified_presend_same_first_action'
        ? { model_identity_source: item.model_identity_source,
          presend_folder_sha256: item.presend_folder_sha256 } : {}),
      ...identity,
    };
  });
  if (!model) fail('no exact model observation');
  const active = rows.filter(item => item.generating || (receipt.scenario === 'question' && item.needs_input));
  const final = rows.at(-1);
  if (!active.length) fail('no independently observed active state');
  if (!final.done || final.prompt_count !== expected.prompts || final.response_count !== expected.responses
    || !final.manual || (expected.cancel && !final.cancelled)) fail('incomplete terminal semantics');
  if (expected.cancel) {
    const cancelAt = rows.findIndex(item => item.cancelled);
    const rearmAt = rows.findIndex((item, index) => index > cancelAt && item.generating && item.prompt_count === 2);
    if (cancelAt < 0 || rearmAt < 0) fail('missing cancel or same-session rearm edge');
  }
  if (receipt.scenario === 'question') {
    const gates = rows.filter(item => item.needs_input);
    const gateIds = new Set(gates.map(item => item.pending_gates?.[0]?.request_id));
    const answer = receipt.ground_truth?.actions?.find(item => item.type === 'question_answer');
    if (!gates.length || gateIds.size !== 1 || !gateIds.has(answer?.request_id)
      || rows.at(-1)?.needs_input || rows.some(item => item.needs_input && item.done)) {
      fail('missing exact native question gate or answer clear');
    }
  }
  const carriedProof = carriedModel ? freshProof : null;
  if (carriedProof && (!Number.isFinite(carriedProof.t_ms) || carriedProof.t_ms > rows[0].t_ms)) {
    fail('unverified presend model provenance');
  }
  const modelProvenance = carriedProof ? {
    source: 'native_ax_fresh_task', url: 'https://claude.ai/new', model,
    folder_sha256: sha(carriedProof.folder), observed_t_ms: carriedProof.t_ms,
    manual_mode: true, message_count: 0,
  } : null;
  return { rows, model, expected, carriedModel, modelProvenance,
    sourceGaps: observations.source_gaps };
}

function buildCloudCoworkRecording(receipt) {
  const { rows, model, expected, carriedModel, modelProvenance, sourceGaps } = semanticObservations(receipt);
  const availableObservations = validatedObservationSeries(receipt);
  const runtime = reduceCloudCoworkAxLifecycle(receipt.session_id, availableObservations);
  const signals = independentGroundTruth(receipt);
  if (runtime.signals.length !== signals.length) fail('production and journal lifecycle lengths differ');
  for (let index = 0; index < signals.length; index += 1) {
    const actual = runtime.signals[index], expectedSignal = signals[index];
    if (actual.type !== expectedSignal.type || actual.native_turn_id !== expectedSignal.native_turn_id
      || actual.native_turn_sequence !== expectedSignal.native_turn_sequence
      || actual.native_sequence !== expectedSignal.native_sequence
      || actual.native_identity_source !== expectedSignal.native_identity_source) {
      fail(`production and journal edge identity differ at ${index}`);
    }
    if (Math.abs(actual.t_ms - expectedSignal.identity_observed_t_ms) > 10000) {
      fail(`production and journal identity clocks differ at ${index}`);
    }
  }
  const ground = signals.map(signal => ({ state: signal.type === 'prompt' ? 'generating'
    : signal.type === 'needs_input' ? 'needs_input'
      : signal.type === 'continue' || signal.type === 'done_to_working' ? 'working'
        : signal.type === 'cancel' ? 'cancelled' : 'done',
  label: signal.label, t_ms: signal.t_ms, identity_observed_t_ms: signal.identity_observed_t_ms,
  native_turn_id: signal.native_turn_id, native_turn_sequence: signal.native_turn_sequence,
  native_sequence: signal.native_sequence, native_identity_source: signal.native_identity_source }));
  const questionAnswer = receipt.scenario === 'question'
    ? receipt.ground_truth.actions.find(action => action.type === 'question_answer') : null;
  if (questionAnswer && runtime.signals.find(signal => signal.type === 'continue')?.t_ms < questionAnswer.t_ms) {
    fail('production question cleared before independent native CUA answer');
  }
  return {
    version: 1,
    capture_contract: 1,
    provider: 'claude_cloud_cowork',
    bank_provider: 'claude-cloud-cowork',
    source: 'local',
    execution_mode: 'cloud',
    scenario: receipt.scenario,
    run_id: `cloud-cowork-${sha(`${receipt.session_id}:${receipt.created_at}`).slice(0, 16)}`,
    recorded_at: receipt.created_at,
    watch_link: { kind: 'ide_agent', provider: 'claude_cloud_cowork', source: 'local',
      surface: 'cowork', execution_mode: 'cloud', session_id: receipt.session_id,
      linked_at: receipt.created_at },
    model,
    model_source: carriedModel ? 'native_ax_popup_presend_same_action' : 'native_ax_popup',
    ...(modelProvenance ? { model_provenance: modelProvenance } : {}),
    ax_lifecycle: rows,
    ...(sourceGaps?.length ? { source_gaps: sourceGaps } : {}),
    ...(receipt.scenario === 'question' ? { source_gap_count: sourceGaps?.length || 0 } : {}),
    runtime_events: runtime.signals,
    ground_truth: ground,
    user_signals: signals,
    ...(questionAnswer ? { question_answer: { source: questionAnswer.source,
      request_id: questionAnswer.request_id, native_turn_id: questionAnswer.native_turn_id,
      t_ms: questionAnswer.t_ms } } : {}),
    expected: { clears: true, gate: '', outcome: 'done', max_signal_latency_ms: 10000,
      ...(expected.cancel ? { cancel_follow_up: true } : {}) },
  };
}

function modelReplayFailures(recording, rows) {
  const failures = [];
  // New captures bind the retained model label to every source observation. Historical slots
  // predate this field and keep their existing lifecycle verdict, but cannot prove dated effort.
  if (rows.some(row => row && Object.hasOwn(row, 'observed_model_sha256'))
    && rows.some(row => row?.observed_model_sha256 !== sha(recording?.model || ''))) {
    failures.push('recorded model differs from native observed model');
  }
  const source = recording?.model_source;
  const carriedSource = 'native_ax_popup_presend_same_action';
  const carriedIdentity = 'verified_presend_same_first_action';
  if (!['native_ax_popup', carriedSource].includes(source)) {
    return ['unknown cloud Cowork model source'];
  }
  const carried = rows.filter(row => row?.model_identity_source === carriedIdentity);
  if (source === 'native_ax_popup') {
    // Historic visible-popup banks predate the explicit boolean. They remain valid, but an
    // explicitly hidden observation cannot be relabeled as visible by deleting its provenance.
    if (carried.length || recording?.model_provenance
      || rows.some(row => row?.model_observation_exact === false)) {
      failures.push('visible model source contradicts carried provenance');
    }
    return failures;
  }
  const proof = recording?.model_provenance;
  if (!proof || proof.source !== 'native_ax_fresh_task' || proof.url !== 'https://claude.ai/new'
    || proof.model !== recording.model || proof.manual_mode !== true || proof.message_count !== 0
    || !Number.isFinite(proof.observed_t_ms)
    || !/^[0-9a-f]{64}$/.test(String(proof.folder_sha256 || '')) || !carried.length) {
    failures.push('missing verified first-action presend model source');
    return failures;
  }
  for (const row of rows) {
    if (!row || typeof row !== 'object') { failures.push('missing model lifecycle row'); continue; }
    if (typeof row.model_observation_exact !== 'boolean') {
      failures.push('new model lifecycle row lacks explicit observation status');
    }
    const isCarried = row.model_identity_source === carriedIdentity;
    if (row.model_identity_source && !isCarried) failures.push('foreign model lifecycle source');
    if (row.model_observation_exact === false && !isCarried) failures.push('hidden model lacks same-action source');
    if (!isCarried) continue; // A later, visibly verified terminal popup is valid.
    if (row.model_observation_exact !== false || row.native_turn_sequence !== '1'
      || !/^ax-cowork:cse_[A-Za-z0-9]{1,160}:1$/.test(String(row.native_turn_id || ''))
      || row.prompt_count !== 1 || row.manual !== true
      || row.presend_folder_sha256 !== proof.folder_sha256
      || !Number.isFinite(row.t_ms) || row.t_ms < proof.observed_t_ms) {
      failures.push('carried model is not bound to verified first native action');
    }
  }
  return failures;
}

function sourceGapReplayFailures(recording, rows) {
  if (recording.scenario === 'question') {
    const gaps = recording.source_gaps === undefined ? [] : recording.source_gaps;
    if (!Number.isSafeInteger(recording.source_gap_count)
      || recording.source_gap_count < 0 || !Array.isArray(gaps)
      || gaps.length !== recording.source_gap_count) {
      return ['question source-gap count or retained interval is missing'];
    }
    if (!gaps.length) return [];
    const answer = recording.question_answer;
    const gate = rows.find(row => row?.needs_input === true
      && row.pending_gates?.[0]?.request_id === answer?.request_id);
    const terminal = rows.at(-1);
    if (!Array.isArray(gaps) || !gaps.length || !answer
      || !gate || !terminal?.done || terminal.native_turn_id !== gate.native_turn_id
      || !Number.isFinite(answer.t_ms) || answer.t_ms < gate.t_ms) {
      return ['question source gap lacks exact answered gate and same-turn terminal'];
    }
    let prior = answer.t_ms;
    for (const gap of gaps) {
      if (gap?.phase !== 'after_question_answer'
        || gap.source !== 'native_ax_structure'
        || gap.source_error !== 'native_message_inventory_virtualized'
        || !Number.isFinite(gap.t_ms) || gap.t_ms <= prior || gap.t_ms >= terminal.t_ms) {
        return ['question source gap is outside the answered gate-to-terminal interval'];
      }
      prior = gap.t_ms;
    }
    return [];
  }
  if (recording?.source_gaps === undefined) return [];
  const gaps = recording.source_gaps;
  if (recording.scenario !== 'happy-path-again' || !Array.isArray(gaps) || !gaps.length) {
    return ['invalid cloud Cowork source gap receipt'];
  }
  const seedDone = rows.find(row => row?.done === true && row.prompt_count === 1
    && row.response_count === 1 && row.native_sequence === '2');
  const followActive = rows.find(row => row?.generating === true && row.prompt_count === 2
    && row.response_count === 1 && row.native_sequence === '3');
  if (!seedDone || !followActive || seedDone.t_ms >= followActive.t_ms) {
    return ['source gap lacks independently available seed/follow-up boundaries'];
  }
  let prior = seedDone.t_ms;
  for (const gap of gaps) {
    if (!gap || gap.source !== 'native_ax_structure'
      || !['prompt_marker_ambiguous', 'native_message_heading_ambiguous'].includes(gap.source_error)
      || !Number.isFinite(gap.t_ms) || gap.t_ms <= prior || gap.t_ms >= followActive.t_ms) {
      return ['source gap is foreign to the completed-seed/follow-up transition'];
    }
    prior = gap.t_ms;
  }
  return [];
}

function replayCloudCoworkRecording(recording) {
  const failures = [];
  if (recording?.provider !== 'claude_cloud_cowork' || recording?.execution_mode !== 'cloud') failures.push('wrong provider or mode');
  const rows = Array.isArray(recording?.ax_lifecycle) ? recording.ax_lifecycle : [];
  if (recording?.scenario === 'question') {
    const answer = recording.question_answer;
    const gates = rows.filter(row => row?.needs_input === true);
    const gateIds = new Set(gates.map(row => row?.pending_gates?.[0]?.request_id));
    const turns = new Set(gates.map(row => row?.native_turn_id));
    const signals = recording?.user_signals || [];
    if (!answer || answer.source !== 'native_cua'
      || !/^ax-cowork-question:[a-f0-9]{32}$/.test(String(answer.request_id || ''))
      || !Number.isFinite(answer.t_ms) || gates.length < 1 || gateIds.size !== 1
      || !gateIds.has(answer.request_id) || turns.size !== 1
      || !turns.has(answer.native_turn_id)
      || signals[1]?.type !== 'needs_input' || signals[2]?.type !== 'continue'
      || signals[1]?.native_turn_id !== answer.native_turn_id
      || signals[2]?.native_turn_id !== answer.native_turn_id
      || signals[1]?.t_ms > answer.t_ms || signals[2]?.t_ms !== answer.t_ms
      || !gates.some(row => Number.isFinite(row.t_ms) && row.t_ms <= answer.t_ms)) {
      failures.push('native CUA question answer does not join the exact AX gate');
    }
  } else if (recording?.question_answer !== undefined) {
    failures.push('question answer receipt on a non-question scenario');
  }
  failures.push(...modelReplayFailures(recording, rows));
  failures.push(...sourceGapReplayFailures(recording, rows));
  if (rows.some(row => !row || typeof row !== 'object')) {
    return { provider: 'claude_cloud_cowork', scenario: recording?.scenario || '', mode: 'ax',
      cleared: false, outcome: 'unknown', false_clear: false, pass: false,
      failures: [...failures, 'invalid ax lifecycle row'], state_changes: [],
      orchestra_signals: [], signal_deltas: [] };
  }
  let runtime;
  const replaySession = recording?.watch_link?.session_id;
  const replayRows = rows.map(item => ({ ...item, source_available: true,
    session_id: replaySession, execution_mode: 'cloud',
    prompt_observed_count: item.prompt_count, response_observed_count: item.response_count,
    cancel_observed: item.cancelled, manual_mode: item.manual }));
  try { runtime = reduceCloudCoworkAxLifecycle(replaySession, replayRows); }
  catch (error) { failures.push(error.message); runtime = { state: 'unknown', signals: [], state_changes: [] }; }
  if (recording?.scenario === 'question'
    && runtime.signals.find(signal => signal.type === 'continue')?.t_ms < recording.question_answer?.t_ms) {
    failures.push('production question cleared before independent native CUA answer');
  }
  const expectedTypes = (recording?.user_signals || []).map(signal => signal.type);
  const actualTypes = runtime.signals.map(signal => signal.type);
  if (JSON.stringify(actualTypes) !== JSON.stringify(expectedTypes)) {
    failures.push(`production signal sequence ${JSON.stringify(actualTypes)} != ground truth ${JSON.stringify(expectedTypes)}`);
  }
  const signalDeltas = (recording?.user_signals || []).map((signal, index) => {
    const actual = runtime.signals[index], delta_ms = actual ? actual.t_ms - signal.t_ms : null;
    if (actual && (actual.native_turn_id !== signal.native_turn_id
      || actual.native_turn_sequence !== signal.native_turn_sequence
      || actual.native_sequence !== signal.native_sequence
      || actual.native_identity_source !== signal.native_identity_source)) {
      failures.push(`${signal.type} native turn identity mismatch`);
    }
    const identityDelta = actual ? actual.t_ms - signal.identity_observed_t_ms : null;
    if (!Number.isFinite(identityDelta)
      || Math.abs(identityDelta) > (recording?.expected?.max_signal_latency_ms || 10000)) {
      failures.push(`${signal.type} native identity observation latency failed`);
    }
    return { type: signal.type, user_t_ms: signal.t_ms, orchestra_t_ms: actual?.t_ms ?? null,
      identity_observed_t_ms: signal.identity_observed_t_ms, identity_delta_ms: identityDelta,
      native_turn_id: signal.native_turn_id, delta_ms,
      status: actual && Math.abs(delta_ms) <= (recording?.expected?.max_signal_latency_ms || 10000) ? 'ok' : 'fail' };
  });
  if (signalDeltas.some(delta => delta.status === 'fail')) failures.push('production signal latency or presence failed');
  const cleared = runtime.state === 'done';
  if (!cleared) failures.push('production runtime did not reach done');
  return { provider: 'claude_cloud_cowork', scenario: recording?.scenario || '', mode: 'ax',
    cleared, outcome: cleared ? 'done' : runtime.state, false_clear: false,
    pass: failures.length === 0, failures, state_changes: runtime.state_changes,
    orchestra_signals: runtime.signals, signal_deltas: signalDeltas };
}

module.exports = { buildCloudCoworkRecording, independentGroundTruth, replayCloudCoworkRecording,
  semanticObservations, validatedObservationSeries };
