'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);
const ROOT = path.resolve(__dirname, '..');
const SHORTCUT_PATH = '/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/orchestra-lite/';
const SHORTCUT_NAME = 'Open Orchestra menu';
const CANDIDATES = ['<Control><Alt>o', '<Super><Alt>o', '<Control><Super>o', '<Control><Alt><Shift>o'];

function quoteArg(value) { return `'${String(value).replace(/'/g, `'\\''`)}'`; }

function shortcutCommand({ root = ROOT, nodePath = process.execPath } = {}) {
  if (!path.isAbsolute(root) || !path.isAbsolute(nodePath)) throw new Error('Shortcut paths must be absolute.');
  return `${quoteArg(nodePath)} ${quoteArg(path.join(root, 'scripts/lite-tray.js'))} --toggle`;
}

// Gio reads typed values; Gtk normalizes accelerator aliases such as Primary,
// Control and Ctrl. No shell, blanket dconf dump, or writes during inspection.
const SETTINGS_SCRIPT = String.raw`
import json, os, sys
import gi
gi.require_version('Gtk', '3.0')
from gi.repository import Gio, Gtk, Gdk, GLib

request = json.loads(sys.argv[1])
media_id = 'org.gnome.settings-daemon.plugins.media-keys'
custom_id = media_id + '.custom-keybinding'
own_path = request['path']
source = Gio.SettingsSchemaSource.get_default()
# Extension schemas are commonly private to their install directory rather than
# installed in GLib's global source. Loading compiled schemas does not execute
# extension code or enable an extension.
extension_schema_directories = []
data_dirs = os.environ.get('XDG_DATA_DIRS', '/usr/local/share:/usr/share').split(':')
data_home = os.environ.get('XDG_DATA_HOME') or os.path.expanduser('~/.local/share')
for data_dir in dict.fromkeys(list(reversed(data_dirs)) + [data_home]):
    extension_root = os.path.join(data_dir, 'gnome-shell', 'extensions')
    if not os.path.isdir(extension_root):
        continue
    for name in sorted(os.listdir(extension_root)):
        directory = os.path.join(extension_root, name, 'schemas')
        if os.path.isfile(os.path.join(directory, 'gschemas.compiled')):
            source = Gio.SettingsSchemaSource.new_from_directory(directory, source, False)
            extension_schema_directories.append(directory)
if source.lookup(media_id, True) is None or source.lookup(custom_id, True) is None:
    raise SystemExit('GNOME custom keyboard shortcuts are unavailable on this desktop.')
media = Gio.Settings.new(media_id)
own = Gio.Settings.new_with_path(custom_id, own_path)

def normalized(value):
    if not isinstance(value, str) or not value or len(value) > 200:
        return None
    key, mods = Gtk.accelerator_parse(value)
    if not key or not Gtk.accelerator_valid(key, mods):
        return None
    return (int(Gdk.keyval_to_lower(key)), int(mods & Gtk.accelerator_get_default_mod_mask()))

def user_value(settings, key):
    value = settings.get_user_value(key)
    return value.unpack() if value is not None else None

def command_is_ours(command):
    try:
        ok, argv = GLib.shell_parse_argv(command)
        return bool(ok and len(argv) == 3 and argv[2] in ['--show', '--toggle'] and os.path.isabs(argv[0])
            and os.path.isabs(argv[1]) and os.path.basename(argv[1]) == 'lite-tray.js'
            and os.path.basename(os.path.dirname(argv[1])) == 'scripts')
    except GLib.Error:
        return False

def inspect():
    paths = list(media.get_strv('custom-keybindings'))
    values = {key: own.get_string(key) for key in ['name', 'command', 'binding']}
    before = {'paths': paths, 'values': values,
        'user_values': {key: user_value(own, key) for key in values},
        'paths_user_value': user_value(media, 'custom-keybindings')}
    bindings = list(dict.fromkeys(([values['binding']] if values['binding'] else []) + request['candidates']))
    choices = []
    for binding in bindings:
        accelerator = normalized(binding)
        if accelerator is None:
            continue
        key, mods = accelerator
        choices.append({'binding': binding, 'label': Gtk.accelerator_get_label(key, Gdk.ModifierType(mods)),
            'normalized': accelerator, 'collisions': []})

    scanned = 0
    def scan(settings, schema, location=None):
        nonlocal scanned
        scanned += 1
        for key in schema.list_keys():
            value = settings.get_value(key)
            kind = value.get_type_string()
            if kind not in ['s', 'as']:
                continue
            # Custom name/command text is not an accelerator setting.
            if schema.get_id() == custom_id and key != 'binding':
                continue
            entries = [value.unpack()] if kind == 's' else value.unpack()
            normalized_entries = {parsed for entry in entries if (parsed := normalized(entry)) is not None}
            for choice in choices:
                if choice['normalized'] in normalized_entries:
                    collision = {'schema': schema.get_id(), 'key': key}
                    if location:
                        collision['path'] = location
                    choice['collisions'].append(collision)

    fixed, relocatable = source.list_schemas(True)
    for schema_id in fixed:
        schema = source.lookup(schema_id, True)
        scan(Gio.Settings.new_full(schema, None, None), schema)
    custom_schema = source.lookup(custom_id, True)
    for custom_path in dict.fromkeys(paths):
        if custom_path != own_path:
            scan(Gio.Settings.new_with_path(custom_id, custom_path), custom_schema, custom_path)
    for choice in choices:
        del choice['normalized']
    return {'before': before, 'choices': choices, 'scanned_schemas': len(fixed),
        'own_command_matches': command_is_ours(values['command']),
        'extension_schema_directories': len(extension_schema_directories),
        'scanned_settings': scanned, 'custom_bindings': len(paths),
        'relocatable_schemas_without_known_paths': len([s for s in relocatable if s != custom_id])}

facts = inspect()
if request['mode'] == 'inspect':
    print(json.dumps(facts))
    raise SystemExit(0)
if request['mode'] != 'apply':
    raise SystemExit('Unknown shortcut setup action.')
if facts['before'] != request['expected']:
    raise SystemExit('Keyboard shortcuts changed during setup; no changes were made. Retry setup.')
desired = request['desired']
existing = facts['before']['values']
if (existing['command'] and not facts['own_command_matches']) or (not existing['command'] and existing['name'] not in ['', request['name']]):
    raise SystemExit('The Orchestra shortcut path contains an unrelated shortcut; it was left untouched.')
selected = next((c for c in facts['choices'] if c['binding'] == desired['binding']), None)
if selected is None or selected['collisions']:
    raise SystemExit('The selected shortcut is no longer available; no changes were made.')
before = facts['before']
adding = own_path not in before['paths']
changed_keys = [key for key, value in desired.items() if before['values'][key] != value]
if any(not own.is_writable(key) for key in changed_keys) or (adding and not media.is_writable('custom-keybindings')):
    raise SystemExit('The desktop keyboard settings are locked; no changes were made.')

def restore(settings, key, value, is_array=False):
    if value is None:
        settings.reset(key)
    elif is_array:
        if not settings.set_strv(key, value):
            raise RuntimeError('Could not restore shortcut membership.')
    elif not settings.set_string(key, value):
        raise RuntimeError('Could not restore an Orchestra shortcut setting.')

try:
    for key in changed_keys:
        if not own.set_string(key, desired[key]):
            raise RuntimeError('Could not save the Orchestra shortcut.')
    if adding and not media.set_strv('custom-keybindings', before['paths'] + [own_path]):
        raise RuntimeError('Could not enable the Orchestra shortcut.')
    Gio.Settings.sync()
    if any(own.get_string(key) != value for key, value in desired.items()) or own_path not in media.get_strv('custom-keybindings'):
        raise RuntimeError('The desktop did not retain the Orchestra shortcut.')
except Exception as error:
    try:
        if adding:
            restore(media, 'custom-keybindings', before['paths_user_value'], True)
        for key in changed_keys:
            restore(own, key, before['user_values'][key])
        Gio.Settings.sync()
    except Exception:
        raise SystemExit(str(error) + ' Automatic restore failed; use the saved shortcut backup.')
    raise SystemExit(str(error) + ' Previous keyboard settings were restored.')
print(json.dumps({'ok': True, 'created': adding, 'changed': bool(adding or changed_keys),
    'binding': desired['binding'], 'display': selected['label'], 'other_shortcuts_preserved': True}))
`;

async function settingsCall(request, { exec = execFileAsync, env = process.env } = {}) {
  try {
    const { stdout } = await exec('python3', ['-c', SETTINGS_SCRIPT, JSON.stringify({
      path: SHORTCUT_PATH, name: SHORTCUT_NAME, candidates: CANDIDATES, ...request,
    })], { env, encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (error) {
    const diagnostic = typeof error.stderr === 'string' ? error.stderr.trim().split('\n').at(-1) : '';
    throw new Error(diagnostic || (error.code === 'ENOENT'
      ? 'Keyboard shortcut setup requires Python 3 with Gio and Gtk 3.' : error.message));
  }
}

function chooseShortcut(facts) {
  const selected = facts.choices.find((choice) => choice.collisions.length === 0);
  if (!selected) throw new Error('All Orchestra shortcut choices are already in use. No keyboard settings were changed.');
  return selected;
}

async function inspectShortcut(options = {}, dependencies = {}) {
  const facts = await settingsCall({ mode: 'inspect' }, { env: options.env || process.env, ...dependencies });
  const existing = facts.before.values;
  if ((existing.command && !facts.own_command_matches)
    || (!existing.command && existing.name && existing.name !== SHORTCUT_NAME)) {
    throw new Error('The Orchestra shortcut path contains an unrelated shortcut; it was left untouched.');
  }
  const selected = chooseShortcut(facts);
  const command = shortcutCommand(options);
  const desired = { name: SHORTCUT_NAME, command, binding: selected.binding };
  const created = !facts.before.paths.includes(SHORTCUT_PATH);
  const changed = created || Object.entries(desired).some(([key, value]) => facts.before.values[key] !== value);
  return { facts, desired, created, changed, binding: selected.binding, display: selected.label };
}

async function installShortcut(options = {}, dependencies = {}) {
  const plan = await inspectShortcut(options, dependencies);
  const summary = { ok: true, path: SHORTCUT_PATH, binding: plan.binding, display: plan.display,
    command: plan.desired.command, created: plan.created, changed: plan.changed, other_shortcuts_preserved: true,
    scanned_schemas: plan.facts.scanned_schemas, custom_bindings: plan.facts.custom_bindings,
    extension_schema_directories: plan.facts.extension_schema_directories,
    relocatable_schemas_without_known_paths: plan.facts.relocatable_schemas_without_known_paths };
  if (!plan.changed) return { ...summary, backupPath: null };
  const stateHome = options.stateHome || options.env?.XDG_STATE_HOME || process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state');
  const directory = path.join(stateHome, 'orchestra-lite/keyboard-shortcut-backups');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const backupPath = path.join(directory, `before-${Date.now()}-${randomUUID().slice(0, 8)}.json`);
  fs.writeFileSync(backupPath, JSON.stringify({ version: 1, createdAt: new Date().toISOString(),
    path: SHORTCUT_PATH, before: plan.facts.before, installed: plan.desired }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    const result = await settingsCall({ mode: 'apply', expected: plan.facts.before, desired: plan.desired },
      { env: options.env || process.env, ...dependencies });
    if (result.ok !== true) throw new Error('The desktop did not confirm shortcut installation.');
    return { ...summary, ...result, backupPath };
  } catch (error) {
    error.message += ` Backup: ${backupPath}`;
    throw error;
  }
}

module.exports = { SHORTCUT_PATH, SHORTCUT_NAME, CANDIDATES, SETTINGS_SCRIPT, shortcutCommand, chooseShortcut, inspectShortcut, installShortcut };
