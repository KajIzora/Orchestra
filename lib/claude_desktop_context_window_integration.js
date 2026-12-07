'use strict';

// A separate local Desktop route. No CLI/platform alias, remote transport,
// transcript-derived context estimate or account/quota fallback.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { bindingKeyForWatch } = require('./live_feed_archive_store');
const { ownedFile, createFileVerifier, localProcess, localAncestry } = require('./claude_context_window_producer');
const { buildClaudeDesktopContextCollector } = require('./claude_desktop_context_window_collector');
const { decodeClaudeDesktopFunctionWindow, desktopUsageMetadata } = require('./claude_desktop_context_window_source');
const { createClaudeDesktopContextNativeAdmissionBridge, readClaudeDesktopModuleAdmission,
  isDirectClaudeDesktopHelper } = require('./claude_desktop_context_window_admission');
const { discoverClaudeDesktopContextSource } = require('./claude_desktop_context_window_discovery');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const random = () => crypto.randomBytes(32).toString('hex');
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const text = value => typeof value === 'string' && value.length > 0 && value.trim() === value;
const MAX_NATIVE = 512 * 1024 * 1024, MAX_FILE = 256 * 1024;
const PLUGIN = 'orchestra-desktop-context-source', VERSION = '1.0.0', LAYOUT = 'relative-marketplace-v2';
const HELPER = path.resolve(__dirname, '../scripts/claude-desktop-context-source.js').replace(/\.asar([\\/])/g, '.asar.unpacked$1');
const equalSecret = (a, b) => hash(a) && hash(b) && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const keys = (row, names) => row && typeof row === 'object' && !Array.isArray(row)
  && Object.keys(row).length === names.length && names.every(key => Object.hasOwn(row, key));
const nativeKeys = ['id', 'model', 'surface', 'version', 'cwd', 'root', 'turns'];
const usageKeys = ['turn_tokens', 'session_cost_usd', 'rate_limits'];
function observationShape(o) {
  if (!hash(o?.load_nonce)) return false;
  if (o.event_name === 'turn.start') return keys(o, ['event_name', 'native', 'turn_start', 'load_nonce'])
    && keys(o.native, nativeKeys) && keys(o.turn_start, ['turnId', 'text_sha256', 'observed_at', 'native'])
    && keys(o.turn_start.native, nativeKeys);
  const optional = usageKeys.filter(key => Object.hasOwn(o, key));
  return o.event_name === 'turn.complete'
    && keys(o, ['source_kind', 'event_name', 'event', 'turn_id', 'turn_start', 'response_model',
      'native_before', 'native_after', 'context', 'observed_at', 'load_nonce', ...optional])
    && keys(o.event, ['turnId', 'reason', 'isAborted'])
    && keys(o.turn_start, ['turnId', 'text_sha256', 'observed_at'])
    && keys(o.native_before, nativeKeys) && keys(o.native_after, nativeKeys)
    && keys(o.context, ['tokens', 'window']);
}
function loopback(value) {
  const u = new URL(value);
  if (u.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(u.hostname)
    || u.username || u.password || u.search || u.hash || !['', '/'].includes(u.pathname)) throw Error('instance loopback base required');
  return u.origin;
}
function publicInstallation(i) {
  return Object.freeze({ installation_id: i.installation_id, installation_epoch: i.installation_epoch,
    directory: i.directory, module_sha256: i.module_sha256, helper_sha256: i.helper_sha256,
    native_executable: i.native_executable, native_sha256: i.native_sha256, native_version: i.native_version,
    remote_host: '', module_path: i.native_module_path, helper_path: i.helper_path,
    plugin_name: i.plugin_name, plugin_storage_id: `${i.plugin_name}@${i.marketplace_name}`,
    native_plugin_path: i.native_plugin_path, marketplace_plugin_path: path.join(i.directory, 'marketplace/plugins', i.plugin_name), marketplace_path: path.join(i.directory, 'marketplace'),
    marketplace_name: i.marketplace_name, plugin_id: `${i.plugin_name}@${i.marketplace_name}`,
    activation: 'prepared-native-admission-required' });
}

function createClaudeDesktopContextIntegration({ apiBase, getWatches, getConsent, now = Date.now,
  home = os.homedir(), inspectProcess = localProcess, inspectOpenFiles,
  discoverSource = discoverClaudeDesktopContextSource, nativeConfigHome = path.join(home, '.claude'),
  readAdmission = readClaudeDesktopModuleAdmission, onObservation = null, onAttempt = null, onDirectHelper = null, maxSources = 64, maxAgeMs = 120000 } = {}) {
  const base = loopback(apiBase);
  if (![getWatches, getConsent, now, inspectProcess, discoverSource, readAdmission].every(fn => typeof fn === 'function')
    || !Number.isSafeInteger(maxSources) || maxSources < 1 || maxSources > 200
    || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0 || maxAgeMs > 120000) throw TypeError('bounded Desktop source adapters required');
  const installations = new Map(), challenges = new Map(), starts = new Map(), observations = new Map();
  const fileMatches = createFileVerifier();
  const admission = createClaudeDesktopContextNativeAdmissionBridge({ getWatches, getConsent, now, inspectProcess,
    ...(inspectOpenFiles ? { inspectOpenFiles } : {}),
    getSealedPublicModulePath: installation => {
      const sealed = installations.get(installation.installation_id);
      return sealed && sealed.schema === 2 && sealed.layout === LAYOUT && currentInstallation(sealed)
        && JSON.stringify(publicInstallation(sealed)) === JSON.stringify(installation) ? sealed.module_path : null;
    },
    getDesktopSources: args => discoverSource({ ...args, home, nativeConfigHome, watches: getWatches() }),
    readModuleAdmission: args => readAdmission({ ...args, nativeConfigHome, nowMs: now() }) });

  function paths(directory, pluginName) { return { helper_path: path.join(directory, 'claude-desktop-context-source.js'),
    config_path: path.join(directory, 'source-private.json'), module_path: path.join(directory, 'marketplace/plugins', pluginName, 'hooks/window.ts') }; }
  function moduleFor(c, includeUsage = true) { return buildClaudeDesktopContextCollector({ nodePath: c.node_path,
    helperPath: c.helper_path, configPath: c.config_path, nativeVersion: c.native_version, includeUsage }); }
  function manifest(c) { return JSON.stringify({ name: c.plugin_name, version: VERSION,
    description: 'Source-bound local Desktop context metadata', author: { name: 'Orchestra' } }) + '\n'; }
  function marketplaceManifest(c) { return JSON.stringify({ name: c.marketplace_name, owner: { name: 'Orchestra' },
    plugins: [{ name: c.plugin_name, source: './plugins/' + c.plugin_name }] }) + '\n'; }
  function publicTree(c) {
    const plugin = 'marketplace/plugins/' + c.plugin_name;
    const inventory = { marketplace: ['.claude-plugin', 'plugins'], 'marketplace/.claude-plugin': ['marketplace.json'],
      'marketplace/plugins': [c.plugin_name], [plugin]: ['.claude-plugin', 'hooks'],
      [plugin + '/.claude-plugin']: ['plugin.json'], [plugin + '/hooks']: ['hooks.json', 'window.ts'] };
    for (const [relative, expected] of Object.entries(inventory)) {
      const directory = path.join(c.directory, relative);
      if (fs.realpathSync(directory) !== directory || !fs.statSync(directory).isDirectory()
        || JSON.stringify(fs.readdirSync(directory).sort()) !== JSON.stringify(expected.slice().sort())) throw Error('Desktop public tree differs from owned layout');
    }
  }
  function hooks() { return JSON.stringify({ modules: ['./window.ts'] }) + '\n'; }
  function currentInstallation(i) { try { if (i) publicTree(i); } catch { return false; } return !!i && installations.get(i.installation_id) === i
    && Object.entries(i.pins).every(([file, pin]) => fileMatches(file, pin.sha256, pin.maxBytes, pin.privateFile)); }
  function loadLocalInstallation({ directory, nativeExecutable, nativeSha256, nativeVersion } = {}) {
    const c = JSON.parse(ownedFile(path.join(directory, 'source-private.json'), MAX_FILE, true).bytes);
    if (!text(c.plugin_name) || !/^[a-z0-9-]+$/.test(c.plugin_name)) throw Error('Desktop plugin name');
    const p = paths(directory, c.plugin_name);
    if (fs.realpathSync(directory) !== directory || c.schema !== 2 || c.layout !== LAYOUT || c.surface !== 'claude-code-desktop'
      || c.directory !== directory || Object.keys(p).some(key => c[key] !== p[key]) || c.remote_host !== ''
      || c.native_executable !== nativeExecutable || c.native_sha256 !== nativeSha256 || c.native_version !== nativeVersion
      || c.native_config_home !== nativeConfigHome || !hash(c.installation_capability) || !hash(c.installation_epoch)
      || !text(c.installation_id) || c.marketplace_name !== 'orchestra-desktop-context-' + c.installation_id
      || c.plugin_name !== PLUGIN + '-' + c.installation_id.slice(0, 8)
      || c.native_plugin_path !== path.join(nativeConfigHome, 'plugins/cache', c.marketplace_name, c.plugin_name, VERSION)
      || c.native_module_path !== path.join(c.native_plugin_path, 'hooks/window.ts')
      || c.enroll_url !== base + '/api/claude-desktop-context/challenge'
      || c.receipt_url !== base + '/api/claude-desktop-context/receipt') throw Error('Desktop installation seal mismatch');
    publicTree(c);
    const publicPlugin = path.dirname(path.dirname(p.module_path));
    const expected = { [p.module_path]: moduleFor(c), [p.helper_path]: ownedFile(HELPER).bytes,
      [path.join(publicPlugin, 'hooks/hooks.json')]: hooks(),
      [path.join(publicPlugin, '.claude-plugin/plugin.json')]: manifest(c),
      [path.join(directory, 'marketplace/.claude-plugin/marketplace.json')]: marketplaceManifest(c) };
    const pins = {};
    for (const [file, bytes] of Object.entries(expected)) {
      const physical = ownedFile(file, MAX_FILE, true);
      if (physical.sha256 !== sha(bytes)
        && (file !== p.module_path || physical.sha256 !== sha(moduleFor(c, false))))
        throw Error('Desktop source differs from owned generator');
      pins[file] = { sha256: physical.sha256, maxBytes: MAX_FILE, privateFile: true };
    }
    pins[p.config_path] = { sha256: ownedFile(p.config_path, MAX_FILE, true).sha256, maxBytes: MAX_FILE, privateFile: true };
    pins[nativeExecutable] = { sha256: nativeSha256, maxBytes: MAX_NATIVE, privateFile: false };
    pins[c.node_path] = { sha256: ownedFile(c.node_path, MAX_NATIVE).sha256, maxBytes: MAX_NATIVE, privateFile: false };
    const i = { ...c, pins, module_sha256: pins[p.module_path].sha256, helper_sha256: pins[p.helper_path].sha256,
      includesUsage: pins[p.module_path].sha256 === sha(moduleFor(c)) };
    installations.set(i.installation_id, i);
    if (!currentInstallation(i)) { installations.delete(i.installation_id); throw Error('Desktop installation unavailable'); }
    return publicInstallation(i);
  }
  function prepareLocalInstallation({ directory, nodePath = process.execPath, nativeExecutable, nativeSha256, nativeVersion } = {}) {
    if (!path.isAbsolute(directory || '') || !/^\d+\.\d+\.\d+$/.test(nativeVersion || '') || !hash(nativeSha256)
      || !path.isAbsolute(nativeExecutable || '') || !path.isAbsolute(nodePath)) throw Error('Desktop paths/version required');
    if (fs.realpathSync(path.dirname(directory)) !== path.dirname(directory)) throw Error('canonical source parent required');
    nativeExecutable = fs.realpathSync(nativeExecutable); nodePath = fs.realpathSync(nodePath);
    if (!fileMatches(nativeExecutable, nativeSha256, MAX_NATIVE)) throw Error('Desktop executable pin mismatch');
    const reusable = [...installations.values()].filter(i => i.includesUsage && i.schema === 2 && i.layout === LAYOUT && i.native_executable === nativeExecutable
      && i.native_sha256 === nativeSha256 && i.native_version === nativeVersion && i.node_path === nodePath && currentInstallation(i));
    if (reusable.length === 1) return publicInstallation(reusable[0]);
    fs.mkdirSync(directory, { mode: 0o700 });
    const id = crypto.randomUUID(), marketplace = 'orchestra-desktop-context-' + id;
    const pluginName = PLUGIN + '-' + id.slice(0, 8);
    const nativePlugin = path.join(nativeConfigHome, 'plugins/cache', marketplace, pluginName, VERSION);
    const c = { schema: 2, layout: LAYOUT, surface: 'claude-code-desktop', installation_id: id, installation_epoch: random(),
      installation_capability: random(), directory, remote_host: '', ...paths(directory, pluginName), node_path: nodePath,
      native_executable: nativeExecutable, native_sha256: nativeSha256, native_version: nativeVersion,
      native_config_home: nativeConfigHome, plugin_name: pluginName, marketplace_name: marketplace, native_plugin_path: nativePlugin,
      native_module_path: path.join(nativePlugin, 'hooks/window.ts'),
      enroll_url: base + '/api/claude-desktop-context/challenge', receipt_url: base + '/api/claude-desktop-context/receipt' };
    const publicPlugin = path.join(directory, 'marketplace/plugins', pluginName);
    for (const dir of ['marketplace', 'marketplace/.claude-plugin', 'marketplace/plugins',
      'marketplace/plugins/' + pluginName, 'marketplace/plugins/' + pluginName + '/hooks',
      'marketplace/plugins/' + pluginName + '/.claude-plugin']) fs.mkdirSync(path.join(directory, dir), { mode: 0o700 });
    const files = { [c.config_path]: JSON.stringify(c) + '\n', [c.helper_path]: ownedFile(HELPER).bytes,
      [c.module_path]: moduleFor(c), [path.join(publicPlugin, 'hooks/hooks.json')]: hooks(),
      [path.join(publicPlugin, '.claude-plugin/plugin.json')]: manifest(c),
      [path.join(directory, 'marketplace/.claude-plugin/marketplace.json')]: marketplaceManifest(c) };
    for (const [file, bytes] of Object.entries(files)) fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
    return loadLocalInstallation({ directory, nativeExecutable, nativeSha256, nativeVersion });
  }
  function bind(proof) { return { ...proof, platform: 'claude-code-desktop', remote_host: '',
    source_id: proof.admission_id, source_epoch: proof.admission_id, consent: true, source_available: true }; }
  function parse(capability, raw) {
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > 16384) return null;
    const row = JSON.parse(raw), i = installations.get(row?.installation_id), o = row?.observation;
    if (!keys(row, ['installation_id', 'installation_epoch', 'sidecar_pid', 'observation'])
      || !observationShape(o) || !i || !currentInstallation(i) || !equalSecret(capability, i.installation_capability)
      || (!i.includesUsage && usageKeys.some(key => Object.hasOwn(o, key)))
      || row.installation_epoch !== i.installation_epoch || !hash(o?.load_nonce)
      || !['turn.start', 'turn.complete'].includes(o.event_name)
      || !Number.isSafeInteger(row.sidecar_pid) || row.sidecar_pid <= 1) return null;
    const native = o.event_name === 'turn.start' ? o.native : o.native_before;
    if (!native || native.surface !== 'desktop' || native.version !== i.native_version) return null;
    const chain = localAncestry(row.sidecar_pid, inspectProcess);
    if (!isDirectClaudeDesktopHelper(chain, { helperPid: row.sidecar_pid, nodePath: i.node_path, nativeExecutable: i.native_executable })) return null;
    const helper = chain[0];
    if (typeof helper.args !== 'string' || helper.args !== [i.node_path, i.helper_path, '--config', i.config_path].join(' ')) return null;
    return { row, i, o, native, helper, sdk: chain[1] };
  }
  // Observe only independently parsed, capability-authenticated helper attempts.
  // Diagnostics carry no installation capability or one-use challenge and cannot
  // affect enrollment, source authority, or the returned result.
  function attempt(phase, selected, accepted, reason, proof = null) {
    if (typeof onAttempt !== 'function' || !selected) return;
    try {
      const o = selected.o;
      const guid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value) ? value : null;
      const digest = value => hash(value) ? value : null;
      const integer = value => Number.isSafeInteger(value) && value > 0 ? value : null;
      const stamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
        && new Date(Date.parse(value)).toISOString() === value ? value : null;
      const identity = native => ({ session_id: guid(native?.id), surface_matches: native?.surface === 'desktop',
        version_matches: native?.version === selected.i.native_version, turns: integer(native?.turns),
        model_matches: !!proof && native?.model === proof.model, cwd_matches: !!proof && native?.cwd === proof.cwd,
        root_matches: !!proof && native?.root === proof.root });
      // Never clone caller-controlled leaves. Even an authenticated malformed
      // value may contain content, capability bytes, or arbitrary nested objects.
      const observation = { event_name: o.event_name, load_nonce: digest(o.load_nonce),
        turn_start: { turn_id: guid(o.turn_start?.turnId), text_sha256: digest(o.turn_start?.text_sha256),
          observed_at: stamp(o.turn_start?.observed_at) } };
      if (o.event_name === 'turn.start') observation.native = identity(o.native);
      else Object.assign(observation, { turn_id: guid(o.turn_id),
        event: { turn_id: guid(o.event?.turnId), answer: o.event?.reason === 'answer',
          is_aborted: typeof o.event?.isAborted === 'boolean' ? o.event.isAborted : null },
        response_model_matches: !!proof && o.response_model === proof.model,
        native_before: identity(o.native_before), native_after: identity(o.native_after),
        context: { tokens: integer(o.context?.tokens), window: integer(o.context?.window) },
        observed_at: stamp(o.observed_at) });
      const payload = JSON.parse(JSON.stringify({ phase, accepted, reason,
        installation_id: selected.i.installation_id, installation_epoch: selected.i.installation_epoch,
        sidecar_pid: selected.row.sidecar_pid, session_id: guid(selected.native.id), observation,
        source: proof ? { query_generation: proof.query_generation, user_uuid: proof.user_uuid,
          user_sha256: proof.user_sha256, user_at: proof.user_at, assistant_at: proof.assistant_at,
          desktop_metadata_source: proof.desktop_metadata_source,
          native_admission_source: proof.native_admission_source,
          process_id: proof.process_id, process_start: proof.process_start } : null },
        (key, value) => value === selected.i.installation_capability ? null : value));
      const pending = onAttempt(payload);
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch { /* Diagnostic observers are inert. */ }
  }
  function challenge(capability, raw) {
    try {
      for (const [key, c] of challenges) if (now() >= c.expires_at) challenges.delete(key);
      const selected = parse(capability, raw); if (!selected) return null;
      const { i, row, native, sdk } = selected;
      // Optional consent continuity runs only after capability, sealed files and
      // direct physical helper parsing. It cannot replace native admission.
      if (typeof onDirectHelper === 'function') onDirectHelper({ helper_pid: row.sidecar_pid, session_id: native.id });
      const proof = admission.verifySession({ installation: publicInstallation(i), process: sdk, native,
        load_nonce: row.observation.load_nonce });
      if (!proof) { attempt('challenge', selected, false, 'native-admission'); return null; }
      const key = random();
      challenges.set(key, { ...selected, proof, digest: sha(raw), expires_at: now() + 4500 });
      while (challenges.size > maxSources) challenges.delete(challenges.keys().next().value);
      attempt('challenge', selected, true, 'admitted', proof);
      return { challenge: key, expires_at: now() + 4500 };
    } catch { return null; }
  }
  function receive(capability, raw) {
    try {
      const row = JSON.parse(raw), pending = challenges.get(row?.challenge); challenges.delete(row?.challenge);
      if (!pending || now() >= pending.expires_at) return false;
      const { challenge: ignored, ...original } = row;
      if (sha(JSON.stringify(original)) !== pending.digest) return false;
      const fail = reason => { attempt('receipt', pending, false, reason, pending.proof); return false; };
      const selected = parse(capability, JSON.stringify(original));
      if (!selected || selected.helper.process_start !== pending.helper.process_start || selected.sdk.pid !== pending.sdk.pid
        || !admission.isSessionCurrent(pending.proof, bind(pending.proof), { allowAssistantAdvance: selected.o.event_name === 'turn.start' })) return fail('current-native-admission');
      const { o } = selected, proof = pending.proof, key = bindingKeyForWatch(proof.watch);
      if (o.event_name === 'turn.start') {
        observations.delete(key);
        if (o.turn_start?.text_sha256 !== proof.user_sha256 || !text(o.turn_start?.turnId)) return fail('start-query');
        starts.set(key, { load_nonce: o.load_nonce, turn: o.turn_start, query_generation: proof.query_generation });
        while (starts.size > maxSources) starts.delete(starts.keys().next().value);
        attempt('receipt', selected, true, 'start-accepted', proof);
        return true;
      }
      const start = starts.get(key); starts.delete(key);
      if (!start || start.load_nonce !== o.load_nonce || start.query_generation !== proof.query_generation
        || start.turn.turnId !== o.turn_start?.turnId || start.turn.text_sha256 !== o.turn_start?.text_sha256
        || start.turn.observed_at !== o.turn_start?.observed_at) return fail('start-complete-pair');
      const binding = bind(proof);
      const { turn_tokens, session_cost_usd, rate_limits, ...contextObservation } = o;
      const observation = { ...contextObservation, ...desktopUsageMetadata(o), binding };
      const output = decodeClaudeDesktopFunctionWindow(observation, binding, { nowMs: now(), maxAgeMs });
      if (!output) return fail('context-decode');
      observations.set(key, { observation, binding, proof, installation: selected.i, expires_at: now() + maxAgeMs });
      attempt('receipt', selected, true, 'context-accepted', proof);
      while (observations.size > maxSources) observations.delete(observations.keys().next().value);
      if (typeof onObservation === 'function') {
        try { onObservation({ watch: proof.watch, observation, binding, output,
          native_source: { module_sha256: proof.module_sha256, native_sha256: proof.native_sha256,
            module_path: proof.module_path, process_id: proof.process_id, process_start: proof.process_start } }); } catch { /* Recording cannot grant source authority. */ }
      }
      return true;
    } catch { return false; }
  }
  function forWatch(watch) {
    const key = bindingKeyForWatch(watch), saved = observations.get(key);
    if (!saved) return null;
    if (now() >= saved.expires_at || !currentInstallation(saved.installation)
      || !admission.isSessionCurrent(saved.proof, saved.binding)) { observations.delete(key); return null; }
    return decodeClaudeDesktopFunctionWindow(saved.observation, saved.binding, { nowMs: now(), maxAgeMs });
  }
  function revokeWatch(watch) { const key = bindingKeyForWatch(watch); starts.delete(key); observations.delete(key); }
  function revokeInstallation(id) { installations.delete(id); for (const [key, row] of observations) if (row.installation.installation_id === id) observations.delete(key); }
  return Object.freeze({ prepareLocalInstallation, loadLocalInstallation, challenge, receive, forWatch,
    revokeWatch, revokeInstallation, status: () => ({ prepared: installations.size, active: observations.size, pending: challenges.size }) });
}

module.exports = { createClaudeDesktopContextIntegration, observationShape, PLUGIN, VERSION };
