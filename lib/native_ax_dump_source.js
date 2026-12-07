'use strict';

const fs = require('node:fs');
const path = require('node:path');

// In a source checkout the Swift reader lives beside the other scripts. The
// packaged app keeps it as an Electron extraResource outside app.asar, where
// the swift executable can read it as an ordinary file.
function nativeAxDumpSource({ source = path.join(__dirname, '..', 'scripts', 'ax_dump.swift'),
  resourcesRoot = process.resourcesPath } = {}) {
  if (fs.existsSync(source)) return source;
  const resources = typeof resourcesRoot === 'string' && resourcesRoot
    ? path.join(resourcesRoot, 'scripts', 'ax_dump.swift') : '';
  return resources && fs.existsSync(resources) ? resources : source;
}

module.exports = { nativeAxDumpSource };
