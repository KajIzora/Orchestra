'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');

const repo = path.join(__dirname, '..');

// The swiftc command that builds the native Desktop Cowork origin helper into `output` (run by /usr/bin/xcrun).
// tests/claude_desktop_cowork_origin_parent_exit.test.js compiles with it too, into a temporary folder.
function swiftcArgs(output) {
  return ['swiftc', '-parse-as-library', '-warnings-as-errors',
    path.join(repo, 'scripts', 'claude-desktop-cowork-origin.swift'), '-o', output];
}

// The desktop build runs this before packing (package.json build.beforePack); build.extraResources then copies
// build/claude-desktop-cowork-origin into the app.
function packDesktopCowork() {
  execFileSync('/usr/bin/xcrun', swiftcArgs(path.join(repo, 'build', 'claude-desktop-cowork-origin')), { stdio: 'inherit' });
}

if (require.main === module) packDesktopCowork();
module.exports = packDesktopCowork;
module.exports.swiftcArgs = swiftcArgs;
