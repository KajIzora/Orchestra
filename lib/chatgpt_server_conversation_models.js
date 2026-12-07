'use strict';

// ChatGPT server conversations (desktop Chat and Work "In the cloud"): the app's own cached model catalog, read only,
// to name the model a turn states and the window that model's catalog entry states. ChatGPT.app (26.1016) caches its
// model picker catalogs in the same Chromium HTTP cache as the conversations (~/Library/Caches/Codex/Default/Cache/
// Cache_Data, simple-cache framing and file-name rule of lib/chatgpt_server_conversation_cache.js), one entry per mode:
//   Work (chatgpt-work-cloud)  GET https://chatgpt.com/backend-api/tpp/models/?iim=false&include_icons=false
//   Chat (chatgpt-chat)        GET https://chatgpt.com/backend-api/models?iim=false&include_icons=false&is_gizmo=false
// (keys read from the entries themselves, 26.1016.62342, 2026-10-24; both refetched by the app while the picker mounts).
//
// THE ENTRY (field names measured 2026-10-24; values are the account's model list, no conversation text):
//   models[]     { slug, title, max_tokens, thinking_efforts[] { thinking_effort (the token a turn states),
//                  full_label, short_label, … }, … }      e.g. gpt-6.1-sol-wm "GPT-6.1 Sol" 262144
//   categories[] { human_category_name, supported_models[] }   e.g. gpt-6-thinking -> "Thinking"
//   versions[]   { intelligence_presets[] { model_slug, thinking_effort, title, selected_display_title } } — the
//                composer pill's wording for a (model, effort) pair: Work gpt-6.1-sol-wm standard -> "Medium", extended ->
//                "High"; Chat gpt-6-thinking standard -> "Medium", extended -> "High", max -> "Extra High" (the owner read
//                "Medium" on the Work-cloud pill, GF-WC5, and "High" on the Chat pill, GF-CH-series).
//
// WHAT IS SERVED (joinModelCatalog; only for the turn's OWN stated model_slug and thinking_effort, read from the turn's
// own messages by lib/chatgpt_server_conversation_cache.js; nothing here guesses a mapping):
//   model_title       models[].title for that slug (the served model name; the slug stays as model_slug)
//   model_category    the category human name whose supported_models lists the slug (Chat "Thinking"), when one does
//   effort_label      the intelligence preset's selected_display_title for (slug, effort), when exactly one preset names
//                     that pair; no preset, no label (the token stays the served effort)
//   context_window_tokens  models[].max_tokens for that slug: the catalog's stated token limit for the model. Whether
//                     the app displays it as the context window is not established here (the facts say which source).
//   models_observed_ms / models_source  the catalog entry's own HTTP Date and which catalog it was.
// Ownership: the catalog is the signed-in account's (the app fetched it with that session); it names no conversation
// and no account id, so it is joined only by the turn's own slug, never used to state a model a turn did not state.
// A catalog older than MAX_AGE_MS, dated in the future, malformed, oversized, foreign-keyed or not HTTP 200 serves
// nothing; the turn's slug and token are then served as before.
//
// The facts the join uses travel with the conversation read they were joined to (catalogFacts: only the slugs that
// read's turns state), so a recording replays the same served values (lib/chatgpt_server_conversation_recording.js).

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { parseSimpleCacheEntry, selectTurnEnd, withChildFinals, withLiveVerdicts } = require('./chatgpt_server_conversation_cache');

const DEFAULT_DIR = path.join(os.homedir(), 'Library', 'Caches', 'Codex', 'Default', 'Cache', 'Cache_Data');
const SURFACE_CHAT = 'chatgpt-chat';
const SURFACE_WORK_CLOUD = 'chatgpt-work-cloud';
const CATALOGS = Object.freeze({
  [SURFACE_WORK_CLOUD]: Object.freeze({ source: 'chatgpt-work-model-catalog',
    url: 'https://chatgpt.com/backend-api/tpp/models/?iim=false&include_icons=false' }),
  [SURFACE_CHAT]: Object.freeze({ source: 'chatgpt-chat-model-catalog',
    url: 'https://chatgpt.com/backend-api/models?iim=false&include_icons=false&is_gizmo=false' }),
});
const SOURCES = new Set(Object.values(CATALOGS).map(catalog => catalog.source));
const MODEL_SOURCE = 'chatgpt-model-catalog-title';
const EFFORT_LABEL_SOURCE = 'chatgpt-model-catalog-intelligence-preset';
const CONTEXT_SOURCE = 'chatgpt-model-catalog-max-tokens';
const MAX_ENTRY_BYTES = 1024 * 1024;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_MODELS = 200;
const MAX_EFFORTS = 16;
const MAX_FACT_SLUGS = 4;
const MAX_LABEL = 80;
const MAX_TOKENS_LIMIT = 100 * 1000 * 1000;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const FUTURE_SKEW_MS = 60 * 1000;
const MEMO_MS = 5000;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const EFFORT = /^[a-z][a-z0-9_-]{0,31}$/;

const cacheKey = url => `1/0/_dk_https://chatgpt.com https://chatgpt.com ${url}`;
const fail = error => ({ ok: false, error });
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const label = value => (typeof value === 'string' && value.trim() && value.length <= MAX_LABEL && !/[\r\n\0<>]/.test(value) ? value.trim() : '');

/** The cache file name of one surface's catalog entry (the only file this module opens for it). */
function modelCatalogFile(surface) {
  const catalog = CATALOGS[surface];
  if (!catalog) return '';
  const digest = crypto.createHash('sha1').update(cacheKey(catalog.url)).digest();
  return `${digest.readBigUInt64LE(0).toString(16).padStart(16, '0')}_0`;
}

function decodeBody(entry) {
  const limit = { maxOutputLength: MAX_BODY_BYTES };
  if (entry.encoding === 'br') return zlib.brotliDecompressSync(entry.body, limit);
  if (entry.encoding === 'gzip') return zlib.gunzipSync(entry.body, limit);
  if (!entry.encoding || entry.encoding === 'identity') {
    if (entry.body.length > MAX_BODY_BYTES) throw new Error('oversized body');
    return entry.body;
  }
  throw new Error('unsupported encoding');
}

/**
 * Decode one surface's catalog entry (pure but for the buffer): `{ ok, error, catalog }` with catalog
 * { surface, source, observed_ms, models: Map slug -> { title, max_tokens, category, efforts: Map token -> labels } }.
 * A malformed present field of a model drops that model, never the whole catalog; a body that is not a catalog fails.
 */
function decodeModelCatalogEntry(buffer, surface) {
  const catalog = CATALOGS[surface];
  if (!catalog) return fail('model_catalog_surface_excluded');
  if (!Buffer.isBuffer(buffer)) return fail('model_catalog_malformed');
  if (buffer.length > MAX_ENTRY_BYTES) return fail('model_catalog_oversized');
  const entry = parseSimpleCacheEntry(buffer, cacheKey(catalog.url));
  if (!entry.ok) return fail(entry.error === 'conversation_cache_foreign' ? 'model_catalog_foreign_key' : 'model_catalog_malformed');
  if (entry.status !== 200) return fail('model_catalog_not_ok');
  if (!(entry.date_ms > 0)) return fail('model_catalog_date_missing');
  let json;
  try { json = JSON.parse(decodeBody(entry).toString('utf8')); } catch { return fail('model_catalog_malformed'); }
  if (!object(json) || !Array.isArray(json.models)) return fail('model_catalog_malformed');
  const models = new Map();
  for (const raw of json.models.slice(0, MAX_MODELS)) {
    if (!object(raw) || typeof raw.slug !== 'string' || !SLUG.test(raw.slug) || models.has(raw.slug)) continue;
    const title = label(raw.title);
    if (!title) continue;
    const efforts = new Map();
    for (const effort of (Array.isArray(raw.thinking_efforts) ? raw.thinking_efforts : []).slice(0, MAX_EFFORTS)) {
      if (!object(effort) || typeof effort.thinking_effort !== 'string' || !EFFORT.test(effort.thinking_effort)) continue;
      efforts.set(effort.thinking_effort, { full_label: label(effort.full_label), short_label: label(effort.short_label), preset_title: '' });
    }
    const maxTokens = Number.isSafeInteger(raw.max_tokens) && raw.max_tokens > 0 && raw.max_tokens <= MAX_TOKENS_LIMIT ? raw.max_tokens : 0;
    models.set(raw.slug, { title, max_tokens: maxTokens, category: '', efforts });
  }
  // A category names the model only when exactly one category lists it.
  const categories = new Map();
  for (const raw of (Array.isArray(json.categories) ? json.categories : []).slice(0, MAX_MODELS)) {
    const name = object(raw) ? label(raw.human_category_name) : '';
    for (const slug of name && Array.isArray(raw.supported_models) ? raw.supported_models.slice(0, MAX_MODELS) : []) {
      if (typeof slug === 'string' && models.has(slug)) categories.set(slug, categories.has(slug) && categories.get(slug) !== name ? null : name);
    }
  }
  for (const [slug, name] of categories) if (name) models.get(slug).category = name;
  // The pill wording: one intelligence preset per (model, effort) pair, or none.
  const presets = new Map();
  for (const version of (Array.isArray(json.versions) ? json.versions : []).slice(0, MAX_MODELS)) {
    for (const preset of object(version) && Array.isArray(version.intelligence_presets) ? version.intelligence_presets.slice(0, MAX_MODELS) : []) {
      if (!object(preset) || typeof preset.model_slug !== 'string' || typeof preset.thinking_effort !== 'string') continue;
      const name = label(preset.selected_display_title) || label(preset.title);
      if (!name || !models.has(preset.model_slug)) continue;
      const key = `${preset.model_slug}\n${preset.thinking_effort}`;
      presets.set(key, presets.has(key) && presets.get(key) !== name ? null : name);
    }
  }
  for (const [key, name] of presets) {
    const [slug, effort] = key.split('\n');
    const known = models.get(slug)?.efforts.get(effort);
    if (name && known) known.preset_title = name;
  }
  return { ok: true, error: '', catalog: { surface, source: catalog.source, observed_ms: entry.date_ms, models } };
}

/**
 * The catalog facts one conversation read needs (pure): the entries of the slugs its turns state, bounded, in the
 * recorded shape { available, error, source, observed_ms, entries: [{ slug, title, max_tokens, category, efforts:
 * [{ token, full_label, short_label, preset_title }] }] }. A missing/failed catalog or a stale one gives available false.
 */
function catalogFacts(read, slugs, nowMs) {
  if (!read?.catalog) return { available: false, error: read?.error || 'model_catalog_unavailable' };
  const catalog = read.catalog;
  if (!(catalog.observed_ms > 0) || catalog.observed_ms > nowMs + FUTURE_SKEW_MS) return { available: false, error: 'model_catalog_from_future' };
  if (nowMs - catalog.observed_ms > MAX_AGE_MS) return { available: false, error: 'model_catalog_stale' };
  const entries = [];
  for (const slug of [...new Set(slugs)].filter(value => typeof value === 'string' && catalog.models.has(value)).slice(0, MAX_FACT_SLUGS)) {
    const model = catalog.models.get(slug);
    entries.push({ slug, title: model.title, max_tokens: model.max_tokens, category: model.category,
      efforts: [...model.efforts].map(([token, labels]) => ({ token, ...labels })) });
  }
  return { available: true, error: '', source: catalog.source, observed_ms: catalog.observed_ms, entries };
}

/**
 * Join one selected turn-end value (lib/chatgpt_server_conversation_cache.js selectTurnEnd) with the catalog facts its
 * read carried (pure). Adds model_title / model_category / effort_label / context_window_tokens / models_source /
 * models_observed_ms only for the value's own slug and token; returns the value unchanged otherwise (also for null).
 */
function joinModelCatalog(value, facts) {
  if (!value || !facts || facts.available !== true || !SOURCES.has(facts.source) || !value.model) return value;
  const entry = (Array.isArray(facts.entries) ? facts.entries : []).find(item => item?.slug === value.model);
  if (!entry || !label(entry.title)) return value;
  const out = { ...value, model_title: entry.title, models_source: facts.source, models_observed_ms: facts.observed_ms };
  if (label(entry.category) && entry.category !== entry.title) out.model_category = entry.category;
  const effort = value.effort ? (entry.efforts || []).find(item => item?.token === value.effort) : null;
  if (effort && label(effort.preset_title)) out.effort_label = effort.preset_title;
  if (Number.isSafeInteger(entry.max_tokens) && entry.max_tokens > 0) out.context_window_tokens = entry.max_tokens;
  return out;
}

/**
 * The served turn-end value: the selection for the binding joined with the catalog facts of the read and, for its
 * Work-cloud children, the final responses their own cached turns entries admit (lib/chatgpt_server_conversation_cache.js
 * withChildFinals; `childTurns` maps agentThreadId -> that child's last decoded read) (pure).
 */
// `live` ({ on, verdicts }: the Work-cloud status fetch and the tracker's verdicts) marks the children whose verdict holds
// the row (lib/chatgpt_server_conversation_cache.js withLiveVerdicts).
function servedTurnEnd(conversation, binding, facts, childTurns = null, live = null) {
  return withLiveVerdicts(withChildFinals(joinModelCatalog(selectTurnEnd(conversation, binding).value, facts), childTurns), live);
}

/** The slugs a decoded conversation's turns state (what catalogFacts keeps). */
const conversationSlugs = conversation => (conversation?.turns || []).map(turn => turn?.model).filter(Boolean);

/**
 * The live reader: `read(surface)` -> Promise<{ status, catalog }> (never rejects). One bounded asynchronous read of that
 * surface's catalog entry at most once per memoMs, decoded only when the file changed.
 */
function createChatGptModelCatalogReader(options = {}) {
  const dir = options.dir || DEFAULT_DIR;
  const now = options.now || Date.now;
  const memoMs = options.memoMs ?? MEMO_MS;
  const fsp = options.fs || fs.promises;
  const memo = new Map();

  async function load(surface, previous) {
    let handle;
    try {
      handle = await fsp.open(path.join(dir, modelCatalogFile(surface)), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const stat = await handle.stat();
      if (!stat.isFile()) return { status: { available: false, error: 'model_catalog_unreadable' }, catalog: null, key: '' };
      if (stat.size > MAX_ENTRY_BYTES) return { status: { available: false, error: 'model_catalog_oversized' }, catalog: null, key: '' };
      const key = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
      if (previous?.catalog && previous.key === key) return { ...previous };
      const buffer = Buffer.alloc(stat.size);
      const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
      const decoded = decodeModelCatalogEntry(buffer.subarray(0, bytesRead), surface);
      return { status: { available: decoded.ok, error: decoded.error || '' }, catalog: decoded.ok ? decoded.catalog : null, key: decoded.ok ? key : '' };
    } catch (error) {
      return { status: { available: false, error: error?.code === 'ENOENT' ? 'model_catalog_missing' : 'model_catalog_unreadable' }, catalog: null, key: '' };
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  async function read(surface) {
    if (!CATALOGS[surface]) return { status: { available: false, error: 'model_catalog_surface_excluded' }, catalog: null };
    const previous = memo.get(surface);
    const t = now();
    if (previous && t >= previous.at && t - previous.at < memoMs) return { status: previous.status, catalog: previous.catalog };
    const out = await load(surface, previous);
    memo.set(surface, { ...out, at: t });
    return { status: out.status, catalog: out.catalog };
  }

  return { read, file: surface => path.join(dir, modelCatalogFile(surface)) };
}

module.exports = { createChatGptModelCatalogReader, decodeModelCatalogEntry, modelCatalogFile, catalogFacts, joinModelCatalog,
  servedTurnEnd, conversationSlugs, CATALOGS, MODEL_SOURCE, EFFORT_LABEL_SOURCE, CONTEXT_SOURCE, MAX_AGE_MS, MAX_ENTRY_BYTES };
