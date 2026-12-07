'use strict';

// The served hold policy versions a capture is stamped with (recording field `served_hold_policy`), one name per policy,
// shared by every surface that serves it (Kaj's naming, 2026-11-08):
//   hold-v2  Kaj's 2026-11-07 decision: sub-agents hold Working until every sub-agent is done, with no timer or cap;
//            background work (shells, monitors, servers) holds 15 s after the turn settles while it still runs (work that
//            ends inside the 15 s releases it at its end), then Done with the running indicator; a self-scheduled wake-up
//            whose next fire the row serves is Done 15 s after the settle with a "wakes at" indicator, then Working when it
//            fires, and one whose next fire the row does not serve keeps its route's earlier wake behaviour (owner-deferred,
//            2026-11-08). Where a mechanism cannot be tracked, nothing is invented: Unknown for what is seen but unreadable.
//            Served first by claude-code-browser (lib/browser_code_hold_policy.js).
//   legacy   what a capture made before its surface served hold-v2 replays under: the surface's previous hold, exactly as
//            it was graded (an unstamped recording).
const HOLD_V2 = 'hold-v2';
const LEGACY_HOLD_POLICY = 'legacy';
const HOLD_POLICIES = Object.freeze([LEGACY_HOLD_POLICY, HOLD_V2]);
// The policy the live server's own stores serve. The browser Code and Cowork stores take their policy as a required argument
// (lib/browser_code.js createBrowserCodeStore, lib/browser_cowork.js createBrowserCoworkStore { browserCowork: true }); the one
// place it is taken by default is the browser chat store the server builds (lib/browser_chat.js createBrowserChatStore: server.js
// names none). Every replay, grade and validator names the policy its recording was banked under (recordingHoldPolicy).
const LIVE_HOLD_POLICY = HOLD_V2;
const RECORDING_FIELD = 'served_hold_policy';

/** The policy a recording replays by: its stamp, legacy when it states none (absent or null); an unknown stamp is refused. */
function recordingHoldPolicy(rec) {
  const value = rec?.[RECORDING_FIELD];
  if (value === undefined || value === null) return LEGACY_HOLD_POLICY;
  if (!HOLD_POLICIES.includes(value)) throw new TypeError(`unknown served hold policy ${JSON.stringify(value)}`);
  return value;
}

module.exports = { HOLD_V2, LEGACY_HOLD_POLICY, HOLD_POLICIES, LIVE_HOLD_POLICY, RECORDING_FIELD, recordingHoldPolicy };
