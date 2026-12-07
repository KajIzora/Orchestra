'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

function nativeCliArch(file) {
  const header = Buffer.alloc(8);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || fs.readSync(fd, header, 0, header.length, 0) !== header.length) return null;
  } finally { fs.closeSync(fd); }
  if (header.readUInt32LE(0) === 0xfeedfacf) {
    return { 0x01000007: 'amd64', 0x0100000c: 'arm64' }[header.readUInt32LE(4)] || null;
  }
  if ([0xcafebabe, 0xcafebabf].includes(header.readUInt32BE(0))) return os.machine() === 'arm64' ? 'arm64' : 'amd64';
  return null;
}

// Probe the executable's own metadata with the updater disabled and an empty
// home, so the version read cannot select the user's CLI config or token file.
function nativeCliVersion(file, launchEnv) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestra-cli-version-'));
  try {
    const value = execFileSync(file, ['--version'], {
      env: { HOME: home, PATH: '/usr/bin:/bin', ...launchEnv },
      encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 4096, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return value.trim().match(/(?:^|\s)(\d+\.\d+\.\d+[0-9A-Za-z.+-]{0,70})(?=\s|$)/)?.[1] || null;
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

module.exports = { nativeCliArch, nativeCliVersion };
