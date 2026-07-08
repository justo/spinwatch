# check=skip=FromPlatformFlagConstDisallowed
# The --platform pins below are intentional: TrueNAS (CORE and SCALE) is
# amd64-only, so images must be amd64 even when built on an arm64 host.

FROM --platform=linux/amd64 oven/bun:1-alpine AS hdddb-builder
WORKDIR /workspace
COPY ts/package.json ts/bun.lock ./
COPY ts/hdddb/package.json hdddb/
COPY ts/shared/package.json shared/
COPY ts/web/package.json web/
COPY ts/frontend/package.json frontend/
RUN bun install --frozen-lockfile
COPY ts/hdddb/data/hdddb.yaml hdddb/data/hdddb.yaml
COPY ts/hdddb/scripts hdddb/scripts
RUN bun hdddb/scripts/build.ts

FROM --platform=linux/amd64 oven/bun:1-alpine AS frontend-builder
ARG FRONTEND_BUILD_SCRIPT=build:dev
WORKDIR /workspace
COPY ts/package.json ts/bun.lock ./
COPY ts/frontend/package.json frontend/
COPY ts/shared/package.json shared/
COPY ts/web/package.json web/
COPY ts/hdddb/package.json hdddb/
RUN bun install --frozen-lockfile
COPY ts/frontend/ frontend/
# @spinwatch/shared is a source-only workspace package (main → ./src/index.ts), so
# the frontend's `tsc -b` needs its source present, not just its package.json.
COPY ts/shared/src shared/src
RUN cd frontend && bun run ${FRONTEND_BUILD_SCRIPT}

FROM --platform=linux/amd64 oven/bun:1-alpine AS server
WORKDIR /workspace
COPY ts/package.json ts/bun.lock ./
COPY ts/web/package.json web/
COPY ts/shared/package.json shared/
COPY ts/frontend/package.json frontend/
COPY ts/hdddb/package.json hdddb/
RUN bun install --frozen-lockfile --production
COPY ts/hdddb/src ./hdddb/src
COPY --from=hdddb-builder /workspace/hdddb/data/generated ./hdddb/data/generated
COPY ts/web/src ./web/src
COPY --from=frontend-builder /workspace/frontend/dist ./public

ARG SPINWATCH_VERSION=0.0.1
ARG SPINWATCH_COMMIT=dev
ENV PORT=3000
ENV SPINWATCH_VERSION=$SPINWATCH_VERSION
ENV SPINWATCH_COMMIT=$SPINWATCH_COMMIT
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://localhost:3000/health || exit 1
ENTRYPOINT ["bun", "run", "web/src/index.ts"]
