'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { bindingKeyForWatch } = require('./live_feed_archive_store');
const { inspectNativeProcess, inspectNativeOpenFiles } = require('./claude_context_window_admission');
const { createFileVerifier } = require('./claude_context_window_producer');
const { readOwnedNativeFile, readClaudeDesktopContextSource } = require('./claude_desktop_context_window_source');
const HASH = /^[a-f0-9]{64}$/;
const text = value => typeof value === 'string' && value.trim() === value && value.length > 0;
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Native /debug enables this session's default debug source. Native
// process launch/module selection remains independent of the caller's JSON.
// This parses actual native renderer diagnostics, not an Orchestra receipt.
function readClaudeDesktopModuleAdmission({ installation, process: sdk, source, load_nonce,
  nativeConfigHome, sealedPublicModulePath = null, nowMs = Date.now(), maxDebugBytes = 4 * 1024 * 1024 } = {}) {
  try {
    if (!installation || !source || !sdk || !HASH.test(load_nonce)
      || !path.isAbsolute(nativeConfigHome || '') || !text(installation.plugin_name)
      || !text(installation.plugin_storage_id) || !Number.isSafeInteger(maxDebugBytes)
      || maxDebugBytes < 1 || maxDebugBytes > 4 * 1024 * 1024 || !Number.isFinite(nowMs)) return null;
    const start = Date.parse(sdk.process_start);
    if (!Number.isFinite(start) || start > nowMs) return null;
    const file = path.join(nativeConfigHome, 'debug', source.session_id + '.txt');
    const physical = readOwnedNativeFile(file, maxDebugBytes);
    if (!physical || physical.bytes.at(-1) !== 10) return null;
    const plugin = installation.plugin_name, provenance = installation.plugin_storage_id;
    const modules = [installation.module_path];
    if (sealedPublicModulePath !== null) {
      if (sealedPublicModulePath !== path.join(installation.directory,
        'marketplace/plugins', plugin, 'hooks/window.ts')) return null;
      modules.push(sealedPublicModulePath);
    }
    const hooksPrefix = `Read hooks.json for plugin ${plugin} `;
    const hooks = new Map(modules.map(module => [
      `${hooksPrefix}(enabled=true): ${path.join(path.dirname(module), 'hooks.json')}`, module]));
    const admitted = `plugin.register: ${plugin} (user, ${provenance}), judged by core alone: admitted`;
    const label = provenance.startsWith(plugin + '@') ? provenance : provenance + '+' + plugin;
    const loadedPrefix = `hooks module ${label} loaded (worker, environment `;
    let offset = 0, selectedHooks = null, selectedLoad = null, selectedAdmission = null, retainedLoad = null;
    let selectedClock = start, reachedProcessEpoch = false;
    for (const line of physical.bytes.toString('utf8').split('\n')) {
      const end = offset + Buffer.byteLength(line) + 1; offset = end;
      const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) \[(DEBUG|WARN|ERROR)\] (.*)$/.exec(line);
      if (!match) continue;
      const at = Date.parse(match[1]), body = match[3];
      if (!Number.isFinite(at) || new Date(at).toISOString() !== match[1] || at > nowMs) return null;
      // A resumed session can retain an earlier process's debug prefix. That
      // history supplies no load/admission state. Once this process has emitted
      // a timestamp, a later backdated line is still a chronology violation.
      if (at < start) {
        if (reachedProcessEpoch) return null;
        continue;
      }
      reachedProcessEpoch = true;
      const unchanged = body.startsWith('hooks modules unchanged, kept as loaded: ')
        && body.slice('hooks modules unchanged, kept as loaded: '.length).split(', ').includes(plugin);
      if (body.startsWith(hooksPrefix) || body.startsWith(loadedPrefix)
        || body.startsWith(`plugin.register: ${plugin} (`) || unchanged) {
        if (at < selectedClock) return null;
        selectedClock = at;
      }
      if (body.startsWith(hooksPrefix)) {
        const module = hooks.get(body);
        if (!module) return null;
        if (selectedAdmission) retainedLoad = { module: selectedHooks.module, load: selectedLoad, admitted_at: selectedAdmission.at };
        if (retainedLoad?.module !== module) retainedLoad = null;
        selectedHooks = { at, end, module }; selectedLoad = null; selectedAdmission = null;
      }
      else if (body.startsWith(loadedPrefix)) {
        const tail = body.slice(loadedPrefix.length);
        if (!/^\d+, tier user\); events: turn.start,turn.complete$/.test(tail) || !selectedHooks
          || at < selectedHooks.at) return null;
        selectedLoad = { at, end }; selectedAdmission = null; retainedLoad = null;
      } else if (body.startsWith(`plugin.register: ${plugin} (`)) {
        if (body !== admitted || !selectedLoad || at < selectedLoad.at) return null;
        selectedAdmission = { at, end };
      } else if (unchanged) {
        if (selectedAdmission) continue;
        if (!retainedLoad || retainedLoad.module !== selectedHooks?.module
          || at < selectedHooks.at || at < retainedLoad.admitted_at) return null;
        selectedLoad = retainedLoad.load; selectedAdmission = { at, end }; retainedLoad = null;
      } else if (body.startsWith(`hooks module ${label} failed to load:`)
        || body.startsWith(`hooks module ${label}: its environment was retired`)
        || body.startsWith(`hooks module ${label}: its environment was unloaded`)
        || body.startsWith(`hooks modules unloaded:`) && body.includes(label)
        || body.startsWith(`[${plugin}] $.ui.log:`) && /unloaded|refused|failed/.test(body)) return null;
    }
    if (!selectedAdmission || selectedAdmission.end > physical.bytes.length) return null;
    const prefix = physical.bytes.subarray(0, selectedAdmission.end);
    return { process_id: sdk.pid, process_start: sdk.process_start, session_id: source.session_id,
      module_path: selectedHooks.module, module_sha256: installation.module_sha256, load_nonce,
      epoch: sha(JSON.stringify([physical.identity, selectedHooks.module, selectedLoad.at, selectedAdmission.end, sha(prefix)])),
      source_path: file, source_identity: physical.identity, prefix_bytes: prefix.length, prefix_sha256: sha(prefix) };
  } catch { return null; }
}

// getDesktopSources selects an actual local Desktop session, SDK PID/start and
// exact native metadata/transcript paths. readModuleAdmission is an independent
// SERVER-owned adapter for native loader admission, not a producer receipt. It
// must identify the selected module, SDK PID/start, load nonce and an immutable
// prefix of the native source that actually proves that selection. There is no
// default adapter: missing native admission remains unavailable.
function createClaudeDesktopContextNativeAdmissionBridge({ getWatches, getDesktopSources,
  getConsent, readModuleAdmission, inspectProcess = inspectNativeProcess,
  inspectOpenFiles = inspectNativeOpenFiles, getSealedPublicModulePath = null, now = Date.now, maxAdmissions = 64 } = {}) {
  if (![getWatches, getDesktopSources, getConsent, readModuleAdmission, inspectProcess, inspectOpenFiles, now]
    .every(fn => typeof fn === 'function') || !Number.isSafeInteger(maxAdmissions)
    || maxAdmissions < 1 || maxAdmissions > 200
    || getSealedPublicModulePath !== null && typeof getSealedPublicModulePath !== 'function') throw TypeError('bounded independent Desktop source adapters required');
  const admissions = new Map();
  const fileMatches = createFileVerifier();

  function resolve(installation, candidate, native, nonce) {
    if (!installation || installation.remote_host !== '' || !HASH.test(nonce)
      || !HASH.test(installation.module_sha256) || !HASH.test(installation.native_sha256)
      || native?.surface !== 'desktop' || native.version !== installation.native_version) return null;
    const sdk = inspectProcess(candidate?.pid);
    if (!sdk || sdk.pid !== candidate.pid || sdk.process_start !== candidate.process_start
      || sdk.executable !== installation.native_executable) return null;
    const disclaimer = inspectProcess(sdk.parent_pid), app = disclaimer && inspectProcess(disclaimer.parent_pid);
    if (!disclaimer || !app || disclaimer.executable !== '/Applications/Claude.app/Contents/Helpers/disclaimer'
      || app.executable !== '/Applications/Claude.app/Contents/MacOS/Claude') return null;
    if (installation.module_path !== path.join(installation.native_plugin_path || installation.directory, 'hooks/window.ts')
      || !fileMatches(installation.native_executable, installation.native_sha256, 512 * 1024 * 1024)) return null;
    // Only the owning integration can vouch for its current generated public tree.
    // A receipt and a matching arbitrary file path cannot select another module.
    const sealedPublicModulePath = getSealedPublicModulePath?.(installation) ?? null;
    if (sealedPublicModulePath !== null
      && sealedPublicModulePath !== path.join(installation.directory, 'marketplace/plugins', installation.plugin_name, 'hooks/window.ts')) return null;
    const modulePaths = [installation.module_path, ...(sealedPublicModulePath ? [sealedPublicModulePath] : [])];
    const open = inspectOpenFiles(sdk.pid);
    const cwd = open?.pid === sdk.pid && open.files?.filter(row => row.fd === 'cwd' && row.type === 'DIR');
    if (!cwd || cwd.length !== 1 || cwd[0].path !== native.cwd) return null;
    const sources = getDesktopSources({ installation, process: sdk, native }), watches = getWatches();
    if (!Array.isArray(sources) || sources.length > 200 || !Array.isArray(watches) || watches.length > 1000) return null;
    const pairs = [];
    for (const descriptor of sources) {
      if (descriptor?.sdk_pid !== sdk.pid || descriptor.sdk_process_start !== sdk.process_start
        || descriptor.sdk_session_id !== native.id || descriptor.native_version !== native.version
        || descriptor.cwd !== native.cwd || descriptor.root !== native.root || descriptor.remote_host !== '') continue;
      const source = readClaudeDesktopContextSource({ sessionPath: descriptor.session_path,
        transcriptPath: descriptor.transcript_path, desktopSessionId: descriptor.desktop_session_id,
        sdkSessionId: descriptor.sdk_session_id, cwd: descriptor.cwd, nativeVersion: descriptor.native_version, nowMs: now() });
      if (!source || source.model !== native.model || source.root !== native.root) continue;
      const admission = readModuleAdmission({ installation, process: sdk, source, load_nonce: nonce, sealedPublicModulePath });
      if (!admission || admission.process_id !== sdk.pid || admission.process_start !== sdk.process_start
        || !modulePaths.includes(admission.module_path) || admission.module_sha256 !== installation.module_sha256
        || !fileMatches(admission.module_path, installation.module_sha256, 256 * 1024)
        || admission.session_id !== native.id || admission.load_nonce !== nonce || !text(admission.epoch)
        || !Number.isSafeInteger(admission.prefix_bytes) || admission.prefix_bytes < 1
        || admission.prefix_bytes > 4 * 1024 * 1024 || !HASH.test(admission.prefix_sha256)) continue;
      const physical = readOwnedNativeFile(admission.source_path, 4 * 1024 * 1024);
      if (!physical || physical.identity !== admission.source_identity || physical.bytes.length < admission.prefix_bytes
        || sha(physical.bytes.subarray(0, admission.prefix_bytes)) !== admission.prefix_sha256) continue;
      for (const entry of watches) {
        const watch = entry?.watch || entry;
        if (watch?.kind !== 'ide_agent' || watch.provider !== 'claude' || watch.surface !== 'claude-code-desktop'
          || watch.source === 'ssh' || watch.host || watch.remote_host || watch.session_id !== native.id
          || watch.transcript_path !== descriptor.transcript_path) continue;
        const consent = getConsent(watch, entry);
        if (consent?.allowed !== true || consent.source_key !== installation.installation_id || !text(String(consent.epoch ?? ''))) continue;
        pairs.push({ source, watch: { ...watch }, owner_id: entry?.owner_id || '',
          watch_epoch: watch.source_epoch || watch.linked_at || '', consent_epoch: consent.epoch,
          root: native.root, module_epoch: admission.epoch, module_path: admission.module_path,
          admission_source: [admission.source_path, physical.identity, admission.prefix_bytes, admission.prefix_sha256],
          process: [sdk.pid, sdk.process_start, sdk.executable, sdk.args,
            disclaimer.pid, disclaimer.process_start, app.pid, app.process_start] });
      }
    }
    const after = inspectProcess(sdk.pid);
    return pairs.length === 1 && equal(sdk, after) ? pairs[0] : null;
  }

  function fingerprint(row, { omitAssistant = false } = {}) {
    // Atomic metadata saves keep the logical native session generation. Retain
    // the physical identity in proof provenance, while rechecking all semantic
    // source fields, transcript identity, query, assistant and native custody.
    const { session_file_identity: physicalMetadataIdentity, ...logicalSource } = row.source;
    if (omitAssistant) {
      delete logicalSource.assistant_uuid;
      delete logicalSource.assistant_at;
      delete logicalSource.assistant_model;
    }
    return sha(JSON.stringify([bindingKeyForWatch(row.watch), row.owner_id, row.watch_epoch,
      row.consent_epoch, row.root, logicalSource, row.module_epoch, row.module_path, row.admission_source, row.process]));
  }
  function verifySession({ installation, process: candidate, native, load_nonce } = {}) {
    try {
      const row = resolve(installation, candidate, native, load_nonce);
      if (!row) return null;
      const proof = Object.freeze({ admission_id: sha(JSON.stringify([installation.installation_epoch, load_nonce, fingerprint(row)])),
        process_id: candidate.pid, process_start: candidate.process_start, module_path: row.module_path, module_sha256: installation.module_sha256,
        native_sha256: installation.native_sha256, remote_host: '', native_version: native.version,
        session_id: native.id, model: native.model, native_surface: 'desktop', cwd: native.cwd, root: native.root,
        desktop_session_id: row.source.desktop_session_id, query_generation: row.source.query_generation,
        user_uuid: row.source.user_uuid, user_sha256: row.source.user_sha256, user_at: row.source.user_at,
        assistant_at: row.source.assistant_at, assistant_model: row.source.assistant_model,
        native_admission_source: Object.freeze({ path: row.admission_source[0], identity: row.admission_source[1],
          prefix_bytes: row.admission_source[2], prefix_sha256: row.admission_source[3], module_epoch: row.module_epoch,
          module_path: row.module_path }),
        desktop_metadata_source: Object.freeze({ session_path: row.source.session_path,
          transcript_path: row.source.transcript_path, session_identity: row.source.session_file_identity,
          transcript_identity: row.source.transcript_file_identity }),
        watch: Object.freeze(row.watch) });
      for (const [id, saved] of admissions) if (saved.proof.session_id === proof.session_id) admissions.delete(id);
      admissions.set(proof.admission_id, { proof, installation: { ...installation }, candidate: { ...candidate },
        native: { ...native }, nonce: load_nonce, fingerprint: fingerprint(row), startFingerprint: fingerprint(row, { omitAssistant: true }) });
      while (admissions.size > maxAdmissions) admissions.delete(admissions.keys().next().value);
      return proof;
    } catch { return null; }
  }
  function isSessionCurrent(proof, binding, { allowAssistantAdvance = false } = {}) {
    try {
      const saved = admissions.get(proof?.admission_id);
      if (!saved || !equal(proof, saved.proof) || binding?.platform !== 'claude-code-desktop'
        || binding.remote_host !== '' || binding.consent !== true || binding.source_available !== true
        || ['process_id', 'process_start', 'module_sha256', 'native_sha256', 'native_version', 'session_id',
          'model', 'native_surface', 'cwd', 'root', 'desktop_session_id', 'query_generation', 'user_uuid', 'user_sha256']
          .some(key => binding[key] !== proof[key])) return false;
      const current = resolve(saved.installation, saved.candidate, saved.native, saved.nonce);
      // The initial challenge can precede the first own assistant write. The
      // start receipt still binds that user generation if it arrives meanwhile.
      // Completion and serving continue to require the exact terminal proof.
      const advanced = allowAssistantAdvance && proof.assistant_at == null
        && current?.source.assistant_model === proof.model && current.source.assistant_at >= proof.user_at
        && fingerprint(current, { omitAssistant: true }) === saved.startFingerprint;
      if (!current || (fingerprint(current) !== saved.fingerprint && !advanced)) {
        admissions.delete(proof.admission_id); return false;
      }
      return true;
    } catch { return false; }
  }
  return Object.freeze({ verifySession, isSessionCurrent });
}

// The existing generic broker allows any matching native ancestor. Desktop's
// dedicated route must use this stronger direct-child check before enrollment.
function isDirectClaudeDesktopHelper(chain, { helperPid, nodePath, nativeExecutable } = {}) {
  return Array.isArray(chain) && chain.length >= 4 && chain[0]?.pid === helperPid
    && chain[0]?.executable === nodePath && chain[0].parent_pid === chain[1]?.pid
    && chain[1]?.executable === nativeExecutable && chain[1].parent_pid === chain[2]?.pid
    && chain[2]?.executable === '/Applications/Claude.app/Contents/Helpers/disclaimer'
    && chain[2].parent_pid === chain[3]?.pid
    && chain[3]?.executable === '/Applications/Claude.app/Contents/MacOS/Claude';
}

module.exports = { createClaudeDesktopContextNativeAdmissionBridge, isDirectClaudeDesktopHelper,
  readClaudeDesktopModuleAdmission };
