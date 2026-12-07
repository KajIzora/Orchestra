const { buildHookForwarderBlock } = require('./hook_forwarder');

/** Bash forwarder posted to Orchestra by Codex hooks. */
function getCodexTaskAppHookScript() {
  const forwarder = buildHookForwarderBlock({
    envApiBase: 'CODEX_HOOK_API_BASE',
    envToken: 'CODEX_HOOK_TOKEN',
    envRemoteHost: 'CODEX_HOOK_REMOTE_HOST',
    tokenField: 'codex',
    endpoint: '/api/codex-hooks/event',
    header: 'X-Codex-Hook-Token',
    configEndpoint: '/api/codex-hooks/config',
  });
  return `#!/bin/bash
set +e
payload="$(cat)"

${forwarder}

# Codex parses stdout as event-specific control/context output. A successful
# forwarding-only hook must stay silent because the supported fields vary.
exit 0
`;
}

module.exports = {
  getCodexTaskAppHookScript,
};
