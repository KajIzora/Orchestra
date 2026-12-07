'use strict';

// Kaj, 2026-11-29: "Every request Orchestra makes to a vendor's server is opt-in" (docs/Maintenance/Megalist.md, Decisions
// in force; the third box, 2026-11-30). The requests below implement it, each with a setting of its own, kept per Orchestra
// instance (dev and the installed app each have theirs) in that instance's data.json (`global_settings`), shown as a
// checkbox in the Settings tab and served and written by GET/PUT /api/settings (server.js).
//
//   chatgpt_subagent_status_optin          The ChatGPT box, two requests to chatgpt.com with the Codex/ChatGPT sign-in in
//                                          ~/.codex/auth.json (in memory only), each read-only: the Work-cloud sub-agent
//                                          status fetch (lib/chatgpt_subagent_turns_live.js: while a Work task's sub-agent
//                                          still runs after the main turn ended, one request per ask, naming only the
//                                          conversation and the sub-agent) and, since 2026-11-30, the Chat follow-up read
//                                          (lib/chatgpt_conversation_live.js: when a Chat follow-up ends while the app's saved
//                                          copy of the conversation is still an earlier turn's, one request naming only the
//                                          conversation, and one more at most if that answer fails).
//                                          Forced on by ORCHESTRA_LIVEFEED_CHATGPT_SUBAGENT_END.
//   claude_cowork_background_reads_optin   Claude Desktop Cowork background reads: Orchestra's Chrome extension reads the
//                                          Claude Desktop Cowork sessions from claude.ai with the Chrome sign-in, for the
//                                          Desktop Cowork tracker, whose reader asks claudeCoworkBackgroundReadsOptin()
//                                          below before each such read.
//                                          Forced on by ORCHESTRA_CLAUDE_COWORK_BACKGROUND_READS.
//   claude_account_limits_optin            Orchestra's own reading of the Claude usage limits and prepaid balance
//                                          (lib/claude_account_reading.js): while a Claude task of this Mac is on the board,
//                                          Claude Code's sign-in (the macOS keychain item "Claude Code-credentials" or
//                                          ~/.claude/.credentials.json, whichever expires later) is sent with one GET to
//                                          api.anthropic.com/api/oauth/usage at most once a minute (scripts/claude_usage.js)
//                                          and, for a Claude Code CLI or plug-in task, one GET for the organization's prepaid
//                                          credits (lib/claude_prepaid_balance.js; the organization from ~/.claude.json).
//                                          Forced on by ORCHESTRA_LIVEFEED_CLAUDE_ACCOUNT, whose older meaning stays: set to
//                                          0, false or off it turns every reading of that sign-in for these limits off (the
//                                          maintenance script's and the credential reader the app shares with it,
//                                          lib/claude_account_limits.js sourceEnabled), so the app's box then reads off too.
//
// The Grok billing period and Antigravity quota and credits use the local sign-ins of their respective CLIs. Their
// variables can force the reading on or off (Kaj, 2026-12-02; O43).
//
//   grok_cursor_account_period_optin       Grok 2.0.9's `grok login` signs in with a Cursor account (Megalist O46): it saves
//                                          a `cursor::session` entry in ~/.grok/auth.json and stops renewing the x.ai entry
//                                          the Grok billing box reads. With this box and the Grok box ticked, when that x.ai
//                                          entry is missing or expired, lib/grok_account_period.js sends the Cursor session
//                                          (in memory only) to api2.cursor.sh in two of the read-only requests Grok itself
//                                          makes for its usage (GetCurrentPeriodUsage and GetPlanInfo; Grok also asks
//                                          GetHardLimit, and GetMe when it gets no plan usage), at most once a minute.
//                                          Forced on or off by ORCHESTRA_LIVEFEED_GROK_CURSOR_ACCOUNT.
//
// All are off unless the stored value is exactly `true`. Each variable is for dev boards and tests only: set to 1,
// true, on or yes (any case, nothing else in the value) it forces its setting on whatever is stored, and the Settings tab
// shows the box ticked and greyed out with the reason. The account-reading variables also support forcing the boxes off,
// shown unticked and greyed out. The installed app bakes none of these variables in (lib/runtime_env.js), so
// its user can always untick a box.
//
// No restart: a reader asks its accessor before each request (or each time its own `enabled()` is asked) and never keeps
// the answer, so ticking or unticking a box takes effect at the next read. Answered off, it makes no request and serves
// what it would without that source.
//
// The accessors, for any reader that makes such a request:
//   chatGptSubagentStatusOptin({ settings, env } = {})        -> { enabled, forced } for chatgpt_subagent_status_optin
//   claudeCoworkBackgroundReadsOptin({ settings, env } = {})  -> { enabled, forced } for claude_cowork_background_reads_optin
//   claudeAccountLimitsOptin({ settings, env } = {})          -> { enabled, forced } for claude_account_limits_optin
//   grokCursorAccountPeriodOptin({ settings, env } = {})      -> { enabled, forced } for grok_cursor_account_period_optin
//   vendorRequestOptin(key, { settings, env } = {})           -> the same for any key (a key not listed here throws)
// `enabled`: the request may be made now (not forced off, and forced on or stored exactly `true`). `forced`: the
// environment forces it on, so unticking the box changes nothing. `settings` defaults to this process's stored settings
// (lib/storage.js; none until the store has loaded, so off unless forced) and `env` to process.env; a test passes either.
// The named accessors never throw. vendorRequestOptinsForced(env) and vendorRequestOptinsForcedOff(env) are the `forced`
// and `forced_off` maps GET/PUT /api/settings serve for these keys.

const storage = require('./storage');
const { sourceEnabled: claudeAccountSourceEnabled } = require('./claude_account_limits');

const CHATGPT_SUBAGENT_STATUS_OPTIN = 'chatgpt_subagent_status_optin';
const CLAUDE_COWORK_BACKGROUND_READS_OPTIN = 'claude_cowork_background_reads_optin';
const CLAUDE_ACCOUNT_LIMITS_OPTIN = 'claude_account_limits_optin';
const GROK_ACCOUNT_PERIOD_OPTIN = 'grok_account_period_optin';
const GROK_CURSOR_ACCOUNT_PERIOD_OPTIN = 'grok_cursor_account_period_optin';
const AGY_CLI_ACCOUNT_LIMITS_OPTIN = 'agy_cli_account_limits_optin';
// Each setting and the environment variable that forces it on (dev boards and tests).
const VENDOR_REQUEST_OPTINS = Object.freeze({
  [CHATGPT_SUBAGENT_STATUS_OPTIN]: 'ORCHESTRA_LIVEFEED_CHATGPT_SUBAGENT_END',
  [CLAUDE_COWORK_BACKGROUND_READS_OPTIN]: 'ORCHESTRA_CLAUDE_COWORK_BACKGROUND_READS',
  [CLAUDE_ACCOUNT_LIMITS_OPTIN]: 'ORCHESTRA_LIVEFEED_CLAUDE_ACCOUNT',
  [GROK_ACCOUNT_PERIOD_OPTIN]: 'ORCHESTRA_LIVEFEED_GROK_ACCOUNT',
  [GROK_CURSOR_ACCOUNT_PERIOD_OPTIN]: 'ORCHESTRA_LIVEFEED_GROK_CURSOR_ACCOUNT',
  [AGY_CLI_ACCOUNT_LIMITS_OPTIN]: 'ORCHESTRA_LIVEFEED_AGY_CLI_ACCOUNT',
});
// A variable that keeps an older off meaning beneath the box (header): true when it turns that setting off now.
const OFF = /^(0|false|off|no)$/i;
const FORCED_OFF = Object.freeze({
  [GROK_ACCOUNT_PERIOD_OPTIN]: env => OFF.test(env.ORCHESTRA_LIVEFEED_GROK_ACCOUNT || ''),
  [GROK_CURSOR_ACCOUNT_PERIOD_OPTIN]: env => OFF.test(env.ORCHESTRA_LIVEFEED_GROK_CURSOR_ACCOUNT || ''),
  [AGY_CLI_ACCOUNT_LIMITS_OPTIN]: env => OFF.test(env.ORCHESTRA_LIVEFEED_AGY_CLI_ACCOUNT || ''),
  [CLAUDE_ACCOUNT_LIMITS_OPTIN]: env => !claudeAccountSourceEnabled(env),
});
const ON = /^(1|true|on|yes)$/i;

// This process's stored settings, read now (never kept): {} until the store has loaded or when it holds none.
function storedSettings() {
  try {
    const settings = storage.isLoaded() ? storage.getState().global_settings : null;
    return settings && typeof settings === 'object' ? settings : {};
  } catch { return {}; }
}

function envForcesOff(key, env) {
  return Object.hasOwn(FORCED_OFF, key) && FORCED_OFF[key](env || process.env) === true;
}

function envForces(key, env) {
  return !envForcesOff(key, env) && ON.test(String((env || process.env)[VENDOR_REQUEST_OPTINS[key]] ?? ''));
}

function vendorRequestOptin(key, { settings, env } = {}) {
  if (!Object.hasOwn(VENDOR_REQUEST_OPTINS, key)) throw new TypeError(`not a vendor-request opt-in: ${String(key)}`);
  const forced = envForces(key, env);
  if (envForcesOff(key, env)) return { enabled: false, forced };
  const values = settings === undefined ? storedSettings() : settings;
  return { enabled: forced || (!!values && typeof values === 'object' && values[key] === true), forced };
}

const chatGptSubagentStatusOptin = (opts = {}) => vendorRequestOptin(CHATGPT_SUBAGENT_STATUS_OPTIN, opts || {});
const claudeCoworkBackgroundReadsOptin = (opts = {}) => vendorRequestOptin(CLAUDE_COWORK_BACKGROUND_READS_OPTIN, opts || {});
const claudeAccountLimitsOptin = (opts = {}) => vendorRequestOptin(CLAUDE_ACCOUNT_LIMITS_OPTIN, opts || {});
const grokAccountPeriodOptin = (opts = {}) => vendorRequestOptin(GROK_ACCOUNT_PERIOD_OPTIN, opts || {});
const grokCursorAccountPeriodOptin = (opts = {}) => vendorRequestOptin(GROK_CURSOR_ACCOUNT_PERIOD_OPTIN, opts || {});
const agyCliAccountLimitsOptin = (opts = {}) => vendorRequestOptin(AGY_CLI_ACCOUNT_LIMITS_OPTIN, opts || {});

/** Which of these settings the environment forces on right now: { <key>: boolean } for every key. */
function vendorRequestOptinsForced(env) {
  return Object.fromEntries(Object.keys(VENDOR_REQUEST_OPTINS).map(key => [key, envForces(key, env)]));
}

/** Which of these settings the environment forces off right now (header): { <key>: boolean } for every key. */
function vendorRequestOptinsForcedOff(env) {
  return Object.fromEntries(Object.keys(VENDOR_REQUEST_OPTINS).map(key => [key, envForcesOff(key, env)]));
}

module.exports = { VENDOR_REQUEST_OPTINS, CHATGPT_SUBAGENT_STATUS_OPTIN, CLAUDE_COWORK_BACKGROUND_READS_OPTIN,
  CLAUDE_ACCOUNT_LIMITS_OPTIN, GROK_ACCOUNT_PERIOD_OPTIN, GROK_CURSOR_ACCOUNT_PERIOD_OPTIN, AGY_CLI_ACCOUNT_LIMITS_OPTIN, vendorRequestOptin,
  chatGptSubagentStatusOptin, claudeCoworkBackgroundReadsOptin, claudeAccountLimitsOptin, grokAccountPeriodOptin, grokCursorAccountPeriodOptin,
  agyCliAccountLimitsOptin, vendorRequestOptinsForced, vendorRequestOptinsForcedOff };
