/**
 * Normalize Claude / Cowork user-message blobs into plain prompt text for watch-list previews.
 */

// Exact SDK 2.1.296 VS Code browser preamble, measured as a separate leading text block.
// A changed, embedded, unclosed or wrapper-only value remains literal prompt text.
const { createHash } = require('node:crypto');
const BROWSER_PREAMBLES = [
  { chars: 4150, sha256: 'dfb3821adc9bfe59b1847bc47edddc3dd46ba5681cd9e39f0a20632ebdcca0bd', separator: '\n' },
  // The existing transcript trackers compact whitespace before invoking this cleaner.
  { chars: 4131, sha256: '089fee65af626ac720603ca325a3ae9de7356d018858d0ffbc394e6297ea4b8d', separator: ' ' },
];
function stripKnownClaudeBrowserPreamble(raw) {
  const text = String(raw || '');
  if (!text.startsWith('<browser_instruction>')) return text;
  for (const known of BROWSER_PREAMBLES) {
    if (text[known.chars] !== known.separator || !text.slice(known.chars + 1).trim()) continue;
    const prefix = text.slice(0, known.chars);
    if (createHash('sha256').update(prefix).digest('hex') === known.sha256) return text.slice(known.chars + 1);
  }
  return text;
}

function compactWhitespace(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

/**
 * Prefer explicit user_query wrapper; strip IDE/upload/command scaffolding tags.
 */
function cleanHumanPromptPreview(raw) {
  let t = stripKnownClaudeBrowserPreamble(raw);
  const userQuery = t.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/i);
  if (userQuery) {
    t = userQuery[1];
  }

  const stripRes = [
    /<ide_selection>[\s\S]*?<\/ide_selection>/gi,
    /<ide_opened_file>[\s\S]*?<\/ide_opened_file>/gi,
    /<uploaded_files>[\s\S]*?<\/uploaded_files>/gi,
    /<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi,
    /<command-name>[\s\S]*?<\/command-name>/gi,
    /<command-message>[\s\S]*?<\/command-message>/gi,
    /<command-args>[\s\S]*?<\/command-args>/gi,
    /<local-command-stdout>[\s\S]*?<\/local-command-stdout>/gi,
    // Harness-injected envelopes, never human text: `<system-reminder>` blocks are appended to
    // real prompts (drop them, keep the human words); a `<task-notification>` resume has no human
    // words at all. The trailing catch-all clears an unclosed envelope (truncated transcript blob).
    /<system-reminder>[\s\S]*?<\/system-reminder>/gi,
    /<task-notification>[\s\S]*?<\/task-notification>/gi,
    /<(?:system-reminder|task-notification)>[\s\S]*$/gi,
  ];

  let prev;
  do {
    prev = t;
    for (const re of stripRes) {
      t = t.replace(re, ' ');
    }
    t = compactWhitespace(t);
  } while (prev !== t);

  return t;
}

function firstWords(text, maxWords = 10) {
  const one = compactWhitespace(text);
  if (!one) return '';
  const words = one.split(' ');
  if (words.length <= maxWords) return one;
  return `${words.slice(0, maxWords).join(' ')}…`;
}

/** Clean then take at most maxWords words (for transcript-derived previews). */
function truncateCleanHumanPromptPreview(raw, maxWords = 10) {
  return firstWords(cleanHumanPromptPreview(raw), maxWords);
}

module.exports = {
  stripKnownClaudeBrowserPreamble,
  cleanHumanPromptPreview,
  compactWhitespace,
  firstWords,
  truncateCleanHumanPromptPreview,
};
