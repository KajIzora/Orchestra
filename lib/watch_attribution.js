const { isBrowserCode } = require('./browser_code');
'use strict';
const { isBrowserCowork } = require('./browser_cowork');
const { isBrowserDesign } = require('./browser_design');
const { isAgentOwnedRollout: isChatGptWorkRollout } = require('./chatgpt_work_send_verify');
const { agyDataRootKindFromPath } = require('./agy_frontend');
const { isChatGptServerTracking, SURFACE_CHAT, SURFACE_WORK_CLOUD } = require('./chatgpt_server_conversation_watch');
const { surfaceForOrigin } = require('./chatgpt_server_conversation_core');

// Exact watch-link attribution shared by server stamping and legacy Live Feed fallback. Keeping
// this in one pure module prevents a newly supported provider/surface from drifting across paths.

// ChatGPT for Chrome (Megalist P12): a local Codex run whose rollout originator names the "ChatGPT"
// Chrome extension's side panel (lib/codex_tracker.js normalizeCodexSurface → 'chrome'). Codex is
// the engine; the product the user drives is the extension, so it is named and placed as that.
function isCodexChromeSidePanel(tracking) {
  return tracking.kind === 'ide_agent' && tracking.provider === 'codex' && tracking.surface === 'chrome';
}

// ChatGPT Work (Megalist C18): the Work tab of the ChatGPT macOS app runs Codex underneath and
// writes an ordinary Codex rollout, but with its own originator (`codex_work_desktop`) and no hooks.
// The surface enum deliberately leaves that originator unattributed (surface ''), and every C15 Work
// check keys on that empty surface, so the surface stays empty. Instead the link handler reads the
// rollout's first line once and records the originator in its own field, `codex_originator`. Only a
// Work originator is ever stamped there.
//
// That stamp is what tells the rest of Orchestra "this is Work": the task is labelled "ChatGPT Work",
// the live feed reads the rollout (lib/live_feed_work_rollout.js) instead of waiting for hooks that
// never come, and the feed promises tier 2 rather than the hook tier 3. A Work task linked before
// the stamp existed has no stamp and keeps the plain Codex behaviour until it is linked again.
// Local only: the Work tab is a desktop app, and its rollout is never read over ssh.
function isChatGptWorkOriginator(originator) {
  return typeof originator === 'string' && !!originator.trim() && isChatGptWorkRollout({ originator });
}

// Work LOCAL only (2026-10-20, 26.1013): the same app also runs Work "In the cloud" (a ChatGPT server
// conversation, surface chatgpt-work-cloud, lib/chatgpt_server_conversation_watch.js) and Codex Cloud
// (hostId durable). Neither may ever be admitted here, so a binding that names a remote host or a
// non-local execution mode is refused even if it carries the Work originator stamp.
function isChatGptWorkWatch(tracking) {
  return !!tracking && typeof tracking === 'object'
    && tracking.kind === 'ide_agent' && tracking.provider === 'codex'
    && !tracking.surface && tracking.source !== 'ssh'
    && !tracking.host && !tracking.remote_host
    && (!tracking.execution_mode || tracking.execution_mode === 'local')
    && isChatGptWorkOriginator(tracking.codex_originator);
}

// ChatGPT Work on chatgpt.com (Kaj, 2026-11-09: "ChatGPT Work: a browser route of chatgpt-work-cloud, so the same conversations
// aren't counted under two surfaces"). A Work-tab conversation Chat Watch watches is a ChatGPT Work cloud conversation (surface
// chatgpt-work-cloud) seen on its browser route, not an ordinary ChatGPT browser chat. Its page's own record tells it: the record's
// conversation_origin, stamped on the watch as the record states it (lib/browser_chat.js applyBrowserChatGptOrigin) and read by
// the rule chatgpt-work-cloud's desktop reader routes its catalog rows by (lib/chatgpt_server_conversation_core.js surfaceForOrigin:
// 'tpp' is Work in the cloud, no origin is Chat). The watch keeps its browser-chat lifecycle; the stamp moves its label, its served
// route and its one row with the desktop route. Local Chrome only.
//
// The route waits for the record (Kaj, 2026-11-11: "hold a ChatGPT browser row's route until its record states the origin. No route
// is counted for a chatgpt.com row until its record says Chat or Work, so one conversation is never counted under two surfaces").
// The stamp is the origin the record stated, the Chat value '' included: a watch stamped 'tpp' is counted under
// chatgpt-work-cloud-browser, one stamped '' under browser-chatgpt, and one with no stamp (its page has read no record yet, as after a
// dev restart until the page loads the conversation again; a public Chat Watch build before 0.6.0, which reads none) or a stamp the rule does not
// classify under no route at all. The row serves its state meanwhile; only its route waits.
const CHATGPT_WORK_CLOUD_BROWSER_ROUTE = 'chatgpt-work-cloud-browser';
const CHATGPT_CHAT_BROWSER_ROUTE = 'browser-chatgpt';
function isChatGptBrowserWatch(tracking) {
  return !!tracking && typeof tracking === 'object' && tracking.kind === 'browser_chat' && tracking.provider === 'chatgpt'
    && (!tracking.surface || tracking.surface === 'chat') && tracking.source !== 'ssh' && !tracking.host && !tracking.remote_host;
}
function isChatGptWorkCloudBrowserWatch(tracking) {
  return isChatGptBrowserWatch(tracking) && typeof tracking.chatgpt_conversation_origin === 'string'
    && surfaceForOrigin(tracking.chatgpt_conversation_origin) === SURFACE_WORK_CLOUD;
}
/** The route a ChatGPT browser watch is counted under: its stamp's (Work or Chat), or null while its route waits for the record. */
function chatGptBrowserRoute(tracking) {
  if (!isChatGptBrowserWatch(tracking) || typeof tracking.chatgpt_conversation_origin !== 'string') return null;
  const surface = surfaceForOrigin(tracking.chatgpt_conversation_origin);
  return surface === SURFACE_WORK_CLOUD ? CHATGPT_WORK_CLOUD_BROWSER_ROUTE : surface === SURFACE_CHAT ? CHATGPT_CHAT_BROWSER_ROUTE : null;
}

// One ChatGPT conversation, one row. A ChatGPT server conversation has one id on both of its routes: the desktop route's session_id
// (lib/chatgpt_server_conversation_watch.js, a Chat or a Work-cloud conversation of ChatGPT.app) and the browser route's
// conversation_id (chatgpt.com). A desktop binding and a ChatGPT browser watch of the same id are the same conversation, whether or
// not the page has read its record yet (the id alone decides). Work (Kaj, 2026-11-09): "ChatGPT Work: a browser route of
// chatgpt-work-cloud, so the same conversations aren't counted under two surfaces." Chat (Kaj, 2026-11-10): "One conversation, one
// row: desktop Chat opened in the browser counts once, under chatgpt-chat." The picker's own rule for one native run applies across
// the two routes (public/app.js findWatchingTask: a run another task holds is "Already tracked" and refused; the watch-link route
// refuses it too, server.js chatGptServerOtherRouteTask), and the picker lists such a conversation once, as its desktop row (the
// discovery merge's rule: the row already there wins over a second sighting of the same identity, lib/discovery_picker_merge.js).
// A browser-only conversation (no desktop binding holds it) stays the ordinary ChatGPT browser watch it was.
function chatGptServerConversationId(tracking) {
  return isChatGptServerTracking(tracking) ? String(tracking.session_id).toLowerCase() : '';
}
function chatGptBrowserConversationId(tracking) {
  return isChatGptBrowserWatch(tracking) && typeof tracking.conversation_id === 'string' ? tracking.conversation_id.trim().toLowerCase() : '';
}
/** True when one watch is a desktop ChatGPT binding (Chat or Work cloud) and the other a ChatGPT browser watch of the same server conversation. */
function sameChatGptServerConversation(a, b) {
  const desktopA = chatGptServerConversationId(a), desktopB = chatGptServerConversationId(b);
  const browserA = chatGptBrowserConversationId(a), browserB = chatGptBrowserConversationId(b);
  return !!(desktopA && browserB && desktopA === browserB) || !!(desktopB && browserA && desktopB === browserA);
}
// The bindings a task holds its conversation by, across the two routes (Kaj, 2026-11-10, within "count once": a finished binding kept
// for a re-arm holds it too): the active one, the paused one (needs input) and the finished one kept for a re-arm
// (completed_watch_tracking, after Done, Cancelled or "Set to done"). The re-arm code takes that finished binding up again on the
// conversation's next turn whatever the task's checkbox (browser: lib/browser_chat.js applyBrowserChatResume, any task not waiting;
// desktop: lib/watch_tracker.js polls every task's binding, lib/chatgpt_server_conversation_watch.js applyChatGptServerSnapshot re-arms a
// finished one on a newer turn; lib/watch_tracker.js resumeWatchTracking keeps a checked task checked), so a checked task holds as an
// unchecked one does. It stops holding when the task drops it: a new link or a manual wait (the status change to waiting clears it),
// "Clear monitoring" (watch-unlink with clear_all), the task's deletion, or a later finish of that task with another binding.
function chatGptHeldBindings(task) {
  if (!task || typeof task !== 'object') return [];
  return [task.watch_tracking, task.cursor_tracking, task.paused_watch_tracking, task.completed_watch_tracking].filter(Boolean);
}

// The header fields a link stamps from its watch (server.js watch-link), moved with a later classification of the same binding:
// each field that still holds what the earlier classification stamped takes the new one; one the user set otherwise stays.
function relabelWatchHeader(task, before, after) {
  if (!task || typeof task !== 'object') return false;
  let changed = false;
  for (const [key, of] of [['title_provider', watchTrackingProviderLabel], ['provider_kind', watchTrackingProviderKind],
    ['surface_kind', watchTrackingSurfaceKind]]) {
    const was = of(before), now = of(after);
    if (was !== now && String(task[key] || '') === was) { task[key] = now; changed = true; }
  }
  return changed;
}

function watchTrackingProviderLabel(tracking) {
  if (!tracking || typeof tracking !== 'object') return '';
  if (isBrowserCode(tracking)) return 'Claude Code';
  if (isBrowserCowork(tracking)) return 'Claude Cowork';
  if (tracking.kind === 'browser_chat' && tracking.surface === 'design' && isBrowserDesign(tracking)) return 'Claude Design';
  if (isCodexChromeSidePanel(tracking)) return 'ChatGPT for Chrome';
  if (isChatGptWorkWatch(tracking)) return 'ChatGPT Work';
  // ChatGPT server conversations in the desktop app: Work in the cloud is named apart from Work local.
  if (isChatGptServerTracking(tracking)) return tracking.surface === SURFACE_WORK_CLOUD ? 'ChatGPT Work cloud' : 'ChatGPT';
  // The same product on its browser route (the Work tab on chatgpt.com): named as the desktop route names it.
  if (isChatGptWorkCloudBrowserWatch(tracking)) return 'ChatGPT Work cloud';
  if (tracking.kind === 'ide_agent') {
    const provider = tracking.provider;
    if (provider === 'claude') return 'Claude Code';
    if (provider === 'claude_cowork') return 'Claude Cowork';
    if (provider === 'gemini' || provider === 'gemini_cli') return 'Gemini';
    if (provider === 'codex') return 'Codex';
    if (provider === 'grok') return 'Grok';
    return 'Agent';
  }
  if (tracking.kind === 'browser_chat') {
    const provider = String(tracking.provider || '').toLowerCase();
    if (provider.includes('chatgpt')) return 'ChatGPT';
    if (provider.includes('claude')) return 'Claude';
    if (provider.includes('gemini')) return 'Gemini';
    if (provider.includes('grok')) return 'Grok';
    return 'Browser';
  }
  return '';
}

function watchTrackingProviderKind(tracking) {
  if (!tracking || typeof tracking !== 'object') return '';
  if (tracking.kind === 'process') return 'process';
  if (tracking.kind === 'ide_agent') {
    const provider = tracking.provider;
    if (provider === 'claude' || provider === 'claude_cowork') return 'claude';
    if (provider === 'gemini' || provider === 'gemini_cli') return 'gemini';
    if (provider === 'codex' || provider === 'chatgpt_desktop') return 'openai';
    if (provider === 'grok') return 'grok';
    return '';
  }
  if (tracking.kind === 'browser_chat') {
    const provider = String(tracking.provider || '').toLowerCase();
    if (provider.includes('chatgpt') || provider.includes('openai')) return 'openai';
    if (provider.includes('claude')) return 'claude';
    if (provider.includes('gemini')) return 'gemini';
    if (provider.includes('grok')) return 'grok';
  }
  return '';
}

function watchTrackingSurfaceKind(tracking) {
  if (!tracking || typeof tracking !== 'object') return '';
  if (tracking.kind === 'browser_chat' && isBrowserCode(tracking)) return 'browser';
  if (isBrowserCowork(tracking)) return 'browser';
  if (tracking.kind === 'browser_chat' && tracking.surface === 'design' && isBrowserDesign(tracking)) return 'browser';
  if (isCodexChromeSidePanel(tracking)) return 'browser';
  // ChatGPT Work cloud on its browser route states its frontend, as the desktop route states 'desktop'.
  if (isChatGptWorkCloudBrowserWatch(tracking)) return 'browser';
  if (tracking.kind !== 'ide_agent') return '';
  const surface = String(tracking.surface || '').trim().toLowerCase();
  if (tracking.kind === 'ide_agent' && tracking.provider === 'claude'
    && surface === 'claude-code-desktop-cloud' && tracking.execution_mode === 'cloud') return 'desktop';
  if (tracking.kind === 'ide_agent' && tracking.provider === 'codex'
    && surface === 'codex-desktop-cloud' && tracking.execution_mode === 'cloud') return 'desktop';
  if (isChatGptServerTracking(tracking)) return 'desktop';
  // The Antigravity IDE is a desktop app like Cursor IDE: its surface `ide` (or, with no stamped
  // surface, its private antigravity-ide data root) takes the desktop glyph. The AGY Cursor
  // extension keeps `plugin`. Root-only, never a DB read (lib/agy_frontend.js).
  if (tracking.kind === 'ide_agent' && (tracking.provider === 'gemini' || tracking.provider === 'gemini_cli')
    && (surface === 'ide' || !surface && agyDataRootKindFromPath(String(tracking.transcript_path || '')) === 'ide')) return 'desktop';
  return surface === 'cli' || surface === 'desktop' || surface === 'plugin' ? surface : '';
}

module.exports = {
  CHATGPT_WORK_CLOUD_BROWSER_ROUTE,
  CHATGPT_CHAT_BROWSER_ROUTE,
  isChatGptWorkOriginator,
  isChatGptWorkWatch,
  isChatGptBrowserWatch,
  isChatGptWorkCloudBrowserWatch,
  chatGptBrowserRoute,
  sameChatGptServerConversation,
  chatGptHeldBindings,
  relabelWatchHeader,
  watchTrackingProviderLabel,
  watchTrackingProviderKind,
  watchTrackingSurfaceKind,
};
