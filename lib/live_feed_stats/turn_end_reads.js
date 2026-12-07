'use strict';

/*
 * live_feed_stats/turn_end_reads.js — the "one bounded read per turn end" scheduler shared by the
 * Cursor IDE and Antigravity usage readers (lib/live_feed_stats/cursor.js, agy.js). It registers
 * no reader of its own.
 *
 * WHY. Both platforms state their context meter in a local SQLite database that Orchestra must not
 * poll every second (Cursor's state.vscdb is several GB and written constantly; agy's conversation
 * DB is rewritten on every step). The number that matters is the context AFTER a turn, so the read
 * is tied to the turn end the live feed already sees: a PRIMARY `stop` row in the task's ring (a
 * sub-agent's stop carries agent_id and does not count). Each new primary stop (re)schedules ONE
 * read `delayMs` after that stop; several stops close together (Cursor's per-generation stops, agy's
 * per-invocation stops) coalesce into one read after the last of them. A read that is due runs once;
 * nothing is re-read until the next stop. A task seen for the first time with a stop already in its
 * ring (a restored history, a server restart) gets one read too, so a reopened card is not blank.
 *
 * The scheduler reads the ring by delta (`ring.snapshot(taskId, lastSeq)`), so a steady poll costs a
 * filter over the new rows only. pump() is SYNC and never throws; it returns the read's promise when
 * it starts one (tests await it) and undefined otherwise. The read itself is the caller's: it gets
 * (key, wt) and resolves to a raw stats object (or null); the result is recorded with
 * lib/live_feed_stats.js recordTaskStats only while the task is still bound to the same watch.
 */

const { recordTaskStats } = require('../live_feed_stats');
const { bindingKeyForWatch } = require('../live_feed_archive_store');

const DEFAULT_MAX_TASKS = 100;

/**
 * @param {object} options
 * @param {object} options.ring            the live-feed service's ring (snapshot() is read)
 * @param {(wt: object) => string} options.keyFor
 *                                         the read's identity for a watch (a conversation id, a DB
 *                                         path …), or '' when this watch is not eligible
 * @param {(key: string, wt: object) => Promise<object|null>} options.read
 *                                         the bounded read; resolves to raw stats or null
 * @param {number} options.delayMs         how long after the (last) stop the read runs
 * @param {number} [options.maxTasks]      LRU cap on per-task state
 * @param {(wt: object) => boolean} [options.enabled]
 */
function createTurnEndReader(options = {}) {
  const ring = options.ring || null;
  const keyFor = typeof options.keyFor === 'function' ? options.keyFor : () => '';
  const read = typeof options.read === 'function' ? options.read : async () => null;
  const delayMs = Number.isFinite(options.delayMs) && options.delayMs >= 0 ? options.delayMs : 0;
  const maxTasks = Number.isInteger(options.maxTasks) && options.maxTasks > 0 ? options.maxTasks : DEFAULT_MAX_TASKS;
  const enabled = typeof options.enabled === 'function' ? options.enabled : () => true;
  const isReadCurrent = typeof options.isReadCurrent === 'function' ? options.isReadCurrent : () => true;
  const bindingFor = (wt, key) => JSON.stringify([bindingKeyForWatch(wt), key,
    wt?.linked_at, wt?.host, wt?.remote_host, wt?.projects_root, wt?.stream_optin]);

  /** taskId → { binding, lastSeq, dueAt, inFlight, reads } ; Map order = LRU. */
  const states = new Map();

  function stateFor(taskId, binding, entry, turn) {
    let s = states.get(taskId);
    if (!s || s.binding !== binding || s.entry !== entry || s.turn !== turn) {
      s = { binding, entry, turn, lastSeq: 0, dueAt: 0, inFlight: false, reads: 0 };
    }
    states.delete(taskId); // LRU touch
    states.set(taskId, s);
    while (states.size > maxTasks) states.delete(states.keys().next().value);
    return s;
  }

  /** The absolute time of the newest primary stop among the rows after `s.lastSeq`, or 0. */
  function newestPrimaryStopMs(taskId, s, nowMs) {
    const snap = ring.snapshot(taskId, s.lastSeq || null);
    let stopMs = 0;
    for (const ev of snap && Array.isArray(snap.events) ? snap.events : []) {
      if (!ev || ev.kind !== 'stop' || ev.agent_id || !(ev.seq > s.lastSeq)) continue;
      const t0 = Number(snap.t0_abs_ms) || 0;
      const at = t0 && Number.isFinite(ev.t) ? t0 + ev.t : nowMs;
      if (at > stopMs) stopMs = at;
    }
    if (snap && Number.isFinite(snap.head_seq) && snap.head_seq > s.lastSeq) s.lastSeq = snap.head_seq;
    return stopMs;
  }

  function pump(taskId, wt, nowMs) {
    try {
      if (!ring || typeof ring.snapshot !== 'function' || !enabled(wt)) return undefined;
      const id = String(taskId || '');
      const key = id ? keyFor(wt) : '';
      if (!key) return undefined;
      const now = Number.isFinite(nowMs) ? nowMs : Date.now();
      const binding = bindingFor(wt, key), entry = ring.ensure(id), turn = entry.turn_id;
      const s = stateFor(id, binding, entry, turn);
      const stopMs = newestPrimaryStopMs(id, s, now);
      if (stopMs) {
        // Due `delayMs` after the stop, never in the past, never more than `delayMs` from now (a
        // remote hook clock running ahead must not postpone the read indefinitely).
        s.dueAt = Math.min(Math.max(stopMs + delayMs, now), now + delayMs);
      }
      if (!s.dueAt || now < s.dueAt || s.inFlight) return undefined;
      s.dueAt = 0;
      s.inFlight = true;
      s.reads += 1;
      // A native reply can arrive before the next pump notices rearm/drop or a
      // same-source relink. Fence the actual ring and watch at completion too.
      const current = () => enabled(wt) && states.get(id) === s && ring.ensure(id) === entry
        && entry.turn_id === turn && bindingFor(wt, keyFor(wt)) === binding;
      return Promise.resolve()
        .then(() => current() ? read(key, wt, { taskId: id, ringEntry: entry, turnId: turn, current }) : null)
        .then((raw) => {
          if (!raw || !current() || !isReadCurrent(raw, wt) || !current()) return false;
          return recordTaskStats(ring, id, wt, raw);
        })
        .catch(() => false) // a failed read states nothing and never breaks the feed
        .finally(() => { s.inFlight = false; });
    } catch {
      return undefined;
    }
  }

  return {
    pump,
    drop(taskId) { states.delete(String(taskId || '')); },
    /** Test/diagnostic view: how many reads a task's current binding has started. */
    readsFor(taskId) {
      const s = states.get(String(taskId || ''));
      return s ? s.reads : 0;
    },
  };
}

module.exports = { createTurnEndReader, DEFAULT_MAX_TASKS };
