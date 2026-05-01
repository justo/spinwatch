FROM --platform=linux/amd64 golang:alpine AS builder
WORKDIR /build
COPY daemon/go.mod daemon/go.sum* ./
RUN go mod download || true
COPY daemon/ .
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
    go build -mod=mod -trimpath -ldflags="-s -w" -o /spinwatchd ./cmd/spinwatchd

FROM --platform=linux/amd64 scratch
COPY --from=builder /spinwatchd /spinwatchd
ENTRYPOINT ["/spinwatchd"]
