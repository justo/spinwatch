# check=skip=FromPlatformFlagConstDisallowed
# The --platform pins below are intentional: TrueNAS (CORE and SCALE) is
# amd64-only, so images must be amd64 even when built on an arm64 host.

FROM --platform=linux/amd64 alpine:edge AS smctl-builder
RUN apk add --no-cache smartmontools

FROM --platform=linux/amd64 golang:alpine AS builder
WORKDIR /build
COPY probe/go.mod probe/go.sum ./
RUN go mod download
COPY probe/ .
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
    go build -trimpath -ldflags="-s -w" -o /probe ./cmd

FROM --platform=linux/amd64 alpine:edge
RUN apk add --no-cache libgcc libstdc++ util-linux hdparm zfs
COPY --from=smctl-builder /usr/sbin/smartctl /usr/local/bin/smartctl
COPY --from=builder /probe /usr/local/bin/probe
ENTRYPOINT ["/usr/local/bin/probe"]
