#!/bin/sh
# Core runs as the TrueNAS apps user, 568 (#481). Started as root, it only takes
# over what a root-run core left behind (an upgrade), then drops to 568 for good.
set -e
APP_UID=568
APP_GID=568

if [ "$(id -u)" = 0 ]; then
	mkdir -p /data/tmp
	chown "$APP_UID:$APP_GID" /data /data/tmp
	# -xdev: /data/capture is another volume, mounted read-only.
	find /data -xdev ! -user "$APP_UID" -exec chown "$APP_UID:$APP_GID" {} + 2>/dev/null || true
	if [ -d /var/log/spinwatch ]; then
		chown "$APP_UID:$APP_GID" /var/log/spinwatch
		for f in /var/log/spinwatch/core.log*; do
			[ -e "$f" ] && chown "$APP_UID:$APP_GID" "$f"
		done
	fi
	exec su-exec "$APP_UID:$APP_GID" /usr/local/bin/cpu-check "$@"
fi
exec /usr/local/bin/cpu-check "$@"
