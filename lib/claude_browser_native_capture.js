'use strict';

// Native observations retain each reviewed source contract. They never borrow
// the served web recording/feed contract or generic hook/transcript evidence.
const code = require('./claude_code_browser_native_capture');
const ROUTES = Object.freeze({
  'claude-cowork-browser': Object.freeze({
    'native-workflow-child-background-browser': [
      () => require('./claude_cowork_browser_workflow_history_capture'),
      'replayCoworkBrowserWorkflowHistoryCapture', 'sanitizeCoworkBrowserWorkflowHistoryCapture',
    ],
    'native-background-checkin-browser': [
      () => require('./claude_cowork_browser_background_capture'),
      'replayCoworkBrowserBackgroundCapture', 'sanitizeCoworkBrowserBackgroundCapture',
    ],
    'native-ordered-child-permission-browser': [
      () => require('./claude_cowork_browser_ordered_child_permission_capture'),
      'replayCoworkBrowserOrderedChildPermissionCapture', 'sanitizeCoworkBrowserOrderedChildPermissionCapture',
    ],
    'native-structured-question-parallel-browser': [
      () => require('./claude_cowork_browser_structured_parallel_capture'),
      'replayCoworkBrowserStructuredParallelCapture', 'sanitizeCoworkBrowserStructuredParallelCapture',
    ],
  }),
});
// A Cowork family the app-attached served pipeline also declares (lib/claude_web_surface.js SURFACES.cowork.families: R9's
// native-background-checkin-browser since 2026-11-08) has two capture shapes under one scenario name, as Code's do: the P25 compact
// slot (p25-native-owned) keeps its builder, and a served capture (the claude_web channel, none of the compact capture's own source
// digests) is graded by the served route (lib/claude_web_recording.js), never by the compact validator, which refuses its channel.
function nativeClaudeBrowserRoute(rec) {
  if (!Object.hasOwn(ROUTES, rec?.bank_provider || '')) return null;
  if (rec.bank_provider === 'claude-cowork-browser' && code.servedFamilyCapture(rec, 'cowork')) return null;
  const routes = ROUTES[rec.bank_provider];
  return Object.hasOwn(routes, rec.scenario) ? routes[rec.scenario] : null;
}
// Reserve compact native evidence before generic dispatch. A mutated surface or
// family must fail its closed native validator rather than replay empty channels.
function isNativeClaudeBrowserCaptureCandidate(rec) {
  if (!rec || typeof rec !== 'object') return false;
  const owns = key => Object.hasOwn(rec, key);
  return !!nativeClaudeBrowserRoute(rec)
    || rec.capture_family === 'native-structured-question'
    || rec.capture_family === 'native-browser-parallel-roots'
    || rec.source === 'local-browser'
      && ['privacy', 'raw_source_sha256', 'source_pins', 'raw_trace_sha256'].some(owns)
    || ['consumed_source_sha256', 'source_pins', 'source_pin_set_sha256', 'source_digest_kind'].some(owns);
}

function replayNativeClaudeBrowserCapture(rec) {
  const route = nativeClaudeBrowserRoute(rec);
  if (!route) return { pass: false, failures: ['unsupported native Claude browser capture'] };
  const foreignChannels = ['hook_events', 'extra_signals', 'live_feed_rows', 'claude_web_events',
    'browser_chat_events', 'browser_code_events', 'browser_cowork_events', 'browser_cic_events'];
  if (foreignChannels.some(key => Object.hasOwn(rec, key)))
    return { pass: false, failures: ['unexpected native Claude browser evidence channels'] };
  const { dir, transcripts, main_logs, ...capture } = rec;
  const emptyLoader = value => value === undefined || value && typeof value === 'object'
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    && Object.keys(value).length === 0;
  if ((dir !== undefined && typeof dir !== 'string') || !emptyLoader(transcripts) || !emptyLoader(main_logs))
    return { pass: false, failures: ['unexpected native Claude browser loader fields'] };
  return route[0]()[route[1]](capture);
}
function sanitizeNativeClaudeBrowserCapture(rec) {
  const route = nativeClaudeBrowserRoute(rec);
  if (!route) throw new Error('unsupported native Claude browser capture');
  return route[0]()[route[2]](rec);
}
module.exports = { isNativeClaudeBrowserCaptureCandidate, nativeClaudeBrowserRoute, replayNativeClaudeBrowserCapture, sanitizeNativeClaudeBrowserCapture };
