'use strict';

/*
 * grok_origin.js — classify GROK-ORIGIN hook posts arriving on the claude tap.
 * (The cursor hook route this also guarded was removed in the scope cut; the history below keeps
 * its original wording.)
 *
 * grok 0.2.93 scans ~/.claude/settings.json and ~/.cursor/hooks.json by default and RUNS the
 * Orchestra hook forwarders from grok sessions (ReconPlaybook §7 "Vendor-compat contamination");
 * the documented kill-switch env vars are ignored by the runtime hook engine, so any grok launch
 * outside the fake-HOME shim POSTs grok-shaped payloads to /api/claude-hooks/event and
 * /api/cursor-hooks/event. Those payloads must NEVER ingest as claude/cursor state:
 * claude_hook_store.normalizeEventName already reads the camelCase `hookEventName` key, so a grok
 * `stop`/`user_prompt_submit` would otherwise parse as a real claude Stop/UserPromptSubmit and
 * drive snapshots, pickers and the raw hook tap.
 *
 * DETECTION (all three signals verified against the R2a capture,
 * docs/TestingFrameworkUpdate/FinalSteps/LiveFeed/grok/evidence/hook_capture_payloads.jsonl):
 *   1. the event name rides ONLY the camelCase `hookEventName` key (claude sends hook_event_name;
 *      cursor sends hook_event_name/event_name) with a snake_case value ('session_start',
 *      'user_prompt_submit', 'pre_tool_use', 'stop', …);
 *   2. corroborated by EITHER a UUIDv7 session id (grok session ids are time-ordered v7; claude/
 *      cursor ids are v4) OR a transcript path under a .grok state dir
 *      (~/.grok/sessions/<group>/<sid>/updates.jsonl).
 * Requiring the corroboration keeps a hypothetical future claude/cursor build that legitimately
 * switches to camelCase keys from being mis-dropped.
 *
 * grok 1.0.x (live 2026-10-21, grok 1.0.62) still runs the claude/cursor forwarders by default
 * (GROK_CLAUDE_HOOKS_ENABLED / GROK_CURSOR_HOOKS_ENABLED=false or [compat.*] hooks = false now stop
 * it), but its payload is DUAL-SPELLED: `hook_event_name` ('UserPromptSubmit') AND `hookEventName`
 * ('user_prompt_submit') naming the same event, `session_id` AND `sessionId`, `transcript_path` AND
 * `transcriptPath`, plus `workspaceRoot`. Rule 1 above refuses any body with a snake_case name, so
 * those posts ingested as claude state (the grok session showed in the claude picker). The 1.0.x
 * rule: both name keys present and naming the same event, plus a camelCase `sessionId`,
 * corroborated by the same UUIDv7 / .grok-path evidence. Claude and cursor never send
 * `sessionId`/`hookEventName` and use v4 ids.
 *
 * grok 2.0.9 (unified build, live 2026-12-04) keeps the dual spelling but its session ids are v4,
 * and SessionStart / UserPromptSubmit carry no transcript path, so neither corroboration held and
 * those two events ingested as claude state (a phantom claude session per grok TUI run). Every
 * grok body of every version carries the camelCase `workspaceRoot`, which claude (snake_case only)
 * and cursor (`workspace_roots`) never send, so it corroborates the dual-spelled rule too.
 * TRADEOFF: unlike the v7 id and the .grok path, this is not grok-only evidence but a key claude
 * does not send today. A future claude build that added hookEventName, sessionId AND workspaceRoot
 * aliases would have every hook dropped (one warning per session in the log). It is checked only
 * after both name spellings agree and both session id spellings agree.
 */

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const GROK_STATE_PATH_RE = /[\\/]\.grok[\\/]/;
// grok hook event names observed in 0.2.93 (snake_case values on the camelCase key).
const GROK_EVENT_NAME_RE = /^[a-z]+(?:_[a-z]+)*$/;

function hasGrokCorroboration(body) {
  const sid = typeof body.sessionId === 'string' ? body.sessionId.trim()
    : typeof body.session_id === 'string' ? body.session_id.trim() : '';
  if (UUID_V7_RE.test(sid)) return true;
  const transcript = typeof body.transcriptPath === 'string' ? body.transcriptPath
    : typeof body.transcript_path === 'string' ? body.transcript_path : '';
  return GROK_STATE_PATH_RE.test(String(transcript || ''));
}

// grok 1.0.x dual-spelled payloads (see the header).
const snakeCase = (name) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

function isGrokDualSpelledHookBody(body) {
  const camel = typeof body.hookEventName === 'string' ? body.hookEventName.trim() : '';
  const snake = typeof body.hook_event_name === 'string' ? body.hook_event_name.trim() : '';
  // Both spellings present and naming the same event ('Stop'/'stop', 'UserPromptSubmit'/'user_prompt_submit').
  if (!camel || !snake || (camel !== snake && snakeCase(camel) !== snakeCase(snake))) return false;
  if (typeof body.sessionId !== 'string' || !body.sessionId.trim()) return false;
  if (typeof body.session_id === 'string' && body.session_id.trim() && body.session_id.trim() !== body.sessionId.trim()) return false;
  if (typeof body.workspaceRoot === 'string' && body.workspaceRoot.trim()) return true;
  return hasGrokCorroboration(body);
}

function isGrokOriginHookBody(body) {
  if (!body || typeof body !== 'object') return false;
  if (isGrokDualSpelledHookBody(body)) return true;
  const camel = typeof body.hookEventName === 'string' ? body.hookEventName.trim() : '';
  if (!camel || !GROK_EVENT_NAME_RE.test(camel)) return false;
  // A real claude/cursor payload carries its own snake_case name key — never classify those.
  if (typeof body.hook_event_name === 'string' && body.hook_event_name.trim()) return false;
  if (typeof body.event_name === 'string' && body.event_name.trim()) return false;
  return hasGrokCorroboration(body);
}

// One log line per (tap, grok session) — a single grok turn fires many hooks and the point of the
// line is the AUDIT TRAIL (which sessions leaked), not a per-event firehose. Bounded set.
const LOGGED_MAX = 200;
const logged = new Set();

function logGrokOriginOnce(tap, body, logFn = console.warn) {
  const sid =
    (typeof body?.sessionId === 'string' && body.sessionId) ||
    (typeof body?.session_id === 'string' && body.session_id) ||
    '(no session id)';
  const key = `${tap}:${sid}`;
  if (logged.has(key)) return false;
  if (logged.size >= LOGGED_MAX) logged.clear();
  logged.add(key);
  try {
    logFn(
      `[${tap}] grok-origin hook post classified and ignored (grok runs the ${tap} hook forwarder from ` +
        `its own sessions by default; hookEventName=${body?.hookEventName || '?'} sessionId=${sid}). ` +
        'Not ingested as state. Set GROK_CLAUDE_HOOKS_ENABLED=false / GROK_CURSOR_HOOKS_ENABLED=false ' +
        '(or [compat.claude]/[compat.cursor] hooks = false in ~/.grok/config.toml) to silence this.'
    );
  } catch {
    /* logging must never break ingestion */
  }
  return true;
}

module.exports = {
  isGrokOriginHookBody,
  logGrokOriginOnce,
  UUID_V7_RE,
};
