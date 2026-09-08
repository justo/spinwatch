# check=skip=FromPlatformFlagConstDisallowed
# The --platform pins below are intentional: TrueNAS (CORE and SCALE) is
# amd64-only, so images must be amd64 even when built on an arm64 host.

FROM --platform=linux/amd64 alpine:edge AS smctl-builder
RUN apk add --no-cache smartmontools

FROM --platform=linux/amd64 golang:alpine AS builder
WORKDIR /build
COPY src/probe/go.mod src/probe/go.sum ./
RUN go mod download
COPY src/probe/ .
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
    go build -trimpath -ldflags="-s -w" -o /probe ./cmd

FROM --platform=linux/amd64 alpine:edge
# util-linux provides nsenter — the bridge to host binaries. zfs/zpool/hdparm/
# journalctl are NOT installed, and are run as the HOST's binaries via
# `nsenter --target 1 --mount` (see internal/hostcmd). blkid does come along
# inside util-linux, but the probe still goes through nsenter for it so pool
# discovery reads the host's view of every block device. zfs/zpool in particular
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
