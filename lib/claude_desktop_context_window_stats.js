'use strict';

const { registerStatsReader } = require('./live_feed_stats');

let unregisterCurrent = null;

// Serving reads always revalidate the current source. No retained card snapshot
// or account cache can confer authority on this end-only native context pair.
function installClaudeDesktopContextStatsReader(getIntegration) {
  if (typeof getIntegration !== 'function') throw TypeError('instance Desktop source required');
  unregisterCurrent?.();
  const reader = Object.freeze({ name: 'claude-desktop-native-context',
    forWatch: watch => getIntegration()?.forWatch(watch) || null });
  const unregister = registerStatsReader(['claude-code-desktop'], reader);
  unregisterCurrent = unregister;
  return () => { unregister(); if (unregisterCurrent === unregister) unregisterCurrent = null; };
}

module.exports = { installClaudeDesktopContextStatsReader };
