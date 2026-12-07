'use strict';
const crypto=require('node:crypto');
const { createBrowserChatStore }=require('./browser_chat');
const { surfaceSpec,assertNativeClaudeModel,capturedScenarios }=require('./claude_web_surface');
const { filterBody,canonicalPageUrl }=require('./claude_web_capture_log');
// Design's bound identity is `design:<project>:<chat>`; parse it with the module that owns the
// shape rather than re-deriving it here (lib/browser_design.js, imported by the same store below).
const { parseDesignIdentity,designProjectFromUrl }=require('./browser_design');
const { HOLD_V2, LEGACY_HOLD_POLICY, HOLD_POLICIES }=require('./browser_code_hold_policy');
function ingest(store,surface,body){if(surface==='code')return store.ingestCodeEvents(body);if(surface==='cowork')return store.ingestCoworkEvents(body);if(surface==='design')return store.ingestDesignObservations(body);throw new Error(`unknown Claude web surface: ${surface}`)}
function snapshots(result){if(result.snapshot)return [result.snapshot];if(Array.isArray(result.snapshots))return result.snapshots;return []}
function stateOf(s){return String(s.native_state||(s.generating?'working':s.completed?'done':'')).toLowerCase()}
function gateRows(snap){return (snap.pending_gates||[]).map(gate=>({kind:String(gate.kind||''),request_id:String(gate.request_id||gate.question_id||''),tool_use_id:String(gate.tool_use_id||''),native_turn_id:String(gate.native_turn_id||snap.native_turn_id||'')})).sort((a,b)=>`${a.kind}:${a.request_id}`.localeCompare(`${b.kind}:${b.request_id}`));}
function childRows(snap){return (snap.children||[]).map(child=>({id:String(child.id||''),parent_id:String(child.parent_id||''),query:String(child.query||''),state:String(child.state||'')})).filter(child=>child.id).sort((a,b)=>a.id.localeCompare(b.id));}
// Cowork's lifecycle store derives no child lanes (lib/browser_cowork.js). The lanes it serves are the browser content
// adapter's: the content projection's native task joins over the session's retained history (lib/cowork_content_feed.js
// coworkContentRows with nativeTaskState, the rule lib/cowork_content_feed.js pump applies), read here from the same
// replayed store, each with its own query and state (a lane's identity and state rest on no body; the projection states no
// parent, so a nested agent is one more lane, which the family checks refuse).
// The replayed store holds only what the armed log restates, and an arm on an existing session first sees the page's next
// post: its new records with a short overlap, opening after sequence 1 (live 2026-11-06 merged-C7c, a bound /chat page:
// 53..74 for a send at 74), where the served store holds the page's first, whole read. Until 2026-11-06 the task joins
// refused such a history as incomplete, so every child lane of an existing session's capture read unknown in every row
// while the board served it working -> done (the observe loop's stop rule then never saw a child complete). The joins read
// it as the contiguous window it is (retainedWindow): a task whose query and records lie in the window joins as in the
// whole history; one that began before it joins nothing. What the window cannot show (an identity reused from before it,
// a query left open before it) can only make the replay join or attribute a lane the served store leaves unjoined or
// unattributed, which the plan's per-child witnesses then refuse.
function coworkChildLanes(store,conversationId){const history=store.coworkHistory(conversationId);if(!history)return [];
  return require('./cowork_content_feed').coworkContentRows(history,{nativeTaskState:true,retainedWindow:true}).children.map(child=>({id:child.id,parent_id:'',query:child.cowork_query||'',state:child.state}));}
// ---- The Code post-baseline rule: one classification of native record kinds -------------------
//
// An existing Code session's capture grades only the fresh turns its operator sent after a settled
// baseline. Every native record the page's /events history appends after that baseline belongs to one
// class, decided by the record itself (codeRecordClass) and never by where it lands:
//
//   query        a client `user` record: it opens a turn. It must be an EXACT new turn -- this session,
//                a uuid not admitted before, shouldQuery not false -- and a later one opens only after
//                the previous admitted turn settled (done or cancelled).
//   bookkeeping  carries no turn identity and no lifecycle reduce reads it (lib/browser_code.js and
//                lib/browser_cowork.js skip it): the page's own session controls for this session
//                (CODE_BOOKKEEPING_CONTROLS) and the worker's response to one of them, the worker's
//                CODE_BOOKKEEPING_WORKER_TYPES, and a worker record the observer projects to an inert
//                envelope (codeInertEnvelope): a bare {type:'unsupported'} (extensions/chat-watch/
//                code-watch-signals.js projectEvents keeps nothing but the type of a system record other
//                than task_* or of an unknown kind), or a root init's, which from Chat Watch 0.9.35 also
//                states its subtype and the build its init names ({type:'unsupported', subtype:'init',
//                claude_code_version}; the store's structural form keeps {type, subtype}). The build stays
//                recorded on the envelope; only the record's class is decided here. The
//                page and the cloud worker emit these on their own schedule around a prompt -- live
//                2026-11-03: [env_manager_log x5, user, initialize]; [unsupported, user, unsupported,
//                initialize]; [user, unsupported, initialize, control_response, unsupported, assistant];
//                banked: [get_context_usage, initialize, user] -- so they are skipped wherever they land
//                relative to a query, in any order and any number of times. No invariant needs one
//                initialize per turn: it is the page (re)attaching its control channel, not a turn.
//   turn-bearing everything else, deny by default: the worker's user/tool results, assistant, result,
//                can_use_tool and control_cancel_request, the client's gate answers, interrupt and its
//                acknowledgement, system task_* records, a record with content, a control naming another
//                session, and any kind this table does not name.
//
// Before the first admitted query only bookkeeping may appear: a turn-bearing record there belongs to no
// turn this capture sent, so it refuses. After it, every record up to the next query is that turn's body.
// The baseline is the LAST settled history observed before the operator's send (codeBoundaryFromRaw);
// history that grew in an envelope still observed before the send means the selected baseline is wrong,
// never that the growth is a prelude to the prompt. Whether the first query IS the operator's send is
// then settled on native clocks by the build's ground-truth check (NATIVE_CLOCK_TOLERANCE_MS below).
const CODE_FIRST_TURN_REFUSAL = 'Code post-baseline first event is not exact new user turn';
const CODE_BOOKKEEPING_CONTROLS = new Set(['initialize', 'get_context_usage', 'set_permission_mode',
  'mcp_set_servers', 'mcp_reconnect', 'set_model', 'set_max_thinking_tokens', 'apply_flag_settings']);
const CODE_BOOKKEEPING_WORKER_TYPES = new Set(['env_manager_log', 'prompt_suggestion', 'rate_limit_event',
  'autocompact_state']);
const CODE_INIT_ENVELOPE_KEYS = new Set(['type', 'subtype', 'claude_code_version']);
// A worker record's payload the observer projects to an inert envelope, in its posted or structural form.
function codeInertEnvelope(payload) {
  if (!payload || typeof payload !== 'object' || payload.type !== 'unsupported') return false;
  const keys = Object.keys(payload);
  return keys.length === 1 || payload.subtype === 'init' && keys.every(key => CODE_INIT_ENVELOPE_KEYS.has(key));
}
function codeBookkeepingControl(event, conversationId) {
  const p = event?.payload;
  return event?.source === 'client' && p?.type === 'control_request' && CODE_BOOKKEEPING_CONTROLS.has(p.request?.subtype)
    && (!p.session_id || p.session_id === conversationId);
}
// The request ids of the page's bookkeeping controls anywhere in a history (a response may land after
// the baseline that holds its request).
function codeBookkeepingRequests(events, conversationId) {
  const ids = new Set();
  for (const event of events || []) if (codeBookkeepingControl(event, conversationId) && event.payload.request_id)
    ids.add(event.payload.request_id);
  return ids;
}
function codeRecordClass(event, conversationId, bookkeepingRequests = new Set()) {
  const p = event?.payload || {}, worker = event?.source === 'worker';
  if (event?.source === 'client' && p.type === 'user') return 'query';
  if (codeBookkeepingControl(event, conversationId)) return 'bookkeeping';
  if (worker && p.type === 'control_response' && bookkeepingRequests.has(p.response?.request_id)) return 'bookkeeping';
  if (worker && CODE_BOOKKEEPING_WORKER_TYPES.has(p.type)) return 'bookkeeping';
  if (worker && codeInertEnvelope(p)) return 'bookkeeping';
  return 'turn-bearing';
}
const codeRecordLabel = event => [event?.source, event?.payload?.type,
  event?.payload?.request?.subtype || event?.payload?.subtype].filter(Boolean).join(' ');
function reduceNative(surface, envelopes, conversationId, options = {}) {
  const baseline = options.baselineHistoryLength;
  if (baseline !== undefined && surface !== 'code') throw new Error('existing-turn baseline is Code-only');
  const bounded = surface === 'code' && baseline !== undefined;
  const baselineIndex = options.baselineEnvelopeIndex ?? 0;
  if (bounded && (!Number.isInteger(baseline) || baseline < 1
    || !Number.isInteger(baselineIndex) || baselineIndex < 0
    || !Number.isFinite(options.promptActionMs))) {
    throw new Error('Code baseline index/history/action clock is invalid');
  }
  // Code and Design both carry the observer's own capture clock, and BOTH stores judge the
  // envelope against it: lib/browser_design.js refuses an ingest whose `source_observed_at` is
  // more than SOURCE_STALE_MS (15 s) behind `now()` and reports `source_available:false` once
  // the heartbeat has expired, so a replay left on the wall clock could only pass in the 15 s
  // after capture -- a banked Design recording then fails with `native design envelope rejected:
  // Exact Design tab, project, observer and observations required`. Advance the replay clock from
  // each envelope's own server/source stamp on both surfaces. Cowork deliberately has NO
  // wall-clock rule at all (lib/browser_cowork.js:214-216, "There is deliberately NO freshness
  // decay"), so its envelopes carry no such stamp and keep the wall clock.
  const clocked = surface === 'code' || surface === 'design';
  let replayNow = Date.now();
  // ...and that clock alone is still not enough for Design, because a replay has no heartbeat to
  // measure freshness against. design-watch-main.js `refresh()` publishes its 5 s poll with NO
  // observations (line 70), and filterBody() drops an observation-less Design body, so those rows
  // are by construction absent from a recording. Live, they kept `tab.lastSeen` fresh; under replay
  // `lastSeen` only advances on retained rows, so any two real observations more than
  // SOURCE_STALE_MS apart tripped the store's own `observation_gap` reset -- measured 14 s pass,
  // 16 s fail with `native envelopes do not prove happy-path sequence prompt→done` -- making replay
  // STRICTER than the live server it is supposed to reproduce. The recording's retained envelopes
  // ARE its source, so freshness decay has no replay analogue: switch it off here, exactly the
  // reasoning lib/browser_cowork.js already applies to itself. Everything else still holds --
  // `capturedAt - now() > 2000` still refuses a future stamp, and the source/server clock checks
  // below are unchanged. Nothing in the server passes this option, so live behaviour is untouched.
  // The Code store's served hold policy (lib/browser_code_hold_policy.js): the one the recording was banked under. A
  // recording that states none was made under the policy before 2026-11-07 and replays under it (LEGACY_HOLD_POLICY).
  const codeHoldPolicy = surface === 'code' ? options.codeHoldPolicy || LEGACY_HOLD_POLICY : undefined;
  // The browser Cowork store's likewise (lib/browser_cowork_hold_policy.js); a Cowork replay under hold-v2 also reads the store at
  // each post's own server clock (its timed hold runs on the settle's own clock), where the legacy replay keeps the wall clock.
  const coworkHoldPolicy = surface === 'cowork' ? options.coworkHoldPolicy || LEGACY_HOLD_POLICY : undefined;
  const coworkClocked = surface === 'cowork' && coworkHoldPolicy === HOLD_V2;
  // Both stores are named a policy whichever surface this replays (a replay never takes the live server's).
  const store = createBrowserChatStore({ now: () => replayNow,
    ...(surface === 'design' ? { designSourceStaleMs: Infinity } : {}), codeHoldPolicy: codeHoldPolicy || LEGACY_HOLD_POLICY,
    coworkHoldPolicy: coworkHoldPolicy || LEGACY_HOLD_POLICY,
    ...(surface === 'cowork' ? { coworkNotificationReportReplay: true } : {}) });
  const timeline = [];
  let prior = '', sawBaseline = false, lastSourceClock = -Infinity, serverOrigin = null;
  // Bounded (existing Code session) walk state. `admitted` is the ORDERED list of fresh client user
  // turns this capture may grade -- one is enough for happy-path, question and basic-sub-agent, two
  // are required by happy-path-again and canceled -- `cursor` is the next raw event index still to
  // classify, and `settled` holds the admitted turns already seen at a terminal native state.
  // `wakes` are the scheduled deliveries (client queued_notification, turn-bearing records of an
  // admitted turn): a notification family (FAMILY_SPECS wake/checkin, options.notificationTurns) may
  // see the store's turn move to one of them, a native notification turn; every other capture keeps
  // the exact admitted-turn rule.
  const admitted = [], settled = new Set(), wakes = new Set();
  let cursor = 0;
  const rows = envelopes || [];
  for (const [index, row] of rows.entries()) {
    if (!row || !Number.isFinite(row.t_ms) || !row.body) throw new Error('native envelope requires t_ms and body');
    if (clocked) {
      const sourceClock = Date.parse(row.body.source_observed_at);
      const serverClock = row.server_timestamp ? Date.parse(row.server_timestamp) : sourceClock;
      if (!Number.isFinite(sourceClock) || !Number.isFinite(serverClock) || serverClock < lastSourceClock
        || Math.abs(serverClock - sourceClock) > 75000) throw new Error('native envelope source clock is invalid');
      if (row.server_timestamp) {
        if (serverOrigin === null) serverOrigin = serverClock - row.t_ms;
        if (Math.abs((serverClock - serverOrigin) - row.t_ms) > 1)
          throw new Error('native envelope relative/server clock mismatch');
      }
      lastSourceClock = serverClock;
      replayNow = serverClock;
    } else if (coworkClocked && Number.isFinite(Date.parse(row.server_timestamp || ''))) replayNow = Date.parse(row.server_timestamp);
    const result = ingest(store, surface, row.body);
    if (!result.ok) throw new Error(`native ${surface} envelope rejected: ${result.error}`);
    const snap = snapshots(result).find(x => x.conversation_id === conversationId);
    if (!snap) continue;
    const state = stateOf(snap), gates = gateRows(snap), children = childRows(surface === 'cowork' ? { children: coworkChildLanes(store, conversationId) } : snap);
    const native_turn_id = String(snap.native_turn_id || '');
    const sourceAvailable = surface === 'cowork' || snap.source_available === true;
    if (bounded) {
      const events = row.body.events;
      if (!Array.isArray(events) || !sourceAvailable) throw new Error('Code baseline source unavailable');
      if (index < baselineIndex) continue; // ingest and retain every earlier raw envelope
      if (!sawBaseline) {
        if (index !== baselineIndex || events.length !== baseline || state !== 'done'
          || row.t_ms >= options.promptActionMs) throw new Error('Code pre-send baseline is not one completed history');
        sawBaseline = true; cursor = baseline;
      }
      if (events.length < cursor) throw new Error(admitted.length
        ? 'Code history regressed after an admitted turn' : 'Code history regressed before new turn');
      if (events.length === baseline) {
        if (state !== 'done') throw new Error('Code baseline changed before new turn');
        continue;
      }
      // Growth observed before the operator's send belongs to the baseline: the selected one is not
      // the last pre-send history (codeBoundaryFromRaw picks that one), and growth is never a prelude.
      if (row.t_ms < options.promptActionMs) throw new Error('Code pre-send history grew after the selected baseline');
      // Classify, IN ORDER, every raw event this envelope appended since the last one (record classes
      // above). A capture is an ordered SEQUENCE of fresh turns: happy-path-again and canceled send two.
      const bookkeeping = codeBookkeepingRequests(events, conversationId);
      while (cursor < events.length) {
        const event = events[cursor], payload = event?.payload, kind = codeRecordClass(event, conversationId, bookkeeping);
        const first = !admitted.length;
        if (kind === 'bookkeeping') { cursor += 1; continue; }
        if (kind === 'query') {
          // Every query here must BE an exact new turn. One that cannot open a turn natively (no uuid,
          // a foreign session, shouldQuery:false, an identity already admitted) is refused rather than
          // skipped: the prompts this capture grades are exactly the ones the operator sent.
          if (!payload.uuid || payload.session_id !== conversationId || payload.shouldQuery === false
            || admitted.includes(payload.uuid)) {
            throw new Error(first ? CODE_FIRST_TURN_REFUSAL
              : 'Code post-baseline client user event is not an exact new turn');
          }
          // A new prompt may only follow a SETTLED previous turn. `cancelled` settles a turn exactly
          // as `done` does -- the canceled scenario's second prompt follows a cancelled first turn.
          if (!first && !settled.has(admitted.at(-1))) {
            throw new Error('Code post-baseline new user turn opened before the previous turn settled');
          }
          admitted.push(payload.uuid); cursor += 1; continue;
        }
        if (first) throw new Error(`${CODE_FIRST_TURN_REFUSAL}: ${codeRecordLabel(event)} (seq ${event?.sequence_num}) is turn-bearing`);
        if (event?.source === 'client' && payload?.type === 'queued_notification' && event.event_id
          && (payload.notification?.notification_id ?? event.event_id) === event.event_id) wakes.add(event.event_id);
        cursor += 1; // the admitted turn's own body
      }
      if (!admitted.length) continue; // only bookkeeping has landed so far
      // Name where the store's turn went: an id-less notification turn is the shared notification rule's
      // uncertain state (cowork-watch-signals.js notificationContinuationContext), not another query.
      if (native_turn_id !== admitted.at(-1) && !(options.notificationTurns === true && wakes.has(native_turn_id)))
        throw new Error(`Code post-baseline native turn drift: the store's turn is ${snap.native_turn_kind === 'notification'
          ? (native_turn_id ? `notification turn ${native_turn_id}` : 'an unattributed notification turn (the shared notification rule is uncertain)')
          : native_turn_id ? `turn ${native_turn_id}` : 'unidentified'} at seq ${snap.native_sequence || '?'}, not the admitted ${admitted.length > 1 ? 'latest ' : ''}query${options.notificationTurns === true ? ' or a queued notification\'s own turn' : ''}`);
      if (state === 'done' || state === 'cancelled') settled.add(native_turn_id);
    }
    const fingerprint = JSON.stringify({ state, native_turn_id, gates, children });
    if (state && sourceAvailable && fingerprint !== prior) {
      timeline.push({ t_ms: row.t_ms, state, native_turn_id, source_available: true, gates, children });
      prior = fingerprint;
    }
    // A timed hold the store released on read (HOLD_V2: 15 s after a settle that left background work running, while it
    // still runs, or a wake whose next fire the row serves pending) ends between two posts: the replay reads the store at
    // that instant too, as the live board's next read did, and records the release there on the envelope clock. A hold the
    // records end sooner (the work's own end) is released at the post that carries that end, read as every post is.
    const until = (snap.code_hold || snap.served_hold)?.until_ms, next = rows[index + 1];
    const nextClock = next ? (clocked || coworkClocked ? Date.parse(next.server_timestamp || next.body?.source_observed_at || '') : NaN) : Infinity;
    if ((clocked && surface === 'code' || coworkClocked) && Number.isFinite(until) && until > replayNow && until < nextClock) {
      const offset = replayNow - row.t_ms;
      replayNow = until;
      const held = surface === 'code' ? store.findSnapshot('claude', conversationId, snap.tab_id) : store.findSnapshot('claude', conversationId);
      if (held && held.conversation_id === conversationId) {
        const heldState = stateOf(held), heldGates = gateRows(held), heldChildren = childRows(surface === 'cowork' ? { children: coworkChildLanes(store, conversationId) } : held);
        const heldPrint = JSON.stringify({ state: heldState, native_turn_id: String(held.native_turn_id || ''), gates: heldGates, children: heldChildren });
        if (heldState && (surface === 'cowork' || held.source_available === true) && heldPrint !== prior && (!bounded || admitted.length)) {
          timeline.push({ t_ms: until - offset, state: heldState, native_turn_id: String(held.native_turn_id || ''), source_available: true,
            gates: heldGates, children: heldChildren, released_hold: true });
          prior = heldPrint;
        }
      }
    }
  }
  if (bounded && (!sawBaseline || !admitted.length)) throw new Error('Code post-baseline turn was not observed');
  return timeline;
}
const REQUIRED_SIGNALS=Object.freeze({'happy-path':['prompt','done'],'happy-path-again':['prompt','done','done_to_working','prompt','done'],canceled:['prompt','cancel','done_to_working','prompt','done'],question:['prompt','needs_input','continue','done'],permission:['prompt','needs_input','continue','done'],'basic-sub-agent':['prompt','done'],
  // App-attached served-capture mechanism families (lib/claude_web_surface.js SURFACES[x].families).
  'complex-question':['prompt','needs_input','continue','done'],'sequential-sub-agent':['prompt','done'],'sub-agent-permission':['prompt','needs_input','continue','done'],
  // Background families (Code): the parent's early reply, the root's resume after its background agent
  // ended (same native turn, no prompt), the final settle; the operator's prompt and the settle after a
  // supervised check-in; a settled reply, then a scheduled self-wakeup's own native turn; the operator's prompt and
  // the settle after a root Monitor whose output the page's own Background tasks panel requested while it ran.
  'native-child-background-browser':['prompt','done','done_to_working','done'],
  // Cowork on a bound /chat page (2026-11-08): the parent's early reply, the woken turn that resumes the same native turn after
  // its root background Bash ended (no prompt), the resume's own settle.
  'native-parent-background-browser':['prompt','done','done_to_working','done'],
  'native-background-checkin-browser':['prompt','done'],
  'native-self-wakeup-browser':['prompt','done','done_to_working','prompt','done'],
  'native-streamed-monitor-browser':['prompt','done'],
  // writing-block (Cowork, a bound /chat page; 2026-11-07): an ordinary root-tool turn that writes a claude.ai document.
  'writing-block':['prompt','done'],
  // design-artifact (Cowork, a bound /chat page; 2026-11-07): an ordinary root-tool turn that makes or changes a design.
  'design-artifact':['prompt','done'],
  // deep-research-simple (Cowork, a bound /chat page; 2026-11-15): the turn that launches a claude.ai Research settles (the page's own
  // turn), and hold-v2 serves its research to the report (COWORK_FAMILY_SPECS research).
  'deep-research-simple':['prompt','done']});
// The production gate kind a scenario's needs_input must hold. A plain gate scenario names its own kind
// (unchanged for every banked question/permission slot); a family names the kind it exercises.
const GATE_KIND=Object.freeze({question:'question',todo:'question',permission:'permission','complex-question':'question','sub-agent-permission':'permission'});
function gateKindFor(scenario){return Object.hasOwn(GATE_KIND,scenario)?GATE_KIND[scenario]:scenario;}
// Family facts graded on top of the lifecycle sequence: the native child lanes the Code store derives
// (exact count, each its own working->done lane of a captured turn, in launch order when ordered)
// against one independent running-task interval each, and a child-owned gate whose native tool_use
// sits inside the child's own lane.
const FAMILY_SPECS=Object.freeze({'sequential-sub-agent':Object.freeze({children:2,ordered:true}),'sub-agent-permission':Object.freeze({children:1,childGate:true}),
  'complex-question':Object.freeze({questions:2}),
  // Background families: their native task/notification facts are graded by assertBackgroundFamily.
  // R8 takes one or more hand-backs (Kaj, 2026-11-09; live code-R8v2/v3/v5-childbg, Claude Code 2.1.319): an agent that hands back
  // while its own job still runs is started again by that job's end (a woken generation) and hands back again, each hand-back the
  // root's own resume of the settled turn and its settle, so the family's final done_to_working->done pair comes once or more
  // (signalsMatchFamily) and its lane works and hands back once per generation.
  'native-child-background-browser':Object.freeze({background:'child',children:1,resume:true,handbacks:'one-or-more'}),
  'native-background-checkin-browser':Object.freeze({background:'root',checkin:true,supervision:true}),
  'native-self-wakeup-browser':Object.freeze({wake:true}),
  // R11 streamed monitoring: a root background Monitor (held like R9's) whose output the page's own Background tasks
  // panel requested while it ran (extensions/chat-watch/code-watch-signals.js taskOutputFrames).
  'native-streamed-monitor-browser':Object.freeze({background:'root',stream:true}),
  // writing-block on a bound /chat page (2026-11-07): the turn writes its writing block, a claude.ai document, through the
  // claude.ai Docs connector's own root tool calls, with no permission gate (live 2026-11-06 merged-C6: ToolSearch,
  // mcp__claude-artifacts__list_types, Skill, mcp__Claude_Docs__batch, mcp__Claude_Docs__guide, ToolSearch,
  // mcp__Claude_Docs__create, then the reply; no can_use_tool), graded prompt -> done (assertWritingBlock).
  'writing-block':Object.freeze({writing:true}),
  // design-artifact on a bound /chat page (2026-11-07, Kaj's retirement of the standalone Design site: designs are made as
  // artifacts in Claude): the turn makes or changes a design through the claude.ai artifacts connector's own root tool calls
  // and the worker's own file tools, with no permission gate (live 2026-11-07 merged-DA1, make: create_from_type,
  // list_artifacts, Write, Write, publish_files; change: ToolSearch, read_file, Edit, publish_files; no can_use_tool, no
  // child, no separate session), graded prompt -> done (assertDesignArtifact).
  'design-artifact':Object.freeze({design:true})});
// Cowork's background families on a bound /chat page (2026-11-08; live merged-BG1 and merged-BG4, 2026-11-07): the parent's early
// reply settles done, then a woken worker turn no client query opens resumes the settled turn and settles it, as the browser
// Cowork store reads it (lib/browser_cowork.js native_resumes, the reader the served row's resume hold comes from). The signals are
// Code's R8 ones, the facts are not: Cowork serves no background census, its resume opens only at the woken turn's own root init
// (never at a task's end), and its background agent hands back through turns of its own. So a family both surfaces declare keeps
// one spec per surface, read from the capture's own envelopes (captureSurface), and Code's facts stay exactly as they are.
//   woken 'shell'  native-parent-background-browser (BG1): the captured query's one root background Bash, the parent's early
//                  reply before its native terminal, then one woken turn whose settle states the task's notification.
//   woken 'agent'  native-child-background-browser (BG4): the captured query's one root background Agent, served working on its
//                  own lane while the root was served done (lanes: one), its native terminal after the early reply, then the
//                  hand-back's woken turn (origin peer) and at most one absorbed notification turn after it.
// Code's R9 and R11 (2026-11-08) keep their standard names here with Cowork's own facts and signals (`signals`): Code's store holds
// the root working while a root Monitor runs, so there a check-in and a stream are graded prompt -> done; this route's store holds
// nothing for a running task (the parent's early reply stays done), so each is graded on the turns it serves.
//   monitor 'checkin'  native-background-checkin-browser (R9: parent-background-work, delayed-checkin, supervision): the captured
//                  query's one root background Monitor that prints nothing, its launch reply (done) while it runs, a scheduled
//                  check-in (client queued_notification) before its terminal, served as its own notification turn (the R10 wake
//                  rule: `wake`), whose ReadNotifications reads it and whose TaskStop ends the Monitor killed, then stopped, and
//                  that turn's own settle; no woken turn before the check-in (a Monitor event would be one). Code's R9 rules
//                  (assertBackgroundFamily) on this route's task joins (capturedQueryTaskFacts).
//   woken 'monitor'    native-streamed-monitor-browser (R11: streamed-monitoring): the captured query's one root background Monitor
//                  whose `events` lines each wake a turn of their own while it runs and whose own end (completed) wakes one more,
//                  each served as a resume of the settled turn (working, then done), after the parent's early reply. The woken
//                  turns state no task (live merged-BG3: their settles carry the session task's notification origin only), so
//                  they are the stream's by order and exclusivity (one background task, no scheduled delivery, no later query),
//                  as every woken family's turn is its task's. No native record holds the Monitor's output without the page's
//                  own output reads (get_task_output), which this route neither projects nor serves: a capture holding one is
//                  refused (assertWokenFamily), and the family claims the stream's lifecycle, never its output.
// deep-research-simple (2026-11-15; the family the 2026-11-12 browser-claude retirement moved here; Kaj 2026-11-12: a research row stays
// Working until the report): research  the captured query's one root call of the claude.ai Research launcher, closed by its own root
//                  result, and the turn's own settle (completed, stop_reason tool_use: the launcher ends the turn), then the research the
//                  bound page states (each post's research_status, Chat Watch 0.9.66, joined to that call: its launch, stated started
//                  before the settle's post since the batch 9 review's M1, then its status reads): stated running first, then its report
//                  (a completed word), stated after the settle was read (assertResearchFamily). The page's own turn
//                  settles at the launch (prompt -> done: its research card then holds a Stop of the research's own, which the sampler
//                  reads as such), and hold-v2 serves the row working through the research to the report (lib/browser_cowork_hold_policy.js
//                  RESEARCH), which the served grade expects from the statements (lib/browser_code_hold_grade.js expectedFromPage).
const COWORK_FAMILY_SPECS=Object.freeze({
  todo:Object.freeze({signals:REQUIRED_SIGNALS.question}),
  'native-parent-background-browser':Object.freeze({woken:'shell'}),
  'native-child-background-browser':Object.freeze({woken:'agent',lanes:1}),
  'native-background-checkin-browser':Object.freeze({monitor:'checkin',wake:true,checkin:true,supervision:true,
    signals:Object.freeze(['prompt','done','done_to_working','prompt','done'])}),
  'native-streamed-monitor-browser':Object.freeze({woken:'monitor',events:2,
    signals:Object.freeze(['prompt','done','done_to_working','done','done_to_working','done','done_to_working','done'])}),
  'deep-research-simple':Object.freeze({research:true})});
const SURFACE_FAMILY_SPECS=Object.freeze({cowork:COWORK_FAMILY_SPECS});
// The facts a scenario is graded by on a surface: the surface's own spec where it states one, else the shared one.
function familySpec(scenario,surface){
  const own=Object.hasOwn(SURFACE_FAMILY_SPECS,String(surface||''))?SURFACE_FAMILY_SPECS[surface]:null;
  if(own&&Object.hasOwn(own,scenario))return own[scenario];
  return Object.hasOwn(FAMILY_SPECS,scenario)?FAMILY_SPECS[scenario]:null;}
// The signal sequence a scenario is graded by on a surface: the surface's own spec's where it states one, else the shared table.
// Every scenario but Cowork's R9 and R11 reads REQUIRED_SIGNALS exactly as before.
function requiredSignals(scenario,surface){
  const own=familySpec(scenario,surface)?.signals;
  return Array.isArray(own)?own:Object.hasOwn(REQUIRED_SIGNALS,scenario)?REQUIRED_SIGNALS[scenario]:undefined;}
// Whether a reduced signal sequence is the scenario's on a surface: its required sequence exactly, or, for a family that takes one or
// more hand-backs (familySpec handbacks 'one-or-more': R8 on Code), that sequence with its final done_to_working->done pair repeated.
function signalsMatchFamily(scenario,surface,types){
  const required=requiredSignals(scenario,surface);
  if(!Array.isArray(required)||!Array.isArray(types))return false;
  if(JSON.stringify(types)===JSON.stringify(required))return true;
  if(familySpec(scenario,surface)?.handbacks!=='one-or-more')return false;
  const head=required.slice(0,-2),pair=required.slice(-2);
  return types.length>required.length&&(types.length-head.length)%2===0&&head.every((type,i)=>types[i]===type)
    &&types.slice(head.length).every((type,i)=>type===pair[i%2]);}
// The scenario's sequence as long as `types` runs when it matches (a repeating family's own length), else its required sequence.
function familySignals(scenario,surface,types){return signalsMatchFamily(scenario,surface,types)?types.slice():requiredSignals(scenario,surface);}
// The route a capture's envelopes are the bodies of, by the shape filterBody gives each route (lib/claude_web_capture_log.js): a
// Code body states surface 'code' (the Code store's ingest requires it), a Design body its observations, a Cowork body a cse_
// session's events and no surface of its own. '' unless every envelope is one route's.
function captureSurface(envelopes){
  const kinds=new Set((Array.isArray(envelopes)?envelopes:[]).map(row=>{const body=row?.body;
    if(!body||typeof body!=='object'||Array.isArray(body))return '';
    if(body.surface==='code')return 'code';
    if(Array.isArray(body.observations))return 'design';
    return !Object.hasOwn(body,'surface')&&/^cse_/.test(String(body.session_id||''))&&Array.isArray(body.events)?'cowork':'';}));
  return kinds.size===1?[...kinds][0]:'';}
// The claude.ai Docs connector's writes (its create, batch and update tools; its guide, read, query and export calls only read),
// by the tool names the connector's own calls state: the writing block a writing-block turn makes.
const DOCS_CONNECTOR_WRITE=/^mcp__Claude_Docs__(?:create|batch|update)$/;
// The claude.ai artifacts connector's design writes (create_from_type makes the design, publish_files publishes its files; its
// list_types, list_artifacts and read_file calls only read), and the worker's own file writes that make the design's content,
// by the tool names the calls state: the design a design-artifact turn makes or changes.
const DESIGN_ARTIFACT_WRITE=/^mcp__claude-artifacts__(?:create_from_type|publish_files)$/;
const DESIGN_FILE_WRITE=/^(?:Write|Edit)$/;
// The reduce options a family needs: a wake or check-in family's served turn may move to its native
// notification turn (reduceNative). Every other scenario reduces exactly as before.
function familyReduceOptions(scenario){const f=Object.hasOwn(FAMILY_SPECS,scenario)?FAMILY_SPECS[scenario]:null;return f&&(f.wake||f.checkin)?{notificationTurns:true}:{};}
// `identities` attaches each turn signal's native turn (prompt, done_to_working, cancel, done) for the
// native-clock check (nativeSignalClocks); the default output is unchanged.
// `envelopes` (the capture's native records) are read by the background families only:
//   resume (native-child-background-browser): a working row after done on the SAME native turn is the
//     root resuming after its background Agent task ended (the parent's own early reply was its done; no
//     client query opens the resume). It emits done_to_working alone, and only when that agent's native
//     terminal of this turn was first seen between the done and the row; anything else keeps the refusal.
//   wake (native-self-wakeup-browser): a rearm onto a turn that is a client queued_notification's own id
//     is the scheduled wake's native turn, tagged `autonomous` with identities (no operator acted).
//   woken (Cowork's background families, COWORK_FAMILY_SPECS): a working row after done on the SAME native turn is a woken
//     turn resuming it, when the browser Cowork store holds a resume of that query open at the row (openResumeAt: its woken
//     turn's own root init first seen between the done and the row, its settle not seen by the row). It emits done_to_working
//     alone, tagged `autonomous` 'resume' with that resume's opening sequence (identities); anything else keeps the refusal.
//     Until 2026-11-08 the row took the first resume opened after the done, open or not, so a row served for a later woken
//     turn (an absorbed notification turn served on its own, its hand-back opened and settled inside one post) was credited
//     to the earlier one; which woken turn a family's served resume must be is the family's fact (assertWokenFamily).
// The family's facts are its surface's (familySpec), read from the envelopes; with none, the shared ones.
// The woken turn the browser Cowork store holds open at a served row (t_ms on the envelope clock, as coworkResumes states each
// resume's opening and settle): opened after `since` (the done it resumes) and by the row, and not settled by the row. The store
// opens a resume only once the previous one settled, so at most one is open at any row; one that opened and settled inside one
// post is open at none.
function openResumeAt(resumes,t,since){
  return (Array.isArray(resumes)?resumes:[]).find(r=>Number.isFinite(r.opened_t_ms)&&r.opened_t_ms>since&&r.opened_t_ms<=t
    &&!(Number.isFinite(r.settled_t_ms)&&r.settled_t_ms<=t))||null;}
function signalsFromTimeline(timeline,scenario,{identities=false,envelopes=null}={}){const out=[];const own=row=>identities?{native_turn_id:row.native_turn_id}:{};
const family=familySpec(scenario,captureSurface(envelopes));
const resumes=family?.resume&&envelopes?backgroundAgentTerminals(envelopes):[];
const woken=family?.woken&&envelopes?coworkResumes(envelopes):null;
const wakes=identities&&family?.wake&&envelopes?queuedNotificationIds(envelopes):new Set();
let prior='',priorTurn='',heldGate=null,doneSince=-Infinity;for(const row of timeline){const active=row.state==='working'||row.state==='generating';
// A settled state (done, cancelled) before this timeline has shown any turn working is the state an existing session's
// arm found: an EARLIER turn's terminal, not this capture's (live 2026-11-07 merged-C7e: the page's first post after the
// arm, made when its environment woke before the send, carried the previous turn's query through its result in the
// read overlap, so the first state was that turn's done). It states no signal and leaves no prior turn, so the turn
// first seen working is the prompt. Nothing is inferred: the capture's own prompt and terminal must still be seen.
if(!out.length&&(prior===''||prior==='unknown')&&(row.state==='done'||row.state==='cancelled'))continue;if(row.state==='needs_input'&&prior!=='needs_input'){if(row.gates.length!==1||row.gates[0].kind!==gateKindFor(scenario)||!row.gates[0].request_id)throw new Error(`native ${scenario} gate identity missing or ambiguous`);heldGate=row.gates[0];out.push({type:'needs_input',t_ms:row.t_ms,gate:gateKindFor(scenario),request_id:heldGate.request_id});}else if(active&&prior==='needs_input'){if(!heldGate||row.gates.some(g=>g.request_id===heldGate.request_id))throw new Error(`native ${scenario} answer/clear identity mismatch`);out.push({type:'continue',t_ms:row.t_ms,gate:gateKindFor(scenario),request_id:heldGate.request_id});heldGate=null;}else if(active&&(prior==='done'||prior==='cancelled')){
  const resumed=family?.resume&&prior==='done'&&row.native_turn_id&&row.native_turn_id===priorTurn
    ?resumes.find(r=>r.query===row.native_turn_id&&r.first_seen_t_ms>doneSince&&r.first_seen_t_ms<=row.t_ms):null;
  const wokeUp=!resumed&&woken&&prior==='done'&&row.native_turn_id&&row.native_turn_id===priorTurn&&woken.query===row.native_turn_id
    ?openResumeAt(woken.resumes,row.t_ms,doneSince):null;
  if(resumed)out.push({type:'done_to_working',t_ms:row.t_ms,...own(row),...(identities?{autonomous:'resume',resume_terminal_sequence:resumed.terminal_sequence}:{})});
  else if(wokeUp)out.push({type:'done_to_working',t_ms:row.t_ms,...own(row),...(identities?{autonomous:'resume',resume_opened_sequence:String(wokeUp.opened_sequence)}:{})});
  else{if(!row.native_turn_id||row.native_turn_id===priorTurn)throw new Error('native rearm did not create a new exact turn identity');const wake=wakes.has(row.native_turn_id)?{autonomous:'wake'}:{};out.push({type:'done_to_working',t_ms:row.t_ms,...own(row),...wake},{type:'prompt',t_ms:row.t_ms,...own(row),...wake});}
}else if(active&&!out.length){if(!row.native_turn_id)throw new Error('native prompt turn identity missing');out.push({type:'prompt',t_ms:row.t_ms,...own(row)});}
if(row.state==='cancelled'&&prior!=='cancelled'){if(!row.native_turn_id||row.native_turn_id!==priorTurn)throw new Error('native cancel identity mismatch');out.push({type:'cancel',t_ms:row.t_ms,...own(row)});}
if(row.state==='done'&&prior!=='done'){if(prior==='needs_input'){if(!heldGate||row.gates.some(g=>g.request_id===heldGate.request_id))throw new Error(`native ${scenario} answer/clear identity mismatch`);out.push({type:'continue',t_ms:row.t_ms,gate:gateKindFor(scenario),request_id:heldGate.request_id});heldGate=null;}if(!row.native_turn_id||row.native_turn_id!==priorTurn)throw new Error('native terminal turn identity mismatch');out.push({type:'done',t_ms:row.t_ms,...own(row)});doneSince=row.t_ms;}
prior=row.state;priorTurn=row.native_turn_id||priorTurn;}return out;}
// ---- Background family facts from the capture's own native records --------------------------
// The production task reducer (lib/claude_code_browser_background_tasks.js) over the complete Code history
// the armed log restates: every task record joined to its launch, query, owner lane and SDK, or a gap.
const TASK_TERMINAL_STATUSES=new Set(['completed','failed','killed','stopped','cancelled']);
// A generation's FIRST native terminal record (task_updated or task_notification): where the hold starts.
const firstTaskTerminal=(events,task)=>events.find(e=>e.source==='worker'&&e.payload?.type==='system'&&['task_updated','task_notification'].includes(e.payload.subtype)
  &&e.payload.task_id===task.task_id&&TASK_TERMINAL_STATUSES.has(e.payload.status)&&Number(e.sequence_num)>task.started_sequence
  &&Number(e.sequence_num)<=task.terminal_sequence)||null;
function backgroundTaskFacts(envelopes){
  const {events,firstSeen}=nativeRecords(envelopes);
  const conversationId=(Array.isArray(envelopes)?envelopes:[]).map(row=>row?.body?.session_id).find(Boolean)||'';
  const facts=events.length?require('./claude_code_browser_background_tasks').reduceCodeBrowserBackgroundTasks(events,{conversationId,parentState:'done'}):null;
  return {events,firstSeen,facts,firstTerminal:task=>firstTaskTerminal(events,task)};
}
// Each root-launched background Agent generation's terminal (resume_settle), first seen on the envelope clock. A hand-back the
// settled turn came too late to take (its natural end after that turn's last root assistant/user record and before its result;
// live 2026-11-09 R8v3, the fourth generation's) is taken by the root's own next turn, so its resume is that turn's opening record,
// first seen after the settle (lib/browser_code_hold_policy.js WOKEN TURNS; due only once the turn opened).
function backgroundAgentTerminals(envelopes){
  const {facts,firstSeen,firstTerminal,events}=backgroundTaskFacts(envelopes);
  if(!facts||facts.source_gap)return [];
  const {lastRootTurnRecord}=require('./browser_code_hold_policy'),n=e=>Number(e?.sequence_num);
  return facts.task_generations.filter(t=>t.resume_settle&&t.terminal_sequence!==null).map(t=>{
    const first=firstTerminal(t)||events.find(e=>n(e)===t.terminal_sequence);
    const settle=events.find(e=>isRootResult(e)&&n(e)>t.terminal_sequence);
    const lastOwn=settle?lastRootTurnRecord(events,t.session_id,n(settle)):null;
    const late=!!settle&&lastOwn!==null&&t.terminal_sequence>lastOwn&&['completed','failed'].includes(t.native_status);
    const opener=late?events.find(e=>n(e)>n(settle)&&e.source==='worker'&&['assistant','user'].includes(e.payload?.type)&&!e.payload.parent_tool_use_id
      &&!e.payload.invalid_attribution&&e.payload.session_id===t.session_id):null;
    return {query:t.query_id,task_id:t.task_id,terminal_sequence:t.terminal_sequence,first_seen_t_ms:firstSeen.get((late?opener:first)?.event_id),
      ...(late?{late_after_settle_sequence:n(settle)}:{})};
  }).filter(r=>Number.isFinite(r.first_seen_t_ms));
}
// The captured query's woken turns as the browser Cowork store reads them, the one reader the served row's resume hold comes from
// (lib/browser_cowork.js reduceCoworkEvents { browserCowork: true } native_resumes: each woken turn opened by its own root init
// naming no query in the settled turn's SDK, and ended by a root result of that SDK), over a capture's native records in their
// posted form: { query, state, kind, resumes }. The store keeps the latest query's resumes only. `sessionId` is the cse_ session the
// records are of, which the store reduces its own sessions with (lib/browser_cowork.js reduceCoworkEvents `sessionId`): the bound
// page's turn handoff naming it is bookkeeping in the notification rule. Until 2026-11-08 this read passed none, so such a handoff
// read uncertain here while the store served the same records settled.
function coworkResumeFacts(events,sessionId=''){
  const {structuralEvent,reduceCoworkEvents}=require('./browser_cowork');
  const reduced=reduceCoworkEvents((Array.isArray(events)?events:[]).map(event=>structuralEvent(event)).filter(Boolean),{browserCowork:true,sessionId});
  return {query:reduced.native_turn_id||'',state:reduced.native_state,kind:reduced.native_turn_kind||'query',resumes:Array.isArray(reduced.native_resumes)?reduced.native_resumes:[]};}
// ...with each resume's opening and settle first seen on the envelope clock (opened_t_ms, settled_t_ms), reduced for the session the
// capture's envelopes are of.
function coworkResumes(envelopes){
  const sessionId=(Array.isArray(envelopes)?envelopes:[]).map(row=>row?.body?.session_id).find(Boolean)||'';
  const {events,firstSeen}=nativeRecords(envelopes),facts=coworkResumeFacts(events,sessionId);
  return {...facts,resumes:facts.resumes.map(r=>({...r,opened_t_ms:firstSeen.get(r.opened_event_id),
    ...(r.terminal_event_id?{settled_t_ms:firstSeen.get(r.terminal_event_id)}:{})}))};}
// The native task joins of a Cowork capture, as the browser Cowork content projection reads a bound page's history (the root client
// row naming no session is its session's query; the capture's retained window opens wherever the armed log does), the reading the
// served child lanes come from (coworkChildLanes).
function coworkTaskFacts(events,conversationId){
  return require('./claude_code_browser_background_tasks').reduceCodeBrowserBackgroundTasks(events,{conversationId,parentState:'done',
    historyLimit:5000,sessionlessQueries:true,retainedWindow:true});}
// The task joins Cowork's woken families read (backgroundWorkComplete, assertWokenFamily, wokenSettleRefusal): coworkTaskFacts over
// the capture's records from the captured query's own client row on. The armed log opens at the page's first post after the arm,
// which restates its last read with the observer's overlap (cowork-chat-main.js OVERLAP, 20 records), so on a chat with earlier
// turns the window begins inside one of them (live 2026-11-08 merged-BG9: at record 7, inside the upgrade turn, whose query precedes
// it; merged-BG8: at 57, inside an earlier background turn, whose query precedes it and whose task ends inside it). Over the whole
// window the joins refuse that turn's records (tool_query_or_owner_missing, task_start_join_missing_or_ambiguous,
// task_terminal_join_missing_or_foreign, root_settlement_attribution_refused), so the facts read a source gap although the captured
// query's own task joined whole, and the observe loop never completed. Records before the captured query belong to earlier turns, and
// the family's facts are the captured turn's: they read the window from its query on, as the joins read any retained window. A
// problem confined to an earlier turn no longer refuses; one from the query on still does (a gap, a record of a task or tool the
// turn did not launch, such as an earlier turn's task ending inside it, a launch or settle naming a query the window does not hold).
// null when the records hold no client row of the captured query. The shared joins and their other readers (Code browser serving,
// the content projection) are unchanged.
function capturedQueryTaskFacts(events,query,conversationId){
  const {nativeQueryId}=require('../extensions/chat-watch/cowork-watch-signals');
  const rows=Array.isArray(events)?events:[],asked=query?rows.find(event=>nativeQueryId(event)===query):null;
  return asked?coworkTaskFacts(rows.filter(event=>Number(event.sequence_num)>=Number(asked.sequence_num)),conversationId):null;}
function queuedNotificationIds(envelopes){return new Set(nativeRecords(envelopes).events.filter(e=>e.source==='client'&&e.payload?.type==='queued_notification').map(e=>e.event_id));}
// The captured turns of a timeline: from its first row that is not a settled state the arm found (signalsFromTimeline's
// leading-settled rule: a done, cancelled or unknown state before any turn worked is an EARLIER turn's, live 2026-11-07
// merged-C7e), so the captured query is the turn first seen active. A Code timeline starts after its baseline, at its query.
function capturedTimeline(timeline){const rows=Array.isArray(timeline)?timeline:[];const first=rows.findIndex(row=>!['done','cancelled','unknown',''].includes(row.state));return first<0?[]:rows.slice(first);}
const capturedQueryTurn=timeline=>capturedTimeline(timeline).find(row=>row.native_turn_id)?.native_turn_id;
// The native facts each background family's own checkpoints rest on (design: R8/R9/R10; Cowork's woken families). One refusal
// names the first fact the native records do not show.
function assertBackgroundFamily(timeline,scenario,envelopes){
  const surface=captureSurface(envelopes),family=familySpec(scenario,surface),fail=reason=>{throw new Error(`native ${scenario} background facts: ${reason}`);};
  if(family?.woken)return assertWokenFamily(timeline,scenario,envelopes,family,fail);
  const {events,firstSeen}=nativeRecords(envelopes),seq=event=>Number(event.sequence_num),firstTerminal=task=>firstTaskTerminal(events,task);
  const terminalAt=task=>seq(firstTerminal(task)||{sequence_num:task.terminal_sequence});
  const query=capturedQueryTurn(timeline);
  const conversationId=(Array.isArray(envelopes)?envelopes:[]).map(row=>row?.body?.session_id).find(Boolean)||'';
  // The captured turn's task joins: Code's over the complete history its armed log restates (backgroundTaskFacts); a Cowork capture's
  // (R9 on a bound /chat page, family.monitor) from its captured query's own row on (capturedQueryTaskFacts), the reading its store's
  // wake rule (lib/browser_cowork.js notificationRuleView) and its served lanes come from: its armed window opens inside an earlier turn.
  const facts=family?.monitor?capturedQueryTaskFacts(events,query,conversationId):family?.background?backgroundTaskFacts(envelopes).facts:null;
  const asked=events.find(event=>isNativeQuery(event)&&event.payload.uuid===query);
  if(!asked)fail('the captured query is not in the native history');
  const after=events.filter(event=>seq(event)>seq(asked)),roots=after.filter(isRootResult);
  const queued=after.filter(event=>event.source==='client'&&event.payload?.type==='queued_notification');
  const rootTool=name=>after.find(event=>event.source==='worker'&&event.payload?.type==='assistant'&&!event.payload.parent_tool_use_id
    &&(Array.isArray(event.payload.message?.content)?event.payload.message.content:[]).some(block=>block?.type==='tool_use'&&block.name===name));
  // A wake or check-in the store did not settle (the served turn ended unknown or still working): name what the
  // shared notification rule (cowork-watch-signals.js notificationContinuationContext) refused inside it, so the
  // first live raw says which native shape to confirm. The live R1-bg raw's task-notification settle stated
  // producer 'session-task'; that rule settles a wake only on a producer-less one.
  const lastQueued=queued.at(-1);
  if((family.wake||family.checkin)&&lastQueued&&timeline.at(-1)?.state!=='done'){
    const inside=after.filter(event=>seq(event)>seq(lastQueued));
    // The projected record states terminal_origin(_producer); a raw one its origin {kind, producer}.
    const producerOf=p=>Object.hasOwn(p,'terminal_origin_producer')?p.terminal_origin_producer:p.origin?.producer;
    // The wake's settle is the LAST root result after it; an earlier session-task one settles a callback turn of the
    // session's own background task (live 2026-11-04 R9: a Monitor event's turn the check-in was queued inside).
    const settle=inside.filter(isRootResult).at(-1);
    const produced=settle&&(settle.payload.terminal_origin??settle.payload.origin?.kind)==='task-notification'&&producerOf(settle.payload)!=null?settle:null;
    if(produced)fail(`the wake's settle (seq ${produced.sequence_num}) states origin producer ${JSON.stringify(producerOf(produced.payload))}, and the shared notification rule settles a wake only on a producer-less task-notification result`);
    const named=inside.find(event=>event.source==='worker'&&(Object.hasOwn(event.payload||{},'user_message_uuid')||Object.hasOwn(event.payload||{},'user_message_uuids')));
    if(named)fail(`the record ${codeRecordLabel(named)} (seq ${named.sequence_num}) inside the wake names a query, which the shared notification rule reads as another turn's activity`);
    // The first record inside it the rule reads uncertain, applied as the route's own store applies it (a Cowork session's
    // browser reduction, lib/browser_cowork.js; Code's plain rule, lib/browser_code.js).
    const states=wakeRuleStates(envelopes,events),first=inside.find(event=>states.get(String(event.sequence_num))?.state==='unknown');
    fail(`the store did not settle the wake (the served turn ended ${timeline.at(-1)?.state||'nothing'}): a record after the queued notification (seq ${lastQueued.sequence_num}) is one the shared notification rule refuses`
      +(first?` (it first reads the wake uncertain at ${codeRecordLabel(first)}, seq ${first.sequence_num})`:''));
  }
  if(family.background||family.monitor){
    if(!facts||facts.source_gap)fail(`the native task records ${family.monitor?'from the captured query on ':''}do not join (${facts?.problems?.join(', ')||'no history'})`);
    const tasks=facts.task_generations.filter(t=>t.query_id===query&&t.is_backgrounded===true),ids=list=>[...new Set(list.map(t=>t.task_id))];
    if(family.background==='child'){
      const agents=tasks.filter(t=>t.task_type==='local_agent'&&t.parent_id===null);
      if(ids(agents).length!==1)fail(`expected one root background Agent task in the captured turn, found ${ids(agents).length}`);
      const shells=tasks.filter(t=>t.task_type==='local_bash'&&agents.some(a=>a.child_id&&a.child_id===t.parent_id));
      // Its own background Bash (the family's job); the agent may start more of its own (live R8v3: five Monitors beside it), each
      // ended natively below.
      if(!shells.some(t=>t.tool_name==='Bash'))fail(`expected a background Bash task owned by that agent's own lane, found ${ids(shells).length} background task(s) of that lane and no Bash`);
      if(agents.some(t=>t.terminal_sequence===null))fail('the background Agent task has no native terminal');
      if(shells.some(t=>t.terminal_sequence===null))fail(`the agent-owned background task ${shells.find(t=>t.terminal_sequence===null).task_id} has no native terminal of its own`);
      const agentTerminal=Math.min(...agents.map(terminalAt));
      if(!roots.some(r=>seq(r)<agentTerminal))fail('no root result (the parent\'s early reply) before the background Agent task\'s terminal');
      const unsettled=agents.find(t=>t.parent_settled!==true);
      if(unsettled)fail(`no same-SDK root result follows the background Agent task's terminal (seq ${unsettled.terminal_sequence}): `
        +'the root\'s resume settle is unconfirmed on this native raw, and serving holds the parent until one (claude_code_browser_background_tasks.js resume_settle)');
    }else{
      const monitors=tasks.filter(t=>t.task_type==='local_bash'&&t.parent_id===null&&t.tool_name==='Monitor');
      if(ids(monitors).length!==1)fail(`expected one root background Monitor task in the captured turn, found ${ids(monitors).length}`);
      const monitor=monitors.at(-1);
      // This route's check-in is the captured turn's only background work, as each woken family's task is (assertWokenFamily).
      const other=family.monitor?tasks.find(t=>t.parent_id===null&&t.task_id!==monitor.task_id):null;
      if(other)fail(`the captured query launched another root background task (${other.task_id}, ${other.tool_name}) beside its Monitor`);
      if(monitor.terminal_sequence===null)fail('the Monitor task has no native terminal');
      const ended=terminalAt(monitor);
      if(!roots.some(r=>seq(r)<ended))fail('no root result (the launch reply) while the Monitor task ran');
      const checkin=queued.find(event=>seq(event)<ended);
      if(family.checkin&&!checkin)fail('no scheduled check-in (client queued_notification) arrived while the Monitor task ran');
      // On this route a woken turn resumes the settled turn (lib/browser_cowork.js native_resumes): one before the check-in (a Monitor
      // event, another task's end) is work the check-in did not do, and the check-in's turn would not follow the launch reply.
      if(family.monitor&&checkin){
        const before=coworkResumeFacts(events.filter(event=>seq(event)<seq(checkin)),conversationId);
        if(before.query===query&&before.resumes.length)fail(`a woken turn resumed the settled turn before the check-in (opened at seq ${before.resumes[0].opened_sequence}): `
          +'the Monitor delivered an event before its check-in (this family\'s Monitor prints nothing until the check-in stops it)');
      }
      if(family.supervision){
        const stop=rootTool('TaskStop');
        const killed=after.find(e=>e.payload?.type==='system'&&e.payload.subtype==='task_updated'&&e.payload.task_id===monitor.task_id&&e.payload.status==='killed');
        const stopped=after.find(e=>e.payload?.type==='system'&&e.payload.subtype==='task_notification'&&e.payload.task_id===monitor.task_id&&e.payload.status==='stopped');
        if(!stop||seq(stop)>ended)fail('no root TaskStop before the Monitor task\'s terminal');
        if(!killed||!stopped||seq(killed)>seq(stopped)||monitor.native_status!=='stopped')fail('the Monitor task did not end natively killed, then stopped');
        // The stop is the check-in's: on this route the TaskStop runs inside the check-in's own turn.
        if(family.monitor&&!(seq(stop)>seq(checkin)))fail(`the TaskStop (seq ${stop.sequence_num}) precedes the check-in (seq ${checkin.sequence_num}): the check-in did not stop the Monitor`);
      }
      if(family.stream)assertMonitorStream(after,monitor,ended,fail);
      if(monitor.parent_settled!==true)fail('no same-SDK root result settles the parent after the Monitor task\'s terminal');
      const last=timeline.at(-1);
      if(family.checkin&&(last?.state!=='done'||last.native_turn_id!==checkin.event_id))fail('the final settle is not the check-in\'s own notification turn');
      // Served: nothing holds this route's row for a running task, so the check-in's own turn is where the Monitor's end is served. It
      // is first served done no earlier than the post that first carried the Monitor's first native terminal record and the post that
      // first carried the check-in's own settle: a done served before either cleared the row while the Monitor still ran natively.
      if(family.monitor){
        const cleared=capturedTimeline(timeline).find(row=>row.native_turn_id===checkin.event_id&&row.state==='done');
        const stop=firstTerminal(monitor),settle=roots.filter(r=>seq(r)>seq(checkin)).at(-1);
        for(const [record,what] of [[stop,`the Monitor's native terminal (${stop?.payload?.subtype} seq ${stop?.sequence_num})`],[settle,`the check-in's own settle (seq ${settle?.sequence_num})`]])
          if(!(cleared?.t_ms>=firstSeen.get(record?.event_id)))fail(`the check-in's turn was first served done at ${cleared?.t_ms} ms, before the post that first carried ${what}, at ${firstSeen.get(record?.event_id)} ms: the row cleared while the Monitor still ran natively`);
      }
    }
  }
  if(family.wake){
    const reply=roots[0];
    if(!reply)fail('no root result (the settled reply) after the query');
    const wake=queued.find(event=>seq(event)>seq(reply));
    if(!wake)fail('no scheduled wake (client queued_notification) after the settled reply');
    if(!roots.some(r=>seq(r)>seq(wake)))fail('no root result after the wake');
    const turns=[...new Set(capturedTimeline(timeline).map(row=>row.native_turn_id).filter(Boolean))];
    if(turns.length!==2||turns[0]!==query||turns[1]!==wake.event_id)fail('the served turns are not the query, then the wake\'s own notification turn');
  }
}
// Cowork's woken families (family.woken; live 2026-11-07 merged-BG1, a root background Bash, and merged-BG4, a root background
// Agent, each on a bound /chat page). Every fact from the capture's own native records through the site's own readers: the captured
// query's root background task by the native task joins (coworkTaskFacts), the parent's early reply (its root result naming the
// query, origin human) before that task's native terminal, and the woken turns after the terminal as the browser Cowork store reads
// them (coworkResumes). A task's end never opens a resume there: each woken turn opens at its own root init, in the settled turn's
// SDK, and the store reads it as this turn's only then. One refusal names the first fact the records do not show.
const TASK_NOTIFICATION_SETTLE=p=>p?.terminal_origin==='task-notification'&&p.terminal_origin_producer==='session-task';
// A settle that made no model request (live merged-BG4 114: success, no terminal_reason, stop_reason null), the store's no-request
// done shape (lib/browser_cowork.js resumeTerminalState).
const NO_REQUEST_SETTLE=p=>p?.subtype==='success'&&p.is_error===false&&(!Object.hasOwn(p,'terminal_reason')||p.terminal_reason===null)&&p.stop_reason===null;
function assertWokenFamily(timeline,scenario,envelopes,family,fail){
  const {events,firstSeen}=nativeRecords(envelopes),seq=event=>Number(event.sequence_num);
  const {nativeQueryId}=require('../extensions/chat-watch/cowork-watch-signals');
  const query=capturedQueryTurn(timeline),shell=family.woken==='shell',monitor=family.woken==='monitor',agent=family.woken==='agent';
  const what=shell?'root background Bash':monitor?'root background Monitor':'root background Agent';
  const asked=query?events.find(event=>nativeQueryId(event)===query):null;
  if(!asked)fail('the captured query is not in the native history');
  const after=events.filter(event=>seq(event)>seq(asked));
  const later=after.find(event=>nativeQueryId(event));
  if(later)fail(`a later query (seq ${later.sequence_num}) follows the captured one, so the captured query's woken turns are not the session's latest`);
  const queued=after.find(event=>event.source==='client'&&event.payload?.type==='queued_notification');
  if(queued)fail(`a scheduled delivery (client queued_notification, seq ${queued.sequence_num}) follows the captured query: a turn it wakes is the notification rule's wake, not a resume`);
  const conversationId=(Array.isArray(envelopes)?envelopes:[]).map(row=>row?.body?.session_id).find(Boolean)||'';
  // The captured turn's own joins: the armed window may open inside an earlier turn (capturedQueryTaskFacts).
  const facts=capturedQueryTaskFacts(events,query,conversationId);
  if(facts.source_gap)fail(`the native task records from the captured query on do not join (${facts.problems.join(', ')||'no history'})`);
  const tasks=facts.task_generations.filter(t=>t.query_id===query&&t.is_backgrounded===true&&t.parent_id===null);
  // A background agent's call on this route is Agent: every retained native sub-agent call of a claude.ai browser route states it
  // (live merged-BG4 on bound chat B, merged-BG11..BG13 on bound chat D, the banked Cowork and Code browser sub-agent slots), and the
  // reader of the agent's served final reads no other (lib/cowork_browser_child_final.js coworkBrowserBackgroundChildFinal). The shared
  // task joins still admit the pre-rename Task name for their other readers (lib/claude_code_browser_background_tasks.js AGENTS); here
  // a Task call is no capture of this family. Until 2026-11-08 the family admitted one, whose lane's final would then serve blank.
  const own=tasks.filter(t=>shell?t.task_type==='local_bash'&&t.tool_name==='Bash':monitor?t.task_type==='local_bash'&&t.tool_name==='Monitor'
    :t.task_type==='local_agent'&&t.tool_name==='Agent');
  const renamed=agent&&tasks.length===1&&tasks[0].task_type==='local_agent'&&tasks[0].tool_name!=='Agent'?tasks[0]:null;
  if(renamed)fail(`the captured query's root background agent was launched by a ${renamed.tool_name} call (${renamed.tool_id}), not Agent: on this route a background agent's call is Agent, the only call its lane's final is read for`);
  if(own.length!==1||tasks.length!==1)fail(`expected one ${what} task launched by the captured query and no other root background task, found ${own.length} of ${tasks.length}`);
  const task=own[0];
  if(task.terminal_sequence===null)fail(`the ${what} task ${task.task_id} has no native terminal`);
  if(task.native_status!=='completed')fail(`the ${what} task ${task.task_id} ended ${task.native_status}, not completed`);
  // The parent's early reply: the query's own root result, to the human query, in the task's SDK, before the task ended natively.
  const ended=events.find(e=>e.source==='worker'&&e.payload?.type==='system'&&['task_updated','task_notification'].includes(e.payload.subtype)
    &&e.payload.task_id===task.task_id&&TASK_TERMINAL_STATUSES.has(e.payload.status)&&seq(e)>task.started_sequence);
  const namesQuery=p=>p.user_message_uuid===query||Array.isArray(p.user_message_uuids)&&p.user_message_uuids.includes(query);
  const early=after.find(e=>isRootResult(e)&&namesQuery(e.payload));
  if(!early)fail('no root result naming the captured query (the parent\'s early reply)');
  if(seq(early)>=seq(ended||{sequence_num:task.terminal_sequence}))fail(`the parent's reply (seq ${early.sequence_num}) does not precede the ${what} task's native terminal (seq ${ended?.sequence_num||task.terminal_sequence}): the background work did not outlast the parent's turn`);
  if(early.payload.subtype!=='success'||early.payload.is_error===true||early.payload.terminal_origin!=='human')
    fail(`the parent's reply (seq ${early.sequence_num}) is no done reply to the human query (${early.payload.subtype}, origin ${early.payload.terminal_origin})`);
  if(early.payload.session_id!==task.session_id)fail(`the ${what} task was launched in another SDK session than the parent's reply`);
  // A streamed Monitor's output exists natively only as the page's own reads of it (Code's R11: the Background tasks panel's
  // get_task_output requests and their answers). This route's projection keeps neither the task such a request names nor its answer's
  // byte count (cowork-watch-signals.js projectPayload keeps a control record's subtype and request id), and its store serves no
  // background census, so a page that reads the output states what this capture can neither join to the Monitor nor grade: it is
  // refused, not passed beside it (no sampler has watched a bound /chat page read a Monitor's output yet).
  const read=monitor?after.find(e=>e.source==='client'&&e.payload?.type==='control_request'&&e.payload.request?.subtype==='get_task_output'):null;
  if(read)fail(`the page read a background task's output (client control_request get_task_output, seq ${read.sequence_num}): this route projects neither the task it names nor its answer, and serves no background census, so the Monitor's output can be neither joined nor graded here (confirm the page's output view on the raw read, then extend the projection)`);
  // The woken turns, as the browser Cowork store reads them: every one opened after the task's whole native end, and settled done
  // (a Monitor's: one per line while it ran, then one after its whole end).
  const woken=coworkResumes(envelopes),resumes=woken.query===query?woken.resumes:[];
  if(!resumes.length)fail(`no woken turn resumed the settled turn after the ${what} task's terminal (seq ${task.terminal_sequence}): the browser Cowork store opened no resume (a woken turn opens only at its own root init naming no query, in the settled turn's SDK, with no tool or gate open)`);
  if(monitor?resumes.length!==family.events+1:resumes.length>(shell?1:2))fail(`${resumes.length} woken turns resumed the settled turn, not ${shell?'one':monitor?`the Monitor's ${family.events} line deliveries and its end's turn`:'the hand-back and at most one absorbed notification turn'}`);
  // A Monitor's line deliveries open and settle while it runs (live merged-BG3: each settled before the next line); its end's turn
  // opens after its whole native end. Every other family's woken turns open after it.
  const streaming=monitor?resumes.slice(0,family.events):[],afterEnd=monitor?resumes.slice(family.events):resumes;
  const late=streaming.find(r=>!(Number(r.terminal_sequence)<seq(ended||{sequence_num:task.terminal_sequence})));
  if(late)fail(`the woken turn opened at seq ${late.opened_sequence} did not settle while the ${what} ran (its settle seq ${late.terminal_sequence||'none'}, the task's first terminal seq ${ended?.sequence_num||task.terminal_sequence}): ${family.events} line deliveries must each wake a turn of their own before the stream's end`);
  const premature=afterEnd.find(r=>Number(r.opened_sequence)<=task.terminal_sequence);
  if(premature)fail(`a woken turn opened at seq ${premature.opened_sequence}, before the ${what} task's native terminal (seq ${task.terminal_sequence})`);
  const settleOf=r=>events.find(e=>e.event_id===r.terminal_event_id);
  // A completed task notification can carry its own typed child report. Qualify that alternate
  // source only when the one resume opens after the report and settles on its exact run.
  const firstSettle=settleOf(resumes[0]);
  const notification=agent&&resumes.length===1&&TASK_NOTIFICATION_SETTLE(firstSettle?.payload)
    ?require('./cowork_browser_child_final').coworkBackgroundNotificationReport(after,task):null;
  if(notification&&(notification.settle.event_id!==firstSettle.event_id||Number(resumes[0].opened_sequence)<=seq(notification.event)))
    fail('the child report notification does not own the one woken turn');
  for(const [i,r] of resumes.entries()){
    if(r.state==='working')fail(`the woken turn opened at seq ${r.opened_sequence} has not settled (no root result of its SDK after it)`);
    const settle=settleOf(r),p=settle?.payload||{};
    if(r.state!=='done')fail(`the woken turn opened at seq ${r.opened_sequence} settled ${r.state}${settle?` at seq ${settle.sequence_num} (${p.subtype}, origin ${p.terminal_origin}${p.session_id!==r.sdk_session_id?', another SDK session':''})`:''}: the store read a record inside it as another turn's, or its settle is no done settle`);
    if((shell||monitor)&&!TASK_NOTIFICATION_SETTLE(p))fail(`the woken turn's settle (seq ${settle?.sequence_num}) states origin ${p.terminal_origin}${p.terminal_origin_producer?` producer ${p.terminal_origin_producer}`:''}, not the task's notification (task-notification, producer session-task)`);
    if(agent&&i===0&&p.terminal_origin!=='peer'&&!notification)fail(`the first woken turn's settle (seq ${settle?.sequence_num}) states origin ${p.terminal_origin}, not the agent's hand-back (peer)`);
    if(agent&&i===1&&!(TASK_NOTIFICATION_SETTLE(p)&&NO_REQUEST_SETTLE(p)))fail(`the woken turn after the hand-back (settle seq ${settle?.sequence_num}) is no absorbed notification turn (task-notification, producer session-task, no model request)`);
  }
  // Served: every captured row is the query's own native turn (a resume keeps it).
  const rows=capturedTimeline(timeline);
  const turns=[...new Set(rows.map(row=>row.native_turn_id).filter(Boolean))];
  if(turns.length!==1||turns[0]!==query)fail('the served turns are not the captured query alone (a resume is the same native turn)');
  // Served: each row on which the turn works again after a done is the woken turn the store holds open at that row (openResumeAt,
  // the binding signalsFromTimeline gives its done_to_working), and a background agent's first such row is its hand-back's (the first
  // woken turn, origin peer). A hand-back that opened and settled between two of the page's posts was never served working: an
  // absorbed notification turn served working on its own after it is no resume of the hand-back. Until 2026-11-08 such a row was
  // credited to the first woken turn opened after the done, so that capture graded as the hand-back's resume.
  // A Monitor's served turn (on this route nothing holds the row for a running task) is done again after each woken turn no earlier
  // than the post that first carried that turn's own settle, and finally no earlier than the post that first carried the Monitor's
  // own end: a done served before either cleared the row while its woken turn, or the stream, still ran natively.
  let prior='',since=-Infinity,served=0,current=null;
  for(const row of rows){
    if(['working','generating'].includes(row.state)&&prior==='done'){
      const open=openResumeAt(resumes,row.t_ms,since);
      if(!open)fail(`the served turn works again at ${row.t_ms} ms after its done at ${since} ms, but the browser Cowork store holds no woken turn open there (none opened between them, or each settled by then)`);
      if(agent&&!served&&open!==resumes[0])fail(`the served turn first works again at ${row.t_ms} ms as the woken turn opened at seq ${open.opened_sequence}, not the agent's hand-back (opened at seq ${resumes[0].opened_sequence}): the hand-back opened and settled between two of the page's posts and was never served working`);
      served+=1;current=open;
    }
    if(row.state==='done'&&prior!=='done'){
      since=row.t_ms;
      const settled=(monitor||notification)&&current?firstSeen.get(current.terminal_event_id):undefined;
      if(notification&&current&&!(row.t_ms>=settled))
        fail('the root was served done before the post that carried the settle of its child report resume');
      if(monitor&&current&&!(row.t_ms>=settled))fail(`the served turn was done again at ${row.t_ms} ms, before the post that first carried the settle of the woken turn opened at seq ${current.opened_sequence} (seq ${current.terminal_sequence}, at ${settled} ms): the row cleared while that turn still ran natively`);
      current=null;
    }
    prior=row.state;
  }
  if(monitor){
    if(served!==resumes.length)fail(`the served turn worked again ${served} time(s) after a done, not once for each of the ${resumes.length} woken turns: a woken turn that opened and settled between two of the page's posts was never served working`);
    const endSeen=firstSeen.get((ended||events.find(e=>seq(e)===task.terminal_sequence))?.event_id),last=rows.at(-1);
    if(!(last?.state==='done'&&last.t_ms>=endSeen))fail(`the served turn was last ${last?.state} at ${last?.t_ms} ms, not done after the post that first carried the Monitor's native end (at ${endSeen} ms)`);
  }
  if(notification&&served!==1)fail('the child report notification resume was never served working on the captured turn');
  if(agent){
    // The agent's own records name its Agent call (the child ran in its own lane), and its lane is served working while the root
    // was first served done (parent-early-done), then done (the lane's native task terminal).
    if(!events.some(e=>e.source==='worker'&&e.payload?.parent_tool_use_id===task.tool_id&&seq(e)>task.started_sequence&&seq(e)<=task.terminal_sequence))
      fail(`no record of the agent's own lane (parent_tool_use_id ${task.tool_id}) before its native terminal`);
    const lanes=capturedChildLanes(rows),ids=[...lanes.keys()];
    if(ids.length!==family.lanes||ids[0]!==task.tool_id)fail(`the served lanes of the captured turn are [${ids.join(', ')}], not the background agent's own lane ${task.tool_id}`);
    const lane=lanes.get(task.tool_id),firstDone=rows.findIndex(row=>row.state==='done');
    const laneAt=index=>(rows[index]?.children||[]).find(child=>child.id===task.tool_id)?.state;
    if(lane.states.at(-1)!=='done'||lane.states.slice(0,-1).some(state=>!['working','blocked'].includes(state)))fail(`the agent's served lane went ${lane.states.join(' -> ')}, not working -> done`);
    if(firstDone<0||!['working','blocked'].includes(laneAt(firstDone)))fail(`when the root was first served done the agent's lane was served ${laneAt(firstDone)||'absent'}, not working: the parent did not finish first on the served row`);
    // A bound /chat page states no interval of its own for the agent (lib/claude_browser_sampler_ground_truth.js
    // NATIVE_CHILD_INTERVAL_ON_CHAT): its interval is its own native task's records, so its served lane is bound to them on the
    // envelope clock. It is first served running no earlier than the post that first carried its Agent call (the record the content
    // projection serves the lane from, lib/cowork_content_feed.js; its task_started follows 68-103 ms later, and a post may split
    // them), and first served done no earlier than the post that first carried its first native terminal record (task_updated or
    // task_notification). Until 2026-11-08 nothing tied either: a lane cleared one post after the early reply, while the agent still
    // ran natively, graded green.
    const callRecord=events.find(e=>e.source==='worker'&&(Array.isArray(e.payload?.message?.content)?e.payload.message.content:[]).some(b=>b?.type==='tool_use'&&b.id===task.tool_id));
    const endRecord=ended||events.find(e=>seq(e)===task.terminal_sequence);
    const startSeen=firstSeen.get(callRecord?.event_id),endSeen=firstSeen.get(endRecord?.event_id);
    const running=rows.findIndex((row,index)=>['working','blocked'].includes(laneAt(index))),cleared=rows.findIndex((row,index)=>laneAt(index)==='done');
    if(!(rows[running]?.t_ms>=startSeen))fail(`the agent's lane was first served ${laneAt(running)||'running'} at ${rows[running]?.t_ms} ms, before the post that first carried its native Agent call (seq ${callRecord?.sequence_num}, at ${startSeen} ms): on this page the lane's interval is its native task's records`);
    if(!(rows[cleared]?.t_ms>=endSeen))fail(`the agent's lane was first served done at ${rows[cleared]?.t_ms} ms, before the post that first carried its native terminal (${endRecord?.payload?.subtype} seq ${endRecord?.sequence_num}, at ${endSeen} ms): the lane cleared while the agent still ran natively`);
  }
}
// The shared notification rule's states over a capture's native records, with the options the route's own store gives it:
// a Cowork session (cse_) is reduced by the browser Cowork store (sessionless queries and the bound page's turn handoff),
// a Code session by the plain rule.
function wakeRuleStates(envelopes,events){
  const sessionId=(Array.isArray(envelopes)?envelopes:[]).map(row=>row?.body?.session_id).find(Boolean)||'';
  const {notificationContinuationContext}=require('../extensions/chat-watch/cowork-watch-signals');
  // A Cowork capture's records as its store passes them to the rule (lib/browser_cowork.js notificationRuleView: the latest query's
  // own task records inside a wake, by that window's joins), so a refusal never names a record the store did not read as uncertain
  // (R9's TaskStop pair on a bound /chat page). Code's capture keeps its plain records.
  const view=captureSurface(envelopes)==='cowork'?require('./browser_cowork').notificationRuleView(events,sessionId):events;
  return notificationContinuationContext(view,/^cse_/.test(sessionId)?{sessionlessQueries:true,turnHandoffs:sessionId}:{}).states;
}
// A wake or check-in family's woken turn settled natively (a root result after the capture's last client queued_notification)
// while the store's served turn ended unknown: the shared notification rule refused a record inside it, so no later record
// can settle it and the capture can never match (live 2026-11-07 merged-W1: bound chat B's turn handoff pair made
// the store read the wake unknown; the observe loop polled the dead run until it was stopped by hand). '' unless that holds,
// else the refusal assertBackgroundFamily names. A wake still running (working) or settled (done) is no refusal.
// Cowork's woken families have the same dead run (wokenSettleRefusal): the woken turn settled natively (a root result after the
// captured query's background task ended) while the served turn reads unknown, or stays done because the browser Cowork store
// resumed nothing, or the store resumed and settled it but the served rows can no longer show the family's sequence, or show it
// while another of the family's facts refuses (a background agent's lane never served working then done), which those facts name
// (the observe loop asks whenever the capture is not complete), or the task joins refuse a record from the captured query on (a gap
// no later record removes), once the turn's background work ended and its last woken turn settled natively (wokenWorkSettledNatively).
// '' while the woken turn has not settled natively.
// R9 on a bound /chat page (family.monitor) has one more dead run: the check-in's own turn settled, natively and served, while the
// family's facts still refuse (the check-in stopped nothing, so its Monitor runs on with no native terminal): no later record of the
// turn completes it, and the observe loop names the facts after the same window.
function wakeSettleRefusal(timeline,scenario,envelopes){
  const family=familySpec(scenario,captureSurface(envelopes));
  if(family?.woken)return wokenSettleRefusal(timeline,scenario,envelopes);
  if(!family?.wake&&!family?.checkin||!Array.isArray(timeline))return '';
  const last=timeline.at(-1),{events}=nativeRecords(envelopes),seq=event=>Number(event.sequence_num);
  const queued=events.filter(event=>event.source==='client'&&event.payload?.type==='queued_notification').at(-1);
  if(family.monitor&&last?.state==='done'&&queued&&last.native_turn_id===queued.event_id){
    if(!events.some(event=>seq(event)>seq(queued)&&isRootResult(event)))return '';
    try{assertBackgroundFamily(timeline,scenario,envelopes);}catch(error){return error.message;}
    return '';
  }
  if(last?.state!=='unknown')return '';
  if(!queued||!events.some(event=>seq(event)>seq(queued)&&isRootResult(event)))return '';
  try{assertBackgroundFamily(timeline,scenario,envelopes);}catch(error){return error.message;}
  return `native ${scenario} background facts: the store did not settle the wake after its native settle`;
}
// Whether the served rows reduce to the scenario's exact sequence (a rearm that does not reduce is no match).
function servedFamilySequence(timeline,scenario,envelopes){
  try{return signalsMatchFamily(scenario,captureSurface(envelopes),signalsFromTimeline(timeline,scenario,{envelopes}).map(signal=>signal.type));}
  catch{return false;}}
// The captured turn's background work ended natively and its last woken turn settled, read from the records alone (for when the
// task joins refuse, and so cannot say it): every task started from the captured query on has a terminal record of its own after its
// last start, a root result follows the last of them, and the browser Cowork store holds no woken turn of the query open. A task
// record naming no task leaves it unsaid.
function wokenWorkSettledNatively(events,query,envelopes){
  const {nativeQueryId}=require('../extensions/chat-watch/cowork-watch-signals');
  const seq=event=>Number(event.sequence_num),asked=query?events.find(event=>nativeQueryId(event)===query):null;
  if(!asked)return false;
  const after=events.filter(event=>seq(event)>seq(asked));
  const tasks=after.filter(e=>e.source==='worker'&&e.payload?.type==='system'&&['task_started','task_updated','task_notification'].includes(e.payload.subtype));
  if(tasks.some(e=>typeof e.payload.task_id!=='string'||!e.payload.task_id))return false;
  const lastStart=new Map();for(const e of tasks)if(e.payload.subtype==='task_started')lastStart.set(e.payload.task_id,seq(e));
  const ends=[...lastStart].map(([id,at])=>tasks.find(e=>e.payload.subtype!=='task_started'&&e.payload.task_id===id&&seq(e)>at&&TASK_TERMINAL_STATUSES.has(e.payload.status)));
  if(!lastStart.size||ends.some(e=>!e))return false;
  const lastEnd=Math.max(...ends.map(seq));
  if(!after.some(e=>seq(e)>lastEnd&&isRootResult(e)))return false;
  const woken=coworkResumes(envelopes);
  return !(woken.query===query&&woken.resumes.some(r=>r.state==='working'));
}
function wokenSettleRefusal(timeline,scenario,envelopes){
  const last=Array.isArray(timeline)?timeline.at(-1)?.state:'';
  if(!['unknown','done'].includes(last))return '';
  const {events}=nativeRecords(envelopes),seq=event=>Number(event.sequence_num),query=capturedQueryTurn(timeline);
  const conversationId=(Array.isArray(envelopes)?envelopes:[]).map(row=>row?.body?.session_id).find(Boolean)||'';
  const facts=capturedQueryTaskFacts(events,query,conversationId);
  // The joins refuse a record from the captured query on: no later record removes that refusal (only a hole in the window, which a
  // later post fills, is passing), so the capture can never complete. Once the turn's background work ended natively and its last woken
  // turn settled, say why, as the facts name it. Until 2026-11-08 such a gap returned '' here and the observe loop polled the dead run,
  // silent, to its ceiling (live merged-MS1: the 2.1.320 Monitor's task record, which the joins do not join, from 18:56:37Z to the
  // 15-minute timeout).
  if(facts?.source_gap&&!facts.problems.includes('incomplete_or_ambiguous_history')){
    if(!wokenWorkSettledNatively(events,query,envelopes))return '';
    let refusal='';try{assertBackgroundFamily(timeline,scenario,envelopes);}catch(error){refusal=error.message;}
    if(!refusal)refusal=`native ${scenario} background facts: the native task records from the captured query on do not join (${facts.problems.join(', ')})`;
    if(servedFamilySequence(timeline,scenario,envelopes))return refusal;
    // The served rows fail on their own too (live merged-MS1: the second line's woken turn opened and settled inside one post).
    const woken=coworkResumes(envelopes),resumes=woken.query===query?woken.resumes:[];
    let served=-1;try{served=signalsFromTimeline(timeline,scenario,{envelopes}).filter(signal=>signal.type==='done_to_working').length;}catch(_){served=-1;}
    return `${refusal}; and the served rows do not show the family's sequence`+(served>=0&&served<resumes.length
      ?` (the served turn worked again ${served} time(s) after a done, for the store's ${resumes.length} woken turns: a woken turn that opened and settled between two of the page's posts was never served working)`:'');
  }
  const task=(!facts||facts.source_gap?[]:facts.task_generations).find(t=>t.query_id===query&&t.is_backgrounded===true&&t.parent_id===null&&t.terminal_sequence!==null);
  if(!task||!events.some(event=>seq(event)>task.terminal_sequence&&isRootResult(event)))return '';
  const woken=coworkResumes(envelopes),resumes=woken.query===query?woken.resumes:[];
  if(last==='done'&&resumes.length){
    if(resumes.some(r=>r.state!=='done'))return '';
    // The served rows already show the family's sequence: what keeps the capture from completing is another of its facts (a
    // background agent's lane never served working then done, or served outside its native task's interval), which the family's
    // facts name. Until 2026-11-08 this case also said the rows did not show the sequence.
    if(servedFamilySequence(timeline,scenario,envelopes)){try{assertBackgroundFamily(timeline,scenario,envelopes);}catch(error){return error.message;}return '';}
    return `native ${scenario} background facts: the store resumed and settled the woken turn (opened at seq ${resumes[0].opened_sequence}), but the served rows do not show the family's sequence: a woken turn that opened and settled between two of the page's posts is never served working, and ${resumes.length > 1 ? 'each woken turn served on its own is one more resume' : 'nothing later re-serves it'}`;
  }
  try{assertBackgroundFamily(timeline,scenario,envelopes);}catch(error){return error.message;}
  return `native ${scenario} background facts: the store did not resume and settle the woken turn after its native settle`;
}
// The captured turn's own native records (its query up to the next one), read by the writing-block and design-artifact facts:
// its root tool calls by name, whether a call's own root tool_result closed it without an error, and its first permission request.
function capturedRootToolTurn(timeline,envelopes,fail){
  const {nativeQueryId}=require('../extensions/chat-watch/cowork-watch-signals');
  const {events}=nativeRecords(envelopes),seq=event=>Number(event.sequence_num),query=capturedQueryTurn(timeline);
  const opens=event=>isNativeQuery(event)||!!nativeQueryId(event),idOf=event=>nativeQueryId(event)||event.payload?.uuid;
  const asked=events.find(event=>opens(event)&&idOf(event)===query);
  if(!asked)fail('the captured query is not in the native history');
  const next=events.find(event=>seq(event)>seq(asked)&&opens(event)&&idOf(event)!==query);
  const turn=events.filter(event=>seq(event)>seq(asked)&&(!next||seq(event)<seq(next)));
  const blocksOf=event=>Array.isArray(event.payload?.message?.content)?event.payload.message.content:[];
  return {
    calls:pattern=>turn.filter(event=>event.source==='worker'&&event.payload?.type==='assistant'&&!event.payload.parent_tool_use_id)
      .flatMap(event=>blocksOf(event).filter(block=>block?.type==='tool_use'&&pattern.test(String(block.name||'')))),
    closed:call=>turn.some(event=>event.source==='worker'&&event.payload?.type==='user'&&!event.payload.parent_tool_use_id
      &&blocksOf(event).some(block=>block?.type==='tool_result'&&block.tool_use_id===call.id&&block.is_error!==true)),
    gate:turn.find(event=>event.source==='worker'&&event.payload?.type==='control_request'&&event.payload.request?.subtype==='can_use_tool'),
    turn,query,
  };
}
// The writing-block facts: the captured turn (its query up to the next one) ran a root write of the claude.ai Docs connector
// whose own root tool_result closed it without an error, and asked for no permission (a gated write is a permission capture).
function assertWritingBlock(timeline,scenario,envelopes){
  const fail=reason=>{throw new Error(`native ${scenario} writing facts: ${reason}`);};
  const {calls,closed,gate}=capturedRootToolTurn(timeline,envelopes,fail);
  const writes=calls(DOCS_CONNECTOR_WRITE);
  if(!writes.length)fail('the captured turn ran no root write of the claude.ai Docs connector (mcp__Claude_Docs__create, batch or update)');
  if(!writes.some(closed))fail(`no root write of the claude.ai Docs connector was closed by its own tool_result without an error (${writes.map(write=>write.name).join(', ')})`);
  if(gate)fail(`the captured turn asked for a permission (can_use_tool, seq ${gate.sequence_num}): a gated write is a permission capture, not this root-tool turn`);
}
// The design-artifact facts: the captured turn (its query up to the next one) made or changed a design -- a root design write
// of the claude.ai artifacts connector (create_from_type or publish_files) and a root Write or Edit of the design's files, each
// closed by its own root tool_result without an error -- and asked for no permission (a gated write is a permission capture).
// A turn that only read (list_artifacts, read_file), a failed write, a child's write and an earlier turn's are no design turn;
// a Docs document is a writing block, not a design.
function assertDesignArtifact(timeline,scenario,envelopes){
  const fail=reason=>{throw new Error(`native ${scenario} design facts: ${reason}`);};
  const {calls,closed,gate}=capturedRootToolTurn(timeline,envelopes,fail);
  const writes=calls(DESIGN_ARTIFACT_WRITE);
  if(!writes.length)fail('the captured turn ran no root design write of the claude.ai artifacts connector (mcp__claude-artifacts__create_from_type or publish_files)');
  if(!writes.some(closed))fail(`no root design write of the claude.ai artifacts connector was closed by its own tool_result without an error (${writes.map(write=>write.name).join(', ')})`);
  const files=calls(DESIGN_FILE_WRITE);
  if(!files.length)fail('the captured turn wrote no design file (no root Write or Edit)');
  if(!files.some(closed))fail(`no root Write or Edit of the design's files was closed by its own tool_result without an error (${files.map(file=>file.name).join(', ')})`);
  if(gate)fail(`the captured turn asked for a permission (can_use_tool, seq ${gate.sequence_num}): a gated design write is a permission capture, not this root-tool turn`);
}
// The research the captured turn launched (deep-research-simple, COWORK_FAMILY_SPECS research): its one root call of the claude.ai Research
// launcher, closed by its own root tool_result; the turn's own settle (a root result naming the query: success, completed, stop_reason
// tool_use, the launcher's own end of the turn) and the envelope clock of the post that first carried it; and the bound page's statements
// of that call's research (each post's research_status, as the page's boundary cleans it: cowork-watch-signals.js packetResearch), each
// on the envelope clock of the post that carried it.
function capturedResearch(timeline,envelopes,fail){
  const S=require('../extensions/chat-watch/cowork-watch-signals');
  const {calls,closed,turn,query}=capturedRootToolTurn(timeline,envelopes,fail);
  const launches=calls(new RegExp(`^${S.RESEARCH_LAUNCHER}$`));
  if(launches.length!==1)fail(`the captured turn made ${launches.length} root call(s) of the claude.ai Research launcher (${S.RESEARCH_LAUNCHER}), not one`);
  const launch=launches[0];
  if(!closed(launch))fail(`the Research launcher call ${launch.id} was not closed by its own tool_result without an error`);
  const settle=turn.find(e=>e.source==='worker'&&e.payload?.type==='result'&&!e.payload.parent_tool_use_id&&!e.payload.invalid_attribution
    &&(e.payload.user_message_uuid===query||(Array.isArray(e.payload.user_message_uuids)&&e.payload.user_message_uuids.includes(query))));
  if(!settle)fail('the captured turn has no root result naming its query');
  if(settle.payload.subtype!=='success'||settle.payload.is_error===true||settle.payload.terminal_reason!=='completed'||settle.payload.stop_reason!=='tool_use')
    fail(`the captured turn's settle ${settle.event_id} is not the launcher's own end of it (success, completed, stop_reason tool_use)`);
  const statements=[];
  for(const row of Array.isArray(envelopes)?envelopes:[]){
    const stated=S.packetResearch(row?.body,S.cleanChatBinding(row?.body?.chat_binding));
    if(stated&&stated.tool_use_id===launch.id)statements.push({...stated,end:S.researchEnd(stated.status),t_ms:row.t_ms});
  }
  return {launch,settle,settle_t_ms:nativeRecords(envelopes).firstSeen.get(settle.event_id),statements};
}
// The research facts a deep-research-simple capture rests on: the bound page stated the research the launcher call started running first,
// and then its end, its report (a completed word), in a post at or after the one that carried the turn's settle. A research no statement
// states cannot be read, and a capture of it proves nothing of the research's hold.
function assertResearchFamily(timeline,scenario,envelopes){
  const fail=reason=>{throw new Error(`native ${scenario} research facts: ${reason}`);};
  const {launch,settle_t_ms,statements}=capturedResearch(timeline,envelopes,fail);
  if(!statements.length)fail(`the bound page stated no status of the research the launcher call ${launch.id} started (research_status, Chat Watch 0.9.66)`);
  if(new Set(statements.map(s=>s.task_id)).size!==1)fail('the statements of the launcher call name more than one research task');
  if(statements[0].end!=='running')fail(`the research's first stated status is ${statements[0].status}: the capture never read it running`);
  const end=statements.find(s=>s.end!=='running');
  if(!end)fail('the research\'s statements state no end: its report was never read');
  if(end.end!=='completed')fail(`the research ended ${end.status}, not at its report (a completed word)`);
  if(!(end.t_ms>=settle_t_ms))fail('the research\'s report was stated before the turn\'s own settle was read');
}
// The streamed-monitoring facts (R11): the page's own get_task_output requests for the captured Monitor task and the
// worker's answers, joined by request_id (the projected code_task_output frames: the task each request names, the byte
// count and truncation flag of each answer), while the task ran. At least two answers, and the native output grew
// between them (a strictly larger total_bytes): the output streamed, natively attributable to the task, not one
// snapshot. With the panel closed the history holds no answer, and the family is not exercised.
function assertMonitorStream(after,monitor,ended,fail){
  const seq=event=>Number(event.sequence_num),frameOf=event=>event.payload?.code_task_output;
  const requests=new Map(after.filter(e=>e.source==='client'&&e.payload?.type==='control_request'&&e.payload.request?.subtype==='get_task_output'
    &&frameOf(e)?.role==='request'&&frameOf(e).task_id===monitor.task_id).map(e=>[e.payload.request_id,e]));
  const answers=after.filter(e=>e.source==='worker'&&e.payload?.type==='control_response'&&e.payload.response?.subtype==='success'
    &&frameOf(e)?.role==='response'&&frameOf(e).kind==='get_task_output'&&frameOf(e).task_id===monitor.task_id
    &&requests.has(e.payload.response.request_id)&&seq(requests.get(e.payload.response.request_id))<seq(e)&&seq(e)<ended);
  if(!answers.length)fail(`no get_task_output answer joined to the Monitor task ${monitor.task_id} while it ran (the page's Background tasks panel never requested its output: it was not open on the running task)`);
  const bytes=answers.map(e=>frameOf(e).total_bytes);
  if(bytes.some((b,i)=>i&&b<bytes[i-1]))fail(`the Monitor's native output shrank between the page's requests (total_bytes ${bytes.join(', ')})`);
  if(answers.length<2||new Set(bytes).size<2)fail(`the page's requests saw ${answers.length} answer(s) and no growth of the Monitor's output (total_bytes ${bytes.join(', ')}): keep the panel open on the running Monitor across at least two of its lines`);
}
function assertChildLifecycle(timeline,groundTruth){const proof=groundTruth?.children;if(!Array.isArray(proof)||proof.length!==1)throw new Error('independent native UI child lifecycle missing');const child=proof[0];if(!child?.id||child.parent_conversation_id!==groundTruth.conversation_id||!Number.isFinite(child.started_t_ms)||!Number.isFinite(child.done_t_ms)||child.done_t_ms<child.started_t_ms)throw new Error('independent native UI child identity invalid');const states=[];let query='';for(const row of timeline){for(const native of row.children){if(native.id!==child.id)continue;if(native.query)query=native.query;if(states.at(-1)!==native.state)states.push(native.state);}}const parentTurns=new Set(timeline.map(row=>row.native_turn_id).filter(Boolean));if(!parentTurns.has(query)||JSON.stringify(states)!==JSON.stringify(['working','done']))throw new Error('native child lifecycle identity mismatch');}
function assertLifecycle(timeline,scenario,groundTruth,envelopes){const surface=captureSurface(envelopes),required=requiredSignals(scenario,surface);if(!required)throw new Error(`unsupported declared Claude web scenario: ${scenario}`);
  const family=familySpec(scenario,surface);
  // A woken family names its first missing native fact beside a served sequence that does not even reduce (a working row that is
  // no resume: the store took a record of another SDK, or of a lane it does not hold as a background one, for the turn's own work).
  let actual;
  try{actual=signalsFromTimeline(timeline,scenario,{envelopes}).map(x=>x.type);}
  catch(error){if(!family?.woken&&!family?.monitor)throw error;let problem='';try{assertBackgroundFamily(timeline,scenario,envelopes);}catch(e){problem=e.message;}
    throw new Error(`${error.message}${problem?`: ${problem}`:''}`);}
  // A canceled capture whose source carries native records (Code, Cowork; Design observes the page only)
  // names the native reason its first turn is or is not a cancel (nativeCancelProblem).
  const records=scenario==='canceled'?nativeRecords(envelopes).events:[];
  const cancelProblem=records.length?nativeCancelProblem(records,capturedQueryTurn(timeline)):'';
  // A background family names the first native background fact its records do not show, also beside a
  // sequence that did not reduce (a resume settle that never came reads as a missing final done).
  let backgroundProblem='';
  if(family?.background||family?.wake||family?.woken||family?.monitor){try{assertBackgroundFamily(timeline,scenario,envelopes);}catch(error){backgroundProblem=error.message;}}
  if(!signalsMatchFamily(scenario,surface,actual)){const legacy=scenario==='happy-path-again'?' (done→working→done required)':family?.handbacks==='one-or-more'?' (its last done→working→done once or more)':'';throw new Error(`native envelopes do not prove ${scenario} sequence ${required.join('→')}${legacy} (reduced ${actual.join('→')||'nothing'})${cancelProblem?`: ${cancelProblem}`:''}${backgroundProblem?`: ${backgroundProblem}`:''}`);}
  if(cancelProblem)throw new Error(`native canceled turn is not a native cancel: ${cancelProblem}`);
  if(scenario==='basic-sub-agent')assertChildLifecycle(timeline,groundTruth);if(family?.children)assertFamilyChildren(timeline,groundTruth,family,envelopes);
  if(family?.writing)assertWritingBlock(timeline,scenario,envelopes);if(family?.design)assertDesignArtifact(timeline,scenario,envelopes);
  if(family?.research)assertResearchFamily(timeline,scenario,envelopes);
  if(backgroundProblem)throw new Error(backgroundProblem);return true;}
// Every native event a capture saw, once (Code bodies restate the whole history; Cowork bodies are
// incremental stream batches), in native order, with the envelope clock that first carried each.
function nativeRecords(envelopes){const byId=new Map(),firstSeen=new Map();
  for(const row of Array.isArray(envelopes)?envelopes:[])for(const event of row?.body?.events||[]){
    if(!event?.event_id)continue;byId.set(event.event_id,event);if(!firstSeen.has(event.event_id))firstSeen.set(event.event_id,row.t_ms);}
  return {events:[...byId.values()].sort((a,b)=>Number(a.sequence_num)-Number(b.sequence_num)),firstSeen};}
const isNativeQuery=event=>event?.source==='client'&&event.payload?.type==='user'&&event.payload.shouldQuery!==false&&!!event.payload.uuid;
const isRootResult=event=>event?.source==='worker'&&event.payload?.type==='result'&&!event.payload.parent_tool_use_id;
// ---- The native cancel rule: a check on native truth, never a timing heuristic ----------------
// A turn ended natively cancelled when the client's interrupt for it was acknowledged by the worker before
// the reply's final assistant event, and the turn's root result then reports the abort: error_during_execution
// (aborted_streaming / aborted_tools) or a cancelled terminal reason -- the product's own rule
// (extensions/chat-watch/cowork-watch-signals.js rootTerminalState, applied by both stores). The structural
// projection keeps no stop_reason on assistant events, so the result states which side of the reply's final
// assistant event the Stop landed on: a reply that completed before the interrupt ends success/completed
// however long the page went on animating it (the cloud worker emits whole assistant events; the page's
// "streaming" catches up afterwards), and no wait before the Stop changes that. Returns '' or the reason.
const CANCEL_TERMINAL_REASONS=new Set(['cancelled','canceled','aborted','interrupted','stopped']);
function nativeCancelProblem(events,query){
  const ordered=Array.isArray(events)?events:[];const seq=event=>Number(event.sequence_num);
  const start=ordered.findIndex(event=>isNativeQuery(event)&&event.payload.uuid===query);
  if(!query||start<0)return 'the canceled turn is not in the native history';
  const next=ordered.findIndex((event,i)=>i>start&&isNativeQuery(event));
  const turn=ordered.slice(start,next<0?undefined:next),result=turn.find(isRootResult),r=result?.payload||{};
  const interrupt=turn.find(event=>event.source==='client'&&event.payload?.type==='control_request'&&event.payload.request?.subtype==='interrupt');
  if(!interrupt)return `no Stop reached the native session (no client interrupt in the turn${result?`, which ended ${r.subtype}/${r.terminal_reason}`:''})`;
  const ack=turn.find(event=>event.source==='worker'&&event.payload?.type==='control_response'&&event.payload.response?.subtype==='success'
    &&event.payload.response.request_id===interrupt.payload.request_id);
  if(!ack)return `the interrupt (seq ${interrupt.sequence_num}) was never acknowledged by the worker`;
  if(!result)return 'the interrupted turn has no root result';
  if(seq(ack)>seq(result))return `the interrupt was acknowledged (seq ${ack.sequence_num}) after the turn's root result (seq ${result.sequence_num})`;
  if(CANCEL_TERMINAL_REASONS.has(r.terminal_reason)||(r.subtype==='error_during_execution'&&r.is_error===true))return '';
  const reply=turn.filter(event=>event.source==='worker'&&event.payload?.type==='assistant'&&!event.payload.parent_tool_use_id&&seq(event)<seq(result)).at(-1);
  return reply&&seq(reply)<seq(interrupt)
    ?`the Stop landed after the reply's final assistant event (seq ${reply.sequence_num} before the interrupt at seq ${interrupt.sequence_num}): the reply completed natively (${r.subtype}/${r.terminal_reason})`
    :`the interrupted turn ended ${r.subtype}/${r.terminal_reason}, not error_during_execution`;
}
// Family children: exactly `children` native lanes of the captured turns, each running -> done (running is
// working, or blocked while the child's own gate is held -- a child that asks at once is first seen blocked), matching one independent running-task interval each in
// launch order; ordered families finish each lane before the next starts, natively and on the page.
// An existing session retains its earlier turns' settled child lanes (live 2026-11-04 R7a: two done lanes
// of earlier queries beside the turn's own two); they are not this capture's children. A lane of another
// turn that moves during the capture is foreign activity, refused.
function assertFamilyChildren(timeline,groundTruth,family,envelopes){
  const proof=groundTruth?.children;
  if(!Array.isArray(proof)||proof.length!==family.children)throw new Error('independent native UI child lifecycle missing');
  for(const child of proof)if(!child?.id||child.parent_conversation_id!==groundTruth.conversation_id||!Number.isFinite(child.started_t_ms)||!Number.isFinite(child.done_t_ms)||child.done_t_ms<child.started_t_ms)throw new Error('independent native UI child identity invalid');
  const turns=new Set(timeline.map(row=>row.native_turn_id).filter(Boolean)),lanes=capturedChildLanes(timeline);
  const ids=[...lanes.keys()];
  if(ids.length!==family.children||ids.some((id,i)=>id!==proof[i].id))throw new Error('native child lanes do not match the independent children');
  // A lane works (or waits on its own gate), then is done; a family that takes one or more hand-backs (R8) works and hands back once
  // per generation, so its lane may work again after a done, each stretch ending done.
  const segments=s=>s.join(',').split('done').slice(0,-1).map(part=>part.split(',').filter(Boolean));
  for(const lane of lanes.values()){
    const s=lane.states,repeat=family.handbacks==='one-or-more';
    if(!turns.has(lane.query)||s.at(-1)!=='done'||s.length<2||(repeat
      ?segments(s).some(part=>!part.length||part.some(x=>!['working','blocked'].includes(x)))
      :s.slice(0,-1).some(x=>!['working','blocked'].includes(x))))throw new Error('native child lifecycle identity mismatch');
  }
  if(family.ordered)for(let i=1;i<ids.length;i++){
    if(!(lanes.get(ids[i-1]).done>=0&&lanes.get(ids[i-1]).done<=lanes.get(ids[i]).first)||proof[i-1].done_t_ms>proof[i].started_t_ms)throw new Error('native children are not ordered');
  }
  if(family.childGate){
    const gate=timeline.find(row=>row.state==='needs_input')?.gates?.[0];
    const owner=gate&&nativeToolOwner(envelopes,gate.tool_use_id);
    if(!gate||owner!==ids[0])throw new Error('native gate is not owned by the child lane');
  }
}
// The native child lanes of the captured turns, in first-seen (launch) order: id -> {states, query, first,
// done}. A lane of another turn is left out only when the capture's first row already holds it and it never
// changes; one that appears or moves during the capture is refused.
function capturedChildLanes(timeline){
  const turns=new Set(timeline.map(row=>row.native_turn_id).filter(Boolean)),lanes=new Map();
  for(const [index,row] of timeline.entries())for(const native of row.children||[]){
    const lane=lanes.get(native.id)||{states:[],query:'',first:index,done:-1};
    if(native.query)lane.query=native.query;
    if(lane.states.at(-1)!==native.state)lane.states.push(native.state);
    if(native.state==='done'&&lane.done<0)lane.done=index;
    lanes.set(native.id,lane);
  }
  for(const [id,lane] of lanes)if(!turns.has(lane.query)){
    if(lane.states.length>1||lane.first>0)throw new Error('a native child lane of another turn changed during the capture');
    lanes.delete(id);
  }
  return lanes;
}
// The lane that issued a native tool_use: the assistant event carrying it names its parent tool use.
function nativeToolOwner(envelopes,toolUseId){
  if(!toolUseId)return null;
  for(const row of envelopes||[])for(const event of row?.body?.events||[]){
    const p=event?.payload;
    if(event?.source!=='worker'||p?.type!=='assistant')continue;
    if((Array.isArray(p.message?.content)?p.message.content:[]).some(block=>block?.type==='tool_use'&&block.id===toolUseId))return p.parent_tool_use_id||null;
  }
  return null;
}
// ---- One tolerance rule for every operator mark against native truth -------------------------
//
// A ground-truth signal is an operator's mark on the page clock: an ACTION the operator took (the send,
// the answering click) or a DISPLAY the page showed (the gate card, the settled reply, Stop cleared). Each
// one is about one native record, and that record is placed by its OWN clock -- the native `created_at`,
// put on the envelope clock through the envelope's server_timestamp -- never by when the observer posted
// it (a hidden tab's observer lags by up to a minute) and never by a per-scenario window. One tolerance
// covers the two clock domains (the page and Orchestra clock against the native server clock) and an
// action's request latency, in the direction causality permits:
//   action  -> the native record it causes   |native - mark| <= NATIVE_CLOCK_TOLERANCE_MS
//   display -> the native record it shows    mark >= native - NATIVE_CLOCK_TOLERANCE_MS
// How long after its record the page displayed something is operational, not identity (replay grades
// Orchestra's own signal against the mark with the surface's done bound). Measured on every retained
// capture (2026-11-03, Code and Cowork): an action's record follows it by -0.04..+2.9 s; a display
// follows its record by +0.02..+12.6 s (the Code reply row's render tail). The value is the interval the
// gate check already used; Kaj's 2026-09-23 ruling moved the done bound alone, and this is not that bound.
// Where the source states no clock of its own (Design observations, an envelope without a server clock,
// a gate cleared without a native answer) a gate mark is compared with the observer's signal instead,
// symmetric, at the same tolerance.
const NATIVE_CLOCK_TOLERANCE_MS=10000;
// A background family's resume and wake marks (done_to_working, and a wake's prompt) are DISPLAYS: the page
// turned busy with no operator action, after the native record that made it (signalsFromTimeline tags them
// `autonomous`; independentGroundTruth passes the kind).
const MARK_KIND=Object.freeze({prompt:'action',done_to_working:'action',continue:'action',needs_input:'display',cancel:'display',done:'display'});
function nativeClockProblem(type,markMs,nativeMs,kindOverride){
  const kind=kindOverride||MARK_KIND[type];if(!kind||!Number.isFinite(markMs)||!Number.isFinite(nativeMs))return '';
  const delta=markMs-nativeMs;
  if(kind==='action'?Math.abs(delta)<=NATIVE_CLOCK_TOLERANCE_MS:delta>=-NATIVE_CLOCK_TOLERANCE_MS)return '';
  return `${type} mark ${delta>=0?'+':''}${delta} ms from its native record (an ${kind} ${kind==='action'?'lies within':'is no earlier than'} ${NATIVE_CLOCK_TOLERANCE_MS} ms of it)`;
}
// The native record each native signal is about, on the envelope clock: a turn's query (prompt,
// done_to_working), the root result that settled it -- the latest one after its query that the source
// had shown when the signal was observed, which is also the resumed reply's result when a background task
// held the turn open (done, cancel) -- a gate's can_use_tool request (needs_input) and the client's answer
// to it (continue). `signals` come from signalsFromTimeline(...,{identities:true}). Null where the source
// states no clock.
// The background families add three records (design R8/R10): a same-turn resume (done_to_working tagged
// autonomous 'resume') is about the first root assistant after its agent's terminal; a notification turn's
// prompt/done_to_working is about the client queued_notification whose id is that turn; and a done on a
// notification turn is about the latest root result after that queued_notification the source had shown.
function nativeSignalClocks(envelopes,signals){
  const rows=Array.isArray(envelopes)?envelopes:[];
  const anchor=rows.find(row=>Number.isFinite(row?.t_ms)&&Number.isFinite(Date.parse(row?.server_timestamp||'')));
  if(!anchor)return (signals||[]).map(()=>null);
  const origin=Date.parse(anchor.server_timestamp)-anchor.t_ms,{events,firstSeen}=nativeRecords(rows);
  const at=event=>{const t=Date.parse(event?.created_at||'');return event&&Number.isFinite(t)?{t_ms:t-origin,record:`${event.source} ${event.payload?.type} seq ${event.sequence_num}`}:null;};
  const p=event=>event.payload||{},query=turn=>events.find(event=>isNativeQuery(event)&&p(event).uuid===turn);
  const queued=turn=>turn?events.find(event=>event.source==='client'&&p(event).type==='queued_notification'&&event.event_id===turn):undefined;
  return (signals||[]).map(signal=>{
    // A Cowork resume is about its woken turn's own opening record (the root init the store opened it at).
    if(signal.type==='done_to_working'&&signal.autonomous==='resume'&&signal.resume_opened_sequence!=null)
      return at(events.find(event=>String(event.sequence_num)===String(signal.resume_opened_sequence)));
    if(signal.type==='done_to_working'&&signal.autonomous==='resume')return at(events.find(event=>event.source==='worker'&&p(event).type==='assistant'
      &&!p(event).parent_tool_use_id&&Number(event.sequence_num)>Number(signal.resume_terminal_sequence)));
    if(signal.type==='prompt'||signal.type==='done_to_working')return at(query(signal.native_turn_id)||queued(signal.native_turn_id));
    if(signal.type==='needs_input')return at(events.find(event=>event.source==='worker'&&p(event).type==='control_request'&&p(event).request_id===signal.request_id));
    if(signal.type==='continue')return at(events.find(event=>event.source==='client'&&p(event).type==='control_response'&&p(event).response?.request_id===signal.request_id));
    if(signal.type==='done'||signal.type==='cancel'){const asked=query(signal.native_turn_id)||queued(signal.native_turn_id);
      return asked?at(events.filter(event=>isRootResult(event)&&Number(event.sequence_num)>Number(asked.sequence_num)&&firstSeen.get(event.event_id)<=signal.t_ms).at(-1)):null;}
    return null;
  });
}
function independentGroundTruth(receipt,scenario,conversationId,model,nativeSignals,nativeClocks=[],surface=''){if(!receipt||receipt.source!=='independent_native_ui'||receipt.conversation_id!==conversationId||receipt.model!==model)throw new Error('independent native UI ground truth identity/model mismatch');const raw=Array.isArray(receipt.signals)?receipt.signals:[];if(raw.some(signal=>signal&&Object.prototype.hasOwnProperty.call(signal,'request_id')))throw new Error('independent native UI ground truth cannot assert a native request id');const shaped=FAMILY_SPECS[scenario]?.questions,signals=raw.map(signal=>({type:signal?.type,t_ms:signal?.t_ms,...(['needs_input','continue'].includes(signal?.type)?{gate:signal.gate,gate_ordinal:signal.gate_ordinal,gate_action:signal.gate_action}:{}),...(shaped&&signal?.type==='needs_input'?{questions:signal.questions}:{})})),required=familySignals(scenario,surface,signals.map(x=>x.type));if(shaped&&signals.some(x=>x.type==='needs_input'&&!(Number.isSafeInteger(x.questions)&&x.questions>=shaped)))throw new Error('independent native UI structured question shape missing');if(!required||JSON.stringify(signals.map(x=>x.type))!==JSON.stringify(required)||signals.some(x=>!Number.isFinite(x.t_ms)))throw new Error('independent native UI ground truth lifecycle incomplete');let ordinal=0,observedAt=0;for(let i=0;i<signals.length;i++){const expected=nativeSignals[i],signal=signals[i];if(!expected||signal.type!==expected.type)throw new Error('independent/native signal sequence mismatch');const gate=['needs_input','continue'].includes(expected.type);if(gate){if(expected.type==='needs_input'){ordinal+=1;observedAt=signal.t_ms;}if(signal.gate!==expected.gate||signal.gate_ordinal!==ordinal||signal.gate_action!==(expected.type==='needs_input'?'observed':'answered')||(expected.type==='continue'&&signal.t_ms<observedAt))throw new Error('independent/native gate identity mismatch');}
  // One tolerance rule (above): on the native record's own clock where the source states one, else a
  // gate on the observer's signal, symmetric.
  const native=nativeClocks[i];
  const problem=native?nativeClockProblem(signal.type,signal.t_ms,native.t_ms,expected.autonomous?'display':undefined)
    :gate&&Math.abs(signal.t_ms-expected.t_ms)>NATIVE_CLOCK_TOLERANCE_MS?`${signal.type} mark ${signal.t_ms-expected.t_ms} ms from the observed gate (the source states no native clock for it)`:'';
  if(problem)throw new Error(`independent/native clock mismatch: ${problem}`);}return signals;}
// The done bound a NEW recording is stamped with comes from the SURFACE (SURFACES[x].signalBoundMs
// in lib/claude_web_surface.js, Code 15 000 / Cowork 10 000 / Design 10 000 by Kaj's 2026-09-23
// ruling), never from a constant here: one table owns the bar, and a surface whose page render lag
// is remeasured moves in one place. replayClaudeWebRecording below keeps reading each recording's
// OWN `expected.max_signal_latency_ms`, so banked slots are graded at the bar they were built with.
// Merged transport (2026-11-04): a Cowork capture of a /chat/<uuid> page bound to its workspace session. Every
// envelope must carry the extension's binding (cowork-watch-signals.js cleanChatBinding) naming that chat and the
// captured session; the recording's watch then names the chat. null for any other page; refuses a disagreement.
function coworkChatBinding(surface,url,envelopes,conversationId){
  const {pageChatId,cleanChatBinding}=require('../extensions/chat-watch/cowork-watch-signals');
  const chat=pageChatId(canonicalPageUrl(url));
  if(!chat)return null;
  if(surface!=='cowork')throw new Error('only a Cowork capture may be taken from a /chat page');
  const rows=Array.isArray(envelopes)?envelopes:[];
  const bindings=rows.map(e=>cleanChatBinding(e?.body?.chat_binding));
  if(!rows.length||bindings.some(b=>!b||b.chat_id!==chat||b.session_id!==conversationId))throw new Error('every envelope of a /chat page capture must carry its binding to this chat and session');
  return bindings[0];
}
// The served state of a Code capture under the current hold policy (HOLD_V2, lib/browser_code_hold_policy.js),
// graded against the transitions the capture's own native records expect under that policy (lib/browser_code_hold_grade.js).
// The page's ground truth is graded on the page-equivalent reduction (LEGACY_HOLD_POLICY: the Code page shows its own busy
// state while a root background task runs and the parent's early reply while a background agent runs); only the served
// transitions follow the policy. A recording stamped served_hold_policy is graded both ways; an unstamped one as before.
// A browser Cowork capture (a bound /chat page, a /cowork page) is graded the same way, with the expected transitions built from its
// page-equivalent timeline: its own reduction already serves the session's woken turns, so hold-v2 only holds its dones
// (lib/browser_code_hold_grade.js expectedFromPage).
function servedHoldGrade(surface,envelopes,conversationId,options){
  const grade=require('./browser_code_hold_grade');
  if(surface==='cowork'){const served=reduceNative(surface,envelopes,conversationId,{...options,coworkHoldPolicy:HOLD_V2});
    const page=reduceNative(surface,envelopes,conversationId,{...options,coworkHoldPolicy:LEGACY_HOLD_POLICY});
    return {served,grade:grade.gradeHoldFromPage({pageTimeline:page,envelopes,rows:served})};}
  const served=reduceNative(surface,envelopes,conversationId,{...options,codeHoldPolicy:HOLD_V2});
  return {served,grade:grade.gradeHoldTransitions({envelopes,rows:served})};}
// `servedHoldPolicy` (Code and Cowork only): the policy the capture's live serving store served, which the recording is stamped
// with. Only a new live capture of these routes states it (the capture session and the run assembly: LIVE_HOLD_POLICY, hold-v2);
// a build that states none (or legacy) is unstamped and replays, and is graded, under the legacy policy. A stamp is never added
// because a build ran: hold-v2 is graded at build time against the native records, and a route that serves no policy takes none.
function buildClaudeWebRecording({surface,scenario,conversationId,url,modelProof,envelopes,groundTruth,baselineHistoryLength,baselineEnvelopeIndex,recordedAt=new Date().toISOString(),servedHoldPolicy}){const spec=surfaceSpec(surface);if(!spec)throw new Error('unknown surface');if(!capturedScenarios(spec).includes(scenario))throw new Error(`${surface}/${scenario} is not declared`);const model=assertNativeClaudeModel(modelProof?.model,modelProof?.source||'native');if(modelProof?.conversation_id!==conversationId)throw new Error('model proof conversation mismatch');const pageUrl=canonicalPageUrl(url);if(!pageUrl)throw new Error('Claude web recording requires an exact claude.ai page URL');const chatBinding=coworkChatBinding(surface,pageUrl,envelopes,conversationId);const timeline=reduceNative(surface,envelopes,conversationId,{baselineHistoryLength,baselineEnvelopeIndex,promptActionMs:groundTruth?.signals?.[0]?.t_ms,...familyReduceOptions(scenario)}),nativeSignals=signalsFromTimeline(timeline,scenario,{identities:true,envelopes});assertLifecycle(timeline,scenario,groundTruth,envelopes);const independent=independentGroundTruth(groundTruth,scenario,conversationId,model,nativeSignals,nativeSignalClocks(envelopes,nativeSignals),surface);if(servedHoldPolicy!==undefined&&servedHoldPolicy!==null&&(!['code','cowork'].includes(surface)||!HOLD_POLICIES.includes(servedHoldPolicy)))throw new Error(`no ${JSON.stringify(servedHoldPolicy)} served hold policy on a ${surface} recording`);const holdPolicy=servedHoldPolicy===HOLD_V2?HOLD_V2:undefined;if(holdPolicy){const {grade}=servedHoldGrade(surface,envelopes,conversationId,{baselineHistoryLength,baselineEnvelopeIndex,promptActionMs:groundTruth?.signals?.[0]?.t_ms,...familyReduceOptions(scenario)});if(grade.status!=='pass')throw new Error(`served hold policy ${holdPolicy}: ${grade.failures[0]}`);}const user=independent.map((signal,index)=>['needs_input','continue'].includes(signal.type)?{...signal,request_id:nativeSignals[index].request_id}:{...signal}),childGroundTruth=scenario==='basic-sub-agent'||familySpec(scenario,surface)?.children?groundTruth.children.map(child=>({...child})):undefined;return {version:1,provider:'claude',bank_provider:spec.bank,source:'local-browser',scenario,recorded_at:recordedAt,model,model_identity:{model,source:modelProof.source,native:true},watch_link:{kind:'browser_chat',provider:'claude',surface,source:'local-browser',conversation_id:conversationId,url:pageUrl,...(chatBinding?{chat_conversation_id:chatBinding.chat_id}:{}),linked_at:recordedAt},claude_web_events:envelopes,...(baselineHistoryLength!==undefined?{baseline_history_length:baselineHistoryLength,baseline_envelope_index:baselineEnvelopeIndex??0}:{}),...(childGroundTruth?{child_ground_truth:childGroundTruth}:{}),user_signals:user,ground_truth:independent,expected:{clears:true,outcome:'done',max_signal_latency_ms:spec.signalBoundMs,signal_fail_ms:spec.signalBoundMs,...(scenario==='canceled'?{cancel_follow_up:true}: {})},capture_contract:1,...(holdPolicy?{served_hold_policy:holdPolicy}:{})};}
// Replay grades a recording by the bound IT declares. The `||10000` below is the pre-2026-09-23
// default for a file that declares none; it is not the Code bar and must not be raised to follow
// the surface table, or every banked 10 000 ms slot would silently start grading at a looser bar.
function replayClaudeWebRecording(rec){try{const surface=rec.watch_link?.surface,conversationId=rec.watch_link?.conversation_id;assertNativeClaudeModel(rec.model_identity?.model,rec.model_identity?.source);const reduceOptions={baselineHistoryLength:rec.baseline_history_length,baselineEnvelopeIndex:rec.baseline_envelope_index,promptActionMs:rec.user_signals?.[0]?.t_ms,...familyReduceOptions(rec.scenario)};const holdPolicy=['code','cowork'].includes(surface)?rec.served_hold_policy??LEGACY_HOLD_POLICY:undefined;if(holdPolicy!==undefined&&!HOLD_POLICIES.includes(holdPolicy))throw new Error(`unknown served hold policy ${JSON.stringify(holdPolicy)}`);if(!['code','cowork'].includes(surface)&&Object.hasOwn(rec,'served_hold_policy'))throw new Error('a served hold policy stamp on a recording of a route that serves none');const timeline=reduceNative(surface,rec.claude_web_events,conversationId,reduceOptions),actual=signalsFromTimeline(timeline,rec.scenario,{envelopes:rec.claude_web_events});assertLifecycle(timeline,rec.scenario,{conversation_id:conversationId,children:rec.child_ground_truth},rec.claude_web_events);const expected=rec.user_signals||[],max=Number(rec.expected?.max_signal_latency_ms)||10000,failures=[];if(expected.length!==actual.length)failures.push(`lifecycle signal count ${actual.length} != ${expected.length}`);const deltas=[];for(let i=0;i<Math.min(expected.length,actual.length);i++){if(expected[i].type!==actual[i].type)failures.push(`signal ${i} type ${actual[i].type} != ${expected[i].type}`);if(['needs_input','continue'].includes(actual[i].type)&&(expected[i].gate!==actual[i].gate||expected[i].request_id!==actual[i].request_id))failures.push(`${actual[i].type} gate identity mismatch`);const delta=actual[i].t_ms-expected[i].t_ms;deltas.push({type:expected[i].type,user_t_ms:expected[i].t_ms,orchestra_t_ms:actual[i].t_ms,delta_ms:delta,status:Math.abs(delta)<=max?'ok':'fail'});if(Math.abs(delta)>max)failures.push(`${expected[i].type} delta ${delta} exceeds ${max}`);}const held=holdPolicy===HOLD_V2?servedHoldGrade(surface,rec.claude_web_events,conversationId,reduceOptions):null;if(held)failures.push(...held.grade.failures.map(f=>`served hold policy ${holdPolicy}: ${f}`));return {provider:rec.provider,scenario:rec.scenario,mode:'both',cleared:actual.at(-1)?.type==='done',outcome:actual.at(-1)?.type==='done'?'done':null,false_clear:failures.length?null:false,pass:failures.length===0,failures,timeline,user_signals:expected,orchestra_signals:actual,signal_deltas:deltas,...(held?{hold_policy:holdPolicy,served_timeline:held.served,hold_grade:held.grade}:{})};}catch(error){return {provider:rec?.provider,scenario:rec?.scenario,mode:'both',cleared:false,outcome:null,false_clear:null,pass:false,failures:[error.message]};}}
// ---------------------------------------------------------------------------
// What a SANITIZED Claude web recording can still prove about its own evidence.
//
// The coverage front door grades a bank slot from the sanitized artifact alone
// (lib/scenario_coverage.js recordingEvidenceFacts), so every claim it makes has to be
// re-derivable from that file. These two predicates live HERE, beside the builder that WRITES the
// shapes, for the reason gauntletCompositeEvidenceUsable is imported by the grader rather than
// restated inside it: two hand-kept copies would let a recording satisfy the build-time contract
// and still be refused by the grader, or -- worse -- the reverse.
//
// They register a shape; they lower nothing. A file that is not a Claude web recording reads
// claude_web:false and the caller keeps its own rule unchanged.

// Are these the production ingest bodies the server committed, or merely an array of objects?
// A capture's envelopes are exactly filterBody()'s output (lib/claude_web_capture_log.js), one per
// POST the chat-watch worker made to /api/browser-chats/{cowork-events,code-events,
// design-observations} (server.js): provider-stamped, a canonical claude.ai page URL, the
// surface's own payload key, and -- for cowork and code -- the bound conversation id that
// filterBody refuses to commit a body without. Requiring EVERY envelope to carry that shape is
// what makes "raw production evidence" a statement about the captured channel instead of a
// statement about an array's length.
function claudeWebProductionEnvelopes(rec) {
  const surface = String(rec?.watch_link?.surface || '');
  if (!surfaceSpec(surface)) return false;
  const conversationId = String(rec?.watch_link?.conversation_id || '');
  const rows = Array.isArray(rec?.claude_web_events) ? rec.claude_web_events : [];
  if (!conversationId || !rows.length) return false;
  return rows.every((row) => {
    if (!row || !Number.isFinite(row.t_ms)) return false;
    const body = row.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
    if (body.provider !== 'claude' || !canonicalPageUrl(body.url)) return false;
    if (surface === 'design') {
      // Design has no top-level `session_id` to bind, so this branch used to accept any non-empty
      // observation array -- a body whose observations all described ANOTHER chat, or carried no
      // conversation id at all, still counted as raw production evidence for this slot. The bound
      // identity is `design:<project>:<chat>`, so check it the same way the other two surfaces are
      // checked: the route and the body must name the bound project, and EVERY observation must
      // name the bound conversation. filterBody already drops non-matching observations on the way
      // in, so a live capture cannot produce a body that fails this; a hand-edited or
      // mis-assembled artifact can, which is exactly what the grader has to catch.
      const identity = parseDesignIdentity(conversationId);
      if (!identity) return false;
      if (String(body.project_id || '').toLowerCase() !== identity.project_id) return false;
      if (designProjectFromUrl(body.url) !== identity.project_id) return false;
      return Array.isArray(body.observations) && body.observations.length > 0
        && body.observations.every((observation) => observation && typeof observation === 'object'
          && String(observation.conversation_id || '').toLowerCase() === identity.conversation_id
          && String(observation.project_id || '').toLowerCase() === identity.project_id);
    }
    return body.session_id === conversationId && Array.isArray(body.events);
  });
}

// Is this recording's `ground_truth` the INDEPENDENT native-UI timeline, as opposed to a copy of
// what Orchestra itself computed? Four facts the sanitized file still carries answer that, and all
// four are required:
//   1. it is a Claude web recording for a DECLARED surface/scenario pair (SURFACES above);
//   2. `model_identity.native === true`, with a named readback source and a real native model.
//      buildClaudeWebRecording stamps that only after independentGroundTruth() has accepted a
//      receipt whose `source` is literally 'independent_native_ui' for the same conversation and
//      the same model, so the stamp is that refusal's durable mark on the artifact;
//   3. the ground truth is a COMPLETE lifecycle for the declared scenario -- the exact
//      REQUIRED_SIGNALS type sequence, a finite t_ms on every entry, and gate entries carrying
//      their gate, their 1-based ordinal and their observed/answered action, the same rules
//      independentGroundTruth() applied to the receipt;
//   4. no ground-truth entry carries a `request_id`. That is the discriminator, not a formality:
//      independentGroundTruth() REFUSES a receipt asserting a native request id, because a person
//      watching the page cannot know one -- while the production-bound `user_signals` copy is
//      handed exactly those ids off the native timeline. A ground truth carrying them was not
//      observed independently of the channel it is supposed to judge.
// Anything short of all four reads false, and the grader then reports the slot unreproducible.
function claudeWebGroundTruthFacts(rec) {
  const nativeBrowser = require('./claude_browser_native_capture');
  if (nativeBrowser.nativeClaudeBrowserRoute(rec)) return { claude_web: true,
    independent_ground_truth: nativeBrowser.replayNativeClaudeBrowserCapture(rec).pass,
    observation_scope: 'native_mechanism_only' };
  // The discriminator is the recording's IDENTITY, never the presence of the envelope array. It
  // used to also require `Array.isArray(rec.claude_web_events)`, which made the strict path opt-out
  // by deletion: strip that one key and the recording fell through to the grader's lenient generic
  // rules, where `user_signals` counts as a production channel and a ground truth dressed with a
  // `state` field reads reproducible -- i.e. removing the only captured channel IMPROVED the
  // verdict. Keyed on identity, a Claude web recording with no envelopes stays on the strict path
  // and claudeWebProductionEnvelopes reports raw_production_evidence:false, which is the truth.
  //
  // `bank_provider === spec.bank` is the part that makes "identity" mean THIS capture shape rather
  // than "a Claude conversation in a browser". provider/kind/surface alone also describe the older
  // browser-Claude captures, which are a different channel entirely: signal-bank/browser-claude/
  // writing-block/native-cowork-artifact (2026-09-11) is provider claude, kind browser_chat,
  // surface cowork, and captures `browser_chat_events` -- it has no claude_web_events and never
  // will. Judging it by these rules regraded a landed, all-true slot to false on all three facts,
  // and nothing would have reported that. The bank provider is written by buildClaudeWebRecording
  // from the surface spec itself, so it names the shape exactly, and -- unlike the envelope array
  // -- deleting the envelopes does not touch it, so the escape route F3 closed stays closed.
  const spec = surfaceSpec(rec?.watch_link?.surface);
  const claudeWeb = !!spec && rec?.provider === 'claude' && rec?.watch_link?.kind === 'browser_chat'
    && rec?.bank_provider === spec.bank;
  if (!claudeWeb) return { claude_web: false, independent_ground_truth: false };
  const scenario = String(rec?.scenario || '');
  const groundTruth = Array.isArray(rec?.ground_truth) ? rec.ground_truth : [];
  const required = capturedScenarios(spec).includes(scenario)
    ? familySignals(scenario, rec.watch_link.surface, groundTruth.map(entry => entry?.type)) : null;
  let nativeModel = false;
  try {
    nativeModel = rec?.model_identity?.native === true
      && !!String(rec.model_identity.source || '').trim()
      && !!assertNativeClaudeModel(rec.model_identity.model, rec.model_identity.source);
  } catch { nativeModel = false; }
  let ordinal = 0;
  const lifecycle = !!required && groundTruth.length === required.length
    && groundTruth.every((entry, index) => {
      if (!entry || typeof entry !== 'object') return false;
      if (entry.type !== required[index] || !Number.isFinite(entry.t_ms)) return false;
      if (Object.prototype.hasOwnProperty.call(entry, 'request_id')) return false;
      if (!['needs_input', 'continue'].includes(entry.type)) return true;
      if (entry.type === 'needs_input') ordinal += 1;
      if (entry.type === 'needs_input' && FAMILY_SPECS[scenario]?.questions
        && !(Number.isSafeInteger(entry.questions) && entry.questions >= FAMILY_SPECS[scenario].questions)) return false;
      return !!String(entry.gate || '').trim() && entry.gate_ordinal === ordinal
        && entry.gate_action === (entry.type === 'needs_input' ? 'observed' : 'answered');
    });
  return { claude_web: true, independent_ground_truth: nativeModel && lifecycle };
}

module.exports={capturedResearch,assertResearchFamily,servedHoldGrade,coworkChatBinding,REQUIRED_SIGNALS,requiredSignals,signalsMatchFamily,familySignals,FAMILY_SPECS,COWORK_FAMILY_SPECS,familySpec,captureSurface,coworkResumeFacts,coworkResumes,coworkTaskFacts,capturedQueryTaskFacts,DOCS_CONNECTOR_WRITE,DESIGN_ARTIFACT_WRITE,DESIGN_FILE_WRITE,familyReduceOptions,backgroundTaskFacts,assertBackgroundFamily,wakeSettleRefusal,assertWritingBlock,assertDesignArtifact,capturedTimeline,capturedQueryTurn,gateKindFor,nativeToolOwner,capturedChildLanes,reduceNative,codeRecordClass,codeInertEnvelope,codeBookkeepingRequests,CODE_BOOKKEEPING_CONTROLS,CODE_BOOKKEEPING_WORKER_TYPES,signalsFromTimeline,assertLifecycle,nativeRecords,nativeCancelProblem,NATIVE_CLOCK_TOLERANCE_MS,nativeClockProblem,nativeSignalClocks,buildClaudeWebRecording,replayClaudeWebRecording,claudeWebProductionEnvelopes,claudeWebGroundTruthFacts};

const STRUCTURAL_KEYS=new Set(['provider','surface','source','type','event_type','subtype','terminal_reason','stop_reason','tool_name','name','behavior','kind','native_state']);
// `askTurnId` is a native TURN id -- the turn a Design question-record was asked on -- and the
// camelCase spelling is exactly what slipped past: the word-boundary branch needs separators, so
// `ask_turn_id` (the snake spelling `pending_gates` uses) matched all along while
// `questions[].askTurnId`, the one that actually rides inside `claude_web_events`, did not, and
// went into the artifact raw. It has no replay consequence -- nothing joins on it, unlike
// `receipt` below -- so this is a privacy fix, not a correctness one. Pseudonymizing it costs no
// join either: `identityToken` keys on the VALUE, never the key name, so an askTurnId that is the
// same raw string as a `native_turn_id` or `native_user_message_id` maps to the same token and
// stays equal after sanitizing, which is what a turn id has to do.
//
// `receipt` is the LAST anchored name and the least obviously an id: it is a Design action's
// projected question-receipt marker, and its value is the raw native `questionId` the receipt
// answers (extensions/chat-watch/design-watch-signals.js structuralAction). Every other copy of
// that same id -- `questions[].questionId`, `question_receipts[].questionId`, a gate's
// `request_id`/`question_id`, `user_signals[].request_id` -- is pseudonymized by the rules above,
// so leaving this one out both LEAKED the verbatim native id into the banked artifact and broke
// the join the replay needs, because the reducer matches `action.receipt` against the
// pseudonymized gate. promoteRecording re-replays the sanitized file, so a Design question slot
// could not be banked at all. The name is safe to anchor whole: after filterBody a claude_web
// envelope carries only the code/cowork/design structural shapes, and `receipt` appears in none of
// them except on a Design action.
const ID_KEYS=/(?:^|_)(?:ids?|uuids?|session|conversation|project|chat|turn|request|question|tool_use|message|epoch)(?:$|_)|^(?:chatId|projectId|conversationId|sessionId|turnId|requestId|questionId|messageId|toolUseId|toolCallId|askTurnId|receipt)$/i;
const uuidToken=value=>{const h=crypto.createHash('sha256').update(String(value)).digest('hex');return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20,32)}`};
// The owned Chrome tab id is the one NUMERIC native identity a claude_web envelope carries, and
// walk()'s `typeof value !== 'string'` bail-out meant no key rule could ever reach it: every
// sanitized envelope kept the real tab id (observed 2026-09-22 in the first bank-eligible Cowork
// dry run, 20363695 in all 11 envelopes). It cannot simply be dropped or blanked, because replay
// re-ingests these bodies and both stores key their tabs by this exact positive integer
// (lib/browser_code.js `!Number.isInteger(body.tab_id) || body.tab_id <= 0`, lib/browser_design.js
// the same). So map it to a stable pseudonymous positive integer, derived from this recording's
// own pseudonym so one native tab keeps one replacement across every envelope.
//
// That derivation MUST be salted. A Chrome tab id is a small integer, so an unsalted hash of it is
// a ~2^31 keyspace that falls to a laptop: the reviewer recovered the real tab id from the token in
// well under a minute, and, being global, one recovered pair would read every recording ever
// banked. Every other id this file touches is high-entropy (UUIDs, `cse_` suffixes) and does not
// have that problem. The salt is the envelope's own RAW conversation id -- which the holder of a
// sanitized recording does NOT have, since it is pseudonymized in the output -- so the token is
// unguessable, differs between recordings for the same tab id, and is still deterministic: the
// same input recording always sanitizes to the same number, which a random salt would have cost.
function numericIdentityToken(value,salt,pseudo){
  const digest=crypto.createHash('sha256')
    .update(`claude-web-numeric-identity|${salt}|${pseudo(String(value),'tab')}`).digest();
  return (digest.readUInt32BE(0)%2000000000)+1;
}
// These paired native fields name the same report run. The projector admits its 9+8
// identifier shape on another pass, so a generic pseudonym would break the join.
function coworkReportRunToken(value,salt,pseudo){
  const hex=crypto.createHash('sha256').update(`claude-web-cowork-report-run|${salt}|${pseudo(value,'cowork_report_run')}`).digest('hex');
  return `${hex.slice(0,9)}-${hex.slice(9,17)}`;
}
function identityToken(value,pseudo){
  // A native child task and the child end-turn name this same ID under different keys.
  if(/^a[0-9a-f]{16}$/.test(value))
    return `a${crypto.createHash('sha256').update(`claude-web-cowork-task|${pseudo(value,'sess')}`).digest('hex').slice(0,16)}`;
  const web=/^(cse_|session_)([A-Za-z0-9]+)$/.exec(value);if(web)return `${web[1]}${pseudo(web[2],'claude_web_suffix').replace(/[^A-Za-z0-9]/g,'')}`;if(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value))return uuidToken(value);if(/^design:/.test(value)){const p=value.split(':');return p.length===3?`design:${identityToken(p[1],pseudo)}:${identityToken(p[2],pseudo)}`:pseudo(value,'sess')}return pseudo(value,'sess')}
function repositoryToken(value,pseudo){try{const u=new URL(String(value||''));if(u.protocol!=='https:'||u.hostname!=='github.com')throw new Error('unsupported repository');const parts=u.pathname.split('/').filter(Boolean);if(parts.length!==2)throw new Error('invalid repository');const token=(part,kind,prefix)=>part.startsWith(prefix)?part:`${prefix}${pseudo(part,kind).replace(/[^A-Za-z0-9]/g,'').slice(0,32)}`;return `https://github.com/${token(parts[0],'repo_owner','orchestra-owner-')}/${token(parts[1].replace(/\.git$/,''),'repo_name','orchestra-repo-')}`;}catch{return pseudo(String(value||''),'repository')}}
// The projector's typed Cowork/Code ownership facts on an event (code-watch-signals.js
// cleanCoworkAgentFinalIdentity / cleanCoworkProgressRootIdentity / cleanCoworkChildProgressIdentity)
// name native identities under keys the generic rule cannot see -- sdk, tool, agent, query and the
// [kind, id] / [group, field, value] alias tuples -- so a capture whose history holds a background
// task or child banked the raw SDK session, tool_use and task ids. They map through the same
// identityToken as every other copy of those ids, so ownership joins survive the pseudonyms.
const OWNERSHIP_FACT_CONTAINERS=new Set(['cowork_agent_final_identity','cowork_native_progress_root_identity','cowork_native_child_progress_identity']);
const OWNERSHIP_FACT_IDS=new Set(['event_id','sdk','tool','agent','query','conversation']);
// A Cowork envelope's title statement (a /cowork page's session title, or a bound /chat page's own chat name with
// its native chat and session ids) is consented prose bound to one document's body consent revision. The sanitized
// copy keeps none of it, in every pass: its text, its source URL and its consent revision would otherwise survive in
// part (the revision's pseudonym is no consent revision, so a second pass dropped what the first had kept, source URL
// included). The served title is graded by its own witnesses; nothing a sanitized replay grades reads it.
const COWORK_TITLE_KEYS=['native_title','title_body_source_epoch','title_observed_at'];
// A Code envelope's (and a bound Cowork page's: the same worker tools, the same page body shape, graded by the same hold rules; merged-W3b
// 2026-11-10, whose sanitized copies lost the wake's hold without it) send_later receipts: of the opt-in bodies a capture retains
// (lib/claude_web_capture_log.js filterBody), the one
// kind a sanitized copy keeps, and only its clocks and the trigger's pseudonym ({fire_at, now, trigger_id}, the call's own result
// text, keyed by the result record and the call through identityToken, as every other copy of those ids). The clocks banked are the
// canonical ISO instants the reader computes (lib/browser_code_scheduled_wakes.js receiptClocks), never the receipt's own strings, and
// only an envelope that states its own body consent (stream_optin, its source available) keeps any. The served hold reads a
// wake's next fire from it (lib/browser_code_hold_policy.js WAKE-UPS; graded by lib/browser_code_hold_grade.js), so a capture served
// "wakes at" replays and grades the same once sanitized; every other body is dropped as before. The worker's own update_trigger and
// delete_trigger calls are kept the same way, so the wake they change is changed in every copy (lib/browser_code_scheduled_wakes.js
// CHANGE): the trigger a call's input names (its detail, kept as {trigger_id} with the pseudonym alone) and its own receipt. An update's
// result states the trigger record (live 2026-11-10, private probes code-WK1-trigger and code-WK2-trigger), which also holds the wake's
// message twice, its creator's account and name and its persistent session: of it the copy keeps only what the reader reads
// (triggerState), with no value of the record's own beyond its clocks and the trigger's pseudonym: a one-shot trigger that fires as a
// receipt ({fire_at, now, trigger_id}, its next_run_at and updated_at; {trigger_id} alone when it states no next fire after its clock),
// a trigger that does not fire (disabled, ended or suspended) as {trigger: {id, enabled: false}}, and one that repeats as {trigger: {id,
// next_run_at, updated_at, cron_expression: '[redacted]'}} (its expression is not kept, only that the record states one). A delete's
// result (the record followed by prose) and any other text keep nothing but a trigger pseudonym a one-object result names. Null when
// the envelope holds none.
function codeWakeReceipts(body,events,pseudo){const content=body?.content;if(!content||typeof content!=='object'||Array.isArray(content))return null;
  if(body.stream_optin!==true||body.source_available===false)return null;
  const {SEND_LATER,UPDATE_TRIGGER,DELETE_TRIGGER,receiptClocks,triggerState,statedTriggerId}=require('./browser_code_scheduled_wakes'),blocksOf=e=>Array.isArray(e?.payload?.message?.content)?e.payload.message.content:[];
  const kept={},keep=(eventId,part,toolId,value)=>{const key=identityToken(eventId,pseudo);kept[key]=kept[key]||{};kept[key][part]=kept[key][part]||{};kept[key][part][identityToken(toolId,pseudo)]=value;};
  const receiptText=receipt=>JSON.stringify({fire_at:receipt.fire_at,now:receipt.now,trigger_id:identityToken(receipt.trigger_id,pseudo)});
  const calls=new Map();for(const e of events||[])if(e?.source==='worker'&&e.payload?.type==='assistant'&&typeof e.event_id==='string')for(const b of blocksOf(e)){
    if(b?.type!=='tool_use'||typeof b.id!=='string')continue;const kind=SEND_LATER.test(b.name||'')?'schedule':UPDATE_TRIGGER.test(b.name||'')?'update':DELETE_TRIGGER.test(b.name||'')?'delete':'';if(!kind)continue;calls.set(b.id,kind);
    const named=kind==='schedule'?'':statedTriggerId(content[e.event_id]?.tools?.[b.id]?.detail);if(named)keep(e.event_id,'tools',b.id,{detail:JSON.stringify({trigger_id:identityToken(named,pseudo)})});}
  for(const e of events||[]){if(e?.source!=='worker'||e.payload?.type!=='user'||typeof e.event_id!=='string')continue;for(const b of blocksOf(e)){
    if(b?.type!=='tool_result'||!calls.has(b.tool_use_id))continue;const kind=calls.get(b.tool_use_id),text=content[e.event_id]?.results?.[b.tool_use_id]?.text;
    if(kind==='schedule'){const receipt=receiptClocks(text);if(receipt)keep(e.event_id,'results',b.tool_use_id,{text:receiptText(receipt)});continue;}
    const state=kind==='update'?triggerState(text):null;
    if(state&&state.fires&&!state.recurring){keep(e.event_id,'results',b.tool_use_id,{text:state.fire_at?receiptText(state):JSON.stringify({trigger_id:identityToken(state.trigger_id,pseudo)})});continue;}
    if(state){const id=identityToken(state.trigger_id,pseudo);keep(e.event_id,'results',b.tool_use_id,{text:JSON.stringify({trigger:state.fires
      ?{id,...(state.fire_at?{next_run_at:state.fire_at,updated_at:state.now}:{}),cron_expression:'[redacted]'}:{id,enabled:false}})});continue;}
    const named=statedTriggerId(text);if(named)keep(e.event_id,'results',b.tool_use_id,{text:JSON.stringify({trigger_id:identityToken(named,pseudo)})});}}
  return Object.keys(kept).length?kept:null;}
// Native empty session_id is an unstated identity, not an id to pseudonymize.
// `metadataConsent`: the recording's own metadata consent (served_information_conditions.metadata_consent). It speaks only
// for an envelope that states none of its own (lib/claude_web_capture_log.js filterBody, the Code metadata fence).
function sanitizeClaudeWebEvents(events,pseudo,{metadataConsent}={}){let numericSalt='';function ownershipFacts(value){return Object.fromEntries(Object.entries(value).map(([k,v])=>k==='aliases'&&Array.isArray(v)
  ?[k,v.map(tuple=>Array.isArray(tuple)?tuple.map((x,i)=>i===tuple.length-1&&typeof x==='string'&&x?identityToken(x,pseudo):x):tuple)]
  :typeof v==='string'&&v&&OWNERSHIP_FACT_IDS.has(k)?[k,identityToken(v,pseudo)]:[k,walk(v,k)]));}
function walk(value,key=''){if(value&&typeof value==='object'&&!Array.isArray(value)&&OWNERSHIP_FACT_CONTAINERS.has(key))return ownershipFacts(value);if(Array.isArray(value))return value.map(v=>walk(v,key));if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,walk(v,k)]));if(typeof value==='number')return Number.isSafeInteger(value)&&value>0&&!STRUCTURAL_KEYS.has(key)&&ID_KEYS.test(key)?numericIdentityToken(value,numericSalt,pseudo):value;if(typeof value!=='string')return value;if(STRUCTURAL_KEYS.has(key)||key==='session_id'&&value==='')return value;if(key==='repository')return repositoryToken(value,pseudo);if(key==='url'||key==='event_source'){try{const u=new URL(value);const parts=u.pathname.split('/').map(part=>/^local_[0-9a-f-]{36}$/i.test(part)?`local_${uuidToken(part.slice(6))}`:(/^(?:cse_|session_)[A-Za-z0-9]+$/.test(part)||/^[0-9a-f-]{36}$/i.test(part))?identityToken(part,pseudo):part);return `${u.origin}${parts.join('/')}`;}catch{return pseudo(value,'path')}}if(/path|cwd|root/i.test(key))return pseudo(value,'path');if((key==='run_id'||key==='terminal_origin_run_id')&&/^[a-z0-9]{9}-[a-z0-9]{8}$/.test(value))return coworkReportRunToken(value,numericSalt,pseudo);if(ID_KEYS.test(key))return identityToken(value,pseudo);if(/title|text|content|prompt|output/i.test(key))return `[redacted:${value.length}]`;return value;}return (events||[]).map(e=>{const body=e?.body||{};const surface=e?.surface||(body.surface==='code'?'code':body.project_id?'design':'cowork');const conversation=e?.conversation_ids?.[0]||body.session_id||body.conversation_id||(Array.isArray(body.observations)?body.observations.map(o=>o?.conversation_id).find(Boolean):'');const structural=filterBody(surface,conversation,body,false,{metadataConsent});if(!structural)throw new Error(`Claude web sanitizer refused invalid ${surface} envelope`);if(surface==='cowork')for(const key of COWORK_TITLE_KEYS)delete structural[key];numericSalt=String(conversation||"");const receipts=surface==='code'||surface==='cowork'?codeWakeReceipts(body,structural.events,pseudo):null;const out=walk({...e,body:structural});if(receipts){out.body.stream_optin=true;out.body.content=receipts;}return out;});}
function sanitizeClaudeWebRecording(rec,pseudo){const events=sanitizeClaudeWebEvents(rec.claude_web_events,pseudo,{metadataConsent:rec.served_information_conditions?.metadata_consent===true});const conversation=identityToken(String(rec.watch_link?.conversation_id||''),pseudo);let url=String(rec.watch_link?.url||'');try{const u=new URL(url);u.pathname=u.pathname.split('/').map(part=>(part===rec.watch_link.conversation_id||/^(?:cse_|session_)[A-Za-z0-9]+$/.test(part)||/^[0-9a-f-]{36}$/i.test(part))?identityToken(part,pseudo):part).join('/');url=`${u.origin}${u.pathname}`.replace(/\/$/,'');}catch{url=pseudo(url,'path')}if(Object.prototype.hasOwnProperty.call(rec,'child_ground_truth')&&!Array.isArray(rec.child_ground_truth))throw new Error('Claude web child ground truth must be an array');const childGroundTruth=Array.isArray(rec.child_ground_truth)?rec.child_ground_truth.map(child=>{if(!child||typeof child.id!=='string'||!child.id||child.parent_conversation_id!==rec.watch_link?.conversation_id||!Number.isFinite(child.started_t_ms)||!Number.isFinite(child.done_t_ms))throw new Error('Claude web child ground truth is malformed');return{id:identityToken(child.id,pseudo),parent_conversation_id:conversation,started_t_ms:child.started_t_ms,done_t_ms:child.done_t_ms};}):undefined;const cleanSignal=signal=>({...signal,...(signal?.request_id?{request_id:identityToken(String(signal.request_id),pseudo)}:{})});const userSignals=Array.isArray(rec.user_signals)?rec.user_signals.map(cleanSignal):undefined;const groundTruth=Array.isArray(rec.ground_truth)?rec.ground_truth.map(cleanSignal):undefined;return {claude_web_events:events,watch_link:{...rec.watch_link,conversation_id:conversation,url,...(typeof rec.watch_link?.chat_conversation_id==='string'?{chat_conversation_id:identityToken(rec.watch_link.chat_conversation_id,pseudo)}:{})},...(childGroundTruth?{child_ground_truth:childGroundTruth}:{}),...(userSignals?{user_signals:userSignals}:{}),...(groundTruth?{ground_truth:groundTruth}:{})};}
module.exports.sanitizeClaudeWebEvents=sanitizeClaudeWebEvents;
module.exports.sanitizeClaudeWebRecording=sanitizeClaudeWebRecording;
// The pseudonym every copy of a Claude web identity takes (the served Code list cost maps through it too:
// lib/signal_session/claude_code_browser_cost_recording.js).
module.exports.identityToken=identityToken;
module.exports.repositoryToken=repositoryToken;
