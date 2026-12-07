/* Gemini account limits from the visible local usage and account controls. */
(function () {
  'use strict';

  const ORIGIN = 'https://gemini.google.com';
  const CHAT_PATH = /^\/app\/[0-9a-f]{16}$/;
  const ACCOUNT_LABEL = /^Google Account:\s+([^@]+?)\s*\(([^\s@()]+@[^\s@()]+)\)$/u;
  const LOCAL_PART = /^[A-Za-z\d!#$%&'*+\-/=?^_`{|}~]+(?:\.[A-Za-z\d!#$%&'*+\-/=?^_`{|}~]+)*$/;
  const DOMAIN = /^(?:[A-Za-z\d](?:[A-Za-z\d-]{0,61}[A-Za-z\d])?\.)+[A-Za-z]{2,63}$/;
  const DAYS_IN_MONTH = { Jan: 31, Feb: 29, Mar: 31, Apr: 30, May: 31, Jun: 30,
    Jul: 31, Aug: 31, Sep: 30, Oct: 31, Nov: 30, Dec: 31 };
  const CLOCK_LABEL = '(?:[1-9]|1[0-2]):[0-5][0-9] (?:AM|PM)';
  const CURRENT_RESET = new RegExp(`^Resets at ${CLOCK_LABEL}$`);
  const WEEKLY_RESET = new RegExp(`^Resets (${Object.keys(DAYS_IN_MONTH).join('|')}) ([1-9]|[12][0-9]|3[01]) at ${CLOCK_LABEL}$`);
  const PERCENT = /^(0|[1-9][0-9]?|100)% used$/;
  const SESSION_KEY = /^[a-f0-9]{64}$/;

  function documentRoute(document) {
    const address = new URL(document.location.href);
    return address.origin === ORIGIN && address.href === ORIGIN + address.pathname
      && (address.pathname === '/usage' || CHAT_PATH.test(address.pathname)) ? address.pathname : null;
  }

  function visible(element) {
    return element.getClientRects().length > 0 && !element.closest('[hidden], [aria-hidden="true"]')
      && (typeof element.checkVisibility !== 'function' || element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
  }

  function visibleOne(document, selector) {
    const matches = Array.from(document.querySelectorAll(selector)).filter(visible);
    return matches.length === 1 ? matches[0] : null;
  }

  function accountPrincipal(document) {
    const control = visibleOne(document, 'a[aria-label^="Google Account:"]');
    const label = control?.getAttribute('aria-label');
    if (!label || label.length > 320) return null;
    const match = ACCOUNT_LABEL.exec(label.trim());
    if (!match?.[1].trim() || match[2].length > 254) return null;
    const [local, domain] = match[2].split('@');
    return local.length <= 64 && LOCAL_PART.test(local) && DOMAIN.test(domain) ? match[2] : null;
  }

  function renderedLines(row) {
    const text = row.innerText;
    return typeof text === 'string' && text.length <= 160 ? text.split('\n').map(line => line.trim()).filter(Boolean) : [];
  }

  function projectUsage(document) {
    try {
      if (documentRoute(document) !== '/usage') return null;
      const list = visibleOne(document, '[aria-label="Usage windows"]');
      if (list?.children.length !== 2) return null;
      const [current, weekly] = list.children;
      if (current.localName !== 'li' || weekly.localName !== 'li' || !visible(current) || !visible(weekly)) return null;
      const currentLines = renderedLines(current), weeklyLines = renderedLines(weekly);
      if (currentLines.length !== 4 || weeklyLines.length !== 3) return null;
      const [currentName, info, currentPercent, currentReset] = currentLines;
      const [weeklyName, weeklyReset, weeklyPercent] = weeklyLines;
      if (currentName !== 'Current usage' || info !== 'info' || weeklyName !== 'Weekly limit') return null;
      const currentValue = PERCENT.exec(currentPercent), weeklyValue = PERCENT.exec(weeklyPercent);
      const resetDate = WEEKLY_RESET.exec(weeklyReset);
      if (!currentValue || !weeklyValue || !CURRENT_RESET.test(currentReset)
        || !resetDate || Number(resetDate[2]) > DAYS_IN_MONTH[resetDate[1]]) return null;
      return [
        { name: currentName, percent_used: Number(currentValue[1]), reset_label: currentReset },
        { name: weeklyName, percent_used: Number(weeklyValue[1]), reset_label: weeklyReset },
      ];
    } catch (_) { return null; }
  }

  // Call only inside the extension's isolated document context. The caller supplies a
  // fresh, extension-session key. Neither the label nor its principal leaves this read.
  async function projectAccountBinding(document, sessionKey) {
    try {
      if (typeof sessionKey !== 'string' || !SESSION_KEY.test(sessionKey)) return null;
      const route = documentRoute(document), principal = route && accountPrincipal(document);
      if (!principal) return null;
      const bytes = Uint8Array.from(sessionKey.match(/../g), hex => Number.parseInt(hex, 16));
      const key = await globalThis.crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const message = new TextEncoder().encode('orchestra:gemini:account:v1\0' + principal);
      const signature = await globalThis.crypto.subtle.sign('HMAC', key, message);
      if (documentRoute(document) !== route || accountPrincipal(document) !== principal) return null;
      return Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, '0')).join('');
    } catch (_) { return null; }
  }

  async function projectUsageAccount(document, sessionKey) {
    const windows = projectUsage(document);
    if (!windows) return null;
    const accountId = await projectAccountBinding(document, sessionKey);
    const current = projectUsage(document);
    if (!accountId || !current || current.some((entry, i) => entry.percent_used !== windows[i].percent_used
      || entry.reset_label !== windows[i].reset_label)) return null;
    return { account_id: accountId, windows: current };
  }

  const api = { projectUsage, projectAccountBinding, projectUsageAccount };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.__orchestraGeminiUsageSignals = api;
})();
