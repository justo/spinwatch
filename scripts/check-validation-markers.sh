#!/usr/bin/env bash
# Holds the live-validation loop together (#271).
#
# Two invariants, both cheap, both easy to break by hand:
#
#   1. Every `UNVALIDATED(#N)` marker in src/ names an issue that is still open.
#      A closed one means somebody validated the claim and left the marker (or
#      the fallback path) behind.
#   2. Every sampler under tools/samplers/ parses and names an open issue. A
#      sampler whose question has been answered is dead weight on a page whose
#      value is that everything on it is still owed.
#
# The "is it open" half needs the API and is skipped without a token, so this
# runs locally and on forks as a structural check. Structure is never skipped.

set -uo pipefail

REPO="${GITHUB_REPOSITORY:-justo/spinwatch}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

failures=0
fail() {
	printf '  ✗ %s\n' "$1"
	failures=$((failures + 1))
}

# issue_state prints open|closed|unknown. unknown covers both "no token" and
# "the API would not answer", which must never fail the build on their own.
issue_state() {
	local issue="$1"
	[ -n "${GITHUB_TOKEN:-}" ] || {
		echo unknown
		return
	}
	local body
	body=$(curl -sS --max-time 20 \
		-H "Authorization: Bearer ${GITHUB_TOKEN}" \
		-H "Accept: application/vnd.github+json" \
		"https://api.github.com/repos/${REPO}/issues/${issue}" 2>/dev/null) || {
		echo unknown
		return
	}
	case "$body" in
	*'"state": "open"'* | *'"state":"open"'*) echo open ;;
	*'"state": "closed"'* | *'"state":"closed"'*) echo closed ;;
	*) echo unknown ;;
	esac
}

echo "==> UNVALIDATED markers"
markers=$(grep -rn --include='*.go' --include='*.ts' --include='*.tsx' -o 'UNVALIDATED([^)]*)' src/ 2>/dev/null || true)
if [ -z "$markers" ]; then
	echo "  none"
else
	while IFS= read -r line; do
		[ -n "$line" ] || continue
		where="${line%%:UNVALIDATED*}"
		# grep -n gives file:line:MATCH, so cut from the marker itself rather
		# than at the first colon — the line number sits between them.
		marker="UNVALIDATED${line##*UNVALIDATED}"
		issue="${marker#UNVALIDATED(#}"
		issue="${issue%)}"
		if ! [[ "$issue" =~ ^[0-9]+$ ]]; then
			fail "$where: marker must be UNVALIDATED(#<issue>), got '$marker'"
			continue
		fi
		case "$(issue_state "$issue")" in
		closed) fail "$where: #$issue is closed — delete the marker and its fallback, or reopen" ;;
		*) echo "  ✓ $where -> #$issue" ;;
		esac
	done <<<"$markers"
fi

echo "==> samplers"
shopt -s nullglob
samplers=(tools/samplers/pending/*.sh tools/samplers/kept/*.sh)
if [ ${#samplers[@]} -eq 0 ]; then
	echo "  none"
fi
for script in "${samplers[@]}"; do
	header=$(sed -n '1,40p' "$script")
	for key in SAMPLER ISSUE WAKES-DRIVES; do
		grep -qE "^# ${key}:" <<<"$header" || fail "$script: missing '# ${key}:' header"
	done

	wakes=$(sed -n 's/^# WAKES-DRIVES:[[:space:]]*//p' <<<"$header" | head -1)
	case "$wakes" in
	yes | no | '') ;;
	*) fail "$script: WAKES-DRIVES must be yes or no, got '$wakes'" ;;
	esac

	issue=$(sed -n 's/^# ISSUE:[[:space:]]*//p' <<<"$header" | head -1)
	if ! [[ "$issue" =~ ^[0-9]+$ ]]; then
		fail "$script: ISSUE must be a number, got '$issue'"
		continue
	fi
	case "$(issue_state "$issue")" in
	closed) fail "$script: #$issue is closed — delete this sampler or move it to kept/ under a new issue" ;;
	*) echo "  ✓ $script -> #$issue" ;;
	esac
done

if [ "$failures" -gt 0 ]; then
	echo
	echo "$failures problem(s). See tools/samplers/README.md."
	exit 1
fi
echo
echo "OK"
