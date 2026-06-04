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

ts="${CLAUDE_PROJECT_DIR:-.}/ts"

# Install workspace dependencies. Skipped when node_modules is already present
# (e.g. a resumed session whose environment cache still has them).
if [ ! -d "$ts/node_modules" ]; then
  echo "session-start: installing workspace dependencies"
  (cd "$ts" && bun install)
fi

# Generate hdddb's data table from its YAML source. The generated file is
# git-ignored, so a fresh clone lacks it and @spinwatch/hdddb fails to import.
if [ ! -f "$ts/hdddb/data/generated/hdddb.ts" ]; then
  echo "session-start: generating hdddb data table"
  (cd "$ts/hdddb" && bun run scripts/build.ts)
fi

exit 0
