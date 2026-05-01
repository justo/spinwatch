FROM --platform=linux/amd64 oven/bun:1-alpine AS frontend-builder
WORKDIR /frontend
COPY frontend/package.json frontend/bun.lock* ./
RUN bun install --frozen-lockfile
COPY frontend/ .
RUN bun run build

FROM --platform=linux/amd64 oven/bun:1-alpine AS server
WORKDIR /app
RUN apk add --no-cache hdparm
COPY web/package.json web/bun.lock* ./
RUN bun install --frozen-lockfile --production
COPY web/src ./src
COPY schema/ /schema/
COPY --from=frontend-builder /frontend/dist ./public

ENV PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://localhost:3000/health || exit 1
ENTRYPOINT ["bun", "run", "src/index.ts"]
