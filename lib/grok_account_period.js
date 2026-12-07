'use strict';

// Read the local personal OIDC sign-in only after consent. Its fields and
// scopes establish eligibility. The installed CLI identifies the request,
// and the billing response supplies the period and any stated credit usage.
// This path never writes the credential store or refreshes a grant.
//
// Grok 2.0.9's `grok login` signs in with a Cursor account (Megalist O46): it adds a `cursor::session` entry, a Cursor
// session token, and no longer renews the x.ai entry. Grok then reads its plan usage with that session from Cursor's
// dashboard service: its agent-host daemon's account-usage reader calls GetCurrentPeriodUsage, GetPlanInfo and
// GetHardLimit (and GetMe when the usage answer has no plan usage) as Connect unary calls (HTTP/1.1 POST, binary
// protobuf, an empty request message), and `grok about` reads GetPlanInfo the same way. Only when every x.ai entry in
// auth.json is missing or expired, and with its own box ticked as well as the Grok box, this reader makes two of those
// reads, GetCurrentPeriodUsage and GetPlanInfo, with that session. The x.ai path is unchanged.
const fs = require('fs'), path = require('path'), os = require('os');
const crypto = require('crypto'), https = require('https'), cp = require('child_process');
const { grokAccountPeriodOptin, grokCursorAccountPeriodOptin } = require('./vendor_request_optins');
const { nativeCliArch, nativeCliVersion } = require('./native_account_cli_version');
const SOURCE = 'grok-native-billing-period';
// The x.ai sign-in as Grok saves it in auth.json: under `https://auth.x.ai::<OAuth client id>`, or under an older key.
// No client id is fixed here (one install's sign-in named one, but that every account and install gets the same one is
// not shown): the entry's key, its oidc_client_id and its token's audience must name one client (selectXaiGrant), and a
// config.toml that names a client names the entry Grok uses (configuredScope).
const ISSUER = 'https://auth.x.ai', XAI_PREFIX = ISSUER + '::', XAI_LEGACY = 'https://accounts.x.ai/sign-in';
const ENDPOINT = 'https://cli-chat-proxy.grok.com/v1', URL = ENDPOINT + '/billing?format=credits';
// The Cursor session as Grok 2.0.9 stores it: entry key, the entry's oidc_issuer (also the token's audience) and the
// token's issuer and type.
const CURSOR_SCOPE = 'cursor::session', CURSOR_SITE = 'https://cursor.com', CURSOR_ISSUER = 'https://authentication.cursor.sh';
const CURSOR_ENDPOINT = 'https://api2.cursor.sh', CURSOR_RPC = CURSOR_ENDPOINT + '/aiserver.v1.DashboardService/';
// The client headers Grok 2.0.9's own Cursor calls send (its sign-in crate: x-cursor-client-type and -version).
// Known limit: the version is 2.0.9's own fixed value, not read from the installed Grok. A later Grok build may send
// another one, and Cursor may then stop answering this one; the card would then say the billing period could not be
// loaded (or that the sign-in needs updating, if Cursor answers 401 or 403). Recheck this value whenever the grok-cli
// build moves.
const CURSOR_CLIENT = Object.freeze({ type: 'cli', version: 'cli-2026.08.11' });
// Saved API keys Grok ranks above the session ("saved Cursor API key: can't remove it, so it still outranks this
// login"), and variables with which Grok uses another Cursor credential or backend than the stored session.
// Known limit: the variables are looked up in Orchestra's own environment only. The installed app, opened from the
// Finder or the Dock, does not see a CURSOR_API_KEY exported in a shell profile, so a Grok started from that shell can
// use the key while this reader reads the session. The x.ai route's variable check (environment(), below) has the same
// blind spot.
const CURSOR_SAVED_KEYS = Object.freeze(['cursor::api_key', 'cursor::xai_api_key']);
const CURSOR_ENV = Object.freeze(['CURSOR_API_KEY', 'CURSOR_AUTH_TOKEN', 'CURSOR_ACCESS_TOKEN', 'CURSOR_API_ENDPOINT', 'CURSOR_BACKEND_URL',
  'CURSOR_API_BASE_URL', 'CURSOR_API_URL']);
const ROUTES = new Set([ENDPOINT, CURSOR_ENDPOINT]);
const DAY_MS = 86400000;
const MIN_INTERVAL_MS = 60000, MAX_AGE_MS = 300000, REQUEST_MS = 15000, MAX_BYTES = 4 * 1024 * 1024;
const HEX = /^[a-f0-9]{64}$/, object = x => !!x && typeof x === 'object' && !Array.isArray(x);
const own = (x, k) => Object.prototype.hasOwnProperty.call(x, k);
const hash = x => crypto.createHash('sha256').update(x).digest('hex');
const secrets = new WeakMap(), parsedConfigs = new Map(), clientVersions = new Map();
let pythonRuntime = null;
function check(value) { if (!value) throw Error('Unqualified Grok account source'); }
const readGrokVersion = file => nativeCliVersion(file, { GROK_DISABLE_AUTOUPDATER: '1' });

function installedNativeBinary(root, readVersion = readGrokVersion) {
  function owned(file, type) {
    const stat = fs.lstatSync(file, { bigint: true });
    check(stat[type]() && stat.uid === BigInt(process.getuid()));
    return stat;
  }
  const parent = path.dirname(root), downloads = path.join(root, 'downloads'), binDir = path.join(root, 'bin');
  check(fs.realpathSync(parent) === parent);
  const dirs = [root, downloads, binDir].map(file => shape(owned(file, 'isDirectory')));
  const alias = path.join(binDir, 'grok'), link = owned(alias, 'isSymbolicLink');
  let target = path.resolve(binDir, fs.readlinkSync(alias));
  const links = [shape(link)];
  // The unified install uses a second owned symlink in the same bin directory.
  if (target === path.join(binDir, 'agent-host')) {
    links.push(shape(owned(target, 'isSymbolicLink')));
    target = path.resolve(binDir, fs.readlinkSync(target));
  }
  check(/^(?:grok|agent-host)(?:-.+)?-macos-aarch64$/.test(path.basename(target))
    && path.dirname(target) === downloads && fs.realpathSync(alias) === target);
  const stat = owned(target, 'isFile');
  check((stat.mode & 0o100n) !== 0n);
  // Directory clocks change as the CLI writes unrelated state.
  const key = hash(JSON.stringify([target, dirs.map(d => d.slice(0, 5)), links, shape(stat)]));
  let version = readVersion === readGrokVersion ? clientVersions.get(key) : null;
  if (!version) {
    check(nativeCliArch(target) === 'arm64');
    version = readVersion(target);
    check(version);
    if (readVersion === readGrokVersion) {
      clientVersions.set(key, version);
      while (clientVersions.size > 8) clientVersions.delete(clientVersions.keys().next().value);
    }
  }
  return { version, key };
}
/** The fixed request headers; the client version is the resolved CLI's own. */
function billingHeaders(secret) {
  check(typeof secret?.version === 'string' && /^\d[0-9A-Za-z.+-]{0,79}$/.test(secret.version));
  return { Authorization: 'Bearer ' + secret.token, 'X-XAI-Token-Auth': 'xai-grok-cli', 'x-userid': secret.user,
    'x-grok-client-version': secret.version, 'x-grok-client-mode': 'interactive' };
}
function shape(s) { return ['dev', 'ino', 'uid', 'gid', 'mode', 'size', 'mtimeNs', 'ctimeNs'].map(k => String(s[k])); }
function snapshot(file, cap = 262144, privateFile = false) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const a = fs.fstatSync(fd, { bigint: true });
    check(a.isFile() && a.size <= BigInt(cap) && a.uid === BigInt(process.getuid()));
    if (privateFile) check((a.mode & 0o077n) === 0n);
    const bytes = fs.readFileSync(fd), b = fs.fstatSync(fd, { bigint: true }), c = fs.lstatSync(file, { bigint: true });
    check(c.isFile() && !c.isSymbolicLink() && JSON.stringify(shape(a)) === JSON.stringify(shape(b)) && JSON.stringify(shape(b)) === JSON.stringify(shape(c)));
    return { bytes, proof: { path: file, sha256: hash(bytes), stat: shape(c) } };
  } finally { fs.closeSync(fd); }
}
function absent(file) {
  const lineage = []; let current = '/';
  for (const part of path.resolve(file).split('/').filter(Boolean)) {
    current = path.join(current, part);
    let st; try { st = fs.lstatSync(current, { bigint: true }); } catch (e) {
      check(e.code === 'ENOENT'); return { path: file, missing: current, lineage };
    }
    // Directory clocks can change from normal auth/log/cache activity; directory
    // identity, ownership, mode and symlink target still bind an absent layer.
    lineage.push([current, ...['dev', 'ino', 'uid', 'gid', 'mode'].map(k => String(st[k])), st.isSymbolicLink() ? fs.readlinkSync(current) : null]);
  }
  throw Error('Native Grok policy layer present');
}
const PYTHON = `import sys,json,ctypes,tomllib
try:
 raw=sys.stdin.buffer.read(); cfg=tomllib.loads(raw.decode('utf-8')) if raw else None
 c=ctypes.CDLL('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
 c.CFStringCreateWithCString.argtypes=[ctypes.c_void_p,ctypes.c_char_p,ctypes.c_uint32];c.CFStringCreateWithCString.restype=ctypes.c_void_p
 c.CFPreferencesAppValueIsForced.argtypes=[ctypes.c_void_p,ctypes.c_void_p];c.CFPreferencesAppValueIsForced.restype=ctypes.c_ubyte
 c.CFRelease.argtypes=[ctypes.c_void_p];c.CFRelease.restype=None
 k=c.CFStringCreateWithCString(None,b'requirements_toml_base64',0x08000100);a=c.CFStringCreateWithCString(None,b'ai.x.grok',0x08000100)
 if not k or not a: raise ValueError()
 try: forced=c.CFPreferencesAppValueIsForced(k,a)
 finally: c.CFRelease(k);c.CFRelease(a)
 if forced not in (0,1): raise ValueError()
 print(json.dumps({'config':cfg,'forced':bool(forced)}))
except Exception: sys.exit(2)
`;
function interpreterSignature(file) {
  const s = fs.lstatSync(file, { bigint: true });
  check(s.isFile() && !s.isSymbolicLink() && (s.uid === 0n || s.uid === BigInt(process.getuid())));
  return JSON.stringify([file, shape(s)]);
}
function pythonRuntimeFor(explicit) {
  if (!explicit && pythonRuntime && interpreterSignature(pythonRuntime.path) === pythonRuntime.signature) return pythonRuntime;
  // Finder does not inherit a login shell PATH. These are the normal macOS
  // Python installations; each must positively provide isolated stdlib TOML.
  for (const bin of explicit ? [explicit] : ['python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3']) {
    const probe = cp.spawnSync(bin, ['-I', '-S', '-c', "import sys,tomllib,json;print(json.dumps({'runtime':'grok-stdlib-toml-1','path':sys.executable}))"],
      { encoding: 'utf8', timeout: 1000, maxBuffer: 4096 });
    if (probe.status !== 0 || probe.error) continue;
    try {
      const result = JSON.parse(probe.stdout); check(result.runtime === 'grok-stdlib-toml-1' && typeof result.path === 'string' && path.isAbsolute(result.path));
      const file = fs.realpathSync(result.path), runtime = { path: file, signature: interpreterSignature(file) };
      if (!explicit) pythonRuntime = runtime; return runtime;
    } catch { /* another installed interpreter may supply the required stdlib */ }
  }
  throw Error('Python3.11 standard library unavailable');
}
function environment(env) {
  check(!Object.keys(env).some(k => (k.startsWith('GROK_') && !(k === 'GROK_DISABLE_AUTOUPDATER' && env[k] === '1'))
    || ['XAI_API_KEY', 'XAI_API_BASE_URL', 'NODE_OPTIONS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY',
      'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR'].includes(k)));
  return hash(JSON.stringify([env.HOME, env.GROK_DISABLE_AUTOUPDATER ?? null]));
}
function dynamic(value) {
  if (typeof value === 'string') return value.includes('$');
  if (Array.isArray(value)) return value.some(dynamic);
  return object(value) && Object.entries(value).some(([k, v]) => ['campaigns', 'version_overrides'].includes(k) || dynamic(v));
}
// A client id as a config, an entry or a token states it: text of bounded length without line breaks. One with spaces
// before or after it is refused wherever it appears, never trimmed (whether Grok would trim it is not shown).
const clientId = x => typeof x === 'string' && x.length > 0 && x.length <= 512 && x.trim() === x && !/[\r\n\0]/.test(x);
/**
 * The auth.json key of the x.ai sign-in the config names (`https://auth.x.ai::<client id>`), or null when the config
 * names no client id, so Grok uses its own and the store says which (selectXaiGrant). An [oidc] table replaces Grok's
 * provider, so it names its client; [oauth2] changes Grok's provider field by field.
 */
function configuredScope(cfg) {
  check(object(cfg) && !dynamic(cfg) && !['requirements', 'managed', 'managed_config'].some(k => own(cfg, k)));
  const alias = cfg.auth ?? {}, explicit = cfg.grok_com_config ?? {}; check(object(alias) && object(explicit));
  const a = { ...alias, ...explicit };
  check(Object.keys(a).every(k => ['preferred_method', 'oidc', 'oauth2'].includes(k)));
  check(!a.auth_provider_command && !a.auth_provider_label && !a.force_login_team_uuid && (a.preferred_method == null || a.preferred_method === 'oidc'));
  check((a.oidc == null || object(a.oidc)) && (a.oauth2 == null || object(a.oauth2)));
  const provider = a.oidc ?? { issuer: ISSUER, ...(a.oauth2 ?? {}) };
  check(Object.keys(provider).every(k => ['issuer', 'client_id'].includes(k)));
  check(provider.issuer === ISSUER && (a.oidc == null || own(provider, 'client_id'))
    && (provider.client_id === undefined || clientId(provider.client_id)) && !provider.principal_type && !provider.principal_id);
  const e = cfg.endpoints ?? {}; check(object(e));
  check(Object.keys(e).every(k => k === 'cli_chat_proxy_base_url'));
  check(!['deployment_key', 'alpha_test_key', 'models_base_url', 'models_list_url'].some(k => own(e, k)));
  check(e.cli_chat_proxy_base_url == null || e.cli_chat_proxy_base_url === '' || [ENDPOINT, ENDPOINT + '/'].includes(e.cli_chat_proxy_base_url));
  return provider.client_id === undefined ? null : XAI_PREFIX + provider.client_id;
}
// Every entry of the store is typed before either route reads one.
function checkStore(store) {
  check(object(store));
  for (const a of Object.values(store)) {
    check(object(a) && typeof a.key === 'string' && ['oidc', 'external', 'api_key', 'web_login', 'grok'].includes(a.auth_mode)
      && typeof a.create_time === 'string' && Number.isFinite(Date.parse(a.create_time)) && typeof a.user_id === 'string');
    for (const k of ['email', 'first_name', 'last_name', 'profile_image_asset_id', 'principal_type', 'principal_id', 'team_id', 'team_name', 'team_role',
      'organization_id', 'organization_name', 'organization_role', 'user_blocked_reason', 'refresh_token', 'oidc_issuer', 'oidc_client_id']) check(a[k] == null || typeof a[k] === 'string');
    check(a.expires_at == null || typeof a.expires_at === 'string' && Number.isFinite(Date.parse(a.expires_at)));
    check(a.team_blocked_reasons == null || Array.isArray(a.team_blocked_reasons) && a.team_blocked_reasons.every(x => typeof x === 'string'));
    for (const k of ['can_administer_team', 'has_grok_code_access']) check(a[k] == null || typeof a[k] === 'boolean');
    for (const k of ['zero_data_retention', 'coding_data_retention_opt_out']) check(!own(a, k) || typeof a[k] === 'boolean');
    check(!(a.principal_type === 'Team' && a.team_id != null));
  }
}
/**
 * An x.ai entry states in its own fields or its token that it has expired (the margin selectXaiGrant needs). An entry with
 * no clock at all is not taken as expired.
 */
function xaiExpired(a, now) {
  const limit = now + REQUEST_MS + 15000;
  const stated = typeof a?.expires_at === 'string' ? Date.parse(a.expires_at) : NaN;
  let exp = NaN;
  try { exp = JSON.parse(Buffer.from(a.key.split('.')[1], 'base64url').toString('utf8')).exp * 1000; } catch { /* no token clock: its entry's decides */ }
  return Number.isFinite(stated) && stated <= limit || Number.isFinite(exp) && exp <= limit;
}
/**
 * The keys of the x.ai sign-in entries Grok can be using: the one the config names (`scope`; with no entry under it, the
 * older key), or, when it names none, every `https://auth.x.ai::<client id>` entry that has not expired; with none of
 * those, the older key if it has not expired. An expired entry beside a current one is no reason to refuse the current
 * one (Megalist O50), which must still name one client throughout (selectXaiGrant).
 */
function xaiEntries(store, scope, now) {
  if (scope) return own(store, scope) ? [scope] : own(store, XAI_LEGACY) ? [XAI_LEGACY] : [];
  const current = k => !xaiExpired(store[k], now);
  const keyed = Object.keys(store).filter(k => k.startsWith(XAI_PREFIX) && current(k));
  return keyed.length ? keyed : own(store, XAI_LEGACY) && current(XAI_LEGACY) ? [XAI_LEGACY] : [];
}
/** The keys of every x.ai sign-in entry the store holds, whatever the config names: each `https://auth.x.ai::*` key and the older key. */
const xaiKeys = store => Object.keys(store).filter(k => k.startsWith(XAI_PREFIX) || k === XAI_LEGACY);
// More than one current `https://auth.x.ai::*` entry and no client id in the config (selectXaiGrant): no sign-in needs
// updating, so the refusal has its own reason.
const XAI_AMBIGUOUS = 'xai_sign_in_ambiguous';
function selectGrant(store, scope, now) {
  checkStore(store);
  return selectXaiGrant(store, scope, now);
}
function selectXaiGrant(store, scope, now) {
  // Two current x.ai entries and no client id in the config: which one Grok uses is not stated, so neither is read (reading
  // the other would show another sign-in's billing period).
  const entries = xaiEntries(store, scope, now);
  if (entries.length > 1) throw Object.assign(Error('Unqualified Grok account source'), { failure: XAI_AMBIGUOUS });
  check(entries.length === 1); const selected = entries[0], a = store[selected];
  // The client the key names (for the older key, the config's client, else the entry's own oidc_client_id): the entry's
  // oidc_client_id and its token's audience must name the same one, or the token is not this entry's sign-in.
  const client = selected !== XAI_LEGACY ? selected.slice(XAI_PREFIX.length) : scope ? scope.slice(XAI_PREFIX.length) : a.oidc_client_id;
  check(clientId(client) && a.auth_mode === 'oidc' && a.oidc_issuer === ISSUER && a.oidc_client_id === client && a.principal_type === 'User'
    && typeof a.user_id === 'string' && a.user_id.length > 0 && a.user_id.length <= 512 && !/[\r\n\0]/.test(a.user_id));
  check(a.key.length >= 32 && a.key.length <= 65536 && !/[\r\n\0]/.test(a.key));
  for (const k of ['zero_data_retention', 'coding_data_retention_opt_out']) check(!own(a, k) || typeof a[k] === 'boolean');
  check(typeof a.expires_at === 'string'); const expiry = Date.parse(a.expires_at);
  const parts = a.key.split('.'); check(parts.length === 3); const c = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  check(object(c) && c.iss === ISSUER && c.aud === client && typeof c.sub === 'string' && c.sub.length > 0 && c.sub.length <= 512
    && typeof c.scope === 'string' && c.scope.length <= 4096 && !/[\r\n\0]/.test(c.scope) && c.scope.split(' ').includes('grok-cli:access') && c.scope.split(' ').includes('api:access'));
  check(Number.isFinite(expiry) && Number.isFinite(c.exp) && expiry > now + REQUEST_MS + 15000 && c.exp * 1000 > now + REQUEST_MS + 15000);
  const owner = hash(JSON.stringify([a.user_id, a.principal_type, a.principal_id ?? null, a.team_id ?? null, c.sub, c.iss, c.aud, c.scope, c.scp ?? null, selected]));
  return { auth: a, selected, owner, expiry: Math.min(expiry, c.exp * 1000), privacy: hash(JSON.stringify([a.zero_data_retention ?? null, a.coding_data_retention_opt_out ?? null])) };
}
/**
 * Every x.ai entry the store holds (xaiKeys), whatever the config names, is missing or states in its own fields or token
 * that it has expired (the same margin selectGrant needs). The config names the entry Grok uses only as far as this
 * reader can tell, so while any x.ai entry is current Grok may be using it, and the Cursor session is not sent.
 */
function xaiAbsentOrExpired(store, now) {
  return xaiKeys(store).every(selected => xaiExpired(store[selected], now));
}
/**
 * The Cursor session Grok 2.0.9 saves, decided by the entry's own fields and its token's claims. A credential Grok uses
 * that this reader does not (a saved Cursor API key, or a session scoped to a team) throws with `failure`
 * 'cursor_sign_in_unsupported': Grok itself works then, so its sign-in needs no update.
 */
function cursorGrant(store, now) {
  const unsupported = () => Object.assign(Error('Unqualified Grok account source'), { failure: 'cursor_sign_in_unsupported' });
  // Grok ranks a saved Cursor API key above any session, so with one saved Grok does not use the session at all.
  if (CURSOR_SAVED_KEYS.some(k => own(store, k))) throw unsupported();
  check(own(store, CURSOR_SCOPE));
  const a = store[CURSOR_SCOPE];
  check(a.auth_mode === 'oidc' && a.oidc_issuer === CURSOR_SITE
    && typeof a.user_id === 'string' && a.user_id.length > 0 && a.user_id.length <= 512 && !/[\r\n\0]/.test(a.user_id));
  // Grok can scope its Cursor reads to a team (an x-cursor-team-id header); this reader sends none, so a session that
  // states a team or organization, or a principal other than a personal 'User' one (the x.ai entry's convention), is not
  // read (a new sign-in would state it again).
  if (['team_id', 'organization_id'].some(k => a[k] != null) || (a.principal_type != null && a.principal_type !== 'User')
    || (a.principal_id != null && a.principal_type !== 'User')) throw unsupported();
  check(a.key.length >= 32 && a.key.length <= 65536 && !/[\r\n\0]/.test(a.key));
  check(typeof a.expires_at === 'string'); const expiry = Date.parse(a.expires_at);
  const parts = a.key.split('.'); check(parts.length === 3); const c = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  // The token belongs to this entry: Cursor's issuer and audience, a session token, its subject the entry's user.
  check(object(c) && c.iss === CURSOR_ISSUER && c.aud === CURSOR_SITE && c.type === 'session' && c.sub === a.user_id
    && (c.scope == null || typeof c.scope === 'string' && c.scope.length <= 4096 && !/[\r\n\0]/.test(c.scope)));
  check(Number.isFinite(expiry) && Number.isFinite(c.exp) && expiry > now + REQUEST_MS + 15000 && c.exp * 1000 > now + REQUEST_MS + 15000);
  const owner = hash(JSON.stringify([a.user_id, c.sub, c.iss, c.aud, c.type, c.scope ?? null, CURSOR_SCOPE]));
  return { auth: a, selected: CURSOR_SCOPE, owner, expiry: Math.min(expiry, c.exp * 1000), privacy: hash(JSON.stringify([a.zero_data_retention ?? null, a.coding_data_retention_opt_out ?? null])) };
}
/**
 * Which sign-in a reading uses: { grant, route: 'xai' | 'cursor' }, or a throw whose `failure` names the reason. The
 * x.ai grant whenever it qualifies; the Cursor session only when every x.ai entry is missing or expired (whatever the
 * config names), no saved API key or Cursor credential/backend variable outranks it in Grok, and its own box
 * (`cursorAllowed`) is ticked.
 */
function chooseGrant(store, scope, now, { env = process.env, cursorAllowed = () => grokCursorAccountPeriodOptin().enabled } = {}) {
  const refuse = failure => Object.assign(Error('Unqualified Grok account source'), { failure });
  try { checkStore(store); } catch { throw refuse('sign_in'); }
  let xaiRefusal;
  try { return { grant: selectXaiGrant(store, scope, now), route: 'xai' }; } catch (error) { xaiRefusal = error; }
  // While any x.ai entry has not expired, the Cursor session is not sent and the x.ai refusal stands: a sign-in to
  // update, or, for two x.ai entries with no client named, their own reason.
  if (!xaiAbsentOrExpired(store, now)) throw Object.assign(xaiRefusal, { failure: xaiRefusal.failure === XAI_AMBIGUOUS ? XAI_AMBIGUOUS : 'sign_in' });
  let grant;
  try { grant = cursorGrant(store, now); } catch (error) { throw refuse(error?.failure === 'cursor_sign_in_unsupported' ? error.failure : 'sign_in'); }
  if (CURSOR_ENV.some(k => typeof env[k] === 'string' && env[k] !== '')) throw refuse('local_source');
  if (!cursorAllowed()) throw refuse('cursor_sign_in_off');
  return { grant, route: 'cursor' };
}
/**
 * Read-only native file/CFPreferences source. Python3.11+ stdlib; no native CLI/auth helper. `readVersion` is
 * installedNativeBinary's (tests pass a stand-in for the installed executable's `--version`).
 */
function localSource({ homeDir = os.homedir(), env = process.env, now = Date.now(), pythonBin,
  cursorAllowed = () => grokCursorAccountPeriodOptin().enabled, readVersion = readGrokVersion } = {}, onFailure = () => {}) {
  let failure = 'local_source';
  try {
    check(process.platform === 'darwin' && process.arch === 'arm64' && path.resolve(homeDir) === homeDir && env.HOME === os.homedir());
    const envKey = environment(env), root = path.join(homeDir, '.grok');
    const layers = [root + '/managed_config.toml', root + '/requirements.toml', root + '/managed_config.sig.json', root + '/managed_identity.sig.json',
      root + '/managed_config_cache.json', root + '/staged/managed_config_refresh.json', '/etc/grok/managed_config.toml', '/etc/grok/requirements.toml',
      '/Library/Application Support/ClaudeCode/managed-settings.json'].map(absent);
    const cfg = snapshot(root + '/config.toml'), cached = parsedConfigs.get(cfg.proof.sha256);
    const runtime = pythonRuntimeFor(pythonBin);
    // Always recheck the native admin-forced primitive; a plist/defaults absence is not authority.
    const parsed = cp.spawnSync(runtime.path, ['-I', '-S', '-c', PYTHON], { input: cached ? Buffer.alloc(0) : cfg.bytes, encoding: 'utf8', timeout: 3000, maxBuffer: 524288 });
    check(parsed.status === 0 && !parsed.error); const result = JSON.parse(parsed.stdout); check(result.forced === false);
    const config = cached || result.config; configuredScope(config); parsedConfigs.set(cfg.proof.sha256, config);
    while (parsedConfigs.size > 8) parsedConfigs.delete(parsedConfigs.keys().next().value);
    const native = installedNativeBinary(root, readVersion);
    failure = 'sign_in';
    const auth = snapshot(root + '/auth.json', 1048576, true), store = JSON.parse(auth.bytes);
    let chosen;
    try { chosen = chooseGrant(store, configuredScope(config), now, { env, cursorAllowed }); } catch (error) { failure = error?.failure || 'sign_in'; throw error; }
    const { grant, route } = chosen;
    failure = 'sign_in';
    // A parser run cannot span a source replacement.
    check(JSON.stringify(snapshot(root + '/auth.json', 1048576, true).proof) === JSON.stringify(auth.proof));
    failure = 'local_source';
    check(JSON.stringify(snapshot(root + '/config.toml').proof) === JSON.stringify(cfg.proof));
    check(JSON.stringify(layers) === JSON.stringify(layers.map(x => absent(x.path))) && installedNativeBinary(root, readVersion).key === native.key);
    check(interpreterSignature(runtime.path) === runtime.signature);
    const epoch = hash(JSON.stringify([cfg.proof, auth.proof, layers, native.key, envKey, grant.owner, grant.privacy, runtime.signature, hash(PYTHON), 'ai.x.grok:requirements_toml_base64:unforced',
      ...(route === 'cursor' ? [CURSOR_SCOPE] : [])]));
    const lease = Object.freeze({ source_epoch: epoch, account_id_sha256: grant.owner, privacy_sha256: grant.privacy, credential_expires_at_ms: grant.expiry,
      native_version: native.version, native_installation_sha256: native.key, endpoint: route === 'cursor' ? CURSOR_ENDPOINT : ENDPOINT, auth_mode: 'oidc',
      auth_source_sha256: auth.proof.sha256, config_source_sha256: cfg.proof.sha256 });
    secrets.set(lease, { token: grant.auth.key, user: grant.auth.user_id, version: native.version, route, storedSecrets: Object.values(store).flatMap(a => [a.key, a.refresh_token]).filter(x => typeof x === 'string' && x.length >= 8) });
    return lease;
  } catch { onFailure(failure); return null; }
}
function credentialFields(v) {
  if (Array.isArray(v)) return v.some(credentialFields);
  return object(v) && Object.entries(v).some(([k, x]) => /^(access[_-]?token|refresh[_-]?token|authorization|credentials|password|secret|api[_-]?key)$/i.test(k) || credentialFields(x));
}
/**
 * One fixed first-party GET (a Cursor-route lease: requestCursor). Token stays in memory; no redirect/retry/refresh/store
 * writer. `transport` is https.request for either route; tests pass a stand-in.
 */
function requestNative(lease, signal, transport = https.request) {
  if (lease?.endpoint === CURSOR_ENDPOINT) return requestCursor(lease, signal, transport);
  return new Promise((resolve, reject) => {
    const secret = secrets.get(lease);
    if (!secret || secret.route !== 'xai' || secret.version !== lease.native_version) return reject(Error('Unqualified source'));
    let req, res, timer, done = false, size = 0; const chunks = [];
    const finish = (error, value) => { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); res?.destroy(); req?.destroy(); error ? reject(Error(error)) : resolve(value); };
    const abort = () => finish('unavailable'); if (signal?.aborted) return abort(); signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => finish('unavailable'), REQUEST_MS);
    try {
      req = transport(URL, { method: 'GET', agent: false, rejectUnauthorized: true, headers: billingHeaders(secret) }, response => {
        res = response; if (res.statusCode !== 200) return finish([401, 403].includes(res.statusCode) ? 'sign_in' : 'unavailable');
        res.on('data', bytes => { size += bytes.length; if (size > MAX_BYTES) return finish('unrecognized_response'); chunks.push(bytes); });
        res.once('error', () => finish('unavailable')); res.once('aborted', () => finish('unavailable'));
        res.once('end', () => { const bytes = Buffer.concat(chunks); if (secret.storedSecrets.some(s => bytes.includes(Buffer.from(s)))) return finish('unrecognized_response');
          finish(false, { bytes, observed_at_ms: Date.now() }); });
      });
      req.once('error', () => finish('unavailable')); req.end();
    } catch { finish('unavailable'); }
  });
}
/** The fixed headers of Grok's own Cursor dashboard reads; the request message is empty. */
function cursorHeaders(secret) {
  check(typeof secret?.token === 'string' && secret.token.length >= 32 && !/[\r\n\0]/.test(secret.token));
  return { authorization: 'Bearer ' + secret.token, 'content-type': 'application/proto', 'connect-protocol-version': '1',
    'x-cursor-client-type': CURSOR_CLIENT.type, 'x-cursor-client-version': CURSOR_CLIENT.version, 'content-length': '0' };
}
/**
 * Grok's own two Cursor reads, in order: GetCurrentPeriodUsage, then GetPlanInfo (skipped when the first fails). Fixed
 * first-party POSTs of an empty message under one REQUEST_MS bound; token in memory; no redirect/retry/refresh/writer.
 * `transport` is https.request; tests pass a stand-in.
 */
function requestCursor(lease, signal, transport = https.request) {
  // Both boxes, asked again before each of the two requests.
  const consented = () => grokAccountPeriodOptin().enabled && grokCursorAccountPeriodOptin().enabled;
  return new Promise((resolve, reject) => {
    const secret = secrets.get(lease);
    if (!secret || secret.route !== 'cursor' || secret.version !== lease.native_version || lease.endpoint !== CURSOR_ENDPOINT || !consented())
      return reject(Error('Unqualified source'));
    let timer, done = false, current = null; const bodies = [];
    const finish = (error, value) => {
      if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      current?.res?.destroy(); current?.req?.destroy(); error ? reject(Error(error)) : resolve(value);
    };
    const abort = () => finish('unavailable'); if (signal?.aborted) return abort(); signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => finish('unavailable'), REQUEST_MS);
    const call = method => {
      const row = { req: null, res: null }, chunks = []; let size = 0; current = row;
      try {
        row.req = transport(CURSOR_RPC + method, { method: 'POST', agent: false, rejectUnauthorized: true, headers: cursorHeaders(secret) }, response => {
          row.res = response;
          if (response.statusCode !== 200) return finish([401, 403].includes(response.statusCode) ? 'sign_in' : 'unavailable');
          const encoding = response.headers['content-encoding'];
          if (!/^application\/proto(?:;|$)/.test(String(response.headers['content-type'] || '')) || (encoding && encoding !== 'identity')) return finish('unrecognized_response');
          response.on('data', bytes => { size += bytes.length; if (size > MAX_BYTES) return finish('unrecognized_response'); chunks.push(bytes); });
          response.once('error', () => finish('unavailable')); response.once('aborted', () => finish('unavailable'));
          response.once('end', () => {
            if (done) return;
            const bytes = Buffer.concat(chunks);
            if (secret.storedSecrets.some(s => bytes.includes(Buffer.from(s)))) return finish('unrecognized_response');
            bodies.push(bytes);
            if (bodies.length === 1) return consented() ? call('GetPlanInfo') : finish('unavailable');
            finish(false, { bytes: bodies[0], plan_bytes: bodies[1], observed_at_ms: Date.now() });
          });
        });
        row.req.once('error', () => finish('unavailable')); row.req.end();
      } catch { finish('unavailable'); }
    };
    call('GetCurrentPeriodUsage');
  });
}
// A strict protobuf wire reader for the two Cursor answers: every tag well-formed and the message ending on its last
// byte. Only the field numbers in `keep` (all when none is given) are returned, each with its occurrences, at most two
// (one more than a singular field may have), so a hostile 4 MB answer cannot fill memory with fields this reader never
// reads. Other fields are checked and skipped (protobuf compatibility).
function protoFields(buf, keep) {
  check(Buffer.isBuffer(buf) && (keep === undefined || keep instanceof Set));
  const fields = new Map(); let i = 0;
  const varint = () => {
    let value = 0n, shift = 0n;
    for (let k = 0; k < 10; k++) { check(i < buf.length); const b = buf[i++]; value |= BigInt(b & 0x7f) << shift; if (!(b & 0x80)) return value; shift += 7n; }
    throw Error('Unqualified Grok account source');
  };
  while (i < buf.length) {
    const tag = varint(), no = Number(tag >> 3n), wire = Number(tag & 7n);
    check(no >= 1 && no <= 536870911);
    let value;
    if (wire === 0) value = varint();
    else if (wire === 1 || wire === 5) { const size = wire === 1 ? 8 : 4; check(i + size <= buf.length); value = buf.subarray(i, i + size); i += size; }
    else if (wire === 2) { const n = varint(); check(n <= BigInt(buf.length - i)); value = buf.subarray(i, i + Number(n)); i += Number(n); }
    else throw Error('Unqualified Grok account source');
    if (keep && !keep.has(no)) continue;
    if (!fields.has(no)) fields.set(no, []);
    if (fields.get(no).length < 2) fields.get(no).push({ wire, value });
  }
  return fields;
}
// The field numbers read from each message (below): the usage answer's window and plan usage, the plan answer's plan
// info, the plan info's period kind and reset time, the plan usage's included spend, limit and total share.
const USAGE_FIELDS = new Set([1, 2, 3]), PLAN_FIELDS = new Set([1]), PLAN_INFO_FIELDS = new Set([6, 7]), PLAN_USAGE_FIELDS = new Set([2, 5, 14]);
// One singular field read with its expected wire type, or undefined when absent; a repeat or another wire type refuses.
function single(fields, no, wire) {
  const all = fields.get(no); if (!all) return undefined;
  check(all.length === 1 && all[0].wire === wire); return all[0].value;
}
const epochMs = v => { check(typeof v === 'bigint' && v > 0n && v <= BigInt(Number.MAX_SAFE_INTEGER)); return Number(v); };
// A proto3 int32 as Grok's protobuf runtime reads it: absent is 0, otherwise the varint's low 32 bits, signed.
const int32 = v => v === undefined ? 0 : Number(BigInt.asIntN(32, v));
/**
 * The period of the two Cursor answers, in the x.ai reading's shape, or null. GetPlanInfoResponse.plan_info (1) states
 * the plan's included-usage period (6: 1 monthly, 2 weekly) and when the allowance resets (7, ms);
 * GetCurrentPeriodUsageResponse states the window (1 billing_cycle_start, 2 billing_cycle_end, ms) and plan_usage (3).
 * The share is Grok's own (2.0.9 includedUsedPercent): plan_usage's total_percent_used (14, double) when present, else
 * included_spend (2) / limit (5) * 100 when the limit is above 0, else none. Field 14 is an optional double in Grok's
 * schema ("14 total_percent_used 1?"), so its absence is not a 0; 2 and 5 are plain int32s (absent is 0). A weekly window
 * must be exactly 7 days, a monthly one 27 to 32, and either must end when the plan says the allowance resets (when it
 * says). No plan_usage: Grok shows no included usage, nor does this.
 */
function cursorPeriodValues(usage, plan, observedAt) {
  try {
    check(Buffer.isBuffer(usage) && Buffer.isBuffer(plan) && usage.length <= MAX_BYTES && plan.length <= MAX_BYTES && Number.isFinite(observedAt));
    const u = protoFields(usage, USAGE_FIELDS), infoBytes = single(protoFields(plan, PLAN_FIELDS), 1, 2); check(infoBytes !== undefined);
    const info = protoFields(infoBytes, PLAN_INFO_FIELDS), kind = single(info, 6, 0), resets = single(info, 7, 0);
    const type = kind === 2n ? 'USAGE_PERIOD_TYPE_WEEKLY' : kind === 1n ? 'USAGE_PERIOD_TYPE_MONTHLY' : null; check(type);
    const start = epochMs(single(u, 1, 0)), end = epochMs(single(u, 2, 0));
    check(end > start && observedAt >= start && observedAt < end);
    check(type === 'USAGE_PERIOD_TYPE_WEEKLY' ? end - start === 7 * DAY_MS : end - start >= 27 * DAY_MS && end - start <= 32 * DAY_MS);
    check(resets === undefined || epochMs(resets) === end);
    const planUsage = single(u, 3, 2); check(planUsage !== undefined);
    const pu = protoFields(planUsage, PLAN_USAGE_FIELDS), stated = single(pu, 14, 1);
    let credit;
    if (stated !== undefined) credit = stated.readDoubleLE(0);
    else { const spend = int32(single(pu, 2, 0)), limit = int32(single(pu, 5, 0)); if (limit > 0) credit = spend / limit * 100; }
    check(credit === undefined || Number.isFinite(credit) && credit >= 0 && credit <= 100000);
    return { native_period_type: type, starts_at: new Date(start).toISOString(), ends_at: new Date(end).toISOString(),
      ...(credit !== undefined ? { credit_usage_percent: credit } : {}) };
  } catch { return null; }
}
function nativeTime(value) {
  if (typeof value !== 'string' || value.length > 80 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const n = Date.parse(value), y = +value.slice(0, 4), m = +value.slice(5, 7), d = +value.slice(8, 10);
  const day = new Date(Date.UTC(y, m - 1, d));
  return Number.isFinite(n) && +value.slice(11, 13) < 24 && +value.slice(14, 16) < 60 && +value.slice(17, 19) < 60
    && day.getUTCFullYear() === y && day.getUTCMonth() === m - 1 && day.getUTCDate() === d ? n : null;
}
function nativePeriodValues(bytes, observedAt) {
  try {
    check(Buffer.isBuffer(bytes) && bytes.length <= MAX_BYTES && Number.isFinite(observedAt));
    const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); check(!credentialFields(raw) && object(raw.config));
    const c = raw.config, p = c.currentPeriod; check(object(p));
    // Since 2026-10-11 the same response states the period's credit use: creditUsagePercent (percent
    // of the period's credit allowance used) and productUsage[{product, usagePercent}]. Served in those
    // native units beside the period they belong to; a malformed number refuses the whole reading.
    // onDemandCap/onDemandUsed/prepaidBalance state no unit and are never served.
    const percent = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100000;
    const credit = own(c, 'creditUsagePercent') && c.creditUsagePercent !== null ? c.creditUsagePercent : undefined;
    check(credit === undefined || percent(credit));
    let products;
    if (own(c, 'productUsage') && c.productUsage !== null) {
      check(Array.isArray(c.productUsage) && c.productUsage.length <= 16);
      products = c.productUsage.map(entry => {
        check(object(entry) && typeof entry.product === 'string' && /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$/.test(entry.product) && percent(entry.usagePercent));
        return { product: entry.product, usage_percent: entry.usagePercent };
      });
      check(new Set(products.map(entry => entry.product)).size === products.length);
      products.sort((a, b) => a.product.localeCompare(b.product));
    }
    check(!own(c, 'isUnifiedBillingUser') || typeof c.isUnifiedBillingUser === 'boolean');
    const start = nativeTime(p.start), end = nativeTime(p.end), type = p.type;
    check(start != null && end != null && end > start && observedAt >= start && observedAt < end);
    check(type === 'USAGE_PERIOD_TYPE_WEEKLY' && end - start === 7 * 86400000 || type === 'USAGE_PERIOD_TYPE_MONTHLY' && end - start >= 27 * 86400000 && end - start <= 32 * 86400000);
    return { native_period_type: type, starts_at: p.start, ends_at: p.end,
      ...(credit !== undefined ? { credit_usage_percent: credit } : {}), ...(products ? { product_usage: products } : {}) };
  } catch { return null; }
}
/** The served period of one reading. A Cursor-route lease also needs the GetPlanInfo answer (`planBytes`). */
function projectPeriod(bytes, lease, observedAt, now = observedAt, planBytes) {
  try {
    check(now >= observedAt && now - observedAt <= MAX_AGE_MS
      && ROUTES.has(lease?.endpoint) && lease.auth_mode === 'oidc'
      && HEX.test(lease.source_epoch || '') && HEX.test(lease.account_id_sha256 || '') && HEX.test(lease.privacy_sha256 || '') && Number.isFinite(lease.credential_expires_at_ms) && lease.credential_expires_at_ms > now);
    const cursor = lease.endpoint === CURSOR_ENDPOINT;
    const values = cursor ? cursorPeriodValues(bytes, planBytes, observedAt) : nativePeriodValues(bytes, observedAt);
    if (!values) return null;
    return { source: SOURCE, quota_scope: 'current-local-native-sign-in', historical: true, execution_account_verified: false,
      native_version: lease.native_version, ...values, observed_at: new Date(observedAt).toISOString(),
      account_id_sha256: lease.account_id_sha256, source_epoch: lease.source_epoch,
      // The Cursor route's reading is both answers: the hash names the pair, in order.
      native_response_sha256: cursor ? hash(JSON.stringify([CURSOR_SCOPE, hash(bytes), hash(planBytes)])) : hash(bytes) };
  } catch { return null; }
}
function eligibleWatch(w) {
  const noHost = key => !own(w, key) || w[key] === null || w[key] === '';
  return w?.kind === 'ide_agent' && w.provider === 'grok' && (!own(w, 'source') || w.source === 'local') && noHost('host') && noHost('remote_host')
    && (w.surface == null || w.surface === '' || w.surface === 'cli') && w.execution_mode !== 'cloud'
    && !['subagent_id', 'agent_id', 'agentId', 'parent_session_id', 'parent_id', 'is_child', 'api_key'].some(k => own(w, k) && w[k] != null)
    && (!own(w, 'role') || ['parent', 'root', 'primary'].includes(w.role))
    && ['auth_mode', 'native_auth_mode', 'auth_method'].every(k => !own(w, k) || w[k] === 'oidc');
}
function validLease(l, now) {
  return ROUTES.has(l?.endpoint) && l.auth_mode === 'oidc'
    && ['source_epoch', 'account_id_sha256', 'privacy_sha256'].every(k => HEX.test(l[k] || ''))
    && Number.isFinite(l.credential_expires_at_ms) && l.credential_expires_at_ms > now + REQUEST_MS + 15000;
}
function leaseKey(l) { return JSON.stringify([l?.source_epoch, l?.account_id_sha256, l?.privacy_sha256, l?.credential_expires_at_ms, l?.native_version, l?.native_installation_sha256, l?.endpoint, l?.auth_mode]); }
/** One shared lazy account read; readers never refresh auth or write native preferences. */
function createGrokAccountPeriodReader(options = {}) {
  const now = options.now || Date.now, request = options.request || requestNative;
  let sourceFailure = 'sign_in', failure = 'checking', sourceIdentity = null;
  const getLease = options.getLease || (() => localSource({ ...options, now: now() }, reason => { sourceFailure = reason; }));
  let cache = null, pending = null, last = -Infinity, epoch = 0, closed = false, sourceRoute = null;
  const enabled = () => !closed && grokAccountPeriodOptin().enabled
    && !(process.env.ORCHESTRA_TEST_MODE === '1' && !options.getLease && options.allowNativeTestScope !== true);
  // The Cursor route's own box, asked again at every use of its lease (localSource asks it before making one).
  const cursorOn = () => { try { return (options.cursorAllowed || (() => grokCursorAccountPeriodOptin().enabled))() === true; } catch { return false; } };
  const leaseNow = () => {
    try {
      const l = enabled() ? getLease() : null;
      if (l?.endpoint === CURSOR_ENDPOINT && !cursorOn()) { sourceFailure = 'cursor_sign_in_off'; return null; }
      return validLease(l, now()) ? l : null;
    } catch { return null; }
  };
  function invalidate() { cache = null; failure = 'checking'; epoch++; pending?.controller.abort(); }
  function current() {
    const l = leaseNow();
    const identity = l ? leaseKey(l) : null;
    if (!l || sourceIdentity !== identity) invalidate();
    sourceIdentity = identity; sourceRoute = l ? l.endpoint : null;
    if (!l) failure = sourceFailure;
    return l;
  }
  function acquire(w) {
    if (!enabled()) { invalidate(); return Promise.resolve(null); }
    if (!eligibleWatch(w)) return Promise.resolve(null);
    const lease = current(); if (!lease) return Promise.resolve(null);
    if (pending) return pending.promise;
    if (now() - last < MIN_INTERVAL_MS) return Promise.resolve(null);
    const controller = new AbortController(), captured = epoch, started = now(); last = started;
    const row = { controller, promise: null }; pending = row;
    row.promise = Promise.resolve().then(() => {
      const before = leaseNow();
      if (!eligibleWatch(w) || !enabled() || epoch !== captured || !before || leaseKey(before) !== leaseKey(lease)) return null;
      return request(lease, controller.signal);
    }).then(reply => {
      const after = leaseNow();
      if (!eligibleWatch(w) || !enabled() || epoch !== captured || !after || leaseKey(after) !== leaseKey(lease) || now() < started || now() - started > REQUEST_MS) {
        if (epoch === captured) { cache = null; failure = 'unavailable'; }
        return null;
      }
      // Production timestamps the completed HTTP original, before the after-source
      // check. A Buffer-only transport is the explicit offline replay seam.
      const bytes = Buffer.isBuffer(reply) ? reply : reply?.bytes;
      const observedAt = Buffer.isBuffer(reply) ? now() : reply?.observed_at_ms;
      if (!Number.isFinite(observedAt) || observedAt < started || observedAt > now()) { cache = null; failure = 'unavailable'; return null; }
      const period = projectPeriod(bytes, lease, observedAt, now(), reply?.plan_bytes); cache = period ? { period, lease } : null;
      failure = period ? null : 'unrecognized_response';
      // The served-information capture keeps its own copy of each accepted reading: the x.ai answer, or the two Cursor
      // answers in Grok's order (GetCurrentPeriodUsage as `bytes`, GetPlanInfo as `plan_bytes`, marked route 'cursor').
      if (period && typeof options.onNativeObservation === 'function') {
        // The private capture receives no credential material, only the accepted upstream bytes and scoped identity.
        try { options.onNativeObservation({ bytes: Buffer.from(bytes),
          ...(lease.endpoint === CURSOR_ENDPOINT ? { route: 'cursor', plan_bytes: Buffer.from(reply.plan_bytes) } : {}),
          acquisition_started_at_ms: started, observed_at_ms: observedAt,
          native_version: lease.native_version, native_installation_sha256: lease.native_installation_sha256, account_id_sha256: lease.account_id_sha256,
          source_epoch: lease.source_epoch, session_id: w.session_id, linked_at: w.linked_at }); } catch { /* proof capture cannot affect serving */ }
      }
      return period;
    }).catch(error => {
      if (epoch === captured) {
        cache = null;
        failure = ['sign_in', 'unrecognized_response'].includes(error?.message) ? error.message : 'unavailable';
      }
      return null;
    }).finally(() => { if (pending === row) pending = null; });
    return row.promise;
  }
  return {
    read(w) {
      if (!enabled()) { invalidate(); return null; }
      if (!eligibleWatch(w)) return null;
      const lease = current(); if (!lease) return null;
      if (now() - last >= MIN_INTERVAL_MS) void acquire(w);
      const p = cache?.period, at = p && nativeTime(p.observed_at);
      return p && Date.parse(p.ends_at) > now() && leaseKey(cache.lease) === leaseKey(lease) && at != null && now() >= at && now() - at <= MAX_AGE_MS && lease.credential_expires_at_ms > now()
        ? { usage: { source: SOURCE, periods: [{ ...p }] } } : null;
    },
    refresh: w => acquire(w),
    switchedOff: w => !closed && eligibleWatch(w) && !grokAccountPeriodOptin().enabled,
    unavailable(w) {
      return enabled() && eligibleWatch(w) ? failure || 'unavailable' : null;
    },
    // Unticking the Grok box, or the Cursor box while the Cursor route is in use, drops the reading and any request in flight.
    syncConsent() { if (!grokAccountPeriodOptin().enabled || sourceRoute === CURSOR_ENDPOINT && !cursorOn()) invalidate(); },
    close() { if (!closed) { closed = true; invalidate(); } },
  };
}
module.exports = { SOURCE, installedNativeBinary, billingHeaders, ENDPOINT, MIN_INTERVAL_MS, MAX_AGE_MS, REQUEST_MS, MAX_BYTES,
  createGrokAccountPeriodReader, localSource, requestNative, configuredScope, selectGrant, nativeTime, nativePeriodValues, projectPeriod, eligibleWatch, environment, snapshot, absent, PYTHON,
  CURSOR_ENDPOINT, CURSOR_SCOPE, CURSOR_CLIENT, CURSOR_ENV, CURSOR_SAVED_KEYS, checkStore, cursorGrant, chooseGrant, xaiAbsentOrExpired, cursorHeaders, requestCursor,
  protoFields, cursorPeriodValues };
