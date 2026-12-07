'use strict';

/*
 * One Codex code-mode command is one served tool (codex-cli 0.167.1, live canary 2026-11-11).
 *
 * A code-mode cell is a rollout `custom_tool_call` (name `exec`) whose script runs `tools.exec_command`. Its command
 * has records of its own: the PreToolUse/PostToolUse hooks (tool_name Bash, tool_use_id = the command's
 * CommandExecution item id) and that item, which the rollout writes only when the command ENDS (event_msg
 * item_completed, item.type CommandExecution, item.id). Neither hook carries the cell's call_id or its record id. The
 * cold-open rollout rebuild (lib/live_feed_service.js backfillProviderHistory) serves the cell and the hook stream
 * serves the command, so a watch linked after the cell's record but before its PreToolUse reached the board (0.167.1
 * delivers that hook ~1.24 s after the record; 81-105 ms on 0.162.1) served one command twice: `exec` from the rebuild,
 * `Bash` from the hook (tool_count 2, native 1). When the hook had already arrived, the rebuild's `exec` start was
 * closed by a hook-named `Bash` end instead, which the board does not pair (public/live_feed_derive.js).
 *
 * The join uses no clock and no tool name:
 *   - exact: the hook's tool_use_id is the CommandExecution item id the rebuilt rollout already holds for the cell (a
 *     finished command; lib/live_feed_provider_backfill.js pairs an item with its cell the way the witness does);
 *   - a running cell (no item yet): the hook's own turn_id is the cell's native turn and its tool_input.command is the
 *     cell's exec_command cmd literal, the cell being the only one of its turn running that command (the witness's
 *     running-cell join, lib/signal_session/codex_capture_witness.js; the Cursor shell join in
 *     lib/live_turn_normalizer.js cursorShellStart is the same rule).
 * Each cell takes one hook and each hook one cell; a hook nothing joins stays an ordinary hook row.
 *
 * A native function call (a rollout `function_call`, such as the `clock` namespace's `sleep`) is joined the same way
 * by the exact rule alone: its own PreToolUse/PostToolUse carry its call_id as tool_use_id, under Codex's own hook
 * name for it (namespace + name: `clocksleep`). Codex Desktop 26.1111.21308 (core 0.169.0-alpha.11.1, om-bts2-desk-01,
 * 2026-11-16): a turn's first call `sleep`, its PreToolUse received 2.09 s after the call's record (past the cold open's
 * 2 s covered-hook grace) and 1.46 s before the link, was served twice: `sleep` from the rebuild, never ended, and
 * `clocksleep` from its hooks (tool_count 3, native 2). Inside the grace (codex-cli, 60 ms) the rebuilt `sleep` start
 * was closed by an unpaired `clocksleep` end. Only a call whose rebuilt rows are its start and end alone is joined: the
 * parser records no identity for a gate call, for the async question tool request_user_input_async (its accepted output
 * opens the question card, and its own PostToolUse opens it again) or for update_plan (likewise its checklist row).
 *
 * Which record serves the joined tool is the existing serving rule (the witness's served path): a hook the board
 * received after the watch link serves it (name and clock from the hook); a hook received before the link leaves it to
 * the rebuilt cell (name `exec`, or the function call's own name: `sleep`), whose start the hook then does not repeat
 * and whose end, when the rebuild has none, is the hook's end under the cell's name.
 */

function cellKey(cell) {
  return JSON.stringify([cell.turnId, cell.command]);
}

/**
 * The rebuilt code-mode cells of a cold open, from the parser's private evidence (`evidenceOf`, the backfill
 * module's codexNativeCellEvidence) on the rebuilt parent events, in order.
 */
function codexCellsFromHistory(events, evidenceOf) {
  const cells = [];
  const byCall = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== 'object' || event.agent_id) continue;
    const proof = evidenceOf(event);
    if (!proof || typeof proof.call_id !== 'string' || !proof.call_id) continue;
    if (proof.role === 'start' && event.kind === 'tool_start' && !byCall.has(proof.call_id)) {
      const cell = { start: event, end: null, callId: proof.call_id, turnId: proof.turn_id, command: proof.command,
        execId: typeof proof.exec_id === 'string' ? proof.exec_id : '', name: event.name || '', ambiguous: false,
        toolUseId: '', owner: '', startSeq: null, endSeq: null, rebuildServed: true, startServed: false, ended: false };
      byCall.set(proof.call_id, cell);
      cells.push(cell);
    } else if (proof.role === 'end' && event.kind === 'tool_end') {
      const cell = byCall.get(proof.call_id);
      if (cell && !cell.end) cell.end = event;
    }
  }
  // A turn that ran the same command in two cells: neither is joined by its command (only by an exact item id). A
  // function call has no command: it is joined by its exact id only.
  const counts = new Map();
  const commanded = cells.filter((cell) => typeof cell.command === 'string');
  for (const cell of commanded) counts.set(cellKey(cell), (counts.get(cellKey(cell)) || 0) + 1);
  for (const cell of commanded) if (counts.get(cellKey(cell)) > 1) cell.ambiguous = true;
  return cells;
}

/**
 * The join over one cold open's cells. `claim(body, receivedMs)` joins a parent PreToolUse body to its cell (once; a
 * repeat delivery returns the same cell) and decides the owner from the board's receipt clock against the link;
 * `joined(toolUseId)` is the cell a hook id was joined to, or null.
 */
function createCodexCellJoin(cells, linkedAtMs) {
  const list = Array.isArray(cells) ? cells : [];
  const byToolUseId = new Map();
  function claim(body, receivedMs) {
    const id = body && typeof body.tool_use_id === 'string' ? body.tool_use_id : '';
    if (!id) return null;
    if (byToolUseId.has(id)) return byToolUseId.get(id);
    let cell = list.find((c) => !c.toolUseId && c.execId && c.execId === id) || null;
    if (!cell) {
      const turn = typeof body.turn_id === 'string' ? body.turn_id.trim() : '';
      const input = body.tool_input && typeof body.tool_input === 'object' ? body.tool_input : null;
      const command = input && typeof input.command === 'string' ? input.command : null;
      // A cell whose item is known ran that item's command, not this hook's. A cell the rebuild already ended is not
      // running: one that failed before its command ran (a script error: no hook, no item) is never the cell of a
      // later retry's hook, whose own cell came after the cold open.
      if (turn && command !== null) {
        cell = list.find((c) => !c.toolUseId && !c.execId && !c.end && !c.ambiguous && c.turnId === turn
          && c.command === command) || null;
      }
    }
    if (!cell) return null;
    cell.toolUseId = id;
    cell.owner = Number.isFinite(linkedAtMs) && Number.isFinite(receivedMs) && receivedMs < linkedAtMs ? 'cell' : 'hook';
    byToolUseId.set(id, cell);
    return cell;
  }
  return {
    cells: list,
    claim,
    joined: (toolUseId) => byToolUseId.get(String(toolUseId || '')) || null,
  };
}

/**
 * The normalized rows of a joined cell's own hook, made the one served tool: a hook-served PreToolUse start replaces
 * the rebuilt start still in the ring (replaces_seq) and its PostToolUse end the rebuilt end; for a cell-served tool
 * the PreToolUse adds no start and the PostToolUse closes the cell under its rebuilt name, or adds nothing when the
 * rebuild already ended it. When the board kept its hook rows instead of the rebuild (codexCellRetainedRows), a
 * cell-served tool's hooks are its only rows: each comes in once, under the cell's name.
 */
function codexCellJoinedRows(cell, eventName, normalized) {
  const rows = Array.isArray(normalized) ? normalized : [];
  const kind = eventName === 'PreToolUse' ? 'tool_start' : eventName === 'PostToolUse' ? 'tool_end' : '';
  const at = kind ? rows.findIndex((event) => event && event.kind === kind && !event.agent_id) : -1;
  if (!cell || at < 0) return rows;
  const out = rows.slice();
  if (cell.owner === 'cell') {
    const served = kind === 'tool_start' ? cell.rebuildServed || cell.startServed : (cell.rebuildServed && cell.end) || cell.ended;
    if (served) {
      out.splice(at, 1);
      return out;
    }
    if (kind === 'tool_start') cell.startServed = true;
    else cell.ended = true;
    out[at] = { ...out[at], name: cell.name, ...(kind === 'tool_start' && cell.start.detail ? { detail: cell.start.detail } : {}) };
    return out;
  }
  const replaced = kind === 'tool_start' ? cell.startSeq : cell.endSeq;
  if (!Number.isInteger(replaced)) return rows;
  out[at] = { ...out[at], replaces_seq: replaced };
  if (kind === 'tool_start') cell.startSeq = null;
  else cell.endSeq = null;
  return out;
}

/**
 * A cold open whose rebuild the board did not take: it kept the rows it had already served from the hooks (the SSH
 * route, whose remote rollout read lands a poll or more after the link's first reads; lib/codex_remote_history_text.js).
 * The join still decides each joined command's name: the rows a cell-served tool's hooks already produced are replaced
 * under the cell's name (the same served tool as a cold open that took the rebuild), and every cell's later hook rows
 * follow codexCellJoinedRows with no rebuilt row in the ring. `served(toolUseId)` gives the rows that hook delivery
 * produced: { start, end }, each { seq, abs_ms, detail, ok } or null. Returns the replacement events to append.
 */
function codexCellRetainedRows(cells, served) {
  const out = [];
  for (const cell of Array.isArray(cells) ? cells : []) {
    cell.rebuildServed = false;
    cell.startSeq = null;
    cell.endSeq = null;
    if (cell.owner !== 'cell' || !cell.toolUseId) continue;
    const rows = served(cell.toolUseId) || {};
    if (rows.start && !cell.startServed) {
      out.push({ abs_ms: rows.start.abs_ms, kind: 'tool_start', name: cell.name, detail: cell.start.detail || rows.start.detail || '',
        replaces_seq: rows.start.seq });
      cell.startServed = true;
    }
    if (rows.end && !cell.ended) {
      out.push({ abs_ms: rows.end.abs_ms, kind: 'tool_end', name: cell.name, detail: rows.end.detail || '',
        ...(typeof rows.end.ok === 'boolean' ? { ok: rows.end.ok } : {}), replaces_seq: rows.end.seq });
      cell.ended = true;
    }
  }
  return out;
}

module.exports = { codexCellsFromHistory, createCodexCellJoin, codexCellJoinedRows, codexCellRetainedRows };
