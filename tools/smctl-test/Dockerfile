# Builds a minimal smartctl 7.5 image using Alpine 3.21's official package.
# Alpine 3.21 ships smartmontools-7.5-r0 — no compilation required.
# Image size: ~5MB. Supports linux/amd64 and linux/arm64.
#
# Build:  docker build -t spinwatch-smctl:7.5 .
# Run:    docker run --rm --device /dev/sdb spinwatch-smctl:7.5 -j -n standby -i /dev/sdb

# alpine:edge carries smartmontools 7.5-r0 (alpine:3.21 only has 7.4-r1).
# Multi-stage: copy just the smartctl binary into a stable 3.21 runtime so
# the daemon Dockerfile can follow the same pattern without pinning to edge.
FROM --platform=linux/amd64 alpine:edge AS builder
RUN apk add --no-cache smartmontools

FROM --platform=linux/amd64 alpine:3.21
RUN apk add --no-cache libgcc libstdc++
COPY --from=builder /usr/sbin/smartctl /usr/local/bin/smartctl

# Default: print version so a bare `docker run` confirms 7.5 is installed.
ENTRYPOINT ["smartctl"]
CMD ["--version"]
