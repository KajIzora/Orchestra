#!/usr/bin/env node
'use strict';

const { ensureLiteServer } = require('../lib/lite_linux');
const { ensureLiteTray, showLiteTray, toggleLiteTray } = require('../lib/lite_tray_launcher');

async function main(argv = process.argv.slice(2)) {
  if (argv.length && (argv.length !== 1 || !['--show', '--toggle'].includes(argv[0]))) {
    throw new Error('Usage: lite-tray.js [--show|--toggle]');
  }
  const server = await ensureLiteServer({ detached: true });
  const tray = await ensureLiteTray(server, { panelOnly: argv.length > 0 });
  if (!tray.ok) throw new Error(tray.error);
  if (argv.length && !tray.skipped) {
    const opened = await (argv[0] === '--toggle' ? toggleLiteTray(server) : showLiteTray(server));
    if (!opened.ok) throw new Error(opened.error);
    console.log(`Orchestra task overview ${argv[0] === '--toggle' ? 'toggled' : 'opened'}.`);
    return;
  }
  console.log(tray.skipped ? 'Menu bar disabled by ORCHESTRA_LITE_TRAY=0.'
    : `Orchestra Lite menu bar ${tray.created ? 'started' : 'is already running'}.`);
}

if (require.main === module) main().catch((err) => { console.error(`[lite] ${err.message}`); process.exitCode = 1; });
module.exports = { main };
