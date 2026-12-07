'use strict';

// "Claude in Chrome" — Anthropic's Chrome-extension agent (side panel). Lifecycle-only.
//
// This surface has NO claude.ai URL and NO server-visible session id: the panel is MV3-isolated and
// its turns go straight to api.anthropic.com. So the identity is synthesized by the observer from
// the tab GROUP the agent creates — `cic:<groupId>:<firstSeenMs>`. Chrome recycles group ids across
// a browser restart, so the pair (not the id alone) is what stays stable. Member tab ids and URLs
// ride along as display/diagnostic fields only: the agent navigates and opens new tabs inside the
// group, so a first-tab key would die on the first navigation.
//
// A pasted URL can never produce this id (parseChatUrl does not route it) — picker-only attach is
// the honest contract.

const signals = require('../extensions/chat-watch/cic-watch-signals');
const { splitCicModelChip } = require('./browser_cic_panel');

const ID_RE = /^cic:(\d{1,10}):(\d{13,16})$/;
// The worker polls every ~1s, but an MV3 worker can still be torn down mid-turn. Matching the Code
// surface's hidden-tab allowance (lib/browser_code.js SOURCE_FRESH_MS) keeps a worker gap from
// reading as a source loss; anything longer is reported unavailable rather than guessed.
const SOURCE_STALE_MS = 75000;

function parseCicIdentity(value) {
  const match = typeof value === 'string' && value.match(ID_RE);
  if (!match) return null;
  const group_id = Number(match[1]), group_first_seen_ms = Number(match[2]);
  if (!Number.isSafeInteger(group_id) || !Number.isSafeInteger(group_first_seen_ms)) return null;
  return { group_id, group_first_seen_ms, conversation_id: value };
}

// Exclusive with every other Claude browser surface: a `cic:` id matches none of the Code, Cowork or
// Design discriminators, and `surface: 'cic'` is required here so a bare id cannot smuggle itself in.
function isBrowserCic(value) {
  return !!value && value.kind !== 'ide_agent' && value.provider === 'claude'
    && value.surface === 'cic' && !!parseCicIdentity(value.conversation_id);
}

// A finished marker also represents pauses and user actions. Only an exact
// committed SDK terminal can survive the loss of a current source read.
function hasRetainedCicTerminal(task) {
  const watch = task?.completed_watch_tracking;
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  return watch?.kind === 'browser_chat' && watch.provider === 'claude' && watch.surface === 'cic'
    && !task.watch_tracking && !task.paused_watch_tracking && task.watch_finished && !task.watch_finished.needs_input
    && watch.clear_cancelled !== true && watch.source_kind === 'native_sdk_history'
    && watch.native_state === 'done' && watch.done_source === 'native_sdk'
    && [watch.native_turn_id, watch.sdk_session_id, watch.native_terminal_event_id]
      .every(value => typeof value === 'string' && uuid.test(value))
    && Number.isFinite(Date.parse(watch.native_terminal_at));
}

// THE PANEL MERGE (P13 Lane A). The tab-group channel above is structural only. `panelSource` is an
// optional second source — lib/browser_cic_panel.js, reading the side panel's ACCESSIBILITY tree —
// that answers three things the tab group cannot: a permission card is up (`needs_input`), the turn
// is over right now (a settled panel finish, without waiting out the 8 s quiet window), and which
// model the chip names. It is optional on purpose: with no Accessibility grant, no helper, or no
// join, `panelSource` returns null (or `trusted:false`) and every snapshot below is exactly what it
// was before this source existed.
//
// THREE RULES THE MERGE KEEPS. (1) The panel never MINTS a turn id OUT OF NOTHING: it only
// re-describes a generation the tab-group reducer armed (`native_turn_id`) — with one measured
// exception, the SUCCESSOR of a generation the panel itself closed (see THE PANEL'S OWN TURN
// BOUNDARY below), which is still a turn the tab group armed, continued past a finish only the
// panel could see. (2) Done is "whichever fires first", and the snapshot says
// which — `done_source: 'panel' | 'tab_group'`. (3) A gate that arrives on a generation the tab
// group already called `done` REOPENS that generation, and says so with
// `gate_reopens_generation: true` rather than hiding it.
//
// WHY (3) EXISTS AND IS NOT AN OVERSIGHT. Preflight probe 1 measured the tab group going quiet
// — `✅Claude`, unattached — for the entire approval wait, so by the time the permission card has
// been up for the 8 s quiet window the tab-group reducer has ALREADY reported `done` for that turn.
// Refusing the gate there would silently drop the single most valuable thing this source adds, on
// exactly the case it was built for. Reporting it silently would reopen a generation the applier
// closed. So it is reported WITH the flag, and `lib/watch_tracker.js` (Lane B) owns the decision of
// whether a flagged reopen is honoured or refused — that applier, not this store, is where the
// re-arm discipline lives.
// `memory` is the caller's single per-GROUP slot — the store keeps one per group and Lane D's
// replay must pass its own. Five fields, all strings:
//   turn_id              the generation a gate reopened (see THE SPENT `done`)
//   working_turn_id      the last generation the panel actually SAW live, which is what keeps a
//                        finish from leaking across a turn boundary (see THE LEVEL, below)
//   panel_closed_turn_id the generation the PANEL closed, i.e. the one a returning Stop affordance
//                        or a new card succeeds (see THE PANEL'S OWN TURN BOUNDARY)
//   panel_turn_base      the tab-group generation a panel-minted successor was derived from, and
//   panel_turn_id /      the successor itself and its sequence, held so the id is stable across
//   panel_turn_sequence  polls and dropped the moment the tab group arms a new base id
// Called without the slot, the panel can still gate and still report `working`, but it can never
// CLOSE a generation and never mint a successor — the conservative direction, because a missing
// slot must not let a stale level end a live turn.
function applyPanelToSnapshot(snapshot, panel, memory = null) {
  if (!panel) {
    return { ...snapshot, panel: null,
      done_source: snapshot.native_state === 'done' ? 'tab_group' : null };
  }
  const out = { ...snapshot, panel,
    done_source: snapshot.native_state === 'done' ? 'tab_group' : null };
  // The chip names the model AND the effort ("Opus 5 Extra"): the snapshot carries them apart (U10),
  // so the header reads "Opus 5 · extra". An absent chip states neither.
  if (panel.model) {
    const chip = splitCicModelChip(panel.model);
    if (chip.model) out.model = chip.model;
    if (chip.effort) out.effort = chip.effort;
  }
  // An untrusted or panel-less read adds the `panel` record and nothing else: the tab-group channel
  // keeps the run (the app shows no notice for the lost permission since U12).
  if (panel.trusted !== true || panel.present !== true) return out;
  // Without an armed generation there is no turn to gate or finish, so the panel stays informational.
  if (!snapshot.native_turn_id) return out;
  /*
   * THE PANEL'S OWN TURN BOUNDARY (measured 2026-09-18, P13 capture 6 `happy-path-again`).
   *
   * The Claude extension holds its debugger attach 12-16 s past a visible finish, so a follow-up
   * sent a few seconds after the reply lands INSIDE the previous turn's attach: the tab group never
   * goes quiet, never re-arms, and reports ONE generation across both turns. That cost nothing
   * while the tab group was the only channel — its `done` never fired either, so the row just
   * stayed `working`. With this channel it costs the follow-up entirely: the panel closes turn 1
   * about two seconds after the finish, the watch completes, and the second turn then arrives on a
   * generation id the applier has retired, where a state change is the retained-finished-generation
   * CONFLICT. The board shows a finished task while its agent works.
   *
   * So: a Stop affordance that comes back on a generation THE PANEL ITSELF CLOSED is a new turn.
   * It is read, not inferred — the same observation the panel closes a turn on — and the merge
   * gives it a generation id derived from the tab group's own, stamped at the CURRENT observation
   * sequence so it is strictly newer (the applier discards a turn id whose sequence is not). The
   * ordinary re-arm rule in lib/watch_tracker.js does the rest, exactly as it does for a tab-group
   * follow-up.
   *
   * Three things it deliberately does NOT do: it never runs without an armed generation (above);
   * it never succeeds a generation the TAB GROUP closed (that one is the tab group's to re-arm, on
   * its own attach edge, with its own id); and the derived id is STABLE across polls — it is minted
   * once, held in the group's memo, and dropped the moment the tab group arms a new base id.
   */
  const baseTurnId = snapshot.native_turn_id;
  if (memory && memory.panel_turn_base && memory.panel_turn_base !== baseTurnId) {
    memory.panel_turn_base = '';
    memory.panel_turn_id = '';
    memory.panel_turn_sequence = '';
    memory.panel_closed_turn_id = '';
  }
  const derived = memory && memory.panel_turn_base === baseTurnId && memory.panel_turn_id
    ? { id: memory.panel_turn_id, sequence: memory.panel_turn_sequence } : null;
  let turnId = derived ? derived.id : baseTurnId;
  let turnSequence = derived ? derived.sequence : snapshot.native_turn_sequence;
  const observationSequence = String(snapshot.observation_sequence == null ? '' : snapshot.observation_sequence);
  const newerThanCurrent = /^\d{1,20}$/.test(observationSequence) && /^\d{1,20}$/.test(String(turnSequence))
    && BigInt(observationSequence) > BigInt(String(turnSequence));
  /*
   * The trigger is the merge's own SEEN-LIVE vocabulary (`panel.working || panel.gate`), not the
   * Stop affordance alone. `panel.working` is `present && stop_present`, and while a permission
   * card is up the Stop affordance is GONE — so a follow-up whose first panel-observable event is a
   * card would never mint a successor and would land straight back in the retained-finished-
   * generation conflict, on the single case this channel exists for (independent review, finding 1).
   * A card cannot belong to the generation the panel closed: `mergePanelLine`'s finish read
   * requires `!gate`, so the panel can never have closed a generation while a card was on screen.
   *
   * And the tab group must be WORKING, not merely "not done": `unknown` is also not done, and an
   * observation whose own `source_error` says the stream lost continuity (`observation_gap`) has no
   * business minting a production generation (finding 5).
   */
  if (memory && (panel.working === true || !!panel.gate) && snapshot.native_state === 'working'
    && memory.panel_closed_turn_id && memory.panel_closed_turn_id === turnId && newerThanCurrent) {
    memory.panel_turn_base = baseTurnId;
    memory.panel_turn_id = `${baseTurnId}-panel-${observationSequence}`;
    memory.panel_turn_sequence = observationSequence;
    memory.panel_closed_turn_id = '';
    turnId = memory.panel_turn_id;
    turnSequence = memory.panel_turn_sequence;
  }
  if (turnId !== snapshot.native_turn_id) {
    out.native_turn_id = turnId;
    out.native_turn_sequence = turnSequence;
    out.panel_turn_boundary = true;
  }
  // THE LEVEL. `panel.finished` is a LEVEL, not an edge: the streak survives every read that keeps
  // showing "Claude finished the response", which is the whole idle state between turns. The
  // tab-group reducer, meanwhile, arms the NEXT generation the moment a debugger attaches — before
  // the panel has re-rendered a Stop affordance. For one or more polls the snapshot then reads
  // "turn-2, working" from one channel and "finished" from the other, and closing on that would
  // report a brand-new turn done the instant it started. So the panel may only close a generation it
  // has SEEN LIVE: `working` (a Stop affordance) or a gate, for THIS native_turn_id. A turn the
  // panel never saw live is left to the tab-group rule, which is exactly the fallback that exists
  // for an unreadable panel.
  // Every rule below is keyed on the EFFECTIVE generation (`turnId`), which is the tab group's own
  // id except on a panel-minted successor — so a successor is seen live, closed and reopened by
  // exactly the same rules as any other generation, and never inherits the closed one's state.
  if (memory && (panel.working || panel.gate)) memory.working_turn_id = turnId;
  const sawLive = !!memory && memory.working_turn_id === turnId;
  if (panel.gate) {
    out.gate_reopens_generation = snapshot.native_state === 'done';
    if (out.gate_reopens_generation && memory) memory.turn_id = turnId;
    out.native_state = 'needs_input';
    out.needs_input = true;
    out.generating = false;
    out.completion_signal = false;
    out.done_source = null;
    out.gate = panel.gate.kind;
    out.gate_labels = panel.gate.labels;
    // WHICH CARD raised it, for the row and the picker. The tool card names a tool, the site card
    // names a host (P14). `gate` stays the KIND — a gate is a gate — and this is the one display
    // field beside the labels; the rest of the card is on `snapshot.panel.gate` for anyone who
    // wants it. Null on a tool card, which is what every pre-P14 line produces.
    out.gate_site = panel.gate.site || null;
    return out;
  }
  // The card disappearing puts the run back where the other signals say it is — working while the
  // Stop affordance is up, and otherwise whatever the tab-group reducer decided.
  // THE SPENT `done` (P13 A+B integration). Normally the tab group winning the race ends the
  // generation and the panel says nothing more about it. But once a permission card has REOPENED
  // this generation, that `done` has already fired and been overruled by explicit evidence — the
  // card is proof the turn was still live — and the tab group has nothing further to say about a
  // generation it already closed (it stays `done` until an attach edge arms a NEW turn id, which
  // this branch never touches). So for exactly that generation the panel carries the run: back to
  // `working` while the Stop affordance is up, then `done` on the settled panel finish. If the
  // panel goes away instead, `out` still holds the tab group's `done` with done_source
  // 'tab_group' — the fallback, never a hang.
  const reopened = !!memory && !!turnId && memory.turn_id === turnId;
  if (snapshot.native_state === 'done' && !reopened) return out;   // tab_group won the race
  if (panel.finished && sawLive) {
    out.native_state = 'done';
    out.generating = false;
    out.completion_signal = true;
    out.needs_input = false;
    out.done_source = 'panel';
    // Remember WHICH generation the panel closed: a Stop affordance that comes back on this one is
    // the follow-up turn, and is what THE PANEL'S OWN TURN BOUNDARY above mints a successor for. A
    // generation the tab group closed never reaches here, so it never gets a successor.
    if (memory) memory.panel_closed_turn_id = turnId;
    return out;
  }
  if (panel.working || reopened) {
    // `|| reopened` is the SETTLE WINDOW of a reopened generation. Between the Stop affordance
    // disappearing and the finish streak completing (~2.4 s measured) the panel is neither working
    // nor finished, and without this the merge would fall back to `out` — which still carries the
    // seeded tab-group `done`, the very `done` this generation spent when the gate reopened it. The
    // row would blink done, then working, then done again. A reopened generation stays WORKING
    // until the panel confirms the finish (or the tab group arms and finishes a new turn id, which
    // never comes through this branch).
    out.native_state = 'working';
    out.generating = true;
    out.completion_signal = false;
    out.needs_input = false;
    // A generation the panel has put BACK to working is not finished by anybody, so it carries no
    // done_source; the seed above was computed from the tab-group state this branch just overruled.
    out.done_source = null;
  }
  return out;
}

// A Claude-in-Chrome watch follows one tab group through one service-worker generation. A stale
// observer (an older worker generation that wakes up late) must not replace a live generation, so
// epochs and observation sequences order observer TRANSPORT here — they are not, and must not be
// reported as, a provider-issued event sequence.
function createBrowserCicStore({ now = Date.now, staleMs = SOURCE_STALE_MS, panelSource = null } = {}) {
  const groups = new Map(), closedEpochs = new Map();

  function ingest(body) {
    const groupId = Number(body?.group_id);
    const firstSeen = Number(body?.group_first_seen_ms);
    const capturedAt = Date.parse(body?.source_observed_at || '');
    const conversationId = signals.cicConversationId(groupId, firstSeen);
    if (!conversationId || body?.provider !== 'claude'
      || !/^[A-Za-z0-9_-]{1,100}$/.test(body.source_epoch || '')
      || !Number.isFinite(capturedAt) || now() - capturedAt > staleMs || capturedAt - now() > 2000
      || typeof body.source_available !== 'boolean'
      || !Array.isArray(body.observations) || body.observations.length > 8) {
      return { ok: false, error: 'Exact Claude in Chrome group, observer and observations required' };
    }
    const observations = body.observations.map(signals.normalizeCicObservation);
    if (observations.some(o => !o || o.conversation_id !== conversationId
      || o.source_epoch !== body.source_epoch
      || !/^[1-9]\d{0,19}$/.test(o.observation_sequence) || !o.observed_at)) {
      return { ok: false, error: 'Claude in Chrome observation identity mismatch' };
    }
    if (closedEpochs.get(conversationId)?.has(body.source_epoch)) {
      return { ok: false, error: 'Closed Claude in Chrome observer' };
    }
    let group = groups.get(conversationId);
    if (group?.retired.has(body.source_epoch)) return { ok: false, error: 'Retired Claude in Chrome observer' };
    if (!group || group.epoch !== body.source_epoch) {
      const retired = new Set(group?.retired || []);
      if (group && group.epoch !== body.source_epoch) retired.add(group.epoch);
      while (retired.size > 32) retired.delete(retired.values().next().value);
      group = { epoch: body.source_epoch, retired, store: signals.createCicWatchStore(),
        snapshots: new Map(), ordinals: new Map(), lastSeen: 0, available: false };
      groups.set(conversationId, group);
    }
    if (capturedAt < group.lastSeen) {
      return { ok: true, snapshots: [...group.snapshots.values()].map(s => current(group, s)) };
    }
    // A heartbeat gap means attach edges and navigations may have been missed. Keep the last facts
    // for display, but discard every armed generation before accepting another terminal action.
    if ((group.available && body.source_available === false)
      || (group.lastSeen && now() - group.lastSeen > staleMs)) {
      group.store = signals.createCicWatchStore();
      for (const [cid, snapshot] of group.snapshots) group.snapshots.set(cid, {
        ...snapshot, source_available: false, source_error: 'observation_gap',
      });
    }
    for (let observation of observations) {
      const previous = group.ordinals.get(observation.conversation_id);
      const fingerprint = JSON.stringify(observation);
      if (previous && BigInt(observation.observation_sequence) < BigInt(previous.sequence)) continue;
      if (previous && observation.observation_sequence === previous.sequence) {
        if (fingerprint === previous.fingerprint) continue; // a retry is not a new observation
        observation = { ...observation, source_available: false, source_error: 'sequence_conflict' };
      }
      const result = group.store.ingest(observation);
      if (!result.ok) return result;
      const snapshot = { ...result.snapshot,
        last_user_preview: '',
        extension_version: String(body.extension_version || '').slice(0, 30),
        updated_at: new Date(now()).toISOString() };
      group.snapshots.set(snapshot.conversation_id, snapshot);
      group.ordinals.set(snapshot.conversation_id, { sequence: observation.observation_sequence, fingerprint });
    }
    group.lastSeen = capturedAt;
    group.available = body.source_available;
    group.error = body.source_available ? '' : 'Native Claude in Chrome observer unavailable';
    return { ok: true, snapshots: [...group.snapshots.values()].map(s => current(group, s)) };
  }

  function current(group, snapshot) {
    const available = group.available && now() - group.lastSeen <= staleMs;
    const base = { ...snapshot,
      source_available: available && snapshot.source_available !== false,
      source_error: available ? snapshot.source_error || ''
        : group.error || 'Native Claude in Chrome observer heartbeat expired',
      source_last_seen_at: new Date(group.lastSeen).toISOString(),
      gate: null, gate_labels: [], gate_site: null, model: null, gate_reopens_generation: false,
      ...(available ? {} : { generating: false, completion_signal: false, cancel_signal: false }) };
    // A lost tab-group heartbeat is a lost SOURCE; the panel does not paper over it.
    let panel = null;
    if (panelSource && base.source_available) {
      try { panel = panelSource(base); } catch { panel = null; }
    }
    // One slot per group, the five fields documented on applyPanelToSnapshot: the turn id a gate
    // reopened, the last turn id the panel saw live, the turn id the panel CLOSED, and the
    // panel-minted successor (base, id, sequence). Written from a read path on purpose: it is
    // derived from the panel line alone, idempotent, and bounded (five strings). A new observer
    // epoch replaces the whole group entry, so the slot never outlives the generation it describes.
    group.panelMemory = group.panelMemory || { turn_id: '', working_turn_id: '',
      panel_closed_turn_id: '', panel_turn_base: '', panel_turn_id: '', panel_turn_sequence: '' };
    return applyPanelToSnapshot(base, panel, group.panelMemory);
  }

  function list() {
    return [...groups.values()].flatMap(group => [...group.snapshots.values()].map(s => current(group, s)));
  }

  function find(conversationId) {
    const group = groups.get(conversationId);
    const snapshot = group?.snapshots.get(conversationId);
    return snapshot ? current(group, snapshot) : null;
  }

  function removeGroup(conversationId) {
    const group = groups.get(conversationId);
    if (group) closedEpochs.set(conversationId, new Set([...group.retired, group.epoch]));
    groups.delete(conversationId);
    if (closedEpochs.size > 500) closedEpochs.delete(closedEpochs.keys().next().value);
  }

  return { ingest, list, find, removeGroup };
}

module.exports = { parseCicIdentity, isBrowserCic, hasRetainedCicTerminal, createBrowserCicStore, applyPanelToSnapshot,
  SOURCE_STALE_MS };
