'use strict';

// Orchestra's own background reading of the Claude account limits, switched by the Settings box
// `claude_account_limits_optin` (Kaj, 2026-11-30: the third vendor-request box; lib/vendor_request_optins.js). Off unless
// ticked. ORCHESTRA_LIVEFEED_CLAUDE_ACCOUNT set to 1, true, on or yes forces it on for dev boards and tests; set to 0, false
// or off it keeps its older meaning and turns every reading of Claude Code's sign-in for these limits off.
//
// What the switch gates, asked at every use, so ticking or unticking the box needs no restart (server.js main() builds this
// once; buildApp() and test servers never do):
//  - the collector (lib/claude_usage_collector.js, every second): switched off it sees no Claude task on the board, so it
//    starts no scripts/claude_usage.js run (GET api.anthropic.com/api/oauth/usage with Claude Code's sign-in), stops a run
//    in flight and asks for no prepaid refresh;
//  - the prepaid balance source (lib/claude_prepaid_balance.js: GET .../api/oauth/organizations/<org>/prepaid/credits):
//    no request; its held balance, like the limits reader's held reading, is dropped at the next collector tick while
//    off (every second) or card read, whichever comes first (lib/live_feed_stats/claude_account.js
//    dropHeldAccountReadings), so ticking the box again shows nothing old until a new read;
//  - what the board serves (lib/live_feed_stats/claude_account.js): switched off, a local Claude task states
//    `account_limits_off` ("Claude usage reading is off in Settings") instead of a reading, and no reading taken before the
//    switch-off is served again.
// The maintenance use of the same script (`node scripts/claude_usage.js --check ...`, run by lanes) reads no setting and is
// not gated here.
//
// createClaudeAccountReading({ getState, isOn?, collector?, prepaid? }) -> { collector, prepaid, on, close }
//   getState   the board's state, as the collector reads it (server.js: storage.getState)
//   isOn       the switch (default: claudeAccountLimitsOptin().enabled, the stored box and its variable); a switch that
//              throws reads as off
//   collector  options for createClaudeUsageCollector (tests: spawn, env, cachePath, setInterval, now); getState and
//              refreshPrepaid are this module's
//   prepaid    options for createSource (tests: readCredentials, readAccount, fetchNative, now, env); `enabled` is this
//              module's
//   close()    stops the collector and the prepaid source and puts back the serving switch and prepaid reader it replaced.

const claudeAccount = require('./live_feed_stats/claude_account');
const { createClaudeUsageCollector } = require('./claude_usage_collector');
const { createSource } = require('./claude_prepaid_balance');
const { claudeAccountLimitsOptin } = require('./vendor_request_optins');

function createClaudeAccountReading(options = {}) {
  const isOn = typeof options.isOn === 'function' ? options.isOn : () => claudeAccountLimitsOptin().enabled;
  const on = () => { try { return isOn() === true; } catch { return false; } };
  const getState = typeof options.getState === 'function' ? options.getState : () => null;
  const prepaid = createSource({ ...(options.prepaid || {}), enabled: on });
  const previousPrepaid = claudeAccount.usePrepaidReader(prepaid);
  const previousSwitch = claudeAccount.useAccountLimitsSwitch(on);
  const collector = createClaudeUsageCollector({ ...(options.collector || {}),
    // Switched off, the collector sees no Claude task on the board (header), and each of its ticks drops what the board's
    // readers hold, whether or not a card is read meanwhile.
    getState: () => {
      if (on()) return getState();
      claudeAccount.dropHeldAccountReadings();
      return null;
    },
    refreshPrepaid: () => prepaid.refresh() });
  let closed = false;
  return Object.freeze({ collector, prepaid, on,
    close() {
      if (closed) return;
      closed = true;
      collector.stop();
      prepaid.close();
      claudeAccount.usePrepaidReader(previousPrepaid);
      claudeAccount.useAccountLimitsSwitch(previousSwitch);
    } });
}

module.exports = { createClaudeAccountReading };
