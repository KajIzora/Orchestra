'use strict';

// ChatGPT server conversations (desktop Chat and Work "In the cloud"): the live adapter. It tails the
// ChatGPT app's t0 log (lib/chatgpt_server_conversation_log.js) and reads the app's thread catalog
// (lib/chatgpt_server_conversation_catalog.js), plus the project names and resume-token turns of the
// app's state file (lib/chatgpt_server_conversation_projects.js), and feeds them to the pure core
// (lib/chatgpt_server_conversation_core.js), which decides every state. Reads are shared and
// single-flight: one log read plus one catalog read per MIN_INTERVAL_MS, whatever the number of
// watches. There is no screen read and no write anywhere, and two kinds of network call, both asked of chatgpt.com only
// through readers the caller gives and both behind the Settings tab's ChatGPT box: the live child end below (a Work-cloud
// sub-agent's own last turn, once its parent's turn has ended) and the live follow-up read below (a Chat conversation whose
// saved copy predates the turn that just ended). `onObservation` (tests, capture) sees each fed input.
//
// Turn-end values (prompt, final text, notes, tools, model, effort, a card, a widget, children): once the core reads
// the bound conversation's current turn as Done, Cancelled or Needs input, the tracker asks the conversation-cache reader
// (lib/chatgpt_server_conversation_cache.js) to re-read that conversation's own HTTP-cache entry, in the
// background and never awaited, so the lifecycle decision is never delayed; the values the reader admits
// for that exact turn ride the next snapshot (the prompt) and `turnEnd()` (the live feed,
// lib/chatgpt_server_conversation_feed.js). Each changed cache read is an observation (`turn_end`) that a
// recording replays, and a core input (ingestConversation): on 26.1016.62342 a Chat turn's own explicit refetch can
// be a client-choice card (Needs input) or a Stop that wrote no catalog row (Cancelled), and only the entry that
// refetch wrote tells them from a finish (lib/chatgpt_server_conversation_core.js). While such a decision waits, the
// core's evaluation asks for the read (`read_wanted`) and the tracker re-reads the entry the same way, at most once per
// WANTED_READ_MS (the entry is cheap to stat and decoded only when it changed) instead of the reader's 5 s interval, so a
// read taken a moment before the app rewrote the entry is not the decision's last word for 5 s. Since GF-WC7 a Work-cloud
// completion waits on that read too (a card, a Stop whose refetch counts grew), so every recorded read now says whether
// the core asked for it (`wanted`): a replay waits on Work-cloud reads only for a recording whose reads carry it.
//
// Model catalog (lib/chatgpt_server_conversation_models.js): each changed read is joined with the app's own cached model
// catalog of the conversation's mode, for the slugs its turns state only; those catalog facts ride the recorded read
// (`models`) so a replay joins the same served model title, effort label and context window.
//
// Child final responses (Work cloud, 26.1016.62342 GF-WC13 probe): once the served turn's values name a completed sub-agent,
// the tracker asks the same reader for that child's cached flora subagent turns entry (lib/chatgpt_server_conversation_cache.js
// refreshChild: only that conversation's file for that agentThreadId, MIN_REFRESH_MS per child, stat-only while unchanged), in
// the background and never awaited, on each snapshot until the child's final response is admitted for the served turn, then no
// more. The entry exists only after the owner opened the child in the app's Subagents panel, so an unopened child costs one
// failed open per MIN_REFRESH_MS and serves nothing. Each changed read is an observation (`subagent_turns`) that a recording
// replays, and the value turnEnd() serves carries each admitted final on its child (selectChildFinal, withChildFinals).
//
// LIVE CHILD END (Work cloud only, 2026-11-29, 26.1120.50957; Kaj's go the same day). A sub-agent that outlives its parent's
// turn has no completed record anywhere on this Mac (THE HOLD below). When a live reader is given (`subagentTurnsLive`,
// lib/chatgpt_subagent_turns_live.js: the app's own request for that child's last turn, with the login on disk; off unless
// switched on, Kaj 2026-11-29 "Opt in"), the tracker asks it for exactly such a sub-agent: one the served turn's own records
// show started and not completed, only once the parent's turn has ended (Done or Cancelled), never for Chat, never while the
// turn runs or waits on a card, never for a child the entry already states completed. It asks in the background on each
// snapshot and the reader keeps the budget; the asking stops by itself when the binding serves a newer turn or the watch
// ends, because only the served turn's children are asked for. A read the reader calls an end is kept and recorded as the
// same decoded `subagent_turns` observation a cached child read is, so a recording holds no credential, no header and no
// request, and replays with no network; the selection then gives that child its completion time (and its final response, or
// `interrupted` for a child its parent stopped) and its lane reads Done or Cancelled (lib/chatgpt_server_conversation_feed.js).
// Each change of a child's live verdict is recorded too (`subagent_live`: verdict and reason only), and, once per watched
// Work-cloud conversation before its turn can end, whether the fetch is switched on (`subagent_fetch`), so a replay holds
// and releases the row exactly as the live board did.
//
// THE HOLD WHILE THE STATUS FETCH ANSWERS (Kaj, 2026-11-29, "Yes hold working"; docs/MAINTENANCE.md hold-v2: "A platform that
// later gains a native source moves to the tracked rule"). Per child of the served turn with a started record and no
// completed record, once the parent's turn has ended, the tracker keeps a verdict built only from what the live reader
// answered:
//   pending      the reader is switched on and has not answered for the child yet (no verdict: the row never reads Done
//                between the parent's end and the first answer; a request answers or fails within REQUEST_MS, and a child
//                first asked inside a rate-limit back-off is answered `rate_backoff` at once);
//   running      its last answer read the child's own turn as running ('inProgress');
//   ended        its answer was an end (the lane ends from the kept read);
//   unavailable  the reader stopped answering for it: switched off, no login or a refused one, given up (6 hours after the
//                parent's end), an id it does not take, a first answer that is neither running nor an end, or
//                HOLD_FAILURES answers in a row that are neither (a failed request, a rate limit, a server error, any other
//                body) after a running one. Unavailable is final for that child in that turn: a later running answer does
//                not hold the row again (no Done then Working flicker); a later end still ends its lane.
// The row is Working (reason `child_in_flight`) while the parent's turn has ended and any such child is pending or running;
// otherwise it follows the parent's own turn (Done or Cancelled at the core's ordinary rule), with each child that is not
// ended served as its own lane with state Unknown ("state unavailable"), never Done because time passed. So with the fetch
// off, without a login, failing or given up, the row is exactly today's: Done at the parent's end. The release is a rule on
// what was read, never a timer on the row; how late Done can be after the child's own end is bounded by the asking cadence
// (every RUNNING_INTERVAL_MS of lib/chatgpt_subagent_turns_live.js, 15 s, while the child's last answer was running; after an
// answer that was not running, MIN_INTERVAL_MS, SLOW_INTERVAL_MS from SLOW_AFTER_MS after the parent's end, or the reader's
// rate-limit back-off, so Done can then come that much later). While
// held, the parent turn's own values (prompt, notes, tools, reply, lanes) are served (the snapshot's
// `native_held_parent_state`, lib/chatgpt_server_conversation_feed.js servedState). With the fetch on, a parent turn the
// core reads as ended before any read of the conversation's entry since
// this tracker started (a restart while held; the core's read wait ran out) is held too (reason `turn_end_unread`) until
// that first read, whatever it says; a Done served before the turn's records named the child (an earlier read of the
// entry, then a later one naming it) is reopened by the watch applier when the hold starts, only when that Done was served
// before the turn's own value was read (lib/chatgpt_server_conversation_watch.js). Only the served turn's children are held:
// a child of an earlier turn still running when a later turn ends does not hold that later turn.
//
// LIVE FOLLOW-UP READ (Chat only, 2026-11-30, 26.1120.50957; Kaj the same day: "Yes: add the Chat follow-up request, one GET
// per finished follow-up with the conversation id only, behind the ChatGPT opt-in box"). When a follow-up turn of a Chat
// conversation ends, the app does not reload the conversation, so the saved copy the cache reader reads still ends at an
// earlier turn and the turn's values are missing until the app reloads it by itself (the known limit of 2026-11-29, which
// now holds only with the box off, or when the read below fails). When a live reader is given (`conversationLive`,
// lib/chatgpt_conversation_live.js: one GET of the conversation with the login on disk; off unless the box is ticked), the
// tracker asks it for exactly such a turn (liveTurnEndAsk): a Chat conversation whose current turn has ended (Done or
// Cancelled), whose values no read admits, and whose last saved copy decoded, holds an earlier turn and was fetched before
// this turn began (the stale copy; a missing or unreadable entry is not it), and only a turn this tracker itself evaluated
// as Working (seen in flight in this process, by a snapshot or the link). A turn restored as finished from a saved watch
// (after an Orchestra restart, while every Done task is still polled) is never asked, however stale its saved copy and
// however old the turn, so a restart re-sends nothing; a turn in flight at the restart is seen running again and is read at
// its end. A rule on what was observed, no timer. Not asked either, and then shown as with the box off: a turn read as
// Done with no Working in between (a re-armed turn, such as the second Done of the disclosed early-Done case after a Stop,
// or a follow-up that both started and ended between two of this tracker's reads). It asks right after the cache reader's own
// re-read of that ended turn has answered (refreshTurnEnd), so a copy the app did write at the turn's end is always read
// first and then nothing is asked; never while the turn runs or waits on a card, never for Work cloud. The reader keeps the
// budget, per ended turn as this tracker reads it (its turn id): one request and at most one more after an answer that does
// not hold the turn, no sooner than 30 s later (and after any back-off); nothing after that. An answer is fed only when the selection admits it for the conversation's current turn
// at the moment it arrives (that turn may have moved on, or a saved copy may have been admitted meanwhile), and then exactly
// like a changed cache read: it becomes the read the selection serves from, it is joined with the model catalog, the core
// ingests it, and it is recorded as the same decoded `turn_end` observation with `source: 'live'`, so a recording holds no
// credential, no header and no request, and replays with no network. Each answer, admitted or not, is also reported as a
// value-free `turn_end_live` observation (attempt, admitted, error code, the selection's refusal), which recordings do not
// keep.

const { createChatGptServerCore, SURFACE_CHAT, SURFACE_WORK_CLOUD } = require('./chatgpt_server_conversation_core');
const { createChatGptServerLogTailer } = require('./chatgpt_server_conversation_log');
const { createChatGptCatalogReader } = require('./chatgpt_server_conversation_catalog');
const { createChatGptProjectReader } = require('./chatgpt_server_conversation_projects');
const { createChatGptConversationCacheReader, turnEndBinding, selectTurnEnd, LIVE_HOLD_VERDICTS, TURN_END_LIVE_SOURCE }
  = require('./chatgpt_server_conversation_cache');
const { createChatGptModelCatalogReader, catalogFacts, conversationSlugs, servedTurnEnd } = require('./chatgpt_server_conversation_models');

const PROVIDER = 'chatgpt_desktop';
const SURFACES = new Set([SURFACE_CHAT, SURFACE_WORK_CLOUD]);
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MIN_INTERVAL_MS = 1500;
const WANTED_READ_MS = 1000;
const MAX_READS = 64;
// Child turns reads kept per conversation (header); a turn names at most 16 children (lib/chatgpt_server_conversation_cache.js).
const MAX_CHILD_READS = 64;
// A Needs input turn's content up to its card is selected too (lib/chatgpt_server_conversation_cache.js selectTurnEnd).
const SELECTABLE = new Set(['done', 'cancelled', 'needs_input']);
// The states in which the parent's turn has ended (header, live child end).
const PARENT_ENDED = new Set(['done', 'cancelled']);
// Answers in a row that are neither running nor an end, after a running one, that end the hold (header, THE HOLD).
const HOLD_FAILURES = 3;
// The turns seen running kept per conversation (header, LIVE FOLLOW-UP READ): only the current turn is ever asked.
const MAX_SEEN_TURNS = 8;
// Reader errors after which it will not answer for that child again by itself (header, THE HOLD): final at once.
const FINAL_ERRORS = new Set(['switched_off', 'invalid_id', 'given_up', 'credential_missing', 'credential_expired',
  'credential_backoff', 'http_401', 'http_403']);

const localSessions = values => Array.isArray(values)
  ? [...new Set(values.filter(value => typeof value === 'string' && THREAD_ID.test(value)))].slice(0, 64) : [];

// SUB-AGENTS AND THE ROW (docs/MAINTENANCE.md "Hold policy": hold-v2 and its no-signal rule "Seen but unreadable", Kaj
// 2026-11-07 and 2026-11-08). Once the parent's turn has ended, nothing on this Mac ever states that a sub-agent it left
// running finished: the server writes a child's completed record only into a parent turn that is still running, and the
// app's own Subagents panel keeps showing the child Working (26.1016.62342 GF-WC15; 26.1120.50957 on 2026-11-29). Without
// the status fetch (THE HOLD above) the row therefore follows the parent's own turn and such a child is its own Unknown
// lane. A row hold coded here on 2026-11-08 without any source of the child's end (it waited for a record that is never
// written) was removed on 2026-11-29; the hold above replaced it the same day and releases on what the fetch answers.
//
// WORK_CLOUD_HOLD_POLICY is the name of the product policy a new Work-cloud recording is stamped with (`hold_policy`,
// lib/chatgpt_server_conversation_recording.js). The stamp is a record of the capture; it selects nothing in this reader,
// so stamped and unstamped recordings replay by the same rule.
const WORK_CLOUD_HOLD_POLICY = 'hold-v2';
/** Whether this turn-end value names a sub-agent of its turn with a started record and no completed record. */
function workCloudChildEndUnread(turnEnd, id, turnId) {
  return !!turnEnd && turnEnd.thread_id === id && !!turnId && turnEnd.turn_id === turnId
    && (Array.isArray(turnEnd.children) ? turnEnd.children : []).some(child => child && typeof child.thread_id === 'string'
      && child.thread_id && child.started_ms > 0 && !(child.completed_ms > 0));
}

/**
 * The sub-agents a live read may be asked for (header, live child end; pure): those the served turn-end value of this
 * evaluation's own turn names with a started record and no completed record, only for Work cloud and only once the parent's
 * turn has ended. Each: { thread_id, started_ms (its started record), since_ms (the end of the parent's turn) }.
 */
function liveChildEndAsks(id, evaluation, turnEnd) {
  if (evaluation?.surface !== SURFACE_WORK_CLOUD || !PARENT_ENDED.has(evaluation.state)) return [];
  if (!turnEnd || turnEnd.thread_id !== id || !evaluation.turn_id || turnEnd.turn_id !== evaluation.turn_id) return [];
  const since = Number(turnEnd.end_ms) || Number(evaluation.completed_ms) || 0;
  return (Array.isArray(turnEnd.children) ? turnEnd.children : []).filter(child => child && typeof child.thread_id === 'string'
    && child.thread_id && child.started_ms > 0 && !(child.completed_ms > 0))
    .map(child => ({ thread_id: child.thread_id, started_ms: child.started_ms, since_ms: since }));
}

/**
 * Whether the live follow-up read may be asked for this evaluation's turn (header, LIVE FOLLOW-UP READ; pure): a Chat
 * conversation whose current turn has ended (Done or Cancelled) and which this tracker saw running (`sawRunning`: it
 * evaluated this very turn as Working in this process), whose values no read admits (`turnEnd`, the served turn-end value or
 * null), and whose last saved copy (`copy`, the decoded conversation of the last read, or null) is the stale copy: it
 * decoded, holds at least one turn, and was fetched before this turn began.
 */
function liveTurnEndAsk(id, evaluation, copy, turnEnd, sawRunning = false) {
  if (evaluation?.surface !== SURFACE_CHAT || !PARENT_ENDED.has(evaluation.state) || !evaluation.turn_id) return false;
  if (sawRunning !== true) return false;
  if (turnEnd && turnEnd.thread_id === id && turnEnd.turn_id === evaluation.turn_id) return false;
  const started = Number(evaluation.turn_started_ms) || 0;
  return !!copy && copy.id === id && Array.isArray(copy.turns) && copy.turns.length > 0 && started > 0
    && Number(copy.fetched_ms) > 0 && copy.fetched_ms < started;
}

/**
 * The children of this evaluation's own turn that hold the row (header, THE HOLD; pure): the parent's turn has ended (Done
 * or Cancelled, Work cloud) and the served value marks the child pending or running (withLiveVerdicts).
 */
function workCloudHeldChildren(id, evaluation, turnEnd) {
  if (evaluation?.surface !== SURFACE_WORK_CLOUD || !PARENT_ENDED.has(evaluation.state)) return [];
  if (!turnEnd || turnEnd.thread_id !== id || !evaluation.turn_id || turnEnd.turn_id !== evaluation.turn_id) return [];
  return (Array.isArray(turnEnd.children) ? turnEnd.children : []).filter(child => child && typeof child.thread_id === 'string'
    && child.thread_id && child.started_ms > 0 && !(child.completed_ms > 0) && LIVE_HOLD_VERDICTS.has(child.live));
}

/**
 * Whether the row is held at Working (header, THE HOLD; pure): a sub-agent of this turn holds it (workCloudHeldChildren),
 * or, with the status fetch on (`live.fetchOn`), the parent's turn has ended while no read of the conversation's entry has
 * been made since this tracker started (`live.readKnown` false: a restart while a row was held, or the core's read wait ran
 * out); that hold lasts only until the first read, whatever it says (a failed read releases it).
 */
function workCloudHeld(id, evaluation, turnEnd, live = null) {
  if (workCloudHeldChildren(id, evaluation, turnEnd).length > 0) return 'child_in_flight';
  if (live?.fetchOn === true && live.readKnown === false && evaluation?.surface === SURFACE_WORK_CLOUD
    && PARENT_ENDED.has(evaluation.state)) return 'turn_end_unread';
  return '';
}

function snapshotFrom(id, surface, evaluation, sessions = [], turnEnd = null, live = null) {
  const holdReason = workCloudHeld(id, evaluation, turnEnd, live);
  const held = holdReason === 'child_in_flight';
  const waiting = holdReason === 'turn_end_unread';
  const state = held || waiting ? 'working' : evaluation?.state || 'unknown';
  // The current turn's own prompt, read at its end (turn-end delivery; never a previous turn's).
  const prompt = turnEnd && evaluation && turnEnd.thread_id === id && turnEnd.turn_id === evaluation.turn_id ? turnEnd.prompt : '';
  return { kind: 'ide_agent', provider: PROVIDER, source: 'local', surface: evaluation?.surface || surface || '',
    execution_mode: 'cloud', session_id: id, thread_id: id, source_scope: 'chatgpt_app_log_catalog',
    source_available: !!evaluation && state !== 'unknown',
    source_error: !evaluation ? 'not_observed' : state === 'unknown' ? evaluation.reason : '',
    native_state: state, native_reason: holdReason || evaluation?.reason || '', native_turn_id: evaluation?.turn_id || '',
    native_held_parent_state: held ? evaluation.state : '',
    // The held parent turn's own completion time, so its reply's stop row keeps one time held and released.
    native_held_parent_completed_ms: held ? evaluation.completed_ms || 0 : 0,
    // Whether this turn's own turn-end value (its sub-agents) was read when this snapshot was made (the watch applier's
    // reopen rule, lib/chatgpt_server_conversation_watch.js).
    native_children_read: !!turnEnd && !!evaluation?.turn_id && turnEnd.thread_id === id && turnEnd.turn_id === evaluation.turn_id,
    native_turn_started_ms: evaluation?.turn_started_ms || 0, native_evidence: evaluation?.evidence || 'none',
    native_completed_ms: held || waiting ? 0 : evaluation?.completed_ms || 0, native_created_ms: evaluation?.created_ms || 0,
    baseline_updated_ms: evaluation?.baseline_updated_ms || 0, done_updated_ms: evaluation?.done_updated_ms || 0,
    title: evaluation?.title || '', account_sha256: evaluation?.account_sha256 || '',
    conversation_origin: evaluation?.origin || '', project_id: evaluation?.project_id || '',
    project_name: evaluation?.project_name || '',
    local_sessions: surface === SURFACE_WORK_CLOUD ? localSessions(sessions) : [],
    // A Needs input turn's open card (a client-choice card, lib/chatgpt_server_conversation_core.js).
    gate: state === 'needs_input' && evaluation?.gate ? { kind: 'question', card: evaluation.gate.card || '' } : null,
    turn_prompt: prompt || '', turn_prompt_turn_id: prompt ? evaluation.turn_id : '',
    generating: state === 'working', needs_input: state === 'needs_input', done: state === 'done', cancelled: state === 'cancelled',
    completion_signal: state === 'done' };
}

function createChatGptServerTracker(options = {}) {
  const now = options.now || Date.now;
  const tailer = options.logTailer || createChatGptServerLogTailer({ root: options.logRoot, now });
  const catalog = options.catalogReader || createChatGptCatalogReader({ dbPath: options.dbPath, now });
  // An injected catalog (tests, replays) comes without the real state file unless a reader is injected too.
  const unconfigured = { status: { available: false, error: 'project_reader_not_configured' }, names: new Map() };
  const projects = options.projectReader || (options.catalogReader
    ? { read: async () => unconfigured }
    : createChatGptProjectReader({ path: options.statePath }));
  let lastProjects = null;
  // The app's HTTP cache (turn-end values). An injected catalog (tests, replays) reads no real cache
  // unless a cache reader is injected too.
  const cache = options.conversationCache || (options.catalogReader ? null
    : createChatGptConversationCacheReader({ dir: options.cacheDir, now }));
  // The app's cached model catalogs (same cache directory); none without the conversation reader, and an injected
  // conversation reader reads no real catalog unless one is injected too.
  const models = options.modelCatalog || (options.catalogReader || options.conversationCache || !cache ? null
    : createChatGptModelCatalogReader({ dir: options.cacheDir, now }));
  // The last conversation read fed to the core per id, with the catalog facts joined to it: what is served is exactly
  // what was ingested and recorded (a read is not served before its catalog facts are attached).
  const reads = new Map();
  // The last child turns read per conversation id: agentThreadId -> decoded entry (null after a failed read), exactly as
  // recorded (`subagent_turns`).
  const childReads = new Map();
  // Per-conversation tables are bounded at MAX_READS, but never by dropping a conversation that is watched now: a held row
  // whose read or verdicts were dropped could no longer be released (header, THE HOLD). The oldest unwatched entries go first;
  // with every entry watched a table holds one entry per watched conversation.
  function trimUnwatched(map) {
    if (map.size <= MAX_READS) return;
    const watched = new Set(core.watchedIds());
    for (const key of [...map.keys()]) {
      if (map.size <= MAX_READS) break;
      if (!watched.has(key)) map.delete(key);
    }
  }
  // The live reader of an outlived sub-agent's own turn (header, live child end), only when one is given.
  const liveChildren = typeof options.subagentTurnsLive?.read === 'function' ? options.subagentTurnsLive : null;
  // The live reader of a Chat conversation whose saved copy predates its ended turn (header, LIVE FOLLOW-UP READ), only when
  // one is given.
  const liveConversations = typeof options.conversationLive?.read === 'function' ? options.conversationLive : null;
  // The turns this tracker saw in flight (header, LIVE FOLLOW-UP READ): conversation id -> the latest turn ids it evaluated
  // as Working in this process.
  const seenRunning = new Map();
  // The live verdict per conversation id and child (header, THE HOLD): agentThreadId -> { verdict, error, failures }.
  const verdicts = new Map();
  // Whether the status fetch is switched on, as last recorded per conversation id (`subagent_fetch`).
  const fetchOn = new Map();
  // The core waits on conversation reads only when this tracker can make them; it reads them at decision time.
  const core = options.core || createChatGptServerCore({ conversationReader: !!cache, workCloudReads: !!cache, ...options.coreOptions });
  const minIntervalMs = options.minIntervalMs ?? MIN_INTERVAL_MS;
  const onObservation = typeof options.onObservation === 'function' ? options.onObservation : null;
  let inflight = null;
  let readAt = -Infinity;

  async function read(extraIds = []) {
    let out;
    try { out = await tailer.readNew(); }
    catch { out = { status: { available: false, error: 'app_log_unreadable' }, facts: [] }; }
    const at = now();
    core.ingestLog(out.facts, out.status);
    onObservation?.({ type: 'log', t_ms: at, status: out.status, facts: out.facts });
    const ids = [...new Set([...core.watchedIds(), ...extraIds, ...core.candidates().map(item => item.thread_id)])];
    let rows;
    try { rows = await catalog.read({ ids }); }
    catch { rows = { status: { available: false, error: 'catalog_unreadable' }, rows: [] }; }
    const input = { at: now(), available: rows.status.available === true, error: rows.status.error || '', rows: rows.rows || [] };
    let named;
    try { named = await projects.read(); }
    catch { named = { status: { available: false, error: 'project_state_unreadable' }, names: new Map() }; }
    if (named !== lastProjects) {
      lastProjects = named;
      core.ingestProjects(named.names);
      onObservation?.({ type: 'projects', t_ms: now(), status: named.status, names: Object.fromEntries(named.names) });
      // Client-sent turns (resume tokens) from the same state file read.
      const turns = { at: now(), available: named.status?.available === true, tokens: named.turns || [] };
      core.ingestTurnTokens(turns);
      onObservation?.({ type: 'turn_tokens', t_ms: turns.at, status: named.status, tokens: turns.tokens });
    }
    core.ingestCatalog(input);
    onObservation?.({ type: 'catalog', t_ms: input.at, status: { available: input.available, error: input.error },
      rows: input.rows });
    readAt = at;
  }

  /** Refresh the shared inputs at most once per MIN_INTERVAL_MS (`force` reads now). */
  async function observe({ force = false, ids = [] } = {}) {
    while (inflight) await inflight;
    if (!force && now() - readAt < minIntervalMs) return;
    inflight = read(ids).finally(() => { inflight = null; });
    return inflight;
  }

  function seedFrom(opts) {
    return { turn_id: opts.turn_id || '', state: opts.state || '', turn_started_ms: opts.turn_started_ms || 0,
      baseline_updated_ms: opts.baseline_updated_ms || 0, done_updated_ms: opts.done_updated_ms || 0,
      account_sha256: opts.account_sha256 || '', title: opts.title || '',
      local_sessions: opts.surface === SURFACE_WORK_CLOUD ? localSessions(opts.local_sessions) : [] };
  }

  // The turn-end values the last ingested cache read admits for this evaluation's turn, joined with that read's
  // model-catalog facts and with the final responses its children's turns reads admit, or null (no I/O).
  function turnEndOf(threadId, evaluation) {
    const read = reads.get(threadId);
    return read?.conversation ? servedTurnEnd(read.conversation, turnEndBinding(threadId, evaluation), read.facts,
      childReads.get(threadId) || null, liveOf(threadId)) : null;
  }

  // The model-catalog facts for one changed read: the catalog of the conversation's mode, for its turns' slugs only.
  async function catalogFor(surface, conversation) {
    if (!models || !conversation || !SURFACES.has(surface)) return null;
    const slugs = conversationSlugs(conversation);
    if (!slugs.length) return null;
    let read;
    try { read = await models.read(surface); } catch { read = null; }
    return catalogFacts(read ? { catalog: read.catalog, error: read.status?.error } : null, slugs, now());
  }

  // A terminal (or Needs input) turn whose values are not admitted yet, or a decision waiting on the read
  // (`read_wanted`): re-read the entry in the background (rate-limited and single-flight in the reader, at most once per
  // WANTED_READ_MS while a decision waits; a Chat copy may only arrive when the app next refetches). A changed read feeds
  // the core and is recorded at the same time (with whether the core asked for it and its catalog facts), so a replay
  // feeds it in order.
  // Work cloud: a Done turn whose admitted values name a sub-agent with no completed record also keeps looking at its entry,
  // at the reader's ordinary interval (stat-only while the file is unchanged). The row's state does not wait on it (above):
  // it is only so that a later copy of the entry that does carry the record ends that sub-agent's lane
  // (lib/chatgpt_server_conversation_feed.js, late child end, with the limit of the turn-end selection noted there). No
  // such copy has been seen for a child that outlived its parent's turn.
  function refreshTurnEnd(threadId, evaluation) {
    const wanted = evaluation?.read_wanted === true;
    const childEndUnread = evaluation?.state === 'done' && evaluation.surface === SURFACE_WORK_CLOUD
      && workCloudChildEndUnread(turnEndOf(threadId, evaluation), threadId, evaluation.turn_id);
    if (!cache || !(SELECTABLE.has(evaluation?.state) || wanted) || (!wanted && !childEndUnread && turnEndOf(threadId, evaluation))) return;
    const surface = evaluation?.surface || '';
    Promise.resolve().then(() => cache.refresh(threadId, wanted ? { minIntervalMs: WANTED_READ_MS } : undefined)).then(async out => {
      if (out?.changed) {
        const facts = out.conversation ? await catalogFor(surface, out.conversation) : null;
        const at = now();
        reads.delete(threadId);
        reads.set(threadId, { conversation: out.status?.available === true ? out.conversation : null, facts });
        trimUnwatched(reads);
        core.ingestConversation({ at, id: threadId, available: out.status?.available === true, conversation: out.conversation,
          error: out.status?.error || '' });
        onObservation?.({ type: 'turn_end', t_ms: at, id: threadId, status: out.status, conversation: out.conversation, wanted,
          ...(facts ? { models: facts } : {}) });
      }
      // The saved copy has answered for this turn (read now, changed or not): a Chat turn it leaves stale is asked live
      // (header, LIVE FOLLOW-UP READ).
      if (out) refreshLiveTurnEnd(threadId, evaluation);
    }).catch(() => {});
  }

  // A turn this tracker evaluated as Working (header, LIVE FOLLOW-UP READ), kept per conversation (its latest turns only).
  function noteRunning(threadId, evaluation) {
    if (evaluation?.state !== 'working' || !evaluation.turn_id) return;
    const kept = seenRunning.get(threadId) || [];
    if (kept.includes(evaluation.turn_id)) return;
    seenRunning.delete(threadId);
    seenRunning.set(threadId, [...kept, evaluation.turn_id].slice(-MAX_SEEN_TURNS));
    trimUnwatched(seenRunning);
  }

  // LIVE FOLLOW-UP READ (header): a Chat turn this tracker saw running that ended while its saved copy predates it is asked of
  // the live reader, which keeps the budget; an answer is fed only when it admits the conversation's current turn as it
  // arrives, and then exactly as a changed cache read is, recorded with its source.
  function refreshLiveTurnEnd(threadId, evaluation) {
    if (!liveConversations || typeof liveConversations.enabled !== 'function' || liveConversations.enabled() !== true) return;
    if (!liveTurnEndAsk(threadId, evaluation, reads.get(threadId)?.conversation || null, turnEndOf(threadId, evaluation),
      (seenRunning.get(threadId) || []).includes(evaluation.turn_id))) return;
    const turnId = evaluation.turn_id;
    Promise.resolve().then(() => liveConversations.read(threadId, { turnId, binding: turnEndBinding(threadId, evaluation) })).then(async out => {
      if (!out) return;
      onObservation?.({ type: 'turn_end_live', t_ms: now(), id: threadId, turn_id: turnId, attempt: Number(out.attempt) || 0,
        admitted: out.admitted === true, error: String(out.status?.error || ''), reason: String(out.reason || '') });
      // (The reader's own `admitted` keeps its budget; what is fed is decided here, by the selection at arrival.)
      if (out.status?.available !== true || out.conversation?.id !== threadId) return;
      const facts = await catalogFor(SURFACE_CHAT, out.conversation);
      // Fed only when the selection admits it for the conversation's current turn now and no read admits that turn yet: the
      // turn may have moved on, or a saved copy may have been admitted, while the request and the catalog join ran (that copy
      // is then served as it is).
      const current = core.evaluate(threadId);
      if (!current || turnEndOf(threadId, current) || !selectTurnEnd(out.conversation, turnEndBinding(threadId, current)).value) return;
      const at = now();
      reads.delete(threadId);
      reads.set(threadId, { conversation: out.conversation, facts });
      trimUnwatched(reads);
      core.ingestConversation({ at, id: threadId, available: true, conversation: out.conversation, error: '' });
      onObservation?.({ type: 'turn_end', t_ms: at, id: threadId, status: { available: true, error: '' }, conversation: out.conversation,
        wanted: false, source: TURN_END_LIVE_SOURCE, ...(facts ? { models: facts } : {}) });
    }).catch(() => {});
  }

  // Work cloud (header): each completed child of the served turn whose final response is not admitted yet gets a background
  // read of its own turns entry (rate-limited, single-flight and stat-only while unchanged in the reader). A changed read is
  // kept for the selection and recorded at the same time, so a replay admits the same finals in the same order.
  function refreshChildTurns(threadId, evaluation) {
    if (typeof cache?.refreshChild !== 'function' || evaluation?.surface !== SURFACE_WORK_CLOUD) return;
    const value = turnEndOf(threadId, evaluation);
    for (const child of Array.isArray(value?.children) ? value.children : []) {
      // A child whose end came from its own turn (live child end) has no cached entry to look for: a failed open would
      // replace the read that states its end.
      if (!(child?.completed_ms > 0) || child.final || child.end_source) continue;
      Promise.resolve().then(() => cache.refreshChild(threadId, child.thread_id)).then(out => {
        if (out?.changed) keepChildRead(threadId, child.thread_id, out.status, out.child);
      }).catch(() => {});
    }
  }

  // One child turns read, kept for the selection and recorded at the same time (`subagent_turns`: decoded facts only).
  function keepChildRead(threadId, childThreadId, status, child) {
    const at = now();
    const kept = childReads.get(threadId) || new Map();
    childReads.delete(threadId);
    childReads.set(threadId, kept);
    trimUnwatched(childReads);
    kept.delete(childThreadId);
    kept.set(childThreadId, status?.available === true ? child : null);
    while (kept.size > MAX_CHILD_READS) kept.delete(kept.keys().next().value);
    onObservation?.({ type: 'subagent_turns', t_ms: at, id: threadId, thread_id: childThreadId, status,
      child: status?.available === true ? child : null });
  }

  // The live verdicts of one conversation as the selection takes them: { on, verdicts: agentThreadId -> verdict }.
  function liveOf(threadId) {
    const kept = verdicts.get(threadId);
    return { on: fetchOn.get(threadId) === true,
      verdicts: kept && kept.size ? new Map([...kept].map(([child, entry]) => [child, entry.verdict])) : new Map() };
  }

  // Whether the status fetch is on for this Work-cloud conversation: recorded once, and again at each change, before the
  // snapshot is evaluated (header), so a replay knows from the first read on that an unanswered child is pending.
  function noteFetch(threadId, surface) {
    if (surface !== SURFACE_WORK_CLOUD) return;
    const on = !!liveChildren && typeof liveChildren.enabled === 'function' && liveChildren.enabled() === true;
    if (fetchOn.get(threadId) === on) return;
    fetchOn.delete(threadId);
    fetchOn.set(threadId, on);
    trimUnwatched(fetchOn);
    onObservation?.({ type: 'subagent_fetch', t_ms: now(), id: threadId, on });
  }

  // One child's verdict changes (header, THE HOLD), kept and recorded at the same time (`subagent_live`).
  function setVerdict(threadId, childThreadId, verdict, error = '', failures = 0) {
    const kept = verdicts.get(threadId) || new Map();
    verdicts.delete(threadId);
    verdicts.set(threadId, kept);
    trimUnwatched(verdicts);
    const before = kept.get(childThreadId);
    kept.delete(childThreadId);
    kept.set(childThreadId, { verdict, error, failures });
    while (kept.size > MAX_CHILD_READS) kept.delete(kept.keys().next().value);
    if (before?.verdict !== verdict) onObservation?.({ type: 'subagent_live', t_ms: now(), id: threadId, thread_id: childThreadId, verdict, error });
  }

  // The verdict an answer leaves (header, THE HOLD; null = unchanged). No verdict yet is pending.
  function nextVerdict(entry, out) {
    const verdict = entry?.verdict || 'pending';
    if (!out || verdict === 'unavailable' || verdict === 'ended') return null;
    if (out.ended === true) return { verdict: 'ended', error: '', failures: 0 };
    if (out.running === true) return { verdict: 'running', error: '', failures: 0 };
    const error = String(out.status?.error || 'turn_not_running');
    const failures = (entry?.failures || 0) + 1;
    if (verdict === 'pending' || FINAL_ERRORS.has(error) || failures >= HOLD_FAILURES) return { verdict: 'unavailable', error, failures };
    return { verdict: 'running', error, failures };
  }

  // Live child end (header): each sub-agent of the served turn with a started record and no completed record, once its
  // parent's turn has ended, is asked for at the live reader's budget. An end is kept and recorded, once; every answer moves
  // that child's verdict (THE HOLD).
  function refreshLiveChildEnds(threadId, evaluation) {
    if (!liveChildren) return;
    for (const ask of liveChildEndAsks(threadId, evaluation, turnEndOf(threadId, evaluation))) {
      Promise.resolve().then(() => liveChildren.read(threadId, ask.thread_id, { sinceMs: ask.since_ms, startedMs: ask.started_ms })).then(out => {
        if (!out) return;
        const next = nextVerdict(verdicts.get(threadId)?.get(ask.thread_id), out);
        if (out.ended === true && out.status?.available === true && out.child?.turn
          && JSON.stringify(childReads.get(threadId)?.get(ask.thread_id) || null) !== JSON.stringify(out.child)) {
          keepChildRead(threadId, ask.thread_id, { available: true, error: '' }, out.child);
        }
        if (next) setVerdict(threadId, ask.thread_id, next.verdict, next.error, next.failures);
      }).catch(() => {
        // A reader that rejects cannot hold the row (header, THE HOLD): the child's verdict becomes unavailable.
        const entry = verdicts.get(threadId)?.get(ask.thread_id);
        if (entry?.verdict !== 'ended' && entry?.verdict !== 'unavailable') setVerdict(threadId, ask.thread_id, 'unavailable', 'reader_failed');
      });
    }
  }

  /** One bound conversation's state; the options come from the saved watch. */
  async function snapshot(threadId, opts = {}) {
    if (!THREAD_ID.test(String(threadId || '')) || !SURFACES.has(opts.surface)) return snapshotFrom(threadId, opts.surface, null);
    // Restore the proven local-session chain before reading a follow-up's work_prepared fact.
    // The initial route can have rotated out of the app log while the saved binding remains.
    core.watch(threadId, { surface: opts.surface, seed: seedFrom(opts) });
    noteFetch(threadId, opts.surface);
    await observe({ ids: [threadId] });
    const evaluation = core.evaluate(threadId);
    noteRunning(threadId, evaluation);
    refreshTurnEnd(threadId, evaluation);
    refreshChildTurns(threadId, evaluation);
    refreshLiveChildEnds(threadId, evaluation);
    return snapshotFrom(threadId, opts.surface, evaluation, core.localSessions(threadId), turnEndOf(threadId, evaluation),
      // Without a conversation-cache reader no entry is ever read, so nothing waits for one.
      { fetchOn: fetchOn.get(threadId) === true, readKnown: !cache || reads.has(threadId) });
  }

  /**
   * The bound conversation's current turn and its turn-end values as last read (no read: the watch poller's
   * snapshots drive the inputs), for the live feed (lib/chatgpt_server_conversation_feed.js).
   */
  function turnEnd(threadId) {
    const evaluation = THREAD_ID.test(String(threadId || '')) ? core.evaluate(threadId) : null;
    if (!evaluation?.turn_id) return null;
    return { session_id: threadId, surface: evaluation.surface, native_turn_id: evaluation.turn_id,
      native_turn_started_ms: evaluation.turn_started_ms, native_state: evaluation.state,
      turn_end: turnEndOf(threadId, evaluation) };
  }

  /** Picker rows: conversations whose first turn is in flight right now. */
  async function discover() {
    await observe();
    if (core.sourceGap()) return [];
    return core.candidates().map(item => ({ kind: 'ide_agent', provider: PROVIDER, source: 'local',
      surface: item.surface, execution_mode: 'cloud', state_location: 'desktop-log-catalog',
      session_id: item.thread_id, title: '', last_user_preview: '', generating: true, needs_input: false,
      cloud_project: item.project_name || '', project_id: item.project_id || '',
      held: false, mtime_ms: item.last_route_ms || item.turn_started_ms }));
  }

  /**
   * Link-time proof: the id must be a conversation whose turn is in flight now (a first turn: a new
   * composer routed to it and no settled catalog row; a Work-tab follow-up: its local Work session
   * re-prepared after the settled row; or a client-sent follow-up: a resume token for the row's account
   * issued after the settled row), on the requested surface, with a source that can see it finish.
   */
  async function bind(threadId, { surface = '' } = {}) {
    if (!THREAD_ID.test(String(threadId || ''))) return { ok: false, error: 'invalid_thread_id' };
    if (!SURFACES.has(surface)) return { ok: false, error: 'invalid_surface' };
    await observe({ force: true, ids: [threadId] });
    const gap = core.sourceGap();
    if (gap) return { ok: false, error: gap };
    const candidate = core.candidates().find(item => item.thread_id === threadId);
    if (!candidate) return { ok: false, error: core.conversation(threadId)?.row ? 'no_turn_in_flight' : 'conversation_not_routed' };
    if (candidate.surface !== surface) return { ok: false, error: 'surface_mismatch' };
    core.unwatch(threadId);
    noteFetch(threadId, surface);
    core.watch(threadId, { surface, seed: { turn_id: candidate.turn_id, state: 'working',
      turn_started_ms: candidate.turn_started_ms, baseline_updated_ms: candidate.baseline_updated_ms || 0 } });
    const evaluation = core.evaluate(threadId);
    noteRunning(threadId, evaluation);
    return { ok: evaluation?.state === 'working', error: evaluation?.state === 'working' ? '' : evaluation?.reason || 'unknown',
      snapshot: snapshotFrom(threadId, surface, evaluation, core.localSessions(threadId)) };
  }

  return { snapshot, discover, bind, observe, turnEnd, core };
}

module.exports = { createChatGptServerTracker, snapshotFrom, liveChildEndAsks, liveTurnEndAsk, workCloudHeldChildren, workCloudHeld, PROVIDER,
  WORK_CLOUD_HOLD_POLICY, HOLD_FAILURES };
