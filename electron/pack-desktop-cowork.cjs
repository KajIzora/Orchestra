'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');

function packDesktopCowork() {
  const repo = path.join(__dirname, '..');
  execFileSync('/usr/bin/xcrun', ['swiftc', '-parse-as-library', '-warnings-as-errors',
    path.join(repo, 'scripts', 'claude-desktop-cowork-origin.swift'),
    '-o', path.join(repo, 'build', 'claude-desktop-cowork-origin')], { stdio: 'inherit' });
}

if (require.main === module) packDesktopCowork();
module.exports = packDesktopCowork;
