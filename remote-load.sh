#!/bin/bash
# Run with sudo after deploy.sh has uploaded files.
# Loads images into Docker's local store. Container management is via TrueNAS App UI.
set -euo pipefail

REMOTE_DIR="/mnt/orpheus/spinwatch"

echo "==> Loading images..."
gunzip -c "${REMOTE_DIR}/spinwatch-images.tar.gz" | docker load

echo "==> Done. Images are loaded."
echo "    Go to TrueNAS App UI and restart the spinwatch app to pick up new images."
