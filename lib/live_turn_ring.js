'use strict';

/*
 * live_turn_ring.js — bounded per-task ring of normalized LiveTurnEvents (Lane C §5).
 *
 * Structure: Map<taskId, entry> where entry =
 *   {
 *     turn_id,        // increments on every new prompt (per-turn feed)
 *     t0_abs_ms,      // epoch ms of the turn's prompt (t=0); first event seeds it pre-prompt
 *     next_seq,       // next seq to assign — MONOTONIC PER TASK, never reset across turns, so a
 *                     // stale client cursor from a prior turn still yields only newer events
 *     base_seq,       // oldest RETAINED event's seq (advances on FIFO overflow / turn reset)
 *     events,         // bounded FIFO of {seq, t, kind, ...payload}
 *     last_raw_seq,   // hook_event_log global seq high-water mark for the lazy pull
 *     norm_state,     // normalizer scratch (pending gate, agy open steps, meta key) — the
 *                     // NORMALIZER wipes it when a prompt starts a new turn (gates/steps never
 *                     // span prompts); the ring only stores it

 *     touched_ms,     // LRU stamp
 *   }
 *
 * Bounds: maxEventsPerTurn = 300 (FIFO drop-oldest, base_seq advances), LRU cap 200 resident
 * task rings (~≤77KB/task worst case, typically <4KB — see the Lane C sizing math). The cap must
 * cover a project's BOUND tasks, not only its concurrent ones: the board polls every bound task each
 * tick (finished ones keep their binding), and a cyclic poll over more tasks than the cap misses on
 * every access. An evicted entry comes back from its binding's archive (see `restoreEvictedEntry`).
 * The rows a full window does NOT drop are the generation's identity rows (its prompt and its meta
 * level) — see the turn-anchor note above `withTurnAnchors`.
 *
 * Reset semantics: an appended 'prompt' event bumps turn_id, sets t0, clears events + scratch.
 * The PRIOR turn's trailing events (its stop strip) stay served until that prompt arrives —
 * matching the done→working re-arm model. A client whose `since` predates base_seq (evicted
 * window) gets reset:true + the full retained ring; a turn_id change is the client's other
 * rebuild trigger (the probe treats either as "drop local buffer").
 *
 * PROMPTLESS-PROVIDER FALLBACK (T9 defect A, 2026-08-18). A prompt event is the ONLY thing that
 * re-anchored t0, and cursor-ide does not reliably deliver one: Cursor 3.11+ fires
 * `beforeSubmitPrompt` for Agents-window conversations only intermittently (ZERO fired bodies in 20
 * of 24 local banked scenarios; present in `happy-path-again`/`parallel` and consistently on the
 * -ssh scenarios, which route the cursor-agent CLI). With no prompt, t0 stayed pinned to the FIRST
 * event Orchestra ever ingested on that watch, so `elapsed_ms = now - t0` measured time since the
 * watch began and the pill read hours into a seconds-old turn (reproduced: 3h00m05s 5s into turn 2).
 *
 * So: a ring that has NEVER observed a primary prompt re-anchors on the first substantive primary
 * event after a primary `stop` — the "arm on stop, fire on next activity" latch below. The gate is
 * deliberately "never observed a primary prompt", not "no prompt in this turn": a provider that
 * delivers prompts keeps the PROMPT as its anchor and is not touched at all by this path, which is
 * the invariant that makes the fallback safe to run provider-agnostically. What may fire the latch is
 * an ALLOW list (TURN_STARTING_KINDS below) — only the start of real work, never trailing narration.
 * Cursor's stop is per-GENERATION, so a continuation after a stop also re-anchors: that matches what
 * the pill means (elapsed for the current working stretch) and is bounded by a real event's clock.
 * The same shape is real on agy (gemini), whose hooks carry no prompt either — a banked agy-cli
 * recording opens `meta -> stop -> tool_start -> …`, where that leading stop is the PRIOR turn's
 * tail and the tool_start genuinely begins a new one.
 */

// Ephemeral native USER identity; never exported or restored from an archive.
const nativeAgyPromptRows = new WeakMap();
const ringAgyPromptReaders = new WeakMap();
const nativeAgyPromptDigest = row => require('node:crypto').createHash('sha256').update(JSON.stringify(row)).digest('hex');
// Filled on first use, so this module loads exactly what it loaded before.
let agyReconciliation = null;
const DEFAULT_MAX_EVENTS_PER_TURN = 300;
// 50 until 2026-10-24: a 54-bound-task project then cycled every entry out on each board poll
// (GF-CH19/GF-WC3). 200 matches the per-ring task stats store (lib/live_feed_stats.js).
const DEFAULT_MAX_TASKS = 200;
const DEFAULT_MAX_THREAD_EVENTS = 1200;
// The origin of a history-only prompt preview row (retainTurnPromptPreview): the user's own request as the binding served
// it, kept for the full thread only. Not 'human': Auto Context and Auto TODO keep reading the binding's served preview for
// the current turn, and no earlier turn's preview becomes a human request row.
const HISTORY_PREVIEW_ORIGIN = 'history_preview';

/*
 * Kinds that begin a turn for the promptless-provider fallback (see the header note). This is an
 * ALLOW list, deliberately: only the start of real work proves a new turn has begun.
 *
 *   tool_start  the agent picked up a tool — unambiguous new work
 *   gate_open   the agent hit a permission/question gate, which only happens mid-work
 *
 * Everything else is excluded on evidence, not on taste. `note` above all: cursor's stop hook is
 * followed by trailing afterAgentThought/afterAgentResponse narration (2 trailing notes on
 * cursor_ide/happy-path/baseline), so letting a note re-anchor wipes the terminal stop out of the
 * served turn. `meta` rides EVERY cursor hook body. `stop` ends turns. `tool_end`/`gate_answered`
 * complete something that began before the boundary, and `todo` is state, not work.
 */
const TURN_STARTING_KINDS = new Set(['tool_start', 'gate_open']);

/** Newest primary `meta` payload in a restored thread, stripped of ring bookkeeping. */
function lastPrimaryMetaFromRows(rows) {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const event = rows[i] && rows[i].event;
    if (!event || event.agent_id || event.kind !== 'meta') continue;
    const { seq, t, turn_id, ...payload } = event;
    void seq; void t; void turn_id;
    return payload;
  }
  return null;
}

/**
 * Rebuild the "armed on a stop" latch from a restored thread: the latch is armed iff a primary stop
 * is retained and no turn-starting event (see TURN_STARTING_KINDS) has landed after it. Trailing
 * narration between the stop and the next real work leaves the latch armed, exactly as live append
 * would have.
 */
function awaitingTurnBoundaryFromRows(rows) {
  let armed = false;
  for (const row of rows) {
    const event = row && row.event;
    if (!event || event.agent_id) continue;
    if (event.kind === 'stop') armed = true;
    else if (TURN_STARTING_KINDS.has(event.kind)) armed = false;
  }
  return armed;
}

function createLiveTurnRing(options = {}) {
  const maxEventsPerTurn =
    Number.isInteger(options.maxEventsPerTurn) && options.maxEventsPerTurn > 0
      ? options.maxEventsPerTurn
      : DEFAULT_MAX_EVENTS_PER_TURN;
  const maxTasks =
    Number.isInteger(options.maxTasks) && options.maxTasks > 0 ? options.maxTasks : DEFAULT_MAX_TASKS;
  const maxThreadEvents =
    Number.isInteger(options.maxThreadEvents) && options.maxThreadEvents > 0
      ? options.maxThreadEvents
      : DEFAULT_MAX_THREAD_EVENTS;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  let onChange = typeof options.onChange === 'function' ? options.onChange : null;
  let onPrimaryPrompt = typeof options.onPrimaryPrompt === 'function' ? options.onPrimaryPrompt : null;
  // taskId → the binding-scoped archived snapshot (exportTask shape) of an entry this ring evicted,
  // or null. Set by the live feed service from its archive; a ring without one (replays, temporary
  // native rebuild rings) keeps the old evict-and-forget behavior.
  let restoreEvicted = typeof options.restoreEvicted === 'function' ? options.restoreEvicted : null;

  /** @type {Map<string, object>} insertion order is refreshed on touch → Map doubles as LRU */
  const byTaskId = new Map();
  // Tasks this ring evicted while a restore source was set (only these consult it), bounded at ten
  // times the cap, and the live-only cursors of the most recent `maxTasks` of them (rememberEvicted).
  const evictedKeys = new Set();
  const evictedCursors = new Map();
  const claudeChildNativeLevels = new WeakMap(), claudeChildNativeFences = new WeakMap();
  // Per entry: child ids whose retained name is only a role placeholder (name_from_type).
  const childTypeDerivedNames = new WeakMap();
  // A live Antigravity descendant needs its native ancestry. None of its rows can restore alone.
  const agyNestedChildMarks = new WeakMap();
  const coworkChildModelAnchors = new WeakMap();
  const sdk300HumanPresentations = new WeakMap();
  const coworkBrowserModelSources = new WeakMap(), coworkBrowserModelAppendRows = new WeakMap(), coworkBrowserModelReconciling = new WeakSet();
  const ownCoworkChildModel = row => row?.kind === 'meta' && !!row.agent_id
    && row.cowork_native_child_resolved_model === true && row.cowork_cloud_native_content === true
    && row.manual !== true && row.source == null;
  const withdrawCoworkChildModel = row => {
    for (const key of ['model', 'model_source', 'model_label', 'model_semantics', 'model_provenance']) delete row[key];
    row.cowork_native_child_model_cleared = true; row.generated_source_revoked = true;
  };

  function evictLru() {
    while (byTaskId.size > maxTasks) {
      // Oldest-touched entry is the first key (touch() re-inserts).
      const oldest = byTaskId.keys().next().value;
      if (oldest === undefined) break;
      const evicted = byTaskId.get(oldest);
      byTaskId.delete(oldest);
      if (restoreEvicted && evicted) rememberEvicted(oldest, evicted);
    }
  }

  /*
   * EVICTION RESTORE (2026-10-24). The task cap bounds RESIDENT entries, not retained history. An
   * evicted entry used to come back empty (turn 0, seq 1): the next adapter write re-opened only the
   * binding's current turn and the service archived that emptier ring over the binding's archive, so
   * every earlier turn was gone, live and after restart (GF-CH19's turn 1 vanished; GF-WC3 kept turn
   * 2 of 2). With a restore source, `ensure` rebuilds a missing entry from the binding's archive
   * (hydrate: the archived rows keep their own seq, turn_id and absolute clock; nothing is derived or
   * invented) before anything can append to it. The archive omits a few live-only cursors on purpose
   * (cold opens start them empty); for an eviction they are carried here so the restored entry
   * resumes the raw hook log and the normalizer scratch where the evicted one stopped, instead of
   * re-reading rows it already ingested. Leases keyed by entry identity are not carried: as after a
   * restart, their sources must be reacquired. Only an entry this ring evicted is restored: a dropped
   * one (relink) or one it never held does not consult the source.
   */
  function rememberEvicted(key, entry) {
    evictedKeys.delete(key);
    evictedKeys.add(key);
    while (evictedKeys.size > maxTasks * 10) {
      const oldest = evictedKeys.values().next().value;
      evictedKeys.delete(oldest);
      evictedCursors.delete(oldest);
    }
    evictedCursors.delete(key);
    evictedCursors.set(key, {
      next_seq: Number.isInteger(entry.next_seq) ? entry.next_seq : 1,
      last_raw_seq: Number.isFinite(entry.last_raw_seq) ? entry.last_raw_seq : 0,
      last_raw_t_ms: Number.isFinite(entry.last_raw_t_ms) ? entry.last_raw_t_ms : 0,
      norm_state: entry.norm_state || {},
      subagent_norm_states: entry.subagent_norm_states || {},
      seen_primary_prompt: entry.seen_primary_prompt === true,
      awaiting_turn_boundary: entry.awaiting_turn_boundary === true,
      last_primary_meta: entry.last_primary_meta || null,
      latest_full_prompt: typeof entry.latest_full_prompt === 'string' ? entry.latest_full_prompt.slice(0, 4000) : '',
      latest_full_prompt_seq: Number.isInteger(entry.latest_full_prompt_seq) ? entry.latest_full_prompt_seq : 0,
      unproven_prompt_seqs: [...(entry.unproven_prompt_seqs || [])],
      restored_from_cache: entry.restored_from_cache === true,
    });
    while (evictedCursors.size > maxTasks) evictedCursors.delete(evictedCursors.keys().next().value);
  }

  function forgetEvicted(key) {
    evictedKeys.delete(key);
    evictedCursors.delete(key);
  }

  // The archived snapshot of an evicted entry, hydrated in place, or null (not evicted here, no
  // restore source, no archive for the task's current binding, or an invalid snapshot): then a fresh
  // entry starts. Without carried cursors (their bound was exceeded) the restore is a cold one: the
  // archived rows still return, and replays of already-ingested rows dedupe on their replay keys.
  function restoreEvictedEntry(key) {
    if (!evictedKeys.has(key)) return null;
    const cursors = evictedCursors.get(key) || null;
    forgetEvicted(key);
    if (!restoreEvicted) return null;
    let cached = null;
    try { cached = restoreEvicted(key); } catch { cached = null; }
    if (!cached || !hydrateTask(key, cached, { cursors })) return null;
    return byTaskId.get(key) || null;
  }

  function ensure(taskId) {
    const key = String(taskId || '');
    let entry = byTaskId.get(key);
    if (entry) {
      // LRU touch: re-insert at the back.
      byTaskId.delete(key);
      entry.touched_ms = now();
      byTaskId.set(key, entry);
      return entry;
    }
    entry = restoreEvictedEntry(key);
    if (entry) return entry;
    entry = {
      turn_id: 0,
      t0_abs_ms: 0,
      next_seq: 1,
      content_reset_seq: 0,
      base_seq: 1,
      events: [],
      // Bounded cross-turn archive for the optional "Full thread" disclosure. Current-turn
      // snapshots remain unchanged; archive rows carry turn_id so the client can render dividers.
      thread_events: [],
      // Internal-only absolute timestamps and exact replay keys. Wire snapshots continue to expose
      // only turn-relative `t`; the absolute values let a hydrated ring reject an adapter replay of
      // the same native artifact row without collapsing legitimate repeated prose.
      event_abs_ms: new Map(),
      event_keys: new Map(),
      subagents: new Map(),
      codex_chrome_children: new Map(),
      code_children: new Map(),
      agy_retained_children: new Map(),
      last_raw_seq: 0,
      // Promptless-provider turn fallback (header note). `seen_primary_prompt` latches true the
      // first time a real primary prompt lands and disables the fallback for good on this ring;
      // `awaiting_turn_boundary` arms on a primary stop and fires on the next substantive event.
      seen_primary_prompt: false,
      awaiting_turn_boundary: false,
      // Newest primary `meta` payload seen, restated as the opening row of a fallback-started turn.
      last_primary_meta: null,
      // The current generation's IDENTITY rows (see `withTurnAnchors` below): the opening primary
      // prompt and the newest primary meta level. Retained beside the FIFO window so a long
      // generation that overflows `maxEventsPerTurn` still opens with the prompt that was sent and
      // still reports the model/effort it is running at.
      turn_prompt: null,
      turn_meta: null,
      // Private in-memory copy for auto context. Never exported to the feed or archive.
      latest_full_prompt: '',
      latest_full_prompt_seq: 0,
      unproven_prompt_seqs: new Set(),
      // Newest absolute time actually carried by an event. An event whose artifact has no clock at
      // all (cursor transcripts) inherits this rather than inventing one — see `append`.
      last_known_abs_ms: 0,
      norm_state: {},
      subagent_norm_states: {},
      touched_ms: now(),
    };
    byTaskId.set(key, entry);
    evictLru();
    return entry;
  }

  function stableValue(value) {
    if (Array.isArray(value)) return value.map(stableValue);
    if (!value || typeof value !== 'object') return value;
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = stableValue(value[key]);
    return out;
  }

  function replayKey(raw, absMs) {
    const payload = {};
    for (const [key, value] of Object.entries(raw || {})) {
      if (key === 'abs_ms' || key === 'seq' || key === 't' || key === 'turn_id' || key === 'full_prompt') continue;
      payload[key] = value;
    }
    return JSON.stringify([Number.isFinite(absMs) ? absMs : 0, stableValue(payload)]);
  }

  function notify(taskId, entry) {
    if (!onChange) return;
    try {
      onChange(String(taskId || ''), exportTask(taskId, entry));
    } catch {
      // Persistence is an additive local cache. A failing observer must never affect the live ring.
    }
  }

  function resetTurn(entry, t0AbsMs) {
    claudeChildNativeLevels.delete(entry);
    for(const fence of claudeChildNativeFences.get(entry)?.children.values()||[])if(Number.isFinite(fence.done))fence.cutoff=Math.max(fence.cutoff??-Infinity,fence.done);
    withdrawCoworkBrowserChildModels(null, {}, entry);
    coworkChildModelAnchors.delete(entry);
    entry.turn_id += 1;
    entry.restored_from_cache = false;
    entry.t0_abs_ms = Number.isFinite(t0AbsMs) ? t0AbsMs : now();
    entry.events = [];
    entry.base_seq = entry.next_seq;
    // The anchors belong to the generation that is ending. The new turn's own prompt (when it has
    // one) is pushed immediately after this reset and becomes the new anchor; its meta level is
    // re-emitted by the normalizer's scratch wipe (hooks) or restated by restateMeta (promptless).
    entry.turn_prompt = null;
    entry.turn_meta = null;
    entry.latest_full_prompt = '';
    entry.latest_full_prompt_seq = 0;
    const retainedSeqs = new Set(entry.thread_events.map((event) => event.seq));
    for (const seq of entry.unproven_prompt_seqs) if (!retainedSeqs.has(seq)) entry.unproven_prompt_seqs.delete(seq);
    // Child agents belong to one primary generation. Keep their events in thread_events for the
    // optional archive, but do not leak completed children into the next generation's disclosure.
    entry.subagents = new Map();
    entry.codex_chrome_children = new Map();
    entry.code_children = new Map();
    entry.agy_retained_children = new Map();
    entry.subagent_norm_states = {};
    // NOTE: entry.norm_state is deliberately NOT reset here — the normalizer wipes its own
    // scratch when it emits the prompt (it runs BEFORE append, so a ring-side replace would
    // lose the wipe ordering; see wipeScratch in live_turn_normalizer.js).
  }

  // A provider artifact can prove a generation boundary even when it cannot persist prompt text.
  // Advance the internal turn without manufacturing a wire event; subsequent real rows retain the
  // distinct turn_id for Full Thread grouping.
  function beginTurn(taskId, t0AbsMs) {
    const entry = ensure(taskId);
    resetTurn(entry, t0AbsMs);
    // This call is the boundary; a promptless fallback armed by the previous turn's stop must not open
    // another turn at this turn's first substantive row.
    entry.awaiting_turn_boundary = false;
    notify(taskId, entry);
    return entry.turn_id;
  }

  /**
   * Append normalized events (each {abs_ms, kind, ...payload}) to a task's ring. A 'prompt'
   * event resets the turn first, then lands as the new turn's first row (t=0). Assigns seq + t.
   * A late native event can keep its original timestamp while preserving the inherited clock.
   * Returns the number of events appended.
   */
  function append(taskId, liveEvents, onAppend, { preserveKnownClock = false } = {}) {
    const list = Array.isArray(liveEvents) ? liveEvents : [];
    if (!list.length) return 0;
    const entry = ensure(taskId);
    let appended = 0;
    const pushEvent = (raw, absMs, key) => {
      const { abs_ms, full_prompt, ...payload } = raw;
      const browserModel = coworkBrowserModelAppendRows.get(raw);
      if (payload.cowork_browser_native_child_resolved_model === true && (!browserModel
        || coworkBrowserModelSources.get(entry)?.get(browserModel.key) !== browserModel))
        clearCoworkBrowserModelFields(payload);
      void abs_ms;
      const event = {
        seq: entry.next_seq,
        // With no established t0 (a clock-less artifact) every event sits at t=0 rather than
        // reporting a bogus offset from epoch zero; `elapsed_ms` stays null and no timer renders.
        t: entry.t0_abs_ms ? Math.max(0, absMs - entry.t0_abs_ms) : 0,
        ...payload,
      };
      entry.next_seq += 1;
      if (ownCoworkChildModel(event)) {
        let anchors = coworkChildModelAnchors.get(entry);
        if (!anchors) { anchors = new Map(); coworkChildModelAnchors.set(entry, anchors); }
        anchors.set(JSON.stringify([event.cowork_binding, event.agent_id]), event);
      }
      entry.events.push(event);
      entry.thread_events.push({ ...event, turn_id: entry.turn_id });
      if (browserModel && coworkBrowserModelSources.get(entry)?.get(browserModel.key) === browserModel) {
        browserModel.copies.set(event, coworkBrowserModelDigest(event));
        browserModel.copies.set(entry.thread_events.at(-1), coworkBrowserModelDigest(entry.thread_events.at(-1)));
        browserModel.row = event; browserModel.seq = event.seq;
      }
      const nativeAgyPrompt = (agyReconciliation ??= require('./agy_parent_invocation_reconciliation')).agyNativePromptIdentity?.(raw);
      if(nativeAgyPrompt && event.kind==='prompt' && !event.agent_id)
        nativeAgyPromptRows.set(entry,{event,turn:entry.turn_id,digest:nativeAgyPromptDigest(event),identity:nativeAgyPrompt});
      entry.event_abs_ms.set(event.seq, absMs);
      entry.event_keys.set(key, event.seq);
      appended += 1;
      // The generation's identity rows are retained OUTSIDE the FIFO window (see withTurnAnchors).
      if (!event.agent_id) {
        if (event.kind === 'prompt') entry.turn_prompt = event;
        else if (event.kind === 'meta') entry.turn_meta = event;
      }
      // Internal custody observers see only emitted events, before persistence
      // observers can reconcile or export the newly appended rows.
      onAppend?.(event);
      while (entry.events.length > maxEventsPerTurn) {
        entry.events.shift();
      }
      entry.base_seq = entry.events.length ? entry.events[0].seq : entry.next_seq;
      while (entry.thread_events.length > maxThreadEvents) {
        const removed = entry.thread_events.shift();
        if (removed && Number.isFinite(removed.seq)) {
          if (entry.turn_prompt?.seq !== removed.seq) entry.unproven_prompt_seqs.delete(removed.seq);
          entry.event_abs_ms.delete(removed.seq);
          for (const [eventKey, seq] of entry.event_keys) {
            if (seq === removed.seq) entry.event_keys.delete(eventKey);
          }
        }
      }
    };
    // meta is a LEVEL (current model/cwd/host), not an occurrence: the normalizer emits it only when
    // the value CHANGES, so a turn reset that clears the window would leave the new turn with no
    // model or cwd at all. The prompt path is already covered — the normalizer re-emits observed
    // meta when it wipes its scratch — so only the promptless fallback below needs to restate the
    // last known level as the new turn's opening row. Restating a level is not inventing an event.
    const restateMeta = (absMs, hasAbs) => {
      if (!entry.last_primary_meta) return;
      const metaRaw = hasAbs
        ? { ...entry.last_primary_meta, abs_ms: absMs }
        : { ...entry.last_primary_meta };
      const metaKey = replayKey(metaRaw, hasAbs ? absMs : null);
      if (entry.event_keys.has(metaKey)) return;
      pushEvent(metaRaw, absMs, metaKey);
    };
    for (const raw of list) {
      if (!raw || typeof raw !== 'object' || !raw.kind) continue;
      // An artifact with NO clock at all (cursor transcripts carry no timestamp field on any
      // record) must not have one invented for it: such an event inherits the newest time actually
      // observed, or the wall clock only as a last resort, and never seeds t0. Seeding t0 from a
      // clock-less event is how record INDEXES used to become epoch ms (T9 defect B).
      const hasAbs = Number.isFinite(raw.abs_ms);
      const absMs = hasAbs
        ? raw.abs_ms
        : (entry.last_known_abs_ms || now());
      // Key on the value the event actually CARRIED, so a clock-less event dedupes stably across
      // repeated appends instead of re-keying on each substituted wall-clock read.
      const key = replayKey(raw, hasAbs ? absMs : null);
      const promptCache = raw.full_prompt;
      if (entry.event_keys.has(key)) {
        if (raw.kind === 'prompt' && !raw.agent_id && (!raw.prompt_origin || raw.prompt_origin === 'human')
          && entry.turn_prompt?.seq === entry.event_keys.get(key)
          && typeof promptCache === 'string') {
          entry.latest_full_prompt = promptCache.slice(0, 4000);
          entry.latest_full_prompt_seq = entry.turn_prompt.seq;
        }
        continue;
      }
      const isPrimary = !raw.agent_id;
      // A child agent's own prompt belongs inside the parent's current generation. Only the
      // primary prompt rolls the task ring to a new turn.
      if (raw.kind === 'prompt' && isPrimary) {
        entry.seen_primary_prompt = true;
        entry.awaiting_turn_boundary = false;
        // 0 (= unknown) when the artifact carried no clock, so the new turn does not claim `now`
        // as its start and then tick a fabricated elapsed for a historical thread.
        const parentPrompt = entry.latest_full_prompt;
        const parentPromptSeq = entry.latest_full_prompt_seq;
        resetTurn(entry, hasAbs ? absMs : 0);
        // A Codex child notification can be represented by a prompt row in the historical
        // feed. It opens that wire generation, but is not a new message from the human.
        if (raw.prompt_origin!=='native_autonomous' && (raw.full_prompt === null || (raw.prompt_origin && raw.prompt_origin !== 'human'))) {
          entry.latest_full_prompt = parentPrompt;
          entry.latest_full_prompt_seq = parentPromptSeq;
        }
      } else if (
        entry.awaiting_turn_boundary &&
        !entry.seen_primary_prompt &&
        isPrimary &&
        TURN_STARTING_KINDS.has(raw.kind)
      ) {
        // Promptless provider: the previous turn ended at a stop and real work has resumed, so this
        // event IS the new turn's t=0 (header note). Only reached while no primary prompt has ever
        // been seen on this ring — a prompt-delivering provider keeps the prompt as its anchor.
        entry.awaiting_turn_boundary = false;
        resetTurn(entry, hasAbs ? absMs : 0);
        restateMeta(absMs, hasAbs);
      } else if (!entry.t0_abs_ms && hasAbs && !coworkBrowserModelAppendRows.has(raw)) {
        // Pre-prompt events (SessionStart meta): seed t0 so t stays 0-based.
        entry.t0_abs_ms = absMs;
      }
      if (raw.kind === 'stop' && isPrimary) entry.awaiting_turn_boundary = true;
      if (hasAbs && !coworkBrowserModelAppendRows.has(raw)) {
        entry.last_known_abs_ms = preserveKnownClock ? Math.max(entry.last_known_abs_ms, absMs) : absMs;
      }
      if (raw.kind === 'meta' && isPrimary) {
        const { abs_ms: metaAbs, ...metaPayload } = raw;
        void metaAbs;
        entry.last_primary_meta = metaPayload;
      }
      if (raw.kind === 'prompt' && isPrimary && (!raw.prompt_origin || raw.prompt_origin === 'human')
        && typeof promptCache === 'string') {
        entry.latest_full_prompt = promptCache.slice(0, 4000);
      }
      pushEvent(raw, absMs, key);
      if (raw.kind === 'prompt' && isPrimary && (!raw.prompt_origin || raw.prompt_origin === 'human')
        && typeof promptCache === 'string') entry.latest_full_prompt_seq = entry.turn_prompt.seq;
      if (raw.kind === 'prompt' && isPrimary && (!raw.prompt_origin || raw.prompt_origin === 'human') && hasAbs && typeof raw.full_prompt === 'string'
        && raw.full_prompt.trim() && onPrimaryPrompt) {
        try { onPrimaryPrompt(String(taskId || ''), { abs_ms: absMs, turn_id: entry.turn_id,
          browser_turn_id: raw.browser_turn_id, prompt_time_basis: raw.prompt_time_basis }); }
        catch { /* a display observer cannot interrupt the feed */ }
      }
    }
    if (appended) notify(taskId, entry);
    return appended;
  }

  /**
   * Retain the platform's child-agent lifecycle separately from the event vocabulary. This lets
   * a hook-only SubagentStart/SubagentStop create an honest disclosure even when it carries no
   * renderable message or tool event.
   */
  function observeSubagent(taskId, observation) {
    if (!observation || !observation.id) return null;
    const entry = ensure(taskId);
    const id = String(observation.id);
    const previous = entry.subagents.get(id) || {
      id,
      name: '',
      type: '',
      state: 'working',
      first_ms: Number.isFinite(observation.abs_ms) ? observation.abs_ms : now(),
      last_ms: 0,
      order: entry.subagents.size,
    };
    // Private negative metadata fence only; the lifecycle observation itself remains unchanged.
    let metadataFences=claudeChildNativeFences.get(entry);
    if(!metadataFences){metadataFences={binding:null,children:new Map()};claudeChildNativeFences.set(entry,metadataFences);}
    if(!metadataFences.children.has(id)&&metadataFences.children.size<256)metadataFences.children.set(id,{done:-Infinity,cutoff:-Infinity});
    const metadataFence=metadataFences.children.get(id);
    if(metadataFence&&Number.isFinite(observation.abs_ms)){
      if(observation.state==='working'&&previous.state==='done'&&observation.abs_ms>previous.last_ms)
        metadataFence.cutoff=Math.max(metadataFence.cutoff,metadataFence.done,previous.last_ms);
      if(observation.state==='done')metadataFence.done=Math.max(metadataFence.done,observation.abs_ms);
    }
    const sdkOwned = /^cse_[A-Za-z0-9]{1,160}$/.test(observation.cowork_session || '')
      && typeof observation.cowork_query === 'string' && observation.cowork_query
      && typeof observation.cowork_binding === 'string' && observation.cowork_binding;
    // A retained SDK poll cannot replace a newer independent native observation.
    if (sdkOwned && previous.current_independent_observation === true && Number.isFinite(observation.abs_ms)
      && previous.last_ms > observation.abs_ms) return previous;
    let typeDerived = childTypeDerivedNames.get(entry);
    if (!typeDerived) { typeDerived = new Set(); childTypeDerivedNames.set(entry, typeDerived); }
    const observedName = String(observation.name || '').trim();
    const observedFromType = observation.name_from_type === true;
    // A placeholder may fill an empty or placeholder name; it never replaces a native name.
    const takeName = !!observedName && (!observedFromType || !previous.name || typeDerived.has(id));
    const next = {
      ...previous,
      name: takeName ? observedName : String(previous.name || '').trim(),
      type: String(observation.type || previous.type || '').trim(),
      state:
        observation.state === 'done' || observation.state === 'blocked'
        || observation.state === 'working' || observation.state === 'cancelled' || observation.state === 'unknown'
          ? observation.state
          : previous.state,
      last_ms: Number.isFinite(observation.abs_ms) ? observation.abs_ms : now(),
    };
    // The parent's own native spawn record clock (grok subagent_spawned agentTimestampMs): the
    // child's clock begins there whenever it is retained, regardless of when the watch linked.
    if (Number.isFinite(observation.native_spawn_ms) && observation.native_spawn_ms > 0)
      next.native_spawn_ms = Math.min(Number.isFinite(previous.native_spawn_ms) ? previous.native_spawn_ms : Infinity, observation.native_spawn_ms);
    // Independence is explicit provenance, never inferred from an untagged cached state.
    delete next.independent_source;
    delete next.name_from_type;
    if (takeName) { if (observedFromType) typeDerived.add(id); else typeDerived.delete(id); }
    if (typeof observation.independent_source === 'string'
      && /^[a-z][a-z0-9-]{1,159}$/.test(observation.independent_source)
      && Number.isFinite(observation.abs_ms) && observation.abs_ms > 0)
      next.independent_source = observation.independent_source;
    if (sdkOwned) {
      next.current_independent_observation = false;
      next.current_independent_name = false;
      for (const key of ['cowork_session', 'cowork_query', 'cowork_binding']) next[key] = observation[key];
      if (['retained_history', 'open_native_stream'].includes(observation.cowork_native_state_scope)) {
        next.cowork_native_state_scope = observation.cowork_native_state_scope;
        next.cowork_lifecycle_available = observation.cowork_lifecycle_available === true;
      }
      if (Number.isFinite(observation.cowork_native_first_ms) && observation.cowork_native_first_ms > 0) next.first_ms = observation.cowork_native_first_ms;
    } else {
      if (typeof observation.independent_source === 'string' && /^[a-z][a-z0-9-]{1,159}$/.test(observation.independent_source)
        && Number.isFinite(observation.abs_ms) && observation.abs_ms > 0
        && (previous.cowork_binding || entry.code_children.has(id) || [...entry.events, ...entry.thread_events].some(event =>
          event.cowork_session && (event.agent_id === id || event.cowork_tool_id === id)
          || event.code_session && event.agent_id === id))) next.current_independent_observation = true;
      else delete next.current_independent_observation;
      if (next.current_independent_observation === true) next.current_independent_name = (Object.hasOwn(observation, 'name') && typeof observation.name === 'string' && !!observation.name.trim() && !observedFromType) || previous.current_independent_name === true;
      else delete next.current_independent_name;
      for (const key of ['cowork_session', 'cowork_query', 'cowork_binding', 'cowork_native_state_scope', 'cowork_lifecycle_available']) delete next[key];
    }
    entry.subagents.set(id, next);
    notify(taskId, entry);
    return next;
  }

  function subagentSnapshot(taskId) {
    const entry = ensure(taskId);
    reconcileCoworkBrowserChildModels(taskId);
    const agents = new Map(entry.subagents);
    for (const [id, own] of entry.codex_chrome_children || []) {
      const independent = agents.get(id);
      agents.set(id, own.source_available === false ? {
        ...independent, id, name: independent?.name || '', type: independent?.type || '',
        state: independent?.last_ms >= own.native_child_started_ms ? independent.state : 'unknown',
        first_ms: own.first_ms, last_ms: own.last_ms, order: own.order,
        native_child_started_ms: own.native_child_started_ms,
      } : { ...independent, ...own });
    }
    for (const [id, own] of entry.code_children || []) {
      const independent = agents.get(id);
      const newer = independent?.independent_source && independent.last_ms > own.last_ms;
      const combined = newer ? { ...own, ...independent, current_independent_observation: true }
        : { ...independent, ...own, current_independent_observation: false };
      if (!newer) delete combined.independent_source;
      agents.set(id, combined);
    }
    for (const [id,own] of entry.agy_retained_children || []) {
      const independent=agents.get(id),sourceCurrent=agyRetainedSourceCurrent(own);
      const newer=!!independent?.independent_source && independent.last_ms>own.last_ms;
      agents.set(id,newer ? {...own,...independent,source_available:sourceCurrent,current_independent_observation:true}
        : {...independent,...own,state:sourceCurrent?'done':'unknown',source_available:sourceCurrent,current_independent_observation:false});
    }
    return Array.from(agents.values())
      .sort((a, b) => a.order - b.order)
      .map((agent) => ({ ...agent }));
  }

  const agyRetainedSourceLeases = new WeakMap();
  const AGY_RETAINED_SOURCE = 'agy-native-retained-child-completion';
  const agySha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  const agyId = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
  function markAgyNestedChild(taskId, childId) {
    if (!agyId(childId)) return false;
    const entry = ensure(taskId);
    let ids = agyNestedChildMarks.get(entry);
    if (!ids) {
      ids = new Map();
      agyNestedChildMarks.set(entry, ids);
    }
    // In addition to the retained thread, allow one native graph's marks before it produces rows.
    // When full, forget only earlier marks whose observations and history have already left the ring.
    const limit = maxThreadEvents + 24;
    if (!ids.has(childId) && ids.size >= limit) {
      const retained = new Set(entry.thread_events.map(event => event.agent_id));
      for (const [id, turn] of ids) {
        if (turn !== entry.turn_id && !retained.has(id) && !entry.subagents.has(id)) ids.delete(id);
      }
      if (ids.size >= limit) return false;
    }
    const firstMark = !ids.has(childId);
    ids.set(childId, entry.turn_id);
    if (firstMark) notify(taskId, entry);
    return true;
  }

  function agyRetainedSourceCurrent(own) {
    const current=agyRetainedSourceLeases.get(own);
    try{return own.source_available===true && typeof current==='function' && current()===true;}catch{return false;}
  }
  function agyRetainedRingCurrent(taskId,entry,expected) {
    try{return !!entry && entry===expected.ringEntry && entry.turn_id===expected.turnId
      && entry===byTaskId.get(String(taskId||'')) && typeof expected.current==='function' && expected.current()===true
      && entry===byTaskId.get(String(taskId||'')) && entry.turn_id===expected.turnId;}catch{return false;}
  }
  function validAgyRetainedProjection(p) {
    return p?.source===AGY_RETAINED_SOURCE && p.mode==='retained-history' && agyId(p.agent_id) && agyId(p.parent_session_id)
      && p.agent_id!==p.parent_session_id && ['binding','parent_query_sha256','query_sha256','parent_source_sha256','source_sha256'].every(key=>agySha(p[key]))
      && Number.isSafeInteger(p.native_started_ms) && p.native_started_ms>0
      && Number.isSafeInteger(p.native_last_ms) && p.native_last_ms>=p.native_started_ms
      && Number.isSafeInteger(p.native_terminal_ms) && p.native_terminal_ms>=p.native_last_ms
      && ['hook-process-wall-clock','same-host-hook-receipt'].includes(p.native_clock_basis)
      && typeof p.stop_text==='string' && p.stop_text.length>0 && p.stop_text.length<=require('./live_turn_normalizer').CAPS.stopText;
  }
  function observeAgyRetainedChildCompletion(taskId,p,expected={}) {
    const entry=byTaskId.get(String(taskId||''));
    if(!validAgyRetainedProjection(p)||!agyRetainedRingCurrent(taskId,entry,expected))return false;
    const prior=entry.agy_retained_children.get(p.agent_id);
    if(prior && (p.native_terminal_ms<prior.last_ms || prior.source_available!==false
      && (p.binding!==prior.binding || p.query_sha256!==prior.query_sha256 || p.parent_query_sha256!==prior.parent_query_sha256)))return false;
    if(!prior && entry.agy_retained_children.size>=maxEventsPerTurn)return false;
    if(!agyRetainedRingCurrent(taskId,entry,expected))return false;
    const own={id:p.agent_id,agy_retained_completion_source:AGY_RETAINED_SOURCE,parent_session_id:p.parent_session_id,
      binding:p.binding,query_sha256:p.query_sha256,parent_query_sha256:p.parent_query_sha256,
      source_sha256:p.source_sha256,parent_source_sha256:p.parent_source_sha256,
      first_ms:p.native_started_ms,last_ms:p.native_terminal_ms,native_last_ms:p.native_last_ms,
      state:'done',source_available:true,mode:'retained-history',native_clock_basis:p.native_clock_basis,
      order:prior?.order??entry.subagents.get(p.agent_id)?.order??entry.subagents.size+entry.agy_retained_children.size};
    agyRetainedSourceLeases.set(own,()=>agyRetainedRingCurrent(taskId,entry,expected));
    entry.agy_retained_children.set(p.agent_id,own);
    append(taskId,[{kind:'stop',agent_id:p.agent_id,text:p.stop_text,abs_ms:p.native_terminal_ms,
      agy_child_terminal_source:AGY_RETAINED_SOURCE,agy_child_terminal_binding:p.binding,
      agy_child_parent_session:p.parent_session_id,agy_child_terminal_query:p.query_sha256,agy_child_parent_query:p.parent_query_sha256,
      agy_child_terminal_source_sha256:p.source_sha256,agy_child_parent_source_sha256:p.parent_source_sha256,
      agy_child_terminal_native_ms:p.native_terminal_ms,agy_child_terminal_mode:'retained-history'}]);
    return true;
  }
  function clearAgyRetainedChildCompletion(taskId,p,expected={}) {
    const entry=byTaskId.get(String(taskId||''));
    if(!entry||p?.source!==AGY_RETAINED_SOURCE||!agyRetainedRingCurrent(taskId,entry,expected))return false;
    const own=entry.agy_retained_children.get(p.agent_id);
    if(own && (own.binding!==p.binding || own.query_sha256!==p.query_sha256 || own.parent_query_sha256!==p.parent_query_sha256))return false;
    const matches=row=>row.agent_id===p.agent_id && row.kind==='stop' && row.manual!==true && row.source!=='manual'
      && row.agy_child_terminal_source===AGY_RETAINED_SOURCE && row.agy_child_terminal_binding===p.binding
      && row.agy_child_terminal_query===p.query_sha256 && row.agy_child_parent_query===p.parent_query_sha256;
    const seqs=new Set([...entry.events,...entry.thread_events].filter(matches).map(row=>row.seq));
    if(!own&&!seqs.size)return false;
    if(!agyRetainedRingCurrent(taskId,entry,expected))return false;
    if(own){entry.agy_retained_children.set(p.agent_id,{...own,state:'unknown',source_available:false});agyRetainedSourceLeases.delete(own);}
    entry.events=entry.events.filter(row=>!seqs.has(row.seq));entry.thread_events=entry.thread_events.filter(row=>!seqs.has(row.seq));
    for(const seq of seqs)entry.event_abs_ms.delete(seq);
    for(const [key,seq]of entry.event_keys)if(seqs.has(seq))entry.event_keys.delete(key);
    entry.base_seq=entry.events.length?entry.events[0].seq:entry.next_seq;entry.content_reset_seq=entry.next_seq++;notify(taskId,entry);return true;
  }

  // Code SDK state is reacquired under its current source lease. Legacy observations
  // remain diagnostic, but an async launch acknowledgement cannot certify completion.
  function codeChildLease(taskId, entry, expected) {
    try {
      return !!entry && entry === expected.ringEntry && entry.turn_id === expected.turnId
        && typeof expected.current === 'function' && expected.current() === true
        && entry === byTaskId.get(String(taskId || '')) && entry === expected.ringEntry
        && entry.turn_id === expected.turnId;
    } catch { return false; }
  }
  function validCodeChildProjection(projection) {
    const id = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value);
    if (!projection
      || projection.code_state_source !== 'code-native-sdk-task'
      || !id(projection.agent_id) || !/^session_[A-Za-z0-9_-]{1,180}$/.test(projection.code_session || '')
      || !id(projection.code_query_id) || !id(projection.code_task_id)
      || !id(projection.launch_event_id) || !/^\d{1,20}$/.test(String(projection.launch_seq || ''))
      || !Number.isInteger(projection.code_tab_id) || projection.code_tab_id <= 0
      || !/^[a-f0-9]{64}$/.test(projection.code_binding || '')
      || !Number.isSafeInteger(projection.code_task_generation_start) || projection.code_task_generation_start <= 0
      || !Number.isSafeInteger(projection.abs_ms) || projection.abs_ms < projection.code_task_generation_start
      || !['unknown','working','blocked','done','cancelled'].includes(projection.state)) return false;
    return true;
  }
  function observeCodeChildState(taskId, projection, expected = {}) {
    const entry = byTaskId.get(String(taskId || ''));
    if (!codeChildLease(taskId, entry, expected) || !validCodeChildProjection(projection)) return false;
    if (!entry.code_children.has(projection.agent_id) && entry.code_children.size >= maxEventsPerTurn) return false;
    const prior = entry.code_children.get(projection.agent_id);
    if (prior && (projection.code_task_generation_start < prior.code_task_generation_start
      || projection.code_task_generation_start === prior.code_task_generation_start
        && (projection.abs_ms < prior.last_ms || projection.code_binding !== prior.code_binding
          && (prior.source_available !== false || ['code_session','code_tab_id','code_query_id','code_task_id','launch_event_id','launch_seq']
            .some(key => projection[key] !== prior[key]))))) return false;
    if (!codeChildLease(taskId, entry, expected)) return false;
    entry.code_children.set(projection.agent_id, {
      id: projection.agent_id,
      code_session: projection.code_session, code_tab_id: projection.code_tab_id,
      code_query_id: projection.code_query_id, code_binding: projection.code_binding,
      code_task_id: projection.code_task_id, code_task_generation_start: projection.code_task_generation_start,
      code_state_source: projection.code_state_source,
      launch_event_id: projection.launch_event_id, launch_seq: projection.launch_seq,
      state: projection.state,
      first_ms: projection.code_task_generation_start, last_ms: projection.abs_ms,
      source_available: true,
      order: prior?.order ?? entry.subagents.get(projection.agent_id)?.order ?? entry.subagents.size + entry.code_children.size,
    });
    notify(taskId, entry);
    return true;
  }
  function clearCodeChildState(taskId, scope, expected = {}) {
    const entry = byTaskId.get(String(taskId || ''));
    if (!codeChildLease(taskId, entry, expected) || scope?.source !== 'code-native-sdk-task'
      || !/^[a-f0-9]{64}$/.test(scope.code_binding || '')) return false;
    const own = entry.code_children.get(scope.agent_id);
    if (!own || own.code_binding !== scope.code_binding || own.source_available === false
      || !codeChildLease(taskId, entry, expected)) return false;
    entry.code_children.set(scope.agent_id, { ...own, state: 'unknown', source_available: false });
    notify(taskId, entry);
    return true;
  }

  // This contribution is reacquired from the exact native parent/child rollouts;
  // it is never restored as current just because a cached body survived restart.
  const chromeChildSource = 'codex-native-chrome-child-rollout';
  const nativeUuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  function chromeChildLease(taskId, entry, expected) {
    if (!entry || entry !== expected.ringEntry || entry.turn_id !== expected.turnId
      || typeof expected.current !== 'function') return false;
    try {
      return expected.current() === true && entry === byTaskId.get(String(taskId || '')) && entry === expected.ringEntry
        && entry.turn_id === expected.turnId;
    } catch { return false; }
  }
  function chromeChildVisible(entry, event) {
    if (event.source !== chromeChildSource) return true;
    const own = entry.codex_chrome_children?.get(event.agent_id);
    return !!own && own.source_available !== false && event.codex_chrome_child_binding === own.codex_chrome_child_binding
      && event.native_child_turn_id === own.native_child_turn_id;
  }
  function removeChromeChildRows(entry, scope) {
    const owned = e => e.source === chromeChildSource && e.agent_id === scope.childId
      && (!scope.binding || e.codex_chrome_child_binding === scope.binding);
    const removed = new Set([...entry.events, ...entry.thread_events].filter(owned).map(e => e.seq));
    entry.events = entry.events.filter(e => !removed.has(e.seq));
    entry.thread_events = entry.thread_events.filter(e => !removed.has(e.seq));
    for (const seq of removed) entry.event_abs_ms.delete(seq);
    for (const [key, seq] of entry.event_keys) if (removed.has(seq)) entry.event_keys.delete(key);
    return removed.size;
  }
  function observeCodexChromeChild(taskId, projection, expected = {}) {
    const entry = byTaskId.get(String(taskId || ''));
    if (!chromeChildLease(taskId, entry, expected) || !nativeUuid.test(projection?.childId || '')
      || !nativeUuid.test(projection.childTurn || '') || !/^[a-f0-9]{64}$/.test(projection.binding || '')
      || !Number.isSafeInteger(projection.startedMs) || projection.startedMs <= 0
      || !Number.isSafeInteger(projection.terminalMs) || projection.terminalMs < 0
      || !Array.isArray(projection.events) || projection.events.length > maxEventsPerTurn
      || !projection.events.length || projection.events.some(e => e.source !== chromeChildSource
        || e.agent_id !== projection.childId || e.codex_chrome_child_binding !== projection.binding
        || e.native_child_turn_id !== projection.childTurn || !Number.isFinite(e.abs_ms)
        || e.abs_ms < projection.startedMs || !['meta','tool_start','tool_end','note','stop'].includes(e.kind))) return false;
    const stops = projection.events.filter(e => e.kind === 'stop');
    if (projection.terminalMs ? stops.length !== 1 || stops[0].abs_ms !== projection.terminalMs : stops.length) return false;
    const previous = entry.codex_chrome_children.get(projection.childId);
    if (previous && previous.codex_chrome_child_binding !== projection.binding
      && projection.startedMs <= previous.native_child_started_ms) return false;
    const cachedDifferent = [...entry.events, ...entry.thread_events].some(e => e.source === chromeChildSource
      && e.agent_id === projection.childId && e.codex_chrome_child_binding !== projection.binding);
    if (cachedDifferent) {
      removeChromeChildRows(entry, { childId: projection.childId });
      entry.content_reset_seq = entry.next_seq++;
    }
    entry.codex_chrome_children.set(projection.childId, {
      id: projection.childId, name: String(projection.nickname || projection.agentPath || '').slice(0,200),
      type: String(projection.role || '').slice(0,160), state: projection.terminalMs ? 'done' : 'working',
      first_ms: projection.startedMs, last_ms: projection.terminalMs || projection.startedMs,
      order: previous?.order ?? entry.subagents.get(projection.childId)?.order ?? entry.subagents.size + entry.codex_chrome_children.size,
      source: chromeChildSource, source_available: true, codex_chrome_child_binding: projection.binding,
      native_child_turn_id: projection.childTurn, native_child_started_ms: projection.startedMs,
    });
    append(taskId, projection.events);
    notify(taskId, entry);
    return true;
  }
  function clearCodexChromeChild(taskId, scope, expected = {}) {
    const entry = byTaskId.get(String(taskId || ''));
    if (!chromeChildLease(taskId, entry, expected) || !nativeUuid.test(scope?.childId || '')
      || !/^[a-f0-9]{64}$/.test(scope.binding || '')) return false;
    const own = entry.codex_chrome_children.get(scope.childId);
    const removed = removeChromeChildRows(entry, scope);
    const matched = own?.codex_chrome_child_binding === scope.binding && own.source_available !== false;
    if (matched) entry.codex_chrome_children.set(scope.childId, {
      ...own, name: '', type: '', state: 'unknown', source_available: false,
    });
    if (removed || matched) {
      entry.content_reset_seq = entry.next_seq++;
      notify(taskId, entry);
    }
    return !!(removed || matched);
  }

  function threadSnapshot(taskId) {
    const entry = ensure(taskId);
    reconcileAgyChildToolResults(entry);
    reconcileCoworkBrowserChildModels(taskId);
    return {
      base_seq: entry.thread_events.length ? entry.thread_events[0].seq : entry.next_seq,
      head_seq: entry.next_seq - 1,
      events: coworkBrowserModelAnchors(entry, entry.thread_events).filter(event => chromeChildVisible(entry, event)).map((event) => ({ ...event })),
    };
  }

  /**
   * Update one retained event without letting the current-turn and full-thread views drift.
   * Sequence, time, and generation identity remain immutable.
   */
  function updateEvent(taskId, seq, patch) {
    if (!Number.isFinite(seq) || !patch || typeof patch !== 'object') return false;
    const entry = ensure(taskId);
    const current = entry.events.find((event) => event && event.seq === seq);
    if (!current) return false;
    const safePatch = { ...patch };
    delete safePatch.seq;
    delete safePatch.t;
    delete safePatch.turn_id;
    delete safePatch.full_prompt;
    Object.assign(current, safePatch);
    const archived = entry.thread_events.find((event) => event && event.seq === seq);
    if (archived) Object.assign(archived, safePatch);
    notify(taskId, entry);
    return true;
  }

  /**
   * A turn's native terminal outcome (lib/live_feed_turn_outcome.js: a cancelled turn ends without a Stop) on that
   * turn's own primary prompt row, in the thread and, for the current turn, in its events, whichever turn it is. Only
   * a primary prompt row takes it, and only a known outcome with its native source and clock, plus a stop reason only
   * when it is one of the fixed codes (lib/live_feed_turn_outcome.js TURN_STOP_REASONS; any other reason is dropped and
   * the cancel itself still marked; a turn once stated with a reason keeps it). A changed row resets the delivered
   * content (content_reset_seq), so a client re-reads the thread. Returns whether a row changed.
   */
  function markTurnOutcome(taskId, seq, outcome) {
    const entry = byTaskId.get(String(taskId || ''));
    if (!entry || !Number.isSafeInteger(seq) || !outcome || outcome.turn_outcome !== 'cancelled'
      || typeof outcome.turn_outcome_source !== 'string' || !/^[a-z0-9-]{1,80}$/.test(outcome.turn_outcome_source)
      || !Number.isFinite(outcome.turn_outcome_ms) || outcome.turn_outcome_ms <= 0) return false;
    const reason = require('./live_feed_turn_outcome').TURN_STOP_REASONS.includes(outcome.turn_outcome_reason)
      ? outcome.turn_outcome_reason : undefined;
    const rows = [...new Set([...entry.events, ...entry.thread_events, entry.turn_prompt])].filter(event => event && event.seq === seq);
    if (!rows.length || rows.some(event => event.kind !== 'prompt' || event.agent_id)) return false;
    const patch = { turn_outcome: outcome.turn_outcome, turn_outcome_source: outcome.turn_outcome_source,
      turn_outcome_ms: outcome.turn_outcome_ms, ...(reason !== undefined ? { turn_outcome_reason: reason } : {}) };
    if (rows.every(event => Object.keys(patch).every(key => event[key] === patch[key]))) return false;
    for (const event of rows) Object.assign(event, patch);
    entry.content_reset_seq = entry.next_seq++;
    notify(taskId, entry);
    return true;
  }

  /**
   * A route whose served turn carries its request only on the binding (Codex Desktop Cloud: lifecycle.prompt_preview,
   * lib/codex_desktop_cloud_feed.js) retains that request in the full thread: one primary prompt row of the CURRENT turn,
   * origin HISTORY_PREVIEW_ORIGIN, in thread_events only. It is never a current-turn row (entry.events, the served
   * `events` and their cursor) nor the turn's anchor (turn_prompt), and a restore leaves it out of both (hydrateTask). It
   * is admitted only as the turn's first retained row (no row of the current turn yet), so the history reads it first and
   * the thread stays in sequence order. Returns whether it was added.
   */
  function retainTurnPromptPreview(taskId, raw) {
    const entry = ensure(taskId);
    if (!raw || raw.kind !== 'prompt' || raw.agent_id || raw.prompt_origin !== HISTORY_PREVIEW_ORIGIN
      || typeof raw.text !== 'string' || !raw.text.trim() || !entry.t0_abs_ms || entry.events.length
      || entry.thread_events.some((event) => event.turn_id === entry.turn_id)) return false;
    const absMs = Number.isFinite(raw.abs_ms) ? raw.abs_ms : entry.t0_abs_ms;
    const { abs_ms, full_prompt, seq, t, turn_id, ...payload } = raw;
    void abs_ms; void full_prompt; void seq; void t; void turn_id;
    const event = { seq: entry.next_seq, t: Math.max(0, absMs - entry.t0_abs_ms), ...payload, turn_id: entry.turn_id };
    entry.next_seq += 1;
    entry.thread_events.push(event);
    entry.event_abs_ms.set(event.seq, absMs);
    while (entry.thread_events.length > maxThreadEvents) {
      const removed = entry.thread_events.shift();
      if (!removed || !Number.isFinite(removed.seq)) continue;
      entry.unproven_prompt_seqs.delete(removed.seq);
      entry.event_abs_ms.delete(removed.seq);
      for (const [eventKey, ownedSeq] of entry.event_keys) if (ownedSeq === removed.seq) entry.event_keys.delete(eventKey);
    }
    notify(taskId, entry);
    return true;
  }

  const agyTerminalSource = 'agy-native-terminal-planner';
  const agyTextDigest = text => require('node:crypto').createHash('sha256').update(text).digest('hex');
  function agyTerminalLease(taskId, entry, expected) {
    try {
      return !!entry && entry === expected.ringEntry && entry === byTaskId.get(String(taskId || ''))
        && entry.turn_id === expected.turnId && typeof expected.current === 'function'
        && expected.current() === true && entry === byTaskId.get(String(taskId || ''))
        && entry === expected.ringEntry && entry.turn_id === expected.turnId;
    } catch { return false; }
  }
  function enrichAgyTerminalText(taskId, p, expected = {}) {
    const entry = byTaskId.get(String(taskId || ''));
    const hex = value => /^[a-f0-9]{64}$/.test(value || '');
    if (!agyTerminalLease(taskId, entry, expected) || p?.source !== agyTerminalSource
      || !Number.isSafeInteger(p.seq) || p.seq <= 0 || !hex(p.binding) || !hex(p.query_sha256)
      || typeof p.text !== 'string' || !p.text.trim() || p.text.length > 8000
      || !Number.isSafeInteger(p.native_invocation_cursor) || p.native_invocation_cursor < 0
      || !Number.isSafeInteger(p.native_planner_step_index) || p.native_planner_step_index < 0
      || !Number.isFinite(p.source_observed_ms) || p.source_observed_ms <= 0
      || typeof p.native_planner_created_at !== 'string' || !Number.isFinite(Date.parse(p.native_planner_created_at))) return false;
    const stop = [...entry.events].reverse().find(e => e.kind === 'stop' && !e.agent_id);
    if (!stop || stop.seq !== p.seq || stop.text) return false;
    const archived = entry.thread_events.find(e => e.seq === p.seq);
    if (!archived || archived.kind !== 'stop' || archived.agent_id || archived.text
      || archived.turn_id !== entry.turn_id || !agyTerminalLease(taskId, entry, expected)
      || stop !== entry.events.find(e => e.seq === p.seq) || stop.text || archived.text) return false;
    const patch = { text: p.text, agy_terminal_text_source: agyTerminalSource,
      agy_terminal_had_text: Object.hasOwn(stop, 'text'),
      agy_terminal_text_binding: p.binding, agy_terminal_text_query_sha256: p.query_sha256,
      agy_terminal_text_sha256: agyTextDigest(p.text), agy_terminal_invocation_cursor: p.native_invocation_cursor,
      agy_terminal_planner_step_index: p.native_planner_step_index,
      agy_terminal_source_observed_ms: p.source_observed_ms,
      agy_terminal_native_planner_created_at: p.native_planner_created_at };
    Object.assign(stop, patch); Object.assign(archived, patch);
    entry.agy_retained_terminal_texts?.delete(p.seq);
    entry.content_reset_seq = entry.next_seq++;
    notify(taskId, entry);
    return true;
  }
  // A cold restore withholds a cached terminal text (stripAgyTerminalText below) until its source is
  // reacquired. After an Orchestra restart, or once the in-memory hook tap has aged a finished turn's own
  // hook rows out, the hook bracket that first qualified it is gone for good, so the AGY tail re-verifies
  // the archived statement against the native transcript instead (live_agy_tail_adapter retainTerminalText).
  // The exact archived statement is held privately on the restored entry for that (in memory only: never
  // served or re-archived; the re-verified Stop is archived again with its tags once enriched).
  const AGY_RETAINED_TERMINAL_KEYS = Object.freeze(['agy_terminal_text_source', 'agy_terminal_had_text',
    'agy_terminal_text_binding', 'agy_terminal_text_query_sha256', 'agy_terminal_text_sha256',
    'agy_terminal_invocation_cursor', 'agy_terminal_planner_step_index', 'agy_terminal_source_observed_ms',
    'agy_terminal_native_planner_created_at']);
  function agyRetainedTerminalStatement(event) {
    const hex = value => /^[a-f0-9]{64}$/.test(value || '');
    if (event?.kind !== 'stop' || event.agent_id || event.agy_terminal_text_source !== agyTerminalSource
      || typeof event.text !== 'string' || !event.text.trim() || event.text.length > 8000
      || agyTextDigest(event.text) !== event.agy_terminal_text_sha256
      || !hex(event.agy_terminal_text_binding) || !hex(event.agy_terminal_text_query_sha256)
      || typeof event.agy_terminal_had_text !== 'boolean'
      || !Number.isSafeInteger(event.agy_terminal_invocation_cursor) || event.agy_terminal_invocation_cursor < 0
      || !Number.isSafeInteger(event.agy_terminal_planner_step_index) || event.agy_terminal_planner_step_index < 0
      || !Number.isFinite(event.agy_terminal_source_observed_ms) || event.agy_terminal_source_observed_ms <= 0
      || typeof event.agy_terminal_native_planner_created_at !== 'string'
      || !Number.isFinite(Date.parse(event.agy_terminal_native_planner_created_at))) return null;
    return Object.freeze(Object.fromEntries([['text', event.text], ...AGY_RETAINED_TERMINAL_KEYS.map(key => [key, event[key]])]));
  }
  // The held statement of the current turn's latest own Stop, as an enrichAgyTerminalText projection, or
  // null when that Stop is not the held one or already carries a text (an independent value wins).
  function agyRetainedTerminalText(taskId) {
    const entry = byTaskId.get(String(taskId || ''));
    const stop = entry && [...entry.events].reverse().find(e => e.kind === 'stop' && !e.agent_id);
    const held = stop && entry.agy_retained_terminal_texts?.get(stop.seq);
    if (!held || stop.text || stop.agy_terminal_text_source) return null;
    return Object.freeze({ seq: stop.seq, text: held.text, binding: held.agy_terminal_text_binding,
      query_sha256: held.agy_terminal_text_query_sha256, native_invocation_cursor: held.agy_terminal_invocation_cursor,
      native_planner_step_index: held.agy_terminal_planner_step_index, source: agyTerminalSource,
      source_observed_ms: held.agy_terminal_source_observed_ms,
      native_planner_created_at: held.agy_terminal_native_planner_created_at, retained: true });
  }
  // The native transcript refuted the held statement: it is no longer held for re-verification.
  function dropAgyRetainedTerminalText(taskId, seq) {
    const entry = byTaskId.get(String(taskId || ''));
    return !!entry?.agy_retained_terminal_texts?.delete(seq);
  }
  function stripAgyTerminalText(event) {
    if (event?.kind !== 'stop' || event.agent_id || event.agy_terminal_text_source !== agyTerminalSource) return false;
    // Another attributable source may have replaced this text through updateEvent.
    // Retire our obsolete tags while preserving that independent replacement.
    if (typeof event.text === 'string' && agyTextDigest(event.text) === event.agy_terminal_text_sha256) {
      if (event.agy_terminal_had_text === true) event.text = '';
      else delete event.text;
    }
    for (const key of Object.keys(event)) if (key.startsWith('agy_terminal_')) delete event[key];
    return true;
  }
  function clearAgyTerminalText(taskId, scope, expected = {}) {
    const entry = byTaskId.get(String(taskId || ''));
    if (!agyTerminalLease(taskId, entry, expected) || !Number.isSafeInteger(scope?.seq)
      || !/^[a-f0-9]{64}$/.test(scope.binding || '') || !/^[a-f0-9]{64}$/.test(scope.text_sha256 || '')) return false;
    const rows = [...new Set([...entry.events, ...entry.thread_events])].filter(e => e.seq === scope.seq
      && e.kind === 'stop' && !e.agent_id && e.agy_terminal_text_source === agyTerminalSource
      && e.agy_terminal_text_binding === scope.binding && e.agy_terminal_text_sha256 === scope.text_sha256
      && agyTextDigest(e.text || '') === scope.text_sha256);
    if (!rows.length || !agyTerminalLease(taskId, entry, expected)) return false;
    let changed = false;
    for (const event of rows) {
      if (event.agy_terminal_text_binding === scope.binding && agyTextDigest(event.text || '') === scope.text_sha256)
        changed = stripAgyTerminalText(event) || changed;
    }
    if (changed) { entry.content_reset_seq = entry.next_seq++; notify(taskId, entry); }
    return changed;
  }

  // A tool adapter proves its own rows were redacted before retiring private
  // replay keys. Keep the metadata/count rows and every other source's keys.
  function clearRevokedClaudeToolReplayKeys(taskId, seqs, conversationId) {
    if (typeof taskId !== 'string' || !taskId || typeof conversationId !== 'string' || !conversationId
      || !(Array.isArray(seqs) || seqs instanceof Set)) return 0;
    const entry = byTaskId.get(taskId);
    if (!entry) return 0;
    const requested = new Set([...seqs].filter(seq => Number.isInteger(seq) && seq > 0));
    const owned = new Set([...entry.events, ...entry.thread_events].filter(event => requested.has(event.seq)
      && ['tool_start', 'tool_end'].includes(event.kind) && !event.agent_id
      && event.claude_tool_conversation_id === conversationId && event.claude_tool_content === false && !event.detail).map(event => event.seq));
    let count = 0;
    for (const [key, seq] of entry.event_keys) if (owned.has(seq)) { entry.event_keys.delete(key); count++; }
    if (count) notify(taskId, entry);
    return count;
  }

  // Consent/source loss may revoke bodies older than the current FIFO window.
  // Preserve native identity, clocks and independently allowed metadata; discard
  // only this adapter's text and its private prompt/replay-key copies.
  function clearBrowserStreamContent(taskId, scope = {}) {
    const entry = byTaskId.get(String(taskId || ''));
    if (!entry) return 0;
    const rows = new Set([...entry.events, ...entry.thread_events, entry.turn_prompt].filter(Boolean));
    const cleared = new Set();
    const withdrawnRows = new Set();
    for (const event of rows) {
      // The claude.ai chat-tree adapter's tool rows (lib/browser_claude_chat_tree_adapter.js, claude_tree_tool_id) go with their turn's
      // prompt, note and stop: their detail (the call's input) is the conversation's content.
      const chatTreeTool = ['tool_start', 'tool_end'].includes(event.kind) && Object.hasOwn(event, 'claude_tree_tool_id');
      const chatGptHistoryTool = event.kind === 'tool_end' && event.browser_stream_provider === 'chatgpt'
        && event.browser_stream_content === true && nativeUuid.test(event.chatgpt_history_tool_id || '');
      const browserHistoryQuestion = event.browser_stream_content === true && event.history_only === true
        && ((event.browser_stream_provider === 'chatgpt' && event.kind === 'gate_open' && event.question_source === 'chatgpt-browser-native-fixed-choice')
          || (event.browser_stream_provider === 'gemini' && event.kind === 'note' && event.question_source === 'gemini-browser-native-guided-quiz'));
      if (event.agent_id || !(['prompt', 'note', 'stop'].includes(event.kind) || chatTreeTool || chatGptHistoryTool || browserHistoryQuestion)) continue;
      const stamped = event.browser_stream_content === true || event.browser_stream_revoked === true;
      const legacy = !Object.hasOwn(event, 'browser_stream_content') && typeof event.browser_turn_id === 'string';
      if (!stamped && !legacy) continue;
      if (stamped && scope.binding && event.browser_stream_binding !== scope.binding) continue;
      // Every binding of one source (the claude.ai chat-tree adapter takes over all rows it served on this task, at any tab or epoch).
      if (typeof scope.binding_prefix === 'string' && (!stamped || !String(event.browser_stream_binding || '').startsWith(scope.binding_prefix))) continue;
      if (stamped && scope.provider && event.browser_stream_provider !== scope.provider) continue;
      if (stamped && scope.conversation_id && event.browser_stream_conversation_id !== scope.conversation_id) continue;
      if (stamped && Number.isInteger(scope.tab_id) && event.browser_stream_tab_id !== scope.tab_id) continue;
      if (stamped && scope.except_epoch != null && event.browser_stream_epoch === scope.except_epoch) continue;
      // Only these turns of the source (the claude.ai chat-tree adapter withdraws the turns the page's branch left): never a
      // legacy row, which states no source to scope it by.
      if (Array.isArray(scope.browser_turn_ids) && (!stamped || !scope.browser_turn_ids.includes(event.browser_turn_id))) continue;
      // These rows have no independently authorized part. Drop the entire call or question.
      if (chatGptHistoryTool || browserHistoryQuestion) {
        withdrawnRows.add(event.seq);
        cleared.add(event.seq);
        continue;
      }
      if (event.text || event.detail || event.command || event.questions?.length || Object.keys(event.answers||{}).length || entry.latest_full_prompt_seq === event.seq) cleared.add(event.seq);
      // A chat-tree row this withdrawal clears loses its replay key whatever it held (a tool_end has no detail, a call no input, a
      // reply no text): the same read served again under the same binding (an eviction restore) serves it again, never only part of it.
      if (event.browser_stream_content === true && Object.hasOwn(event, 'claude_tree_human_uuid')) cleared.add(event.seq);
      Object.assign(event, { text: '', detail: '', command: '', questions: [], answers: {},
        browser_stream_content: false, browser_stream_revoked: true });
      if (event.kind === 'prompt') entry.unproven_prompt_seqs.add(event.seq);
      if (entry.latest_full_prompt_seq === event.seq) { entry.latest_full_prompt = ''; entry.latest_full_prompt_seq = 0; }
    }
    if (withdrawnRows.size) {
      entry.events = entry.events.filter(event => !withdrawnRows.has(event.seq));
      entry.thread_events = entry.thread_events.filter(event => !withdrawnRows.has(event.seq));
      for (const seq of withdrawnRows) entry.event_abs_ms.delete(seq);
      entry.base_seq = entry.events[0]?.seq ?? entry.next_seq;
      entry.content_reset_seq = entry.next_seq++;
    }
    for (const [key, seq] of entry.event_keys) if (cleared.has(seq)) entry.event_keys.delete(key);
    if (cleared.size) { entry.browser_content_epoch = (entry.browser_content_epoch || 0) + 1; notify(taskId, entry); }
    return cleared.size;
  }

  // Only Design's primary body rows; source metadata, children and manual
  // notes keep their independent permissions and identity.
  function clearDesignSourceContent(taskId, scope = {}) {
    const entry=byTaskId.get(String(taskId||''));
    if (!entry || typeof scope.conversation_id!=='string' || !scope.conversation_id.startsWith('design:')) return 0;
    const owned=new Set(),cleared=new Set(),children=new Set();
    for(const event of new Set([...entry.events,...entry.thread_events,entry.turn_prompt].filter(Boolean))) {
      let tab=event.design_tab_id;
      if(!Number.isInteger(tab) && typeof event.design_binding==='string') {
        try {const parts=JSON.parse(event.design_binding);if(Array.isArray(parts) && parts[0]===scope.conversation_id && Number.isInteger(parts[1]))tab=parts[1];} catch {}
      }
      if(event.design_conversation_id!==scope.conversation_id
        || event.design_content!==true && event.design_agent_name_content!==true && event.design_revoked!==true && !(event.design_content===false && typeof event.design_binding==='string')
        || scope.binding && event.design_binding!==scope.binding
        || Number.isInteger(scope.tab_id) && tab!==scope.tab_id
        || scope.except_epoch!=null && event.design_body_epoch===scope.except_epoch) continue;
      owned.add(event.seq);
      if(event.agent_id) children.add(event.agent_id);
      if(event.design_revoked!==true || ['text','detail','command','active','full_prompt','agent_name','task'].some(key=>!!event[key])
        || event.questions?.length || Object.keys(event.answers||{}).length || event.native_todo_items?.length
        || entry.latest_full_prompt_seq===event.seq)cleared.add(event.seq);
      for(const key of ['text','detail','command','active','full_prompt','agent_name','task']) if(Object.hasOwn(event,key))event[key]='';
      event.questions=[];event.answers={};event.native_todo_items=[];event.design_content=false;event.design_agent_name_content=false;event.design_revoked=true;
      if(event.kind==='prompt')entry.unproven_prompt_seqs.add(event.seq);
      if(entry.latest_full_prompt_seq===event.seq){entry.latest_full_prompt='';entry.latest_full_prompt_seq=0;}
    }
    for(const [key,seq]of entry.event_keys)if(owned.has(seq)){entry.event_keys.delete(key);cleared.add(seq);}
    for(const id of children) {
      const child=entry.subagents.get(id);
      if(child)for(const key of ['name','prompt','description'])if(child[key]){child[key]='';cleared.add('child:'+id);}
    }
    if(cleared.size){entry.browser_content_epoch=(entry.browser_content_epoch||0)+1;notify(taskId,entry);}
    return cleared.size;
  }

  // Verifier request configuration and incoming instructions have separate
  // permissions from native registry/lifecycle facts and other Design bodies.
  function clearDesignChildRequestContent(taskId, scope = {}) {
    const entry=byTaskId.get(String(taskId||''));
    if(!entry || typeof scope.conversation_id!=='string' || !scope.conversation_id.startsWith('design:')
      || !Number.isInteger(scope.tab_id) || scope.tab_id<=0)return 0;
    const owned=new Set(),changed=new Set(),removedToolRows=new Set();
    for(const event of new Set([...entry.events,...entry.thread_events,entry.turn_prompt].filter(Boolean))){
      if(event.design_child_request!==true || event.design_conversation_id!==scope.conversation_id || event.design_tab_id!==scope.tab_id
        || scope.task_id && event.agent_id!==scope.task_id || scope.query_id && event.design_query_id!==scope.query_id
        || scope.instance_id && event.design_child_instance_id!==scope.instance_id || scope.request_id && event.design_request_id!==scope.request_id)continue;
      if(scope.response_only===true){
        if(event.design_child_response!==true)continue;
        owned.add(event.seq);changed.add(event.seq);removedToolRows.add(event.seq);continue;
      }
      const body=scope.body!==false && (scope.except_body_epoch==null || event.design_body_epoch!==scope.except_body_epoch);
      const metadata=scope.metadata!==false && (scope.except_metadata_epoch==null || event.design_metadata_epoch!==scope.except_metadata_epoch);
      if(!body&&!metadata)continue;
      if(body && (event.kind==='prompt'||event.design_child_response===true)){
        owned.add(event.seq);for(const k of ['text','full_prompt','detail','command','name'])if(event[k]){event[k]='';changed.add(event.seq);}
        if(event.kind==='prompt'){event.design_child_prompt_revoked=true;entry.unproven_prompt_seqs.add(event.seq);}
        if(event.design_child_response)event.design_child_response_revoked=true;
        if(event.design_child_response && event.kind==='tool_start')removedToolRows.add(event.seq);
        if(entry.latest_full_prompt_seq===event.seq){entry.latest_full_prompt='';entry.latest_full_prompt_seq=0;changed.add(event.seq);}
      }
      if(metadata && event.kind==='meta'){
        owned.add(event.seq);for(const k of ['model','effort'])if(Object.hasOwn(event,k)){delete event[k];changed.add(event.seq);}
        // Removing this contribution lets an independently permitted earlier
        // native source remain visible; a global clear marker would erase it.
        event.design_child_metadata_revoked=true;
      }
    }
    for(const [key,seq]of entry.event_keys)if(owned.has(seq)){entry.event_keys.delete(key);changed.add(seq);}
    if(removedToolRows.size){entry.events=entry.events.filter(e=>!removedToolRows.has(e.seq));entry.thread_events=entry.thread_events.filter(e=>!removedToolRows.has(e.seq));
      for(const seq of removedToolRows)entry.event_abs_ms.delete(seq);}
    if(changed.size){entry.content_reset_seq=entry.next_seq++;notify(taskId,entry);}
    return changed.size;
  }

  function clearAgyChildMetadata(taskId, scope = {}, expected = {}) {
    const entry=byTaskId.get(String(taskId||''));
    const current=()=>entry===byTaskId.get(String(taskId||'')) && entry===expected.ringEntry && entry?.turn_id===expected.turnId;
    if(!entry || !current() || typeof expected.current!=='function' || expected.current()!==true || !current()
      || typeof scope.agent_id!=='string' || !scope.agent_id || scope.source!=='agy-native-child-hook'
      || !/^[0-9a-f]{64}$/.test(scope.agy_child_metadata_binding||'')
      || scope.query_sha256!=null&&!/^[0-9a-f]{64}$/.test(scope.query_sha256))return 0;
    const rows=[...new Set([...entry.events,...entry.thread_events])].filter(event=>event.kind==='meta'
      && event.agent_id===scope.agent_id && event.agy_child_metadata_source===scope.source
      && event.agy_child_metadata_binding===scope.agy_child_metadata_binding
      && (scope.query_sha256==null||event.agy_child_metadata_query_sha256===scope.query_sha256));
    if(!rows.length || expected.current()!==true || !current())return 0;
    const owned=new Set(rows.map(row=>row.seq));let changed=0;
    for(const row of rows){
      if(row.model||row.effort||row.model_source||row.model_observed_at||row.agy_child_metadata_available!==false)changed++;
      for(const key of ['model','effort','model_source','model_observed_at','metadata_time_basis'])delete row[key];
      row.model_cleared=true;row.effort_cleared=true;row.agy_child_metadata_available=false;row.source_available=false;
    }
    for(const [key,seq]of entry.event_keys)if(owned.has(seq)){entry.event_keys.delete(key);changed++;}
    if(changed){entry.content_reset_seq=entry.next_seq++;notify(taskId,entry);}
    return changed;
  }

  function clearCodeChildLaunchStop(taskId, scope = {}, expected = {}) {
    const entry = byTaskId.get(String(taskId || ''));
    const current = () => entry === byTaskId.get(String(taskId || ''))
      && entry === expected.ringEntry && entry?.turn_id === expected.turnId;
    const id = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value);
    if (!entry || !current() || typeof expected.current !== 'function'
      || expected.current() !== true || !current()
      || scope.source !== 'code-native-async-launch-result'
      || scope.native_async_launch !== true || scope.native_status !== 'async_launched'
      || !id(scope.agent_id) || !id(scope.code_session) || !id(scope.code_event_id)
      || !id(scope.code_query_id) || !Number.isInteger(scope.code_tab_id) || scope.code_tab_id <= 0
      || !/^\d{1,20}$/.test(String(scope.code_seq || ''))) return 0;
    const matching = row => row.kind === 'stop' && row.agent_id === scope.agent_id
      && row.manual !== true && row.source !== 'manual'
      && row.code_session === scope.code_session && row.code_tab_id === scope.code_tab_id
      && row.code_event_id === scope.code_event_id && String(row.code_seq) === String(scope.code_seq)
      && row.code_query_id === scope.code_query_id;
    const rows = [...new Set([...entry.events, ...entry.thread_events])];
    // Copies sharing a ring sequence must all agree on the same native tuple.
    const selected = new Set(rows.filter(matching).map(row => row.seq));
    for (const row of rows) if (selected.has(row.seq) && !matching(row)) selected.delete(row.seq);
    if (!selected.size || expected.current() !== true || !current()) return 0;
    entry.events = entry.events.filter(row => !selected.has(row.seq));
    entry.thread_events = entry.thread_events.filter(row => !selected.has(row.seq));
    for (const seq of selected) entry.event_abs_ms.delete(seq);
    for (const [key, seq] of entry.event_keys) if (selected.has(seq)) entry.event_keys.delete(key);
    entry.content_reset_seq = entry.next_seq++;
    notify(taskId, entry);
    return selected.size;
  }

  function clearCodeChildMetadata(taskId, scope = {}, expected = {}) {
    const entry = byTaskId.get(String(taskId || ''));
    const current = () => entry === byTaskId.get(String(taskId || ''))
      && entry === expected.ringEntry && entry?.turn_id === expected.turnId;
    if (!entry || !current() || typeof expected.current !== 'function'
      || expected.current() !== true || !current()
      || typeof scope.agent_id !== 'string' || !scope.agent_id
      || scope.source !== 'code-native-child-assistant-model'
      || !/^[a-f0-9]{64}$/.test(scope.code_child_metadata_binding || '')) return 0;
    const rows = [...new Set([...entry.events, ...entry.thread_events])].filter(row =>
      row.kind === 'meta' && row.agent_id === scope.agent_id
      && row.code_child_metadata_source === scope.source
      && row.code_child_metadata_binding === scope.code_child_metadata_binding
      && row.manual !== true && row.source !== 'manual');
    if (!rows.length || expected.current() !== true || !current()) return 0;
    const owned = new Set(rows.map(row => row.seq));
    let changed = 0;
    for (const row of rows) {
      if (row.model || row.model_source || row.model_observed_at
        || row.code_child_metadata_available !== false) changed++;
      for (const key of ['model', 'model_source', 'model_observed_at', 'model_cleared']) delete row[key];
      // Remove only this contribution. A global model clear would also erase
      // an independently permitted earlier child model or manual metadata.
      row.code_child_metadata_available = false;
      row.code_child_metadata_revoked = true;
      row.source_available = false;
    }
    for (const [key, seq] of entry.event_keys) if (owned.has(seq)) {
      entry.event_keys.delete(key); changed++;
    }
    if (changed) { entry.content_reset_seq = entry.next_seq++; notify(taskId, entry); }
    return changed;
  }

  // Browser Cowork model rows have source authority only after this ring has
  // privately enrolled the actual row objects. Wire tags/cold copies are data.
  const coworkBrowserModelFields = ['model', 'model_source', 'model_label', 'model_semantics', 'model_provenance'];
  const coworkBrowserModelDigest = value => require('node:crypto').createHash('sha256').update(JSON.stringify(value)).digest('hex');
  function clearCoworkBrowserModelFields(row) {
    for (const key of coworkBrowserModelFields) delete row[key];
    row.model_cleared = true; row.cowork_browser_native_child_model_cleared = true;
  }
  function validCoworkBrowserModel(row) {
    const p = row?.model_provenance, token = v => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(v);
    const fields = new Set(['kind','model','model_source','model_label','model_semantics','model_provenance',
      'cowork_browser_native_child_resolved_model','cowork_native_task_id','cowork_native_task_started_sequence',
      'cowork_part','abs_ms','cowork_session','cowork_seq','cowork_event_id','cowork_query','cowork_browser_adapter',
      'cowork_lifecycle_available','cowork_native_state_scope','agent_id','agent_type','agent_name',
      'cowork_browser_native_child','cowork_native_task_tool_id','cowork_native_sdk_session','cowork_binding']);
    const provenanceFields = new Set(['source','semantics','consent_scope','native_session_id','query_id','sdk_session_id',
      'sdk_version','native_task_id','tool_id','started_sequence','result_event_id','result_sequence','stated_at','model']);
    if (!row || Object.keys(row).some(key => !fields.has(key)) || !p || Array.isArray(p)
      || Object.keys(p).some(key => !provenanceFields.has(key))) return false;
    return row?.kind === 'meta' && row.cowork_browser_native_child_resolved_model === true
      && row.cowork_browser_adapter === true && row.cowork_browser_native_child === true
      && row.manual !== true && row.source == null && row.generated_source_revoked !== true
      && row.cowork_native_task_withheld !== true && typeof row.model === 'string'
      && /^[A-Za-z0-9][A-Za-z0-9._:@[\]+-]{0,95}$/.test(row.model) && !/@[^@]*\./.test(row.model)
      && row.model_source === 'native-agent-result-resolved-model'
      && row.model_label === 'Native reported resolved child model' && row.model_semantics === 'native-reported-resolved-child-model'
      && /^cse_[A-Za-z0-9]{1,160}$/.test(row.cowork_session || '')
      && [row.agent_id, row.cowork_query, row.cowork_event_id, row.cowork_native_task_id,
        row.cowork_native_task_tool_id, row.cowork_native_sdk_session].every(token)
      && row.agent_id === row.cowork_native_task_tool_id && row.agent_type === 'Agent'
      && typeof row.cowork_binding === 'string' && row.cowork_binding.startsWith(row.cowork_session + ':')
      && row.cowork_binding.length <= 1000 && Number.isSafeInteger(row.abs_ms) && row.abs_ms > 0
      && /^\d{1,20}$/.test(row.cowork_seq || '') && /^\d{1,20}$/.test(row.cowork_native_task_started_sequence || '')
      && row.cowork_part === `browser-resolved-model:${row.agent_id}:${row.cowork_native_task_started_sequence}`
      && p?.source === 'structured-agent-tool-use-result' && p.semantics === row.model_semantics
      && p.consent_scope === 'body-consented-full-prompt-join' && p.model === row.model
      && p.native_session_id === row.cowork_session && p.query_id === row.cowork_query
      && p.sdk_session_id === row.cowork_native_sdk_session && require('../extensions/chat-watch/code-watch-signals').coworkWorkerBuild(p.sdk_version)
      && p.native_task_id === row.cowork_native_task_id && p.tool_id === row.agent_id
      && p.started_sequence === row.cowork_native_task_started_sequence && token(p.result_event_id)
      && /^\d{1,20}$/.test(p.result_sequence || '') && p.result_sequence === row.cowork_seq
      && p.result_event_id === row.cowork_event_id
      && BigInt(row.cowork_seq) > BigInt(p.started_sequence)
      && typeof p.stated_at === 'string' && Number.isFinite(Date.parse(p.stated_at)) && Date.parse(p.stated_at) === row.abs_ms;
  }
  function coworkBrowserModelAdmitted(entry, descriptor) {
    const rows = [...entry.events, ...entry.thread_events];
    return rows.some(row => row.kind === 'stop' && row.cowork_browser_native_task === true
      && row.cowork_browser_native_child === true && row.manual !== true && row.source == null
      && row.generated_source_revoked !== true && row.cowork_native_task_withheld !== true
      && row.agent_id === descriptor.agent_id && row.cowork_session === descriptor.cowork_session
      && row.cowork_query === descriptor.cowork_query && row.cowork_binding === descriptor.cowork_binding
      && row.cowork_native_task_id === descriptor.cowork_native_task_id
      && row.cowork_native_task_tool_id === descriptor.cowork_native_task_tool_id
      && row.cowork_native_sdk_session === descriptor.cowork_native_sdk_session
      && row.cowork_native_task_started_sequence === descriptor.cowork_native_task_started_sequence
      && row.cowork_native_child_final === true
      && row.cowork_native_child_final_event_id === descriptor.model_provenance.result_event_id
      && row.cowork_native_child_final_sequence === descriptor.model_provenance.result_sequence
      && row.cowork_native_child_final_stated_at === descriptor.model_provenance.stated_at
      && /^\d{1,20}$/.test(row.cowork_seq || '') && BigInt(row.cowork_seq) < BigInt(descriptor.cowork_seq)
      && row.cowork_native_task_status === 'completed' && entry.event_abs_ms.get(row.seq) <= descriptor.abs_ms);
  }
  function coworkBrowserModelCurrent(taskId, entry, held) {
    try {
      if (!held || held.entry !== entry || entry !== byTaskId.get(held.taskId) || entry.turn_id !== held.turn
        || held.rowInput && coworkBrowserModelDigest(held.rowInput) !== held.inputDigest
        || typeof held.current !== 'function' || held.current() !== true) return false;
      return entry === byTaskId.get(held.taskId) && entry.turn_id === held.turn
        && (!held.rowInput || coworkBrowserModelDigest(held.rowInput) === held.inputDigest);
    } catch { return false; }
  }
  function withdrawCoworkBrowserChildModels(taskId, scope = {}, existingEntry = null) {
    const entry = existingEntry || byTaskId.get(String(taskId || ''));
    if (!entry) return 0;
    const sources = coworkBrowserModelSources.get(entry) || new Map(); let changed = 0;
    for (const [key, held] of sources) if ((!scope.session_id || held.descriptor.cowork_session === scope.session_id)
      && (!scope.binding || held.descriptor.cowork_binding === scope.binding) && (!scope.key || key === scope.key)) {
      for (const row of new Set([...held.copies.keys(), ...entry.events, ...entry.thread_events].filter(row => held.copies.has(row) || row.seq === held.seq))) { clearCoworkBrowserModelFields(row); changed++; }
      // A withdrawn original must not block a fresh source acquisition through
      // its old replay key. No other producer's dedupe or native clocks move.
      if (Number.isSafeInteger(held.seq)) for (const [replay, seq] of entry.event_keys)
        if (seq === held.seq) entry.event_keys.delete(replay);
      sources.delete(key);
    }
    if (changed) { entry.content_reset_seq = entry.next_seq++; if (taskId != null) notify(taskId, entry); }
    return changed;
  }
  function reconcileCoworkBrowserChildModels(taskId, scope = {}) {
    const entry = byTaskId.get(String(taskId || ''));
    if (!entry || coworkBrowserModelReconciling.has(entry)) return 0;
    coworkBrowserModelReconciling.add(entry); let changed = 0;
    try {
      const sources = coworkBrowserModelSources.get(entry) || new Map(), owned = new Set();
      for (const [key, held] of sources) {
        for (const row of held.copies.keys()) owned.add(row);
        let current = ![...entry.events,...entry.thread_events].some(row => row.seq === held.seq && !held.copies.has(row))
          && [...held.copies].every(([row,digest]) => coworkBrowserModelDigest(row) === digest)
          && coworkBrowserModelCurrent(taskId, entry, held);
        if (current && typeof scope.current === 'function' && (!scope.session_id || held.descriptor.cowork_session === scope.session_id)
          && (!scope.binding || held.descriptor.cowork_binding === scope.binding)) {
          try { current = scope.current(held.descriptor) === true; } catch { current = false; }
        }
        if (current) current = [...held.copies].every(([row,digest]) => coworkBrowserModelDigest(row) === digest)
          && coworkBrowserModelCurrent(taskId, entry, held);
        if (!current) changed += withdrawCoworkBrowserChildModels(taskId, { key }, entry);
      }
      for (const row of [...entry.events, ...entry.thread_events]) if (row.cowork_browser_native_child_resolved_model === true
        && !owned.has(row) && coworkBrowserModelFields.some(key => Object.hasOwn(row,key))) {
        clearCoworkBrowserModelFields(row); changed++;
      }
      if (changed) entry.content_reset_seq = entry.next_seq++;
    } finally { coworkBrowserModelReconciling.delete(entry); }
    return changed;
  }
  function coworkBrowserModelAnchors(entry, events) {
    const held = [...(coworkBrowserModelSources.get(entry)?.values() || [])];
    const anchors = held.map(source => source.row).filter(row => row?.model && !events.some(event => event.seq === row.seq));
    return anchors.length ? [...anchors, ...events].sort((a,b) => a.seq-b.seq) : events;
  }
  function publishCoworkBrowserChildModel(taskId, row, expected = {}) {
    const id = String(taskId || ''), entry = byTaskId.get(id);
    if (!entry || entry !== expected.ringEntry || entry.turn_id !== expected.turnId
      || typeof expected.current !== 'function' || !validCoworkBrowserModel(row) || !coworkBrowserModelAdmitted(entry,row)) return false;
    const freeze = value => { if (value && typeof value === 'object') { for (const v of Object.values(value)) freeze(v); Object.freeze(value); } return value; };
    const descriptor = freeze(JSON.parse(JSON.stringify(row))), inputDigest = coworkBrowserModelDigest(row);
    const key = JSON.stringify([row.cowork_session,row.cowork_query,row.cowork_binding,row.agent_id,
      row.cowork_native_task_started_sequence,row.model_provenance.result_event_id]);
    let sources = coworkBrowserModelSources.get(entry);
    if (!sources) { sources = new Map(); coworkBrowserModelSources.set(entry,sources); }
    const probe = {taskId:id,entry,turn:expected.turnId,current:expected.current,rowInput:row,inputDigest};
    if (!coworkBrowserModelCurrent(id,entry,probe) || !coworkBrowserModelAdmitted(entry,descriptor)) return false;
    reconcileCoworkBrowserChildModels(id);
    const prior = sources.get(key);
    if (prior && coworkBrowserModelDigest(prior.descriptor) === inputDigest) {
      prior.current = expected.current; prior.rowInput = row; prior.inputDigest = inputDigest;
      return coworkBrowserModelCurrent(id,entry,prior);
    }
    if (prior) withdrawCoworkBrowserChildModels(id,{key},entry);
    for (const [oldKey, old] of sources) if (old.descriptor.agent_id === descriptor.agent_id
      && old.descriptor.cowork_binding === descriptor.cowork_binding && oldKey !== key)
      withdrawCoworkBrowserChildModels(id,{key:oldKey},entry);
    if (sources.size >= maxEventsPerTurn) return false;
    const held = {...probe,key,descriptor,copies:new Map(),row:null};
    sources.set(key,held);
    const raw = JSON.parse(JSON.stringify(descriptor)); coworkBrowserModelAppendRows.set(raw,held);
    if (!coworkBrowserModelCurrent(id,entry,held) || !coworkBrowserModelAdmitted(entry,descriptor)) {sources.delete(key);return false;}
    append(id,[raw]); coworkBrowserModelAppendRows.delete(raw);
    if (!held.row || !coworkBrowserModelCurrent(id,entry,held)
      || [...held.copies].some(([copy,digest]) => coworkBrowserModelDigest(copy)!==digest)) {
      withdrawCoworkBrowserChildModels(id,{key},entry);return false;
    }
    return true;
  }

  // Pre-policy Work archives lack call IDs on question rows. The reacquired
  // native refusal supplies exact child/query/request/result clocks and the
  // normalized question digest; no unscoped gate can be removed by this seam.
  function clearWorkChildRootOnlyQuestion(taskId, scope = {}, expected = {}) {
    const entry = byTaskId.get(String(taskId || ''));
    const current = () => entry === byTaskId.get(String(taskId || '')) && entry === expected.ringEntry
      && entry?.turn_id === expected.turnId;
    if (!entry || !current() || typeof expected.current !== 'function' || expected.current() !== true || !current()
      || scope.source !== 'work-child-root-only-question' || scope.native_root_only_refusal !== true
      || typeof scope.agent_id !== 'string' || !scope.agent_id || typeof scope.work_child_turn !== 'string' || !scope.work_child_turn
      || typeof scope.call_id !== 'string' || !scope.call_id || !Number.isFinite(scope.open_abs_ms) || scope.open_abs_ms <= 0
      || !/^[a-f0-9]{64}$/.test(scope.questions_sha256 || '')
      || scope.answers_sha256 != null && !/^[a-f0-9]{64}$/.test(scope.answers_sha256)
      || scope.answered_abs_ms != null && (!Number.isFinite(scope.answered_abs_ms) || scope.answered_abs_ms < scope.open_abs_ms)) return 0;
    const own = event => event.agent_id === scope.agent_id && event.work_child_turn === scope.work_child_turn
      && (event.async_question == null || event.async_question === false)
      && ['gate_id', 'call_id', 'tool_call_id', 'tool_use_id', 'work_call_id', 'native_call_id', 'codex_call_id'].every(key =>
        !Object.hasOwn(event, key) || event[key] === scope.call_id);
    const copies = new Map();
    for (const event of [...entry.events, ...entry.thread_events]) {
      const list = copies.get(event.seq) || []; list.push(event); copies.set(event.seq, list);
    }
    const matching = predicate => [...copies.values()].filter(list => list.every(predicate)).map(list => list[0]);
    const opens = matching(event => own(event) && event.kind === 'gate_open' && event.gate_kind === 'question'
      && entry.event_abs_ms.get(event.seq) === scope.open_abs_ms && Array.isArray(event.questions)
      && require('node:crypto').createHash('sha256').update(JSON.stringify(event.questions)).digest('hex') === scope.questions_sha256);
    if (opens.length > 1) return 0;
    const answers = scope.answered_abs_ms == null ? [] : matching(event => own(event) && event.kind === 'gate_answered'
      && entry.event_abs_ms.get(event.seq) === scope.answered_abs_ms
      && (scope.answers_sha256 ? Object.hasOwn(event, 'answers')
        && require('node:crypto').createHash('sha256').update(JSON.stringify(event.answers)).digest('hex') === scope.answers_sha256
        : !Object.hasOwn(event, 'answers'))
      && (!event.gate_kind || event.gate_kind === 'question'));
    const oldEnds = scope.answered_abs_ms == null ? [] : matching(event => own(event) && event.kind === 'tool_end'
      && event.name === 'request_user_input' && event.ok === true
      && entry.event_abs_ms.get(event.seq) === scope.answered_abs_ms);
    if (scope.tool_end_detail != null && (typeof scope.tool_end_detail !== 'string' || scope.tool_end_detail.length > 8000)) return 0;
    if ((!opens.length && (!scope.answers_sha256 || !answers.length) && !oldEnds.length)
      || answers.length > 1 || oldEnds.length > 1 || expected.current() !== true || !current()) return 0;
    const corrected = new Set(oldEnds.map(event => event.seq));
    for (const seq of corrected) {
      for (const event of copies.get(seq)) { event.ok = false; if (scope.tool_end_detail != null) event.detail = scope.tool_end_detail; }
      for (const [key, ownedSeq] of entry.event_keys) if (ownedSeq === seq) entry.event_keys.delete(key);
      const event = copies.get(seq)[0];
      entry.event_keys.set(replayKey(event, entry.event_abs_ms.get(seq)), seq);
    }
    const removed = new Set([...opens, ...answers].map(event => event.seq));
    entry.events = entry.events.filter(event => !removed.has(event.seq));
    entry.thread_events = entry.thread_events.filter(event => !removed.has(event.seq));
    for (const seq of removed) entry.event_abs_ms.delete(seq);
    for (const [key, seq] of entry.event_keys) if (removed.has(seq)) entry.event_keys.delete(key);
    entry.content_reset_seq = entry.next_seq++; notify(taskId, entry);
    return removed.size + corrected.size;
  }

  // Adopt only an old source row whose original producer tuple, payload and
  // clock are independently reproduced by the current readable native source.
  function matchCoworkBrowserSourceEvent(taskId, seq, expected, projection, child) {
    const entry = byTaskId.get(String(taskId || ''));
    const current = () => !!entry && entry === expected.ringEntry && entry === byTaskId.get(String(taskId || ''))
      && entry.turn_id === expected.turnId && typeof expected.current === 'function' && expected.current() === true
      && entry === byTaskId.get(String(taskId || '')) && entry.turn_id === expected.turnId;
    const token = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value);
    if (!Number.isSafeInteger(seq) || seq <= 0 || expected.source_available !== true
      || expected.content_optin !== true || !/^cse_[A-Za-z0-9]{1,160}$/.test(projection.cowork_session || '')
      || ![projection.cowork_query, projection.cowork_event_id, projection.cowork_part].every(token)
      || !/^\d{1,20}$/.test(projection.cowork_seq || '') || (!child && projection.agent_id) || projection.manual === true
      || projection.source != null || projection.cowork_browser_adapter !== true
      || typeof projection.cowork_binding !== 'string' || !projection.cowork_binding.startsWith(projection.cowork_session + ':')
      || projection.cowork_binding.length > 1000 || !Number.isFinite(projection.abs_ms) || projection.abs_ms <= 0 || !current()) return null;
    const childTags = ['cowork_browser_native_child', 'cowork_native_task_id', 'cowork_native_task_tool_id',
      'cowork_native_sdk_session', 'cowork_native_task_started_sequence', 'cowork_native_authority_ms', 'cowork_native_authority_state'];
    if (child && (!token(projection.agent_id) || projection.cowork_browser_native_child !== true
      || ![projection.cowork_native_task_id, projection.cowork_native_task_tool_id, projection.cowork_native_sdk_session].every(token)
      || expected.native_child?.id !== projection.agent_id || expected.native_child?.native_task_id !== projection.cowork_native_task_id
      || expected.native_child?.native_task_tool_id !== projection.cowork_native_task_tool_id
      || expected.native_child?.native_sdk_session !== projection.cowork_native_sdk_session
      || String(expected.native_child?.native_started_sequence) !== projection.cowork_native_task_started_sequence
      || expected.native_child?.cowork_session !== projection.cowork_session || expected.native_child?.cowork_query !== projection.cowork_query
      || expected.native_child?.abs_ms !== projection.cowork_native_authority_ms || expected.native_child?.state !== projection.cowork_native_authority_state
      || !/^\d{1,20}$/.test(projection.cowork_native_task_started_sequence || '')
      || !Number.isFinite(projection.cowork_native_authority_ms) || projection.cowork_native_authority_ms <= 0
      || !['unknown', 'working', 'blocked', 'done', 'cancelled'].includes(projection.cowork_native_authority_state))) return null;
    const rows = [...new Set([...entry.events, ...entry.thread_events, entry.turn_prompt].filter(row => row?.seq === seq))];
    const ignored = new Set(['seq', 't', 'turn_id', 'abs_ms', 'full_prompt', 'cowork_browser_adapter',
      'cowork_lifecycle_available', 'cowork_native_state_scope', ...(child ? childTags : [])]);
    const body = row => Object.fromEntries(Object.entries(row).filter(([key]) => !ignored.has(key)));
    const exact = JSON.stringify(stableValue(body(projection)));
    const clock = entry.event_abs_ms.get(seq);
    if (!rows.length || clock !== projection.abs_ms || [...entry.events, ...entry.thread_events].some(row => row.replaces_seq === seq)
      || rows.some(row => (!child && row.agent_id) || row.manual === true || row.source != null || row.generated_source_revoked === true
        || row.cowork_native_task_withheld === true || row.cowork_browser_adapter != null
        || child && childTags.some(key => Object.hasOwn(row, key))
        || row.turn_id != null && row.turn_id !== expected.turnId
        || JSON.stringify(stableValue(body(row))) !== exact) || !current()) return null;
    return { entry, rows, childTags };
  }

  // Reacquiring body for the same native USER must not invent another turn.
  // Only the current revoked prompt and its exact durable source tuple qualify.
  // A browser Cowork scheduled wake's own prompt (lib/cowork_content_feed.js browserWakeContentRows: the native system
  // placeholder its queued notification opens, no consented body, full_prompt null) returns the same way, as itself: it
  // takes back only its fixed placeholder text, and the turn's latest full prompt stays the human's, as the append path
  // keeps it for a prompt that is not the human's (2026-11-07; until then a reloaded page's re-post appended it again,
  // which opened a new turn for the same settled wake).
  const BROWSER_WAKE_PROMPT='Scheduled wake';
  function restoreCoworkBrowserSourcePrompt(taskId, projection, expected = {}) {
    const entry=byTaskId.get(String(taskId||'')), original=entry?.turn_prompt, p=projection;
    const desktop = expected.sourceKind === 'claude-desktop-cowork-chrome';
    const ownSource = row => desktop
      ? row.source_kind === expected.sourceKind && row.cowork_browser_adapter !== true
      : row.cowork_browser_adapter === true && row.source_kind !== 'claude-desktop-cowork-chrome';
    const inputDigest=JSON.stringify(p), originalDigest=JSON.stringify(original);
    const current=()=>entry===byTaskId.get(String(taskId||'')) && entry===expected.ringEntry
      && entry?.turn_id===expected.turnId && entry.turn_prompt===original;
    const lease=()=>{try{return current() && typeof expected.current==='function' && expected.current()===true && current()
      && JSON.stringify(p)===inputDigest && JSON.stringify(original)===originalDigest;}catch{return false;}};
    const wake=p?.prompt_origin==='native_system', origin=wake?'native_system':'human';
    if(!entry || !original || original.kind!=='prompt' || original.agent_id || original.manual===true || original.source!=null
      || original.generated_source_revoked!==true || !ownSource(original) || original.prompt_origin!==origin
      || !p || p.kind!=='prompt' || p.agent_id || p.manual===true || p.source!=null || p.prompt_origin!==origin
      || !ownSource(p) || !/^cse_[A-Za-z0-9]{1,160}$/.test(p.cowork_session||'')
      || p.cowork_part!=='prompt' || typeof p.text!=='string' || !p.text.trim() || p.text.length>200
      || (wake ? p.text!==BROWSER_WAKE_PROMPT || p.full_prompt!==null || p.cowork_query!==p.cowork_event_id
        : typeof p.full_prompt!=='string' || !p.full_prompt.trim() || p.full_prompt.length>4000)
      || !Number.isFinite(p.abs_ms) || p.abs_ms<=0 || !lease())return false;
    const fields=['cowork_session','cowork_query','cowork_binding','cowork_event_id','cowork_seq','cowork_part'];
    if(fields.some(key=>original[key]!==p[key]) || entry.event_abs_ms.get(original.seq)!==p.abs_ms)return false;
    const copies=new Set([original,...entry.events,...entry.thread_events].filter(row=>row?.seq===original.seq));
    const matches=()=>![...copies].some(row=>row.kind!=='prompt'||row.agent_id||row.manual===true||row.source!=null
      || row.generated_source_revoked!==true||!ownSource(row)||row.prompt_origin!==origin
      || fields.some(key=>row[key]!==p[key]));
    if(!matches() || !lease() || !matches())return false;
    for(const row of copies){row.text=p.text;row.generated_source_revoked=false;row.cowork_native_task_withheld=false;}
    for(const[key,seq]of entry.event_keys)if(seq===original.seq)entry.event_keys.delete(key);
    entry.event_keys.set(replayKey(p,p.abs_ms),original.seq);
    if(!wake){entry.latest_full_prompt=p.full_prompt;entry.latest_full_prompt_seq=original.seq;}
    entry.unproven_prompt_seqs.delete(original.seq);
    entry.content_reset_seq=entry.next_seq++;
    const ownedSeq=original.seq, published=new Map([...copies].map(row=>[row,JSON.stringify(row)]));
    notify(taskId,entry);
    let publishedCurrent=false;
    try { publishedCurrent=current() && typeof expected.current==='function' && expected.current()===true && current()
      && JSON.stringify(p)===inputDigest && [...published].every(([row,digest])=>JSON.stringify(row)===digest)
      && (wake || entry.latest_full_prompt_seq===ownedSeq && entry.latest_full_prompt===p.full_prompt); } catch {}
    if(publishedCurrent)return true;
    // The observer may revoke consent/source during publication. Roll back our
    // original row objects even if their public tags now look independent.
    // A separately appended producer/manual row is never part of this set.
    for(const row of copies){delete row.text;delete row.full_prompt;row.generated_source_revoked=true;row.cowork_native_task_withheld=true;}
    for(const[key,seq]of entry.event_keys)if(seq===ownedSeq)entry.event_keys.delete(key);
    if(entry.latest_full_prompt_seq===ownedSeq){entry.latest_full_prompt='';entry.latest_full_prompt_seq=0;}
    entry.unproven_prompt_seqs.add(ownedSeq);entry.content_reset_seq=entry.next_seq++;notify(taskId,entry);return false;
  }

  function adoptCoworkBrowserParentEvent(taskId, seq, expected = {}, projection = {}) {
    const matched = matchCoworkBrowserSourceEvent(taskId, seq, expected, projection, false);
    if (!matched) return false;
    for (const row of matched.rows) row.cowork_browser_adapter = true;
    notify(taskId, matched.entry); return true;
  }
  function adoptCoworkBrowserChildEvent(taskId, seq, expected = {}, projection = {}) {
    if (expected.obsolete_terminal === true && (projection.kind !== 'stop'
      || projection.cowork_part !== `child-stop:${projection.agent_id}`)) return false;
    const matched = matchCoworkBrowserSourceEvent(taskId, seq, expected, projection, true);
    if (!matched) return false;
    const { entry, rows, childTags } = matched;
    if (expected.obsolete_terminal === true) {
      // Exact readable legacy result was a generated child stop; the typed task
      // join withholds it. Retirement changes no independently observed state.
      entry.events = entry.events.filter(row => row.seq !== seq);
      entry.thread_events = entry.thread_events.filter(row => row.seq !== seq);
      entry.event_abs_ms.delete(seq);
      for (const [key, value] of entry.event_keys) if (value === seq) entry.event_keys.delete(key);
      entry.base_seq = entry.events.length ? entry.events[0].seq : entry.next_seq;
      entry.content_reset_seq = entry.next_seq++;
    } else for (const row of rows) {
      row.cowork_browser_adapter = true;
      for (const key of childTags) row[key] = projection[key];
    }
    notify(taskId, entry); return true;
  }

  // One row per native event across a body withdrawal (live 2026-11-05: a bound /chat page reloaded after a
  // settled turn served each of the turn's tool/todo/note/stop rows twice under one cowork_event_id, a withdrawn blank
  // copy and a live one). A new page document, consent revision or source loss withdraws every row the browser-Cowork
  // adapter published (withdrawCoworkBrowserSource, clearGeneratedSourceContent: body deleted, generated_source_revoked);
  // the current consent's projection of the same native event is that row again, never another one beside it. Only the
  // adapter's own row qualifies: its whole tuple (session, query, binding, event, part, native sequence, lane, kind) in
  // the current turn, at its own clock. A withdrawn row takes the projection (it holds nothing the current source does
  // not restate); a live row must match it and takes only a body it never had (content after its structure, under one
  // consent), never one body for another; a withdrawn copy beside the live row holds no body and is retired. The body is
  // published only while the caller's lease holds, before and after publication; a lease lost during publication
  // withdraws it again. A child's own model level row is restored the same way. The turn's own prompt keeps its seam
  // (restoreCoworkBrowserSourcePrompt); native task terminals and resolved child models keep theirs (their rows are
  // removed or re-published, never restored here). Returns one status per projection: 'live' (one live row holds it), 'held'
  // (rows of it exist but cannot be restored now: append none) or 'absent' (no row of it: the caller appends it).
  // With expected.earlier_query the projections are an EARLIER query's own rows (2026-11-06: a consent revision, such as
  // the checkpoint reload's new page document, withdrew the previous turn's prompt and final with the rest, and nothing
  // gave them back): each row must lie in an earlier turn of the thread (never the current turn's window or its anchor),
  // and that query's human prompt row is restored with them by the same rules (the current turn's own prompt and its
  // full-prompt copy stay with restoreCoworkBrowserSourcePrompt). The caller never appends an earlier query's 'absent' row.
  function restoreCoworkBrowserSourceEvents(taskId, projections, expected = {}) {
    const id = String(taskId || ''), entry = byTaskId.get(id);
    const list = Array.isArray(projections) ? projections.slice(0, maxThreadEvents) : [];
    const status = list.map(() => 'absent');
    if (!entry || !list.length) return status;
    const earlier = expected.earlier_query === true;
    const desktop = expected.sourceKind === 'claude-desktop-cowork-chrome';
    const ownSource = row => desktop
      ? row.source_kind === expected.sourceKind && row.cowork_browser_adapter !== true
      : row.cowork_browser_adapter === true && row.source_kind !== 'claude-desktop-cowork-chrome';
    const owned = () => entry === expected.ringEntry && entry === byTaskId.get(id) && entry.turn_id === expected.turnId;
    const lease = () => { try { return owned() && typeof expected.current === 'function' && expected.current() === true && owned(); } catch { return false; } };
    const token = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value);
    const BODY = ['text', 'detail', 'command', 'active', 'agent_name', 'task', 'questions', 'answers',
      ...(desktop ? ['done', 'total'] : [])];
    const SCOPE = ['generated_source_revoked', 'cowork_native_task_withheld', 'cowork_lifecycle_available', 'cowork_native_state_scope',
      'cowork_native_authority_ms', 'cowork_native_authority_state'];
    const filled = value => typeof value === 'string' ? value !== '' : Array.isArray(value) ? value.length > 0
      : value && typeof value === 'object' ? Object.keys(value).length > 0 : value != null;
    const bodied = row => BODY.some(key => filled(row[key]));
    const structure = row => JSON.stringify(stableValue(Object.fromEntries(Object.entries(row).filter(([key]) =>
      !BODY.includes(key) && !SCOPE.includes(key) && !['seq', 't', 'turn_id', 'abs_ms', 'full_prompt'].includes(key)))));
    const withdrawn = row => row.generated_source_revoked === true || row.cowork_native_task_withheld === true;
    const tuple = row => JSON.stringify([row.cowork_session, row.cowork_query, row.cowork_binding, row.cowork_event_id,
      row.cowork_part, row.cowork_seq, row.agent_id ?? null, row.kind]);
    const valid = p => !!p && typeof p === 'object' && !Array.isArray(p)
      && ['prompt', 'note', 'tool_start', 'tool_end', 'todo', 'stop', 'gate_open', 'gate_answered', 'meta'].includes(p.kind)
      && !(p.kind === 'prompt' && !p.agent_id && !(earlier && p.cowork_part === 'prompt' && p.prompt_origin === 'human'))
      // A meta row is a child's own level: its model, or its Agent call's stated effort (lib/cowork_content_feed.js).
      && !(p.kind === 'meta' && !(p.agent_id && (p.cowork_part === 'model' || p.cowork_part === `child-effort:${p.agent_id}`)))
      && !(earlier && p.cowork_browser_native_child === true)
      && ownSource(p) && p.manual !== true && p.source == null
      && p.cowork_browser_native_task !== true && p.cowork_browser_native_child_resolved_model !== true
      && /^cse_[A-Za-z0-9]{1,160}$/.test(p.cowork_session || '') && [p.cowork_query, p.cowork_event_id, p.cowork_part].every(token)
      && /^\d{1,20}$/.test(p.cowork_seq || '') && (p.agent_id == null || token(p.agent_id))
      && typeof p.cowork_binding === 'string' && p.cowork_binding.startsWith(p.cowork_session + ':') && p.cowork_binding.length <= 1000
      && Number.isFinite(p.abs_ms) && p.abs_ms > 0;
    const byTuple = new Map();
    for (const row of new Set([...entry.events, ...entry.thread_events, entry.turn_prompt]))
      if (row && ownSource(row) && row.manual !== true && row.source == null)
        byTuple.set(tuple(row), [...(byTuple.get(tuple(row)) || []), row]);
    const replaced = new Set([...entry.events, ...entry.thread_events].map(row => row.replaces_seq).filter(Number.isFinite));
    // The row's own turn: the current one, or for an earlier query an earlier turn of the thread, outside the current
    // turn's window and anchor.
    const ownTurn = seq => earlier
      ? entry.thread_events.some(row => row.seq === seq) && !entry.events.some(row => row.seq === seq) && entry.turn_prompt?.seq !== seq
        && entry.thread_events.every(row => row.seq !== seq || Number.isSafeInteger(row.turn_id) && row.turn_id < entry.turn_id)
      : entry.thread_events.every(row => row.seq !== seq || row.turn_id === entry.turn_id);
    const plans = [], planned = new Set();
    list.forEach((p, index) => {
      if (!valid(p)) return;
      const key = tuple(p), bySeq = new Map();
      for (const row of byTuple.get(key) || []) (bySeq.get(row.seq) || bySeq.set(row.seq, []).get(row.seq)).push(row);
      if (!bySeq.size) return;
      status[index] = 'held';
      if (planned.has(key)) return;
      planned.add(key);
      const groups = [...bySeq].sort(([a], [b]) => a - b).map(([seq, copies]) => ({ seq, copies, withdrawn: copies.some(withdrawn) }));
      const live = groups.filter(group => !group.withdrawn), stale = groups.filter(group => group.withdrawn);
      const keep = live[0] || stale[0], retire = live.length ? stale : stale.slice(1);
      if (live.length > 1 || groups.some(group => !ownTurn(group.seq) || replaced.has(group.seq))
        || entry.event_abs_ms.get(keep.seq) !== p.abs_ms || retire.some(group => group.copies.some(bodied))) return;
      if (!keep.withdrawn && keep.copies.some(row => structure(row) !== structure(p))) return;
      const action = keep.withdrawn ? 'restore' : !keep.copies.some(bodied) && bodied(p) ? 'fill' : 'none';
      plans.push({ index, p, keep, retire, action });
    });
    const live = () => { for (const plan of plans) status[plan.index] = 'live'; return status; };
    if (!plans.some(plan => plan.action !== 'none' || plan.retire.length)) return live();
    if (!lease()) return status;
    const published = new Map(), restored = new Set(), retired = new Set();
    for (const plan of plans) {
      for (const group of plan.retire) retired.add(group.seq);
      if (plan.action === 'none') continue;
      const { abs_ms, full_prompt, seq, t, turn_id, ...payload } = plan.p;
      void abs_ms; void full_prompt; void seq; void t; void turn_id;
      for (const row of plan.keep.copies) {
        if (plan.action === 'restore') {
          for (const key of Object.keys(row)) if (!['seq', 't', 'turn_id'].includes(key)) delete row[key];
          Object.assign(row, JSON.parse(JSON.stringify(payload)));
        } else for (const key of BODY) if (filled(payload[key])) row[key] = JSON.parse(JSON.stringify(payload[key]));
        published.set(row, '');
      }
      restored.add(plan.keep.seq);
    }
    for (const [key, seq] of entry.event_keys) if (restored.has(seq) || retired.has(seq)) entry.event_keys.delete(key);
    for (const plan of plans) if (plan.action !== 'none') entry.event_keys.set(replayKey(plan.p, plan.p.abs_ms), plan.keep.seq);
    for (const seq of restored) entry.unproven_prompt_seqs.delete(seq);
    if (retired.size) {
      entry.events = entry.events.filter(row => !retired.has(row.seq));
      entry.thread_events = entry.thread_events.filter(row => !retired.has(row.seq));
      for (const seq of retired) { entry.event_abs_ms.delete(seq); entry.unproven_prompt_seqs.delete(seq); }
      entry.base_seq = entry.events.length ? entry.events[0].seq : entry.next_seq;
    }
    // A row changed in place is not re-served by a delta cursor: readers re-read the turn.
    entry.content_reset_seq = entry.next_seq++;
    for (const row of published.keys()) published.set(row, JSON.stringify(row));
    notify(taskId, entry);
    let current = false;
    try { current = lease() && [...published].every(([row, digest]) => JSON.stringify(row) === digest); } catch { current = false; }
    if (current || !published.size) return live();
    // The observer withdrew consent or source during publication: withdraw the published bodies again (a child row's
    // model level with them, as withdrawCoworkBrowserSource withdraws a child's).
    for (const row of published.keys()) {
      for (const key of [...BODY, ...(row.agent_id ? ['model', 'effort'] : [])]) delete row[key];
      Object.assign(row, { generated_source_revoked: true, cowork_native_task_withheld: true,
        cowork_lifecycle_available: false, cowork_native_state_scope: 'retained_history' });
      if (row.kind === 'prompt') entry.unproven_prompt_seqs.add(row.seq);
    }
    for (const [key, seq] of entry.event_keys) if (restored.has(seq)) entry.event_keys.delete(key);
    entry.content_reset_seq = entry.next_seq++; notify(taskId, entry);
    for (const plan of plans) status[plan.index] = plan.action === 'none' ? 'live' : 'held';
    return status;
  }

  // Old released SDK rows carry a complete producer namespace even before
  // browser tags existed. Opt-out can redact that exact persisted body without
  // reacquiring consent or asserting any current native lifecycle authority.
  function withdrawCoworkBrowserLegacyBody(taskId, scope = {}, expected = {}) {
    const entry = byTaskId.get(String(taskId || ''));
    const token = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value);
    const current = () => !!entry && entry === expected.ringEntry && entry === byTaskId.get(String(taskId || ''))
      && entry.turn_id === expected.turnId && typeof expected.current === 'function' && expected.current() === true
      && entry === byTaskId.get(String(taskId || '')) && entry.turn_id === expected.turnId;
    if (!/^cse_[A-Za-z0-9]{1,160}$/.test(scope.session_id || '') || !token(scope.query_id)
      || typeof scope.binding !== 'string' || !scope.binding.startsWith(scope.session_id + ':') || scope.binding.length > 1000
      || expected.body_revoked !== true || !current()) return 0;
    const owned = row => {
      if (!row || row.manual === true || row.source != null || row.cowork_browser_adapter != null
        || row.cowork_session !== scope.session_id || row.cowork_query !== scope.query_id || row.cowork_binding !== scope.binding
        || !token(row.cowork_event_id) || !/^\d{1,20}$/.test(row.cowork_seq || '')
        || !Number.isFinite(entry.event_abs_ms.get(row.seq)) || entry.event_abs_ms.get(row.seq) <= 0
        || row.agent_id != null && (!token(row.agent_id) || row.agent_type !== 'Agent')
        || [...entry.events, ...entry.thread_events].some(other => other.replaces_seq === row.seq)) return false;
      const part = row.cowork_part;
      if (row.kind === 'prompt') return row.agent_id ? part === `child-prompt:${row.agent_id}` && row.prompt_origin === 'child'
        : part === 'prompt' && row.prompt_origin === 'human';
      if (row.kind === 'stop') return part === (row.agent_id ? `child-stop:${row.agent_id}` : 'stop');
      if (row.kind === 'note') return part === 'note';
      if (['tool_start', 'tool_end'].includes(row.kind)) return token(row.cowork_tool_id)
        && part === `${row.kind === 'tool_start' ? 'start' : 'end'}:${row.cowork_tool_id}`;
      if (row.kind === 'gate_open') return ['permission', 'question'].includes(row.gate_kind) && typeof part === 'string'
        && part.startsWith('gate:') && token(part.slice(5));
      if (row.kind === 'gate_answered') return typeof part === 'string' && part.startsWith('answer:') && token(part.slice(7));
      if (row.kind === 'meta') return !!row.agent_id && part === 'model';
      if (row.kind === 'todo') return typeof part === 'string' && part.startsWith('todo:') && token(part.slice(5));
      return false;
    };
    const rows = [...new Set([...entry.events, ...entry.thread_events, entry.turn_prompt].filter(owned))], changed = new Set();
    const names = new Map();
    for (const row of rows) if (row.agent_id) {
      const own = names.get(row.agent_id) || { clock: 0, names: new Set() };
      own.clock = Math.max(own.clock, entry.event_abs_ms.get(row.seq));
      if (typeof row.agent_name === 'string' && row.agent_name) own.names.add(row.agent_name);
      names.set(row.agent_id, own);
    }
    if (!current()) return 0;
    for (const row of rows) {
      const body = ['text', 'detail', 'command', 'agent_name', 'full_prompt', 'active', 'task'];
      if (!body.some(key => Object.hasOwn(row, key)) && !row.questions?.length && !Object.keys(row.answers || {}).length) continue;
      for (const key of body) delete row[key];
      if (Object.hasOwn(row, 'questions')) row.questions = [];
      if (Object.hasOwn(row, 'answers')) row.answers = {};
      row.generated_source_revoked = true; changed.add(row.seq);
      if (row.kind === 'prompt') entry.unproven_prompt_seqs.add(row.seq);
      if (entry.latest_full_prompt_seq === row.seq) { entry.latest_full_prompt = ''; entry.latest_full_prompt_seq = 0; }
    }
    for (const [id, own] of names) {
      const child = entry.subagents.get(id);
      if (child && child.cowork_session === scope.session_id && child.cowork_query === scope.query_id && child.cowork_binding === scope.binding
        && child.last_ms === own.clock && own.names.has(child.name) && child.current_independent_name !== true
        && child.current_independent_observation !== true && !child.independent_source) child.name = '';
    }
    if (!changed.size) return 0;
    for (const [key, seq] of entry.event_keys) if (changed.has(seq)) entry.event_keys.delete(key);
    entry.content_reset_seq = entry.next_seq++; notify(taskId, entry); return changed.size;
  }

  // Exact browser-Cowork producer withdrawal, including archive-only rows.
  // The adapter retains its returned observation privately. Cold scratch may
  // instead use a persisted native task row and its unchanged authority clock.
  function withdrawCoworkBrowserSource(taskId, scope = {}, expected = {}) {
    const entry = byTaskId.get(String(taskId || ''));
    const token = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value);
    const current = () => !!entry && entry === expected.ringEntry && entry === byTaskId.get(String(taskId || ''))
      && entry.turn_id === expected.turnId && typeof expected.current === 'function' && expected.current() === true
      && entry === byTaskId.get(String(taskId || '')) && entry.turn_id === expected.turnId;
    const parentOnly = expected.parent_content === true && scope.agent_id === undefined;
    if (!entry || !/^cse_[A-Za-z0-9]{1,160}$/.test(scope.session_id || '')
      || !token(scope.query_id) || !parentOnly && (![scope.agent_id, scope.native_task_id, scope.tool_id, scope.sdk_session_id].every(token)
      || !/^\d{1,20}$/.test(String(scope.started_sequence || '')))
      || typeof scope.binding !== 'string' || !scope.binding.startsWith(scope.session_id + ':') || scope.binding.length > 1000
      || !parentOnly && (!Number.isFinite(scope.authority_ms) || scope.authority_ms <= 0
      || !['unknown', 'working', 'blocked', 'done', 'cancelled'].includes(scope.authority_state)) || !current()) return 0;
    const matches = row => row && row.manual !== true && row.source == null
      && (parentOnly ? row.cowork_browser_adapter === true && row.cowork_browser_native_child !== true
        : (row.cowork_browser_native_child === true || row.cowork_browser_native_task === true) && row.agent_id === scope.agent_id) && row.cowork_session === scope.session_id
      && row.cowork_query === scope.query_id && row.cowork_binding === scope.binding
      && (parentOnly || row.cowork_native_task_id === scope.native_task_id && row.cowork_native_task_tool_id === scope.tool_id
      && row.cowork_native_sdk_session === scope.sdk_session_id
      && row.cowork_native_task_started_sequence === String(scope.started_sequence));
    const rows = [...new Set([...entry.events, ...entry.thread_events, entry.turn_prompt].filter(matches))];
    const coldProof = rows.some(row => row.cowork_browser_native_child === true
      && row.generated_source_revoked !== true && row.cowork_native_task_withheld !== true
      && (row.cowork_native_authority_ms === scope.authority_ms && row.cowork_native_authority_state === scope.authority_state
        || Number.isSafeInteger(scope.authority_row_seq) && row.seq === scope.authority_row_seq
        && !Object.hasOwn(row, 'cowork_native_authority_ms') && !Object.hasOwn(row, 'cowork_native_authority_state')
        && entry.event_abs_ms.get(row.seq) === scope.authority_ms));
    if (!parentOnly && !expected.observation && !coldProof || !current()) return 0;
    const child = entry.subagents.get(scope.agent_id);
    const ownedState = !parentOnly && child && child.cowork_session === scope.session_id && child.cowork_query === scope.query_id
      && child.cowork_binding === scope.binding && child.last_ms === scope.authority_ms && child.state === scope.authority_state
      && child.current_independent_observation !== true && !child.independent_source
      && (expected.observation ? child === expected.observation : coldProof);
    const removed = new Set(), changed = new Set();
    const bodyKeys = ['text', 'detail', 'command', 'agent_name', 'full_prompt', 'active', 'task', ...(parentOnly ? [] : ['model', 'effort'])];
    // A row this withdrawal already left (no body, its withdrawn tags set) is not withdrawn again: repeating the same
    // withdrawal (a revoked page's binding polled again while its consent stays off) changes no row, so it neither
    // resets the delivered content nor notifies (until 2026-11-06 each such call reset it, on every poll).
    const empty = (row, key) => !Object.hasOwn(row, key) || (key === 'questions' ? Array.isArray(row.questions) && !row.questions.length
      : !!row.answers && typeof row.answers === 'object' && !Array.isArray(row.answers) && !Object.keys(row.answers).length);
    const withdrawnAlready = row => row.generated_source_revoked === true && row.cowork_native_task_withheld === true
      && row.cowork_lifecycle_available === false && row.cowork_native_state_scope === 'retained_history'
      && !bodyKeys.some(key => Object.hasOwn(row, key)) && empty(row, 'questions') && empty(row, 'answers')
      && (row.kind !== 'prompt' || entry.unproven_prompt_seqs.has(row.seq)) && entry.latest_full_prompt_seq !== row.seq;
    for (const row of rows) {
      if (!matches(row)) continue;
      if ((parentOnly || row.kind !== 'stop') && withdrawnAlready(row)) continue;
      changed.add(row.seq);
      if (!parentOnly && row.kind === 'stop') { removed.add(row.seq); continue; }
      // Keep native gate kinds/identities and tool outcomes. Withdraw only this
      // producer's body/metadata, without inventing an answer or another state.
      for (const key of bodyKeys) if (Object.hasOwn(row, key)) delete row[key];
      if (Object.hasOwn(row, 'questions')) row.questions = [];
      if (Object.hasOwn(row, 'answers')) row.answers = {};
      if (row.kind === 'prompt') entry.unproven_prompt_seqs.add(row.seq);
      if (entry.latest_full_prompt_seq === row.seq) { entry.latest_full_prompt = ''; entry.latest_full_prompt_seq = 0; }
      row.generated_source_revoked = true; row.cowork_native_task_withheld = true;
      row.cowork_lifecycle_available = false; row.cowork_native_state_scope = 'retained_history';
    }
    entry.events = entry.events.filter(row => !removed.has(row.seq));
    entry.thread_events = entry.thread_events.filter(row => !removed.has(row.seq));
    for (const seq of removed) entry.event_abs_ms.delete(seq);
    for (const [key, seq] of entry.event_keys) if (changed.has(seq)) entry.event_keys.delete(key);
    if (ownedState) {
      child.state = 'unknown'; child.cowork_lifecycle_available = false; child.cowork_native_state_scope = 'retained_history';
      if (child.current_independent_name !== true) child.name = '';
    }
    if (changed.size || ownedState) {
      entry.base_seq = entry.events.length ? entry.events[0].seq : entry.next_seq;
      entry.content_reset_seq = entry.next_seq++; notify(taskId, entry);
    }
    return changed.size + (ownedState ? 1 : 0);
  }

  // Enrich only a currently owned native Grok permission episode. FIFO
  // retirement does not discard the exact thread row or its original clock.
  function patchGrokChildGateEvent(taskId, seq, expected = {}, patch = {}) {
    const entry = byTaskId.get(String(taskId || ''));
    const token = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value);
    const current = () => !!entry && entry === expected.ringEntry && entry === byTaskId.get(String(taskId || ''))
      && entry.turn_id === expected.turnId && typeof expected.current === 'function' && expected.current() === true
      && entry === byTaskId.get(String(taskId || '')) && entry.turn_id === expected.turnId;
    const allowed = new Set(['command', 'grok_tool_call_id', 'grok_tool_prompt_id', 'grok_child_gate_payload_source', 'remote_host']);
    if (!Number.isSafeInteger(seq) || seq <= 0 || !token(expected.agent_id)
      || typeof expected.grok_child_gate_source_key !== 'string' || !expected.grok_child_gate_source_key
      || expected.grok_child_gate_source_key.length > 4096
      || !Number.isFinite(expected.grok_generation_start_ms) || expected.grok_generation_start_ms <= 0
      || !Number.isFinite(expected.abs_ms) || expected.abs_ms <= 0
      || !patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length
      || Object.keys(patch).some(key => !allowed.has(key)) || !current()) return false;
    if (Object.hasOwn(patch, 'command') && (typeof patch.command !== 'string' || !patch.command.trim() || patch.command.length > 200)
      || Object.hasOwn(patch, 'grok_tool_call_id') && !token(patch.grok_tool_call_id)
      || Object.hasOwn(patch, 'grok_tool_prompt_id') && !token(patch.grok_tool_prompt_id)
      || Object.hasOwn(patch, 'grok_child_gate_payload_source') && patch.grok_child_gate_payload_source !== 'own-native-permission-episode-completion-id'
      || Object.hasOwn(patch, 'remote_host') && (typeof patch.remote_host !== 'string'
        || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/.test(patch.remote_host) || expected.remote_host !== patch.remote_host)) return false;
    const rows = [...new Set([...entry.events, ...entry.thread_events].filter(row => row.seq === seq))];
    if (!rows.length || [...entry.events, ...entry.thread_events].some(row => row.replaces_seq === seq)) return false;
    const clock = entry.event_abs_ms.get(seq) ?? (entry.t0_abs_ms > 0 && Number.isFinite(rows[0].t)
      ? entry.t0_abs_ms + rows[0].t : null);
    const own = row => row.agent_id === expected.agent_id
      && (row.turn_id === expected.turnId || !Object.hasOwn(row, 'turn_id') && entry.events.includes(row))
      && row.grok_child_gate_source_key === expected.grok_child_gate_source_key
      && row.grok_generation_start_ms === expected.grok_generation_start_ms
      && row.manual !== true && row.source == null
      && ['gate_open', 'gate_answered'].includes(row.kind)
      && (row.kind !== 'gate_open' || row.gate_kind === 'permission');
    if (clock !== expected.abs_ms || rows.some(row => !own(row)
      || ['command', 'grok_tool_call_id', 'grok_tool_prompt_id', 'grok_child_gate_payload_source', 'remote_host'].some(key => {
        if (!row[key] || !Object.hasOwn(patch, key) || row[key] === patch[key]) return false;
        const nativeFallback = key === 'command' && token(expected.fallback_command) && row.command === expected.fallback_command
          && !row.grok_tool_call_id && !row.grok_tool_prompt_id && !row.grok_child_gate_payload_source;
        return !nativeFallback;
      }))
      || rows.some(row => row.kind !== rows[0].kind) || !current() || rows.some(row => !own(row))) return false;
    for (const row of rows) Object.assign(row, patch);
    notify(taskId, entry); return true;
  }

  // Parent questions have their own producer seam. Only rows tagged before
  // admission by a genuine native acquisition (local, or SSH on the binding's
  // own host: expected.sourceHost) can receive this body.
  function patchGrokParentQuestion(taskId, seq, expected = {}, payload = {}) {
    const entry=byTaskId.get(String(taskId || ''));
    const {SOURCE,normalizeQuestions}=require('./grok_native_question');
    const hash=value=>require('node:crypto').createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const token=value=>typeof value==='string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value);
    const current=()=>entry && entry===expected.ringEntry && entry===byTaskId.get(String(taskId || ''))
      && entry.turn_id===expected.turnId && expected.current?.()===true
      && entry===byTaskId.get(String(taskId || '')) && entry.turn_id===expected.turnId;
    const questions=normalizeQuestions({questions:payload.questions});
    const sourceHost=typeof expected.sourceHost==='string' ? expected.sourceHost : '';
    let sourceKeyHost=true;
    if (sourceHost) {
      try { const key=JSON.parse(payload.source_key); sourceKeyHost=Array.isArray(key) && key[2]==='ssh' && key[3]===sourceHost; }
      catch { sourceKeyHost=false; }
    }
    if (!Number.isSafeInteger(seq) || seq<=0 || !current() || !questions || !sourceKeyHost
      || JSON.stringify(questions)!==JSON.stringify(payload.questions) || hash(questions)!==payload.payload_sha256
      || payload.source_host!==sourceHost || !token(payload.session_id) || !token(payload.query_id) || !token(payload.tool_call_id)
      || !Number.isSafeInteger(payload.generation_start_ms) || payload.generation_start_ms<=0
      || !Number.isSafeInteger(payload.generation_number) || payload.generation_number<0
      || !Number.isSafeInteger(payload.native_open_ms) || payload.native_open_ms<payload.generation_start_ms
      // A held-live payload (an outstanding question, H29) states no close and no outcome; a completed one states both.
      || !(payload.scope==='held-live-parent-question-payload' && payload.native_close_ms===null && payload.native_outcome===null
        || payload.scope==='retained-completed-parent-question-payload' && Number.isSafeInteger(payload.native_close_ms)
          && payload.native_close_ms>=payload.native_open_ms && ['error','success'].includes(payload.native_outcome))
      || payload.answers_not_observed!==true
      || typeof payload.source_key!=='string' || !payload.source_key || payload.source_key.length>4096
      || typeof expected.fileIdentity!=='string' || !expected.fileIdentity
      || !Array.isArray(payload.accepted_event_ids) || !payload.accepted_event_ids.length || payload.accepted_event_ids.length>256
      || payload.accepted_event_ids.some(id=>typeof id!=='string' || !id.startsWith(payload.session_id+'-')
        || !/^\d{1,20}$/.test(id.slice(payload.session_id.length+1)))) return false;
    const rows=[...new Set([...entry.events,...entry.thread_events].filter(row=>row.seq===seq))];
    // A sibling re-arm (same native source, only linked_at re-stamped) withdrew this row, or a fresh reader of the
    // same binding did (a restart over the retained ring); the binding may re-adopt it only as the adapter's
    // verified withdrawn row of that source (exact old key/file).
    const adopt=expected.adoptFrom && typeof expected.adoptFrom.sourceKey==='string'
      && (expected.adoptFrom.sourceKey===payload.source_key
        || require('./grok_live_adapter').grokSiblingBinding(expected.adoptFrom.sourceKey,payload.source_key))
      && typeof expected.adoptFrom.fileIdentity==='string' && expected.adoptFrom.fileIdentity ? expected.adoptFrom : null;
    const ownedSource=row=>row.grok_question_source_key===payload.source_key && row.grok_question_file_identity===expected.fileIdentity
      || !!adopt && row.grok_question_revoked===true && !row.questions?.length && !row.grok_question_payload_sha256
        && row.grok_question_source_key===adopt.sourceKey && row.grok_question_file_identity===adopt.fileIdentity;
    const owned=row=>row.kind==='gate_open' && row.gate_kind==='question' && !row.agent_id && !row.manual && row.source==null
      && (row.turn_id===expected.turnId || !Object.hasOwn(row,'turn_id') && entry.events.includes(row))
      && row.grok_question_source===SOURCE && ownedSource(row)
      && row.grok_question_session_id===payload.session_id
      && row.grok_question_generation_start_ms===payload.generation_start_ms
      && row.grok_question_generation_number===payload.generation_number && row.grok_question_native_open_ms===payload.native_open_ms;
    if (!rows.length || rows.some(row=>!owned(row)) || [...entry.events,...entry.thread_events].some(row=>row.replaces_seq===seq)
      || entry.event_abs_ms.get(seq)!==payload.native_open_ms
      || rows.some(row=>row.questions?.length && (!row.grok_question_payload_sha256
        || row.grok_question_payload_sha256!==payload.payload_sha256 || hash(row.questions)!==payload.payload_sha256)
        || row.grok_question_tool_call_id && row.grok_question_tool_call_id!==payload.tool_call_id
        || row.grok_question_query_id && row.grok_question_query_id!==payload.query_id)
      || !current()) return false;
    const patch={questions:structuredClone(questions),grok_question_tool_call_id:payload.tool_call_id,
      grok_question_query_id:payload.query_id,grok_question_payload_sha256:payload.payload_sha256,
      grok_question_native_close_ms:payload.native_close_ms,grok_question_native_outcome:payload.native_outcome,
      grok_question_accepted_event_ids:[...payload.accepted_event_ids],grok_question_answers_not_observed:true,
      grok_question_source_key:payload.source_key,grok_question_file_identity:expected.fileIdentity};
    if (rows.every(row=>Object.entries(patch).every(([key,value])=>JSON.stringify(row[key])===JSON.stringify(value))))return true;
    for(const row of rows){Object.assign(row,patch);delete row.grok_question_revoked;}
    entry.content_reset_seq=entry.next_seq-1;notify(taskId,entry);return true;
  }

  function withdrawGrokParentQuestion(taskId, scope = {}, expected = {}) {
    const entry=byTaskId.get(String(taskId || ''));
    const {SOURCE}=require('./grok_native_question');
    const current=()=>entry && entry===expected.ringEntry && entry===byTaskId.get(String(taskId || ''))
      && expected.current?.()===true && entry===byTaskId.get(String(taskId || ''));
    if (!current() || typeof scope.sourceKey!=='string' || !scope.sourceKey || !scope.sessionId)return 0;
    const hash=value=>require('node:crypto').createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const all=[...new Set([...entry.events,...entry.thread_events])];
    const rows=all.filter(row=>row.kind==='gate_open' && row.gate_kind==='question' && !row.agent_id && !row.manual && row.source==null
      && row.grok_question_source===SOURCE && row.grok_question_source_key===scope.sourceKey
      && row.grok_question_session_id===scope.sessionId && row.grok_question_payload_sha256
      && (!scope.fileIdentity || row.grok_question_file_identity===scope.fileIdentity)
      && (!scope.queryId || row.grok_question_query_id===scope.queryId)
      && (!scope.toolCallId || row.grok_question_tool_call_id===scope.toolCallId)
      && !all.some(other=>other.replaces_seq===row.seq)
      && hash(row.questions || [])===row.grok_question_payload_sha256);
    if (!current())return 0;
    const changed=new Set();
    for(const row of rows){row.questions=[];row.grok_question_revoked=true;changed.add(row.seq);
      for(const key of ['grok_question_tool_call_id','grok_question_query_id','grok_question_payload_sha256',
        'grok_question_native_close_ms','grok_question_native_outcome','grok_question_accepted_event_ids','grok_question_answers_not_observed'])delete row[key];}
    if(changed.size){entry.content_reset_seq=entry.next_seq-1;notify(taskId,entry);}
    return changed.size;
  }

  // Desktop Cloud Code/Cowork sidecars are already tagged with exact native
  // session and restored watch binding. Their body consent does not revoke the
  // separately served model/lifecycle metadata or the user's manual task text.
  function clearGeneratedSourceContent(taskId, scope = {}) {
    const entry = byTaskId.get(String(taskId || ''));
    if (!entry || typeof scope.session_id !== 'string' || !scope.session_id) return 0;
    const cleared = new Set();
    const ownedChildren = new Set();
    const desktop = scope.source_kind === 'claude-desktop-cowork-chrome';
    for (const event of new Set([...entry.events, ...entry.thread_events, entry.turn_prompt,
      ...(coworkChildModelAnchors.get(entry)?.values() || [])].filter(Boolean))) {
      if (event.cowork_session !== scope.session_id || scope.binding && event.cowork_binding !== scope.binding) continue;
      if (desktop && (event.source_kind !== scope.source_kind || event.manual === true || event.source != null)) continue;
      if (event.cowork_cloud_native_content === true && (event.manual === true || event.source != null)) continue;
      if (ownCoworkChildModel(event) && event.model) { cleared.add(event.seq); withdrawCoworkChildModel(event); }
      if (event.agent_id) ownedChildren.add(event.agent_id);
      if (event.kind === 'tool_start' && ['Agent','Task'].includes(event.name)) {
        const childId = event.cowork_tool_id || event.tool_call_id || event.tool_use_id;
        if (typeof childId === 'string' && entry.subagents.has(childId)) ownedChildren.add(childId);
      }
      const fields = ['text', 'detail', 'command', 'active', 'agent_name', 'task', 'full_prompt'];
      // Only the new native Cloud query-owned list can withdraw numeric body
      // counters. Older SDK/other producers retain their existing policy.
      const nativeTodo = event.kind === 'todo' && event.cowork_cloud_native_content === true
        && event.cowork_cloud_native_todo === true && /^[A-Za-z0-9_.:-]{1,200}$/.test(event.cowork_cloud_native_sdk || '')
        && /^[A-Za-z0-9_.:-]{1,200}$/.test(event.cowork_query || '') && /^\d+$/.test(event.cowork_seq || '')
        && /^[A-Za-z0-9_.:-]{1,200}$/.test(event.cowork_event_id || '')
        && typeof event.cowork_part === 'string' && /^todo:[A-Za-z0-9_.:-]{1,200}$/.test(event.cowork_part);
      if (nativeTodo || desktop && event.kind === 'todo') {
        const checklistFields = desktop
          ? ['done', 'total', 'native_todo_sha256', 'native_todo_source', 'native_todo_query_id', 'native_todo_call_id', 'native_todo_cleared']
          : ['done', 'total'];
        for (const key of checklistFields) {
          if (!Object.hasOwn(event, key)) continue;
          delete event[key];
          cleared.add(event.seq);
        }
      }
      if (fields.some(key => !!event[key]) || event.questions?.length || Object.keys(event.answers || {}).length || entry.latest_full_prompt_seq === event.seq) cleared.add(event.seq);
      for (const key of fields) if (Object.hasOwn(event,key)) event[key] = '';
      event.questions = []; event.answers = {}; event.generated_source_revoked = true;
      event.cowork_lifecycle_available = false; event.cowork_native_state_scope = 'retained_history';
      if (event.kind === 'prompt') entry.unproven_prompt_seqs.add(event.seq);
      if (entry.latest_full_prompt_seq === event.seq) { entry.latest_full_prompt = ''; entry.latest_full_prompt_seq = 0; }
    }
    for (const [key, seq] of entry.event_keys) if (cleared.has(seq)) entry.event_keys.delete(key);
    for (const id of ownedChildren) {
      const child = entry.subagents.get(id);
      if (child?.cowork_session === scope.session_id && (!scope.binding || child.cowork_binding === scope.binding)) {
        child.cowork_lifecycle_available = false; child.cowork_native_state_scope = 'retained_history';
        if (!['done', 'cancelled'].includes(child.state)) child.state = 'unknown';
        cleared.add(`scope:${id}`);
      }
      const independentName = child?.current_independent_name === true;
      if (child) for (const key of ['name', 'prompt', 'description']) if (!(key === 'name' && independentName) && Object.hasOwn(child,key)) {
        if (child[key]) cleared.add(`child:${id}`);
        child[key] = '';
      }
    }
    if (cleared.size) {
      entry.browser_content_epoch = (entry.browser_content_epoch || 0) + 1;
      if (desktop) entry.content_reset_seq = entry.next_seq++;
      notify(taskId, entry);
    }
    return cleared.size;
  }

  function clearCodeSourceContent(taskId, scope = {}) {
    const entry = byTaskId.get(String(taskId || ''));
    if (!entry || typeof scope.conversation_id !== 'string' || !scope.conversation_id) return 0;
    const owned = new Set(), changed = new Set(), children = new Set(), removedTodos = new Set();
    for (const event of new Set([...entry.events, ...entry.thread_events, entry.turn_prompt].filter(Boolean))) {
      if (event.code_session !== scope.conversation_id || !(event.code_content === true || event.code_agent_name_content === true || event.code_revoked === true)) continue;
      if (scope.binding && event.code_binding && event.code_binding !== scope.binding) continue;
      if (Number.isInteger(scope.tab_id) && Number.isInteger(event.code_tab_id) && event.code_tab_id !== scope.tab_id) continue;
      if (scope.except_epoch != null && event.code_body_epoch === scope.except_epoch) continue;
      owned.add(event.seq);
      if (event.kind === 'todo') { removedTodos.add(event.seq); changed.add(event.seq); }
      if (event.agent_id) children.add(event.agent_id);
      if (event.kind === 'tool_start' && ['Agent','Task'].includes(event.name) && event.code_tool_id) children.add(event.code_tool_id);
      const fields = ['text','detail','command','active','agent_name','task','full_prompt'];
      if (fields.some(k => !!event[k]) || event.questions?.length || Object.keys(event.answers || {}).length || entry.latest_full_prompt_seq === event.seq) changed.add(event.seq);
      for (const key of fields) if (Object.hasOwn(event,key)) event[key] = '';
      event.questions = []; event.answers = {}; event.code_content = false; event.code_agent_name_content = false; event.code_revoked = true;
      if (event.kind === 'prompt') entry.unproven_prompt_seqs.add(event.seq);
      if (entry.latest_full_prompt_seq === event.seq) { entry.latest_full_prompt = ''; entry.latest_full_prompt_seq = 0; }
    }
    for (const [key, seq] of entry.event_keys) if (owned.has(seq)) { entry.event_keys.delete(key); changed.add(seq); }
    if (removedTodos.size) {
      entry.events = entry.events.filter(event => !removedTodos.has(event.seq));
      entry.thread_events = entry.thread_events.filter(event => !removedTodos.has(event.seq));
      for (const seq of removedTodos) entry.event_abs_ms.delete(seq);
    }
    for (const id of children) {
      const child = entry.subagents.get(id);
      if (child) for (const key of ['name','prompt','description']) if (child[key]) { child[key] = ''; changed.add('child:'+id); }
    }
    if (changed.size) { entry.browser_content_epoch = (entry.browser_content_epoch || 0) + 1;
      entry.content_reset_seq = entry.next_seq++; notify(taskId, entry); }
    return changed.size;
  }

  // Withdraw only this Cloud Cowork stats producer's contribution. Independent
  // SDK/manual metadata and native event clocks remain intact across archives.
  function observeAgyToolCompletion(taskId, projection, expected = {}) {
    const id = String(taskId || ''), entry = byTaskId.get(id), p = projection;
    const { AGY_APP_NATIVE_SPAWN_SOURCE, AGY_APP_NATIVE_SPAWN_CLOCK } = require('./agy_done_basis');
    const appSpawn = p?.source === AGY_APP_NATIVE_SPAWN_SOURCE;
    const current = () => entry === byTaskId.get(id) && entry === expected.ringEntry && entry?.turn_id === expected.turnId;
    const hex = value => /^[a-f0-9]{64}$/.test(value || '');
    if (!entry || !current() || typeof expected.current !== 'function' || expected.current() !== true || !current()
      || !p || !appSpawn && p.source !== 'agy-native-own-tool-hook-pair' || !hex(p.binding) || !hex(p.query_sha256)
      || !Number.isSafeInteger(p.native_user_step_index) || p.native_user_step_index < 0
      || !Number.isSafeInteger(p.native_tool_step_index) || p.native_tool_step_index <= p.native_user_step_index
      || !Number.isSafeInteger(p.expected_start_seq) || !Number.isFinite(p.expected_start_abs_ms)
      || typeof p.expected_start_name !== 'string' || typeof p.expected_start_detail !== 'string') return false;
    const event = p.event;
    if (!event || event.kind !== 'tool_end' || event.agent_id || event.name !== p.expected_start_name
      || event.detail !== p.expected_start_detail || typeof event.ok !== 'boolean'
      || event.agy_native_step_index !== p.native_tool_step_index || event.agy_tool_completion_source !== p.source
      || event.agy_tool_completion_binding !== p.binding || event.agy_tool_completion_query_sha256 !== p.query_sha256
      || !Number.isFinite(event.abs_ms) || event.abs_ms <= 0 || event.abs_ms !== event.agy_tool_post_observed_ms
      || !Number.isFinite(event.agy_tool_pre_observed_ms) || event.agy_tool_pre_observed_ms < p.expected_start_abs_ms
      || event.abs_ms < event.agy_tool_pre_observed_ms
      || (appSpawn ? event.name !== 'invoke_subagent' || !event.ok || event.agy_tool_clock_basis !== AGY_APP_NATIVE_SPAWN_CLOCK
        : !['hook-process-wall-clock', 'same-host-hook-observation'].includes(event.agy_tool_clock_basis))) return false;
    const starts = entry.events.filter(row => row.kind === 'tool_start' && !row.agent_id && row.seq === p.expected_start_seq
      && row.name === p.expected_start_name && (row.detail || '') === p.expected_start_detail
      && entry.event_abs_ms.get(row.seq) === p.expected_start_abs_ms);
    if (starts.length !== 1 || entry.events.some(row => row.kind === 'tool_end' && !row.agent_id && row.name === event.name
      && row.agy_native_step_index === p.native_tool_step_index)
      || expected.current() !== true || !current()) return false;
    return append(id, [event]) > 0;
  }

  function clearAgyToolCompletions(taskId, scope = {}, expected = {}) {
    const id = String(taskId || ''), entry = byTaskId.get(id);
    const { AGY_APP_NATIVE_SPAWN_SOURCE } = require('./agy_done_basis');
    const current = () => entry === byTaskId.get(id) && entry === expected.ringEntry && entry?.turn_id === expected.turnId;
    if (!entry || !current() || typeof expected.current !== 'function' || expected.current() !== true || !current()
      || ![AGY_APP_NATIVE_SPAWN_SOURCE, 'agy-native-own-tool-hook-pair'].includes(scope.source) || !/^[a-f0-9]{64}$/.test(scope.binding || '')
      || !/^[a-f0-9]{64}$/.test(scope.query_sha256 || '')) return 0;
    const own = row => row.kind === 'tool_end' && !row.agent_id && row.agy_tool_completion_source === scope.source
      && row.agy_tool_completion_binding === scope.binding && row.agy_tool_completion_query_sha256 === scope.query_sha256;
    const seqs = new Set([...entry.events, ...entry.thread_events].filter(own).map(row => row.seq));
    if (!seqs.size || expected.current() !== true || !current()) return 0;
    entry.events = entry.events.filter(row => !own(row)); entry.thread_events = entry.thread_events.filter(row => !own(row));
    for (const seq of seqs) entry.event_abs_ms.delete(seq);
    for (const [key, seq] of entry.event_keys) if (seqs.has(seq)) entry.event_keys.delete(key);
    entry.content_reset_seq = entry.next_seq++; notify(id, entry); return seqs.size;
  }

  function clearAgyAppSummaryStop(taskId) {
    const id = String(taskId || ''), entry = byTaskId.get(id);
    if (!entry) return;
    const seqs = new Set(entry.events.filter(row => row.kind === 'stop' && !row.agent_id
      && row.agy_stop_clock === 'agy-native-summaries-row-terminal').map(row => row.seq));
    if (!seqs.size) return;
    entry.events = entry.events.filter(row => !seqs.has(row.seq));
    entry.thread_events = entry.thread_events.filter(row => !seqs.has(row.seq));
    for (const seq of seqs) entry.event_abs_ms.delete(seq);
    for (const [key, seq] of entry.event_keys) if (seqs.has(seq)) entry.event_keys.delete(key);
    entry.content_reset_seq = entry.next_seq++;
    notify(id, entry);
  }

  // Child SYSTEM task results have a separate private owner from root AGY
  // hook completions. Persisted/JSON tags never recreate these live receipts.
  const agyChildResults=new WeakMap(),agyChildPublications=new WeakMap();
  const AGY_CHILD_RESULT='agy-native-own-child-task-result-v1';
  const agyResultTaskWatch=t=>t?.watch_tracking||t?.cursor_tracking||t?.paused_watch_tracking||(t?.watch_finished?t.completed_watch_tracking:null)||t?.completed_watch_tracking?.clear_cancelled&&t.completed_watch_tracking;
  function childResultMap(entry){let m=agyChildResults.get(entry);if(!m){m=new Map();agyChildResults.set(entry,m);}return m;}
  const childObservationShape=o=>{if(!o)return null;const v={...o};delete v.name;delete v.type;delete v.last_ms;return JSON.stringify(v);};
  function childResultOwned(r){try{const observation=r.entry.subagents.get(r.child);return observation&&childObservationShape(observation)===r.observationShape
    &&(observation===r.observation||(observation.name!==r.observationName||observation.type!==r.observationType)&&observation.last_ms>=r.observationLast)&& r.task.id===r.id&&r.task.created_at===r.birth
    &&agyResultTaskWatch(r.task)===r.watch&&r.watch.stream_optin===true
    &&byTaskId.get(r.id)===r.entry&&r.entry.turn_id===r.turn
    &&r.entry.events.includes(r.start)&&r.start.kind==='tool_start'&&r.start.agent_id===r.child
    &&r.start.seq===r.startSeq&&r.start.agy_native_call_step===r.callStep&&r.start.agy_native_call_sha256===r.callHash
    &&r.start.detail===r.detail&&r.start.name==='run_command'
    &&(!r.enrolled||r.start.native_input===r.input&&r.start.agy_child_task_result_source===AGY_CHILD_RESULT&&r.start.agy_child_task_result_id===r.key)
    &&(!r.end||r.end.native_result===r.result&&JSON.stringify(r.end)===r.endWire
      &&r.entry.thread_events.some(e=>e.seq===r.end.seq&&e.native_result===r.result&&e.agy_child_task_result_id===r.key))&&r.start.manual!==true&&r.start.source!=='manual'
    ;}catch{return false;}}
  function childResultCurrent(r){try{return childResultOwned(r)&&r.current()===true&&childResultOwned(r)&&r.passive()===true&&childResultOwned(r);}catch{return false;}}
  function removeChildResult(entry,r){
    const m=childResultMap(entry);if(m.get(r.key)!==r)return;
    m.delete(r.key);
    // Only remove our own exact end; a manual replacement remains independent.
    if(r.end){entry.events=entry.events.filter(e=>e!==r.end);entry.thread_events=entry.thread_events.filter(e=>!(e.seq===r.end.seq&&e.native_result===r.result));
      entry.event_abs_ms.delete(r.end.seq);for(const[k,v]of entry.event_keys)if(v===r.end.seq)entry.event_keys.delete(k);}
    for(const start of [r.start,...entry.thread_events.filter(e=>e.seq===r.startSeq)]){
      if(start.native_input===r.input)delete start.native_input;
      if(start.agy_child_task_result_source===AGY_CHILD_RESULT&&start.agy_child_task_result_id===r.key){delete start.agy_child_task_result_source;delete start.agy_child_task_result_id;}
    }
    entry.content_reset_seq=entry.next_seq++;
  }
  function reconcileAgyChildToolResults(entry){
    const m=childResultMap(entry);for(const r of [...m.values()])if(!r.pending&&!childResultCurrent(r))removeChildResult(entry,r);
    // Restored/copied source tags carry no current private receipt.
    const valid=e=>[...m.values()].some(r=>e.agy_child_task_result_id===r.key
      &&(e.seq===r.startSeq&&e.native_input===r.input||e.kind==='tool_end'&&e.native_result===r.result));
    const orphan=[...entry.events,...entry.thread_events].filter(e=>e.agy_child_task_result_source===AGY_CHILD_RESULT&&!valid(e));
    if(orphan.length){const ends=new Set(orphan.filter(e=>e.kind==='tool_end'));
      entry.events=entry.events.filter(e=>!ends.has(e));entry.thread_events=entry.thread_events.filter(e=>!ends.has(e));
      for(const e of orphan){if(e.kind==='tool_start'){delete e.native_input;delete e.agy_child_task_result_source;delete e.agy_child_task_result_id;}
        else{entry.event_abs_ms.delete(e.seq);for(const[k,v]of entry.event_keys)if(v===e.seq)entry.event_keys.delete(k);}}
      entry.content_reset_seq=entry.next_seq++;
    }
  }

  function clearCloudCoworkStatsMetadata(taskId, scope = {}, expected = {}) {
    const id = String(taskId || ''), entry = byTaskId.get(id);
    const current = () => entry === byTaskId.get(id) && entry === expected.ringEntry && entry?.turn_id === expected.turnId;
    if (!entry || !current() || typeof expected.current !== 'function' || expected.current() !== true || !current()
      || scope.source !== 'claude-cloud-cowork-stats' || typeof scope.binding !== 'string' || !scope.binding
      || !/^cse_[A-Za-z0-9]{1,160}$/.test(scope.session_id || '')) return 0;
    const rows = [...new Set([...entry.events, ...entry.thread_events, entry.turn_meta, entry.last_primary_meta].filter(Boolean))];
    const own = row => row?.kind === 'meta' && !row.agent_id && row.manual !== true && row.source !== 'manual'
      && row.cloud_cowork_stats_source === scope.source && row.cloud_cowork_stats_binding === scope.binding
      && row.cloud_cowork_stats_session === scope.session_id;
    const owned = rows.filter(own), seqs = new Set(owned.map(row => row.seq));
    if (!owned.length || expected.current() !== true || !current()) return 0;
    let changed = 0;
    for (const row of owned) {
      if (row.model || row.effort || row.effort_cleared || row.model_cleared || !row.cloud_cowork_stats_revoked) changed++;
      for (const key of ['model', 'effort', 'usage', 'model_source', 'model_label', 'model_observed_at', 'effort_cleared', 'model_cleared']) delete row[key];
      row.cloud_cowork_stats_revoked = true;
    }
    for (const [key, seq] of entry.event_keys) if (seqs.has(seq)) { entry.event_keys.delete(key); changed++; }
    if (changed) { entry.content_reset_seq = entry.next_seq++; notify(id, entry); }
    return changed;
  }

  function clearCodeSourceMetadata(taskId, scope = {}) {
    const entry=byTaskId.get(String(taskId||''));
    if(!entry || typeof scope.conversation_id!=='string' || !scope.conversation_id
      || !Number.isInteger(scope.tab_id) || scope.tab_id<=0 || typeof scope.binding!=='string' || !scope.binding)return 0;
    const rows=[...new Set([...entry.events,...entry.thread_events].filter(Boolean))],changed=new Set(),owned=new Set();
    for(const event of rows){
      if(event.kind!=='meta' || event.agent_id || event.manual===true || event.source==='manual')continue;
      const explicit=event.code_metadata_binding===scope.binding && event.code_metadata_session===scope.conversation_id && event.code_metadata_tab_id===scope.tab_id;
      const feed=event.code_session===scope.conversation_id && event.code_tab_id===scope.tab_id && typeof event.code_binding==='string' && !!event.code_binding;
      // Old Web stats rows had no source tag. Admit only their generated signature
      // after a uniquely attributable Code primary prompt in the same ring turn.
      const prior=rows.filter(p=>p.kind==='prompt'&&!p.agent_id&&p.turn_id===event.turn_id&&p.seq<event.seq).sort((a,b)=>b.seq-a.seq)[0];
      const legacy=!event.code_metadata_binding && !event.code_session && Number.isInteger(event.stats_revision)
        && event.stats_turn===event.turn_id && prior?.code_session===scope.conversation_id && prior.code_tab_id===scope.tab_id;
      if(!explicit && !feed && !legacy)continue;
      owned.add(event.seq);
      if(event.model || event.effort || event.usage || event.model_label || event.model_source || event.code_metadata_revoked!==true)changed.add(event.seq);
      for(const field of ['model','effort','usage','model_label','model_source','model_observed_at'])if(Object.hasOwn(event,field))delete event[field];
      event.model_cleared=true;event.effort_cleared=true;event.code_metadata_revoked=true;
    }
    for(const [key,seq] of entry.event_keys)if(owned.has(seq)){entry.event_keys.delete(key);changed.add(seq);}
    if(changed.size){entry.content_reset_seq=entry.next_seq++;notify(taskId,entry);}
    return changed.size;
  }

  // Restore only the current Code query's own revoked/placeholder prompt after
  // a fresh authorized capture. This changes no generation or native clock.
  function restoreCodeSourcePrompt(taskId, seq, projection, expected = {}) {
    const entry = byTaskId.get(String(taskId || '')), p = projection;
    const current = entry?.turn_prompt;
    if (!entry || entry !== expected.ringEntry || entry.turn_id !== expected.turnId
      || typeof expected.current !== 'function' || expected.current() !== true
      || !current || current.seq !== seq || current.kind !== 'prompt' || current.agent_id
      || !(current.code_revoked === true || current.prompt_origin === 'adapter_placeholder')
      || !p || p.code_session !== current.code_session || p.code_tab_id !== current.code_tab_id
      || p.code_event_id !== current.code_event_id || p.code_seq !== current.code_seq
      || !p.code_query_id || p.code_query_id !== expected.expectedQueryId
      || current.code_query_id && current.code_query_id !== p.code_query_id
      || !p.code_binding || p.code_binding !== expected.binding || p.code_content !== true
      || !/^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(p.code_body_epoch || '')
      || typeof p.full_prompt !== 'string' || !p.full_prompt.trim() || p.full_prompt.length > 4000
      || typeof p.text !== 'string') return false;
    const full = p.full_prompt.trim(), oneLine = full.replace(/\s+/g, ' ').trim();
    const preview = oneLine.length > 200 ? oneLine.slice(0,199) + '…' : oneLine;
    if (p.text !== preview || expected.current() !== true) return false;
    const patch = { text: preview, prompt_origin: 'human', code_content: true, code_revoked: false };
    for (const key of ['code_session','code_tab_id','code_event_id','code_seq','code_query_id','code_binding','code_body_epoch']) patch[key] = p[key];
    for (const event of new Set([current, ...entry.events, ...entry.thread_events])) if (event?.seq === seq) Object.assign(event, patch);
    entry.latest_full_prompt = full; entry.latest_full_prompt_seq = seq;
    entry.unproven_prompt_seqs.delete(seq);
    entry.content_reset_seq = entry.next_seq++;
    notify(taskId, entry); return true;
  }

  // A fresh authorized history read restores only this exact typed Gemini prompt in place.
  // Keep the observation time for ordering, but the retained source has no native clock to display.
  function restoreGeminiHistoryPrompt(taskId, seq, projection, expected = {}) {
    const entry=byTaskId.get(String(taskId||'')),p=projection,current=entry?.turn_prompt;
    const owned=()=>entry===byTaskId.get(String(taskId||'')) && entry===expected.ringEntry && entry.turn_id===expected.turnId
      && entry.turn_prompt===current && current?.seq===seq && current.kind==='prompt' && !current.agent_id;
    const {nativeQueryId,nativeResponseId,streamBinding}=expected;
    const historyOwner=current?.gemini_native_query_id===nativeQueryId&&current?.gemini_native_response_id===nativeResponseId
      &&current?.browser_turn_id===`gemini-history:${nativeQueryId}:${nativeResponseId}`
      &&current?.browser_stream_binding===expected.binding;
    // The other producer can transfer only its prospectively bound DOM turn, after
    // that same turn observed the paired completion. An untyped placeholder cannot.
    const domOwner=typeof streamBinding==='string'&&streamBinding.length>0&&current?.browser_stream_binding===streamBinding
      &&current?.browser_turn_id===`gemini-dom:${nativeQueryId}`&&current?.gemini_dom_query_id===nativeQueryId
      && (current?.gemini_dom_response_id === nativeResponseId || !current?.gemini_dom_response_id
        && current?.browser_stream_epoch === p?.browser_stream_epoch && expected.domTerminalObserved === true)
      && (current?.browser_stream_content === true || current?.browser_stream_revoked === true)
      && /^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(current?.browser_stream_epoch || '');
    if(!entry || !owned() || typeof expected.current!=='function' || expected.current()!==true || !owned()
      || !(current.browser_stream_revoked===true || current.prompt_origin==='adapter_placeholder')
      || !p || !/^r_[0-9a-f]{16}$/.test(expected.nativeQueryId||'') || !/^rc_[0-9a-f]{16}$/.test(expected.nativeResponseId||'')
      || (!historyOwner&&!domOwner) || p.gemini_native_query_id!==nativeQueryId || p.gemini_native_response_id!==nativeResponseId
      || p.browser_turn_id!==`gemini-history:${nativeQueryId}:${nativeResponseId}` || current.browser_stream_provider!=='gemini' || p.browser_stream_provider!=='gemini'
      || p.browser_stream_conversation_id!==current.browser_stream_conversation_id || !p.browser_stream_conversation_id
      || !Number.isInteger(p.browser_stream_tab_id) || p.browser_stream_tab_id<=0 || p.browser_stream_tab_id!==current.browser_stream_tab_id
      || !p.browser_stream_binding || p.browser_stream_binding!==expected.binding
      || p.browser_stream_content!==true || p.history_only!==true || p.lifecycle_available!==false
      || !/^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(p.browser_stream_epoch||'')
      || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(p.gemini_history_source_epoch||'')
      || typeof p.full_prompt!=='string' || !p.full_prompt.trim() || p.full_prompt.length>4000 || typeof p.text!=='string')return false;
    const requestFields=['gemini_history_request_id','gemini_history_request_sequence','gemini_history_generation_sequence','gemini_history_request_started_at'];
    if(requestFields.some(k=>Object.hasOwn(p,k)) && (!/^[A-Za-z0-9_.:-]{1,200}$/.test(p.gemini_history_request_id||'')
      || !Number.isSafeInteger(p.gemini_history_request_sequence)||p.gemini_history_request_sequence<1
      || !Number.isSafeInteger(p.gemini_history_generation_sequence)||p.gemini_history_generation_sequence<0
      || !Number.isFinite(p.gemini_history_request_started_at)||p.gemini_history_request_started_at<=0))return false;
    const full=p.full_prompt.trim(),oneLine=full.replace(/\s+/g,' ').trim(),preview=oneLine.length>200?oneLine.slice(0,199)+'…':oneLine;
    if(p.text!==preview || expected.current()!==true || !owned())return false;
    const patch={text:preview,t:null,clock_source:'retained-history-without-native-clock',prompt_origin:'human',
      browser_stream_content:true,browser_stream_revoked:false,history_only:true,lifecycle_available:false};
    for(const key of ['browser_turn_id','gemini_native_query_id','gemini_native_response_id','gemini_history_source_epoch','browser_stream_provider',
      'browser_stream_conversation_id','browser_stream_tab_id','browser_stream_binding','browser_stream_epoch'])patch[key]=p[key];
    for(const key of requestFields)if(Object.hasOwn(p,key))patch[key]=p[key];
    for (const event of new Set([current, ...entry.events, ...entry.thread_events])) {
      if (event?.seq !== seq) continue;
      Object.assign(event, patch);
      delete event.gemini_dom_query_id;
      delete event.gemini_dom_response_id;
    }
    for(const [key,ownedSeq]of entry.event_keys)if(ownedSeq===seq)entry.event_keys.delete(key);
    entry.event_keys.set(replayKey(current,entry.event_abs_ms.get(seq)),seq);
    entry.latest_full_prompt=full;entry.latest_full_prompt_seq=seq;entry.unproven_prompt_seqs.delete(seq);
    entry.content_reset_seq=entry.next_seq++;notify(taskId,entry);return true;
  }

  function restoreChatGptHistoryPrompt(taskId, seq, projection, expected = {}) {
    const entry=byTaskId.get(String(taskId||'')),p=projection,current=entry?.turn_prompt;
    const owned=()=>entry===byTaskId.get(String(taskId||'')) && entry===expected.ringEntry && entry.turn_id===expected.turnId
      && entry.turn_prompt===current && current?.seq===seq && current.kind==='prompt' && !current.agent_id;
    if(!entry || !owned() || typeof expected.current!=='function' || expected.current()!==true || !owned()
      || !(current.browser_stream_revoked===true || current.prompt_origin==='adapter_placeholder')
      || !p || ![expected.nativeWorkingTurnId,expected.nativeMessageId,expected.nativeUserMessageId,expected.nativeRequestId].every(v=>/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v||''))
      || current.chatgpt_native_working_turn_id!==expected.nativeWorkingTurnId || current.chatgpt_native_message_id!==expected.nativeMessageId
      || current.chatgpt_native_user_message_id!==expected.nativeUserMessageId || current.chatgpt_native_request_id!==expected.nativeRequestId
      || p.chatgpt_native_user_message_id!==expected.nativeUserMessageId || p.chatgpt_native_request_id!==expected.nativeRequestId
      || p.chatgpt_native_working_turn_id!==expected.nativeWorkingTurnId || p.chatgpt_native_message_id!==expected.nativeMessageId
      || current.browser_turn_id!==`chatgpt-history:${expected.nativeWorkingTurnId}:${expected.nativeMessageId}`
      || p.browser_turn_id!==current.browser_turn_id || current.browser_stream_provider!=='chatgpt' || p.browser_stream_provider!=='chatgpt'
      || p.browser_stream_conversation_id!==current.browser_stream_conversation_id || !p.browser_stream_conversation_id
      || !Number.isInteger(p.browser_stream_tab_id) || p.browser_stream_tab_id<=0 || p.browser_stream_tab_id!==current.browser_stream_tab_id
      || !p.browser_stream_binding || p.browser_stream_binding!==expected.binding || current.browser_stream_binding!==expected.binding
      || p.browser_stream_content!==true || p.history_only!==true || p.lifecycle_available!==false
      || !/^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(p.browser_stream_epoch||'')
      || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(p.chatgpt_history_source_epoch||'')
      || typeof p.full_prompt!=='string' || !p.full_prompt.trim() || p.full_prompt.length>4000 || typeof p.text!=='string')return false;
    const full=p.full_prompt.trim(),oneLine=full.replace(/\s+/g,' ').trim(),preview=oneLine.length>200?oneLine.slice(0,199)+'…':oneLine;
    if(p.text!==preview || expected.current()!==true || !owned())return false;
    const patch={text:preview,prompt_origin:'human',browser_stream_content:true,browser_stream_revoked:false,history_only:true,lifecycle_available:false};
    for(const key of ['browser_turn_id','chatgpt_native_working_turn_id','chatgpt_native_message_id','chatgpt_native_user_message_id','chatgpt_native_request_id','chatgpt_history_source_epoch','browser_stream_provider',
      'browser_stream_conversation_id','browser_stream_tab_id','browser_stream_binding','browser_stream_epoch'])patch[key]=p[key];
    for(const event of new Set([current,...entry.events,...entry.thread_events]))if(event?.seq===seq)Object.assign(event,patch);
    for(const [key,ownedSeq]of entry.event_keys)if(ownedSeq===seq)entry.event_keys.delete(key);
    entry.event_keys.set(replayKey(current,entry.event_abs_ms.get(seq)),seq);
    entry.latest_full_prompt=full;entry.latest_full_prompt_seq=seq;entry.unproven_prompt_seqs.delete(seq);
    entry.content_reset_seq=entry.next_seq++;notify(taskId,entry);return true;
  }

  // D2 (2026-11-08): the page's own record of the CURRENT turn takes over that turn's own stream prompt row in place, keeping
  // its ring turn. On chatgpt.com the record is read only when the page loads: a reload (the lane's native read, or the user's)
  // starts a new document, whose body consent withdraws the stream rows the earlier document served (they stay as revoked
  // rows on their own turns), and the page's record of the last turn is then the only source of that turn's prompt and reply.
  // Only the body adapter's own prompt row of exactly that native turn (its browser_turn_id is the stream's native turn id),
  // on the same watch binding, conversation and tab, is taken over, and only with a current record projection of that turn.
  function adoptChatGptStreamPrompt(taskId, seq, projection, expected = {}) {
    const entry=byTaskId.get(String(taskId||'')),p=projection,current=entry?.turn_prompt;
    const owned=()=>entry===byTaskId.get(String(taskId||'')) && entry===expected.ringEntry && entry.turn_id===expected.turnId
      && entry.turn_prompt===current && current?.seq===seq && current.kind==='prompt' && !current.agent_id;
    const uuid=v=>/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v||'');
    if(!entry || !owned() || typeof expected.current!=='function' || expected.current()!==true || !owned()
      || current.browser_stream_provider!=='chatgpt' || !current.browser_stream_binding || current.browser_stream_binding!==expected.streamBinding
      || !uuid(expected.streamTurnId) || String(current.browser_turn_id||'').toLowerCase()!==expected.streamTurnId.toLowerCase()
      || Object.hasOwn(current,'chatgpt_native_working_turn_id')
      || !p || ![expected.nativeWorkingTurnId,expected.nativeMessageId,expected.nativeUserMessageId,expected.nativeRequestId].every(uuid)
      || expected.nativeWorkingTurnId.toLowerCase()!==expected.streamTurnId.toLowerCase()
      || p.chatgpt_native_user_message_id!==expected.nativeUserMessageId || p.chatgpt_native_request_id!==expected.nativeRequestId
      || p.chatgpt_native_working_turn_id!==expected.nativeWorkingTurnId || p.chatgpt_native_message_id!==expected.nativeMessageId
      || p.browser_turn_id!==`chatgpt-history:${expected.nativeWorkingTurnId}:${expected.nativeMessageId}` || p.browser_stream_provider!=='chatgpt'
      || p.browser_stream_conversation_id!==current.browser_stream_conversation_id || !p.browser_stream_conversation_id
      || !Number.isInteger(p.browser_stream_tab_id) || p.browser_stream_tab_id<=0 || p.browser_stream_tab_id!==current.browser_stream_tab_id
      || !p.browser_stream_binding || p.browser_stream_binding!==expected.binding
      || p.browser_stream_content!==true || p.history_only!==true || p.lifecycle_available!==false
      || !/^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(p.browser_stream_epoch||'') || !uuid(p.chatgpt_history_source_epoch)
      || typeof p.full_prompt!=='string' || !p.full_prompt.trim() || p.full_prompt.length>4000 || typeof p.text!=='string')return false;
    const full=p.full_prompt.trim(),oneLine=full.replace(/\s+/g,' ').trim(),preview=oneLine.length>200?oneLine.slice(0,199)+'…':oneLine;
    if(p.text!==preview || expected.current()!==true || !owned())return false;
    const patch={text:preview,prompt_origin:'human',browser_stream_content:true,browser_stream_revoked:false,history_only:true,lifecycle_available:false};
    for(const key of ['browser_turn_id','chatgpt_native_working_turn_id','chatgpt_native_message_id','chatgpt_native_user_message_id','chatgpt_native_request_id','chatgpt_history_source_epoch','browser_stream_provider',
      'browser_stream_conversation_id','browser_stream_tab_id','browser_stream_binding','browser_stream_epoch'])patch[key]=p[key];
    for(const event of new Set([current,...entry.events,...entry.thread_events]))if(event?.seq===seq)Object.assign(event,patch);
    for(const [key,ownedSeq]of entry.event_keys)if(ownedSeq===seq)entry.event_keys.delete(key);
    entry.event_keys.set(replayKey(current,entry.event_abs_ms.get(seq)),seq);
    entry.latest_full_prompt=full;entry.latest_full_prompt_seq=seq;entry.unproven_prompt_seqs.delete(seq);
    entry.content_reset_seq=entry.next_seq++;notify(taskId,entry);return true;
  }

  // Upgrade only the current browser request's own placeholder after its bounded
  // native POST prompt decode. This is not a generic prompt rewrite API.
  function updatePrimaryPrompt(taskId, seq, patch) {
    if (!Number.isFinite(seq) || !patch || typeof patch !== 'object') return false;
    const entry = ensure(taskId);
    const current = entry.events.find(event => event && event.seq === seq);
    if (!current || current.kind !== 'prompt' || current.agent_id
      || current.prompt_origin !== 'adapter_placeholder' || entry.turn_prompt?.seq !== seq
      || typeof patch.text !== 'string' || !patch.text.trim()
      || typeof patch.full_prompt !== 'string' || !patch.full_prompt.trim()
      || typeof current.browser_turn_id !== 'string' || !current.browser_turn_id.startsWith('claude-request:')
      || patch.browser_turn_id !== current.browser_turn_id) return false;
    for (const key of ['claude_tool_source_epoch', 'claude_tool_request_id', 'claude_tool_request_started_at']) {
      if (!Object.hasOwn(current, key) || patch[key] !== current[key]) return false;
    }
    if (typeof current.claude_tool_source_epoch !== 'string' || !current.claude_tool_source_epoch
      || typeof current.claude_tool_request_id !== 'string' || !current.claude_tool_request_id
      || !Number.isFinite(current.claude_tool_request_started_at) || current.claude_tool_request_started_at <= 0) return false;
    const fullPrompt = patch.full_prompt.trim().slice(0, 4000);
    const oneLine = fullPrompt.replace(/\s+/g, ' ').trim();
    const preview = oneLine.length > 200 ? `${oneLine.slice(0, 199)}…` : oneLine;
    if (patch.text.trim() !== preview) return false;
    const safePatch = { text: preview, prompt_origin: 'human' };
    Object.assign(current, safePatch);
    const archived = entry.thread_events.find(event => event && event.seq === seq);
    if (archived) Object.assign(archived, safePatch);
    Object.assign(entry.turn_prompt, safePatch);
    entry.latest_full_prompt = fullPrompt;
    entry.latest_full_prompt_seq = seq;
    notify(taskId, entry);
    return true;
  }

  // A provider may flush its own final after the terminal bookend. Enrich only the
  // retained blank child stop in the exact ring/generation the caller observed.
  function prepareSdk300BackgroundReconciliation(task,watch,token){
    const read=()=>require('./claude_sdk300_background_source').reconciliationFacts(token,task,watch),facts=read();
    const entry=byTaskId.get(String(task?.id||''));if(!facts||!entry)return null;
    const peer=entry.events.filter(e=>e.kind==='prompt'&&!e.agent_id&&e.native_prompt_id===facts.peer_query);
    const human=entry.thread_events.filter(e=>e.kind==='prompt'&&!e.agent_id&&e.native_prompt_id===facts.human_query);
    const anchor=facts.human_native,humanAt=human.length===1?entry.event_abs_ms.get(human[0].seq):null;
    const nativeHumanClock=((anchor?.kind==='sdk300-qualified-native-root-human-v1'&&anchor.version==='2.1.300')||(anchor?.kind==='sdk302-qualified-native-root-human-v1'&&anchor.version==='2.1.302'))&&anchor.query===facts.human_query
      &&anchor.session_id===watch.session_id&&anchor.entrypoint==='claude-vscode'
      &&anchor.cwd===facts.human.body.cwd&&typeof anchor.uuid==='string'&&anchor.uuid.length>0
      &&Number.isSafeInteger(anchor.at_ms)&&anchor.at_ms<=facts.as_of_ms&&humanAt===anchor.at_ms&&human[0]?.text===anchor.preview;
    if(peer.length!==1||human.length!==1||entry.turn_prompt!==peer[0]||peer[0].prompt_origin!=='human'
      ||human[0].prompt_origin!=='human'||human[0].seq>=peer[0].seq
      ||entry.event_abs_ms.get(peer[0].seq)!==facts.peer.at_ms
      ||(humanAt!==facts.human.at_ms&&!nativeHumanClock))return null;
    const stop=entry.events.findLast(e=>e.agent_id===facts.child_id&&e.kind==='stop');
    if(!stop||stop.text||entry.subagents.get(facts.child_id)?.state!=='done'
      ||entry.event_abs_ms.get(stop.seq)!==facts.child_stop_at_ms)return null;
    const turn=entry.turn_id,next=entry.next_seq,origin=JSON.stringify(entry.norm_state),digest=JSON.stringify([peer[0],stop]);
    const current=()=>!!read()&&byTaskId.get(String(task.id))===entry&&entry.turn_id===turn&&entry.next_seq===next
      &&entry.turn_prompt===peer[0]&&JSON.stringify(entry.norm_state)===origin&&JSON.stringify([peer[0],stop])===digest;
    const targets=[...new Set([peer[0],stop,...entry.thread_events.filter(e=>e.seq===peer[0].seq||e.seq===stop.seq)])];
    const originals=targets.map(event=>[event,structuredClone(event)]),norm=structuredClone(entry.norm_state);
    const full=entry.latest_full_prompt,fullSeq=entry.latest_full_prompt_seq,normRef=entry.norm_state,originRef=entry.norm_state.claude_prompt_origin;let staged=false,published=false,stagedFull,stagedText;
    const inverse=(target,key,before,after)=>{if(target[key]!==after)return;if(Object.hasOwn(before,key))target[key]=before[key];else delete target[key];};
    const apply=()=>{if(staged||!current())return false;
      // Stage both event changes and all private bookkeeping without notify.
      // No observer can see a half-reconciled peer/child/store transaction.
      for(const event of targets)if(event.seq===peer[0].seq)Object.assign(event,{prompt_origin:'autonomous_child_handback',prompt_origin_source:'sdk300-owned-background-settlement'});
      const N=require('./live_turn_normalizer'),raw=typeof facts.human.body.prompt==='string'?facts.human.body.prompt:'';
      stagedText=N.clampBlock(facts.child_report,N.CAPS.stopText);
      for(const event of targets)if(event.seq===stop.seq)event.text=stagedText;
      entry.latest_full_prompt=require('./human_prompt_preview').stripKnownClaudeBrowserPreamble(raw).slice(0,4000);
      stagedFull=entry.latest_full_prompt;entry.latest_full_prompt_seq=human[0].seq;entry.norm_state.lastPromptTurnId=facts.human_query;
      if(entry.norm_state.claude_prompt_origin){entry.norm_state.claude_prompt_origin.humanQuery=facts.human_query;entry.norm_state.claude_prompt_origin.query=facts.peer_query;}
      staged=true;return true;};
    apply.rollback=()=>{if(!staged||published)return false;
      // Undo only our exact field writes. A later genuine prompt may have
      // replaced the generation, normalization state and full-prompt owner.
      // Its new work is not part of this failed source transaction.
      for(const [event,value]of originals){
        if(event.seq!==value.seq||event.t!==value.t)continue;
        if(event.seq===peer[0].seq){
          inverse(event,'prompt_origin',value,'autonomous_child_handback');
          inverse(event,'prompt_origin_source',value,'sdk300-owned-background-settlement');
        }else if(event.seq===stop.seq)inverse(event,'text',value,stagedText);
      }
      if(byTaskId.get(String(task.id))===entry&&entry.turn_id===turn){
        if(entry.norm_state===normRef){
          inverse(normRef,'lastPromptTurnId',norm,facts.human_query);
          if(originRef&&normRef.claude_prompt_origin===originRef){
            inverse(originRef,'humanQuery',norm.claude_prompt_origin,facts.human_query);
            inverse(originRef,'query',norm.claude_prompt_origin,facts.peer_query);
          }
        }
        if(entry.latest_full_prompt===stagedFull&&entry.latest_full_prompt_seq===human[0].seq){entry.latest_full_prompt=full;entry.latest_full_prompt_seq=fullSeq;}
      }
      staged=false;return true;};
    apply.publish=()=>{if(!staged||published)return false;published=true;
      sdk300HumanPresentations.set(entry,{task,generation:task.created_at,binding:require('./live_feed_archive_store').bindingKeyForWatch(watch),linked_at:watch.linked_at,turn,peer:peer[0],human:human[0],full:stagedFull,peerQuery:facts.peer_query,humanQuery:facts.human_query});
      // Publication follows source/Task commit. Observer errors/revocation cannot
      // retroactively report a refused transaction that was already committed.
      notify(task.id,entry);return true;};
    apply.current=current;return apply;
  }

  function enrichChildStop(taskId, childId, text, expected = {}) {
    const entry = byTaskId.get(String(taskId || ''));
    if (!entry || entry !== expected.ringEntry || entry.turn_id !== expected.turnId
      || typeof childId !== 'string' || !childId || typeof text !== 'string' || !text.trim()) return false;
    const stop = [...entry.events].reverse().find(event => event.agent_id === childId && event.kind === 'stop');
    if (!stop || stop.seq !== expected.stopSeq || stop.text) return false;
    return updateEvent(taskId, stop.seq, { text });
  }

  // Reacquired private ownership of this service's native cold-read rows.
  // Tokens never persist or cross hydrate/reset; unmarked archives cannot qualify.
  const agyHistoryRowLeases = new WeakMap();
  function claimAgyHistoryRows(taskId, expectedEntry, rows, current) {
    const id = String(taskId || ''), entry = byTaskId.get(id);
    if (!entry || entry !== expectedEntry || typeof current !== 'function' || current() !== true
      || !Array.isArray(rows) || rows.length > 10000) return null;
    const owned = new Map();
    for (const row of rows) {
      const actual = entry.thread_events.find(event => event.seq === row?.seq);
      if (!actual || actual.agent_id || actual.manual === true || actual.source === 'manual'
        || !['tool_start','gate_open'].includes(actual.kind) || !Number.isInteger(row.order)
        || owned.has(row.order) || JSON.stringify(actual) !== JSON.stringify(row.event)
        || entry.event_abs_ms.get(actual.seq) !== row.abs_ms) return null;
      owned.set(row.order, {seq:actual.seq,event:JSON.stringify(actual),abs_ms:row.abs_ms});
    }
    if (current() !== true || byTaskId.get(id) !== entry) return null;
    const token = Object.freeze({});
    agyHistoryRowLeases.set(token,{id,entry,turnId:entry.turn_id,owned});
    return token;
  }
  function retireAgyHistoryRows(taskId, token, orders, current) {
    const id = String(taskId || ''), lease = agyHistoryRowLeases.get(token), entry = byTaskId.get(id);
    if (!lease || lease.id !== id || lease.entry !== entry || lease.turnId !== entry?.turn_id
      || typeof current !== 'function' || current() !== true || !Array.isArray(orders)) return false;
    const seqs = new Set();
    for (const order of orders) {
      const owned = lease.owned.get(order);
      if (!owned) return false;
      const actual = entry.thread_events.find(row => row.seq === owned.seq);
      if (!actual || JSON.stringify(actual) !== owned.event || entry.event_abs_ms.get(owned.seq) !== owned.abs_ms) return false;
      seqs.add(owned.seq);
    }
    if (current() !== true || byTaskId.get(id) !== entry || lease.turnId !== entry.turn_id) return false;
    entry.events = entry.events.filter(row => !seqs.has(row.seq));
    entry.thread_events = entry.thread_events.filter(row => !seqs.has(row.seq));
    for (const seq of seqs) entry.event_abs_ms.delete(seq);
    for (const [key,seq] of entry.event_keys) if (seqs.has(seq)) entry.event_keys.delete(key);
    for (const order of orders) lease.owned.delete(order);
    if (seqs.size) {entry.base_seq=entry.events.length?entry.events[0].seq:entry.next_seq;
      entry.content_reset_seq=entry.next_seq++;notify(id,entry);}
    return true;
  }

  /**
   * Export the bounded, normalized cache shape. This is local-instance data, not a bank artifact:
   * it contains only already-clamped LiveTurnEvents plus the minimum ring identity needed to
   * resume sequence and generation ordering after process restart.
   */
  function exportTask(taskId, existingEntry = null) {
    const entry = existingEntry || byTaskId.get(String(taskId || ''));
    if (!entry) return null;
    reconcileAgyChildToolResults(entry);
    reconcileCoworkBrowserChildModels(taskId);
    const nested = agyNestedChildMarks.get(entry);
    return {
      schema_version: 1,
      turn_id: entry.turn_id,
      t0_abs_ms: entry.t0_abs_ms,
      next_seq: entry.next_seq,
      ...(entry.content_reset_seq ? { content_reset_seq: entry.content_reset_seq } : {}),
      thread_events: coworkBrowserModelAnchors(entry, entry.thread_events)
        .filter(event => !nested?.has(event.agent_id))
        .map(event => ({
          abs_ms: entry.event_abs_ms.get(event.seq) || entry.t0_abs_ms + (Number(event.t) || 0),
          event: { ...event },
        })),
      subagents: Array.from(entry.subagents.values())
        .filter(agent => !nested?.has(agent.id)).map(agent => ({ ...agent })),
      // Persist only the structural suppression fence. A cached native contribution
      // cannot regain current positive state until its exact source is reacquired.
      agy_retained_child_fences: Array.from(entry.agy_retained_children.values()).slice(-maxEventsPerTurn)
        .map(own=>({...own,state:'unknown',source_available:false})),
      code_child_state_fences: Array.from(entry.code_children.values()).slice(-maxEventsPerTurn)
        .map(own => ({ ...own, state: 'unknown', source_available: false })),
    };
  }

  function validCachedEvent(row) {
    if (!row || typeof row !== 'object' || !row.event || typeof row.event !== 'object') return null;
    const event = row.event;
    if (!Number.isFinite(event.seq) || event.seq < 1 || !Number.isFinite(event.t) || event.t < 0) return null;
    if (!Number.isInteger(event.turn_id) || event.turn_id < 0 || typeof event.kind !== 'string' || !event.kind) return null;
    const absMs = Number.isFinite(row.abs_ms) ? row.abs_ms : null;
    if (absMs == null) return null;
    return { abs_ms: absMs, event: { ...event } };
  }

  /**
   * Hydrate one task from a validated local cache. Malformed rows are ignored, bounds are re-applied,
   * and normalizer/raw-log scratch deliberately starts empty so provider adapters can resume safely.
   * An explicit hydrate (cold open, native rebuild, relink) supersedes any eviction cursors.
   */
  function hydrate(taskId, snapshot) {
    forgetEvicted(String(taskId || ''));
    return hydrateTask(taskId, snapshot, null);
  }

  // `restore` is set only for an eviction restore (restoreEvictedEntry): { cursors } carries the
  // evicted entry's live-only cursors (or null), and the restore re-announces no prompt, because this
  // process already observed every archived row when it was first ingested or hydrated.
  function hydrateTask(taskId, snapshot, restore) {
    if (!snapshot || snapshot.schema_version !== 1 || !Array.isArray(snapshot.thread_events)) return false;
    const key = String(taskId || '');
    const heldTerminal = new Map();
    const rows = snapshot.thread_events
      .map(validCachedEvent)
      .filter(row => row)
      .map(row => {
        const held = agyRetainedTerminalStatement(row.event);
        if (held) heldTerminal.set(row.event.seq, held);
        stripAgyTerminalText(row.event); return row;
      })
      .sort((a, b) => a.event.seq - b.event.seq)
      .filter((row, index, list) => index === 0 || row.event.seq !== list[index - 1].event.seq)
      .slice(-maxThreadEvents);
    for (const seq of [...heldTerminal.keys()]) if (!rows.some(row => row.event.seq === seq)) heldTerminal.delete(seq);
    const highestTurn = rows.reduce((max, row) => Math.max(max, row.event.turn_id), 0);
    const requestedTurn = Number.isInteger(snapshot.turn_id) && snapshot.turn_id >= highestTurn
      ? snapshot.turn_id
      : highestTurn;
    const maxSeq = rows.reduce((max, row) => Math.max(max, row.event.seq), 0);
    const entry = {
      turn_id: requestedTurn,
      restored_from_cache: true,
      // A negative integrity guard, never a persisted source capability. Hydration
      // normally recomputes offsets, so remember inconsistent input before that.
      restored_clock_consistent: rows.every(row=>row.event.turn_id!==requestedTurn
        ||row.abs_ms===snapshot.t0_abs_ms+row.event.t),
      t0_abs_ms: Number.isFinite(snapshot.t0_abs_ms) ? snapshot.t0_abs_ms : 0,
      next_seq: Math.max(maxSeq + 1, Number.isInteger(snapshot.next_seq) ? snapshot.next_seq : 1),
      content_reset_seq: Number.isInteger(snapshot.content_reset_seq) && snapshot.content_reset_seq > 0
        && snapshot.content_reset_seq < snapshot.next_seq ? snapshot.content_reset_seq : 0,
      base_seq: 1,
      events: [],
      thread_events: rows.map((row) => ({ ...row.event })),
      event_abs_ms: new Map(),
      event_keys: new Map(),
      subagents: new Map(),
      last_raw_seq: 0,
      codex_chrome_children: new Map(),
      code_children: new Map(),
      agy_retained_children: new Map(),
      agy_retained_terminal_texts: heldTerminal,
      last_raw_t_ms: 0,
      // Derived, not stored on the wire: both are exact functions of the retained thread, so a
      // restored ring resumes the promptless-provider fallback in the same state it left it.
      seen_primary_prompt: rows.some((row) => row.event.kind === 'prompt' && !row.event.agent_id
        && row.event.prompt_origin !== HISTORY_PREVIEW_ORIGIN),
      awaiting_turn_boundary: awaitingTurnBoundaryFromRows(rows),
      last_primary_meta: lastPrimaryMetaFromRows(rows),
      latest_full_prompt: '',
      latest_full_prompt_seq: 0,
      // Older archives predate prompt provenance. Their visible rows remain unchanged, but a
      // restart cannot promote an unlabelled row into a user-authored digest claim.
      unproven_prompt_seqs: new Set(rows.filter((row) => row.event.kind === 'prompt'
        && !row.event.agent_id && !row.event.prompt_origin).map((row) => row.event.seq)),
      last_known_abs_ms: rows.reduce((max, row) => Math.max(max, Number(row.abs_ms) || 0), 0),
      norm_state: {},
      subagent_norm_states: {},
      touched_ms: now(),
    };
    for (const row of rows) {
      entry.event_abs_ms.set(row.event.seq, row.abs_ms);
      const raw = { abs_ms: row.abs_ms, ...row.event };
      entry.event_keys.set(replayKey(raw, row.abs_ms), row.event.seq);
    }
    const cursors = restore && restore.cursors;
    if (cursors) {
      // Eviction restore: the same entry's own live-only cursors (rememberEvicted). Sequence stays
      // monotonic for client cursors even if the archive lagged the evicted entry.
      entry.restored_from_cache = cursors.restored_from_cache === true;
      entry.next_seq = Math.max(entry.next_seq, cursors.next_seq);
      entry.last_raw_seq = cursors.last_raw_seq;
      entry.last_raw_t_ms = cursors.last_raw_t_ms;
      entry.norm_state = cursors.norm_state;
      entry.subagent_norm_states = cursors.subagent_norm_states;
      entry.seen_primary_prompt = cursors.seen_primary_prompt || entry.seen_primary_prompt;
      entry.awaiting_turn_boundary = cursors.awaiting_turn_boundary;
      if (cursors.last_primary_meta) entry.last_primary_meta = cursors.last_primary_meta;
      entry.latest_full_prompt = cursors.latest_full_prompt;
      entry.latest_full_prompt_seq = cursors.latest_full_prompt_seq;
      const retainedSeqs = new Set(rows.map((row) => row.event.seq));
      entry.unproven_prompt_seqs = new Set(cursors.unproven_prompt_seqs.filter((seq) => retainedSeqs.has(seq)));
    }
    // Cold body caches have no current native lease. Only reacquired source
    // may publish this explicitly tagged child result statement again.
    for (const row of entry.thread_events) {
      if (ownCoworkChildModel(row)) withdrawCoworkChildModel(row);
      if (row.cowork_browser_native_child_resolved_model === true) clearCoworkBrowserModelFields(row);
    }
    // A retained history-only prompt preview (retainTurnPromptPreview) is never a current-turn row.
    const currentTurnRows = entry.thread_events
      .filter((event) => event.turn_id === entry.turn_id && event.prompt_origin !== HISTORY_PREVIEW_ORIGIN)
      .map(({ turn_id, ...event }) => event);
    entry.events = currentTurnRows.slice(-maxEventsPerTurn);
    entry.base_seq = entry.events.length ? entry.events[0].seq : entry.next_seq;
    // Same anchor rule as live append (see withTurnAnchors): a restored generation longer than the
    // FIFO window keeps its identity rows. Both are DERIVED from the retained thread rather than
    // carried on the wire, so a cache written before this change restores them too.
    entry.turn_prompt = currentTurnRows.find((event) => event.kind === 'prompt' && !event.agent_id) || null;
    entry.turn_meta = currentTurnRows.filter((event) => event.kind === 'meta' && !event.agent_id).at(-1) || null;
    for (const agent of Array.isArray(snapshot.subagents) ? snapshot.subagents : []) {
      if (!agent || typeof agent !== 'object' || !String(agent.id || '').trim()) continue;
      const id = String(agent.id);
      entry.subagents.set(id, {
        id,
        name: String(agent.name || ''),
        type: String(agent.type || ''),
        state: ['working', 'blocked', 'done', 'cancelled', 'unknown'].includes(agent.state) ? agent.state : 'working',
        first_ms: Number.isFinite(agent.first_ms) ? agent.first_ms : now(),
        last_ms: Number.isFinite(agent.last_ms) ? agent.last_ms : 0,
        // The parent's own native spawn record clock (observeSubagent native_spawn_ms) is archived with the lane; a
        // restore keeps it, so a retained child's clock still runs from its spawn (elapsed_source native-parent-spawn-record).
        ...(Number.isFinite(agent.native_spawn_ms) && agent.native_spawn_ms > 0 ? { native_spawn_ms: agent.native_spawn_ms } : {}),
        ...(/^cse_[A-Za-z0-9]{1,160}$/.test(agent.cowork_session || '') && typeof agent.cowork_query === 'string' && agent.cowork_query
          && typeof agent.cowork_binding === 'string' && agent.cowork_binding ? {
          cowork_session: agent.cowork_session, cowork_query: agent.cowork_query, cowork_binding: agent.cowork_binding,
          // Reacquire native availability after a restart.
          cowork_native_state_scope: 'retained_history', cowork_lifecycle_available: false } : {}),
        order: Number.isInteger(agent.order) && agent.order >= 0 ? agent.order : entry.subagents.size,
      });
    }
    for (const own of Array.isArray(snapshot.code_child_state_fences)
      ? snapshot.code_child_state_fences.slice(-maxEventsPerTurn) : []) {
      const projection = own && { ...own, agent_id: own.id, abs_ms: own.last_ms, state: 'unknown' };
      if (!validCodeChildProjection(projection) || own.source_available !== false
        || own.first_ms !== own.code_task_generation_start) continue;
      // Names, metadata and arbitrary cached properties never enter the source fence.
      entry.code_children.set(own.id, {
        id: own.id, code_session: own.code_session, code_tab_id: own.code_tab_id,
        code_query_id: own.code_query_id, code_binding: own.code_binding,
        code_task_id: own.code_task_id, code_task_generation_start: own.code_task_generation_start,
        code_state_source: own.code_state_source, launch_event_id: own.launch_event_id,
        launch_seq: own.launch_seq, state: 'unknown', source_available: false,
        first_ms: own.first_ms, last_ms: own.last_ms,
        order: Number.isInteger(own.order) && own.order >= 0 ? own.order : entry.code_children.size,
      });
    }
    for(const own of Array.isArray(snapshot.agy_retained_child_fences)?snapshot.agy_retained_child_fences.slice(-maxEventsPerTurn):[]) {
      if(own?.agy_retained_completion_source!==AGY_RETAINED_SOURCE || !agyId(own.id) || !agyId(own.parent_session_id)
        || !['binding','query_sha256','parent_query_sha256','source_sha256','parent_source_sha256'].every(key=>agySha(own[key]))
        || !Number.isSafeInteger(own.first_ms)||own.first_ms<=0||!Number.isSafeInteger(own.last_ms)||own.last_ms<own.first_ms)continue;
      entry.agy_retained_children.set(own.id,{id:own.id,agy_retained_completion_source:AGY_RETAINED_SOURCE,
        parent_session_id:own.parent_session_id,binding:own.binding,query_sha256:own.query_sha256,parent_query_sha256:own.parent_query_sha256,
        source_sha256:own.source_sha256,parent_source_sha256:own.parent_source_sha256,first_ms:own.first_ms,last_ms:own.last_ms,
        native_last_ms:own.native_last_ms,state:'unknown',source_available:false,mode:'retained-history',native_clock_basis:own.native_clock_basis,
        order:Number.isInteger(own.order)&&own.order>=0?own.order:entry.agy_retained_children.size});
    }
    byTaskId.delete(key);
    byTaskId.set(key, entry);
    evictLru();
    // A cold-open archive is already a real observed turn. Hydration does not append its prompt,
    // so notify the same observer that sees live prompts; otherwise a persisted summary of an
    // older turn can remain marked current after native history reveals a newer user message.
    const currentPrompt = [...rows].reverse().find((row) => row.event.turn_id === entry.turn_id
      && row.event.kind === 'prompt' && !row.event.agent_id);
    if (!restore && currentPrompt && currentPrompt.event.prompt_origin === 'human' && onPrimaryPrompt) {
      try { onPrimaryPrompt(key, { abs_ms: currentPrompt.abs_ms, turn_id: entry.turn_id,
        browser_turn_id: currentPrompt.event.browser_turn_id,
        prompt_time_basis: currentPrompt.event.prompt_time_basis }); }
      catch { /* a display observer cannot interrupt hydration */ }
    }
    return true;
  }

  /*
   * TURN ANCHORS (U09, 2026-09-16). `entry.events` is a drop-oldest FIFO capped at maxEventsPerTurn,
   * and the rows that IDENTIFY a generation — the prompt that opened it and the meta level stating
   * the model/effort it runs at — are by construction its oldest rows. So the first things a long
   * generation loses are the two facts the card most needs. A codex/claude turn reaches 300 retained
   * events routinely (a tool_start+tool_end pair per step, plus narration), which is why "Current
   * generation" opened on a tool call while "Full thread" — backed by the 1200-row thread_events
   * archive — still showed the prompt, and why the meta line could go blank mid-turn.
   *
   * Those rows are therefore retained beside the window and restored at the head of any FULL/RESET
   * snapshot that no longer carries them, in seq order. They are the rows the ring actually observed
   * for THIS generation, not copies of history rows: nothing is reconstructed, and nothing crosses a
   * turn boundary (resetTurn clears both). A generation whose provider records no prompt, or states
   * no model, simply has no anchor of that kind — absent-honest, as everywhere else.
   *
   * `base_seq` deliberately keeps reporting the CONTIGUOUS window's start, not an anchor's seq: it
   * is the cursor-honesty boundary that tells a returning client its delta would have a hole, and an
   * anchor older than the window must not silently widen it. A delta poll is never given the anchors
   * — a client whose cursor is past them already received them, and the client-side buffer is
   * uncapped.
   */
  function withTurnAnchors(entry, events) {
    const childModelAnchors = [...(coworkChildModelAnchors.get(entry)?.values() || [])]
      .filter(row => row.model && !row.generated_source_revoked);
    const anchors = [entry.turn_prompt, entry.turn_meta, ...childModelAnchors]
      .filter((anchor) => anchor && !events.some((ev) => ev && ev.seq === anchor.seq))
      .sort((a, b) => a.seq - b.seq);
    return coworkBrowserModelAnchors(entry, anchors.length ? [...anchors, ...events] : events);
  }

  /**
   * Delta snapshot for one task. `sinceSeq` = the client's last head_seq (omit/null for first
   * call → full retained ring, reset:false). reset:true when the cursor predates the retained
   * window (events were evicted past it) — the client must rebuild from the returned events.
   */
  // Read-only query fence for dated Cloud Cowork header metadata. It creates no
  // entry and grants no native-source admission; the tracker lease remains required.
  function peekCloudCoworkQuery(taskId, sessionId) {
    const entry = byTaskId.get(String(taskId || ''));
    return entry?.events.findLast(event => !event.agent_id && event.cowork_session === sessionId
      && typeof event.cowork_query === 'string' && event.cowork_query)?.cowork_query || '';
  }

  // Capture-only serving generation: never allocate, reconcile or emit a native event.
  function peekTurnId(taskId) {
    if (typeof taskId !== 'string') return null;
    const entry = byTaskId.get(taskId);
    const value = entry && Object.getOwnPropertyDescriptor(entry, 'turn_id');
    return value && Object.hasOwn(value, 'value') && Number.isSafeInteger(value.value)
      && value.value >= 0 ? value.value : null;
  }

  function snapshot(taskId, sinceSeq) {
    const entry = ensure(taskId);
    reconcileAgyChildToolResults(entry);
    reconcileCoworkBrowserChildModels(taskId);
    const headSeq = entry.next_seq - 1;
    const baseSeq = entry.events.length ? entry.events[0].seq : entry.next_seq;
    const since = Number.isFinite(sinceSeq) ? Number(sinceSeq) : null;
    let reset = false;
    let events;
    if (since == null) {
      events = withTurnAnchors(entry, entry.events.slice());
    } else if (since < (entry.content_reset_seq || 0) || since + 1 < baseSeq && headSeq >= baseSeq) {
      // The client missed evicted events (or the turn rolled past its cursor): full rebuild.
      reset = true;
      events = withTurnAnchors(entry, entry.events.slice());
    } else {
      events = entry.events.filter((ev) => ev.seq > since);
    }
    return {
      turn_id: entry.turn_id,
      base_seq: baseSeq,
      head_seq: headSeq,
      reset,
      events: events.filter(event => chromeChildVisible(entry, event) && (event.agy_child_task_result_source!==AGY_CHILD_RESULT
        ||[...childResultMap(entry).values()].some(r=>!r.pending&&(r.start===event||r.end===event)))),
      t0_abs_ms: entry.t0_abs_ms,
    };
  }

  function drop(taskId) {
    byTaskId.delete(String(taskId || ''));
    // A dropped entry (a relinked or reused task id) never returns through an eviction restore.
    forgetEvicted(String(taskId || ''));
  }

  function sdk300HumanPromptPreview(task,watch) {
    const entry=byTaskId.get(String(task?.id||'')),p=entry&&sdk300HumanPresentations.get(entry);
    if(!p||p.task!==task||p.generation!==task.created_at||p.binding!==require('./live_feed_archive_store').bindingKeyForWatch(watch)||p.linked_at!==watch.linked_at
      ||entry.turn_id!==p.turn||entry.turn_prompt!==p.peer||p.peer.prompt_origin!=='autonomous_child_handback'
      ||p.peer.native_prompt_id!==p.peerQuery||p.human.native_prompt_id!==p.humanQuery||p.human.prompt_origin!=='human'
      ||!entry.thread_events.includes(p.human)||entry.latest_full_prompt!==p.full||entry.latest_full_prompt_seq!==p.human.seq)return '';
    const N=require('./live_turn_normalizer');
    return N.clamp(require('./human_prompt_preview').cleanHumanPromptPreview(promptForAutoContext(task.id,p.turn)).slice(0,4000),N.CAPS.promptText);
  }

  function latestFullPrompt(taskId) {
    const entry=ensure(taskId);return entry.latest_full_prompt||'';
  }

  // The current wire prompt can be a provider-generated turn boundary. Only a Codex child notice
  // inherits the last observed parent request; other missing/placeholder prompts have no proved
  // current human message. The full copy is used only when it belongs to that exact prompt row.
  function promptForAutoContext(taskId, expectedTurnId = null) {
    const entry = ensure(taskId);
    reconcileAgyChildToolResults(entry);
    if (expectedTurnId != null && expectedTurnId !== entry.turn_id) return '';
    const current = entry.turn_prompt || [...entry.thread_events].reverse().find((event) => event.turn_id === entry.turn_id
      && event.kind === 'prompt' && !event.agent_id);
    if (!current) return '';
    const human = (event) => event && !entry.unproven_prompt_seqs.has(event.seq)
      && (!event.prompt_origin || event.prompt_origin === 'human');
    const selected = human(current) ? current
      : ['codex_subagent_notification', 'native_pending_cron_match', 'native_system', 'origin_unresolved', 'autonomous_child_handback'].includes(current.prompt_origin)
        ? [...entry.thread_events].reverse().find((event) => event.seq < current.seq
          && event.kind === 'prompt' && !event.agent_id && human(event))
        : null;
    if (!selected) return '';
    return (selected.seq === entry.latest_full_prompt_seq ? entry.latest_full_prompt : selected.text || '').slice(0, 4000);
  }

  function agyNativePromptIdentity(taskId) {
    const entry=byTaskId.get(String(taskId||'')),held=nativeAgyPromptRows.get(entry);
    if(!held||held.turn!==entry.turn_id||entry.turn_prompt!==held.event||held.event.manual===true||held.event.source==='manual'
      ||nativeAgyPromptDigest(held.event)!==held.digest)return null;
    return held.identity;
  }
  function transferAgyNativePrompt(taskId, otherRing) {
    const read=ringAgyPromptReaders.get(otherRing),source=otherRing?.ensure?.(taskId),entry=byTaskId.get(String(taskId||''));
    const identity=read?.(taskId),a=source?.turn_prompt,b=entry?.turn_prompt;
    if(!identity||!a||!b||b.manual===true||b.source==='manual'||a.text!==b.text||a.prompt_origin!==b.prompt_origin
      ||source.event_abs_ms.get(a.seq)!==entry.event_abs_ms.get(b.seq))return false;
    nativeAgyPromptRows.set(entry,{event:b,turn:entry.turn_id,digest:nativeAgyPromptDigest(b),identity});return true;
  }
  function copyLatestFullPrompt(taskId, otherRing) {
    const value = otherRing && otherRing.latestFullPrompt(taskId);
    if (typeof value === 'string') {
      const entry = ensure(taskId);
      entry.latest_full_prompt = value.slice(0, 4000);
      entry.latest_full_prompt_seq = otherRing.ensure(taskId).latest_full_prompt_seq || 0;
      transferAgyNativePrompt(taskId,otherRing);
    }
  }

  // A local archive can retain hook-only gates while native history proves the authorship of
  // matching old, unlabelled prompt rows. Match both clock and preview before adopting provenance;
  // this never copies raw text into the persisted snapshot or changes turn/sequence identity.
  function adoptPromptEvidence(taskId, nativeRing) {
    const entry = byTaskId.get(String(taskId || ''));
    const native = nativeRing?.ensure?.(taskId);
    if (!entry || !native) return false;
    transferAgyNativePrompt(taskId,nativeRing);
    if (!entry.unproven_prompt_seqs.size) return false;
    const nativePrompts = native.thread_events.filter((event) => event.kind === 'prompt'
      && !event.agent_id && event.prompt_origin);
    let changed = false;
    let currentHuman = null;
    for (const event of entry.thread_events) {
      if (!entry.unproven_prompt_seqs.has(event.seq)) continue;
      const matches = nativePrompts.filter((candidate) => candidate.text === event.text
        && native.event_abs_ms.get(candidate.seq) === entry.event_abs_ms.get(event.seq));
      if (matches.length !== 1) continue;
      const source = matches[0];
      event.prompt_origin = source.prompt_origin;
      for (const current of entry.events) if (current.seq === event.seq) current.prompt_origin = source.prompt_origin;
      if (entry.turn_prompt?.seq === event.seq) entry.turn_prompt.prompt_origin = source.prompt_origin;
      entry.unproven_prompt_seqs.delete(event.seq);
      entry.event_keys.set(replayKey({ abs_ms: entry.event_abs_ms.get(event.seq), ...event },
        entry.event_abs_ms.get(event.seq)), event.seq);
      if (source.prompt_origin === 'human' && source.seq === native.latest_full_prompt_seq) {
        entry.latest_full_prompt = native.latest_full_prompt;
        entry.latest_full_prompt_seq = event.seq;
      }
      if (source.prompt_origin === 'human' && event.turn_id === entry.turn_id) currentHuman = event;
      changed = true;
    }
    if (changed) {
      transferAgyNativePrompt(taskId,nativeRing);
      notify(taskId, entry);
      if (currentHuman && onPrimaryPrompt) {
        try { onPrimaryPrompt(String(taskId || ''), { abs_ms: entry.event_abs_ms.get(currentHuman.seq),
          turn_id: entry.turn_id, browser_turn_id: currentHuman.browser_turn_id,
          prompt_time_basis: currentHuman.prompt_time_basis }); }
        catch { /* a display observer cannot interrupt the feed */ }
      }
    }
    return changed;
  }

  function adoptClaudePluginWakePrompt(taskId, nativePrompt, expected = {}) {
    const entry = byTaskId.get(String(taskId || '')), prompt = entry?.turn_prompt;
    const proof = require('./live_feed_provider_backfill').claudeNativeCurrentPromptEvidence(nativePrompt);
    const { watch, row } = expected;
    if (!entry || entry !== expected.entry || prompt !== expected.prompt || entry.turn_id !== expected.turn
      || prompt.kind !== 'prompt' || prompt.agent_id || prompt.manual || prompt.source === 'manual'
      || prompt.prompt_origin !== 'origin_unresolved' || prompt.native_prompt_id != null
      || watch?.surface !== 'plugin' || !require('./claude_native_schedules').selected(watch) || !proof?.scheduled_origin || !proof.clock_eligible
      || proof.session_id !== watch.session_id || watch.source==='ssh' || proof.source_host !== '' || proof.transcript_path !== watch.transcript_path
      || proof.workspace_path !== watch.workspace_path || proof.native_prompt_id !== row?.body?.prompt_id
      || proof.abs_ms > row.t_ms || entry.event_abs_ms.get(prompt.seq) !== row.t_ms
      || proof.scheduled_origin.callback.message.content !== row.body.prompt || prompt.text !== proof.clean_preview
      || typeof expected.current !== 'function' || !expected.current() || proof.source_current?.() !== true) return false;
    for (const event of new Set([prompt, ...entry.events, ...entry.thread_events])) if (event.seq === prompt.seq) {
      Object.assign(event, { prompt_origin:'native_system', prompt_origin_source:'native-system-hint',
        native_prompt_id:proof.native_prompt_id });
    }
    entry.unproven_prompt_seqs.delete(prompt.seq);
    entry.norm_state.lastPromptTurnId = proof.native_prompt_id;
    entry.event_keys.set(replayKey({ abs_ms:row.t_ms, ...prompt }, row.t_ms), prompt.seq);
    entry.content_reset_seq = entry.next_seq++;
    notify(taskId, entry);
    return true;
  }

  // Readonly native decision metadata is private to this source acquisition and
  // entry/query. It never rewrites a published event or survives as a cache grant.
  const claudePermissionDecisions=new WeakMap();
  const permissionWatchKey=w=>JSON.stringify(['provider','surface','source','host','remote_host','session_id','transcript_path','workspace_path','linked_at','source_epoch','stream_optin'].map(k=>[k,w?.[k]??null]));
  function adoptClaudePermissionDecisions(taskId,nativeEvents,watch) {
    const entry=byTaskId.get(String(taskId||''));if(!entry)return false;
    claudePermissionDecisions.delete(entry);
    const held=entry.turn_prompt,B=require('./live_feed_provider_backfill'),T=require('./claude_tool_decision');
    if(!held||held.agent_id||held.prompt_origin!=='human'||held.manual||held.source==='manual'||!held.native_prompt_id||watch?.stream_optin===false)return false;
    if(watch.source==='ssh')return false; // SSH tracking was removed: no SSH decision history is adopted.
    const host='';
    const humans=(nativeEvents||[]).filter(e=>e.kind==='prompt'&&!e.agent_id&&e.native_prompt_id===held.native_prompt_id);
    if(humans.length!==1)return false;
    const human=B.claudeNativeHumanPromptEvidence(humans[0]);
    if(!human?.clock_eligible||human.session_id!==watch.session_id||human.source_host!==host
      ||human.transcript_path!==watch.transcript_path||human.workspace_path!==watch.workspace_path
      ||![human.clean_preview,human.raw_preview].includes(held.text))return false;
    const own=(nativeEvents||[]).map(e=>({event:e,proof:B.claudeNativeToolHistoryEvidence(e)})).filter(({proof:p})=>
      p?.tool_name==='Bash'&&p.native_prompt_id===held.native_prompt_id&&p.session_id===watch.session_id
      &&p.source_host===host&&p.transcript_path===watch.transcript_path&&p.workspace_path===watch.workspace_path);
    // Pick the latest relevant native call before checking its decision. A later
    // pending/unknown/denied call cannot borrow an earlier recognized approval.
    const latest=own.filter(({event:e})=>e.kind==='tool_start').at(-1);
    if(!latest)return false;
    const candidates=own.filter(({event:e,proof:p})=>e.kind==='tool_end'&&p.tool_use_id===latest.proof.tool_use_id);
    if(candidates.length!==1||!candidates[0].proof.permission_decision)return false;
    const p=candidates[0].proof,metadata=T.normalizeClaudePermissionHistory({tool_name:p.tool_name,tool_use_id:p.tool_use_id,
      native_prompt_id:p.native_prompt_id,native_version:p.permission_version,decision:p.permission_decision});
    if(!metadata)return false;
    claudePermissionDecisions.set(entry,{prompt:held,turn:entry.turn_id,scope:permissionWatchKey(watch),metadata});return true;
  }
  function claudePermissionDecision(taskId,watch) {
    const entry=byTaskId.get(String(taskId||'')),p=entry&&claudePermissionDecisions.get(entry);
    return p&&p.prompt===entry.turn_prompt&&p.turn===entry.turn_id&&p.scope===permissionWatchKey(watch)
      ?require('./claude_tool_decision').normalizeClaudePermissionHistory(p.metadata):null;
  }

  // A late native USER refines elapsed time without rewriting any published
  // event offset or receipt clock. No replay-shaped row mints parser evidence.
  const claudeNativeStartClocks=new WeakMap();
  function reconcileClaudeNativeStart(taskId, nativePrompt, expected) {
    const entry=byTaskId.get(String(taskId||'')),prompt=entry?.turn_prompt;
    const proof=require('./live_feed_provider_backfill').claudeNativeCurrentPromptEvidence(nativePrompt);
    const scheduled=!!proof?.scheduled_origin;
    if(scheduled)try{
      if(typeof proof.source_current!=='function'||!proof.source_current())return false;
      const warm=expected.sourceHooks?.length;
      const own=warm?require('./signal_session/claude_cli318_schedule').originHooks(proof.scheduled_origin,expected.sourceHooks,{session_id:expected.session,transcript_path:expected.path,workspace_path:expected.cwd})
        :{hookAt:entry?.event_abs_ms.get(prompt?.seq),promptId:proof.native_prompt_id};
      if(!warm&&!proof.scheduled_origin.closed)return false;
      if(own.hookAt!==expected.hookAt||own.promptId!==proof.native_prompt_id||prompt?.prompt_origin!=='native_pending_cron_match'
        ||prompt.prompt_origin_source!=='native-pending-cron-match'||prompt.native_prompt_id!=null&&prompt.native_prompt_id!==proof.native_prompt_id)return false;
    }catch{return false;}
    if(!entry||entry!==expected?.entry||entry.turn_id!==expected.turn||prompt!==expected.prompt
      ||typeof expected.current!=='function'||expected.current()!==true||!proof?.clock_eligible
      ||prompt?.kind!=='prompt'||prompt.agent_id||(!scheduled&&prompt.prompt_origin!=='human')
      ||prompt.manual===true||prompt.source==='manual'||(!scheduled&&prompt.native_prompt_id!==proof.native_prompt_id)
      ||proof.session_id!==expected.session||proof.source_host!==expected.host
      ||proof.transcript_path!==expected.path||proof.workspace_path!==expected.cwd
      ||!Number.isSafeInteger(proof.abs_ms)||proof.abs_ms<expected.generationMs||proof.abs_ms>expected.acquiredMs
      ||proof.abs_ms>entry.event_abs_ms.get(prompt.seq)
      ||![proof.raw_preview,proof.clean_preview].includes(prompt.text))return false;
    const retainedEndpoint=scheduled&&!expected.sourceHooks?.length||![proof.abs_ms,expected.hookAt].includes(entry.event_abs_ms.get(prompt.seq));
    const stops=entry.events.filter(e=>!e.agent_id&&e.kind==='stop');
    const stop=stops[0],stopView=JSON.stringify(stop);
    const final=proof.scheduled_origin?.closed?.final,content=final?.message?.content;
    const completion=scheduled&&final?{at_ms:Date.parse(final.timestamp),text:typeof content==='string'?content:(content||[]).filter(p=>p.type==='text').map(p=>p.text).join('\n')}:proof.native_completion;
    const endpointCurrent=()=>{
      const end=entry.event_abs_ms.get(stop?.seq);
      if(!Number.isSafeInteger(end)||end<proof.abs_ms||end>expected.retainedEndMs
        ||!stop||stop.seq<=prompt.seq||!entry.thread_events.some(e=>e.seq===stop.seq&&e.turn_id===entry.turn_id
          &&JSON.stringify((({turn_id,...event})=>event)(e))===stopView))return false;
      // The retained Stop keeps its exact clock. A later completion header is
      // an ownership/order fence only, authenticated by the same native query's
      // closed final lineage and matching callback text. No timing tolerance.
      if(scheduled||end!==expected.retainedEndMs){
        if(!completion||!Number.isSafeInteger(completion.at_ms)||completion.at_ms<proof.abs_ms||completion.at_ms>end
          ||require('./live_turn_normalizer').clampBlock(completion.text,require('./live_turn_normalizer').CAPS.stopText)!==stop.text)return false;
      }
      return !entry.events.some(e=>!e.agent_id&&e.seq>stop.seq&&['prompt','tool_start','tool_end','gate_open','gate_answered','note'].includes(e.kind));
    };
    // Without a retained submit hook, a fresh physical native human may refine
    // only a consistent archived turn with its own unchanged completion header.
    // Its endpoint remains the original application callback fact, not a newly
    // inferred native assistant/summary timestamp.
    const retainedCurrent=()=>entry.restored_from_cache===true&&entry.restored_clock_consistent===true
      &&typeof proof.source_current==='function'&&proof.source_current()===true
      &&typeof expected.retainedEndCurrent==='function'&&expected.retainedEndCurrent()===true
      &&Number.isSafeInteger(expected.retainedEndMs)&&expected.retainedEndMs<=expected.acquiredMs
      &&entry.events.filter(e=>!e.agent_id&&e.kind==='stop').length===1&&entry.events.includes(stop)&&JSON.stringify(stop)===stopView
      &&endpointCurrent()
      &&entry.t0_abs_ms===entry.event_abs_ms.get(prompt.seq)&&prompt.t===0
      &&entry.events.every(e=>entry.event_abs_ms.get(e.seq)===entry.t0_abs_ms+e.t);
    if(retainedEndpoint&&!retainedCurrent())return false;
    claudeNativeStartClocks.set(entry,{prompt,turn:entry.turn_id,start:proof.abs_ms,
      ringStart:entry.t0_abs_ms,promptView:JSON.stringify(prompt),retainedEndpoint,scheduled,
      current:()=>expected.current()&&(!retainedEndpoint||retainedCurrent())&&(!scheduled||proof.source_current())});
    return true;
  }
  function claudeNativeStartClock(taskId) {
    const entry=byTaskId.get(String(taskId||'')),held=claudeNativeStartClocks.get(entry);
    if(!held||held.prompt!==entry.turn_prompt||held.turn!==entry.turn_id
      ||held.ringStart!==entry.t0_abs_ms||held.promptView!==JSON.stringify(held.prompt)
      ||held.current()!==true)return null;
    return {started:held.start,ring_started:held.ringStart,...(held.scheduled?{scheduled:true}:{}),...(held.retainedEndpoint?{retained_endpoint:true}:{})};
  }

  function claudeChildNativePriorDone(taskId,childId,watch) {
    const entry=byTaskId.get(String(taskId||''));if(!entry)return Infinity;
    let history=claudeChildNativeFences.get(entry);if(!history)return -Infinity;
    // Completion is a negative source-round fence, retained across a same-source link-time update.
    const binding=JSON.stringify([watch?.kind,watch?.provider,watch?.source,watch?.host,watch?.session_id,watch?.transcript_path,watch?.projects_root]);
    if(history.binding!==null&&history.binding!==binding){history={binding,children:new Map()};claudeChildNativeFences.set(entry,history);}else history.binding=binding;
    if(history.children.size>=256&&!history.children.has(childId))return Infinity;
    return history.children.get(childId)?.cutoff??-Infinity;
  }
  // Only the private complete physical-source proof can reclassify a CLI317
  // callback. Model-written agent-message text and caller DTOs carry no authority.
  function markClaudeCli317PeerHandback(taskId,childId,proof,task,watch){
    const entry=byTaskId.get(String(taskId||'')),source=require('./claude_child_native_metadata'),role=source.cli317PeerPresentation(proof,{ring:api,task,watch,taskId,childId});
    if(!entry||!role||entry.turn_prompt?.native_prompt_id!==role.peer_prompt_id)return false;
    const peer=entry.turn_prompt,human=entry.thread_events.find(e=>e.kind==='prompt'&&!e.agent_id&&e.prompt_origin==='human'&&e.native_prompt_id===role.human_prompt_id&&e.seq<peer.seq);
    if(!human)return false;
    for(const event of new Set([...entry.events,...entry.thread_events,peer]))if(event.seq===peer.seq)Object.assign(event,{prompt_origin:'autonomous_child_handback',prompt_origin_source:'claude-cli317-owned-child-handback'});
    if(entry.latest_full_prompt_seq===peer.seq){entry.latest_full_prompt='';entry.latest_full_prompt_seq=null;}
    entry.norm_state.lastPromptTurnId=role.human_prompt_id;
    if(entry.norm_state.claude_prompt_origin){entry.norm_state.claude_prompt_origin.humanQuery=role.human_prompt_id;entry.norm_state.claude_prompt_origin.query=role.peer_prompt_id;}
    return true;
  }
  function publishClaudeChildNativeMetadata(taskId,childId,proof,task,watch) {
    const entry=byTaskId.get(String(taskId||''));if(!entry)return false;
    const source=require('./claude_child_native_metadata'),level=source.read(proof,{ring:api,task,watch,taskId,childId});if(!level)return false;
    let values=claudeChildNativeLevels.get(entry);if(!values){values=new Map();claudeChildNativeLevels.set(entry,values);}if(values.size>=256&&!values.has(childId))return false;
    values.set(childId,{proof,turn:entry.turn_id});return true;
  }
  function claudeLogicalContinuation(task, watch) {
    const id = String(task.id), entry = byTaskId.get(id);
    if (!entry || entry.turn_prompt?.agent_id) return null;
    if (entry.turn_prompt?.prompt_origin === 'autonomous_child_handback') {
      const source = require('./claude_cli310_child_metadata');
      const owned = [];
      for (const value of claudeChildNativeLevels.get(entry)?.values() || []) {
        if (value.turn !== entry.turn_id) continue;
        const logical = source.logicalContinuationFor(value.proof,task,watch);
        if (logical) owned.push(logical);
      }
      if (owned.length === 1) return owned[0];
    }
    return null;
  }
  function claudeChildNativeMetadata(taskId,childId,task,watch) {
    const entry=byTaskId.get(String(taskId||'')),value=entry&&claudeChildNativeLevels.get(entry)?.get(childId);if(!value||value.turn!==entry.turn_id)return null;
    return require('./claude_child_native_metadata').readLevel(value.proof,{ring:api,task,watch,taskId,childId});
  }
  // Known-module passive view: never samples a configured callback or reconciles a roster.
  function claudeChildNativeMetadataPassive(taskId,childId,proof,entry,turn,roundAt){
    try{const field=k=>{const d=Object.getOwnPropertyDescriptor(entry,k);if(!d||!Object.hasOwn(d,'value'))throw Error('entry accessor');return d.value;};return byTaskId.get(String(taskId))===entry&&field('turn_id')===turn
      &&Map.prototype.has.call(field('subagents'),childId)&&(roundAt>(claudeChildNativeFences.get(entry)?.children.get(childId)?.cutoff??-Infinity)||require('./claude_child_native_metadata').completedPeerFence(proof,entry,turn,claudeChildNativeFences.get(entry)?.children.get(childId)?.cutoff??Infinity))
      &&claudeChildNativeLevels.get(entry)?.get(childId)?.proof===proof;}catch{return false;}
  }
  const api = {
    markClaudeCli317PeerHandback,
    claudeLogicalContinuation,
    claudeChildNativeMetadataPassive,
    publishClaudeChildNativeMetadata,
    claudeChildNativePriorDone,
    claudeChildNativeMetadata,
    agyNativePromptIdentity,
    ensure,
    append,
    beginTurn,
    snapshot,
    peekCloudCoworkQuery,
    peekTurnId,
    threadSnapshot,
    updateEvent,
    retainTurnPromptPreview,
    clearBrowserStreamContent,
    clearDesignSourceContent,
    clearDesignChildRequestContent,
    clearAgyChildMetadata,
    observeCodeChildState,
    markAgyNestedChild,
    observeAgyRetainedChildCompletion,
    clearAgyRetainedChildCompletion,
    clearCodeChildState,
    clearCodeChildMetadata,
    clearCodeChildLaunchStop,
    clearWorkChildRootOnlyQuestion,
    clearRevokedClaudeToolReplayKeys,
    publishCoworkBrowserChildModel,
    reconcileCoworkBrowserChildModels,
    withdrawCoworkBrowserChildModels,
    clearGeneratedSourceContent,
    withdrawCoworkBrowserSource,
    restoreCoworkBrowserSourcePrompt,
    restoreCoworkBrowserSourceEvents,
    adoptCoworkBrowserParentEvent,
    adoptCoworkBrowserChildEvent,
    withdrawCoworkBrowserLegacyBody,
    patchGrokChildGateEvent,
    patchGrokParentQuestion,
    withdrawGrokParentQuestion,
    clearCodeSourceContent,
    clearCodeSourceMetadata,
    clearCloudCoworkStatsMetadata,
    observeAgyToolCompletion,
    clearAgyToolCompletions,
    clearAgyAppSummaryStop,
    restoreCodeSourcePrompt,
    restoreGeminiHistoryPrompt,
    restoreChatGptHistoryPrompt,
    adoptChatGptStreamPrompt,
    updatePrimaryPrompt,
    enrichChildStop,
    prepareSdk300BackgroundReconciliation,
    enrichAgyTerminalText,
    clearAgyTerminalText,
    agyRetainedTerminalText,
    dropAgyRetainedTerminalText,
    markTurnOutcome,
    observeSubagent,
    observeCodexChromeChild,
    clearCodexChromeChild,
    subagentSnapshot,
    exportTask,
    claimAgyHistoryRows,
    retireAgyHistoryRows,
    hydrate,
    setOnChange: (fn) => { onChange = typeof fn === 'function' ? fn : null; },
    setOnPrimaryPrompt: (fn) => { onPrimaryPrompt = typeof fn === 'function' ? fn : null; },
    setRestoreEvicted: (fn) => {
      restoreEvicted = typeof fn === 'function' ? fn : null;
      if (!restoreEvicted) { evictedKeys.clear(); evictedCursors.clear(); }
    },
    drop,
    latestFullPrompt,
    promptForAutoContext,
    sdk300HumanPromptPreview,
    copyLatestFullPrompt,
    adoptPromptEvidence,
    adoptClaudePluginWakePrompt,
    adoptClaudePermissionDecisions,
    claudePermissionDecision,
    reconcileClaudeNativeStart,
    claudeNativeStartClock,
    size: () => byTaskId.size,
    _byTaskId: byTaskId, // exposed for tests only
    _evictedKeys: evictedKeys, // exposed for tests only
    _evictedCursors: evictedCursors, // exposed for tests only
  };
  ringAgyPromptReaders.set(api,agyNativePromptIdentity);
  return api;
}

module.exports = {
  createLiveTurnRing,
  DEFAULT_MAX_EVENTS_PER_TURN,
  DEFAULT_MAX_TASKS,
  DEFAULT_MAX_THREAD_EVENTS,
  HISTORY_PREVIEW_ORIGIN,
};
