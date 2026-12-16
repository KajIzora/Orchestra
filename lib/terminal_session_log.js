'use strict';

/*
 * Linux pull source for §3.1 terminal output capture. GNOME Terminal (VTE) exposes no way to read
 * a tab's text, so scripts/lite-terminal-capture.bash runs each new terminal shell under util-linux
 * `script`, which appends everything the terminal shows to <dir>/<shell pid>-<epoch>.log. A linked
 * process is matched to its log through its parent chain in /proc (readable for a root-owned `sudo`
 * child too), and the log's tail is rendered into the same snapshot text the Terminal.app scrape
 * returns, so diffSnapshot does the rest.
 *
 * Retention (pruneSessionLogs): a log a task's watch has read is kept until that task is deleted or
 * relinked; any other log is emptied after 15 idle minutes or past 10 MB, and deleted once its
 * terminal has closed. `script -a` appends (O_APPEND), so emptying a live log is safe.
 */

const fs = require('node:fs');
const path = require('node:path');

const TAIL_BYTES = 64 * 1024;
const IDLE_TRUNCATE_MS = 15 * 60 * 1000;
const MAX_UNWATCHED_BYTES = 10 * 1024 * 1024;
const LOG_NAME = /^(\d+)-\d+\.log$/;

const ALT_SCREEN_NOTE = '⛶ full-screen program — live output hidden';
const ALT_ENTER = /\x1b\[\?(?:1049|1047|47)h/;
const ALT_EXIT = /\x1b\[\?(?:1049|1047|47)l/;
const ALT_BLOCK = /\x1b\[\?(1049|1047|47)h[\s\S]*?\x1b\[\?\1l/g;
const ESCAPES = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[()][0-9A-Za-z]|\x1b[=>]/g;

// Walk pid → ppid (bounded) to the `script` process recording this terminal; its argv names the log.
function findSessionLog(pid, { dir, procRoot = '/proc' } = {}) {
  if (!dir) return null;
  const logDir = path.resolve(dir);
  let n = Number(pid);
  for (let depth = 0; depth < 16 && Number.isSafeInteger(n) && n > 1; depth++) {
    let argv, stat;
    try {
      argv = fs.readFileSync(`${procRoot}/${n}/cmdline`, 'utf8').split('\0');
      stat = fs.readFileSync(`${procRoot}/${n}/stat`, 'utf8');
    } catch {
      return null;
    }
    if (path.basename(argv[0]) === 'script') {
      const log = argv.find((a) => path.dirname(a) === logDir && LOG_NAME.test(path.basename(a)));
      if (log) return log;
    }
    n = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]); // "pid (comm) state ppid …"
  }
  return null;
}

// Raw terminal bytes → what the screen showed, line by line. `\r` redraws (progress bars) keep the
// last state, backspaces erase, full-screen programs collapse to one marker. The unterminated last
// line is returned apart as `partial`: it is still being written.
function renderLog(raw) {
  let s = String(raw).replace(ALT_BLOCK, '');
  const exit = s.search(ALT_EXIT), enter = s.search(ALT_ENTER);
  if (exit >= 0 && (enter < 0 || exit < enter)) s = s.slice(exit); // tail began inside a full-screen program
  const open = s.search(ALT_ENTER);
  if (open >= 0) s = `${s.slice(0, open)}\n${ALT_SCREEN_NOTE}\n`;
  const lines = s.replace(ESCAPES, '').split('\n').map((line) => {
    const segments = line.replace(/\r+$/, '').split('\r');
    let text = segments[segments.length - 1];
    while (/[^\x08]\x08/.test(text)) text = text.replace(/[^\x08]\x08/g, '');
    return text;
  }).filter((line) => !/^Script (?:started|done) on /.test(line));
  const partial = (lines.pop() || '').trim();
  return { text: lines.join('\n'), partial };
}

/** Read and render the tail of the terminal log recording `pid`, or null. Never rejects. */
async function readTerminalLog(pid, { dir, procRoot } = {}) {
  const file = findSessionLog(pid, { dir, procRoot });
  if (!file) return null;
  let fh;
  try {
    fh = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const info = await fh.stat();
    if (!info.isFile()) return null;
    const { size } = info;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    let raw = buf.toString('utf8');
    if (start > 0) raw = raw.slice(raw.indexOf('\n') + 1); // first line is cut mid-way
    return { app: 'terminal_log', path: file, ...renderLog(raw) };
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/** Apply the retention rules above to every log in `dir`; `keep` holds watched log paths. */
// ponytail: a kept log has no size cap; a watched terminal reused for days grows until its task goes.
async function pruneSessionLogs(keep, { dir, now = Date.now(), procRoot = '/proc' } = {}) {
  let names;
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const m = LOG_NAME.exec(name);
    const file = path.join(path.resolve(dir), name);
    if (!m || keep.has(file)) continue;
    try {
      if (!fs.existsSync(`${procRoot}/${m[1]}`)) {
        await fs.promises.unlink(file);
        continue;
      }
      const handle = await fs.promises.open(file, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const st = await handle.stat();
        if (st.isFile() && st.size && (now - st.mtimeMs >= IDLE_TRUNCATE_MS || st.size > MAX_UNWATCHED_BYTES)) {
          await handle.truncate(0);
        }
      } finally {
        await handle.close();
      }
    } catch {
      /* a log vanishing mid-pass is fine */
    }
  }
}

module.exports = { findSessionLog, renderLog, readTerminalLog, pruneSessionLogs, ALT_SCREEN_NOTE, IDLE_TRUNCATE_MS, MAX_UNWATCHED_BYTES };
