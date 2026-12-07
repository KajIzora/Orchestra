(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.AutoTodoText = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // A line that asks for an Auto TODO: a BARE unchecked box, optionally indented, with nothing
  // after it but whitespace (saving trims a trailing `[ ] ` to `[ ]`). A line holding the user's
  // own words never qualifies, so a phrase never replaces them.
  const TODO_LINE_RE = /^(\s*)\[ \]\s*$/;

  // The line holding character `offset` of `value`: its index, character range and text.
  function lineAt(value, offset) {
    const text = String(value == null ? '' : value);
    const at = Math.max(0, Math.min(Number.isInteger(offset) ? offset : 0, text.length));
    const start = at === 0 ? 0 : text.lastIndexOf('\n', at - 1) + 1;
    const newline = text.indexOf('\n', at);
    const end = newline === -1 ? text.length : newline;
    const index = start === 0 ? 0 : text.slice(0, start).split('\n').length - 1;
    return { index, start, end, text: text.slice(start, end) };
  }

  // The right-clicked bare `[ ]` line at `offset`, or null. The whole text is kept as `snapshot`:
  // it is the proof that a later fill lands on this same line. `leadingBlankLines` is how far the
  // line index moves when the editor's save trims blank lines from the top.
  function autoTodoTarget(value, offset) {
    const line = lineAt(value, offset);
    if (!TODO_LINE_RE.test(line.text)) return null;
    const lines = String(value).split('\n');
    let leadingBlankLines = 0;
    while (leadingBlankLines < line.index && !lines[leadingBlankLines].trim()) leadingBlankLines += 1;
    return { lineIndex: line.index, lineText: line.text, leadingBlankLines, snapshot: String(value) };
  }

  // Fill the target line with `[ ] <phrase>` at its own indentation. Position and content alone
  // cannot tell a deleted line from an identical neighbour that moved into its place, so the
  // text must be exactly the snapshot (or, for `committed`, the snapshot as the editor saves it:
  // trimmed at both ends). Any other change is refused, never guessed at.
  function planAutoTodo(current, target, phrase, { committed = false } = {}) {
    const snapshot = String(target?.snapshot ?? '');
    const value = String(current == null ? '' : current);
    if (value !== (committed ? snapshot.trim() : snapshot)) return { ok: false, reason: 'text-changed' };
    const lineIndex = committed ? target.lineIndex - target.leadingBlankLines : target.lineIndex;
    const lines = value.split('\n');
    const match = Number.isInteger(lineIndex) && lineIndex >= 0 ? TODO_LINE_RE.exec(lines[lineIndex] ?? '') : null;
    if (!match || !String(phrase || '').trim()) return { ok: false, reason: 'line-changed' };
    const replacement = `${match[1]}[ ] ${String(phrase).trim()}`;
    let start = 0;
    for (let i = 0; i < lineIndex; i += 1) start += lines[i].length + 1;
    const end = start + lines[lineIndex].length;
    lines[lineIndex] = replacement;
    return { ok: true, start, end, replacement, value: lines.join('\n') };
  }

  // Where a caret or selection edge lands after [start, end) became `length` characters long.
  function shiftOffset(offset, start, end, length) {
    if (offset <= start) return offset;
    if (offset >= end) return offset + length - (end - start);
    return start + length;
  }

  return { TODO_LINE_RE, lineAt, autoTodoTarget, planAutoTodo, shiftOffset };
});
