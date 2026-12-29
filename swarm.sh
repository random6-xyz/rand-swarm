#!/usr/bin/env bash
# Single management entry point for rand-swarm.
#
#   ./swarm.sh start | stop | restart | status | logs [lines] | agents | monitor | web | run
#
# `run` stays in the foreground and writes no pid file: that is what systemd starts, so systemd
# owns the process, its restart policy, and the stop signal.
#
# The process is the only writer of data/state.sqlite, so `start` refuses to run a second
# copy: a stray second process would fight the first over the database. `stop` waits for the
# Harness to close so no half-finished commit is left behind.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PID_FILE="$HERE/data/swarm.pid"
LOG_FILE="$HERE/data/swarm.log"
NODE_BIN="${NODE_BIN:-node}"
ENTRY="$HERE/src/main.ts"

mkdir -p "$HERE/data"

running() {
  [[ -f "$PID_FILE" ]] || return 1
  local pid
  pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  [[ -n "$pid" ]] || return 1
  kill -0 "$pid" 2>/dev/null
}

run() {
  if [[ ! -f "$HERE/config.yaml" ]]; then
    echo "rand-swarm: no config.yaml; copy config.example.yaml to config.yaml first" >&2
    return 1
  fi
  exec "$NODE_BIN" "$ENTRY"
}

# Keep data/swarm.log bounded. `start` appends to it forever, so rotate it before a start when it
# has grown past SWARM_LOG_MAX_BYTES (8 MiB by default), keeping five old files. The systemd path
# (`run`) writes to the journal instead and is rotated by journald.
rotate_log() {
  [[ -f "$LOG_FILE" ]] || return 0
  local size max i
  size="$(wc -c <"$LOG_FILE" 2>/dev/null || echo 0)"
  max="${SWARM_LOG_MAX_BYTES:-8388608}"
  [[ "$size" -ge "$max" ]] || return 0
  for i in 4 3 2 1; do
    [[ -f "$LOG_FILE.$i" ]] && mv -f "$LOG_FILE.$i" "$LOG_FILE.$((i + 1))"
  done
  mv -f "$LOG_FILE" "$LOG_FILE.1"
}

start() {
  if running; then
    echo "rand-swarm is already running (pid $(cat "$PID_FILE"))"
    return 0
  fi
  rm -f "$PID_FILE"
  if [[ ! -f "$HERE/config.yaml" ]]; then
    echo "rand-swarm: no config.yaml; copy config.example.yaml to config.yaml first" >&2
    return 1
  fi
  rotate_log
  echo "starting rand-swarm"
  nohup "$NODE_BIN" "$ENTRY" >>"$LOG_FILE" 2>&1 &
  echo $! >"$PID_FILE"
  sleep 2
  if running; then
    echo "rand-swarm started (pid $(cat "$PID_FILE"), log $LOG_FILE)"
  else
    echo "rand-swarm exited during startup; see $LOG_FILE" >&2
    tail -n 20 "$LOG_FILE" >&2 || true
    rm -f "$PID_FILE"
    return 1
  fi
}

stop() {
  if ! running; then
    echo "rand-swarm is not running"
    rm -f "$PID_FILE"
    return 0
  fi
  local pid
  pid="$(cat "$PID_FILE")"
  echo "stopping rand-swarm (pid $pid)"
  kill -TERM "$pid" 2>/dev/null || true
  for _ in $(seq 1 60); do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "rand-swarm stopped"
      rm -f "$PID_FILE"
      return 0
    fi
    sleep 1
  done
  echo "rand-swarm did not stop within 60s; sending SIGKILL" >&2
  kill -KILL "$pid" 2>/dev/null || true
  rm -f "$PID_FILE"
}

status() {
  if running; then
    local pid
    pid="$(cat "$PID_FILE")"
    echo "rand-swarm is running (pid $pid)"
    if command -v ps >/dev/null 2>&1; then
      ps -o pid=,etime=,rss=,args= -p "$pid" | sed 's/^/  /'
    fi
    return 0
  fi
  echo "rand-swarm is not running"
  return 1
}

logs() {
  tail -n "${1:-80}" "$LOG_FILE"
}

# The current agents: the supervisor, each project, and every active subagent, with what each
# one is doing. Reads the database without starting a Harness, so it works while the swarm runs.
agents() {
  if [[ ! -f "$HERE/config.yaml" ]]; then
    echo "rand-swarm: no config.yaml; copy config.example.yaml to config.yaml first" >&2
    return 1
  fi
  "$NODE_BIN" "$HERE/src/list-agents.ts" "$HERE/config.yaml"
}

# A live, one-second view of the agents that fits half a laptop screen. Stays in the foreground
# and writes no pid file; `q` quits, `p` pauses, `r` refreshes now. Without a TTY it prints one
# frame and exits.
monitor() {
  if [[ ! -f "$HERE/config.yaml" ]]; then
    echo "rand-swarm: no config.yaml; copy config.example.yaml to config.yaml first" >&2
    return 1
  fi
  "$NODE_BIN" "$HERE/src/monitor.ts" "$HERE/config.yaml"
}

# The monitor frame over HTTP for a browser on another device (read-only, no authentication).
# Stays in the foreground; binds the address in SWARM_MONITOR_HOST (a Tailscale address, never
# 0.0.0.0) and the port in SWARM_MONITOR_PORT (8787).
web() {
  if [[ ! -f "$HERE/config.yaml" ]]; then
    echo "rand-swarm: no config.yaml; copy config.example.yaml to config.yaml first" >&2
    return 1
  fi
  "$NODE_BIN" "$HERE/src/monitor-web.ts" "$HERE/config.yaml"
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  run) run ;;
  status) status ;;
  logs) logs "${2:-80}" ;;
  agents) agents ;;
  monitor) monitor ;;
  web) web ;;
  *)
    echo "usage: $0 {start|stop|restart|status|logs [lines]|agents|monitor|web|run}" >&2
    exit 2
    ;;
esac
