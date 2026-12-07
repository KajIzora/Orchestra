'use strict';

// Shared scenario vocabulary and classification for runtime source verification
// and maintenance drivers. Keep this contract free of operator dependencies.

const CANONICAL_SCENARIOS = {
  'happy-path': { gateType: '', expected: { outcome: 'done', clears: true }, aliases: ['happy-path-short'] },
  custom: { gateType: '', expected: { outcome: 'done', clears: true }, aliases: [] },
  permission: { gateType: 'permission', expected: { outcome: 'permission', clears: true }, aliases: ['permission-request'] },
  question: { gateType: 'question', expected: { outcome: 'question', clears: true }, aliases: ['question-transcript'] },
  // One structured gate carrying THREE questions in a single tool call (multi-select included) —
  // the shape the live feed renders (docs/TestingFrameworkUpdate/FinalSteps/LiveFeed/
  // ComplexQuestionScenario.MD). Standard question-gate chain (gate -> clear -> done), same grading
  // as 'question'; only the payload is richer. `gateProfile` is the auto-answer schema: platform
  // flows that answer question gates one-press-per-question (claude TUI Enter presses, cursor
  // AskQuestion submits) read `questions` for how many answers a single gate needs; single-question
  // scenarios omit it (default 1). `multiSelect` documents that one of the questions is
  // multi-select — answer mechanisms that cannot toggle options submit it empty (= skipped), which
  // still clears the gate (agy A1:/A2:/A3: empty-line convention; claude/cursor Enter submit).
  'complex-question': {
    gateType: 'question',
    expected: { outcome: 'question', clears: true },
    aliases: [],
    gateProfile: { questions: 3, multiSelect: true },
  },
  // canceled: the turn is interrupted (cancel_sent) and, since ReleaseCoverageRules land 5, the SAME
  // conversation gets one follow-up turn (scenarios.json followUpPrompt) that must re-arm the task
  // (cancelled → working → done). A driver that sends the follow-up stamps the recording
  // expected.outcome 'done' + expected.cancel_follow_up: true (the graded clear is the follow-up's
  // done, the cancel is an intermediate user signal); an older capture keeps this registry
  // expectation (outcome 'cancelled', no second turn) and grades exactly as before (era-aware).
  canceled: { gateType: 'cancel', expected: { outcome: 'cancelled', clears: true }, aliases: ['cancelled', 'cancel'] },
  'background-task': { gateType: '', expected: { outcome: 'done', clears: true }, aliases: [] },
  // The short supervised shape (docs/plans/ReleaseCoveragePath.md §6.6, land 5): the agent leaves a
  // supervised server running and finishes; the HARNESS stops the server on the port it reserved
  // about 90 s later (scenarios.json supervisedRelease: 'harness-stop', the driver stamps
  // supervised_server_stopped); the platform's supervision notices and Orchestra releases done on
  // that signal, with the platform's cap as the backstop (lib/signal_session/expected_hold_registry.js).
  'background-task-supervised-short': { gateType: '', expected: { outcome: 'done', clears: true }, aliases: [] },
  // Long-running (~80s) live-output task: the agent runs fixtures/monitor_sleep.py under a Monitor
  // tool and reports each printed line as it streams. Exercises a held working->done over a task
  // that stays busy while emitting periodic tool activity. No gate; plain done/clears.
  monitor: { gateType: '', expected: { outcome: 'done', clears: true }, aliases: [] },
  'basic-sub-agent': { gateType: '', expected: { outcome: 'done', clears: true }, aliases: [] },
  // The permission scenario run through a sub agent: the parent delegates the permission-request
  // steps to one sub agent, whose shell delete raises the gate. Same gate semantics as
  // 'permission' (isPermissionScenario is gateType-driven), but a distinct canonical name so
  // recordings/bank slots never collide with the plain permission scenario.
  'sub-agent-permission': { gateType: 'permission', expected: { outcome: 'permission', clears: true }, aliases: [] },
  // Same idea for the question gate: the parent delegates the question steps to one sub agent,
  // who asks the user the question. gateType-driven predicates route it through the question flow.
  'sub-agent-question': { gateType: 'question', expected: { outcome: 'question', clears: true }, aliases: [] },
  'sub-agent-parent-early-done': { gateType: '', expected: { outcome: 'done', clears: true }, aliases: [] },
  parallel: { gateType: '', expected: { outcome: 'done', clears: true }, aliases: [] },
  // gauntlet: the composite showcase — the ONE scenario that combines the `parallel` expansion
  // (two independent rows) WITH the happy-path-again multi-turn structure (a follow-up turn inside
  // one of those rows). Row 1 defaults to the stock happy-path-short leg, but a campaign may name a
  // dedicated `trackAPrompt` that adds one small, permission-free child. That child proves children
  // from two concurrently-running roots are never merged or cross-attributed. Row 1 still finishes
  // early → independent done/clear while row 2 is working. Row 2 = a ~30-min long run (turn 1) + a follow-up
  // re-arm (turn 2). It raises BOTH permission gates (the profile denies Bash+writes → every inner
  // lab run + report write gates) AND exactly one question gate (the phase-3 AskUserQuestion) — so
  // `gateType` names the DOMINANT/primary gate family (permission: the ≥K attributed pairs, incl.
  // ≥1 child-originated, are the campaign's central grading concern; the codex GT gate loop in
  // buildRecording already iterates N permission gates). The single question gate is answered by
  // the app-server (method-based) and graded by the SEPARATE, platform-parameterized checkpoint
  // spec in lib/gauntlet_checkpoints.js (codex live, claude dormant), NOT by the single-kind GT
  // loop. Runs `--timer-done` → quiescence GT per turn, no sentinel (echo-safe; sidesteps the
  // unanchored per-turn sentinel-regex trap). `orchestrationOnly` keeps it OUT of every `--all`
  // enumeration — gauntlet needs a bespoke driver + an exclusive machine window and is never a
  // generic single-run scenario. See docs/SignalSessionRunbook/scenario.md §9 (Gauntlet).
  // todo (Kaj, 2026-11-24): the displayed to-do field proven by a banked recording, not a mechanism row (it adds no
  // ledger mechanism, covered requirement or count; lib/signal_session/todo_scenario.js, docs/Maintenance/TodoScenario.md).
  // The agent writes its native checklist (three items), ticks it twice, and between two ticks asks the user one question,
  // so the row leaves Working and returns: the question flow, gate-driven like 'question'. The todo reader selects
  // the prompts in OrchestraTestEnv by platform, and it runs only through a platform's
  // capture kit: `orchestrationOnly` keeps it out of every `--all` sweep (opt-in by an explicit --scenario todo), and
  // `kitOnly` keeps it out of the driver-capability vocabulary (scripts/platform_capabilities.js): no pack drives it.
  todo: { gateType: 'question', expected: { outcome: 'question', clears: true }, aliases: [], orchestrationOnly: true, kitOnly: true },
  gauntlet: {
    gateType: 'permission',
    expected: { outcome: 'done', clears: true },
    aliases: [],
    orchestrationOnly: true,
  },
};

const ALIASES = new Map();
for (const [name, def] of Object.entries(CANONICAL_SCENARIOS)) {
  ALIASES.set(name, name);
  for (const alias of def.aliases || []) ALIASES.set(alias, name);
}

function normalizeScenarioName(name) {
  const raw = String(name || '').trim();
  return ALIASES.get(raw) || raw;
}

/** The registry gateType for a scenario name ('' for gate-less/unknown scenarios). */
function scenarioGateType(name) {
  const def = CANONICAL_SCENARIOS[normalizeScenarioName(String(name || ''))];
  return (def && def.gateType) || '';
}

/**
 * The question-gate auto-answer profile for a scenario: how many questions the single structured
 * gate carries (`questions`) and whether one of them is multi-select (`multiSelect`). Defaults to
 * `{ questions: 1, multiSelect: false }` for every question-gate scenario that does not declare a
 * `gateProfile` (the classic favorite-color 'question'), and returns null for non-question
 * scenarios. Platform auto-answer mechanisms consume this instead of hard-coding per-scenario
 * press counts (see claude_code_auto_flow CLAUDE_HARNESS_QUESTION_PRESSES).
 */
function scenarioQuestionProfile(name) {
  const def = CANONICAL_SCENARIOS[normalizeScenarioName(String(name || ''))];
  if (!def || def.gateType !== 'question') return null;
  const profile = def.gateProfile || {};
  const questions = Number.isInteger(profile.questions) && profile.questions > 0 ? profile.questions : 1;
  return { questions, multiSelect: !!profile.multiSelect };
}

/**
 * Canonical scenario kind checks — use these instead of `=== 'permission-request'` etc.
 * Gate checks are gateType-driven so every permission-gate scenario (plain 'permission' AND
 * 'sub-agent-permission') routes through the same permission machinery.
 */
function isPermissionScenario(name) {
  return scenarioGateType(name) === 'permission';
}

function isQuestionScenario(name) {
  return scenarioGateType(name) === 'question';
}

function isCanceledScenario(name) {
  return scenarioGateType(name) === 'cancel';
}

function isCustomScenario(name) {
  return normalizeScenarioName(name) === 'custom';
}

// Does this scenario delegate its work to a sub agent? All canonical sub-agent scenarios carry
// 'sub-agent' in their name. Used e.g. by codex-desktop to navigate into the sub agent's tab
// before polling its gate.
function isSubAgentScenario(name) {
  return /sub-agent/.test(normalizeScenarioName(name));
}

// Composite orchestration scenarios (currently just `gauntlet`) that require a bespoke driver and
// an exclusive machine window — NEVER a generic single-run scenario. `--all` enumerations
// (lib/signal_driver/labgen automatableScenarios) exclude these so a stray `--all` can never fire
// a 30-minute composite. Opt-in only, via an explicit `--scenario gauntlet`.
function isOrchestrationOnlyScenario(name) {
  const def = CANONICAL_SCENARIOS[normalizeScenarioName(name)];
  return !!(def && def.orchestrationOnly);
}

module.exports = {
  CANONICAL_SCENARIOS,
  ALIASES,
  normalizeScenarioName,
  scenarioGateType,
  scenarioQuestionProfile,
  isPermissionScenario,
  isQuestionScenario,
  isCanceledScenario,
  isCustomScenario,
  isSubAgentScenario,
  isOrchestrationOnlyScenario
};
