'use strict';

const { bindingAcceptsEvidence } = require('./hook_host_scope');

const PLAN = 'mcp__ccd_turn__update_plan';
const WRAP_UP = 'mcp__ccd_turn__wrap_up';
const PLAN_STATUSES = ['pending', 'in_progress', 'completed'];
const PLAN_SCOPES = ['first_task', 'continuation', 'new_task'];
const SOURCE = 'claude-desktop-sdk-plan';

function isClaudeDesktopPlanTool(body) {
  return claudeDesktopPlanToolName(body?.tool_name)
    && body.mcp_server?.name === 'ccd_turn' && body.mcp_server.source === 'sdk';
}

function claudeDesktopPlanToolName(name) {
  return name === PLAN || name === WRAP_UP;
}

function ownsClaudeDesktopPlanHook(watch, body) {
  const host = '';
  return watch?.kind === 'ide_agent' && watch.provider === 'claude'
    && ['desktop', 'claude-code-desktop'].includes(watch.surface)
    && (watch.source === 'local' && !watch.host && !watch.remote_host && (!watch.execution_mode || watch.execution_mode === 'local'))
    && !!body && bindingAcceptsEvidence(watch, body)
    && ['host', 'remote_host', 'remoteHost', 'source_host'].every(key => !body[key] || body[key] === host)
    && (!body.source || body.source === watch.source)
    && !!watch.session_id && body.session_id === watch.session_id
    && (!body.sessionId || body.sessionId === watch.session_id)
    && !!watch.transcript_path && body.transcript_path === watch.transcript_path
    && (!body.transcriptPath || body.transcriptPath === watch.transcript_path)
    && !!body.cwd && body.cwd === (watch.workspace_path || watch.cwd)
    && (!body.workspace_path || body.workspace_path === body.cwd)
    && ['agent_id', 'agentId', 'subagent_id', 'subagentId', 'parent_tool_use_id',
      'parentToolUseId', 'parentToolUseID'].every(key => !body[key]) && body.isSidechain !== true
    && typeof body.prompt_id === 'string' && !!body.prompt_id
    && (!body.promptId || body.promptId === body.prompt_id);
}

function claudeDesktopPlanReceipt(tool, value) {
  if (!Array.isArray(value) || value.length !== 1 || value[0]?.type !== 'text') return '';
  const text = value[0].text;
  if (typeof text !== 'string') return '';
  if (tool === PLAN) {
    // The optional app-actions suffix reports controls and carries no checklist state.
    const status = text.split(' App actions available now: ', 1)[0];
    if (/^Plan shown \([1-9]\d? steps\)\.$/.test(status)
      || /^Plan updated: (?:step [1-9]\d? of [1-9]\d? is in progress|every step is done|no step is in progress \(\d{1,2} of [1-9]\d? done\); \{"start": n\} starts one)\.$/.test(status)) return status;
  }
  if (tool === WRAP_UP && text === "Nothing is pending, so the app draws no box; the recap is the session's status. Your closing message is your answer to the user: write it now, as the last thing you say this turn.") return text;
  return '';
}

function claudeDesktopPlanItems(value) {
  if (!Array.isArray(value) || !value.length || value.length > 12
    || value.some(item => typeof item?.content !== 'string' || !item.content.trim()
      || !PLAN_STATUSES.includes(item.status))
    || value.filter(item => item.status === 'in_progress').length > 1) return null;
  return value.map(({content, status}) => ({content, status}));
}

function applyClaudeDesktopPlan(tool, input, response, previous) {
  const receipt = claudeDesktopPlanReceipt(tool, response);
  if (!receipt) return null;
  if (tool === WRAP_UP) return previous?.map(item => ({...item, status:'completed'})) || null;
  if (Array.isArray(input?.items)) {
    const items = claudeDesktopPlanItems(input.items);
    return items && PLAN_SCOPES.includes(input.scope)
      && receipt === `Plan shown (${items.length} steps).` ? items : null;
  }
  if (!previous || !input) return null;
  const done = Array.isArray(input.done) ? input.done : [];
  const advance = input.advance === true || input.advance === 'true';
  const hasStart = input.start !== undefined;
  if ((!advance && !done.length && !hasStart)
    || [...done, ...(hasStart ? [input.start] : [])].some(index =>
      !Number.isSafeInteger(index) || index < 1 || index > previous.length)) return null;

  const items = previous.map(item => ({...item}));
  for (const index of done) items[index - 1].status = 'completed';
  if (hasStart) items[input.start - 1].status = 'in_progress';
  if (advance) {
    const active = items.findIndex(item => item.status === 'in_progress');
    if (active >= 0) items[active].status = 'completed';
    const following = items.findIndex((item, index) => index > active && item.status === 'pending');
    const next = following >= 0 ? following : items.findIndex(item => item.status === 'pending');
    if (next >= 0) items[next].status = 'in_progress';
  }
  const active = items.filter(item => item.status === 'in_progress');
  const count = items.filter(item => item.status === 'completed').length;
  if (active.length > 1) return null;
  const summary = active.length ? `step ${items.indexOf(active[0]) + 1} of ${items.length} is in progress`
    : count === items.length ? 'every step is done'
      : `no step is in progress (${count} of ${items.length} done); {"start": n} starts one`;
  return receipt === `Plan updated: ${summary}.` ? items : null;
}

module.exports = { PLAN, PLAN_SCOPES, SOURCE, claudeDesktopPlanToolName, isClaudeDesktopPlanTool, ownsClaudeDesktopPlanHook, claudeDesktopPlanReceipt,
  claudeDesktopPlanItems, applyClaudeDesktopPlan };
