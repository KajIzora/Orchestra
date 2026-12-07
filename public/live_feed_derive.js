/*
 * live_feed_derive.js — pure, dependency-free client-side derivations over a task's
 * LiveTurnEvent buffer (Lane C §6e; Phase 2a shared core, consumed by the Phase 2b UI).
 *
 * Loadable BOTH ways:
 *   - browser: <script src="live_feed_derive.js"> → window.LiveFeedDerive
 *   - node:    const { createActivityRegister, groupFeedEvents } = require('../public/live_feed_derive');
 *
 * Inputs are LiveTurnEvents as served by GET /api/projects/:id/live-feed:
 *   { seq, t, kind, ...payload } with kind ∈ prompt | tool_start | tool_end | note | todo |
 *   gate_open | gate_answered | stop | meta. All `t` are ms since the turn's prompt.
 *
 * IMPORTANT for callers: both derivations are PER-TURN. On a turn change (`turn_id` bump or
 * `reset: true` from the endpoint) drop the event buffer and call register.reset().
 *
 * API (stable for the 2b UI agent):
 *
 *   latestToolView(events) → view | null
 *     Pure snapshot of the newest tool in the data:
 *     { key, name, detail, running, started_t|null, settled_t|null, ok|null }
 *     - `running`: no matching tool_end has landed after its tool_start.
 *     - Platforms with tool_end only (claude today): the view is the last tool_end
 *       (running:false, started_t:null) — the register still shows "what just ran".
 *     - A ChatGPT history-only completion with no clock is shown in history, outside the register.
 *
 *   createActivityRegister({ holdMs = 2000 }) → { update(events, nowT), current(), reset() }
 *     The L0 "now line" register: always holds the LAST tool; when tools chain sub-second it
 *     SKIPS intermediates and lands on the newest — the shown tool only switches after it has
 *     been displayed ≥ holdMs (debounce the DISPLAY, not the data). update() returns:
 *     { name, detail, running, started_t, settled_t, ok, shown_since_t, switched } | null.
 *     The shown tool's running/settled status refreshes in place while held (dot + suffix
 *     change, text never swaps mid-hold). `nowT` is the caller's clock in turn-relative ms
 *     (e.g. Date.now() - turn_t0).
 *
 *   groupFeedEvents(events) → { rows, meta, counts }
 *     The L2 history reducer:
 *     - consecutive tool calls fold into ONE chip row {type:'tool_group', count, total_ms,
 *       running, items[]}; a group of ONE renders the call itself {type:'tool', item};
 *     - any row-emitting non-tool event (note / gate / stop / todo / prompt) BREAKS the group; a
 *       tool still open at a note / gate / todo is not finished by it: its later end (unique
 *       exact name and lane in the generation) closes the earlier item instead of adding one;
 *       `meta` events emit NO row (they feed the footer) and do NOT break groups;
 *     - an answered gate collapses to one {type:'gate', gate_kind, open, answered, waited_ms}
 *       header→answer pair; an unanswered gate stays {type:'gate_open', open};
 *     - a text-less stop that a stop with text at the same `t` follows (same generation) is one
 *       terminal: one {type:'stop'} row, the later one (Cursor CLI's post-done closing message);
 *     - a todo event that repeats the generation's current list state (done, total, active) emits
 *       no row and breaks no group (a re-served unchanged list is not a change);
 *     - a prompt row carries its served prompt_origin only when it is one the board labels on its
 *       own (LABELLED_PROMPT_ORIGINS): an agent handback, a scheduled/system prompt, or a Codex
 *       sub-agent notification;
 *     - rows: {type:'prompt'|'tool'|'tool_group'|'gate'|'gate_open'|'gate_answered'|'note'|
 *              'todo'|'stop', t, ...};
 *     - meta: last-wins {model, cwd, remote_host}; counts: {tools, notes, gates, tool_calls}:
 *       tools = display items, tool_calls = the served lifecycle.tool_count definition
 *       (max(starts, ends)) for the same rows.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LiveFeedDerive = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var DEFAULT_HOLD_MS = 2000;
  // Served prompt origins the board labels apart from a typed PROMPT (public/live_feed_ui.js PROMPT_ORIGIN_LABELS), exact
  // values only: a Claude peer agent's handback; a prompt the native app itself sent: a Codex Desktop heartbeat
  // wake, a Claude system or scheduled prompt, a Grok completion or monitor wake; and
  // a Codex sub-agent's <subagent_notification> to its parent.
  var LABELLED_PROMPT_ORIGINS = ['autonomous_child_handback', 'native_system', 'codex_subagent_notification'];

  function toolKey(ev, index) {
    return ev && ev.seq != null ? 'seq:' + ev.seq : 'idx:' + index;
  }

  function isActivityToolEnd(ev) {
    return ev && ev.kind === 'tool_end' && !(ev.t == null && ev.history_only === true
      && ev.browser_stream_provider === 'chatgpt' && ev.chatgpt_history_tool_id);
  }

  /** Pure: the newest tool in the buffer (see header doc). */
  function toolEndMatchesStart(start,end){if(end.agy_child_task_result_source==='agy-native-own-child-task-result-v1')return start.agy_child_task_result_source===end.agy_child_task_result_source&&start.agy_child_task_result_id===end.agy_child_task_result_id;return !end.name||!start.name||end.name===start.name;}
  function latestToolView(events) {
    var list = Array.isArray(events) ? events : [];
    var lastStartIdx = -1;
    var lastEndIdx = -1;
    for (var i = 0; i < list.length; i++) {
      var ev = list[i];
      if (!ev) continue;
      if (ev.kind === 'tool_start') lastStartIdx = i;
      else if (isActivityToolEnd(ev)) lastEndIdx = i;
    }
    if (lastStartIdx === -1 && lastEndIdx === -1) return null;
    if (lastStartIdx === -1 || lastEndIdx > lastStartIdx) {
      // Ends-only platform, or the last start already closed: show the completed call. When the
      // last event is an end for a DIFFERENT name than the last start (overlapping calls), the
      // newest signal is still that end.
      var end = list[lastEndIdx];
      if (lastStartIdx !== -1 && end.name === list[lastStartIdx].name && toolEndMatchesStart(list[lastStartIdx],end)) {
        var start0 = list[lastStartIdx];
        return {
          key: toolKey(start0, lastStartIdx),
          name: start0.name || '',
          detail: start0.detail || end.detail || '',
          running: false,
          started_t: start0.t,
          settled_t: end.t,
          ok: typeof end.ok === 'boolean' ? end.ok : null,
        };
      }
      return {
        key: toolKey(end, lastEndIdx),
        name: end.name || '',
        detail: end.detail || '',
        running: false,
        started_t: null,
        settled_t: end.t,
        ok: typeof end.ok === 'boolean' ? end.ok : null,
      };
    }
    // Last start is the newest tool; running until a same-name end lands after it.
    var start = list[lastStartIdx];
    var settled = null;
    var ok = null;
    for (var j = lastStartIdx + 1; j < list.length; j++) {
      var e2 = list[j];
      if (isActivityToolEnd(e2) && toolEndMatchesStart(start,e2)) {
        settled = e2.t;
        ok = typeof e2.ok === 'boolean' ? e2.ok : null;
        break;
      }
    }
    return {
      key: toolKey(start, lastStartIdx),
      name: start.name || '',
      detail: start.detail || '',
      running: settled == null,
      started_t: start.t,
      settled_t: settled,
      ok: ok,
    };
  }

  /** The L0 register (stateful hold; see header doc). */
  function createActivityRegister(options) {
    var holdMs = options && typeof options.holdMs === 'number' && options.holdMs >= 0
      ? options.holdMs
      : DEFAULT_HOLD_MS;
    var shown = null; // { key, shownAtT }

    function update(events, nowT) {
      var target = latestToolView(events);
      if (!target) {
        shown = null;
        return null;
      }
      var switched = false;
      if (!shown || shown.key === target.key) {
        if (!shown) {
          shown = { key: target.key, shownAtT: nowT };
          switched = true;
        }
        return render(target, nowT, switched);
      }
      // A newer tool exists. Hold the current one until it has been shown >= holdMs, then land
      // directly on the NEWEST (intermediates are skipped by construction — target is the newest).
      if (nowT - shown.shownAtT >= holdMs || nowT < shown.shownAtT) {
        shown = { key: target.key, shownAtT: nowT };
        return render(target, nowT, true);
      }
      // Keep showing the held tool, with its status refreshed from the data.
      var heldView = findViewByKey(events, shown.key);
      if (!heldView) {
        // Evicted from the buffer (FIFO/turn roll): fall through to the newest immediately.
        shown = { key: target.key, shownAtT: nowT };
        return render(target, nowT, true);
      }
      return render(heldView, nowT, false);
    }

    function findViewByKey(events, key) {
      var list = Array.isArray(events) ? events : [];
      for (var i = 0; i < list.length; i++) {
        var ev = list[i];
        if (!ev || (ev.kind !== 'tool_start' && !isActivityToolEnd(ev))) continue;
        if (toolKey(ev, i) !== key) continue;
        if (ev.kind === 'tool_end') {
          return { key: key, name: ev.name || '', detail: ev.detail || '', running: false, started_t: null, settled_t: ev.t, ok: typeof ev.ok === 'boolean' ? ev.ok : null };
        }
        var settled = null;
        var ok = null;
        for (var j = i + 1; j < list.length; j++) {
          var e2 = list[j];
          if (isActivityToolEnd(e2) && toolEndMatchesStart(ev,e2)) {
            settled = e2.t;
            ok = typeof e2.ok === 'boolean' ? e2.ok : null;
            break;
          }
        }
        return { key: key, name: ev.name || '', detail: ev.detail || '', running: settled == null, started_t: ev.t, settled_t: settled, ok: ok };
      }
      return null;
    }

    function render(view, nowT, switched) {
      return {
        name: view.name,
        detail: view.detail,
        running: view.running,
        started_t: view.started_t,
        settled_t: view.settled_t,
        ok: view.ok,
        shown_since_t: shown ? shown.shownAtT : nowT,
        switched: switched,
      };
    }

    return {
      update: update,
      current: function () { return shown ? { key: shown.key, shownAtT: shown.shownAtT } : null; },
      reset: function () { shown = null; },
    };
  }

  /** The L2 grouping reducer (see header doc). */
  function groupFeedEvents(events) {
    var list = Array.isArray(events) ? events : [];
    var rows = [];
    var meta = { model: null, cwd: null, remote_host: null };
    // tools: the display items (an end that pairs with no start is an item of its own).
    // tool_calls: the served lifecycle.tool_count definition (lib/live_feed_service.js
    // lifecycleForEvents): max(starts, ends). The history
    // foot shows this one, so it can never disagree with the card's served count for the same rows.
    var counts = { tools: 0, notes: 0, gates: 0, tool_calls: 0 };
    var servedStarts = 0, servedEnds = 0;
    var group = null; // { items: [], firstT }
    var openGateRow = null; // the most recent unanswered gate_open row
    var claudeQuestionRows = new Map(), settledClaudeQuestions = new Set();
    function claudeQuestionKey(e) { return typeof e.claude_question_tool_use_id === 'string'
      && /^[A-Za-z0-9_.:-]{1,200}$/.test(e.claude_question_tool_use_id)
      ? JSON.stringify([e.agent_id || '',e.claude_question_tool_use_id]) : null; }
    var asyncGateRows = new Map(); // independently answerable Codex question cards
    var settledAsyncGates = new Set();
    var toolStartLanes = new Map();
    var gateInterruptedTools = new Set();
    var ambiguousGateTools = new Map();
    var completedInterruptedTools = new Set();
    function flushGroup() {
      if (!group) return;
      var items = group.items;
      if (items.length === 1) {
        rows.push({ type: 'tool', t: items[0].start_t != null ? items[0].start_t : items[0].end_t, item: items[0] });
      } else if (items.length > 1) {
        var first = items[0];
        var last = items[items.length - 1];
        var firstT = first.start_t != null ? first.start_t : first.end_t;
        var lastT = last.end_t != null ? last.end_t : last.start_t;
        rows.push({
          type: 'tool_group',
          t: firstT,
          count: items.length,
          total_ms: Math.max(0, (lastT || 0) - (firstT || 0)),
          running: last.end_t == null && last.start_t != null,
          items: items,
        });
      }
      group = null;
    }

    // A gate, narration or todo row splits display rows, but does not finish a tool that is still
    // open: its later end (no native tool ID) may close it by the same unique name/lane rule below.
    // A narration note between a tool's start and its end (Codex Desktop e8p01: `Bash sleep 12`,
    // note, end) otherwise made the end a separate item and a phantom extra tool.
    function holdInterruptedTools() {
      if (group) group.items.forEach(function (item) {
        var ambiguousNames = ambiguousGateTools.get(toolStartLanes.get(item));
        if (item.start_t != null && item.end_t == null
          && !(ambiguousNames && ambiguousNames.has(item.name))) gateInterruptedTools.add(item);
      });
    }

    function countServedTool(ev) {
      if (ev.kind === 'tool_start') servedStarts += 1;
      else servedEnds += 1;
    }

    var agyChildStarts=new Map();
    function groupItemForStart(ev) {
      var agyInput=ev.agy_child_task_result_source==='agy-native-own-child-task-result-v1'&&ev.native_input?.source===ev.agy_child_task_result_source
        &&ev.native_input.id===ev.agy_child_task_result_id&&typeof ev.native_input.detail==='string'&&ev.native_input.detail.length<=4000
        ?ev.native_input.detail+(ev.native_input.truncated?'\n[Native input truncated]':''):null;
      var hookInput=ev.cowork_hook_content==='cowork-hook-owned-content-v1'&&ev.native_turn_id&&ev.source_epoch
        &&ev.native_input?.source===ev.cowork_hook_content&&ev.tool_use_id&&ev.native_input.tool_use_id===ev.tool_use_id
        &&typeof ev.native_input.detail==='string'&&ev.native_input.detail.length<=4000
        ?ev.native_input.detail+(ev.native_input.truncated?'\n[Native input truncated]':''):null;
      return { name: ev.name || '', detail: agyInput!=null?agyInput:hookInput==null?ev.detail||'':hookInput, start_t: ev.t, end_t: null, ok: null, duration_ms: null,
        ...(ev.cowork_hook_content==='cowork-hook-owned-content-v1'&&ev.tool_use_id&&ev.native_turn_id&&ev.source_epoch
          ?{coworkHookToolKey:JSON.stringify([ev.tool_use_id,ev.native_turn_id,ev.source_epoch])}:{}) };
    }

    for (var i = 0; i < list.length; i++) {
      var ev = list[i];
      if (!ev || !ev.kind) continue;
      switch (ev.kind) {
        case 'meta':
          if (ev.model) meta.model = ev.model;
          if (ev.cwd) meta.cwd = ev.cwd;
          if (ev.remote_host) meta.remote_host = ev.remote_host;
          break; // row-less: does NOT break a tool group
        case 'tool_start': {
          countServedTool(ev);
          if (!group) group = { items: [] };
          var startItem = groupItemForStart(ev);
          group.items.push(startItem);
          if(ev.agy_child_task_result_source==='agy-native-own-child-task-result-v1'&&ev.agent_id&&/^[a-f0-9]{64}$/.test(ev.agy_child_task_result_id||'')){var agyKey=JSON.stringify([ev.agent_id,ev.agy_child_task_result_id]);agyChildStarts.set(agyKey,agyChildStarts.has(agyKey)?null:startItem);}
          var startLane = ev.agent_id == null ? null : ev.agent_id;
          // A new same-name call makes the old interrupted call ambiguous.
          // Do not regain that fallback merely because the newer call ends.
          gateInterruptedTools.forEach(function (item) {
            if (item.name === startItem.name && toolStartLanes.get(item) === startLane) {
              if (!ambiguousGateTools.has(startLane)) ambiguousGateTools.set(startLane, new Set());
              ambiguousGateTools.get(startLane).add(item.name);
              gateInterruptedTools.delete(item);
            }
          });
          toolStartLanes.set(startItem, startLane);
          counts.tools += 1;
          break;
        }
        case 'tool_end': {
          countServedTool(ev);
          if(ev.agy_child_task_result_source==='agy-native-own-child-task-result-v1'){
            var ar=ev.native_result,ak=JSON.stringify([ev.agent_id,ev.agy_child_task_result_id]),ai=agyChildStarts.get(ak);
            if(!ai||ai.name!==ev.name||ai.end_t!=null||!ar||ar.source!==ev.agy_child_task_result_source
              ||ar.id!==ev.agy_child_task_result_id||typeof ar.detail!=='string'||ar.detail.length>4000
              ||!Number.isSafeInteger(ar.exit_code)||ar.exit_code<0||ar.exit_code>255||ev.ok!==(ar.exit_code===0))break;
            ai.end_t=ev.t;ai.ok=ev.ok;ai.duration_ms=null;ai.native_result={source:ar.source,detail:ar.detail+(ar.truncated?'\n[Native result truncated]':''),ok:ev.ok,exit_code:ar.exit_code};
            break;
          }
          if(ev.cowork_hook_content==='cowork-hook-owned-content-v1'&&ev.native_result?.source===ev.cowork_hook_content
            &&ev.native_result.tool_use_id===ev.tool_use_id&&ev.native_turn_id&&ev.source_epoch
            &&typeof ev.native_result.detail==='string'&&ev.native_result.detail.length<=4000){
            var hookKey=JSON.stringify([ev.tool_use_id,ev.native_turn_id,ev.source_epoch]);
            var hookItem=group?.items.find(item=>item.coworkHookToolKey===hookKey&&item.end_t==null);
            var hookResultDetail=ev.native_result.detail+(ev.native_result.truncated?'\n[Native result truncated]':'');
            if(hookItem){hookItem.end_t=ev.t;hookItem.duration_ms=null;hookItem.native_result={detail:hookResultDetail};}
            else{if(!group)group={items:[]};group.items.push({name:ev.name||'',detail:'',start_t:null,end_t:ev.t,duration_ms:null,native_result:{detail:hookResultDetail}});counts.tools++;}
            break;
          }
          if (!group) group = { items: [] };
          var openItem = null;
          for (var k = group.items.length - 1; k >= 0; k--) {
            var it = group.items[k];
            if (it.end_t == null && it.start_t != null && (!it.name || !ev.name || it.name === ev.name)) {
              openItem = it;
              break;
            }
          }
          if (!openItem && typeof ev.name === 'string' && ev.name.length) {
            // A gate, note or todo splits display rows, but does not finish its calling
            // tool (holdInterruptedTools). Without a native tool ID, only one unresolved
            // exact name/lane in this generation is safe to close; ambiguous ends stay
            // standalone.
            var lane = ev.agent_id == null ? null : ev.agent_id;
            var pending = Array.from(gateInterruptedTools).filter(function (item) {
              return item.end_t == null && item.name === ev.name && toolStartLanes.get(item) === lane;
            });
            if (pending.length === 1 && Number.isFinite(pending[0].start_t)
              && Number.isFinite(ev.t) && ev.t >= pending[0].start_t) {
              openItem = pending[0];
              gateInterruptedTools.delete(openItem);
              completedInterruptedTools.add(openItem);
            }
          }
          if (openItem) {
            openItem.end_t = ev.t;
            openItem.ok = typeof ev.ok === 'boolean' ? ev.ok : null;
            openItem.duration_ms = Math.max(0, ev.t - openItem.start_t);
            if (!openItem.detail && ev.detail) openItem.detail = ev.detail;
          } else {
            // End without a start in the window (claude today / delta window): its own item.
            group.items.push({ name: ev.name || '', detail: ev.detail || '', start_t: null, end_t: ev.t, ok: typeof ev.ok === 'boolean' ? ev.ok : null, duration_ms: null });
            counts.tools += 1;
          }
          break;
        }
        case 'gate_open': {
          holdInterruptedTools();
          flushGroup();
          if (ev.async_question && ev.gate_id && (asyncGateRows.has(ev.gate_id) || settledAsyncGates.has(ev.gate_id))) break;
          var claudeOpenKey = ev.gate_kind === 'question' && claudeQuestionKey(ev);
          if (claudeOpenKey && (claudeQuestionRows.has(claudeOpenKey) || settledClaudeQuestions.has(claudeOpenKey))) break;
          var gateRow = { type: 'gate_open', t: ev.t, open: ev };
          rows.push(gateRow);
          if (claudeOpenKey) claudeQuestionRows.set(claudeOpenKey,gateRow);
          else if (ev.async_question && ev.gate_id) asyncGateRows.set(ev.gate_id, gateRow);
          else openGateRow = gateRow;
          counts.gates += 1;
          break;
        }
        case 'gate_answered': {
          holdInterruptedTools();
          flushGroup();
          if (ev.async_question && ev.gate_id) {
            if (settledAsyncGates.has(ev.gate_id)) break;
            settledAsyncGates.add(ev.gate_id);
          }
          var claudeAnswerKey = claudeQuestionKey(ev);
          var answeredRow = claudeAnswerKey ? claudeQuestionRows.get(claudeAnswerKey)
            : ev.async_question && ev.gate_id ? asyncGateRows.get(ev.gate_id) : openGateRow;
          if (answeredRow) {
            // Collapse to the header→answer pair (5c mockup): upgrade the open row in place.
            answeredRow.type = 'gate';
            answeredRow.gate_kind = answeredRow.open.gate_kind || null;
            answeredRow.answered = ev;
            answeredRow.waited_ms = typeof ev.waited_ms === 'number' ? ev.waited_ms : null;
            if (claudeAnswerKey) { claudeQuestionRows.delete(claudeAnswerKey); settledClaudeQuestions.add(claudeAnswerKey); }
            else if (ev.async_question && ev.gate_id) asyncGateRows.delete(ev.gate_id);
            else openGateRow = null;
          } else {
            rows.push({ type: 'gate_answered', t: ev.t, answered: ev });
          }
          break;
        }
        case 'prompt':
          flushGroup();
          gateInterruptedTools.clear();
          ambiguousGateTools.clear();
          toolStartLanes.clear();
          claudeQuestionRows.clear(); settledClaudeQuestions.clear();
          openGateRow = null;
          rows.push({ type: 'prompt', t: ev.t, text: ev.text || '',
            ...(ev.source_kind === 'claude-desktop-cowork-chrome' ? { desktopCoworkEvent: ev } : {}),
            ...(LABELLED_PROMPT_ORIGINS.indexOf(ev.prompt_origin) >= 0 ? { prompt_origin: ev.prompt_origin } : {}) });
          break;
        case 'note':
          holdInterruptedTools();
          flushGroup();
          if (ev.question_source === 'gemini-browser-native-guided-quiz' && ev.history_only === true) {
            if (ev.questions?.length === 1) rows.push({ type: 'retained_question', question: ev.questions[0] });
            break;
          }
          var claudeClosedKey = ev.claude_question_closed && claudeQuestionKey(ev);
          if (claudeClosedKey && claudeQuestionRows.has(claudeClosedKey)) {
            var closedClaude = claudeQuestionRows.get(claudeClosedKey);
            closedClaude.type = 'gate_closed'; closedClaude.closed = ev;
            claudeQuestionRows.delete(claudeClosedKey); settledClaudeQuestions.add(claudeClosedKey); break;
          }
          if (ev.async_question_closed && ev.gate_id) {
            if (settledAsyncGates.has(ev.gate_id)) break;
            settledAsyncGates.add(ev.gate_id);
          }
          if (ev.async_question_closed && ev.gate_id && asyncGateRows.has(ev.gate_id)) {
            var closedRow = asyncGateRows.get(ev.gate_id);
            closedRow.type = 'gate_closed';
            closedRow.closed = ev;
            asyncGateRows.delete(ev.gate_id);
            break;
          }
          rows.push({ type: 'note', t: ev.t, text: ev.text || '' });
          counts.notes += 1;
          break;
        case 'todo': {
          // A todo row is a list-state change. One that repeats the generation's current list state (done, total, active)
          // is no row and, like meta, breaks no group: Cursor CLI serves its unchanged native list again under each new
          // native proof (root snapshot, hook scope; lib/live_feed_stats/cursor.js).
          var currentTodo = null;
          for (var todoIndex = rows.length - 1; todoIndex >= 0; todoIndex--) {
            if (rows[todoIndex].type === 'prompt') break;
            if (rows[todoIndex].type === 'todo') { currentTodo = rows[todoIndex]; break; }
          }
          if (currentTodo && currentTodo.done === ev.done && currentTodo.total === ev.total
            && currentTodo.active === (ev.active || '')) break;
          holdInterruptedTools();
          flushGroup();
          rows.push({ type: 'todo', t: ev.t, done: ev.done, total: ev.total, active: ev.active || '' });
          break;
        }
        case 'stop':
          for (var pair of claudeQuestionRows) if ((pair[1].open.agent_id || '') === (ev.agent_id || '')) {
            pair[1].type = 'gate_closed'; pair[1].closed = {text:'Native turn ended without an observed answer'};
            claudeQuestionRows.delete(pair[0]); settledClaudeQuestions.add(pair[0]);
          }
          flushGroup();
          gateInterruptedTools.clear();
          ambiguousGateTools.clear();
          // A text-less stop followed by a stop WITH text at the same turn time is one terminal: Cursor CLI's stop hook
          // carries no text and its closing message is served a beat later as a second stop aligned to the first
          // (cursor_live_question_adapter servePostDoneStop; SSH: cursor_cli_remote_final_text). The later stop takes the
          // empty one's place (one DONE row, at the end, with the text). Never across a prompt or another terminal.
          if (ev.text) {
            for (var stopIndex = rows.length - 1; stopIndex >= 0; stopIndex--) {
              if (rows[stopIndex].type === 'prompt') break;
              if (rows[stopIndex].type !== 'stop') continue;
              if (!rows[stopIndex].text && rows[stopIndex].t === ev.t) rows.splice(stopIndex, 1);
              break;
            }
          }
          rows.push({ type: 'stop', t: ev.t, text: ev.text || '' });
          break;
        default:
          break; // unknown kinds are ignored (forward-compatible)
      }
    }
    flushGroup();
    for (var rowIndex = 0; rowIndex < rows.length; rowIndex++) {
      var toolRow = rows[rowIndex];
      if (toolRow.type === 'tool_group' && toolRow.items.some(function (item) { return completedInterruptedTools.has(item); })) {
        var firstInterruptedItem = toolRow.items[0];
        var lastInterruptedItem = toolRow.items[toolRow.items.length - 1];
        var interruptedFirstT = firstInterruptedItem.start_t != null ? firstInterruptedItem.start_t : firstInterruptedItem.end_t;
        var interruptedLastT = lastInterruptedItem.end_t != null ? lastInterruptedItem.end_t : lastInterruptedItem.start_t;
        toolRow.total_ms = Math.max(0, (interruptedLastT || 0) - (interruptedFirstT || 0));
        toolRow.running = lastInterruptedItem.end_t == null && lastInterruptedItem.start_t != null;
      }
    }
    counts.tool_calls = Math.max(servedStarts, servedEnds);
    return { rows: rows, meta: meta, counts: counts };
  }

  return {
    DEFAULT_HOLD_MS: DEFAULT_HOLD_MS,
    latestToolView: latestToolView,
    createActivityRegister: createActivityRegister,
    groupFeedEvents: groupFeedEvents,
  };
});
