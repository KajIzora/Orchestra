'use strict';

/*
 * live_feed_stats/agy.js — U10/U11 reader for agy-cli, agy-app, agy-plugin and agy-ide (Antigravity).
 *
 * EFFORT (U10). Antigravity has no separate effort field: the level is the model id's suffix, and
 * the platform itself shows it that way (the TUI footer "Gemini 3.8 Flash · high", the settings
 * label "Gemini 3.5 Flash (High)", the binary's THINKING_LEVEL_{MINIMAL,LOW,MEDIUM,HIGH} enum).
 * The hook body's `modelName` (and the watch's DB-derived `model`, lib/agy_app_model.js) carry it:
 *   gemini-3.8-flash-high → high      gemini-3.6-flash-medium → medium     gemini-3.1-pro-low → low
 *   gemini-3.8-flash-tiered → none    gemini-3-flash-agent → none (no level in the id → no effort)
 * The normalizer (lib/live_turn_normalizer.js normalizeGeminiEvent) puts it on the turn's primary
 * `meta` row, so it is per turn and works over ssh too (the same forwarded hook bodies). The UI shows
 * `gemini-3.8-flash · high` (public/live_feed_ui.js formatModelEffort strips the matching suffix).
 *
 * USAGE (U11). Every conversation has its own SQLite DB under its frontend's data root:
 *   agy-cli → ~/.gemini/antigravity-cli, agy-app and agy-plugin (the Cursor extension hub, source 22)
 *   → the shared ~/.gemini/antigravity, agy-ide → ~/.gemini/antigravity-ide (…/conversations/<id>.db).
 * A watch reads ONLY its own root's DB and brain transcript (exact root binding: no cross-root
 * fallback, and a watch whose transcript names another root reads nothing). Table `gen_metadata` holds one protobuf row per model call; agy's own embedded
 * descriptor names the path (research-other.md):
 *   field 1 ChatModelMetadata → 9 chat_start_metadata → 10 context_window_metadata →
 *     1 estimated_tokens_used, 4 max_context_tokens            e.g. 28,251 / 256,000 (cli),
 *                                                                 45,489 / 128,000 (app, -tiered)
 * The newest row is the context at the start of the latest model call. It is read ONCE per turn end
 * (the last primary stop + AGY_READ_DELAY_MS; lib/live_feed_stats/turn_end_reads.js), read-only,
 * size-capped, and only the two numbers leave the decoder. A changed source, relink or newer turn
 * discards the read. AI Credits appear
 * only in the TUI footer (known gap). Per-step
 * ModelUsageStats token totals are per-turn totals, not context, and are not read as context.
 *
 * TURN TOKEN COUNTS (optional). Current Antigravity (app 2.22.0, IDE 2.5.5, CLI 1.3.x)
 * states each model call's usage on its PLANNER_RESPONSE transcript row: `input_tokens`,
 * `cache_read_tokens`, `output_tokens` (the same numbers as steps.metadata field 9 ModelUsageStats
 * 2/5/3; older transcripts state none). In the same turn-end read, the bound conversation's own
 * brain transcript (the data root that holds its DB: <root>/brain/<id>/.system_generated/logs/
 * transcript_full.jsonl, else its compact transcript.jsonl sibling — the same rows) is read,
 * bounded, and the MODEL PLANNER_RESPONSE rows after the latest USER_INPUT are summed into the
 * served `input_tokens`, `output_tokens` and `cache_read_input_tokens` (lib/live_feed_stats.js;
 * the names Orchestra's AGY Auto Context usage already uses), stamped with the transcript's own
 * mtime as `turn_tokens_stated_at` (never the context reading's DB time). A count no row states is
 * absent, never 0; a transcript whose latest USER_INPUT is not the ring's current primary prompt
 * states nothing. Tokens only — no cost.
 * The sum INCLUDES background-callback re-invocations: when a background task finishes, the agent
 * is re-invoked with a SYSTEM_MESSAGE and more PLANNER_RESPONSE rows but no USER_INPUT, so those
 * calls belong to the same native turn (the native "turn until fully idle"). The UI labels the
 * line accordingly (public/live_feed_ui.js usagePanelModel).
 *
 * AGY IDE (Antigravity IDE 2.5.5, 2026-10-26): its brain transcripts state NO token field on any row
 * (51 of 51 measured IDE transcripts), but its conversation DB states each call's ModelUsageStats on the
 * PLANNER_RESPONSE step itself: steps.metadata field 9 → 2 input, 3 output, 5 cache read (proto3, an
 * omitted count is 0). The app and CLI transcripts copy exactly these onto the same rows (measured:
 * the latest turn's transcript sum equals the joined steps' sum on all 45 app conversations with
 * counts). So for an agy-ide watch whose transcript states no counts, the same turn (the transcript's
 * latest USER_INPUT and its MODEL PLANNER_RESPONSE rows, matched to the ring as above) is summed from
 * those rows' own DB steps (readAgyIdeDbTurnTokens): one bounded read of exactly those step indexes, each
 * required to be a PLANNER_RESPONSE step (type 15) — a missing or other step proves nothing and states
 * no counts; a step with no stats adds nothing, as a row with no fields adds nothing above. The counts are
 * stamped with the DB's own write time (main file or WAL, the newer). Local only, like the IDE route.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const {
  ACCOUNT_LIMITS_OFF_REASON, registerStatsReader,
  recordTaskStats,
  statedString,
  statsFor,
  platformIdForWatch,
} = require('../live_feed_stats');
const { createTurnEndReader } = require('./turn_end_reads');
const { bindingKeyForWatch } = require('../live_feed_archive_store');

const AGY_PLATFORMS = Object.freeze(['agy-cli', 'agy-app', 'agy-plugin', 'agy-ide']);
// Each frontend's single data root under ~/.gemini (lib/agy_frontend.js "Native identities").
const AGY_ROOT_DIR_FOR_PLATFORM = Object.freeze({
  'agy-cli': 'antigravity-cli',
  'agy-app': 'antigravity',
  'agy-plugin': 'antigravity',
  'agy-ide': 'antigravity-ide',
});
const SOURCE = 'agy-conversation-db';
const SQLITE_BIN = '/usr/bin/sqlite3';
// Only the THINKING_LEVEL words. `-tiered` (the tier-driven id) and any other tail are not a level.
const AGY_EFFORT_SUFFIX_RE = /-(minimal|low|medium|high)$/i;
const AGY_READ_DELAY_MS = 2000; // the generation row precedes the Stop hook; a small margin for the WAL
const READ_TIMEOUT_MS = 5000;
const MAX_ROW_BYTES = 4 * 1024 * 1024; // measured rows: 100–420 KB; anything larger is skipped
const CONVERSATION_ID_RE = /^[0-9a-f-]{36}$/i;
const USAGE_FLAG_ENV = 'ORCHESTRA_LIVEFEED_AGY_USAGE';
const TURN_TOKENS_SOURCE = 'agy-transcript-turn-usage';
const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024; // the newest window; a turn not inside it states nothing
const NATIVE_TOKEN_FIELDS = Object.freeze([
  ['input_tokens', 'input_tokens'],
  ['output_tokens', 'output_tokens'],
  ['cache_read_tokens', 'cache_read_input_tokens'],
]);

/** The effort level an agy model id states as its suffix ('high' …), or '' when it states none. */
function effortFromAgyModel(model) {
  const id = statedString(typeof model === 'string' ? model : '');
  const match = id ? AGY_EFFORT_SUFFIX_RE.exec(id) : null;
  return match ? match[1].toLowerCase() : '';
}

/* ------------------------------------------------------------------ protobuf (read-only, bounded) */

function readVarint(buf, start) {
  let value = 0;
  let scale = 1;
  let pos = start;
  for (let i = 0; i < 10; i += 1) {
    if (pos >= buf.length) return null;
    const byte = buf[pos];
    pos += 1;
    value += (byte & 0x7f) * scale;
    if (!(byte & 0x80)) return { value, next: pos };
    scale *= 128;
  }
  return null;
}

/** The fields of one protobuf message as [number, wireType, value] (value: number or Buffer); null when malformed. */
function protoFields(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  const out = [];
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    if (!tag) return null;
    const field = Math.floor(tag.value / 8);
    const wire = tag.value % 8;
    if (field < 1) return null;
    pos = tag.next;
    if (wire === 0) {
      const v = readVarint(buf, pos);
      if (!v) return null;
      out.push([field, 0, v.value]);
      pos = v.next;
    } else if (wire === 2) {
      const len = readVarint(buf, pos);
      if (!len || len.next + len.value > buf.length) return null;
      out.push([field, 2, buf.subarray(len.next, len.next + len.value)]);
      pos = len.next + len.value;
    } else if (wire === 1) {
      if (pos + 8 > buf.length) return null;
      pos += 8;
    } else if (wire === 5) {
      if (pos + 4 > buf.length) return null;
      pos += 4;
    } else {
      return null; // groups (3/4) and reserved types never appear on this path
    }
  }
  return out;
}

/** Every sub-message at `field` of `buf` (length-delimited occurrences that parse as messages). */
function subMessages(buf, field) {
  const fields = protoFields(buf);
  if (!fields) return [];
  return fields.filter(([f, w]) => f === field && w === 2).map(([, , v]) => v);
}

/**
 * Pure: a gen_metadata `data` blob → { estimated_tokens_used, max_context_tokens } (either may be
 * absent) or null when the path 1 → 9 → 10 states neither. The last occurrence wins (protobuf merge).
 */
function decodeAgyContextWindow(blob) {
  const buf = Buffer.isBuffer(blob) ? blob : null;
  if (!buf || !buf.length) return null;
  let used = null;
  let max = null;
  for (const chat of subMessages(buf, 1)) {
    for (const start of subMessages(chat, 9)) {
      for (const cw of subMessages(start, 10)) {
        for (const [f, w, v] of protoFields(cw) || []) {
          if (w !== 0) continue;
          if (f === 1) used = v;
          else if (f === 4) max = v;
        }
      }
    }
  }
  if (used == null && max == null) return null;
  const out = {};
  if (used != null) out.estimated_tokens_used = used;
  if (max != null) out.max_context_tokens = max;
  return out;
}

/** Pure: a projected context-window reading → raw stats ({ usage }) or null when it states nothing. */
function agyStatsFromContextWindow(reading) {
  if (!reading || typeof reading !== 'object') return null;
  const usage = {};
  const used = Number(reading.estimated_tokens_used);
  const max = Number(reading.max_context_tokens);
  if (Number.isFinite(used) && used > 0) usage.context_used_tokens = used;
  if (Number.isFinite(max) && max > 0) usage.context_window_tokens = max;
  if (!Object.keys(usage).length) return null;
  usage.source = SOURCE;
  const at = Number(reading.mtime_ms);
  if (Number.isFinite(at) && at > 0) usage.stated_at = new Date(at).toISOString();
  return { usage };
}

/* ------------------------------------------------------------------ turn token counts */

/**
 * Pure: AGY transcript JSONL text → the latest turn's summed per-call token counts, or null.
 * The turn is every MODEL PLANNER_RESPONSE row after the newest USER_INPUT. A trailing partial line
 * is ignored. Returns { record_kind: 'agy-turn-tokens', user_step_index, user_content,
 * input_tokens?, output_tokens?, cache_read_input_tokens? } — each count only when at least one
 * row of the turn states it as a safe integer >= 0 — or null when the turn states none.
 */
function agyTurnTokensFromTranscriptText(text) {
  const raw = typeof text === 'string' ? text : '';
  const lines = raw.split('\n');
  if (!raw.endsWith('\n')) lines.pop(); // a half-written row is never read
  const rows = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed);
      if (row && typeof row === 'object' && !Array.isArray(row)) rows.push(row);
    } catch { /* a torn or foreign line states nothing */ }
  }
  let userAt = -1;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i].type === 'USER_INPUT') { userAt = i; break; }
  }
  if (userAt < 0) return null;
  const user = rows[userAt];
  const userStep = Number.isSafeInteger(user.step_index) ? user.step_index : null;
  const sums = {};
  for (const row of rows.slice(userAt + 1)) {
    if (row.type !== 'PLANNER_RESPONSE' || row.source !== 'MODEL') continue;
    if (userStep != null && !(Number.isSafeInteger(row.step_index) && row.step_index > userStep)) continue;
    for (const [nativeKey, servedKey] of NATIVE_TOKEN_FIELDS) {
      const value = row[nativeKey];
      if (!Number.isSafeInteger(value) || value < 0) continue;
      const next = (sums[servedKey] || 0) + value;
      if (Number.isSafeInteger(next)) sums[servedKey] = next;
    }
  }
  if (!Object.keys(sums).length) return null;
  return {
    record_kind: 'agy-turn-tokens',
    user_step_index: userStep,
    user_content: typeof user.content === 'string' ? user.content : '',
    ...sums,
  };
}

/**
 * Pure: the turn agyTurnTokensFromTranscriptText sums, as step indexes: { user_step_index, user_content,
 * steps: [step_index of each MODEL PLANNER_RESPONSE row after the newest USER_INPUT] }, or null when the
 * text names no USER_INPUT with a step index. A trailing partial line is ignored.
 */
function agyLatestTurnPlannerSteps(text) {
  const raw = typeof text === 'string' ? text : '';
  const lines = raw.split('\n');
  if (!raw.endsWith('\n')) lines.pop();
  const rows = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed);
      if (row && typeof row === 'object' && !Array.isArray(row)) rows.push(row);
    } catch { /* a torn or foreign line states nothing */ }
  }
  let userAt = -1;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i].type === 'USER_INPUT') { userAt = i; break; }
  }
  if (userAt < 0 || !Number.isSafeInteger(rows[userAt].step_index)) return null;
  const user = rows[userAt];
  const steps = [];
  for (const row of rows.slice(userAt + 1)) {
    if (row.type !== 'PLANNER_RESPONSE' || row.source !== 'MODEL') continue;
    if (Number.isSafeInteger(row.step_index) && row.step_index > user.step_index && !steps.includes(row.step_index)) steps.push(row.step_index);
  }
  return { user_step_index: user.step_index, user_content: typeof user.content === 'string' ? user.content : '', steps };
}

/**
 * Pure: one steps.metadata blob → that model call's ModelUsageStats (field 9: 2 input, 3 output, 5 cache
 * read; proto3, so an omitted count is 0) as served keys, or null when the blob states no field 9.
 */
function decodeAgyStepModelUsage(blob) {
  const buf = Buffer.isBuffer(blob) ? blob : null;
  if (!buf || !buf.length || !protoFields(buf)) return null;
  const stats = subMessages(buf, 9);
  if (!stats.length) return null;
  const out = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 };
  for (const message of stats) {
    const fields = protoFields(message);
    if (!fields) return null;
    for (const [f, w, v] of fields) {
      if (w !== 0 || !Number.isSafeInteger(v)) continue;
      if (f === 2) out.input_tokens = v;
      else if (f === 3) out.output_tokens = v;
      else if (f === 5) out.cache_read_input_tokens = v;
    }
  }
  return out;
}

/** The bound conversation's brain transcripts beside its DB (full first), or []. */
function agyTranscriptPathsForDb(dbPath, conversationId) {
  const conv = String(conversationId || '').trim();
  const file = String(dbPath || '');
  if (!CONVERSATION_ID_RE.test(conv) || path.basename(file) !== `${conv}.db`
    || path.basename(path.dirname(file)) !== 'conversations') return [];
  const logs = path.join(path.dirname(path.dirname(file)), 'brain', conv, '.system_generated', 'logs');
  return [path.join(logs, 'transcript_full.jsonl'), path.join(logs, 'transcript.jsonl')];
}

/**
 * ONE bounded local read of the newest window of the conversation's own transcript (a regular
 * file, never a symlink), projected to its latest turn's token counts. Never rejects.
 */
async function readAgyTurnTokens(dbPath, conversationId, options = {}) {
  const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : MAX_TRANSCRIPT_BYTES;
  for (const file of agyTranscriptPathsForDb(dbPath, conversationId)) {
    let st;
    try {
      st = await fs.promises.lstat(file);
    } catch { continue; }
    if (!st.isFile() || st.isSymbolicLink()) return null;
    try {
      const fh = await fs.promises.open(file, 'r');
      try {
        const len = Math.min(st.size, maxBytes);
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, st.size - len);
        let text = buf.subarray(0, bytesRead).toString('utf8');
        if (st.size > len) {
          const nl = text.indexOf('\n');
          text = nl < 0 ? '' : text.slice(nl + 1); // the window starts inside an unknown row
        }
        const tokens = agyTurnTokensFromTranscriptText(text);
        return tokens ? { ...tokens, mtime_ms: st.mtimeMs || 0 } : null;
      } finally {
        await fh.close();
      }
    } catch {
      return null;
    }
  }
  return null;
}

const AGY_PLANNER_RESPONSE_STEP_TYPE = 15; // CORTEX_STEP_TYPE_PLANNER_RESPONSE (lib/antigravity_cli_tracker.js)
const MAX_TURN_STEPS = 2000; // a turn's model calls; a larger turn is not summed
const MAX_STEP_METADATA_BYTES = 64 * 1024; // measured PLANNER_RESPONSE metadata: ~390 bytes
const MAX_TURN_STEPS_OUTPUT_BYTES = 16 * 1024 * 1024;

/**
 * agy-ide only (see the header): the latest turn of the conversation's own transcript (the same file rule,
 * window and turn rule as readAgyTurnTokens) summed from its rows' own DB steps' ModelUsageStats. ONE
 * bounded read-only query of exactly those step indexes (the same sqlite target rule as the context read).
 * Resolves to the readAgyTurnTokens shape ({ record_kind: 'agy-turn-tokens', user_step_index, user_content,
 * counts…, mtime_ms = the DB's write time }) or null: no turn, a step missing or not a PLANNER_RESPONSE, an
 * oversized or unreadable row, or no step stating stats. Never rejects.
 */
async function readAgyIdeDbTurnTokens(dbPath, conversationId, options = {}) {
  const file = String(dbPath || '');
  const run = typeof options.execFile === 'function' ? options.execFile : execFile;
  const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : MAX_TRANSCRIPT_BYTES;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : READ_TIMEOUT_MS;
  let text = null;
  for (const transcript of agyTranscriptPathsForDb(file, conversationId)) {
    let st;
    try { st = await fs.promises.lstat(transcript); } catch { continue; }
    if (!st.isFile() || st.isSymbolicLink()) return null;
    try {
      const fh = await fs.promises.open(transcript, 'r');
      try {
        const len = Math.min(st.size, maxBytes);
        const buf = Buffer.alloc(len);
        const { bytesRead } = await fh.read(buf, 0, len, st.size - len);
        text = buf.subarray(0, bytesRead).toString('utf8');
        if (st.size > len) {
          const nl = text.indexOf('\n');
          text = nl < 0 ? '' : text.slice(nl + 1); // the window starts inside an unknown row
        }
      } finally {
        await fh.close();
      }
    } catch {
      return null;
    }
    break;
  }
  const turn = text == null ? null : agyLatestTurnPlannerSteps(text);
  if (!turn || !turn.steps.length || turn.steps.length > MAX_TURN_STEPS) return null;
  const main = statMtimeMs(file);
  if (!main) return null;
  const wal = statMtimeMs(`${file}-wal`);
  let target;
  try { target = require('../agy_background_tasks').sqliteReadTarget(file); } catch { return null; }
  const sql = `SELECT idx, step_type, CASE WHEN length(metadata) <= ${MAX_STEP_METADATA_BYTES} THEN hex(metadata) END AS m,`
    + ` coalesce(length(metadata), 0) <= ${MAX_STEP_METADATA_BYTES} AS fits FROM steps`
    + ` WHERE idx IN (${turn.steps.map((n) => Math.floor(n)).join(',')});`;
  const rows = await new Promise((resolve) => {
    try {
      run(SQLITE_BIN, ['-readonly', '-json', target, sql],
        { timeout: timeoutMs, maxBuffer: MAX_TURN_STEPS_OUTPUT_BYTES, encoding: 'utf8' },
        (err, stdout) => {
          if (err) return resolve(null);
          try {
            const out = String(stdout || '').trim();
            const parsed = out ? JSON.parse(out) : [];
            resolve(Array.isArray(parsed) ? parsed : null);
          } catch {
            resolve(null);
          }
        });
    } catch {
      resolve(null);
    }
  });
  if (!rows) return null;
  const byIdx = new Map(rows.map((row) => [Number(row && row.idx), row]));
  const sums = {};
  for (const idx of turn.steps) {
    const row = byIdx.get(idx);
    // Every summed row must be its own PLANNER_RESPONSE step, read whole: otherwise the join proves nothing.
    if (!row || Number(row.step_type) !== AGY_PLANNER_RESPONSE_STEP_TYPE || Number(row.fits) !== 1) return null;
    if (row.m == null || row.m === '') continue; // no metadata: this call states no stats
    if (typeof row.m !== 'string' || !/^(?:[0-9A-Fa-f]{2})+$/.test(row.m)) return null;
    const usage = decodeAgyStepModelUsage(Buffer.from(row.m, 'hex'));
    if (!usage) continue;
    for (const [key, value] of Object.entries(usage)) {
      const next = (sums[key] || 0) + value;
      if (Number.isSafeInteger(next)) sums[key] = next;
    }
  }
  if (!Object.keys(sums).length) return null;
  return { record_kind: 'agy-turn-tokens', user_step_index: turn.user_step_index, user_content: turn.user_content, ...sums,
    mtime_ms: Math.max(main.mtimeMs, wal ? wal.mtimeMs : 0) };
}

/** Pure: a turn-token reading → raw usage counts, or null. */
function agyUsageFromTurnTokens(reading) {
  if (!reading || typeof reading !== 'object') return null;
  const usage = {};
  for (const [, key] of NATIVE_TOKEN_FIELDS) {
    if (Number.isSafeInteger(reading[key]) && reading[key] >= 0) usage[key] = reading[key];
  }
  if (!Object.keys(usage).length) return null;
  const at = Number(reading.mtime_ms);
  return { usage, stated_at: Number.isFinite(at) && at > 0 ? new Date(at).toISOString() : '' };
}

/**
 * Pure reader over agy records: hook bodies (effort + model from `modelName`, flat or under
 * `payload`), projected context-window readings (`record_kind: 'agy-context-window'`) and turn
 * token readings (`record_kind: 'agy-turn-tokens'`). The newest statement of each wins; a model
 * with no level states no effort. Turn counts ride on the context reading of the same read but keep
 * their own time (turn_tokens_stated_at); alone they carry their own source/time.
 */
function agyStatsFromRecords(records) {
  const out = {};
  let tokens = null;
  for (const record of Array.isArray(records) ? records : [records]) {
    if (!record || typeof record !== 'object') continue;
    if (record.record_kind === 'agy-context-window') {
      const stats = agyStatsFromContextWindow(record);
      if (stats) out.usage = stats.usage;
      continue;
    }
    if (record.record_kind === 'agy-turn-tokens') {
      tokens = agyUsageFromTurnTokens(record) || tokens;
      continue;
    }
    const payload = record.payload && typeof record.payload === 'object' ? record.payload : {};
    const model = statedString(
      typeof record.modelName === 'string' ? record.modelName
        : typeof payload.modelName === 'string' ? payload.modelName
          : typeof record.model === 'string' ? record.model : '',
    );
    if (!model) continue;
    out.model = model;
    const effort = effortFromAgyModel(model);
    if (effort) out.effort = effort;
    else delete out.effort;
  }
  if (tokens) {
    // The counts keep their own acquisition time (the transcript's write time), separate from the
    // context reading's DB write time (lib/live_feed_stats.js turn_tokens_stated_at).
    const tokensAt = tokens.stated_at ? { turn_tokens_stated_at: tokens.stated_at } : {};
    out.usage = out.usage
      ? { ...out.usage, ...tokens.usage, ...tokensAt }
      : { ...tokens.usage, source: TURN_TOKENS_SOURCE, ...(tokens.stated_at ? { stated_at: tokens.stated_at } : {}), ...tokensAt };
  }
  return Object.keys(out).length ? out : null;
}

/* ------------------------------------------------------------------ the local DB read */

function agyProviderHome(homeDir) {
  return homeDir || ((process.env.ORCHESTRA_TEST_MODE === '1'
    && String(process.env.ORCHESTRA_TEST_PROVIDER_ROOT || '').trim()) || os.homedir());
}

/**
 * The conversation DB for a local agy watch under exactly its platform's data root, or ''.
 * When the watch's transcript path names an AGY data root it must be that same root (same home);
 * a transcript under another root binds nothing (never a cross-root read).
 */
function agyConversationDbPath(conversationId, platform, homeDir, transcriptPath = '') {
  const conv = String(conversationId || '').trim();
  if (!CONVERSATION_ID_RE.test(conv)) return '';
  const rootName = AGY_ROOT_DIR_FOR_PLATFORM[platform];
  if (!rootName) return '';
  const rootDir = path.join(agyProviderHome(homeDir), '.gemini', rootName);
  const transcript = typeof transcriptPath === 'string' ? transcriptPath.trim() : '';
  if (transcript) {
    const { agyDataRootFromPath } = require('../agy_frontend');
    const parsed = agyDataRootFromPath(transcript);
    if (parsed.rootKind) {
      if (path.resolve(parsed.rootDir) !== path.resolve(rootDir)) return '';
      if (parsed.conversationId && parsed.conversationId !== conv) return '';
    }
  }
  const file = path.join(rootDir, 'conversations', `${conv}.db`);
  try {
    if (fs.statSync(file).isFile()) return file;
  } catch { /* not in this root */ }
  return '';
}

function statMtimeMs(file) {
  try {
    const st = fs.statSync(file);
    return { mtimeMs: st.mtimeMs || 0, size: st.size || 0 };
  } catch {
    return null;
  }
}

/**
 * ONE bounded read of the newest gen_metadata row of a conversation DB. With any sidecar present
 * (a WAL of any size, an -shm) the connection is `-readonly` on `file:…?mode=ro&readonly_shm=1` (sqlite
 * merges the WAL itself and cannot create or write the -shm — the same target the step-status tracker,
 * lib/antigravity_db_status.js, opens); only a sidecar-less quiescent main file is read with
 * `immutable=1`, and a -wal without a -shm is not read at all (null). A row over MAX_ROW_BYTES is
 * not fetched. Resolves to { record_kind: 'agy-context-window', estimated_tokens_used?, max_context_tokens?, mtime_ms } or null.
 * Never rejects.
 */
function readAgyContextWindow(dbPath, options = {}) {
  const file = String(dbPath || '');
  const run = typeof options.execFile === 'function' ? options.execFile : execFile;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : READ_TIMEOUT_MS;
  const maxRowBytes = Number.isFinite(options.maxRowBytes) && options.maxRowBytes > 0 ? options.maxRowBytes : MAX_ROW_BYTES;
  const main = file ? statMtimeMs(file) : null;
  if (!main) return Promise.resolve(null);
  const wal = statMtimeMs(`${file}-wal`);
  // Any sidecar (even a 0-byte -wal or an -shm) → `file:…?mode=ro&readonly_shm=1` under -readonly (it
  // cannot create or write the -shm); immutable only for a sidecar-less DB (lib/agy_background_tasks.js,
  // lib/agy_db_sidecars.js). A -wal without a -shm is not opened: null, this turn end reads nothing (W48).
  let target;
  try { target = require('../agy_background_tasks').sqliteReadTarget(file); } catch { return Promise.resolve(null); }
  const mtimeMs = Math.max(main.mtimeMs, wal ? wal.mtimeMs : 0);
  const sql = 'SELECT hex(data) AS data FROM gen_metadata'
    + ` WHERE idx = (SELECT max(idx) FROM gen_metadata) AND length(data) <= ${Math.floor(maxRowBytes)} LIMIT 1;`;
  return new Promise((resolve) => {
    try {
      run(SQLITE_BIN, ['-readonly', '-json', target, sql],
        { timeout: timeoutMs, maxBuffer: 2 * maxRowBytes + 4096, encoding: 'utf8' },
        (err, stdout) => {
          if (err) return resolve(null);
          try {
            const text = String(stdout || '').trim();
            const rows = text ? JSON.parse(text) : [];
            const hex = Array.isArray(rows) && rows[0] ? rows[0].data : null;
            if (typeof hex !== 'string' || !hex) return resolve(null);
            const decoded = decodeAgyContextWindow(Buffer.from(hex, 'hex'));
            if (!decoded) return resolve(null);
            return resolve({ record_kind: 'agy-context-window', ...decoded, mtime_ms: mtimeMs });
          } catch {
            return resolve(null);
          }
        });
    } catch {
      resolve(null);
    }
  });
}

/* ------------------------------------------------------------------ the live-feed adapter */

/**
 * The transcript's latest USER_INPUT must be this ring turn's primary prompt (the tail adapter
 * states it from the same row): counts are never served for another turn. A ring without a primary
 * prompt yet has nothing to contradict the transcript's own latest turn.
 */
function agyTurnTokensMatchRing(tokens, snap) {
  if (!tokens) return false;
  const events = snap && Array.isArray(snap.events) ? snap.events : [];
  const prompt = events.filter((ev) => ev && ev.kind === 'prompt' && !ev.agent_id).at(-1);
  if (!prompt || typeof prompt.text !== 'string') return true;
  const { clamp, stripUserRequestXml, CAPS } = require('../live_turn_normalizer');
  return prompt.text === clamp(stripUserRequestXml(tokens.user_content || ''), CAPS.promptText);
}

function agyUsageEnvFlagEnabled() {
  return !/^(0|false|no|off)$/i.test(String(process.env[USAGE_FLAG_ENV] || '').trim());
}

function isAgyWatch(wt) {
  return AGY_PLATFORMS.includes(platformIdForWatch(wt));
}

/** The local conversation key; an SSH watch has none (no usage read). */
function agyLocalConversationKey(wt) {
  if (!isAgyWatch(wt) || wt.source === 'ssh') return '';
  const conv = String(wt.session_id || wt.conversation_id || '').trim();
  return CONVERSATION_ID_RE.test(conv) ? conv : '';
}

function agyConversationKey(wt) {
  return agyLocalConversationKey(wt);
}

/**
 * The live-feed tail adapter (server.js liveFeedTailAdapters) for agy-cli, agy-app, agy-plugin and
 * agy-ide (each bound to its own data root):
 *   - effort from the watch's own model id (lib/agy_app_model.js) — a fallback for a task whose hook
 *     meta has not stated one yet; recorded only when it changes (no I/O);
 *   - the context meter from the bound local conversation DB, one read per turn end.
 * Off switch for the DB read: ORCHESTRA_LIVEFEED_AGY_USAGE=0.
 */
function createAgyUsageAdapter(options = {}) {
  const ring = options.ring || null;
  const readContext = typeof options.readContext === 'function'
    ? options.readContext
    : (dbPath) => readAgyContextWindow(dbPath);
  const readTurnTokens = typeof options.readTurnTokens === 'function'
    ? options.readTurnTokens
    : (dbPath, conv) => readAgyTurnTokens(dbPath, conv);
  // agy-ide: its transcript states no counts; the same turn's own DB steps do (see the header).
  const readIdeTurnTokens = typeof options.readIdeTurnTokens === 'function'
    ? options.readIdeTurnTokens
    : (dbPath, conv) => readAgyIdeDbTurnTokens(dbPath, conv);
  const enabledOpt = options.enabled;
  const usageEnabled = () => typeof enabledOpt === 'boolean' ? enabledOpt : agyUsageEnvFlagEnabled();
  const modelEffortByTask = new Map(); // taskId → the watch-model effort last recorded (LRU)
  const maxTasks = Number.isInteger(options.maxTasks) && options.maxTasks > 0 ? options.maxTasks : 100;
  const active = new Map();
  const reads = new WeakMap();
  const reader = createTurnEndReader({
    ring,
    delayMs: Number.isFinite(options.delayMs) && options.delayMs >= 0 ? options.delayMs : AGY_READ_DELAY_MS,
    maxTasks,
    enabled: usageEnabled,
    keyFor: wt => agyConversationKey(wt),
    read: async (conv, wt) => {
      const context = reads.get(wt);
      if (!context || active.get(context.taskId) !== context.state) return null;
      const entry = ring.ensure(context.taskId);
      const turnId = ring.snapshot(context.taskId, null).turn_id;
      let reading;
      let tokens = null;
      const dbPath = agyConversationDbPath(conv, platformIdForWatch(wt), options.homeDir, wt.transcript_path);
      if (!dbPath) return null;
      reading = await readContext(dbPath);
      try {
        tokens = await readTurnTokens(dbPath, conv);
      } catch {
        tokens = null;
      }
      if (!tokens && platformIdForWatch(wt) === 'agy-ide') {
        try {
          tokens = await readIdeTurnTokens(dbPath, conv);
        } catch {
          tokens = null;
        }
      }
      if (!agyTurnTokensMatchRing(tokens, ring.snapshot(context.taskId, null))) tokens = null;
      if (!usageEnabled() || active.get(context.taskId) !== context.state || ring.ensure(context.taskId) !== entry
        || ring.snapshot(context.taskId, null).turn_id !== turnId) return null;
      if (!reading && !tokens) return null;
      const stats = statsFor(wt, [reading, tokens].filter(Boolean), { reader: 'agy' });
      return stats && stats.usage ? { usage: stats.usage } : null;
    },
  });

  function recordModelEffort(taskId, wt) {
    const effort = effortFromAgyModel(wt && wt.model);
    if (!effort || !ring) return;
    const key = `${taskId}`;
    const stamp = `${bindingKeyForWatch(wt)}|${wt.model}`;
    if (modelEffortByTask.get(key) === stamp) return;
    if (recordTaskStats(ring, key, wt, { effort, model: wt.model })) {
      modelEffortByTask.delete(key);
      modelEffortByTask.set(key, stamp);
      while (modelEffortByTask.size > maxTasks) modelEffortByTask.delete(modelEffortByTask.keys().next().value);
    }
  }

  function pump(taskId, wt, nowMs) {
    try {
      const id = String(taskId || '');
      if (!isAgyWatch(wt)) {
        active.delete(id);
        return undefined;
      }
      recordModelEffort(id, wt);
      if (!agyConversationKey(wt)) {
        active.delete(id);
        return undefined;
      }
      const copy = { ...wt };
      const binding = `${bindingKeyForWatch(copy)}|${agyConversationKey(copy)}`;
      let state = active.get(id);
      if (!state || state.binding !== binding) state = { binding };
      active.delete(id);
      active.set(id, state);
      while (active.size > maxTasks) active.delete(active.keys().next().value);
      reads.set(copy, { taskId: id, state });
      return reader.pump(id, copy, nowMs);
    } catch {
      return undefined;
    }
  }

  return { pump, readsFor: reader.readsFor };
}

// Local sign-in quota is a private per-buildApp contribution. It is separate
// from conversation context and from the app/SSH credential sources.
let cliAccountReader = null;
function installAgyCliAccountLimitsReader(reader = null) {
  if (reader !== null && (!reader || typeof reader.read !== 'function'
    || typeof reader.isCurrent !== 'function' || typeof reader.close !== 'function')) throw Error('AGY CLI quota reader required');
  cliAccountReader?.reader.close();
  const entry = reader ? { reader, owner: Object.freeze({}) } : null;
  cliAccountReader = entry;
  return { owner: entry?.owner || null, close() {
    if (cliAccountReader === entry) cliAccountReader = null;
    reader?.close();
  } };
}
function agyCliAccountStats(facts, nowMs = Date.now()) {
  if (!facts || facts.source !== 'agy-cli-native-account-quota' || facts.historical !== true
    || facts.execution_account_verified !== false || facts.quota_scope !== 'current-local-native-sign-in') return null;
  const financial = require('../agy_cli_native_account_limits').projectAgyCliSignInCredits(facts);
  return { usage: { source: facts.source, ...(financial ? { financial } : {}), limits: (facts.limits || []).filter(limit => limit.disabled !== true && ['weekly', '5h'].includes(limit.window)
    && limit.remaining_fraction != null && Date.parse(limit.resets_at) > nowMs).map(limit => ({ ...limit,
    source: facts.source, quota_scope: facts.quota_scope, native_window: limit.window, observed_at: facts.observed_at,
    source_epoch: facts.source_epoch, native_response_sha256: facts.native_response_sha256,
    credential_owner_sha256: facts.credential_owner_sha256, native_version: facts.native_version,
    historical: true, execution_account_verified: false })) } };
}
registerStatsReader(['agy-cli'], Object.freeze({ name: 'agy-cli-account', forWatch(watch, ctx) {
  const entry = cliAccountReader;
  if (!entry || ctx?.agyCliAccountLimitsOwner !== entry.owner) return null;
  const read = () => { const facts = entry.reader.read(watch);
    if (entry.reader.switchedOff?.(watch))
      return { usage: { account_limits_off: { source: 'agy-cli-native-account-quota', reason: ACCOUNT_LIMITS_OFF_REASON } } };
    if (entry !== cliAccountReader) return null;
    const current = facts && entry.reader.isCurrent(facts, watch) ? facts : null;
    const stats = current ? agyCliAccountStats(current, ctx?.nowMs) : null;
    const reasons = entry.reader.unavailable?.(watch, current, !!stats?.usage.limits.length);
    if (!reasons?.length) return stats;
    return { usage: { ...stats?.usage, account_limits_unavailable: { source: 'agy-cli-native-account-quota', reasons } } }; };
  return typeof entry.reader.withGuardContext === 'function' ? entry.reader.withGuardContext(read) : read();
} }));

const agyStatsReader = Object.freeze({
  name: 'agy',
  fromRecords: (records) => agyStatsFromRecords(records),
});

registerStatsReader(AGY_PLATFORMS, agyStatsReader);

module.exports = {
  installAgyCliAccountLimitsReader,
  agyCliAccountStats,
  AGY_PLATFORMS,
  AGY_ROOT_DIR_FOR_PLATFORM,
  AGY_READ_DELAY_MS,
  MAX_ROW_BYTES,
  effortFromAgyModel,
  protoFields,
  subMessages,
  decodeAgyContextWindow,
  agyStatsFromContextWindow,
  agyStatsFromRecords,
  agyConversationDbPath,
  agyLocalConversationKey,
  agyConversationKey,
  readAgyContextWindow,
  agyTurnTokensFromTranscriptText,
  agyLatestTurnPlannerSteps,
  decodeAgyStepModelUsage,
  agyTranscriptPathsForDb,
  readAgyTurnTokens,
  readAgyIdeDbTurnTokens,
  agyUsageFromTurnTokens,
  agyTurnTokensMatchRing,
  createAgyUsageAdapter,
  agyStatsReader,
};
