'use strict';

// Whether an Orchestra board answers at a loopback board address right now. One GET of the board's own Claude hook
// status route, which every Orchestra since April 2026 serves without a token as {local:{installed:<boolean>}}; the
// request carries no token, cookie or body, follows no redirect and reads at most 64 KiB within one deadline.
//   absent    nothing can listen there (connection refused, or that loopback family is unavailable)
//   orchestra an Orchestra board answered
//   other     something answered clearly and it is not an Orchestra board (another status, another body)
//   unknown   no answer within the deadline, a server error or broken answer, or not a loopback board address
const http = require('node:http');

const PROBE_PATH = '/api/claude-hooks/status';
const MAX_BODY = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 1000;
// The deadline: calls `fire` after `ms` unless the returned cancel runs first. Tests pass their own.
const startDeadline = (fire, ms) => {
  const timer = setTimeout(fire, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};
const ABSENT_CODES = new Set(['ECONNREFUSED', 'EADDRNOTAVAIL', 'EAFNOSUPPORT', 'ENETUNREACH']);

function isOrchestraStatus(body) {
  return !!body && typeof body === 'object' && !Array.isArray(body) && !!body.local && typeof body.local === 'object'
    && !Array.isArray(body.local) && typeof body.local.installed === 'boolean';
}

function probeHost(host, port, timeoutMs, startTimer) {
  return new Promise(resolve => {
    let settled = false, req = null, cancelDeadline = null;
    function finish(state) {
      if (settled) return;
      settled = true;
      cancelDeadline?.();
      req?.destroy();
      resolve(state);
    }
    cancelDeadline = startTimer(() => finish('unknown'), timeoutMs);
    req = http.request({ host, port, path: PROBE_PATH, method: 'GET', agent: false,
      headers: { accept: 'application/json', connection: 'close' } }, res => {
      res.on('error', () => finish('unknown'));
      res.on('aborted', () => finish('unknown'));
      if (res.statusCode !== 200) return finish(res.statusCode >= 500 ? 'unknown' : 'other');
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_BODY) finish('other');
        else chunks.push(chunk);
      });
      res.on('end', () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return finish('other'); }
        finish(isOrchestraStatus(body) ? 'orchestra' : 'other');
      });
    });
    req.on('error', err => finish(ABSENT_CODES.has(err?.code) ? 'absent' : 'unknown'));
    req.end();
  });
}

async function probeOrchestraBoard(origin, { timeoutMs = DEFAULT_TIMEOUT_MS, startTimer = startDeadline } = {}) {
  let url;
  try { url = new URL(origin); } catch { return { origin, state: 'unknown' }; }
  if (url.protocol !== 'http:' || url.origin !== origin || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    return { origin, state: 'unknown' };
  }
  const port = Number(url.port || 80);
  // localhost may mean either loopback family, so both are asked; an Orchestra answer on either one counts.
  const hosts = url.hostname === 'localhost' ? ['127.0.0.1', '::1'] : [url.hostname === '[::1]' ? '::1' : url.hostname];
  const states = await Promise.all(hosts.map(host => probeHost(host, port, timeoutMs, startTimer)));
  const state = ['orchestra', 'unknown', 'other'].find(value => states.includes(value)) || 'absent';
  return { origin, state };
}

module.exports = { probeOrchestraBoard, isOrchestraStatus, PROBE_PATH, DEFAULT_TIMEOUT_MS };
