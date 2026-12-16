'use strict';

const path = require('node:path');
const { codexThreadTitleForRun } = require('./codex_tracker');
const { claudeTitleForTranscript } = require('./claude_tracker');
const { listDesktopWindows, cliChatCwd } = require('./lite_windows');
const { normalizeWorkspaceState, liteFocusLaunchKey } = require('./workspace_items');

const AUTO_FOCUS_ID = 'lite-auto-agent-window';
const terminalApp = /terminal|konsole|ptyxis|kitty|alacritty/i;
const chatgptApp = /chatgpt|openai/i;
const claudeApp = /claude|anthropic/i;
const isAutoItem = (item) => typeof item?.id === 'string' && item.id.startsWith(`${AUTO_FOCUS_ID}:`);
// Not the user's own pick, so a chat's reopen can replace it: a Lite focus command copied into a plain
// shell item (by a checkout whose script path differed), or a window from an earlier desktop login,
// which can never be focused again.
const isStaleItem = (item, session) => (item?.type === 'shell' && liteFocusLaunchKey(item.command) !== String(item.command || '').trim()) ||
  (item?.type === 'desktop_window' && session && item.window_session !== session);

function windowForWatch(watch, title, windows) {
  const app = (window) => `${window.app_id || ''} ${window.app_name || ''}`;
  const surface = watch.surface || 'cli';
  if (surface === 'cli' && title) {
    const folder = path.basename(String(watch.workspace_path || '').replace(/\/+$/, ''));
    const matches = windows.filter((window) => {
      if (!terminalApp.test(app(window))) return false;
      // Agents prefix a status glyph: Codex a braille spinner, Claude Code \u25d0/\u25d1/\u2733.
      const name = String(window.title || '').replace(/^[^\p{L}\p{N}\s]+\s+/u, '').replace(/^Terminal - /, '');
      return name === title || name.startsWith(`${title} | `);
    });
    return matches.find((window) => folder && String(window.title || '').endsWith(` | ${folder}`)) ||
      (matches.length === 1 && (!folder || !String(matches[0].title || '').includes(' | ')) ? matches[0] : null);
  }
  if (surface !== 'desktop') return null;
  if (watch.provider === 'codex') {
    const current = windows.find((window) => window.focused)?.workspace;
    return current == null ? null : windows.find((window) =>
      window.workspace === current && chatgptApp.test(app(window)));
  }
  if (watch.provider === 'claude' && title) {
    const matches = windows.filter((window) => {
      if (!claudeApp.test(app(window))) return false;
      const name = String(window.title || '');
      return name === title || name.startsWith(`${title} | `) || name.startsWith(`${title} - `) ||
        name.endsWith(` | ${title}`) || name.endsWith(` - ${title}`);
    });
    const folder = path.basename(String(watch.workspace_path || '').replace(/\/+$/, ''));
    return matches.find((window) => folder && String(window.title || '').endsWith(` | ${folder}`)) ||
      (matches.length === 1 ? matches[0] : null);
  }
  return null;
}

async function reconcileLiteAutoFocus(state, {
  listWindows = listDesktopWindows,
  codexTitle = codexThreadTitleForRun,
  claudeTitle = claudeTitleForTranscript,
  chatCwd = cliChatCwd,
} = {}) {
  const tasks = (state.projects || []).flatMap((project) => project.tasks || []);
  const candidates = tasks.filter((task) => {
    const watch = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
    return watch?.kind === 'ide_agent' && ['codex', 'claude'].includes(watch.provider) &&
      ['cli', 'desktop'].includes(watch.surface || 'cli') &&
      (!watch.source || watch.source === 'local') && !watch.host && !watch.remote_host;
  });
  let changed = 0;
  const eligible = new Set(candidates);
  for (const task of tasks) {
    if (eligible.has(task)) continue;
    // A manual wait set over a finished chat drops the chat binding but keeps its window: leave the
    // focus item as it was. ponytail: frozen until the task is tracked again, so a window that
    // closes meanwhile isn't swapped for "reopen chat"; retain the binding if that matters.
    if (task.status === 'waiting' && !task.watch_tracking && !task.cursor_tracking) continue;
    const items = Array.isArray(task.focus_items) ? task.focus_items : [];
    if (!items.some(isAutoItem)) continue;
    const focus = normalizeWorkspaceState(items.filter((item) => !isAutoItem(item)), []);
    task.focus_items = focus.workspace_items;
    task.focus_commands = focus.workspace_commands;
    changed++;
  }
  if (!candidates.length) return changed;
  const listed = await listWindows();
  for (const task of candidates) {
    const watch = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
    const items = Array.isArray(task.focus_items) ? task.focus_items : [];
    const stale = listed.ok && items.some((item) => !isAutoItem(item) && isStaleItem(item, listed.session));
    const manual = items.filter((item) => !isAutoItem(item) && !(stale && isStaleItem(item, listed.session)));
    const previous = items.find(isAutoItem);
    const autoId = `${AUTO_FOCUS_ID}:${watch.provider}:${watch.session_id || watch.transcript_path || ''}`;
    let title = String(task.chat_title || watch.title || '').trim();
    if (!title && watch.provider === 'codex') title = codexTitle(watch) || '';
    if (!title && watch.provider === 'claude' && watch.transcript_path) {
      title = claudeTitle(watch.transcript_path) || '';
    }
    if (title && !task.chat_title) {
      task.chat_title = title;
      task.title = title;
      watch.title = title;
      changed++;
    }
    if (!listed.ok) continue;
    const open = (listed.windows || []).some((window) =>
      window.id === previous?.window_id && window.session === previous.window_session);
    if (!stale && !manual.length && previous?.id === autoId && open) continue;
    const auto = !manual.length && !(!items.length && task.focus_commands?.length);
    const window = auto ? windowForWatch(watch, title, listed.windows || []) : null;
    // No terminal window shows a CLI chat: focus reopens it in a new terminal.
    if (!stale && auto && !window && previous?.type === 'cli_chat' && previous.id === autoId) continue;
    const cwd = auto && !window && (watch.surface || 'cli') === 'cli' && watch.session_id ? chatCwd(watch) : null;
    const reopen = cwd && { id: autoId, type: 'cli_chat', label: 'Reopen chat in a terminal',
      provider: watch.provider, session_id: watch.session_id, cwd, is_primary: false };
    if (!window && !reopen && !previous && !stale) continue;
    const next = window ? [...manual, {
      id: autoId, type: 'desktop_window', label: 'Focus agent window',
      window_id: window.id, window_session: window.session,
      app_id: window.app_id, window_title: window.title, is_primary: false,
    }] : reopen ? [...manual, reopen] : manual;
    const focus = normalizeWorkspaceState(next, []);
    task.focus_items = focus.workspace_items;
    task.focus_commands = focus.workspace_commands;
    changed++;
  }
  return changed;
}

module.exports = { AUTO_FOCUS_ID, windowForWatch, reconcileLiteAutoFocus };
