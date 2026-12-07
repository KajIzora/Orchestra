#!/usr/bin/env node
'use strict';

// Installed CLI-only enrollment helper. No provider call, shell, polling or receipt files.
// Its PID/ancestry are hints; the server independently verifies them and the installed source.
const fs = require('node:fs');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const MAX_INPUT = 16 * 1024, MAX_REPLY = 16 * 1024;

function readPrivate(file) {
  if (!path.isAbsolute(file) || fs.realpathSync(file) !== file) throw Error('unsafe configuration');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > MAX_INPUT) throw Error('unsafe configuration');
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally { fs.closeSync(fd); }
}
function ps(pid, field) {
  const result = spawnSync('ps', ['-ww', '-p', String(pid), '-o', field + '='],
    { encoding: 'utf8', timeout: 500, maxBuffer: 16384 });
  if (result.status !== 0) throw Error('process unavailable');
  return result.stdout.trim().replace(/\s+/g, ' ');
}
function ancestors() {
  const rows = []; let pid = process.pid;
  for (let count = 0; count < 16 && pid > 1; count += 1) {
    const parent = Number(ps(pid, 'ppid'));
    rows.push({ pid, parent_pid: parent, process_start: ps(pid, 'lstart'), executable: ps(pid, 'comm') });
    if (!Number.isSafeInteger(parent) || parent <= 0 || parent === pid) break;
    pid = parent;
  }
  return rows;
}
function post(config, row) {
  return new Promise((resolve, reject) => {
    const url = new URL(config.enroll_url);
    if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname)
      || url.username || url.password || url.search || url.hash) return reject(Error('unsafe endpoint'));
    const body = JSON.stringify(row);
    const req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body), 'X-Orchestra-Claude-Installation': config.installation_capability } }, response => {
      let text = '', bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > MAX_REPLY) { req.destroy(Error('reply bound')); return; }
        text += chunk;
      });
      response.on('end', () => {
        if (response.statusCode !== 200) return reject(Error('enrollment denied'));
        try { const reply = JSON.parse(text); if (!reply?.capability) throw Error('invalid lease'); resolve(reply); }
        catch { reject(Error('invalid lease')); }
      });
      response.on('error', reject);
    });
    req.setTimeout(4000, () => req.destroy(Error('enrollment timeout')));
    req.on('error', reject); req.end(body);
  });
}
async function main() {
  if (process.argv.length !== 4 || process.argv[2] !== '--config') throw Error('fixed arguments required');
  const config = readPrivate(process.argv[3]);
  if (config.helper_path !== fs.realpathSync(__filename) || config.config_path !== process.argv[3]
    || !/^[a-f0-9]{64}$/.test(config.installation_capability)) throw Error('installation mismatch');
  let input = '', bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > MAX_INPUT) throw Error('input bound');
    input += chunk;
  }
  const row = JSON.parse(input);
  if (!/^[a-f0-9]{64}$/.test(row.load_nonce) || !row.native || typeof row.native.id !== 'string') throw Error('invalid metadata');
  const reply = await post(config, { installation_id: config.installation_id,
    installation_epoch: config.installation_epoch, remote_host: config.remote_host,
    load_nonce: row.load_nonce, native: row.native, sidecar_pid: process.pid, ancestry: ancestors() });
  // Sole private reply channel consumed by the native callback, never logs/receipts/config output.
  process.stdout.write(JSON.stringify(reply));
}
if (require.main === module) main().catch(() => { process.stderr.write('Claude context enrollment unavailable\n'); process.exitCode = 1; });
module.exports = { ancestors, readPrivate };
