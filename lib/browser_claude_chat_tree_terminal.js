'use strict';
// claude.ai /chat, never upgraded, on the merged transport: the user's Stop, as the page sends it and as the conversation's own record
// states it (Kaj, 2026-11-11: "Both"). The page sends its turns and its Stop alike as ConversationService/PerformAction, so the
// /chat_conversations/<uuid>/stop_response request Chat Watch cancelled on is never made (live BC6b: the Stop was served Done).
//   - At the click (the request edge, Chat Watch 0.9.59): the page script reads the Stop request's top-level action field
//     (extensions/chat-watch/claude-chat-tree-main.js), the worker posts the stop_response path's /api/browser-chats/cancel, marked
//     cancel_source claude_perform_action_stop (REQUEST_SOURCE), and the server cancels the active watch as for any /cancel. From
//     Chat Watch 0.9.60 the worker first latches the page's own user turn, so the stopped turn's trailing generating:true re-arms
//     nothing, and the post states that turn (claude_user_turn, kept on the cancelled watch as clear_cancel_user_turn).
//   - The record (an accepted chat-tree post, lib/browser_claude_chat_tree.js) is that edge's check, and its fallback when the edge is
//     absent (the request's format changed, an older Chat Watch). Its newest turn on the selected branch is the watch's own turn when
//     the reply's native end (the later of its created_at and its blocks' stops) is after the watch's arm (its linked_at: the link, or
//     a follow-up's re-arm) and its human message was created no earlier than that arm less the one native clock tolerance: retained
//     history (an old stopped turn at load, the turn before a follow-up) ended before the arm and never decides a newer turn.
//     A re-arm the stopped turn's own trailing generating:true made (live BC6c, Chat Watch 0.9.59: 0.2 s after the Stop) moved
//     linked_at past that turn, and the record never cancelled it. So a re-arm of a watch the request edge cancelled keeps that Stop
//     (claude_tree_stop: the cancelled arm and the cancel's clock, carriedStop below, lib/watch_tracker.js resumeWatchTracking) when no
//     worker latched it (the post stated no user turn) and the record had not yet stated the stopped turn for that arm (no
//     claude_tree_terminal stamp of it): the newest turn is then also the watch's own when it is that arm's own turn and its human
//     message was sent before that Stop. A Stop its worker latched re-arms only a later turn, and a re-arm after the record stated
//     the stopped turn is one too: neither keeps the Stop. Then:
//       * a reply stating a claude cancel stop_reason seen from the native source (lib/browser_chat_stop_reasons.js
//         OBSERVED_CANCEL_STOP_REASONS: user_canceled; the ground truth's other candidates decide nothing here):
//           an active watch is cancelled (RECORD_SOURCE);
//           a watch the page's DOM settled done for that turn (its human message sent before that done) is served cancelled instead;
//           a watch already cancelled for that turn (by the request edge, or an earlier read) is only confirmed: never a second cancel;
//       * a reply stating end_turn (DONE_STOP_REASONS) where the request edge cancelled that turn (its human message sent before that
//         cancel): the reply finished before the Stop took effect. A Stop after a natural end is no cancel: the stop_response path's
//         own rule (its /cancel finds a watch already done and leaves it done, lib/browser_chat.js applyBrowserChatCompletion) and the
//         native ground truth's (lib/browser_chat_native_ground_truth.js). So that turn is served done, at the cancel's own clock;
//       * nothing else changes: a reply stating no stop_reason yet, another conversation or tab, a bound, SSH or Cowork watch, a turn the
//         record states that is not the watch's own, a cancel that came from another path (stop_response) where end_turn follows.
//   - Each decision is stamped on the watch (claude_tree_terminal: the turn's message uuids, its stop_reason, the read and the
//     decision), bound to the watch's own arm, so a later read of the same record decides nothing again; a decision ends a kept Stop.
const signals = require('../extensions/chat-watch/claude-chat-tree-signals');

const REQUEST_SOURCE = signals.STOP_CANCEL_SOURCE;
const RECORD_SOURCE = 'claude_chat_tree_record';
const DECISIONS = Object.freeze(['cancel', 'cancel_after_done', 'confirm', 'done_after_stop']);
const ms = value => { const t = Date.parse(value || ''); return Number.isFinite(t) ? t : null; };
const stopReasons = () => {
  const { OBSERVED_CANCEL_STOP_REASONS, DONE_STOP_REASONS } = require('./browser_chat_stop_reasons');
  return { cancel: OBSERVED_CANCEL_STOP_REASONS.claude, done: DONE_STOP_REASONS.claude };
};

/** An ordinary local /chat watch of that conversation and tab (the chat-tree adapter's own eligibility). */
function ownWatch(wt, cid, tab) {
  return wt?.kind === 'browser_chat' && wt.provider === 'claude' && (!wt.surface || wt.surface === 'chat') && wt.conversation_id === cid
    && wt.tab_id === tab && signals.pageChat(wt.url) === cid && !wt.host && !wt.remote_host && wt.source !== 'ssh';
}

/** The record's newest turn when it is the watch's own turn (header), else null. */
function ownTurn(wt, tree) {
  const { NATIVE_CLOCK_TOLERANCE_MS } = require('./claude_web_recording');
  const turn = Array.isArray(tree?.turns) ? tree.turns.at(-1) : null;
  const end = ms(turn?.assistant?.end_at), sent = ms(turn?.human?.created_at);
  if (!turn?.assistant || end == null || sent == null) return null;
  const armedBy = arm => arm != null && end > arm && sent >= arm - NATIVE_CLOCK_TOLERANCE_MS;
  if (armedBy(ms(wt?.linked_at))) return turn;
  // A kept Stop (claude_tree_stop, header): the turn of the arm that Stop cancelled, sent before it.
  const stop = wt?.claude_tree_stop, cancelledAt = ms(stop?.cancelled_at);
  return stop && cancelledAt != null && sent < cancelledAt && armedBy(ms(stop.linked_at)) ? turn : null;
}

/**
 * The Stop a re-arm of `wt` keeps (header), read before the re-arm resets the watch's cancel: { linked_at, cancelled_at } for a watch
 * the request edge cancelled whose worker latched no turn and whose stopped turn the record has not stated for that arm, else null.
 */
function carriedStop(wt) {
  if (wt?.kind !== 'browser_chat' || wt.provider !== 'claude' || wt.clear_cancelled !== true || wt.clear_cancel_source !== REQUEST_SOURCE) return null;
  if (Number.isSafeInteger(wt.clear_cancel_user_turn) && wt.clear_cancel_user_turn > 0) return null;
  if (wt.claude_tree_terminal && wt.claude_tree_terminal.linked_at === wt.linked_at) return null;
  return ms(wt.linked_at) != null && ms(wt.clear_cancelled_at) != null ? { linked_at: wt.linked_at, cancelled_at: wt.clear_cancelled_at } : null;
}

const decided = (wt, turn, decision) => wt.claude_tree_terminal?.linked_at === wt.linked_at
  && wt.claude_tree_terminal.assistant === turn.assistant.uuid && wt.claude_tree_terminal.decision === decision;
const stamp = (wt, turn, decision, readId) => ({ linked_at: wt.linked_at, human: turn.human.uuid, assistant: turn.assistant.uuid,
  stop_reason: turn.assistant.stop_reason, read_id: readId, decision });
const endStop = wt => { if (wt && Object.hasOwn(wt, 'claude_tree_stop')) delete wt.claude_tree_stop; };

/**
 * What one accepted chat-tree read (a normalized tree packet with its tab) states for one task (header): { decision, turn } or null.
 * `decision` is one of DECISIONS.
 */
function chatTreeTerminal(task, packet) {
  if (!task || packet?.event_kind !== 'tree_read' || !packet.tree) return null;
  const reasons = stopReasons(), cid = packet.conversation_id, tab = packet.tab_id;
  const active = task.watch_tracking;
  if (active) {
    if ((task.status !== 'waiting' && task.status !== 'done') || !ownWatch(active, cid, tab)) return null;
    const turn = ownTurn(active, packet.tree);
    return turn && reasons.cancel.includes(turn.assistant.stop_reason) ? { decision: 'cancel', turn } : null;
  }
  const wt = task.completed_watch_tracking;
  if (task.paused_watch_tracking || !ownWatch(wt, cid, tab)) return null;
  const turn = ownTurn(wt, packet.tree);
  if (!turn) return null;
  const sent = ms(turn.human.created_at), reason = turn.assistant.stop_reason;
  if (wt.clear_cancelled === true) {
    const cancelledAt = ms(wt.clear_cancelled_at);
    if (reasons.cancel.includes(reason)) return decided(wt, turn, 'confirm') || decided(wt, turn, 'cancel') || decided(wt, turn, 'cancel_after_done')
      ? null : { decision: 'confirm', turn };
    if (reasons.done.includes(reason) && wt.clear_cancel_source === REQUEST_SOURCE && cancelledAt != null && sent < cancelledAt) return { decision: 'done_after_stop', turn };
    return null;
  }
  const finished = task.watch_finished;
  if (!finished || finished.needs_input) return null;
  const finishedAt = ms(finished.at);
  return reasons.cancel.includes(reason) && finishedAt != null && sent < finishedAt ? { decision: 'cancel_after_done', turn } : null;
}

/**
 * Apply one accepted chat-tree read to every task watching its conversation and tab (header). `cancelWatchTask(task)` is the
 * server's own cancel of an active watch (server.js, as /api/browser-chats/cancel applies it). Returns the decisions made, by kind.
 */
function applyChatTreeTerminal(getState, packet, { cancelWatchTask } = {}) {
  const counts = Object.fromEntries(DECISIONS.map(d => [d, 0]));
  if (!packet || packet.event_kind !== 'tree_read') return counts;
  const { markCancelledWatchClear, recordWatchFinished } = require('./watch_tracker');
  for (const project of getState()?.projects || []) {
    for (const task of project.tasks || []) {
      let terminal;
      try { terminal = chatTreeTerminal(task, packet); } catch (_) { terminal = null; }
      if (!terminal) continue;
      const { decision, turn } = terminal;
      if (decision === 'cancel') {
        if (typeof cancelWatchTask !== 'function') continue;
        const wt = task.watch_tracking;
        wt.claude_tree_terminal = stamp(wt, turn, decision, packet.read_id);
        wt.clear_cancel_source = RECORD_SOURCE;
        endStop(wt);
        cancelWatchTask(task);
      } else if (decision === 'confirm') {
        task.completed_watch_tracking.claude_tree_terminal = stamp(task.completed_watch_tracking, turn, decision, packet.read_id);
        endStop(task.completed_watch_tracking);
      } else if (decision === 'cancel_after_done') {
        // The row settled done on the page's DOM; the record states the user stopped that turn: served cancelled, at that settle.
        const wt = { ...task.completed_watch_tracking };
        markCancelledWatchClear(wt, task.watch_finished.at);
        wt.clear_cancel_source = RECORD_SOURCE;
        wt.claude_tree_terminal = stamp(wt, turn, decision, packet.read_id);
        endStop(wt);
        recordWatchFinished(task, wt);
      } else if (decision === 'done_after_stop') {
        // The request edge cancelled a turn whose reply had already finished: a Stop after a natural end is no cancel (header).
        const at = ms(task.completed_watch_tracking.clear_cancelled_at);
        const wt = { ...task.completed_watch_tracking, clear_cancelled: false, clear_cancelled_at: null, clear_reason: null, clear_gate: null };
        delete wt.clear_cancel_source;
        delete wt.clear_cancel_user_turn;
        wt.claude_tree_terminal = stamp(wt, turn, decision, packet.read_id);
        endStop(wt);
        recordWatchFinished(task, wt, at ?? undefined);
      }
      counts[decision] += 1;
    }
  }
  return counts;
}

module.exports = { REQUEST_SOURCE, RECORD_SOURCE, DECISIONS, ownTurn, carriedStop, chatTreeTerminal, applyChatTreeTerminal };
