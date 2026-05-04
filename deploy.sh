#!/bin/bash
# Usage: ./deploy.sh [--debug] [truenas-host]
#
#   --debug   also build and ship Delve debug images (spinwatch-*:debug tags)
#             Adds ~3 debug ports to docker-compose.debug.yml on the NAS.
#
# Builds images locally, ships them to TrueNAS, and loads them into Docker.
# Container management is via TrueNAS App UI — no docker compose up.
set -euo pipefail

DEBUG=false
POSITIONAL=()
for arg in "$@"; do
  case "$arg" in
    --debug) DEBUG=true ;;
    *)       POSITIONAL+=("$arg") ;;
  esac
done
HOST="${POSITIONAL[0]:-freenas}"
REMOTE_DIR="/mnt/orpheus/spinwatch"

echo "==> Building production images..."
docker compose -f docker-compose.yml -f docker-compose.build.yml build

IMAGES=(
  spinwatch-daemon:latest
  spinwatch-web:latest
  spinwatch-fatrace-sidecar:latest
  spinwatch-smartctl-sidecar:latest
)

REMOTE_FILES=(
  spinwatch-images.tar.gz
  docker-compose.yml
  remote-load.sh
)

if $DEBUG; then
  echo "==> Building debug images..."
  docker compose -f docker-compose.yml -f docker-compose.build.yml -f docker-compose.debug.yml build \
    daemon smartctl-sidecar fatrace-sidecar

  IMAGES+=(
    spinwatch-daemon:debug
    spinwatch-smartctl-sidecar:debug
    spinwatch-fatrace-sidecar:debug
  )
  REMOTE_FILES+=(docker-compose.debug.yml)
fi

echo "==> Saving images to spinwatch-images.tar.gz..."
docker save "${IMAGES[@]}" | gzip > spinwatch-images.tar.gz

echo "==> Uploading to ${HOST}:${REMOTE_DIR}..."
ssh "${HOST}" "mkdir -p ${REMOTE_DIR}"
scp "${REMOTE_FILES[@]}" "${HOST}:${REMOTE_DIR}/"
ssh "${HOST}" "chmod +x ${REMOTE_DIR}/remote-load.sh"

rm spinwatch-images.tar.gz

echo ""
echo "==> Done. To finish:"
echo "    1. ssh ${HOST} and run: sudo ${REMOTE_DIR}/remote-load.sh"
if $DEBUG; then
  echo "    2. To run with debugger attached:"
  echo "       docker compose -f ${REMOTE_DIR}/docker-compose.yml \\"
  echo "                      -f ${REMOTE_DIR}/docker-compose.debug.yml up"
  echo "       Then connect GoLand to ${HOST}:2345 (daemon), :2346 (smartctl), :2347 (fatrace)"
else
  echo "    2. In TrueNAS App UI, restart the spinwatch app (or create it on first deploy)."
fi
