'use strict';

const path = require('node:path');
const { assertAllowedCodexTranscriptPath, parseCodexRolloutName } = require('./codex_tracker');
const { rawEventMatchesWatch, subagentIdentityFromBody } = require('./live_turn_normalizer');

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const CHILD_FILE = new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-${UUID}(?:_${UUID})?\\.jsonl$`, 'i');

// A native Codex child wrapper names the parent session and its own agent/path.
// UUID watches already trust that authenticated hook provenance. A picker alias
// gets the same comparison only after the strict parent-alias predicate and a
// stricter, exact local child-path role check. No filesystem/attestation is read;
// original retained hooks and watch fields reproduce this decision in replay.
function codexAliasChildHookMatchesWatch(body, wt) {
  if (!body || !wt || typeof wt.session_id !== 'string' || !wt.session_id.startsWith('rollout-')) return false;
  const child = subagentIdentityFromBody(body);
  const parent = parseCodexRolloutName(wt.session_id);
  if (!child || !parent || child.id.toLowerCase() === parent.thread_id) return false;
  for (const key of ['agent_id', 'subagent_id', 'subagentId']) {
    if (Object.hasOwn(body, key) && body[key] != null && body[key] !== ''
      && (typeof body[key] !== 'string' || body[key] !== child.id)) return false;
  }
  const paths = ['transcript_path', 'transcriptPath'].filter(key => Object.hasOwn(body, key));
  if (!paths.length || paths.some(key => typeof body[key] !== 'string' || !body[key]
    || /[\0\r\n]/.test(body[key]) || body[key] !== body[paths[0]])) return false;
  if (wt.source === 'ssh') return false;
  const childPath = body[paths[0]], basename = path.basename(childPath);
  if (!CHILD_FILE.test(basename) || parseCodexRolloutName(basename)?.thread_id !== child.id.toLowerCase()) return false;
  try {
    if (!path.isAbsolute(childPath) || assertAllowedCodexTranscriptPath(childPath) !== childPath) return false;
  } catch { return false; }
  // Comparison view only: this calls the existing parent alias/host/source and
  // conflicting-native-ID checks. Never normalize or overwrite the consumed
  // body, watch, served session key or recording binding digest.
  const parentComparison = { ...body };
  for (const key of paths) parentComparison[key] = wt.transcript_path;
  return rawEventMatchesWatch('codex', parentComparison, wt);
}

module.exports = { codexAliasChildHookMatchesWatch };
