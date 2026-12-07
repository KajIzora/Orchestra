/* Connect one native Gemini usage document to the exact watched Chat tab. */
(function () {
  'use strict';

  const ORIGIN = 'https://gemini.google.com';
  const USAGE_URL = ORIGIN + '/usage';
  const READ = 'CHAT_WATCH_GEMINI_USAGE_SOURCE';
  const ACCOUNT_ID = /^[a-f0-9]{64}$/;
  const CONVERSATION_ID = /^[a-f0-9]{16}$/;
  const EPOCH = /^[A-Za-z0-9_-]{8,100}:(0|[1-9][0-9]{0,15})$/;
  const CHAT_URL = /^https:\/\/gemini\.google\.com\/app\/[a-f0-9]{16}$/;
  const HEARTBEAT_MS = 30000;
  const SOURCE_READ_TIMEOUT_MS = 750;
  const READ_INTERVAL_MS = 12000;
  const MAX_PACKET_AGE_MS = 15000;
  const MAX_TABS = 100;

  function readDocument({ message, sender, extensionId, document, metadataSource, signals }, reply) {
    if (message?.type !== READ || sender?.id !== extensionId) return false;
    const url = document.location.href;
    const usage = url === USAGE_URL;
    if (message.url !== url || !ACCOUNT_ID.test(message.session_key || '')
      || !usage && !CHAT_URL.test(url)
      || message.windows === true && !usage) return false;
    const before = metadataSource();
    if (before.metadata_consent !== true || !EPOCH.test(before.metadata_source_epoch || '')) return false;

    const project = message.windows === true
      ? () => signals.projectUsageAccount(document, message.session_key)
      : async () => ({ account_id: await signals.projectAccountBinding(document, message.session_key) });
    Promise.resolve().then(project).then(value => {
      const current = metadataSource();
      if (!value || document.location.href !== url || current.metadata_consent !== true
        || current.metadata_source_epoch !== before.metadata_source_epoch) return reply(null);
      reply({
        page_url: url, metadata_source_epoch: before.metadata_source_epoch, observed_at_ms: Date.now(),
        account_id: value.account_id,
        ...(message.windows === true ? { windows: value.windows } : {}),
      });
    }).catch(() => reply(null));
    return true;
  }

  function nativeWindows(raw) {
    if (!Array.isArray(raw) || raw.length !== 2) return null;
    const names = ['Current usage', 'Weekly limit'];
    const resets = [/^Resets at (?:[1-9]|1[0-2]):[0-5][0-9] (?:AM|PM)$/,
      /^Resets (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?:[1-9]|[12][0-9]|3[01]) at (?:[1-9]|1[0-2]):[0-5][0-9] (?:AM|PM)$/];
    if (!raw.every((usage, i) => usage?.name === names[i] && Number.isInteger(usage.percent_used)
      && usage.percent_used >= 0 && usage.percent_used <= 100 && typeof usage.reset_label === 'string'
      && resets[i].test(usage.reset_label))) return null;
    return raw.map(({ name, percent_used, reset_label }) => ({ name, percent_used, reset_label }));
  }

  function createHeartbeat({ currentUrl, metadataEnabled, snapshot, now = Date.now,
    startTimer = setInterval, stopTimer = clearInterval }) {
    let timer = null;
    let dueAt = 0;
    const eligible = () => CHAT_URL.test(currentUrl()) && metadataEnabled() === true;

    function stop() {
      if (timer !== null) stopTimer(timer);
      timer = null;
    }

    function pulse() {
      if (timer === null) return;
      if (!eligible()) return stop();
      if (now() < dueAt) return;
      dueAt = now() + HEARTBEAT_MS;
      snapshot();
    }

    function sync() {
      if (!eligible()) return stop();
      if (timer !== null) return;
      dueAt = now() + HEARTBEAT_MS;
      timer = startTimer(pulse, HEARTBEAT_MS);
    }

    return { sync, pulse, stop };
  }

  function createRelay({ getTab, queryScopeTabs, readSource, onTabChange, consentEnabled, consentGeneration,
    isClosed = () => false, now = Date.now, randomBytes = length => crypto.getRandomValues(new Uint8Array(length)),
    startDeadline = setTimeout, stopDeadline = clearTimeout }) {
    const tickets = new Map();
    let sessionKey = '';
    const fresh = observed => Number.isSafeInteger(observed) && observed > 0
      && observed <= now() && now() - observed <= MAX_PACKET_AGE_MS;
    const valid = ticket => !!ticket && tickets.get(ticket.tabId) === ticket
      && ticket.generation === consentGeneration() && !isClosed(ticket.tabId)
      && !isClosed(ticket.usageId) && fresh(ticket.started);

    onTabChange(tabId => {
      for (const [id, ticket] of tickets)
        if (ticket.tabId === tabId || ticket.usageId === tabId) tickets.delete(id);
    });

    async function tab(tabId, url, windowId) {
      const current = await getTab(tabId);
      return current?.id === tabId && current.url === url && !current.discarded
        && Number.isSafeInteger(current.windowId) && (windowId == null || windowId === current.windowId) ? current : null;
    }

    function soleCompanion(tabs, windowId) {
      const matches = tabs.filter(item => item.url === USAGE_URL && !item.discarded && item.windowId === windowId
        && Number.isSafeInteger(item.id) && !isClosed(item.id));
      return matches.length === 1 ? matches[0] : null;
    }

    async function companion(windowId) {
      return soleCompanion(await queryScopeTabs(windowId), windowId);
    }

    async function documentRead(tabId, url, windows = false) {
      if (!sessionKey) sessionKey = Array.from(randomBytes(32),
        byte => byte.toString(16).padStart(2, '0')).join('');
      let deadline;
      try {
        const result = await Promise.race([
          new Promise(resolve => { deadline = startDeadline(() => resolve(null), SOURCE_READ_TIMEOUT_MS); }),
          Promise.resolve().then(() => readSource(tabId, { type: READ, url, session_key: sessionKey, windows })),
        ]);
        if (result?.page_url !== url || !EPOCH.test(result.metadata_source_epoch || '') || !fresh(result.observed_at_ms)) return null;
        if (result.account_id !== null && (typeof result.account_id !== 'string' || !ACCOUNT_ID.test(result.account_id))) return null;
        return result;
      } finally { stopDeadline(deadline); }
    }

    async function prepare(snapshot) {
      const { provider, tab_id: tabId, conversation_id: cid, url, metadata_source_epoch: epoch } = snapshot;
      if (provider !== 'gemini' || !Number.isSafeInteger(tabId) || tabId <= 0 || isClosed(tabId)
        || !CONVERSATION_ID.test(cid || '') || url !== ORIGIN + '/app/' + cid
        || snapshot.metadata_consent !== true || !EPOCH.test(epoch || '')
        || snapshot.gemini_history_snapshot_receipt_requested === true) return null;
      const generation = consentGeneration();
      const previous = tickets.get(tabId);
      if (previous?.generation === generation && previous.url === url && previous.epoch === epoch
        && now() - previous.started < READ_INTERVAL_MS) return null;
      for (const [id, ticket] of tickets) if (!fresh(ticket.started)) tickets.delete(id);
      if (!tickets.has(tabId) && tickets.size >= MAX_TABS) return null;
      const ticket = { tabId, cid, url, epoch, generation, started: now() };
      tickets.set(tabId, ticket);
      try {
        if (!await consentEnabled() || !valid(ticket)) return null;
        const installed = await tab(tabId, url);
        if (!installed || !valid(ticket)) return null;
        ticket.windowId = installed.windowId;
        // The Chat identity remains current even if the independent usage tab is absent or ambiguous.
        const account = await documentRead(tabId, url);
        if (!account || account.metadata_source_epoch !== epoch || !valid(ticket)) return null;
        // A trustworthy account control that disappeared explicitly clears the prior attestation.
        ticket.account = account;
        return ticket;
      } catch (_) { return null; }
    }

    async function report(ticket) {
      if (!valid(ticket) || !ticket.account?.account_id) return null;
      try {
        if (!await consentEnabled() || !valid(ticket)
          || !await tab(ticket.tabId, ticket.url, ticket.windowId) || !valid(ticket)) return null;
        const usageTab = await companion(ticket.windowId);
        if (!usageTab || !valid(ticket)) return null;
        ticket.usageId = usageTab.id;
        const usage = await documentRead(ticket.usageId, USAGE_URL, true);
        const windows = nativeWindows(usage?.windows);
        if (!windows || !valid(ticket) || usage.account_id !== ticket.account.account_id
          || usage.observed_at_ms < ticket.account.observed_at_ms) return null;
        return { ticket, usage, payload: {
          provider: 'gemini', tab_id: ticket.tabId, conversation_id: ticket.cid, url: ticket.url,
          metadata_source_epoch: ticket.epoch, account_id: usage.account_id,
          observed_at_ms: usage.observed_at_ms, windows,
        } };
      } catch (_) { return null; }
    }

    async function authorize(report, payload) {
      const ticket = report?.ticket;
      if (!valid(ticket) || payload !== report.payload || !fresh(payload.observed_at_ms)) return false;
      try {
        if (!await consentEnabled() || !valid(ticket)
          || !await tab(ticket.tabId, ticket.url, ticket.windowId) || !valid(ticket)
          || !await tab(ticket.usageId, USAGE_URL, ticket.windowId) || !valid(ticket)) return false;
        if ((await companion(ticket.windowId))?.id !== ticket.usageId || !valid(ticket)) return false;
        const usage = await documentRead(ticket.usageId, USAGE_URL);
        if (!valid(ticket) || usage?.account_id !== payload.account_id
          || usage.metadata_source_epoch !== report.usage.metadata_source_epoch) return false;
        const chat = await documentRead(ticket.tabId, ticket.url);
        if (!valid(ticket) || chat?.account_id !== payload.account_id || chat.metadata_source_epoch !== ticket.epoch) return false;
        // One browser tab listing binds both routes to the same original window at delivery.
        const current = await queryScopeTabs(ticket.windowId, ticket.url);
        const chatStillOwned = current.some(item => item.id === ticket.tabId && item.url === ticket.url
          && item.windowId === ticket.windowId && !item.discarded);
        return valid(ticket) && fresh(payload.observed_at_ms) && chatStillOwned
          && soleCompanion(current, ticket.windowId)?.id === ticket.usageId;
      } catch (_) { return false; }
    }

    return { prepare, valid, report, authorize };
  }

  const api = { readDocument, createRelay, createHeartbeat };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.__orchestraGeminiUsageBridge = api;
})();
