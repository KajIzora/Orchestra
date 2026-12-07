# Security

Orchestra is a local macOS app designed for one person on one machine. Task
records live in a JSON file under your home directory. Optional integrations
can send selected data to provider services.

## What Orchestra does and does not do

- **No Orchestra analytics service.** Hooks and the browser extension report to
  your local Orchestra server. Browser task observation can read the provider's
  own session history. If you enable Auto context, the selected provider CLI
  receives a bounded task digest to summarize. Supported choices are Claude
  Code, Codex, Antigravity CLI and Grok CLI when installed. Antigravity CLI and
  Grok CLI keep their own tool access.
- **Account and background reads are opt-in.** Each read that Orchestra's
  server makes from a provider's server, with a sign-in it finds on this Mac,
  has its own box in the Settings tab and stays off until you tick it: your
  Claude usage limits (and, for Claude Code in the terminal, the prepaid
  balance) with Claude Code's sign-in; the ChatGPT reads of a Work sub-agent's
  end and of a finished Chat follow-up with the Codex/ChatGPT sign-in; the Grok
  CLI billing period and credit use (Grok CLI can sign in with a Cursor account;
  a second box lets Orchestra use that sign-in for this read); and the
  Antigravity CLI quota and AI-credit balance. Claude Desktop Cowork background
  reads have a box too, but they need a part of the Chrome extension that this
  release does not include yet, so with the public extension that box does
  nothing. These are reads; the app never runs a paid model turn to refresh
  sign-in.
- **It reads the window of a terminal process you watch.** When you link a task
  to a terminal process, Orchestra reads the text of the Terminal or iTerm2 tab
  the process runs in (through AppleScript, about once a second while the
  process runs) and shows its new lines in the task's live feed; if the
  process writes its output to a file, it also reads the new end of that file.
  The code is `lib/live_terminal_adapter.js` and `lib/terminal_applescript.js`.
  macOS asks once for Automation permission before Orchestra can read a
  Terminal or iTerm2 tab. Set `ORCHESTRA_LIVEFEED_TERMINAL_SCRAPE=0` to turn the
  tab reading off, `ORCHESTRA_LIVEFEED_TERMINAL_FILE=0` to turn the file reading
  off, or `ORCHESTRA_LIVEFEED_TERMINAL=0` to turn off all terminal output
  reading.
- **Localhost by default.** The server binds to `127.0.0.1` unless you set
  `HOST` yourself. It has **no built-in authentication** — anyone who can reach
  the port can use the API. Do not bind it to `0.0.0.0` or expose it through a
  tunnel on a network you do not fully trust.
- **It runs shell commands you configure.** The *Open Workspace*, task *Focus*,
  and watcher features execute shell commands and scripts
  that **you** author. Orchestra does not sandbox or validate them. Only enter
  commands you trust, and only run Orchestra on a machine you trust.
- **Local task storage.** Tasks live in a JSON file under your home directory.
  There is no Orchestra account or hosted backend. Optional provider calls can
  send a digest containing message, note, reply, tool and gate details.

## Tokens

Hook and browser-extension tokens are generated at runtime and stored outside
the repository (under your data directory). No token is hardcoded in the code.

## Reporting a vulnerability

Please report security issues privately via GitHub Security Advisories
("Report a vulnerability" on the **Security** tab) rather than opening a public
issue. We aim to respond within a few days.

## Supported versions

Only the latest version on the default branch is supported.
