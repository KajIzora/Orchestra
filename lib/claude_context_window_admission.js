'use strict';

// CLI bridge: independent same-host kernel PID/argv/cwd facts + native renderer admission
// + current watch/hook/consent sources. Producer JSON only selects a candidate to compare.
// SSH requires its configured source-host verifier; no local fallback or plugin inheritance.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { localProcess, ownedFile } = require('./claude_context_window_producer');
const { bindingKeyForWatch } = require('./live_feed_archive_store');
const { hostScopeOf } = require('./hook_host_scope');
const GUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const text = value => typeof value === 'string' && value.length > 0 && value.trim() === value;
const absolute = value => text(value) && path.isAbsolute(value) && !/[\r\n\0]/.test(value);

// Hook snapshots keep the native human prompt ID across a gate. Activity time
// changes when a tool resolves and must never stand in for query identity.
function queryEpoch(hook) {
  if (hook.query_id && hook.user_message_uuid && hook.query_id !== hook.user_message_uuid) return null;
  const query = hook.query_id || hook.user_message_uuid || '';
  if (hook.last_human_prompt_id || hook.prompt_origin_query) {
    if (!GUID.test(hook.last_human_prompt_id || '') || hook.last_human_prompt_id !== hook.prompt_origin_query) return null;
    return query ? JSON.stringify([query, hook.last_human_prompt_id]) : hook.last_human_prompt_id;
  }
  return query; // startup snapshots have no human query yet
}

function inspectNativeProcess(pid) {
  const row = localProcess(pid);
  if (!row) return null;
  // Preserve spaces for exact comparison to an optional independently owned launch argv.
  const result = spawnSync('ps', ['-ww', '-p', String(pid), '-o', 'args='],
    { encoding: 'utf8', timeout: 500, maxBuffer: 65536 });
  return result.status === 0 ? { ...row, args: result.stdout.trim() } : null;
}

function inspectNativeOpenFiles(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  const result = spawnSync('/usr/sbin/lsof', ['-n', '-P', '-a', '-p', String(pid), '-F', 'pftni'],
    { encoding: 'utf8', timeout: 750, maxBuffer: 512 * 1024 });
  if (result.status !== 0 || typeof result.stdout !== 'string') return null;
  let actualPid = null, current = null;
  const files = [];
  for (const line of result.stdout.split('\n')) {
    if (line[0] === 'p') { if (actualPid !== null) return null; actualPid = Number(line.slice(1)); }
    if (line[0] === 'f') { current = { fd: line.slice(1) }; files.push(current); }
    if (current && line[0] === 't') current.type = line.slice(1);
    if (current && line[0] === 'n') current.path = line.slice(1);
    if (current && line[0] === 'i') current.inode = line.slice(1);
  }
  return actualPid === pid ? { pid, files } : null;
}

// Fallback only for plain single-token arguments. Quoting/escaping or a path with spaces
// requires actual OS argv; guessing ps token boundaries could select a prompt's flag text.
function argumentVector(row, launch) {
  const valid = argv => Array.isArray(argv) && argv.length > 0 && argv.length <= 1024
    && argv.every(value => typeof value === 'string' && !/[\0\r\n]/.test(value));
  if (valid(row?.argv)) return row.argv;
  // A launch record is an own real spawn's argv, not producer-provided metadata. Its PID/start
  // has already matched the kernel; every current command byte must also match its rendering.
  if (valid(launch?.argv) && launch.argv.join(' ') === row?.args) return launch.argv;
  if (typeof row?.args !== 'string' || /["'\\\r\n\0]/.test(row.args)) return null;
  return row.args.trim().split(/\s+/);
}
function oneOption(argv, name) {
  const values = [];
  for (let index = 1; index < argv.length; index += 1) {
    if (argv[index] === '--') break;
    if (argv[index] === name) {
      const next = argv[index + 1];
      if (!text(next) || next.startsWith('-')) return { valid: false };
      values.push(next); index += 1;
    } else if (argv[index].startsWith(name + '=')) values.push(argv[index].slice(name.length + 1));
  }
  return values.length <= 1 ? { valid: true, value: values[0] } : { valid: false };
}

// Only an exact, unique kernel resume UUID can replace the physical transcript
// descriptor. This bounded launch shape puts the selector immediately after the
// executable, so flattened ps text cannot promote a later option's value.
// A picker/name/prefix and positional prompt remain FD-dependent.
// This consumes the independently inspected argv, never producer metadata.
function exactLocalResumeSessionId(argv) {
  if (!Array.isArray(argv) || argv.length < 2 || argv.length > 1024
    || argv.some(value => typeof value !== 'string' || /[\0\r\n]/.test(value))) return null;
  let selected = null;
  const values = new Set(['--plugin-dir', '--debug-file', '--model', '--effort', '--settings', '--setting-sources', '--tools']);
  const switches = new Set(['--strict-mcp-config', '--no-chrome', '--disable-slash-commands']);
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--') return null;
    if (/^(?:--session-id|--fork-session|--continue)(?:=|$)/.test(arg)
      || /^-(?:r|c)/.test(arg)) return null;
    if (arg === '--resume' || arg.startsWith('--resume=')) {
      if (index !== 1) return null;
      const value = arg === '--resume' ? argv[++index] : arg.slice('--resume='.length);
      if (selected !== null || !GUID.test(value || '')) return null;
      selected = value;
    } else if (values.has(arg)) {
      const next = argv[index + 1];
      if (arg === '--setting-sources' && next === '') { index++; continue; }
      // ps renders a genuine empty --setting-sources argument as whitespace.
      if (arg === '--setting-sources' && (next === undefined || next.startsWith('-'))) continue;
      if (!text(next) || next.startsWith('-')) return null;
      index++;
    } else if (!switches.has(arg)) {
      const equals = arg.indexOf('='), name = arg.slice(0, equals), value = arg.slice(equals + 1);
      // Unknown option arity is not evidence: its value could look like a selector.
      if (equals < 0 || !values.has(name)
        || (name !== '--setting-sources' || value !== '') && (!text(value) || value.startsWith('-'))) return null;
    }
  }
  return selected;
}

function readNativeDebug(file, maxBytes) {
  if (!absolute(file) || fs.realpathSync(file) !== file) return null;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o022)
      || stat.size === 0 || stat.size > maxBytes) return null;
    const bytes = fs.readFileSync(fd), after = fs.fstatSync(fd);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs
      || bytes.length !== stat.size || bytes.at(-1) !== 10) return null;
    return { bytes, identity: [stat.dev, stat.ino].join(':'), inode: String(stat.ino), mtime_ms: stat.mtimeMs };
  } finally { fs.closeSync(fd); }
}

// Pure selection only. The bridge still obtains and rechecks all kernel, source,
// inode/prefix, watch, hook and consent facts; this DTO grants no native authority.
function nativeModuleLifecycle(bytes, directory, start) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 4 * 1024 * 1024 || bytes.at(-1) !== 10) return null;
  const rows = [], decoded = bytes.toString('utf8');
  if (decoded.includes('\0') || !Buffer.from(decoded).equals(bytes)) return null;
  let offset = 0;
  for (const line of decoded.split('\n')) {
    const end = offset + Buffer.byteLength(line) + 1;
    const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) \[DEBUG\] (.*)$/.exec(line);
    if (match) rows.push({ body: match[2], at: Date.parse(match[1]), end,
      prefix_sha256: match[2] === 'plugin.register: orchestra-context-source (user, orchestra-context-source@inline), judged by core alone: admitted'
        ? sha(bytes.subarray(0, end)) : '0'.repeat(64) });
    offset = end;
  }
  return selectNativeModuleLifecycle(rows, directory, start);
}
function selectNativeModuleLifecycle(rows, directory, start) {
  const startMs = typeof start === 'number' ? start : Date.parse(start);
  if (!Number.isFinite(startMs) || !absolute(directory) || !Array.isArray(rows)
    || rows.length > 8192 || rows.some((row, index) => !text(row.body) || !Number.isSafeInteger(row.end)
      || row.end <= 0 || (index && row.end <= rows[index - 1].end) || !HASH.test(row.prefix_sha256))) return null;
  const hooks = 'Read hooks.json for plugin orchestra-context-source (enabled=true): '
    + path.join(directory, 'hooks/hooks.json');
  const installed = rows.filter(row => /^Read hooks\.json for plugin orchestra-context-source\b/.test(row.body));
  const loaded = rows.filter(row => /^hooks module orchestra-context-source@inline loaded \(worker, environment \d+, tier user\); events: session.start,session.end,turn.start,turn.complete$/.test(row.body));
  const admitted = rows.filter(row => row.body === 'plugin.register: orchestra-context-source (user, orchestra-context-source@inline), judged by core alone: admitted');
  // Discovery and the post-trust scan can read the same hooks before one load.
  // Only identical, ordered pre-load reads belong to this epoch. A foreign path,
  // late read, extra load, SDK/tier change or later registration cannot borrow it.
  const sourceLoads = rows.filter(row => /^hooks module orchestra-context-source(?:@|\b).* loaded\b|^plugin.register: orchestra-context-source\b/.test(row.body));
  if (!installed.length || loaded.length !== 1 || admitted.length !== 1 || sourceLoads.length !== 2
    || installed.some((row, index) => row.body !== hooks || !Number.isFinite(row.at) || row.at < startMs
      || row.end >= loaded[0].end || row.at > loaded[0].at || (index && row.at < installed[index - 1].at))
    || loaded[0].end >= admitted[0].end || loaded[0].at > admitted[0].at) return null;
  const modelRows = rows.filter(row => /^\[engine\] send set_model model=[A-Za-z0-9_.:-]+$/.test(row.body));
  const model = modelRows.at(-1)?.body.slice('[engine] send set_model model='.length);
  const sessions = rows.filter(row => /^session.start: raised \(surface terminal, (interactive|noninteractive)\)$/.test(row.body));
  const selected = [installed.at(-1), loaded[0], admitted[0], modelRows.at(-1), sessions.at(-1)];
  if (!text(model) || selected.some(row => !row || !Number.isFinite(row.at) || row.at < startMs)
    || rows.some(row => /^session.end: raised\b|^hooks module orchestra-context-source(?:@|\b).* session.end\b/.test(row.body))) return null;
  const ordered = selected.slice().sort((a, b) => a.end - b.end);
  if (ordered.some((row, index) => index && row.at < ordered[index - 1].at)) return null;
  // Native event order and process birth are replay guards. Filesystem mtime and
  // reader wall time are custody/diagnostics, never proof observation windows.
  return { model, native_surface: 'terminal', prefix_bytes: admitted[0].end,
    prefix_sha256: admitted[0].prefix_sha256, selected_events: selected };
}
function nativeAdmission(debug, installation, start) {
  const selected = nativeModuleLifecycle(debug.bytes, installation.directory, start);
  return selected && { ...selected, identity: debug.identity };
}

/** Callbacks are synchronous current service facts. getConsent returns {allowed,source_key,epoch},
 * not true. getWatches returns actual watch rows (optionally {watch, owner_id}); getNativeSnapshots
 * returns same-host hook snapshots. getLaunchRecords is optional independently owned corroboration
 * ({pid,process_start,session_id,cwd,root}); it cannot override kernel/session disagreement.
 * inspectProcess/inspectOpenFiles are concrete OS fact adapters, also used by constructed unit tests.
 */
function createClaudeContextNativeAdmissionBridge({ getWatches, getNativeSnapshots,
  getConsent, getLaunchRecords = () => [], inspectProcess = inspectNativeProcess,
  inspectOpenFiles = inspectNativeOpenFiles, maxDebugBytes = 1024 * 1024, now = Date.now } = {}) {
  if (![getWatches, getNativeSnapshots, getConsent, getLaunchRecords, inspectProcess, inspectOpenFiles]
    .every(value => typeof value === 'function') || typeof now !== 'function' || !Number.isSafeInteger(maxDebugBytes)
    || maxDebugBytes < 1 || maxDebugBytes > 4 * 1024 * 1024) throw TypeError('bounded independent native source callbacks required');
  const admissions = new Map();

  function resolve(installation, pid, start, consentOverride = null) {
    if (!installation || typeof installation.remote_host !== 'string' || !absolute(installation.directory)
      || !HASH.test(installation.module_sha256) || !HASH.test(installation.native_sha256)) return null;
    if (installation.remote_host !== '') return null;
    const scope = '';
    if (installation.module_path !== path.join(installation.directory, 'hooks/window.ts')
      || ownedFile(installation.module_path, 256 * 1024, true).sha256 !== installation.module_sha256) return null;
    const processRow = inspectProcess(pid);
    if (!processRow || processRow.pid !== pid || processRow.process_start !== start
      || processRow.executable !== installation.native_executable) return null;
    const records = getLaunchRecords();
    if (!Array.isArray(records)) return null;
    const launches = records.filter(row => row?.pid === pid && row.process_start === start
      && (row.remote_host || '') === installation.remote_host);
    if (launches.length > 1) return null;
    const launch = launches[0];
    const argv = argumentVector(processRow, launch);
    if (!argv || argv[0] !== installation.native_executable) return null;
    const options = Object.fromEntries(['--session-id', '--plugin-dir', '--debug-file', '--model']
      .map(name => [name, oneOption(argv, name)]));
    if (Object.values(options).some(option => !option.valid)
      || options['--plugin-dir'].value !== installation.directory || !absolute(options['--debug-file'].value)) return null;
    const open = inspectOpenFiles(pid);
    if (!open || open.pid !== pid || !Array.isArray(open.files)) return null;
    const cwdRows = open.files.filter(file => file.fd === 'cwd' && file.type === 'DIR' && absolute(file.path));
    const debugPath = options['--debug-file'].value;
    if (cwdRows.length !== 1) return null;
    const debugFiles = open.files.filter(file => /^\d+[wu]?$/.test(file.fd)
      && file.type === 'REG' && file.path === debugPath);
    const cwd = cwdRows[0].path;
    const debug = readNativeDebug(debugPath, maxDebugBytes);
    // Actual native283 closes the debug descriptor after each write. The kernel's exact
    // --debug-file target is therefore the association, with current PID/start/cwd, source
    // pin and native admission/clock companions. If an FD is observed, it must corroborate
    // that same inode. Never manufacture a persistent open descriptor.
    if (!debug || (debugFiles.length && !debugFiles.some(file => file.inode === debug.inode))) return null;
    const admission = debug && nativeAdmission(debug, installation, start);
    if (!admission || (options['--model'].value && options['--model'].value !== admission.model)) return null;
    const snapshots = getNativeSnapshots(), entries = getWatches();
    if (!Array.isArray(snapshots) || !Array.isArray(entries)) return null;
    const explicitSid = options['--session-id'].value;
    const resumeSid = explicitSid == null ? exactLocalResumeSessionId(argv) : null;
    const sid = explicitSid ?? resumeSid;
    if (sid != null && !GUID.test(sid)) return null;
    const pairs = [];
    for (const entry of entries) {
      const watch = entry?.watch || entry;
      if (watch?.kind !== 'ide_agent' || watch.provider !== 'claude' || hostScopeOf(watch) !== scope
        || ((watch.host || watch.remote_host) || watch.source === 'ssh')
        || !['terminal', 'claude-code', 'cli'].includes(watch.surface)
        || !GUID.test(watch.session_id) || !absolute(watch.transcript_path)
        || (sid != null && watch.session_id !== sid)) continue;
      // An exact same-host kernel resume selector names the session even while its
      // idle transcript descriptor is closed. All unqualified selectors keep
      // the original strong FD association, including names and picker use.
      if (sid == null && !open.files.some(file => file.type === 'REG' && file.path === watch.transcript_path
        && /^\d+[rwu]?$/.test(file.fd))) continue;
      const hooks = snapshots.filter(row => row?.provider === 'claude' && hostScopeOf(row) === scope
        && !(row.host || row.remote_host) && row.session_id === watch.session_id
        && row.transcript_path === watch.transcript_path && (row.workspace_path || row.cwd) === cwd);
      if (hooks.length !== 1) continue;
      const hook = hooks[0];
      const hookModel = hook.model || hook.native_model;
      if ((hookModel != null && hookModel !== '' && hookModel !== admission.model)
        || (hook.native_surface && hook.native_surface !== 'terminal') || hook.source_available === false) continue;
      if (launch && (launch.session_id !== watch.session_id || launch.cwd !== cwd
        || (launch.native_surface && launch.native_surface !== 'terminal'))) continue;
      const root = hook.root || launch?.root || cwd;
      if (!absolute(root)) continue;
      const consent = consentOverride ? consentOverride(watch, entry) : getConsent(watch, entry);
      if (!consent || consent.allowed !== true || !text(consent.source_key)
        || consent.source_key !== installation.installation_id
        || !['string', 'number'].includes(typeof consent.epoch) || queryEpoch(hook) === null) continue;
      pairs.push({ watch: { ...watch }, owner_id: entry?.owner_id || '', cwd, root,
        session_id: watch.session_id, model: admission.model, native_surface: 'terminal',
        consent_key: consent.source_key, consent_epoch: consent.epoch,
        watch_epoch: watch.source_epoch || watch.linked_at || '',
        hook_epoch: hook.source_epoch || hook.session_started_at || '',
        query_epoch: queryEpoch(hook), human_prompt_id: hook.last_human_prompt_id || '',
        process_args_sha256: sha(JSON.stringify(argv)),
        debug_path: debugPath, ...admission });
    }
    const after = inspectProcess(pid);
    if (!after || after.pid !== pid || after.process_start !== start
      || after.executable !== processRow.executable || after.args !== processRow.args
      || JSON.stringify(after.argv) !== JSON.stringify(processRow.argv)) return null;
    return pairs.length === 1 ? pairs[0] : null;
  }
  function fingerprint(row) {
    return JSON.stringify([bindingKeyForWatch(row.watch), row.owner_id, row.watch_epoch, row.hook_epoch, row.query_epoch,
      row.cwd, row.root, row.model, row.native_surface, row.consent_key, row.consent_epoch,
      row.debug_path, row.identity, row.prefix_bytes, row.prefix_sha256, row.process_args_sha256]);
  }
  function authorizationFingerprint(row) {
    return JSON.stringify([bindingKeyForWatch(row.watch), row.owner_id, row.watch_epoch, row.hook_epoch, row.query_epoch,
      row.cwd, row.root, row.model, row.native_surface, row.consent_key, row.consent_epoch]);
  }
  function verifyResolvedSession({ installation, process: candidate, native, load_nonce } = {}) {
    try {
      if (!candidate || !native || !HASH.test(load_nonce) || native.surface !== 'terminal') return null;
      const actual = resolve(installation, candidate.pid, candidate.process_start);
      if (!actual || candidate.executable !== installation.native_executable
        || native.id !== actual.session_id || native.model !== actual.model || native.cwd !== actual.cwd
        || native.root !== actual.root || native.version !== installation.native_version) return null;
      const admissionId = sha(JSON.stringify([installation.installation_id, installation.installation_epoch,
        candidate.pid, candidate.process_start, load_nonce, fingerprint(actual)]));
      const proof = Object.freeze({ admission_id: admissionId, process_id: candidate.pid,
        process_start: candidate.process_start, module_sha256: installation.module_sha256,
        native_sha256: installation.native_sha256, remote_host: installation.remote_host, native_version: installation.native_version,
        session_id: actual.session_id, model: actual.model, native_surface: actual.native_surface,
        cwd: actual.cwd, root: actual.root, watch: Object.freeze(actual.watch),
        debug_association: 'native-kernel-argv-debug-target' });
      // One current native load; re-enrollment replaces old proof even if its lease is unexpired.
      for (const [id, saved] of admissions) if (saved.proof.remote_host === installation.remote_host && saved.proof.process_id === candidate.pid
        && saved.proof.process_start === candidate.process_start) admissions.delete(id);
      admissions.set(admissionId, { installation: { ...installation }, proof, authorized: actual,
        fingerprint: fingerprint(actual), authorization: authorizationFingerprint(actual) });
      while (admissions.size > 64) admissions.delete(admissions.keys().next().value);
      return proof;
    } catch { return null; }
  }
  function verifySession(request = {}) {
    if (!request.installation?.remote_host) return verifyResolvedSession(request);
    return null;
  }
  function isSessionCurrent(proof, binding) {
    try {
      const saved = admissions.get(proof?.admission_id);
      if (!saved || !binding || binding.platform !== 'claude-code' || binding.remote_host !== saved.proof.remote_host
        || binding.consent !== true || binding.source_available !== true
        || ['remote_host', 'process_id', 'process_start', 'module_sha256', 'native_sha256', 'native_version',
          'session_id', 'model', 'native_surface', 'cwd', 'root'].some(key => saved.proof[key] !== proof[key])
        || ['process_id', 'process_start', 'native_sha256', 'native_version', 'session_id', 'model',
          'native_surface', 'cwd', 'root'].some(key => binding[key] !== saved.proof[key])
        || bindingKeyForWatch(proof.watch) !== bindingKeyForWatch(saved.proof.watch)) return false;
      const actual = resolve(saved.installation, proof.process_id, proof.process_start);
      const current = !!actual && fingerprint(actual) === saved.fingerprint;
      if (!current) admissions.delete(proof.admission_id);
      return current;
    } catch { if (proof?.admission_id) admissions.delete(proof.admission_id); return false; }
  }
  // Capture the already admitted native load at the authenticated new-root boundary.
  // A returned closure proves source continuity only; it does not renew the load,
  // retain its lease, or supply a usage observation. New enrollment remains mandatory.
  function captureNativeRootRearm({ owner_id, watch, snapshot, consent } = {}) {
    try {
      if (consent?.allowed !== true || !GUID.test(snapshot?.last_human_prompt_id || '')
        || queryEpoch(snapshot) === null) return null;
      const entries = getWatches().filter(e => e.owner_id === owner_id && e.watch === watch);
      if (entries.length !== 1) return null;
      const candidates = [];
      for (const [id, saved] of admissions) {
        const prior = saved.authorized;
        if (prior.owner_id !== owner_id || prior.watch.linked_at !== watch.linked_at
          || prior.consent_key !== consent.source_key || prior.consent_epoch !== consent.epoch
          || bindingKeyForWatch(prior.watch) !== bindingKeyForWatch(watch)) continue;
        const actual = resolve(saved.installation, saved.proof.process_id, saved.proof.process_start);
        if (!actual || actual.query_epoch !== queryEpoch(snapshot)
          || actual.human_prompt_id !== snapshot.last_human_prompt_id || actual.query_epoch === prior.query_epoch
          || fingerprint({ ...actual, query_epoch: prior.query_epoch }) !== saved.fingerprint) continue;
        candidates.push({ id, saved, actual });
      }
      if (candidates.length !== 1) return null;
      const { id, saved, actual } = candidates[0], captured = fingerprint(actual), oldLink = watch.linked_at;
      return () => {
        try {
          if (admissions.get(id) !== saved || getWatches().filter(e => e.owner_id === owner_id && e.watch === watch).length !== 1) return false;
          // The registry has durably withdrawn the old grant. This private read
          // checks the same captured consent, never a posted or later task DTO.
          const next = resolve(saved.installation, saved.proof.process_id, saved.proof.process_start,
            (w, e) => w === watch && e.owner_id === owner_id ? consent : null);
          return !!next && fingerprint({ ...next, watch_epoch: actual.watch_epoch,
            watch: { ...next.watch, linked_at: oldLink } }) === captured;
        } catch { return false; }
      };
    } catch { return null; }
  }
  // Called only after the registry's physical native gate ticket committed the
  // stock transition. Keep the admitted load, its original receive capability
  // and deadline; recheck every physical/query fact before changing consent.
  function reauthorizeNativeGate({ owner_id, before, after, old_linked_at, watch, native_prompt_id } = {}) {
    let count = 0;
    try {
      if (!GUID.test(native_prompt_id || '') || before?.allowed !== true || after?.allowed !== true
        || before.source_key !== after.source_key || before.epoch === after.epoch || watch?.source !== 'local') return 0;
      const entries = getWatches().filter(e => e.owner_id === owner_id && e.watch === watch);
      if (entries.length !== 1) return 0;
      for (const saved of admissions.values()) {
        const prior = saved.authorized;
        if (saved.installation.remote_host || prior.owner_id !== owner_id || prior.watch.linked_at !== old_linked_at
          || prior.human_prompt_id !== native_prompt_id || prior.consent_key !== before.source_key || prior.consent_epoch !== before.epoch
          || bindingKeyForWatch(prior.watch) !== bindingKeyForWatch(watch)) continue;
        const actual = resolve(saved.installation, saved.proof.process_id, saved.proof.process_start);
        if (!actual || actual.query_epoch !== prior.query_epoch || actual.human_prompt_id !== native_prompt_id || actual.consent_key !== after.source_key
          || actual.consent_epoch !== after.epoch || actual.watch.linked_at !== watch.linked_at
          || fingerprint({ ...actual, watch_epoch: prior.watch_epoch, consent_epoch: prior.consent_epoch }) !== saved.fingerprint) continue;
        saved.authorized = actual; saved.fingerprint = fingerprint(actual);
        saved.authorization = authorizationFingerprint(actual); count++;
      }
    } catch { return 0; }
    return count;
  }
  return Object.freeze({ verifySession, isSessionCurrent, reauthorizeNativeGate, captureNativeRootRearm });
}

module.exports = { createClaudeContextNativeAdmissionBridge, inspectNativeProcess, inspectNativeOpenFiles,
  exactLocalResumeSessionId, nativeModuleLifecycle };
