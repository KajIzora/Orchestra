# Watching and hooks

Orchestra can link a task to an agent or a terminal process on this Mac. The task then shows the agent's state and clears its waiting mark when the work finishes. The [current capabilities and limits](../README.md#current-capabilities-and-limits) list what Orchestra shows for each app, the build each one was checked on, and the known limits.

## Basic flow

1. Click a task's **monitor** button. The **Tracking — choose source** window opens and lists the sessions it can link, from every provider at once.
2. Click a provider (**ChatGPT**, **Claude**, **Gemini** or **Grok**) to narrow the list, or **Process** for terminal processes, then click the session or process to link.
3. The task shows **working** while the agent works, and its state when it stops: Done, Cancelled, Needs input (a permission request or a question), or Unknown when Orchestra can no longer read the source.
4. To wait without linking anything, click **Waiting** at the bottom of that window: the task shows **waiting** until you clear it. Right-click an active pill to clear it back to **monitor**.

Where each app appears in that window:

| Provider | Apps |
| --- | --- |
| **Claude** | Claude Code in the terminal and in the Claude desktop app, Cowork on claude.ai in Chrome, and Cowork in the Claude desktop app |
| **ChatGPT** | Codex in the terminal and in the ChatGPT desktop app, the ChatGPT app's Chat and Work in the cloud, ChatGPT in Chrome |
| **Gemini** | Antigravity CLI, the Antigravity app, Gemini in Chrome |
| **Grok** | Grok CLI |
| **Process** | Any process running on this Mac |

What each app needs first:

- **Claude Code, Codex and Antigravity:** Orchestra's hooks (see [Hooks](#hooks) below).
- **Grok CLI, the ChatGPT app and terminal processes:** nothing. Orchestra reads the apps' own records on this Mac, and a process's Terminal or iTerm2 tab once macOS has granted Automation permission (it asks once).
- **ChatGPT, Gemini and Cowork in Chrome:** the Orchestra Chat Watch extension (see [Browser watching](#browser-watching) below).
- **Cowork in the Claude desktop app:** the Orchestra Chat Watch extension in a running Chrome signed in to the same Claude account, and the **Claude Desktop Cowork background reads** box in Settings (see below).

## Process watching

Orchestra checks the process by its ID (`ps -p <pid>`) and marks the task Done when the process exits. While it runs, Orchestra shows the process's new output in the task's live feed: it reads the text of the Terminal or iTerm2 tab the process runs in (through AppleScript; macOS asks once for Automation permission) and, when the output goes to a file, the new end of that file. `ORCHESTRA_LIVEFEED_TERMINAL_SCRAPE=0` turns the tab reading off, `ORCHESTRA_LIVEFEED_TERMINAL_FILE=0` the file reading, and `ORCHESTRA_LIVEFEED_TERMINAL=0` both. A project's **Workspaces** list (in the project's settings) limits agent and process results to those folders (`lsof` gives each process's folder). **Process source** → **Hidden** keeps a list of command patterns you never want to see in the list.

## Browser watching

Uses the **Orchestra Chat Watch** Chrome extension (`extensions/chat-watch/` in the public release). Load the unpacked extension in Chrome, keep Orchestra running, and pick the chat in the tracking window. Optional: set `BROWSER_CHAT_TOKEN` in the environment. The extension's README describes the data it observes and its privacy switches; by default it sends states, not prompt or reply text.

It watches ChatGPT (chatgpt.com), Gemini (gemini.google.com) and Cowork on claude.ai, including a Cowork session that claude.ai opens as a `claude.ai/chat/…` page: the extension reads that session's records from claude.ai itself (read-only), because the page does not load them.

**Cowork in the Claude desktop app** runs in the cloud, and Orchestra reads it through the Chrome extension: keep Chrome running with the extension and the same Claude account signed in, and tick **Claude Desktop Cowork background reads** in Settings. The extension then reads from claude.ai (read-only, with Chrome's sign-in) the records of each Cowork task Orchestra names, your account's id and organizations (to check that Chrome is signed in to the task's account) and your chat list (to find the task's session); with the box off it reads none of these. The [capabilities section](../README.md#current-capabilities-and-limits) lists the macOS permissions it uses and when its text is shown.

## Hooks

Claude Code, Codex and Antigravity report to Orchestra through hooks: small scripts the agent runs at each step, which forward the event to your local Orchestra server. To install them, click a task's **monitor** button, open the **Settings** tab and click **Install all hooks** (or one agent's own install button). Each installer saves a copy of the configuration file it changes next to that file before changing it.

| Agent | Hook script | File it changes | After installing |
| --- | --- | --- | --- |
| Claude Code (terminal and Claude desktop app) | `~/.claude/hooks/task-app-claude-hook.sh` | `~/.claude/settings.json` | Restart running Claude Code sessions. |
| Codex (terminal and ChatGPT desktop app) | `~/.codex/hooks/task-app-codex-hook.sh` | `~/.codex/config.toml` | Orchestra records Codex's trust for its hooks. If it says it could not, approve Orchestra's hooks in Codex. |
| Antigravity (CLI and app) | `~/.gemini/hooks/task-app-gemini-hook.sh` | `~/.gemini/config/hooks.json` | The next Antigravity turn reports to Orchestra. |

The same routes are available without the app: `POST /api/claude-hooks/install-local`, `POST /api/codex-hooks/install-local` and `POST /api/gemini-hooks/install-local` (the `gemini-hooks` routes serve Antigravity). Each agent's **Test … hook capture** button adds a sample event to Orchestra's list for that agent; it does not run the agent or its hook script.

Each hook posts to Orchestra with a token. The config routes (`GET /api/claude-hooks/config`, `/api/codex-hooks/config`, `/api/gemini-hooks/config`) return `{ token, apiBase }` for the installed scripts. Tokens are generated in your data folder (`hook-tokens.json`) unless you pin them with `CLAUDE_HOOK_TOKEN`, `CODEX_HOOK_TOKEN` or `GEMINI_HOOK_TOKEN` (the Antigravity hooks' token).

<!-- orchestra-release-guide-links:start -->
See the [current capabilities and limits](../README.md#current-capabilities-and-limits), [API reference](api-reference.md), [watching and hooks](watching-and-hooks.md), and [project actions](project-actions.md).
<!-- orchestra-release-guide-links:end -->
