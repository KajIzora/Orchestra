'use strict';

// Read-only validation of the app's own production trace (lib/production_recording.js): exact
// row order, hashes, task identity and closed status. It grants no source or replay authority.
// Runtime modules that turn a trace into a typed component use this reader directly, so the
// app's require closure does not include the recording/replay grading machinery.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const hash = value => createHash('sha256').update(value).digest('hex');
const registeredHeaderFields = row => Object.hasOwn(row.payload || {}, 'registered_task_header')
  ? { registered_task_header: require('./claude_registered_title_recording').validate(row.payload.registered_task_header,row.payload.row) } : {};
const publicationClockFields = row => Object.hasOwn(row.payload || {}, 'publication_clock')
  ? { publication_clock: require('./feed_publication_clock').validatePublicationClock(row.payload.publication_clock, row.observed_at_ms) } : {};

/**
 * W44: the trace's recorded task identities: [task_id] for the original single-task trace, or the explicit
 * set (two or more distinct ids, ORCHESTRA_RECORDING_TASK_IDS) of a parallel mechanism capture. Throws on a
 * status that names both forms, neither, or a malformed set.
 */
function traceTaskIds(status) {
  const single = Object.hasOwn(status || {}, 'task_id'), set = Object.hasOwn(status || {}, 'task_ids');
  assert(single !== set, 'a trace status names exactly one task identity form');
  if (single) return [status.task_id];
  const ids = status.task_ids;
  assert(Array.isArray(ids) && ids.length >= 2 && ids.every(id => typeof id === 'string' && id) && new Set(ids).size === ids.length,
    'a task-set trace names two or more distinct tasks');
  return [...ids];
}
const isTaskSetTrace = status => Object.hasOwn(status || {}, 'task_ids');

// A recording may keep selected rows from an original app trace. Its
// ordinals can have gaps, but roles cannot reuse an ordinal or reorder its
// observation clock. Native acquisition clocks are separate from this order.
function validateRetainedTraceOrder(rows) {
  let priorSeq = 0, priorAt = -Infinity;
  for (const row of [...rows].sort((a, b) => a.app_trace_seq - b.app_trace_seq)) {
    assert(Number.isSafeInteger(row.app_trace_seq) && row.app_trace_seq > priorSeq,
      'Retained app trace must have unique positive ordinals');
    assert(Number.isSafeInteger(row.t_ms) && row.t_ms >= priorAt,
      'Retained app trace observation clock regressed in ordinal order');
    priorSeq = row.app_trace_seq;
    priorAt = row.t_ms;
  }
}

function readProductionTrace(text, status, { cloudSettings = false } = {}) {
  assert.equal(status?.version, 1);
  const owned = isTaskSetTrace(status) ? new Set(traceTaskIds(status)) : null;
  assert.equal(status.closed, true, 'capture must be closed');
  assert.equal(status.complete, true, 'capture must be complete');
  assert.equal(status.error, null);
  assert.equal(Buffer.byteLength(text), status.bytes, 'original trace byte count');
  assert(text.endsWith('\n'), 'truncated final record');
  const rows = text.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.length, status.rows);
  assert(rows.length > 0);
  let previous = -Infinity;
  for (let i = 0; i < rows.length; i++) {
    const { sha256, ...body } = rows[i];
    assert.equal(body.version, 1); assert.equal(body.seq, i + 1, 'contiguous app observation order');
    assert.equal(hash(JSON.stringify(body)), sha256, 'original row hash');
    if (owned) {
      // A task-set trace: every row is one of the set's own tasks, and its payload names that same task.
      assert(owned.has(body.task_id), 'row of a task outside the recorded set');
      assert.equal(body.payload?.task_id, body.task_id);
    } else {
      assert.equal(body.task_id, status.task_id);
      assert.equal(body.payload?.task_id, status.task_id);
    }
    assert(Number.isSafeInteger(body.observed_at_ms) && body.observed_at_ms >= previous,
      'app observation clock regressed');
    previous = body.observed_at_ms;
    if (Object.hasOwn(body.payload || {}, 'registered_task_header')) {
      assert.equal(body.kind,'served-row','registered header belongs to served-row only');
      registeredHeaderFields(body);
    }
    if (Object.hasOwn(body.payload || {}, 'publication_clock')) {
      const nativeSource = body.kind === 'retained-source-input' && (
        body.payload.source_kind === 'claude-cli-session-crons' && body.payload.input?.source === 'claude-cli-session-crons'
        || cloudSettings && body.payload.source_kind === 'claude-cloud-visible-settings-recording-v1');
      assert(body.kind === 'served-row' || nativeSource, 'publication clock belongs to a supported publication role');
      publicationClockFields(body);
    }
  }
  assert.equal(rows.at(-1).sha256, status.last_sha256);
  assert(!rows.some(row=>row.kind==='background-native-source' && row.payload?.source_kind===require('./codex_plugin_question_interruption').KIND), 'UnsupportedCodexPluginQuestionInterruptionReplay: actual-factory mapper required');
  assert(!rows.some(row=>row.payload?.source_kind===require('./claude_desktop_local_stats_component').KIND),'UnsupportedDesktopLocalStatsReplay: explicit component API required');
  assert(cloudSettings || !rows.some(row=>row.payload?.source_kind==='claude-cloud-visible-settings-recording-v1'),
    'Cloud desktop settings requires explicit component replay');
  return rows;
}

module.exports = { readProductionTrace, traceTaskIds, isTaskSetTrace, registeredHeaderFields, publicationClockFields, validateRetainedTraceOrder };
