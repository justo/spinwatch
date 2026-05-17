#!/bin/bash
# Run with sudo after deploy.sh has uploaded files.
# Loads images into Docker's local store. Container management is via TrueNAS App UI.
set -euo pipefail

echo "==> Loading images..."
gunzip -c "spinwatch-images.tar.gz" | docker load

echo "==> Pruning dangling images..."
docker image prune -f

echo "==> Done. Images are loaded."
echo "    Go to TrueNAS App UI and restart the spinwatch app to pick up new images."
