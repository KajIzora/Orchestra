const { claudeRequestAssociation, hasClaudeRequestAssociation, associationKey } = require('./claude_browser_request_association');
const { browserModelForSnapshot } = require('./browser_model_snapshot');
const { createBrowserGeminiLimitsStore, exactGeminiChatUrl } = require('./browser_gemini_limits');
const { isBrowserCode, createBrowserCodeStore } = require('./browser_code');
const codeSignals = require('../extensions/chat-watch/code-watch-signals');
const crypto = require('crypto');
const { isCoworkSessionId, coworkSessionFromUrl, coworkPageSession, isBrowserCowork, createBrowserCoworkStore, structuralEvent } = require('./browser_cowork');
const { cleanChatBinding, pageChatId } = require('../extensions/chat-watch/cowork-watch-signals');

const { isBrowserDesign, parseDesignIdentity, designProjectFromUrl, createBrowserDesignStore } = require('./browser_design');
const { isEffortLevel } = require('./recording_stat_fields');

const VALID_PROVIDERS = new Set(['chatgpt', 'claude', 'gemini', 'grok']);

// Stream markers that mean a turn ENDED. A stream-signal carrying one of these must never resume a
// completed watch: it is the tail of the turn we just cleared, not the start of a new one. (Gemini's
// StreamGenerate emits `end_of_stream` — and often a `stream_handoff` resume token — at stream close,
// carrying the same conversation_id; without this guard that races the /complete edge and flaps the
// task done→working. See applyBrowserChatResume.)
// grok's `response_done` (Lane C) is the clean turn-end edge over its WebSocket (event.type
// "response.done" status "completed") — terminal, so a trailing frame never re-opens the watch.
const TERMINAL_STREAM_MARKERS = new Set(['[DONE]', 'message_stop', 'end_of_stream', 'task_completed', 'response_done']);

// Quiet window after completion or cancellation during which network/stream resumes for the same
// conversation are ignored. Post-completion housekeeping (Gemini's end-of-stream tokens,
// trailing batchexecute attribution) lands within a few seconds of the done; a genuine follow-up
// needs the human to read and type, so it lands far later. 8s clears the observed ~5s tail with
// margin. Applied ONLY to the stream-signal path — a DOM generating:true snapshot is authoritative
// and resumes immediately regardless.
const BROWSER_CHAT_RESUME_QUIET_MS = 8000;

// ── browser-grok terminal-shape cancel: the grace window ─────────────────────────────────────────
// grok.com has NO distinct cancel frame. A COMPLETION ends its WebSocket turn as
// `stream_delta… → response_done` (event.type "response.done" status "completed"; the extension
// turns that marker into POST /complete — background.js). A CANCEL (mid-stream Stop) ends as
// `stream_delta… → silence`: the only "final" is the DOM snapshot flipping generating:false, with NO
// `response_done`. So a grok turn that clears via the bare DOM/snapshot path (shouldCompleteBrowser-
// ChatWatch) WITHOUT a `response_done` for that turn is a cancel; otherwise it is a done — exactly as
// today. (Live-verified 2026-07-20: canceled session signal-lab/browser-chat/2026-07-20T11-48-38-039Z
// vs. banked happy-path-long, channel-for-channel.)
//
// GRACE WINDOW. On a completion the stream-final `response_done` PRECEDES the DOM-final by only ~tens
// of ms (banked grok completion: response_done ≈19ms before the DOM-final; happy-path-long records
// response_done@17696 with the clearing generating:false snapshot@19338). Network jitter could in
// principle let a DOM-final poll run a hair BEFORE a still-in-flight response_done, which would
// mis-read a completion as a cancel. So we never conclude cancel on the very first DOM-final
// observation: we require the DOM-final to have settled at least this long (measured from the
// snapshot's own `updated_at`) OR to persist across a second poll observation. The value is sized far
// above the ~19ms observed stream-final→DOM-final gap and well under the 2000ms poll interval, so a
// real cancel is still reported within one extra poll (comfortably inside the 10s cancel budget) and
// a real done (whose response_done lands first) is never delayed. Mirrors the confirm-window pattern
// used for the agy USER_CANCELED-vs-suspend disambiguation (AGY_CANCEL_CONFIRM_MS).
const GROK_CANCEL_CONFIRM_MS = 300;

function normalizeProvider(p) {
  if (p === 'chatgpt' || p === 'claude' || p === 'gemini' || p === 'grok') return p;
  return null;
}

function normalizeConversationId(id) {
  if (typeof id !== 'string' || !id.trim()) return '';
  return isCoworkSessionId(id) ? id.trim() : id.trim().toLowerCase();
}

// ChatGPT briefly publishes a local /c/web:<id> (since 2026-11-09 /c/local-chatgpt:<id>, live T0e) before assigning the server ID.
// This identity cannot receive the eventual completion. Keep activity observable,
// but do not offer it for a new watch or guess an alias from a reused browser tab.
function isProvisionalBrowserChatId(provider, id) {
  return normalizeProvider(provider) === 'chatgpt' && /^(?:web|local-chatgpt)(?::|%3a)/i.test(normalizeConversationId(id));
}

function chatGptEffortForSnapshot(body, conversationId) {
  if (!conversationId || !isEffortLevel(body.effort)) return '';
  const effort = body.effort.toLowerCase();
  if (!['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'extra', 'extended', 'standard'].includes(effort)) return '';
  try {
    const url = new URL(body.url);
    if (!['https://chatgpt.com', 'https://chat.openai.com'].includes(url.origin)
        || url.username || url.password) return '';
    const match = url.pathname.match(/^\/c\/([^/]+)\/?$/i);
    return match && normalizeConversationId(match[1]) === conversationId ? effort : '';
  } catch { return ''; }
}

function claudeEffortForSnapshot(body, conversationId) {
  if (!conversationId || typeof body.effort !== 'string') return '';
  const effort = body.effort.trim().toLowerCase();
  if (!['low', 'medium', 'high', 'max', 'extra', 'extended', 'standard'].includes(effort)) return '';
  try {
    const url = new URL(body.url);
    if (url.origin !== 'https://claude.ai' || url.username || url.password) return '';
    const match = url.pathname.match(/^\/chat\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i);
    return match && normalizeConversationId(match[1]) === conversationId ? effort : '';
  } catch { return ''; }
}

// The real, non-placeholder conversation title out of a browser tab's `document.title`, or '' when
// there isn't one yet. This is the SERVER mirror of the client's browserRealTitle (public/app.js) so
// the auto-header stores only a genuine model-authored chat name:
//   - strips the trailing platform suffix ("Chat name - ChatGPT" / " - Claude" / " - Gemini" /
//     " - Google Gemini") that the providers append to the tab title;
//   - drops a bare provider label ("ChatGPT"/"Claude"/"Gemini") or "New chat" — ChatGPT's tab title
//     is literally "ChatGPT" until the model auto-names the chat, and Claude/Gemini show "New chat";
//   - drops a title that is just the conversation id or the url.
// Returning '' for any of these is what makes the live-title write placeholder-safe: the caller skips
// the write, so a good live title is never clobbered by a later "ChatGPT" snapshot.
function cleanBrowserChatTitle(rawTitle, { conversationId = '', url = '' } = {}) {
  const title = String(rawTitle || '')
    .replace(/\s*[-–]\s*(Claude|Google Gemini|Gemini|ChatGPT|Grok)\s*$/i, '')
    .trim();
  if (!title) return '';
  if (/^(chatgpt|claude|gemini|grok|new\s+chat)$/i.test(title)) return '';
  const cid = normalizeConversationId(conversationId);
  if (cid && normalizeConversationId(title) === cid) return '';
  if (url && title === url) return '';
  return title;
}

function defaultBrowserChatTracking({ provider, conversation_id, url = '', title = '', last_user_preview = '', tab_id = null }) {
  const iso = new Date().toISOString();
  return {
    kind: 'browser_chat',
    provider,
    conversation_id: normalizeConversationId(conversation_id),
    ...(provider === 'claude' && isCoworkSessionId(conversation_id) ? { surface: codeSignals.pageIdentity(url)?.session_id === conversation_id ? 'code' : 'cowork' } : {}),
    ...(provider === 'claude' && parseDesignIdentity(conversation_id) ? { surface: 'design', ...parseDesignIdentity(conversation_id) } : {}),
    url: typeof url === 'string' ? url : '',
    title: typeof title === 'string' ? title : '',
    last_user_preview: typeof last_user_preview === 'string' ? last_user_preview : '',
    tab_id: tab_id != null && Number.isInteger(Number(tab_id)) ? Number(tab_id) : null,
    linked_at: iso,
    last_seen_at: null,
    last_error: null,
  };
}

function normalizeBrowserChatTracking(input) {
  if (!input || typeof input !== 'object') return null;
  const provider = normalizeProvider(input.provider);
  if (!provider) return null;
  const conversation_id = normalizeConversationId(input.conversation_id);
  if (!conversation_id) return null;
  if (input.surface === 'design' || conversation_id.startsWith('design:')) {
    const identity = parseDesignIdentity(conversation_id);
    if (provider !== 'claude' || !identity || designProjectFromUrl(input.url) !== identity.project_id) return null;
  }
  if (input.surface === 'code' && (provider !== 'claude' || codeSignals.pageIdentity(input.url)?.session_id !== conversation_id)) return null;
  // Merged transport: a workspace session watched from its /chat/<uuid> page names that chat (its binding).
  const boundChat = provider === 'claude' && isCoworkSessionId(conversation_id) ? pageChatId(input.url) : '';
  if (boundChat && String(input.chat_conversation_id || '').toLowerCase() !== boundChat) return null;
  if (!boundChat && input.chat_conversation_id != null) return null;
  const base = defaultBrowserChatTracking({
    provider,
    conversation_id,
    url: input.url,
    title: input.title,
    last_user_preview: input.last_user_preview,
    tab_id: input.tab_id,
  });
  return {
    ...base,
    ...input,
    ...(provider === 'claude' && codeSignals.pageIdentity(input.url)?.session_id === conversation_id ? { surface: 'code' } : {}),
    kind: 'browser_chat',
    provider,
    conversation_id,
    ...(provider === 'claude' && parseDesignIdentity(conversation_id) ? { surface: 'design', ...parseDesignIdentity(conversation_id) } : {}),
    ...(boundChat ? { chat_conversation_id: boundChat } : {}),
    url: typeof input.url === 'string' ? input.url : base.url,
    title: typeof input.title === 'string' ? input.title : base.title,
    last_user_preview: typeof input.last_user_preview === 'string' ? input.last_user_preview : base.last_user_preview,
    tab_id: base.tab_id,
    linked_at: input.linked_at || base.linked_at,
    last_seen_at: input.last_seen_at || null,
    last_error: input.last_error || null,
  };
}

/**
 * Parse a pasted chat URL into provider + conversation_id.
 * @returns {{ provider: string, conversation_id: string } | null}
 */
function parseChatUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let u;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const path = u.pathname || '';

  if (host === 'chatgpt.com' || host.endsWith('.chatgpt.com')) {
    const m = path.match(/\/c\/([^/?#]+)/i);
    if (m) return { provider: 'chatgpt', conversation_id: normalizeConversationId(m[1]) };
    return null;
  }
  if (host === 'chat.openai.com') {
    const m = path.match(/\/c\/([^/?#]+)/i);
    if (m) return { provider: 'chatgpt', conversation_id: normalizeConversationId(m[1]) };
    return null;
  }
  if (host === 'claude.ai' || host.endsWith('.claude.ai')) {
    const code = codeSignals.pageIdentity(rawUrl.trim());
    if (code) return { provider: 'claude', conversation_id: code.session_id, surface: 'code' };
    const cowork = coworkSessionFromUrl(rawUrl.trim());
    if (cowork) return { provider: 'claude', conversation_id: cowork, surface: 'cowork' };
    const m = path.match(/\/chat\/([^/?#]+)/i);
    if (m) return { provider: 'claude', conversation_id: normalizeConversationId(m[1]) };
    return null;
  }
  if (host === 'gemini.google.com') {
    const m = path.match(/\/app\/([^/?#]+)/i);
    if (m) return { provider: 'gemini', conversation_id: normalizeConversationId(m[1]) };
    return null;
  }
  // grok.com (Lane C): the conversation id is the /c/<uuid> path segment (same shape as ChatGPT's,
  // and it also rides every WS frame as session_id — see lib/browser_stream_signals.js scanGrok).
  if (host === 'grok.com' || host.endsWith('.grok.com')) {
    const m = path.match(/\/c\/([^/?#]+)/i);
    if (m) return { provider: 'grok', conversation_id: normalizeConversationId(m[1]) };
    return null;
  }
  return null;
}

// Structural-only stream-signal markers we accept (S1/S3/S4/S5 + end-of-stream + the id-only case).
// Anything else is dropped — the body never carries model content, but we whitelist to be safe.
const STREAM_SIGNAL_MARKERS = new Set([
  'stream_handoff',
  '[DONE]',
  'message_stop',
  'end_of_stream',
  'conversation_id',
  // grok (Lane C): the clean turn-end edge over its WebSocket — event.type "response.done" with
  // event.response.status "completed". background.js turns this into /complete (mirror of claude's
  // task_completed), and it is terminal (TERMINAL_STREAM_MARKERS) so a trailing frame can't resume.
  'response_done',
  // Native Grok response.created with its own response ID and creation timestamp.
  'response_created',
  // ChatGPT's native user input_message provides ordered turn_exchange identity.
  'turn_started',
  // Realtime-WS content heartbeat: a structural-only `stream_delta` the spoofer emits (throttled)
  // while ChatGPT streams a handoff turn's answer over the realtime WebSocket. It carries NO content
  // and is INERT to production done/resume (see TERMINAL_STREAM_MARKERS + applyBrowserChatResume); it
  // exists purely so the test harness's activity-quiescence GT can see the WS stream is still alive.
  'stream_delta',
  // Claude deep-research task-status poll: the canonical done edge plus the per-poll observability
  // markers (`task_status:<enum>`, accepted via the prefix check below).
  'task_completed',
]);

// `task_status:<enum>` carries the raw status value for observability (Phase 0 confirmation). The
// suffix is the validated lowercase enum from the body; bound it so the whitelist stays meaningful.
const TASK_STATUS_MARKER_RE = /^task_status:[a-z_]{3,30}$/;

function isAcceptedStreamMarker(marker) {
  return STREAM_SIGNAL_MARKERS.has(marker) || TASK_STATUS_MARKER_RE.test(marker);
}

function normalizeStreamSignal(body) {
  if (!body || typeof body !== 'object') return { ok: false, error: 'body required' };
  const provider = normalizeProvider(body.provider);
  if (!provider) return { ok: false, error: 'provider must be chatgpt, claude, gemini, or grok' };
  const tabId = Number.parseInt(body.tab_id, 10);
  const marker = typeof body.marker === 'string' ? body.marker.trim() : '';
  if (marker && !isAcceptedStreamMarker(marker)) {
    return { ok: false, error: `unknown stream marker "${marker}"` };
  }
  const bodyMs = Number(body.body_ms);
  const signal = {
    tab_id: Number.isInteger(tabId) && tabId > 0 ? tabId : null,
    provider,
    conversation_id: normalizeConversationId(body.conversation_id),
    // turn_id is an opaque structural token (lowercased for stable matching); never content.
    turn_id: typeof body.turn_id === 'string' ? body.turn_id.trim().toLowerCase() : '',
    marker,
    ...(provider === 'chatgpt' && typeof body.user_message_id === 'string' && body.user_message_id.trim()
      ? { user_message_id: body.user_message_id.trim().toLowerCase() } : {}),
    ...((provider === 'grok' || provider === 'chatgpt') && typeof body.turn_created_at === 'number'
      && Number.isFinite(body.turn_created_at) && body.turn_created_at > 0
      ? { turn_created_at: body.turn_created_at } : {}),
    endpoint: typeof body.endpoint === 'string' ? body.endpoint : '',
    method: typeof body.method === 'string' ? body.method : '',
    t: Number.isFinite(Number(body.t)) ? Number(body.t) : Date.now(),
    // Structural stream-shape metadata (see spoofer.js emitStreamSignals): whether the body carried
    // a stream_handoff frame, and how long the sniffed body streamed. Both drive the chatgpt
    // hidden-tab done heuristic; neither ever carries content.
    handoff: body.handoff === true,
    body_ms: Number.isFinite(bodyMs) && bodyMs >= 0 ? Math.round(bodyMs) : 0,
    received_at: new Date().toISOString(),
  };
  return { ok: true, signal };
}

function createBrowserChatStore(options = {}) {
  const token = options.token || crypto.randomBytes(24).toString('hex');
  /** @type {Map<number, object>} */
  const byTabId = new Map();
  const grokDOMReceipts=new Map(),chatgptDOMReceipts=new Map(),geminiDOMReceipts=new Map(),chatgptDOMLeaseMs=75000,domNow=typeof options.now==='function'?options.now:Date.now;
  const geminiDOMWork = new Map();
  const geminiStoppedQueryByTab = new Map();
  const { normalizeDOMBody: normalizeGeminiDOMBody } = require('../extensions/chat-watch/gemini-history-signals');
  // tab -> { cid, title, at }: the cleaned page title of a ChatGPT snapshot that states no DOM message ids (the R1 binding's title snapshot).
  const chatgptUnpairedTitles=new Map();
  // The browser Cowork route reduces its own records (bound /chat queries in the notification rule, the session's resumes).
  // Its served hold policy (lib/browser_cowork_hold_policy.js): the live one (lib/hold_policy_version.js LIVE_HOLD_POLICY) for the store
  // the server builds, which names none; a capture's replay, grade or validator names the one its recording was banked under.
  const { LIVE_HOLD_POLICY } = require('./hold_policy_version');
  // A research's running statement counts while its own tab still reads the session (coworkTabReading below; the batch 9 fix review's
  // N2 and the S1 gap): the store's research rule reads it through this (lib/browser_cowork.js servedResearch).
  const coworkStore = createBrowserCoworkStore({now:options.now,browserCowork:true,holdPolicy:options.coworkHoldPolicy ?? LIVE_HOLD_POLICY,
    coworkNotificationReportReplay:options.coworkNotificationReportReplay === true,
    researchReaderLive:(sessionId,tab)=>coworkTabReading(sessionId,tab)});
  // A Cowork row's timed hold (15 s after a settle with background work still running) is released on read.
  const { releaseCoworkHold } = require('./browser_cowork_hold_policy');
  const coworkSnapshot = snap => snap && snap.provider === 'claude' && isCoworkSessionId(snap.conversation_id) && snap.surface !== 'code';
  const releasedCowork = snap => coworkSnapshot(snap) ? coworkReading(releaseCoworkHold(snap, domNow())) : snap;
  // ---- a bound page that stopped reading while its row's own work is pending (Kaj's decision 2026-11-16; Chat Watch 0.9.72) ----
  // "when a hidden or frozen tab can't be read while a job or wake-up is still pending, the row shows Unknown, not Done. Done would
  // claim the work finished when nobody could see it." Live merged-LC5 (2026-11-16): Chrome froze a hidden bound /chat tab for five
  // minutes while its row was Done with a Monitor running and a check-in pending; the check-in's turn ran natively and nothing was read
  // until the tab was shown. Live merged-DR6: a hidden tab stopped reading a running research for ten minutes, and the row stayed
  // Working after the report. A bound page of Chat Watch 0.9.72 states its reads (`states_reads` on each of its posts): while the
  // store's answer says the row holds outstanding work (server.js observation_hold) it posts each read that finds nothing new at most
  // every 20 s, so a reading page is heard from at least every ~25 s (20 s plus one 5 s read). While the row's own work is pending
  // (lib/browser_cowork_observation_hold.js UNREAD: served working, or served done with a background job running in its census or a
  // one-shot wake pending) and no page of the session is reading it (every one of them silent for COWORK_READ_BOUND_MS since its own
  // last post, or reported frozen or discarded by Chrome through the extension worker: noteCoworkTabState), the row is served unknown
  // (served_hold { kind: 'page_unread' }), never done and never an invented working; the next post of the session's page serves the
  // read state again. The bound: one missed statement and a slow read past the ~25 s cadence (each read's requests are bounded at 10 s),
  // the reader's own 60 s no-status-URL bound, and well inside what LC5 (5 minutes) and DR6 (10 minutes) saw. A session no page of
  // which states its reads (an older Chat Watch, whose silence only means nothing new: every banked recording) is served as before;
  // so is a row with nothing pending, one blocked on the user, and a cancelled one. Chrome's report decides at once where it comes;
  // the bound decides without it (live LC5: the worker kept pulsing a tab whose page ran nothing). A page that left the chat or
  // closed (no snapshot) is the watch's (lib/watch_tracker.js applyBrowserCoworkSnapshot: a served-done row with a pending job or
  // wake reads unknown, as a held row already does).
  // A page's silence counts only from what the page itself posts and from what it was told (the batch 10 review of 0.9.72, M1 and M3,
  // and its re-review, M1, M2, S1 and S2):
  //   - the relay's own keep-alive of a bound page (extensions/chat-watch/content-chatgpt.js scheduleBackgroundSend: an empty post of
  //     the binding at a DOM change, which states nothing of the page's reads: coworkBindingOnly) is no read: it proves the document runs,
  //     not that the reader reads. Such a post from a tab whose page of the same chat states its reads leaves that tab's reading record
  //     as it was (live LC5 and DR6: the relay's empty post 1.7 s and 7 s after the hide, then nothing, read the page as an older one).
  //     Any other post that states no reads is an older page's read (a tab whose extension went back to an older Chat Watch while the
  //     server ran on: until the re-review's S2 its posts of new records were kept as no read, and served Unknown). A tab heard from only
  //     by the keep-alive (no reading record of that page: the page's own posts went to a store that lost them, a restarted server, or
  //     never reached it) has shown nothing of which Chat Watch its page runs, so it is not read as an older page by the order of its
  //     posts: its record states its reads as not yet known (`reads: null`), and its silence counts from that keep-alive, as a page that
  //     states its reads, until its own next post says which it is. The rule itself applies only to a session a page of which states its
  //     reads by its own posts (the third review of 0.9.72, S1: after a restart a second tab's keep-alive came after the first tab had
  //     restated, or a tab's own first post was lost and its keep-alive arrived; that tab counted as an older page, reading for good, and
  //     a session both tabs had stopped reading stayed Done while its job ran);
  //   - a page states its reads only while the store's answers say its row holds work (server.js observation_hold: the row's own work as
  //     its records state it, never this rule's Unknown, lib/browser_cowork_observation_hold.js). The server notes each word it answers
  //     here (noteCoworkHoldAnswer), and the bound runs for a tab its last word told to state its reads from its last own post or from
  //     that word, whichever is later. A page told nothing holds (no task links the session yet, or a census the row does not serve)
  //     falls silent by design, and its silence means nothing new (a task linked a minute after the settle was served an invented
  //     Working) until the session's records move past its last post: a tab that reads finds those and posts them within its
  //     cadence, so from the post that first carried them (coworkAdvanced) its silence counts too (the re-review's S1: a background
  //     tab told no hold before another tab's turn started a job counted as reading for good, and the frozen session was Done). A store
  //     that was never told (a harness or a replay restating posts without answers) reads a page that states its reads as told;
  //   - a store that holds none of the session's records (a restarted server, or one that forgot the session) asks a bound page's post
  //     that stands on an earlier read for its whole history: the page's statement of a read that found nothing new, or the relay's
  //     keep-alive from a tab the store has not heard from for the session (the relay keeps a page alive only after the page's own
  //     first post, so after a restart its keep-alive may come first: the re-review's M1, where the page was then told no hold and
  //     the row stayed Unknown while the page read on). Until the store holds them again its answers state no hold word. The page's
  //     first post after a restart may also be a read of new records (a woken turn, a Monitor line, a job's end, the next records of a
  //     turn in flight): the reader posts what is new with a 20-record overlap, so that read need not reach back to the session's first
  //     record. A store that held none of the session's records joins it (a capture's replay of its armed log reads the same window), but
  //     it holds only that window, which may retain no query, no job's start and no wake: it asks that page for its whole history too,
  //     and until a read reaching the session's first record joins (the page's whole read: coworkPartial), it asks each bound post of the
  //     session that stands on a read it lacks, and its answers state no hold word (the third review of 0.9.72, M1: the window was served
  //     Unknown for good, the page told no hold; a turn in flight at the restart stayed Working after it ended).
  const COWORK_READ_BOUND_MS = 60000;
  // tab -> { session_id, chat: the bound chat its posts name ('' for a /cowork page), at: the store's clock at that tab's own last
  // accepted post that states its reads (any accepted post for a page that states none; the keep-alive for a page not yet known),
  // reads: whether its page states its reads (true or false by the page's own posts; null: not yet known, a tab heard from only by the
  // relay's keep-alive, read as stating them), asked: the store's last answer to a post of that tab (true: state your reads; false: not;
  // undefined: never noted), asked_at: when that answer first said so, chrome: '' or Chrome's own report since that post ('frozen',
  // 'discarded') }.
  const coworkReaders = new Map();
  // sessionId -> { low: the lowest record sequence of the session the store holds (BigInt), asks: tab -> the requests of its whole history
  // answered to that tab since }: the store's records of the session rest on a bound page's read that did not reach the session's first
  // record, joined into a store that held none of them (the restart rule above). A bound read whose records reach that record (sequence 1,
  // where a native history starts: cowork-chat-main.js, the endpoint's oldest page states no older cursor below it; the page's whole read
  // begins there) ends it; so does a store that holds none of the session's records again. A read that opens at or below every record the
  // store holds of the session extends that history downward (a tab whose reads lag another's, a post sent again) and is not asked.
  const coworkPartial = new Map();
  // At most this many requests per tab while the store's history of a session is partial: its first post, a read in flight when the word
  // came, one answer lost on its way. The page's whole read reaches sequence 1 and ends the request before that; the bound only keeps the
  // cost of a history that began elsewhere at a few whole reads, never a whole read at every read.
  const COWORK_RESTATE_ASKS = 3;
  // The lowest record sequence of a post that the store admits (lib/browser_cowork.js structuralEvent), or null for none.
  const lowestRecord = events => {
    let low = null;
    for (const raw of Array.isArray(events) ? events : []) {
      const event = structuralEvent(raw);
      if (!event) continue;
      const n = BigInt(event.sequence_num);
      if (low === null || n < low) low = n;
    }
    return low;
  };
  // sessionId -> { jobs, wakes } the session's census and schedules state, read at its last post (only while a page of it states its
  // reads; lib/browser_cowork_observation_hold.js coworkOutstandingWork over the store's own records, read as the live feed serves them).
  const coworkPending = new Map();
  // sessionId -> { top: the newest record sequence the store has served for the session (BigInt), at: the store's clock at the post
  // that first served it, the clock that post's reading record states }: when the session's records last moved (a told-no-hold page's
  // silence counts from then: readerLive).
  const coworkAdvanced = new Map();
  function noteCoworkAdvance(sessionId, sequence, at) {
    if (!/^\d{1,20}$/.test(String(sequence ?? ''))) return;
    const top = BigInt(sequence), prior = coworkAdvanced.get(sessionId);
    if (prior && prior.top >= top) return;
    coworkAdvanced.delete(sessionId);
    coworkAdvanced.set(sessionId, Object.freeze({ top, at }));
    if (coworkAdvanced.size > 200) coworkAdvanced.delete(coworkAdvanced.keys().next().value);
  }
  // A bound page's post of its binding and opt-in only: no record, no title, no research statement, no loss, nothing of a read. Stating
  // no reads, it is the relay's own keep-alive of the page (content-chatgpt.js scheduleBackgroundSend, and its notice of a privacy
  // change); stating them, the reader's statement of a read that found nothing new (cowork-chat-main.js stateHolding).
  const coworkBindingOnly = (body, chatBinding) => !!chatBinding && body.history !== true
    && !(Array.isArray(body.events) && body.events.length) && body.source_available !== false
    && !['native_title', 'research_status', 'level', 'event_source', 'response_witness', 'content', 'native_query_limit_metadata',
      'native_child_permission_metadata', 'native_child_permission_body'].some(key => Object.hasOwn(body, key));
  let coworkCensusAdapter = null, ingestingTab = null;
  const newestCoworkSnapshot = sessionId => {
    let best = null;
    for (const snap of byTabId.values()) if (coworkSnapshot(snap) && snap.conversation_id === sessionId && (!best || (snap.updated_at || '').localeCompare(best.updated_at || '') > 0)) best = snap;
    return best;
  };
  function coworkCensus() {
    if (!coworkCensusAdapter) coworkCensusAdapter = require('./cowork_content_feed').createCoworkContentFeedAdapter({ now: domNow,
      browserStore: { coworkHistory: coworkStore.history, findSnapshot: (_provider, sessionId) => newestCoworkSnapshot(sessionId) } });
    return coworkCensusAdapter;
  }
  // The pages of a session (the tabs whose snapshot is of it), each with its reading record.
  const coworkReadersOf = sessionId => [...byTabId.values()].filter(snap => coworkSnapshot(snap) && snap.conversation_id === sessionId)
    .map(snap => ({ tab: snap.tab_id, ...(coworkReaders.get(snap.tab_id)?.session_id === sessionId ? coworkReaders.get(snap.tab_id) : { at: 0, reads: false, chrome: '' }) }));
  // A page is reading unless Chrome reports its tab frozen or discarded, or it states its reads (or is not yet known: read as stating
  // them) and has been silent past the bound: told to state them (or never told), since its own last post or that word, whichever is
  // later; told not to, since the post that moved the session's records past its own last post (`advancedAt`: none, while they have
  // not moved). An older page (one whose own posts state no reads) reads while it shows the session.
  const readerLive = (reader, now, advancedAt = 0) => !reader.chrome && (reader.reads === false
    || (reader.asked === false ? !(advancedAt > reader.at) || now - advancedAt <= COWORK_READ_BOUND_MS
      : now - Math.max(reader.at, reader.asked_at || 0) <= COWORK_READ_BOUND_MS));
  const advancedAt = sessionId => coworkAdvanced.get(sessionId)?.at || 0;
  // Whether a tab still reads a session: the tab being posted from, or one whose snapshot is of the session and whose page is reading.
  function coworkTabReading(sessionId, tab) {
    if (!Number.isInteger(tab) || tab <= 0) return true;
    if (tab === ingestingTab) return true;
    const reader = coworkReadersOf(sessionId).find(r => r.tab === tab);
    return !!reader && readerLive(reader, domNow(), advancedAt(sessionId));
  }
  // The rule applies only to a session a page of which states its reads by its own posts (`reads` true; a page not yet known is none).
  function notePendingWork(sessionId) {
    if (!coworkReadersOf(sessionId).some(r => r.reads === true)) { coworkPending.delete(sessionId); return; }
    const { coworkOutstandingWork } = require('./browser_cowork_observation_hold');
    const work = coworkOutstandingWork({ snapshot: newestCoworkSnapshot(sessionId), census: coworkCensus(), taskId: 'session',
      wt: { kind: 'browser_chat', provider: 'claude', surface: 'cowork', conversation_id: sessionId, stream_optin: true }, nowMs: domNow() });
    coworkPending.set(sessionId, Object.freeze({ jobs: work.jobs, wakes: work.wakes }));
    if (coworkPending.size > 200) coworkPending.delete(coworkPending.keys().next().value);
  }
  // The read-time rule: the snapshot as served once the session's pages stopped reading while its row's own work is pending.
  function coworkReading(snap) {
    if (!coworkSnapshot(snap) || !coworkPending.has(snap.conversation_id)) return snap;
    const readers = coworkReadersOf(snap.conversation_id);
    if (!readers.some(r => r.reads === true)) return snap;
    const { unreadOutstanding } = require('./browser_cowork_observation_hold');
    const outstanding = unreadOutstanding(snap.native_state, coworkPending.get(snap.conversation_id));
    if (!outstanding) return snap;
    const now = domNow(), moved = advancedAt(snap.conversation_id);
    if (readers.some(reader => readerLive(reader, now, moved))) return { ...snap, outstanding_work: outstanding };
    const reason = readers.every(r => r.chrome) ? readers.every(r => r.chrome === 'discarded') ? 'discarded' : 'frozen' : 'silent';
    const since = Math.max(...readers.map(r => r.at));
    const { task_resume_hold, ...rest } = snap;
    void task_resume_hold;
    return { ...rest, outstanding_work: outstanding, native_state: 'unknown', generating: false, needs_input: false, completion_signal: false, cancel_signal: false,
      served_hold: { kind: 'page_unread', reason, outstanding, ...(since > 0 ? { since: new Date(since).toISOString() } : {}),
        ...(snap.served_hold?.kind ? { held: snap.served_hold.kind } : {}) } };
  }
  // Chrome's own report on a watched tab (the extension worker's hidden-tab pulse, background.js): 'frozen' or 'discarded' (its page
  // runs nothing, so it reads nothing), or 'running' again. It names the tab and the session its page last posted; it states no
  // observation (a page post is one, and ends the report).
  function noteCoworkTabState(body) {
    const tab = Number(body?.tab_id), sessionId = body?.session_id, state = body?.state;
    if (!Number.isInteger(tab) || tab <= 0 || !isCoworkSessionId(sessionId) || !['frozen', 'discarded', 'running'].includes(state)
      || Object.keys(body).some(k => !['tab_id', 'session_id', 'state'].includes(k))) return { ok: false, error: 'Exact Cowork tab, session and tab state required' };
    const reader = coworkReaders.get(tab);
    if (!reader || reader.session_id !== sessionId) return { ok: true, noted: false };
    coworkReaders.set(tab, Object.freeze({ ...reader, chrome: state === 'running' ? '' : state }));
    return { ok: true, noted: true };
  }
  // The server's answer to one accepted cowork-events post of a tab (server.js observation_hold), which the relay hands the page:
  // whether the page states its reads from now on (cowork-chat-main.js stateHolding). The relay hands the page the word of every
  // answer that states one, its own keep-alive's included, so each is noted here; an answer that states none (the store holds none of
  // the session's readable records) leaves the page's last word, and the record's. It names the tab and the session it posted; nothing
  // else changes.
  function noteCoworkHoldAnswer({ tab_id, session_id, hold } = {}) {
    const tab = Number(tab_id), reader = coworkReaders.get(tab);
    // Only a bound /chat page is handed the word (content-chatgpt.js: a post with its binding).
    if (!Number.isInteger(tab) || tab <= 0 || typeof hold !== 'boolean' || !reader || reader.session_id !== session_id || !reader.chat) return false;
    const asked_at = !hold ? 0 : reader.asked === true ? reader.asked_at : domNow();
    if (reader.asked !== hold || reader.asked_at !== asked_at) coworkReaders.set(tab, Object.freeze({ ...reader, asked: hold, asked_at }));
    return true;
  }
  // The Code store's served hold policy: likewise, the live one unless a caller names one.
  const codeStore = createBrowserCodeStore({ now: options.now, holdPolicy: options.codeHoldPolicy ?? LIVE_HOLD_POLICY });
  const codeUsageStore = require('./browser_code_usage').createBrowserCodeUsageStore({now:options.now,getSnapshot:codeStore.find,getConsent:metadataSourceConsent});
  const claudeLimitsStore = require('./browser_claude_limits').createBrowserClaudeLimitsStore({ now: options.now, getConsent: metadataSourceConsent });
  const geminiLimitsStore = createBrowserGeminiLimitsStore({ now: options.now, getAuthority: (cid, tabId) => {
    const row = byTabId.get(tabId);
    return row?.provider === 'gemini' && row.conversation_id === cid && exactGeminiChatUrl(cid, row.url)
      ? metadataSourceConsent('gemini', cid, tabId) : null;
  } });
  const coworkQueryLimitsStore=require('./browser_cowork_query_limits_store').createCoworkBrowserQueryLimitsStore({now:options.now,getMetadataConsent:metadataSourceConsent,
    boundSession:chatId=>boundChatSession(chatId),sessionChat:sessionId=>chatOfSession.get(sessionId)||''});
  const coworkPermissionModule=require('./cowork_browser_child_permissions');
  const coworkPermissionStore=coworkPermissionModule.createCoworkBrowserChildPermissionsStore({now:options.now,getMetadataConsent:metadataSourceConsent});
  const coworkPermissionBodyStore=require('./cowork_browser_child_permission_body').createCoworkBrowserPermissionBodyStore({now:options.now,
    getAdmissionFrame:(id,tab)=>permissionBodyFrame(id,tab,coworkPermissionStore.get(id,tab)),
    getPublicationFrame:(task,watch,row,inspect)=>inspect()?permissionBodyFrame(watch.conversation_id,watch.tab_id,coworkPermissionStore.read(task,watch,row)):null,
    getCapturePublicationFrame:(task,watch,row,inspect,readRootFrame)=>{if(inspect()!==true)return null;const metadata=coworkPermissionStore.read(task,watch,row),at=domNow(),root=readRootFrame(task.id);if(!root||typeof root!=='object'||require('node:util').types.isProxy(root)||![Object.prototype,null].includes(Object.getPrototypeOf(root))||Reflect.ownKeys(root).some(k=>typeof k!=='string'||!Object.hasOwn(Object.getOwnPropertyDescriptor(root,k),'value'))||!Number.isSafeInteger(root.at)||root.at<at)return null;const id=watch.conversation_id,tab=watch.tab_id;if(!metadata||metadata.native_session_id!==id)return null;const consent=metadataSourceConsent('claude',id,tab),cell=bodyConsentByTab.get(tab),owned=cell?.provider==='claude'&&cell.cid===id,body=owned?{allowed:cell.allowed,epoch:cell.epoch,source_key:JSON.stringify(['claude',id,tab,cell.document])}:{allowed:false,epoch:null,source_key:null},known=owned&&cell.pending!==true&&typeof cell.policy==='boolean';return{at:root.at,metadata:consent.allowed&&consent.epoch===metadata.metadata_source_epoch&&consent.source_key===metadata.source_key&&coworkPermissionStore.currentMetadataReport(metadata,root.at)?metadata:null,body:{...body,policy_known:known,policy_allowed:known?cell.policy:null},root};}});
  function permissionBodyFrame(id,tab,metadata){return permissionBodyFramePassive(id,tab,metadata,domNow());}
  function permissionBodyFramePassive(id,tab,metadata,at){const body=sourceConsent('claude',id,tab),consent=metadataSourceConsent('claude',id,tab);
    return {at,body,metadata:metadata&&consent.allowed&&consent.epoch===metadata.metadata_source_epoch&&consent.source_key===metadata.source_key&&coworkPermissionStore.currentMetadataReport(metadata,at)?metadata:null};}
  function ingestCoworkChildPermissionBodies(raw){const p=coworkPermissionBodyStore.prepare(raw);if(!p){const md=raw&&Object.getOwnPropertyDescriptor(raw,'metadata')?.value;const cid=md&&Object.getOwnPropertyDescriptor(md,'session_id')?.value,tab=md&&Object.getOwnPropertyDescriptor(md,'tab_id')?.value;const c=sourceConsent('claude',cid,tab);coworkPermissionBodyStore.invalidateOwn(raw,c);return{ok:false,error:'Exact native historical request body packet required'};}
    const m=ingestCoworkChildPermissions(p.metadata);if(!m.ok){coworkPermissionBodyStore.invalidateOwn(raw,sourceConsent('claude',p.metadata.session_id,p.metadata.tab_id));return m;}
    const a=registerBodyConsent({...p.metadata,body_consent:p.body_consent,body_source_epoch:p.body_source_epoch},'claude',p.metadata.session_id,p.metadata.tab_id,true);
    if(!a.ok||a.pending||a.stale)return{ok:false,error:a.error||'Stale historical request body authority'};
    return coworkPermissionBodyStore.ingest(raw);}
  const geminiHistoryStore=require('./browser_gemini_history').createBrowserGeminiHistoryStore({now:options.now,getConsent:sourceConsent,
    getCurrentQuery:(cid,tab)=>{const snap=byTabId.get(tab),receipt=geminiDOMReceipts.get(tab);
      return snap?.provider==='gemini' && snap.conversation_id===cid && receipt?.cid===cid && receipt.native_query_id===snap.gemini_response_id && receipt.native_response_id===snap.gemini_completion_response_id
      ? {native_query_id:snap.gemini_response_id,native_response_id:receipt.native_response_id,generating:snap.generating,source_available:geminiDOMWork.get(tab)?.query !== receipt.native_query_id || geminiDOMWork.get(tab)?.stopped !== true,
        failure_signal:snap.failure_signal,
        dom_query_observed_at_ms:receipt.at,dom_query_body_epoch:receipt.epoch,dom_query_source_key:receipt.sourceKey,
        gemini_completion_query_id:snap.gemini_completion_query_id,gemini_completion_response_id:snap.gemini_completion_response_id}:null;}});
  const chatgptHistoryStore=require('./browser_chatgpt_history').createBrowserChatGptHistoryStore({now:options.now,getBodyConsent:sourceConsent,getMetadataConsent:metadataSourceConsent,
    getCurrentQuery:(cid,tab)=>{const snap=byTabId.get(tab),turn=chatgptCurrentTurnByKey.get(`chatgpt:${cid}`);
      // R1 (chatgpt.com layout of 2026-10-03, D0 2026-11-08): a page whose DOM states no message ids at all binds its history by the
      // stream's own native turn identity instead (turn_started: the input message's turn_exchange_id and id), never by the DOM.
      // Its title snapshot is the page's own title at that snapshot (as the DOM pair binding states its receipt's).
      if(snap?.provider==='chatgpt'&&snap.conversation_id===cid&&!snap.user_message_id&&!snap.chatgpt_current_message_id&&turn?.turn_id&&turn.user_message_id){
        const page=chatgptUnpairedTitles.get(tab),age=domNow()-Number(page?.at);
        const clockCurrent=turn.tab_id===tab&&page?.cid===cid&&Number.isFinite(age)&&age>=0&&age<=chatgptDOMLeaseMs&&!snap.native_turn_pending;
        return{native_working_turn_id:turn.turn_id,native_turn_exchange_id:turn.turn_id,native_user_message_id:turn.user_message_id,binding_basis:'native-stream-turn-identity',clock_current:clockCurrent,
          ...(page?.cid===cid?{native_title_snapshot:page.title,native_title_snapshot_at:page.at}:{}),generating:snap.generating,source_available:!snap.failure_signal};}
      const receipt=chatgptDOMReceipts.get(tab),age=domNow()-Number(receipt?.at);
      if(snap?.provider!=='chatgpt'||snap.conversation_id!==cid||receipt?.cid!==cid||receipt.epoch!==sourceConsent('chatgpt',cid,tab).epoch||receipt.human!==snap.user_message_id||receipt.assistant!==snap.chatgpt_current_message_id||!Number.isFinite(age)||age<0||age>chatgptDOMLeaseMs)return null;
      const presentPair=typeof snap.chatgpt_current_message_id==='string';
      const title={native_title_snapshot:receipt.title,native_title_snapshot_at:receipt.at};
      if(turn)return snap.user_message_id===turn.user_message_id?{native_working_turn_id:turn.turn_id,native_user_message_id:turn.user_message_id,
        ...(presentPair?{native_message_id:snap.chatgpt_current_message_id,clock_current:true}:{}),...title,generating:snap.generating,source_available:!snap.failure_signal&&!snap.native_turn_pending}:null;
      return presentPair&&['native-thread-search-selection-ids','native-message-role-ids-completed-actions'].includes(snap.chatgpt_message_pair_source)?{native_user_message_id:snap.user_message_id,native_message_id:snap.chatgpt_current_message_id,...title,binding_basis:'native-current-DOM-message-pair',clock_current:true,generating:snap.generating,source_available:!snap.failure_signal&&!snap.native_turn_pending}:null;}});
  const grokHistorySignals=require('../extensions/chat-watch/grok-history-signals');
  const grokHistoryStore=require('./browser_grok_history').createBrowserGrokHistoryStore({now:options.now,getBodyConsent:sourceConsent,getMetadataConsent:metadataSourceConsent,
    getCurrentQuery:(cid,tab)=>{const snap=byTabId.get(tab),receipt=grokDOMReceipts.get(tab),permission=sourceConsent('grok',cid,tab);
      if(snap?.provider!=='grok'||snap.conversation_id!==cid||receipt?.cid!==cid||receipt.epoch!==permission.epoch||receipt.sourceKey!==permission.source_key)return null;
      return {...receipt.pair,url:snap.url,provider:'grok',surface:'chat',conversation_id:cid,tab_id:tab,source_available:snap.grok_history_source_available===true,
        generating:snap.generating,failure_signal:snap.failure_signal,dom_query_observed_at_ms:receipt.at,dom_query_body_epoch:receipt.epoch,
        dom_query_source_key:receipt.sourceKey,dom_query_document_epoch:receipt.document};}});
  // claude.ai /chat, never upgraded: the conversation's own chat tree (Chat Watch's read), under the tab's body consent and never
  // for a chat bound to a workspace session (lib/browser_claude_chat_tree.js).
  const claudeChatTreeStore = require('./browser_claude_chat_tree').createBrowserClaudeChatTreeStore({ now: options.now, getConsent: sourceConsent,
    boundSession: chatId => boundChatSession(chatId) });
  const metadataConsentByTab = new Map(), retiredMetadataDocumentsByTab = new Map();
  const claudeToolStore = require('./browser_claude_tools').createBrowserClaudeToolStore({ now: options.now, getSourceConsent: sourceConsent });
  // `designSourceStaleMs` exists for REPLAY only and nothing in the server passes it, so live
  // behaviour is byte-identical: the option is undefined there and browser_design.js keeps its own
  // SOURCE_STALE_MS default. See lib/claude_web_recording.js for why a replay has no heartbeat to
  // measure freshness against.
  const designStore = createBrowserDesignStore({ now: options.now, staleMs: options.designSourceStaleMs });
  const designUsageStore = require('./browser_design_usage').createBrowserDesignUsageStore({ now: options.now, snapshotFor: designStore.find });
  const designChildRequestStore=require('./design_child_metadata').createDesignChildMetadataStore({now:options.now,getSnapshot:designStore.find,
    getSourceConsent:p=>({body:sourceConsent('claude',p.conversation_id,p.tab_id),metadata:metadataSourceConsent('claude',p.conversation_id,p.tab_id)})});

  // Merged transport (2026-11-04): chat uuid -> the workspace session its own page reads bound it to
  // (cowork-watch-signals.js cleanChatBinding), with the strongest basis stated for that pair. One session per chat and
  // one chat per session: a statement that disagrees with an admitted one is refused, with one exception: a route
  // redirect (an inference from the page's navigation, the weakest basis) yields to the site's own record of the chat
  // (its session's tag or its list item); two records never re-point each other. A page whose own reads contradict a
  // binding it stated withdraws it (withdrawChatBinding). Durable facts of a conversation, not of a tab; bounded,
  // oldest first out.
  const REDIRECT_BASIS = 'cowork-route-redirect';
  const chatBindings = new Map(), chatOfSession = new Map();
  function admitChatBinding(value, tabId) {
    const binding = cleanChatBinding(value);
    if (!binding) return null;
    const held = chatBindings.get(binding.chat_id), chat = chatOfSession.get(binding.session_id);
    const conflicts = [...(held && held.session_id !== binding.session_id ? [[binding.chat_id, held]] : []),
      ...(chat && chat !== binding.chat_id ? [[chat, chatBindings.get(chat)]] : [])];
    if (conflicts.length) {
      if (binding.basis === REDIRECT_BASIS || conflicts.some(([, other]) => other?.basis !== REDIRECT_BASIS)) return null;
      for (const [otherChat, other] of conflicts) releaseChatBinding(otherChat, other.session_id, tabId);
    }
    // A redirect statement of an admitted pair never downgrades the record that admitted it.
    const basis = held?.session_id === binding.session_id && binding.basis === REDIRECT_BASIS ? held.basis : binding.basis;
    chatBindings.delete(binding.chat_id); chatBindings.set(binding.chat_id, { session_id: binding.session_id, basis });
    chatOfSession.set(binding.session_id, binding.chat_id);
    while (chatBindings.size > 500) {
      const [oldChat, old] = chatBindings.entries().next().value;
      chatBindings.delete(oldChat); if (chatOfSession.get(old.session_id) === oldChat) chatOfSession.delete(old.session_id);
    }
    return binding;
  }
  // Release one pair: the chat is an ordinary /chat conversation again (its DOM snapshots, /completion tools and limits
  // are its own once more) and a later binding of either side is admitted. The tab's own bound row of that pair leaves
  // with it, and the tab's consent revision returns from the session to the chat page it was stated on (the page's one
  // revision moved to the session with the binding: registerBodyConsent `rebound`), withdrawing what it disclosed there.
  // Its metadata consent revision returns the same way (it moved to the session with the usage-limit report the page read
  // through the binding: registerMetadataConsent `rebound`), withdrawing that tab's reports of the session.
  function releaseChatBinding(chat, session, tabId) {
    const held = chatBindings.get(chat)?.session_id === session;
    if (held) { chatBindings.delete(chat); if (chatOfSession.get(session) === chat) chatOfSession.delete(session); }
    const row = Number.isInteger(tabId) ? byTabId.get(tabId) : null;
    if (row?.provider === 'claude' && row.surface === 'cowork' && row.conversation_id === session && row.chat_conversation_id === chat) {
      byTabId.delete(tabId); coworkStore.clearTitle(session, tabId);
      const cell = bodyConsentByTab.get(tabId);
      if (cell?.provider === 'claude' && cell.cid === session) {
        clearOwnedBodies('claude', session, tabId);
        Object.assign(cell, { cid: chat, source_key: JSON.stringify(['claude', chat, tabId, cell.document]) });
      }
      const metadata = metadataConsentByTab.get(tabId);
      if (metadata?.provider === 'claude' && metadata.cid === session) {
        coworkQueryLimitsStore.revoke(session, tabId); coworkPermissionStore.revoke(session, tabId); coworkPermissionBodyStore.revoke(session, tabId);
        Object.assign(metadata, { cid: chat, source_key: JSON.stringify(['claude', chat, tabId, metadata.document]) });
      }
    }
    return held;
  }
  // The page withdrew a binding it stated (cowork-chat-main.js: a record of its chat, or a statement that outranks it,
  // contradicted it). The packet names that binding from that chat's own page and carries nothing else; it never admits.
  function withdrawChatBinding(body, tabId) {
    const binding = cleanChatBinding(body.chat_binding);
    if (!binding || coworkSessionFromUrl(body.url) || pageChatId(body.url) !== binding.chat_id || body.session_id !== binding.session_id
      || !Array.isArray(body.events) || body.events.length) return { ok: false, error: 'Exact /chat workspace session binding withdrawal required' };
    const released = releaseChatBinding(binding.chat_id, binding.session_id, tabId);
    return { ok: true, released, snapshot: { tab_id: tabId, provider: 'claude', conversation_id: binding.session_id, url: body.url,
      chat_conversation_id: binding.chat_id, chat_binding_withdrawn: true, updated_at: new Date().toISOString() } };
  }
  function boundChatSession(chatId) { return chatBindings.get(String(chatId || '').toLowerCase())?.session_id || ''; }
  // The workspace session a report read on a bound /chat page states that chat bound to (the binding it carries beside its records,
  // cowork-chat-main.js queryLimitPacket), when the report was read on `chat`'s own page and the binding contradicts none Orchestra
  // holds for the chat or the session (the quota store's own admission rule, lib/browser_cowork_query_limits_store.js held); else ''.
  function statedChatSession(value, url, chat) {
    const binding = cleanChatBinding(value);
    if (!binding || !chat || binding.chat_id !== chat || pageChatId(url) !== chat) return '';
    const heldSession = boundChatSession(chat), heldChat = chatOfSession.get(binding.session_id) || '';
    return (!heldSession || heldSession === binding.session_id) && (!heldChat || heldChat === chat) ? binding.session_id : '';
  }
  function ingestCoworkEvents(body) {
    const tabId = Number(body?.tab_id);
    const sessionId = body?.session_id;
    // Capture current internal permission before a failed route/body admission.
    // The store matches canonical owner and epoch; posted aliases cannot select
    // or revoke a different tab/conversation's progress receipt.
    const previousProgressOwner=body?.provider==='claude'&&isCoworkSessionId(sessionId)&&Number.isInteger(body?.tab_id)
      ? sourceConsent('claude',sessionId,body.tab_id) : null;
    const refuseProgress=error=>{coworkStore.invalidateProgressAcquisition(sessionId,body?.events,body,previousProgressOwner,true);return {ok:false,error};};
    if (!Number.isInteger(tabId) || tabId <= 0 || body.provider !== 'claude'
      || !isCoworkSessionId(sessionId) || coworkPageSession(body.url, body.chat_binding) !== sessionId
      || body.host || body.remote_host || body.source === 'ssh'
      || ['conversation_id','conversationId','sessionId','conversationUuid'].some(k=>Object.hasOwn(body,k)&&body[k]!==sessionId)) {
      return refuseProgress('Exact Cowork tab, page URL and session identity required');
    }
    if (body.chat_binding_withdrawn === true) return withdrawChatBinding(body, tabId);
    // A /chat/<uuid> page is a Cowork page only through its binding, and only one consistent with every admitted one.
    const chatBinding = coworkSessionFromUrl(body.url) ? null : admitChatBinding(body.chat_binding, tabId);
    if (!coworkSessionFromUrl(body.url) && !chatBinding) return refuseProgress('Conflicting /chat workspace session binding');
    // A definitely malformed NEW progress acquisition must not register a
    // foreign consent tuple and clear an established owner's body. OFF/source
    // loss/privacy packets and valid partial worker streams retain old paths.
    if(body.body_consent===true&&body.stream_optin===true&&body.source_available!==false
      && !(previousProgressOwner?.allowed===true&&previousProgressOwner.epoch===body.body_source_epoch)
      && coworkStore.progressAcquisitionMalformed(sessionId,body.events,body))return refuseProgress('Malformed new Cowork progress acquisition');
    const admitted = prepareDedicatedBody(body, sessionId);
    if (admitted.error) return refuseProgress(admitted.error);
    // A bound page's read of the session's records, and whether the store held any record of the session before it (the restart rule,
    // coworkPartial, below).
    const boundRecords = !!chatBinding && body.history === true && Array.isArray(body.events) && body.events.length > 0;
    const heldNone = boundRecords && coworkStore.history(sessionId) === null;
    // The tab being posted from reads the session (coworkTabReading): its own research statements count while the store serves this post.
    ingestingTab = tabId;
    let result;
    try { result = coworkStore.ingest(sessionId, body.events, admitted.body, admitted.consent); } finally { ingestingTab = null; }
    if (!result.ok) return result;
    // This tab's page was heard from now (the frozen-tab rule above): its reading record, and whether that page states its reads (a bound
    // /chat page of Chat Watch 0.9.72; cowork-watch-signals.js packetMetadata keeps the word only beside a chat binding). The relay's own
    // keep-alive (coworkBindingOnly, stating no reads) of the bound page of the same chat whose page states its reads, or is not yet
    // known, is no read: the record stays. A keep-alive from a tab with no reading record of that page starts one not yet known (`reads`
    // null: the third review's S1). Any other post replaces it (one that states no reads: an older page's read, even in a tab whose page
    // stated them).
    const statesReads = body.states_reads === true && !!chatBinding, chat = chatBinding?.chat_id || '';
    const bindingOnly = coworkBindingOnly(body, chatBinding), keepAlive = bindingOnly && !statesReads;
    const prior = coworkReaders.get(tabId), samePage = prior?.session_id === sessionId && prior.chat === chat, heardAt = domNow();
    if (!(samePage && prior.reads !== false && keepAlive)) {
      coworkReaders.delete(tabId);
      coworkReaders.set(tabId, Object.freeze({ session_id: sessionId, chat, at: heardAt, reads: statesReads ? true : keepAlive && !samePage ? null : false,
        ...(samePage && typeof prior.asked === 'boolean' ? { asked: prior.asked, asked_at: prior.asked_at } : {}), chrome: '' }));
      if (coworkReaders.size > 500) coworkReaders.delete(coworkReaders.keys().next().value);
    }
    const snapshot = { tab_id: tabId, provider: 'claude', conversation_id: sessionId,
      url: body.url,
      ...(chatBinding ? { chat_conversation_id: chatBinding.chat_id, chat_binding_basis: chatBinding.basis } : {}),
      last_user_preview: '', failure_signal: false, extension_version: String(body.extension_version || '').slice(0, 30),
      updated_at: new Date().toISOString(), ...result.snapshot };
    // Two views of the same native cloud task share ordered lifecycle facts.
    for (const [key, existing] of byTabId) {
      if (existing.provider === 'claude' && existing.conversation_id === sessionId) {
        byTabId.set(key, { ...existing, ...Object.fromEntries(Object.entries(result.snapshot).filter(([k])=>!k.startsWith('title')&&k!=='native_title_available')), updated_at: snapshot.updated_at });
      }
    }
    byTabId.set(tabId, snapshot);
    // The session's pending work as its records now state it, read while a page of it states its reads (the frozen-tab rule above), and
    // whether its records moved past what the store served before this post (a told-no-hold page's silence counts from then).
    notePendingWork(sessionId);
    noteCoworkAdvance(sessionId, result.snapshot.native_sequence, heardAt);
    // A bound page's post that stands on an earlier read of its own, to a store holding none of the session's records (a restarted
    // server, or one that forgot the session): the reads it stands on went to a store that is gone, so its "nothing new" cannot be
    // served from here. The answer asks the page to restate its whole history at its next read (history_reset, as for an unjoined
    // post; the page restates its chat's name after it), so the row is read again within one read. Such posts:
    //   - the page's statement that its read found nothing new (cowork-chat-main.js stateHolding: it states its reads and carries
    //     nothing else; the page makes it only once a read of its own stands published). Until the batch 10 review of 0.9.72 (M2) it
    //     was answered unknown with no hold, and a Done row whose job or wake was pending stayed Unknown while its page read on;
    //   - the relay's keep-alive (coworkBindingOnly) from a tab the store has not heard from for the session: the relay keeps a page
    //     alive only after the page's own first post in its document, which the worker delivers first, so on a fresh page the store
    //     holds that post (its reading record) before any keep-alive, and a keep-alive from a tab it holds no record of reaches a store
    //     that lost the page's posts. Until the re-review (M1) it was answered with no hold and no request after a restart, the page
    //     stopped stating its reads, and the row stayed Unknown while the page read on. An older page's keep-alive is asked too, and its
    //     next read restates its history (one whole read after a restart; its census is served again at once).
    // A page's own first posts (its title, or a research statement, before its first read's history) stand on no read, so none of them
    // is asked.
    // A bound page's read of records is asked when it does not reach the session's first record and joins a store that held none of the
    // session's records (the third review of 0.9.72, M1: the page's first post to a restarted server, a read of a woken turn, a Monitor
    // line, a job's end or the next records of a turn in flight, which the reader posts with its 20-record overlap only). The store joins
    // it and holds that window alone (coworkPartial): its served state is the window's (Unknown with no query retained, a turn's state
    // without the records below it) and its census misses the jobs and wakes the window does not hold. Until a read reaching the session's
    // first record joins (the page's whole read: one per page after a restart, as for the statement and the keep-alive), each bound post of
    // the session that stands on a read the store lacks is asked too (a read of records opening above every record the store holds, the
    // page's statement, a keep-alive from a tab not heard from), so an answer lost on its way to the page is asked again at its next post,
    // at most COWORK_RESTATE_ASKS times per tab; and the answers state no hold word (`history_partial`, server.js): the page keeps its
    // last word. A store that holds the session's records from its first record asks nothing (a page's first read, the whole history, and
    // every later read of a running server).
    const episode = heldNone ? null : coworkPartial.get(sessionId) || null;
    // One more request of this tab's whole history while the store's history of the session is partial, within its bound.
    const ask = () => {
      const now = coworkPartial.get(sessionId), n = now?.asks.get(tabId) || 0;
      if (!now || n >= COWORK_RESTATE_ASKS) return false;
      coworkPartial.set(sessionId, Object.freeze({ ...now, asks: new Map([...now.asks, [tabId, n + 1]]) }));
      return true;
    };
    let partialRead = false;
    const low = boundRecords && result.history_reset !== true ? lowestRecord(body.events) : null;
    if (low !== null && (heldNone || episode)) {
      coworkPartial.delete(sessionId);
      if (low > 1n) {
        coworkPartial.set(sessionId, Object.freeze({ low: episode && episode.low < low ? episode.low : low, asks: episode?.asks || new Map() }));
        if (coworkPartial.size > 200) coworkPartial.delete(coworkPartial.keys().next().value);
        partialRead = (!episode || low > episode.low) && ask();
      }
    } else if (episode && low === null && coworkStore.history(sessionId) === null) coworkPartial.delete(sessionId);
    const partial = coworkPartial.has(sessionId);
    const restate = bindingOnly && (statesReads || !(prior && prior.session_id === sessionId))
      && (result.snapshot.source_available !== true && coworkStore.history(sessionId) === null || partial && ask());
    // The store found this bound page's history post unjoined (lib/browser_cowork.js boundTops): the answer tells the page.
    // A settle first seen after its 15 s hold ran out is answered (and applied to the watch) released at once.
    return { ok: true, snapshot: releasedCowork(snapshot), ...(result.history_reset === true || restate || partialRead ? { history_reset: true } : {}),
      ...(partial ? { history_partial: true } : {}) };
  }
  function prepareDedicatedBody(body, cid) {
    if (!bodyEpoch(body?.body_source_epoch) || typeof body.body_consent !== 'boolean') {
      const old = bodyConsentByTab.get(body?.tab_id);
      if (old) { withholdConsent(old); clearOwnedBodies(old.provider, old.cid, body.tab_id); }
      return { body: old ? { ...body, stream_optin: false, content: undefined } : body, legacy: true };
    }
    const prior = bodyConsentByTab.get(body.tab_id);
    const admission = registerBodyConsent({ ...body, body_consent: body.body_consent && body.source_available !== false }, 'claude', cid, body.tab_id, true);
    if (!admission.ok || admission.stale) return { error: admission.error || 'Stale body source' };
    if(admission.current)admission.current.policy=body.body_consent;
    // Native source loss is pending evidence, not a UI consent revocation. A later
    // validated native observation may recover the same still-permitted config. A loss
    // claiming "on" at a revision the page withdrew recovers nothing: it stays withdrawn.
    const withdrawn = prior && admission.current && prior.allowed === false && !prior.pending && prior.epoch === admission.current.epoch
      && prior.provider === admission.current.provider && prior.cid === admission.current.cid;
    if (admission.current && body.body_consent === true && body.source_available === false && !withdrawn) admission.current.pending = true;
    return { consent: admission.current ? {allowed:admission.current.allowed,epoch:admission.current.epoch,source_key:admission.current.source_key} : null,
      body: { ...body, stream_optin: admission.current?.allowed === true && body.stream_optin === true,
      ...(!admission.current?.allowed ? { content: undefined } : {}) } };
  }
  function ingestGrokHistory(body){return grokHistoryStore.ingest(body);}
  function ingestGeminiHistory(body){return geminiHistoryStore.ingest(body);}
  function ingestClaudeChatTree(body) { return claudeChatTreeStore.ingest(body); }
  // An admitted history response that is the CURRENT native turn's own qualified final (the stream's turn identity: its
  // turn_exchange_id and input message id) states that turn's native finish (R1): the caller completes it. Deep research has
  // its own done (its intro reply is a finished message while the research runs): a research the server knows in flight, or
  // one the extension worker held the record for (deep_research_hold: research evidence about that turn, background.js
  // chatgptResearchHoldsTurn), states no finish; a held record is kept for the turn's release instead
  // (completeFromChatgptRecord below, which server.js and the replay share).
  // The current native turn whose qualified final this record states, held or not (no research check).
  function chatgptRecordTurn(body){
    if(body?.event_kind!=='history_response'||body.native_final_qualified!==true)return null;
    const cid=normalizeConversationId(body.conversation_id),turn=chatgptCurrentTurnByKey.get(`chatgpt:${cid}`),low=v=>String(v||'').toLowerCase();
    if(!cid||!turn||turn.done||!turn.user_message_id||low(body.native_turn_exchange_id)!==turn.turn_id
      ||low(body.native_working_turn_id)!==turn.turn_id||low(body.native_user_message_id)!==turn.user_message_id)return null;
    return{conversation_id:cid,turn_id:turn.turn_id};}
  function chatgptRecordTurnDone(body){
    if(body?.deep_research_hold===true||deepResearchInFlight.has(`chatgpt:${normalizeConversationId(body?.conversation_id)}`))return null;
    return chatgptRecordTurn(body);}
  function ingestChatGptHistory(body){const result=chatgptHistoryStore.ingest(body);
    const done=result.ok?chatgptRecordTurnDone(body):null;
    return done?{...result,chatgpt_native_turn_done:done}:result;}
  // MF1 (2026-11-08): the completion the extension worker posted while research evidence about the CURRENT native turn held it
  // (deep_research_hold: a research arm raised during that turn, or the research card mounting during it). The store keeps the
  // turn it would have completed: the worker's release (chatgpt_hold_release) completes that turn when the hold ended without a
  // research completion, and the research's own completion (chatgpt_deep_research) marks the turn done and drops it. A newer
  // native turn, or that turn's completion, drops it too. Ids only.
  function holdChatgptCompletion(cid,turn,source){
    if(!turn||turn.done)return false;
    const key=`chatgpt:${cid}`,held=chatgptHeldByKey.get(key);
    if(held&&held.turn_id===turn.turn_id){held.sources.add(source);return true;}
    chatgptHeldByKey.set(key,{turn_id:turn.turn_id,user_message_id:turn.user_message_id,sources:new Set([source])});return true;}
  /**
   * The record route's composition, shared by server.js /chatgpt-history and the replay's chatgpt_history events (SF2): an admitted
   * record of the current native turn's own qualified final marks that turn done (R1) unless research holds it, in which case a
   * worker-held record (deep_research_hold) is kept as that turn's held completion. Returns the turn marked done, or null.
   */
  function completeFromChatgptRecord(body){
    const turn=chatgptRecordTurn(body);if(!turn)return null;
    const key=`chatgpt:${turn.conversation_id}`;
    if(body.deep_research_hold===true){holdChatgptCompletion(turn.conversation_id,chatgptCurrentTurnByKey.get(key),'record');return null;}
    if(deepResearchInFlight.has(key))return null;
    return markBrowserChatgptTurnDone(turn.conversation_id,turn.turn_id)?turn:null;}
  /**
   * The /complete gate for a ChatGPT completion, shared by server.js and the replay (SF2). Answers
   * { accepted, status, error?, held? } and applies the gate's own store effects (marking the native turn done, keeping a held one):
   *   chatgpt_dom            the page's DOM finish: only for the current native turn's user message; it finishes that turn's
   *                          watch (dom_finished) without marking the turn done, which a later generating snapshot of it resumes;
   *   chatgpt_stream_done    the stream's final of the current native turn, marking it done;
   *   chatgpt_deep_research  the research's own completion, tagged with the native turn its research armed during: one naming the
   *                          current turn marks it done and drops a held one; one naming another turn is refused (SF-A: an
   *                          earlier turn's research ending during a newer turn closes nothing and keeps that turn's held
   *                          completion); one naming no turn (a worker with no binding, the public build) is taken as before;
   *   chatgpt_hold_release   the worker's release of a hold that ended without a research completion: completes the current
   *                          native turn only when this store keeps a held completion of exactly that turn, no research runs and
   *                          none was served Unknown;
   *   chatgpt_research_unreadable  research of the current native turn seen but unreadable (hold-v2): answers unknown (the row is
   *                          served Unknown, server.js), marking the turn research_unreadable; another turn's is refused;
   *   (none)                 a legacy post (the public build, a worker without a native binding): while a native turn is current,
   *                          not done and its watch not finished by its DOM, it is accepted only as that turn's own stream final
   *                          (it states that turn's id), else refused (SF4: a turnless realtime [DONE] after a worker restart
   *                          cannot close a bound turn).
   * deep_research_hold on a DOM or stream final the gate admits keeps it as the current turn's held completion (accepted false,
   * held true, status 200): research evidence about that turn holds it.
   */
  function admitChatgptComplete(body){
    const cid=normalizeConversationId(body?.conversation_id),key=`chatgpt:${cid}`,turn=chatgptCurrentTurnByKey.get(key);
    const source=typeof body?.completion_source==='string'?body.completion_source:'',low=v=>String(v||'').trim().toLowerCase();
    const held=body?.deep_research_hold===true&&!!turn&&!turn.done;
    if(source==='chatgpt_dom'){
      if(!browserChatgptDomIsCurrent(cid,body.user_message_id))return{accepted:false,status:409,error:'ChatGPT DOM completion requires the current native user message'};
      if(held){holdChatgptCompletion(cid,turn,'dom');return{accepted:false,held:true,status:200};}
      if(turn&&!turn.done)turn.dom_finished=true;
      return{accepted:true,status:200};
    }
    if(source==='chatgpt_stream_done'){
      if(!browserChatgptTurnIsCurrent(cid,body.turn_id))return{accepted:false,status:409,error:'ChatGPT requires matching current native turn completion'};
      if(held){holdChatgptCompletion(cid,turn,'stream');return{accepted:false,held:true,status:200};}
      markBrowserChatgptTurnDone(cid,body.turn_id);return{accepted:true,status:200};
    }
    if(source==='chatgpt_deep_research'){
      const named=low(body.turn_id);
      if(named&&turn&&named!==turn.turn_id)return{accepted:false,status:409,error:'ChatGPT research completion names a turn other than the current native turn'};
      if(turn&&!turn.done&&named===turn.turn_id)markBrowserChatgptTurnDone(cid,turn.turn_id);
      chatgptHeldByKey.delete(key);return{accepted:true,status:200};
    }
    if(source==='chatgpt_research_unreadable'){
      // hold-v2 (Kaj, 2026-11-08: what Orchestra cannot track it serves as it sees, with no hold or timer): research of the current
      // turn is seen but its state cannot be read (research evidence about it, or its card mounting during it, with no in-frame
      // reading of the research; or that reading was lost mid-run: its frame unloaded, the page froze, or its owner went). The row is
      // served Unknown, never Done because time passed; the turn stays current, and its held finish is kept, released by nothing but
      // the research read again. It names the research's turn; another turn's is refused.
      const named=low(body.turn_id);
      if(turn&&(turn.done||named!==turn.turn_id))return{accepted:false,status:409,error:'ChatGPT research unreadable requires the current native turn'};
      if(turn)turn.research_unreadable=true;
      return{accepted:true,unknown:true,status:200};
    }
    if(source==='chatgpt_hold_release'){
      const h=chatgptHeldByKey.get(key);
      if(!h||!turn||turn.done||turn.research_unreadable||h.turn_id!==turn.turn_id||low(body.turn_id)!==turn.turn_id||deepResearchInFlight.has(key))
        return{accepted:false,status:409,error:'ChatGPT hold release requires a held completion of the current native turn'};
      markBrowserChatgptTurnDone(cid,turn.turn_id);return{accepted:true,status:200};
    }
    if(source)return{accepted:false,status:400,error:'Unknown ChatGPT completion source'};
    if(turn&&!turn.done){
      if(low(body?.turn_id)===turn.turn_id)markBrowserChatgptTurnDone(cid,turn.turn_id);
      else if(!turn.dom_finished)return{accepted:false,status:409,error:'ChatGPT requires a completion source or the current native turn'};
    }
    return{accepted:true,status:200};
  }
  // SF-C (2026-11-08), under hold-v2: a held completion's owner is the extension worker that held it: it releases the hold when the
  // research's countdown closes before any research ran (chatgpt_hold_release). Nothing will once the tab that bound the turn is
  // gone, shows another conversation or binds another conversation's turn, or its worker restarted (its research state is gone). A
  // hold no research backs any longer (no research in flight, none served Unknown: a countdown that closed whose release was lost)
  // is that turn's own finish held for nothing: these are the holds the server releases then, through the same gate (server.js). A
  // hold research in flight backs is that research's, whose source is lost: it is served Unknown (chatgptOwnerlessResearch below),
  // and one whose research was already served Unknown stays so: neither is Done because its owner went.
  // ownerGone(tab_id) says whether the tab that bound a turn lost it; keep names the conversation the tab shows now.
  function chatgptOwnerlessHolds(ownerGone,keep=''){
    const out=[];
    for(const [key,turn] of chatgptCurrentTurnByKey){
      const cid=key.slice('chatgpt:'.length),held=chatgptHeldByKey.get(key);
      if(cid===keep||!ownerGone(turn.tab_id)||turn.done||turn.research_unreadable||!held||held.turn_id!==turn.turn_id||deepResearchInFlight.has(key))continue;
      out.push({conversation_id:cid,turn_id:turn.turn_id});
    }
    return out;}
  // hold-v2: a turn whose research is in flight when its owner goes (the tab closed, left the turn's conversation or bound another
  // conversation's, or its worker restarted) is a research seen whose source is lost mid-run: served Unknown (server.js), never Done
  // because time passed, and never Working with nothing left to read it. These are those turns (each once: the gate marks it unreadable).
  function chatgptOwnerlessResearch(ownerGone,keep=''){
    const out=[];
    for(const [key,turn] of chatgptCurrentTurnByKey){
      const cid=key.slice('chatgpt:'.length);
      if(cid===keep||!ownerGone(turn.tab_id)||turn.done||turn.research_unreadable||!deepResearchInFlight.has(key))continue;
      out.push({conversation_id:cid,turn_id:turn.turn_id});
    }
    return out;}
  // The tab that bound a native turn closed, or bound another conversation's turn: that turn identity is the tab's and leaves with
  // it, with any hold left on it, so SF4 gates a conversation's untagged posts only while the tab that bound its turn keeps it.
  function forgetChatgptTabTurns(ownerGone,keep=''){
    let forgotten=0;
    for(const [key,turn] of [...chatgptCurrentTurnByKey]){
      if(key.slice('chatgpt:'.length)===keep||!ownerGone(turn.tab_id))continue;
      chatgptCurrentTurnByKey.delete(key);chatgptHeldByKey.delete(key);forgotten++;
    }
    return forgotten;}
  function ingestClaudeTools(body) {
    const p = require('../extensions/chat-watch/claude-browser-tool-signals').normalizePacket(body, { requireTab: true });
    if (!p) return { ok: false, error: 'Exact native Claude tool packet required' };
    if (boundChatSession(p.conversation_id)) return { ok: false, error: 'This conversation is served by its bound workspace session' };
    if (p.stream_optin && p.source_available && typeof p.body_consent === 'boolean') {
      const admission = registerBodyConsent(p, 'claude', p.conversation_id, p.tab_id);
      if (!admission.ok || admission.stale) return { ok: false, error: admission.error || 'Stale Claude tool body source' };
    }
    return claudeToolStore.ingest(p);
  }
  function ingestCodeEvents(body) {
    const page = codeSignals.pageIdentity(body?.url);
    if (!page || body.provider !== 'claude' || body.surface !== 'code' || body.session_id !== page.session_id
      || body.qualification?.session_id !== page.session_id || !Number.isInteger(body.tab_id) || body.tab_id <= 0) return { ok: false, error: 'Exact Code source required' };
    // Every answer for the session states the generation of the bodies held for it once this observation is
    // done (lib/browser_code.js contentGeneration; the code-events route returns it, refused or not), so the
    // page's worker learns when bodies its page disclosed were dropped and the page discloses them again.
    const answer = result => ({ ...result, content_generation: codeStore.contentGeneration(page.session_id) });
    const currentNative = codeStore.find(page.session_id, body.tab_id);
    if (body.body_consent_only === true && (!currentNative || currentNative.source_epoch !== body.source_epoch || body.events?.length)) return answer({ ok: false, error: 'Exact retained Code consent owner required' });
    const admitted = prepareDedicatedBody(body, page.session_id);
    if (admitted.error) return answer({ ok: false, error: admitted.error });
    if (body.body_consent_only === true) return answer({ ok: true,
      snapshot: maskCodeMetadataSnapshot(codeStore.find(page.session_id, body.tab_id)), content_accepted: 0 });
    const result = codeStore.ingest(admitted.body);
    if(result.ok && typeof body.metadata_consent==='boolean' && bodyEpoch(body.metadata_source_epoch)
      && result.snapshot?.source_epoch===body.source_epoch && result.snapshot?.metadata_source_epoch===body.metadata_source_epoch)
      registerMetadataConsent(body,'claude',page.session_id,body.tab_id,true);
    if (!result.ok && currentNative && currentNative.source_epoch === body.source_epoch) {
      // An exact repeat of the observation this tab last delivered (the same source epoch, sequence and
      // capture time: a worker's retry of a POST the server ingested but whose response was lost or came
      // after its bound) is that observation again, not lost evidence. It is acknowledged as already held
      // and changes nothing: its consent statement was applied above (prepareDedicatedBody), and a repeat
      // that no longer carries the body still drops the stored bodies, as any observation without one
      // does. Withholding them here emptied the session's rows until the page's next whole-window re-send,
      // since the page otherwise re-sends only its newest events' bodies (code-watch-main.js contentFor).
      if (String(currentNative.observation_sequence) === String(body.observation_sequence)
        && currentNative.source_observed_at === body.source_observed_at) {
        if (admitted.body.stream_optin !== true) codeStore.clearContent(page.session_id);
        return answer({ ok: true, duplicate: true, content_accepted: 0,
          snapshot: maskCodeMetadataSnapshot(codeStore.find(page.session_id, body.tab_id)) });
      }
      const current = bodyConsentByTab.get(body.tab_id);
      if (current && current.epoch === body.body_source_epoch) {
        // A refused observation (a stale or malformed one) is lost evidence, not a consent statement:
        // a permitted revision withholds its bodies until the page's next admitted observation
        // (pending), and a withdrawn one stays withdrawn.
        withholdConsent(current); clearOwnedBodies('claude', page.session_id, body.tab_id);
      }
    }
    return answer(result.ok ? { ...result, snapshot: maskCodeMetadataSnapshot(result.snapshot) } : result);
  }
  function codeMetadataAllowed(cid, tabId = null) {
    const candidates=Number.isInteger(tabId)?[codeStore.find(cid,tabId)]:codeStore.list().filter(s=>s.conversation_id===cid);
    return candidates.some(native=>{
      if(!native || native.source_available!==true || native.metadata_consent===false
        || !codeStore.metadataOwner(cid,native.tab_id))return false;
      const current=metadataConsentByTab.get(native.tab_id);
      if(!current)return true; // Retained legacy inputs without modern document authority.
      return current.provider==='claude' && current.cid===cid && current.allowed===true
        && current.epoch===native.metadata_source_epoch;
    });
  }
  // Why a Code row's metadata is masked, beside `metadata_consent: false` (which every masked row states, so on its own
  // it cannot tell a consent change from a lost source; review of Chat Watch 0.9.15, item 10), in codeMetadataAllowed's
  // terms: the tab's own source is unavailable; the tab's consent record names another provider or conversation; the
  // page's metadata consent is pending (a loss or a packet without a revision withheld it) or off (the page withdrew
  // it, or this source states it off); no current metadata owner (query, SDK and epochs) holds the tab's metadata; or
  // the source's metadata revision is not the consent's current one.
  function codeMetadataMaskReason(snapshot) {
    const native = Number.isInteger(snapshot.tab_id) ? codeStore.find(snapshot.conversation_id, snapshot.tab_id) : null;
    if (!native || native.source_available !== true) return 'source_unavailable';
    const current = metadataConsentByTab.get(native.tab_id);
    if (current && (current.provider !== 'claude' || current.cid !== snapshot.conversation_id)) return 'metadata_consent_other_source';
    if (current && current.allowed !== true) return current.pending ? 'metadata_consent_pending' : 'metadata_consent_off';
    if (native.metadata_consent === false) return 'metadata_consent_off';
    if (!codeStore.metadataOwner(snapshot.conversation_id, native.tab_id)) return 'no_current_metadata_owner';
    return 'metadata_revision_not_current';
  }
  function maskCodeMetadataSnapshot(snapshot) {
    if (!snapshot || codeMetadataAllowed(snapshot.conversation_id, snapshot.tab_id)) return snapshot;
    return { ...snapshot, metadata_consent: false, metadata_masked: codeMetadataMaskReason(snapshot),
      qualification: snapshot.qualification ? { ...snapshot.qualification, model: '' } : null };
  }
  function codeMetadataTab(cid,tabId) {
    if(Number.isInteger(tabId))return codeMetadataAllowed(cid,tabId)?tabId:null;
    return codeStore.list().filter(s=>s.conversation_id===cid&&codeMetadataAllowed(cid,s.tab_id))
      .sort((a,b)=>Date.parse(b.source_observed_at)-Date.parse(a.source_observed_at))[0]?.tab_id??null;
  }
  function codeStats(cid,tabId=null){const tab=codeMetadataTab(cid,tabId);return tab!==null?codeStore.stats(cid,tab):null;}
  // The row's native-records statement on the two claude.ai browser routes (Chat Watch 0.9.35; owner decision 2026-11-06,
  // "a version is a review hint, never a gate"): the build seen (the newest root init's own claude_code_version, a recorded
  // fact that gates nothing, for review) and each field a record check left unset, with its reason, so a reviewer and the
  // board see why it is unset. Small and inert: nothing reads it to decide anything. Cowork: the init's stated identity and
  // the worker quota store's unset cohort; Code: the build the newest root init the page posted states (a structural fact
  // of the init's envelope, which lib/browser_code.js workerBuilds records from every accepted post whatever the page's
  // metadata consent, as the Code runbook states) and its turn result's unset list cost (only under that consent, as the
  // cost itself).
  function claudeBrowserNativeRecordsFor(task,watch,row){try{
    if(watch?.kind!=='browser_chat'||watch.provider!=='claude'||!['cowork','code'].includes(watch.surface)||typeof watch.conversation_id!=='string')return null;
    const unread=[];let build=null;
    if(watch.surface==='cowork'){
      const events=coworkStore.history(watch.conversation_id)?.events||[];
      const init=events.filter(e=>e?.source==='worker'&&e.payload?.type==='system'&&e.payload.subtype==='init'
        &&e.cowork_agent_final_identity?.kind==='init'&&codeSignals.coworkWorkerBuild(e.cowork_agent_final_identity.version)).at(-1);
      if(init)build={worker_build:init.cowork_agent_final_identity.version,worker_build_sequence:String(init.sequence_num),
        ...(typeof init.created_at==='string'&&init.created_at?{worker_build_stated_at:init.created_at}:{})};
      const limits=coworkQueryLimitsStore.unsetFor(task,watch,row);
      if(limits)unread.push({field:'account_limits',reason:limits.reason,...(limits.sdk_version?{sdk_version:limits.sdk_version}:{})});
    }else{
      const seen=codeStore.workerBuild(watch.conversation_id);
      if(seen)build={worker_build:seen.build,worker_build_sequence:String(seen.sequence)};
      const turn=(codeStats(watch.conversation_id,Number.isInteger(watch.tab_id)?watch.tab_id:null)||[]).findLast(r=>r?.kind==='code_browser_turn_result');
      if(typeof turn?.cost_unset==='string'&&turn.cost_unset)unread.push({field:'session_cost',reason:turn.cost_unset,...(turn.result_event_id?{native_event_id:turn.result_event_id}:{})});
    }
    if(!build&&!unread.length)return null;
    return Object.freeze({source:'claude-browser-native-records',surface:watch.surface,...(build||{}),...(unread.length?{unread:Object.freeze(unread.map(u=>Object.freeze(u)))}:{})});
  }catch{return null;}}
  function codeMetadataOwner(cid,tabId) { return codeMetadataAllowed(cid,tabId) ? codeStore.metadataOwner(cid,tabId) : null; }
  function codeHistory(cid,tabId=null){
    const tab=codeMetadataTab(cid,tabId),history=codeStore.history(cid,tab??tabId);if(!history || tab!==null)return history;
    return {...history,qualification:history.qualification?{...history.qualification,model:''}:null,
      events:history.events.map(({stats,...event})=>event)};
  }
  function ingestCodeUsage(body) {
    const prepared=codeUsageStore.prepare(body);
    if(!prepared.ok)return prepared;
    const p=prepared.packet;
    const admitted=registerMetadataConsent(p,'claude',p.session_id,p.tab_id,true);
    if(!admitted.ok || admitted.stale)return {ok:false,error:admitted.error||'Stale Code metadata authority'};
    return codeUsageStore.ingest(p);
  }
  function ingestDesignObservations(body) {
    const project = designProjectFromUrl(body?.url);
    if (!project || body.provider !== 'claude' || body.project_id !== project || !Number.isInteger(body.tab_id)
      || body.tab_id <= 0 || !Array.isArray(body.observations)) return { ok: false, error: 'Exact Design source required' };
    const cid = `design:${project}:*`, admitted = prepareDedicatedBody(body, cid);
    if (admitted.error) return { ok: false, error: admitted.error };
    const result = designStore.ingest(admitted.body);
    if (result.ok) { const current = bodyConsentByTab.get(body.tab_id); if (current && current.cid === cid) { current.cids ||= new Set(); for (const snapshot of designStore.list()) if (snapshot.tab_id === body.tab_id && parseDesignIdentity(snapshot.conversation_id)?.project_id === project) current.cids.add(snapshot.conversation_id); } }
    if(result.ok){
      const metadata=registerMetadataConsent(body,'claude',cid,body.tab_id,true);
      if(metadata.current){metadata.current.design_source_epoch=body.source_epoch;metadata.current.cids=new Set(designStore.list()
        .filter(snapshot=>snapshot.tab_id===body.tab_id && parseDesignIdentity(snapshot.conversation_id)?.project_id===project).map(snapshot=>snapshot.conversation_id));}
    }
    // A refused observation withholds bodies without withdrawing the revision, as for Code above.
    if (!result.ok) { const current = bodyConsentByTab.get(body.tab_id); if (current) withholdConsent(current); clearOwnedBodies('claude', cid, body.tab_id); }
    return result;
  }
  // Stream-body signals (structural only), keyed by tab. Capped ring per tab so a long session can't
  // grow unbounded. The latest stream conversation_id is the authoritative attribution key for
  // ChatGPT/Gemini (closing the findings/10 §4 weak spot), so we also index it per tab.
  /** @type {Map<number, Array<object>>} */
  const streamSignalsByTabId = new Map();
  /** @type {Map<number, string>} */
  const streamConversationByTabId = new Map();
  const MAX_STREAM_SIGNALS_PER_TAB = 200;
  // Opt-in assistant-TEXT stream (FollowUps §3.3), keyed by `${provider}:${cid}`. Unlike the
  // structural signals above, this DOES hold model message content — populated only from the
  // dedicated /stream-body content endpoint, which the extension only posts to under the explicit
  // body-streaming opt-in. Keep a small ordered turn buffer, not just the newest message: a fast
  // follow-up can arrive before Live Feed's first poll, and replacing the single slot used to pair
  // Generation 2's body with Generation 1's prompt. Each turn still holds ONE evolving message.
  /** @type {Map<string, Array<object>>} */
  const streamBodyTurnsByKey = new Map();
  const MAX_STREAM_BODY_TURNS_PER_CONVERSATION = 12;
  const bodyConsentByTab = new Map();
  const retiredBodyDocumentsByTab = new Map();
  function bodyEpoch(value) {
    if (typeof value !== 'string') return null;
    const match = /^([A-Za-z0-9_-]{8,100}):(0|[1-9]\d{0,15})$/.exec(value);
    const revision = match && Number(match[2]);
    return match && Number.isSafeInteger(revision) ? { document: match[1], revision, epoch: value } : null;
  }
  function clearStreamBodies(providerFilter, conversationId, tabId) {
    if (typeof providerFilter !== 'string' || typeof conversationId !== 'string'
      || tabId !== undefined && (!Number.isInteger(tabId) || tabId <= 0)) return false;
    const provider = normalizeProvider(providerFilter), cid = normalizeConversationId(conversationId);
    if (!provider || !cid) return false;
    const key = `${provider}:${cid}`, previous = streamBodyTurnsByKey.get(key);
    if (!previous) return false;
    const keep = tabId === undefined ? [] : previous.filter(entry => Number.isInteger(entry.tab_id) && entry.tab_id !== tabId);
    if (keep.length) streamBodyTurnsByKey.set(key, keep); else streamBodyTurnsByKey.delete(key);
    // Content-free receipt metadata may remain. Consent/epoch fences deliberately survive.
    return keep.length !== previous.length;
  }
  function sourceConsent(providerFilter, conversationId, tabId) {
    const deny = { allowed: false, epoch: null, source_key: null };
    if (typeof providerFilter !== 'string' || typeof conversationId !== 'string'
      || !Number.isInteger(tabId) || tabId <= 0) return deny;
    const provider = normalizeProvider(providerFilter), cid = normalizeConversationId(conversationId);
    const current = bodyConsentByTab.get(tabId);
    const design = parseDesignIdentity(cid);
    const scope = design ? `design:${design.project_id}:*` : cid;
    if (!provider || !cid || !current || current.provider !== provider || current.cid !== scope || design && !current.cids?.has(cid)) return deny;
    const native = design ? designStore.find(cid, tabId) : codeStore.find(cid, tabId);
    if (native && native.source_available !== true && current.allowed) {
      current.allowed = false; current.pending = true; clearOwnedBodies(provider, scope, tabId);
    }
    return { allowed: current.allowed, epoch: current.epoch, source_key: JSON.stringify([provider, cid, tabId, current.document]) };
  }
  function clearOwnedBodies(provider, cid, tabId) {
    if(provider==='grok' && Number.isInteger(tabId))grokHistoryStore.clear(cid,tabId);
    if(provider==='gemini' && Number.isInteger(tabId))geminiHistoryStore.clear(cid,tabId);
    if(provider==='chatgpt' && Number.isInteger(tabId))chatgptHistoryStore.clear(cid,tabId);
    clearStreamBodies(provider, cid, tabId);
    if (provider !== 'claude') return;
    if (Number.isInteger(tabId)) claudeChatTreeStore.clear(cid, tabId);
    designChildRequestStore.revoke?.(cid,tabId,{body:true,metadata:false});coworkPermissionBodyStore.revoke(cid,tabId);
    claudeToolStore.revoke(cid, tabId); codeStore.clearContent(cid); coworkStore.clearContent(cid); coworkStore.clearTitle(cid, tabId); designStore.clearContent(cid, tabId);
  }
  // A packet that states no consent for the tab's revision (no revision, or a refused, foreign or
  // malformed source) is missing evidence, not a statement: a permitted revision withholds its material
  // until the page's next admitted statement (pending), and a revision the page withdrew stays
  // withdrawn, so a later "on" at that revision is still refused as stale. Marking a withdrawn revision
  // pending here let a replayed "on" at it through after any such packet.
  function withholdConsent(cell) { if (cell.allowed) cell.pending = true; cell.allowed = false; }
  function registerBodyConsent(body, provider, cid, tabId, qualified = false) {
    const old = bodyConsentByTab.get(tabId), parsed = bodyEpoch(body.body_source_epoch);
    if (!Number.isInteger(body.tab_id) || body.tab_id !== tabId || body.host || body.remote_host
      || body.source === 'ssh' || !cid) {
      if (old) { withholdConsent(old); clearOwnedBodies(old.provider, old.cid, tabId); }
      return { ok: false, error: 'Exact local body consent source required' };
    }
    const page = parseChatUrl(body.url);
    let localPage = false; try { const u = new URL(body.url); const origins = { claude: ['https://claude.ai'], chatgpt: ['https://chatgpt.com','https://chat.openai.com'], gemini: ['https://gemini.google.com'], grok: ['https://grok.com'] }; localPage = origins[provider]?.includes(u.origin) && !u.username && !u.password; } catch (_) {}
    if (!qualified && !localPage) { if (old) { withholdConsent(old); clearOwnedBodies(old.provider, old.cid, tabId); } return { ok: false, error: 'Exact native consent page required' }; }
    if (!qualified && (!page || page.provider !== provider || page.conversation_id !== cid || page.surface)) {
      if (old) { withholdConsent(old); clearOwnedBodies(old.provider, old.cid, tabId); }
      return { ok: false, error: 'Body consent page mismatch' };
    }
    if (!parsed || typeof body.body_consent !== 'boolean') {
      if (old) { withholdConsent(old); clearOwnedBodies(old.provider, old.cid, tabId); }
      return { ok: true, pending: true };
    }
    const retired = retiredBodyDocumentsByTab.get(tabId) || new Set();
    // The page's one consent revision moves, once, from a /chat conversation to the workspace session that chat is
    // admitted as bound to (merged transport: the tab's ordinary /chat row held it before the upgrade turn bound the
    // page). Never the reverse, and never to any other conversation.
    const rebound = !!old && provider === 'claude' && old.provider === 'claude' && old.cid !== cid && boundChatSession(old.cid) === cid;
    if (retired.has(parsed.document) || old && old.document === parsed.document
      && (parsed.revision < old.revision || parsed.revision === old.revision && old.cid !== cid && !rebound)) {
      return { ok: true, stale: true };
    }
    if (old && old.document === parsed.document && parsed.revision === old.revision
      && old.allowed === false && !old.pending && body.body_consent === true) return { ok: true, stale: true };
    const changed = !old || old.document !== parsed.document || old.epoch !== parsed.epoch
      || old.provider !== provider || old.cid !== cid;
    if (old && (changed || !body.body_consent)) clearOwnedBodies(old.provider, old.cid, tabId);
    if (!old) clearOwnedBodies(provider, cid, tabId);
    if (old && old.document !== parsed.document) retired.add(old.document);
    // Fail closed rather than forget a retired document and permit old replay.
    if (retired.size > 100) { if (old) old.allowed = false; return { ok: false, error: 'Body document retirement bound exceeded' }; }
    retiredBodyDocumentsByTab.set(tabId, retired);
    const current = { provider, cid, tabId, document: parsed.document, revision: parsed.revision,
      epoch: parsed.epoch, allowed: body.body_consent, policy: body.body_consent, ...(!changed && old?.cids ? { cids: old.cids } : {}),
      source_key: JSON.stringify([provider, cid, tabId, parsed.document]) };
    bodyConsentByTab.set(tabId, current);
    return { ok: true, current };
  }

  function metadataSourceConsent(provider, cid, tabId) {
    const current = metadataConsentByTab.get(tabId),design=parseDesignIdentity(cid);
    const scope=design?`design:${design.project_id}:*`:cid;
    const native=design?designStore.find(cid,tabId):null;
    const designOwned=!design || current?.cids?.has(cid) && native?.source_available===true && native.source_epoch===current.design_source_epoch;
    return ['claude','chatgpt','gemini','grok'].includes(provider) && typeof cid === 'string' && Number.isInteger(tabId) && current?.provider === provider && current.cid === scope && designOwned
      ? { allowed: current.allowed, epoch: current.epoch, source_key: current.source_key }
      : { allowed: false, epoch: null, source_key: null };
  }
  function ingestDesignChildRequest(body){return designChildRequestStore.ingest(body);}
  function ingestCoworkChildPermissions(body) {
    // Only this content-free source admission uses the existing metadata
    // authority. Posted body/read epochs never authorize permission facts.
    const canonical=k=>body&&typeof body==='object'?Object.getOwnPropertyDescriptor(body,k)?.value:undefined;
    const prior=metadataSourceConsent('claude',canonical('session_id'),canonical('tab_id'));
    const p=coworkPermissionStore.prepare(body);
    if(!p){coworkPermissionStore.invalidateOwn(body,prior);return {ok:false,error:'Exact native Cowork permission metadata required'};}
    if(p.source_refused || p.metadata_consent && !p.source_available){
      if(prior?.allowed&&prior.epoch===p.metadata_source_epoch){const bodyConsent=sourceConsent('claude',p.session_id,p.tab_id);coworkPermissionBodyStore.invalidateOwn({metadata:p,body_source_epoch:bodyConsent.epoch},bodyConsent);}return coworkPermissionStore.ingest(p,prior);
    }
    // A refused new document cannot replace an established metadata owner.
    // A valid source or explicit OFF can register its own native page scope.
    const admission=registerMetadataConsent(p,'claude',p.session_id,p.tab_id,true);
    if(!admission.ok||admission.stale||admission.pending)return {ok:false,error:admission.error||'Stale Cowork metadata authority'};
    // An explicit OFF is the page's metadata switch turned off: the session's model, effort and token counts go with it
    // (Megalist O50), on this route and on the quota route alike, whichever the page sends.
    if(!p.metadata_consent){coworkPermissionStore.revoke(p.session_id,p.tab_id);coworkStore.withdrawMetadata(p.session_id);return {ok:true,available:false};}
    return coworkPermissionStore.ingest(p,metadataSourceConsent('claude',p.session_id,p.tab_id));
  }
  function ingestCoworkQueryLimits(body) {
    const canonical=k=>body&&typeof body==='object'?Object.getOwnPropertyDescriptor(body,k)?.value:undefined;
    const prior=metadataSourceConsent('claude',canonical('session_id'),canonical('tab_id'));
    const p=coworkQueryLimitsStore.prepare(body);
    if(!p){coworkQueryLimitsStore.invalidateOwn(body,prior);return {ok:false,error:'Exact native Cowork quota metadata required'};}
    if(p.source_refused || p.metadata_consent && !p.source_available)return coworkQueryLimitsStore.ingest(body,prior);
    // A bound /chat page's report states its binding beside its records: the revision that chat's own snapshot stated on this tab
    // moves to the session (registerMetadataConsent `rebound`).
    const admission=registerMetadataConsent(p,'claude',p.session_id,p.tab_id,true,p.chat_binding);
    if(!admission.ok||admission.stale||admission.pending)return {ok:false,error:admission.error||'Stale Cowork metadata authority'};
    if(!p.metadata_consent){coworkQueryLimitsStore.revoke(p.session_id,p.tab_id);coworkStore.withdrawMetadata(p.session_id);return {ok:true,available:false};}
    return coworkQueryLimitsStore.ingest(p,metadataSourceConsent('claude',p.session_id,p.tab_id));
  }
  function ingestClaudeLimits(body) {
    const p = require('../extensions/chat-watch/claude-browser-tool-signals').normalizeLimitPacket(body, { requireTab: true });
    if (!p) return { ok: false, error: 'Exact native Claude quota metadata required' };
    if (boundChatSession(p.conversation_id)) return { ok: false, error: 'This conversation is served by its bound workspace session' };
    if (p.metadata_consent && p.source_available || p.metadata_consent === false) {
      const admission = registerMetadataConsent(p, 'claude', p.conversation_id, p.tab_id);
      if (!admission.ok || admission.stale) return { ok: false, error: admission.error || 'Stale quota metadata authority' };
    }
    return claudeLimitsStore.ingest(p);
  }
  // `chatBinding`: the binding a report read on a bound /chat page states beside its records (the Cowork quota route passes it).
  function registerMetadataConsent(body, provider, cid, tabId, qualified = false, chatBinding = null) {
    const old = metadataConsentByTab.get(tabId), parsed = bodyEpoch(body.metadata_source_epoch);
    if (!Number.isInteger(body.tab_id) || body.tab_id !== tabId || body.host || body.remote_host
      || body.source === 'ssh' || !cid) {
      if (old) { withholdConsent(old); claudeLimitsStore.clear(old.cid, tabId); }
      return { ok: false, error: 'Exact local metadata consent source required' };
    }
    const page = parseChatUrl(body.url);
    let localPage = false; try { const u = new URL(body.url); const origins = { claude: ['https://claude.ai'], chatgpt: ['https://chatgpt.com','https://chat.openai.com'], gemini: ['https://gemini.google.com'], grok: ['https://grok.com'] }; localPage = origins[provider]?.includes(u.origin) && !u.username && !u.password; } catch (_) {}
    if (!qualified && !localPage) { if (old) { withholdConsent(old); claudeLimitsStore.clear(old.cid, tabId); } return { ok: false, error: 'Exact native consent page required' }; }
    if (!qualified && (!page || page.provider !== provider || page.conversation_id !== cid || page.surface)) {
      if (old) { withholdConsent(old); claudeLimitsStore.clear(old.cid, tabId); }
      return { ok: false, error: 'Metadata consent page mismatch' };
    }
    if (!parsed || typeof body.metadata_consent !== 'boolean') {
      if (old) { withholdConsent(old); claudeLimitsStore.clear(old.cid, tabId); }
      return { ok: true, pending: true };
    }
    const retired = retiredMetadataDocumentsByTab.get(tabId) || new Set();
    // The page's one metadata consent revision moves, once, from a /chat conversation to the workspace session that chat is bound
    // to, as its body consent revision does (registerBodyConsent `rebound`). A fresh load of a bound chat posts the chat's ordinary
    // snapshot before the page's first read of the session reaches Orchestra (the public extension's content script always does),
    // and the extension worker posts the session's usage-limit report before the batch that admits the binding: the report named
    // the session at the revision the chat had taken and was refused as stale until a reload or a switch change. The binding is
    // the one the report states for exactly that chat, read on that chat's own page, contradicting none Orchestra holds
    // (statedChatSession). Never the reverse, and never to any other conversation.
    const rebound = !!old && provider === 'claude' && old.provider === 'claude' && old.cid !== cid
      && statedChatSession(chatBinding, body.url, old.cid) === cid;
    if (retired.has(parsed.document) || old && old.document === parsed.document
      && (parsed.revision < old.revision || parsed.revision === old.revision && old.cid !== cid && !rebound)) {
      return { ok: true, stale: true };
    }
    if (old && old.document === parsed.document && parsed.revision === old.revision
      && old.allowed === false && !old.pending && body.metadata_consent === true) return { ok: true, stale: true };
    const changed = !old || old.document !== parsed.document || old.epoch !== parsed.epoch
      || old.provider !== provider || old.cid !== cid;
    if (old && (changed || !body.metadata_consent)) {claudeLimitsStore.clear(old.cid, tabId);codeUsageStore.clear(old.cid,tabId);designChildRequestStore.revoke?.(old.cid,tabId,{body:false,metadata:true});coworkPermissionStore.revoke(old.cid,tabId);coworkPermissionBodyStore.revoke(old.cid,tabId);coworkQueryLimitsStore.revoke(old.cid,tabId);}
    if (!old) claudeLimitsStore.clear(cid, tabId);
    if (old && old.document !== parsed.document) retired.add(old.document);
    // Fail closed rather than forget a retired document and permit old replay.
    if (retired.size > 100) { if (old) old.allowed = false; return { ok: false, error: 'Metadata document retirement bound exceeded' }; }
    retiredMetadataDocumentsByTab.set(tabId, retired);
    const current = { provider, cid, tabId, document: parsed.document, revision: parsed.revision,
      epoch: parsed.epoch, allowed: body.metadata_consent, ...(!changed && old?.cids ? { cids: old.cids } : {}),
      source_key: JSON.stringify([provider, cid, tabId, parsed.document]) };
    metadataConsentByTab.set(tabId, current);
    return { ok: true, current };
  }

  let streamBodySeq = 0;
  // STRUCTURAL-ONLY per-POST metadata for every /stream-body ingest — one record per post, capped
  // ring. Unlike streamBodyTurnsByKey (which holds message CONTENT for the live-feed adapter), this
  // log NEVER stores prose: only the text LENGTH (integer), the final flag, the source, and the
  // structural ids. The harness recorder polls it (GET /api/browser-chats/stream-body-meta) so an
  // offline recording can EVIDENCE the served prompt/note/stop without the signal bank ever holding
  // message text. Privacy is proven by tests/browser_chat.test.js (a body post with prose leaves no
  // content field anywhere in the meta log or the recording it becomes).
  /** @type {Array<object>} */
  const streamBodyMetaLog = [];
  const MAX_STREAM_BODY_META = 500;
  // STRUCTURAL-ONLY log of what Orchestra consumed to complete a ChatGPT watch (M1, 2026-11-08): every /chatgpt-history
  // response with its native ids, its admission and the turn it completed, and every ChatGPT /complete with its completion
  // source, its native turn or user id and whether its gate accepted it. Never content. The lane capture records it (GET
  // /api/browser-chats/chatgpt-completions, token-gated) so the recording replays the completion production consumed
  // through the same rules (lib/signal_replay.js) instead of a DOM edge production may refuse. Bounded; copies out.
  /** @type {Array<object>} */
  const chatgptCompletionLog = [];
  const MAX_CHATGPT_COMPLETIONS = 500;
  let chatgptCompletionSeq = 0;
  // Conversations with a claude deep-research task currently running. Keyed by `provider:cid`. A DR
  // task polls `task/…/status` with a non-terminal enum (e.g. "searching") while it runs, then a
  // terminal enum (→ `task_completed`). While in flight, a bare `generating:false` DOM flicker (the
  // initial ack briefly drops the stop button before the research phase) must NOT complete the watch
  // — only the real DOM landmark (completion_signal/failure_signal) or the task_completed edge may.
  /** @type {Set<string>} */
  const deepResearchInFlight = new Set();
  // provider:cid -> the newest conversation-turn number observed while the research runs (the
  // intro/ack turn). The chatgpt DR completion gate clears only on a completion turn NEWER than
  // this baseline — the intro's own (false) completion landmark can never clear, while the report
  // turn clears the moment its completion snapshot arrives. Lifecycle mirrors deepResearchInFlight.
  /** @type {Map<string, number>} */
  const drBaselineTurnByKey = new Map();
  // browser-grok terminal-shape cancel (see GROK_CANCEL_CONFIRM_MS). Keyed by `grok:cid`.
  // grokTurnDoneByKey: a `response_done` stream marker was seen for this conversation's CURRENT turn
  // (the completion signature — its absence at the DOM-final is the cancel signature). Reset on a
  // newer native created event, or a legacy generating snapshot before native identity is known.
  // grokCancelPendingByKey: the ms-timestamp of the FIRST DOM-final
  // observation with no response_done, used to apply the grace window across poll observations.
  /** @type {Set<string>} */
  const grokTurnDoneByKey = new Set();
  // Native response.created is the only event that can advance an exact binding.
  // Chunks and terminals can arrive late and must never choose the current turn.
  const grokCurrentTurnByKey = new Map();
  // Track ChatGPT native input chronology without treating any raw [DONE] as
  // completion. Only the qualified hidden-stream completion path marks done.
  // chatgpt:cid -> { turn_id, created_at, user_message_id, seen, done, tab_id (the tab that bound it), dom_finished }.
  const chatgptCurrentTurnByKey = new Map();
  // chatgpt:cid -> the current native turn's held completion (holdChatgptCompletion above): { turn_id, user_message_id, sources }.
  const chatgptHeldByKey = new Map();
  /** @type {Map<string, number>} */
  const grokCancelPendingByKey = new Map();

  function verifyToken(req) {
    const header = typeof req.get === 'function' ? req.get('x-browser-chat-token') : null;
    const bodyToken = req.body && typeof req.body === 'object' ? req.body.token : undefined;
    const q = req.query && typeof req.query === 'object' ? req.query.token : undefined;
    const t = header || bodyToken || q;
    return typeof t === 'string' && t === token;
  }

  function completedTurnAdvanced(previous, current) {
    if (!previous || !current) return false;
    if (previous.provider !== current.provider) return false;
    if (!current.conversation_id || previous.conversation_id !== current.conversation_id) {
      return false;
    }
    if (current.generating) return false;
    if (!Number.isInteger(previous.completion_turn)) return false;
    if (!Number.isInteger(current.completion_turn)) return false;
    return current.completion_turn > previous.completion_turn;
  }

  function finalizeStreamBodyForCompletedTurn(provider, conversationId, completionTurn) {
    const cid = normalizeConversationId(conversationId);
    if (!cid || !Number.isInteger(completionTurn)) return false;
    const turns = streamBodyTurnsByKey.get(`${provider}:${cid}`) || [];
    const expectedTurnId = String(completionTurn);
    const entry = [...turns].reverse().find((candidate) => candidate.turn_id === expectedTurnId);
    if (!entry || entry.final || !entry.text || entry.turn_id !== expectedTurnId) return false;
    entry.final = true;
    entry.seq = ++streamBodySeq;
    entry.updated_at = new Date().toISOString();
    streamBodyMetaLog.push({
      t: Date.now(),
      received_at: entry.updated_at,
      provider,
      conversation_id: cid,
      turn_id: entry.turn_id,
      turn_seq: entry.turn_seq,
      text_len: entry.text.length,
      final: true,
      source: entry.source,
      seq: entry.seq,
    });
    if (streamBodyMetaLog.length > MAX_STREAM_BODY_META) {
      streamBodyMetaLog.splice(0, streamBodyMetaLog.length - MAX_STREAM_BODY_META);
    }
    return true;
  }

  function ingestSnapshot(body, { extensionOrigin = '' } = {}) {
    const tabId = Number.parseInt(body.tab_id, 10);
    if (!Number.isInteger(tabId) || tabId <= 0) {
      return { ok: false, error: 'tab_id must be a positive integer' };
    }
    const provider = normalizeProvider(body.provider);
    if (!provider) {
      return { ok: false, error: 'provider must be chatgpt, claude, gemini, or grok' };
    }
    if (designProjectFromUrl(body.url) || isBrowserDesign(body) || body.surface === 'design') {
      return { ok: false, error: 'Design requires native observations, not DOM snapshots' };
    }
    const candidateId = normalizeConversationId(body.conversation_id);
    const conversation_id = isProvisionalBrowserChatId(provider, candidateId) ? '' : candidateId;
    if (body.surface === 'code' || codeSignals.pageIdentity(body.url)) return { ok: false, error: 'Code requires native events' };
    if (isBrowserCowork({ provider, conversation_id })) {
      // Legacy DOM snapshots cannot override authoritative Cowork event state.
      const result = ingestCoworkEvents({ ...body, session_id: conversation_id, events: [] });
      return { ...result, completed_turn_advance: false };
    }
    // Merged transport: a /chat conversation bound to its workspace session is served by that session's native
    // events alone. Its page's DOM snapshot neither replaces the Cowork row nor arms or clears anything.
    const boundSession = provider === 'claude' ? boundChatSession(conversation_id) : '';
    if (boundSession) {
      const row = byTabId.get(tabId);
      return { ok: true, ignored: true, completed_turn_advance: false, snapshot: row?.conversation_id === boundSession ? row
        : { tab_id: tabId, provider, conversation_id: boundSession, url: typeof body.url === 'string' ? body.url : '', title: '', generating: false } };
    }
    const metadataConsent = ['claude','chatgpt','grok'].includes(provider) ? registerMetadataConsent(body, provider, normalizeConversationId(body.conversation_id), tabId) : null;
    const consent = registerBodyConsent(body, provider, conversation_id, tabId);
    if (consent.stale) return { ok: true, ignored: true, completed_turn_advance: false, snapshot: byTabId.get(tabId) || null };
    const previous = byTabId.get(tabId) || null;
    const geminiPage = provider === 'gemini' && exactGeminiChatUrl(body.conversation_id, body.url);
    const leftGeminiPage = previous?.provider === 'gemini' && (!geminiPage || previous.conversation_id !== conversation_id);
    // Gemini quota authority is a private, token-authenticated extension observation.
    // Legacy snapshots still track the chat but cannot establish or renew an account.
    if (geminiPage && geminiLimitsStore.acceptsOrigin(tabId, extensionOrigin)) {
      const permission = registerMetadataConsent(body, provider, conversation_id, tabId);
      const rebound = permission.current?.allowed && geminiLimitsStore.observeChat(body, extensionOrigin, permission.current);
      if (!rebound && (leftGeminiPage || !permission.current?.allowed && !permission.stale)) geminiLimitsStore.clear(tabId);
    } else if (leftGeminiPage) {
      geminiLimitsStore.clear(tabId);
    }
    const snapshot = {
      tab_id: tabId,
      provider,
      ...(provider==='chatgpt'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(body.chatgpt_current_message_id||'')&&['native-thread-search-selection-ids','native-message-role-ids-completed-actions'].includes(body.chatgpt_message_pair_source)?{chatgpt_current_message_id:body.chatgpt_current_message_id.toLowerCase(),chatgpt_message_pair_source:body.chatgpt_message_pair_source}:{}),
      ...(provider==='gemini' && /^r_[0-9a-f]{16}$/.test(body.gemini_response_id||'') ? {gemini_response_id:body.gemini_response_id} : {}),
      ...(geminiPage && body.gemini_research_active === true ? { gemini_research_active: true } : {}),
      ...(geminiPage && body.gemini_research_complete === true ? { gemini_research_complete: true } : {}),
      ...(provider==='gemini' && body.gemini_completion_query_id===body.gemini_response_id && /^rc_[0-9a-f]{16}$/.test(body.gemini_completion_response_id||'')
        ? {gemini_completion_query_id:body.gemini_completion_query_id,gemini_completion_response_id:body.gemini_completion_response_id}:{}),
      conversation_id,
      ...(provider === 'chatgpt' ? { effort: chatGptEffortForSnapshot(body, conversation_id) } : {}),
      ...(provider === 'claude' ? { effort: claudeEffortForSnapshot(body, conversation_id) } : {}),
      ...(browserModelForSnapshot(body, conversation_id) || { model: '', model_source: '', model_label: '' }),
      url: typeof body.url === 'string' ? body.url : '',
      title: typeof body.title === 'string' ? body.title : '',
      last_user_preview: typeof body.last_user_preview === 'string' ? body.last_user_preview : '',
      generating: !!body.generating,
      ...(provider === 'chatgpt' && typeof body.user_message_id === 'string' && body.user_message_id.trim()
        ? { user_message_id: body.user_message_id.trim().toLowerCase() } : {}),
      // The conversation origin the page's own record states: 'tpp' a Work-tab conversation, a chatgpt-work-cloud conversation on its
      // browser route (applyBrowserChatGptOrigin), '' a Chat-tab one. A classification label of the conversation, not its content:
      // Chat Watch reads it by default from 0.9.52 (Kaj, 2026-11-10; 0.9.51 states it only under the body opt-in), so the row states
      // it whatever its body consent. A row whose page has read no record states none.
      ...(provider === 'chatgpt' && conversation_id
        && typeof body.chatgpt_conversation_origin === 'string' && /^[a-z_]{0,32}$/.test(body.chatgpt_conversation_origin)
        ? { chatgpt_conversation_origin: body.chatgpt_conversation_origin } : {}),
      completion_signal: !!body.completion_signal,
      ...(provider === 'grok' && typeof body.turn_id === 'string' && body.turn_id.trim()
        ? { turn_id: body.turn_id.trim().toLowerCase() } : {}),
      ...(provider === 'grok' && (body.cancel_signal === null || typeof body.cancel_signal === 'boolean')
        ? { cancel_signal: body.cancel_signal } : {}),
      failure_signal: !!body.failure_signal,
      failure_reason: typeof body.failure_reason === 'string' ? body.failure_reason : '',
      activity_summary: typeof body.activity_summary === 'string' ? body.activity_summary : '',
      // Structural turn anchors for the chatgpt deep-research completion gate (ints or null):
      // latest_turn = highest conversation-turn number in the DOM; completion_turn = the turn the
      // completed-response actions belong to. See shouldCompleteBrowserChatWatch.
      latest_turn: Number.isInteger(body.latest_turn) && body.latest_turn >= 0 ? body.latest_turn : null,
      completion_turn: Number.isInteger(body.completion_turn) && body.completion_turn >= 0 ? body.completion_turn : null,
      // Parent-DOM deep-research card observation: the research UI renders in a cross-origin
      // sandboxed iframe (connector_*.web-sandbox.oaiusercontent.com) whose CONTENTS the content
      // script cannot read, but whose <iframe> element it CAN see. True while that card is visible
      // and the report turn has not landed. Used as a DOM-side in-flight arm below.
      deep_research_active: !!body.deep_research_active,
      // Raw (ungated) research-card iframe visibility — observability/diagnostics only; never
      // arms or clears anything (deep_research_active above is the live-mount+turn gated arm).
      dr_card_visible: !!body.dr_card_visible,
      // Whether the page's in-frame research observer has been heard from (diagnostic only).
      dr_frame_seen: !!body.dr_frame_seen,
      // Loaded-extension version, surfaced to the wave's preflight (stale-extension warning).
      extension_version: typeof body.extension_version === 'string' ? body.extension_version : '',
      ...(consent.current ? { body_consent: consent.current.allowed, body_source_epoch: consent.current.epoch } : {}),
      // D5 (2026-11-08): a ChatGPT row states the page's current metadata consent (the stream-signals switch the composer's effort,
      // the record's model and effort and the native turn identity are read behind), as it states the body consent above. A claude.ai
      // /chat row states it too (2026-11-11): its composer effort, model label and message-limit quota are read behind the same switch,
      // and the lane's capture-config and assembly read the run's metadata consent from the row (lib/browser_chat_run_assembly.js).
      ...((['chatgpt', 'claude'].includes(provider) || geminiPage && typeof body.metadata_consent === 'boolean') && conversation_id
        ? { metadata_consent: metadataSourceConsent(provider, conversation_id, tabId).allowed === true } : {}),
      updated_at: new Date().toISOString(),
    };
    let stoppedGemini = geminiStoppedQueryByTab.get(tabId);
    if (stoppedGemini) {
      const sameChat = geminiPage && conversation_id === stoppedGemini.cid;
      const sameBodyScope = snapshot.body_source_epoch === stoppedGemini.epoch && snapshot.body_consent === stoppedGemini.consent;
      if (!sameChat || (!sameBodyScope && stoppedGemini.rearmed)) {
        geminiStoppedQueryByTab.delete(tabId);
        stoppedGemini = null;
      } else if (!sameBodyScope) {
        // A body setting or reload cannot turn the active native Stop back
        // into Working. Discard the older retired query at the scope change.
        stoppedGemini.previousQuery = undefined;
        stoppedGemini.epoch = snapshot.body_source_epoch;
        stoppedGemini.consent = snapshot.body_consent;
      }
    }
    let geminiStoppedQueryHeld = false;
    if (stoppedGemini) {
      const query = snapshot.gemini_response_id;
      if (query && (query === stoppedGemini.previousQuery || (stoppedGemini.rearmed && query === stoppedGemini.query))) {
        // The new Working query owns the current row. An identified tail of a
        // stopped query cannot replace it, even if the tail carries a final pair.
        return { ok: true, ignored: true, completed_turn_advance: false, snapshot: previous, gemini_stopped_query_held: true };
      } else if (!stoppedGemini.rearmed && snapshot.generating && query && query !== stoppedGemini.query) {
        stoppedGemini.rearmed = true;
      } else if (!stoppedGemini.rearmed) {
        // The stopped query may still show Busy or temporarily omit its id.
        markGeminiSnapshotStopped(snapshot, stoppedGemini.query);
        geminiStoppedQueryHeld = true;
      }
    }
    if (provider === 'chatgpt' && browserChatgptResumeAllowed(conversation_id)
        && !browserChatgptDomIsCurrent(conversation_id, snapshot.user_message_id)) {
      snapshot.native_turn_pending = true;
    }
    // The current turn's own DOM generating again resumes its watch (server.js): its earlier DOM finish no longer finishes it.
    const chatgptTurnNow = provider === 'chatgpt' && chatgptCurrentTurnByKey.get(`chatgpt:${conversation_id}`);
    if (chatgptTurnNow && !chatgptTurnNow.done && snapshot.generating && !snapshot.native_turn_pending) delete chatgptTurnNow.dom_finished;
    const completed_turn_advance = !snapshot.native_turn_pending && !(geminiPage && snapshot.cancel_signal === true)
      && completedTurnAdvanced(previous, snapshot);
    if (completed_turn_advance) {
      // A provider can finish between the last idle snapshot and the first observable
      // generating:true snapshot (especially across an extension reload). A completed structural
      // turn advance is the exact race-safe edge: it completes the current generation without
      // treating a first/unchanged idle page as work.
      snapshot.completion_signal = true;
      snapshot.completion_backfill = true;
      finalizeStreamBodyForCompletedTurn(provider, conversation_id, snapshot.completion_turn);
    } else {
      snapshot.completion_backfill = false;
    }
    byTabId.set(tabId, snapshot);
    if(provider==='grok'){
      const pair=body.grok_native_dom_pair,permission=sourceConsent('grok',conversation_id,tabId),route=grokHistorySignals.page(snapshot.url);
      if(permission.allowed===true&&body.grok_history_source_available===true&&pair?.binding_basis==='native-current-Grok-DOM-response-pair'
        &&grokHistorySignals.rootAliases(body,conversation_id,pair.native_query_id,pair.native_response_id)
        &&grokHistorySignals.rootAliases(pair,conversation_id,pair.native_query_id,pair.native_response_id)
        &&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(pair.native_query_id||'')&&pair.native_response_id===route?.response_id
        &&typeof pair.native_prompt==='string'&&pair.native_prompt.length>0&&Buffer.byteLength(pair.native_prompt)<=grokHistorySignals.CAPS.text
        &&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(body.grok_history_document_epoch||'')){
        snapshot.grok_history_source_available=true;grokDOMReceipts.set(tabId,{cid:conversation_id,pair:JSON.parse(JSON.stringify(pair)),at:domNow(),epoch:permission.epoch,sourceKey:permission.source_key,document:body.grok_history_document_epoch});
      }else{grokDOMReceipts.delete(tabId);snapshot.grok_history_source_available=false;}
    }
    if(provider==='chatgpt' && snapshot.chatgpt_current_message_id && snapshot.user_message_id && snapshot.chatgpt_current_message_id!==snapshot.user_message_id){
      chatgptDOMReceipts.set(tabId,{cid:conversation_id,epoch:body.body_source_epoch,at:domNow(),human:snapshot.user_message_id,assistant:snapshot.chatgpt_current_message_id,
        title:cleanBrowserChatTitle(snapshot.title||'',{conversationId:conversation_id,url:snapshot.url})});}
    else chatgptDOMReceipts.delete(tabId);
    if(provider==='chatgpt'&&!snapshot.user_message_id&&!snapshot.chatgpt_current_message_id)
      chatgptUnpairedTitles.set(tabId,{cid:conversation_id,title:cleanBrowserChatTitle(snapshot.title||'',{conversationId:conversation_id,url:snapshot.url}),at:domNow()});
    else chatgptUnpairedTitles.delete(tabId);
    if(provider==='gemini' && /^r_[0-9a-f]{16}$/.test(snapshot.gemini_response_id||'') && snapshot.gemini_completion_query_id===snapshot.gemini_response_id && /^rc_[0-9a-f]{16}$/.test(snapshot.gemini_completion_response_id||'')){const authority=sourceConsent('gemini',conversation_id,tabId);
      geminiDOMReceipts.set(tabId,{cid:conversation_id,native_query_id:snapshot.gemini_response_id,native_response_id:snapshot.gemini_completion_response_id,epoch:authority.epoch,sourceKey:authority.source_key,at:domNow()});}
    else geminiDOMReceipts.delete(tabId);
    trackGeminiDOMWork(tabId, snapshot, body, geminiPage);
    // Before native created identity is available, retain the legacy generating reset.
    // Once bound, only a newer native created event resets completion: stale DOM generating
    // observations must not erase the current response's exact terminal evidence.
    if (provider === 'grok' && conversation_id && snapshot.generating
        && !grokCurrentTurnByKey.has(`grok:${conversation_id}`)) {
      grokTurnDoneByKey.delete(`grok:${conversation_id}`);
      grokCancelPendingByKey.delete(`grok:${conversation_id}`);
    }
    if (provider === 'grok' && conversation_id && Object.hasOwn(snapshot, 'cancel_signal')
        && snapshot.cancel_signal !== false) {
      grokCancelPendingByKey.delete(`grok:${conversation_id}`);
    }
    // DOM-side in-flight arm: the visible research card marks the research running from the very
    // first snapshot — earlier than the network arm (first call_mcp), so the false clears around
    // research start (bare generating:false at ~0s, the intro's completion actions) are held even
    // if the network race is lost. Never DISARMS on deep_research_active:false — a hidden tab's
    // frozen DOM can misreport; only the turn gate / task_completed / complete / cancel drop it.
    if (snapshot.deep_research_active && conversation_id) {
      deepResearchInFlight.add(`${provider}:${conversation_id}`);
    }
    // A DOM FAILURE landmark ends any deep-research task for this conversation — drop the in-flight
    // flag so it can't suppress later clears. completion_signal deliberately does NOT drop it:
    // chatgpt's DR intro grows response actions that read as a (false) completion mid-research —
    // the flag drops only on the research's own end (its task_completed) / the /complete or /cancel
    // endpoints (see shouldCompleteBrowserChatWatch).
    if (snapshot.failure_signal && conversation_id && !snapshot.native_turn_pending) {
      deepResearchInFlight.delete(`${provider}:${conversation_id}`);
      drBaselineTurnByKey.delete(`${provider}:${conversation_id}`);
    }
    // Deep-research BASELINE turn: the newest conversation turn known while the research runs but
    // before the report lands (in practice the intro/ack turn). The intro's response actions raise
    // false completion_signal for THIS turn all through the research; the real report is a LATER
    // turn — so the completion gate clears only on completion_turn > baseline. First qualifying
    // snapshot wins; the baseline never moves once set (later snapshots still show the same latest
    // turn until the report appears, at which point we must NOT re-anchor to it).
    if (conversation_id && snapshot.latest_turn != null
        && deepResearchInFlight.has(`${provider}:${conversation_id}`)
        && !drBaselineTurnByKey.has(`${provider}:${conversation_id}`)) {
      drBaselineTurnByKey.set(`${provider}:${conversation_id}`, snapshot.latest_turn);
    }
    // A completion for a turn NEWER than the baseline is the research's real report — the research
    // is over. Drop the hold NOW (authoritatively, at ingest) so the next poll clears on this very
    // snapshot, and so a follow-up turn in the same conversation is never suppressed by a stale
    // flag. (A completion on the baseline turn itself is the intro's false landmark — held until the
    // research's own end; hold-v2 has no quiescence backstop, Chat Watch 0.9.48.)
    if (conversation_id && snapshot.completion_signal && !snapshot.native_turn_pending) {
      const drKey = `${provider}:${conversation_id}`;
      if (deepResearchInFlight.has(drKey)) {
        const baseline = drBaselineTurnByKey.get(drKey);
        if (Number.isInteger(baseline) && snapshot.completion_turn != null && snapshot.completion_turn > baseline) {
          deepResearchInFlight.delete(drKey);
          drBaselineTurnByKey.delete(drKey);
        }
      }
    }
    return { ok: true, snapshot, completed_turn_advance, ...(geminiStoppedQueryHeld ? { gemini_stopped_query_held: true } : {}),
      ...(provider === 'grok'
      ? { grok_dom_resume_allowed: !grokCurrentTurnByKey.has(`grok:${conversation_id}`) } : {}),
      ...(provider === 'chatgpt'
        ? { chatgpt_dom_current: browserChatgptDomIsCurrent(conversation_id, snapshot.user_message_id),
          chatgpt_dom_resume_allowed: browserChatgptResumeAllowed(conversation_id)
            && browserChatgptDomIsCurrent(conversation_id, snapshot.user_message_id) } : {}) };
  }

  function listByProvider(providerFilter) {
    const want = normalizeProvider(providerFilter);
    const list = !want || want === 'claude' ? [...designStore.list(), ...codeStore.list().map(maskCodeMetadataSnapshot)] : [];
    for (const snap of byTabId.values()) {
      if (want && snap.provider !== want) continue;
      list.push(releasedCowork(snap));
    }
    list.sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
    return list;
  }

  // The conversation origin a ChatGPT row of this conversation states (its page's record, ingestSnapshot): the given tab's row's,
  // else the newest row of the conversation that states one; undefined when no row states one. The origin is the conversation's own,
  // so any of its pages that read its record states it.
  function chatgptConversationOrigin(conversationId, tabId) {
    const cid = normalizeConversationId(conversationId);
    if (!cid) return undefined;
    let best = null;
    for (const snap of byTabId.values()) {
      if (snap.provider !== 'chatgpt' || normalizeConversationId(snap.conversation_id) !== cid
        || typeof snap.chatgpt_conversation_origin !== 'string') continue;
      if (Number.isInteger(tabId) && snap.tab_id === tabId) return snap.chatgpt_conversation_origin;
      if (!best || (snap.updated_at || '').localeCompare(best.updated_at || '') > 0) best = snap;
    }
    return best ? best.chatgpt_conversation_origin : undefined;
  }

  function findSnapshot(providerFilter, conversationId, tabId) {
    const want = normalizeProvider(providerFilter);
    const cid = normalizeConversationId(conversationId);
    if (!want || !cid) return null;
    const codeSnapshot = want === 'claude' && codeStore.find(cid, tabId);
    if (codeSnapshot) return maskCodeMetadataSnapshot(codeSnapshot);
    if (isBrowserDesign({ provider: want, conversation_id: cid })) return designStore.find(cid, tabId);
    let best = null;
    for (const snap of byTabId.values()) {
      if (snap.provider !== want) continue;
      if (normalizeConversationId(snap.conversation_id) !== cid) continue;
      if ((snap.surface === 'cowork' || want === 'gemini') && Number.isInteger(tabId) && snap.tab_id !== tabId) continue;
      if(snap.surface==='cowork' && snap.native_title_available) { const consent=sourceConsent('claude',cid,snap.tab_id);
        if(!consent.allowed || consent.epoch!==snap.title_body_source_epoch) { snap.title='';snap.native_title_available=false;delete snap.title_source; } }
      if (!best || (snap.updated_at || '').localeCompare(best.updated_at || '') > 0) {
        best = snap;
      }
    }
    return releasedCowork(best);
  }

  function ingestStreamSignal(body) {
    if (isBrowserDesign(body)) return { ok: false, error: 'Design requires native observations' };
    const result = normalizeStreamSignal(body);
    if (!result.ok) return result;
    const signal = result.signal;
    let chatgptTurnStarted = false, chatgptResearchRead = false, chatgptResearchResume = false;
    if (signal.provider === 'chatgpt' && signal.conversation_id && signal.marker === 'turn_started'
        && signal.turn_id && signal.turn_created_at != null) {
      const key = `chatgpt:${signal.conversation_id}`;
      const previous = chatgptCurrentTurnByKey.get(key);
      if (!previous || (signal.turn_created_at > previous.created_at
          && !previous.seen.has(signal.turn_id))) {
        const seen = previous ? previous.seen : new Set();
        seen.add(signal.turn_id);
        chatgptCurrentTurnByKey.set(key, { turn_id: signal.turn_id,
          created_at: signal.turn_created_at, user_message_id: signal.user_message_id || '', seen, done: false, tab_id: signal.tab_id });
        chatgptHeldByKey.delete(key);
        // The previous DOM can stay cached across a native rearm. Mark it pending
        // immediately, before the poller can mistake its old idle/actions for done.
        for (const snapshot of byTabId.values()) {
          if (snapshot.provider !== 'chatgpt' || snapshot.conversation_id !== signal.conversation_id) continue;
          if (!browserChatgptDomIsCurrent(signal.conversation_id, snapshot.user_message_id)) {
            snapshot.native_turn_pending = true;
          } else delete snapshot.native_turn_pending;
        }
        chatgptTurnStarted = true;
      }
    }
    const chatgptTurnCurrent = signal.provider === 'chatgpt'
      && browserChatgptTurnIsCurrent(signal.conversation_id, signal.turn_id);
    let grokTurnStarted = false;
    if (signal.provider === 'grok' && signal.conversation_id && signal.marker === 'response_created'
        && signal.turn_id && signal.turn_created_at != null) {
      const key = `grok:${signal.conversation_id}`;
      const previous = grokCurrentTurnByKey.get(key);
      if (!previous || (signal.turn_created_at > previous.created_at
          && !previous.seen.has(signal.turn_id))) {
        const seen = previous ? previous.seen : new Set();
        seen.add(signal.turn_id);
        grokCurrentTurnByKey.set(key, { turn_id: signal.turn_id,
          created_at: signal.turn_created_at, seen });
        grokTurnDoneByKey.delete(key);
        grokCancelPendingByKey.delete(key);
        grokTurnStarted = true;
      }
    }
    const grokTurnCurrent = signal.provider === 'grok'
      && browserGrokTurnIsCurrent(signal.conversation_id, signal.turn_id);
    if (signal.tab_id != null) {
      const list = streamSignalsByTabId.get(signal.tab_id) || [];
      list.push(signal);
      if (list.length > MAX_STREAM_SIGNALS_PER_TAB) list.splice(0, list.length - MAX_STREAM_SIGNALS_PER_TAB);
      streamSignalsByTabId.set(signal.tab_id, list);
      // A stream-carried conversation_id is the authoritative attribution key for ChatGPT/Gemini, and
      // for grok (its WS frames carry session_id = the conversation id — see scanGrok).
      if (signal.conversation_id && (signal.provider === 'chatgpt' || signal.provider === 'gemini' || signal.provider === 'grok')) {
        const tabConversation = streamConversationByTabId.get(signal.tab_id);
        const strictGrokTab = signal.provider === 'grok' && tabConversation
          && grokCurrentTurnByKey.has(`grok:${tabConversation}`);
        const strictChatgptTab = signal.provider === 'chatgpt' && tabConversation
          && chatgptCurrentTurnByKey.has(`chatgpt:${tabConversation}`);
        // Preserve raw diagnostic frames, but do not let an old/foreign terminal or
        // chunk replace a tab's native conversation attribution. A fresh created
        // edge can still establish a conversation after real same-tab navigation.
        if ((!strictGrokTab || grokTurnStarted
            || (tabConversation === signal.conversation_id && grokTurnCurrent))
            && (!strictChatgptTab || chatgptTurnStarted
              || (tabConversation === signal.conversation_id && chatgptTurnCurrent))) {
          streamConversationByTabId.set(signal.tab_id, signal.conversation_id);
        }
      }
    }
    // browser-grok terminal-shape cancel: a `response_done` marker is the COMPLETION signature for
    // this conversation's current turn (its absence at the DOM-final is the cancel signature). Latch
    // it only for the native current turn, or under the historical DOM reset before a
    // native binding exists. Seeing it also cancels any pending cancel (a late-but-present done wins). See GROK_CANCEL_CONFIRM_MS.
    if (grokTurnCurrent && signal.marker === 'response_done' && signal.conversation_id) {
      const gkey = `grok:${signal.conversation_id}`;
      grokTurnDoneByKey.add(gkey);
      grokCancelPendingByKey.delete(gkey);
    }
    // Track deep-research progress: a non-terminal task_status marks the task in flight; the
    // task_completed edge ends it. Keyed by conversation so the completion check can find it.
    // claude: markers come from the task-status poll body (spoofer). chatgpt (findings §3.6): the
    // extension synthesizes `task_status:active` from the `ecosystem/call_mcp` research loop —
    // its DR-mode UI never reads as generating, so without this flag the first bare
    // generating:false snapshot false-clears the watch at ~0s of a multi-minute research.
    if ((signal.provider === 'claude' || signal.provider === 'chatgpt') && signal.conversation_id) {
      const key = `${signal.provider}:${signal.conversation_id}`;
      if (signal.marker === 'task_completed') {
        deepResearchInFlight.delete(key);
        drBaselineTurnByKey.delete(key);
      } else if (signal.marker === 'task_status:ended') {
        // NEUTRAL: the chatgpt in-frame observer's research-UI-ended edge. The research phase is
        // over but the report may still be WRITING — so it must not arm (it is not running work)
        // and must not drop the hold (the false intro completion would clear instantly). The hold
        // drops on the report turn, task_completed, /complete, or /cancel.
      } else if (signal.marker.startsWith('task_status:')) {
        deepResearchInFlight.add(key);
        // Anchor the completion-gate baseline from the conversation's current snapshot if one is
        // already known (snapshot-first arrival order); the snapshot ingest path covers the
        // signal-first order. First anchor wins (see ingestSnapshot).
        if (!drBaselineTurnByKey.has(key)) {
          const snap = findSnapshot(signal.provider, signal.conversation_id);
          if (snap && snap.latest_turn != null) drBaselineTurnByKey.set(key, snap.latest_turn);
        }
        // hold-v2 (Kaj, 2026-11-08): the extension worker posts task_status:running when the research card's in-frame observer reads
        // the research pending or running (background.js postChatgptResearchRead; the network loop's task_status:active is activity,
        // never a reading). The research is read: an Unknown it was served ends (chatgpt_research_read). Naming the current native
        // turn whose own finish completed its watch before its research was read (the M2 order: the turn's own final, or its DOM
        // finish), it makes that turn current again with its finish held, for the research's own end or its release
        // (chatgpt_research_resume: server.js works the watch again). One naming another turn reads nothing; one naming none (a worker
        // without a binding) reads a current turn that is not done. On a conversation with no native turn (the page hold of a page the
        // worker bound no turn on) it reads the conversation, whose watch a finish its research did not yet hold may have completed:
        // that watch works again too (the page shows the research running).
        const turn = signal.provider === 'chatgpt' && signal.marker === 'task_status:running' ? chatgptCurrentTurnByKey.get(key) : null;
        const named = !!turn && !!signal.turn_id && signal.turn_id === turn.turn_id;
        if (signal.provider === 'chatgpt' && signal.marker === 'task_status:running' && (!turn || named || (!signal.turn_id && !turn.done))) {
          chatgptResearchRead = true;
          if (!turn) chatgptResearchResume = true;
          if (turn) delete turn.research_unreadable;
          if (named && (turn.done || turn.dom_finished)) {
            turn.done = false;
            delete turn.dom_finished;
            holdChatgptCompletion(signal.conversation_id, turn, 'finish');
            chatgptResearchResume = true;
          }
        }
      }
    }
    return { ok: true, signal, ...(signal.provider === 'grok'
      ? { grok_turn_current: grokTurnCurrent, grok_turn_started: grokTurnStarted } : {}),
      ...(signal.provider === 'chatgpt'
        ? { chatgpt_turn_current: chatgptTurnCurrent, chatgpt_turn_started: chatgptTurnStarted,
          chatgpt_resume_allowed: browserChatgptResumeAllowed(signal.conversation_id),
          ...(chatgptResearchRead ? { chatgpt_research_read: true } : {}), ...(chatgptResearchResume ? { chatgpt_research_resume: true } : {}) } : {}) };
  }

  // Ingest one assistant-text snapshot (§3.3). Keeps ONE evolving message PER TURN in a bounded
  // conversation buffer. Text grows monotonically within a turn, so within a turn we keep the
  // LONGER of stored/incoming (a late out-of-order or dual-source — sniffer + DOM — snapshot can't
  // shorten the note). A new turn is recognized when the turn_id changes, or when a non-final
  // snapshot follows a completed (final) one. `final` marks the last snapshot of a turn.
  function trackGeminiDOMWork(tabId, snapshot, body, geminiPage) {
    const cid = snapshot.conversation_id;
    const authority = geminiPage && sourceConsent('gemini', cid, tabId);
    let prior = geminiDOMWork.get(tabId);
    if (authority?.allowed !== true || prior && (prior.cid !== cid || prior.epoch !== authority.epoch
      || prior.sourceKey !== authority.source_key)) {
      geminiDOMWork.delete(tabId);
      prior = null;
    }
    if (authority?.allowed !== true) return;
    const query = snapshot.gemini_response_id;
    const research = snapshot.gemini_research_active || snapshot.gemini_research_complete;
    if (prior && (research || query && query !== prior.query)) prior.superseded = true;
    if (snapshot.failure_signal || body.cancel_signal === true || research) {
      if (prior) prior.stopped = true;
      return;
    }
    if (!snapshot.generating || body.gemini_dom_working !== true || body.body_consent !== true
      || body.body_source_epoch !== authority.epoch || !query || !exactGeminiChatUrl(cid, snapshot.url)
      || prior?.query === query) return;
    geminiDOMWork.set(tabId, { cid, query, epoch: authority.epoch, sourceKey: authority.source_key, stopped: false });
  }

  function markGeminiSnapshotStopped(snapshot, query) {
    snapshot.generating = false;
    snapshot.completion_signal = false;
    snapshot.cancel_signal = true;
    snapshot.gemini_response_id = query;
    delete snapshot.gemini_completion_query_id;
    delete snapshot.gemini_completion_response_id;
    delete snapshot.gemini_research_active;
    delete snapshot.gemini_research_complete;
  }

  function admitGeminiStop(cid, tabId, query) {
    const snapshot = Number.isInteger(tabId) && byTabId.get(tabId);
    if (snapshot?.provider !== 'gemini' || snapshot.conversation_id !== cid
      || !exactGeminiChatUrl(cid, snapshot.url) || snapshot.generating !== true
      || typeof query !== 'string' || !/^r_[0-9a-f]{16}$/.test(query)
      || snapshot.gemini_response_id !== query) return false;
    const previousQuery = geminiStoppedQueryByTab.get(tabId)?.query;
    geminiStoppedQueryByTab.set(tabId, {
      cid, query, previousQuery, epoch: snapshot.body_source_epoch, consent: snapshot.body_consent, rearmed: false,
    });
    geminiDOMReceipts.delete(tabId);
    geminiHistoryStore.clear(cid, tabId);
    markGeminiSnapshotStopped(snapshot, query);
    snapshot.updated_at = new Date().toISOString();
    return true;
  }

  function geminiStopIsCurrent(cid, tabId) {
    const stop = geminiStoppedQueryByTab.get(tabId);
    return stop?.cid === cid && !stop.rearmed;
  }

  function geminiStopHasUniqueTab(cid, tabId) {
    // A pasted link carries no tab authority of its own. Require the sole observed
    // tab of this conversation to be the one that just passed native Stop admission.
    const stopped = byTabId.get(tabId);
    if (!geminiStopIsCurrent(cid, tabId) || stopped?.provider !== 'gemini'
      || stopped.conversation_id !== cid || !exactGeminiChatUrl(cid, stopped.url)) return false;
    for (const row of byTabId.values()) {
      if (row.tab_id !== tabId && row.provider === 'gemini' && row.conversation_id === cid) return false;
    }
    return true;
  }

  function stopGeminiDOMWork(cid, tabId) {
    for (const [tab, owner] of geminiDOMWork) {
      if (owner.cid === cid && (!Number.isInteger(tabId) || tab === tabId)) owner.stopped = true;
    }
  }

  function geminiDOMOwnerSnapshot(cid, tabId, epoch, sourceKey) {
    const snapshot = byTabId.get(tabId), working = geminiDOMWork.get(tabId);
    if (working?.cid !== cid || working.epoch !== epoch || working.sourceKey !== sourceKey || working.superseded
      || snapshot?.provider !== 'gemini' || snapshot.conversation_id !== cid || !exactGeminiChatUrl(cid, snapshot.url)) return null;
    // An unstated query preserves the untyped-body fence only. Typed bodies still require
    // the latest snapshot to state the exact query, and a final still needs its paired reply.
    return snapshot;
  }

  function ownGeminiDOMBody(fields, body, snapshot, tabId, epoch, sourceKey) {
    const query = fields.gemini_dom_query_id;
    if (!snapshot || snapshot.url !== fields.url || snapshot.gemini_response_id !== query
      || geminiDOMWork.get(tabId).stopped || snapshot.failure_signal) return false;
    if (!body.final) return snapshot.generating === true;
    const terminal = geminiDOMReceipts.get(tabId);
    return snapshot.generating === false && terminal?.native_query_id === query
      && terminal.native_response_id === fields.gemini_dom_response_id
      && terminal.epoch === epoch && terminal.sourceKey === sourceKey;
  }

  function ingestStreamBody(body) {
    if (isBrowserDesign(body)) return { ok: false, error: 'Design body capture is not supported' };
    if (!body || typeof body !== 'object') return { ok: false, error: 'body required' };
    const provider = normalizeProvider(body.provider);
    if (!provider) return { ok: false, error: 'provider must be chatgpt, claude, gemini, or grok' };
    const cid = normalizeConversationId(body.conversation_id);
    if (!cid) return { ok: false, error: 'conversation_id required' };
    // Merged transport: a bound /chat conversation's text is its workspace session's, served from that session.
    if (provider === 'claude' && boundChatSession(cid)) return { ok: false, error: 'This conversation is served by its bound workspace session' };
    const bodySourceEpoch = bodyEpoch(body.body_source_epoch);
    const bodyTabId = Number.isInteger(body.tab_id) && body.tab_id > 0 ? body.tab_id : null;
    const modernSource = bodyTabId && bodyConsentByTab.get(bodyTabId);
    const knownModernConversation = [...bodyConsentByTab.values()].some(row => row.provider === provider && row.cid === cid);
    if (Object.hasOwn(body, 'body_source_epoch') || modernSource || knownModernConversation) {
      const consent = sourceConsent(provider, cid, bodyTabId);
      const page = body.url ? parseChatUrl(body.url) : null;
      if (!bodySourceEpoch || !consent.allowed || consent.epoch !== bodySourceEpoch.epoch
        || body.host || body.remote_host || body.source === 'ssh'
        || body.url && (!page || page.provider !== provider || page.conversation_id !== cid || page.surface)) {
        return { ok: false, error: 'Current exact body consent epoch required' };
      }
    }
    const incomingText = typeof body.text === 'string' ? body.text : '';
    const incomingPrompt =
      typeof body.prompt === 'string' ? body.prompt.trim().slice(0, 10000) : '';
    const source = body.source === 'dom' ? 'dom' : 'stream';
    const geminiDOM = normalizeGeminiDOMBody(body);
    const geminiSnapshot = provider === 'gemini'
      ? geminiDOMOwnerSnapshot(cid, bodyTabId, bodySourceEpoch?.epoch, modernSource?.source_key) : null;
    if (geminiDOM === null || geminiDOM && !ownGeminiDOMBody(geminiDOM, body, geminiSnapshot, bodyTabId,
      bodySourceEpoch?.epoch, modernSource?.source_key)) {
      return { ok: false, error: 'Current Gemini DOM body has no exact observed working owner' };
    }
    const query = geminiDOM?.gemini_dom_query_id;
    const turn_id = query ? 'gemini-dom:' + query : typeof body.turn_id === 'string' ? body.turn_id.trim().toLowerCase() : '';
    const key = `${provider}:${cid}`;
    const completionSnapshot = findSnapshot(provider, cid);
    const inferredFinal =
      Boolean(completionSnapshot && completionSnapshot.completion_backfill) &&
      Number.isInteger(completionSnapshot.completion_turn) &&
      turn_id === String(completionSnapshot.completion_turn);
    const final = body.final === true || !geminiDOM && !hasClaudeRequestAssociation(body) && inferredFinal;
    const turns = streamBodyTurnsByKey.get(key) || [];
    const latest = turns.length ? turns[turns.length - 1] : null;
    const association = claudeRequestAssociation({ ...body, provider, conversation_id: cid, source }, cid);
    if (hasClaudeRequestAssociation(body) && !association) return { ok: false, error: 'Complete own Claude stream request association required' };
    const latestAssociation = claudeRequestAssociation(latest, cid);
    // An independent DOM/fallback body cannot inherit a paired request's text,
    // final, prompt or tuple. Keep the attributable native source unchanged.
    if (provider === 'claude' && latestAssociation && !association) return { ok: true, ignored: true, body: latest };
    if (association && turns.some(candidate => candidate.claude_tool_source_epoch === association.claude_tool_source_epoch
      && candidate.claude_tool_request_id === association.claude_tool_request_id
      && candidate.claude_tool_request_started_at !== association.claude_tool_request_started_at)) {
      return { ok: false, error: 'Claude stream request start changed' };
    }
    const sameSource = candidate => !bodySourceEpoch || candidate.tab_id === bodyTabId && candidate.body_source_epoch === bodySourceEpoch.epoch;
    // Once this document states the exact current ordinary query during Working, neither
    // an early untyped final nor a delayed stream/DOM tail can open a second primary turn.
    if (!geminiDOM && geminiSnapshot) {
      return { ok: true, ignored: true };
    }
    const matchingIndex = association
      ? turns.findIndex(candidate => sameSource(candidate) && associationKey(claudeRequestAssociation(candidate, cid)) === associationKey(association))
      : turn_id ? turns.findIndex(candidate => sameSource(candidate) && candidate.turn_id === turn_id
        && candidate.gemini_dom_query_id === query) : -1;
    if (geminiDOM && matchingIndex >= 0 && (matchingIndex !== turns.length - 1 || turns[matchingIndex].final)) {
      return { ok: true, ignored: true, body: turns[matchingIndex] };
    }
    if (association && (matchingIndex >= 0 && matchingIndex !== turns.length - 1
      || matchingIndex < 0 && latestAssociation && association.claude_tool_request_started_at <= latestAssociation.claude_tool_request_started_at)) {
      return { ok: true, ignored: true, body: matchingIndex >= 0 ? turns[matchingIndex] : latest };
    }
    const prev = matchingIndex >= 0 ? turns[matchingIndex] : latest;
    let text = incomingText;
    let isFinal = final;
    let turnId = turn_id;
    let prompt = incomingPrompt;
    // turn_seq advances ONLY when a new turn begins (turn_id change, or a non-final snapshot after a
    // completed one). It stays constant while a turn's text grows — the live-feed adapter keys its
    // prompt/note reset on it (turn_id alone can't: the DOM/gemini path carries no turn_id).
    let turnSeq = latest ? latest.turn_seq : 1;
    let replaceIndex = -1;
    if (matchingIndex >= 0) {
      replaceIndex = matchingIndex;
      turnSeq = prev.turn_seq;
      if (incomingText.length < prev.text.length && !(final && incomingText.length > 0)) {
        text = prev.text;
      }
      isFinal = final || prev.final;
      turnId = turn_id || prev.turn_id;
      prompt = incomingPrompt || prev.prompt || '';
    } else if (prev) {
      const turnChanged = !!bodySourceEpoch && !sameSource(prev) || !!association || !!geminiDOM || !!prev.gemini_dom_query_id
        || turn_id && prev.turn_id && turn_id !== prev.turn_id;
      const newTurnAfterFinal = prev.final && !final;
      if (turnChanged || newTurnAfterFinal) {
        turnSeq = latest.turn_seq + 1;
      } else {
        replaceIndex = turns.length - 1;
        // Same turn: never let a shorter snapshot clobber a longer one, unless it's a nonempty final
        // (the authoritative full message).
        if (incomingText.length < prev.text.length && !(final && incomingText.length > 0)) {
          text = prev.text;
        }
        isFinal = final || prev.final;
        turnId = turn_id || prev.turn_id;
        prompt = incomingPrompt || prev.prompt || '';
      }
    }
    const entry = {
      provider,
      conversation_id: cid,
      prompt,
      ...(bodySourceEpoch ? { body_source_epoch: bodySourceEpoch.epoch, body_source_key: modernSource.source_key, tab_id: bodyTabId } : {}),
      text,
      final: isFinal,
      turn_id: turnId,
      turn_seq: turnSeq,
      source,
      ...(association || {}),
      ...(geminiDOM ? { gemini_dom_query_id: query, ...(final ? { gemini_dom_response_id: geminiDOM.gemini_dom_response_id } : {}) } : {}),
      seq: ++streamBodySeq,
      updated_at: new Date().toISOString(),
    };
    if (replaceIndex >= 0) {
      turns[replaceIndex] = entry;
    } else {
      turns.push(entry);
      if (turns.length > MAX_STREAM_BODY_TURNS_PER_CONVERSATION) {
        turns.splice(0, turns.length - MAX_STREAM_BODY_TURNS_PER_CONVERSATION);
      }
    }
    streamBodyTurnsByKey.set(key, turns);
    // Record STRUCTURAL-ONLY metadata for this post (text LENGTH, never the text itself). text_len is
    // the retained/merged message length — exactly what the live-feed note renders — so text_len > 0
    // means "the note carried text" and final === true means "a stop fired", the two facts the
    // offline grader needs to evidence note/stop. No field here can contain prose.
    streamBodyMetaLog.push({
      t: Number.isFinite(Number(body.t)) ? Number(body.t) : Date.now(),
      received_at: entry.updated_at,
      provider,
      conversation_id: cid,
      turn_id: geminiDOM ? '' : turnId,
      turn_seq: turnSeq,
      text_len: entry.text.length,
      final: isFinal,
      source,
      seq: entry.seq,
    });
    if (streamBodyMetaLog.length > MAX_STREAM_BODY_META) {
      streamBodyMetaLog.splice(0, streamBodyMetaLog.length - MAX_STREAM_BODY_META);
    }
    return { ok: true, body: entry };
  }

  // One consumed ChatGPT completion input (chatgptCompletionLog above), whitelisted: ids, enums, booleans and counts only.
  const CHATGPT_LOG_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const CHATGPT_COMPLETION_SOURCES = ['chatgpt_dom', 'chatgpt_stream_done', 'chatgpt_deep_research', 'chatgpt_hold_release', 'chatgpt_research_unreadable'];
  const CHATGPT_OWNER_GONE = ['tab_closed', 'tab_left', 'tab_rebound', 'worker_started'];
  function recordChatgptCompletion(entry) {
    const e = entry && typeof entry === 'object' ? entry : {};
    const id = v => { const x = String(v || '').trim().toLowerCase(); return CHATGPT_LOG_UUID.test(x) ? x : ''; };
    const tab = Number.parseInt(e.tab_id, 10);
    const out = { seq: ++chatgptCompletionSeq, received_at: new Date().toISOString(), provider: 'chatgpt',
      route: e.route === 'complete' ? 'complete' : 'history', conversation_id: normalizeConversationId(e.conversation_id),
      tab_id: Number.isInteger(tab) && tab > 0 ? tab : null, watches_completed: Number.isSafeInteger(e.watches_completed) && e.watches_completed > 0 ? e.watches_completed : 0 };
    if (out.route === 'history') Object.assign(out, {
      event_kind: ['request_start', 'history_response', 'source_loss'].includes(e.event_kind) ? e.event_kind : '',
      admitted: e.admitted === true, refusal: typeof e.refusal === 'string' ? e.refusal.slice(0, 120) : '',
      native_final_qualified: e.native_final_qualified === true, deep_research_hold: e.deep_research_hold === true,
      native_turn_exchange_id: id(e.native_turn_exchange_id), native_working_turn_id: id(e.native_working_turn_id),
      native_user_message_id: id(e.native_user_message_id), native_message_id: id(e.native_message_id), completed_turn_id: id(e.completed_turn_id) });
    else Object.assign(out, {
      completion_source: CHATGPT_COMPLETION_SOURCES.includes(e.completion_source) ? e.completion_source : '',
      turn_id: id(e.turn_id), user_message_id: id(e.user_message_id), accepted: e.accepted === true,
      // A completion the worker posted held by research evidence about the turn, and whether the store kept it as held (MF1).
      deep_research_hold: e.deep_research_hold === true, held: e.held === true,
      // SF-C: a release the server made for a hold whose owner was gone (server.js releaseOwnerlessChatgptHolds), and why.
      ...(CHATGPT_OWNER_GONE.includes(e.owner_gone) ? { owner_gone: e.owner_gone } : {}),
      status: Number.isSafeInteger(e.status) ? e.status : 0 });
    chatgptCompletionLog.push(out);
    if (chatgptCompletionLog.length > MAX_CHATGPT_COMPLETIONS) chatgptCompletionLog.splice(0, chatgptCompletionLog.length - MAX_CHATGPT_COMPLETIONS);
    return { ...out };
  }
  function listChatgptCompletions() { return chatgptCompletionLog.map(e => ({ ...e })); }

  // STRUCTURAL-ONLY log of every /stream-body POST (text LENGTH + final/source/ids — NEVER content),
  // sorted by t. Read by the harness recorder (GET /api/browser-chats/stream-body-meta) to
  // offline-evidence the served prompt/note/stop. Records are copies so a caller can't mutate the log.
  function listStreamBodyMeta(providerFilter) {
    const want = normalizeProvider(providerFilter);
    const out = [];
    for (const m of streamBodyMetaLog) {
      if (want && m.provider !== want) continue;
      out.push({ ...m });
    }
    out.sort((a, b) => (a.t || 0) - (b.t || 0));
    return out;
  }

  // Latest assistant-text snapshot for a conversation, or null. Read by the live-feed browser
  // stream adapter (lib/browser_stream_adapter.js).
  function latestStreamBody(providerFilter, conversationId) {
    const want = normalizeProvider(providerFilter);
    const cid = normalizeConversationId(conversationId);
    if (!want || !cid) return null;
    const turns = streamBodyTurnsByKey.get(`${want}:${cid}`) || [];
    return turns.length ? turns[turns.length - 1] : null;
  }

  // Ordered retained turns for one opted-in conversation. Copies prevent an adapter/test caller
  // from mutating the content store. This is never exposed by a network endpoint.
  function streamBodyTurns(providerFilter, conversationId) {
    const want = normalizeProvider(providerFilter);
    const cid = normalizeConversationId(conversationId);
    if (!want || !cid) return [];
    return (streamBodyTurnsByKey.get(`${want}:${cid}`) || []).map((entry) => ({ ...entry }));
  }

  // Drop all retained assistant-text (every conversation) AND the structural body-post meta log.
  // Called alongside clearStreamSignals so a fresh capture wave never inherits a prior run's message
  // text or its body-post metadata.
  function clearStreamBody() {
    streamBodyTurnsByKey.clear();
    streamBodyMetaLog.length = 0;
    claudeChatTreeStore.clearPosts();
  }

  // Is a deep-research task currently running for this conversation? (See deepResearchInFlight.)
  function isDeepResearchInFlight(providerFilter, conversationId) {
    const want = normalizeProvider(providerFilter);
    const cid = normalizeConversationId(conversationId);
    if ((want !== 'claude' && want !== 'chatgpt') || !cid) return false;
    return deepResearchInFlight.has(`${want}:${cid}`);
  }

  // Drop the deep-research-in-flight flag for a conversation whose watch just completed/cancelled —
  // the /complete and /cancel endpoints call this so a lingering flag can't suppress the bare
  // generating:false clear of a FOLLOW-UP standard turn in the same conversation.
  function clearDeepResearchInFlightFor(providerFilter, conversationId) {
    const want = normalizeProvider(providerFilter);
    const cid = normalizeConversationId(conversationId);
    if (want && cid) {
      deepResearchInFlight.delete(`${want}:${cid}`);
      drBaselineTurnByKey.delete(`${want}:${cid}`);
      // Keep exact native terminal evidence until a newer created edge; a delayed
      // request must still be checked against it after the first completion.
      if (!grokCurrentTurnByKey.has(`${want}:${cid}`)) grokTurnDoneByKey.delete(`${want}:${cid}`);
      grokCancelPendingByKey.delete(`${want}:${cid}`);
    }
  }

  // The completion-gate baseline for a running deep research (null when unset). See ingestSnapshot.
  function deepResearchBaselineTurn(providerFilter, conversationId) {
    const want = normalizeProvider(providerFilter);
    const cid = normalizeConversationId(conversationId);
    if (!want || !cid) return null;
    const v = drBaselineTurnByKey.get(`${want}:${cid}`);
    return Number.isInteger(v) ? v : null;
  }

  // Unlike legacy /complete, the qualified ChatGPT stream path requires a known
  // exact native turn. Arrival time or a bare [DONE] cannot establish that turn.
  function browserChatgptTurnIsCurrent(conversationId, turnId) {
    const cid = normalizeConversationId(conversationId);
    const current = cid && chatgptCurrentTurnByKey.get(`chatgpt:${cid}`);
    return !!current && typeof turnId === 'string'
      && turnId.trim().toLowerCase() === current.turn_id;
  }

  function browserChatgptDomIsCurrent(conversationId, userMessageId) {
    const current = chatgptCurrentTurnByKey.get(`chatgpt:${normalizeConversationId(conversationId)}`);
    if (!current) return true;
    return !!current.user_message_id && typeof userMessageId === 'string'
      && userMessageId.trim().toLowerCase() === current.user_message_id;
  }

  // Whether a native ChatGPT turn is known for the conversation (a structural turn_started was admitted).
  function browserChatgptNativeTurnKnown(conversationId) {
    return chatgptCurrentTurnByKey.has(`chatgpt:${normalizeConversationId(conversationId)}`);
  }

  function browserChatgptResumeAllowed(conversationId) {
    return !chatgptCurrentTurnByKey.get(`chatgpt:${normalizeConversationId(conversationId)}`)?.done;
  }

  function markBrowserChatgptTurnDone(conversationId, turnId) {
    if (!browserChatgptTurnIsCurrent(conversationId, turnId)) return false;
    const cid = normalizeConversationId(conversationId);
    chatgptCurrentTurnByKey.get(`chatgpt:${cid}`).done = true;
    chatgptHeldByKey.delete(`chatgpt:${cid}`);
    for (const snapshot of byTabId.values()) {
      if (snapshot.provider === 'chatgpt' && snapshot.conversation_id === cid) delete snapshot.native_turn_pending;
    }
    return true;
  }

  // Recheck at the mutation boundary: a /complete request can arrive after a newer
  // created event even if its earlier /stream-signal was accepted. No missing-ID
  // fallback may bypass an exact native binding. Before that binding, retain the
  // semantics of legacy recordings/extensions that did not emit response.created.
  function browserGrokTurnIsCurrent(conversationId, turnId) {
    const cid = normalizeConversationId(conversationId);
    if (!cid) return false;
    const current = grokCurrentTurnByKey.get(`grok:${cid}`);
    if (!current) return true;
    return typeof turnId === 'string' && turnId.trim().toLowerCase() === current.turn_id;
  }

  // Did a `response_done` (completion) marker arrive for this grok conversation's CURRENT turn? See
  // GROK_CANCEL_CONFIRM_MS.
  function browserGrokSawResponseDone(conversationId) {
    const cid = normalizeConversationId(conversationId);
    return !!cid && grokTurnDoneByKey.has(`grok:${cid}`);
  }

  // Classify how a browser-grok watch that is clearing via the DOM/snapshot path (a bare
  // generating:false — shouldCompleteBrowserChatWatch already said "clear") should clear:
  //   'done'      — a `response_done` was seen for this turn (normal completion).
  //   'cancelled' — no response_done AND the DOM-final has settled past the grace window (either aged
  //                 >= GROK_CANCEL_CONFIRM_MS from its own updated_at, or observed across a second
  //                 poll) — the mid-stream-Stop signature.
  //   'pending'   — no response_done yet but the DOM-final is too fresh to be sure a slightly-late
  //                 response_done isn't still in flight; the caller must HOLD (not clear) this poll.
  // Only meaningful for grok; any other provider returns 'done' (unchanged behavior). Stateful: the
  // first 'pending' verdict records the DOM-final time so a later poll resolves it.
  function resolveBrowserGrokClear(provider, conversationId, snapshot, nowMs) {
    const cid = normalizeConversationId(conversationId);
    if (normalizeProvider(provider) !== 'grok' || !cid) return 'done';
    const key = `grok:${cid}`;
    if (grokCurrentTurnByKey.has(key)) {
      // An exact native terminal outranks any stale DOM observation. Until that
      // terminal arrives, DOM cancellation/completion must identify the same
      // response; an older Interrupted/action row cannot end a new generation.
      if (grokTurnDoneByKey.has(key)) {
        grokCancelPendingByKey.delete(key);
        return 'done';
      }
      if (!browserGrokTurnIsCurrent(cid, snapshot?.turn_id)
          || typeof snapshot?.cancel_signal !== 'boolean') {
        grokCancelPendingByKey.delete(key);
        return 'pending';
      }
    }
    // Current readers distinguish positive cancellation, a rendered normal action row, and unknown
    // DOM. Interrupted can follow the first idle/action snapshot, so negative evidence must persist
    // through the existing grace. Poll count is never elapsed time. Legacy recordings stay below.
    if (snapshot && Object.hasOwn(snapshot, 'cancel_signal')) {
      if (snapshot.cancel_signal === true || grokTurnDoneByKey.has(key)) {
        grokCancelPendingByKey.delete(key);
        return snapshot.cancel_signal === true ? 'cancelled' : 'done';
      }
      if (snapshot.cancel_signal !== false) {
        grokCancelPendingByKey.delete(key);
        return 'pending';
      }
      const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
      const observedAt = Date.parse(snapshot.updated_at || '');
      const since = grokCancelPendingByKey.get(key)
        ?? (Number.isFinite(observedAt) ? Math.min(observedAt, now) : now);
      if (now - since < GROK_CANCEL_CONFIRM_MS) {
        grokCancelPendingByKey.set(key, since);
        return 'pending';
      }
      grokCancelPendingByKey.delete(key);
      return 'done';
    }
    if (grokTurnDoneByKey.has(key)) { grokCancelPendingByKey.delete(key); return 'done'; }
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const domFinalAt = Date.parse((snapshot && snapshot.updated_at) || '') || now;
    const settled = (now - domFinalAt) >= GROK_CANCEL_CONFIRM_MS;
    if (settled || grokCancelPendingByKey.has(key)) {
      grokCancelPendingByKey.delete(key);
      return 'cancelled';
    }
    grokCancelPendingByKey.set(key, now);
    return 'pending';
  }

  function listStreamSignals(tabId) {
    const id = Number.parseInt(tabId, 10);
    if (!Number.isInteger(id) || id <= 0) return [];
    return (streamSignalsByTabId.get(id) || []).slice();
  }

  function listAllStreamSignals(providerFilter) {
    const want = normalizeProvider(providerFilter);
    const out = [];
    for (const list of streamSignalsByTabId.values()) {
      for (const sig of list) {
        if (want && sig.provider !== want) continue;
        out.push(sig);
      }
    }
    out.sort((a, b) => (a.t || 0) - (b.t || 0));
    return out;
  }

  /**
   * The authoritative conversation id for a tab: prefer the stream-body id (S1/S5) when present,
   * else fall back to the provided fallback (the tab-URL guess). Closes the §4 weak spot.
   */
  function streamConversationIdForTab(tabId, fallback = '') {
    const id = Number.parseInt(tabId, 10);
    const fromStream = Number.isInteger(id) ? streamConversationByTabId.get(id) : '';
    return fromStream || normalizeConversationId(fallback);
  }

  function removeTab(tabId) {
    grokHistoryStore.removeTab(Number.parseInt(tabId,10));grokDOMReceipts.delete(Number.parseInt(tabId,10));
    geminiHistoryStore.removeTab(Number.parseInt(tabId,10));
    claudeChatTreeStore.removeTab(Number.parseInt(tabId,10));
    chatgptHistoryStore.removeTab(Number.parseInt(tabId,10));
    chatgptDOMReceipts.delete(Number.parseInt(tabId,10));chatgptUnpairedTitles.delete(Number.parseInt(tabId,10));
    geminiDOMReceipts.delete(Number.parseInt(tabId,10));
    geminiDOMWork.delete(Number.parseInt(tabId,10));
    geminiStoppedQueryByTab.delete(Number.parseInt(tabId,10));
    const id = Number.parseInt(tabId, 10);
    if (Number.isInteger(id) && id > 0) {
      const consent = bodyConsentByTab.get(id);
      if (consent) { consent.allowed = false; clearOwnedBodies(consent.provider, consent.cid, id); }
      byTabId.delete(id); coworkReaders.delete(id);
      geminiLimitsStore.removeTab(id);
      const metadata = metadataConsentByTab.get(id); if (metadata) metadata.allowed = false; claudeLimitsStore.removeTab(id); codeUsageStore.removeTab(id);
      coworkPermissionStore.removeTab(id);coworkPermissionBodyStore.removeTab(id);coworkQueryLimitsStore.removeTab(id);
      designChildRequestStore.removeTab(id); designStore.removeTab(id); designUsageStore.removeTab(id); claudeToolStore.removeTab(id); codeStore.removeTab(id);
      streamSignalsByTabId.delete(id);
      streamConversationByTabId.delete(id);
    }
  }

  function clearCoworkTabIfMatches(body) {
    const id = Number(body?.tab_id);
    const sessionId = body?.session_id;
    if (!Number.isInteger(id) || id <= 0 || !isCoworkSessionId(sessionId)) {
      return { ok: false, error: 'Exact Cowork tab and session identity required' };
    }
    const row = byTabId.get(id);
    const cleared = row?.provider === 'claude' && row.surface === 'cowork'
      && row.conversation_id === sessionId;
    if (cleared) { byTabId.delete(id); coworkReaders.delete(id); }
    coworkStore.clearTitle(sessionId,id);
    return { ok: true, cleared };
  }

  function clearOrdinaryChatTabIfMatches(body) {
    const id = Number(body?.tab_id);
    const provider = normalizeProvider(body?.provider);
    const conversationId = normalizeConversationId(body?.conversation_id);
    if (!Number.isInteger(id) || id <= 0 || !provider || !conversationId) {
      return { ok: false, error: 'Exact ordinary chat tab, provider and conversation identity required' };
    }
    const row = byTabId.get(id);
    const cleared = row?.provider === provider && !row.surface
      && row.conversation_id === conversationId;
    if (cleared) {
      byTabId.delete(id);
      if (provider === 'gemini') geminiLimitsStore.clear(id);
    }
    return { ok: true, cleared };
  }

  // Reconcile the store against the extension's actual open provider tabs (the /tabs-sync
  // endpoint). A tab closed while the MV3 worker was asleep never posts /tab-closed, leaving a
  // phantom "generating" item (and its picker row) behind forever — observed as a stale
  // generating:true chatgpt item hours after its tab died (findings §3.7). The extension posts the
  // full open-tab list on worker startup; anything not in it is gone.
  function pruneMissingTabs(openTabIds) {
    const keep = new Set();
    for (const raw of Array.isArray(openTabIds) ? openTabIds : []) {
      const id = Number.parseInt(raw, 10);
      if (Number.isInteger(id) && id > 0) keep.add(id);
    }
    designStore.pruneMissingTabs([...keep]); designUsageStore.pruneMissingTabs([...keep]); claudeToolStore.pruneMissingTabs([...keep]); codeStore.pruneMissingTabs([...keep]);
    let pruned = 0;
    for (const id of [...byTabId.keys()]) {
      if (keep.has(id)) continue;
      removeTab(id);
      pruned += 1;
    }
    return pruned;
  }

  // Drop ALL retained stream-body signals (every tab). The stream-signal store, unlike snapshots,
  // accumulates across runs — a fresh capture would otherwise ingest a prior run's terminal markers
  // (observed: claude `message_stop`/`end_of_stream` leaking into a later deep-research capture).
  // The harness calls this before each wave so done-detection sees only this run's markers. Learned
  // conversation ids are kept (cheap, tab-scoped); only the signal lists are cleared.
  function clearStreamSignals() {
    streamSignalsByTabId.clear();
    deepResearchInFlight.clear();
    drBaselineTurnByKey.clear();
    grokTurnDoneByKey.clear();
    grokCurrentTurnByKey.clear();
    chatgptCurrentTurnByKey.clear();
    chatgptHeldByKey.clear();
    grokCancelPendingByKey.clear();
    streamBodyTurnsByKey.clear();
    streamBodyMetaLog.length = 0;
    // The chat-tree posts' structural log goes with the body-post metadata (the trees themselves stay served).
    claudeChatTreeStore.clearPosts();
  }

  return {
    getToken: () => token,
    verifyToken,
    ingestSnapshot,
    ingestCoworkEvents,
    ingestCoworkQueryLimits,
    coworkQueryLimitsFor:coworkQueryLimitsStore.read,
    coworkQueryLimitsPresence:coworkQueryLimitsStore.nativeQueryLimitsPresence,
    // Capture-only opaque receipts. Actual backing consent is sampled passively
    // AFTER the trusted root frame callback; neither JSON nor HTTP supplies it.
    coworkQueryLimitsCaptureFacts:(task,watch,row,expected,getRootFrame)=>coworkQueryLimitsStore.captureFacts(task,watch,row,expected,(id,inspect)=>{const f=getRootFrame(id,inspect);if(!f)return null;const c=metadataConsentByTab.get(watch.tab_id);return {...f,metadata_allowed:c?.provider==='claude'&&c.cid===watch.conversation_id?c.allowed:null,metadata_epoch:c?.epoch??null,metadata_source_key:c?.source_key??null};}),
    coworkQueryLimitsCaptureFactsCurrent:(receipt,getRootFrame)=>coworkQueryLimitsStore.captureFactsCurrent(receipt,(id,inspect)=>{const f=getRootFrame(id,inspect);if(!f)return null;const w=f.watch,c=metadataConsentByTab.get(w?.tab_id);return {...f,metadata_allowed:c?.provider==='claude'&&c.cid===w.conversation_id?c.allowed:null,metadata_epoch:c?.epoch??null,metadata_source_key:c?.source_key??null};}),
    ingestCoworkChildPermissions,
    coworkChildPermissionsFor:coworkPermissionBodyStore.combine,
    ingestCoworkChildPermissionBodies,
    readIndependentCoworkPermissionBodyFacts:(task,watch,row,native,getRootFrame,expectedBinding)=>coworkPermissionBodyStore.captureFacts(task,watch,row,native,getRootFrame,expectedBinding),
    revokeCoworkChildPermissions:(id,tab)=>{coworkPermissionStore.revoke(id,tab);coworkPermissionBodyStore.revoke(id,tab);},
    ingestCodeEvents, ingestCodeUsage, codeUsage:codeUsageStore.read,
    codeHistory, codeMetadataAllowed, codeMetadataOwner, claudeBrowserNativeRecordsFor,
    codeHasContent: codeStore.hasContent,
    ingestGrokHistory,grokHistory:grokHistoryStore.read,clearGrokHistory:grokHistoryStore.clear,
    ingestGeminiHistory,geminiHistory:geminiHistoryStore.read,clearGeminiHistory:geminiHistoryStore.clear,stopGeminiDOMWork,
    admitGeminiStop, geminiStopIsCurrent, geminiStopHasUniqueTab,
    ingestGeminiLimits: geminiLimitsStore.ingest, geminiLimitsFor: geminiLimitsStore.read,
    ingestClaudeChatTree, claudeChatTree: claudeChatTreeStore.read, clearClaudeChatTree: claudeChatTreeStore.clear,
    // The chat-tree posts' STRUCTURAL log (lib/browser_claude_chat_tree.js listPosts: never text), read by the lane capture.
    listClaudeChatTreePosts: claudeChatTreeStore.listPosts,
    ingestChatGptHistory,chatgptHistory:chatgptHistoryStore.read,clearChatGptHistory:chatgptHistoryStore.clear,
    ingestClaudeTools,
    ingestClaudeLimits,
    claudeLimits: claudeLimitsStore.read,
    metadataSourceConsent,
    claudeToolHistory: claudeToolStore.history,
    // U10/U11: the level records (effort, model, token usage) the Code and Cowork session events
    // stated, kept beside the lifecycle histories (lib/browser_cowork.js statsEnvelope).
    codeStats,
    coworkStats: coworkStore.stats,
    coworkHistory: coworkStore.history,
    coworkHasContent: coworkStore.hasContent,
    ingestDesignObservations,
    designHistory: designStore.history,
    ingestDesignChildRequest,designChildRequests:designChildRequestStore.designChildRequests,
    ingestDesignUsage: designUsageStore.ingest,
    designUsageRecords: designUsageStore.records,
    ingestStreamSignal,
    listStreamSignals,
    listAllStreamSignals,
    clearStreamSignals,
    ingestStreamBody,
    latestStreamBody,
    streamBodyTurns,
    listStreamBodyMeta,
    recordChatgptCompletion,
    listChatgptCompletions,
    chatgptRecordTurnDone,
    completeFromChatgptRecord,
    admitChatgptComplete,
    chatgptOwnerlessHolds,
    chatgptOwnerlessResearch,
    forgetChatgptTabTurns,
    clearStreamBody,
    clearStreamBodies,
    sourceConsent,
    isDeepResearchInFlight,
    clearDeepResearchInFlightFor,
    deepResearchBaselineTurn,
    browserGrokSawResponseDone,
    browserGrokTurnIsCurrent,
    browserChatgptTurnIsCurrent,
    browserChatgptResumeAllowed,
    browserChatgptDomIsCurrent,
    browserChatgptNativeTurnKnown,
    markBrowserChatgptTurnDone,
    resolveBrowserGrokClear,
    streamConversationIdForTab,
    listByProvider,
    findSnapshot,
    chatgptConversationOrigin,
    removeTab,
    clearCoworkTabIfMatches,
    noteCoworkTabState,
    noteCoworkHoldAnswer,
    clearOrdinaryChatTabIfMatches,
    pruneMissingTabs,
    // A pasted /chat/<uuid> URL of a conversation bound to its workspace session links that session from its page.
    parseChatUrl: rawUrl => {
      const parsed = parseChatUrl(rawUrl);
      const session = parsed?.provider === 'claude' && !parsed.surface ? boundChatSession(parsed.conversation_id) : '';
      return session ? { provider: 'claude', conversation_id: session, surface: 'cowork', chat_conversation_id: parsed.conversation_id } : parsed;
    },
    // A workspace session watched from a /chat/<uuid> page links only through an admitted binding of that page.
    normalizeBrowserChatTracking: input => {
      const chat = input?.provider === 'claude' && isCoworkSessionId(normalizeConversationId(input?.conversation_id)) ? pageChatId(input?.url) : '';
      if (!chat) return normalizeBrowserChatTracking(input);
      return boundChatSession(chat) === normalizeConversationId(input.conversation_id)
        ? normalizeBrowserChatTracking({ ...input, chat_conversation_id: chat }) : null;
    },
    boundChatSession,
    defaultBrowserChatTracking,
  };
}

/**
 * Whether a linked browser_chat watch should clear from the latest extension snapshot.
 * @param {object|null} watchTracking
 * @param {object|null} snapshot from browserChatStore.findSnapshot
 */
function shouldCompleteBrowserChatWatch(watchTracking, snapshot, opts = {}) {
  if (!watchTracking || watchTracking.kind !== 'browser_chat') return false;
  if (!snapshot) return false;
  if (watchTracking.provider === 'gemini' && snapshot.cancel_signal === true) return false;
  if (isBrowserCode(watchTracking)) return false;
  if (isBrowserDesign(watchTracking)) return false; // dedicated native Design applier owns its lifecycle
  if (isBrowserCowork(watchTracking)) {
    return snapshot.conversation_id === watchTracking.conversation_id
      && !!snapshot.native_turn_id && snapshot.native_state === 'done'
      && (!watchTracking.native_turn_id || watchTracking.native_turn_id === snapshot.native_turn_id);
  }
  // A cached old DOM cannot finish a newly observed native ChatGPT user turn.
  if (watchTracking.provider === 'chatgpt' && snapshot.native_turn_pending === true) return false;
  // A DOM failure landmark always clears, even mid deep-research (the turn is over either way).
  if (snapshot.failure_signal) return true;
  if (snapshot.completion_signal) {
    // chatgpt deep research: the DOM completion landmark is NOT trustworthy while the research is
    // in flight — the intro/ack message grows response-action buttons that read as a completed
    // report (observed: completion_signal at 124s of a 12+ min research). The intro is its own
    // conversation turn though, and the REAL report is a LATER turn — so a completion belonging to
    // a turn NEWER than the research's baseline turn (opts.drBaselineTurn, anchored at research
    // start) clears immediately (fast done, works on hidden tabs — the completion snapshot arrives
    // via MutationObserver). Anything else is HELD until the in-flight flag drops (the research's own
    // end posts task_completed + /complete — both drop the flag — and the next poll then clears on
    // this same stored snapshot; no timer drops it). claude is unaffected: its task_completed
    // edge drops the flag before the report completion snapshot.
    if (opts.deepResearchInFlight && watchTracking.provider === 'chatgpt') {
      return Number.isInteger(opts.drBaselineTurn)
        && Number.isInteger(snapshot.completion_turn)
        && snapshot.completion_turn > opts.drBaselineTurn;
    }
    return true;
  }
  // A bare generating:false (no explicit landmark) clears a normal chat turn — but during a claude
  // deep-research task it is the ack flicker (stop button briefly gone before the research phase),
  // NOT the done. Suppress it while the task is in flight; the task_completed edge / a real DOM
  // landmark clears instead. (deepResearchInFlight comes from the task-status stream signals.)
  if (!snapshot.generating) return !opts.deepResearchInFlight;
  return false;
}

function matchesTablessGeminiWatch(watch, conversationId) {
  if (watch.tab_id != null) return false;
  if (watch.url == null || watch.url === '') return true; // Legacy CID-only watch.
  const url = typeof watch.url === 'string' && URL.parse(watch.url);
  return !!url && !url.username && !url.password && !url.searchParams.has('authuser')
    && exactGeminiChatUrl(conversationId, url.origin + url.pathname.replace(/\/$/, ''));
}

/**
 * Mark waiting tasks that watch this browser chat as todo and clear watch state.
 * @returns {number} number of tasks updated
 */
function applyBrowserChatCompletion(getState, onEachTask, provider, conversation_id, { tabId, bindTablessGemini = false } = {}) {
  const p = normalizeProvider(provider);
  const cid = normalizeConversationId(conversation_id);
  if (!p || !cid) return 0;
  if (isBrowserDesign({ provider: p, conversation_id: cid })) return 0;
  let completed = 0;
  for (const project of getState().projects || []) {
    for (const task of project.tasks || []) {
      if (task.status !== 'waiting' && task.status !== 'done') continue; // done = checked; its live watch keeps running
      const wt = task.watch_tracking;
      if (!wt || wt.kind !== 'browser_chat') continue;
      if (wt.provider !== p) continue;
      if (normalizeConversationId(wt.conversation_id) !== cid) continue;
      if (tabId !== undefined && wt.tab_id !== tabId) {
        if (p !== 'gemini' || !bindTablessGemini || !Number.isSafeInteger(tabId) || tabId <= 0
          || !matchesTablessGeminiWatch(wt, cid)) continue;
        // Keep the exact tab in the cancelled copy so a sibling cannot rearm it.
        wt.tab_id = tabId;
      }
      onEachTask(task);
      task.watch_tracking = null;
      task.cursor_tracking = null;
      completed += 1;
    }
  }
  return completed;
}

/**
 * Merged transport (2026-11-04): a claude.ai /chat conversation that ran a tool is upgraded to a workspace session.
 * Once its page is bound (the Cowork snapshot names `chat_conversation_id`), every watch of that /chat conversation
 * in the snapshot's tab (active, paused or completed) follows it: the same task, tab, link time and page become that
 * session's Cowork watch, so the turn that upgraded it, and every later one, is served from the session's own events
 * and never also from the ordinary /chat path. A completed watch the ordinary path already finished for the session's
 * settled turn (its finish at or after that turn's native start, on the native clock with the one tolerance) takes
 * that turn's native identity, so the session does not finish the same turn a second time; an older finish does not,
 * and the session's newer settled turn is recorded as for any Cowork watch. A binding re-pointed to another session (a
 * route redirect outranked by the site's own record of the chat) carries the chat's watch bound to the former session
 * the same way. A withdrawn binding (`chat_binding_withdrawn`: the page's own reads contradicted it) returns each watch it
 * moved in that tab to the chat's ordinary watch, without the session's native turn identity or the session's title.
 * Returns the number of watches moved.
 */
function rebindBrowserChatToWorkspace(getState, snapshot) {
  const chat = typeof snapshot?.chat_conversation_id === 'string' ? snapshot.chat_conversation_id : '';
  const session = snapshot?.conversation_id;
  if (!chat || snapshot.provider !== 'claude' || !isCoworkSessionId(session)) return 0;
  const withdrawn = snapshot.chat_binding_withdrawn === true;
  let moved = 0;
  for (const project of getState().projects || []) {
    for (const task of project.tasks || []) {
      for (const key of ['watch_tracking', 'paused_watch_tracking', 'completed_watch_tracking']) {
        const wt = task[key];
        if (!wt || wt.kind !== 'browser_chat' || wt.provider !== 'claude' || wt.tab_id != null && wt.tab_id !== snapshot.tab_id) continue;
        // A watch this chat's binding already moved to a workspace session (its Cowork watch from the chat's page).
        const bound = wt.surface === 'cowork' && isCoworkSessionId(wt.conversation_id) && String(wt.chat_conversation_id || '').toLowerCase() === chat;
        let next;
        if (withdrawn) {
          if (!bound || wt.conversation_id !== session) continue;
          next = normalizeBrowserChatTracking({ ...withoutCoworkWatchFields(wt), conversation_id: chat, url: snapshot.url, tab_id: snapshot.tab_id });
          if (!next || isBrowserCowork(next)) continue;
          withdrawCoworkTitle(task, session);
        } else {
          if (bound ? wt.conversation_id === session
            : normalizeConversationId(wt.conversation_id) !== chat || ['code', 'design', 'cowork'].includes(wt.surface)) continue;
          next = normalizeBrowserChatTracking({ ...(bound ? withoutCoworkWatchFields(wt) : wt), conversation_id: session, surface: 'cowork', url: snapshot.url,
            chat_conversation_id: chat, tab_id: snapshot.tab_id });
          if (!next || !isBrowserCowork(next)) continue;
          if (key === 'completed_watch_tracking' && ordinaryFinishedTurn(task, wt, snapshot)) Object.assign(next, {
            native_turn_id: snapshot.native_turn_id, native_turn_sequence: snapshot.native_turn_sequence, native_sequence: snapshot.native_sequence,
            native_state: snapshot.native_state, native_request_id: '', native_terminal_event_id: snapshot.native_terminal_event_id || '' });
        }
        task[key] = next;
        if (key === 'watch_tracking' && task.cursor_tracking === wt) task.cursor_tracking = null;
        moved += 1;
      }
    }
  }
  return moved;
}

/**
 * ChatGPT Work on chatgpt.com (Kaj, 2026-11-09: a browser route of chatgpt-work-cloud). A ChatGPT row that states its page's
 * record's conversation origin (`chatgpt_conversation_origin`, Chat Watch: 'tpp' a Work-tab conversation, '' a Chat-tab one) puts
 * the stated origin on every ChatGPT browser watch of that conversation (active, paused or finished, any tab) as the watch's own
 * stamp, which classifies it (lib/watch_attribution.js chatGptBrowserRoute), and a later record stating another moves it (the record
 * decides). The Chat value is a stamp too: until a record states Chat or Work, a watch is counted under no route (Kaj, 2026-11-11).
 * A row that states no origin (its page has read no record) changes nothing. The watch's binding key, lifecycle and served rows are
 * untouched. Returns [{ task, before, after }] for each task whose watch changed (before: a copy of the watch as it was), so the
 * caller can move the header the link stamped (lib/watch_attribution.js relabelWatchHeader).
 */
function applyBrowserChatGptOrigin(getState, snapshot) {
  const origin = snapshot?.chatgpt_conversation_origin;
  const cid = normalizeConversationId(snapshot?.conversation_id);
  if (snapshot?.provider !== 'chatgpt' || !cid || typeof origin !== 'string' || !/^[a-z_]{0,32}$/.test(origin)) return [];
  const changed = [];
  for (const project of getState().projects || []) {
    for (const task of project.tasks || []) {
      let first = null;
      for (const key of ['watch_tracking', 'paused_watch_tracking', 'completed_watch_tracking']) {
        const wt = task[key];
        if (!wt || wt.kind !== 'browser_chat' || wt.provider !== 'chatgpt' || (wt.surface && wt.surface !== 'chat')
          || normalizeConversationId(wt.conversation_id) !== cid || wt.chatgpt_conversation_origin === origin) continue;
        if (!first) first = { task, before: { ...wt }, after: wt };
        wt.chatgpt_conversation_origin = origin;
      }
      if (first) changed.push(first);
    }
  }
  return changed;
}

// The fields a bound watch holds as its session's Cowork watch (its route and its session's native turn identity).
const COWORK_WATCH_FIELDS = ['surface', 'chat_conversation_id', 'native_turn_id', 'native_turn_sequence', 'native_sequence', 'native_state',
  'native_request_id', 'native_terminal_event_id'];
function withoutCoworkWatchFields(wt) {
  const out = { ...wt };
  for (const key of COWORK_WATCH_FIELDS) delete out[key];
  return out;
}
// The task title the session's own reads gave a watch leaves with its binding (lib/browser_native_title.js binding key).
function withdrawCoworkTitle(task, session) {
  const old = task.browser_native_title;
  let binding = null;
  try { binding = JSON.parse(old?.binding || 'null'); } catch { binding = null; }
  if (!Array.isArray(binding) || binding[1] !== 'cowork' || binding[2] !== session) return;
  if (task.live_chat_title === old.text) task.live_chat_title = '';
  delete task.browser_native_title;
}

/** True when the ordinary /chat path's own finish of `wt` (done, or a cancel) is the session snapshot's settled turn. */
function ordinaryFinishedTurn(task, wt, snapshot) {
  const { NATIVE_CLOCK_TOLERANCE_MS } = require('./claude_web_recording');
  const started = Date.parse(snapshot.native_started_at || '');
  const finished = Date.parse((snapshot.native_state === 'cancelled' ? wt.clear_cancelled && wt.clear_cancelled_at : !wt.clear_cancelled && task.watch_finished?.at) || '');
  return ['done', 'cancelled'].includes(snapshot.native_state) && !!snapshot.native_turn_id && Number.isFinite(started) && Number.isFinite(finished)
    && finished >= started - NATIVE_CLOCK_TOLERANCE_MS;
}

/**
 * Mark any active or retained task binding for this conversation as stream-opted-in (§3.3). The
 * retained completed binding matters when a fast final body arrives just after the completion edge:
 * Full Thread still needs the explicit opt-in fact to backfill that exact associated generation.
 * This is the recorded LINKAGE fact the live-feed tier bump keys on (liveTierForWatch) — exactly
 * like cowork keying tier on `audit_path`. Idempotent; returns the number of bindings newly marked
 * so the caller can gate its storage.save().
 * @returns {number}
 */
function markBrowserChatStreamOptin(getState, provider, conversation_id) {
  const p = normalizeProvider(provider);
  const cid = normalizeConversationId(conversation_id);
  if (!p || !cid) return 0;
  let marked = 0;
  for (const project of getState().projects || []) {
    for (const task of project.tasks || []) {
      const candidates = [
        task.watch_tracking,
        task.paused_watch_tracking,
        task.completed_watch_tracking,
      ];
      for (const wt of candidates) {
        if (!wt || wt.kind !== 'browser_chat') continue;
        if (wt.provider !== p) continue;
        if (normalizeConversationId(wt.conversation_id) !== cid) continue;
        if (wt.stream_optin === true) continue;
        wt.stream_optin = true;
        marked += 1;
      }
    }
  }
  return marked;
}

/**
 * Overlay the model's own LIVE conversation title onto every LINKED task watching this conversation.
 * The source is the ChatGPT/Claude/Gemini auto-generated chat name, which arrives on each snapshot as
 * the browser tab's `document.title` (extensions/chat-watch/content-chatgpt.js) — no LLM/derived title
 * and no title_generation consumer is involved.
 *
 * CANONICAL LOCATION — a NEW task-level field `task.live_chat_title`. One canonical home (not also on
 * watch_tracking) to avoid drift, and TASK-level rather than wt-level because:
 *   1. the auto-header renders straight off the task object served by /api/state
 *      (public/app.js buildAgentHeader reads task.chat_title today) — a task field lands in that exact
 *      render path with no extra plumbing, and no live-feed payload change is needed;
 *   2. the value must outlive the watch — watch_tracking is nulled the moment the watch completes, but
 *      the last conversation name stays meaningful next to the persisted chat_title.
 *
 * PRECEDENCE — the write NEVER touches manual_title (the user's sacred bold title) and NEVER touches
 * chat_title (the one-shot seed written once at watch-link). It only writes live_chat_title; the client
 * resolves the header headline as  manual_title > live_chat_title > chat_title.
 *
 * PLACEHOLDER-SAFE + CHANGE-GATED — cleanBrowserChatTitle drops a bare "ChatGPT"/"New chat"/id/url to
 * '', so a placeholder snapshot writes nothing and can't clobber a real title. The write is skipped
 * when the cleaned title already matches what the task shows, so the /snapshot route (which fires every
 * few seconds) only counts — and only makes the caller storage.save()/broadcast — on a real change.
 *
 * Matches only ACTIVE `watch_tracking` (the "linked" set, exactly like markBrowserChatStreamOptin); a
 * completed task keeps its last-known live title frozen.
 *
 * [Lane 6 SEAM] If a `title_generation` rename event is ever tunneled (WS/SSE) it plugs in here: call
 * this same helper with the generated title as `rawTitle`. No other field/route/migration is needed —
 * the persist + broadcast + precedence machinery is already the one below.
 *
 * @returns {number} number of tasks whose live_chat_title actually changed
 */
function applyBrowserChatLiveTitle(getState, provider, conversation_id, rawTitle, opts = {}) {
  const p = normalizeProvider(provider);
  const cid = normalizeConversationId(conversation_id);
  if (!p || !cid) return 0;
  const cleaned = cleanBrowserChatTitle(rawTitle, { conversationId: cid, url: opts.url || '' });
  if (!cleaned) return 0;
  let changed = 0;
  for (const project of getState().projects || []) {
    for (const task of project.tasks || []) {
      const wt = task.watch_tracking;
      if (!wt || wt.kind !== 'browser_chat') continue;
      if (wt.provider !== p) continue;
      if (normalizeConversationId(wt.conversation_id) !== cid) continue;
      if ((task.live_chat_title || '') === cleaned) continue;
      task.live_chat_title = cleaned;
      changed += 1;
    }
  }
  return changed;
}

/**
 * Re-open a completed browser-chat watch when its conversation produces fresh activity (a follow-up
 * turn). Three guards keep post-completion housekeeping from flapping the task done→working:
 *   - `marker`: a terminal stream marker ([DONE]/message_stop/end_of_stream) never resumes — it is
 *     the end of the turn we just cleared. (Snapshot/DOM callers pass no marker.)
 *   - `marker`: a `task_status:*` marker never resumes either. These are deep-research in-flight
 *     housekeeping, and both providers emit them on IDLE tabs: claude's recurring status poll, and
 *     chatgpt's isolated `call_mcp` bursts on an idle DR conversation (observed live 2026-07-03,
 *     under the since-removed 240 s backstop: an idle chatgpt DR tab produced a task_status:active →
 *     task_completed cycle every ~15min — with a completed watch that would flap done→working→done forever). A research
 *     the user really restarted resumes via the DOM generating:true snapshot path instead.
 *   - `minQuietMsAfterDoneMs`: skip a task whose watch finished or was cancelled less than this many
 *     ms ago (`watch_finished.at` or the retained binding's `clear_cancelled_at`). Set for the stream
 *     path; left 0 for the DOM path,
 *     where a generating:true snapshot is authoritative.
 * @returns {number} number of tasks resumed
 */
function applyBrowserChatResume(getState, onResumeTask, provider, conversation_id, opts = {}) {
  const p = normalizeProvider(provider);
  const cid = normalizeConversationId(conversation_id);
  if (!p || !cid) return 0;
  if (isBrowserCowork({ provider: p, conversation_id: cid }) || isBrowserDesign({ provider: p, conversation_id: cid })) return 0; // native event reducer owns Cowork rearm
  const { marker = '', nowMs = Date.now(), minQuietMsAfterDoneMs = 0, tabId } = opts;
  // A turn-terminator marker can never start a new turn — block the whole resume.
  if (marker && TERMINAL_STREAM_MARKERS.has(marker)) return 0;
  // Deep-research in-flight housekeeping is not a new turn either (see doc above).
  if (marker && marker.startsWith('task_status:')) return 0;
  // A `stream_delta` is a mid-turn content heartbeat (realtime WS), not a new turn — it exists only
  // to feed the test harness's quiescence GT and must stay inert to the done→working resume path.
  if (marker === 'stream_delta') return 0;
  let resumed = 0;
  for (const project of getState().projects || []) {
    for (const task of project.tasks || []) {
      if (task.status === 'waiting') continue;
      const wt = task.completed_watch_tracking;
      if (!wt || wt.kind !== 'browser_chat') continue;
      if (wt.provider !== p) continue;
      if (normalizeConversationId(wt.conversation_id) !== cid) continue;
      if (Number.isInteger(tabId) && Number.isInteger(wt.tab_id) && wt.tab_id !== tabId) continue;
      // A cancellation deliberately has no watch_finished marker. Its retained
      // binding owns the equivalent clock; otherwise the same-turn stream tail
      // bypasses this guard and turns cancelled into working and then success.
      if (minQuietMsAfterDoneMs > 0) {
        const cancelled = wt.clear_cancelled === true;
        const finishedAt = Date.parse((cancelled ? wt.clear_cancelled_at : task.watch_finished?.at) || '');
        // An old/malformed cancelled binding supplies no elapsed-time evidence.
        // Keep stream resumption unproven; an observed DOM turn can still resume.
        if (cancelled && !Number.isFinite(finishedAt)) continue;
        if (Number.isFinite(finishedAt) && (nowMs - finishedAt) < minQuietMsAfterDoneMs) continue;
      }
      onResumeTask(task, wt);
      resumed += 1;
    }
  }
  return resumed;
}

module.exports = {
  VALID_PROVIDERS,
  normalizeProvider,
  normalizeConversationId,
  normalizeConversationId,
  isProvisionalBrowserChatId,
  normalizeStreamSignal,
  STREAM_SIGNAL_MARKERS,
  defaultBrowserChatTracking,
  normalizeBrowserChatTracking,
  parseChatUrl,
  createBrowserChatStore,
  shouldCompleteBrowserChatWatch,
  applyBrowserChatCompletion,
  applyBrowserChatResume,
  markBrowserChatStreamOptin,
  rebindBrowserChatToWorkspace,
  applyBrowserChatGptOrigin,
  cleanBrowserChatTitle,
  applyBrowserChatLiveTitle,
  TERMINAL_STREAM_MARKERS,
  BROWSER_CHAT_RESUME_QUIET_MS,
  GROK_CANCEL_CONFIRM_MS,
};
