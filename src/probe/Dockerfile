# check=skip=FromPlatformFlagConstDisallowed
# The --platform pins below are intentional: TrueNAS (CORE and SCALE) is
# amd64-only, so images must be amd64 even when built on an arm64 host.

# Bases track a minor tag so patch fixes arrive on each release build (#482).
# smartctl must be >= 7.5 (power_mode.name), which every stable Alpine
# since 3.22 ships, so the image no longer needs edge. The build fails if the
# version moves, so a release can cite it: smartmontools 7.5.
FROM --platform=linux/amd64 alpine:3.24 AS smctl-builder
RUN apk add --no-cache 'smartmontools~7.5' && smartctl --version | head -1 | grep -q '^smartctl 7\.5 '

FROM --platform=linux/amd64 golang:1.26-alpine3.24 AS builder
WORKDIR /build
COPY src/probe/go.mod src/probe/go.sum ./
RUN go mod download
COPY src/probe/ .
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
    go build -trimpath -ldflags="-s -w" -o /probe ./cmd

FROM --platform=linux/amd64 alpine:3.24
LABEL org.opencontainers.image.description="SpinWatch probe; bundles smartmontools 7.5"
# util-linux provides nsenter — the bridge to host binaries. zfs/zpool/hdparm/
# journalctl are NOT installed, and are run as the HOST's binaries via
# `nsenter --target 1 --mount` (see internal/hostcmd). zfs/zpool in particular
# must match the host's zfs.ko — a bundled copy from a rolling Alpine base
# against a TrueNAS-pinned module is guaranteed version skew (#147). smartctl
# is the deliberate exception: uncoupled from host state, and we need >= 7.5
# (power_mode.name) which is newer than TrueNAS ships. libgcc/libstdc++ are
# smartctl's runtime deps.
#
# bash is here for the replacement-capture script only (TEMPORARY, see
# tools/replace-capture/README.md) — busybox ash does not do arrays or [[ ]].
RUN apk add --no-cache libgcc libstdc++ util-linux bash
COPY --from=smctl-builder /usr/sbin/smartctl /usr/local/bin/smartctl
COPY --from=builder /probe /usr/local/bin/probe
COPY tools/replace-capture/capture.sh /usr/local/bin/capture.sh
COPY src/probe/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/capture.sh /usr/local/bin/entrypoint.sh
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
