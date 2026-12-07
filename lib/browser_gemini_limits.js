'use strict';

const SOURCE = 'gemini-browser-usage-dom';
const STALE_MS = 75000;
const MAX_TABS = 100;
const CHAT_ORIGIN = 'https://gemini.google.com';
const ACCOUNT_ID = /^[a-f0-9]{64}$/;
const CONVERSATION_ID = /^[a-f0-9]{16}$/;
const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;
const TIME = '(?:[1-9]|1[0-2]):[0-5][0-9] (?:AM|PM)';
const CURRENT_RESET = new RegExp('^Resets at ' + TIME + '$');
const WEEKLY_RESET = new RegExp('^Resets (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([1-9]|[12][0-9]|3[01]) at ' + TIME + '$');
const shortMonths = new Set(['Apr', 'Jun', 'Sep', 'Nov']);

function exactGeminiChatUrl(cid, url) {
  return typeof cid === 'string' && CONVERSATION_ID.test(cid) && url === CHAT_ORIGIN + '/app/' + cid;
}

function geminiExtensionOrigin(value) {
  return typeof value === 'string' && EXTENSION_ORIGIN.test(value) ? value : '';
}

function hasExactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function normalizeWindows(raw) {
  if (!Array.isArray(raw) || raw.length !== 2) return null;
  const names = ['Current usage', 'Weekly limit'];
  return names.every((name, index) => {
    const window = raw[index];
    if (!hasExactKeys(window, ['name', 'percent_used', 'reset_label']) || window.name !== name
        || !Number.isInteger(window.percent_used) || window.percent_used < 0 || window.percent_used > 100
        || typeof window.reset_label !== 'string') return false;
    if (index === 0) return CURRENT_RESET.test(window.reset_label);
    const reset = WEEKLY_RESET.exec(window.reset_label);
    return !!reset && Number(reset[2]) <= (reset[1] === 'Feb' ? 29 : shortMonths.has(reset[1]) ? 30 : 31);
  }) ? raw.map(({ name, percent_used, reset_label }) => ({ name, percent_used, reset_label })) : null;
}

function createBrowserGeminiLimitsStore({ now = Date.now, getAuthority } = {}) {
  const tabs = new Map();
  const fresh = (value, clock) => Number.isSafeInteger(value) && value > 0 && value <= clock && clock - value <= STALE_MS;

  function save(tabId, entry) {
    if (!tabs.has(tabId) && tabs.size >= MAX_TABS) {
      const clock = now();
      for (const [id, prior] of tabs) if (!fresh(prior.accountAt, clock)) tabs.delete(id);
      // Do not evict a live account or a replay fence to make room for another tab.
      if (tabs.size >= MAX_TABS) return false;
    }
    tabs.set(tabId, entry);
    return true;
  }

  function acceptsOrigin(tabId, origin) {
    if (!geminiExtensionOrigin(origin)) return false;
    const prior = tabs.get(tabId);
    return !prior || prior.origin === origin || !fresh(prior.accountAt, now());
  }

  function clear(tabId) {
    const prior = tabs.get(tabId);
    if (!prior) return;
    save(tabId, { ...prior, accountId: null, accountAt: Math.max(prior.accountAt, now()), value: null });
  }

  function observeChat(body, origin, permission) {
    const tabId = body.tab_id;
    if (!Number.isSafeInteger(tabId) || tabId <= 0 || !acceptsOrigin(tabId, origin)
        || !exactGeminiChatUrl(body.conversation_id, body.url) || permission?.allowed !== true
        || permission.epoch !== body.metadata_source_epoch || !permission.source_key) return;
    const old = tabs.get(tabId);
    const sameAuthority = old && old.cid === body.conversation_id && old.url === body.url && old.origin === origin
      && old.epoch === permission.epoch && old.sourceKey === permission.source_key;
    if (!Object.hasOwn(body, 'gemini_account_id')) {
      if (old && !sameAuthority) clear(tabId);
      return;
    }
    const accountId = body.gemini_account_id;
    const accountAt = body.gemini_account_observed_at_ms;
    if (!fresh(accountAt, now()) || old && accountAt < old.accountAt
        || !(accountId === null || typeof accountId === 'string' && ACCOUNT_ID.test(accountId))) return;
    if (old && accountAt === old.accountAt) {
      if (!sameAuthority || accountId !== old.accountId) save(tabId, { ...old, accountId: null, value: null });
      return;
    }
    const sameAccount = sameAuthority && accountId === old.accountId && fresh(old.accountAt, now());
    return save(tabId, {
      cid: body.conversation_id, url: body.url, origin, epoch: permission.epoch, sourceKey: permission.source_key,
      accountId, accountAt, beganAt: sameAccount ? old.beganAt : accountAt,
      reportAt: sameAccount ? old.reportAt : 0, value: sameAccount ? old.value : null,
    });
  }

  function current(entry, tabId, clock) {
    if (!entry?.accountId || !fresh(entry.accountAt, clock)) return false;
    const authority = getAuthority?.(entry.cid, tabId);
    return authority?.allowed === true && authority.epoch === entry.epoch && authority.source_key === entry.sourceKey;
  }

  function ingest(raw, origin) {
    const keys = ['provider', 'tab_id', 'conversation_id', 'url', 'metadata_source_epoch', 'account_id', 'observed_at_ms', 'windows'];
    if (!hasExactKeys(raw, keys) || raw.provider !== 'gemini' || !Number.isSafeInteger(raw.tab_id) || raw.tab_id <= 0
        || !exactGeminiChatUrl(raw.conversation_id, raw.url) || !geminiExtensionOrigin(origin)
        || typeof raw.account_id !== 'string' || !ACCOUNT_ID.test(raw.account_id)) {
      return { ok: false, error: 'Exact local Gemini usage metadata required' };
    }
    const tabId = raw.tab_id;
    const own = tabs.get(tabId);
    const clock = now();
    if (!current(own, tabId, clock) || own.cid !== raw.conversation_id || own.url !== raw.url
        || own.origin !== origin || own.epoch !== raw.metadata_source_epoch || own.accountId !== raw.account_id) {
      return { ok: false, error: 'Current exact Gemini account and metadata source required' };
    }
    const observedAt = raw.observed_at_ms;
    if (!fresh(observedAt, clock) || observedAt < own.beganAt || observedAt < own.reportAt) {
      return { ok: false, error: 'Older or stale Gemini usage metadata' };
    }
    const windows = normalizeWindows(raw.windows);
    if (!windows) return { ok: false, error: 'Exact native Gemini usage windows required' };
    if (observedAt === own.reportAt) {
      if (own.value && JSON.stringify(own.value.windows) === JSON.stringify(windows)) return { ok: true, duplicate: true };
      save(tabId, { ...own, value: null });
      return { ok: false, error: 'Conflicting Gemini usage metadata' };
    }
    save(tabId, {
      ...own, reportAt: observedAt,
      value: { source: SOURCE, account_id: own.accountId, observed_at_ms: observedAt, windows },
    });
    return { ok: true };
  }

  function read(watch) {
    if (watch?.kind !== 'browser_chat' || watch.provider !== 'gemini' || watch.surface && watch.surface !== 'chat'
        || watch.source && watch.source !== 'local' || watch.host || watch.remote_host
        || !Number.isSafeInteger(watch.tab_id) || !exactGeminiChatUrl(watch.conversation_id, watch.url)) return null;
    const own = tabs.get(watch.tab_id);
    const clock = now();
    const linkedAt = Date.parse(watch.linked_at);
    if (!current(own, watch.tab_id, clock) || own.cid !== watch.conversation_id || !own.value
        || !fresh(own.reportAt, clock) || !Number.isFinite(linkedAt) || own.reportAt < linkedAt) return null;
    return structuredClone(own.value);
  }

  return { acceptsOrigin, observeChat, clear, ingest, read, removeTab: tabId => tabs.delete(tabId) };
}

module.exports = { createBrowserGeminiLimitsStore, exactGeminiChatUrl, geminiExtensionOrigin, SOURCE, STALE_MS };
