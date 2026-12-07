'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { createBrowserCoworkStore, isCoworkSessionId, structuralEvent, restatedRecord,
  MAX_BATCH, MAX_EVENTS } = require('./browser_cowork');
const { releaseCoworkHold } = require('./browser_cowork_hold_policy');
const { boundedCoworkContent, cleanCoworkContentRecord } = require('./cowork_content_feed');
const { contextTokens, turnCounts } = require('./browser_code_displayed_items');
const { nativeQueryId, projectEvent, withoutResultCost, cleanChatTitle, nativeClockOrder,
  cleanLevel } = require('../extensions/chat-watch/cowork-watch-signals');

const SOURCE = 'claude-desktop-cowork-chrome';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const UTC_TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/;
const FRESH_START_MS = 5 * 60_000;
const SOURCE_LEASE_MS = 90_000;
const MAX_ORIGINS = 100;
const MAX_TARGETS = 4;
const MAX_HISTORY = 1_500;
const MAX_CLOCK_SKEW_MS = 5_000;
const CLIENT_PLATFORMS = new Set(['desktop_app', 'web_claude_ai', 'other']);
const ERRORS = Object.freeze({
  account_unverified: 'Sign in to the matching Claude account in Chrome.',
  workspace_pending: 'Waiting for Claude to assign this conversation a worker.',
  identity_conflict: 'Claude reported conflicting identities for this conversation.',
  source_unavailable: 'The Claude worker is unavailable. Keep Chrome and Chat Watch running.',
  history_incomplete: 'Claude worker history is incomplete. Waiting for a complete read.',
});
const ACCOUNT_REASONS = new Set(['chrome_account_unavailable', 'chrome_account_mismatch', 'organization_ambiguous']);
const OPTIN_OFF = 'Desktop Cowork background reads are off in Orchestra Settings.';
const AWAITING_FRESH_READ = 'Waiting for a fresh Desktop Cowork read from Chat Watch.';
const SOURCE_LOST = 'Waiting for Chat Watch in a running Chrome profile signed in to Claude.';
const CATCHING_UP = 'Checking the latest Claude worker events after catching up.';

function isDesktopCoworkChromeWatch(watch) {
  return watch?.kind === 'ide_agent' && watch.provider === 'claude_cowork' && watch.surface === 'desktop'
    && watch.source === 'local' && watch.execution_mode === 'cloud' && watch.source_kind === SOURCE
    && !watch.host && !watch.remote_host && typeof watch.session_id === 'string'
    && isCoworkSessionId(watch.session_id) && watch.session_id === watch.session_id.trim();
}

function isOwner(owner) {
  return typeof owner?.organization_id === 'string' && UUID.test(owner.organization_id)
    && typeof owner.account_id === 'string' && UUID.test(owner.account_id);
}

function isLiveAccount(account) {
  return typeof account?.account_id === 'string' && UUID.test(account.account_id)
    && typeof account.device_sha256 === 'string' && /^[a-f0-9]{64}$/.test(account.device_sha256);
}

function sameOwner(a, b) {
  return a?.account_id === b?.account_id && a?.organization_id === b?.organization_id;
}

function restatedDesktopUsage(previous, value) {
  const signature = value == null ? null : JSON.stringify(value);
  const conflict = previous?.conflict || !!(previous?.signature && signature && previous.signature !== signature);
  return { signature: previous?.signature || signature, conflict, value: conflict ? null : value };
}

function recordDesktopRootTokenStatement(prior, eventId, events) {
  if (!eventId) return null;
  const previous = prior?.eventId === eventId ? prior : null;
  const event = events.find(candidate => candidate.event_id === eventId);
  if (!event) return previous;
  return { eventId, ...restatedDesktopUsage(previous, turnCounts(event.stats?.usage)) };
}

function collectDesktopChildContext(origin, events) {
  const statements = origin.childContextStatements ??= new Map();
  for (const event of events) {
    const p = event.payload;
    if (event.source !== 'worker' || p.type !== 'assistant' || !p.parent_tool_use_id
      || p.invalid_attribution || p.uuid !== event.event_id || !UUID.test(p.session_id || '')
      || !UTC_TIMESTAMP.test(event.created_at)) continue;
    const used = contextTokens(event.stats?.usage);
    const prior = statements.get(event.event_id);
    if (used !== null || prior) statements.set(event.event_id, restatedDesktopUsage(prior, used));
  }
  for (const id of statements.keys()) if (!origin.records.has(id)) statements.delete(id);
}

function desktopRootTerminal(origin, source, at) {
  if (source.native_state !== 'done' || source.native_turn_kind === 'notification'
    || source.native_resumes?.length || !source.native_terminal_event_id) return null;
  const event = origin.records?.get(source.native_terminal_event_id);
  const p = event?.payload;
  if (event?.source !== 'worker' || p.type !== 'result' || p.parent_tool_use_id != null
    || p.invalid_attribution || p.subtype !== 'success' || p.terminal_reason !== 'completed'
    || p.is_error !== false || p.terminal_origin && p.terminal_origin !== 'human'
    || p.user_message_uuid !== source.native_turn_id || p.user_message_uuids?.some(id => id !== source.native_turn_id)
    || !UUID.test(p.session_id || '') || !UTC_TIMESTAMP.test(event.created_at)
    || event.created_at !== source.native_terminal_at || Date.parse(event.created_at) > at) return null;
  if ([...origin.records.values()].some(next => next.source === 'worker' && next.payload.type === 'result'
    && next.payload.parent_tool_use_id == null && BigInt(next.sequence_num) > BigInt(event.sequence_num))) return null;
  return event;
}

function desktopRootTurnTokens(origin, event) {
  if (!event) return null;
  const statement = origin.rootTurnTokenStatement;
  const counts = statement?.eventId === event.event_id ? statement.value : null;
  return counts ? { ...counts, turn_tokens_stated_at: event.created_at,
    turn_token_source: 'claude-desktop-cowork-sdk-result' } : null;
}

function desktopRootSessionCost(origin, event) {
  if (!event) return null;
  const cost = origin.content.records[event.event_id]?.desktop_result_cost;
  if (!cost) return null;
  const query = origin.records.get(event.payload.user_message_uuid);
  if (query?.source !== 'client' || nativeQueryId(query) !== query.event_id) return null;
  const init = [...origin.records.values()].filter(({ source, payload }) => source === 'worker'
    && payload.type === 'system' && payload.subtype === 'init' && payload.parent_tool_use_id == null
    && payload.user_message_uuids?.includes(event.payload.user_message_uuid));
  if (!init.length || init.some(({ payload, sequence_num: sequence }) => payload.invalid_attribution
    || payload.session_id !== event.payload.session_id || BigInt(sequence) <= BigInt(query.sequence_num)
    || BigInt(sequence) >= BigInt(event.sequence_num)
    || payload.user_message_uuids.length !== 1 || payload.user_message_uuids[0] !== query.event_id
    || (payload.user_message_uuid != null && payload.user_message_uuid !== query.event_id))) return null;
  const report = require('./browser_cowork_displayed_items').sessionCost(cost, event.created_at);
  return report && { ...report, source: 'claude-cowork-desktop-sdk-session-cost' };
}

function recordDesktopWorkerLevel(origin, source, raw, notBefore) {
  if (!raw && !origin.rootWorkerLevel) return null;
  const history = [...origin.records.values()];
  const opening = history.find(event => nativeQueryId(event));
  if (!opening || BigInt(history[0].sequence_num) > 1n || opening.event_id !== source.native_turn_id
    || opening.payload.type !== 'user' || opening.payload.client_platform !== 'desktop_app'
    || opening.payload.parent_tool_use_id != null || source.native_resumes?.length
    || history.some(event => event !== opening && nativeQueryId(event))) return null;
  const inits = history.filter(event => event.source === 'worker' && event.payload.type === 'system'
    && event.payload.subtype === 'init' && BigInt(event.sequence_num) > BigInt(opening.sequence_num)
    && event.payload.parent_tool_use_id == null);
  const sdk = inits[0]?.payload.session_id;
  const ownInit = ({ payload: p }) => !p.invalid_attribution && p.session_id === sdk
    && p.user_message_uuids?.length === 1 && p.user_message_uuids[0] === opening.event_id
    && (p.user_message_uuid == null || p.user_message_uuid === opening.event_id);
  if (!UUID.test(sdk || '') || !inits.every(ownInit)) return null;
  const stats = origin.store.stats(origin.worker) || [];
  const initLevels = inits.map(init => stats.find(event => event.sequence_num === init.sequence_num && event.main)?.stats);
  const model = initLevels[0]?.model;
  if (!model || !initLevels.every(level => level?.model === model && !level.effort)) return null;
  const statement = raw && Object.keys(raw).length === 3 ? cleanLevel(raw) : null;
  const observed = Date.parse(statement?.observed_at);
  const valid = model && statement?.model === model && /^(?:minimal|low|medium|high|xhigh|max|ultra|adaptive)$/.test(statement.effort || '')
    && observed >= notBefore && observed <= origin.observedAt && observed >= Date.parse(inits.at(-1).created_at);
  const previous = origin.rootWorkerLevel?.query === opening.event_id ? origin.rootWorkerLevel : null;
  return { query: opening.event_id, ...restatedDesktopUsage(previous, valid ? { model, effort: statement.effort } : null) };
}

function creationKey(value) {
  if (typeof value !== 'string' || !UTC_TIMESTAMP.test(value)) return '';
  const time = Date.parse(value);
  const [seconds, fractions = ''] = value.slice(0, -1).split('.');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === seconds
    ? `${seconds}.${fractions.padEnd(6, '0')}Z` : '';
}

function validObservation(events, worker, { after, before, complete }) {
  if (!Array.isArray(events) || !events.length || events.length > MAX_HISTORY) return null;
  const byId = new Map();
  const projected = [];
  let previous;
  for (const event of events) {
    const envelope = projectEvent(event, { browserRoute: true, coworkNotificationReport: true });
    if (!envelope) return null;
    const sanitized = withoutResultCost(envelope);
    const row = structuralEvent(sanitized, { coworkNotificationReport: true });
    if (!row || !/^(0|[1-9]\d{0,19})$/.test(row.sequence_num) || byId.has(row.event_id)) return null;
    const sequence = BigInt(row.sequence_num);
    if (previous === undefined) {
      const meetsStart = after ? row.sequence_num === after : sequence <= 1n;
      if (complete !== meetsStart || (after && sequence < BigInt(after))) return null;
    } else if (sequence !== previous + 1n) return null;
    const querySession = row.source === 'client' && row.payload.type === 'user' ? row.payload.session_id : null;
    if (isCoworkSessionId(querySession) && worker !== querySession) return null;
    const requestSession = row.payload.request?.handoff_session_id;
    if (requestSession && requestSession !== worker) return null;
    if (Object.hasOwn(event.payload, 'client_platform') && nativeQueryId(row)) {
      row.payload.client_platform = CLIENT_PLATFORMS.has(event.payload.client_platform) ? event.payload.client_platform : 'other';
      sanitized.payload.client_platform = row.payload.client_platform;
    }
    byId.set(row.event_id, row);
    projected.push(sanitized);
    previous = sequence;
  }
  if (before && previous !== BigInt(before) - 1n) return null;
  return { records: byId, events: projected };
}

function createDesktopCoworkTracker({
  dataDir, settings, isEnabled, readOwner, readLiveAccount = () => null, watches, now = Date.now, recordingEnabled = false,
} = {}) {
  const file = path.join(dataDir, 'claude-desktop-cowork-origins.json');
  const origins = new Map();
  const workers = new Map();
  let enabled = false;
  let consentEpoch = 0;
  let textEnabled = false;
  let issuedAt = 0;
  let observerStatus = 'observer_unavailable';
  let latestStart;
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved.version === 1 && Array.isArray(saved.origins)) {
      for (const row of saved.origins.slice(-MAX_ORIGINS)) {
        if (!UUID.test(row?.conversationId || '') || !isOwner(row.owner) || !isCoworkSessionId(row.worker)
          || !Number.isSafeInteger(row.submittedAt) || row.submittedAt > now()
          || !Number.isSafeInteger(row.createdAt) || row.createdAt < row.submittedAt - MAX_CLOCK_SKEW_MS
          || (row.createdAtKey != null && (!creationKey(row.createdAtKey)
            || creationKey(row.createdAtKey) !== row.createdAtKey || Date.parse(row.createdAtKey) !== row.createdAt))
          || workers.has(row.worker) || origins.has(row.conversationId)
          || (row.liveAccount != null && (!isLiveAccount(row.liveAccount)
            || row.liveAccount.account_id !== row.owner.account_id))) continue;
        const origin = { conversationId: row.conversationId, owner: row.owner, worker: row.worker,
          submittedAt: row.submittedAt, createdAt: row.createdAt, createdAtKey: row.createdAtKey ?? '',
          liveAccount: row.liveAccount ?? null, ownerConfirmed: row.ownerConfirmed === true || !row.liveAccount };
        origins.set(origin.conversationId, origin);
        workers.set(origin.worker, origin);
      }
    }
  } catch (err) {
    if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
  }

  function persist() {
    const saved = [...origins.values()].filter(origin => origin.worker && !origin.identityConflict)
      .map(({ conversationId, owner, worker, submittedAt, createdAt, createdAtKey, liveAccount, ownerConfirmed }) =>
        ({ conversationId, owner, worker, submittedAt, createdAt, ...(createdAtKey ? { createdAtKey } : {}),
          ...(liveAccount ? { liveAccount } : {}), ...(ownerConfirmed ? { ownerConfirmed: true } : {}) }));
    const temp = file + '.tmp';
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(temp, JSON.stringify({ version: 1, origins: saved }) + '\n', { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  function loseSource(origin, reason, keepRecovery = false) {
    origin.snapshot = null;
    origin.wakeSnapshot = null;
    origin.content = null;
    if (!keepRecovery) origin.recovery = null;
    origin.error = reason;
  }

  function syncConsent() {
    const next = isEnabled(settings())?.enabled === true;
    if (next !== enabled) {
      enabled = next;
      consentEpoch++;
      for (const origin of origins.values()) {
        origin.lease = null;
        if (!next) loseSource(origin, OPTIN_OFF);
        else if (origin.error === OPTIN_OFF) origin.error = AWAITING_FRESH_READ;
      }
    }
    const nextText = settings()?.desktop_cloud_text_optin === true;
    if (nextText !== textEnabled) {
      textEnabled = nextText;
      for (const origin of origins.values()) revokeBody(origin);
    }
    return enabled;
  }

  function linked(origin) {
    return origin.worker ? watches().filter(({ taskId, watch }) => typeof taskId === 'string' && taskId
      && isDesktopCoworkChromeWatch(watch) && watch.session_id === origin.worker) : [];
  }

  function bodyOwner(origin) {
    const bindings = textEnabled ? linked(origin) : [];
    if (bindings.length !== 1) return null;
    const [{ taskId, watch }] = bindings;
    return watch.stream_optin === true && UTC_TIMESTAMP.test(watch.linked_at || '')
      ? JSON.stringify([taskId, SOURCE, origin.worker, watch.linked_at]) : null;
  }

  function revokeBody(origin) {
    origin.content = null;
    origin.wakeSnapshot = null;
    if (origin.lease) origin.lease.bodyOwner = null;
    if (origin.recovery) {
      origin.recovery.owner = null;
      origin.recovery.content = new Map();
    }
  }

  function revokeWatchContent(watch) {
    const origin = isDesktopCoworkChromeWatch(watch) ? workers.get(watch.session_id) : null;
    if (origin) revokeBody(origin);
  }

  function eligible(origin) {
    return !origin.identityConflict && (linked(origin).length > 0 || now() - origin.submittedAt <= FRESH_START_MS);
  }

  function liveAccountIsCurrent(origin) {
    // The exact conversation row establishes ownership, but remains on disk
    // after sign-out. Keep checking the Desktop account after that row arrives.
    const expectedAccount = origin.liveAccount?.account_id || origin.owner?.account_id;
    const current = readLiveAccount();
    if (expectedAccount && isLiveAccount(current) && current.account_id === expectedAccount
      && (!origin.liveAccount || current.device_sha256 === origin.liveAccount.device_sha256)) return true;
    origin.lease = null;
    loseSource(origin, ERRORS.account_unverified);
    origin.lookup = 'desktop_account_unavailable';
    return false;
  }

  function allow(conversationId, token) {
    if (!syncConsent()) return null;
    const origin = origins.get(conversationId);
    if (!origin?.lease || typeof token !== 'string' || origin.lease.token !== token
      || origin.lease.until <= now() || !eligible(origin) || !liveAccountIsCurrent(origin)) return null;
    return origin;
  }

  function onNativeObservation(message) {
    if (message?.status !== 'local_submit') {
      if (['ready', 'accessibility_unavailable', 'input_monitoring_unavailable', 'process_tap_unavailable',
        'observer_unavailable', 'waiting_for_claude']
        .includes(message?.status)) observerStatus = message.status;
      return false;
    }
    const id = message.uuid;
    const at = typeof message.submittedAt === 'number' ? message.submittedAt : Date.parse(message.submittedAt || '');
    if (typeof id !== 'string' || !UUID.test(id) || !Number.isSafeInteger(at)
      || at > now() || now() - at > FRESH_START_MS || origins.has(id)) return false;
    while (origins.size >= MAX_ORIGINS) {
      const discard = [...origins.values()].find(origin => !eligible(origin));
      if (!discard) return false;
      origins.delete(discard.conversationId);
      workers.delete(discard.worker);
    }
    // This reads local sign-in metadata only. The background switch still
    // gates all Chrome leases and conversation lookups.
    const account = readLiveAccount();
    const liveAccount = isLiveAccount(account)
      ? { account_id: account.account_id, device_sha256: account.device_sha256 } : null;
    latestStart = { conversationId: id, submittedAt: at, liveAccount,
      lookup: liveAccount ? 'awaiting_chrome' : 'desktop_account_unavailable' };
    origins.set(id, latestStart);
    return true;
  }

  async function pending() {
    if (!syncConsent()) return { enabled: false, targets: [] };
    const epoch = consentEpoch;
    const targets = [];
    let active = false;
    const ordered = [...origins.values()].filter(origin => eligible(origin) && !origin.ownerRead
      && (origin.liveAccount || origin.owner)
      && !(origin.lease?.until > now()))
      .sort((a, b) => (a.polled || 0) - (b.polled || 0))
      .slice(0, MAX_TARGETS);
    for (const origin of ordered) {
      if (origin.ownerRead || origin.lease?.until > now()) continue;
      origin.polled = ++issuedAt;
      if (!origin.ownerConfirmed) {
        let owner;
        origin.ownerRead = true;
        try {
          owner = await readOwner(origin.conversationId);
        } finally {
          origin.ownerRead = false;
        }
        if (!syncConsent() || consentEpoch !== epoch) return { enabled, targets: [] };
        if (origins.get(origin.conversationId) !== origin || !eligible(origin)) continue;
        if (isOwner(owner)) {
          if (origin.owner && !sameOwner(origin.owner, owner)
            || origin.liveAccount && origin.liveAccount.account_id !== owner.account_id) {
            origin.lease = null;
            origin.identityConflict = true;
            loseSource(origin, ERRORS.identity_conflict);
            origin.lookup = 'identity_conflict';
            if (origin.worker) persist();
            continue;
          }
          if (!liveAccountIsCurrent(origin)) continue;
          origin.owner = { organization_id: owner.organization_id, account_id: owner.account_id };
          origin.ownerConfirmed = true;
          if (origin.lookup === 'desktop_account_unavailable') origin.lookup = 'awaiting_chrome';
          if (origin.worker) persist();
        }
      }
      if (!liveAccountIsCurrent(origin)) continue;
      const expectedOrganization = (origin.owner || origin.recovery?.sourceOwner)?.organization_id;
      const resolveOwner = !origin.ownerConfirmed;
      const targetOwner = resolveOwner
        ? { ...origin.liveAccount, organization_id: null,
          ...(expectedOrganization ? { required_organization_id: expectedOrganization } : {}) }
        : origin.owner;
      if (!targetOwner) continue;
      if (origin.lease?.until > now()) continue;
      if (origin.recovery?.until <= now()) origin.recovery = null;
      const after = origin.sequence;
      const before = origin.recovery?.events[0].sequence_num;
      const issuedAtMs = now();
      origin.lease = { token: randomUUID(), issuedAtMs, until: issuedAtMs + SOURCE_LEASE_MS, after, before, resolveOwner };
      const expectedCreation = origin.createdAtKey || origin.recovery?.createdAtKey;
      targets.push({ conversation_id: origin.conversationId, ...targetOwner, lease: origin.lease.token,
        submitted_at_ms: origin.submittedAt, ...(expectedCreation ? { expected_created_at: expectedCreation } : {}),
        ...(after ? { after_sequence: after } : {}), ...(before ? { before_sequence: before } : {}) });
      // The stored snapshot still says Working during a known job or wake
      // hold even after the board's read-time settle releases it.
      if (origin.wakeSnapshot || !['done', 'cancelled'].includes(origin.snapshot?.native_state)) active = true;
    }
    return { enabled: true, targets, ...(targets.length && !active ? { settled_only: true } : {}) };
  }

  function authorize({ conversation_id: id, lease } = {}) {
    const origin = allow(id, lease);
    if (!origin) return { allowed: false };
    const owner = bodyOwner(origin);
    if (!Object.hasOwn(origin.lease, 'bodyOwner')) origin.lease.bodyOwner = owner;
    if (origin.lease.bodyOwner !== owner) origin.lease.bodyOwner = null;
    return { allowed: true, stream_optin: owner !== null && origin.lease.bodyOwner === owner };
  }

  function observe({ conversation_id: id, lease, status, worker_id: worker, events, history_complete: complete,
    conversation_created_at: chatCreated, stream_optin: streamOptin, content, native_title: nativeTitle,
    resolved_owner: resolvedOwner, reason, native_worker_level: workerLevel } = {}) {
    const origin = allow(id, lease);
    if (!origin) return false;
    const { bodyOwner: owner, issuedAtMs, after, before, resolveOwner } = origin.lease;
    const recovery = before ? origin.recovery : null;
    origin.lease = null;
    if (status !== 'ready') {
      if (typeof status !== 'string' || !Object.hasOwn(ERRORS, status)) return false;
      loseSource(origin, ERRORS[status]);
      origin.lookup = status === 'account_unverified' && ACCOUNT_REASONS.has(reason) ? reason : status;
      return true;
    }
    const sourceOwner = resolveOwner ? resolvedOwner : origin.owner;
    if (!isOwner(sourceOwner) || resolveOwner && (sourceOwner.account_id !== origin.liveAccount?.account_id
      || origin.owner && !sameOwner(origin.owner, sourceOwner))
      || !resolveOwner && resolvedOwner !== undefined || recovery && !sameOwner(recovery.sourceOwner, sourceOwner)) {
      loseSource(origin, ERRORS.identity_conflict);
      origin.lookup = 'identity_conflict';
      return false;
    }
    if (!isCoworkSessionId(worker) || worker !== worker.trim() || origin.worker && origin.worker !== worker
      || workers.has(worker) && workers.get(worker) !== origin || recovery && recovery.worker !== worker) {
      loseSource(origin, ERRORS.identity_conflict);
      return false;
    }
    // Corroborate the local transition with the exact sidebar row's own creation.
    // Opening an old conversation with the same first message cannot qualify.
    const createdAtKey = creationKey(chatCreated);
    const createdAt = Date.parse(createdAtKey);
    if (!Number.isFinite(createdAt) || createdAt < origin.submittedAt - MAX_CLOCK_SKEW_MS
      || createdAt > now() + MAX_CLOCK_SKEW_MS || origin.createdAt !== undefined && origin.createdAt !== createdAt
      || origin.createdAtKey && origin.createdAtKey !== createdAtKey
      || recovery && recovery.createdAtKey !== createdAtKey) {
      loseSource(origin, ERRORS.identity_conflict);
      return false;
    }
    const segment = typeof complete === 'boolean' && validObservation(events, worker, { after, before, complete });
    if (!segment || (before && !recovery) || segment.records.size + (recovery?.records.size || 0) > MAX_EVENTS
      || recovery && [...segment.records.keys()].some(id => recovery.records.has(id))) {
      loseSource(origin, ERRORS.history_incomplete);
      return false;
    }
    const rows = new Map([...segment.records, ...(recovery?.records || [])]);
    const currentBodyOwner = streamOptin === true && owner && owner === bodyOwner(origin) ? owner : null;
    const rawBodies = currentBodyOwner && content && typeof content === 'object' && !Array.isArray(content) ? content : {};
    const priorBodies = currentBodyOwner && recovery?.owner === currentBodyOwner ? recovery.content : [];
    const bodies = new Map(priorBodies);
    for (const [eventId, body] of Object.entries(rawBodies)) {
      const clean = cleanCoworkContentRecord(body, rows.get(eventId) || origin.records?.get(eventId),
        { coworkNotificationReport: true, desktop: true });
      if (clean) bodies.set(eventId, clean);
    }
    events = segment.events.concat(recovery?.events || []);
    if (!complete) {
      origin.recovery = { worker, createdAtKey, sourceOwner, records: rows, events, owner: currentBodyOwner,
        content: new Map(boundedCoworkContent(bodies)), until: now() + SOURCE_LEASE_MS };
      loseSource(origin, ERRORS.history_incomplete, true);
      return true;
    }
    origin.recovery = null;
    const overlap = after ? rows.values().next().value : null;
    if ((after && (!overlap || !restatedRecord(origin.records.get(overlap.event_id), overlap)))
      || (!after && origin.records && [...origin.records].some(([id, prior]) => !restatedRecord(prior, rows.get(id))))
      || [...rows].some(([id, row]) => origin.records?.has(id) && !restatedRecord(origin.records.get(id), row))) {
      loseSource(origin, ERRORS.history_incomplete);
      return false;
    }
    // Mobile, browser and other-Mac starts never enter this reader's origin table. The
    // worker's first query, where it states a frontend, must agree with that local start.
    if (!after) {
      const firstQuery = [...rows.values()].find(row => nativeQueryId(row) && row.payload.type === 'user'
        && row.payload.parent_tool_use_id == null);
      if (!firstQuery || (firstQuery.payload.client_platform && firstQuery.payload.client_platform !== 'desktop_app')) {
        loseSource(origin, ERRORS.identity_conflict);
        return false;
      }
    }
    const store = origin.store ?? createBrowserCoworkStore({ browserCowork: true, desktopToolCount: true,
      requireJoinedSubagents: true, holdPolicy: 'hold-v2', now });
    const changed = events.filter(event => {
      const prior = origin.records?.get(event.event_id);
      return !prior || restatedRecord(prior, rows.get(event.event_id)) !== prior;
    });
    let result;
    for (let start = 0; start < changed.length; start += MAX_BATCH) {
      result = store.ingest(worker, changed.slice(start, start + MAX_BATCH), { history: true });
      if (!result.ok) {
        loseSource(origin, ERRORS.identity_conflict);
        return false;
      }
    }
    if (!result) result = store.ingest(worker, [], { history: true });
    if (!result.ok || result.snapshot.source_available !== true) {
      loseSource(origin, ERRORS.source_unavailable);
      return false;
    }
    if (!origin.worker || !origin.createdAtKey) {
      const previous = { owner: origin.owner, worker: origin.worker, createdAt: origin.createdAt, createdAtKey: origin.createdAtKey };
      Object.assign(origin, { owner: { account_id: sourceOwner.account_id, organization_id: sourceOwner.organization_id },
        worker, createdAt, createdAtKey });
      try {
        persist();
      } catch (err) {
        Object.assign(origin, previous);
        throw err;
      }
      workers.set(worker, origin);
    }
    const retained = new Map([...(origin.records || []), ...rows]);
    origin.records = new Map([...retained].slice(-MAX_EVENTS));
    collectDesktopChildContext(origin, events);
    if (recordingEnabled) {
      const capture = new Map(origin.recordingEvents);
      for (const event of events) capture.set(event.event_id, event);
      origin.recordingEvents = new Map([...capture].slice(-MAX_HISTORY));
    }
    origin.sequence = [...rows.values()].at(-1).sequence_num;
    origin.store = store;
    // Older pages complete the retained prefix, but its head was read on a
    // prior poll. Wait for a fresh read at that watermark before publishing.
    origin.snapshot = recovery ? null : { ...result.snapshot, session_id: worker };
    origin.rootTurnTokenStatement = recordDesktopRootTokenStatement(origin.rootTurnTokenStatement,
      result.snapshot.native_terminal_event_id, events);
    origin.observedAt = now();
    if (!recovery) origin.rootWorkerLevel = recordDesktopWorkerLevel(origin, result.snapshot, workerLevel, issuedAtMs);
    origin.error = recovery ? CATCHING_UP : '';
    origin.lookup = recovery ? 'history_incomplete' : 'worker_verified';
    const previousContent = origin.content;
    origin.content = null;
    origin.wakeSnapshot = null;
    if (currentBodyOwner) {
      const sameOwner = previousContent?.owner === currentBodyOwner;
      const records = new Map(sameOwner ? Object.entries(previousContent.records) : []);
      const promptStamps = new Map(sameOwner ? previousContent.promptStamps : []);
      const agentResultStamps = new Map(sameOwner ? previousContent.agentResultStamps : []);
      const resultCostStamps = new Map(sameOwner ? previousContent.resultCostStamps : []);
      for (const eventId of new Set([...rows.keys(), ...bodies.keys()])) {
        const previous = records.get(eventId), next = bodies.get(eventId);
        if (previous?.desktop_full_prompt && !next?.desktop_full_prompt) {
          const { desktop_full_prompt: _prompt, ...body } = previous;
          records.set(eventId, body);
        }
        if (next?.desktop_full_prompt) {
          const stamp = createHash('sha256').update(next.desktop_full_prompt, 'utf16le').digest('hex');
          if (!promptStamps.has(eventId)) promptStamps.set(eventId, stamp);
          else if (promptStamps.get(eventId) !== stamp) {
            promptStamps.set(eventId, null);
            delete next.desktop_full_prompt;
          }
        }
        for (const [field, stamps] of [['desktop_agent_result', agentResultStamps], ['desktop_result_cost', resultCostStamps]]) {
          const priorResult = records.get(eventId), freshResult = next?.[field];
          if (priorResult?.[field] && !freshResult) {
            const { [field]: _result, ...body } = priorResult;
            records.set(eventId, body);
          }
          if (!freshResult) continue;
          const stamp = JSON.stringify(freshResult);
          // Omission withdraws a sidecar. A conflicting restatement cannot
          // reset this event's statement within the same grant.
          if (!stamps.has(eventId)) stamps.set(eventId, stamp);
          else if (stamps.get(eventId) !== stamp) {
            stamps.set(eventId, null);
            delete next[field];
          }
        }
      }
      for (const [eventId, body] of bodies) records.set(eventId, body);
      let title = sameOwner ? previousContent.title : null;
      const candidate = cleanChatTitle(nativeTitle, worker, id);
      const observed = Date.parse(candidate?.observed_at);
      if (candidate?.record === 'conversation-list' && observed >= issuedAtMs && observed <= origin.observedAt) {
        const order = title ? nativeClockOrder(candidate.updated_at, title.updated_at) : 1;
        if (order === 1 || order === 0 && candidate.text === title.text) title = candidate;
        else if (order === 0) title = { updated_at: title.updated_at, text: '' };
      }
      origin.content = { owner: currentBodyOwner, records: Object.fromEntries(boundedCoworkContent(records)),
        epoch: sameOwner ? previousContent.epoch : randomUUID(), title,
        promptStamps: new Map([...promptStamps].filter(([eventId]) => retained.has(eventId))),
        agentResultStamps: new Map([...agentResultStamps].filter(([eventId]) => retained.has(eventId))),
        resultCostStamps: new Map([...resultCostStamps].filter(([eventId]) => retained.has(eventId))) };
      if (origin.snapshot && records.size) {
        const held = store.withDesktopWakeHold(worker, origin.snapshot, origin.content.records);
        if (held !== origin.snapshot) origin.wakeSnapshot = held;
      }
    }
    return true;
  }

  function snapshot(worker) {
    const origin = workers.get(worker);
    if (!syncConsent()) return { session_id: worker, source_available: false, source_error: OPTIN_OFF };
    if (origin?.identityConflict) {
      return { session_id: worker, source_available: false, source_error: ERRORS.identity_conflict };
    }
    if (origin && !liveAccountIsCurrent(origin)) {
      return { session_id: worker, source_available: false, source_error: ERRORS.account_unverified };
    }
    if (origin?.snapshot && now() - origin.observedAt <= SOURCE_LEASE_MS) {
      const withWake = origin.wakeSnapshot && origin.content?.owner === bodyOwner(origin);
      const result = releaseCoworkHold(withWake ? origin.wakeSnapshot : origin.snapshot, now());
      const opening = [...origin.records.values()].find(row => row.sequence_num === result.native_turn_sequence);
      return opening?.payload.client_platform ? { ...result, native_client_platform: opening.payload.client_platform } : result;
    }
    if (origin?.snapshot) loseSource(origin, SOURCE_LOST);
    return { session_id: worker, source_available: false, source_error: origin?.error || SOURCE_LOST };
  }

  function currentStart(origin) {
    if (!origin?.worker || now() - origin.submittedAt > FRESH_START_MS) return null;
    const state = snapshot(origin.worker);
    return state.source_available ? state : null;
  }

  const linkable = state => !!state?.native_turn_id && state.native_state !== 'unknown';

  function discover() {
    if (!syncConsent()) return [];
    return [...workers.values()].flatMap(origin => {
      const state = currentStart(origin);
      if (!linkable(state)) return [];
      return [{ ...state, kind: 'ide_agent', provider: 'claude_cowork', surface: 'desktop', source: 'local',
        source_kind: SOURCE, execution_mode: 'cloud', state_location: 'cloud', session_id: origin.worker,
        title: state.title || 'Desktop Cowork', mtime_ms: origin.submittedAt }];
    });
  }

  function history(watch) {
    const origin = isDesktopCoworkChromeWatch(watch) ? workers.get(watch.session_id) : null;
    if (!origin || !linked(origin).some(binding => binding.watch === watch) || !snapshot(watch.session_id).source_available) return null;
    const allowed = watch.stream_optin === true && origin.content && origin.content.owner === bodyOwner(origin);
    return { ...origin.store.history(origin.worker), source_kind: SOURCE, source_observed_at: new Date(origin.observedAt).toISOString(),
      desktop_child_contexts: origin.childContextStatements,
      content_optin: !!allowed, content: allowed ? origin.content.records : {} };
  }

  function contentConsent(watch) {
    const origin = isDesktopCoworkChromeWatch(watch) ? workers.get(watch.session_id) : null;
    if (!origin || watch.stream_optin !== true || !linked(origin).some(binding => binding.watch === watch)
      || !snapshot(watch.session_id).source_available || !origin.content || bodyOwner(origin) !== origin.content.owner) return { allowed: false };
    return { allowed: true, source_key: origin.content.owner, epoch: origin.content.epoch };
  }

  function titleForWatch(watch) {
    if (contentConsent(watch).allowed !== true) return null;
    const title = workers.get(watch.session_id)?.content?.title;
    const observed = Date.parse(title?.observed_at);
    return title?.text && observed <= now() && now() - observed <= SOURCE_LEASE_MS
      ? { text: title.text, updated_at: title.updated_at } : null;
  }

  function publicationAuthority(watch) {
    const origin = isDesktopCoworkChromeWatch(watch) ? workers.get(watch.session_id) : null;
    if (!origin || !linked(origin).some(binding => binding.watch === watch)) return null;
    const source = snapshot(watch.session_id);
    const available = source.source_available === true && !!source.native_turn_id
      && source.native_turn_id === watch.native_turn_id && watch.native_source_state === 'observed';
    const body = available ? contentConsent(watch) : null;
    const pending = available && source.native_state === 'needs_input' ? source.pending_gates?.[0] : null;
    const gate = pending?.request_id === watch.native_request_id && pending?.native_turn_id === source.native_turn_id
      && pending?.parent === null ? pending : null;
    const prompt = body?.allowed === true ? origin.content.records[source.native_turn_id] : null;
    const terminal = available ? desktopRootTerminal(origin, source, now()) : null;
    return { available, error: source.source_error || null,
      turn: available ? source.native_turn_id : null, bodyEpoch: body?.allowed === true ? body.epoch : null,
      sequence: available ? source.native_sequence : null, state: available ? source.native_state : null,
      requestId: pending?.request_id || '',
      gate: gate ? { kind: gate.kind, at: gate.at } : null,
      promptBody: prompt?.desktop_full_prompt ? { query: source.native_turn_id, text: prompt.desktop_full_prompt } : null,
      workerLevel: available && origin.rootWorkerLevel?.query === source.native_turn_id ? origin.rootWorkerLevel.value : null,
      turnTokens: desktopRootTurnTokens(origin, terminal),
      sessionCost: body?.allowed === true ? desktopRootSessionCost(origin, terminal) : null };
  }

  function stats(worker) {
    const origin = workers.get(worker);
    return origin && linked(origin).length && snapshot(worker).source_available ? origin.store.stats(worker) : null;
  }

  function recordingInput(watch) {
    const origin = isDesktopCoworkChromeWatch(watch) ? workers.get(watch.session_id) : null;
    if (!recordingEnabled || !origin || !origin.createdAtKey || !linked(origin).some(binding => binding.watch === watch)) return null;
    const state = snapshot(origin.worker);
    const events = state.source_available === true ? [...(origin.recordingEvents?.values() || [])] : [];
    let sourceStatus = 'observed';
    if (state.source_available !== true) {
      if (!enabled) sourceStatus = 'opted_out';
      else if (origin.identityConflict) sourceStatus = 'native_owner_conflict';
      else if (origin.lookup === 'desktop_account_unavailable') sourceStatus = 'desktop_account_unavailable';
      else if (state.source_error === AWAITING_FRESH_READ) sourceStatus = 'awaiting_fresh_read';
      else if (state.source_error === SOURCE_LOST) sourceStatus = origin.observedAt == null ? 'not_observed' : 'lease_expired';
      else if (state.source_error === CATCHING_UP) sourceStatus = 'catching_up';
      else sourceStatus = Object.keys(ERRORS).find(key => ERRORS[key] === state.source_error) || 'source_unavailable';
    }
    return {
      version: 1,
      conversation_id: origin.conversationId,
      worker_id: origin.worker,
      submitted_at_ms: origin.submittedAt,
      conversation_created_at: origin.createdAtKey,
      linked_at: watch.linked_at,
      last_observed_at_ms: origin.observedAt ?? null,
      source_status: sourceStatus,
      source_available: state.source_available === true,
      source_error: state.source_available === true ? null : state.source_error,
      history_complete: events.length > 0 && BigInt(events[0].sequence_num) <= 1n
        && String(events.at(-1).sequence_num) === origin.sequence,
      events,
    };
  }

  function recordingScheduleReceipts(watch) {
    if (!recordingEnabled) return [];
    const retained = history(watch);
    if (retained?.content_optin !== true) return [];
    const { events, content } = retained;
    const { scheduledWakes, receiptClocks } = require('./browser_code_scheduled_wakes');
    const byId = new Map(events.map(event => [event.event_id, event]));
    return scheduledWakes(events, content).calls.flatMap(call => {
      const start = byId.get(call.call_event_id), result = byId.get(call.result_event_id);
      const sdk = start?.payload.session_id;
      const clocks = receiptClocks(content[call.result_event_id]?.results?.[call.tool_use_id]?.text);
      if (!sdk || result?.payload.session_id !== sdk || !clocks || clocks.trigger_id !== call.trigger_id) return [];
      return [{ call_event_id: call.call_event_id, result_event_id: call.result_event_id,
        tool_use_id: call.tool_use_id, sdk_session_id: sdk, ...clocks }];
    });
  }

  return { onNativeObservation, syncConsent, revokeWatchContent, pending, authorize, observe, snapshot, discover,
    history, contentConsent, titleForWatch, publicationAuthority, stats, recordingInput, recordingScheduleReceipts,
    workerForConversation: id => {
      const origin = origins.get(id);
      return origin?.createdAtKey && !origin.identityConflict ? origin.worker : '';
    },
    status: () => {
      const enabled = syncConsent();
      const latest = enabled && latestStart && now() - latestStart.submittedAt <= FRESH_START_MS ? latestStart : null;
      const state = currentStart(latest);
      return { enabled, observer: observerStatus,
        ...(latest ? { lookup: state && !linkable(state) ? 'worker_state_unknown' : latest.lookup } : {}) };
    },
    hasCurrentOrigin: worker => !!currentStart(workers.get(worker)),
    canLink: worker => discover().some(row => row.session_id === worker) };
}

module.exports = { createDesktopCoworkTracker, isDesktopCoworkChromeWatch, DESKTOP_COWORK_CHROME_SOURCE: SOURCE,
  DESKTOP_COWORK_AWAITING_FRESH_READ: AWAITING_FRESH_READ };
