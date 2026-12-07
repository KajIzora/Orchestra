'use strict';
// The one rule for a native title served as a task header, shared by every native title follower (agy-cli in
// lib/agy_cli_title.js, the Antigravity app and plug-in in lib/agy_plugin_title.js, Claude in lib/claude_native_title.js,
// Codex in lib/codex_native_title.js). A served title is one ordinary line: none of the C0 or C1 control characters
// (U+0000-U+001F, U+007F-U+009F: a newline, a tab, NUL, DEL, an escape sequence), no replacement character (bytes that
// were not text), and at most TITLE_MAX UTF-16 code units once trimmed. A title that breaks the rule is refused whole,
// never stripped or cut: a refused title is no title, and the header keeps what it had.
const UNSERVABLE_TITLE_RE = /[\u0000-\u001f\u007f-\u009f�]/u;
const TITLE_MAX = 500;

/** The trimmed title when it may be served as a header, else ''. */
function servableTitle(value) {
  const title = typeof value === 'string' ? value.trim() : '';
  return title && !UNSERVABLE_TITLE_RE.test(title) && title.length <= TITLE_MAX ? title : '';
}

module.exports = { UNSERVABLE_TITLE_RE, TITLE_MAX, servableTitle };
