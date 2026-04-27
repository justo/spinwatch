# Stage 1 — smartctl 7.5 from Alpine edge (same pattern as smctl-test image)
FROM --platform=linux/amd64 alpine:edge AS smctl-builder
RUN apk add --no-cache smartmontools

# Stage 2 — compile spinwatchd
FROM --platform=linux/amd64 golang:alpine AS go-builder
WORKDIR /build
COPY daemon/go.mod ./
RUN go mod download
COPY daemon/ ./
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
    go build -trimpath -ldflags="-s -w" -o spinwatchd ./cmd/spinwatchd

# Stage 3 — runtime: smctl 7.5 + spinwatchd, nothing else
FROM --platform=linux/amd64 alpine:3.21
RUN apk add --no-cache libgcc libstdc++
COPY --from=smctl-builder /usr/sbin/smartctl /usr/local/bin/smartctl
COPY --from=go-builder /build/spinwatchd /usr/local/bin/spinwatchd

ENTRYPOINT ["/usr/local/bin/spinwatchd"]
