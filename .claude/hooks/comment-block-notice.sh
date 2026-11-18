#!/usr/bin/env bash
# Flags long comment blocks in code being written, per AGENTS.md "Code comments".
#
# Checks only the text of the current Write/Edit, never the whole file: the
# existing tree runs 25-53% comments, so a file-level check would fire on every
# legacy file touched and be tuned out within a session.
#
# Read-only and advisory. It cannot block or alter a write; exit 2 is how a
# PostToolUse hook gets its stderr in front of the model at all.

set -uo pipefail

command -v python3 >/dev/null 2>&1 || exit 0

# stdin is read here, not in the heredoc, which would consume the script itself.
HOOK_INPUT=$(cat)
export HOOK_INPUT

python3 <<'PY'
import json, os, re, sys

THRESHOLD = 4  # AGENTS.md asks for one or two lines; 4+ is past arguing about

try:
    ev = json.loads(os.environ.get("HOOK_INPUT") or "")
except Exception:
    sys.exit(0)

ti = ev.get("tool_input") or {}
path = ti.get("file_path") or ""
if not re.search(r"/src/.*\.(go|ts|tsx)$", path) or path.endswith(".d.ts"):
    sys.exit(0)

text = ti.get("content") or ti.get("new_string") or ""
if not text:
    sys.exit(0)

runs, run, start = [], 0, 0
for i, line in enumerate(text.splitlines(), 1):
    if line.lstrip().startswith("//"):
        if run == 0:
            start = i
        run += 1
        continue
    if run >= THRESHOLD:
        runs.append((start, run))
    run = 0
if run >= THRESHOLD:
    runs.append((start, run))

if not runs:
    sys.exit(0)

where = ", ".join(f"{n} lines at +{s}" for s, n in runs)
print(
    f"{len(runs)} comment block(s) of {THRESHOLD}+ lines in this edit to {path}: {where}.\n"
    "AGENTS.md 'Code comments': default to no comment; one or two lines when there "
    "is a reason the code cannot carry. A paragraph belongs in the PR, the issue, or "
    "a docs/ page. Cut them, or move the depth into the sub-directory AGENTS.md "
    "'Key files' table, which is the documented exception.",
    file=sys.stderr,
)
sys.exit(2)
PY
