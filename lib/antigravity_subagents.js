// Shared discovery of an agy (Antigravity) parent's sub-agents.
//
// When an agy agent delegates, its transcript records a child-creation receipt whose `content`
// lists the spawned sub-agents — each with its own `conversationId` and `logAbsoluteUri`
// (file:// path to the child's transcript.jsonl). Sub-agents get sibling `brain/<conversationId>`
// dirs, so this is the only authoritative parent->child link (a parent only ever lists ITS own
// children, which makes it correct even when other agents run concurrently in the same workspace).
// Older Antigravity versions typed this receipt INVOKE_SUBAGENT. Antigravity 2.3.1 types the same
// model-owned, completed receipt GENERIC, with a fixed creation envelope; accept that exact envelope
// rather than treating arbitrary GENERIC prose containing IDs as a parent/child declaration.
// AGY CLI 1.3.4 words that envelope in the singular when it creates exactly one sub-agent ("Created the
// following subagent:" ... "The subagent will send you a message when it has completed its task or
// requires guidance. There is no need to poll for its response."; live agy-cli sub-agent-question-01,
// 2026-10-20). The singular form is accepted only as a declaration of exactly one child.
// AGY CLI 1.5.14 (live agy-cli child captures, 2026-11-24) opens EVERY completed tool result, this receipt included, with
// the "Created At:" / "Completed At:" line pair twice (a RUNNING result keeps one "Created At:" line, an ERROR result
// one pair). The envelope therefore opens with the result header of lib/agy_result_header.js, shared with the answer-row
// reader: one pair (1.3.x, the app; its values as written), or two dated pairs whose second repeats the first or falls
// inside its span. Three pairs, a lone or split line, anything between the pairs, and a second pair that is undated,
// disagrees or lies outside the first are refused: a result that relays another step's result (its own pair, then the
// quoted receipt's) is not this step's own creation receipt, and admitting it could hand a child to a parent that never
// created it (a lane and a Working hold for another tree).
//
// Used by both the offline recording/timeline tooling (scripts/tail_to_signal_recording.js) and
// the live/replay cascade-completion logic (lib/gemini_poller_deps.js via server.js / signal_replay)
// — same parser, same result, for agy-cli and agy-app (identical transcript shape).

function uriToPath(uri) {
  return String(uri || '').replace(/^file:\/\//, '');
}

const { agyResultHeader } = require('./agy_result_header');
// The sentence that follows the result header (see above); the header's first pair is the step's own.
const GENERIC_CHILD_RECEIPT_FORMS = Object.freeze([
  Object.freeze({
    prefix: /^Created the following subagents:\n/u,
    suffix: /\nThe subagents will send you a message when they have completed their task or require guidance\. There is no need to poll for their responses\.$/u,
    single: false,
  }),
  Object.freeze({
    prefix: /^Created the following subagent:\n/u,
    suffix: /\nThe subagent will send you a message when it has completed its task or requires guidance\. There is no need to poll for its response\.$/u,
    single: true,
  }),
]);
const CONVERSATION_ID_RE = /^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/u;

/** The receipt form (plural, or the AGY CLI 1.3.4 singular; one or two header pairs) whose whole envelope `content` carries, or null. */
function currentGenericChildReceiptForm(entry, content) {
  if (entry?.type !== 'GENERIC' || entry?.source !== 'MODEL' || entry?.status !== 'DONE') return null;
  const header = agyResultHeader(content);
  if (!header) return null;
  const rest = content.slice(header.length);
  const form = GENERIC_CHILD_RECEIPT_FORMS.find(f => f.prefix.test(rest) && f.suffix.test(rest));
  return form ? { ...form, header } : null;
}

function genericReceiptChildren(content, form) {
  const ids = [...content.matchAll(/"conversationId"\s*:\s*"([0-9a-fA-F-]{36})"/gu)]
    .map((match) => match[1]);
  const uris = [...content.matchAll(/"logAbsoluteUri"\s*:\s*"([^"]+)"/gu)]
    .map((match) => uriToPath(match[1]));
  if (!ids.length || ids.length !== uris.length) return [];
  const children = ids.map((conversationId, index) => ({
    conversationId,
    transcriptPath: uris[index],
  }));
  // The receipt is one atomic declaration. A mismatched ID/path pair makes the whole row
  // untrustworthy; never retain the well-formed subset and accidentally widen ownership.
  if (children.some(({ conversationId, transcriptPath }) =>
    !CONVERSATION_ID_RE.test(conversationId)
    || !String(transcriptPath).replace(/\\/g, '/').endsWith(
      `/brain/${conversationId}/.system_generated/logs/transcript.jsonl`,
    ))) {
    return [];
  }
  // The singular envelope declares exactly one child; any other count is not that receipt.
  if (form && form.single && children.length !== 1) return [];
  return children;
}

/**
 * Pure: the per-child declarations of one current GENERIC creation receipt (the whole plural envelope, or the AGY CLI
 * 1.3.4 singular one for exactly one child), each read from its OWN object: [{ conversationId, transcriptPath,
 * workspaceUris, createdAt, completedAt }] (the last two are the receipt's own header times), or null when the row is
 * not that receipt or any object is not a whole declaration. The receipt body is one pretty-printed JSON object per
 * child, each opening a line ("}\n{"). genericReceiptChildren pairs ids and log paths by position across two regexes
 * and drops the workspace; a value that must stay with ITS child (lib/agy_child_own_metadata.js, the child's folder)
 * comes from here, and only when the declared children are exactly the ones genericReceiptChildren admits from the
 * same row (same ids, paths and order). Older INVOKE_SUBAGENT receipts are not read here.
 */
function genericChildReceiptDeclarations(entry) {
  const content = typeof entry?.content === 'string' ? entry.content : '';
  const form = currentGenericChildReceiptForm(entry, content);
  // The FIRST header pair: the step's own times (on 1.5.14 the second pair repeats or narrows them).
  const head = form ? form.header.pairs[0] : null;
  if (!head) return null;
  const body = content.slice(form.header.length).replace(form.prefix, '').replace(form.suffix, '');
  const declarations = [];
  for (const part of body.split(/\n(?=\{\n)/u)) {
    let object;
    try { object = JSON.parse(part); } catch { return null; }
    if (!object || typeof object !== 'object' || Array.isArray(object)
      || typeof object.conversationId !== 'string' || !CONVERSATION_ID_RE.test(object.conversationId)
      || typeof object.logAbsoluteUri !== 'string' || !object.logAbsoluteUri.startsWith('file://')
      || !Array.isArray(object.workspaceUris) || !object.workspaceUris.every((uri) => typeof uri === 'string')) return null;
    declarations.push({ conversationId: object.conversationId, transcriptPath: uriToPath(object.logAbsoluteUri),
      workspaceUris: object.workspaceUris.slice(), createdAt: head.created, completedAt: head.completed });
  }
  const admitted = genericReceiptChildren(content, form);
  if (!declarations.length || admitted.length !== declarations.length
    || new Set(declarations.map((d) => d.conversationId)).size !== declarations.length
    || declarations.some((d, i) => d.conversationId !== admitted[i].conversationId
      || d.transcriptPath !== admitted[i].transcriptPath)) return null;
  return declarations;
}

/**
 * Pull child {conversationId, transcriptPath} from a parent's authoritative child receipts.
 * @param {Array<string|object>} rawLines transcript jsonl lines (strings) or already-parsed entries
 * @returns {Array<{conversationId:string, transcriptPath:string}>}
 */
function subagentChildrenFromTranscriptLines(rawLines, { includeCreatedAt = false } = {}) {
  const children = [];
  const seen = new Set();
  for (const raw of rawLines || []) {
    let entry;
    try {
      entry = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      continue;
    }
    if (!entry) continue;
    const content = typeof entry.content === 'string' ? entry.content : JSON.stringify(entry.content || '');
    let rows = [];
    if (entry.type === 'INVOKE_SUBAGENT') {
      const ids = [...content.matchAll(/"conversationId"\s*:\s*"([0-9a-fA-F-]{36})"/gu)]
        .map((match) => match[1]);
      const uris = [...content.matchAll(/"logAbsoluteUri"\s*:\s*"([^"]+)"/gu)]
        .map((match) => uriToPath(match[1]));
      rows = ids.map((conversationId, index) => ({
        conversationId,
        transcriptPath: uris[index] || '',
      }));
    } else {
      const form = currentGenericChildReceiptForm(entry, content);
      if (form) rows = genericReceiptChildren(content, form);
    }
    for (const child of rows) {
      const key = `${child.conversationId}\u0000${child.transcriptPath}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (includeCreatedAt) child.createdAt = agyResultHeader(content)?.pairs[0]?.created || entry.timestamp || '';
      children.push(child);
    }
  }
  return children;
}

/**
 * Parse a parent's full transcript text (jsonl) for its direct sub-agent children.
 * @param {string} transcriptText raw transcript.jsonl contents
 * @returns {Array<{conversationId:string, transcriptPath:string}>}
 */
function parseSubAgentChildren(transcriptText, options) {
  const lines = String(transcriptText || '')
    .split(/\r?\n/)
    .filter((l) => l.trim());
  return subagentChildrenFromTranscriptLines(lines, options);
}

module.exports = {
  uriToPath,
  subagentChildrenFromTranscriptLines,
  parseSubAgentChildren,
  genericChildReceiptDeclarations,
};
