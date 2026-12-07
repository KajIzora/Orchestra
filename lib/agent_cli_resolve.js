'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildLaunchEnvironment } = require('./focus');
const { cursorSummaryRouteReady } = require('./cursor_summary_route');

const TOOLS = Object.freeze({
  claude: { command: 'claude', env: 'CLAUDE_BIN', model: 'haiku', supported: true, company: 'Anthropic' },
  codex: { command: 'codex', env: 'CODEX_BIN', model: 'gpt-5.6-luna', supported: true, company: 'OpenAI' },
  // The pinned build can start a new chat with an exact ID before the prompt.
  // The route additionally requires the native hook guard at selection time.
  cursor: { command: 'cursor-agent', env: 'CURSOR_AGENT_BIN', model: 'gemini-3.7-flash-high',
    supported: true, company: 'Cursor' },
  // Prompt-guided summary only: Antigravity retains its native tool access.
  gemini: { command: 'agy', env: 'AGY_BIN', model: 'gemini-3.8-flash-low',
    supported: true, company: 'Google', tool_capable: true },
  // Prompt-guided only: Grok still has tools available. The bounded native
  // blocked, finished, and quoted-instruction checks observed no tool starts.
  grok: { command: 'grok', env: 'GROK_BIN', model: 'grok-4.6', supported: true,
    company: 'xAI', tool_capable: true },
});
const ALIASES = Object.freeze({ 'cursor-agent': 'cursor', agy: 'gemini', 'antigravity': 'gemini' });
function canonicalTool(tool) { return ALIASES[tool] || tool; }
// Defaults a tool used to ship that its provider no longer offers (W98: agy's model list on 2026-10-13 has no
// Gemini 3.7, 3.6 or 3.1 Pro). A stored summary model that is exactly one of these, for that same tool, reads as
// the tool's current default; any other model, including another tool's model of the same name, is kept.
const RETIRED_DEFAULT_MODELS = Object.freeze({ gemini: Object.freeze(['gemini-3.6-flash-low']) });
function currentSummaryModel(tool, model) {
  return Object.hasOwn(RETIRED_DEFAULT_MODELS, tool) && Object.hasOwn(TOOLS, tool)
    && RETIRED_DEFAULT_MODELS[tool].includes(model) ? TOOLS[tool].model : model;
}
function executable(file) {
  try { return fs.statSync(file).isFile() && !!(fs.statSync(file).mode & 0o111); } catch { return false; }
}
function candidatePaths(tool, env = process.env) {
  const name = canonicalTool(tool);
  const spec = TOOLS[name];
  if (!spec) return [];
  const home = env.HOME || os.homedir();
  const launch = buildLaunchEnvironment(env);
  const pathCandidates = (launch.PATH || '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, spec.command));
  const extra = name === 'grok' ? [path.join(home, '.grok/bin/grok')]
    : name === 'gemini' ? [path.join(home, '.gemini/antigravity-cli/bin/agy')] : [];
  return [env[spec.env], ...(name === 'grok' ? extra : []), ...pathCandidates,
    path.join(home, '.local/bin', spec.command), ...extra,
    `/opt/homebrew/bin/${spec.command}`, `/usr/local/bin/${spec.command}`].filter(Boolean);
}
function resolveAgentCli(tool, env = process.env) {
  return candidatePaths(tool, env).find(executable) || null;
}
function listAgentClis(env = process.env) {
  return Object.fromEntries(Object.entries(TOOLS).map(([name, spec]) => {
    const bin = resolveAgentCli(name, env);
    const selectable = spec.supported && !!bin
      && (name !== 'cursor' || cursorSummaryRouteReady(bin, env));
    return [name, { installed: !!bin, supported: spec.supported, selectable,
      default_model: spec.model || '', company: spec.company, tool_capable: spec.tool_capable === true }];
  }));
}
module.exports = { TOOLS, RETIRED_DEFAULT_MODELS, canonicalTool, currentSummaryModel, candidatePaths, resolveAgentCli,
  listAgentClis };
