/* claude.ai merged transport: a /chat/<uuid> page bound to its workspace session. Read-only. */
// Live 2026-11-04 (receipts/claude-ai-merged-transport-discovery-20261104): claude.ai sends a /chat page's turns
// through ConversationService/PerformAction and streams their replies on its own StreamTimeline RPC; no
// /completion request is made. A conversation that ran a tool is upgraded to a workspace session (cse) whose whole
// native record (init, tool_use/tool_result, text, rate_limit_event, result) is that session's own
// /v1/code/sessions/<cse>/events, which the /chat page never fetches; its chat tree shows each tool block as a
// placeholder. A browser-born /cowork/<cse> link now redirects, client side, to a /chat/<alias> page whose chat
// tree is 404 while the same session's worker runs its turns.
//
// This observer binds such a page to its session from the page's OWN responses only
// (cowork-watch-signals.js sessionConversationBinding, conversationListBindings, coworkRedirectBinding), and
// then reads that session the way the Code observer reads its own (code-watch-main.js): the session object, then
// /events, GET only, the page's own API header, never a write. Its packets travel the existing Cowork route
// ('chat-watch-cowork-events') as that session's, from the /chat page, with the binding beside them; Orchestra
// projects them through the same Cowork store and reducer as a /cowork page's own reads.
//   - Two records (the session's tag, the list item) that bind one chat to two sessions, or one session to two
//     chats, contradict: that chat is never bound again in this document.
//   - The site's redirect is the weakest statement: only its own replaceState right after a /cowork page's read
//     states one (never a link or sidebar click, Back/Forward, or a move noticed by polling); a read showing that
//     chat's own record (its record GET answering, or a list item not upgraded to that session) refutes it, and a
//     record binding the chat or the session otherwise outranks it.
//   - A binding this observer published and no longer holds is withdrawn, from that chat's own page (at once, or
//     when the page shows the chat again): Orchestra releases the pair, the relay stops keeping the chat's Cowork
//     row, and the chat's ordinary /chat path resumes.
//   - A read is published only when it reaches the session object's own last_event_at (the newest events are
//     in it). Anything else is not a fact: nothing is published, the last published state stands.
//   - Like the Cowork page's own reads (its history GET when it opens the session, then its stream), the first
//     read publishes the session's whole history and later reads only what is new (with a small overlap of
//     trailing records, which carries a lost post of up to 20 new records again; the store reads a later post that
//     would leave a longer hole as a stated loss, lib/browser_cowork.js boundTops, and its answer says so: the relay's
//     `chat-watch-cowork-history-reset`, after which the next read restates the whole history); a read with nothing new
//     publishes nothing. A capture armed on the session therefore sees its next query first, as on a /cowork page.
//   - The history is read in pages, the way the Cowork page reads its own (historyPage below). A history longer than
//     one packet is published in parts, oldest first; every part but the last states that the read continues, so the
//     served state moves only at the last part. A history beyond the store's ceiling (by the records read, never by the
//     pages), pages that do not join into one contiguous history, or pages too short to reach the session's first record
//     within the read's request cap, is a stated source loss: the row serves unknown and unavailable, not its last state.
//     After the cap, reads back off instead of repeating its requests at every poll.
//   - The page's title is its chat's own name as the page itself reads it (its chat_conversations_v2 item or its
//     GET of the chat record: cowork-watch-signals.js chatNameFacts), published as its own title statement whenever
//     the newest name by the record's native updated_at changes, and again after the read that ends a stated loss (the
//     store drops the tab's title with any, its own as well as the page's) and on a return to the chat; never the session
//     object's title, which for an upgraded chat is the site's placeholder. Only an alias page (cowork-route-redirect), whose chat has no
//     record, states its session's own title with its reads. Names are prose: read and kept under body consent only.
//   - The page's own reads answered before the relay states consent (a reload's boot reads of its session object, chat
//     list and chat record) are held unread and read as the page's own once it does, under the consent it states (hold).
//   - A send from /new (live 2026-11-12, the lane's R2 probe) runs its first turn in a new workspace session behind
//     /chat/<uuid>: the page moves there by its own history call, with no reload, and then reads its session object (three
//     GETs during and after the turn, as /v1/code/sessions/<cse>?omit_bound_device=true). Its chat list was read at boot,
//     before the chat existed, so that read is the page's first statement of the pair, and it binds as soon as it answers.
//     Until Chat Watch 0.9.64 only the bare session path was watched (SESSION_READ), so the page stayed an ordinary /chat row
//     until a reload's chat list read bound it.
//   - Every history post states the page's metadata consent (the relay's metadataSource: the Stream signals opt-in and its
//     revision), and a read made under it projects each completed root result's session cost statement (Chat Watch 0.9.65,
//     cowork-watch-signals.js projectResultCost): the store serves the current turn's tokens and its SDK session's cost only
//     from posts that state it (lib/browser_cowork.js), as the Code route serves its turn results (code-watch-main.js). A
//     metadata consent revision re-discloses the whole history, as a body consent revision does.
//   - A research the bound turn launched (Kaj's decision 2026-11-12: the row stays Working until the research's report; Chat
//     Watch 0.9.66). The research runs outside the session's records; the page polls its status itself (live 2026-11-12
//     merged-DR1/DR2: GET /api/organizations/<org>/chat_conversations/<chat>/task/<task id>/status). The page's own reads of
//     it are watched under either consent, as its other reads, and the root status word of a 2xx answer read whole
//     (cowork-watch-signals.js researchStatusRead, researchRootStatus: the old /chat route's reading of the same answer) is this
//     document's statement of that research, when the read was made on the page of the chat it names and that chat is bound.
//     The research is joined to the session by the session's own records: the launcher call whose own result states that task
//     id (researchLaunchTasks over this reader's history reads), so each statement names the call it is about. A statement is
//     published (`research_status`, with the binding) when the status a call's research reads changes, again after a read
//     that restates the whole history, and as soon as a read joins a research whose status was read first; a read whose answer
//     states no status word is no fact. Ids and the status word only: never a text of the research or of its launch.
//     Chat Watch 0.9.67 (live merged-DR3, 2026-11-16): the page may read the status only once and follow the research's end
//     through its repeated GETs of the chat record alone. A record read (either consent) whose launch message holds the
//     research's report, an `artifacts` tool_use with input id compass_artifact_<task id>_<type> beside the launcher result
//     stating that task id, states the research completed at that message's updated_at (researchReportTasks); a newer read or
//     an end a status read already stated stands.
//     The page's chat record GETs may not pass through this page-world fetch (live merged-DR4: the page's tree reads did not, its
//     one status read did), so while a joined research of the bound chat still reads as running this reader also reads its
//     status itself at the page's own status URL, at most once per 10 s (pollResearch), read as the page's own answers are.
//     The launch itself (the independent batch 9 review, 2026-11-16, M1/S1/S2): the launcher call's own result states that the research
//     started and runs in the background, and the page's first status read usually answered only after this reader had posted the
//     turn's settle (live merged-DR2/DR3), so the row was served done at the settle and working again a moment later. For each research
//     the session's latest root query launched (its launcher result after that query's own record: the window Orchestra's store reads;
//     an earlier turn's research is never stated or read again from its launch) whose launch this document saw arrive, a read that joins
//     it states it `started` (researchLaunchStatement: dated by that result record's clock, never after the read) until a status read or
//     the record's report states more, and every statement a read publishes goes before that read's history parts, so the post carrying
//     the settle finds it held. A launch is seen to arrive when its launcher result first appears after the first read of the session in
//     this document's current visit to the chat (that read is the baseline: what it finds was already there), or after this document's own
//     send of that visit (a PerformAction it made on that chat's page before that first read, or off a chat page, on /new, followed within
//     OWN_SEND_CLOCK_MS by the page's own move to that chat; the result no older than the send by OWN_SEND_CLOCK_MS: the first read of a
//     chat its own /new send opened).
//     The batch 9 re-review (2026-11-16, M1; Chat Watch 0.9.69): a result found in the history says nothing of whether its research still
//     runs, and a reloaded or reopened document that stated it held an ended research Working again wherever Orchestra held no statement
//     of it (after a restart, or for a research no 0.9.66+ reader saw). Such a document states only what its own status reads say.
//     A research of the latest query is re-read by this reader itself even when the page never read its status (a reload's new document,
//     a reopened chat), at the status URL built from the page's own org path alone: the org its own watched chat list or chat record GETs
//     of the bound chat state (researchOrg; none once two differ), else the one org every one of the page's own claude.ai
//     /api/organizations/<org>/ requests in this document names (researchPageOrg; none once two differ: the re-review's S1), never from
//     other data (researchStatusUrl). An own read is cut after READ_TIMEOUT_MS, as the history reads are, so one hung request never stops
//     the next. The own reads are bounded (S1): each one that states no status (a non-2xx answer, a failed or cut request, an answer
//     stating no status word) doubles the wait before the next, and after RESEARCH_FAILED_READS of them in a row, or with no status URL
//     for RESEARCH_NO_URL_MS, the research is unreadable in this document: this reader stops its own reads of it and states it
//     `unreadable` (the source lost mid-run: Orchestra serves a research it held running Unknown, and holds nothing for one it held
//     nothing of) until a status read states it again (the page's own, or one at a URL found later).
//     The batch 9 fix review (2026-11-16, M1, N4 and N7; Chat Watch 0.9.70): a send made on /new counted for the first read of ANY chat the
//     tab showed later, and the baseline was the document's first read of the session ever (kept when the page left the chat), so a tab whose
//     last send was made on /new, or one that came back to a chat it had read before, stated `started` for a research that had launched and
//     ended while it showed another page, and a tab coming back restated its earlier visit's running read before its own status read. Now a
//     send made off a chat page is the send only of the chat the page's own history call shows next, within OWN_SEND_CLOCK_MS of the send
//     (any other move to a chat drops it), and what this document read of a chat's researches is that visit's (endVisit): when the page
//     leaves the chat (or both consents go off) its own send of that chat, its running status reads, its losses, the bound of its own reads
//     and what it published are dropped, and the next reading's first read of the session is a baseline again (close). An end a read stated
//     stands, and the page's own status URL is kept for the next visit's own reads. So the bound of the own reads holds for one visit: a
//     return to the chat, a reload or the next send reads again.
//     The fix review of 0.9.70 (2026-11-16, M1 and N3; Chat Watch 0.9.71): a tab that sent a research prompt and left the chat (for /new or
//     another chat) before this reader had read the launch, or was reloaded then, and came back while the research ran posted its first read's
//     history, the turn's settle with it, before any statement of the research, and read the status only after: the row was served Done at
//     the settle, Working a moment later and Done again at the report (the linked watch finished twice). Now a launch that a visit's first
//     read finds without seeing it arrive, and of which this document holds no statement, has its status read by this reader first, once per
//     visit and bounded by READ_TIMEOUT_MS (firstStatusReads), and what that read states goes before that read's history parts. Where that
//     read states nothing (a failed or cut read, or no status URL), a launch whose query this document's own send of the chat made in an
//     earlier visit (the document's own send of each chat is kept across visits, ownSends; the query's own clock within OWN_SEND_CLOCK_MS of
//     that send) and which none of its earlier reads showed (readTops) is stated `started`: nothing shows it ended, so a loss of its status
//     is served Unknown. A launch found otherwise states nothing then (Kaj's rule of 2026-11-16: a reopened chat's ended research stays Done
//     when its status cannot be read). A reload's new document keeps nothing of the old one: it states what its first status read says.
//   - Under the same consent the last part of each read carries the session's worker quota report (account_limits:
//     native_query_limit_metadata, the latest root query's own records projected for the quota alone, queryLimitPacket), as a
//     /cowork page states its own (spoofer.js); the query the page's PerformAction sends names no session, and read through
//     this binding it is the session's own (cowork-watch-signals.js queryLimitRootOwnerProblem). Until 2026-11-16 a bound page
//     stated no quota report at all, so the route served none.
//   - A hidden tab keeps this reader's cadence only through the extension worker's pulse, which goes to a tab only while it is
//     watched: while Orchestra keeps answering its observation posts (background.js, the hidden-tab pulse). A read with nothing
//     new posts nothing, so a Done row with a job still running or a wake still pending stopped being watched 15 minutes after
//     its last post, and was then read once a minute at best. The store's answer to each post of the pair now states whether
//     its row still holds outstanding work (server.js observation_hold: its turn or a sub-agent in flight, a background job
//     running in its census, a one-shot wake pending). While it does, a read with nothing new states so at most every
//     HOLD_STATEMENT_MS (an empty statement of the binding, the shape of the relay's own DOM keep-alive), and the worker keeps a
//     tab whose posts are answered so watched, until the row settles (live merged-LC5, 2026-11-16, was a Done row of a check-in
//     and a Monitor). The page interval and the pulse now share one cadence: in a hidden tab Chrome moves the interval onto its
//     own once-a-second wake-ups, and an interval tick less than half a second after a pulse's finished read read again, two
//     full reads every 5 s.
//   - Chat Watch 0.9.72 (Kaj's decision 2026-11-16: "when a hidden or frozen tab can't be read while a job or wake-up is still pending,
//     the row shows Unknown, not Done"): every packet this reader publishes states that it states its reads (`states_reads`), so
//     Orchestra reads its silence while the row's own work is pending as a page that stopped reading: past 60 s from its last post, or
//     at once where Chrome reports the tab frozen or discarded (the worker's report, background.js), the row is served Unknown until
//     this page posts again (lib/browser_chat.js, the frozen-tab rule). A page Chrome freezes runs nothing, this reader included (live
//     merged-LC5: five minutes; merged-DR6: ten). The relay now keeps the page's last hold word when a post goes undelivered, so one
//     lost post does not silence a page whose row Orchestra holds, and when an answer states no word (a restarted Orchestra that holds
//     none of the session's records yet asks for the whole history instead). A page's own send is a PerformAction POST whose body states the
//     send action only (claude-chat-tree-signals.js performAction, by the body's tags and lengths; live 2026-11-17: the site posts the
//     chat's automatic rename to the same RPC, and a reloaded document that never sent counted it as its own send).
(() => {
  'use strict';
  if (window.top !== window || location.origin !== 'https://claude.ai') return;
  const signals = globalThis.__orchestraCoworkWatchSignals, contentSignals = globalThis.__orchestraCodeWatchSignals;
  // The page's PerformAction body classifier (loaded before this script in the page world: manifest.json), read for a send's action only.
  const chatTreeSignals = globalThis.__orchestraClaudeChatTreeSignals;
  if (!signals || typeof signals.pageChatId !== 'function') return;
  globalThis.__orchestraCoworkChatCleanup?.();
  // The page's fetch as the observers loaded before this one wrap it: this observer's own reads go through it
  // directly, so they are never taken for the page's own.
  const pageFetch = window.fetch;
  // The native session routes require the same API version header the page itself sends (code-watch-main.js).
  const NATIVE_API_VERSION = '2023-06-01';
  // Re-read cadence while a bound page is shown, as the Code observer's; page activity accelerates it.
  const POLL_MS = 5000, CADENCE_SLACK_MS = 500, READ_TIMEOUT_MS = 10000;
  const DEBOUNCE_MS = 1000;
  // While the store says the pair's row still holds outstanding work (the header), a read with nothing new states so at most this
  // often: well inside the worker's 15-minute watch, and inside the census's 30 s freshness (lib/browser_code_background_census.js),
  // which takes the statement as a current observation as it takes the relay's DOM keep-alive.
  const HOLD_STATEMENT_MS = 20000;
  // The history read, in the page's own form; a read must reach last_event_at. The endpoint answers newest first: `?limit=500`
  // the latest 500 records and, while older ones remain, `next_cursor`, the page's own oldest sequence number;
  // `?limit=500&cursor=<n>` the 500 records below n, with its own next_cursor; the page reaching the session's first record
  // states none. (Retained native reads: the Cowork page's own "Load earlier messages", GET ...events?limit=500&cursor=419,
  // answered 418..1 with resume_cursor "1" and no next_cursor, and ...&cursor=917 answered 916..417 with next_cursor "417",
  // lib/claude_cowork_browser_workflow_history_capture.js and docs/Maintenance/2026-09-30-cowork-browser-stream-gap.md;
  // live 2026-11-07 BG6, ?limit=500 answered 4..503 with next_cursor "4".) A whole read follows the cursors to the session's
  // first record, at most HISTORY_CEILING records (lib/browser_cowork.js MAX_EVENTS, what the Cowork store keeps); a later
  // read only until it reaches the published top's overlap. Either makes at most HISTORY_PAGES requests (the ceiling's worth
  // of full pages).
  const HISTORY_LIMIT = 500, HISTORY_CEILING = 5000, MAX_TEXT = 4000000, MAX_SESSION_TEXT = 1024 * 1024, MAX_LIST_TEXT = 8 * 1024 * 1024;
  const HISTORY_PAGES = HISTORY_CEILING / HISTORY_LIMIT;
  // After a read the request cap ended (history_request_cap), the next read waits this long, doubling while the cap keeps
  // ending them, to at most five minutes apart, instead of repeating the cap's requests at every 5 s poll. A read that
  // publishes ends the backoff; a new scope (the page returns to the chat) reads at once.
  const CAP_BACKOFF_MS = 30000, CAP_BACKOFF_MAX_MS = 300000;
  // At most this many records ride in one packet: the relay, the worker and the store refuse a larger one.
  const PACKET_EVENTS = Number.isInteger(signals.MAX_EVENTS) && signals.MAX_EVENTS > 0 ? signals.MAX_EVENTS : 500;
  // Records re-published below the last published top (structure and opt-in content ride together).
  const OVERLAP = 20n;
  // The page's own read of a session object, in the form the page sends it: the bare path or with a query (live 2026-11-12:
  // ?omit_bound_device=true; cowork-watch-signals.js sessionObjectRead). This observer's own reads use the bare path.
  const SESSION_READ = /^https:\/\/claude\.ai\/v1\/code\/sessions\/(cse_[A-Za-z0-9]{1,160})(?:\?[^#]*)?$/;
  const PERFORM_ACTION = 'https://claude.ai/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/PerformAction';
  let enabled = false, bodyEnabled = false, bodySourceEpoch = '', disposed = false;
  // The page's metadata consent as the relay states it (its metadataSource: the Stream signals opt-in and the revision it
  // speaks for). The session's turn tokens and session cost are metadata (Chat Watch 0.9.65): every history post states
  // this consent, and only a read made under it projects the turn results' cost statements (cowork-watch-signals.js
  // projectResultCost), as the Code page states its metadata consent beside its events (code-watch-main.js).
  let metadataConsent = false, metadataSourceEpoch = '';
  const METADATA_EPOCH = /^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/;
  // The page's own statements in this document, chat uuid -> binding: its session's tag, its list item (the site's
  // records of the chat), and the site's redirect (an alias).
  const sessionBindings = new Map(), listBindings = new Map(), redirectBindings = new Map(), contradicted = new Set();
  // chat uuid -> the workspace sessions (null: none) with which the page's own reads showed that chat's own record.
  const recordFacts = new Map();
  // chat uuid -> the binding last published for it; the published bindings no longer held ({ binding, sent }); the chats
  // whose redirect statement a read voided (a statement merely forgotten by the bounds below withdraws nothing).
  const published = new Map(), withdrawals = new Map(), voided = new Set();
  // chat uuid -> the name facts at the newest native clock its own reads stated (more than one only when one clock
  // names the chat differently); the title statements already published under the current body consent.
  const chatNames = new Map(), postedTitles = new Set();
  // The researches bound turns launched (see the header): session -> { calls: the launcher call ids its reads showed, tasks: task id
  // -> launcher call id, launches: launcher call id -> { task, sequence and created_at of its result record, read_at: when a read
  // joined it, arrived: whether this document saw that result arrive (stated `started`), found: whether the reading's first read found it
  // without seeing it arrive (its status is read before that read's history), own: found, its query this document's own send of an
  // earlier visit and none of its earlier reads showing it (stated `started` where its first status read states nothing), checked: whether
  // that first status read was made }, query and queryAt: the sequence and own clock of the session's latest root query its reads showed
  // (null, NaN: none) }, kept from the first read of the session of one reading of the pair (its baseline) until that reading ends (close);
  // `${chat} ${task}` -> the newest status the page's own reads of that research stated in this visit ({ chat_id, task_id, status,
  // observed_at, url }; an end stays from an earlier visit); `${chat} ${session} ${task}` -> the last statement published of it in this
  // visit (its status and call); chat -> the page's own org path its own chat list or record GETs of that chat stated ('' once two
  // disagree); `${chat} ${task}` -> the research this document can no longer read in this visit ({ chat_id, task_id, at, reason: 'failed'
  // or 'no_url' }, pollResearch); `${chat} ${task}` -> the page's own status URL an earlier visit's read of it kept (endVisit).
  const researchLinks = new Map(), researchReads = new Map(), researchPublished = new Map(), researchOrgs = new Map(), researchLost = new Map();
  const researchUrls = new Map();
  const RESEARCH_TEXT = 4000000;
  // The page's own org path as its own claude.ai /api/organizations/<org>/ requests name it (null: none yet; '' once two differ), and
  // this document's latest own send (a PerformAction it made: { at: its page clock, chat: the chat it is the send of, '' while none };
  // null: none). A send made on a chat's own page is that chat's. One made off a chat page (on /new, or a project page) is the send of
  // the chat the page's own history call (pushState or replaceState) shows next, when that move comes within OWN_SEND_CLOCK_MS of the
  // send (live R2, 2026-11-12: a /new send moves its tab to its new chat by the page's own history call, with no reload); any other move
  // to a chat drops it (the batch 9 fix review M1: until Chat Watch 0.9.70 such a send counted for the first read of any chat). It is that
  // visit's send: the page leaving the chat drops it (endVisit). A launcher result in the visit's first read of the session arrived after
  // this send when its own clock is no earlier than the send less OWN_SEND_CLOCK_MS (the site's clock against the page's: the 10 s the
  // capture build allows between a query's own clock and the operator's send).
  let pageOrg = null, lastOwnSend = null;
  const OWN_SEND_CLOCK_MS = 10000;
  // What this document keeps of a chat across its visits (Chat Watch 0.9.71, the header): its latest own send of each chat (chat -> the
  // send's page clock: one made on the chat's page, or tied to it by the page's own move), and the newest record its reads of each session
  // showed in any visit (session -> sequence). A launch a visit's first read finds is this document's own when the latest query is that
  // send's (its own clock within OWN_SEND_CLOCK_MS of it) and the launch's result is above that record (noteResearchLinks).
  const ownSends = new Map(), readTops = new Map();
  const noteOwnSend = (chat, at) => { if (!chat) return; ownSends.delete(chat); ownSends.set(chat, at); bounded(ownSends, 50); };
  let coworkRead = null, route = location.href, lastRoute = null, scope = null, lastReadAt = 0, reads = 0, lastError = null;
  // The worker's pulses this document received, and when the last one came (structural counters, as code-watch-main.js keeps).
  let pulses = 0, lastPulseAt = 0;
  const iso = () => new Date().toISOString();
  const pageUrl = () => location.origin + location.pathname;
  const bounded = (map, max) => { while (map.size > max) map.delete(map.keys().next().value); };

  function boundSessionOf(chat) {
    if (!chat || contradicted.has(chat)) return null;
    const stated = [sessionBindings.get(chat), listBindings.get(chat)].filter(Boolean);
    if (new Set(stated.map(b => b.session_id)).size > 1) { contradicted.add(chat); return null; }
    if (stated.length) return stated[0];
    // An alias stands only while no record binds its session to another chat.
    const redirect = redirectBindings.get(chat);
    if (!redirect) return null;
    for (const m of [sessionBindings, listBindings]) for (const other of m.values()) if (other.session_id === redirect.session_id) return null;
    return redirect;
  }
  function current() { return boundSessionOf(signals.pageChatId(location.href)); }
  function admit(map, value) {
    const binding = signals.cleanChatBinding(value);
    if (!binding || contradicted.has(binding.chat_id)) return;
    for (const m of [sessionBindings, listBindings]) for (const [chat, other] of m) {
      if (chat === binding.chat_id ? other.session_id !== binding.session_id : other.session_id === binding.session_id) {
        contradicted.add(binding.chat_id); if (chat !== binding.chat_id) contradicted.add(chat); return;
      }
    }
    if (!map.has(binding.chat_id)) map.set(binding.chat_id, binding);
    bounded(map, 200);
  }
  const shownRecords = chat => [...(recordFacts.get(chat) || [])].map(session_id => ({ chat_id: chat, session_id }));
  // The site's redirect: refused for a chat whose own record a read already showed; two redirects that bind one chat to
  // two sessions, or one session to two chats, contradict.
  function admitRedirect(value) {
    const binding = signals.cleanChatBinding(value);
    if (!binding || binding.basis !== 'cowork-route-redirect' || contradicted.has(binding.chat_id)
      || signals.aliasRefuted(binding, shownRecords(binding.chat_id))) return;
    for (const [chat, other] of redirectBindings) {
      if (chat === binding.chat_id ? other.session_id !== binding.session_id : other.session_id === binding.session_id) {
        contradicted.add(binding.chat_id); if (chat !== binding.chat_id) contradicted.add(chat); return;
      }
    }
    if (!redirectBindings.has(binding.chat_id)) redirectBindings.set(binding.chat_id, binding);
    bounded(redirectBindings, 200);
  }
  // Records the page's own reads showed: a chat with a record of its own is no alias (aliasRefuted).
  function noteRecords(facts) {
    if (!Array.isArray(facts) || !facts.length) return;
    for (const fact of facts) {
      const held = recordFacts.get(fact.chat_id) || new Set();
      recordFacts.delete(fact.chat_id); recordFacts.set(fact.chat_id, held.add(fact.session_id));
      const redirect = redirectBindings.get(fact.chat_id);
      if (redirect && signals.aliasRefuted(redirect, [fact])) voidRedirect(fact.chat_id);
    }
    bounded(recordFacts, 2000);
    settle();
  }
  function voidRedirect(chat) { redirectBindings.delete(chat); voided.delete(chat); voided.add(chat); while (voided.size > 200) voided.delete(voided.values().next().value); }
  // The chat's title statements are forgotten, so the next publishTitle states them again: Orchestra dropped, or may have
  // dropped, the title it held for the pair (a withdrawal releases the pair; a stated loss drops the tab's title; the page
  // left the chat).
  function forgetTitles(chat) { for (const key of postedTitles) { try { if (JSON.parse(key)[2] === chat) postedTitles.delete(key); } catch (_) {} } }
  function contradict(chat) { if (chat) contradicted.add(chat); if (scope && scope.chat === chat) close(); settle(); }
  // Publish one packet: the binding it carries is the one Orchestra now holds for its chat. A packet of the pair being read is
  // also its latest statement to the store (statedAt: each answer restates the hold, stateHolding). Every packet states that this
  // page states its reads (`states_reads`, Chat Watch 0.9.72): while the store's answer says the row holds outstanding work, a read
  // with nothing new is stated at most every HOLD_STATEMENT_MS, so the store reads this page's silence as a page that stopped reading
  // (the header; lib/browser_chat.js, the frozen-tab rule).
  function publish(detail) {
    if (detail.chat_binding) { published.delete(detail.chat_binding.chat_id); published.set(detail.chat_binding.chat_id, detail.chat_binding); bounded(published, 200); }
    if (scope && detail.session_id === scope.session && detail.chat_binding?.chat_id === scope.chat) scope.statedAt = Date.now();
    window.dispatchEvent(new CustomEvent('chat-watch-cowork-events', { detail: { ...detail, states_reads: true } }));
  }
  // Whether this document's statements now deny a binding it published: the chat is contradicted, bound to another
  // session, or its alias was refuted or outranked. A statement merely forgotten (the bounds) denies nothing.
  function denied(chat, binding) {
    const now = boundSessionOf(chat); // (marks two disagreeing records contradicted)
    if (contradicted.has(chat)) return true;
    return now ? now.session_id !== binding.session_id : redirectBindings.has(chat) || voided.has(chat);
  }
  // A published binding its statements deny is withdrawn from its chat's own page (the relay forwards only the shown
  // chat's packets); one held again before that needs none. The worker drops a packet whose tab has left its chat by
  // the time it posts, so a sent withdrawal is sent again whenever the page shows that chat again (`resend`, a route
  // change): releasing a pair Orchestra no longer holds changes nothing.
  function settle(resend = false) {
    for (const [chat, binding] of published) {
      if (!denied(chat, binding)) continue;
      published.delete(chat); withdrawals.delete(chat); withdrawals.set(chat, { binding, sent: false });
      if (scope && scope.chat === chat) close();
    }
    for (const [chat, { binding }] of withdrawals) {
      if (boundSessionOf(chat)?.session_id === binding.session_id) { withdrawals.delete(chat); published.set(chat, binding); }
    }
    bounded(withdrawals, 200);
    const pending = withdrawals.get(signals.pageChatId(location.href));
    if (!pending || disposed || pending.sent && !resend) return;
    pending.sent = true;
    const binding = pending.binding;
    // Orchestra drops what the pair held (its row and title): a later binding of the chat states its title again.
    forgetTitles(binding.chat_id);
    window.dispatchEvent(new CustomEvent('chat-watch-cowork-events', { detail: { session_id: binding.session_id, url: pageUrl(), history: false,
      events: [], chat_binding: binding, chat_binding_withdrawn: true, body_consent: bodyEnabled, body_source_epoch: bodySourceEpoch, stream_optin: bodyEnabled } }));
  }

  async function readText(response, max, controller) {
    if (!response?.ok || !response.body) throw new Error(`unavailable (${response?.status})`);
    const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
    let text = '';
    try {
      for (;;) {
        const chunk = await reader.read(); if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
        if (text.length > max) { controller?.abort(); throw new Error('bound'); }
      }
      return text + decoder.decode();
    } finally { try { reader.releaseLock(); } catch (_) {} }
  }
  async function readJson(url, controller, max) {
    const response = await pageFetch.call(window, url, { method: 'GET', credentials: 'same-origin',
      headers: { 'anthropic-version': NATIVE_API_VERSION }, signal: controller.signal });
    if (response.url && response.url !== url) throw new Error('redirected');
    return JSON.parse(await readText(response, max, controller));
  }

  // ---- the page's own responses ----
  async function observeSessionRead(response, requestUrl, requestPage, at) {
    try {
      const sid = SESSION_READ.exec(requestUrl)?.[1];
      const body = JSON.parse(await readText(response, MAX_SESSION_TEXT, null));
      if (signals.pageSessionId(requestPage) === sid) {
        // The page's own read of the session it shows (noted when it answered, before the page could act on it):
        // an answer naming another session was no read of it, and binds nothing it carried the page to.
        const session = body?.session ?? body?.response_shape;
        if (session?.id !== sid) {
          if (coworkRead?.session_id === sid) coworkRead = null;
          for (const [chat, binding] of redirectBindings) if (binding.session_id === sid) voidRedirect(chat);
          settle();
        }
        return;
      }
      const stated = signals.sessionConversationBinding(requestPage, requestUrl, body, new Date(at).toISOString());
      if (stated?.contradiction) contradict(signals.pageChatId(requestPage));
      else if (stated?.binding) { admit(sessionBindings, stated.binding); settle(); requestRead(); }
      else if (current()?.session_id === sid) requestRead();
    } catch (_) { /* an unreadable response states nothing */ }
  }
  async function observeList(response, requestUrl, at, answeredAt, shown) {
    try {
      const body = JSON.parse(await readText(response, MAX_LIST_TEXT, null));
      const bindings = signals.conversationListBindings(requestUrl, body, new Date(at).toISOString());
      for (const binding of bindings || []) admit(listBindings, binding);
      if (shown) noteRecords(signals.chatRecordsShown(requestUrl, response.status, body));
      if (shown) noteResearchOrg(requestUrl, signals.chatRecordsShown(requestUrl, response.status, body));
      noteNames(signals.chatNameFacts(requestUrl, body, new Date(answeredAt).toISOString()));
      settle();
      if (current()) requestRead();
    } catch (_) {}
  }
  // One watched read's answer (`response`: the page's own answer, read through copies, or, `owned`, this observer's held
  // copy of it, read itself or dropped unread): a chat record GET states its chat's record by its status alone and is read
  // for its name under body consent only; a session object or a chat list is read whole.
  function answer(watch, response, answeredAt, owned = false) {
    const copy = () => owned ? response : response.clone(), shown = response?.redirected !== true;
    if (watch.kind === 'record') {
      if (shown) noteRecords(signals.chatRecordsShown(watch.url, response?.status, null));
      if (shown) noteResearchOrg(watch.url, signals.chatRecordsShown(watch.url, response?.status, null));
      // Read for its name under body consent, and under either consent for the reports of the chat's researches (ids and clock only).
      if ((bodyEnabled || enabled) && response?.ok) void observeRecord(copy(), watch.url, answeredAt, shown);
      else if (owned) discard(response);
    } else if (watch.kind === 'session') void observeSessionRead(copy(), watch.url, watch.page, watch.at);
    else if (watch.kind === 'research') {
      if (shown && response?.ok) void observeResearch(copy(), watch.url, watch.page, answeredAt);
      else if (owned) discard(response);
    } else void observeList(copy(), watch.url, watch.at, answeredAt, shown);
  }
  // ---- the research a bound turn launched (the header) ----
  // The page's own read of one research's status, answered 2xx and read whole: its root status word is this document's newest
  // statement of that research when the read was made on that chat's own page. An answer that states no status word states nothing.
  // This reader's own read (pollResearch, `pageOwn` false) is read the same way; only the page's own read gives the URL kept for it.
  // Resolves true when the answer stated a status word (pollResearch counts the own reads that state none), and a status read ends the
  // research's loss (researchLost) unless it is an older running answer than that loss. An answer read once the page no longer shows that
  // chat is no statement of this visit (endVisit) and is not kept.
  async function observeResearch(response, requestUrl, requestPage, answeredAt, pageOwn = true) {
    try {
      const read = signals.researchStatusRead(requestUrl);
      if (!read || signals.pageChatId(requestPage) !== read.chat_id) { discard(response); return false; }
      const status = signals.researchRootStatus(await readText(response, RESEARCH_TEXT, null));
      if (!status || disposed || signals.pageChatId(location.href) !== read.chat_id) return false;
      const key = `${read.chat_id} ${read.task_id}`, observed_at = new Date(answeredAt).toISOString(), held = researchReads.get(key);
      if (held && held.observed_at > observed_at) return true; // an earlier answer arriving late
      researchReads.delete(key); researchReads.set(key, { chat_id: read.chat_id, task_id: read.task_id, status, observed_at, url: pageOwn ? requestUrl : held?.url || '' });
      bounded(researchReads, 100);
      const lost = researchLost.get(key), polled = researchPolled.get(key);
      if (lost && (signals.researchEnd(status) !== 'running' || observed_at >= lost.at)) researchLost.delete(key);
      if (polled && !researchLost.has(key)) polled.failures = 0;
      const binding = current();
      if (!binding || binding.chat_id !== read.chat_id) return true;
      // A research the reads have not joined to its launcher call yet: the next read may (its result was written after the last one).
      if (!researchLinks.get(binding.session_id)?.tasks.has(read.task_id)) requestRead();
      else publishResearch();
      return true;
    } catch (_) { return false; /* an unreadable answer states nothing */ }
  }
  // The launcher calls one history read of the bound session showed, joined to the research task each one's own result states, with
  // that result record's place and clock, and the session's latest root query (the opening of the window the store reads,
  // lib/browser_cowork.js servedHold: nativeQueryId). `whole`: the read restated the whole history, so its latest query is found anew;
  // `readAt`: the read's own clock; `sentAt`: the page clock of this document's own send of this chat in this visit, made before the read
  // began (lastOwnSend; 0: none); `chat`: the bound chat (its own send of an earlier visit: ownSends).
  // The first read of the session in one reading of the pair (from the scope's opening to its close: the page leaving the chat, its
  // binding lost, or both consents off) is its baseline (the header): a launcher result that read finds was already in the history, not
  // seen to arrive, unless this visit's own send of the chat came before that read and the result's own clock is no earlier than that
  // send less OWN_SEND_CLOCK_MS. A result a later read of the same reading finds first arrived while this document read the session.
  // A result the baseline found without seeing it arrive is `found` (its status is read before that read's history, read), and `own` when
  // the latest query is this document's own send of the chat (its latest, ownSends: the query's own clock within OWN_SEND_CLOCK_MS of it)
  // and none of this document's earlier reads of the session reached the result (readTops).
  function noteResearchLinks(sessionId, records, whole = false, readAt = iso(), sentAt = 0, chat = '') {
    const prior = researchLinks.get(sessionId), baseline = !prior;
    const held = prior || { calls: new Set(), tasks: new Map(), launches: new Map(), query: null, queryAt: NaN };
    const { launches, tasks, results } = signals.researchLaunchTasks(records, held.calls);
    const byTask = new Map(held.tasks);
    for (const [call, task] of tasks) if (!byTask.has(task)) byTask.set(task, call);
    let query = whole ? null : held.query, queryAt = whole ? NaN : held.queryAt, top = -1n;
    for (const e of records) {
      const n = seqOf(e);
      if (n > top) top = n;
      if (n >= 0n && (query === null || n > query) && signals.nativeQueryId(e)) { query = n; queryAt = Date.parse(e.created_at || ''); }
    }
    const sendAt = ownSends.get(chat) || 0, seen = readTops.get(sessionId) ?? -1n;
    const ownQuery = sendAt > 0 && Number.isFinite(queryAt) && Math.abs(queryAt - sendAt) <= OWN_SEND_CLOCK_MS;
    const launched = new Map(held.launches);
    for (const [call, task] of tasks) {
      const result = results?.get(call), sequence = seqOf(result);
      if (launched.has(call) || sequence < 0n) continue;
      const resultAt = Date.parse(result.created_at || '');
      const arrived = !baseline || sentAt > 0 && Number.isFinite(resultAt) && resultAt >= sentAt - OWN_SEND_CLOCK_MS;
      const own = !arrived && ownQuery && query !== null && sequence > query && sequence > seen;
      launched.set(call, { task, sequence, created_at: result.created_at, read_at: readAt, arrived, found: !arrived, own, checked: false });
    }
    while (launches.size > 50) launches.delete(launches.values().next().value);
    bounded(byTask, 50); bounded(launched, 50);
    researchLinks.delete(sessionId); researchLinks.set(sessionId, { calls: launches, tasks: byTask, launches: launched, query, queryAt });
    bounded(researchLinks, 50);
    if (top > seen) { readTops.delete(sessionId); readTops.set(sessionId, top); bounded(readTops, 50); }
  }
  // The researches the session's latest root query launched (each joined launcher call whose result comes after that query's own record):
  // [{ call, task, created_at, read_at, arrived, found, own, checked }] in launch order. An earlier turn's research is none of them.
  function latestLaunches(sessionId) {
    const links = researchLinks.get(sessionId);
    if (!links || links.query === null) return [];
    return [...links.launches].filter(([call, l]) => l.sequence > links.query && links.tasks.get(l.task) === call)
      .sort((a, b) => a[1].sequence < b[1].sequence ? -1 : a[1].sequence > b[1].sequence ? 1 : 0)
      .map(([call, l]) => ({ call, task: l.task, created_at: l.created_at, read_at: l.read_at, arrived: l.arrived === true, found: l.found === true,
        own: l.own === true, checked: l.checked === true }));
  }
  // The page's own org path for each chat one of its own chat list or chat record GETs showed (cowork-watch-signals.js researchOrg): the
  // first source of the status URL this reader builds for a research of that chat (pollResearch). A chat shown under two orgs has none.
  function noteResearchOrg(requestUrl, shown) {
    const org = signals.researchOrg(requestUrl);
    if (disposed || !org || !Array.isArray(shown)) return;
    for (const record of shown) {
      if (typeof record?.chat_id !== 'string') continue;
      const held = researchOrgs.get(record.chat_id);
      researchOrgs.delete(record.chat_id);
      researchOrgs.set(record.chat_id, held === undefined || held.toLowerCase() === org.toLowerCase() ? held || org : '');
    }
    bounded(researchOrgs, 200);
  }
  // The page's own org path as any one of its own claude.ai /api/organizations/<org>/ requests names it (cowork-watch-signals.js
  // researchPageOrg; Chat Watch 0.9.69, the batch 9 re-review S1): '' once two of them name different orgs.
  function notePageOrg(requestUrl) {
    const org = signals.researchPageOrg(requestUrl);
    if (disposed || !org || pageOrg === '') return;
    pageOrg = pageOrg === null || pageOrg.toLowerCase() === org.toLowerCase() ? pageOrg || org : '';
  }
  // The org path of the status URL for a research of `chat`: its own chat list or record GETs' (none once two disagree), else the page's.
  function researchOrgFor(chat) {
    const own = researchOrgs.get(chat);
    return own !== undefined ? own : pageOrg || '';
  }
  // Publish one statement of each research of the bound pair whose launcher call the session's records state, the newest this document
  // holds: its loss (researchLost: unreadable), else the newest the page's own reads, this reader's own reads or the chat record's report
  // stated, else, for a research the latest query launched whose launch this document saw arrive, its launch (started); when it changed
  // since it was last published, or every one (`all`) after a read that restated the whole history. While a read of the pair waits on the
  // first status reads of what its first read found (read, firstStatusReads), nothing is published: that read publishes them right after,
  // before its history.
  function publishResearch(all = false) {
    const binding = current();
    if (disposed || !binding || !(enabled || bodyEnabled)) return;
    if (scope?.waiting && scope.session === binding.session_id && scope.chat === binding.chat_id) return;
    const tasks = researchLinks.get(binding.session_id)?.tasks;
    if (!tasks) return;
    const held = new Map();
    for (const l of latestLaunches(binding.session_id))
      if (l.arrived) held.set(l.task, signals.researchLaunchStatement(binding, l.call, l.task, l.created_at, l.read_at));
    const statementOf = (task, status, observed_at) => signals.cleanResearchStatus({ chat_id: binding.chat_id, session_id: binding.session_id,
      task_id: task, tool_use_id: tasks.get(task), status, observed_at }, binding.session_id, binding.chat_id);
    for (const read of researchReads.values())
      if (read.chat_id === binding.chat_id && tasks.get(read.task_id)) held.set(read.task_id, statementOf(read.task_id, read.status, read.observed_at));
    for (const lost of researchLost.values())
      if (lost.chat_id === binding.chat_id && tasks.get(lost.task_id)) held.set(lost.task_id, statementOf(lost.task_id, signals.RESEARCH_UNREADABLE, lost.at));
    for (const statement of held.values()) {
      if (!statement) continue;
      const key = `${binding.chat_id} ${binding.session_id} ${statement.task_id}`, stated = JSON.stringify([statement.tool_use_id, statement.status]);
      if (!all && researchPublished.get(key) === stated) continue;
      researchPublished.delete(key); researchPublished.set(key, stated); bounded(researchPublished, 200);
      publish({ session_id: binding.session_id, url: pageUrl(), history: false, events: [], chat_binding: binding, research_status: statement,
        body_consent: bodyEnabled, body_source_epoch: bodySourceEpoch, stream_optin: bodyEnabled });
    }
  }
  const discard = response => { try { void response?.body?.cancel?.()?.catch?.(() => {}); } catch (_) {} };
  // ---- consent not yet stated ----
  // The relay (content-chatgpt.js, document_idle) states the stored settings only after its asynchronous storage read; its
  // statement before that is its default (settings_known false), and before its first one this document's consent is not
  // known at all -- not off. The page's own reads answered meanwhile are held unread (a copy of each answer, at most
  // HOLD_MAX for HOLD_MS) and answered as above once the relay states the settings: under the consent it states (a name
  // under body consent only), or dropped unread (both off, or no statement in time). Live 2026-11-05 (the lane's issue note:
  // after one reload the page's chat-list read came before Chat Watch's config) and 2026-11-07 (merged-WB4, merged-W1): a
  // reload's own boot reads -- its session object, its chat list, its chat record -- answered before the relay's statement,
  // and the page reads them again only when it moves, so the reloaded page stated no binding and no name (statements list 0,
  // names 0, titles 0 after 15 s) until it went to /recents and back, and the checkpoint plan refused the run.
  let known = false, holdTimer = null;
  const held = [];
  const HOLD_MS = 30000, HOLD_MAX = 16;
  function hold(watch, copy, answeredAt) {
    held.push({ watch, copy, answeredAt });
    while (held.length > HOLD_MAX) discard(held.shift().copy);
    if (!holdTimer) holdTimer = setTimeout(() => { holdTimer = null; release(false); }, HOLD_MS);
  }
  function release(read) {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    for (const entry of held.splice(0)) {
      if (!read || disposed) { discard(entry.copy); continue; }
      try { answer(entry.watch, entry.copy, entry.answeredAt, true); } catch (_) { discard(entry.copy); }
    }
  }
  // The page's own GET of a chat conversation record (body consent only: its body is the conversation).
  async function observeRecord(response, requestUrl, answeredAt, shown = true) {
    try {
      const body = JSON.parse(await readText(response, MAX_LIST_TEXT, null)), observedAt = new Date(answeredAt).toISOString();
      noteNames(signals.chatNameFacts(requestUrl, body, observedAt));
      if (shown) noteResearchReports(signals.researchReportTasks(requestUrl, body, observedAt));
      if (current()) requestRead();
    } catch (_) {}
  }
  // A research whose report the chat's own record states has completed, at that record's clock (the header; live merged-DR3: the page
  // read the research's status once and followed its end through the chat record alone). A later status read may still say more.
  function noteResearchReports(reports) {
    if (disposed || !Array.isArray(reports) || !reports.length) return;
    let changed = false;
    for (const report of reports) {
      const key = `${report.chat_id} ${report.task_id}`, held = researchReads.get(key);
      // A newer read stands; so does an end a status read already stated (its own word: completed, failed or stopped).
      if (held && (held.observed_at > report.observed_at || ['completed', 'failed', 'stopped'].includes(signals.researchEnd(held.status)))) continue;
      researchReads.delete(key); researchReads.set(key, { chat_id: report.chat_id, task_id: report.task_id, status: 'completed', observed_at: report.observed_at, url: held?.url || '' });
      // The report is the research's end: whatever its clock, it ends a loss this document stated of it.
      researchLost.delete(key);
      changed = true;
    }
    if (!changed) return;
    bounded(researchReads, 100);
    publishResearch();
  }
  // Keep each chat's newest name by its record's native clock, never by when the read arrived.
  function noteNames(facts) {
    if (!bodyEnabled || disposed || !Array.isArray(facts)) return;
    for (const fact of facts) {
      const held = chatNames.get(fact.chat_id), order = held ? signals.nativeClockOrder(fact.updated_at, held[0].updated_at) : 1;
      if (order === 1) { chatNames.delete(fact.chat_id); chatNames.set(fact.chat_id, [fact]); }
      else if (order === 0 && !held.some(f => f.text === fact.text) && held.length < 3) held.push(fact);
    }
    while (chatNames.size > 200) chatNames.delete(chatNames.keys().next().value);
  }
  // The bound page's title statement(s): its chat's newest name(s), each published once per body consent revision.
  function publishTitle() {
    const binding = current();
    if (disposed || !bodyEnabled || !binding) return;
    for (const fact of chatNames.get(binding.chat_id) || []) {
      const statement = signals.chatTitle(fact, binding);
      const key = statement && JSON.stringify([bodySourceEpoch, statement.session_id, statement.chat_id, statement.updated_at, statement.text]);
      if (!statement || postedTitles.has(key)) continue;
      postedTitles.add(key);
      while (postedTitles.size > 50) postedTitles.delete(postedTitles.values().next().value);
      publish({
        session_id: binding.session_id, url: pageUrl(), history: false, events: [], chat_binding: binding,
        native_title: statement, title_body_source_epoch: bodySourceEpoch, title_observed_at: statement.observed_at,
        body_consent: bodyEnabled, body_source_epoch: bodySourceEpoch, stream_optin: true,
      });
    }
  }
  function ChatFetch(input, init) {
    let watch = null;
    try {
      // A read is watched under either consent, and while no consent is known yet (held until it is).
      if ((!known || enabled || bodyEnabled) && !disposed) {
        const raw = typeof input === 'string' || input instanceof URL ? String(input) : input?.url;
        const method = String(init?.method || input?.method || 'GET').toUpperCase();
        const url = new URL(raw, location.href).href;
        if (method === 'GET' && SESSION_READ.test(url)) watch = { kind: 'session', url, page: location.href, at: Date.now() };
        else if (method === 'GET' && signals.conversationListBindings(url, { data: [] }, iso())) watch = { kind: 'list', url, at: Date.now() };
        else if (method === 'GET' && signals.chatRecordsShown(url, 404, null)) watch = { kind: 'record', url, at: Date.now() };
        else if (method === 'GET' && signals.researchStatusRead(url)) watch = { kind: 'research', url, page: location.href, at: Date.now() };
        // The page's own send (bound or not: a /new send binds only after it), the time a first read's launch is held to (the header).
        // Only a POST whose body states the send action is a send (Chat Watch 0.9.72, live 2026-11-17: the site posts other actions to
        // the same RPC, such as the chat's automatic rename, and a reloaded document that never sent read `own_send` "this chat"): the
        // body's one top-level action field, read by its tags and lengths alone (claude-chat-tree-signals.js performAction: field 2 a
        // send, 3 the Stop, 15 an action before a send), never a value of it. A body of any other action or shape is no send; any
        // PerformAction still asks for a read.
        else if (method === 'POST' && url === PERFORM_ACTION) {
          if (chatTreeSignals?.performAction?.(init?.body)?.action === 'send') {
            lastOwnSend = { at: Date.now(), chat: signals.pageChatId(location.href) };
            noteOwnSend(lastOwnSend.chat, lastOwnSend.at);
          }
          if (current()) requestRead();
        }
        notePageOrg(url);
      }
    } catch (_) { watch = null; }
    // A read watched while consent was not yet known (`early`) is read only under the consent stated by the time it answers.
    if (watch) watch.early = !known;
    const result = pageFetch.apply(this, arguments);
    if (!watch) return result;
    return Promise.resolve(result).then(response => {
      try {
        if (watch.early && known && !enabled && !bodyEnabled) return response;
        // A /cowork/<cse> page's own read of its session, as soon as it answers: the site's client-side redirect to
        // /chat/<alias> follows that answer, before this observer could finish reading its body.
        if (watch.kind === 'session' && response?.ok && signals.pageSessionId(watch.page) === SESSION_READ.exec(watch.url)?.[1]
          && signals.pageSessionId(location.href) === SESSION_READ.exec(watch.url)?.[1]) coworkRead = { session_id: SESSION_READ.exec(watch.url)[1], at: Date.now() };
        // Whether a chat has a record of its own is the answer's status to the exact request (a redirected answer is no
        // answer of it); a record's body is the conversation, read for its name under body consent only (answer). Before
        // the relay states consent, a copy of the answer is held unread (hold).
        const answeredAt = Date.now();
        if (known) answer(watch, response, answeredAt);
        else hold(watch, response.clone(), answeredAt);
      } catch (_) {}
      return response;
    });
  }
  if (typeof pageFetch === 'function') window.fetch = ChatFetch;

  // ---- route: pushState/replaceState emit no event (design-watch-main.js) ----
  // `via` is how the page moved: 'pushState' or 'replaceState' (the page's own history call), 'popstate' (Back/Forward)
  // or 'poll'. Only the site's own replaceState can be its redirect (coworkRedirectBinding).
  function routeChanged(via) {
    const next = location.href;
    if (next === route) return;
    const redirect = signals.coworkRedirectBinding({ fromUrl: route, toUrl: next, sessionRead: coworkRead, at: Date.now(), via });
    // The /cowork page's read of its session states one redirect at most: leaving that page consumes it.
    if (signals.pageSessionId(next) !== coworkRead?.session_id) coworkRead = null;
    // The chat the page leaves: what Orchestra holds of its title may change while the page is away (a loss the store found
    // in a post the page made before it left, answered to a page no longer reading the chat), so a return states its name
    // again. Until 2026-11-08 a return after such a loss left the row's title '' (independent batch review). The visit to that chat ends
    // with it: what this document read of its researches was that visit's (endVisit).
    const left = signals.pageChatId(route), shown = signals.pageChatId(next);
    if (left && left !== shown) { forgetTitles(left); endVisit(left); }
    // An own send made off a chat page is the send of the chat the page's own history call shows next, within OWN_SEND_CLOCK_MS of the
    // send; any other move to a chat (Back/Forward, a move noticed by polling, or one made later) drops it (lastOwnSend).
    if (lastOwnSend && !lastOwnSend.chat && shown) {
      const tied = (via === 'pushState' || via === 'replaceState') && Date.now() - lastOwnSend.at <= OWN_SEND_CLOCK_MS;
      lastOwnSend = tied ? { at: lastOwnSend.at, chat: shown } : null;
      if (tied) noteOwnSend(shown, lastOwnSend.at);
    }
    route = next;
    lastRoute = { via: String(via || ''), redirect: !!redirect };
    if (redirect) admitRedirect(redirect);
    if (scope && scope.chat !== signals.pageChatId(next)) close();
    settle(true);
    if (current()) requestRead();
  }
  const historyPatches = [];
  for (const name of ['pushState', 'replaceState']) {
    try {
      const history = globalThis.history, own = history && Object.getOwnPropertyDescriptor(history, name);
      if (!history || own && (own.configurable !== true || typeof own.value !== 'function')) continue;
      const original = history[name];
      if (typeof original !== 'function') continue;
      const wrapper = function observedHistoryState(...args) {
        const result = Reflect.apply(original, this, args);
        try { routeChanged(name); } catch (_) {}
        return result;
      };
      Object.defineProperty(history, name, { value: wrapper, writable: true, configurable: true, enumerable: own ? own.enumerable : false });
      historyPatches.push({ history, name, own, wrapper });
    } catch (_) {}
  }

  // ---- the bound session's own reads ----
  function close() {
    if (!scope) return;
    // Each reading of a pair has its own arrival baseline (noteResearchLinks): a launch this reader did not read as it arrived (the page
    // away from the chat, its binding lost, both consents off) is found by the next reading's first read, a baseline (the batch 9 fix
    // review M1: until Chat Watch 0.9.70 the baseline was the document's first read of the session, kept across visits).
    researchLinks.delete(scope.session);
    scope.controller?.abort(); scope.closed = true; scope = null;
  }
  function open(binding) {
    // The same pair keeps its read position; its basis is the one it is now bound by.
    if (scope && scope.chat === binding.chat_id && scope.session === binding.session_id) { scope.binding = binding; return scope; }
    close();
    // top: the newest sequence published (null: the next read restates the whole history); start: the session's first
    // record as the last whole read found it; lost: the loss this scope last stated, or the store stated for it (its
    // answer: historyReset), until a read publishes ('' when none); ceiling: the top at
    // which the history was found beyond the read ceiling (null when it was not); reset: the store found a post of this
    // pair unjoined (historyReset), so the next read restates the whole history; backoff/retryAt: the wait after a read
    // the request cap ended, and the time before which no read is made (0: none); holding: the store's last word on whether the
    // pair's row still holds outstanding work (observationHold); statedAt: when this pair last posted (publish).
    scope = { chat: binding.chat_id, session: binding.session_id, binding, busy: false, controller: null, top: null, start: null, lost: '',
      ceiling: null, reset: false, backoff: 0, retryAt: 0, closed: false, holding: false, statedAt: 0 };
    return scope;
  }
  const live = own => !disposed && !own.closed && scope === own && (enabled || bodyEnabled) && current()?.session_id === own.session
    && signals.pageChatId(location.href) === own.chat;
  const seqOf = e => /^\d{1,20}$/.test(String(e?.sequence_num ?? '')) ? BigInt(String(e.sequence_num)) : -1n;
  // The opt-in content of exactly the records a post carries.
  const contentFor = records => bodyEnabled && contentSignals?.projectContent
    ? { ...contentSignals.projectContent(records, { browserRoute: true, coworkNotificationReport: true }), ...signals.handoffContent(records) } : null;
  const bySequence = (a, b) => BigInt(a.sequence_num) < BigInt(b.sequence_num) ? -1 : BigInt(a.sequence_num) > BigInt(b.sequence_num) ? 1 : 0;
  // A read that cannot be whole is stated (`code`: cowork-watch-signals.js HISTORY_LOSS), unlike a failed or short read,
  // after which nothing is a fact and the last published state stands.
  const historyLoss = (code, detail) => Object.assign(new Error(detail), { historyLoss: code });
  // One page of the history, as the endpoint answers it (newest first; any order is read by sequence): its records by
  // ascending sequence, its oldest and newest sequence numbers and the cursor it states for older records. A page that is
  // not one contiguous run of distinct sequence numbers, an older page that does not end just below the cursor it was read
  // with, or a cursor other than the page's own oldest record (one that would not move back) is no page of one history.
  function historyPage(body, cursor) {
    const data = Array.isArray(body?.data) ? body.data : null;
    if (!data) throw new Error('history unavailable');
    if (data.length > HISTORY_LIMIT) throw historyLoss('history_inconsistent', 'a history page longer than its limit');
    const rows = data.map(e => ({ e, n: seqOf(e) }));
    if (rows.some(r => r.n < 0n)) throw historyLoss('history_inconsistent', 'a history record without a sequence number');
    rows.sort((a, b) => a.n < b.n ? -1 : a.n > b.n ? 1 : 0);
    for (let i = 1; i < rows.length; i++) {
      if (rows[i].n === rows[i - 1].n) throw historyLoss('history_inconsistent', 'a history sequence number twice');
      if (rows[i].n !== rows[i - 1].n + 1n) throw historyLoss('history_inconsistent', 'a gap in a history page');
    }
    const oldest = rows.length ? rows[0].n : null, newest = rows.length ? rows.at(-1).n : null;
    if (cursor !== null && newest !== cursor - 1n) throw historyLoss('history_inconsistent', 'an older page that does not end below its cursor');
    const stated = body.next_cursor;
    if (stated === undefined || stated === null || stated === '') return { records: rows.map(r => r.e), oldest, newest, next: null };
    if (typeof stated !== 'string' || !/^\d{1,20}$/.test(stated) || oldest === null || BigInt(stated) !== oldest)
      throw historyLoss('history_inconsistent', 'a history cursor that is not its page\'s oldest record');
    return { records: rows.map(r => r.e), oldest, newest, next: oldest };
  }
  // The worker quota report (account_limits) a read states, as a /cowork page states its own (spoofer.js emitCoworkQueryLimits):
  // the session's own records from its latest root query on (cowork-watch-signals.js queryLimitRoot, read through this page's
  // binding, so the PerformAction send that names no session is the session's own) through the read's top, projected for the
  // quota alone, with their witness. Under the page's metadata consent only; a read with the consent off states it off, so
  // Orchestra drops a report it held. A latest query with no rate_limit_event after it states that no report is available
  // (an earlier query's report is never kept for it), and a window longer than one packet is a refusal, not a part.
  // `refused`: the read could not be made whole (a stated history loss): the report source is refused, so a held one leaves at once.
  function queryLimitPacket(own, records, eventSource, page, consent, epoch, { refused = false } = {}) {
    const base = { provider: 'claude', session_id: own.session, url: page, chat_binding: own.binding, history: true,
      ...(eventSource ? { event_source: eventSource } : {}), metadata_consent: consent === true, metadata_source_epoch: epoch };
    if (consent !== true) return signals.normalizeQueryLimitPacket({ ...base, source_available: false, events: [] });
    if (refused) return signals.normalizeQueryLimitPacket({ ...base, source_available: false, source_refused: true, events: [] });
    let start = -1;
    for (let i = records.length - 1; i >= 0 && start < 0; i--) if (signals.queryLimitRoot(records[i], { bound: true })) start = i;
    if (start < 0) return signals.normalizeQueryLimitPacket({ ...base, source_available: false, events: [] });
    const cohort = records.slice(start);
    if (cohort.length > PACKET_EVENTS) return signals.normalizeQueryLimitPacket({ ...base, source_available: false, source_refused: true, events: [] });
    const witness = signals.queryLimitResponseWitness(cohort, { session_id: own.session, history: true, event_source: eventSource, chat_binding: own.binding });
    const events = signals.projectQueryLimitEvents(cohort, { sessionId: own.session });
    const rated = cohort.some(e => e?.payload?.type === 'rate_limit_event');
    return signals.normalizeQueryLimitPacket({ ...base, response_witness: witness, source_available: rated && !witness.invalid_queries,
      ...(witness.invalid_queries ? { source_refused: true } : {}), events });
  }
  // A read that found nothing new while the store's last word on the pair says its row still holds outstanding work: the empty
  // statement of the binding (the shape of the relay's DOM keep-alive and of this reader's title statement), at most every
  // HOLD_STATEMENT_MS since the pair last posted. It carries no record; its answer restates the hold or ends it.
  function stateHolding(own, page) {
    if (!own.holding || !live(own) || Date.now() - own.statedAt < HOLD_STATEMENT_MS) return;
    publish({ session_id: own.session, url: page, history: false, events: [], chat_binding: own.binding,
      body_consent: bodyEnabled, body_source_epoch: bodySourceEpoch, stream_optin: bodyEnabled });
  }
  let lastPages = 0;
  async function read() {
    const binding = current();
    if (disposed || !binding || !(enabled || bodyEnabled)) { close(); return; }
    publishTitle();
    const own = open(binding);
    if (own.busy) { if (Date.now() - own.startedAt > READ_TIMEOUT_MS) own.controller?.abort(); return; }
    // The request cap ended this pair's last read: none is made before its backoff ends (CAP_BACKOFF_MS).
    if (own.retryAt && Date.now() < own.retryAt) return;
    own.busy = true; own.startedAt = lastReadAt = Date.now(); reads++;
    // This visit's own send of this chat before the read began (lastOwnSend: made on its page, or off a chat page and followed by the
    // page's own move here; noteResearchLinks: a first read's launch arrived after it). A send not yet tied to a chat counts for none.
    const sentAt = lastOwnSend && lastOwnSend.chat === own.chat ? lastOwnSend.at : 0;
    const capturedBody = bodyEnabled, capturedEpoch = bodySourceEpoch, page = pageUrl();
    const capturedMetadata = metadataConsent, capturedMetadataEpoch = metadataSourceEpoch;
    // The metadata consent this read's posts state: the revision it was made under, when the relay has stated one.
    const metadataStatement = () => METADATA_EPOCH.test(capturedMetadataEpoch)
      ? { metadata_consent: capturedMetadata === true, metadata_source_epoch: capturedMetadataEpoch } : {};
    const controller = own.controller = new AbortController();
    // Each request has its own bound (a pulse or poll cuts one past it): a whole read makes one per 500 records.
    let timeout = null;
    const get = (url, max) => {
      clearTimeout(timeout); own.startedAt = Date.now(); timeout = setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
      return readJson(url, controller, max);
    };
    const sessionUrl = `https://claude.ai/v1/code/sessions/${own.session}`;
    const historyUrl = cursor => `${sessionUrl}/events?limit=${HISTORY_LIMIT}${cursor === null ? '' : `&cursor=${cursor}`}`;
    try {
      const body = await get(sessionUrl, MAX_SESSION_TEXT);
      const session = body?.session ?? body?.response_shape;
      if (session?.id !== own.session) throw new Error('the session object names another session');
      const observedAt = iso();
      const stated = signals.sessionConversationBinding(page, sessionUrl, body, observedAt);
      if (stated?.contradiction) { contradict(own.chat); throw new Error('the session object names another chat'); }
      const lastEventAt = Date.parse(session.last_event_at || '');
      const latest = historyPage(await get(historyUrl(null), MAX_TEXT), null);
      const newest = Math.max(-Infinity, ...latest.records.map(e => Date.parse(e?.created_at || '')).filter(Number.isFinite));
      if (Number.isFinite(lastEventAt) && !(newest >= lastEventAt)) throw new Error('history does not reach the session\'s last event');
      const top = latest.newest ?? -1n;
      // A history found beyond the ceiling stays beyond it while it reaches that top (records are only appended): its
      // older pages are not read again.
      const beyond = () => { own.ceiling = top; return historyLoss('history_ceiling', 'the history is beyond the read ceiling'); };
      if (own.ceiling !== null) { if (top >= own.ceiling) throw beyond(); own.ceiling = null; }
      // The store found a post of this pair unjoined (historyReset): this read restates the whole history. Read here, at a
      // read's start, so a read already in flight when the word came cannot move the published top past it.
      if (own.reset) { own.reset = false; own.top = null; own.start = null; }
      // The records to publish: the whole history (no published top), or those above the published top's overlap. Older
      // pages are read only while the records read so far do not reach that far down. The records read run contiguously
      // from `oldest` to the top (historyPage), so with older ones still to read, a read already holding the ceiling's
      // worth is a history beyond it, however many records each page held. HISTORY_PAGES bounds the requests: a read that
      // bound ends first (pages shorter than their limit, older records still to read) cannot be whole, a stated loss of
      // its own (history_request_cap, never the ceiling), after which reads back off (CAP_BACKOFF_MS). Until 2026-11-08 the
      // bound counted pages as if each were full, so short pages that still state a cursor stated the ceiling (sticky)
      // for a session far under it; then (independent batch review) the cap stated nothing, and every 5 s poll repeated
      // its session read and ten page requests and published nothing.
      const floor = own.top === null ? null : own.top - OVERLAP;
      let records = latest.records, oldest = latest.oldest, next = latest.next, pages = 1;
      while ((own.top === null || top > own.top) && next !== null && (floor === null || oldest > floor + 1n)) {
        if (top - oldest + 1n >= BigInt(HISTORY_CEILING)) throw beyond();
        if (pages >= HISTORY_PAGES) throw historyLoss('history_request_cap', 'history pages shorter than their limit: the read reached its request cap');
        const older = historyPage(await get(historyUrl(next), MAX_TEXT), next);
        records = [...older.records, ...records]; oldest = older.oldest; next = older.next; pages++;
      }
      lastPages = pages;
      // The session's first record: the oldest page read, once one states no older records; else the last whole read's.
      const start = next === null ? oldest : own.start;
      if (start !== null && top >= 0n && top - start + 1n > BigInt(HISTORY_CEILING)) throw beyond();
      const ids = new Set();
      for (const e of records) {
        if (typeof e?.event_id !== 'string') continue;
        if (ids.has(e.event_id)) throw historyLoss('history_inconsistent', 'a history record identity twice');
        ids.add(e.event_id);
      }
      if (!live(own)) return;
      // The researches the session's records launched (the header): which launcher call started each research task, whether this
      // document saw each launch arrive, and the latest query (a whole read finds it anew).
      noteResearchLinks(own.session, records, floor === null, iso(), sentAt, own.chat);
      // The body consent revision moved while this read was in flight: it states nothing under either revision (its
      // content belongs to the old one, and an opt-in off under the new one would withdraw the session's content). The
      // revision's reset (config: the whole history again) stands, and the next read discloses it under the new one.
      if (capturedBody !== bodyEnabled || capturedEpoch !== bodySourceEpoch) { readWanted = true; lastError = 'body consent moved during the read'; return; }
      // So does a read across a metadata consent revision: its cost statements belong to the old one.
      if (capturedMetadata !== metadataConsent || capturedMetadataEpoch !== metadataSourceEpoch) { readWanted = true; lastError = 'metadata consent moved during the read'; return; }
      // Nothing new: the published state stands (a research a status was read for first may be joined by now). While the row
      // still holds outstanding work, the read states so (stateHolding).
      if (own.top !== null && top <= own.top) { lastError = null; publishResearch(); stateHolding(own, page); return; }
      // A launch this reading's first read found without seeing it arrive, of which this document holds no statement (a return to the chat,
      // a reload, a reopen; the fix review of 0.9.70, M1 and N3): its status is read first, once per visit, so the post that may carry the
      // turn's settle finds what that read states (the header). Where it states nothing, the document's own launch is stated `started`.
      const unread = foundUnstated(own);
      if (unread.length) {
        own.waiting = true;
        try { await firstStatusReads(own, unread); } finally { own.waiting = false; }
        if (!live(own)) return;
        if (capturedBody !== bodyEnabled || capturedEpoch !== bodySourceEpoch) { readWanted = true; lastError = 'body consent moved during the read'; return; }
        if (capturedMetadata !== metadataConsent || capturedMetadataEpoch !== metadataSourceEpoch) { readWanted = true; lastError = 'metadata consent moved during the read'; return; }
        checkFound(own, unread);
      }
      const batch = floor === null ? records : records.filter(e => seqOf(e) > floor);
      const level = signals.cleanLevel({ ...(signals.sessionLevel(page, sessionUrl, body, own.binding) || { effort: null, model: session.config?.model }), observed_at: observedAt });
      const bodyCurrent = capturedBody && bodyEnabled && capturedEpoch === bodySourceEpoch;
      // The page's title is its chat's own name (publishTitle). Only an alias page whose chat no read has named states
      // its session's own title here (sessionTitle refuses a session that names a chat).
      const sessionNamed = bodyCurrent && own.binding.basis === 'cowork-route-redirect' && !chatNames.has(own.chat);
      const title = sessionNamed ? signals.sessionTitle(page, sessionUrl, body, observedAt, own.binding) : null;
      const eventSource = signals.cleanEndpoint(`${sessionUrl}/events`);
      // The witness is the whole read's: every record through its top was observed (published now or before).
      const responseWitness = signals.responseWitness(records, { event_source: eventSource, session_id: own.session, history: true });
      // One packet per PACKET_EVENTS records, oldest first: each part extends the contiguous history the store holds, and
      // every part but the last states that the read continues (the served state moves only at the last part, which holds
      // the newest records). The session object's statements (level, an alias page's title) ride on the last part.
      const parts = [];
      for (let i = 0; i < batch.length; i += PACKET_EVENTS) parts.push(batch.slice(i, i + PACKET_EVENTS));
      if (!parts.length) parts.push([]);
      // The worker quota report of the read's newest records rides on its last part, under the consent the read was made under.
      const quota = METADATA_EPOCH.test(capturedMetadataEpoch)
        ? queryLimitPacket(own, records, eventSource, page, capturedMetadata === true, capturedMetadataEpoch) : null;
      own.top = top; own.start = start; own.backoff = 0; own.retryAt = 0; lastError = null;
      const recovered = !!own.lost; own.lost = '';
      // Each research's statement before the history that holds its launch and the turn's settle (the header: the post carrying the
      // settle finds the research held); every one again before a whole history.
      publishResearch(floor === null);
      parts.forEach((part, i) => {
        // A read under the page's metadata consent projects each completed root result's session cost statement.
        const resultCost = capturedMetadata === true && METADATA_EPOCH.test(capturedMetadataEpoch);
        const last = i === parts.length - 1, events = signals.projectEvents(part, { browserRoute: true, coworkNotificationReport: true, resultCost }).sort(bySequence);
        if (!last && !events.length) return;
        const content = bodyCurrent ? contentFor(part) : null;
        publish({
          session_id: own.session, url: page, history: true, chat_binding: own.binding,
          event_source: eventSource, response_witness: responseWitness, ...(last ? { level } : { history_continues: true }),
          ...(last && sessionNamed ? { native_title: title, title_body_source_epoch: capturedEpoch, title_observed_at: observedAt } : {}),
          events, body_consent: bodyEnabled, body_source_epoch: bodySourceEpoch, stream_optin: bodyCurrent, ...metadataStatement(),
          ...(content && Object.keys(content).length ? { content } : {}), ...(last && quota ? { native_query_limit_metadata: quota } : {}),
        });
      });
      // A research of the latest query no read has stated yet is read at once (pollResearch spaces each research's own reads).
      pollResearch();
      // The stated loss dropped the row's title with it: the chat's name is stated again after the history (publishTitle).
      // A loss is the page's own or the store's (an unjoined post, which the store's answer tells the page of: historyReset);
      // until 2026-11-08 only the page's own restated the name, so after the store's the row's title stayed '' even once a
      // whole read restored the row (independent batch review).
      if (recovered) { forgetTitles(own.chat); publishTitle(); }
    } catch (error) {
      lastError = String(error && error.message || error).slice(0, 120);
      // The history cannot be read whole: the page says so (the row serves unknown and unavailable, not its last state),
      // and its next read restates the whole history; after the request cap, only once its backoff ends.
      if (error?.historyLoss && live(own)) {
        own.top = null; own.start = null; own.lost = error.historyLoss;
        if (error.historyLoss === 'history_request_cap') {
          own.backoff = own.backoff ? Math.min(own.backoff * 2, CAP_BACKOFF_MAX_MS) : CAP_BACKOFF_MS; own.retryAt = Date.now() + own.backoff;
        }
        const quota = METADATA_EPOCH.test(capturedMetadataEpoch)
          ? queryLimitPacket(own, [], null, page, capturedMetadata === true, capturedMetadataEpoch, { refused: true }) : null;
        publish({ session_id: own.session, url: page, history: true, chat_binding: own.binding, events: [],
          source_available: false, source_error: error.historyLoss,
          body_consent: bodyEnabled, body_source_epoch: bodySourceEpoch, stream_optin: bodyEnabled, ...metadataStatement(),
          ...(quota ? { native_query_limit_metadata: quota } : {}) });
      }
    } finally {
      clearTimeout(timeout); own.busy = false; if (own.controller === controller) own.controller = null;
      drain();
    }
  }
  // Page activity asks for a re-read, coalesced to one per DEBOUNCE_MS (code-watch-main.js requestReconcile).
  let readTimer = null, readWanted = false, lastAcceleratedAt = 0;
  function requestRead() {
    if (disposed) return;
    publishTitle();
    if (DEBOUNCE_MS <= 0) { read(); return; }
    readWanted = true; drain();
  }
  function drain() {
    if (!readWanted || disposed) return;
    if (scope?.busy) return;
    const wait = DEBOUNCE_MS - (Date.now() - lastAcceleratedAt);
    if (wait > 0) { if (!readTimer) readTimer = setTimeout(() => { readTimer = null; drain(); }, wait); return; }
    readWanted = false;
    if (readTimer) { clearTimeout(readTimer); readTimer = null; }
    lastAcceleratedAt = Date.now();
    read();
  }
  // The page interval and the worker's pulse share one cadence: a read started within it makes either clock skip (a hung read
  // past its bound is always due, and read() cuts it). In a hidden tab Chrome moves the interval onto its own once-a-second
  // wake-ups, so an interval tick just after a pulse's finished read read again (the header).
  const readDue = () => Date.now() - lastReadAt >= POLL_MS - CADENCE_SLACK_MS;
  function tick() { routeChanged('poll'); if (current()) { if (readDue()) read(); pollResearch(); } else close(); }
  // While a research the bound chat's latest root query launched still reads as running (its launch, the newest status read of it, or
  // nothing yet: found in this document's first read), this reader reads its status again itself (as it reads the session itself), at
  // most once per RESEARCH_POLL_MS each: live
  // merged-DR3/DR4 (2026-11-16) the page read the status once and followed the research's end only through chat record GETs that
  // do not pass through this page-world fetch, so without its own reads the row stayed Working after the report. It reads at the page's
  // own status URL where the page read one, else at the one built from the page's own org path (the header: a reload's or a reopened
  // chat's document that never reads the status still ends the hold). Its answers are read exactly as the page's own (observeResearch).
  // A read still open READ_TIMEOUT_MS after it began is cut (as the history reads are), so one hung request never stops the next; an
  // earlier turn's research and an ended one are never read. A research found in the history (a reloaded or reopened document states no
  // launch of it, the header) is read the same way, so the document states what its status says.
  // The reads are bounded (Chat Watch 0.9.69, the batch 9 re-review S1: a page that never showed the chat's org path read nothing, and
  // non-2xx answers were read again every 10 s for good). An own read that states no status (a non-2xx answer, a failed or cut request, an
  // answer stating no status word) doubles the wait before the next one (10 s, 10 s, 20 s, 40 s from each read's start), and after
  // RESEARCH_FAILED_READS of them in a row (about 70 s) this reader reads that research no more in this visit to the chat; with no status
  // URL for it (no page read of its status, no org path of the page's own requests) for RESEARCH_NO_URL_MS it has read none. Either way the
  // research is unreadable here: researchLost, stated `unreadable` (Orchestra serves a research it held running Unknown, the source lost
  // mid-run, and holds nothing for one it held nothing of), until a status read states it again: the page's own, or, for a research that
  // had no URL, this reader's own once a URL is found (a status read clears the count of failed reads too). The bound and the loss are the
  // visit's (endVisit, the batch 9 fix review N4: until Chat Watch 0.9.70 they held for the document): the next visit reads again at once,
  // at the page's own status URL an earlier visit kept (researchUrls) or the one built from the page's own org path; an own read still open
  // when the visit ends is dropped, never counted.
  const RESEARCH_POLL_MS = 10000, RESEARCH_FAILED_READS = 4, RESEARCH_NO_URL_MS = 60000, researchPolled = new Map();
  function loseResearch(key, chat, task, reason) {
    const held = researchLost.get(key);
    if (held) { held.reason = reason; return; }
    // Dated by the page's clock, as its status reads are (observeResearch), so a later read compares with it.
    researchLost.set(key, { chat_id: chat, task_id: task, at: new Date(Date.now()).toISOString(), reason });
    bounded(researchLost, 100);
    publishResearch();
  }
  function pollResearch() {
    const binding = current();
    if (disposed || !binding || !(enabled || bodyEnabled)) return;
    let n = 0;
    for (const launch of latestLaunches(binding.session_id).reverse()) {
      if (n >= 5) break;
      const key = `${binding.chat_id} ${launch.task}`, read = researchReads.get(key), last = researchPolled.get(key), now = Date.now();
      if (read && signals.researchEnd(read.status) !== 'running') continue;
      const url = read?.url || researchUrls.get(key) || signals.researchStatusUrl(researchOrgFor(binding.chat_id), binding.chat_id, launch.task);
      if (!url) {
        // Since when this visit has had no status URL for it (the no-URL bound counts from there; a URL found resets it).
        if (!last) { researchPolled.set(key, { busy: false, at: 0, failures: 0, noUrlSince: now, cut() {}, drop() {} }); bounded(researchPolled, 50); }
        else if (last.noUrlSince == null) last.noUrlSince = now;
        if (last?.busy && now - last.at > READ_TIMEOUT_MS) last.cut();
        if (now - (last?.noUrlSince ?? now) >= RESEARCH_NO_URL_MS) loseResearch(key, binding.chat_id, launch.task, 'no_url');
        continue;
      }
      if (last) last.noUrlSince = null;
      if ((last?.failures || 0) >= RESEARCH_FAILED_READS) continue;
      n += 1;
      if (last?.busy && now - last.at <= READ_TIMEOUT_MS) continue;
      last?.cut();
      // The wait after the last own read, doubled by each failed one in a row since the first (a cut read counts as failed).
      const failures = last?.failures || 0;
      if (failures >= RESEARCH_FAILED_READS || last?.at && now - last.at < RESEARCH_POLL_MS * 2 ** Math.max(0, failures - 1)) continue;
      const controller = new AbortController(), page = location.href;
      let answered = false, settled = null;
      // `cut`: the read hung past its bound (a failed read); `drop`: the visit ended (endVisit: the read is no longer this visit's, so its
      // answer is neither read nor counted). `done` settles once the read is answered and read, failed, cut or dropped (a read's first
      // status reads wait on it: firstStatusReads).
      const own = { busy: true, at: now, failures, noUrlSince: null, done: new Promise(resolve => { settled = resolve; }),
        cut: () => { if (own.busy) { own.busy = false; controller.abort(); if (!disposed) failed(); } settled(); },
        drop: () => { own.dropped = true; own.busy = false; controller.abort(); settled(); } };
      const failed = () => {
        if (answered || own.dropped) return;
        answered = true; own.failures += 1;
        if (own.failures >= RESEARCH_FAILED_READS) loseResearch(key, binding.chat_id, launch.task, 'failed');
      };
      researchPolled.delete(key); researchPolled.set(key, own); bounded(researchPolled, 50);
      Promise.resolve(pageFetch.call(window, url, { method: 'GET', credentials: 'same-origin', signal: controller.signal }))
        .then(async response => {
          if (!own.busy) { discard(response); return; }
          if (!response?.ok) { discard(response); failed(); return; }
          if (await observeResearch(response, url, page, Date.now(), false)) answered = true;
          else if (own.busy) failed();
        })
        .catch(() => { if (own.busy) failed(); }).finally(() => { own.busy = false; settled(); });
    }
  }
  // ---- the first status read of a launch a visit's first read found (the header; the fix review of 0.9.70, M1 and N3: Chat Watch 0.9.71) ----
  // The latest query's launches this reading's first read found without seeing them arrive whose first status read is still to come, and
  // of which this document holds no statement (no read, report or loss of this visit, no end of an earlier one).
  const foundUnstated = own => latestLaunches(own.session).filter(l => l.found && !l.checked
    && !researchReads.has(`${own.chat} ${l.task}`) && !researchLost.has(`${own.chat} ${l.task}`));
  // Their status read now (pollResearch: its URLs, bounds and backoff), and the read that found them waits for those reads, at most
  // READ_TIMEOUT_MS (an own read still open then is cut, a failed read: a pulse cuts one past its bound too), before it publishes.
  async function firstStatusReads(own, launches) {
    pollResearch();
    const open = launches.map(l => researchPolled.get(`${own.chat} ${l.task}`)).filter(o => o?.busy && o.done);
    if (!open.length) return;
    own.startedAt = Date.now();
    let timer = null;
    await Promise.race([Promise.all(open.map(o => o.done)), new Promise(resolve => { timer = setTimeout(resolve, READ_TIMEOUT_MS); })]);
    clearTimeout(timer);
    for (const o of open) if (o.busy) o.cut();
  }
  // After that wait: each is checked for this visit, and one the document's own (its query this document's own send of an earlier visit,
  // its result above every earlier read of the session) whose first status read stated nothing (failed, cut, or no status URL) is stated
  // `started`: nothing shows it ended. Any other states nothing until a status read states it.
  function checkFound(own, launches) {
    const held = researchLinks.get(own.session)?.launches;
    for (const l of launches) {
      const entry = held?.get(l.call), key = `${own.chat} ${l.task}`;
      if (!entry) continue;
      entry.checked = true;
      if (entry.own && !researchReads.has(key) && !researchLost.has(key)) entry.arrived = true;
    }
  }
  // ---- a visit: the page showing one chat, from its move there until it shows another page (or both consents go off) ----
  // What this document read of a chat's researches is that visit's (the header; the batch 9 fix review M1, N4 and N7, Chat Watch 0.9.70):
  // the visit's own send of the chat, its running status reads (an earlier visit's running read is no statement of this one: posted again
  // before this visit's own read, it re-held an ended research Working where Orchestra held none of it), the research's loss and the bound
  // of this reader's own reads (an own read still open is dropped, never counted), and what it published of them (so this visit states its
  // own reads again). The arrival baseline ends with the reading (close). An end a read stated stands: no research runs again. The page's
  // own status URL a dropped read kept is kept for the next visit's own reads (researchUrls).
  function endVisit(chat) {
    if (!chat) return;
    if (lastOwnSend?.chat === chat) lastOwnSend = null;
    for (const [key, read] of researchReads) {
      if (read.chat_id !== chat || signals.researchEnd(read.status) !== 'running') continue;
      if (read.url) { researchUrls.delete(key); researchUrls.set(key, read.url); }
      researchReads.delete(key);
    }
    bounded(researchUrls, 100);
    for (const [key, lost] of researchLost) if (lost.chat_id === chat) researchLost.delete(key);
    for (const [key, own] of researchPolled) if (key.startsWith(`${chat} `)) { own.drop?.(); researchPolled.delete(key); }
    for (const key of [...researchPublished.keys()]) if (key.startsWith(`${chat} `)) researchPublished.delete(key);
  }
  // The extension worker's pulse keeps the cadence in a hidden tab (code-watch-main.js pulse).
  function pulse() {
    if (disposed) return;
    pulses++; lastPulseAt = Date.now();
    drain();
    if (readDue()) tick(); else pollResearch();
  }
  const config = event => {
    const d = event?.detail || {};
    const nextBody = d.bodyEnabled === true, nextEpoch = typeof d.body_source_epoch === 'string' ? d.body_source_epoch : '';
    const nextMetadata = d.metadata_consent === true, nextMetadataEpoch = typeof d.metadata_source_epoch === 'string' ? d.metadata_source_epoch : '';
    // A consent change re-discloses the whole history under the new consent (as the Cowork page's own reload would); a
    // metadata consent revision too, so the store reads the current turn's result (and its cost) under the new one.
    if ((nextBody !== bodyEnabled || nextEpoch !== bodySourceEpoch || nextMetadata !== metadataConsent || nextMetadataEpoch !== metadataSourceEpoch)
      && scope) scope.top = null;
    metadataConsent = nextMetadata; metadataSourceEpoch = nextMetadataEpoch;
    // Chat names are prose: none is kept once body consent is off; a new consent revision publishes the kept ones again.
    if (!nextBody) chatNames.clear();
    if (nextBody !== bodyEnabled || nextEpoch !== bodySourceEpoch) postedTitles.clear();
    bodyEnabled = nextBody; bodySourceEpoch = nextEpoch; enabled = d.enabled === true;
    // The relay's statement before it read the stored settings is its default, not the setting: consent stays unknown.
    if (d.settings_known !== false) known = true;
    // Both consents off: nothing of the page is read or watched, so the visit to the chat it shows ends here too (endVisit): what it read
    // before is not read again as this visit's once a consent is back.
    if (!enabled && !bodyEnabled) { close(); if (known) endVisit(signals.pageChatId(location.href)); } else if (current()) requestRead();
    // The page's own reads held while consent was unknown are answered under the consent now stated, or dropped unread.
    if (known && held.length) release(enabled || bodyEnabled);
  };
  const popstate = () => routeChanged('popstate');
  // The store's word, in its answer to one of this page's history posts, that the post did not join the history it holds
  // (lib/browser_cowork.js boundTops: a part of an earlier read never reached it, the worker having given up on it or the
  // tab having left the chat by then), relayed by the worker and the isolated relay (content-chatgpt.js). The store states
  // the loss and admits nothing of this pair's later posts until a whole read joins, so the pair's next read restates the
  // whole history (read at that read's start) and is asked for now. The word names the pair only and carries no history.
  // Until 2026-11-08 the page never learned of it: the row stayed unknown and unavailable, and the linked task on its last
  // state, until a reload, a return to the chat or a consent revision (independent batch review).
  // The store's loss drops the tab's title as the page's own does (`lost`): the read that restores the row states the
  // chat's name again after its history.
  const historyReset = event => {
    const d = event?.detail;
    if (disposed || !scope || !d || d.session_id !== scope.session || d.chat_id !== scope.chat) return;
    scope.reset = true; if (!scope.lost) scope.lost = 'history_inconsistent';
    requestRead();
  };
  // The store's word, in its answer to one of this pair's posts, whether the pair's row still holds outstanding work (server.js
  // observation_hold; relayed by the worker and the isolated relay, which hand it on only from a delivered answer that states it, so a
  // post that went unanswered, or an answer of a store that holds none of the session's records yet, leaves the last word). It names
  // the pair only and carries nothing else; while it holds, a read with nothing new states so (stateHolding).
  const observationHold = event => {
    const d = event?.detail;
    if (disposed || !scope || !d || d.session_id !== scope.session || d.chat_id !== scope.chat) return;
    scope.holding = d.hold === true;
  };
  window.addEventListener('chat-watch-stream-config', config);
  window.addEventListener('chat-watch-pulse', pulse);
  window.addEventListener('popstate', popstate);
  window.addEventListener('chat-watch-cowork-history-reset', historyReset);
  window.addEventListener('chat-watch-cowork-hold', observationHold);
  const timer = setInterval(tick, POLL_MS);
  function cleanup() {
    if (disposed) return;
    close(); disposed = true; clearInterval(timer); release(false);
    for (const own of researchPolled.values()) own.cut?.();
    if (readTimer) { clearTimeout(readTimer); readTimer = null; }
    if (window.fetch === ChatFetch) window.fetch = pageFetch;
    for (const patch of historyPatches.splice(0)) {
      try {
        if (Object.getOwnPropertyDescriptor(patch.history, patch.name)?.value !== patch.wrapper) continue;
        if (patch.own) Object.defineProperty(patch.history, patch.name, patch.own); else delete patch.history[patch.name];
      } catch (_) {}
    }
    window.removeEventListener('chat-watch-stream-config', config); window.removeEventListener('chat-watch-pulse', pulse);
    window.removeEventListener('popstate', popstate); window.removeEventListener('chat-watch-cowork-history-reset', historyReset);
    window.removeEventListener('chat-watch-cowork-hold', observationHold);
    window.removeEventListener('pagehide', cleanup);
  }
  window.addEventListener('pagehide', cleanup);
  globalThis.__orchestraCoworkChatCleanup = cleanup;
})();
