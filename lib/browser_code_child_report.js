'use strict';

// The report a native claude.ai Code child hands back to its parent: ONE rule for both native forms,
// read by serving (lib/browser_code_feed_adapter.js, the child's terminal text) and by the checkpoint
// plan (lib/claude_browser_checkpoint_plan.js, child_final_text and the child's notes).
//
//   SubagentHandback  the child ends its run by calling SubagentHandback in its OWN lane
//                     (parent_tool_use_id = the child); the call's input `message` is the report and
//                     the call's own tool_result closes it. The parent's Agent tool_result then holds
//                     only the SDK's pointer to the delivered message ("This agent's report was
//                     delivered to you as a message ..."), never the report. Native order (live
//                     2026-11-04, SDK current): Agent tool_use, task_started, child user, child
//                     tool_use/tool_result pairs, child SubagentHandback tool_use + its tool_result,
//                     task_updated, task_notification, root Agent tool_result, then a root worker user
//                     event whose non-array content the structural projection does not keep.
//   final text        an older child ends with an assistant text, which the SDK copies into the
//                     Agent result content (the extension's `child_final`).
//   own final text    a background agent's generation (its Agent call's own tool_result was the launch
//                     acknowledgement, so no Agent result can carry its report) that ends its turn with an
//                     assistant text and no SubagentHandback: its last own assistant record in the
//                     generation calls no tool, and that record's text is what the worker delivers to the
//                     parent with the agent's end (live 2026-11-09, Claude Code 2.1.319, private runs
//                     code-R8v2/v3/v5-childbg: a generation that ended "still waiting on the background
//                     command" in plain text, which the root's hand-back turn then repeated). Read only where
//                     the caller asks for it (`ownFinal`: Code's background generations).
//
// Structure decides the form, content only supplies the text: a child with a completed handback in
// the window reports through it -- its Agent result content is never its report, even when the
// handback's body is unavailable (the report is then unknown, ''). Only a child with no completed
// handback reports through the Agent result, and only a background generation with neither through its
// own final text.
//
// A background agent the worker started again (a woken generation, or a SendMessage resume) hands back
// once per generation. Its report as a whole is its LAST generation's (Kaj, 2026-11-09: the child's final
// text is the final hand-back's), and each generation's stop row carries that generation's own report.
//
// The child's notes follow from its report (codeChildNotes): its own assistant texts other than the
// report, read by the checkpoint plan (child_notes) and by the run facts (lib/claude_browser_run_facts.js,
// own_native_child_notes_present).
const { HANDBACK_TOOL } = require('../extensions/chat-watch/code-watch-signals');

const AGENT_TOOLS = new Set(['Agent', 'Task']);
const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const blocks = event => Array.isArray(event?.payload?.message?.content) ? event.payload.message.content : [];
const seq = event => Number(event?.sequence_num);

/**
 * What a content record keeps of a SubagentHandback call's report: Chat Watch's `handback` (the call's whole input message,
 * block-preserved), only for that call (`nativeName`: the tool its own event's block names) in a child's OWN lane (a worker
 * assistant event naming the child as its parent_tool_use_id), cut at `cap`; '' for anything else. Both browser stores keep
 * it by this one rule (lib/browser_code.js cleanContentRecord, lib/cowork_content_feed.js cleanCoworkContentRecord), and
 * handbackMessage reads it back. Until 2026-11-08 the Cowork store kept no report, so on a bound /chat page a report longer
 * than its call's 200-character input summary reached handbackMessage as nothing (live merged-BG11/BG12: a background
 * agent's 183- and 214-character reports, its lane served with a blank final).
 */
function cleanHandback(tool, event, nativeName, cap) {
  const p = event?.payload;
  return nativeName === HANDBACK_TOOL && event.source === 'worker' && p?.type === 'assistant' && ID.test(p.parent_tool_use_id || '')
    && typeof tool?.handback === 'string' && tool.handback ? tool.handback.slice(0, cap) : '';
}

/**
 * The report text a content record states for one SubagentHandback call `toolId`. Chat Watch projects
 * the whole input message (`handback`, block-preserved, 8000 cap). A build from before that projection
 * states the call only by its one-line input summary (`detail`: the input's JSON with whitespace runs
 * folded, cut at 200 characters); only a summary that parses as exactly { message } is the whole input
 * and states the report (its whitespace runs folded). A cut summary states nothing.
 */
function handbackMessage(record, toolId) {
  const tool = record?.tools?.[toolId];
  if (typeof tool?.handback === 'string' && tool.handback.trim()) return tool.handback.trim();
  if (typeof tool?.detail !== 'string') return '';
  let input;
  try { input = JSON.parse(tool.detail); } catch { return ''; }
  return input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).length === 1
    && typeof input.message === 'string' && input.message.trim() ? input.message.trim() : '';
}

/**
 * The child's completed SubagentHandback calls, oldest first: a call in one of the child's own
 * assistant events inside the window (after, through], closed by its own tool_result in the same lane
 * (later, inside the window, not an error). Attribution-refused events never count; with `sdk`, events
 * stating another SDK session never count.
 */
function completedHandbacks(events, laneId, { after = -Infinity, through = Infinity, sdk = '' } = {}) {
  const own = (Array.isArray(events) ? events : []).filter(event => event?.source === 'worker'
    && event.payload && !event.payload.invalid_attribution && event.payload.parent_tool_use_id === laneId
    && seq(event) > after && seq(event) <= through
    && (!sdk || !Object.hasOwn(event.payload, 'session_id') || event.payload.session_id === sdk));
  const calls = [];
  for (const event of own) {
    if (event.payload.type !== 'assistant') continue;
    for (const block of blocks(event)) if (block?.type === 'tool_use' && block.name === HANDBACK_TOOL && block.id) calls.push({ event, id: block.id });
  }
  return calls.filter(call => own.some(event => event.payload.type === 'user' && seq(event) > seq(call.event)
    && blocks(event).some(block => block?.type === 'tool_result' && block.tool_use_id === call.id && block.is_error !== true)));
}

/**
 * A background generation's own final text (see "own final text" above): its last own worker assistant record
 * inside the window (after, through], when that record calls no tool. { text, event }, the text '' when the
 * record's body is unavailable (the report is then unknown); null when the generation's last own record calls a
 * tool or the window holds none of its records.
 */
function ownFinalText(events, contentOf, laneId, { after = -Infinity, through = Infinity, sdk = '' } = {}) {
  const last = (Array.isArray(events) ? events : []).filter(event => event?.source === 'worker' && event.payload?.type === 'assistant'
    && !event.payload.invalid_attribution && event.payload.parent_tool_use_id === laneId && seq(event) > after && seq(event) <= through
    && (!sdk || !Object.hasOwn(event.payload, 'session_id') || event.payload.session_id === sdk)).at(-1);
  if (!last || blocks(last).some(block => block?.type === 'tool_use')) return null;
  const text = contentOf(last.event_id)?.text;
  return { text: typeof text === 'string' && text.trim() ? text : '', event: last };
}

/**
 * The child's report: { form: 'subagent-handback', text, event, tool_use_id } for a child that handed
 * back (its last completed call; text '' when that call's body is unavailable), else
 * { form: 'agent-result', text, event } from `agentResult` ({ text, event }: the Agent result content
 * and the event that stated it), else, with `ownFinal` (a background generation), { form: 'own-final-text',
 * text, event } (ownFinalText), else null.
 *   events     the session's structural history (as the store keeps it or the native-source log holds it)
 *   contentOf  event_id -> that event's content record
 *   laneId     the child's lane: the Agent tool_use id its own events name as parent_tool_use_id
 */
function codeChildReport(events, contentOf, laneId, { after = -Infinity, through = Infinity, sdk = '', agentResult = null, ownFinal = false } = {}) {
  const last = completedHandbacks(events, laneId, { after, through, sdk }).at(-1);
  if (last) return { form: 'subagent-handback', text: handbackMessage(contentOf(last.event.event_id), last.id), event: last.event, tool_use_id: last.id };
  if (typeof agentResult?.text === 'string' && agentResult.text) return { form: 'agent-result', text: agentResult.text, event: agentResult.event };
  const own = ownFinal === true ? ownFinalText(events, contentOf, laneId, { after, through, sdk }) : null;
  return own ? { form: 'own-final-text', text: own.text, event: own.event } : null;
}

/**
 * A background agent lane's generations, in native order: each local_agent task_started naming the lane, with the
 * first completed task_notification of the lane after it and before the next start (`notification`, null while it
 * runs). One entry for an agent the worker never started again.
 */
function backgroundGenerations(events, laneId) {
  const list = (Array.isArray(events) ? events : []).filter(Boolean);
  const starts = list.filter(e => e.source === 'worker' && e.payload?.type === 'system' && e.payload.subtype === 'task_started'
    && e.payload.tool_use_id === laneId && e.payload.task_type === 'local_agent' && !e.payload.invalid_attribution);
  return starts.map((started, i) => ({ started, notification: list.find(e => e.source === 'worker' && e.payload?.type === 'system'
    && e.payload.subtype === 'task_notification' && e.payload.tool_use_id === laneId && e.payload.status === 'completed'
    && seq(e) > seq(started) && (i + 1 >= starts.length || seq(e) < seq(starts[i + 1]))) || null }));
}

/**
 * One native child's notes: its own worker assistant texts other than its report. The lane serves the
 * report once, as its terminal text (lib/live_feed_service.js withoutRedundantTerminalNote), so an own
 * text equal to the report (its SubagentHandback message, or the final text its Agent result repeats) is
 * not a note; a child that only handed back has none. A text is known only from its event's opt-in
 * content record: the structural projection keeps no text block.
 *   events     the turn's structural history from its query on (as the native-source log holds it)
 *   contentOf  event_id -> that event's content record (undefined when none was captured)
 *   laneId     the child's lane: its root Agent/Task tool_use id
 * Returns { launch, started, notification, closing, finished, report, assistants, texts, notes, unread, background,
 * generations }:
 *   finished   a local_agent task_started, a completed task_notification and the root tool_result that
 *              closes the lane, not an error; report is codeChildReport over (launch, closing], null
 *              until finished. A background agent (its start states is_backgrounded true: its root tool_result
 *              is the launch acknowledgement, never its close) is finished at its LAST generation's completed
 *              task_notification (`notification` and `closing` name it), and its report is that generation's
 *              (codeChildReport over the generation, through a completed Agent result after it if one follows,
 *              with its own final text as the last form): the final hand-back's (Kaj, 2026-11-09);
 *   texts      [{ event, text }]: the own assistant events whose content record states a text;
 *   notes      the texts other than the report, or null when a text exists and the report's own text is
 *              unknown (that text may be the report);
 *   unread     the own assistant events with no content record (their text, if any, is unknown);
 *   generations  a background agent's generations (backgroundGenerations), [] for any other child.
 */
function codeChildNotes(events, contentOf, laneId) {
  const list = (Array.isArray(events) ? events : []).filter(Boolean);
  const launch = list.find(e => e.source === 'worker' && e.payload?.type === 'assistant' && e.payload.parent_tool_use_id == null
    && blocks(e).some(b => b?.type === 'tool_use' && b.id === laneId && AGENT_TOOLS.has(b.name)));
  const started = list.find(e => e.payload?.type === 'system' && e.payload.subtype === 'task_started' && e.payload.tool_use_id === laneId
    && e.payload.task_type === 'local_agent');
  const background = started?.payload?.is_backgrounded === true;
  const generations = background ? backgroundGenerations(list, laneId) : [];
  const last = generations.at(-1);
  const assistants = list.filter(e => e.payload?.parent_tool_use_id === laneId && e.source === 'worker' && e.payload.type === 'assistant');
  const texts = assistants.map(event => ({ event, text: contentOf(event.event_id)?.text })).filter(t => typeof t.text === 'string' && t.text);
  const unread = assistants.filter(e => contentOf(e.event_id) == null);
  if (background) {
    const notification = last?.notification || null;
    const completed = notification ? list.find(e => e.source === 'worker' && e.payload?.type === 'user' && e.payload.parent_tool_use_id == null
      && seq(e) > seq(last.started) && e.payload.code_agent_result?.tool_use_id === laneId && e.payload.code_agent_result.status === 'completed') : null;
    const finished = !!notification && !!launch;
    const report = finished ? codeChildReport(list, contentOf, laneId, { after: seq(last.started), through: Math.max(seq(notification), completed ? seq(completed) : 0),
      sdk: launch.payload.session_id, agentResult: completed ? { text: contentOf(completed.event_id)?.results?.[laneId]?.child_final || '', event: completed } : null,
      ownFinal: true }) : null;
    const notes = texts.length && !report?.text ? null : texts.filter(t => t.text !== report?.text);
    return { launch, started, notification, closing: notification, finished, report, assistants, texts, notes, unread, background, generations };
  }
  const notification = list.find(e => e.source === 'worker' && e.payload?.type === 'system' && e.payload.subtype === 'task_notification'
    && e.payload.tool_use_id === laneId && e.payload.status === 'completed');
  const closing = list.find(e => e.source === 'worker' && e.payload?.type === 'user' && e.payload.parent_tool_use_id == null
    && blocks(e).some(b => b?.type === 'tool_result' && b.tool_use_id === laneId));
  const finished = !!started && !!notification && !!closing && !blocks(closing).some(b => b?.tool_use_id === laneId && b.is_error === true);
  const report = finished && launch ? codeChildReport(list, contentOf, laneId, { after: seq(launch), through: seq(closing), sdk: launch.payload.session_id,
    agentResult: { text: contentOf(closing.event_id)?.results?.[laneId]?.child_final || '', event: closing } }) : null;
  const notes = texts.length && !report?.text ? null : texts.filter(t => t.text !== report?.text);
  return { launch, started, notification, closing, finished, report, assistants, texts, notes, unread, background, generations };
}

module.exports = { HANDBACK_TOOL, cleanHandback, handbackMessage, completedHandbacks, ownFinalText, codeChildReport, backgroundGenerations,
  codeChildNotes };
