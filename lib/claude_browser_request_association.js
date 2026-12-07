'use strict';
const FIELDS = ['claude_tool_source_epoch', 'claude_tool_request_id', 'claude_tool_request_started_at'];
const id = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value);
// These values come from one native HTTP tee's collector. The clock is that
// collector's observed request start, never a provider-stated timestamp or a join
// inferred from a nearby DOM prompt. DOM bodies cannot supply this association.
function claudeRequestAssociation(entry, expectedCid) {
  if (entry?.provider !== 'claude' || entry.source !== 'stream' || entry.conversation_id !== expectedCid
    || !id(entry.claude_tool_source_epoch) || !id(entry.claude_tool_request_id)
    || !Number.isFinite(entry.claude_tool_request_started_at) || entry.claude_tool_request_started_at <= 0) return null;
  return { browser_claude_request_bound: true, browser_stream_source: 'stream',
    claude_tool_source_epoch: entry.claude_tool_source_epoch,
    claude_tool_request_id: entry.claude_tool_request_id,
    claude_tool_request_started_at: entry.claude_tool_request_started_at };
}
const hasClaudeRequestAssociation = entry => FIELDS.some(field => Object.prototype.hasOwnProperty.call(entry || {}, field));
const associationKey = association => association ? JSON.stringify(FIELDS.map(field => association[field])) : '';
module.exports = { FIELDS, claudeRequestAssociation, hasClaudeRequestAssociation, associationKey };
