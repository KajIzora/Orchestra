'use strict';

/**
 * Layer-0 signal registry: declarative per-platform metadata describing **where each
 * agent's signals live and how to read them**. One source of truth that the recorder
 * (which raw-tap / capture mode to use), the replay engine (provider id -> deps builder),
 * and the generated signal-map doc (docs/SignalSessionRunbook/signal-map.md) all read.
 * Adding a platform starts with an entry here.
 *
 * This is metadata, not logic — the actual tracking decision lives in watch_tracker.js
 * and the replay deps builders mirror that. The registry
 * keeps the human-facing "how do we track X" description from silently drifting.
 */

/**
 * @typedef {Object} SignalSource
 * @property {string} outcome      generating | resume | done | cancelled | permission | question
 *                                 ('generating' = the first active-generation signal that populates
 *                                 the Orchestra picker; 'resume' = the needs-input -> working flip
 *                                 that ends a permission/question gate)
 * @property {string} via          hook | transcript | renderer | audit | db | log
 * @property {string} detail       short human description of the signal
 */

/**
 * @typedef {Object} KnownGap
 * @property {string} id        short kebab-case identifier
 * @property {string} summary   one-line description of the gap
 * @property {string} detail    repro + why current signals can't cleanly close it
 * @property {string} [candidateFix] the approach(es) considered and their tradeoffs
 * @property {string} status    e.g. 'not-implemented — maintainer decision pending'
 */

/**
 * @typedef {Object} SpecialCase
 * @property {string} id        short kebab-case identifier (stable — external docs cite these)
 * @property {string} summary   one-line description of the pattern and the decided handling
 * @property {string} detail    how the signals actually behave, what holds/releases, expected shapes
 *                              (incl. lab/grading consequences), and any REJECTED alternatives
 * @property {string} [status]  decision/validation state (e.g. 'live-validated 2026-07-06')
 */

/**
 * @typedef {Object} RegistryEntry
 * @property {'supported'|'research'} status support status for signal-map and Phase 2 planning
 * @property {string} provider       watch_tracking.provider value
 * @property {string} kind           watch_tracking.kind ('ide_agent' | 'cursor')
 * @property {string|null} hookProvider  raw-tap / hook-store name, or null if no hooks
 * @property {'hooks'|'audit'} captureMode  how the recorder captures the primary stream
 * @property {string} location       where the transcript/audit lives (human)
 * @property {string[]} extraSources non-hook signal locations (e.g. renderer.log)
 * @property {string[]} liveOnlySources sources used by live Orchestra but not first-class replay channels
 * @property {string[]} recordedChannels signal-bank channels written by the recorder. These are
 *   RECORDING-LEVEL keys ('hook_events', 'extra_signals'), while CAPTURE_CONTRACT.channels
 *   (lib/signal_recording.js) names the same channels by their TAP ('hooks', 'approval_log'). The
 *   join between the two vocabularies is CHANNEL_RECORDING_KEYS there, and
 *   tests/capture_contract_registry_drift.test.js fails if a declared contract channel is missing
 *   from the recordedChannels below — so the two files cannot silently disagree again. A trailing
 *   ' (…)' qualifier is human prose; the leading token is the key. This list is a SUPERSET of the
 *   contract: channels the contract does not gate (cursor_continuation, and renderer_events on every
 *   surface except cursor_cli, which declares it since contract 2) belong here too.
 * @property {string[]} replayChannels signal-bank channels consumed by replay (⊆ recordedChannels)
 * @property {{captured: string[], available: string[]}|undefined} hookCatalog known hook events
 * @property {SignalSource[]} sources how each outcome is detected
 * @property {SpecialCase[]} [specialCases] unique per-platform signal patterns and how tracking handles
 *   them (background tasks, self-scheduled wakeups, sub-agent holds, suspend/resume quirks, …).
 *   These are WORKING, decided behaviors — not open gaps. Entries typically graduate here from
 *   knownGaps once fixed or decided by-design; ids are kept stable across the move so external docs
 *   keep resolving. Expected to grow as new platform quirks are characterized.
 * @property {KnownGap[]} [knownGaps] documented tracking gaps not yet closed (decision/impl pending),
 *   plus testing-side caveats an auditor must not re-file
 * @property {string[]} replayModes  modes meaningful for this provider
 * @property {string} [note]         caveats worth surfacing in the doc
 */

/** Shared Antigravity hook catalog (agy-app, agy-cli, agy-plugin, agy-ide). */
const AGY_HOOK_CATALOG = {
  captured: ['PreInvocation', 'PostInvocation', 'PreToolUse', 'PostToolUse', 'Stop'],
  available: [],
};

/** @type {Object<string, RegistryEntry>} */
const REGISTRY = {
  claude: {
    status: 'supported',
    provider: 'claude',
    kind: 'ide_agent',
    hookProvider: 'claude',
    captureMode: 'hooks',
    location: '~/.claude/projects/<slug>/<session>.jsonl',
    extraSources: [],
    liveOnlySources: [
      'local session JSONL mtime poll (~400ms fs.watchFile while needs-input) — triggers immediate watch poller tick',
    ],
    recordedChannels: ['hook_events', 'transcript_phases'],
    replayChannels: ['hook_events', 'transcript_phases'],
    hookCatalog: {
      // PostToolUse and PostToolUseFailure are captured (installed live) as authoritative closes
      // of their matching permission lifecycle and as resume activity after the final outstanding
      // lifecycle closes: either event proves that the user answered and Claude attempted the tool.
      // This prevents PermissionRequest→PreToolUse→Notification repaints and overlapping child
      // gates from bouncing needs-input↔working before the logical gate episode has actually ended.
      //
      // PreToolUse / MessageDisplay / PostToolUseFailure are captured for the LIVE FEED (Phase 2b):
      // PreToolUse → tool_start (the register "now" line), MessageDisplay → note (mid-turn assistant
      // text), PostToolUseFailure → tool_end ok:false plus lifecycle close. They never fake a done
      // or gate; PreToolUse/MessageDisplay cannot resume an outstanding permission lifecycle. Their
      // real payloads are read from the raw hook_event_log tap by lib/live_turn_normalizer.js. Both
      // the local and remote installers derive the subscribed set from getHookEventsForProfile('claude',
      // 'production') == this array, so SSH stays in lockstep (hooks are `same` over the tunnel). ~150
      // B/s per active agent (LiveFeedDataRequirements.MD).
      captured: [
        'UserPromptSubmit',
        'SessionStart',
        'Stop',
        'PermissionRequest',
        'Notification',
        'PostToolUse',
        'PreToolUse',
        // Internal summary/prompt-suggestion forks also emit PreToolUse. Their
        // exact PostToolBatch denial is required to exclude those attempted,
        // unexecuted tools from child attribution (native CLI267/317 and the
        // existing Desktop/plugin background captures). This grants no done/gate authority.
        'PostToolBatch',
        'MessageDisplay',
        'PostToolUseFailure',
        // SubagentStart/SubagentStop captured for the LIVE FEED sub-agent lane (Lane 0 item 3b).
        // INERT on parent done-detection BY CODE: done_detection.js skips SubagentStop
        // (`if (h.name === 'SubagentStop') continue`) and the done clear reads the Stop body's
        // background_tasks[] roster, never these hooks (the REJECTED "count Start vs Stop for cascade
        // quiet" heuristic below still stands — they fire asymmetrically). The earlier "unverified
        // offline / DOCS-derived / a canary confirms it" shape flag is CLEARED by current bank bytes
        // plus the committed SubagentGrading capture ledger (Claude 2.1.215). The observed contract is:
        //   * SubagentStop carries agent_id + agent_transcript_path (the child-transcript discovery
        //     key used by the subagent_child_transcripts recorder channel). No current banked
        //     SubagentStop body has stop_reason. last_assistant_message may be present even on a
        //     stop-only id, so it is NOT an identity proof: the robust-sub-agent baseline has more
        //     distinct Stop ids than Start ids,
        //     including stop-only ids that carry both path and message.
        //   * delivery is noisy. The basic-sub-agent baseline records the same Start and Stop as ~1s
        //     duplicate pairs; robust/restart baselines also contain stop-only ids. A stop-only id may
        //     be a phantom or a later incarnation, so the catalog declares only the captured SHAPE and
        //     deliberately does not infer child identity/completion from the Stop alone.
        // The LIVE-FEED sub-agent lane consumes the channel corroboration-GUARDED, never raw:
        // live_feed_service.js flushPendingChildStops buffers each SubagentStop (pending_stop) and
        // commits it ONLY when the id is corroborated by same-session non-stop evidence or the roster,
        // with an idle-guard (renewed same-child activity retracts a buffered stop = yield ≠ done); the
        // subagentIdentityFromBody phantom guard is the identity-side twin. The current bank carries
        // these events; the guards remain mandatory for live serving and offline replay.
        'SubagentStart',
        'SubagentStop',
      ],
      available: [
        'Setup',
        'InstructionsLoaded',
        'UserPromptExpansion',
        'PermissionDenied',
        'TaskCreated',
        'TaskCompleted',
        'StopFailure',
        'TeammateIdle',
        'ConfigChange',
        'CwdChanged',
        'FileChanged',
        'WorktreeCreate',
        'WorktreeRemove',
        'PreCompact',
        'PostCompact',
        'SessionEnd',
        'Elicitation',
        'ElicitationResult',
      ],
    },
    // Surfaces sharing this entry (same provider id `claude`, same hook store + watch logic) all
    // emit the SAME hook catalog — including PermissionRequest + the tool hooks. Verified 2026-06-29:
    // a `claude-code-desktop --scenario permission` run emitted UserPromptSubmit, PreToolUse,
    // PostToolUse, PostToolBatch, PermissionRequest, MessageDisplay, and Stop (signal-lab run
    // ccds-permission-2026-06-29T11-35-50-032Z).
    //   - claude-code-desktop (Claude Desktop app), claude-code (CLI), and claude-code-plugin (the
    //     Claude Code extension driven inside Cursor) all emit the full catalog (UserPromptSubmit,
    //     Stop, SessionEnd, MessageDisplay, PreToolUse/PostToolUse, PermissionRequest, SubagentStop, …).
    //   All surfaces emit the same UserPromptSubmit resume heralds (<task-notification> for
    //   background tasks, the cron's prompt verbatim for cron fires) and the same Stop body
    //   (background_tasks + session_crons), so the done-detection is identical across them.
    surfaces: {
      'claude-code-desktop': { hookEvents: 'full catalog (see hookCatalog)', note: 'Desktop app matches the CLI surface — emits PermissionRequest + tool hooks, not just UserPromptSubmit/Stop (verified live 2026-06-29).' },
      'claude-code-cli': { hookEvents: 'full catalog (see hookCatalog)', note: 'CLI emits SessionEnd, MessageDisplay, tool hooks, SubagentStop, etc.' },
    },
    // Backend state captured on each Stop snapshot (claude_hook_store) and surfaced for a future
    // "running / scheduled" view. Does NOT change the tracking flip — it is attribution only.
    backendState: [
      { field: 'background_tasks', detail: 'running supervised shell tasks at the Stop (id/type/status/description/command). HOLD POLICY hold-v2 (2026-11-07, docs/MAINTENANCE.md "Hold policy"; lib/claude_background_tasks.js HOLD_POLICY; recordings stamped claude_hold_policy): a running SUB-AGENT holds with no timer; any other running background work (shells, monitors, unidentified) holds only the ordinary 15s stop settle, then Done beside the served census; a one-shot wake-up holds nothing past that settle where the row serves native_schedules (local CLI), else keeps the wake-up hold. LEGACY (recordings captured before hold-v2): a Stop with any running SHELL task is "busy" → held for the BOUNDED busy-hold, TIERED since 2026-07-07 by the session\'s latest TodoWrite state (the agent\'s stated remaining work, read from the production PostToolUse stream): unfinished todos → the full backstop (backgroundTaskHoldMs, 30min since 2026-07-06; env CLAUDE_BACKGROUND_TASK_HOLD_MS), a non-empty ALL-COMPLETED list → todoDoneHoldMs (3min; env CLAUDE_TODO_DONE_HOLD_MS), no list ever written → noTodoHoldMs (5min; env CLAUDE_NO_TODO_HOLD_MS). The task-exit notification is the real completion signal — it re-invokes the session, so every finite task (waiters, multi-minute builds) resumes inside the hold with no flicker; the caps are the CRASH/ETERNAL-TASK/ABANDONED-WATCHER BACKSTOPS, not the clearing mechanism. The resolved window is stamped on the snapshot at the Stop (completion_busy_hold_ms + todo_state). Resolution telemetry: [claude-busy-hold] server-log lines (resumed vs cap_expired, with todo_state) + busy_hold_cap_cleared_at stamped on the tracking. A running {type:"subagent"} entry is a backgrounded Task/Agent still working: that Stop HOLDS tracking outright (no cap) until a later Stop reports no running sub-agent.' },
      { field: 'session_crons', detail: 'scheduled crons registered at the Stop (id/schedule/recurring/prompt; incl. ScheduleWakeup self-reminders). A Stop with pending crons is "busy" → debounced; crons no longer block done — EXCEPT a near-future ONE-SHOT wakeup cron (recurring:false, fire ≤10min out — the ScheduleWakeup shape: delaySeconds is converted to the next minute-boundary "m H * * *" slot), which HOLDS working until max(fire, stop)+120s grace (cronWakeupHoldDeadlineMs, shared with done_detection; 2026-07-06 wakeup-hybrid decision, the claude mirror of codex\'s heartbeat hold). The cron prompt\'s UserPromptSubmit resumes inside the hold with no flicker (observed stop→fire 92s); no wake by the deadline (cron cancelled / app quit) → bounded release. Recurring or far-future crons keep plain cron semantics (15s debounce; fire re-arms = tolerated flicker).' },
    ],
    // Done flips on idle OR debounce, and a resume can flip back (flicker). HOLD POLICY hold-v2 (2026-11-07,
    // docs/MAINTENANCE.md "Hold policy"), what live serving and new recordings use: a running sub-agent holds
    // with no timer; any other running background work holds only the 15s stop settle, then Done beside the
    // served census; a one-shot wake-up does not hold where the row serves native_schedules. The tiers and the
    // cron wake-up hold below are the LEGACY policy that recordings captured before hold-v2 replay under:
    //   - ordinary idle Stop → done immediately; known unconsumed own child callbacks settle at most 1s.
    //   - busy Stop with a running background SHELL task → held for the BOUNDED busy-hold,
    //     TIERED by the session's TodoWrite state (2026-07-07; resolveBusyHoldMs in
    //     done_detection): unfinished todos → 30min backstop (backgroundTaskHoldMs, since
    //     2026-07-06; was 120s), all-completed list → 3min (todoDoneHoldMs), no list → 5min
    //     (noTodoHoldMs). Claude re-invokes the session when the task finishes, so EVERY finite
    //     task — sleep-and-check-back waiters (observed gaps 50–96s, 214s/232s) and multi-minute
    //     builds/tests alike — resumes inside the hold with NO flicker and clears at its true
    //     finish. The caps are the crash/eternal-task/abandoned-watcher BACKSTOPS (dev server
    //     that never exits, claude quit/crash mid-task, watcher loops left behind after the
    //     agent already finished — no signal will ever come), not the clearing mechanism.
    //     Backtest 2026-07-07 (196 sessions, 103 busy Stops): todo state predicted
    //     resumed-vs-final with ZERO misclassifications. Crons-only busy Stops keep the 15s
    //     debounce (a scheduled future wake-up is not running work) — with ONE carve-out: a
    //     near-future ONE-SHOT wakeup cron (ScheduleWakeup; recurring:false, fire ≤10min) holds
    //     until max(fire, stop)+120s grace, so the agent's own "coming right back" scheduler
    //     never shows an intermediate done (2026-07-06; mirrors codex's heartbeat hold).
    //     Recurring / far-future crons never hold. A resume within the window
    //     keeps tracking (no flicker); a resume after it re-arms tracking (done→tracking
    //     flicker). With no explicit gate owner, resume = any UserPromptSubmit
    //     (task-notification, cron-fired prompt, or human message) — tracking follows generation.
    //   - Stop with a running SUB-AGENT (background_tasks {type:'subagent',status:'running'}) →
    //     HELD indefinitely, never a done. The Stop body is the reliable cascade signal: the true
    //     final Stop always reports no running sub-agent. (The SubagentStart/SubagentStop hooks
    //     fire asymmetrically — orphan Stops, counts up to 2× Starts, verified live 2026-06-30
    //     Start:1/Stop:2 · Start:4/Stop:8 — so counting them can NOT close this; they stay under
    //     hookCatalog.available.) This closes the sub-agent transient early-clear that used to
    //     flicker the watch (the claude analogue of codex's subagent-outlives-parent knownGap),
    //     with no latency penalty on the true final Stop.
    flickerBehavior: {
      debounce_ms: 15000,
      busy_hold_ms: 1800000,
      todo_done_hold_ms: 180000,
      no_todo_hold_ms: 300000,
      idle_clear: 'immediate, except known unconsumed own child callbacks settle at most 1s (chosen UI cap)',
      busy_clear: 'hold-v2: running background work (shell, monitor, unidentified) → Done after the 15s stop settle beside the census, the task-exit notification re-arms Working; a sub-agent holds with no timer. LEGACY: running shell task → at the task-exit notification (resume), else the todo-tiered backstop (unfinished todos 30min / all-done list 3min / no list 5min); crons-only → after the 15s debounce, EXCEPT a near-future one-shot wakeup cron (ScheduleWakeup) → held to max(fire, stop)+120s grace (cron_wakeup_hold)',
      cron_wakeup_hold: 'hold-v2: dropped where the row serves native_schedules (Done after the 15s settle beside the next fire; the fire re-arms Working); kept on rows without the indicator. LEGACY: one-shot recurring:false cron with fire ≤10min of the Stop → hold until fire+120s grace; the cron-fired UserPromptSubmit resumes seamlessly (no flicker), a missed wake releases at the deadline. Recurring/far-future crons never hold.',
      subagent_running_stop: 'HELD while native subagents run; an idle Stop with known unconsumed own child notifications settles at most 1s. Ordinary/all-consumed final Stops remain immediate; this cap is a UI callback policy, not native delivery duration.',
      resume_within_window: 'stays tracking (seamless)',
      resume_after_window: 'done shown then re-tracks (flicker — tolerated)',
      reactivation_trigger:
        'PostToolUse closes the matching explicit gate owner; UserPromptSubmit re-arms only when no explicit owner remains (historical recordings with a proven missing PostToolUse retain the bounded compatibility fallback).',
    },
    // Unique claude signal patterns and how tracking handles them — WORKING behavior, not gaps.
    // (Graduated from knownGaps 2026-07-06; ids kept stable for external docs.)
    specialCases: [
      {
        id: 'busy-shell-bounded-hold',
        summary:
          'HOLD POLICY hold-v2 (2026-11-07): background work running at the final Stop (shell, monitor, unidentified) holds only the 15s stop settle, then Done beside the served census; the task-exit notification re-arms Working (Done -> Working -> Done is accepted). LEGACY (recordings captured before hold-v2): background SHELL task running at the final Stop → "working" holds until the task-exit notification resumes the session, bounded by a TODO-TIERED backstop cap (2026-07-07): unfinished todos → 30min (backgroundTaskHoldMs), non-empty all-completed todo list → 3min (todoDoneHoldMs), no todo list → 5min (noTodoHoldMs). The caps exist only for the no-signal cases: an eternal task (dev server), an abandoned watcher loop, or a crashed/quit claude, where no notification will ever come.',
        status:
          'todo tiers added 2026-07-07 (maintainer decision, from the 206Z/705Z long-run analysis): the flat 30min cap (raised from 120s 2026-07-06) made a finished agent with leftover watcher tasks show working for 30min. The TodoWrite list in the session\'s own PostToolUse stream is the agent\'s STATED remaining work — a structured channel the 2026-07-03 task-body audit never evaluated. Backtest over the full claude bank+lab archive (196 sessions, 103 busy Stops): ZERO misclassifications — every busy Stop with unfinished todos resumed, the all-done Stops were the true finals; no-list resume gaps maxed at 214s, so 5min covers with margin (2–3min would have flickered once). Env-tunable (CLAUDE_BACKGROUND_TASK_HOLD_MS / CLAUDE_TODO_DONE_HOLD_MS / CLAUDE_NO_TODO_HOLD_MS); resolution telemetry ([claude-busy-hold] resumed/cap_expired + todo_state, busy_hold_cap_cleared_at on the tracking) gathers production data to re-tune the tiers.',
        detail:
          'The task-exit notification (a task_resume UserPromptSubmit) is the real completion signal: every finite task resumes the session inside its tier with NO flicker and clears at its true finish (observed waiter gaps 50–96s and 214s/232s — all under unfinished-todos Stops, far inside the 30min tier). The tier is resolved AT the Stop from the session\'s latest TodoWrite (todoStateFromTodos/resolveBusyHoldMs in done_detection, shared with claude_hook_store — predicate parity; sub-agent TodoWrite events are excluded by the child-transcript guard, and only the parent-transcript PostToolUse stream counts). Signature at a cap expiry: done clears at lastStop+tier while background_tasks still lists the running shell — marked busy_hold_cap_cleared_at. FAILURE DIRECTIONS are asymmetric by design: a stale unfinished list at the true end degrades to today\'s 30min-late done (no regression); an all-done list followed by unexpected further work costs one re-armed flicker. Sub-agent entries are exempt (indefinite hold, see subagent-early-clear); crons-only busy Stops keep the 15s debounce. TESTING consequence: a 30min-tier (unfinished-todos) hold cannot observe its cap clear inside a lab run — the capture extension is bounded (BUSY_HOLD_CAPTURE_EXTEND_MAX_MS 180s, busy_hold.extension_skipped stamped) and done grading defers to done-tracking extrapolation; the 3min all-done tier IS observable inside the extension. Recordings stamp their tier config (busy_hold.hold_ms = resolved final-stop tier, backstop_hold_ms + todo_done_hold_ms + no_todo_hold_ms, and done_tracking.config); replay honors the stamps, and a pre-tier recording without them has both tiers pinned to its flat hold_ms so its simulated clear cannot move. The sanitizer keeps the todo status enum and redacts todo prose (sanitizeTodoWriteToolInput). REJECTED — do NOT retry: (a) removing the caps entirely (hold-until-signal) — a crash/quit mid-task leaves a PERMANENTLY stuck "working" row, since neither surface delivers a bail-out signal Orchestra ingests (SessionEnd is not in the captured set; Desktop never emits it); (b) content-sniffing task descriptions/commands to guess whether a task will exit — the 2026-07-03 signal audit (claude-code findings §8.1) proved the final Stop bodies of the eternal-task and waiter cases are structurally IDENTICAL; the todo list resolves this from a DIFFERENT channel (stated intent), not from the task entries; (c) prose-sniffing last_assistant_message wait-intent — separated 50/50 on the same data but is model-phrasing-dependent; superseded by the structured todo enum before shipping.',
      },
      {
        id: 'cron-wakeup-hold',
        summary:
          'HOLD POLICY hold-v2 (2026-11-07): a self-scheduled one-shot wakeup holds nothing past the 15s stop settle where the row serves native_schedules (local Claude Code CLI): Done beside the next fire, then Working when it fires; Desktop, Plugin and SSH rows keep the hold below. LEGACY: self-scheduled wakeup (ScheduleWakeup → a near-future ONE-SHOT cron) at the Stop → "working" holds until max(fire, stop)+120s grace, so the agent\'s own "coming right back" scheduler never shows an intermediate done. Recurring or far-future crons keep plain cron semantics (15s debounce; fire re-arms = tolerated flicker).',
        status: '2026-07-06 wakeup-hybrid decision (the claude mirror of codex\'s heartbeat hold); shared constant cronWakeupHoldDeadlineMs with done_detection',
        detail:
          'Detection: a session_crons entry with recurring:false whose next fire is ≤10min out (ScheduleWakeup converts delaySeconds to the next minute-boundary "m H * * *" slot). Hold window: max(fire, stop)+120s grace — anchored so a fire time that already passed mid-turn still gets the post-Stop delivery grace. Release: the cron prompt\'s UserPromptSubmit resumes inside the hold with no flicker (observed stop→fire 92s); no wake by the deadline (cron cancelled / app quit) → bounded release to done. Rationale: a one-shot near-future wake is a continuation of the CURRENT task ("check back in 2 minutes"), not a standing schedule — unlike recurring/far-future crons, which are scheduled jobs and must not hold a finished turn. Crons otherwise never block done; they are stored as backend state (see backendState.session_crons).',
      },
      {
        id: 'subagent-early-clear',
        summary:
          'Backgrounded Task/Agent sub-agent running at a parent Stop → the Stop body\'s background_tasks {type:"subagent",status:"running"} entry HOLDS tracking (no cap) until a later Stop reports no running sub-agent (the true final Stop). The claude analogue of codex\'s subagent-outlives-parent-false-clear.',
        status: 'fixed on claude-code-fixes; live-validated on both surfaces (CLI robust-sub-agent HELD×3 flickers=0; desktop robust-sub-agent — the old −94s false clear — HELD×3 flickers=0)',
        detail:
          'The reliable cascade signal is the STOP BODY, not the SubagentStart/SubagentStop hooks. Sub-agents hold WITHOUT a cap — unlike shell tasks — because a sub-agent is bounded agent work whose termination is always signaled (the next Stop reports it gone); the shell-task ambiguity does not exist here. REJECTED heuristic — do NOT retry: counting SubagentStart vs SubagentStop to detect cascade quiet. Falsified live repeatedly: the hooks fire asymmetrically (orphan Stops with no matching Start; Stop counts up to 2× Start — observed Start:1/Stop:2, Start:4/Stop:8 across the 2026-06-30 and 2026-07-02 corpora), so any counting scheme mis-tracks. The Stop body is authoritative: every captured true final Stop reports an empty running-sub-agent list.',
      },
      {
        id: 'subagent-livefeed-channel',
        summary:
          'The LIVE FEED child lane (agents[]) rides the SubagentStart/SubagentStop + child-tagged tool/permission hooks — a SEPARATE concern from done-detection\'s Stop-body roster (subagent-early-clear). The channel is verified but noisy: SubagentStop fires as ~1s DUPLICATE PAIRS and for PHANTOM stop-only agent_ids that never spawned a real child, so it is consumed corroboration-GUARDED, never raw. Child narration is the one structural blind spot: MessageDisplay bodies carry no agent_id, so a child\'s mid-turn notes flatten into the PARENT lane.',
        status:
          'shape VERIFIED against fresh 2.1.215 recaptures (SubagentGrading Lane 0; bytes: claude/basic-sub-agent/baseline) — clears the earlier "unverified offline / docs-derived" hookCatalog flag. Serving guards live; per-child grading is report-only (SubagentFeedParity Lane 2, in flight).',
        detail:
          'Verified SubagentStop shape (claude/basic-sub-agent/baseline, 2.1.215): every stop carries agent_id + agent_transcript_path (the discovery key Lane 0\'s subagent_child_transcripts channel tails) + a last_assistant_message ONLY on a real child\'s terminal stop; there is NO stop_reason field (the earlier v2.1.212+ note is corrected). NOISE: SubagentStart/Stop fire as ~1s duplicate pairs, and SubagentStop also fires for phantom stop-only agent_ids (no SubagentStart, no child-tagged tool hook) — on the baseline, 5 hook agent_ids resolve to 1 real roster child (ground_truth_subagents.channel_summary hook_agent_ids:5 / roster_children:1). Roster ids (Stop.background_tasks[]) and hook agent_ids are DISJOINT namespaces, so child DONE is attributed at COUNT level; a single roster child is the only unambiguous roster→hook join → flips per_child (see the claude manifest liveFeed.subagents block, rendered in livefeed-map.md). GUARDS (why the noise never paints a phantom done child): live_feed_service.js flushPendingChildStops buffers each SubagentStop (pending_stop) and commits it only when its id is corroborated by same-session non-stop evidence (a child-tagged tool hook / SubagentStart / PermissionRequest drove observeSubagent) or the roster, with an idle-guard that retracts a buffered stop on renewed same-child activity (yield ≠ done); the subagentIdentityFromBody phantom guard (id == conversation/parent-conversation id ⇒ dropped) is the identity-side twin. NARRATION BLIND SPOT: MessageDisplay bodies have no agent_id at all (verified 3/3, 2/2, 7/7 across surfaces), so child mid-turn notes cannot be child-attributed and flatten into the parent lane — the lift is Lane 0\'s per-child transcript tail (subagents/agent-<id>.jsonl, discovered via agent_transcript_path), not a hook. This entry surfaces the phantom/corroboration + MessageDisplay-flatten behaviors that were previously code-comment-only (SubagentFeedScopeMap Q3 gap #3).',
      },
    ],
    knownGaps: [
      {
        id: 'desktop-parallel-arm-model-slack',
        summary:
          'claude-code-desktop parallel REPLAY-MODEL limitation: the replay engine arms a pre-bound parallel sub-recording near sim start, so leg 2\'s picker-row delta always reads ≈ −(inter-leg send spacing) (~−11s live: 7s AX pacing sleep + new-chat navigation + generation wait). GT is exact; the arm model is the coarse side.',
        status: 'expected shape — leg prompt signals are declared gt_precision:"approximate" (warn 5s / fail 30s); a ~−11s WARN on agent_2_sent is normal, not a signal miss',
        detail:
          'Verified that per-leg watch_link.linked_at does NOT move the modeled arm (tested directly). A genuinely unbound leg fails the per-leg bind check ("could not bind every parallel leg…"), so widening the prompt budget cannot mask a real binding failure. Do not tighten the budget back below the live inter-leg spacing: the 2026-07-03 desktop parallel run produced a spurious diagnostic fail at the old 10s budget on an otherwise-correct run.',
      },
      {
        id: 'framework-gt-scoping-artifacts',
        summary:
          'FRAMEWORK-side (not product) round-2 artifacts on claude surfaces — classify, do not re-file as Orchestra gaps: (a) orphan trailing SubagentStop hooks inflating --timer-done GT; (b) the naive replay done-bound refusing done_tracking-authoritative clean passes at the promote gate; (c) desktop capture-shape residuals R1 (transcript-flush lag ~10–12s after the Stop hook) and R2 (single-done recording + mid-cascade idle-Stop churn).',
        status: 'addressed 2026-07-05 in the framework: orphan SubagentStop excluded from the timer-done meaningful-activity anchor (claude only — codex SubagentStop is a real worker-end signal); promote/bank replay defers done grading to the done_tracking authority for recordings stamped done_tracking-authoritative',
        detail:
          'Orchestra was CORRECT in every one of these shapes: it rightly ignores a lone orphan SubagentStop (no re-arm — only UserPromptSubmit resumes), rightly clears at the idle Stop, and the live verdict (done_tracking: ENDED/settled/flickers) passed. The artifacts lived in GT scoping (--timer-done treating the orphan hook as last meaningful activity, pushing GT-done +15–28s) and in the promote gate grading done via the legacy ±10s replay delta instead of the done_tracking channel that drives the live verdict. Keep this entry so future audit rounds recognize the shapes instead of re-filing them.',
      },
    ],
    sources: [
      {
        outcome: 'generating',
        via: 'hook',
        detail:
          'UserPromptSubmit (prompt submitted) arms/links the watch and the agent reads as generating (confirmed by classifyClaudeActiveGenerationFromText over the transcript) → the run is added to the Orchestra picker. Same first signal across Desktop (UserPromptSubmit only) and CLI/plugin.',
      },
      {
        outcome: 'done',
        via: 'hook',
        detail:
          'Stop hook (hold-v2, 2026-11-07: a Stop with running non-agent background work settles 15s, then Done beside the census; the legacy tiers below apply to recordings captured before hold-v2): an ordinary idle Stop (no running background_tasks, no pending session_crons) clears immediately; known own child callbacks not yet consumed settle for at most 1s (chosen UI cap, not a native delivery guarantee), with no new polling; a Stop with a running background SHELL task is held for the BOUNDED busy-hold, TIERED by the session\'s TodoWrite state since 2026-07-07 (unfinished todos → 30min backstop backgroundTaskHoldMs; non-empty all-completed list → 3min todoDoneHoldMs; no list → 5min noTodoHoldMs — the task-exit notification re-invokes the session, so finite tasks clear at their true finish with no flicker; only a no-signal eternal task/abandoned watcher/crash settles at its tier cap, marked busy_hold_cap_cleared_at); a crons-only busy Stop clears after the 15s debounce (stopDebounceMs) — unless it carries a near-future ONE-SHOT wakeup cron (ScheduleWakeup; recurring:false, fire ≤10min), which HOLDS until max(fire, stop)+120s grace so the agent\'s own scheduler never shows an intermediate done (cronWakeupHoldDeadlineMs, 2026-07-06; the cron-fired UserPromptSubmit resumes seamlessly, a missed wake releases at the deadline). A Stop whose body reports a running {type:"subagent"} background task is HELD — never cleared — until a later Stop reports no running sub-agent (the true final Stop), so a backgrounded Task/Agent outliving the parent turn shows working, not done. A resume (any UserPromptSubmit) within the window keeps tracking; after it, tracking re-arms (flicker). session_crons otherwise never block done — they are stored as backend state. Transcript end_turn alone does NOT clear.',
      },
      {
        outcome: 'done',
        via: 'transcript',
        detail:
          'CORROBORATING channel (additive): the session JSONL carries the done outcome as CONTENT — terminal result rows readable per session file (the same predicate the ssh completion read shouldCompleteRemoteClaudeWatch and replay already run). Evidence: live campaign 2026-07-10 d1-full-live, content-confirmed — transcripts content-confirmed done+permission and done+question, attributed by conversation_id/run_id + sentinel keys. Production PRIMARY remains the Stop hook above (transcript end_turn alone does NOT clear locally); this row records the transcript as a corroborating done source.',
      },
      {
        outcome: 'permission',
        via: 'hook',
        detail: 'PermissionRequest / permission-prompt Notification clears watch to needs-input (gate=permission)',
      },
      {
        outcome: 'permission',
        via: 'transcript',
        detail:
          'CORROBORATING channel (additive): the pending permission gate is readable as CONTENT in the session JSONL (the gated tool_use awaiting its user tool_result — the read backing the permission-hint stale check). Evidence: live campaign 2026-07-10 d1-full-live, content-confirmed (done+permission in the permission run\'s transcript, conversation_id/sentinel-keyed). Production PRIMARY remains the PermissionRequest hook above; this transcript channel corroborates.',
      },
      {
        outcome: 'question',
        via: 'hook',
        detail:
          'AskUserQuestion arrives on the PermissionRequest hook and clears the watch to needs-input. The gated tool NAME is the discriminator: the internal attention_reason stays permission_request for BOTH gate kinds (so every gate-detection/re-arm path is shared and untouched), but the gate kind Orchestra REPORTS splits — claudeGateKindFromHint (lib/watch_tracker.js) maps gate_tool_name === "AskUserQuestion" ⇒ gate=question, anything else ⇒ gate=permission. That helper is the SINGLE source of truth for both claude gate paths — the watch poll (shouldCompleteIdeAgentWatch) and the hook-ingest push path (server.js applyClaudeHookCompletion) — since the findings1 F2 fix; before it the push path hardcoded permission and, firing first at PermissionRequest ingest, latched the wrong kind, so watch_finished.gate_kind said permission while the feed said question. So claude production is gate-DISTINGUISHABLE (lib/gate_distinguishability.js claude.production). SEPARATE and still true: LAB GRADING folds question→permission for the claude provider (labFoldsQuestionToPermission) — a property of the claude-code-PLUGIN recorder, which labels its question GT as a permission gate, not of production reporting; claude-code CLI recordings label it "question".',
      },
      {
        outcome: 'question',
        via: 'transcript',
        detail:
          'CORROBORATING channel (additive): a pending AskUserQuestion tool_use is readable as CONTENT in the session JSONL. Evidence: live campaign 2026-07-10 d1-full-live, content-confirmed (done+question in the question run\'s transcript, conversation_id/sentinel-keyed). Production PRIMARY remains the hook above (AskUserQuestion surfaces on the PermissionRequest hook and REPORTS gate=question — the gated tool name is the discriminator); this transcript channel corroborates.',
      },
      {
        outcome: 'resume',
        via: 'hook',
        detail:
          'after a permission/question gate: the gated tool\'s PostToolUse hook (now captured) closes that exact owner and re-arms the watch once the final outstanding owner resolves — it fires when the prompt is answered (the tool runs), a GATE-PRECISE resume. While an explicit owner is pending, UserPromptSubmit, transcript activity, PreToolUse, Notification repaints, and terminal Stop cannot steal or clear ownership. Historical recordings that provably omitted the matching PostToolUse are marked non-authoritative during replay and retain the bounded transcript/next-prompt/Stop compatibility path.',
      },
      {
        outcome: 'resume',
        via: 'transcript',
        detail:
          'user tool_result in the transcript marks a legacy non-authoritative gate ANSWERED and drops that stale permission/question completion-hint on the pause side. For a current explicit owner it is corroborating evidence only: the matching PostToolUse hook above owns resolution and re-arm.',
      },
      { outcome: 'cancelled', via: 'transcript', detail: '[Request interrupted by user] row' },
    ],
    replayModes: ['both', 'hooks-only', 'transcript-only'],
    note:
      'Needs-input → tracking: a matching PostToolUse closes each explicit permission/question owner; the watch re-arms when the last owner closes. Transcript tool_result/mtime and next-prompt/Stop remain compatibility evidence only for historical recordings whose captured lifecycle is explicitly marked non-authoritative because no matching PostToolUse exists. PreToolUse, Notification repaints, unrelated UserPromptSubmit, and transcript growth never resume a current explicit owner. UI refresh while paused is 2s. For done: an ordinary idle Stop (no running background_tasks, no pending session_crons — stopIsIdle) clears immediately only when no explicit gate owner remains. Known own child notifications not yet consumed allow a bounded 1s UI callback settlement; all-consumed finals and gates remain immediate. An incomplete current Task/Todo list does not make an otherwise idle Stop busy and does not block same-session re-arm; it selects a hold tier only when the Stop reports a running tool call. A BUSY Stop is held, and WHICH hold it gets depends on why it is busy — the three are distinct and only the last is the 15s debounce: (a) a running {type:"subagent"} background task holds INDEFINITELY (completion_subagent_pending, no window at all) until a later Stop reports no running sub-agent; (b) a running NON-subagent (shell) background task gets, under hold-v2, the 15s stop settle then Done beside the census, and under the legacy policy the bounded TODO-TIERED busy-hold (completion_busy_hold → 30min/3min/5min per the session TodoWrite state, see busy-shell-bounded-hold); (c) only a crons-ONLY busy Stop — busy purely because session_crons are pending, with nothing running — falls through to the 15s debounce (stopDebounceMs), itself extended to max(fire, stop)+120s grace by a near-future ONE-SHOT wakeup cron (see cron-wakeup-hold). The dispatch is one expression, mirrored in all three consumers: windowMs = completion_busy_hold ? completion_busy_hold_ms : debounceMs (lib/claude_hook_store.js getCompletionHintForTracking / isStopDebouncePending / snapshotHeld). A resume within whichever window applies keeps tracking, after it tracking re-arms (flicker). session_crons no longer block done; background_tasks + session_crons are stored on the snapshot as backend state for a future running/scheduled view (see surfaces/backendState/flickerBehavior). The UI still shows tracking → done; the extra state is backend-only. Same logic across Claude Desktop (UserPromptSubmit+Stop only, no SessionEnd) and the CLI/plugin (full catalog). The `claude-code-plugin` surface (the Claude Code extension driven inside Cursor via the command palette) uses the SAME signals as `claude-code` — identical hooks, transcript, done/gate/re-arm logic; only the capture driver differs (Cursor AX for gates).',
  },
  codex: {
    status: 'supported',
    provider: 'codex',
    kind: 'ide_agent',
    hookProvider: 'codex',
    captureMode: 'hooks',
    location: '~/.codex/sessions/**/<session>.jsonl',
    // Codex's thread/session catalog DB (threads registry + thread_spawn_edges sub-agent graph +
    // agent_jobs). Session-attributable by CONTENT (threads.id / rollout_path = the codex
    // conversation id — the SAME key the wired `hooks` source uses and that `rollout_path` points
    // the wired `transcript` at); title/first_user_message/preview are verbatim prompt = PROMPT-ECHO.
    // It is NOT a tracking signal: the row has NO status/waiting/gate column — it is written as a
    // progress heartbeat (updated_at + tokens_used + preview) across the whole turn, with a final
    // write at done; a write may coincide with a gate window but carries no gate-distinguishing
    // content (updated_at bumps; tokens freeze during the pause — an absence, not a marker), so it
    // cannot distinguish generating/permission/question/done/cancelled. Recorded as EXTRA (ignored
    // on replay) — a capture-everything context/metadata catalog, dominated by the wired transcript
    // it merely indexes. Closure Campaign L7 probe 2026-07-12 (codex-cli 0.142.0); a read-only
    // 2026-07-21 recheck on installed codex-cli 0.144.6 confirmed that `threads` still has no
    // status/waiting/gate column and still carries updated_at/tokens_used/preview/rollout_path.
    // This resolves the d2-codex-recheck follow-up; the agy-app analogue is
    // `~/.gemini/antigravity/conversations/
    // <conversation>.db`. remote:'skip' (extraSource seed default; NO ssh validation — global
    // no-ssh rule; a future ssh round could flip it to remote-read like the transcript).
    extraSources: ['~/.codex/state_5.sqlite (+ -wal/-shm)'],
    liveOnlySources: [],
    // extra_signals carries the codex `approval_log` channel — the `codex_approval_submission` rows
    // lib/codex_approval_log.js reads out of ~/.codex/logs_2.sqlite. It is a REPLAY channel, not just
    // a recorded one: since capture contract 2, signal_replay.js codexApprovalAnswerFromRecording
    // matches a paused gate to its answer by approval_id straight out of rec.extra_signals, and
    // assertDeclaredReplayChannels refuses a contract-2 recording whose answered gates have no usable
    // rows. (Omitted here until FrameworkResiduals T2 — the registry/contract disagreement in
    // CampaignFrameworkUpdate/Sanitizer FieldNotes; tests/capture_contract_registry_drift.test.js now
    // fails on that shape of divergence.)
    recordedChannels: ['hook_events', 'transcript_phases', 'extra_signals'],
    replayChannels: ['hook_events', 'transcript_phases', 'extra_signals'],
    hookCatalog: {
      captured: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'Stop', 'SubagentStart', 'SubagentStop'],
      available: ['PreCompact', 'PostCompact'],
    },
    sources: [
      { outcome: 'generating', via: 'hook', detail: 'SessionStart / UserPromptSubmit hook starts the watch → the run is added to the Orchestra picker.' },
      {
        outcome: 'done',
        via: 'hook',
        detail:
          'Stop hook / task_complete transcript event (NB: this hook also fires when the turn ended on a question — see note). When a spawned worker is still working at the parent\'s Stop, the done-clear is HELD. Workers are known from sub-agent hooks (body.agent_id under the parent session_id) AND from the spawn_agent PostToolUse tool_response.agent_id — the latter covers hook-silent workers, whose tool calls can fire no hooks at all. A held done releases on the FIRST of: the worker\'s SubagentStop hook; the <subagent_notification> completion message in the parent rollout; task_complete/turn_aborted in the worker\'s OWN rollout (rollout-<ts>-<agent_id>.jsonl — also the liveness channel: recent records / an in-flight function_call hold the worker open); or the quiet backstop (CODEX_SUBAGENT_QUIET_MS 30s; in-flight caps at CODEX_SUBAGENT_INFLIGHT_STUCK_MS 120s). The release moment (not the stale Stop-hint arrival) is stamped as the done time. The current reader also accepts typed SubAgentActivity terminal items where the native schema supplies them; later same-child activity or worker task_started reopens the hold. The plugin0.154 retained child hooks/worker-end claims are separate from local P3 background IPC proof.',
      },
      { outcome: 'permission', via: 'hook', detail: 'PermissionRequest hook / pending permission in transcript; a later generating PostToolUse after the pause resumes tracking (including sub-agent permissions whose hook keeps the parent session_id but points at the child transcript_path)' },
      { outcome: 'question', via: 'transcript', detail: 'pending request_user_input in transcript; combined detection prefers this over the turn-complete hook' },
      {
        outcome: 'question',
        via: 'hook',
        detail:
          'CORROBORATING channel (additive): the hook stream demonstrably carries the question gate as CONTENT — the request_user_input tool fires PreToolUse/PostToolUse hook events (tool_name "request_user_input", tool_input.questions[…]) under the parent session_id. Evidence: live campaign 2026-07-10 d2-codex-recheck, content-confirmed — the harvest classified hook:codex as carrying question across scenarios (the question run\'s gate emitted both events, session-attributed). Production detection is UNCHANGED: combined detection still prefers the transcript\'s pending request_user_input (row above), because the turn-complete Stop hook alone misreads a question end as done (see note); this row records that the hook channel is a real, content-attributable question source too.',
      },
      { outcome: 'resume', via: 'transcript', detail: 'after a gate: a later generating PostToolUse / transcript active-generation resumes tracking (codexWatchActiveGenerationSince live; classifyCodexActiveGenerationFromText in replay). Sub-agent permissions resume the parent watch via the child transcript_path under the parent session_id.' },
      { outcome: 'cancelled', via: 'transcript', detail: 'turn_aborted transcript event (no cancel hook)' },
    ],
    // Unique codex signal patterns and how tracking handles them — WORKING behavior, not gaps.
    specialCases: [
      {
        id: 'no-background-busy-hold',
        summary:
          'HOLD POLICY hold-v2 (2026-11-07; lib/codex_tracker.js CODEX_HOLD_POLICY, recordings stamped hold_policy): a Stop with confirmed-running background jobs holds CODEX_STOP_SETTLE_MS (15s) from the Stop, then Done beside the census (background_jobs); a sub-agent holds with no quiet, in-flight or wall-clock release; a self-scheduled heartbeat does not hold past the same 15s where the native-schedule indicator shows the next fire (local ChatGPT Work / Codex Desktop roots; elsewhere the near-fire hold stays). LEGACY (unstamped recordings): Codex background terminals remain independent of parent task_complete and never hold Done. Child work and near-future heartbeat wakeups retain their existing holds. Current local CLI/Desktop jobs use qualified rollout exit/producer evidence; the audited plugin0.154 route joins own rollout launches to exact pinned native IPC canonical history. Original historical no-busy-hold timing remains its cited scope.',
        status: 'by design; confirmed across the full background family, CLI + desktop (2026-07-05/06 sweeps: every bound-server scenario cleared at task_complete, false_clear=false, no post-clear flicker)',
        detail:
          'Historical persistent-exec measurements below did not expose the current native terminal sources. Current local Codex background jobs are listed beside parent Done from their qualified route; native exits close only matching own jobs, and incomplete/lost sources disclose unavailable. This changes background observation, never parent hold policy. SANDBOX INTERACTION (classify, don\'t re-file): detached `nohup … & disown` / `(…) &` subshells are killed when the exec sandbox tears down — observed shapes: the agent falls back to a foreground server (clean pass), the agent stalls its turn without recovering (background-task-supervised-2: no task_complete ever, Orchestra correctly HOLDS working — a model/sandbox stall, not an Orchestra gap; that scenario has no reproducible clean pass under the current sandbox), or a kill of a foreign process raises an incidental real PermissionRequest (graded as extra needs_input/continue).',
      },
      {
        id: 'subagent-outlives-parent-false-clear',
        summary:
          'Spawned worker still working at the parent Stop → the done is HELD and released at the first worker end signal (hold-v2: only an end signal releases it; an unreadable child is Unknown, never Done because time passed; the quiet backstop below is the LEGACY policy) (SubagentStop hook, <subagent_notification> in the parent rollout, or task_complete in the worker\'s own rollout), with the hooks/rollout-quiet backstop only when none arrives. Residual (narrow, theoretical): a worker killed hard before ANY end signal, with a stale rollout, still clears via the backstop — inherently late against a quiescence-measured ground truth.',
        detail:
          'Original repro: "spawn a sub agent and reply when it is up and running" — the coordinator Stops right after launching, the watch cleared to done, and the sub-agent (its hooks carry body.agent_id + the parent session_id; NO Stop hook; SubagentStop was believed never to fire, but current engines DO post it — Orchestra simply rejected it at ingest until 2026-07-03) kept working for ~100s (signal-lab/codex/2026-07-01T00-20-18-029Z, done Δ-102657ms + explicit false clear). ' +
          'The end signal that DOES exist in production channels (missed by the earlier analysis): when a sub-agent completes, codex injects a <subagent_notification> message (agent_path = agent_id, from the spawn_agent output) into the PARENT rollout transcript — in the repro run 0.33s after the sub-agent\'s real finish, even though the parent turn had already ended. ' +
          'Fix (implemented): (1) hook store tracks per-session worker activity from body.agent_id AND registers spawned workers from the spawn_agent PostToolUse tool_response.agent_id (covers hook-silent workers); (2) the push-path Stop-clear and the poller\'s done paths (hint + transcript) HOLD while any known worker is neither closed by a SubagentStop hook (stopped_ms; accepted into VALID_EVENTS 2026-07-03 — engines DO post it), nor notified-complete (codexTranscriptSubagentState on the parent rollout), nor terminal in its own rollout (codexAgentRolloutFacts: task_complete/turn_aborted closes; recent records / in-flight calls hold open), nor quiet-closed (CODEX_SUBAGENT_QUIET_MS 30s; in-flight up to CODEX_SUBAGENT_INFLIGHT_STUCK_MS 120s); (3) codexTranscriptShouldClearWatch holds a task_complete-done while a spawned worker lacks its notification and accepts the last notification as fresh done evidence after a mid-run resume; (4) a held-then-released done stamps the RELEASE moment, not the stale Stop-hint time. Parent-waits runs (basic/sequential/parallel/robust sub-agent) release on the next poll tick via already-present end signals, so their done latency grows by ≤ one poll interval, not a settle window. Live-proven both surfaces: codex CLI early-done done Δ207ms (was Δ-102657ms false clear); codex-desktop early-done Δ0 with a hook-silent worker outliving the parent ~100s (a 2026-07-03 capture, since removed from the tree).',
        candidateFix:
          'LEGACY recordings only (hold-v2 has no quiet backstop). Residual signature (classify, do not re-file): done clears exactly last-worker-activity + 30s (or + 120s with an in-flight call) with NO SubagentStop hook, NO <subagent_notification> in the parent rollout, and the worker rollout stale without task_complete/turn_aborted — i.e. the worker died/hung before ANY end signal. A ±10s timer-done grade correctly flags this late clear; that is the framework revealing a real signal absence, not a bug. Do NOT widen the backstop or the grade to hide it. Do NOT re-diagnose long post-Stop activity as this residual without checking session attribution first — the 2026-07-01 background-sub-agent-robust FAIL blamed on this gap was actually foreign-session contamination (autohunt sessions in the capture; rebuilt with correct binding it passes done Δ0). The residual remains THEORETICAL: never reproduced clean.',
        status: 'implemented (SubagentStop + notification + worker-rollout close; quiet backstop last under the legacy policy, none under hold-v2) — residual narrow + theoretical: worker killed before any end signal',
      },
      {
        id: 'heartbeat-yield-false-clear',
        // (kept id from the knownGaps era; the entry now documents the WORKING hybrid hold)
        summary:
          'HOLD POLICY hold-v2 (2026-11-07; Codex CLI and Codex Desktop on every route, local ChatGPT Work): the heartbeat yield holds only CODEX_STOP_SETTLE_MS (15s), also when the fire already passed mid-turn (Codex Desktop runs a missed one-shot fire at the turn\'s end, whatever its period), then Done (beside the next fire where the row serves the native-schedule indicator), and the fire re-arms Working. The Codex plugin and Chrome keep the hybrid hold below until their own refresh. FIXED (2026-07-06, HYBRID semantics): the model can schedule a self-wakeup heartbeat automation (rollout function_call automation_update/codex_app, hooks tool codex_appautomation_update; kind:"heartbeat", ACTIVE, RRULE+DTSTART) and END its turn — codex has no "yielding, not done" signal, so the task_complete/Stop falsely cleared the watch for the whole wake gap (codex-desktop background-wakeup: −188s/−209s round-1, −50s on the 16-14 live run that defeated the first fix).',
        status:
          'hybrid landed 2026-07-06 (v2 frequency-aware; the legacy policy): near-future heartbeat → HOLD anchored at the YIELD; far-future OR missed-long-period → cron semantics (clear + wake re-arm). hold-v2: a near or missed fire settles 15 s from the yield, a far-future one (> 10 min) not at all. All FOUR failing/observed recordings replay clean (round-1 Δ−250ms/Δ−2007ms; the 16-14 early-created live run Δ0ms; the 16-41 DAILY-backup live run Δ0ms — both are regression fixtures, mirrored as unit tests). Remaining live target: one clean codex-desktop background-wakeup pass on the hybrid.',
        detail:
          'This is the one background case with REAL tool-specific knowledge: the automation carries its own fire time, so the hold is bounded by the schedule, not a guessed timeout. HYBRID RULE (codexHeartbeatHoldsDone): (a) NEAR-FUTURE fire → hold until max(fireAt, YIELD) + 120s grace. The window is anchored at the yield Stop/task_complete, NOT at creation: codex defers heartbeat delivery until the turn ends (observed wakes at yield+38–56s even when DTSTART passed mid-turn), and the 16-14 live run proved the creation anchor wrong — its model scheduled the heartbeat 146s before yielding, so created+grace had already lapsed at the Stop and the watch cleared instantly. The hook store stamps hold_started_ms at the yield Stop; the transcript scan anchors at the task_complete ts. (b) FAR-FUTURE fire (fireAt − yield > 10min horizon) OR (legacy policy only) a MISSED LONG-PERIOD occurrence → NO hold: a wake that far out is a scheduled job, not "coming right back" — claude session_crons semantics; the watch clears at the yield and the wake\'s UserPromptSubmit re-arms done→working (applyCodexHookResume — also the safety net for any hold miss). FREQUENCY-AWARE missed fires (the 16-41 live run, legacy policy): codex delivers a missed MINUTELY heartbeat as soon as the turn ends (genuine yield → hold anchor+grace), and a missed DAILY/WEEKLY occurrence was read as firing at the NEXT period (tomorrow) — that run scheduled a DAILY backup check, finished everything IN-TURN, and the leftover automation must not hold its real done. hold-v2 drops that exemption: Codex Desktop 0.169 ran a one-shot DAILY occurrence that passed mid-turn at the turn\'s end (om-bwk-desk-03: fire 2.25s before the Stop, run 9.6s after it), so a missed fire of any period settles CODEX_STOP_SETTLE_MS from the yield like a near one (a leftover schedule delays a real done by 15s at most). WAKE INSIDE THE SETTLE (hold-v2): the wake turn\'s first hook replaces the Stop hint, and the rollout scan (which reads no heartbeat from Desktop 0.169\'s code-mode McpToolCall record) reports the yield turn\'s end with the wake turn\'s start after it; the poller follows the wake turn (watch_tracker codexHeldPastTurnEnd counts the wake-up settle) instead of serving that end as Done. Residual: a wake turn that starts inside the settle but whose first hook comes after it is served Done at the settle\'s end until the completed-watch re-arm (om-bci-desk-01\'s timing: wake turn at Stop+13.2s, first hook at Stop+17.7s), because the Stop-hint path does not read the rollout. RRULE parsing covers both DTSTART forms: the UTC "DTSTART:...Z" and the TZID-local "DTSTART;TZID=America/Los_Angeles:..." (parsed as machine-local; codexHeartbeatScheduleFromRrule also extracts FREQ → period_ms). HOLD PATHS: transcript in codexTranscriptShouldClearWatch (local + ssh via remoteCodexWatchShouldClearSince + replay), hook push via hasPendingHeartbeat (holdDoneForHeartbeat in applyCodexHookCompletion) + poller hint gate (isCodexHeartbeatDoneHoldActive). RELEASES: the wake (fresh records after the stale task_complete void it — the wake turn\'s own task_complete is the real done), a PRE-YIELD delete/pause (plan changed; a mid-wake delete of the fired automation is cleanup, not a release), or yield+grace with no wake (app quit — bounded). WAKE GUARD: while the wake turn runs (heartbeat consumed, no Stop since) a STALE transcript snapshot must not clear via the fallback (isCodexHeartbeatWakeActive; the desktop transcript freezes at the pre-wake complete). CLOCK NOTE: DTSTART is on the recording clock; yield/now are on the caller clock — max(fireAt, yield) makes fireAt an extension only when coherently ahead (live), degrading to yield+grace under replay skew. Scope: codex CLI wakeup runs observed so far wait in-turn (no heartbeat, 2/2) — the fix covers the CLI anyway if a model ever takes the scheduler path there.',
      },
    ],
    replayModes: ['both', 'hooks-only', 'transcript-only'],
    note: 'Codex emits a turn-complete hook even when the turn ends on a question — in isolation (hooks-only) it misreads as done, so combined detection prefers the transcript\'s request_user_input. Question and cancel are transcript-only (no question/cancel hook). Permission resume is hook-driven: after a PermissionRequest clears to needs-input, a later generating PostToolUse with the same session/transcript identity flips the watch back to tracking. For sub-agent permissions, Codex hook payloads keep the parent session_id while the transcript_path points at the child transcript; session matching is what lets the parent watch resume before the child finishes. Surfaces: the CLI (codex), the Codex desktop app (codex-desktop), and the `codex-plugin` (the Codex extension driven inside Cursor\'s Codex sidebar) all use the SAME signals — identical hooks + rollout transcript + done/gate/resume logic (bank_provider `codex`); only the DRIVER differs (codex-plugin drives Cursor AX + a command-palette new-thread, and reaches a sub-agent gate by clicking the "N background agent" panel then the "<name> is awaiting instruction" entry, vs codex-desktop\'s Cmd+Shift+L sidebar nav). GATE-ANSWERED EVIDENCE (2026-08-07, ClaudeCampaign3/GauntletCodex): no hook fires when the user ANSWERS a permission gate — the lifecycle is PreToolUse → PermissionRequest (opens) → [click, silence] → PostToolUse (the approved command finishes) — so every hook-derived clear lands one command-duration after the answer. On a gauntlet row whose gated commands run ~100s that reads as a ~100s divergence from ground truth, and it is a SEMANTIC difference between two legitimate definitions of "answered", not drift or latency. The missing instant IS recorded, outside the hook path: `~/.codex/logs_2.sqlite` table `logs` holds the codex core\'s Submission log, and an answered gate is an `op: ExecApproval` (command gates) or `op: PatchApproval` (file-write gates) row carrying decision + approval id + turn_id, stamped AT THE CLICK and attributable by `thread_id`. lib/codex_approval_log reads it (read-only URI — do NOT copy the ~1GB file) and the codex GUI drivers append it as `codex_approval_submission` rows into the `extra_signals` channel — replay-ignored WHEN FIRST CAPTURED, and replay-CONSUMED since the contract-2 promotion below, which is why `extra_signals` is on this entry\'s recordedChannels AND replayChannels. Validated 12/13 gates, mean offset −0.2s. (RETRACTED, and kept here so it is not re-derived: that one miss was read as "answered 16s before the core wrote its first log line for that thread, so coverage starts at the thread\'s first logged row" — a STARTUP BLIND SPOT. lib/codex_approval_log.js retracts it. Measured across all 8 post-v2 codex-desktop captures (90 gates) every gate joins to an approval row and 7 of 8 captures cover gate 1, so "the first gate of a session is uncovered" is false; on wb-batch2 the thread had been logging for 56 SECONDS before its missed gate, so "the log is not open yet" is not the mechanism. Exactly one ROW is missing anywhere, and it is absent from the WHOLE ~1GB db rather than from our query window — the core wrote nothing at all for 54s — so it is the VENDOR\'s loss, not a window of ours, and no widening recovers it.) PROMOTED TO A PRODUCTION RESUME SIGNAL 2026-08-07 (capture contract codex v1 → v2): shouldResumeIdeAgentWatch consults deps.getCodexApprovalAnswer BEFORE the hook hint, so a paused permission watch resumes at the ANSWER instead of at the approved command\'s finish. Matched to its gate by IDENTITY — the approval row\'s id is byte-identical to the tool_use_id on the PreToolUse that opened the gate (12/12 on the validation capture) — never by clock, because a clock match is exactly what a long-running command defeats. The live push path now records that id at gate latch (lib/codex_hook_completion); previously only the poller pause did, which is also why replay already assumed it. DEGRADES SAFELY: no approval row (a pre-v2 recording, or a gate whose row the core never wrote — NOT a startup blind spot; see the retraction above and in lib/codex_approval_log.js) falls through to the old PostToolUse resume, which is late but correct. The 86 banked codex recordings made stale by the bump still replay and grade byte-identically to v1; they are tracked in tests/fixtures/capture_contract_ratchet.json (owner claudecampaign3-gauntletcodex-rebank) and re-capture is FollowUps.md FU-1.',
  },
  // grok CLI (the grok-cli platform pack; surfaces: headless ACP `grok agent stdio`, plus the one
  // PTY/TUI-driven scenario background-wakeup). Registry entry landed Campaign C 2026-07-17.
  // Evidence baseline: grok 0.2.102
  // (Campaign B rounds 0–8) re-proven on 0.2.103 (Campaign C Phase 0). The platform pack
  // (platforms/grok-cli/signals.json) carries the full 8-channel inventory; this entry mirrors the
  // TRACKED subset (the pack's extra channels stay pack-local: unified-log is a security skip — it
  // leaks parent_key_prefix JWT prefixes — and terminal-call-logs/session-chat-history/
  // session-signal-counters are deliberate mining-only skips).
  grok: {
    status: 'supported',
    provider: 'grok',
    kind: 'ide_agent',
    hookProvider: null,
    captureMode: 'audit',
    location: '~/.grok/sessions/<url-encoded-cwd>/<uuidv7>/ (events.jsonl + updates.jsonl + summary.json; sub-agent children in their OWN sibling session dirs + subagents/<sid>/meta.json under the parent). Grok CLI 2.0.9 ("unified" channel): ~/.grok/agent-host/sessions/<uuid>/ (meta.json + session.sqlite protobuf/JSON blobs, read by lib/grok_unified_store.js) + agent-host/daemon-logs/daemon-<pid>-<hex>.log (lib/grok_agent_host_log.js) + agent-host/session-leases/<uuid>.lock; sub-agents are their own sessions linked by "subagent-task-<Task toolCallId>"',
    extraSources: ['~/.grok/logs/unified.jsonl (SECURITY skip: 78× parent_key_prefix JWT prefixes, no parent link)', '~/.grok/sessions/**/terminal/*.log (background OUTPUT only; registered pattern misses monitor-call-*.log — fix IF ever activated)'],
    liveOnlySources: ['_x.ai/session_notification kinds (pending_interaction/subagent_progress) — wire-only, never persisted'],
    recordedChannels: ['transcript_phases (events.jsonl + updates.jsonl combined text, per-child child_refs; Grok 2.0.9 recordings stamped grok_source "unified-store": the unified_store channel — text-free grok_unified_snapshot / grok_unified_log / grok_unified_lease lines, lib/grok_unified_recording.js)'],
    replayChannels: ['transcript_phases (drives the REAL lib/grok_session_tracker grokTurnCompletedSince via buildGrokDeps; a unified_store recording through lib/grok_unified_io.js with the recorded reader of lib/grok_unified_replay.js)'],
    sources: [
      { outcome: 'generating', via: 'log', detail: 'events.jsonl turn_started (flushed LIVE, session_id inline) — the production tracking channel; send-side prompt_sent is the harness GT stamp.' },
      { outcome: 'done', via: 'log', detail: 'events.jsonl turn_ended {outcome:completed}. HOLD POLICY hold-v2 (2026-11-07; GROK_HOLD_V2_POLICY, recordings stamped grok_background_policy): an open sub-agent holds with no silence bound (a producer-gone release is Unknown); an open background command (monitor included) or a near one-shot schedule holds GROK_STOP_HOLD_MS (15s) from the turn end, then Done beside the census / native schedule. LEGACY: HELD by the outstanding-work fold while updates.jsonl shows open background tasks / sub-agent children (task_backgrounded/task_completed, subagent_spawned/subagent_finished — no events.jsonl mirror). Completion fires will_wake and grok auto-opens a REAL wake turn (prompt_id "<work>-completed-<id>") whose turn_ended is the true done. Per-kind stale bounds: background task 5min → clears done (eternal-server semantics; late finishers self-heal via the wake-turn re-arm); sub-agent 30min TOTAL silence (child session-file mtimes reset the clock) → clears cancelled.' },
      { outcome: 'permission', via: 'log', detail: 'events.jsonl permission_requested/permission_resolved — REAL only when resolution waited >= GROK_INSTANT_GATE_MS or never resolved (every always-approve tool call logs an instant 0–4ms pair). Child gates live ONLY in the child\'s own events.jsonl and fold into the PARENT\'s needs_input even mid-turn. Attribution: permission → PARENT sessionId.' },
      { outcome: 'question', via: 'log', detail: '_x.ai/ask_user_question RPC + the tool_started/tool_completed ask_user_question span (its instant permission pair belongs to the QUESTION channel; wait_ms stays 0 — dwell is the tool span). Attribution: question → CHILD sessionId.' },
      { outcome: 'resume', via: 'log', detail: 'permission_resolved / question answer, then the turn\'s own lifecycle records resume tracking.' },
      { outcome: 'cancelled', via: 'log', detail: 'turn_ended {outcome:cancelled, cancellation_category} (mid_turn_abort = client cancel / permission_rejected = gate reject) — diagnostic corroboration; cancel_sent stamps at session/cancel send. NO killed signal exists (active_sessions.json stays [] even after SIGKILL); graceful cancel ABANDONS open background tasks (orphans survive).' },
    ],
    specialCases: [
      {
        id: 'outstanding-work-hold',
        summary: 'hold-v2 (2026-11-07): grokTurnCompletedSince holds a done while a sub-agent is open (no silence bound; producer gone → Unknown) and for GROK_STOP_HOLD_MS (15s) while only background work or a near one-shot schedule is open, then Done beside the census; the completion-wake turn re-arms Working. LEGACY recordings keep the per-kind stale bounds (task 5min→done; sub-agent 30min total silence→cancelled), where the completion-wake turn (will_wake → prompt_id "<work>-completed-<id>") is the true done.',
        status: 'live-proven end-to-end on 0.2.102 (Campaign B round 4/5, user-decided bounds); wake shape re-proven on 0.2.103 (Campaign C Phase 0)',
        detail: 'WIRE≠DISK: on disk the four outstanding-work records normalize to _x.ai/session/update, but the wire carries subagent pairs on _x.ai/session_notification and task pairs as _x.ai/task_backgrounded/_x.ai/task_completed — one classification definition is shared transport↔tracker. "Agent done, background still running" IS expressible and distinguishable from a long tool call (task_backgrounded + prompt turn_ended; a long tool call has no turn_ended). Sleeping-vs-dead child remains file-indistinguishable — time is the only discriminator (the 30min bound). Eternal SUPERVISED servers (no task_completed ever) release live at the task-stale bound (5min→DONE) and are now BANKABLE in replay under the expected-hold contract (Expected-Hold Conversion campaign Lane C): the recording carries the outstanding-work stream as gradeable evidence (grok_updates_stream), and the generic evidence-horizon extension advances replay\'s virtual clock to the derived release anchor — the four *-supervised scenarios (formerly N/A) now grade tick-for-tick against the 5-min task-stale release. See the expected-hold specialCase below.',
      },
      {
        id: 'child-gate-parent-needs-input',
        summary: 'A delegated child\'s pending permission/question gate surfaces as the PARENT\'s needs_input even mid-turn (child events.jsonl folded for outstanding children) — closing a measured 119.2s parent-false-idle defect.',
        status: 'landed Campaign B round 6 (capture child tail + production child fold + replay child-dir layout together, non-circular)',
        detail: 'Child gates live ONLY in the child\'s own events.jsonl (probe-proven: the parent file is silent during a held child gate). meta.json status sticks at "running" forever if the ACP client dies mid-child — corroboration only, never a liveness oracle. session_relationship reads "primary" for both parent and child (useless for discrimination); child discovery is the captured subagent_spawned record (child_session_id).',
      },
      {
        id: 'scheduled-wake-hold',
        summary: 'A near-future self-wake (scheduled_task_created → fired → deleted, oracle pair #3) holds done to fire+grace instead of flickering done→working→done. The wake EXECUTES only in the interactive TUI — headless ACP queues but never runs it.',
        status: 'landed Campaign B round 8; background-wakeup is driven over a PTY leg (runGrokTuiWakeFlow), the one non-ACP scenario',
      },
      {
        id: 'expected-hold-supervised-banked',
        summary: 'hold-v2 (2026-11-07): a supervised capture under GROK_HOLD_V2_POLICY is stamped with the shared stop-hold contract (expected_hold_registry stop_hold_v2, the grok entry\'s hold-v2 variant) and grades at the 15s stop-hold release; the task-stale contract below grades the recordings captured before it. The four eternal-server SUPERVISED scenarios (background-task-supervised, -supervised-3, -sub-agent-supervised, -sub-agent-robust-supervised) are BANKABLE under the expected-hold contract — SUPERSEDES the former "replay-evidence-horizon N/A" classification.',
        status: 'landed Expected-Hold Conversion campaign Lane C (2026-07-18/19); bound-pinned live at +302.2s (docs/Campaigns/Archive/ExpectedHold/LaneC-BoundPin.md)',
        detail: 'The supervised server never emits task_completed, so the parent\'s outstanding tally holds a never-clearing work:\'task\' (for the sub-agent variants the child\'s server task_backgrounded is MULTIPLEXED into the PARENT\'s updates.jsonl; the subagent lifecycle pair closes cleanly). The PRODUCTION release is GROK_TASK_STALE_RELEASE_MS (5min), verdict DONE. Made bankable by: (1) buildRecording persists the outstanding-work stream as gradeable evidence (grok_updates_stream, the grok analogue of agy db_status_events); (2) the per-provider registry (lib/signal_session/expected_hold_registry.js grok entry) derives the designed-release anchor = last-record-ms + cap and validates ≥1 never-completed outstanding task; (3) the GENERIC evidence-horizon extension in signal_replay.js advances replay\'s virtual clock to that anchor, so grokTurnCompletedSince reproduces the 5-min task-stale release in virtual time; (4) the capture holds teardown past the release (EXPECTED_HOLD_CAPTURE_MARGIN_MS) so the recording spans the window. Grade re-anchors on hold_latency_ms (|Δ| ≤ 10s), NOT the GT-anchored signal_latency_ms (~5min by design). -sub-agent-robust-supervised stays NON-DETERMINISTIC (grok reaps supervised tasks on some runs → a different, non-expected-hold shape → discard/retry; a documented permanent N/A under the contract is a valid outcome).',
      },
    ],
    knownGaps: [
      {
        id: 'grok-vendor-bugs',
        summary: 'Vendor-report candidates re-confirmed on 0.2.102 (hooks-execution bug — grok executes foreign ~/.claude//~/.cursor hooks, shim mandatory; headless scheduler injection never executes; graceful cancel orphans tracked background tasks).',
        detail: 'The fake-HOME shim (HOME=<per-run empty> + GROK_HOME=<real> + GROK_DISABLE_AUTOUPDATER=1) is mandatory on EVERY launch — compat kill-switches do not stop hook execution. tool_completed.duration_ms reads 0 for slow tools — never grade timing off it.',
        status: 'documented; shim enforced in lib/grok_acp.js (refuses to launch bare)',
      },
    ],
    replayModes: ['both', 'transcript-only'],
    note: 'Historical Campaign B child completion uses the updates.jsonl subagent_finished record. Grok 1.0.62 also exposes native hooks, independently observed in the 2026-10-20 full-service lane; native child and permission hook events were not exercised. Orchestra retains its tested file/ACP readers. Grok may run Claude compatibility hooks by default; lib/grok_origin.js rejects the attributable Grok payloads before Claude/Cursor ingestion. Done SENTINEL is run-to-run unreliable for the sub-agent/background families (the wake-turn flush can strand it outside the agent-message channel) — those families grade with --timer-done GT; single-turn scenarios keep the sentinel, matched in the updates.jsonl agent-message channel ONLY (the echo trap: the prompt echo also carries it).',
  },
  'agy-app': {
    status: 'supported',
    provider: 'gemini',
    kind: 'ide_agent',
    hookProvider: 'gemini',
    captureMode: 'hooks',
    location: '~/.gemini/antigravity/brain/**/.system_generated/logs/transcript.jsonl',
    extraSources: ['~/.gemini/antigravity/conversations/<conversation>.db (+ .db-wal)'],
    liveOnlySources: [
      'Antigravity app conversation DB: local cancel + permission signals (command gate step_type=21 — awaiting=status=9 + step_payload, granted=permissions blob; file gates step_type=5/8 via status=9; cancel = a logical status-6 step with "context canceled" after the latest USER_INPUT, or (app 2.22, cancel while the agent waits beside a background job) a gen_metadata row whose top-level error field 5 says "context canceled by user"), normalized into the Gemini hook store',
      'Antigravity app language_server.log: local cancel fallback, normalized into the Gemini hook store',
    ],
    // db_status_events = the `agy_db` contract channel (the conversation-DB status poll, sanitized at
    // signal_recording.js sanitizeDbStatusEvent and read back by signal_replay.js as dbStatusEvents);
    // cascade = the `cascade` contract channel (rec.cascade.sub_agents, the sub-agent tree replay's
    // cascade-quiescence and permission attribution read). Both were recorded and replayed but absent
    // from these arrays until FrameworkResiduals T2 — same drift shape as codex `approval_log`.
    recordedChannels: ['hook_events', 'transcript_phases', 'db_status_events', 'cascade'],
    replayChannels: ['hook_events', 'transcript_phases', 'db_status_events', 'cascade'],
    hookCatalog: AGY_HOOK_CATALOG,
    sources: [
      { outcome: 'generating', via: 'hook', detail: 'first agy hook (PreInvocation / PreToolUse / a generating Stop) marks the agent generating (getGeminiActiveGenerationHint) → the run is added to the Orchestra picker (enrichGeminiHookPickerRuns).' },
      { outcome: 'done', via: 'hook', detail: 'agy Stop with terminationReason=NO_TOOL_CALL + fullyIdle (completion_hint). Fallback: agy transcript-idle quiescence after a partial Stop — measured cascade-wide (parent + every sub-agent), and a delegating parent is handled correctly: invoke_subagent is NOT held as an in-flight tool (its spawn PreToolUse has no matching PostToolUse), so it cannot jam the backup; the spawned sub-agents are tracked via cascade quiescence instead.' },
      { outcome: 'permission', via: 'hook', detail: 'agy PreToolUse for a gated tool (run_command / write_to_file / replace_file_content) → permission_pending' },
      {
        outcome: 'permission',
        via: 'db',
        detail:
          'Antigravity app conversation DB rows. Command gates (step_type=21) are detected by status=9 + step_payload while AWAITING — the permissions blob is not written until the gate is answered, so the granted-only blob read misses a held command request; the blob still drives the granted side. File-edit (step_type=5) / file-read (step_type=8) gates use status=9. Live server normalizes all into permission_pending hints (not captured as db rows by the recorder; the signal:session tail reconstructs synthetic hook bodies for replay). SUB-AGENT GATE ATTRIBUTION: a gate raised inside a spawned sub-agent is written to the CHILD conversation\'s DB, so the normalized permission signal carries the child conversationId; Orchestra attributes it to the parent watch through the cascade sub-agent set (getPermissionPendingHintForTracking / getQuestionPendingHintForTracking match a snapshot whose session is a known sub-agent — snapshotMatchesTrackingOrSubAgent), the same subAgentIds discovery the done-path cascade gate uses. The signal:session harness answers such a gate by polling the parent + every INVOKE_SUBAGENT child DB and navigating into the blocked sub-agent conversation before approving (sub-agent-permission / sub-agent-question scenarios)',
      },
      { outcome: 'question', via: 'hook', detail: 'agy PreToolUse for the ask_question tool → question_pending' },
      { outcome: 'cancelled', via: 'hook', detail: 'agy Stop with terminationReason=USER_CANCELED (cancel_hint), or transcript cancellation' },
      {
        outcome: 'cancelled',
        via: 'db',
        detail:
          'Antigravity app conversation DB: a logical status-6 step whose text says "context canceled" (after the latest USER_INPUT; a bare cause counts on its own only on a running execution step, RUN_COMMAND or GENERIC run_command, and not when a later manage_task kill of the conversation names it, "<cid>/task-<idx>", in its GENERIC kill step or in the planner response that issued the call: that is the agent ending its own background job, R10-3/R11-5), or a NEW gen_metadata row whose top-level error field 5 says "context canceled by user" with last_step_index at/after the latest USER_INPUT (app 2.22: a cancel while the agent waits beside a running background job writes no status-6 step, hook or language-server line); one logical cancel when both describe the same generation. Live server normalizes these into cancel hints (not captured as db bytes by the recorder; the signal:session tail reconstructs synthetic hook bodies for replay, and its agy_app_db_snapshot events also carry privacy-safe gen_metadata_rows facts that the converter replays through the same decision; older tails carry steps only)',
      },
      {
        outcome: 'resume',
        via: 'hook',
        detail:
          'after a gate: getGeminiGateResolutionHint (the gate was answered) resumes tracking — the explicit gate-answered signal — else the next agy hook (getGeminiActiveGenerationHint); guarded so it will not fire while the gate is still pending (a mid-gate PostToolUse for a DIFFERENT tool step no longer clears the pending permission — step-precise clear in deriveAgySnapshotFlags — and a WAL byte-scan phantom permission_granted is dropped while the authoritative steps row is still awaiting: filterStaleWalPermissionRequests). DB-derived (step_type=21 / write_to_file) gates resolve via the normalized app-DB hint.',
      },
      {
        outcome: 'resume',
        via: 'hook',
        detail:
          'done→working re-arm: after a DONE clear, a fresh generation START (PreInvocation/PreToolUse — never a trailing Post* wrapper close) under the tracked conversation or one of its known sub-agents re-arms the finished watch to working (applyGeminiHookResume live, on the first copy of a hook by either delivery: a POST, or over SSH the hook-debug poll, which W90 made one deduplicated ingest; the gemini branch in the replay hook loop mirrors it, and replay drops a pre-W90 SSH capture\'s old poll copy of a POSTed hook as the deduplicated server would). Covers a same-thread follow-up turn and a sub-agent resuming after a mid-cascade lull cleared the watch. Needs-input finishes are excluded (their resume is the gate-precise path above). After a USER CANCEL (W25, R9: live ide-canceled-01/-03 and the agy-cli canceled bank slot re-armed only at the follow-up\'s first PreToolUse, +7.5 s / +7.0 s / +3.0 s, and a toolless follow-up never re-armed) the follow-up\'s opening invocation-0 PreInvocation starts the generation and re-arms, but only a genuine header whose initialNumSteps exceeds every step index the conversation already named (agy_step_high_water: genuine invocation headers\' initialNumSteps and tool step indices only, never a Post*-labelled copy of a header, R11-2; raised by a DB-read cancel to the step count that read saw, R11-1): a late or duplicated header of the cancelled turn is refused and leaves the turn cancelled when the store knows the steps it names. It knows them from hooks, or from the step facts of an app\/IDE DB-read cancel, so on those routes a header the hooks never saw (the user stopped a new turn before its header arrived) is refused too. A cancel read only from the agy-cli or app language-server log carries no step facts: there a late header of a turn whose hooks were never seen is accepted (Working until the in-flight cap, then Done inflight-cap, instead of Cancelled). The opening header is not always the user\'s: when the cancel left a background task running, the IDE holds its completion notice until the next send and then first opens an invocation on a SYSTEM_MESSAGE step, before the queued USER_INPUT (live mech/ide-canceled-04: SYSTEM_MESSAGE step 15, USER_INPUT step 29 about 57 s later; the app shares the DB layout). That header also follows every step of the cancelled turn and re-arms (served Working about 1 s after it). A DB-read cancel read only after such an invocation\'s steps reached the DB counts them, so that header is refused (or arrived first and the late cancel closes the turn after it) and the re-arm waits for that invocation\'s first PreToolUse.',
      },
    ],
    knownGaps: [
      {
        id: 'subagent-outlives-parent-false-clear',
        summary:
          'Shares the agy-cli entry: a sub-agent with NO observable signal at clear time (no hooks yet, no readable INVOKE_SUBAGENT row) can still cause an early cascade clear; the done→working re-arm now bounds the error to the quiet window instead of lasting the rest of the cascade.',
        detail:
          'Same gemini watch layer as agy-cli — the cascade gate on every done path, the tree-wide in-flight tool hold, and the fresh-generation done→working re-arm all apply to the app. Residuals: (1) a clear during a genuine long mid-task lull (observed ~120s with no hooks and no in-flight marker) still fires ~6s in; the re-arm then recovers the watch on the cascade\'s next PreInvocation/PreToolUse, so the mis-reported window is bounded by the lull remainder instead of the rest of the run. (2) a child that never declares terminal AT ALL (no fullyIdle payload on any envelope — most never-Stopping children still declare it on some final envelope, which settles them at ~+6s) settles only after the 15s tree grace + 6s quiescence (~21s late clear), graded via the no_child_terminal_signal stipulation. The DB step-status channel (see the agy-cli knownGap) is confirmed on the app (identical status enum; mid-turn all-terminal window observed up to 5.5s — why all-terminal must never settle on its own): a lull that leaves any step non-terminal now holds the watch busy, narrowing residual (1) to lulls whose DB also reads all-terminal. (3) agy orders the invocation-wrapper close (PostInvocation) AFTER the terminal fullyIdle Stop — neutral for false_clear grading and excluded from the re-arm trigger set. STATUS-7 OVER-HOLD (round-2 NEW gap, fixed 2026-07-05): in multi-sub-agent runs the parent emits an undocumented step_type=9/status=7 delegation marker that never resolves to terminal, so the "any non-terminal step holds busy" rule held the watch busy UNBOUNDEDLY after every child finished (parallel-sub-agent / background-sub-agent / robust-sub-agent run-1 never-clears; also the expected shape behind the supervised timeouts). Fixed by splitting BLOCKING non-terminal (2/8/9 — always hold) from the delegation marker, which is NOT held at all (a 30s freshness re-add was removed 2026-07-08 as corpus-proven pure over-hold — same shared gemini store, so this applies to the app too) — see the agy-cli specialCases db-step-status-channel entry and lib/antigravity_db_status.js.',
        candidateFix:
          'See the agy-cli knownGaps entry (same tradeoffs). For the app additionally: surface INVOKE_SUBAGENT children from the app brain transcripts at watch time (localAgySnapshotTranscriptPath already reconstructs the path from the conversation id).',
        status: 'mostly-implemented — cascade gates + in-flight hold + done→working re-arm; lull-window clear and never-Stopping-child latency deferred (maintainer decision pending)',
      },
    ],
    // Unique agy-app signal patterns and how tracking handles them — WORKING behavior, not gaps.
    specialCases: [
      {
        id: 'open-generation-hold',
        summary:
          'Shares the gemini hook store\'s open-generation hold: a genuine open PreInvocation (root or non-exempt sub-agent) holds busy; under hold-v2 (2026-11-07, agy_hold_policy) with no time cap, under the legacy policy for up to 5 minutes from its own start, where source loss mid-generation shows Working up to 5 minutes, then Done as inflight-cap.',
        status: 'implemented W22/W24 2026-10-10 — see the agy-cli specialCases entry of the same id',
        detail: 'Full policy, exemptions, Done basis and residual risks: the agy-cli entry and docs/SignalSessionRunbook/agy-cli.md "Open-generation hold".',
      },
      {
        id: 'wakeup-suspend-false-cancel',
        summary:
          'The app\'s wakeup/scheduling mechanism SUSPENDS the current turn with terminationReason=USER_CANCELED and resumes ~0.1–0.5s later — handled by a cancel-confirmation window so the suspend never surfaces as a terminal cancel. (Load-correlated shape: 0/4 solo, 2/2 under concurrent load.) The app\'s OTHER wait shape — the in-turn wait — never ends the turn at all: the sleeping/background command is a live blocking status-2 DB step and the busy-hold covers the whole gap.',
        status: 'fixed 2026-07-06; replay-validated — the round-2 false-cancel recording (agy-app background-checkin 00-31-08-827Z) now grades outcome=done Δ−488ms, and the canceled bank baselines still pass (cancel Δ+2.1s/+2.3s, inside the 5s warn / 10s fail budget)',
        detail:
          'Two-part fix, both provider-wide (gemini store, so agy-cli inherits it): (1) CANCEL CONFIRMATION WINDOW — a USER_CANCELED Stop is surfaced as a cancel only after it survives AGY_CANCEL_CONFIRM_MS (1.5s) without a fresh generation start under the same conversation (getCancelHintForTracking defers; the server push path applies the same age gate, so cancels resolve via the watch poller ~1.5–3.5s after the Stop). The suspend\'s self-resume clears cancel_hint inside the window, so the false cancel never exists; a real user cancel has no instant self-resume and just gains ~1.5s of report latency. (2) CANCELLED→WORKING RE-ARM — recordWatchFinished now RETAINS completed_watch_tracking on a cancelled clear (marked clear_cancelled; resumeWatchTracking strips the marker), so a cancel that does latch (a resume slower than the window, or a user resuming a cancelled thread) re-arms on the next fresh generation instead of being unreachable. HARNESS parity: the recorder cancel-watches apply the same terminal-confirmation idea (agy-app WAL detector dismisses a hint followed by WAL growth; agy-cli log detector dismisses a cancel line followed by log growth) so an intentional mid-run task stop or wakeup suspend no longer SKIPs a live run.',
      },
      {
        id: 'supervised-server-expected-hold',
        summary:
          'HOLD POLICY hold-v2 (2026-11-07; AGY_HOLD_POLICY, recordings stamped agy_hold_policy, graded by expected_hold_registry agy_stop_hold_v2): a supervised background server still running once the watched turn has stopped holds AGY_STOP_HOLD_MS (15s) from that Stop, then Done beside the background census; a sub-agent holds with no cap. LEGACY (recordings captured before hold-v2): a supervised background server (never exits) leaves a persistent blocking status-2 step → the DB busy-hold keeps "working" until the 5-min blocking backstop (30min→5min 2026-07-08; counted from the later of the vector\'s last change and the last permission clear since W64); single-agent AND through sub-agents (a CHILD\'s status-2 holds the parent via the cascade union gate). Expected-hold scenario shape — classify, do not re-file.',
        status: 'hold-v2: the 15s stop hold, then Done beside the census; legacy: by design (SAFE side of DB rule 1), bounded by the shared blocking backstop (30min 2026-07-06 → 5min 2026-07-08) — see the agy-cli specialCases db-step-status-channel entry for the rules',
        detail:
          'App-specific wrinkles: the supervisor RE-LAUNCHES a killed supervised server while the conversation stays open (whack-a-mole for cleanup — kill the supervisor/conversation, not just the port), and the fullyIdle Stop is NOT emitted while the supervised task lives, so only the quiescence backup or the backstop can ever clear. Scenario consequence: background-task-supervised/-3 and background-sub-agent-supervised time out at the lab\'s idle-wait ("did not go idle in time") whenever the server genuinely binds — the port-ledger fix made this deterministic; pre-ledger "passes" were maskings (squatted port → server died instantly → no status-2). status-7 (the delegation marker) plays no role in this shape — the hold is the children\'s/own status-2.',
      },
      {
        id: 'duplicate-terminal-stops-ordering',
        summary:
          'The app emits DUPLICATE terminal Stops (~45–300ms apart) and orders the invocation-wrapper PostInvocation close AFTER the terminal fullyIdle Stop — consumers must treat a trailing Post* close as neutral and never re-arm or re-complete on the duplicate.',
        status: 'by design (app hook ordering); encoded in false_clear NEUTRAL_EVENTS + the re-arm trigger set (fresh generation starts only, never trailing Post* wrappers)',
        detail:
          'This ordering is why the done→working re-arm is hook-driven off a FRESH generation start (PreInvocation/PreToolUse) rather than structural at the done, and why replay mirrors that exactly. A consumer that re-armed on the trailing PostInvocation would flicker every single turn; one that re-completed on the duplicate Stop would double-stamp done.',
      },
    ],
    replayModes: ['both', 'hooks-only', 'transcript-only'],
    note:
      'Orchestra watch_tracking.provider is `gemini` (same as agy-cli). Antigravity app (Electron): real agy hooks (PreInvocation / PostInvocation / PreToolUse / PostToolUse / Stop) plus live-only app DB/WAL and language_server.log signals normalized into the gemini hook store. Transcript fns are fallbacks. DB-derived permission/cancel never reach the HTTP raw tap — the signal:session tail re-derives them for replay. HOOK ORDERING NOTE: the app emits DUPLICATE terminal Stops (~45-300ms apart) and orders the invocation-wrapper PostInvocation close AFTER the terminal fullyIdle Stop — consumers must treat a trailing Post* close as neutral (false_clear NEUTRAL_EVENTS) and must not re-arm or re-complete on the duplicate (the replay re-arms hook-driven on the follow-up\'s fresh generation, not structurally at the done, for exactly this reason).',
  },
  'agy-cli': {
    status: 'supported',
    provider: 'gemini',
    kind: 'ide_agent',
    hookProvider: 'gemini',
    captureMode: 'hooks',
    location: '~/.gemini/antigravity-cli/brain/**/.system_generated/logs/transcript.jsonl',
    // extraSources entries are consumed VERBATIM as `path_pattern` by
    // scripts/signal_pack_seed.js (`path_pattern: String(sourcePath)`), and drift matches that
    // field as a path glob. A description here becomes a pattern that can never match, so the
    // entry reports `vanished` on every recheck forever while the same file is rediscovered as
    // `new` in the same report — found live on agy-cli by ClaudeCampaign3 T4/T5. Keep these as
    // BARE PATHS; the prose belongs in a comment like this one.
    extraSources: [
      // agy hooks written to disk
      '~/.gemini/antigravity-cli/scratch/hook-debug.log',
      // Antigravity CLI logs (cancel markers + the permission gate lines)
      '~/.gemini/antigravity-cli/log/cli-*.log',
    ],
    liveOnlySources: [
      'Antigravity CLI logs: local cancel markers, normalized into the Gemini hook store (the permission gate lines in the same logs are now a recorded channel — see sources/recordedChannels)',
    ],
    // db_status_events / cascade: see the agy-app entry above — the `agy_db` and `cascade` contract
    // channels, recorded and replayed on this surface too, added by FrameworkResiduals T2.
    recordedChannels: [
      'hook_events (incl. cli-*.log gate lines as the permission channel: agy_cli_log_permission_channel)',
      'transcript_phases',
      'db_status_events',
      'cascade',
    ],
    replayChannels: ['hook_events', 'transcript_phases', 'db_status_events', 'cascade'],
    hookCatalog: AGY_HOOK_CATALOG,
    sources: [
      { outcome: 'generating', via: 'hook', detail: 'first agy hook (PreInvocation / PreToolUse / a generating Stop) marks the agent generating (getGeminiActiveGenerationHint) → the run is added to the Orchestra picker (enrichGeminiHookPickerRuns).' },
      { outcome: 'done', via: 'hook', detail: 'agy Stop with terminationReason=NO_TOOL_CALL + fullyIdle (completion_hint), gated on cascade quiescence: while any known sub-agent conversation is active/recently-active (cascadeHasRecentActivity), the parent\'s terminal Stop does NOT clear the watch — the cascade must settle first. Fallback: agy transcript-idle quiescence after a partial Stop — measured cascade-wide (parent + every sub-agent), and a delegating parent is handled correctly: invoke_subagent is NOT held as an in-flight tool (its spawn PreToolUse has no matching PostToolUse), so it cannot jam the backup; the spawned sub-agents are tracked via cascade quiescence instead.' },
      { outcome: 'permission', via: 'hook', detail: 'agy PreToolUse for a gated tool (run_command / write_to_file / replace_file_content) → permission_pending' },
      {
        outcome: 'permission',
        via: 'log',
        detail:
          'cli-*.log "Surfacing tool confirmation: … at step N" gate line (grant: "Responding … stepIdx=N") → permission_pending, read additively with the PreToolUse hook + the DB poll (readLocal/RemoteAgyCliPermissionSignals). Append-only, repaint-proof, step-indexed, and it covers read_file gates, so it catches a fast-answered gate the DB poll drops (its status=9 row is overwritten with the grant within one poll). PRIMARY source for the signal-bank recording; the DB poll is kept as a cross-check (log ⊇ db) — see note.',
      },
      {
        outcome: 'permission',
        via: 'log',
        detail:
          'DELEGATED sub-agent gate: a child\'s tool permission is NOT logged as "Surfacing tool confirmation" (that path is the parent conversation\'s own tools). It goes through subagent_manager.go — request "addFromDiff: added to queue: <child-conv> step N", grant "TriggerSubagentApprovalFast: sending approval for … (<child-conv>) step N" — carrying the CHILD conversation id (parseCliPermissionSignals tags it subagent:true). The child-scoped permission_pending snapshot routes to the parent watch via the cascade subAgentIds path (getPermissionPendingHintForTracking / getGateResolutionHintForTracking → snapshotMatchesTrackingOrSubAgent), so the parent flips needs-input for every child gate. sub-agent-permission grades the resulting burst as an episode (gateEpisodeMode span coverage) because the terminal GT is a de-duped view of a noisy TUI repaint — see docs/SignalSessionRunbook/SignalTesting.MD Special Run Cases. Child status=9 in its conversation DB corroborates but the log line is primary.',
      },
      { outcome: 'question', via: 'hook', detail: 'agy PreToolUse for the ask_question tool → question_pending' },
      { outcome: 'resume', via: 'hook', detail: 'after a gate: getGeminiGateResolutionHint (the gate was answered) resumes tracking — the explicit gate-answered signal — else the next agy hook (getGeminiActiveGenerationHint); guarded so it will not fire while the gate is still pending.' },
      { outcome: 'cancelled', via: 'hook', detail: 'agy Stop with terminationReason=USER_CANCELED (cancel_hint), or transcript cancellation' },
    ],
    // Unique agy/gemini signal patterns and how tracking handles them — WORKING behavior, not gaps.
    // (Extracted 2026-07-06 from the subagent-outlives-parent-false-clear knownGap so behavior docs
    // don't read as open gaps; that knownGap keeps only the genuinely open residuals.)
    specialCases: [
      {
        id: 'open-generation-hold',
        summary:
          'Provider-wide (gemini hook store; agy-cli, agy-app, agy-plugin, agy-ide; under hold-v2 no time cap applies, the 5-minute bound below is the legacy policy): an OPEN model generation (a genuine PreInvocation — integer invocationNum, no Stop or tool body — not yet closed by PreToolUse, a same-or-newer PostInvocation, any Stop or a confirmed cancel) holds the conversation busy, bounded by 5 minutes (DEFAULT_INFLIGHT_MAX_MS) from that generation\'s own start.',
        status: 'implemented W22 (watched root) and W24 (sub-agents; PreInvocation-labelled Stop/tool bodies) 2026-10-10; every AGY bank recording replays unchanged',
        detail:
          'While the model thinks Antigravity emits no hook and writes no step row, so the 15s working grace and the step DB cannot see it (IDE 2.5.5 mech/ide-background-wakeup-01: a 30.1s post-wake-up generation served a premature Done under the partial-Stop quiet window). The root is always held; a sub-agent is held too, EXCEPT a generation it opened after its latest tool call was send_message (its report to the parent: recorded agy-cli children end on that never-closing PreInvocation, basic-sub-agent/06-21-pretooluse-done and sequential-sub-agent/05-18-r2), which keeps the envelope grace. A PreInvocation-labelled tool body neither opens nor closes a generation (R10-1: it is a mislabelled copy of the tool\'s PostToolUse, which closes nothing; in 5 of 9 recorded IDE schedule wake-ups it lands 94-313 ms after the genuine post-wake-up header, and closing on it served Done 17.85 s early on a 30 s longer think); a PreInvocation-labelled NO_TOOL_CALL/fullyIdle:false body is a partial Stop (isAgyPartialIdleMarker), mirroring the fullyIdle:true terminal marker. Done basis: an open root or held child generation at the decision is inflight-cap, an open exempt child generation younger than the cap is idle-quiescence-hook-only, never an idle basis; only a child generation of the parent\'s current turn counts (R10-2: a child that ended turn 1 on its never-closing PreInvocation labelled turn 2\'s Done 8 minutes later): an exempt one opened at or after the watch\'s link/re-arm instant (the generation whose own header re-armed the watch included) and the parent\'s last fully-idle Stop; a held one whose cap expiry (open + cap) is after the turn start, the latest of the link/re-arm instant, the parent\'s last fully-idle Stop and its first fresh generation after that Stop (R11-4: a held child generation that re-armed a cleared watch was dropped and its capped Done read idle-quiescence-db-verified). SOURCE LOSS: the hold rests on hooks — the app/IDE quitting or a killed hook process mid-generation leaves no close, so after a partial Stop the watch shows Working for up to 5 minutes from the generation start, then Done as inflight-cap. Residual: an exempt child that keeps thinking silently after send_message can still let the parent be served Done early (basis idle-quiescence-hook-only); a generation thinking longer than 5 minutes is served Done at the cap and re-arms on its next Pre* hook. Code: isAgyGenerationStart / isAgyPartialIdleMarker / conversationBusyUntil (lib/gemini_hook_store.js), agySnapshotQuietPartialStop (lib/gemini_tracker.js).',
      },
      {
        id: 'db-step-status-channel',
        summary:
          'Each conversation\'s own SQLite DB (steps.status — written by the agy process, independent of hook delivery) refines cascade busy/settle on every done path via THREE SAFE RULES; an all-terminal vector is deliberately NOT a done signal. Blocking status-2/8/9 = real work → hold; status-7 delegation marker does NOT hold at all (its 30s freshness re-add was removed 2026-07-08 — corpus-proven pure over-hold); the blocking hold is bounded by a 5-min backstop (30min 2026-07-06 → 5min 2026-07-08).',
        status: 'implemented (lib/antigravity_db_status.js); confirmed identical status enum on agy-app',
        detail:
          'Measured semantics: 3=terminal, 8=streaming, 2=tool executing, 9=awaiting user, 7=sub-agent-delegation/background-spawn marker on step_type=9 parent steps. THE THREE RULES: (1) any BLOCKING non-terminal step (2/8/9) holds the conversation busy-until-now (positively bridging hook-silent tool gaps, no grace guessing); a status-7 DELEGATION marker does NOT hold at all — it routinely never resolves to terminal even after every child finishes, so treating it as blocking held watches busy UNBOUNDEDLY (agy-app round-2 never-clear gap; fixed 2026-07-05 by splitting it out of the blocking set via blockingNonTerminalCount). A follow-on 30s FRESHNESS re-add (AGY_DB_DELEGATION_STALE_MS, "keep holding a fresh marker to cover spawn→child-discovery") was REMOVED 2026-07-08: across the full agy-cli + agy-app run corpus a status-7 marker was NEVER the sole holder before a run\'s true completion — its only load-bearing moments were AFTER done, over-holding the clear by up to 30s (custom / robust-sub-agent / permission runs; e.g. 2026-07-08T11-40 custom cleared +30s). The spawn→child-discovery window it guarded is already held by the parent\'s own working grace (it emits the invoke_subagent PreToolUse and keeps writing while it delegates) + any blocking step + the children once discovered; removal clears those runs at the +15s working-grace tail instead of +30s, with no false clear introduced anywhere in the corpus. The blocking-step hold shares the inflightMaxMs backstop (30min 2026-07-06 → 5min 2026-07-08): a blocking vector UNCHANGED for ≥inflightMaxMs stops holding and normal working/grace accounting settles — parent or child alike; a vector that keeps changing (real progressing work) holds indefinitely. PERMISSION CLEARS MOVE BOTH CLOCKS LATER (W64, review R36-4; every AGY route — agy-cli, agy-app, agy-plugin, agy-ide): the stuck-step backstop counts from the later of the vector\'s last change and the conversation\'s last permission clear (permission_resolved_at — any close kind, a cancel\'s included, and any PostToolUse reporting agy_permission_pending false), and a prompt that clears while a tool is in flight restarts that tool\'s in-flight clock (top-level and IDE browser gates alike; approved, denied and the readers\' cancelled/superseded/ended/terminal_without_approval closes; only a clear under a cancel hint leaves it). Both can only delay a release, never serve Done sooner: an IDE browser sub-agent blocked on a site prompt shows no step change, so without them a prompt held past 5 minutes left the resumed sub-agent with expired holds. Bank re-serve: 0 changed decisions. The 30min→5min re-tune is a FLAT-cap maintainer decision (2026-07-08): agy has no stated-intent channel (no claude TodoWrite equivalent) and the two indistinguishable shapes — a long foreground tool the agent is waiting on vs a done turn that left a supervised server running — are byte-identical at the Stop (same fullyIdle:false NO_TOOL_CALL Stop, same frozen status-2, no task list on the agy Stop; the eternal-task-vs-waiter wall). Backtest over the full agy-cli bank+lab archive (121 recordings with the DB channel, 94 with legitimate frozen status-2 windows): the longest LEGIT in-flight freeze was 4.0min (all multi-minute freezes were the `custom` long-build family; p99=50s, non-custom < 47s), so 5min false-cleared 0/94 legit runs while cutting the abandoned-server over-hold 6× (30min→5min). TRADE-OFF: a foreground tool that outlives the cap clears to done at the cap and RE-ARMS to working when it returns (done_detection recoverable flicker, "warned never a failure") — a premature-done flicker traded for faster abandoned-server clears; a >5min foreground build/test/deep-research is the case that flickers. REJECTED alternatives are the same as the original wall — do NOT retry command/server-name sniffing or prose-sniffing the last planner message (agy-cli findings §8.1). Env-tunable via AGY_INFLIGHT_MAX_MS. (2) all-terminal stable past the tree grace releases a stale IN-FLIGHT tool marker only — the lost-PostToolUse cap (same inflightMaxMs) — never undercutting working/grace accounting (a status-7 marker counts as effectively-terminal here — it never holds — else it would block the release forever). (3) a fullyIdle terminal declaration settles the conversation AT its own timestamp — the invocation-wrapper close agy emits AFTER the terminal Stop (PostInvocation/PostToolUse, generating=true) is neutral bracket noise and must NOT re-open the 15s working grace. DB-INDEPENDENT since 2026-07-08 (was gated on the DB co-reading all-terminal within ±3s): a GENUINE resume is a fresh Pre* generation (agy_last_fresh_generation_at > fullyIdleMs) which BOTH fails this guard AND re-arms the watch done→working, and across the agy-cli+agy-app cascade corpus a root fullyIdle was never followed by a genuine resume (0/50); a present DB co-reading all-terminal still corroborates (pins the settle no earlier than its last change). This is what lets DB-less / degraded hosts trust the terminal Stop, cutting the trailing-wrapper +15–20s over-hold the DB-gated rule could not on those hosts (via agy_last_fresh_generation_at — set only on a real Pre* work start, distinct from agy_last_hook_activity_at which the trailing wrapper also bumps). REJECTED — do NOT retry: settle-at-last-DB-write (all-terminal as a done signal) — the model\'s between-step thinking gap leaves the vector all-terminal ~2.5s on fast CLI turns, 5.5s on the app, unbounded on slow turns; it FALSE-CLEARED live runs by −39s/−79s. Live server reads the DBs directly (cached, mtime-gated); replay reads the recording\'s captured db_status_events shifted onto the virtual clock — same tracker contract; recordings without the channel keep the pre-fix behavior. DEGRADATION: hosts without DB access (older captures) fall back to pure hook inference — the ~21s no-terminal-child backup window + the in-flight cap.',
      },
      {
        id: 'supervised-server-expected-hold',
        summary:
          'HOLD POLICY hold-v2 (2026-11-07; AGY_HOLD_POLICY, recordings stamped agy_hold_policy, graded by expected_hold_registry agy_stop_hold_v2): a supervised background server still running once the watched turn has stopped holds AGY_STOP_HOLD_MS (15s) from that Stop, then Done beside the background census; a sub-agent holds with no cap. LEGACY (recordings captured before hold-v2): a supervised background server (never exits) leaves a persistent blocking status-2 step → the DB busy-hold keeps "working" until the 5-min blocking backstop (30min→5min 2026-07-08; counted from the later of the vector\'s last change and the last permission clear since W64); single-agent AND through sub-agents (a CHILD\'s status-2 holds the parent via the cascade union gate). Expected-hold scenario shape — classify, do not re-file.',
        status: 'hold-v2: the 15s stop hold, then Done beside the census; legacy: by design (the SAFE side of DB rule 1), bounded by the blocking backstop (30min 2026-07-06 → 5min 2026-07-08); reproduced deterministically in the 2026-07-05/06 background sweeps once the port ledger guaranteed the server binds',
        detail:
          'A silent long-running tool and a never-exiting supervised server are indistinguishable in the DB — status-2 IS real work as far as the DB can say (unlike status-7, a marker that is never real work). Holding is deliberate: the risk of a false clear (mis-reporting a working agent as done) outweighs a bounded over-hold. Pre-fix the DB hold was uncapped — an eternal supervised server held FOREVER in production (only the hook-side in-flight path had the cap). Scenario consequence: background-task-supervised/-3 and background-sub-agent-supervised held "working" past the lab idle-wait ("did not go idle in time") whenever the server genuinely binds — historically bounded at 30min, far past the 10-min lab window; not promotable. The 2026-07-08 30min→5min re-tune (inflightMaxMs) now clears these at ~5min, inside a 10-min lab window, so their idle-wait outcome and promotability MUST be re-validated (the abandoned server clears at the cap, then re-arms only if the agent actually resumes — which it does not in these scenarios, so no flicker here). Pre-ledger "passes" were maskings (squatted 8765 → instant bind failure → no status-2). Do NOT "fix" with a DB-quiet settle — that is exactly the rejected settle-at-last-DB-write rule (see db-step-status-channel).',
      },
      {
        id: 'cascade-terminal-settle',
        summary:
          'The terminal fullyIdle=true + NO_TOOL_CALL payload can arrive on ANY envelope (Stop, PreToolUse, PostToolUse, PostInvocation, PreInvocation) — normalized to a Stop at ingest, so a "never-Stopping" child that declares completion on a no-op bracket still settles immediately.',
        status: 'implemented (isAgyTerminalIdleMarker); zero mid-run counterexamples across 143 stored recordings',
        detail:
          'Most "never-Stopping" children still declare completion somewhere: the terminal payload rides whatever envelope closes their run — one live child\'s ONLY declaration was a no-op terminal PreInvocation bracket. Mid-run envelopes never carry the payload, so ingest-time normalization is safe. Effect: the cascade clears at parent-Stop + quiescence (~+6s) instead of the ~+21s no-terminal-child backup window. Children that truly never declare terminal on any envelope keep the honest ~21s window, graded via the evidence-gated no_child_terminal_signal stipulation.',
      },
      {
        id: 'wakeup-suspend-false-cancel',
        summary:
          'Provider-wide (gemini store): the wakeup/scheduling suspend (turn ends terminationReason=USER_CANCELED, self-resumes ~0.1–0.5s later) is absorbed by the cancel-confirmation window + cancelled→working re-arm — see the agy-app specialCases entry of the same id for the full mechanics; agy-cli inherits both parts, and its recorder cancel-watch applies the same terminal-confirmation idea (a cancel log line followed by log growth is dismissed).',
        status: 'fixed 2026-07-06 provider-wide',
        detail:
          'agy-cli wakeup runs observed so far wait IN-TURN (the sleeping command is a blocking status-2 step; the DB busy-hold covers the gap), so the suspend shape is rarer here than on the app — but the confirmation window applies identically if it fires.',
      },
    ],
    knownGaps: [
      {
        id: 'subagent-outlives-parent-false-clear',
        summary:
          'A sub-agent whose FIRST hook arrives only after the parent\'s terminal Stop causes a FALSE CLEAR: at the moment of the parent Stop the cascade looks quiet, so the watch clears while the child is (about to be) working. All OBSERVED false clears are closed; the open residuals are the NO-SIGNAL child (invisible until discovered) and DB-unreadable environments.',
        detail:
          'The closed part: every gemini done path — the PRIMARY parent terminal Stop (getGeminiCompletionHint), the idle-quiescence backup, and the transcript-done channel — is gated on cascadeHasRecentActivity (buildGeminiPollerDeps), so a parent Stop while a known sub-agent is active/recently-active does NOT clear. A sub-agent whose latest tool call has not returned (unmatched PreToolUse — a blocking sleep/build/test emits no hooks while it runs, even across the child\'s own partial Stop) counts as BUSY until its PostToolUse lands (conversationBusyUntil in-flight hold, capped at DEFAULT_INFLIGHT_MAX_MS), the same deferral the parent\'s idle backup always had. Verified on the sub-agent-parent-early-done captures: (a) parent partial Stop @8.5s, child partial Stop @31s with an in-flight tool silent until @49.7s, cascade truly quiet @92s — clears @98s instead of the old @14.5s false clear; (b) parent partial Stop @12.3s, child works to @94.9s and NEVER emits a Stop — clears @116.8s, no false clear. The behavior rules that back this live in specialCases: db-step-status-channel (busy hold / in-flight release / terminal-trusted settle (fullyIdle, DB-independent)) and cascade-terminal-settle (any-envelope terminal marker). ' +
          'OPEN RESIDUALS: (1) NO-SIGNAL child — no hooks emitted yet AND no readable INVOKE_SUBAGENT row at clear time (delayed first hook): a child not yet discovered as a cascade member is invisible, so the parent can idle-clear in the gap. Live manifestation: the background-sub-agent-robust Phase A→B gap false-clear (intermittent, timing-gated — reproduced 1/2 in the 2026-07-06 sweep: a long inter-phase lull false-cleared −38.9s; tight pacing passed clean). The DB channel narrows this (the child\'s DB appears at spawn) but discovery must still happen first. This is the gemini analogue of codex\'s subagent-outlives-parent-false-clear. (2) DB-unreadable environments (older captures) fall back to pure hook inference — the ~21s no-terminal-child backup window (graded via the no_child_terminal_signal stipulation) and the in-flight cap. Hook-only release heuristics for the lost-Post shape were tried and REJECTED against captures: a later-step PostToolUse or a newer PreInvocation both false-cleared real runs (agy completes steps and opens invocations out of order across a still-running blocking tool).',
        candidateFix:
          'For the NO-SIGNAL child: tighten cascade child-discovery so a parent about to spawn a new batch doesn\'t idle-tick-clear in the inter-phase gap (hold the clear for a settle window after the parent Stop whenever the parent transcript lists sub-agent conversations never observed to Stop). Rejected variants: treating a child\'s completed send_message as settling (an interim/progress send_message from a still-working child would re-introduce a false clear — the worse failure mode). TRADEOFF (why deferred): each shortcut either risks a smaller false clear or adds its window to every delegating run whose children DID finish first — the same latency-vs-false-clear tradeoff codex deferred on.',
        status: 'mostly closed (cascade gate + in-flight hold + DB channel + terminal-settle, see specialCases); OPEN: the NO-SIGNAL child Phase A→B false-clear (intermittent, robust-scenario shape) and DB-unreadable degradation',
      },
    ],
    replayModes: ['both', 'hooks-only', 'transcript-only'],
    note:
      'Orchestra watch_tracking.provider is `gemini` (same as agy-app). Antigravity CLI: headless agy hooks written to hook-debug.log and POSTed to Orchestra; CLI log markers for cancel. Permission gates are read from the cli-*.log "Surfacing tool confirmation: … at step N" lines (readLocal/RemoteAgyCliPermissionSignals) — the robust, step-indexed source that is the recorder\'s permission channel (agy_cli_log_permission_channel) and is read additively in the live server alongside the PreToolUse hook + the DB poll. The DB poll (readLocal/RemoteAgyCliDbPermissionSignals) is lossy (its status=9 row is overwritten with the grant within one poll, dropping a fast-answered gate) and noisy (WAL+row phantom duplicates), so it is NOT fed into the recording — it is kept only as a cross-check that the signal:session asserts the log line never regresses below (log ⊇ db). A DELEGATED sub-agent\'s gates use a DIFFERENT log format (subagent_manager.go "added to queue" / "sending approval for … (<child>)", NOT "Surfacing tool confirmation") and carry the child conversation id; the reader parses both and the child gate routes to the parent watch via cascade subAgentIds (see the sub-agent permission source above). No app conversation DB. signal-bank recordings still use provider `gemini` in metadata.',
  },
  claude_cloud_cowork: {
    status: 'supported', provider: 'claude_cloud_cowork', kind: 'ide_agent',
    hookProvider: null, captureMode: 'snapshot',
    location: 'Claude.app accessibility tree, exact cloud cse session; scripts/claude_cloud_cowork_observer.js',
    extraSources: [], liveOnlySources: [],
    sources: [
      { outcome: 'working/done', via: 'ax_lifecycle', detail: 'Native active and terminal accessibility observations bound to the cloud session and turn; missing observation stays unknown.' },
      { outcome: 'needs input/continue', via: 'ax_lifecycle', detail: 'An exact native question card pauses one numbered turn. The independent CUA answer joins its request ID; virtualized post-answer frames create no lifecycle edge before the same-turn terminal.' },
      { outcome: 'single child card', via: 'ax_lifecycle', detail: 'A unique named child card in the exact current streaming message is observed incomplete, then explicitly Done while the parent stays Working; the numbered parent terminal follows. Identity is a local title digest, not a provider child ID.' },
    ],
    recordedChannels: ['ax_lifecycle'], replayChannels: ['ax_lifecycle'], replayModes: ['both'],
    note: 'Capture-only: ordinary, same-cse follow-up, one simple parent question and one scoped single-child card lifecycle are banked. Cancellation/rearm is an accepted signal gap. No served feed, tool span, provider child ID or other child mechanism follows from these slots.'
  },
  claude_cowork_browser: {
    status: 'supported', provider: 'claude_cowork_browser', kind: 'browser_chat',
    hookProvider: null, captureMode: 'snapshot',
    location: 'server.js /api/browser-chats/cowork-events + native-source-log',
    extraSources: [], liveOnlySources: [],
    sources: [{ outcome: 'working/done', via: 'claude_web_events', detail: 'Native Cowork session event envelopes reduced by the production browser Cowork store.' }],
    recordedChannels: ['claude_web_events'], replayChannels: ['claude_web_events'], replayModes: ['both'],
    note: 'Offline wired; remains uncovered until actual promoted receipts.'
  },
  'browser-chatgpt': {
    status: 'supported',
    provider: 'browser-chatgpt',
    kind: 'browser_chat',
    hookProvider: null,
    captureMode: 'snapshot',
    location: 'extensions/chat-watch + /api/browser-chats/*',
    extraSources: [
      'content-script DOM snapshots',
      'chrome.webRequest backend-api/conversation* completion/error (activity + DR backstop clock; NOT the standard-turn clear)',
      'chrome.webRequest backend-api/stop_conversation request start (cancel)',
      'main-world stream-body sniffer: SSE stream_handoff/resume_conversation_token carries conversation_id (S1) + [DONE] (S3) + handoff flag + body_ms',
      'main-world WebSocket/EventSource sniffer (realtime handoff channels; structural-only for the heartbeat)',
      'main-world WebSocket turnstream text extraction: conversation-turn-stream/stream-item encoded_item unwrapped → assistant note text (parts/0 appends + abbreviated bare-v continuation [the writing-block BODY] + role-gated snapshots; :::writing{...} directive stripped for display) → /stream-body (S2 — display-only, body opt-in)',
      'main-world call_mcp RESPONSE tee (deep research): widget-variant ecosystem/call_mcp _meta.deep_research_widget_messages[].metadata.reasoning_title (narration) + _meta.source_searches[].url (sources) → evolving DR note → /stream-body (S6 — display-only, body opt-in; READ-ONLY on the response, never touches the request-timing DR backstop)',
      'debug probe logs for request lifecycle',
    ],
    liveOnlySources: [],
    recordedChannels: ['browser_chat_events', 'probe_logs', 'extra_signals', 'stream_signals'],
    replayChannels: ['browser_chat_events'],
    hookCatalog: null,
    sources: [
      { outcome: 'generating', via: 'snapshot', detail: 'Stop/activity DOM heuristics → the watch shows working (picker row). DOM generating is also the GT START anchor (first generating snapshot). DEEP RESEARCH (implemented in v0.5.19; DR source statically re-verified unchanged in installed v0.8.3): the DR UI renders in a NESTED cross-origin sandboxed iframe chain (page → connector_openai_deep_research.web-sandbox.oaiusercontent.com shell → inner frame) that the parent content script cannot read into; the in-frame observer (content-dr-frame.js, all_frames + match_origin_as_fallback) reads the phase buttons INSIDE it and relays via window.top.postMessage → content-chatgpt.js → background (the direct chrome.runtime port never delivers from the opaque-origin frame — live-confirmed). Phases: Start button visible = PENDING (the ~60s countdown auto-starts, so pending reads as working — including hidden); Stop-research button visible = RUNNING (5s heartbeats). Both set deep_research_active + generating on snapshots. The card iframe ELEMENT itself is DIAGNOSTIC ONLY (dr_card_visible): it persists on completed pages, its mount timing is indistinguishable from staged page rendering (loads/reloads/SPA flips all false-armed it — three failed gating attempts), and the report renders into the SAME conversation turn, so no parent-DOM structure can gate it. A 1.5s-debounced legacy chip heuristic covers the opening seconds before the frame boots.' },
      { outcome: 'done', via: 'snapshot', detail: 'STANDARD turn, VISIBLE tab: the DOM completion snapshot is the production done. The /f/conversation webRequest completion is deliberately NOT a clear: ChatGPT’s handoff-shaped turns (2026-07 resumable streaming) end that POST with an early stream [DONE] ~1-2s into a reply that keeps streaming on a channel webRequest cannot see, so clearing on it marked long replies done ~20-28s early.' },
      { outcome: 'done', via: 'stream_body', detail: 'STANDARD turn, HIDDEN tab (frozen DOM): the sniffer’s [DONE] clears via /complete when the body streamed >= 5s (body_ms) — a full body’s end IS the true finish (observed 43.1s vs GT 43.2s backgrounded); a short/handoff body is ambiguous and never clears (at worst the old dead zone, never a wrong early clear). background.js stream-signal handler (d).' },
      { outcome: 'done', via: 'quiescence', detail: 'DEEP RESEARCH: no clean completion request (research is a loop of ecosystem/call_mcp tool calls; the report is written over a channel webRequest cannot see). Done paths, fastest first (implemented in v0.5.19; DR source statically re-verified unchanged in installed v0.8.3): (1) COMPLETED marker — the inner frame’s body flips to “Research completed in Xm · N citations · N searches”; the observer reports it and background completes immediately. Works HIDDEN (the frame mutates off-screen; graded run: done 0.5s from GT, tab never visible). Guarded: only fires for a frame observed RUNNING this session (a finished page shows the marker from first paint and never phase-activates), and a recent Stop CLICK wins. (2) Post-end fast complete — Stop button gone (task_status:ended, the research-ended edge) then the next research-endpoint completion ≥5s later (the report-render burst; foreground). (3) Backstop — /complete after 240s (DR_QUIESCENCE_MS > ~107s mid-research gaps + ~140-180s silent report-writing) of no call_mcp / heartbeat activity; evidence-gated (corroborated by frame/heuristic, or ≥3 events over ≥15s — a lone idle-tab call_mcp burst, ~15min cadence, silently disarms), per-conversation isolated (counters reset on cid change / >60s gaps), freeze-guarded (a frozen/discarded hidden tab’s silence is not quiescence), and cooldown-guarded (a completed conversation cannot re-arm from snapshots for 10min). While armed, a task_status:active in-flight hold blocks ALL DOM clears except failure (the intro turn’s response actions are a false completion for the ENTIRE research — same turn as the report, so no turn arithmetic can release it). CANCEL discrimination: the in-frame observer reports the Stop-research CLICK itself; the ended edge within 30s of a click posts /cancel instead of completing (a stopped research’s trailing drain is otherwise indistinguishable from the render burst — live-confirmed false done). Conversation ids are recovered from the tab URL when the worker restarts mid-research (an entire hidden research once ran end-to-end with every signal muted by empty-cid guards). The recorder GRADES against activity-quiescence (lib/browser_chat_activity, 240s DR window, ws-teardown + isolated-straggler filtered).' },
      { outcome: 'cancelled', via: 'web_request', detail: 'backend-api/stop_conversation request start posts /api/browser-chats/cancel and clears straight back to the blank monitor pill. The following aborted generation request is ignored because the watch is already cleared. GT cancel = the harness cancel_sent (trusted Tab×3 → wait → Enter×2 keystrokes).' },
      { outcome: 'attribution', via: 'stream_body', detail: 'S1: SSE stream_handoff / resume_conversation_token frames carry conversation_id (+ turn_exchange_id) in the response BODY, read by the extension main-world hook (chrome.webRequest cannot read bodies). This is the PRODUCTION attribution key now — it replaces the fragile tab /c/<id> URL + lastConversationId fallback, closing the findings/10 §4 weak spot. S3 [DONE] is also the stream-end done marker fed into the activity-quiescence GT; each signal now carries a handoff flag + body_ms (stream duration) so consumers can tell a full body from an early-ending handoff body. The sniffer also patches WebSocket/EventSource on provider hosts so a handoff turn’s realtime channel is observable. Gated behind the privacy toggle; structural fields only.' },
      { outcome: 'display', via: 'stream_body', status: 'candidate — display-only live-feed note text; body opt-in; NOT a grading/attribution/clear input; awaits the UI-wired promotion decision', detail: 'S2: the assistant MESSAGE TEXT streamed over the 2026-07 realtime WS. The reply arrives as array-wrapped conversation-turn-stream / stream-item frames that TUNNEL the classic SSE wire string inside encoded_item; the main-world sniffer unwraps the envelope and extracts the assistant answer from (a) /message/content/parts/0 APPEND deltas (plain inline answers + the writing-block intro & :::writing{...} directive opener), (b) the ABBREVIATED bare-v continuation frames that follow — {"v":"<chunk>"} with no p/o/c/type (delta_encoding v1 same-target append shorthand): the writing-block BODY streams as ~100 of these and Lane 3 captures them (gated on a preceding parts/0 append; channel-bearing/object-v frames excluded), the fix for the body never growing in-flight, and (c) assistant-authored content_type:text message SNAPSHOTS re-admitted ROLE-gated as a monotonic backstop (author.role==="user"/"system" + the input_message echo + model_editable_context/reasoning_recap excluded, closing the round-1 prompt leak). Accumulates per turn_id monotonically and posts /api/browser-chats/stream-body — an evolving note every ~1.5s (STREAM_BODY_EMIT_MS) and final on message_stream_complete ONLY (end_turn:true is a per-MESSAGE end that fired a premature stop on the writing-block intro; the DOM final-strip backstops a same-turn final). TRANSPORT CONFIRMED (live 2026-07-17, extension WS frame-dump): the whole document rides this WS parts-append stream — textdocs is NOT the body channel (the turn-end /textdocs GET returns []), so no separate tee is needed. The :::writing{variant="document" id="…"} … :::  directive fence is stripped for DISPLAY at the emit boundary (sanitizeWritingBlockText) keeping the inner document; the accumulator stays RAW. The DOM final-strip additionally removes the writing-block "Edit" toolbar chrome (content-chatgpt.js). DISPLAY-ONLY: it lights the live-feed evolving note (browser_stream_adapter) and is NOT a done/attribution/clear input — the standard-turn done still rides the DOM snapshot + S1/S3 + activity-quiescence, unaffected. Gated behind the body-streaming opt-in (streamBodyEnabled); the structural stream_delta heartbeat is UNCHANGED and still fires when this is OFF. CANDIDATE/extra until the UI-wired promotion decision (mirror of the browser-claude/§3.3 SSE text path — display-only, never promoted to a graded signal).' },
      { outcome: 'display', via: 'stream_body', status: 'candidate — display-only DR live-feed note text; body opt-in; NOT a grading/attribution/clear input; READ-ONLY on the call_mcp response, does not affect DR done-detection', detail: 'S6 (deep research): the DR ACTIVITY narration + SOURCES streamed inside the WIDGET-variant ecosystem/call_mcp RESPONSE body — the ONLY page-visible source of DR narration (the research phase does NOT ride the realtime WS the extension dumps; it uses a separate per-widget socket, and the fetch /prepare + f/conversation bodies carry no narration). The main-world fetch/XHR sniffer tees the call_mcp response (behind the body opt-in, READ-ONLY), discriminates the widget variant (`deep_research_widget_messages in _meta`; the websocket-reg variant with _meta.websocket_url carries no narration and is ignored), and builds ONE evolving note: narration lines = metadata.reasoning_title of the recipient:"all" / channel:null messages (channel:"analysis" detail rows skipped), sources = source_searches[].url. Responses are CUMULATIVE and exceed 300KB late-run, so it tracks last-seen counts per MAIN conversation id and appends ONLY-NEW elements (narration consecutive-deduped, sources url-deduped), posting /api/browser-chats/stream-body only when the note text changed (turn_id "dr" so it is its own evolving live-feed turn; final:false throughout). Attribution is the tab MAIN conversation (/c/<id>), NOT the research async_task_conversation_id, so the note binds to the watch. DISPLAY-ONLY: it does NOT feed done/attribution/clear — DR done still comes from the request-timing frame observer + post-end fast-complete + 240s call_mcp quiescence backstop (background.js noteChatgptResearchActivity), which this tee NEVER touches (chrome.webRequest cannot read bodies; no shared state; no added request delay). Gated behind the body-streaming opt-in (streamBodyEnabled). CANDIDATE/extra until the UI-wired promotion decision (mirror of S2 / the browser-claude §3.3 SSE-text path — display-only, never promoted to a graded signal).' },
      { outcome: 'done', via: 'snapshot', detail: 'DOM completion_signal/failure landmark — the production DR finish (and the standard-turn done above), but DIAGNOSTIC for grading (dom_done_ms in calibration). DOM is not the GT done clock and is stale-misleading backgrounded (kept reporting generating:true 15s past a real finish); failure collapses into done.' },
    ],
    replayModes: ['events'],
    note: 'watch_tracking.provider remains chatgpt; the bank surface browser-chatgpt distinguishes browser chat from Codex. Scenarios: happy-path, happy-path-long, writing-block (canvas/textdoc — an explicit essay that routes into a writing block; exercises the in-flight body capture + DOM strip; grades like happy-path), happy-path-again (multi-turn done→working), happy-path-parallel (two same-provider tabs), deep-research, deep-research-simple, canceled. GROUND TRUTH (2026-06 rewrite; filters 2026-07-03): GT done is **activity quiescence** — the last meaningful provider activity (telemetry-filtered network requests + spoofer stream-body markers) after which nothing meaningful happens for the quiet window (90s standard, 240s deep research — must exceed the ~107s mid-research gaps and the ~140-180s silent report-writing phase; lib/browser_chat_activity). Two GT filters: realtime:ws socket-close end_of_stream is channel lifecycle (excluded — a >30min tab-scoped socket closing minutes after a turn once dragged GT 407s late), and isolated stragglers (≥120s silence on both sides; idle DR tabs emit lone call_mcp bursts ~15min apart) are dropped. The DOM landmark is kept only as `dom_done_ms` diagnostic, NOT graded (it is circular vs Orchestra and dead on a backgrounded tab); the sentinel line was REMOVED from prompts. GT start = first generating snapshot (approximate); GT cancel = cancel_sent keystroke time. PRODUCTION (the signal under test, 2026-07-02 rework for ChatGPT’s handoff/resumable streaming): STANDARD turn = DOM completion snapshot when visible, sniffer [DONE] with body_ms>=5s → /complete when hidden (the /f/conversation webRequest completion is NOT a clear — handoff turns end it ~1-2s in with an early [DONE]); DEEP RESEARCH (implemented in v0.5.19 — validated live + graded PASS banked 2026-07-03; DR source statically re-verified unchanged in installed v0.8.3) = a three-phase in-frame observer inside the NESTED sandboxed card iframe (pending/Start → running/Stop → completed/“Research completed” marker), relayed via window.top.postMessage through the parent content script (the direct runtime port never delivers from the opaque-origin frame); working spans send→countdown→research (pending auto-starts, so it reads working even hidden); done = completed marker (instant, works hidden) → post-end render burst → evidence-gated/freeze-guarded/cid-recovering 240s backstop; a Stop-research CLICK flips the ended edge to /cancel; the card ELEMENT is diagnostics-only (persists on completed pages; mount timing ungateable); standard-turn CANCEL = stop_conversation request start → /cancel. The spoofer’s URL match is ANCHORED to the real generation endpoint (housekeeping /prepare, /init, /stream_status, /textdocs bodies no longer emit markers into the GT), and WebSocket/EventSource are patched (structural-only) so handoff realtime channels are observable. A chrome.storage.session genInFlight keepalive holds the MV3 worker alive through a turn; on worker start the extension posts /tabs-sync so items for tabs closed while it slept are pruned (no phantom working rows). ATTRIBUTION (v3-browser-signals): main-world stream-body sniffer reads conversation_id from stream_handoff/resume_conversation_token frames (S1); opt-in, structural only — never model content. Capture-everything: every probe-log request + stream signal lands in extra_signals (now incl. handoff + body_ms); the optional Chrome-MCP DOM oracle is ground-truth-only and a green run never depends on it.',
  },
  'browser-claude': {
    status: 'supported',
    provider: 'browser-claude',
    kind: 'browser_chat',
    hookProvider: null,
    captureMode: 'snapshot',
    location: 'extensions/chat-watch + /api/browser-chats/*',
    extraSources: [
      'content-script DOM snapshots',
      'chrome.webRequest /chat_conversations/<id>/completion* completion/error',
      'chrome.webRequest /chat_conversations/<id>/stop_response request start (cancel)',
      'never-upgraded /chat on the merged transport (Chat Watch 0.9.59): the page\'s own ConversationService/PerformAction Stop, read in Chat Watch\'s page fetch wrapper by its top-level protobuf action field (cancel), no opt-in',
      'main-world stream-body sniffer: SSE message_stop terminal frame (S4 — clean done edge, corroboration)',
      'Cowork browser only: exact /cowork/cse_… page; /v1/code/sessions/<same-cse>/events retained history and /events/stream client_event envelopes, structural opt-in',
      'never-upgraded /chat on the merged transport: Chat Watch\'s own same-origin GET of the conversation\'s chat tree (POST /api/browser-chats/claude-chat-tree), body opt-in: prompt, notes, final text and, from 0.9.62, the reply\'s own tool calls; recorded as its structural post log',
      'debug probe logs for request lifecycle',
    ],
    liveOnlySources: [],
    recordedChannels: ['browser_chat_events', 'probe_logs', 'extra_signals', 'stream_signals', 'claude_chat_tree (extra_signals kind chat_tree)'],
    replayChannels: ['browser_chat_events'],
    hookCatalog: null,
    sources: [
      { outcome: 'generating', via: 'snapshot', detail: 'Stop/activity/deep-research DOM heuristics (Claude: Stop response visible → generating). DOM generating is also the GT START anchor.' },
      { outcome: 'generating', via: 'native_events', detail: 'COWORK browser: a query-bearing native client user event starts the exact case-sensitive cse session/turn. Context-only shouldQuery:false does not. This path is separate from ordinary /chat and excluded browser Code; worker UUIDs never replace the page session ID.' },
      { outcome: 'needs_input', via: 'native_events', detail: 'COWORK browser: exact worker can_use_tool request/tool ownership; AskUserQuestion sets requires_user_interaction:true, while the observed native Artifact permission omits the flag. Explicit false does not arm a gate. Only its matching request/tool answer or owned tool result clears it.' },
      { outcome: 'done', via: 'native_events', detail: 'COWORK browser: an attributed root success/completed/end_turn result with is_error:false, after outstanding tools and gates close. Introductory prose, DOM idle, message_stop, ephemeral events, SSE EOF and connection status do not finish this surface. Native Artifact creation and update were observed; Artifact contents are not captured. Recovered earlier outstanding-work facts can correct a done state only with its exact retained terminal anchor.' },
      { outcome: 'cancelled', via: 'native_events', detail: 'COWORK browser: native interrupt request plus matching worker acknowledgement and attributed aborted_tools terminal distinguish user cancellation from a provider error. A later native query rearms the retained binding; replay of the cancelled query does not. Live cancel→follow-up and unrelated idle watch isolation verified.' },
      { outcome: 'done', via: 'web_request', detail: 'STANDARD turn: /chat_conversations/<id>/completion* streaming POST completing → handleClaudeStreamComplete posts /api/browser-chats/complete (PRODUCTION done edge). Strongest attribution of the three (conversation id is in the URL).' },
      { outcome: 'done', via: 'stream_body', detail: 'DEEP RESEARCH: there is NO /completion stream — done lives in the task-status poll body. The spoofer emits a terminal `task_completed` marker (from `…/task/wf-<id>/status` returning a completed enum), which background.js turns into /api/browser-chats/complete. STANDARD turn also emits S4 `message_stop` (a stream-end done marker). Both feed the activity-quiescence GT.' },
      { outcome: 'cancelled', via: 'web_request', detail: '/chat_conversations/<id>/stop_response request start posts /api/browser-chats/cancel and clears straight back to the blank monitor pill, beating the completion request error that follows on cancel. GT cancel = the harness cancel_sent (trusted Tab×5 → wait → Enter keystrokes).' },
      { outcome: 'cancelled', via: 'page_request', detail: 'MERGED TRANSPORT (Chat Watch 0.9.59, held from 0.9.60; Kaj 2026-11-11, "Both"): a never-upgraded /chat conversation sends its Stop as another ConversationService/PerformAction, so no stop_response request exists (live BC6b: the Stop was served Done). Chat Watch\'s page fetch wrapper (claude-chat-tree-main.js) parses every PerformAction POST body the page sends, in the page and without the body opt-in, decoding only its top-level protobuf tags and lengths (field 1 the context, then exactly one action field: 2 send, 3 Stop, 15 a pre-send action) and, of a Stop alone, the context\'s conversation uuid, only to compare it with the page\'s own; it decodes no other value, and any other shape states nothing. The relay forwards the page\'s own unbound Stop and the worker posts it through the stop_response path\'s postBrowserChatCancel (its tab queue, owner, request signal and conversation gates; no opt-in), marked cancel_source claude_perform_action_stop, which the server stamps on the cancelled watch: the row is served Cancelled at the click. That path\'s terminal latch keys on the tab\'s /completion request, which this transport never makes, so on 0.9.59 the stopped turn\'s trailing generating:true re-armed the cancelled watch (live BC6c: 0.2 s after the Stop, before the board served the row again, so it showed Working until the next send). From 0.9.60 the worker first latches the page\'s own user turn (stated on the /cancel as claude_user_turn, kept as clear_cancel_user_turn): a generating:true snapshot of that turn, an older one or one stating none is not posted until a newer user turn, or, once the stopped reply settled on the page, a reply in flight again at that position; a DOM done of a turn with no /completion request is latched the same way. With debug logging on the worker states the Stop it took on the request log (type page_request_action, event stop): the recording\'s cancel event (provider_event page_stop_action, body cancel_source claude_perform_action_stop).' },
      { outcome: 'done', via: 'snapshot', detail: 'DOM completion snapshot (generating:false / completion_signal / failure) — still a PRODUCTION clear path, but DIAGNOSTIC for grading now (dom_done_ms). A bare generating:false is suppressed while a deep-research task is in flight (the initial-ack flicker), via the task_status in-flight flag.' },
      { outcome: 'display', via: 'chat_tree', detail: 'MERGED TRANSPORT (2026-11-11): a never-upgraded /chat conversation sends through ConversationService/PerformAction, so no /completion stream and no /stream-body post exists. Chat Watch reads the conversation\'s own chat tree (same-origin GET chat_conversations/<id>?tree=True, body opt-in only) and posts its projection to /api/browser-chats/claude-chat-tree; lib/browser_claude_chat_tree_adapter.js serves the prompt, notes and final text from it, and from Chat Watch 0.9.62 the reply\'s own tool calls: each tool_use block of the reply (live BT1: a web search, the chat staying never-upgraded) as a tool_start (the tool name, its input JSON as the detail, at the call\'s start) and, once the record states the tool_result naming it, a tool_end (ok the inverse of is_error, no result content, at the result\'s clock, which live was the reply\'s persisted clock, not the tool\'s own end), on the turn\'s own ring turn, so tool_count counts the current turn\'s calls. A re-arm (follow-up, retry or edit) whose newest served turn is older than the arm (the first read that stated it settled came before the arm, or it ended past the native clock tolerance before it) opens the arm\'s own, provisional ring turn at once, so Working and Done stay as fast and serve no earlier turn\'s final text, note or tools until the read that holds the new turn (live BT1 served the previous final text at Done); a read the page made after the arm\'s own Done or Stop that still states no newer turn shows the arm had none (a late or spurious re-arm), and the newest turn is served again, whole. Content (history_only, lifecycle_available false): the row\'s state stays the DOM\'s, but for the user\'s Stop (the cancelled chat_tree row below). The lane capture records the store\'s structural post log (GET /api/browser-chats/claude-chat-tree-meta: ids, the store\'s decision, message uuids, clocks and text lengths, never text) as extra_signals kind chat_tree, the recording\'s body posts and the live-feed evidence of the served prompt/note/stop.' },
      { outcome: 'cancelled', via: 'chat_tree', detail: 'MERGED TRANSPORT (Chat Watch 0.9.59): the conversation\'s own record is the Stop\'s check and its fallback (lib/browser_claude_chat_tree_terminal.js). An accepted chat-tree post whose newest turn is the watch\'s own (its reply ended after the watch\'s arm, its human message sent no earlier than the arm less the native clock tolerance; or, kept across a re-arm made before the record stated it for a Stop no worker latched (claude_tree_stop), the cancelled arm\'s own turn, sent before that Stop) and states a claude cancel stop_reason seen from the native source (OBSERVED_CANCEL_STOP_REASONS: user_canceled; the ground truth\'s other candidates decide nothing here) cancels an active watch (clear_cancel_source claude_chat_tree_record), serves cancelled a done the page\'s DOM settled for that turn, and only confirms a watch already cancelled: never a second cancel. Its end_turn after the request edge\'s Stop (the reply finished first) serves that turn done: a Stop after a natural end is no cancel. Retained history and a later turn are never decided. The recording replays the request edge\'s cancel; the record\'s own decisions are not replayed yet.' },
    ],
    replayModes: ['events'],
    note: 'Native Cowork /cowork/cse_… is a separate parsed surface within this browser provider: typed cowork_events record/replay its structural native envelopes through the same production reducer. It requires Stream signals or Stream body opt-in; both off means unknown lifecycle. Its native result is the terminal anchor, and Artifact document-body streaming is not claimed. The remaining scenario/quiet-window facts in this note describe ordinary /chat only. watch_tracking.provider remains claude; the bank surface browser-claude distinguishes browser chat from the claude IDE agent. Scenarios: happy-path, happy-path-long, happy-path-again, happy-path-parallel, deep-research, deep-research-simple, canceled. GROUND TRUTH (2026-06: rewritten): GT done is **activity quiescence** — last meaningful provider activity (telemetry-filtered network + spoofer stream markers, incl. `task_completed`) + 90s quiet (lib/browser_chat_activity). DOM is `dom_done_ms` diagnostic only; sentinel removed. DEEP RESEARCH specifics: there is no /completion stream — the research is a `…/task/wf-<id>/status` poll loop whose body carries the terminal status, surfaced as the `task_completed` stream marker → /complete. The initial-ack DOM flicker (a bare generating:false ~1-2s in, before research) is SUPPRESSED via a `task_status:active` in-flight flag set from the first task-status request (lib/browser_chat shouldCompleteBrowserChatWatch), so it does not false-clear; the recorder synthesizes that flag at t=0. PRODUCTION = the /completion edge + DOM for a standard turn, task_completed → /complete for DR, /stop_response → /cancel. genInFlight keepalive holds the worker through a turn. ATTRIBUTION: conversation id is in the request URL (strongest of the three); S4 message_stop corroborates. Chrome-MCP DOM oracle is ground-truth-only.',
  },
  'browser-gemini': {
    status: 'supported',
    provider: 'browser-gemini',
    kind: 'browser_chat',
    hookProvider: null,
    captureMode: 'snapshot',
    location: 'extensions/chat-watch + /api/browser-chats/*',
    extraSources: [
      'content-script DOM snapshots',
      'chrome.webRequest StreamGenerate* completion/error',
      'chrome.webRequest batchexecute rpcids=NkpXw request start (cancel)',
      'main-world stream-body sniffer: StreamGenerate chunked body holds c_<id> / rc_<id> (S5 — the only place Gemini\'s conversation/response id appears)',
      'debug probe logs for request lifecycle',
    ],
    liveOnlySources: [],
    recordedChannels: ['browser_chat_events', 'probe_logs', 'extra_signals', 'stream_signals'],
    replayChannels: ['browser_chat_events'],
    hookCatalog: null,
    sources: [
      { outcome: 'generating', via: 'snapshot', detail: 'Stop/activity/deep-research DOM heuristics (Gemini: thought/bottom-sheet UI in progress). DOM generating is also the GT START anchor.' },
      { outcome: 'done', via: 'web_request', detail: 'STANDARD turn: the StreamGenerate streaming POST completing → handleGeminiStreamComplete posts /api/browser-chats/complete (PRODUCTION done edge). Hidden-tab support is [TESTED 2026-07-23]: a backgrounded standard turn cleared at the 9.414s net edge while dom_done_ms stayed absent; its attributed stream body grew to 4823 bytes and finalized, and the -5.498s delta to activity-quiescence GT remained inside the 10s pass bar.' },
      { outcome: 'done', via: 'snapshot', detail: 'DEEP RESEARCH clears in production via the DOM completion snapshot (completion_signal) at the real research finish — the standard snapshot path (handles DR too). Gemini DR has no dedicated network done: StreamGenerate is only the intro and the research runs over a batchexecute poll loop with no clean completion request, so there is no claude-style task_completed nor a chatgpt-style quiescence backstop. The recorder GRADES GT done via activity-quiescence of that batchexecute loop (~195s); production uses DOM. The trade-off: a backgrounded gemini DR (DOM frozen) has no network done to fall back on.' },
      { outcome: 'cancelled', via: 'web_request', detail: 'batchexecute rpcids=NkpXw request start posts /api/browser-chats/cancel and clears straight back to the blank monitor pill. This opaque Gemini RPC appeared in all captured cancelled browser-chat runs and no captured happy/deep-research runs (keep under regression coverage). GT cancel = the harness cancel_sent (trusted Tab×3 → wait → Enter keystrokes).' },
      { outcome: 'attribution', via: 'stream_body', detail: 'S5: the StreamGenerate chunked response BODY holds c_<id> / rc_<id> — the only place Gemini\'s conversation/response id appears. Read by the extension main-world hook (chrome.webRequest cannot read bodies). The production attribution key, replacing the fragile tab /app/<id> URL + lastConversationId fallback. End-of-chunked-body is a stream-end done marker fed into the activity-quiescence GT. Gated behind the privacy toggle; structural fields only.' },
    ],
    replayModes: ['events'],
    note: 'watch_tracking.provider remains gemini; the bank surface browser-gemini distinguishes browser chat from the antigravity gemini agent. Scenarios: happy-path, happy-path-long, happy-path-again, happy-path-parallel, deep-research, deep-research-simple, canceled. GROUND TRUTH (2026-06: rewritten): GT done is **activity quiescence** — last meaningful provider activity (telemetry-filtered network + spoofer stream markers) + 90s quiet (lib/browser_chat_activity). DOM is `dom_done_ms` diagnostic only; sentinel removed. STANDARD HIDDEN [TESTED 2026-07-23]: a backgrounded standard turn cleared on StreamGenerate completion with no DOM-done landmark, while attributed stream-body growth and final/end-of-stream continued on the hidden generating tab. DEEP RESEARCH: production clears gemini DR via the **DOM completion snapshot** at the real research finish (the standard snapshot path — confirmed by passing DR captures clearing at the completion_signal). Gemini DR has no dedicated network done (the research is a batchexecute poll loop with no clean completion request, and StreamGenerate is only the intro), so unlike claude (task_completed) and chatgpt (a quiescence backstop) it leans on DOM; the recorder GRADES GT done via activity-quiescence of the batchexecute loop. The trade-off is a backgrounded gemini DR (DOM frozen) having no network done to fall back on. PRODUCTION = StreamGenerate completion → /complete + DOM snapshots (standard) and the DOM completion snapshot (DR); cancel = batchexecute rpcids=NkpXw → /cancel. genInFlight keepalive holds the worker. ATTRIBUTION: c_<id>/rc_<id> from the StreamGenerate body (S5); opt-in, structural only. Capture-everything probe-logs + stream signals → extra_signals; Chrome-MCP DOM oracle is ground-truth-only.',
  },
  chatgpt_desktop: {
    status: 'supported',
    provider: 'chatgpt_desktop',
    kind: 'desktop_app',
    hookProvider: null,
    captureMode: 'audit',
    location: '~/Library/Application Support/com.openai.chat plus ~/Library/Group Containers/*openai* (storage/logs)',
    extraSources: [
      // DELIBERATELY still one entry. The chat surface's desktop-log location is named in `note`
      // below instead: scripts/signal_pack_seed.js seeds platforms/chatgpt-ax/signals.json from
      // THIS array, and chatgpt-ax is the historical research pack for the app's OTHER (Codex/Work)
      // surface — a second entry here silently mints an `extra-2` signal in that unrelated pack.
      'ChatGPT desktop AX + storage inspected by scripts/chatgpt_mode_probe.js / chatgpt_watch.js (lib/chatgpt_ax_flow.js, lib/chatgpt_ax_signals.js)',
    ],
    liveOnlySources: [],
    // Updated with the 2026-08-29 promotion (was: 'extra_signals (future)', 'research candidate
    // timeline only today'). The future arrived: the desktop_log rows are real, banked and replayed.
    // They live in extra_signals — there is no top-level array for this channel.
    recordedChannels: ['extra_signals', 'chatgpt_server_inputs'],
    replayChannels: ['extra_signals', 'chatgpt_server_inputs'],
    hookCatalog: null,
    // Historical AX research inventory seeds chatgpt-ax; it is not the current Chat consumer.
    // Current log/catalog lifecycle and capture channels are disclosed in the dated note below.
    sources: [
      { outcome: 'done', via: 'ax', detail: 'Historical AX ground-truth observation only; the current desktop Chat consumer completes from attributable log/catalog state, not foreground AX.' },
      { outcome: 'permission', via: 'ax', detail: 'Historical AX research found no qualified permission signal. This does not establish native permission absence on current Chat.' },
      { outcome: 'question', via: 'ax', detail: 'Historical AX research is not a production pending-card source. Current Chat supports interactive cards; source/serving qualification remains pending.' },
      { outcome: 'cancelled', via: 'ax', detail: 'Historical AX ground truth only. The current server-conversation reader has a separate evidenced explicit-refetch stop signature.' },
    ],
    replayModes: [],
    note:
      'Status research: no viable production signal found despite AX/storage/log probing. Keep the chatgpt_* AX scripts as evidence; do not fold into V3 adapters or signal-bank promotion. Revisit only if a browser-extension or app-level signal surfaces.'
      + ' || SUPERSEDED IN PART, 2026-08-28 (CodexRebank2 T8, the supersede the T15 park always planned).'
      + ' THE TRIGGER THIS NOTE NAMED HAS FIRED: an app-level signal surfaced. It did NOT surface in'
      + ' the directories this entry watches. This entry is scoped to the OLD bundle'
      + ' (~/Library/Application Support/com.openai.chat plus Group Containers); the app has since moved to'
      + ' com.openai.codex, and the signal lives in ITS desktop log —'
      + ' ~/Library/Logs/com.openai.codex/<YYYY>/<MM>/<DD>/codex-desktop-*-t0-*.log, two lines'
      + ' (IAB_LIFECYCLE captured session route; chatgpt_conversation_refetch_started/completed'
      + ' reason=explicit_update statusBefore=idle), now WIRED for the CHAT surface in'
      + ' platforms/chatgpt-chat/signals.json and read by lib/chatgpt_chat_log_signals.js.'
      + ' WHAT IS SUPERSEDED: the blanket claim "no attributable production signal found" for the'
      + ' chat surface. WHAT STANDS UNCHANGED, and is the reason this entry keeps status research:'
      + ' (a) the AX finding is still exactly right — frontmost-only AX validates a manual run and is'
      + ' NOT attributable under concurrency, which is precisely why the wired signals are log lines'
      + ' and not AX, and it is why happy-path-parallel banks conversation 1 diagnostic-never-graded;'
      + ' (b) this entry is the com.openai.chat surface, which genuinely still has no signal of its'
      + ' own; (c) the sibling chatgpt-ax pack (the Codex/Work surface of the new app) is still'
      + ' unonboarded. NO STATUS FLIP IS MADE HERE, and that is a front-door constraint rather than a'
      + ' judgement call: tests/capture_contract_registry_drift.test.js requires every `supported`'
      + ' entry to correspond EXACTLY to a CAPTURE_CONTRACT surface and a CAPTURE_SURFACE_TO_REGISTRY'
      + ' row, and chatgpt-chat has neither yet because no recording has been banked. The flip'
      + ' belongs with promotion, not with wiring. Receipts: docs/Campaigns/CodexRebank2/ChatGPTChat/'
      + 'evidence/T8/ (worker-chainB-report.md sections c/e, worker-chainC-report.md section j,'
      + ' done-navigation-probe.md) and docs/SignalSessionRunbook/chatgpt-chat.md.'
      + ' || STATUS FLIPPED research -> supported, 2026-08-29 (CodexRebank2 T8 chain G, at promotion).'
      + ' The paragraph above says the flip belongs with promotion rather than with wiring; this is'
      + ' that promotion, so the condition it named is now met and the flip is made here. Seven'
      + ' OFFICIAL chatgpt-chat recordings are banked under signal-bank/chatgpt-chat/ (happy-path,'
      + ' happy-path-long, happy-path-again, happy-path-parallel, canceled, deep-research-simple,'
      + ' writing-block), each having cleared the raw replay AND promotion\'s mandatory sanitized'
      + ' bank replay. CAPTURE_CONTRACT now carries the `chatgpt-chat` surface at v1 with its'
      + ' `desktop_log` channel, and CAPTURE_SURFACE_TO_REGISTRY carries the chatgpt-chat ->'
      + ' chatgpt_desktop row, so the two-way correspondence'
      + ' tests/capture_contract_registry_drift.test.js demands is complete in both directions.'
      + ' WHAT THE FLIP DOES NOT CLAIM, and these are unchanged: the AX-attributability finding'
      + ' still stands verbatim (which is why happy-path-parallel banks conversation 1 as'
      + ' diagnostic-never-graded); no cancel signal is declared for this surface (exercised'
      + ' absence, 12.7s window + 15-day survey), so `canceled` grades cancelled with a null signal'
      + ' latency rather than a zero; the com.openai.chat directories this entry was originally'
      + ' scoped to still have no signal of their own; and the sibling Codex/Work surface of the'
      + ' same app remains unonboarded. Receipts: docs/Campaigns/CodexRebank2/ChatGPTChat/evidence/'
      + 'T8/chainG-progress.log and worker-chainG-report.md.'
      + ' || PRODUCTION CONSUMER, 2026-10-21 (ChatGPT.app 26.1013 desktop campaign): the board now tracks'
      + ' a linked desktop Chat conversation (watch provider chatgpt_desktop, surface chatgpt-chat) through'
      + ' lib/chatgpt_server_conversation_{log,catalog,core,tracker,watch}.js: a ring-safe t0 log tail'
      + ' (owner-sync route /c/<id>, refetch reason, subscription mount) plus the read-only thread catalog'
      + ' (~/.codex/sqlite/codex-dev.db local_thread_catalog, chatgpt host, no conversation_origin). On'
      + ' 26.1013 a Chat completion wrote no refetch line (probe CH1), so Chat Done comes from the catalog'
      + ' row; reason=missed_messages is never a completion. The lab oracle above'
      + ' (lib/chatgpt_chat_log_signals.js) is unchanged and is not that consumer.',
  },
  // chatgpt_work_cloud — ChatGPT.app Work run "In the cloud" (26.1013): a ChatGPT server conversation
  // whose catalog row carries conversation_origin 'tpp'. Registered 2026-10-21 with production tracking
  // wired and NO bank, capture contract or replay yet, so it stays `research` (the drift test demands
  // a capture contract for every `supported` entry) and flips at its first promotion, as chatgpt_desktop
  // and chatgpt_work did.
  chatgpt_work_cloud: {
    status: 'supported',
    provider: 'chatgpt_work_cloud',
    kind: 'desktop_app',
    hookProvider: null,
    captureMode: 'snapshot',
    location: '~/Library/Logs/com.openai.codex/<Y>/<M>/<D>/codex-desktop-*-t0-*.log plus ~/.codex/sqlite/codex-dev.db local_thread_catalog (read-only); exact server conversation id',
    extraSources: [],
    liveOnlySources: [],
    recordedChannels: ['chatgpt_server_inputs'],
    replayChannels: ['chatgpt_server_inputs'],
    hookCatalog: null,
    sources: [
      { outcome: 'working', via: 'chatgpt_server_inputs', detail: 'A new composer routed to /c/<id> or /g/<project>/c/<id> while the catalog has no settled row marks the first turn. A subsequent prepared local Work session route, bound to the same server conversation, starts a Work-cloud follow-up; Chat follow-up starts remain unobserved.' },
      { outcome: 'done', via: 'chatgpt_server_inputs', detail: 'A settled catalog update newer than the saved turn baseline, or the owned explicit terminal refetch, completes Work cloud after a 3-second stop-pair settle. In-progress catalog rows and missed_messages refetches cannot complete a turn. An attributable later settled update or qualified asyncStatus=4 wake refetch can re-arm a finished binding as Done; this does not prove wake Working.' },
      { outcome: 'cancelled', via: 'chatgpt_server_inputs', detail: 'Work cloud: the owned canceled-session edge plus two matching explicit terminal refetches within the stop-pair window. Chat uses its separate explicit-refetch stop signature. The saved binding remains for a newer follow-up.' },
      { outcome: 'unknown', via: 'chatgpt_server_inputs', detail: 'App log missing, app not running, server-update subscription unmounted (Codex mode) or unlogged for the running app session, catalog unreadable, or no completion within 4 hours; the task stays where it was.' },
    ],
    replayModes: [],
    note: 'Lifecycle only (tier 0): state, settled catalog title, desktop surface and the bound project name or "In the cloud". Distinct from chatgpt_work (Work local, codex_work_desktop rollout on this Mac), codex_desktop_cloud (hostId durable, not cataloged) and chatgpt_desktop (Chat, catalog row with no origin; same reader). No wired question, permission, child, tool, note or usage source. These limits do not establish native absence; further source investigation remains pending.',
  },
  // -----------------------------------------------------------------------------------------------
  // chatgpt_work — ChatGPT.app WORK MODE, the com.openai.codex app's coding surface; bank surface
  // `chatgpt-work`. REGISTERED HERE 2026-09-03 (ReleaseCoverageRules land 1,
  // docs/plans/ReleaseCoveragePath.md §5 "chatgpt-work registration gap" + §12.2). Four OFFICIAL
  // slots had been banked under signal-bank/chatgpt-work/ (CodexRebank2 T7, 2026-08-28: happy-path,
  // permission, canceled, basic-sub-agent) with NO capture-contract surface and NO registry entry:
  // currentCaptureContract('chatgpt-work') was null, every slot was stamped capture_contract null,
  // and tests/capture_contract_registry_drift.test.js could not see the surface at all. This entry,
  // CAPTURE_CONTRACT['chatgpt-work'] (v1) and the CAPTURE_SURFACE_TO_REGISTRY row close both
  // directions. The four null-stamped slots are RATCHETED DEBT
  // (tests/fixtures/capture_contract_ratchet.json, owner releasecoveragerules-chatgpt-work-registration):
  // promotion never re-stamps a banked slot, and the covered set (land 2) replaces them.
  //
  // WHAT THE SURFACE RECORDS (measured — scripts/sessions/chatgpt_work_signal_session.js): the
  // capture is CODEX-SHAPED (`provider: 'codex'`, finalized through codex_signal_session.js
  // finalizeSessionRun) with ZERO hook events on purpose — Orchestra's codex config hooks are blind
  // to Work-mode turns (three independent negative oracles, CodexRebank T14). Its two channels are
  // the turn's OWN rollout (event_msg/task_started … task_complete, originator 'codex_work_desktop')
  // tailed into transcript_phases, and the app-server child's approval Submissions read from
  // ~/.codex/logs_2.sqlite into extra_signals (`codex_approval_submission` rows — the same
  // `approval_log` channel codex declares at contract 2; the banked permission slot carries 3 of
  // them beside 6 `rollout_escalation` gate rows).
  chatgpt_work: {
    status: 'supported',
    provider: 'chatgpt_work',
    kind: 'desktop_app',
    hookProvider: null,
    captureMode: 'audit',
    location: "~/.codex/sessions/<yyyy>/<mm>/<dd>/rollout-<ts>-<uuid>.jsonl (the Work-mode turn's own rollout, originator codex_work_desktop) + ~/.codex/logs_2.sqlite (approval Submissions)",
    extraSources: [
      'ChatGPT.app Work-mode rollout + approval log tailed by scripts/sessions/chatgpt_work_signal_session.js (platforms/chatgpt-work/, lib/chatgpt_work_{nav,observe,send_verify,config_bracket,ax_io}.js)',
    ],
    liveOnlySources: [],
    // transcript_phases = the rollout tail; extra_signals = rollout_escalation gate rows + the
    // codex_approval_submission rows (the declared `approval_log` channel). No hook_events by
    // construction — see the entry note.
    recordedChannels: ['transcript_phases (rollout)', 'extra_signals (rollout_escalation gates + codex_approval_submission rows)'],
    replayChannels: ['transcript_phases', 'extra_signals'],
    hookCatalog: null,
    sources: [
      {
        outcome: 'done',
        via: 'transcript',
        detail: "event_msg/task_complete in the turn's own rollout (turn_id, completed_at, duration_ms), parsed by lib/chatgpt_work_send_verify.js parseTurnLifecycle — the done ground truth of every banked slot; task_started opens the turn ~0.4s after the send.",
      },
      {
        outcome: 'permission',
        via: 'transcript',
        detail: 'rollout escalation rows (rollout_escalation gate / gate_cleared pairs keyed by call_id, graded as permission_request_N through the codex GT loop). Measured only under the machine\'s approval profile: an unexercised gate shape is unknown, never absent.',
      },
      {
        outcome: 'permission',
        via: 'db',
        detail: 'codex_approval_submission rows from ~/.codex/logs_2.sqlite (ExecApproval / PatchApproval) — the ANSWER instant, backfilled by the codex finalizer; the declared approval_log channel. Banked permission/baseline: 3 gates, each opened, answered and cleared.',
      },
      {
        outcome: 'question',
        via: 'transcript',
        detail: 'request_user_input_async in the turn\'s own rollout (Work local, ChatGPT.app 26.1013 and later): the capture\'s rollout_async_question gate opens at the call\'s {"accepted":true} output (the card is shown) and clears at the <send_user_message_question_reply> user message that steers the answer back into the same turn (rollout_async_question_reply), keyed by call_id and graded as agent_question_N / question_answered_N. The turn keeps running while the card is open; production reads the same records (lib/codex_async_attention.js, lib/codex_async_questions.js) and serves a needs-input question that never pauses the watch. Banked complex-question/desktop-261013-w9 and question/desktop-261016-gf-w17, both left undeclared by platforms/chatgpt-work/manifest.json capabilities (banked, not swept). The blocking request_user_input is unavailable at the Work root: refused on 26.803 (CodexRebank2 T7, historical) and again on 26.1013 (W9-NO-BLOCKING).',
      },
      {
        outcome: 'cancelled',
        via: 'transcript',
        detail: "Stop-generating driven by the runner's driveCancel after observed activity, graded from the rollout's turn end (banked canceled/baseline: expected.outcome cancelled, quiet_after_clear false).",
      },
    ],
    replayModes: ['both', 'transcript-only'],
    note:
      'Status supported = banked AND replayed: four official slots (CodexRebank2 T7, 2026-08-28) each cleared the raw'
      + ' replay and promotion\'s sanitized bank replay. What supported does NOT claim: the surface is not yet'
      + ' in the covered set — it has no gauntlet driver (docs/plans/ReleaseCoveragePath.md §6.2/§7: a driver'
      + ' ported from codex-desktop is the Codex-family package\'s work), its live feed is unwired (D11,'
      + ' tracked debt), and question was exercised-absent (26.803; from 26.1013 Work asks through'
      + ' request_user_input_async, banked but undeclared — see the question source). The sweep refusal in'
      + ' scripts/sessions/chatgpt_work_signal_session.js still stands: only a deliberate single-scenario'
      + ' --workbench invocation is admitted. The sibling chatgpt_desktop entry is the same app\'s CHAT'
      + ' sub-tab (bank surface chatgpt-chat); the two surfaces share a bundle and nothing else.',
  },
  // -----------------------------------------------------------------------------------------------
};

function uniqueHookEvents(events) {
  const out = [];
  const seen = new Set();
  for (const event of events || []) {
    if (typeof event !== 'string') continue;
    const trimmed = event.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeHookProfile(profile) {
  const p = String(profile || '').trim().toLowerCase();
  if (p === 'maximal' || p === 'all') return 'maximal';
  return 'production';
}

function getHookCatalog(provider) {
  const entry = getRegistryEntry(provider);
  if (!entry?.hookCatalog) return { captured: [], available: [] };
  return {
    captured: uniqueHookEvents(entry.hookCatalog.captured),
    available: uniqueHookEvents(entry.hookCatalog.available),
  };
}

function getHookEventsForProfile(provider, profile = 'production') {
  const catalog = getHookCatalog(provider);
  const normalized = normalizeHookProfile(profile);
  if (normalized === 'maximal') {
    return uniqueHookEvents([...catalog.captured, ...catalog.available]);
  }
  return uniqueHookEvents(catalog.captured);
}

function getRegistryEntry(provider) {
  const id = String(provider || '').trim();
  if (REGISTRY[id]) return REGISTRY[id];
  // Deprecated registry id — hook catalog and docs checks still use `gemini`.
  if (id === 'gemini') return REGISTRY['agy-cli'] || null;
  return null;
}

/** Map an agent_watch_harness agent name to a registry provider id. */
function providerForAgent(agent) {
  const a = String(agent || '');
  if (a === 'agy-cli') return 'agy-cli';
  if (a === 'agy-app') return 'agy-app';
  return a; // claude, codex
}

function listProviders() {
  return Object.keys(REGISTRY);
}

// Per-source ssh disposition for the sshCapable session platforms — the human-facing declaration of
// how each capture source behaves over ssh. tests/signal_source_ssh_parity.test.js cross-checks this
// against the actual adapter source descriptors (scripts/sessions/*_signal_session.js), so the two
// can never drift: adding/changing a source without updating this map (or vice-versa) fails CI.
//   same             — identical read both ways
//   remote-read      — read over ssh (the source has a pollRemote, or its poll self-branches)
//   local-regardless — always read locally even over ssh (data lives on the control machine)
//   skip             — not captured over ssh (absent/redundant remotely)
// Keyed by provider (matches REGISTRY keys); the value maps source id → disposition. Reasons live on
// the adapter source descriptors (sshReason) to avoid duplicating prose here.
const SSH_SOURCE_DISPOSITIONS = {
  claude: {
    hooks: 'same',
    transcript_discover: 'skip',
    transcript: 'remote-read',
    file_stat: 'skip',
    // Was 'skip' (TG-CC-3): the ssh gate launch pipes the remote TUI stdout into the LOCAL capture
    // log, so the terminal gate scanner reads identically over ssh — local-regardless by nature.
    // Without it no terminal-source gate event exists over ssh and the gate GT block can never pass.
    terminal_gate: 'local-regardless',
  },
  codex: {
    hooks: 'same',
    session_discover: 'same',
    transcript: 'remote-read',
    // Was 'skip' (backlog #7, fixed 2026-07-07): worker rollouts are now discovered by agent-id
    // filename suffix under the remote ~/.codex/sessions and tailed incrementally over ssh
    // (_tailWorkerRolloutsRemote), capture parity with the production remoteCodexAgentRolloutFacts
    // read — so ssh sub-agent recordings carry subagent_transcripts and the rollout-only
    // (hook-silent worker) release path is capturable/replayable over ssh.
    subagent_transcripts: 'remote-read',
    file_stat: 'skip',
  },
  // codex-desktop --source ssh (watch-only; live-validated 2026-07-07, P2-3 round: 5/5 PASS,
  // topology REAL, GO for first-class support): the LOCAL Codex.app GUI drives the agent against a
  // remote workspace; only the signals are captured over ssh. The desktop session script reuses
  // the codex recorder adapter, so its capture sources (and these dispositions) are identical to
  // `codex` BY CONSTRUCTION — the parity test pins codex_desktop to that shared adapter, so a
  // future desktop-specific adapter fork must update this map. Worker rollouts: capture parity
  // with production closed 2026-07-07 (backlog #7) — the recorder now tails the remote worker
  // rollout (`subagent_transcripts: 'remote-read'`, _tailWorkerRolloutsRemote), matching the
  // PRODUCTION remote read (remoteCodexAgentRolloutFacts via a background-refreshed cache; cold
  // cache degrades to the 30s quiet backstop).
  codex_desktop: {
    hooks: 'same',
    session_discover: 'same',
    transcript: 'remote-read',
    subagent_transcripts: 'remote-read',
    file_stat: 'skip',
  },
  'agy-cli': {
    transcript: 'remote-read',
    hooks: 'remote-read',
    db_permission: 'remote-read',
    cli_log_permission: 'remote-read',
    cli_log_cancel: 'remote-read',
    hook_debug: 'remote-read',
    // Was effectively skip (the ssh reader did not exist): the DB step-status busy/settle
    // channel is now read from the remote conversation DBs (readRemoteAgyCliDbStepStatusSignals).
    db_status: 'remote-read',
  },
  // grok --source ssh (Campaign C 2026-07-17): the ADAPTER declares exactly two capture sources —
  // the per-session events.jsonl/updates.jsonl line-diffs (child dirs ride the same loop) — and
  // both self-branch to incremental remote reads of the REMOTE ~/.grok/sessions tree (no
  // pollRemote; the cursor-cli capture_log_gate routing precedent). The platform pack's WIDER
  // 8-channel inventory (platforms/grok-cli/signals.json: + session-summary/subagent-meta
  // remote-read, 4 deliberate skips incl. the unified-log SECURITY skip) is pack-local and
  // T7-checked on the two ids below; the extra channels have no adapter source by design.
  grok: {
    'session-events': 'remote-read',
    'session-updates': 'remote-read',
  },
};

/**
 * BANK SURFACE (the `signal-bank/<surface>/` directory name, and the key into
 * CAPTURE_CONTRACT.versions / CAPTURE_CONTRACT.channels) → REGISTRY key.
 *
 * The two key spaces are the same string for every surface but one: the terminal grok agent banks as
 * `grok-cli` and is registered as `grok`. Spelling that single alias out here — rather than letting
 * each consumer guess — is what lets tests/capture_contract_registry_drift.test.js demand a TOTAL
 * correspondence: a new bank surface with no registry entry, or a new `supported` registry entry with
 * no capture contract, fails that test instead of drifting quietly.
 *
 * Research-status registry entries (claude_chat) are deliberately absent: they have no bank surface
 * and no capture contract yet. Adding one means adding it here too. chatgpt_desktop (2026-08-29) and
 * chatgpt_work (2026-09-03) both graduated from that list the same way — at the moment their first
 * slots were banked, the row here landed with the contract surface.
 */
const CAPTURE_SURFACE_TO_REGISTRY = {
  'agy-cli': 'agy-cli',
  'agy-app': 'agy-app',
  claude: 'claude',
  codex: 'codex',
  'grok-cli': 'grok', // the one genuine alias — bank surface `grok-cli`, registry key `grok`
  'browser-chatgpt': 'browser-chatgpt',
  'browser-claude': 'browser-claude',
  'browser-gemini': 'browser-gemini',
  // bank surface `chatgpt-chat` → registry key `chatgpt_desktop` (CodexRebank2 T8, 2026-08-29).
  // The second alias in this map, and for a stated reason: the registry entry is keyed by the
  // DESKTOP APP, while the bank surface is the one sub-tab of it that has been onboarded. The
  // sibling Codex/Work surface of the same app is still unonboarded and would land under the same
  // registry key if it ever is.
  'chatgpt-chat': 'chatgpt_desktop',
  'chatgpt-work-cloud': 'chatgpt_work_cloud',
  // bank surface `chatgpt-work` → registry key `chatgpt_work` (ReleaseCoverageRules land 1,
  // 2026-09-03). The paragraph above predicted the Work surface "would land under the same registry
  // key"; it did not — Work mode is a different product mode with its own originator
  // ('codex_work_desktop'), its own capture story (zero hooks, codex-shaped rollout + approval log)
  // and its own bank (lib/scenario_coverage_platform_additions.json scopes it to bank `chatgpt-work`,
  // not a codex variant), so it gets its own entry rather than riding chatgpt_desktop's.
  'chatgpt-work': 'chatgpt_work',
  'claude-cloud-cowork': 'claude_cloud_cowork',
  'claude-cowork-browser': 'claude_cowork_browser',
};

module.exports = {
  REGISTRY,
  SSH_SOURCE_DISPOSITIONS,
  CAPTURE_SURFACE_TO_REGISTRY,
  getRegistryEntry,
  providerForAgent,
  listProviders,
  getHookCatalog,
  getHookEventsForProfile,
  normalizeHookProfile,
};
