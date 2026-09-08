#!/usr/bin/env bash
# capture.sh — Record a ZFS disk replacement as it happens.
#
# A drive replacement is a one-shot event: the pool goes DEGRADED, the disk is
# pulled, a new one is inserted, and ZFS resilvers onto it. Most of what that
# produces is never written down. This captures it in two forms:
#
#   • A continuous follower on `zpool events -f -v` — the kernel zevent stream,
#     running for the whole window. This is the ground truth for #227, and it
#     is what measures whether a follower can keep up with the kernel's bounded
#     ring (zfs_zevent_len_max, default 512) under the heaviest event load a
#     pool ever sees.
#   • Point-in-time snapshots at each stage you mark, so `zpool status`, SMART,
#     `disk.query` and the middleware job list can be diffed across the swap.
#
# SpinWatch reads the output directory and renders it at /capture, so point
# --dir at a path the core container can see. With the stock compose that is
# the /data volume, which is why the default is /data/capture.
#
# Requirements: root on the TrueNAS host. Needs bash, zpool, awk. Uses smartctl
# and midclt when present, and records their absence rather than failing.
#
# The output contains real pool names, serials and hostnames. It is gitignored
# and must never be committed — see the README.
#
# Usage:
#   bash capture.sh start [--dir DIR] [--pool POOL] [--note TEXT]
#   bash capture.sh resume [--dir DIR]        # after a reboot (cold swap)
#   bash capture.sh snapshot <stage-name> [--note TEXT]
#   bash capture.sh status
#   bash capture.sh stop

set -euo pipefail

TOOL_VERSION=1
DEFAULT_DIR=/data/capture
HEARTBEAT_SECONDS=10

# ── helpers ───────────────────────────────────────────────────────────────────

die() { echo "Error: $*" >&2; exit 1; }
now() { date +%s; }

usage() {
  sed -n '2,31p' "$0" | sed 's/^# \{0,1\}//'
  exit 1
}

# JSON string escaping for the handful of values we interpolate. Values come
# from pool names, notes and command output, any of which may contain quotes.
json_escape() {
  printf '%s' "${1-}" | awk '
    BEGIN { RS="\n"; ORS=""; first=1 }
    { if (!first) printf "\\n"; first=0
      gsub(/\\/, "\\\\"); gsub(/"/, "\\\""); gsub(/\t/, "\\t"); gsub(/\r/, "")
      printf "%s", $0 }'
}

# Events in `zpool events -v` start at column 0; their detail lines are
# indented, and the listing prints one TIME/CLASS header. Counting the
# unindented non-header lines therefore counts events. The server applies the
# same rule (src/core/server/src/capture/zevents.ts) — keep the two in step.
count_zevents() {
  [[ -f "$1" ]] || { echo 0; return; }
  awk '/^[^ \t]/ { if ($0 !~ /^TIME/) n++ } END { print n+0 }' "$1"
}

# How full the kernel's event ring is. If used reaches limit, the follower fell
# behind and events were dropped — the one failure mode #227 has to rule out.
ring_limit() {
  cat /sys/module/zfs/parameters/zfs_zevent_len_max 2>/dev/null || echo 0
}
ring_used() {
  zpool events 2>/dev/null | awk '/^[^ \t]/ { if ($0 !~ /^TIME/) n++ } END { print n+0 }'
}

file_bytes() { [[ -f "$1" ]] && wc -c < "$1" | tr -d ' ' || echo 0; }

# Whether the recorded follower PID is really our follower. `kill -0` alone is
# not enough on two counts: a zombie answers it, and PIDs are reused — across a
# reboot the number in follower.pid may well belong to something unrelated, and
# trusting it would refuse a resume that is exactly what the operator needs.
follower_running() {
  local pid=${1:-0}
  [[ "$pid" -gt 0 ]] || return 1
  local cmdline
  cmdline=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null) || return 1
  [[ "$cmdline" == *zpool*events* ]]
}

# The run directory currently marked active, or empty.
current_run() {
  local dir=$1
  [[ -f "$dir/current" ]] || return 0
  local run; run=$(cat "$dir/current" 2>/dev/null || true)
  [[ -n "$run" && -d "$dir/$run" ]] && printf '%s' "$dir/$run"
}

# Run a command into a file, recording failures in the stage manifest rather
# than aborting: a missing midclt must not cost us the zpool status beside it.
capture_cmd() {
  local out=$1 label=$2; shift 2
  if ! command -v "$1" >/dev/null 2>&1; then
    STAGE_ERRORS+=("$label: $1 not found")
    return 0
  fi
  if "$@" >"$out" 2>"$out.err"; then
    rm -f "$out.err"
    STAGE_FILES+=("$(basename "$out")")
  else
    STAGE_ERRORS+=("$label: $(head -c 200 "$out.err" 2>/dev/null | tr '\n' ' ')")
    rm -f "$out"
  fi
}

# ── status.json ───────────────────────────────────────────────────────────────
# Rewritten on every heartbeat. This file is the app's whole view of liveness,
# so it is written atomically — a half-written status must never read as a
# stopped capture.

write_status() {
  local run_dir=$1 stopped_at=${2:-}
  local pid zlog alive limit used
  pid=$(cat "$run_dir/follower.pid" 2>/dev/null || echo 0)
  zlog="$run_dir/zevents.log"
  alive=false
  follower_running "$pid" && alive=true
  limit=$(ring_limit); used=$(ring_used)

  cat > "$run_dir/status.json.tmp" <<EOF
{
  "tool_version": $TOOL_VERSION,
  "updated_at": $(now),
  "follower_pid": ${pid:-0},
  "follower_alive": $alive,
  "zevent_bytes": $(file_bytes "$zlog"),
  "zevent_count": $(count_zevents "$zlog"),
  "ring_limit": ${limit:-0},
  "ring_used": ${used:-0},
  "stopped_at": ${stopped_at:-null}
}
EOF
  mv -f "$run_dir/status.json.tmp" "$run_dir/status.json"
}

# ── subcommands ───────────────────────────────────────────────────────────────

cmd_start() {
  local dir=$DEFAULT_DIR pool="" note=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dir)  dir=$2;  shift 2 ;;
      --pool) pool=$2; shift 2 ;;
      --note) note=$2; shift 2 ;;
      *) die "unknown argument: $1" ;;
    esac
  done

  [[ $EUID -eq 0 ]] || die "must run as root (zpool events needs privileged access)"
  command -v zpool >/dev/null 2>&1 || die "zpool not found"

  local existing; existing=$(current_run "$dir" || true)
  if [[ -n "$existing" ]]; then
    local pid; pid=$(cat "$existing/follower.pid" 2>/dev/null || echo 0)
    if follower_running "$pid"; then
      die "a capture is already running in $existing — stop it first"
    fi
    die "$existing was interrupted (its follower is gone, e.g. a reboot).
  Continue it:  bash $0 resume --dir $dir
  Or close it:  bash $0 stop $dir"
  fi

  local run_id="run-$(date +%Y%m%d-%H%M%S)"
  local run_dir="$dir/$run_id"
  mkdir -p "$run_dir/stages"

  cat > "$run_dir/run.json" <<EOF
{
  "tool_version": $TOOL_VERSION,
  "run_id": "$(json_escape "$run_id")",
  "started_at": $(now),
  "host": "$(json_escape "$(hostname 2>/dev/null || echo unknown)")",
  "pool": "$(json_escape "$pool")",
  "note": "$(json_escape "$note")"
}
EOF

  # -f follows the stream; the ring keeps filling behind us, which is exactly
  # the pressure we are here to measure.
  nohup zpool events -f -v >> "$run_dir/zevents.log" 2>> "$run_dir/follower.err" &
  echo $! > "$run_dir/follower.pid"

  echo "$run_id" > "$dir/current"
  write_status "$run_dir"

  nohup "$0" __heartbeat "$run_dir" >/dev/null 2>&1 &

  echo "Capture started: $run_dir"
  echo "Follower PID:    $(cat "$run_dir/follower.pid")"
  echo
  echo "Take a snapshot at each stage, e.g.:"
  echo "  bash $0 snapshot pre-pull"
  echo "  bash $0 snapshot post-insert"
  echo "  bash $0 stop"
}

# Rewrites status.json on a fixed interval so the app can tell a live capture
# from one whose host rebooted. Exits when stop() removes the marker.
cmd_heartbeat() {
  local run_dir=$1
  while [[ -d "$run_dir" && ! -f "$run_dir/stopped" ]]; do
    write_status "$run_dir"
    sleep "$HEARTBEAT_SECONDS"
  done
}

cmd_snapshot() {
  local dir=$DEFAULT_DIR name="" note=""
  [[ $# -gt 0 && "$1" != --* ]] && { name=$1; shift; }
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dir)  dir=$2;  shift 2 ;;
      --note) note=$2; shift 2 ;;
      *) die "unknown argument: $1" ;;
    esac
  done
  [[ -n "$name" ]] || die "snapshot needs a stage name, e.g. 'pre-pull'"

  local run_dir; run_dir=$(current_run "$dir" || true)
  [[ -n "$run_dir" ]] || die "no capture running in $dir — run 'start' first"

  local seq; seq=$(printf '%02d' $(( $(find "$run_dir/stages" -mindepth 1 -maxdepth 1 -type d | wc -l) + 1 )))
  local stage_dir="$run_dir/stages/$seq-$name"
  mkdir -p "$stage_dir"

  STAGE_FILES=(); STAGE_ERRORS=()

  capture_cmd "$stage_dir/zpool-status.txt"  "zpool status"  zpool status -LPv
  capture_cmd "$stage_dir/zpool-list.txt"    "zpool list"    zpool list -v
  capture_cmd "$stage_dir/zpool-events.txt"  "zpool events"  zpool events -v

  # disk.query with the pools extra — a plain call returns "pool": null for
  # every disk (research doc §2.3), which is the whole reason this is the
  # explicit form.
  capture_cmd "$stage_dir/disk-query.json" "disk.query" \
    midclt call disk.query '[]' '{"extra": {"pools": true}}'
  capture_cmd "$stage_dir/core-jobs.json"  "core.get_jobs" midclt call core.get_jobs

  # Whole-disk SMART for every device ZFS names in this pool's config. -x is a
  # full read and will spin an idle drive up; that is acceptable at a stage
  # boundary and never on a poll path.
  if command -v smartctl >/dev/null 2>&1; then
    local dev base
    while read -r dev; do
      [[ -n "$dev" ]] || continue
      base=$(echo "$dev" | sed -E 's#(/dev/nvme[0-9]+n[0-9]+)p?[0-9]*$#\1#; s#([0-9])p[0-9]+$#\1#; s#([a-z])[0-9]+$#\1#')
      capture_cmd "$stage_dir/smartctl$(echo "$base" | tr '/' '-').json" "smartctl $base" \
        smartctl -x --json "$base"
    done < <(awk '/^[[:space:]]*\/dev\// { print $1 }' "$stage_dir/zpool-status.txt" 2>/dev/null | sort -u)
  else
    STAGE_ERRORS+=("smartctl: not found")
  fi

  local files_json errors_json
  files_json=$(printf '"%s",' "${STAGE_FILES[@]+"${STAGE_FILES[@]}"}" | sed 's/,$//')
  errors_json=$(for e in "${STAGE_ERRORS[@]+"${STAGE_ERRORS[@]}"}"; do printf '"%s",' "$(json_escape "$e")"; done | sed 's/,$//')

  cat > "$stage_dir/stage.json" <<EOF
{
  "seq": $((10#$seq)),
  "name": "$(json_escape "$name")",
  "at": $(now),
  "note": "$(json_escape "$note")",
  "files": [${files_json}],
  "errors": [${errors_json}]
}
EOF

  write_status "$run_dir"
  echo "Snapshot $seq-$name → $stage_dir"
  [[ ${#STAGE_ERRORS[@]} -gt 0 ]] && printf '  skipped: %s\n' "${STAGE_ERRORS[@]}"
  return 0
}

# A cold swap means a reboot, which kills the follower and the heartbeat but
# leaves the run directory intact. resume reattaches to it so one replacement is
# one run, rather than a pair either side of a gap that nothing records.
cmd_resume() {
  local dir=$DEFAULT_DIR
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dir) dir=$2; shift 2 ;;
      *) die "unknown argument: $1" ;;
    esac
  done

  [[ $EUID -eq 0 ]] || die "must run as root (zpool events needs privileged access)"

  local run_dir; run_dir=$(current_run "$dir" || true)
  [[ -n "$run_dir" ]] || die "no run to resume in $dir — use 'start'"
  [[ -f "$run_dir/stopped" ]] && die "$run_dir was stopped cleanly; use 'start' for a new run"

  local pid; pid=$(cat "$run_dir/follower.pid" 2>/dev/null || echo 0)
  if follower_running "$pid"; then
    die "$run_dir is still running (follower PID $pid) — nothing to resume"
  fi

  # The kernel ring does not survive a reboot, so anything that happened while
  # we were down is gone. Recording the gap is the only honest option: a reader
  # must not mistake it for a quiet pool.
  local at; at=$(now)
  printf '%s\n' "$at" >> "$run_dir/resumes"

  nohup zpool events -f -v >> "$run_dir/zevents.log" 2>> "$run_dir/follower.err" &
  echo $! > "$run_dir/follower.pid"
  write_status "$run_dir"
  nohup "$0" __heartbeat "$run_dir" >/dev/null 2>&1 &

  echo "Resumed: $run_dir"
  echo "Follower PID: $(cat "$run_dir/follower.pid")"
  echo "Gap recorded — events between the last heartbeat and now were not captured."
}

cmd_status() {
  local dir=${1:-$DEFAULT_DIR}
  local run_dir; run_dir=$(current_run "$dir" || true)
  [[ -n "$run_dir" ]] || { echo "No capture running in $dir"; return 0; }
  write_status "$run_dir"
  echo "Run:    $run_dir"
  cat "$run_dir/status.json"
  echo "Stages: $(find "$run_dir/stages" -mindepth 1 -maxdepth 1 -type d | wc -l)"
}

cmd_stop() {
  local dir=${1:-$DEFAULT_DIR}
  local run_dir; run_dir=$(current_run "$dir" || true)
  [[ -n "$run_dir" ]] || die "no capture running in $dir"

  local pid; pid=$(cat "$run_dir/follower.pid" 2>/dev/null || echo 0)
  if [[ "$pid" -gt 0 ]]; then
    kill "$pid" 2>/dev/null || true
    # Wait for it to actually go. Writing status straight after the signal
    # records follower_alive:true on a capture we just stopped, which reads in
    # the app as a follower that outlived its run.
    for _ in $(seq 1 20); do
      follower_running "$pid" || break
      sleep 0.1
    done
    follower_running "$pid" && kill -9 "$pid" 2>/dev/null || true
  fi

  touch "$run_dir/stopped"
  write_status "$run_dir" "$(now)"
  rm -f "$dir/current"

  echo "Capture stopped: $run_dir"
  echo "Events captured: $(count_zevents "$run_dir/zevents.log")"
}

# ── dispatch ──────────────────────────────────────────────────────────────────

[[ $# -gt 0 ]] || usage
sub=$1; shift
case "$sub" in
  start)       cmd_start "$@" ;;
  resume)      cmd_resume "$@" ;;
  snapshot)    cmd_snapshot "$@" ;;
  status)      cmd_status "$@" ;;
  stop)        cmd_stop "$@" ;;
  __heartbeat) cmd_heartbeat "$@" ;;
  -h|--help)   usage ;;
  *) die "unknown subcommand: $sub" ;;
esac
