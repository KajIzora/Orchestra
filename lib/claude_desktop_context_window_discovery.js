'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readOwnedNativeFile } = require('./claude_desktop_context_window_source');
const GUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
// Desktop rotates main.log around 10 MiB and can finish a row before rotating.
// Read the entire active file so two mappings for a session still cause refusal.
const MAX_MAIN_LOG_BYTES = 12 * 1024 * 1024;

// Native main.log supplies the outer→SDK join. Only the selected outer session
// file is opened; directory traversal reads account/org directory names, never
// account settings, credentials or other session files.
function discoverClaudeDesktopContextSource({ home, native, process: sdk, watches,
  nativeConfigHome = path.join(home || '', '.claude') } = {}) {
  try {
    if (!path.isAbsolute(home || '') || !GUID.test(native?.id) || native.surface !== 'desktop'
      || !Array.isArray(watches)) return [];
    const chosen = watches.map(entry => entry?.watch || entry).filter(watch => watch?.kind === 'ide_agent'
      && watch.provider === 'claude' && watch.surface === 'claude-code-desktop' && watch.source !== 'ssh'
      && !watch.host && !watch.remote_host && watch.session_id === native.id);
    if (chosen.length !== 1 || !path.isAbsolute(chosen[0].transcript_path || '')) return [];
    const expectedTranscript = path.join(nativeConfigHome, 'projects', native.cwd.replace(/[^A-Za-z0-9]/g, '-'), native.id + '.jsonl');
    if (chosen[0].transcript_path !== expectedTranscript) return [];
    const log = readOwnedNativeFile(path.join(home, 'Library/Logs/Claude/main.log'), MAX_MAIN_LOG_BYTES);
    if (!log) return [];
    let outer = null;
    for (const line of log.bytes.toString('utf8').split('\n')) {
      const match = /Mapping internal session (local_[a-f0-9-]{36}) to CLI session ([a-f0-9-]{36})$/.exec(line);
      if (match && (!GUID.test(match[1].slice(6)) || !GUID.test(match[2]))) return [];
      if (match?.[2] === native.id) { if (outer && outer !== match[1]) return []; outer = match[1]; }
    }
    if (!outer) return [];
    const root = path.join(home, 'Library/Application Support/Claude/claude-code-sessions'), candidates = [];
    const accounts = fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && GUID.test(entry.name));
    if (accounts.length > 64) return [];
    for (const account of accounts) {
      const accountPath = path.join(root, account.name);
      const orgs = fs.readdirSync(accountPath, { withFileTypes: true }).filter(entry => entry.isDirectory() && GUID.test(entry.name));
      if (orgs.length > 64) return [];
      for (const org of orgs) {
        const sessionPath = path.join(accountPath, org.name, outer + '.json');
        if (fs.existsSync(sessionPath)) candidates.push(sessionPath);
      }
    }
    if (candidates.length !== 1) return [];
    return [{ sdk_pid: sdk.pid, sdk_process_start: sdk.process_start, sdk_session_id: native.id,
      native_version: native.version, cwd: native.cwd, root: native.root, remote_host: '',
      session_path: candidates[0], transcript_path: chosen[0].transcript_path, desktop_session_id: outer }];
  } catch { return []; }
}

module.exports = { discoverClaudeDesktopContextSource };
