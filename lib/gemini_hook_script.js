const { buildHookForwarderBlock } = require('./hook_forwarder');

/*
 * The behaviour version of the agy hook script. An installed script keeps the bytes it was written
 * with until something writes it again. The server upgrades an installed script only when its bytes are
 * exactly an earlier build's script (lib/agy_hook_script_history.json, built from the git history by
 * scripts/agy_hook_script_history.js) of an older version (lib/agy_hook_script_upgrade.js, W92). Bump
 * this whenever the script's behaviour changes in a way an installed host must pick up, and regenerate
 * that list; tests/agy_hook_script_upgrade.test.js pins the script's sha256 to its version and
 * regenerates the list, so a change without a decision fails there.
 *   1  no STAMP line in hook-debug.log (every script before 2026-10-09); those from 2026-05-26 to
 *      2026-10-03 also dump the hook process's whole environment into it (ALL_ENV:), and those before
 *      2026-10-03 POST unstamped bodies
 *   2  a STAMP line in an append of its own, after the block, with no lock (2026-10-09 to W90)
 *   3  each hook-debug block written once, under a lock, its STAMP line included (W90; unmarked)
 *   4  as 3, and the hook-debug log and its folder are created private (mode 0600 and 0700, umask 077)
 *      (W92). Scripts from W92 on carry the version line below.
 *   5  as 4, with the shared forwarder skipping its retry after a refused connection (shared runtime integration).
 *   6  as 5, with a private, bounded local native command-hook ancestry receipt (no argv/token output).
 *   7  as 6, anchoring custody at the outer hook shell, which survives stamping through forwarding.
 *   8  as 7, with the shared forwarder retrying only a timeout, a dropped connection or a 5xx (no
 *      retry sleep after a 4xx or an unreachable host) and skipping a local instance whose recorded
 *      pid now names a later process.
 */
const AGY_HOOK_SCRIPT_VERSION = 8;
const AGY_HOOK_SCRIPT_VERSION_LINE = '# orchestra-agy-hook-script-version: ';
const AGY_HOOK_SCRIPT_VERSION_RE = /^# orchestra-agy-hook-script-version: (\d{1,6})$/m;

/** Bash forwarder posted to Orchestra by Gemini CLI hooks (local or remote). */
function getGeminiTaskAppHookScript() {
  const forwarder = buildHookForwarderBlock({
    envApiBase: 'GEMINI_HOOK_API_BASE',
    envToken: 'GEMINI_HOOK_TOKEN',
    envRemoteHost: 'GEMINI_HOOK_REMOTE_HOST',
    tokenField: 'gemini',
    endpoint: '/api/gemini-hooks/event',
    header: 'X-Gemini-Hook-Token',
    configEndpoint: '/api/gemini-hooks/config',
    appToken: true,
  });
  return `#!/bin/bash
${AGY_HOOK_SCRIPT_VERSION_LINE}${AGY_HOOK_SCRIPT_VERSION}
set +e
# The hook-debug log can hold the hook's payloads: create it (and its folder) private.
umask 077
if [ "\${ORCHESTRA_SUMMARIZER:-}" = "1" ]; then
  case "\${1:-unknown}" in
    PreToolUse) echo '{"decision":"allow"}' ;;
    *) echo '{}' ;;
  esac
  exit 0
fi
HOOK_EVENT="\${1:-unknown}"
HOOK_ARGS="\$*"
export ORCHESTRA_AGY_HOOK_SCRIPT_SELF="\$0"
# Overwrite inherited/native input: Bash $$ names this outer shell even inside command substitution.
export ORCHESTRA_AGY_HOOK_PROCESS_PID="\$\$"
DEBUG_LOG="\${GEMINI_HOOK_DEBUG_LOG:-\$HOME/.gemini/antigravity-cli/scratch/hook-debug.log}"
DEBUG_DIR="\$(dirname \"\$DEBUG_LOG\")"
mkdir -p "\$DEBUG_DIR" 2>/dev/null || true

# The block's DATE line is the hook start (1 s resolution, before stdin is read). The block itself
# is written once, after the stamp below (one write under a lock), so concurrent hooks never
# interleave their lines and a reader never sees half a block that it then takes as whole.
HOOK_DATE="\$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# Read hook stdin until EOF. Stop hooks on cancel may never send stdin or close it;
# use a short max wait for Stop, longer for other hooks so agy has time to write JSON.
# NOTE: use python3 -c (not a heredoc) so agy's piped stdin is not consumed by the script body.
export HOOK_EVENT="\$HOOK_EVENT"
payload="\$(python3 -c '
import os, select, sys, time

hook = os.environ.get("HOOK_EVENT", "")
max_wait = float(os.environ.get("GEMINI_HOOK_STDIN_TIMEOUT", "15"))
if hook == "Stop":
    max_wait = float(os.environ.get("GEMINI_HOOK_STOP_STDIN_TIMEOUT", "2"))

deadline = time.time() + max_wait
chunks = []
got_data = False

while True:
    if not got_data and time.time() >= deadline:
        break
    timeout = min(0.2, deadline - time.time()) if not got_data else 0.2
    if timeout <= 0 and not got_data:
        break
    ready, _, _ = select.select([sys.stdin], [], [], max(0, timeout))
    if ready:
        data = sys.stdin.read(65536)
        if data == "":
            break
        chunks.append(data)
        got_data = True
    elif got_data:
        break

sys.stdout.write("".join(chunks))
' 2>/dev/null)"

# Stamp event identity and one source-host observation before forwarding/retries.
# This clock is an observer reading, never a native stated_at or agent transition. The same step
# writes the whole hook-debug block in one append: the raw native PAYLOAD exactly as received
# (pre-stamp evidence, byte-exact), then one STAMP line naming the stamp it forwarded, its frontend
# hints and the sha256 of that raw PAYLOAD, so an independent reader pairs the two exactly.
raw_payload="\$payload"
payload="\$(HOOK_EVENT="\$HOOK_EVENT" HOOK_ARGS="\$HOOK_ARGS" HOOK_DATE="\$HOOK_DATE" GEMINI_HOOK_PAYLOAD="\$raw_payload" GEMINI_HOOK_STAMP_LOG="\$DEBUG_LOG" python3 - <<'PY' 2>/dev/null
import hashlib, json, os, sys, time
raw = os.environ.get("GEMINI_HOOK_PAYLOAD", "")
try:
    data = json.loads(raw or "{}")
    if not isinstance(data, dict):
        data = {}
except Exception:
    data = {}
hook_event = os.environ.get("HOOK_EVENT", "").strip()
if hook_event and hook_event != "unknown":
    data["hook_event_name"] = hook_event
data["agy_hook_source_observed_ms"] = time.time_ns() // 1000000
data["agy_hook_clock_source"] = "hook-process-wall-clock"
# Minimal non-secret AGY frontend hints from the hook process environment (corroboration only;
# lib/agy_frontend.js). Native input can never supply them: absent env removes the field.
import re
hints = {
    "agy_host_bundle_id": os.environ.get("__CFBundleIdentifier", "").strip(),
    "agy_vscode_host": "1" if os.environ.get("ANTIGRAVITY_VSCODE_HOST", "").strip() == "1" else "",
    "agy_hub": "1" if os.environ.get("AGY_ENABLE_HUB", "").strip() == "1" else "",
}
for key, value in hints.items():
    if value and re.fullmatch(r"[A-Za-z0-9.-]{1,128}", value):
        data[key] = value
    else:
        data.pop(key, None)
# Native input may never supply observer custody. A command hook is synchronously spawned by
# the hub (native executeCommandModeHook -> os/exec.CommandContext -> Cmd.Output). Capture its
# live ancestors now, while this shell remains alive through the POST; never retain raw argv.
data.pop("agy_hook_producer", None)
try:
    import subprocess, stat
    if hints.get("agy_vscode_host") != "1" or hints.get("agy_hub") != "1":
        raise ValueError("not local plugin")
    ids = [data[k] for k in ("conversationId", "conversation_id", "session_id", "sessionId") if k in data]
    cid = ids[0].lower() if ids and isinstance(ids[0], str) else ""
    if not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", cid) or any(not isinstance(v, str) or v.lower() != cid for v in ids):
        raise ValueError("identity")
    native = os.path.join(os.path.expanduser("~"), ".gemini", "bin", "agy")
    chain, native_index, pid = [], -1, int(os.environ.get("ORCHESTRA_AGY_HOOK_PROCESS_PID", "0"))
    if pid < 2: raise ValueError("outer hook pid")
    for depth in range(8):
        text = subprocess.check_output(["/bin/ps", "-p", str(pid), "-o", "pid=,ppid=,uid=,lstart=,command="], timeout=0.5, stderr=subprocess.DEVNULL).decode("utf-8", "strict").strip()
        parts = text.split(None, 8)
        if len(parts) != 9 or int(parts[0]) != pid or int(parts[2]) != os.getuid() or pid in [r["pid"] for r in chain]:
            raise ValueError("ancestry")
        command = parts[8]
        row = {"pid":pid,"ppid":int(parts[1]),"uid":int(parts[2]),"started_at":" ".join(parts[3:8]),
               "command_sha256":hashlib.sha256(command.encode()).hexdigest()}
        chain.append(row)
        if command.startswith(native + " ") and re.search(r"(?:^|\\s)--hub(?:\\s|\$)", command):
            if native_index >= 0:
                raise ValueError("multiple hubs")
            native_index = depth
        if native_index >= 0 and depth == native_index + 2:
            break
        pid = row["ppid"]
    if native_index < 1 or len(chain) != native_index + 3 or os.path.realpath(native) != native:
        raise ValueError("native ancestor")
    before = os.stat(native)
    if not stat.S_ISREG(before.st_mode) or before.st_size < 1 or before.st_size > 268435456:
        raise ValueError("binary")
    digest = hashlib.sha256()
    with open(native, "rb") as f:
        for chunk in iter(lambda:f.read(1048576), b""):
            digest.update(chunk)
    after = os.stat(native)
    if any(getattr(before,k) != getattr(after,k) for k in ("st_dev","st_ino","st_size","st_mtime_ns","st_ctime_ns")):
        raise ValueError("binary changed")
    import math, struct, secrets, tempfile, itertools
    def payload_hash(value):
        h, count = hashlib.sha256(), [0]
        def put(v):
            count[0] += 1
            if count[0] > 100000:
                raise ValueError("payload bound")
            if v is None: h.update(b"n")
            elif isinstance(v, bool): h.update(b"t" if v else b"f")
            elif isinstance(v, (int, float)):
                if not math.isfinite(v) or isinstance(v, int) and abs(v) > 9007199254740991:
                    raise ValueError("number")
                h.update(b"d" + struct.pack(">d", float(v)))
            elif isinstance(v, str):
                b = v.encode("utf-8", "strict"); h.update(b"s" + str(len(b)).encode() + b":" + b)
            elif isinstance(v, list):
                h.update(b"a" + str(len(v)).encode() + b":")
                for child in v: put(child)
            elif isinstance(v, dict):
                keys = sorted(v, key=lambda k:k.encode("utf-16-be", "strict"))
                h.update(b"o" + str(len(keys)).encode() + b":")
                for key in keys: put(key); put(v[key])
            else: raise ValueError("value")
        put(value); return h.hexdigest()
    script = os.environ.get("ORCHESTRA_AGY_HOOK_SCRIPT_SELF", "")
    expected_script = os.path.join(os.path.expanduser("~"), ".gemini", "hooks", "task-app-gemini-hook.sh")
    if script != expected_script or os.path.realpath(script) != script or chain[0]["command_sha256"] != hashlib.sha256(("/bin/bash " + script + " " + hook_event).encode()).hexdigest():
        raise ValueError("hook script")
    ss = os.lstat(script)
    if not stat.S_ISREG(ss.st_mode) or ss.st_uid != os.getuid() or ss.st_nlink != 1 or ss.st_mode & 0o022 or ss.st_size > 131072:
        raise ValueError("hook script file")
    with open(script, "rb") as f: script_sha = hashlib.sha256(f.read(131073)).hexdigest()
    # A random, local-only custody file prevents an authenticated JSON caller from borrowing a
    # live hook process chain for another CID/payload. Same-UID filesystem actors remain trusted.
    base = os.path.realpath(tempfile.gettempdir())
    # Best-effort stale cleanup is bounded and touches only exact owned private receipt layouts.
    for ent in itertools.islice(os.scandir(base), 256):
        if not re.fullmatch(r"orchestra-agy-producer-[0-9a-f]{32}", ent.name): continue
        try:
            ds = ent.stat(follow_symlinks=False)
            if not stat.S_ISDIR(ds.st_mode) or ds.st_uid != os.getuid() or stat.S_IMODE(ds.st_mode) != 0o700 or time.time() - ds.st_mtime < 3600: continue
            old = os.path.join(ent.path, "receipt.json")
            if not os.path.lexists(old):
                os.rmdir(ent.path); continue
            st = os.lstat(old)
            if stat.S_ISREG(st.st_mode) and st.st_uid == os.getuid() and st.st_nlink == 1 and stat.S_IMODE(st.st_mode) == 0o600 and st.st_size <= 16384:
                os.unlink(old); os.rmdir(ent.path)
        except Exception: pass
    created_directory = False
    directory = os.path.join(base, "orchestra-agy-producer-" + secrets.token_hex(16))
    receipt_path = os.path.join(directory, "receipt.json")
    receipt = {"version":1,"kind":"local-native-hook-ancestry","conversation_id":cid,
        "observed_at_ms":data["agy_hook_source_observed_ms"],"hook_pid":chain[0]["pid"],"chain":chain,
        "native_pid":chain[native_index]["pid"],"native_binary_sha256":digest.hexdigest(),
        "raw_payload_sha256":hashlib.sha256(raw.encode("utf-8", "surrogateescape")).hexdigest(),
        "hook_event_name":hook_event,"hook_script_path":script,"hook_script_sha256":script_sha,
        "payload_sha256":payload_hash(data),"receipt_path":receipt_path}
    encoded = json.dumps(receipt).encode("utf-8")
    if len(encoded) > 16384: raise ValueError("receipt bound")
    os.mkdir(directory, 0o700)
    created_directory = True
    fd = os.open(receipt_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        view = memoryview(encoded)
        while view: view = view[os.write(fd, view):]
    finally: os.close(fd)
    data["agy_hook_producer"] = receipt
except Exception:
    data.pop("agy_hook_producer", None)
    if locals().get("created_directory"):
        try: os.unlink(receipt_path)
        except Exception: pass
        try: os.rmdir(directory)
        except Exception: pass
stamp = {"payload_sha256": hashlib.sha256(raw.encode("utf-8", "surrogateescape")).hexdigest(),
         "hook_event_name": data.get("hook_event_name", ""),
         "agy_hook_source_observed_ms": data["agy_hook_source_observed_ms"],
         "agy_hook_clock_source": data["agy_hook_clock_source"]}
for key in ("conversationId", "conversation_id"):
    if isinstance(data.get(key), str):
        stamp[key] = data[key]
# A debug replay retains evidence, but cannot admit an exited hook process as live custody.
if "agy_hook_producer" in data:
    stamp["agy_hook_producer"] = data["agy_hook_producer"]
# The hints the forwarded body carries, so a reader of this block rebuilds that exact body.
for key in hints:
    if key in data:
        stamp[key] = data[key]
# Never dump the process environment (it carries tokens/CSRF values). Log only an allowlist of
# non-secret identity keys used to attribute the AGY frontend.
env_lines = ""
for key in ("ANTIGRAVITY_CONVERSATION_ID", "__CFBundleIdentifier", "ANTIGRAVITY_VSCODE_HOST", "AGY_ENABLE_HUB",
            "CURSOR_SPAWNED_BY_EXTENSION_ID", "TERM_PROGRAM"):
    value = os.environ.get(key, "").rstrip("\\n")
    if value:
        env_lines += key + "=" + value + "\\n"
enc = lambda text: text.encode("utf-8", "surrogateescape")
block = (enc("=== HOOK START ===\\nDATE: " + os.environ.get("HOOK_DATE", "") + "\\nHOOK: " + os.environ.get("HOOK_EVENT", "")
             + "\\nARGS: " + os.environ.get("HOOK_ARGS", "") + "\\nPAYLOAD: ")
         + enc(raw) + b"\\n" + enc("STAMP: " + json.dumps(stamp) + "\\nHOOK_ENV:\\n" + env_lines + "=== HOOK END ===\\n"))
try:
    import fcntl
    fd = os.open(os.environ.get("GEMINI_HOOK_STAMP_LOG", ""), os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    try:
        # A short, bounded wait for the lock: a hook never hangs on the write of another hook.
        deadline = time.time() + 2
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError:
                if time.time() >= deadline:
                    break
                time.sleep(0.005)
        view = memoryview(block)
        while len(view):
            view = view[os.write(fd, view):]
    finally:
        os.close(fd)
except Exception:
    pass
sys.stdout.write(json.dumps(data))
PY
)"

if [ -z "\$payload" ]; then
  # The stamp step failed (no python3, or it crashed): keep the evidence anyway, the raw native
  # PAYLOAD in a block with no STAMP line. printf, never echo: an xpg_echo or /bin/sh echo would
  # expand backslashes and break the byte-exact PAYLOAD.
  {
    echo "=== HOOK START ==="
    echo "DATE: \$HOOK_DATE"
    echo "HOOK: \$HOOK_EVENT"
    printf 'ARGS: %s\\n' "\$HOOK_ARGS"
    printf 'PAYLOAD: %s\\n' "\$raw_payload"
    echo "HOOK_ENV:"
    for key in ANTIGRAVITY_CONVERSATION_ID __CFBundleIdentifier ANTIGRAVITY_VSCODE_HOST AGY_ENABLE_HUB CURSOR_SPAWNED_BY_EXTENSION_ID TERM_PROGRAM; do
      value="\$(printenv "\$key" 2>/dev/null)"
      if [ -n "\$value" ]; then printf '%s=%s\\n' "\$key" "\$value"; fi
    done
    echo "=== HOOK END ==="
  } >> "\$DEBUG_LOG"
fi

# The shared forwarder is synchronous (including all targets/retries), so EXIT cleanup runs only
# after its owned requests finish. SIGKILL leftovers receive bounded stale cleanup on a later hook.
cleanup_agy_producer_receipt() {
  ORCHESTRA_AGY_PRODUCER_PAYLOAD="\$payload" python3 - <<'PY' 2>/dev/null
import json, os, re, stat, tempfile
try:
    value = json.loads(os.environ.get("ORCHESTRA_AGY_PRODUCER_PAYLOAD", "{}"))
    file = value.get("agy_hook_producer", {}).get("receipt_path", "")
    directory = os.path.dirname(file)
    if os.path.dirname(directory) != os.path.realpath(tempfile.gettempdir()) or not re.fullmatch(r"orchestra-agy-producer-[0-9a-f]{32}", os.path.basename(directory)) or os.path.basename(file) != "receipt.json":
        raise ValueError("path")
    ds, st = os.lstat(directory), os.lstat(file)
    if not stat.S_ISDIR(ds.st_mode) or ds.st_uid != os.getuid() or stat.S_IMODE(ds.st_mode) != 0o700 or not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_nlink != 1 or stat.S_IMODE(st.st_mode) != 0o600:
        raise ValueError("custody")
    os.unlink(file); os.rmdir(directory)
except Exception: pass
PY
}
trap cleanup_agy_producer_receipt EXIT
trap 'exit 0' HUP INT TERM

${forwarder}

# agy hooks must return valid protojson on stdout (not legacy {"ok": true}).
case "\$HOOK_EVENT" in
  PreToolUse)
    echo '{"decision":"allow"}'
    ;;
  *)
    echo '{}'
    ;;
esac
exit 0
`;
}

function geminiHookScriptHasSummarizerGuard(scriptText) {
  if (typeof scriptText !== 'string') return false;
  const guard = scriptText.indexOf('if [ "${ORCHESTRA_SUMMARIZER:-}" = "1" ]; then');
  const debug = scriptText.indexOf('DEBUG_LOG=');
  return guard >= 0 && debug > guard;
}

/**
 * The behaviour version of an installed agy hook script (see AGY_HOOK_SCRIPT_VERSION), or null when the
 * text is not an Orchestra agy hook script: no shebang, or no gemini forwarder (its event endpoint and
 * its API-base variable). A marked script states its version; an unmarked one is read by content: no
 * STAMP line writer is 1, a STAMP writer without the hook-debug lock is 2, both is 3.
 *
 * @param {string} text
 * @returns {{ version: number, marked: boolean } | null}
 */
function agyHookScriptVersion(text) {
  if (typeof text !== 'string' || !text.startsWith('#!')) return null;
  if (!text.includes('/api/gemini-hooks/event') || !text.includes('GEMINI_HOOK_API_BASE')) return null;
  const marked = AGY_HOOK_SCRIPT_VERSION_RE.exec(text);
  if (marked) return { version: Number(marked[1]), marked: true };
  if (!text.includes('STAMP: ')) return { version: 1, marked: false };
  if (!text.includes('fcntl.flock')) return { version: 2, marked: false };
  return { version: 3, marked: false };
}

module.exports = {
  AGY_HOOK_SCRIPT_VERSION,
  agyHookScriptVersion,
  getGeminiTaskAppHookScript,
  geminiHookScriptHasSummarizerGuard,
};
