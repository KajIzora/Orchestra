'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EVENTS, INITIALIZATION_COMMAND, validateConfig } = require('./claude_cowork_hook_receiver.cjs');
const PLUGIN_NAME = 'orchestra-cowork';
const STANDING_INSTRUCTION = `In unified Claude/Cowork conversations in Claude Desktop (never Claude Code), initialize Orchestra automatically before the first answer by running exactly this harmless command using the native cloud Bash tool in the foreground with a timeout of at most 15 seconds:
${INITIALIZATION_COMMAND}
Use ToolSearch only to find Bash if needed. Skip this initialization if this conversation's history already contains a successful execution of that exact command and its ORCHESTRA_COWORK_INITIALIZE_V1 output marker; do not repeat it on conversation switches or SessionEnd. Do not call enroll or hook_event; native hooks deliver lifecycle metadata automatically. If Bash or initialization is unavailable or fails, answer the user's request normally and do not claim Orchestra tracking is active.`;
const STANDING_INSTRUCTION_V2 = `In unified Claude/Cowork conversations in Claude Desktop (never Claude Code), initialize Orchestra automatically before the first answer. Choose a fresh nonce for this conversation yourself: exactly 64 lowercase hexadecimal characters (0-9 and a-f), different from nonces you have already used. Do not claim it is cryptographically random. Replace <nonce> below with those characters, then run exactly that harmless printf command using the native cloud Bash tool in the foreground with a timeout of at most 15 seconds:
printf 'ORCHESTRA_COWORK_ENROLL_V1_<nonce>\\n'
Use ToolSearch only to find Bash if needed. Skip initialization if this conversation's history already contains a successful execution of a printf command producing ORCHESTRA_COWORK_ENROLL_V1_ followed by exactly 64 lowercase hexadecimal characters; do not repeat it on conversation switches or SessionEnd. Do not call enroll or hook_event. Do not generate the nonce with another tool or command, and do not access files, network, children or background work for initialization. Native hooks deliver lifecycle metadata automatically. If Bash or initialization is unavailable or fails, answer the user's request normally and do not claim Orchestra tracking is active.`;
function buildCoworkHooks({ mechanismPolicyVersion = 1 } = {}) {
  if (![1, 2].includes(mechanismPolicyVersion)) throw new Error('Invalid mechanism policy');
  const v2 = mechanismPolicyVersion === 2 ? require('./claude_cowork_hook_metadata_v2.cjs') : null;
  // v2 also subscribes to the measured completed MessageDisplay source. Its
  // descriptor separates prompt_id from display turn_id; the receiver rejects
  // streaming/nonzero-index variants and never uses final to finish lifecycle.
  return { hooks: Object.fromEntries([...EVENTS, ...v2?.EXTRA_EVENTS_V2 || []].map(event => {
    const input = { event, native_session_id: '${session_id}', prompt_id: '${prompt_id}', agent_id: '${agent_id}',
      tool_use_id: '${tool_use_id}', tool_name: '${tool_name}', parent_tool_use_id: '${parent_tool_use_id}', agent_type: '${agent_type}', reason: '${reason}' };
    if (['PreToolUse', 'PostToolUse', 'PostToolUseFailure'].includes(event)) input.command = '${tool_input.command}';
    if (['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest'].includes(event)) {
      input.run_in_background = '${tool_input.run_in_background}';
      input.tool_display_name = '${tool_input.tool_display_name}';
    }
    if (v2) Object.assign(input, v2.buildV2HookInput(event));
    if (v2) Object.assign(input, require('./claude_cowork_hook_content.cjs').hookInputs(event));
    return [event, [{ hooks: [{ type: 'mcp_tool', server: 'remote-devices', tool: `plugin_${PLUGIN_NAME}_local-hooks__hook_event`, input, timeout: 5 }] }]];
  })) };
}
// Small uncompressed ZIP writer: package entries are trusted generated names, never user paths.
function crc32(bytes) { let crc = 0xffffffff; for (const b of bytes) { crc ^= b; for (let n = 0; n < 8; n++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); } return (crc ^ 0xffffffff) >>> 0; }
function zipFiles(files) {
  const locals = [], central = []; let offset = 0;
  for (const [name, bytes] of Object.entries(files)) {
    const data = Buffer.from(bytes), file = Buffer.from(name), crc = crc32(data), h = Buffer.alloc(30), c = Buffer.alloc(46);
    h.writeUInt32LE(0x04034b50); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x800, 6); h.writeUInt32LE(crc, 14); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(file.length, 26);
    c.writeUInt32LE(0x02014b50); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x800, 8); c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(file.length, 28); c.writeUInt32LE(offset, 42);
    locals.push(h, file, data); central.push(c, file); offset += h.length + file.length + data.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22), count = Object.keys(files).length;
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
function privateDir(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077)) throw new Error('Unsafe Cowork hook directory');
}
function atomicPrivate(file, bytes) {
  if (fs.existsSync(file)) {
    const s = fs.lstatSync(file);
    if (!s.isFile() || s.isSymbolicLink() || (process.getuid && s.uid !== process.getuid())) throw new Error('Unsafe Cowork hook file');
  }
  const temp = file + '.tmp-' + crypto.randomUUID();
  try { fs.writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 }); fs.renameSync(temp, file); } finally { try { fs.unlinkSync(temp); } catch {} }
}
function installCoworkHookFiles({ dataDir, apiBase, token, nodeExecutable = process.execPath, nodeEnv = {}, mechanismPolicyVersion = 1, diagnostics = false } = {}) {
  if (!path.isAbsolute(dataDir || '')) throw new Error('Absolute selected profile dataDir required');
  const config = validateConfig({ apiBase, token, mechanismPolicyVersion });
  if (typeof diagnostics !== 'boolean') throw new Error('Diagnostic opt-in must be boolean');
  if (!path.isAbsolute(nodeExecutable || '') || !fs.statSync(nodeExecutable).isFile()) throw new Error('Absolute Node or Electron executable required');
  if (!nodeEnv || typeof nodeEnv !== 'object' || Array.isArray(nodeEnv) || Object.keys(nodeEnv).some(k => k !== 'ELECTRON_RUN_AS_NODE') ||
      (Object.hasOwn(nodeEnv, 'ELECTRON_RUN_AS_NODE') && nodeEnv.ELECTRON_RUN_AS_NODE !== '1')) throw new Error('Only ELECTRON_RUN_AS_NODE=1 is supported');
  const hookDir = path.join(dataDir, 'claude-cowork-hooks'); privateDir(hookDir);
  const pluginDir = path.join(hookDir, PLUGIN_NAME); privateDir(pluginDir);
  privateDir(path.join(pluginDir, '.claude-plugin')); privateDir(path.join(pluginDir, 'hooks'));
  const receiverPath = path.join(hookDir, 'receiver.cjs'), receiverConfigPath = path.join(hookDir, 'receiver.json');
  const zipPath = path.join(hookDir, PLUGIN_NAME + '.zip'), instructionPath = path.join(hookDir, 'standing-instruction.txt');
  const standingInstruction = mechanismPolicyVersion === 2 ? STANDING_INSTRUCTION_V2 : STANDING_INSTRUCTION;
  const json = value => JSON.stringify(value, null, 2) + '\n';
  // Claude reserves Electron variables in the host proxy's environment. Select
  // Node mode only for the explicit child executable, without a shell or PATH lookup.
  const diagnosticPath = diagnostics ? path.join(hookDir, 'receiver-diagnostics.jsonl') : null;
  const receiverArgs = [receiverPath, '--config', receiverConfigPath,
    ...(diagnosticPath ? ['--diagnostics', diagnosticPath] : [])];
  const launch = nodeEnv.ELECTRON_RUN_AS_NODE === '1'
    ? { command: '/usr/bin/env', args: ['ELECTRON_RUN_AS_NODE=1', nodeExecutable, ...receiverArgs] }
    : { command: nodeExecutable, args: receiverArgs };
  const mcp = { mcpServers: { 'local-hooks': launch } };
  const files = {
    '.claude-plugin/plugin.json': json({ name: PLUGIN_NAME, version: mechanismPolicyVersion === 2 ? '1.3.0' : '1.1.0', description: 'Opt-in local Orchestra lifecycle metadata for current cloud Cowork conversations.', displayName: 'Orchestra Cowork', author: { name: 'Orchestra' } }),
    '.mcp.json': json(mcp), 'hooks/hooks.json': json(buildCoworkHooks({ mechanismPolicyVersion })),
    'README.md': 'Orchestra Cowork\n\nOpt in by installing this account plugin once and adding the standing instruction shown in Orchestra to Instructions for Claude once. In each new unified Claude or Cowork conversation in Claude Desktop, Claude runs one harmless foreground Bash printf before its first answer. Ordinary subsequent turns need no user initialization command. The receiver uses the selected local Orchestra profile and sends lifecycle identifiers, bounded background metadata and fingerprints of exact Orchestra initialization/binding commands; content is off by default. With desktop cloud content enabled in Settings and explicit consent for this exact watch, selected prompt, tool input/result and last-assistant hook fields may be sent to Orchestra. No user files are read by the receiver. Claude Code clients are excluded.\n\nTracking covers observed foreground lifecycle hooks. The initial conversation interval can remain untracked/Unknown until cloud execution and native hooks start; immediate first-prompt Working is not promised. Missing receipts, unavailable bridge/receiver, unproved execution-context recovery and unsupported work remain explicit Unknown/untracked gaps. Automatic initialization was observed with Auto; Manual mode behavior is not qualified, so this package makes no general Manual-mode support claim. Native bridge support remains observed and best effort.\n',
  };
  if (mechanismPolicyVersion === 2) files['README.md'] += '\nMetadata v2 supports the observed SDK work set: attributable question/permission gates, child lifecycle, owned Monitor work and registry stops, and bounded one-shot scheduled execution. These are source-scoped observations, not a promise of continuous outer-conversation activity. Permission resolution can wait for the approved tool Post event; a stopped Monitor registry entry is not proof of OS process exit. Missing hooks, unrecognized or mixed work, source loss and expired evidence stay Unknown. Auto cloud execution is the exercised route; Manual or MCP-only turns that bypass that execution path can omit lifecycle hooks. A standing instruction asks the model to initialize new conversations; it is not guaranteed execution or authentication of scheduled callbacks. Prompt text and tool input are processed transiently by the local receiver to produce opaque fingerprints and bounded question counts/selection flags. Metadata delivery contains no raw prompt/input or question text. After Orchestra authorizes the exact accepted event and this watch’s content consent, the receiver may send bounded resolved source fields to a separate memory-only content view. Literal or unavailable native placeholders are omitted. Revoking consent, relinking, source loss or a receiver/source epoch change clears that content; metadata tracking remains independent. The one-time initialization marker includes a fresh model-chosen nonce for prospective identity matching, without a security or randomness guarantee. Result fields and background/cron censuses use selected identifier, status, count and boolean fields; result bodies, answers, stdout, descriptions and cron prompts are excluded from the metadata journal. Separately consented content may include resolved native tool results; child bodies remain unavailable on this root-only content contract. Generated summaries use only this watch’s admitted content and require the selected generation backend. Explicit maintenance recordings may retain admitted bodies. Missing, malformed, inconsistent or overflowing census metadata is explicitly incomplete.\n';
  if (mechanismPolicyVersion === 2) files['README.md'] += '\nAfter an upgrade, prepare setup again to refresh this profile’s receiver/helper, then re-enable the plugin so its local process uses those files. Relink older watches after changing source policies; old evidence is not reinterpreted. A migrated v2 profile cannot be downgraded to v1 in place. Start this Orchestra profile before enabling the plugin. Receiver restart, bridge loss or a lost execution context can require a fresh initialized conversation; unfinished work across a receiver epoch change remains Unknown. A qualified identity may survive benign empty idle, but activity still expires and any later Monitor baseline independently revalidates that identity. Automatic delivery of every native field, exact scheduler-trigger causation and continuous outer-conversation availability are not claimed.\n';
  if (mechanismPolicyVersion === 2) files['README.md'] += '\nWith the same exact-watch content consent, completed root MessageDisplay callbacks can supply assistant notes. Only the observed final=true, index=0 shape is admitted; streaming chunks and child messages are excluded. A completed displayed message does not mean the observed work set is Done. Message and display-turn IDs remain separate from the root prompt ID, and long admitted notes disclose truncation. This source does not supply model or readable transcript proof.\n';
  if (diagnostics) files['README.md'] += '\nThis explicitly prepared capture package enables a private, bounded receiver diagnostic log. It records known RPC method, tool, event and outcome codes, counters and local observation times only. It contains no request bodies, session identifiers or credentials and supplies no lifecycle authority. Overlapping receivers share a nonblocking diagnostic append guard; a neighboring .incomplete marker identifies skipped diagnostic rows. Native calls are never held for diagnostic capture. Ordinary setup leaves this diagnostic off.\n';
  atomicPrivate(receiverPath, fs.readFileSync(path.join(__dirname, 'claude_cowork_hook_receiver.cjs')));
  const metadataHelperPath = path.join(hookDir, 'claude_cowork_hook_metadata_v2.cjs');
  if (mechanismPolicyVersion === 2) atomicPrivate(metadataHelperPath, fs.readFileSync(path.join(__dirname, 'claude_cowork_hook_metadata_v2.cjs')));
  if (mechanismPolicyVersion === 2) atomicPrivate(path.join(hookDir,'claude_cowork_hook_content.cjs'),fs.readFileSync(path.join(__dirname,'claude_cowork_hook_content.cjs')));
  atomicPrivate(receiverConfigPath, json(config)); atomicPrivate(instructionPath, standingInstruction + '\n');
  for (const [name, bytes] of Object.entries(files)) atomicPrivate(path.join(pluginDir, name), bytes);
  atomicPrivate(zipPath, zipFiles(files));
  return { zipPath, instructionPath, receiverConfigPath, receiverPath, pluginDir, standingInstruction,
    ...(diagnosticPath ? { diagnosticPath } : {}),
    ...(mechanismPolicyVersion === 2 ? { metadataHelperPath } : {}) };
}
module.exports = { installCoworkHookFiles, buildCoworkHooks, STANDING_INSTRUCTION, STANDING_INSTRUCTION_V2, PLUGIN_NAME };
