'use strict';

const { reduceClaudeBackgroundTasks } = require('./claude_background_tasks');
const desktopPlan = require('./claude_desktop_plan');
const { classifyClaudePromptOrigin, isTaskNotification } = require('./done_detection');
const { isUserRequestInterruptedPreview } = require('./request_interrupted_preview');
// Only actual parsed source events can provide this bounded join evidence.
const claudeHumanPromptEvidence = new WeakMap();
// Internal call identity for reconciling covered hook scratch. It is deliberately
// absent from serialized feed rows and grants no source-born live authority.
const claudeQuestionHistoryEvidence = new WeakMap();
const claudeToolHistoryEvidence = new WeakMap();
const claudeDesktopPlanCallEvidence = new WeakMap();
// Codex code-mode cell identity for joining a rebuilt cell to its command's hooks (lib/codex_cell_hook_join.js), and
// the same identity for a native function call, whose own hooks carry its call_id (command null, exec_id = call_id).
// Same rule: internal to the cold open, never on a served row, and only for the parser's own unchanged events.
const codexCellHistoryEvidence = new WeakMap();
function rememberCodexCell(event, cell, role) {
  if (event && cell) codexCellHistoryEvidence.set(event, { cell, role, view: JSON.stringify(event) });
}
function codexNativeCellEvidence(event) {
  const proof = event && typeof event === 'object' ? codexCellHistoryEvidence.get(event) : null;
  if (!proof || JSON.stringify(event) !== proof.view) return null;
  const { call_id, turn_id, command, exec_id } = proof.cell;
  return { role: proof.role, call_id, turn_id, command, exec_id };
}
function claudeNativeToolHistoryEvidence(event) {
  const proof = claudeToolHistoryEvidence.get(event);
  return proof && JSON.stringify(event) === proof.view ? {...proof,view:undefined} : null;
}
function claudeDesktopHistoryPlanCall(event) {
  return claudeDesktopPlanCallEvidence.get(event) || null;
}
function claudeNativeQuestionHistoryEvidence(event) {
  const proof = claudeQuestionHistoryEvidence.get(event);
  return proof && event.kind === proof.kind && event.abs_ms === proof.abs_ms ? {...proof} : null;
}
function claudeNativeHumanPromptEvidence(event) {
  const proof = claudeHumanPromptEvidence.get(event);
  if (!proof || event.kind !== 'prompt' || event.prompt_origin !== 'human'
      || event.native_prompt_id !== proof.native_prompt_id || event.abs_ms !== proof.abs_ms
      || event.text !== proof.clean_preview) return null;
  return { ...proof };
}

// The same private parser capability also carries an authenticated native
// scheduled current prompt. Human-only consumers retain their narrower API.
function claudeNativeCurrentPromptEvidence(event) {
 const proof=claudeHumanPromptEvidence.get(event);
 if(!proof||event.kind!=='prompt'||event.native_prompt_id!==proof.native_prompt_id
  ||event.abs_ms!==proof.abs_ms||event.text!==proof.clean_preview
  ||event.prompt_origin!==(proof.scheduled_origin?'native_system':'human'))return null;
 return {...proof};
}
// The physical reader may bind its acquired native humans to that exact source.
// This adds to the existing parser capability; DTO copies have no entry here.
function leaseClaudeNativeHumanPrompts(history, current) {
  if (typeof current !== 'function' || current() !== true) return history;
  for (const generation of history?.generations || []) for (const event of generation.events || []) {
    const proof = claudeHumanPromptEvidence.get(event);
    if (proof) claudeHumanPromptEvidence.set(event, Object.freeze({ ...proof, source_current: current }));
  }
  return history;
}

const { copyAgyEntryProvenance, attachAgyHistoryProvenance, copyAgyHistoryProvenance } = require('./agy_parent_invocation_reconciliation');
const { TURN_OUTCOME_CANCELLED, CODEX_TURN_ABORTED_SOURCE, GROK_TURN_ENDED_SOURCE, GROK_CANCELLED_OUTCOMES,
  TURN_STOP_REASONS, codexTurnAbortedAt } = require('./live_feed_turn_outcome');

/*
 * Deterministic reconstruction of Live Feed generations from provider-owned durable artifacts.
 *
 * This module deliberately does no discovery and no I/O. Callers resolve an already-attributed
 * artifact, read it with their existing path guards, and pass the bytes here. Keeping that seam
 * pure makes cold-open/restart reconstruction reusable by the service and by offline bank tests.
 *
 * "Full" below means that every generation in the supplied artifact has an observable prompt
 * boundary. It does not claim that a provider persists every transient UI fact. The capability
 * matrix names those fidelity limits (permission dialogs, question payloads, missing timestamps,
 * split child artifacts) explicitly.
 */

const {
  CAPS,
  clamp,
  clampBlock,
  normalizeAnswers,
  normalizeQuestions,
  summarizeToolInput,
  codexPlanTodoEvent,
  codexPlanResultSucceeded,
  codexAsyncTransitionsToFeedEvents,
} = require('./live_turn_normalizer');
const {
  createCodexAsyncQuestionState,
  consumeCodexAsyncRecord,
  isCodexAsyncQuestionReply,
  CODEX_CHROME_ASYNC_ORIGINATOR,
  isCodexChromeAsyncNativeHeader,
  isCodexChromeAsyncWatchForRollout,
  isCodexChromeAsyncRecordForState,
} = require('./codex_async_questions');
const {
  parseCoworkAuditRecords,
} = require('./claude_cowork_tracker');
const {
  cleanHumanPromptPreview,
} = require('./human_prompt_preview');
// The PRODUCTION escalation check, imported rather than re-implemented: a history row or live-feed
// gate must open on exactly the records the watch row pauses on (both encodings — function_call
// JSON arguments and the GUI surfaces' `exec` script source).
const {
  isCodexPermissionRequestFunctionCall,
  codexSubagentNotificationId,
  codexChromeRequestText,
  codexHeartbeatInstructions,
  codexHeartbeatAnswerText,
  extractCodexSessionMeta,
  isCodexGoalContinuationInput,
  codexUserGoalMessage,
  codexThreadGoalObjective,
  isCodexInjectedUserContextText,
} = require('./codex_tracker');
const { isChatGptWorkWatch } = require('./watch_attribution');
const { agyPlatformIdForGeminiWatch } = require('./agy_frontend');
const {
  deriveAgyTailEvents,
  agyHistoryCallsFromEntries,
  rememberAgyHistoryCalls,
  agyHistoryNativeCalls,
} = require('./live_agy_tail_adapter');
const {
  eventTimeMs: grokEventTimeMs,
  grokUpdatesRecordMs,
  parseGrokSessionEvents,
  parseGrokUpdatesRecords,
} = require('./grok_session_tracker');

const ARTIFACT_FAMILIES = Object.freeze({
  CLAUDE_TRANSCRIPT: 'claude-transcript-jsonl',
  COWORK_AUDIT: 'cowork-audit-jsonl',
  CODEX_ROLLOUT: 'codex-rollout-jsonl',
  AGY_TRANSCRIPT: 'agy-transcript-full-jsonl',
  GROK_SESSION: 'grok-session-jsonl-pair',
  // A Grok 2.0.9 session store (<grok home>/agent-host/sessions/<uuid>): a grok watch's history family when its session
  // dir has that shape (lib/live_feed_provider_history_loader.js decides by the path, never by a build).
  GROK_UNIFIED_STORE: 'grok-unified-store',
  BROWSER_MEMORY: 'browser-stream-memory',
  UNKNOWN: 'unknown',
});

const FAMILY_CAPABILITIES = Object.freeze({
  [ARTIFACT_FAMILIES.CLAUDE_TRANSCRIPT]: Object.freeze({
    current_generation: 'conditional',
    prior_generations: 'conditional',
    required_artifacts: Object.freeze(['conversation transcript JSONL']),
    limitations: Object.freeze([
      'complete boundaries require the artifact to include each root user record',
      'transient permission presentation is not durably distinguishable from auto-approval',
      'child transcripts are separate artifacts and must be reconstructed independently',
    ]),
  }),
  [ARTIFACT_FAMILIES.COWORK_AUDIT]: Object.freeze({
    current_generation: 'conditional',
    prior_generations: 'conditional',
    required_artifacts: Object.freeze(['attached Cowork audit JSONL']),
    limitations: Object.freeze([
      'history before the retained audit file or before audit attachment is unavailable',
      'only the attributed audit is reconstructed; no conversation is manufactured when absent',
    ]),
  }),
  [ARTIFACT_FAMILIES.CODEX_ROLLOUT]: Object.freeze({
    current_generation: 'conditional',
    prior_generations: 'conditional',
    required_artifacts: Object.freeze(['session rollout JSONL']),
    limitations: Object.freeze([
      'complete boundaries require the rollout to include each user message',
      'worker/subagent rollouts are separate artifacts and must be reconstructed independently',
    ]),
  }),
  [ARTIFACT_FAMILIES.AGY_TRANSCRIPT]: Object.freeze({
    current_generation: 'conditional',
    prior_generations: 'conditional',
    required_artifacts: Object.freeze(['transcript_full.jsonl']),
    limitations: Object.freeze([
      'the transcript does not durably expose transient permission-wait state',
      'it has no authoritative turn-final stop text; planner responses remain notes',
    ]),
  }),
  [ARTIFACT_FAMILIES.GROK_SESSION]: Object.freeze({
    current_generation: 'conditional',
    prior_generations: 'conditional',
    required_artifacts: Object.freeze(['events.jsonl', 'updates.jsonl']),
    limitations: Object.freeze([
      'events.jsonl alone has lifecycle/register data but no prompt or assistant narrative',
      'question payloads are RPC-only and cannot be reconstructed from the durable session files',
    ]),
  }),
  [ARTIFACT_FAMILIES.GROK_UNIFIED_STORE]: Object.freeze({
    current_generation: 'conditional',
    prior_generations: 'conditional',
    required_artifacts: Object.freeze(['agent-host session store (meta.json, session.sqlite)']),
    limitations: Object.freeze([
      'a call still running and a waiting permission are observed live only',
      'sub-agent rows and lanes come from the live read of their own stores',
    ]),
  }),
  [ARTIFACT_FAMILIES.BROWSER_MEMORY]: Object.freeze({
    current_generation: 'none',
    prior_generations: 'none',
    required_artifacts: Object.freeze([]),
    limitations: Object.freeze([
      'browser snapshot and opted-in response-body state are process memory, not a durable artifact',
      'after restart a page/extension must republish content; offline history cannot be invented',
    ]),
  }),
  [ARTIFACT_FAMILIES.UNKNOWN]: Object.freeze({
    current_generation: 'none',
    prior_generations: 'none',
    required_artifacts: Object.freeze([]),
    limitations: Object.freeze(['no supported persisted artifact family is attributed']),
  }),
});

function normalizedSurface(watch) {
  const wt = watch && typeof watch === 'object' ? watch : {};
  return String(wt.surface || wt.platform || wt.bank_provider || wt.bankProvider || '')
    .trim()
    .toLowerCase();
}

function artifactFamilyForWatch(watch) {
  const wt = watch && typeof watch === 'object' ? watch : {};
  const provider = String(wt.provider || '').trim().toLowerCase();
  const kind = String(wt.kind || '').trim().toLowerCase();
  if (kind === 'browser_chat') return ARTIFACT_FAMILIES.BROWSER_MEMORY;
  if (provider === 'claude_cowork') return ARTIFACT_FAMILIES.COWORK_AUDIT;
  if (provider === 'claude') return ARTIFACT_FAMILIES.CLAUDE_TRANSCRIPT;
  if (provider === 'codex') return ARTIFACT_FAMILIES.CODEX_ROLLOUT;
  if (provider === 'gemini') return ARTIFACT_FAMILIES.AGY_TRANSCRIPT;
  if (provider === 'grok') return ARTIFACT_FAMILIES.GROK_SESSION;
  return ARTIFACT_FAMILIES.UNKNOWN;
}

function providerSurfaceKey(watch) {
  const wt = watch && typeof watch === 'object' ? watch : {};
  const provider = String(wt.provider || '').trim().toLowerCase();
  const surface = normalizedSurface(wt);
  if (wt.kind === 'browser_chat') return `browser-${provider || 'unknown'}`;
  if (provider === 'claude_cowork') return 'claude-cowork';
  if (provider === 'claude') {
    if (surface.includes('desktop')) return 'claude-desktop';
    if (surface.includes('plugin') || surface.includes('vscode')) return 'claude-plugin';
    return 'claude-cli';
  }
  if (provider === 'codex') {
    if (isChatGptWorkWatch(wt)) return 'chatgpt-work';
    if (surface.includes('desktop')) return 'codex-desktop';
    if (surface.includes('plugin') || surface.includes('vscode')) return 'codex-plugin';
    return 'codex-cli';
  }
  if (provider === 'gemini') return agyPlatformIdForGeminiWatch(wt, surface) || 'agy-unknown';
  if (provider === 'grok') return 'grok-cli';
  return provider || 'unknown';
}

function capabilityForWatch(watch) {
  const family = artifactFamilyForWatch(watch);
  return {
    surface: providerSurfaceKey(watch),
    family,
    ...FAMILY_CAPABILITIES[family],
  };
}

function parseJsonl(text) {
  const records = [];
  let malformed_lines = 0;
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const value = JSON.parse(trimmed);
      if (value && typeof value === 'object' && !Array.isArray(value)) records.push(value);
      else malformed_lines += 1;
    } catch {
      malformed_lines += 1;
    }
  }
  return { records, malformed_lines };
}

/**
 * Epoch ms for one transcript record, or `null` when the record carries no parseable clock.
 *
 * It used to take the record's INDEX as a fallback and return it verbatim (T9 defect B). Real
 * cursor transcripts carry no timestamp field on any record (verified: 9/9 records in
 * signal-bank/cursor_ide/happy-path/baseline/transcript@done.jsonl expose only role/message/type),
 * so every cursor event was stamped 0,1,1,2,… epoch ms — i.e. January 1970. A generation starting
 * at a nonzero index then made `elapsed_ms = now - t0` render as `496394:27:15`, and the same
 * fallback is shared by the claude/codex parsers, which CAN split generations. File ORDER is
 * already carried separately as `source_order`, so the index was never needed as a time.
 *
 * `null` propagates honestly: `generationFromEntries` finds no finite times and reports
 * `started_at_ms: 0`, the ring declines to seed t0 from a clock-less event, `elapsed_ms` stays
 * null, and the pill renders no timer rather than a fabricated one.
 */
function recordMs(record) {
  const candidates = [
    record && record.timestamp,
    record && record.ts,
    record && record.created_at,
    record && record._audit_timestamp,
    record && record.payload && record.payload.timestamp,
  ];
  for (const value of candidates) {
    const parsed = Date.parse(value || '');
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

// `waited_ms` is a DURATION between two records. Both ends must be real clock readings — with a
// clock-less artifact the wait is unknown, and 0 is a lie the UI would render as "answered instantly".
function waitedMs(absMs, openAbsMs) {
  if (!Number.isFinite(absMs) || !Number.isFinite(openAbsMs)) return null;
  return Math.max(0, absMs - openAbsMs);
}

function contentBlocks(message) {
  const content = message && typeof message === 'object' ? message.content : null;
  if (Array.isArray(content)) return content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return [];
}

function blockText(block) {
  if (typeof block === 'string') return block;
  if (!block || typeof block !== 'object') return '';
  if (typeof block.text === 'string') return block.text;
  if (typeof block.content === 'string') return block.content;
  return '';
}

function textFromBlocks(blocks) {
  return (Array.isArray(blocks) ? blocks : [])
    .map(blockText)
    .filter(Boolean)
    .join('\n')
    .trim();
}

function toolInput(block) {
  if (!block || typeof block !== 'object') return null;
  const raw = block.input;
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function entry(event, options = {}) {
  return {
    event: event || null,
    starts_generation: options.startsGeneration === true,
    source_order: Number.isFinite(options.sourceOrder) ? options.sourceOrder : 0,
    boundary_ms: Number.isFinite(options.boundaryMs)
      ? options.boundaryMs
      : Number.isFinite(event && event.abs_ms) ? event.abs_ms : 0,
  };
}

function claudeTranscriptBackgroundTasks(records, identity = {}) {
  const inputs = new Map();
  let state = null;
  const background_inputs = [];
  for (const record of records) {
    if (record.isSidechain === true || record.parent_tool_use_id || record.sessionId && identity.session_id && record.sessionId !== identity.session_id) continue;
    const message = record.message || {};
    const blocks = contentBlocks(message);
    let event = null;
    if (record.type === 'assistant') {
      for (const block of blocks) if (block?.type === 'tool_use' && block.id)
        inputs.set(String(block.id), { name: String(block.name || ''), input: toolInput(block) || {} });
    } else if (record.type === 'queue-operation' && record.operation === 'enqueue') {
      event = { name: 'TaskNotification', body: { content: record.content || '' } };
    } else if (record.type === 'attachment' && record.attachment?.type === 'queued_command') {
      // A notification absorbed mid-turn is kept only as this attachment.
      event = { name: 'TaskNotification', body: { content: String(record.attachment.prompt || '') } };
    } else if (record.type === 'user') {
      const result = record.toolUseResult;
      const tool = blocks.find(block => block?.type === 'tool_result');
      if (result && typeof result === 'object' && tool) {
        const call = inputs.get(String(tool.tool_use_id)) || {};
        event = { name: 'PostToolUse', body: { tool_name: call.name, tool_input: call.input || {},
          tool_response: result, is_error: tool.is_error === true } };
      } else if (typeof message.content === 'string') event = { name: 'TaskNotification', body: { content: message.content } };
    }
    if (!event) continue;
    const options = { nowMs: recordMs(record), identity, source: 'transcript' };
    background_inputs.push({ event, options });
    state = reduceClaudeBackgroundTasks(state, event, options);
  }
  return { background_tasks: state?.tasks || [], background_inputs };
}

function parseClaudeTranscript(text, identity = {}, sourceWatch = {}) {
  const { records, malformed_lines } = parseJsonl(text);
  const entries = [];
  const openTools = new Map();
  const desktopPlanCalls = new Set();
  const planState = {};
  let nativeQuery = null;
  const ownRoot = record => record.sessionId === identity.session_id
    && (record.session_id == null || record.session_id === record.sessionId)
    && !record.parent_tool_use_id && !record.parentToolUseID && !record.parentToolUseId
    && record.isMeta !== true && record.isSidechain !== true && !record.agentId && !record.agent_id && !record.subagent_id && !record.subagentId;
  const ownDesktop = record => record.isSidechain === false && record.entrypoint === 'claude-desktop'
    && !record.parent_agent_id && !record.teamName && !record.isApiErrorMessage
    && desktopPlan.ownsClaudeDesktopPlanHook(sourceWatch, {
      session_id:record.sessionId, sessionId:record.session_id, transcript_path:sourceWatch.transcript_path,
      workspace_path:record.workspace_path, cwd:record.cwd, prompt_id:nativeQuery, promptId:record.promptId || record.prompt_id,
      remote_host:identity.source_host,
    }) && ownRoot(record) && (!record.prompt_id || record.prompt_id === nativeQuery)
    && ['transcriptPath','transcript_path'].every(key=>record[key]==null||record[key]===sourceWatch.transcript_path)
    && ['host','remote_host','remoteHost','source_host'].every(key=>!record[key] || record[key]===identity.source_host);
  const completionHuman=records.findLast(record=>ownRoot(record)&&record.type==='user'
    &&classifyClaudePromptOrigin(record).origin==='human'&&!contentBlocks(record.message).some(p=>p.type==='tool_result'));
  const rememberTool = (event, id, name, hash, record, query = nativeQuery, permissionDecision = null) => {
    try {
      require('./claude_cli310_fork_metadata').aliases(record,{sid:identity.session_id,cwd:sourceWatch.workspace_path,
        prompt:query,root:true,host:identity.source_host || ''});
      if (['transcript_path','transcriptPath'].some(k=>Object.hasOwn(record,k)&&record[k]!==sourceWatch.transcript_path)) return;
    } catch { return; }
    if (query && ownRoot(record) && sourceWatch.workspace_path && record.cwd === sourceWatch.workspace_path
      && (record.promptId == null || record.promptId === query) && (record.prompt_id == null || record.prompt_id === query)
      && typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(id) && hash)
      claudeToolHistoryEvidence.set(event,Object.freeze({view:JSON.stringify(event),
        session_id:identity.session_id,source_host:identity.source_host || '',native_prompt_id:query,
        transcript_path:sourceWatch.transcript_path,workspace_path:sourceWatch.workspace_path,
        tool_use_id:id,tool_name:name,input_hash:hash,permission_decision:permissionDecision?.decision || null,
        permission_version:permissionDecision ? permissionDecision.native_version : null}));
  };
  const rememberQuestion = (event, id, record, query = nativeQuery) => {
    if (query && ownRoot(record) && (record.promptId == null || record.promptId === query)
      && (record.prompt_id == null || record.prompt_id === query) && typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(id))
      claudeQuestionHistoryEvidence.set(event,Object.freeze({kind:event.kind,abs_ms:event.abs_ms,
        session_id:identity.session_id,source_host:identity.source_host || '',native_prompt_id:query,tool_use_id:id}));
  };
  let order = 0;
  for (const record of records) {
    const absMs = recordMs(record);
    order += 1;
    const type = String(record.type || '');
    const message = record.message && typeof record.message === 'object' ? record.message : {};
    const blocks = contentBlocks(message);

    if (type === 'user') {
      let sawToolResult = false;
      for (const block of blocks) {
        if (!block || block.type !== 'tool_result') continue;
        sawToolResult = true;
        const id = String(block.tool_use_id || '');
        const open = openTools.get(id);
        if (!open) continue;
        if (open.question) {
          const answered = { abs_ms: absMs, kind: 'gate_answered' };
          const waited = waitedMs(absMs, open.abs_ms);
          if (waited != null) answered.waited_ms = waited;
          let raw = block.content;
          if (typeof raw === 'string') {
            try { raw = JSON.parse(raw); } catch { /* keep the durable string */ }
          }
          const answers = normalizeAnswers(raw && raw.answers ? raw.answers : raw);
          if (answers) answered.answers = answers;
          rememberQuestion(answered,id,record,open.native_query);
          entries.push(entry(answered, { sourceOrder: order }));
        }
        const ended = {
          abs_ms: absMs,
          kind: 'tool_end',
          name: open.name,
          detail: '',
          ok: block.is_error !== true,
        };
        const nativeDecision = malformed_lines ? null : require('./claude_tool_decision').nativeClaudeCliPermissionDecision(records,record,sourceWatch);
        rememberTool(ended,id,open.name,open.input_hash,record,open.native_query,nativeDecision);
        entries.push(entry(ended, { sourceOrder: order }));
        if (!malformed_lines && open.desktop_plan && message.role === 'user' && block.tool_use_id === id
          && nativeQuery === open.native_query && ownDesktop(record)
          && record.promptId === nativeQuery && record.sourceToolAssistantUUID === open.desktop_plan.uuid
          && ['parentUuid','parent_uuid'].every(key=>record[key]==null||record[key]===open.desktop_plan.uuid)
          && absMs >= open.abs_ms && block.is_error !== true) {
          const before = planState.claudeDesktopPlan;
          const planEvents = require('./live_turn_normalizer').claudeDesktopPlanEvents(
            planState, nativeQuery, absMs, open.name, id, open.desktop_plan.input, record.toolUseResult);
          if (planState.claudeDesktopPlan !== before) {
            claudeDesktopPlanCallEvidence.set(ended, {query:nativeQuery, id, tool:open.name,
              input_hash:open.input_hash, watch:sourceWatch, at:absMs, plan:structuredClone(planState.claudeDesktopPlan)});
          }
          for (const event of planEvents) entries.push(entry(event, {sourceOrder:order}));
        }
        openTools.delete(id);
      }
      if (sawToolResult || record.parent_tool_use_id || record.isSidechain === true) continue;
      // Claude writes local slash-command scaffolding as root `user` records beside real human
      // prompts. Reuse the same envelope cleaner as watch-list previews so history does not turn
      // <command-name>, <command-message>, <command-args>, <local-command-caveat>, or
      // <local-command-stdout> into fake generations.
      const fullPrompt = cleanHumanPromptPreview(textFromBlocks(blocks)).slice(0, 4000);
      const prompt = clamp(fullPrompt, CAPS.promptText);
      if (prompt) {
        // USER.promptId names the native hook prompt; USER.uuid remains a separate message ID.
        // Only an attributed root-human source can carry this joining identifier.
        const nativePromptId = record.promptId || record.prompt_id;
        let scheduledOrigin=null;
        const pluginRoute=sourceWatch.surface==='plugin'&&['local','ssh'].includes(sourceWatch.source);
        const pluginSource=pluginRoute&&require('./claude_native_schedules').selected(sourceWatch)
          &&(sourceWatch.source==='ssh'?identity.source_host===sourceWatch.host:!identity.source_host);
        const originHint=classifyClaudePromptOrigin(record).origin;
        const pluginInjection=pluginRoute&&originHint!=='human';
        if(!malformed_lines&&record.turnOrigin==='scheduled')try{
          scheduledOrigin=pluginRoute ? (pluginSource?require('./claude_native_schedules').pluginWakeOrigin(records,sourceWatch,record):null)
            : require('./signal_session/claude_cli318_schedule').nativeOrigin(records,sourceWatch,record);
        }catch{/* Unsupported/foreign native injections have no clock authority. */}
        const hasHumanPromptId = typeof identity.session_id === 'string' && !!identity.session_id
          && record.sessionId === identity.session_id
          && (record.session_id == null || record.session_id === record.sessionId)
          && record.isMeta !== true && !record.parentToolUseID && !record.parentToolUseId
          && !record.agentId && !record.agent_id && !record.subagent_id && !record.subagentId
          && originHint === 'human'
          && !isTaskNotification(textFromBlocks(blocks))
          && !isUserRequestInterruptedPreview(textFromBlocks(blocks))
          && typeof nativePromptId === 'string'
          && (/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(nativePromptId)
            || /^id_[a-f0-9]{12}$/.test(nativePromptId) && /^sess_[a-f0-9]{12}$/.test(identity.session_id)
              && /^~\/\.signal-bank\/replay\/path_[a-f0-9]{12}(?:\.[A-Za-z0-9._-]+)?$/.test(sourceWatch.transcript_path || ''))
          && (record.prompt_id == null || record.promptId == null || record.prompt_id === record.promptId);
        nativeQuery = hasHumanPromptId || scheduledOrigin ? nativePromptId : null;
        const event = { abs_ms: absMs, kind: 'prompt', text: prompt, full_prompt: scheduledOrigin||pluginInjection?null:fullPrompt,
          prompt_origin: scheduledOrigin?'native_system':pluginInjection?'origin_unresolved':'human',
          ...(hasHumanPromptId||scheduledOrigin ? { native_prompt_id: nativePromptId } : {}) };
        let clockEligible = false;
        try {
          const scope = {sid:identity.session_id,cwd:sourceWatch.workspace_path,
            prompt:nativePromptId,query:record.uuid,root:true,host:identity.source_host || ''};
          require('./claude_cli310_fork_metadata').aliases(record,scope);
          require('./claude_cli310_fork_metadata').aliases(message,scope);
          const nativeUuid=typeof record.uuid==='string'&&(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(record.uuid)
            || /^id_[a-f0-9]{12}$/.test(record.uuid)&&/^sess_[a-f0-9]{12}$/.test(identity.session_id)
              &&/^~\/\.signal-bank\/replay\/path_[a-f0-9]{12}(?:\.[A-Za-z0-9._-]+)?$/.test(sourceWatch.transcript_path||''));
          clockEligible = nativeUuid && !!sourceWatch.transcript_path && !!sourceWatch.workspace_path
            && record.cwd === sourceWatch.workspace_path
            && (record.entrypoint==null||({cli:['cli','sdk-cli'],desktop:['claude-desktop'],plugin:['claude-vscode']})[sourceWatch.surface]?.includes(record.entrypoint))
            && ['source_epoch','sourceEpoch'].every(k=>record[k]==null||record[k]===sourceWatch.source_epoch)
            && ['transcript_path','transcriptPath'].every(k=>record[k]==null||record[k]===sourceWatch.transcript_path);
        } catch { /* A display prompt need not qualify a native turn clock. */ }
        let nativeCompletion=null;
        if(!malformed_lines&&hasHumanPromptId&&record===completionHuman)try{nativeCompletion=require('./signal_session/claude_cli318_internal_stop').nativeRootCompletion(records,sourceWatch,record);}catch{/* Only a closed source-compared own query supplies final consistency. */}
        if ((hasHumanPromptId||scheduledOrigin) && Number.isFinite(absMs) && absMs > 0) claudeHumanPromptEvidence.set(event, Object.freeze({
          native_prompt_id: nativePromptId, session_id: identity.session_id,
          source_host: identity.source_host || '', abs_ms: absMs,
          clock_eligible: clockEligible, ...(scheduledOrigin?{scheduled_origin:scheduledOrigin}:{}), ...(nativeCompletion?{native_completion:nativeCompletion}:{}), transcript_path: sourceWatch.transcript_path, workspace_path: sourceWatch.workspace_path,
          raw_preview: clamp(textFromBlocks(blocks), CAPS.promptText), clean_preview: prompt,
        }));
        entries.push(entry(event, { startsGeneration: true, sourceOrder: order }));
      }
      continue;
    }

    if (type !== 'assistant') continue;
    const model = typeof message.model === 'string' ? message.model.trim() : '';
    const cwd = typeof record.cwd === 'string' ? record.cwd.trim() : '';
    if (model || cwd) {
      const meta = { abs_ms: absMs, kind: 'meta' };
      if (model) meta.model = model;
      if (cwd) meta.cwd = cwd;
      entries.push(entry(meta, { sourceOrder: order }));
    }
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text') {
        const value = clampBlock(block.text || '', CAPS.noteText);
        if (!value) continue;
        if (message.stop_reason === 'end_turn') {
          entries.push(entry(
            { abs_ms: absMs, kind: 'stop', text: clampBlock(value, CAPS.stopText) },
            { sourceOrder: order },
          ));
        } else {
          entries.push(entry({ abs_ms: absMs, kind: 'note', text: value }, { sourceOrder: order }));
        }
        continue;
      }
      if (block.type !== 'tool_use') continue;
      const name = String(block.name || '').trim();
      if (!name) continue;
      const input = toolInput(block);
      const started = {
        abs_ms: absMs,
        kind: 'tool_start',
        name,
        detail: summarizeToolInput(input, { questionSummary: true }),
      };
      const hash = require('./claude_tool_decision').inputHash(input);
      rememberTool(started,block.id,name,hash,record);
      entries.push(entry(started, { sourceOrder: order }));
      const isQuestion = /^(AskUserQuestion|ask_user_question)$/i.test(name);
      if (isQuestion) {
        const gate = { abs_ms: absMs, kind: 'gate_open', gate_kind: 'question' };
        const questions = normalizeQuestions(input && input.questions);
        if (questions) gate.questions = questions;
        rememberQuestion(gate,block.id,record);
        entries.push(entry(gate, { sourceOrder: order }));
      }
      const key = String(block.id || `#${order}:${name}`);
      const desktopSource = typeof block.id === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(block.id)
        && record.uuid && message.role === 'assistant' && block.caller?.type === 'direct'
        && desktopPlan.claudeDesktopPlanToolName(name) && ownDesktop(record)
        && !openTools.has(key) && !desktopPlanCalls.has(key);
      if (desktopSource) desktopPlanCalls.add(key);
      openTools.set(key, { name, abs_ms: absMs, question: isQuestion, input_hash:hash, native_query: ownRoot(record) ? nativeQuery : null,
        ...(desktopSource ? {desktop_plan:{uuid:record.uuid,input}} : {}) });
    }
  }
  return { entries, malformed_lines, ...claudeTranscriptBackgroundTasks(records, identity) };
}

function codexPayloadText(payload) {
  if (!payload || typeof payload !== 'object') return '';
  if (typeof payload.message === 'string') return payload.message.trim();
  if (typeof payload.text === 'string') return payload.text.trim();
  return textFromBlocks(Array.isArray(payload.content) ? payload.content : []);
}

function parseCodexArguments(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.arguments && typeof payload.arguments === 'object') return payload.arguments;
  const raw = typeof payload.arguments === 'string' ? payload.arguments : payload.input;
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

// A string field of the `tools.exec_command({...})` call inside a Codex GUI `exec` script. Work (and
// the newer Codex CLI/Desktop/plugin builds) send tool calls as a `custom_tool_call` whose `input`
// is JavaScript source, not JSON, so there is nothing to parse; the command is read as the first
// double-quoted string literal after the key, and only inside a real exec_command call. Display
// only — no decision rests on it (the escalation check is the production predicate below).
const CODEX_EXEC_COMMAND_CALL_RE = /tools\s*\.\s*exec_command\s*\(/;
function codexScriptStringField(input, key) {
  if (typeof input !== 'string' || !CODEX_EXEC_COMMAND_CALL_RE.test(input)) return '';
  const re = new RegExp(`(?:^|[^A-Za-z0-9_$])["']?${key}["']?\\s*:\\s*("(?:[^"\\\\\\n]|\\\\.)*")`);
  const match = input.match(re);
  if (!match) return '';
  try {
    const value = JSON.parse(match[1]);
    return typeof value === 'string' ? value.trim() : '';
  } catch {
    return '';
  }
}

// The exact command a code-mode cell runs: the plain string literal `cmd` of its first `tools.exec_command({...})`
// call, untrimmed (the command's own PreToolUse hook states it as tool_input.command), else null (no such call, or a
// cmd that is not one plain double-quoted literal). The same shape the witness pairs a cell with its command by
// (lib/signal_session/codex_capture_witness.js literalCmdOf).
const CODEX_EXEC_CELL_CMD_RE = /tools\s*\.\s*exec_command\s*\(\s*\{\s*(?:[^{}]*?[,\s])?["']?cmd["']?\s*:\s*("(?:[^"\\\n]|\\.)*")\s*[,}]/;
function codexExecCellCommand(input) {
  const match = typeof input === 'string' ? CODEX_EXEC_CELL_CMD_RE.exec(input) : null;
  if (!match) return null;
  try {
    const value = JSON.parse(match[1]);
    return typeof value === 'string' && value.trim() ? value : null;
  } catch {
    return null;
  }
}

// The arguments a Codex tool call carries: parsed JSON when it is JSON, else — for an `exec` script —
// the command read out of the script source, so the register row and the permission gate can still
// say what is running.
function codexToolArguments(payload) {
  const parsed = parseCodexArguments(payload);
  if (parsed) return parsed;
  const input = payload && payload.input;
  const command = codexScriptStringField(input, 'cmd');
  if (!command) return null;
  const justification = codexScriptStringField(input, 'justification');
  return justification ? { command, justification } : { command };
}

// Records that are the MODEL's own output. The first one after a user message is what makes that
// message the turn's prompt (see createCodexRolloutParser). Every response_item whose type ends in
// `_call` (function_call, custom_tool_call, local_shell_call, web_search_call, …) is a tool call the
// model issued; `_call_output` records are results, not model output.
function isCodexModelOutput(record, payload, payloadType) {
  if (record.type === 'response_item') {
    if (payloadType === 'reasoning') return true;
    if (payloadType === 'message') return payload.role === 'assistant';
    return /_call$/.test(payloadType);
  }
  if (record.type === 'event_msg') return payloadType === 'agent_message' || payloadType === 'agent_reasoning';
  return false;
}

/**
 * The Codex rollout reader, one record at a time. Shared by the cold-open history rebuild
 * (parseCodexRollout below, every Codex surface) and the ChatGPT Work live tail
 * (lib/live_feed_work_rollout.js), and replayed by the offline grader for the Work pack, so all
 * three read a rollout the same way. `push(record)` returns the entries that record completes;
 * `finish()` returns what is still held at the end of a whole file.
 *
 * WHAT COUNTS AS THE PROMPT. A turn can carry more than one user message before the model answers:
 * the Codex apps inject context (workspace instructions, environment notes) as a user message, and
 * ChatGPT Work writes one immediately before the real prompt. Counting every user message as a
 * prompt made each Work turn look like two turns (three for a cancelled one), and the same phantom
 * turn appeared on Codex Desktop and the plugin. The rule now: the prompt is the LAST user message
 * before the turn's first model output (a reasoning record, an assistant message, a tool call, or an
 * async question the model delivers). A user message waits ("pending") until model output arrives,
 * and a later user message replaces it. Consequences, all deliberate:
 *   - a turn's stop (`task_complete`) also releases a waiting prompt, so a prompt answered with no
 *     visible output still gets its row;
 *   - `turn_aborted` releases a waiting prompt only when the turn had produced no output yet (the
 *     user cancelled before anything happened). A user message written AFTER output in an aborted
 *     turn is the app's own "the user interrupted" notice, and it is dropped;
 *   - at the end of the bytes a waiting prompt is NOT released: until the model answers, which user
 *     message is the prompt is not yet decided. The live tail releases it on the next read;
 *   - a new turn's `task_started` releases a prompt still waiting from the turn before, so a turn
 *     that ended with no model output at all (killed) keeps its prompt;
 *   - sub-agent notices (`<subagent_notification>`, lib/codex_tracker.js codexSubagentNotificationId)
 *     written back to back are all kept — each child that finished gets its own row. A notice that
 *     arrives while a real prompt is waiting does not replace it (the prompt owns the turn) and gets
 *     no row of its own, while a real prompt does replace waiting notices;
 *   - a heartbeat wake's envelope (lib/codex_tracker.js codexHeartbeatInstructions; ChatGPT.app
 *     26.1016.62342 Work local and Codex Desktop, measured to 2026-10-24) is a prompt like any other, but
 *     its row is the automation's prompt alone (the row the app shows, "Sent by scheduled task"), with
 *     the origin Claude's scheduled prompts and Grok's wakes already carry: native_system /
 *     native-system-hint and no full prompt, so Auto Context keeps the last human request. The wake's
 *     developer <heartbeat_instructions> message is not a user message and never becomes a row. In the
 *     turn that prompt opens, an answer ending with the heartbeat decision block (codexHeartbeatAnswerText)
 *     is shown as the app shows it — the text outside the block, else the block's message — in its note
 *     and in the final text alike, so the final note and the stop still match.
 *   - thread goals (lib/codex_tracker.js codexUserGoalMessage / isCodexGoalContinuationInput; codex-cli 0.162.1 and
 *     Codex Desktop 0.150-0.163 cores): the user's goal ("User set the goal: …", content kind user.goal, written just
 *     BEFORE the goal turn's task_started) is the human prompt of that goal turn, its row the objective alone; it waits
 *     across that task_started instead of being released as a killed turn's prompt, and the turn's injected
 *     environment context does not replace it. The core's goal-turn input ("Continue working toward the active thread
 *     goal.", goal.internal_context) is never a prompt: when it opens a turn that has no prompt of its own (every
 *     automatic continuation), the turn is a promptless generation of its own (a boundary entry with no event, as
 *     Grok's turn_started), so its work never lands in the previous turn and no internal text becomes a request row.
 *     The other goal records (a cleared goal, a status line) are not prompts either. Codex Desktop 0.163 writes no
 *     user.goal message at all: its `thread_goal_updated` record (active, with the objective) is the user's goal
 *     there, read the same way; when both exist (codex-cli 0.162.1) the one objective makes one prompt.
 * The model/effort/cwd rows (`session_meta`, `turn_context`) are held the same way and follow the
 * prompt, so they land in the turn they describe instead of the turn before it. While the last turn
 * is still undecided at the end of the bytes — it has started (task_started) or has a prompt waiting,
 * and the model has produced nothing yet, even if its user message is not written yet — its held
 * rows are withheld too: they carry that turn's time, and a cold open that served them would mark
 * the turn's own prompt hook as already covered (lib/live_feed_service.js
 * backfillProviderHistory), losing the prompt for the whole turn.
 * `waitingSince()` reports when such an undecided turn began, so the cold open can also stop
 * treating that turn's hooks as covered (a follow-up sent within the service's 2 s grace after the
 * previous stop would otherwise lose its prompt the same way).
 *
 * PERMISSION GATES use the production check (lib/codex_tracker.js
 * isCodexPermissionRequestFunctionCall), so a gate written as script code — Work's `exec` custom
 * tool call — opens a gate exactly when the watch row would pause for it.
 */
// Tool calls whose result never arrives (an aborted turn) are forgotten past this many, oldest first,
// so a long-lived live reader stays bounded.
const MAX_OPEN_CODEX_TOOLS = 256;

function createCodexRolloutParser({ watch, workChildRootOnlyQuestion = false } = {}) {
  const openTools = new Map();
  // Duplicate checks within one turn (Codex can write the same prompt or message twice); emptied at
  // every turn end so a reader that follows a long conversation stays bounded.
  const seenPrompts = new Set();
  const seenAssistant = new Set();
  const asyncQuestions = createCodexAsyncQuestionState();
  let asyncEligible = !(watch?.surface === 'chrome' || watch?.codex_originator === CODEX_CHROME_ASYNC_ORIGINATOR);
  // The current turn's last assistant message: the stop text when task_complete states no final message.
  // It belongs to one turn only (emptied at every turn start and end), so a turn that failed without an
  // answer never shows the turn before's answer as its own (Megalist O50).
  let lastAssistant = '';
  let order = 0;
  // The user message(s) waiting for the model's first output: { items: [{absMs, text, order,
  // notice, scheduled}], afterOutput }. More than one item only for back-to-back sub-agent notices.
  let pendingPrompt = null;
  let turnHasOutput = false;
  let turnStartedMs = null; // the current turn's task_started time, until the turn ends
  let turnScheduled = false; // the prompt released for the current turn was a heartbeat wake's
  let heldMeta = [];
  let planGeneration = 0;
  // The current turn's released primary prompt row: a turn_aborted states that this turn ended cancelled
  // (lib/live_feed_turn_outcome.js), on its own prompt row.
  let turnPromptEvent = null;
  // Whether the current turn has already been opened as a promptless goal-continuation generation.
  let turnBoundaryEmitted = false;
  // The objective of the last goal the user set (one prompt per set objective: user.goal and thread_goal_updated
  // both carry it on the CLI; a resumed goal repeats it).
  let lastGoalObjective = '';
  let legacyHistory = false;
  let legacyCommentary = null;
  // The current turn's native id (task_started, else turn_context), and the code-mode cells whose command's
  // CommandExecution item (written when the command ends) has not been read yet: the cell evidence above.
  let turnNativeId = '';
  const cellsAwaitingItem = [];

  function endTurn() {
    planGeneration++;
    lastAssistant = '';
    turnNativeId = '';
    turnHasOutput = false;
    turnStartedMs = null;
    turnBoundaryEmitted = false;
    turnScheduled = false;
    turnPromptEvent = null;
    seenPrompts.clear();
    seenAssistant.clear();
    legacyCommentary = null;
  }

  // A turn that has started but not yet produced any model output. It is undecided even before its
  // user message is written (the file can be read between task_started and the prompt record).
  function turnUndecided() {
    return !!pendingPrompt || (turnStartedMs != null && !turnHasOutput);
  }

  // When the undecided turn began: the earliest of its task_started (if the turn has produced
  // nothing yet), its waiting user message(s) and its held model/effort rows. null when no turn is
  // undecided.
  function waitingSince() {
    if (!turnUndecided()) return null;
    const times = [
      ...(pendingPrompt ? pendingPrompt.items.map((item) => item.absMs) : []),
      ...heldMeta.map((item) => item.event && item.event.abs_ms),
      !turnHasOutput ? turnStartedMs : null,
    ].filter(Number.isFinite);
    return times.length ? Math.min(...times) : null;
  }

  function releaseHeldMeta(out) {
    for (const item of heldMeta) out.push(item);
    heldMeta = [];
  }

  function releasePrompt(out) {
    const pending = pendingPrompt;
    pendingPrompt = null;
    if (!pending) return;
    turnScheduled = pending.items.some((item) => item.scheduled);
    for (const item of pending.items) {
      const promptKey = `${item.absMs}:${item.text}`;
      if (seenPrompts.has(promptKey)) continue;
      seenPrompts.add(promptKey);
      const prompt = entry(
        { abs_ms: item.absMs, kind: 'prompt', text: item.text,
          full_prompt: item.notice || item.scheduled ? null : item.fullText.slice(0, 4000),
          prompt_origin: item.notice ? 'codex_subagent_notification' : item.scheduled ? 'native_system' : 'human',
          ...(item.scheduled ? { prompt_origin_source: 'native-system-hint' } : {}) },
        { startsGeneration: true, sourceOrder: item.order },
      );
      turnPromptEvent = prompt.event;
      out.push(prompt);
    }
  }

  function push(record) {
    const out = [];
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      legacyCommentary = null;
      return out;
    }
    const absMs = recordMs(record);
    order += 1;
    const payload = record.payload && typeof record.payload === 'object' ? record.payload : {};
    const payloadType = String(payload.type || '');
    if (record.type === 'session_meta') {
      legacyHistory = payload.history_mode === 'legacy';
      legacyCommentary = null;
      const header = JSON.stringify(record);
      const meta = extractCodexSessionMeta(header);
      if (meta.surface === 'chrome' || payload.originator === CODEX_CHROME_ASYNC_ORIGINATOR ||
          watch?.surface === 'chrome' || watch?.codex_originator === CODEX_CHROME_ASYNC_ORIGINATOR) {
        asyncEligible = isCodexChromeAsyncNativeHeader(meta, header) && isCodexChromeAsyncWatchForRollout(watch, meta);
      }
    }
    if (asyncEligible && asyncQuestions.chromeParent && !isCodexChromeAsyncRecordForState(asyncQuestions, record)) return out;
    const isTaskComplete = record.type === 'event_msg' && payloadType === 'task_complete';
    const asyncEvents = asyncEligible ? codexAsyncTransitionsToFeedEvents(consumeCodexAsyncRecord(asyncQuestions, record)) : [];
    const modelOutput = isCodexModelOutput(record, payload, payloadType)
      || asyncEvents.some((event) => event && event.kind === 'gate_open');

    // Anything this record adds to the feed comes after the turn's prompt, so a waiting prompt (and
    // the model/effort rows held with it) is released first. An async question the model delivers
    // counts as model output even when its tool-call record is missing from the bytes.
    if (isTaskComplete || modelOutput || asyncEvents.length) {
      releasePrompt(out);
      releaseHeldMeta(out);
      if (modelOutput) turnHasOutput = true;
    }
    for (const event of asyncEvents) out.push(entry(event, { sourceOrder: order }));

    if (record.type === 'session_meta') {
      const meta = { abs_ms: absMs, kind: 'meta' };
      if (typeof payload.model === 'string' && payload.model.trim()) meta.model = payload.model.trim();
      if (typeof payload.cwd === 'string' && payload.cwd.trim()) meta.cwd = payload.cwd.trim();
      if (Object.keys(meta).length > 2) heldMeta.push(entry(meta, { sourceOrder: order }));
      return out;
    }

    // `turn_context` is where a codex rollout states the turn's ACTUAL model and reasoning effort
    // (`{model, effort: 'low'|'medium'|…}`) — session_meta frequently carries neither (verified on
    // tests/fixtures/codex_basic_sub_agent_baseline_pre_recapture.json, whose session_meta has no
    // model at all while turn_context has model + effort). The same record type already feeds the
    // per-child header (live_feed_codex_notes codexChildFactsFromRecords); reading it here is what
    // lets a codex PARENT card serve "model · effort" on its meta line (U02). Absent-honest: a
    // rollout without the fields emits nothing, and nothing is defaulted.
    if (record.type === 'turn_context') {
      if (!turnNativeId && typeof payload.turn_id === 'string') turnNativeId = payload.turn_id.trim();
      const meta = { abs_ms: absMs, kind: 'meta' };
      if (typeof payload.model === 'string' && payload.model.trim()) meta.model = payload.model.trim();
      if (typeof payload.effort === 'string' && payload.effort.trim()) meta.effort = payload.effort.trim();
      if (Object.keys(meta).length > 2) heldMeta.push(entry(meta, { sourceOrder: order }));
      return out;
    }

    // The user set a goal (Codex Desktop's only record of it; the CLI's second): the goal turn's prompt.
    if (record.type === 'event_msg' && payloadType === 'thread_goal_updated') {
      const objective = codexThreadGoalObjective(payload);
      if (objective && objective !== lastGoalObjective
        && !pendingPrompt?.items.some((item) => item.goal && item.fullText === objective.slice(0, 4000))) {
        // A request still waiting for output is not replaced by the goal (it is no user message of that turn).
        if (pendingPrompt && !pendingPrompt.items.every((item) => item.goal)) {
          releasePrompt(out);
          releaseHeldMeta(out);
        }
        planGeneration++;
        pendingPrompt = { items: [{ absMs, text: clamp(objective, CAPS.promptText), fullText: objective.slice(0, 4000), order,
          notice: false, scheduled: false, goal: true }], afterOutput: turnHasOutput };
      }
      if (objective) lastGoalObjective = objective;
      return out;
    }

    if (record.type === 'event_msg' && payloadType === 'task_started') {
      // A prompt still waiting from the turn before belonged to that turn, which ended with no model
      // output (killed): it keeps its row instead of being replaced by this turn's prompt. The user's
      // goal is the exception: the core writes it just before the goal turn it starts, so it waits for
      // that turn's output like any prompt of the turn.
      const goalOpensThisTurn = !!pendingPrompt && !pendingPrompt.afterOutput && pendingPrompt.items.every((item) => item.goal);
      if (pendingPrompt && !goalOpensThisTurn) {
        releasePrompt(out);
        releaseHeldMeta(out);
      }
      turnBoundaryEmitted = false;
      turnPromptEvent = null;
      turnHasOutput = false;
      turnStartedMs = absMs;
      turnScheduled = false;
      // A turn killed with no end record left its last message here; it is not this turn's.
      lastAssistant = '';
      turnNativeId = typeof payload.turn_id === 'string' ? payload.turn_id.trim() : '';
      planGeneration++;
      return out;
    }

    if (record.type === 'event_msg' && payloadType === 'turn_aborted') {
      if (pendingPrompt && !pendingPrompt.afterOutput) {
        releasePrompt(out);
        releaseHeldMeta(out);
      }
      pendingPrompt = null;
      // The aborted turn's own prompt row states how it ended (a cancelled turn has no Stop row).
      const abortedAt = codexTurnAbortedAt(record);
      if (turnPromptEvent && abortedAt != null) Object.assign(turnPromptEvent, { turn_outcome: TURN_OUTCOME_CANCELLED,
        turn_outcome_source: CODEX_TURN_ABORTED_SOURCE, turn_outcome_ms: abortedAt });
      endTurn();
      return out;
    }

    const isUserMessage =
      (record.type === 'response_item' && payloadType === 'message' && payload.role === 'user') ||
      payloadType === 'user_message';
    if (isUserMessage) {
      const rawPrompt = codexPayloadText(payload);
      if (isCodexAsyncQuestionReply(rawPrompt)) return out;
      const kinds = payload.internal_chat_message_metadata_passthrough?.content_item_kinds;
      // Thread goals (the header's goal rule). The core's goal-turn input is never a prompt; it opens a
      // promptless generation when its turn has no prompt of its own yet.
      if (isCodexGoalContinuationInput(rawPrompt, kinds)) {
        if (!pendingPrompt && !turnHasOutput && turnStartedMs != null && !turnBoundaryEmitted) {
          turnBoundaryEmitted = true;
          out.push(entry(null, { startsGeneration: true, sourceOrder: order, boundaryMs: turnStartedMs }));
        }
        return out;
      }
      const goal = codexUserGoalMessage(rawPrompt, kinds);
      if (goal && goal.kind === 'cleared') lastGoalObjective = '';
      if (goal && goal.kind !== 'set') return out;
      if (goal) lastGoalObjective = goal.objective;
      // The goal turn's injected environment context never replaces the user's waiting goal.
      if (!goal && pendingPrompt && pendingPrompt.items.every((item) => item.goal)
        && ((Array.isArray(kinds) && kinds.length === 1 && kinds[0] === 'environments.environment_context')
          || isCodexInjectedUserContextText(rawPrompt))) return out;
      // A heartbeat wake: the automation's prompt out of its envelope (the header's last rule).
      const scheduled = goal ? '' : codexHeartbeatInstructions(rawPrompt, kinds);
      // ChatGPT for Chrome: the user's own words, not the injected "# Chrome tabs:" block — the same
      // strip (and the same whole-text fallback when no words follow it) the live prompt row uses.
      const fullText = goal ? goal.objective : scheduled || codexChromeRequestText(rawPrompt) || rawPrompt;
      const prompt = clamp(fullText, CAPS.promptText);
      if (!prompt) return out;
      // Some rollout versions mirror the protocol envelope as event_msg.user_message, where the
      // child-id helper has no response_item to inspect. The complete envelope is still provider
      // generated; ordinary human prose that merely mentions a child remains a human message.
      const notice = !scheduled && (!!codexSubagentNotificationId(record)
        || /^\s*<subagent_notification>[\s\S]*<\/subagent_notification>\s*$/.test(rawPrompt));
      const key = `${absMs}:${prompt}`;
      if (!notice && !seenPrompts.has(key)
        && !pendingPrompt?.items.some(item => item.absMs === absMs && item.text === prompt)) planGeneration++;
      const item = { absMs, text: prompt, fullText: fullText.slice(0, 4000), order, notice, scheduled: !!scheduled, goal: !!goal };
      if (item.notice && pendingPrompt) {
        // Back-to-back notices are all kept. A notice never displaces a waiting real prompt, and in
        // that case it is DROPPED: it gets no row of its own (the child's finish still shows through
        // the watch, not through this prompt row), because the real prompt owns the turn.
        if (pendingPrompt.items.every((waiting) => waiting.notice)) pendingPrompt.items.push(item);
        return out;
      }
      pendingPrompt = { items: [item], afterOutput: turnHasOutput };
      return out;
    }

    const isAssistantMessage =
      (record.type === 'event_msg' && payloadType === 'agent_message') ||
      (record.type === 'response_item' && payloadType === 'message' && payload.role === 'assistant');
    if (isAssistantMessage) {
      const text = codexPayloadText(payload);
      // A declared legacy rollout writes adjacent agent_message / response_item
      // encodings of one commentary. Keep the first native time, as the notes
      // tail does; comparing only displayed prefixes could merge distinct text.
      const previous = legacyCommentary;
      legacyCommentary = legacyHistory && record.type === 'event_msg'
        && payloadType === 'agent_message' && payload.phase === 'commentary'
        && text && text.length <= CAPS.noteText && Number.isFinite(absMs) && absMs > 0
        ? { text, at: absMs, order } : null;
      if (legacyHistory && previous && previous.order + 1 === order
        && record.type === 'response_item' && payload.phase === 'commentary'
        && text === previous.text && absMs >= previous.at) return out;
      // A heartbeat turn's decision block uses its native display text.
      const shown = turnScheduled ? codexHeartbeatAnswerText(text) : null;
      const value = clampBlock(shown ?? text, CAPS.noteText);
      if (shown === '') lastAssistant = ''; // quiet heartbeat has no stop-text fallback

      const key = `${absMs}:${value}`;
      if (value && !seenAssistant.has(key)) {
        seenAssistant.add(key);
        lastAssistant = value;
        out.push(entry({ abs_ms: absMs, kind: 'note', text: value }, { sourceOrder: order }));
      }
      return out;
    }

    // A code-mode cell's command ended: its CommandExecution item, whose id is the id the command's hooks carry
    // (tool_use_id), joins the first waiting cell of the item's turn that runs that exact command.
    if (record.type === 'event_msg' && payloadType === 'item_completed' && payload.item
      && payload.item.type === 'CommandExecution' && typeof payload.item.id === 'string' && payload.item.id
      && Array.isArray(payload.item.command)) {
      const ran = payload.item.command[payload.item.command.length - 1];
      const itemTurn = typeof payload.turn_id === 'string' && payload.turn_id.trim() ? payload.turn_id.trim() : turnNativeId;
      const at = typeof ran === 'string'
        ? cellsAwaitingItem.findIndex((cell) => cell.turn_id === itemTurn && cell.command === ran) : -1;
      if (at >= 0) cellsAwaitingItem.splice(at, 1)[0].exec_id = payload.item.id;
    }

    const isToolStart =
      record.type === 'response_item' &&
      (payloadType === 'function_call' || payloadType === 'custom_tool_call');
    if (isToolStart) {
      const name = String(payload.name || '').trim();
      if (!name) return out;
      const args = codexToolArguments(payload);
      const callId = String(payload.call_id || payload.id || `#${order}:${name}`);
      const started = entry({
        abs_ms: absMs,
        kind: 'tool_start',
        name,
        detail: summarizeToolInput(args),
      }, { sourceOrder: order });
      out.push(started);
      // A code-mode cell running one exact command: its identity for the cold open's cell-to-hook join.
      const command = payloadType === 'custom_tool_call' ? codexExecCellCommand(payload.input) : null;
      const ownTurn = payload.internal_chat_message_metadata_passthrough
        && payload.internal_chat_message_metadata_passthrough.turn_id;
      const cellTurn = typeof ownTurn === 'string' && ownTurn.trim() ? ownTurn.trim() : turnNativeId;
      const cell = command !== null && typeof payload.call_id === 'string' && payload.call_id && cellTurn
        ? { call_id: payload.call_id, turn_id: cellTurn, command, exec_id: null } : null;
      if (cell) {
        rememberCodexCell(started.event, cell, 'start');
        cellsAwaitingItem.push(cell);
        while (cellsAwaitingItem.length > MAX_OPEN_CODEX_TOOLS) cellsAwaitingItem.shift();
      }
      let gateKind = '';
      // The currently admitted Work worker route rejects this root-only tool.
      // A failed child invocation is still a tool pair, never a user gate. The
      // explicit policy is set only by the Work child constructor; root/Codex
      // questions and Work child permission/async sources retain their behavior.
      // Reopen this policy only with an independently permitted native child source.
      if (name === 'request_user_input') {
        if (workChildRootOnlyQuestion !== true) gateKind = 'question';
      }
      else if (isCodexPermissionRequestFunctionCall(record)) gateKind = 'permission';
      if (gateKind) {
        const gate = { abs_ms: absMs, kind: 'gate_open', gate_kind: gateKind };
        if (gateKind === 'question') {
          const questions = normalizeQuestions(args && args.questions);
          if (questions) gate.questions = questions;
        } else {
          const command = args && (args.cmd || args.command);
          const justification = args && args.justification;
          if (typeof command === 'string' && command.trim()) gate.command = clamp(command, CAPS.command);
          if (typeof justification === 'string' && justification.trim()) {
            gate.justification = clamp(justification, CAPS.justification);
          }
        }
        out.push(entry(gate, { sourceOrder: order }));
      }
      // A native function call (a rollout `function_call`, e.g. clock.sleep) is its own hooks' tool: their tool_use_id
      // is its call_id (Codex Desktop 26.1111 / core 0.169: PreToolUse tool_name `clocksleep`, namespace + name), so
      // its identity for the cold open's join is that id itself, known from the call's own record. Only a call whose
      // rebuilt rows are its start and end alone is joined. A call whose rebuild writes another row that its own hooks
      // write again stays as it is: a gate call (a question or a permission request), the async question tool
      // request_user_input_async (lib/codex_async_questions.js TOOL: its accepted output opens the question card, and
      // so does its PostToolUse) and update_plan (its checklist row).
      const functionCall = payloadType === 'function_call' && !gateKind && !['update_plan', 'request_user_input_async'].includes(name)
        && typeof payload.call_id === 'string' && payload.call_id
        ? { call_id: payload.call_id, turn_id: cellTurn || '', command: null, exec_id: payload.call_id } : null;
      if (functionCall) rememberCodexCell(started.event, functionCall, 'start');
      openTools.set(callId, { name, abs_ms: absMs, gate_kind: gateKind, planInput: name === 'update_plan' ? args : null, planGeneration,
        cell: cell || functionCall });
      while (openTools.size > MAX_OPEN_CODEX_TOOLS) openTools.delete(openTools.keys().next().value);
      return out;
    }

    const isToolEnd =
      record.type === 'response_item' &&
      (payloadType === 'function_call_output' || payloadType === 'custom_tool_call_output');
    if (isToolEnd) {
      const callId = String(payload.call_id || payload.id || '');
      const open = openTools.get(callId);
      if (!open) return out;
      if (open.gate_kind) {
        const answered = { abs_ms: absMs, kind: 'gate_answered' };
        const waited = waitedMs(absMs, open.abs_ms);
        if (waited != null) answered.waited_ms = waited;
        if (open.gate_kind === 'question') {
          let raw = payload.output;
          if (typeof raw === 'string') {
            try { raw = JSON.parse(raw); } catch { /* keep durable string */ }
          }
          const answers = normalizeAnswers(raw && raw.answers ? raw.answers : raw);
          if (answers) answered.answers = answers;
        }
        out.push(entry(answered, { sourceOrder: order }));
      }
      const ended = entry({
        abs_ms: absMs,
        kind: 'tool_end',
        name: open.name,
        detail: '',
        ok: payload.success !== false && !(workChildRootOnlyQuestion === true && open.name === 'request_user_input'
          && payload.success !== true && payload.output === 'request_user_input can only be used by the root thread'),
      }, { sourceOrder: order });
      if (open.cell) rememberCodexCell(ended.event, open.cell, 'end');
      out.push(ended);
      const todo = open.name === 'update_plan' && open.planGeneration === planGeneration
        && codexPlanResultSucceeded(payload.output, payload.success) ? codexPlanTodoEvent(open.planInput, absMs) : null;
      if (todo) out.push(entry(todo, { sourceOrder: order }));
      openTools.delete(callId);
      return out;
    }

    if (isTaskComplete) {
      const finalText = payload.last_agent_message || lastAssistant;
      const shown = turnScheduled && typeof finalText === 'string' ? codexHeartbeatAnswerText(finalText) : null;
      const stopText = clampBlock(shown ?? finalText, CAPS.stopText);
      out.push(entry({ abs_ms: absMs, kind: 'stop', text: stopText }, { sourceOrder: order }));
      endTurn();
    }
    return out;
  }

  // End of a whole file: the held model/effort rows still describe the session, so they are kept —
  // unless the last turn is undecided (started, or with a prompt waiting, and no model output yet).
  // Then its rows are withheld with it (see the header: serving them would hide the turn's prompt
  // hook on cold open).
  function finish() {
    const out = [];
    if (turnUndecided()) return out;
    releaseHeldMeta(out);
    return out;
  }

  return { push, finish, waitingSince };
}

function parseCodexRollout(text, watch) {
  const { records, malformed_lines } = parseJsonl(text);
  const parser = createCodexRolloutParser({ watch });
  const entries = [];
  for (const record of records) entries.push(...parser.push(record));
  entries.push(...parser.finish());
  return { entries, malformed_lines, withheld_from_ms: parser.waitingSince() };
}

// cursor-agent 2026.10.01 composer transcripts write redacted thinking as an assistant text block
// "[REDACTED]" and append "\n\n[REDACTED]" to text followed by redacted thinking (2026-10-11 hp-02).
// That marker is not assistant text and is never served as a note or final text. Measured on the CLI
// only: parseCursorTranscript strips it when its caller says the transcript is a CLI transcript
// (stripRedactionMarker), never for an IDE transcript.
function withoutRedactionMarker(text) {
  const value = String(text || '').replace(/(?:\s*\n\n\[REDACTED\])+\s*$/, '');
  return value.trim() === '[REDACTED]' ? '' : value;
}

function parseCursorTranscript(text, options = {}) {
  const { records, malformed_lines } = parseJsonl(text);
  // Do not turn unqualified project/voice/inter-agent USERs into human turns,
  // or their following assistants/EOF into ordinary own-turn completion.
  const {ordinaryCursorAttribution}=require('./cursor_ide_native_callback_logical_source');
  if(records.some(r=>!ordinaryCursorAttribution(r)||r.message&&!ordinaryCursorAttribution(r.message)))
    return {entries:[],malformed_lines:malformed_lines+1};
  const assistantText = options.stripRedactionMarker === true ? withoutRedactionMarker : value => value || '';
  const entries = [];
  const openTools = new Map();
  let lastAssistant = '';
  let order = 0;
  for (const record of records) {
    const absMs = recordMs(record);
    order += 1;
    const blocks = contentBlocks(record.message);
    if (record.role === 'user') {
      let toolResult = false;
      for (const block of blocks) {
        if (!block || block.type !== 'tool_result') continue;
        toolResult = true;
        const callId = String(block.tool_use_id || block.tool_call_id || '');
        const open = openTools.get(callId);
        if (!open) continue;
        if (open.question) {
          let raw = block.content;
          if (typeof raw === 'string') {
            try { raw = JSON.parse(raw); } catch { /* keep durable string */ }
          }
          const answered = { abs_ms: absMs, kind: 'gate_answered', ...open.identity };
          const waited = waitedMs(absMs, open.abs_ms);
          if (waited != null) answered.waited_ms = waited;
          const answers = normalizeAnswers(raw && raw.answers ? raw.answers : raw);
          if (answers) answered.answers = answers;
          entries.push(entry(answered, { sourceOrder: order }));
        }
        entries.push(entry({
          abs_ms: absMs,
          kind: 'tool_end',
          name: open.name,
          ...open.identity,
          detail: '',
          ok: block.is_error !== true,
        }, { sourceOrder: order }));
        openTools.delete(callId);
      }
      if (toolResult) continue;
      const rawPrompt = textFromBlocks(blocks);
      // Current native Cursor transcripts wrap the actual request in a timestamp
      // and user_query. Keep literal XML inside an ordinary unwrapped user message.
      const wrapped = rawPrompt.match(/^\s*(?:<timestamp>[\s\S]*?<\/timestamp>\s*)?<user_query>([\s\S]*)<\/user_query>\s*$/i);
      const fullPrompt = (wrapped ? wrapped[1].trim() : rawPrompt).slice(0, 4000);
      const prompt = clamp(fullPrompt, CAPS.promptText);
      if (prompt) {
        entries.push(entry(
          { abs_ms: absMs, kind: 'prompt', text: prompt, full_prompt: fullPrompt, prompt_origin: 'human' },
          { startsGeneration: true, sourceOrder: order },
        ));
      }
      continue;
    }
    if (record.role === 'assistant') {
      if (typeof record.model === 'string' && record.model.trim()) {
        entries.push(entry(
          { abs_ms: absMs, kind: 'meta', model: record.model.trim() },
          { sourceOrder: order },
        ));
      }
      for (const [blockIndex, block] of blocks.entries()) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text') {
          const value = clampBlock(assistantText(block.text), CAPS.noteText);
          if (value) {
            lastAssistant = value;
            entries.push(entry({ abs_ms: absMs, kind: 'note', text: value }, { sourceOrder: order }));
          }
          continue;
        }
        if (block.type !== 'tool_use') continue;
        const name = String(block.name || '').trim();
        if (!name) continue;
        const input = toolInput(block);
        const callId = String(block.id || block.tool_use_id || `#${order}:${blockIndex}:${name}`);
        // Clockless artifacts still distinguish separate identical calls. Native
        // IDs are preferable; an artifact ordinal is only a reader identity.
        const identity = block.id || block.tool_use_id
          ? { cursor_tool_use_id: callId } : { cursor_artifact_call_id: callId };
        const question = /^AskQuestion$/i.test(name);
        entries.push(entry({
          abs_ms: absMs,
          kind: 'tool_start',
          name,
          detail: summarizeToolInput(input),
          ...identity,
        }, { sourceOrder: order }));
        if (question) {
          const gate = { abs_ms: absMs, kind: 'gate_open', gate_kind: 'question', ...identity };
          const questions = normalizeQuestions(input && input.questions);
          if (questions) gate.questions = questions;
          entries.push(entry(gate, { sourceOrder: order }));
        }
        openTools.set(callId, { name, abs_ms: absMs, question, identity });
      }
      continue;
    }
    if (record.type === 'turn_ended') {
      const completed = !/abort|cancel|error/i.test(`${record.status || ''} ${record.error || ''}`);
      if (completed) {
        entries.push(entry({
          abs_ms: absMs,
          kind: 'stop',
          text: clampBlock(lastAssistant, CAPS.stopText),
        }, { sourceOrder: order }));
      }
    }
  }
  return { entries, malformed_lines };
}

function parseAgyTranscript(text, watch) {
  const parsed = parseJsonl(text);
  const derived = deriveAgyTailEvents({ text, baseAbsMs: 0 });
  const entries = derived.entries.map((item, sourceOrder) => copyAgyEntryProvenance(item, entry(item.event, {
    startsGeneration: item.event.kind === 'prompt',
    sourceOrder,
  })));
  const result = { entries, malformed_lines: parsed.malformed_lines };
  // The native calls this history serves (step, tool, arguments): live_feed_service.js uses them to keep
  // a later hook start of the same call from serving it twice.
  rememberAgyHistoryCalls(result, agyHistoryCallsFromEntries(derived.entries));
  if (watch) attachAgyHistoryProvenance(result, {
    watch, records: parsed.records, parsedEntries: entries, sourceText: text,
    malformedLines: parsed.malformed_lines,
  });
  return result;
}

function parseCoworkAudit(text) {
  const parsed = parseJsonl(text);
  const { events } = parseCoworkAuditRecords(parsed.records, {});
  const entries = events.map((event, sourceOrder) => entry(event, {
    startsGeneration: event.kind === 'prompt',
    sourceOrder,
  }));
  return { entries, malformed_lines: parsed.malformed_lines };
}

function splitGrokTurns(records) {
  const turns = [];
  let current = null;
  for (const record of records) {
    if (record && record.type === 'turn_started') {
      if (current) turns.push(current);
      current = { records: [record], start_ms: grokEventTimeMs(record) || 0, end_ms: Infinity };
      continue;
    }
    if (!current) continue;
    current.records.push(record);
    if (record && record.type === 'turn_ended') {
      current.end_ms = grokEventTimeMs(record) || current.start_ms;
      current.terminal = record.outcome === 'completed';
      current.cancelled_ms = GROK_CANCELLED_OUTCOMES.includes(record.outcome) ? grokEventTimeMs(record) || null : null;
      turns.push(current);
      current = null;
    }
  }
  if (current) turns.push(current);
  for (let i = 0; i < turns.length; i += 1) {
    if (!Number.isFinite(turns[i].end_ms)) {
      turns[i].end_ms = turns[i + 1] ? turns[i + 1].start_ms - 1 : Infinity;
    }
  }
  return turns;
}

function parseGrokSession(eventsText, updatesText, summary) {
  const eventParsed = parseJsonl(eventsText);
  const updateParsed = parseJsonl(updatesText);
  const entries = [];
  let order = 0;
  for (const turn of splitGrokTurns(eventParsed.records)) {
    entries.push(entry(null, {
      startsGeneration: true,
      sourceOrder: order++,
      boundaryMs: turn.start_ms,
    }));
    const lifecycle = parseGrokSessionEvents(turn.records, {}, { summary }).events;
    const updateRecords = updateParsed.records.filter((record) => {
      const ms = grokUpdatesRecordMs(record);
      return ms >= turn.start_ms && ms <= turn.end_ms;
    });
    const updateState = {};
    const narrative = parseGrokUpdatesRecords(updateRecords, updateState).events;
    const merged = lifecycle.concat(narrative).sort((a, b) => {
      const delta = (a.abs_ms || 0) - (b.abs_ms || 0);
      return delta;
    });
    // A turn the session ended cancelled states it on its own prompt row (lib/live_feed_turn_outcome.js).
    const prompt = merged.filter((event) => event.kind === 'prompt' && !event.agent_id).at(-1);
    if (prompt && Number.isFinite(turn.cancelled_ms) && turn.cancelled_ms > 0) Object.assign(prompt, { turn_outcome: TURN_OUTCOME_CANCELLED,
      turn_outcome_source: GROK_TURN_ENDED_SOURCE, turn_outcome_ms: turn.cancelled_ms });
    for (const event of merged) {
      entries.push(entry(event, {
        startsGeneration: event.kind === 'prompt',
        sourceOrder: order++,
      }));
    }
    if (turn.terminal) {
      entries.push(entry({
        abs_ms: Number.isFinite(turn.end_ms) ? turn.end_ms : turn.start_ms,
        kind: 'stop',
        text: clampBlock(updateState.lastAgentText || '', CAPS.stopText),
      }, { sourceOrder: order++ }));
    }
  }
  return {
    entries,
    malformed_lines: eventParsed.malformed_lines + updateParsed.malformed_lines,
    missing_updates: !String(updatesText || '').trim(),
  };
}

/*
 * A Grok 2.0.9 (unified store) session's history: the ops lib/grok_unified_live_adapter.js history() built from the store
 * with the live feed's own row builder, in native order: rows, a boundary for a turn whose prompt cannot be read, and a
 * cancel for a turn the store ended cancelled, which states it on its own prompt row (lib/live_feed_turn_outcome.js),
 * as a 1.x turn_ended does, with the vendor's stop reason when the store states one. Nothing is re-derived here.
 */
function parseGrokUnifiedOps(ops, { complete = true } = {}) {
  const entries = [];
  let order = 0;
  let prompt = null;
  for (const op of Array.isArray(ops) ? ops : []) {
    if (!op || typeof op !== 'object') continue;
    if (op.kind === 'boundary') {
      prompt = null;
      entries.push(entry(null, { startsGeneration: true, sourceOrder: order++, boundaryMs: op.abs_ms }));
    } else if (op.kind === 'cancel') {
      if (prompt && Number.isFinite(op.at_ms) && op.at_ms > 0 && typeof op.source === 'string' && op.source) {
        Object.assign(prompt, { turn_outcome: TURN_OUTCOME_CANCELLED, turn_outcome_source: op.source, turn_outcome_ms: op.at_ms,
          ...(TURN_STOP_REASONS.includes(op.reason) ? { turn_outcome_reason: op.reason } : {}) });
      }
    } else if (op.kind === 'row' && op.row && typeof op.row === 'object' && typeof op.row.kind === 'string' && op.row.kind) {
      const event = { ...op.row };
      const primaryPrompt = event.kind === 'prompt' && !event.agent_id;
      if (primaryPrompt) prompt = event;
      entries.push(entry(event, { startsGeneration: primaryPrompt, sourceOrder: order++ }));
    }
  }
  return { entries, malformed_lines: 0, incomplete_store: complete !== true };
}

function generationFromEntries(rawEntries, index, boundaryObserved) {
  const events = rawEntries.map((item) => item.event).filter(Boolean);
  const prompt = events.find((event) => event.kind === 'prompt');
  const stop = [...events].reverse().find((event) => event.kind === 'stop');
  const times = events.map((event) => event.abs_ms).filter(Number.isFinite);
  return {
    index,
    has_prompt: !!prompt,
    prompt_text: prompt ? prompt.text : '',
    boundary_observed: boundaryObserved === true,
    started_at_ms: times.length ? Math.min(...times) : 0,
    ended_at_ms: stop && Number.isFinite(stop.abs_ms) ? stop.abs_ms : null,
    terminal: !!stop,
    complete_from_start: !!prompt,
    events,
  };
}

/*
 * A boundary can precede its prompt (Grok turn_started). In that case the prompt joins the
 * boundary's still-empty/meta-only generation. Prelude metadata similarly joins Generation 1
 * instead of creating a synthetic Generation 0.
 */
function buildGenerations(entries) {
  const generations = [];
  let prelude = [];
  let current = null;
  let boundaryObserved = false;
  const finish = () => {
    if (!current || !current.length) return;
    generations.push(generationFromEntries(current, generations.length, boundaryObserved));
    current = null;
    boundaryObserved = false;
  };
  for (const item of Array.isArray(entries) ? entries : []) {
    if (!item || typeof item !== 'object') continue;
    const isPrompt = item.event && item.event.kind === 'prompt';
    if (item.starts_generation) {
      if (!current) {
        const preludeHasContent = prelude.some(
          (value) => value.event && value.event.kind !== 'meta',
        );
        if (preludeHasContent) {
          // The artifact began mid-generation and later reached an observable prompt. Preserve
          // that leading content as an honest partial prior generation; never merge it into the
          // later prompt merely because the original prompt scrolled out of the supplied bytes.
          current = prelude;
          prelude = [];
          boundaryObserved = false;
          finish();
          current = [];
        } else {
          current = prelude;
          prelude = [];
        }
        boundaryObserved = true;
      } else {
        const hasPrompt = current.some((value) => value.event && value.event.kind === 'prompt');
        const hasContent = current.some((value) => value.event && !['meta'].includes(value.event.kind));
        if (isPrompt && !hasPrompt && !hasContent) {
          // turn_started/meta followed by its durable prompt: same generation
        } else {
          finish();
          current = [];
          boundaryObserved = true;
        }
      }
    }
    if (current) current.push(item);
    else prelude.push(item);
  }
  if (current) finish();
  else if (prelude.length) {
    generations.push(generationFromEntries(prelude, 0, false));
  }
  return generations;
}

function coverageForGenerations(generations) {
  if (!generations.length) {
    return { current_generation: 'none', prior_generations: 'none' };
  }
  const current = generations[generations.length - 1];
  const prior = generations.slice(0, -1);
  return {
    current_generation: current.complete_from_start ? 'full' : 'partial',
    prior_generations:
      !prior.length ? 'none' : prior.every((generation) => generation.complete_from_start) ? 'full' : 'partial',
  };
}

function reconstructProviderHistory(options = {}) {
  const watch = options.watch && typeof options.watch === 'object' ? options.watch : {};
  const family = options.family || artifactFamilyForWatch(watch);
  const capability = FAMILY_CAPABILITIES[family] || FAMILY_CAPABILITIES[ARTIFACT_FAMILIES.UNKNOWN];
  let parsed = { entries: [], malformed_lines: 0 };
  if (family === ARTIFACT_FAMILIES.CLAUDE_TRANSCRIPT) parsed = parseClaudeTranscript(options.text, { session_id: watch.session_id || '', source_host: watch.source === 'ssh' ? watch.host || watch.remote_host || '' : '' },watch);
  else if (family === ARTIFACT_FAMILIES.COWORK_AUDIT) parsed = parseCoworkAudit(options.text);
  else if (family === ARTIFACT_FAMILIES.CODEX_ROLLOUT) parsed = parseCodexRollout(options.text, watch);
  else if (family === ARTIFACT_FAMILIES.AGY_TRANSCRIPT) parsed = parseAgyTranscript(options.text, watch);
  else if (family === ARTIFACT_FAMILIES.GROK_SESSION) {
    parsed = parseGrokSession(options.eventsText, options.updatesText, options.summary);
  } else if (family === ARTIFACT_FAMILIES.GROK_UNIFIED_STORE) {
    parsed = parseGrokUnifiedOps(options.ops, { complete: options.complete });
  }
  const generations = buildGenerations(parsed.entries);
  const coverage = coverageForGenerations(generations);
  const limitations = [...capability.limitations];
  if (parsed.missing_updates) limitations.push('updates.jsonl was not supplied; narrative boundaries are partial');
  if (parsed.incomplete_store) limitations.push('the store read ended at a blob it did not hold; later rows are partial');
  if (parsed.malformed_lines) limitations.push(`${parsed.malformed_lines} malformed artifact line(s) were ignored`);
  const result = {
    surface: providerSurfaceKey(watch),
    family,
    // A Codex rollout whose last turn is still waiting for the model's first output: that turn is
    // left out of `generations`, and this is when it began (epoch ms), so a cold open does not
    // treat that turn's hooks as already covered. null otherwise (and for every other family).
    withheld_turn_from_ms: Number.isFinite(parsed.withheld_from_ms) ? parsed.withheld_from_ms : null,
    status: generations.length ? (coverage.current_generation === 'full' ? 'available' : 'partial') : 'unavailable',
    coverage,
    generations,
    current_generation: generations.length ? generations[generations.length - 1] : null,
    malformed_lines: parsed.malformed_lines || 0,
    limitations,
  };
  if (family === ARTIFACT_FAMILIES.AGY_TRANSCRIPT) {
    copyAgyHistoryProvenance(parsed, result);
    rememberAgyHistoryCalls(result, agyHistoryNativeCalls(parsed));
  }
  if (Array.isArray(parsed.background_tasks)) { result.background_tasks = parsed.background_tasks; result.background_inputs = parsed.background_inputs; }
  return result;
}

module.exports = {
  ARTIFACT_FAMILIES,
  FAMILY_CAPABILITIES,
  artifactFamilyForWatch,
  providerSurfaceKey,
  capabilityForWatch,
  parseJsonl,
  parseClaudeTranscript,
  claudeNativeHumanPromptEvidence,
  claudeNativeCurrentPromptEvidence,
  leaseClaudeNativeHumanPrompts,
  claudeNativeQuestionHistoryEvidence,
  claudeNativeToolHistoryEvidence,
  claudeDesktopHistoryPlanCall,
  parseCoworkAudit,
  createCodexRolloutParser,
  parseCodexRollout,
  codexScriptStringField,
  codexExecCellCommand,
  codexNativeCellEvidence,
  parseCursorTranscript,
  withoutRedactionMarker,
  parseAgyTranscript,
  parseGrokSession,
  parseGrokUnifiedOps,
  buildGenerations,
  reconstructProviderHistory,
};
