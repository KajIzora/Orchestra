#!/usr/bin/env node
'use strict';

const { inspectShortcut, installShortcut } = require('../lib/lite_tray_shortcut');

async function main(args = process.argv.slice(2)) {
  if (process.platform !== 'linux') throw new Error('This keyboard shortcut setup is for GNOME on Linux.');
  if (args.some((arg) => arg !== '--check')) throw new Error('Usage: node scripts/lite-tray-shortcut-setup.js [--check]');
  if (args.includes('--check')) {
    const plan = await inspectShortcut();
    console.log(JSON.stringify({ ok: true, readOnly: true, binding: plan.binding, display: plan.display,
      command: plan.desired.command, wouldChange: plan.changed, scannedSchemas: plan.facts.scanned_schemas,
      customBindings: plan.facts.custom_bindings,
      extensionSchemaDirectories: plan.facts.extension_schema_directories,
      relocatableSchemasWithoutKnownPaths: plan.facts.relocatable_schemas_without_known_paths,
      collisions: plan.facts.choices.filter((choice) => choice.collisions.length).map(({ binding, collisions }) => ({ binding, collisions })) }, null, 2));
    return;
  }
  console.log(JSON.stringify(await installShortcut(), null, 2));
}

if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
module.exports = { main };
