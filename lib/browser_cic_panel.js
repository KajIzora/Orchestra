'use strict';

/**
 * Claude in Chrome — the PANEL (accessibility) signal source.
 *
 * P13 Lane A. Measured panel facts: docs/Maintenance/2026-09-17-cic-panel-observer.md;
 * design: docs/plans/ClaudeInChromePanelObserverExecution.md §4.
 *
 * This module owns `scripts/cic_panel_observer` (a long-running, read-only Swift process that walks
 * the Claude side panel's AX subtree and prints one JSON line per Chrome window per tick), joins
 * each of those window lines to a Claude-in-Chrome tab GROUP, and publishes a per-group `panel`
 * record. `lib/browser_cic.js` folds that record into the snapshot the watch applier sees.
 *
 * WHY A SECOND SOURCE. The tab-group channel (extensions/chat-watch/cic-watch-signals.js) is
 * structural only: it cannot see a text-only turn, it cannot see a turn parked on a permission
 * approval (measured: the group stays `✅Claude`, unattached, for the whole wait), and its "done"
 * costs an 8 s quiet window. The panel carries all three facts directly. Neither source replaces the
 * other: the done rule is "settled panel finish OR the tab-group rule, whichever fires first", and
 * when Accessibility is not granted the panel source reports `trusted: false` and the tab-group
 * channel carries the run unchanged.
 *
 * ── THE PUBLISHED RECORD (the Lane B interface contract; `publishPanelRecord` emits exactly this)
 *
 *   panel: {
 *     trusted:      true | false | null    // null = the helper has not said yet
 *     present:      boolean               // a Claude side panel was found in the joined window
 *     window_id:    number | null         // CGWindowID (NOT Chrome's own window id)
 *     model:        string | null         // chip "Model: Opus 5 Extra" -> "Opus 5 Extra"
 *     working:      boolean               // a Stop affordance is present
 *     finished:     boolean               // SETTLED finish: CIC_PANEL_DONE_READS consecutive reads
 *                                         // with Stop absent AND "Claude finished the response".
 *                                         // NOT the raw presence of that text — see the note below.
 *     stop_present: boolean               // the raw Stop affordance read
 *     gate:         null | { kind: 'permission' | 'question', tool: string|null,
 *                            site: string|null, sentence: string|null, labels: string[], since: ms }
 *                                         // TWO CARD SHAPES, ONE GATE KIND (P14). `kind` is what the
 *                                         // gate IS ('permission'); `tool` and `site` are which card
 *                                         // raised it and are mutually exclusive: the tool card
 *                                         // ("Permission request: <tool>") sets `tool`, the site card
 *                                         // ("Allow Claude to use <host>") sets `site`. Both are
 *                                         // display facts — the gate itself is the labels.
 *     feed:         null | { prompt: string|null, note: string|null, actions: number|null,
 *                            updated_at: ms }   // ONLY when the opt-in fact wt.stream_optin is true
 *     updated_at:   ms                    // the helper line's own timestamp
 *     read_ms:      number                // that window's AX read cost for the tick
 *   }
 *
 * `finished` IS THE SETTLED FINISH, deliberately. Lane B renders `panel.finished` as "the turn is
 * over" without re-implementing the settle rule, and `stop_present` is beside it for anyone who
 * wants the raw read. The streak counter lives in the record's `_finish_reads`; every `_`-prefixed
 * key is internal and is stripped by `publishPanelRecord`.
 *
 * ── THE MERGED SIGNAL (added by lib/browser_cic.js, consumed by the watch applier)
 *
 *   native_state 'needs_input' with `gate: 'permission'|'question'`, `gate_labels: string[]` and
 *     `gate_site: string|null` (the host, when the SITE card raised it — P14), cleared back to
 *     `working` when the card disappears;
 *   `done_source: 'panel' | 'tab_group'` on a done snapshot;
 *   `model` and `effort`: the chip split by `splitCicModelChip` (U10) — "Opus 5 Extra" is the model
 *     "Opus 5" at effort "extra". The panel record above keeps the chip exactly as read.
 *
 * ── DECLARED LIMIT: THE JOIN IS PER WINDOW, NOT PER CHAT
 *
 * A Chrome window's side panel can be handed a new conversation while an older tab group is still
 * present and observed. The only thing in a window line that names the chat is its session title,
 * and the panel renames a session mid-turn on an ordinary first turn, so a title change cannot be
 * read as a new chat in general. The guard is therefore narrow and stated here: a title change
 * AFTER this binding has seen a settled finish permanently retires the binding (`null` from then
 * on, tab-group channel only), and a change before that is absorbed as the measured auto-rename. A
 * second chat opened in the same window during a turn that never finishes is NOT detected.
 *
 * ── PRIVACY
 *
 * The helper captures message text only when told to, and only for NAMED WINDOWS: `reconcile` sends
 * `text windows <CGWindowID,…>` listing exactly the windows bound to a conversation whose linked
 * watch carries `wt.stream_optin === true` — the same opt-in fact the browser body-stream uses
 * (server.js /api/browser-chats/stream-body -> markBrowserChatStreamOptin). Every other Claude panel
 * in the same Chrome keeps reading structure only, so one opted-in chat cannot switch on text capture
 * for somebody else's. The publish step gates the feed on that fact a second time, and the permission
 * card's tool-input JSON is never read by the helper at all.
 *
 * P14: for THIS surface the server composes `streamOptinFor` from a per-instance master switch as
 * well — the `cic_panel_text_optin` setting (GET/PUT /api/settings, the Settings tab's "Show Claude
 * in Chrome panel text in the live feed"), with `ORCHESTRA_CIC_PANEL_TEXT=1` still forcing it on for
 * dev captures. Nothing here changes: the predicate simply answers false while the switch is off, so
 * the next `reconcile` sends `text off` and `publishPanelRecord` drops the feed.
 */

const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

// ── Constants (documented in docs/Maintenance/2026-09-17-cic-panel-observer.md) ──────────────────

// Helper cadence. Measured whole-window AX reads were 42–93 ms on example.com and the panel subtree
// is a small fraction of that, so 300 ms leaves the process idle the vast majority of each tick.
const CIC_PANEL_TICK_MS = 300;

// The settled-finish rule: this many CONSECUTIVE window reads with the Stop affordance absent AND
// the "Claude finished the response" announcement present.
//
// 8 IS THE COVERAGE BATCH'S OWN NUMBER, kept deliberately (lib/claude_in_chrome_flow.js
// DONE_QUIET_READS; docs/SignalSessionRunbook/claude-in-chrome.md "FALSE DONE EDGES"). The hazard it
// exists for: when the agent opens a tab mid-turn, that tab becomes the window's active tab, the
// panel re-renders for it and the Stop affordance LEAVES THE TREE for as long as 5 s — a single
// absent read is not a finish. The settle alone would not survive a 5 s absence; the finish text is
// what actually discriminates (it is false throughout the flicker), and `present` gates the streak
// as well, so a panel that vanished entirely resets it too. The streak is the belt beside those
// braces. At 300 ms with the measured panel-subtree read, 8 reads is ≈2.6–2.9 s, inside the plan's
// ≤3 s done-latency exit bar.
const CIC_PANEL_DONE_READS = 8;

// How long a window line stays usable for a join. Three missed ticks; beyond that the helper is
// wedged or the window is gone, and a stale panel must not answer for a live group.
const CIC_PANEL_STALE_MS = 3000;

// Ring of RAW helper lines served by GET /api/browser-chats/cic-panel/log. Same posture as the
// cic-observations ring: token-gated read, process memory only, never on disk.
const CIC_PANEL_LOG_MAX = 5000;

const RESTART_BASE_MS = 1000;
const RESTART_MAX_MS = 30000;
// A helper generation counts as healthy — and resets the backoff — only after this many window lines,
// about three ticks. Resetting on the first line let a crash-after-one-line respawn once a second.
const RESTART_HEALTHY_LINES = 20;

// How often the observer pulls the full cic group list and the per-conversation opt-in. The
// observation route cannot do this job: the extension worker posts one envelope PER GROUP, so a
// route-driven reconcile never sees two groups at once and never fires when the last one goes away.
const CIC_PANEL_RECONCILE_MS = 5000;

const TEXT_MAX = 2000;

// ── Lenient parsing ──────────────────────────────────────────────────────────────────────────────

/**
 * Parse one helper line. Lenient on purpose: the helper walks a live UI whose text can contain raw
 * control characters, and one unparsable line must never take the source down. Returns null on
 * anything that is not a JSON object.
 */
function parsePanelLine(line) {
  if (line && typeof line === 'object') return line;
  if (typeof line !== 'string') return null;
  const trimmed = line.trim();
  if (!trimmed || trimmed[0] !== '{') return null;
  const cleaned = trimmed.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
  try {
    const value = JSON.parse(cleaned);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

const str = (value, max = 500) => (typeof value === 'string' && value ? value.slice(0, max) : null);
const bool = value => value === true;
const num = value => (Number.isFinite(value) ? value : null);

/*
 * THE MODEL CHIP, SPLIT (U10, maintainer decision 1). The panel names the reasoning level as the
 * chip's LAST word — "Model: Opus 5 Extra", "Model: Haiku 4.5 Extended", the Claude app's pill
 * "Fable 5 · High" (a separator between is dropped) — so the live-feed status
 * line would otherwise read "Opus 5 Extra" with no effort. A trailing word from this list is the
 * effort (lowercased, as every other platform writes its level); anything else stays part of the
 * model name. Conservative on purpose: "Opus 5" never becomes model "Opus" at effort "5". The same
 * word list the capture harness uses for its model identity
 * (scripts/sessions/claude_in_chrome_signal_session.js), plus "extended" (the Haiku chip).
 */
const CIC_EFFORT_WORDS = Object.freeze(['extra', 'extended', 'high', 'medium', 'low', 'max', 'xhigh', 'standard']);
// What may sit between the model and the effort word: spaces and a separator — the Claude app's
// pill reads "Fable 5 · High" where the Chrome panel chip reads "Opus 5 Extra".
const CHIP_TAIL = /^(.*?[A-Za-z0-9)\]])[\s·•|:,\u2013\u2014-]+([A-Za-z]+)$/;

function splitCicModelChip(chip) {
  const text = typeof chip === 'string' ? chip.trim().replace(/\s+/g, ' ') : '';
  if (!text) return { model: null, effort: null };
  const match = CHIP_TAIL.exec(text);
  if (match && CIC_EFFORT_WORDS.includes(match[2].toLowerCase())) {
    return { model: match[1], effort: match[2].toLowerCase() };
  }
  return { model: text, effort: null };
}

/*
 * One helper card block -> the card facts the gate is built from.
 *
 * `kind` (P14) is the helper's own discriminator between the two approval shapes: 'tool' for the
 * AXGroup "Permission request: <tool>", 'site' for the anonymous "Allow Claude to use <host>" card.
 * A line from BEFORE P14 carries no `kind` at all, and is read as 'tool' — which is exactly what it
 * was, because that is the only shape the helper could see then. Anything else is normalized to
 * 'tool' as well: an unknown card shape is still a card, and dropping it would put the board back to
 * reading `working` while the panel waits on the operator.
 *
 * `site` is a HOST, not a URL and not a sentence: the helper refuses anything that is not a
 * dot-separated hostname (optionally with a port).
 *
 * A SITE card must carry one of ITS OWN buttons, and this check is deliberately duplicated from the
 * helper rather than trusted from it. The site card has no group description to key on, so the only
 * thing that identifies it is a sentence — and a sentence is text an assistant reply can quote back,
 * inside a message group whose buttons are Copy / Retry / Read aloud. The applier asks for a kind
 * plus labels and would pause the task on that. Two readers, one rule: no measured button, no card.
 */
const SITE_CARD_LABELS = Object.freeze(['Allow once', 'Deny']);
const SITE_CARD_LABEL_PREFIX = 'Always allow';
const isSiteCardLabel = label => SITE_CARD_LABELS.includes(label) || label.startsWith(SITE_CARD_LABEL_PREFIX);
function normalizeCard(value) {
  if (!value || typeof value !== 'object' || value.present !== true) return null;
  const labels = Array.isArray(value.labels)
    ? value.labels.filter(l => typeof l === 'string' && l).slice(0, 8).map(l => l.slice(0, 60))
    : [];
  const shape = value.kind === 'site' ? 'site' : 'tool';
  if (shape === 'site' && !labels.some(isSiteCardLabel)) return null;
  return {
    shape,
    tool: shape === 'site' ? null : str(value.tool, 80),
    site: shape === 'site' ? str(value.site, 253) : null,
    sentence: str(value.sentence, 400),
    labels,
  };
}

// ── The pure merge (Lane D's replay imports this) ────────────────────────────────────────────────

const EMPTY_RECORD = {
  trusted: null, present: false, window_id: null, model: null, working: false, finished: false,
  stop_present: false, gate: null, feed: null, updated_at: 0, read_ms: 0,
  _finish_reads: 0, _window_title: null, _session_title: null, _approval_mode: null,
  _used_actions: null, _seen_at: 0, _elements: 0, _truncated: false,
};

/**
 * Fold one helper line into the per-window panel record.
 *
 * PURE: no clock of its own beyond `opts.now`, no I/O, no shared state. `record` may be null.
 * Unknown events (`tick`, `no_windows`) return the record unchanged, so a caller can hand it every
 * line of a recording in order.
 *
 * @param {object|null} record previous record for THIS window (or null)
 * @param {object|string} line  one helper JSON line (object or raw text)
 * @param {{now?: number, doneReads?: number}} [opts]
 * @returns {object|null} the next record, or null when the line is not usable
 */
function mergePanelLine(record, line, opts = {}) {
  const parsed = parsePanelLine(line);
  if (!parsed) return record;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const doneReads = Number.isInteger(opts.doneReads) && opts.doneReads >= 1
    ? opts.doneReads : CIC_PANEL_DONE_READS;
  const previous = record && typeof record === 'object' ? record : EMPTY_RECORD;

  if (parsed.event === 'untrusted') {
    // Loud and repeated by design. Everything the panel claimed is dropped: an ungranted process
    // reads NOTHING, so keeping the last facts would be a lie with a timestamp on it.
    return { ...EMPTY_RECORD, trusted: false, window_id: previous.window_id, _seen_at: now,
      updated_at: Date.parse(parsed.ts) || now };
  }
  if (parsed.event === 'ready') {
    return { ...previous, trusted: true, _seen_at: now, updated_at: Date.parse(parsed.ts) || now };
  }
  if (parsed.event !== 'window') return record;

  const present = bool(parsed.panel_present);
  const stopPresent = bool(parsed.stop_present);
  const finishedText = str(parsed.finished_text, 200);
  const workingText = str(parsed.working_text, 200);
  const permission = normalizeCard(parsed.permission_card);
  // MEASURED: a clarifying question is an ORDINARY FINISHED REPLY on extension 1.0.93 (preflight
  // probe 2) — Stop gone, finish text, no card, no hold. So `question_card` legitimately stays
  // absent forever on today's UI; the branch exists so that a future UI that DOES render one is
  // reported rather than silently missed, and `needs_input` today means the permission card.
  const question = normalizeCard(parsed.question_card);
  const card = permission || question;
  const kind = permission ? 'permission' : question ? 'question' : null;

  let gate = null;
  if (card) {
    // `since` is this CARD's first-seen stamp, and it is what tells one card from the next one in
    // the same turn (lib/watch_tracker.js builds its gate key out of it). So the identity compared
    // here is every field that can differ between two cards — including `site`, because a turn can
    // raise one site card per host it touches, and two of them differ in nothing else.
    const same = previous.gate && previous.gate.kind === kind && previous.gate.tool === card.tool
      && previous.gate.site === card.site && previous.gate.sentence === card.sentence;
    gate = { kind, tool: card.tool, site: card.site, sentence: card.sentence, labels: card.labels,
      since: same ? previous.gate.since : now };
  }

  // A gate is not a finish, and neither is a window whose panel vanished — nor, and this is the
  // dangerous one, a TRUNCATED read. The Swift walk stops at `--max-elements` (6000), and a panel
  // whose transcript has grown past that can be cut off ANYWHERE: past the finish announcement but
  // before the Stop button is exactly a read that looks like "Stop gone, finish text present" while
  // the turn is still running. A read that did not see the whole subtree cannot answer whether Stop
  // is absent, so it does not advance the streak (and, being falsy, resets it).
  const truncated = parsed.truncated === true;
  const finishRead = present && !gate && !stopPresent && !truncated
    && finishedText === 'Claude finished the response';
  const finishReads = finishRead ? previous._finish_reads + 1 : 0;

  const usedActions = Number.isInteger(parsed.used_actions) ? parsed.used_actions
    : previous._used_actions;
  const prompt = str(parsed.last_user_text, TEXT_MAX) || previous.feed?.prompt || null;
  const assistant = str(parsed.last_assistant_text, TEXT_MAX);
  // One evolving note, in the plan's tier-2 shape: whatever the panel is saying right now, with the
  // last reply taking over on the finish edge. Falls back to the previous note so the feed does not
  // blink empty between two status lines.
  const note = (gate && gate.sentence)
    || (finishReads > 0 && assistant ? assistant : null)
    || workingText
    || assistant
    || previous.feed?.note
    || null;
  // WHERE THE OPT-IN IS ACTUALLY ENFORCED. Two places, both real, and NOT here:
  //
  //   1. the helper is never ASKED for message text unless a bound conversation opted in — the
  //      `text windows <CGWindowID,…>` command in writeTextScope names exactly those windows — so
  //      with the opt-in off `last_user_text` / `last_assistant_text` never arrive in the line at
  //      all, and the only things this feed can hold are the panel's own status line, the gate
  //      sentence (already published in `panel.gate`) and the action COUNT;
  //   2. `publishPanelRecord` gates the whole block on the watch's own `wt.stream_optin`.
  //
  // `mergePanelLine` used to take a third `streamOptin` and keep an ungated copy in `_feed` that
  // publish could fall back to — a gate that production never set (ingestLine does not pass it) and
  // a duplicate that defeated the one that mattered. Both are gone: one feed, gated once, at publish.
  const feed = (prompt || note || usedActions != null)
    ? { prompt, note, actions: usedActions ?? null, updated_at: Date.parse(parsed.ts) || now }
    : null;

  return {
    trusted: true,   // a window line can only come from a trusted process
    present,
    window_id: num(parsed.window_id),
    model: str(parsed.model, 80) || (present ? previous.model : null),
    working: present && stopPresent,
    finished: finishReads >= doneReads,
    stop_present: stopPresent,
    gate,
    feed,
    updated_at: Date.parse(parsed.ts) || now,
    read_ms: Number.isFinite(parsed.read_ms) ? parsed.read_ms : 0,
    _finish_reads: finishReads,
    _window_title: str(parsed.window_title, 500),
    _session_title: str(parsed.session_title, 200),
    _approval_mode: str(parsed.approval_mode, 60),
    _used_actions: usedActions ?? null,
    _seen_at: now,
    _z_index: Number.isInteger(parsed.z_index) ? parsed.z_index : null,
    _elements: Number.isFinite(parsed.elements) ? parsed.elements : 0,
    _truncated: parsed.truncated === true,
  };
}

/**
 * The contract-exact public record. Every `_`-prefixed internal is dropped here.
 *
 * `streamOptin` (the watch's own `wt.stream_optin`) is THE gate on the feed — the only one in this
 * module, deliberately, so there is one place to read and one place to get wrong. The helper's
 * `text windows` scope is the other half, upstream: with the opt-in off it never sends message text
 * in the first place.
 */
function publishPanelRecord(record, { streamOptin = false } = {}) {
  if (!record) return null;
  return {
    trusted: record.trusted ?? null,
    present: record.present === true,
    window_id: record.window_id ?? null,
    model: record.model ?? null,
    working: record.working === true,
    finished: record.finished === true,
    stop_present: record.stop_present === true,
    gate: record.gate ?? null,
    feed: streamOptin ? (record.feed || null) : null,
    updated_at: record.updated_at ?? 0,
    read_ms: record.read_ms ?? 0,
  };
}

// ── The window ↔ group join ──────────────────────────────────────────────────────────────────────
//
// The helper's `window_id` is a CGWindowID; the extension's `windowId` is a CHROME window id. They
// are different numbering spaces and can never be compared directly, so the primary join is the one
// preflight step 2-5 measured: the AX window title is PREFIXED by that window's active tab title
// ("Example Domain - Part of group ✅Claude - Google Chrome - Kaj"). Chrome's window id is used only
// as a STABILITY KEY: while it does not change, a binding once made is kept even though the AX title
// changes mid-turn when the agent navigates — which is the whole reason the helper is keyed by
// CGWindowID in the first place.
//
// Lane C's `windowId` + `active` per tab are now in the observation, so the title candidates are
// the ACTIVE tab's title (the one the AX title is actually prefixed by) and the stability key is
// real. The code still works without either — an older extension reports neither, and then it
// matches against every member tab's title and skips the stability check. What it never does is
// guess: identical active titles in two windows stay ambiguous by title alone (step 2-5), and an
// ambiguous join is reported as no panel, never as a wrong one.
//
// `-1` IS NOT A WINDOW ID. Lane C reports chrome.windows.WINDOW_ID_NONE (-1) for a tab whose window
// it could not read, deliberately, because 0 is an id a join could believe. It is an integer, so it
// has to be excluded HERE too: taken at face value it would make every unreported window compare
// equal to every other, and the stability check would hold a sticky binding onto the wrong window.
function extensionWindowId(snapshot) {
  const valid = id => Number.isInteger(id) && id >= 0;
  const direct = snapshot?.window_id ?? snapshot?.windowId;
  if (valid(direct)) return direct;
  for (const tab of snapshot?.tabs || []) {
    const id = tab?.window_id ?? tab?.windowId;
    if (valid(id)) return id;
  }
  return null;
}

function candidateTitles(snapshot) {
  const tabs = Array.isArray(snapshot?.tabs) ? snapshot.tabs : [];
  const active = tabs.filter(t => t && t.active === true);
  return (active.length ? active : tabs)
    .map(t => (typeof t?.title === 'string' ? t.title.trim() : ''))
    .filter(Boolean);
}

/**
 * Pick the panel window for one cic group.
 *
 * @param {object} snapshot   a cic group snapshot (the extension's side)
 * @param {Array<[number, object]>} entries  live [windowId, record] pairs
 * @param {{binding?: object}} [opts]
 * @returns {{record: object|null, window_id: number|null, reason: string}}
 */
function matchWindowForGroup(snapshot, entries, opts = {}) {
  const extId = extensionWindowId(snapshot);
  const binding = opts.binding || null;
  const byId = new Map(entries);

  const panels = entries.filter(([, record]) => record.present === true);
  const titles = candidateTitles(snapshot);
  const matches = panels.filter(([, record]) => {
    const windowTitle = record._window_title || '';
    return titles.some(title => windowTitle.startsWith(title));
  });

  // A sticky binding survives a mid-turn title change (the whole reason the helper is keyed by
  // CGWindowID) but it does NOT outrank fresh evidence: when exactly one window's title now names
  // this group's active tab and it is a DIFFERENT window, the title wins and the binding moves. A
  // generic member title ("New Tab") that once matched the wrong window would otherwise stick for
  // that CGWindow's whole life.
  if (binding && byId.has(binding.window_id)
    && (binding.ext_window_id == null || extId == null || binding.ext_window_id === extId)
    && (opts.soleGroup !== false || binding.reason !== 'sole_panel')
    && !(matches.length === 1 && matches[0][0] !== binding.window_id)) {
    return { record: byId.get(binding.window_id), window_id: binding.window_id, reason: 'sticky' };
  }

  if (panels.length === 0) return { record: null, window_id: null, reason: 'no_panel_window' };
  if (matches.length === 1) {
    return { record: matches[0][1], window_id: matches[0][0], reason: 'title_prefix' };
  }
  if (matches.length > 1) return { record: null, window_id: null, reason: 'ambiguous_title' };
  // No title matched. ONE panel window AND ONE group is unambiguous, so bind it — this is also the
  // mid-turn-navigation case before a binding exists. The group count matters as much as the window
  // count: with two groups and one open panel, "the only panel window" would hand THAT window's
  // panel to both groups, and the second one would be a fabricated reading of someone else's run.
  if (panels.length === 1 && opts.soleGroup !== false) {
    return { record: panels[0][1], window_id: panels[0][0], reason: 'sole_panel' };
  }
  return { record: null, window_id: null, reason: 'ambiguous_window' };
}

// ── The observer (owns the helper process) ───────────────────────────────────────────────────────

/** Locate the helper the same way server.js locates focus_plugin_chat.sh. */
function defaultHelperPath() {
  const name = 'cic_panel_observer';
  const candidates = [path.join(__dirname, '..', 'scripts', name)];
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'scripts', name));
  candidates.push(path.join(__dirname, '..', '..', 'scripts', name));
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate; } catch { /* try the next */ }
  }
  return candidates[0];
}

/**
 * Is spawning the helper appropriate in this process? A test runner must never start a live
 * accessibility reader: it would attach to whatever Chrome the developer happens to have open, and
 * a regression that depends on the machine's windows is not a regression. Production passes
 * `enabled` explicitly; this is the default so that a bare `node --test` is safe too.
 */
function spawnIsAppropriate() {
  return process.platform === 'darwin'
    && process.env.ORCHESTRA_TEST_MODE !== '1'
    && !process.env.NODE_TEST_CONTEXT
    && process.env.ORCHESTRA_CIC_PANEL_OBSERVER !== '0';
}

function createCicPanelObserver({
  helperPath = defaultHelperPath(),
  dataDir = null,
  enabled = spawnIsAppropriate(),
  spawn = childProcess.spawn,
  now = Date.now,
  doneReads = CIC_PANEL_DONE_READS,
  staleMs = CIC_PANEL_STALE_MS,
  logMax = CIC_PANEL_LOG_MAX,
  intervalMs = CIC_PANEL_TICK_MS,
  restartBaseMs = RESTART_BASE_MS,
  restartMaxMs = RESTART_MAX_MS,
  // Reconciliation: the FULL cic group list and the per-conversation body-stream opt-in. These are
  // pulled on a timer rather than pushed by the observation route on purpose — the extension worker
  // posts ONE ENVELOPE PER GROUP, so a route-driven update only ever sees one group at a time (it
  // could neither count groups honestly nor notice that the LAST one went away).
  listGroups = null,
  streamOptinFor = null,
  reconcileMs = CIC_PANEL_RECONCILE_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  const windows = new Map();          // CGWindowID -> record
  const bindings = new Map();         // conversation_id -> { window_id, ext_window_id }
  let ring = [];
  let child = null;
  let wanted = false;
  let startedAt = null;
  let lastError = null;
  let trusted = null;
  let restartAttempts = 0;
  let restartTimer = null;
  let reconcileTimer = null;
  let generationLines = 0;
  // One console line per run of failures, cleared once a spawn is actually producing output.
  let spawnWarned = false;
  let textScope = null;          // null = structure only; array of CGWindowIDs = text for those
  let textScopeSent = '';
  let producerEpoch = null;
  // The cic groups seen in the last observation batch. Only used to decide whether "the only window
  // with a panel" is a safe join (see matchWindowForGroup); empty means "not told yet".
  let groupIds = new Set();
  let stdoutBuffer = '';
  let logStream = null;

  function logPath() {
    return dataDir ? path.join(dataDir, 'cic-panel-observer.log') : null;
  }

  function openLog() {
    const target = logPath();
    if (!target || logStream) return logStream;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      logStream = fs.createWriteStream(target, { flags: 'a' });
      logStream.on('error', () => { logStream = null; });
    } catch {
      logStream = null;
    }
    return logStream;
  }

  function noteStderr(text) {
    const stream = openLog();
    if (stream) {
      try { stream.write(`[${new Date(now()).toISOString()}] ${text}`); } catch { /* best effort */ }
    }
  }

  function ingestLine(line, sourceEpoch = null) {
    const raw = typeof line === 'string' ? line : (JSON.stringify(line) || String(line));
    ring.push({ serverTimestamp: new Date(now()).toISOString(), line: raw.slice(0, 20000) });
    if (ring.length > logMax) ring.shift();
    const parsed = parsePanelLine(line);
    if (!parsed) return null;
    if (parsed.event === 'untrusted') {
      trusted = false;
      lastError = 'Accessibility permission is not granted to this process';
      for (const [id, record] of windows) {
        windows.set(id, mergePanelLine(record, parsed, { now: now(), doneReads }));
      }
      return parsed;
    }
    if (parsed.event === 'ready') {
      trusted = true;
      lastError = null;
      return parsed;
    }
    if (parsed.event !== 'window') return parsed;
    if (trusted !== true) trusted = true;
    // Reset the backoff only once this generation has PRODUCED for a while. Resetting on the first
    // line let a helper that prints one line and dies respawn once a second forever.
    generationLines += 1;
    if (generationLines >= RESTART_HEALTHY_LINES) { restartAttempts = 0; spawnWarned = false; }
    const id = Number(parsed.window_id);
    if (!Number.isInteger(id)) return parsed;
    const record = mergePanelLine(windows.get(id) || null, parsed, { now: now(), doneReads });
    record._producer_epoch = sourceEpoch;
    windows.set(id, record);
    // Bounded: a Chrome with more than this many windows is not the case this source serves.
    if (windows.size > 64) windows.delete(windows.keys().next().value);
    return parsed;
  }

  function onStdout(chunk, sourceEpoch) {
    stdoutBuffer += chunk;
    if (stdoutBuffer.length > 4 << 20) stdoutBuffer = stdoutBuffer.slice(-(1 << 20));
    const parts = stdoutBuffer.split('\n');
    stdoutBuffer = parts.pop();
    for (const part of parts) if (part.trim()) ingestLine(part, sourceEpoch);
  }

  function scheduleRestart() {
    if (!wanted || restartTimer) return;
    const delay = Math.min(restartMaxMs, restartBaseMs * 2 ** Math.min(restartAttempts, 6));
    restartAttempts += 1;
    restartTimer = setTimeoutFn(() => { restartTimer = null; start(); }, delay);
    if (typeof restartTimer?.unref === 'function') restartTimer.unref();
  }

  function start() {
    if (!enabled) return null;
    wanted = true;
    if (child) return child;
    let spawned;
    try {
      spawned = spawn(helperPath, ['--json-lines', '--interval-ms', String(intervalMs)],
        { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      lastError = `Failed to start the panel observer: ${String(error && error.message || error).slice(0, 200)}`;
      scheduleRestart();
      return null;
    }
    child = spawned;
    producerEpoch = randomUUID();
    const ownedEpoch = producerEpoch;
    startedAt = new Date(now()).toISOString();
    stdoutBuffer = '';
    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', data => { if (child === spawned && producerEpoch === ownedEpoch) onStdout(data,ownedEpoch); });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', text => noteStderr(text));
    }
    child.on('error', error => {
      lastError = `Panel observer error: ${String(error && error.message || error).slice(0, 200)}`;
      // ONCE, and only on the first failure of a run: a missing or non-executable helper (a build
      // that did not ship scripts/cic_panel_observer, a lost executable bit) otherwise restarts
      // every ≤30 s forever in total silence, and the surface just quietly loses its gates and its
      // fast done. Repeats are left to observerStatus/last_error so a wedged helper cannot spam a
      // log. `warned` resets when a spawn produces working output (see RESTART_HEALTHY_LINES).
      if (!spawnWarned) {
        spawnWarned = true;
        console.warn(`[cic-panel] ${lastError} (helper: ${helperPath}); Claude in Chrome keeps its`
          + ' tab-group channel, but gates and fast completion are off until it starts');
      }
    });
    // 'close' and NOT only 'exit': a spawn that fails to launch at all (ENOENT on a missing binary,
    // EACCES on a lost executable bit) emits 'error' then 'close' and NEVER 'exit', so an exit-only
    // handler would leave `child` set forever — observerStatus would keep claiming `running: true`
    // and the restart would never be scheduled. Both events route here; the guard makes it idempotent.
    const onGone = (code, sig) => {
      if (child !== spawned) return;
      child = null;
      producerEpoch = null;
      trusted = null;
      generationLines = 0;
      textScopeSent = '';
      windows.clear();
      if (wanted) {
        lastError = `Panel observer exited (code ${code}, signal ${sig || 'none'})`;
        scheduleRestart();
      }
    };
    child.on('exit', onGone);
    child.on('close', onGone);
    generationLines = 0;
    // A freshly spawned helper starts with text capture OFF (we never pass --text), so that is the
    // state already in effect; recording it keeps `writeTextScope` from sending a pointless
    // `text off` to every new generation.
    textScopeSent = 'text off';
    if (textScope) writeTextScope();
    return child;
  }

  function stop() {
    wanted = false;
    if (restartTimer) { clearTimeoutFn(restartTimer); restartTimer = null; }
    const current = child;
    child = null;
    producerEpoch = null;
    windows.clear();
    bindings.clear();
    trusted = null;
    startedAt = null;
    textScope = null;
    textScopeSent = '';
    generationLines = 0;
    if (current) {
      try { current.kill('SIGTERM'); } catch { /* already gone */ }
    }
  }

  function writeTextScope() {
    // `text windows <ids>` scopes capture to the windows whose conversation actually opted in, so a
    // single opted-in chat cannot switch on text capture for every other Claude panel in the same
    // Chrome. `true` is the unscoped smoke form; false/null is structure only.
    const command = textScope === true ? 'text on'
      : Array.isArray(textScope) && textScope.length ? `text windows ${textScope.join(',')}`
      : 'text off';
    if (command === textScopeSent) return;
    if (!child || !child.stdin || child.stdin.destroyed) return;
    try {
      child.stdin.write(`${command}\n`);
      textScopeSent = command;
    } catch { /* best effort; the next reconcile retries */ }
  }

  /**
   * Ask the helper for message text. `true` means every window (smoke only); an array of CGWindowIDs
   * scopes it; `false`/`null` turns it off. Driven by `reconcile()` from `wt.stream_optin` — the same
   * opt-in fact the browser body-stream uses — and the publish step gates the feed on it again.
   */
  function setTextCapture(scope) {
    const next = scope === true ? true
      : Array.isArray(scope) && scope.some(Number.isInteger) ? [...new Set(scope.filter(Number.isInteger))].sort((a,b)=>a-b)
      : null;
    const before = JSON.stringify(textScope), after = JSON.stringify(next);
    textScope = next;
    if (before !== after) {
      // A timestamp cannot tell whether a queued AX read began before consent
      // changed. Retire its producer; keep structural records for stable joins.
      for (const record of windows.values()) { record.feed = null; record._producer_epoch = null; }
      ring = ring.map(row => {
        const parsed = parsePanelLine(row.line);
        if (!parsed) return row;
        return {...row,line:JSON.stringify({...parsed,last_user_text:null,last_assistant_text:null})};
      });
      const old = child;
      child = null; producerEpoch = null; stdoutBuffer = ''; textScopeSent = '';
      if (old) { try { old.kill('SIGTERM'); } catch { /* already gone */ } }
      if (old && wanted) start();
    }
    writeTextScope();
  }

  /** Start when at least one cic group exists, stop when none do. */
  function noteGroups(snapshots) {
    const list = Array.isArray(snapshots) ? snapshots : [];
    const live = list.filter(s => s && s.surface === 'cic' && s.conversation_id);
    if (live.length > 0) start();
    else if (wanted) stop();
    const ids = new Set(live.map(s => s.conversation_id));
    for (const cid of [...bindings.keys()]) if (!ids.has(cid)) bindings.delete(cid);
    groupIds = ids;
    return live.length;
  }

  /**
   * Pull the whole picture and act on it: which cic groups exist right now (start/stop, and the
   * group count the sole-panel join needs), and which of them carry the body-stream opt-in (the
   * text scope). Called on a timer AND from the observation route, because the route alone can
   * neither see more than one group nor fire when the last one disappears.
   */
  function reconcile() {
    if (typeof listGroups !== 'function') return 0;
    let groups = [];
    try { groups = listGroups() || []; } catch { groups = []; }
    const count = noteGroups(groups);
    if (count === 0) { setTextCapture(null); return 0; }
    const optedWindows = [];
    for (const group of groups) {
      if (!group || group.surface !== 'cic' || !group.conversation_id) continue;
      let opted = false;
      try { opted = typeof streamOptinFor === 'function' && streamOptinFor(group.conversation_id) === true; }
      catch { opted = false; }
      if (!opted) continue;
      const binding = bindings.get(group.conversation_id);
      if (binding && Number.isInteger(binding.window_id)) optedWindows.push(binding.window_id);
    }
    setTextCapture(optedWindows.length ? optedWindows : null);
    return count;
  }

  function liveEntries() {
    const cutoff = now() - staleMs;
    return [...windows.entries()].filter(([, record]) => (record._seen_at || 0) >= cutoff);
  }

  /**
   * The joined, published panel record for one cic group snapshot, or null when this source has
   * nothing honest to say about it.
   */
  function panelForSnapshot(snapshot, { streamOptin = false } = {}) {
    if (!snapshot || snapshot.surface !== 'cic' || !snapshot.conversation_id) return null;
    if (trusted === false) {
      // The untrusted state still rides on the snapshot even though no window line exists.
      return publishPanelRecord({ ...EMPTY_RECORD, trusted: false, updated_at: now() }, { streamOptin });
    }
    // Deliberately NOT gated on the child process: `ingestLine` is the only source of truth, so a
    // recorded replay (Lane D) and a test can drive this join without spawning anything.
    const entries = liveEntries();
    if (entries.length === 0) return null;
    const match = matchWindowForGroup(snapshot, entries, {
      binding: bindings.get(snapshot.conversation_id),
      soleGroup: groupIds.size <= 1,
    });
    if (!match.record) {
      bindings.delete(snapshot.conversation_id);
      return null;
    }
    // THE JOIN IS WINDOW-LEVEL, AND A WINDOW'S PANEL CAN CHANGE CHATS. The binding points at a
    // Chrome window; the side panel inside it can be handed a NEW conversation while this group's
    // tabs still exist and are still observed. Nothing in the window line identifies the chat except
    // its session title, so that is what is compared.
    //
    // Why it is compared only AFTER a finish. Lane A measured the panel renaming a session MID-TURN
    // on an ordinary happy path (the prompt text is the title until Claude summarises it), so a
    // title change during a binding's FIRST turn is the normal auto-rename and is absorbed by
    // re-baselining. You cannot start a new chat before the running turn ends, so only a change
    // after a settled finish can be one — and then this source has nothing honest left to say about
    // this group: the binding is marked and answers null from then on (the group is pruned, and the
    // mark with it, when the group itself goes). The tab-group channel carries the run, as it does
    // for every other refused join.
    const previous = bindings.get(snapshot.conversation_id);
    const sessionTitle = match.record._session_title || '';
    const binding = {
      window_id: match.window_id,
      ext_window_id: extensionWindowId(snapshot),
      reason: match.reason === 'sticky' ? previous?.reason : match.reason,
      session_title: previous?.session_title ?? sessionTitle,
      saw_finish: previous?.saw_finish === true,
      stale_session: previous?.stale_session === true,
    };
    if (!binding.saw_finish) binding.session_title = sessionTitle;
    else if (sessionTitle && binding.session_title && sessionTitle !== binding.session_title) {
      binding.stale_session = true;
    }
    if (match.record.finished === true) binding.saw_finish = true;
    bindings.set(snapshot.conversation_id, binding);
    if (binding.stale_session) return null;
    const published = publishPanelRecord(match.record, { streamOptin });
    if (published.feed && match.record._producer_epoch && match.record._producer_epoch === producerEpoch
      && (textScope === true || Array.isArray(textScope) && textScope.includes(match.window_id))) {
      published.feed = {...published.feed,source_epoch:producerEpoch,
        source_key:JSON.stringify([snapshot.conversation_id,match.window_id,binding.ext_window_id,producerEpoch])};
    }
    return published;
  }

  function sourceConsentForSnapshot(snapshot, { streamOptin = false } = {}) {
    const denied = {allowed:false,epoch:null,source_key:null};
    if (!streamOptin || !child || !producerEpoch) return denied;
    const panel = panelForSnapshot(snapshot,{streamOptin:true});
    if (!panel?.trusted || !panel.present || !panel.feed?.source_epoch || panel.feed.source_epoch !== producerEpoch) return denied;
    return {allowed:true,epoch:producerEpoch,source_key:panel.feed.source_key};
  }

  function observerStatus() {
    return {
      running: !!child,
      trusted: trusted ?? null,
      helper_path: helperPath,
      last_error: lastError,
      started_at: startedAt,
    };
  }

  function logRing() {
    return { lines: ring, max: logMax };
  }

  function clearLog() { ring = []; }

  if (enabled && typeof listGroups === 'function' && reconcileMs > 0) {
    reconcileTimer = setIntervalFn(reconcile, reconcileMs);
    if (typeof reconcileTimer?.unref === 'function') reconcileTimer.unref();
  }

  function close() {
    if (reconcileTimer) { clearIntervalFn(reconcileTimer); reconcileTimer = null; }
    stop();
  }

  return { start, stop, close, ingestLine, noteGroups, reconcile, panelForSnapshot, sourceConsentForSnapshot, observerStatus,
    logRing, clearLog, setTextCapture, logPath };
}

// Bounded last-resort CSE LOCATION metadata only. The independent native history is the body source.
// The legacy observer off switch does not disable this explicit one-shot reader; tests always do.
function createCicLocationReader({helperPath=defaultHelperPath(),execFile=childProcess.execFile,
  enabled=process.platform==='darwin'&&process.env.ORCHESTRA_TEST_MODE!=='1'&&!process.env.NODE_TEST_CONTEXT}={}){
 return anchors=>new Promise(resolve=>{
  if(!enabled||!Array.isArray(anchors)||!anchors.length||anchors.length>32||new Set(anchors).size!==anchors.length||anchors.some(n=>!Number.isSafeInteger(n)||n<=0))return resolve(null);
  execFile(helperPath,['--identity-once','--anchor-tab-ids',anchors.join(',')],{timeout:2500,maxBuffer:8192,encoding:'utf8'},(error,stdout)=>{
   if(error)return resolve(null);try{const lines=stdout.trim().split('\n');resolve(lines.length===1?JSON.parse(lines[0]):null);}catch{resolve(null);}
  });
 });
}

module.exports = {
  spawnIsAppropriate,
  CIC_PANEL_TICK_MS, CIC_PANEL_RECONCILE_MS, RESTART_HEALTHY_LINES, CIC_PANEL_DONE_READS, CIC_PANEL_STALE_MS, CIC_PANEL_LOG_MAX,
  parsePanelLine, mergePanelLine, publishPanelRecord, matchWindowForGroup,
  splitCicModelChip, CIC_EFFORT_WORDS,
  createCicPanelObserver, createCicLocationReader, defaultHelperPath,
};
