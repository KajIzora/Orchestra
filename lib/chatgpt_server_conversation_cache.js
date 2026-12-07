'use strict';

// ChatGPT server conversations (desktop Chat and Work "In the cloud"): the turn-end reader of the app's
// own HTTP disk cache. ChatGPT.app (bundle com.openai.codex, 26.1016) keeps its Chromium cache at
// ~/Library/Caches/Codex/Default/Cache/Cache_Data, and each server conversation's
// `GET backend-api/conversations/<id>?num_turns=10&include_has_versions=true` response is ONE simple-cache
// entry whose file name is computed from that URL alone (discovery 2026-10-23, server-conversation-fields.md):
// `<hex of the little-endian u64 of SHA-1(key)[0:8]>_0`, key `1/0/_dk_https://chatgpt.com https://chatgpt.com <url>`.
// The entry is overwritten by every refetch. Its body (brotli JSON) holds the conversation's last ten turns:
// messages[] in order, each with author.role, content (text parts, thoughts, reasoning_recap, code), recipient
// (a tool call when not 'all'), end_turn, create/update times (server seconds) and metadata (model_slug,
// thinking_effort, turn_exchange_id, reasoning_title, is_thinking_preamble_message, aggregate_result).
//
// Delivery is TURN-END ONLY. The app writes the entry when it refetches the conversation: Work cloud about 4 s
// after every turn end (its explicit_update refetch); Chat only when something triggers a refetch (a Stop, a
// scheduled-task push, opening the conversation), so a Chat copy can be stale or arrive long after Done (a follow-up's
// values: the known limit of 2026-11-29, which with the Settings tab's ChatGPT box ticked the tracker closes by reading the
// conversation from chatgpt.com when its saved copy predates the turn that ended, lib/chatgpt_conversation_live.js; that
// read decodes through conversationFromMessages below and is selected by the same rules). No mid-turn write was observed,
// and nothing here claims mid-turn values.
// The read is triggered by the tracker's own terminal evaluation (lib/chatgpt_server_conversation_tracker.js
// refreshTurnEnd: the settled catalog row or the app's explicit refetch completed the turn), never by a refetch LOG
// line, and repeats (rate-limited, stat-only while unchanged) until values for that turn are admitted. 26.1016.62342
// (21477, live 2026-10-24) logs no chatgpt_conversation_refetch_* line at all, yet still writes the entry at turn end
// for a conversation on screen (GF-CH13 B, GF-CH14 A and B: 0.4-0.7 s before the settled row, Date header within
// 1.5 s of it) and, for one off screen, only when it is opened (GF-CH13 A: 57 s after the row, served then).
//
// Attribution (the only file read is the bound conversation's own entry; no directory listing, no other key):
//  - the entry's stored key must equal the key computed from the bound id, and the decoded body's
//    conversation_id must equal the bound id (anything else is refused: no value, never a wrong one);
//  - selectTurnEnd binds a decoded body to the reader's CURRENT turn only once that turn is terminal (Done or
//    Cancelled) or waits on a card (Needs input, anchored at the card's own refetch instead of a completion): the
//    entry must have been fetched at or after the turn's completion (HTTP Date header, else the
//    file time), and the turn is the last user message (or a card's answer opening its continuation) created after
//    the previous turn's completion (baseline) and no earlier than START_SKEW_MS before the reader's own turn start
//    (route line, resume-token iat, prepared line, or a re-arm's completion witness), whose turn (same
//    turn_exchange_id, or that exchange as working_turn_id) ends no earlier than END_EARLY_MS before that start and no
//    later than END_SKEW_MS after the completion. A Done turn also needs its final assistant text (end_turn). A body
//    without that turn — a stale Chat copy, a mid-turn fetch, a previous turn — serves nothing for this turn.
//  - re-stamped update times (26.1120.50957, live r2-chat-can-03 and r2-chat-can-06, 2026-11-29): when the server tears
//    down the tool call a Stop interrupted, it moves update times in the conversation to that teardown, among them the
//    final reply of a follow-up that had already finished (r2-chat-can-06: the reply was created 1.6 s before the
//    follow-up's own row and is stamped 25.3 s after it, 0.2 s before the stopped turn's late row; r2-chat-can-03:
//    25.0 s and 0.2 s). The copy the app reloads later therefore ends that turn past its completion, and it was refused
//    (turn_outside_completion) until an Orchestra restart restored the late row's time as the completion. So when the
//    core gave a later row to the same Done (turnEndBinding `late_row_ms`: the row time that Done consumed, the one a
//    restart restores), the turn may end up to END_SKEW_MS after that row, provided everything it states was created by
//    the completion: its final text, notes, tool rows, card, answer and child records each carry a create time no later
//    than END_SKEW_MS after it. What the end bound prevents stays prevented: a reply, note or tool row written after
//    the turn's completion (a later server-side reply under the same prompt, or a turn still running past an early
//    Done) is never shown as the completed turn's. The prompt is still chosen by the completion alone.
//  - a scheduled task's wake turn (below) is selected only for a turn the core re-armed from the log or the catalog
//    (turnEndBinding `rearm`: a server-side turn whose start no send witnessed), never for a turn a send started.
//
// Scheduled-task wake turns (26.1016.62342, the campaign's own test conversations GF-NS1 Chat 2026-10-24 15:13:43Z and
// GF-NS2 Work cloud 20:31:08Z): the wake writes NO user message. Its turn is one assistant final text (recipient all,
// end_turn true, update_time null) under a new turn_exchange_id (working_turn_id the same) whose metadata states the
// automation that produced it: automation_id (= async_source), automation_title and, on Work cloud, a
// notification_trigger_checkpoint (source automations). The app shows that reply under the previous turn with no prompt
// row. Such a message opens a turn of its own (wakeOpener: an assistant message stating an automation_id under an
// exchange other than the current turn's), with an empty prompt and `wake: true`; the messages of its exchange are its
// own. Before this rule the reply belonged to no turn and the served wake turn was Done with no rows (GF-NS2).
//
// Robustness: bounded entry size (MAX_ENTRY_BYTES) and decoded size (MAX_BODY_BYTES); the simple-cache framing
// (header magic/version, key, stream-1 EOF record with its CRC-32, stream-0 headers with HTTP 200 and the
// content encoding, optional key SHA-256, stream-0 EOF record) is checked before the body is decoded; any
// failure is a status with no conversation. All reads are asynchronous and never on the lifecycle path.
// A read that hits the entry while the app rewrites it fails its CRC (conversation_cache_malformed): the next
// read of that id is allowed after RETRY_MS once, instead of the MIN_REFRESH_MS rate limit (GF-CH18, 2026-10-24:
// a torn first read held a card decision 6.7-9.7 s); a caller whose decision waits on a fresher read passes its own
// shorter interval (lib/chatgpt_server_conversation_tracker.js).
//
// Question cards, child activity and answers (structure measured on ChatGPT.app 26.1016.61520 entries of the
// campaign's own test conversations GF-WC2, GF-CH6 and WC-ULTRA-4K8, 2026-10-22/23; nothing else is read):
//  - Work cloud request_user_input card: a tool message (author.name request_user_input, recipient assistant,
//    end_turn true, content "[client_defined_widget]") whose metadata.codex_request_user_input states
//    { request_id, turn_id, item_id, question_ids[], status, is_blocking, snooze_target, resolution_* } (status
//    'pending' at card time, 'resolving' with resolution_source 'user' after the answer) and whose
//    metadata.content_references[] holds the widget { type client_defined_widget, category ask_user_input_v2,
//    data: { questions: [{ question, options[] (strings), type single_select, free_text_placeholder }],
//    codex_request_user_input: { status, is_blocking, expires_at (epoch s), … } } } — the card the app renders.
//    The card carries a new turn_exchange_id (its working_turn_id is the user message's), and the answer is a later
//    tool message with metadata.codex_request_user_input_response { request_id, answers: { <qid>: { answers[] } } }
//    that opens the continuation (the app sends it as a Work-tab turn, GF-WC2 22:51:38).
//  - Chat question widget: the final assistant text (end_turn true) is DIL widget markup (<box>, <radio-group>,
//    <radio value=…>label</radio>, <button …>) with metadata.model_dil_v2 { code, constants, fallbackMarkdown, … };
//    constants lists every literal string the widget renders. Only a widget whose question and option labels are
//    plain literals listed in constants is read (widgetQuestions; a card through cardOf); the compiled code is never run.
//    26.1016.62342 also renders a choice as sibling buttons (GF-CH20, 2026-10-24): the question a plain text line before
//    a <box> of <button … onClick={() => GenUI.issueNewTurn("<turn text>")}>label</button> elements, one click sending one
//    fixed turn (fallbackMarkdown `[label]` lines). The onClick is only matched as text; its turn text is never served.
//    A radio group may also follow its question with a `{@body …}` state declaration before its container (GF-CH22,
//    2026-10-24: question line, `{@body const [choice,setChoice] = DIL.useState("")}`, <box> of <radio-group> and a
//    Submit button sending the state); the declaration renders nothing and is skipped (lineBefore).
//  - Work cloud sub-agents: hidden assistant messages to recipient SubAgentActivityThreadItem.<kind> with
//    metadata.codex_sub_agent_activity { agentPath, agentThreadId, id, kind } are child activity, never a tool call of the
//    parent. started and completed (one of each per child) make the child's lane; every other kind is skipped. 26.1016.62342
//    also writes `interacted` (GF-WC16, 2026-10-24: one record between delta's started and completed, shown natively only
//    as the child row "Delta updated"; before this rule it was served as a parent tool_start that never ended). What the
//    interaction was is not established (no reply follows it, and the native row names no content), so it serves nothing
//    rather than a guessed child note.
//    CollabAgentToolCallThreadItem.<tool> messages are the parent's own collaboration tool calls; their
//    metadata.codex_collab_agent_tool_call.status states the result.
//
// Work-cloud sub-agent final responses (26.1016.62342, GF-WC13 Subagents-panel probe 2026-10-24 20:17-20:19Z, the campaign's
// own test conversation). The parent entry holds no child text. Opening a child in the app's "Subagents" panel (its detail
// shows exactly Status and Final response) makes the app GET and cache
//   https://chatgpt.com/backend-api/flora/subagent/thread/turns?conversationId=<conversation>&threadId=<agentThreadId>&limit=1
// as one more simple-cache entry (same framing and file-name rule, br JSON): { data: [{ id, rootTurnId, status ('completed'),
// startedAt, completedAt (epoch s), durationMs, error (null), itemsView ('summary'), items: [{ id, type 'agentMessage',
// phase 'final_answer', text }] }], nextCursor, backwardsCursor }. threadId is that child's agentThreadId in the parent
// entry's activity records. The entry exists only after the owner opened that child's detail (beta 20:17:26Z, alpha
// 20:18:49Z, 2-3 minutes after the turn); without it nothing is read or inferred. Measured: startedAt/completedAt are whole
// seconds 0.3-1.1 s before the parent's started/completed records; durationMs (3440, 3700) lies inside that whole-second
// interval. Attribution (subagentTurnsCacheFile, decodeSubagentTurnsEntry, selectChildFinal; no other file is opened):
//  - only the file of a child that the bound conversation's served turn names, for that conversation id, with the URL
//    exactly as the app requests it (limit=1: any other limit is another key and never opened); the stored key must equal
//    it; HTTP 200 with a Date header; bounded entry and body; the framing and CRCs above;
//  - at most one turn (limit=1); a malformed present field refuses the entry;
//  - a final response only from a completed turn with no error: its last agentMessage item of phase final_answer (clipped
//    to MAX_TEXT_CHARS), for a child the parent entry states completed, whose turn ran within the parent turn (started no
//    earlier than CHILD_SKEW_MS before the child's started record, completed no later than CHILD_SKEW_MS after the parent
//    turn's last message), from an entry fetched no earlier than FRESH_SKEW_MS before that completion; observed at the
//    entry's Date. durationMs rides along only when it agrees with the turn's own startedAt/completedAt within
//    DURATION_SKEW_MS. Any other status, an error, no final_answer item or any doubt: no final response.
// The reader's refreshChild reads one such file with the same throttle as the conversation entry (MIN_REFRESH_MS per child,
// stat-only while unchanged, one quick re-read after a torn read); the tracker asks only for a completed child of the bound
// conversation's served turn whose final response is not admitted yet (lib/chatgpt_server_conversation_tracker.js).

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const DEFAULT_DIR = path.join(os.homedir(), 'Library', 'Caches', 'Codex', 'Default', 'Cache', 'Cache_Data');
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INITIAL_MAGIC = 0xfcfb6d1ba7725c30n;
const FINAL_MAGIC = 0xf4fa6f45970d41d8n;
const ENTRY_VERSION = 5;
const HEADER_BYTES = 24;
const EOF_BYTES = 24;
const KEY_SHA_BYTES = 32;
const FLAG_HAS_CRC32 = 1;
const FLAG_HAS_KEY_SHA256 = 2;
const MAX_KEY_BYTES = 2048;
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_TURNS = 10;
const MAX_MESSAGES = 2000;
const MAX_PROMPT_CHARS = 4000;
const MAX_TEXT_CHARS = 8000;
const MAX_DETAIL_CHARS = 200;
const MAX_NOTES = 32;
const MAX_TOOLS = 64;
// The reader's turn start can trail the send (a first-turn route line lagged ~9 s, CH-A) or be a re-arm's
// completion witness; the user message may precede it by this much.
const START_SKEW_MS = 60000;
// The turn's own messages end before its completion witness (Work cloud: the refetch ~4 s after the final
// message); this much server/local clock skew past the completion is tolerated.
const END_SKEW_MS = 5000;
// A re-armed turn's start IS its completion witness (log/catalog), which can trail the final message.
const END_EARLY_MS = 10000;
// The entry's Date header has one-second resolution and the completion may be a local log time.
const FRESH_SKEW_MS = 3000;
const MIN_REFRESH_MS = 5000;
// One quicker re-read after a torn (CRC-failed) read.
const RETRY_MS = 1000;
const MAX_ENTRIES = 64;
// A Needs input turn's content up to its card is selected at the card (header of selectTurnEnd).
const SELECTABLE = new Set(['done', 'cancelled', 'needs_input']);
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const EFFORT = /^[a-z][a-z0-9_-]{0,31}$/;
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
// Question cards (header): the same bounds as the live feed's question rows (lib/live_turn_normalizer.js CAPS).
const MAX_QUESTIONS = 12;
const MAX_OPTIONS = 12;
const MAX_QUESTION_CHARS = 300;
const MAX_OPTION_CHARS = 120;
const MAX_ANSWERS = 12;
const MAX_ANSWER_CHARS = 200;
// Widget markup nesting (elements, and braces inside one attribute expression) the scanner follows; deeper is refused.
const MAX_MARKUP_DEPTH = 32;
const MAX_CHILDREN = 16;
const QUESTION_TOOL = 'request_user_input';
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const QUESTION_ID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,63}$/;
const STATUS_TOKEN = /^[a-z][a-z_]{0,31}$/;
// A sub-agent's own turn status (flora subagent turns): camelCase too (a running turn is 'inProgress', runner 3 2026-11-29).
const CHILD_STATUS_TOKEN = /^[a-z][A-Za-z_]{0,31}$/;
const CHILD_ACTIVITY = new Set(['SubAgentActivityThreadItem.started', 'SubAgentActivityThreadItem.completed']);
// Every sub-agent activity record, whatever its kind (header): child activity, never a parent tool.
const SUB_AGENT_ACTIVITY = /^SubAgentActivityThreadItem\.[A-Za-z0-9_]{1,40}$/;
const COLLAB_CALL = /^CollabAgentToolCallThreadItem\.[A-Za-z0-9_]{1,40}$/;
const AGENT_THREAD = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AGENT_PATH = /^\/[A-Za-z0-9_./-]{1,119}$/;
// A scheduled task's id as a wake reply states it (header; 32 hex digits in GF-NS1 and GF-NS2).
const AUTOMATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
// The core's reasons for a turn it re-armed (a server-side turn: no send witnessed its start), which alone may select a wake.
const REARM_REASONS = new Set(['log_rearm', 'catalog_rearm']);
// Sub-agent final responses (header): the app's cached flora subagent turns entry of one child.
const SUBAGENT_TURNS_URL = 'https://chatgpt.com/backend-api/flora/subagent/thread/turns';
const MAX_CHILD_ENTRY_BYTES = 1024 * 1024;
const MAX_CHILD_BODY_BYTES = 4 * 1024 * 1024;
const MAX_CHILD_ITEMS = 256;
const MAX_CHILD_ENTRIES = 256;
const CHILD_TURN_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
// The child turn's whole-second startedAt/completedAt against the parent entry's activity records (measured 0.3-1.1 s).
const CHILD_SKEW_MS = 5000;
// durationMs against completedAt - startedAt (both whole seconds: within 1 s either way) plus rounding.
const DURATION_SKEW_MS = 2000;

const cacheKeyOf = url => `1/0/_dk_https://chatgpt.com https://chatgpt.com ${url}`;
const cacheFileOf = key => `${crypto.createHash('sha1').update(key).digest().readBigUInt64LE(0).toString(16).padStart(16, '0')}_0`;

const conversationCacheKey = id =>
  cacheKeyOf(`https://chatgpt.com/backend-api/conversations/${id}?num_turns=10&include_has_versions=true`);

/** The entry's file name for one conversation id (the only file this reader opens for it). */
function conversationCacheFile(id) {
  return cacheFileOf(conversationCacheKey(id));
}

/** One child's flora subagent turns key, exactly as the app requests it (header: limit=1). */
const subagentTurnsCacheKey = (id, threadId) => cacheKeyOf(`${SUBAGENT_TURNS_URL}?conversationId=${id}&threadId=${threadId}&limit=1`);

/** The file name of one child's turns entry (the only file read for that child of that conversation). */
function subagentTurnsCacheFile(id, threadId) {
  return cacheFileOf(subagentTurnsCacheKey(id, threadId));
}

const fail = error => ({ ok: false, error });

/**
 * One simple-cache entry file (`<hash>_0`): its key, response headers (stream 0) and body (stream 1).
 * Layout: header{magic u64, version u32, key_length u32, key_hash u32, pad} key stream1 EOF1 stream0
 * [key SHA-256] EOF0, each EOF{magic u64, flags u32, crc32 u32, stream_size u32, pad}; stream 1's size is
 * what lies between the key and EOF1 (EOF1's own size field is 0).
 * `anyKey: true` skips only the key match, for a caller that never reads or keeps the key (the build fingerprint's
 * http-cache format, lib/build_fingerprint.js); every other check stays.
 */
function parseSimpleCacheEntry(buffer, expectedKey, { anyKey = false } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < HEADER_BYTES + 2 * EOF_BYTES || buffer.length > MAX_ENTRY_BYTES) {
    return fail('conversation_cache_malformed');
  }
  if (buffer.readBigUInt64LE(0) !== INITIAL_MAGIC || buffer.readUInt32LE(8) !== ENTRY_VERSION) return fail('conversation_cache_malformed');
  const keyLength = buffer.readUInt32LE(12);
  if (!keyLength || keyLength > MAX_KEY_BYTES || HEADER_BYTES + keyLength > buffer.length) return fail('conversation_cache_malformed');
  const key = buffer.subarray(HEADER_BYTES, HEADER_BYTES + keyLength).toString('latin1');
  if (anyKey !== true && key !== expectedKey) return fail('conversation_cache_foreign');
  const eof0 = buffer.length - EOF_BYTES;
  if (buffer.readBigUInt64LE(eof0) !== FINAL_MAGIC) return fail('conversation_cache_malformed');
  const flags0 = buffer.readUInt32LE(eof0 + 8);
  const size0 = buffer.readUInt32LE(eof0 + 16);
  const stream0 = eof0 - ((flags0 & FLAG_HAS_KEY_SHA256) ? KEY_SHA_BYTES : 0) - size0;
  const eof1 = stream0 - EOF_BYTES;
  if (!size0 || size0 > MAX_HEADER_BYTES || eof1 < HEADER_BYTES + keyLength) return fail('conversation_cache_malformed');
  if (buffer.readBigUInt64LE(eof1) !== FINAL_MAGIC) return fail('conversation_cache_malformed');
  const headers = buffer.subarray(stream0, stream0 + size0);
  const body = buffer.subarray(HEADER_BYTES + keyLength, eof1);
  // A torn read (the app rewriting the entry) fails its CRC.
  if ((flags0 & FLAG_HAS_CRC32) && zlib.crc32(headers) !== buffer.readUInt32LE(eof0 + 12)) return fail('conversation_cache_malformed');
  const flags1 = buffer.readUInt32LE(eof1 + 8);
  if ((flags1 & FLAG_HAS_CRC32) && zlib.crc32(body) !== buffer.readUInt32LE(eof1 + 12)) return fail('conversation_cache_malformed');
  // The pickled response info carries the raw headers, NUL-separated after the status line.
  const raw = headers.toString('latin1');
  const status = /HTTP\/\d(?:\.\d)? (\d{3})/.exec(raw)?.[1];
  const header = name => new RegExp(`\\0${name}:[ \\t]*([^\\0]*)`, 'i').exec(raw)?.[1]?.trim() || '';
  const date = Date.parse(header('date'));
  return { ok: true, key, status: Number(status) || 0, encoding: header('content-encoding').toLowerCase(),
    date_ms: Number.isFinite(date) ? date : 0, body };
}

function decodeBody(entry, maxBytes = MAX_BODY_BYTES) {
  const limit = { maxOutputLength: maxBytes };
  if (entry.encoding === 'br') return zlib.brotliDecompressSync(entry.body, limit);
  if (entry.encoding === 'gzip') return zlib.gunzipSync(entry.body, limit);
  if (!entry.encoding || entry.encoding === 'identity') {
    if (entry.body.length > maxBytes) throw new Error('oversized body');
    return entry.body;
  }
  throw new Error('unsupported encoding');
}

const ms = seconds => (Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0);
const clip = (text, max) => (text.length > max ? text.slice(0, max) : text);
const str = value => (typeof value === 'string' ? value : '');
const parts = content => (Array.isArray(content?.parts) ? content.parts.filter(part => typeof part === 'string').join('\n') : '');

// A container command (`{"cmd":["bash","-lc","…"]}` or plain text) as one short line; other tools' inputs
// (their arguments can hold the user's text) are not summarized.
function commandSummary(recipient, text) {
  if (!/\.exec$/.test(recipient) || typeof text !== 'string' || !text.trim()) return '';
  let command = text;
  try {
    const parsed = JSON.parse(text);
    const cmd = Array.isArray(parsed?.cmd) ? parsed.cmd.filter(item => typeof item === 'string') : null;
    if (cmd?.length) command = cmd.length >= 3 && /^-l?c$/.test(cmd[cmd.length - 2]) ? cmd.at(-1) : cmd.join(' ');
    else if (typeof parsed?.command === 'string') command = parsed.command;
  } catch { /* plain text */ }
  return clip(command.replace(/\s+/g, ' ').trim(), MAX_DETAIL_CHARS);
}

function toolStatus(reply) {
  if (!reply) return 'pending';
  const aggregate = str(reply.metadata?.aggregate_result?.status).toLowerCase();
  if (aggregate) return aggregate === 'success' ? 'completed' : 'failed';
  return reply.status === 'finished_successfully' ? 'completed' : 'failed';
}

// A Work-cloud collaboration call's own result (metadata.codex_collab_agent_tool_call.status; no tool reply follows).
function collabStatus(message) {
  const status = str(message.metadata?.codex_collab_agent_tool_call?.status).toLowerCase();
  if (status === 'completed') return 'completed';
  if (status === 'failed' || status === 'error' || status === 'errored') return 'failed';
  return 'pending';
}

const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const oneLine = (value, max) => (typeof value === 'string' ? clip(value.replace(/\s+/g, ' ').trim(), max) : '');
const token = (value, pattern) => (typeof value === 'string' && pattern.test(value) ? value : '');

// One bounded question { question, options: [labels], id?, multi? } (Work-cloud card widget data), or null.
function cardQuestion(raw, id) {
  if (!object(raw)) return null;
  const question = oneLine(raw.question, MAX_QUESTION_CHARS);
  if (!question) return null;
  const options = (Array.isArray(raw.options) ? raw.options : []).slice(0, MAX_OPTIONS)
    .map(option => oneLine(typeof option === 'string' ? option : option?.label, MAX_OPTION_CHARS)).filter(Boolean);
  const out = { question, options };
  if (id) out.id = id;
  if (raw.type === 'single_select') out.multi = false;
  else if (raw.type === 'multi_select') out.multi = true;
  return out;
}

/**
 * A Work-cloud request_user_input card (header) from one message, or null: { request_id, at, status, is_blocking,
 * expires_ms, questions[] } — status and is_blocking as the message's own metadata states them now, expires_ms from the
 * widget's card-time snapshot (the app's countdown), the questions from the widget the app renders.
 */
function cardOf(message) {
  const metadata = object(message?.metadata) ? message.metadata : null;
  const state = metadata && object(metadata.codex_request_user_input) ? metadata.codex_request_user_input : null;
  if (!state || message.author?.role !== 'tool') return null;
  const requestId = token(state.request_id, REQUEST_ID);
  if (!requestId) return null;
  const widget = (Array.isArray(metadata.content_references) ? metadata.content_references : [])
    .find(ref => object(ref) && ref.type === 'client_defined_widget' && ref.category === 'ask_user_input_v2' && object(ref.data));
  const snapshot = widget && object(widget.data.codex_request_user_input) ? widget.data.codex_request_user_input : {};
  if (snapshot.request_id !== undefined && snapshot.request_id !== requestId) return null;
  const ids = Array.isArray(state.question_ids) ? state.question_ids : [];
  const questions = (widget && Array.isArray(widget.data.questions) ? widget.data.questions : []).slice(0, MAX_QUESTIONS)
    .map((raw, index) => cardQuestion(raw, token(ids[index], QUESTION_ID))).filter(Boolean);
  const expires = Number(snapshot.expires_at ?? state.expires_at);
  return { request_id: requestId, at: ms(message.create_time), status: token(state.status, STATUS_TOKEN),
    is_blocking: typeof state.is_blocking === 'boolean' ? state.is_blocking : null,
    expires_ms: Number.isFinite(expires) && expires > 0 ? Math.round(expires * 1000) : 0, questions };
}

// The answer to a card (header): { request_id, at, answers: { <question id>: [answers] } }, or null.
function responseOf(message) {
  const response = object(message?.metadata?.codex_request_user_input_response) ? message.metadata.codex_request_user_input_response : null;
  if (!response || message.author?.role !== 'tool') return null;
  const requestId = token(response.request_id, REQUEST_ID);
  if (!requestId) return null;
  const answers = {};
  for (const [id, value] of Object.entries(object(response.answers) ? response.answers : {}).slice(0, MAX_QUESTIONS)) {
    if (!QUESTION_ID.test(id)) continue;
    const list = (Array.isArray(value?.answers) ? value.answers : []).slice(0, MAX_ANSWERS)
      .map(answer => oneLine(answer, MAX_ANSWER_CHARS)).filter(Boolean);
    if (list.length) answers[id] = list;
  }
  return { request_id: requestId, at: ms(message.create_time), answers };
}

// Simple inline tags a widget's question line may sit in (text styling only); anything else refuses the widget.
const INLINE_TAG = /<\/?(?:text|bold|b|strong|em|i|span|heading|h[1-6]|label)\b[^<>{}]*>/g;
const INLINE_NAME = /^(?:text|bold|b|strong|em|i|span|heading|h[1-6]|label)$/;
const plainLine = value => value.replace(INLINE_TAG, '').replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim();
const TAG_NAME = /[A-Za-z][A-Za-z0-9.-]*/y;
const ATTR_NAME = /[A-Za-z_][A-Za-z0-9_.:-]*/y;
const CLOSE_TAG = /<\/([A-Za-z][A-Za-z0-9.-]*)?\s*>/y;
const space = char => char === ' ' || char === '\t' || char === '\n' || char === '\r';

/**
 * Where the `{…}` expression at text[start] ends (just past its closing brace), or -1 when it does not close: nested
 * braces, parens and brackets must balance; string and template literals (with their `${…}`) are skipped. The
 * expression is only scanned as text, never evaluated.
 */
function expressionEnd(text, start) {
  const closers = ['}'];
  for (let i = start + 1; i < text.length; i += 1) {
    const char = text[i];
    if (closers.at(-1) === '`') {
      if (char === '\\') i += 1;
      else if (char === '`') closers.pop();
      else if (char === '$' && text[i + 1] === '{') { closers.push('}'); i += 1; }
    } else if (char === '"' || char === "'") {
      let end = i + 1;
      while (end < text.length && text[end] !== char && text[end] !== '\n') end += text[end] === '\\' ? 2 : 1;
      if (text[end] !== char) return -1;
      i = end;
    } else if (char === '`') closers.push('`');
    else if (char === '{') closers.push('}');
    else if (char === '(') closers.push(')');
    else if (char === '[') closers.push(']');
    else if (char === '}' || char === ')' || char === ']') {
      if (closers.pop() !== char) return -1;
      if (!closers.length) return i + 1;
    }
    if (closers.length > MAX_MARKUP_DEPTH) return -1;
  }
  return -1;
}

// The opening tag at text[start] ('<' and a name, or '<>'): { name, attrs: [{ name, value | expression }], closed, end },
// or null when it is not well formed. A spread attribute ({…}) has an empty name.
function openTag(text, start) {
  TAG_NAME.lastIndex = start + 1;
  const name = text[start + 1] === '>' ? '' : TAG_NAME.exec(text)?.[0];
  if (name === undefined) return null;
  const attrs = [];
  let i = start + 1 + name.length;
  for (;;) {
    while (space(text[i])) i += 1;
    if (i >= text.length) return null;
    if (text[i] === '>') return { name, attrs, closed: false, end: i + 1 };
    if (text.startsWith('/>', i)) return { name, attrs, closed: true, end: i + 2 };
    if (text[i] === '{') {
      const end = expressionEnd(text, i);
      if (end < 0) return null;
      attrs.push({ name: '', expression: text.slice(i + 1, end - 1) });
      i = end;
      continue;
    }
    ATTR_NAME.lastIndex = i;
    const attr = ATTR_NAME.exec(text)?.[0];
    if (!attr) return null;
    let j = i + attr.length;
    while (space(text[j])) j += 1;
    if (text[j] !== '=') {
      attrs.push({ name: attr, value: true });
      i += attr.length;
      continue;
    }
    j += 1;
    while (space(text[j])) j += 1;
    if (text[j] === '"' || text[j] === "'") {
      const close = text.indexOf(text[j], j + 1);
      if (close < 0) return null;
      attrs.push({ name: attr, value: text.slice(j + 1, close) });
      i = close + 1;
    } else if (text[j] === '{') {
      const end = expressionEnd(text, j);
      if (end < 0) return null;
      attrs.push({ name: attr, expression: text.slice(j + 1, end - 1) });
      i = end;
    } else return null;
  }
}

/**
 * A widget's markup as a tree (pure, bounded): elements { name, attrs, children, parent, start }, text { text } and
 * expressions { expression } (scanned, never evaluated); null when it is not well formed (an expression, quote or tag
 * that does not close, a closing tag that does not match, nesting deeper than MAX_MARKUP_DEPTH). A '<' or '>' that
 * starts no tag stays text (markdown).
 */
function markupTree(text) {
  const root = { name: null, attrs: [], children: [], parent: null, start: -1 };
  let node = root;
  let depth = 0;
  let from = 0;
  const flush = to => { if (to > from) node.children.push({ text: text.slice(from, to) }); };
  for (let i = 0; i < text.length;) {
    const next = text[i + 1] || '';
    if (text[i] === '{') {
      const end = expressionEnd(text, i);
      if (end < 0) return null;
      flush(i);
      node.children.push({ expression: text.slice(i + 1, end - 1) });
      i = from = end;
    } else if (text[i] === '<' && next === '/') {
      CLOSE_TAG.lastIndex = i;
      const close = CLOSE_TAG.exec(text);
      if (!close || node === root || (close[1] || '') !== node.name) return null;
      flush(i);
      node = node.parent;
      depth -= 1;
      i = from = i + close[0].length;
    } else if (text[i] === '<' && (next === '>' || /[A-Za-z]/.test(next))) {
      const tag = openTag(text, i);
      if (!tag) return null;
      flush(i);
      const element = { name: tag.name, attrs: tag.attrs, children: [], parent: node, start: i };
      node.children.push(element);
      if (!tag.closed) {
        if (++depth > MAX_MARKUP_DEPTH) return null;
        node = element;
      }
      i = from = tag.end;
    } else i += 1;
  }
  flush(text.length);
  return node === root ? root : null;
}

const isElement = node => typeof node.name === 'string';

// The text of an inline node (text, or a styling tag without expressions holding only such nodes), or null otherwise.
function inlineText(node, depth = 0) {
  if (typeof node.text === 'string') return node.text;
  if (!isElement(node) || !INLINE_NAME.test(node.name) || depth > MAX_MARKUP_DEPTH
    || node.attrs.some(attr => attr.expression !== undefined)) return null;
  let text = '';
  for (const child of node.children) {
    const part = inlineText(child, depth + 1);
    if (part === null) return null;
    text += part;
  }
  return text;
}

// A `{@body …}` state declaration renders nothing (GF-CH22, 26.1016.62342: it sits between the question line and the
// widget's container); it is skipped as text, never evaluated. Any other expression still refuses the question.
const STATE_DIRECTIVE = /^@body\s/;

// The plain text line just before node.children[index] in reading order (the opening tags of its containers and state
// declarations skipped), or '' when an expression or other markup comes first.
function lineBefore(node, index) {
  let parent = node;
  let at = index;
  while (parent) {
    for (let k = at - 1; k >= 0; k -= 1) {
      if (STATE_DIRECTIVE.test(parent.children[k].expression ?? '')) continue;
      const text = inlineText(parent.children[k]);
      if (text === null) return '';
      const line = text.split('\n').map(plainLine).filter(Boolean).at(-1);
      if (line) return line;
    }
    at = parent.parent ? parent.parent.children.indexOf(parent) : 0;
    parent = parent.parent;
  }
  return '';
}

// The element whose opening tag starts at `start`, or null.
function elementAt(root, start) {
  const pending = [root];
  while (pending.length) {
    const node = pending.pop();
    if (node.start === start) return node;
    for (const child of node.children) if (isElement(child)) pending.push(child);
  }
  return null;
}

// A click that sends one fixed turn: `() => GenUI.issueNewTurn(<one plain string literal>)`, no interpolation or state.
const FIXED_TURN = /^\s*\(\s*\)\s*=>\s*GenUI\.issueNewTurn\(\s*(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|`[^`\\$]*`)\s*\)\s*$/;
const fixedChoice = element => element.name === 'button' && element.attrs.every(attr => attr.name)
  && element.attrs.filter(attr => attr.name === 'onClick').length === 1
  && FIXED_TURN.test(element.attrs.find(attr => attr.name === 'onClick').expression ?? '');
const plainLabel = element => (element.children.length === 1 && typeof element.children[0].text === 'string'
  ? element.children[0].text.replace(/\s+/g, ' ').trim() : '');
const literalOf = (value, max, literals) => !!value && value.length <= max && !/[<>{}]/.test(value) && literals.has(value);

/**
 * A widget's choice-button questions (header) as [position, question] pairs: each run of two or more sibling <button>
 * elements (only whitespace between them) whose every click sends one fixed turn (FIXED_TURN) is one single-choice
 * question, its options the buttons' labels, its question the plain text line just before the run (lineBefore). null
 * (the widget is refused) when such a run has a label or question that is not a plain literal of constants. Unreadable
 * markup (root null), a lone button and buttons that send anything else (a Submit sending the widget's state) are no
 * question.
 */
function buttonQuestions(root, literals) {
  if (!root) return [];
  const found = [];
  const pending = [root];
  while (pending.length) {
    const node = pending.pop();
    const children = node.children;
    for (const child of children) if (isElement(child)) pending.push(child);
    for (let k = 0; k < children.length; k += 1) {
      if (children[k].name !== 'button') continue;
      const first = k;
      const run = [];
      // The run: buttons with only whitespace between them (children[k] is then past it, and no button).
      for (; k < children.length && (children[k].name === 'button' || (typeof children[k].text === 'string' && !children[k].text.trim())); k += 1) {
        if (children[k].name === 'button') run.push(children[k]);
      }
      if (run.length < 2 || !run.every(fixedChoice)) continue;
      const options = run.map(plainLabel);
      const question = lineBefore(node, first);
      if (run.length > MAX_OPTIONS || !options.every(label => literalOf(label, MAX_OPTION_CHARS, literals))
        || !literalOf(question, MAX_QUESTION_CHARS, literals)) return null;
      found.push([run[0].start, { question, options, multi: false }]);
    }
  }
  return found;
}

/**
 * The questions of a Chat DIL widget (header) in a final reply, in widget order, or null: each <radio-group> (single
 * choice) or <checkbox-group> (several) with at least two <radio|checkbox value=…>label</…> options, and each run of
 * fixed-turn choice buttons (buttonQuestions, single choice). A question is the plain text line just before its group
 * (or before the group's containers when none is inside them). Every served string must be a literal the widget's
 * metadata.model_dil_v2.constants lists (the strings the app renders); an expression, nested markup or any other doubt
 * refuses the widget. Nothing is run: the compiled code is not read, and attribute expressions are only scanned as text.
 */
function widgetQuestions(text, dil) {
  if (!object(dil) || !object(dil.constants) || typeof text !== 'string' || !text || text.length > MAX_TEXT_CHARS) return null;
  const literals = new Set(Object.values(dil.constants).filter(value => typeof value === 'string').map(value => value.trim()));
  const group = /<(radio-group|checkbox-group)\b[^>]*>([\s\S]*?)<\/\1>/g;
  const found = [];
  let tree;
  const parsed = () => (tree === undefined ? (tree = markupTree(text)) : tree);
  let before = 0;
  let match;
  while ((match = group.exec(text)) && found.length < MAX_QUESTIONS) {
    const item = match[1] === 'radio-group' ? 'radio' : 'checkbox';
    const lead = text.slice(before, match.index).replace(INLINE_TAG, '');
    before = match.index + match[0].length;
    const lines = lead.slice(lead.lastIndexOf('>') + 1).split('\n').map(plainLine).filter(Boolean);
    // No line inside the group's container: the line before that container (the GF-CH20 layout), from the parsed markup.
    const element = !lines.length && parsed() ? elementAt(tree, match.index) : null;
    const question = lines.at(-1) || (element ? lineBefore(element.parent, element.parent.children.indexOf(element)) : '');
    if (!question || /[<>{}]/.test(question) || question.length > MAX_QUESTION_CHARS || !literals.has(question)) return null;
    const options = [];
    const option = new RegExp(`<${item}\\b[^>]*>([^<>{}]*)</${item}>`, 'g');
    let entry;
    while ((entry = option.exec(match[2])) && options.length <= MAX_OPTIONS) {
      const label = entry[1].replace(/\s+/g, ' ').trim();
      if (!label || label.length > MAX_OPTION_CHARS || !literals.has(label)) return null;
      options.push(label);
    }
    // Every option element of the group must have been a plain literal (no expression or nested markup).
    const elements = (match[2].match(new RegExp(`<${item}\\b`, 'g')) || []).length;
    if (options.length < 2 || options.length > MAX_OPTIONS || elements !== options.length) return null;
    found.push([match.index, { question, options, multi: item === 'checkbox' }]);
  }
  const buttons = /<button\b/.test(text) ? buttonQuestions(parsed(), literals) : [];
  if (!buttons) return null;
  const questions = [...found, ...buttons].sort((a, b) => a[0] - b[0]).slice(0, MAX_QUESTIONS).map(([, question]) => question);
  return questions.length ? questions : null;
}

// One child activity record (header): { thread_id, path, kind: 'started'|'completed', at }, or null.
function childActivityOf(message) {
  const activity = object(message?.metadata?.codex_sub_agent_activity) ? message.metadata.codex_sub_agent_activity : null;
  if (!activity || !CHILD_ACTIVITY.has(str(message.recipient))) return null;
  const kind = activity.kind === 'started' || activity.kind === 'completed' ? activity.kind : '';
  const threadId = token(activity.agentThreadId, AGENT_THREAD);
  if (!kind || !threadId || `SubAgentActivityThreadItem.${kind}` !== message.recipient) return null;
  return { thread_id: threadId, path: token(activity.agentPath, AGENT_PATH), kind, at: ms(message.create_time) };
}

// One turn's facts from its messages (the opener first: a visible user message, the answer to a Work-cloud card, which
// opens that card's continuation, or a scheduled task's wake reply, `wake`, which is also the turn's first message and
// states no prompt). Only what the messages state; the optional facts (card, widget, children, answer, wake) are present
// only when the messages state them.
// A tool call as turnFacts counts one: an assistant message to a named tool that is not a sub-agent activity record.
function isToolCall(message) {
  const recipient = str(message?.recipient) || 'all';
  return message?.author?.role === 'assistant' && recipient !== 'all' && TOOL_NAME.test(recipient) && !SUB_AGENT_ACTIVITY.test(recipient);
}

// The tool reply to `call` among the messages after it: the reply whose metadata.parent_id names the call (26.1016).
// From 26.1120 every message's parent_id is its chain parent, which for a tool reply can be a node the response leaves
// out: then the next reply from the same tool that no tool call of the conversation (`callIds`) names and no earlier
// call took (`taken`). Known limits: parallel calls of one tool whose replies both name omitted nodes pair in order, and
// with chain parents a reply whose parent is the next call (callA, callB, replyA→callB, replyB) pairs with that call.
function replyFor(call, later, callIds, taken = null) {
  return later.find(other => other.author?.role === 'tool' && str(other.metadata?.parent_id) === str(call.id))
    || later.find(other => other.author?.role === 'tool' && str(other.author?.name) === str(call.recipient)
      && !(taken && taken.has(other)) && !callIds.has(str(other.metadata?.parent_id))) || null;
}

function turnFacts(user, messages, wake = false, callIds = null) {
  const notes = [];
  const tools = [];
  const titles = new Set();
  const children = new Map();
  let final = null;
  let widget = null;
  let card = null;
  let model = '';
  let effort = '';
  let endMs = ms(user.update_time) || ms(user.create_time);
  const answer = responseOf(user);
  const note = (at, text) => {
    const value = clip(text.trim(), MAX_TEXT_CHARS);
    if (value && notes.length < MAX_NOTES && !notes.some(item => item.text === value)) notes.push({ at, text: value });
  };
  const calls = callIds || new Set(messages.filter(isToolCall).map(item => str(item.id)));
  const takenReplies = new Set();
  for (const [index, message] of messages.entries()) {
    const at = ms(message.create_time);
    endMs = Math.max(endMs, ms(message.update_time) || at);
    const metadata = message.metadata && typeof message.metadata === 'object' ? message.metadata : {};
    if (MODEL.test(str(metadata.model_slug)) && message.author?.role === 'assistant') model = metadata.model_slug;
    if (EFFORT.test(str(metadata.thinking_effort))) effort = metadata.thinking_effort;
    const asked = cardOf(message);
    if (asked) card = asked;
    if (message.author?.role !== 'assistant') continue;
    const content = message.content && typeof message.content === 'object' ? message.content : {};
    const recipient = str(message.recipient) || 'all';
    // A sub-agent activity record of any kind is child activity, not a tool call of this turn (header); only started and
    // completed records shape the child's lane.
    if (SUB_AGENT_ACTIVITY.test(recipient)) {
      const activity = childActivityOf(message);
      if (activity && (children.has(activity.thread_id) || children.size < MAX_CHILDREN)) {
        const child = children.get(activity.thread_id) || { thread_id: activity.thread_id, path: '', started_ms: 0, completed_ms: 0 };
        if (activity.path && !child.path) child.path = activity.path;
        if (activity.kind === 'started' && !child.started_ms) child.started_ms = activity.at;
        if (activity.kind === 'completed' && !child.completed_ms) child.completed_ms = activity.at;
        children.set(activity.thread_id, child);
      }
      continue;
    }
    if (content.content_type === 'thoughts' && Array.isArray(content.thoughts)) {
      for (const thought of content.thoughts) {
        const summary = str(thought?.summary).trim();
        const body = str(thought?.content).trim();
        if (summary) titles.add(summary);
        note(at, summary && body ? `**${summary}**\n\n${body}` : summary ? `**${summary}**` : body);
      }
    } else if (content.content_type === 'reasoning_recap') {
      note(at, str(content.content));
    } else if (recipient === 'all' && content.content_type === 'text' && metadata.is_thinking_preamble_message === true) {
      note(at, parts(content));
    } else if (recipient === 'all' && content.content_type === 'text' && message.end_turn === true) {
      final = { text: clip(parts(content), MAX_TEXT_CHARS), at, end_ms: ms(message.update_time) || at };
      const questions = metadata.model_dil_v2 ? widgetQuestions(parts(content), metadata.model_dil_v2) : null;
      widget = questions ? { at, questions } : null;
    }
    if (recipient !== 'all' && TOOL_NAME.test(recipient) && tools.length < MAX_TOOLS) {
      const title = str(metadata.reasoning_title).trim();
      if (title && !titles.has(title)) { titles.add(title); note(at, `**${title}**`); }
      const reply = replyFor(message, messages.slice(index + 1), calls, takenReplies);
      if (reply) takenReplies.add(reply);
      tools.push({ at, name: recipient, detail: commandSummary(recipient, str(content.text)),
        status: COLLAB_CALL.test(recipient) && !reply ? collabStatus(message) : toolStatus(reply) });
    }
  }
  const out = { user_id: clip(str(user.id), 200), user_ms: ms(user.create_time), end_ms: endMs,
    prompt: answer || wake ? '' : clip(parts(user.content), MAX_PROMPT_CHARS), final, notes, tools, model, effort };
  if (wake) out.wake = true;
  if (answer) out.answer = answer;
  if (card) out.card = card;
  if (widget) out.widget = widget;
  if (children.size) out.children = [...children.values()];
  return out;
}

/**
 * The decoded conversation's turns (pure): a visible user message opens a turn; the messages after it with the same
 * turn_exchange_id, or whose working_turn_id is that exchange (a Work-cloud card and the reasoning before it carry a
 * new exchange id under the user message's working turn, GF-WC2), or, without one, up to the next opener, are that
 * turn's. The answer to a Work-cloud card (codex_request_user_input_response) opens the card's continuation: every
 * message after it up to the next opener (its exchange ids are mixed). A scheduled task's wake reply (header,
 * wakeOpener) opens a promptless turn of its own whose messages are the reply and the rest of its exchange.
 */
function conversationTurns(messages) {
  const list = Array.isArray(messages) ? messages.slice(0, MAX_MESSAGES) : [];
  const turns = [];
  let current = null;
  for (const message of list) {
    if (!message || typeof message !== 'object') continue;
    const visibleUser = message.author?.role === 'user' && message.metadata?.is_visually_hidden_from_conversation !== true;
    if (visibleUser) {
      current = { user: message, exchange: str(message.metadata?.turn_exchange_id), messages: [] };
      turns.push(current);
    } else if (current && responseOf(message)) {
      current = { user: message, exchange: '', messages: [] };
      turns.push(current);
    } else if (wakeOpener(message, current)) {
      current = { user: message, exchange: str(message.metadata.turn_exchange_id), messages: [message], wake: true };
      turns.push(current);
    } else if (current && (!current.exchange || str(message.metadata?.turn_exchange_id) === current.exchange
      || str(message.metadata?.working_turn_id) === current.exchange)) {
      current.messages.push(message);
    }
  }
  const callIds = new Set(list.filter(isToolCall).map(item => str(item.id)));
  return turns.slice(-MAX_TURNS).map(turn => turnFacts(turn.user, turn.messages, turn.wake === true, callIds));
}

// Whether a message opens a scheduled task's wake turn (header): an assistant message stating the automation that produced
// it (metadata.automation_id) under a turn_exchange_id of its own, neither the current turn's exchange nor that exchange's
// working turn. A message of the current turn's own exchange never opens one, whatever it states.
function wakeOpener(message, current) {
  const metadata = object(message.metadata) ? message.metadata : null;
  if (message.author?.role !== 'assistant' || !metadata || !token(metadata.automation_id, AUTOMATION_ID)) return false;
  const exchange = str(metadata.turn_exchange_id);
  return !!exchange && (!current || (exchange !== current.exchange
    && !(current.exchange && str(metadata.working_turn_id) === current.exchange)));
}

// Client-choice tools: an assistant call to one of these client-side (`local.`) tools that nothing answered leaves the
// turn waiting for the user. 26.1016.62342 (GF-CH16, 2026-10-24): the Chat routing card ("This request involves
// executing code, which Work mode is designed to handle. Continue in ChatGPT Work", buttons Stay in Chat with a 30 s
// countdown and Continue in Work) is an assistant message to `local.handoff` (channel commentary, code content,
// end_turn false, finish_details stop) with no tool reply after it; the app's explicit_update refetch at the card
// wrote the entry 0.3 s later. Other `local.` tools are not admitted (no evidence that they wait for the user).
const CLIENT_CHOICE_TOOLS = new Set(['local.handoff']);

/**
 * The conversation's tail after its last visible user message (pure): what the lifecycle core reads when a turn's own
 * explicit refetch wrote the entry (lib/chatgpt_server_conversation_core.js ingestConversation). Every message after
 * that user message counts, whatever its turn_exchange_id: the continuation after a card carries a new exchange id
 * and no visible user message (GF-CH16: the python call after "Stay in Chat"), which conversationTurns leaves out.
 *  - user_ms: that user message's create time (0 when there is none);
 *  - final_ms: the latest end_turn final assistant text (recipient all, not empty) after it, 0 when none;
 *  - last_ms: the latest create/update time of any message after it;
 *  - client_call: { name, at } when the LAST assistant message is a call to a client-choice tool that no tool message
 *    answers (the card still waits), else null;
 *  - interrupted: a message after it carries finish_details.type 'interrupted' (a Stop while text or thoughts
 *    streamed: 61520 GF-CH4F's final text, GF-WC4's thoughts; a Stop during a tool call writes none, GF-CH9, GF-CH16).
 *    On 26.1016.62342 a Work-cloud Stop during a tool call writes one: a thoughts message created after the Stop with
 *    finish_details { type interrupted, reason client_stopped } (GF-WC7, 2026-10-24 10:52:16.235). With it (only then):
 *    interrupted_ms, the latest create time of such a message, and interrupted_reason, its stated reason token;
 *  - question (only when present): the latest Work-cloud request_user_input card after it (cardOf), with answered_ms
 *    and answers when a later tool message answers that request (responseOf), else answered_ms 0.
 */
function conversationTail(messages) {
  const list = (Array.isArray(messages) ? messages.slice(0, MAX_MESSAGES) : []).filter(message => message && typeof message === 'object');
  let start = -1;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index].author?.role === 'user' && list[index].metadata?.is_visually_hidden_from_conversation !== true) { start = index; break; }
  }
  const after = list.slice(start + 1);
  let finalMs = 0;
  let lastMs = 0;
  let interrupted = false;
  let interruptedMs = 0;
  let interruptedReason = '';
  let lastAssistant = -1;
  let question = null;
  for (const [index, message] of after.entries()) {
    const at = ms(message.create_time);
    lastMs = Math.max(lastMs, at, ms(message.update_time));
    if (str(message.metadata?.finish_details?.type) === 'interrupted') {
      interrupted = true;
      if (at >= interruptedMs) {
        interruptedMs = at;
        interruptedReason = token(message.metadata.finish_details.reason, STATUS_TOKEN);
      }
    }
    const asked = cardOf(message);
    if (asked) question = { ...asked, answered_ms: 0 };
    const answer = question && responseOf(message);
    if (answer && answer.request_id === question.request_id) Object.assign(question, { answered_ms: answer.at || 1, answers: answer.answers });
    if (message.author?.role !== 'assistant') continue;
    lastAssistant = index;
    if ((str(message.recipient) || 'all') === 'all' && message.content?.content_type === 'text' && message.end_turn === true
      && parts(message.content).trim()) finalMs = Math.max(finalMs, at || ms(message.update_time));
  }
  const last = lastAssistant >= 0 ? after[lastAssistant] : null;
  let clientCall = null;
  if (last && CLIENT_CHOICE_TOOLS.has(str(last.recipient))) {
    const answered = !!replyFor(last, after.slice(lastAssistant + 1), new Set(list.filter(isToolCall).map(item => str(item.id))));
    if (!answered) clientCall = { name: last.recipient, at: ms(last.create_time) };
  }
  const tail = { user_ms: start >= 0 ? ms(list[start].create_time) : 0, final_ms: finalMs, last_ms: lastMs, client_call: clientCall, interrupted };
  if (interrupted) Object.assign(tail, { interrupted_ms: interruptedMs, interrupted_reason: interruptedReason });
  if (question) tail.question = question;
  return tail;
}

/**
 * One conversation's decoded facts from its messages in order (pure): `{ id, fetched_ms, turns, tail }`, the shape every
 * read of a conversation keeps, a cache entry's (decodeConversationEntry) and a live read's
 * (lib/chatgpt_conversation_live.js), so the same messages decode to the same facts whichever source carried them.
 */
function conversationFromMessages(id, fetchedMs, messages) {
  return { id, fetched_ms: fetchedMs, turns: conversationTurns(messages), tail: conversationTail(messages) };
}

/**
 * Decode one entry for one bound id (pure but for the buffer): `{ ok, error, conversation }`. The
 * conversation keeps only per-turn facts (ids, times, texts, tool rows, model and effort) and the tail's lifecycle
 * facts (times, a client-choice tool name, a flag), never raw bytes.
 */
function decodeConversationEntry(buffer, id, { mtimeMs = 0 } = {}) {
  if (!THREAD_ID.test(String(id || ''))) return fail('invalid_thread_id');
  const entry = parseSimpleCacheEntry(buffer, conversationCacheKey(id));
  if (!entry.ok) return entry;
  if (entry.status !== 200) return fail('conversation_cache_not_ok');
  let json;
  try { json = JSON.parse(decodeBody(entry).toString('utf8')); } catch { return fail('conversation_cache_malformed'); }
  if (!json || typeof json !== 'object' || !Array.isArray(json.messages)) return fail('conversation_cache_malformed');
  if (json.conversation_id !== id) return fail('conversation_cache_foreign');
  const fetched = entry.date_ms || (Number.isFinite(mtimeMs) ? Math.round(mtimeMs) : 0);
  if (!fetched) return fail('conversation_cache_malformed');
  return { ok: true, error: '', conversation: conversationFromMessages(id, fetched, json.messages) };
}

// A conversation read that came from the server rather than from the app's cache (lib/chatgpt_conversation_live.js): the
// `source` a recorded `turn_end` observation of it carries (a cache read carries none).
const TURN_END_LIVE_SOURCE = 'live';

/** The core evaluation fields the turn-end selection binds to (lib/chatgpt_server_conversation_core.js result). */
function turnEndBinding(id, evaluation) {
  const binding = { thread_id: id, state: evaluation?.state || '', turn_id: evaluation?.turn_id || '',
    turn_started_ms: evaluation?.turn_started_ms || 0, baseline_updated_ms: evaluation?.baseline_updated_ms || 0,
    completed_ms: evaluation?.completed_ms || 0 };
  // A Needs input turn has no completion; its card's own refetch (the decision time) anchors the selection.
  if (binding.state === 'needs_input') binding.gate_at = Number(evaluation?.gate_at) || 0;
  // A turn the core re-armed (no send witnessed its start) may be a scheduled task's wake turn (header).
  if (REARM_REASONS.has(evaluation?.reason)) binding.rearm = true;
  // A Done that consumed a catalog row later than its own completion (the late row of the Stop before it): the time a
  // restart restores as this turn's completion (header, re-stamped update times).
  const row = Number(evaluation?.done_updated_ms) || 0;
  if (binding.state === 'done' && binding.completed_ms > 0 && row > binding.completed_ms) binding.late_row_ms = row;
  return binding;
}

// Does a turn that ends after `upper` (the completion + END_SKEW_MS) do so only because the server re-stamped it (header)?
// The Done consumed a later row, the turn ends by that row, and everything the turn states was created by `upper`.
function restampedEnd(turn, binding, upper) {
  const row = binding.state === 'done' ? Number(binding.late_row_ms) || 0 : 0;
  if (!(row > 0) || turn.end_ms > row + END_SKEW_MS) return false;
  const made = [turn.final?.at, turn.card?.at, turn.answer?.at, ...turn.notes.map(item => item.at), ...turn.tools.map(item => item.at),
    ...(turn.children || []).flatMap(child => [child.started_ms, child.completed_ms])];
  return made.every(at => !(at > upper));
}

const copyCard = card => ({ ...card, questions: card.questions.map(question => ({ ...question, options: [...question.options] })),
  ...(card.answers ? { answers: Object.fromEntries(Object.entries(card.answers).map(([id, list]) => [id, [...list]])) } : {}) });

/**
 * The turn-end values for the reader's current turn (pure): `{ value, reason }`. `binding` is the core's
 * evaluation for the bound id: { thread_id, state, turn_id, turn_started_ms, baseline_updated_ms, completed_ms, rearm?,
 * late_row_ms? }.
 * See the header for every rule; any doubt is `value: null` with the reason. A scheduled task's wake turn (`wake`, no
 * prompt) is selected only for a re-armed binding (`rearm`).
 * A Needs input turn (a card waits) is selected the same way at its card (binding.gate_at, the card's own refetch,
 * stands for the completion): its content up to the card, no final text, and the turn's card when it has one.
 * The optional facts ride along only when the turn states them: card (Work-cloud question card), widget (Chat question
 * widget in the final reply), children (Work-cloud sub-agent activity) and answer (a card's answer opening this turn).
 */
function selectTurnEnd(conversation, binding) {
  const refuse = reason => ({ value: null, reason });
  if (!conversation || !binding) return refuse('no_conversation');
  if (conversation.id !== binding.thread_id) return refuse('foreign_conversation');
  const started = Number(binding.turn_started_ms) || 0;
  const gate = binding.state === 'needs_input';
  const completed = gate ? Number(binding.gate_at) || 0 : Number(binding.completed_ms) || 0;
  if (!SELECTABLE.has(binding.state) || !binding.turn_id || !started || !completed) return refuse('turn_not_terminal');
  if (!(conversation.fetched_ms >= completed - FRESH_SKEW_MS)) return refuse('entry_older_than_completion');
  const lower = Math.max(Number(binding.baseline_updated_ms) || 0, started - START_SKEW_MS);
  const upper = completed + END_SKEW_MS;
  // A wake turn (no user message) only for a re-armed turn; a turn a send started is never a scheduled task's (header).
  const turn = (conversation.turns || []).filter(item => item.user_ms > 0 && item.user_ms >= lower && item.user_ms <= upper
    && (item.wake !== true || binding.rearm === true)).at(-1);
  if (!turn) return refuse('current_turn_missing');
  if (turn.end_ms < started - END_EARLY_MS || (turn.end_ms > upper && !restampedEnd(turn, binding, upper))) return refuse('turn_outside_completion');
  if (binding.state === 'done' && !(turn.final && turn.final.text.trim())) return refuse('turn_incomplete');
  const value = { thread_id: conversation.id, turn_id: binding.turn_id, state: binding.state, user_id: turn.user_id,
    user_ms: turn.user_ms, end_ms: turn.end_ms, fetched_ms: conversation.fetched_ms, prompt: turn.prompt,
    final_text: binding.state === 'done' ? turn.final.text : '', final_ms: binding.state === 'done' ? turn.final.end_ms : 0,
    notes: turn.notes.map(item => ({ ...item })), tools: turn.tools.map(item => ({ ...item })),
    model: turn.model, effort: turn.effort };
  if (turn.card) value.card = copyCard(turn.card);
  if (turn.widget && binding.state === 'done') value.widget = { at: turn.widget.at, questions: turn.widget.questions.map(question => ({ ...question, options: [...question.options] })) };
  if (turn.children) value.children = turn.children.map(child => ({ ...child }));
  if (turn.answer) value.answer = { ...turn.answer, answers: Object.fromEntries(Object.entries(turn.answer.answers).map(([id, list]) => [id, [...list]])) };
  return { reason: '', value };
}

// A whole-second epoch field as milliseconds: 0 when absent (null), -1 when malformed.
const epochSeconds = value => (value === null || value === undefined ? 0 : Number.isSafeInteger(value) && value > 0 ? value * 1000 : -1);

// One child turn of a flora subagent turns entry (header) as decoded facts: { id, status, started_ms, completed_ms,
// duration_ms (null when not stated), error (whether one is stated), final_text ('' unless a completed turn with no error
// states a final_answer agentMessage) }, or undefined when a present field is malformed.
function childTurnOf(raw) {
  if (!object(raw)) return undefined;
  const id = token(raw.id, CHILD_TURN_ID);
  const status = token(raw.status, CHILD_STATUS_TOKEN);
  const started = epochSeconds(raw.startedAt);
  const completed = epochSeconds(raw.completedAt);
  const duration = raw.durationMs === null || raw.durationMs === undefined ? null
    : Number.isSafeInteger(raw.durationMs) && raw.durationMs >= 0 ? raw.durationMs : -1;
  if (!id || !status || started < 0 || completed < 0 || duration === -1 || (started && completed && completed < started)
    || (raw.items !== null && raw.items !== undefined && !Array.isArray(raw.items))) return undefined;
  const error = raw.error !== null && raw.error !== undefined;
  const items = Array.isArray(raw.items) ? raw.items.slice(-MAX_CHILD_ITEMS) : [];
  const final = status === 'completed' && !error ? items.filter(item => object(item) && item.type === 'agentMessage'
    && item.phase === 'final_answer' && typeof item.text === 'string' && item.text.trim()).at(-1) : null;
  return { id, status, started_ms: started, completed_ms: completed, duration_ms: duration, error,
    final_text: final ? clip(final.text, MAX_TEXT_CHARS) : '' };
}

/**
 * Decode one child's flora subagent turns entry for (conversation id, agentThreadId) (pure but for the buffer):
 * `{ ok, error, child }` with child { id, thread_id, fetched_ms (the entry's Date), turn (childTurnOf, or null when the
 * entry holds no turn) }. Never raw bytes; see the header for every refusal.
 */
function decodeSubagentTurnsEntry(buffer, id, threadId) {
  if (!THREAD_ID.test(String(id || '')) || !AGENT_THREAD.test(String(threadId || ''))) return fail('invalid_thread_id');
  if (!Buffer.isBuffer(buffer)) return fail('subagent_turns_malformed');
  if (buffer.length > MAX_CHILD_ENTRY_BYTES) return fail('subagent_turns_oversized');
  const entry = parseSimpleCacheEntry(buffer, subagentTurnsCacheKey(id, threadId));
  if (!entry.ok) return fail(entry.error === 'conversation_cache_foreign' ? 'subagent_turns_foreign' : 'subagent_turns_malformed');
  if (entry.status !== 200) return fail('subagent_turns_not_ok');
  if (!(entry.date_ms > 0)) return fail('subagent_turns_date_missing');
  let json;
  try { json = JSON.parse(decodeBody(entry, MAX_CHILD_BODY_BYTES).toString('utf8')); } catch { return fail('subagent_turns_malformed'); }
  // limit=1: at most one turn.
  if (!object(json) || !Array.isArray(json.data) || json.data.length > 1) return fail('subagent_turns_malformed');
  const turn = json.data.length ? childTurnOf(json.data[0]) : null;
  if (turn === undefined) return fail('subagent_turns_malformed');
  return { ok: true, error: '', child: { id, thread_id: threadId, fetched_ms: entry.date_ms, turn } };
}

/**
 * The final response one child's decoded turns read admits for a served turn-end value (pure): `{ final, reason }`.
 * `value` is selectTurnEnd's value for the bound conversation, `child` one of value.children, `read` that child's decoded
 * entry (decodeSubagentTurnsEntry's child) or null. final: { text, observed_ms (the entry's Date), turn_id, started_ms,
 * completed_ms, duration_ms (only when it agrees with the turn's own interval) }. See the header for every rule; any doubt
 * is `final: null` with the reason.
 *
 * LIVE CHILD END (2026-11-29, ChatGPT.app 26.1120.50957). A child the parent entry states started and never completed
 * outlived its parent's turn: the server writes a completed record only into a parent turn that is still running, so the
 * child's own turn is the only statement of its end. A read of that turn exists only where Orchestra asked for it itself
 * after the parent's turn ended (lib/chatgpt_subagent_turns_live.js through the tracker; the cache reader is asked only for
 * a child the parent entry states completed). For such a child a completed turn with no error is its end:
 * `end: { completed_ms (the turn's completedAt), source: CHILD_END_LIVE_SOURCE }`, with the final response when the turn
 * states one. The turn must have begun no earlier than CHILD_SKEW_MS before the child's started record (the server's times
 * are whole seconds: in run r2b-wc-ped-02 the turn began 13:07:57 and the record reads 13:07:57.181); an earlier turn of
 * the same child thread is refused (`child_turn_before_child_start`). There is no bound above: the turn ends after the
 * parent's. The same freshness rule applies. The result of a child the parent entry states completed is unchanged.
 */
const CHILD_END_LIVE_SOURCE = 'chatgpt-work-cloud-subagent-turns-live';
function selectChildFinal(value, child, read) {
  const refuse = reason => ({ final: null, reason });
  if (!value || !child || !read) return refuse('no_child_read');
  if (read.id !== value.thread_id || read.thread_id !== child.thread_id) return refuse('foreign_child_read');
  const outlived = !(child.completed_ms > 0);
  if (outlived && !(child.started_ms > 0)) return refuse('child_not_completed');
  const turn = read.turn;
  if (!turn) return refuse('child_turn_missing');
  // An outlived child its parent stopped answers 'interrupted' with a completion time (live child end, runner 3 2026-11-29):
  // an end with no final response. A cached read of a child that completed in turn must still be a completed final.
  const interrupted = outlived && turn.status === 'interrupted' && !turn.error;
  if (!interrupted && (turn.status !== 'completed' || turn.error || (!outlived && !turn.final_text.trim()))) return refuse('child_turn_not_final');
  if (!(turn.started_ms > 0) || !(turn.completed_ms >= turn.started_ms)) return refuse('child_turn_not_final');
  const lower = (child.started_ms > 0 ? child.started_ms : Number(value.user_ms) || 0) - CHILD_SKEW_MS;
  const upper = (Number(value.end_ms) || 0) + CHILD_SKEW_MS;
  if (outlived && turn.started_ms < lower) return refuse('child_turn_before_child_start');
  if (!outlived && (turn.started_ms < lower || turn.completed_ms > upper)) return refuse('child_turn_outside_parent_turn');
  if (!(read.fetched_ms >= turn.completed_ms - FRESH_SKEW_MS)) return refuse('entry_older_than_child_turn');
  const final = turn.final_text.trim() ? { text: turn.final_text, observed_ms: read.fetched_ms, turn_id: turn.id, started_ms: turn.started_ms,
    completed_ms: turn.completed_ms } : null;
  if (final && Number.isSafeInteger(turn.duration_ms) && Math.abs(turn.duration_ms - (turn.completed_ms - turn.started_ms)) <= DURATION_SKEW_MS) {
    final.duration_ms = turn.duration_ms;
  }
  return outlived ? { final: interrupted ? null : final, end: { completed_ms: turn.completed_ms, source: CHILD_END_LIVE_SOURCE,
    ...(interrupted ? { interrupted: true } : {}) }, reason: '' } : { final, reason: '' };
}

/**
 * The served value with each child's admitted final response (pure): `childTurns` maps agentThreadId -> that child's last
 * decoded turns read of this conversation (or null). Children without an admitted final, and the value itself when none is
 * admitted, are returned unchanged. A child whose end is admitted from its own turn (selectChildFinal, live child end) is
 * returned with that completion time and `end_source`.
 */
function withChildFinals(value, childTurns) {
  if (!value || !Array.isArray(value.children) || !value.children.length || !(childTurns instanceof Map) || !childTurns.size) return value;
  let admitted = false;
  const children = value.children.map(child => {
    const { final, end } = selectChildFinal(value, child, childTurns.get(child.thread_id) || null);
    if (!final && !end) return child;
    admitted = true;
    return { ...child, ...(end ? { completed_ms: end.completed_ms, end_source: end.source, ...(end.interrupted ? { interrupted: true } : {}) } : {}),
      ...(final ? { final } : {}) };
  });
  return admitted ? { ...value, children } : value;
}

// The live verdicts that hold a Work-cloud row (lib/chatgpt_server_conversation_tracker.js, THE HOLD WHILE THE STATUS FETCH
// ANSWERS): 'pending' (the status fetch is on and was asked, no answer yet) and 'running' (its last answer read the
// sub-agent's own turn as running).
const LIVE_HOLD_VERDICTS = new Set(['pending', 'running']);

/**
 * The served value with each child that has a started record and no completed one (after withChildFinals) marked with the
 * live verdict that holds the row, `live: 'pending' | 'running'` (pure). `live` is { on, verdicts }: whether the status
 * fetch is switched on for this conversation, and agentThreadId -> the tracker's verdict for that child ('running', 'ended'
 * or 'unavailable'; an answer not yet given is 'pending' while the fetch is on). A child with any other verdict, and the
 * value itself when no child is marked, are returned unchanged.
 */
function withLiveVerdicts(value, live) {
  const on = live?.on === true;
  const verdicts = live?.verdicts instanceof Map ? live.verdicts : new Map();
  if (!value || !Array.isArray(value.children) || !value.children.length || (!on && !verdicts.size)) return value;
  let marked = false;
  const children = value.children.map(child => {
    if (!child || child.completed_ms > 0 || !(child.started_ms > 0)) return child;
    const verdict = verdicts.get(child.thread_id) || (on ? 'pending' : '');
    if (!LIVE_HOLD_VERDICTS.has(verdict)) return child;
    marked = true;
    return { ...child, live: verdict };
  });
  return marked ? { ...value, children } : value;
}

/**
 * The live reader: one bounded, asynchronous read of the bound conversation's own entry per refresh, at most
 * once per MIN_REFRESH_MS per id, decoded only when the file changed. `refresh` never throws; `peek` is sync.
 * `refreshChild` / `peekChild` do the same for one child's flora subagent turns entry (header), with the same throttle,
 * keyed by (conversation id, agentThreadId) in a separate bounded table.
 */
function createChatGptConversationCacheReader(options = {}) {
  const dir = options.dir || DEFAULT_DIR;
  const now = options.now || Date.now;
  const minIntervalMs = options.minIntervalMs ?? MIN_REFRESH_MS;
  const maxEntries = options.maxEntries ?? MAX_ENTRIES;
  const maxChildEntries = options.maxChildEntries ?? MAX_CHILD_ENTRIES;
  const fsp = options.fs || fs.promises;
  const entries = new Map();
  const childEntries = new Map();

  // One bounded read of one entry file: { same } while unchanged since the last decoded read, else { mtime_ms, size,
  // status, value }. `spec` names the file, the size bound, the error prefix and the decoder.
  async function read(spec, entry) {
    let handle;
    try {
      handle = await fsp.open(path.join(dir, spec.file), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const stat = await handle.stat();
      if (!stat.isFile()) return { status: { available: false, error: `${spec.prefix}_unreadable` } };
      if (stat.size > spec.maxBytes) return { status: { available: false, error: `${spec.prefix}_oversized` } };
      if (entry.value && entry.mtime_ms === stat.mtimeMs && entry.size === stat.size) return { same: true };
      const buffer = Buffer.alloc(stat.size);
      const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
      const decoded = spec.decode(buffer.subarray(0, bytesRead), stat.mtimeMs);
      return { mtime_ms: stat.mtimeMs, size: stat.size, status: { available: decoded.ok, error: decoded.error || '' },
        value: decoded.ok ? decoded.value : null };
    } catch (error) {
      return { status: { available: false, error: error?.code === 'ENOENT' ? `${spec.prefix}_missing` : `${spec.prefix}_unreadable` } };
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  // The shared throttle (rate limit, single flight, one quick retry after a torn read, bounded table) for one key.
  function refreshEntry(table, bound, key, spec, callInterval) {
    let entry = table.get(key);
    if (entry?.inflight) return entry.inflight;
    const interval = Math.min(Number.isFinite(callInterval) ? Math.max(0, callInterval) : minIntervalMs, entry?.retry ? RETRY_MS : minIntervalMs);
    if (entry && now() - entry.at < interval) return null;
    if (!entry) entry = { at: -Infinity, status: null, value: null, mtime_ms: 0, size: 0, inflight: null, retry: false };
    table.delete(key);
    table.set(key, entry);
    while (table.size > bound) table.delete(table.keys().next().value);
    entry.at = now();
    // The quicker retry is used once: a second torn read waits for the ordinary interval.
    const retried = entry.retry;
    entry.retry = false;
    entry.inflight = read(spec, entry).then(out => {
      if (out.same) return { changed: false, status: entry.status, value: entry.value };
      entry.retry = !retried && out.status?.error === `${spec.prefix}_malformed`;
      const changed = JSON.stringify([out.status, out.value || null]) !== JSON.stringify([entry.status, entry.value]);
      Object.assign(entry, { status: out.status, value: out.value || null, mtime_ms: out.mtime_ms || 0, size: out.size || 0 });
      return { changed, status: entry.status, value: entry.value };
    }).catch(() => null).finally(() => { entry.inflight = null; });
    return entry.inflight;
  }

  /**
   * Re-read one id's entry: `{ changed, status, conversation }`, or null when skipped (rate limit). `minIntervalMs`
   * (a caller whose decision waits on a fresher read) shortens the interval for this call; a torn read (CRC failure,
   * conversation_cache_malformed) allows one re-read after RETRY_MS.
   */
  async function refresh(id, { minIntervalMs: callInterval } = {}) {
    if (!THREAD_ID.test(String(id || ''))) return null;
    const out = await refreshEntry(entries, maxEntries, id, { file: conversationCacheFile(id), maxBytes: MAX_ENTRY_BYTES,
      prefix: 'conversation_cache', decode: (buffer, mtimeMs) => {
        const decoded = decodeConversationEntry(buffer, id, { mtimeMs });
        return decoded.ok ? { ok: true, error: '', value: decoded.conversation } : decoded;
      } }, callInterval);
    return out && { changed: out.changed, status: out.status, conversation: out.value };
  }

  /**
   * Re-read one child's flora subagent turns entry (header): `{ changed, status, child }`, or null when skipped (rate
   * limit, or ids that are not a conversation and an agentThreadId). The same throttle as `refresh`.
   */
  async function refreshChild(id, threadId) {
    if (!THREAD_ID.test(String(id || '')) || !AGENT_THREAD.test(String(threadId || ''))) return null;
    const out = await refreshEntry(childEntries, maxChildEntries, `${id}\n${threadId}`, { file: subagentTurnsCacheFile(id, threadId),
      maxBytes: MAX_CHILD_ENTRY_BYTES, prefix: 'subagent_turns', decode: buffer => {
        const decoded = decodeSubagentTurnsEntry(buffer, id, threadId);
        return decoded.ok ? { ok: true, error: '', value: decoded.child } : decoded;
      } });
    return out && { changed: out.changed, status: out.status, child: out.value };
  }

  /** The last decoded read of one id (no I/O), or null. */
  function peek(id) {
    const entry = entries.get(id);
    return entry?.status ? { status: { ...entry.status }, conversation: entry.value } : null;
  }

  /** The last decoded read of one child's turns entry (no I/O), or null. */
  function peekChild(id, threadId) {
    const entry = childEntries.get(`${id}\n${threadId}`);
    return entry?.status ? { status: { ...entry.status }, child: entry.value } : null;
  }

  return { refresh, peek, refreshChild, peekChild, file: id => path.join(dir, conversationCacheFile(id)),
    childFile: (id, threadId) => path.join(dir, subagentTurnsCacheFile(id, threadId)) };
}

module.exports = { createChatGptConversationCacheReader, conversationCacheKey, conversationCacheFile, parseSimpleCacheEntry, decodeBody,
  decodeConversationEntry, conversationFromMessages, TURN_END_LIVE_SOURCE, MAX_MESSAGES,
  conversationTurns, conversationTail, selectTurnEnd, turnEndBinding, commandSummary, CLIENT_CHOICE_TOOLS,
  cardOf, responseOf, widgetQuestions, childActivityOf, QUESTION_TOOL,
  subagentTurnsCacheKey, subagentTurnsCacheFile, decodeSubagentTurnsEntry, selectChildFinal, withChildFinals, withLiveVerdicts, LIVE_HOLD_VERDICTS, SUBAGENT_TURNS_URL,
  childTurnOf, CHILD_END_LIVE_SOURCE,
  START_SKEW_MS, END_SKEW_MS, END_EARLY_MS, FRESH_SKEW_MS, MAX_ENTRY_BYTES, MAX_BODY_BYTES, MIN_REFRESH_MS, RETRY_MS,
  MAX_CHILD_ENTRY_BYTES, MAX_CHILD_BODY_BYTES, CHILD_SKEW_MS, DURATION_SKEW_MS };
