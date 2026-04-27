# Stage 1 — smartctl 7.5 from Alpine edge
# Alpine 3.21 only has 7.4-r1; edge has 7.5-r0.
FROM --platform=linux/amd64 alpine:edge AS smctl-builder
RUN apk add --no-cache smartmontools

# Stage 2 — compile spinwatchd
FROM --platform=linux/amd64 golang:alpine AS go-builder
WORKDIR /build
COPY go.mod ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
    go build -trimpath -ldflags="-s -w" -o spinwatchd ./cmd/spinwatchd

# Stage 3 — minimal runtime: smctl 7.5 + spinwatchd
FROM --platform=linux/amd64 alpine:3.21
RUN apk add --no-cache libgcc libstdc++ fatrace hdparm
COPY --from=smctl-builder /usr/sbin/smartctl /usr/local/bin/smartctl
COPY --from=go-builder /build/spinwatchd /usr/local/bin/spinwatchd

ENTRYPOINT ["/usr/local/bin/spinwatchd"]
