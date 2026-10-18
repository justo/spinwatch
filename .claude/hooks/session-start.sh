#!/bin/bash
# SessionStart hook — prepares the TypeScript workspace for Claude Code on the
# web. Cloud sessions boot from a fresh clone with nothing installed, so the web
# test suite can't run until deps are installed and the hdddb data table is
# generated from its YAML source.
#
# This is a CLOUD-ONLY concern. Locally you already have node_modules and run
# `task` yourself, so the hook exits immediately when not in a remote session.
set -euo pipefail

# Only do anything in Claude Code on the web. Local sessions are a no-op.
if [ "${CLAUDE_CODE_REMOTE:-}" != "true" ]; then
  exit 0
fi

core="${CLAUDE_PROJECT_DIR:-.}/src/core"

# Install workspace dependencies. Skipped when node_modules is already present
# (e.g. a resumed session whose environment cache still has them). Frozen, as in
# CI: a plain install rewrites bun.lock, leaving every session a stray diff.
if [ ! -d "$core/node_modules" ]; then
  echo "session-start: installing workspace dependencies"
  (cd "$core" && bun install --frozen-lockfile)
fi

# Generate hdddb's data table from its YAML source. The generated file is
# git-ignored, so a fresh clone lacks it and @spinwatch/hdddb fails to import.
if [ ! -f "$core/hdddb/data/generated/hdddb.ts" ]; then
  echo "session-start: generating hdddb data table"
  (cd "$core/hdddb" && bun run scripts/build.ts)
fi

# Report Chromium readiness for the design → code screenshot loop (task
# design screenshot loop). We do NOT run `playwright install` — its CDN is blocked by the
# cloud network policy, and the cloud image bakes a browser at
# PLAYWRIGHT_BROWSERS_PATH. This is informational only; never fail the session.
pw_root="${PLAYWRIGHT_BROWSERS_PATH:-/opt/pw-browsers}"
if [ -e "$pw_root/chromium" ] || ls -d "$pw_root"/chromium-* >/dev/null 2>&1; then
  echo "session-start: chromium present at $pw_root (design screenshot loop ready)"
else
  echo "session-start: no chromium under $pw_root — design screenshot loop needs a browser baked into the env image"
fi

exit 0
