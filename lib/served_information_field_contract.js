'use strict';

// Pure field/planning contract shared by runtime capture and offline coverage.
// Runtime recording assembly must not load private bank or qualification tools.
const object = v => !!v && typeof v === 'object' && !Array.isArray(v);
const FIELD_GROUPS = Object.freeze({
  headers: ['native_title', 'surface', 'location', 'model'],
  statistics: ['effort', 'context_used', 'context_window', 'account_limits'],
  parent_feed: ['prompt', 'tools', 'notes', 'final_text', 'native_todo', 'question_payload'],
  child_lanes: ['child_identity', 'child_state', 'child_prompt', 'child_model', 'child_effort', 'child_tools', 'child_notes', 'child_final_text', 'child_gates', 'child_elapsed_waiting', 'child_tool_counts'],
  derived: ['elapsed_waiting', 'tool_counts'],
  generated: ['auto_context', 'auto_todo'],
});
const FIELDS = Object.freeze(Object.values(FIELD_GROUPS).flat());
function historicalSubsetGradingPreserved(row) {
  const subset = row?.verified_subset;
  return row?.disposition === 'verified-served' && object(subset)
    && Array.isArray(row.native_fields) && row.native_fields.length > 0
    && object(row.conditions) && object(row.future_grading)
    && ['native_fields', 'conditions', 'future_grading'].every(key =>
      require('node:util').isDeepStrictEqual(row[key], subset[key]));
}
module.exports = { FIELD_GROUPS, FIELDS, historicalSubsetGradingPreserved };
