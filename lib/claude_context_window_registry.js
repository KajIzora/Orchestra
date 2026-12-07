'use strict';

// Recovery infrastructure only. An index authorizes an exact task/watch binding, never a live
// producer. Restoring must load the broker's current generated source; leases, observations,
// receive secrets and admission proofs remain exclusively in memory.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { isDeepStrictEqual: equal } = require('node:util');
const { isProxy } = require('node:util').types;
const { ownedFile, createFileVerifier } = require('./claude_context_window_producer');
const { bindingKeyForWatch } = require('./live_feed_archive_store');
const HOST = /^(?!-)[A-Za-z0-9._-]+(?:@[A-Za-z0-9._-]+)?$/;

const FILE_NAME = 'claude-context-registry-v1.json';
const SOURCE_DIRECTORY = 'claude-context-sources';
const MAX_INDEX_BYTES = 256 * 1024;
const MAX_SOURCE_BYTES = 256 * 1024;
const MAX_NATIVE_BYTES = 512 * 1024 * 1024;
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const text = (value, limit = 4096) => typeof value === 'string' && value.length > 0
  && value.length <= limit && value.trim() === value && !/[\0\r\n]/.test(value);
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const exactKeys = (row, keys) => row && typeof row === 'object' && !Array.isArray(row)
  && Object.keys(row).length === keys.length && keys.every(key => Object.hasOwn(row, key));
const INSTALL_KEYS = ['installation_id', 'installation_epoch', 'directory', 'module_sha256',
  'helper_sha256', 'native_executable', 'native_sha256', 'native_version', 'remote_host'];
const BINDING_KEYS = ['task_id', 'watch_key', 'binding_epoch', 'watch_source_epoch', 'watch_linked_at'];
const PIN_KEYS = ['config', 'module', 'helper', 'hooks', 'manifest', 'native', 'node'];
const ROW_KEYS = ['installation', 'binding', 'pins'];
const taskSlot = (task, key) => Object.getOwnPropertyDescriptor(task, key)?.value;

function loopbackBase(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname)) {
    throw Error('instance loopback base required');
  }
  return url.origin;
}
function directory(file, privateMode = false) {
  if (!path.isAbsolute(file) || fs.realpathSync(file) !== file) throw Error('noncanonical directory');
  const stat = fs.lstatSync(file);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & (privateMode ? 0o077 : 0o022))) {
    throw Error('unsafe directory ownership/mode');
  }
  return stat;
}
function registryBindingFor({ taskId, watch, bindingEpoch } = {}, desktop = false) {
  if (!text(taskId, 256) || !text(bindingEpoch, 256) || watch?.kind !== 'ide_agent'
    || watch.provider !== 'claude' || !(desktop ? watch.surface === 'claude-code-desktop'
      : ['cli', 'terminal', 'claude-code'].includes(watch.surface))
    || (desktop && watch.source === 'ssh')
    || (!['', 'local'].includes(watch.source || '') && watch.source !== 'ssh')
    || (watch.source === 'ssh' ? !HOST.test(watch.host || watch.remote_host || '') : !!(watch.host || watch.remote_host))
    || !text(watch.session_id, 256) || !text(watch.transcript_path)
    || !path.isAbsolute(watch.transcript_path)) throw Error('exact named-host CLI task binding required');
  const epoch = key => {
    const value = watch[key] == null ? '' : watch[key];
    if (value !== '' && !text(value, 256)) throw Error('invalid watch epoch');
    return value;
  };
  return { task_id: taskId, watch_key: bindingKeyForWatch(watch), binding_epoch: bindingEpoch,
    watch_source_epoch: epoch('source_epoch'), watch_linked_at: epoch('linked_at') };
}
function sameBinding(a, b) { return BINDING_KEYS.every(key => a[key] === b[key]); }
// Optional SSH image seal (absent on local rows and on SSH rows prepared before the seal).
const REMOTE_SEAL_KEYS = ['node_path', 'node_sha256', 'native_signature', 'node_signature'];
const installKeys = i => [...INSTALL_KEYS, ...REMOTE_SEAL_KEYS.filter(key => i?.[key] !== undefined)];
function sameInstallation(a, b) { return INSTALL_KEYS.every(key => a[key] === b[key])
  && REMOTE_SEAL_KEYS.every(key => JSON.stringify(a[key] ?? null) === JSON.stringify(b[key] ?? null)); }
const probeSignature = v => Array.isArray(v) && v.length === 8 && v.every(x => typeof x === 'string' && /^\d+$/.test(x));
// The exact installation key set of a saved row: the base keys plus only the optional SSH seal
// keys, each well formed, and only on a named-host row that carries node_path. Any other key refuses.
function installationKeysAccepted(i) {
  return !!i && typeof i === 'object' && !Array.isArray(i) && exactKeys(i, installKeys(i))
    && (installKeys(i).length === INSTALL_KEYS.length || (typeof i.remote_host === 'string' && HOST.test(i.remote_host)
      && text(i.node_path) && path.isAbsolute(i.node_path) && (i.node_sha256 === undefined || hash(i.node_sha256))
      && [i.native_signature, i.node_signature].every(v => v === undefined || probeSignature(v))));
}

/** instanceId is a stable, explicit instance identity, not a process/lease ID. apiBase binds the
 * selected running instance endpoint. No writes occur at construction/read failure. Local CLI
 * sources restore synchronously; SSH restoration requires explicit asynchronous source-host verification.
 */
function createClaudeContextWindowRegistry({ dataDir, instanceId, apiBase,
  maxRegistrations = 64, surface = 'claude-code', nativeHomeDir = os.homedir() } = {}) {
  if (!text(dataDir) || !text(instanceId, 256) || !Number.isSafeInteger(maxRegistrations)
    || maxRegistrations < 1 || maxRegistrations > 64
    || !['claude-code', 'claude-code-desktop'].includes(surface)) throw TypeError('bounded private instance registry required');
  const desktop = surface === 'claude-code-desktop';
  const bindingFor = input => registryBindingFor(input, desktop);
  const fileName = desktop ? 'claude-desktop-context-sources.json' : FILE_NAME;
  const sourceDirectory = desktop ? 'claude-desktop-context-sources' : SOURCE_DIRECTORY;
  directory(dataDir);
  const base = loopbackBase(apiBase), sourceRoot = path.join(dataDir, sourceDirectory);
  const indexPath = path.join(dataDir, fileName);
  const active = new Map();
  const verifyExecutable = createFileVerifier();
  const desktopRearms = new WeakMap();
  const nativeGates = new WeakMap();
  const nativeGateAnchors = new Map();
  let desktopRearmRevision = 0;
  const readHashes = new WeakMap();
  const taskOperations = new Map();
  let operationSerial = 0;
  let lastError = null;
  function beginTask(task, installation = '') {
    nativeGateAnchors.delete(task);
    const operation = { serial: ++operationSerial, installation };
    taskOperations.set(task, operation);
    while (taskOperations.size > maxRegistrations * 2) taskOperations.delete(taskOperations.keys().next().value);
    return operation;
  }

  function installationShape(i) {
    if (!exactKeys(i, installKeys(i)) || !text(i.installation_id, 256) || !hash(i.installation_epoch)
      || (installKeys(i).length > INSTALL_KEYS.length && (!i.remote_host || !text(i.node_path) || !path.isAbsolute(i.node_path)
        || (i.node_sha256 !== undefined && !hash(i.node_sha256))
        || [i.native_signature, i.node_signature].some(v => v !== undefined && !probeSignature(v))))
      || !hash(i.module_sha256) || !hash(i.helper_sha256) || !hash(i.native_sha256)
      || !text(i.native_version, 64) || !/^\d+\.\d+\.\d+$/.test(i.native_version)
      || !(i.remote_host === '' || !desktop && HOST.test(i.remote_host)) || !text(i.directory)
      || (i.remote_host ? !/^\/private\/tmp\/orchestra-claude-context-[a-f0-9-]{36}$/.test(i.directory) : path.dirname(i.directory) !== sourceRoot)
      || !text(i.native_executable) || !path.isAbsolute(i.native_executable)) throw Error('invalid local installation');
  }
  function bindingShape(b) {
    if (!exactKeys(b, BINDING_KEYS) || !text(b.task_id, 256) || !text(b.binding_epoch, 256)
      || !text(b.watch_key, 16384) || !['watch_source_epoch', 'watch_linked_at']
        .every(key => b[key] === '' || text(b[key], 256))) throw Error('invalid saved binding');
    let tuple; try { tuple = JSON.parse(b.watch_key); } catch { throw Error('invalid watch tuple'); }
    if (!Array.isArray(tuple) || tuple.length !== 7 || tuple[0] !== 'ide_agent' || tuple[1] !== 'claude'
      || !(desktop ? tuple[2] === 'claude-code-desktop' : ['cli', 'terminal', 'claude-code'].includes(tuple[2]))
      || !(desktop ? ['', 'local'].includes(tuple[3]) : ['', 'local', 'ssh'].includes(tuple[3]))
      || (tuple[3] === 'ssh' ? !HOST.test(tuple[4]) : tuple[4] !== '')
      || !text(tuple[5], 256) || !text(tuple[6]) || !path.isAbsolute(tuple[6])) {
      throw Error('invalid named-host watch tuple');
    }
  }
  function shape(row) {
    if (!exactKeys(row, ROW_KEYS) && !(desktop && exactKeys(row, [...ROW_KEYS, 'task_created_at'])
      && text(row.task_created_at, 256) && Number.isFinite(Date.parse(row.task_created_at)))) throw Error('invalid registry row');
    installationShape(row.installation); bindingShape(row.binding);
    const tuple = JSON.parse(row.binding.watch_key);
    if ((tuple[3] === 'ssh' ? tuple[4] : '') !== row.installation.remote_host) throw Error('installation host differs from binding');
    if (!exactKeys(row.pins, PIN_KEYS) || !PIN_KEYS.every(key => hash(row.pins[key]))) throw Error('invalid source pins');
  }
  function empty() { return { schema: 1, instance_id: instanceId, api_base: base,
    source_root: sourceRoot, registrations: [] }; }
  function read() {
    try {
      directory(dataDir);
      let value, indexHash;
      try {
        const file = ownedFile(indexPath, MAX_INDEX_BYTES, true);
        if (file.stat.nlink !== 1 || (file.stat.mode & 0o777) !== 0o600
          || !file.bytes.length || file.bytes.at(-1) !== 10) throw Error('unsafe or partial registry index');
        const decoded = file.bytes.toString('utf8');
        if (!Buffer.from(decoded).equals(file.bytes)) throw Error('invalid registry encoding');
        value = JSON.parse(decoded);
        indexHash = file.sha256;
      } catch (error) {
        // Missing means unregistered. A broken link is not a missing index.
        if (error.code === 'ENOENT' && !fs.existsSync(indexPath)) {
          try { fs.lstatSync(indexPath); } catch (missing) {
            if (missing.code === 'ENOENT') { const value = empty(); readHashes.set(value, null); lastError = null; return value; }
          }
        }
        throw error;
      }
      if (!exactKeys(value, ['schema', 'instance_id', 'api_base', 'source_root', 'registrations'])
        || value.schema !== 1 || value.instance_id !== instanceId || value.api_base !== base
        || value.source_root !== sourceRoot || !Array.isArray(value.registrations)
        || value.registrations.length > maxRegistrations) throw Error('registry instance/schema/bound mismatch');
      const tasks = new Set(), installations = new Map();
      for (const row of value.registrations) {
        shape(row);
        if (tasks.has(row.binding.task_id)) throw Error('duplicate task registration');
        tasks.add(row.binding.task_id);
        const previous = installations.get(row.installation.installation_id);
        if (previous && (!sameInstallation(previous.installation, row.installation)
          || PIN_KEYS.some(key => previous.pins[key] !== row.pins[key]))) throw Error('conflicting installation registration');
        installations.set(row.installation.installation_id, row);
      }
      lastError = null;
      readHashes.set(value, indexHash);
      return value;
    } catch (error) { active.clear(); lastError = error.message; return null; }
  }
  function sourcePins(i) {
    if (i.remote_host) {
      installationShape(i);
      throw Error('remote source snapshot unavailable');
    }
    installationShape(i); directory(dataDir); directory(sourceRoot, true); directory(i.directory, true);
    const pluginRelative = desktop ? 'marketplace/plugins/orchestra-desktop-context-source-' + i.installation_id.slice(0, 8) : '';
    directory(path.join(i.directory, pluginRelative, 'hooks'), true);
    directory(path.join(i.directory, pluginRelative, '.claude-plugin'), true);
    const configPath = path.join(i.directory, 'source-private.json');
    const configFile = ownedFile(configPath, MAX_SOURCE_BYTES, true);
    const config = JSON.parse(configFile.bytes.toString('utf8'));
    if (config.schema !== (desktop ? 2 : 1) || config.directory !== i.directory || config.remote_host !== ''
      || config.installation_id !== i.installation_id || config.installation_epoch !== i.installation_epoch
      || config.config_path !== configPath || config.helper_path !== path.join(i.directory,
        desktop ? 'claude-desktop-context-source.js' : 'claude-context-source.js')
      || config.module_path !== path.join(i.directory, pluginRelative, 'hooks/window.ts')
      || config.native_executable !== i.native_executable || config.native_sha256 !== i.native_sha256
      || config.native_version !== i.native_version || !hash(config.installation_capability)
      || config.enroll_url !== base + (desktop ? '/api/claude-desktop-context/challenge' : '/api/claude-context/enroll')
      || config.receipt_url !== base + (desktop ? '/api/claude-desktop-context/receipt' : '/api/claude-context/receipt')
      || (desktop && (config.surface !== 'claude-code-desktop' || config.layout !== 'relative-marketplace-v2'
        || config.plugin_name !== 'orchestra-desktop-context-source-' + i.installation_id.slice(0, 8)))
      || !text(config.node_path) || !path.isAbsolute(config.node_path)) throw Error('source config seal/instance mismatch');
    const privatePin = file => {
      const checked = ownedFile(file, MAX_SOURCE_BYTES, true);
      if (checked.stat.nlink !== 1 || (checked.stat.mode & 0o777) !== 0o600) throw Error('unsafe source file links/mode');
      return checked.sha256;
    };
    if (configFile.stat.nlink !== 1 || (configFile.stat.mode & 0o777) !== 0o600) throw Error('unsafe private config');
    const pins = { config: configFile.sha256, module: privatePin(config.module_path), helper: privatePin(config.helper_path),
      hooks: privatePin(path.join(i.directory, pluginRelative, 'hooks/hooks.json')),
      manifest: desktop ? sha(JSON.stringify([privatePin(path.join(i.directory, pluginRelative, '.claude-plugin/plugin.json')),
        privatePin(path.join(i.directory, 'marketplace/.claude-plugin/marketplace.json'))]))
        : privatePin(path.join(i.directory, '.claude-plugin/plugin.json')),
      // Reopen with nofollow and check the physical fingerprint on each
      // read. Rehash the large SDK executable only when that identity changes.
      native: verifyExecutable(i.native_executable, i.native_sha256, MAX_NATIVE_BYTES) ? i.native_sha256 : null,
      node: ownedFile(config.node_path, MAX_NATIVE_BYTES).sha256 };
    if (pins.module !== i.module_sha256 || pins.helper !== i.helper_sha256 || pins.native !== i.native_sha256) {
      throw Error('source or binary changed');
    }
    return pins;
  }
  function checkedLoad(broker, row) {
    if (row.installation.remote_host) throw Error('remote restoration requires asynchronous verification');
    if (typeof broker?.loadLocalInstallation !== 'function') throw Error('current broker loader required');
    const before = sourcePins(row.installation);
    if (PIN_KEYS.some(key => before[key] !== row.pins[key])) throw Error('registered source changed');
    const i = row.installation;
    const loaded = broker.loadLocalInstallation({ directory: i.directory, nativeExecutable: i.native_executable,
      nativeSha256: i.native_sha256, nativeVersion: i.native_version });
    if (!sameInstallation(i, loaded)) throw Error('broker installation differs from registration');
    const after = sourcePins(i);
    if (PIN_KEYS.some(key => before[key] !== after[key])) throw Error('source changed during restoration');
    return loaded;
  }
  function write(value) {
    const bytes = Buffer.from(JSON.stringify(value) + '\n');
    if (bytes.length > MAX_INDEX_BYTES || value.registrations.length > maxRegistrations) throw Error('registry capacity exceeded');
    directory(dataDir);
    // Reject an unsafe existing target before atomic replacement; never overwrite forensic errors.
    const latest = read();
    if (!latest) throw Error('registry unreadable; original index preserved');
    if (!readHashes.has(value) || readHashes.get(value) !== readHashes.get(latest)) throw Error('registry changed; original index preserved');
    const temp = path.join(dataDir, '.' + fileName + '.' + crypto.randomBytes(12).toString('hex'));
    let fd;
    try {
      fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
        | fs.constants.O_NOFOLLOW, 0o600);
      fs.fchmodSync(fd, 0o600); fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
      directory(dataDir); fs.renameSync(temp, indexPath);
      // Flush the containing directory as well as the file for durable rename on supported hosts.
      const dirFd = fs.openSync(dataDir, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  function resultError(error) { lastError = error.message; return { ok: false, error: lastError }; }
  function register({ broker, installation, taskId, watch, bindingEpoch, task = null } = {}) {
    beginTask(taskId, installation?.installation_id);
    // Explicit register is a new authorization. Replacing a task can never keep its old consent.
    if (typeof taskId === 'string') active.delete(taskId);
    try {
      const value = read(); if (!value) throw Error('registry unreadable; original index preserved');
      const i = Object.fromEntries(INSTALL_KEYS.map(key => [key, installation?.[key]]));
      const row = { installation: i, binding: bindingFor({ taskId, watch, bindingEpoch }), pins: sourcePins(i) };
      if (desktop && task !== null) {
        const owner = JSON.parse(require('./claude_plugin_context_window_protocol').dataSignature(task));
        if (owner.id !== taskId || !text(owner.created_at, 256) || !Number.isFinite(Date.parse(owner.created_at))
          || !['watch_tracking','paused_watch_tracking','completed_watch_tracking'].some(k=>taskSlot(task,k)===watch)) throw Error('exact Desktop grant owner required');
        row.task_created_at = owner.created_at;
      }
      shape(row); const loaded = checkedLoad(broker, row);
      for (const old of value.registrations) {
        if (old.binding.task_id !== taskId && old.installation.installation_id === i.installation_id
          && (!sameInstallation(old.installation, i) || PIN_KEYS.some(key => old.pins[key] !== row.pins[key]))) {
          throw Error('conflicting installation registration');
        }
      }
      value.registrations = value.registrations.filter(old => old.binding.task_id !== taskId);
      value.registrations.push(row); write(value);
      active.set(taskId, row); lastError = null;
      return { ok: true, installation: loaded, consent: consent(row) };
    } catch (error) { return resultError(error); }
  }
  function consent(row) { return Object.freeze({ allowed: true,
    source_key: row.installation.installation_id,
    // Changing only the durable binding epoch must also invalidate an already admitted proof.
    // This is a consent version, not an installation/load capability or a producer attestation.
    epoch: sha(JSON.stringify([row.installation.installation_epoch,
      ...BINDING_KEYS.map(key => row.binding[key])])) }); }
  function restore({ broker, currentBindings = [] } = {}) {
    if (desktop) desktopRearmRevision++;
    active.clear();
    const value = read(); if (!value) return { ok: false, error: lastError, registrations: [], errors: [] };
    try {
      if (!Array.isArray(currentBindings) || currentBindings.length > maxRegistrations) throw Error('bounded current bindings required');
      const bindings = currentBindings.map(bindingFor), tasks = new Set();
      for (const b of bindings) { if (tasks.has(b.task_id)) throw Error('ambiguous current task'); tasks.add(b.task_id); beginTask(b.task_id); }
      const registrations = [], errors = [], loaded = new Map();
      for (const row of value.registrations) {
        if (row.installation.remote_host) continue; // separate explicit async source-host restoration
        const current = bindings.find(b => sameBinding(row.binding, b));
        if (!current) continue;
        try {
          const id = row.installation.installation_id;
          const installation = loaded.get(id) || checkedLoad(broker, row); loaded.set(id, installation);
          active.set(row.binding.task_id, row);
          registrations.push({ installation, task_id: row.binding.task_id, watch_key: row.binding.watch_key,
            binding_epoch: row.binding.binding_epoch, consent: consent(row) });
        } catch (error) { errors.push({ task_id: row.binding.task_id, error: error.message }); }
      }
      lastError = errors.length ? 'One or more registered sources unavailable' : null;
      return { ok: errors.length === 0, registrations, errors };
    } catch (error) { return { ...resultError(error), registrations: [], errors: [] }; }
  }
  function consentFor(input) {
    try {
      const b = bindingFor(input), saved = active.get(b.task_id);
      if (!saved || !sameBinding(saved.binding, b)) return null;
      const value = read(); if (!value) { active.clear(); return null; }
      const row = value.registrations.find(r => sameBinding(r.binding, b));
      if (!row || !sameInstallation(row.installation, saved.installation)
        || PIN_KEYS.some(key => row.pins[key] !== saved.pins[key])) { active.delete(b.task_id); return null; }
      return consent(row); // Broker still independently checks current process/source on every read.
    } catch { return null; }
  }
  // A native gate is still the same human query. This private ticket transfers
  // consent only around the stock writer; it never enrolls/renews a producer or
  // manufactures a context observation. No local-file fallback exists for SSH.
  function nativeGateScope(watch) {
    return JSON.stringify([bindingKeyForWatch(watch), watch.source_epoch || '',
      watch.workspace_path || '', watch.execution_mode || '', watch.model || '']);
  }
  function nativeGateOwner(task) {
    if (!task || typeof task !== 'object' || isProxy(task)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(task))) throw Error('passive native gate owner required');
    const view = {};
    for (const key of ['id', 'created_at', 'status', 'claude_context_source_epoch', 'watch_tracking',
      'paused_watch_tracking', 'completed_watch_tracking', 'cursor_tracking', 'watch_finished']) {
      const descriptor = Object.getOwnPropertyDescriptor(task, key);
      if (descriptor && !Object.hasOwn(descriptor, 'value')) throw Error('native gate owner accessor');
      view[key] = descriptor?.value;
      if (view[key] && typeof view[key] === 'object' && isProxy(view[key])) throw Error('native gate owner proxy');
    }
    require('./claude_plugin_context_window_protocol').dataSignature({ id: view.id, created_at: view.created_at,
      status: view.status, epoch: view.claude_context_source_epoch });
    if (view.watch_finished) require('./claude_plugin_context_window_protocol').dataSignature(view.watch_finished);
    return view;
  }
  function nativeGateProof(watch, installation, hooks, at, prior, anchor = null) {
    const need = ok => { if (!ok) throw Error('native CLI gate source mismatch'); };
    const { aliases } = require('./claude_plugin_context_window_protocol');
    need(Number.isSafeInteger(at) && Array.isArray(hooks) && !isProxy(hooks) && hooks.length <= 5000);
    const field = (value, key) => {
      if (!value || typeof value !== 'object') return undefined;
      need(!isProxy(value)); const descriptor = Object.getOwnPropertyDescriptor(value, key);
      need(!descriptor || Object.hasOwn(descriptor, 'value')); return descriptor?.value;
    };
    const role = row => field(field(row, 'body'), 'hook_event_name') || field(field(row, 'body'), 'event_name');
    const copy = row => {
      require('./inert_json').inert(row);
      const bytes = JSON.stringify(row); need(Buffer.byteLength(bytes) <= 1024 * 1024); // the hook route's existing body bound
      return JSON.parse(bytes);
    };
    need(watch.kind === 'ide_agent' && watch.provider === 'claude' && watch.source === 'local'
      && ['cli', 'terminal', 'claude-code'].includes(watch.surface)
      && !watch.host && !watch.remote_host && !watch.remoteHost
      && ['', 'local'].includes(watch.execution_mode || ''));
    const file = require('./claude_tracker').assertAllowedClaudeTranscriptPath(watch.transcript_path, nativeHomeDir);
    need(path.basename(file, '.jsonl') === watch.session_id);
    const source = ownedFile(file, 16 * 1024 * 1024);
    need(source.stat.nlink === 1 && source.bytes.length > 0 && source.bytes.at(-1) === 10);
    for (const previous of [prior, anchor?.proof].filter(Boolean))
      need(source.stat.dev === previous.source.stat.dev && source.stat.ino === previous.source.stat.ino
        && source.bytes.length >= previous.source.bytes.length
        && source.bytes.subarray(0, previous.source.bytes.length).equals(previous.source.bytes));
    const rows = source.bytes.toString('utf8').trimEnd().split('\n').map(JSON.parse);
    need(rows.length <= 20000);
    const roots = rows.filter(r => r.type === 'user' && r.origin?.kind === 'human');
    const query = roots.at(-1);
    const headers = (value, omit = []) => aliases(Object.fromEntries(Object.entries(value)
      .filter(([key]) => !omit.includes(key))), { sessionId: watch.session_id, queryId: query?.uuid,
      epoch: value === watch ? watch.source_epoch : undefined });
    need(headers(watch));
    const root = r => r?.isSidechain === false && r.sessionId === watch.session_id
      && (!r.session_id || r.session_id === watch.session_id) && r.cwd === watch.workspace_path
      && r.entrypoint === 'cli' && r.version === installation.native_version
      && !r.agentId && !r.agent_id && !r.parentToolUseId && !r.parent_tool_use_id
      && headers(r, ['message', 'toolUseResult', 'permissionDecision', 'serverClassifierContext']);
    need(query && root(query) && query.promptSource === 'typed' && query.turnOrigin === 'human'
      && typeof query.message?.content === 'string' && query.message.role === 'user'
      && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(query.promptId || '')
      && Date.parse(query.timestamp) <= at);
    const continued = anchor && query.uuid === anchor.proof.query.uuid && query.promptId === anchor.proof.query.promptId
      && Date.parse(query.timestamp) >= Date.parse(anchor.original_linked_at);
    need(Date.parse(query.timestamp) >= Date.parse(watch.linked_at) || continued);
    if (prior) need(query.uuid === prior.query.uuid && query.promptId === prior.query.promptId);
    const positions = new Map();
    rows.forEach((r, index) => { if (r.uuid) { need(!positions.has(r.uuid)); positions.set(r.uuid, index); } });
    const descended = row => {
      let index = positions.get(row.uuid), count = 0;
      while (index != null && ++count <= rows.length) {
        const current = rows[index];
        if (current.uuid === query.uuid) return true;
        if (current.isSidechain !== false || current.sessionId && current.sessionId !== watch.session_id) return false;
        const parent = positions.get(current.parentUuid);
        if (parent == null || parent >= index) return false;
        index = parent;
      }
      return false;
    };
    // Only four roles can prove this gate. MessageDisplay, PostToolBatch,
    // notifications and child-stop payloads are neither owner envelopes nor
    // permission evidence. Do not clone or interpret their nested tool bodies.
    const roles = new Set(['UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse']);
    const own = hooks.filter(h => roles.has(role(h)) && field(field(h, 'body'), 'session_id') === watch.session_id
      && field(field(h, 'body'), 'transcript_path') === file && field(field(h, 'body'), 'cwd') === query.cwd
      && field(field(h, 'body'), 'prompt_id') === query.promptId);
    const submit = own.filter(h => role(h) === 'UserPromptSubmit').map(copy);
    need(submit.length === 1 && submit[0].body.prompt === query.message.content);
    const rawGate = prior ? own.find(h => field(h, 'seq') === prior.gate.seq) : own.filter(h => role(h) === 'PermissionRequest').at(-1);
    need(rawGate); const gate = copy(rawGate); need(role(gate) === 'PermissionRequest');
    const rawPre = own.filter(h => role(h) === 'PreToolUse' && field(h, 'seq') < gate.seq).at(-1);
    need(rawPre); const pre = copy(rawPre);
    need(pre && pre.seq > submit[0].seq && pre.body.tool_name === gate.body.tool_name
      && equal(pre.body.tool_input, gate.body.tool_input));
    need(typeof pre.body.tool_use_id === 'string' && pre.body.tool_use_id.length > 0
      && [null, undefined, '', pre.body.tool_use_id].includes(gate.body.tool_use_id));
    const toolId = pre.body.tool_use_id;
    const posts = own.filter(h => role(h) === 'PostToolUse' && field(field(h, 'body'), 'tool_use_id') === toolId).map(copy);
    need([...submit, gate, pre, ...posts].every(h => Number.isSafeInteger(h.seq) && Number.isSafeInteger(h.t_ms)
      && (h.provider == null || h.provider === 'claude')
      && h.t_ms >= Date.parse(query.timestamp) && h.t_ms <= at
      && (!h.body.event_name || !h.body.hook_event_name || h.body.event_name === h.body.hook_event_name)
      && !h.body.agent_id && !h.body.agentId && !h.body.remote_host && !h.body.host && !h.body.remoteHost
      && headers(h.body, ['tool_input', 'tool_response', 'tool_use_id', 'prompt'])));
    const evidence = [submit[0], pre, gate];
    if (prior) need(equal(evidence, prior.evidence));
    const allCalls = rows.flatMap(r => (r.message?.content && Array.isArray(r.message.content) ? r.message.content : [])
      .filter(b => b.type === 'tool_use').map(b => ({ r, b })));
    const calls = allCalls.filter(c => c.b.id === toolId);
    const results = rows.filter(r => r.type === 'user' && Array.isArray(r.message?.content)
      && r.message.content.some(b => b.type === 'tool_result' && b.tool_use_id === toolId));
    const kind = pre.body.tool_name === 'AskUserQuestion' ? 'question' : 'permission';
    if (!prior && calls.length === 0) {
      // Native hooks can precede the transcript writer's flush. Retain only an
      // append-only human/source prefix and the authenticated gate headers here.
      // No native call is asserted, and no consent is transferred until resume
      // independently reads and checks the complete native call AND result.
      need(results.length === 0 && posts.length === 0 && allCalls.filter(c => descended(c.r)).every(c =>
        own.some(h => role(h) === 'PostToolUse' && field(field(h, 'body'), 'tool_use_id') === c.b.id
          && field(h, 'seq') < pre.seq)));
      return { source, query, call: null, expected_tool_use_id: toolId, evidence, gate, kind };
    }
    need(calls.length === 1); const call = calls[0];
    need(root(call.r) && descended(call.r) && call.r.type === 'assistant' && call.b.name === pre.body.tool_name
      && equal(call.b.input, pre.body.tool_input) && (!call.b.caller || call.b.caller.type === 'direct')
      && call.b.input?.run_in_background !== true && call.b.input?.background !== true
      && Date.parse(call.r.timestamp) <= pre.t_ms && pre.t_ms <= gate.t_ms);
    if (!prior) need(results.length === 0 && posts.length === 0);
    else {
      need((prior.call?.b.id || prior.expected_tool_use_id) === call.b.id && results.length === 1 && posts.length === 1);
      const result = results[0], post = posts[0];
      need(root(result) && descended(result) && result.promptId === query.promptId
        && result.sourceToolAssistantUUID === call.r.uuid && result.permissionDecision?.decision === 'accept'
        && result.message.content.every(b => b.type !== 'tool_result' || b.is_error !== true)
        && post.seq > gate.seq && post.t_ms > gate.t_ms && post.body.tool_name === call.b.name
        && equal(post.body.tool_response, result.toolUseResult)
        && (kind === 'question' ? equal(post.body.tool_input?.questions, call.b.input.questions)
          : equal(post.body.tool_input, call.b.input)));
    }
    return { source, query, call, evidence, gate, kind };
  }
  function nativeGateTransfer(kind, { broker, task, watch, bindingEpoch, hooks, transition,
    currentTask, reauthorize, now = Date.now } = {}) {
    if (typeof transition !== 'function') throw Error('actual native gate transition required');
    let ran = false, pending;
    const run = () => { if (!ran) { ran = true; return transition(); } };
    try {
      if (desktop || !['pause', 'resume'].includes(kind) || currentTask?.() !== task) return false;
      const owner = nativeGateOwner(task);
      require('./claude_plugin_context_window_protocol').dataSignature(watch);
      const b = passiveRearmBinding(task.id, watch, bindingEpoch), saved = active.get(task.id), value = read();
      const row = value?.registrations.find(r => sameBinding(r.binding, b));
      if (!saved || !row || !sameBinding(saved.binding, b) || !sameInstallation(saved.installation, row.installation)
        || PIN_KEYS.some(k => saved.pins[k] !== row.pins[k]) || !text(task.created_at)) return false;
      checkedLoad(broker, row);
      if (currentTask() !== task || taskSlot(task, 'id') !== owner.id || taskSlot(task, 'created_at') !== owner.created_at
        || taskSlot(task, 'claude_context_source_epoch') !== owner.claude_context_source_epoch) return false;
      const before = consent(row), scope = nativeGateScope(watch), oldLink = watch.linked_at;
      if (kind === 'pause') {
        nativeGates.delete(task);
        if (task.watch_tracking !== watch || task.paused_watch_tracking || task.watch_finished) return false;
        const held = nativeGateAnchors.get(task.id);
        const anchor = held && held.task === task && held.watch === watch && held.created === task.created_at
          && held.scope === scope && sameBinding(held.binding, b) ? held : null;
        const proof = nativeGateProof(watch, row.installation, hooks, now(), null, anchor);
        const operation = beginTask(task.id, row.installation.installation_id);
        run();
        if (currentTask() !== task || task.created_at !== owner.created_at || task.paused_watch_tracking !== watch || task.watch_tracking
          || task.watch_finished?.needs_input !== true || watch.clear_gate !== proof.kind
          || watch.clear_event_name !== 'PermissionRequest' || watch.clear_session_id !== watch.session_id
          || !['', proof.call?.b.id || proof.expected_tool_use_id].includes(watch.clear_tool_use_id || '')
          || nativeGateScope(watch) !== scope || watch.linked_at !== oldLink) return false;
        nativeGates.set(task, { task, watch, row, proof, operation, scope, created: task.created_at,
          marker: task.watch_finished, clear: watch.clear_gate, before, anchor });
        return true;
      }
      pending = nativeGates.get(task); nativeGates.delete(task);
      if (!pending || pending.watch !== watch || pending.created !== task.created_at || pending.marker !== task.watch_finished
        || task.paused_watch_tracking !== watch || task.watch_tracking || task.watch_finished?.needs_input !== true
        || watch.clear_gate !== pending.clear || nativeGateScope(watch) !== pending.scope
        || taskOperations.get(task.id) !== pending.operation || !sameBinding(row.binding, pending.row.binding)
        || typeof reauthorize !== 'function') return false;
      const proof = nativeGateProof(watch, row.installation, hooks, now(), pending.proof, pending.anchor);
      run();
      if (currentTask() !== task || task.created_at !== pending.created || task.watch_tracking !== watch
        || task.paused_watch_tracking || task.watch_finished || !['waiting', 'done'].includes(task.status)
        || nativeGateScope(watch) !== scope || !(Date.parse(watch.linked_at) > Date.parse(oldLink))
        || Date.parse(watch.linked_at) > now() || watch.clear_gate || watch.clear_cancelled) return false;
      const latest = read();
      if (!latest?.registrations.some(r => sameBinding(r.binding, row.binding) && sameInstallation(r.installation, row.installation)
        && PIN_KEYS.every(k => r.pins[k] === row.pins[k]))) return false;
      const nextEpoch = crypto.randomBytes(32).toString('hex');
      const next = { ...row, binding: passiveRearmBinding(task.id, watch, nextEpoch) };
      latest.registrations = latest.registrations.map(r => r.binding.task_id === task.id ? next : r);
      write(latest); active.set(task.id, next); task.claude_context_source_epoch = nextEpoch;
      reauthorize({ owner_id: task.id, before, after: consent(next), old_linked_at: oldLink,
        watch, native_prompt_id: proof.query.promptId });
      nativeGateAnchors.set(task.id, { task, watch, created: task.created_at, scope, binding: next.binding, proof,
        original_linked_at: pending.anchor && pending.anchor.proof.query.uuid === proof.query.uuid
          ? pending.anchor.original_linked_at : oldLink });
      while (nativeGateAnchors.size > maxRegistrations) nativeGateAnchors.delete(nativeGateAnchors.keys().next().value);
      return true;
    } catch { return false; }
    finally { if (!ran) run(); }
  }
  // CLI root consent continuity. Durable withdrawal precedes the stock writer;
  // failure/crash leaves no restorable grant. The captured native load is checked
  // on both sides, then discarded: no lease or value crosses this boundary.
  function nativeRootRearm({ task, watch, body, snapshot, transition, currentTask, captureSource } = {}) {
    if (typeof transition !== 'function') throw Error('actual native root transition required');
    let ran = false, operation;
    const run = () => { if (!ran) { ran = true; return transition(); } };
    try {
      const { dataSignature } = require('./claude_plugin_context_window_protocol');
      const { nativeRootPrompt, resumedWatch } = require('./claude_context_window_native_rearm');
      const owner = nativeGateOwner(task), originalWatch = dataSignature(watch);
      if (desktop || currentTask?.() !== task || typeof captureSource !== 'function'
        || owner.completed_watch_tracking !== watch || owner.watch_tracking || owner.paused_watch_tracking || owner.cursor_tracking
        || !owner.watch_finished || owner.watch_finished.needs_input || owner.watch_finished.cancelled
        || owner.watch_finished.gate_kind || watch.clear_cancelled || watch.clear_gate
        || !['todo','done'].includes(owner.status) || !text(owner.created_at)
        || !nativeRootPrompt(watch, body, snapshot)) return false;
      const b = passiveRearmBinding(owner.id, watch, owner.claude_context_source_epoch), saved = active.get(owner.id), value = read();
      const row = value?.registrations.find(r => sameBinding(r.binding, b));
      const pins = row && sourcePins(row.installation);
      if (!saved || !row || !sameBinding(saved.binding, b) || !sameInstallation(saved.installation, row.installation)
        || PIN_KEYS.some(k => saved.pins[k] !== row.pins[k] || pins[k] !== row.pins[k])) return false;
      const sourceCurrent = captureSource({ owner_id: owner.id, watch, snapshot, consent: consent(row) });
      if (typeof sourceCurrent !== 'function' || !sourceCurrent() || currentTask() !== task
        || dataSignature(watch) !== originalWatch || taskSlot(task, 'created_at') !== owner.created_at) return false;
      operation = beginTask(owner.id, row.installation.installation_id);
      value.registrations = value.registrations.filter(r => r.binding.task_id !== owner.id);
      write(value); active.delete(owner.id);
      run();
      const nextBinding = passiveRearmBinding(owner.id, watch, owner.claude_context_source_epoch);
      if (currentTask() !== task || taskSlot(task, 'created_at') !== owner.created_at
        || taskSlot(task, 'claude_context_source_epoch') !== owner.claude_context_source_epoch
        || taskSlot(task, 'watch_tracking') !== watch || taskSlot(task, 'completed_watch_tracking')
        || taskSlot(task, 'paused_watch_tracking') || taskSlot(task, 'cursor_tracking') || taskSlot(task, 'watch_finished')
        || BINDING_KEYS.some(k => k !== 'watch_linked_at' && b[k] !== nextBinding[k])
        || !(Date.parse(watch.linked_at) > Date.parse(b.watch_linked_at))
        || dataSignature(watch) !== dataSignature(resumedWatch(JSON.parse(originalWatch), watch.linked_at))
        || taskOperations.get(owner.id) !== operation || !sourceCurrent()) return false;
      const latest = read();
      const finalPins = sourcePins(row.installation);
      if (!latest || latest.registrations.some(r => r.binding.task_id === owner.id)
        || PIN_KEYS.some(k => finalPins[k] !== row.pins[k])) return false;
      const epoch = crypto.randomBytes(32).toString('hex');
      const next = { ...row, binding: passiveRearmBinding(owner.id, watch, epoch) };
      latest.registrations.push(next); write(latest); active.set(owner.id, next);
      task.claude_context_source_epoch = epoch; return true;
    } catch { return false; }
    finally { if (!ran) run(); }
  }
  // Internal Desktop native handoff only. Withdrawal is durable before stock
  // resume. A crash, failed proof or abandoned ticket leaves no restorable grant.
  // This ticket carries consent, never native source/admission authority.
  function passiveRearmBinding(taskId, watch, bindingEpoch) {
    const w = JSON.parse(require('./claude_plugin_context_window_protocol').dataSignature(watch));
    return bindingFor({ taskId, watch: w, bindingEpoch });
  }
  function captureDesktopRearm({ broker, task, watch, bindingEpoch } = {}) {
    if (!desktop) return null;
    try {
      const { dataSignature } = require('./claude_plugin_context_window_protocol');
      const taskSignature = dataSignature(task), watchSignature = dataSignature(watch);
      const owner = JSON.parse(taskSignature);
      if (!text(owner.id, 256) || !text(owner.created_at, 256)) return null;
      const b = passiveRearmBinding(owner.id, watch, bindingEpoch);
      if (taskSlot(task,'completed_watch_tracking') !== watch || taskSlot(task,'watch_tracking') || taskSlot(task,'paused_watch_tracking')
        || taskSlot(task,'cursor_tracking') || !taskSlot(task,'watch_finished') || taskSlot(task,'watch_finished').needs_input || watch.clear_cancelled) return null;
      const saved = active.get(task.id), value = read();
      const row = value?.registrations.find(r => sameBinding(r.binding, b));
      if (!row || !saved || !sameBinding(saved.binding, b) || row.task_created_at !== task.created_at
        || saved.task_created_at !== row.task_created_at || !sameInstallation(row.installation, saved.installation)
        || PIN_KEYS.some(k => row.pins[k] !== saved.pins[k])) return null;
      checkedLoad(broker, row);
      if (dataSignature(task) !== taskSignature || dataSignature(watch) !== watchSignature) return null;
      const operation = beginTask(task.id, row.installation.installation_id);
      value.registrations = value.registrations.filter(r => r.binding.task_id !== task.id);
      write(value); active.delete(task.id);
      const withdrawn = read(); if (!withdrawn || withdrawn.registrations.some(r => r.binding.task_id === task.id)) return null;
      const ticket = Object.freeze({ contract: 'claude-desktop-native-consent-handoff-v1' });
      desktopRearms.set(ticket, { task, watch, row, broker, operation, withdrawn, revision: desktopRearmRevision,
        created: task.created_at, stage: null });
      return ticket;
    } catch { return null; }
  }
  function rearmCurrent(ticket) {
    const p = desktopRearms.get(ticket);
    const owner = p ? JSON.parse(require('./claude_plugin_context_window_protocol').dataSignature(p.task)) : null;
    if (p) {
      require('./claude_plugin_context_window_protocol').dataSignature(p.watch); }
    if (!desktop || !p || p.revision !== desktopRearmRevision || taskOperations.get(p.row.binding.task_id) !== p.operation
      || owner.id !== p.row.binding.task_id || owner.created_at !== p.created) return null;
    const value = read();
    if (!value || readHashes.get(value) !== readHashes.get(p.withdrawn)
      || value.registrations.some(r => r.binding.task_id === p.row.binding.task_id)) return null;
    return p;
  }
  function stageDesktopRearm(ticket, { task, watch } = {}) {
    try {
      const p = rearmCurrent(ticket); if (!p || p.stage || p.task !== task || p.watch !== watch
        || taskSlot(task,'watch_tracking') !== watch || taskSlot(task,'paused_watch_tracking') || taskSlot(task,'watch_finished')) return false;
      const b = passiveRearmBinding(p.row.binding.task_id, watch, p.row.binding.binding_epoch);
      if (BINDING_KEYS.some(k => k !== 'watch_linked_at' && b[k] !== p.row.binding[k])
        || !(Date.parse(b.watch_linked_at) > Date.parse(p.row.binding.watch_linked_at))) return false;
      p.stage = b; return true;
    } catch { return false; }
  }
  function inspectDesktopRearm(ticket) {
    try {
      const p = rearmCurrent(ticket); if (!p?.stage) return null;
      return JSON.parse(JSON.stringify({ installation: p.row.installation, pins: p.row.pins,
        task_created_at: p.created, before: p.row.binding, after: p.stage }));
    } catch { return null; }
  }
  function commitDesktopRearm(ticket, { task, watch, bindingEpoch, current } = {}) {
    try {
      const p = rearmCurrent(ticket); if (!p?.stage || p.task !== task || p.watch !== watch
        || taskSlot(task,'watch_tracking') !== watch || taskSlot(task,'paused_watch_tracking') || taskSlot(task,'watch_finished')
        || typeof current !== 'function' || !text(bindingEpoch, 256)
        || bindingEpoch === p.row.binding.binding_epoch) return { ok: false };
      const old = passiveRearmBinding(p.row.binding.task_id, watch, p.row.binding.binding_epoch);
      if (!sameBinding(old, p.stage)) return { ok: false };
      const loaded = checkedLoad(p.broker, p.row);
      if (current() !== true || rearmCurrent(ticket) !== p || taskSlot(task,'watch_tracking') !== watch || taskSlot(task,'created_at') !== p.created
        || !sameBinding(passiveRearmBinding(p.row.binding.task_id, watch, p.row.binding.binding_epoch), p.stage)) return { ok: false };
      const next = { ...p.row, binding: passiveRearmBinding(p.row.binding.task_id, watch, bindingEpoch) };
      desktopRearms.delete(ticket); // failed CAS cannot be replayed with a mutated value
      p.withdrawn.registrations.push(next); write(p.withdrawn);
      active.set(task.id, next); lastError = null;
      return { ok: true, bindingEpoch, installation: loaded, consent: consent(next) };
    } catch { return { ok: false }; }
  }
  function cancelDesktopRearm(ticket) {
    const p = desktopRearms.get(ticket); desktopRearms.delete(ticket);
    if (p && taskOperations.get(p.row.binding.task_id) === p.operation) active.delete(p.row.binding.task_id);
  }
  function revoke(predicate) {
    for (const [task, operation] of taskOperations) if (predicate({ binding: { task_id: task }, installation: { installation_id: operation.installation } })) beginTask(task);
    for (const [task, row] of active) if (predicate(row)) active.delete(task);
    try {
      const value = read(); if (!value) throw Error('registry unreadable; original index preserved');
      const retained = value.registrations.filter(row => !predicate(row));
      if (retained.length !== value.registrations.length) { value.registrations = retained; write(value); }
      return { ok: true };
    } catch (error) { return resultError(error); }
  }
  return Object.freeze({ register, restore, consentFor,
    ...(!desktop ? { nativeGateTransfer, nativeRootRearm } : {}),
    ...(desktop ? { captureDesktopRearm, stageDesktopRearm, inspectDesktopRearm, commitDesktopRearm, cancelDesktopRearm } : {}),
    revokeTask: taskId => { beginTask(taskId); return revoke(row => row.binding.task_id === taskId); },
    revokeInstallation: installationId => revoke(row => row.installation.installation_id === installationId),
    status: () => { const value = read(); return { ok: !!value, registered: value?.registrations.length || 0,
      active: value ? active.size : 0, error: lastError }; }, indexPath, sourceRoot });
}

module.exports = { createClaudeContextWindowRegistry, FILE_NAME, SOURCE_DIRECTORY, MAX_INDEX_BYTES,
  INSTALL_KEYS, REMOTE_SEAL_KEYS, installationKeysAccepted };
