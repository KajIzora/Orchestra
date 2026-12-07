'use strict';

// ChatGPT server conversations: the ChatGPT app's local thread catalog, read only.
// ~/.codex/sqlite/codex.db (earlier codex-dev.db; WAL), table local_thread_catalog, measured on ChatGPT.app
// 26.1013.40934 (2026-10-20/21). The app mirrors the account's ChatGPT server conversations there:
//   host_id 'chatgpt:<account>:<user>', source_kind 'chatgpt', thread_id = the server conversation id,
//   display_title, source_created_at / source_updated_at (epoch seconds; updated_at is the server's
//   own completion time), observation_sequence, project_id (g-p-… when the conversation is in a ChatGPT
//   project), conversation_origin ('tpp' for a Work-in-the-cloud
//   conversation, NULL for a plain Chat), chatgpt_async_status (NULL in every probe), missing_candidate.
// The row is written only at or after a turn's completion (no mid-turn row in any Work-cloud probe),
// within about a second of the server finishing while the app shows ChatGPT mode, and backfilled with
// the true updated_at when ChatGPT mode remounts after Codex mode. Work local threads ('local' host,
// app-server ids, source_kind vscode) and every other host are refused here; Codex Cloud threads are
// not in the catalog at all.
//
// The account part of host_id is never served or stored: a row carries only `account_sha256`.
//
// WHICH STORE (2026-11-11). ChatGPT.app 26.1027 created codex.db (2026-11-02) and stopped writing codex-dev.db (last
// write 2026-10-30); on both test Macs codex.db's local_thread_catalog has every selected column and the current
// chatgpt rows. The store is chosen by its record shape, not the app version: each store file present is queried, a
// store whose catalog table or a selected column is missing is passed over, and a conversation in both is served from
// the copy the server updated last (source_updated_at, then observation_sequence). A failed read of a store of that
// shape makes the whole catalog unreadable, as before.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

// The app's current store first, then the earlier one (WHICH STORE above).
const DEFAULT_DBS = () => ['codex.db', 'codex-dev.db'].map(name => path.join(os.homedir(), '.codex', 'sqlite', name));
const DEFAULT_DB = DEFAULT_DBS()[0];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HOST = /^chatgpt:[^\s'"]{1,256}$/;
const RECENT_S = 26 * 60 * 60;
const MAX_ROWS = 500;
const MAX_IDS = 200;
const MAX_TITLE = 300;

const SQL_COLUMNS = 'host_id, thread_id, display_title, source_created_at, source_updated_at, observation_sequence, '
  + 'conversation_origin, chatgpt_async_status, missing_candidate, project_id';

function catalogSql(ids, sinceS) {
  const wanted = [...new Set(ids)].filter(id => UUID.test(id)).slice(0, MAX_IDS);
  const byId = wanted.length ? ` OR thread_id IN (${wanted.map(id => `'${id}'`).join(',')})` : '';
  return `SELECT ${SQL_COLUMNS} FROM local_thread_catalog WHERE source_kind = 'chatgpt' AND host_id LIKE 'chatgpt:%' `
    + `AND (source_updated_at >= ${Math.floor(sinceS)}${byId}) ORDER BY source_updated_at DESC LIMIT ${MAX_ROWS}`;
}

function defaultQuery(dbPath, sql) {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/sqlite3', ['-readonly', '-json', `file:${dbPath}?mode=ro`, sql],
      { encoding: 'utf8', timeout: 3000, maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
        if (err) return reject(err);
        try { resolve(out.trim() ? JSON.parse(out) : []); } catch (parseErr) { reject(parseErr); }
      });
  });
}

/** One raw catalog row → a server-conversation row, or null when it is not one (foreign rows). */
function catalogRow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const host = typeof raw.host_id === 'string' ? raw.host_id : '';
  const id = typeof raw.thread_id === 'string' ? raw.thread_id : '';
  if (!HOST.test(host) || !UUID.test(id)) return null;
  if (Object.hasOwn(raw, 'source_kind') && raw.source_kind !== 'chatgpt') return null;
  const created = Number(raw.source_created_at);
  const updated = Number(raw.source_updated_at);
  if (!Number.isFinite(updated) || updated <= 0) return null;
  const origin = raw.conversation_origin == null ? '' : String(raw.conversation_origin);
  return {
    id,
    account_sha256: crypto.createHash('sha256').update(host).digest('hex'),
    title: typeof raw.display_title === 'string' ? raw.display_title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE) : '',
    created_ms: Number.isFinite(created) && created > 0 ? Math.round(created * 1000) : 0,
    updated_ms: Math.round(updated * 1000),
    sequence: Number.isInteger(raw.observation_sequence) ? raw.observation_sequence : null,
    origin: origin.slice(0, 64),
    async_status: raw.chatgpt_async_status == null ? null : raw.chatgpt_async_status,
    missing: raw.missing_candidate === 1,
    // The ChatGPT project the conversation belongs to (g-p-…), seen live 2026-10-21 on a Work-cloud row.
    project_id: typeof raw.project_id === 'string' && /^g-p-[0-9a-f]{32}$/.test(raw.project_id) ? raw.project_id : '',
  };
}

/**
 * Read-only catalog reader. `read({ ids })` returns the recent server-conversation rows plus any rows
 * for the given ids (backfill of a followed conversation), or `{ status: { available: false } }`.
 * The query is skipped while the db and its WAL are unchanged since the previous read.
 */
function createChatGptCatalogReader(options = {}) {
  const dbPaths = Array.isArray(options.dbPaths) && options.dbPaths.length ? options.dbPaths.slice()
    : options.dbPath ? [options.dbPath] : DEFAULT_DBS();
  const statFile = options.stat || (file => fs.promises.stat(file).then(st => `${st.ino}:${st.size}:${st.mtimeMs}`, () => '-'));
  const now = options.now || Date.now;
  let lastKey = null;
  let last = null;
  const unreadable = () => {
    lastKey = null;
    return { status: { available: false, error: 'catalog_unreadable' }, rows: [] };
  };

  async function read({ ids = [] } = {}) {
    let key = '';
    // An injected query answers for one store (tests); otherwise each store file present is queried.
    let queries = [options.query];
    if (!options.query) {
      const stats = await Promise.all(dbPaths.map(async file => [await statFile(file), await statFile(`${file}-wal`)]));
      const present = dbPaths.filter((_, i) => stats[i][0] !== '-');
      if (!present.length) return { status: { available: false, error: 'catalog_missing' }, rows: [] };
      key = `${stats.map(pair => pair.join('|')).join('||')}|${[...ids].sort().join(',')}`;
      if (key === lastKey && last) return last;
      queries = present.map(file => sql => defaultQuery(file, sql));
    }
    const sql = catalogSql(ids, now() / 1000 - RECENT_S);
    const readings = [];
    for (const query of queries) {
      let raw;
      try {
        raw = await query(sql);
      } catch (error) {
        if (/\bno such (table|column)\b/i.test(String(error?.message || ''))) continue;
        return unreadable();
      }
      readings.push((Array.isArray(raw) ? raw : []).map(catalogRow).filter(Boolean));
    }
    if (!readings.length) return unreadable();
    let rows = readings[0];
    if (readings.length > 1) {
      const byId = new Map();
      for (const row of readings.flat()) {
        const prior = byId.get(row.id);
        if (!prior || row.updated_ms > prior.updated_ms
          || (row.updated_ms === prior.updated_ms && (row.sequence ?? -1) > (prior.sequence ?? -1))) byId.set(row.id, row);
      }
      // The query's own order (source_updated_at DESC) across the stores.
      rows = [...byId.values()].sort((a, b) => b.updated_ms - a.updated_ms);
    }
    last = { status: { available: true, error: '' }, rows };
    lastKey = key || null;
    return last;
  }

  return { read };
}

module.exports = { createChatGptCatalogReader, catalogRow, catalogSql, DEFAULT_DB, DEFAULT_DBS };
