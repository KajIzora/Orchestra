'use strict';
const {cursorNativeComposerCte,cursorNativeHeaderLogLease}=require('../cursor_chat_db');

/*
 * live_feed_stats/cursor.js — U10/U11 reader for cursor-cli and cursor-ide (local and over ssh).
 *
 * EFFORT (U10). Cursor hook bodies carry the model's knobs as `model_params`, a list of
 * `{ id, value }` pairs (field names measured in the 2026-09 hook log, research-other.md):
 *   { id: 'effort',    value: 'high' }   IDE (grok / claude models), on sessionStart,
 *                                        beforeSubmitPrompt, afterAgentThought, afterAgentResponse,
 *                                        stop and sessionEnd (IDE 3.14.27+)
 *   { id: 'reasoning', value: 'xhigh' }  CLI (gpt-5.6-sol), ONLY on afterAgentThought — and only on
 *                                        about half of them (the double-fire twin that also carries
 *                                        model_id)
 *   { id: 'fast', … } { id: 'speed', … } { id: 'context', value: '272k' } are not effort.
 * The IDE composer record (state.vscdb composerData.modelConfig.selectedModels[].parameters) states
 * the same knob as `reasoning_effort` or `effort`. Composer models (`composer-2.5-fast`, the CLI
 * harness default) state no effort at all, and then none is shown. The hook path is per turn: the
 * normalizer (lib/live_turn_normalizer.js normalizeCursorEvent) puts the stated value on the turn's
 * primary `meta` row, sticky within the turn so the twin without model_params does not flap it; the
 * service keeps the last stated value for a turn that states none. Works over ssh too (the same
 * forwarded hook bodies).
 *
 * USAGE (U11), cursor-ide only. The IDE writes the composer's context meter into the GLOBAL
 * state.vscdb, table cursorDiskKV, key `composerData:<conversation_id>`:
 *   contextTokensUsed / contextTokenLimit     e.g. 20,763 / 256,000 (contextUsagePercent 8.11)
 *   promptTokenBreakdown.{totalUsedTokens, maxTokens}   the same pair, used when the first is absent
 *   conversationCheckpointLastUpdatedAt        agent checkpoint that updates the meter
 *   lastUpdatedAt                              legacy composer clock
 * The DB stays on this Mac even for a Remote-SSH window (lib/signal_registry.js cursor-ide ssh
 * note), so this is always a LOCAL read — no ssh command is added. Writes are debounced (the value
 * lands ~15–60 s after the turn), so the read runs ONCE per turn end, CURSOR_IDE_READ_DELAY_MS after
 * the last primary stop (lib/live_feed_stats/turn_end_reads.js), and never polls. The read is one
 * primary-key lookup through a read-only, WAL-respecting sqlite3 connection that returns only the
 * few numbers above (never message content).
 */

const {ordinaryCursorAttribution,cursorAttributionSql}=require('../cursor_ide_native_callback_logical_source');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const { registerStatsReader, statedString, statsFor, platformIdForWatch, clearTaskContextUsage } = require('../live_feed_stats');
const { createTurnEndReader } = require('./turn_end_reads');

const CURSOR_PLATFORMS = Object.freeze(['cursor-cli', 'cursor-ide']);
const SOURCE = 'cursor-composer';
const SQLITE_BIN = '/usr/bin/sqlite3';
// The model_params ids that state a reasoning effort (hook bodies and composerData parameters).
const EFFORT_PARAM_IDS = Object.freeze(['effort', 'reasoning', 'reasoning_effort']);
const CURSOR_IDE_READ_DELAY_MS = 60 * 1000; // the debounced composerData write lands ~15–60 s late
const READ_TIMEOUT_MS = 5000;
const MAX_READ_BYTES = 64 * 1024; // the projected row is a few hundred bytes
const MAX_NATIVE_TOOL_WIRE_BYTES = 128 * 1024; // SQLite wraps the bubble array in escaped JSON
const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{8,160}$/;
const CURSOR_GLOBAL_DB_PARTS = Object.freeze([
  'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb',
]);
const USAGE_FLAG_ENV = 'ORCHESTRA_LIVEFEED_CURSOR_USAGE';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const usageAcquisitions = new WeakMap();
function composerFileSignature(file) {
  try {
    const s = fs.lstatSync(file);
    if (!s.isFile() || s.isSymbolicLink()) return null;
    return JSON.stringify([fs.realpathSync(file), s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]);
  } catch { return null; }
}
function composerReadSignature(file) {
  const main = composerFileSignature(file);
  if (!main) return null;
  let wal;
  try {
    fs.lstatSync(file + '-wal');
    wal = composerFileSignature(file + '-wal');
    if (!wal) return null;
  } catch (error) { if (error.code !== 'ENOENT') return null; wal = 'absent'; }
  return JSON.stringify([main, wal]);
}
function composerSourceIdentity(file) {
  const signature = composerFileSignature(file);
  return signature ? JSON.stringify(JSON.parse(signature).slice(0, 3)) : null;
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** The effort a `model_params` / `parameters` list states, or ''. The last stating entry wins. */
function cursorEffortFromParams(params) {
  let effort = '';
  for (const param of Array.isArray(params) ? params : []) {
    if (!param || typeof param !== 'object') continue;
    const id = String(param.id || '').trim().toLowerCase();
    if (!EFFORT_PARAM_IDS.includes(id)) continue;
    const value = statedString(typeof param.value === 'string' ? param.value : '');
    if (value) effort = value.toLowerCase();
  }
  return effort;
}

/** The effort a Cursor hook body states (its `model_params`), or ''. */
function cursorEffortFromHookBody(body) {
  if (!body || typeof body !== 'object') return '';
  return cursorEffortFromParams(body.model_params);
}

/** The effort a composer's modelConfig states (the first selected model that states one), or ''. */
function cursorEffortFromModelConfig(selectedModels) {
  for (const model of Array.isArray(selectedModels) ? selectedModels : []) {
    const effort = cursorEffortFromParams(model && model.parameters);
    if (effort) return effort;
  }
  return '';
}

/**
 * Pure: one projected composerData row (readCursorComposerUsage's shape) → raw stats
 * ({ usage?, effort? }) or null when it states nothing.
 */
function cursorStatsFromComposer(row) {
  if (!row || typeof row !== 'object') return null;
  const out = {};
  const usage = {};
  const used = num(row.context_tokens_used) != null ? num(row.context_tokens_used) : num(row.breakdown_used_tokens);
  const limit = num(row.context_token_limit) != null ? num(row.context_token_limit) : num(row.breakdown_max_tokens);
  if (used != null && used > 0) usage.context_used_tokens = used;
  if (limit != null && limit > 0) usage.context_window_tokens = limit;
  if (Object.keys(usage).length) {
    usage.source = SOURCE;
    const at = num(row.context_checkpoint_at ?? row.last_updated_at);
    if (at != null && at > 0) usage.stated_at = new Date(at).toISOString();
    out.usage = usage;
  }
  let selected = row.selected_models;
  if (typeof selected === 'string') {
    try { selected = JSON.parse(selected); } catch { selected = null; }
  }
  const effort = cursorEffortFromModelConfig(selected);
  if (effort) out.effort = effort;
  return Object.keys(out).length ? out : null;
}

/**
 * Pure reader over Cursor records: hook bodies (effort from model_params) and projected composer
 * rows (tagged `record_kind: 'cursor-composer'`). The newest statement of each wins.
 */
function cursorStatsFromRecords(records) {
  const out = {};
  for (const record of Array.isArray(records) ? records : [records]) {
    if (!record || typeof record !== 'object') continue;
    if (record.record_kind === 'cursor-composer') {
      const stats = cursorStatsFromComposer(record);
      if (stats && stats.usage) out.usage = stats.usage;
      if (stats && stats.effort && !out.effort) out.effort = stats.effort;
      continue;
    }
    const effort = cursorEffortFromHookBody(record);
    if (effort) {
      out.effort = effort;
      const model = statedString(typeof record.model === 'string' ? record.model : '');
      if (model && model !== 'default') out.model = model;
    }
  }
  return Object.keys(out).length ? out : null;
}

function cursorProviderHome(homeDir) {
  return homeDir || ((process.env.ORCHESTRA_TEST_MODE === '1'
    && String(process.env.ORCHESTRA_TEST_PROVIDER_ROOT || '').trim()) || os.homedir());
}

function cursorGlobalStateDbPath(homeDir) {
  return path.join(cursorProviderHome(homeDir), ...CURSOR_GLOBAL_DB_PARTS);
}

function cursorMonitorPlainAssistantSql(header, body) {
  return `json_type(${header},'$.type')='integer' AND json_extract(${header},'$.type')=2
    AND json_type(${body},'$.type')='integer' AND json_extract(${body},'$.type')=2
    AND json_extract(${header},'$.bubbleId')=json_extract(${body},'$.bubbleId')
    AND json_type(${header},'$.grouping.isRenderable')='true'
    AND json_type(${header},'$.grouping.toolFormerTool') IS NULL
    AND json_type(${header},'$.grouping.toolCallId') IS NULL
    AND json_type(${header},'$.grouping.toolCallCase') IS NULL
    AND json_type(${header},'$.grouping.toolFormerStatus') IS NULL
    AND json_type(${body},'$.toolFormerData') IS NULL
    AND coalesce(json_type(${header},'$.grouping.isSimulatedMsg'),'null') IN ('null','false')
    AND coalesce(json_type(${body},'$.isSimulatedMsg'),'null') IN ('null','false')
    AND json_extract(${header},'$.grouping.simulatedMsgReason') IS NULL
    AND json_extract(${body},'$.simulatedMsgReason') IS NULL
    AND json_type(${body},'$.simulatedMessageMetadata') IS NULL
    AND json_type(${body},'$.requestId')='text' AND json_extract(${body},'$.requestId')=''
    AND json_type(${header},'$.generationId') IS NULL AND json_type(${body},'$.generationId') IS NULL
    AND json_type(${header},'$.grouping.generationId') IS NULL
    AND json_type(${header},'$.generation_id') IS NULL AND json_type(${body},'$.generation_id') IS NULL
    AND (json_type(${body},'$.allThinkingBlocks') IS NULL OR (json_type(${body},'$.allThinkingBlocks')='array' AND json_array_length(${body},'$.allThinkingBlocks')=0))
    AND json_type(${body},'$.toolResults')='array' AND json_array_length(${body},'$.toolResults')=0
    AND (json_type(${body},'$.codeBlocks') IS NULL OR (json_type(${body},'$.codeBlocks')='array' AND json_array_length(${body},'$.codeBlocks')=0))
    AND json_type(${header},'$.startedAtMs')='integer' AND json_type(${body},'$.startedAtMs')='integer'
    AND json_extract(${header},'$.startedAtMs')=json_extract(${body},'$.startedAtMs')
    AND json_extract(${header},'$.createdAt')=json_extract(${body},'$.createdAt')
    AND json_type(${header},'$.completedAtMs') IS NULL AND json_type(${body},'$.completedAtMs') IS NULL`;
}

// This projects only the boundary clock of a native thought. The thinking
// payload and signature never leave SQLite, even during monitor acquisition.
function cursorMonitorThoughtSql(header, body) {
  return `${cursorMonitorPlainAssistantSql(header,body)}
    AND json_type(${header},'$.grouping.hasThinking')='true'
    AND json_type(${header},'$.grouping.hasText') IS NULL
    AND json_extract(${header},'$.grouping.capabilityType')=30 AND json_extract(${body},'$.capabilityType')=30
    AND json_type(${body},'$.text')='text' AND json_extract(${body},'$.text')=''
    AND json_type(${body},'$.allThinkingBlocks')='array' AND json_array_length(${body},'$.allThinkingBlocks')=0
    AND json_type(${body},'$.thinking')='object'
    AND (SELECT count(*) FROM json_each(${body},'$.thinking'))=2
    AND json_type(${body},'$.thinking.text')='text' AND length(json_extract(${body},'$.thinking.text'))>0
    AND json_type(${body},'$.thinking.signature')='text'
    AND json_type(${body},'$.thinkingDurationMs')='integer' AND json_extract(${body},'$.thinkingDurationMs')>0
    AND json_extract(${header},'$.grouping.thinkingDurationMs')=json_extract(${body},'$.thinkingDurationMs')`;
}

/**
 * ONE bounded read of a composer's context meter from state.vscdb: a primary-key lookup through a
 * read-only, WAL-respecting connection (`?mode=ro`, the same connection lib/cursor_chat_db.js
 * cursorComposerTitle opens at watch link; `immutable=1` when there is no WAL), returning only the
 * numbers — never message content.
 * Resolves to the projected row (`record_kind: 'cursor-composer'`) or null (no DB, no row, a busy
 * or unreadable DB). Never rejects.
 */
function readCursorComposerUsage(conversationId, options = {}) {
  const conv = String(conversationId || '').trim();
  if (!CONVERSATION_ID_RE.test(conv)) return Promise.resolve(null);
  const dbPath = options.dbPath || cursorGlobalStateDbPath(options.homeDir);
  const run = typeof options.execFile === 'function' ? options.execFile : execFile;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : READ_TIMEOUT_MS;
  const observedAt = Date.now();
  const nativeUsageOnly = options.nativeUsageOnly === true;
  const signature = nativeUsageOnly ? composerReadSignature(dbPath) : null;
  if (nativeUsageOnly && !signature) return Promise.resolve(null);
  try {
    if (!fs.statSync(dbPath).isFile()) return Promise.resolve(null);
  } catch {
    return Promise.resolve(null);
  }
  // While Cursor runs, the DB has a live WAL: a read-only connection merges it (`mode=ro`). With no
  // WAL (Cursor quit and checkpointed) a read-only connection cannot open a WAL-mode file, and the
  // quiescent main file is complete, so it is read `immutable=1` — lib/cursor_chat_db.js's rule.
  let walBytes = 0;
  try { walBytes = fs.statSync(`${dbPath}-wal`).size || 0; } catch { walBytes = 0; }
  const target = walBytes > 0 ? `file:${dbPath}?mode=ro` : `file:${dbPath}?immutable=1`;
  const key = `composerData:${conv}`; // conv is [A-Za-z0-9_-] only, so no quoting hazard
  const todoOnly = options.nativeTodoOnly === true;
  const questionOnly = options.nativeQuestionOnly === true;
  const toolOnly = options.nativeToolOnly === true;
  const firstTurnTask = toolOnly && options.nativeFirstTurnTask === true;
  if ([todoOnly, questionOnly, toolOnly, nativeUsageOnly].filter(Boolean).length > 1) return Promise.resolve(null);
  const nativeBodyOnly = todoOnly || questionOnly || toolOnly;
  const headerLease=(nativeBodyOnly||nativeUsageOnly)?cursorNativeHeaderLogLease(dbPath,options):null;
  const monitorBefore = offset => `json_extract(c.conversation_headers,'$['||MAX(0,CAST(h.key AS INTEGER)-${offset})||']')`;
  const prev = monitorBefore(1);
  const awaitHeader = header => `json_extract(${header},'$.grouping.toolFormerTool')=62`;
  const chunkedRemote = `json_type(c.value,'$.headerLog')='object'
    AND json_extract(c.value,'$.workspaceIdentifier.uri.scheme')='vscode-remote'`;
  const afterMonitorThought = `h.key>=2 AND ${chunkedRemote} AND ${awaitHeader(monitorBefore(2))}
    AND ${cursorMonitorPlainAssistantSql('h.value','b.value')}
    AND json_type(h.value,'$.grouping.hasText')='true'
    AND EXISTS(SELECT 1 FROM cursorDiskKV thought
      WHERE thought.key='bubbleId:${conv}:'||json_extract(${prev},'$.bubbleId')
      AND ${cursorMonitorThoughtSql(prev,'thought.value')})`;
  const sql = ((nativeBodyOnly||nativeUsageOnly)?cursorNativeComposerCte([conv],{chunked:!!headerLease}):'')+(nativeBodyOnly ? [
    'SELECT',
    cursorAttributionSql('c.value')+' AS native_attribution,',
    "json_extract(value,'$.composerId') AS composer_id,",
    ...(toolOnly ? ["CASE WHEN length(json_extract(value,'$.workspaceIdentifier'))<=8192 THEN json_extract(value,'$.workspaceIdentifier') END AS native_workspace,"] : []),
    ...(firstTurnTask ? ["CASE WHEN json_array_length(json_extract(value,'$.subagentComposerIds'))=1 THEN json_extract(value,'$.subagentComposerIds') END AS native_subagent_ids,"] : []),
    "json_type(value,'$.headerLog')='object' AS native_chunked_headers,",
    "json_extract(value,'$.latestChatGenerationUUID') AS native_generation_id,",
    "json_extract(value,'$.modelConfig.modelName') AS native_model_id,",
    "json_extract(value,'$.modelConfig.selectedModels') AS native_selected_models,",
    "json_extract(value,'$.lastUpdatedAt') AS last_updated_at,",
    !todoOnly ? 'NULL AS native_todos,' : "json_extract(value,'$.todos') AS native_todos,",
    "json_array_length(c.conversation_headers) AS native_header_count,",
    // The composer and its referenced bubbles are projected by ONE SQLite
    // statement/WAL snapshot. Only the explicitly selected native tool body;
    // ordinary context acquisition continues to return no task/message content.
    `(SELECT json_group_array(json_object('native_attribution',${cursorAttributionSql('b.value')},'header_attribution',${cursorAttributionSql("json_extract(h.value,'$.grouping')")},'header_id',json_extract(h.value,'$.bubbleId'),
      'header_type',json_extract(h.value,'$.type'),'header_tool_case',json_extract(h.value,'$.grouping.toolCallCase'),
      'header_tool_id',json_extract(h.value,'$.grouping.toolCallId'),'header_tool_number',json_extract(h.value,'$.grouping.toolFormerTool'),
      'header_tool_status',json_extract(h.value,'$.grouping.toolFormerStatus'),
      'bubble_id',json_extract(b.value,'$.bubbleId'),'type',json_extract(b.value,'$.type'),
      'request_id',json_extract(b.value,'$.requestId'),'model_id',json_extract(b.value,'$.modelInfo.modelName'),
      'created_at',json_extract(b.value,'$.createdAt'),'started_at_ms',json_extract(b.value,'$.startedAtMs'),
      'completed_at_ms',json_extract(b.value,'$.completedAtMs'),
      'tool_id',json_extract(b.value,'$.toolFormerData.toolCallId'),'tool_number',json_extract(b.value,'$.toolFormerData.tool'),
      'tool_name',json_extract(b.value,'$.toolFormerData.name'),'tool_status',json_extract(b.value,'$.toolFormerData.status'),
      ${firstTurnTask ? `'params',CASE WHEN json_extract(b.value,'$.toolFormerData.tool')=48 AND length(json_extract(b.value,'$.toolFormerData.params'))<=65536 THEN json_extract(b.value,'$.toolFormerData.params') END,
      'result_child_id',CASE WHEN json_extract(b.value,'$.toolFormerData.tool')=48 THEN json_extract(b.value,'$.toolFormerData.additionalData.subagentComposerId') END,` : ''}
      'native_child_scope',CASE WHEN json_extract(b.value,'$.isSidechain')=1 OR json_extract(b.value,'$.parentToolUseId') IS NOT NULL OR json_extract(b.value,'$.parent_tool_use_id') IS NOT NULL OR json_extract(b.value,'$.subagentInfo') IS NOT NULL THEN 1 ELSE 0 END,
      'native_server_user_id',CASE WHEN json_extract(h.value,'$.type')=1
        THEN json_extract(b.value,'$.serverBubbleId') END,
      ${toolOnly || questionOnly ? `'native_user_simulated',CASE WHEN json_extract(h.value,'$.type')=1 AND
        (coalesce(json_type(b.value,'$.isSimulatedMsg'),'null') NOT IN ('null','false')
         OR coalesce(json_type(h.value,'$.grouping.isSimulatedMsg'),'null') NOT IN ('null','false')
         OR json_extract(b.value,'$.simulatedMsgReason') IS NOT NULL
         OR json_extract(h.value,'$.grouping.simulatedMsgReason') IS NOT NULL) THEN 1 ELSE 0 END,
      'native_user_task_callback',CASE WHEN json_extract(h.value,'$.type')=1
        AND json_type(b.value,'$.isSimulatedMsg')='true' AND json_extract(b.value,'$.simulatedMsgReason')=3
        AND json_extract(h.value,'$.grouping.simulatedMsgReason')=3
        AND json_extract(b.value,'$.requestId')='' AND json_type(b.value,'$.simulatedMessageMetadata')='object'
        THEN 1 ELSE 0 END,` : ''}
      ${toolOnly ? `'tool_call_binary',CASE WHEN (json_extract(b.value,'$.toolFormerData.tool')=35 AND json_extract(b.value,'$.toolFormerData.name')='todo_write') OR (json_extract(b.value,'$.toolFormerData.tool')=51 AND json_extract(b.value,'$.toolFormerData.name')='ask_question') OR (json_extract(b.value,'$.toolFormerData.tool')=63 AND json_extract(b.value,'$.toolFormerData.name')='get_mcp_tools') OR (json_extract(b.value,'$.toolFormerData.tool')=40 AND json_extract(b.value,'$.toolFormerData.name')='read_file_v2') OR (json_extract(b.value,'$.toolFormerData.tool')=15 AND json_extract(b.value,'$.toolFormerData.name')='run_terminal_command_v2') OR (json_extract(b.value,'$.toolFormerData.tool')=62 AND json_extract(b.value,'$.toolFormerData.name')='await')
        THEN json_extract(b.value,'$.toolFormerData.toolCallBinary') END,
      'native_monitor_thought_ms',CASE WHEN h.key>=1 AND ${chunkedRemote} AND ${awaitHeader(prev)}
        AND ${cursorMonitorThoughtSql('h.value','b.value')}
        THEN json_extract(b.value,'$.thinkingDurationMs') END,
      'native_assistant_text',CASE WHEN json_extract(h.value,'$.type')=2 AND json_type(b.value,'$.toolFormerData') IS NULL
        AND json_type(h.value,'$.grouping.hasThinking') IS NULL AND json_type(b.value,'$.thinking') IS NULL
        AND (${awaitHeader(prev)} OR (${afterMonitorThought}))
        AND json_type(b.value,'$.text')='text' AND length(CAST(json_extract(b.value,'$.text') AS BLOB))<=2000
        THEN json_extract(b.value,'$.text') END,
      'native_user_text',CASE WHEN json_extract(b.value,'$.type')=1 AND length(json_extract(b.value,'$.text'))<=16384 THEN json_extract(b.value,'$.text') END` : todoOnly ? `'todo_result',CASE WHEN json_extract(b.value,'$.toolFormerData.tool')=35 AND json_extract(b.value,'$.toolFormerData.name')='todo_write'
        THEN json_extract(b.value,'$.toolFormerData.result') END` : `'question_params',CASE WHEN json_extract(b.value,'$.toolFormerData.tool')=51 AND json_extract(b.value,'$.toolFormerData.name')='ask_question'
        THEN json_extract(b.value,'$.toolFormerData.params') END,
      'question_result',CASE WHEN json_extract(b.value,'$.toolFormerData.tool')=51 AND json_extract(b.value,'$.toolFormerData.name')='ask_question'
        THEN json_extract(b.value,'$.toolFormerData.result') END,
      'question_user_decision',CASE WHEN json_extract(b.value,'$.toolFormerData.tool')=51 AND json_extract(b.value,'$.toolFormerData.name')='ask_question'
        THEN json_extract(b.value,'$.toolFormerData.userDecision') END,
      'native_user_text',CASE WHEN json_extract(b.value,'$.type')=1 AND length(json_extract(b.value,'$.text'))<=16384
        THEN json_extract(b.value,'$.text') END`}))
      FROM json_each(c.conversation_headers) h
      LEFT JOIN cursorDiskKV b ON b.key='bubbleId:${conv}:'||json_extract(h.value,'$.bubbleId')
      WHERE h.key<500) AS native_bubbles`,
    `FROM cursor_native_composers c WHERE key='${key}' LIMIT 1;`,
  ] : [
    'SELECT',
    ...(nativeUsageOnly ? [
      cursorAttributionSql('c.value')+' AS native_attribution,',
      `(SELECT json_object('attribution',json(${cursorAttributionSql('b.value')}),
        'created_at',json_extract(b.value,'$.createdAt'),'request_id',json_extract(b.value,'$.requestId'))
        FROM json_each(c.conversation_headers) h LEFT JOIN cursorDiskKV b ON b.key='bubbleId:${conv}:'||json_extract(h.value,'$.bubbleId')
        WHERE json_extract(h.value,'$.type')=1 ORDER BY CAST(h.key AS INTEGER) DESC LIMIT 1) AS latest_user,`,
      `(SELECT ${cursorAttributionSql("json_extract(h.value,'$.grouping')")} FROM json_each(c.conversation_headers) h WHERE json_extract(h.value,'$.type')=1 ORDER BY CAST(h.key AS INTEGER) DESC LIMIT 1) AS latest_header_attribution,`,
      "json_extract(value,'$.composerId') AS composer_id,",
      "json_extract(value,'$.latestChatGenerationUUID') AS native_generation_id,",
      "(SELECT json_extract(h.value,'$.bubbleId') FROM json_each(c.conversation_headers) h WHERE json_extract(h.value,'$.type')=1 ORDER BY CAST(h.key AS INTEGER) DESC LIMIT 1) AS native_latest_user_id,",
      "json_type(value,'$.conversationCheckpointLastUpdatedAt') AS context_checkpoint_type,",
      "json_extract(value,'$.conversationCheckpointLastUpdatedAt') AS context_checkpoint_at,",
    ] : []),
    "json_extract(value,'$.contextTokensUsed') AS context_tokens_used,",
    "json_extract(value,'$.contextTokenLimit') AS context_token_limit,",
    "json_extract(value,'$.promptTokenBreakdown.totalUsedTokens') AS breakdown_used_tokens,",
    "json_extract(value,'$.promptTokenBreakdown.maxTokens') AS breakdown_max_tokens,",
    "json_extract(value,'$.lastUpdatedAt') AS last_updated_at,",
    "json_extract(value,'$.modelConfig.selectedModels') AS selected_models",
    `FROM ${nativeUsageOnly?'cursor_native_composers':'cursorDiskKV'}${nativeUsageOnly ? ' c' : ''} WHERE key='${key}' LIMIT 1;`,
  ]).join(' ');
  return new Promise((resolve) => {
    try {
      run(SQLITE_BIN, ['-readonly', '-json', target, sql],
        { timeout: timeoutMs, maxBuffer: toolOnly ? MAX_NATIVE_TOOL_WIRE_BYTES : MAX_READ_BYTES, encoding: 'utf8' },
        (err, stdout) => {
          if (err||headerLease&&!headerLease.current()) return resolve(null);
          try {
            const text = String(stdout || '').trim();
            const rows = text ? JSON.parse(text) : [];
            const row = Array.isArray(rows) && rows[0] && typeof rows[0] === 'object' ? rows[0] : null;
            if (!row) return resolve(null);
            if(nativeBodyOnly||nativeUsageOnly){row.native_attribution=JSON.parse(row.native_attribution||'{}');if(!ordinaryCursorAttribution(row))return resolve(null);}
            const latestUser = nativeUsageOnly ? JSON.parse(row.latest_user || '{}') : null;
            if(nativeUsageOnly&&!ordinaryCursorAttribution({native_attribution:latestUser.attribution||{},header_attribution:JSON.parse(row.latest_header_attribution||'{}')}))return resolve(null);
            if (nativeBodyOnly) {
              const todos = typeof row.native_todos === 'string' ? JSON.parse(row.native_todos) : row.native_todos;
              if (todoOnly && (!Array.isArray(todos) || todos.length > 500)) return resolve(null);
              const bubbles = typeof row.native_bubbles === 'string' ? JSON.parse(row.native_bubbles) : null;
              if (!Array.isArray(bubbles) || bubbles.some(b=>!ordinaryCursorAttribution(b)) || row.native_header_count > 500) return resolve(null);
              if (questionOnly || toolOnly) for (const bubble of bubbles) {
                if (bubble.native_monitor_thought_ms === null) delete bubble.native_monitor_thought_ms;
                if (bubble.type === 1) {
                  if (typeof bubble.native_user_text !== 'string' || !bubble.native_user_text.trim()
                    || Buffer.byteLength(bubble.native_user_text) > 16384) return resolve(null);
                  const text = bubble.native_user_text.replace(/\r\n?/g, '\n').trim();
                  const hash = value => require('node:crypto').createHash('sha256').update(value).digest('hex');
                  bubble.native_user_prompt_sha256 = hash(text);
                  // The SDK retains only user_query from a task callback. Keep
                  // its own hash for historical ordering, without treating it as human.
                  if (bubble.native_user_task_callback === 1) {
                    const match = /^<timestamp>[^<>]{1,128}<\/timestamp>\s*<system_notification>[\s\S]+?<\/system_notification>\s*<user_query>([\s\S]+)<\/user_query>$/.exec(text);
                    if (match?.[1].trim()) bubble.native_user_sdk_prompt_sha256 = hash(match[1].trim());
                  }
                }
                delete bubble.native_user_text;
              }
              // Explicit native TODO acquisition only; the ordinary usage reader
              // continues to return no task/message content.
              return resolve({ record_kind: toolOnly ? 'cursor-composer-native-tools' : questionOnly ? 'cursor-composer-native-question' : 'cursor-composer-native-todo', composer_id: row.composer_id,
                native_attribution:row.native_attribution,native_generation_id: row.native_generation_id, native_model_id: row.native_model_id,
                ...(toolOnly ? { native_workspace: row.native_workspace } : {}),
                ...(firstTurnTask ? { native_subagent_ids: row.native_subagent_ids } : {}),
                native_selected_models: typeof row.native_selected_models === 'string' ? JSON.parse(row.native_selected_models) : null,
                native_bubbles: bubbles, native_header_count: row.native_header_count,
                ...(row.native_chunked_headers === 1 ? { native_chunked_headers: true } : {}),
                last_updated_at: num(row.last_updated_at), ...(todoOnly ? { todos: todos.map(todo => todo && typeof todo === 'object'
                  ? Object.fromEntries(['id', 'content', 'status', 'createdAt', 'updatedAt'].filter(k => Object.hasOwn(todo, k)).map(k => [k, todo[k]])) : null) } : {}) });
            }
            // Only the parameters of the selected models leave this function (not the whole config).
            let selected = null;
            try {
              const parsed = typeof row.selected_models === 'string' ? JSON.parse(row.selected_models) : null;
              selected = Array.isArray(parsed)
                ? parsed.map((m) => ({ parameters: Array.isArray(m && m.parameters) ? m.parameters : [] }))
                : null;
            } catch { selected = null; }
            const projected = {
              record_kind: 'cursor-composer',
              ...(nativeUsageOnly ? { composer_id: row.composer_id, native_generation_id: row.native_generation_id, native_latest_user_id: row.native_latest_user_id } : {}),
              context_tokens_used: num(row.context_tokens_used),
              context_token_limit: num(row.context_token_limit),
              breakdown_used_tokens: num(row.breakdown_used_tokens),
              breakdown_max_tokens: num(row.breakdown_max_tokens),
              last_updated_at: num(row.last_updated_at),
              selected_models: selected,
            };
            if (nativeUsageOnly) {
              if (row.context_checkpoint_type != null) {
                const checkpoint = row.context_checkpoint_at, created = Date.parse(latestUser.created_at || '');
                if (row.context_checkpoint_type !== 'integer' || !Number.isSafeInteger(checkpoint) || checkpoint > observedAt
                  || !UUID.test(row.native_latest_user_id || '') || !Number.isFinite(created) || checkpoint < created) return resolve(null);
                projected.context_checkpoint_at = checkpoint;
                projected.native_latest_user_request_id = latestUser.request_id;
              }
              if (composerReadSignature(dbPath) !== signature) return resolve(null);
              const identity = composerSourceIdentity(dbPath);
              usageAcquisitions.set(projected, { db_path: dbPath, current: () => !!identity && composerSourceIdentity(dbPath) === identity });
            }
            return resolve(projected);
          } catch {
            return resolve(null);
          }
        });
    } catch {
      resolve(null);
    }
  });
}

function cursorUsageEnvFlagEnabled() {
  return !/^(0|false|no|off)$/i.test(String(process.env[USAGE_FLAG_ENV] || '').trim());
}

/**
 * The conversation a cursor-ide watch's composer is keyed by, or '' when the watch is not an IDE
 * watch. A watch whose surface is unknown ('') is read too: a CLI conversation simply has no
 * composerData row (one primary-key miss per turn end).
 */
function cursorIdeConversationKey(wt) {
  if (!wt || typeof wt !== 'object') return '';
  const platform = platformIdForWatch(wt);
  const surface = String(wt.surface || '').trim().toLowerCase();
  const provider = String(wt.provider || '').trim().toLowerCase();
  const unknownSurface = wt.kind === 'cursor' && !surface && provider !== 'cursor_cli';
  if (platform !== 'cursor-ide' && !unknownSurface) return '';
  const conv = String(wt.conversation_id || wt.run_id || '').trim();
  return CONVERSATION_ID_RE.test(conv) ? conv : '';
}

/**
 * The live-feed tail adapter (server.js liveFeedTailAdapters) that serves the cursor-ide context
 * meter: one composerData read per turn end (see the header). Off switch
 * ORCHESTRA_LIVEFEED_CURSOR_USAGE=0.
 */
function createCursorIdeUsageAdapter(options = {}) {
  const ring = options.ring, accepted = new Map(), delivered = new WeakMap();
  const maxTasks = Number.isInteger(options.maxTasks) && options.maxTasks > 0 ? options.maxTasks : 100;
  const readComposer = typeof options.readComposer === 'function'
    ? options.readComposer
    : (conv) => readCursorComposerUsage(conv, { homeDir: options.homeDir, dbPath: options.dbPath, nativeUsageOnly: true });
  const enabledOpt = options.enabled;
  const enabled = wt => (typeof enabledOpt === 'function' ? enabledOpt(wt)
    : typeof enabledOpt === 'boolean' ? enabledOpt : cursorUsageEnvFlagEnabled()) && wt?.stream_optin !== false;
  // The DB belongs to the local frontend (an SSH watch is refused). Only the matching
  // host-scoped native hook query may enroll that frontend's context snapshot.
  function queryKey(wt) {
    const cid = cursorIdeConversationKey(wt), source = wt?.source || 'local', host = '';
    if (!UUID.test(cid) || source !== 'local' || wt.clear_cancelled
      || source === 'local' && (wt.host || wt.remote_host)
      || ['session_id','run_id'].some(k => wt[k] != null && wt[k] !== cid)) return '';
    let snap; try { snap = options.getSnapshot?.(wt); } catch { return ''; }
    const query = Object.hasOwn(snap || {}, 'native_hook_query_generation_id')
      ? snap.native_hook_query_generation_id : snap?.generation_id;
    if (!snap || snap.conversation_id !== cid || (snap.source || 'local') !== source
      || ['host','remote_host'].some(k => snap[k] != null && snap[k] !== host)
      || ['session_id','parent_conversation_id'].some(k => snap[k] != null && snap[k] !== cid)
      || !UUID.test(query || '') || snap.invalid_attribution || snap.subagent_id || snap.agent_transcript_path
      || snap.native_hook_query_clock_lost || snap.source_available === false || snap.native_source_state === 'unavailable') return '';
    return JSON.stringify([cid, query, source, host, wt.linked_at, wt.transcript_path, wt.projects_root]);
  }
  const clear = (id, state) => {
    if (state) clearTaskContextUsage(ring, id, state.watch, SOURCE);
    accepted.delete(id);
  };
  const reader = createTurnEndReader({
    ring,
    delayMs: Number.isFinite(options.delayMs) && options.delayMs >= 0 ? options.delayMs : CURSOR_IDE_READ_DELAY_MS,
    maxTasks: options.maxTasks,
    enabled,
    keyFor: queryKey,
    isReadCurrent: raw => delivered.get(raw)?.current() === true,
    read: async (key, wt, context) => {
      const [conv, query] = JSON.parse(key);
      let row; try { row = await readComposer(conv); } catch { row = null; }
      if (!context.current()) return null;
      const lease = row && usageAcquisitions.get(row);
      if (!context.current()||!lease?.current() || row.composer_id !== conv || row.native_generation_id !== query) {
        clear(context.taskId, accepted.get(context.taskId)); return null;
      }
      // A current checkpoint is only meaningful within its own native user turn.
      if (row.context_checkpoint_at != null && row.native_generation_id === query && row.native_latest_user_request_id !== query) {
        clear(context.taskId, accepted.get(context.taskId)); return null;
      }
      const stats = statsFor(wt, [row], { reader: 'cursor' });
      // Usage only: the IDE hooks state the effort on every hook kind, and the composer's model
      // config names no model the hooks' ids can be matched with, so recording its effort could pair
      // a switched-to model with the old level (the service drops a level on a model switch).
      if (!stats?.usage) { clear(context.taskId, accepted.get(context.taskId)); return null; }
      const result = { usage: stats.usage };
      const state = { key, entry: context.ringEntry, turn: context.turnId, watch: { ...wt }, lease };
      accepted.set(context.taskId, state);
      while (accepted.size > maxTasks) clear(accepted.keys().next().value, accepted.values().next().value);
      // Ownership is fenced again at publication. Thereafter the native context
      // snapshot keeps the same original statement clock/retained lease as the
      // ordinary path; callbacks neither freshen it nor fabricate another Stop.
      delivered.set(result, { current: () => context.current() && lease.current() && accepted.get(context.taskId) === state });
      return result;
    },
  });
  function pump(taskId, wt, nowMs) {
    const id = String(taskId || ''), state = accepted.get(id), key = enabled(wt) ? queryKey(wt) : '';
    if (state && (!key || state.key !== key || ring.ensure(id) !== state.entry
      || state.entry.turn_id !== state.turn || !state.lease.current())) clear(id, state);
    return reader.pump(taskId, wt, nowMs);
  }
  return { pump, readsFor: reader.readsFor, drop(taskId) {
    const id = String(taskId || ''); reader.drop(id); clear(id, accepted.get(id));
  } };
}

const cursorStatsReader = Object.freeze({
  name: 'cursor',
  fromRecords: (records) => cursorStatsFromRecords(records),
});

registerStatsReader(CURSOR_PLATFORMS, cursorStatsReader);

module.exports = {
  CURSOR_PLATFORMS,
  CURSOR_IDE_READ_DELAY_MS,
  EFFORT_PARAM_IDS,
  cursorEffortFromParams,
  cursorEffortFromHookBody,
  cursorEffortFromModelConfig,
  cursorStatsFromComposer,
  cursorStatsFromRecords,
  cursorGlobalStateDbPath,
  cursorIdeConversationKey,
  readCursorComposerUsage,
  createCursorIdeUsageAdapter,
  cursorStatsReader,
};
