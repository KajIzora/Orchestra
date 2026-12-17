'use strict';

/*
 * live_feed_stats/claude_account.js — serves the Claude ACCOUNT limits (lib/claude_account_limits.js,
 * read from scripts/claude_usage.js's shared cache only) to the Claude tasks that run on this Mac:
 * claude-code, claude-code-desktop, claude-code-plugin and claude-cowork. An SSH watch is served nothing.
 * Browser surfaces and cloud Cowork are not registered here (maintainer decision 4).
 *
 * This is the account half only. A Claude task's own context reading (its transcript usage) is the
 * Claude family reader's job (lib/live_feed_stats/claude.js); the service merges both.
 */

const { registerStatsReader, platformIdForWatch, ACCOUNT_LIMITS_OFF_REASON } = require('../live_feed_stats');
const { createClaudeExtraUsageReader } = require('../claude_extra_usage');
const { sourceEnabled, SOURCE } = require('../claude_account_limits');
const { createClaudeUsageMetersReader, withMeterLimits } = require('../claude_usage_meters');

const LOCAL_CLAUDE_PLATFORMS = Object.freeze([
  'claude-code',
  'claude-code-desktop',
  'claude-code-plugin',
  'claude-cowork',
]);

// SWITCHED OFF IN SETTINGS (Kaj, 2026-11-30; lib/claude_account_reading.js installs the switch in the running app). The
// switch is asked at every serve. Off, the module's own reader serves no reading, and none taken before the switch-off is
// served again once it is back on (lib/claude_account_limits.js `revokedAt`); a local Claude task then states the fact
// `account_limits_off` instead, which its card shows as "Claude usage reading is off in Settings". With no switch
// installed (tests and replays that build feeds without the running app) the reader serves as before. An injected reader
// (createClaudeAccountReader(reader), tests and replays) is never switched here.
let accountSwitch = null;
function accountReadingOn() {
  if (!accountSwitch) return true;
  try { return accountSwitch() === true; } catch { return false; }
}
function useAccountLimitsSwitch(fn) { const previous = accountSwitch; accountSwitch = typeof fn === 'function' ? fn : null; return previous; }

const sharedReader = createClaudeExtraUsageReader({ enabled: () => accountReadingOn() && sourceEnabled() });
// Claude Code's status-line meter log (lib/claude_usage_meters.js): a local file, so it serves whether or not Orchestra's
// own reading is switched on; it fills the 5-hour and weekly lines when the cache reading is throttled, expired or off.
const sharedMeters = createClaudeUsageMetersReader();

let defaultPrepaidReader = null; // passive; the existing collector owns refreshes

// A reader over an INJECTED local reader (tests, replays) has no remote reader unless one is passed:
// only the module's own reader (claudeAccountReader) uses the server-wired default.
function createClaudeAccountReader(reader = sharedReader, remoteReader = reader === sharedReader ? undefined : null, prepaidReader = reader === sharedReader ? undefined : null,
  metersReader = reader === sharedReader ? sharedMeters : null) { return Object.freeze({
  name: 'claude-account',
  forWatch(watch, context = {}) {
    if (!watch || typeof watch !== 'object' || watch.kind !== 'ide_agent' || !LOCAL_CLAUDE_PLATFORMS.includes(platformIdForWatch(watch)) || (Object.hasOwn(watch,'source') && watch.source !== 'local') || [watch.host,watch.remote_host].some(v=>v!==undefined&&v!==null&&v!=='') || watch.execution_mode === 'cloud') return null;
    // Switched off in Settings (above): the fact, never a reading, and what the module's readers held is dropped.
    if (reader === sharedReader && !accountReadingOn()) {
      dropHeldAccountReadings(context);
      const meters = withMeterLimits(null, metersReader?.read());
      return { usage: { ...(meters || {}), account_limits_off: { source: SOURCE, reason: ACCOUNT_LIMITS_OFF_REASON } } };
    }
    const limits = withMeterLimits(reader.read(context), metersReader?.read());
    // The native prepaid balance names this Mac's default sign-in. The CLI
    // and plug-in show that scope without asserting the execution account.
    const prepaid = ['claude-code', 'claude-code-plugin'].includes(platformIdForWatch(watch))
      ? (prepaidReader === undefined ? defaultPrepaidReader : prepaidReader)?.read(context) : null;
    return limits || prepaid ? { usage: { ...(limits || {}), ...(prepaid ? { financial:prepaid } : {}) } } : null;
  },
}); }
const claudeAccountReader = createClaudeAccountReader();

registerStatsReader(LOCAL_CLAUDE_PLATFORMS, claudeAccountReader);

function usePrepaidReader(reader) { const previous = defaultPrepaidReader; defaultPrepaidReader = reader || null; return previous; }

// While switched off, the module's own readers drop what they hold: asked while off, the limits reader records the
// switch-off (no reading taken before it is served again) and the prepaid reader drops its balance. Called by the off
// branch of forWatch (a card read) and, every second while off, by the running app's collector tick
// (lib/claude_account_reading.js), so nothing held survives a switch-off that no card read saw. false while on.
function dropHeldAccountReadings(context = {}) {
  if (accountReadingOn()) return false;
  sharedReader.read(context);
  defaultPrepaidReader?.read(context);
  return true;
}

module.exports = {
  usePrepaidReader, useAccountLimitsSwitch, accountReadingOn, dropHeldAccountReadings,
  LOCAL_CLAUDE_PLATFORMS,
  claudeAccountReader,createClaudeAccountReader,
  _sharedReader: sharedReader,
};
