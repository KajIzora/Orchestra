const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const { resolveDataDir } = require('./data_dir');

const DEFAULT_STATE = { version: 1, projects: [] };
const WRITE_DEBOUNCE_MS = 200;

let state = null;
let writeTimer = null;
let dirty = false;
let writingPromise = null;
// O45 (lib/file_access_watchdog.js): when asynchronous file calls stop being carried out, the board is
// saved with synchronous calls instead. Every copy of the board taken for a save is numbered, so a stuck
// asynchronous save that wakes up later never puts an older copy over a newer synchronous one.
let copiesTaken = 0;
let newestSaved = 0; // the number of the newest copy known to be in data.json
let writesStarted = 0;
let writeInFlight = null; // { seq } of the asynchronous save running now, for the watchdog
let syncWrites = false; // after file access stopped: every save is synchronous

function getPaths() {
  const DATA_DIR = resolveDataDir();
  return {
    DATA_DIR,
    DATA_FILE: path.join(DATA_DIR, 'data.json'),
    CONFIG_FILE: path.join(DATA_DIR, 'config.json'),
  };
}

async function ensureDir() {
  const { DATA_DIR } = getPaths();
  await fsp.mkdir(DATA_DIR, { recursive: true });
}

async function load() {
  const { DATA_FILE } = getPaths();
  await ensureDir();
  try {
    const raw = await fsp.readFile(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.projects)) {
      throw new Error('Malformed data.json: missing projects array');
    }
    state = parsed;
  } catch (err) {
    if (err.code === 'ENOENT') {
      state = JSON.parse(JSON.stringify(DEFAULT_STATE));
      await writeNow();
      return state;
    }
    const backupPath = `${DATA_FILE}.corrupt-${Date.now()}`;
    try {
      await fsp.rename(DATA_FILE, backupPath);
      console.error(`[storage] data.json was corrupt (${err.message}); backed up to ${backupPath}`);
    } catch (renameErr) {
      console.error(`[storage] data.json was corrupt and could not be backed up: ${renameErr.message}`);
    }
    state = JSON.parse(JSON.stringify(DEFAULT_STATE));
    await writeNow();
  }
  return state;
}

function isLoaded() {
  return state !== null;
}

function getState() {
  if (!state) throw new Error('Storage not initialized; call load() first');
  return state;
}

async function writeOnce() {
  const { DATA_FILE } = getPaths();
  const write = { seq: ++writesStarted };
  writeInFlight = write;
  try {
    if (!syncWrites) await ensureDir();
    // File access stopped while this save waited its turn: save synchronously instead. An asynchronous
    // copy taken now would mark the board saved while its write may not land before a quit (the exit
    // after a stall ends by signal and does not wait for it).
    if (syncWrites) return flushSync();
    const tmp = `${DATA_FILE}.tmp`;
    const data = JSON.stringify(state, null, 2);
    const copy = ++copiesTaken;
    // This snapshot covers every save() so far; a save() during the write marks it dirty again.
    dirty = false;
    try {
      await fsp.writeFile(tmp, data, 'utf8');
      // flushSync() saved a newer copy while this one waited: leave data.json to it.
      if (newestSaved > copy) {
        await fsp.unlink(tmp).catch(() => {});
        return;
      }
      await fsp.rename(tmp, DATA_FILE);
      newestSaved = Math.max(newestSaved, copy);
    } catch (err) {
      dirty = true;
      throw err;
    }
  } finally {
    if (writeInFlight === write) writeInFlight = null;
  }
}

// Writes run one at a time: each waits for the previous one (all share data.json.tmp) and then
// snapshots the current state, so the last state wins.
function writeNow() {
  const run = (writingPromise || Promise.resolve()).catch(() => {}).then(writeOnce);
  writingPromise = run;
  return run;
}

function save() {
  dirty = true;
  if (writeTimer) clearTimeout(writeTimer);
  writeTimer = setTimeout(() => {
    writeTimer = null;
    if (syncWrites) {
      try { flushSync(); } catch (err) { console.error('[storage] write failed:', err); }
      return;
    }
    writeNow().catch((err) => {
      console.error('[storage] write failed:', err);
    });
  }, WRITE_DEBOUNCE_MS);
}

async function flush() {
  if (writeTimer) {
    clearTimeout(writeTimer);
    writeTimer = null;
  }
  // After file access stopped, an asynchronous save may never finish: never wait on it.
  if (syncWrites) {
    if (dirty) flushSync();
    return;
  }
  if (!dirty && writingPromise) await writingPromise.catch(() => {});
  if (dirty) await writeNow();
}

// Saves the board with synchronous calls, which do not wait on the worker threads asynchronous file
// calls use (O45). It writes its own temporary file first. Only once that is written does it remove the
// asynchronous writer's, so a stuck rename that is carried out later finds nothing to move, and then
// moves its own into place; on a full disk its write fails first and leaves the other file alone, which
// may still land. A stuck write that finishes later sees a newer copy saved and leaves data.json alone
// (writeOnce). Throws when the save fails.
function flushSync() {
  const current = getState();
  const { DATA_DIR, DATA_FILE } = getPaths();
  if (writeTimer) {
    clearTimeout(writeTimer);
    writeTimer = null;
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${DATA_FILE}.sync-tmp`;
  const copy = ++copiesTaken;
  dirty = false;
  try {
    try {
      fs.writeFileSync(tmp, JSON.stringify(current, null, 2), 'utf8');
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* the next save writes it again */ }
      throw err;
    }
    fs.rmSync(`${DATA_FILE}.tmp`, { force: true });
    fs.renameSync(tmp, DATA_FILE);
  } catch (err) {
    dirty = true;
    throw err;
  }
  newestSaved = Math.max(newestSaved, copy);
}

// From now on every save is synchronous (used once file access stopped).
function useSyncWrites() {
  syncWrites = true;
}

// The asynchronous save running now, as { seq } (a new number per save), or null.
function pendingWrite() {
  return writeInFlight ? { seq: writeInFlight.seq } : null;
}

async function writeConfig(config) {
  const { CONFIG_FILE } = getPaths();
  await ensureDir();
  const tmp = `${CONFIG_FILE}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(config, null, 2), 'utf8');
  await fsp.rename(tmp, CONFIG_FILE);
}

module.exports = {
  getPaths,
  get DATA_DIR() {
    return getPaths().DATA_DIR;
  },
  get DATA_FILE() {
    return getPaths().DATA_FILE;
  },
  get CONFIG_FILE() {
    return getPaths().CONFIG_FILE;
  },
  load,
  save,
  flush,
  flushSync,
  useSyncWrites,
  pendingWrite,
  getState,
  isLoaded,
  writeConfig,
};
