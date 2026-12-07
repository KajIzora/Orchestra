/**
 * Shared "fan-out forwarder" block for Orchestra hook scripts (claude, codex,
 * gemini, cursor — local and remote).
 *
 * Instead of baking a single config.json path into each hook script (which made
 * the last Orchestra instance to start "win" and silently steal every event),
 * the forwarder discovers every running instance at hook time and POSTs the
 * event to all of them:
 *
 *   - Local: every `~/.orchestra/<name>/config.json` (dev, stable, …).
 *   - Remote (SSH): falls back to `~/.agent-task-tracker/config.json`, which may
 *     hold a `targets[]` list (one entry per Mac instance that installed hooks)
 *     so a remote agent reports back to both the dev and stable apps.
 *
 * The `<PROVIDER>_HOOK_API_BASE` env var still short-circuits to a single
 * explicit target, preserving the previous override behavior.
 *
 * Each instance now generates an identical, path-agnostic script, so dev and
 * stable no longer overwrite each other's hook file with conflicting content.
 *
 * Delivery hardening (cursor-ide wedge campaign, 2026-07-17): Cursor serializes
 * hook execs per conversation, so every second this script spends on a dead or
 * blocked target delays the NEXT hook — and a lost POST is an event gone forever
 * (no upstream replay). Hence: tokens come from the instance's local
 * hook-tokens.json (no HTTP token fetch on the hot path), local instances whose
 * config.json pid is dead are skipped outright, and each POST gets one bounded
 * retry to ride out a briefly blocked server event loop. A refused connection
 * (nothing listening, e.g. a sealed target whose instance is stopped) is not
 * retried: measured 2026-10-10, two 1 s retry sleeps per Cursor CLI hook starved
 * cursor-agent's stream heartbeat and every turn ended "WritableIterable is closed".
 *
 * 2026-11-16: only a briefly blocked server is retried, so the retry and its 1 s
 * sleep follow a timeout, a dropped connection or a 5xx and nothing else. Nothing
 * listening, an unreachable host and a 4xx answer (a wrong token, a rejected body)
 * read the same a second later. Codex writes its next rollout record only after the
 * hook exits, so every needless sleep delays the agent itself. A local instance
 * whose recorded pid now names a later, unrelated process (pids are reused) is
 * skipped too, on macOS where the process start time is one sysctl away: a stale
 * folder kept by a reused pid otherwise costs a connect per hook, and when its
 * port is a live instance's now, its token takes that instance's place.
 */

// Shared by both blocks below (python, at column 0 of the heredoc).
const RETRY_PY = `def transient(exc):
    # The one retry is for a briefly blocked server: a timeout, a dropped connection or a 5xx.
    if isinstance(exc, urllib.error.HTTPError):
        return exc.code >= 500 or exc.code in (408, 429)
    reason = getattr(exc, "reason", exc)
    return isinstance(reason, (socket.timeout, TimeoutError, ConnectionResetError, ConnectionAbortedError, BrokenPipeError))`;

/**
 * Build the bash + inline-python block that discovers targets and POSTs the
 * event payload (held in the bash variable `payload`) to each one.
 *
 * @param {object} opts
 * @param {string} opts.envApiBase    env var for an explicit API base override (e.g. CLAUDE_HOOK_API_BASE)
 * @param {string} opts.envToken      env var for an explicit token override
 * @param {string} opts.envRemoteHost env var for an explicit remote_host override
 * @param {string} opts.tokenField    per-provider token key under `tokens` (e.g. "claude")
 * @param {string} opts.endpoint      event POST path (e.g. /api/claude-hooks/event)
 * @param {string} opts.header        token header name (e.g. X-Claude-Hook-Token)
 * @param {string} opts.configEndpoint config path used to fetch a missing token (e.g. /api/claude-hooks/config)
 * @param {boolean} [opts.appToken]   forward ORCHESTRA_APP_TOKEN as X-Orchestra-App-Token (gemini)
 * @param {string} [opts.fixedApiBase] optional sealed single-target API base embedded by a
 *   snapshotted local installer; bypasses ambient env and instance discovery
 * @param {string} [opts.fixedToken] optional matching provider token for fixedApiBase
 * @param {string} [opts.fixedRemoteHost] optional remote host embedded with a sealed target
 */
function buildHookForwarderBlock({
  envApiBase,
  envToken,
  envRemoteHost,
  tokenField,
  endpoint,
  header,
  configEndpoint,
  appToken = false,
  fixedApiBase = '',
  fixedToken = '',
  fixedRemoteHost = '',
}) {
  const sealedBase = String(fixedApiBase || '').trim().replace(/\/$/, '');
  const sealedToken = String(fixedToken || '').trim();
  if (sealedBase || sealedToken || fixedRemoteHost) {
    if (!sealedBase || !sealedToken) throw new Error('sealed hook target requires fixedApiBase and fixedToken');
    return `if [ "\${ORCHESTRA_SUMMARIZER:-}" != "1" ]; then
ORCHESTRA_HOOK_PAYLOAD="$payload" python3 - <<'PY' 2>/dev/null
import json, os, socket, time, urllib.error, urllib.request
FIXED_API_BASE = ${JSON.stringify(sealedBase)}
FIXED_TOKEN = ${JSON.stringify(sealedToken)}
FIXED_REMOTE_HOST = ${JSON.stringify(String(fixedRemoteHost || '').trim())}
ENDPOINT = ${JSON.stringify(endpoint)}
HEADER = ${JSON.stringify(header)}
payload = os.environ.get("ORCHESTRA_HOOK_PAYLOAD", "")
if FIXED_REMOTE_HOST:
    try:
        body = json.loads(payload or "{}")
        if isinstance(body, dict):
            body["remote_host"] = FIXED_REMOTE_HOST
            payload = json.dumps(body)
    except Exception:
        pass
${RETRY_PY}
for attempt in (1, 2):
    try:
        req = urllib.request.Request(FIXED_API_BASE + ENDPOINT, data=payload.encode("utf-8"), method="POST")
        req.add_header("Content-Type", "application/json")
        req.add_header(HEADER, FIXED_TOKEN)
        urllib.request.urlopen(req, timeout=4).read()
        break
    except Exception as exc:
        # A stopped sealed target (refused) or a 4xx must cost the agent nothing.
        if attempt == 2 or not transient(exc):
            break
        time.sleep(1)
PY
fi`;
  }
  const appExport = appToken ? 'ORCH_APP_TOKEN="\${ORCHESTRA_APP_TOKEN:-}" ' : 'ORCH_APP_TOKEN="" ';
  return `if [ "\${ORCHESTRA_SUMMARIZER:-}" != "1" ]; then
ORCHESTRA_HOOK_PAYLOAD="$payload" ORCH_ENV_API_BASE="$${envApiBase}" ORCH_ENV_TOKEN="$${envToken}" ORCH_ENV_REMOTE="$${envRemoteHost}" ${appExport}python3 - <<'PY' 2>/dev/null
import calendar, glob, json, os, socket, struct, sys, time, urllib.error, urllib.request

TOKEN_FIELD = ${JSON.stringify(tokenField)}
ENDPOINT = ${JSON.stringify(endpoint)}
HEADER = ${JSON.stringify(header)}
CONFIG_ENDPOINT = ${JSON.stringify(configEndpoint)}
FIXED_API_BASE = ${JSON.stringify(String(fixedApiBase || '').trim().replace(/\/$/, ''))}
FIXED_TOKEN = ${JSON.stringify(String(fixedToken || '').trim())}

payload = os.environ.get("ORCHESTRA_HOOK_PAYLOAD", "")
env_api = FIXED_API_BASE or os.environ.get("ORCH_ENV_API_BASE", "").strip()
env_token = FIXED_TOKEN or os.environ.get("ORCH_ENV_TOKEN", "").strip()
env_remote = os.environ.get("ORCH_ENV_REMOTE", "").strip()
env_app = os.environ.get("ORCH_APP_TOKEN", "").strip()


def norm_host(h):
    h = (h or "").strip()
    if h in ("", "0.0.0.0", "::", "[::]"):
        return "127.0.0.1"
    return h


def local_token(cfg_path):
    # Current servers keep provider tokens in hook-tokens.json next to config.json;
    # read it locally so the hot path never needs an HTTP token fetch (a timed-out
    # fetch used to silently drop the event — cursor-ide wedge campaign, 2026-07-17).
    try:
        d = json.load(open(os.path.join(os.path.dirname(cfg_path), "hook-tokens.json"), encoding="utf-8"))
        return d.get(TOKEN_FIELD) or ""
    except Exception:
        return ""


def proc_started(pid):
    # When process pid started (epoch seconds), or None. macOS only, where Orchestra
    # instances run: struct kinfo_proc begins with kp_proc.p_starttime (a timeval).
    if sys.platform != "darwin":
        return None
    try:
        import ctypes
        buf = ctypes.create_string_buffer(1024)
        size = ctypes.c_size_t(len(buf))
        mib = (ctypes.c_int * 4)(1, 14, 1, pid)  # CTL_KERN, KERN_PROC, KERN_PROC_PID
        if ctypes.CDLL(None).sysctl(mib, 4, buf, ctypes.byref(size), None, ctypes.c_size_t(0)) != 0 or size.value < 16:
            return None
        sec, usec = struct.unpack_from("=qi", buf.raw, 0)
        return sec + usec / 1e6
    except Exception:
        return None


def instance_alive(cfg):
    # Best-effort liveness for LOCAL instances only: a dead instance's leftover
    # config.json otherwise costs this hook a connect (or a timeout) per event, and
    # hook execs are serialized per conversation, so tail events (stop) pay for it.
    pid = cfg.get("pid")
    if not isinstance(pid, int) or pid <= 0:
        return True  # unknown → keep trying (legacy configs, remote targets)
    try:
        os.kill(pid, 0)
    except PermissionError:
        pass
    except Exception:
        return False
    # A live pid can be a later, unrelated process: server.js writes started_at
    # (UTC) with its own pid, so the instance started before that stamp. Unknown → keep.
    stamp = cfg.get("started_at")
    if not isinstance(stamp, str) or not stamp.endswith("Z"):
        return True
    try:
        written = calendar.timegm(time.strptime(stamp[:19], "%Y-%m-%dT%H:%M:%S"))
    except Exception:
        return True
    started = proc_started(pid)
    return started is None or started <= written + 120


def targets_from_cfg(cfg, cfg_path=None, local=False):
    out = []
    # Consider both targets[] (one entry per app on a remote) and the legacy
    # top-level host/port (single-target writers / mixed old+new instances).
    # Duplicates are collapsed later by api base.
    items = []
    raw = cfg.get("targets")
    if isinstance(raw, list):
        items.extend([e for e in raw if isinstance(e, dict)])
    items.append(cfg)
    for it in items:
        if not isinstance(it, dict):
            continue
        port = it.get("port")
        if not port:
            continue
        # pid liveness applies only to the top-level cfg of a LOCAL instance dir —
        # entries from targets[] describe other hosts, whose pids are not ours.
        if local and it is cfg and not instance_alive(cfg):
            continue
        host = norm_host(it.get("host"))
        toks = it.get("tokens") if isinstance(it.get("tokens"), dict) else {}
        tok = toks.get(TOKEN_FIELD) or it.get("token") or ""
        if not tok and local and it is cfg and cfg_path:
            tok = local_token(cfg_path)
        rh = it.get("remote_host") or cfg.get("remote_host") or env_remote or ""
        app = it.get("app_token") or it.get("appToken") or cfg.get("app_token") or cfg.get("appToken") or env_app or ""
        out.append({"api": "http://%s:%s" % (host, port), "token": tok, "remote": rh, "app": app})
    return out


targets = []
if env_api:
    targets.append({"api": env_api.rstrip("/"), "token": env_token, "remote": env_remote, "app": env_app})
else:
    paths = [(p, True) for p in sorted(glob.glob(os.path.expanduser("~/.orchestra/*/config.json")))]
    legacy = os.path.expanduser("~/.agent-task-tracker/config.json")
    if os.path.isfile(legacy):
        paths.append((legacy, False))
    for p, is_local in paths:
        try:
            cfg = json.load(open(p, encoding="utf-8"))
        except Exception:
            continue
        if isinstance(cfg, dict):
            targets.extend(targets_from_cfg(cfg, cfg_path=p, local=is_local))

seen = set()
final = []
for t in targets:
    api = t.get("api")
    if not api or api in seen:
        continue
    seen.add(api)
    final.append(t)


def fetch_token(api, app):
    try:
        req = urllib.request.Request(api + CONFIG_ENDPOINT)
        if app:
            req.add_header("X-Orchestra-App-Token", app)
        with urllib.request.urlopen(req, timeout=3) as r:
            return json.load(r).get("token", "")
    except Exception:
        return ""


${RETRY_PY}


for t in final:
    api = t["api"]
    tok = t["token"]
    app = t["app"]
    if not tok:
        tok = fetch_token(api, app)
    if not tok:
        continue
    body = payload
    if t["remote"]:
        try:
            d = json.loads(payload or "{}")
            if isinstance(d, dict):
                d["remote_host"] = t["remote"]
                body = json.dumps(d)
        except Exception:
            pass
    # One bounded retry: a briefly blocked server (event-loop stall) used to eat the
    # event silently — hook events are fire-and-forget with no upstream replay.
    for attempt in (1, 2):
        try:
            req = urllib.request.Request(api + ENDPOINT, data=(body or "").encode("utf-8"), method="POST")
            req.add_header("Content-Type", "application/json")
            req.add_header(HEADER, tok)
            if app:
                req.add_header("X-Orchestra-App-Token", app)
            urllib.request.urlopen(req, timeout=4).read()
            break
        except Exception as exc:
            # No listener (a stale config.json), an unreachable host or a 4xx: move on
            # at once instead of stalling the agent's next hook behind a retry sleep.
            if attempt == 2 or not transient(exc):
                break
            time.sleep(1)
PY
fi`;
}

// Installed scripts are user-owned files. A pre-phase-2 script needs one reinstall
// even when its hooks.json/settings entry is already present.
function hookScriptHasSummarizerGuard(scriptText) {
  return typeof scriptText === 'string'
    && scriptText.includes('if [ "${ORCHESTRA_SUMMARIZER:-}" != "1" ]; then');
}

module.exports = {
  buildHookForwarderBlock,
  hookScriptHasSummarizerGuard,
};
