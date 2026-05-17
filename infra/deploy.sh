#!/bin/bash
# Usage: ./deploy.sh [--prod] [--debug] [truenas-host]
#
#   --prod    build production images (minified frontend); default is dev (unminified + source maps)
#   --debug   also build and ship a Delve debug image (spinwatch-probe:debug tag)
#             Adds a debug port to docker-compose.debug.yml on the NAS.
#
# Builds images locally, ships them to TrueNAS, and loads them into Docker.
# Container management is via TrueNAS App UI — no docker compose up.
set -euo pipefail

PROD=false
DEBUG=false
POSITIONAL=()
for arg in "$@"; do
  case "$arg" in
    --prod)  PROD=true ;;
    --debug) DEBUG=true ;;
    *)       POSITIONAL+=("$arg") ;;
  esac
done
HOST="${POSITIONAL[0]:-freenas}"
REMOTE_DIR="/mnt/orpheus/spinwatch"

if $PROD; then
  echo "==> Building production images..."
  docker compose -f infra/docker-compose.yml -f infra/docker-compose.build.yml build
else
  echo "==> Building dev images (unminified frontend, source maps)..."
  docker compose -f infra/docker-compose.yml \
    -f infra/docker-compose.build.yml \
    -f infra/docker-compose.build.dev.yml build
fi

IMAGES=(
  spinwatch-web:latest
  spinwatch-probe:latest
)

REMOTE_FILES=(
  spinwatch-images.tar.gz
  infra/docker-compose.yml
  infra/docker-compose.probe.yml
  infra/remote-load.sh
)

if $DEBUG; then
  echo "==> Building debug image..."
  docker compose -f infra/docker-compose.yml -f infra/docker-compose.build.yml -f infra/docker-compose.debug.yml build probe

  IMAGES+=(spinwatch-probe:debug)
  REMOTE_FILES+=(infra/docker-compose.debug.yml)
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
  echo "       Then connect GoLand to ${HOST}:2346 (probe)"
else
  echo "    2. In TrueNAS App UI, restart the spinwatch app (or create it on first deploy)."
fi
