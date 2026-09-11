#!/bin/bash
# Usage: ./deploy.sh [--prod] [--debug] [--skip-redeploy] [truenas-host]
#
#   --prod           build production images (minified UI); default is dev
#   --debug          also build and ship a Delve debug image (spinwatch-probe:debug tag)
#   --skip-redeploy  load images only, skip the midclt redeploy step (use on first install)
#
# Builds images, ships them to TrueNAS, and runs remote-load.sh via SSH to
# load images and redeploy the app via midclt.
#
# NOTE: this is the local dev path — it ships images built on your machine. The
# TrueNAS app itself pulls published images from GHCR (docker-compose.yml, with
# pull_policy: always), so `app.redeploy` will pull `latest` over anything loaded
# here. To run the locally-built images on the NAS, use --skip-redeploy and start
# them with the docker-compose.local.yml overlay:
#
#   docker compose -f docker-compose.yml -f docker-compose.local.yml up -d
set -euo pipefail

PROD=false
DEBUG=false
SKIP_REDEPLOY=false
POSITIONAL=()
for arg in "$@"; do
  case "$arg" in
    --prod)          PROD=true ;;
    --debug)         DEBUG=true ;;
    --skip-redeploy) SKIP_REDEPLOY=true ;;
    *)               POSITIONAL+=("$arg") ;;
  esac
done
HOST="${POSITIONAL[0]:-${SPINWATCH_HOST:?'set SPINWATCH_HOST in .env.local'}}"
REMOTE_DIR="${SPINWATCH_REMOTE_DIR:?'set SPINWATCH_REMOTE_DIR in .env.local'}"

export SPINWATCH_VERSION="${SPINWATCH_VERSION:-0.0.1}"
export SPINWATCH_COMMIT="$(git rev-parse --short HEAD 2>/dev/null || echo dev)"

if $PROD; then
  echo "==> Building production images..."
  docker compose -f infra/docker-compose.yml -f infra/docker-compose.build.yml build
else
  echo "==> Building dev images (unminified UI, source maps)..."
  docker compose -f infra/docker-compose.yml \
    -f infra/docker-compose.build.yml \
    -f infra/docker-compose.build.dev.yml build
fi

IMAGES=(
  spinwatch-core:latest
  spinwatch-probe:latest
)

REMOTE_FILES=(
  spinwatch-images.tar.gz
  infra/docker-compose.yml
  infra/docker-compose.local.yml
  infra/docker-compose.probe.yml
  # Shipped always, started never: the file is inert until someone names it in a
  # `docker compose -f` run (#271). Having it on disk enables nothing.
  infra/docker-compose.devtools.yml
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

REMOTE_LOAD_ARGS=""
if $DEBUG || $SKIP_REDEPLOY; then
  REMOTE_LOAD_ARGS="--skip-redeploy"
fi

echo "==> Running remote-load.sh on ${HOST}..."
# shellcheck disable=SC2029
ssh -t "${HOST}" "sudo ${REMOTE_DIR}/remote-load.sh ${REMOTE_LOAD_ARGS}"

if $DEBUG; then
  echo ""
  echo "==> To run with debugger attached:"
  echo "    docker compose -f ${REMOTE_DIR}/docker-compose.yml \\"
  echo "                   -f ${REMOTE_DIR}/docker-compose.debug.yml up"
  echo "    Then connect GoLand to ${HOST}:2346 (probe)"
fi
