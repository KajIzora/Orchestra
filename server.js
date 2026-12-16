const { createClaudeHubTracker, SOURCE: CLAUDE_HUB_SOURCE } = require('./lib/claude_hub_tracker');
const { createClaudeCoworkHookTracker, isClaudeCoworkHookTracking, SOURCE: COWORK_HOOK_SOURCE } = require('./lib/claude_cowork_hook_tracker');
const { createClaudeCoworkCommandCancelSource } = require('./lib/claude_cowork_hook_command_cancel_source');
const { createClaudeCoworkMonitorStopSource } = require('./lib/claude_cowork_hook_monitor_stop_source');
const { installCoworkHookFiles } = require('./lib/claude_cowork_hook_setup');
const { isBrowserCode } = require('./lib/browser_code');
const { createBrowserCodeFeedAdapter } = require('./lib/browser_code_feed_adapter');
const { createBrowserDesignFeedAdapter } = require('./lib/browser_design_feed_adapter');
const { createBrowserClaudeToolFeedAdapter } = require('./lib/browser_claude_tool_feed_adapter');
const claudeChatTreeTerminal = require('./lib/browser_claude_chat_tree_terminal');
const { createClaudeWebStatsAdapter } = require('./lib/claude_web_stats_adapter');
if (require.main === module) {
  try {
    require('./lib/node_engine_guard').assertCurrentNodeEngine();
  } catch (err) {
    console.error(err && err.message ? err.message : err);
    process.exit(1);
  }
}

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('node:http');
const { once } = require('node:events');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

require('./lib/env').loadDotEnv();
const { configureLite, registerLiteRoutes, supportedRun } = require('./lib/lite_mode');
const IS_LITE = configureLite();
// A public copy keeps opening the board an earlier ./start.sh kept in ~/.orchestra/dev, and does not start a second
// server on a board another server is already running: it stops and says where that one is (lib/data_dir.js; both off
// in the maintainer's copy). Right after .env, so the rule takes effect wherever an ORCHESTRA_DATA_DIR from .env would,
// and before anything reads the data folder.
if (require.main === module) {
  const dataDir = require('./lib/data_dir');
  const keptBoard = dataDir.keepPreviousStartBoard();
  const refusal = dataDir.boardInUseRefusal();
  if (keptBoard && !refusal) console.log(keptBoard);
  if (refusal) {
    console.error(refusal);
    // The desktop app starts this server with no terminal to print to: its log, in that folder, says why it stopped.
    if (process.env.ORCHESTRA_DESKTOP_BACKEND === '1') {
      try {
        fs.appendFileSync(dataDir.electronDesktopLogPath(), `[${new Date().toISOString()}] ${refusal}\n`, 'utf8');
      } catch {
        /* ignore */
      }
    }
    process.exit(1);
  }
}

const storage = require('./lib/storage');
const { createRecoveryNotice, startFileAccessGuard } = require('./lib/file_access_watchdog');
const { startThreadPoolRefresh } = require('./lib/thread_pool_refresh');
const { VENDOR_REQUEST_OPTINS, vendorRequestOptinsForced, vendorRequestOptinsForcedOff,
  chatGptSubagentStatusOptin, claudeCoworkBackgroundReadsOptin, GROK_ACCOUNT_PERIOD_OPTIN, GROK_CURSOR_ACCOUNT_PERIOD_OPTIN,
  AGY_CLI_ACCOUNT_LIMITS_OPTIN } = require('./lib/vendor_request_optins');
const { DEV_DIR_NAME } = require('./lib/data_dir');
// The reserved dev port's lifecycle guard belongs to this repository's dev + stable workflow and does not ship in the
// public export (scripts/public-release/export-public.js), so it is loaded by path only when it is present; a public
// checkout has no reserved port and starts like any other server.
const DEV_INSTANCE_LIFECYCLE_PATH = path.join(__dirname, 'lib', 'dev_instance_lifecycle.js');
const { assertReservedDevLaunch } = fs.existsSync(DEV_INSTANCE_LIFECYCLE_PATH)
  ? require(DEV_INSTANCE_LIFECYCLE_PATH)
  : { assertReservedDevLaunch: () => true };
const { projectId, taskId } = require('./lib/ids');
const {
  batchChildren,
  isBatchTask,
  normalizeBatchMembership,
  projectWithBatchState,
} = require('./lib/batch_tasks');
const {
  runFocusCommands,
  normalizeLaunchCommands,
  normalizeTaskFocusCommandsForRun,
} = require('./lib/focus');
const {
  normalizeWorkspaceItems,
  normalizeWorkspaceState,
  buildWorkspaceCommands,
  mergeWorkspaceCommands,
  workspaceRootForPath,
} = require('./lib/workspace_items');
const {
  anyLocalPathUnderConfiguredRoots,
} = require('./lib/workspace_scope');
const { discoverCursorRuns } = require('./lib/cursor_tracker');
const { wrapNonOverlapping, wrapShortTtlMemo } = require('./lib/poll_guard');
const {
  reuseCanonicalDataObject,
  reuseCanonicalRowArray,
} = require('./lib/cursor_remotes');
const {
  createWatchPoller,
  setAutoContextObserver,
  normalizeWatchTracking,
  defaultProcessTracking,
  defaultNotificationTracking,
  finishedMarker,
  recordWatchFinished,
  markHumanGateWatchClear,
  markCancelledWatchClear,
  resumeWatchTracking,
  applyBrowserCoworkSnapshot,
  applyBrowserCodeSnapshot,
  applyBrowserDesignSnapshot,
  isClaudeHubTracking,
  applyClaudeHubSnapshot,
  applyClaudeCoworkHookSnapshot,
  applyClaudeCloudCoworkSnapshot,
  isClaudeCloudCoworkTracking,
  isPermissionAttentionReason,
  claudeGateKindFromHint,
  getAgyPausedQuestionResume,
  carryAgyPausedQuestionResume,
  handOffAgyCliHeldGate,
  holdAgyCliTreeCancel,
  holdAgyCliWorkingTreeCancel,
  agyCliResolutionUnderCancel,
  agyCliCarriedResolution,
} = require('./lib/watch_tracker');
const {
  createBrowserChatStore,
  isProvisionalBrowserChatId,
  shouldCompleteBrowserChatWatch,
  applyBrowserChatCompletion,
  applyBrowserChatResume,
  markBrowserChatStreamOptin,
  rebindBrowserChatToWorkspace,
  applyBrowserChatGptOrigin,
  applyBrowserChatLiveTitle,
  BROWSER_CHAT_RESUME_QUIET_MS,
  normalizeConversationId: normalizeBrowserConversationId,
} = require('./lib/browser_chat');
const { createClaudeWebCaptureLog } = require('./lib/claude_web_capture_log');
const { isBrowserCowork } = require('./lib/browser_cowork');
const { pageChatId: claudeBrowserChatId } = require('./extensions/chat-watch/cowork-watch-signals');
const { isBrowserDesign, designProjectFromUrl } = require('./lib/browser_design');
const { applyBrowserNativeTitle } = require('./lib/browser_native_title');
const { noteAgyAppTitleLink, noteAgyAppTitleUserEdit, createAgyAppNativeTitles } = require('./lib/agy_plugin_title');
const { noteAgyCliTitleLink, noteAgyCliTitleUserEdit, createAgyCliNativeTitles } = require('./lib/agy_cli_title');
const { noteClaudeTitleLink, claudeTitleEditBindingMatches, noteClaudeTitleUserEdit, createClaudeNativeTitles } = require('./lib/claude_native_title');
const { noteCodexTitleLink, codexTitleEditBindingMatches, noteCodexTitleUserEdit, refreshCodexNativeTitles } = require('./lib/codex_native_title');
const { createHookEventLog } = require('./lib/hook_event_log');
const { createLiveFeedService, liveFeedWatchBinding } = require('./lib/live_feed_service');
const { coworkObservationHold } = require('./lib/browser_cowork_observation_hold');
const { createLiveFeedArchiveStore, bindingKeyForWatch } = require('./lib/live_feed_archive_store');
const { createLocalProviderHistoryLoader } = require('./lib/live_feed_provider_history_loader');
const {
  isChatGptWorkOriginator,
  isChatGptWorkWatch,
  isChatGptBrowserWatch,
  isChatGptWorkCloudBrowserWatch,
  sameChatGptServerConversation,
  chatGptHeldBindings,
  relabelWatchHeader,
  watchTrackingProviderLabel,
  watchTrackingProviderKind,
  watchTrackingSurfaceKind,
} = require('./lib/watch_attribution');
const { createCodexRolloutNotesAdapter } = require('./lib/live_feed_codex_notes');
const { createAutoContext, runQueuedTest } = require('./lib/auto_context');
const { runSummary, cleanModel, AGY_TOOL_PERMISSION } = require('./lib/auto_context_backends');
const { createGeneratedCallTap } = require('./lib/generated_call_tap');
const { createAutoTodo, recoverInterruptedFirstTodos } = require('./lib/auto_todo');
const { todoLineTarget, singleTodoLineChange } = require('./lib/auto_todo_digest');
const { TOOLS: AUTO_CONTEXT_TOOLS, listAgentClis, currentSummaryModel } = require('./lib/agent_cli_resolve');
const { createChatGptWorkRolloutAdapter } = require('./lib/live_feed_work_rollout');
const {
  createClaudeChildLiveTail,
  createAgyChildLiveTail,
  agyNestedChildIds,
} = require('./lib/live_feed_child_tail');
const { createGrokChildLiveTail } = require('./lib/live_feed_grok_child');
const { createCoworkAuditTailAdapter } = require('./lib/cowork_live_adapter');
const { createChatGptServerFeedAdapter } = require('./lib/chatgpt_server_conversation_feed');
const { createClaudeTranscriptStatsTail } = require('./lib/live_feed_stats/claude');
const { createGrokSessionTailAdapter } = require('./lib/grok_live_adapter');
const {
  discoverGrokRuns,
  assertAllowedGrokWatchSessionDir,
  resolveGrokSessionDirById,
  grokTurnCompletedSince,
  grokBackgroundPolicyForWatch,
  grokWatchWorkSince,
  grokWatchActiveGenerationSince,
} = require('./lib/grok_session_tracker');
const { isGrokOriginHookBody, logGrokOriginOnce } = require('./lib/grok_origin');
const { createAgyTranscriptTailAdapter } = require('./lib/live_agy_tail_adapter');
const {createBrowserChatGptHistoryAdapter,applyChatGptHistoryTitle}=require('./lib/browser_chatgpt_history_adapter');
const { createBrowserGeminiHistoryAdapter } = require('./lib/browser_gemini_history_adapter');
const { createBrowserStreamAdapter } = require('./lib/browser_stream_adapter');
const { createTerminalTailAdapter, readLocalTerminalProcessProof } = require('./lib/live_terminal_adapter');
const { resolveTtyForPid } = require('./lib/tty_resolver');
const { createCodexHookStore } = require('./lib/codex_hook_store');
const { applyCodexHookCompletion, applyCodexHookResume, codexCarriedSubagentEndDeferred } = require('./lib/codex_hook_completion');
// One machine per binding: a hook from one host never completes/resumes/gates another host's watch.
const { hostScopeOf, bindingAcceptsEvidence } = require('./lib/hook_host_scope');
const { getCodexTaskAppHookScript } = require('./lib/codex_hook_script');
const {
  readCodexApprovals,
} = require('./lib/codex_approval_log');
const { createClaudeHookStore, normalizeSessionId, normalizeEventName: normalizeClaudeHookEventName } = require('./lib/claude_hook_store');
const { OTEL_PATH: CLAUDE_OTEL_PATH, parseClaudeToolDecisions, claudeToolDecisionInstallSettings,
  claudeTelemetryBoardsToCheck, claudeTelemetryElsewhere } = require('./lib/claude_tool_decision');
const { probeOrchestraBoard } = require('./lib/orchestra_board_probe');
const { getClaudeTaskAppHookScript } = require('./lib/claude_hook_script');
const { buildHookForwarderBlock, hookScriptHasSummarizerGuard } = require('./lib/hook_forwarder');
const { createGeminiHookStore, isGeminiFreshGenerationEvent, AGY_CANCEL_CONFIRM_MS, normalizeEventName: normalizeGeminiHookEventName } = require('./lib/gemini_hook_store');
const { buildGeminiPollerDeps } = require('./lib/gemini_poller_deps');
const { createAgyAppNativeDoneReader, SOURCE: AGY_APP_NATIVE_DONE_SOURCE } = require('./lib/agy_app_native_done');
// The AGY hold policy live serving applies (hold-v2, lib/antigravity_transcript_idle.js).
const { AGY_HOLD_POLICY } = require('./lib/antigravity_transcript_idle');
const { createLocalAgyDbStatusTracker } = require('./lib/antigravity_db_status');
const {
  getAgyCliConversationsDir: agyCliConversationsDirForStatus,
  getAgyAppConversationsDir: agyAppConversationsDirForStatus,
} = require('./lib/antigravity_cli_tracker');
// agy conversation-DB step-status tracker: cached sqlite reads over every local data root's
// conversation dir (cli, shared app/plugin, ide). Feeds the gemini cascade busy/settle refinement —
// see antigravity_db_status.
const agyDbStatusTracker = createLocalAgyDbStatusTracker({
  conversationsDirs: [agyCliConversationsDirForStatus(), agyAppConversationsDirForStatus()],
});
// The native run state of watched sub-agents from their root's summaries index (lib/agy_child_summary_state.js): a child
// that emits no hooks (a custom define_subagent type) still holds the tree and still ends its lane. Local reads are cached
// and background-refreshed; ssh ones are refreshed from pollRemoteHookLogs next to the DB step-status channel.
const { createAgyChildSummaryTracker, agyRootOfTranscript } = require('./lib/agy_child_summary_state');
const agyChildSummaryTracker = createAgyChildSummaryTracker();
const { parseSubAgentChildren } = require('./lib/antigravity_subagents');
const { getAntigravityBrainRoots, transcriptPathFromArtifactDirectory } = require('./lib/antigravity_hook_signals');
const { getGeminiTaskAppHookScript, geminiHookScriptHasSummarizerGuard } = require('./lib/gemini_hook_script');
const {
  classifyInstalledAgyHookScript,
  createAgyHookScriptUpgrader,
  ensurePrivateAgyHookDebugLog,
  isUserOrchestraDataDir,
  readLocalAgyHookScript,
  writeAgyHookScriptFile,
} = require('./lib/agy_hook_script_upgrade');
const { resolveAgyHookDebugLog } = require('./lib/agy_hook_debug_path');
const { getHookEventsForProfile, normalizeHookProfile } = require('./lib/signal_registry');
const {
  assertAllowedCodexTranscriptPath,
  codexLatestTurnBounds,
  codexWatchShouldClearSince,
  codexSubagentStateSince,
  codexAgentRolloutFacts,
  enrichCodexPickerRunWithTranscript,
  codexWatchActiveGenerationSince,
  discoverCodexRuns,
  extractCodexSessionKey,
  codexSessionMetaFromTranscriptHead,
} = require('./lib/codex_tracker');
const {
  snapshotToLocalPickerRun,
  filterCodexPickerSnapshots,
  mergeLocalCodexDiscoveryPickerRuns,
} = require('./lib/codex_picker_from_hooks');
const {
  claudePermissionCompletionHintIsStale,
  claudePausedWatchShouldCancel,
  assertAllowedClaudeTranscriptPath,
  discoverClaudeRuns,
  claudeTranscriptWatchCompletionSince,
  claudeDesktopTranscriptCompletion,
  enrichClaudeHookPickerRuns,
  claudeTitleForTranscript,
  claudeWatchActiveGenerationSince,
  findClaudeHookSnapshotForRun,
} = require('./lib/claude_tracker');
const {
  pickerRunsFromClaudeSnapshots,
  mergeLocalClaudeDiscoveryPickerRuns,
} = require('./lib/claude_picker_from_hooks');
const {
  pickerRunsFromGeminiSnapshots,
  mergeLocalGeminiDiscoveryPickerRuns,
} = require('./lib/gemini_picker_from_hooks');
const { discoverLocalAgyRuns } = require('./lib/gemini_discovery_from_db');
const {
  readLocalAgyCliCancelSignals,
  readLocalAgyCliDbPermissionSignals,
  readLocalAgyCliPermissionSignals,
  readLocalAgyAppCancelSignals,
  readLocalAgyAppLanguageServerCancelSignals,
  readLocalAgyAppPermissionSignals,
  agyAppSessionHasPendingPermission,
  agyCliSessionHasPendingPermission,
} = require('./lib/antigravity_cli_tracker');
const {
  agyAppSignalToGeminiHookBody,
  agyAppCancelHookBody,
  agyCancelSignalStepFacts,
  applyAgyPermissionObservationBatches,
} = require('./lib/agy_app_signal_channel');
const {
  assertAllowedCoworkAuditPath,
} = require('./lib/claude_cowork_tracker');
const { createClaudeCloudCoworkTracker } = require('./lib/claude_cloud_cowork_tracker');
const { createDesktopCoworkTracker, isDesktopCoworkChromeWatch,
  DESKTOP_COWORK_CHROME_SOURCE } = require('./lib/claude_desktop_cowork_tracker');
const { readDesktopCoworkConversationOwner, readDesktopCoworkLiveAccount } = require('./lib/claude_desktop_cowork_owner');
const { registerDesktopCoworkExtensionRoutes } = require('./lib/claude_desktop_cowork_routes');
const { startDesktopCoworkObserver } = require('./lib/claude_desktop_cowork_observer');
const { runBackendExitHooks } = require('./lib/backend_exit_hooks');
const CODE_CACHE_SOURCE = 'claude-code-cloud-native-cache';
const { createChatGptServerTracker } = require('./lib/chatgpt_server_conversation_tracker');
const { isChatGptServerTracking, chatGptServerLinkFields, chatGptServerLocationLabel, applyChatGptServerSnapshot,
} = require('./lib/chatgpt_server_conversation_watch');
const {
  discoverGeminiRuns,
  assertAllowedGeminiTranscriptPath,
  isLegacyGeminiCliTranscriptPath,
  enrichGeminiHookPickerRuns,
  geminiTaskCancelledSince,
  geminiTaskCompletedSince,
} = require('./lib/gemini_tracker');
const { createGeminiHookIngest } = require('./lib/agy_hook_delivery');
const {
  ACTIVE_GENERATION_STALE_MS,
} = require('./lib/active_generation');
const {
  getOrCreateHookToken,
  getOrCreateAppToken,
  isLocalBindHost,
  isLoopbackClient,
  verifyAppToken,
  tokenPath: hookTokenFilePath,
} = require('./lib/hook_tokens');
const { backupLocalHookConfigFile } = require('./lib/remote_hook_config');
const {
  listLocalProcesses,
  readLocalProcessStartedAtMs,
} = require('./lib/process_tracker');
const { getLatestNotificationRecId } = require('./lib/notification_center');
const { isStableInstance } = require('./lib/remote_hook_tunnel');

const configuredPort = process.env.PORT?.trim();
const DEFAULT_PORT = configuredPort === '0' ? 0 : Number.parseInt(configuredPort, 10) || 47823;
const HOST = process.env.HOST || '127.0.0.1';

const APP_TOKEN = getOrCreateAppToken();
const CONFIG_PATHS = new Set([
  '/api/browser-chats/config',
  '/api/codex-hooks/config',
  '/api/claude-hooks/config',
  '/api/gemini-hooks/config',
  '/api/terminal/config',
]);
const HOOK_AUTHED_WRITE_PREFIXES = [
  '/api/codex-hooks/event',
  '/api/claude-hooks/event',
  '/api/claude-cowork-hooks/receiver',
  '/api/claude-cowork-hooks/enroll',
  '/api/claude-cowork-hooks/event',
  '/api/claude-cowork-hooks/content',
  '/api/claude-context/enroll',
  '/api/claude-context/receipt',
  '/api/claude-desktop-context/challenge',
  '/api/claude-desktop-context/receipt',
  '/api/gemini-hooks/event',
  '/api/terminal/event',
  '/api/browser-chats/snapshot',
  '/api/browser-chats/cowork-events',
  '/api/browser-chats/cowork-child-permissions',
  '/api/browser-chats/cowork-child-permission-body',
  '/api/browser-chats/cowork-query-limits',
  '/api/browser-chats/code-events',
  '/api/browser-chats/code-usage',
  '/api/browser-chats/claude-tools',
  '/api/browser-chats/claude-limits',
  '/api/browser-chats/gemini-history',
  '/api/browser-chats/gemini-limits',
  '/api/browser-chats/grok-history',
  '/api/browser-chats/chatgpt-history',
  '/api/browser-chats/claude-chat-tree',
  '/api/browser-chats/native-source-log',
  '/api/browser-chats/stream-signal',
  '/api/browser-chats/stream-body',
  '/api/browser-chats/tab-closed',
  '/api/browser-chats/cowork-row-clear',
  '/api/browser-chats/cowork-tab-state',
  '/api/browser-chats/ordinary-row-clear',
  '/api/browser-chats/tabs-sync',
  '/api/browser-chats/complete',
  '/api/browser-chats/cancel',
  '/api/browser-chats/drive',
  '/api/browser-chats/open',
  '/api/browser-chats/reload',
  '/api/browser-chats/flags',
  '/api/browser-chats/route',
];

function serverExposesNonLocalBind() {
  return !isLocalBindHost(HOST);
}

function routeHasDedicatedTokenAuth(pathname) {
  return HOOK_AUTHED_WRITE_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

function requireAppTokenWhenExposed(req, res, next) {
  if (!serverExposesNonLocalBind() || isLoopbackClient(req)) return next();
  if (verifyAppToken(req, APP_TOKEN)) return next();
  return res.status(401).json({ error: 'Invalid or missing Orchestra app token' });
}
const VALID_STATUSES = new Set(['todo', 'waiting', 'done']);
const VALID_COLORS = new Set([
  'teal',
  'purple',
  'coral',
  'blue',
  'amber',
  'gray',
  'rose',
  'emerald',
  'indigo',
  'magenta',
  'lime',
  'orange',
  'cyan',
  'slate',
]);
const VALID_WORKSPACE_SOURCES = new Set(['local', 'ssh']);
function resolveHookToken(envName, provider) {
  const fromEnv = process.env[envName];
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim();
  return getOrCreateHookToken(provider);
}
// Codex-family hold policy for live serving (lib/codex_tracker.js CODEX_HOLD_POLICY, hold-v2).
const { CODEX_HOLD_POLICY, CODEX_STOP_SETTLE_MS, codexWakeupHoldPolicy } = require('./lib/codex_tracker');
// P3 per watch: the heartbeat settle only where the row serves native_schedules, else the legacy hold.
const codexWakeupPolicyFor = (wt) => codexWakeupHoldPolicy(CODEX_HOLD_POLICY, wt, require('./lib/live_feed_stats').platformIdForWatch(wt));
const codexHookStore = createCodexHookStore({ token: resolveHookToken('CODEX_HOOK_TOKEN', 'codex'), holdPolicy: CODEX_HOLD_POLICY });
const claudeHookStore = createClaudeHookStore({
  token: resolveHookToken('CLAUDE_HOOK_TOKEN', 'claude'),
  // Hold policy v2: a running sub-agent holds with no timer; other background work and
  // self-scheduled wake-ups settle on the ordinary debounce, then Done beside the census /
  // native schedules. Current policy is explicit so historical recording replay retains its
  // original holds (claudeRecordingHoldPolicy).
  backgroundPolicy: require('./lib/claude_background_tasks').HOLD_POLICY,
  requireEmptySessionCronsForStop: true,
  // A "busy" Stop (running background tasks / pending crons) is held this long before the
  // watch flips to done; an idle Stop clears immediately. Resume within the window stays
  // tracking; after it, "done" was shown and tracking re-arms (flicker). Tunable via env.
  stopDebounceMs: Number.parseInt(process.env.CLAUDE_STOP_DEBOUNCE_MS || '', 10) || 15000,
  // Under hold-v2 the tiered holds below govern no new Stop; they stay configured for the
  // pre-v2 policies the store still implements.
  // Busy-hold backstop for a Stop that leaves a background SHELL task running (store default
  // 30min). The cap is the crash/eternal-task BACKSTOP, not the clearing mechanism — the
  // task-exit notification is the real completion signal. Tunable while the telemetry below
  // gathers real resolution data.
  backgroundTaskHoldMs: Number.parseInt(process.env.CLAUDE_BACKGROUND_TASK_HOLD_MS || '', 10) || undefined,
  // Todo-tiered busy-holds (store defaults 3min / 5min): the backstop above only governs a busy
  // Stop whose session still has pending/in_progress todos (stated remaining work); a completed
  // todo list holds todoDoneHoldMs, a session that never wrote todos holds noTodoHoldMs.
  todoDoneHoldMs: Number.parseInt(process.env.CLAUDE_TODO_DONE_HOLD_MS || '', 10) || undefined,
  noTodoHoldMs: Number.parseInt(process.env.CLAUDE_NO_TODO_HOLD_MS || '', 10) || undefined,
  // Busy-hold resolution telemetry, only for the installed app's board (~/.orchestra/stable or port 47824): grep
  // server logs for [claude-busy-hold]. resumed = task-exit inside the hold; cap_expired = no signal (eternal task
  // or dead session). Off for every other board, so a server run in a terminal stays quiet.
  onBusyHoldEvent: isStableInstance()
    ? (info) => {
        console.log(
          `[claude-busy-hold] ${info.resolution} session=${info.session_id} elapsed_ms=${info.elapsed_ms} hold_ms=${info.hold_ms} todo_state=${info.todo_state}`
        );
      }
    : undefined,
});
// Lossless raw-hook tap: keeps exact /event bodies briefly so a signal-recording
// session can capture them verbatim. In-memory only; never persisted by the server.
const hookEventLog = createHookEventLog();
const ordinaryClaudeAccepted = require('./lib/claude_ordinary_content_acceptance').create();
const codeServingReplay = require('./lib/claude_code_serving_replay_context');
const liveFeedArchiveStore = codeServingReplay.createServerArchive();
const liveFeedProviderHistoryLoader = createLocalProviderHistoryLoader();
// Live-feed core: normalized per-task LiveTurnEvent rings, restored from a binding-scoped bounded
// local archive and provider-owned local artifacts, then lazily advanced from the raw hook tap.
// Additive-only beside /api/state (plain mode never calls it).
// `liveFeedTailAdapters` is held by reference so Phase-2b pull adapters (which need the service's
// ring) can be pushed AFTER the service is built; the service iterates it each poll.
const liveFeedTailAdapters = [];
const productionRecordingObserver = require('./lib/production_recording').recordingObserverFromEnvironment();
process.once('exit', () => productionRecordingObserver?.close({incompleteReason:'process-exit-before-drain'}));
const claudeCli317ChildCompletionSource=require('./lib/claude_cli317_child_completion_source').create({
  holdPolicy:require('./lib/claude_background_tasks').HOLD_POLICY,stopSettleMs:Number.parseInt(process.env.CLAUDE_STOP_DEBOUNCE_MS||'',10)||15000,
  getState:()=>storage.getState(),
  isTaskCurrent:(task,watch)=>task.watch_tracking===watch&&(storage.getState().projects||[]).some(p=>p.tasks?.includes(task)),
  hookEventLog,getHookSnapshots:()=>claudeHookStore.listSnapshots(),
  onObservation:payload=>productionRecordingObserver?.('claude-background-source',payload),
});
process.once('exit',()=>claudeCli317ChildCompletionSource.close());
const liveFeedService = createLiveFeedService({
  isTaskCurrent: task => (storage.getState().projects || []).some(project => (project.tasks || []).includes(task)),
  recordingObserver: productionRecordingObserver,
  hookEventLog,
  ordinaryClaudeBodyAccepted: body => ordinaryClaudeAccepted.has(body),
  historyStore: liveFeedArchiveStore,
  providerHistoryLoader: liveFeedProviderHistoryLoader,
  tailAdapters: liveFeedTailAdapters,
});
const codeServingContext = codeServingReplay.createServerContext({ring:liveFeedService.ring,historyStore:liveFeedArchiveStore,tailAdapters:liveFeedTailAdapters});
// Phase-2b codex rollout-tail NOTES adapter (mid-turn agent_message → note). Default ON; disable
// with ORCHESTRA_LIVEFEED_CODEX_ROLLOUT_NOTES=0 for SSH-frugal setups (local tail is ~free and
// bounded — 385 B/s measured, post-done growth 0). The off-switch forces ZERO reads.
liveFeedTailAdapters.push(createCodexRolloutNotesAdapter({ ring: liveFeedService.ring,
  recordingObserver: productionRecordingObserver ? (kind, payload) => productionRecordingObserver(kind, payload) : null }));
// Codex unified-exec background terminals (CLI/Desktop/plugin, local): a census read from the
// linked thread's whole rollout plus a producer-alive check. The qualified local Cursor plugin uses its native IPC command state for exits;
// jobs stay independent of Done. See lib/codex_background_tasks.js.
const codexBackgroundAdapter = require('./lib/codex_background_tasks').createCodexBackgroundTaskAdapter({
  questionRecordingObserver: () => productionRecordingObserver,
  platformIdForWatch: require('./lib/live_feed_stats').platformIdForWatch,
  onObservation: payload => productionRecordingObserver?.('background-input', { ...payload, source_kind: 'codex-rollout' }),
  captureQuestionScope: (id,watch) => {
    const state=storage.getState(),matches=(state.projects || []).flatMap(p=>p.tasks || []).filter(t=>t.id===id && (t.paused_watch_tracking===watch||t.watch_tracking===watch));
    if(matches.length!==1)return null;
    return matches[0].paused_watch_tracking===watch ? require('./lib/watch_tracker').captureCodexPluginQuestionScope(matches[0],watch,{
      getState:()=>storage.getState(),getCodexCompletionHint:w=>codexHookStore.getCompletionHintForTracking(w),now:Date.now,
    }) : require('./lib/watch_tracker').captureCodexPluginQuestionAcquisitionScope(matches[0],watch,state);
  },
  onQuestionInterruption: (id,scope,receipt,consume) => {
    const changed=require('./lib/watch_tracker').applyCodexPluginQuestionInterruption(scope,receipt,consume);
    if(changed) Promise.resolve(storage.save()).catch(error=>console.error('[codex-question] save failed:',error));
    return changed;
  },

  onNativeSource: payload => productionRecordingObserver?.('background-native-source', { source_kind: 'codex-rollout', ...payload }),
});
// hold-v2 P2: confirmed-running background jobs of a codex watch's task, from the same census the
// feed serves (0 for a binding the census does not cover; never a read of its own).
function codexBackgroundRunningCount(wt, taskId) {
  if (!wt || taskId == null || !require('./lib/codex_background_tasks').isCodexCensusWatch(wt, require('./lib/live_feed_stats').platformIdForWatch(wt))) return 0;
  try { return codexBackgroundAdapter.snapshot(taskId, wt).filter((job) => job.confirmed_running === true).length; } catch { return 0; }
}
liveFeedTailAdapters.push({ ...codexBackgroundAdapter,
  pump: (id, wt) => codexBackgroundAdapter.pump(id, wt),
  codexBackgroundTasks: (taskId, watch) => codexBackgroundAdapter.snapshot(taskId, watch),
  codexBackgroundSourceStatus: (taskId, watch) => codexBackgroundAdapter.sourceStatus(taskId, watch),
});
// grok CLI background commands (local): the session's updates.jsonl launch/roster/exit records plus
// a live-producer check; jobs are listed beside Done (lib/grok_background_tasks.js).
const grokBackgroundAdapter = require('./lib/grok_background_tasks').createGrokBackgroundTaskAdapter({
  onObservation: payload => productionRecordingObserver?.('background-input', { ...payload, source_kind: 'grok-updates' }),
  onNativeSource: payload => productionRecordingObserver?.('background-native-source', { source_kind: 'grok-updates', ...payload }),
});
// grok CLI producer liveness (local and SSH watches): an open turn whose grok process is gone (no
// holder of the session's events.jsonl across >= 3 checks / 30 s, no new records) clears Cancelled;
// SSH watches run the holder check on the remote host through the shared remote tracker's SSH runner.
// Each check is recorded for deterministic replay (lib/grok_producer_liveness.js).
const grokProducerLiveness = require('./lib/grok_producer_liveness').createGrokProducerLiveness({
  onObservation: payload => productionRecordingObserver?.('background-native-source', payload),
});
// grok CLI 2.0.9 ("unified" agent-host store, lib/grok_unified_live_adapter.js): a watch whose session
// dir has the unified shape is fed and censused by this adapter; every other grok watch stays on the
// legacy adapters (the choice is by the session dir's shape, never by a build).
// Its census inputs reach the production trace as background-native-source rows (source_kind grok-unified-store).
const grokUnifiedTail = require('./lib/grok_unified_live_adapter').createGrokUnifiedSessionTailAdapter({ ring: liveFeedService.ring,
  recordingObserver: productionRecordingObserver ? (kind, payload) => productionRecordingObserver(kind, payload) : null });
liveFeedTailAdapters.push({ ...grokBackgroundAdapter,
  pump: (id, wt) => (grokUnifiedTail.claims(wt) ? undefined : grokBackgroundAdapter.pump(id, wt)),
  grokBackgroundTasks: (taskId, watch) => (grokUnifiedTail.claims(watch)
    ? grokUnifiedTail.grokBackgroundTasks(taskId, watch) : grokBackgroundAdapter.snapshot(taskId, watch)),
  grokBackgroundSourceStatus: (taskId, watch) => (grokUnifiedTail.claims(watch)
    ? grokUnifiedTail.grokBackgroundSourceStatus(taskId, watch) : grokBackgroundAdapter.sourceStatus(taskId, watch)),
});
// ChatGPT Work rollout adapter (Megalist C18): Work fires no hooks, so a Work task's whole feed —
// prompt, tool rows, assistant notes, permission gates, the turn-end stop — is read from its own
// rollout, new bytes only, with the same reader the cold-open history uses. Local only, bounded,
// path-guarded, fail-safe; only watches carrying the link-time Work stamp. Off switch
// ORCHESTRA_LIVEFEED_CHATGPT_WORK_ROLLOUT=0.
liveFeedTailAdapters.push(createChatGptWorkRolloutAdapter({ ring: liveFeedService.ring }));
// Phase-2b cowork audit-tail adapter (Lane D): claude_cowork has NO raw hook slice, so its ring is
// filled from the T3-capable audit.jsonl (prompt/note/tool/gate/stop). Read-only, bounded, poll-
// guarded, FAIL SAFE (unlinked/unreadable ⇒ lifecycle-only). Local cowork watches; the audit is on
// the same machine as the desktop app.
liveFeedTailAdapters.push(createCoworkAuditTailAdapter({ ring: liveFeedService.ring }));
// ChatGPT server conversations (desktop Chat, Work in the cloud) live feed: the bound conversation's
// turn-end notes, tool rows, final text and stated model/effort from the app's HTTP cache, for the
// binding's current turn only. Each app configures it with its own tracker (buildApp), so a disposable
// test server never reads the real app.
const chatGptServerFeedAdapter = createChatGptServerFeedAdapter({ ring: liveFeedService.ring });
liveFeedTailAdapters.push(chatGptServerFeedAdapter);
liveFeedTailAdapters.push(require('./lib/live_feed_cowork_child_tail').createCoworkChildSourceTail({
  ring:liveFeedService.ring, recordingObserver:productionRecordingObserver,
}));
// U10/U11 Claude Code stats (lib/live_feed_stats/claude.js): the transcript's effort and context
// reading. Local: bounded new-bytes read of the linked transcript. SSH tracking was removed: an SSH
// watch's final window is never read (an explicit null, so the lib's own remote reader never runs).
// Off switch ORCHESTRA_LIVEFEED_CLAUDE_TRANSCRIPT_STATS=0.
const claudeTranscriptStatsTail = createClaudeTranscriptStatsTail({ ring: liveFeedService.ring, recordingObserver: productionRecordingObserver,
  readRemoteWindow:async()=>null,
  isTaskCurrent: task => (storage.getState().projects || []).some(project => (project.tasks || []).includes(task)),
});
liveFeedTailAdapters.push(claudeTranscriptStatsTail);
// R2c grok session-tail adapter: grok has NO raw hook slice (fake-HOME shim keeps the vendor-bug
// claude/cursor taps quiet), so its ring is filled from the LIVE per-session events.jsonl
// (register + kind-level gates + turn-end stop text = the declared tier-1 cell). Read-only,
// bounded, poll-guarded, FAIL SAFE. SSH watches use the shared native remote reader.
liveFeedTailAdapters.push(createGrokSessionTailAdapter({ ring: liveFeedService.ring }));
liveFeedTailAdapters.push({ prime: grokUnifiedTail.prime, pump: grokUnifiedTail.pump, drop: grokUnifiedTail.drop, size: grokUnifiedTail.size });
// Phase-2b agy/gemini transcript_full.jsonl tail adapter: prompt rows (real turn boundaries),
// PLANNER_RESPONSE notes, toolSummary/toolAction purpose enrichment, ASK_QUESTION answers.
// Hooks stay authoritative for the question gate (payload is hook-carried — agy-2b-notes.md §1);
// the tail NEVER opens a permission gate (that channel is DB-only). Default ON; disable with
// ORCHESTRA_LIVEFEED_AGY_TRANSCRIPT_TAIL=0. SSH watches use the injected bounded remote reader.
liveFeedTailAdapters.push(createAgyTranscriptTailAdapter({
  ring: liveFeedService.ring,
  getHookRows: () => hookEventLog.since('gemini', 0),
}));
// AGY-family (app/cli/plugin/ide) background-command census from the conversation DB's live step status
// (2 running, 3 finished, 6 cancelled, 7 error). SSH watches are 'unavailable'. Off switch
// ORCHESTRA_LIVEFEED_AGY_BACKGROUND=0. See lib/agy_background_tasks.js.
const agyBackgroundTasks = require('./lib/agy_background_tasks');
const agyBackgroundAdapter = agyBackgroundTasks.createAgyBackgroundTaskAdapter({
  getNestedChildIds: agyNestedChildIds,
  captureCompletedTimers: !!productionRecordingObserver,
  isEnabled: () => process.env.ORCHESTRA_LIVEFEED_AGY_BACKGROUND !== '0',
  onObservation: payload => productionRecordingObserver?.('background-input', payload),
  onNativeSource: payload => productionRecordingObserver?.('background-native-source', {...payload, source_kind:'agy-conversation-db'}),
});
liveFeedTailAdapters.push({ ...agyBackgroundAdapter,
  // The service's third pump argument is its clock; this adapter keeps its own.
  pump: (taskId, watch) => agyBackgroundAdapter.pump(taskId, watch),
  isAgyBackgroundWatch: agyBackgroundTasks.isAgyBackgroundWatch,
  agyBackgroundTasks: (taskId, watch) => agyBackgroundAdapter.snapshot(taskId, watch),
  agyBackgroundSourceStatus: (taskId, watch) => agyBackgroundAdapter.sourceStatus(taskId, watch),
  agyBackgroundEndedTasks: (taskId, watch) => agyBackgroundAdapter.endedSnapshot(taskId, watch),
  agyBackgroundRefresh: (taskId, watch) => agyBackgroundAdapter.refresh(taskId, watch),
});
// U11 context meters read ONCE per turn end (never continuous polling): agy-cli/agy-app from
// the local conversation DB's newest gen_metadata row, plus agy's model-suffix effort fallback (off
// switch ORCHESTRA_LIVEFEED_AGY_USAGE=0). See lib/live_feed_stats/agy.js.
liveFeedTailAdapters.push(require('./lib/live_feed_stats/agy').createAgyUsageAdapter({ ring: liveFeedService.ring }));
// Each AGY frontend reads only its own language server; watches of other frontends are refused.
for (const frontend of ['agy-app', 'agy-ide', 'agy-plugin']) liveFeedTailAdapters.push(codeServingContext.createAgyAccount({
  ring: liveFeedService.ring, frontend,
  ...(frontend === 'agy-plugin' ? { getProducerReceipt: wt => geminiHookStore.getPluginProducerReceiptForTracking(wt) } : {}),
}));
liveFeedTailAdapters.push(require('./lib/live_agy_cli_todo_adapter').createAgyCliNativeTodoAdapter({
  ring: liveFeedService.ring,
  getSnapshot: wt => geminiHookStore.getAgyCliNativeTodoSnapshotForTracking(wt),
  getHookHeader: (snapshot,wt) => geminiHookStore.getAgyCliNativeTodoHookHeader(snapshot,wt),
}));
liveFeedTailAdapters.push(require('./lib/agy_native_todo').createAgyNativeTodoAdapter({
  ring: liveFeedService.ring,
  getSnapshot: wt => geminiHookStore.getActiveGenerationForTracking(wt),
}));
// SubagentFeedParity Lane 1 (Item 2): LIVE per-child transcript tails — the live analogs of the
// offline replay adapters, SOURCE plumbing that feeds the shared child extractors + applyChildFacts.
//   - claude (ENRICH): tails each ring/roster-CORROBORATED child's subagents/agent-<id>.jsonl +
//     sibling meta.json (discovered from the parent watch's transcript_path via Lane 0's layout). The
//     corroboration guard stays the single authority — a phantom-stop id is never tailed. Off-switch
//     ORCHESTRA_LIVEFEED_CLAUDE_CHILD_TAIL=0.
//   - agy (ADMIT): discovers children from the parent's INVOKE_SUBAGENT tree and tails each child's
//     brain transcript_full.jsonl (notes + tool-start + cancellation), with native idle-hook done; header/model
//     absent-honest). summaries-db is FALSIFIED, referenced nowhere. Off-switch
//     ORCHESTRA_LIVEFEED_AGY_CHILD_TAIL=0.
// Both: LRU-bounded, per-child debounced, offset-incremental, fail-safe per child, path-allowlisted,
// Claude and agy also read SSH child transcripts through the normal bounded transport.
// They never run in the offline sweep.
const claudeChildLiveTail = createClaudeChildLiveTail({ ring: liveFeedService.ring, recordingObserver: productionRecordingObserver });
liveFeedTailAdapters.push(claudeChildLiveTail);
const agyChildLiveTail = codeServingContext.createAgyChild({
  ring: liveFeedService.ring,
  // W65 (recording only): one continuity diagnostic row per attempt, through the same production recorder path as
  // R28-1's agy_native_read_diagnostic (trace kind 'financial-input', its own payload.source_kind). Off without a recorder.
  recordingObserver: productionRecordingObserver ? (kind, payload) => {
    try { productionRecordingObserver('financial-input', { ...payload, source_kind: kind }); } catch { /* never changes serving */ }
  } : null,
  getPausedQuestionResume: (taskId,tracking) => {
    const tasks=(storage.getState().projects || []).flatMap(project=>project.tasks || [])
      .filter(task=>task.id===taskId);
    return tasks.length===1 ? getAgyPausedQuestionResume(tasks[0],tracking) : null;
  },
  getChildHookRows: (_tracking, sinceIso) => hookEventLog.since('gemini', sinceIso),
  appChildPermission: true,
  // A child that emits no hooks ends its lane on its own summaries row (lib/agy_child_summary_state.js).
  getHooklessChildState: (tracking, childId) => agyChildSummaryTracker.read(tracking, [childId]).get(String(childId || '').toLowerCase()) || null,
  getSnapshot: (tracking) => geminiHookStore.getActiveGenerationForTracking(tracking),
});
liveFeedTailAdapters.push(agyChildLiveTail);
//   - grok (ADMIT): grok fires no child hooks, so children are admitted from the PARENT updates.jsonl
//     subagent_spawned/finished bookends (offset-incremental) and each admitted child's own session
//     dir is tailed for content (the ready createGrokChildSessionAdapter). Off-switch
//     ORCHESTRA_LIVEFEED_GROK_CHILD_TAIL=0. SSH uses the same remote snapshot and child scope.
liveFeedTailAdapters.push(createGrokChildLiveTail({ ring: liveFeedService.ring }));
// §3.1 terminal output capture: enrich a linked terminal PROCESS watch (tier 0 → 2) with command
// lifecycle (the register) + output tail (notes). PUSH-driven — a companion producer (Cursor
// shell-integration extension; Terminal.app/iTerm2 pollers; file-redirect fallback) POSTs to
// /api/terminal/event. Unlike the file-tail adapters this one also owns the ingest buffer + token.
// Disable with ORCHESTRA_LIVEFEED_TERMINAL=0.
const terminalTailAdapter = createTerminalTailAdapter({
  ring: liveFeedService.ring,
  token: resolveHookToken('TERMINAL_TOKEN', 'terminal'),
  // Match a picker-linked process watch (keyed on the child's tty) to the extension's output
  // (tagged with the terminal's shell pid) by resolving that pid → its controlling tty.
  resolveTty: (pid) => resolveTtyForPid(pid),
  ...(IS_LITE ? { readTerminalText: (_tty, pid) =>
    require('./lib/terminal_session_log').readTerminalLog(pid, { dir: liteTerminalLogDir() }) } : {}),
});
liveFeedTailAdapters.push(terminalTailAdapter);
const geminiHookStore = createGeminiHookStore({ token: resolveHookToken('GEMINI_HOOK_TOKEN', 'gemini'),
  // A 1.5.14 queued child approval opened by the child's own PreToolUse reaches the hook tap then (lib/agy_cli_approval_queue.js).
  onAgyQueuedApprovalOpened: (body) => hookEventLog.push('gemini', body) });
// Test/diagnostic toggle: when set, the only agy-cli "done" completion is the primary
// Stop+fullyIdle+NO_TOOL_CALL hook — the secondary idle-quiescence and transcript-done paths
// are disabled. Lets the harness confirm which runs the primary done signal does (not) fire on.
// Read once at startup (poller wiring), so the dev server must be (re)started with the env set.
const AGY_PRIMARY_DONE_ONLY = /^(1|true|yes)$/i.test(String(process.env.ORCHESTRA_AGY_PRIMARY_DONE_ONLY || ''));
if (AGY_PRIMARY_DONE_ONLY) {
  console.warn('[orchestra] ORCHESTRA_AGY_PRIMARY_DONE_ONLY is set — agy-cli secondary done paths (idle-quiescence + transcript-done) are DISABLED.');
}

function createGeminiSubAgentIdCollector() {
  const cache = new Map();
  const cacheKey = (source, host, transcriptPath) =>
    `${source === 'ssh' ? 'ssh' : 'local'}:${host || ''}:${transcriptPath || ''}`;
  const readDirectChildren = (ideTracking, transcriptPath) => {
    const source = ideTracking?.source === 'ssh' ? 'ssh' : 'local';
    const host = source === 'ssh' ? String(ideTracking?.host || '').trim() : '';
    const key = cacheKey(source, host, transcriptPath);
    if (source === 'ssh') return cache.get(key)?.children || [];
    try {
      const st = fs.statSync(transcriptPath);
      const cached = cache.get(key);
      if (cached && cached.mtimeMs === st.mtimeMs) return cached.children;
      const children = parseSubAgentChildren(fs.readFileSync(transcriptPath, 'utf8'), { includeCreatedAt: true });
      cache.set(key, { mtimeMs: st.mtimeMs, children });
      return children;
    } catch {
      return [];
    }
  };
  const collect = (ideTracking, { createdAfterMs = 0 } = {}) => {
    if (!ideTracking || !ideTracking.transcript_path) return [];
    const ids = [];
    const seen = new Set();
    const visited = new Set();
    const queue = [ideTracking.transcript_path];
    while (queue.length) {
      const p = queue.shift();
      if (!p || visited.has(p)) continue;
      visited.add(p);
      for (const child of readDirectChildren(ideTracking, p)) {
        if (child.conversationId && !seen.has(child.conversationId)
          && (!createdAfterMs || Date.parse(child.createdAt || '') > createdAfterMs)) {
          seen.add(child.conversationId);
          ids.push(child.conversationId);
        }
        if (child.transcriptPath) queue.push(child.transcriptPath);
      }
    }
    return ids;
  };
  return { collect };
}

const geminiSubAgentIds = createGeminiSubAgentIdCollector();
const geminiCollectSubAgentIds = (ideTracking, options) => geminiSubAgentIds.collect(ideTracking, options);

// Resolve the on-disk transcript for a hook snapshot so we can read its INVOKE_SUBAGENT children.
// agy-cli snapshots carry transcript_path directly. agy-app snapshots are reconstructed from DB
// signals and carry only session_id, so we rebuild the brain transcript path from the conversation
// id (both agy-cli and agy-app write the same brain/<id>/.system_generated/logs/transcript.jsonl).
function localAgySnapshotTranscriptPath(snap) {
  if (snap && typeof snap.transcript_path === 'string' && snap.transcript_path.trim()) {
    return snap.transcript_path.trim();
  }
  const sid = String(snap?.session_id || '').trim();
  if (!sid) return '';
  for (const brainRoot of getAntigravityBrainRoots(process.env.HOME || undefined)) {
    const candidate = transcriptPathFromArtifactDirectory(path.join(brainRoot, sid), process.env.HOME || undefined);
    try {
      if (candidate && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // try the next brain root
    }
  }
  return '';
}

// Union of every agy sub-agent conversation id reachable from the given snapshots' transcripts.
// Sub-agents get their own hook snapshot, so the picker uses this to drop them and only show
// top-level runs. SSH snapshots resolve via the collector's cache (populated during polling);
// local snapshots (agy-cli and agy-app) read the brain transcript directly.
function geminiSubAgentSessionIdSet(snapshots) {
  const ids = new Set();
  for (const snap of Array.isArray(snapshots) ? snapshots : []) {
    if (!snap) continue;
    const isRemote = !!snap.remote_host;
    // Remote app snapshots have no local transcript and no resolvable brain path; rely on cache.
    const transcriptPath = isRemote ? snap.transcript_path : localAgySnapshotTranscriptPath(snap);
    if (!transcriptPath) continue;
    const ideTracking = {
      transcript_path: transcriptPath,
      source: isRemote ? 'ssh' : 'local',
      host: snap.remote_host || null,
    };
    for (const id of geminiCollectSubAgentIds(ideTracking)) {
      if (id) ids.add(String(id).trim().toLowerCase());
    }
  }
  return ids;
}
// agy-cli: a held pause moves to the gate actually pending (lib/watch_tracker.js handOffAgyCliHeldGate), and a parent
// cancel while a sub-agent still waits on a gate keeps the row Blocked (holdAgyCliTreeCancel: reads the local DB tracker).
let geminiHeldGateDeps = null;
const heldGateDeps = () => geminiHeldGateDeps ||= buildGeminiPollerDeps({ hookStore: geminiHookStore, hooksEnabled: true,
  subAgentIds: geminiCollectSubAgentIds, dbStatusForWatch: (wt) => (wt?.source === 'ssh' ? null : agyDbStatusTracker),
  childSummaryState: (wt, ids) => agyChildSummaryTracker.read(wt, ids) });
const geminiHookApplyOptions = () => ({
  subAgentIds: geminiCollectSubAgentIds,
  handOffHeldGate: (task, wt, pausedAtMs) => handOffAgyCliHeldGate(task, wt, heldGateDeps(), pausedAtMs),
  holdTreeCancel: (task, wt, cancelSnapshot) => holdAgyCliTreeCancel(task, wt, cancelSnapshot, heldGateDeps()),
  holdWorkingTreeCancel: (wt, cancelSnapshot) => holdAgyCliWorkingTreeCancel(wt, cancelSnapshot, heldGateDeps()),
  resolutionUnderCancel: (wt, snapshot) => agyCliResolutionUnderCancel(wt, snapshot),
  carriedResolution: (wt, snapshot) => agyCliCarriedResolution(wt, snapshot),
  // A sub-agent that emits no hooks and is natively still running holds the parent's own fully-idle Stop (the poller's
  // primary hint completes the watch once the tree is quiet).
  hooklessChildrenHold: (wt) => {
    const ids = geminiCollectSubAgentIds(wt);
    if (!ids.length) return false;
    const tracker = wt?.source === 'ssh' ? null : agyDbStatusTracker;
    let dbStatusByConv = null;
    try { dbStatusByConv = tracker.read([String(wt.session_id || '').trim(), ...ids].filter(Boolean), Date.now()); } catch {}
    return geminiHookStore.hooklessChildrenHold(wt, { subAgentIds: ids, dbStatusByConv,
      childSummaries: agyChildSummaryTracker.read(wt, ids), holdPolicy: AGY_HOLD_POLICY });
  },
  // hold-v2: a fully idle Stop that leaves its own background command RUNNING is held by the stop hold; the
  // poller's primary hint completes it (basis stop-hold) once the hold has passed.
  stopHold: (wt) => {
    const tracker = wt?.source === 'ssh' ? null : agyDbStatusTracker;
    let dbStatusByConv = null;
    try { dbStatusByConv = tracker.read([String(wt.session_id || '').trim()].filter(Boolean), Date.now()); } catch {}
    return geminiHookStore.agyStopHoldForTracking(wt, { dbStatusByConv, holdPolicy: AGY_HOLD_POLICY }) != null;
  },
  resumeTask: (task, pausedWt) => resumeWatchTracking(task, pausedWt, applyTaskStatusChange),
});

function nowIso() {
  return new Date().toISOString();
}

function rollUpSnapshotsForPicker(provider, snapshots) {
  if (provider !== 'codex') return Array.isArray(snapshots) ? snapshots : [];
  return filterCodexPickerSnapshots(snapshots);
}

function geminiRunActivityMs(run) {
  if (!run || typeof run !== 'object') return 0;
  return Math.max(
    Date.parse(run.updated_at || '') || 0,
    Date.parse(run.last_activity_at || '') || 0,
    Number.isFinite(run.mtime_ms) ? run.mtime_ms : 0
  );
}

function geminiRunMatchesSnapshot(run, snap) {
  if (!run || !snap) return false;
  const runSession = typeof run.session_id === 'string' ? run.session_id.trim() : '';
  const snapSession = typeof snap.session_id === 'string' ? snap.session_id.trim() : '';
  if (runSession && snapSession && runSession === snapSession) return true;
  const runTranscript = typeof run.transcript_path === 'string' ? run.transcript_path.trim() : '';
  const snapTranscript = typeof snap.transcript_path === 'string' ? snap.transcript_path.trim() : '';
  return !!(runTranscript && snapTranscript && runTranscript === snapTranscript);
}

function annotateGeminiPermissionState(runs, snapshots) {
  const permissionSnaps = (Array.isArray(snapshots) ? snapshots : []).filter(
    (snap) =>
      (snap?.event_name === 'Notification' && snap.notification_type === 'ToolPermission') ||
      snap?.permission_pending === true
  );
  if (!permissionSnaps.length) return Array.isArray(runs) ? runs : [];
  return (Array.isArray(runs) ? runs : []).map((run) => {
    const snap = permissionSnaps.find((candidate) => geminiRunMatchesSnapshot(run, candidate));
    if (!snap) return run;
    const snapMs = Date.parse(snap.updated_at || '') || 0;
    const runMs = geminiRunActivityMs(run);
    const permissionStillPending = !snapMs || !runMs || runMs < snapMs;
    return {
      ...run,
      notification_type: permissionStillPending ? 'ToolPermission' : '',
    };
  });
}

// Stamp `held` on codex picker rows whose watch is still holding: an open sub-agent
// (spawn_agent worker still working) or a pending self-scheduled heartbeat/wakeup. The hold lives
// in the store's subagent/heartbeat maps (consulted only by the completion sweep), so the Stop
// snapshot reads generating:false/completion_hint:true and the row would otherwise vanish.
function annotateCodexHeldState(runs) {
  if (!Array.isArray(runs) || !runs.length) return runs || [];
  return runs.map((run) => {
    if (!run || run.held === true) return run;
    const held = codexHookStore.hasOpenSubagentWork(run, { display: true }) || codexHookStore.hasPendingHeartbeat(run);
    return held ? { ...run, held: true } : run;
  });
}

// Local codex rollout discovery for the picker (in-flight generation fix). Bounded: the mtime
// prefilter keeps the scan to rollouts touched within the active-generation stale window (a
// generating run necessarily has a recent mtime) even though ~/.codex/sessions holds ~1000
// rollouts. Debounced: the picker polls ~700ms while open, so rapid polls share one scan via the
// short-TTL memo (a result ~a second stale is fine). Fail-safe: any disk trouble contributes zero
// discovered rows and never blocks the endpoint, mirroring the ssh discovery fallback.
const LOCAL_CODEX_DISCOVERY_TTL_MS = 1500;
const discoverLocalCodexRunsForPicker = wrapShortTtlMemo(
  () => discoverCodexRuns(undefined, { recentOnlyMs: ACTIVE_GENERATION_STALE_MS }).catch(() => []),
  LOCAL_CODEX_DISCOVERY_TTL_MS
);

async function listCodexRunsFromHookStore(project, source) {
  const rolledUp = rollUpSnapshotsForPicker('codex', codexHookStore.listSnapshots());
  const localWorkspaces = (project.cursor_workspaces || [])
    .filter((item) => item && item.source === 'local' && typeof item.workspace_path === 'string')
    .map((item) => item.workspace_path.trim())
    .filter(Boolean);

  if (source !== 'ssh') {
    let runs = [];
    const seenKeys = new Set();
    for (const snap of rolledUp) {
      if (!snap) continue;
      if (snap.remote_host) continue;
      if (localWorkspaces.length) {
        const ws = String(snap.workspace_path || '').trim();
        if (!anyLocalPathUnderConfiguredRoots(localWorkspaces, ws)) continue;
      }
      const run = snapshotToLocalPickerRun(snap);
      const key = run.transcript_path || run.session_id;
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      runs.push(run);
    }
    runs.sort((a, b) => (b.mtime_ms || 0) - (a.mtime_ms || 0));
    // Discovery merge: codex hook snapshots are in-memory only, so an agent that started generating
    // while Orchestra was down has no snapshot and would otherwise never appear in the picker.
    // Merged on EVERY call (not gated on zero rows — snapshots from other local runs must not
    // re-hide the missed one): discovered rows are filtered to generating-only, workspace-gated
    // like the snapshot path, and deduped against snapshot rows by transcript_path (the snapshot
    // row wins).
    const discovered = await discoverLocalCodexRunsForPicker();
    runs = mergeLocalCodexDiscoveryPickerRuns(runs, discovered, { localWorkspaces });
    const enriched = await Promise.all(runs.map((run) => enrichCodexPickerRunWithTranscript(run)));
    return { runs: annotateCodexHeldState(enriched), error: null };
  }

  return { runs: [], error: 'Codex is watched on this Mac only (SSH tracking was removed)' };
}

// Stamp `held` on agy/gemini picker rows whose watch is held on a non-quiescent sub-agent cascade:
// the parent emitted its NO_TOOL_CALL partial Stop and went quiet, but a sub-agent is still working
// (in-flight tool, working-grace) or paused on a gate / scheduled wakeup. The child hooks land on
// the child's own (excluded) snapshot, so the parent snapshot reads generating:false and the row
// would vanish. Mirrors the watch's cascadeHasRecentActivity gate. Covers agy-cli and agy-app
// (app snapshots reconstruct the brain transcript like geminiSubAgentSessionIdSet). DB-status-only
// holds with no sub-agent are a known residual (not covered here — no cascade to gate on).
function geminiPickerRunIsHeld(run, snapshots) {
  if (!run || typeof run !== 'object') return false;
  const snap = (Array.isArray(snapshots) ? snapshots : []).find((s) => geminiRunMatchesSnapshot(run, s));
  if (!snap) return false;
  const isRemote = !!snap.remote_host;
  const transcriptPath = isRemote ? snap.transcript_path : localAgySnapshotTranscriptPath(snap);
  const tracking = {
    provider: 'gemini',
    session_id: snap.session_id || run.session_id || '',
    transcript_path: transcriptPath || run.transcript_path || '',
    source: isRemote ? 'ssh' : 'local',
    host: snap.remote_host || null,
  };
  const subAgentIds = geminiCollectSubAgentIds(tracking);
  if (!subAgentIds.length) return false;
  return geminiHookStore.cascadeHasRecentActivity(tracking, { subAgentIds, holdPolicy: AGY_HOLD_POLICY });
}

function annotateGeminiHeldState(runs, snapshots) {
  if (!Array.isArray(runs) || !runs.length) return runs || [];
  return runs.map((run) =>
    run && run.held !== true && geminiPickerRunIsHeld(run, snapshots) ? { ...run, held: true } : run
  );
}

// Local agy conversation-DB discovery for the gemini picker (in-flight generation fix).
// Bounded: the reader's mtime prefilter (sinceMs = the stale window) drops untouched DBs BEFORE
// any sqlite open, and enumeration caps at 32 newest per dir even though ~/.gemini holds 900+
// historical conversation DBs. Debounced: the picker polls ~700ms while open, so rapid polls
// share one scan via the short-TTL memo. Fail-safe: any scan trouble contributes zero discovered
// rows and never blocks the endpoint (per-DB skips live inside the reader).
const LOCAL_AGY_DISCOVERY_TTL_MS = 1500;
const discoverLocalAgyRunsForPicker = wrapShortTtlMemo(
  () =>
    discoverLocalAgyRuns({
      conversationsDirs: [agyCliConversationsDirForStatus(), agyAppConversationsDirForStatus()],
    }).catch(() => []),
  LOCAL_AGY_DISCOVERY_TTL_MS
);

async function listGeminiRunsFromHookStore(project, source, options = {}) {
  const rolledUpSnapshots = rollUpSnapshotsForPicker('gemini', geminiHookStore.listSnapshots());
  const excludeSessionIds = geminiSubAgentSessionIdSet(rolledUpSnapshots);

  if (source !== 'ssh') {
    const localWorkspaces = (project.cursor_workspaces || [])
      .filter((item) => item && item.source === 'local' && typeof item.workspace_path === 'string')
      .map((item) => item.workspace_path.trim())
      .filter(Boolean);
    const snapshotRuns = pickerRunsFromGeminiSnapshots(rolledUpSnapshots, {
      source: 'local',
      localWorkspaces,
      excludeSessionIds,
    });
    const annotated = annotateGeminiPermissionState(snapshotRuns, rolledUpSnapshots);
    const enrichedRuns = annotateGeminiHeldState(
      await enrichGeminiHookPickerRuns(annotated, rolledUpSnapshots),
      rolledUpSnapshots
    );
    // Discovery merge: hook snapshots are in-memory only, so an agy run that started generating
    // while Orchestra was down has no snapshot and would otherwise never appear in the picker.
    // Merged on EVERY call (not gated on zero rows — snapshots from other local runs must not
    // re-hide the missed one) and AFTER hook/transcript enrichment: discovered rows are already
    // classified by the DB step-status channel (authoritative for agy), while the transcript
    // classifier can transiently read a mid-stream agy transcript as idle — hook rows recover
    // via their snapshot's generating flag, which discovered rows by definition lack. Deduped by
    // conversationId/transcript (hook row wins) and filtered by the same sub-agent exclusion set
    // the snapshot path applies.
    const discovered = await discoverLocalAgyRunsForPicker();
    const runs = mergeLocalGeminiDiscoveryPickerRuns(enrichedRuns, discovered, { excludeSessionIds });
    return { runs, error: null };
  }

  return { runs: [], error: 'Antigravity is watched on this Mac only (SSH tracking was removed)' };
}

// Stamp `held` on each claude picker row: a run whose watch is still holding (running sub-agent,
// bounded busy-hold shell task, cron debounce, one-shot wakeup) reads generating:false/
// completion_hint:true on its snapshot but must NOT vanish from the picker. Mirrors the watch's
// exact done-gate via claudeHookStore.snapshotHeld. Keep it visible past the generating/
// completion_hint filter levers (see the held-aware filters in server.js + public/app.js).
function annotateClaudeHeldState(runs, snapshots) {
  if (!Array.isArray(runs) || !runs.length) return runs || [];
  const snaps = Array.isArray(snapshots) ? snapshots : [];
  return runs.map((run) => {
    // Only the row's own machine can hold it (equal session ids on two hosts are two runs).
    const snap = findClaudeHookSnapshotForRun(run, snaps.filter((s) => hostScopeOf(s) === hostScopeOf(run)));
    return snap && claudeHookStore.snapshotHeld(snap) ? { ...run, held: true } : run;
  });
}

// Local claude transcript discovery for the picker (in-flight generation fix). Bounded: the
// mtime prefilter keeps the scan to transcripts touched within the active-generation stale
// window (a generating run necessarily has a recent mtime) even though ~/.claude/projects can
// hold 1000+ transcripts. Debounced: the picker polls ~700ms while open, so rapid polls share
// one scan via the short-TTL memo (a result ~a second stale is fine). Fail-safe: any disk
// trouble contributes zero discovered rows and never blocks the endpoint, mirroring the ssh
// discovery fallback in listClaudeRunsFromHookStore.
const LOCAL_CLAUDE_DISCOVERY_TTL_MS = 1500;
const discoverLocalClaudeRunsForPicker = wrapShortTtlMemo(
  () =>
    discoverClaudeRuns(undefined, { recentOnlyMs: ACTIVE_GENERATION_STALE_MS }).catch(() => []),
  LOCAL_CLAUDE_DISCOVERY_TTL_MS
);

async function ideAgentRunsPhase(observer, phase, work) {
  if (typeof observer !== 'function') return work();
  const startedAt = Date.now();
  const observe = status => {
    try {
      const observation = observer({ phase, status, started_at_ms: startedAt, elapsed_ms: Date.now() - startedAt });
      void Promise.resolve(observation).catch(() => {});
    } catch { /* Diagnostic observers cannot change discovery or its result. */ }
  };
  observe('started');
  try {
    const result = await work();
    observe('completed');
    return result;
  } catch (error) {
    observe('failed');
    throw error;
  }
}

async function listClaudeRunsFromHookStore(project, source, onPhase) {
  const snapshots = claudeHookStore.listSnapshots();
  if (source !== 'ssh') {
    const localWorkspaces = (project.cursor_workspaces || [])
      .filter((item) => item && item.source === 'local' && typeof item.workspace_path === 'string')
      .map((item) => item.workspace_path.trim())
      .filter(Boolean);
    let runs = pickerRunsFromClaudeSnapshots(snapshots, { source: 'local', localWorkspaces });
    // Discovery merge: hook snapshots are in-memory only, so an agent that started generating
    // while Orchestra was down has no snapshot and would otherwise never appear in the picker.
    // Merged on EVERY call (not gated on zero rows — snapshots from other local runs must not
    // re-hide the missed one): discovered rows are filtered to generating-only, workspace-gated
    // like the snapshot path, and deduped against snapshot rows by transcript/session (the
    // snapshot row wins).
    const discovered = await ideAgentRunsPhase(onPhase, 'claude-local-discovery', discoverLocalClaudeRunsForPicker);
    runs = mergeLocalClaudeDiscoveryPickerRuns(runs, discovered, { localWorkspaces });
    return {
      runs: annotateClaudeHeldState(await ideAgentRunsPhase(onPhase, 'claude-local-enrichment',
        () => enrichClaudeHookPickerRuns(runs, snapshots)), snapshots),
      error: null,
    };
  }
  return { runs: [], error: 'Claude Code is watched on this Mac only (SSH tracking was removed)' };
}

// The port to try after a busy one. A fallback never takes 47824, where an installed Orchestra app's board listens
// (main() already refuses 47823 and 47824 when the system picks a port): a copy started without PORT on a Mac that also
// has that app must not take its port while the app is closed. A named PORT never falls back, so it is unaffected.
const nextFallbackPort = (port) => (port + 1 === 47824 ? port + 2 : port + 1);

function findPort(startPort) {
  const strictPort = process.env.PORT != null && String(process.env.PORT).trim() !== '';
  return new Promise((resolve, reject) => {
    const tryPort = (p) => {
      const server = net.createServer();
      server.once('error', (err) => {
        if (err.code === 'EADDRINUSE') {
          if (strictPort && p === startPort) {
            reject(
              new Error(
                `Port ${p} is already in use (PORT=${process.env.PORT}). Quit the other Orchestra process: lsof -nP -iTCP:${p} -sTCP:LISTEN`
              )
            );
            return;
          }
          if (p > startPort + 50) {
            reject(new Error(`No free port found starting at ${startPort}`));
          } else {
            tryPort(nextFallbackPort(p));
          }
        } else {
          reject(err);
        }
      });
      server.once('listening', () => {
        server.close(() => resolve(p));
      });
      server.listen(p, HOST);
    };
    tryPort(startPort);
  });
}

function findProject(id) {
  return storage.getState().projects.find((p) => p.id === id);
}

function findTask(project, id) {
  return project.tasks.find((t) => t.id === id);
}

function renumber(arr) {
  arr.forEach((item, i) => {
    item.order = i;
  });
}

function applyTaskStatusChange(task, nextStatus) {
  const prev = task.status;
  if (prev === nextStatus) return;
  task.status = nextStatus;
  if (nextStatus === 'waiting') {
    // Un-checking back into a wait the task still carries keeps the original clock; a fresh
    // wait starts one.
    if (!(prev === 'done' && task.waiting_since)) task.waiting_since = nowIso();
    task.last_watch_clear = null;
    // Re-tracking (or starting a manual wait) clears any "agent finished" badge
    // and any paused watcher held for resume.
    task.watch_finished = null;
    task.paused_watch_tracking = null;
    task.completed_watch_tracking = null;
  } else if (prev === 'waiting' && nextStatus === 'todo') {
    task.waiting_since = null;
    task.watch_tracking = null;
    task.cursor_tracking = null;
  }
  if (nextStatus === 'done') {
    // The checkbox is the user's own tick, DECOUPLED from the watch lifecycle: checking a task
    // stops nothing and wipes nothing — a live watch keeps running (waiting→done keeps
    // waiting_since + the trackers), a finished/cancelled/needs-input marker keeps its pill.
    // The one thing "done" means here is the tick itself.
    task.completed_at = nowIso();
  } else if (prev === 'done') {
    task.completed_at = null;
  }
}

// Clears the whole title block at once: the bold title, provider, chat title and location.
function clearTaskTitle(task) {
  task.title = '';
  task.manual_title = '';
  task.title_provider = '';
  task.provider_kind = '';
  task.surface_kind = '';
  task.manual_location = '';
  task.location_kind = '';
  task.chat_title = '';
  task.live_chat_title = '';
}

// The single displayed value for each meta section is now the editable field itself, so a
// linked watcher writes straight into it (provider/title/location). Build a short location
// string from a watcher: the working-dir leaf.
function pathLeaf(value) {
  const v = String(value || '')
    .trim()
    .replace(/[\\/]+$/, '');
  if (!v) return '';
  if (v.includes('/')) return v.split('/').filter(Boolean).pop() || '';
  if (v.includes('\\')) return v.split('\\').filter(Boolean).pop() || '';
  if (v.includes('-')) return v.split('-').pop() || v; // cursor workspace slug (path → dashes)
  return v;
}

function watchTrackingLocationLabel(tracking, workspaceRoots = []) {
  if (!tracking || typeof tracking !== 'object') return '';
  if (isChatGptServerTracking(tracking)) return chatGptServerLocationLabel(tracking);
  if (tracking.kind === 'browser_chat') {
    try {
      return new URL(String(tracking.url || '')).hostname.replace(/^www\./, '');
    } catch {
      return '';
    }
  }
  // Claude Cowork's workspace_path is the sandbox's per-session outputs dir (leaf "outputs"),
  // not the folder the user picked. Its real "Working folders" live in working_folders — show the
  // first folder's name (with a +N suffix when several are attached).
  if (tracking.provider === 'claude_cowork' && Array.isArray(tracking.working_folders)) {
    const names = tracking.working_folders
      .map((f) => pathLeaf(String(f || '').trim()))
      .filter(Boolean);
    if (names.length) return names.length > 1 ? `${names[0]} +${names.length - 1}` : names[0];
  }
  const raw = String(
    tracking.workspace_path ||
      tracking.cwd ||
      (Array.isArray(tracking.workspace_roots) && tracking.workspace_roots[0]) ||
      (Array.isArray(tracking.workspace_slugs) && tracking.workspace_slugs[0]) ||
      ''
  ).trim();
  // A tracked terminal process is named by the WORKSPACE it runs in, the way an agent row is named
  // by the folder it was started in: `zsh` running in …/Orchestra/lib belongs to Orchestra, and the
  // picker that offered it already selected it by that same containment test. Outside every
  // registered workspace there is nothing to name it after, so its own cwd leaf stands — honest
  // about the real folder without claiming a workspace this project does not have. Agent watches
  // keep their existing leaf-of-workspace_path label untouched.
  const workspaceRoot =
    tracking.kind === 'process' ? workspaceRootForPath(workspaceRoots, raw) : '';
  const leaf = pathLeaf(workspaceRoot || raw);
  return leaf;
}

function clearTaskStuck(task) {
  task.stuck = false;
  task.blocking_task_id = null;
  delete task.stuck_until;
}

function expireTaskStuckTimer(task, now) {
  if (!task.stuck || !Number.isSafeInteger(task.stuck_until) || task.stuck_until > now) return false;
  clearTaskStuck(task);
  return true;
}

function expireStuckTimers() {
  const now = Date.now();
  let changed = false;
  for (const project of storage.getState().projects) {
    for (const task of project.tasks) {
      if (expireTaskStuckTimer(task, now)) changed = true;
    }
  }
  if (changed) storage.save();
}

// A blocking task was completed/deleted: release every task that was "stuck" on it.
function clearBlockersReferencing(project, taskId) {
  if (!project || !taskId || !Array.isArray(project.tasks)) return;
  for (const t of project.tasks) {
    if (t && t.blocking_task_id === taskId) {
      clearTaskStuck(t);
    }
  }
}

// An auto-watch completed: send the task back to the list but leave a "finished"
// marker so the UI shows the green "done" state until the user acknowledges it.
// A CHECKED task (status done, watch kept running by applyTaskStatusChange) stays checked:
// only its watch ends — the finished marker lands the same way, the tick is untouched.
function completeWatchTask(task) {
  const wt = task.watch_tracking || task.cursor_tracking || null;
  if (task.status === 'waiting') applyTaskStatusChange(task, 'todo');
  else task.waiting_since = null; // the checked task's preserved wait clock ends with the watch
  task.watch_tracking = null;
  task.cursor_tracking = null;
  // Retains the watcher in paused_watch_tracking when this was a needs-input stop.
  recordWatchFinished(task, wt);
}

function cancelWatchTask(task) {
  const wt = task.watch_tracking || task.cursor_tracking || null;
  markCancelledWatchClear(wt);
  completeWatchTask(task);
}

// User chose "Set to done" in the tracking modal — show the green "done" pill without
// crossing out the task (status stays todo).
function manualCompleteWatchTask(task) {
  const wt = task.watch_tracking || task.cursor_tracking || task.paused_watch_tracking || null;
  if (task.status === 'waiting') {
    applyTaskStatusChange(task, 'todo');
  } else if (task.status === 'done') {
    task.waiting_since = null; // a checked task's preserved wait clock ends with the watch
  }
  task.watch_tracking = null;
  task.cursor_tracking = null;
  task.paused_watch_tracking = null;
  // Manual acknowledgment always maps to the green done pill, not needs-input.
  const markerWt = wt ? { ...wt, clear_gate: null, clear_reason: null } : null;
  // An AGY Done the user declared is recorded as such (lib/agy_done_basis.js 'manual'): never an
  // idle basis, and never re-derived from the conversation's own hook rows.
  if (markerWt && markerWt.kind === 'ide_agent' && (markerWt.provider === 'gemini' || markerWt.provider === 'gemini_cli')) {
    markerWt.agy_done_basis = 'manual';
  }
  recordWatchFinished(task, markerWt);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

// NOTE/PROMPT bodies live inside task.text, but editing one token must not require the browser to
// PATCH an entire rendered snapshot. A popover can outlive the refresh that followed another token
// save; composing here against the task currently held by storage prevents that stale snapshot from
// restoring an older sibling token.
function replacePromptTokenAt(text, index, content) {
  const tokenRe = /#(NOTE|PROMPT)(?:\{\{[\s\S]*?\}\})?/g;
  const safe = String(content).replace(/\n/g, '\\n').replace(/\}\}/g, '} }');
  let current = -1;
  let replaced = false;
  const nextText = String(text).replace(tokenRe, (match, kind) => {
    current += 1;
    if (current !== index) return match;
    replaced = true;
    return safe ? `#${kind}{{${safe}}}` : `#${kind}`;
  });
  return { text: nextText, replaced };
}

function parseCommandList(body, fieldName, legacyFieldName = null) {
  if (hasOwn(body, fieldName)) {
    if (!Array.isArray(body[fieldName])) {
      throw new Error(`${fieldName} must be an array of strings`);
    }
    if (body[fieldName].some((command) => typeof command !== 'string')) {
      throw new Error(`${fieldName} must be an array of strings`);
    }
    return normalizeLaunchCommands(body[fieldName]);
  }

  if (legacyFieldName && hasOwn(body, legacyFieldName)) {
    if (typeof body[legacyFieldName] !== 'string') {
      throw new Error(`${legacyFieldName} must be a string`);
    }
    return normalizeLaunchCommands(body[legacyFieldName]);
  }

  return undefined;
}

function parseLaunchCommands(body) {
  return parseCommandList(body, 'launch_commands', 'launch_command');
}

function parseWorkspaceCommands(body) {
  return parseCommandList(body, 'workspace_commands');
}

function parseWorkspacePayload(body, legacyCommands = []) {
  if (hasOwn(body, 'workspace_items')) {
    const mergedItems = mergeWorkspaceCommands(body.workspace_items, legacyCommands);
    const workspace_items = normalizeWorkspaceItems(mergedItems);
    return { workspace_items, workspace_commands: buildWorkspaceCommands(workspace_items) };
  }
  const workspace_commands = mergeCommandLists(parseWorkspaceCommands(body) || [], legacyCommands);
  return normalizeWorkspaceState(undefined, workspace_commands);
}

function parseFocusPayload(body) {
  if (hasOwn(body, 'focus_items')) {
    const mergedItems = mergeWorkspaceCommands(body.focus_items, parseCommandList(body, 'focus_commands') || []);
    return normalizeWorkspaceState(mergedItems, []);
  }
  const focus_commands = parseCommandList(body, 'focus_commands') || [];
  return normalizeWorkspaceState(undefined, focus_commands);
}

function setTaskFocusState(task, focus) {
  task.focus_items = focus.workspace_items;
  task.focus_commands = focus.workspace_commands;
}

function mergeCommandLists(primary, legacy) {
  const commands = [];
  const seen = new Set();
  for (const command of [...normalizeLaunchCommands(primary), ...normalizeLaunchCommands(legacy)]) {
    if (seen.has(command)) continue;
    seen.add(command);
    commands.push(command);
  }
  return commands;
}

function setProjectLaunchCommands(project, commands) {
  project.launch_commands = commands;
  project.launch_command = commands[0] || '';
}

function normalizeLocalWorkspacePath(rawPath) {
  if (typeof rawPath !== 'string') throw new Error('workspace_path must be a string');
  const trimmed = rawPath.trim();
  if (!trimmed) throw new Error('workspace_path is required');
  const resolved = path.resolve(trimmed);
  if (!path.isAbsolute(resolved)) throw new Error('Local workspace_path must be absolute');
  return resolved;
}

function normalizeRemoteWorkspacePath(rawPath) {
  if (typeof rawPath !== 'string') throw new Error('workspace_path must be a string');
  const trimmed = rawPath.trim();
  if (!trimmed) throw new Error('workspace_path is required');
  if (!trimmed.startsWith('/')) throw new Error('Remote workspace_path must be absolute');
  return path.posix.normalize(trimmed);
}

function normalizeCursorWorkspace(item) {
  if (!item || typeof item !== 'object') {
    throw new Error('Each cursor_workspaces entry must be an object');
  }
  const source = item.source === 'ssh' ? 'ssh' : 'local';
  if (!VALID_WORKSPACE_SOURCES.has(source)) {
    throw new Error('cursor_workspaces source must be "local" or "ssh"');
  }
  const workspace_path =
    source === 'ssh'
      ? normalizeRemoteWorkspacePath(item.workspace_path)
      : normalizeLocalWorkspacePath(item.workspace_path);
  const out = { source, workspace_path };
  if (source === 'ssh' && item.remote_id != null && String(item.remote_id).trim()) {
    out.remote_id = String(item.remote_id).trim();
  }
  return out;
}

function normalizeProjectShape(project) {
  if (!Array.isArray(project.launch_commands)) {
    setProjectLaunchCommands(project, normalizeLaunchCommands(project.launch_command));
  } else {
    setProjectLaunchCommands(project, normalizeLaunchCommands(project.launch_commands));
  }
  if (!Array.isArray(project.workspace_commands)) {
    project.workspace_commands = [];
  } else {
    project.workspace_commands = normalizeLaunchCommands(project.workspace_commands);
  }
  try {
    const rawWorkspaceItems = Array.isArray(project.workspace_items)
      ? mergeWorkspaceCommands(project.workspace_items, project.launch_commands)
      : undefined;
    const rawWorkspaceCommands = Array.isArray(rawWorkspaceItems)
      ? []
      : mergeCommandLists(project.workspace_commands, project.launch_commands);
    const workspace = normalizeWorkspaceState(rawWorkspaceItems, rawWorkspaceCommands);
    project.workspace_items = workspace.workspace_items;
    project.workspace_commands = workspace.workspace_commands;
  } catch {
    const workspace = normalizeWorkspaceState(undefined, mergeCommandLists(project.workspace_commands, project.launch_commands));
    project.workspace_items = workspace.workspace_items;
    project.workspace_commands = workspace.workspace_commands;
  }
  project.is_backlog = !!project.is_backlog;
  if (!Array.isArray(project.tasks)) project.tasks = [];
  normalizeBatchMembership(project);
  const storedWorkspaces = project.cursor_workspaces;
  if (!Array.isArray(storedWorkspaces)) {
    project.cursor_workspaces = [];
    return;
  }
  const normalizedWorkspaces = [];
  for (const item of storedWorkspaces) {
    try {
      normalizedWorkspaces.push(reuseCanonicalDataObject(item, normalizeCursorWorkspace(item)));
    } catch {
      // Drop invalid persisted rows.
    }
  }
  project.cursor_workspaces = reuseCanonicalRowArray(storedWorkspaces, normalizedWorkspaces);
}

// A read-only state refresh preserves canonical native source watch identity, for every watch kind (W78, review
// R40; before, only Claude cloud and Cursor IDE watches): GET /api/state runs this on every task each time the app
// polls. Real normalization changes still replace the watch and withdraw source receipts.
function normalizeActiveSourceWatchTracking(watch, cursorTracking) {
  if (isRemovedSshAgentWatch(watch) || isRemovedClaudeCodeCloudWatch(watch) || isRemovedSweptWatch(watch)) return null;
  const normalized = normalizeWatchTracking(watch, cursorTracking);
  return watch && typeof watch === 'object' && isDeepStrictEqual(watch, normalized) ? watch : normalized;
}

// A paused watch keeps its identity the same way (permission leases, the link-time owner, W78).
function normalizePausedSourceWatchTracking(watch) {
  if (isRemovedSshAgentWatch(watch) || isRemovedClaudeCodeCloudWatch(watch) || isRemovedSweptWatch(watch)) return null;
  const normalized = normalizeWatchTracking(watch, null);
  return watch && typeof watch === 'object' && isDeepStrictEqual(watch, normalized) ? watch : normalized;
}

// SSH tracking was removed (2026-11-18): a saved SSH watch of any kind or provider (active, paused or
// completed) is dropped here, on load and on every state read, so it is never polled and never read as a
// local watch.
function isRemovedSshAgentWatch(watch) {
  return !!watch && watch.source === 'ssh';
}

// Claude Code cloud sessions were archived (Kaj, 2026-11-18): a Code session in Anthropic's cloud seen through
// the Claude Desktop app (claude-code-desktop-cloud) and a claude.ai/code page seen through the Chat Watch
// extension. The entry points refuse them; a saved watch of either kind (active, paused or completed) is
// dropped on load and on every state read, so it is never polled, never reads the Desktop cache and is never
// served as another surface. The browser Cowork route on claude.ai stays.
const CLAUDE_CODE_CLOUD_REFUSAL = 'Claude Code cloud sessions are not tracked';
const CLAUDE_CODE_PAGE_REFUSAL = 'Claude Code pages (claude.ai/code) are not tracked';
function isClaudeCodePageUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const url = new URL(value.trim());
    const host = url.hostname.toLowerCase();
    return (host === 'claude.ai' || host.endsWith('.claude.ai')) && /^\/code(\/|$)/.test(url.pathname);
  } catch { return false; }
}
// Entry-point sweep (Kaj, 2026-11-18): saved watches of the other archived kinds are dropped the same way, decided
// by exact tests on the watch's own fields (never the provider name alone). A watch whose kind cannot be told for
// certain stays: a Codex 'plugin' watch whose rollout names no originator, an Antigravity 'plugin' watch whose
// conversation DB cannot be read, and any watch these readers cannot reach.
const SWEEP_REFUSED_CODEX_ORIGINATORS = ['codex_vscode', 'codex-chrome-extension-sidepanel'];
// A rollout's session_meta is its first line and is never rewritten: its originator is remembered per file identity
// (path, device, inode) for the life of the process. A read that found no session_meta is never remembered.
const ROLLOUT_ORIGINATOR_MEMO = new Map();
function rolloutOriginatorOnce(file) {
  let key;
  try { const st = fs.statSync(file); key = `${file}\0${st.dev}:${st.ino}`; } catch { return ''; }
  if (ROLLOUT_ORIGINATOR_MEMO.has(key)) return ROLLOUT_ORIGINATOR_MEMO.get(key);
  const meta = codexSessionMetaFromTranscriptHead(file);
  const originator = String(meta.originator || '').trim().toLowerCase();
  if (meta.thread_id) {
    if (ROLLOUT_ORIGINATOR_MEMO.size >= 1024) ROLLOUT_ORIGINATOR_MEMO.delete(ROLLOUT_ORIGINATOR_MEMO.keys().next().value);
    ROLLOUT_ORIGINATOR_MEMO.set(key, originator);
  }
  return originator;
}
function isRemovedSweptWatch(watch) {
  if (!watch || typeof watch !== 'object') return false;
  if (watch.kind === 'notification') return true;
  if (isRemovedAnswersBrowserWatch(watch)) return true;
  if (watch.kind === 'browser_chat') return watch.provider === 'grok';
  if (watch.kind !== 'ide_agent' || (watch.source || 'local') !== 'local' || watch.host || watch.remote_host) return false;
  if (watch.provider === 'claude_cowork') return watch.execution_mode !== 'cloud' && typeof watch.audit_path === 'string' && !!watch.audit_path.trim();
  if (watch.provider === 'claude') return watch.surface === 'plugin';
  if (watch.provider === 'codex') {
    if (watch.surface === 'chrome' && watch.codex_originator === 'codex-chrome-extension-sidepanel') return true;
    if ((watch.surface !== 'plugin' && watch.surface !== 'chrome') || typeof watch.transcript_path !== 'string' || !watch.transcript_path.trim()
      || typeof codexSessionMetaFromTranscriptHead !== 'function' || typeof fs === 'undefined') return false;
    return SWEEP_REFUSED_CODEX_ORIGINATORS.includes(rolloutOriginatorOnce(watch.transcript_path.trim()));
  }
  if (watch.provider === 'gemini' || watch.provider === 'gemini_cli') {
    if (typeof require !== 'function' || typeof watch.transcript_path !== 'string' || !watch.transcript_path.trim()) return false;
    // The old Gemini CLI (Kaj, 2026-11-21): a chat file under the resolved ~/.gemini/tmp root.
    if (require('./lib/gemini_tracker').isLegacyGeminiCliTranscriptPath(watch.transcript_path)) return true;
    const agy = require('./lib/agy_frontend'), rootKind = agy.agyDataRootKindFromPath(watch.transcript_path);
    if (rootKind === 'ide') return true;
    // Only a watch that says 'plugin' is read: the app's own watches never open their DB here.
    return rootKind === 'shared' && watch.surface === 'plugin' && agy.agyFrontendKindForWatch(watch, { surface: '' }) === 'plugin';
  }
  return false;
}
// Kaj's answer 1 (2026-11-18): the standalone Claude Design site (claude.ai/design/p/<project>) and a chatgpt.com Work-tab
// conversation are not tracked. A saved browser watch of either is dropped here like the sweep's kinds, by its own fields:
// a Design chat's identity (provider claude, surface design or a design:<project>:<chat> id; a Cowork session's design
// work has a cse_ id and stays), or a ChatGPT browser watch whose record's stamped origin is the Work origin ('tpp',
// lib/watch_attribution.js isChatGptWorkCloudBrowserWatch). A Chat-tab watch (stamp '') and an unstamped one stay.
const CHATGPT_WORK_BROWSER_REFUSAL = 'ChatGPT Work conversations opened in the browser are not tracked';
function isRemovedAnswersBrowserWatch(watch) {
  if (!watch || typeof watch !== 'object' || watch.kind !== 'browser_chat') return false;
  if (watch.provider === 'claude') return watch.surface === 'design' || isBrowserDesign(watch);
  return isChatGptWorkCloudBrowserWatch(watch);
}
function isSweptCodexPickerRun(run) {
  if (!run || (run.surface !== 'plugin' && run.surface !== 'chrome') || typeof run.transcript_path !== 'string' || !run.transcript_path.trim()) return false;
  return SWEEP_REFUSED_CODEX_ORIGINATORS.includes(rolloutOriginatorOnce(run.transcript_path.trim()));
}
const GROK_BROWSER_REFUSAL = 'grok.com browser chats are not tracked';
function isGrokPageUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try { const host = new URL(value.trim()).hostname.toLowerCase(); return host === 'grok.com' || host.endsWith('.grok.com'); } catch { return false; }
}
function isRemovedClaudeCodeCloudWatch(watch) {
  if (!watch || typeof watch !== 'object') return false;
  if (watch.source_kind === 'claude-code-cloud-native-cache') return true;
  if (watch.kind === 'browser_chat') return watch.provider === 'claude' && (watch.surface === 'code' || isClaudeCodePageUrl(watch.url));
  return watch.kind === 'ide_agent' && watch.provider === 'claude'
    && (watch.surface === 'claude-code-desktop-cloud' || watch.source_kind === 'claude-code-cloud-native-cache');
}

const DESKTOP_COWORK_REFUSAL = 'Claude Desktop Cowork sessions are archived';
const WATCH_BINDING_FIELDS = ['watch_tracking', 'cursor_tracking', 'paused_watch_tracking', 'completed_watch_tracking'];
function isDesktopCoworkWatch(watch) {
  return watch?.kind === 'ide_agent' && !isDesktopCoworkChromeWatch(watch) && (watch.provider === 'claude_cowork'
    || watch.surface === 'claude-cloud-cowork'
    || ['claude-cowork-native-disk-tree', CLAUDE_HUB_SOURCE, COWORK_HOOK_SOURCE].includes(watch.source_kind));
}

// ChatGPT Work local was retired (Kaj, 2026-11-29: "OpenAI got rid of Work local, so we can remove this as an orchestra
// platform."): a Work session the ChatGPT app ran on this Mac through its bundled Codex core, written as a surface-less local
// Codex rollout whose originator is the Work tab's own (lib/watch_attribution.js isChatGptWorkWatch). The entry points refuse it,
// decided by the rollout's own first line as the sweep decides the editor plugin, and a saved watch is archived the way a Desktop
// Cowork watch is. A Work watch linked before the link stamped its originator is told by the same first line. ChatGPT Work in the
// cloud and ChatGPT Chat (provider chatgpt_desktop) and Codex Desktop (surface 'desktop') are other bindings and stay.
const WORK_LOCAL_REFUSAL = 'ChatGPT Work local sessions are archived';
function isChatGptWorkLocalWatch(watch) {
  if (!watch || typeof watch !== 'object' || watch.kind !== 'ide_agent' || watch.provider !== 'codex') return false;
  if (isChatGptWorkWatch(watch)) return true;
  if (watch.surface || (watch.source || 'local') !== 'local' || watch.host || watch.remote_host
    || (watch.execution_mode && watch.execution_mode !== 'local')
    || typeof watch.transcript_path !== 'string' || !watch.transcript_path.trim()
    || typeof codexSessionMetaFromTranscriptHead !== 'function' || typeof assertAllowedCodexTranscriptPath !== 'function'
    || typeof fs === 'undefined') return false;
  // Only a rollout under ~/.codex/sessions is read, as at link.
  let file;
  try { file = assertAllowedCodexTranscriptPath(watch.transcript_path); } catch { return false; }
  return isChatGptWorkOriginator(rolloutOriginatorOnce(file));
}
// A picker row of the same kind: the server stamps a Work rollout's originator on the row (lib/codex_tracker.js
// applyCodexSessionMetaToRun); a row whose rollout was not read yet is told by its first line.
function isChatGptWorkLocalPickerRun(run) {
  if (!run || typeof run !== 'object') return false;
  return isChatGptWorkOriginator(run.codex_originator) || isChatGptWorkLocalWatch({ ...run, kind: 'ide_agent', provider: 'codex' });
}

// Archive the saved identity outside the slots used by polling, rearm and the live feed.
// Leave the task text, title, generated content and binding-scoped history on disk.
function archiveDesktopCoworkWatch(task) {
  archiveRetiredWatch(task, isDesktopCoworkWatch);
}
function archiveChatGptWorkLocalWatch(task) {
  archiveRetiredWatch(task, isChatGptWorkLocalWatch);
}
// One archive slot per task: the first retired binding found is kept; any other retired one is dropped from its slot.
function archiveRetiredWatch(task, isRetired) {
  const current = task.watch_tracking || task.cursor_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
  let clearsLifecycle = false;
  for (const field of WATCH_BINDING_FIELDS) {
    const watch = task[field];
    if (!isRetired(watch) || isRemovedSshAgentWatch(watch) || isRemovedClaudeCodeCloudWatch(watch)) continue;
    task.archived_watch_tracking ??= watch;
    task[field] = null;
    if (watch === current) clearsLifecycle = true;
  }
  if (clearsLifecycle) {
    task.watch_finished = null;
    task.last_watch_clear = null;
    task.waiting_since = null;
    if (task.auto_context?.pending) delete task.auto_context.pending;
    if (task.status === 'waiting') task.status = 'todo';
  }
}

/** Ensure tasks have cursor_tracking for older data.json files. */
function normalizeTaskShape(task, { replayDesktopCowork = false, replayChatGptWorkLocal = false } = {}) {
  if (!replayDesktopCowork) archiveDesktopCoworkWatch(task);
  if (!replayChatGptWorkLocal) archiveChatGptWorkLocalWatch(task);
  try {
    const rawFocusItems = Array.isArray(task.focus_items)
      ? mergeWorkspaceCommands(task.focus_items, task.focus_commands)
      : undefined;
    const rawFocusCommands = Array.isArray(rawFocusItems) ? [] : task.focus_commands;
    const focus = normalizeWorkspaceState(rawFocusItems, rawFocusCommands);
    setTaskFocusState(task, focus);
  } catch {
    setTaskFocusState(task, normalizeWorkspaceState(undefined, task.focus_commands));
  }
  if (task.watch_tracking === undefined) task.watch_tracking = null;
  if (task.cursor_tracking === undefined) task.cursor_tracking = null;
  if (task.watch_finished === undefined) task.watch_finished = null;
  if (task.paused_watch_tracking === undefined) task.paused_watch_tracking = null;
  if (task.is_task_backlog === undefined) task.is_task_backlog = false;
  task.is_task_backlog = !!task.is_task_backlog;
  // `review` was this flag's name for one day (2026-11-12); carry it over.
  task.deep = task.deep === true || task.review === true;
  delete task.review;
  // Waiting set over a finished chat: the chat binding is kept (completed_watch_tracking) so the
  // next message to that chat re-arms working → done. See taskOnHold in public/task_interactions.js.
  task.on_hold_since = typeof task.on_hold_since === 'string' ? task.on_hold_since : null;
  if (task.is_batch === undefined) task.is_batch = false;
  task.is_batch = task.is_batch === true;
  if (task.batch_parent_id === undefined) task.batch_parent_id = null;
  if (task.is_batch && !Array.isArray(task.batch_child_ids)) task.batch_child_ids = [];
  // The popup's "Set to done" on a batch parent — a pill-display override, separate from the
  // status field so the checkbox tick (status 'done') and the override can't collide.
  task.done_override = task.done_override === true;
  // Custom-UI task fields (title section + stuck/blocking links).
  if (task.title === undefined) task.title = '';
  // manual_title is now the user's own bold task title (a watcher never overwrites it).
  if (task.manual_title === undefined) task.manual_title = '';
  // A batch's NAME lives in manual_title (its header headline); `text` is the free note box under
  // the header. Older batches carried the name in `text` — move it over once. Idempotent: after
  // the move manual_title is non-empty, so this never fires again for that batch.
  if (task.is_batch && !String(task.manual_title || '').trim() && String(task.text || '').trim()) {
    task.manual_title = task.text;
    task.text = '';
  }
  if (task.title_provider === undefined) task.title_provider = '';
  // Brand glyph for an auto-detected provider ('cursor'/'openai'/'claude'/'gemini'/'process'/'').
  if (task.provider_kind === undefined) task.provider_kind = '';
  if (task.surface_kind === undefined) task.surface_kind = '';
  if (task.manual_location === undefined) task.manual_location = '';
  // How the location was set: 'folder' (auto from a coding agent), 'browser' (auto from a web
  // chat), or '' (manual / none) — drives the little glyph shown before the location.
  if (task.location_kind === undefined) task.location_kind = '';
  // chat_title is the agent's conversation name, auto-filled by a watcher. Migrate any
  // pre-existing auto title into it once (runs a single time — after this it is always defined).
  if (task.chat_title === undefined) task.chat_title = task.title || '';
  // live_chat_title is the browser chat's LIVE auto-name (ChatGPT/Claude/Gemini document.title),
  // refreshed from each snapshot for a linked task; overlays chat_title in the header. Never seeded
  // from an existing field — the first real snapshot fills it (see applyBrowserChatLiveTitle).
  if (task.live_chat_title === undefined) task.live_chat_title = '';
  if (task.stuck === undefined) task.stuck = false;
  task.stuck = !!task.stuck;
  if (task.blocking_task_id === undefined) task.blocking_task_id = null;
  // context_note is the user's own freeform "where I left off" note (markdown), written for
  // themselves to re-orient when switching back to a task. A watcher never touches it.
  if (task.context_note === undefined) task.context_note = '';
  if (!task.auto_context || typeof task.auto_context !== 'object' || Array.isArray(task.auto_context)) task.auto_context = null;
  task.auto_context_off = task.auto_context_off === true;
  const priorWatch = task.watch_tracking;
  task.watch_tracking = normalizeActiveSourceWatchTracking(task.watch_tracking, task.cursor_tracking);
  // A resumed AGY watch keeps its paused-question resume proof across this copy (W69, live B04: GET /api/state).
  carryAgyPausedQuestionResume(task, priorWatch);
  task.paused_watch_tracking = normalizePausedSourceWatchTracking(task.paused_watch_tracking);
  if (isRemovedSshAgentWatch(task.completed_watch_tracking)
    || isRemovedClaudeCodeCloudWatch(task.completed_watch_tracking)
    || isRemovedSweptWatch(task.completed_watch_tracking)) task.completed_watch_tracking = null;
  task.cursor_tracking =
    task.watch_tracking && task.watch_tracking.kind === 'cursor' ? task.watch_tracking : null;
}

function parseBool(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return false;
  const v = value.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

/** Paths from `cursor_workspaces` used to filter terminal process listings by cwd. */
function getProcessListWorkspaceRoots(project, source) {
  const ws = Array.isArray(project?.cursor_workspaces) ? project.cursor_workspaces : [];
  return ws
    .filter((w) => w && w.source !== 'ssh' && typeof w.workspace_path === 'string')
    .map((w) => w.workspace_path.trim())
    .filter(Boolean);
}

/** Transcript fallback for Claude watches: skips assistant `end_turn` and `tool_use` (see claude_tracker). */
async function shouldCompleteClaudeWatchFromTranscript(ideTracking, classify) {
  if (!ideTracking || ideTracking.provider !== 'claude' || !ideTracking.transcript_path) return false;
  let transcriptPath;
  try {
    transcriptPath = assertAllowedClaudeTranscriptPath(ideTracking.transcript_path);
  } catch {
    return false;
  }
  let raw = '';
  try {
    raw = await fs.promises.readFile(transcriptPath, 'utf8');
  } catch {
    return false;
  }
  return classify ? classify(raw) : claudeTranscriptWatchCompletionSince(raw, ideTracking.linked_at);
}

async function canReadClaudeDesktopCancellationChildren(watch, ids) {
  const { claudeChildTranscriptPath } = require('./lib/live_feed_child_tail');
  try {
    const files = ids.map(id => claudeChildTranscriptPath(watch.transcript_path, id));
    await Promise.all(files.map(file => fs.promises.access(assertAllowedClaudeTranscriptPath(file), fs.constants.R_OK)));
    return true;
  } catch {
    return false;
  }
}

function parseCursorWorkspaces(body) {
  if (!hasOwn(body, 'cursor_workspaces')) return undefined;
  if (body.cursor_workspaces == null) return [];
  if (!Array.isArray(body.cursor_workspaces)) {
    throw new Error('cursor_workspaces must be an array');
  }
  return body.cursor_workspaces.map((item) => normalizeCursorWorkspace(item));
}

function captureGrokLinkTarget(project, task) {
  const projectId = project.id, taskId = task.id, taskBirth = task.created_at;
  const status = task.status;
  const keys = ['watch_tracking', 'paused_watch_tracking', 'completed_watch_tracking', 'watch_finished'];
  const references = keys.map(key => [key, task[key]]);
  const bindingFields = ['kind', 'provider', 'source', 'host', 'projects_root', 'session_id', 'session_dir',
    'transcript_path', 'audit_path', 'linked_at', 'clear_gate', 'clear_signal_at', 'clear_cancelled_at',
    'pid', 'pgid', 'command', 'cwd', 'tty', 'process_start_token', 'started_at_ms', 'ended_at_ms'];
  const bindings = references.map(([key, wt]) => [key, bindingFields.map(field => [field, wt?.[field]])]);
  const marker = JSON.stringify(task.watch_finished || null);
  return () => project.id === projectId && task.id === taskId && task.created_at === taskBirth
    && findProject(projectId) === project && findTask(project, taskId) === task
    && task.status === status && references.every(([key, value]) => task[key] === value)
    && JSON.stringify(task.watch_finished || null) === marker
    && bindings.every(([key, fields]) => fields.every(([field, value]) => task[key]?.[field] === value));
}

// ── Per-instance settings ────────────────────────────────────────────────────────────────────────
// Preferences that belong to THIS Orchestra instance (dev and stable each have their own), kept on
// the state root's `global_settings` and therefore persisted in the instance's own data dir, in
// `data.json`, by the same store every other durable fact uses. One whitelist; summaries
// default OFF until a supported installed tool is selected. Served and written by
// GET/PUT /api/settings.
const AUTO_TODO_SETTING_KEYS = ['auto_todo_on_watch', 'auto_todo_on_prompt', 'auto_todo_manual', 'auto_todo_clear_completed'];
const APP_SETTING_KEYS = new Set([
  // Claude in Chrome: copy the side panel's text (your prompt, Claude's status line, the finish)
  // into the live feed. Privacy opt-in, default off. See the cicPanelTextOptinOn comment.
  'cic_panel_text_optin',
  'desktop_cloud_text_optin',
  // Show each new local Claude Code watch's prompt and Bash details on its live card. Default off; a
  // watch can still be turned on or off from its card (PUT .../claude-ordinary-content).
  'claude_ordinary_content_optin',
  'auto_context_tool',
  'auto_context_model',
  // Three requests to a vendor's server, each off by default under Kaj's opt-in rule (2026-11-29, the third box 2026-11-30):
  // the ChatGPT Work-cloud sub-agent status fetch, Claude Desktop Cowork background reads and Orchestra's reading of the
  // Claude usage limits. Readers ask lib/vendor_request_optins.js at each use.
  ...Object.keys(VENDOR_REQUEST_OPTINS),
  // Auto TODO: the first line when you start watching, a new line for each prompt you send and the
  // right-click/Ctrl+. command (all on unless turned off), and clearing completed lines when a TODO
  // is added (opt-in).
  ...AUTO_TODO_SETTING_KEYS,
]);
// The settings PUT /api/settings takes as booleans only.
const BOOLEAN_APP_SETTING_KEYS = new Set(['cic_panel_text_optin', 'desktop_cloud_text_optin', 'claude_ordinary_content_optin', ...Object.keys(VENDOR_REQUEST_OPTINS),
  ...AUTO_TODO_SETTING_KEYS]);

/** The live `global_settings` object, created on first use. Never throws for a missing key. */
function appSettingsStore() {
  const root = storage.getState();
  if (!root.global_settings || typeof root.global_settings !== 'object') {
    root.global_settings = {};
  }
  return root.global_settings;
}

/** Every known setting, normalized so a fresh install answers the defaults. */
function appSettingsView() {
  const stored = appSettingsStore();
  const tool = typeof stored.auto_context_tool === 'string' && AUTO_CONTEXT_TOOLS[stored.auto_context_tool]?.supported
    ? stored.auto_context_tool : '';
  let model = typeof stored.auto_context_model === 'string' ? stored.auto_context_model : '';
  try { cleanModel(model); } catch { model = tool ? AUTO_CONTEXT_TOOLS[tool].model : ''; }
  // A retired default of this tool reads as its current default (W98); the summarizer runs with this value.
  if (tool) model = currentSummaryModel(tool, model);
  return { cic_panel_text_optin: stored.cic_panel_text_optin === true,
    desktop_cloud_text_optin: stored.desktop_cloud_text_optin === true,
    claude_ordinary_content_optin: stored.claude_ordinary_content_optin === true,
    auto_context_tool: tool,
    auto_context_model: tool ? model : '',
    auto_todo_on_watch: stored.auto_todo_on_watch !== false,
    auto_todo_on_prompt: stored.auto_todo_on_prompt !== false,
    auto_todo_manual: stored.auto_todo_manual !== false,
    auto_todo_clear_completed: stored.auto_todo_clear_completed === true,
    // The stored choice; `forced` (GET/PUT /api/settings) says when the environment forces one on regardless.
    ...Object.fromEntries(Object.keys(VENDOR_REQUEST_OPTINS).map(key => [key, stored[key] === true])) };
}

function normalizeStateShape({ replayDesktopCowork = false, replayChatGptWorkLocal = false } = {}) {
  const root = storage.getState();
  if (!root.global_settings || typeof root.global_settings !== 'object') {
    root.global_settings = {};
  }
  // W98: a stored summary model that is exactly a retired default of the stored tool moves to that tool's current
  // default, like the other load-time migrations here; the next save of data.json stores it.
  const settings = root.global_settings;
  if (typeof settings.auto_context_tool === 'string' && typeof settings.auto_context_model === 'string') {
    settings.auto_context_model = currentSummaryModel(settings.auto_context_tool, settings.auto_context_model);
  }
  for (const project of storage.getState().projects) {
    normalizeProjectShape(project);
    for (const task of project.tasks) {
      normalizeTaskShape(task, { replayDesktopCowork, replayChatGptWorkLocal });
    }
  }
}

const CODEX_LOCAL_HOOK_SCRIPT_ABS = path.join(process.env.HOME || '', '.codex', 'hooks', 'task-app-codex-hook.sh');
const CODEX_CONFIG_TOML_ABS = path.join(process.env.HOME || '', '.codex', 'config.toml');
/** Legacy relative command in settings.json before absolute paths. */
const CLAUDE_LOCAL_HOOK_SCRIPT_LEGACY_REL = 'hooks/task-app-claude-hook.sh';
const CLAUDE_LOCAL_HOOK_SCRIPT_ABS = path.join(process.env.HOME || '', '.claude', 'hooks', 'task-app-claude-hook.sh');
const CLAUDE_SETTINGS_JSON_ABS = path.join(process.env.HOME || '', '.claude', 'settings.json');
const GEMINI_LOCAL_HOOK_SCRIPT_ABS = path.join(process.env.HOME || '', '.gemini', 'hooks', 'task-app-gemini-hook.sh');
const GEMINI_AGY_HOOKS_JSON_ABS = path.join(process.env.HOME || '', '.gemini', 'config', 'hooks.json');
const GEMINI_SETTINGS_JSON_ABS = path.join(process.env.HOME || '', '.gemini', 'settings.json');

function localSummaryHookStatus(provider) {
  const paths = {
    codex: [CODEX_LOCAL_HOOK_SCRIPT_ABS, [CODEX_CONFIG_TOML_ABS]],
    claude: [CLAUDE_LOCAL_HOOK_SCRIPT_ABS, [CLAUDE_SETTINGS_JSON_ABS]],
    gemini: [GEMINI_LOCAL_HOOK_SCRIPT_ABS, [GEMINI_AGY_HOOKS_JSON_ABS, GEMINI_SETTINGS_JSON_ABS]],
  };
  const [script, configs] = paths[provider];
  const installed = fs.existsSync(script) && configs.some(file => fs.existsSync(file));
  let guarded = false;
  if (installed) {
    try {
      const bytes = fs.readFileSync(script, 'utf8');
      guarded = provider === 'gemini' ? geminiHookScriptHasSummarizerGuard(bytes)
        : hookScriptHasSummarizerGuard(bytes);
    } catch { /* An unreadable installed script needs repair too. */ }
  }
  // The agy script against the earlier builds' exact scripts (W92): the server upgrades an outdated one
  // by itself (lib/agy_hook_script_upgrade.js); an unrecognised one (edited, or not Orchestra's) stays.
  let versionFields = {};
  if (provider === 'gemini') {
    const verdict = installed ? classifyInstalledAgyHookScript(readLocalAgyHookScript(script)) : { state: 'missing' };
    versionFields = { script_state: verdict.state, script_version: verdict.version ?? null,
      script_outdated: verdict.state === 'outdated' };
  }
  return { installed, summarizer_guard: guarded, needs_reinstall: installed && !guarded, ...versionFields };
}
function autoContextHookStatus() {
  return Object.fromEntries(['claude', 'codex', 'gemini']
    .map(provider => [provider, localSummaryHookStatus(provider)]));
}

function installProfileFromReq(req) {
  return normalizeHookProfile(req.body?.profile || req.query?.profile);
}

function ensureCodexHookCommand(config, eventName) {
  config.push(
    `[[hooks.${eventName}]]`,
    'matcher = "*"',
    `[[hooks.${eventName}.hooks]]`,
    'type = "command"',
    `command = ${JSON.stringify(CODEX_LOCAL_HOOK_SCRIPT_ABS)}`,
    'timeout = 10',
    `statusMessage = "Orchestra ${eventName}"`,
    ''
  );
}

function codexHookConfigBlock(options = {}) {
  const hookEvents = getHookEventsForProfile('codex', options.profile);
  const lines = [
    '# Orchestra Codex hooks begin',
    '# Managed by Orchestra. These hooks forward lifecycle payloads to the local app.',
  ];
  for (const eventName of hookEvents) ensureCodexHookCommand(lines, eventName);
  lines.push('# Orchestra Codex hooks end');
  return lines.join('\n');
}

// Keeps the tables Codex wrote inside the old block (hook trust, folder trust): lib/codex_hook_block.js.
function upsertCodexHookConfigBlock(raw, options = {}) {
  return require('./lib/codex_hook_block').upsertCodexHookBlock(raw, codexHookConfigBlock(options));
}

function ensureLocalCodexHooksInstalled(options = {}) {
  const profile = normalizeHookProfile(options.profile);
  fs.mkdirSync(path.dirname(CODEX_LOCAL_HOOK_SCRIPT_ABS), { recursive: true });
  fs.writeFileSync(CODEX_LOCAL_HOOK_SCRIPT_ABS, getCodexTaskAppHookScript(), 'utf8');
  fs.chmodSync(CODEX_LOCAL_HOOK_SCRIPT_ABS, 0o755);
  const configTomlBackup = backupLocalHookConfigFile(CODEX_CONFIG_TOML_ABS);
  let raw = '';
  if (configTomlBackup) raw = fs.readFileSync(configTomlBackup, 'utf8');
  fs.mkdirSync(path.dirname(CODEX_CONFIG_TOML_ABS), { recursive: true });
  fs.writeFileSync(CODEX_CONFIG_TOML_ABS, upsertCodexHookConfigBlock(raw, { profile }), 'utf8');
  return {
    hook_script: CODEX_LOCAL_HOOK_SCRIPT_ABS,
    config_toml: CODEX_CONFIG_TOML_ABS,
    config_toml_backup: configTomlBackup,
    profile,
    hook_events: getHookEventsForProfile('codex', profile),
  };
}

function migrateClaudeSettingsTaskAppHookPaths(node, absCommandPath) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) migrateClaudeSettingsTaskAppHookPaths(item, absCommandPath);
    return;
  }
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (k === 'command' && v === CLAUDE_LOCAL_HOOK_SCRIPT_LEGACY_REL) {
      node[k] = absCommandPath;
    } else if (v && typeof v === 'object') {
      migrateClaudeSettingsTaskAppHookPaths(v, absCommandPath);
    }
  }
}

function ensureClaudeHookCommand(settings, eventName) {
  const hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
  const list = Array.isArray(hooks[eventName]) ? hooks[eventName] : [];
  const hasScript = list.some(
    (entry) =>
      entry &&
      Array.isArray(entry.hooks) &&
      entry.hooks.some(
        (hook) =>
          hook &&
          hook.type === 'command' &&
          (hook.command === CLAUDE_LOCAL_HOOK_SCRIPT_ABS || hook.command === CLAUDE_LOCAL_HOOK_SCRIPT_LEGACY_REL)
      )
  );
  if (!hasScript) {
    list.push({
      hooks: [
        {
          type: 'command',
          command: CLAUDE_LOCAL_HOOK_SCRIPT_ABS,
          timeout: 10,
        },
      ],
    });
  }
  hooks[eventName] = list;
  settings.hooks = hooks;
}

// Settings says "update needed" with this reason while ~/.claude/settings.json's Orchestra approval-telemetry lines
// name another board than this one, so a board whose approval events moved to an install elsewhere shows it.
function claudeApprovalTelemetryReason(apiBase) {
  let settings = null;
  try { settings = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS_JSON_ABS, 'utf8')); } catch { return null; }
  const elsewhere = claudeTelemetryElsewhere(settings, apiBase);
  if (!elsewhere) return null;
  return elsewhere.line === 'endpoint' ? `Claude approval events go to the Orchestra board at ${elsewhere.board}`
    : `Claude's approval-event settings still name the Orchestra board at ${elsewhere.board}, `
      + 'so this board gets no usable approval events';
}

// What Settings says when the approval-telemetry lines name another board address that may not be replaced now.
const CLAUDE_TELEMETRY_BOARD_REFUSALS = {
  'telemetry-owned-by-running-board': board => `Claude approval events currently go to the Orchestra board at ${board}; `
    + 'install from that board or stop it first. Existing settings and hooks were preserved.',
  'telemetry-board-unconfirmed': board => `Claude approval events currently go to ${board}, and Orchestra could not tell `
    + 'whether an Orchestra board still runs there; try again, or stop whatever runs at that address first. '
    + 'Existing settings and hooks were preserved.',
};

async function ensureLocalClaudeHooksInstalled(options = {}) {
  const profile = normalizeHookProfile(options.profile);
  const hookEvents = getHookEventsForProfile('claude', profile);
  // Validate everything we will touch before replacing either user settings or their hook script.
  const readSettings = () => {
    if (!fs.existsSync(CLAUDE_SETTINGS_JSON_ABS)) return { raw: null, settings: {} };
    const raw = fs.readFileSync(CLAUDE_SETTINGS_JSON_ABS, 'utf8');
    try { return { raw, settings: JSON.parse(raw) }; }
    catch {
      throw Object.assign(new Error('Claude settings contain invalid JSON; existing settings and hooks were preserved.'), { status: 409 });
    }
  };
  let { raw, settings } = readSettings();
  const installOptions = { apiBase: options.apiBase, hookScript: CLAUDE_LOCAL_HOOK_SCRIPT_ABS, tokenFile: hookTokenFilePath() };
  // Lines Orchestra wrote for another board address move here only when no Orchestra board runs there now: one short
  // loopback status request to each such address (lib/orchestra_board_probe.js), carrying no token.
  const boards = claudeTelemetryBoardsToCheck(settings, installOptions);
  const boardStates = {};
  if (boards.length) {
    const probe = options.probeBoard || probeOrchestraBoard;
    const answers = await Promise.all(boards.map(origin => Promise.resolve().then(() => probe(origin))
      .catch(() => null)));
    boards.forEach((origin, index) => {
      boardStates[origin] = typeof answers[index]?.state === 'string' ? answers[index].state : 'unknown';
    });
    if (readSettings().raw !== raw) {
      throw Object.assign(new Error('Claude settings changed while Orchestra was checking the board address they name; '
        + 'existing settings and hooks were preserved. Try again.'), { status: 409, code: 'claude-settings-changed' });
    }
  }
  const prepared = claudeToolDecisionInstallSettings(settings, { ...installOptions, boardStates });
  if (!prepared.ok) {
    const detail = prepared.conflicts?.length ? ` (${prepared.conflicts.join(', ')})` : '';
    const message = Object.hasOwn(CLAUDE_TELEMETRY_BOARD_REFUSALS, prepared.reason)
      ? CLAUDE_TELEMETRY_BOARD_REFUSALS[prepared.reason](prepared.board)
      : `Claude tracking installation stopped: ${prepared.reason}${detail}. Existing settings and hooks were preserved.`;
    throw Object.assign(new Error(message),
      { status: 409, code: prepared.reason, conflicts: prepared.conflicts, ...(prepared.board ? { board: prepared.board } : {}) });
  }
  let fileToken = '';
  try { fileToken = JSON.parse(fs.readFileSync(hookTokenFilePath(), 'utf8')).claude; } catch {}
  if (!fileToken || fileToken !== claudeHookStore.getToken()) {
    throw Object.assign(new Error('Claude tracking installation stopped: the selected instance token file is unavailable or does not match its running hook token. Existing settings and hooks were preserved.'),
      { status: 409, code: 'instance-token-file-mismatch' });
  }
  settings = prepared.settings;
  migrateClaudeSettingsTaskAppHookPaths(settings, CLAUDE_LOCAL_HOOK_SCRIPT_ABS);
  for (const eventName of hookEvents) ensureClaudeHookCommand(settings, eventName);
  const settingsBackup = backupLocalHookConfigFile(CLAUDE_SETTINGS_JSON_ABS);
  fs.mkdirSync(path.dirname(CLAUDE_LOCAL_HOOK_SCRIPT_ABS), { recursive: true });
  fs.writeFileSync(CLAUDE_LOCAL_HOOK_SCRIPT_ABS, getClaudeTaskAppHookScript(), 'utf8');
  fs.chmodSync(CLAUDE_LOCAL_HOOK_SCRIPT_ABS, 0o755);
  fs.mkdirSync(path.dirname(CLAUDE_SETTINGS_JSON_ABS), { recursive: true });
  fs.writeFileSync(CLAUDE_SETTINGS_JSON_ABS, JSON.stringify(settings, null, 2), 'utf8');
  return {
    hook_script: CLAUDE_LOCAL_HOOK_SCRIPT_ABS,
    settings_json: CLAUDE_SETTINGS_JSON_ABS,
    settings_backup: settingsBackup,
    profile,
    hook_events: hookEvents,
    approval_tracking: {
      configured: true, startup_only: true,
      endpoint: settings.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT,
      credentials: 'existing_instance_token_file',
    },
  };
}

function ensureGeminiHookCommand(settings, eventName) {
  const hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
  const list = Array.isArray(hooks[eventName]) ? hooks[eventName] : [];
  const hasScript = list.some(
    (entry) =>
      entry &&
      Array.isArray(entry.hooks) &&
      entry.hooks.some(
        (hook) =>
          hook &&
          hook.type === 'command' &&
          hook.command === GEMINI_LOCAL_HOOK_SCRIPT_ABS
      )
  );
  if (!hasScript) {
    list.push({
      matcher: '*',
      hooks: [
        {
          name: `task-app-${eventName.toLowerCase()}`,
          type: 'command',
          command: GEMINI_LOCAL_HOOK_SCRIPT_ABS,
        },
      ],
    });
  }
  hooks[eventName] = list;
  settings.hooks = hooks;
}

const AGY_TOOL_HOOK_EVENTS = ['PreToolUse', 'PostToolUse'];

function stripAgyHookCommandFromEventList(list, command) {
  const items = Array.isArray(list) ? list : [];
  const next = [];
  for (const entry of items) {
    if (!entry || typeof entry !== 'object') {
      next.push(entry);
      continue;
    }
    if (entry.type === 'command' && entry.command === command) continue;
    if (!Array.isArray(entry.hooks)) {
      next.push(entry);
      continue;
    }
    const keptHooks = entry.hooks.filter(
      (hook) => !(hook && hook.type === 'command' && hook.command === command)
    );
    if (keptHooks.length > 0) next.push({ ...entry, hooks: keptHooks });
  }
  return next;
}

function ensureAgyLifecycleDirectHook(settings, eventName) {
  const command = `${GEMINI_LOCAL_HOOK_SCRIPT_ABS} ${eventName}`;
  const list = Array.isArray(settings[eventName]) ? settings[eventName] : [];
  const hasScript = list.some(
    (entry) => entry && entry.type === 'command' && entry.command === command
  );
  if (!hasScript) {
    list.push({
      type: 'command',
      command,
    });
  }
  settings[eventName] = list;
}

function ensureAgyToolMatcherHook(settings, eventName) {
  const hooks = settings && typeof settings === 'object' ? settings : {};
  const list = Array.isArray(hooks[eventName]) ? hooks[eventName] : [];
  const command = `${GEMINI_LOCAL_HOOK_SCRIPT_ABS} ${eventName}`;
  const hasScript = list.some(
    (entry) =>
      entry &&
      Array.isArray(entry.hooks) &&
      entry.hooks.some((hook) => hook && hook.type === 'command' && hook.command === command)
  );
  if (!hasScript) {
    list.push({
      matcher: '*',
      hooks: [
        {
          name: `task-app-${eventName.toLowerCase()}`,
          type: 'command',
          command,
        },
      ],
    });
  }
  hooks[eventName] = list;
}

function removeGeminiHookCommand(settings, eventName) {
  const hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
  const list = Array.isArray(hooks[eventName]) ? hooks[eventName] : [];
  const next = [];
  for (const entry of list) {
    if (!entry || !Array.isArray(entry.hooks)) {
      next.push(entry);
      continue;
    }
    const keptHooks = entry.hooks.filter(
      (hook) => !(hook && hook.type === 'command' && hook.command === GEMINI_LOCAL_HOOK_SCRIPT_ABS)
    );
    if (keptHooks.length > 0) next.push({ ...entry, hooks: keptHooks });
  }
  if (next.length > 0) hooks[eventName] = next;
  else delete hooks[eventName];
  settings.hooks = hooks;
}

function ensureLocalGeminiHooksInstalled(options = {}) {
  const profile = normalizeHookProfile(options.profile);
  const hookEvents = getHookEventsForProfile('gemini', profile);
  const lifecycleEvents = hookEvents.filter((eventName) => !AGY_TOOL_HOOK_EVENTS.includes(eventName));
  const toolEvents = hookEvents.filter((eventName) => AGY_TOOL_HOOK_EVENTS.includes(eventName));
  // The local writer the auto-upgrade shares (W92): renamed into place, mode 0755, only when it changes,
  // through a symbolic link at the path. A missing hook-debug log is created private (0600); an existing
  // one is left as it is.
  writeAgyHookScriptFile(GEMINI_LOCAL_HOOK_SCRIPT_ABS, getGeminiTaskAppHookScript());
  try { ensurePrivateAgyHookDebugLog(resolveAgyHookDebugLog()); } catch { /* the hook creates it (0600) itself */ }

  const agyHooksBackup = backupLocalHookConfigFile(GEMINI_AGY_HOOKS_JSON_ABS);
  let agyHooks = {};
  if (agyHooksBackup) {
    try {
      agyHooks = JSON.parse(fs.readFileSync(agyHooksBackup, 'utf8'));
      if (!agyHooks || typeof agyHooks !== 'object') agyHooks = {};
    } catch {
      agyHooks = {};
    }
  }
  if (!agyHooks.hooks || typeof agyHooks.hooks !== 'object') {
    agyHooks.hooks = {};
  }
  if (!agyHooks['task-app-hooks'] || typeof agyHooks['task-app-hooks'] !== 'object') {
    agyHooks['task-app-hooks'] = {};
  }
  agyHooks['task-app-hooks'].enabled = true;

  for (const eventName of lifecycleEvents) {
    const command = `${GEMINI_LOCAL_HOOK_SCRIPT_ABS} ${eventName}`;
    ensureAgyLifecycleDirectHook(agyHooks['task-app-hooks'], eventName);
    agyHooks.hooks[eventName] = stripAgyHookCommandFromEventList(agyHooks.hooks[eventName], command);
    if (Array.isArray(agyHooks.hooks[eventName]) && agyHooks.hooks[eventName].length === 0) {
      delete agyHooks.hooks[eventName];
    }
  }
  for (const eventName of toolEvents) {
    const command = `${GEMINI_LOCAL_HOOK_SCRIPT_ABS} ${eventName}`;
    ensureAgyToolMatcherHook(agyHooks.hooks, eventName);
    agyHooks['task-app-hooks'][eventName] = stripAgyHookCommandFromEventList(
      agyHooks['task-app-hooks'][eventName],
      command
    );
    if (
      Array.isArray(agyHooks['task-app-hooks'][eventName]) &&
      agyHooks['task-app-hooks'][eventName].length === 0
    ) {
      delete agyHooks['task-app-hooks'][eventName];
    }
  }
  fs.mkdirSync(path.dirname(GEMINI_AGY_HOOKS_JSON_ABS), { recursive: true });
  fs.writeFileSync(GEMINI_AGY_HOOKS_JSON_ABS, JSON.stringify(agyHooks, null, 2), 'utf8');

  const settingsBackup = backupLocalHookConfigFile(GEMINI_SETTINGS_JSON_ABS);
  let settings = {};
  if (settingsBackup) {
    try {
      settings = JSON.parse(fs.readFileSync(settingsBackup, 'utf8'));
      if (!settings || typeof settings !== 'object') settings = {};
    } catch {
      settings = {};
    }
  }
  removeGeminiHookCommand(settings, 'BeforeAgent');
  removeGeminiHookCommand(settings, 'AfterAgent');
  removeGeminiHookCommand(settings, 'Notification');
  removeGeminiHookCommand(settings, 'BeforeTool');
  removeGeminiHookCommand(settings, 'BeforeModel');
  removeGeminiHookCommand(settings, 'AfterModel');
  removeGeminiHookCommand(settings, 'SessionStart');
  removeGeminiHookCommand(settings, 'SessionEnd');
  fs.mkdirSync(path.dirname(GEMINI_SETTINGS_JSON_ABS), { recursive: true });
  fs.writeFileSync(GEMINI_SETTINGS_JSON_ABS, JSON.stringify(settings, null, 2), 'utf8');
  return {
    hook_script: GEMINI_LOCAL_HOOK_SCRIPT_ABS,
    agy_hooks_json: GEMINI_AGY_HOOKS_JSON_ABS,
    agy_hooks_backup: agyHooksBackup,
    settings_json: GEMINI_SETTINGS_JSON_ABS,
    settings_backup: settingsBackup,
    profile,
    hook_events: hookEvents,
  };
}

function applyGeminiHookCompletion(getState, onEachTask, snapshot, options = {}) {
  if (!snapshot) return 0;
  const isAfterAgent =
    snapshot.event_name === 'AfterAgent' &&
    snapshot.generating === false &&
    snapshot.event_source_kind !== 'scan' &&
    snapshot.source_kind !== 'scan';
  const isAgyDone =
    snapshot.event_name === 'Stop' &&
    snapshot.completion_hint === true &&
    snapshot.generating === false &&
    snapshot.event_source_kind !== 'scan' &&
    snapshot.source_kind !== 'scan';
  // Suspend/reschedule guard: a cancel is only actionable once it has aged past the store's
  // confirmation window (AGY_CANCEL_CONFIRM_MS) without a fresh generation clearing it. At hook
  // ingest the cancel is always fresh, so this push path never acts on it — the watch poller
  // (getGeminiCancelHint, same window) confirms it ~1.5–3.5s later. The antigravity app's wakeup
  // mechanism cancels-then-resumes within ~0.5s, which used to false-cancel checkin runs here.
  const cancelAgeMs = Date.now() - (Date.parse(snapshot.cancel_hint_at || snapshot.updated_at || '') || 0);
  const isAgyCancel = snapshot.cancel_hint === true && cancelAgeMs >= AGY_CANCEL_CONFIRM_MS;
  const isPermissionPending =
    (snapshot.event_name === 'Notification' && snapshot.notification_type === 'ToolPermission') ||
    snapshot.permission_pending === true;
  const isQuestionPending = snapshot.question_pending === true;
  const permissionResolvedMs = Date.parse(snapshot.permission_resolved_at || '') || 0;
  const questionResolvedMs = Date.parse(snapshot.question_resolved_at || '') || 0;
  const isPermissionResolved = permissionResolvedMs && snapshot.permission_pending !== true;
  const isQuestionResolved = questionResolvedMs && snapshot.question_pending !== true;
  const isGateResolution = isPermissionResolved || isQuestionResolved;
  if (
    !isAfterAgent &&
    !isAgyDone &&
    !isAgyCancel &&
    !isPermissionPending &&
    !isQuestionPending &&
    !isGateResolution
  ) return 0;
  const clearReason = isQuestionPending
    ? 'question_pending'
    : isPermissionPending
      ? 'permission_pending'
      : isAgyCancel
        ? 'cancel'
        : 'completion';
  const gate = clearReason === 'question_pending' ? 'question' : clearReason === 'permission_pending' ? 'permission' : '';
  const resolvedGate = isQuestionResolved ? 'question' : isPermissionResolved ? 'permission' : '';
  let completedCount = 0;
  const targetTranscript = typeof snapshot.transcript_path === 'string' ? snapshot.transcript_path : '';
  const targetSessionId = normalizeSessionId(snapshot.session_id);
  const targetHost =
    (typeof snapshot.remote_host === 'string' && snapshot.remote_host.trim()) ||
    (typeof snapshot.host === 'string' && snapshot.host.trim()) ||
    '';
  const snapMs = Date.parse(snapshot.updated_at || '') || 0;
  for (const project of getState().projects || []) {
    for (const task of project.tasks || []) {
      // 'done' = checked: a paused needs-input watch resumes on a checked task too.
      if ((task.status === 'todo' || task.status === 'done') && task.watch_finished?.needs_input && task.paused_watch_tracking && !gate) {
        const originalPausedWt = task.paused_watch_tracking, originalPause = task.watch_finished;
        // A native CLI gate answer resumes this exact link. Keep the canonical object so
        // its already verified checklist survives while the next invocation is being written.
        const pausedWt = normalizeWatchTracking(originalPausedWt, { keepCanonicalAgyCli: isGateResolution });
        const pausedAtMs = Date.parse(task.watch_finished.paused_at || pausedWt?.clear_signal_at || '') || 0;
        if (pausedWt?.kind === 'ide_agent' && (pausedWt.provider === 'gemini' || pausedWt.provider === 'gemini_cli')) {
          // Same machine only (was: either side hostless matched any host).
          if (bindingAcceptsEvidence(pausedWt, { remote_host: targetHost })) {
            const watchTranscript = typeof pausedWt.transcript_path === 'string' ? pausedWt.transcript_path : '';
            const watchSessionId = normalizeSessionId(pausedWt.session_id);
            const transcriptMatch = targetTranscript && watchTranscript && targetTranscript === watchTranscript;
            const sessionMatch = targetSessionId && watchSessionId && targetSessionId === watchSessionId;
            let subAgentMatch = false;
            if (targetSessionId && typeof options.subAgentIds === 'function') {
              try {
                const ids = options.subAgentIds(pausedWt) || [];
                subAgentMatch = ids.some((id) => normalizeSessionId(id) === targetSessionId);
              } catch {
                subAgentMatch = false;
              }
            }
            const resolvedAtMs = resolvedGate === 'question' ? questionResolvedMs : permissionResolvedMs;
            const pausedGateSessionId = normalizeSessionId(pausedWt.clear_session_id || '');
            const exactPausedGateMatch =
              !pausedGateSessionId || (targetSessionId && targetSessionId === pausedGateSessionId);
            if (
              isGateResolution &&
              pausedWt.clear_gate === resolvedGate &&
              (transcriptMatch || sessionMatch || subAgentMatch) &&
              exactPausedGateMatch &&
              (!pausedAtMs || !resolvedAtMs || resolvedAtMs > pausedAtMs) &&
              // agy-cli: a prompt closed under the conversation's own cancel is not an answer (lib/watch_tracker.js).
              !(typeof options.resolutionUnderCancel === 'function' && options.resolutionUnderCancel(pausedWt, snapshot))
            ) {
              if (task.paused_watch_tracking !== originalPausedWt || task.watch_finished !== originalPause) continue;
              // agy-cli: another gate of the tree still waits on the user (hold policy: Blocked while any agent waits).
              // The pause is handed to that gate (its kind is what the row shows); its own close resumes it.
              if (typeof options.handOffHeldGate === 'function') {
                let moved = false;
                try { moved = options.handOffHeldGate(task, pausedWt, pausedAtMs) === true; } catch { moved = false; }
                if (moved) { task.paused_watch_tracking = pausedWt; completedCount += 1; continue; }
              }
              // This exact native gate resolution owns the normalized pause.
              // Preserve that provenance for the child's existing question;
              // manual relinks and unrelated resume paths cannot inherit it.
              task.paused_watch_tracking = pausedWt;
              if (typeof options.resumeTask === 'function') {
                options.resumeTask(task, pausedWt);
              } else if (typeof onEachTask === 'function') {
                resumeWatchTracking(task, pausedWt, (t, status) => {
                  t.status = status;
                });
              }
              completedCount += 1;
              continue;
            }
            // Sub-agent match only counts for a cancel here: a child's *done* is not the parent's
            // done (cascade), but a child's *cancel* tears down the whole run including the parent.
            if (
              !isGateResolution &&
              (transcriptMatch || sessionMatch || (isAgyCancel && subAgentMatch)) &&
              (!pausedAtMs || !snapMs || snapMs > pausedAtMs)
            ) {
              // agy-cli: a parent cancel while a sub-agent of the tree still waits on a gate keeps the row Blocked on it.
              if (isAgyCancel && typeof options.holdTreeCancel === 'function') {
                let tree = null;
                try { tree = options.holdTreeCancel(task, pausedWt, snapshot); } catch { tree = null; }
                if (tree?.hold) { if (tree.changed) { task.paused_watch_tracking = pausedWt; completedCount += 1; } continue; }
              }
              const markerWt = { ...pausedWt };
              if (Object.hasOwn(markerWt, 'agy_tree_cancel_at')) delete markerWt.agy_tree_cancel_at;
              if (Object.hasOwn(markerWt, 'agy_tree_cancel_gate')) delete markerWt.agy_tree_cancel_gate;
              markerWt.clear_gate = null;
              markerWt.clear_reason = null;
              markerWt.clear_signal_at = null;
              markerWt.clear_event_name = '';
              markerWt.clear_session_id = null;
              if (isAgyCancel) markCancelledWatchClear(markerWt);
              else if (isAgyDone) markerWt.agy_done_basis = 'fully-idle-stop'; // lib/agy_done_basis.js
              task.last_watch_clear = null;
              recordWatchFinished(task, markerWt);
              completedCount += 1;
            }
          }
        }
        continue;
      }
      if (task.status !== 'waiting' && task.status !== 'done') continue; // done = checked; its live watch keeps running
      // agy-cli: a resolution stamp carried over from an earlier row is not this event's own resolution; a fully idle Stop
      // (or a cancel or gate) after answered gates is then handled as itself (lib/watch_tracker.js agyCliCarriedResolution).
      if (isGateResolution && !((isAgyDone || isAgyCancel || gate) && typeof options.carriedResolution === 'function'
        && options.carriedResolution(task.watch_tracking, snapshot))) continue;
      const wt = task.watch_tracking;
      if (!wt || wt.kind !== 'ide_agent' || (wt.provider !== 'gemini' && wt.provider !== 'gemini_cli')) continue;
      const linkedAtMs = Date.parse(wt.linked_at || '') || 0;
      if (linkedAtMs && snapMs && snapMs <= linkedAtMs) continue;
      const watchHost = typeof wt.host === 'string' ? wt.host.trim() : '';
      if (!bindingAcceptsEvidence(wt, { remote_host: targetHost })) continue; // same machine only
      const watchTranscript = typeof wt.transcript_path === 'string' ? wt.transcript_path : '';
      const watchSessionId = normalizeSessionId(wt.session_id);
      const transcriptMatch = targetTranscript && watchTranscript && targetTranscript === watchTranscript;
      const sessionMatch = targetSessionId && watchSessionId && targetSessionId === watchSessionId;
      let subAgentMatch = false;
      // A cancel snapshot carries the cancelled child's conversationId; cancelling a sub-agent
      // tears down the whole run, so map it back to the tracked parent (as the gate paths do).
      if ((gate || isAgyCancel) && targetSessionId && typeof options.subAgentIds === 'function') {
        try {
          const ids = options.subAgentIds(wt) || [];
          subAgentMatch = ids.some((id) => normalizeSessionId(id) === targetSessionId);
        } catch {
          subAgentMatch = false;
        }
      }
      if (!transcriptMatch && !sessionMatch && !subAgentMatch) continue;
      if (isAgyCancel) {
        const held = options.holdWorkingTreeCancel?.(wt, snapshot);
        if (held?.hold) {
          if (held.changed) completedCount += 1;
          continue;
        }
        // Cancelled turn → clears straight back to monitor (no done / needs-input).
        markCancelledWatchClear(wt);
      } else if (!gate && isAgyDone) {
        // A sub-agent that emits no hooks and is natively still running (its summaries row / DB) holds this Done; the
        // poller's cascade-gated primary hint completes it once the tree is quiet.
        try { if (typeof options.hooklessChildrenHold === 'function' && options.hooklessChildrenHold(wt)) continue; } catch {}
        try { if (typeof options.stopHold === 'function' && options.stopHold(wt)) continue; } catch {}
        // The conversation's own fullyIdle:true Stop is this Done's basis (lib/agy_done_basis.js).
        wt.agy_done_basis = 'fully-idle-stop';
      } else if (gate) {
        // Carry the gate on the watcher so completeWatchTask/finishedMarker flags needs_input.
        wt.clear_gate = gate;
        wt.clear_reason = clearReason;
        // Bind the pause to the exact conversation that owns the gate, as the poller's pause does
        // (watch_tracker markHumanGateWatchClear): a sibling child's resolution must not resume a pause
        // another child's (or the parent's) gate still holds. Without an owner, any tree member's
        // resolution resumed this push-path pause (tests/agy_cli_child_gate_late_close.test.js).
        if (targetSessionId) wt.clear_session_id = targetSessionId;
        task.last_watch_clear = {
          kind: 'ide_agent',
          provider: 'gemini',
          source: wt.source === 'ssh' ? 'ssh' : 'local',
          host: watchHost || targetHost || '',
          session_id: watchSessionId || targetSessionId || '',
          transcript_path: watchTranscript || targetTranscript || '',
          reason: clearReason,
          gate,
          event_name: snapshot.event_name || '',
          signal_at: snapshot.updated_at || '',
          cleared_at: nowIso(),
        };
      }
      onEachTask(task);
      completedCount += 1;
    }
  }
  return completedCount;
}

function shouldDeferGeminiCancelForPendingGate(options = {}) {
  if (options.overridePendingGate) return false;
  const sid = normalizeSessionId(options.conversationId || options.session_id || '');
  if (!sid) return false;
  const remoteHost = typeof options.remoteHost === 'string' ? options.remoteHost.trim() : '';
  const snapshots = Array.isArray(options.snapshots) ? options.snapshots : [];
  for (const snap of snapshots) {
    if (!snap || normalizeSessionId(snap.session_id) !== sid) continue;
    const snapHost =
      (typeof snap.remote_host === 'string' && snap.remote_host.trim()) ||
      (typeof snap.host === 'string' && snap.host.trim()) ||
      '';
    if (remoteHost) {
      if (snapHost !== remoteHost) continue;
    } else if (snapHost) {
      continue;
    }
    if (snap.permission_pending) return true;
    if (snap.event_name === 'Notification' && snap.notification_type === 'ToolPermission') return true;
    if (snap.agy_pending_pre_tool_step != null) return true;
    if (snap.question_pending) return true;
  }
  return !remoteHost && !!options.appHasPendingPermission;
}

async function completeGeminiPermissionWatchIfPending(task, options = {}) {
  const wt = task.watch_tracking;
  if (!wt || (task.status !== 'waiting' && task.status !== 'done')) return 0;
  if (wt.provider !== 'gemini' && wt.provider !== 'gemini_cli') return 0;
  const subAgentIds =
    typeof options.subAgentIds === 'function'
      ? (() => {
          try {
            return options.subAgentIds(wt) || [];
          } catch {
            return [];
          }
        })()
      : [];
  let snap = geminiHookStore.getPermissionPendingHintForTracking(wt, { subAgentIds });
  if (!snap && wt.session_id) {
    let signal;
    const binding = () => JSON.stringify([wt.kind, wt.provider, wt.source, wt.host, wt.remote_host,
      wt.session_id, wt.transcript_path, wt.linked_at]);
    const linkedBinding = binding();
    const beforeSnapshot = geminiHookStore.getActiveGenerationForTracking(wt);
    // A delayed DB result must not overwrite a new binding, a cancellation, or a newer native
    // resolution/activity snapshot. The pre-link timestamp floor itself remains unchanged.
    const bindingStillCurrent = () => task.watch_tracking === wt && binding() === linkedBinding
      && (task.status === 'waiting' || task.status === 'done')
      && (storage.getState().projects || []).some(project => project.tasks?.includes(task));
    if (wt.source === 'ssh') {
      // SSH tracking was removed (2026-11-18): no remote read, and never a local read for a remote watch.
      return 0;
    } else {
      const pending = await agyLocalSessionPendingPermission(wt.session_id);
      // R24-11: the SSH branch's guard. A newer native activity snapshot during the probe makes this
      // answer stale for the binding: nothing is applied now and the local AGY poll asks again.
      if (!bindingStillCurrent()) return 0;
      if (geminiHookStore.getActiveGenerationForTracking(wt) !== beforeSnapshot) {
        geminiLinkPermissionRechecks.set(task, wt);
        return 0;
      }
      if (pending === true) signal = { kind: 'permission_requested', conversationId: wt.session_id };
      else if (pending === null) geminiLinkPermissionRechecks.set(task, wt); // unknown: re-checked by the local AGY poll
    }
    if (signal) {
      const body = agyAppSignalToGeminiHookBody(signal);
      const result = body ? geminiHookStore.ingestEvent(body) : null;
      snap = result?.snapshot || null;
    }
  }
  if (!snap) return 0;
  const completed = applyGeminiHookCompletion(
    () => storage.getState(),
    (t) => {
      completeWatchTask(t);
    },
    snap,
    options
  );
  if (completed > 0) await storage.save();
  return completed;
}

// W48: the local pending-gate answer for one conversation across the three AGY data roots, probed in
// the order and with the short-circuit the link and cancel checks always used: true (a pending gate row),
// false (none, or no DB) or null (a conversation DB has a -wal without a -shm and was not opened,
// lib/agy_db_sidecars.js): unknown right now, never "no gate".
async function agyLocalSessionPendingPermission(sessionId) {
  const cli = await agyCliSessionHasPendingPermission(sessionId);
  if (cli === true) return true;
  const app = await agyAppSessionHasPendingPermission(sessionId);
  if (app === true) return true;
  return cli === null || app === null ? null : false;
}

// W48/R24-2: watch links whose local pending-gate check could not read the conversation DB (null).
// A pre-link gate is not in the hook store's hint (pre-link snapshots are skipped) and the permission
// poller does not re-emit a request it already recorded, so the link check itself is re-run: the local
// AGY poll calls recheckGeminiLinkPermissions until a definite answer, a relink/unlink, or the task
// leaving waiting/done (task -> the watch_tracking object it was linked with).
const geminiLinkPermissionRechecks = new Map();

// W48/R24-2: re-run the link check of every queued watch whose binding is unchanged and whose task is
// still on the board; completeGeminiPermissionWatchIfPending queues it again on another null answer.
async function recheckGeminiLinkPermissions(options = {}) {
  let completed = 0;
  for (const [task, wt] of [...geminiLinkPermissionRechecks]) {
    if (wt?.source === 'ssh') continue;
    geminiLinkPermissionRechecks.delete(task);
    if (task.watch_tracking !== wt
      || !(storage.getState().projects || []).some((project) => project.tasks?.includes(task))) continue;
    completed += await completeGeminiPermissionWatchIfPending(task, options);
  }
  return completed;
}

function phase1FallbackOptIn(port) {
  if (process.env.ORCHESTRA_AUTO_CONTEXT_PHASE1_FALLBACK !== '1'
    || !process.env.ORCHESTRA_DATA_DIR || Number(port) === 47824) return false;
  const configured = storage.DATA_DIR;
  if (isStableInstance({ dataDir: configured, localPort: port })) return false;
  // Only the canonical dev data or an explicitly selected temporary data directory may use this
  // phase-1 seam. Resolve links so a temporary symlink cannot point at persistent user data.
  let dataDir;
  try { dataDir = fs.realpathSync(configured); } catch { return false; }
  if (isStableInstance({ dataDir, localPort: port })) return false;
  if (Number(port) === 47823) {
    const devDir = path.join(os.homedir(), DEV_DIR_NAME);
    try { return dataDir === fs.realpathSync(devDir); } catch { return false; }
  }
  const tempRoot = fs.realpathSync(os.tmpdir());
  const relative = path.relative(tempRoot, dataDir);
  return !!relative && relative !== '..' && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

function buildApp(port = DEFAULT_PORT, options = {}) {
  // Preserve the old HTTP qualification against disposable archived-source fixtures.
  // Normal startup and test mode alone both retire the route.
  const replayDesktopCowork = process.env.ORCHESTRA_TEST_MODE === '1' && options.replayDesktopCowork === true;
  // The same for the retired ChatGPT Work local route (Kaj, 2026-11-29): only disposable test fixtures may still link and serve it.
  const replayChatGptWorkLocal = process.env.ORCHESTRA_TEST_MODE === '1' && options.replayChatGptWorkLocal === true;
  // agy-app (H26 app-11): the app's own summaries title after the link, once it appears and when it changes.
  const agyAppNativeTitles = createAgyAppNativeTitles({ getState: () => storage.getState(), onChanged: () => storage.save() });
  // agy-cli: the CLI's own summaries title after the link, once it appears and when it changes (lib/agy_cli_title.js).
  const agyCliNativeTitles = createAgyCliNativeTitles({ getState: () => storage.getState(), onChanged: () => storage.save() });
  const claudeNativeTitles = createClaudeNativeTitles({
    getState: () => storage.getState(), onChanged: () => storage.save(),
    onObservation: payload => productionRecordingObserver?.('background-native-source',payload) });
  const pendingWatchLinkOwners = new WeakMap();
  const contextWatches = () => (storage.getState().projects || []).flatMap(project =>
    (project.tasks || []).flatMap(task => {
      const watch=task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
      return watch ? [{watch,owner_id:task.id,binding_epoch:task.claude_context_source_epoch}] : [];
    }));
  const contextBase = `http://${HOST.includes(':')?'[::1]':'127.0.0.1'}:${port}`;
  let contextRegistry = null;
  let contextRegistryLoaded = false;
  const restoreContextRegistry = () => {
    if (contextRegistryLoaded || !storage.isLoaded()) return contextRegistry;
    contextRegistryLoaded = true;
    try {
      const dataDir = fs.realpathSync(storage.DATA_DIR);
      contextRegistry = require('./lib/claude_context_window_registry').createClaudeContextWindowRegistry({
        dataDir,apiBase:contextBase,
        instanceId:crypto.createHash('sha256').update(JSON.stringify(['orchestra-claude-context-v1',dataDir,contextBase])).digest('hex'),
      });
      contextRegistry.restore({broker:claudeContextProducer,currentBindings:contextWatches()
        .filter(entry=>typeof entry.binding_epoch==='string' && entry.binding_epoch)
        .map(entry=>({taskId:entry.owner_id,watch:entry.watch,bindingEpoch:entry.binding_epoch}))});
    } catch { contextRegistry = null; }
    return contextRegistry;
  };
  const contextAdmission = require('./lib/claude_context_window_admission').createClaudeContextNativeAdmissionBridge({
    getWatches:contextWatches,getNativeSnapshots:()=>claudeHookStore.listSnapshots(),
    getConsent:(watch,entry)=>restoreContextRegistry()?.consentFor({taskId:entry?.owner_id,
      watch,bindingEpoch:entry?.binding_epoch}) || null,
  });
  const contextIngressRecording = require('./lib/claude_context_ingress_recording').createObserver({
    observer: productionRecordingObserver, getState: () => storage.getState(),
    getRegistry: () => {
      // A passive recording-only read: never restore, clear consent or inspect
      // private source configuration in order to produce an observation.
      if (!contextRegistry) throw Error('Context registry unavailable');
      const file = require('./lib/claude_context_window_producer').ownedFile(contextRegistry.indexPath, 256 * 1024, true);
      const named = fs.lstatSync(contextRegistry.indexPath);
      if (file.stat.nlink !== 1 || (file.stat.mode & 0o777) !== 0o600 || file.bytes.at(-1) !== 10
        || named.dev !== file.stat.dev || named.ino !== file.stat.ino || named.size !== file.stat.size
        || named.mtimeMs !== file.stat.mtimeMs || named.ctimeMs !== file.stat.ctimeMs) throw Error('Context registry changed');
      const decoded = file.bytes.toString('utf8');
      if (!Buffer.from(decoded).equals(file.bytes)) throw Error('Context registry encoding unavailable');
      const value = JSON.parse(decoded);
      const instanceId = crypto.createHash('sha256').update(JSON.stringify(['orchestra-claude-context-v1',
        fs.realpathSync(storage.DATA_DIR), contextBase])).digest('hex');
      if (value.schema !== 1 || value.instance_id !== instanceId || value.api_base !== contextBase
        || value.source_root !== contextRegistry.sourceRoot || !Array.isArray(value.registrations)
        || value.registrations.length > 64 || Object.keys(value).sort().join(',') !== 'api_base,instance_id,registrations,schema,source_root')
        throw Error('Context registry instance unavailable');
      const tasks = new Set(), installations = new Map(), digest = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
      for (const row of value.registrations) {
        if (!row || Object.keys(row).sort().join(',') !== 'binding,installation,pins'
          || !row.binding || Object.keys(row.binding).sort().join(',') !== 'binding_epoch,task_id,watch_key,watch_linked_at,watch_source_epoch'
          || !Object.values(row.binding).every(v => typeof v === 'string') || tasks.has(row.binding.task_id)
          // Base keys plus only the optional SSH Node/native seal keys (d6ec77877); any other key refuses.
          || !require('./lib/claude_context_window_registry').installationKeysAccepted(row.installation)
          || !['installation_epoch', 'helper_sha256', 'module_sha256', 'native_sha256'].every(k => digest(row.installation[k]))
          || !row.pins || Object.keys(row.pins).sort().join(',') !== 'config,helper,hooks,manifest,module,native,node'
          || !Object.values(row.pins).every(digest)) throw Error('Context registry metadata unavailable');
        tasks.add(row.binding.task_id);
        const previous = installations.get(row.installation.installation_id), signature = JSON.stringify([row.installation, row.pins]);
        if (previous && previous !== signature) throw Error('Context registry installation conflict');
        installations.set(row.installation.installation_id, signature);
      }
      return value;
    },
  });
  const claudeContextProducer = require('./lib/claude_context_window_producer').createClaudeContextProducerBroker({
    store:require('./lib/claude_context_window_acquisition').defaultClaudeContextAcquisitionStore,
    verifySession:contextAdmission.verifySession,isSessionCurrent:contextAdmission.isSessionCurrent,
    onObservation: productionRecordingObserver ? contextIngressRecording : null,
  });
  let desktopContextRegistry = null, desktopContextIntegration = null, desktopContextRearm = null;
  const desktopContextWatches = () => (storage.getState().projects || []).flatMap(project =>
    (project.tasks || []).flatMap(task => {
      const watch = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
      return watch?.provider === 'claude' && watch.surface === 'claude-code-desktop'
        ? [{ watch, owner_id: task.id, binding_epoch: task.claude_desktop_context_source_epoch }] : [];
    }));
  const desktopContextTask = id => {
    const matches = (storage.getState().projects || []).flatMap(project => (project.tasks || []).filter(task => task.id === id));
    return matches.length === 1 ? matches[0] : null;
  };
  const desktopVisibleAccount = process.env.ORCHESTRA_TEST_MODE === '1'
    && !options.desktopAccountReadRows && !options.cloudDesktopAccountReadRows ? null
    // No recording observer: the account figures never enter the app trace, as the Cloud rows' did not (Kaj, 2026-11-21).
    : require('./lib/claude_desktop_visible_account').createDesktopVisibleAccount({
      findTask:desktopContextTask, readRows:options.desktopAccountReadRows,
    });
  if (desktopVisibleAccount) liveFeedTailAdapters.push({ desktopVisibleAccount });
  const restoreDesktopContext = () => {
    if (desktopContextIntegration || !storage.isLoaded()) return desktopContextIntegration;
    try {
      const dataDir = fs.realpathSync(storage.DATA_DIR);
      desktopContextRegistry = require('./lib/claude_context_window_registry').createClaudeContextWindowRegistry({
        dataDir, apiBase: contextBase, surface: 'claude-code-desktop',
        instanceId: crypto.createHash('sha256').update(JSON.stringify(['orchestra-desktop-context-v1', dataDir, contextBase])).digest('hex'),
      });
      desktopContextIntegration = require('./lib/claude_desktop_context_window_integration').createClaudeDesktopContextIntegration({
        apiBase: contextBase, getWatches: desktopContextWatches,
        onDirectHelper: ({ helper_pid, session_id }) => {
          const owners = desktopContextWatches().filter(entry => entry.watch.session_id === session_id);
          if (owners.length !== 1) return;
          const task = desktopContextTask(owners[0].owner_id);
          if (task && desktopContextRearm?.finalizeFromHelper(task, owners[0].watch, helper_pid)) storage.save();
        },
        getConsent: (watch, entry) => desktopContextRegistry.consentFor({ taskId: entry?.owner_id,
          watch, bindingEpoch: entry?.binding_epoch }),
        onAttempt: payload => {
          const owner = desktopContextWatches().filter(entry => entry.watch.source !== 'ssh' && !entry.watch.host
            && entry.watch.session_id === payload.session_id
            && desktopContextRegistry.consentFor({ taskId: entry.owner_id, watch: entry.watch,
              bindingEpoch: entry.binding_epoch })?.source_key === payload.installation_id);
          if (owner.length === 1) productionRecordingObserver?.('retained-source-attempt', {
            task_id: owner[0].owner_id, watch: owner[0].watch, source_kind: 'claude-desktop-function-context', input: payload,
          });
        },
        onObservation: payload => {
          const owner = desktopContextWatches().filter(entry => bindingKeyForWatch(entry.watch) === bindingKeyForWatch(payload.watch));
          if (owner.length === 1) productionRecordingObserver?.('retained-source-input', {
            task_id: owner[0].owner_id, watch: payload.watch, source_kind: 'claude-desktop-function-context',
            input: payload.observation, output: payload.output, binding: payload.binding, native_source: payload.native_source,
          });
        },
      });
      desktopContextRearm = require('./lib/claude_desktop_context_window_rearm').createClaudeDesktopContextWindowRearm({
        registry: desktopContextRegistry, broker: desktopContextIntegration, getCurrentTask: desktopContextTask,
      });
      desktopContextRegistry.restore({ broker: desktopContextIntegration,
        currentBindings: desktopContextWatches().filter(entry => typeof entry.binding_epoch === 'string' && entry.binding_epoch)
          .map(entry => ({ taskId: entry.owner_id, watch: entry.watch, bindingEpoch: entry.binding_epoch })) });
    } catch { desktopContextRearm?.close(); desktopContextRearm = null; desktopContextIntegration = null; desktopContextRegistry = null; }
    return desktopContextIntegration;
  };
  require('./lib/claude_desktop_context_window_stats').installClaudeDesktopContextStatsReader(restoreDesktopContext);
  const childPermissionMetadata = require('./lib/claude_cli310_child_metadata');
  const currentChildPermissionTask = id => {
    const matches = (storage.getState().projects || []).flatMap(p => (p.tasks || []).filter(t => t.id === id));
    return matches.length === 1 ? matches[0] : null;
  };
  // Only product registration is restored. Native values still require a fresh
  // physical parent/meta/child read and the current ring's exact human query.
  try { if (storage.isLoaded()) childPermissionMetadata.configurePermissionContinuations(
    liveFeedService.ring, {dataDir: storage.DATA_DIR, getTask: currentChildPermissionTask});
  } catch { /* Optional private registration cannot block the server. */ }
  const onClaudeCliContextGateTransition = (kind, task, watch, transition) => {
    const hooks = hookEventLog.since('claude');
    const registry = restoreContextRegistry();
    const transfer = () => {
      if (typeof registry?.nativeGateTransfer !== 'function') return transition();
      return registry.nativeGateTransfer(kind, { broker: claudeContextProducer, task, watch,
        bindingEpoch: task.claude_context_source_epoch, hooks, transition,
        currentTask: () => currentChildPermissionTask(task.id),
        reauthorize: handoff => contextAdmission.reauthorizeNativeGate(handoff) });
    };
    return childPermissionMetadata.nativePermissionTransition(kind,
      {ring: liveFeedService.ring, task, watch, hooks, transition: transfer});
  };
  const revokeContextWatch = (watch,task) => {
    if (task) {
      childPermissionMetadata.revokePermissionContinuations(liveFeedService.ring, task);
      if(isClaudeCoworkHookTracking(watch))coworkHookContentStore?.revoke(task.id);
      restoreContextRegistry()?.revokeTask(task.id);
      desktopVisibleAccount?.revoke(task);
      restoreDesktopContext(); desktopContextRearm?.drop(task.id); desktopContextRegistry?.revokeTask(task.id);
      delete task.claude_context_source_epoch;
      delete task.claude_desktop_context_source_epoch;
    }
    if (watch) claudeContextProducer.revokeWatch(watch);
    if (watch) desktopContextIntegration?.revokeWatch(watch);
  };
  // Restore registration and exact authorization only. Live leases/values remain empty until
  // the native source independently re-enrolls on a real event after this app starts.
  restoreContextRegistry();
  // The optional local module is initialized only after storage is loaded. Hook-only entrypoints
  // construct this app before load and must not create an instance database as a side effect.
  let autoContextUsage = null;
  if (storage.isLoaded()) {
    try {
      const modulePath = options.autoContextUsageModulePath || path.join(__dirname, 'private', 'auto_context_usage');
      if (fs.existsSync(`${modulePath}.js`)) {
        autoContextUsage = require(modulePath).createAutoContextUsage({ dataDir: storage.DATA_DIR });
      }
    } catch (err) {
      console.warn('[server] optional auto context usage unavailable:', err?.message || err);
    }
  }
  // Keep phase 1's explicit dev/disposable fallback without enrolling ordinary users.
  const phase1FallbackEnabled = options.autoContextEnabled === true || phase1FallbackOptIn(port);
  const selectedAutoContextBackend = () => {
    if (!storage.isLoaded()) return null;
    const settings = appSettingsView();
    const available = listAgentClis()[settings.auto_context_tool];
    return available?.selectable ? { tool: settings.auto_context_tool, model: settings.auto_context_model } : null;
  };
  const autoContextEnabled = () => phase1FallbackEnabled || !!selectedAutoContextBackend();
  // Default off: only ORCHESTRA_GENERATED_CALL_TAP=1 on a dev or disposable data dir records each backend call.
  const generatedCallTap = createGeneratedCallTap({ dataDir: storage.DATA_DIR, port });
  const autoContextRunner = generatedCallTap ? generatedCallTap.wrap(options.autoContextRunBackend || runSummary)
    : options.autoContextRunBackend || runSummary;
  let lastAutoContextCall = null;
  const disableAutoContextUsage = err => {
    console.warn('[server] optional auto context usage unavailable:', err?.message || err);
    try { autoContextUsage?.close(); } catch { /* already unavailable */ }
    autoContextUsage = null;
  };
  const autoContextOnCall = (record, metadata) => {
    lastAutoContextCall = { status: record.status, tool: record.tool, model: record.model,
      duration_ms: record.duration_ms, at: new Date().toISOString(),
      // A fixed reason code, never provider text: Settings names agy's toolPermission for it (W100).
      ...(record.reason === AGY_TOOL_PERMISSION ? { reason: AGY_TOOL_PERMISSION } : {}) };
    try { autoContextUsage?.recordCall(record, metadata); } catch (err) { disableAutoContextUsage(err); }
    try { generatedCallTap?.settle(record, metadata); } catch { /* optional recorder */ }
    try { options.autoContextOnCall?.(record, metadata); } catch { /* optional recorder */ }
  };
  const autoContextOnSkip = reason => {
    try { autoContextUsage?.recordSkip(reason); } catch (err) { disableAutoContextUsage(err); }
    try { options.autoContextOnSkip?.(reason); } catch { /* optional recorder */ }
  };
  let generatedBrowserStore = null;
  let generatedCloudSettingsEpoch = 0;
  let coworkHookContentStore = null;
  const generatedTaskFeed=(task,since,at,history)=>{
    const watch = liveFeedWatchBinding(task);
    if (!replayDesktopCowork && isDesktopCoworkWatch(watch)) return null;
    if (!replayChatGptWorkLocal && isChatGptWorkLocalWatch(watch)) return null;
    const row=liveFeedService.buildTaskFeed(task,since,at,history);
    if (isDesktopCoworkChromeWatch(watch)) {
      const authority = desktopCoworkTracker.publicationAuthority?.(watch);
      if (!authority?.available || !authority.bodyEpoch || row?.session_key !== watch.session_id
        || row.watch_linked_at !== watch.linked_at || !authority.turn) return null;
      const binding = `${watch.session_id}:${watch.linked_at}:local`;
      const own = event => event?.source_kind === watch.source_kind && event.cowork_binding === binding
        && event.cowork_session === watch.session_id && event.cowork_query === authority.turn
        && !event.agent_id && !event.source && event.manual !== true && !event.generated_source_revoked;
      const entry = liveFeedService.ring.ensure(task.id);
      const prompt = entry.turn_prompt;
      if (!own(prompt) || prompt.kind !== 'prompt' || prompt.prompt_origin !== 'human') return null;
      const events = row.events.filter(own);
      if (!events.some(event => event.kind === 'prompt' && event.cowork_event_id === prompt.cowork_event_id)) return null;
      const stop = events.findLast(event => event.kind === 'stop');
      // The public native ordinal stays stable with the text grant off. The
      // generators use the verified ring turn to read that exact prompt.
      return { ...row, turn_id: entry.turn_id, events, history_events: (row.history_events || []).filter(own),
        lifecycle: { ...row.lifecycle, stop_text: stop?.text || null } };
    }
    return coworkHookContentStore?.generatedFeed(task,row) ?? (isClaudeCoworkHookTracking(watch)?null:row);
  };
  const defaultGeneratedSourceConsent = require('./lib/generated_source_consent').createGeneratedSourceConsent({
    browserStore: () => generatedBrowserStore, settings: appSettingsStore,
    cloudCowork: () => claudeCloudCoworkTracker,
    hub: () => claudeHubTracker,
    coworkHook:()=>coworkHookContentStore,
    settingsEpoch: () => generatedCloudSettingsEpoch,
  });
  const generatedSourceConsent = options.autoContextSourceConsent || ((task, watch) => {
    if (!isDesktopCoworkChromeWatch(watch)) return defaultGeneratedSourceConsent(task, watch);
    if (watch !== (liveFeedWatchBinding(task) || task?.completed_watch_tracking)) return { allowed: false };
    const consent = desktopCoworkTracker.contentConsent?.(watch);
    const authority = consent?.allowed === true ? desktopCoworkTracker.publicationAuthority?.(watch) : null;
    if (!authority?.turn || authority.bodyEpoch !== consent.epoch) {
      return { allowed: false };
    }
    const prompt = desktopCoworkTracker.history(watch)?.content?.[authority.turn]?.text;
    if (typeof prompt !== 'string' || !prompt.trim()) return { allowed: false };
    return { ...consent, epoch: JSON.stringify([generatedCloudSettingsEpoch, consent.epoch, authority.turn]) };
  });
  const generatedRing = options.autoContextRing || {
    ...liveFeedService.ring,
    promptForAutoContext(taskId, turnId) {
      if (turnId == null && desktopCoworkTasks().some(task => task.id === taskId)) return '';
      return liveFeedService.ring.promptForAutoContext(taskId, turnId);
    },
  };
  const autoContext = createAutoContext({
    getSourceConsent: generatedSourceConsent,
    getTask: (candidate) => (storage.getState().projects || []).some((p) => (p.tasks || []).includes(candidate))
      ? candidate : null,
    projectForTask: (task) => (storage.getState().projects || []).find((p) => (p.tasks || []).includes(task)),
    buildTaskFeed: options.autoContextBuildTaskFeed ||
      generatedTaskFeed,
    ring: generatedRing,
    save: () => storage.save(),
    isEnabled: autoContextEnabled,
    getBackend: selectedAutoContextBackend,
    runBackend: autoContextRunner,
    onCall: autoContextOnCall,
    onSkip: autoContextOnSkip,
  });
  // Auto TODO reuses Auto Context's evidence, tool, isolation, queue and ledger with its own
  // one-line contract. It has no phase-1 fallback: without a chosen tool it writes nothing.
  const autoTodo = createAutoTodo({
    getSourceConsent: generatedSourceConsent,
    getTask: (candidate) => (storage.getState().projects || []).some((p) => (p.tasks || []).includes(candidate))
      ? candidate : null,
    projectForTask: (task) => (storage.getState().projects || []).find((p) => (p.tasks || []).includes(task)),
    buildTaskFeed: options.autoContextBuildTaskFeed ||
      generatedTaskFeed,
    ring: generatedRing,
    save: () => storage.save(),
    getBackend: selectedAutoContextBackend,
    runBackend: autoContextRunner,
    onCall: autoContextOnCall,
    isOnWatchEnabled: () => appSettingsView().auto_todo_on_watch,
    isOnPromptEnabled: () => appSettingsView().auto_todo_on_prompt,
    isManualEnabled: () => appSettingsView().auto_todo_manual,
    isClearCompletedEnabled: () => appSettingsView().auto_todo_clear_completed,
    ...(options.autoTodoTimers || {}),
  });
  // A Claude Code or Codex prompt you just sent becomes a new TODO line on every local task bound to
  // that session. Task notifications, interrupt markers and redacted bodies are not prompts. Called
  // after the hook's re-arm, so the TODO belongs to the watch this prompt just started. Antigravity's
  // hooks carry no prompt text (PreInvocation also starts wakes), so it has no on-prompt TODO.
  const autoTodoForHookPrompt = (provider, body, snapshot) => {
    const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt || body.remote_host || /^\[redacted:\d+\]$/.test(prompt)
      || (snapshot?.root_prompt_origin && snapshot.root_prompt_origin !== 'human')
      || require('./lib/done_detection').classifyPrompt(prompt, new Map()).kind === 'task_resume'
      || require('./lib/request_interrupted_preview').isUserRequestInterruptedPreview(prompt)) return;
    const { codexWatchMatchesSnapshot } = require('./lib/codex_hook_completion');
    const sessionId = normalizeSessionId(snapshot?.session_id || body.session_id);
    const transcript = String(snapshot?.transcript_path || body.transcript_path || '');
    for (const project of storage.getState().projects || []) for (const task of project.tasks || []) {
      const wt = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
      if (!wt || wt.kind !== 'ide_agent' || wt.provider !== provider || wt.host || wt.remote_host
        || (wt.source && wt.source !== 'local')) continue;
      const matches = provider === 'codex' ? codexWatchMatchesSnapshot(wt, snapshot || body)
        : (transcript && wt.transcript_path === transcript) || (sessionId && normalizeSessionId(wt.session_id) === sessionId);
      if (matches) autoTodo.onPrompt(task, prompt);
    }
  };
  // A server restart cannot resume an in-flight timer. Remove only that transient marker.
  let recoveredPending = false;
  const loadedProjects = storage.isLoaded() ? storage.getState().projects || [] : [];
  for (const project of loadedProjects) for (const task of project.tasks || []) {
    if (task.auto_context?.pending) {
      delete task.auto_context.pending;
      recoveredPending = true;
    }
  }
  // Pending first TODOs are not resumed after a restart; they are marked interrupted instead.
  if (recoverInterruptedFirstTodos(loadedProjects)) recoveredPending = true;
  if (recoveredPending) storage.save();
  setAutoContextObserver((event, task) => autoContext.onWatchEvent(event, task));
  liveFeedService.ring.setOnPrimaryPrompt((taskId, observation) => {
    for (const project of storage.getState().projects || []) for (const task of project.tasks || []) {
      if (task.id === taskId) autoContext.onPrimaryPrompt(task, observation);
    }
  });
  // Recording Codex's trust for Orchestra's own hooks right after an Install click (the click is the user's
  // consent; lib/codex_hook_trust_install.js). Test mode never starts a real codex; tests inject their own.
  const testModeTrust = async () => ({ ok: false, trusted: [], already_trusted: [], verified: false, skipped: true, error: 'trust step disabled in test mode' });
  const codexHookTrust = {
    local: process.env.ORCHESTRA_TEST_MODE === '1' ? testModeTrust : () => require('./lib/codex_hook_trust_install').trustLocalCodexHooks(),
    ...(options.codexHookTrust || {}),
  };
  const app = express();
  // Keeps an installed agy hook script current on this Mac, by rewriting the script file only, and only
  // an earlier build's exact script (lib/agy_hook_script_upgrade.js, W92). It acts only when main() asks
  // for the local check. The local side is on by default only for the user's own Orchestra (the dev,
  // stable or legacy default data folder); a disposable server with its own data folder needs
  // ORCHESTRA_AGY_HOOK_AUTO_UPGRADE=1 for it. A test run (ORCHESTRA_TEST_MODE=1) turns both off unless
  // the variable is set.
  const agyHookScriptUpgrader = options.agyHookScriptUpgrader || createAgyHookScriptUpgrader({
    localScriptPath: GEMINI_LOCAL_HOOK_SCRIPT_ABS,
    localDebugLogPath: resolveAgyHookDebugLog(),
    localDefault: isUserOrchestraDataDir(storage.DATA_DIR),
  });
  // Async Codex questions (request_user_input_async): pending user attention that does not pause
  // execution. One read-only service feeds the board, tray, batch counts and live feed; stored task
  // state, the execution watch and real permission gates stay untouched. Ported from the Linux
  // branch's Lite-only service (c419612079aa) and enabled for every local Codex CLI/Desktop/plugin
  // parent (SSH tracking was removed: no remote reader).
  const codexAsyncAttention = options.codexAsyncAttention || (options.codexAsyncAttention === null
    ? null
    : require('./lib/codex_async_attention').createCodexAsyncAttention({
      getTranscriptCandidates: (watch) => codexHookStore.listSnapshots()
        .filter((row) => !row.remote_host && row.session_id === extractCodexSessionKey(watch.thread_id || watch.session_id))
        .map((row) => row.transcript_path),
    }));
  const projectAsyncAttention = (project) => {
    if (!codexAsyncAttention || !project) return project;
    const { projectCodexAsyncQuestionTask } = require('./lib/codex_async_question_view');
    return { ...project, tasks: (project.tasks || []).map((task) => {
      const binding = codexAsyncAttention.bindingForTask(task);
      const { pending } = codexAsyncAttention.statusForWatch(binding);
      return projectCodexAsyncQuestionTask(task, pending);
    }) };
  };
  if (codexAsyncAttention) {
    liveFeedTailAdapters.push(require('./lib/codex_async_attention').createCodexAsyncFeedPump({
      attention: codexAsyncAttention, ring: liveFeedService.ring }));
  }
  const desktopCoworkTasks = () => (storage.getState().projects || []).flatMap(project => project.tasks || []);
  const desktopCoworkTracker = options.desktopCoworkTracker || createDesktopCoworkTracker({
    dataDir: storage.DATA_DIR, settings: appSettingsStore,
    isEnabled: settings => claudeCoworkBackgroundReadsOptin({ settings, env: process.env }),
    readOwner: options.desktopCoworkOwnerReader || readDesktopCoworkConversationOwner,
    readLiveAccount: options.desktopCoworkLiveAccountReader || readDesktopCoworkLiveAccount,
    now: options.desktopCoworkNow,
    recordingEnabled: typeof productionRecordingObserver === 'function',
    watches: () => desktopCoworkTasks().flatMap(task => {
      const watch = liveFeedWatchBinding(task);
      return isDesktopCoworkChromeWatch(watch) ? [{ taskId: String(task.id), watch }] : [];
    }),
  });
  const recordedDesktopCoworkInputs = new Map();
  const { productionRecordingMembership } = require('./lib/production_recording');
  function recordDesktopCoworkInput(task) {
    const taskId = String(task.id);
    if (!productionRecordingMembership(productionRecordingObserver, taskId)) return;
    const watch = liveFeedWatchBinding(task);
    if (!isDesktopCoworkChromeWatch(watch)) return;
    try {
      const input = desktopCoworkTracker.recordingInput(watch);
      if (!input) return;
      const receipts = input.source_available ? desktopCoworkTracker.recordingScheduleReceipts(watch) : [];
      const source = { input, ...(receipts.length ? { native_schedule_receipts: receipts } : {}) };
      const cursor = require('node:crypto').createHash('sha256').update(JSON.stringify(source)).digest('hex');
      if (recordedDesktopCoworkInputs.get(taskId) === cursor) return;
      recordedDesktopCoworkInputs.set(taskId, cursor);
      productionRecordingObserver('retained-source-input', {
        task_id: taskId, source_kind: DESKTOP_COWORK_CHROME_SOURCE, ...source,
      });
    } catch {
      // Recording failure must not change tracker or feed behavior.
    }
  }
  function refreshDesktopCoworkTasks(tasks = desktopCoworkTasks()) {
    let dirty = false;
    for (const task of tasks) {
      const watch = liveFeedWatchBinding(task);
      if (!isDesktopCoworkChromeWatch(watch)) continue;
      if (applyClaudeCloudCoworkSnapshot(task, desktopCoworkTracker.snapshot(watch.session_id),
        applyTaskStatusChange, options.desktopCoworkNow?.())) dirty = true;
      recordDesktopCoworkInput(task);
    }
    if (dirty) storage.save();
  }
  function browserCoworkWorker(value) {
    if (isBrowserCowork(value)) return value.conversation_id;
    if (value?.provider !== 'claude' || (value.kind && value.kind !== 'browser_chat')
      || ['code', 'design'].includes(value.surface)) return '';
    const chat = claudeBrowserChatId(value.url);
    return chat && chat === normalizeBrowserConversationId(value.conversation_id)
      ? desktopCoworkTracker.workerForConversation?.(chat) || '' : '';
  }
  function coworkOwner(worker, self, desktopOnly = false) {
    return desktopCoworkTasks().find(task => {
      if (task === self) return false;
      const watch = liveFeedWatchBinding(task);
      return isDesktopCoworkChromeWatch(watch) && watch.session_id === worker
        || !desktopOnly && browserCoworkWorker(watch) === worker;
    });
  }
  const claudeCloudCoworkTracker = replayDesktopCowork
    ? options.claudeCloudCoworkTracker || createClaudeCloudCoworkTracker() : null;
  const claudeHubTracker = replayDesktopCowork ? options.claudeHubTracker || createClaudeHubTracker({
    ...(options.claudeHubReader ? { reader: options.claudeHubReader } : {}),
    recordingObserver: productionRecordingObserver,
    getCurrentFrame(id) {
      const matches = (storage.getState().projects || []).flatMap(p => p.tasks || []).filter(t => String(t.id) === String(id));
      if (matches.length !== 1) return null;
      const task = matches[0], watch = liveFeedWatchBinding(task);
      return { task, watch, body_allowed: appSettingsStore().desktop_cloud_text_optin === true && watch?.stream_optin === true };
    },
  }) : null;
  if (claudeHubTracker) liveFeedTailAdapters.push(claudeHubTracker);
  const coworkHookMechanismPolicyVersion = options.coworkHookMechanismPolicyVersion === 1 ? 1 : 2;
  const coworkHookMechanismFeatures = coworkHookMechanismPolicyVersion === 2
    ? options.coworkHookMechanismFeatures || ['gates','children','stable-gate-input','command-cancel-v1',
      'fork-child-completion-v1','fork-background-v1','monitor-work-v1','monitor-stop-cache-v1','one-shot-cron-work-v1',
      // Hold policy v2: a pending child holds with no hook-evidence TTL; background work settles 15 s.
      'hold-v2']
    : undefined;
  const claudeCoworkHookTracker = replayDesktopCowork ? options.claudeCoworkHookTracker || createClaudeCoworkHookTracker({
    dataDir:storage.DATA_DIR, autoEnroll:true, recordingObserver:options.coworkHookRecordingObserver,
    ...(coworkHookMechanismPolicyVersion === 2 ? {mechanismPolicyVersion:2,
      mechanismFeatures:coworkHookMechanismFeatures, completionFenceVersion:1} : {}),
  }) : null;
  if (replayDesktopCowork) coworkHookContentStore=require('./lib/claude_cowork_hook_content_store').createCoworkHookContentStore({
    ring:liveFeedService.ring,contentAllowed:()=>appSettingsStore().desktop_cloud_text_optin===true,
    recordingObserver:options.coworkHookContentRecordingObserver||productionRecordingObserver,
    getFrames:()=> (storage.getState().projects||[]).flatMap(p=>p.tasks||[]).map(task=>{
      const watch=liveFeedWatchBinding(task);return{task,watch,snapshot:isClaudeCoworkHookTracking(watch)
        ?claudeCoworkHookTracker.snapshot(watch):null};
    }),
  });
  if (coworkHookContentStore) liveFeedTailAdapters.push({coworkHookContent:(id,watch)=>coworkHookContentStore.read(id,watch)});
  const coworkCommandCancelSource = replayDesktopCowork && coworkHookMechanismPolicyVersion === 2
    && coworkHookMechanismFeatures?.includes('command-cancel-v1')
    ? createClaudeCoworkCommandCancelSource({ tracker:claudeCoworkHookTracker,
      ...(options.coworkHookCommandCancelRoot ? {root:options.coworkHookCommandCancelRoot} : {}) }) : null;
  const coworkMonitorStopSource = replayDesktopCowork && coworkHookMechanismPolicyVersion === 2
    && coworkHookMechanismFeatures?.includes('monitor-stop-cache-v1')
    ? createClaudeCoworkMonitorStopSource({tracker:claudeCoworkHookTracker,
      ...(options.coworkHookMonitorStopRoot ? {root:options.coworkHookMonitorStopRoot} : {})}) : null;
  // Refresh within the serving request too: a dead receiver never leaves a cached
  // Working/Done card looking current while the ordinary poller is delayed.
  function refreshCoworkHookTasks() {
    if (!replayDesktopCowork) return;
    let changed = false;
    for (const project of storage.getState().projects || []) for (const task of project.tasks || []) {
      const watch = liveFeedWatchBinding(task);
      if (isClaudeCoworkHookTracking(watch)) changed = applyClaudeCoworkHookSnapshot(task,
        claudeCoworkHookTracker.snapshot({...watch, task_id:String(task.id)}), applyTaskStatusChange) || changed;
    }
    coworkHookContentStore.refresh();
    if (changed) storage.save();
  }
  let coworkHookSetup = null;

  const cloudCoworkQueryMetadata = liveFeedService.configureCloudCoworkQueryMetadata(replayDesktopCowork ? request => {
    const task = (storage.getState().projects || []).flatMap(project => project.tasks || [])
      .find(candidate => String(candidate.id) === request.task_id);
    const watch = liveFeedWatchBinding(task);
    const key = value => JSON.stringify([bindingKeyForWatch(value),
      value?.execution_mode, value?.linked_at || null]);
    if (!watch || key(watch) !== request.watch_key) return null;
    const metadata = claudeCloudCoworkTracker.nativeQueryMetadata?.(watch.session_id,
      { expectedQueryId: request.expected_query_id });
    return metadata && key(liveFeedWatchBinding(task)) === request.watch_key
      ? { ...metadata, watch_key: request.watch_key } : null;
  } : null);
  const grokAccountPeriodReader = Object.hasOwn(options, 'grokAccountPeriodReader') ? options.grokAccountPeriodReader
    : process.env.ORCHESTRA_TEST_MODE === '1' ? null
      : require('./lib/grok_account_period').createGrokAccountPeriodReader();
  const grokAccountPeriod = liveFeedService.configureGrokAccountPeriodReader(grokAccountPeriodReader);
  const agyCliAccountLimitsReader = Object.hasOwn(options, 'agyCliAccountLimitsReader') ? options.agyCliAccountLimitsReader
    : process.env.ORCHESTRA_TEST_MODE === '1' ? null
      : require('./lib/agy_cli_native_account_limits').createAgyCliNativeAccountLimitsReader();
  const agyCliAccountLimits = liveFeedService.configureAgyCliAccountLimitsReader(agyCliAccountLimitsReader);
  // The server's own statement of its local AGY CLI account-metadata switch (qualification witnesses).
  const agyCliAccountMetadataEnabled = () => !!agyCliAccountLimitsReader
    && typeof agyCliAccountLimitsReader.metadataEnabled === 'function' && agyCliAccountLimitsReader.metadataEnabled() === true;
  // The historical organization report has its own native acquisition and
  // metadata authority. It does not establish the executing/billing account.
  const organizationMetadataCell = { policy: null, revision: 0 };
  function organizationCurrentFrame(taskId) {
    const current = storage.getState();
    const policy = String(process.env.ORCHESTRA_LIVEFEED_CLAUDE_WEB_STATS || '');
    if (policy !== organizationMetadataCell.policy) {
      organizationMetadataCell.policy = policy;
      organizationMetadataCell.revision++;
    }
    const matches = (current.projects || []).flatMap(p => p.tasks || []).filter(t => t.id === taskId);
    if (matches.length !== 1) return null;
    const task = matches[0];
    return { task, watch: task.watch_tracking, metadata: !/^(0|false|off|no)$/i.test(policy),
      epoch: 'organization-metadata:' + organizationMetadataCell.revision };
  }
  function codeSseCurrentFrame(taskId) {
    const frame=organizationCurrentFrame(taskId);
    if(!frame)return null;
    return {...frame,body_allowed:storage.getState().global_settings?.desktop_cloud_text_optin===true
      && frame.watch?.stream_optin===true,body_epoch:'code-permission-body:'+generatedCloudSettingsEpoch};
  }
  const coworkSsePermissionsView=!replayDesktopCowork || !options.coworkSsePermissionsHomeDir ? null
    :require('./lib/cowork_sse_permissions_view').createCoworkSsePermissionsView({
      homeDir:options.coworkSsePermissionsHomeDir,getCurrentFrame:codeSseCurrentFrame,
      getPublicationFrame(taskId,inspect){inspect();return codeSseCurrentFrame(taskId);}
    });
  if (coworkSsePermissionsView) liveFeedTailAdapters.push(coworkSsePermissionsView);
  // Current permission metadata has its own native source and never changes lifecycle.
  const currentPermissionPolicy = { value: null, revision: 0 };
  function currentPermissionFrame(taskId) {
    const current = storage.getState();
    const projects = current?.projects;
    if (!Array.isArray(projects) || projects.length > 128) return null;
    let found = null, total = 0;
    const data = (object, key) => {
      const descriptor = object && Object.getOwnPropertyDescriptor(object, key);
      return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
    };
    for (let i = 0; i < projects.length; i++) {
      const project = data(projects, String(i)), tasks = data(project, 'tasks');
      if (!Array.isArray(tasks) || (total += tasks.length) > 4096) return null;
      for (let j = 0; j < tasks.length; j++) {
        const task = data(tasks, String(j));
        if (data(task, 'id') !== taskId) continue;
        if (found) return null;
        found = task;
      }
    }
    if (!found) return null;
    const policy = String(process.env.ORCHESTRA_LIVEFEED_CLAUDE_WEB_STATS || '');
    if (policy !== currentPermissionPolicy.value) {
      currentPermissionPolicy.value = policy;
      currentPermissionPolicy.revision++;
    }
    return { task: found, watch: data(found, 'watch_tracking'),
      metadata: !/^(0|false|off|no)$/i.test(policy),
      epoch: 'current-child-permission:' + currentPermissionPolicy.revision,
      body_allowed: appSettingsStore().desktop_cloud_text_optin === true
        && data(data(found, 'watch_tracking'), 'stream_optin') === true,
      body_epoch: 'current-permission-body:' + generatedCloudSettingsEpoch,
      global_body_optin: appSettingsStore().desktop_cloud_text_optin === true,
      feed_turn_id: (() => { const turn = liveFeedService.ring.peekTurnId(taskId);
        return turn === null ? null : String(turn); })() };
  }
  const currentChildPermissionView = !replayDesktopCowork || !options.cloudCurrentChildPermissionHomeDir ? null
    : require('./lib/claude_cloud_current_child_permission_view').createClaudeCloudCurrentChildPermissionView({
      homeDir: options.cloudCurrentChildPermissionHomeDir,
      getCurrentFrame: currentPermissionFrame,
      getPublicationFrame(taskId, inspect) {
        inspect();
        return currentPermissionFrame(taskId);
      },
    });
  // Internal recorder capability only; caller JSON never enrolls source or consent.
  function readIndependentCurrentPermissionBodyFacts(expectedBinding) {
    if (!expectedBinding || typeof expectedBinding !== 'object'
      || require('node:util').types.isProxy(expectedBinding)) return null;
    const id = Object.getOwnPropertyDescriptor(expectedBinding, 'task_id');
    if (!id || !Object.hasOwn(id, 'value') || typeof id.value !== 'string') return null;
    const frame = currentPermissionFrame(id.value);
    if (!frame || !currentChildPermissionView?.currentPermissionBodyCaptureFacts) return null;
    return currentChildPermissionView.currentPermissionBodyCaptureFacts(id.value, frame.watch, expectedBinding);
  }
  if (currentChildPermissionView) liveFeedTailAdapters.push(currentChildPermissionView);
  // One of the two requests this app makes to chatgpt.com: a Work-cloud sub-agent's own last turn once its parent's turn
  // has ended (lib/chatgpt_subagent_turns_live.js). Off unless the Settings tab's `chatgpt_subagent_status_optin` is ticked
  // (Kaj, 2026-11-29: every request to a vendor's server is opt-in), asked at every read so a change needs no restart;
  // ORCHESTRA_LIVEFEED_CHATGPT_SUBAGENT_END=1 forces it on for dev boards and tests (lib/vendor_request_optins.js). A test
  // may replace only the network, the login file and the clock (options.chatGptSubagentTurnsLive: { fetch, authFile, now });
  // the switch is always the setting's.
  const liveSeams = options.chatGptSubagentTurnsLive || {};
  const chatGptSubagentTurnsLive = require('./lib/chatgpt_subagent_turns_live').createChatGptSubagentTurnsLiveReader({
    ...(typeof liveSeams.fetch === 'function' ? { fetch: liveSeams.fetch } : {}),
    ...(typeof liveSeams.authFile === 'string' ? { authFile: liveSeams.authFile } : {}),
    ...(typeof liveSeams.now === 'function' ? { now: liveSeams.now } : {}),
    isEnabled: () => chatGptSubagentStatusOptin().enabled });
  // Behind the same box (Kaj, 2026-11-30): one read of a Chat conversation whose saved copy predates the follow-up that just
  // ended (lib/chatgpt_conversation_live.js); the same seams (options.chatGptConversationLive: { fetch, authFile, now }).
  const conversationSeams = options.chatGptConversationLive || {};
  const chatGptConversationLive = require('./lib/chatgpt_conversation_live').createChatGptConversationLiveReader({
    ...(typeof conversationSeams.fetch === 'function' ? { fetch: conversationSeams.fetch } : {}),
    ...(typeof conversationSeams.authFile === 'string' ? { authFile: conversationSeams.authFile } : {}),
    ...(typeof conversationSeams.now === 'function' ? { now: conversationSeams.now } : {}),
    isEnabled: () => chatGptSubagentStatusOptin().enabled });
  // ChatGPT server conversations (desktop Chat and Work in the cloud) read the ChatGPT app's log and
  // its thread catalog, read only. Disposable test servers never read the real app; tests inject
  // exact inputs through options.chatGptServerTracker, or give this production tracker fixture
  // sources (options.chatGptServerSources, with its logTailer and catalogReader at least, so nothing of
  // the real app is read); it is then built with this server's own two readers above all the same.
  const chatGptServerSources = options.chatGptServerSources || null;
  if (chatGptServerSources && (typeof chatGptServerSources.logTailer?.readNew !== 'function'
    || typeof chatGptServerSources.catalogReader?.read !== 'function')) {
    throw new Error('options.chatGptServerSources needs a logTailer and a catalogReader');
  }
  const chatGptServerTracker = options.chatGptServerTracker || (
    process.env.ORCHESTRA_TEST_MODE === '1' && !chatGptServerSources
      ? { discover: async () => [], bind: async () => ({ ok: false, error: 'test_source_unset' }),
        snapshot: async () => ({ source_available: false, source_error: 'test_source_unset', native_state: 'unknown' }) }
      : createChatGptServerTracker({ ...chatGptServerSources, subagentTurnsLive: chatGptSubagentTurnsLive,
        conversationLive: chatGptConversationLive })
  );
  const discoverChatGptServerRunsForPicker = wrapShortTtlMemo(
    async () => { try { return await chatGptServerTracker.discover(); } catch { return []; } }, 1500
  );
  // The shared ChatGPT server feed adapter reads this app's tracker (no read of its own: the watch
  // poller's snapshots drive the tracker and its cache reads); closing this app's server detaches it.
  const chatGptServerFeed = chatGptServerFeedAdapter.configure(threadId =>
    (typeof chatGptServerTracker.turnEnd === 'function' ? chatGptServerTracker.turnEnd(threadId) : null));
  const browserChatStore = createBrowserChatStore({
    token:
      process.env.BROWSER_CHAT_TOKEN && String(process.env.BROWSER_CHAT_TOKEN).trim()
        ? String(process.env.BROWSER_CHAT_TOKEN).trim()
        : undefined,
  });
  generatedBrowserStore = browserChatStore;

function browserCoworkBodyCaptureFrame(taskId) {
  // Last clock precedes direct backing state/policy reads; never return a posted DTO.
  const at=Date.now();
  const matches=(storage.getState().projects||[]).flatMap(p=>p.tasks||[]).filter(t=>t.id===taskId);
  if(matches.length!==1)return null;
  const task=matches[0],watch=task.watch_tracking||task.paused_watch_tracking||task.completed_watch_tracking;
  if(!watch||watch.kind!=='browser_chat'||watch.provider!=='claude'||watch.surface!=='cowork'
    ||watch.source&&watch.source!=='local'||watch.host&&!['local','claude.ai'].includes(watch.host)||watch.remote_host)return null;
  const turn=liveFeedService.ring.peekTurnId(taskId);
  return {task,watch,at,metadata:!/^(0|false|off|no)$/i.test(String(process.env.ORCHESTRA_LIVEFEED_CLAUDE_WEB_STATS||'')),feed_turn_id:turn===null?null:String(turn)};
}
// Root should bind the real selected listening server port (including disposable port0).
let browserCoworkCaptureServer=null;
let browserCoworkQuotaCapture=null;
function currentBrowserCoworkQuotaCapture() {
  if(!browserCoworkCaptureServer?.listening)throw Error('own server unavailable');
  if(!browserCoworkQuotaCapture)browserCoworkQuotaCapture=require('./lib/browser_cowork_quota_capture_root').createBrowserCoworkQuotaCaptureRoot({
    storage,browserChatStore,
    getMetadataEnabled:()=>!/^(0|false|off|no)$/i.test(String(process.env.ORCHESTRA_LIVEFEED_CLAUDE_WEB_STATS||'')),
    getTurnId:id=>liveFeedService.ring.peekTurnId(id),now:Date.now,
    apiBase:'http://127.0.0.1:'+browserCoworkCaptureServer.address().port,
    token:browserChatStore.getToken()
  });
  return browserCoworkQuotaCapture;
}
const browserCoworkBodyCapture=require('./lib/browser_cowork_permission_body_capture_root').createCoworkPermissionBodyCaptureRoot({
  browserChatStore,getCurrentFrame:browserCoworkBodyCaptureFrame,
  fetchJson:async path=>{if(!browserCoworkCaptureServer?.listening)throw Error('own server unavailable');
    const port=browserCoworkCaptureServer.address().port;
    const response=await fetch('http://127.0.0.1:'+port+path,{headers:{'x-orchestra-app-token':APP_TOKEN}});
    if(!response.ok)throw Error('actual serving refused');return response.json();}
});
  const claudeWebCaptureLog = createClaudeWebCaptureLog({
    getCoworkBodyConsent: (sessionId, tabId) => browserChatStore.sourceConsent('claude', sessionId, tabId),
  });
  // FollowUps §3.3 browser assistant-text adapter. Registered here (not in the module-level adapter
  // block) because it needs browserChatStore, which is created in this scope; liveFeedTailAdapters is
  // held by reference and iterated each poll, so a late push takes effect immediately. No-ops for any
  // watch that isn't a stream-opted-in browser_chat; env off-switch ORCHESTRA_LIVEFEED_BROWSER_STREAM=0.
  liveFeedTailAdapters.push(
    createBrowserStreamAdapter({ ring: liveFeedService.ring, store: browserChatStore }),
    createBrowserGeminiHistoryAdapter({ring:liveFeedService.ring,store:browserChatStore}),
    require('./lib/browser_grok_history_view').createBrowserGrokHistoryView({store:browserChatStore}),
    createBrowserChatGptHistoryAdapter({ring:liveFeedService.ring,store:browserChatStore}),
    // claude.ai /chat, never upgraded: prompt, notes, final text and retained history from the conversation's own chat tree.
    require('./lib/browser_claude_chat_tree_adapter').createBrowserClaudeChatTreeAdapter({ ring: liveFeedService.ring, store: browserChatStore })
  );
  // Claude Code in the browser: native durable history (structural) plus opt-in content records
  // become prompt/tool/gate/stop rows and exact Agent-tool child lanes. Fail-safe like the adapter above.
  liveFeedTailAdapters.push(
    codeServingContext.createBrowserCode({ ring: liveFeedService.ring, store: browserChatStore })
  );
  liveFeedTailAdapters.push(createBrowserDesignFeedAdapter({ ring: liveFeedService.ring, store: browserChatStore,childRequestStore:browserChatStore }));
  liveFeedTailAdapters.push(createBrowserClaudeToolFeedAdapter({ ring: liveFeedService.ring, store: browserChatStore }));
  liveFeedTailAdapters.push(codeServingContext.createCodeContentFeed({ ring: liveFeedService.ring, browserStore: browserChatStore, cloudTracker: claudeCloudCoworkTracker, desktopTracker: desktopCoworkTracker, contentAllowed: () => appSettingsStore().desktop_cloud_text_optin === true, getSourceConsent: generatedSourceConsent }));
  const coworkBrowserProgressView = require('./lib/cowork_browser_child_progress_view').createCoworkBrowserChildProgressView({
    browserStore: browserChatStore, getSourceConsent: generatedSourceConsent,
  });
  liveFeedTailAdapters.push({ coworkBrowserRetainedChildProgress: (task, watch, row) => coworkBrowserProgressView.read(task, watch, row) });
  liveFeedTailAdapters.push({ coworkBrowserRetainedChildPermissions: (task, watch, row) =>
    /^(0|false|off|no)$/i.test(String(process.env.ORCHESTRA_LIVEFEED_CLAUDE_WEB_STATS || ''))
      ? null : browserChatStore.coworkChildPermissionsFor(task, watch, row) });
  // The two claude.ai browser routes' native-records statement: the build seen and the fields a record check left unset.
  liveFeedTailAdapters.push({claudeBrowserNativeRecords:(task,watch,row)=>browserChatStore.claudeBrowserNativeRecordsFor(task,watch,row)});
  liveFeedTailAdapters.push({coworkBrowserRetainedQueryLimits:(task,watch,row)=>
    /^(0|false|off|no)$/i.test(String(process.env.ORCHESTRA_LIVEFEED_CLAUDE_WEB_STATS||''))
      ? null : browserChatStore.coworkQueryLimitsFor(task,watch,row)});
  liveFeedTailAdapters.push({ geminiBrowserRetainedLimits: (_task, watch) => browserChatStore.geminiLimitsFor(watch) });
  // U10/U11: the effort, model and context the Claude web surfaces and desktop cloud Cowork state,
  // read from what the browser-chat store and the cloud tracker above already hold — no new read of
  // a page, a file or the network (lib/claude_web_stats_adapter.js). Structural numbers and level
  // words only, so not behind the content opt-in. Off switch ORCHESTRA_LIVEFEED_CLAUDE_WEB_STATS=0.
  liveFeedTailAdapters.push(
    createClaudeWebStatsAdapter({ ring: liveFeedService.ring, store: browserChatStore,
      cloudCowork: replayDesktopCowork ? claudeCloudCoworkTracker : desktopCoworkTracker })
  );
  app.use(express.json({ limit: '1mb' }));
  if (IS_LITE) {
    registerLiteRoutes(app, { port, storage, sourceDir: __dirname, normalizeState: normalizeStateShape });
    require('./lib/lite_tray').registerLiteTrayRoutes(app, {
      sourceDir: __dirname,
      getProjects: () => storage.getState().projects.map(projectAsyncAttention),
      runFocus: ({ project, task, useTaskFocus }) => runLiteFocus(project, useTaskFocus ? task : null),
      // The board's own live-feed route, as the Mac menu bar asks it (electron/main.cjs).
      fetchFeed: async (projectId, ids) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/projects/${encodeURIComponent(projectId)}/live-feed?tasks=${
          encodeURIComponent(ids.join(','))}`, { signal: AbortSignal.timeout(2500) });
        if (!response.ok) throw new Error(`live feed ${response.status}`);
        return response.json();
      },
    });
  }
  // claude.ai/code pages are not tracked (archived 2026-11-18): every Chat Watch report that names one is refused
  // with one plain reason, after the token check, before any browser store reads it. The two Code-only routes
  // (code-events, code-usage) refuse every report. /chat and /cowork pages, chatgpt.com and Gemini are untouched.
  app.use('/api/browser-chats', (req, res, next) => {
    if (req.method !== 'POST' || !browserChatStore.verifyToken(req)) return next();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (req.path === '/code-events' || req.path === '/code-usage'
      || isClaudeCodePageUrl(body.url) || isClaudeCodePageUrl(body.pasted_url)
      || (body.provider === 'claude' && body.surface === 'code')) {
      return res.status(400).json({ error: CLAUDE_CODE_PAGE_REFUSAL });
    }
    // grok.com browser chats are not tracked (2026-11-18): reports, history and the test driver's queues refuse them.
    if (req.path === '/grok-history' || body.provider === 'grok' || isGrokPageUrl(body.url) || isGrokPageUrl(body.pasted_url)) {
      return res.status(400).json({ error: GROK_BROWSER_REFUSAL });
    }
    return next();
  });
  // API routes must be registered before express.static so paths like /api/cursor/runs
  // are never mistaken for static files (which would return HTML and break JSON clients).

  app.use((req, res, next) => {
    if (CONFIG_PATHS.has(req.path)) return requireAppTokenWhenExposed(req, res, next);
    const method = req.method && req.method.toUpperCase();
    if (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') {
      if (!routeHasDedicatedTokenAuth(req.path)) return requireAppTokenWhenExposed(req, res, next);
    }
    return next();
  });
  if (autoContextUsage) {
    app.use((req, res, next) => {
      if (!autoContextUsage && (req.path === '/private/auto-context-usage'
        || req.path.startsWith('/api/private/auto-context-usage'))) return res.status(404).end();
      return next();
    });
    try { autoContextUsage.registerRoutes(app); } catch (err) { disableAutoContextUsage(err); }
  }



  registerDesktopCoworkExtensionRoutes(app, { tracker: desktopCoworkTracker,
    verifyToken: req => browserChatStore.verifyToken(req), onObservation: refreshDesktopCoworkTasks });

  // O45: what the board says after file access stopped (lib/file_access_watchdog.js), until dismissed.
  const recoveryNotice = createRecoveryNotice({ dataDir: storage.DATA_DIR });
  // The page asks every 30 s, also when nothing else refreshes it: one value from memory (public/app.js).
  app.get('/api/recovery-notice', (req, res) => {
    res.json({ recovery_notice: recoveryNotice.current() });
  });
  app.post('/api/recovery-notice/dismiss', (req, res) => {
    recoveryNotice.dismiss();
    res.json({ ok: true });
  });

  // A done agent still running background work sorts at the head of "working" (Auto sort, menu
  // bar). Served only for done tasks, and only when non-zero, so other payloads are unchanged.
  const withBackgroundRunning = (task) => {
    if (!task?.watch_finished || task.watch_finished.needs_input) return task;
    const running = liveFeedService.runningBackgroundTasks(task).filter(job => job.confirmed_running === true).length;
    return running > 0 ? { ...task, background_running: running } : task;
  };
  app.get('/api/state', (req, res) => {
    refreshDesktopCoworkTasks();
    normalizeStateShape({ replayDesktopCowork, replayChatGptWorkLocal });
    expireStuckTimers();
    refreshCoworkHookTasks();
    const current = storage.getState();let nativeHistoryTitleChanged=refreshCodexNativeTitles(current)>0;
    nativeHistoryTitleChanged = claudeNativeTitles.refresh(current) > 0 || nativeHistoryTitleChanged;
    agyAppNativeTitles.refresh(current);
    agyCliNativeTitles.refresh(current);
    for (const project of current.projects || []) for (const task of project.tasks || []) {
      if (task.auto_context?.unavailable_reason) autoContext.reconcileAvailability(task);
      const wt = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
      if(wt?.kind==='browser_chat'&&wt.provider==='chatgpt'||task.chatgpt_history_title)nativeHistoryTitleChanged=applyChatGptHistoryTitle(task,browserChatStore)||nativeHistoryTitleChanged;
      if (wt?.kind === 'browser_chat' && ['code','design','cowork'].includes(wt.surface))
        nativeHistoryTitleChanged=applyBrowserNativeTitle(task, browserChatStore.findSnapshot('claude', wt.conversation_id, wt.tab_id))||nativeHistoryTitleChanged;
    }
    if(nativeHistoryTitleChanged)storage.save();
    res.json({ ...current, auto_context_enabled: autoContextEnabled(),
      auto_todo_available: !!selectedAutoContextBackend(),
      auto_todo_manual: appSettingsView().auto_todo_manual,
      agy_cli_account_metadata_enabled: agyCliAccountMetadataEnabled(),
      // The agy child tail's own switch (ORCHESTRA_LIVEFEED_AGY_CHILD_TAIL; qualification witnesses).
      agy_child_tail_enabled: agyChildLiveTail.enabled() === true,
      ...(recoveryNotice.current() ? { recovery_notice: recoveryNotice.current() } : {}),
      projects: (current.projects || []).map(projectAsyncAttention).map(projectWithBatchState).map(project => ({...project,
        tasks:(project.tasks || []).map(task => withBackgroundRunning(!replayDesktopCowork ? task
          : require('./lib/claude_cloud_cowork_location').overlayCloudCoworkLocation(task,
            own => liveFeedService.cloudCoworkLocationForTask(own, {owner:cloudCoworkQueryMetadata.owner}))))})) });
  });

  const cicPanelTextEnvOptin = String(process.env.ORCHESTRA_CIC_PANEL_TEXT || '') === '1';
  /**
   * Which settings the ENVIRONMENT is currently forcing on, whatever the stored value says.
   *
   * This must be served, not inferred. `ORCHESTRA_CIC_PANEL_TEXT=1` forces the panel text feed on;
   * without this the Settings tab would render an unticked box while panel text was being read, and
   * unticking it would change nothing — a privacy switch reading OFF while it is ON. The UI shows
   * such a control ticked and disabled, and says what is forcing it. The vendor-request opt-ins are
   * read from the environment at each call, as their readers read it (lib/vendor_request_optins.js).
   */
  function appSettingsForced() {
    return { cic_panel_text_optin: cicPanelTextEnvOptin, ...vendorRequestOptinsForced() };
  }

  // The per-instance settings the UI's Settings tab renders (see APP_SETTING_KEYS). Both routes
  // answer the FULL normalised set, so a caller never has to know which keys a build knows about,
  // plus `forced` and `forced_off` — the environment overrides in force right now.
  app.get('/api/settings', (req, res) => {
    res.json({ settings: appSettingsView(), forced: appSettingsForced(), forced_off: vendorRequestOptinsForcedOff(),
      auto_context_tools: listAgentClis(), auto_context_last_call: lastAutoContextCall,
      auto_context_usage_available: !!autoContextUsage,
      auto_context_hooks: autoContextHookStatus() });
  });

  // Partial update: send only changed keys. Validate the whole update before writing any setting.
  app.put('/api/settings', (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'settings object is required' });
    }
    const keys = Object.keys(body);
    if (keys.length === 0) {
      return res.status(400).json({ error: 'settings object must not be empty' });
    }
    for (const key of keys) {
      if (!APP_SETTING_KEYS.has(key)) {
        return res.status(400).json({ error: `unknown setting "${key}" — allowed: ${[...APP_SETTING_KEYS].join(', ')}` });
      }
      if (BOOLEAN_APP_SETTING_KEYS.has(key) && typeof body[key] !== 'boolean')
        return res.status(400).json({ error: `setting "${key}" must be a boolean` });
      if (key === 'auto_context_tool' && (typeof body[key] !== 'string'
        || (body[key] && !listAgentClis()[body[key]]?.selectable)))
        return res.status(400).json({ error: 'Choose an installed summary tool with a supported recipe.' });
      if (key === 'auto_context_model') {
        try { cleanModel(body[key]); } catch { return res.status(400).json({ error: 'Choose a valid model name.' }); }
      }
    }
    const stored = appSettingsStore();
    if (keys.includes('desktop_cloud_text_optin')
      && stored.desktop_cloud_text_optin !== body.desktop_cloud_text_optin) generatedCloudSettingsEpoch += 1;
    if (body.auto_context_tool && !keys.includes('auto_context_model')
      && body.auto_context_tool !== stored.auto_context_tool) {
      stored.auto_context_model = AUTO_CONTEXT_TOOLS[body.auto_context_tool].model;
    }
    for (const key of keys) stored[key] = body[key];
    if (keys.includes(GROK_ACCOUNT_PERIOD_OPTIN) || keys.includes(GROK_CURSOR_ACCOUNT_PERIOD_OPTIN)) grokAccountPeriodReader?.syncConsent?.();
    if (keys.includes(AGY_CLI_ACCOUNT_LIMITS_OPTIN)) agyCliAccountLimitsReader?.syncConsent?.();
    if (keys.includes('auto_context_tool') || keys.includes('auto_context_model')) {
      for (const project of storage.getState().projects || []) for (const task of project.tasks || [])
        autoContext.cancel(task, false, stored.auto_context_tool ? 'queue-replaced' : 'off');
    }
    if (keys.includes('desktop_cloud_text_optin') && stored.desktop_cloud_text_optin === false) {
      for (const task of desktopCoworkTasks()) {
        const bindings = [task.watch_tracking, task.cursor_tracking, task.paused_watch_tracking, task.completed_watch_tracking];
        for (const watch of bindings) {
          if (isDesktopCoworkChromeWatch(watch)) watch.stream_optin = false;
        }
      }
    }
    if (keys.includes('claude_cowork_background_reads_optin') || keys.includes('desktop_cloud_text_optin')) {
      desktopCoworkTracker.syncConsent();
      refreshDesktopCoworkTasks();
    }
    if (replayDesktopCowork && keys.includes('desktop_cloud_text_optin')) {
      const enabled = stored.desktop_cloud_text_optin === true;
      if (!enabled) { claudeHubTracker.revokeContent?.(); claudeCloudCoworkTracker.revokeContent?.(); coworkSsePermissionsView?.revokeBody?.(); currentChildPermissionView?.revokeBody?.(); }
      for (const project of storage.getState().projects || []) for (const task of project.tasks || []) {
        for (const wt of [task.watch_tracking, task.cursor_tracking, task.paused_watch_tracking, task.completed_watch_tracking].filter(Boolean)) {
        if (wt.execution_mode !== 'cloud' || isDesktopCoworkChromeWatch(wt)) continue;
        if(isClaudeCoworkHookTracking(wt)){if(!enabled){wt.stream_optin=false;coworkHookContentStore.revoke(task.id);autoContext.cancel(task,true);}continue;}
        if (wt.source_kind === CLAUDE_HUB_SOURCE) { if (!enabled) wt.stream_optin = false; continue; }
        if (wt.provider === 'claude_cowork' || (wt.provider === 'claude' && wt.surface === 'claude-cloud-cowork')) claudeCloudCoworkTracker.setContentOptin?.(wt.session_id, enabled);
        else continue;
        wt.stream_optin = enabled;
        }
      }
    }
    storage.save();
    res.json({ ok: true, settings: appSettingsView(), forced: appSettingsForced(), forced_off: vendorRequestOptinsForcedOff(),
      auto_context_tools: listAgentClis(), auto_context_last_call: lastAutoContextCall,
      auto_context_usage_available: !!autoContextUsage,
      auto_context_hooks: autoContextHookStatus() });
  });

  app.post('/api/auto-context/test', async (req, res) => {
    const backend = selectedAutoContextBackend();
    if (!backend) return res.status(409).json({ error: 'Choose an installed summary tool first.' });
    const sample = 'TASK: Check a build result.\nSTATE: finished\nYOUR LATEST MESSAGE: Which file failed?\nAGENT\'S FINAL REPLY: The build failed in src/main.js at line 12.';
    let result;
    try {
      result = await runQueuedTest({ ...backend, digest: sample,
        runBackend: autoContextRunner, onCall: autoContextOnCall });
    } catch {
      return res.status(502).json({ error: 'The selected tool could not complete the test.' });
    }
    if (!result?.ok) {
      return res.status(502).json({ error: result?.error || 'The selected tool could not complete the test.',
        status: result?.status || 'error', duration_ms: result?.record?.duration_ms || 0 });
    }
    // Compare the exact returned native session ID with the post-run local picker results.
    // A missing ID or discovery failure is reported as unverified, never as a clean picker.
    let pickerCheck = 'unverified';
    if (typeof result.session_id === 'string' && result.session_id) {
      try {
        if (options.autoContextPickerCheck) {
          pickerCheck = await options.autoContextPickerCheck(backend.tool, result.session_id);
        } else if (backend.tool === 'grok') {
          // The Grok project picker uses global local disk discovery, not a hook store.
          // A saturated listing cannot prove absence of this exact session.
          const runs = await (options.autoContextDiscoverGrokRuns || discoverGrokRuns)(undefined, { maxRuns: 1000 });
          if (!Array.isArray(runs)) throw new Error('Grok picker unavailable');
          pickerCheck = runs.some(run => run.session_id === result.session_id) ? 'present'
            : runs.length >= 1000 ? 'unverified' : 'clear_after_exit';
        } else if (backend.tool === 'gemini') {
          const discovered = await (options.autoContextDiscoverAgyRuns || discoverLocalAgyRuns)();
          if (!Array.isArray(discovered)) throw new Error('Antigravity cold picker unavailable');
          const runs = [...discovered];
          for (const project of storage.getState().projects || []) {
            const listed = await (options.autoContextListGeminiRuns || listGeminiRunsFromHookStore)(project, 'local');
            if (listed.error || !Array.isArray(listed.runs)) throw new Error('Antigravity hook picker unavailable');
            runs.push(...listed.runs);
          }
          pickerCheck = runs.some(run => run.session_id === result.session_id)
            ? 'present' : 'clear_after_exit';
        } else if (backend.tool === 'cursor') {
          const runs = await discoverCursorRuns(undefined, { maxRuns: 1000,
            deterministicNewestFirst: true });
          if (!Array.isArray(runs)) throw new Error('Cursor picker unavailable');
          pickerCheck = runs.some(run => run.run_id === result.session_id
            || run.conversation_id === result.session_id) ? 'present' : 'clear_after_exit';
        } else {
          const discovery = backend.tool === 'claude' ? discoverClaudeRuns : discoverCodexRuns;
          const listing = backend.tool === 'claude' ? listClaudeRunsFromHookStore : listCodexRunsFromHookStore;
          const runs = await discovery(undefined, { recentOnlyMs: 120000, maxRuns: 1000 });
          for (const project of storage.getState().projects || []) {
            const listed = await listing(project, 'local');
            if (listed.error) throw new Error('Picker unavailable');
            runs.push(...listed.runs);
          }
          pickerCheck = runs.some(run => run.session_id === result.session_id) ? 'present' : 'clear_after_exit';
        }
        if (!['present', 'clear_after_exit'].includes(pickerCheck)) pickerCheck = 'unverified';
      } catch { pickerCheck = 'unverified'; }
    }
    if (pickerCheck === 'present') return res.status(502).json({
      error: 'The summary run appeared in the session picker.', picker_check: pickerCheck });
    if (['gemini', 'cursor'].includes(backend.tool) && pickerCheck !== 'clear_after_exit') return res.status(502).json({
      error: 'The session picker check could not be verified.', picker_check: pickerCheck });
    res.json({ ok: true, text: result.text, tool: backend.tool,
      model: result.model || backend.model, duration_ms: result.record?.duration_ms || 0,
      usage: result.usage || null, picker_check: pickerCheck });
  });

  app.get('/api/projects/:id/ide-agent-runs', async (req, res) => {
    const project = findProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const provider = typeof req.query.provider === 'string' ? req.query.provider.trim().toLowerCase() : '';
    const source = req.query.source === 'ssh' ? 'ssh' : 'local';
    if (
      provider !== 'codex' &&
      provider !== 'claude' &&
      provider !== 'claude_cowork' &&
      provider !== 'gemini' &&
      provider !== 'grok' &&
      provider !== 'chatgpt_desktop'
    ) {
      return res.status(400).json({ error: 'provider must be codex, claude, claude_cowork, gemini, grok, or chatgpt_desktop' });
    }
    if (source === 'ssh') {
      return res.status(400).json({ error: 'Agents are watched on this Mac only (SSH tracking was removed)' });
    }
    if (!replayDesktopCowork && provider === 'claude_cowork') {
      return res.json({ runs: desktopCoworkTracker.discover().filter(run => {
        const owner = coworkOwner(run.session_id);
        return !owner || isDesktopCoworkChromeWatch(liveFeedWatchBinding(owner));
      }),
        ...(parseBool(req.query.desktop_status) ? { desktop_cowork: desktopCoworkTracker.status() } : {}) });
    }
    try {
      let runs;
      const activeOnly = parseBool(req.query.active_only);
      const localWorkspaces = (project.cursor_workspaces || [])
        .filter((item) => item && item.source === 'local' && typeof item.workspace_path === 'string')
        .map((item) => item.workspace_path.trim())
        .filter(Boolean);
      if (provider === 'codex') {
        const codexResult = await listCodexRunsFromHookStore(project, source);
        if (codexResult.error) {
          return res.status(400).json({ error: codexResult.error });
        }
        // The Codex editor plugin and the ChatGPT for Chrome side panel are not listed (2026-11-18), decided by the
        // rollout's own originator, never by its source (Codex Desktop records source "vscode").
        runs = codexResult.runs.filter(run => !isSweptCodexPickerRun(run));
        // ChatGPT Work local is retired (Kaj, 2026-11-29): its rows are not offered, decided by the rollout's own originator.
        if (!replayChatGptWorkLocal) runs = runs.filter(run => !isChatGptWorkLocalPickerRun(run));
      } else if (provider === 'claude') {
        const claudeResult = await listClaudeRunsFromHookStore(project, source, options.onIdeAgentRunsPhase);
        if (claudeResult.error) {
          return res.status(400).json({ error: claudeResult.error });
        }
        // Local Claude Code sessions only: Claude Code cloud sessions are not listed (archived 2026-11-18),
        // and the Claude Desktop app's cache is not read for this picker. Claude Code in VS Code/Cursor (the
        // transcript's entrypoint claude-vscode, surface 'plugin') is not listed either; an unread row stays.
        runs = claudeResult.runs.filter(run => run.surface !== 'plugin');
      } else if (provider === 'chatgpt_desktop') {
        runs = await discoverChatGptServerRunsForPicker();
      } else if (provider === 'gemini') {
        const geminiResult = await listGeminiRunsFromHookStore(project, source);
        if (geminiResult.error) {
          return res.status(400).json({ error: geminiResult.error });
        }
        // The Antigravity IDE and Cursor plugin are not listed (2026-11-18): only their exact resolved kind
        // (data root, or the shared root's conversation DB) gives these surfaces. An unknown frontend stays.
        // Nor is an old Gemini CLI chat (a file under ~/.gemini/tmp, 2026-11-21).
        runs = geminiResult.runs.filter(run => run.surface !== 'ide' && run.surface !== 'plugin'
          && !isLegacyGeminiCliTranscriptPath(run.transcript_path));
      } else if (provider === 'grok') {
        runs = await discoverGrokRuns();
      } else {
        if (provider === 'claude_cowork') {
          const [cloudRuns, hubRuns, hookRuns] = await Promise.all([
            claudeCloudCoworkTracker.discover(), claudeHubTracker.discover(), claudeCoworkHookTracker.discover(),
          ]);
          runs = [...cloudRuns, ...hubRuns, ...hookRuns].sort((a, b) => (b.mtime_ms || 0) - (a.mtime_ms || 0));
        }
      }
      if (activeOnly) {
        // A held run (parked on a sub-agent / background task / cron / cascade whose watch is
        // still holding) is still "active" for picker purposes even though its snapshot reads
        // generating:false — keep it so it does not vanish from the picker mid-hold.
        // A local/SSH Codex run stopped on a permission or question gate is likewise an active agent
        // that needs you (needs_input + gate_kind stamped by enrichCodexPickerRunWithTranscript).
        runs = (runs || []).filter((run) => {
          if (!run) return false;
          return run.generating === true || run.held === true || isClaudeCoworkHookTracking(run)
            || (isClaudeHubTracking(run) && run.retained_history === true)
            || (run.execution_mode === 'cloud' && run.needs_input === true)
            || (run.provider === 'codex' && run.needs_input === true
              && (run.gate_kind === 'permission' || run.gate_kind === 'question'));
        });
      }
      // Lite (ORCHESTRA_LITE=1, lib/lite_mode.js) lists only the surfaces it onboards. Read from the
      // environment here: a test evaluates this route body on its own.
      if (process.env.ORCHESTRA_LITE === '1') runs = runs.filter(run => supportedRun(run.provider || provider, run));
      res.json({ runs });
    } catch (err) {
      console.error('[server] /api/projects/:id/ide-agent-runs:', err);
      res.status(500).json({ error: err.message || 'Failed to list ide agent runs' });
    }
  });

  // Live feed (Lane C §0 probe contract, Phase 2a): normalized per-turn LiveTurnEvents for every
  // tracked task in the project, with a per-task delta cursor. Read-only GET (same auth allowance
  // as /api/state), additive-only — plain mode never calls it and /api/state is untouched. Pure
  // function of the retained ring (cold-open archive/native backfill + live hook/tail updates);
  // a failed per-task fill degrades that task, never the response (fail-safe rule, Lane C §5).
  //   GET /api/projects/:id/live-feed?since=<urlencoded JSON {taskId: headSeq}>
  //       &tasks=<id,id,...>&history=thread
  app.get('/api/projects/:id/live-feed', async (req, res) => {
    refreshCoworkHookTasks();
    const project = findProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    // Saved tasks can reach the feed without first visiting /api/state.
    refreshDesktopCoworkTasks(project.tasks || []);
    if (!replayDesktopCowork) for (const task of project.tasks || []) archiveDesktopCoworkWatch(task);
    if (!replayChatGptWorkLocal) for (const task of project.tasks || []) archiveChatGptWorkLocalWatch(task);
    let sinceMap = {};
    if (typeof req.query.since === 'string' && req.query.since.trim()) {
      try {
        const parsed = JSON.parse(req.query.since);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) sinceMap = parsed;
      } catch {
        sinceMap = {}; // an unreadable cursor degrades to a full snapshot, never a 4xx/5xx
      }
    }
    const taskIds =
      typeof req.query.tasks === 'string' && req.query.tasks.trim()
        ? req.query.tasks.split(',').map((s) => s.trim()).filter(Boolean)
        : null;
    const includeHistory = req.query.history === 'thread';
    try {
      const requestTasks = new Map((project.tasks || []).map(task=>[task.id,task]));
      const selected = taskIds?.length === 1 ? findTask(project, taskIds[0]) : null;
      const desktopCoworkReplayClock = typeof options.desktopCoworkNow === 'function' && selected
        && isDesktopCoworkChromeWatch(liveFeedWatchBinding(selected));
      await liveFeedService.buildProjectFeedAsync(projectAsyncAttention(project), { sinceMap, taskIds, includeHistory,
        ...(desktopCoworkReplayClock ? { nowMs: options.desktopCoworkNow(),
          publicationNow: options.desktopCoworkPublicationNow } : {}),
        cloudCoworkMetadataOwner: cloudCoworkQueryMetadata.owner, grokAccountPeriodOwner: grokAccountPeriod.owner,
        agyCliAccountLimitsOwner: agyCliAccountLimits.owner,
        beforePublish(payload) {
          for (const task of project.tasks || []) {
            if (task.auto_context?.unavailable_reason && payload.tasks.some(row=>row.task_id===task.id)) autoContext.reconcileAvailability(task);
          }
          // Reconciliation is reentrant. Finish owner checks after it, before
          // the service's last source fence and synchronous serialization.
          if (findProject(req.params.id)!==project) throw Error('Project changed during feed acquisition');
          payload.tasks=payload.tasks.filter(row=>requestTasks.has(row.task_id)&&findTask(project,row.task_id)===requestTasks.get(row.task_id));
        },
        publish: payload=>{
          // Native account figures and consented Desktop Cowork titles are presentation-only.
          if (payload.tasks.some(row => row.desktop_visible_account || row.lifecycle?.desktop_cowork_title || row.lifecycle?.desktop_cowork_prompt
            || row.lifecycle?.source_kind === 'claude-desktop-cowork-chrome'
              && row.agents?.some(agent => agent.lifecycle?.model_source === 'native-agent-result-resolved-model'))) {
            res.set('Cache-Control','no-store');
          }
          return res.json(payload);
        } });
    } catch (err) {
      console.error('[server] /api/projects/:id/live-feed:', err);
      // Fail safe even at the top level: an empty feed beats a 500 (the task list must render).
      if (!res.headersSent) res.json({ now: Date.now(), tasks: [] });
    }
  });

  app.get('/api/codex-hooks/config', (req, res) => {
    const host = req.get('host') || `${HOST}:${port}`;
    res.json({
      token: codexHookStore.getToken(),
      apiBase: `http://${host}`,
    });
  });

  app.get('/api/codex-hooks/status', async (req, res) => {
    const localStatus = localSummaryHookStatus('codex');
    res.json({
      local: {
        ...localStatus,
        hook_script: CODEX_LOCAL_HOOK_SCRIPT_ABS,
        config_toml: CODEX_CONFIG_TOML_ABS,
      },
    });
  });

  app.get('/api/codex-hooks/snapshots', (req, res) => {
    if (!codexHookStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing codex hook token' });
    }
    res.json({ ok: true, snapshots: codexHookStore.listSnapshots() });
  });

  app.get('/api/codex-hooks/raw-events', (req, res) => {
    if (!codexHookStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing codex hook token' });
    }
    res.json({ ok: true, events: hookEventLog.since('codex', req.query.since) });
  });

  app.post('/api/codex-hooks/install-local', async (req, res) => {
    let out;
    try {
      out = ensureLocalCodexHooksInstalled({ profile: installProfileFromReq(req) });
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Failed to install local Codex hooks' });
    }
    // The install itself succeeded; `trust` says whether Codex will run the hooks without a review.
    let trust;
    try { trust = await codexHookTrust.local(); } catch (err) { trust = { ok: false, error: err.message || String(err) }; }
    res.json({ ok: true, ...out, trust });
  });

  // SSH tracking was removed (2026-11-18): hooks are no longer installed on another Mac; each former
  // remote install route refuses plainly.
  app.post(['codex', 'claude', 'gemini'].map((p) => `/api/projects/:id/${p}-hooks/install-remote`), (req, res) => {
    res.status(400).json({ error: 'Agents are watched on this Mac only (SSH tracking was removed)' });
  });

  app.post('/api/codex-hooks/test', (req, res) => {
    const now = Date.now();
    const sample = {
      hook_event_name: 'UserPromptSubmit',
      session_id: `codex-test-${now}`,
      turn_id: `turn-${now}`,
      prompt: 'orchestra codex hook test event',
      cwd: process.cwd(),
      model: 'test-model',
      permission_mode: 'test',
    };
    const result = codexHookStore.ingestEvent(sample);
    if (!result.ok) return res.status(500).json({ error: result.error || 'Codex hook test failed' });
    res.json({ ok: true, snapshot: result.snapshot });
  });

  app.post('/api/codex-hooks/event', (req, res) => {
    if (!codexHookStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing codex hook token' });
    }
    const body = req.body || {};
    hookEventLog.push('codex', body);
    const eventName = body.event_name || body.hook_event_name || '';
    // The managed hook block installs PreCompact/PostCompact (and Codex 0.161 also offers SessionEnd /
    // Interrupt). They carry no lifecycle decision Orchestra makes: keep them in the raw tap above for
    // recorders and acknowledge, instead of answering every compaction with a 400 that the forwarder
    // retries once per live instance.
    if (['PreCompact', 'PostCompact', 'SessionEnd', 'Interrupt'].includes(eventName)) {
      return res.json({ ok: true, tracked: false, event_name: eventName });
    }
    const { isCodexAsyncQuestionReply, isCodexAsyncChildBody } = require('./lib/codex_async_questions');
    const isAsyncReply = isCodexAsyncQuestionReply(body.prompt);
    const isAsyncQuestionTool = ['PreToolUse', 'PostToolUse'].includes(eventName) &&
      body.tool_name === 'request_user_input_async';
    // A PARENT's async question/reply traffic is user attention, independent of execution: it feeds
    // the attention service and never the hook store, whose UserPromptSubmit/tool handling would treat
    // a reply as a prompt that acknowledges a paused gate or re-arms a completed generation (a
    // genuinely new native turn re-arms through the transcript poller instead). A CHILD's hooks are
    // never intercepted — they are the sub-agent heartbeat the store's quiet hold relies on. The raw
    // tap above keeps every body for recorders.
    const asyncParent = !!codexAsyncAttention && !isCodexAsyncChildBody(body) &&
      (isAsyncQuestionTool || (eventName === 'UserPromptSubmit' && isAsyncReply));
    if (asyncParent) {
      // Attention only: the hook store never sees it, and a late reply to a closed question reopens or re-arms
      // nothing. A reply that answers a question kept open past its own turn's end is the first user message of a
      // new native turn (Codex Desktop 26.1106: the reply turn's task_started, then this hook), so it re-arms that
      // finished task here, as the poller's bound-rollout task_started read would a poll later: until then the row
      // served Done while the agent was in flight (desk-cq-02, 2026-11-12: 2 s; hold-v2 "Which state wins"). Any
      // other new native turn still re-arms through that reader.
      // A hook from another machine (remote_host) is dropped here (and still kept out of the hook store):
      // SSH tracking was removed.
      const { codexWatchMatchesSnapshot } = require('./lib/codex_hook_completion');
      const { codexAsyncReplyAnsweredEarlierTurn } = require('./lib/codex_async_questions');
      let resumed = 0;
      if (!body.remote_host) {
        const finished = !isAsyncReply ? [] : (storage.getState().projects || []).flatMap((project) => project.tasks || [])
          .filter((task) => task.status !== 'waiting' && !task.watch_tracking && !task.paused_watch_tracking
            && codexWatchMatchesSnapshot(task.completed_watch_tracking, body))
          .map((task) => ({ task, wt: task.completed_watch_tracking,
            before: codexAsyncAttention.statusForWatch(task.completed_watch_tracking).pending }));
        codexAsyncAttention.ingestHook(body);
        for (const { task, wt, before } of finished) {
          if (task.completed_watch_tracking !== wt
            || !codexAsyncReplyAnsweredEarlierTurn(body, before, codexAsyncAttention.statusForWatch(wt).pending)) continue;
          resumeWatchTracking(task, wt, (t, status) => { t.status = status; });
          resumed += 1;
        }
        if (resumed > 0) storage.save();
      }
      return res.json({ ok: true, completed: 0, resumed, async_question: true });
    }
    const result = codexHookStore.ingestEvent(body);
    if (!result.ok) return res.status(400).json({ error: result.error });
    const isStart = eventName === 'UserPromptSubmit' || eventName === 'SessionStart';
    let resumed = 0;
    if (isStart && result.snapshot?.generating) {
      resumed = applyCodexHookResume(
        () => storage.getState(),
        (task, wt) => {
          resumeWatchTracking(task, wt, (t, status) => { t.status = status; });
        },
        result.snapshot
      );
    }
    // After the re-arm, so the TODO belongs to the watch this prompt just started.
    if (eventName === 'UserPromptSubmit' && !isCodexAsyncChildBody(body)) autoTodoForHookPrompt('codex', body, result.snapshot);
    const completed = applyCodexHookCompletion(
      () => storage.getState(),
      (task) => {
        completeWatchTask(task);
      },
      result.snapshot,
      {
        resumeTask: (task, pausedWt) => resumeWatchTracking(task, pausedWt, applyTaskStatusChange),
        // Hold the instant Stop-clear while a sub-agent of this session is still working; the
        // watch poller releases it at the sub-agent's completion notification (or quiet backstop).
        // hold-v2: a worker's SubagentStop carrying the parent's Stop is the poller's to release (the settle from
        // the last sub-agent's end, Cancelled when a stop ended it: codexCarriedSubagentEndDeferred).
        // hold-v2: a Stop of a turn in which the parent spawned a sub-agent is the poller's too, also before that
        // worker's SubagentStart lands (codexHookStore.stopTurnSpawned; the poller reads the parent rollout's starts).
        holdDoneForSubagents: (snapshot) => codexHookStore.hasOpenSubagentWork(snapshot)
          || codexCarriedSubagentEndDeferred(snapshot, CODEX_HOLD_POLICY)
          || codexHookStore.stopTurnSpawned(snapshot),
        // Hold the instant Stop-clear while a self-scheduled near-future heartbeat is pending —
        // the agent yielded to its own wakeup (codex-desktop background-wakeup false-clear).
        holdDoneForHeartbeat: (snapshot) => codexHookStore.hasPendingHeartbeat(snapshot),
        // hold-v2 P2: background jobs still running at the Stop defer the clear to the watch poller,
        // which holds the settle window from the Stop (codexBackgroundStopHoldActive).
        holdDoneForBackground: (snapshot, task, wt) => {
          const stopMs = Date.parse(snapshot.completion_hint_at || snapshot.updated_at || '') || 0;
          return !!stopMs && Date.now() < stopMs + CODEX_STOP_SETTLE_MS && codexBackgroundRunningCount(wt, task.id) > 0;
        },
      }
    );
    if (resumed > 0 || completed > 0) storage.save();
    return res.json({ ok: true, completed, resumed, snapshot: result.snapshot });
  });

  // ---------------------------------------------------------------- terminal capture (§3.1)
  // A companion producer (Cursor shell-integration extension; Terminal.app/iTerm2 pollers; the
  // file-redirect fallback) streams command lifecycle + output here. Token-gated; the adapter
  // buffers events by terminal_id and the live-feed pump drains a matched buffer into the task's
  // ring (see lib/live_terminal_adapter.js). No storage write — the buffer is ephemeral.
  app.get('/api/terminal/config', (req, res) => {
    const host = req.get('host') || `${HOST}:${port}`;
    res.json({ token: terminalTailAdapter.getToken(), apiBase: `http://${host}` });
  });

  app.post('/api/terminal/event', (req, res) => {
    if (!terminalTailAdapter.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing terminal token' });
    }
    const result = terminalTailAdapter.ingest(req.body || {});
    if (!result || !result.ok) {
      return res.status(400).json({ error: (result && result.error) || 'Invalid terminal event' });
    }
    return res.json({ ok: true });
  });

  app.get('/api/claude-hooks/config', (req, res) => {
    const host = req.get('host') || `${HOST}:${port}`;
    res.json({
      token: claudeHookStore.getToken(),
      apiBase: `http://${host}`,
    });
  });

  // Setup prepares a profile-owned local receiver and a credential-free account
  // plugin. Upload and account instructions remain explicit native setup steps.
  function admitLocalHookSetup(req, res, requireJson = false, name = 'Cowork') {
    if (!isLoopbackClient(req)) { res.status(403).json({error:`${name} setup is local only`}); return false; }
    if (req.get('sec-fetch-site')?.toLowerCase() === 'cross-site') {
      res.status(403).json({error:`Cross-site ${name} setup is not allowed`}); return false;
    }
    const origin = req.get('origin');
    if (origin) {
      let allowed = false;
      try {
        const url = new URL(origin);
        allowed = url.protocol === 'http:' && ['127.0.0.1','localhost','[::1]'].includes(url.hostname)
          && Number(url.port || 80) === Number(req.socket.localPort || port)
          && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
      } catch { /* malformed and opaque origins are foreign */ }
      if (!allowed) { res.status(403).json({error:`Foreign ${name} setup origin`}); return false; }
    }
    if (requireJson && !req.is('application/json')) {
      res.status(415).json({error:`${name} setup requires application/json`}); return false;
    }
    return true;
  }
  app.post('/api/claude-cowork-hooks/setup', (req,res) => {
    if (!admitLocalHookSetup(req, res, true)) return;
    if (!replayDesktopCowork) return res.status(410).json({ error: DESKTOP_COWORK_REFUSAL });
    try {
      if (req.body && Object.keys(req.body).length) return res.status(400).json({error:'Cowork setup takes no fields'});
      const selectedPort = req.socket.localPort || port;
      coworkHookSetup = installCoworkHookFiles({dataDir:storage.DATA_DIR,
        apiBase:`http://${req.socket.localAddress === '::1' ? '[::1]' : '127.0.0.1'}:${selectedPort}`, token:claudeHookStore.getToken(),
        mechanismPolicyVersion:coworkHookMechanismPolicyVersion,
        nodeExecutable:process.execPath, nodeEnv:process.versions.electron ? {ELECTRON_RUN_AS_NODE:'1'} : {}});
      res.json({ok:true, plugin_url:'/api/claude-cowork-hooks/plugin.zip',
        standing_instruction:coworkHookSetup.standingInstruction,
        tracking_scope:coworkHookMechanismFeatures?.includes('fork-background-v1') ? 'observed_sdk_work_set' : 'latest_observed_foreground_turn'});
    } catch (error) { res.status(400).json({error:error.message}); }
  });
  app.get('/api/claude-cowork-hooks/plugin.zip', (req,res) => {
    if (!admitLocalHookSetup(req, res)) return;
    if (!replayDesktopCowork) return res.status(410).json({ error: DESKTOP_COWORK_REFUSAL });
    if (!coworkHookSetup) return res.status(409).json({error:'Prepare Cowork setup first'});
    res.download(coworkHookSetup.zipPath, 'orchestra-cowork.zip');
  });
  for (const operation of ['receiver','enroll','event']) app.post(`/api/claude-cowork-hooks/${operation}`, async (req,res) => {
    if (!claudeHookStore.verifyToken(req)) return res.status(401).json({error:'Invalid or missing Claude hook token'});
    if (!replayDesktopCowork) return res.status(410).json({ error: DESKTOP_COWORK_REFUSAL });
    const body=req.body||{};
    if(operation==='event'&&Object.keys(body).some(k=>!['receiver_id','seq','hook'].includes(k)))return res.status(400).json({error:'Invalid hook envelope'});
    const metadataInput=operation==='event'?{receiver_id:body.receiver_id,seq:body.seq,hook:body.hook}:body;
    const result = claudeCoworkHookTracker[operation](metadataInput);
    const nativeHook = operation === 'event' ? req.body?.hook : null;
    if (coworkMonitorStopSource && result?.ok && (nativeHook?.event === 'UserPromptSubmit'
      || nativeHook?.event === 'PostToolUse' && nativeHook.tool_name === 'Bash' && typeof nativeHook.command_sha256 === 'string')) {
      // Capture the prospective native boundary before the marker can execute.
      // The receiver has a 1200ms HTTP deadline; late reads remain unauthoritative.
      let timer;
      try { await Promise.race([coworkMonitorStopSource.tick({session_id:nativeHook.native_session_id}).catch(() => []),
        new Promise(resolve => { timer=setTimeout(resolve,750); })]); }
      finally { clearTimeout(timer); }
    }
    refreshCoworkHookTasks();
    let manifest=null;const header=req.get('X-Orchestra-Cowork-Content-Manifest');
    if(typeof header==='string'&&header.length<512){try{manifest=JSON.parse(header);}catch{}}
    const ticket=operation==='event'?coworkHookContentStore.offer({...metadataInput,manifest,result}):null;
    res.status(result?.ok ? 200 : 400).json({...result,...(ticket?{content_ticket:ticket}:{})});
  });
  app.post('/api/claude-cowork-hooks/content',(req,res)=>{
    if(!claudeHookStore.verifyToken(req))return res.status(401).json({error:'Invalid or missing Claude hook token'});
    if (!replayDesktopCowork) return res.status(410).json({ error: DESKTOP_COWORK_REFUSAL });
    const result=coworkHookContentStore.apply(req.body||{});res.status(result.ok?200:400).json(result);
  });

  // An explicit prepared source is additive and instance/task bound. Preparation
  // does not activate a native plugin or change the user's Claude settings.
  // Consent may change only an already operator-qualified configuration. This
  // endpoint cannot register source paths or grant native admission/body consent.
  app.post('/api/projects/:id/tasks/:taskId/claude-desktop-account/refresh', async (req,res) => {
    if (!admitLocalHookSetup(req,res,true,'Desktop account')) return;
    const project = findProject(req.params.id), task = project && findTask(project,req.params.taskId);
    if (!task) return res.status(404).json({error:'Task not found'});
    if (Object.keys(req.body || {}).length) return res.status(400).json({error:'Desktop account refresh takes no input fields'});
    const snapshot = await desktopVisibleAccount?.refresh(task);
    if (snapshot?.busy) return res.status(429).json({error:'A Claude Desktop account snapshot is already being read'});
    if (!snapshot) return res.status(409).json({error:'Open Usage or Billing in Claude Desktop for this linked session'});
    res.set('Cache-Control','no-store'); // the account figures are never cached (Kaj, 2026-11-21)
    return res.json({ok:true,snapshot});
  });
  app.post('/api/projects/:id/tasks/:taskId/claude-context/prepare', async (req,res) => {
    try {
      const project=findProject(req.params.id),task=project && findTask(project,req.params.taskId);
      const watch=task && (task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking);
      if (!watch || watch.provider!=='claude' || watch.kind!=='ide_agent' || !['cli','terminal','claude-code'].includes(watch.surface))
        return res.status(409).json({error:'Select a Claude Code CLI watch for this source'});
      if (watch.host || watch.remote_host) return res.status(409).json({error:'Select an exact Claude Code CLI watch'});
      const executable=fs.realpathSync(String(req.body?.native_executable || ''));
      const versionRoot=fs.realpathSync(path.join(os.homedir(),'.local/share/claude/versions'));
      if (path.dirname(executable)!==versionRoot || !/^\d+\.\d+\.\d+$/.test(path.basename(executable)))
        return res.status(400).json({error:'Select an installed Claude native version'});
      const nativeVersion=path.basename(executable),nativeStat=fs.statSync(executable);
      if (!nativeStat.isFile() || nativeStat.size>512*1024*1024)
        return res.status(400).json({error:'Native executable is unavailable'});
      const nodePath=fs.realpathSync('/opt/homebrew/bin/node');
      const parent=path.join(storage.DATA_DIR,'claude-context-sources');
      fs.mkdirSync(parent,{recursive:true,mode:0o700});
      const prepared=claudeContextProducer.prepareLocalInstallation({
        directory:path.join(fs.realpathSync(parent),crypto.randomUUID()),nodePath,
        enrollUrl:contextBase+'/api/claude-context/enroll',receiptUrl:contextBase+'/api/claude-context/receipt',
        nativeExecutable:executable,nativeVersion,
        nativeSha256:crypto.createHash('sha256').update(fs.readFileSync(executable)).digest('hex'),
      });
      const epoch=crypto.randomUUID(),registry=restoreContextRegistry();
      if (!registry) return res.status(409).json({error:'Native context registration unavailable'});
      const registered=registry.register({broker:claudeContextProducer,installation:prepared,
        taskId:task.id,watch,bindingEpoch:epoch});
      if (!registered.ok) return res.status(409).json({error:'Native context registration unavailable'});
      claudeContextProducer.revokeWatch(watch);
      task.claude_context_source_epoch=epoch;
      storage.save();
      res.json({ok:true,prepared,activation:'Native admission required; preparation does not activate the source'});
    } catch {res.status(409).json({error:'Native context source preparation unavailable'});}
  });
  app.post('/api/projects/:id/tasks/:taskId/claude-desktop-context/prepare', async (req, res) => {
    try {
      const project = findProject(req.params.id), task = project && findTask(project, req.params.taskId);
      const watch = task && (task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking);
      if (!watch || watch.kind !== 'ide_agent' || watch.provider !== 'claude' || watch.surface !== 'claude-code-desktop'
        || watch.source === 'ssh' || watch.host || watch.remote_host) {
        return res.status(409).json({ error: 'Select an exact local Claude Desktop Code watch' });
      }
      const executable = fs.realpathSync(String(req.body?.native_executable || ''));
      const nativeRoot = fs.realpathSync(path.join(os.homedir(), 'Library/Application Support/Claude/claude-code'));
      const relative = path.relative(nativeRoot, executable).split(path.sep);
      if (relative.length !== 6 || !/^\d+\.\d+\.\d+$/.test(relative[0]) || !/^[a-f0-9]{12}$/.test(relative[1])
        || relative.slice(2).join('/') !== 'claude.app/Contents/MacOS/claude') {
        return res.status(400).json({ error: 'Select a bundled native Claude Desktop SDK version' });
      }
      const integration = restoreDesktopContext();
      if (!integration || !desktopContextRegistry) return res.status(409).json({ error: 'Desktop context source unavailable' });
      const parent = path.join(fs.realpathSync(storage.DATA_DIR), 'claude-desktop-context-sources');
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
      const prepared = integration.prepareLocalInstallation({ directory: path.join(fs.realpathSync(parent), crypto.randomUUID()),
        nodePath: fs.realpathSync('/opt/homebrew/bin/node'), nativeExecutable: executable, nativeVersion: relative[0],
        nativeSha256: crypto.createHash('sha256').update(fs.readFileSync(executable)).digest('hex') });
      const epoch = crypto.randomUUID();
      const registered = desktopContextRegistry.register({ broker: integration, installation: prepared,
        taskId: task.id, task, watch, bindingEpoch: epoch });
      if (!registered.ok) { integration.revokeInstallation(prepared.installation_id);
        return res.status(409).json({ error: 'Desktop context registration unavailable' }); }
      integration.revokeWatch(watch); task.claude_desktop_context_source_epoch = epoch; storage.save();
      return res.json({ ok: true, prepared, activation: 'Native install, session debug admission and fresh root turn required' });
    } catch { return res.status(409).json({ error: 'Desktop context preparation unavailable' }); }
  });
  app.post('/api/claude-desktop-context/challenge', (req, res) => {
    const raw = JSON.stringify(req.body || {});
    if (Buffer.byteLength(raw) > 16384) return res.status(413).json({ error: 'Desktop context metadata too large' });
    const challenge = restoreDesktopContext()?.challenge(req.get('X-Orchestra-Claude-Installation'), raw);
    return challenge ? res.json(challenge) : res.status(409).json({ error: 'Desktop native context source unavailable' });
  });
  app.post('/api/claude-desktop-context/receipt', (req, res) => {
    const raw = JSON.stringify(req.body || {});
    if (Buffer.byteLength(raw) > 16384) return res.status(413).json({ error: 'Desktop context metadata too large' });
    return restoreDesktopContext()?.receive(req.get('X-Orchestra-Claude-Installation'), raw)
      ? res.json({ ok: true }) : res.status(409).json({ error: 'Desktop native context source unavailable' });
  });
  app.post('/api/claude-context/enroll',async(req,res)=>{
    restoreContextRegistry();
    const raw=JSON.stringify(req.body || {});
    if (Buffer.byteLength(raw)>16384) return res.status(413).json({error:'Context enrollment is too large'});
    const lease=await claudeContextProducer.enroll(req.get('X-Orchestra-Claude-Installation'),raw);
    if (!lease) return res.status(409).json({error:'Native context source unavailable'});
    for(const {watch} of contextWatches())claudeContextProducer.attachWatch(watch);
    res.json(lease);
  });
  app.post('/api/claude-context/receipt',async(req,res)=>{
    const raw=JSON.stringify(req.body || {});
    if (Buffer.byteLength(raw)>65536) return res.status(413).json({error:'Context receipt is too large'});
    if (!await claudeContextProducer.receiveAsync(req.get('X-Orchestra-Claude-Context'),raw))
      return res.status(409).json({error:'Native context source unavailable'});
    res.json({ok:true});
  });

  app.get('/api/claude-hooks/status', (req, res) => {
    const localStatus = localSummaryHookStatus('claude');
    const reason = localStatus.installed
      ? claudeApprovalTelemetryReason(`http://${HOST.includes(':') ? '[::1]' : '127.0.0.1'}:${port}`) : null;
    res.json({ local: reason ? { ...localStatus, needs_reinstall: true, reinstall_reason: reason } : localStatus });
  });

  app.get('/api/claude-hooks/snapshots', (req, res) => {
    if (!claudeHookStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing claude hook token' });
    }
    res.json({ ok: true, snapshots: claudeHookStore.listSnapshots() });
  });

  // Raw-hook tap (exact /event bodies) for signal recording. Token-guarded.
  app.get('/api/claude-hooks/raw-events', (req, res) => {
    if (!claudeHookStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing claude hook token' });
    }
    res.json({ ok: true, events: hookEventLog.since('claude', req.query.since) });
  });

  app.post('/api/claude-hooks/install-local', async (req, res) => {
    try {
      if (!['127.0.0.1', 'localhost', '0.0.0.0', '::', '::1'].includes(HOST)) {
        throw Object.assign(new Error('Local Claude approval tracking requires an Orchestra loopback listener.'), { status: 409 });
      }
      const apiBase = `http://${HOST.includes(':') ? '[::1]' : '127.0.0.1'}:${port}`;
      const out = await ensureLocalClaudeHooksInstalled({ profile: installProfileFromReq(req), apiBase,
        probeBoard: options.claudeTelemetryBoardProbe });
      res.json({ ok: true, ...out });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message || 'Failed to install local Claude hooks',
        ...(err.code ? { code: err.code } : {}), ...(err.conflicts ? { conflicts: err.conflicts } : {}),
        ...(err.board ? { board: err.board } : {}) });
    }
  });

  app.post('/api/claude-hooks/test', (req, res) => {
    const now = Date.now();
    const sample = {
      event_name: 'UserPromptSubmit',
      session_id: `claude-test-${now}`,
      prompt_preview: 'orchestra claude hook test event',
      transcript_path: '',
      workspace_path: process.cwd(),
    };
    const result = claudeHookStore.ingestEvent(sample);
    if (!result.ok) return res.status(500).json({ error: result.error || 'Claude hook test failed' });
    res.json({ ok: true, snapshot: result.snapshot });
  });

  function applyClaudeHookResult(body, result) {
    const eventName = body.event_name || body.hook_event_name || '';
    let resumed = 0;
    if (eventName === 'UserPromptSubmit' && result.snapshot?.generating) {
      resumed = applyClaudeHookResume(
        () => storage.getState(),
        (task, wt) => {
          const resume = () => resumeWatchTracking(task, wt, (t, status) => { t.status = status; });
          if (wt.surface === 'claude-code-desktop' && !wt.host && !wt.remote_host) {
            restoreDesktopContext();
            if (desktopContextRearm) desktopContextRearm.nativeRearm(task, wt, body, result.snapshot, resume);
            else resume();
          } else if (['cli','terminal','claude-code'].includes(wt.surface)) {
            const registry = restoreContextRegistry();
            if (registry) registry.nativeRootRearm({ task, watch: wt, body, snapshot: result.snapshot,
              transition: resume, currentTask: () => currentChildPermissionTask(task.id),
              captureSource: contextAdmission.captureNativeRootRearm });
            else resume();
          } else resume();
        },
        result.snapshot,
        body
      );
    }
    // After the re-arm, so the TODO belongs to the watch this prompt just started.
    if (eventName === 'UserPromptSubmit') autoTodoForHookPrompt('claude', body, result.snapshot);
    const completed = applyClaudeHookCompletion(
      () => storage.getState(),
      (task) => {
        completeWatchTask(task);
      },
      result.snapshot
    );
    if (resumed > 0 || completed > 0) storage.save();
    return { ok: true, completed, resumed, snapshot: result.snapshot };
  }

  function retainClaudePermissionHistory(result) {
    const proof=claudeHookStore.historicalPermissionProof(result);if(!proof)return;
    const hooks=hookEventLog.since('claude');
    for(const project of storage.getState().projects||[])for(const task of project.tasks||[])
      childPermissionMetadata.acceptHistoricalPermissionDecision({ring:liveFeedService.ring,task,proof,hooks});
  }

  // Supported native OTel logs-only export. The raw OTLP payload is never retained.
  app.post(CLAUDE_OTEL_PATH, (req, res) => {
    if (!claudeHookStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing claude hook token' });
    }
    for (const decision of parseClaudeToolDecisions(req.body)) {
      const result = claudeHookStore.ingestEvent(decision);
      if (!result.event_body) continue; // unknown, stale, ambiguous, rejected, or question
      hookEventLog.push('claude', result.event_body);
      if(result.history_only){retainClaudePermissionHistory(result);continue;}
      applyClaudeHookResult(result.event_body, result);
    }
    return res.json({}); // OTLP ExportLogsServiceResponse: all records accepted/ignored
  });

  app.post('/api/claude-hooks/event', async (req, res) => {
    if (!claudeHookStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing claude hook token' });
    }
    const body = req.body || {};
    // grok 0.2.93 vendor-compat bug: grok runs the user's ~/.claude/settings.json forwarder from
    // grok sessions (ReconPlaybook §7), and normalizeEventName reads the camelCase hookEventName
    // key — a grok `stop`/`user_prompt_submit` would parse as a real claude Stop/UserPromptSubmit.
    // Classify + drop BEFORE the raw tap and the store so grok posts never ingest as claude state.
    if (isGrokOriginHookBody(body)) {
      logGrokOriginOnce('claude-hooks', body);
      return res.json({ ok: true, ignored: 'grok-origin' });
    }
    const toolDecision = normalizeClaudeHookEventName(body) === 'ToolDecision';
    if (!toolDecision) hookEventLog.push('claude', body);
    if (normalizeClaudeHookEventName(body) === 'SubagentStart') {
      const { desktopBackgroundChildRearm } = require('./lib/claude_desktop_cancellation');
      const now = Date.now();
      const hooks = hookEventLog.since('claude');
      let resumed = 0;
      let desktopChanged = false;
      for (const project of storage.getState().projects || []) {
        for (const task of project.tasks || []) {
          const watch = desktopBackgroundChildRearm(task, body, hooks, now);
          if (!watch) continue;
          // The restarting child is the only one whose source may be re-read for the new link.
          resumeWatchTracking(task, watch, (t, status) => { t.status = status; }, { claudeChildWake: body.agent_id });
          desktopChanged = true;
          resumed++;
        }
      }
      if (desktopChanged) storage.save();
      return res.json({ ok: true, resumed });
    }
    const result = claudeHookStore.ingestEvent(body);
    if (!result.ok) return res.status(400).json({ error: result.error });
    if(toolDecision&&result.history_only){
      hookEventLog.push('claude',result.event_body);retainClaudePermissionHistory(result);
      return res.json({ok:true,history_only:true});
    }
    ordinaryClaudeAccepted.accept(body, result);
    if (toolDecision) {
      if (!result.event_body) return res.json({ ok: true, ignored: result.ignored });
      hookEventLog.push('claude', result.event_body);
    }
    return res.json(applyClaudeHookResult(result.event_body || body, result));
  });

  app.get('/api/gemini-hooks/config', (req, res) => {
    const host = req.get('host') || `${HOST}:${port}`;
    res.json({
      token: geminiHookStore.getToken(),
      apiBase: `http://${host}`,
      // Lets the harness verify the server is actually in primary-done-only mode (the toggle
      // is read at startup, so a stale dev server would otherwise silently ignore the flag).
      agyPrimaryDoneOnly: AGY_PRIMARY_DONE_ONLY,
    });
  });

  app.get('/api/gemini-hooks/snapshots', (req, res) => {
    if (!geminiHookStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing gemini hook token' });
    }
    res.json({ ok: true, snapshots: geminiHookStore.listSnapshots() });
  });

  app.get('/api/gemini-hooks/raw-events', (req, res) => {
    if (!geminiHookStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing gemini hook token' });
    }
    res.json({ ok: true, events: hookEventLog.since('gemini', req.query.since) });
  });

  app.get('/api/gemini-hooks/status', (req, res) => {
    const localStatus = localSummaryHookStatus('gemini');
    const upgrades = agyHookScriptUpgrader.status();
    res.json({ local: localStatus,
      script_upgrade: { version: upgrades.version, scope: upgrades.scope, local: upgrades.local } });
  });

  app.post('/api/gemini-hooks/install-local', (req, res) => {
    try {
      const out = ensureLocalGeminiHooksInstalled({ profile: installProfileFromReq(req) });
      res.json({ ok: true, ...out });
    } catch (err) {
      res.status(500).json({ error: err.message || 'Failed to install local Gemini hooks' });
    }
  });

  app.post('/api/gemini-hooks/test', (req, res) => {
    const now = Date.now();
    // The first hook of an Antigravity CLI turn as the installed hook script posts it (PreInvocation: the
    // conversation id, its brain folder and transcript, the workspace list, invocation 0, the script's clock
    // stamp). The old Gemini CLI's BeforeAgent is refused by the hook route (2026-11-21). The prompt is not
    // native: it names the row in the picker as the test.
    const conversationId = crypto.randomUUID();
    const artifactDirectoryPath = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', conversationId);
    const sample = {
      hook_event_name: 'PreInvocation',
      conversationId,
      artifactDirectoryPath,
      transcriptPath: path.join(artifactDirectoryPath, '.system_generated', 'logs', 'transcript_full.jsonl'),
      workspacePaths: [process.cwd()],
      invocationNum: 0,
      initialNumSteps: 1,
      agy_hook_source_observed_ms: now,
      agy_hook_clock_source: 'hook-process-wall-clock',
      prompt: 'orchestra antigravity hook test event',
    };
    const result = geminiHookStore.ingestEvent(sample);
    if (!result.ok) return res.status(500).json({ error: result.error || 'Antigravity hook test failed' });
    res.json({ ok: true, snapshot: result.snapshot });
  });

  // The gemini hook ingestion shared by the hook POST below and main()'s remote hook-debug poll
  // (lib/agy_hook_delivery.js). For the first copy of a hook it is the POST route's old body: raw
  // tap, the machine's sub-agent ids, hook store, done→working re-arm, completion, save.
  const geminiHookIngest = createGeminiHookIngest({
    hookEventLog,
    geminiHookStore,
    applyResume: (snapshot) => applyGeminiHookResume(
      () => storage.getState(),
      (task, wt) => {
        resumeWatchTracking(task, wt, (t, status) => { t.status = status; });
      },
      snapshot,
      { subAgentIds: geminiCollectSubAgentIds }
    ),
    applyCompletion: (snapshot) => applyGeminiHookCompletion(
      () => storage.getState(),
      (task) => {
        completeWatchTask(task);
      },
      snapshot,
      geminiHookApplyOptions()
    ),
    save: () => storage.save(),
    trace: (line) => console.log(line),
    traceEach: process.env.ORCHESTRA_AGY_HOOK_DELIVERY_TRACE === '1' ? (line) => console.log(line) : null,
  });
  app.post('/api/gemini-hooks/event', async (req, res) => {
    if (!geminiHookStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing gemini hook token' });
    }
    const body = req.body || {};
    // The old Gemini CLI is not supported (Kaj, 2026-11-21). Its event names (snake_case forms included, read the way
    // the store reads them) are dropped before the tap, the store, re-arm and completion; 200 so a forwarder does not
    // retry. Antigravity (agy-cli, agy-app) sends only PreInvocation, PostInvocation, PreToolUse, PostToolUse and Stop.
    if (['BeforeAgent', 'BeforeModel', 'AfterModel', 'AfterAgent', 'BeforeTool', 'SessionStart', 'SessionEnd', 'Notification']
      .includes(normalizeGeminiHookEventName(body))) {
      return res.json({ ok: true, ignored: 'legacy-gemini-cli' });
    }
    // One ingestion with the remote hook-debug poll (main()): the first copy of a stamped hook, by
    // either path, is tapped, stored, re-armed and completed; a later copy is dropped whole.
    const result = await geminiHookIngest.ingest(body, { via: 'post' });
    if (!result.ok) return res.status(400).json({ error: result.error });
    if (result.deduped) return res.json({ ok: true, deduped: true, completed: 0, resumed: 0, snapshot: null });
    return res.json({ ok: true, completed: result.completed, resumed: result.resumed, snapshot: result.snapshot });
  });
  function applyClaudeHookCompletion(getState, onEachTask, snapshot) {
    if (!snapshot || !snapshot.completion_hint) return 0;
    // Only an IDLE Stop clears immediately on hook ingest. A BUSY Stop — one that leaves a
    // background sub-agent running (completion_subagent_pending), a background shell task, or
    // pending crons — must defer to the watch poll, which owns the tiered hold
    // (getCompletionHintForTracking skips a running sub-agent; isStopDebouncePending debounces
    // shells/crons). Without this guard the push path here fires the instant the parent Stops and
    // flips the watch to done ~0.5s later, even though a backgrounded sub-agent is still working —
    // then it bounces back on the sub-agent's task-notification. (Mirrors codex's holdDoneForSubagents.)
    if (!snapshot.completion_idle) return 0;
    if (claudeHookStore.snapshotHeld(snapshot)) return 0; // same bounded own-child callback settle as poll/picker
    let completedCount = 0;
    const targetTranscript = typeof snapshot.transcript_path === 'string' ? snapshot.transcript_path : '';
    const targetSessionId = normalizeSessionId(snapshot.session_id);
    for (const project of getState().projects || []) {
      for (const task of project.tasks || []) {
        if (task.status !== 'waiting' && task.status !== 'done') continue; // done = checked; its live watch keeps running
        const wt = task.watch_tracking;
        if (!wt || wt.kind !== 'ide_agent' || wt.provider !== 'claude') continue;
        // Same machine only (this push path had no host check at all): an ssh host's Stop or gate
        // must not settle a local watch, or another host's watch, that shares its session id.
        if (!bindingAcceptsEvidence(wt, snapshot)) continue;
        // Nor may a completion from BEFORE this binding (its hint carried onto a later event's
        // snapshot) settle a watch re-linked after it — the same guard the store's poll path uses.
        const linkedAtMs = Date.parse(wt.linked_at || '') || 0;
        const hintAtMs = Date.parse(snapshot.completion_hint_at || snapshot.updated_at || '') || 0;
        if (linkedAtMs && hintAtMs && hintAtMs <= linkedAtMs) continue;
        const watchTranscript = typeof wt.transcript_path === 'string' ? wt.transcript_path : '';
        const watchSessionId = normalizeSessionId(wt.session_id);
        const transcriptMatch = targetTranscript && watchTranscript && targetTranscript === watchTranscript;
        const sessionMatch = targetSessionId && watchSessionId && targetSessionId === watchSessionId;
        if (!transcriptMatch && !sessionMatch) continue;
        if (claudeHookStore.snapshotHeld(snapshot, { watch: wt })) continue;
        // A callback Stop can arrive before the transcript poll sees the user's interruption.
        // Let that poll decide the terminal outcome. Native gates still win while a child is held.
        if (['desktop', 'claude-code-desktop'].includes(wt.surface) && !isPermissionAttentionReason(snapshot.attention_reason)
          && (wt.claude_desktop_cancel || ['task_notification', 'native_system', 'native_pending_cron_match'].includes(snapshot.root_prompt_origin))) {
          const { desktopCancellationWatch } = require('./lib/claude_desktop_cancellation');
          if (desktopCancellationWatch(wt)) continue;
        }
        // Permission/AskUserQuestion stops carry a permission attention reason; plain
        // Stop does not. Tag the watcher so it flips to "needs input" vs "done".
        // claudeGateKindFromHint splits question vs permission by the gated tool name — this
        // push path fires FIRST (at PermissionRequest ingest, before the watch poll ever runs),
        // so hardcoding 'permission' here latched the wrong kind for AskUserQuestion and
        // /api/state watch_finished.gate_kind disagreed with the feed (findings1 F2).
        const commit = () => {
          if (isPermissionAttentionReason(snapshot.attention_reason)) {
            markHumanGateWatchClear(wt, claudeGateKindFromHint(snapshot), snapshot, nowIso());
          }
          onEachTask(task);
        };
        if (isPermissionAttentionReason(snapshot.attention_reason) && wt.source === 'local'
          && ['cli', 'terminal', 'claude-code'].includes(wt.surface)) {
          let ran = false;
          const once = () => { if (ran) return; ran = true; commit(); };
          try { onClaudeCliContextGateTransition('pause', task, wt, once); }
          finally { once(); }
        } else commit();
        completedCount += 1;
      }
    }
    return completedCount;
  }
  function applyClaudeHookResume(getState, onResumeTask, snapshot, body) {
    if (!snapshot) return 0;
    let resumedCount = 0;
    const targetTranscript = typeof snapshot.transcript_path === 'string' ? snapshot.transcript_path : '';
    const targetSessionId = normalizeSessionId(snapshot.session_id);
    for (const project of getState().projects || []) {
      for (const task of project.tasks || []) {
        const pending = [task.watch_tracking, task.paused_watch_tracking].find(watch => watch?.claude_desktop_cancel);
        const wt = pending || (task.status !== 'waiting' ? task.completed_watch_tracking : null);
        if (!wt || wt.kind !== 'ide_agent' || wt.provider !== 'claude') continue;
        if (!bindingAcceptsEvidence(wt, snapshot)) continue; // another machine's prompt never re-arms this one
        const watchTranscript = typeof wt.transcript_path === 'string' ? wt.transcript_path : '';
        const watchSessionId = normalizeSessionId(wt.session_id);
        const transcriptMatch = targetTranscript && watchTranscript && targetTranscript === watchTranscript;
        const sessionMatch = targetSessionId && watchSessionId && targetSessionId === watchSessionId;
        if (!transcriptMatch && !sessionMatch) continue;
        if (['desktop', 'claude-code-desktop'].includes(wt.surface) && (wt.clear_cancelled || wt.claude_desktop_cancel)
          && !require('./lib/claude_desktop_cancellation').desktopCancelledWatchMayRearm(wt, snapshot, body)) continue;
        onResumeTask(task, wt);
        resumedCount += 1;
      }
    }
    return resumedCount;
  }
  function applyGeminiHookResume(getState, onResumeTask, snapshot, options = {}) {
    if (!snapshot || !snapshot.generating) return 0;
    // Done→working re-arm fires ONLY on a fresh generation START (a new turn's PreInvocation, or
    // a PreToolUse — e.g. a sub-agent resuming real work). Post* wrappers are excluded: agy orders
    // the invocation-wrapper close (PostInvocation, generating=true) AFTER its terminal fullyIdle
    // Stop, and re-arming on that trailing close both flips a correctly-finished task back to
    // working and wipes the completion hint — with no further hooks coming, the task then never
    // re-completes (stuck "working"). Notification/Stop shapes never re-arm either.
    if (!isGeminiFreshGenerationEvent(snapshot.event_name)) return 0;
    let resumedCount = 0;
    const targetTranscript = typeof snapshot.transcript_path === 'string' ? snapshot.transcript_path : '';
    const targetSessionId = normalizeSessionId(snapshot.session_id);
    const targetHost =
      (typeof snapshot.remote_host === 'string' && snapshot.remote_host.trim()) ||
      (typeof snapshot.host === 'string' && snapshot.host.trim()) ||
      '';
    for (const project of getState().projects || []) {
      for (const task of project.tasks || []) {
        if (task.status === 'waiting') continue;
        // DONE finishes only: a needs-input pause also records completed_watch_tracking, but its
        // resume is the gate-precise paused-watch path (shouldResumeIdeAgentWatch) — re-arming here
        // on the gate tool's own PreToolUse would kill the needs-input hold at the instant it opens.
        if (task.watch_finished?.needs_input) continue;
        const wt = task.completed_watch_tracking;
        if (!wt || wt.kind !== 'ide_agent' || (wt.provider !== 'gemini' && wt.provider !== 'gemini_cli')) continue;
        if (!bindingAcceptsEvidence(wt, { remote_host: targetHost })) continue; // same machine only
        const watchTranscript = typeof wt.transcript_path === 'string' ? wt.transcript_path : '';
        const watchSessionId = normalizeSessionId(wt.session_id);
        const transcriptMatch = targetTranscript && watchTranscript && targetTranscript === watchTranscript;
        const sessionMatch = targetSessionId && watchSessionId && targetSessionId === watchSessionId;
        // A cleared parent watch must also re-arm when a KNOWN SUB-AGENT of that watch resumes
        // (the cascade cleared during a lull, then the child's next burst arrives under the
        // child's own conversation id) — mirrors the sub-agent matching the completion applier
        // and the pending-gate hints already do.
        let subAgentMatch = false;
        if (!transcriptMatch && !sessionMatch && targetSessionId && typeof options.subAgentIds === 'function') {
          try {
            const ids = options.subAgentIds(wt) || [];
            subAgentMatch = ids.some((id) => normalizeSessionId(id) === targetSessionId);
          } catch {
            subAgentMatch = false;
          }
        }
        if (!transcriptMatch && !sessionMatch && !subAgentMatch) continue;
        onResumeTask(task, wt);
        resumedCount += 1;
      }
    }
    return resumedCount;
  }
  app.get('/api/processes/local', async (req, res) => {
    try {
      const includeAll = parseBool(req.query.include_all);
      const query = typeof req.query.query === 'string' ? req.query.query : '';
      const out = await listLocalProcesses({ includeAll, query });
      res.json(out);
    } catch (err) {
      console.error('[server] /api/processes/local:', err);
      res.status(500).json({ error: err.message || 'Failed to list local processes' });
    }
  });

  app.get('/api/projects/:id/processes/local', async (req, res) => {
    const project = findProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    try {
      const includeAll = parseBool(req.query.include_all);
      const query = typeof req.query.query === 'string' ? req.query.query : '';
      const workspaceRoots = getProcessListWorkspaceRoots(project, 'local');
      const out = await listLocalProcesses({ includeAll, query, workspaceRoots, aggressiveClean: true });
      res.json(out);
    } catch (err) {
      console.error('[server] /api/projects/:id/processes/local:', err);
      res.status(500).json({ error: err.message || 'Failed to list local processes' });
    }
  });

  // Consent is bound to this exact retained-source watch, never to a provider or UUID alone.
  app.put('/api/projects/:id/tasks/:taskId/claude-hub-content', (req, res) => {
    if (!replayDesktopCowork) return res.status(410).json({ error: DESKTOP_COWORK_REFUSAL });
    const project = findProject(req.params.id), task = project && findTask(project, req.params.taskId);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    const watch = liveFeedWatchBinding(task), body = req.body || {};
    if (!isClaudeHubTracking(watch) || typeof body.stream_optin !== 'boolean'
      || body.watch_binding !== JSON.stringify(watch)) return res.status(409).json({ error: 'Retained hub watch changed; refresh before changing content consent' });
    if (body.stream_optin && appSettingsStore().desktop_cloud_text_optin !== true)
      return res.status(409).json({ error: 'Enable desktop cloud content in Settings before allowing this watch' });
    claudeHubTracker.revoke?.(task.id);
    watch.stream_optin = body.stream_optin;
    storage.save(); res.json(task);
  });
  app.put('/api/projects/:id/tasks/:taskId/claude-cowork-hook-content',(req,res)=>{
    if (!replayDesktopCowork) return res.status(410).json({ error: DESKTOP_COWORK_REFUSAL });
    const project=findProject(req.params.id),task=project&&findTask(project,req.params.taskId);
    if(!task)return res.status(404).json({error:'Task not found'});
    const watch=liveFeedWatchBinding(task),body=req.body||{};
    if(!isClaudeCoworkHookTracking(watch)||typeof body.stream_optin!=='boolean'||body.watch_binding!==JSON.stringify(watch))return res.status(409).json({error:'Cowork watch changed; refresh before changing content consent'});
    if(body.stream_optin&&appSettingsStore().desktop_cloud_text_optin!==true)return res.status(409).json({error:'Enable desktop cloud content in Settings first'});
    coworkHookContentStore.revoke(task.id);autoContext.cancel(task,true);watch.stream_optin=body.stream_optin;storage.save();res.json(task);
  });

  app.put('/api/projects/:id/tasks/:taskId/claude-desktop-cowork-content', (req, res) => {
    const project = findProject(req.params.id), task = project && findTask(project, req.params.taskId);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    const watch = liveFeedWatchBinding(task), body = req.body || {};
    if (!isDesktopCoworkChromeWatch(watch) || typeof body.stream_optin !== 'boolean'
      || typeof body.session_id !== 'string' || body.session_id !== watch.session_id
      || typeof body.linked_at !== 'string' || !body.linked_at || body.linked_at !== watch.linked_at) {
      return res.status(409).json({ error: 'Desktop Cowork watch changed. Refresh before changing content consent.' });
    }
    if (body.stream_optin && appSettingsStore().desktop_cloud_text_optin !== true) {
      return res.status(409).json({ error: 'Enable Desktop cloud content in Settings before allowing this watch.' });
    }
    watch.stream_optin = body.stream_optin;
    if (!body.stream_optin) {
      desktopCoworkTracker.revokeWatchContent(watch);
      autoContext.cancel(task, true, 'queue-cancelled');
      autoTodo.cancel(task);
    }
    refreshDesktopCoworkTasks([task]);
    storage.save();
    res.json(task);
  });

  app.put('/api/projects/:id/tasks/:taskId/claude-ordinary-content', (req, res) => {
    const project = findProject(req.params.id), task = project && findTask(project, req.params.taskId);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    const accepted = require('./lib/claude_ordinary_content_consent').apply({
      project, task, body: req.body, revoke: owned => liveFeedService.revokeOrdinaryContent(owned),
    });
    if (!accepted) return res.status(409).json({ error: 'Claude watch changed; refresh before changing content' });
    storage.save(); res.json(task);
  });

  // One ChatGPT conversation, one row, across its two routes (lib/watch_attribution.js sameChatGptServerConversation): desktop Work
  // cloud and Work on chatgpt.com (Kaj, 2026-11-09), desktop Chat and Chat on chatgpt.com (Kaj, 2026-11-10: "desktop Chat opened in
  // the browser counts once, under chatgpt-chat"). Returns the task, other than this one, that holds the same server conversation on
  // its other route (the ChatGPT app or chatgpt.com) by any binding it can take up again (lib/watch_attribution.js
  // chatGptHeldBindings): its active or paused binding, or its finished binding kept for a re-arm, whether or not the task is checked
  // (the re-arm code does not read the checkbox). Linking it here as well would count one conversation as two rows under two routes;
  // the picker marks the same rows "Already tracked" (public/app.js findWatchingTask).
  const chatGptServerOtherRouteError = 'This ChatGPT conversation is already tracked by another task on its other route (the ChatGPT app or the browser)';
  function chatGptServerOtherRouteTask(tracking, self) {
    for (const project of storage.getState().projects || []) {
      for (const other of project.tasks || []) {
        if (other === self) continue;
        if (chatGptHeldBindings(other).some(wt => sameChatGptServerConversation(tracking, wt))) return other;
      }
    }
    return null;
  }
  app.post('/api/projects/:id/tasks/:taskId/watch-link', async (req, res) => {
    const project = findProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const task = findTask(project, req.params.taskId);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (task.status === 'done') {
      return res.status(400).json({ error: 'Cannot watch a completed task' });
    }
    const body = req.body || {};
    if (!replayDesktopCowork && body.source !== 'ssh' && isDesktopCoworkWatch(body))
      return res.status(400).json({ error: DESKTOP_COWORK_REFUSAL });
    if (!replayChatGptWorkLocal && body.source !== 'ssh' && isChatGptWorkWatch(body))
      return res.status(400).json({ error: WORK_LOCAL_REFUSAL });
    const linkOwner = {};
    pendingWatchLinkOwners.set(task, linkOwner);
    res.once('finish', () => { if (pendingWatchLinkOwners.get(task) === linkOwner) pendingWatchLinkOwners.delete(task); });
    const processLinkTarget = body.kind === 'process' ? captureGrokLinkTarget(project, task) : null;
    const localClaudeTitleTarget = body.kind === 'ide_agent' && body.provider === 'claude'
      && body.execution_mode !== 'cloud' ? captureGrokLinkTarget(project, task) : null;
    const kind =
      body.kind === 'process'
        ? 'process'
        : body.kind === 'notification'
          ? 'notification'
          : body.kind === 'browser_chat'
            ? 'browser_chat'
            : body.kind === 'ide_agent'
              ? 'ide_agent'
            : 'cursor';
    const source = body.source === 'ssh' ? 'ssh' : 'local';
    if (source === 'ssh') {
      return res.status(400).json({ error: 'Agents are watched on this Mac only (SSH tracking was removed)' });
    }
    let tracking;
    let chatGptServerLink = null;
    let completeBrowserChatAfterLink = false;
    try {
      if (kind === 'process') {
        const pid = Number.parseInt(body.pid, 10);
        if (!Number.isInteger(pid) || pid <= 0) {
          return res.status(400).json({ error: 'pid must be a positive integer' });
        }
        {
          const nativeProcess = await readLocalTerminalProcessProof(pid, { timeoutMs: 1000 });
          const startedAt = await readLocalProcessStartedAtMs(pid, { timeoutMs: 4000 });
          const finalProcess = nativeProcess ? await readLocalTerminalProcessProof(pid, { timeoutMs: 1000 }) : null;
          tracking = defaultProcessTracking(pid, {
            command: body.command,
            cwd: body.cwd,
            tty: body.tty,
            pgid: Number.parseInt(body.pgid, 10) || null,
            completion: body.completion,
            started_at_ms: nativeProcess && finalProcess?.start_token !== nativeProcess.start_token ? null : startedAt,
            process_start_token: nativeProcess?.pid === pid ? nativeProcess.start_token : null,
          });
        }
      } else if (kind === 'cursor') {
        return res.status(400).json({ error: 'kind must be process, notification, browser_chat or ide_agent' });
      } else if (kind === 'notification') {
        // Notification watches (macOS alerts from the ChatGPT and Claude apps) are not tracked (2026-11-18).
        return res.status(400).json({ error: 'Notification watches are not tracked' });
      } else if (kind === 'browser_chat') {
        const pasted = typeof body.pasted_url === 'string' ? body.pasted_url.trim() : '';
        // claude.ai/code pages are not tracked (archived 2026-11-18), refused before any browser store is read.
        if (isClaudeCodePageUrl(pasted) || isClaudeCodePageUrl(body.url) || (body.provider === 'claude' && body.surface === 'code')) {
          return res.status(400).json({ error: CLAUDE_CODE_PAGE_REFUSAL });
        }
        const parsed = pasted ? browserChatStore.parseChatUrl(pasted) : null;
        let provider = body.provider;
        let conversation_id = body.conversation_id;
        if (parsed) {
          provider = parsed.provider;
          conversation_id = parsed.conversation_id;
        }
        if (provider !== 'chatgpt' && provider !== 'claude' && provider !== 'gemini' && provider !== 'grok') {
          return res.status(400).json({ error: 'provider must be "chatgpt", "claude", "gemini", or "grok"' });
        }
        // grok.com browser chats are not tracked (2026-11-18); grok-cli links through ide_agent.
        if (provider === 'grok') return res.status(400).json({ error: 'grok.com browser chats are not tracked' });
        const cid = normalizeBrowserConversationId(conversation_id);
        if (!cid) {
          return res.status(400).json({ error: 'conversation_id or pasted_url with a recognized chat URL is required' });
        }
        if (isProvisionalBrowserChatId(provider, cid)) {
          return res.status(400).json({ error: 'ChatGPT is still assigning this conversation an ID. Wait briefly and try again.' });
        }
        tracking = browserChatStore.normalizeBrowserChatTracking({
          provider,
          surface: body.surface,
          conversation_id: cid,
          url: typeof body.url === 'string' ? body.url : pasted || '',
          title: typeof body.title === 'string' ? body.title : '',
          last_user_preview: typeof body.last_user_preview === 'string' ? body.last_user_preview : '',
          tab_id: body.tab_id != null ? Number.parseInt(body.tab_id, 10) : null,
        });
        if (tracking && isBrowserCode(tracking)) {
          const snapshot = browserChatStore.findSnapshot('claude', cid, tracking.tab_id);
          if (!snapshot || snapshot.source_available !== true || snapshot.surface !== 'code') {
            return res.status(400).json({ error: 'Select a currently observed Code browser session' });
          }
          tracking.tab_id = snapshot.tab_id;
          // Content already retained for this session means the explicit opt-in is on: serve above tier 0 now.
          if (browserChatStore.codeHasContent(cid)) tracking.stream_optin = true;
        }
        if (tracking && isBrowserDesign(tracking)) {
          const snapshot = tracking.tab_id != null
            ? browserChatStore.findSnapshot('claude', cid, tracking.tab_id) : null;
          if (!snapshot || snapshot.source_available !== true
            || designProjectFromUrl(tracking.url) !== snapshot.project_id) {
            return res.status(400).json({ error: 'Select a currently observed Design chat from its browser tab' });
          }
          tracking.project_id = snapshot.project_id;
          tracking.chat_id = snapshot.chat_id;
          tracking.stream_optin = false;
        }
        if (!tracking) {
          return res.status(400).json({ error: 'Invalid browser chat watch data' });
        }
        const coworkWorker = browserCoworkWorker(tracking);
        if (coworkWorker) {
          const desktopOwner = coworkOwner(coworkWorker, null, true);
          if (desktopOwner) {
            return res.status(409).json({ error: 'This Cowork session is already tracked from Desktop.', tracked_by_task_id: desktopOwner.id });
          }
          if (desktopCoworkTracker.hasCurrentOrigin(coworkWorker)) {
            const owner = coworkOwner(coworkWorker, task);
            if (owner) return res.status(409).json({ error: 'This Cowork session is already tracked.', tracked_by_task_id: owner.id });
            if (browserCoworkWorker(liveFeedWatchBinding(task)) !== coworkWorker) {
              return res.status(409).json({ error: 'Select this session from Desktop Cowork.' });
            }
          }
        }
        if (isChatGptBrowserWatch(tracking)) {
          // ChatGPT Work on chatgpt.com: the conversation origin its page's record stated (the row's), stamped as the snapshot route
          // stamps it, so the link names and serves the conversation as the record says. The Chat value ('') is a stamp too: with
          // none, the watch's route waits for the record (lib/watch_attribution.js chatGptBrowserRoute; Kaj, 2026-11-11).
          const origin = browserChatStore.chatgptConversationOrigin(cid, tracking.tab_id);
          if (typeof origin === 'string') tracking.chatgpt_conversation_origin = origin;
          // ChatGPT Work on chatgpt.com is not tracked (Kaj, 2026-11-18, answer 1): a conversation whose record states the Work origin
          // is refused, decided by the same row the browser picker reads (its stamped origin); a Chat-tab or unstamped one links as before.
          if (isChatGptWorkCloudBrowserWatch(tracking)) return res.status(400).json({ error: CHATGPT_WORK_BROWSER_REFUSAL });
          // One conversation, one row (Chat and Work cloud alike): a conversation another task holds on the desktop route is refused.
          const owner = chatGptServerOtherRouteTask(tracking, task);
          if (owner) return res.status(409).json({ error: chatGptServerOtherRouteError, tracked_by_task_id: owner.id });
        }
      } else if (kind === 'ide_agent') {
        const provider = ['claude', 'claude_cowork', 'codex', 'gemini', 'grok', 'chatgpt_desktop'].includes(body.provider)
          ? body.provider
          : '';
        if (!provider) {
          return res
            .status(400)
            .json({ error: 'provider must be "codex", "claude", "claude_cowork", "gemini", "grok", or "chatgpt_desktop"' });
        }
        // Claude Code cloud sessions are not tracked (archived 2026-11-18): refused before any Code cache or tracker is read.
        if ((provider === 'claude' && body.execution_mode === 'cloud') || body.surface === 'claude-code-desktop-cloud'
          || body.source_kind === CODE_CACHE_SOURCE) {
          return res.status(400).json({ error: CLAUDE_CODE_CLOUD_REFUSAL });
        }
        // Local Cowork is not tracked (2026-11-02, refused here 2026-11-18): every kept Cowork shape is in the cloud.
        if (provider === 'claude_cowork' && body.execution_mode !== 'cloud') {
          return res.status(400).json({ error: 'Local Cowork sessions are not tracked' });
        }
        const ideSource = body.source === 'ssh' ? 'ssh' : 'local';
        const sessionId = normalizeSessionId(body.session_id);
        const hubCowork = body.source_kind === CLAUDE_HUB_SOURCE;
        const hookCowork = body.source_kind === COWORK_HOOK_SOURCE;
        if (hookCowork && !isClaudeCoworkHookTracking({...body,kind:'ide_agent'}))
          return res.status(400).json({error:'Cowork hooks need the exact enrolled local SDK identity, without native paths or remote host'});
        const cloudCowork = provider === 'claude_cowork' && body.execution_mode === 'cloud';
        const desktopCowork = isDesktopCoworkChromeWatch(body);
        if (body.source_kind === DESKTOP_COWORK_CHROME_SOURCE && !desktopCowork) {
          return res.status(400).json({ error: 'Select a Desktop Cowork session started on this Mac.' });
        }
        if (hubCowork && !isClaudeHubTracking({ ...body, state_location: body.state_location, kind: 'ide_agent' })) {
          return res.status(400).json({ error: 'Retained hub history needs its exact local Cowork cloud UUID and account owner, without native paths or remote host' });
        }
        // Codex Desktop Cloud is not tracked (archived 2026-11-17): a Cloud thread is never linked as a local Codex run.
        if (provider === 'codex' && (body.execution_mode === 'cloud' || body.surface === 'codex-desktop-cloud')) {
          return res.status(400).json({ error: 'Codex Desktop Cloud threads are not tracked' });
        }
        // ChatGPT server conversations: the exact server conversation id of a desktop Chat or Work-cloud
        // conversation whose first turn is visibly in flight in the ChatGPT app right now (app log +
        // thread catalog). It runs on OpenAI's servers: never a transcript, workspace or host.
        if (provider === 'chatgpt_desktop') {
          if (body.execution_mode !== 'cloud' || !['chatgpt-chat', 'chatgpt-work-cloud'].includes(body.surface)
            || ideSource !== 'local' || body.host || body.remote_host || body.transcript_path || body.audit_path || body.session_dir
            || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(sessionId)) {
            return res.status(400).json({ error: 'ChatGPT desktop conversations need their exact server conversation id and surface (chatgpt-chat or chatgpt-work-cloud), without a transcript path or host' });
          }
          // One conversation, one row (Chat and Work cloud alike): refused before the lookup binds anything (lib/watch_attribution.js).
          const owner = chatGptServerOtherRouteTask({ kind: 'ide_agent', provider: 'chatgpt_desktop', surface: body.surface,
            execution_mode: 'cloud', source: 'local', session_id: sessionId }, task);
          if (owner) return res.status(409).json({ error: chatGptServerOtherRouteError, tracked_by_task_id: owner.id });
          const stillCurrent = captureGrokLinkTarget(project, task);
          chatGptServerLink = await chatGptServerTracker.bind(sessionId, { surface: body.surface });
          if (!stillCurrent()) return res.status(409).json({ error: 'Task binding changed during ChatGPT conversation lookup' });
          // Checked again after the lookup: another task may have linked the conversation's browser tab while it ran.
          const ownerAfter = chatGptServerOtherRouteTask({ kind: 'ide_agent', provider: 'chatgpt_desktop', surface: body.surface,
            execution_mode: 'cloud', source: 'local', session_id: sessionId }, task);
          if (ownerAfter) return res.status(409).json({ error: chatGptServerOtherRouteError, tracked_by_task_id: ownerAfter.id });
          if (!chatGptServerLink?.ok || chatGptServerLink.snapshot?.session_id !== sessionId
            || chatGptServerLink.snapshot?.surface !== body.surface) {
            return res.status(400).json({ error: `ChatGPT conversation is not currently observable as working (${chatGptServerLink?.error || 'unknown'})` });
          }
        }
        const transcript_path_raw = typeof body.transcript_path === 'string' ? body.transcript_path.trim() : '';
        const audit_path_raw = typeof body.audit_path === 'string' ? body.audit_path.trim() : '';
        const session_dir_raw = typeof body.session_dir === 'string' ? body.session_dir.trim() : '';
        if (!sessionId && !transcript_path_raw && !audit_path_raw && !session_dir_raw) {
          return res.status(400).json({ error: 'session_id, transcript_path, audit_path, or session_dir is required for ide_agent watch' });
        }
        let transcriptPath = '';
        let auditPath = '';
        let grokSessionDir = '';
        let cloudSnapshot = null;
        if (hubCowork) {
          const stillCurrent = captureGrokLinkTarget(project, task);
          cloudSnapshot = await claudeHubTracker.bind(sessionId, body.cache_owner_sha256);
          if (!stillCurrent()) return res.status(409).json({ error: 'Task binding changed during retained hub lookup' });
          if (!cloudSnapshot) return res.status(400).json({ error: 'Retained hub UUID/account owner is unavailable; refresh the Cowork picker' });
        }
        if (hookCowork) {
          cloudSnapshot = claudeCoworkHookTracker.bind(sessionId, body.enrollment_id);
          if (!cloudSnapshot) return res.status(400).json({error:'Cowork SDK enrollment unavailable; refresh the picker'});
        }
        if (cloudCowork && !hubCowork && !hookCowork) {
          if (transcript_path_raw || audit_path_raw || session_dir_raw) {
            return res.status(400).json({ error: 'Desktop cloud Cowork uses its native session ID, without a local transcript path' });
          }
          if (desktopCowork) {
            if (!desktopCoworkTracker.canLink(sessionId)) return res.status(409).json({
              error: 'Select a Desktop Cowork session started on this Mac with Chat Watch running in signed-in Chrome.',
            });
            const owner = coworkOwner(sessionId, task);
            if (owner) return res.status(409).json({ error: 'This Cowork session is already tracked.', tracked_by_task_id: owner.id });
            cloudSnapshot = desktopCoworkTracker.snapshot(sessionId);
          } else {
            claudeCloudCoworkTracker.setContentOptin?.(sessionId, appSettingsStore().desktop_cloud_text_optin === true);
            cloudSnapshot = await claudeCloudCoworkTracker.snapshot(sessionId);
          }
          if (cloudSnapshot?.session_id !== sessionId || cloudSnapshot.source_available !== true
            || !cloudSnapshot.native_turn_id || cloudSnapshot.native_state === 'unknown') {
            return res.status(400).json({ error: 'Desktop cloud task is not currently observable. Open it in Claude and try again.' });
          }
        }
        if (transcript_path_raw) {
          transcriptPath =
            provider === 'codex'
              ? assertAllowedCodexTranscriptPath(transcript_path_raw)
              : provider === 'claude'
                ? assertAllowedClaudeTranscriptPath(transcript_path_raw)
                : assertAllowedGeminiTranscriptPath(transcript_path_raw);
        }
        // Entry-point sweep (2026-11-18): archived programs that share a kept program's hooks are refused here, at the
        // link, by what the session's own file says. A session whose file names nothing links as before.
        // Whenever a session id is given, the file its own local hook record names is checked too (the store keeps one
        // record per session and machine, so at most one names a file), beside any path the request gives: a kept file
        // sent with an archived session's id is refused. Both paths are only read here; what is stored is unchanged.
        const sweptHookFile = (ideSource === 'local' && sessionId && (() => {
          const store = provider === 'claude' ? (typeof claudeHookStore === 'undefined' ? null : claudeHookStore)
            : provider === 'codex' ? (typeof codexHookStore === 'undefined' ? null : codexHookStore)
              : provider === 'gemini' ? (typeof geminiHookStore === 'undefined' ? null : geminiHookStore) : null;
          if (!store || typeof store.listSnapshots !== 'function') return '';
          const files = [...new Set(store.listSnapshots().filter(snap => snap && !snap.remote_host && snap.session_id === sessionId
            && typeof snap.transcript_path === 'string' && snap.transcript_path.trim()).map(snap => snap.transcript_path.trim()))];
          if (files.length !== 1) return '';
          try {
            return provider === 'codex' ? assertAllowedCodexTranscriptPath(files[0])
              : provider === 'claude' ? assertAllowedClaudeTranscriptPath(files[0]) : assertAllowedGeminiTranscriptPath(files[0]);
          } catch { return ''; }
        })()) || '';
        const sweptSessionFiles = [...new Set([transcriptPath, sweptHookFile].filter(Boolean))];
        // The old Gemini CLI is not supported (Kaj, 2026-11-21): decided by the resolved file's root (~/.gemini/tmp).
        if (sweptSessionFiles.some(file => require('./lib/gemini_tracker').isLegacyGeminiCliTranscriptPath(file))) {
          return res.status(400).json({ error: 'The old Gemini CLI is no longer supported' });
        }
        if (provider === 'claude' && ideSource === 'local' && (body.surface === 'plugin' || sweptSessionFiles.some(file => {
          let fd;
          try {
            fd = fs.openSync(file, 'r');
            const head = Buffer.alloc(256 * 1024), n = fs.readSync(fd, head, 0, head.length, 0);
            return require('./lib/claude_tracker').extractClaudeSessionMetadata(head.toString('utf8', 0, n)).surface === 'plugin';
          } catch { return false; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
        }))) {
          return res.status(400).json({ error: 'Claude Code in VS Code and Cursor is not tracked' });
        }
        if (provider === 'codex' && ideSource === 'local') {
          const originators = sweptSessionFiles.map(file => String(codexSessionMetaFromTranscriptHead(file).originator || '').trim().toLowerCase());
          if (originators.includes('codex_vscode')) return res.status(400).json({ error: 'The Codex editor plugin is not tracked' });
          if (originators.includes('codex-chrome-extension-sidepanel')) return res.status(400).json({ error: 'ChatGPT for Chrome side panel sessions are not tracked' });
          // ChatGPT Work local is retired (Kaj, 2026-11-29), whatever surface the request names.
          if (!replayChatGptWorkLocal && originators.some(isChatGptWorkOriginator)) return res.status(400).json({ error: WORK_LOCAL_REFUSAL });
        }
        if (provider === 'gemini' && ideSource === 'local') {
          // Each file's kind is read with the conversation its own path names (its brain folder), so another session's
          // id never decides it; the request's id is used only for a path that names no conversation.
          const agy = require('./lib/agy_frontend');
          const agyKinds = sweptSessionFiles.map(file => agy.agyFrontendKindForWatch({ kind: 'ide_agent', provider: 'gemini',
            source: 'local', transcript_path: file, session_id: agy.agyDataRootFromPath(file).conversationId || sessionId }, { surface: '' }));
          if (agyKinds.includes('ide')) return res.status(400).json({ error: 'The Antigravity IDE is not tracked' });
          if (agyKinds.includes('plugin')) return res.status(400).json({ error: 'The Antigravity Cursor plugin is not tracked' });
        }
        if (provider === 'claude_cowork' && !cloudCowork) {
          auditPath = assertAllowedCoworkAuditPath(audit_path_raw || transcript_path_raw);
          if (!fs.existsSync(auditPath)) {
            return res.status(400).json({ error: 'Audit file does not exist' });
          }
        }
        if (provider === 'grok') {
          // The session DIR is the grok binding: a 1.x dir (events.jsonl + summary.json + updates.jsonl) or a
          // 2.0.9 unified-store dir (<grok home>/agent-host/sessions/<uuid>), told apart by shape. Accept an
          // explicit session_dir (picker candidates carry it) or resolve one from the bare session id.
          const resolvedDir = session_dir_raw || resolveGrokSessionDirById(sessionId);
          if (!resolvedDir) {
            return res.status(400).json({ error: 'Grok watch requires session_dir (or a session_id resolvable under the grok sessions root)' });
          }
          grokSessionDir = assertAllowedGrokWatchSessionDir(resolvedDir);
          if (!fs.existsSync(grokSessionDir)) {
            return res.status(400).json({ error: 'Grok session dir does not exist' });
          }
        }
        tracking = {
          kind: 'ide_agent',
          provider,
          source: ideSource,
          host: null,
          projects_root: null,
          state_location:
            body.state_location === 'local'
              ? 'local'
              : body.state_location === 'remote'
                ? 'remote'
                : body.state_location === 'log'
                  ? 'log'
                  : '',
          session_id:
            sessionId ||
            (grokSessionDir
              ? path.basename(grokSessionDir)
              : auditPath
                ? path.basename(path.dirname(auditPath))
                : path.basename(transcriptPath, '.jsonl')),
          transcript_path: transcriptPath,
          audit_path: auditPath,
          session_dir: grokSessionDir,
          title: typeof body.title === 'string' ? body.title : '',
          surface: typeof body.surface === 'string' ? body.surface : '',
          ...(cloudCowork ? {
            execution_mode: 'cloud', surface: 'desktop', state_location: 'local',
            stream_optin: appSettingsStore().desktop_cloud_text_optin === true,
            ...(desktopCowork ? { source_kind: DESKTOP_COWORK_CHROME_SOURCE, title: 'Desktop Cowork', stream_optin: false } : {}),
            ...(hubCowork ? { source_kind: CLAUDE_HUB_SOURCE, cache_owner_sha256: cloudSnapshot.cache_owner_sha256,
              native_source_state: 'unknown', native_state: 'unknown', lifecycle_available: false,
              stream_optin: body.stream_optin === true && appSettingsStore().desktop_cloud_text_optin === true } : {}),
            ...(hookCowork ? {source_kind:COWORK_HOOK_SOURCE, enrollment_id:cloudSnapshot.enrollment_id,
              native_source_state:'unknown', native_state:'unknown', lifecycle_available:false, stream_optin:false,
              tracking_scope:'latest_observed_foreground_turn'} : {}),
            environment_kind: cloudSnapshot.environment_kind || 'anthropic_cloud',
            environment_id: cloudSnapshot.environment_id || '',
          } : {}),
          workspace_path: typeof body.workspace_path === 'string' ? body.workspace_path : '',
          // Persist the picked run's model onto the watch (E-lite Lane M): lifecycleForTask serves
          // `wt.model` when no meta event carries a model — the ONLY channel for agy-app (its hooks
          // carry no modelName) and the fallback for claude desktop/print. normalizeWatchTracking
          // already round-trips this field; the link handler just has to accept it. Empty when absent.
          model: cloudCowork
            ? cloudSnapshot.model || '' : typeof body.model === 'string' ? body.model : '',
          working_folders: Array.isArray(body.working_folders)
            ? body.working_folders.filter((f) => typeof f === 'string' && f.trim())
            : [],
          last_user_preview: typeof body.last_user_preview === 'string' ? body.last_user_preview : '',
          log_path: typeof body.log_path === 'string' ? body.log_path : '',
          log_request_id: typeof body.log_request_id === 'string' ? body.log_request_id : '',
          log_started_at: typeof body.log_started_at === 'string' ? body.log_started_at : '',
          log_done_at: typeof body.log_done_at === 'string' ? body.log_done_at : '',
          linked_at: desktopCowork && typeof options.desktopCoworkNow === 'function'
            ? new Date(options.desktopCoworkNow()).toISOString() : nowIso(),
          last_seen_at: null,
          completion_hint_at: null,
          last_error: null,
        };
        // Explicit per-link consent is also the capture boundary for native plugin question sources.
        // Preserve omission for existing links, and do not apply this to Work, Desktop or CLI.
        if (provider === 'codex' && tracking.surface === 'plugin'
          && typeof body.stream_optin === 'boolean') tracking.stream_optin = body.stream_optin;
        // A link that does not state its own choice takes the Settings default.
        if (require('./lib/claude_ordinary_content').isWatch(tracking))
          tracking.ordinary_content_optin = typeof body.ordinary_content_optin === 'boolean'
            ? body.ordinary_content_optin : appSettingsView().claude_ordinary_content_optin;
        if (chatGptServerLink) Object.assign(tracking, chatGptServerLinkFields(chatGptServerLink.snapshot));
        // ChatGPT Work (Megalist C18): a local, surface-less Codex link whose rollout was written by
        // the ChatGPT app's Work tab gets a hidden stamp — its originator — read once from the file's
        // first line (bounded). The surface stays '' so every existing Work check keeps working; the
        // stamp is what labels the task "ChatGPT Work" and gives it the rollout-read live feed.
        if (provider === 'codex' && ideSource === 'local' && transcriptPath && !tracking.surface) {
          const originator = codexSessionMetaFromTranscriptHead(transcriptPath).originator;
          if (isChatGptWorkOriginator(originator)) tracking.codex_originator = originator;
        }
        // Chrome is qualified from this exact native file, never from a requested originator stamp.
        // A fresh explicit link may discover its surface from the header; an existing blank-surface
        // watch is not implicitly upgraded by attention/re-arm readers.
        if (provider === 'codex') {
          const meta = ideSource === 'local' && transcriptPath ? codexSessionMetaFromTranscriptHead(transcriptPath) : null;
          if (tracking.surface === 'chrome' || meta?.surface === 'chrome') {
            const { isCodexChromeAsyncParentRollout } = require('./lib/codex_async_questions');
            const requested = sessionId;
            const basename = path.basename(transcriptPath, '.jsonl');
            const nativeRoot = fs.realpathSync(path.join(os.homedir(), '.codex', 'sessions'));
            const nativeFile = fs.realpathSync(transcriptPath);
            const matchesRoot = requested === meta?.thread_id || (requested === basename &&
              extractCodexSessionKey(basename) === meta?.thread_id);
            if (!nativeFile.startsWith(nativeRoot + path.sep) || body.source !== 'local' || body.host || body.remote_host || !meta?.chrome_async_native_header ||
              !isCodexChromeAsyncParentRollout(meta) || !matchesRoot ||
              Object.hasOwn(body, 'thread_id') && body.thread_id !== meta.thread_id || tracking.surface && tracking.surface !== 'chrome') {
              return res.status(400).json({ error: 'Chrome watch needs its exact local native parent rollout and root identity' });
            }
            tracking.surface = 'chrome';
            tracking.codex_originator = meta.originator;
            tracking.thread_id = meta.thread_id;
            tracking.session_id = meta.thread_id;
          }
          // A run linked while HELD (its turn already ended; a spawned sub-agent or a near wakeup is
          // still holding — the picker offers such rows) is watched from that turn's own start. A
          // link-time anchor would wait for a completion that already happened and leave the task
          // Working after the child ends (R1 Q5, 2026-10-10). From the turn start, the existing
          // transcript done and its sub-agent/heartbeat holds release it at the real end.
          if (ideSource === 'local' && transcriptPath && tracking.surface !== 'chrome') {
            const heldRun = { session_id: tracking.session_id || sessionId, transcript_path: transcriptPath };
            const held = codexHookStore.hasOpenSubagentWork(heldRun, { display: true }) || codexHookStore.hasPendingHeartbeat(heldRun);
            if (held) {
              let raw = '';
              try { raw = fs.readFileSync(assertAllowedCodexTranscriptPath(transcriptPath), 'utf8'); } catch { raw = ''; }
              const turn = codexLatestTurnBounds(raw);
              const linkedMs = Date.parse(tracking.linked_at || '') || 0;
              if (turn.started_ms && turn.completed_ms && turn.completed_ms <= linkedMs) {
                const from = tracking.linked_at;
                tracking.linked_at = new Date(turn.started_ms).toISOString();
                tracking.codex_held_link_anchor = { linked_at: from, turn_started_at: tracking.linked_at, turn_completed_at: new Date(turn.completed_ms).toISOString() };
              }
            }
          }
        }
      } else {
        const provider = body.provider;
        if (provider !== 'chatgpt' && provider !== 'claude') {
          return res.status(400).json({ error: 'provider must be "chatgpt" or "claude"' });
        }
        tracking = defaultNotificationTracking(provider);
        const latest = await getLatestNotificationRecId();
        tracking.since_rec_id = latest.maxRecId;
        tracking.last_seen_rec_id = latest.maxRecId;
        tracking.last_error = latest.error || null;
      }
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    if (tracking.kind === 'browser_chat') {
      const snapshot = browserChatStore.findSnapshot(tracking.provider, tracking.conversation_id, tracking.tab_id);
      // A first/unchanged idle page is a valid explicit association, not a completed generation.
      // Complete immediately only when the extension supplied a real terminal edge. The common
      // link path below installs and stamps the binding first, so even an already-finished
      // generation retains completed_watch_tracking for Full Thread backfill and follow-up re-arm.
      completeBrowserChatAfterLink = Boolean(
        snapshot &&
        !snapshot.generating &&
        (snapshot.completion_signal || snapshot.failure_signal) &&
        shouldCompleteBrowserChatWatch(tracking, snapshot, {
          deepResearchInFlight: browserChatStore.isDeepResearchInFlight(
            tracking.provider,
            tracking.conversation_id
          ),
          drBaselineTurn: browserChatStore.deepResearchBaselineTurn(
            tracking.provider,
            tracking.conversation_id
          ),
        })
      );
      // Streaming can finish before the user links the task. Preserve the explicit opt-in on the
      // new binding so the already-retained current message is eligible for immediate feed backfill.
      if (browserChatStore.latestStreamBody(tracking.provider, tracking.conversation_id)) {
        tracking.stream_optin = true;
      }
    }
    // A picker reply can precede the native title by milliseconds. Recheck only an EMPTY local
    // Claude link, once, against its validated file and exact native session. This synchronous
    // existing reader does not start ongoing title tracking or borrow an SSH host's local file.
    if (tracking.kind === 'ide_agent' && tracking.provider === 'claude' && tracking.source === 'local'
      && !tracking.host && !body.host && !body.remote_host && !tracking.title.trim()
      && tracking.transcript_path && path.basename(tracking.transcript_path, '.jsonl') === tracking.session_id) {
      const nativeTitle = claudeTitleForTranscript(tracking.transcript_path, undefined, tracking.session_id);
      if (typeof nativeTitle === 'string' && nativeTitle.trim()) tracking.title = nativeTitle.trim();
    }
    if (localClaudeTitleTarget && !localClaudeTitleTarget()) {
      return res.status(409).json({ error: 'Task binding changed during native Claude title lookup' });
    }
    if (pendingWatchLinkOwners.get(task) !== linkOwner) {
      return res.status(409).json({ error: 'Native watch lookup superseded by a newer request' });
    }
    if (processLinkTarget && !processLinkTarget()) {
      return res.status(409).json({ error: 'Task binding changed during native process lookup' });
    }
    autoContext.cancel(task, true);
    // Tracking a new agent puts the task back to work: drop its deep flag and any hold.
    if (!task.watch_finished?.needs_input) task.deep = false;
    task.on_hold_since = null;
    applyTaskStatusChange(task, 'waiting');
    revokeContextWatch(task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking,task);
    task.watch_tracking = tracking;
    delete task.archived_watch_tracking;
    task.cursor_tracking = tracking.kind === 'cursor' ? tracking : null;
    // Persist the linked chat's title + provider at the task level so the title
    // section survives the done badge (watch_tracking gets nulled on completion).
    let linkedTitle = typeof tracking.title === 'string' ? tracking.title.trim() : '';
    // Auto-populate the meta sections the watcher can fill (overwriting what was there):
    // provider always, the chat/page title when the watcher has one, and the location. The
    // user's own bold title (manual_title) is left untouched.
    if (linkedTitle) {
      task.title = linkedTitle;
      task.chat_title = linkedTitle;
    }
    // agy-app: a title present at link stays the picker's snapshot above; the app's own summaries title is followed
    // from here on (lib/agy_plugin_title.js), so a conversation the app titles just after the link gets its header.
    noteAgyAppTitleLink(task, tracking, linkedTitle);
    noteAgyCliTitleLink(task, tracking);
    noteCodexTitleLink(task, tracking);
    noteClaudeTitleLink(task, tracking);
    // Reset the LIVE auto-name (Lane 5) whenever a task is (re-)linked: chat_title is being re-seeded
    // above, so a live title carried over from a PREVIOUSLY-linked conversation would be stale. The
    // first snapshot of the newly-linked conversation refills it (applyBrowserChatLiveTitle); until
    // then the header falls back to the fresh chat_title seed.
    task.live_chat_title = '';
    task.title_provider = watchTrackingProviderLabel(tracking);
    task.provider_kind = watchTrackingProviderKind(tracking);
    task.surface_kind = watchTrackingSurfaceKind(tracking);
    const linkedLocation = watchTrackingLocationLabel(
      tracking,
      // The same roots the process picker filtered by, so "in a workspace" means one thing.
      tracking.kind === 'process' ? getProcessListWorkspaceRoots(project, source) : []
    );
    if (linkedLocation) {
      task.manual_location = linkedLocation;
      task.location_kind = tracking.kind === 'browser_chat' ? 'browser' : 'folder';
    }
    if (
      tracking.kind === 'ide_agent' &&
      (tracking.provider === 'gemini' || tracking.provider === 'gemini_cli')
    ) {
      await completeGeminiPermissionWatchIfPending(task, geminiHookApplyOptions());
    }
    if (isBrowserDesign(tracking)) {
      applyBrowserDesignSnapshot(task, browserChatStore.findSnapshot('claude', tracking.conversation_id, tracking.tab_id), applyTaskStatusChange);
      applyBrowserNativeTitle(task, browserChatStore.findSnapshot('claude', tracking.conversation_id, tracking.tab_id));
    } else if (isBrowserCode(tracking)) {
      applyBrowserCodeSnapshot(task, browserChatStore.findSnapshot('claude', tracking.conversation_id, tracking.tab_id), applyTaskStatusChange);
      applyBrowserNativeTitle(task, browserChatStore.findSnapshot('claude', tracking.conversation_id, tracking.tab_id));
    } else if (isBrowserCowork(tracking)) {
      applyBrowserCoworkSnapshot(task, browserChatStore.findSnapshot('claude', tracking.conversation_id), applyTaskStatusChange);
      applyBrowserNativeTitle(task, browserChatStore.findSnapshot('claude', tracking.conversation_id, tracking.tab_id));
    } else if (isClaudeCoworkHookTracking(tracking)) {
      applyClaudeCoworkHookSnapshot(task, claudeCoworkHookTracker.snapshot({...tracking,task_id:String(task.id)}), applyTaskStatusChange);
    } else if (isClaudeHubTracking(tracking)) {
      applyClaudeHubSnapshot(task, { ...tracking, source_available: true });
    } else if (isDesktopCoworkChromeWatch(tracking)) {
      applyClaudeCloudCoworkSnapshot(task, desktopCoworkTracker.snapshot(tracking.session_id),
        applyTaskStatusChange, options.desktopCoworkNow?.());
      recordDesktopCoworkInput(task);
    } else if (isClaudeCloudCoworkTracking(tracking)) {
      claudeCloudCoworkTracker.setContentOptin?.(tracking.session_id, appSettingsStore().desktop_cloud_text_optin === true);
      applyClaudeCloudCoworkSnapshot(task, await claudeCloudCoworkTracker.snapshot(tracking.session_id), applyTaskStatusChange);
    } else if (chatGptServerLink && isChatGptServerTracking(tracking)) {
      applyChatGptServerSnapshot(task, chatGptServerLink.snapshot, applyTaskStatusChange);
    } else if (completeBrowserChatAfterLink) {
      completeWatchTask(task);
    }
    storage.save();
    // An empty text box gets its first TODO from this link's first usable evidence.
    autoTodo.onLinked(task);
    res.json(task);
  });

  app.get('/api/browser-chats/config', (req, res) => {
    const host = req.get('host') || `${HOST}:${port}`;
    res.json({
      token: browserChatStore.getToken(),
      apiBase: `http://${host}`,
    });
  });

  // ── DEV-ONLY extension hot-reload signal ────────────────────────────────────
  // Lets an agent reload the chat-watch extension after editing its files without a manual
  // chrome://extensions click. The extension (behind its `taskAppChatWatchDevReload` flag, off by
  // default) polls `reload-token`; when the value changes it reloads itself + its provider tabs.
  // Bump the token via POST `reload` (see scripts/dev/reload-extension.js). Seeded from boot time so
  // a server restart produces exactly one harmless reload on any listening extension.
  let extReloadToken = `${Date.now()}.0`;
  let extReloadSeq = 0;

  app.get('/api/browser-chats/reload-token', (req, res) => {
    res.json({ token: extReloadToken });
  });

  app.post('/api/browser-chats/reload', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    extReloadToken = `${Date.now()}.${++extReloadSeq}`;
    res.json({ ok: true, token: extReloadToken });
  });

  // ── DEV-ONLY terminal-settable extension flags ──────────────────────────────
  // Lets an agent flip the chat-watch extension's chrome.storage flags from the terminal instead of
  // typing them into the service-worker console by hand (scripts/dev/set-flags.js). Same "server holds
  // desired state, extension polls and applies" shape as the reload-token above, with a drive-style
  // applied-report so the caller can confirm the extension really took the change. A restart drops
  // the desired state and reports; only the sequence watermark persists, since the extension keeps
  // its last-applied sequence across both server and extension restarts.
  //
  // WHY dev-only + the privacy stance: one of the six whitelisted flags is `taskAppChatWatchStreamBody`,
  // which is a PRIVACY opt-in (it lets the extension forward assistant text for the live feed). A
  // terminal path to it exists only for DEV self-serve live testing. The extension's whole poll is gated
  // behind its `taskAppChatWatchDevReload` flag (off by default), so a SHIPPING build never asks this
  // endpoint for pending flags and never phones home — these routes are just as inert as /drive and
  // /reload on a normal user's machine. The server also hard-whitelists the six keys and rejects any
  // non-boolean value, and the extension re-checks the SAME whitelist before writing storage, so this
  // path can never scribble an arbitrary storage key even if the payload is malformed.
  const EXT_FLAGS_WHITELIST = new Set([
    'taskAppChatWatchDriver',
    'taskAppChatWatchDevReload',
    'taskAppChatWatchDevOnly',
    'taskAppChatWatchDebug',
    'taskAppChatWatchStreamSignals',
    'taskAppChatWatchStreamBody',
    'taskAppChatWatchSendPromptPreviews',
  ]);
  let extFlagsState = null;          // { seq, flags, enqueued_at } — the desired flags, or null if unset
  // Start above legacy small counters. The durable watermark also handles rapid restarts and clock
  // rollback without making the unchanged extension ignore new commands as already applied.
  let extFlagsSeq = Date.now();
  const extFlagsSeqPath = path.join(storage.DATA_DIR, 'browser-chat-flags-seq.json');
  const extFlagsReports = new Map(); // seq -> applied report from the extension
  let extFlagsLastReport = null;     // most recent applied report (for `set-flags.js --get`)
  // PRIVATE recording route (scripts/dev/set-route.js): during a popup-started dev recording, or in plain
  // DevOnly/DevReload flag state with no recording, the private build sends observation data to dev 47823
  // or the installed board 47824, and keeps polling dev for control either way. A route command rides the
  // same seq / pending / applied path as the flags. The extension cannot see a capture armed here, so this
  // server refuses a switch while one is (at the push and again at delivery): one capture's data never
  // splits between the two boards.
  const EXT_ROUTE_BASES = Object.freeze({ dev: 'http://127.0.0.1:47823', stable: 'http://127.0.0.1:47824' });
  let extRouteLastReport = null;     // most recent applied report that names the extension's route
  const browserChatRecorderBound = typeof options.browserChatRecorderBound === 'function'
    ? options.browserChatRecorderBound : () => !!productionRecordingObserver;
  function devCaptureArmState() {
    const reasons = [];
    try { if (claudeWebCaptureLog.status().armed) reasons.push('native_source_log_armed'); }
    catch (_) { reasons.push('native_source_log_unknown'); }
    if (browserChatRecorderBound()) reasons.push('recorder_bound');
    return { armed: reasons.length > 0, reasons };
  }
  // Only the route facts the extension may state, each re-validated; anything else is dropped. `mode` names
  // whose rules apply (a popup recording's or flag-only); `settings` which five user settings are in force:
  // the dev values on dev; on stable the recording backup's, or the shipping defaults (flag-only, and a
  // recording whose backup was taken in dev routing, so holds no user settings), or `modified` when the five
  // in force are not what the switch put in force (Chat Watch 0.9.28); none while held.
  // A report without them (Chat Watch 0.9.25) keeps its route.
  const EXT_ROUTE_SETTINGS = Object.freeze({ recording: Object.freeze(['recording_backup', 'shipping_defaults', 'modified']),
    flags: Object.freeze(['shipping_defaults', 'modified']) });
  function extensionRouteReportFields(body) {
    const out = {}, route = body.route;
    const mode = route?.mode, settings = route?.settings;
    const modeValid = mode === undefined || Object.prototype.hasOwnProperty.call(EXT_ROUTE_SETTINGS, mode);
    const settingsValid = settings === undefined || mode !== undefined && modeValid && (route.target === 'dev' ? settings === 'dev'
      : route.target === 'stable' ? EXT_ROUTE_SETTINGS[mode].includes(settings) : settings === null);
    if (route && typeof route === 'object' && !Array.isArray(route) && route.control_api_base === EXT_ROUTE_BASES.dev
      && (Object.prototype.hasOwnProperty.call(EXT_ROUTE_BASES, route.target)
        ? route.api_base === EXT_ROUTE_BASES[route.target] : route.target === 'none' && route.api_base === null)
      && modeValid && settingsValid) {
      out.route = { target: route.target, api_base: route.api_base, control_api_base: route.control_api_base,
        ...(mode === undefined ? {} : { mode }), ...(settings === undefined ? {} : { settings }) };
    }
    if (typeof body.route_refused === 'string' && /^[a-z_]{1,64}$/.test(body.route_refused)) out.route_refused = body.route_refused;
    if (Array.isArray(body.held_while_stable)) {
      const held = [...new Set(body.held_while_stable.filter(key => EXT_FLAGS_WHITELIST.has(key)))];
      if (held.length) out.held_while_stable = held;
    }
    if (typeof body.data_credentials === 'boolean') out.data_credentials = body.data_credentials;
    return out;
  }

  function nextExtensionFlagsSeq() {
    let savedSeq = 0;
    try {
      savedSeq = JSON.parse(fs.readFileSync(extFlagsSeqPath, 'utf8'));
      if (!Number.isSafeInteger(savedSeq) || savedSeq < 0) {
        throw new Error('invalid saved extension flag sequence');
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const seq = Math.max(extFlagsSeq, savedSeq) + 1;
    if (!Number.isSafeInteger(seq) || seq <= 0) throw new Error('extension flag sequence exhausted');
    const temporary = `${extFlagsSeqPath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(extFlagsSeqPath), { recursive: true });
      fs.writeFileSync(temporary, `${seq}\n`, { mode: 0o600 });
      fs.renameSync(temporary, extFlagsSeqPath);
    } finally {
      try { fs.unlinkSync(temporary); } catch (_) { /* renamed or never created */ }
    }
    // Publish only after persistence succeeds. A failed write neither accepts new flags nor reuses
    // an acknowledged sequence after restart. There is no persisted privacy-setting payload.
    extFlagsSeq = seq;
    return seq;
  }

  // Terminal caller sets the desired flags (token-authed). Body: { flags: { <whitelisted key>: bool } }.
  app.post('/api/browser-chats/flags', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    const flags = req.body && req.body.flags;
    if (!flags || typeof flags !== 'object' || Array.isArray(flags)) {
      return res.status(400).json({ error: 'flags object is required' });
    }
    const keys = Object.keys(flags);
    if (keys.length === 0) {
      return res.status(400).json({ error: 'flags object must not be empty' });
    }
    for (const key of keys) {
      if (!EXT_FLAGS_WHITELIST.has(key)) {
        return res.status(400).json({ error: `unknown flag "${key}" — allowed: ${[...EXT_FLAGS_WHITELIST].join(', ')}` });
      }
      if (typeof flags[key] !== 'boolean') {
        return res.status(400).json({ error: `flag "${key}" must be a boolean (got ${typeof flags[key]})` });
      }
    }
    try {
      nextExtensionFlagsSeq();
    } catch (err) {
      return res.status(500).json({ error: `Could not allocate extension flag sequence: ${err.message}` });
    }
    extFlagsState = { seq: extFlagsSeq, flags: { ...flags }, enqueued_at: new Date().toISOString() };
    res.json({ ok: true, seq: extFlagsSeq, flags: extFlagsState.flags });
  });

  // Terminal caller sets the route (token-authed). Body: exactly { target: 'dev' | 'stable' }. Pushed to dev
  // only; refused while dev has an armed capture or a recorder-bound trace.
  app.post('/api/browser-chats/route', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1
      || typeof body.target !== 'string' || !Object.prototype.hasOwnProperty.call(EXT_ROUTE_BASES, body.target)) {
      return res.status(400).json({ error: 'body must be exactly { "target": "dev" | "stable" }' });
    }
    if (isStableInstance({ localPort: port })) {
      return res.status(409).json({ error: 'route switches are pushed to dev 127.0.0.1:47823 only' });
    }
    const capture = devCaptureArmState();
    if (capture.armed) {
      return res.status(409).json({ error: 'dev has an armed capture; stop it (or restart dev without the recorder) first',
        capture: capture.reasons });
    }
    try {
      nextExtensionFlagsSeq();
    } catch (err) {
      return res.status(500).json({ error: `Could not allocate extension flag sequence: ${err.message}` });
    }
    const route = { target: body.target, api_base: EXT_ROUTE_BASES[body.target] };
    extFlagsState = { seq: extFlagsSeq, flags: {}, route, enqueued_at: new Date().toISOString() };
    res.json({ ok: true, seq: extFlagsSeq, route });
  });

  // Extension polls for a newer desired-flags payload (token-authed). Returns { seq, flags } when the
  // stored seq is newer than ?since=<seq>, else {} (nothing pending). The extension only polls this
  // while its dev-reload flag is on, so shipping builds never hit it.
  app.get('/api/browser-chats/flags/pending', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    const since = Number(req.query.since) || 0;
    if (!extFlagsState || extFlagsState.seq <= since) return res.json({});
    if (extFlagsState.route) {
      // Re-checked at delivery: a capture armed after the push keeps the route where it is, and the
      // refusal stands as this sequence's report instead of applying later by surprise.
      const capture = devCaptureArmState();
      if (capture.armed) {
        extFlagsReports.set(extFlagsState.seq, { seq: extFlagsState.seq, applied: {}, route_refused: 'dev_capture_armed',
          refused_by: 'server', capture: capture.reasons, extension_version: '', reported_at: new Date().toISOString() });
        extFlagsState = null;
        return res.json({});
      }
      return res.json({ seq: extFlagsState.seq, flags: {}, route: { ...extFlagsState.route } });
    }
    res.json({ seq: extFlagsState.seq, flags: extFlagsState.flags });
  });

  // Extension reports which flags it actually applied (token-authed), mirroring /drive/result. Body:
  // { seq, applied: { <key>: bool }, extension_version }. Lets the terminal caller confirm the change
  // landed in the real extension rather than just trusting the desired-state write.
  app.post('/api/browser-chats/flags/applied', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    const body = req.body || {};
    const seq = Number(body.seq);
    if (!Number.isInteger(seq) || seq <= 0) {
      return res.status(400).json({ error: 'seq (positive integer) is required' });
    }
    const report = {
      seq,
      applied: (body.applied && typeof body.applied === 'object' && !Array.isArray(body.applied)) ? body.applied : {},
      extension_version: typeof body.extension_version === 'string' ? body.extension_version : '',
      reported_at: new Date().toISOString(),
      ...extensionRouteReportFields(body),
    };
    extFlagsReports.set(seq, report);
    extFlagsLastReport = report;
    if (report.route) extRouteLastReport = report;
    res.json({ ok: true });
  });

  // Terminal caller polls for the applied-report (token-authed). With ?seq=<n> it reports whether that
  // specific push was applied yet ({ pending:true } until the extension reports it); without a seq it
  // returns the most recent applied report ({ result } — the `--get` path), or { result:null } if none,
  // and the most recent report naming the extension's route ({ route_result }, `set-route.js --get`).
  app.get('/api/browser-chats/flags/applied', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    if (req.query.seq != null && req.query.seq !== '') {
      const seq = Number(req.query.seq);
      const report = extFlagsReports.get(seq);
      if (!report) return res.json({ pending: true });
      return res.json({ pending: false, result: report });
    }
    res.json({ result: extFlagsLastReport, route_result: extRouteLastReport });
  });

  app.get('/api/browser-chats', (req, res) => {
    const provider = req.query.provider;
    if (provider != null && provider !== '' && !['chatgpt', 'claude', 'gemini', 'grok'].includes(String(provider))) {
      return res.status(400).json({ error: 'provider must be chatgpt, claude, gemini, or grok' });
    }
    if (provider === 'grok') return res.status(400).json({ error: GROK_BROWSER_REFUSAL });
    // The browser picker never lists a claude.ai/code page or a grok.com chat (archived 2026-11-18).
    const items = browserChatStore.listByProvider(provider || null)
      .filter(item => !isRemovedClaudeCodeCloudWatch({ ...item, kind: 'browser_chat' }) && item.provider !== 'grok')
      .filter(item => {
        const worker = browserCoworkWorker(item);
        if (!worker) return true;
        if (coworkOwner(worker, null, true)) return false;
        return !desktopCoworkTracker.hasCurrentOrigin(worker) || !!coworkOwner(worker);
      });
    res.json({ items });
  });

  app.post('/api/browser-chats/native-source-log/arm', (req, res) => {
    if (!browserChatStore.verifyToken(req)) return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    try { return res.json({ ok: true, arm: claudeWebCaptureLog.arm(req.body || {}) }); }
    catch (error) { return res.status(400).json({ error: error.message }); }
  });
  app.get('/api/browser-chats/native-source-log/pending', (req, res) => {
    if (!browserChatStore.verifyToken(req)) return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    try { return res.json(claudeWebCaptureLog.pendingStatus({ capture_id: String(req.query.capture_id || '') })); }
    catch (error) { return res.status(400).json({ error: error.message }); }
  });
  app.get('/api/browser-chats/native-source-log', (req, res) => {
    if (!browserChatStore.verifyToken(req)) return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    try { return res.json(claudeWebCaptureLog.read({ surface: String(req.query.surface || ''), conversation_id: String(req.query.conversation_id || '') })); }
    catch (error) { return res.status(400).json({ error: error.message }); }
  });
  app.post('/api/browser-chats/native-source-log/stop', (req, res) => {
    if (!browserChatStore.verifyToken(req)) return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    try { return res.json(claudeWebCaptureLog.stop(req.body || {})); }
    catch (error) { return res.status(400).json({ error: error.message }); }
  });

  app.post('/api/browser-chats/claude-tools', (req, res) => {
    if (!browserChatStore.verifyToken(req)) return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    const result = browserChatStore.ingestClaudeTools(req.body || {});
    if (!result.ok) return res.status(400).json({ error: result.error });
    if (req.body.stream_optin === true && markBrowserChatStreamOptin(() => storage.getState(), 'claude', req.body.conversation_id) > 0) storage.save();
    res.json({ ok: true });
  });

  app.post('/api/browser-chats/chatgpt-history',(req,res)=>{
    if(!browserChatStore.verifyToken(req))return res.status(401).json({error:'Invalid or missing browser chat token'});
    const body=req.body||{},result=browserChatStore.ingestChatGptHistory(body);
    // Each history response Orchestra consumed, admitted or not, with the turn it completed: the completion log a lane
    // capture records and its recording replays (lib/browser_chat.js recordChatgptCompletion). Ids and flags only.
    const logHistory=(completed,count)=>{if(body.event_kind==='history_response')browserChatStore.recordChatgptCompletion({route:'history',conversation_id:body.conversation_id,
      tab_id:body.tab_id,event_kind:body.event_kind,admitted:result.ok===true,refusal:result.ok?'':result.error,native_final_qualified:body.native_final_qualified,
      deep_research_hold:body.deep_research_hold,native_turn_exchange_id:body.native_turn_exchange_id,native_working_turn_id:body.native_working_turn_id,
      native_user_message_id:body.native_user_message_id,native_message_id:body.native_message_id,completed_turn_id:completed,watches_completed:count});};
    if(!result.ok){logHistory('',0);return res.status(400).json({error:result.error});}
    let dirty=false;
    // An admitted history response required the body opt-in: the watch serves it under that opt-in (as Gemini's below), also
    // when no stream body ever arrived (chatgpt.com 2026-11: the reply continues off the page's own POST).
    if(body.event_kind==='history_response'&&markBrowserChatStreamOptin(()=>storage.getState(),'chatgpt',body.conversation_id)>0)dirty=true;
    // R1: the page's own record states the current native turn's final: that turn is done, also where the DOM states no message
    // ids to complete it from; research evidence about that turn keeps it held instead (the store's own composition, which the
    // replay applies too: lib/browser_chat.js completeFromChatgptRecord).
    const nativeDone=browserChatStore.completeFromChatgptRecord(body);
    const completed=nativeDone?applyBrowserChatCompletion(()=>storage.getState(),task=>completeWatchTask(task),'chatgpt',nativeDone.conversation_id):0;
    if(completed>0)dirty=true;
    logHistory(nativeDone?nativeDone.turn_id:'',completed);
    const marked=!!nativeDone;
    for(const project of storage.getState().projects||[])for(const task of project.tasks||[])if(applyChatGptHistoryTitle(task,browserChatStore))dirty=true;
    if(dirty)storage.save();res.json({ok:true,...(marked?{chatgpt_native_turn_done:true}:{})});
  });

  app.post('/api/browser-chats/grok-history',(req,res)=>{
    if(!browserChatStore.verifyToken(req))return res.status(401).json({error:'Invalid or missing browser chat token'});
    const result=browserChatStore.ingestGrokHistory(req.body||{});
    if(!result.ok)return res.status(400).json({error:result.error});
    res.json({ok:true});
  });

  // claude.ai /chat, never upgraded: Chat Watch's read of the conversation's own chat tree (lib/browser_claude_chat_tree.js). An admitted
  // read required the body opt-in: the watch serves it under that opt-in, as the Gemini and ChatGPT history reads do. An accepted read
  // whose newest turn is a watch's own turn checks that watch's Stop, or stands in for it (lib/browser_claude_chat_tree_terminal.js).
  // Every answer, an admission or a refusal, states that this server takes a reply's tool calls (claude_chat_tree_tools): a server older
  // than Chat Watch 0.9.62 states none and refuses a packet that states one, so the worker then sends the read without them
  // (extensions/chat-watch/background.js postClaudeChatTree).
  app.post('/api/browser-chats/claude-chat-tree', (req, res) => {
    if (!browserChatStore.verifyToken(req)) return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    const body = req.body || {}, result = browserChatStore.ingestClaudeChatTree(body);
    if (!result.ok) return res.status(400).json({ error: result.error, claude_chat_tree_tools: true });
    if (body.event_kind === 'tree_read' && !result.stale) {
      let save = markBrowserChatStreamOptin(() => storage.getState(), 'claude', body.conversation_id) > 0;
      const packet = require('./extensions/chat-watch/claude-chat-tree-signals').normalizePacket(body, { requireTab: true });
      const decisions = claudeChatTreeTerminal.applyChatTreeTerminal(() => storage.getState(), packet, { cancelWatchTask });
      if (Object.values(decisions).some(n => n > 0)) save = true;
      if (save) storage.save();
    }
    res.json({ ok: true, claude_chat_tree_tools: true });
  });

  app.post('/api/browser-chats/gemini-history',(req,res)=>{
    if(!browserChatStore.verifyToken(req))return res.status(401).json({error:'Invalid or missing browser chat token'});
    const result=browserChatStore.ingestGeminiHistory(req.body||{});
    if(!result.ok)return res.status(400).json({error:result.error});
    if(req.body.event_kind==='history_response' && markBrowserChatStreamOptin(()=>storage.getState(),'gemini',req.body.conversation_id)>0)storage.save();
    res.json({ok:true});
  });

  // The browser's paired Gemini usage read is metadata only and cannot update the watch or body consent.
  app.post('/api/browser-chats/gemini-limits', (req, res) => {
    if (!browserChatStore.verifyToken(req)) return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    if (!isLoopbackClient(req)) return res.status(403).json({ error: 'Gemini browser usage is local only' });
    const result = browserChatStore.ingestGeminiLimits(req.body, req.get('origin'));
    if (!result.ok) return res.status(400).json({ error: result.error });
    res.json({ ok: true });
  });

  app.post('/api/browser-chats/claude-limits', (req, res) => {
    if (!browserChatStore.verifyToken(req)) return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    const result = browserChatStore.ingestClaudeLimits(req.body || {});
    if (!result.ok) return res.status(400).json({ error: result.error });
    // Native metadata never grants body consent or changes lifecycle.
    res.json({ ok: true });
  });

  app.post('/api/browser-chats/code-usage', (req, res) => {
    if (!browserChatStore.verifyToken(req)) return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    const result = browserChatStore.ingestCodeUsage(req.body || {});
    if (!result.ok) return res.status(400).json({ error: result.error });
    claudeWebCaptureLog.append('code', [req.body.session_id], req.body || {});
    res.json({ ok: true });
  });

  app.post('/api/browser-chats/code-events', (req, res) => {
    if (!browserChatStore.verifyToken(req)) return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    const result = browserChatStore.ingestCodeEvents(req.body || {});
    // The generation of the session's stored bodies, refused or not: the worker tells the page to disclose its
    // whole content window again when it changed (lib/browser_code.js contentGeneration).
    const generation = typeof result.content_generation === 'string' ? { content_generation: result.content_generation } : {};
    if (!result.ok) return res.status(400).json({ error: result.error, ...generation });
    // A worker's retry of the observation already ingested is acknowledged, but recorded only once:
    // a capture reads one row per native observation, in sequence.
    if (!result.duplicate) claudeWebCaptureLog.append('code', [result.snapshot.conversation_id], req.body || {});
    let dirty = false;
    // Opt-in content is retained beside the structural history: record the explicit opt-in on the
    // linked bindings so the live feed serves this Code session above tier 0 (the fact stream-body
    // records). Checked on every post, not only on new records, so a task linked after the content
    // first arrived is marked as soon as it exists.
    if (browserChatStore.codeHasContent(result.snapshot.conversation_id)
      && markBrowserChatStreamOptin(() => storage.getState(), 'claude', result.snapshot.conversation_id) > 0) dirty = true;
    for (const project of storage.getState().projects || []) for (const task of project.tasks || []) {
      if (applyBrowserCodeSnapshot(task, result.snapshot, applyTaskStatusChange)) dirty = true;
      if (applyBrowserNativeTitle(task, result.snapshot)) dirty = true;
    }
    if (dirty) storage.save();
    res.json({ ok: true, ...generation });
  });

  // Historical metadata only: this endpoint never links a watch, updates task
  // state, enables body streaming or publishes lifecycle/ring events.
  app.post('/api/browser-chats/cowork-child-permissions', (req, res) => {
    if (!browserChatStore.verifyToken(req)) return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    const result = browserChatStore.ingestCoworkChildPermissions(req.body || {});
    if (!result.ok) return res.status(400).json({ error: result.error });
    res.json({ ok: true });
  });


// Root adds this only beside the existing token-guarded Cowork child-permissions route.
// No whole server overwrite. Existing ordinary Cowork opt-in batch must precede this in worker queue.
app.post('/api/browser-chats/cowork-child-permission-body',(req,res)=>{
  if(!browserChatStore.verifyToken(req))return res.status(401).json({error:'Invalid or missing browser chat token'});
  const result=browserChatStore.ingestCoworkChildPermissionBodies(req.body||{});
  res.status(result.ok?200:400).json(result);
});

  // Metadata-only dated worker quota; no task, stream or lifecycle mutation.
  app.post('/api/browser-chats/cowork-query-limits', (req,res)=>{
    if(!browserChatStore.verifyToken(req))return res.status(401).json({error:'Invalid or missing browser chat token'});
    const result=browserChatStore.ingestCoworkQueryLimits(req.body||{});
    if(!result.ok)return res.status(400).json({error:result.error||'Unavailable native Cowork quota'});
    res.json({ok:true});
  });

  app.post('/api/browser-chats/cowork-events', (req, res) => {
    if (!browserChatStore.verifyToken(req)) return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    const result = browserChatStore.ingestCoworkEvents(req.body || {});
    // Rejected evidence from the owned tab still invalidates its capture. An empty
    // accepted-identity list prevents rejected rows from being recorded or binding.
    claudeWebCaptureLog.append('cowork', result.ok ? [result.snapshot.conversation_id] : [], req.body || {});
    if (!result.ok) return res.status(400).json({ error: result.error });
    let dirty = false;
    // A /chat page bound to its workspace session (merged transport): that chat's watches follow the session.
    const desktopWorker = desktopCoworkTracker.workerForConversation?.(result.snapshot.chat_conversation_id);
    const desktopOwnsChat = desktopWorker === result.snapshot.conversation_id && coworkOwner(desktopWorker, null, true);
    if (!desktopOwnsChat && rebindBrowserChatToWorkspace(() => storage.getState(), result.snapshot) > 0) dirty = true;
    if (req.body.stream_optin === true && browserChatStore.coworkHasContent?.(result.snapshot.conversation_id) && markBrowserChatStreamOptin(() => storage.getState(), 'claude', result.snapshot.conversation_id) > 0) dirty = true;
    for (const project of storage.getState().projects || []) {
      for (const task of project.tasks || []) {
        if (req.body.stream_optin === false) for (const binding of [task.watch_tracking, task.paused_watch_tracking, task.completed_watch_tracking]) {
          if (binding?.kind === 'browser_chat' && binding.provider === 'claude' && binding.conversation_id === result.snapshot.conversation_id && binding.stream_optin) { binding.stream_optin = false; dirty = true; }
        }
        if (applyBrowserCoworkSnapshot(task, result.snapshot, applyTaskStatusChange)) dirty = true;
        if (applyBrowserNativeTitle(task, result.snapshot)) dirty = true;
      }
    }
    if (dirty) storage.save();
    // `history_reset`: the store found this bound /chat page's history post unjoined (lib/browser_cowork.js boundTops), or holds
    // none of the session's history from its first record (a restarted server: lib/browser_chat.js ingestCoworkEvents), so
    // the page restates its whole history (extensions/chat-watch/cowork-chat-main.js, told by the worker and the relay).
    // `observation_hold`: whether the session's row, as the live feed serves it, still holds outstanding work (its turn or a
    // sub-agent in flight, a background job running, a one-shot wake pending; lib/browser_cowork_observation_hold.js): while it
    // does, a bound page states its reads and the extension worker keeps its hidden tab watched, so it keeps its cadence. It is the
    // row's own work as its records state it, never the frozen-tab rule's Unknown; while the store holds none of the session's
    // readable records (a restarted server), or only a read that does not reach the session's first record (`history_partial`: a
    // restarted server's first post a read of new records, until the page's whole read), it cannot be read, and the answer states no
    // word, so the page keeps its last one.
    const observationHold = coworkObservationHold({ snapshot: result.snapshot, tasks: (storage.getState().projects || []).flatMap(project => project.tasks || []),
      watchFor: liveFeedWatchBinding, census: liveFeedTailAdapters.find(adapter => typeof adapter?.coworkBrowserBackground === 'function') || null,
      historyPartial: result.history_partial === true });
    const stated = typeof observationHold === 'boolean';
    // The store reads a bound page's silence only once an answer told it to state its reads (lib/browser_chat.js noteCoworkHoldAnswer):
    // each word the relay hands the page is noted, a withdrawal's excepted (the relay hands that one none).
    if (stated && req.body.chat_binding_withdrawn !== true) browserChatStore.noteCoworkHoldAnswer({ tab_id: req.body.tab_id, session_id: result.snapshot.conversation_id, hold: observationHold });
    res.json({ ok: true, native_state: result.snapshot.native_state, native_turn_id: result.snapshot.native_turn_id,
      ...(result.history_reset === true ? { history_reset: true } : {}), ...(stated ? { observation_hold: observationHold } : {}) });
  });

  // SF-C (2026-11-08): a ChatGPT held completion whose owner is gone (lib/browser_chat.js chatgptOwnerlessHolds: its tab closed,
  // shows another conversation or bound another conversation's turn, or its worker restarted) is released by the server through
  // the same gate as the worker's own release, completing its watch, and logged as that release (owner_gone) for the completion
  // log a lane capture records and its recording replays through the gate.
  const releaseOwnerlessChatgptHolds = (holds, reason) => {
    let completed = 0;
    for (const hold of holds) {
      const gate = browserChatStore.admitChatgptComplete({ conversation_id: hold.conversation_id, completion_source: 'chatgpt_hold_release', turn_id: hold.turn_id });
      const count = gate.accepted ? applyBrowserChatCompletion(() => storage.getState(), task => completeWatchTask(task), 'chatgpt', hold.conversation_id) : 0;
      browserChatStore.recordChatgptCompletion({ route: 'complete', conversation_id: hold.conversation_id, completion_source: 'chatgpt_hold_release',
        turn_id: hold.turn_id, accepted: gate.accepted === true, status: gate.status, watches_completed: count, owner_gone: reason });
      completed += count;
    }
    if (completed > 0) storage.save();
  };
  // hold-v2 (Kaj, 2026-11-08): a ChatGPT research seen but unreadable is served Unknown: each linked watch of the conversation states
  // its source unknown (the board and live feed read native_source_state, public/live_feed_ui.js) and keeps working; reading the
  // research again, the page generating, a newer turn, or the turn's completion or cancel clears it.
  const setChatgptWatchUnknown = (cid, unknown) => {
    let changed = 0;
    for (const project of storage.getState().projects || []) for (const task of project.tasks || []) {
      const wt = task.watch_tracking;
      if (!wt || wt.kind !== 'browser_chat' || wt.provider !== 'chatgpt' || normalizeBrowserConversationId(wt.conversation_id) !== cid) continue;
      if (unknown && wt.native_source_state !== 'unknown') { wt.native_source_state = 'unknown'; wt.last_error = 'ChatGPT research state unreadable'; changed += 1; }
      else if (!unknown && Object.hasOwn(wt, 'native_source_state')) { delete wt.native_source_state; wt.last_error = null; changed += 1; }
    }
    return changed;
  };
  // The research of a turn whose owner is gone (lib/browser_chat.js chatgptOwnerlessResearch) goes Unknown through the same gate,
  // logged as that source (owner_gone), so the lane recording replays it like any logged completion.
  const markOwnerlessChatgptResearch = (turns, reason) => {
    let changed = 0;
    for (const turn of turns) {
      const gate = browserChatStore.admitChatgptComplete({ conversation_id: turn.conversation_id, completion_source: 'chatgpt_research_unreadable', turn_id: turn.turn_id });
      if (gate.accepted) changed += setChatgptWatchUnknown(turn.conversation_id, true);
      browserChatStore.recordChatgptCompletion({ route: 'complete', conversation_id: turn.conversation_id, completion_source: 'chatgpt_research_unreadable',
        turn_id: turn.turn_id, accepted: gate.accepted === true, status: gate.status, watches_completed: 0, owner_gone: reason });
    }
    if (changed > 0) storage.save();
  };

  app.post('/api/browser-chats/snapshot', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    const body = req.body || {};
    const extensionOrigin = isLoopbackClient(req) ? req.get('origin') : '';
    const result = browserChatStore.ingestSnapshot(body, { extensionOrigin });
    if (!result.ok) return res.status(400).json({ error: result.error });
    if (result.gemini_stopped_query_held) return res.json({ ok: true, gemini_stopped_query_held: true });
    // A tab that bound a ChatGPT turn now shows another conversation or another site: its unqualified hold has no owner (SF-C).
    const shown = result.snapshot;
    if (shown && Number.isInteger(shown.tab_id) && !result.ignored && (shown.provider !== 'chatgpt' || shown.conversation_id)) {
      const here = shown.provider === 'chatgpt' ? shown.conversation_id : '';
      releaseOwnerlessChatgptHolds(browserChatStore.chatgptOwnerlessHolds(tab => tab === shown.tab_id, here), 'tab_left');
      markOwnerlessChatgptResearch(browserChatStore.chatgptOwnerlessResearch(tab => tab === shown.tab_id, here), 'tab_left');
    }
    let dirty = false;
    // ChatGPT Work on chatgpt.com: the row states its page's record's conversation origin; the conversation's watches take it, and
    // the header their link stamped moves with it (a Work-tab conversation is ChatGPT Work cloud on its browser route).
    if (!result.ignored) {
      for (const moved of applyBrowserChatGptOrigin(() => storage.getState(), result.snapshot)) {
        // A conversation linked unstamped (or as a Chat-tab one) whose record now states the Work origin is not tracked (Kaj,
        // 2026-11-18, answer 1): its watches are dropped here, before the header moves or this snapshot is applied to them.
        if (isRemovedAnswersBrowserWatch(moved.after)) { normalizeTaskShape(moved.task); dirty = true; continue; }
        relabelWatchHeader(moved.task, moved.before, moved.after);
        dirty = true;
      }
    }
    if (result.grok_dom_resume_allowed !== false && result.chatgpt_dom_resume_allowed !== false
        && (result.snapshot?.generating || result.completed_turn_advance)) {
      const resumed = applyBrowserChatResume(
        () => storage.getState(),
        (task, wt) => {
          resumeWatchTracking(task, wt, applyTaskStatusChange);
        },
        result.snapshot.provider,
        result.snapshot.conversation_id,
        { tabId: result.snapshot.provider === 'gemini' ? result.snapshot.tab_id : undefined }
      );
      if (resumed > 0) dirty = true;
      // hold-v2: the page itself shows the current turn working: an Unknown research it was served is read again.
      if (result.snapshot?.generating && result.snapshot.provider === 'chatgpt' && setChatgptWatchUnknown(result.snapshot.conversation_id, false) > 0) dirty = true;
    }
    const completedTurnAdvanceCanClear =
      result.grok_dom_resume_allowed !== false && result.chatgpt_dom_resume_allowed !== false && result.completed_turn_advance &&
      shouldCompleteBrowserChatWatch(
        {
          kind: 'browser_chat',
          provider: result.snapshot.provider,
          conversation_id: result.snapshot.conversation_id,
        },
        result.snapshot,
        {
          deepResearchInFlight: browserChatStore.isDeepResearchInFlight(
            result.snapshot.provider,
            result.snapshot.conversation_id
          ),
          drBaselineTurn: browserChatStore.deepResearchBaselineTurn(
            result.snapshot.provider,
            result.snapshot.conversation_id
          ),
        }
      );
    if (completedTurnAdvanceCanClear) {
      // The provider completed before any generating:true snapshot survived the reload/debounce
      // race. Resume a finished binding above, then complete the exact active association here.
      // A first/unchanged idle page never reaches this branch.
      const completed = applyBrowserChatCompletion(
        () => storage.getState(),
        (task) => completeWatchTask(task),
        result.snapshot.provider,
        result.snapshot.conversation_id,
        { tabId: result.snapshot.provider === 'gemini' ? result.snapshot.tab_id : undefined }
      );
      if (completed > 0) dirty = true;
    }
    // Auto-header (Lane 5): overlay the model's own live conversation title (this snapshot's
    // document.title) onto any linked task's live_chat_title. Change-gated — this route fires every
    // few seconds, so applyBrowserChatLiveTitle returns >0 (and we save/broadcast) ONLY when the
    // cleaned title actually changed. A placeholder ("ChatGPT"/"New chat") cleans to '' and is a
    // no-op, so it never clobbers a real title. manual_title/chat_title are never touched here.
    const titled = applyBrowserChatLiveTitle(
      () => storage.getState(),
      result.snapshot.provider,
      result.snapshot.conversation_id,
      result.snapshot.title,
      { url: result.snapshot.url }
    );
    if (titled > 0) dirty = true;
    if (dirty) storage.save();
    const geminiReceipt = isLoopbackClient(req) && body.gemini_history_snapshot_receipt_requested === true
      && !result.ignored && shown?.provider === 'gemini' && shown.tab_id === body.tab_id
      && shown.conversation_id === body.conversation_id && /^[a-f0-9]{16}$/.test(shown.conversation_id)
      && shown.url === 'https://gemini.google.com/app/' + shown.conversation_id
      && shown.body_consent === true && shown.body_source_epoch === body.body_source_epoch
      && shown.generating === false && shown.failure_signal !== true
      && /^r_[0-9a-f]{16}$/.test(shown.gemini_completion_query_id || '')
      && shown.gemini_completion_query_id === shown.gemini_response_id && shown.gemini_completion_query_id === body.gemini_completion_query_id
      && /^rc_[0-9a-f]{16}$/.test(shown.gemini_completion_response_id || '')
      && shown.gemini_completion_response_id === body.gemini_completion_response_id;
    res.json({ ok: true, ...(geminiReceipt ? { gemini_history_snapshot_accepted: true } : {}) });
  });

  // Structural-only stream-body signal (S1/S3/S4/S5) forwarded by the extension's main-world hook.
  // Stores the signal on the tab/conversation; a stream-carried conversation_id becomes the
  // authoritative attribution key for ChatGPT/Gemini (closing findings/10 §4). Never carries model
  // content — see lib/browser_chat.js normalizeStreamSignal for the whitelist.
  app.post('/api/browser-chats/stream-signal', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    const result = browserChatStore.ingestStreamSignal(req.body || {});
    if (!result.ok) return res.status(400).json({ error: result.error });
    // If the stream gave us a real conversation id, resume any task that was watching this conversation
    // — but only for a genuinely NEW turn. A turn-terminator marker (end_of_stream/message_stop/[DONE]/
    // task_completed) or a signal arriving within the quiet window after this conversation just
    // completed is trailing housekeeping, not a follow-up, and must not re-open the task (the gemini
    // done→working flap). The DOM /snapshot path stays immediate (no guards).
    //
    // Claude is included so a BACKGROUNDED claude follow-up resumes (a hidden tab's DOM goes stale, so
    // the /snapshot path can't fire — the spoofer's non-terminal `conversation_id` stream marker is the
    // only resume signal). The terminal-marker filter + 8s quiet window already protect it. NOTE: claude
    // deep-research emits recurring non-terminal `task_status:active` markers carrying the conversation
    // id; one arriving >8s after a prior done could resume the task. The two new scenarios are non-DR so
    // they don't exercise this; harden by also excluding `task_status:`-prefixed markers if DR resume
    // ever flaps.
    const sig = result.signal;
    // A tab that binds another conversation's native turn leaves the turns it bound before (SF-C, SF4 nit): an unqualified hold
    // on one is released, and their turn identity leaves with the tab.
    if (sig.provider === 'chatgpt' && result.chatgpt_turn_started && Number.isInteger(sig.tab_id)) {
      releaseOwnerlessChatgptHolds(browserChatStore.chatgptOwnerlessHolds(tab => tab === sig.tab_id, sig.conversation_id), 'tab_rebound');
      markOwnerlessChatgptResearch(browserChatStore.chatgptOwnerlessResearch(tab => tab === sig.tab_id, sig.conversation_id), 'tab_rebound');
      browserChatStore.forgetChatgptTabTurns(tab => tab === sig.tab_id, sig.conversation_id);
    }
    // hold-v2: a newer turn moves the watch on from an Unknown research, and the research read (the in-frame observer's
    // task_status:running, lib/browser_chat.js chatgpt_research_read) ends it; read about a turn whose own finish completed its watch
    // before the research was read (chatgpt_research_resume), it works that watch again at once (the task_status guard of the
    // shared resume is for the loop's housekeeping markers, so no marker is passed).
    if (sig.provider === 'chatgpt' && sig.conversation_id && (result.chatgpt_turn_started || result.chatgpt_research_read)) {
      let changed = setChatgptWatchUnknown(sig.conversation_id, false);
      if (result.chatgpt_research_resume) changed += applyBrowserChatResume(() => storage.getState(),
        (task, wt) => resumeWatchTracking(task, wt, applyTaskStatusChange), 'chatgpt', sig.conversation_id, { minQuietMsAfterDoneMs: 0 });
      if (changed > 0) storage.save();
    }
    if (sig.conversation_id && (sig.provider === 'chatgpt' || sig.provider === 'gemini' || sig.provider === 'claude')
        && (sig.provider !== 'gemini' || !browserChatStore.geminiStopIsCurrent(sig.conversation_id, sig.tab_id))
        && (sig.provider !== 'chatgpt' || (sig.marker === 'turn_started'
          ? result.chatgpt_turn_started : result.chatgpt_resume_allowed))) {
      const resumed = applyBrowserChatResume(
        () => storage.getState(),
        (task, wt) => {
          resumeWatchTracking(task, wt, applyTaskStatusChange);
        },
        sig.provider,
        sig.conversation_id,
        { marker: sig.marker, minQuietMsAfterDoneMs: result.chatgpt_turn_started ? 0 : BROWSER_CHAT_RESUME_QUIET_MS,
          tabId: sig.provider === 'gemini' ? sig.tab_id : undefined }
      );
      if (resumed > 0) storage.save();
    }
    // Grok's native response start/terminal share this synchronous mutation boundary.
    // A delayed /complete request cannot race a newer native response into completion.
    if (sig.provider === 'grok' && sig.conversation_id) {
      let changed = 0;
      if (result.grok_turn_started) {
        changed = applyBrowserChatResume(() => storage.getState(),
          (task, wt) => resumeWatchTracking(task, wt, applyTaskStatusChange),
          'grok', sig.conversation_id, { marker: sig.marker });
      } else if (sig.marker === 'response_done' && result.grok_turn_current) {
        changed = applyBrowserChatCompletion(() => storage.getState(),
          task => completeWatchTask(task), 'grok', sig.conversation_id);
      }
      if (changed) storage.save();
    }
    res.json({ ok: true, ...(sig.provider === 'grok' ? {
      grok_turn_current: result.grok_turn_current, grok_turn_started: result.grok_turn_started,
    } : {}), ...(sig.provider === 'chatgpt' ? {
      chatgpt_turn_current: result.chatgpt_turn_current, chatgpt_turn_started: result.chatgpt_turn_started,
      chatgpt_resume_allowed: result.chatgpt_resume_allowed,
    } : {}) });
  });

  // Drop all retained stream-body signals. The harness calls this before each capture wave so a run's
  // done-detection (e.g. claude deep-research task_completed) never trips on a prior run's leftover
  // markers — same staleness fix as probe-logs/clear. Unauthenticated like the other dev-only clears.
  app.post('/api/browser-chats/stream-signals/clear', (req, res) => {
    browserChatStore.clearStreamSignals();
    res.json({ ok: true });
  });

  // Assistant-TEXT stream (FollowUps §3.3 — explicit privacy opt-in). UNLIKE /stream-signal, this
  // endpoint carries the model's message content. The extension only posts here under the separate
  // body-streaming opt-in (default OFF). We keep one evolving message per bounded retained turn; the
  // live-feed browser stream adapter renders each as a prompt + evolving note + final stop.
  // Display-only — it never feeds completion/attribution (those still ride /snapshot,
  // /stream-signal, /complete).
  app.post('/api/browser-chats/stream-body', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    const result = browserChatStore.ingestStreamBody(req.body || {});
    if (!result.ok) return res.status(400).json({ error: result.error });
    if (result.ignored && !result.body) return res.json({ ok: true });
    // Flag the linked task's watch_tracking as opted-in so the live feed bumps its tier above T0
    // (liveTierForWatch keys on wt.stream_optin — the browser analog of cowork's audit_path).
    const marked = markBrowserChatStreamOptin(
      () => storage.getState(),
      result.body.provider,
      result.body.conversation_id
    );
    if (marked > 0) storage.save();
    res.json({ ok: true });
  });

  // Read endpoint for the recorder's live capture (structural stream signals only).
  app.get('/api/browser-chats/stream-signals', (req, res) => {
    const provider = req.query.provider;
    if (provider != null && provider !== '' && !['chatgpt', 'claude', 'gemini', 'grok'].includes(String(provider))) {
      return res.status(400).json({ error: 'provider must be chatgpt, claude, gemini, or grok' });
    }
    res.json({ signals: browserChatStore.listAllStreamSignals(provider || null) });
  });

  // The ChatGPT completion log (lib/browser_chat.js recordChatgptCompletion): ids, flags and counts only, token-gated like the
  // body metadata. A lane capture polls it to record the completion Orchestra consumed.
  app.get('/api/browser-chats/chatgpt-completions', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    res.json({ completions: browserChatStore.listChatgptCompletions() });
  });

  // Read endpoint for the harness recorder: STRUCTURAL-ONLY per-post metadata of the opt-in
  // assistant-text stream (text LENGTH, final flag, source, structural ids — NEVER content). Token-
  // gated because — unlike the always-structural /stream-signals read — this surfaces the shape of
  // the body-streaming OPT-IN's traffic; the recorder authenticates with the browser-chat token. Lets
  // a capture offline-evidence the served prompt/note/stop without the bank ever holding message prose.
  app.get('/api/browser-chats/stream-body-meta', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    const provider = req.query.provider;
    if (provider != null && provider !== '' && !['chatgpt', 'claude', 'gemini', 'grok'].includes(String(provider))) {
      return res.status(400).json({ error: 'provider must be chatgpt, claude, gemini, or grok' });
    }
    res.json({ meta: browserChatStore.listStreamBodyMeta(provider || null) });
  });

  // Read endpoint for the harness recorder: the STRUCTURAL log of the claude.ai /chat chat-tree posts (lib/browser_claude_chat_tree.js
  // listPosts: each post's ids, what the store decided, and the tree's message uuids, clocks and text LENGTHS, NEVER its text), the
  // body channel the browser-claude row's prompt, notes and final text come from on the merged transport. Token-gated, the
  // stream-body-meta posture: it states the shape of the body opt-in's traffic.
  app.get('/api/browser-chats/claude-chat-tree-meta', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    res.json({ meta: browserChatStore.listClaudeChatTreePosts() });
  });

  app.post('/api/browser-chats/tab-closed', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    // SF-C: the tab's ChatGPT holds lose their owner, whether it closed (closed: true, the private worker) or left the conversation
    // it bound; a closed tab's native turn identity leaves with it.
    const closedTab = Number.parseInt(req.body && req.body.tab_id, 10);
    if (Number.isInteger(closedTab) && closedTab > 0) {
      const closed = req.body.closed === true;
      releaseOwnerlessChatgptHolds(browserChatStore.chatgptOwnerlessHolds(tab => tab === closedTab), closed ? 'tab_closed' : 'tab_left');
      markOwnerlessChatgptResearch(browserChatStore.chatgptOwnerlessResearch(tab => tab === closedTab), closed ? 'tab_closed' : 'tab_left');
      if (closed) browserChatStore.forgetChatgptTabTurns(tab => tab === closedTab);
    }
    browserChatStore.removeTab(req.body && req.body.tab_id);
    res.json({ ok: true });
  });
  app.post('/api/browser-chats/cowork-row-clear', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    const result = browserChatStore.clearCoworkTabIfMatches(req.body || {});
    if (!result.ok) return res.status(400).json({ error: result.error });
    res.json(result);
  });
  // Chrome's own report on a watched Cowork tab, from the extension worker (Chat Watch 0.9.72, background.js coworkTabStateStatement):
  // frozen or discarded (its page reads nothing), or running again. The store serves a session every page of which is so reported, while
  // its row's own work is pending, unknown (lib/browser_chat.js noteCoworkTabState; Kaj's decision of 2026-11-16); the watch poller
  // applies it at its next pass. It is no observation of the page.
  app.post('/api/browser-chats/cowork-tab-state', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    const result = browserChatStore.noteCoworkTabState(req.body || {});
    if (!result.ok) return res.status(400).json({ error: result.error });
    res.json(result);
  });
  app.post('/api/browser-chats/ordinary-row-clear', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    const result = browserChatStore.clearOrdinaryChatTabIfMatches(req.body || {});
    if (!result.ok) return res.status(400).json({ error: result.error });
    res.json(result);
  });
  let probeLogs = [];

  app.post('/api/browser-chats/probe-log', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    const log = req.body || {};
    log.serverTimestamp = new Date().toISOString();
    probeLogs.push(log);
    if (probeLogs.length > 5000) {
      probeLogs.shift();
    }
    res.json({ ok: true });
  });

  // The lane's native-read relay (SF5, 2026-11-08): Chat Watch's debug relay posts the page's own conversation response verbatim
  // as LANENATIVE console lines (extensions/chat-watch/chatgpt-history-main.js relayRead), so those lines carry whole
  // conversation text. They stay out of this open read and are served only by the token-gated relay read below, the
  // stream-body-meta posture (scripts/sessions/browser_chat_native_read.js reads them there).
  const laneNativeLine = log => log?.type === 'console' && /^LANENATIVE /.test(String(log.text || ''));
  app.get('/api/browser-chats/probe-logs', (req, res) => {
    res.json({ logs: probeLogs.filter(log => !laneNativeLine(log)) });
  });

  app.get('/api/browser-chats/native-read-relay', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    res.json({ logs: probeLogs.filter(laneNativeLine) });
  });

  app.post('/api/browser-chats/probe-logs/clear', (req, res) => {
    probeLogs = [];
    res.json({ ok: true });
  });

  app.post('/api/browser-chats/complete', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    const body = req.body || {};
    const provider = body.provider;
    const conversation_id =
      normalizeBrowserConversationId(body.conversation_id);
    if (isBrowserCowork({ provider, conversation_id }) || isBrowserDesign({ provider, conversation_id })) {
      return res.status(409).json({ error: 'This Claude surface requires native completion evidence' });
    }
    if (provider !== 'chatgpt' && provider !== 'claude' && provider !== 'gemini' && provider !== 'grok') {
      return res.status(400).json({ error: 'provider must be "chatgpt", "claude", "gemini", or "grok"' });
    }
    if (!conversation_id) {
      return res.status(400).json({ error: 'conversation_id is required' });
    }
    // Each ChatGPT /complete Orchestra consumed, with its gate's answer: the completion log a lane capture records and its
    // recording replays through the same gates (lib/browser_chat.js recordChatgptCompletion). Ids and flags only.
    const logChatgpt = (accepted, status, count, held = false) => {
      if (provider === 'chatgpt') browserChatStore.recordChatgptCompletion({ route: 'complete', conversation_id, completion_source: body.completion_source,
        turn_id: body.turn_id, user_message_id: body.user_message_id, accepted, status, watches_completed: count,
        deep_research_hold: body.deep_research_hold === true, held });
    };
    // The store's own ChatGPT gate (lib/browser_chat.js admitChatgptComplete), which the replay applies too: the completion
    // source's check, the native turn it marks done, and a research-held completion kept for its release (MF1).
    if (provider === 'chatgpt') {
      const gate = browserChatStore.admitChatgptComplete({ ...body, conversation_id });
      if (!gate.accepted) {
        logChatgpt(false, gate.status, 0, gate.held === true);
        return gate.held ? res.json({ ok: true, completed: 0, held: true }) : res.status(gate.status).json({ error: gate.error });
      }
      // hold-v2: the turn's research is seen but unreadable: Unknown, never a Done because time passed.
      if (gate.unknown) {
        if (setChatgptWatchUnknown(conversation_id, true) > 0) storage.save();
        logChatgpt(true, 200, 0);
        return res.json({ ok: true, completed: 0, unknown: true });
      }
      // A completion ends an Unknown the watch was served (its completed copy must not read Unknown).
      setChatgptWatchUnknown(conversation_id, false);
    }
    if (provider === 'grok' && !browserChatStore.browserGrokTurnIsCurrent(conversation_id, '')
        && (!browserChatStore.browserGrokTurnIsCurrent(conversation_id, body.turn_id)
          || !browserChatStore.browserGrokSawResponseDone(conversation_id))) {
      return res.status(409).json({ error: 'Grok requires matching current native response completion' });
    }
    let geminiTabId;
    if (provider === 'gemini' && (Object.hasOwn(body, 'tab_id') || Object.hasOwn(body, 'gemini_response_id'))) {
      geminiTabId = body.tab_id;
      const query = body.gemini_response_id;
      const hasTab = Number.isInteger(geminiTabId) && geminiTabId > 0;
      const snapshot = hasTab && browserChatStore.findSnapshot(provider, conversation_id, geminiTabId);
      if (!snapshot || browserChatStore.geminiStopIsCurrent(conversation_id, geminiTabId)
        || (Object.hasOwn(body, 'body_source_epoch') && body.body_source_epoch !== snapshot.body_source_epoch)
        || (Object.hasOwn(body, 'gemini_response_id')
          && (typeof query !== 'string' || !/^r_[0-9a-f]{16}$/.test(query) || snapshot.gemini_response_id !== query
            || (snapshot.generating && !snapshot.completion_signal && !snapshot.failure_signal)))) {
        return res.status(409).json({ error: 'Gemini completion requires the current owned tab and query' });
      }
    }
    const completed = applyBrowserChatCompletion(
      () => storage.getState(),
      (task) => {
        completeWatchTask(task);
      },
      provider,
      conversation_id,
      { tabId: geminiTabId }
    );
    // The turn is over — drop any deep-research-in-flight flag for this conversation so it can't
    // suppress the bare generating:false clear of a follow-up turn (lib/browser_chat.js).
    browserChatStore.clearDeepResearchInFlightFor(provider, conversation_id);
    logChatgpt(true, 200, completed);
    if (completed) storage.save();
    res.json({ ok: true, completed });
  });

  app.post('/api/browser-chats/cancel', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    const body = req.body || {};
    const provider = body.provider;
    const conversation_id =
      normalizeBrowserConversationId(body.conversation_id);
    if (isBrowserCowork({ provider, conversation_id }) || isBrowserDesign({ provider, conversation_id })) {
      return res.status(409).json({ error: 'This Claude surface requires native cancellation evidence' });
    }
    if (provider !== 'chatgpt' && provider !== 'claude' && provider !== 'gemini' && provider !== 'grok') {
      return res.status(400).json({ error: 'provider must be "chatgpt", "claude", "gemini", or "grok"' });
    }
    if (!conversation_id) {
      return res.status(400).json({ error: 'conversation_id is required' });
    }
    if (provider === 'grok' && !browserChatStore.browserGrokTurnIsCurrent(conversation_id, body.turn_id)) {
      return res.status(409).json({ error: 'Grok requires matching current response cancellation' });
    }
    const typedGeminiStop = provider === 'gemini' && Object.hasOwn(body, 'gemini_response_id');
    if (typedGeminiStop && !browserChatStore.admitGeminiStop(conversation_id, body.tab_id, body.gemini_response_id)) {
      return res.status(409).json({ error: 'Gemini requires the current owned tab and response to cancel' });
    }
    if (provider === 'chatgpt') setChatgptWatchUnknown(conversation_id, false); // a cancelled copy must not read Unknown (hold-v2)
    // A claude.ai /chat Stop Chat Watch read from the page itself (the merged transport's PerformAction, from 0.9.59) states its mark;
    // the cancelled watch keeps it (lib/browser_claude_chat_tree_terminal.js: the record's end_turn after such a Stop serves done). From
    // 0.9.60 it also states the page's own user turn its worker latched that Stop to (claude_user_turn): that worker re-arms the watch
    // only for a later turn, so a re-arm keeps no Stop for the record (lib/watch_tracker.js resumeWatchTracking, carriedStop).
    const cancelSource = provider === 'claude' && body.cancel_source === claudeChatTreeTerminal.REQUEST_SOURCE ? body.cancel_source : '';
    const latchedTurn = cancelSource && Number.isSafeInteger(body.claude_user_turn) && body.claude_user_turn > 0 ? body.claude_user_turn : null;
    const cancelled = applyBrowserChatCompletion(
      () => storage.getState(),
      (task) => {
        if (cancelSource && task.watch_tracking) {
          task.watch_tracking.clear_cancel_source = cancelSource;
          if (latchedTurn) task.watch_tracking.clear_cancel_user_turn = latchedTurn;
        }
        cancelWatchTask(task);
      },
      provider,
      conversation_id,
      typedGeminiStop ? {
        tabId: body.tab_id,
        bindTablessGemini: browserChatStore.geminiStopHasUniqueTab(conversation_id, body.tab_id),
      } : undefined
    );
    // Same in-flight cleanup as /complete: a cancelled deep research is no longer running.
    if (provider === 'gemini') browserChatStore.stopGeminiDOMWork(conversation_id, body.tab_id);
    browserChatStore.clearDeepResearchInFlightFor(provider, conversation_id);
    if (cancelled) storage.save();
    res.json({ ok: true, cancelled });
  });

  // Reconcile the store with the extension's actual open provider tabs (posted on MV3 worker
  // start). A tab closed while the worker slept never posts /tab-closed, leaving a phantom
  // "generating" item + picker row behind forever (findings §3.7). Anything not in the list is
  // pruned exactly like a /tab-closed for that tab.
  app.post('/api/browser-chats/tabs-sync', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    const tabIds = Array.isArray(req.body && req.body.tab_ids) ? req.body.tab_ids : null;
    if (!tabIds) {
      return res.status(400).json({ error: 'tab_ids array is required' });
    }
    // SF-C: the private worker states its own start (worker_started): every ChatGPT hold it kept has lost its owner (its research
    // state is gone), and a tab it no longer lists closed while it slept, taking its native turn identity with it.
    if (req.body.worker_started === true) {
      const open = new Set(tabIds.map(id => Number.parseInt(id, 10)).filter(id => Number.isInteger(id) && id > 0));
      const gone = tab => Number.isInteger(tab) && !open.has(tab);
      releaseOwnerlessChatgptHolds(browserChatStore.chatgptOwnerlessHolds(gone), 'tab_closed');
      markOwnerlessChatgptResearch(browserChatStore.chatgptOwnerlessResearch(gone), 'tab_closed');
      browserChatStore.forgetChatgptTabTurns(gone);
      const listed = tab => Number.isInteger(tab) && open.has(tab);
      releaseOwnerlessChatgptHolds(browserChatStore.chatgptOwnerlessHolds(listed), 'worker_started');
      markOwnerlessChatgptResearch(browserChatStore.chatgptOwnerlessResearch(listed), 'worker_started');
    }
    const pruned = browserChatStore.pruneMissingTabs(tabIds);
    res.json({ ok: true, pruned });
  });

  // ── TEST-ONLY browser-chat drive queue (v3-browser-driver) ──────────────────
  // Lets a harness/CLI (scripts/browser_chat_drive.js) enqueue "send this prompt"
  // commands that the extension's background drains and relays to driver.js. This
  // is a TEST driver: it only *sends prompts*. It never touches completion (that
  // stays /api/browser-chats/complete + the extension's webRequest edge). The
  // whole chain is also inert unless the extension's `taskAppChatWatchDriver`
  // flag is on, so registering these routes is harmless in normal use. The queue
  // is in-memory only (lost on restart) — appropriate for a dev test driver.
  let driveQueue = [];        // pending commands the background hasn't drained
  const driveResults = new Map(); // id -> result reported by the background
  let driveSeq = 0;

  app.post('/api/browser-chats/drive', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    const body = req.body || {};
    const provider = body.provider;
    if (provider !== 'chatgpt' && provider !== 'claude' && provider !== 'gemini' && provider !== 'grok') {
      return res.status(400).json({ error: 'provider must be "chatgpt", "claude", "gemini", or "grok"' });
    }
    const modeOnly = !!body.modeOnly;
    // modeOnly = "just turn on deep research, send nothing" (test toggle), so a
    // prompt is not required in that case.
    if (!modeOnly && (typeof body.prompt !== 'string' || !body.prompt.trim())) {
      return res.status(400).json({ error: 'prompt is required' });
    }
    driveSeq += 1;
    const id = `drive-${Date.now()}-${driveSeq}`;
    const command = {
      id,
      provider,
      prompt: typeof body.prompt === 'string' ? body.prompt : '',
      deepResearch: !!body.deepResearch,
      // chatgpt-only "Work" mode toggle (default false); the driver flips the top-center Chat->Work
      // radio before typing. No-op for other providers. Rides alongside deepResearch.
      workMode: !!body.workMode,
      // false = the driver engages DR + sends but does not press Start (chatgpt countdown
      // auto-starts) — the --no-auto-start validation flow. Default true.
      autoStart: body.autoStart !== false,
      modeOnly,
      tabId: Number.isInteger(body.tab_id) ? body.tab_id : null,
      enqueued_at: new Date().toISOString(),
    };
    driveQueue.push(command);
    res.json({ ok: true, id });
  });

  // Background drains pending commands (token-authed). Returns and clears them.
  app.get('/api/browser-chats/drive/pending', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    const commands = driveQueue;
    driveQueue = [];
    res.json({ commands });
  });

  // Background reports the per-command drive outcome (token-authed). The harness
  // polls /drive/result/:id to learn whether the send landed. Guardrail: this is
  // a *send* result (submit method, deep-research toggle), never a done signal.
  app.post('/api/browser-chats/drive/result', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    const body = req.body || {};
    if (!body.id) return res.status(400).json({ error: 'id is required' });
    driveResults.set(body.id, {
      id: body.id,
      tab_id: body.tab_id != null ? body.tab_id : null,
      provider: body.provider || '',
      ok: !!body.ok,
      submit_method: body.submit_method || '',
      deep_research_enabled: !!body.deep_research_enabled,
      error: body.error || '',
      reported_at: new Date().toISOString(),
    });
    res.json({ ok: true });
  });

  // Harness polls for a command's outcome.
  app.get('/api/browser-chats/drive/result/:id', (req, res) => {
    const result = driveResults.get(req.params.id);
    if (!result) return res.json({ pending: true });
    res.json({ pending: false, result });
  });

  // ── TEST-ONLY browser-chat open queue (auto-open waves) ─────────────────────
  // A SECOND queue, parallel to the drive queue above, that the extension drains
  // to OPEN windows/tabs (and RELOAD a stuck tab). Kept separate from /drive on
  // purpose: the drive queue's guardrail is "only sends prompts" — window/tab
  // management is a different concern, so it gets its own queue rather than a
  // `kind` field that would blur that guardrail. Same in-memory, dev-only,
  // token-authed shape as /drive. Commands:
  //   { kind:'open',   provider, count }        -> one fresh window, `count` tabs
  //   { kind:'open',   provider, window_id, count } -> `count` tabs in that window
  //   { kind:'reload', tab_id }                 -> reload a stuck tab (self-heal)
  //   { kind:'close',  window_id }              -> close a window (cleanup)
  //   { kind:'ping' }                           -> liveness check (worker awake + draining)
  //   { kind:'trusted_keys', tab_id, key_sequence } -> trusted CDP key presses for test scenarios
  let openQueue = [];
  const openResults = new Map();
  let openSeq = 0;

  app.post('/api/browser-chats/open', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    const body = req.body || {};
    const kind = ['reload', 'close', 'ping', 'activate', 'trusted_keys'].includes(body.kind) ? body.kind : 'open';
    if (kind === 'open') {
      if (body.provider !== 'chatgpt' && body.provider !== 'claude' && body.provider !== 'gemini' && body.provider !== 'grok') {
        return res.status(400).json({ error: 'provider must be "chatgpt", "claude", "gemini", or "grok"' });
      }
    } else if (kind === 'reload') {
      if (!Number.isInteger(body.tab_id)) return res.status(400).json({ error: 'tab_id is required for reload' });
    } else if (kind === 'activate' || kind === 'trusted_keys') {
      // Both tab activation and trusted-key dispatch target one concrete tab.
      if (!Number.isInteger(body.tab_id)) return res.status(400).json({ error: `tab_id is required for ${kind}` });
      if (kind === 'trusted_keys' && (!Array.isArray(body.key_sequence) || !body.key_sequence.length)) {
        return res.status(400).json({ error: 'key_sequence is required for trusted_keys' });
      }
    } else if (kind === 'close') {
      if (!Number.isInteger(body.window_id)) return res.status(400).json({ error: 'window_id is required for close' });
    }
    const keySequence = Array.isArray(body.key_sequence)
      ? body.key_sequence.map((step) => ({
        key: typeof step.key === 'string' ? step.key : '',
        repeat: Number.isInteger(step.repeat) && step.repeat > 0 ? Math.min(step.repeat, 20) : 1,
        wait_ms: Number.isInteger(step.wait_ms) && step.wait_ms > 0 ? Math.min(step.wait_ms, 60_000) : 0,
      })).filter((step) => step.wait_ms > 0 || step.key)
      : [];
    openSeq += 1;
    const id = `open-${Date.now()}-${openSeq}`;
    const command = {
      id,
      kind,
      provider: body.provider || '',
      count: Number.isInteger(body.count) && body.count > 0 ? body.count : 1,
      window_id: Number.isInteger(body.window_id) ? body.window_id : null,
      tab_id: Number.isInteger(body.tab_id) ? body.tab_id : null,
      // Optional explicit URL for the opened tab(s) (background-probe siblings use a neutral page).
      url: typeof body.url === 'string' ? body.url : '',
      key_sequence: keySequence,
      enqueued_at: new Date().toISOString(),
    };
    openQueue.push(command);
    res.json({ ok: true, id });
  });

  // Background drains pending open commands (token-authed). Returns and clears them.
  app.get('/api/browser-chats/open/pending', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    const commands = openQueue;
    openQueue = [];
    res.json({ commands });
  });

  // Background reports the per-command open outcome (token-authed): the created
  // window_id + tab_ids (open), or ok/error (reload/close).
  app.post('/api/browser-chats/open/result', (req, res) => {
    if (!browserChatStore.verifyToken(req)) {
      return res.status(401).json({ error: 'Invalid or missing browser chat token' });
    }
    const body = req.body || {};
    if (!body.id) return res.status(400).json({ error: 'id is required' });
    openResults.set(body.id, {
      id: body.id,
      ok: !!body.ok,
      window_id: Number.isInteger(body.window_id) ? body.window_id : null,
      tab_ids: Array.isArray(body.tab_ids) ? body.tab_ids.filter((n) => Number.isInteger(n)) : [],
      error: body.error || '',
      reported_at: new Date().toISOString(),
    });
    res.json({ ok: true });
  });

  // Harness polls for an open command's outcome.
  app.get('/api/browser-chats/open/result/:id', (req, res) => {
    const result = openResults.get(req.params.id);
    if (!result) return res.json({ pending: true });
    res.json({ pending: false, result });
  });

  app.post('/api/projects/:id/tasks/:taskId/watch-unlink', (req, res) => {
    const project = findProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const task = findTask(project, req.params.taskId);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!replayDesktopCowork || !replayChatGptWorkLocal) {
      if (!replayDesktopCowork) archiveDesktopCoworkWatch(task);
      if (!replayChatGptWorkLocal) archiveChatGptWorkLocalWatch(task);
      const archive = task.archived_watch_tracking;
      if (req.body?.archived_only === true || (archive && !liveFeedWatchBinding(task))) {
        if (archive) {
          delete task.archived_watch_tracking;
          storage.save();
        }
        return res.json(task);
      }
      if (req.body?.clear_all === true) delete task.archived_watch_tracking;
    }
    pendingWatchLinkOwners.delete(task);
    autoContext.cancel(task, true);
    revokeContextWatch(task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking,task);
    task.on_hold_since = null;
    task.watch_tracking = null;
    task.cursor_tracking = null;
    // Provider / chat title / location stay on the task so the meta line survives an unlink.
    // clear_all: "Clear monitoring" on a task whose attention is a pending async question — unlink
    // every retained binding explicitly rather than acknowledging a stop that never happened.
    if (req.body?.clear_all === true) {
      task.paused_watch_tracking = null;
      task.completed_watch_tracking = null;
      task.watch_finished = null;
      task.waiting_since = null;
      if (task.status !== 'done') task.status = 'todo';
    }
    storage.save();
    res.json(task);
  });

  // Manually mark tracking as finished — green "done" pill, task stays open (not crossed out).
  app.post('/api/projects/:id/tasks/:taskId/watch-complete', (req, res) => {
    const project = findProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const task = findTask(project, req.params.taskId);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!replayDesktopCowork) archiveDesktopCoworkWatch(task);
    if (!replayChatGptWorkLocal) archiveChatGptWorkLocalWatch(task);
    manualCompleteWatchTask(task);
    storage.save();
    res.json(task);
  });

  // Acknowledge the green "agent finished" state — clears the marker so the task
  // returns to plain "monitor" without changing its status.
  app.post('/api/projects/:id/tasks/:taskId/watch-ack', (req, res) => {
    const project = findProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const task = findTask(project, req.params.taskId);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    autoContext.onAcknowledge(task);
    task.watch_finished = null;
    task.paused_watch_tracking = null;
    // A cancelled turn carries no watch_finished — its badge is the retained completed_watch_tracking
    // marked clear_cancelled. Dismissing must drop that marker too (symmetric with dropping the done
    // badge above) so the pill returns to the neutral monitor eye; the binding itself stays for the
    // provider/chat meta and remains re-armable (resume reads it regardless of clear_cancelled).
    if (task.completed_watch_tracking && task.completed_watch_tracking.clear_cancelled) {
      task.completed_watch_tracking.clear_cancelled = false;
    }
    // Keep provider / chat title / location so dismissing the "done" badge doesn't wipe the meta.
    storage.save();
    res.json(task);
  });

  app.post('/api/projects/:id/tasks/:taskId/auto-context/regenerate', (req, res) => {
    const project = findProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const task = findTask(project, req.params.taskId);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (req.body?.viewing === true) autoContext.setViewed(task, true);
    const result = autoContext.regenerate(task);
    if (result.error) return res.status(409).json(result);
    if (result.skipped === 'no-feed') return res.status(409).json({ error: task.auto_context?.unavailable_reason });
    res.json({ ok: result.ok === true, queued: result.queued === true, task });
  });

  app.post('/api/projects/:id/tasks/:taskId/auto-context/viewing', (req, res) => {
    const project = findProject(req.params.id);
    const task = project && findTask(project, req.params.taskId);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (typeof req.body?.viewing !== 'boolean') return res.status(400).json({ error: 'viewing must be a boolean' });
    autoContext.setViewed(task, req.body.viewing);
    res.json({ ok: true });
  });

  // Right-click Auto TODO: generate one phrase for a `[ ]` line. The text is not written here;
  // the client applies it to its open editor with a fresh line check, or through /apply below.
  // A conflict with the task's current state or settings (superseded: the agent kept working during the call), not a
  // tool failure.
  const AUTO_TODO_CONFLICTS = ['unavailable', 'unlinked', 'no-evidence', 'watch-changed', 'superseded', 'task-missing', 'busy', 'off'];
  app.post('/api/projects/:id/tasks/:taskId/auto-todo', async (req, res) => {
    const project = findProject(req.params.id);
    const task = project && findTask(project, req.params.taskId);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (typeof req.body?.line_text !== 'string' || !todoLineTarget(req.body.line_text)) {
      return res.status(400).json({ error: 'Auto TODO needs a bare [ ] line with nothing after the box.' });
    }
    const result = await autoTodo.manual(task);
    if (!result.ok) {
      const conflict = AUTO_TODO_CONFLICTS.includes(result.status);
      return res.status(conflict ? 409 : 502).json(result);
    }
    res.json({ ok: true, phrase: result.phrase, line: `[ ] ${result.phrase}`, binding_hash: result.binding_hash });
  });

  // Ctrl+. on a selected task: a TODO under the first unchecked one, which it ticks.
  app.post('/api/projects/:id/tasks/:taskId/auto-todo/append', async (req, res) => {
    const project = findProject(req.params.id);
    const task = project && findTask(project, req.params.taskId);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    const result = await autoTodo.append(task);
    if (!result.ok) return res.status(AUTO_TODO_CONFLICTS.includes(result.status) ? 409 : 502).json(result);
    res.json({ ...result, text: task.text });
  });

  // The app reports an open text box so a TODO from a sent prompt waits instead of being
  // overwritten when the draft is saved.
  app.post('/api/projects/:id/tasks/:taskId/auto-todo/editing', (req, res) => {
    const project = findProject(req.params.id);
    const task = project && findTask(project, req.params.taskId);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (typeof req.body?.editing !== 'boolean') return res.status(400).json({ error: 'editing must be a boolean' });
    res.json({ ok: true, ...autoTodo.setEditing(task, req.body.editing) });
  });

  // Saved-text compare-and-swap for a generated line: the stored text must still be exactly what
  // the client checked, the watch must be the one that produced the phrase, and only one `[ ]`
  // line may change. Anything else leaves the text unchanged.
  app.post('/api/projects/:id/tasks/:taskId/auto-todo/apply', (req, res) => {
    const project = findProject(req.params.id);
    const task = project && findTask(project, req.params.taskId);
    if (!task) return res.status(404).json({ status: 'task-missing', error: 'Task not found' });
    const { expected_text: expected, text, binding_hash: hash } = req.body || {};
    if (typeof expected !== 'string' || typeof text !== 'string' || typeof hash !== 'string'
      || !singleTodoLineChange(expected, text)) {
      return res.status(400).json({ error: 'Auto TODO can only fill one [ ] line.' });
    }
    if (autoTodo.bindingHashFor(task) !== hash) {
      return res.status(409).json({ status: 'watch-changed',
        error: "The task's watch changed before Auto TODO finished, so the text was left unchanged." });
    }
    if (String(task.text || '') !== expected) {
      return res.status(409).json({ status: 'text-changed',
        error: 'The text changed before Auto TODO finished, so it was left unchanged.' });
    }
    task.text = text;
    storage.save();
    res.json({ ok: true, task });
  });

  app.post('/api/projects', (req, res) => {
    const body = req.body || {};
    const { name, color, task_summary, is_backlog } = body;
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'name is required' });
    }
    let launchCommands;
    let workspace;
    try {
      launchCommands = parseLaunchCommands(body) || [];
      workspace = parseWorkspacePayload(body, launchCommands);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    const state = storage.getState();
    let cursorWorkspaces = [];
    try {
      const parsedWorkspaces = parseCursorWorkspaces(body);
      if (parsedWorkspaces !== undefined) cursorWorkspaces = parsedWorkspaces;
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    const project = {
      id: projectId(),
      name: name.trim(),
      launch_command: launchCommands[0] || '',
      launch_commands: launchCommands,
      workspace_items: workspace.workspace_items,
      workspace_commands: workspace.workspace_commands,
      task_summary: typeof task_summary === 'string' ? task_summary : '',
      cursor_workspaces: cursorWorkspaces,
      is_backlog: !!is_backlog,
      color: VALID_COLORS.has(color) ? color : 'teal',
      order: state.projects.length,
      created_at: nowIso(),
      tasks: [],
    };
    state.projects.push(project);
    storage.save();
    res.status(201).json(project);
  });

  app.patch('/api/projects/:id', (req, res) => {
    const project = findProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const body = req.body || {};
    const { name, color, task_summary, is_backlog } = body;
    // Validate the whole compound edit and stage it before touching the project.
    // A refusal here must leave the stored project exactly as it was: the handler
    // mutates the live state object, so an early write survives a later unrelated
    // save even though this request never calls storage.save() itself.
    const staged = {};
    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ error: 'name must be a non-empty string' });
      }
      staged.name = name.trim();
    }
    const launchChanged = hasOwn(body, 'launch_commands') || hasOwn(body, 'launch_command');
    const workspaceChanged = hasOwn(body, 'workspace_items') || hasOwn(body, 'workspace_commands');
    try {
      if (launchChanged) staged.launch_commands = parseLaunchCommands(body) || [];
      // New launch commands are the legacy list the workspace merges against, so
      // stage them first; parseWorkspacePayload only reads workspace_items here.
      const legacyCommands = launchChanged ? staged.launch_commands : project.launch_commands;
      if (workspaceChanged) {
        staged.workspace = parseWorkspacePayload(body, legacyCommands);
      } else if (launchChanged) {
        staged.workspace = parseWorkspacePayload(project, legacyCommands);
      }
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    if (color !== undefined) {
      if (!VALID_COLORS.has(color)) {
        return res.status(400).json({ error: `color must be one of ${[...VALID_COLORS].join(', ')}` });
      }
      staged.color = color;
    }
    if (task_summary !== undefined) {
      if (typeof task_summary !== 'string') {
        return res.status(400).json({ error: 'task_summary must be a string' });
      }
      staged.task_summary = task_summary;
    }
    if (is_backlog !== undefined) {
      staged.is_backlog = !!is_backlog;
    }
    try {
      const nextWorkspaces = parseCursorWorkspaces(body);
      if (nextWorkspaces !== undefined) {
        staged.cursor_workspaces = nextWorkspaces;
      }
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    // Accepted — publish the staged edit.
    if (staged.name !== undefined) project.name = staged.name;
    if (staged.launch_commands !== undefined) setProjectLaunchCommands(project, staged.launch_commands);
    if (staged.workspace !== undefined) {
      project.workspace_items = staged.workspace.workspace_items;
      project.workspace_commands = staged.workspace.workspace_commands;
    }
    if (staged.color !== undefined) project.color = staged.color;
    if (staged.task_summary !== undefined) project.task_summary = staged.task_summary;
    if (staged.is_backlog !== undefined) project.is_backlog = staged.is_backlog;
    if (staged.cursor_workspaces !== undefined) project.cursor_workspaces = staged.cursor_workspaces;
    storage.save();
    res.json(project);
  });

  app.delete('/api/projects/:id', (req, res) => {
    const state = storage.getState();
    const idx = state.projects.findIndex((p) => p.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'Project not found' });
    for (const task of state.projects[idx].tasks || []) {
      revokeContextWatch(task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking,task);
    }
    state.projects.splice(idx, 1);
    renumber(state.projects);
    storage.save();
    res.json({ ok: true });
  });

  app.post('/api/projects/reorder', (req, res) => {
    const { ids, items } = req.body || {};
    const reorderItems = Array.isArray(items)
      ? items
      : Array.isArray(ids)
        ? ids.map((id) => ({ id }))
        : null;
    if (!reorderItems) return res.status(400).json({ error: 'ids or items must be an array' });
    const state = storage.getState();
    if (reorderItems.length !== state.projects.length) {
      return res.status(400).json({ error: 'ids/items length does not match project count' });
    }
    const byId = new Map(state.projects.map((p) => [p.id, p]));
    const reordered = [];
    const seenIds = new Set();
    for (const item of reorderItems) {
      const id = typeof item === 'string' ? item : item?.id;
      if (typeof id !== 'string') return res.status(400).json({ error: 'Each reorder item needs an id' });
      if (seenIds.has(id)) return res.status(400).json({ error: `Duplicate project id: ${id}` });
      seenIds.add(id);
      const p = byId.get(id);
      if (!p) return res.status(400).json({ error: `Unknown project id: ${id}` });
      if (typeof item === 'object' && item && hasOwn(item, 'is_backlog')) {
        p.is_backlog = !!item.is_backlog;
      }
      reordered.push(p);
    }
    state.projects = reordered;
    renumber(state.projects);
    storage.save();
    res.json({ ok: true });
  });

  app.post('/api/projects/:id/tasks', (req, res) => {
    const project = findProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const {
      text,
      is_agent,
      is_task_backlog,
      id,
      status,
      waiting_since,
      watch_tracking,
      cursor_tracking,
      archived_watch_tracking,
      manual_title,
      title_provider,
      chat_title,
      manual_location,
      context_note,
      order,
      created_at,
      completed_at,
      insert_at_index,
      allow_blank
    } = req.body || {};
    const trimmedText = typeof text === 'string' ? text.trim() : '';
    const trimmedManualTitle = typeof manual_title === 'string' ? manual_title.trim() : '';
    const trimmedProvider = typeof title_provider === 'string' ? title_provider.trim() : '';
    const trimmedChatTitle = typeof chat_title === 'string' ? chat_title.trim() : '';
    const trimmedLocation = typeof manual_location === 'string' ? manual_location.trim() : '';
    // A task normally needs text, but a title-only task (e.g. from a "#TITLE Provider : Title"
    // directive with nothing under it) is allowed when a title or provider is supplied.
    if (!trimmedText && !trimmedManualTitle && !trimmedProvider && !trimmedChatTitle && !allow_blank) {
      return res.status(400).json({ error: 'text is required' });
    }
    const task = {
      id: id || taskId(),
      text: trimmedText,
      status: status || 'todo',
      is_agent: !!is_agent,
      is_task_backlog: !!is_task_backlog,
      waiting_since: waiting_since !== undefined ? waiting_since : null,
      watch_tracking: watch_tracking !== undefined ? watch_tracking : null,
      cursor_tracking: cursor_tracking !== undefined ? cursor_tracking : null,
      title: '',
      manual_title: trimmedManualTitle,
      title_provider: trimmedProvider,
      provider_kind: '',
      surface_kind: '',
      chat_title: trimmedChatTitle,
      live_chat_title: '',
      manual_location: trimmedLocation,
      location_kind: '',
      stuck: false,
      blocking_task_id: null,
      context_note: typeof context_note === 'string' ? context_note : '',
      focus_items: [],
      focus_commands: [],
      order: typeof order === 'number' ? order : project.tasks.length,
      created_at: created_at || nowIso(),
      completed_at: completed_at !== undefined ? completed_at : null,
    };
    if (!replayDesktopCowork) {
      if (isDesktopCoworkWatch(archived_watch_tracking)) task.archived_watch_tracking = archived_watch_tracking;
      archiveDesktopCoworkWatch(task);
    }
    if (!replayChatGptWorkLocal) {
      if (!task.archived_watch_tracking && isChatGptWorkLocalWatch(archived_watch_tracking)) task.archived_watch_tracking = archived_watch_tracking;
      archiveChatGptWorkLocalWatch(task);
    }
    // Invariant (applyTaskStatusChange): a live watch_tracking is valid while status === 'waiting'
    // OR 'done' (a checked task keeps its watch running — the tick is decoupled from the watch).
    // This create route accepts a raw task shape (status + watch_tracking straight from the body,
    // for restore/import). A caller-supplied watch_tracking paired with a TODO status is the
    // inconsistent pair that classifyObservedState reads as its unmodelled null fallthrough — a
    // durable, poller-untouched "todo task with a live watcher". Reconcile it the way
    // applyTaskStatusChange does when leaving waiting for todo: drop the watcher. A consistent
    // source task never carries this pair, so no legitimate restore loses anything.
    if (task.status === 'todo') {
      task.watch_tracking = null;
      task.cursor_tracking = null;
    }
    // A raw restored watch goes through the normalization the next state read applies (2026-11-18): an archived
    // kind is not stored, so it is never polled.
    if (task.watch_tracking) task.watch_tracking = normalizeActiveSourceWatchTracking(task.watch_tracking, task.cursor_tracking);
    try {
      const body = req.body || {};
      if (hasOwn(body, 'focus_items') || hasOwn(body, 'focus_commands')) {
        setTaskFocusState(task, parseFocusPayload(body));
      }
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
    if (typeof insert_at_index === 'number' && insert_at_index >= 0 && insert_at_index <= project.tasks.length) {
      project.tasks.splice(insert_at_index, 0, task);
    } else {
      project.tasks.push(task);
    }
    renumber(project.tasks);
    storage.save();
    res.status(201).json(task);
  });

  app.post('/api/projects/:id/batches', (req, res) => {
    const project = findProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    normalizeProjectShape(project);
    const body = req.body || {};
    const ids = Array.isArray(body.task_ids)
      ? [...new Set(body.task_ids.filter((id) => typeof id === 'string' && id))]
      : [];
    if (ids.length < 2) return res.status(400).json({ error: 'A batch needs at least two task_ids' });
    const children = ids.map((id) => findTask(project, id));
    if (children.some((task) => !task)) return res.status(400).json({ error: 'Every task_id must name an existing task' });
    if (children.some((task) => task.is_batch || task.batch_parent_id)) {
      return res.status(400).json({ error: 'A task already in a batch cannot be batched again' });
    }

    let batch = null;
    if (typeof body.parent_task_id === 'string' && body.parent_task_id) {
      batch = findTask(project, body.parent_task_id);
      if (!batch) return res.status(400).json({ error: 'parent_task_id must name an existing task' });
      if (ids.includes(batch.id)) return res.status(400).json({ error: 'The batch parent cannot also be a child' });
      if (batch.is_batch || batch.batch_parent_id) {
        return res.status(400).json({ error: 'The chosen parent is already part of a batch' });
      }
      if (batch.watch_tracking || batch.paused_watch_tracking || batch.watch_finished) {
        return res.status(400).json({ error: 'A tracked task cannot become a batch parent' });
      }
    } else {
      const requestedText = typeof body.text === 'string' ? body.text.trim() : '';
      const firstIndex = Math.min(...children.map((task) => project.tasks.indexOf(task)));
      batch = {
        id: taskId(),
        // The name is header data (manual_title); `text` is the batch's own free note box, which
        // starts empty. `body.text` keeps naming the batch for API compatibility.
        text: '',
        status: 'todo',
        is_agent: false,
        is_task_backlog: children.every((task) => task.is_task_backlog),
        waiting_since: null,
        watch_tracking: null,
        cursor_tracking: null,
        title: '',
        manual_title: requestedText || `Batch (${ids.length} tasks)`,
        title_provider: '',
        provider_kind: '',
        surface_kind: '',
        chat_title: '',
        live_chat_title: '',
        manual_location: '',
        location_kind: '',
        stuck: false,
        blocking_task_id: null,
        context_note: '',
        focus_items: [],
        focus_commands: [],
        created_at: nowIso(),
        completed_at: null,
      };
      normalizeTaskShape(batch);
      project.tasks.splice(firstIndex, 0, batch);
    }

    batch.is_batch = true;
    batch.batch_child_ids = ids;
    // An existing task promoted to batch parent: normalize moves its text into the header name
    // (same one-time move normalizeTaskShape does for older batches), so the response already
    // serves the new shape instead of waiting for the next load.
    normalizeTaskShape(batch);
    for (const child of children) child.batch_parent_id = batch.id;
    renumber(project.tasks);
    storage.save();
    const served = projectWithBatchState(projectAsyncAttention(project));
    res.status(201).json(served.tasks.find((task) => task.id === batch.id));
  });

  /* ------------------------------------------------------------------ T13: batch MEMBERSHIP.
   * Creation (`POST /batches` above) refuses an already-batched parent, so until now the only way
   * a task could leave a batch was deletion and there was no way at all to add one. These two
   * routes are that surface. They enforce exactly the invariants creation does:
   *
   *   - a task already in ANOTHER batch is REFUSED, never silently moved out of it;
   *   - the batch can neither contain itself nor contain another batch;
   *   - an id already in THIS batch is a REPOSITION (the drag inside the nested list), not an error;
   *   - removing down to fewer than two children DISSOLVES the batch exactly the way the delete
   *     path below does: the survivor is unbatched and keeps its board position, the parent row is
   *     spliced out.
   *
   * `normalizeBatchMembership` runs after every mutation, and both routes finish the way the
   * neighbouring endpoints do — renumber, save, and answer out of `projectWithBatchState` so the
   * caller reads a refreshed `batch_state` rather than the raw record.
   *
   * A membership change never re-positions a task inside `project.tasks`; nesting is a parent link,
   * not a location, and creation does not move children either.
   */
  function batchForMembership(req, res) {
    const project = findProject(req.params.id);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return null;
    }
    normalizeProjectShape(project);
    const batch = findTask(project, req.params.batchId);
    if (!batch) {
      res.status(404).json({ error: 'Batch not found' });
      return null;
    }
    if (!isBatchTask(batch)) {
      res.status(400).json({ error: 'That task is not a batch' });
      return null;
    }
    return { project, batch };
  }

  app.post('/api/projects/:id/batches/:batchId/members', (req, res) => {
    const found = batchForMembership(req, res);
    if (!found) return undefined;
    const { project, batch } = found;
    const body = req.body || {};
    const ids = Array.isArray(body.task_ids)
      ? [...new Set(body.task_ids.filter((id) => typeof id === 'string' && id))]
      : [];
    if (ids.length < 1) return res.status(400).json({ error: 'task_ids must name at least one task' });
    if (ids.includes(batch.id)) return res.status(400).json({ error: 'The batch parent cannot also be a child' });
    const tasks = ids.map((id) => findTask(project, id));
    if (tasks.some((task) => !task)) {
      return res.status(400).json({ error: 'Every task_id must name an existing task' });
    }
    if (tasks.some((task) => task.is_batch)) {
      return res.status(400).json({ error: 'A batch cannot be nested inside another batch' });
    }
    const foreign = tasks.find((task) => task.batch_parent_id && task.batch_parent_id !== batch.id);
    if (foreign) {
      return res.status(400).json({ error: 'A task already in another batch cannot join this one' });
    }
    // Ids already in this batch are removed first and re-inserted at `index`, so the same call is
    // both "add here" and "move here" — which is what a drag into a position needs.
    const kept = batch.batch_child_ids.filter((id) => !ids.includes(id));
    const at = Number.isSafeInteger(body.index) && body.index >= 0
      ? Math.min(body.index, kept.length)
      : kept.length;
    batch.batch_child_ids = [...kept.slice(0, at), ...ids, ...kept.slice(at)];
    for (const task of tasks) task.batch_parent_id = batch.id;
    normalizeBatchMembership(project);
    renumber(project.tasks);
    storage.save();
    const served = projectWithBatchState(projectAsyncAttention(project));
    res.json(served.tasks.find((task) => task.id === batch.id));
  });

  app.delete('/api/projects/:id/batches/:batchId/members/:taskId', (req, res) => {
    const found = batchForMembership(req, res);
    if (!found) return undefined;
    const { project, batch } = found;
    const child = findTask(project, req.params.taskId);
    if (!child) return res.status(404).json({ error: 'Task not found' });
    if (!batch.batch_child_ids.includes(child.id)) {
      return res.status(400).json({ error: 'That task is not in this batch' });
    }
    batch.batch_child_ids = batch.batch_child_ids.filter((id) => id !== child.id);
    child.batch_parent_id = null;
    // The dissolve rule, same shape as DELETE /tasks/:taskId: one child left is not a batch.
    let dissolved = false;
    if (batch.batch_child_ids.length < 2) {
      dissolved = true;
      const survivor = findTask(project, batch.batch_child_ids[0]);
      if (survivor) survivor.batch_parent_id = null;
      const parentIndex = project.tasks.indexOf(batch);
      if (parentIndex !== -1) project.tasks.splice(parentIndex, 1);
      clearBlockersReferencing(project, batch.id);
    }
    normalizeBatchMembership(project);
    renumber(project.tasks);
    storage.save();
    const served = projectWithBatchState(projectAsyncAttention(project));
    res.json({
      ok: true,
      dissolved,
      batch: dissolved ? null : served.tasks.find((task) => task.id === batch.id),
    });
  });

  app.patch('/api/projects/:id/tasks/:taskId', (req, res) => {
    const project = findProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const task = findTask(project, req.params.taskId);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    const now = Date.now();
    if (expireTaskStuckTimer(task, now)) storage.save();
    const {
      text,
      status,
      is_agent,
      is_task_backlog,
      deep,
      manual_title,
      title_provider,
      provider_kind,
      surface_kind,
      manual_location,
      chat_title,
      context_note,
      auto_context_off,
      prompt_token,
      stuck,
      stuck_until,
      blocking_task_id,
      clear_title,
      done_override,
    } = req.body || {};
    // Validate the whole edit before touching shared task state. In particular,
    // marking done releases dependent tasks and cannot precede a later refusal.
    if (stuck_until !== undefined && stuck_until !== null) {
      if (!Number.isSafeInteger(stuck_until) || stuck_until <= now || stuck_until > 8_640_000_000_000_000) {
        return res.status(400).json({ error: 'Choose a future date and time' });
      }
      const willBeStuck = blocking_task_id || (stuck === undefined ? task.stuck : stuck);
      if (!willBeStuck) {
        return res.status(409).json({ error: 'Task is no longer stuck' });
      }
    }
    let promptText;
    if (prompt_token !== undefined) {
      if (text !== undefined) {
        return res.status(400).json({ error: 'text and prompt_token cannot be patched together' });
      }
      if (
        !prompt_token ||
        !Number.isSafeInteger(prompt_token.index) ||
        prompt_token.index < 0 ||
        typeof prompt_token.content !== 'string'
      ) {
        return res.status(400).json({ error: 'prompt_token requires a non-negative integer index and string content' });
      }
      const update = replacePromptTokenAt(task.text, prompt_token.index, prompt_token.content);
      if (!update.replaced) {
        return res.status(409).json({ error: `prompt token ${prompt_token.index} no longer exists` });
      }
      promptText = update.text;
    }
    if (status !== undefined && !VALID_STATUSES.has(status)) {
      return res.status(400).json({ error: `status must be one of ${[...VALID_STATUSES].join(', ')}` });
    }
    if (done_override !== undefined && typeof done_override !== 'boolean') {
      return res.status(400).json({ error: 'done_override must be a boolean' });
    }
    if (hasOwn(req.body || {}, 'auto_context')) {
      return res.status(400).json({ error: 'auto_context is server controlled' });
    }
    // agy-ide (R17-6a): the watch binding the client showed when it issued a header edit, or null.
    const titleBinding = (req.body || {}).title_binding;
    if (hasOwn(req.body || {}, 'title_binding') && titleBinding !== null && (typeof titleBinding !== 'object' || Array.isArray(titleBinding)
      || ['session_id', 'linked_at'].some(k => titleBinding[k] !== undefined && typeof titleBinding[k] !== 'string'))) {
      return res.status(400).json({ error: 'title_binding must be null or { session_id, linked_at } strings' });
    }
    if ((clear_title || chat_title !== undefined) && hasOwn(req.body || {}, 'title_binding')
      && !claudeTitleEditBindingMatches(task, titleBinding)) return res.status(409).json({ error: 'Task binding changed before the Claude title edit' });
    if ((clear_title || chat_title !== undefined) && hasOwn(req.body || {}, 'title_binding')
      && !codexTitleEditBindingMatches(task, titleBinding)) {
      return res.status(409).json({ error: 'Task binding changed before the Codex title edit' });
    }
    // R18-4: the chat title the client's form opened on (the Add Header field's opening value, or the chat title
    // when the #TITLE editor opened), or null. Validated before any task state changes.
    const titleOpenedWith = (req.body || {}).title_form_opened_with;
    if (hasOwn(req.body || {}, 'title_form_opened_with') && titleOpenedWith !== null && typeof titleOpenedWith !== 'string') {
      return res.status(400).json({ error: 'title_form_opened_with must be null or a string' });
    }
    if (auto_context_off !== undefined && typeof auto_context_off !== 'boolean') {
      return res.status(400).json({ error: 'auto_context_off must be a boolean' });
    }
    let focus;
    if (hasOwn(req.body || {}, 'focus_items') || hasOwn(req.body || {}, 'focus_commands')) {
      try {
        focus = parseFocusPayload(req.body || {});
      } catch (err) {
        return res.status(400).json({ error: err.message });
      }
    }
    if (promptText !== undefined) task.text = promptText;
    if (text !== undefined) {
      // An explicit empty text is allowed: clearing the editor and leaving commits a blank box
      // (the row keeps its checkbox/pills/header). Blank rows already exist via allow_blank.
      task.text = typeof text === 'string' ? text.trim() : '';
    }
    if (status === 'waiting' && task.status === 'todo' && !task.watch_tracking && !task.is_batch
      && task.completed_watch_tracking && !task.watch_finished?.needs_input) {
      // Waiting on a finished chat holds it instead of unlinking it: the done badge goes (as
      // Dismiss does) and the next message to the chat re-arms it through the usual resume path.
      if (task.watch_finished) autoContext.onAcknowledge(task);
      task.watch_finished = null;
      task.paused_watch_tracking = null;
      if (task.completed_watch_tracking.clear_cancelled) task.completed_watch_tracking.clear_cancelled = false;
      task.on_hold_since = task.on_hold_since || nowIso();
    } else if (status !== undefined) {
      task.on_hold_since = null;
      applyTaskStatusChange(task, status);
      if (status === 'done') clearBlockersReferencing(project, task.id);
    }
    if (done_override !== undefined) {
      // The batch popup's "Set to done" pill override. Boolean, toggled by the popup; meaningless
      // (and unread) on a non-batch task but stored uniformly.
      task.done_override = done_override;
    }
    if (is_agent !== undefined) {
      task.is_agent = !!is_agent;
    }
    if (is_task_backlog !== undefined) {
      task.is_task_backlog = !!is_task_backlog;
    }
    if (deep !== undefined) task.deep = deep === true;
    if (manual_title !== undefined) {
      task.manual_title = typeof manual_title === 'string' ? manual_title.trim() : '';
    }
    // Manual "Add Header" provider. A watcher later overwrites this (see watch-link handler). A
    // manual edit clears the auto-detected kind so the brand glyph only shows for watcher-set ones
    // UNLESS the client sends explicit kinds (the "Add Header" modal derives a brand glyph from the
    // provider name and a surface glyph from the chosen platform).
    if (title_provider !== undefined) {
      task.title_provider = typeof title_provider === 'string' ? title_provider.trim() : '';
      if (provider_kind === undefined) task.provider_kind = '';
      if (surface_kind === undefined) task.surface_kind = '';
    }
    if (provider_kind !== undefined) {
      const pk = typeof provider_kind === 'string' ? provider_kind.trim() : '';
      task.provider_kind = ['claude', 'openai', 'cursor', 'gemini', 'grok', 'process'].includes(pk) ? pk : '';
    }
    if (surface_kind !== undefined) {
      const sk = typeof surface_kind === 'string' ? surface_kind.trim() : '';
      // 'terminal' is the "Add Header" platform for a tracked process; the other three are the
      // agent surfaces a watcher stamps. An unknown value clears rather than being stored.
      task.surface_kind = ['cli', 'desktop', 'plugin', 'terminal'].includes(sk) ? sk : '';
    }
    // Location section — same single-field model; a watcher overwrites it on link. A manual edit
    // clears the auto-detected kind so the folder/globe glyph only shows for watcher-set locations.
    if (manual_location !== undefined) {
      task.manual_location = typeof manual_location === 'string' ? manual_location.trim() : '';
      task.location_kind = '';
    }
    // Chat title — the agent's conversation name; a watcher overwrites it on link.
    const chatTitleBefore = String(task.chat_title || '').trim();
    const titleBefore = String(task.title || '').trim();
    // R18-4: a save that submits exactly what its form opened on did not change the chat title. If the chat title
    // changed while the form was open (a native IDE title landed, the IDE renamed the conversation, a relink),
    // the newer value stays. Into an empty chat title the opening value is still written (the Add Header pre-fill).
    const chatTitleOpenedWith = chat_title !== undefined && typeof titleOpenedWith === 'string' ? titleOpenedWith.trim() : undefined;
    const chatTitleSubmitted = typeof chat_title === 'string' ? chat_title.trim() : '';
    const keepNewerChatTitle = chatTitleOpenedWith !== undefined && chatTitleSubmitted === chatTitleOpenedWith
      && chatTitleBefore !== '' && chatTitleBefore !== chatTitleSubmitted;
    if (chat_title !== undefined && !keepNewerChatTitle) {
      task.chat_title = chatTitleSubmitted;
    }
    // Context note — the user's own markdown re-orientation note. Keep whitespace/newlines intact
    // (no trim) so the markdown is preserved exactly as written.
    if (context_note !== undefined) {
      task.context_note = typeof context_note === 'string' ? context_note : '';
    }
    if (auto_context_off !== undefined) {
      task.auto_context_off = auto_context_off;
      if (auto_context_off) autoContext.onTaskOff(task);
    }
    if (stuck !== undefined) {
      if (stuck) task.stuck = true;
      else clearTaskStuck(task);
    }
    if (blocking_task_id !== undefined) {
      task.blocking_task_id = blocking_task_id || null;
      if (task.blocking_task_id) task.stuck = true;
    }
    if (stuck_until === null) delete task.stuck_until;
    else if (stuck_until !== undefined) task.stuck_until = stuck_until;
    if (clear_title) clearTaskTitle(task);
    // agy-ide: a chat title the user changed or cleared wins over the native title refresh from now on, also
    // before the title step lands, for the binding the edit was issued against (R17-6a). The Add Header form
    // saved as is (unchanged, the served IDE title, or its pre-filled task.title) is not an edit (R17-6b), and
    // neither is a save of the value the form opened on, whatever the chat title became meanwhile (R18-4).
    if (clear_title || chat_title !== undefined) {
      noteAgyAppTitleUserEdit(task, { before: chatTitleBefore, after: task.chat_title, cleared: !!clear_title,
        ...(hasOwn(req.body || {}, 'title_binding') ? { binding: titleBinding } : {}),
        ...(chatTitleOpenedWith !== undefined ? { opened: chatTitleOpenedWith, submitted: chatTitleSubmitted } : {}) });
      noteAgyCliTitleUserEdit(task, { before: chatTitleBefore, after: task.chat_title, cleared: !!clear_title,
        ...(hasOwn(req.body || {}, 'title_binding') ? { binding: titleBinding } : {}),
        ...(chatTitleOpenedWith !== undefined ? { opened: chatTitleOpenedWith, submitted: chatTitleSubmitted } : {}) });
      noteClaudeTitleUserEdit(task, { before: chatTitleBefore, after: task.chat_title, cleared: !!clear_title,
        ...(chatTitleOpenedWith !== undefined ? { opened: chatTitleOpenedWith, submitted: chatTitleSubmitted } : {}) });
      noteCodexTitleUserEdit(task, { before: chatTitleBefore, after: task.chat_title, cleared: !!clear_title,
        ...(hasOwn(req.body || {}, 'title_binding') ? { binding: titleBinding } : {}) });
    }
    if (focus) setTaskFocusState(task, focus);
    storage.save();
    res.json(task);
  });

  app.delete('/api/projects/:id/tasks/:taskId', (req, res) => {
    const project = findProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const idx = project.tasks.findIndex((t) => t.id === req.params.taskId);
    if (idx === -1) return res.status(404).json({ error: 'Task not found' });
    const removed = project.tasks[idx];
    revokeContextWatch(removed.watch_tracking || removed.paused_watch_tracking || removed.completed_watch_tracking,removed);
    autoContext.cancel(removed);
    if (removed.is_batch && Array.isArray(removed.batch_child_ids)) {
      for (const child of project.tasks) {
        if (removed.batch_child_ids.includes(child.id)) child.batch_parent_id = null;
      }
    } else if (removed.batch_parent_id) {
      const parent = findTask(project, removed.batch_parent_id);
      if (parent?.is_batch && Array.isArray(parent.batch_child_ids)) {
        parent.batch_child_ids = parent.batch_child_ids.filter((id) => id !== removed.id);
        if (parent.batch_child_ids.length < 2) {
          const survivor = findTask(project, parent.batch_child_ids[0]);
          if (survivor) survivor.batch_parent_id = null;
          const parentIndex = project.tasks.indexOf(parent);
          if (parentIndex !== -1) project.tasks.splice(parentIndex, 1);
        }
      }
    }
    const nextIdx = project.tasks.findIndex((task) => task.id === req.params.taskId);
    if (nextIdx !== -1) project.tasks.splice(nextIdx, 1);
    clearBlockersReferencing(project, req.params.taskId);
    renumber(project.tasks);
    storage.save();
    res.json({ ok: true });
  });

  app.post('/api/projects/:id/tasks/reorder', (req, res) => {
    const project = findProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const { ids } = req.body || {};
    if (!Array.isArray(ids)) return res.status(400).json({ error: 'ids must be an array' });
    if (ids.length !== project.tasks.length) {
      return res.status(400).json({ error: 'ids length does not match task count' });
    }
    // A matching length is not enough: a repeated id used to push the same task
    // twice and silently drop whatever was left out. Require an exact
    // permutation before mutating, the same way project reorder does.
    const byId = new Map(project.tasks.map((t) => [t.id, t]));
    const reordered = [];
    const seenIds = new Set();
    for (const id of ids) {
      if (seenIds.has(id)) return res.status(400).json({ error: `Duplicate task id: ${id}` });
      seenIds.add(id);
      const t = byId.get(id);
      if (!t) return res.status(400).json({ error: `Unknown task id: ${id}` });
      reordered.push(t);
    }
    project.tasks = reordered;
    renumber(project.tasks);
    storage.save();
    res.json({ ok: true });
  });

  app.post('/api/projects/:id/tasks/:taskId/move', (req, res) => {
    const source = findProject(req.params.id);
    const destination = findProject(req.body?.destination_project_id);
    if (!source || !destination) return res.status(404).json({ error: 'Project not found' });
    if (source === destination) return res.status(400).json({ error: 'Choose a different project' });
    const task = findTask(source, req.params.taskId);
    if (!task) return res.status(404).json({ error: 'Task not found in source project' });

    const moved = [task, ...batchChildren(source, task)];
    const ids = new Set(moved.map(row => row.id));
    if (destination.tasks.some(row => ids.has(row.id))) {
      return res.status(409).json({ error: 'A moved task already exists in the destination project' });
    }

    // A link prepared for the source project must finish or retry against the destination.
    for (const row of moved) pendingWatchLinkOwners.delete(row);
    source.tasks = source.tasks.filter(row => !ids.has(row.id));
    destination.tasks.push(...moved);
    for (const row of moved) clearBlockersReferencing(source, row.id);
    const destinationIds = new Set(destination.tasks.map(row => row.id));
    for (const row of moved) {
      if (row.blocking_task_id && !destinationIds.has(row.blocking_task_id)) {
        clearTaskStuck(row);
      }
    }
    normalizeBatchMembership(source);
    normalizeBatchMembership(destination);
    renumber(source.tasks);
    renumber(destination.tasks);
    storage.save();
    res.json({ ok: true });
  });

  app.post('/api/projects/:id/focus', async (req, res) => {
    const project = findProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    normalizeProjectShape(project);
    if (IS_LITE) return res.json(await runLiteFocus(project));
    if (project.workspace_commands.length === 0) {
      return res.json({ ok: false, error: 'No workspace launch target set' });
    }
    const result = await runFocusCommands(normalizeTaskFocusCommandsForRun(project.workspace_commands));
    res.json(result);
  });

  app.post('/api/projects/:id/tasks/:taskId/focus', async (req, res) => {
    const project = findProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const task = findTask(project, req.params.taskId);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    normalizeTaskShape(task, { replayDesktopCowork, replayChatGptWorkLocal });
    if (IS_LITE) return res.json(await runLiteFocus(project, task));
    if (task.focus_commands.length === 0) {
      return res.json({ ok: false, error: 'No task focus target set' });
    }
    const commands = normalizeTaskFocusCommandsForRun(task.focus_commands);
    const result = await runFocusCommands(commands);
    res.json(result);
  });

  app.post('/api/projects/:id/workspace', async (req, res) => {
    const project = findProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    normalizeProjectShape(project);
    if (IS_LITE) return res.json(await runLiteFocus(project));
    if (project.workspace_commands.length === 0) {
      return res.json({ ok: false, error: 'No workspace launch target set' });
    }
    const result = await runFocusCommands(normalizeTaskFocusCommandsForRun(project.workspace_commands));
    res.json(result);
  });

  app.use(express.static(path.join(__dirname, 'public')));

  app.use((err, req, res, _next) => {
    console.error('[server] error:', err);
    res.status(500).json({ error: err.message || 'Internal server error' });
  });

  function adoptServer(server, prebound = false) {
    if (prebound && !server.listening) throw new Error('Cannot adopt an unbound Orchestra listener');
    let desktopCoworkObserver;
    const startSources = () => {
      desktopCoworkObserver = startDesktopCoworkObserver({
        executable: process.env.ORCHESTRA_DESKTOP_COWORK_OBSERVER,
        onObservation: desktopCoworkTracker.onNativeObservation,
      });
      coworkCommandCancelSource?.start();
      coworkMonitorStopSource?.start();
    };
    browserCoworkCaptureServer = server;
    server.once('close', () => {
      desktopCoworkObserver?.close();
      coworkCommandCancelSource?.close();
      coworkMonitorStopSource?.close();
      claudeCoworkHookTracker?.close?.();
    });
    server.once('close', cloudCoworkQueryMetadata.close);
    server.once('close', grokAccountPeriod.close);
    server.once('close', agyCliAccountLimits.close);
    if (coworkSsePermissionsView) server.once('close', () => coworkSsePermissionsView.close());
    if (currentChildPermissionView) server.once('close', () => currentChildPermissionView.close());
    server.once('close', chatGptServerFeed.close);
    server.once('close', () => {
      if (browserCoworkCaptureServer === server) {
        browserCoworkCaptureServer = null;
        browserCoworkQuotaCapture?.close();
        browserCoworkQuotaCapture = null;
      }
      browserCoworkBodyCapture.close();
      claudeHubTracker?.close?.();
    });
    if (prebound) startSources();
    else server.once('listening', startSources);
    return server;
  }
  const expressListen = app.listen;
  app.listen = function (...args) { return adoptServer(expressListen.apply(this, args)); };

  codeServingContext.complete();
  return { app, adoptServer, recoveryNotice, browserChatStore, desktopCoworkTracker, claudeHubTracker, claudeCoworkHookTracker, refreshCoworkHookContent:()=>coworkHookContentStore?.refresh(), coworkCommandCancelSource, coworkMonitorStopSource, productionRecordingObserver, claudeCloudCoworkTracker, cloudCoworkQueryMetadata, grokAccountPeriod, agyCliAccountLimits,
    chatGptServerTracker, chatGptSubagentTurnsLive, chatGptConversationLive, geminiHookIngest, autoContextUsage, claudeContextProducer,
    claudeDesktopContextIntegration: restoreDesktopContext,
    agyHookScriptUpgrader, onClaudeCliContextGateTransition, claudeNativeTitles, agyAppNativeTitles, agyCliNativeTitles,
    readIndependentCurrentPermissionBodyFacts,
    readIndependentBrowserCoworkPermissionBodyFacts:browserCoworkBodyCapture.readIndependentFacts,
    captureBrowserCoworkPermissionBodyCheckpoint:browserCoworkBodyCapture.capture,
    readIndependentBrowserCoworkQuotaFacts:(...args)=>currentBrowserCoworkQuotaCapture().readIndependentSourceFacts(...args),
    currentIndependentBrowserCoworkQuotaFacts:receipt=>browserCoworkQuotaCapture?.currentIndependentSourceFacts(receipt)===true,
    captureBrowserCoworkQuotaCheckpoint:input=>currentBrowserCoworkQuotaCapture().capture(input) };
}

// O45: the desktop app's process id while it is this backend's parent (set once by main()).
let desktopBackendParent = null;

async function main({ autoContextRunBackend, onIdeAgentRunsPhase, onCodeSourceDiagnostic, grokAccountPeriodReader } = {}) {
  assertReservedDevLaunch({ port: DEFAULT_PORT });
  // electron/main.cjs marks the backend it starts. Read it once, and keep it from the programs this server
  // starts, so none of them takes itself for the desktop app's backend. The app restarts this backend only
  // while it is still the parent: an app that quit or crashed leaves an orphan nobody would restart, and
  // an orphan's parent is process 1 (launchd).
  desktopBackendParent = process.env.ORCHESTRA_DESKTOP_BACKEND === '1' && process.ppid > 1 ? process.ppid : null;
  delete process.env.ORCHESTRA_DESKTOP_BACKEND;
  await storage.load();
  normalizeStateShape();
  // Port zero asks the kernel to choose a port for the actual listener. Keep
  // that listener bound while initializing the app with the assigned port.
  const starting = (_req, res) => { res.statusCode = 503; res.end(); };
  const ephemeralServer = DEFAULT_PORT === 0 ? http.createServer(starting) : null;
  try {
    let port;
    if (ephemeralServer) {
      const listening = once(ephemeralServer, 'listening');
      ephemeralServer.listen(0, HOST);
      await listening;
      port = ephemeralServer.address().port;
      if (port === 47823 || port === 47824) throw new Error(`Ephemeral selection returned reserved Orchestra port ${port}`);
    } else {
      port = await findPort(DEFAULT_PORT);
    }
    await storage.writeConfig({
      port,
      host: HOST,
      started_at: nowIso(),
      pid: process.pid,
      ...(process.env.ORCHESTRA_DEV_LIFECYCLE
        ? {
            lifecycle_kind: process.env.ORCHESTRA_DEV_LIFECYCLE,
            lifecycle_id: process.env.ORCHESTRA_DEV_LIFECYCLE_ID,
            source_root: process.env.ORCHESTRA_DEV_SOURCE_ROOT,
          }
        : {}),
    });
    const built = buildApp(port, { autoContextRunBackend, onIdeAgentRunsPhase, onCodeSourceDiagnostic,
      ...(grokAccountPeriodReader === undefined ? {} : { grokAccountPeriodReader }) });
    return startMainBoard(built, port, ephemeralServer, starting);
  } catch (error) {
    if (ephemeralServer?.listening) {
      await new Promise(resolve => {
        ephemeralServer.close(resolve);
        ephemeralServer.closeAllConnections();
      });
    }
    throw error;
  }
}

function runLiteFocus(project, task = null) {
  const { portableFocusCommands } = require('./lib/lite_linux');
  const { commands, unsupported } = portableFocusCommands(project, task);
  if (unsupported.length) return { ok: false, error: unsupported.join(' ') };
  if (!commands.length) return { ok: false, error: 'No focus target set' };
  return runFocusCommands(commands);
}


function liteTerminalLogDir() {
  return process.env.ORCHESTRA_TERMINAL_LOG_DIR || path.join(storage.DATA_DIR, 'terminal-logs');
}

function startMainBoard(built, port, ephemeralServer, starting) {
  const { app, adoptServer, browserChatStore, desktopCoworkTracker,
    chatGptServerTracker, geminiHookIngest, agyHookScriptUpgrader,
    autoContextUsage, onClaudeCliContextGateTransition, claudeNativeTitles, agyAppNativeTitles, agyCliNativeTitles } = built;
  // The local agy hook script: checked now and re-checked every 6 h (the upgrader rate-limits the
  // 10-minute tick) (W92).
  agyHookScriptUpgrader.noteLocal();
  setInterval(() => { agyHookScriptUpgrader.noteLocal(); }, 10 * 60 * 1000).unref();
  // O45: the cause. macOS strands an idle thread-pool worker and, once it is far enough behind, wakes no
  // worker at all; waking every worker every 30 s keeps any from falling behind (lib/thread_pool_refresh.js).
  startThreadPoolRefresh();
  // O45: notice when file access stops, save without it, and restart or say so (lib/file_access_watchdog.js).
  startFileAccessGuard({ dataDir: storage.DATA_DIR, storage, notices: built.recoveryNotice,
    saveHistory: () => liveFeedService.flushHistory(),
    desktop: () => desktopBackendParent !== null && process.ppid === desktopBackendParent });
  const localAgyCliLogOffsets = new Map();
  const localAgyCliPermissionOffsets = new Map();
  const localAgyCliLogPermissionOffsets = new Map();
  const localAgyAppCancelState = new Map();
  const localAgyAppPermissionState = new Map();
  const localAgyAppLanguageServerCancelState = {};
  const localAgyAppPermissionSinceMs = Date.now();
  const localAgyAppCancelSinceMs = Date.now();
  // W48/R24-5: a cancel that consults the local pending-gate probe (only the language-server fallback
  // lines, 'context_canceled' and 'hook_killed'; every DB, CLI and explicit cancel overrides the guard)
  // while the conversation DB cannot be read (a -wal without a -shm) is DEFERRED, not dropped: the
  // local AGY poll retries it (retryDeferredGeminiCancels) and the normal guard decides once the DB
  // reads. Only a NEW turn opening for the conversation after the deferral (the hook store's
  // agy_turn_opened_at or agy_last_fresh_generation_at, R24-8) drops it, so it never lands on a turn the
  // hooks show as newer; late hooks of the cancelled turn itself (PostToolUse, PostInvocation) do not.
  // Still unreadable after AGY_CANCEL_UNKNOWN_GATE_MAX_MS, the base fail-open applies (an unreadable DB
  // is not a pending gate; a gate the hook store knows still defers). Diagnostics are rate-limited per
  // conversation.
  const AGY_CANCEL_UNKNOWN_GATE_MAX_MS = 10_000;
  const AGY_CANCEL_GUARD_DIAGNOSTIC_MS = 60_000;
  const deferredGeminiCancels = new Map(); // sid -> { conversationId, since }
  const cancelGuardDiagnosticAt = new Map(); // `${sid}:${kind}` -> last diagnostic ms
  // When the conversation's newest local turn opened, per the hook store (ms; 0 when unknown).
  const localTurnOpenedMs = (sid) => geminiHookStore.listSnapshots()
    .filter((snap) => snap && !snap.remote_host && !snap.host && normalizeSessionId(snap.session_id) === sid)
    .reduce((max, snap) => Math.max(max, Date.parse(snap.agy_turn_opened_at || '') || 0,
      Date.parse(snap.agy_last_fresh_generation_at || '') || 0), 0);
  const cancelGuardDiagnostic = (sid, kind, text) => {
    const nowMs = Date.now();
    const key = `${sid}:${kind}`;
    const last = cancelGuardDiagnosticAt.get(key);
    if (last !== undefined && nowMs - last < AGY_CANCEL_GUARD_DIAGNOSTIC_MS) return;
    cancelGuardDiagnosticAt.set(key, nowMs);
    if (cancelGuardDiagnosticAt.size > 256) cancelGuardDiagnosticAt.delete(cancelGuardDiagnosticAt.keys().next().value);
    console.warn(`[agy] cancel guard ${sid.slice(0, 8)}: ${text}`);
  };

  // `signal` (optional): the reader's cancel signal; a DB reader's step facts ride on the body (R11-1).
  // `unknownGateSince` (W48/R24-5): the first deferral time of a retried cancel.
  const applyGeminiCancelSnapshot = async ({ conversationId, overridePendingGate = false, signal = null, unknownGateSince = null }) => {
    if (!conversationId) return 0;
    const sid = normalizeSessionId(conversationId);
    if (sid) {
      let appHasPendingPermission = false;
      if (!overridePendingGate) {
        const pending = await agyLocalSessionPendingPermission(sid);
        if (pending === null) {
          const nowMs = Date.now();
          const since = Number.isFinite(unknownGateSince) ? unknownGateSince : (deferredGeminiCancels.get(sid)?.since ?? nowMs);
          if (nowMs - since < AGY_CANCEL_UNKNOWN_GATE_MAX_MS) {
            deferredGeminiCancels.set(sid, { conversationId, since });
            cancelGuardDiagnostic(sid, 'deferred', 'conversation DB not readable (-wal without -shm); cancel deferred');
            return 0;
          }
          cancelGuardDiagnostic(sid, 'applied', `conversation DB still not readable after ${AGY_CANCEL_UNKNOWN_GATE_MAX_MS} ms; applying the cancel`);
        }
        appHasPendingPermission = pending === true;
      }
      if (
        shouldDeferGeminiCancelForPendingGate({
          conversationId: sid,
          overridePendingGate,
          snapshots: geminiHookStore.listSnapshots(),
          appHasPendingPermission,
        })
      ) {
        return 0;
      }
    }
    const result = geminiHookStore.ingestEvent(agyAppCancelHookBody(conversationId, {
      ...(signal ? agyCancelSignalStepFacts(signal) : {}),
    }));
    if (!result.ok || !result.snapshot) return 0;
    const completed = applyGeminiHookCompletion(
      () => storage.getState(),
      (task) => {
        completeWatchTask(task);
      },
      result.snapshot,
      geminiHookApplyOptions()
    );
    if (completed > 0) await storage.save();
    return completed;
  };

  // W48/R24-5: retry each deferred cancel once per local AGY poll, unless a new turn of its conversation
  // opened after it was deferred (R24-8).
  const retryDeferredGeminiCancels = async () => {
    for (const [sid, entry] of [...deferredGeminiCancels]) {
      deferredGeminiCancels.delete(sid);
      if (localTurnOpenedMs(sid) > entry.since) continue;
      await applyGeminiCancelSnapshot({ conversationId: entry.conversationId, unknownGateSince: entry.since });
    }
  };

  // Only genuine app conversations: agy_agent_kind is DB-resolved (lib/agy_frontend.js), so a
  // Cursor-plugin (source 22), IDE or unattributed conversation is never picked for app LS signals.
  const pickRecentLocalAgyAppConversation = (notBeforeMs = 0) => {
    const snaps = geminiHookStore
      .listSnapshots()
      .filter((snap) => {
        if (!snap || snap.remote_host || snap.agy_agent_kind !== 'app') return false;
        if (!snap.session_id) return false;
        const updatedMs = Date.parse(snap.updated_at || '') || 0;
        return !notBeforeMs || updatedMs >= notBeforeMs;
      });
    snaps.sort((a, b) => (Date.parse(b.updated_at || '') || 0) - (Date.parse(a.updated_at || '') || 0));
    return snaps[0]?.session_id || '';
  };

  const applyLocalAgyAppPermissionSignals = async (events, stillCurrent = () => true) => {
    if (!stillCurrent()) return;
    const localGeminiCompleted = await applyAgyPermissionObservationBatches(events, {
      // Ingest every source row in original order. The shared batch helper delays only the
      // production observation below; the store still receives the complete source history and the
      // hook tap preserves every receipt for capture/debug replay.
      ingest: async (signal) => {
        if (!stillCurrent()) return null;
        // The cli log's own queue closes (AskQuestion response, removed list, pruned) close a held 1.5.14 queue entry.
        if (signal?.kind === 'approval_queue_closed') { geminiHookStore.closeAgyQueuedApproval(signal); return null; }
        const body = agyAppSignalToGeminiHookBody(signal);
        if (!body) return null;
        if (body.agy_permission_awaits_own_tool !== true) {
          hookEventLog.push('gemini', body);
          return geminiHookStore.ingestEvent(body);
        }
        // A 1.5.14 queued child step: tapped only once the store opens it as a permission (never for a question).
        const result = geminiHookStore.ingestEvent(body);
        if (!result?.agy_queued_approval) { const { agy_permission_awaits_own_tool: _f, ...open } = body; hookEventLog.push('gemini', open); }
        return result?.agy_queued_approval ? null : result;
      },
      // For a complete source-declared batch this runs once per exact conversation with that
      // conversation's final snapshot. Missing/conflicting batch identity takes the legacy
      // one-row/one-observation path inside applyAgyPermissionObservationBatches.
      observe: async (result) => {
        if (!stillCurrent() || !result?.ok || !result.snapshot) return 0;
        return applyGeminiHookCompletion(
          () => storage.getState(),
          (task) => {
            completeWatchTask(task);
          },
          result.snapshot,
          geminiHookApplyOptions()
        );
      },
    });
    if (localGeminiCompleted > 0) await storage.save();
  };
  // Local native input/cancel observations must keep polling while an SSH reader is stalled.
  // Keep their ordering and one in-flight pass, independently of the remote transport.
  const pollLocalAgySignals = async () => {
    try {
      const out = await readLocalAgyCliCancelSignals(localAgyCliLogOffsets);
      let localGeminiCompleted = 0;
      for (const signal of out.events || []) {
        if (!signal?.conversationId) continue;
        localGeminiCompleted += await applyGeminiCancelSnapshot({
          conversationId: signal.conversationId,
          overridePendingGate: true,
        });
      }
      if (localGeminiCompleted > 0) await storage.save();
    } catch {
      // Keep polling despite local log read errors.
    }
    try {
      const out = await readLocalAgyCliDbPermissionSignals(localAgyCliPermissionOffsets);
      await applyLocalAgyAppPermissionSignals(out.events);
    } catch {
      // Keep polling despite local agy CLI DB read errors.
    }
    try {
      // The DB poll above is lossy/laggy for a fast-answered gate: the status=9 "requested" row is
      // overwritten with the grant inside one ~1s poll window, so the request edge is never seen
      // (read_file gates especially auto-resolve fast). agy-cli also writes an append-only
      // "Surfacing tool confirmation: …" request line (and "Responding … stepIdx=N" grant) to its
      // cli-*.log the instant a gate surfaces — one per real gate, repaint-proof and step-indexed.
      // Read those additively so a gate the DB drops or lags is still surfaced as needs-input. Same
      // conversion + apply path (agyAppSignalToGeminiHookBody maps the permission_requested/_granted
      // kinds), and a gate both sources see is idempotent in the hook store (pending stays
      // pending/clears once). Separate offset map from the cancel reader so the two log scans don't
      // consume each other's bytes.
      const out = await readLocalAgyCliPermissionSignals(localAgyCliLogPermissionOffsets);
      await applyLocalAgyAppPermissionSignals(out.events);
    } catch {
      // Keep polling despite local agy CLI log read errors.
    }
    try {
      const out = await readLocalAgyAppPermissionSignals(localAgyAppPermissionState, {
        sinceMs: localAgyAppPermissionSinceMs,
      });
      await applyLocalAgyAppPermissionSignals(out.events);
    } catch {
      // Keep polling despite local app DB read errors.
    }
    try {
      const out = await readLocalAgyAppCancelSignals(localAgyAppCancelState, {
        sinceMs: localAgyAppCancelSinceMs,
      });
      for (const signal of out.events || []) {
        await applyGeminiCancelSnapshot({
          conversationId: signal.conversationId,
          overridePendingGate: signal.kind === 'context_canceled_by_user' || signal.kind === 'cancel_in_progress',
          signal,
        });
      }
    } catch {
      // Keep polling despite local app cancel DB/WAL read errors.
    }
    try {
      const out = await readLocalAgyAppLanguageServerCancelSignals(localAgyAppLanguageServerCancelState);
      for (const signal of out.events || []) {
        if (signal.kind === 'stop_hook_executing') continue;
        const conversationId =
          signal.conversationId ||
          pickRecentLocalAgyAppConversation(Date.now() - 120_000);
        if (!conversationId) continue;
        await applyGeminiCancelSnapshot({
          conversationId,
          overridePendingGate: signal.kind === 'cancel_in_progress',
        });
      }
    } catch {
      // Keep polling despite local app language_server cancel read errors.
    }
    try {
      // W48/R24-5: cancels deferred while their conversation DB could not be read.
      if (deferredGeminiCancels.size) await retryDeferredGeminiCancels();
    } catch {
      // Keep polling despite a deferred cancel failure.
    }
    try {
      // W48/R24-2: watch-link pending-gate checks that could not read the conversation DB yet.
      if (geminiLinkPermissionRechecks.size) await recheckGeminiLinkPermissions(geminiHookApplyOptions());
    } catch {
      // Keep polling despite a link re-check failure.
    }
  };
  const grokNativeIdentityReader = require('./lib/grok_native_identity').createGrokNativeIdentityReader();
  const poller = createWatchPoller({
    prepareClaudeCliQuestionResume: (task, watch, boundaryMs) =>
      liveFeedService.prepareClaudeCliQuestionResume(task, watch, boundaryMs),
    pumpCodexPluginQuestion: (id,watch,scope) => codexBackgroundAdapter.pump(id,watch,scope),
    onClaudeCliContextGateTransition,
    getState: () => storage.getState(),
    save: () => storage.save(),
    applyTaskStatusChange,
    readDesktopCoworkSnapshot: worker => desktopCoworkTracker.snapshot(worker),
    readChatGptServerSnapshot: (threadId, options) => chatGptServerTracker.snapshot(threadId, options),
    findBrowserChatSnapshot: (provider, conversation_id, tab_id) =>
      browserChatStore.findSnapshot(provider, conversation_id, tab_id),
    isBrowserChatDeepResearchInFlight: (provider, conversation_id) =>
      browserChatStore.isDeepResearchInFlight(provider, conversation_id),
    // browser-grok terminal-shape cancel classifier (lib/browser_chat.js): done | cancelled | pending.
    resolveBrowserGrokClear: (provider, conversation_id, snapshot) =>
      browserChatStore.resolveBrowserGrokClear(provider, conversation_id, snapshot),
    getClaudeCompletionHint: (ideTracking) => claudeHookStore.getCompletionHintForTracking(ideTracking),
    getClaudePermissionHint: (ideTracking) => claudeHookStore.getPermissionHintForTracking(ideTracking),
    settleClaudeDesktopPermissionDenial: claudeHookStore.settleDesktopPermissionDenial,
    claudeCli317ChildCompletionSource,
    isClaudeStopDebouncePending: (ideTracking) => claudeHookStore.isStopDebouncePending(ideTracking),
    getClaudeHookActivityHint: (ideTracking, options) =>
      claudeHookStore.getHookActivityHintForTracking(ideTracking, options),
    isClaudePermissionCompletionHintStale: (ideTracking, hint) =>
      claudePermissionCompletionHintIsStale(ideTracking, hint),
    getCodexCompletionHint: (ideTracking) => codexHookStore.getCompletionHintForTracking(ideTracking),
    // GATE-ANSWERED resume (capture contract codex v2). No hook fires when the user ANSWERS a codex
    // permission gate — PreToolUse → PermissionRequest → [click, silence] → PostToolUse — so a
    // hook-only clear lands one command-duration late (~100s on the gauntlet's gated rows). The
    // codex core logs its own approval Submission at the click; lib/codex_approval_log reads it.
    //
    // THIS WIRING IS THE POINT. Until now the dep existed only in the replay harness, so replay
    // resumed at the answer while the live server still waited for PostToolUse — the signal was
    // promoted, graded, and never actually attached to production (F100). Replay measuring a
    // behaviour production does not have is the parity trap, not a fix.
    //
    // Matched by IDENTITY only — the row's approval_id is byte-identical to the gate's tool_use_id.
    // A turn_id fallback was tried and REVERTED: a turn holds several simultaneous gates (F106), so
    // it resumed gates that were never answered — on t7-official4 it took the replay from 2 failing
    // gates to 7, one of them resuming 172s EARLY. Coverage counting ("does this gate's turn have
    // an approval row") is not the same question as "is this row THIS gate's answer".
    //
    // The local db is this machine's codex core, so an ssh watch's agent is never looked up in it
    // (SSH tracking was removed: null, so the gate holds). The window starts at the pause, which keeps
    // the query on the ts index and off the ~1GB table scan.
    getCodexApprovalAnswer: (ideTracking, { pausedAtMs } = {}) => {
      const gateToolId = ideTracking?.clear_tool_use_id || '';
      if (!gateToolId) return null;
      if (!Number.isFinite(pausedAtMs)) return null;
      if (ideTracking?.source === 'ssh') return null;
      const { rows, error } = readCodexApprovals({ sinceMs: pausedAtMs });
      if (error || !rows.length) return null;
      const hit = rows.find((r) => r.approval_id === gateToolId);
      if (!hit) return null;
      return { generating: true, updated_at: new Date(hit.t_ms).toISOString(), decision: hit.decision || '' };
    },
    // The Codex-family hold policy the poller's holds apply (hold-v2: sub-agents hold to their own
    // end, background jobs hold the settle window, a heartbeat yield only settles).
    codexHoldPolicy: CODEX_HOLD_POLICY,
    getCodexBackgroundRunning: (ideTracking, taskId) => codexBackgroundRunningCount(ideTracking, taskId),
    // Heartbeat hold for the codex done-clear: a pending self-scheduled near-future wakeup means
    // the Stop was a yield, not a finish (codex-desktop background-wakeup false-clear).
    isCodexHeartbeatDoneHoldActive: (ideTracking) => codexHookStore.hasPendingHeartbeat(ideTracking, { holdPolicy: codexWakeupPolicyFor(ideTracking) }),
    // While the wake turn runs, a stale transcript snapshot must not clear via the fallback.
    isCodexHeartbeatWakeActive: (ideTracking) => codexHookStore.isHeartbeatWakeActive(ideTracking),
    // Sub-agent hold inputs for the codex done-clear (lib/watch_tracker codexSubagentDoneHoldActive):
    // hooks report which sub-agents are active; the parent rollout transcript reports which have
    // completed (<subagent_notification>).
    getCodexSubagentActivity: (ideTracking) => codexHookStore.getSubagentActivity(ideTracking),
    // Notified-ids channel. Local watches read their own rollout file. SSH tracking was removed: an
    // ssh watch reads nothing (null, so the SubagentStop hook and the 30s quiet backstop keep the hold),
    // and never a local file.
    getCodexSubagentNotifiedIds: async (ideTracking) => {
      if (!ideTracking.transcript_path) return null;
      if (ideTracking.source === 'ssh') return null;
      const state = await codexSubagentStateSince(ideTracking.transcript_path);
      return state.notified;
    },
    // hold-v2: the sub-agents the parent rollout shows started and not handed back (in flight before their own
    // SubagentStart hook lands). Same file as the notified ids above; an ssh watch reads nothing (null).
    getCodexSubagentInFlightIds: async (ideTracking) => {
      if (!ideTracking.transcript_path) return null;
      if (ideTracking.source === 'ssh') return null;
      return (await codexSubagentStateSince(ideTracking.transcript_path)).in_flight;
    },
    // Worker-rollout liveness: a hookless spawn_agent worker (desktop) is only observable via its
    // own rollout file (found by agent id). Local watches read the local sessions root.
    getCodexSubagentRolloutStatus: async (ideTracking, agentId) => {
      // SSH tracking was removed: the poller still keeps an SSH watch, so never read a LOCAL rollout for it.
      if (ideTracking?.source === 'ssh') return null;
      return codexAgentRolloutFacts(agentId);
    },
    // ChatGPT Work sub-agent permission requests (Megalist C15): Work has no hooks, so a child's
    // escalation is only in the child's own rollout. Null for every binding that is not a local
    // surface-less Work parent (lib/codex_work_child_gate.js), so no other codex surface reads it.
    getCodexWorkChildGates: (ideTracking) => (ideTracking?.source === 'ssh'
      ? null
      : require('./lib/codex_work_child_gate').readCodexWorkChildGates(ideTracking)),
    // ChatGPT Work parent-early-done (Megalist C15): the same files, read when the parent's turn
    // has finished, hold its done while a child of that turn is still working in its own rollout
    // (watch_tracker codexWorkChildDoneHoldActive). Null for every other binding, like the gates.
    getCodexWorkChildDoneHold: (ideTracking) => (ideTracking?.source === 'ssh'
      ? null
      : require('./lib/codex_work_child_gate').readCodexWorkChildDoneHold(ideTracking, { holdPolicy: CODEX_HOLD_POLICY })),
    // Gemini deps come from one shared builder (lib/gemini_poller_deps.js) so the live
    // server and signal replay can't drift. The transcript predicates below are the
    // server's live file/ssh reads; replay injects its in-memory equivalents.
    ...buildGeminiPollerDeps({
      hookStore: geminiHookStore,
      hooksEnabled: true,
      transcriptEnabled: true,
      primaryDoneOnly: AGY_PRIMARY_DONE_ONLY,
      holdPolicy: AGY_HOLD_POLICY,
      dbStatus: agyDbStatusTracker,
      // Per-watch DB-channel routing: ssh watches read no DB (SSH tracking was removed), local watches
      // keep the local cached-sqlite tracker.
      dbStatusForWatch: (wt) =>
        wt?.source === 'ssh'
          ? null
          : agyDbStatusTracker,
      subAgentIds: geminiCollectSubAgentIds,
      childSummaryState: (wt, ids) => agyChildSummaryTracker.read(wt, ids),
      readAppNativeDone: createAgyAppNativeDoneReader(),
      observeAppNativeDone: (watch, { task_id }, facts) => productionRecordingObserver?.('background-native-source', {
        task_id, source_kind: AGY_APP_NATIVE_DONE_SOURCE, facts,
        watch_binding_sha256: require('node:crypto').createHash('sha256')
          .update(require('./lib/live_feed_archive_store').bindingKeyForWatch(watch)).digest('hex'),
      }),
      transcriptCancelLocal: (ideTracking) =>
        ideTracking.transcript_path
          ? geminiTaskCancelledSince(ideTracking.transcript_path, ideTracking.linked_at)
          : false,
      transcriptDoneLocal: (ideTracking) =>
        ideTracking.transcript_path
          ? geminiTaskCompletedSince(ideTracking.transcript_path, ideTracking.linked_at)
          : false,
    }),
    // Resume detection for paused (needs-input) coding-agent watches (local transcripts).
    // Completed local Codex CLI/Desktop/plugin watches re-arm from the bound rollout's own
    // task_started (a reply to an async question that starts a new native turn never re-arms
    // through the hook). An SSH watch gets no remote reader (SSH tracking was removed), so the
    // generation reader answers it null and never reads a local file for it.
    shouldResumeCompletedCodexWatch: (tracking) => require('./lib/codex_completed_watch_generation')
      .readCodexCompletedWatchGeneration(tracking),
    shouldResumeCodexWatch: (ideTracking) => {
      if (!ideTracking.transcript_path) return null;
      // SSH tracking was removed: the poller still keeps an SSH watch, so never read a LOCAL transcript for it.
      if (ideTracking.source === 'ssh') return null;
      return codexWatchActiveGenerationSince(ideTracking.transcript_path);
    },
    shouldResumeClaudeWatch: (ideTracking) => {
      if (!ideTracking.transcript_path) return null;
      // SSH tracking was removed: the poller still keeps an SSH watch, so never read a LOCAL transcript for it.
      if (ideTracking.source === 'ssh') return null;
      return claudeWatchActiveGenerationSince(ideTracking.transcript_path);
    },
    // grok resume + done→working re-arm: active-generation classification of the session's LIVE
    // events.jsonl (lib/grok_session_tracker) — the same shape as cowork's audit classifier.
    // Local grok native name + latest human prompt for an active/paused/completed binding.
    readGrokNativeIdentity: grokNativeIdentityReader.read,
    shouldResumeGrokWatch: (ideTracking, options) =>
      ideTracking.source === 'ssh' ? null
        : ideTracking.session_dir ? grokWatchActiveGenerationSince(ideTracking.session_dir, options) : null,
    onIdeAgentWatchComplete: (ideTracking) => {
      // Synthesize a Stop event so the hook store snapshot is marked done even if the
      // remote Stop hook POST never arrived (e.g. curl --max-time 1 timed out on cancel).
      if (ideTracking.provider === 'claude' && (ideTracking.session_id || ideTracking.transcript_path)) {
        claudeHookStore.ingestEvent({
          event_name: 'Stop',
          session_id: ideTracking.session_id || '',
          transcript_path: ideTracking.transcript_path || '',
          remote_host: ideTracking.host || '',
        });
      } else if (ideTracking.provider === 'codex' && (ideTracking.session_id || ideTracking.transcript_path)) {
        codexHookStore.ingestEvent({
          event_name: 'Stop',
          session_id: ideTracking.session_id || '',
          transcript_path: ideTracking.transcript_path || '',
          remote_host: ideTracking.host || '',
        });
      }
    },
    // `detail` (L9): the poller hands in an out-object and the transcript scan reports the OPEN
    // gate's own call_id on it, so a transcript-first pause records the gate's identity instead of
    // ''. undefined homeDir keeps codexWatchShouldClearSince's os.homedir() default.
    shouldCompleteCodexWatch: (ideTracking, detail) =>
      codexWatchShouldClearSince(ideTracking.transcript_path, ideTracking.linked_at, undefined, { detail, holdPolicy: codexWakeupPolicyFor(ideTracking) }),
    shouldCompleteClaudeWatch: (ideTracking) => shouldCompleteClaudeWatchFromTranscript(ideTracking),
    shouldClaudePausedWatchCancel: (ideTracking, pausedAtIso) =>
      claudePausedWatchShouldCancel(ideTracking, pausedAtIso),
    readClaudeDesktopCompletion: (watch) => {
      const classify = raw => claudeDesktopTranscriptCompletion(raw, watch);
      return shouldCompleteClaudeWatchFromTranscript(watch, classify);
    },
    getClaudeDesktopCancellationHooks: () => hookEventLog.since('claude'),
    canReadClaudeDesktopCancellationChildren,
    // grok status flips ride the LIVE events.jsonl: '' keep waiting · 'permission'/'question' =
    // needs-input with the honest gate kind · 'cancelled' · 'done' (see grok_session_tracker).
    shouldCompleteGrokWatch: (ideTracking, detail) =>
      // Local and SSH: hold policy v2 (grokBackgroundPolicyForWatch): background commands hold only the
      // 15 s stop hold, then Done beside the census; an open sub-agent holds with no silence bound.
      // Local and SSH: the producer-gone release (SSH holder checks run on the remote host).
      ideTracking.source === 'ssh' ? false
        : ideTracking.session_dir ? grokTurnCompletedSince(ideTracking.session_dir, ideTracking.linked_at,
          { backgroundPolicy: grokBackgroundPolicyForWatch(ideTracking), workSinceIso: grokWatchWorkSince(ideTracking), producerLiveness: grokProducerLiveness,
            producerLivenessKey: detail?.task_id || '', producerLivenessTaskId: detail?.task_id || '', releaseDetail: detail }) : false,
  });
  poller.start();
  if (IS_LITE) {
    const syncFocus = wrapNonOverlapping(async () => {
      if (await require('./lib/lite_auto_focus').reconcileLiteAutoFocus(storage.getState())) storage.save();
    });
    setInterval(() => syncFocus().catch(() => {}), 3000).unref();
    const pruneLogs = wrapNonOverlapping(() => {
      const watched = new Set();
      for (const project of storage.getState().projects) {
        for (const task of project.tasks) {
          for (const watch of [task.watch_tracking, task.paused_watch_tracking, task.completed_watch_tracking]) {
            if (watch?.terminal_log) watched.add(watch.terminal_log);
          }
        }
      }
      return require('./lib/terminal_session_log').pruneSessionLogs(watched, { dir: liteTerminalLogDir() });
    });
    setInterval(() => pruneLogs().catch(() => {}), 60000).unref();
  }
  // Orchestra's own reading of the Claude usage limits and prepaid balance (api.anthropic.com), off unless the Settings box
  // `claude_account_limits_optin` is ticked (Kaj, 2026-11-30); the collector, the prepaid source and what the board serves
  // all ask the box at every use (lib/claude_account_reading.js).
  const claudeAccountReading = require('./lib/claude_account_reading').createClaudeAccountReading({ getState: () => storage.getState() });
  const claudePrepaidSource = claudeAccountReading.prepaid;
  const claudeUsageCollector = claudeAccountReading.collector;
  // Non-overlapping: a slow pass (ssh contention, big remote logs) must SLOW polling, not stack a
  // new pass every second — unguarded stacking is what herded the ssh ControlMaster past the
  // remote's MaxSessions in the 2026-07 ssh round (26–64 sustained connections, no self-drain).
  const guardedPollLocalAgySignals = wrapNonOverlapping(pollLocalAgySignals);
  setInterval(() => {
    guardedPollLocalAgySignals().catch(() => {});
  }, 1000).unref();
  guardedPollLocalAgySignals().catch(() => {});
  if (serverExposesNonLocalBind()) {
    console.warn(
      `[server] WARNING: HOST=${HOST} exposes Orchestra to your network. ` +
        'Use 127.0.0.1 for normal local-only use. Non-loopback clients must send X-Orchestra-App-Token.'
    );
  }

  const announce = () => console.log(`[server] Orchestra listening on http://${HOST}:${port}`);
  const server = ephemeralServer ? adoptServer(ephemeralServer, true) : app.listen(port, HOST, announce);
  if (ephemeralServer) {
    server.removeListener('request', starting);
    server.on('request', app);
    announce();
  }

  server.once('close', () => { claudeUsageCollector.stop(); claudePrepaidSource.close(); });
  expireStuckTimers();
  const stuckTimerTick = setInterval(expireStuckTimers, 1000).unref();
  server.once('close', () => clearInterval(stuckTimerTick));
  server.once('close', () => claudeNativeTitles.close());
  server.once('close', () => agyAppNativeTitles.close());
  server.once('close', () => agyCliNativeTitles.close());
  server.once('close', () => {
    try { autoContextUsage?.close(); } catch { /* recorder may have been disabled already */ }
  });
  process.once('exit', () => { claudeUsageCollector.stop(); claudePrepaidSource.close(); });
  claudeUsageCollector.start();

  let shutdownPromise=null,shutdownStarted=false;
  const shutdown = signal => {
    if(shutdownStarted)return shutdownPromise;
    shutdownStarted=true;
    // The helper processes this backend started stop now, not after the drains: the desktop app follows its
    // SIGTERM with SIGKILL 1.5 s later, which runs no code at all (lib/backend_exit_hooks.js).
    runBackendExitHooks();
    shutdownPromise=(async()=>{
      console.log(`[server] received ${signal}, shutting down`);
      const pendingDrains=new Set();
      const traceDrain=(name,work)=>{
        pendingDrains.add(name);
        return Promise.resolve(work).then(value=>{
          pendingDrains.delete(name);
          if(value?.complete===false)console.error('[server] shutdown drain incomplete:',name,value.reason||'acquisition-drain-failed');
          return value;
        },error=>{pendingDrains.delete(name);console.error('[server] shutdown drain failed:',name);throw error;});
      };
      // Close admission first. Keep the recorder open while existing HTTP and
      // source acquisitions settle; a finite timeout marks the tail incomplete.
      const exitTimer=setTimeout(()=>{
        console.error('[server] shutdown pending drains:',[...pendingDrains].join(',')||'none');
        productionRecordingObserver?.close({incompleteReason:'acquisition-drain-timeout'});
        process.exit(1);
      },20000);
      let incompleteReason=null;
      try{
        const httpClosed=new Promise(resolve=>server.close(error=>resolve(error?{complete:false,reason:'acquisition-drain-failed'}:{complete:true})));
        // A polling keep-alive client (Chat Watch) never leaves its socket idle, so close() alone waits out the bounded
        // drain below: from here a request on an open socket is answered once with Connection: close, idle ones close now.
        if(typeof server.prependListener==='function'){server.prependListener('request',(req,res)=>{if(!res.headersSent)res.setHeader('Connection','close');});server.closeIdleConnections?.();}
        poller.stop();
        const boundedHttp=new Promise(resolve=>{const timer=setTimeout(()=>resolve({complete:false,reason:'acquisition-drain-timeout'}),15000);
          httpClosed.then(value=>{clearTimeout(timer);resolve(value);},()=>{clearTimeout(timer);resolve({complete:false,reason:'acquisition-drain-failed'});});});
        const drains=await Promise.all([traceDrain('watch-poller',poller.drain({timeoutMs:15000})),traceDrain('http',boundedHttp)]);
        // An admitted HTTP read may schedule terminal stats while the HTTP and
        // poller drains settle. Drain those private tickets after both callers
        // have stopped admitting work, including stats that outlive a nil row.
        drains.push(await traceDrain('claude-plugin-model',require('./lib/production_recording').drainPluginModelRecording(productionRecordingObserver,{timeoutMs:15000})));
        const failure=drains.find(value=>value?.complete!==true);
        incompleteReason=failure?(['acquisition-drain-timeout','acquisition-drain-failed'].includes(failure.reason)?failure.reason:'acquisition-drain-failed'):null;
        claudeUsageCollector.stop();claudePrepaidSource.close();
        await traceDrain('storage',storage.flush());
        await traceDrain('codex-background',codexBackgroundAdapter.close?.());await traceDrain('grok-background',grokBackgroundAdapter.close?.());
        await traceDrain('agy-background',agyBackgroundAdapter.close?.());
        await traceDrain('provider-history',liveFeedProviderHistoryLoader.close?.());liveFeedService.flushHistory();
        productionRecordingObserver?.close(incompleteReason?{incompleteReason}:undefined);
      }catch(error){
        incompleteReason='acquisition-drain-failed';
        console.error('[server] shutdown drain failed:',error);
        productionRecordingObserver?.close({incompleteReason});
      }
      clearTimeout(exitTimer);
      process.exit(incompleteReason?1:0);
    })();
    return shutdownPromise;
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  // SIGHUP fires when the controlling terminal closes; without this the server
  // would exit without running shutdown.
  process.on('SIGHUP', () => shutdown('SIGHUP'));
  // Last-resort synchronous cleanup: runs on any exit that isn't SIGKILL,
  // including the fatal-error path in main().catch that calls process.exit(1).
  process.on('exit', () => {
    productionRecordingObserver?.close({incompleteReason:'process-exit-before-drain'});
    liveFeedArchiveStore.close();
  });
  // Private in-process capture uses this server's publication integration.
  // It cannot create a reader after listening has ended or mutate consent.
  return Object.freeze({
    readCodeServingReplayContext() {
      return server.listening ? codeServingReplay.captureDescriptor(codeServingContext.capability) : null;
    },
  });
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[server] fatal error:', err);
    process.exit(1);
  });
}

module.exports = {
  buildApp,
  main,
  DEFAULT_PORT,
  HOST,
  APP_TOKEN,
  serverExposesNonLocalBind,
  requireAppTokenWhenExposed,
  CONFIG_PATHS,
  _test: {
    ideAgentRunsPhase,
    annotateGeminiPermissionState,
    shouldDeferGeminiCancelForPendingGate,
    listGeminiRunsFromHookStore,
    geminiSubAgentSessionIdSet,
    localAgySnapshotTranscriptPath,
    // agy-cli parent-cancel tests drive the hook push path with the server's own options and store.
    applyGeminiHookCompletion,
    geminiHookApplyOptions,
    geminiHookStore,
  },
};
