#!/usr/bin/env bash
set -e
ROOT="$(cd "$(dirname "$0")" && pwd -P)"
cd "$ROOT"

# Browser + menu-bar mode: starts Node backend (and optional menubar.py).
# For a native window instead, use: npm run desktop:dev (see README).

# Fail before starting background processes when the active Node.js runtime is unsupported.
node lib/node_engine_guard.js

# Until 2026-12 this script kept its board in ~/.orchestra/dev. When that folder holds a board and ORCHESTRA_DATA_DIR
# is not set, lib/data_dir.js names it (and says so), and this script keeps using it, for the server and the menu bar
# helper alike; it names a folder .env sets as well, which the helper does not read itself. When another Orchestra
# server is already running the board this start would open, lib/data_dir.js says where and fails, and this script
# stops here (set -e) before it starts anything. The port is the server's as always: PORT from the environment or .env,
# else 47823 or the next free one. Nothing is moved, copied or deleted.
previous_board="$(node lib/data_dir.js --start-script)"
if [[ -n "${previous_board}" ]]; then
  export ORCHESTRA_DATA_DIR="${previous_board}"
fi

# Start backend in the background. The absolute path is how the desktop app recognises this server
# and attaches to it instead of starting a second one (electron/main.cjs readBackendOwner).
node "$ROOT/server.js" &
BACKEND_PID=$!

# Give the backend a moment to write config.json
sleep 0.5

# Start menu bar helper (optional — skip if python3 or rumps missing)
MENUBAR_PID=""
if command -v python3 >/dev/null 2>&1; then
  if python3 -c "import rumps" 2>/dev/null; then
    ORCHESTRA_DATA_DIR="${ORCHESTRA_DATA_DIR:-}" python3 menubar.py &
    MENUBAR_PID=$!
  else
    echo "[start.sh] rumps not installed; skipping menu bar helper."
    echo "[start.sh]   Install with: pip3 install rumps"
  fi
else
  echo "[start.sh] python3 not found; skipping menu bar helper."
fi

cleanup() {
  [ -n "$MENUBAR_PID" ] && kill "$MENUBAR_PID" 2>/dev/null || true
  [ -n "$BACKEND_PID" ] && kill "$BACKEND_PID" 2>/dev/null || true
}
trap cleanup EXIT

wait "$BACKEND_PID"
