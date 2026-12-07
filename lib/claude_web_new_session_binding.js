'use strict';

// A pending capture may examine one already-owned tab's structural packet in memory.
// Nothing from that packet is stored until its first query binds one exact native identity.
// The one native session carries two exact spellings of the SAME opaque suffix: the Cowork page
// route and its event endpoint say `cse_<suffix>`, while a client user event's own payload can
// say `session_<suffix>` (the spelling code-watch-signals.js `identity()` already normalizes on
// the Code surface). A different suffix is a different conversation and never binds.
const NATIVE_SESSION = /^(?:session_|cse_)([A-Za-z0-9]+)$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const { eventEndpoint, cleanResponseWitness, queryAmbiguityAt, hasStatedSessionId, MAX_EVENTS } = require('../extensions/chat-watch/cowork-watch-signals');

function page(value) {
  try {
    const url = new URL(value);
    return url.origin === 'https://claude.ai' ? `${url.origin}${url.pathname}`.replace(/\/$/, '') : '';
  } catch { return ''; }
}

function pendingRoute(surface, preUrl) {
  const pre = page(preUrl);
  return (surface === 'cowork' && pre === 'https://claude.ai/new')
    || (surface === 'design' && pre === 'https://claude.ai/design');
}

function firstNewSession(surface, body, tabId, armedAtMs) {
  if (!Number.isSafeInteger(tabId) || tabId <= 0 || !Number.isFinite(armedAtMs)) {
    return { status: 'reject', reason: 'owned_tab_or_arm_clock_invalid' };
  }
  if (!body || Number(body.tab_id) !== tabId) return { status: 'wait' };
  if (body.provider !== 'claude') return { status: 'reject', reason: 'provider_drift' };
  const url = page(body.url);
  if (surface === 'cowork') {
    const match = url.match(/^https:\/\/claude\.ai\/cowork\/(cse_[A-Za-z0-9]+)$/);
    if (!match || body.session_id !== match[1]) return { status: 'reject', reason: 'cowork_route_drift' };
    // The page may publish the first query through its live SSE before a history fetch. Preserve
    // that packet; later recording validation must still prove a complete, gapless first turn.
    if (typeof body.history !== 'boolean' || !Array.isArray(body.events) || body.events.length > MAX_EVENTS) {
      return { status: 'reject', reason: 'first_events_missing' };
    }
    let queries = body.events.filter(event => event?.source === 'client'
      && event.payload?.type === 'user' && event.payload?.shouldQuery !== false
      && typeof event.payload?.uuid === 'string' && event.payload.uuid);
    if (Object.prototype.hasOwnProperty.call(body, 'response_witness')) {
      const witness = cleanResponseWitness(body.response_witness);
      const source = eventEndpoint(body.event_source);
      if (witness?.incomplete_source) return { status: 'reject', reason: 'query_source_incomplete' };
      if (!witness || witness.invalid_queries) return { status: 'reject', reason: 'query_response_invalid' };
      if (body.event_source !== undefined && (!source || source.history !== body.history
        || (!source.provisional && source.session_id !== match[1]))) {
        return { status: 'reject', reason: 'query_endpoint_drift' };
      }
      // Only finite history summarizes a whole response. An SSE read may repeat a query
      // whose terminal was in an earlier read; judge its actual rows below and across capture.
      if (body.history && witness.other_query_at !== null && witness.other_query_at >= armedAtMs) {
        return { status: 'reject', reason: 'first_query_missing_or_ambiguous' };
      }
      if (witness.latest_query_at !== null && witness.latest_query_at < armedAtMs) {
        return { status: 'reject', reason: 'first_query_native_birth_missing_or_old' };
      }
      // Older history may precede the one fresh query by several packets. Wait for its actual
      // row; a summary on a worker-only/partial packet is never enough to establish birth.
      queries = queries.filter(event => Date.parse(event.created_at || '') >= armedAtMs);
    }
    // Empty discovery is harmless, but a malformed query may have left only its refusal
    // witness. Judge that evidence above before ignoring a row-less packet.
    if (!body.events.length) return { status: 'wait' };
    // One native query may be listed more than once in the same packet (the live client copy and
    // the page's own history re-list share one native uuid). Distinct queries require an
    // attributable root terminal between them, regardless of transport packet boundaries.
    const born = new Set(queries.map(event => event.payload.uuid));
    const ambiguity = born.size > 1 ? queryAmbiguityAt(body.events) : null;
    if (born.size > 1 && queries.some(event => !/^\d{1,20}$/.test(String(event.sequence_num ?? ''))
      || !Number.isFinite(Date.parse(event.created_at || '')))
      || ambiguity !== null && (!Object.hasOwn(body, 'response_witness') || ambiguity >= armedAtMs)) {
      return { status: 'reject', reason: 'first_query_missing_or_ambiguous' };
    }
    // A packet the owned tab publishes on the exact route BEFORE its first query exists is not a
    // refusal. Observed 2026-09-22: on a fresh send the page's first history GET races its own
    // POST and answers an empty page, so the first packet that carries any projected row at all
    // can be a worker frame. The page, not this process, decides that order. Keep observing --
    // the caller holds such a packet in memory and stores nothing until one query binds.
    if (born.size === 0) return { status: 'hold' };
    // Current client queries leave payload.session_id empty or omit it. The successful GET's own endpoint is
    // stronger attribution than the route: the page observer preserves it for THIS batch, even
    // when provisional rows are later forwarded on a cse route. An overlapping setup event in
    // cse history never upgrades a different local_ query to cse provenance.
    const source = body.event_source === undefined ? null : eventEndpoint(body.event_source);
    if (body.event_source !== undefined && (!source || source.history !== body.history
      || (!source.provisional && source.session_id !== match[1]))) {
      return { status: 'reject', reason: 'query_endpoint_drift' };
    }
    const named = new Set(queries.filter(event => hasStatedSessionId(event.payload)).map(event => {
      const native = NATIVE_SESSION.exec(event.payload.session_id || '');
      return native ? `cse_${native[1]}` : '';
    }));
    if (named.size > 1) return { status: 'reject', reason: 'query_session_drift' };
    if (named.has('')) return { status: 'reject', reason: 'first_query_session_unrecognized' };
    if (named.size && !named.has(match[1])) return { status: 'reject', reason: 'query_session_drift' };
    if (queries.some(event => !hasStatedSessionId(event.payload))) {
      // Keep observing the real endpoint. Do not hold an unattributable provisional query for
      // later recording: only the exact query re-listed by the cse source can establish birth.
      if (source?.provisional) return { status: 'wait' };
      if (!source) return { status: 'reject', reason: 'first_query_session_unrecognized' };
      // In the current native shape a client query's event_id is its message uuid. Conflicting
      // identities or sequences cannot be repaired by a matching route or endpoint.
      if (queries.some(event => event.event_id !== event.payload.uuid
        || !/^\d{1,20}$/.test(String(event.sequence_num ?? '')))
        || queries.some(event => queries.some(other => other.payload.uuid === event.payload.uuid
          && String(other.sequence_num) !== String(event.sequence_num)))) {
        return { status: 'reject', reason: 'query_event_identity_drift' };
      }
    }
    // Arrival after arm does not make a history replay fresh. Only the native user-event birth
    // clock can establish that this exact query was created in the armed interval.
    const births = queries.map(event => Date.parse(event.created_at || '')).filter(Number.isFinite);
    const birth = births.length ? Math.min(...births) : NaN;
    if (!Number.isFinite(birth) || birth < armedAtMs) {
      return { status: 'reject', reason: 'first_query_native_birth_missing_or_old' };
    }
    return { status: 'bind', conversation_id: match[1], url };
  }
  if (surface === 'design') {
    const match = url.match(/^https:\/\/claude\.ai\/design\/p\/([0-9a-f-]+)$/i);
    if (!match || !UUID.test(match[1]) || body.project_id?.toLowerCase() !== match[1].toLowerCase()) {
      return { status: 'reject', reason: 'design_route_drift' };
    }
    if (!Array.isArray(body.observations)) {
      return { status: 'reject', reason: 'first_observation_missing' };
    }
    // design-watch-main.js `refresh()` ends every scope open with an unconditional `send()` that
    // carries NO observations (line 70), and the observer's 5 s heartbeat publishes the same empty
    // shape (observed live 2026-09-22 18:26Z: three consecutive `source_available:false,
    // observations: []` packets). After the pushState refresh that packet is by construction the
    // FIRST one on the new /design/p/<uuid> route, long before any native add is observable. It
    // says nothing about identity, so it holds the arm open instead of refusing it.
    // An observation batch that carries nothing is not a candidate and takes no held slot.
    if (!body.observations.length) return { status: 'wait' };
    if (body.source_available !== true) return { status: 'hold' };
    const users = body.observations.filter(observation => observation?.source_available === true
      && typeof observation.native_user_message_id === 'string' && observation.native_user_message_id);
    // One native user message may be listed by more than one observation of the same chat. Two
    // DISTINCT fresh user messages are real ambiguity and never bind.
    const named = new Set(users.map(observation =>
      `${observation.chat_id}|${observation.native_user_message_id}`));
    if (named.size > 1) return { status: 'reject', reason: 'design_query_missing_or_ambiguous' };
    if (named.size === 0) return { status: 'hold' };
    const one = users[0];
    const conversation = `design:${match[1].toLowerCase()}:${String(one.chat_id || '').toLowerCase()}`;
    // EVERY deduplicated copy of that one native message must agree on the project and on the
    // derived conversation, the same rule the Cowork branch applies to the session suffix above.
    // The copies already share chat + message id (`named.size === 1`), so one copy naming a
    // FOREIGN project is drift even when a sibling copy names this exact route, and the whole
    // packet refuses rather than binding whatever the first row happened to say.
    if (!UUID.test(one.chat_id || '') || users.some(observation =>
      observation.project_id?.toLowerCase() !== match[1].toLowerCase()
      || observation.conversation_id?.toLowerCase() !== conversation)) {
      return { status: 'reject', reason: 'design_identity_drift' };
    }
    // Design snapshots have no native message birth time. This action is projected only from a
    // successful native updateProjectData call; a plain loaded/history snapshot has no action.
    // Bind its exact newly-added user message, not a later assistant/other-chat action.
    // A snapshot observed before the arm is a replay of work this capture did not ask for, and an
    // unreadable observer clock proves nothing. Both still refuse outright.
    const observed = Date.parse(one.observed_at || body.source_observed_at || '');
    if (!Number.isFinite(observed) || observed < armedAtMs) {
      return { status: 'reject', reason: 'design_first_native_add_missing_or_old' };
    }
    // A fresh snapshot with no qualifying native add is a plain loaded/history view: the observer
    // attaches only after the SPA route transition and an `await import()` of the native module, so
    // it can legitimately see the project before it sees the birth of the message. Keep observing.
    const action = one.action;
    if (action?.type !== 'SHARED_ADD_MESSAGE' || action.chatId !== one.chat_id
      || action.messageId !== one.native_user_message_id) return { status: 'hold' };
    return { status: 'bind', conversation_id: conversation, url };
  }
  return { status: 'reject', reason: 'unsupported_surface' };
}

module.exports = { pendingRoute, firstNewSession };
