# API reference

All endpoints return JSON. Errors are `{ "error": "message" }` with an appropriate HTTP status.

The server listens on `http://127.0.0.1:<port>` (or the host/port you configured). There is no built-in login; keep the server bound to localhost.

| Method   | Path                                      | Body                              |
| -------- | ----------------------------------------- | --------------------------------- |
| `GET`    | `/api/state`                              | —                                 |
| `GET`    | `/api/recovery-notice`                    | —; the "file access stopped" notice alone (below) |
| `POST`   | `/api/recovery-notice/dismiss`            | `{}`; removes the "file access stopped" notice (below) |
| `POST`   | `/api/projects`                           | `{ name, workspace_items?, workspace_commands?, launch_command?, launch_commands?, color? }` |
| `PATCH`  | `/api/projects/:id`                       | Partial project fields |
| `DELETE` | `/api/projects/:id`                       | —                                 |
| `POST`   | `/api/projects/reorder`                   | `{ ids: [...] }`                  |
| `POST`   | `/api/projects/:id/tasks`                 | `{ text, is_agent?, focus_items?, focus_commands? }` |
| `PATCH`  | `/api/projects/:id/tasks/:taskId`         | Partial task fields, including `focus_items` / `focus_commands` and boolean `auto_context_off`; `auto_context` is server controlled |
| `POST`   | `/api/projects/:id/tasks/:taskId/auto-context/regenerate` | `{ viewing?: true }`; refreshes the current turn while auto context is enabled |
| `POST`   | `/api/projects/:id/tasks/:taskId/auto-context/viewing` | `{ viewing: boolean }`; gives an open context window queue priority |
| `GET`    | `/api/settings` | —; includes auto context tool availability and last call status |
| `PUT`    | `/api/settings` | Partial settings, including `auto_context_tool`, `auto_context_model` and the Auto TODO booleans `auto_todo_on_watch`, `auto_todo_on_prompt`, `auto_todo_manual` (on unless set false) and `auto_todo_clear_completed` (off unless set true) |
| `POST`   | `/api/projects/:id/tasks/:taskId/auto-todo` | `{ line_text }` for a bare `[ ]` line (nothing after the box); returns `{ phrase, line, binding_hash }` from the selected auto context tool without writing, or `{ status, error }`: 409 `unavailable`, `unlinked`, `no-evidence`, `watch-changed`, `superseded` (the agent kept working during the call), `task-missing`, `busy`; 502 `timeout`, `setup_error`, `parse_error`, `failed` |
| `POST`   | `/api/projects/:id/tasks/:taskId/auto-todo/apply` | `{ expected_text, text, binding_hash }`; writes `text` only if it fills one `[ ]` line of the stored `expected_text` under the same watch, else 409 `text-changed` / `watch-changed` |
| `POST`   | `/api/projects/:id/tasks/:taskId/auto-todo/append` | —; Ctrl+. on a selected task: writes a TODO under the first unchecked `[ ] text` line (ticking it), or last; returns `{ ok, phrase, held, text }` (`held`: it waits for the open text box to close), or the `auto-todo` statuses including `off` |
| `POST`   | `/api/projects/:id/tasks/:taskId/auto-todo/editing` | `{ editing }` boolean; while true (or for 10 minutes), appended TODOs wait and land when it turns false |
| `POST`   | `/api/auto-context/test` | `{}`; queues one sample summary with the selected tool and checks its returned session ID against local pickers after exit |
| `DELETE` | `/api/projects/:id/tasks/:taskId`         | —                                 |
| `POST`   | `/api/projects/:id/tasks/reorder`         | `{ ids: [...] }`                  |
| `POST`   | `/api/projects/:id/tasks/:taskId/focus`   | —                                 |
| `POST`   | `/api/projects/:id/focus`                 | —                                 |
| `POST`   | `/api/projects/:id/workspace`             | —                                 |
| `GET`    | `/api/claude-hooks/config`                | `{ token, apiBase }` for Claude hook forwarding |
| `GET`    | `/api/claude-hooks/status`                | Optional `project_id`; local install flag |
| `POST`   | `/api/claude-hooks/install-local`         | Writes Claude hook script and merges into `~/.claude/settings.json` |
| `POST`   | `/api/claude-hooks/event`                 | Header `X-Claude-Hook-Token`: Claude Code hook payload |
| `GET`    | `/api/codex-hooks/config`                 | `{ token, apiBase }` for Codex hook forwarding |
| `POST`   | `/api/codex-hooks/install-local`          | Writes the Codex hook script, adds Orchestra's hook block to `~/.codex/config.toml`, and reports in `trust` whether Codex trust for the hooks was recorded |
| `POST`   | `/api/codex-hooks/event`                  | Header `X-Codex-Hook-Token`: Codex hook payload |
| `GET`    | `/api/gemini-hooks/config`                | `{ token, apiBase }` for Antigravity (agy) hook forwarding |
| `POST`   | `/api/gemini-hooks/install-local`         | Writes the Antigravity (agy) hook script and merges Orchestra's hooks into `~/.gemini/config/hooks.json` |
| `POST`   | `/api/gemini-hooks/event`                 | Header `X-Gemini-Hook-Token`: Antigravity (agy) hook payload |
| `GET`    | `/api/processes/local`                    | Query: `include_all?`, `query?` |
| `GET`    | `/api/projects/:id/processes/local`      | Query: `include_all?`, `query?`; cwd filter from project workspaces |
| `POST`   | `/api/projects/:id/tasks/:taskId/watch-link` | See [Watching and hooks](watching-and-hooks.md) |
| `POST`   | `/api/projects/:id/tasks/:taskId/watch-unlink` | — clears `watch_tracking` |
| `GET`    | `/api/browser-chats/config`               | `{ token, apiBase }` for the Chrome extension |
| `GET`    | `/api/browser-chats?provider=`             | Extension tab snapshots |
| `POST`   | `/api/browser-chats/snapshot`             | Header `X-Browser-Chat-Token` |
| `POST`   | `/api/browser-chats/complete`             | Header `X-Browser-Chat-Token` |
| `POST`   | `/api/browser-chats/cancel`               | Header `X-Browser-Chat-Token`; ChatGPT/Claude/Gemini explicit cancel clear |

When `workspace_items` is supplied on project create/update, the server normalizes those rows and regenerates `workspace_commands`. Project `launch_command` / `launch_commands` are legacy compatibility fields; when supplied, they are folded into custom workspace targets unless an equivalent target already exists.

Tasks may include `focus_items` for task-scoped focus actions. The server derives legacy `focus_commands` from those rows for old clients. Tasks may also include `watch_tracking` (`ide_agent` for an agent session, `process`, or `browser_chat`), and the legacy `cursor_tracking` field for compatibility.

Status transitions are enforced server-side: moving a task to `waiting` stamps `waiting_since`; moving to `done` stamps `completed_at`; leaving either clears the stamp. Leaving `waiting` or marking `done` clears watcher tracking.

If the server's background file work stops being carried out (a file check or a `data.json` save still waiting after 20 or 30 seconds), the server saves the board with synchronous file calls and writes `backend-recovery.json` in its data folder. Once the board is saved it also keeps evidence of the stop for diagnosis in `backend-recovery/<UTC time>-<process id>/` in the data folder, which `backend-recovery.json` names as `evidence_folder` (when none is kept, `evidence_skipped` says why, such as low disk space): a native thread sample (macOS), Node's diagnostic report (with a report for each worker thread), the open files and what was waiting, with environment values, the computer's name, network interfaces, the home folder and user name, hook tokens and `config.json` secrets removed. It takes 5 seconds at most (a backend the desktop app restarts is ended 3 seconds later even if a step hangs), keeps the five newest stops and 50 MB at most, and no route serves it; `ORCHESTRA_FILE_ACCESS_EVIDENCE=0` turns it off. A backend the desktop app started then ends itself and the app starts a fresh one (at most once a minute, three times in ten minutes); any other server keeps serving and saves synchronously until it is restarted. Until the notice is dismissed, `GET /api/state` includes `recovery_notice`: `{ stopped_at, board_saved, restart: "automatic" | "manual", restarted }`, where `restarted` is true for a server started after the stop. Without a notice the field is absent. `GET /api/recovery-notice` serves the same value alone as `{ recovery_notice }` (`null` without a notice); the board asks it every 30 seconds, because it refreshes `/api/state` on its own only while a watch is active. `ORCHESTRA_FILE_ACCESS_WATCHDOG=0` turns the check off.

## Auto context

Auto context is off globally until an installed, supported provider CLI is selected. This release supports Claude Code, Codex, Antigravity CLI and Grok CLI. Default models are `haiku`, `gpt-5.6-luna`, `gemini-3.8-flash-low` and `grok-4.6`, respectively. A saved Antigravity model that is exactly the earlier default, `gemini-3.6-flash-low`, which Antigravity no longer offers, now reads as the current default; any other saved model is kept. Settings and Test can send a bounded task digest to the selected provider for a three-line summary. Antigravity CLI and Grok CLI use prompt guidance and keep their own tool access. Antigravity CLI summaries need agy's global `toolPermission` setting to be `always-proceed`, which lets every agy session run tools without asking; under any other setting, a call that is otherwise valid is refused with a message that says so. A task's summary runs when you send its agent a message (Goal, You asked, Now) and again when the agent finishes or stops for your input (Goal, You asked, Status). Browser chats and cloud sessions are summarized only when they finish. The digest may contain the latest user message, the end of the agent's previous reply, task notes, agent updates, reply excerpts and tool or gate details; provider usage may apply. Task records themselves remain local. `GET /api/state` includes `auto_context_enabled`. Each task carries server-written `auto_context` (summary text, source turn/sequence, timestamps, pending state and errors) and a user-set boolean `auto_context_off`. Regenerate queues a current-turn summary, including mid-turn content, and never changes `context_note`.

Auto TODO uses the same selected tool, digest, isolation and queue to write one short action phrase on a bare `[ ]` task-text line (a line with your own words never qualifies): right-click the line, or start watching an agent or process on a task whose text box is empty (the `auto_todo_on_watch` setting, on by default). With `auto_todo_on_prompt` on, each prompt you send a linked local Claude Code or Codex agent (its UserPromptSubmit hook) adds a TODO for that prompt under the first unchecked line and ticks that line; these calls are recorded under the trigger `auto_todo_prompt`. With `auto_todo_clear_completed` on, adding such a TODO also removes the `[x]` lines. A process digest holds the command, working folder and recent output. The automatic first TODO waits up to five minutes after a link for the first activity, writes only into a still-empty box under the same watch, and runs once per link. `GET /api/state` includes `auto_todo_available`; each automatic attempt records `auto_todo.first_status` on the task. The phrase is written only if the text is unchanged since the right-click (apart from the editor's own save trimming); without a selected tool, evidence, the same watch or unchanged text, the text is left unchanged. A first TODO pending when the server stops is not resumed; its status becomes `interrupted`.

Test returns `picker_check: "clear_after_exit"` when its exact returned session ID is absent from the post-run local discovery and project pickers. It returns `"unverified"` if the tool supplies no ID or a picker cannot be read. A matching picker row fails the Test. This post-run check does not inspect the picker while the CLI is still running.

Local hook status responses include `summarizer_guard` and `needs_reinstall`; Settings exposes the same checks as `auto_context_hooks`. These fields inspect installed script bytes without changing the hooks. The Claude status `GET /api/claude-hooks/status` also answers `needs_reinstall: true` with a plain `reinstall_reason` while Orchestra's approval-telemetry lines in `~/.claude/settings.json` name another board's address (for example "Claude approval events go to the Orchestra board at http://127.0.0.1:47823"); `auto_context_hooks` keeps the script check alone. The Antigravity (agy) status `GET /api/gemini-hooks/status` also reports the local script's `script_state`, `script_version` and `script_outdated`, and `script_upgrade`: what the server did for the local install, including `debug_log_env_dumps` when it replaced a script that wrote the hook environment into the hook-debug log. The server replaces an installed agy hook script only when it is exactly one an older Orchestra wrote, the script file only (hooks config, other hooks, edited scripts, symbolic links and the logs are left as they are). It does so for the local script when the server uses the default dev, stable or legacy data folder; set `ORCHESTRA_AGY_HOOK_AUTO_UPGRADE=0` to turn that off, `1` to include the local script for any data folder. Installs create a missing hook-debug log with mode 0600.

<!-- orchestra-release-api-note:start -->
## Current capabilities and auto context

See the [current capabilities and limits](../README.md#current-capabilities-and-limits), [watching and hooks](watching-and-hooks.md), and [project actions](project-actions.md). Auto context is optional and supports installed Claude Code, Codex, Antigravity CLI, and Grok CLI. `GET /api/state` reports `auto_context_enabled`. `GET /api/settings` reports tool availability and the last call; `PUT /api/settings` selects `auto_context_tool` and `auto_context_model`; `POST /api/auto-context/test` checks the selected tool. A task's `auto_context` is server written, while `auto_context_off` is user set through `PATCH /api/projects/:id/tasks/:taskId`. `POST /api/projects/:id/tasks/:taskId/auto-context/regenerate` refreshes its summary, and `POST /api/projects/:id/tasks/:taskId/auto-context/viewing` marks an open context view for queue priority. These calls may send a bounded task digest to the selected provider.
<!-- orchestra-release-api-note:end -->
