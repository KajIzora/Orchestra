<div align="center">

<img src="assets/orchestra_app_icon.png" width="120" alt="Orchestra app icon" />

# Orchestra

### A single place to track supported agent work — across ChatGPT, Claude, Codex, Gemini, Antigravity, Grok, Cowork, and plain terminal processes.

</div>

<br />

## Why I built this

Orchestra is a app I built to help track agents across different platforms. I've found that even within a single platform this was difficult, and I typically run several agents at once across different tools. I would start an agent, move on to other work, and then spend time reconstructing what each one had been doing on returning to it. Orchestra consolidates this into one place — at a glance, you can see which agent is handling which task, what is still running, and what is waiting on you.

> [!NOTE]
> **This is a personal tool I am sharing, not a polished product launch.** It works, and I use it daily, but I built it for my own use, so expect bugs and rough edges. I am making it available because others run into the same problem — use it, fork it, and modify it as you see fit. There are no promises or support guarantees.

## A note on cost

There is also a cost consideration. Aggregator platforms put every frontier model in one place, but access is usually billed at metered **API rates**, which add up quickly for heavy use. Going directly to the model companies on flat **subscriptions** is often considerably cheaper — two $20 subscriptions to two different providers can come in well under one $60 aggregator bill, and this lets you sample what each company ships at the cutting edge rather than committing to a single provider.

The drawback has always been managing separate tools. Orchestra is intended to remove that friction: distribute your work across whatever is cheapest and best, while keeping a single view of supported agent work.

## What it can track

The core feature is following agents **across platforms**, so you do not have to keep track of a dozen windows yourself.

<img src="assets/readme/platforms.svg" width="820" alt="Supported apps; see current capabilities and limits below" />

In detail:

- **In the browser** — ChatGPT and Gemini (via the [Chrome extension](#the-chrome-extension)), and Cowork on claude.ai with the limits listed below
- **CLI** — Claude Code, Codex, Antigravity CLI, Grok CLI
- **Desktop apps** — Claude Code in the Claude desktop app, the ChatGPT desktop app (Codex, Chat, and Work in the cloud), and the Antigravity app
- **Cowork in the Claude desktop app** — it runs in the cloud and is read through the [Chrome extension](#the-chrome-extension), with the limits listed below
- **Any terminal process** — point it at a PID (like a long-running Python script) and the task clears when the process exits

### How it knows what an agent is doing

Different tools expose their state in different ways, so Orchestra uses whatever signal each one provides. Depending on the platform, it watches some combination of: **agent hooks** (the cleanest signal, where the tool supports them), **transcript files**, **local SQLite databases** (such as the ChatGPT app's state database), **log files**, **running processes** (PID checks), and **browser activity** (via the extension). You do not need to choose among these — you select a task to watch, and Orchestra determines the appropriate source.

Watcher signals feed the local Orchestra server, and some sources read agent files on your machine. Task records are stored on your Mac; configured integrations may send selected task details to providers; see [SECURITY.md](SECURITY.md) for exactly what it accesses. A full mechanism-by-mechanism breakdown is in [`docs/watching-and-hooks.md`](docs/watching-and-hooks.md).

## The status system

A single glance is enough to tell you where everything stands.

<img src="assets/readme/status-legend.svg" width="720" alt="Status legend: watching, waiting, needs input, done" />

<!-- orchestra-release-capabilities:start -->
## Current capabilities and limits

Orchestra watches the apps in this table, on this Mac only. Each row was checked against recordings of real runs on the build it names under **Proven on**; a newer build has not been rechecked until its row names it. Apps that are not in the table are not watched. The rows marked ² were proven with the development build of the Chrome extension; that note says what this means for the public extension in this release (0.6.0).

<!-- certified-checker-ids: agy-app, agy-cli, browser-chat, chatgpt-chat, chatgpt-work-cloud, claude-cloud-cowork, claude-code, claude-code-desktop, claude-cowork-browser, codex, codex-desktop, grok-cli -->

What the words in the table mean:

- **States**: Working, Done, Cancelled, and Unknown when Orchestra can no longer read the task's source. This includes a new message after a turn ended or after you stopped it, and several chats at once.
- **Permission requests** and **questions**: the task shows Needs input, with the request, or the question and its choices. Where a row says a question is only shown, the task shows it but does not switch to Needs input.
- **Sub-agents**: helpers an agent starts. Each gets its own line with its own state.
- **Background work**: commands an agent leaves running after its reply, and check-ins or wake-ups it schedules for itself. The task shows Done with that work listed beside it, and turns Working again when the work wakes the agent.
- **Live output**: an agent following a command's output while the command runs.
- **All details**: the title, folder or conversation, model, effort, context used and context window, usage limits, your prompt, the tools used and how often, the agent's notes and reply, its own to-do list, sub-agent details, and the time spent waiting for you.

| App | What Orchestra shows | Proven on | Known limits |
| --- | --- | --- | --- |
| **Claude Code** in the terminal | States, permission requests, questions, sub-agents (with their own permission requests and questions), background work, live output, all details | Claude Code 2.1.325 ¹ | None found on that build. |
| **Claude Code** in the Claude desktop app (sessions on this Mac) | The same as in the terminal, apart from the limits listed here | Claude desktop app 5.11492.5 with Claude Code 2.1.325 ¹ | No live output: that build gave agents no output-watching tool. Sub-agents cannot ask you questions, because the app does not give them that tool. |
| **Codex** in the terminal | States, permission requests, questions, sub-agents (with their own permission requests), background work, live output, all details apart from the limits listed here | Codex CLI 0.172.0 | A sub-agent's prompt is not shown, because Codex stores it encrypted. Codex CLI gives agents no way to wake themselves later or check in on themselves, and it refuses questions from sub-agents. |
| **Codex** in the ChatGPT desktop app | The same as in the terminal, plus wake-ups and check-ins an agent schedules for itself | ChatGPT app 26.1120.50957 (with Codex 0.171.0-alpha.13.2) | No to-do list: Codex did not offer its to-do tool to the agent on ChatGPT app 26.1016.62342, the build this was checked on. A sub-agent's prompt is not shown (stored encrypted). Codex refuses questions from sub-agents. |
| **Antigravity CLI** | States, permission requests, questions, sub-agents (with their own permission requests and questions), background work, live output, all details | Antigravity CLI 1.5.14 ¹ | None found on that build. |
| **Antigravity app** | The same as the Antigravity CLI | Antigravity app 2.34.0 (with agy 1.5.15) ¹ | The app's model limits and AI-credit balance are not shown: the app reveals them only while its Models settings panel is open. |
| **Grok CLI** | States, permission requests, questions, sub-agents (with their own permission requests), background work (including Grok's own `/loop` wake-ups), live output, all details apart from the limits listed here | Grok CLI 2.0.9 | Sub-agents cannot ask you questions, because Grok does not give them that tool. A sub-agent's effort is not shown, because Grok does not state it, and the time a sub-agent waits for you is Orchestra's own measurement. When Grok starts a turn by itself (a `/loop` wake-up), the model and effort shown are those of the last turn you typed, because Grok records them only for typed turns. |
| **ChatGPT app: Chat** | States, a question with its choices at the end of a reply (only shown), the title, model, context window, your prompt, tools, notes and reply, scheduled tasks with their next run | ChatGPT app 26.1120.50957 | Chat has no permission requests and no sub-agents. Effort is not shown, because this build does not record it. Context used is not shown, because the app does not record it (checked on 26.1016). Commands Chat runs on OpenAI's servers, scheduled runs and live output are not visible while they happen. See **ChatGPT app** below. |
| **ChatGPT app: Work in the cloud** | States, questions, sub-agents (their state and final reply), the title, model, effort, context window, the ChatGPT account's usage limits, your prompt, tools, notes and reply, scheduled tasks with their next run | ChatGPT app 26.1120.50957 | No permission requests: Work in the cloud shows no approval cards. It refuses questions from sub-agents. A sub-agent shows its state, final reply and waiting time, but no prompt, model, effort, tools or notes. Context used, background work, scheduled runs and live output are not visible while they happen. See **ChatGPT app** below. |
| **Cowork in the Claude desktop app** (runs in the cloud) | States, permission requests, questions, sub-agents (with their own permission requests), background work, live output, all details apart from the limits listed here | Claude desktop app 6.28899.6 ¹, with the development build of the Chrome extension ² | Needs Chrome running with the Chrome extension, signed in to the same Claude account, and the **Claude Desktop Cowork background reads** box ticked in Settings: see **Cowork in the Claude desktop app** below. Sub-agents cannot ask you questions, and a sub-agent's effort is not shown. |
| **Cowork on claude.ai** in Chrome, at `claude.ai/cowork/…` pages | States, questions, sub-agents, background work, all details apart from the limits listed here | claude.ai as of 27 November 2026, with the development build of the Chrome extension ² | claude.ai can open a new Cowork session as a `claude.ai/chat/…` page; the extension follows that session here too, with its artifacts and deep research, and reads the session's records from claude.ai itself (read-only), because that page does not load them. No permission requests: in tests, tools ran without one even in Manual mode, for the agent and its sub-agents alike. Sub-agents cannot ask you questions, because the page gives them no question tool. No live output: the page shows only the command being watched. |
| **ChatGPT and Gemini** in Chrome | States, including long deep-research runs; the title, model, your prompt, notes and the reply; a question with its choices (only shown); ChatGPT also effort, and that a web search ran; Gemini also its usage limits | chatgpt.com and gemini.google.com as of 27 November 2026, with the development build of the Chrome extension ² | These chats have no permission requests, sub-agents or background work for Orchestra to show. A question with choices is shown, but the task does not switch to Needs input. Context used, context window and to-do lists are not shown. A ChatGPT web search shows that it ran, not its query or results. With the public extension, a ChatGPT deep research run can show Done when its opening message ends, before the research does (see ²). A tab in the background can report its end late, because Chrome slows background tabs. |
| **Any terminal process** | Working, then Done when the process exits; its command and folder, how long it ran, and its new output as notes: the text of the Terminal or iTerm2 tab it runs in, or the file its output is written to | Any process: there is no app build to check | Reading a Terminal or iTerm2 tab needs a one-time macOS Automation permission for that app; without it, no text from the tab is shown. Set `ORCHESTRA_LIVEFEED_TERMINAL_SCRAPE=0` to stop reading terminal tabs (`ORCHESTRA_LIVEFEED_TERMINAL=0` stops all output reading). Orchestra sees what the process prints, not what happens inside it. |

¹ The app has updated since; newer builds have not been rechecked.

² Proven with the development build of the Chrome extension (Chat Watch 0.9.x; the ChatGPT and Gemini recordings name 0.9.47 to 0.9.72). The public extension in this release (0.6.0) shares that build's readers for the pages' own records, for Cowork sessions on `claude.ai/chat/…` pages and for Cowork in the Claude desktop app, and reads each page's working and done state with its own smaller script. Tests run recorded and constructed pages through it; it has not been rechecked against the live sites. It does not follow a ChatGPT deep research run inside its research panel, so with the public extension such a run can show Done early.

**Auto context and Auto TODO** work on every row in this release once you choose a summary tool in Settings. Auto context writes a three-line summary of the task; Auto TODO fills an empty `[ ]` line in the task text with a short next step. For pages in Chrome and for Cowork in the Claude desktop app they also need the extension's Live reply streaming switch, and Cowork in the Claude desktop app also needs its **Share Cowork text for this task** step first. See **Optional summaries** below.

**Setup.** Claude Code, Codex and Antigravity need Orchestra's hooks: click a task's **monitor** button, open **Settings** and click **Install all hooks**, then restart running Claude Code sessions. If Orchestra cannot record Codex's trust for its hooks, approve them in Codex. Grok CLI, the ChatGPT app and terminal processes need no setup (macOS asks once before Orchestra can read a Terminal or iTerm2 tab). Pages in Chrome and Cowork in the Claude desktop app need the Orchestra Chat Watch extension (see [installing the extension](extensions/chat-watch/README.md#install)).

**Cowork in the Claude desktop app** runs in the cloud, and Orchestra reads it through the Chrome extension. Keep Chrome running with the extension, signed in to the same Claude account as the Claude desktop app, and tick **Claude Desktop Cowork background reads** in Settings. The extension then reads the records of each Cowork task Orchestra names from claude.ai with Chrome's sign-in, read-only; with the box off, Orchestra names none and the extension reads none. The watch also uses macOS Accessibility and Input Monitoring to confirm your first message in Claude on this Mac. The task's prompt, tool and reply text show only while the extension's Live reply streaming switch is on, after you tick "Show cached Claude Cloud conversation text in the live feed" in Settings and then click **Share Cowork text for this task** in the task's live feed; its model, effort and token counts need the extension's **Send model, effort and token counts** switch. Its cost, and a finished sub-agent's model and how long it ran, travel with that text, so they need that switch and the text steps above.

**Pages in Chrome.** Most of the details in the table for ChatGPT, Gemini and Cowork on claude.ai need the extension's two switches, which are both off by default. Without them the extension sends states, the ids and times of events, for ChatGPT whether a conversation is a Work-tab one (Orchestra does not follow those in Chrome) and, for Cowork, the names of the tools Claude uses, but no page text and no model or effort. **Live reply streaming** (in the extension's popup) adds the page text: titles, your prompt, the notes and the reply, questions, and tool details. **Send model, effort and token counts** adds the model and effort (for Cowork, also the effort Claude starts a sub-agent with and the model a finished sub-agent ran on), Cowork's context figures and costs, and the usage limits that Gemini and Cowork state. The [extension's README](extensions/chat-watch/README.md) lists, site by site, everything each switch sends.

**ChatGPT app.** Orchestra reads Chat and Work in the cloud from the app's own records on this Mac. Work in the cloud waits three seconds before showing Done, in case a Stop arrives late. When a Chat follow-up ends, the app does not save it right away. With the ChatGPT box ticked in Settings, Orchestra then reads that conversation from chatgpt.com (one read-only request naming only the conversation, and one more if it fails), so the follow-up shows its own model, content and context window when it ends. With the box off, or if that read fails, the follow-up shows Working, Done, its title and elapsed time, and the rest only once the app reloads the conversation by itself (in tests 2 to 33 minutes later, and sometimes never). If the app skips or delays its completion refresh, a turn stays Working until the refresh arrives (Unknown after four hours). A scheduled run appears only once the app learns of it, as a turn that has already finished; a run the app never records is not shown. A Work sub-agent that is still running when its parent finishes shows as unknown, unless the same ChatGPT box is ticked: Orchestra then asks chatgpt.com for that sub-agent's end and final reply and keeps the task Working until it ends. Otherwise a sub-agent's final reply shows after you open it in the app's Subagents panel. Choice cards whose question uses inline formatting are not read. After you stop a Chat turn in the middle of a command, the follow-up's Done can come early, up to two minutes late, or twice, and a follow-up sent within about a second of the Stop is missed. Closing a ChatGPT window can leave a turn showing Working instead of Unknown until the app next writes to its log.

**Effort and usage.** The live feed shows model effort and usage only when the app exposes them. Click a task's pixel character for available context or account limits; missing figures are left out. Codex and Work in the cloud record their account's limits themselves, a Cowork session reports its own limits with their date, and Gemini in Chrome shows the limits its page states (see **Pages in Chrome**). Other usage limits and credit balances come from optional reads that stay off until you tick them in Settings: Claude usage limits (see **Local Claude account limits**), the Grok CLI billing period and credit use, and the Antigravity CLI quota and AI-credit balance. These optional reads use the sign-ins on this Mac, so their figures never show on browser or cloud tasks.

**Optional summaries.** Task records stay in a local JSON file. If you enable Auto context in Settings, Orchestra sends a bounded task digest through the provider CLI you select to create a short summary. Supported choices are Claude Code, Codex, Antigravity CLI and Grok CLI when installed. Antigravity CLI and Grok CLI keep their own tool access; Orchestra only asks them in the prompt not to use tools. Antigravity CLI summaries also need agy's global `toolPermission` setting to be `always-proceed`, which lets every agy session run tools without asking. The digest may include your latest message, task notes, agent updates, reply excerpts and tool or gate details. This optional provider call is separate from local task storage and may incur provider usage.
<!-- orchestra-release-capabilities:end -->

## Quick start

**Requirements:** macOS and [Node.js](https://nodejs.org/) 22.12 or newer.

```bash
git clone https://github.com/KajIzora/Orchestra.git orchestra
cd orchestra
nvm use
npm install
npm start
```

Open the URL it prints (usually `http://127.0.0.1:47823`).

For a native window:

```bash
npm run desktop:dev
```

This opens an Electron app on the same local backend. If a server is already running, it attaches to that instead.

> [!IMPORTANT]
> Orchestra runs **shell commands on your Mac** for its *Open Workspace*, task *Focus*, and watcher features — commands **you** write. It does not sandbox them. Only run it on a machine you trust, and keep it bound to localhost. See [SECURITY.md](SECURITY.md) for details.

## The Chrome extension

Tracking ChatGPT, Gemini and Cowork on claude.ai in Chrome requires the extension, which **is not on the Chrome Web Store.** It is loaded unpacked through Chrome's developer tools:

1. Go to `chrome://extensions`
2. Enable **Developer mode** (top-right toggle)
3. Click **Load unpacked** and select the `extensions/chat-watch` folder in this repo
4. Pin it for quick access if desired

Full details and privacy notes are in [`extensions/chat-watch/README.md`](extensions/chat-watch/README.md).

## How it fits together

For those who want to build on it, here is the overall shape. The task board runs locally: signals from hooks, the extension, and process watchers all flow into a single local Node server, which drives one view.

<img src="assets/readme/architecture.svg" width="820" alt="Architecture: agent hooks, the Chrome extension, a process watcher, and the apps' own records all feed a local Node server, which drives one view" />

## Want to build on it?

Contributions and forks are welcome. The code is MIT-licensed, the server is plain Node, and the UI is vanilla HTML/CSS/JS under `public/`. Useful starting points:

- [`docs/project-actions.md`](docs/project-actions.md) — Open Workspace and task Focus launch targets
- [`docs/watching-and-hooks.md`](docs/watching-and-hooks.md) — how watchers and agent hooks work
- [`docs/api-reference.md`](docs/api-reference.md) — the local HTTP API

> [!TIP]
> **There is also a testing harness.** While building Orchestra I created a separate repository that automatically spins up agents and runs them through Orchestra's logic with extensive logging — useful for verifying changes against real agent behavior. It is **not yet public**, but I am happy to release it if there is interest. Open an issue to let me know.

---

## Reference

Everything below is the nuts-and-bolts reference for running, configuring, and building Orchestra.

### What Orchestra does

- Project sidebar with tasks, todo / waiting / done, and drag reorder.
- **Open Workspace** and task **Focus** — run your own launch targets to open apps, editors, URLs, and task-specific context ([details](docs/project-actions.md)).
- Optional **watching** — link a task to an agent session, terminal PID, or browser tab so **waiting** clears when work finishes ([details](docs/watching-and-hooks.md)).
- Optional menu-bar badge (Python + `rumps`) showing how many tasks are waiting.

### Privacy model

- **Local-first.** Task data is stored in `~/.agent-task-tracker/data.json` on your Mac. There is no Orchestra cloud account or hosted backend.
- **No built-in login.** The app is designed for `127.0.0.1` (or a host you set). Anyone who can reach the server port on your network could use the API — treat open network binding as a security risk.
- **You control integrations.** Hooks and the Chrome extension send events to your local server only.
- **Optional tokens.** Hook and browser-extension tokens can be pinned via environment variables (see `.env.example`) or auto-generated under `~/.agent-task-tracker/hook-tokens.json`.
- **Sensitive endpoints.** Config routes return hook tokens for setup; keep the server on localhost and do not expose it through tunnels you do not trust.

### What Orchestra will not do

- Sync tasks across devices or users.
- Authenticate users or enforce multi-tenant access control.
- Run in the browser on non-macOS platforms (the server is Node; the polished UI target is macOS).
- Sanitize or approve your Open Workspace / task Focus shell commands.
- Guarantee agent completion detection without the right hook, extension, or process watcher configured.

### Supported platforms

| Component | Supported |
| --------- | --------- |
| Orchestra server + web UI | macOS with Node 22.12+ |
| Menu-bar helper | macOS with Python 3 and `pip3 install rumps` (optional) |
| Electron desktop app | macOS (build with `npm run desktop:build` or `./rebuild.sh`) |
| Chrome chat watcher | Chrome on macOS (unpacked extension) |

Linux or Windows may run parts of the Node server for development, but the MVP is aimed at **macOS** as the daily driver.

### Feature tiers

#### Stable (MVP core)

- Local projects and tasks, waiting/done, reorder, colors.
- Data persisted under `~/.agent-task-tracker/`.
- Browser UI via `npm start` or `./start.sh`.
- Electron desktop via `npm run desktop:dev`.
- Manual **Open Workspace** and task **Focus** launch targets you author.

#### Optional / advanced

- **Browser chat watcher** — Chrome extension talking to localhost.
- **Local process watcher** — PID-based auto-clear.
- **Local agent hooks** — Claude Code, Codex, and Antigravity hook forwarders and in-app installers.
- **Auto context** — optional three-line task summaries from the provider CLI you select in Settings.

### Run modes

#### Browser + menu bar (recommended for first run)

```bash
./start.sh
```

Starts the Node backend and, if `rumps` is installed, the menu-bar helper. Open the UI from the menu or the URL in the terminal.

#### Backend only

```bash
npm start
# starts server.js by its full path, so the desktop app can attach to it
```

#### Desktop (Electron)

```bash
npm run desktop:dev
```

- If a backend is already running, Electron **attaches** to it.
- If not, Electron starts `server.js` for you. Quitting Electron stops only that child process — not a server you started separately with `./start.sh`.

#### Build a distributable app

```bash
npm run desktop:build    # .dmg under dist/
npm run desktop:pack     # unpacked .app under dist/ only
./rebuild.sh             # refresh icons from assets/, then pack to dist/
HOST=0.0.0.0 ./rebuild.sh # bake a network-visible host into the built app
./rebuild.sh --install-applications   # also replace /Applications/Orchestra.app
```

There is **no** `Orchestra.app` checked into this repo. Use the Electron commands above; the built bundle lives under `dist/mac-arm64/Orchestra.app` or `dist/mac/Orchestra.app`. Drag that app to Applications or the Dock if you want a system-wide shortcut.

If the desktop app bounces in the Dock with no window, check `~/.agent-task-tracker/electron-desktop.log`.

### Data and config

| Path | Purpose |
| ---- | ------- |
| `~/.agent-task-tracker/data.json` | Projects and tasks |
| `~/.agent-task-tracker/config.json` | Port/host written at startup (for menu-bar helper) |
| `~/.agent-task-tracker/hook-tokens.json` | Auto-generated hook tokens if env vars unset |
| `~/.agent-task-tracker/electron-desktop.log` | Desktop startup log |

If `data.json` is corrupted, the server renames it to `data.json.corrupt-<timestamp>` and starts fresh.

**Upgrading from an earlier version.** Earlier versions kept their board in other folders: `./start.sh` in `~/.orchestra/dev` (port 47823), and the desktop app their install script built in `~/.orchestra/stable` (port 47824). While `ORCHESTRA_DATA_DIR` is not set, this version keeps opening those boards. A folder counts when its `data.json` holds at least one project; an empty or unreadable one never does.

- A desktop app you build opens `~/.orchestra/stable`, on port 47824, whenever that folder holds a board. If `~/.agent-task-tracker` holds a board saved more recently, it says so too.
- `./start.sh` opens `~/.orchestra/dev` whenever that folder holds a board.
- `npm start`, `npm run desktop:dev` and a desktop app you build without a board in `~/.orchestra/stable` open `~/.orchestra/dev` only while `~/.agent-task-tracker` holds no board.
- No start runs a second server on a board, since two servers on one board lose each other's changes. When the board is already running, `npm start`, `./start.sh` and `node server.js` stop and print its address. The desktop app opens the board through that server when it can: `npm run desktop:dev` when this copy's `npm start` or `./start.sh` started it, a desktop app you build when it is the app's own. Otherwise the app says where the board runs and starts nothing. No start switches to another folder on its own.

Each start that keeps a board says so in a line naming the folder; a desktop app you build also writes it to `electron-desktop.log` in that folder. Nothing is moved, copied or deleted. `./start.sh` now also reads `PORT`, `HOST` and `ORCHESTRA_DATA_DIR` from `.env`, as `npm start` does (earlier versions' `./start.sh` ignored those three there). If you used `dev-start.sh`, run `./start.sh` now; if you used `stable-update.sh`, run `./rebuild.sh --install-applications` now (with `HOST=0.0.0.0` in front for your network, as before). To pick the folder yourself, set `ORCHESTRA_DATA_DIR` (see below); for a desktop app you build, set it when you build it. On a Mac that also runs another Orchestra, run this copy's `./start.sh`, `npm start` and `npm run desktop:dev` only with a throwaway `HOME` or with `ORCHESTRA_DATA_DIR` set to a folder of its own, and build its desktop app with `ORCHESTRA_DATA_DIR` set too: a desktop app you build opens `~/.orchestra/stable` whenever that folder holds a board.

### Environment variables

Optional. Copy [`.env.example`](.env.example) to `.env` and uncomment what you need. `npm start`, `./start.sh`, and `npm run desktop:dev` load `.env` automatically from the repo root; environment variables already exported by your shell or launchd plist override `.env` values.

| Variable | Purpose |
| -------- | ------- |
| `ORCHESTRA_DATA_DIR` | State folder (`data.json`, `config.json`; default `~/.agent-task-tracker`) |
| `PORT` | HTTP port (default `47823`) |
| `HOST` | Bind address (set `127.0.0.1` to avoid LAN exposure) |
| `BROWSER_CHAT_TOKEN` | Pin Chrome extension auth token |
| `CODEX_HOOK_TOKEN` | Pin Codex hook token |
| `CLAUDE_HOOK_TOKEN` | Pin Claude Code hook token |
| `GEMINI_HOOK_TOKEN` | Pin Antigravity (agy) hook token |

### Keyboard shortcuts

- `⌘1`–`⌘9` — focus project by sidebar order.
- `Enter` in new-task field — create task.
- Click task text — inline edit (`Enter` save, `Escape` cancel).

### Troubleshooting

| Problem | What to try |
| ------- | ----------- |
| Port already in use | Without `PORT`, the server moves on to the next free port after 47823 (never 47824) and prints its address, which `config.json` in its data folder also holds. A port set with `PORT`, or the port 47824 a desktop app you build uses for `~/.orchestra/stable`, does not move: the start stops and says so. Quit what is using that port (`lsof -nP -iTCP:<port> -sTCP:LISTEN`) or set `PORT` to another one. |
| Menu-bar icon missing | `pip3 install rumps`, or use the browser URL without the helper. |
| `code` not found | Install the shell command from the editor (VS Code: **Shell Command: Install 'code' command in PATH**). |
| An agent is missing from the watcher list | For Claude Code, Codex and Antigravity, install the hooks (a task's **monitor** button, then **Settings** → **Install all hooks**) and send the agent a new message. |
| Desktop window blank | Read `~/.agent-task-tracker/electron-desktop.log`; rebuild with current `electron/main.cjs`. |
| Extension cannot connect | Server must be running on localhost; check `BROWSER_CHAT_TOKEN` matches extension config. |

More detail: [Project actions](docs/project-actions.md), [Watching and hooks](docs/watching-and-hooks.md), [API reference](docs/api-reference.md).

### Auto-start at login (optional)

Template: [`launchd/com.user.agenttasktracker.plist`](launchd/com.user.agenttasktracker.plist). **Not installed automatically.**

1. Copy to `~/Library/LaunchAgents/com.user.agenttasktracker.plist`.
2. Replace `REPLACE_ME` with the absolute path to this repo.
3. `launchctl load ~/Library/LaunchAgents/com.user.agenttasktracker.plist`

Unload with `launchctl unload` on the same path.

### Project layout

```
orchestra/
├── README.md
├── assets/
│   └── readme/              # diagrams + legend SVGs
├── docs/                    # API, watching, project actions
├── start.sh                 # backend + optional menu bar
├── server.js
├── electron/                # desktop shell
├── lib/                     # server modules
├── public/                  # web UI
├── extensions/chat-watch/   # Chrome extension
├── menubar.py
├── rebuild.sh               # icon refresh + desktop pack
└── launchd/                 # LaunchAgent template
```

## License

[MIT](LICENSE).

<!-- orchestra-claude-account-limits:start -->
### Local Claude account limits

Off until you tick "Read your Claude usage limits from Anthropic's server" in the
Settings tab. While it is unticked nothing is read or sent, local Claude tasks show
"Claude usage reading is off in Settings", and a reading taken before is not shown
again; ticking or unticking it takes effect within a second, with no restart. For dev
boards and tests, `ORCHESTRA_LIVEFEED_CLAUDE_ACCOUNT=1` forces it on (the box shows
ticked and greyed out); `0` keeps its older meaning and turns every reading of that
sign-in for these limits off, the maintenance script's included (the box then shows
unticked and greyed out).

While it is on and a local Claude task is live, Orchestra reads Claude Code's sign-in from the
macOS keychain (`Claude Code-credentials`) or `~/.claude/.credentials.json`, choosing
the credential with the later expiry. Its shared collector calls Anthropic's
undocumented usage endpoint (`https://api.anthropic.com/api/oauth/usage`) at most
once per minute and honors the endpoint's Retry-After delay. Orchestra reads the
cached 5-hour and weekly percentages. For a local Claude Code CLI task, the same
admitted minute tick can also read the native prepaid USD balance from
Anthropic's organization prepaid-credits endpoint, using the current sign-in and
organization recorded by Claude Code. This is an account balance, with no claim
about which account paid for a task. Browser and cloud tasks do not use this Mac's account limits.

The app never runs a paid model turn to refresh sign-in. Limits are hidden while
sign-in is missing, expired or refused; sign in again through Claude Code to
restore them. Temporary network failures can retain the last cached reading for at
most 12½ minutes, bounded by sign-in expiry. The endpoint is undocumented and may
change without notice.
<!-- orchestra-claude-account-limits:end -->
