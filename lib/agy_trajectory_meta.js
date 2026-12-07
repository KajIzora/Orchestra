'use strict';

/*
 * agy_trajectory_meta.js — which `trajectory_meta` row of an Antigravity (AGY) conversation DB is the
 * conversation's own, for every reader that identifies the conversation by that row.
 *
 * Native facts (agy lane DBLOCK diagnosis, 2026-11-24, census of the 492 CLI conversation DBs on the capture
 * host): the CLI writes exactly one row per conversation, trajectory_type 4 and source 17 (CLI), roots and
 * sub-agent children alike. A native Antigravity hub (a leftover `agy --hub`, and the desktop app's own hub
 * in 2.26 and 2.29) watches the CLI's conversations folder and opens each new conversation DB as a second
 * writer a few milliseconds after the CLI creates it. When it gets there first it writes a placeholder row
 * of its own beside the CLI's: same cascade_id, another trajectory_id, trajectory_type 0, source 0
 * (CORTEX_TRAJECTORY_SOURCE_UNSPECIFIED). Seen: 4 DBs with both rows (placeholder first in 3, last in 1;
 * the CLI kept working normally in the conversations that started), 10 with the placeholder alone (each
 * with a `<C>.pb` beside it: the CLI lost the race and kept the conversation in its proto store, see
 * agyDbProtoStore in lib/agy_db_sidecars.js).
 *
 * The rule (agyOwnTrajectoryMetaRow): a hub placeholder (trajectory_type 0 AND source 0, both integers) is
 * not a claim to the conversation and is ignored; of the other rows there must be exactly one, and its source
 * must be one the reader serves (17 the CLI; 1 / 19 the app; 22 the Cursor plug-in hub; see
 * AGY_TRAJECTORY_SOURCE in lib/agy_frontend.js). Refusals, each with the false state it prevents:
 *   foreign-conversation-row  a row (placeholder included) names another cascade_id: the DB is not this
 *                             conversation's, so its steps would be served as another conversation's facts.
 *   no-own-row                no row but placeholders (or none at all): nothing the frontend wrote says the
 *                             DB is its record of this conversation (the proto-store case), so its empty
 *                             tables would be served as "nothing happened".
 *   several-own-rows          two rows both claim the conversation (two source-17 rows, a 17 and a 1): which
 *                             trajectory the steps belong to, and which frontend owns it, is unknown.
 *   unknown-source            the one own row's source is not one this reader serves: another frontend's
 *                             conversation (or a source never seen) would be served as this frontend's.
 */

const AGY_HUB_PLACEHOLDER_TRAJECTORY_TYPE = 0;
const AGY_HUB_PLACEHOLDER_SOURCE = 0;
const AGY_CLI_TRAJECTORY_SOURCE = 17;

/** True for a native hub's placeholder row: trajectory_type 0 and source 0, both integers as sqlite3 -json gives them. */
function isAgyHubPlaceholderRow(row) {
  return !!row && typeof row === 'object'
    && row.trajectory_type === AGY_HUB_PLACEHOLDER_TRAJECTORY_TYPE && row.source === AGY_HUB_PLACEHOLDER_SOURCE;
}

/**
 * The conversation's own trajectory_meta row, by what the rows say (see the header).
 * @param {Array<object>} rows  trajectory_meta rows (at least `trajectory_type` and `source`; `cascade_id` when
 *   `conversationId` is given). A row read without its trajectory_type column is never a placeholder.
 * @param {{ conversationId?: string, sources?: number[] }} [options] conversationId: every row must name it;
 *   sources: the own sources this reader serves (absent: any source; the caller judges it).
 * @returns {{ row: object, placeholders: number } | { refused: string }}
 */
function agyOwnTrajectoryMetaRow(rows, { conversationId, sources } = {}) {
  if (!Array.isArray(rows)) return { refused: 'unreadable' };
  if (conversationId !== undefined && rows.some(r => !r || r.cascade_id !== conversationId)) return { refused: 'foreign-conversation-row' };
  const own = rows.filter(r => !isAgyHubPlaceholderRow(r));
  if (!own.length) return { refused: 'no-own-row' };
  if (own.length > 1) return { refused: 'several-own-rows' };
  if (Array.isArray(sources) && !sources.includes(own[0].source)) return { refused: 'unknown-source' };
  return { row: own[0], placeholders: rows.length - 1 };
}

module.exports = {
  AGY_HUB_PLACEHOLDER_TRAJECTORY_TYPE,
  AGY_HUB_PLACEHOLDER_SOURCE,
  AGY_CLI_TRAJECTORY_SOURCE,
  isAgyHubPlaceholderRow,
  agyOwnTrajectoryMetaRow,
};
