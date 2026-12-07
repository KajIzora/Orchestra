'use strict';

/*
 * live_feed_codex_notes.js — Phase-2b codex rollout-tail NOTES adapter (Lane C §7a item 10).
 *
 * codex's hooks carry prompt / tool_start / tool_end / gate / stop, but NOT mid-turn assistant
 * chat text ("notes"). Those live only in the rollout transcript, in one of two shapes (see "TWO
 * ROLLOUT SHAPES" below): a legacy `event_msg`/`agent_message` record, or — what Codex Desktop and
 * every other current surface write — a `response_item` assistant `message` with phase
 * `commentary`. This adapter tails the watch's OWN rollout file, extracts new messages, and appends
 * them as `note` LiveTurnEvents to that task's live ring — lifting a codex cell from T1 (register)
 * to T2 (narrative).
 *
 * Real legacy line shape (signal-lab/codex-plugin/2026-07-11T01-42-34-933Z transcript@done):
 *   { "timestamp": "2026-07-11T01:42:58.286Z", "type": "event_msg",
 *     "payload": { "type": "agent_message", "message": "…", "phase": "commentary", … } }
 * Real paginated line shape (Codex Desktop 0.155.0-alpha.16.3, C20 evidence 2026-09-25):
 *   { "timestamp": "…", "type": "response_item",
 *     "payload": { "type": "message", "role": "assistant", "phase": "commentary",
 *                  "content": [{ "type": "output_text", "text": "…" }], … } }
 *
 * DESIGN RULES (core-implementation-notes.md §5 Seam B + LiveFeedDataRequirements.MD §codex):
 *  - ATTRIBUTION by transcript_path ONLY. codex's hook session_id ≠ the rollout filename id
 *    (lib/codex_picker_from_hooks.js §"codex dedup identity"), so the reliable task↔rollout join
 *    is the watch's own `transcript_path`, which points AT the rollout file. A child file can
 *    embed parent history, so scoped child facts additionally require native own segment/turn
 *    attribution before lifting content or levels; a path join alone is insufficient.
 *  - FAIL SAFE. A missing/unreadable/partial tail yields NO notes and never throws — the cell
 *    just renders one tier lower. The service's synchronous path is never blocked (this adapter
 *    schedules an async tail whose appends land on the NEXT poll, mirroring
 *    createRemoteCodexAgentRolloutCache's sync-get + background-refresh pattern).
 *  - BOUNDED, OFFSET-INCREMENTAL reads. We seek forward from the last byte offset and never
 *    re-read committed bytes (so a re-poll yields no duplicate notes). The first read is capped
 *    to `initialBytes`; any single-poll delta above `maxBytes` is capped and FLAGGED
 *    (growthFlagged) — nothing can grow unboundedly.
 *  - CONFIG FLAG (default ON, see envFlagEnabled): the local tail is proven cheap and bounded
 *    (LiveTestHarness.md: rollout remote-read 385 B/s, post-done growth 0). The flag exists so an
 *    SSH-frugal setup can disable the remote-read cost; when off, this adapter never touches disk.
 *  - DEBOUNCE via lib/poll_guard.js: the per-task tail is wrapped in wrapNonOverlapping (a slow
 *    tail is skipped, not stacked — the "herd" guard), plus a short TTL gate so rapid re-polls
 *    within one cadence do not re-stat.
 *
 * SSH (Phase-3 / Closure-L6): an ssh-sourced codex watch IS now tailed, over the SAME `runSsh`
 * primitive the other remote codex readers use (`tail -c` in codex_tracker.js). Remote reads are
 * last-N-bytes, not local byte-offset resume, so instead of the local offset the remote path keeps
 * a small POSITION cache (the last-seen remote file SIZE — each poll reads only `size - lastSize`
 * new bytes via `tail -c <delta>`, keeping the wire cost ≈ the rollout's growth, ~0.3-0.4 KB/s per
 * codex-2b-notes.md §7) plus a DEDUP cache (`lastNoteMs`, a watermark on note timestamps, so a
 * boundary re-read never re-emits a note). A HOST-EQUALITY guard binds each remote tail to the
 * watch's own host (a note can never attach to the wrong machine's file), and the SAME off-switch
 * (envFlagEnabled) forces ZERO remote reads. server.js passes the runner FACTORY; under
 * ORCHESTRA_TEST_MODE=1 it is never called and ssh is refused (S19); with no runner (or the flag
 * off) the remote path cleanly no-ops. The LIVE byte-rate measurement over ssh is
 * a serialized ssh wave (see docs/.../ClosureCampaign/evidence/l6/codex-ssh-build-notes.md).
 */

const fs = require('fs');
const fsp = fs.promises;
const { CODEX_TURN_ABORTED_SOURCE, codexTurnAbortedAt, markCancelledTurn } = require('./live_feed_turn_outcome');
const os = require('os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  assertAllowedCodexTranscriptPath,
  assertAllowedRemoteCodexTranscriptPath,
  findCodexAgentRolloutPath,
  codexWatchParentThreadIds,
  remoteCodexWorkerRolloutPath,
  rolloutThreadId,
} = require('./codex_tracker');
const { wrapNonOverlapping } = require('./poll_guard');
const { CAPS, clampBlock } = require('./live_turn_normalizer');
const { isChatGptWorkWatch } = require('./watch_attribution');
const { statsFor, recordTaskStats, platformIdForWatch } = require('./live_feed_stats');
const { codexTurnTokenStatsLines, TURN_TOKEN_PLATFORMS } = require('./live_feed_stats/codex');

// Env flag (default ON). Read live so a restart is not required to flip it; the AGY_PRIMARY_DONE
// precedent (server.js) reads at startup, but a live read costs nothing and keeps the flag honest.
const FLAG_ENV = 'ORCHESTRA_LIVEFEED_CODEX_ROLLOUT_NOTES';
const DEFAULT_INITIAL_TAIL_BYTES = 256 * 1024; // bounded first catch-up read (recovers this turn)
const DEFAULT_MAX_DELTA_BYTES = 512 * 1024; // per-poll growth guard (measured turn delta ≪ this)
const DEFAULT_TTL_MS = 1000; // debounce inside the 2s poll cadence
const DEFAULT_MAX_TASKS = 100; // LRU cap on per-task offset state

// Remote (ssh) tail bounds. The first remote read catches up a bounded window from EOF; each later
// read resumes at the exact byte just past the last complete record already read (newline-exact,
// readRemoteRolloutTail), up to the per-poll cap. The caps match the local reader's
// (DEFAULT_INITIAL_TAIL_BYTES / DEFAULT_MAX_DELTA_BYTES) so an ssh task is served the same window as a
// local one; they stay separate options so an ssh-frugal budget can still be tuned.
const DEFAULT_REMOTE_INITIAL_BYTES = DEFAULT_INITIAL_TAIL_BYTES; // one-time first catch-up window from EOF
const DEFAULT_REMOTE_MAX_DELTA_BYTES = DEFAULT_MAX_DELTA_BYTES; // per-poll cap (steady cost ≈ real growth)
const DEFAULT_REMOTE_TIMEOUT_MS = 4000; // ssh exec timeout (mirrors the other remote codex readers)
const DEFAULT_REMOTE_CHILD_LOOKUP_MS = 5000; // an unproven ssh child is looked up again at most this often
const DEFAULT_REMOTE_CHILD_IDLE_MS = 15000; // a finished, caught-up ssh child is re-read at most this often
const REMOTE_CHILD_BACKOFF_BASE_MS = 2000; // per-host back-off after ssh failures: 2 s, 4 s, 8 s …
const REMOTE_CHILD_BACKOFF_MAX_MS = 30000; // … up to this
const REMOTE_SIZE_MARKER = 'ORCH_SZ:'; // first output line of the remote tail command: byte size

/** POSIX single-quote a value for a remote shell command (mirrors codex_tracker.js shellQuote). */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// S19: the reader's ssh runner. An injected `runSsh` (a test's fake) is used as-is. The real runner
// is built from the `createRunSsh` factory server.js passes (createSshRunner), except under
// ORCHESTRA_TEST_MODE=1: then the factory is never called and every ssh command is refused, so no
// test can start an ssh process through this reader (same rule as codexAsyncRemoteRollouts, C19).
const SSH_TEST_MODE_REFUSAL = 'ssh is disabled in test mode';

async function refuseSshInTestMode() {
  throw new Error(SSH_TEST_MODE_REFUSAL);
}

function resolveRunSsh(options) {
  if (typeof options.runSsh === 'function') return options.runSsh;
  if (typeof options.createRunSsh !== 'function') return null;
  if (process.env.ORCHESTRA_TEST_MODE === '1') return refuseSshInTestMode;
  return options.createRunSsh();
}

/** Default flag state: ON unless the env var is explicitly a falsy-off token. */
function envFlagEnabled() {
  return !/^(0|false|no|off)$/i.test(String(process.env[FLAG_ENV] || '').trim());
}

/*
 * TWO ROLLOUT SHAPES (C20). Codex writes a model's mid-turn message in one of two shapes, picked per
 * rollout by `session_meta.history_mode`; a file never holds both (read-only census of 399 local
 * rollouts, 2026-09-25):
 *   legacy     event_msg {type:'agent_message', message, phase}, then its response_item twin.
 *   paginated  NO agent_message. event_msg {type:'item_completed', item:{type:'AgentMessage', …}},
 *              then its response_item twin {type:'message', role:'assistant', phase, content:[
 *              {type:'output_text', text}]}. Codex Desktop (74 of 74 main rollouts in 2026-09),
 *              the CLI and ChatGPT for Chrome write only this today, the plugin 36 of 37 — which is
 *              why Desktop showed no notes.
 * For paginated files the note is read from the response_item twin, not from item_completed: the
 * twin is the record the cold-open history rebuild reads (live_feed_provider_backfill
 * createCodexRolloutParser), so both give the same time and text and the ring's replay key drops the
 * overlap. item_completed is 1–3 ms (sometimes more) earlier than its twin in 46% of 17,261 measured
 * messages, and would have shown each of those twice after a cold open. Only phase 'commentary' is a
 * mid-turn note; the 'final_answer' text is the turn's stop. In a legacy file the twin repeats the
 * agent_message just before it and is skipped, so legacy output is unchanged.
 */

/** Joined text of a response_item message's content blocks (same rule as the history rebuild). */
function codexContentText(content) {
  return (Array.isArray(content) ? content : [])
    .map((block) => {
      if (typeof block === 'string') return block;
      if (!block || typeof block !== 'object') return '';
      if (typeof block.text === 'string') return block.text;
      if (typeof block.content === 'string') return block.content;
      return '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
}

/** A twin-check state object (one per followed file), created or normalized in place. */
function noteTwinState(state) {
  const twin = state && typeof state === 'object' ? state : {};
  if (typeof twin.lastAgentMessageText !== 'string') twin.lastAgentMessageText = '';
  return twin;
}

/**
 * One parsed rollout record → its note text, or '' when the record is not a note (or is the legacy
 * twin of a note already taken). The ONE rule for both shapes above, shared by the parent notes tail
 * and the child narration reader (C20: the child reader used to read agent_message only, so a
 * paginated Desktop child — commentary only — served no narration at all).
 */
function codexNoteTextFromRecord(obj, twin) {
  const payload = obj && obj.payload;
  if (!payload || typeof payload !== 'object') return '';
  if (obj.type === 'event_msg' && payload.type === 'agent_message') {
    const text = clampBlock(typeof payload.message === 'string' ? payload.message : '', CAPS.noteText);
    twin.lastAgentMessageText = text;
    return text;
  }
  if (
    obj.type === 'response_item' &&
    payload.type === 'message' &&
    payload.role === 'assistant' &&
    payload.phase === 'commentary'
  ) {
    const text = clampBlock(codexContentText(payload.content), CAPS.noteText);
    if (text && text === twin.lastAgentMessageText) {
      twin.lastAgentMessageText = '';
      return ''; // the legacy twin of a note already taken
    }
    return text;
  }
  return '';
}

/**
 * Pure: parse `note` LiveTurnEvents from rollout JSONL lines. A note is a legacy `event_msg` with
 * `payload.type === 'agent_message'`, or (paginated rollouts, see above) a `response_item` assistant
 * `message` with `phase === 'commentary'` that is not the twin of the agent_message just before it.
 * Everything else (reasoning, tool calls, user messages, item_completed, token_count, task_complete)
 * is ignored. `sinceMs` drops notes at/before a floor time (the current generation prompt on first
 * read). `state` (optional, mutable, one per followed file) carries the twin check across reads, so
 * a legacy agent_message and its twin split between two polls still make one note. Never throws — a
 * malformed line is skipped.
 */
function codexNotesFromLines(lines, { sinceMs = 0, state = null } = {}) {
  const out = [];
  // A legacy agent_message whose response_item twin is still to come.
  const twin = noteTwinState(state);
  for (const line of Array.isArray(lines) ? lines : []) {
    const t = typeof line === 'string' ? line.trim() : '';
    if (!t) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    const text = codexNoteTextFromRecord(obj, twin);
    if (!text) continue;
    const absMs = Date.parse(obj.timestamp || '') || 0;
    if (sinceMs && absMs && absMs <= sinceMs) continue;
    out.push(absMs ? { abs_ms: absMs, kind: 'note', text } : { kind: 'note', text });
  }
  return out;
}

// Child prompts require a native own receiving/query generation, not the user history
// copied into a worker rollout. State survives the bounded forward-read pages.
function codexChildPromptFromRecord(record, absMs, scope, opts) {
  scope.floorMs = Math.max(scope.floorMs || 0, opts.sinceMs || 0);
  const p = record?.payload;
  if (!p || typeof p !== 'object') return null;
  const childId = opts.expectedChildId;
  const parents = opts.expectedParentIds;
  if (!childId || !Array.isArray(parents) || !parents.length) return null;
  if (record.type === 'session_meta') {
    const spawn = p.source?.subagent?.thread_spawn;
    const parentValues = [p.session_id, p.sessionId, p.parent_thread_id, p.parentThreadId, spawn?.parent_thread_id, spawn?.parentThreadId].filter(v => v != null);
    scope.admitted = p.id === childId && parentValues.length > 0 && parentValues.every(v => parents.includes(v))
      && (!p.thread_id || p.thread_id === childId) && (!p.threadId || p.threadId === childId)
      && !p.invalid_attribution && !p.invalidAttribution
      && [p.host, p.remote_host].filter(v => v != null).every(v => v === (opts.expectedHost || ''));
    const headerLayers = [record, p];
    for (let i = 0; i < headerLayers.length; i++) {
      const value = headerLayers[i];
      if (!value || typeof value !== 'object' || Array.isArray(value) || value.invalid_attribution || value.invalidAttribution) {
        scope.admitted = false; break;
      }
      for (const key of ['metadata', 'internal_chat_message_metadata_passthrough']) if (Object.hasOwn(value, key)) {
        if (!value[key] || typeof value[key] !== 'object' || Array.isArray(value[key]) || headerLayers.length >= 16) scope.admitted = false;
        else headerLayers.push(value[key]);
      }
      for (const key of ['thread_id', 'threadId']) if (Object.hasOwn(value, key) && value[key] !== childId) scope.admitted = false;
      for (const key of ['session_id', 'sessionId', 'parent_thread_id', 'parentThreadId'])
        if (Object.hasOwn(value, key) && !parents.includes(value[key])) scope.admitted = false;
      for (const key of ['host', 'remote_host']) if (Object.hasOwn(value, key) && value[key] !== (opts.expectedHost || '')) scope.admitted = false;
    }
    scope.path = typeof p.agent_path === 'string' ? p.agent_path : spawn?.agent_path || '';
    if (p.agent_path && spawn?.agent_path && p.agent_path !== spawn.agent_path) scope.admitted = false;
    scope.session = p.session_id || parents[0];
    scope.turn = ''; scope.contextTurn = ''; scope.ownTurn = ''; scope.received = false; scope.initial = true;
    scope.seen = new Set();
    return null;
  }
  if (!scope.admitted || !Number.isFinite(absMs) || absMs <= 0) return null;
  // Every explicitly supplied alias must agree; a matching preferred alias does
  // not excuse a contradictory host/session/turn in a metadata layer.
  const layers = [record, p];
  for (let i = 0; i < layers.length; i++) {
    const v = layers[i];
    if (!v || typeof v !== 'object' || Array.isArray(v) || v.invalid_attribution || v.invalidAttribution) return null;
    for (const key of ['metadata', 'internal_chat_message_metadata_passthrough']) if (Object.hasOwn(v, key)) {
      if (!v[key] || typeof v[key] !== 'object' || Array.isArray(v[key]) || layers.length >= 16) return null;
      layers.push(v[key]);
    }
    for (const [keys, expected] of [[['thread_id', 'threadId'], childId], [['session_id', 'sessionId'], scope.session],
      [['host', 'remote_host'], opts.expectedHost || '']])
      for (const key of keys) if (Object.hasOwn(v, key) && v[key] !== expected) return null;
  }
  const stated = layers.flatMap(v => ['turn_id', 'turnId'].filter(k => Object.hasOwn(v, k)).map(k => v[k]));
  if (record.type === 'event_msg' && p.type === 'task_started') {
    if (typeof p.turn_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(p.turn_id) || stated.some(v => v !== p.turn_id)) return null;
    scope.turn = p.turn_id; scope.rootTurn = p.root_turn_id || ''; scope.contextTurn = ''; scope.received = false; scope.turnAt = absMs;
    return null;
  }
  if (!scope.turn || stated.some(v => v !== scope.turn) || absMs < scope.turnAt) return null;
  if (layers.some(v => ['root_turn_id', 'rootTurnId'].some(k => Object.hasOwn(v, k) && v[k] !== scope.rootTurn))) return null;
  if (record.type === 'turn_context') {
    if (p.turn_id === scope.turn) scope.contextTurn = scope.turn;
    return null;
  }
  if (scope.contextTurn !== scope.turn) return null;
  let text = '';
  const initial = scope.initial;
  const incoming = record.type === 'response_item' && p.type === 'agent_message';
  if (incoming) {
    // Native canonical child path is independent of the parent prompt text.
    if (!scope.path || p.recipient !== scope.path || typeof p.author !== 'string' || p.author === scope.path || !stated.length) return null;
    scope.ownTurn = scope.turn;
    scope.received = true;
    scope.initial = false;
    const blocks = Array.isArray(p.content) ? p.content : [];
    // The native NEW_TASK/MESSAGE envelope is structural, not the instruction.
    // Mixed encrypted frames are withheld in full; no envelope-only preview.
    if (p.encrypted_content || blocks.some(b => b?.type === 'encrypted_content' || b?.encrypted_content)) return null;
    text = blocks.filter(b => b?.type === 'input_text' && typeof b.text === 'string'
      && !/^\s*Message Type:\s*(?:NEW_TASK|MESSAGE)\b/.test(b.text)).map(b => b.text).join('\n').trim();
  } else if (scope.ownTurn === scope.turn && stated.length && record.type === 'response_item'
    && p.type === 'message' && p.role === 'user') {
    const kinds = p.internal_chat_message_metadata_passthrough?.content_item_kinds;
    if (!Array.isArray(kinds) || kinds.length !== 1 || kinds[0] !== 'user.text') return null;
    text = codexContentText(p.content);
  } else if (scope.ownTurn === scope.turn && stated.length && record.type === 'event_msg' && p.type === 'user_message') {
    text = typeof p.message === 'string' ? p.message.trim() : '';
  }
  if (!text || /^gAAAAA/.test(text) || /<(?:environment_context|inherited_context|subagent_notification)\b/.test(text)
    || (scope.floorMs && (absMs <= scope.floorMs || scope.turnAt < scope.floorMs))) return null;
  const key = `${scope.turn}\0${require('node:crypto').createHash('sha256').update(text).digest('hex')}`;
  if (scope.seen.has(key)) return null;
  scope.seen.add(key); while (scope.seen.size > 32) scope.seen.delete(scope.seen.values().next().value);
  scope.initial = false;
  const one = text.replace(/\s+/g, ' ').trim();
  return { abs_ms: absMs, kind: 'prompt', text: one.length > 200 ? one.slice(0, 199) + '…' : one,
    native_child_query: true, prompt_origin: 'child', native_child_query_state_reset: !initial,
    native_child_turn_id: scope.turn };
}

// A child rollout may physically contain a copied parent rollout. File/path
// ownership alone does not attribute those embedded records to the child.
function codexChildContentScope(record, absMs, scope, opts, twin) {
  const child=opts.expectedChildId,parents=opts.expectedParentIds,host=opts.expectedHost||'';
  if(!child||!Array.isArray(parents)||!parents.length)return {content:true,header:true,level:record}; // legacy unscoped callers
  const binding=JSON.stringify([child,[...parents].sort(),host]);
  const clear=()=>{scope.turn='';scope.root='';scope.context=null;twin.lastAgentMessageText='';};
  const withdrawLifecycle=()=>{delete scope.lifecycle;};
  if(scope.binding!==binding){for(const k of Object.keys(scope))delete scope[k];scope.binding=binding;clear();}
  scope.floor=Math.max(scope.floor||0,opts.sinceMs||0);
  const p=record.payload;if(!p||typeof p!=='object'||Array.isArray(p))return {};
  const layers=[record,p];
  if(record.type==='session_meta'&&p.source?.subagent?.thread_spawn)layers.push(p.source.subagent.thread_spawn);
  for(let i=0;i<layers.length;i++)for(const key of ['metadata','internal_chat_message_metadata_passthrough'])if(Object.hasOwn(layers[i],key)){
    const v=layers[i][key];if(!v||typeof v!=='object'||Array.isArray(v)||layers.length>=16){clear();withdrawLifecycle();scope.active=false;return {};}
    layers.push(v);
  }
  const values=names=>layers.flatMap(v=>Object.entries(v).filter(([k])=>names.includes(k.replace(/[_-]/g,'').toLowerCase())).map(([,v])=>v));
  const match=(names,expected)=>values(names).every(v=>Array.isArray(expected)?expected.includes(v):v===expected);
  const listMatch=(names,expected)=>values(names).every(v=>typeof expected==='string'&&expected.length>0&&Array.isArray(v)&&v.length>0&&v.every(x=>x===expected));
  const turnValues=values(['turnid','turnuuid','nativeturnid','queryid','nativequeryid','currentturnid','currentqueryid','currentqueryuuid','promptid','nativepromptid','promptuuid','queryuuid']),roots=values(['rootturnid','rootturnuuid','rootqueryid','rootqueryuuid','rootpromptid']);
  const headers=(thread,session)=>layers.every(v=>v&&typeof v==='object'&&!Array.isArray(v)&&!v.invalid_attribution&&!v.invalidAttribution)
    &&match(['threadid','threaduuid','childid','childthreadid','agentid','nativeagentid','subagentid','subagentuuid','nativethreadid'],thread)
    &&match(['sessionid','sessionuuid','nativesessionid','nativesessionuuid','parentsessionid','parentthreadid','parentid','parentagentid','rootthreadid','rootsessionid','forkedfromid'],session)
    &&match(['host','remotehost','hostname','hostid','remotehostid','sourcehost','sourcehostid','executionhost','executionhostid','sshhost','remotehostname','executionhostname'],host)
    &&values(['parenttooluseid','parenttoolcallid']).every(v=>v==null);
  const result={};
  if(record.type==='session_meta'){
    clear();withdrawLifecycle();scope.active=false;scope.legacy=false;
    if(p.id!==child){
      // Only a known parent copy may precede the later own thread selection.
      if(!parents.includes(p.id)||!headers(p.id,parents))scope.anchor=false;
      return result;
    }
    const probe={};codexChildPromptFromRecord(record,absMs,probe,opts);
    const spawn=p.source?.subagent?.thread_spawn;
    scope.anchor=probe.admitted===true&&!turnValues.length&&!roots.length
      &&listMatch(['turnids','turnuuids','currentturnids','queryids','queryuuids','nativequeryids','currentqueryids'],'')&&listMatch(['rootturnids','rootqueryids'],'')&&headers(child,parents)
      &&(!spawn||['parent_thread_id','parentThreadId'].every(k=>!Object.hasOwn(spawn,k)||parents.includes(spawn[k])))
      &&values(['agentpath']).every(v=>v===probe.path);
    if(scope.anchor){scope.session=probe.session;scope.path=probe.path;scope.active=true;scope.legacy=true;result.header=true;}
    return result;
  }
  if(!scope.anchor)return result;
  // Reauthorization must pass the same anchored owner/path fence as content.
  if(!headers(child,scope.session)||!match(['agentpath'],scope.path)){clear();withdrawLifecycle();scope.active=false;return result;}
  if(record.type==='event_msg'&&p.type==='thread_settings_applied'){
    // The selection leaves an inherited segment (a forked parent's or spawner's copied history). Inside the lane's own
    // segment it leaves nothing: an unforked child writes it after its own first task_started and turn_context (Codex
    // 0.166 to 0.169, om-brob-desk-03), and that own turn stays open. Only a scope a copied header closed is cleared.
    if(!(scope.active===true&&scope.turn&&p.thread_id===child))clear();
    scope.legacy=false;
    scope.active=p.thread_id===child&&headers(child,scope.session)&&!turnValues.length&&!roots.length
      &&listMatch(['turnids','turnuuids','currentturnids','queryids','queryuuids','nativequeryids','currentqueryids'],'')&&listMatch(['rootturnids','rootqueryids'],'');
    return result;
  }
  if(!Number.isFinite(absMs)||absMs<=0)return result;
  if(record.type==='event_msg'&&p.type==='task_started'){
    clear();scope.legacy=false;
    if(typeof p.turn_id==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(p.turn_id)&&turnValues.every(v=>v===p.turn_id)&&listMatch(['turnids','turnuuids','currentturnids','queryids','queryuuids','nativequeryids','currentqueryids'],p.turn_id)
      &&listMatch(['rootturnids','rootqueryids'],roots[0]||'')&&roots.every(v=>typeof v==='string'&&v&&v===roots[0])&&Number.isFinite(absMs)&&absMs>0){scope.turn=p.turn_id;scope.root=roots[0]||'';scope.turnAt=absMs;}
    return result;
  }
  if(record.type==='turn_context'){
    if(scope.legacy&&!turnValues.length&&!roots.length&&scope.active){if(!scope.floor||absMs>scope.floor)result.level=record;return result;}
    if(!scope.turn||p.turn_id!==scope.turn||turnValues.some(v=>v!==scope.turn)||!listMatch(['turnids','turnuuids','currentturnids','queryids','queryuuids','nativequeryids','currentqueryids'],scope.turn)||roots.some(v=>typeof v!=='string'||!v||v!==(scope.root||roots[0]))
      ||absMs<scope.turnAt){clear();return result;}
    scope.root=scope.root||roots[0]||'';
    if(!listMatch(['rootturnids','rootqueryids'],scope.root)){clear();return result;}
    scope.context=record;
    if(scope.active&&(!scope.floor||scope.turnAt>=scope.floor)){
      result.level=record;
      // A real own turn/context is lifecycle evidence even when its addressed
      // input is encrypted and correctly yields no displayable prompt.
      if(scope.lifecycle?.native_turn_id!==scope.turn)scope.lifecycle={state:'working',abs_ms:scope.turnAt,native_turn_id:scope.turn};
    }
    return result;
  }
  if(scope.legacy&&scope.active){result.content=!turnValues.length&&!roots.length&&listMatch(['turnids','turnuuids','currentturnids','queryids','queryuuids','nativequeryids','currentqueryids'],'')&&(!scope.floor||absMs>scope.floor);return result;}
  const conflicting=turnValues.some(v=>v!==scope.turn)||!listMatch(['turnids','turnuuids','currentturnids','queryids','queryuuids','nativequeryids','currentqueryids'],scope.turn)||roots.some(v=>v!==scope.root)||!listMatch(['rootturnids','rootqueryids'],scope.root);
  if(!scope.turn||!scope.context||conflicting||absMs<scope.turnAt){
    if(conflicting)clear();return result;
  }
  // An addressed message may itself be copied parent history. Only a native
  // own header/thread selection can leave that inherited segment.
  result.content=scope.active&&(!scope.floor||scope.turnAt>=scope.floor);
  if(result.content&&record.type==='event_msg'&&p.type==='task_complete'&&p.turn_id===scope.turn)
    scope.lifecycle={state:'done',abs_ms:absMs,native_turn_id:scope.turn};
  return result;
}

/**
 * Pure: extract a codex CHILD's parity facts from its OWN worker-rollout records — the per-child
 * analog of codexNotesFromLines. A spawned codex worker writes a full rollout (session_meta,
 * turn_context, event_msg/agent_message narration, task_complete). This lifts a child cell from
 * tools-only to full narrative + header facts:
 *   - notes:    mid-turn child chat text → `note` LiveTurnEvents, in BOTH rollout shapes (the
 *               legacy event_msg/agent_message, and the paginated response_item assistant message
 *               with phase 'commentary' that Codex Desktop 0.155+ children write — C20), through
 *               the same codexNoteTextFromRecord the parent tail uses, twin check included
 *   - nickname: session_meta …thread_spawn.agent_nickname ("Carver") — the child's title/name
 *   - role:     session_meta …thread_spawn.agent_role ("worker")
 *   - model:    turn_context.model (per-child, independent of the parent)
 *   - effort:   turn_context.effort ("low"/"medium") — the explicit reasoning-effort knob
 * `entries` = [{ absMs, record }] (bank subagent_transcripts shape) OR raw records via the lines
 * helper below. `sinceMs` drops notes at/before a floor (the current generation prompt). `state`
 * (optional, one per followed child file) carries the twin check across incremental reads. Never
 * throws; unknown records are ignored; header fields absent-honest ('' when the record is missing).
 * A 'final_answer' message is the child's stop text, not a note, so it is never read here.
 */
// New lifecycle behavior and its privacy projection share this selected family.
// Surface-less/CLI/Desktop/Work legacy readers keep their previous behavior.
function codexPluginChildLifecycleWatch(w) {
  if(!w||w.kind!=='ide_agent'||w.provider!=='codex'||w.surface!=='plugin'||w.source!=='local')return false;
  // Normal local watch DTOs use null as well as absent/empty host. Preserve
  // that canonical absence without coercing false, numbers or foreign strings.
  return [w.host,w.remote_host].every(v=>v===undefined||v===null||v==='');
}

// Shared live/replay application of an already source-parsed own child fact.
// The caller still owns source/currentness admission; a recorded state DTO is
// never fed here. Source time wins over older buffered Stop, never later gates.
function observeCodexChildLifecycle(ring,taskId,agentId,facts,current=()=>true) {
  if(!facts?.lifecycle||!current())return false;
  const obs=ring.subagentSnapshot(taskId).find(a=>a.id===agentId),life=facts.lifecycle;
  if(!obs||!['working','done'].includes(obs.state)||!Number.isFinite(life.abs_ms)
    ||Number.isFinite(obs.last_ms)&&life.abs_ms<=obs.last_ms||!['working','done'].includes(life.state)||!current())return false;
  ring.observeSubagent(taskId,{id:agentId,state:life.state,abs_ms:life.abs_ms});return true;
}

function codexChildFactsFromRecords(entries, { sinceMs = 0, state = null, expectedChildId, expectedParentIds, expectedHost = '' } = {}) {
  const notes = [];
  const prompts = [];
  const promptState = state && typeof state === 'object' ? (state.childPromptScope ||= {}) : {};
  const contentState = state && typeof state === 'object' ? (state.childContentScope ||= {}) : {};
  const contentBinding = JSON.stringify([expectedChildId, Array.isArray(expectedParentIds) ? [...expectedParentIds].sort() : expectedParentIds, expectedHost]);
  if(contentState.binding && contentState.binding !== contentBinding)for(const key of Object.keys(promptState))delete promptState[key];
  let nickname = '';
  let role = '';
  let model = '';
  let effort = '';
  let effortCleared = false;
  let levelsAbsMs = 0;
  const twin = noteTwinState(state);
  // An unscoped (legacy) read names the child from the file's first header, its own: a later header is a fork's copy of the
  // spawner's, which names the spawner (a nested child's names its spawning child, om-nest-desk-01; a direct child's the
  // root, which states no nickname or role).
  const unscoped = !expectedChildId || !Array.isArray(expectedParentIds) || !expectedParentIds.length;
  const legacyHeader = unscoped && state && typeof state === 'object' ? (state.childLegacyHeader ||= {}) : {};
  for (const e of Array.isArray(entries) ? entries : []) {
    const record = e && typeof e === 'object' ? e.record : null;
    if (!record || typeof record !== 'object') continue;
    const absMs = Number.isFinite(e.absMs) ? e.absMs : Date.parse(record.timestamp || '') || 0;
    const prompt = codexChildPromptFromRecord(record, absMs, promptState, { sinceMs, expectedChildId, expectedParentIds, expectedHost });
    if (prompt) prompts.push(prompt);
    const own = codexChildContentScope(record, absMs, contentState, { sinceMs, expectedChildId, expectedParentIds, expectedHost }, twin);
    if (record.type === 'session_meta' && own.header) {
      if (unscoped) { if (legacyHeader.seen) continue; legacyHeader.seen = true; }
      const p = record.payload && typeof record.payload === 'object' ? record.payload : {};
      const spawn = p.source && p.source.subagent && p.source.subagent.thread_spawn;
      const nick = String((spawn && spawn.agent_nickname) || p.agent_nickname || '').trim();
      const rl = String((spawn && spawn.agent_role) || p.agent_role || '').trim();
      if (nick) nickname = nick;
      if (rl) role = rl;
    } else if (own.level && own.level.type === 'turn_context') {
      const p = own.level.payload && typeof own.level.payload === 'object' ? own.level.payload : own.level;
      levelsAbsMs = Date.parse(own.level.timestamp || '') || absMs;
      if (typeof p.model === 'string' && p.model.trim()) {
        if (model && model !== p.model.trim()) { effort = ''; effortCleared = true; }
        model = p.model.trim();
      }
      if (typeof p.effort === 'string' && p.effort.trim()) { effort = p.effort.trim(); effortCleared = false; }
    } else if (own.content) {
      const text = codexNoteTextFromRecord(record, twin);
      if (!text) continue;
      if (sinceMs && absMs && absMs <= sinceMs) continue;
      notes.push(absMs ? { abs_ms: absMs, kind: 'note', text } : { kind: 'note', text });
    }
  }
  const lifecycle=expectedChildId&&contentState.active&&contentState.context&&contentState.lifecycle?.native_turn_id===contentState.turn
    &&(!contentState.floor||contentState.turnAt>=contentState.floor)?contentState.lifecycle:null;
  return { notes, prompts, nickname, role, model, effort, ...(lifecycle?{lifecycle:{...lifecycle}}:{}), ...(levelsAbsMs ? { levels_abs_ms: levelsAbsMs } : {}), ...(effortCleared ? { effort_cleared: true } : {}) };
}

// ---- A child lane's OWN folder, context and reported turn interval (Codex Desktop / CLI) ----------
// Displayed claims child_location_context and child_duration (2026-10-26), with the strictness of the
// Work-local projection (lib/live_feed_work_rollout.js workChildOwnMetadata). A spawned worker's rollout
// opens with its OWN header (session_meta: id = the child; parent_thread_id / thread_spawn.parent_thread_id
// / session_id = the watched parent). On the 0.162+ builds (Codex Desktop 26.1007-26.1016, codex-cli
// 0.162.1) it then carries the parent's FORKED history: the parent's header, the root turn's task_started
// and turn_context (the PARENT's cwd) and readings. Only the worker's own turns count: a task_started of a
// turn nested in a root turn (turn_id and root_turn_id both stated and different; a turn_attribution, when
// present, agreeing), at or after the current generation's floor, confirmed by a turn_context of that same
// turn. Within the own turn: its turn_context cwd, its token_count context reading (the root's
// interpretation, lib/live_feed_stats/codex.js codexContextUsedTokens) and its task_complete duration_ms.
// Every alias a record states must agree (thread = the child, session = a parent id, turn = the own turn,
// root turn = the own turn's root, host = the watch's host). A first record that is not this child's own
// header, or any foreign header, refuses the file; a parent header (the fork) suspends attribution until
// the worker's next own turn. A nested lane spawned with forked history (Codex Desktop core
// 0.169.0-alpha.11.1, om-nest-desk-01) restates its SPAWNER's history instead: the spawner's own header (a
// sub-agent's header, naming its own parent), the root turn of the spawner's fork, then the spawner's own
// turn, nested in the root turn like the lane's own, with its turn_context (the spawner's folder), up to the
// spawn, closed by a turn_aborted. That turn is the spawner's, so after a restated sub-agent header nothing
// is attributed until the lane's own thread selection (thread_settings_applied naming this thread), which
// opens the lane's own history right before its own first turn; the codex content scope above leaves the
// inherited segment the same way. Each row is tagged CODEX_CHILD_METADATA_SOURCE and carries the child's own
// turn and the record's own clock; lib/live_feed_service.js applyChildOwnMetadata serves only those rows
// of the lane's own id. The values ride under child_own_* keys, which nothing else folds into a lifecycle.
const CODEX_CHILD_METADATA_SOURCE = 'codex-native-own-child-rollout';
// The platforms whose lanes serve it (lib/live_feed_stats.js platformIdForWatch; the selected routes).
const CODEX_CHILD_METADATA_PLATFORMS = Object.freeze(['codex', 'codex-desktop']);
const CODEX_OWN_NATIVE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const MAX_CHILD_REPORTED_TURN_MS = 7 * 86400000;
const codexChildOwnPath = value => typeof value === 'string' && value.startsWith('/') && Buffer.byteLength(value) <= 4096
  && !/[\x00-\x1f\x7f]/.test(value) ? value : '';

// Every alias the record (and its nested metadata layers) states agrees with this child's own turn.
function codexOwnChildRecordAgrees(record, childId, parents, turn, rootTurn, host) {
  const layers = [record, record && record.payload];
  for (let i = 0; i < layers.length; i++) {
    const v = layers[i];
    if (!v || typeof v !== 'object' || Array.isArray(v) || v.invalid_attribution || v.invalidAttribution) return false;
    for (const key of ['metadata', 'internal_chat_message_metadata_passthrough']) if (Object.hasOwn(v, key)) {
      if (!v[key] || typeof v[key] !== 'object' || Array.isArray(v[key]) || layers.length >= 16) return false;
      layers.push(v[key]);
    }
    for (const key of ['thread_id', 'threadId']) if (Object.hasOwn(v, key) && v[key] !== childId) return false;
    for (const key of ['session_id', 'sessionId']) if (Object.hasOwn(v, key) && !parents.includes(v[key])) return false;
    for (const key of ['turn_id', 'turnId']) if (Object.hasOwn(v, key) && v[key] !== turn) return false;
    for (const key of ['root_turn_id', 'rootTurnId']) if (Object.hasOwn(v, key) && v[key] !== rootTurn) return false;
    for (const key of ['host', 'remote_host', 'remoteHost']) if (Object.hasOwn(v, key) && (v[key] || '') !== host) return false;
  }
  return true;
}

// This child's own header naming one of the watched parent's ids as its spawning parent.
function codexOwnChildHeader(record, childId, parents, host) {
  const p = record && record.payload;
  if (!p || typeof p !== 'object' || Array.isArray(p) || p.id !== childId) return '';
  const spawn = p.source && typeof p.source === 'object' && p.source.subagent && p.source.subagent.thread_spawn;
  const stated = [p.parent_thread_id, p.parentThreadId, spawn && spawn.parent_thread_id, spawn && spawn.parentThreadId].filter(v => v != null);
  const all = stated.concat([p.session_id, p.sessionId].filter(v => v != null));
  if (!stated.length || !all.every(v => typeof v === 'string' && parents.includes(v)) || new Set(stated).size !== 1) return '';
  if (p.thread_source != null && p.thread_source !== 'subagent') return '';
  const layers = [record, p];
  for (let i = 0; i < layers.length; i++) {
    const v = layers[i];
    if (!v || typeof v !== 'object' || Array.isArray(v) || v.invalid_attribution || v.invalidAttribution) return '';
    for (const key of ['metadata', 'internal_chat_message_metadata_passthrough']) if (Object.hasOwn(v, key)) {
      if (!v[key] || typeof v[key] !== 'object' || Array.isArray(v[key]) || layers.length >= 16) return '';
      layers.push(v[key]);
    }
    for (const key of ['thread_id', 'threadId']) if (Object.hasOwn(v, key) && v[key] !== childId) return '';
    for (const key of ['session_id', 'sessionId', 'parent_thread_id', 'parentThreadId'])
      if (Object.hasOwn(v, key) && !parents.includes(v[key])) return '';
    for (const key of ['host', 'remote_host', 'remoteHost']) if (Object.hasOwn(v, key) && (v[key] || '') !== host) return '';
  }
  return stated[0];
}

/**
 * Pure: the own-metadata rows a child's worker-rollout records state (see above). `state` (one per
 * followed child file) carries the admission and own-turn scope across incremental reads; `sinceMs` is
 * the current generation's floor (an own turn that began before it states nothing here). Only the newest
 * context reading of a batch becomes a row. Never throws; [] without the expected child and parents.
 */
function codexChildOwnMetadataFromRecords(entries, { sinceMs = 0, state = null, expectedChildId, expectedParentIds, expectedHost = '' } = {}) {
  const rows = [];
  const childId = typeof expectedChildId === 'string' ? expectedChildId : '';
  const parents = (Array.isArray(expectedParentIds) ? expectedParentIds : []).filter(v => typeof v === 'string' && v);
  if (!childId || !parents.length) return rows;
  const scope = state && typeof state === 'object' ? (state.childOwnMetadataScope ||= {}) : {};
  scope.floorMs = Math.max(scope.floorMs || 0, Number.isFinite(sinceMs) && sinceMs > 0 ? sinceMs : 0);
  const host = typeof expectedHost === 'string' ? expectedHost : '';
  const { codexContextUsedTokens } = require('./live_feed_stats/codex');
  let newestUsage = null;
  const row = (at, record, extra) => ({ kind: 'meta', abs_ms: at, agent_id: childId, child_own_metadata_source: CODEX_CHILD_METADATA_SOURCE,
    child_own_thread_id: childId, child_own_metadata_record: record, child_own_turn: scope.turn,
    child_own_metadata_stated_at: new Date(at).toISOString(), ...extra });
  for (const e of Array.isArray(entries) ? entries : []) {
    if (scope.refused) break;
    const record = e && typeof e === 'object' ? e.record : null;
    if (!record || typeof record !== 'object' || Array.isArray(record)) { if (!scope.header) scope.refused = true; continue; }
    const p = record.payload;
    if (!p || typeof p !== 'object' || Array.isArray(p)) { if (!scope.header) scope.refused = true; continue; }
    const at = nativeRecordMs(record);
    if (record.type === 'session_meta') {
      const own = codexOwnChildHeader(record, childId, parents, host);
      if (!scope.header) {
        scope.header = true;
        if (!own) { scope.refused = true; break; }
        scope.parent = own;
      } else if (!own && !(typeof p.id === 'string' && parents.includes(p.id))) { scope.refused = true; break; }
      // Own header again, or the parent's (its forked history follows): nothing is attributed until an own turn. A
      // restated sub-agent's header (a nested lane's spawner, which names its own parent) is followed by that sub-agent's
      // own turns: nothing is attributed until this lane's own thread selection.
      if (!own && (p.parent_thread_id != null || p.parentThreadId != null || (p.source && typeof p.source === 'object' && p.source.subagent != null)))
        scope.awaitingSelection = true;
      scope.turn = ''; scope.rootTurn = ''; scope.candidate = ''; scope.candidateRoot = ''; scope.ended = false;
      continue;
    }
    if (!scope.header) { scope.refused = true; break; } // the file must open with this child's own header
    if (scope.awaitingSelection) {
      if (record.type === 'event_msg' && p.type === 'thread_settings_applied' && p.thread_id === childId
        && codexOwnChildRecordAgrees(record, childId, parents, '', '', host)) scope.awaitingSelection = false;
      continue;
    }
    if (record.type === 'event_msg' && p.type === 'task_started') {
      scope.turn = ''; scope.rootTurn = ''; scope.candidate = ''; scope.candidateRoot = ''; scope.ended = false;
      const turn = p.turn_id, root = p.root_turn_id, ta = p.turn_attribution;
      const attributed = ta == null || (typeof ta === 'object' && !Array.isArray(ta)
        && (ta.turn_id == null || ta.turn_id === turn) && (ta.root_turn_id == null || ta.root_turn_id === root));
      if (typeof turn === 'string' && typeof root === 'string' && CODEX_OWN_NATIVE_ID.test(turn) && CODEX_OWN_NATIVE_ID.test(root)
        && turn !== root && attributed && at && (!scope.floorMs || at >= scope.floorMs)
        && codexOwnChildRecordAgrees(record, childId, parents, turn, root, host)) {
        scope.candidate = turn; scope.candidateRoot = root;
      }
      continue;
    }
    if (record.type === 'turn_context') {
      const confirms = !!scope.candidate && p.turn_id === scope.candidate
        && codexOwnChildRecordAgrees(record, childId, parents, scope.candidate, scope.candidateRoot, host);
      const restates = !confirms && !!scope.turn && !scope.ended && p.turn_id === scope.turn
        && codexOwnChildRecordAgrees(record, childId, parents, scope.turn, scope.rootTurn, host);
      if (confirms) { scope.turn = scope.candidate; scope.rootTurn = scope.candidateRoot; scope.ended = false; }
      scope.candidate = ''; scope.candidateRoot = '';
      if (!confirms && !restates) { scope.turn = ''; scope.rootTurn = ''; continue; } // another turn's context
      const cwd = codexChildOwnPath(p.cwd);
      if (cwd && at) rows.push(row(at, 'turn_context', { child_own_cwd: cwd }));
      continue;
    }
    if (!scope.turn || scope.ended || !at || !codexOwnChildRecordAgrees(record, childId, parents, scope.turn, scope.rootTurn, host)) continue;
    if (record.type !== 'event_msg') continue;
    if (p.type === 'token_count' && p.info && typeof p.info === 'object' && !Array.isArray(p.info)) {
      const used = codexContextUsedTokens(p.info.last_token_usage), windowTokens = p.info.model_context_window;
      const usage = {};
      if (Number.isSafeInteger(used) && used > 0) usage.context_used_tokens = used;
      if (Number.isSafeInteger(windowTokens) && windowTokens > 0) usage.context_window_tokens = windowTokens;
      if (Object.keys(usage).length) newestUsage = row(at, 'token_count',
        { child_own_usage: { ...usage, source: 'codex-rollout', stated_at: new Date(at).toISOString() } });
    } else if (p.type === 'task_complete') {
      if (p.turn_id === scope.turn && Number.isSafeInteger(p.duration_ms) && p.duration_ms >= 0 && p.duration_ms <= MAX_CHILD_REPORTED_TURN_MS) {
        rows.push(row(at, 'task_complete', { reported_turn_duration_ms: p.duration_ms,
          reported_turn_duration_source: 'native-own-child-reported-turn-duration',
          reported_turn_duration_semantics: 'native-reported-turn-interval',
          reported_turn_duration_provenance: { source: CODEX_CHILD_METADATA_SOURCE, native_record: 'task_complete',
            child_thread_id: childId, child_turn_id: scope.turn, root_turn_id: scope.rootTurn, parent_thread_id: scope.parent,
            completed_at: new Date(at).toISOString() } }));
      }
      scope.ended = true;
    } else if (p.type === 'turn_aborted') scope.ended = true;
  }
  // The newest reading of the batch, in its own time order among the rows.
  if (newestUsage) {
    const index = rows.findIndex(r => r.abs_ms > newestUsage.abs_ms);
    if (index < 0) rows.push(newestUsage); else rows.splice(index, 0, newestUsage);
  }
  return rows;
}

// ---- A nested lane: a sub-agent's own sub-agent (hold-v2 "Nested sub-agents", the nested-children decision) ---------
// codex-cli 0.169.0 (om-nest-cli-01, 2026-11-16) lets a child spawn its own sub-agent. The grandchild's own header
// names its spawning child as parent (parent_thread_id and thread_spawn.parent_thread_id; thread_spawn.depth 2,
// agent_path /root/<child>/<name>) and the watched root as its session_id; its hooks carry the root's session_id and
// its own agent_id, so it is already a lane of the root's row. The worker-rollout readers above admit a file whose own
// header names one of the expected parents; a nested lane's expected parents are the watched root's ids plus its own
// spawning lane, when that lane is a lane of this watch whose own header was admitted (the chain reaches the root).
//
// codexChildLineage(header, childId, rootIds, host, laneLineage) -> { parent: null, depth: 1 } (a direct child),
//   { parent, depth } (a nested lane of `parent`), { refused: true } (as before: the readers refuse the file), or null
//   while the parent lane's own header has not been read yet (decided on a later poll). laneLineage(id) returns
//   undefined when `id` is not a lane of this watch, else that lane's own lineage (null: not read yet).
function codexChildLineage(record, childId, rootIds, host, laneLineage) {
  const p = record && record.type === 'session_meta' && record.payload && typeof record.payload === 'object'
    && !Array.isArray(record.payload) ? record.payload : null;
  const roots = (Array.isArray(rootIds) ? rootIds : []).filter(v => typeof v === 'string' && v);
  if (!p || !childId || p.id !== childId || !roots.length) return { refused: true };
  if (codexOwnChildHeader(record, childId, roots, host)) return { parent: null, depth: 1 };
  const spawn = p.source && typeof p.source === 'object' && p.source.subagent && p.source.subagent.thread_spawn;
  const stated = [...new Set([p.parent_thread_id, p.parentThreadId, spawn && spawn.parent_thread_id, spawn && spawn.parentThreadId]
    .filter(v => v != null))];
  const sessions = [p.session_id, p.sessionId].filter(v => v != null);
  if (stated.length !== 1 || typeof stated[0] !== 'string' || !stated[0] || stated[0] === childId || roots.includes(stated[0])
    || !sessions.length || !sessions.every(v => roots.includes(v))) return { refused: true };
  const parent = typeof laneLineage === 'function' ? laneLineage(stated[0]) : undefined;
  if (parent === null) return null;
  if (!parent || parent.refused || !Number.isSafeInteger(parent.depth) || parent.depth < 1) return { refused: true };
  if (codexOwnChildHeader(record, childId, [...roots, stated[0]], host) !== stated[0]) return { refused: true };
  return { parent: stated[0], depth: parent.depth + 1 };
}

/** The own-metadata row a nested lane's own header states: its spawning parent lane, at the header's own clock. */
function codexChildParentLinkRow(childId, parentId, atMs) {
  return { kind: 'meta', abs_ms: atMs, agent_id: childId, child_own_metadata_source: CODEX_CHILD_METADATA_SOURCE,
    child_own_thread_id: childId, child_own_metadata_record: 'session_meta', child_own_turn: '',
    child_own_metadata_stated_at: new Date(atMs).toISOString(), child_own_parent_thread_id: parentId };
}

/** codexChildOwnMetadataFromRecords over raw JSONL LINES (the live worker-rollout tail source). */
function codexChildOwnMetadataFromLines(lines, opts = {}) {
  const entries = [];
  for (const line of Array.isArray(lines) ? lines : []) {
    const t = typeof line === 'string' ? line.trim() : '';
    if (!t) continue;
    let record;
    try { record = JSON.parse(t); } catch { record = null; } // unreadable before the header refuses the file
    entries.push({ record });
  }
  return codexChildOwnMetadataFromRecords(entries, opts);
}


// Native Chrome children are identified by their parent's typed SubAgentActivity,
// then independently by their OWN complete rollout header and query. A tool's
// canonical task name is corroboration, never a path-to-UUID alias.
const CHROME_CHILD_SOURCE = 'codex-native-chrome-child-rollout';
const NATIVE_UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const NATIVE_AGENT_PATH = /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+){0,15}$/;
const CHROME_SNAPSHOT_BYTES = 1024 * 1024;
const CHROME_SNAPSHOT_RECORDS = 5000;
function nativeRecordMs(record) {
  const value = record?.timestamp;
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT.*Z$/.test(value) && Number.isFinite(Date.parse(value)) ? Date.parse(value) : 0;
}
function nativeAliasesAgree(record, { thread, session, parent, turn, rootTurn } = {}) {
  const layers = [record, record?.payload];
  for (let i = 0; i < layers.length; i++) {
    const v = layers[i];
    if (!v || typeof v !== 'object' || Array.isArray(v) || v.invalid_attribution || v.invalidAttribution) return false;
    for (const k of ['metadata','internal_chat_message_metadata_passthrough']) if (Object.hasOwn(v,k)) {
      if (!v[k] || typeof v[k] !== 'object' || Array.isArray(v[k]) || layers.length >= 16) return false;
      layers.push(v[k]);
    }
    for (const [keys,expected] of [[['thread_id','threadId'],thread],[['session_id','sessionId'],session],
      [['parent_thread_id','parentThreadId'],parent],[['turn_id','turnId'],turn],[['root_turn_id','rootTurnId'],rootTurn]])
      for (const key of keys) if (Object.hasOwn(v,key) && expected !== undefined && v[key] !== expected) return false;
    for (const key of ['host','remote_host','remoteHost']) if (Object.hasOwn(v,key) && v[key] !== '') return false;
  }
  return true;
}
function nativeCompleteRecords(records){return Array.isArray(records)&&records.every(r=>r&&typeof r==='object'&&!Array.isArray(r)
  &&r.payload&&typeof r.payload==='object'&&!Array.isArray(r.payload));}
function codexChromeNativeParentScope(records, expected = {}) {
  if (!nativeCompleteRecords(records) || !records.length || records.length > CHROME_SNAPSHOT_RECORDS || !NATIVE_UUID.test(expected.parentId || '')) return null;
  const headers = records.filter(r => r?.type === 'session_meta');
  if (headers.length !== 1 || records[0] !== headers[0]) return null;
  const h = headers[0].payload;
  if (h?.id !== expected.parentId || h.originator !== 'codex-chrome-extension-sidepanel' || h.source !== 'vscode'
    || h.thread_source !== 'user' || (Object.hasOwn(h,'agent_path') && !NATIVE_AGENT_PATH.test(h.agent_path || ''))
    || !nativeAliasesAgree(headers[0],{thread:h.id,session:h.id,parent:h.id})) return null;
  const start = records.findLast(r => r.type === 'event_msg' && r.payload?.type === 'task_started');
  const turn = start?.payload?.turn_id, at = nativeRecordMs(start);
  if (!NATIVE_UUID.test(turn || '') || !at || start.payload.root_turn_id !== turn
    || !nativeAliasesAgree(start,{thread:h.id,session:h.id,parent:h.id,turn,rootTurn:turn})) return null;
  const segment = records.slice(records.indexOf(start));
  const contexts = segment.filter(r=>r.type==='turn_context');
  if (!contexts.length || !contexts.every(r=>r.payload.turn_id===turn&&r.payload.root_turn_id===turn
    &&nativeAliasesAgree(r,{thread:h.id,session:h.id,parent:h.id,turn,rootTurn:turn}))) return null;
  const user = segment.find(r=>r.type==='response_item'&&r.payload?.type==='message'&&r.payload.role==='user'
    &&r.payload.internal_chat_message_metadata_passthrough?.content_item_kinds?.includes('user.text'));
  if (!user || !nativeAliasesAgree(user,{thread:h.id,session:h.id,parent:h.id,turn,rootTurn:turn})) return null;
  const userAt = nativeRecordMs(user);
  if (!userAt || userAt < at || expected.parentPromptMs !== userAt) return null;
  const candidates = [];
  for (const record of segment) {
    const p=record.payload,item=p?.item;
    if (record.type!=='event_msg'||p?.type!=='item_completed'||item?.type!=='SubAgentActivity'||item.kind!=='started') continue;
    if (!nativeAliasesAgree(record,{thread:h.id,session:h.id,parent:h.id,turn,rootTurn:turn}) || p.thread_id!==h.id||p.turn_id!==turn
      ||!NATIVE_UUID.test(item.agent_thread_id||'')||typeof item.id!=='string'||!/^[-A-Za-z0-9_:]{1,256}$/.test(item.id)
      ||!NATIVE_AGENT_PATH.test(item.agent_path||'')||item.agent_path.length>512||(h.agent_path&&!item.agent_path.startsWith(h.agent_path+'/'))
      ||!Number.isSafeInteger(p.started_at_ms)||p.started_at_ms<=0||p.started_at_ms!==nativeRecordMs(record)||p.completed_at_ms!==p.started_at_ms||p.started_at_ms<userAt) return null;
    const calls=segment.filter(r=>r.type==='response_item'&&r.payload?.type==='function_call'&&r.payload.call_id===item.id);
    const results=segment.filter(r=>r.type==='response_item'&&r.payload?.type==='function_call_output'&&r.payload.call_id===item.id);
    if (calls.length!==1||results.length!==1||calls[0].payload.name!=='spawn_agent'||calls[0].payload.namespace!=='collaboration'
      ||![calls[0],results[0]].every(r=>nativeAliasesAgree(r,{thread:h.id,session:h.id,parent:h.id,turn,rootTurn:turn}))) return null;
    let output;try{output=JSON.parse(results[0].payload.output);}catch{return null;}
    if (output?.task_name!==item.agent_path||output?.error||results[0].payload.success===false) return null;
    if (candidates.some(c=>c.childId===item.agent_thread_id||c.callId===item.id||c.agentPath===item.agent_path)) return null;
    if(candidates.length>=16)return null;
    candidates.push({childId:item.agent_thread_id,agentPath:item.agent_path,callId:item.id,startedMs:p.started_at_ms});
  }
  return {parentId:h.id,parentPath:h.agent_path,parentTurn:turn,parentStartedMs:at,parentPromptMs:userAt,candidates};
}
function codexChromeNativeChildProjection(records, scope, candidate) {
  if (!scope||!candidate||!nativeCompleteRecords(records)||!records.length||records.length>CHROME_SNAPSHOT_RECORDS) return null;
  const headers=records.filter(r=>r?.type==='session_meta');if(headers.length!==1||records[0]!==headers[0])return null;
  const h=headers[0].payload,spawn=h?.source?.subagent?.thread_spawn;
  if (h?.id!==candidate.childId||h.originator!=='codex-chrome-extension-sidepanel'||spawn?.parent_thread_id!==scope.parentId
    ||h.parent_thread_id!==scope.parentId||h.session_id!==scope.parentId||h.agent_path!==candidate.agentPath||spawn.agent_path!==candidate.agentPath
    ||!nativeAliasesAgree(headers[0],{thread:h.id,session:scope.parentId,parent:scope.parentId})) return null;
  const starts=records.filter(r=>r.type==='event_msg'&&r.payload?.type==='task_started'
    &&r.payload.root_turn_id===scope.parentTurn&&nativeRecordMs(r)>=candidate.startedMs);
  // Multiple same-parent resumes require a separately qualified native turn
  // transition; an initial spawn is never silently reused as a later query.
  if(starts.length!==1)return null;
  const start=starts[0],turn=start.payload.turn_id,at=nativeRecordMs(start);if(!NATIVE_UUID.test(turn||'')||!at)return null;
  const segment=records.slice(records.indexOf(start));
  if(!segment.every(r=>nativeRecordMs(r)>=at&&nativeAliasesAgree(r,{thread:h.id,session:scope.parentId,parent:scope.parentId,turn,rootTurn:scope.parentTurn})))return null;
  const contexts=segment.filter(r=>r.type==='turn_context');if(!contexts.length||contexts.some(r=>r.payload.turn_id!==turn||r.payload.root_turn_id!==scope.parentTurn
    ||(r.payload.model!==undefined&&(typeof r.payload.model!=='string'||r.payload.model.length>256))
    ||(r.payload.effort!==undefined&&(typeof r.payload.effort!=='string'||r.payload.effort.length>32))
    ||(r.payload.collaboration_mode?.settings?.model!==undefined&&r.payload.collaboration_mode.settings.model!==r.payload.model)
    ||(r.payload.reasoning_effort!==undefined&&r.payload.effort!==undefined&&r.payload.reasoning_effort!==r.payload.effort)))return null;
  const terminal=segment.filter(r=>r.type==='event_msg'&&r.payload?.type==='task_complete');
  if(terminal.length>1||terminal.some(r=>r.payload.turn_id!==turn))return null;
  const filtered=segment.filter(r=>r.payload?.role!=='user'&&!(r.type==='event_msg'&&r.payload?.type==='user_message')&&r.payload?.type!=='agent_message');
  const parsed=require('./live_feed_provider_backfill').parseCodexRollout(filtered.map(r=>JSON.stringify(r)).join('\n'));
  const events=parsed.entries.map(entry=>{
    const event={...entry.event},native=filtered[entry.source_order-1]?.payload;
    if(event.kind==='tool_start'||event.kind==='tool_end'){
      if(typeof native?.call_id==='string'&&native.call_id.length<=256)event.native_call_id=native.call_id;
      // Native output existence does not prove success on every tool schema.
      if(event.kind==='tool_end'&&typeof native?.success!=='boolean')delete event.ok;
    }
    return event;
  }).filter(e=>['tool_start','tool_end','note','meta'].includes(e.kind)
    ||e.kind==='stop'&&terminal.length===1&&e.abs_ms===nativeRecordMs(terminal[0]));
  // Only explicit same-query native final text can enrich the terminal. The
  // shared parent's parser deliberately has a narration fallback; children do not.
  const explicitFinal=segment.findLast(r=>r.type==='response_item'&&r.payload?.type==='message'
    &&r.payload.role==='assistant'&&r.payload.phase==='final_answer');
  const terminalText=terminal[0]?.payload?.last_agent_message;
  const finalText=typeof terminalText==='string'?terminalText:
    (explicitFinal?.payload.content||[]).filter(b=>b?.type==='output_text'&&typeof b.text==='string').map(b=>b.text).join('\n');
  for(const event of events) if(event.kind==='stop')event.text=clampBlock(finalText,CAPS.stopText);
  const query=turn;
  const binding=require('node:crypto').createHash('sha256').update(JSON.stringify([scope.parentId,scope.parentTurn,h.id,query,candidate.agentPath,candidate.callId])).digest('hex');
  const ownStart={kind:'meta',abs_ms:at,native_child_turn_id:turn,native_child_start:true,model_cleared:true,effort_cleared:true};
  const out=[ownStart,...events].map(event=>({...event,agent_id:h.id,source:CHROME_CHILD_SOURCE,codex_chrome_child_binding:binding,
    native_parent_turn_id:scope.parentTurn,native_child_turn_id:turn}));
  // Do not silently clip calls or manufacture complete counts from a partial
  // projection. An over-window source is withheld until bounded paging is proved.
  if(out.length>300)return null;
  return{childId:h.id,agentPath:candidate.agentPath,nickname:clampBlock(spawn.agent_nickname||h.agent_nickname||'',200),role:clampBlock(spawn.agent_role||h.agent_role||'',200),
    childTurn:query,startedMs:at,binding,events:out,terminalMs:terminal.length?nativeRecordMs(terminal[0]):0};
}

/** codexChildFactsFromRecords over raw JSONL LINES (the live worker-rollout tail source). */
function codexChildFactsFromLines(lines, opts = {}) {
  const entries = [];
  for (const line of Array.isArray(lines) ? lines : []) {
    const t = typeof line === 'string' ? line.trim() : '';
    if (!t) continue;
    let record;
    try {
      record = JSON.parse(t);
    } catch {
      continue;
    }
    entries.push({ absMs: Date.parse((record && record.timestamp) || '') || 0, record });
  }
  return codexChildFactsFromRecords(entries, opts);
}

/**
 * Read NEW rollout bytes since `fromOffset`, returning only COMPLETE lines and a byte-accurate
 * `nextOffset` that always lands on a newline boundary (a partial trailing line is left for the
 * next read, so a note is never split or lost). Bounded: the first read (offset null) is capped to
 * `initialBytes` from EOF; any read whose span exceeds `maxBytes` is capped to the last `maxBytes`
 * and marked `capped` (the growth guard — skipped bytes are the documented cost).
 *
 * @returns {Promise<{lines: string[], nextOffset: number, size: number, capped: boolean}>}
 */
async function readNewRolloutBytes(filePath, fromOffset, { initialBytes, maxBytes, desktopAudit }) {
  const audit=Array.isArray(desktopAudit)&&!require('node:util').types.isProxy(desktopAudit)&&Object.getPrototypeOf(desktopAudit)===Array.prototype?desktopAudit:null;
  const st = await fsp.stat(filePath); // ENOENT / perms throw → caller fail-safes
  const size = st.size;
  let start;
  let partialLead; // true ⇒ the first line in the buffer may be partial (drop up to first \n)
  let capped = false;
  if (!Number.isFinite(fromOffset) || fromOffset < 0 || fromOffset > size) {
    // First read (or a truncated/rotated file): catch up from a bounded window before EOF.
    start = Math.max(0, size - initialBytes);
    partialLead = start > 0;
  } else {
    start = fromOffset; // resume exactly at the prior newline boundary
    partialLead = false;
  }
  if (size - start > maxBytes) {
    start = size - maxBytes;
    partialLead = true;
    capped = true;
  }
  const len = size - start;
  let observed=null;
  if(audit)try{const value=k=>Object.getOwnPropertyDescriptor(st,k)?.value;observed={fromOffset:fromOffset??null,initialBytes,maxBytes,start,length:len,partialLead,capped,stat:{size,dev:value('dev'),ino:value('ino'),mode:value('mode'),uid:value('uid'),mtimeMs:value('mtimeMs'),ctimeMs:value('ctimeMs')},bytesRead:0,raw:Buffer.alloc(0)};Array.prototype.push.call(audit,observed);}catch{observed=null;}
  if (len <= 0) return { lines: [], nextOffset: size, size, capped };

  const fh = await fsp.open(filePath, 'r');
  let buf;
  try {
    buf = Buffer.alloc(len);
    if(observed){const got=await fh.read(buf,0,len,start);try{observed.bytesRead=Object.getOwnPropertyDescriptor(got,'bytesRead')?.value;observed.raw=Buffer.from(buf.subarray(0,observed.bytesRead));}catch{}}
    else await fh.read(buf, 0, len, start);
  } finally {
    await fh.close();
  }

  let base = 0;
  if (partialLead) {
    const nl = buf.indexOf(0x0a);
    if (nl === -1) {
      // One giant partial line filled the whole window: skip it forward, flag the gap.
      return { lines: [], nextOffset: size, size, capped: true };
    }
    base = nl + 1;
  }
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl < base) {
    // No complete line after the lead: consume nothing past `base` (re-read the partial tail).
    return { lines: [], nextOffset: start + base, size, capped };
  }
  const region = buf.slice(base, lastNl + 1); // whole lines, ends on a \n
  const lines = region.toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  // start + base + region.length === start + lastNl + 1 — byte offset just past the last newline.
  return { lines, nextOffset: start + base + region.length, size, capped };
}

/**
 * Read a child WORKER rollout FORWARD from `fromOffset` (default 0), up to `maxBytes` per call,
 * returning only COMPLETE lines and a byte-accurate `nextOffset`. Unlike readNewRolloutBytes (which
 * catches up from EOF for the PARENT notes tail), a child tail reads from the START so the child's
 * header records (session_meta / turn_context, at the top of the file) and its opening narration are
 * captured — the child's whole story, in order — advancing forward across polls. Never jumps to EOF,
 * so the header is never skipped for a child under `maxBytes`. Never throws to the caller's contract
 * (stat/read errors propagate to the fail-safe wrapper).
 *
 * @returns {Promise<{lines: string[], nextOffset: number, size: number}>}
 */
async function readChildRolloutForward(filePath, fromOffset, { maxBytes }) {
  const st = await fsp.stat(filePath);
  const size = st.size;
  const start = Number.isFinite(fromOffset) && fromOffset >= 0 && fromOffset <= size ? fromOffset : 0;
  const len = Math.min(size - start, maxBytes);
  if (len <= 0) return { lines: [], nextOffset: start, size };
  const fh = await fsp.open(filePath, 'r');
  let buf;
  try {
    buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, start);
  } finally {
    await fh.close();
  }
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl < 0) return { lines: [], nextOffset: start, size }; // no complete line yet — resume here
  const region = buf.slice(0, lastNl + 1); // whole lines, ends on a \n
  const lines = region.toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  return { lines, nextOffset: start + region.length, size };
}

/**
 * A codex rollout tail applies to a REMOTE (ssh) codex ide_agent watch with a transcript_path AND a
 * host. This is the ssh analog of isLocalCodexWatch — the two are mutually exclusive by `source`.
 */
function isRemoteCodexWatch(wt) {
  return (
    !!wt &&
    typeof wt === 'object' &&
    wt.kind === 'ide_agent' &&
    wt.provider === 'codex' &&
    wt.source === 'ssh' &&
    typeof wt.host === 'string' &&
    wt.host.trim() !== '' &&
    typeof wt.transcript_path === 'string' &&
    wt.transcript_path.trim() !== ''
  );
}

/**
 * Build the remote `tail -c <delta>` command for a rollout file. Reads ONLY the bytes past the last
 * known size (`lastSize`) — a position-delta so the wire cost tracks the rollout's growth, not the
 * whole tail — capped to `capBytes`. Emits `ORCH_SZ:<size>` FIRST so the caller can advance its
 * position cache, then the tailed bytes. `lastSize <= 0` (first read) reads min(size, capBytes) from
 * EOF. Path is single-quoted; the caller MUST validate it with assertAllowedRemoteCodexTranscriptPath
 * before issuing (path discipline — never tail an arbitrary remote path).
 */
function remoteRolloutTailCommand(transcriptPath, lastSize, capBytes) {
  const q = shellQuote(transcriptPath);
  const last = Number.isFinite(lastSize) && lastSize > 0 ? Math.floor(lastSize) : 0;
  const cap = Number.isFinite(capBytes) && capBytes > 0 ? Math.floor(capBytes) : DEFAULT_REMOTE_MAX_DELTA_BYTES;
  // All arithmetic runs REMOTELY off the live size so one round-trip both measures and reads the
  // delta. `d<0` (file truncated/rotated) falls back to the whole (capped) tail; `d>cap` is clamped.
  return (
    `if [ -f ${q} ]; then ` +
    `sz=$(wc -c < ${q} 2>/dev/null | tr -d ' \t'); ` +
    `: "\${sz:=0}"; last=${String(last)}; cap=${String(cap)}; ` +
    `d=$((sz - last)); ` +
    `if [ "$d" -lt 0 ]; then d="$sz"; fi; ` +
    `if [ "$d" -gt "$cap" ]; then d="$cap"; fi; ` +
    `printf '${REMOTE_SIZE_MARKER}%s\\n' "$sz"; ` +
    `tail -c "$d" ${q} 2>/dev/null || true; ` +
    `fi`
  );
}

/**
 * Parse the remote tail output: the first line is `ORCH_SZ:<size>`, the rest are rollout JSONL lines
 * (the leading line may be partial — codexNotesFromLines drops non-JSON). Returns { size, lines }
 * with size=null when the marker is missing (transport hiccup / empty file ⇒ caller keeps its
 * position and appends nothing). Never throws.
 */
function parseRemoteTailOutput(raw) {
  const text = typeof raw === 'string' ? raw : '';
  const nl = text.indexOf('\n');
  const firstLine = (nl === -1 ? text : text.slice(0, nl)).trim();
  if (!firstLine.startsWith(REMOTE_SIZE_MARKER)) return { size: null, lines: [] };
  const sizeStr = firstLine.slice(REMOTE_SIZE_MARKER.length).trim();
  const size = /^\d+$/.test(sizeStr) ? Number(sizeStr) : null;
  const body = nl === -1 ? '' : text.slice(nl + 1);
  const lines = body.split('\n').map((l) => l.trim()).filter(Boolean);
  return { size, lines };
}

/**
 * Read a REMOTE rollout FORWARD from `fromOffset` by exact byte offset (the ssh analog of
 * readChildRolloutForward): one exec prints `ORCH_SZ:<size>` and then at most `maxBytes` bytes
 * starting at the offset, all base64-encoded so a split multi-byte character or a half-written record
 * survives the transport. Only COMPLETE lines are returned; `nextOffset` lands just past the last
 * newline, so a partial record is re-read next time and nothing is read twice. A file now SHORTER
 * than the offset (replaced) restarts at 0. Resolves null for a missing file or a malformed reply
 * (the caller keeps its offset); throws when ssh fails. The caller validates the path first.
 *
 * ONE RECORD LONGER THAN THE WINDOW can never complete inside it, which used to pin the reader at
 * that offset forever. It is skipped instead: a full window with no newline advances past its bytes
 * and returns `inRecord: true`; the caller passes that back as `skipToNewline`, so the next read
 * drops everything up to the record's end before returning lines. The oversized record itself is
 * lost (bounded reads cannot hold it); every record after it is read normally.
 */
async function readRemoteRolloutForward(runSsh, host, filePath, fromOffset, { maxBytes, timeoutMs, skipToNewline = false } = {}) {
  const offset = Number.isSafeInteger(fromOffset) && fromOffset >= 0 ? fromOffset : 0;
  const cap = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_REMOTE_MAX_DELTA_BYTES;
  const q = shellQuote(filePath);
  const cmd =
    `{ if [ -f ${q} ]; then sz=$(wc -c < ${q} 2>/dev/null | tr -d ' \\t'); : "\${sz:=0}"; ` +
    `printf '${REMOTE_SIZE_MARKER}%s\\n' "$sz"; ` +
    `if [ "$sz" -gt ${String(offset)} ]; then tail -c +${String(offset + 1)} ${q} 2>/dev/null | head -c ${String(cap)}; fi; ` +
    `fi; } | base64`;
  const raw = await runSsh(host, cmd, timeoutMs);
  const bytes = Buffer.from(String(raw || '').replace(/\s+/g, ''), 'base64');
  const headerEnd = bytes.indexOf(10);
  if (headerEnd < 0) return null;
  const { size } = parseRemoteTailOutput(bytes.subarray(0, headerEnd + 1).toString('utf8'));
  if (!Number.isSafeInteger(size)) return null;
  if (size < offset) return { lines: [], nextOffset: 0, size };
  const body = bytes.subarray(headerEnd + 1);
  if (body.length > cap) return null;
  // Still inside an oversized record: its end is the first newline (if this window reaches it).
  const start = skipToNewline ? body.indexOf(10) + 1 : 0;
  if (skipToNewline && start === 0) {
    if (body.length >= cap) return { lines: [], nextOffset: offset + body.length, size, inRecord: true };
    return { lines: [], nextOffset: offset, size, inRecord: true };
  }
  const lastNl = body.lastIndexOf(10);
  if (lastNl < start) {
    if (body.length - start >= cap) return { lines: [], nextOffset: offset + body.length, size, inRecord: true };
    return { lines: [], nextOffset: offset + start, size };
  }
  const lines = body.subarray(start, lastNl + 1).toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  return { lines, nextOffset: offset + lastNl + 1, size };
}

/**
 * Create the codex rollout-notes tail adapter. The live-feed service calls `pump(taskId, wt,
 * nowMs)` for every task after the hook fill; only local codex ide_agent watches with a
 * transcript_path do any work. `pump` is synchronous and non-blocking: it schedules a debounced,
 * non-overlapping background tail whose notes append to the shared ring for the next poll.
 *
 * @param {object} options
 * @param {object} options.ring         the shared live_turn_ring (append target)
 * @param {boolean|Function} [options.enabled]  static bool or predicate; default = env flag
 * @param {string} [options.homeDir]    codex root for path validation (tests inject a tmp home)
 * @param {Function} [options.now]      clock (tests)
 * @param {number} [options.ttlMs]      debounce window (default 1000ms)
 * @param {number} [options.initialBytes] first-read cap (default 256KB)
 * @param {number} [options.maxBytes]   per-poll growth cap (default 512KB)
 * @param {number} [options.maxTasks]   LRU cap on offset state (default 100)
 * @param {Function} [options.runSsh]   ssh runner `runSsh(host, cmd, timeoutMs) → Promise<string>`,
 *                                       used as-is (tests inject fakes); wins over createRunSsh
 * @param {Function} [options.createRunSsh] factory for the real runner (server.js passes
 *                                       createSshRunner); never called under ORCHESTRA_TEST_MODE=1,
 *                                       where ssh is refused (S19). Neither given ⇒ remote (ssh)
 *                                       codex watches are NOT tailed (the pre-Closure default)
 * @param {string} [options.remoteRoot] remote codex sessions root for path validation (default
 *                                       ~/.codex/sessions; tests inject to exercise the guard)
 * @param {number} [options.remoteMaxBytes]     per-poll remote read cap (default 512KB, = local)
 * @param {number} [options.remoteTimeoutMs]    ssh exec timeout (default 4000ms)
 */
function createCodexRolloutNotesAdapter(options = {}) {
  const ring = options.ring || null;
  const homeDir = options.homeDir || os.homedir();
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs >= 0 ? options.ttlMs : DEFAULT_TTL_MS;
  const initialBytes =
    Number.isFinite(options.initialBytes) && options.initialBytes > 0
      ? options.initialBytes
      : DEFAULT_INITIAL_TAIL_BYTES;
  const maxBytes =
    Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_DELTA_BYTES;
  const maxTasks =
    Number.isInteger(options.maxTasks) && options.maxTasks > 0 ? options.maxTasks : DEFAULT_MAX_TASKS;
  const enabledOpt = options.enabled;
  // Remote (ssh) tail wiring. No runner ⇒ the remote path is disabled (no ssh codex watch is
  // ever tailed) — the pre-Closure behavior. Otherwise an ssh codex watch is tailed via the
  // SAME runner + `tail -c` primitive the other remote codex readers use (test mode: see resolveRunSsh).
  const runSsh = resolveRunSsh(options);
  const remoteRoot = typeof options.remoteRoot === 'string' && options.remoteRoot.trim() ? options.remoteRoot.trim() : undefined;
  const remoteMaxBytes =
    Number.isFinite(options.remoteMaxBytes) && options.remoteMaxBytes > 0
      ? options.remoteMaxBytes
      : DEFAULT_REMOTE_MAX_DELTA_BYTES;
  const remoteTimeoutMs =
    Number.isFinite(options.remoteTimeoutMs) && options.remoteTimeoutMs > 0
      ? options.remoteTimeoutMs
      : DEFAULT_REMOTE_TIMEOUT_MS;
  const remoteChildLookupMs =
    Number.isFinite(options.remoteChildLookupMs) && options.remoteChildLookupMs >= 0
      ? options.remoteChildLookupMs
      : DEFAULT_REMOTE_CHILD_LOOKUP_MS;
  const remoteChildIdleMs =
    Number.isFinite(options.remoteChildIdleMs) && options.remoteChildIdleMs >= 0
      ? options.remoteChildIdleMs
      : DEFAULT_REMOTE_CHILD_IDLE_MS;

  function enabled() {
    if (typeof enabledOpt === 'function') return !!enabledOpt();
    if (typeof enabledOpt === 'boolean') return enabledOpt;
    return envFlagEnabled();
  }

  // A LOCAL codex rollout tail applies to a local codex ide_agent watch with a transcript_path.
  // ssh watches take the REMOTE path (isRemoteCodexWatch + remoteTailOnce) when a runSsh is
  // injected; other providers are not ours. A ChatGPT Work watch is not ours either: its whole feed
  // (notes included) comes from lib/live_feed_work_rollout.js — two readers on one file would only
  // race each other.
  function isLocalCodexWatch(wt) {
    return (
      !!wt &&
      typeof wt === 'object' &&
      wt.kind === 'ide_agent' &&
      wt.provider === 'codex' &&
      wt.source !== 'ssh' &&
      typeof wt.transcript_path === 'string' &&
      wt.transcript_path.trim() !== '' &&
      !isChatGptWorkWatch(wt)
    );
  }

  /** @type {Map<string, object>} taskId → { path, offset, linkedAtMs, lastReadAt, growthFlagged, twin, tail }. Map = LRU. */
  const states = new Map();

  // This richer source is deliberately restricted to the native local Chrome
  // frontend. Neither a canonical agent path nor a parent bookend admits a UUID
  // without the child's independent complete native header/query.
  const chromeStates = new Map();
  const watchLease = wt => JSON.stringify([wt?.kind,wt?.provider,wt?.surface,wt?.source,wt?.host,wt?.remote_host,
    wt?.session_id,wt?.codex_originator,wt?.transcript_path,wt?.linked_at,wt?.model]);
  function isChromeWatch(wt) {
    return isLocalCodexWatch(wt) && wt.surface==='chrome' && wt.codex_originator==='codex-chrome-extension-sidepanel'
      && NATIVE_UUID.test(wt.session_id||'') && [wt.host,wt.remote_host].every(h=>h===undefined||h===null||h==='');
  }
  function chromeExpected(taskId,s,requireEnabled=true) {
    const current=()=>chromeStates.get(String(taskId))===s && s.lease===watchLease(s.wt)
      && (!requireEnabled||enabled()) && ring?.ensure(taskId)===s.entry && s.entry.turn_id===s.turn;
    return {ringEntry:s.entry,turnId:s.turn,current};
  }
  function clearChrome(taskId,s,requireEnabled=true) {
    const expected=chromeExpected(taskId,s,requireEnabled);
    for(const projection of s.published.values()) ring?.clearCodexChromeChild?.(taskId,
      {childId:projection.childId,binding:projection.binding},expected);
    s.published.clear();
  }
  async function chromeSnapshot(file,current) {
    if(!current())return null;
    const resolved=assertAllowedCodexTranscriptPath(file,homeDir);
    // realpath equality rejects directory and file symlinks; O_NOFOLLOW and fd
    // identity also close path replacement between lstat and open.
    if(await fsp.realpath(resolved)!==resolved||!current())return null;
    const before=await fsp.lstat(resolved);if(!current()||!before.isFile()||before.isSymbolicLink()
      ||before.size<=0||before.size>CHROME_SNAPSHOT_BYTES)return null;
    const identity=st=>JSON.stringify([st.dev,st.ino,st.size,st.mtimeMs,st.ctimeMs]);
    const fh=await fsp.open(resolved,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    try{
      if(!current()||identity(await fh.stat())!==identity(before))return null;
      const data=Buffer.alloc(before.size),read=await fh.read(data,0,data.length,0);
      if(read.bytesRead!==data.length||!current())return null;
      const after=await fsp.lstat(resolved);
      if(!current()||identity(after)!==identity(before)||identity(await fh.stat())!==identity(before))return null;
      const text=data.toString('utf8');if(!text.endsWith('\n')||text.includes('\ufffd'))return null;
      const lines=text.split('\n').filter(Boolean);if(lines.length>CHROME_SNAPSHOT_RECORDS)return null;
      let records;try{records=lines.map(line=>JSON.parse(line));}catch{return null;}
      return {records,path:resolved,identity:identity(before),fileId:JSON.stringify([before.dev,before.ino]),
        current:async()=>current() && identity(await fsp.lstat(resolved))===identity(before)
          && await fsp.realpath(resolved)===resolved};
    }finally{await fh.close();}
  }
  async function uniqueChromeChildPath(childId,current) {
    const root=path.join(homeDir,'.codex','sessions'),todo=[{dir:root,depth:0}],matches=[];
    let count=0;
    while(todo.length){
      if(!current())return null;
      const {dir,depth}=todo.shift();
      const entries=await fsp.readdir(dir,{withFileTypes:true});
      if(!current()||entries.length+count>12000)return null;count+=entries.length;
      for(const e of entries){
        if(e.isSymbolicLink())continue;
        if(e.isDirectory()){if(depth>=4)return null;todo.push({dir:path.join(dir,e.name),depth:depth+1});}
        else if(e.isFile()&&e.name.endsWith('-'+childId+'.jsonl'))matches.push(path.join(dir,e.name));
        if(todo.length>1024||matches.length>1)return null;
      }
    }
    return matches.length===1?matches[0]:null;
  }
  async function chromePass(taskId,s) {
    const expected=chromeExpected(taskId,s),current=expected.current;
    try{
      const parent=await chromeSnapshot(s.wt.transcript_path,current);if(!current())return 0;
      const scope=parent&&codexChromeNativeParentScope(parent.records,{parentId:s.wt.session_id,parentPromptMs:s.entry.t0_abs_ms});
      if(!scope){clearChrome(taskId,s);return 0;}
      const qualified=new Map(),sourceChecks=[];
      for(const candidate of scope.candidates){
        const file=await uniqueChromeChildPath(candidate.childId,current);if(!current())return 0;
        const child=file&&await chromeSnapshot(file,current);if(!current())return 0;
        const projection=child&&codexChromeNativeChildProjection(child.records,scope,candidate);
        if(!projection)continue;
        // Content may grow within a query without changing its source lease.
        // Replacement inode/path/watch does change the binding; exact stat clocks
        // still bracket each publication and are never promoted to native clocks.
        projection.binding=crypto.createHash('sha256').update(JSON.stringify([projection.binding,s.lease,
          parent.path,parent.fileId,child.path,child.fileId])).digest('hex');
        for(const event of projection.events)event.codex_chrome_child_binding=projection.binding;
        if(!current())return 0;
        if(!await parent.current()||!await child.current())throw new Error('native source changed');
        if(!current())return 0;sourceChecks.push(child.current);
        qualified.set(projection.childId,projection);
      }
      if(!current())return 0;
      if(!await parent.current())throw new Error('native source changed');
      for(const check of sourceChecks){if(!current())return 0;if(!await check())throw new Error('native source changed');}
      if(!current())return 0;
      for(const [id,old] of s.published)if(qualified.get(id)?.binding!==old.binding)
        ring?.clearCodexChromeChild?.(taskId,{childId:id,binding:old.binding},expected);
      s.published=qualified;
      let count=0;
      for(const projection of qualified.values())if(current()&&ring?.observeCodexChromeChild?.(taskId,projection,expected))count++;
      return count;
    }catch{
      if(current())clearChrome(taskId,s);
      return 0;
    }
  }
  function pumpChrome(taskId,wt,t) {
    const key=String(taskId),lease=watchLease(wt);let s=chromeStates.get(key);
    const entry=ring?.ensure(taskId);
    if(s&&(s.lease!==lease||s.entry!==entry||s.turn!==entry?.turn_id)){
      clearChrome(taskId,s,false);chromeStates.delete(key);s=null;
    }
    if(!s){s={wt:JSON.parse(JSON.stringify(wt)),lease,entry,turn:entry?.turn_id,lastReadAt:-Infinity,published:new Map()};
      s.tail=wrapNonOverlapping(()=>chromePass(taskId,s));chromeStates.set(key,s);
      while(chromeStates.size>maxTasks){const first=chromeStates.keys().next().value;clearChrome(first,chromeStates.get(first),false);chromeStates.delete(first);}
    }
    if(t-s.lastReadAt<ttlMs)return null;s.lastReadAt=t;return s.tail();
  }

  function evictLru() {
    while (states.size > maxTasks) {
      const oldest = states.keys().next().value;
      if (oldest === undefined) break;
      states.delete(oldest);
    }
  }

  function ensureState(taskId, wt) {
    const key = String(taskId || '');
    const path = wt.transcript_path.trim();
    let s = states.get(key);
    if (s && s.path !== path) {
      // The task was re-linked to a different rollout: start a fresh offset (no stale carry-over).
      states.delete(key);
      s = null;
    }
    if (!s) {
      s = {
        path,
        offset: null, // null ⇒ first read (bounded catch-up from EOF - initialBytes)
        linkedAtMs: Date.parse(wt.linked_at || '') || 0,
        lastReadAt: -Infinity, // -Infinity (not 0) so a now()===0 clock still schedules the first read
        growthFlagged: false,
        twin: {}, // codexNotesFromLines twin check, carried across reads of this file
        wt, // the binding the U10/U11 levels are recorded against (see applyRolloutLevels)
        levelKey: null,
        levelTurnId: null,
        statsCarry: { turn: '', record: '' }, // codexTurnTokenStatsLines (see applyRolloutLevels)
        tail: null,
      };
      s.tail = wrapNonOverlapping(() => tailOnce(key));
      states.set(key, s);
      evictLru();
    } else {
      // LRU touch.
      states.delete(key);
      states.set(key, s);
      s.wt = wt;
    }
    return s;
  }

  /*
   * U10/U11: the same new rollout lines also state the turn's effort/model (`turn_context`, written
   * at the start of every turn) and the latest usage reading (`event_msg/token_count`). The shared
   * Codex stats reader (lib/live_feed_stats/codex.js) reads them; nothing new is fetched, locally or
   * over ssh. They are LEVELS, not events, so no generation floor applies:
   *   - the usage reading is recorded for the task (lib/live_feed_stats.js recordTaskStats) and
   *     served as lifecycle.usage;
   *   - a new effort/model level is appended as a primary `meta` row, at most once per level per
   *     ring turn. It carries the turn_context's own time, so it is the SAME row the cold-open
   *     rebuild makes from that record (the ring's replay key drops the overlap).
   * Before this, parent effort came only from the one-time cold open (local only): the next live
   * turn served none, and an ssh task never had any. The service keeps the last stated effort for a
   * turn that states none (lib/live_feed_service.js carriedEffort), which also covers a
   * turn_context read a moment before its own prompt hook opened the turn.
   * Latest turn tokens (Codex Desktop and CLI; lib/live_feed_stats/codex.js TURN_TOKEN_PLATFORMS): the
   * reader is told the rollout's OWN thread — its filename thread id, never a hook's session id — so only
   * that thread's token_usage_record counts, and the newest record of its current turn is carried into
   * the next read that holds the token_count restating it (codexTurnTokenStatsLines).
   */
  // A turn_aborted in the watch's own rollout: that turn ended cancelled, on its own prompt row
  // (lib/live_feed_turn_outcome.js; the same rule the cold-open rebuild and archive adoption use).
  function applyRolloutTurnOutcomes(taskId, lines) {
    if (!ring) return;
    for (const line of Array.isArray(lines) ? lines : []) {
      if (typeof line !== 'string' || !line.includes('"turn_aborted"')) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      const at = codexTurnAbortedAt(record);
      if (at != null) markCancelledTurn(ring, taskId, { at_ms: at, source: CODEX_TURN_ABORTED_SOURCE });
    }
  }

  function applyRolloutLevels(taskId, s, lines, { usage = true, meta: metaRow = true } = {}) {
    if (!ring || !s || !s.wt || !Array.isArray(lines) || !lines.length) return;
    let stats = null;
    try {
      const threadId = usage && s.statsCarry && TURN_TOKEN_PLATFORMS.includes(platformIdForWatch(s.wt))
        ? rolloutThreadId(s.wt.transcript_path) : '';
      stats = threadId
        ? statsFor(s.wt, codexTurnTokenStatsLines(s.statsCarry, threadId, lines), { reader: 'codex', threadId })
        : statsFor(s.wt, lines, { reader: 'codex' });
    } catch {
      stats = null;
    }
    if (!stats) return;
    if (usage && stats.usage) recordTaskStats(ring, taskId, s.wt, { usage: stats.usage });
    if (usage && stats.usage && typeof options.recordingObserver === 'function') {
      // Opt-in app recording only: the exact token_count line this reading consumed (the newest one
      // stating rate limits), so a grader can recompute the served credit balance and limits.
      try {
        // The same record the stats reader used: the newest token_count stating a rate_limits object.
        let consumed = '';
        let record = null;
        for (const line of lines) {
          if (typeof line !== 'string' || !line.includes('"token_count"')) continue;
          try { const r = JSON.parse(line); if (r && r.type === 'event_msg' && r.payload && r.payload.type === 'token_count' && r.payload.rate_limits && typeof r.payload.rate_limits === 'object') { consumed = line.trim(); record = r; } } catch { /* partial line */ }
        }
        const rl = record && record.payload && record.payload.rate_limits;
        if (rl && stats.usage.credit_balance) {
          options.recordingObserver('financial-input', { task_id: String(taskId), source_kind: 'codex-rollout-token-count', now_ms: now(),
            input: { source: 'codex-rollout', session_id: s.wt.session_id || '', record_timestamp: new Date(Date.parse(record.timestamp)).toISOString(),
              consumed_line_sha256: crypto.createHash('sha256').update(consumed).digest('hex'), consumed_line: consumed,
              rate_limits: { limit_id: rl.limit_id, credits: rl.credits, primary: rl.primary, secondary: rl.secondary } },
            output: stats.usage.credit_balance });
        }
      } catch { /* capture never changes product behavior */ }
    }
    if (!stats.effort && !stats.model) return;
    recordTaskStats(ring, taskId, s.wt, { effort: stats.effort, model: stats.model });
    // A hook-silent SSH watch's level rows come from the rollout parser, in order after the turn's
    // prompt (see remoteTailOnce); only the task-level reading is recorded here.
    if (!metaRow) return;
    const turnOf = () => (typeof ring.ensure === 'function' ? ring.ensure(taskId).turn_id : null);
    const key = `${stats.model || ''}\0${stats.effort || ''}`;
    if (s.levelKey === key && s.levelTurnId === turnOf()) return;
    const meta = { kind: 'meta' };
    const absMs = Date.parse(stats.stated_at || '');
    if (Number.isFinite(absMs) && absMs > 0) meta.abs_ms = absMs;
    if (stats.model) meta.model = stats.model;
    if (stats.effort) meta.effort = stats.effort;
    try {
      ring.append(taskId, [meta]);
    } catch {
      return;
    }
    s.levelKey = key;
    s.levelTurnId = turnOf();
  }

  /**
   * One tail pass for a task: read new rollout bytes from the tracked offset, parse notes, append.
   * Never throws; returns the count of appended notes (tests await this via pump's return).
   */
  async function tailOnce(taskId) {
    const s = states.get(String(taskId || ''));
    if (!s) return 0;
    let resolved;
    try {
      // Path discipline: refuse anything outside ~/.codex/sessions (never read an arbitrary path).
      resolved = assertAllowedCodexTranscriptPath(s.path, homeDir);
    } catch {
      return 0;
    }
    let res;
    try {
      res = await readNewRolloutBytes(resolved, s.offset, { initialBytes, maxBytes });
    } catch {
      return 0; // ENOENT / read error: fail safe, no notes, offset unchanged
    }
    const firstRead = s.offset == null;
    // A file that shrank was replaced and is read afresh: nothing of the old content is carried.
    if (!firstRead && res.size < s.offset) s.statsCarry = { turn: '', record: '' };
    // Tracking can be linked after the agent has already started. Catch up from this generation's
    // prompt, not from the later link click, so earlier messages in the same run are retained.
    const turnStartMs = ring && ring.snapshot(taskId, null).t0_abs_ms;
    const floorMs = firstRead ? (turnStartMs ? Math.max(0, turnStartMs - 1) : s.linkedAtMs) : 0;
    const notes = codexNotesFromLines(res.lines, { sinceMs: floorMs, state: s.twin });
    s.offset = res.nextOffset;
    if (res.capped) s.growthFlagged = true;
    if (ring && typeof s.goalSync === 'function') {
      // Live goal turns (lib/codex_goal_live.js through the service): a goal turn's prompt or boundary lands before
      // that turn's notes, and a note older than a goal-opened generation (an earlier turn's, whose stop row holds its
      // final text) is not appended into it.
      for (const note of notes) {
        try { s.goalSync(Number.isFinite(note.abs_ms) ? note.abs_ms : Infinity); } catch { /* fail-safe */ }
        let floor = 0;
        try { floor = typeof s.goalFloor === 'function' ? Number(s.goalFloor()) || 0 : 0; } catch { floor = 0; }
        if (floor && Number.isFinite(note.abs_ms) && note.abs_ms < floor) continue;
        ring.append(taskId, [note]);
      }
      try { s.goalSync(Infinity); } catch { /* fail-safe */ }
    } else if (notes.length && ring) ring.append(taskId, notes);
    applyRolloutLevels(taskId, s, res.lines);
    applyRolloutTurnOutcomes(taskId, res.lines);
    return notes.length;
  }

  // ---- Per-CHILD worker-rollout tail (parity) -----------------------------------------------
  // A spawned codex worker writes its OWN rollout, discoverable by the `-<agentId>.jsonl` filename
  // suffix (findCodexAgentRolloutPath). Its notes (agent_message or commentary, C20) are the child's
  // narration and its session_meta/turn_context carry the header facts (nickname/role/model/effort).
  // This tails each OBSERVED child's rollout FORWARD (from the start, so the header is never skipped)
  // and appends to the child's OWN lane (agent_id-stamped) — the live analog of the offline replay
  // seam, and the clean per-child join (filename suffix) the sanitized bank cannot offer for
  // multi-child slots.
  // SSH (when a runner is injected): the worker rollout lives on the watch's host. It is located by
  // ONE remote lookup that proves parent membership from the worker's own session_meta
  // (codex_tracker remoteCodexWorkerRolloutPath — a same-id rollout under another parent is never
  // tailed), then read forward by exact byte offset over the same runner (readRemoteRolloutForward),
  // so the child's whole story arrives in order with no re-reads. The state is bound to the watch's
  // (host, parent rollout): a re-link to another host or parent starts fresh. A failed or unproven
  // lookup serves nothing and is retried at most every remoteChildLookupMs. Remote cost bounds: a
  // child that has FINISHED (a terminal record in its own rollout, or done/cancelled in the ring) and
  // whose last read found no new bytes is re-read only every remoteChildIdleMs — slowed, not stopped,
  // because a finished worker can be sent new input and resume in the same rollout; and after an ssh
  // failure every child read on that host waits out a per-host back-off (2 s doubling to 30 s).
  /** @type {Map<string, object>} `${taskId} ${agentId}` (space-separated) → { binding, host, parentIds, path, offset, inRecord, headerEmitted, twin, sawTerminal, idleUntil, tail, lastReadAt, lastLookupAt, linkedAtMs }. Map = LRU. */
  const childStates = new Map();
  const childKey = (taskId, agentId) => `${String(taskId || '')} ${String(agentId || '')}`;
  /** @type {Map<string, {count: number, until: number}>} host → ssh failure back-off for child reads */
  const childHostFailures = new Map();

  function noteChildHostFailure(host) {
    const failure = childHostFailures.get(host) || { count: 0, until: 0 };
    failure.count += 1;
    failure.until = now() + Math.min(REMOTE_CHILD_BACKOFF_MAX_MS, REMOTE_CHILD_BACKOFF_BASE_MS * 2 ** (failure.count - 1));
    childHostFailures.set(host, failure);
  }

  function evictChildLru() {
    while (childStates.size > maxTasks * 8) { // a task can host several children
      const oldest = childStates.keys().next().value;
      if (oldest === undefined) break;
      childStates.delete(oldest);
    }
  }

  function childBinding(wt) {
    return JSON.stringify([wt?.kind || '', wt?.provider || '', wt?.source || 'local', wt?.host || '', wt?.remote_host || '', wt?.session_id || '', wt?.thread_id || '', wt?.transcript_path || '', wt?.linked_at || '']);
  }

  function validChildWatch(wt) {
    return isRemoteCodexWatch(wt) ? (!wt.remote_host || wt.remote_host === wt.host)
      : isLocalCodexWatch(wt) && (!wt.source || wt.source === 'local') && !wt.host && !wt.remote_host;
  }

  function ensureChildState(taskId, agentId, wt) {
    const key = childKey(taskId, agentId);
    const binding = childBinding(wt);
    let s = childStates.get(key);
    if (s && (s.binding !== binding || s.ringTurn !== ring.snapshot(taskId, null).turn_id)) {
      childStates.delete(key); // re-linked to another host/parent: never carry an offset across
      s = null;
    }
    if (!s) {
      const remote = isRemoteCodexWatch(wt);
      const rootIds = codexWatchParentThreadIds(wt);
      s = {
        binding,
        host: remote ? wt.host.trim() : '',
        rootIds,
        // The ids this lane's own records may name as parent and session: the watched root's, and for a nested lane
        // (codexChildLineage) also its spawning lane's.
        parentIds: rootIds,
        lineage: null, // decided from the lane's own header on the first read (codexChildLineage)
        parentLinked: false,
        watchRef: wt,
        ringTurn: ring.snapshot(taskId, null).turn_id,
        path: '',
        offset: 0, // FORWARD from the start (capture header + opening narration)
        inRecord: false, // remote: the offset sits inside an oversized record being skipped
        headerEmitted: false,
        twin: {}, // note twin check across incremental reads of this child file
        sawTerminal: false, // the child's own rollout last said task_complete / turn_aborted
        idleUntil: 0, // remote: a finished, caught-up child is not re-read before this
        linkedAtMs: Date.parse((wt && wt.linked_at) || '') || 0,
        lastReadAt: -Infinity,
        lastLookupAt: -Infinity,
        tail: null,
      };
      s.tail = wrapNonOverlapping(() => childTailOnce(taskId, agentId));
      childStates.set(key, s);
      evictChildLru();
    } else {
      childStates.delete(key);
      childStates.set(key, s);
      s.watchRef = wt;
    }
    return s;
  }

  // The read for one child, local or remote. Returns { lines, nextOffset } or null (nothing to apply).
  async function readChildOnce(agentId, s, isCurrent) {
    if (!s.host) {
      if (!s.path) {
        let p = '';
        try { p = findCodexAgentRolloutPath(agentId, homeDir); } catch { p = ''; }
        if (!p) return null; // worker rollout not on disk yet — retry next poll
        s.path = p;
      }
      let resolved;
      try { resolved = assertAllowedCodexTranscriptPath(s.path, homeDir); } catch { return null; }
      try { return await readChildRolloutForward(resolved, s.offset, { maxBytes }); } catch { return null; }
    }
    if (!runSsh) return null;
    if (!s.path) {
      const t = now();
      if (t - s.lastLookupAt < remoteChildLookupMs) return null;
      s.lastLookupAt = t;
      let found;
      try {
        found = await remoteCodexWorkerRolloutPath({ host: s.host }, agentId, {
          parentIds: s.parentIds, runSsh, timeoutMs: remoteTimeoutMs,
        });
      } catch {
        noteChildHostFailure(s.host);
        return null; // ssh failed: no path, nothing served, retried after the host back-off
      }
      childHostFailures.delete(s.host);
      if (!isCurrent() || !found || !found.path) return null;
      s.path = found.path;
    }
    try {
      assertAllowedRemoteCodexTranscriptPath(s.path, remoteRoot);
    } catch {
      return null;
    }
    let res;
    try {
      res = await readRemoteRolloutForward(runSsh, s.host, s.path, s.offset, {
        maxBytes: remoteMaxBytes, timeoutMs: remoteTimeoutMs, skipToNewline: s.inRecord,
      });
    } catch {
      noteChildHostFailure(s.host);
      return null;
    }
    childHostFailures.delete(s.host);
    if (!res || !isCurrent()) return null;
    s.inRecord = res.inRecord === true;
    return res;
  }

  // The child's own rollout says it finished (last terminal record not followed by a new turn).
  function noteChildTerminal(s, lines) {
    for (const line of lines || []) {
      if (!line.includes('"event_msg"')) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      const type = record && record.type === 'event_msg' && record.payload ? record.payload.type : '';
      if (type === 'task_complete' || type === 'turn_aborted') s.sawTerminal = true;
      else if (type === 'task_started' || type === 'user_message') s.sawTerminal = false;
    }
  }

  async function childTailOnce(taskId, agentId) {
    const key = childKey(taskId, agentId);
    const s = childStates.get(key);
    if (!s || !ring) return 0;
    const current = () => enabled() && validChildWatch(s.watchRef) && childStates.get(key) === s && childBinding(s.watchRef) === s.binding
      && ring.snapshot(taskId, null).turn_id === s.ringTurn;
    const res = await readChildOnce(agentId, s, current);
    if (!res || !current()) return 0;
    if (s.host) {
      noteChildTerminal(s, res.lines);
      const caughtUp = res.nextOffset === s.offset;
      const obs = ring.subagentSnapshot(taskId).find((a) => a.id === agentId);
      const finished = s.sawTerminal || (obs && (obs.state === 'done' || obs.state === 'cancelled'));
      s.idleUntil = caughtUp && finished ? now() + remoteChildIdleMs : 0;
    }
    const firstRead = s.offset === 0;
    // The lane's place in the tree, from its own header (the file's first record): a direct child of the watched root, or a
    // nested lane whose spawning parent is another lane of this watch (codexChildLineage). A nested lane whose parent lane
    // has not been read yet is read again from its start on a later poll, so no reader state is spent on it.
    let header = null;
    if (firstRead && !s.lineage && res.lines.length) {
      try { header = JSON.parse(res.lines[0]); } catch { header = null; }
      const lineage = codexChildLineage(header, agentId, s.rootIds, s.host, (id) => {
        if (!ring.subagentSnapshot(taskId).some((a) => a.id === id)) return undefined; // not a lane of this watch
        const parent = childStates.get(childKey(taskId, id));
        return parent && parent.binding === s.binding ? parent.lineage : null;
      });
      if (lineage === null) return 0;
      s.lineage = lineage;
      if (lineage.parent) s.parentIds = [...s.rootIds, lineage.parent];
    }
    const turnStartMs = ring.snapshot(taskId, null).t0_abs_ms;
    const floorMs = firstRead ? (turnStartMs ? Math.max(0, turnStartMs - 1) : s.linkedAtMs) : 0;
    const facts = codexChildFactsFromLines(res.lines, { sinceMs: floorMs, state: s.twin, expectedChildId: agentId, expectedParentIds: s.parentIds, expectedHost: s.host });
    // The lane's own folder, context reading and reported turn interval (codexChildOwnMetadataFromRecords),
    // on the selected Codex Desktop / CLI routes only; the scope rides in the same per-file state.
    const own = CODEX_CHILD_METADATA_PLATFORMS.includes(platformIdForWatch(s.watchRef))
      ? codexChildOwnMetadataFromLines(res.lines, { sinceMs: floorMs, state: s.twin, expectedChildId: agentId,
        expectedParentIds: s.parentIds, expectedHost: s.host }) : [];
    s.offset = res.nextOffset;
    // Header (emitted once): nickname → name, role → type via observeSubagent (pass the child's own
    // last_ms so timing/state are preserved); model/effort via a child meta event.
    if (!s.headerEmitted && (facts.nickname || facts.role || facts.model || facts.effort)) {
      const obs = ring.subagentSnapshot(taskId).find((a) => a.id === agentId) || {};
      if (facts.nickname || facts.role) {
        ring.observeSubagent(taskId, {
          id: agentId,
          // Without a native nickname, keep the lane's current name and its provenance
          // (a role placeholder must not be re-submitted as a native name).
          name: facts.nickname || '',
          type: facts.role || obs.type || '',
          abs_ms: Number.isFinite(obs.last_ms) ? obs.last_ms : undefined,
        });
      }
      s.headerEmitted = true;
    }
    // Native levels can occur beyond the first bounded page. A name/role header
    // is not evidence that the later model/effort records were already served.
    if (facts.model || facts.effort) {
      const model = facts.model || s.levelModel || '';
      const switched = !!facts.model && !!s.levelModel && facts.model !== s.levelModel;
      const effort = facts.effort || (switched || facts.effort_cleared ? '' : s.levelEffort || '');
      const levelKey = `${model}\0${effort}`;
      if (levelKey !== s.levelKey) {
        let at = facts.levels_abs_ms || 0;
        if (!at) for (const line of res.lines) try { const row = JSON.parse(line); if (row.type === 'turn_context') at = Date.parse(row.timestamp || '') || at; } catch {}
        const obs = ring.subagentSnapshot(taskId).find(a => a.id === agentId) || {};
        ring.append(taskId, [{ abs_ms: at || (Number.isFinite(obs.first_ms) ? obs.first_ms : turnStartMs || now()),
          kind: 'meta', agent_id: agentId,
          ...(model ? { model } : {}), ...(effort ? { effort } : {}),
          ...((switched || facts.effort_cleared) && !effort ? { effort_cleared: true } : {}) }]);
        s.levelKey = levelKey; s.levelModel = model; s.levelEffort = effort;
      }
    }
    if(codexPluginChildLifecycleWatch(s.watchRef))observeCodexChildLifecycle(ring,taskId,agentId,facts,current);
    if (facts.notes.length) ring.append(taskId, facts.notes.map((n) => ({ ...n, agent_id: agentId })));
    if (facts.prompts.length) ring.append(taskId, facts.prompts.map((n) => ({ ...n, agent_id: agentId })));
    if (own.length) ring.append(taskId, own);
    // A nested lane's spawning parent, once, from its own header, on the routes that serve a lane's own metadata
    // (lib/live_feed_service.js codexOwnParentLink serves it as the lane's parent_agent_id).
    if (s.lineage && s.lineage.parent && !s.parentLinked && CODEX_CHILD_METADATA_PLATFORMS.includes(platformIdForWatch(s.watchRef))) {
      s.parentLinked = true;
      const at = nativeRecordMs(header);
      if (at) ring.append(taskId, [codexChildParentLinkRow(agentId, s.lineage.parent, at)]);
    }
    return facts.notes.length + facts.prompts.length;
  }

  // Schedule a forward tail of every OBSERVED child's worker rollout (debounced per child). Sync +
  // fail-safe like the parent tail; a per-child throw never breaks the task. Returns the scheduled
  // promises (production ignores them; tests await them). A remote watch's children are tailed only
  // when a runner was injected.
  function pumpChildren(taskId, wt, t) {
    const out = [];
    if (!ring) return out;
    if (!validChildWatch(wt) || (isRemoteCodexWatch(wt) && !runSsh)) return out;
    let children;
    try { children = ring.subagentSnapshot(taskId); } catch { return out; }
    for (const child of children || []) {
      if (!child || !child.id) continue;
      if(child.source===CHROME_CHILD_SOURCE||ring.ensure(taskId).codex_chrome_children?.has(child.id)
        ||chromeStates.get(String(taskId))?.published.has(child.id))continue;
      const s = ensureChildState(taskId, child.id, wt);
      if (t - s.lastReadAt < ttlMs) continue; // per-child debounce
      if (s.host) {
        if (t < s.idleUntil) continue; // finished and caught up: slowed
        const failure = childHostFailures.get(s.host);
        if (failure && t < failure.until) continue; // host backing off after an ssh failure
      }
      s.lastReadAt = t;
      try { const p = s.tail(); if (p) out.push(p); } catch { /* per-child fail-safe */ }
    }
    return out;
  }

  /**
   * Synchronous, non-blocking entry point called by the live-feed service per task. Returns the
   * scheduled tail promise (production ignores it; tests await it), or null when skipped
   * (disabled / not a codex watch we tail / no ssh runner for a remote watch / debounced / a prior
   * tail still running). The off-switch (enabled()) is checked FIRST, so a disabled adapter does
   * ZERO reads — local OR remote.
   */
  function pump(taskId, wt, nowMs, _task, context) {
    try {
      if (!enabled()) {const s=chromeStates.get(String(taskId));if(s){clearChrome(taskId,s,false);chromeStates.delete(String(taskId));}return null;} // off-switch: zero local AND zero remote reads
      const t = Number.isFinite(nowMs) ? nowMs : now();
      if(!isChromeWatch(wt)){const old=chromeStates.get(String(taskId));if(old){clearChrome(taskId,old,false);chromeStates.delete(String(taskId));}}
      if (isLocalCodexWatch(wt)) {
        // Per-child worker-rollout tails (parity) run on their OWN cadence, independent of the
        // parent-notes debounce below — a debounced parent poll must not starve a child's narration.
        const chrome=isChromeWatch(wt)?pumpChrome(taskId,wt,t):null;
        pumpChildren(taskId, wt, t);
        const s = ensureState(taskId, wt);
        s.goalSync = context && typeof context.codexGoalSync === 'function' ? context.codexGoalSync : null;
        s.goalFloor = context && typeof context.codexGoalNoteFloorMs === 'function' ? context.codexGoalNoteFloorMs : null;
        if (t - s.lastReadAt < ttlMs) return chrome; // debounce within a cadence
        s.lastReadAt = t;
        const parent=s.tail();return chrome?Promise.all([chrome,parent]):parent; // wrapNonOverlapping → null if a prior tail is still in flight
      }
      return null;
    } catch {
      return null; // never throw into the service's synchronous path
    }
  }

  return {
    pump,
    enabled,
    drop: (taskId) => {
      const chrome=chromeStates.get(String(taskId));if(chrome){clearChrome(taskId,chrome,false);chromeStates.delete(String(taskId));}
      states.delete(String(taskId || ''));
      for (const key of childStates.keys()) if (key.startsWith(`${String(taskId || '')} `)) childStates.delete(key);
    },
    // test surface:
    _chromeStates:chromeStates,
    _runSsh: runSsh,
    _states: states,
    _childStates: childStates,
    _tailOnce: tailOnce,
    _childTailOnce: childTailOnce,
    _pumpChildren: pumpChildren,
    _ensureState: ensureState,
    _ensureChildState: ensureChildState,
  };
}

module.exports = {
  createCodexRolloutNotesAdapter,
  codexNotesFromLines,
  codexChildFactsFromRecords,
  codexChildOwnMetadataFromRecords,
  codexChildOwnMetadataFromLines,
  codexChildLineage,
  codexChildParentLinkRow,
  CODEX_CHILD_METADATA_SOURCE,
  CODEX_CHILD_METADATA_PLATFORMS,
  observeCodexChildLifecycle,
  codexPluginChildLifecycleWatch,
  codexChromeNativeParentScope,
  codexChromeNativeChildProjection,
  CHROME_CHILD_SOURCE,
  codexChildFactsFromLines,
  readNewRolloutBytes,
  readChildRolloutForward,
  readRemoteRolloutForward,
  isRemoteCodexWatch,
  remoteRolloutTailCommand,
  parseRemoteTailOutput,
  envFlagEnabled,
  FLAG_ENV,
  DEFAULT_INITIAL_TAIL_BYTES,
  DEFAULT_MAX_DELTA_BYTES,
  DEFAULT_TTL_MS,
  DEFAULT_REMOTE_INITIAL_BYTES,
  DEFAULT_REMOTE_MAX_DELTA_BYTES,
  REMOTE_SIZE_MARKER,
  SSH_TEST_MODE_REFUSAL,
};
