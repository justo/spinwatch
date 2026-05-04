FROM --platform=linux/amd64 alpine:edge AS smctl-builder
RUN apk add --no-cache smartmontools

FROM --platform=linux/amd64 golang:alpine AS go-builder
WORKDIR /build
COPY smartctl-sidecar/go.mod ./
RUN go mod download
COPY smartctl-sidecar/ .
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
    go build -trimpath -ldflags="-s -w" -o /smartctl-sidecar ./cmd

FROM --platform=linux/amd64 alpine:3.21
RUN apk add --no-cache libgcc libstdc++ util-linux hdparm
COPY --from=smctl-builder /usr/sbin/smartctl /usr/local/bin/smartctl
COPY --from=go-builder /smartctl-sidecar /usr/local/bin/smartctl-sidecar
ENTRYPOINT ["/usr/local/bin/smartctl-sidecar"]
