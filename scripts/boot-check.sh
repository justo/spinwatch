#!/usr/bin/env bash
# Starts a built image and requires it to answer /health (#247). A `docker
# build` that succeeds says nothing about whether the image boots.
#
# The probe gets none of its privileges here, so this proves only that it
# starts and serves its socket in diagnostic mode — not that it can see a disk.

set -euo pipefail

kind="${1:?usage: boot-check.sh <core|probe> <image>}"
image="${2:?usage: boot-check.sh <core|probe> <image>}"
version="${3:-}"
commit="${4:-}"
timeout="${BOOT_CHECK_TIMEOUT:-60}"
name="spinwatch-bootcheck-$kind-$$"

sockdir=""
as_root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi; }
cleanup() {
	docker rm -f -v "$name" >/dev/null 2>&1 || true
	if [ -n "$sockdir" ]; then as_root rm -rf "$sockdir"; fi
}
trap cleanup EXIT

case "$kind" in
	core)
		export AUTH_USERNAME=bootcheck
		AUTH_PASSWORD=$(openssl rand -hex 24)
		API_TOKEN=$(openssl rand -hex 24)
		export AUTH_PASSWORD API_TOKEN
		docker run -d --name "$name" -v /data -e DB_PATH=/data/spinwatch.db \
			-e AUTH_USERNAME -e AUTH_PASSWORD -e API_TOKEN "$image" >/dev/null
		healthy() { docker exec "$name" bun server/src/healthcheck.ts; }
		;;
	probe)
		# Asked from the host as root: the image ships no client that speaks to
		# a Unix socket, and the socket is 0600 root.
		sockdir=$(mktemp -d)
		docker run -d --name "$name" -v "$sockdir:/run/spinwatch" "$image" >/dev/null
		healthy() { as_root curl -fsS --max-time 4 --unix-socket "$sockdir/probe.sock" http://probe/health; }
		;;
	*)
		echo "boot-check: unknown image kind '$kind'" >&2
		exit 2
		;;
esac

deadline=$((SECONDS + timeout))
while [ "$SECONDS" -lt "$deadline" ]; do
	if [ "$(docker inspect -f '{{.State.Running}}' "$name")" != "true" ]; then
		echo "boot-check: $kind exited before answering /health — container log follows" >&2
		docker logs "$name" >&2 || true
		exit 1
	fi
	if healthy >/dev/null 2>&1; then
		if [ "$kind" = core ] && [ -n "$version" ]; then
			docker exec -e EXPECT_VERSION="$version" -e EXPECT_COMMIT="$commit" "$name" bun -e '
				const res = await fetch("http://localhost:3000/api/system", {
					headers: { Authorization: "Bearer " + process.env.API_TOKEN },
					signal: AbortSignal.timeout(4000),
				});
				if (!res.ok) throw new Error("GET /api/system returned " + res.status);
				const { app_version, app_commit } = await res.json();
				console.log("boot-check: core reports", app_version, app_commit);
				if (app_version !== process.env.EXPECT_VERSION || app_commit !== process.env.EXPECT_COMMIT)
					throw new Error("Core version or commit does not match the requested build");
			'
		fi
		echo "boot-check: $kind answered /health after ${SECONDS}s"
		exit 0
	fi
	sleep 1
done

echo "boot-check: $kind did not become healthy within ${timeout}s — container log follows" >&2
docker logs "$name" >&2 || true
exit 1
