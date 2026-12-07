/*
 * Structural "Claude in Chrome" (Anthropic side-panel agent) observations.
 *
 * The side panel is MV3-isolated: no DOM, no storage and no network of that agent is readable from
 * this extension. The only observables are (a) the tab GROUP the agent creates for its working tabs
 * and (b) whether a client is attached to a member tab — the agent drives its working tab through
 * its own DevTools-protocol session, and Chrome's read-only target list (`getTargets()`, read in
 * cic-target-read.js) reports `TargetInfo.attached` for every page target WITHOUT attaching
 * anything. A build without the permission for that list has only (a).
 *
 * HARD RULE for every caller: never attach to a member tab. A second attach detaches the Claude
 * extension and breaks the very run being watched.
 *
 * No prose, no page content and no tool inputs cross this boundary — only tab/group metadata and
 * two booleans. Pure and Node-requirable so the regressions can drive it with recorded transcripts.
 */
(function initCicWatchSignals(root) {
  'use strict';

  // ── The two quiet windows the runbook cites ────────────────────────────────────────────────────
  // A tab-group observer cannot see typing or reading, so "quiet" alone is a false idle. The attach
  // signal is what makes a SHORT quiet window honest: while the agent is acting it holds a protocol
  // session on the working tab, so a detached + quiet group is a real finish. Without ever having
  // seen an attach in this generation we only have navigation edges, so the window has to be coarse.
  // 8000 -> 3000 (2026-09-17, P13): over the 300+ live observations of the 2026-09-16 coverage
  // batch no attach ever blipped off and back inside one turn (the Claude in Chrome runbook's
  // measured limits, "Longest in-turn quiet gap: 0 ms" while attached), so the
  // 8 s allowance for a mid-turn detach was paying 5 s of latency for a case that has never been
  // observed. The attach itself is still the thing being waited on.
  const CIC_DONE_QUIET_MS = 3000;             // attach seen in this generation
  const CIC_DONE_QUIET_NO_ATTACH_MS = 20000;  // attach never seen in this generation
  // How recently a member tab must have been created/navigated/re-titled to count as live activity.
  const CIC_ACTIVITY_WINDOW_MS = 2500;
  // Cancel (the panel's Stop) is INDISTINGUISHABLE from a natural finish at this layer: both simply
  // go quiet and detach. Callers must report `done` for both and never invent a cancel gate.
  const CIC_CANCEL_OBSERVABLE = false;

  const MAX_TABS = 32;
  const TOKEN = /^[A-Za-z0-9_.:-]{1,200}$/;
  const GROUP_TITLE = /claude/i;
  // OBSERVED UI CONVENTION of extension 1.0.93, NOT a contract: the group is titled "\u231bClaude"
  // while the agent is acting and plain "Claude" when it is idle (live run 2026-09-16). It is
  // unversioned and may change without notice, so it is used as an ADDITIONAL working signal beside
  // the protocol attach — never as the only one, and its absence is never by itself a finish.
  const BUSY_TITLE = /^[\s]*[\u231a-\u231b\u23f0-\u23f3]/;

  const token = value => typeof value === 'string' && TOKEN.test(value) ? value : '';
  const text = (value, max) => typeof value === 'string' ? value.slice(0, max) : '';
  const ordinal = value => /^\d{1,20}$/.test(String(value ?? '')) ? String(value) : '';
  const groupOrdinal = value => Number.isSafeInteger(value) && value >= 0 && value <= 4294967295 ? value : -1;
  // Chrome's own "no window" value. An unreported or malformed window id reads -1 rather than 0,
  // because 0 is a window id a join could believe.
  const windowOrdinal = value => Number.isSafeInteger(value) && value >= 0 && value <= 4294967295 ? value : -1;
  const stampMs = value => Number.isSafeInteger(value) && value >= 1000000000000 && value <= 9999999999999999
    ? value : -1;
  const ageMs = value => Number.isSafeInteger(value) && value >= 0 && value <= 31536000000 ? value : null;

  function cicConversationId(groupId, firstSeenMs) {
    const g = groupOrdinal(groupId), t = stampMs(firstSeenMs);
    return g >= 0 && t >= 0 ? `cic:${g}:${t}` : '';
  }

  // The Claude extension creates its working group untitled and renames it a tick later, so an
  // untitled group is simply not ours YET; the first tick whose title matches starts the identity.
  function isClaudeGroupTitle(value) {
    return typeof value === 'string' && GROUP_TITLE.test(value);
  }

  // See BUSY_TITLE above. The hourglass prefix rides in front of the same "Claude" the matcher
  // already accepts, so a busy group is still recognised as ours.
  function isBusyGroupTitle(value) {
    return typeof value === 'string' && BUSY_TITLE.test(value);
  }

  function normalizeCicObservation(value) {
    if (!value || (value.provider !== undefined && value.provider !== 'claude')
      || (value.surface !== undefined && value.surface !== 'cic')) return null;
    const groupId = groupOrdinal(value.group_id);
    const firstSeen = stampMs(value.group_first_seen_ms);
    const conversation = cicConversationId(groupId, firstSeen);
    if (!conversation || (value.conversation_id !== undefined && value.conversation_id !== conversation)) return null;
    const rawTabs = Array.isArray(value.tabs) ? value.tabs : [];
    const overflow = rawTabs.length > MAX_TABS;
    const tabs = rawTabs.slice(0, MAX_TABS)
      .filter(t => t && Number.isSafeInteger(t.tab_id) && t.tab_id > 0)
      .map(t => ({
        tab_id: t.tab_id,
        url: text(t.url, 500),
        title: text(t.title, 500),
        status: token(t.status),
        attached: t.attached === true,
        last_activity_ms: ageMs(t.last_activity_ms),
        // The join key for the side-panel observer (P13): a panel belongs to a WINDOW and renders
        // that window's ACTIVE tab, which is what the window's accessibility title reads. Measured
        // 2026-09-17: extension tab ids are Chrome session ids, identical to AppleScript tab ids,
        // so this windowId is the same number AppleScript reports as `id of window`. Structural
        // metadata only, like every other field here. Both keys are always present, so an older
        // observer that omits them is reported as unknown rather than silently joined.
        windowId: windowOrdinal(t.windowId),
        active: t.active === true,
      }));
    return {
      provider: 'claude', surface: 'cic',
      group_id: groupId, group_first_seen_ms: firstSeen, conversation_id: conversation,
      group_present: value.group_present === true,
      group_title: text(value.group_title, 200),
      group_color: token(value.group_color),
      // Reported by the observer; re-derived from the title when a caller omits it, so the signal
      // cannot be lost by an older worker.
      group_title_busy: value.group_title_busy === true || isBusyGroupTitle(value.group_title),
      tabs,
      // Both raw signals ride in every observation so the lifecycle can be recalibrated from a
      // recorded live run without re-instrumenting the worker.
      attached_tab_ids: tabs.filter(t => t.attached).map(t => t.tab_id),
      source_available: !overflow && value.source_available === true,
      source_error: overflow ? 'structural_bound' : token(value.source_error),
      source_epoch: token(value.source_epoch),
      observation_sequence: ordinal(value.observation_sequence),
      observed_at: typeof value.observed_at === 'string' && Number.isFinite(Date.parse(value.observed_at))
        ? value.observed_at : '',
    };
  }

  function minActivityMs(obs) {
    let min = Infinity;
    for (const tab of obs.tabs) {
      if (tab.last_activity_ms != null && tab.last_activity_ms < min) min = tab.last_activity_ms;
    }
    return min;
  }

  function reduceCicObservation(previous, value) {
    const obs = normalizeCicObservation(value);
    if (!obs) return null;
    const prev = previous?.conversation_id === obs.conversation_id ? previous : null;
    const sameEpoch = !prev || prev.source_epoch === obs.source_epoch;
    const seq = obs.observation_sequence || String(BigInt(prev?.native_sequence || '0') + 1n);
    const { observed_at, ...semantic } = obs;
    const fingerprint = JSON.stringify(semantic);
    const priorSeq = BigInt(prev?.native_sequence || '0');
    if (prev && sameEpoch && BigInt(seq) < priorSeq) return prev;
    if (prev && sameEpoch && BigInt(seq) === priorSeq && prev._tracking?.fingerprint === fingerprint) return prev;
    const conflict = prev && sameEpoch && BigInt(seq) === priorSeq;
    // A skipped observation means an attach edge or a navigation may have been missed, so the quiet
    // clock below is no longer trustworthy for THIS generation.
    const gap = prev && sameEpoch && BigInt(seq) > priorSeq + 1n;
    const carried = sameEpoch ? prev?._tracking : null;
    let track = carried ? { ...carried }
      : { armed: false, attach_seen: false, last_signal_at: 0, turn_id: '', turn_sequence: '' };
    const observedAt = Date.parse(obs.observed_at || '');
    const first = obs.tabs[0];
    const snapshot = {
      provider: 'claude', surface: 'cic', group_id: obs.group_id,
      group_first_seen_ms: obs.group_first_seen_ms, conversation_id: obs.conversation_id,
      source_kind: 'frontend_observation', source_epoch: obs.source_epoch,
      observation_sequence: seq, native_sequence: seq,
      native_turn_id: '', native_turn_sequence: '', native_state: 'unknown',
      source_available: obs.source_available, source_error: obs.source_error,
      group_present: obs.group_present, group_title: obs.group_title, group_color: obs.group_color,
      group_title_busy: obs.group_title_busy,
      attached_tab_ids: obs.attached_tab_ids, tabs: obs.tabs,
      member_tab_count: obs.tabs.length, quiet_ms: null, attach_seen: false,
      tab_id: first ? first.tab_id : null, url: first ? first.url : '', title: first ? first.title : '',
      updated_at: obs.observed_at,
    };
    const finish = state => {
      snapshot.native_state = state;
      snapshot.native_turn_id = track.turn_id || '';
      snapshot.native_turn_sequence = track.turn_sequence || '';
      snapshot.attach_seen = track.attach_seen === true;
      snapshot.generating = state === 'working';
      snapshot.completion_signal = state === 'done';
      // Declared limit, not an omission: the panel's Stop and a natural finish are identical here.
      snapshot.cancel_signal = false;
      snapshot.needs_input = false;   // permission/question prompts render in the isolated panel
      track.fingerprint = fingerprint;
      snapshot._tracking = track;
      return snapshot;
    };
    // A CONFLICT (two different observations claiming one sequence) makes the source unusable. A
    // GAP is only a warning: an observation was missed, so this generation's quiet clock can no
    // longer be trusted and is discarded — but the observer is fine and the very next in-order
    // observation reports normally again. A gap must never read as a lost source.
    if (conflict) {
      track.armed = false; track.last_signal_at = 0;
      snapshot.source_available = false;
      snapshot.source_error = 'observation_conflict';
      return finish('unknown');
    }
    if (gap) {
      track.armed = false; track.last_signal_at = 0;
      snapshot.source_error = 'observation_gap';
      return finish('unknown');
    }
    if (!Number.isFinite(observedAt)) {
      track.armed = false; track.last_signal_at = 0;
      snapshot.source_available = false; snapshot.source_error = 'observation_time_missing';
      return finish('unknown');
    }
    // The group closing, being ungrouped or losing every member tab is a SOURCE loss, not a finish.
    if (!obs.source_available || !obs.group_present || obs.tabs.length === 0) {
      track.armed = false; track.last_signal_at = 0;
      snapshot.source_available = false;
      snapshot.source_error = snapshot.source_error
        || (!obs.group_present ? 'group_closed' : obs.tabs.length === 0 ? 'group_empty' : 'source_unavailable');
      return finish('unknown');
    }
    const attachedNow = obs.attached_tab_ids.length > 0;
    const activity = minActivityMs(obs);
    // THE ARMING RULE (P13, from the phantom group measured 2026-09-16). Only an AGENT edge may
    // start a generation: the protocol attach, or the hourglass group title. Bare tab activity — a
    // member tab being created, navigated or re-titled — may only SUSTAIN a generation that one of
    // those two already armed; on its own it is never a turn. Opening the side panel in a fresh
    // window creates a Claude group around a brand-new tab with no prompt behind it, and the old
    // rule read that tab's own creation as 20 s of `working` followed by `done` — a turn the user
    // never sent, offered by the picker as "working now". The hourglass is still the softest of the
    // two arming signals (an unversioned UI convention), so its removal alone only starts the quiet
    // window; the window still has to elapse before anything is called done.
    const agentEdge = attachedNow || obs.group_title_busy;
    const active = agentEdge || (track.armed && activity <= CIC_ACTIVITY_WINDOW_MS);
    if (active) {
      // A new working edge after a done rearms the SAME binding (a follow-up turn in the same
      // group), exactly as a rearmed chat binding behaves. No relink.
      if (!track.armed) {
        track = { armed: true, attach_seen: false, last_signal_at: 0,
          turn_id: `cic-turn-${seq}`, turn_sequence: seq };
      }
      if (attachedNow) track.attach_seen = true;
      track.last_signal_at = observedAt;
      snapshot.quiet_ms = 0;
      return finish('working');
    }
    const quiet = track.last_signal_at ? observedAt - track.last_signal_at : Infinity;
    snapshot.quiet_ms = Number.isFinite(quiet) ? quiet : null;
    const threshold = track.attach_seen ? CIC_DONE_QUIET_MS : CIC_DONE_QUIET_NO_ATTACH_MS;
    if (track.armed) {
      // A momentary detach between two tool calls is not a finish: the quiet clock is driven by the
      // attach signal AND tab activity together, so a blip shorter than the window keeps `working`.
      if (quiet < threshold) return finish('working');
      track.armed = false;
      return finish('done');
    }
    if (prev && sameEpoch && prev.native_state === 'done' && track.turn_id) return finish('done');
    snapshot.source_error = snapshot.source_error || 'no_generation_observed';
    return finish('unknown');
  }

  function createCicWatchStore() {
    const states = new Map();
    function ingest(observation) {
      const obs = normalizeCicObservation(observation);
      if (!obs) return { ok: false, error: 'Invalid Claude in Chrome observation' };
      const state = reduceCicObservation(states.get(obs.conversation_id), obs);
      states.set(obs.conversation_id, state);
      if (states.size > 100) states.delete(states.keys().next().value);
      const { _tracking, ...snapshot } = state;
      return { ok: true, snapshot };
    }
    return { ingest };
  }

  const api = {
    CIC_DONE_QUIET_MS, CIC_DONE_QUIET_NO_ATTACH_MS, CIC_ACTIVITY_WINDOW_MS, CIC_CANCEL_OBSERVABLE,
    MAX_TABS, cicConversationId, isClaudeGroupTitle, isBusyGroupTitle, normalizeCicObservation, minActivityMs,
    reduceCicObservation, createCicWatchStore,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.OrchestraCicWatchSignals = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
