'use strict';

// Record checks for the claude.ai worker's own statements on the two browser routes (claude-cowork-browser,
// claude-code-browser). Owner decision 2026-11-06, "a version is a review hint, never a gate": a reader decides what to
// accept from the record itself (its fields, types, value ranges and units where the record states them), never from a
// list of builds. A build Orchestra has not reviewed is read and served when its records match what the reader handles;
// the build seen is recorded (the init's claude_code_version, a plain payload fact from Chat Watch 0.9.35); a record the
// reader does not recognize is left unset with a stated reason.
//
// Until Chat Watch 0.9.35 this module was lib/cowork_browser_sdk_qualification.js: a table of five qualified worker builds
// (2.1.284 and 2.1.285 from retained originals, 2.1.316-2.1.318 from each build's shipped unifiedWindows schema digest) for
// the worker quota, and the 2.1.284 child sources. Those digests stay in the Cowork runbook as review history
// (docs/SignalSessionRunbook/claude-cowork-browser.md, "SDK qualification"); they gate nothing.
//
// The worker quota (account_limits): one rate_limit_event's rate_limit_info.unifiedWindows, read by the server projector
// (lib/browser_cowork_native_query_limits.js), the recording contract (lib/browser_cowork_quota_capture_contract.js), the
// assembler's worker-report fact (lib/claude_browser_run_facts.js) and the checkpoint plan; the board
// (public/live_feed_ui.js) keeps its own copy of the checks, pinned equal by tests/claude_browser_record_checks.test.js.
// The schema the worker ships with each build (2.1.316-2.1.318 read 2026-11-03) states the units: utilization is "the
// fraction of the window used (usually 0-1 ...; values above 1 occur when usage legitimately runs past a window's cap)"
// and resetsAt is "unix epoch seconds". The checks, per window the reader reads (five_hour and seven_day; another window
// is not a native limit and is not read):
//   - fields and types: an object with a finite number utilization and an integer resetsAt;
//   - utilization: a fraction, at least 0 and below UTILIZATION_BOUND (10, ten times a window's cap). Legitimate overruns
//     past a cap stay far below it, while a percent-scale reading of 10 % or more (claude.ai's own usage reply states
//     percent: 43, 20) is refused instead of served as thousands of percent. A percent reading below 10 % cannot be told
//     from a fraction by range alone;
//   - resetsAt: Unix epoch seconds after the record's own timestamp (its created_at) and no further ahead than the
//     window is long (a five-hour window resets within five hours, a seven-day window within seven days), each within
//     RESET_SKEW_MS, the one native-clock tolerance (lib/claude_web_recording.js NATIVE_CLOCK_TOLERANCE_MS). A value in
//     milliseconds lands about 1000 times too far ahead; a relative or minute count lands before the record.
//
// The worker quota's root query and its owner are one rule too, Chat Watch's own (cowork-watch-signals.js queryLimitRoot,
// queryLimitRootOwnerProblem; the page's quota witness applies it), which these readers take from here: a root query is the
// session's own when it names that session (a /cowork page's own send), or, read from the session's own events through a /chat
// page's binding (merged transport: cleanChatBinding), when it names no session and states no other owner (a /chat page's
// PerformAction send; first retained 2026-11-04T16:59:49Z). Until 2026-11-16 the readers required session_id on every query,
// so a bound /chat page's worker quota was never served or planned.
const crypto = require('node:crypto');
const { COWORK_WORKER_BUILD, coworkWorkerBuild } = require('../extensions/chat-watch/code-watch-signals');
const { queryLimitRoot, queryLimitRootOwnerProblem, cleanChatBinding } = require('../extensions/chat-watch/cowork-watch-signals');

const QUOTA_WINDOWS = Object.freeze({ five_hour: 300, seven_day: 10080 });
const UTILIZATION_BOUND = 10;
const RESET_SKEW_MS = 10000;
// The record check's own identity, carried by every served report and recording witness in the field that held the
// build's schema digest (schema_qualification_sha256): the SHA-256 of the canonical statement of the checks above, the
// same for every build. A reviewer reads which rule accepted a report from it; it changes only when the rule does.
const QUOTA_RECORD_CHECK = Object.freeze({ rule: 'cowork-worker-unified-window-record-check', version: 1,
  windows_minutes: QUOTA_WINDOWS, utilization: { unit: 'fraction', at_least: 0, below: UTILIZATION_BOUND },
  resets_at: { unit: 'unix-epoch-seconds', after: 'record-created-at', within: 'window-length', skew_ms: RESET_SKEW_MS } });
const QUOTA_RECORD_CHECK_SHA256 = crypto.createHash('sha256').update(JSON.stringify(QUOTA_RECORD_CHECK)).digest('hex');

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Why a stated worker build is not one this reader records (null when it is): the build's form, never a list. */
function workerBuildProblem(version) {
  if (typeof version !== 'string') return 'the SDK init states no build';
  return coworkWorkerBuild(version) ? null : `the SDK init states the build ${JSON.stringify(version.slice(0, 80))}, which is not of the worker-build grammar`;
}

/**
 * Why one unifiedWindows entry `kind` stated at `statedAtMs` (the rate event's own created_at, epoch ms) is not read, or
 * null when the reader reads it: its fields and types, its utilization range and its resetsAt unit and window.
 */
function quotaWindowProblem(kind, value, statedAtMs) {
  const minutes = QUOTA_WINDOWS[kind];
  if (!Object.hasOwn(QUOTA_WINDOWS, kind)) return `${kind} is not a window this reader reads`;
  if (!object(value)) return `the ${kind} window is not an object`;
  const { utilization: u, resetsAt: reset } = value;
  if (typeof u !== 'number' || !Number.isFinite(u)) return `the ${kind} utilization is not a finite number`;
  if (u < 0 || u >= UTILIZATION_BOUND)
    return `the ${kind} utilization ${u} is not a fraction from 0 to below ${UTILIZATION_BOUND} (the window's cap is 1; a percent value reads as 100 times too large)`;
  if (!Number.isSafeInteger(reset)) return `the ${kind} resetsAt is not an integer count of Unix seconds`;
  if (!Number.isFinite(statedAtMs)) return 'the rate event states no clock to bound its resetsAt';
  const resetMs = reset * 1000, windowMs = minutes * 60000;
  if (!Number.isFinite(new Date(resetMs).getTime()) || resetMs <= statedAtMs - RESET_SKEW_MS)
    return `the ${kind} resetsAt ${reset} is not Unix seconds after the rate event at ${new Date(statedAtMs).toISOString()}`;
  if (resetMs > statedAtMs + windowMs + RESET_SKEW_MS)
    return `the ${kind} resetsAt ${reset} is more than the window's ${minutes} minutes after the rate event at ${new Date(statedAtMs).toISOString()} (milliseconds instead of seconds?)`;
  return null;
}

module.exports = { COWORK_WORKER_BUILD, coworkWorkerBuild, workerBuildProblem, QUOTA_WINDOWS, UTILIZATION_BOUND, RESET_SKEW_MS,
  QUOTA_RECORD_CHECK, QUOTA_RECORD_CHECK_SHA256, quotaWindowProblem, queryLimitRoot, queryLimitRootOwnerProblem, cleanChatBinding };
