'use strict';
// The link an ordinary browser chat watch (ChatGPT, Gemini, Grok, claude.ai /chat) belongs to, as its content
// adapters key it.
//
// linked_at is the watch's current scope: the link instant, then each re-arm's. A follow-up turn re-arms the
// completed watch (lib/browser_chat.js applyBrowserChatResume -> lib/watch_tracker.js resumeWatchTracking), and
// the re-arm moves linked_at to that instant. The follow-up is the same link, though: before linked_at moves, the
// re-arm records the link's own instant once, in first_linked_at. A new link (the watch-link endpoint) builds a
// fresh watch, which carries none.
//
// The body adapter (lib/browser_stream_adapter.js), the Claude tool adapter (lib/browser_claude_tool_feed_adapter.js)
// and the ChatGPT and Gemini history adapters key their binding on this epoch, so a re-armed turn keeps the earlier
// turns' served prompt, notes, stop text and tools as retained history and serves its own from the first read that
// carries them, while a relink, a tab change or a consent change still clears them. Lifecycle and freshness checks
// keep reading linked_at.
const canonical = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(Date.parse(value)).toISOString() === value;

/** The link epoch: first_linked_at once a re-arm recorded it (never after linked_at), else linked_at. */
function browserChatLinkEpoch(wt) {
  const first = wt?.first_linked_at;
  return canonical(first) && canonical(wt.linked_at) && Date.parse(first) <= Date.parse(wt.linked_at)
    ? first : (wt?.linked_at || '');
}

/** Called by a re-arm before it advances linked_at: keep the link's own instant (once). */
function keepBrowserChatLink(wt) {
  if (!wt || typeof wt !== 'object' || Object.hasOwn(wt, 'first_linked_at') || !canonical(wt.linked_at)) return false;
  wt.first_linked_at = wt.linked_at;
  return true;
}

module.exports = { browserChatLinkEpoch, keepBrowserChatLink };
