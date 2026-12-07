'use strict';

// ChatGPT server conversations (desktop Chat and Work "In the cloud"): the pure lifecycle core. Its
// only inputs are app-log facts (lib/chatgpt_server_conversation_log.js) and catalog rows
// (lib/chatgpt_server_conversation_catalog.js), fed in time order; nothing here reads a clock, a file
// or the screen, so a recording of those inputs replays to the same states.
//
// Route (surface). A conversation's catalog row decides it: conversation_origin 'tpp' is Work in the
// cloud (surface chatgpt-work-cloud), no origin is Chat (surface chatgpt-chat), and any other origin
// is Unknown. Before the row exists (a first turn in flight) the log decides provisionally: the
// sending composer's owner routed to a `local-chatgpt:` session that the app prepared as a local Work
// session is a Work-tab send; otherwise Chat. A watch is bound to one surface, and a row or log fact
// that says otherwise reads Unknown (surface_mismatch), never Done under the wrong surface. Work local
// (local-chatgpt: sessions, app-server threads on the 'local' host) and Codex Cloud (/local/<id>,
// hostId durable) never reach this core: the log reader and the catalog reader refuse their shapes.
// Ownership: the row's account (hashed host_id) is adopted at first sight and must not change; the
// same id under two accounts is ambiguous (Unknown).
//
// Lifecycle (26.1013 evidence, ISSUE.md 2026-10-21):
//  - Working: a link is admitted only for a conversation whose turn is visibly in flight: a FIRST turn
//    (the app routed a new composer, `client-new-thread:`, to /c/<id> and the catalog has no settled row;
//    the turn starts at that route line), or a Work-tab FOLLOW-UP: every Work-tab send, follow-ups
//    included, writes `prepared local Work session route` for the conversation's own local session and
//    `canceled local Work session route` at its end (six of six turns on 2026-10-21, incl. a follow-up
//    and a stop), so a re-prepared session after a finished turn starts that conversation's next turn.
//    A Chat follow-up writes no attributable start in the app log; since 26.1016 (gap-fill GF-CH1,
//    2026-10-22) any client-sent turn, Chat or Work, rewrites the conversation's resume-token entry in the
//    app's state file (lib/chatgpt_server_conversation_projects.js) with a new turn id, about a second after
//    the send. A token for the conversation's own account whose turn id was not yet known when the last turn
//    finished, issued after the settled row's update time, starts that conversation's next turn (Working
//    until a settled row advances past it; after a Stop that wrote no row, from that Stop on: below). A
//    server-side wake-up writes no token (still Done again below).
//  - Done: a SETTLED catalog row (chatgpt_async_status NULL; a Chat row can be written mid-turn with
//    async status 3, live CH-B) appears, or its source_updated_at advances past the turn's baseline (the
//    server's own completion time, also when it is backfilled after Codex mode), or the app logs
//    `chatgpt_conversation_refetch_completed reason=explicit_update` for the id at or after the turn
//    start (Work cloud; a finished Chat turn writes none). reason=missed_messages (and every other
//    reason) is a background reconcile and never a completion.
//  - Cancelled (a Stop; 26.1013 evidence, docs/Maintenance/2026-10-21-chatgpt-server-conversation-mechanisms.md):
//    Work cloud: the turn's first two explicit_update refetches carry the same message count and complete
//    within STOP_PAIR_MS (WC-C 0.86 s, WC-M 0.32 s; every one of 20 finished Work turns wrote exactly one).
//    Because the second lands after the first, a Work completion is held Working for STOP_SETTLE_MS after
//    its first refetch (or after a refetch-less row was first seen) and becomes Done only if no pair
//    arrived. Chat: an explicit_update refetch (not the asyncStatus=4 wake code) at or after the turn start
//    whose completion is at least CHAT_STOP_LEAD_MS before the settled row's update time, or the turn's
//    first two explicit refetches carry the same message count within STOP_PAIR_MS (as Work cloud). Stops:
//    26.1013 completed 650–1015 ms before the row (CH-F, CH-J, CH-F-preserver, CH-C); 26.1016 319 ms before,
//    with a same-count pair 1.2 s apart (GF-CH4F 22:29:55.4/56.6, count 25). A FINISHED Chat turn wrote no
//    refetch on 26.1013, but on 26.1016 one can, completing 215–246 ms AFTER its row (GF-CH2, GF-CH3: turns
//    that scheduled a task), which is Done. (Local log clock vs server row clock: a skew beyond ~0.2 s with a
//    single refetch reads a stop as Done, never the reverse.)
//    A Chat turn during which the server pushed a conversation update (a tool changed the conversation
//    mid-turn: the scheduled-task tool's push at task creation, GF-CH2 21:22:04, GF-CH3 21:25:13, GF-CH4
//    21:50:32) ends with its explicit_update refetch completing at or after the row (GF-CH2 +215 ms,
//    GF-CH3 +246 ms, GF-CH4 +29.7 s); its row alone is not the completion, because the rename can write a
//    settled-looking row mid-turn (GF-CH4: async NULL at 21:51:12 while the reply streamed until 21:51:41;
//    served Done 26 s early before this rule). With no such refetch within CHAT_PUSHED_ROW_WAIT_MS of the
//    row, the row stands (a push for another conversation during the turn only delays Done). 26.1016.62342 writes no
//    such closing refetch (GF-NS1 2026-10-24 15:07:50, GF-CH27 20:55:51: both turns created a scheduled task, pushed at
//    its creation, and were served Done 120 s after their rows), but it writes the entry at the turn's end for a
//    conversation on screen (GF-NS1: Date 15:07:50 for the row at 15:07:50.379, the final answer in it). So, with the
//    conversation reader, the wait asks for that read (`read_wanted`) and a read fetched at or after the row whose tail
//    states this turn's final answer no later than END_SKEW_MS after the row (not interrupted, no card waiting) confirms
//    the row at once (pushedRowRead): the reply had finished when the row was written, which a mid-turn rename row
//    (GF-CH4, the reply streamed 29 s past it) cannot show. Any other read keeps the wait as before.
//    A Chat refetch with no row yet waits up to CHAT_ROW_WAIT_MS for the
//    row, then reads Done — unless the conversation read decides it (below). Residual (disclosed): an explicit refetch caused by re-showing the conversation
//    within about STOP_PAIR_MS of a Work finish (or completing more than CHAT_STOP_LEAD_MS before a Chat row) would read Cancelled;
//    none was seen. Ambiguity always resolves to Done, never Cancelled.
//  - Conversation reads (26.1016.62342, GF-CH16, 2026-10-24; Chat only, and only when the tracker has the app's HTTP
//    cache reader, `conversationReader`): the entry the turn's OWN explicit refetch wrote (fetched at or after it,
//    lib/chatgpt_server_conversation_cache.js conversationTail) decides two cases the log and catalog cannot:
//     * Needs input, a client-choice card: the reply was the routing card "Continue in ChatGPT Work" (Stay in Chat with
//       a countdown / Continue in Work). The app wrote a settled row and an idle explicit refetch exactly like a finished
//       turn or a stop: the refetch completed 51 ms AFTER the row in GF-CH16 (read as Done before this rule) and 369 ms
//       BEFORE it in GF-CH17 (09:56:10.900 vs 11.269, read as a stop: Cancelled). The entry that refetch wrote ends with
//       an unanswered assistant call to `local.handoff`. So a Chat turn with an idle explicit refetch of its own waits up
//       to CHAT_READ_WAIT_MS for that read BEFORE the stop and finish rules: a pending local.handoff call is Needs input
//       (question); any other read lets the rules below decide as before; no read decides as before after the wait. The
//       choice is a client-sent continuation (resume token: "Stay in Chat", GF-CH16 08:57:30, GF-CH17 09:56:25) that
//       starts the next turn as for any follow-up (GF-CH17's ran 2m12s and was Done at its row); a newer row or log
//       re-arm also ends it. Residual (disclosed): "Continue in Work" was not observed, so a card answered that way
//       stays Needs input until the conversation changes again.
//     * Cancelled, a Stop that wrote no row: 61520 wrote a stopped turn's row within ~3 s of its stop refetch; on 62342 a
//       Stop during a tool call (python sleep, GF-CH16 08:57:51.4) wrote none for 46.5 s, until the stopped call was torn
//       down server-side (08:58:38.18, message count unchanged). After CHAT_ROW_WAIT_MS with no row, the first idle
//       explicit refetch of the turn whose read shows no final answer since the turn's start (and no card) is Cancelled
//       at that refetch; a read with the final answer is Done, no read within CHAT_READ_WAIT_MS is Done (as before). The
//       stopped turn's late row (no message growth) is absorbed as that turn's own row, never a newer turn.
//     * A follow-up after such a Stop (26.1120.50957, live r2-chat-can-01..05, 2026-11-29): a stopped FIRST turn writes no
//       row at all until a later turn ends, so the conversation has none, and the link seeds no account. The follow-up's
//       resume token (1-2 s after its send, before any row) starts the next turn from the Stop on: issued after the Stop's
//       own time and the stopped turn's start + 1 s, not known when the Stop was decided (a token issued after the Stop is
//       a follow-up even when it was read during the row wait), for the account every token of the conversation names
//       when no row names one. The stopped turn still writes its own late row when the server tears down the tool call
//       the Stop interrupted: 58.9-61.6 s after that call started, wherever in the call the Stop fell (live: 61.4, 61.5,
//       61.6 s for Stops 15.4-18.0 s into a python call, 43.4-46.2 s after the stop refetch; 62342 GF-CH16 58.9 s, a Stop
//       12.4 s in, 46.5 s after it), often AFTER the follow-up's own row (follow-ups sent 16-32 s after the Stop finished in
//       2-5 s: 34.4-51.4 s after the call started), and only its update time marks it. So the Stop is carried onto the
//       follow-up with the start of that pending call, from the read that decided the Stop (this turn's latest tool row with
//       no reply; on 26.1120 the tail's last time too): a settled row LATE_STOP_ROW_CALL_MIN_MS..LATE_STOP_ROW_CALL_MAX_MS
//       after the call started is that late row; when the read shows no pending call (GF-CH16: the continuation after a
//       routing card is not in the turn facts), LATE_STOP_ROW_MIN_MS..LATE_STOP_ROW_MAX_MS after the Stop. After the
//       follow-up's Done that row is absorbed (served a second Done 25 s later before this rule). Before it, with no refetch
//       of the follow-up's own, the follow-up stays Working until a newer row lands (its own: Done there) for at most
//       LATE_STOP_ROW_WAIT_MS after the late row, then reads Done at it. With a refetch of its own, a row in the window may
//       still be the follow-up's own end, because the teardown writes inside the window too (live r3-chat-stop-01: a
//       follow-up sent 58.5 s into the stopped call; its own row, its refetch, the teardown row 183 ms after that refetch
//       and the teardown's idle refetch, 19 messages both, all 62.6-64.3 s after the call started; the core joined the
//       follow-up's own row to the baseline, took the teardown row for the follow-up's and read its refetch as a Stop:
//       Cancelled, and the follow-up's prompt and reply were never served). The conversation read decides (pushedRowRead):
//       one stating this turn's final answer by the first window row the turn saw (no later than END_SKEW_MS after it),
//       else by the current one, is Done at that row, the carry kept so a later window row is absorbed as the late row
//       (r3-chat-stop-01: Done at the follow-up's own row, the teardown row 651 ms later absorbed); until such a read, up to
//       CHAT_READ_WAIT_MS after the decision became pending (the window row seen with the turn's own refetch), the turn
//       waits (read_wanted); a read without the final answer, or none within the wait, lets the current window row join
//       the turn's baseline and the refetch rules decide (a Stop of the follow-up). A newer row outside the window is the
//       turn's own, the window row the late row, as before.
//       The teardown can also wake the conversation after the follow-up's Done (live r3-chat-stop-02: the row turned to async
//       status 4 62.6 s after the call started, with no refetch, and the core served a second Done on a new turn;
//       r3-chat-stop-01's teardown refetch came 1 s after its row with the follow-up's messages, more than the Stop's
//       count). A wake inside the carried Stop's late window (a refetch's completion or a catalog read, local log clock) is
//       that stopped turn's, never a newer turn: a refetch's count becomes the Done's (a later same-count refetch is no
//       growth) and each wake's time is consumed. The carry outlives its absorbed late row (marked absorbed, it holds no
//       later turn's row), so the same teardown's refetch after its row is consumed too. Growth seen by an explicit refetch
//       outside the window after a Done is still the log re-arm's, decided first.
//       Known limits (disclosed). Only python calls were observed: a late row outside the window (another tool, another
//       teardown time, or a Stop-relative fallback that misses it) is read as a row of the follow-up, so a follow-up still
//       running reads Done early at it and Done again at its own row (catalog re-arm), and one already Done reads Done a
//       second time; before this repair the board showed no Working and one late Done instead. A follow-up still running
//       LATE_STOP_ROW_WAIT_MS after the late row also reads Done early at it and again at its own row, and one whose own row
//       is the last row and lands inside the window reads Done LATE_STOP_ROW_WAIT_MS late. A follow-up sent within about a
//       second of the Stop (the token's iat is whole server seconds, the Stop's time the local log clock) is not seen, nor
//       is one whose token is read only after its row (that row is the Stop's own); one whose token is read during the
//       Stop's own row wait replaces the Cancelled in that same read, so the Stop itself is never served. The carried Stop
//       is not saved with the binding: after an Orchestra restart a follow-up still starts from its token (after the stopped
//       turn's start + 1 s: only that guard keeps the stopped turn's own token out, the Stop's time being unsaved), and its
//       late row is read as a row of the follow-up (the early or second Done above) and its teardown's wake re-arms (a
//       second Done). A follow-up sharing the window with the teardown whose read stays unavailable for CHAT_READ_WAIT_MS
//       is decided by the refetch rules with the window's row joined to its baseline, as before (r3-chat-stop-01 with no
//       read: Done at its own refetch once the wait ends), and its turn-end values then follow that baseline.
//    A refetch whose started line says the reply was still streaming (statusBefore other than idle) is never a card or
//    stop candidate. Without the cache reader (older recordings, injected test catalogs) nothing above changes.
//    A Chat conversation read from chatgpt.com (since 2026-11-30, with the Settings tab's ChatGPT box ticked: the tracker's
//    LIVE FOLLOW-UP READ) is fed the same way, but only once a follow-up has ended while its saved copy was still an
//    earlier turn's, so it decides none of the waits above (each ends before it is asked); a later decision gets from it
//    the read the app's own reload of the conversation would have given.
//  - Work-cloud conversation reads (26.1016.62342, GF-WC7, 2026-10-24): a Stop during a tool call wrote TWO idle explicit
//    refetches 0.9 s apart whose message counts DIFFER by one (6 then 7: the server appended a thoughts message with
//    finish_details { type interrupted, reason client_stopped } at 10:52:16.235, between them), so the 61520 same-count
//    pair rule read it as a finish and served Done; the entry the second refetch wrote shows the turn interrupted with
//    no final answer. A Work-cloud request_user_input card (GF-WC2, 61520) is logged exactly like a finish (the local
//    session route canceled, one idle explicit refetch, a settled row) while the app shows "Working… Waiting for your
//    answer"; the entry that refetch wrote holds the card with status 'pending' and no answer. So, when the tracker
//    reads the entries at decision time (`workCloudReads`, the live tracker with its cache reader; a replay only of a
//    recording whose reads say so), and also for the stop signature itself (a +1 pair) whenever reads can arrive, a
//    Work-cloud completion waits up to WORK_READ_WAIT_MS after its first idle explicit refetch for a decisive read taken
//    after that refetch (workReadVerdict): an outstanding card is Needs input (question; the answer is the next Work-tab
//    turn, as any follow-up, GF-WC2 22:51:38); the turn interrupted (client_stopped or no stated reason) with no final
//    answer after the interruption is Cancelled at its first refetch; a final answer decides as before (settle), and
//    keeps a same-count pair a finish when it was read before that pair is evaluated (decision-time reads only). The
//    61520 same-count pair itself never waits for a read. An undecided or missing read decides as before after the
//    wait; a read that cannot arrive (the entry missing or unreadable after the refetch) ends the wait at once.
//    Ambiguity still resolves to Done, never Cancelled.
//  - Re-arm: after Done, the row's updated_at advancing again by at least REARM_MIN_GAP_MS is a newer
//    finished turn (served Done again, with no Working: its start is not observable).
//    A server-side scheduled wake-up (WC-J Work cloud, CH-I Chat) is served Done again earlier, from its
//    explicit_update refetch: the message count grew past the last Done's, or, with no count known (Chat),
//    the refetch carried asyncStatus=4, or (26.1016, GF-CH3: count unchanged, asyncStatus null, catalog
//    row backfilled 8.5 min later) the refetch answered a server push (a pubsub frame at most PUSH_MS
//    before it), or the app applied a pushed update in place for the conversation (`message_update_applied`)
//    — these two on Chat only (a Work-cloud question card's countdown expiry pushes a same-count refetch),
//    or (GF-CH4: the pubsub socket reconnects about every 2 min; the wake's push was missed, no refetch line)
//    the catalog row's async status turned 4 after Done without its update time moving (observed here as a
//    transition from a non-4 value, so a restart that first sees 4 never re-arms).
//  - Done after a relaunch (Work cloud; live r2b-wc-quit-01, 26.1120.50957, 2026-11-29): the app quit during a turn and
//    relaunched as a new app run; the row, seen in progress (async 3), turned to async status 4 with the real title, and
//    the relaunched app ignored the update (update_ignored reason=conversation_not_loaded) and never refetched, so the
//    code-4 row never counted as settled (that needs an explicit refetch at or after it) and the turn stayed Working until
//    the ceiling. A Work-cloud row seen in progress for this conversation that leaves that code for another stated one,
//    updated after the turn's baseline, settles the turn (relaunchSettled: Done at it, with its title) when the app run
//    logging now is not the run that was logging when the turn began. So does a turn's first row of its own that is
//    never seen in progress but first appears with such a code, updated after the turn began (live r3-wc-quit-02,
//    2026-11-30: a Work-cloud first turn that wrote no local row before the quit, 41 s into it; the server ended it at
//    02:43:12.6 while the app was closed, and the relaunched app's first catalog read showed the row already at async
//    status 4 and it logged nothing for the conversation: the board stayed Working). The catalog read that showed the
//    change also logged it as an async-4 wake at its own local time, which can be long after the row's update time (the relaunched app wrote
//    its first rows 59.5 and 49.6 s late): that wake is this turn's end, consumed at the Done, never a newer turn. Chat, a
//    turn begun in the current run and the WC-J wake re-arm after Done are unchanged. Known limit (disclosed): the run a turn began in is the one this core saw logging
//    at the turn's start, so after an Orchestra restart that follows the relaunch the turn waits for a refetch as before.
//  - Unknown, never Working and never Done, when the turn has not completed and the source cannot see
//    a completion: the log is missing, the app is not running, the server-update subscription is
//    unmounted (the app is in Codex mode) or its state is unknown for the running app session, the
//    catalog is unreadable, or no completion arrived within HOLD_CEILING_MS. Source loss never
//    manufactures Working; once the source is back, a row backfilled meanwhile settles the turn.
//    The subscription is per window (26.1120.50957, 2026-11-29; lib/chatgpt_server_conversation_log.js): the run's is
//    mounted when its latest subscription line is a mount (the only rule for lines naming no renderer, every banked
//    recording), or when a renderer whose own latest line is a mount has logged a ChatGPT-conversation line of its own (a
//    /c/ route or a refetch) after the run's latest unmount (live: window 3 unmounted at 23:50:30 for Codex mode while
//    window 2 stayed in ChatGPT mode; the picker listed nothing and a new Chat conversation routed from window 2 at
//    23:53:29 could not be linked before this rule). Closing a ChatGPT-mode window logs no unmount (measured 2026-11-30
//    00:05Z), so a window's last mount alone proves nothing; no timer is added. Known limit (disclosed): a window closed
//    after it logged such a line keeps the run mounted until the next subscription line: a turn then reads Working where
//    Unknown is due, and the picker lists and a link is admitted although no window can see a completion.

const { FRESH_SKEW_MS, START_SKEW_MS, END_SKEW_MS, CLIENT_CHOICE_TOOLS, QUESTION_TOOL } = require('./chatgpt_server_conversation_cache');
const { appSession } = require('./chatgpt_server_conversation_log');

const SURFACE_CHAT = 'chatgpt-chat';
const SURFACE_WORK_CLOUD = 'chatgpt-work-cloud';
const SURFACES = new Set([SURFACE_CHAT, SURFACE_WORK_CLOUD]);
const WORK_CLOUD_ORIGIN = 'tpp';
const DONE_REASON = 'explicit_update';
// A Work-cloud deep task can run for a long time; past this an unfinished turn reads Unknown.
const HOLD_CEILING_MS = 4 * 60 * 60 * 1000;
// The refetch line and the catalog row of one completion land within about a second (probes WC1,
// WC3, WC4: 0.0–1.3 s); a row this close to a log Done is that same completion.
const ABSORB_MS = 30000;
const REARM_MIN_GAP_MS = 10000;
const STOP_PAIR_MS = 2000;
const STOP_SETTLE_MS = 3000;
const CHAT_STOP_LEAD_MS = 100;
// A refetch this soon after a pubsub conversation-update frame answers that push (observed 1–15 ms to the
// refetch start, ~0.3 s to its completion).
const PUSH_MS = 2000;
const CHAT_PUSHED_ROW_WAIT_MS = 120000;
const MAX_PUSHES = 64;
const CHAT_ROW_WAIT_MS = 5000;
// A Chat decision that needs the conversation read (header) waits this long after the turn's own refetch for a read
// fetched at or after it (the reader is rate-limited to one read per 5 s per conversation and runs on the next poll).
const CHAT_READ_WAIT_MS = 15000;
// A Work-cloud completion waits this long after its first idle explicit refetch for a decisive read (header). The entry
// is written by that refetch itself; the tracker re-reads about every second while a decision waits.
const WORK_READ_WAIT_MS = 8000;
// The late row of a Stop that wrote no row (header) lands this long after the stopped turn's pending tool call started
// (python: 58.9-61.6 s; the follow-up rows came 34.4-51.4 s after it), or, when the Stop's read shows no pending call,
// this long after the stop refetch (43.4-46.5 s; follow-up rows 18.5-33.4 s). A follow-up's completion candidate inside
// the window waits at most LATE_STOP_ROW_WAIT_MS for a newer row (as CHAT_PUSHED_ROW_WAIT_MS for a pushed row).
const LATE_STOP_ROW_CALL_MIN_MS = 55000;
const LATE_STOP_ROW_CALL_MAX_MS = 70000;
const LATE_STOP_ROW_MIN_MS = 35000;
const LATE_STOP_ROW_MAX_MS = 60000;
const LATE_STOP_ROW_WAIT_MS = 120000;
// A read failure after the refetch that no re-read will cure (a torn read, conversation_cache_malformed, is retried).
const READ_UNAVAILABLE = new Set(['conversation_cache_missing', 'conversation_cache_unreadable', 'conversation_cache_oversized',
  'conversation_cache_foreign', 'conversation_cache_not_ok']);
// The stop reasons a Work-cloud interruption may state (GF-WC7: client_stopped); another stated reason is no Stop.
const STOP_REASONS = new Set(['', 'client_stopped']);
// A refetch_started line belongs to the completed line of the same refetch within this window (observed 0.25-1.9 s).
const REFETCH_PAIR_MS = 10000;
const IDLE = 'idle';
const MAX_CONVERSATIONS = 500;
const MAX_MARKS = 16;
const MAX_LOCAL = 64;
const MAX_TRACES = 16;

const turnIdFor = (id, startedMs) => `chatgpt:${id}:${startedMs}`;
// The app run (session) of an app identity, '' when none is known.
const runOf = app => (app ? appSession(app) : '');

/**
 * Whether a catalog row records a finished turn (26.1013 live evidence):
 *  - async status NULL: every ordinary Work-cloud and Chat completion row;
 *  - async status 3: IN PROGRESS (CH-B: a mid-turn Chat row, placeholder title "New chat", updated at
 *    the user message time) — never settled;
 *  - any other code (4 after a server-side scheduled wake-up, WC-J): settled only when the app's own
 *    explicit_update refetch for the conversation completed at or after the row's update time (WC-J:
 *    refetch asyncStatus=4 mapping 12→13 at 23:19:57.25 for a row updated 23:19:56.186).
 * The update time is NOT compared with the turn start: the first-turn route line can lag the send by
 * ~9 s (CH-A). Residual (disclosed): a mid-turn row with no async status would read as Done; none seen.
 */
const IN_PROGRESS_ASYNC = 3;
const WAKE_ASYNC = '4';
function settled(row, item = null) {
  if (!row) return false;
  if (row.async_status === null || row.async_status === undefined) return true;
  if (row.async_status === IN_PROGRESS_ASYNC) return false;
  return !!item && item.explicit.some(at => at >= row.updated_ms - 2000);
}

function surfaceForOrigin(origin) {
  if (origin === WORK_CLOUD_ORIGIN) return SURFACE_WORK_CLOUD;
  if (!origin) return SURFACE_CHAT;
  return '';
}

function createChatGptServerCore(options = {}) {
  const holdCeilingMs = options.holdCeilingMs ?? HOLD_CEILING_MS;
  const rearmMinGapMs = options.rearmMinGapMs ?? REARM_MIN_GAP_MS;
  // Whether conversation reads (the app's HTTP-cache entry, ingestConversation) can arrive: the live tracker with its
  // cache reader, or a replay of a recording that captured them. Off, the read-dependent Chat rules never wait.
  const conversationReader = options.conversationReader === true;
  // Whether those reads are taken when a Work-cloud decision asks for them (the live tracker since GF-WC7; a replay of
  // a recording whose reads carry that marker). A capture whose tracker read only after a terminal state cannot replay
  // a wait on every Work-cloud completion (header).
  const workCloudReads = conversationReader && options.workCloudReads === true;
  const conversations = new Map();
  const workLocal = new Map();
  const ownerLocal = new Map();
  // local-chatgpt session → the server conversation it routed to (a Work-tab conversation keeps its
  // local session: a follow-up re-prepares the SAME id, live WC-D).
  const localConversation = new Map();
  const watches = new Map();
  let rows = new Map();
  let projectNames = new Map();
  let logStatus = { available: false, error: 'app_log_not_read', app: '', app_running: null };
  let catalogStatus = { available: false, error: 'catalog_not_read' };
  let subscription = null;
  // Per app run and renderer (header): the renderer's own latest subscription line, its latest ChatGPT-conversation line
  // (a /c/ route or a refetch it logged), and each run's latest unmount line.
  const rendererSubscriptions = new Map();
  const rendererLines = new Map();
  const runUnmounts = new Map();
  // Which app run was logging from when, on the core's clock (a relaunch settle, header): [from, run], oldest first.
  const runs = [];
  let clock = -Infinity;
  let lastPush = -Infinity;
  const pushes = [];

  function entry(id, at) {
    let item = conversations.get(id);
    if (!item) {
      item = { id, first_route_ms: 0, new_thread_ms: 0, last_route_ms: 0, work_hint: false,
        explicit: [], background: [], work_starts: [], mappings: new Map(), wake_refetches: [], pushed: [], traces: new Map(),
        async_last: undefined, async_wakes: [], async_progress_ms: 0, row_codes: [], refetch_status: [], read: null, read_error: null };
      conversations.set(id, item);
      if (conversations.size > MAX_CONVERSATIONS) {
        const oldest = [...conversations.values()].filter(c => !watches.has(c.id))
          .sort((a, b) => a.last_route_ms - b.last_route_ms)[0];
        if (oldest) conversations.delete(oldest.id);
      }
    }
    return item;
  }

  function mark(list, at) {
    if (list.includes(at)) return;
    list.push(at);
    list.sort((a, b) => a - b);
    if (list.length > MAX_MARKS) list.shift();
  }

  function bounded(map, key, value) {
    map.delete(key);
    map.set(key, value);
    while (map.size > MAX_LOCAL) map.delete(map.keys().next().value);
  }

  // A renderer's state key within its app run (a fact with no renderer has none).
  const rendererKey = fact => (Number.isSafeInteger(fact.renderer) && fact.renderer >= 0 ? `${runOf(fact.app)}\n${fact.renderer}` : '');

  function applyFact(fact) {
    if (!fact || !Number.isFinite(fact.at)) return;
    clock = Math.max(clock, fact.at);
    const key = rendererKey(fact);
    // A ChatGPT-conversation line the renderer logged itself: it was showing ChatGPT mode then (header).
    if (key && (fact.kind === 'route' || fact.kind === 'refetch_started' || fact.kind === 'refetch_completed' || fact.kind === 'renderer_line')) {
      bounded(rendererLines, key, Math.max(rendererLines.get(key) ?? -Infinity, fact.at));
    }
    if (fact.kind === 'subscription') {
      if (!subscription || fact.at >= subscription.at) subscription = { mounted: fact.mounted === true, at: fact.at, app: fact.app || '' };
      if (fact.mounted !== true) bounded(runUnmounts, runOf(fact.app), Math.max(runUnmounts.get(runOf(fact.app)) ?? -Infinity, fact.at));
      if (key && !(rendererSubscriptions.get(key)?.at > fact.at)) bounded(rendererSubscriptions, key, { mounted: fact.mounted === true, at: fact.at });
    } else if (fact.kind === 'push') {
      lastPush = Math.max(lastPush, fact.at);
      if (!pushes.includes(fact.at)) {
        pushes.push(fact.at);
        pushes.sort((a, b) => a - b);
        if (pushes.length > MAX_PUSHES) pushes.shift();
      }
    } else if (fact.kind === 'update_applied') {
      mark(entry(fact.id, fact.at).pushed, fact.at);
    } else if (fact.kind === 'work_prepared') {
      bounded(workLocal, fact.local, fact.at);
      // A Work-tab send in a conversation whose local session is known: that turn's start (follow-ups).
      const known = localConversation.get(fact.local);
      if (known && conversations.has(known)) mark(conversations.get(known).work_starts, fact.at);
    } else if (fact.kind === 'local_route') {
      bounded(ownerLocal, fact.owner, fact.local);
    } else if (fact.kind === 'route') {
      const item = entry(fact.id, fact.at);
      item.first_route_ms = item.first_route_ms ? Math.min(item.first_route_ms, fact.at) : fact.at;
      item.last_route_ms = Math.max(item.last_route_ms, fact.at);
      if (fact.project) item.project = fact.project;
      if (fact.new_thread) {
        item.new_thread_ms = item.new_thread_ms ? Math.min(item.new_thread_ms, fact.at) : fact.at;
        const local = ownerLocal.get(fact.owner);
        if (local && workLocal.has(local)) {
          item.work_hint = true;
          bounded(localConversation, local, item.id);
        }
      }
    } else if (fact.kind === 'refetch_started') {
      // Only the stream state matters (header): an explicit refetch that began while the reply still streamed.
      if (fact.reason === DONE_REASON && typeof fact.status_before === 'string' && fact.status_before) {
        const item = entry(fact.id, fact.at);
        if (!item.refetch_status.some(([at]) => at === fact.at)) {
          item.refetch_status.push([fact.at, fact.status_before]);
          item.refetch_status.sort((a, b) => a[0] - b[0]);
          if (item.refetch_status.length > MAX_MARKS) item.refetch_status.shift();
        }
      }
    } else if (fact.kind === 'refetch_completed') {
      const item = entry(fact.id, fact.at);
      // asyncStatus=3 is IN PROGRESS (as on the catalog row): a mid-turn refetch (26.1016 GF-WC1 22:21:17,
      // count 8, the turn ended 14 s later with asyncStatus null and count 9) is never a completion.
      if (fact.reason === DONE_REASON && String(fact.async_status) === String(IN_PROGRESS_ASYNC)) {
        mark(item.background, fact.at);
        return;
      }
      mark(fact.reason === DONE_REASON ? item.explicit : item.background, fact.at);
      // The conversation's message count after each explicit refetch (a new server-side turn grows it).
      if (fact.reason === DONE_REASON && Number.isInteger(fact.mapping_size)) {
        item.mappings.set(fact.at, fact.mapping_size);
        if (item.mappings.size > MAX_MARKS) item.mappings.delete(item.mappings.keys().next().value);
      }
      // asyncStatus=4 on an explicit refetch marked both observed server-side scheduled wake-ups (WC-J
      // Work cloud, CH-I Chat); every ordinary completion refetch carried null.
      if (fact.reason === DONE_REASON && String(fact.async_status) === WAKE_ASYNC) mark(item.wake_refetches, fact.at);
      // An explicit refetch answering a server push (the push line itself names no conversation).
      if (fact.reason === DONE_REASON && fact.at - lastPush >= 0 && fact.at - lastPush <= PUSH_MS) mark(item.pushed, fact.at);
    }
  }

  // The one chatgpt-host row for an id, or why there is not exactly one.
  function rowFor(id) {
    const list = rows.get(id) || [];
    if (!list.length) return { row: null };
    const accounts = new Set(list.map(row => row.account_sha256));
    if (accounts.size > 1) return { row: null, error: 'ambiguous_account' };
    return { row: list.reduce((a, b) => (b.updated_ms > a.updated_ms ? b : a)) };
  }

  // The conversation's ChatGPT project: the catalog row's project_id, else the /g/<project>/c/ route.
  function projectOf(id) {
    return rowFor(id).row?.project_id || conversations.get(id)?.project || '';
  }

  // The message count known at or before a time (from explicit refetches), or undefined.
  function mappingAt(item, at) {
    let best;
    for (const [when, size] of item?.mappings || []) if (when <= at + 2000) best = size;
    return best;
  }

  // A client-sent turn after the conversation's last finished turn, from its resume-token entries: same
  // account as the conversation, a turn id not known when that turn finished, issued after the settled
  // row's update time (both server clocks; a token issued in the same second is left to the catalog re-arm).
  function tokenStart(item, account, after, known) {
    if (!item || !account) return null;
    let best = null;
    for (const [trace, token] of item.traces) {
      if (token.account_sha256 !== account || (known && known.has(trace)) || token.started_ms <= after) continue;
      if (!best || token.started_ms < best.started_ms) best = { trace, ...token };
    }
    return best;
  }

  // The account every resume token of the conversation names, or '' (none, or two: ambiguous). Only for a conversation
  // no catalog row names yet (a stopped first turn on 26.1120, header); a row's account always wins.
  function tokenAccount(item) {
    const accounts = new Set([...(item?.traces?.values() || [])].map(token => token.account_sha256 || ''));
    return accounts.size === 1 ? [...accounts][0] : '';
  }

  // The start of the stopped turn's pending tool call in the read that decided a Stop (header): this turn's latest tool
  // row with no reply, in the turn facts of this turn's user message (readVerdict's lower bound); 0 when none is known.
  function pendingCallStart(memory, item) {
    const lower = Math.max(memory.baseline_updated_ms || 0, (memory.turn_started_ms || 0) - START_SKEW_MS);
    const current = (item?.read?.turns || []).filter(turn => turn?.user_ms >= lower).at(-1);
    const call = (Array.isArray(current?.tools) ? current.tools : []).filter(tool => tool?.status === 'pending' && Number(tool.at) > 0).at(-1);
    return call ? Number(call.at) : 0;
  }

  // Whether a time is inside the late window of the Stop the current turn carries (header): after that Stop's pending
  // tool call started, or, with none known, after the Stop (a row's update time on the server clock, a refetch or a
  // wake on the local log clock, against the read's server times or the stop refetch's local log time; the clocks'
  // skew is well under a second against a 15 s window). lateStopWindow: whether a settled row may be its late row.
  function inLateStopWindow(carry, ms) {
    if (carry.call_ms > 0) {
      const sinceCall = ms - carry.call_ms;
      return sinceCall >= LATE_STOP_ROW_CALL_MIN_MS && sinceCall <= LATE_STOP_ROW_CALL_MAX_MS;
    }
    const after = ms - carry.at;
    return after >= LATE_STOP_ROW_MIN_MS && after <= LATE_STOP_ROW_MAX_MS;
  }
  const lateStopWindow = (carry, row) => inLateStopWindow(carry, row.updated_ms);

  function logSurface(item) {
    return item?.work_hint ? SURFACE_WORK_CLOUD : SURFACE_CHAT;
  }

  // A Work-cloud turn the app was relaunched during (header, r2b-wc-quit-01, r3-wc-quit-02): its row, seen in progress
  // (async 3) for this conversation, has left that code for another stated one (4) with a newer update time after the
  // turn's baseline, or, never seen in progress, first appeared with such a code; and the app run logging now is not the
  // run that was logging when the turn began. The relaunched app has not loaded the conversation, so no refetch will
  // ever settle that row (`settled`): the row itself is the turn's end.
  function relaunchSettled(memory, item, row) {
    const code = row?.async_status;
    const stated = value => value !== null && value !== undefined && value !== IN_PROGRESS_ASYNC;
    if (memory?.surface !== SURFACE_WORK_CLOUD || !stated(code)) return false;
    const baseline = memory.baseline_updated_ms || 0;
    // Seen in progress during this turn, and since left that code (r2b-wc-quit-01).
    const left = item?.async_progress_ms > baseline && row.updated_ms > item.async_progress_ms;
    // Or the turn's first row of its own (the first newer than its baseline) already carried a stated code when first
    // seen, updated after the turn began (r3-wc-quit-02: a first turn that wrote no local row before the quit, which the
    // server ended while the app was closed). A first sighting in progress is the case above, which needs a newer update time.
    const first = (item?.row_codes || []).find(([at]) => at > baseline);
    const appeared = !!first && stated(first[1]) && row.updated_ms >= first[0] && row.updated_ms > (memory.turn_started_ms || 0);
    return (left || appeared) && !!runAt(memory.turn_started_ms) && !!logStatus.app && runOf(logStatus.app) !== runAt(memory.turn_started_ms);
  }
  // The app run logging at a time: the latest one seen logging from then or earlier (the earliest one this core knows for
  // an earlier time, so a turn begun before this core read any log never reads as relaunched).
  function runAt(ms) {
    let found = runs[0]?.[1] || '';
    for (const [from, run] of runs) if (from <= ms) found = run;
    return found;
  }
  const rowSettled = (memory, item, row) => settled(row, item) || relaunchSettled(memory, item, row);

  // Whether a window of the app run still shows ChatGPT mode although the run's latest subscription line is an unmount
  // (header): a renderer whose own latest subscription line is a mount has logged a ChatGPT-conversation line of its own
  // after the run's latest unmount. A closed window logs nothing after it closed, so it can never qualify.
  function rendererMounted(run) {
    const unmounted = runUnmounts.get(run) ?? -Infinity;
    for (const [key, state] of rendererSubscriptions) {
      if (state.mounted && key.startsWith(`${run}\n`) && (rendererLines.get(key) ?? -Infinity) > unmounted) return true;
    }
    return false;
  }

  function sourceGap(memory) {
    if (!logStatus.available) return logStatus.error || 'app_log_unavailable';
    if (logStatus.app_running === false) return 'app_not_running';
    if (!catalogStatus.available) return catalogStatus.error || 'catalog_unavailable';
    // The subscription state is the app RUN's (the app session, lib/chatgpt_server_conversation_log.js): a line a
    // previous run wrote says nothing about the restarted app, which may sit in Codex mode. Another process of the
    // same run writing last is the same app (26.1120.50957: compared as whole identities, the utility process's
    // writes discarded the running app's state and served Unknown inside Working turns).
    if (!subscription || (logStatus.app && subscription.app && appSession(subscription.app) !== appSession(logStatus.app))) {
      return 'subscription_state_unknown';
    }
    if (!subscription.mounted && !rendererMounted(runOf(subscription.app))) return 'chatgpt_mode_unmounted';
    if (memory && Number.isFinite(memory.turn_started_ms) && clock - memory.turn_started_ms > holdCeilingMs) {
      return 'no_completion_within_ceiling';
    }
    return '';
  }

  // Whether an explicit refetch (completed at `at`) began with nothing streaming: its started line says idle, or no
  // started line with a stream state is known (older recordings, a rotated log).
  function idleRefetch(item, at) {
    const start = (item?.refetch_status || []).filter(([when]) => when <= at && at - when <= REFETCH_PAIR_MS).at(-1);
    return !start || start[1] === IDLE;
  }

  // What the conversation's latest read says about the current turn for a decision at `after` (the turn's own
  // explicit refetch): `fresh` = fetched at or after that refetch (the entry it wrote; whole-second Date header);
  // `card` = an unanswered client-choice call of this turn ends the conversation; `final` = the turn's final answer
  // exists. A read decoded before the tail existed (older recordings) is judged from its per-turn facts (the
  // continuation after a card is not in them).
  function readVerdict(memory, item, after) {
    const read = item?.read;
    if (!read || !(read.fetched_ms >= after - FRESH_SKEW_MS)) return { fresh: false, card: null, final: false };
    const lower = Math.max(memory.baseline_updated_ms || 0, (memory.turn_started_ms || 0) - START_SKEW_MS);
    if (read.tail) {
      const call = read.tail.client_call;
      // A final answer of this turn (0 is none; a replay's relative clock can put `lower` at 0), as workReadVerdict.
      const finalMs = Number(read.tail.final_ms) > 0 ? Number(read.tail.final_ms) : 0;
      const card = call && CLIENT_CHOICE_TOOLS.has(call.name) && call.at >= lower && !(finalMs > 0 && finalMs >= call.at) ? call : null;
      return { fresh: true, card, final: finalMs > 0 && finalMs >= lower };
    }
    const turns = read.turns || [];
    const final = turns.some(turn => turn?.final && turn.final.at >= lower);
    const current = turns.filter(turn => turn?.user_ms >= lower).at(-1);
    const call = current && !current.final ? (current.tools || []).at(-1) : null;
    const card = call && CLIENT_CHOICE_TOOLS.has(call.name) && call.status === 'pending' && call.at >= lower ? { name: call.name, at: call.at } : null;
    return { fresh: true, card, final };
  }

  // A pushed Chat turn's row confirmed by the entry written at the turn's end (header, 26.1016.62342 GF-NS1/GF-CH27): the
  // latest read was fetched at or after the row (whole-second Date header), its tail is this turn's (its user message
  // after the previous completion and within START_SKEW_MS of the turn start) and states this turn's final answer no
  // later than END_SKEW_MS after the row, with no interruption, no client-choice call and no open card in it.
  function pushedRowRead(memory, item, row) {
    const read = item?.read;
    const tail = read?.tail;
    if (!tail || !(read.fetched_ms >= row.updated_ms - FRESH_SKEW_MS)) return false;
    const lower = Math.max(memory.baseline_updated_ms || 0, (memory.turn_started_ms || 0) - START_SKEW_MS);
    const finalMs = Number(tail.final_ms) > 0 ? Number(tail.final_ms) : 0;
    const question = tail.question && typeof tail.question === 'object' ? tail.question : null;
    return Number(tail.user_ms) > 0 && tail.user_ms >= lower && finalMs > 0 && finalMs >= lower
      && finalMs <= row.updated_ms + END_SKEW_MS && tail.interrupted !== true && !tail.client_call
      && !(question && question.status === 'pending' && !(question.answered_ms > 0));
  }

  // Work cloud (header): what the conversation's latest read says about the current turn for a decision anchored at
  // the turn's first idle explicit refetch (`anchor`). Fresh = read after that refetch completed (both local clocks) and
  // not written before it (the entry's own Date, whole seconds). Decisive verdicts: `card` (an outstanding
  // request_user_input card of this turn: status 'pending', no answer, no final answer after it), `stopped` (an
  // interruption of this turn with no final answer after it) or `final` (a final answer, not interrupted after it).
  // `unavailable`: the latest read attempt after the anchor failed in a way no re-read cures.
  function workReadVerdict(memory, item, anchor) {
    const failure = item?.read_error;
    const unavailable = !!failure && failure.at >= anchor && READ_UNAVAILABLE.has(failure.error);
    const read = item?.read;
    if (!read || !(read.at >= anchor) || !(read.fetched_ms >= anchor - FRESH_SKEW_MS)) return { fresh: false, unavailable };
    const lower = Math.max(memory.baseline_updated_ms || 0, (memory.turn_started_ms || 0) - START_SKEW_MS);
    const tail = read.tail;
    if (!tail) {
      // A read decoded before the tail existed (older recordings): its per-turn facts state a final answer only.
      const current = (read.turns || []).filter(turn => turn?.user_ms >= lower).at(-1);
      return { fresh: true, unavailable, card: null, stopped: false, final: !!(current?.final && current.final.at >= lower) };
    }
    // A final answer of this turn (0 is none; a replay's relative clock can put `lower` at 0).
    const finalMs = Number(tail.final_ms) > 0 ? Number(tail.final_ms) : 0;
    const hasFinal = finalMs > 0 && finalMs >= lower;
    const question = tail.question && typeof tail.question === 'object' ? tail.question : null;
    const card = question && question.at > 0 && question.at >= lower && question.status === 'pending' && !(question.answered_ms > 0)
      && !(finalMs >= question.at) ? { name: QUESTION_TOOL, at: question.at } : null;
    // An older tail states only the flag: the interruption is then any in the tail, with no final answer since the start.
    const interruptedMs = Number.isFinite(tail.interrupted_ms) ? tail.interrupted_ms : null;
    const stopped = tail.interrupted === true && STOP_REASONS.has(typeof tail.interrupted_reason === 'string' ? tail.interrupted_reason : '')
      && (interruptedMs === null ? !hasFinal : interruptedMs > 0 && interruptedMs >= lower && !(finalMs > interruptedMs));
    return { fresh: true, unavailable, card, stopped, final: !stopped && hasFinal };
  }

  function result(memory, state, reason, extra = {}) {
    const { row } = rowFor(memory.id);
    const projectId = projectOf(memory.id);
    memory.result = { thread_id: memory.id, state, reason, surface: memory.surface,
      project_id: projectId, project_name: projectNames.get(projectId) || '',
      turn_id: memory.turn_id, turn_started_ms: memory.turn_started_ms,
      baseline_updated_ms: memory.baseline_updated_ms, done_updated_ms: memory.done?.updated_ms || 0,
      // An in-progress row carries the placeholder title ("New chat" in CH-B); only a settled row's is served.
      title: row && memory.account_sha256 === row.account_sha256 && rowSettled(memory, conversations.get(memory.id), row) ? row.title : memory.title || '',
      created_ms: row?.created_ms || 0, completed_ms: 0, evidence: 'none',
      account_sha256: memory.account_sha256 || '', origin: row ? row.origin : '',
      async_status: row ? row.async_status : null,
      // The open card of a Needs input turn (the client-choice tool, or the Work-cloud request_user_input card), for the
      // snapshot's gate, and the time its own refetch decided it (gate_at: the turn-end selection's anchor).
      gate: state === 'needs_input' && memory.done?.card ? { kind: 'question', card: memory.done.card } : null,
      ...(state === 'needs_input' && memory.done?.card ? { gate_at: memory.done.at || 0 } : {}),
      // A decision waits on the conversation read: the tracker re-reads the bound conversation's cache entry.
      read_wanted: !!memory.read_wanted, ...extra };
    if (memory.result.title) memory.title = memory.result.title;
    return memory.result;
  }

  // Commit a finished turn as Done (the pre-existing evidence order: a settled row, else the refetch).
  // The turn ids known at a commit; a Stop that wrote no row knows only those issued by its own time (header: a follow-up
  // sent during its row wait is read before the Stop is decided).
  function knownTraces(item, before = Infinity) {
    return new Set([...(item?.traces || [])].filter(([, token]) => token.started_ms <= before).map(([trace]) => trace));
  }

  function commitDone(memory, item, rowDone, explicit) {
    memory.settle = null;
    memory.known_traces = knownTraces(item);
    if (rowDone) {
      memory.done = { turn_id: memory.turn_id, at: rowDone.updated_ms, updated_ms: rowDone.updated_ms, evidence: 'catalog',
        reason: 'catalog_updated' };
      // A relaunch-settled row (header): the async-4 wake its catalog read logged is this turn's own end, never a newer turn,
      // however long after the row's update time the relaunched app wrote it.
      if (!settled(rowDone, item) && relaunchSettled(memory, item, rowDone)) memory.done.consumed = [...(item?.async_wakes || [])];
      return result(memory, 'done', 'catalog_updated', { evidence: 'catalog', completed_ms: rowDone.updated_ms });
    }
    memory.done = { turn_id: memory.turn_id, at: explicit, updated_ms: 0, evidence: 'log', reason: 'explicit_update_refetch',
      mapping: item?.mappings.get(explicit) };
    return result(memory, 'done', 'explicit_update_refetch', { evidence: 'log', completed_ms: explicit });
  }

  function commitCancelled(memory, item, at, rowDone, reason, evidence = 'log') {
    memory.settle = null;
    memory.known_traces = knownTraces(item, reason === 'stop_refetch_no_row' ? at : Infinity);
    memory.done = { turn_id: memory.turn_id, at, updated_ms: rowDone ? rowDone.updated_ms : 0, evidence, reason,
      mapping: item?.mappings.get(at), cancelled: true };
    return result(memory, 'cancelled', reason, { evidence, completed_ms: at });
  }

  // A client-choice card ends the reply and waits for the user (header): Needs input until the next turn starts (the
  // choice's continuation) or the conversation re-arms. Not a completion: no completed time is served.
  function commitNeedsInput(memory, item, at, rowDone, card, reason = 'handoff_card') {
    memory.settle = null;
    memory.known_traces = knownTraces(item);
    memory.done = { turn_id: memory.turn_id, at, updated_ms: rowDone ? rowDone.updated_ms : 0, evidence: 'log_cache',
      reason, mapping: item?.mappings.get(at), needs_input: true, card: card.name };
    return result(memory, 'needs_input', reason, { evidence: 'log_cache', completed_ms: 0 });
  }

  // A finished turn: Cancelled on the stop signature of its surface, Done otherwise; null while a Work
  // completion is still inside its settle window (or a Chat refetch waits for its row).
  function finishTurn(memory, item, rowDone, explicit) {
    const started = memory.turn_started_ms;
    const own = Number.isFinite(started) ? (item?.explicit || []).filter(at => at >= started && !item.wake_refetches.includes(at)) : [];
    if (memory.surface === SURFACE_CHAT) {
      // The conversation read first (header): the turn's first idle explicit refetch wrote the entry that tells a
      // client-choice card from a finish or a stop. A card's refetch completed 51 ms AFTER its row (GF-CH16) or 369 ms
      // BEFORE it (GF-CH17, which the stop rule below read as Cancelled), so the card is decided before either rule;
      // every Chat decision with such a refetch waits up to CHAT_READ_WAIT_MS for that read.
      const idleOwn = conversationReader ? own.filter(at => idleRefetch(item, at)) : [];
      const verdict = idleOwn.length ? readVerdict(memory, item, idleOwn[0]) : null;
      if (verdict?.card) return commitNeedsInput(memory, item, idleOwn[0], rowDone, verdict.card);
      if (verdict && !verdict.fresh && clock < idleOwn[0] + CHAT_READ_WAIT_MS) { memory.read_wanted = true; return null; }
      const paired = own.length >= 2 && own[1] - own[0] <= STOP_PAIR_MS && Number.isInteger(item.mappings.get(own[0]))
        && item.mappings.get(own[0]) === item.mappings.get(own[1]) ? own[0] : undefined;
      const stopAt = rowDone ? (own.find(at => at <= rowDone.updated_ms - CHAT_STOP_LEAD_MS) ?? paired) : undefined;
      if (rowDone && stopAt !== undefined) return commitCancelled(memory, item, stopAt, rowDone, 'stop_refetch');
      const pushedIn = rowDone && Number.isFinite(started) && pushes.some(at => at >= started && at <= Math.max(rowDone.updated_ms, clock));
      if (rowDone && pushedIn) {
        const end = own.find(at => at >= rowDone.updated_ms - CHAT_STOP_LEAD_MS);
        if (end !== undefined) {
          memory.settle = null;
          memory.known_traces = knownTraces(item);
          memory.done = { turn_id: memory.turn_id, at: end, updated_ms: rowDone.updated_ms, completed_ms: end, evidence: 'log',
            reason: 'explicit_update_refetch', mapping: item?.mappings.get(end) };
          return result(memory, 'done', 'explicit_update_refetch', { evidence: 'log', completed_ms: end });
        }
        // 62342 writes no closing refetch (header): the entry written at the turn's end confirms the row; the wait asks for it.
        if (conversationReader && pushedRowRead(memory, item, rowDone)) return commitDone(memory, item, rowDone, explicit);
        if (clock < rowDone.updated_ms + CHAT_PUSHED_ROW_WAIT_MS) {
          if (conversationReader) memory.read_wanted = true;
          return null;
        }
      }
      if (rowDone) return commitDone(memory, item, rowDone, explicit);
      if (own.length && clock < own[0] + CHAT_ROW_WAIT_MS) return null;
      // No row after the wait: a Stop that wrote none (62342: a Stop during a tool call, GF-CH16) when the entry its own
      // idle refetch wrote shows the turn without its final answer.
      if (verdict?.fresh && !verdict.final) {
        const stopped = commitCancelled(memory, item, idleOwn[0], null, 'stop_refetch_no_row', 'log_cache');
        // The pending tool call the Stop interrupted, from the read that decided it: its late row's anchor (header).
        memory.done.call_ms = pendingCallStart(memory, item);
        return stopped;
      }
      return commitDone(memory, item, rowDone, explicit);
    }
    // Work-cloud conversation reads (header): the entry the turn's own refetch wrote decides a card, a Stop the log's
    // counts cannot show (62342: the stop pair grew by one) and, with a final answer, keeps a finish a finish.
    const idleOwn = conversationReader ? own.filter(at => idleRefetch(item, at)) : [];
    const firstCount = idleOwn.length ? item.mappings.get(idleOwn[0]) : undefined;
    const grewByOne = idleOwn.length >= 2 && idleOwn[1] - idleOwn[0] <= STOP_PAIR_MS && Number.isInteger(firstCount)
      && item.mappings.get(idleOwn[1]) === firstCount + 1;
    // The 61520 stop signature: the turn's first two explicit refetches carry the same count within STOP_PAIR_MS.
    const [pairA, pairB] = own;
    const samePair = own.length >= 2 && pairB - pairA <= STOP_PAIR_MS && Number.isInteger(item.mappings.get(pairA))
      && item.mappings.get(pairA) === item.mappings.get(pairB);
    let finalRead = false;
    if (idleOwn.length && (workCloudReads || grewByOne)) {
      const anchor = idleOwn[0];
      const verdict = workReadVerdict(memory, item, anchor);
      if (verdict.card) return commitNeedsInput(memory, item, anchor, rowDone, verdict.card, 'question_card');
      if (verdict.stopped) return commitCancelled(memory, item, anchor, rowDone, 'stop_cache_interrupted', 'log_cache');
      finalRead = verdict.final === true;
      // The same-count pair decides without waiting (as before); only a read showing the final answer overrides it.
      if (!finalRead && !samePair && !verdict.unavailable && clock < anchor + WORK_READ_WAIT_MS) { memory.read_wanted = true; return null; }
    }
    // A read that shows the final answer, not interrupted after it, is a finish whatever a second refetch says
    // (only where the tracker reads at decision time; a re-shown conversation's refetch is the disclosed residual).
    if (samePair && !(workCloudReads && finalRead)) return commitCancelled(memory, item, pairA, rowDone, 'stop_refetch_pair');
    if (!memory.settle || memory.settle.turn_id !== memory.turn_id) memory.settle = { turn_id: memory.turn_id, seen: clock };
    const from = own.length ? Math.min(own[0], memory.settle.seen) : memory.settle.seen;
    if (clock < from + STOP_SETTLE_MS) return null;
    return commitDone(memory, item, rowDone, explicit);
  }

  function recompute(memory) {
    memory.read_wanted = false;
    const item = conversations.get(memory.id);
    const { row, error } = rowFor(memory.id);
    if (error) return result(memory, 'unknown', error);
    if (row) {
      if (memory.account_sha256 && row.account_sha256 !== memory.account_sha256) return result(memory, 'unknown', 'account_mismatch');
      const surface = surfaceForOrigin(row.origin);
      if (!surface) return result(memory, 'unknown', 'unknown_conversation_origin');
      if (surface !== memory.surface) return result(memory, 'unknown', 'surface_mismatch');
      memory.account_sha256 = row.account_sha256;
    } else if (item?.work_hint && memory.surface !== SURFACE_WORK_CLOUD) {
      return result(memory, 'unknown', 'surface_mismatch');
    }
    if (!logStatus.available) return result(memory, 'unknown', logStatus.error || 'app_log_unavailable');
    // A Work-tab follow-up: its own `prepared local Work session route` after the finished turn starts a
    // new turn (Working until a settled row advances past the current one or an explicit refetch).
    const followup = memory.done && item?.work_starts.find(at => at > memory.done.at && at > (memory.turn_started_ms || 0));
    if (followup) {
      memory.turn_started_ms = followup;
      memory.turn_id = turnIdFor(memory.id, followup);
      memory.baseline_updated_ms = Math.max(row?.updated_ms || 0, memory.done.updated_ms || 0);
      memory.done = null;
    }
    // A client-sent follow-up (Chat or Work) seen through its resume token. After a Stop that wrote no row and whose own
    // row has not landed (header; the conversation may have no row at all), from that Stop on; a Chat Stop restored with
    // no row (an Orchestra restart: its time is not saved) from its turn's start + 1 s.
    const rowless = !!memory.done && !memory.done.updated_ms && (memory.done.reason === 'stop_refetch_no_row'
      || (memory.done.reason === 'stop_restored' && !row && memory.surface === SURFACE_CHAT));
    const sent = memory.done && (rowless || (row && settled(row, item)))
      // (also after the current turn's own start: a turn that finished before its own token was written
      // must not restart from that token)
      ? tokenStart(item, memory.account_sha256 || (row ? '' : tokenAccount(item)), rowless
        ? Math.max(memory.done.at || 0, (memory.turn_started_ms || 0) + 1000)
        : Math.max(row.updated_ms, memory.done.updated_ms || 0, (memory.turn_started_ms || 0) + 1000), memory.known_traces) : null;
    if (sent) {
      memory.turn_started_ms = Math.max(sent.started_ms, (memory.turn_started_ms || 0) + 1);
      memory.turn_id = turnIdFor(memory.id, memory.turn_started_ms);
      // After a rowless Stop only the rows before that Stop fence the follow-up (a row read in this same pass is newer),
      // and the Stop is carried for its late row (header).
      memory.baseline_updated_ms = rowless ? memory.baseline_updated_ms || 0 : Math.max(row.updated_ms || 0, memory.done.updated_ms || 0);
      if (rowless && memory.done.reason === 'stop_refetch_no_row') {
        memory.stop_carry = { at: memory.done.at, call_ms: memory.done.call_ms || 0, held_ms: 0 };
      }
      memory.known_traces = new Set([...(memory.known_traces || []), sent.trace]);
      memory.done = null;
    }
    // A newer finished turn after Done whose start was not observed (Chat; a Work start the log missed; a
    // server-side scheduled wake-up, WC-J): an explicit_update refetch whose message count grew past the
    // count at the last Done. A second refetch of the same turn keeps its count (WC-C stop) and is ignored.
    // With no count known at the Done (a Chat turn: finished Chat turns write no explicit refetch), an
    // explicit refetch with asyncStatus=4 (the wake-up code, CH-I) is that newer turn.
    if (memory.done) {
      // The teardown of a carried Stop's interrupted call after a later turn's Done (header, r3-chat-stop-02): a wake inside
      // that Stop's late window is the stopped turn's own, never a newer turn. Its message count becomes the Done's (a
      // later refetch with that count is no growth) and its time is consumed (it never re-arms, also after the row branch
      // below has absorbed the late row: the carry outlives that, marked absorbed).
      const carry = memory.stop_carry;
      if (carry) {
        for (const [at, size] of item?.mappings || []) {
          const known = memory.done.mapping ?? mappingAt(item, memory.done.at);
          if (at > memory.done.at && inLateStopWindow(carry, at) && Number.isInteger(size) && !(size <= known)) memory.done.mapping = size;
        }
        const consumed = memory.done.consumed || (memory.done.consumed = []);
        for (const at of [...(item?.wake_refetches || []), ...(item?.pushed || []), ...(item?.async_wakes || [])]) {
          if (at > memory.done.at && inLateStopWindow(carry, at) && !consumed.includes(at)) consumed.push(at);
        }
      }
      const doneMapping = memory.done.mapping ?? mappingAt(item, memory.done.at);
      let woke = Number.isInteger(doneMapping) ? [...(item?.mappings || [])]
        .find(([at, size]) => at > memory.done.at + rearmMinGapMs && size > doneMapping)
        : null;
      // Without growth: the wake code (CH-I), or a pushed refetch / in-place pushed update (GF-CH3).
      // (The async-4 row of a wake already served from the log is that wake, not another: the code persists.)
      // Pushed refetches / in-place updates without growth count on Chat only: on Work cloud a question
      // card's countdown expiry pushes a same-count refetch (GF-WC2 22:51:30.8) and an answer can arrive as
      // `message_update_applied` (WC-G), neither a server-side turn; Work-cloud wakes grew the count (WC-J).
      const asyncWakes = memory.done.reason === 'log_rearm' ? [] : item?.async_wakes || [];
      const pushed = memory.surface === SURFACE_CHAT ? item?.pushed || [] : [];
      const pushedAt = woke ? undefined : [...(item?.wake_refetches || []), ...pushed, ...asyncWakes]
        .filter(when => when > memory.done.at + rearmMinGapMs && !memory.done.consumed?.includes(when)).sort((a, b) => a - b)[0];
      if (!woke && pushedAt !== undefined) woke = [pushedAt, item.mappings.get(pushedAt)];
      if (woke) {
        memory.turn_started_ms = woke[0];
        memory.turn_id = turnIdFor(memory.id, woke[0]);
        memory.baseline_updated_ms = Math.max(row?.updated_ms || 0, memory.done.updated_ms || 0);
        memory.done = { turn_id: memory.turn_id, at: woke[0], updated_ms: 0, mapping: woke[1], evidence: 'log_rearm', reason: 'log_rearm' };
        memory.known_traces = knownTraces(item);
        return result(memory, 'done', 'log_rearm', { evidence: 'log_rearm', completed_ms: woke[0] });
      }
    }
    if (memory.done) {
      // A Stop that wrote no row (header): the first newer settled row is that stopped turn's own late row (GF-CH16:
      // 46.5 s, the torn-down tool call; message count unchanged), unless an explicit refetch since the Stop shows
      // growth (a newer turn, re-armed above when 10 s after the Stop).
      const doneMapping = memory.done.mapping ?? mappingAt(item, memory.done.at);
      const lateStopRow = memory.done.reason === 'stop_refetch_no_row' && Number.isInteger(doneMapping)
        && ![...(item?.mappings || [])].some(([at, size]) => at > memory.done.at && size > doneMapping)
        && row && row.updated_ms <= memory.done.at + holdCeilingMs;
      // A log Done's own row: a settled row newer than the turn's baseline (never the previous turn's row,
      // which is still the catalog's row until this completion lands — live WC-D).
      if (row && settled(row, item) && !memory.done.updated_ms && row.updated_ms > (memory.baseline_updated_ms || 0)
        && (row.updated_ms <= memory.done.at + ABSORB_MS || lateStopRow)) {
        memory.done.updated_ms = row.updated_ms;
      } else if (memory.stop_carry && !memory.stop_carry.absorbed_ms && row && settled(row, item) && row.updated_ms > (memory.done.updated_ms || 0)
        && lateStopWindow(memory.stop_carry, row)) {
        // The carried Stop's late row after a later turn finished (header): absorbed, never a newer turn. The Done keeps
        // its own completion time; the row time it consumed (saved with the binding) moves on, so a restart re-arms neither.
        memory.done.completed_ms = memory.done.completed_ms || memory.done.updated_ms || memory.done.at;
        memory.done.updated_ms = row.updated_ms;
        // Kept, marked absorbed: the same teardown's refetch inside the window (r3-chat-stop-01: 1 s after its row) is
        // still consumed above, never a newer turn; an absorbed carry holds no row of a later turn.
        memory.stop_carry = { ...memory.stop_carry, absorbed_ms: row.updated_ms };
      } else if (row && settled(row, item) && row.updated_ms > Math.max(memory.done.updated_ms || 0, memory.done.at || 0, memory.baseline_updated_ms || 0) + rearmMinGapMs) {
        memory.turn_started_ms = row.updated_ms;
        memory.turn_id = turnIdFor(memory.id, row.updated_ms);
        memory.done = { turn_id: memory.turn_id, at: row.updated_ms, updated_ms: row.updated_ms,
          evidence: 'catalog_rearm', reason: 'catalog_rearm' };
        memory.known_traces = knownTraces(item);
        return result(memory, 'done', 'catalog_rearm', { evidence: 'catalog_rearm', completed_ms: row.updated_ms });
      }
      if (memory.done.needs_input) {
        return result(memory, 'needs_input', memory.done.reason || 'handoff_card', { evidence: memory.done.evidence || 'log_cache', completed_ms: 0 });
      }
      return result(memory, memory.done.cancelled ? 'cancelled' : 'done', memory.done.reason || 'completed',
        { evidence: memory.done.evidence || 'catalog', completed_ms: memory.done.cancelled ? memory.done.at : (memory.done.completed_ms || memory.done.updated_ms || memory.done.at) });
    }
    const started = memory.turn_started_ms;
    let rowDone = row && rowSettled(memory, item, row) && row.updated_ms > (memory.baseline_updated_ms || 0) ? row : null;
    const explicit = Number.isFinite(started) ? item?.explicit.find(at => at >= started) : undefined;
    // A turn after a Stop that wrote no row (header): a row in that Stop's late window may be the stopped turn's own.
    const carry = memory.stop_carry && !memory.stop_carry.absorbed_ms ? memory.stop_carry : null;
    if (rowDone && carry) {
      if (explicit !== undefined && lateStopWindow(carry, rowDone)) {
        // With a refetch of its own, the window's row may be this turn's own end: the teardown writes its row and
        // same-count refetches inside the window too (header, r3-chat-stop-01). The first window row the turn saw (a
        // held one included) and when the decision became pending are kept. A read stating this turn's final answer by
        // that row, else by the current one, confirms it: Done there, the carry kept so a later window row is absorbed.
        // Before such a read, up to CHAT_READ_WAIT_MS after the decision became pending, the turn waits; a read without
        // the final answer, or none, decides as before (the window's row joins the baseline: the refetch rules decide).
        if (!carry.first_ms) { carry.first_ms = carry.held_ms || rowDone.updated_ms; carry.first_seen_ms = clock; }
        const first = carry.first_ms < rowDone.updated_ms ? { ...rowDone, updated_ms: carry.first_ms } : rowDone;
        const own = !conversationReader ? null : [first, rowDone].find(candidate => pushedRowRead(memory, item, candidate));
        if (own) return commitDone(memory, item, own, explicit);
        const fresh = !!item?.read && item.read.fetched_ms >= Math.max(rowDone.updated_ms, explicit) - FRESH_SKEW_MS;
        if (conversationReader && !fresh && clock < Math.max(explicit, carry.first_seen_ms) + CHAT_READ_WAIT_MS) {
          memory.read_wanted = true;
          return result(memory, 'working', 'completion_settling', { evidence: 'settling' });
        }
        // This turn's own refetch decides it: the late row joins its baseline.
        memory.baseline_updated_ms = Math.max(memory.baseline_updated_ms || 0, rowDone.updated_ms);
        memory.stop_carry = null;
        rowDone = null;
      } else if ((carry.held_ms || carry.first_ms) && rowDone.updated_ms > (carry.held_ms || carry.first_ms)) {
        // A newer row after the window's row: this turn's own; the window's row was the late row. The baseline is not moved
        // past the window's row: it can predate this turn's own user message, whose values would then never be selected.
        memory.stop_carry = null;
      } else if (carry.held_ms || lateStopWindow(carry, rowDone)) {
        carry.held_ms = carry.held_ms || rowDone.updated_ms;
        if (clock < carry.held_ms + LATE_STOP_ROW_WAIT_MS) return result(memory, 'working', 'completion_settling', { evidence: 'settling' });
        memory.stop_carry = null; // no newer row within the wait: the held row is this turn's (disclosed)
      }
    }
    if (rowDone || explicit !== undefined) {
      const decided = finishTurn(memory, item, rowDone, explicit);
      if (decided) return decided;
      return result(memory, 'working', 'completion_settling', { evidence: 'settling' });
    }
    if (!Number.isFinite(started)) return result(memory, 'unknown', 'no_turn_start_witness');
    const gap = sourceGap(memory);
    if (gap) return result(memory, 'unknown', gap);
    return result(memory, 'working', 'turn_in_flight', { evidence: 'route' });
  }

  return {
    /** Feed one log read: `facts` from the tailer and its `status`. */
    ingestLog(facts, status) {
      if (status) logStatus = { ...status };
      for (const fact of facts || []) applyFact(fact);
      const run = runOf(logStatus.app);
      if (run && runs.at(-1)?.[1] !== run) {
        runs.push([clock, run]);
        if (runs.length > MAX_MARKS) runs.shift();
      }
      for (const memory of watches.values()) recompute(memory);
    },
    /** Feed one catalog read `{ at, available, error, rows }` (rows from catalogRow). */
    ingestCatalog(input) {
      if (!input) return;
      if (Number.isFinite(input.at)) clock = Math.max(clock, input.at);
      catalogStatus = { available: input.available === true, error: input.error || '' };
      if (catalogStatus.available) {
        const next = new Map();
        for (const row of input.rows || []) {
          if (!row?.id) continue;
          const list = next.get(row.id) || [];
          list.push(row);
          next.set(row.id, list);
        }
        // A row whose async status turns to the wake code (from a seen non-4 value) marks a server-side turn.
        for (const [id, list] of next) {
          const latest = list.reduce((a, b) => (b.updated_ms > a.updated_ms ? b : a));
          const item = conversations.get(id) || (watches.has(id) ? entry(id, input.at) : null);
          if (!item) continue;
          if (String(latest.async_status) === WAKE_ASYNC && item.async_last !== undefined && String(item.async_last) !== WAKE_ASYNC
            && Number.isFinite(input.at)) mark(item.async_wakes, input.at);
          item.async_last = latest.async_status;
          // The latest row update time seen in progress (async 3) for this conversation, and each row update time with the
          // code it carried when first seen, in first-seen order (a relaunch settle, header).
          if (latest.async_status === IN_PROGRESS_ASYNC) item.async_progress_ms = Math.max(item.async_progress_ms || 0, latest.updated_ms);
          if (!item.row_codes.some(([at]) => at === latest.updated_ms)) {
            item.row_codes.push([latest.updated_ms, latest.async_status]);
            if (item.row_codes.length > MAX_MARKS) item.row_codes.shift();
          }
        }
        // A row read earlier for a followed id stays known if a later read does not return it.
        for (const id of watches.keys()) if (!next.has(id) && rows.has(id)) next.set(id, rows.get(id));
        rows = next;
      }
      for (const memory of watches.values()) recompute(memory);
    },
    /**
     * Feed one read of a conversation's HTTP-cache entry `{ at, id, available, conversation }` (conversation from
     * lib/chatgpt_server_conversation_cache.js decodeConversationEntry), or of the conversation as chatgpt.com states it
     * (lib/chatgpt_conversation_live.js, the tracker's LIVE FOLLOW-UP READ: the same decoded shape, fed only once the
     * turn has ended and only when it admits that turn). The latest read per conversation is kept; a
     * failed read holds none (as the reader's peek). It never moves the clock (the decisions it feeds are windowed on
     * the log and catalog clock), so a replay feeding the recorded reads decides as the live tracker did.
     */
    ingestConversation(input) {
      if (!input || typeof input.id !== 'string') return;
      const item = conversations.get(input.id) || (watches.has(input.id) ? entry(input.id, input.at) : null);
      if (!item) return;
      const conversation = input.available === true && input.conversation?.id === input.id ? input.conversation : null;
      item.read = conversation ? { at: Number(input.at) || 0, fetched_ms: Number(conversation.fetched_ms) || 0,
        tail: conversation.tail && typeof conversation.tail === 'object' ? conversation.tail : null,
        turns: Array.isArray(conversation.turns) ? conversation.turns : [] } : null;
      // A failed read: what it failed with, so a Work-cloud wait ends when no re-read can cure it (header).
      item.read_error = conversation ? null : { at: Number(input.at) || 0, error: typeof input.error === 'string' ? input.error : '' };
      for (const memory of watches.values()) recompute(memory);
    },
    /** Feed the ChatGPT project names (Map id → name from lib/chatgpt_server_conversation_projects.js). */
    ingestProjects(names) {
      projectNames = names instanceof Map ? new Map(names) : new Map(Object.entries(names || {}));
      for (const memory of watches.values()) recompute(memory);
    },
    /**
     * Feed one read of the resume-token map `{ at, available, tokens }` (tokens from chatGptTurnTokens).
     * Turn ids accumulate per conversation (the app prunes expired entries; a pruned id stays known).
     */
    ingestTurnTokens(input) {
      if (!input) return;
      if (Number.isFinite(input.at)) clock = Math.max(clock, input.at);
      if (input.available === true) {
        for (const token of input.tokens || []) {
          if (!token?.id || !token.trace_sha256 || !Number.isFinite(token.started_ms)) continue;
          const item = entry(token.id, input.at);
          if (!item.traces.has(token.trace_sha256)) {
            item.traces.set(token.trace_sha256, { account_sha256: token.account_sha256 || '', started_ms: token.started_ms, seen_ms: input.at });
            if (item.traces.size > MAX_TRACES) item.traces.delete(item.traces.keys().next().value);
          }
        }
      }
      for (const memory of watches.values()) recompute(memory);
    },
    /** Advance the clock without input (the ceiling is measured on it). */
    tick(at) {
      if (Number.isFinite(at)) clock = Math.max(clock, at);
      for (const memory of watches.values()) recompute(memory);
    },
    /**
     * In-flight first turns: a new composer routed to /c/<id>, no catalog row yet, no logged
     * completion, within the ceiling. These are the only conversations a link may bind.
     */
    candidates() {
      const out = [];
      for (const item of conversations.values()) {
        // A conversation whose row is still in progress (CH-B) is still in flight; a settled row ends it.
        const listed = rows.get(item.id) || [];
        if (!item.new_thread_ms || listed.some(row => settled(row, item))) continue;
        if (item.explicit.some(at => at >= item.new_thread_ms)) continue;
        if (clock - item.new_thread_ms > holdCeilingMs) continue;
        out.push({ thread_id: item.id, surface: logSurface(item), turn_started_ms: item.new_thread_ms,
          project_id: item.project || '', project_name: projectNames.get(item.project || '') || '',
          turn_id: turnIdFor(item.id, item.new_thread_ms), last_route_ms: item.last_route_ms, baseline_updated_ms: 0 });
      }
      // A Work-tab follow-up in flight: a re-prepared local session after the settled row, no refetch since.
      for (const item of conversations.values()) {
        const start = item.work_starts.at(-1);
        const done = (rows.get(item.id) || []).filter(row => settled(row, item));
        if (!start || !done.length || out.some(c => c.thread_id === item.id)) continue;
        const updated = Math.max(...done.map(row => row.updated_ms));
        if (start <= updated || item.explicit.some(at => at >= start) || clock - start > holdCeilingMs) continue;
        out.push({ thread_id: item.id, surface: SURFACE_WORK_CLOUD, turn_started_ms: start, followup: true,
          project_id: projectOf(item.id), project_name: projectNames.get(projectOf(item.id)) || '',
          turn_id: turnIdFor(item.id, start), last_route_ms: item.last_route_ms, baseline_updated_ms: updated });
      }
      // A client-sent follow-up in flight (Chat or Work): a resume token issued after the settled row, for the
      // row's own account, with no completion since.
      for (const item of conversations.values()) {
        if (out.some(c => c.thread_id === item.id)) continue;
        const { row } = rowFor(item.id);
        if (!row || !settled(row, item) || !surfaceForOrigin(row.origin)) continue;
        const sent = tokenStart(item, row.account_sha256, row.updated_ms, null);
        if (!sent || item.explicit.some(at => at >= sent.started_ms) || clock - sent.started_ms > holdCeilingMs) continue;
        out.push({ thread_id: item.id, surface: surfaceForOrigin(row.origin), turn_started_ms: sent.started_ms, followup: true,
          project_id: projectOf(item.id), project_name: projectNames.get(projectOf(item.id)) || '',
          turn_id: turnIdFor(item.id, sent.started_ms), last_route_ms: item.last_route_ms, baseline_updated_ms: row.updated_ms });
      }
      return out.sort((a, b) => b.turn_started_ms - a.turn_started_ms);
    },
    /** Why nothing could be observed right now ('' when the sources can see a completion). */
    sourceGap: () => sourceGap(null),
    /**
     * Bind (or refresh) a watch. `seed` restores what a saved watch already proved: its turn, its
     * baseline row time, the row time its Done consumed, and its account.
     */
    watch(id, { surface, seed = {} } = {}) {
      let memory = watches.get(id);
      if (!memory) {
        const turnStarted = Number(seed.turn_started_ms) || null;
        memory = { id, surface: SURFACES.has(surface) ? surface : '', title: seed.title || '',
          account_sha256: seed.account_sha256 || '',
          turn_started_ms: turnStarted, turn_id: seed.turn_id || (turnStarted ? turnIdFor(id, turnStarted) : ''),
          baseline_updated_ms: Number(seed.baseline_updated_ms) || 0,
          done: (seed.state === 'done' || seed.state === 'cancelled' || seed.state === 'needs_input') && seed.turn_id
            ? { turn_id: seed.turn_id, at: Number(seed.done_updated_ms) || turnStarted || 0,
              updated_ms: Number(seed.done_updated_ms) || 0, ...(seed.state === 'cancelled' ? { cancelled: true, reason: 'stop_restored' }
                : seed.state === 'needs_input' ? { needs_input: true, reason: 'handoff_restored', evidence: 'restored' } : {}) }
            : null,
          result: null };
        watches.set(id, memory);
      }
      // A restored binding may name its Work-tab local sessions (the chain may be older than the log read).
      for (const local of memory.surface === SURFACE_WORK_CLOUD && Array.isArray(seed.local_sessions) ? seed.local_sessions : []) {
        const known = localConversation.get(local);
        // A saved chain cannot replace a different conversation established by the current log.
        if (typeof local === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(local)
          && (!known || known === id)) {
          entry(id);
          bounded(localConversation, local, id);
        }
      }
      return recompute(memory);
    },
    unwatch(id) { watches.delete(id); },
    evaluate(id) {
      const memory = watches.get(id);
      return memory ? recompute(memory) : null;
    },
    conversation(id) {
      const item = conversations.get(id);
      const { row, error } = rowFor(id);
      return item || row ? { id, first_route_ms: item?.first_route_ms || 0, new_thread_ms: item?.new_thread_ms || 0,
        work_starts: [...(item?.work_starts || [])],
        project_id: projectOf(id),
        work_hint: !!item?.work_hint, explicit: [...(item?.explicit || [])], background: [...(item?.background || [])],
        row: row ? { ...row } : null, row_error: error || '' } : null;
    },
    watchedIds: () => [...watches.keys()],
    /** The Work-tab local sessions known to route to this conversation. */
    localSessions: id => [...localConversation].filter(([, conv]) => conv === id).map(([local]) => local),
    logStatus: () => ({ ...logStatus }),
    catalogStatus: () => ({ ...catalogStatus }),
    subscription: () => (subscription ? { ...subscription } : null),
    now: () => clock,
  };
}

module.exports = { createChatGptServerCore, surfaceForOrigin, settled, IN_PROGRESS_ASYNC, turnIdFor, SURFACE_CHAT, SURFACE_WORK_CLOUD,
  WORK_CLOUD_ORIGIN, DONE_REASON, HOLD_CEILING_MS, REARM_MIN_GAP_MS, ABSORB_MS, STOP_PAIR_MS, STOP_SETTLE_MS,
  CHAT_STOP_LEAD_MS, PUSH_MS, CHAT_PUSHED_ROW_WAIT_MS, CHAT_ROW_WAIT_MS, CHAT_READ_WAIT_MS, WORK_READ_WAIT_MS,
  LATE_STOP_ROW_CALL_MIN_MS, LATE_STOP_ROW_CALL_MAX_MS, LATE_STOP_ROW_MIN_MS, LATE_STOP_ROW_MAX_MS, LATE_STOP_ROW_WAIT_MS };
