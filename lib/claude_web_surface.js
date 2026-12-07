'use strict';

// The one canonical page-URL reduction (origin + pathname, no query or hash), imported rather than
// re-implemented. The recording builder and the capture log's bound-URL drift check already judge
// by it; the live checks below judged raw strings until 2026-09-22 and disagreed with both.
const { canonicalPageUrl } = require('./claude_web_capture_log');

// `signalBoundMs` is the PER-SURFACE done bound a NEW recording is built with: it is stamped into
// `expected.max_signal_latency_ms` / `expected.signal_fail_ms` by buildClaudeWebRecording
// (lib/claude_web_recording.js), which reads it from here and hardcodes nothing.
//
// Code is 15 000 ms by Kaj's ruling of 2026-09-23 (chat, 04:48 UTC: "change the bar to 15
// seconds"). Evidence: across five completing browser-Code turns on 2026-09-23 Orchestra's graded
// `done` is the envelope clock (the durable native `result` plus a 0.7-4.8 s observer reconcile)
// while the page commits the reply row a further 9.7-13.7 s later on most turns, so the signed
// deltas measured against the independent UI marker were -8836 / -7595 / -10 118 / +595 / -7465 ms
// -- one miss of a 10 000 ms bound caused by the page's own render lag, not by the signal.
// Cowork and Design are UNCHANGED at 10 000 ms: the ruling and the measurements are Code's alone.
// Replay still judges each recording by its OWN declared bound, so every already-banked slot
// (all built at 10 000 ms) keeps grading exactly as it did.
//
// `families` are the app-attached served-capture MECHANISM families (lib/claude_web_recording.js
// FAMILY_SPECS) a surface's production store can grade from its own native envelopes: the standard
// family names LEDGER_MECHANISM_EVIDENCE already maps to mechanisms. They are capture/replay
// declarations only -- the pack driver and its manifest keep `capabilities` (what the driver
// automates), exactly as the P25 compact slots were banked beside them. Code's store derives child
// lanes and child-owned gates (lib/browser_code.js). Cowork's lifecycle store has no child lanes: its served
// lanes are the content projection's native task joins (lib/cowork_content_feed.js coworkContentRows, the
// browser adapter's rule), which the recording build reads from the same replayed store (reduceNative), so its
// foreground child families (basic-sub-agent, sequential-sub-agent; 2026-11-06, for a /cowork page or a bound
// /chat page) are declared beside its gate family; its child-gate and background families are not. Code's background
// families (R8 native-child-background-browser, R9 native-background-checkin-browser, R10
// native-self-wakeup-browser) grade the store's background-task hold, resume and notification wakes, and R11
// (native-streamed-monitor-browser) the Monitor output the page's own Background tasks panel requested;
// the P25 compact slots of the same names keep their own builders
// (lib/claude_code_browser_native_capture.js servedFamilyCapture tells the two shapes apart).
// Cowork's background families on a bound /chat page (2026-11-08) keep the standard ledger names, with Cowork's own facts
// (lib/claude_web_recording.js COWORK_FAMILY_SPECS): native-parent-background-browser (parent-background-work; a root background
// Bash whose parent replies early and whose task-notification wake resumes and settles the row, live merged-BG1) and
// native-child-background-browser (parent-early-done, child-background-work, basic-child-attribution; a root background Agent whose
// parent replies early and whose hand-back resumes and settles the row, live merged-BG4). Code's R9 and R11 names join them the same
// way (2026-11-08, no live capture yet): native-background-checkin-browser (parent-background-work, delayed-checkin, supervision; a
// silent root Monitor, a scheduled check-in served as its own turn that stops the Monitor) and native-streamed-monitor-browser
// (streamed-monitoring; a root Monitor whose lines and end each wake a turn the store serves as a resume). Cowork's P25 compact slot
// of the R9 name keeps its own builder (lib/claude_browser_native_capture.js tells the two shapes apart).
// Cowork's root-tool families on a bound /chat page (2026-11-07) are bank requirement rows, no mechanism: writing-block (a
// claude.ai document written by the Docs connector) and design-artifact (a design made or changed through the claude.ai
// artifacts connector, moved here when Kaj retired the standalone Design site; lib/scenario_coverage.js
// RETIRED_PRODUCT_MERGE_SCOPES). The `design` surface's capture path stays as it is, unused.
// Cowork's deep-research-simple on a bound /chat page (2026-11-15; the family moved here with the 2026-11-12 browser-claude retirement,
// lib/scenario_coverage.js RETIRED_PRODUCT_MERGE_SCOPES): a turn that launches a claude.ai Research and settles, then the research the
// page reads the status of runs to its report (lib/claude_web_recording.js COWORK_FAMILY_SPECS research; the store holds the row on
// the page's own status reads, lib/browser_cowork_hold_policy.js RESEARCH, Chat Watch 0.9.66). A bank requirement row, no mechanism.
const SURFACES = Object.freeze({
  code: Object.freeze({ id: 'claude-code-browser', bank: 'claude-code-browser', signalBoundMs: 15000, capabilities: ['happy-path', 'happy-path-again', 'canceled', 'question', 'basic-sub-agent'],
    families: ['permission', 'complex-question', 'sequential-sub-agent', 'sub-agent-permission',
      'native-child-background-browser', 'native-background-checkin-browser', 'native-self-wakeup-browser',
      'native-streamed-monitor-browser'] }),
  cowork: Object.freeze({ id: 'claude-cowork-browser', bank: 'claude-cowork-browser', signalBoundMs: 10000, capabilities: ['happy-path', 'happy-path-again', 'canceled', 'question', 'permission'],
    families: ['complex-question', 'basic-sub-agent', 'sequential-sub-agent', 'native-self-wakeup-browser', 'writing-block', 'design-artifact',
      'native-parent-background-browser', 'native-child-background-browser', 'native-background-checkin-browser', 'native-streamed-monitor-browser',
      'deep-research-simple'], kitScenarios: ['todo'] }),
  design: Object.freeze({ id: 'claude-design-browser', bank: 'claude-design-browser', signalBoundMs: 10000, capabilities: ['happy-path', 'happy-path-again', 'canceled', 'question'], families: [] }),
});
// A surface may also have capture-kit scenarios such as the checklist, which the driver never runs.
function capturedScenarios(spec) { return spec ? [...spec.capabilities, ...(spec.families || []), ...(spec.kitScenarios || [])] : []; }
const NON_FABLE = /^(?:claude-)?(?:haiku|sonnet|opus)(?:[-_. ]|$)/i;
function surfaceSpec(value) { return SURFACES[String(value || '').trim()] || null; }
function normalizeModel(value) { return String(value || '').trim(); }
function assertNativeClaudeModel(value, source) {
  const model = normalizeModel(value);
  if (!model) throw new Error(`${source || 'native'} model readback is missing`);
  if (/fable/i.test(model)) throw new Error(`${source || 'native'} model readback is Fable`);
  if (!NON_FABLE.test(model)) throw new Error(`${source || 'native'} model readback is unknown: ${model}`);
  return model;
}
function validateOwnedSnapshot(input, expected = {}) {
  if (!input || typeof input !== 'object') throw new Error('snapshot is required');
  const spec = surfaceSpec(expected.surface);
  if (!spec) throw new Error(`unknown Claude web surface: ${expected.surface || ''}`);
  if (input.provider !== 'claude' || input.surface !== expected.surface) throw new Error('snapshot surface mismatch');
  if (!expected.conversationId || input.conversation_id !== expected.conversationId) throw new Error('snapshot conversation mismatch');
  if (input.source_available !== true) throw new Error('native page source is unavailable');
  // The page owns its own query string. A Cowork turn that creates an artifact rewrites the URL to
  // `…/cowork/<cse>?artifact=<uuid>` without leaving the conversation, and Design routes carry
  // `?file=<name>`; live 2026-09-22 23:44Z such a rewrite killed a `permission` capture four
  // minutes early with `snapshot URL mismatch` on every row the extension posted afterwards.
  // Compare what identifies the conversation -- origin and path -- so a different /cowork/<cse>,
  // /code/<session> or /design/p/<uuid> still refuses, and an unusable expectation still refuses.
  if (expected.url) {
    const wanted = canonicalPageUrl(expected.url);
    if (!wanted || canonicalPageUrl(input.url) !== wanted) throw new Error('snapshot URL mismatch');
  }
  return { ...input, model: assertNativeClaudeModel(expected.model || input.model, expected.modelSource || 'native') };
}
function lifecycleFacts(rows, expected) {
  const accepted = rows.map(row => validateOwnedSnapshot(row, expected));
  const states = accepted.map(row => row.native_state || (row.generating ? 'working' : row.completed ? 'done' : '')).filter(Boolean);
  const working = states.findIndex(state => state === 'working' || state === 'generating');
  const done = states.findIndex((state, index) => index > working && state === 'done');
  const rearm = states.findIndex((state, index) => index > done && (state === 'working' || state === 'generating'));
  const doneAgain = states.findIndex((state, index) => index > rearm && state === 'done');
  return { rows: accepted, ordinary: working >= 0 && done > working, follow_up: done >= 0 && rearm > done && doneAgain > rearm };
}
module.exports = { SURFACES, capturedScenarios, surfaceSpec, assertNativeClaudeModel, validateOwnedSnapshot, lifecycleFacts };
