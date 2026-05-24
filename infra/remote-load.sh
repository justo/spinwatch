#!/bin/bash
# Run with sudo on the NAS — called automatically by deploy.sh.
# Loads new images into Docker and redeploys the spinwatch app via midclt.
#
# Pass --skip-redeploy to only load images (e.g. on first install before the
# app exists in TrueNAS, or when using the debug compose workflow manually).
set -euo pipefail

SKIP_REDEPLOY=false
for arg in "$@"; do
  case "$arg" in
    --skip-redeploy) SKIP_REDEPLOY=true ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> Loading images..."
gunzip -c "${SCRIPT_DIR}/spinwatch-images.tar.gz" | docker load

echo "==> Pruning dangling images..."
docker image prune -f

if $SKIP_REDEPLOY; then
  echo "==> Done. Images loaded (skipped redeploy)."
  echo "    Start the app manually in the TrueNAS App UI."
  exit 0
fi

echo "==> Redeploying spinwatch app..."
midclt call --job app.redeploy spinwatch

echo "==> Done."
