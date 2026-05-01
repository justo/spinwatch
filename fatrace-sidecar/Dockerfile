FROM --platform=linux/amd64 golang:alpine AS builder
WORKDIR /build
COPY fatrace-sidecar/go.mod fatrace-sidecar/go.sum ./
RUN go mod download
COPY fatrace-sidecar/ .
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
    go build -trimpath -ldflags="-s -w" -o /fatrace-sidecar ./cmd

FROM --platform=linux/amd64 alpine:3.21
COPY --from=builder /fatrace-sidecar /usr/local/bin/fatrace-sidecar
ENTRYPOINT ["/usr/local/bin/fatrace-sidecar"]
