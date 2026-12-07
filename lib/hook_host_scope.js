'use strict';

/*
 * hook_host_scope.js — which MACHINE a hook event, hook-store snapshot, picker row or watch
 * binding belongs to (SSH host/source isolation for the Claude, Codex and Cursor hook stores).
 *
 * Orchestra watches agents on this Mac and on named SSH hosts at the same time. Native ids
 * (Claude/Codex session ids, Cursor conversation ids) and transcript paths are only unique on ONE
 * machine: a copied home directory, a synced project or two users named alike can make them
 * byte-identical across machines. So a hook from host A must never complete, resume, gate or
 * overwrite a watch (or a store row) bound to host B — ids alone are not a binding.
 *
 * A scope names the machine:
 *   ''            this Mac (local)
 *   'ssh:<host>'  that SSH host, spelled exactly as the project remote row spells it
 *   'ssh:'        a remote whose host was never recorded (legacy / malformed)
 *
 * Where the machine comes from:
 *   - hook bodies and store snapshots: `remote_host`, stamped by every current remote forwarder
 *     (the sealed fixedRemoteHost, or the targets[] remote_host of the remote config.json); Cursor
 *     remote bodies also carry source:'ssh' + host (remote script and the remote-log poll);
 *   - watches and picker rows: source:'ssh' + host (normalizeWatchTracking / normalizeCursorTracking).
 *
 * BACKWARD-COMPATIBILITY RULE (one rule for every store and push path):
 *   1. source:'local' is local, whatever stray host field rides along. source:'ssh' names its
 *      host (host, else remote_host). Anything else names remote_host, else `host`: older remote
 *      Cursor scripts stamp host without remote_host, and banked recordings redact the source
 *      value but keep the host pseudonym.
 *   2. A body/snapshot that names no host at all is LOCAL evidence only. Before this rule such a
 *      hook could complete a local watch AND an ssh watch with the same id; the one producer of
 *      an unstamped remote hook is a pre-targets remote install, whose ssh watch still finishes
 *      from the remote transcript read (a hook reinstall restores the push path).
 *   3. An ssh watch with no recorded host (a malformed or banked Cursor binding — normalize drops
 *      such ide_agent watches) cannot name its machine, so it binds by elimination: the stores
 *      give it id-matching rows only when they ALL come from one machine; rows on two or more
 *      machines are ambiguous and it gets none. The push paths always skip it (the watch poller
 *      resolves it through the store instead).
 *   4. The hook stores are in-memory, so no stored hook-store entry predates this rule; local rows
 *      keep their bare legacy keys, only remote rows gain a scope prefix.
 */

const LOCAL_SCOPE = '';
const REMOTE_PREFIX = 'ssh:';
const UNKNOWN_REMOTE_SCOPE = REMOTE_PREFIX;

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function hostScopeOf(item) {
  if (!item || typeof item !== 'object') return LOCAL_SCOPE;
  if (item.source === 'local') return LOCAL_SCOPE;
  if (item.source === 'ssh') return REMOTE_PREFIX + (trimmed(item.host) || trimmed(item.remote_host));
  const remoteHost = trimmed(item.remote_host) || trimmed(item.host);
  return remoteHost ? REMOTE_PREFIX + remoteHost : LOCAL_SCOPE;
}

function isRemoteScope(scope) {
  return typeof scope === 'string' && scope.startsWith(REMOTE_PREFIX);
}

function isUnknownRemoteScope(scope) {
  return scope === UNKNOWN_REMOTE_SCOPE;
}

// Store map key. Local rows keep the bare legacy key; remote rows are prefixed by their machine,
// so equal ids from two machines can never share (and overwrite) one row.
function scopedKey(scope, key) {
  const k = typeof key === 'string' ? key : '';
  return scope ? `${scope}\u0000${k}` : k;
}

// Push-path binding test (one fresh event against one watch): the SAME named machine only. A
// legacy unknown-host ssh watch never binds here (rule 3).
function bindingAcceptsEvidence(binding, evidence) {
  const want = hostScopeOf(binding);
  if (isUnknownRemoteScope(want)) return false;
  return hostScopeOf(evidence) === want;
}

// Rule 3 by elimination: a set of machine scopes binds a legacy unknown-host ssh watch only when
// it holds exactly one machine.
function singleMachine(scopes) {
  return new Set(scopes).size === 1;
}

// Store-side row selection for one binding. `rows` are store rows that already matched the
// binding's native ids; this keeps only rows from the binding's machine (rule 3 for a legacy
// unknown-host ssh binding: all of them when they come from one machine, else none).
function rowsForBinding(rows, binding) {
  const list = Array.isArray(rows) ? rows : [];
  const want = hostScopeOf(binding);
  if (!isUnknownRemoteScope(want)) return list.filter((row) => hostScopeOf(row) === want);
  return singleMachine(list.map(hostScopeOf)) ? list : [];
}

module.exports = {
  LOCAL_SCOPE,
  UNKNOWN_REMOTE_SCOPE,
  hostScopeOf,
  isRemoteScope,
  isUnknownRemoteScope,
  scopedKey,
  bindingAcceptsEvidence,
  rowsForBinding,
  singleMachine,
};
