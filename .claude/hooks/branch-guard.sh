#!/bin/bash
# Branch guard — enforces "Which branch to work on" from CLAUDE.md at three
# points: once at session start, before every git commit/push Claude runs, and
# in a real git pre-commit hook.
#
# The failure this exists to prevent: a session is started on an existing branch
# (typically an open PR's head) and something auto-switches HEAD to a freshly
# generated branch BEFORE the agent takes its first turn. The switch is already
# reflected in git state, so it reads as settled fact, and the work lands on a
# second branch instead of in the PR. Prose in CLAUDE.md cannot beat a pre-set
# HEAD; a hook can, because the harness runs it rather than the agent.
#
# This file is checked in, so it travels with the repo to every machine, every
# client (CLI, Desktop, cloud) and every environment. There is nothing to
# install per-machine — see "Which branch to work on" in CLAUDE.md.
#
# Usage:
#   branch-guard.sh init        # SessionStart: record origin branch, print policy
#   branch-guard.sh check       # PreToolUse(Bash): gate git commit / git push
#   branch-guard.sh precommit   # .githooks/pre-commit
set -euo pipefail

mode="${1:-init}"

cd "${CLAUDE_PROJECT_DIR:-.}" 2>/dev/null || true
git rev-parse --git-dir >/dev/null 2>&1 || exit 0

state_dir="$(git rev-parse --git-dir)/branch-guard"
mkdir -p "$state_dir"

# Hook payload arrives on stdin as JSON (SessionStart / PreToolUse). The git
# pre-commit hook has no payload, so reading is best-effort everywhere.
payload=""
if [ "$mode" != "precommit" ]; then
  payload="$(cat 2>/dev/null || true)"
fi

# jq is not guaranteed on every machine; fall back to python3, then to empty.
json_get() {
  local expr="$1" pyexpr="$2"
  [ -n "$payload" ] || return 0
  if command -v jq >/dev/null 2>&1; then
    printf '%s' "$payload" | jq -r "$expr" 2>/dev/null || true
  elif command -v python3 >/dev/null 2>&1; then
    printf '%s' "$payload" | python3 -c "
import json,sys
try: d=json.load(sys.stdin)
except Exception: sys.exit(0)
$pyexpr" 2>/dev/null || true
  fi
}

session_id="$(json_get '.session_id // ""' 'print(d.get("session_id",""))')"
[ -n "$session_id" ] || session_id="nosession"

origin_file="$state_dir/$session_id.origin"
announced_file="$state_dir/$session_id.announced"

current_branch() { git branch --show-current 2>/dev/null || true; }

# The branch this session was started on, recovered from the reflog.
#
# At session start the reflog's leading run of `checkout:` entries is exactly
# the clone checkout plus any automatic switch. Walking newest -> oldest and
# stopping at the first non-checkout entry leaves us at the OLDEST checkout of
# that run: its `from` is the branch the session opened on, unless that is a
# bare sha (fresh clone), in which case its `to` is.
derive_origin() {
  local line rest from="" to="" candidate=""
  while IFS= read -r line; do
    case "$line" in
      "checkout: moving from "*)
        rest="${line#checkout: moving from }"
        from="${rest%% to *}"
        to="${rest#* to }"
        ;;
      *) break ;;
    esac
  done < <(git reflog --format='%gs' 2>/dev/null)

  if [ -n "$from" ] && ! printf '%s' "$from" | grep -qE '^[0-9a-f]{7,40}$'; then
    candidate="$from"
  elif [ -n "$to" ]; then
    candidate="$to"
  fi

  if [ -n "$candidate" ] && git rev-parse --verify --quiet "refs/heads/$candidate" >/dev/null 2>&1; then
    printf '%s' "$candidate"
  else
    printf '%s' "$(current_branch)"
  fi
}

# The git pre-commit hook gets no payload, so it cannot know the session id.
# Re-deriving from the reflog mid-session would read the last checkout as the
# origin, which is wrong; use the active session's recorded value instead.
if [ "$mode" = "precommit" ] && [ ! -f "$origin_file" ]; then
  newest="$(ls -t "$state_dir"/*.origin 2>/dev/null | head -1 || true)"
  if [ -n "$newest" ]; then
    origin_file="$newest"
  fi
fi

origin="$(cat "$origin_file" 2>/dev/null || true)"
if [ -z "$origin" ]; then
  origin="$(derive_origin)"
  printf '%s' "$origin" > "$origin_file"
fi

current="$(current_branch)"
[ -n "$current" ] || current="(detached HEAD)"

# Only ever tell the agent which lookup tool to use — the hook makes no network
# calls of its own. CLAUDE.md: gh locally, GitHub MCP in cloud sessions.
pr_lookup_hint() {
  if command -v gh >/dev/null 2>&1; then
    echo "  Open PR for it: gh pr list --head $1 --state open"
  else
    echo "  Open PR for it: mcp__github__list_pull_requests (owner justo, repo spinwatch, head $1, state open)"
  fi
}

policy_block() {
  echo "BRANCH POLICY (CLAUDE.md -> \"Which branch to work on\")"
  echo "  Session started on : $origin"
  echo "  HEAD is now on     : $current"

  if [ "$current" != "$origin" ] && [ "$origin" != "develop" ]; then
    echo
    echo "  *** HEAD WAS SWITCHED AWAY FROM THE STARTING BRANCH — TREAT AS A MISTAKE. ***"
    echo "  The session started on a non-develop branch, so that branch is where the"
    echo "  work belongs. Do NOT commit here. Switch back:"
    echo
    echo "      git checkout $origin"
    echo
    echo "  If work is already committed on $current, move it across:"
    echo "      git checkout $origin && git cherry-pick $current && git branch -D $current"
    pr_lookup_hint "$origin"
  elif [ "$origin" = "develop" ]; then
    echo "  Started on develop -> a new branch is correct, UNLESS this continues an"
    echo "  open PR, in which case check out that PR's head branch and work there."
  else
    echo "  Started on a non-develop branch -> STAY HERE. Fixes, additions, cleanup"
    echo "  and large changes all belong on this branch, never a new one."
    pr_lookup_hint "$origin"
  fi
}

# Does the command actually run `git commit` / `git push`? Portable ERE only —
# \b is not reliable on BSD grep (macOS).
is_git_write_cmd() {
  printf '%s' "$1" | grep -qE '(^|[[:space:];&|(])git([[:space:]]|$)' \
    && printf '%s' "$1" | grep -qE '(^|[[:space:];&|(])(commit|push)([[:space:]]|$)'
}

case "$mode" in
  init)
    # Self-install the git pre-commit gate. Git does not distribute .git/hooks,
    # so we point core.hooksPath at the checked-in .githooks/ instead — one
    # config write per clone, done automatically on first session.
    if [ "$(git config --get core.hooksPath 2>/dev/null || true)" != ".githooks" ]; then
      git config core.hooksPath .githooks 2>/dev/null || true
    fi

    policy_block
    echo
    echo "  Before your first commit, tell the user which branch you will commit to,"
    echo "  with the open PR link if there is one, or why you are making a new branch."
    exit 0
    ;;

  check)
    tool="$(json_get '.tool_name // ""' 'print(d.get("tool_name",""))')"
    [ "$tool" = "Bash" ] || exit 0

    cmd="$(json_get '.tool_input.command // ""' 'print(d.get("tool_input",{}).get("command",""))')"
    is_git_write_cmd "$cmd" || exit 0

    # Deliberate, visible override — for the legitimate case of a session that
    # carries a second, unrelated change. Must be typed into the command itself,
    # so it shows up in the transcript rather than happening silently.
    if printf '%s' "$cmd" | grep -q 'SKIP_BRANCH_GUARD=1'; then
      exit 0
    fi

    if [ "$current" != "$origin" ] && [ "$origin" != "develop" ]; then
      { echo "BLOCKED: git write on '$current', but this session started on '$origin'."; echo; policy_block; } >&2
      exit 2
    fi

    case "$current" in
      develop|main)
        { echo "BLOCKED: '$current' is a long-lived branch — use a feature branch or a PR's head branch."; echo; policy_block; } >&2
        exit 2
        ;;
    esac

    # Enforce "communicated at least once per session": block the first git write,
    # hand the agent the announcement, then get out of the way. The marker is
    # written before blocking, so the retry passes.
    if [ ! -f "$announced_file" ]; then
      touch "$announced_file"
      {
        echo "BLOCKED ONCE — branch not yet announced this session."
        echo "In your reply, tell the user which branch you are committing to and either"
        echo "the open PR link for it or why you are creating a new branch. Then re-run"
        echo "the same command; this will not block again this session."
        echo
        policy_block
      } >&2
      exit 2
    fi
    exit 0
    ;;

  precommit)
    if [ "${SKIP_BRANCH_GUARD:-}" = "1" ]; then
      exit 0
    fi
    if [ "$current" != "$origin" ] && [ "$origin" != "develop" ]; then
      { echo; policy_block; echo; echo "  (Override for a deliberate commit: SKIP_BRANCH_GUARD=1 git commit ...)"; } >&2
      exit 1
    fi
    case "$current" in
      develop|main)
        { echo; echo "Refusing to commit directly to '$current'."; policy_block; echo; echo "  (Override: SKIP_BRANCH_GUARD=1 git commit ...)"; } >&2
        exit 1
        ;;
    esac
    exit 0
    ;;

  *)
    echo "branch-guard: unknown mode '$mode'" >&2
    exit 1
    ;;
esac
