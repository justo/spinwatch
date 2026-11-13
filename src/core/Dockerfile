# check=skip=FromPlatformFlagConstDisallowed
# The --platform pins below are intentional: TrueNAS (CORE and SCALE) is
# amd64-only, so images must be amd64 even when built on an arm64 host.

FROM --platform=linux/amd64 oven/bun:1.4.4-alpine@sha256:4cf82f5686b196504fe119db3fcd9185b191f82ece82c40680e597228ec6070a AS hdddb-builder
WORKDIR /workspace
COPY src/core/package.json src/core/bun.lock ./
COPY src/core/hdddb/package.json hdddb/
COPY src/core/shared/package.json shared/
COPY src/core/server/package.json server/
COPY src/core/ui/package.json ui/
RUN bun install --frozen-lockfile
COPY src/core/hdddb/data hdddb/data
COPY src/core/hdddb/scripts hdddb/scripts
RUN bun hdddb/scripts/build.ts

FROM --platform=linux/amd64 oven/bun:1.4.4-alpine@sha256:4cf82f5686b196504fe119db3fcd9185b191f82ece82c40680e597228ec6070a AS ui-builder
ARG UI_BUILD_SCRIPT=build:dev
WORKDIR /workspace
COPY src/core/package.json src/core/bun.lock ./
COPY src/core/ui/package.json ui/
COPY src/core/shared/package.json shared/
COPY src/core/server/package.json server/
COPY src/core/hdddb/package.json hdddb/
RUN bun install --frozen-lockfile
COPY src/core/ui/ ui/
# @spinwatch/shared is a source-only workspace package (main → ./src/index.ts), so
# the UI's `tsc -b` needs its source present, not just its package.json.
COPY src/core/shared/src shared/src
RUN cd ui && bun run ${UI_BUILD_SCRIPT}

FROM --platform=linux/amd64 oven/bun:1.4.4-alpine@sha256:4cf82f5686b196504fe119db3fcd9185b191f82ece82c40680e597228ec6070a AS runtime
WORKDIR /workspace
COPY src/core/package.json src/core/bun.lock ./
COPY src/core/server/package.json server/
COPY src/core/shared/package.json shared/
COPY src/core/ui/package.json ui/
COPY src/core/hdddb/package.json hdddb/
RUN bun install --frozen-lockfile --production
COPY src/core/hdddb/src ./hdddb/src
COPY --from=hdddb-builder /workspace/hdddb/data/generated ./hdddb/data/generated
COPY src/core/server/src ./server/src
# @spinwatch/shared resolves through main → ./src/index.ts, so the runtime needs
# its source, not just its package.json. Type-only imports transpile away and
# hid this until the server imported a value from it (#216).
COPY src/core/shared/src ./shared/src
COPY --from=ui-builder /workspace/ui/dist ./public

# The image builds fine with an unresolvable import and only dies on boot, so
# resolve the entrypoint's whole module graph here instead of in a crash loop.
RUN bun build --target=bun server/src/index.ts --outfile=/dev/null

ARG SPINWATCH_VERSION=0.0.1
ARG SPINWATCH_COMMIT=dev
ENV PORT=3000
ENV NODE_ENV=production
ENV SPINWATCH_VERSION=$SPINWATCH_VERSION
ENV SPINWATCH_COMMIT=$SPINWATCH_COMMIT
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://localhost:3000/health || exit 1
COPY --chmod=755 src/core/cpu-check.sh /usr/local/bin/cpu-check
ENTRYPOINT ["/usr/local/bin/cpu-check"]
CMD ["bun", "run", "server/src/index.ts"]
