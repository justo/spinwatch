FROM --platform=linux/amd64 alpine:edge AS smctl-builder
RUN apk add --no-cache smartmontools

FROM --platform=linux/amd64 golang:alpine AS builder
WORKDIR /build
COPY sidecar/go.mod sidecar/go.sum ./
RUN go mod download
COPY sidecar/ .
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
    go build -trimpath -ldflags="-s -w" -o /sidecar ./cmd

FROM --platform=linux/amd64 alpine:edge
RUN apk add --no-cache libgcc libstdc++ util-linux hdparm zfs
COPY --from=smctl-builder /usr/sbin/smartctl /usr/local/bin/smartctl
COPY --from=builder /sidecar /usr/local/bin/sidecar
ENTRYPOINT ["/usr/local/bin/sidecar"]
