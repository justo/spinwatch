FROM --platform=linux/amd64 oven/bun:1-alpine AS frontend-builder
WORKDIR /frontend
COPY ts/frontend/package.json ts/frontend/bun.lock* ./
RUN bun install --frozen-lockfile
COPY ts/frontend/ .
RUN bun run build

FROM --platform=linux/amd64 oven/bun:1-alpine AS server
WORKDIR /app
COPY ts/web/package.json ts/web/bun.lock* ./
RUN bun install --frozen-lockfile --production
COPY ts/web/src ./src
COPY --from=frontend-builder /frontend/dist ./public

ENV PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://localhost:3000/health || exit 1
ENTRYPOINT ["bun", "run", "src/index.ts"]
