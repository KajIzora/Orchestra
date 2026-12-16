#!/usr/bin/env node
'use strict';

const { ensureLiteServer, openLiteDesktop } = require('../lib/lite_linux');
const { ensureLiteTray } = require('../lib/lite_tray_launcher');

async function main() {
  const result = await ensureLiteServer({ detached: true });
  const opened = await openLiteDesktop(result.url);
  const tray = await ensureLiteTray(result);
  if (!tray.ok) console.warn(`Menu bar unavailable: ${tray.error}`);
  console.log(`Orchestra Lite is running: ${result.url}`);
  if (!opened) console.log('No browser launcher was available. Open that URL in your browser.');
  if (result.logPath) console.log(`Server log: ${result.logPath}`);
}

if (require.main === module) main().catch((error) => { console.error(`[lite] ${error.message}`); process.exitCode = 1; });
module.exports = { main };
