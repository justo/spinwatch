#!/usr/bin/env bash
# Smoke test for the fatrace-sidecar.  Run as root.
# Usage: ./validate-fatrace.sh [watch_path]   (default: /mnt/tank)

set -euo pipefail

WATCH="${1:-/mnt/tank}"

# Find the socket without needing the project source or git.
VOL=$(docker volume ls --format '{{.Name}}' | grep 'spinwatch-sockets$' | head -1)
[[ -n "$VOL" ]] || { echo "error: spinwatch-sockets volume not found (stack running?)"; exit 1; }
DOCKER_ROOT=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)
SOCK="$DOCKER_ROOT/volumes/$VOL/_data/fatrace.sock"
[[ -S "$SOCK" ]] || { echo "error: socket not found at $SOCK"; exit 1; }

HOST_F="$WATCH/.swval-host-$$"
CTR_F="$WATCH/.swval-ctr-$$"
trap "rm -f $HOST_F $CTR_F" EXIT

# Query /query on the Unix socket directly — no helper container needed.
q() {
  curl -sf --unix-socket "$SOCK" -X POST http://x/query \
    -H 'Content-Type: application/json' -d "$1"
}

echo "watch : $WATCH"
echo "socket: $SOCK"

# ── 1. Health ─────────────────────────────────────────────────────────────────
echo
echo "── 1/3  health"
curl -sf http://localhost:7072/health | python3 -m json.tool

# ── 2. Host write ─────────────────────────────────────────────────────────────
echo
echo "── 2/3  host write  (want: process != 'unknown', container_id = '')"
echo test > "$HOST_F"
sleep 0.3
q "{\"woken_at\":$(date +%s),\"window_seconds\":5,\"paths\":[\"$WATCH\"]}" \
  | python3 -c "
import json, sys
evts = json.load(sys.stdin)
match = [e for e in evts if e.get('path','').endswith('$HOST_F'.split('/')[-1])]
for e in match:
    print('  path=%s' % e['path'])
    print('  process=%r  pid=%d  container_id=%r' % (e['process'], e['pid'], e.get('container_id','')))
if not match:
    print('  (no matching event)')
"

# ── 3. Container write ────────────────────────────────────────────────────────
echo
echo "── 3/3  container write  (want: non-empty container_id)"
docker run --rm -v "$WATCH:$WATCH" alpine sh -c "echo test > $CTR_F"
sleep 0.3
q "{\"woken_at\":$(date +%s),\"window_seconds\":5,\"paths\":[\"$WATCH\"]}" \
  | python3 -c "
import json, sys
evts = json.load(sys.stdin)
match = [e for e in evts if e.get('path','').endswith('$CTR_F'.split('/')[-1])]
for e in match:
    print('  path=%s' % e['path'])
    print('  process=%r  pid=%d  container_id=%r' % (e['process'], e['pid'], e.get('container_id','')))
if not match:
    print('  (no matching event)')
"
