'use strict';

const fs = require('node:fs');
const { AGY_TRAJECTORY_SOURCE } = require('./agy_frontend');
const { agyOwnTrajectoryMetaRow } = require('./agy_trajectory_meta');

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const AGY_APP_PARENT_TRAJECTORY_SOURCES = Object.freeze([AGY_TRAJECTORY_SOURCE.CASCADE_CLIENT, AGY_TRAJECTORY_SOURCE.AGENT_API]);
const AGY_APP_CHILD_TRAJECTORY_SOURCES = Object.freeze([...AGY_APP_PARENT_TRAJECTORY_SOURCES, AGY_TRAJECTORY_SOURCE.SUBAGENT]);

function fileStamp(file) {
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || fs.realpathSync(file) !== file) return null;
    const identity = [stat.dev, stat.ino, stat.birthtimeNs, stat.mode, stat.uid, stat.gid].map(String).join(':');
    return { identity, revision: [identity, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':') };
  } catch (err) { return err?.code === 'ENOENT' ? undefined : null; }
}

/** Read before and after authority-bearing queries. Only an unchanged signature can authorize their rows. */
function appPermissionDbStamp(db) {
  // A rollback writer can spill uncommitted pages into the main file. Refuse
  // before reading and before accepting the result, including an empty journal.
  if (fileStamp(db + '-journal') !== undefined) return null;
  const main = fileStamp(db), wal = fileStamp(db + '-wal'), shm = fileStamp(db + '-shm');
  if (!main || wal === null || shm === null || wal && !shm) return null;
  // SHM read marks do not change committed content. Verify that the same SHM
  // file stayed in place without treating its read-mark writes as revisions.
  return { identity: main.identity, signature: JSON.stringify([main.revision, wal?.revision, shm?.identity]) };
}

function readAppPermissionDbRows(readRows, db, sql, maxBuffer) {
  return readRows(db, sql, { timeoutMs: 600, maxBuffer, allowImmutableFallback: false, checkpointedImmutable: true });
}

async function readAppPermissionTrajectorySource(readRows, db, conversationId, sources) {
  if (!UUID.test(conversationId)) return false;
  const rows = await readAppPermissionDbRows(readRows, db,
    'SELECT * FROM trajectory_meta LIMIT 5;', 64 * 1024);
  return rows?.length < 5 && !!agyOwnTrajectoryMetaRow(rows, { conversationId, sources }).row;
}

module.exports = {
  AGY_APP_PARENT_TRAJECTORY_SOURCES, AGY_APP_CHILD_TRAJECTORY_SOURCES,
  appPermissionDbStamp, readAppPermissionDbRows, readAppPermissionTrajectorySource,
};
