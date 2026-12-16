# Security

Orchestra Lite is a local Linux app designed for one person on one machine. Task records live in a JSON file under
your home directory (`~/.orchestra/lite/`). Optional integrations can send selected data to provider services.

## What Orchestra does and does not do

- **No Orchestra analytics service.** Hooks and the browser extension report to your local Orchestra server. Browser
  task observation can read the provider's own session history. If you enable Auto context, the CLI you choose (Claude
  Code or Codex) receives a bounded task digest to summarize.
- **Account reads are opt-in.** Each read that Orchestra's server makes from a provider's server with a sign-in it finds
  on this machine has its own box in the Settings tab and stays off until you tick it, such as your Claude usage limits
  with Claude Code's sign-in. These are reads; the app never runs a paid model turn to refresh sign-in.
- **Terminal output only from files.** For a terminal process you link to a task, Orchestra shows new output only when
  the process writes it to a regular file, or when you source the optional `scripts/lite-terminal-capture.bash`, which
  records new GNOME Terminal shells into `~/.orchestra/lite/terminal-logs/`.
- **Localhost only.** The Lite launcher binds the server to `127.0.0.1`. The server has **no built-in authentication**:
  anyone who can reach the port can use the API. Do not expose it through a tunnel or proxy.
- **It runs shell commands you configure.** The *Open Workspace*, task *Focus* and watcher features execute shell
  commands and scripts that **you** author. Orchestra does not sandbox or validate them. Only enter commands you trust.
- **Window focus is narrow.** The optional GNOME Shell extension (`extensions/gnome-window-focus`) only lists windows and
  activates the one you picked. It does not evaluate arbitrary Shell code.
- **Local task storage.** There is no Orchestra account or hosted backend. Optional provider calls can send a digest
  containing message, note, reply, tool and gate details.

## Tokens

Hook and browser-extension tokens are generated at runtime and stored outside the repository (under your data
directory). No token is hardcoded in the code.

## Reporting a vulnerability

Please report security issues privately via GitHub Security Advisories ("Report a vulnerability" on the **Security**
tab) rather than opening a public issue.

## Supported versions

Only the latest version on the `linux` branch is supported.
