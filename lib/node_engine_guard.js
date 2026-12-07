'use strict';

const fs = require('node:fs');
const path = require('node:path');

const PACKAGE_JSON_PATH = path.join(__dirname, '..', 'package.json');

function parseVersion(value, label) {
  const raw = String(value || '').trim();
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(raw);
  if (!match) {
    throw new Error(`[node-engine] Invalid ${label} "${raw || '(empty)'}"; expected major.minor.patch.`);
  }
  return match.slice(1).map(Number);
}

function parseMinimumEngine(value) {
  const raw = String(value || '').trim();
  const match = /^>=\s*(\d+\.\d+\.\d+)$/.exec(raw);
  if (!match) {
    throw new Error(
      `[node-engine] Invalid package.json engines.node "${raw || '(empty)'}"; expected >=major.minor.patch.`
    );
  }
  return { raw, version: parseVersion(match[1], 'Node.js engine version') };
}

function compareVersions(left, right) {
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

function assertNodeEngine({ nodeVersion, engineConstraint }) {
  const current = parseVersion(nodeVersion, 'Node.js version');
  const required = parseMinimumEngine(engineConstraint);
  if (compareVersions(current, required.version) >= 0) return;
  throw new Error(
    `[node-engine] Unsupported Node.js ${nodeVersion}. Orchestra requires ${required.raw}. ` +
      'Run "nvm use" (or install a compatible Node.js release) and retry.'
  );
}

function packageNodeEngine() {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8'));
  return pkg && pkg.engines ? pkg.engines.node : '';
}

function assertCurrentNodeEngine() {
  assertNodeEngine({
    nodeVersion: process.version,
    engineConstraint: packageNodeEngine(),
  });
}

if (require.main === module) {
  try {
    assertCurrentNodeEngine();
  } catch (err) {
    console.error(err && err.message ? err.message : err);
    process.exitCode = 1;
  }
}

module.exports = {
  parseVersion,
  parseMinimumEngine,
  compareVersions,
  assertNodeEngine,
  packageNodeEngine,
  assertCurrentNodeEngine,
};
