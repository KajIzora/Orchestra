const { buildHookForwarderBlock } = require('./hook_forwarder');
const { OTEL_PATH } = require('./claude_tool_decision');

/** Bash forwarder posted to Orchestra by Claude Code hooks (local or remote). */
function getClaudeTaskAppHookScript() {
  const forwarder = buildHookForwarderBlock({
    envApiBase: 'CLAUDE_HOOK_API_BASE',
    envToken: 'CLAUDE_HOOK_TOKEN',
    envRemoteHost: 'CLAUDE_HOOK_REMOTE_HOST',
    tokenField: 'claude',
    endpoint: '/api/claude-hooks/event',
    header: 'X-Claude-Hook-Token',
    configEndpoint: '/api/claude-hooks/config',
  });
  return `#!/bin/bash
set +e
# Claude invokes its headers helper without hook stdin. Handle it before reading a hook body.
if [ "\${1:-}" = "--otel-headers" ]; then
  python3 - "\${2:-}" "\${3:-}" "\${4:-}" <<'ORCHESTRA_OTEL_HEADERS'
import json, os, sys
from urllib.parse import urlsplit

def loopback_base(value):
    try:
        parsed = urlsplit(value)
        if (parsed.scheme != "http" or parsed.hostname not in ("127.0.0.1", "localhost", "::1")
                or parsed.username or parsed.password or parsed.path not in ("", "/")
                or parsed.query or parsed.fragment):
            return None
        host = "[::1]" if parsed.hostname == "::1" else parsed.hostname
        port = parsed.port or 80
        return "http://" + host + (":" + str(port) if port != 80 else "")
    except (ValueError, TypeError):
        return None

def remote_token(file, selected, remote_host):
    try:
        with open(file, encoding="utf-8") as handle:
            config = json.load(handle)
        targets = config.get("targets", [config])
        if not isinstance(targets, list):
            return None
        matches = []
        for target in targets:
            if not isinstance(target, dict):
                continue
            host, port = target.get("host"), target.get("port")
            if host not in ("127.0.0.1", "localhost", "::1", "[::1]") or type(port) is not int or not 0 < port < 65536:
                continue
            host = "[::1]" if host == "::1" else host
            if loopback_base("http://" + host + ":" + str(port)) == selected:
                matches.append(target)
        if len(matches) != 1 or matches[0].get("remote_host") != remote_host:
            return None
        tokens = matches[0].get("tokens")
        return tokens.get("claude") if isinstance(tokens, dict) else None
    except (OSError, ValueError, AttributeError, TypeError):
        return None

def headers():
    env = os.environ
    configured = loopback_base(sys.argv[1])
    override = env.get("CLAUDE_HOOK_API_BASE", "")
    selected = loopback_base(override) if override else configured
    remote_host = sys.argv[3]
    host_override = env.get("CLAUDE_HOOK_REMOTE_HOST", "")
    if not selected or (host_override and host_override != remote_host):
        return None
    # The native helper applies to every HTTP exporter. Withhold our credential unless only
    # this exact local logs destination can receive it, including after project/host overrides.
    required = {
        "CLAUDE_CODE_ENABLE_TELEMETRY": "1", "OTEL_LOGS_EXPORTER": "otlp",
        "OTEL_METRICS_EXPORTER": "none", "OTEL_TRACES_EXPORTER": "none",
        "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL": "http/json",
        "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT": selected + ${JSON.stringify(OTEL_PATH)},
        "OTEL_LOG_USER_PROMPTS": "0", "OTEL_LOG_ASSISTANT_RESPONSES": "0",
        "OTEL_LOG_TOOL_DETAILS": "0", "OTEL_LOG_TOOL_CONTENT": "0", "OTEL_LOG_RAW_API_BODIES": "0",
    }
    if any(env.get(key) != value for key, value in required.items()):
        return None
    if env.get("BETA_TRACING_ENDPOINT", "") or any(key.startswith("ANT_OTEL_") and value for key, value in env.items()):
        return None
    for key in ("ENABLE_BETA_TRACING_DETAILED", "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA", "ENABLE_ENHANCED_TELEMETRY_BETA"):
        if env.get(key, "").lower() not in ("", "0", "false"):
            return None
    if remote_host:
        # The remote hook config already holds per-instance credentials. Select exactly
        # this tunnel and remote host; never fall back to another target or legacy token.
        token = remote_token(sys.argv[2], selected, remote_host)
        if env.get("CLAUDE_HOOK_TOKEN", "") and env["CLAUDE_HOOK_TOKEN"] != token:
            return None
    elif override and (selected != configured or env.get("CLAUDE_HOOK_TOKEN", "")):
        # A different task target must supply its own token; never fall back to the configured
        # instance. An explicit same-base launch can use its already-bound token file.
        token = env.get("CLAUDE_HOOK_TOKEN", "")
    else:
        try:
            with open(sys.argv[2], encoding="utf-8") as handle:
                token = json.load(handle).get("claude", "")
        except (OSError, ValueError, AttributeError):
            return None
    if not isinstance(token, str) or not token or any(ord(c) < 33 or ord(c) > 126 for c in token):
        return None
    return {"x-claude-hook-token": token}

result = headers()
print(json.dumps(result or {}))
if result is None:
    print("Orchestra approval headers withheld: incompatible telemetry target/configuration or missing selected-instance token.", file=sys.stderr)
    sys.exit(1)
ORCHESTRA_OTEL_HEADERS
  exit $?
fi
payload="$(cat)"

${forwarder}
exit 0
`;
}

function getSealedClaudeTaskAppHookScript({ apiBase, token, remoteHost, logsExporter = 'otlp' }) {
  if (!['otlp', 'console,otlp'].includes(logsExporter)) throw new Error('Unsupported private Claude logs exporter');
  const base = String(apiBase || '').trim().replace(/\/$/, '');
  const secret = String(token || '').trim();
  const host = String(remoteHost || '').trim();
  const forwarder = buildHookForwarderBlock({
    envApiBase: 'CLAUDE_HOOK_API_BASE', envToken: 'CLAUDE_HOOK_TOKEN',
    envRemoteHost: 'CLAUDE_HOOK_REMOTE_HOST', tokenField: 'claude',
    endpoint: '/api/claude-hooks/event', header: 'X-Claude-Hook-Token',
    configEndpoint: '/api/claude-hooks/config', fixedApiBase: base, fixedToken: secret,
    fixedRemoteHost: host,
  });
  return `#!/bin/bash
set +e
if [ "\${1:-}" = "--otel-headers" ]; then
  python3 - <<'ORCHESTRA_OTEL_HEADERS'
import json, os, sys
BASE = ${JSON.stringify(base)}
TOKEN = ${JSON.stringify(secret)}
REMOTE_HOST = ${JSON.stringify(host)}
required = {
  "CLAUDE_CODE_ENABLE_TELEMETRY":"1", "OTEL_LOGS_EXPORTER":${JSON.stringify(logsExporter)},
  "OTEL_METRICS_EXPORTER":"none", "OTEL_TRACES_EXPORTER":"none",
  "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL":"http/json",
  "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT":BASE + ${JSON.stringify(OTEL_PATH)},
  "OTEL_LOG_USER_PROMPTS":"0", "OTEL_LOG_ASSISTANT_RESPONSES":"0",
  "OTEL_LOG_TOOL_DETAILS":"0", "OTEL_LOG_TOOL_CONTENT":"0", "OTEL_LOG_RAW_API_BODIES":"0",
}
env = os.environ
ok = all(env.get(k) == v for k, v in required.items())
ok = ok and not env.get("BETA_TRACING_ENDPOINT", "")
ok = ok and not any(k.startswith("ANT_OTEL_") and v for k, v in env.items())
ok = ok and env.get("CLAUDE_HOOK_API_BASE", BASE).rstrip("/") == BASE
ok = ok and env.get("CLAUDE_HOOK_REMOTE_HOST", REMOTE_HOST) == REMOTE_HOST
if ok:
    print(json.dumps({"x-claude-hook-token": TOKEN}))
else:
    print("{}")
    print("Orchestra approval headers withheld: sealed target or host mismatch.", file=sys.stderr)
    sys.exit(1)
ORCHESTRA_OTEL_HEADERS
  exit $?
fi
payload="$(cat)"
${forwarder}
exit 0
`;
}

module.exports = {
  getClaudeTaskAppHookScript,
  getSealedClaudeTaskAppHookScript,
};
