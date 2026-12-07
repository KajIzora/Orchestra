'use strict';

// AGY CLI 1.5.14 pending-approvals queue: which kind of gate a queued child step is.
//
// 1.5.14 logs "updatePendingApprovalsQueue: added to queue and marked seen: <child> step N" for a child's tool
// permission AND for a child's ask_question (live agy-cli child captures, 2026-11-24; lib/antigravity_cli_tracker.js
// parses it as a permission_requested signal with awaits_own_tool, and agy_app_signal_channel.js carries that as the
// body's agy_permission_awaits_own_tool). The line itself names no tool. The child's own PreToolUse hook at that step
// does: in both captures it was stamped 0.1-0.6 s before the queue line, with the same step index, and names the tool
// (ask_question for the question; run_command, write_file, read_file for the six permissions). So, for a queued entry
// of child C at step N:
//   - C's own ask_question PreToolUse at step N, seen before or after the queue line, or the CLI's own
//     "AskQuestion response for conversation C step N" line: a question, never a permission (it is served by the
//     question's own hooks). Prevents the question being shown as a permission (permission wins the gate kind,
//     gemini_poller_deps.js pendingGateForTracking) and a false Needs input after the answer when the log is read late.
//   - C's own PreToolUse at step N for another tool: a permission, opened as before (at the queue line when the hook
//     came first, else at the hook).
//   - neither known yet: held, never shown. The held entry is closed explicitly by C's own PreToolUse at step N
//     (classifies it), an approval or close of step N (the grant line's agy_permission_pending:false body, C's own
//     PostToolUse at step N, the "adding to removed list" / "pruned seenApproval" lines), the AskQuestion response line
//     or any Stop of C. A held entry never opens on its own: a child that writes no hooks would have its 1.5.14 queued
//     permission unshown (no such child has been observed: 1.5.14 children of type "self" write hooks).
// The older line ("addFromDiff: added to queue: …", 1.3.x) names only permissions and carries no flag: unchanged.

const MAX_STEPS = 64;
const MAX_HELD = 4;

function queueKey(cid, remoteHost) {
  const id = String(cid || '').trim().toLowerCase();
  return id ? `${String(remoteHost || '').trim()}\u0000${id}` : '';
}

function stepOf(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function isQuestionToolName(name) {
  return String(name || '').trim() === 'ask_question';
}

function createAgyApprovalQueue() {
  const tools = new Map(); // key -> Map(step -> isQuestion)
  const held = new Map(); // key -> Map(step -> body)
  const bounded = (map, max) => { while (map.size > max) map.delete(map.keys().next().value); };
  function noteTool(key, step, isQuestion) {
    if (!key || step == null) return;
    const own = tools.get(key) || new Map();
    own.delete(step);
    own.set(step, !!isQuestion);
    bounded(own, MAX_STEPS);
    tools.set(key, own);
    bounded(tools, 256);
  }
  function drop(key, step) {
    const h = held.get(key);
    if (!h) return;
    if (step == null) h.clear(); else h.delete(step);
    if (!h.size) held.delete(key);
  }
  return {
    /** A queued request body: 'ignore' (a question), 'open' (a permission: ingest `body`) or 'hold'. */
    request(body) {
      const key = queueKey(body?.session_id || body?.conversationId, body?.remote_host);
      const step = stepOf(body?.agy_permission_step_index);
      if (!key || step == null) return { action: 'ignore' };
      const { agy_permission_awaits_own_tool: _flag, ...open } = body;
      const own = tools.get(key)?.get(step);
      if (own === true) return { action: 'ignore' };
      if (own === false) return { action: 'open', body: open };
      const h = held.get(key) || new Map();
      h.set(step, open);
      bounded(h, MAX_HELD);
      held.set(key, h);
      return { action: 'hold' };
    },
    /**
     * A native hook of conversation `cid`: its own PreToolUse classifies the step (and releases a held permission:
     * the returned body opens it); its own PostToolUse at a step, a permission close naming a step, or a Stop
     * closes held entries. Returns the body to open, or null.
     */
    observe({ eventName, cid, remoteHost, toolName, toolStep, permissionClosedStep }) {
      const key = queueKey(cid, remoteHost);
      if (!key) return null;
      if (eventName === 'PreToolUse' && toolStep != null) {
        const question = isQuestionToolName(toolName);
        noteTool(key, toolStep, question);
        const body = held.get(key)?.get(toolStep) || null;
        drop(key, toolStep);
        return body && !question ? body : null;
      }
      if (permissionClosedStep != null) drop(key, permissionClosedStep);
      if (eventName === 'PostToolUse' && toolStep != null) drop(key, toolStep);
      if (eventName === 'Stop') drop(key, null);
      return null;
    },
    /** The log's own close lines (approval_queue_closed): a question answered also classifies its step. */
    close(signal) {
      const key = queueKey(signal?.conversationId, signal?.remoteHost || signal?.remote_host || signal?.source_host);
      const step = stepOf(signal?.step_index);
      if (!key || step == null) return;
      if (signal.close === 'question-answered') noteTool(key, step, true);
      drop(key, step);
    },
    heldCount(cid, remoteHost) { return held.get(queueKey(cid, remoteHost))?.size || 0; },
  };
}

/**
 * Pure (replay of a finished recording): the kind of each queued child step from the recording's own hook rows,
 * as (cid, step) -> 'question' | 'tool' | undefined (C's own PreToolUse at that step, by its tool name).
 */
function agyQueuedStepKindsFromHookRows(rows) {
  const kinds = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const b = row?.body;
    if (!b || typeof b !== 'object') continue;
    const name = b.hookEventName || b.hook_event_name || b.event_name;
    const step = stepOf(b.stepIdx);
    const cid = b.conversationId || b.conversation_id;
    if (name !== 'PreToolUse' || step == null || !cid) continue;
    kinds.set(`${String(cid).toLowerCase()}\u0000${step}`, isQuestionToolName(b.toolCall?.name) ? 'question' : 'tool');
  }
  return (cid, step) => kinds.get(`${String(cid || '').toLowerCase()}\u0000${step}`);
}

module.exports = { createAgyApprovalQueue, agyQueuedStepKindsFromHookRows, queueKey };
