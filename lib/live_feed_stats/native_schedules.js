'use strict';

/*
 * live_feed_stats/native_schedules.js — serves `native_schedules` (displayed item native_schedules): the scheduled
 * tasks the native app states for the bound conversation or thread, as a serve-time fact (forWatch), never recorded
 * into a task's stats:
 *   chatgpt-chat, chatgpt-work-cloud  the ChatGPT app's own HTTP-cache entries of its Scheduled tasks
 *                                     (lib/chatgpt_scheduled_tasks_cache.js), bound by the task's conversation_id
 *   chatgpt-work, codex-desktop       the Codex heartbeat automations of the Work-local or Codex Desktop thread
 *                                     (lib/codex_heartbeat_automations.js), bound by target_thread_id
 *   agy-app, agy-cli, agy-ide         the conversation's own RUNNING `schedule` timer steps in its conversation DB
 *                                     (lib/agy_native_schedules.js), bound by the step's owner conversation and task id
 *   grok-cli                          the session's own scheduler records in its updates.jsonl
 *                                     (lib/grok_native_schedules.js), bound by the records' session id, while the
 *                                     session's grok process that created them is alive
 * The live-feed service serves it as lifecycle.native_schedules (lib/live_feed_service.js), shaped by
 * lib/native_schedules.js. codex-desktop-cloud is not registered: the cached task a Cloud agent schedules names no
 * thread (native limit, see lib/chatgpt_scheduled_tasks_cache.js). Neither is codex (the CLI): CLI 0.162.1 has no
 * automation tool and no scheduler of its own (native absence, see lib/codex_heartbeat_automations.js).
 *
 * A test runner (ORCHESTRA_TEST_MODE=1 or node --test) never reads this Mac's real cache or store through the default
 * readers: tests inject their own over disposable files (useNativeScheduleReaders).
 */

const { registerStatsReader, platformIdForWatch } = require('../live_feed_stats');
const { createChatGptScheduledTasksReader } = require('../chatgpt_scheduled_tasks_cache');
const { createCodexHeartbeatReader } = require('../codex_heartbeat_automations');
const { createAgyScheduleReader, PLATFORMS: AGY_SCHEDULE_PLATFORMS } = require('../agy_native_schedules');
const { createGrokScheduleReader, PLATFORM: GROK_SCHEDULE_PLATFORM } = require('../grok_native_schedules');

const READER_NAME = 'native-schedules';
const NATIVE_SCHEDULE_PLATFORMS = Object.freeze(['chatgpt-chat', 'chatgpt-work-cloud', 'chatgpt-work', 'codex-desktop', ...AGY_SCHEDULE_PLATFORMS,
  GROK_SCHEDULE_PLATFORM]);
// Each registered platform's reader kind.
const READER_KIND = Object.freeze({ 'chatgpt-chat': 'cache', 'chatgpt-work-cloud': 'cache', 'chatgpt-work': 'heartbeat', 'codex-desktop': 'heartbeat',
  ...Object.fromEntries(AGY_SCHEDULE_PLATFORMS.map(id => [id, 'agy'])), [GROK_SCHEDULE_PLATFORM]: 'grok' });
const CREATE = Object.freeze({ cache: createChatGptScheduledTasksReader, heartbeat: createCodexHeartbeatReader, agy: () => createAgyScheduleReader({ getNestedChildIds: require('../live_feed_child_tail').agyNestedChildIds }),
  grok: () => createGrokScheduleReader({}) });
const KINDS = Object.freeze(Object.keys(CREATE));

const underTestRunner = (env = process.env) => env.ORCHESTRA_TEST_MODE === '1' || !!env.NODE_TEST_CONTEXT;

const none = () => Object.fromEntries(KINDS.map(kind => [kind, null]));
let injected = none();
const defaults = none();

function currentReader(kind) {
  if (!Object.hasOwn(CREATE, kind)) return null;
  if (injected[kind]) return injected[kind];
  if (underTestRunner()) return null;
  defaults[kind] ||= CREATE[kind]();
  return defaults[kind];
}

const nativeSchedulesStatsReader = Object.freeze({
  name: READER_NAME,
  forWatch(watch) {
    const platform = platformIdForWatch(watch);
    const reader = Object.hasOwn(READER_KIND, platform) ? currentReader(READER_KIND[platform]) : null;
    if (!reader) return null;
    const { stats } = reader.read(watch);
    return stats || null;
  },
});

registerStatsReader(NATIVE_SCHEDULE_PLATFORMS, nativeSchedulesStatsReader);

/** Replace the readers (tests, replays; null restores the defaults). Returns the previous injected readers. */
function useNativeScheduleReaders(readers = {}) {
  const previous = injected;
  injected = Object.fromEntries(KINDS.map(kind => [kind, readers?.[kind] || null]));
  return previous;
}

module.exports = { READER_NAME, NATIVE_SCHEDULE_PLATFORMS, nativeSchedulesStatsReader, useNativeScheduleReaders,
  underTestRunner };
