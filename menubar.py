#!/usr/bin/env python3
"""Menu bar helper for Orchestra.

Polls the backend every 30s. Shows a badge with the count of waiting tasks
across all projects, and a menu listing each waiting task.

Requires: rumps (pip install rumps), requests (pip install requests).
"""

import json
import os
import re
import subprocess
import threading
import time
import webbrowser
from pathlib import Path
from urllib import error as urlerror
from urllib import parse as urlparse
from urllib import request as urlrequest

try:
    import rumps
except ImportError:
    raise SystemExit(
        "rumps is required. Install with: pip3 install rumps\n"
        "(you may also want: pip3 install requests)"
    )

def _config_path():
    data_dir = os.environ.get("ORCHESTRA_DATA_DIR", "").strip()
    if data_dir:
        return Path(os.path.expanduser(data_dir)) / "config.json"
    return Path.home() / ".agent-task-tracker" / "config.json"


CONFIG_PATH = _config_path()
POLL_INTERVAL_SEC = 30
APP_DIR = Path(__file__).resolve().parent
START_SCRIPT = APP_DIR / "start.sh"
STATUS_DOT_ICON_SIZE = (14, 14)
# A menu row is one line: past this the macOS menu just gets wider. Same cap the tray labels use
# (lib/tray_state.js formatTaskTrayLabel).
MAX_LABEL_LEN = 70
# A checklist line that is already ticked off, which is never what a task is "about".
CHECKED_LINE = re.compile(r"^\[[xX]\](?:\s+|$)")


def read_config():
    path = _config_path()
    try:
        with path.open("r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError):
        return None


def fetch_state(host, port, timeout=3):
    url = f"http://{host}:{port}/api/state"
    with urlrequest.urlopen(url, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def post_json(host, port, path, timeout=3):
    url = f"http://{host}:{port}{path}"
    req = urlrequest.Request(
        url,
        data=b"{}",
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urlrequest.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def waiting_minutes(since_iso):
    from datetime import datetime, timezone
    try:
        then = datetime.fromisoformat(since_iso.replace("Z", "+00:00"))
    except ValueError:
        return 0
    delta = datetime.now(timezone.utc) - then
    return max(0, int(delta.total_seconds() // 60))


def menu_bar_projects(state):
    return [project for project in state.get("projects", []) if not project.get("is_backlog")]


def has_task_focus_commands(task):
    commands = task.get("focus_commands") if isinstance(task, dict) else None
    return isinstance(commands, list) and any(isinstance(command, str) and command.strip() for command in commands)


def parse_created_ms(task):
    from datetime import datetime
    try:
        created = task.get("created_at") if isinstance(task, dict) else None
        if not created:
            return 0
        return datetime.fromisoformat(created.replace("Z", "+00:00")).timestamp()
    except (TypeError, ValueError):
        return 0


def is_task_backlog(task):
    return bool(isinstance(task, dict) and task.get("is_task_backlog"))


def is_batch_task(task):
    """Mirrors lib/batch_tasks.js isBatchTask: a parent row that owns a list of child ids."""
    return bool(
        isinstance(task, dict)
        and task.get("is_batch") is True
        and isinstance(task.get("batch_child_ids"), list)
    )


def truncate(text, max_len=MAX_LABEL_LEN):
    text = str(text or "")
    if len(text) <= max_len:
        return text
    return text[: max_len - 1] + "…"


def task_line(text):
    """The first line of the task body that still needs doing, ticked-off items skipped.

    Mirrors lib/tray_state.js getCompactTrayTaskLine.
    """
    for line in str(text or "").splitlines():
        stripped = line.strip()
        if stripped and not CHECKED_LINE.match(stripped):
            return stripped
    return ""


def task_title(task):
    """What to CALL a task in the menu.

    The same header preference every other surface uses (lib/tray_state.js
    getCompactTrayTaskTitle, public/app.js taskHeaderTitle): the name the user typed, then the live
    chat header, then the captured one, and only then the task's own first open line. The menu used
    to print the whole `text` field, so a multi-line task smeared across the menu bar.
    """
    if not isinstance(task, dict):
        return "Untitled task"
    for key in ("manual_title", "live_chat_title", "chat_title"):
        value = str(task.get(key) or "").strip()
        if value:
            return truncate(value)
    return truncate(task_line(task.get("text")) or "Untitled task")


def visible_project_tasks(project):
    """The project's TOP-LEVEL rows.

    A batch child belongs under its parent (see project_tray_items), never beside it, so it is
    dropped here — the same rule lib/tray_state.js buildCompactTrayModel applies to the tray.
    """
    raw = project.get("tasks", []) if isinstance(project, dict) else []
    tasks = [task for task in raw if isinstance(task, dict)]
    batch_ids = {task.get("id") for task in tasks if is_batch_task(task) and task.get("id")}
    return [
        task
        for task in tasks
        if not is_task_backlog(task) and task.get("batch_parent_id") not in batch_ids
    ]


def batch_child_tasks(project, batch):
    """A batch's children in `batch_child_ids` order (lib/batch_tasks.js batchChildren)."""
    if not isinstance(project, dict) or not is_batch_task(batch):
        return []
    by_id = {
        task.get("id"): task for task in project.get("tasks", []) if isinstance(task, dict)
    }
    children = (by_id.get(child_id) for child_id in batch.get("batch_child_ids", []))
    return [child for child in children if child and not is_task_backlog(child)]


def task_has_watcher(task):
    return bool(task.get("watch_tracking") or task.get("cursor_tracking")) if isinstance(task, dict) else False


# A batch's derived status, spoken in the menu's own status vocabulary. `working` means an agent is
# running under the batch, which this menu has always called `watching`; `open` has nothing being
# tracked yet, which is the neutral monitor dot.
BATCH_STATUS_TO_TRAY = {
    "needs_input": "needs_input",
    "working": "watching",
    "done": "done",
    "open": "monitor",
}


def _int(value, fallback=0):
    return value if isinstance(value, int) and not isinstance(value, bool) else fallback


def batch_display(task):
    """`(status, count)` for a batch parent, in the board's precedence.

    The server derives `batch_state` for every task it serves (server.js projectWithBatchState), so
    this READS it rather than re-counting children. The precedence is the board's pill
    (public/app.js buildBatchStatusPill):

      1. `override_status` — the user set the PARENT's own status (Waiting / Done). It wins over
         everything the children say, and takes the count with it: the fraction would be describing
         children the label is no longer about.
      2. `all_passive` — nothing underneath is being tracked (every child is a manual wait or was
         never started). Neutral monitor state, and again no count: "0/0" is noise.
      3. otherwise the derived status, carrying `counted_done`/`counted_total` — ACTIVE children
         only, so a batch of five where two agents are running reads 0/2, not 0/5.

    `counted_*` falls back to the original pair for a payload from a server that has not been
    restarted onto the new aggregate.
    """
    state = task.get("batch_state") if isinstance(task, dict) else None
    state = state if isinstance(state, dict) else {}
    override = state.get("override_status")
    if override in ("waiting", "done"):
        return override, ""
    counted_done = _int(state.get("counted_done"), _int(state.get("done_count")))
    counted_total = _int(state.get("counted_total"), _int(state.get("child_count")))
    all_passive = state.get("all_passive")
    if all_passive is None:
        all_passive = counted_total == 0
    if all_passive:
        return "monitor", ""
    return BATCH_STATUS_TO_TRAY.get(state.get("status"), "monitor"), f"{counted_done}/{counted_total}"


def task_tray_status(task):
    if not isinstance(task, dict):
        return "none"
    # A batch parent has no watch state of its own; what it shows is the aggregate the server
    # attached, read through the board's display precedence.
    if is_batch_task(task):
        return batch_display(task)[0]
    status = task.get("status")
    watch_finished = task.get("watch_finished")
    if status == "todo" and isinstance(watch_finished, dict) and watch_finished.get("needs_input"):
        return "needs_input"
    if status == "todo" and watch_finished:
        return "done"
    if status == "waiting" and task_has_watcher(task):
        return "watching"
    if status == "waiting":
        return "waiting"
    if status == "done":
        return "done"
    return "todo"


STATUS_DOT = "●"

STATUS_COLORS = {
    "needs_input": "#e06a5a",
    "watching": "#4a7dc9",
    "waiting": "#d79a2a",
    "done": "#2d9d78",
    # Batch-only: nothing under this batch is being tracked. Deliberately colourless-looking — the
    # board shows the same state as its plain grey "monitor" eye.
    "monitor": "#8b877f",
}

STATUS_RANK = {
    "needs_input": 0,
    "done": 1,
    "waiting": 2,
    "watching": 3,
    "monitor": 4,
    "todo": 5,
    "none": 6,
}


def status_dot_icon_path(status):
    icon_path = APP_DIR / "assets" / f"status_dot_{status}.svg"
    return str(icon_path) if icon_path.exists() else None


def status_menu_item(label, status, callback):
    icon_path = status_dot_icon_path(status)
    if icon_path:
        try:
            return rumps.MenuItem(
                label,
                callback=callback,
                icon=icon_path,
                dimensions=STATUS_DOT_ICON_SIZE,
                template=False,
            )
        except Exception:
            pass
    return rumps.MenuItem(f"{STATUS_DOT} {label}", callback=callback)


def task_menu_label(project, task, with_project=True):
    """`[Project] Title 1/3 (4m)` — the row's one line.

    A batch parent carries the counted progress the board prints inside its pill; a manual wait
    carries how long it has been waiting. Children inside a batch drop the project prefix: the
    parent row above them already said which project this is.
    """
    parts = []
    if with_project:
        parts.append(f"[{(project or {}).get('name') or 'Untitled'}] ")
    parts.append(task_title(task))
    count = batch_display(task)[1] if is_batch_task(task) else ""
    if count:
        parts.append(f" {count}")
    if isinstance(task, dict) and task.get("status") == "waiting":
        parts.append(f" ({waiting_minutes(task.get('waiting_since') or '')}m)")
    return "".join(parts)


def project_tray_items(project):
    """One row per open top-level task: `(project, task, status, children)`.

    A batch parent brings its children along instead of letting them stand as siblings, and leaves
    the menu on the same rule a task does — nothing left open under it. That rule asks the CHILDREN,
    not the parent's own status, so a batch someone marked Done while agents are still running under
    it stays reachable: its children are only reachable through it.
    """
    tasks = visible_project_tasks(project)
    rows = []
    for task in tasks:
        if is_batch_task(task):
            children = batch_child_tasks(project, task)
            if not any(child.get("status") != "done" for child in children):
                continue
            rows.append((project, task, task_tray_status(task), children))
            continue
        if task.get("status") == "done":
            continue
        rows.append((project, task, task_tray_status(task), []))
    if rows:
        return rows
    latest = sorted(tasks, key=parse_created_ms, reverse=True)
    task = latest[0] if latest else None
    return [(project, task, task_tray_status(task), batch_child_tasks(project, task) if task else [])]


def menu_child_rows(children):
    """The children a batch row discloses, with the status filter the top-level rows get."""
    rows = ((child, task_tray_status(child)) for child in children)
    return [row for row in rows if row[1] in STATUS_COLORS]


def menu_rows(state):
    """Every row the Tasks menu shows, in display order."""
    rows = []
    for project in sorted(menu_bar_projects(state), key=lambda p: p.get("order", 0)):
        rows.extend(project_tray_items(project))
    rows = [row for row in rows if row[1] is not None and row[2] in STATUS_COLORS]
    rows.sort(key=lambda row: STATUS_RANK.get(row[2], 99))
    return rows


def waiting_badge_count(rows):
    """The number beside the menu bar hourglass: everything waiting on a person, batch children
    included — they are one hover away, not gone."""
    return sum(
        1
        for _, task, _, children in rows
        for candidate in (task, *children)
        if isinstance(candidate, dict) and candidate.get("status") == "waiting"
    )


class MenuBarApp(rumps.App):
    def __init__(self):
        super().__init__("⏳", quit_button=None)
        self.state = None
        self.backend_ok = False
        self._lock = threading.Lock()
        self._rebuild_menu()
        self._start_polling()

    def _start_polling(self):
        def loop():
            while True:
                self._refresh()
                time.sleep(POLL_INTERVAL_SEC)

        t = threading.Thread(target=loop, daemon=True)
        t.start()

    def _refresh(self):
        cfg = read_config()
        if not cfg:
            with self._lock:
                self.state = None
                self.backend_ok = False
            rumps.Timer(lambda _: self._rebuild_menu(), 0.01).start()
            return
        try:
            data = fetch_state(cfg.get("host", "127.0.0.1"), cfg.get("port", 47823))
            with self._lock:
                self.state = data
                self.backend_ok = True
                self._cfg = cfg
        except (urlerror.URLError, TimeoutError, json.JSONDecodeError, OSError):
            with self._lock:
                self.state = None
                self.backend_ok = False
        rumps.Timer(lambda _: self._rebuild_menu(), 0.01).start()

    def _rebuild_menu(self):
        with self._lock:
            state = self.state
            backend_ok = self.backend_ok
            cfg = getattr(self, "_cfg", None) or read_config() or {}

        port = cfg.get("port", 47823)
        host = cfg.get("host", "127.0.0.1")
        self.menu.clear()

        if not backend_ok:
            self.title = "⏳"
            item = rumps.MenuItem("Backend not running — click to start", callback=self._on_start_backend)
            self.menu.add(item)
            self.menu.add(rumps.separator)
            self.menu.add(rumps.MenuItem("Quit", callback=rumps.quit_application))
            return

        rows = menu_rows(state)

        open_item = rumps.MenuItem("Open Orchestra", callback=lambda _: webbrowser.open(f"http://{host}:{port}"))
        self.menu.add(open_item)

        waiting_count = waiting_badge_count(rows)
        self.title = f"⏳ {waiting_count}" if waiting_count else "⏳"

        if rows:
            tasks_menu = rumps.MenuItem("Tasks")
            for project, task, status, children in rows:
                tasks_menu.add(self._build_task_item(host, port, project, task, status, children))
            self.menu.add(tasks_menu)
        else:
            disabled = rumps.MenuItem("No active tasks")
            disabled.set_callback(None)
            self.menu.add(disabled)

        self.menu.add(rumps.separator)
        self.menu.add(rumps.MenuItem("Quit", callback=rumps.quit_application))

    def _build_task_item(self, host, port, project, task, status, children, with_project=True):
        """One menu row. A batch becomes a SUBMENU holding its children — the macOS idiom for "these
        belong to that", and the closest thing a flat NSMenu has to the tray's disclosure.

        A menu item that owns a submenu opens it instead of firing an action, so a batch parent that
        really does carry its own focus commands keeps them as the first entry inside; every other
        row stays directly clickable.
        """
        label = task_menu_label(project, task, with_project=with_project)
        child_rows = menu_child_rows(children)
        project_id = (project or {}).get("id")
        task_id = task.get("id")
        has_task_focus = bool(task_id and has_task_focus_commands(task))

        def focus(_, p=project_id, t=task_id, h=has_task_focus):
            self._on_focus_menu_task(host, port, p, t, h)

        item = status_menu_item(label, status, None if child_rows else focus)
        if child_rows and has_task_focus:
            item.add(rumps.MenuItem("Focus this batch", callback=focus))
            item.add(rumps.separator)
        for child, child_status in child_rows:
            item.add(
                self._build_task_item(host, port, project, child, child_status, [], with_project=False)
            )
        return item

    def _on_start_backend(self, _):
        if not START_SCRIPT.exists():
            rumps.alert("start.sh not found", str(START_SCRIPT))
            return
        try:
            subprocess.Popen(
                ["/bin/bash", str(START_SCRIPT)],
                cwd=str(APP_DIR),
                start_new_session=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            rumps.notification("Orchestra", "Starting backend…", "")
        except OSError as e:
            rumps.alert("Failed to start backend", str(e))

    def _on_focus_menu_task(self, host, port, project_id, task_id, has_task_focus):
        try:
            if has_task_focus:
                pid = urlparse.quote(str(project_id), safe="")
                tid = urlparse.quote(str(task_id), safe="")
                result = post_json(host, port, f"/api/projects/{pid}/tasks/{tid}/focus")
            else:
                pid = urlparse.quote(str(project_id), safe="")
                result = post_json(host, port, f"/api/projects/{pid}/focus")
            if not result.get("ok"):
                rumps.notification("Orchestra", "Focus failed", result.get("error") or "Unknown error")
        except (urlerror.URLError, TimeoutError, json.JSONDecodeError, OSError) as e:
            rumps.notification("Orchestra", "Focus request failed", str(e))


if __name__ == "__main__":
    MenuBarApp().run()
