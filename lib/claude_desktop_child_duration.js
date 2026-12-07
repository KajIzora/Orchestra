'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { assertAllowedClaudeTranscriptPath } = require('./claude_tracker');
const { readOwnedNativeFile } = require('./claude_desktop_context_window_source');
const { desktopAsyncChildLaunch, desktopCancellationHookOwns, desktopCancellationWatch, desktopHandbackIdentity } = require('./claude_desktop_cancellation');
const { subagentIdentityFromBody } = require('./live_turn_normalizer');

const SOURCE = 'claude-desktop-native-child-task-notification';
const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const MAX_NOTICE_BYTES = 64 * 1024;
const SDK_VERSION = /^\d+\.\d+\.\d+$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const TRAILING_USAGE = /<usage><subagent_tokens>\d+<\/subagent_tokens><tool_uses>\d+<\/tool_uses><duration_ms>(0|[1-9]\d*)<\/duration_ms><\/usage>\s*<\/task-notification>\s*$/u;
const hash = value => createHash('sha256').update(value).digest('hex');

function candidate(watch, body, stopQuery, stopAt, callbackAt, hooks) {
  const notice = desktopHandbackIdentity(watch, body);
  const prompt = body?.prompt;
  if (notice?.status !== 'completed' || !path.isAbsolute(notice.outputFile)
    || typeof prompt !== 'string' || Buffer.byteLength(prompt) > MAX_NOTICE_BYTES
    || !UUID.test(stopQuery) || !UUID.test(body.prompt_id) || !Number.isSafeInteger(callbackAt) || callbackAt <= stopAt
    || body.manual === true || /<duration_ms>/u.test(prompt.slice(0, prompt.lastIndexOf('<duration_ms>')))) return null;
  const number = TRAILING_USAGE.exec(prompt)?.[1];
  const duration = number === undefined ? NaN : Number(number);
  if (!Number.isSafeInteger(duration)) return null;
  const linked = Date.parse(watch.linked_at);
  const launches = hooks.filter(({ body: launch, t_ms }) => {
    if (!Number.isSafeInteger(t_ms) || !(linked <= t_ms && t_ms < stopAt) || launch?.prompt_id !== stopQuery
      || (launch.promptId && launch.promptId !== stopQuery) || !desktopCancellationHookOwns(watch, launch)
      || subagentIdentityFromBody(launch) || launch.manual === true) return false;
    const agent = desktopAsyncChildLaunch(launch);
    return agent?.id === notice.id && agent.tool_use_id === notice.toolUseId && launch.tool_response.outputFile === notice.outputFile;
  });
  if (launches.length !== 1) return null;
  return { ...notice, duration, promptHash: hash(prompt), query: body.prompt_id, stopQuery, stopAt, callbackAt };
}

function nativeSnapshot(records, watch) {
  const own = record => record?.sessionId === watch.session_id && record.cwd === watch.workspace_path
    && record.entrypoint === 'claude-desktop' && record.isSidechain === false && UUID.test(record.uuid)
    && ['transcript_path', 'transcriptPath'].every(key => record[key] == null || record[key] === watch.transcript_path);
  const owned = records.filter(own);
  const graph = new Map(owned.map(record => [record.uuid, record]));
  return graph.size === owned.length ? { owned, graph } : null;
}

function nativeDuration({ owned, graph }, watch, notice) {
  const blocks = record => Array.isArray(record.message?.content) ? record.message.content : [];
  const calls = owned.filter(record => record.type === 'assistant' && record.message?.role === 'assistant'
    && blocks(record).some(block => block?.type === 'tool_use' && block.id === notice.toolUseId && block.name === 'Agent'));
  if (calls.length !== 1) return null;
  const [call] = calls;
  if (typeof call.version !== 'string' || !SDK_VERSION.test(call.version)) return null;
  if (blocks(call).filter(block => block?.type === 'tool_use' && block.id === notice.toolUseId).length !== 1) return null;
  const receipts = owned.filter(record => record.type === 'user' && record.message?.role === 'user'
    && record.parentUuid === call.uuid && record.sourceToolAssistantUUID === call.uuid && record.promptId === notice.stopQuery
    && record.toolUseResult?.isAsync === true && record.toolUseResult.status === 'async_launched'
    && record.toolUseResult.agentId === notice.id && record.toolUseResult.outputFile === notice.outputFile
    && blocks(record).filter(block => block?.type === 'tool_result' && block.tool_use_id === notice.toolUseId && block.is_error !== true).length === 1);
  if (receipts.length !== 1) return null;
  const [receipt] = receipts;
  const matching = owned.filter(record => {
    if (record.version !== call.version || record.version !== receipt.version) return false;
    const attachment = record.attachment;
    const body = record.type === 'user' && record.message?.role === 'user' && record.promptId === notice.query
      && record.promptSource === 'system' && record.turnOrigin === 'task_notification'
      && record.origin?.kind === 'task-notification' && record.origin.producer === 'session-task' ? record.message.content
      : record.type === 'attachment' && notice.query === notice.stopQuery && attachment?.type === 'queued_command'
        && attachment.commandMode === 'task-notification' && attachment.origin?.kind === 'task-notification'
        && attachment.origin.producer === 'session-task' && attachment.usage?.durationMs === notice.duration ? attachment.prompt : null;
    return typeof body === 'string' && hash(body) === notice.promptHash;
  });
  if (matching.length !== 1) return null;
  const [completed] = matching;
  const clocks = [call, receipt, completed].map(record => Date.parse(record.timestamp));
  if (!clocks.every(Number.isSafeInteger) || !(clocks[0] <= clocks[1] && clocks[1] <= clocks[2]
    && notice.stopAt <= clocks[2] && clocks[2] <= notice.callbackAt)) return null;
  const { aliases } = require('./claude_cli310_fork_metadata');
  aliases(call, { sid:watch.session_id, cwd:watch.workspace_path, root:true, prompt:notice.stopQuery });
  const checked = new Set();
  for (let record = completed; record && !checked.has(record.uuid); record = graph.get(record.parentUuid)) {
    aliases(record, { sid: watch.session_id, cwd: watch.workspace_path, root: true,
      prompt: record === completed ? notice.query : record.promptId });
    if (record === receipt) return { duration:notice.duration, nativeAt:clocks[2] };
    checked.add(record.uuid);
  }
  return null;
}

function create({ homeDir = os.homedir() } = {}) {
  const transcripts = new WeakMap();
  const stamp = stat => [stat.dev, stat.ino, stat.size, stat.mode, stat.uid, stat.nlink, stat.mtimeMs, stat.ctimeMs].join(':');
  return (watch, notice) => {
    try {
      if (!notice || !desktopCancellationWatch(watch) || !UUID.test(watch.session_id)) return null;
      const file = assertAllowedClaudeTranscriptPath(watch.transcript_path, homeDir);
      const expected = path.join(homeDir, '.claude/projects', watch.workspace_path.replace(/[^A-Za-z0-9]/g, '-'), `${watch.session_id}.jsonl`);
      if (file !== expected || file !== watch.transcript_path || fs.realpathSync(file) !== file) return null;
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o022)) return null;
      const signature = stamp(stat);
      let cached = transcripts.get(watch);
      if (cached?.signature !== signature) {
        const source = readOwnedNativeFile(file, MAX_TRANSCRIPT_BYTES);
        if (!source || source.identity !== `${stat.dev}:${stat.ino}` || source.bytes.at(-1) !== 10) return null;
        const records = source.bytes.toString('utf8').trimEnd().split('\n').map(JSON.parse);
        const snapshot = nativeSnapshot(records, watch);
        if (stamp(fs.lstatSync(file)) !== signature) return null;
        cached = { signature, snapshot, proofs:new WeakMap() };
        transcripts.set(watch, cached);
      }
      if (!cached.snapshot) return null;
      if (cached.proofs.has(notice)) return cached.proofs.get(notice);
      const proof = nativeDuration(cached.snapshot, watch, notice);
      if (stamp(fs.lstatSync(file)) !== signature) return null;
      cached.proofs.set(notice, proof);
      return proof;
    } catch { return null; }
  };
}

module.exports = { SOURCE, candidate, create };
