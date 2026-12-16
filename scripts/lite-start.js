#!/usr/bin/env node
'use strict';

const { ensureLiteServer } = require('../lib/lite_linux');

async function main() {
  const result = await ensureLiteServer();
  console.log(`Orchestra Lite ${result.created ? 'is ready' : 'is already running'}: ${result.url}`);
  if (!result.child) return;
  console.log('Press Ctrl+C to stop.');
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => result.child.kill(signal));
  result.child.once('exit', (code) => { process.exitCode = code || 0; });
}

if (require.main === module) main().catch((error) => { console.error(`[lite] ${error.message}`); process.exitCode = 1; });
module.exports = { main };
