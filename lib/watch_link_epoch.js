'use strict';
// The link a watch belongs to, for every watch whose re-arm keeps no first link of its own (Megalist O47).
//
// linked_at is the watch's current scope: the link instant, then each re-arm's. A gate answered or a Done -> Working
// follow-up re-arms the watch (lib/watch_tracker.js resumeWatchTracking) and moves linked_at; so does a Codex held watch
// that follows a later parent turn (codexFollowLaterParentTurn), and a ChatGPT Work or Codex Chrome parent whose done is
// held while it starts a new turn (codexWorkChildDoneHoldActive). That is still the same link. A grok, AGY or ordinary
// browser chat re-arm already keeps the link's own instant for its owner (grok_first_linked_at, agy_first_linked_at,
// first_linked_at). Every other watch keeps it here, once, in watch_first_linked_at, before linked_at first moves. A new
// link (the watch-link endpoint builds a fresh watch) carries none, so it starts its own epoch.
//
// Auto TODO's ownership check reads it (lib/auto_todo.js watchLinkEpoch): a permission answered while a first TODO waits
// is the same watch, a relink is not (2026-12-04: the answer's re-arm ended the first TODO 'watch-changed'). Lifecycle,
// freshness and every other binding keep reading linked_at. The Claude predictors that mirror a re-arm byte for byte
// call keepWatchFirstLink too (lib/claude_context_window_native_rearm.js resumedWatch, lib/claude_desktop_context_window_
// rearm.js expectedResume); the stable-scope comparisons treat it as canonical re-arm bookkeeping, like linked_at.
const OWN_FIRST_LINK = ['first_linked_at', 'grok_first_linked_at', 'agy_first_linked_at'];
const canonical = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(Date.parse(value)).toISOString() === value;

/**
 * Called before linked_at moves on a watch of the same link, after the owners' own keepers: keep the link's own instant
 * (once). A watch that keeps its own first link (grok, AGY, ordinary browser chat) is left to it.
 */
function keepWatchFirstLink(wt) {
  if (!wt || typeof wt !== 'object' || Object.hasOwn(wt, 'watch_first_linked_at')
    || OWN_FIRST_LINK.some(key => Object.hasOwn(wt, key)) || !canonical(wt.linked_at)) return false;
  wt.watch_first_linked_at = wt.linked_at;
  return true;
}

/** The link epoch: watch_first_linked_at once kept (never after linked_at), else linked_at. */
function watchFirstLinkEpoch(wt) {
  const first = wt?.watch_first_linked_at;
  return canonical(first) && canonical(wt.linked_at) && Date.parse(first) <= Date.parse(wt.linked_at)
    ? first : (wt?.linked_at || '');
}

module.exports = { keepWatchFirstLink, watchFirstLinkEpoch };
