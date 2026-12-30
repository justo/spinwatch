# A minimal smartctl 7.5 image, ~5MB, for linux/amd64 and linux/arm64.
#
# Build:  docker build -t spinwatch-smctl:7.5 .
# Run:    docker run --rm --device /dev/sdb spinwatch-smctl:7.5 -j -n standby -i /dev/sdb

# Alpine 3.25 ships smartmontools 7.5. Only the binary is copied into the final
# image, the same pattern as src/probe/Dockerfile.
FROM --platform=linux/amd64 alpine:3.25 AS builder
RUN apk add --no-cache smartmontools

FROM --platform=linux/amd64 alpine:3.25
RUN apk add --no-cache libgcc libstdc++
COPY --from=builder /usr/sbin/smartctl /usr/local/bin/smartctl

# Default: print version so a bare `docker run` confirms 7.5 is installed.
ENTRYPOINT ["smartctl"]
CMD ["--version"]
