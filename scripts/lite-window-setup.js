#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { listDesktopWindows } = require('../lib/lite_windows');
const ROOT = path.resolve(__dirname, '..');
const UUID = 'orchestra-window-focus@kajizora.github.io';

function installFiles({ dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share'), source = path.join(ROOT, 'extensions/gnome-window-focus') } = {}) {
  const destination = path.join(dataHome, 'gnome-shell/extensions', UUID);
  const marker = path.join(destination, '.orchestra-managed');
  if (fs.existsSync(destination) && (fs.lstatSync(destination).isSymbolicLink() || !fs.existsSync(marker))) {
    throw new Error(`An existing unmanaged extension is at ${destination}; it was left untouched.`);
  }
  const metadata = JSON.parse(fs.readFileSync(path.join(source, 'metadata.json'), 'utf8'));
  if (metadata.uuid !== UUID) throw new Error('Unexpected window connector identity.');
  const files = ['metadata.json', 'extension.js', 'connector.js'];
  for (const file of files) if (!fs.statSync(path.join(source, file)).isFile()) throw new Error(`Missing ${file}`);
  fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
  let changed = false;
  const backups = [];
  for (const file of files) {
    const input = path.join(source, file);
    const output = path.join(destination, file);
    if (fs.existsSync(output) && fs.readFileSync(input).equals(fs.readFileSync(output))) continue;
    if (fs.existsSync(output)) {
      if (fs.lstatSync(output).isSymbolicLink()) throw new Error(`Refusing to replace symlink ${output}`);
      const backup = `${output}.backup-${Date.now()}-${randomUUID().slice(0, 8)}`;
      fs.copyFileSync(output, backup, fs.constants.COPYFILE_EXCL);
      backups.push(backup);
    }
    const temp = `${output}.tmp-${randomUUID()}`;
    fs.copyFileSync(input, temp, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(temp, 0o644);
    fs.renameSync(temp, output);
    changed = true;
  }
  if (!fs.existsSync(marker)) fs.writeFileSync(marker, 'Managed by Orchestra Lite window setup\n', { flag: 'wx', mode: 0o600 });
  return { destination, changed, backups };
}

function enableForNextLogin({ exec = execFileSync } = {}) {
  // Change only this extension's membership, preserving every other setting.
  // This does not enable unsafe Shell evaluation or restart the desktop.
  const code = [
    'import json, sys',
    'from gi.repository import Gio',
    'settings = Gio.Settings.new("org.gnome.shell")',
    'uuid = sys.argv[1]',
    'enabled = list(settings.get_strv("enabled-extensions"))',
    'disabled = list(settings.get_strv("disabled-extensions"))',
    'if settings.get_boolean("disable-user-extensions"):',
    '    raise SystemExit("User extensions are disabled globally. Enable them in the Extensions app first.")',
    'added = uuid not in enabled',
    'if added and not settings.set_strv("enabled-extensions", enabled + [uuid]):',
    '    raise SystemExit("The desktop refused to enable the Orchestra connector.")',
    'if uuid in disabled and not settings.set_strv("disabled-extensions", [x for x in disabled if x != uuid]):',
    '    raise SystemExit("The desktop refused to remove Orchestra from disabled extensions.")',
    'Gio.Settings.sync()',
    'print(json.dumps({"enabled_for_next_login": True, "added": added, "other_extensions_preserved": True}))',
  ].join('\n');
  return JSON.parse(exec('python3', ['-c', code, UUID], { encoding: 'utf8', timeout: 5000, maxBuffer: 65536 }));
}

// extension.js is a loader that imports connector.js under its modification
// time, so a disable and enable runs a new connector without signing out.
// Enabling before GNOME has finished disabling leaves the extension listed as
// enabled but not running, and the connector leaves the bus before GNOME is
// done. So pause after it leaves, and toggle once more if the enable did not take.
async function reloadConnector({ exec = execFileSync, list = listDesktopWindows, version, pauseMs = 100, settleMs = 1000 } = {}) {
  const until = async (done) => {
    for (let attempt = 0; attempt < 30; attempt++) {
      if (done(await list())) return true;
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
    return false;
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    exec('gnome-extensions', ['disable', UUID], { timeout: 5000 });
    await until((listed) => !listed.ok);
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    exec('gnome-extensions', ['enable', UUID], { timeout: 5000 });
    if (await until((listed) => listed.connector_version === version)) return true;
  }
  return false;
}

async function main() {
  if (process.platform !== 'linux') throw new Error('This connector is for GNOME on Linux.');
  const { changed, destination, backups } = installFiles();
  const enabled = enableForNextLogin();
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'extensions/gnome-window-focus/metadata.json'), 'utf8')).version;
  // A Shell that runs the loader picks the new connector up now; one that runs
  // an older extension.js (or none) needs one new login.
  if ((await listDesktopWindows()).connector_version !== version && (await listDesktopWindows()).ok) await reloadConnector({ version });
  const live = await listDesktopWindows();
  const current = live.ok && live.connector_version === version;
  console.log(JSON.stringify({ installed: true, changed, destination, backups, ...enabled,
    active: live.ok, connector_version: live.connector_version ?? null, logout_required: !current,
    message: current ? 'Desktop window focus is ready.' : 'Save your work, then sign out and back in once to load the new GNOME connector.' }, null, 2));
}

if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
module.exports = { UUID, installFiles, enableForNextLogin, reloadConnector, main };
