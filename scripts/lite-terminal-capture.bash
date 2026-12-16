# Orchestra Lite (Linux): record each new GNOME Terminal shell with util-linux `script`, so a process
# linked in Orchestra's picker shows its terminal output in the live feed. Source it from ~/.bashrc:
#   [ -f /path/to/orchestra/scripts/lite-terminal-capture.bash ] && . /path/to/orchestra/scripts/lite-terminal-capture.bash
# Only terminals opened afterwards are recorded. Orchestra empties a log nobody watches after 15 idle
# minutes and deletes it when the terminal closes; a watched terminal's log stays until its task is deleted.
if [ -z "$ORCHESTRA_TERMINAL_LOG" ] && [ -n "$VTE_VERSION" ] && [[ $- == *i* ]] && command -v script >/dev/null; then
  __orchestra_dir="${ORCHESTRA_TERMINAL_LOG_DIR:-$HOME/.orchestra/lite/terminal-logs}"
  if mkdir -p -m 700 "$__orchestra_dir"; then
    export ORCHESTRA_TERMINAL_LOG="$__orchestra_dir/$$-$(date +%s).log"
    # `script` exits 0 when the recorded shell exits; if `script` itself fails, stay in this plain shell.
    script -qfa "$ORCHESTRA_TERMINAL_LOG" && exit
    unset ORCHESTRA_TERMINAL_LOG
  fi
  unset __orchestra_dir
fi
