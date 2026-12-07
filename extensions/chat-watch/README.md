# Orchestra Chat Watch

Orchestra Chat Watch connects supported browser conversations and Claude web tasks to a local
Orchestra server over a loopback address. It reports connection, delivery, and generation state
so a linked task can follow the conversation lifecycle. Orchestra stores tasks locally. If you
enable Auto context in Orchestra Settings, the app may separately send a bounded task digest
through your selected provider CLI for a short summary; the extension does not make that call.

## Supported sites

- ChatGPT (`chatgpt.com`, and its old address `chat.openai.com`)
- Gemini (`gemini.google.com`)
- Claude (`claude.ai`): Cowork pages, see below

### Claude web tasks

These are supported and watched automatically once the extension is installed:

- **Claude Cowork in the browser** (tasks started in Cowork mode, at `claude.ai/cowork/…`).
  Supported and tracked.

claude.ai can also open a new Cowork session as a `claude.ai/chat/…` page. This extension reads
only `claude.ai/cowork/…` pages as Cowork; on a `claude.ai/chat/…` page it reports only the
chat's state, as described under Privacy, and Orchestra does not follow it as a Cowork task.

Claude Code in the browser (`claude.ai/code`) is not watched: the extension reads nothing from
those pages and sends nothing about them. The standalone Claude Design site (`claude.ai/design`)
is not watched either; design work done inside a Cowork task is part of that task.

The extension requests access only to those provider sites and local Orchestra
addresses on `127.0.0.1` or `localhost`. Besides site access it asks for `tabs`,
`scripting` and `storage`.

## Install

1. Start Orchestra.
2. Open `chrome://extensions`.
3. Enable **Developer mode**.
4. Choose **Load unpacked** and select `extensions/chat-watch`.
5. Open a supported provider tab and use the toolbar popup to confirm the local
   connection and current chat state.

## Privacy

The extension sends to the local Orchestra server on this computer only. It never sends your
local credentials or access tokens, and the toolbar popup renders fixed status labels; it does
not display page content or credentials. Page addresses are sent without anything after `?` or
`#`. State and history deliveries also carry the tab's id and the extension's version number.

The popup has two independent switches, both off by default: **Live reply streaming** and
**Send model, effort and token counts**. This is everything the extension sends, by site and
switch.

### With both switches off

- **ChatGPT, Gemini and `claude.ai/chat/…` pages:** the conversation's state (working, done,
  stopped, failed, or waiting for you), the page address and conversation id, turn numbers, the
  ids of the latest messages (ChatGPT) or responses (Gemini), and whether a Gemini deep research
  is running. No title, prompt or reply text.
- **Claude Cowork:** the extension reads the task history the page itself loads and sends facts
  from it: the page address (made of the task's ids), event and message ids, order numbers, times
  and types, the names of the tools Claude uses (which can include the name of a connected app),
  and states. With them come whether a tool's result was an error, the tool a permission request
  is for and whether you allowed it, the Claude Code version the session states, and for each
  sub-agent its type and a SHA-256 digest of its progress text (not the text). Nothing else: no
  model names or effort levels (neither the session's nor a sub-agent's), no token counts, no
  prompt, reply or tool text, no page titles, and no file names.
- **Leaving a page or closing a tab:** the tab's id (for a Cowork task, also its session id), so
  Orchestra stops following it, and the ids of the tabs the extension still watches.

### Live reply streaming

Sends the page text that the reply and its turn are made of:

- **ChatGPT:** your latest prompt (up to 10,000 characters) and the reply as it is written. When
  the turn ends, from the conversation's own history: the conversation's title, the turn's prompt
  and reply, a question with its choices, that a web search ran (not its query or results), a
  deep research report, and the turn's elapsed time.
- **Gemini:** the reply as it is written, and your prompt on deep research turns and older page
  layouts. When the turn ends, from the conversation's own history: the newest turn's prompt and
  reply (up to 10,000 characters each) and a question with its choices. The conversation's title
  is not sent.
- **`claude.ai/chat/…` pages:** your prompt and the reply, and for each tool Claude uses its name,
  its input (up to 200 characters) and its result (up to 2,000 characters).
- **Claude Cowork:** the page's title and the session's title, and the text of each event: your
  prompts (up to 200 characters each), Claude's replies (up to 8,000), each tool's input in short
  (up to 200: a command, a file path, an address or a search), tool results (up to 2,000), the
  questions Claude asks with their options and your answers, the last part of a background
  command's output (up to 2,000), the final result (up to 8,000), and sub-agents' prompts and
  reports. When a Cowork page loads, this reaches back into earlier turns of the session, up to
  150,000 characters in all.

Turning this on does not send model, effort or token-count fields; the next switch governs those.

### Send model, effort and token counts

These go only to the Orchestra app on this computer:

- **ChatGPT:** the model and effort level the active composer shows (its composer does not state
  a token count, or an exact model name when "Latest" is selected). With Live reply streaming also
  on, the exact model and effort level the finished reply states.
- **Gemini:** the model the active composer shows (such as Pro). From a `gemini.google.com/usage`
  tab open in the same window: each usage window's name, the percentage used and its reset label,
  with a code that lets Orchestra check that both tabs belong to the same Google account. That
  code is a keyed SHA-256 hash (HMAC) of the account under a random key the extension makes each
  time its background worker starts; the account name itself is not sent.
- **`claude.ai/chat/…` pages:** the model and effort level the active composer shows, and the
  session and weekly usage percentages with their reset times.
- **Claude Cowork:** the session's model and effort level, the effort level Claude asks for when
  it starts a sub-agent, the model a finished sub-agent ran on, each turn's token counts (input,
  output, cached and thinking tokens, the output token limit and the context window), the usage
  limits the page states (how much is used, reset times, and whether extra usage is on), and the
  ids and tool names of sub-agents' permission requests. With Live reply streaming also on, a
  sub-agent's folder-access request with the folders it names and its reason.

Turning this on does not send prompt, reply or tool text, or page titles. With it off, the model,
effort and token-count fields in a Claude Cowork task's history are not sent (not the session's,
not a sub-agent's, and not alongside the text Live reply streaming sends). Text that itself names
a model, such as a reply or a tool's input, is page text, and Live reply streaming sends it as
written.

### How the switches are enforced

The page relay checks each switch before forwarding those fields to the extension. The
background worker checks saved consent again before sending them to local Orchestra, including
metadata in old page messages, queued history and delivery retries. Turning the metadata switch
off stops future metadata delivery; it does not erase data already received by Orchestra. Extension
updates replace outdated page relays in existing tabs while retaining their task observers.

Credentials are discovered and refreshed locally. They are used for authenticated
loopback delivery but are not included in status snapshots or popup output.

The first local Orchestra instance found is saved as the selected address. The extension
keeps that address across server outages and browser or extension restarts, refreshing
credentials only there. It reconnects on a later delivery when that instance returns.
It does not automatically switch to another local instance during an outage.

To inspect the selection, open the extension's service-worker console from
`chrome://extensions` and run `await chrome.storage.local.get('taskAppChatWatchApiBase')`.
To deliberately change instances, set that key to the desired loopback HTTP address,
remove `taskAppChatWatchToken`, then reload the extension. To restart automatic discovery,
remove both keys and reload. Use a separate Chrome profile for development tests and
explicitly select its dev address before testing.

## Files

- `manifest.json` — Manifest V3 permissions, supported hosts, and entry points.
- `background.js` — local connection, delivery, and credential recovery.
- `runtime-contract.js` — the fixed public status and snapshot contract.
- `content-watch.js` — provider and generation-state observation.
- `claude-web-relay.js` — checks Cowork page observations and hands
  them to the background worker.
- `cowork-watch-main.js` — the page script that reads a Claude web task's own history.
- `code-watch-signals.js`, `cowork-watch-signals.js` — reduce what
  the page scripts see to structural facts.
- `popup.html`, `popup.css`, and `popup.js` — the accessible toolbar status UI.
