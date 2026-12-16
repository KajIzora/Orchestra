#!/usr/bin/env node
'use strict';

const { decodeWindowTarget, focusDesktopWindow, decodeCliChat, resumeCliChat } = require('../lib/lite_windows');

async function main(argv = process.argv.slice(2), lib = { focusDesktopWindow, resumeCliChat }) {
  if (argv.length === 2 && argv[0] === '--resume') {
    const result = await lib.resumeCliChat(decodeCliChat(argv[1]));
    if (!result.ok) throw new Error(result.error || 'The chat could not be reopened.');
    console.log('Chat reopened in a new terminal.');
    return;
  }
  if (argv.length !== 2 || argv[0] !== '--target') throw new Error('Usage: lite-window-focus.js --target <saved-window-target> | --resume <saved-cli-chat>');
  const result = await lib.focusDesktopWindow(decodeWindowTarget(argv[1]));
  if (!result.ok) throw new Error(result.error || 'The selected desktop window could not be focused.');
  console.log('Selected desktop window focused.');
}

if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
module.exports = { main };
