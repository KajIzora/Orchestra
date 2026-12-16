# Orchestra for Linux (Orchestra Lite)

Orchestra is a local board for tracking parallel work across projects, especially tasks that are **waiting on an AI
agent** or a long-running process. Orchestra Lite is its Linux build: the same server and board, opened in a Chrome app
window, with a GNOME top-bar panel and desktop-window focus. One user, one machine: task data stays in a folder under
your home directory, and the server listens on `127.0.0.1` only.

This is the `linux` branch of the Orchestra repository. The `main` branch is the macOS app.

## Quick start

**Requirements:** Linux with a GNOME desktop (tested on Ubuntu 26.04 with GNOME 50; the window-focus extension is marked for GNOME 46 and 50), [Node.js](https://nodejs.org/) 22.12 or
newer, Python 3, and Google Chrome or Chromium.

```bash
git clone -b linux https://github.com/KajIzora/Orchestra.git orchestra
cd orchestra
npm ci --omit=dev
npm run lite:desktop
```

`npm run lite:desktop` starts one background server on `http://127.0.0.1:47825`, opens the board in a Chrome app window
and adds an Orchestra icon to the top bar. Running it again reuses the same server. Closing the window leaves the server
running, so agent hooks keep arriving; the next launch opens it again.

To run the server in the foreground instead (no window, Ctrl+C stops it):

```bash
npm start
```

Then open `http://127.0.0.1:47825` in a browser.

### A launcher in the app menu

To start Orchestra from the GNOME app menu, save this as `~/.local/share/applications/orchestra-lite.desktop`, with
`/path/to/orchestra` replaced by your copy's folder and `node` by the full path `which node` prints:

```ini
[Desktop Entry]
Type=Application
Name=Orchestra Lite
Exec=node /path/to/orchestra/scripts/lite-desktop.js
Path=/path/to/orchestra
Icon=/path/to/orchestra/assets/orchestra_app_icon.png
Terminal=false
Categories=Utility;
StartupWMClass=chrome-orchestra.localhost__-Default
```

## Connect your agents

Open **Settings → Install hooks on this machine** once. It installs the Claude Code, Codex and Antigravity hooks.
Unrelated hooks and settings are kept, and each changed configuration file gets an adjacent `.orchestra-backup-*` copy.
Restart an agent session that was already running so it picks up the hooks.

What Orchestra Lite tracks:

- Local terminal processes: discovery, workspace filtering, and completion when the process exits.
- Claude Code CLI and Claude Code Desktop, through local hooks and transcripts.
- Codex CLI and Codex Desktop, through local hooks, transcripts and read-only approval lookup.
- The Antigravity CLI and Antigravity app, through the shared hook, transcript and database readers.
- ChatGPT, Gemini and Claude chats in Chrome, and Claude Cowork sessions, with the Chrome extension below.

To track a task, open its **monitor** menu and choose the running agent, process or chat. Finished, waiting and
needs-input states then show on the board and in the top-bar panel.

**Auto context** and **Auto TODO** work with Claude Code or Codex: choose the tool under **Settings → Auto context →
Tool**. Summaries run that CLI locally.

## Chrome extension (browser chats)

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Choose **Load unpacked** and select the `extensions/chat-watch` folder of this copy.
3. Refresh any open ChatGPT, Claude or Gemini tabs.

The extension finds the Orchestra server on this machine by itself. Start a reply, then pick the conversation under a
task's **monitor** menu. Reply streaming and model/token counts are separate opt-ins in the extension's popup, off until
you turn them on. Everything the extension sends goes to the local server only.

## Top-bar panel and shortcut

`npm run lite:desktop` also starts the top-bar icon. Single-click it to open or close the panel: projects, tasks, their
states and previews. Clicking a task focuses its target window. **Up/Down** move between tasks and **Enter** focuses
one. Right-click the icon for **Open Orchestra**, **Refresh** and **Quit menu bar**. To start only the panel, run
`npm run lite:tray`; set `ORCHESTRA_LITE_TRAY=0` to launch without it.

The panel uses Python's GTK 3 and WebKit2 4.1 bindings. On Ubuntu or Debian:

```bash
sudo apt install python3-gi gir1.2-gtk-3.0 gir1.2-webkit2-4.1
```

To add a keyboard shortcut (**Ctrl+Alt+O**) that toggles the panel, run `npm run lite:shortcut`. It checks for key
conflicts, keeps your other shortcuts and saves a backup under `~/.local/state/orchestra-lite/`. Change the key later
under **GNOME Settings → Keyboard → Custom Shortcuts → Open Orchestra menu**.

## Focus a desktop window

A task's **Focus → Add focus target → Desktop window** lists your open windows; pick one and save. Clicking the task
then raises that exact window. Watching a local Claude Code or Codex agent also adds a focus target for its terminal
window automatically when the window title matches.

On GNOME Wayland this uses a small GNOME Shell extension, **Orchestra Window Focus**, which only lists and activates
windows. Install it with:

```bash
npm run lite:windows:setup
```

Then sign out and back in once, and reopen Orchestra. Turn it off any time in GNOME's Extensions app.

## Terminal output in the live feed (optional)

GNOME Terminal does not let other programs read a tab's text. To see a linked process's terminal output in the live
feed, add this line to `~/.bashrc` (with your copy's folder):

```bash
[ -f /path/to/orchestra/scripts/lite-terminal-capture.bash ] && . /path/to/orchestra/scripts/lite-terminal-capture.bash
```

Terminals opened afterwards are recorded with util-linux `script` into `~/.orchestra/lite/terminal-logs/`. Orchestra
empties a log nobody watches after 15 idle minutes and deletes it when the terminal closes.

## Data and settings

Everything lives in `~/.orchestra/lite/`:

- `data.json`: projects, tasks and watch bindings.
- `hook-tokens.json`: local hook credentials; do not share it.
- `lite-server.log` and `lite-tray.log`: startup and runtime messages.

`PORT` and `ORCHESTRA_DATA_DIR` choose another port or data folder, for example
`PORT=47830 ORCHESTRA_DATA_DIR=~/orchestra-test npm run lite:desktop`. The launcher refuses a port another program or
another Orchestra copy already uses.

## Limits

- Automatic focus matches desktop windows, not individual terminal tabs.
- Existing terminal scrollback is not readable; status tracking still works, and the optional capture above shows new
  output.
- Cloud-only agent sessions and ChatGPT's desktop app are not tracked on Linux.

## More documentation

The guides in `docs/` (API reference, watching and hooks, project actions) are shared with the macOS app. Parts that
name macOS apps, Terminal or iTerm2 tabs, or macOS permissions apply to the Mac only.

## Updating

```bash
git pull
npm ci --omit=dev
```

Then quit the top-bar icon (right-click → **Quit menu bar**), stop the server (`pkill -f "$PWD/server.js"`), and launch
again.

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

While it is on and a local Claude task is live, Orchestra reads Claude Code's sign-in from
`~/.claude/.credentials.json`. Its shared collector calls Anthropic's
undocumented usage endpoint (`https://api.anthropic.com/api/oauth/usage`) at most
once per minute and honors the endpoint's Retry-After delay. Orchestra reads the
cached 5-hour and weekly percentages. For a local Claude Code CLI task, the same
admitted minute tick can also read the native prepaid USD balance from
Anthropic's organization prepaid-credits endpoint, using the current sign-in and
organization recorded by Claude Code. This is an account balance, with no claim
about which account paid for a task. Browser and cloud tasks do not use this machine's account limits.

The app never runs a paid model turn to refresh sign-in. Limits are hidden while
sign-in is missing, expired or refused; sign in again through Claude Code to
restore them. Temporary network failures can retain the last cached reading for at
most 12½ minutes, bounded by sign-in expiry. The endpoint is undocumented and may
change without notice.
<!-- orchestra-claude-account-limits:end -->
