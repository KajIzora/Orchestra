'use strict';

/*
 * claude_usage_meters.js — the Claude account's 5-hour and weekly utilization from Claude Code's status-line meter log.
 *
 * Every Claude Code request returns the account's 5-hour and weekly utilization in response headers; Claude Code hands
 * them to the status line as `rate_limits`, and a status-line script (Kaj's ~/.claude/statusline-usage.sh) appends each
 * change to ~/.claude/usage-meters.jsonl as
 *   {"time":"2026-12-09T00:08:54Z","five_hour":9,"five_hour_resets":1796789400,"week":2,"week_resets":1797375600}
 * Reading that LOCAL file costs no request and cannot be throttled, so the 5-hour and weekly-all lines survive the usage
 * endpoint's lockouts and expired cache readings. It is not gated by `claude_account_limits_optin` (that box is about
 * Orchestra's own requests to api.anthropic.com, lib/claude_account_reading.js); ORCHESTRA_LIVEFEED_CLAUDE_ACCOUNT=0
 * still turns it off with every other reading of these limits (sourceEnabled).
 *
 * Per window the highest reading wins: usage only rises inside a window, and a session whose last request is older
 * reports a lower one. A meter row counts until its window resets. Merged with the shared cache reading
 * (lib/claude_account_limits.js): same window, the higher figure; different windows, the later reset. The cache alone
 * still supplies the per-model weekly lines and extra usage. Ported from lite-linux-next 7877418cf, kept out of the
 * hash-pinned lib/claude_account_limits.js so the public export's reviewed reader is unchanged.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { SOURCE, sourceEnabled } = require('./claude_account_limits');

const TAIL_BYTES = 32768; // the newest few hundred rows
const SAME_RESET_MS = 120000; // the two sources round the same window's reset differently
const MEMO_MS = 2000;
// [window_minutes, percent key, reset key (epoch seconds)]
const KINDS = [[300, 'five_hour', 'five_hour_resets'], [10080, 'week', 'week_resets']];

/** ~/.claude/usage-meters.jsonl, or $CLAUDE_USAGE_METERS; under test only an explicit path counts. */
function claudeUsageMetersPath(env = process.env, homeDir = os.homedir()) {
  if (env.CLAUDE_USAGE_METERS) return env.CLAUDE_USAGE_METERS;
  if (env.ORCHESTRA_TEST_MODE === '1' || env.NODE_TEST_CONTEXT) return '';
  return path.join(homeDir, '.claude', 'usage-meters.jsonl');
}

/** The parsed rows at the end of the log, oldest first. Missing or unreadable → []. Never throws. */
function readMeterRows(file) {
  if (!file) return [];
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size, len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    if (len < size) lines.shift(); // a partial first line
    const rows = [];
    for (const line of lines) {
      try { const row = JSON.parse(line); if (row && typeof row === 'object') rows.push(row); } catch { /* skip */ }
    }
    return rows;
  } catch { return []; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ } }
}

/** Pure: rows → { [window_minutes]: { percent, resets_ms, at } } for each window's newest unreset period. */
function metersFromRows(rows, nowMs) {
  const out = {};
  for (const [windowMinutes, pctKey, resetKey] of KINDS) {
    const live = (rows || []).filter(r => r && typeof r === 'object').map(r => ({ pct: r[pctKey], reset: r[resetKey] * 1000, at: Date.parse(r.time) }))
      .filter(r => typeof r.pct === 'number' && Number.isFinite(r.pct) && r.pct >= 0 && Number.isFinite(r.reset)
        && r.reset > nowMs && Number.isFinite(r.at) && r.at <= nowMs);
    if (!live.length) continue;
    const reset = live[live.length - 1].reset;
    const period = live.filter(r => r.reset === reset);
    out[windowMinutes] = { percent: Math.max(...period.map(r => r.pct)), resets_ms: reset, at: Math.max(...period.map(r => r.at)) };
  }
  return out;
}

/**
 * Pure: the account reading (lib/claude_account_limits.js shape, or null) with the meters merged into its 5-hour and
 * weekly-all lines. Null when neither states a limit.
 */
function withMeterLimits(reading, meters) {
  const limits = Array.isArray(reading?.limits) ? reading.limits.slice() : [];
  let added = 0;
  for (const [windowMinutes] of KINDS) {
    const meter = meters?.[windowMinutes];
    if (!meter) continue;
    const i = limits.findIndex(l => l && l.source === SOURCE && l.window_minutes === windowMinutes && !l.name);
    const cached = limits[i], cachedReset = Date.parse(cached?.resets_at);
    const sameWindow = !!cached && Number.isFinite(cachedReset) && Math.abs(cachedReset - meter.resets_ms) <= SAME_RESET_MS;
    if (cached && (sameWindow ? cached.used_percent >= meter.percent : cachedReset > meter.resets_ms)) continue;
    const cachedAt = Date.parse(cached?.observed_at);
    const at = sameWindow && Number.isFinite(cachedAt) ? Math.max(meter.at, cachedAt) : meter.at;
    const out = { window_minutes: windowMinutes, used_percent: meter.percent, source: SOURCE,
      observed_at: new Date(at).toISOString(), quota_scope: 'current-local-native-sign-in', execution_account_verified: false,
      resets_at: new Date(meter.resets_ms).toISOString() };
    // 5-hour, then weekly, ahead of the per-model lines.
    if (cached) { limits[i] = out; added = Math.max(added, i + 1); } else limits.splice(added++, 0, out);
  }
  if (!limits.length) return reading || null;
  return { ...(reading || { source: SOURCE }), limits };
}

/** A memoized reader: one stat per `memoMs`, a re-read only when the file changed. read() → meters ({} when none). */
function createClaudeUsageMetersReader(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const memoMs = Number.isFinite(options.memoMs) ? options.memoMs : MEMO_MS;
  const enabled = options.enabled || sourceEnabled;
  let checkedAt = -Infinity, key = '', rows = [];
  return {
    read() {
      if (!enabled()) return {};
      const t = now();
      if (t - checkedAt >= memoMs) {
        checkedAt = t;
        const file = options.path !== undefined ? options.path : claudeUsageMetersPath();
        let next = '';
        try { const st = file ? fs.statSync(file) : null; next = st?.isFile() ? `${file}\0${st.size}\0${st.mtimeMs}\0${st.ino}` : ''; } catch { next = ''; }
        if (next !== key) { key = next; rows = next ? readMeterRows(file) : []; }
      }
      return metersFromRows(rows, t);
    },
  };
}

module.exports = { claudeUsageMetersPath, readMeterRows, metersFromRows, withMeterLimits, createClaudeUsageMetersReader };
