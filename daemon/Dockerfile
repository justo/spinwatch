# Stage 1a — smartctl 7.5 from Alpine edge (3.21 only has 7.4)
FROM --platform=linux/amd64 alpine:edge AS smctl-builder
RUN apk add --no-cache smartmontools

# Stage 1b — build fatrace from source (not packaged for Alpine)
FROM --platform=linux/amd64 alpine:edge AS fatrace-builder
RUN apk add --no-cache gcc make musl-dev linux-headers git
RUN git clone --depth 1 https://github.com/martinpitt/fatrace.git /src && \
    cd /src && make

# Stage 2 — compile spinwatchd
FROM --platform=linux/amd64 golang:alpine AS go-builder
WORKDIR /build
COPY daemon/go.mod daemon/go.sum* ./
RUN go mod download
COPY daemon/ .
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
    go build -trimpath -ldflags="-s -w" -o spinwatchd ./cmd/spinwatchd

# Stage 3 — minimal runtime: smctl 7.5 + spinwatchd
FROM --platform=linux/amd64 alpine:3.21
# util-linux provides the full blkid (with ZFS/zfs_member detection) — busybox's blkid lacks it
RUN apk add --no-cache libgcc libstdc++ hdparm util-linux
COPY --from=smctl-builder /usr/sbin/smartctl /usr/local/bin/smartctl
COPY --from=fatrace-builder /src/fatrace /usr/local/bin/fatrace
COPY --from=go-builder /build/spinwatchd /usr/local/bin/spinwatchd

ENTRYPOINT ["/usr/local/bin/spinwatchd"]
