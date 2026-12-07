'use strict';

const crypto = require('node:crypto');

const SESSION_URL = /^https:\/\/claude\.ai\/cowork\/(cse_[A-Za-z0-9]{1,160})$/;
const text = row => [row?.title, row?.description, row?.value_preview]
  .filter(value => typeof value === 'string' && value && value !== 'missing value');
const hasExact = (rows, needle) => rows.some(row => text(row).includes(needle));
const occurrences = (rows, needle) => rows.filter(row => text(row).some(value => value.includes(needle)));
const exactOccurrences = (rows, needle) => rows.filter(row => text(row).includes(needle));
const digest = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const coworkCsePages = rows => (Array.isArray(rows) ? rows : []).flatMap(row => {
  if (row?.role !== 'AXWebArea' || typeof row.url !== 'string') return [];
  const match = row.url.match(SESSION_URL);
  return match ? [{ session_id: match[1], url: row.url }] : [];
});

function freshCoworkNewTaskSnapshot(rows, options = {}) {
  if (!Array.isArray(rows)) return { ready: false, source_error: 'ax_rows_invalid' };
  const webAreas = rows.filter(row => row?.role === 'AXWebArea'
    && (row.url === 'https://claude.ai/new' || SESSION_URL.test(String(row.url || ''))));
  if (webAreas.length !== 1 || webAreas[0].url !== 'https://claude.ai/new') {
    return { ready: false, source_error: 'fresh_new_page_ambiguous' };
  }
  if (messageSlices(rows).length !== 0) return { ready: false, source_error: 'fresh_new_has_messages' };
  const models = rows.flatMap(row => {
    const value = [row?.description, row?.title].find(item => /^Model:\s*.+/.test(String(item || '')));
    const match = String(value || '').match(/^Model:\s*(.+)$/);
    return match ? [match[1].trim()] : [];
  });
  if (models.length !== 1 || models[0] !== options.expectedModel) {
    return { ready: false, source_error: 'fresh_new_model_mismatch' };
  }
  if (rows.filter(row => row?.role === 'AXPopUpButton' && row?.title === 'Manual').length !== 1) {
    return { ready: false, source_error: 'fresh_new_manual_mismatch' };
  }
  const folder = String(options.expectedFolder || '');
  if (!folder || rows.filter(row => ['AXPopUpButton', 'AXButton'].includes(row?.role)
    && row?.title === folder).length !== 1) {
    return { ready: false, source_error: 'fresh_new_folder_mismatch' };
  }
  const composers = rows.filter(row => row?.role === 'AXTextArea'
    && row?.description === 'Write your prompt to Claude');
  if (composers.length !== 1 || String(composers[0].value_preview || '').trim() !== '') {
    return { ready: false, source_error: 'fresh_new_composer_not_empty' };
  }
  return { ready: true, source_error: '', url: webAreas[0].url, model: models[0],
    manual_mode: true, folder, message_count: 0 };
}

function freshCoworkStagedPromptSnapshot(rows, options = {}, promptMarker = '') {
  if (!Array.isArray(rows) || !promptMarker) return { ready: false, source_error: 'fresh_staged_prompt_invalid' };
  const composers = rows.filter(row => row?.role === 'AXTextArea'
    && row?.description === 'Write your prompt to Claude');
  if (composers.length !== 1 || String(composers[0].value_preview || '') !== String(promptMarker)) {
    return { ready: false, source_error: 'fresh_staged_prompt_mismatch' };
  }
  const normalized = rows.map(row => row === composers[0] ? { ...row, value_preview: '' } : row);
  const fresh = freshCoworkNewTaskSnapshot(normalized, options);
  if (!fresh.ready) return fresh;
  return { ...fresh, staged_prompt: true, prompt_sha256: digest(promptMarker) };
}

function coworkMessageInventory(rows) {
  const groups = [];
  for (let index = 0; index < rows.length; index += 1) {
    const match = String(rows[index]?.description || '').match(/^Message ([1-9][0-9]*) of ([1-9][0-9]*)$/);
    if (!match) continue;
    const ordinal = Number(match[1]), total = Number(match[2]);
    let next = rows.length;
    for (let i = index + 1; i < rows.length; i += 1) {
      if (/^Message [1-9][0-9]* of [1-9][0-9]*$/.test(String(rows[i]?.description || ''))) { next = i; break; }
    }
    const headings = rows.slice(index + 1, next).filter(row => row?.role === 'AXHeading'
      && (/^You said:/.test(String(row.title || '')) || /^Claude responded:/.test(String(row.title || ''))));
    if (headings.length !== 1) return { ok: false, reason: 'native_message_heading_ambiguous' };
    groups.push({ ordinal, total, role: /^You said:/.test(headings[0].title) ? 'user' : 'assistant' });
  }
  if (!groups.length) return { ok: false, reason: 'native_message_inventory_missing' };
  const total = groups[0].total;
  if (groups.some(group => group.total !== total) || groups.length !== total
    || groups.some((group, index) => group.ordinal !== index + 1)) {
    return { ok: false, reason: 'native_message_inventory_virtualized' };
  }
  for (let i = 0; i < groups.length; i += 1) {
    if (groups[i].role !== (i % 2 === 0 ? 'user' : 'assistant')) {
      return { ok: false, reason: 'native_message_role_order' };
    }
  }
  const latestUser = groups.filter(group => group.role === 'user').at(-1);
  return { ok: true, groups, total, latest_user_ordinal: latestUser.ordinal,
    turn_sequence: String((latestUser.ordinal + 1) / 2),
    terminal_assistant: groups.at(-1).role === 'assistant' && groups.at(-1).ordinal > latestUser.ordinal };
}

function contextFolderDescriptions(rows) {
  const result = [];
  for (let index = 0; index < rows.length; index += 1) {
    if (!/^\d+ folders? or files?$/.test(String(rows[index]?.description || ''))) continue;
    for (const row of rows.slice(index + 1, index + 8)) {
      if (row?.role === 'AXButton' && typeof row.description === 'string' && row.description
        && row.description !== 'Add folder') result.push(row.description);
    }
  }
  return result;
}

function nativeFrame(rows, options = {}) {
  const expected = String(options.sessionId || '');
  const pages = rows.flatMap(row => {
    if (row?.role !== 'AXWebArea' || typeof row.url !== 'string') return [];
    const match = row.url.match(SESSION_URL);
    return match ? [{ session_id: match[1], url: row.url, title: row.title || '' }] : [];
  });
  if (pages.length !== 1) return { ok: false, reason: 'cowork_page_ambiguous' };
  if (expected && pages[0].session_id !== expected) {
    return { ok: false, reason: 'cowork_session_mismatch', observed_session_id: pages[0].session_id };
  }
  const modelRows = rows.flatMap(row => {
    const match = String(row?.description || '').match(/^Model:\s*(.+)$/);
    return match ? [match[1].trim()] : [];
  });
  const expectedFolder = String(options.expectedFolder || '');
  const contextFolderRows = contextFolderDescriptions(rows);
  const folderCount = expectedFolder
    ? rows.filter(row => ['AXPopUpButton', 'AXButton'].includes(row?.role)
      && row?.title === expectedFolder).length : 0;
  return { ok: true, page: pages[0], modelRows,
    manual_mode: rows.filter(row => row?.role === 'AXPopUpButton' && row?.title === 'Manual').length === 1,
    folder_count: folderCount, context_folder_rows: contextFolderRows,
    folder_match: !expectedFolder || folderCount === 1,
    stop_count: rows.filter(row => text(row).some(value => /^Stop (?:response|task)$/i.test(value))).length };
}

function messageSlices(rows) {
  const slices = [];
  for (let index = 0; index < rows.length; index += 1) {
    const match = String(rows[index]?.description || '').match(/^Message ([1-9][0-9]*) of ([1-9][0-9]*)$/);
    if (!match) continue;
    let next = rows.length;
    for (let i = index + 1; i < rows.length; i += 1) {
      if (/^Message [1-9][0-9]* of [1-9][0-9]*$/.test(String(rows[i]?.description || ''))) { next = i; break; }
    }
    slices.push({ ordinal: Number(match[1]), total: Number(match[2]), rows: rows.slice(index + 1, next) });
  }
  return slices;
}

function containsFrame(outer, inner) {
  const valid = frame => frame && ['x', 'y', 'w', 'h'].every(key => Number.isFinite(frame[key]))
    && frame.w > 0 && frame.h > 0;
  return valid(outer) && valid(inner) && inner.x >= outer.x && inner.y >= outer.y
    && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;
}

function hasQuestionCardControls(rows) {
  return rows.some(row => row?.role === 'AXGroup'
    && typeof row.description === 'string' && row.description.endsWith('?')
    && rows.some(item => item?.role === 'AXCheckBox' && containsFrame(row.frame, item.frame)));
}

// A pending AskUserQuestion in desktop cloud Cowork can appear while the assistant's numbered
// message is virtualized. Bind only the native card's controls to the exact cse and last numbered
// user turn. The AX tree exposes no native request/tool id, so the card digest is a stable local
// request identity; neither prompt prose nor the generic Stop button can create a gate alone.
function pendingCoworkQuestion(rows, page, options, promptMarkers, promptCounts,
  responseMarkers, responseCounts, cancelMarker, cancelObserved) {
  const slices = messageSlices(rows);
  const total = slices[0]?.total;
  if (!Number.isInteger(total) || total < 2 || total % 2 !== 0
    || ![total - 1, total].includes(slices.length)
    || slices.some((slice, index) => slice.ordinal !== index + 1 || slice.total !== total
      || slice.rows.filter(row => row?.role === 'AXHeading').length !== 1
      || !String(slice.rows.find(row => row?.role === 'AXHeading')?.title || '')
        .startsWith(index % 2 === 0 ? 'You said:' : 'Claude responded:'))
    || rows.filter(row => row?.role === 'AXGroup' && row?.description === 'Currently streaming message').length !== 1
    || rows.filter(row => text(row).some(value => /^Stop (?:response|task)$/i.test(value))).length !== 1
    || hasExact(rows, 'Claude finished the response')) return null;
  const frame = nativeFrame(rows, options);
  if (!frame.ok || frame.page.session_id !== page.session_id || !frame.manual_mode
    || frame.modelRows.length !== 1
    || (options.expectedModel && frame.modelRows[0] !== options.expectedModel)) return null;
  if (options.expectedFolder) {
    const contextCount = frame.context_folder_rows.filter(value => value === options.expectedFolder).length;
    if (frame.folder_count + contextCount !== 1 || frame.context_folder_rows.length !== contextCount) return null;
  }
  const streamingFrame = rows.find(row => row?.role === 'AXGroup'
    && row.description === 'Currently streaming message')?.frame;
  if (!streamingFrame || !Number.isFinite(streamingFrame.y)
    || !Number.isFinite(streamingFrame.h) || streamingFrame.h <= 0) return null;
  const candidates = rows.filter(row => row?.role === 'AXGroup'
    && typeof row.description === 'string' && row.description.length <= 500
    && row.description.trim() === row.description && row.description.endsWith('?')
    && Number.isFinite(row.frame?.y) && row.frame.y >= streamingFrame.y + streamingFrame.h
    && rows.filter(item => item?.role === 'AXStaticText'
      && item.value_preview === row.description && containsFrame(row.frame, item.frame)).length === 1
    && rows.filter(item => item?.role === 'AXTextField' && item.description === 'Something else'
      && containsFrame(row.frame, item.frame)).length === 1
    && rows.filter(item => item?.role === 'AXButton' && item.title === 'Skip'
      && containsFrame(row.frame, item.frame)).length === 1);
  if (candidates.length !== 1) return null;
  const card = candidates[0];
  const controls = rows.filter(row => row?.role === 'AXCheckBox' && containsFrame(card.frame, row.frame));
  if (controls.length !== 2 || controls.some(row => !['0', '1'].includes(String(row.value_preview)))) return null;
  const labels = controls.map(row => String(row.title || '').match(/^(.{1,80}) Choose \1$/)?.[1]);
  if (labels.some(label => !label) || new Set(labels).size !== labels.length) return null;
  const latestUserOrdinal = total - 1;
  const nativeTurnId = `ax-cowork:${page.session_id}:${latestUserOrdinal}`;
  const requestId = `ax-cowork-question:${digest(JSON.stringify([
    page.session_id, latestUserOrdinal, card.description, [...labels].sort(),
  ])).slice(0, 32)}`;
  // AX provides no issuance timestamp. This is when the native frame was observed, and it is
  // deliberately excluded from the request identity so repeated polls retain the same gate.
  const observedAt = new Date().toISOString();
  return { source_available: true, source_error: '', session_id: page.session_id,
    url: page.url, title: page.title, execution_mode: 'cloud', surface: 'cowork',
    updated_at: observedAt,
    native_state: 'needs_input', native_turn_id: nativeTurnId,
    native_turn_sequence: String((latestUserOrdinal + 1) / 2),
    native_sequence: String(slices.length), native_identity_source: 'exact_cse_ax_message_ordinal',
    native_gate_source: 'spatial_ax_question_card_controls',
    pending_gates: [{ kind: 'question', request_id: requestId, tool_use_id: '', at: observedAt,
      native_turn_id: nativeTurnId, request_identity_source: 'exact_cse_turn_card_digest' }],
    generating: false, needs_input: true, done: false,
    prompt_observed: promptMarkers.length ? promptCounts.every(count => count === 1) : false,
    prompt_observed_count: promptCounts.filter(count => count === 1).length,
    response_observed: responseMarkers.length ? responseCounts.every(count => count === 1) : false,
    response_observed_count: responseCounts.filter(count => count === 1).length,
    prompt_sha256: promptMarkers.map(digest), response_sha256: responseMarkers.map(digest),
    cancel_observed: cancelObserved, cancel_sha256: cancelMarker ? digest(cancelMarker) : '',
    model: frame.modelRows[0], model_observation_exact: true, manual_mode: true,
    connected_desktop: hasExact(rows, 'Claude Desktop (macOS), Connected'),
    partial_active_observation: true };
}

// During generation Electron may virtualize the settled message inventory. This classifier does
// not infer activity from an Enter timestamp or prompt prose alone: it requires the exact cse,
// the baseline-derived next user ordinal, the full marker confined to that group, and the native
// Stop control. A settled snapshot remains the sole terminal authority.
function cloudCoworkActivePartial(rows, options = {}, baseline = {}) {
  if (!Array.isArray(rows)) return { source_available: false, source_error: 'ax_rows_invalid' };
  if (hasQuestionCardControls(rows)) return { source_available: false,
    source_error: 'native_question_card_ambiguous' };
  const frame = nativeFrame(rows, options);
  if (!frame.ok) return { source_available: false, source_error: frame.reason,
    ...(frame.observed_session_id ? { observed_session_id: frame.observed_session_id } : {}) };
  const priorTotal = Number(baseline.native_sequence);
  const expectedOrdinal = priorTotal + 1;
  if (!Number.isInteger(priorTotal) || priorTotal < 0 || expectedOrdinal % 2 !== 1) {
    return { source_available: false, source_error: 'active_baseline_identity_invalid', session_id: frame.page.session_id };
  }
  if (frame.stop_count === 0) return { source_available: false, source_error: 'native_active_control_missing', session_id: frame.page.session_id };
  if (frame.stop_count !== 1) return { source_available: false, source_error: 'native_active_control_ambiguous', session_id: frame.page.session_id };
  const markers = (options.promptMarkers || [options.promptMarker]).filter(Boolean).map(String);
  const responses = (options.responseMarkers || [options.responseMarker]).filter(Boolean).map(String);
  const slices = messageSlices(rows);
  const verifiedFreshTransition = (baseline.presend_context_verified === true && baseline.owned_action_count === 1)
    || baseline.production_fresh_transition_verified === true;
  const uniquePartialUser = slices.length === 1 && slices[0].ordinal === 1
    && [1, 2].includes(slices[0].total)
    && slices[0].rows.filter(row => row?.role === 'AXHeading'
      && /^You said:/.test(String(row.title || ''))).length === 1
    && slices[0].rows.some(row => text(row).some(value => value.includes(markers[0])))
    && !rows.some(row => row?.role === 'AXGroup'
      && /^Message [2-9][0-9]* of /.test(String(row.description || '')));
  const sourceQualifiedFreshActive = (frame.modelRows.length === 0
    || (frame.modelRows.length === 1 && frame.modelRows[0] === options.expectedModel))
    && (slices.length === 0 || uniquePartialUser)
    && frame.manual_mode === true && frame.context_folder_rows.length === 1
    && frame.context_folder_rows[0] === options.expectedFolder
    && verifiedFreshTransition
    && baseline.presend_model === options.expectedModel
    && baseline.presend_folder === options.expectedFolder && expectedOrdinal === 1
    && markers.length === 1 && occurrences(rows, markers[0]).length === 1
    && exactOccurrences(rows, 'Claude is responding').length === 1;
  if (sourceQualifiedFreshActive) {
    return { source_available: true, source_error: '', session_id: frame.page.session_id,
      url: frame.page.url, title: frame.page.title, execution_mode: 'cloud', surface: 'cowork',
      native_state: 'working', native_turn_id: `ax-cowork:${frame.page.session_id}:1`,
      native_turn_sequence: '1', native_sequence: '1',
      native_identity_source: 'verified_fresh_context_exact_cse_stop_prompt', generating: true, done: false,
      prompt_observed: true, prompt_observed_count: 1,
      response_observed: false, response_observed_count: 0,
      prompt_sha256: markers.map(digest), response_sha256: responses.map(digest),
      cancel_observed: false, cancel_sha256: options.cancelMarker ? digest(options.cancelMarker) : '',
      model: baseline.presend_model, model_observation_exact: false,
      model_identity_source: 'verified_presend_same_first_action', manual_mode: true,
      connected_desktop: hasExact(rows, 'Claude Desktop (macOS), Connected'),
      partial_active_observation: true, source_qualified_presend_context: true,
      presend_folder_sha256: digest(baseline.presend_folder) };
  }
  // During the measured Cowork transition into an active fresh cse, Electron briefly exposed the
  // exact cse, one native Stop control and Manual, while the entire composer context and message
  // inventory were absent. This is not active evidence: retry it only as a typed missing-render
  // state. Any rendered-but-wrong/duplicate model or folder remains an immediate refusal below.
  if (frame.modelRows.length === 0 && frame.folder_count === 0 && frame.context_folder_rows.length === 0
    && frame.manual_mode === true && slices.length === 0) {
    return { source_available: false, source_error: 'native_active_render_context_missing', session_id: frame.page.session_id };
  }
  if (frame.modelRows.length !== 1 || frame.modelRows[0] !== options.expectedModel || frame.manual_mode !== true) {
    return { source_available: false, source_error: 'native_active_context_ambiguous', session_id: frame.page.session_id };
  }
  if (options.expectedFolder) {
    const titleCount = frame.folder_count;
    const contextFolders = frame.context_folder_rows;
    const contextCount = contextFolders.filter(value => value === options.expectedFolder).length;
    if (titleCount + contextCount !== 1 || contextFolders.length !== contextCount) {
      return { source_available: false, source_error: 'native_folder_mismatch', session_id: frame.page.session_id };
    }
  }
  if (!markers.length) return { source_available: false, source_error: 'active_prompt_marker_missing', session_id: frame.page.session_id };
  // Claude may expose an unsettled assistant container as the next message while Stop is active.
  // That placeholder does not become terminal evidence; the turn remains bound to the preceding
  // exact user ordinal and native_sequence stays on that user message until a settled response.
  const target = slices.filter(slice => slice.ordinal === expectedOrdinal
    && [expectedOrdinal, expectedOrdinal + 1].includes(slice.total));
  if (target.length !== 1) return { source_available: false, source_error: 'active_next_ordinal_ambiguous', session_id: frame.page.session_id };
  const headings = target[0].rows.filter(row => row?.role === 'AXHeading');
  if (headings.length !== 1 || !/^You said:/.test(String(headings[0].title || ''))) {
    return { source_available: false, source_error: 'active_user_heading_ambiguous', session_id: frame.page.session_id };
  }
  // Native AX may expose one user's prompt in both its heading and text. Those are two
  // representations of one message, not two sends. Bind each marker to its numbered owner;
  // a copy in a different message, the unnumbered streaming group, or the composer is foreign.
  const markerOwners = markers.map(() => new Set());
  let owner = null;
  for (const row of rows) {
    const numbered = String(row?.description || '').match(/^Message ([1-9][0-9]*) of [1-9][0-9]*$/);
    if (row?.role === 'AXGroup' && numbered) owner = Number(numbered[1]);
    else if ((row?.role === 'AXGroup' && row?.description === 'Currently streaming message')
      || (row?.role === 'AXTextArea' && row?.description === 'Write your prompt to Claude')
      || (row?.role === 'AXButton' && text(row).some(value => /^Stop (?:response|task)$/i.test(value)))
      || (row?.role === 'AXPopUpButton' && ['Manual', 'Add folder'].includes(row.title))) owner = null;
    markers.forEach((marker, index) => {
      if (text(row).some(value => value.includes(marker))) markerOwners[index].add(owner ?? 'outside');
    });
  }
  if (markerOwners.some((owners, index) => owners.size > 1
    || (index === markers.length - 1 && (owners.size !== 1 || !owners.has(expectedOrdinal)))
    || (index < markers.length - 1 && owners.size === 1 && !owners.has(index * 2 + 1)))) {
    return { source_available: false, source_error: 'active_prompt_group_ambiguous', session_id: frame.page.session_id };
  }
  if (responses.some(marker => exactOccurrences(rows, marker).length > 1)) {
    return { source_available: false, source_error: 'response_marker_ambiguous', session_id: frame.page.session_id };
  }
  const priorResponses = responses.filter(marker => exactOccurrences(rows, marker).length === 1).length;
  const turnSequence = String((expectedOrdinal + 1) / 2);
  return { source_available: true, source_error: '', session_id: frame.page.session_id,
    url: frame.page.url, title: frame.page.title, execution_mode: 'cloud', surface: 'cowork',
    native_state: 'working', native_turn_id: `ax-cowork:${frame.page.session_id}:${expectedOrdinal}`,
    native_turn_sequence: turnSequence, native_sequence: String(expectedOrdinal),
    native_identity_source: 'exact_cse_ax_message_ordinal', generating: true, done: false,
    prompt_observed: true, prompt_observed_count: markers.length,
    response_observed: false, response_observed_count: priorResponses,
    prompt_sha256: markers.map(digest), response_sha256: responses.map(digest),
    cancel_observed: false, cancel_sha256: options.cancelMarker ? digest(options.cancelMarker) : '',
    model: frame.modelRows[0], model_observation_exact: true, manual_mode: true,
    connected_desktop: hasExact(rows, 'Claude Desktop (macOS), Connected'),
    partial_active_observation: true };
}

// A current Cloud Cowork turn can expose every settled message through its new user
// message while the assistant's advertised slot is still virtualized. This is a
// parent-working observation only. The optional child is a locally keyed AX card,
// not a provider child id or a claim about its exact spawn time.
function cloudCoworkCurrentActiveSnapshot(rows, options = {}) {
  if (!Array.isArray(rows)) return { source_available: false, source_error: 'ax_rows_invalid' };
  if (hasQuestionCardControls(rows)) return { source_available: false,
    source_error: 'native_question_card_ambiguous' };
  const frame = nativeFrame(rows, options);
  if (!frame.ok) return { source_available: false, source_error: frame.reason,
    ...(frame.observed_session_id ? { observed_session_id: frame.observed_session_id } : {}) };
  const unavailable = reason => ({ source_available: false, source_error: reason,
    session_id: frame.page.session_id });
  if (frame.stop_count !== 1) return unavailable(frame.stop_count
    ? 'native_active_control_ambiguous' : 'native_active_control_missing');
  if (!frame.manual_mode || frame.modelRows.length !== 1 || !frame.modelRows[0]
    || (options.expectedModel && frame.modelRows[0] !== options.expectedModel)) {
    return unavailable('native_active_context_ambiguous');
  }
  if (options.expectedFolder) {
    const matching = frame.context_folder_rows.filter(value => value === options.expectedFolder).length;
    if (frame.folder_count + matching !== 1 || frame.context_folder_rows.length !== matching) {
      return unavailable('native_folder_mismatch');
    }
  } else if (frame.context_folder_rows.length > 1) return unavailable('native_folder_ambiguous');
  if (hasExact(rows, 'Claude finished the response')) return unavailable('native_active_terminal_conflict');

  const slices = messageSlices(rows), total = slices[0]?.total;
  if (!Number.isInteger(total) || total < 2 || total % 2 !== 0
    || slices.length !== total - 1 || slices.some((slice, index) => {
      if (slice.ordinal !== index + 1 || slice.total !== total) return true;
      const headings = slice.rows.filter(row => row?.role === 'AXHeading');
      return headings.length !== 1 || !String(headings[0].title || '')
        .startsWith(index % 2 === 0 ? 'You said:' : 'Claude responded:');
    })) return unavailable('native_active_message_inventory_ambiguous');
  const userOrdinal = total - 1;
  if (options.baseline?.native_sequence != null
    && Number(options.baseline.native_sequence) !== userOrdinal - 1) {
    return unavailable('active_baseline_identity_invalid');
  }
  const promptMarkers = (options.promptMarkers || [options.promptMarker]).filter(Boolean).map(String);
  const responseMarkers = (options.responseMarkers || [options.responseMarker]).filter(Boolean).map(String);
  const promptCounts = promptMarkers.map(marker => occurrences(rows, marker).length);
  const responseCounts = responseMarkers.map(marker => exactOccurrences(rows, marker).length);
  if (promptCounts.some(count => count !== 1)
    || promptMarkers.some(marker => !slices.at(-1).rows.some(row =>
      text(row).some(value => value.includes(marker))))) {
    return unavailable('active_prompt_marker_ambiguous');
  }
  if (responseCounts.some(count => count > 1)) return unavailable('response_marker_ambiguous');
  const streams = rows.filter(row => row?.role === 'AXGroup'
    && row.description === 'Currently streaming message');
  if (streams.length !== 1 || !containsFrame(streams[0].frame, streams[0].frame)) {
    return unavailable('native_active_stream_ambiguous');
  }
  const streamFrame = streams[0].frame;
  const streamIndex = rows.indexOf(streams[0]);
  const nextBoundary = rows.findIndex((row, index) => index > streamIndex
    && ((row?.role === 'AXGroup' && /^Message [1-9][0-9]* of [1-9][0-9]*$/.test(String(row.description || '')))
      || (row?.role === 'AXTextArea' && row.description === 'Write your prompt to Claude')));
  const currentRows = rows.slice(streamIndex + 1, nextBoundary < 0 ? rows.length : nextBoundary);
  const streamRows = currentRows.filter(row => containsFrame(streamFrame, row?.frame));
  const buttons = streamRows.filter(row => row?.role === 'AXButton');
  const multitasking = currentRows.filter(row => row?.role === 'AXStaticText'
    && row.value_preview === 'Multitasking…' && Number.isFinite(row.frame?.y)
    && row.frame.y >= streamFrame.y + streamFrame.h
    && row.frame.y <= streamFrame.y + streamFrame.h + 100
    && row.frame.x >= streamFrame.x
    && row.frame.x + row.frame.w <= streamFrame.x + streamFrame.w);
  let children = [];
  if (buttons.length) {
    if (buttons.length !== 2) return unavailable('native_child_card_ambiguous');
    const [outer, inner] = buttons;
    const title = String(outer.title || '');
    // Before the provider names the child, these two generic controls are only
    // evidence that the parent is active. They cannot mint a child identity.
    const unnamed = title === 'Running an agent' && inner.title === 'Running subagent';
    if (unnamed && multitasking.length !== 1) return unavailable('native_child_status_ambiguous');
    if (!unnamed && (!title || title.length > 200 || title.trim() !== title || !inner.frame
      || inner.frame.x <= outer.frame.x || inner.frame.y < outer.frame.y + outer.frame.h
      || inner.frame.x + inner.frame.w > outer.frame.x + outer.frame.w
      || ![title, `${title} Done`].includes(String(inner.title || '')))) {
      return unavailable('native_child_card_ambiguous');
    }
    if (!unnamed) {
      const doneTexts = streamRows.filter(row => row?.role === 'AXStaticText'
        && row.value_preview === 'Done' && containsFrame(inner.frame, row.frame));
      const done = inner.title === `${title} Done`;
      if (done ? doneTexts.length !== 1 : doneTexts.length !== 0) {
        return unavailable('native_child_status_ambiguous');
      }
      if (!done && multitasking.length !== 1) {
        return unavailable('native_child_status_ambiguous');
      }
      children = [{ id: `ax-cowork-child:${digest(JSON.stringify([frame.page.session_id,
        userOrdinal, title])).slice(0, 32)}`, state: done ? 'done' : 'running',
        parent_native_turn_id: `ax-cowork:${frame.page.session_id}:${userOrdinal}`,
        identity_source: 'exact_cse_user_ordinal_unique_ax_card_title_digest',
        state_source: done ? 'current_streaming_card_done_control' : 'current_streaming_card_incomplete_control' }];
    }
  }
  return { source_available: true, source_error: '', session_id: frame.page.session_id,
    url: frame.page.url, title: frame.page.title, execution_mode: 'cloud', surface: 'cowork',
    native_state: 'working', native_turn_id: `ax-cowork:${frame.page.session_id}:${userOrdinal}`,
    native_turn_sequence: String((userOrdinal + 1) / 2), native_sequence: String(userOrdinal),
    native_identity_source: 'exact_cse_ax_message_ordinal', generating: true, done: false,
    prompt_observed: promptMarkers.length ? promptCounts.every(count => count === 1) : false,
    prompt_observed_count: promptCounts.filter(count => count === 1).length,
    response_observed: responseMarkers.length ? responseCounts.every(count => count === 1) : false,
    response_observed_count: responseCounts.filter(count => count === 1).length,
    prompt_sha256: promptMarkers.map(digest), response_sha256: responseMarkers.map(digest),
    cancel_observed: false,
    model: frame.modelRows[0], model_observation_exact: true, manual_mode: true,
    connected_desktop: hasExact(rows, 'Claude Desktop (macOS), Connected'),
    partial_active_observation: true, children };
}

function cloudCoworkAxStructure(rows, options = {}) {
  const frame = Array.isArray(rows) ? nativeFrame(rows, options) : { ok: false, reason: 'ax_rows_invalid' };
  const slices = Array.isArray(rows) ? messageSlices(rows) : [];
  const markers = (options.promptMarkers || [options.promptMarker]).filter(Boolean).map(String);
  return { source: 'native_ax_structure', session_match: frame.ok,
    ...(frame.ok ? { session_id: frame.page.session_id, stop_count: frame.stop_count,
      manual_mode: frame.manual_mode, model_count: frame.modelRows.length,
      folder_count: frame.folder_count,
      context_folder_rows: frame.context_folder_rows,
      ...(frame.modelRows.length === 1 ? { model: frame.modelRows[0] } : {}),
      message_groups: slices.map(slice => ({ ordinal: slice.ordinal, total: slice.total,
        user_heading_count: slice.rows.filter(row => row?.role === 'AXHeading' && /^You said:/.test(String(row.title || ''))).length,
        assistant_heading_count: slice.rows.filter(row => row?.role === 'AXHeading' && /^Claude responded:/.test(String(row.title || ''))).length,
        prompt_marker_indexes: markers.flatMap((marker, index) => slice.rows.some(row => text(row).some(value => value.includes(marker))) ? [index] : []) })) }
      : { source_error: frame.reason }) };
}

function cloudCoworkAxSnapshot(rows, options = {}) {
  if (!Array.isArray(rows)) return { source_available: false, source_error: 'ax_rows_invalid' };
  const expected = String(options.sessionId || '');
  const pages = rows.flatMap(row => {
    if (row?.role !== 'AXWebArea' || typeof row.url !== 'string') return [];
    const match = row.url.match(SESSION_URL);
    return match ? [{ session_id: match[1], url: row.url, title: row.title || '' }] : [];
  });
  if (pages.length !== 1) return { source_available: false, source_error: 'cowork_page_ambiguous' };
  if (expected && pages[0].session_id !== expected) {
    return { source_available: false, source_error: 'cowork_session_mismatch', observed_session_id: pages[0].session_id };
  }
  const promptMarkers = (options.promptMarkers || [options.promptMarker]).filter(Boolean).map(String);
  const responseMarkers = (options.responseMarkers || [options.responseMarker]).filter(Boolean).map(String);
  const promptCounts = promptMarkers.map(marker => occurrences(rows, marker).length);
  // The user's instruction normally quotes the requested response marker. Completion therefore
  // requires one AX field equal to the response, rather than a substring that would count the
  // prompt's quoted instruction as an assistant reply.
  const responseCounts = responseMarkers.map(marker => exactOccurrences(rows, marker).length);
  if (promptCounts.some(count => count !== 1)) return { source_available: false, source_error: 'prompt_marker_ambiguous' };
  if (responseCounts.some(count => count > 1)) return { source_available: false, source_error: 'response_marker_ambiguous' };
  const cancelMarker = String(options.cancelMarker || '');
  const cancelObserved = cancelMarker ? exactOccurrences(rows, cancelMarker).length === 1 : false;
  const stop = rows.some(row => text(row).some(value => /^Stop (?:response|task)$/i.test(value)));
  const finished = hasExact(rows, 'Claude finished the response');
  const inventory = coworkMessageInventory(rows);
  const question = (!inventory.ok && inventory.reason !== 'native_message_inventory_virtualized')
    ? null : pendingCoworkQuestion(rows, pages[0], options, promptMarkers, promptCounts,
      responseMarkers, responseCounts, cancelMarker, cancelObserved);
  if (question) return question;
  // A half-rendered card cannot fall through to a generic working or done state. Wait for
  // complete card controls or for their removal after the user's answer.
  if (hasQuestionCardControls(rows)) return { source_available: false,
    source_error: 'native_question_card_ambiguous', session_id: pages[0].session_id };
  if (!inventory.ok) return { source_available: false, source_error: inventory.reason,
      session_id: pages[0].session_id };
  const done = responseMarkers.length ? responseCounts.every(count => count === 1)
    : (finished || (!stop && inventory.terminal_assistant));
  const modelRows = rows.flatMap(row => {
    const match = String(row?.description || '').match(/^Model:\s*(.+)$/);
    return match ? [match[1].trim()] : [];
  });
  const expectedFolder = String(options.expectedFolder || '');
  if (expectedFolder) {
    const titleCount = rows.filter(row => ['AXPopUpButton', 'AXButton'].includes(row?.role)
      && row?.title === expectedFolder).length;
    const contextFolders = contextFolderDescriptions(rows);
    const contextCount = contextFolders.filter(value => value === expectedFolder).length;
    if (titleCount + contextCount !== 1 || contextFolders.length !== contextCount) {
      return { source_available: false, source_error: 'native_folder_mismatch', session_id: pages[0].session_id };
    }
  }
  // Electron can remove the model popup while a fresh Cowork turn is rendering, including its
  // settled assistant frame. Carry only THIS observer's verified /new model into the exact first
  // cse/user/assistant pair. A visible wrong or duplicate model never uses this path, and a
  // second turn must obtain a new native model observation rather than inherit seed authority.
  const baseline = options.baseline || {};
  const freshPresend = (baseline.presend_context_verified === true && baseline.owned_action_count === 1)
    || (baseline.production_fresh_context_verified === true
      && baseline.production_fresh_transition_verified === true);
  const carriedFirstTurnModel = modelRows.length === 0 && freshPresend
    && baseline.presend_model === options.expectedModel && baseline.presend_folder === expectedFolder
    && expectedFolder && inventory.latest_user_ordinal === 1
    && promptMarkers.length === 1 && promptCounts[0] === 1
    && responseMarkers.length === 1 && responseCounts[0] === 1
    && done && !stop
    && rows.filter(row => row?.role === 'AXPopUpButton' && row?.title === 'Manual').length === 1;
  return {
    source_available: true,
    source_error: '',
    session_id: pages[0].session_id,
    url: pages[0].url,
    title: pages[0].title,
    execution_mode: 'cloud',
    surface: 'cowork',
    native_state: done ? 'done' : stop ? 'working' : 'unknown',
    native_turn_id: `ax-cowork:${pages[0].session_id}:${inventory.latest_user_ordinal}`,
    native_turn_sequence: inventory.turn_sequence,
    native_sequence: String(inventory.total),
    native_identity_source: 'exact_cse_ax_message_ordinal',
    generating: stop && !done,
    done,
    prompt_observed: promptMarkers.length ? promptCounts.every(count => count === 1) : false,
    prompt_observed_count: promptCounts.filter(count => count === 1).length,
    response_observed: responseMarkers.length ? responseCounts.every(count => count === 1) : false,
    response_observed_count: responseCounts.filter(count => count === 1).length,
    prompt_sha256: promptMarkers.map(digest),
    response_sha256: responseMarkers.map(digest),
    cancel_observed: cancelObserved,
    cancel_sha256: cancelMarker ? digest(cancelMarker) : '',
    model: modelRows.length === 1 ? modelRows[0] : carriedFirstTurnModel ? baseline.presend_model : '',
    model_observation_exact: modelRows.length === 1,
    ...(carriedFirstTurnModel ? { model_identity_source: 'verified_presend_same_first_action',
      source_qualified_presend_context: true,
      presend_folder_sha256: digest(baseline.presend_folder) } : {}),
    manual_mode: rows.filter(row => row?.role === 'AXPopUpButton' && row?.title === 'Manual').length === 1,
    connected_desktop: hasExact(rows, 'Claude Desktop (macOS), Connected'),
  };
}

module.exports = { SESSION_URL, cloudCoworkActivePartial, cloudCoworkCurrentActiveSnapshot,
  cloudCoworkAxSnapshot, cloudCoworkAxStructure,
  coworkCsePages, coworkMessageInventory, freshCoworkNewTaskSnapshot, freshCoworkStagedPromptSnapshot };
