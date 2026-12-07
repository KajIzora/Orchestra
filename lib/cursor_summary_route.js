'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

// --new-session-id is currently an internal Cursor Agent option. Keep the
// route closed after a vendor update until the exact session contract is
// rechecked against the new bundle and a native test.
const CURSOR_BUILD = '2026.09.26-dd393fe';
const PINNED_FILES = Object.freeze({
  'cursor-agent': '2ccc9a8e167797641448b5e5c936f006ba137a2555f117f38c5eb76a5238a233',
  'index.js': '96545e9101e059b80f87d19ad846db1ed4f325dc0ade582351664fdcfc40a237',
  '3855.index.js': 'd0a9807851d2aec4f9639bfd78af13d96b0188a2c14b41f766edb0ce32549302',
  '515.index.js': '1507f5c2bc1dc5d542e9153432fa2304cf0f20d1f27b6c0d712c1ddce9bdcd52',
  '190.index.js': '40b1f6cd5bb15197d634226c2de6054d39174038ee3300f7ed3f9c78f8fbd8da',
  '7984.index.js': '9b5b8b8321e1fe95de983554243cb41058e6a2e654dbed9bea0749e8669e3791',
  '8796.index.js': '7fc87b835b6c90285ebb15abf7b59051537dd4571dd246a40f294a7e76ddffb7',
});
const ENTERPRISE_HOOKS = '/Library/Application Support/Cursor/hooks.json';

function noEnterpriseHooks() {
  try { fs.lstatSync(ENTERPRISE_HOOKS); return false; }
  catch (error) { return error.code === 'ENOENT'; }
}

function cursorSummaryBuildReady(bin) {
  try {
    const real = fs.realpathSync(bin);
    if (path.basename(path.dirname(real)) !== CURSOR_BUILD || path.basename(real) !== 'cursor-agent') return false;
    return Object.entries(PINNED_FILES).every(([name, expected]) =>
      createHash('sha256').update(fs.readFileSync(path.join(path.dirname(real), name))).digest('hex') === expected);
  } catch { return false; }
}

function cursorSummaryRouteReady(bin, env = process.env) {
  return !!bin && !!env.HOME && cursorSummaryBuildReady(bin) && noEnterpriseHooks();
}

function cursorKeychainSecret(service) {
  const value = execFileSync('/usr/bin/security',
    ['find-generic-password', '-s', service, '-a', 'cursor-user', '-w'],
    { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  if (!value) throw new Error('Cursor credential unavailable');
  return value;
}

function createIsolatedCursorHome(tempRoot) {
  const home = path.join(tempRoot, 'cursor-home');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.chmodSync(home, 0o700);
  const accessToken = cursorKeychainSecret('cursor-access-token');
  // Cursor's memory credential store accepts CURSOR_AUTH_TOKEN. The token is
  // passed only in the owned child's environment; no keychain secret is copied
  // to a file that could survive a server crash or an unverified process stop.
  return { home, accessToken };
}

function isolatedCursorHomeClear(home, workspace, configDir) {
  const forbidden = [path.join(home, '.cursor/hooks.json'),
    path.join(home, '.cursor/managed/active-team-hooks/hooks.json'),
    path.join(home, '.claude/settings.json'),
    path.join(workspace, '.cursor/hooks.json'),
    path.join(workspace, '.claude/settings.json'),
    path.join(workspace, '.claude/settings.local.json')];
  let config;
  try { config = JSON.parse(fs.readFileSync(path.join(configDir, 'cli-config.json'), 'utf8')); }
  catch { return false; }
  if (config.teamId || config.authInfo?.teamId) return false;
  const pluginRoots = [path.join(home, '.cursor/plugins'), path.join(home, '.cursor/marketplaces'),
    path.join(home, 'Library/Application Support/Cursor/plugins')];
  return noEnterpriseHooks() && pluginRoots.every(file => {
    try { fs.lstatSync(file); return false; }
    catch (error) { return error.code === 'ENOENT'; }
  }) && forbidden.every(file => {
    try { fs.lstatSync(file); return false; }
    catch (error) { return error.code === 'ENOENT'; }
  });
}

function cursorSummaryTranscriptPath(home, sessionId) {
  try {
    const root = path.join(home, '.cursor/projects');
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(root, entry.name, 'agent-transcripts', sessionId, `${sessionId}.jsonl`);
      if (fs.existsSync(file)) return file;
    }
  } catch { /* missing or unreadable transcript fails closed */ }
  return null;
}

function cursorSummaryTranscriptPresent(home, sessionId) {
  return !!cursorSummaryTranscriptPath(home, sessionId);
}

function auditCursorSummaryTranscript(home, sessionId) {
  const file = cursorSummaryTranscriptPath(home, sessionId);
  if (!file) return { ok: false, tool_calls: null };
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) return { ok: false, tool_calls: null };
    const rows = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    const first = rows.find(row => row.role === 'user');
    const prompt = (first?.message?.content || []).map(part => part?.text || '').join('\n');
    if (!/<user_query>\s*\[orchestra-auto-context\]/i.test(prompt)
      && !prompt.startsWith('[orchestra-auto-context]')) return { ok: false, tool_calls: null };
    const toolCalls = rows.flatMap(row => Array.isArray(row.message?.content)
      ? row.message.content.filter(part => part?.type === 'tool_use' || part?.type === 'tool_result')
      : []).length + rows.filter(row => ['tool_use', 'tool_call', 'tool_result'].includes(row.type)).length;
    return { ok: toolCalls === 0, tool_calls: toolCalls };
  } catch { return { ok: false, tool_calls: null }; }
}

module.exports = { cursorSummaryBuildReady, cursorSummaryRouteReady, createIsolatedCursorHome,
  isolatedCursorHomeClear, cursorSummaryTranscriptPresent, auditCursorSummaryTranscript,
  CURSOR_BUILD, PINNED_FILES };
