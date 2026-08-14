#!/bin/bash
# Prints, at session start, which branch the session was opened on and whether
# HEAD is still there. Read-only: it never blocks, never writes state, and never
# touches git config. It exits 0 in every case.
#
# Why it exists: a cloud session treats the branch you picked as the BASE to
# branch FROM, not the branch to work ON. It generates a working branch from the
# prompt text plus a random suffix and checks that out before the agent's first
# turn, so the wrong branch looks like settled fact. The harness hands us the
# branch you actually picked in CLAUDE_CODE_BASE_REF; this just surfaces it.
#
# Outside a Claude session CLAUDE_CODE_BASE_REF is unset and this prints nothing,
# so it is invisible to anyone else working in the repo.
set -euo pipefail

base="${CLAUDE_CODE_BASE_REF:-}"
[ -n "$base" ] || exit 0

cd "${CLAUDE_PROJECT_DIR:-.}" 2>/dev/null || exit 0
git rev-parse --git-dir >/dev/null 2>&1 || exit 0

current="$(git branch --show-current 2>/dev/null || true)"
[ -n "$current" ] || current="(detached HEAD)"

if [ "$current" = "$base" ]; then
  echo "branch: on '$current', the branch this session started on — stay here."
  echo "        Check for an open PR on it before your first commit; if there is"
  echo "        one, this is that PR's branch and all work belongs on it."
else
  echo "branch: session started on '$base' but HEAD is now on '$current'."
  echo
  echo "  Something switched HEAD automatically; that is not an instruction."
  echo "  Unless '$base' is the trunk branch, switch back before committing:"
  echo
  echo "      git checkout $base"
  echo
  echo "  Then check for an open PR on it — work belonging to a PR goes on that"
  echo "  PR's own branch, never a second one. See CLAUDE.md, \"Which branch to"
  echo "  work on\"."
fi

exit 0
