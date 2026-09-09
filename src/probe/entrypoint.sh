#!/usr/bin/env bash
# Probe entrypoint. Normally this just execs the probe; with CAPTURE_AUTOSTART=1
# it first brings up the replacement capture (tools/replace-capture/capture.sh).
#
# TEMPORARY — this exists to record one drive replacement. The capture belongs
# on the host conceptually; it runs here because this container is the one with
# nsenter and pid:host, and because starting it from the entrypoint is what
# makes a cold swap's reboot resume the run with nobody typing anything.
#
# The capture must never be able to stop the probe from starting, so every
# failure here is logged and swallowed.

set -u

start_capture() {
  local dir="${CAPTURE_DIR:-/capture}"
  mkdir -p "$dir" 2>/dev/null || true

  # resume first: after a reboot there is a run to continue, and continuing it
  # keeps one replacement as one run. On a first boot resume fails and start
  # takes over. Never both.
  if capture.sh resume --dir "$dir" 2>&1; then
    echo "capture: resumed an interrupted run in $dir"
    return 0
  fi

  if capture.sh start --dir "$dir" --pool "${CAPTURE_POOL:-}" --note "${CAPTURE_NOTE:-auto-started by the probe}" 2>&1; then
    echo "capture: started in $dir"
    # A baseline while the pool is still in its pre-swap state, so there is
    # something even if no snapshot is ever taken by hand. --light because this
    # runs on every container start and a full SMART read would spin every drive
    # up on each redeploy — the exact thing this app exists to notice.
    capture.sh snapshot boot --dir "$dir" --light --note "automatic, at probe start" 2>&1 || true
    return 0
  fi

  echo "capture: could not start (continuing without it)" >&2
}

if [ "${CAPTURE_AUTOSTART:-0}" = "1" ]; then
  start_capture || true
fi

exec /usr/local/bin/probe "$@"
