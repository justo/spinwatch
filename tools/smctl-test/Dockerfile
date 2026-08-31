# A minimal smartctl 7.5 image, ~5MB, for linux/amd64 and linux/arm64.
#
# Build:  docker build -t spinwatch-smctl:7.5 .
# Run:    docker run --rm --device /dev/sdb spinwatch-smctl:7.5 -j -n standby -i /dev/sdb

# smartmontools 7.5-r0 is on alpine:edge; alpine:3.21 only has 7.4-r1. The
# binary is copied into a stable 3.21 runtime so the probe Dockerfile can follow
# the same pattern without pinning itself to edge.
FROM --platform=linux/amd64 alpine:edge AS builder
RUN apk add --no-cache smartmontools

FROM --platform=linux/amd64 alpine:3.21
RUN apk add --no-cache libgcc libstdc++
COPY --from=builder /usr/sbin/smartctl /usr/local/bin/smartctl

# Default: print version so a bare `docker run` confirms 7.5 is installed.
ENTRYPOINT ["smartctl"]
CMD ["--version"]
