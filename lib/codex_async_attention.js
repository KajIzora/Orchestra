'use strict';

// One read-only source for async-question attention on the board, tray and feed.
// Execution tracking stays untouched. Hooks provide low-latency delivery/answers;
// the bound native rollout provides restart recovery and authoritative turn ends.
//
// SSH tasks (Megalist C19): the rollout lives on the other machine. With a `remote` reader
// (lib/codex_async_remote_attention.js) the same parsing runs over that reader's in-memory copy of
// the remote file, which it refreshes in the background, so this service never runs ssh itself.
// A remote hook is kept per machine: it can only ever count for a task bound on that same machine.
//
// ChatGPT Work tasks (Megalist C19, plan D10): Work fires no hooks, so a Work task's questions come
// from its local rollout alone. The same reads below open them at the question's own records and
// close them at the turn's task_complete / turn_aborted (or at an answer record, should Work ever
// write one). A Work file is accepted only by Work's own originator, never as "a file with no
// surface" (isCodexAsyncParentRollout), and only on this Mac.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { assertAllowedCodexTranscriptPath, extractCodexSessionMeta, extractCodexSessionKey } = require('./codex_tracker');
const { codexAsyncRouteForOriginator, createCodexAsyncQuestionState, consumeCodexAsyncHook, consumeCodexAsyncRecord,
  pendingCodexAsyncQuestions, isCodexAsyncQuestionReply, isLocalCodexAsyncBinding,
  isRemoteCodexAsyncBinding, isCodexAsyncParentRollout,
  isCodexChromeAsyncNativeHeader, isCodexChromeAsyncWatchForRollout } = require('./codex_async_questions');

const MAX_READ = 4 * 1024 * 1024;
const MAX_LINE = 1024 * 1024;
const HEAD_READ = 256 * 1024;
const MAX_ENTRIES = 100;
const MAX_REMOTE_ENTRIES = 32;
// TWO CLOCKS (SSH only). A remote rollout's record times come from the other Mac's clock, while a
// hook's time here is when THIS Mac received it. The two are compared in exactly two places: the
// hook replay floor (settleHooks, margin for the current turn's hooks only) and which hooks happened
// before a turn's end (ingestBytes). Both assume the clocks agree to within this margin. A larger difference can delay a hook-delivered
// question until its own rollout record is read, or file a hook answer on the wrong side of a turn's
// end in the history note (answered vs closed); it never opens a question nothing delivered.
// Local entries use no margin.
const REMOTE_CLOCK_TOLERANCE_MS = 2000;
const MAX_HOOKS = 256;
const MAX_TRANSITIONS = 1000;

function bindingForTask(task) {
  return task?.watch_tracking || task?.paused_watch_tracking || task?.completed_watch_tracking || null;
}

function localCodex(watch) {
  return isLocalCodexAsyncBinding(watch) && typeof watch.transcript_path === 'string';
}

function sessionKeysOf(watch) {
  return [watch.thread_id, watch.session_id,
    typeof watch.transcript_path === 'string' ? path.posix.basename(watch.transcript_path) : '']
    .map((value) => extractCodexSessionKey(typeof value === 'string' ? value : '')).filter(Boolean);
}

/**
 * Whether an SSH async hook may count at all: some task must be bound to that session on that SAME
 * machine (the hook's remote_host equals the binding's host). A hook from another machine, or for a
 * session no SSH task is bound to, is dropped (server.js still keeps it away from the hook store).
 */
function remoteAsyncHookMatchesBinding(body, bindings) {
  const host = typeof body?.remote_host === 'string' ? body.remote_host.trim() : '';
  const session = extractCodexSessionKey(typeof body?.session_id === 'string' ? body.session_id : '');
  if (!host || !session) return false;
  for (const watch of Array.isArray(bindings) ? bindings : []) {
    if (isRemoteCodexAsyncBinding(watch) && watch.host.trim() === host && sessionKeysOf(watch).includes(session)) return true;
  }
  return false;
}

function emptyStatus() {
  return { pending: [], transitions: [] };
}

function createCodexAsyncAttention({ homeDir = os.homedir(), maxReadBytes = MAX_READ,
  getTranscriptCandidates = () => [], remote = null } = {}) {
  const entries = new Map();
  const remoteEntries = new Map();
  const discoveries = new Map();
  let sequence = 0;

  // A resumed desktop task can keep its native thread UUID but start a new
  // rollout file. Hooks identify that file immediately; bounded, cached native
  // discovery also recovers it after Orchestra restarts with no fresh hooks.
  function discoverPaths(sessionId) {
    if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return [];
    const cached = discoveries.get(sessionId);
    if (cached && Date.now() - cached.at < 5000) return cached.paths;
    let budget = 10000, directories = 64;
    const found = [];
    function walk(directory, depth) {
      if (--directories < 0 || budget <= 0 || found.length >= 32) return;
      let dir;
      const rows = [];
      try {
        dir = fs.opendirSync(directory);
        let row;
        while (budget-- > 0 && (row = dir.readSync())) rows.push(row);
      } catch { return; }
      finally { if (dir) dir.closeSync(); }
      for (const row of rows.sort((a, b) => b.name.localeCompare(a.name))) {
        const candidate = path.join(directory, row.name);
        if (depth < 3 && row.isDirectory() && /^\d{2,4}$/.test(row.name)) walk(candidate, depth + 1);
        else if (depth === 3 && row.isFile() && row.name.startsWith('rollout-') &&
            row.name.endsWith('.jsonl') && row.name.includes(sessionId)) found.push(candidate);
        if (found.length >= 32) break;
      }
    }
    walk(path.join(homeDir, '.codex', 'sessions'), 0);
    const paths = found.slice(0, 8);
    if (discoveries.size >= MAX_ENTRIES) discoveries.delete(discoveries.keys().next().value);
    discoveries.set(sessionId, { at: Date.now(), paths });
    return paths;
  }

  function entryFor(rawPath) {
    let filePath;
    try { filePath = assertAllowedCodexTranscriptPath(rawPath, homeDir); }
    catch { return null; }
    if (!entries.has(filePath)) {
      if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value);
      entries.set(filePath, { filePath, hooks: [], ledger: [], ledgerKeys: new Set(),
        native: null, offset: 0, partial: Buffer.alloc(0), dropping: false, valid: false });
    }
    const entry = entries.get(filePath);
    entries.delete(filePath);
    entries.set(filePath, entry);
    return entry;
  }

  // The same entry shape for a file on another machine, keyed by (machine, remote path). The remote
  // reader validates both (a plain ssh host; a .jsonl under the remote ~/.codex/sessions).
  function remoteEntryFor(host, rawPath) {
    const target = remote ? remote.target(host, rawPath) : null;
    if (!target) return null;
    const key = `${target.host}\0${target.path}`;
    if (!remoteEntries.has(key)) {
      if (remoteEntries.size >= MAX_REMOTE_ENTRIES) remoteEntries.delete(remoteEntries.keys().next().value);
      remoteEntries.set(key, { host: target.host, filePath: target.path, hooks: [], ledger: [], ledgerKeys: new Set(),
        native: null, offset: 0, partial: Buffer.alloc(0), dropping: false, valid: false });
    }
    const entry = remoteEntries.get(key);
    remoteEntries.delete(key);
    remoteEntries.set(key, entry);
    return entry;
  }

  function remember(entry, transitions) {
    for (const event of transitions) {
      const key = JSON.stringify([event.type, event.turn_id, event.call_id, event.question_index]);
      const answeredKey = JSON.stringify(['answered', event.turn_id, event.call_id, event.question_index]);
      // A hook answer can precede (or permanently lack) its native alias. The
      // authoritative terminal must never relabel a proven answer as unanswered.
      if (event.type === 'closed' && entry.ledgerKeys.has(answeredKey)) continue;
      if (entry.ledgerKeys.has(key)) continue;
      entry.ledgerKeys.add(key);
      entry.ledger.push({ ...event, sequence: ++sequence, ledgerKey: key });
      if (entry.ledger.length > MAX_TRANSITIONS) {
        const old = entry.ledger.shift();
        entry.ledgerKeys.delete(old.ledgerKey);
      }
    }
  }

  function ingestHook(body, at = Date.now()) {
    // A remote hook needs the remote reader and a plain remote_host (a conflicting `host` is refused).
    const remoteHost = typeof body?.remote_host === 'string' ? body.remote_host.trim() : '';
    if (!body || ((body.remote_host || body.host) && (!remote || !remoteHost ||
        (body.host && body.host !== body.remote_host))) || body.agent_id || body.agentId ||
        body.parent_thread_id || body.thread_source === 'subagent' ||
        (body.source && typeof body.source === 'object' && body.source.subagent) ||
        !body.session_id || !body.turn_id) return;
    const event = body.hook_event_name || body.event_name;
    const isQuestion = ['PreToolUse', 'PostToolUse'].includes(event) && body.tool_name === 'request_user_input_async';
    const isReply = event === 'UserPromptSubmit' && isCodexAsyncQuestionReply(body.prompt);
    if (!isQuestion && !isReply) return;
    const entry = remoteHost ? remoteEntryFor(remoteHost, body.transcript_path) : entryFor(body.transcript_path);
    if (!entry) return;
    // An answer from that machine opens a short window in which a finished task's rollout is read
    // again, so a late answer that starts a new turn can re-arm it (plan D12).
    if (remoteHost && isReply) remote.noteReply(remoteHost, body.session_id);
    // Retain only this protocol, not unrelated tool output/prompts or credentials.
    const serialized = JSON.stringify({ hook_event_name: event, session_id: body.session_id,
      turn_id: body.turn_id, tool_name: body.tool_name, tool_use_id: body.tool_use_id,
      tool_input: isQuestion ? body.tool_input : undefined,
      tool_response: isQuestion ? body.tool_response : undefined, prompt: isReply ? body.prompt : undefined });
    if (serialized.length > 128 * 1024) return;
    entry.hooks.push({ body: JSON.parse(serialized), at });
    if (entry.hooks.length > MAX_HOOKS) entry.hooks.shift();
  }

  // (Re)open an entry for a file identity from its head bytes: the header must name a native parent
  // Codex CLI, Desktop or plugin session, or (a file on this Mac only) a ChatGPT Work parent (the
  // watch's own surface is matched in resolveStatus). An entry keyed by a machine (`entry.host`) is
  // an SSH file.
  function openEntry(entry, headText, identity) {
    const meta = extractCodexSessionMeta(headText);
    if (!isCodexAsyncParentRollout(meta, { remote: !!entry.host })) {
      throw new Error('Not a native parent Codex session');
    }
    if (meta.surface === 'chrome' && !isCodexChromeAsyncNativeHeader(meta, headText)) {
      throw new Error('Not the qualified native Chrome source');
    }
    if (entry.native) entry.hooks = [];
    let openedAt = 0;
    for (const line of headText.split('\n')) {
      try {
        const record = JSON.parse(line);
        if (record.type === 'session_meta') {
          openedAt = Date.parse(record.payload?.timestamp || record.timestamp || '') || 0;
          break;
        }
      } catch { /* Partial or malformed records do not establish identity. */ }
    }
    // The CLI and Desktop rules (plainReplies, outliveTurn) come from the header too: a windowed read (SSH tail, cold
    // open of a large rollout, a restart) never reaches the session_meta line the reducer would otherwise learn them from.
    Object.assign(entry, { native: createCodexAsyncQuestionState({ sessionId: meta.thread_id, chromeParent: meta.surface === 'chrome',
      ...codexAsyncRouteForOriginator(meta.originator) }), openedAt,
      meta, fileIdentity: identity, offset: 0, partial: Buffer.alloc(0), dropping: false,
      ledger: [], ledgerKeys: new Set(), replayFloor: 0, generationAt: 0 });
  }

  // Parse newly read bytes (already counted into entry.offset). `windowed` is true when the read
  // did not start at the file's first byte, so hooks older than the first readable record are dropped.
  function ingestBytes(entry, chunk, windowed) {
    let bytes = Buffer.concat([entry.partial, chunk]);
    let start = 0;
    for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
      const line = bytes.subarray(start, end);
      start = end + 1;
      if (entry.dropping) { entry.dropping = false; continue; }
      if (line.length > MAX_LINE) continue;
      let record;
      try { record = JSON.parse(line.toString('utf8')); } catch { continue; }
      if (record.type === 'event_msg' && record.payload?.type === 'task_started') {
        entry.generationAt = Math.max(entry.generationAt, Date.parse(record.timestamp || '') || 0);
      }
      if (!entry.replayFloor && windowed) entry.replayFloor = Date.parse(record.timestamp || '') || 0;
      // A delivery can be present in hooks before (or without) its native
      // alias. Close that published question too when its own native turn
      // ends; otherwise attention clears but its history loses the reason.
      if (record.type === 'event_msg' &&
          ['task_complete', 'turn_aborted'].includes(record.payload?.type) &&
          (record.payload.turn_id || !entry.combined || entry.combined.currentTurnId === entry.native.currentTurnId)) {
        const terminalAt = Date.parse(record.timestamp || '') || 0;
        const history = structuredClone(entry.combined || entry.native);
        // Remote: terminalAt is the other Mac's clock, event.at this Mac's (REMOTE_CLOCK_TOLERANCE_MS).
        const skew = entry.host ? REMOTE_CLOCK_TOLERANCE_MS : 0;
        for (const event of entry.hooks) {
          if (event.at <= terminalAt + skew) remember(entry, consumeCodexAsyncHook(history, event.body, event.at));
        }
        remember(entry, consumeCodexAsyncRecord(history, record));
      }
      remember(entry, consumeCodexAsyncRecord(entry.native, record));
    }
    entry.partial = Buffer.from(bytes.subarray(start));
    if (entry.partial.length > MAX_LINE) { entry.partial = Buffer.alloc(0); entry.dropping = true; }
  }

  // Replay recent hooks over the native snapshot, rather than feeding old
  // transcript bytes into a newer hook state and rewinding turn identity.
  function settleHooks(entry) {
    // Remote: replayFloor is the other Mac's clock, event.at this Mac's. The clock margin
    // (REMOTE_CLOCK_TOLERANCE_MS) keeps a hook just under the floor only when it belongs to the
    // rollout's CURRENT turn: an older turn's hook in that band may have ended in bytes this read
    // never saw, and keeping it would hold its question open for good.
    const currentTurn = entry.native.currentTurnId;
    entry.hooks = entry.hooks.filter((event) => !entry.native.terminalTurns.has(event.body.turn_id) &&
      (event.at >= entry.replayFloor || (!!entry.host && !!currentTurn && event.body.turn_id === currentTurn &&
        event.at >= entry.replayFloor - REMOTE_CLOCK_TOLERANCE_MS)));
    const combined = structuredClone(entry.native);
    for (const event of entry.hooks) remember(entry, consumeCodexAsyncHook(combined, event.body, event.at));
    entry.combined = combined;
  }

  function refresh(entry) {
    let fd;
    try {
      const root = fs.realpathSync(path.join(homeDir, '.codex', 'sessions'));
      const resolved = fs.realpathSync(entry.filePath);
      if (!resolved.startsWith(`${root}${path.sep}`)) throw new Error('Outside Codex sessions');
      fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw new Error('Not a file');
      const identity = `${stat.dev}:${stat.ino}`;
      if (!entry.native || identity !== entry.fileIdentity || stat.size < entry.offset) {
        const head = Buffer.alloc(Math.min(HEAD_READ, stat.size));
        fs.readSync(fd, head, 0, head.length, 0);
        openEntry(entry, head.toString('utf8'), identity);
        // Cold opens are bounded. A very old turn start outside this window is
        // unknown, not permission to infer a question from arbitrary prose.
        if (stat.size > maxReadBytes) {
          entry.offset = stat.size - maxReadBytes;
          entry.dropping = true;
        }
      }
      let remaining = Math.min(maxReadBytes, stat.size - entry.offset);
      if (remaining > 0) {
        const chunk = Buffer.alloc(remaining);
        const count = fs.readSync(fd, chunk, 0, chunk.length, entry.offset);
        entry.offset += count;
        ingestBytes(entry, chunk.subarray(0, count), entry.offset > maxReadBytes);
      }
      entry.valid = entry.offset === stat.size;
      settleHooks(entry);
    } catch {
      entry.valid = false;
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  // The SSH twin of refresh(): the bytes come from the remote reader's in-memory copy (never ssh
  // here). The copy holds only recent bytes, in order, never skipping any of the same file. The
  // entry is reopened from the copy's start (like a restart: only recent questions come back) when
  // the copy starts over (another file, a shrunk file) or, LIMIT, when this entry fell more than the
  // copy's window (512 KB) behind it because nothing asked for this task's status while that much
  // arrived: a reopen drops hook-delivered questions older than the window, which then show only if
  // their own rollout record is inside it. The copy itself never skips bytes of the same file.
  function refreshRemote(entry) {
    try {
      const snap = remote.snapshot(entry.host, entry.filePath);
      if (!snap) { entry.valid = false; return; }
      if (!entry.native || snap.identity !== entry.fileIdentity || entry.offset < snap.base) {
        openEntry(entry, snap.head.toString('utf8'), snap.identity);
        entry.offset = snap.base;
        entry.windowed = snap.base > 0;
        // Like the local cold window: a copy that does not start at the file's first byte starts
        // inside a record, so its first line is skipped.
        entry.dropping = !snap.aligned;
      }
      const chunk = snap.bytes.subarray(entry.offset - snap.base);
      if (chunk.length) {
        entry.offset += chunk.length;
        ingestBytes(entry, chunk, entry.windowed || entry.offset > maxReadBytes);
      }
      entry.valid = entry.offset === snap.size;
      settleHooks(entry);
    } catch {
      entry.valid = false;
    }
  }

  // Validate the bound entry against the watch, then let a newer same-session rollout (a resumed
  // task's new file) take over. Shared by local and SSH watches; `refreshOne`, `candidatePaths` and
  // `entryForPath` supply the side-specific reads.
  function resolveStatus(watch, bound, refreshOne, candidatePaths, entryForPath) {
    let entry = bound;
    refreshOne(entry);
    const sessionId = extractCodexSessionKey(watch.session_id || '');
    // Discovery may bind a rootUUID_resumeUUID basename. It is only an alias
    // when it names this exact, native-header-validated rollout, not a bare
    // mismatching UUID supplied by a caller.
    const basenameAlias = watch.session_id === path.basename(entry.filePath, '.jsonl') &&
      path.basename(entry.filePath).includes(entry.meta?.thread_id || '\0');
    if (!entry.valid || !entry.meta || (entry.meta.surface === 'chrome' &&
        !isCodexChromeAsyncWatchForRollout(watch, entry.meta)) || (watch.thread_id &&
        ![entry.meta.thread_id, entry.meta.session_meta_session_id].includes(extractCodexSessionKey(watch.thread_id))) || (sessionId &&
        ![entry.meta.thread_id, entry.meta.session_meta_session_id].includes(sessionId) && !basenameAlias) ||
        (watch.surface && entry.meta.surface !== watch.surface)) return emptyStatus();
    const boundMeta = entry.meta;
    for (const candidatePath of candidatePaths(boundMeta)) {
      if (candidatePath === entry.filePath) continue;
      const candidate = entryForPath(candidatePath);
      if (!candidate) continue;
      refreshOne(candidate);
      if (!candidate.valid || candidate.meta?.thread_id !== boundMeta.thread_id ||
          candidate.meta.surface !== boundMeta.surface || (candidate.meta.surface === 'chrome' &&
            !isCodexChromeAsyncWatchForRollout(watch, candidate.meta))) continue;
      // Late question answers or touched mtimes in an old rollout must not
      // overtake a newer native generation. Only starts/header creation rank it.
      const currentAt = Math.max(entry.generationAt, entry.openedAt);
      const candidateAt = Math.max(candidate.generationAt, candidate.openedAt);
      if (candidateAt > currentAt || (candidateAt === currentAt && candidate.openedAt > entry.openedAt)) entry = candidate;
    }
    // Openings are published only for the current turn (an old turn's card must not reappear), but
    // answers and closures are published for ANY turn: a turn's task_complete and the next turn's
    // task_started can land in one refresh, and the closure of the earlier turn is exactly what a feed
    // that already shows its card needs — the ring pump deduplicates by gate identity.
    return { pending: pendingCodexAsyncQuestions(entry.combined),
      transitions: entry.ledger.filter((event) => event.type !== 'opened' || event.turn_id === entry.combined.currentTurnId),
      sessionId: entry.meta.thread_id };
  }

  function localStatus(watch) {
    const entry = entryFor(watch.transcript_path);
    if (!entry) return emptyStatus();
    return resolveStatus(watch, entry, refresh, (boundMeta) => {
      let provided = [];
      try { provided = getTranscriptCandidates(watch) || []; } catch { /* Native discovery remains available. */ }
      return new Set([
        ...(Array.isArray(provided) ? provided.slice(0, 8) : []),
        ...[...entries.values()].filter((candidate) => candidate.hooks.some((event) =>
          event.body.session_id === boundMeta.thread_id)).map((candidate) => candidate.filePath).slice(-8),
        ...discoverPaths(boundMeta.thread_id),
      ]);
    }, entryFor);
  }

  // An SSH watch. Its newer resumed rollouts are found only through hooks from that same machine
  // (there is no remote directory walk). Plan D11: the background read is asked for only while the
  // task is linked and its turn is open (`running`: the live or gate-paused binding), while a
  // question is pending, or for a short window after an answer arrived from that machine.
  function remoteStatus(watch, { running = false } = {}) {
    const target = remote.target(watch.host, watch.transcript_path);
    if (!target) return emptyStatus();
    const bound = remoteEntryFor(target.host, target.path);
    if (!bound) return emptyStatus();
    const candidates = [];
    const status = resolveStatus(watch, bound, refreshRemote, (boundMeta) => {
      const paths = [...remoteEntries.values()].filter((candidate) => candidate.host === target.host &&
        candidate.hooks.some((event) => event.body.session_id === boundMeta.thread_id))
        .map((candidate) => candidate.filePath).slice(-8);
      candidates.push(...paths);
      return new Set(paths);
    }, (candidatePath) => remoteEntryFor(target.host, candidatePath));
    if (running === true || status.pending.length > 0 || remote.replyWindowOpen(target.host, sessionKeysOf(watch))) {
      for (const filePath of new Set([target.path, ...candidates])) remote.request(target.host, filePath);
    }
    return status;
  }

  /**
   * Pending questions and feed transitions for one binding. `options.running` (SSH only) says the
   * task is linked and its turn is still open, which is what lets the background remote read run.
   */
  function statusForWatch(watch, options = {}) {
    if (remote && isRemoteCodexAsyncBinding(watch)) return remoteStatus(watch, options || {});
    if (!localCodex(watch)) return emptyStatus();
    return localStatus(watch);
  }

  return { ingestHook, statusForWatch, bindingForTask };
}

/**
 * The live feed's async-question tail adapter (moved here from server.js unchanged, so a test can run
 * the production pump beside the other feed readers). Each poll it adds the question cards, answers
 * and closing notes the attention service reports for this task's binding that the ring does not show
 * yet, from the watch's link time (or the turn's start) on. For a ChatGPT Work task the Work rollout
 * reader (lib/live_feed_work_rollout.js) parses the same records into the same cards; the ring keeps
 * one copy of each.
 */
function createCodexAsyncFeedPump({ attention, ring }) {
  const { codexAsyncTransitionsToFeedEvents } = require('./live_turn_normalizer');
  return { pump(taskId, tracking) {
    const status = attention.statusForWatch(tracking);
    if (!status.transitions.length) return;
    const snapshot = ring.snapshot(taskId, null);
    const floor = snapshot.t0_abs_ms || Date.parse(tracking.linked_at || '') || 0;
    const signature = (event) => JSON.stringify([event.gate_id, event.kind, !!event.async_question_closed]);
    const known = new Set((snapshot.events || []).filter((event) => event.gate_id).map(signature));
    const events = codexAsyncTransitionsToFeedEvents(status.transitions)
      .filter((event) => event.abs_ms >= floor && !known.has(signature(event)));
    if (events.length) ring.append(taskId, events);
  } };
}

module.exports = { createCodexAsyncAttention, createCodexAsyncFeedPump, bindingForTask, isLocalCodexAsyncBinding,
  remoteAsyncHookMatchesBinding };
