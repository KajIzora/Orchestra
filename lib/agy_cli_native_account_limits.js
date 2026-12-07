'use strict';

// Read the current local consumer sign-in after consent. Select the keychain
// or CLI file from the native record and timeout marker. Validate their shape
// and ownership before using them. The installed CLI's version labels the
// request. The response's quota windows and paid-tier credit rows determine
// what can be shown. The reader never writes or refreshes credentials.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const crypto = require('node:crypto'), https = require('node:https'), cp = require('node:child_process');
const { platformIdForWatch } = require('./live_feed_stats');
const { bindingKeyForWatch } = require('./live_feed_archive_store');
const { agyCliAccountLimitsOptin } = require('./vendor_request_optins');
const { AGY_CLI_LAUNCH_ENV } = require('./agy_cli_launch_env');
const { nativeCliArch, nativeCliVersion } = require('./native_account_cli_version');
const SOURCE = 'agy-cli-native-account-quota';
const ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com/v1internal:';
const DATA_ROOT_OVERRIDES = Object.freeze(['ANTIGRAVITY_GEMINI_DIR', 'ANTIGRAVITY_CONFIG_REL_DIR', 'ANTIGRAVITY_APP_DATA_DIR']);
// A tokenless keychain record carrying native sign-in metadata defers to the CLI file.
const COMPOSITE_RECORD_FIELDS = Object.freeze(['id_token_email', 'wif_provider', 'saved_wif_provider', 'project_id', 'region',
  'user_tier', 'tier_display_name', 'writer_id', 'aicode_scope_sign_out_attempted_at']);
const MIN_INTERVAL_MS = 60000, MAX_AGE_MS = 300000, REQUEST_MS = 15000, MAX_BYTES = 4 * 1024 * 1024;
const CREDIT_FIELD = 'loadCodeAssist.paidTier.availableCredits.creditAmount';
const leases = new WeakMap(), enrolled = new WeakMap(), binaryProfiles = new Map();
const own = (x, k) => Object.prototype.hasOwnProperty.call(x, k);
const object = x => !!x && typeof x === 'object' && !Array.isArray(x);
const SOURCE_ALIAS = /^(?:host(?:name|Id|_id)?|remote_?host|source(?:_?mode|_?ssh)?|frontend|platform|agent_?id|actor_?id|query_?id|parent_?id|child_?id|account_?id)$/i;
const hash = x => crypto.createHash('sha256').update(x).digest('hex');
const check = x => { if (!x) throw Error('Unqualified native CLI quota source'); };
function freeze(x) { if (object(x) || Array.isArray(x)) { for (const v of Object.values(x)) freeze(v); Object.freeze(x); } return x; }
function text(x, cap = 2048) { return typeof x === 'string' && x.length <= cap && !/[\0\r\n]/.test(x); }
function nativeTime(x) {
  if (typeof x !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(x)) return null;
  const n = Date.parse(x), y = +x.slice(0, 4), m = +x.slice(5, 7), d = +x.slice(8, 10), day = new Date(Date.UTC(y, m - 1, d));
  return Number.isFinite(n) && day.getUTCFullYear() === y && day.getUTCMonth() === m - 1 && day.getUTCDate() === d
    && +x.slice(11, 13) < 24 && +x.slice(14, 16) < 60 && +x.slice(17, 19) < 60 ? n : null;
}
function foreign(x) {
  if (Array.isArray(x)) return x.some(foreign);
  return object(x) && Object.entries(x).some(([k, v]) => SOURCE_ALIAS.test(k)
    || /^(?:api_key|access_token|refresh_token|authorization|credentials|password|secret)$/i.test(k) || foreign(v));
}
function sourceAliases(x) { return Array.isArray(x) ? x.some(sourceAliases) : object(x)
  && Object.entries(x).some(([k, v]) => SOURCE_ALIAS.test(k) || sourceAliases(v)); }
/** Offline parser only. Its result has no enrolled source authority. */
function parseAgyCliQuotaSummary(bytes, { observedAtMs, nowMs = observedAtMs } = {}) {
  try {
    check(Buffer.isBuffer(bytes) && bytes.length <= MAX_BYTES && Number.isFinite(observedAtMs)
      && nowMs >= observedAtMs && nowMs - observedAtMs <= MAX_AGE_MS);
    const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    check(object(raw) && !foreign(raw) && Array.isArray(raw.groups) && raw.groups.length > 0 && raw.groups.length <= 16);
    check(!own(raw, 'description') || text(raw.description, 8192));
    const ids = new Set(), groups = [], limits = [], at = new Date(observedAtMs).toISOString();
    for (const [index, g] of raw.groups.entries()) {
      check(object(g) && text(g.displayName, 256) && g.displayName.length && (!own(g, 'description') || text(g.description, 8192))
        && Array.isArray(g.buckets) && g.buckets.length > 0 && g.buckets.length <= 64);
      // Native groups have no group ID. This index is observation order only.
      const group = { native_group_index: index, display_name: g.displayName, description: g.description ?? '', buckets: [] };
      for (const b of g.buckets) {
        check(object(b) && text(b.bucketId, 256) && b.bucketId.length && !ids.has(b.bucketId)); ids.add(b.bucketId);
        check(text(b.displayName, 256) && b.displayName.length && text(b.window, 80) && b.window.length);
        check(!own(b, 'description') || text(b.description, 8192));
        check(!own(b, 'disabled') || typeof b.disabled === 'boolean');
        check(!own(b, 'resetTime') || nativeTime(b.resetTime) != null);
        check(!(own(b, 'remainingFraction') && own(b, 'remainingAmount')));
        const row = { bucket_id: b.bucketId, display_name: b.displayName, window: b.window,
          ...(own(b, 'description') ? { description: b.description } : {}),
          ...(own(b, 'disabled') ? { disabled: b.disabled } : {}),
          ...(own(b, 'resetTime') ? { resets_at: b.resetTime } : {}),
          remaining_fraction: null, remaining_amount: null };
        if (own(b, 'remainingFraction')) {
          check(typeof b.remainingFraction === 'number' && Number.isFinite(b.remainingFraction) && b.remainingFraction >= 0 && b.remainingFraction <= 1);
          row.remaining_fraction = b.remainingFraction;
        } else if (own(b, 'remainingAmount')) {
          check(typeof b.remainingAmount === 'string' && /^\d{1,20}$/.test(b.remainingAmount)
            || Number.isSafeInteger(b.remainingAmount) && b.remainingAmount >= 0);
          row.remaining_amount = b.remainingAmount;
        }
        group.buckets.push(row);
        limits.push({ ...row, native_group_index: index, group_display_name: g.displayName,
          label: g.displayName + ' · ' + b.displayName, stated_at: at,
          ...(row.remaining_fraction == null ? {} : { used_percent: 100 * (1 - row.remaining_fraction), remaining_percent: 100 * row.remaining_fraction }),
          quota_scope: 'current-local-native-sign-in', execution_account_verified: false });
      }
      groups.push(group);
    }
    check(limits.length <= 128);
    return freeze({ source: SOURCE, frontend: 'agy-cli', quota_scope: 'current-local-native-sign-in',
      historical: true, execution_account_verified: false, description: raw.description ?? '', groups, limits,
      observed_at: at, native_response_sha256: hash(bytes) });
  } catch { return null; }
}
/** Offline parser only: a loadCodeAssist (bootstrap) response → its paidTier AI-credit balances as the app reader
 * projects GetUserStatus userTier.availableCredits (lib/agy_native_information.js projectCredits): [] when the native
 * response states none (no paidTier, no availableCredits, or a row without creditAmount, which proto3 JSON omits for
 * zero and is therefore unknown, never zero); an explicit 0 is a legitimate zero; null when malformed. Only paidTier
 * is read, the tier the CLI itself reads its credits from. */
function parseAgyCliBootstrapCredits(bytes) {
  try {
    check(Buffer.isBuffer(bytes) && bytes.length <= MAX_BYTES);
    const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    check(object(raw) && !foreign(raw));
    if (!own(raw, 'paidTier')) return [];
    check(object(raw.paidTier));
    const credits = require('./agy_native_information').projectCredits({ userTier: raw.paidTier });
    return Array.isArray(credits) ? freeze(credits) : null;
  } catch { return null; }
}
/** The served AI-credit balance of the CLI's current local sign-in, in the shape the app/IDE serve theirs
 * (lib/agy_native_information.js projectAgyNativeSignInCredits; validated by public/financial_usage.js): native
 * credit units, the reading's own acquisition clock, an expiry at that reading's serving limit (MAX_AGE_MS, as its
 * quota), the reading's credential-owner digest as the account binding (the CLI states no account e-mail), execution
 * account unverified. Balance only: the source states no allowance, consumption or period, so none is served.
 * Returns null when the response states no balance. */
function projectAgyCliSignInCredits(facts) {
  if (!object(facts) || facts.source !== SOURCE || facts.frontend !== 'agy-cli'
    || facts.quota_scope !== 'current-local-native-sign-in'
    || facts.historical !== true || facts.execution_account_verified !== false
    || ['host', 'remote_host', 'execution_route'].some(k => own(facts, k)) || !Array.isArray(facts.credits)
    || !facts.credits.length || facts.credits.length > 16 || !/^[a-f0-9]{64}$/.test(facts.credential_owner_sha256 || '')
    || !/^[a-f0-9]{64}$/.test(facts.source_epoch || '')) return null;
  const at = nativeTime(facts.observed_at);
  if (at == null) return null;
  const types = require('./agy_native_information').CREDIT_TYPES, amounts = [], seen = new Set();
  const amount = v => (Number.isSafeInteger(v) && v >= 0 ? v : null);
  for (const row of facts.credits) {
    const label = object(row) && Object.hasOwn(types, row.credit_type) ? types[row.credit_type] : null, balance = amount(row?.balance);
    const minimum = object(row) && own(row, 'minimum_for_usage') ? amount(row.minimum_for_usage) : undefined;
    if (!label || seen.has(row.credit_type) || balance == null || minimum === null) return null;
    seen.add(row.credit_type);
    amounts.push({ kind: 'balance', native_kind: 'ai-credits', credit_type: row.credit_type, label, native_field: CREDIT_FIELD,
      value: balance, unit: 'credits', ...(minimum === undefined ? {} : { minimum_for_usage: minimum }) });
  }
  return { version: 1, source: SOURCE, frontend: 'agy-cli', quota_scope: facts.quota_scope,
    execution_account_verified: false,
    observed_at: new Date(at).toISOString(), expires_at: new Date(at + MAX_AGE_MS).toISOString(), account_id_sha256: facts.credential_owner_sha256,
    generation_sha256: hash(JSON.stringify(['agy-cli', facts.source_epoch, facts.bootstrap_response_sha256 || null, at, amounts])), amounts };
}
/** First-party go-keyring wrapper, followed by native StoredToken JSON. No logging. */
function decodeNativeKeyringValue(encoded) {
  check(typeof encoded === 'string' && Buffer.byteLength(encoded) <= 262144);
  let s = encoded.trim(), bytes;
  if (s.startsWith('go-keyring-encoded:')) {
    s = s.slice(19); check(/^(?:[a-f0-9]{2})*$/i.test(s)); bytes = Buffer.from(s, 'hex');
  } else if (s.startsWith('go-keyring-base64:')) {
    s = s.slice(18).replace(/[\r\n]/g, '');
    check(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(s)); bytes = Buffer.from(s, 'base64');
  } else bytes = Buffer.from(s);
  check(bytes.length <= 65536); return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}
function signInRecord(encoded) {
  const x = JSON.parse(decodeNativeKeyringValue(encoded));
  check(object(x) && !sourceAliases(x) && !own(x, 'api_key'));
  const fields = ['token', 'auth_method', 'id_token', ...COMPOSITE_RECORD_FIELDS];
  const bare = !fields.some(k => own(x, k));
  const record = bare ? { token: x } : x;
  for (const key of COMPOSITE_RECORD_FIELDS) check(record[key] == null || text(record[key], 65536));
  check(record.auth_method == null || record.auth_method === '' || record.auth_method === 'consumer');
  check(!record.wif_provider && !record.saved_wif_provider && !record.region);
  check(record.project_id == null || text(record.project_id, 512));
  check(record.id_token == null || text(record.id_token, 65536));
  return record;
}
function storedToken(record, encoded, now) {
  const t = record.token;
  check(object(t) && text(t.access_token, 65536) && t.access_token.length >= 16
    && (t.token_type == null || t.token_type === '' || t.token_type === 'Bearer'));
  const expiry = nativeTime(t.expiry);
  check(expiry != null && expiry > now + REQUEST_MS + 10000);
  check(t.refresh_token == null || text(t.refresh_token, 65536));
  // A digest binds the selected credential without claiming a user ID.
  const owner = hash(JSON.stringify(['gemini', 'antigravity', record.auth_method || 'consumer', record.id_token || null, record.project_id || null, t.access_token]));
  return { token: t.access_token, expiry, owner, project: record.project_id || '', encoded_digest: hash(encoded),
    sensitive: [t.access_token, t.refresh_token, record.id_token, record.id_token_email].filter(x => typeof x === 'string' && x.length >= 8) };
}
/** Two populated stores must agree on a token or a stated account email. */
function sameSignIn(primary, secondary) {
  const email = r => r.id_token_email?.trim().toLowerCase() || null;
  return primary.token.access_token === secondary.token.access_token
    || email(primary) != null && email(primary) === email(secondary);
}
// Check the file before opening to avoid following symlinks or blocking on a special file.
function regularOwnedFile(file) {
  const s = fs.lstatSync(file, { bigint: true }); check(s.isFile() && !s.isSymbolicLink() && s.uid === BigInt(process.getuid()));
}
function fileWitness(file) {
  try { return JSON.stringify([statShape(fs.lstatSync(file, { bigint: true })), lineage(file)]); }
  catch (e) { check(e.code === 'ENOENT'); return JSON.stringify(['absent', lineage(file)]); }
}
function statShape(s) { return ['dev', 'ino', 'uid', 'gid', 'mode', 'size', 'mtimeNs', 'ctimeNs'].map(k => String(s[k])); }
function lineage(file) {
  const rows = []; let current = '/';
  for (const part of path.resolve(file).split('/').filter(Boolean)) {
    current = path.join(current, part); let s;
    try { s = fs.lstatSync(current, { bigint: true }); } catch (e) { check(e.code === 'ENOENT'); rows.push([current, 'absent']); break; }
    check(!s.isSymbolicLink()); rows.push([current, ...['dev', 'ino', 'uid', 'gid', 'mode'].map(k => String(s[k]))]);
  }
  return rows;
}
function fileSnapshot(file, cap, privateFile = false) {
  const ancestors = lineage(file), fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const a = fs.fstatSync(fd, { bigint: true }); check(a.isFile() && a.uid === BigInt(process.getuid()) && a.size <= BigInt(cap));
    if (privateFile) check((a.mode & 0o077n) === 0n);
    const bytes = fs.readFileSync(fd), b = fs.fstatSync(fd, { bigint: true }), c = fs.lstatSync(file, { bigint: true });
    check(JSON.stringify(statShape(a)) === JSON.stringify(statShape(b)) && JSON.stringify(statShape(b)) === JSON.stringify(statShape(c))
      && JSON.stringify(ancestors) === JSON.stringify(lineage(file)));
    return { bytes, proof: [file, statShape(c), ancestors, hash(bytes)] };
  } finally { fs.closeSync(fd); }
}
function environment(env) {
  check(!['SSH_TTY', 'SSH_CLIENT', 'SSH_CONNECTION', 'WSL_DISTRO_NAME', 'WSL_INTEROP', 'AGY_ADC_AUTH', 'GOOGLE_API_KEY', 'GEMINI_API_KEY',
    'CODEIUM_API_KEY', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy',
    'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY', ...DATA_ROOT_OVERRIDES].some(k => env[k]));
  // Unsupported native route/user-agent/auth overrides cannot silently inherit this pin.
  check(!Object.keys(env).some(k => /(?:CODEIUM|AGY|ANTIGRAVITY|CLOUDCODE).*(?:ENDPOINT|BASE_URL|USER_AGENT|AUTH|TOKEN|PROJECT)/i.test(k) && env[k]));
  return hash(JSON.stringify([env.HOME, ...['SSH_TTY', 'SSH_CLIENT', 'SSH_CONNECTION'].map(k => env[k] || null)]));
}
function executeSecurity(args) {
  try { return cp.execFileSync('/usr/bin/security', args, { encoding: 'utf8', timeout: 2000, maxBuffer: 262144, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch { return null; } // Never expose subprocess stdout/stderr containing a secret.
}
function fixtureScope(options, home) {
  if (home === os.homedir() && !options.security) return false;
  const root = process.env.TEST_PROVIDER_ROOT;
  check(process.env.ORCHESTRA_TEST_MODE === '1' && root && path.isAbsolute(root) && path.resolve(root) === root
    && home.startsWith(root + path.sep) && fs.realpathSync(root) === root && options.security);
  return true;
}
function installedProfile(binary, key, fixtureProbe) {
  if (binaryProfiles.has(key)) return binaryProfiles.get(key);
  let arch, version;
  if (fixtureProbe) ({ arch, version } = fixtureProbe(binary));
  else {
    arch = nativeCliArch(binary);
    if (arch) version = nativeCliVersion(binary, AGY_CLI_LAUNCH_ENV);
  }
  check(['amd64', 'arm64'].includes(arch) && typeof version === 'string' && /^\d[0-9A-Za-z.+-]{0,79}$/.test(version));
  const profile = { version, userAgent: `antigravity/cli/${version} (os_type=darwin; arch=${arch}; auth_method=consumer)` };
  binaryProfiles.set(key, profile);
  while (binaryProfiles.size > 8) binaryProfiles.delete(binaryProfiles.keys().next().value);
  return profile;
}
/** Default native read only. Test sources must be physically under TEST_PROVIDER_ROOT. */
function acquireAgyCliNativeSource(options = {}, onFailure = () => {}) {
  let failure = 'local_source';
  try {
    const home = options.homeDir || os.homedir(), now = options.nowMs ?? Date.now(), test = fixtureScope(options, home);
    check(path.resolve(home) === home && (test || process.platform === 'darwin'));
    const env = options.env || process.env, envKey = environment(env); check(test || env.HOME === os.homedir());
    check(!fs.existsSync('/.dockerenv') && !fs.existsSync('/run/.containerenv'));
    const root = path.join(home, '.gemini', 'antigravity-cli'), binary = path.join(home, '.local', 'bin', 'agy');
    const settings = fileSnapshot(root + '/settings.json', 262144), config = JSON.parse(settings.bytes); check(object(config));
    check(!['api_key', 'auth_method', 'endpoint', 'base_url', 'user_agent', 'quota_project', 'project_id', 'account_id', 'source', 'host', 'remote_host'].some(k => own(config, k)));
    const bstat = fs.lstatSync(binary, { bigint: true });
    check(bstat.isFile() && !bstat.isSymbolicLink() && bstat.uid === BigInt(process.getuid()) && (bstat.mode & 0o100n) !== 0n);
    const binaryPath = lineage(binary), binaryKey = JSON.stringify([binary, statShape(bstat), binaryPath]);
    const profile = installedProfile(binary, binaryKey, test && options.probeBinary);
    failure = 'sign_in';
    const sentinel = root + '/cache/antigravity-keyring-unavailable', secondary = root + '/antigravity-oauth-token';
    const sentinelPath = lineage(sentinel); let recent = false, sentinelStat = null;
    try { const s = fs.lstatSync(sentinel, { bigint: true }); check(s.isFile() && !s.isSymbolicLink() && s.uid === BigInt(process.getuid()));
      sentinelStat = statShape(s); recent = now - Number(s.mtimeNs / 1000000n) < 3600000; }
    catch (e) { check(e.code === 'ENOENT'); }
    const security = options.security || executeSecurity;
    const metadata = () => security(['find-generic-password', '-s', 'gemini', '-a', 'antigravity']);
    let selected = recent ? 'cli-file' : 'keychain', native, meta = null, file = null, keychainPath = null, keychainLineage = null;
    let tokenlessPrimary = false, beside = null;
    if (!recent) {
      meta = metadata();
      if (typeof meta === 'string') {
        const encoded = security(['find-generic-password', '-s', 'gemini', '-wa', 'antigravity']);
        const primary = signInRecord(encoded);
        keychainPath = meta.match(/^keychain:\s*"([^"\r\n]+)"/m)?.[1];
        check(keychainPath && path.isAbsolute(keychainPath)); keychainLineage = lineage(keychainPath);
        regularOwnedFile(keychainPath);
        tokenlessPrimary = primary.token == null && COMPOSITE_RECORD_FIELDS.some(k => primary[k]);
        if (tokenlessPrimary) selected = 'cli-file';
        else {
          native = storedToken(primary, encoded, now);
          beside = fileWitness(secondary);
          if (JSON.parse(beside)[0] !== 'absent') {
            const secondaryText = fileSnapshot(secondary, 65536, true).bytes.toString('utf8');
            const secondaryRecord = signInRecord(secondaryText);
            // A populated file must also be a typed consumer sign-in. Its token
            // can have aged while the keychain token remains current.
            storedToken(secondaryRecord, secondaryText, -Infinity);
            check(sameSignIn(primary, secondaryRecord));
          }
        }
      } else selected = 'cli-file';
    }
    if (selected === 'cli-file') {
      file = fileSnapshot(secondary, 65536, true);
      const encoded = file.bytes.toString('utf8');
      native = storedToken(signInRecord(encoded), encoded, now);
    }
    const epoch = hash(JSON.stringify([settings.proof, binaryKey, profile.version, sentinelPath, sentinelStat, selected,
      meta == null ? null : hash(meta), keychainLineage, file?.proof ?? null, envKey, native.owner, native.encoded_digest, tokenlessPrimary, beside]));
    const valid = context => {
      try {
        if (Date.now() >= native.expiry || environment(env) !== envKey || JSON.stringify(lineage(binary)) !== JSON.stringify(binaryPath)
          || JSON.stringify(statShape(fs.lstatSync(binary, { bigint: true }))) !== JSON.stringify(statShape(bstat))
          || JSON.stringify(fileSnapshot(root + '/settings.json', 262144).proof) !== JSON.stringify(settings.proof)
          || JSON.stringify(lineage(sentinel)) !== JSON.stringify(sentinelPath)) return false;
        if (sentinelStat) { const s = fs.lstatSync(sentinel, { bigint: true });
          if (JSON.stringify(statShape(s)) !== JSON.stringify(sentinelStat) || (Date.now() - Number(s.mtimeNs / 1000000n) < 3600000) !== recent) return false; }
        if (selected === 'keychain') {
          let same;
          if (context?.has(epoch)) same = context.get(epoch);
          else { same = typeof meta === 'string' && metadata() === meta; context?.set(epoch, same); }
          return same && JSON.stringify(lineage(keychainPath)) === JSON.stringify(keychainLineage)
            && (beside == null || fileWitness(secondary) === beside);
        }
        // The secret was read once at acquisition. Rotation, replacement,
        // permission or ancestor changes invalidate its physical lease without
        // rereading credential bytes on every serving guard.
        const currentFile = [secondary, statShape(fs.lstatSync(secondary, { bigint: true })), lineage(secondary)];
        if (JSON.stringify(currentFile) !== JSON.stringify(file.proof.slice(0, 3))) return false;
        // A newly available primary supersedes file fallback. A synchronous
        // serving batch needs one negative-primary metadata lookup, not one
        // process per repeated source check/watch.
        if (recent) return true;
        // A tokenless primary must still be the same item that delegated to the file.
        if (tokenlessPrimary) {
          const sameKey = epoch + ':tokenless-primary-same';
          if (context?.has(sameKey)) return context.get(sameKey);
          const same = metadata() === meta && JSON.stringify(lineage(keychainPath)) === JSON.stringify(keychainLineage);
          context?.set(sameKey, same); return same;
        }
        const primaryKey = epoch + ':fallback-primary-absent';
        if (context?.has(primaryKey)) return context.get(primaryKey);
        const absent = metadata() == null; context?.set(primaryKey, absent); return absent;
      } catch { return false; }
    };
    check(valid());
    const lease = freeze({ source_epoch: epoch, credential_owner_sha256: native.owner, credential_expires_at_ms: native.expiry,
      credential_source: selected, native_version: profile.version, frontend: 'agy-cli', source: 'local', auth_method: 'consumer', endpoint: ENDPOINT });
    leases.set(lease, { ...native, current: valid, userAgent: profile.userAgent }); return lease;
  } catch { onFailure(failure); return null; }
}
function currentLease(l, now = Date.now(), context) { const held = leases.get(l); return !!held && l.credential_expires_at_ms > now && held.current(context); }
function postNative(lease, method, body, signal, deadline) {
  return new Promise((resolve, reject) => {
    const held = leases.get(lease); if (!held || !currentLease(lease)) return reject(Error('Native quota unavailable'));
    let req, res, timer, done = false, size = 0; const chunks = [], payload = Buffer.from(JSON.stringify(body));
    const finish = (error, bytes) => { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); res?.destroy(); req?.destroy(); error ? reject(error) : resolve(bytes); };
    const abort = () => finish(Error('unavailable')); if (signal?.aborted || deadline <= Date.now()) return abort(); signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(abort, deadline - Date.now());
    try {
      req = https.request(ENDPOINT + method, { method: 'POST', agent: false, rejectUnauthorized: true,
        headers: { Authorization: 'Bearer ' + held.token, 'Content-Type': 'application/json', 'Content-Length': payload.length, 'User-Agent': held.userAgent } }, response => {
        res = response; if (res.statusCode !== 200) return finish(Error([401, 403].includes(res.statusCode) ? 'sign_in' : 'unavailable'));
        res.on('data', b => { size += b.length; if (size > MAX_BYTES) return finish(Error('unrecognized_response')); chunks.push(b); });
        res.once('error', abort); res.once('aborted', abort);
        res.once('end', () => { const bytes = Buffer.concat(chunks); if (held.sensitive.some(s => bytes.includes(Buffer.from(s)))) return finish(Error('unrecognized_response')); finish(false, bytes); });
      });
      req.once('error', abort); req.end(payload);
    } catch { abort(); }
  });
}
async function requestNative(lease, signal) {
  const held = leases.get(lease), deadline = Date.now() + REQUEST_MS; check(held && currentLease(lease));
  const boot = await postNative(lease, 'loadCodeAssist', { metadata: { ideType: 'ANTIGRAVITY' }, ...(held.project ? { cloudaicompanionProject: held.project } : {}) }, signal, deadline);
  check(agyCliAccountLimitsOptin().enabled && currentLease(lease) && !signal?.aborted);
  let b;
  try {
    b = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(boot));
    check(object(b) && !foreign(b) && (!own(b, 'cloudaicompanionProject') || text(b.cloudaicompanionProject, 512)));
  } catch { throw Error('unrecognized_response'); }
  const project = held.project || b.cloudaicompanionProject || '';
  const bytes = await postNative(lease, 'retrieveUserQuotaSummary', project ? { project } : {}, signal, deadline);
  // The bootstrap bytes go to the reader's own credit projection only (parseAgyCliBootstrapCredits); never retained.
  return { bytes, observed_at_ms: Date.now(), bootstrap_response_sha256: hash(boot), bootstrap: boot };
}
function watchKey(w) {
  if (!object(w) || platformIdForWatch(w) !== 'agy-cli' || w.kind !== 'ide_agent'
    || (own(w, 'source') && w.source !== 'local') || ['host', 'hostname', 'remote_host'].some(k => own(w, k) && w[k] != null && w[k] !== '')
    || (own(w, 'frontend') && w.frontend !== 'agy-cli') || w.execution_mode === 'cloud'
    || ['subagent_id', 'agentId', 'agent_id', 'parent_session_id', 'parent_id', 'is_child', 'api_key'].some(k => own(w, k) && w[k] != null && w[k] !== false)
    || ['auth_method', 'native_auth_method'].some(k => own(w, k) && w[k] !== 'consumer')) return '';
  return JSON.stringify([bindingKeyForWatch(w), w.linked_at || '', w.session_id || w.conversation_id || '']);
}
/** Per-app owner. Native acquisition is lazy; no process/global adapter registration. */
function createAgyCliNativeAccountLimitsReader(options = {}) {
  const now = options.now || Date.now;
  let sourceLease = null, sourceLast = -Infinity, guardContext = null, sourceFailure = 'sign_in';
  const source = options.getLease || (() => {
    if (sourceLease && currentLease(sourceLease, now(), guardContext)) return sourceLease;
    sourceLease = null;
    if (now() - sourceLast < MIN_INTERVAL_MS) return null;
    sourceLast = now(); sourceLease = acquireAgyCliNativeSource({ ...options, nowMs: now() }, reason => { sourceFailure = reason; }); return sourceLease;
  });
  const request = options.request || requestNative;
  let closed = false, cache = null, pending = null, last = -Infinity, generation = 0, failure = 'checking', sourceIdentity = null;
  const projections = new Map();
  const enabled = () => !closed && options.enabled !== false && agyCliAccountLimitsOptin().enabled
    && !(process.env.ORCHESTRA_TEST_MODE === '1' && !options.getLease && !options.security && options.allowNativeTestScope !== true);
  const invalidate = () => { cache = null; failure = 'checking'; projections.clear(); generation++; pending?.controller.abort(); };
  const leaseNow = () => { try { const l = enabled() ? source() : null; return currentLease(l, now(), guardContext) ? l : null; } catch { return null; } };
  function authority(w) {
    if (!enabled()) { invalidate(); return null; }
    const key = watchKey(w); if (!key) return null;
    const l = leaseNow();
    const identity = l?.source_epoch ?? null;
    if (!l || sourceIdentity !== identity) invalidate();
    sourceIdentity = identity;
    if (!l) failure = sourceFailure;
    return l;
  }
  function isCurrent(facts, w) {
    const held = enrolled.get(facts), l = authority(w), at = facts && nativeTime(facts.observed_at);
    return !!held && held.owner === owner && projections.get(held.key) === facts && cache?.facts.source_epoch === facts.source_epoch
      && l?.source_epoch === held.lease.source_epoch && watchKey(w) === held.key && at != null && now() >= at
      && now() - at <= MAX_AGE_MS && currentLease(held.lease, now(), guardContext);
  }
  function projection(w) {
    const key = watchKey(w), at = cache && nativeTime(cache.facts.observed_at);
    if (!key || !cache || at == null || now() < at || now() - at > MAX_AGE_MS) return null;
    let facts = projections.get(key);
    if (!facts || facts.source_epoch !== cache.facts.source_epoch || facts.native_response_sha256 !== cache.facts.native_response_sha256) {
      facts = freeze({ ...cache.facts, observer_watch_binding_sha256: hash(key) });
      enrolled.set(facts, { owner, lease: cache.lease, key, current: isCurrent }); projections.set(key, facts);
      while (projections.size > 100) projections.delete(projections.keys().next().value);
    }
    return facts;
  }
  function projectPending(row, w, key) {
    if (row.targets.has(key)) { row.targets.get(key).watches.add(w); return row.targets.get(key).promise; }
    const target = { watches: new Set([w]), promise: null };
    target.promise = row.promise.then(() => {
      if (!enabled() || ![...target.watches].some(x => watchKey(x) === key)) return null;
      const l = authority(w); return l && projection(w);
    });
    row.targets.set(key, target); return target.promise;
  }
  function refresh(w) {
    const key = watchKey(w), l = authority(w); if (!key || !l) return Promise.resolve(null);
    if (pending) return projectPending(pending, w, key);
    if (now() - last < MIN_INTERVAL_MS) return Promise.resolve(null);
    const controller = new AbortController(), captured = generation, started = now(); last = started;
    const row = { controller, promise: null, targets: new Map() }; pending = row;
    row.promise = Promise.resolve().then(() => {
      if (!enabled() || captured !== generation || ![...row.targets.values()].some(t => [...t.watches].some(x => watchKey(x)))
        || !currentLease(l, now())) return null;
      return request(l, controller.signal);
    }).then(reply => {
      const after = leaseNow();
      if (!reply || !enabled() || captured !== generation || !after || after.source_epoch !== l.source_epoch
        || now() < started || now() - started > REQUEST_MS || controller.signal.aborted) { if (captured === generation) { cache = null; failure = 'unavailable'; } return null; }
      const bytes = Buffer.isBuffer(reply) ? reply : reply.bytes, at = Buffer.isBuffer(reply) ? now() : reply.observed_at_ms;
      if (!Number.isFinite(at) || at < started || at > now()) { cache = null; failure = 'unavailable'; return null; }
      const parsed = parseAgyCliQuotaSummary(bytes, { observedAtMs: at, nowMs: now() });
      if (!parsed) { cache = null; failure = 'unrecognized_response'; return null; }
      // The same read's bootstrap (loadCodeAssist) response states the AI-credit balance. A malformed or unbound
      // balance withholds the balance only, never the separately validated quota (as the app reader).
      const boot = !Buffer.isBuffer(reply) && Buffer.isBuffer(reply.bootstrap) ? reply.bootstrap : null;
      const credits = boot && (!reply.bootstrap_response_sha256 || reply.bootstrap_response_sha256 === hash(boot))
        ? parseAgyCliBootstrapCredits(boot) : null;
      const facts = freeze({ ...parsed, source_epoch: l.source_epoch, credential_owner_sha256: l.credential_owner_sha256,
        native_version: l.native_version, credential_source: l.credential_source,
        ...(reply.bootstrap_response_sha256 ? { bootstrap_response_sha256: reply.bootstrap_response_sha256 } : {}),
        ...(credits?.length ? { credits } : {}) });
      // Immutable validated values are enrolled only after all source/owner checks.
      projections.clear();
      cache = { facts, lease: l };
      failure = credits === null && boot ? 'unrecognized_credits' : !credits?.length ? 'credits_unstated' : null;
      return facts;
    }).catch(error => {
      if (generation === captured) {
        cache = null;
        failure = ['sign_in', 'unrecognized_response'].includes(error?.message) ? error.message : 'unavailable';
      }
      return null;
    }).finally(() => { if (pending === row) pending = null; });
    return projectPending(row, w, key);
  }
  function withGuardContext(fn) {
    if (guardContext) return fn();
    guardContext = new Map();
    try { const value = fn(); check(!value || typeof value.then !== 'function'); return value; }
    finally { guardContext = null; }
  }
  const owner = {
    read(w) {
      return withGuardContext(() => { const l = authority(w); if (!l) return null;
      if (now() - last >= MIN_INTERVAL_MS) void refresh(w); const facts = projection(w); return facts && isCurrent(facts, w) ? facts : null; }); },
    refresh: w => refresh(w),
    get: w => refresh(w),
    isCurrent: (facts, w) => isCurrent(facts, w), withGuardContext,
    switchedOff: w => !closed && !!watchKey(w) && !agyCliAccountLimitsOptin().enabled,
    syncConsent() {
      if (agyCliAccountLimitsOptin().enabled) return;
      sourceLease = null;
      sourceLast = -Infinity;
      invalidate();
    },
    unavailable(w, facts, quotaServed) {
      if (!enabled() || !watchKey(w)) return null;
      if (facts) return [...(quotaServed ? [] : ['quota_unstated']), ...(failure ? [failure] : [])];
      return [failure && failure !== 'checking' ? failure : pending ? 'checking' : 'unavailable'];
    },
    metadataEnabled: () => enabled(),
    close() { if (!closed) { closed = true; invalidate(); } },
  };
  return owner;
}
function isAgyCliAccountLimitsCurrent(facts, w) { const held = enrolled.get(facts); return !!held && held.current(facts, w); }
// Capture applicability is unknown without the current opaque native acquisition.
// A copied DTO or a declared version cannot supply this independent native fact.
function agyCliQualifiedConsumerSignInCondition(facts, watch) {
  const held = enrolled.get(facts);
  if (!held || !held.current(facts,watch)) return null;
  return held.lease.auth_method === 'consumer' && held.lease.source === 'local' ? true : null;
}
module.exports = { SOURCE, DATA_ROOT_OVERRIDES, COMPOSITE_RECORD_FIELDS, ENDPOINT, MIN_INTERVAL_MS, MAX_AGE_MS, REQUEST_MS, MAX_BYTES,
  CREDIT_FIELD, parseAgyCliQuotaSummary, parseAgyCliBootstrapCredits, projectAgyCliSignInCredits,
  decodeNativeKeyringValue, acquireAgyCliNativeSource, createAgyCliNativeAccountLimitsReader,
  isAgyCliAccountLimitsCurrent, agyCliQualifiedConsumerSignInCondition, watchKey };
