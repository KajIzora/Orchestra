'use strict';

/*
 * codex_hook_trust_install.js — recording Codex's trust for Orchestra's own hooks when the user clicks
 * Install (Kaj's decision, 2026-10-16).
 *
 * Codex runs a hook only when config.toml holds `[hooks.state."<key>"] trusted_hash = "<hash>"` matching
 * that hook's current definition. Without it the codex TUI asks "Hooks need review", and an app-server
 * with no prompt (Codex Desktop's remote project over SSH) runs without the hooks, so Orchestra sees
 * nothing. The Install click is the user's consent: after installing, this records trust for exactly the
 * hooks whose command is Orchestra's installed forwarder script, using the hashes the host's own codex
 * reports (app-server `hooks/list`), version-checked config/batchWrite and a confirming list. Other hooks' trust is never touched.
 *
 * One python program does the work on the host that owns the config: locally through python3, remotely
 * through the shared SSH runner (one command). It finds that host's codex binary, starts `codex
 * app-server`, asks `hooks/list`, writes only missing trust hashes with the native expectedVersion API and
 * prints one JSON result line. The local writer in lib/codex_hook_trust.js (blocking spawn, loose hook
 * match) remains for the test scripts.
 */

const { execFile } = require('node:child_process');

const TRUST_PY = String.raw`
import base64, json, os, select, shutil, subprocess, sys, time
A = json.loads(base64.b64decode('__ARGS__').decode())
home = os.path.expanduser('~')
cfg = os.path.join(home, '.codex', 'config.toml')
script = os.path.join(home, '.codex', 'hooks', 'task-app-codex-hook.sh')
out = {'ok': False, 'trusted': [], 'already_trusted': [], 'verified': False, 'codex_bin': None, 'error': None, 'write_method': None}
def find_codex():
    for c in [shutil.which('codex'), os.path.join(home, '.local', 'bin', 'codex'), '/opt/homebrew/bin/codex', '/usr/local/bin/codex',
              '/Applications/ChatGPT.app/Contents/Resources/codex', '/Applications/Codex.app/Contents/Resources/codex']:
        if c and os.path.isfile(c) and os.access(c, os.X_OK):
            return c
    return None
class Rpc:
    def __init__(self, binp):
        self.p = subprocess.Popen([binp, 'app-server'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, cwd=home)
        self.buf = b''
        self.rid = 0
        self.deadline = time.monotonic() + min(25, max(1, float(A.get('timeout_s', 25))))
    def send(self, msg):
        self.p.stdin.write((json.dumps(msg) + '\n').encode()); self.p.stdin.flush()
    def call(self, method, params):
        self.rid += 1
        rid = self.rid
        self.send({'jsonrpc': '2.0', 'id': rid, 'method': method, 'params': params})
        while time.monotonic() < self.deadline:
            while b'\n' in self.buf:
                line, self.buf = self.buf.split(b'\n', 1)
                try: msg = json.loads(line)
                except Exception: continue
                if msg.get('id') != rid: continue
                if 'error' in msg:
                    raise RuntimeError(method + ' refused; trust not recorded (unsupported API or config version conflict)')
                if 'result' not in msg: raise RuntimeError(method + ' returned no result')
                return msg['result']
            ready, _, _ = select.select([self.p.stdout], [], [], 0.2)
            if ready:
                chunk = os.read(self.p.stdout.fileno(), 65536)
                if not chunk: raise RuntimeError(method + ' disconnected')
                self.buf += chunk
                if len(self.buf) > 4 * 1024 * 1024: raise RuntimeError('Codex trust RPC response too large')
        raise RuntimeError(method + ' timed out')
    def close(self):
        try: self.p.kill()
        except Exception: pass
        try: self.p.wait(timeout=2)
        except Exception: pass

def owned_hooks(rpc):
    result = rpc.call('hooks/list', {})
    data = result.get('data') if isinstance(result, dict) else None
    if not isinstance(data, list): raise RuntimeError('hooks/list unsupported result')
    mine = []
    for group in data:
        if not isinstance(group, dict) or not isinstance(group.get('hooks'), list): raise RuntimeError('hooks/list malformed group')
        for h in group['hooks']:
            if not isinstance(h, dict): raise RuntimeError('hooks/list malformed hook')
            if h.get('command') != script or h.get('sourcePath') != cfg: continue
            for key in ('key', 'currentHash'):
                value = h.get(key)
                if not isinstance(value, str) or not value or len(value) > 4096 or any(ord(c) < 32 for c in value):
                    raise RuntimeError('owned hook identity malformed')
            mine.append(h)
    if not mine or len(mine) > 128 or len({h['key'] for h in mine}) != len(mine): raise RuntimeError('Codex reports no unambiguous installed Orchestra hooks')
    return mine

rpc = None
try:
    binp = find_codex()
    if not binp: raise RuntimeError('no codex binary found on this host')
    out['codex_bin'] = binp
    rpc = Rpc(binp)
    rpc.call('initialize', {'clientInfo': {'name': 'orchestra-hook-trust', 'version': '1.0.0'}, 'capabilities': {'experimentalApi': True}})
    rpc.send({'jsonrpc': '2.0', 'method': 'initialized', 'params': {}})
    mine = owned_hooks(rpc)
    out['already_trusted'] = [h['key'] for h in mine if h.get('trustStatus') == 'trusted']
    need = [h for h in mine if h.get('trustStatus') != 'trusted']
    if need:
        config = rpc.call('config/read', {'includeLayers': True})
        layers = config.get('layers') if isinstance(config, dict) else None
        if not isinstance(layers, list): raise RuntimeError('config/read did not provide versioned layers; approve hooks manually')
        user = [layer for layer in layers if isinstance(layer, dict) and isinstance(layer.get('name'), dict)
                and layer['name'].get('type') == 'user' and layer['name'].get('file') == cfg and layer['name'].get('profile') is None]
        if len(user) != 1 or user[0].get('disabledReason') is not None or not isinstance(user[0].get('version'), str) or not user[0]['version']:
            raise RuntimeError('exact user config version unavailable; approve hooks manually')
        edits = [{'keyPath': 'hooks.state.' + json.dumps(h['key'], ensure_ascii=False) + '.trusted_hash',
                  'value': h['currentHash'], 'mergeStrategy': 'upsert'} for h in need]
        written = rpc.call('config/batchWrite', {'edits': edits, 'expectedVersion': user[0]['version'], 'filePath': cfg, 'reloadUserConfig': False})
        if not isinstance(written, dict) or written.get('status') != 'ok' or written.get('filePath') != cfg or not isinstance(written.get('version'), str) or not written['version']:
            raise RuntimeError('config/batchWrite did not confirm exact user file; approve hooks manually')
        out['write_method'] = 'config/batchWrite'
        out['trusted'] = [h['key'] for h in need]
    after = owned_hooks(rpc)
    wanted = {h['key']: h['currentHash'] for h in mine}
    out['verified'] = len(after) == len(wanted) and all(h['key'] in wanted and h['currentHash'] == wanted[h['key']] and h.get('trustStatus') == 'trusted' for h in after)
    out['ok'] = out['verified']
    if not out['verified']: out['error'] = 'Codex did not confirm the same Orchestra hook definitions as trusted'
except Exception as e:
    out['error'] = str(e)[:300]
finally:
    if rpc: rpc.close()
print(json.dumps(out))
`;
function buildTrustCommand(args = {}) {
  const encoded = Buffer.from(JSON.stringify({ timeout_s: 25, ...args })).toString('base64');
  return TRUST_PY.replace('__ARGS__', encoded);
}

function parseTrustOutput(raw) {
  const lines = String(raw || '').trim().split('\n').filter(Boolean);
  try {
    const value = JSON.parse(lines[lines.length - 1] || '');
    if (value && typeof value === 'object' && typeof value.ok === 'boolean') return value;
  } catch { /* malformed */ }
  return { ok: false, trusted: [], already_trusted: [], verified: false, error: 'no result from the trust step' };
}

/** Record Codex trust for Orchestra's installed hooks on this Mac. */
function trustLocalCodexHooks({ timeoutMs = 60000, execFileImpl = execFile } = {}) {
  return new Promise((resolve) => {
    execFileImpl('python3', ['-c', buildTrustCommand()], { timeout: timeoutMs, maxBuffer: 4 << 20 }, (err, stdout) => {
      const parsed = parseTrustOutput(stdout);
      if (err && !parsed.error) parsed.error = err.message;
      resolve(parsed);
    });
  });
}

module.exports = { trustLocalCodexHooks, buildTrustCommand, parseTrustOutput, TRUST_PY };
