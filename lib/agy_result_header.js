'use strict';

// The "Created At:" / "Completed At:" header of a completed AGY tool result, shared by every reader that parses it
// (the child-creation receipt, lib/antigravity_subagents.js; the transcript ask_question answer row,
// lib/live_agy_tail_adapter.js; the CLI to-do reader's edit_file result, lib/agy_cli_native_todo.js) so the readers
// cannot drift apart.
//
// Native shapes (live agy-cli captures; 2026-11-24 for 1.5.14):
//   - AGY 1.3.x and the app: one pair at the start of the content.
//   - AGY CLI 1.5.14: every completed result opens with the pair twice. On all 94 doubled rows of the six 1.5.14 child
//     captures the second pair repeats the first (63) or falls inside its span (31: same creation second, an earlier
//     completion second); none is wider, earlier, later or undated.
//   - A RUNNING result keeps one lone "Created At:" line (no pair); an ERROR result one pair.
//
// The rule: the content opens with one pair, or with two. With two, both are well-formed native times (RFC 3339:
// date, time, optional fraction, Z or an offset), each completion is at or after its creation, and the second pair
// repeats the first or falls inside its span (created2 >= created1 and completed2 <= completed1). Refused (null):
// no pair at the start, a lone or split line, a third header line right after the pairs, or a second pair that is
// undated, disagrees or lies outside the first. Such a header is not one step's own result: on a one-pair build a
// result that relays another step's result carries its own pair and then the quoted one's, and admitting it would read
// the quoted result (a child receipt, an answer) as this step's. With one pair the values are returned as written;
// each caller states what it requires of them (the receipt nothing more, as before; the answer row dated times).
const NATIVE_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/;
const HEADER_LINE = /^(?:Created|Completed) At:/;

function nativeTimeMs(text) {
  const value = String(text || '').trim();
  if (!NATIVE_TIME.test(value)) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : NaN;
}

/**
 * Pure: { pairs: [{ created, completed, created_ms, completed_ms }], length } for the content's leading header (length =
 * characters of the header lines, newline included), or null (see the rule above). created_ms / completed_ms are NaN
 * when a value of a single pair is not a native time.
 */
function agyResultHeader(content) {
  const text = typeof content === 'string' ? content : '';
  const lines = text.split('\n');
  const pairs = [];
  let length = 0;
  while (pairs.length < 2) {
    const created = /^Created At: (.+)$/.exec(lines[pairs.length * 2] || '');
    if (!created) break;
    const completed = /^Completed At: (.+)$/.exec(lines[pairs.length * 2 + 1] || '');
    if (!completed) return null; // a lone or split line
    pairs.push({ created: created[1], completed: completed[1], created_ms: nativeTimeMs(created[1]), completed_ms: nativeTimeMs(completed[1]) });
    length += lines[pairs.length * 2 - 2].length + lines[pairs.length * 2 - 1].length + 2;
  }
  if (!pairs.length || HEADER_LINE.test(lines[pairs.length * 2] || '')) return null;
  if (pairs.length === 2) {
    const [a, b] = pairs;
    if (![a.created_ms, a.completed_ms, b.created_ms, b.completed_ms].every(Number.isFinite)
      || a.completed_ms < a.created_ms || b.completed_ms < b.created_ms
      || b.created_ms < a.created_ms || b.completed_ms > a.completed_ms) return null;
  }
  return { pairs, length };
}

module.exports = { agyResultHeader, nativeTimeMs, NATIVE_TIME };
