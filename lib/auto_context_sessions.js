'use strict';

// In-memory identities cover running summaries. The first prompt line is the
// fallback when a provider persists a session and Orchestra later restarts.
const MARKER = '[orchestra-auto-context]';
const MAX_SESSIONS = 2048;
const sessions = new Map();
const PROVIDERS = new Set(['claude', 'codex', 'cursor', 'gemini', 'grok']);

function providerKey(provider) {
  const key = provider === 'agy' ? 'gemini' : provider;
  return PROVIDERS.has(key) ? key : null;
}

function registerSummarizerSession(provider, id) {
  const key = providerKey(provider);
  if (!key || typeof id !== 'string' || !id) return false;
  const identity = JSON.stringify([key, id]);
  sessions.delete(identity);
  sessions.set(identity, true);
  if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
  return true;
}

function isSummarizerSession(provider, id) {
  const key = providerKey(provider);
  return !!(key && typeof id === 'string' && id && sessions.has(JSON.stringify([key, id])));
}

function isSummarizerPrompt(text) {
  return typeof text === 'string'
    && (text === MARKER || text.startsWith(`${MARKER}\n`) || text.startsWith(`${MARKER}\r\n`));
}

function resetSummarizerSessionsForTest() {
  sessions.clear();
}

module.exports = {
  registerSummarizerSession,
  isSummarizerSession,
  isSummarizerPrompt,
  resetSummarizerSessionsForTest,
};
