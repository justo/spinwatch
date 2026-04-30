#!/bin/bash
# Usage: ./deploy.sh [truenas-host]
# Builds images locally, ships them to TrueNAS, and loads them into Docker.
# Container management is via TrueNAS App UI — no docker compose up.
set -euo pipefail

HOST="${1:-freenas}"
REMOTE_DIR="/mnt/orpheus/spinwatch"

echo "==> Building images..."
docker compose build

echo "==> Saving images to spinwatch-images.tar.gz..."
docker save spinwatch-daemon:latest spinwatch-web:latest | gzip > spinwatch-images.tar.gz

echo "==> Uploading to ${HOST}:${REMOTE_DIR}..."
ssh "${HOST}" "mkdir -p ${REMOTE_DIR}"
scp spinwatch-images.tar.gz docker-compose.yml remote-load.sh "${HOST}:${REMOTE_DIR}/"
ssh "${HOST}" "chmod +x ${REMOTE_DIR}/remote-load.sh"

rm spinwatch-images.tar.gz

echo ""
echo "==> Done. To finish:"
echo "    1. ssh ${HOST} and run: sudo ${REMOTE_DIR}/remote-load.sh"
echo "    2. In TrueNAS App UI, restart the spinwatch app (or create it on first deploy)."
