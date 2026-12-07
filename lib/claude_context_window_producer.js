'use strict';

// Owns producer admission and leases. HTTP auth selects a prepared installation/load; it does
// not establish native provenance. verifySession must consult a SERVER-owned admission/session
// source and return its exact tuple, never producer JSON or a boolean. No native provider launch.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { processAlive } = require('./process_identity');
const { hostScopeOf } = require('./hook_host_scope');
const { bindingKeyForWatch } = require('./live_feed_archive_store');
const { createClaudeContextAcquisitionStore, buildClaudeContextHttpCollector, MAX_RECEIPT_BYTES } = require('./claude_context_window_acquisition');
function claudeContextHelperPath(moduleDir = __dirname) {
  const file=path.resolve(moduleDir,'../scripts/claude-context-source.js');
  // The installer copies an actual nofollow file into its private source.
  // Electron's virtual archive path cannot provide that OS file identity.
  return file.replace(/\.asar([\\/])/g,'.asar.unpacked$1');
}
const HELPER = claudeContextHelperPath();
const MAX_FILE_BYTES = 256 * 1024, MAX_NATIVE_BYTES = 512 * 1024 * 1024;
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const text = value => typeof value === 'string' && value && value.trim() === value;
const random = () => crypto.randomBytes(32).toString('hex');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const equalSecret = (a, b) => hash(a) && hash(b) && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function ownedFile(file, maxBytes = MAX_FILE_BYTES, privateFile = false) {
  if (!path.isAbsolute(file) || fs.realpathSync(file) !== file) throw Error('source symlink/path mismatch');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.uid !== process.getuid() && !(maxBytes === MAX_NATIVE_BYTES && stat.uid === 0)) || stat.size > maxBytes
      || (stat.mode & (privateFile ? 0o077 : 0o022))) throw Error('source ownership/size/mode mismatch');
    const bytes = fs.readFileSync(fd);
    const after = fs.fstatSync(fd);
    if (stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs) throw Error('source raced');
    return { bytes, sha256: sha(bytes), stat };
  } finally { fs.closeSync(fd); }
}
// Digest cache checks a freshly nofollow-opened file's OS mutation fingerprint. Replacing bytes
// or the inode, changing metadata or linking it invalidates the cache; native binaries are large.
function createFileVerifier() {
  const cache = new Map();
  const fingerprint = stat => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.mode].join(':');
  return (file, expected, maxBytes = MAX_FILE_BYTES, privateFile = false) => {
    try {
      if (!path.isAbsolute(file) || fs.realpathSync(file) !== file) return false;
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || (stat.uid !== process.getuid() && !(maxBytes === MAX_NATIVE_BYTES && stat.uid === 0))
          || stat.size > maxBytes || (stat.mode & (privateFile ? 0o077 : 0o022))) return false;
        const signature = fingerprint(stat), cached = cache.get(file);
        if (cached?.signature === signature) return cached.sha256 === expected;
        // Keep the descriptor open while hashing so a rename cannot pair the
        // first inode's fingerprint with another inode's bytes.
        const bytes = fs.readFileSync(fd);
        if (bytes.length !== stat.size || fingerprint(fs.fstatSync(fd)) !== signature) return false;
        const digest = sha(bytes);
        cache.set(file, { signature, sha256: digest });
        while (cache.size > 32) cache.delete(cache.keys().next().value);
        return digest === expected;
      } finally { fs.closeSync(fd); }
    } catch { return false; }
  };
}
function ps(pid, field) {
  const result = spawnSync('ps', ['-ww', '-p', String(pid), '-o', field + '='],
    { encoding: 'utf8', timeout: 500, maxBuffer: 16384 });
  return result.status === 0 ? result.stdout.trim().replace(/\s+/g, ' ') : null;
}
function localProcess(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || !processAlive(pid)) return null;
  // Same normalized lstart semantics as process_identity, with a bounded OS probe here.
  const start = ps(pid, 'lstart'), executable = ps(pid, 'comm'), parent = Number(ps(pid, 'ppid'));
  if (!start || !executable || !path.isAbsolute(executable) || !Number.isSafeInteger(parent)) return null;
  // Linux ps comm can be a basename: fail closed rather than invent an executable path.
  return { pid, process_start: start, executable, parent_pid: parent, args: ps(pid, 'args') };
}
function localAncestry(pid, inspect = localProcess) {
  const rows = [], seen = new Set();
  for (let count = 0; count < 16 && pid > 1 && !seen.has(pid); count += 1) {
    seen.add(pid);
    const row = inspect(pid);
    if (!row) break;
    rows.push(row); pid = row.parent_pid;
  }
  return rows;
}
function loopbackUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.search || url.hash) throw Error('source-host loopback endpoint required');
  return url.href;
}
const REMOTE_SEAL_KEYS = ['node_sha256', 'native_signature', 'node_signature'];
function publicInstallation(record) {
  return Object.freeze({ installation_id: record.installation_id, installation_epoch: record.installation_epoch,
    directory: record.directory, plugin_path: record.directory, module_path: record.module_path,
    helper_path: record.helper_path, module_sha256: record.module_sha256, helper_sha256: record.helper_sha256,
    native_version: record.native_version, native_sha256: record.native_sha256, native_executable: record.native_executable,
    remote_host: record.remote_host, activation: 'prepared-native-admission-required',
    // SSH only: the host-held Node/native image seal, persisted so restoration and every later
    // verification compare the source host's reply with it (never with the reply's own config).
    ...(record.remote_host ? Object.fromEntries(['node_path', ...REMOTE_SEAL_KEYS]
      .filter(key => record[key] !== undefined).map(key => [key, record[key]])) : {}) });
}

function createClaudeContextProducerBroker({ store = createClaudeContextAcquisitionStore(), now = Date.now,
  leaseMs = 60000, pendingMs = 15000, maxSources = 64, verifySession,
  isSessionCurrent, inspectLocalProcess = localProcess,
  onObservation = null, observationNow = Date.now } = {}) {
  if (typeof verifySession !== 'function' || typeof isSessionCurrent !== 'function') throw TypeError('independent admission and synchronous session source verifier required');
  if (![leaseMs, pendingMs].every(value => Number.isFinite(value) && value > 0 && value <= 120000)
    || !Number.isSafeInteger(maxSources) || maxSources < 1 || maxSources > 1000) throw TypeError('bounded leases/capacity required');
  const installations = new Map(), sources = new Map(), tokens = new Map(), watchKeys = new Map();
  const fileMatches = createFileVerifier();
  function observeIngress(phase, installation, row, source = null) {
    if (typeof onObservation !== 'function') return null;
    try {
      const codec = require('./claude_context_ingress_recording');
      const input = { phase, stage: 'request', operation_id: crypto.randomUUID(),
        server_received_at_ms: observationNow(), installation: publicInstallation(installation),
        ...(phase === 'enroll' ? { native: row.native } : { receipt: row, binding: source.binding,
          admission: source.proof, lease_expires_at_ms: source.expires_at }) };
      const projected = codec.projectIngress(input);
      if (!projected) return null;
      try { onObservation(projected); } catch { /* observation never changes the source */ }
      return (accepted, metadata = {}) => {
        try {
          const decision = codec.projectIngress({ ...projected, ...metadata, stage: 'decision',
            decision_at_ms: observationNow(), accepted });
          if (decision) onObservation(decision);
        } catch { /* no recording failure can reject, renew or revoke a lease */ }
      };
    } catch { return null; }
  }

  function installationCurrent(i) {
    if (!i || i.revoked || installations.get(i.installation_id) !== i) return false;
    return Object.entries(i.pins).every(([file, pin]) => fileMatches(file, pin.sha256, pin.maxBytes, pin.privateFile));
  }
  function revoke(sourceId) {
    const source = sources.get(sourceId);
    if (!source) return;
    if (source.watchKey) { source.storeLease?.revoke(); watchKeys.delete(source.watchKey); }
    tokens.delete(source.capability); sources.delete(sourceId);
  }
  function nativeCurrent(s) {
    const p = inspectLocalProcess(s.binding.process_id);
    return !!p && p.process_start === s.binding.process_start && p.executable === s.installation.native_executable
      && fileMatches(p.executable, s.binding.native_sha256, MAX_NATIVE_BYTES);
  }
  function current(s) {
    if (!s || sources.get(s.binding.source_id) !== s || now() >= s.expires_at
      || (!s.watchKey && now() >= s.pending_until) || !installationCurrent(s.installation) || !nativeCurrent(s)) return false;
    try { return isSessionCurrent(s.proof, Object.freeze({ ...s.binding })) === true; } catch { return false; }
  }
  function sweep() { for (const [id, source] of sources) if (!current(source)) revoke(id); }
  function prepareLocalInstallation({ directory, enrollUrl, receiptUrl, nodePath = process.execPath,
    nativeExecutable, nativeSha256, nativeVersion, remoteHost = '' }) {
    if (remoteHost !== '') throw Error('SSH preparation requires independently managed remote installation');
    if (!path.isAbsolute(directory) || !text(nativeVersion) || !hash(nativeSha256)
      || !path.isAbsolute(nativeExecutable) || !path.isAbsolute(nodePath)) throw TypeError('installer-owned paths and native pin required');
    enrollUrl = loopbackUrl(enrollUrl); receiptUrl = loopbackUrl(receiptUrl);
    nativeExecutable = fs.realpathSync(nativeExecutable); nodePath = fs.realpathSync(nodePath);
    if (!fileMatches(nativeExecutable, nativeSha256, MAX_NATIVE_BYTES)) throw Error('native executable pin unavailable');
    const parent = path.dirname(directory);
    if (fs.realpathSync(parent) !== parent) throw Error('installer path ancestor must be canonical');
    // Never overwrite a foreign or active installation. Caller activates this additive plugin
    // through supported native installation/startup; this function never edits provider settings.
    fs.mkdirSync(directory, { mode: 0o700 });
    const helperPath = path.join(directory, 'claude-context-source.js'), configPath = path.join(directory, 'source-private.json');
    const modulePath = path.join(directory, 'hooks/window.ts');
    const config = { schema: 1, installation_id: crypto.randomUUID(), installation_epoch: random(),
      installation_capability: random(), remote_host: '', directory, helper_path: helperPath, config_path: configPath,
      module_path: modulePath, node_path: nodePath, enroll_url: enrollUrl, receipt_url: receiptUrl,
      native_executable: nativeExecutable, native_sha256: nativeSha256, native_version: nativeVersion };
    fs.mkdirSync(path.join(directory, 'hooks'), { mode: 0o700 });
    fs.mkdirSync(path.join(directory, '.claude-plugin'), { mode: 0o700 });
    const source = buildClaudeContextHttpCollector({ nodePath, helperPath, configPath, receiptUrl, nativeVersion });
    const files = {
      [helperPath]: ownedFile(HELPER).bytes,
      [modulePath]: source,
      [path.join(directory, 'hooks/hooks.json')]: JSON.stringify({ modules: ['./window.ts'] }) + '\n',
      [path.join(directory, '.claude-plugin/plugin.json')]: JSON.stringify({ name: 'orchestra-context-source', version: '1.0.0', description: 'Owned native context observations' }) + '\n',
      [configPath]: JSON.stringify(config) + '\n',
    };
    for (const [file, bytes] of Object.entries(files)) fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
    return loadLocalInstallation({ directory, nativeExecutable, nativeSha256, nativeVersion });
  }
  function loadLocalInstallation({ directory, nativeExecutable, nativeSha256, nativeVersion }) {
    const configPath = path.join(directory, 'source-private.json');
    const config = JSON.parse(ownedFile(configPath, MAX_FILE_BYTES, true).bytes.toString());
    const helperPath = path.join(directory, 'claude-context-source.js'), modulePath = path.join(directory, 'hooks/window.ts');
    if (fs.realpathSync(directory) !== directory || config.directory !== directory || config.remote_host !== ''
      || config.config_path !== configPath || config.helper_path !== helperPath || config.module_path !== modulePath
      || config.native_executable !== nativeExecutable || config.native_sha256 !== nativeSha256
      || config.native_version !== nativeVersion || !hash(config.installation_capability)
      || !hash(config.installation_epoch) || !text(config.installation_id)) throw Error('installation seal mismatch');
    const expectedModule = buildClaudeContextHttpCollector({ nodePath: config.node_path, helperPath, configPath,
      receiptUrl: config.receipt_url, nativeVersion });
    if (ownedFile(modulePath).sha256 !== sha(expectedModule) || ownedFile(helperPath).sha256 !== ownedFile(HELPER).sha256
      || ownedFile(path.join(directory, 'hooks/hooks.json')).bytes.toString() !== JSON.stringify({ modules: ['./window.ts'] }) + '\n'
      || ownedFile(path.join(directory, '.claude-plugin/plugin.json')).bytes.toString() !== JSON.stringify({ name: 'orchestra-context-source', version: '1.0.0', description: 'Owned native context observations' }) + '\n') throw Error('installed source differs from owned generator');
    const pins = {};
    for (const file of [modulePath, helperPath, configPath, path.join(directory, 'hooks/hooks.json'),
      path.join(directory, '.claude-plugin/plugin.json')]) pins[file] = { sha256: ownedFile(file, MAX_FILE_BYTES, true).sha256,
      maxBytes: MAX_FILE_BYTES, privateFile: true };
    pins[nativeExecutable] = { sha256: nativeSha256, maxBytes: MAX_NATIVE_BYTES, privateFile: false };
    pins[config.node_path] = { sha256: ownedFile(config.node_path, MAX_NATIVE_BYTES).sha256, maxBytes: MAX_NATIVE_BYTES, privateFile: false };
    const record = { ...config, pins, helper_sha256: pins[helperPath].sha256, module_sha256: pins[modulePath].sha256 };
    // Registry currentness checks re-load this same sealed installation at each
    // native gate boundary. An unchanged verified load must retain its physical
    // record: active leases bind that identity. Never renew their deadlines or
    // carry them across any changed seal/pin/configuration.
    const existing = installations.get(record.installation_id);
    if (existing && !existing.revoked && require('node:util').isDeepStrictEqual(existing, record))
      return publicInstallation(existing);
    installations.set(record.installation_id, record);
    return publicInstallation(record);
  }
  function watchMatches(watch, binding) {
    if (watch?.kind !== 'ide_agent' || watch.provider !== 'claude' || watch.session_id !== binding.session_id
      || hostScopeOf(watch) !== (binding.remote_host ? 'ssh:' + binding.remote_host : '')) return false;
    return binding.platform === 'claude-code-plugin' ? /plugin|vscode/.test(watch.surface || '')
      : !/plugin|vscode|desktop/.test(watch.surface || '');
  }
  function attach(source, watch) {
    if (!current(source) || !watchMatches(watch, source.binding)
      || bindingKeyForWatch(watch) !== bindingKeyForWatch(source.proof.watch)) return false;
    const key = bindingKeyForWatch(watch), old = watchKeys.get(key);
    if (old && old !== source.binding.source_id) revoke(old);
    if (source.watchKey && source.watchKey !== key) return false;
    if (source.watchKey === key) return true;
    const lease = store.enroll({ watch, binding: source.binding, producerCapability: source.capability,
      verifyProducer: binding => binding.source_id === source.binding.source_id && current(source),
      isCurrentSource: binding => binding.source_epoch === source.binding.source_epoch && current(source),
      sourceNow: () => now() });
    if (!lease) return false;
    source.watchKey = key; source.storeLease = lease; watchKeys.set(key, source.binding.source_id);
    // Only metadata from this admitted load is retained; no previous source/turn observation.
    for (const raw of source.pending) if (!store.receive(source.capability, raw)) { revoke(source.binding.source_id); return false; }
    source.pending.length = 0;
    return true;
  }
  async function enroll(installationCapability, raw) {
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > 16384) return null;
    let row; try { row = JSON.parse(raw); } catch { return null; }
    const i = installations.get(row?.installation_id);
    if (!i || !equalSecret(installationCapability, i.installation_capability)
      || row.installation_epoch !== i.installation_epoch || row.remote_host !== i.remote_host
      || !hash(row.load_nonce) || !row.native) return null;
    // Installation authentication is not native admission. Retain the bounded
    // request separately even when physical verification later returns 409.
    const observation = observeIngress('enroll', i, row);
    let observedSuccess = null, observationThrew = false;
    try {
    sweep();
    if (!installationCurrent(i)) return null;
    const n = row.native;
    if (![n.id, n.model, n.surface, n.version, n.cwd, n.root].every(text) || n.version !== i.native_version) return null;
    let chain;
    try { chain = localAncestry(row.sidecar_pid, inspectLocalProcess); } catch { return null; }
    if (!Array.isArray(chain) || chain.length < 2 || chain.length > 16) return null;
    const helper = chain[0];
    if (helper.pid !== row.sidecar_pid || helper.executable !== i.node_path
      || typeof helper.args !== 'string' || !helper.args.includes(i.helper_path) || !helper.args.includes(i.config_path)) return null;
    const candidates = chain.slice(1).filter(p => p.executable === i.native_executable);
    if (candidates.length !== 1) return null;
    const native = candidates[0];
    if (!Number.isSafeInteger(native.pid) || native.pid <= 1 || !text(native.process_start)) return null;
    let proof;
    try { proof = await verifySession(Object.freeze({ installation: publicInstallation(i),
      process: Object.freeze({ ...native }), native: Object.freeze({ ...n }), load_nonce: row.load_nonce })); } catch { return null; }
    // A JSON true field or trusted callback returning true cannot satisfy this concrete tuple.
    if (!proof || !text(proof.admission_id) || proof.process_id !== native.pid || proof.process_start !== native.process_start
      || proof.module_sha256 !== i.module_sha256 || proof.native_sha256 !== i.native_sha256
      || proof.remote_host !== i.remote_host || proof.native_version !== i.native_version
      || proof.session_id !== n.id || proof.model !== n.model || proof.native_surface !== n.surface
      || proof.cwd !== n.cwd || proof.root !== n.root) return null;
    const binding = Object.freeze({ platform: /vscode|plugin/.test(n.surface) ? 'claude-code-plugin' : 'claude-code',
      remote_host: i.remote_host, source_id: crypto.randomUUID(), source_epoch: random(), session_id: n.id,
      model: n.model, native_surface: n.surface, native_version: i.native_version, native_sha256: i.native_sha256,
      process_id: native.pid, process_start: native.process_start, cwd: n.cwd, root: n.root,
      consent: true, source_available: true });
    if (!watchMatches(proof.watch, binding)) return null;
    // One current load per installation/native session: reload, source replacement and duplicate
    // concurrent producer candidates cannot retain the previous receive key.
    for (const [id, source] of sources) {
      if (source.installation.remote_host === i.remote_host && source.binding.session_id === n.id) {
        if (source.load_nonce === row.load_nonce) return null; // replay never mints another lease
        if (source.binding.process_id !== native.pid || source.binding.process_start !== native.process_start) return null;
        revoke(id);
      }
    }
    const source = { installation: i, binding, proof: Object.freeze({ ...proof, watch: Object.freeze({ ...proof.watch }) }),
      load_nonce: row.load_nonce, capability: random(), expires_at: now() + leaseMs,
      pending_until: now() + pendingMs, pending: [], sequence: 0, watchKey: null, storeLease: null };
    sources.set(binding.source_id, source); tokens.set(source.capability, binding.source_id);
    if (!current(source)) { revoke(binding.source_id); return null; }
    while (sources.size > maxSources) revoke(sources.keys().next().value);
    observedSuccess = { admission: proof, binding, lease_expires_at_ms: source.expires_at };
    return Object.freeze({ capability: source.capability, binding, load_nonce: source.load_nonce,
      expires_at: source.expires_at });
    } catch (error) { observationThrew = true; throw error; }
    finally { if (!observationThrew) observation?.(observedSuccess !== null, observedSuccess || {}); }
  }
  function attachWatch(watch) {
    sweep();
    const matching = [...sources.values()].filter(s => watchMatches(watch, s.binding)
      && bindingKeyForWatch(watch) === bindingKeyForWatch(s.proof.watch));
    return matching.length === 1 && attach(matching[0], watch);
  }
  function receive(capability, raw) {
    const id = tokens.get(capability), source = sources.get(id);
    if (!source || !current(source)) { if (id) revoke(id); return false; }
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_RECEIPT_BYTES) return false;
    let row; try { row = JSON.parse(raw); } catch { return false; }
    if (!Number.isSafeInteger(row?.sequence) || row.sequence !== source.sequence + 1
      || row.source_id !== id || row.source_epoch !== source.binding.source_epoch
      || row.remote_host !== source.binding.remote_host || row.session_id !== source.binding.session_id) return false;
    const observation = observeIngress('receipt', source.installation, row, source);
    let accepted = false, observationThrew = false;
    try {
    source.sequence = row.sequence;
    if (row.event_name === 'source.withdraw') { revoke(id); return accepted = true; }
    if (!['turn.start', 'turn.complete', 'session.context'].includes(row.event_name)) return false;
    if (source.watchKey) {
      if (!store.receive(capability, raw)) { revoke(id); return false; }
      return accepted = true;
    }
    if (row.event_name === 'session.context') {
      if (source.pending.length) { revoke(id); return false; }
      source.pending = [raw];
    } else if (row.event_name === 'turn.start') source.pending = [raw];
    else if (source.pending.length === 1) source.pending.push(raw);
    else { revoke(id); return false; }
    return accepted = true;
    } catch (error) { observationThrew = true; throw error; }
    finally { if (!observationThrew) observation?.(accepted); }
  }
  async function receiveAsync(capability, raw) {
    const id = tokens.get(capability), source = sources.get(id);
    if (!source || typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_RECEIPT_BYTES) return false;
    // Check the selected event before any SSH access; an unrelated body cannot trigger reads.
    let row; try { row = JSON.parse(raw); } catch { return false; }
    if (row.source_id !== id || row.source_epoch !== source.binding.source_epoch
      || row.remote_host !== source.binding.remote_host || row.session_id !== source.binding.session_id
      || row.sequence !== source.sequence + 1 || !['turn.start', 'turn.complete', 'session.context', 'source.withdraw'].includes(row.event_name)) return false;
    return receive(capability, raw);
  }
  function revokeWatch(watch) {
    const key = bindingKeyForWatch(watch), id = watchKeys.get(key);
    if (id) revoke(id);
    // Unlinked pending sources matching this exact owner must also become unavailable.
    for (const [sourceId, s] of sources) if (bindingKeyForWatch(s.proof.watch) === key) revoke(sourceId);
    store.revokeWatch(watch);
  }
  function revokeInstallation(id) {
    const i = installations.get(id); if (i && !Object.isFrozen(i)) i.revoked = true;
    installations.delete(id);
    for (const [sourceId, s] of sources) if (s.installation.installation_id === id) revoke(sourceId);
  }
  return Object.freeze({ prepareLocalInstallation, loadLocalInstallation,
    enroll, receive, receiveAsync, attachWatch, revokeWatch, revokeInstallation, revokeSource: revoke,
    forWatch: watch => store.forWatch(watch),
    status: () => { sweep(); return { prepared: installations.size, active: sources.size,
      pending: [...sources.values()].filter(s => !s.watchKey).length, ssh_verifier: 'not-implemented' }; }, store });
}

module.exports = { createClaudeContextProducerBroker, localProcess, localAncestry, ownedFile,
  createFileVerifier, claudeContextHelperPath };
