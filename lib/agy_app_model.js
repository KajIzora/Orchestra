'use strict';

/**
 * agy-app conversation model discovery from disk (E-lite L2).
 *
 * The Antigravity desktop app records the model of each generation in the conversation SQLite DB
 * `gen_metadata` table (`~/.gemini/antigravity/conversations/<conversationId>.db`). Unlike agy-cli
 * — which stamps modelName on EVERY hook packet — the app's hook packets carry NO modelName (app
 * v2.2.1, docs/SignalSessionRunbook/livefeed-map.md §agy-app meta note), so the live-feed header
 * model is otherwise absent. This reader recovers it from disk, mirroring grok's summary.json
 * `current_model_id` read (lib/grok_session_tracker.js readGrokSummary).
 *
 * On-disk shape (measured 2026-07-18 across 435 real on-disk app DBs): the model rides protobuf
 * field #28 (wire type 2 = length-delimited) inside a gen_metadata `data` blob. The bytes
 *   E2 01 <len> <len ascii bytes>
 * frame it: the tag 0xE2 0x01 is the varint 226 = (28 << 3) | 2, i.e. field 28, wire type 2; the
 * next byte is a single-byte varint length (model ids are < 128 bytes). Observed framing is
 * identical for every value seen — `... 40 01 [E2 01 14] gemini-3-flash-agent [F2 01 21] ...` —
 * and exactly ONE gen_metadata row per conversation carries a model. Observed values:
 * `gemini-3-flash-agent`, `gemini-3.5-flash-low`.
 *
 * PRECISION: gen_metadata's idx-0 blob also embeds the full system prompt (~224 KB of prose that
 * mentions model names in passing), so a naive "find any gemini-* string" would mis-hit. Anchoring
 * on the field-#28 tag AND a strict model-shape guard (lowercase [a-z0-9.-], contains a digit,
 * 6..40 chars) matched ONLY clean model ids across all 435 DBs (zero false positives).
 *
 * FAIL-OPEN: a locked / missing / unreadable DB, or a DB with no model row, yields '' — model
 * stays absent, exactly today's behavior (mirrors grok's `summary.model || ''`). Never throws.
 */

const { readAgyDbRowsWithImmutableFallback } = require('./antigravity_cli_tracker');

// gen_metadata protobuf field #28, wire type 2 (length-delimited): (28 << 3) | 2 = 226 = 0xE2 0x01.
const AGY_MODEL_FIELD_TAG = Buffer.from([0xe2, 0x01]);
const AGY_MODEL_SHAPE_RE = /^[a-z0-9.-]+$/;
const AGY_MODEL_MIN_LEN = 6;
const AGY_MODEL_MAX_LEN = 40;

/**
 * A candidate string looks like an agy-app model id: lowercase [a-z0-9.-], contains a digit, and
 * a plausible length. Deliberately strict so a field-#28 match on some other short string cannot
 * masquerade as a model.
 */
function looksLikeAgyModelId(s) {
  return (
    typeof s === 'string' &&
    s.length >= AGY_MODEL_MIN_LEN &&
    s.length <= AGY_MODEL_MAX_LEN &&
    AGY_MODEL_SHAPE_RE.test(s) &&
    /[0-9]/.test(s)
  );
}

// The committed App terminal reader has already bound these root records to
// the current user input. The final planner must state the model, and every
// other typed planner in this turn that states one must agree.
function modelFromAgyAppTerminalTurn(records, queryStep) {
  const final = records.at(-1);
  const planner = row => row.type === 'PLANNER_RESPONSE' && row.source === 'MODEL';
  if (!final || !Number.isSafeInteger(queryStep) || final.step_index <= queryStep
    || !planner(final) || final.status !== 'DONE' || !looksLikeAgyModelId(final.model)) return '';
  return records.some(row => row.step_index > queryStep && planner(row)
    && Object.hasOwn(row, 'model') && row.model !== final.model) ? '' : final.model;
}

/**
 * Extract the model id from a single gen_metadata `data` blob (Buffer). Pure — no I/O. Scans for
 * the field-#28 framing `E2 01 <len> <len ascii>` and returns the first length-prefixed value that
 * passes looksLikeAgyModelId, or '' when none is found.
 */
function extractAgyAppModelFromGenMetadataBlob(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return '';
  let pos = 0;
  while (pos < buf.length) {
    const j = buf.indexOf(AGY_MODEL_FIELD_TAG, pos);
    if (j < 0) break;
    const lenPos = j + AGY_MODEL_FIELD_TAG.length;
    if (lenPos < buf.length) {
      const len = buf[lenPos]; // single-byte varint length (< 0x80 covers every model id)
      if (len > 0 && len < 0x80 && lenPos + 1 + len <= buf.length) {
        const cand = buf.subarray(lenPos + 1, lenPos + 1 + len).toString('latin1');
        if (looksLikeAgyModelId(cand)) return cand;
      }
    }
    pos = j + AGY_MODEL_FIELD_TAG.length;
  }
  return '';
}

/**
 * Read the current model of an agy-app conversation from its DB on disk. Returns the model carried
 * by the highest-idx gen_metadata row (the latest generation wins, so a model change mid-conversation
 * is honored), or '' when the DB is unreadable / carries no model.
 *
 * The read funnels through readAgyDbRowsWithImmutableFallback (lib/antigravity_cli_tracker.js) — the
 * ONE documented agy conversation-DB open point — so it inherits the checkpoint-blindness handling
 * (plain `-readonly`, then `immutable=1` ONLY when the DB has no live -wal/-shm sidecar) and its
 * "never open a live sidecar-bearing DB immutable" invariant. maxBuffer is raised because a
 * gen_metadata blob (system prompt + config) can be ~224 KB, far past execFile's 1 MB default once
 * hex-encoded across a few rows.
 *
 * Intended for INFREQUENT, cached per-conversation use (cold discovery / once-per-watch enrichment)
 * — NOT the hot status-poll tick.
 */
async function readAgyAppConversationModel(dbPath, opts = {}) {
  if (!dbPath || typeof dbPath !== 'string') return '';
  const sql = 'SELECT idx, hex(data) AS data_hex FROM gen_metadata ORDER BY idx ASC;';
  let rows;
  try {
    rows = await readAgyDbRowsWithImmutableFallback(dbPath, sql, {
      timeoutMs: Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 4000,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return ''; // locked / live-sidecar / missing / read error — model stays absent
  }
  if (!Array.isArray(rows)) return '';
  let model = '';
  let bestIdx = -Infinity;
  for (const row of rows) {
    if (!row || typeof row.data_hex !== 'string' || !row.data_hex) continue;
    const idx = Number(row.idx);
    let buf;
    try {
      buf = Buffer.from(row.data_hex, 'hex');
    } catch {
      continue;
    }
    const m = extractAgyAppModelFromGenMetadataBlob(buf);
    if (m && Number.isFinite(idx) && idx >= bestIdx) {
      model = m;
      bestIdx = idx;
    }
  }
  return model;
}

/**
 * Per-conversation model cache over readAgyAppConversationModel (E-lite Lane M).
 *
 * readAgyAppConversationModel reads a ~224 KB gen_metadata blob, so the live serving seams (picker
 * enrichment, cold discovery) and the capture status-poll must NOT re-read it every tick (the L2
 * caveat: "cache per-conversation; NOT the hot status-poll tick"). The model is written early in a
 * turn and is STABLE for a conversation (L2 measured exactly one gen_metadata model row per
 * conversation across 435 DBs), so once a NON-EMPTY model is read for a dbPath it is cached and
 * reused for the process lifetime. An empty result is deliberately NOT cached — gen_metadata may not
 * be written yet very early in a turn — so a later call retries until the model appears, then pins it.
 * Never throws (inherits readAgyAppConversationModel's fail-open).
 */
const _agyAppModelCache = new Map(); // dbPath -> non-empty model id

async function cachedAgyAppConversationModel(dbPath, opts = {}) {
  if (!dbPath || typeof dbPath !== 'string') return '';
  const cached = _agyAppModelCache.get(dbPath);
  if (cached) return cached;
  const model = await readAgyAppConversationModel(dbPath, opts);
  if (model) _agyAppModelCache.set(dbPath, model);
  return model;
}

// Test-only: drop the process-lifetime cache so a fixture's model read is not shadowed by a prior one.
function _clearAgyAppModelCache() {
  _agyAppModelCache.clear();
}

module.exports = {
  AGY_MODEL_FIELD_TAG,
  AGY_MODEL_MIN_LEN,
  AGY_MODEL_MAX_LEN,
  extractAgyAppModelFromGenMetadataBlob,
  looksLikeAgyModelId,
  modelFromAgyAppTerminalTurn,
  readAgyAppConversationModel,
  cachedAgyAppConversationModel,
  _clearAgyAppModelCache,
};
