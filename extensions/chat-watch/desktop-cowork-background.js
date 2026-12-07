(function (root) {
  'use strict';

  const CLAUDE = 'https://claude.ai';
  const ROUTE = '/api/browser-chats/desktop-cowork';
  const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  const WORKER = /^cse_[A-Za-z0-9]{12,80}$/;
  const CURSOR = /^\d{1,20}$/;
  const ACCOUNT_FAILURES = new Set(['chrome_account_unavailable', 'chrome_account_mismatch', 'organization_ambiguous']);
  const LEASE = /^[A-Za-z0-9_-]{16,200}$/;
  const LIST_LIMIT = 30;
  const LIST_PAGES = 4;
  const EVENT_PAGES = 3;
  const EVENT_LIMIT = 500;
  const MAX_TARGETS = 4;
  const MAX_MEMBERSHIPS = 4;
  const POLL_MS = 8000;
  const REQUEST_TIMEOUT_MS = 4000;
  const TARGET_TIMEOUT_MS = 45000;
  const CREATION_SKEW_MS = 5000;

  function uuid(value) {
    return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : '';
  }

  function targetFrom(value) {
    const conversation_id = uuid(value?.conversation_id);
    const unresolved = value?.organization_id === null;
    const organization_id = unresolved ? null : uuid(value?.organization_id);
    const device_sha256 = value?.device_sha256;
    const requiredOrganization = uuid(value?.required_organization_id);
    if (value && Object.hasOwn(value, 'required_organization_id') && (!unresolved || !requiredOrganization)) return null;
    if (unresolved ? typeof device_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(device_sha256) : !organization_id) return null;
    const account_id = uuid(value?.account_id);
    const lease = value?.lease;
    const submittedAt = value?.submitted_at_ms;
    if (!Number.isSafeInteger(submittedAt) || submittedAt <= 0) return null;
    let expectedCreation;
    if (Object.hasOwn(value, 'expected_created_at')) {
      expectedCreation = creationKey(value.expected_created_at);
      if (!expectedCreation || expectedCreation !== value.expected_created_at) return null;
    }
    const afterSequence = value?.after_sequence == null ? null : sequence(value.after_sequence);
    const beforeSequence = value?.before_sequence == null ? null : sequence(value.before_sequence);
    if (value?.after_sequence != null && afterSequence === null) return null;
    if (value?.before_sequence != null && (beforeSequence === null || beforeSequence === 0n
      || (afterSequence !== null && beforeSequence <= afterSequence))) return null;
    return conversation_id && account_id && typeof lease === 'string' && LEASE.test(lease)
      ? { conversation_id, organization_id, account_id, lease, afterSequence, beforeSequence, submittedAt, expectedCreation,
        ...(unresolved ? { device_sha256, requiredOrganization } : {}) } : null;
  }

  async function readJson(response, limit, acceptedErrorStatus = 0) {
    if ((!response.ok && response.status !== acceptedErrorStatus) || !response.body || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') || '')) {
      await response.body?.cancel();
      return null;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0;
    let text = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return JSON.parse(text + decoder.decode());
        bytes += value.byteLength;
        if (bytes > limit) return null;
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  function creationKey(value) {
    const match = typeof value === 'string' && /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?Z$/.exec(value);
    if (!match) return '';
    const time = Date.parse(value);
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 19) !== match[1]) return '';
    return match[1] + '.' + (match[2] || '').padEnd(6, '0') + 'Z';
  }

  function creationFits(creation, target, now) {
    if (!creation || (target.expectedCreation && creation !== target.expectedCreation)) return false;
    const millis = BigInt(Date.parse(creation));
    const micros = millis * 1000n + BigInt(creation.slice(-4, -1));
    const skew = BigInt(CREATION_SKEW_MS);
    return micros >= (BigInt(target.submittedAt) - skew) * 1000n
      && micros <= (BigInt(now()) + skew) * 1000n;
  }

  // Keep only the signed-in account and its selected organization. Unresolved
  // multi-membership accounts can establish scope only from the exact conversation.
  async function readSignedInAccount(read, target, now = Date.now) {
    const unresolved = target?.organization_id === null;
    const knownOrganization = uuid(target?.organization_id);
    const expectedAccount = uuid(target?.account_id);
    if (!expectedAccount || (!unresolved && !knownOrganization)) return null;
    const failure = reason => unresolved ? { reason } : null;
    const account = await read('/api/account');
    const accountId = uuid(account?.uuid);
    if (!accountId) return failure('chrome_account_unavailable');
    if (accountId !== expectedAccount) return failure('chrome_account_mismatch');
    if (!Array.isArray(account.memberships)) return failure('organization_ambiguous');
    if (unresolved && (account.memberships.length < 1 || account.memberships.length > MAX_MEMBERSHIPS)) {
      return failure('organization_ambiguous');
    }
    const organizations = account.memberships.map(membership => uuid(membership?.organization?.uuid));
    if (unresolved && (!organizations.every(Boolean) || new Set(organizations).size !== organizations.length)) {
      return failure('organization_ambiguous');
    }
    const pinned = target.requiredOrganization || knownOrganization || (organizations.length === 1 ? organizations[0] : '');
    if (pinned) {
      if (organizations.filter(org => org === pinned).length !== 1) return failure('organization_ambiguous');
      return { account_id: expectedAccount, organization_id: pinned };
    }

    const exact = uuid(target.conversation_id);
    if (!exact) return failure('organization_ambiguous');
    let match;
    for (const org of organizations) {
      const path = `/api/organizations/${org}/chat_conversations/${exact}?tree=True&rendering_mode=messages&render_all_tools=true`;
      const probe = await read(path, true).catch(() => null);
      if (probe?.status === 404 || (probe?.status === 403 && probe.permissionDenied === true)) continue;
      if (probe?.status !== 200 || probe.conversation_id !== exact || !creationFits(probe.creation, target, now) || match) {
        return failure('organization_ambiguous');
      }
      match = { account_id: expectedAccount, organization_id: org, creation: probe.creation };
    }
    return match || failure('organization_ambiguous');
  }

  async function matchesBoundDevice(metadata, expectedDigest) {
    const claims = ['session', 'response_shape'].filter(key => Object.hasOwn(metadata, key))
      .map(key => uuid(metadata[key]?.bound_device_uuid));
    if (Object.hasOwn(metadata, 'bound_device_uuid')) claims.push(uuid(metadata.bound_device_uuid));
    const device = claims[0];
    if (!device || claims.some(claim => claim !== device)) return false;
    const bytes = await root.crypto.subtle.digest('SHA-256', new TextEncoder().encode(device));
    const digest = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
    return digest === expectedDigest;
  }

  async function resolveWorker(read, target, signals, now, title) {
    const { conversation_id: conversation, organization_id: organization } = target;
    let worker, conversationCreatedAt;
    const seen = new Set();
    let offset = 0;
    for (let page = 0; page < LIST_PAGES; page++) {
      const listPath = `/api/organizations/${organization}/chat_conversations_v2?limit=${LIST_LIMIT}&offset=${offset}&archived=false&light_settings=true&consistency=eventual`;
      const list = await read(listPath);
      if (!Array.isArray(list?.data) || list.data.length > LIST_LIMIT
        || (Object.hasOwn(list, 'search_incomplete') && list.search_incomplete !== false)
        || (Object.hasOwn(list, 'has_more') && typeof list.has_more !== 'boolean')) return { status: 'source_unavailable' };
      const ids = list.data.map(row => uuid(row?.uuid));
      if (ids.some(id => !id || seen.has(id))) return { status: 'source_unavailable' };
      const matches = list.data.filter(row => uuid(row?.uuid) === conversation);
      if (matches.length > 1) return { status: 'identity_conflict' };
      if (new Set(ids).size !== ids.length) return { status: 'source_unavailable' };
      if (matches.length) {
        const row = matches[0];
        const creation = creationKey(row.created_at);
        if (!creationFits(creation, target, now)) return { status: 'identity_conflict' };
        if (row.workspace_upgraded !== true || typeof row.workspace_session_id !== 'string'
          || !WORKER.test(row.workspace_session_id)) return { status: 'workspace_pending' };
        worker = row.workspace_session_id;
        conversationCreatedAt = row.created_at;
        title.capture(listPath, row);
        break;
      }
      if ((list.has_more ?? list.data.length === LIST_LIMIT) === false) break;
      if (!ids.length) return { status: 'source_unavailable' };
      // Detect overlapping pages within this lookup; no account list leaves the worker.
      for (const id of ids) seen.add(id);
      offset += ids.length;
    }
    if (!worker) return { status: 'workspace_pending' };
    const path = `/v1/code/sessions/${worker}`;
    const metadata = await read(path);
    const observedAt = new Date(now()).toISOString();
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return { status: 'source_unavailable' };
    if (Object.hasOwn(metadata, 'id') && metadata.id !== worker) return { status: 'identity_conflict' };
    const page = CLAUDE + '/chat/' + conversation, url = CLAUDE + path;
    const binding = signals.sessionConversationBinding(page, url, metadata, observedAt);
    if (binding?.binding?.session_id !== worker) return { status: 'identity_conflict' };
    if (target.device_sha256 && !await matchesBoundDevice(metadata, target.device_sha256)) return { status: 'identity_conflict' };
    title.bind(binding.binding);
    const level = !metadata.session || !metadata.response_shape ? signals.sessionLevel(page, url, metadata, binding.binding) : null;
    return { path, worker, conversationCreatedAt, workerLevel: level?.effort ? { ...level, observed_at: observedAt } : null };
  }

  function sequence(value) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
    return typeof value === 'string' && CURSOR.test(value) ? BigInt(value) : null;
  }

  function rootQuery(raw) {
    const payload = raw?.payload;
    return raw?.source === 'client' && payload?.type === 'user'
      && payload.parent_tool_use_id == null && payload.shouldQuery !== false;
  }

  const REMINDER_FRAMES = /^(?:<system-reminder>(?:(?!<\/?system-reminder>)[\s\S])*<\/system-reminder>[ \t\r\n]*)+$/;
  function desktopPrompt(raw) {
    if (!rootQuery(raw)) return null;
    const p = raw.payload, blocks = p.message?.content;
    if (p.client_platform !== 'desktop_app' || !uuid(raw.event_id) || p.uuid !== raw.event_id
      || Object.hasOwn(p, 'session_id') || !Array.isArray(blocks)) return null;
    // Desktop sends one opaque composer text block after complete native reminders.
    const textBlocks = blocks.filter(block => block?.type === 'text' && typeof block.text === 'string');
    const last = textBlocks.at(-1);
    const framed = last?.text.trim() && textBlocks.length === blocks.length && textBlocks.length > 1
      && textBlocks.slice(0, -1).every(block => REMINDER_FRAMES.test(block.text.trim()));
    const full = (framed ? last.text : textBlocks.map(block => block.text).join('\n\n')).trim();
    if (!full) return null;
    const plain = blocks.length === 1 && textBlocks.length === 1;
    return { text: full.slice(0, 200),
      ...((framed || plain) && full.length > 200 && full.length <= 4000 ? { desktop_full_prompt: full } : {}) };
  }

  function desktopAgentResult(raw, signals, contentSignals) {
    const p = raw.payload, native = p.tool_use_result;
    if (raw.source !== 'worker' || p.type !== 'user' || p.parent_tool_use_id !== null
      || !uuid(raw.event_id) || p.uuid !== raw.event_id || !uuid(p.session_id)
      || native?.agentType !== 'general-purpose' || native.status !== 'completed'
      || signals.invalidAttribution(p)) return null;
    const result = contentSignals.projectAgentResult(raw);
    const block = p.message?.content?.find(item => item?.type === 'tool_result');
    if (!result || Object.hasOwn(block, 'is_error') && block.is_error !== false
      || Object.hasOwn(p, 'is_error') && p.is_error !== false
      || ['model', 'resolved_model', 'total_duration_ms', 'agent_id'].some(key => Object.hasOwn(native, key))) return null;
    const model = native.resolvedModel;
    const duration = result.total_duration_ms;
    const query = p.user_message_uuid ?? p.user_message_uuids?.[0] ?? null;
    if (typeof model !== 'string' || !/^claude-[A-Za-z0-9][A-Za-z0-9._-]{0,87}$/.test(model)
      || !Number.isSafeInteger(duration) || duration < 0 || p.user_message_uuids?.some(id => id !== query)
      || !Number.isFinite(Date.parse(raw.created_at))) return null;
    return { desktop_agent_result: { tool_id: result.tool_use_id, task_id: result.native_agent_id,
      sdk_session_id: p.session_id, model, duration_ms: duration, query_id: query,
      sequence: String(raw.sequence_num), stated_at: raw.created_at } };
  }

  function projectDesktopContent(rows, content, signals, contentSignals) {
    let encodedChars = JSON.stringify(content).length;
    for (const raw of rows) {
      const supplement = desktopPrompt(raw) || desktopAgentResult(raw, signals, contentSignals)
        || desktopResultCost(raw, signals);
      if (!supplement) continue;
      const prior = content[raw.event_id];
      const next = { ...prior, ...supplement };
      const delta = JSON.stringify(next).length - (prior ? JSON.stringify(prior).length : -raw.event_id.length - 4);
      if (delta > 0 && encodedChars + delta > 150_000) continue;
      content[raw.event_id] = next;
      encodedChars += delta;
    }
    return content;
  }

  function desktopResultCost(raw, signals) {
    const p = raw.payload;
    if (raw.source !== 'worker' || p.type !== 'result' || p.parent_tool_use_id != null
      || p.uuid !== raw.event_id || !uuid(p.session_id) || !uuid(p.user_message_uuid)
      || p.terminal_origin && p.terminal_origin !== 'human' || p.terminal_reason !== 'completed'
      || p.subtype !== 'success' || p.is_error !== false || !Object.hasOwn(p, 'total_cost_usd')
      || signals.invalidAttribution(p)) return null;
    const projected = signals.projectEvent(raw, { browserRoute: true, resultCost: true });
    const cost = signals.cleanResultCost(projected?.payload.cowork_result_cost);
    return cost ? { desktop_result_cost: cost } : null;
  }

  function desktopRootProjectionInput(raw) {
    const payload = raw.payload;
    const approvals = payload.bard_client_tool_approvals;
    if (payload.client_platform !== 'desktop_app' || Object.hasOwn(payload, 'session_id')
      || payload.uuid !== raw.event_id || !Array.isArray(approvals) || approvals.length > 100
      || approvals.some(approval => !approval || typeof approval !== 'object' || Array.isArray(approval))
      || !approvals.some(approval => approval.host === 'Control Chrome')) return raw;
    // The exact first Desktop root's connector approval uses this display label.
    // Preserve every other field for the shared owner and execution-host checks.
    return { ...raw, payload: { ...payload, bard_client_tool_approvals: approvals.map(approval => {
      if (approval.host !== 'Control Chrome') return approval;
      const { host, ...descriptor } = approval;
      return descriptor;
    }) } };
  }

  function eventPage(body, worker, cursor, signals) {
    if (!Array.isArray(body?.data) || body.data.length > EVENT_LIMIT) return null;
    if (Object.hasOwn(body, 'session_id') && body.session_id !== worker) return null;
    if (Object.hasOwn(body, 'session') && body.session?.id !== worker) return null;
    const rows = body.data.map(raw => ({ raw, n: sequence(raw?.sequence_num) }));
    if (rows.some(row => row.n === null)) return null;
    rows.sort((a, b) => a.n < b.n ? -1 : a.n > b.n ? 1 : 0);
    const first = rows[0]?.n, last = rows.at(-1)?.n;
    if (cursor !== null && (last === undefined || last !== cursor - 1n)) return null;
    if (rows.some(({ n }, i) => i > 0 && n !== rows[i - 1].n + 1n)) return null;
    const next = body.next_cursor;
    const older = next != null && next !== '';
    if (older && (typeof next !== 'string' || sequence(next) !== first)) return null;
    const openingQuery = !older && first != null && first <= 1n ? rows.find(({ raw }) => rootQuery(raw)) : null;
    const records = [];
    for (const row of rows) {
      const { raw, n } = row;
      const input = row === openingQuery ? desktopRootProjectionInput(raw) : raw;
      const projected = signals.projectEvent(input, { browserRoute: true });
      if (!projected) return null;
      const record = signals.withoutResultCost(projected);
      const platform = raw.payload?.client_platform;
      if (rootQuery(raw) && Object.hasOwn(raw.payload, 'client_platform')) {
        record.payload.client_platform = ['desktop_app', 'web_claude_ai'].includes(platform) ? platform : 'other';
      }
      records.push({ n, record });
    }
    return { records, first, last, next: older ? first : null };
  }

  async function lookup(target, read, accountIdentity, signals, now, saveContentRows, title) {
    const unresolved = target.organization_id === null;
    const unverified = identity => {
      if (!unresolved) return { status: 'account_unverified' };
      const reason = ACCOUNT_FAILURES.has(identity?.reason) ? identity.reason
        : uuid(identity?.account_id) ? 'organization_ambiguous' : 'chrome_account_unavailable';
      return { status: 'account_unverified', reason };
    };
    const originalIdentity = await accountIdentity(read, target, now);
    const organization = uuid(originalIdentity?.organization_id);
    const matches = identity => !!organization && uuid(identity?.account_id) === target.account_id
      && uuid(identity?.organization_id) === organization;
    const expectedOrganization = unresolved ? target.requiredOrganization : target.organization_id;
    if (!matches(originalIdentity) || (expectedOrganization && organization !== expectedOrganization)) {
      return unverified(originalIdentity);
    }
    const pinnedTarget = unresolved ? { ...target, requiredOrganization: organization } : target;
    if (originalIdentity.creation) {
      const identity = await accountIdentity(read, pinnedTarget, now);
      if (!matches(identity)) return unverified(identity);
    }
    const mapping = await resolveWorker(read, {
      ...target, organization_id: organization, expectedCreation: originalIdentity.creation || target.expectedCreation,
    }, signals, now, title);
    if (!mapping.worker) return mapping;
    if (unresolved) {
      const identity = await accountIdentity(read, pinnedTarget, now);
      if (!matches(identity)) return unverified(identity);
    }
    let cursor = target.beforeSequence;
    let events = [];
    let historyComplete = false;
    const after = target.afterSequence;
    for (let page = 0; page < EVENT_PAGES; page++) {
      const suffix = cursor === null ? '' : `&cursor=${cursor}`;
      const body = await read(`${mapping.path}/events?limit=${EVENT_LIMIT}${suffix}`);
      const history = eventPage(body, mapping.worker, cursor, signals);
      if (!history) return { status: 'source_unavailable' };
      // A native snapshot behind the verified watermark cannot authorize a transition.
      if (page === 0 && after !== null && (history.last === undefined || history.last < after)) return { status: 'source_unavailable' };
      const joined = after === null ? history.records : history.records.filter(row => row.n >= after);
      // The same page may also carry the current turn's prompt before the
      // structural overlap. The server validates that body against its own
      // admitted event identity under this read's watch consent.
      saveContentRows(body.data);
      events = joined.map(row => row.record).concat(events);
      if (after !== null && history.first <= after && history.last >= after) {
        historyComplete = true;
        break;
      }
      cursor = history.next;
      if (cursor === null) {
        if (after !== null) return { status: 'source_unavailable' };
        historyComplete = true;
        break;
      }
    }
    const identity = await accountIdentity(read, pinnedTarget, now);
    if (!matches(identity)) return unverified(identity);
    if (new Set(events.map(row => row.event_id)).size !== events.length) return { status: 'source_unavailable' };
    return { status: 'ready', worker_id: mapping.worker, history_complete: historyComplete, events,
      ...(historyComplete && target.beforeSequence === null && mapping.workerLevel ? { native_worker_level: mapping.workerLevel } : {}),
      ...(mapping.conversationCreatedAt ? { conversation_created_at: mapping.conversationCreatedAt } : {}),
      ...(unresolved ? { resolved_owner: { account_id: target.account_id, organization_id: organization } } : {}) };
  }

  function create({ connect, providerFetch, accountIdentity, signals, contentSignals, now = Date.now }) {
    let active = false;
    let generation = new AbortController();

    function stop() {
      generation.abort();
      generation = new AbortController();
    }

    async function runTarget(target, server, current) {
      const signal = AbortSignal.any([current, AbortSignal.timeout(TARGET_TIMEOUT_MS)]);
      const scope = { conversation_id: target.conversation_id, lease: target.lease };
      let revoked = false;
      let streamOptin = true;
      const contentRows = [];
      let titleFact = null;
      let nativeTitle = null;
      const title = {
        capture(path, row) {
          if (!streamOptin || signal.aborted || !creationKey(row.updated_at)
            || signals.nativeClockOrder(row.updated_at, row.created_at) === -1) return;
          [titleFact = null] = signals.chatNameFacts(CLAUDE + path, { data: [row] }, new Date(now()).toISOString());
        },
        bind(binding) {
          if (streamOptin && !signal.aborted && titleFact) nativeTitle = signals.chatTitle(titleFact, binding);
          titleFact = null;
        },
      };
      const authorized = async () => {
        if (revoked || signal.aborted) return false;
        const decision = await server(ROUTE + '/authorize', scope, signal);
        revoked = decision?.allowed !== true;
        streamOptin = streamOptin && decision?.stream_optin === true && !revoked && !signal.aborted;
        if (!streamOptin) {
          contentRows.length = 0;
          titleFact = nativeTitle = null;
        }
        return !revoked && !signal.aborted;
      };
      const read = async (path, probeExact = false) => {
        if (!await authorized()) throw new Error('Desktop Cowork authorization ended');
        const fetchSignal = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
        const response = await providerFetch(CLAUDE + path, {
          method: 'GET', credentials: 'include', redirect: 'error', cache: 'no-store',
          headers: { 'anthropic-version': '2023-06-01' }, signal: fetchSignal,
        });
        if (probeExact) {
          const status = response.status;
          if (status === 403) {
            const error = await readJson(response, 4096, 403).catch(() => null);
            return { status, permissionDenied: error?.type === 'error' && error.error?.type === 'permission_error' };
          }
          if (status !== 200) {
            await response.body?.cancel();
            return { status };
          }
          const body = await readJson(response, 1024 * 1024);
          return { status, conversation_id: uuid(body?.uuid), creation: creationKey(body?.created_at) };
        }
        return readJson(response, 4 * 1024 * 1024);
      };
      let result;
      try {
        result = await lookup(target, read, accountIdentity, signals, now, rows => {
          if (streamOptin) contentRows.push(...rows);
        }, title);
      } catch (_) {
        result = { status: 'source_unavailable' };
      }
      if (!await authorized()) return;
      if (result.status === 'ready') {
        result.stream_optin = streamOptin && !!contentSignals;
        if (result.stream_optin) {
          result.content = projectDesktopContent(contentRows, contentSignals.projectContent(contentRows, {
            browserRoute: true, coworkNotificationReport: true,
          }), signals, contentSignals);
          if (nativeTitle) result.native_title = nativeTitle;
        }
      }
      const posted = await server(ROUTE + '/observation', { ...scope, ...result }, signal);
      // A quiet poll can discover a new event after its verified overlap.
      // Resume fast polling without waiting for another alarm in that case.
      return posted?.ok === true && result.status === 'ready'
        && (target.afterSequence === null || result.events.length > 1);
    }

    async function tick() {
      if (active) return false;
      active = true;
      const current = generation.signal;
      try {
        const server = await connect(current);
        if (!server || current.aborted) return false;
        const pending = await server(ROUTE + '/pending', undefined, current);
        if (pending?.enabled !== true || !Array.isArray(pending.targets) || pending.targets.length > MAX_TARGETS) return false;
        const targets = pending.targets.map(targetFrom).filter(Boolean);
        const eligible = targets.filter(target => targets.filter(row => row.conversation_id === target.conversation_id).length === 1);
        const observations = await Promise.allSettled(eligible.map(target => runTarget(target, server, current)));
        return eligible.length > 0 && !current.aborted && (pending.settled_only !== true
          || observations.some(observation => observation.status === 'fulfilled' && observation.value === true));
      } catch (_) {
        return false;
      } finally {
        active = false;
      }
    }
    return { tick, stop };
  }

  const api = { create, readJson, readSignedInAccount, POLL_MS };
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.__orchestraDesktopCoworkBackground = api;
})(globalThis);
