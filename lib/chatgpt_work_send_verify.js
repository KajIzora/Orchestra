'use strict';

/*
 * chatgpt_work_send_verify — A22 for the chatgpt-work driver: a send is proven from the AGENT'S OWN
 * record, never from the click that caused it. Plus the turn-lifecycle reader that same record
 * carries.
 *
 * LANDED 2026-08-12 (CodexRebank T14). Authored screenless in Phase 3a, CORRECTED in Phase 3b
 * against the confirming probe's measurements.
 *
 * WHY THIS IS THE WHOLE BALLGAME. On a GUI surface the cheap "did the prompt go" oracles are the
 * click's exit code and the lazy Chromium AX tree. A22 exists because the AX oracle produced BOTH a
 * false negative and a false positive on this app family (Amendments.md:646-649). The strong oracle
 * is a record the agent wrote for its own purposes.
 *
 * THE RECORD (probe P3, then MEASURED for Work mode on 2026-08-12). The app-server child
 * (`/Applications/ChatGPT.app/Contents/Resources/codex … app-server`) holds `rollout-*.jsonl` files
 * open READ-WRITE under ~/.codex/sessions/YYYY/MM/DD/ — confirmed by lsof on the probe's own turn
 * (fd 68u on the rollout, fd 23u on ~/.codex/thread-writer-locks/<thread>.lock). Their first line is
 * a `session_meta` record, and it names the writer.
 *
 * ------------------------------------------------------------------------------------------------
 * F6 — THE FALSIFIED PREMISE THIS FILE WAS BUILT ON, AND THE FIX.
 *
 * Phase 3a hard-coded `ORIGINATOR_APP = 'Codex Desktop'` from probe P3's CODEX-mode rollouts. The
 * measured Work-mode turn writes:
 *
 *     originator = "codex_work_desktop"        (rollout-2026-08-11T19-04-38-019ff3b6-ea27-….jsonl)
 *
 * so `isAgentOwnedRollout()` returned FALSE and every genuine Work send would have verified as
 * `no-agent-rollout`. ORIGINATOR IS MODE-SPECIFIC, NOT APP-SPECIFIC. The accepted value is therefore
 * a SET — today exactly {codex_work_desktop}, the one value measured in Work mode — and
 * 'Codex Desktop' moves to KNOWN_OTHER_MODE_ORIGINATORS, rejected BY NAME so a Codex-mode rollout
 * sitting in the same directory can never be mistaken for this surface's evidence.
 *
 * F7 — THE ATTRIBUTION HAZARD, AND WHY "NEWEST" IS NOT AN ORACLE. One prompt spawned FOUR thread
 * ids on DIFFERENT models: 019ff3b6-ea27 (gpt-5.6-sol, xhigh, the real conversation, 46 log rows)
 * alongside 019ff3b6-ee24 (gpt-5.6-terra, 63 rows), -eb5c (24 rows), -ecc8 (1 row), and later
 * 019ff38-1134 (gpt-5.6-luna). **ONLY THE REAL CONVERSATION GETS A ROLLOUT FILE.** So:
 *
 *   - the ROLLOUT FILE'S EXISTENCE is the real-conversation discriminator (threadIdsWithRollouts);
 *   - "the newest thread id" is NOT an oracle and this module offers no such function;
 *   - "the newest rollout" is NOT the oracle either — Orchestra's own harness writes into the SAME
 *     directory, so a harness file is routinely the newest. `originator` decides membership, and the
 *     TOKEN decides which member is the turn we drove.
 *
 * A token found only under the harness originator is observer contamination and must be REJECTED
 * (SignalWiring.MD:335-337): it proves the harness echoed its own prompt, not that the app sent one.
 *
 * SUB-AGENT ATTRIBUTION IS STRUCTURAL, AND ALREADY PRESENT. Every app rollout probe P3 read was a
 * sub-agent session whose `session_meta.source` carried
 * `{subagent:{thread_spawn:{parent_thread_id, depth, agent_path, agent_nickname}}}`. Read narrowly:
 * established for the app in general (those were Codex-mode conversations); the measured Work turn
 * was a ROOT conversation, so Work-mode sub-agent shape is still UNMEASURED.
 *
 * KNOWN DUPLICATION, FLAGGED FOR THE LANDING STEP. lib/codex_tracker.js:378-420 has a `session_meta`
 * reader (extractCodexSessionMeta) that overlaps parseSessionMeta. At registration, export and reuse
 * it (preferred) or add a test pinning the two against one fixture.
 *
 * PURE MODULE. No requires, no I/O: the caller reads the files (it owns the filesystem) and hands
 * this module their text. Everything here is a total function of its arguments.
 */

// ---- originators -------------------------------------------------------------------------------

// MEASURED, Work mode, 2026-08-12: evidence/probes/work-turn-2026-08-12T0212Z.md +
// evidence/probes/t14-artifacts/rollout-work-turn-019ff3b6-ea27.jsonl (line 1).
const ORIGINATOR_WORK = 'codex_work_desktop';
// The accepted set for THIS surface. A set, not a string, because originator tracks the app's
// product/composer MODE — the next mode this pack learns to drive adds a member here, and nothing
// else in this file changes.
const ACCEPTED_ORIGINATORS = Object.freeze([ORIGINATOR_WORK]);
// Orchestra's own harness — the contamination detector, kept verbatim from Phase 3a.
const ORIGINATOR_HARNESS = 'orchestra-agent-watch-harness';
// Originators that are REAL app records but belong to a DIFFERENT mode of the same app. Rejected by
// name (not by falling through to "foreign"), because a Codex-mode rollout in the same directory is
// the single most likely thing to be mistaken for this surface's evidence.
const KNOWN_OTHER_MODE_ORIGINATORS = Object.freeze({
  'Codex Desktop': 'the app\'s CODEX product mode (probe P3) — a different surface, owned by codex-desktop',
});
// Where the app-server writes them (probe P2 held two of these open read-write; the confirming
// probe measured fd 68u on the turn's own file).
const ROLLOUT_DIR_GLOB = '~/.codex/sessions/<yyyy>/<mm>/<dd>/rollout-<ts>-<uuid>.jsonl';

const VERDICT = Object.freeze({
  OK: 'ok',
  NO_AGENT_ROLLOUT: 'no-agent-rollout',
  NO_TOKEN: 'token-not-in-any-agent-rollout',
  HARNESS_ONLY: 'token-only-in-harness-rollout',
  // F7's failure mode made explicit: a token that is unique per turn must land in exactly one
  // rollout. Two matches means the token was reused (or the window is wrong), and picking one of
  // them — by mtime or otherwise — would be the "newest" oracle sneaking back in.
  AMBIGUOUS: 'token-in-more-than-one-agent-rollout',
});

// ---- lifecycle record types (MEASURED on the one Work turn) --------------------------------------

/*
 * The turn's own lifecycle, as the app-server writes it into the rollout. Measured shape, in order:
 *   event_msg/task_started   turn_id, started_at, model_context_window, collaboration_mode_kind
 *   event_msg/user_message   the prompt, verbatim
 *   event_msg/agent_message  phase "commentary"    (interim)
 *   response_item/custom_tool_call + event_msg/patch_apply_end
 *   event_msg/agent_message  phase "final_answer"  (secondary done marker)
 *   event_msg/task_complete  turn_id, last_agent_message, started_at, completed_at, duration_ms,
 *                            time_to_first_token_ms                     <- PRIMARY DONE SIGNAL
 * SCOPE: one turn, one model, one shape. This is a CANDIDATE done signal (signals.json), not a
 * wired one — wiring is the human step after hunt -> tail -> plan review.
 */
const TURN_EVENT = Object.freeze({
  STARTED: 'task_started',
  COMPLETE: 'task_complete',
  // THE SECOND TERMINAL. A turn ends at exactly ONE of `task_complete` or `turn_aborted` — never
  // both, never neither — which is the codex family's own invariant, not an assumption made here:
  // lib/codex_tracker.js:964-978 branches on precisely those two and calls them
  // `completion_signal` vs `aborted`, and a scan of the 40 rollouts in ~/.codex/sessions that carry
  // `turn_aborted` found no `task_started` closed by both.
  //
  // Until CodexRebank2 T7's final-scenario batch this file knew only the first of the two, which is
  // why a cancelled turn was not merely ungraded here but UNOBSERVABLE: `turnCompletion` waits for a
  // `task_complete` that a cancelled turn never writes, so the flow's step 7 would have burned its
  // whole 600s timeout and then thrown — reporting a cancelled turn as an unproven done. The gap was
  // never a decision about cancel semantics; it was this constant having four members.
  ABORTED: 'turn_aborted',
  AGENT_MESSAGE: 'agent_message',
  USER_MESSAGE: 'user_message',
});
const AGENT_MESSAGE_PHASE = Object.freeze({ COMMENTARY: 'commentary', FINAL_ANSWER: 'final_answer' });

/**
 * Normalize an originator for comparison. The two measured spellings differ in case AND separator
 * ('Codex Desktop' vs 'codex_work_desktop'), so both are folded — but a DIFFERENT originator never
 * folds onto an accepted one.
 * @param {string} value
 * @returns {string}
 */
function normalizeOriginator(value) {
  return String(value == null ? '' : value).trim().toLowerCase().replace(/[\s_-]+/g, ' ');
}

const ACCEPTED_ORIGINATOR_KEYS = Object.freeze(ACCEPTED_ORIGINATORS.map(normalizeOriginator));

/**
 * Is this rollout one THIS SURFACE wrote? (F6: mode-specific — a set, not one string.)
 * @param {{originator?:string}} meta
 * @returns {boolean}
 */
function isAgentOwnedRollout(meta) {
  return ACCEPTED_ORIGINATOR_KEYS.includes(normalizeOriginator(meta && meta.originator));
}

/**
 * Is this rollout header (lib/codex_tracker.js extractCodexSessionMeta) a Work PARENT conversation
 * that Orchestra's rollout readers may follow? One test shared by the three readers that key on it:
 * the completed-watch re-arm (lib/codex_completed_watch_generation.js), the child gate and done hold
 * (lib/codex_work_child_gate.js) and async questions (lib/codex_async_questions.js). All three need
 * the same three facts: Work's own originator (isAgentOwnedRollout), no surface name (the Codex
 * surface enum leaves Work unattributed; a named Codex product never counts as Work), and not a
 * sub-agent (a child's rollout is not the conversation the task is linked to).
 * @param {{originator?:string, surface?:string, is_subagent?:boolean}} meta
 * @returns {boolean}
 */
function isChatGptWorkParentRollout(meta) {
  return !!meta && !meta.is_subagent && !meta.surface && isAgentOwnedRollout(meta);
}

/**
 * Is this rollout one WE wrote (the harness)? Used to reject observer contamination explicitly
 * rather than by omission — a rejected match is a finding, not a silence.
 * @param {{originator?:string}} meta
 * @returns {boolean}
 */
function isHarnessOwnedRollout(meta) {
  return normalizeOriginator(meta && meta.originator) === normalizeOriginator(ORIGINATOR_HARNESS);
}

/**
 * Is this a real app rollout from a DIFFERENT mode of the same app?
 * @param {{originator?:string}} meta
 * @returns {string} the reason, or '' when it is not one
 */
function otherModeOriginatorReason(meta) {
  const key = normalizeOriginator(meta && meta.originator);
  for (const [name, why] of Object.entries(KNOWN_OTHER_MODE_ORIGINATORS)) {
    if (normalizeOriginator(name) === key) return `${name} — ${why}`;
  }
  return '';
}

/**
 * Parse the `session_meta` record out of a rollout's text. session_meta is the FIRST line of the
 * file, so a head read is enough; this scans all supplied lines and stops at the first one.
 *
 * @param {string} text rollout jsonl content (head is sufficient)
 * @returns {{ok:boolean, meta:object|null, error:string|null}}
 */
function parseSessionMeta(text) {
  for (const line of String(text == null ? '' : text).split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    if (!obj || obj.type !== 'session_meta') continue;
    const payload = obj.payload && typeof obj.payload === 'object' ? obj.payload : {};
    const spawn = payload.source && typeof payload.source === 'object' ? payload.source.subagent?.thread_spawn : null;
    return {
      ok: true,
      error: null,
      meta: {
        originator: typeof payload.originator === 'string' ? payload.originator.trim() : '',
        cliVersion: typeof payload.cli_version === 'string' ? payload.cli_version.trim() : '',
        threadId: typeof payload.id === 'string' ? payload.id.trim() : '',
        sessionId: typeof payload.session_id === 'string' ? payload.session_id.trim() : '',
        cwd: typeof payload.cwd === 'string' ? payload.cwd : '',
        // Sub-agent attribution, recorded structurally by the app (probe P3).
        parentThreadId:
          (typeof payload.parent_thread_id === 'string' && payload.parent_thread_id.trim())
          || (typeof spawn?.parent_thread_id === 'string' && spawn.parent_thread_id.trim())
          || '',
        depth: Number.isFinite(Number(spawn?.depth)) ? Number(spawn.depth) : null,
        agentPath: typeof spawn?.agent_path === 'string' ? spawn.agent_path : '',
        agentNickname: typeof spawn?.agent_nickname === 'string' ? spawn.agent_nickname : '',
        isSubagent: Boolean(spawn) || Boolean(typeof payload.parent_thread_id === 'string' && payload.parent_thread_id.trim()),
      },
    };
  }
  return { ok: false, meta: null, error: 'no session_meta record in the supplied text' };
}

/**
 * The turn lifecycle carried by one rollout — the CANDIDATE start/done signal, read out of the
 * agent's own record rather than from the UI.
 *
 * Returns every task_started/task_complete pair it finds plus the final_answer marker, so a caller
 * can grade a multi-turn file. Nothing here decides that these ARE the done signal: signals.json
 * records them as `candidate`, and flipping a candidate to wired stays the human step after a real
 * tail run.
 *
 * @param {string} text rollout jsonl content
 * @returns {{started:Array<object>, completed:Array<object>, finalAnswers:Array<object>, prompts:Array<string>}}
 */
function parseTurnLifecycle(text) {
  const started = [];
  const completed = [];
  const aborted = [];
  const finalAnswers = [];
  const prompts = [];
  /*
   * WHY THE ABORT IS ATTRIBUTED POSITIONALLY AND THE COMPLETE IS NOT.
   *
   * `task_complete` carries its own `turn_id`, so it needs no context to be attributed. The measured
   * `turn_aborted` payload does NOT: its shape is `{"type":"event_msg","payload":{"type":
   * "turn_aborted"}}` and nothing in it names a turn. Dropping it for want of an id would make the
   * cancel terminal unattributable and hand the scenario back as "unmeasurable" for a reason that is
   * only a field's absence.
   *
   * So it is attributed the way `turnIdForToken` (below) already attributes a PROMPT, using the same
   * measured ordering fact: within one turn `task_started` precedes everything else that turn
   * writes, and a Work conversation appends turns to ONE rollout in order. The turn that owns an
   * abort is therefore the LAST `task_started` at or before it. This is a real inference and it is
   * labelled as one — `turnIdSource` says `positional` so a reader never mistakes it for a field the
   * app supplied, and a future build that starts stamping `turn_id` on the abort is preferred over
   * the inference rather than silently agreeing with it.
   */
  for (const line of String(text == null ? '' : text).split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    if (!obj || obj.type !== 'event_msg' || !obj.payload || typeof obj.payload !== 'object') continue;
    const p = obj.payload;
    if (p.type === TURN_EVENT.STARTED) {
      started.push({ turnId: p.turn_id || '', startedAt: p.started_at ?? null, ts: obj.timestamp || '' });
    } else if (p.type === TURN_EVENT.COMPLETE) {
      completed.push({
        turnId: p.turn_id || '',
        startedAt: p.started_at ?? null,
        completedAt: p.completed_at ?? null,
        durationMs: Number.isFinite(Number(p.duration_ms)) ? Number(p.duration_ms) : null,
        timeToFirstTokenMs: Number.isFinite(Number(p.time_to_first_token_ms)) ? Number(p.time_to_first_token_ms) : null,
        lastAgentMessage: typeof p.last_agent_message === 'string' ? p.last_agent_message : '',
        ts: obj.timestamp || '',
      });
    } else if (p.type === TURN_EVENT.ABORTED) {
      const owner = p.turn_id || (started.length ? started[started.length - 1].turnId : '');
      aborted.push({
        turnId: owner,
        turnIdSource: p.turn_id ? 'payload' : 'positional',
        reason: typeof p.reason === 'string' ? p.reason : '',
        ts: obj.timestamp || '',
      });
    } else if (p.type === TURN_EVENT.AGENT_MESSAGE && p.phase === AGENT_MESSAGE_PHASE.FINAL_ANSWER) {
      finalAnswers.push({ message: typeof p.message === 'string' ? p.message : '', ts: obj.timestamp || '' });
    } else if (p.type === TURN_EVENT.USER_MESSAGE && typeof p.message === 'string') {
      prompts.push(p.message);
    }
  }
  return { started, completed, aborted, finalAnswers, prompts };
}

/**
 * THE TURN ID FOR THIS SEND — and the false-done it exists to prevent.
 *
 * MEASURED LIVE (T7 session 2, run 6): a Work conversation APPENDS TO ONE ROLLOUT FILE across turns.
 * The file this run wrote to was created at 08:06 and already held several completed turns. So
 * `turnCompletion` with no turn id — which takes the LAST `task_complete` in the file — would have
 * reported DONE from a turn that finished hours earlier, instantly, before this turn had produced
 * anything. A done that is not ours is worse than no done at all: it would have "passed" step 7 and
 * graded a recording of somebody else's work.
 *
 * THE ORDER IS MEASURED, and it is the reason this scans backwards rather than forwards. In the
 * captured lifecycle `event_msg/task_started` PRECEDES `event_msg/user_message` within the same turn
 * (recovered fixture rollout-work-turn-019ff3b6-ea27.jsonl: task_started at line 1, user_message at
 * line 9). So the turn that owns a prompt is the LAST task_started AT OR BEFORE the line carrying
 * that prompt — never the first one after it, which would be the NEXT turn.
 *
 * @param {string} text one rollout's JSONL
 * @param {string} token the unique per-send token
 * @returns {string} the turn id, or '' when the token is not in this rollout
 */
function turnIdForToken(text, token) {
  const wanted = String(token || '').trim();
  if (!wanted) return '';
  const lines = String(text == null ? '' : text).split(/\r?\n/);
  let lastStarted = '';
  let tokenSeen = false;
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    // THE TOKEN IS MATCHED ON THE RAW LINE, exactly as verifySend matches it, and NOT on a
    // particular payload shape. MEASURED (session 2, run 8): this app records the prompt as
    // `response_item / message` with NO `event_msg/user_message` line anywhere in the rollout, while
    // the recovered T7 fixture has `event_msg/user_message`. Keying on one of those two shapes makes
    // the turn unidentifiable on whichever surface writes the other, and the run refuses a send it
    // had already proven — which is what happened.
    if (!tokenSeen && t.includes(wanted)) {
      // The turn that OWNS this prompt is the last one started at or before it: measured, the app
      // writes `task_started` BEFORE the prompt line within a turn (run 8: started at line 1, prompt
      // at line 8).
      if (lastStarted) return lastStarted;
      tokenSeen = true;
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    if (!obj || obj.type !== 'event_msg' || !obj.payload || typeof obj.payload !== 'object') continue;
    if (obj.payload.type !== TURN_EVENT.STARTED) continue;
    const turnId = String(obj.payload.turn_id || '');
    // Fallback for a writer that emits the prompt BEFORE the turn starts: the first task_started
    // after the prompt. Safe because a conversation runs its turns one at a time, so there is no
    // other turn that could start between our send and ours starting.
    if (tokenSeen) return turnId;
    lastStarted = turnId;
  }
  return '';
}

/**
 * The sub-agent attribution view of a parsed meta — what basic-sub-agent / sub-agent-permission
 * grade against.
 * @param {object} meta from parseSessionMeta
 * @returns {{threadId:string, parentThreadId:string, depth:number|null, agentPath:string, nickname:string, isSubagent:boolean}}
 */
function rolloutAttribution(meta) {
  return {
    threadId: (meta && meta.threadId) || '',
    parentThreadId: (meta && meta.parentThreadId) || '',
    depth: meta && Number.isFinite(meta.depth) ? meta.depth : null,
    agentPath: (meta && meta.agentPath) || '',
    nickname: (meta && meta.agentNickname) || '',
    isSubagent: Boolean(meta && meta.isSubagent),
  };
}

/**
 * F7. The real-conversation discriminator: the thread ids that HAVE a rollout file.
 *
 * One prompt produced four thread ids in logs_2.sqlite and only one of them — the conversation the
 * user actually drove — got a rollout. So a thread id seen in the log but absent from this set is a
 * background turn on some other model, and grading it would attribute the wrong work.
 *
 * @param {Array<{path?:string, text:string}>} rollouts
 * @returns {string[]} thread ids, in the order supplied
 */
function threadIdsWithRollouts(rollouts) {
  const out = [];
  for (const r of rollouts || []) {
    const meta = parseSessionMeta(r && r.text).meta;
    if (meta && meta.threadId) out.push(meta.threadId);
  }
  return out;
}

/**
 * F7. Is this thread id a real conversation (i.e. does it own a rollout)?
 *
 * NB there is deliberately NO newestThreadId() in this module. The measured hazard is precisely
 * that the newest thread id belongs to a background turn on another model.
 *
 * @param {string} threadId
 * @param {Array<object>} rollouts
 * @returns {boolean}
 */
function isRealConversationThread(threadId, rollouts) {
  const wanted = String(threadId || '').trim();
  if (!wanted) return false;
  return threadIdsWithRollouts(rollouts).includes(wanted);
}

/**
 * Does this rollout carry the prompt token? Matched against the raw text, because the user message
 * can be recorded as a `response_item` or an `event_msg`. MEASURED: Work mode records it as
 * `event_msg/user_message` with the prompt verbatim, so a caller that wants the stronger typed
 * match can use parseTurnLifecycle().prompts; this raw-substring form stays the default because it
 * also catches the token wherever else the record echoes it.
 * @param {string} text
 * @param {string} token
 * @returns {boolean}
 */
function rolloutCarriesToken(text, token) {
  const t = String(token == null ? '' : token);
  if (!t.trim()) throw new TypeError('chatgpt_work_send_verify: a send token is required (an empty token matches everything)');
  return String(text == null ? '' : text).includes(t);
}

/**
 * A22. Prove the prompt was SENT, from the agent's own record.
 *
 * THE ORACLE, IN ORDER:
 *   1. membership — `originator` is in ACCEPTED_ORIGINATORS (F6: mode-specific set). Harness and
 *      other-mode records are rejected BY NAME, each with its reason.
 *   2. identity   — exactly ONE accepted rollout carries the turn's unique token. Not the newest
 *      file, not the newest thread: only the real conversation owns a rollout at all (F7), so the
 *      token picks the turn out of that set. Two matches is AMBIGUOUS and fails.
 *   3. (optional) window — `sinceMs` rejects an accepted rollout that predates the send, which is
 *      what stops a reused token from certifying an old turn.
 *
 * @param {{rollouts: Array<{path:string, mtimeMs:number, text:string}>, token: string, sinceMs?: number}} args
 * @returns {{ok:boolean, verdict:string, rolloutPath:string|null, attribution:object|null, lifecycle:object|null, reason:string, rejected:Array<object>}}
 */
function verifySend({ rollouts, token, sinceMs = null } = {}) {
  if (!Array.isArray(rollouts)) throw new TypeError('chatgpt_work_send_verify: rollouts must be an array');
  if (typeof token !== 'string' || !token.trim()) throw new TypeError('chatgpt_work_send_verify: a non-empty send token is required');
  const since = Number.isFinite(Number(sinceMs)) ? Number(sinceMs) : null;

  const accepted = [];
  const rejected = [];
  for (const r of rollouts) {
    const meta = parseSessionMeta(r && r.text).meta;
    const carries = rolloutCarriesToken(r && r.text, token);
    if (!meta) {
      rejected.push({ path: r && r.path, reason: 'no session_meta record', carriesToken: carries });
      continue;
    }
    if (isHarnessOwnedRollout(meta)) {
      rejected.push({ path: r && r.path, reason: `harness-originated (${meta.originator}) — observer contamination`, carriesToken: carries });
      continue;
    }
    const otherMode = otherModeOriginatorReason(meta);
    if (otherMode) {
      rejected.push({ path: r && r.path, reason: `other-mode originator ${otherMode}`, carriesToken: carries });
      continue;
    }
    if (!isAgentOwnedRollout(meta)) {
      rejected.push({ path: r && r.path, reason: `foreign originator "${meta.originator}"`, carriesToken: carries });
      continue;
    }
    /*
     * SUB-AGENT ROLLOUTS ARE NOT CANDIDATES FOR "WHICH CONVERSATION IS THIS SEND'S".
     *
     * MEASURED THE FIRST TIME THIS SURFACE EVER SPAWNED ONE (CodexRebank2 T7, w18, 2026-08-28,
     * basic-sub-agent probe). The parent turn called `spawn_agent`, and six seconds after the
     * parent's rollout appeared the app wrote a SECOND one:
     *
     *   rollout-…-01a04a69-1997-… thread_source "subagent", depth 1, nickname "Bacon",
     *   parent_thread_id 01a04a68-ffa3-… (the parent), its own task_complete —
     *   AND IT CARRIES THE PARENT'S SEND TOKEN, because the child inherits the parent's context.
     *
     * Both rollouts have the accepted originator (`codex_work_desktop` — a child is still this
     * surface's own record), both carry the token, so the identity oracle saw TWO matches and
     * correctly refused as AMBIGUOUS. The consequence was not a wrong answer but a HANG: `verifySend`
     * had already proven the send before the child existed, and the later `joinTurnRollout` polls
     * went ambiguous forever, so `awaitTurnComplete` never resolved on a turn that had in fact
     * completed. Every sub-agent scenario on this surface would have failed that way.
     *
     * THE FIX IS AN IDENTITY RULE, NOT A TIEBREAK. A child is not a rival candidate that happens to
     * lose; it is a different KIND of record — the conversation this send created is a ROOT thread,
     * and a thread with a parent is by construction not it. Picking the parent by mtime or by
     * "fewest hops" would be the newest-thread oracle wearing a different hat (F7). So children are
     * rejected BY NAME here, and the rejection keeps its evidence (the parent id and nickname) so a
     * reader can see the tree rather than a silently shorter list.
     *
     * The child is not discarded as EVIDENCE — it is precisely what `basic-sub-agent` grades against
     * (rolloutAttribution reads it). It is only disqualified from being mistaken for the root.
     */
    if (meta.isSubagent) {
      rejected.push({
        path: r && r.path,
        reason: `sub-agent rollout (depth ${meta.depth == null ? '?' : meta.depth}, parent ${meta.parentThreadId || '?'}`
          + `${meta.agentNickname ? `, nickname "${meta.agentNickname}"` : ''}) — a child inherits the parent's `
          + 'context and so carries its token, but the send created the ROOT thread, not this one',
        carriesToken: carries,
        subagent: rolloutAttribution(meta),
      });
      continue;
    }
    if (since != null && Number(r.mtimeMs) < since) {
      rejected.push({ path: r && r.path, reason: `predates the send (mtime ${r.mtimeMs} < ${since})`, carriesToken: carries });
      continue;
    }
    accepted.push({ path: r.path, mtimeMs: Number(r.mtimeMs) || 0, meta, text: r.text, carriesToken: carries });
  }

  if (!accepted.length) {
    const contaminated = rejected.some((r) => r.carriesToken && /harness-originated/.test(r.reason));
    return {
      ok: false,
      verdict: contaminated ? VERDICT.HARNESS_ONLY : VERDICT.NO_AGENT_ROLLOUT,
      rolloutPath: null,
      attribution: null,
      lifecycle: null,
      reason: contaminated
        ? `the token appears only in rollouts we wrote ourselves (originator ${ORIGINATOR_HARNESS}). That is observer `
          + 'contamination, not evidence the app sent anything.'
        : `no rollout with an accepted originator (${ACCEPTED_ORIGINATORS.join(', ')}) was found in the supplied set. `
          + 'originator is MODE-SPECIFIC (F6): a Codex-mode rollout in the same directory is not this surface\'s evidence.',
      rejected,
    };
  }

  const matches = accepted.filter((a) => a.carriesToken);
  if (!matches.length) {
    return {
      ok: false,
      verdict: VERDICT.NO_TOKEN,
      rolloutPath: null,
      attribution: null,
      lifecycle: null,
      reason: `${accepted.length} rollout(s) with an accepted originator were found and NONE carries the token. `
        + 'The send is unproven — a failed step, not a slow one.',
      rejected,
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      verdict: VERDICT.AMBIGUOUS,
      rolloutPath: null,
      attribution: null,
      lifecycle: null,
      reason: `the token appears in ${matches.length} accepted rollouts (${matches.map((m) => m.path).join(', ')}). `
        + 'A per-turn token must match exactly one; choosing the newest would be the "newest file" oracle F7 falsified. '
        + 'Use a unique token per send, or pass sinceMs to bound the window.',
      rejected,
    };
  }

  const hit = matches[0];
  return {
    ok: true,
    verdict: VERDICT.OK,
    rolloutPath: hit.path,
    attribution: rolloutAttribution(hit.meta),
    lifecycle: parseTurnLifecycle(hit.text),
    reason: `token found in the one rollout written by an accepted originator ("${hit.meta.originator}")`,
    rejected,
  };
}

/*
 * THE SET-VALUE DELIVERY PROOF (CodexFamilyCovered T4).
 *
 * `ax_type_verified` proves a typed delivery by BYTE EQUALITY against the field's read-back, and
 * that is the right bar for every single-line prompt this surface sends. It is an impossible bar for
 * a markdown TEMPLATE: measured three times live (T7 session 2), this composer collapses blank
 * lines, exposes only the first line in AXValue, and consumes backticks as inline-code markup. A
 * template delivered through `--set-value` therefore CANNOT read back byte-for-byte, and a proof
 * that demands it would refuse every correct delivery.
 *
 * SO THE BAR MOVES, IT DOES NOT DISAPPEAR, and it moves onto three independent facts:
 *
 *   1. NON-EMPTY. An AXValue that reads back empty means the write landed somewhere that is not the
 *      composer (the address is an ordinal guess until probe R4 measures a label), or was rejected.
 *      This is the failure the whole proof exists to catch, because ax_click reports OK either way.
 *   2. THE SEND TOKEN IS PRESENT. The token rides on the prompt's FIRST line precisely so this check
 *      survives the "only the first line is exposed" transformation — a token stamped at the end of
 *      a template would be unreadable on a surface that renders one line, and a check that cannot
 *      fire is not a check.
 *   3. THE FIRST LINE'S PLAIN PROSE MATCHES. Markdown markers are stripped from BOTH sides before
 *      comparing, because the editor renders them away; what is left is text the editor is measured
 *      to reproduce verbatim.
 *
 * AND THE ROLLOUT PROOF STILL RUNS. This function proves the FIELD holds the prompt; `verifySend`
 * above proves the AGENT received it. Neither replaces the other, and the send is not proven until
 * both have passed — which is why this returns a verdict rather than throwing: the caller stamps the
 * refusal with its own step name.
 */
const SET_VALUE_VERDICT = Object.freeze({
  OK: 'ok',
  EMPTY_READBACK: 'empty-readback',
  TOKEN_ABSENT: 'token-absent',
  PREFIX_MISMATCH: 'prefix-mismatch',
  NO_INTENT: 'no-intended-text',
});

const MARKDOWN_LEADER_RE = /^\s*(?:#{1,6}\s+|[-*+]\s+|>\s+|\d+[.)]\s+)+/;
const MARKDOWN_INLINE_RE = /[`*_~]+/g;

/**
 * The plain prose a markdown editor will actually render for one source line: leading block markers
 * removed, inline emphasis/code markers removed, whitespace collapsed.
 * @param {string} line
 * @returns {string}
 */
function plainProseLine(line) {
  return String(line == null ? '' : line)
    .replace(MARKDOWN_LEADER_RE, '')
    .replace(MARKDOWN_INLINE_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Prove a `--set-value` delivery from the composer's own read-back.
 *
 * @param {{intended:string, observed:string, token:string, prefixChars?:number}} args
 * @returns {{ok:boolean, verdict:string, reason:string, prefix:string, observedFirstLine:string, observedLength:number}}
 */
function proveSetValueDelivery(args = {}) {
  const intended = String(args.intended == null ? '' : args.intended);
  const observed = String(args.observed == null ? '' : args.observed);
  const token = String(args.token || '').trim();
  const prefixChars = Number.isInteger(args.prefixChars) && args.prefixChars > 0 ? args.prefixChars : 40;
  const observedFirstLine = plainProseLine(observed.split(/\r?\n/)[0] || '');
  const base = {
    prefix: '', observedFirstLine, observedLength: observed.length,
  };
  if (!intended.trim()) {
    return { ...base, ok: false, verdict: SET_VALUE_VERDICT.NO_INTENT, reason: 'no intended text was supplied, so there is nothing to prove a delivery against' };
  }
  const prefix = plainProseLine(intended.split(/\r?\n/)[0] || '').slice(0, prefixChars);
  if (!observed.trim()) {
    return {
      ...base,
      prefix,
      ok: false,
      verdict: SET_VALUE_VERDICT.EMPTY_READBACK,
      reason: 'the composer read back EMPTY after the set-value. The write reported success, so the '
        + 'element it wrote to is not the composer (the set-value address is an ordinal until it is '
        + 'measured) — refusing before Send rather than committing an empty turn.',
    };
  }
  if (!token) {
    return { ...base, prefix, ok: false, verdict: SET_VALUE_VERDICT.TOKEN_ABSENT, reason: 'no send token was supplied, so the read-back cannot be joined to this turn' };
  }
  if (!observed.includes(token)) {
    return {
      ...base,
      prefix,
      ok: false,
      verdict: SET_VALUE_VERDICT.TOKEN_ABSENT,
      reason: `the composer read back ${observed.length} character(s) and NONE of them is the send token `
        + `${JSON.stringify(token)}. The token rides on the prompt's first line exactly so this read can `
        + 'see it, so its absence means the field holds something other than this turn’s prompt.',
    };
  }
  if (prefix && !observedFirstLine.startsWith(prefix)) {
    return {
      ...base,
      prefix,
      ok: false,
      verdict: SET_VALUE_VERDICT.PREFIX_MISMATCH,
      reason: `the composer's first line reads ${JSON.stringify(observedFirstLine.slice(0, 120))}, which does not `
        + `begin with the intended ${JSON.stringify(prefix)} (markdown markers stripped from both sides). `
        + 'The field holds text this run did not write.',
    };
  }
  return { ...base, prefix, ok: true, verdict: SET_VALUE_VERDICT.OK, reason: '' };
}

module.exports = {
  ORIGINATOR_WORK,
  ACCEPTED_ORIGINATORS,
  ORIGINATOR_HARNESS,
  KNOWN_OTHER_MODE_ORIGINATORS,
  ROLLOUT_DIR_GLOB,
  VERDICT,
  TURN_EVENT,
  AGENT_MESSAGE_PHASE,
  normalizeOriginator,
  isAgentOwnedRollout,
  isChatGptWorkParentRollout,
  isHarnessOwnedRollout,
  otherModeOriginatorReason,
  parseSessionMeta,
  parseTurnLifecycle,
  turnIdForToken,
  rolloutAttribution,
  threadIdsWithRollouts,
  isRealConversationThread,
  rolloutCarriesToken,
  verifySend,
  SET_VALUE_VERDICT,
  plainProseLine,
  proveSetValueDelivery,
};
