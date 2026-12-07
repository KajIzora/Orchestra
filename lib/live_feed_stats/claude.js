'use strict';

/*
 * live_feed_stats/claude.js — U10/U11 reader for the LOCAL Claude surfaces:
 *   claude-code, claude-code-desktop, claude-code-plugin — one Claude Code transcript under
 *       ~/.claude/projects/<project>/<session>.jsonl plus the same hooks (entrypoint cli /
 *       claude-desktop / claude-vscode);
 *   claude-cowork — the Claude desktop app's local agent mode: an audit.jsonl plus a sibling Claude
 *       Code transcript, local only.
 * Browser and cloud Claude surfaces belong to other readers. The Claude ACCOUNT limits are
 * lib/live_feed_stats/claude_account.js; the service merges them with this file's context reading.
 *
 * WHAT IS STATED WHERE (research-claude.md; field names re-measured 2026-09-25 on copies of two
 * local transcripts and in the claude 2.1.278 binary):
 *
 *   EFFORT (U10), per turn, the newest stated value wins:
 *     hooks       `effort: {level}` on the parent tool / permission / stop hooks. The hook
 *                 normalizer reads it (lib/live_turn_normalizer.js claudeParentEffortLevel) and emits
 *                 a primary meta row.
 *     transcript  every main-chain `assistant` record carries a top-level `effort` and, on newer
 *                 builds, `perTurnEffort`. This reader takes a non-null per-turn override or
 *                 the record's `effort`, skipping API-error records. Native 2.1.283/289/293
 *                 initialize the override to null and separately record the resolved
 *                 output_config.effort actually sent. The service serves that source level
 *                 when no hook row has stated one
 *                 yet (lib/live_feed_service.js carriedEffort) — e.g. a turn that uses no tool.
 *     Cowork      the audit carries none; the sibling transcript
 *                 `local_<id>/.claude/projects/<project>/<system/init session_id>.jsonl` does.
 *     A model without effort (Haiku) states none anywhere: nothing is shown, never a default.
 *     An effort belongs to the model it was stated with (the service's model-switch rule): the
 *     local tail's per-turn rows name the newest response's model with its level (or with none),
 *     hook rows carry the task's last transcript model (lib/live_turn_normalizer.js
 *     noteClaudeStatedModel), and a recorded effort is kept with its model.
 *
 *   CONTEXT USED (U11) = input_tokens + cache_creation_input_tokens + cache_read_input_tokens of the
 *     newest main-chain assistant `message.usage`: the tokens the model saw on its latest request.
 *     This is Claude Code's own figure (its status-line `total_input_tokens`). Output tokens are not
 *     added. The several assistant records of one response repeat the same usage.
 *   CONTEXT WINDOW
 *     The shared transcript/classic hooks state no window. CLI/plugin may also have a trusted
 *     native function observer enrollment (claude_context_window_acquisition): its ephemeral
 *     same-native tokens/window pair is read separately at serving time. Without an available
 *     enrollment, only transcript used is shown. Desktop retains its transcript-only reading.
 *     A `[1m]` model suffix is a hint, not a statement, and is not read.
 *     Cowork: the audit's turn-end `result.modelUsage.<model>.contextWindow`, taken only for the
 *     model the newest main-chain assistant names (or the only model listed).
 *   Sub-agent records (isSidechain / parent_tool_use_id) never count: they are other contexts.
 *
 * READING:
 *   local Claude Code  createClaudeTranscriptStatsTail reads the linked transcript's NEW bytes on each
 *                      live-feed build (bounded forward offset, debounced, path-guarded); the newest
 *                      response's model + level is also placed as its turn's meta row.
 *   Cowork             lib/cowork_live_adapter.js passes the audit records it already reads, carrying
 *                      the few it needs across reads (coworkAuditCarry), and asks
 *                      readCoworkSiblingEffort for the sibling transcript's level.
 * Only numbers, the effort word, the model id and times ever leave this file.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const { registerStatsReader, statedString, statsFor, recordTaskStats } = require('../live_feed_stats');
const { bindingKeyForWatch } = require('../live_feed_archive_store');
const { wrapNonOverlapping } = require('../poll_guard');

/** The normalizer's per-task model note (required late: the normalizer loads this family's peers). */
function noteClaudeStatedModel(scratch, model) {
  return require('../live_turn_normalizer').noteClaudeStatedModel(scratch, model);
}

const CLAUDE_CODE_PLATFORMS = Object.freeze(['claude-code', 'claude-code-desktop', 'claude-code-plugin']);
const CLAUDE_TRANSCRIPT_PLATFORMS = Object.freeze([...CLAUDE_CODE_PLATFORMS, 'claude-cowork']);
const TRANSCRIPT_READER = 'claude-transcript';
const COWORK_AUDIT_READER = 'claude-cowork-audit';
const TRANSCRIPT_SOURCE = 'claude-transcript';
const COWORK_AUDIT_SOURCE = 'claude-cowork-audit';
const SYNTHETIC_MODEL = '<synthetic>';
const FLAG_ENV = 'ORCHESTRA_LIVEFEED_CLAUDE_TRANSCRIPT_STATS';
const desktopStatsEntries=new WeakSet(),desktopStatsReads=new WeakMap();
function isDesktopStatsEntry(e){return desktopStatsEntries.has(e);}
function takeDesktopStatsRead(token){const v=desktopStatsReads.get(token);if(v)desktopStatsReads.delete(token);return v;}

const DEFAULT_TTL_MS = 1000; // at most one local read per task per second (inside the ~2 s poll)
const DEFAULT_WINDOW_BYTES = 512 * 1024; // first read and growth cap (the tracker's own tail size)
const DEFAULT_MAX_TASKS = 200;
const SIBLING_TAIL_BYTES = 256 * 1024;
const MAX_SIBLING_PROJECT_DIRS = 64;
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ASSISTANT_LINE_RE = /"type"\s*:\s*"assistant"/;

/* ------------------------------------------------------------------ pure readers */

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** A parsed record, or null. A raw line that cannot be an assistant/result/init record is skipped unparsed. */
function asRecord(item, lineFilter) {
  if (item && typeof item === 'object' && !Array.isArray(item)) return item;
  if (typeof item !== 'string') return null;
  const text = item.trim();
  if (!text || text[0] !== '{') return null;
  if (lineFilter && !lineFilter.test(text)) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null; // a partial first line of a bounded window, or anything malformed
  }
}

function recordIso(record) {
  const raw = record && (record.timestamp || record._audit_timestamp);
  const ms = typeof raw === 'string' ? Date.parse(raw) : NaN;
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : '';
}

/** Tokens the model saw on the request `usage` describes (see the header), or null. */
function claudeContextUsedTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const input = num(usage.input_tokens);
  if (input == null || input < 0) return null;
  const used = input + Math.max(0, num(usage.cache_creation_input_tokens) || 0)
    + Math.max(0, num(usage.cache_read_input_tokens) || 0);
  return used > 0 ? used : null;
}

/**
 * The native resolved level: perTurnEffort is an optional override; null/undefined/boolean
 * defer to this record's own sent `effort`. A null sent effort states no level, never a default.
 */
function claudeRecordEffortLevel(record) {
  if (!record || record.isApiErrorMessage === true) return '';
  const perTurn = record.perTurnEffort;
  const stated = perTurn == null || typeof perTurn === 'boolean' ? record.effort : perTurn;
  return statedString(stated);
}

/** The model a main-chain assistant record names ('' for synthetic / API-error / sub-agent records). */
function mainChainRecordModel(record) {
  if (!record || record.type !== 'assistant' || record.isSidechain === true || record.isApiErrorMessage === true) return '';
  const message = record.message && typeof record.message === 'object' ? record.message : null;
  const model = message ? statedString(message.model) : '';
  return model && model !== SYNTHETIC_MODEL ? model : '';
}

/**
 * Pure: a Claude Code transcript's records (parsed objects or raw JSONL lines, in file order) → the
 * newest stated effort WITH the model it was stated for (an effort belongs to its model: the
 * service's model-switch rule), and the newest main-chain context reading, as a raw stats object for
 * lib/live_feed_stats.js normalizeStats; null when the batch states neither. `model` is the effort
 * record's model when an effort is stated, else the newest reading's model. Walks from the end and
 * stops once both are found, so a 512 KiB window costs a handful of parses.
 */
function claudeTranscriptStatsFromRecords(records) {
  const list = Array.isArray(records) ? records : [];
  let effort = '';
  let effortAt = '';
  let effortModel = '';
  let usageModel = '';
  let used = null;
  let usedAt = '';
  for (let i = list.length - 1; i >= 0 && !(effort && used != null); i -= 1) {
    const record = asRecord(list[i], ASSISTANT_LINE_RE);
    if (!record || record.type !== 'assistant' || record.isSidechain === true) continue;
    if (!effort) {
      const level = claudeRecordEffortLevel(record);
      if (level) {
        effort = level;
        effortAt = recordIso(record);
        effortModel = mainChainRecordModel(record);
      }
    }
    const message = record.message && typeof record.message === 'object' ? record.message : null;
    if (used == null && message && record.isApiErrorMessage !== true && message.model !== SYNTHETIC_MODEL) {
      const tokens = claudeContextUsedTokens(message.usage);
      if (tokens != null) {
        used = tokens;
        usedAt = recordIso(record);
        usageModel = statedString(message.model);
      }
    }
  }
  const out = {};
  if (effort) {
    out.effort = effort;
    if (effortAt) out.stated_at = effortAt;
  }
  const model = effort ? effortModel : usageModel;
  if (model) out.model = model;
  if (used != null) {
    out.usage = { context_used_tokens: used, source: TRANSCRIPT_SOURCE };
    if (usedAt) out.usage.stated_at = usedAt;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Pure: the newest main-chain assistant record's own level — { model, effort, stated_at } where
 * `effort` is what THAT record states ('' for a model without effort, e.g. Haiku) — or null when the
 * batch holds no such record. The per-turn row the local tail appends.
 */
function claudeTurnLevelFromRecords(records) {
  const list = Array.isArray(records) ? records : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const record = asRecord(list[i], ASSISTANT_LINE_RE);
    const model = mainChainRecordModel(record);
    if (!model) continue;
    const out = { model, effort: claudeRecordEffortLevel(record) };
    const at = recordIso(record);
    if (at) out.stated_at = at;
    return out;
  }
  return null;
}

/** A main-chain (not sub-agent) Cowork audit assistant record that states a context reading. */
function isCoworkContextReading(record) {
  return !!record && record.type === 'assistant' && record.parent_tool_use_id == null
    && !!record.message && typeof record.message === 'object' && record.message.model !== SYNTHETIC_MODEL
    && claudeContextUsedTokens(record.message.usage) != null;
}

function isCoworkInit(record) {
  return !!record && record.type === 'system' && record.subtype === 'init';
}

function isCoworkResultWithModels(record) {
  return !!record && record.type === 'result' && !!record.modelUsage
    && typeof record.modelUsage === 'object' && !Array.isArray(record.modelUsage);
}

/** The context window `modelUsage` states for `model` (exact, then the same id without a `[…]` suffix). */
function coworkWindowForModel(modelUsage, model) {
  if (!modelUsage || typeof modelUsage !== 'object') return null;
  const entries = Object.entries(modelUsage)
    .map(([key, value]) => [key, value && typeof value === 'object' ? num(value.contextWindow) : null])
    .filter(([, windowTokens]) => windowTokens != null && windowTokens > 0);
  if (!entries.length) return null;
  if (!model) return entries.length === 1 ? entries[0][1] : null;
  const exact = entries.find(([key]) => key === model);
  if (exact) return exact[1];
  const base = (id) => String(id).replace(/\[[^\]]*\]$/, '');
  const same = entries.filter(([key]) => base(key) === base(model));
  return same.length === 1 ? same[0][1] : null; // an unlisted model is never given another's window
}

/**
 * Pure: Cowork audit records (in file order) → { usage } with the newest main-chain context reading
 * and, when the newest turn-end result lists that model, its window. Null when nothing is stated.
 * An incremental reader passes its carried records (coworkAuditCarry) ahead of the new ones.
 */
function coworkAuditStatsFromRecords(records) {
  let assistant = null;
  let result = null;
  for (const item of Array.isArray(records) ? records : []) {
    const record = asRecord(item);
    if (!record) continue;
    if (isCoworkContextReading(record)) assistant = record;
    else if (isCoworkResultWithModels(record)) result = record;
  }
  const model = assistant ? statedString(assistant.message.model) : '';
  const usage = {};
  if (assistant) usage.context_used_tokens = claudeContextUsedTokens(assistant.message.usage);
  const windowTokens = result ? coworkWindowForModel(result.modelUsage, model) : null;
  if (windowTokens != null) usage.context_window_tokens = windowTokens;
  if (!Object.keys(usage).length) return null;
  usage.source = COWORK_AUDIT_SOURCE;
  const statedAt = recordIso(assistant || result);
  if (statedAt) usage.stated_at = statedAt;
  return { usage };
}

/**
 * The few audit records a forward reader carries to its next batch, projected to the fields this
 * file reads: the newest system/init (session id), main-chain assistant reading, and result list.
 */
function coworkAuditCarry(records) {
  let init = null;
  let assistant = null;
  let result = null;
  for (const item of Array.isArray(records) ? records : []) {
    const record = asRecord(item);
    if (!record) continue;
    if (isCoworkInit(record) && statedString(record.session_id)) init = record;
    else if (isCoworkContextReading(record)) assistant = record;
    else if (isCoworkResultWithModels(record)) result = record;
  }
  const out = [];
  if (init) out.push({ type: 'system', subtype: 'init', session_id: init.session_id });
  if (assistant) {
    const usage = assistant.message.usage;
    out.push({
      type: 'assistant',
      parent_tool_use_id: null,
      ...(assistant.timestamp ? { timestamp: assistant.timestamp } : {}),
      ...(assistant._audit_timestamp ? { _audit_timestamp: assistant._audit_timestamp } : {}),
      message: {
        model: assistant.message.model,
        usage: {
          input_tokens: usage.input_tokens,
          cache_creation_input_tokens: usage.cache_creation_input_tokens,
          cache_read_input_tokens: usage.cache_read_input_tokens,
        },
      },
    });
  }
  if (result) {
    const modelUsage = {};
    for (const [key, value] of Object.entries(result.modelUsage)) {
      if (value && typeof value === 'object' && num(value.contextWindow) != null) modelUsage[key] = { contextWindow: value.contextWindow };
    }
    out.push({
      type: 'result',
      ...(result.timestamp ? { timestamp: result.timestamp } : {}),
      ...(result._audit_timestamp ? { _audit_timestamp: result._audit_timestamp } : {}),
      modelUsage,
    });
  }
  return out;
}

/** The Claude Code session id the newest system/init names (the sibling transcript's file name), or ''. */
function coworkSessionIdFromRecords(records) {
  const list = Array.isArray(records) ? records : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const record = asRecord(list[i]);
    if (isCoworkInit(record)) {
      const id = statedString(record.session_id);
      if (id) return id;
    }
  }
  return '';
}

/* ------------------------------------------------------------------ registration */

const claudeTranscriptReader = Object.freeze({
  name: TRANSCRIPT_READER,
  fromRecords: (records) => claudeTranscriptStatsFromRecords(records),
});

const coworkAuditReader = Object.freeze({
  name: COWORK_AUDIT_READER,
  fromRecords: (records) => coworkAuditStatsFromRecords(records),
});

registerStatsReader(CLAUDE_TRANSCRIPT_PLATFORMS, claudeTranscriptReader);
registerStatsReader(['claude-cowork'], coworkAuditReader);

// Ephemeral, producer-enrolled same-native context pair. The service gives this composite
// precedence over retained transcript context when wired, reading it anew for every serving build.
const claudeNativeContextReader = Object.freeze({
  name: 'claude-native-context',
  forWatch: (watch, context) => require('../claude_context_window_acquisition').defaultClaudeContextAcquisitionStore.forWatch(watch, context),
});
registerStatsReader(['claude-code', 'claude-code-plugin'], claudeNativeContextReader);

/* ------------------------------------------------------------------ file reads */

/** The last `maxBytes` of a file as whole lines (a partial first line is dropped). */
async function readTailLines(file, size, maxBytes) {
  const start = Math.max(0, size - maxBytes);
  const len = size - start;
  if (len <= 0) return [];
  const fh = await fsp.open(file, 'r');
  let text;
  try {
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, start);
    text = buf.toString('utf8');
  } finally {
    await fh.close();
  }
  if (start > 0) {
    const nl = text.indexOf('\n');
    text = nl === -1 ? '' : text.slice(nl + 1);
  }
  return text.split('\n');
}

function isUnder(child, parent) {
  const prefix = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
  return child.startsWith(prefix);
}

/**
 * The sibling Claude Code transcript's newest effort for a Cowork session, or null.
 * `auditPath` must already be path-guarded by the caller (assertAllowedCoworkAuditPath). The file is
 * `<audit dir>/.claude/projects/<project>/<sessionId>.jsonl`; its real path must stay inside the
 * audit's own session directory. `state` (the caller's, per task) remembers the found file and its
 * size+mtime, so an unchanged file is not re-read. Never throws.
 */
async function readCoworkSiblingEffort(auditPath, sessionId, state = {}, options = {}) {
  try {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid || !SESSION_ID_RE.test(sid) || typeof auditPath !== 'string' || !auditPath) return null;
    const sessionDir = path.dirname(auditPath);
    if (state.sessionId !== sid || state.sessionDir !== sessionDir) {
      state.sessionId = sid;
      state.sessionDir = sessionDir;
      state.file = '';
      state.sig = '';
      state.stats = null;
    }
    if (!state.file) {
      const projectsDir = path.join(sessionDir, '.claude', 'projects');
      let entries;
      try {
        entries = await fsp.readdir(projectsDir, { withFileTypes: true });
      } catch {
        return null;
      }
      for (const entry of entries.slice(0, MAX_SIBLING_PROJECT_DIRS)) {
        if (!entry.isDirectory()) continue;
        const candidate = path.join(projectsDir, entry.name, `${sid}.jsonl`);
        try {
          if ((await fsp.lstat(candidate)).isFile()) {
            state.file = candidate;
            break;
          }
        } catch {
          /* not this project */
        }
      }
      if (!state.file) return null;
      const [realFile, realDir] = await Promise.all([fsp.realpath(state.file), fsp.realpath(sessionDir)]);
      if (!isUnder(realFile, realDir)) {
        state.file = '';
        return null;
      }
    }
    let st;
    try {
      st = await fsp.lstat(state.file);
    } catch {
      state.file = '';
      return state.stats;
    }
    if (!st.isFile()) return state.stats;
    const sig = `${st.size}:${st.mtimeMs}`;
    if (state.sig === sig) return state.stats;
    const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : SIBLING_TAIL_BYTES;
    const stats = claudeTranscriptStatsFromRecords(await readTailLines(state.file, st.size, maxBytes));
    state.sig = sig;
    if (stats && stats.effort) {
      state.stats = {
        effort: stats.effort,
        ...(stats.model ? { model: stats.model } : {}),
        ...(stats.stated_at ? { stated_at: stats.stated_at } : {}),
      };
    }
    return state.stats;
  } catch {
    return state && state.stats ? state.stats : null;
  }
}

/* ------------------------------------------------------------------ Claude Code live tail */

function isClaudeCodeWatch(wt) {
  return !!(
    wt && typeof wt === 'object' && wt.kind === 'ide_agent' && wt.provider === 'claude'
    && typeof wt.transcript_path === 'string' && wt.transcript_path.trim()
  );
}

/**
 * The live-feed tail adapter for Claude Code tasks (lib/live_feed_service.js tailAdapters seam):
 *   pump(taskId, wt, nowMs)   local task: schedules a bounded read of the transcript's new bytes and
 *                             records what they state (lib/live_feed_stats.js recordTaskStats); the
 *                             returned promise may be ignored. An SSH-shaped watch is refused.
 * Options: ring (required), homeDir, ttlMs, windowBytes, maxTasks, enabled (bool | fn; default the
 * ORCHESTRA_LIVEFEED_CLAUDE_TRANSCRIPT_STATS env flag, on unless 0/false/no/off).
 */

function noteClaudeLocalModel(ring,taskId,model){if(!model||typeof ring.ensure!=='function')return;const entry=ring.ensure(taskId);if(entry&&entry.norm_state)noteClaudeStatedModel(entry.norm_state,model);return entry;}
function localStatsFromLines(wt, lines) {
    let stats = null;
    try {
      stats = statsFor(wt, lines, { reader: TRANSCRIPT_READER });
    } catch {
      stats = null;
    }
    if (!stats) return null;
    const out = {};
    if (stats.effort) {
      // Recorded as a pair: the recorded fallback serves an effort only for the model it was
      // stated for (lib/live_feed_service.js carriedEffort).
      out.effort = stats.effort;
      if (stats.model) out.model = stats.model;
      if (stats.stated_at) out.stated_at = stats.stated_at;
    }
    if (stats.usage) out.usage = stats.usage;
    return Object.keys(out).length ? out : null;
  }

function placeClaudeLocalPendingLevel(ring,taskId,s) {
    const level = s.pendingLevel;
    if (!level || typeof ring.ensure !== 'function' || typeof ring.append !== 'function') return;
    const atMs = Date.parse(level.stated_at || '');
    if (!Number.isFinite(atMs) || atMs <= 0 || (!level.model && !level.effort)) {
      s.pendingLevel = null;
      return;
    }
    const entry = ring.ensure(taskId);
    const t0 = Number(entry && entry.t0_abs_ms);
    if (!Number.isFinite(t0) || t0 <= 0) return; // no turn yet: wait
    s.pendingLevel = null;
    if (atMs < t0) return; // an earlier turn's statement
    const key = `${level.model || ''}\0${level.effort || ''}`;
    if (s.levelKey === key && s.levelTurnId === entry.turn_id) return;
    const row = { abs_ms: atMs, kind: 'meta' };
    if (level.model) row.model = level.model;
    if (level.effort) row.effort = level.effort;
    ring.append(taskId, [row]);
    s.levelKey = key;
    s.levelTurnId = entry.turn_id;
  }

function applyClaudeLocalStatsRead(ring,taskId,s,res,audit=null){
    const stats = localStatsFromLines(s.wt,res.lines);
    if (stats) recordTaskStats(ring, taskId, s.wt, stats);
    try {
      const level = claudeTurnLevelFromRecords(res.lines);
      if (level) {
        const entry=noteClaudeLocalModel(ring,taskId,level.model);
        if(audit&&entry)Array.prototype.push.call(audit,{turn_id:entry.turn_id,t0_abs_ms:entry.t0_abs_ms});
        s.pendingLevel = level; // placed by the next pump (placePendingLevel)
      }
    } catch {
      /* the recorded level still serves */
    }
    return stats;
}


function createClaudeTranscriptStatsTail(options = {}) {
  const ring = options.ring || null;
  const homeDir = typeof options.homeDir === 'string' && options.homeDir ? options.homeDir : undefined;
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs >= 0 ? options.ttlMs : DEFAULT_TTL_MS;
  const windowBytes = Number.isFinite(options.windowBytes) && options.windowBytes > 0 ? options.windowBytes : DEFAULT_WINDOW_BYTES;
  const maxTasks = Number.isInteger(options.maxTasks) && options.maxTasks > 0 ? options.maxTasks : DEFAULT_MAX_TASKS;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const desktopCapture=require('../claude_desktop_local_stats_capture').forFactory(options,ring);
  function finishDesktopRead(s,capture,audit,res,result,error=null){if(!capture)return;desktopStatsReads.set(capture,{entry:s,audit,res,result,error,at:s.desktopPumpAt,levelAudit:s.desktopLevelAudit||[]});try{desktopCapture.read(s,capture);}catch{}}
  function enabled() {
    if (typeof options.enabled === 'function') return !!options.enabled();
    if (typeof options.enabled === 'boolean') return options.enabled;
    return !/^(0|false|no|off)$/i.test(String(process.env[FLAG_ENV] || '').trim());
  }

  /** taskId → { binding, wt, path, offset, lastReadAt, read } (Map order = LRU). */
  const local = new Map();
  function touch(map, key, value) {
    map.delete(key);
    map.set(key, value);
    while (map.size > maxTasks) map.delete(map.keys().next().value);
  }

  /*
   * A LOCAL transcript level is also appended as a primary meta row (the Codex rollout tail's rule,
   * lib/live_feed_codex_notes.js applyRolloutLevels): the newest main-chain response's model WITH
   * the effort it states — or with none (Haiku) — so the service's model-switch rule applies (a
   * Sonnet→Haiku turn shows no effort; a same-model turn that states none keeps it). At most one row
   * per model+level per ring turn, stamped with the record's own time.
   * The read only PARKS the newest level (s.pendingLevel); pump() places it, synchronously, after the
   * service has filled the ring from the hook log in the same build — so a response read before its
   * turn's prompt hook was ingested waits for that turn instead of landing in the previous one. It is
   * placed only when its time is inside the ring's current turn; an earlier turn's late-read level is
   * dropped (it never restates an old level into a new turn), and a ring with no turn clock yet keeps
   * it waiting (the recorded fallback serves meanwhile), so a row never seeds a clock.
   */
  function placePendingLevel(taskId,s){return placeClaudeLocalPendingLevel(ring,taskId,s);}

  async function readLocal(taskId) {
    const s = local.get(taskId);
    if (!s || !ring) return null;
    let resolved;
    try {
      // The tracker's own guard: only ever a .jsonl under ~/.claude/projects.
      resolved = require('../claude_tracker').assertAllowedClaudeTranscriptPath(s.wt.transcript_path, homeDir);
    } catch {
      return null;
    }
    if (s.path !== resolved) {
      s.path = resolved;
      s.offset = null;
    }
    let res;
    const capture=desktopCapture.interested(s)?Object.freeze({}):null,audit=capture?[]:null;
    if(capture){s.desktopLevelAudit=[];desktopCapture.begin(s,capture);}
    try {
      res = await require('../live_feed_codex_notes').readNewRolloutBytes(resolved, s.offset, {
        initialBytes: windowBytes,
        maxBytes: windowBytes,
        ...(audit?{desktopAudit:audit}:{}),
      });
    } catch {
      finishDesktopRead(s,capture,audit,null,null,'read-failed');
      return null; // missing / unreadable: serve what is recorded, never throw
    }
    s.offset = res.nextOffset;
    if (!res.lines.length){finishDesktopRead(s,capture,audit,res,null);return null;}
    const levelAudit=capture?[]:null;
    const result=applyClaudeLocalStatsRead(ring,taskId,s,res,levelAudit);
    if(capture)s.desktopLevelAudit=levelAudit;
    finishDesktopRead(s,capture,audit,res,result);
    return result;
  }

  function pump(taskId, wt, nowMs, task = null, context=null) {
    try {
      if (!ring || !enabled() || !isClaudeCodeWatch(wt) || wt.source === 'ssh') return null;
      const id = String(taskId || '');
      if (!id) return null;
      const binding = bindingKeyForWatch(wt);
      let s = local.get(id);
      if (!s || s.binding !== binding) {
        s = { binding, wt, path: '', offset: null, lastReadAt: -Infinity, read: null, levelKey: '', levelTurnId: null, pendingLevel: null };
        desktopStatsEntries.add(s);
        desktopCapture.newEntry(s,id,wt,task,context?.desktopLocalStatsScope);
        s.read = wrapNonOverlapping(() => readLocal(id));
      }
      s.wt = wt;
      touch(local, id, s);
      try {
        placePendingLevel(id, s);
      } catch {
        s.pendingLevel = null; // the recorded level still serves
      }
      const at = Number.isFinite(nowMs) ? nowMs : now();
      s.desktopPumpAt=at;
      desktopCapture.pump(s,id,wt,task,at);
      if (at - s.lastReadAt < ttlMs) return null;
      s.lastReadAt = at;
      return s.read().catch(() => null);
    } catch {
      return null; // an adapter can never break a task's feed
    }
  }

  // SSH tracking was cut (2026-11-18): no Desktop-over-SSH turn is read. These stay
  // as refusals for the live feed's existing callers.
  function prepareDesktopTurnUsage(task, watch, at) { return null; }
  function remoteDesktopTurnEvidence(taskId, watch, at, token) { return null; }
  function remoteDesktopTurnTokens(taskId, watch, at, token) { return null; }

  function drop(taskId) {
    desktopCapture.drop(local.get(String(taskId||'')));
    local.delete(String(taskId || ''));
  }

  return { pump, remoteDesktopTurnTokens, remoteDesktopTurnEvidence, prepareDesktopTurnUsage,
    drop, size: () => local.size, _local: local };
}

module.exports = {
  isDesktopStatsEntry,takeDesktopStatsRead,localStatsFromLines,applyClaudeLocalStatsRead,placeClaudeLocalPendingLevel,
  CLAUDE_CODE_PLATFORMS,
  CLAUDE_TRANSCRIPT_PLATFORMS,
  TRANSCRIPT_READER,
  COWORK_AUDIT_READER,
  claudeContextUsedTokens,
  claudeRecordEffortLevel,
  claudeTranscriptStatsFromRecords,
  claudeTurnLevelFromRecords,
  coworkAuditStatsFromRecords,
  coworkAuditCarry,
  coworkSessionIdFromRecords,
  coworkWindowForModel,
  readCoworkSiblingEffort,
  createClaudeTranscriptStatsTail,
  claudeTranscriptReader,
  claudeNativeContextReader,
  coworkAuditReader,
};
