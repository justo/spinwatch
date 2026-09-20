#!/usr/bin/env bash
# Three invariants behind the unproven-assumptions loop (#272), all cheap, all
# easy to break by hand:
#
#   1. Every `UNVALIDATED(#N)` marker in src/ names an issue that is still open.
#      A closed one means somebody validated the claim and left the marker — and
#      its fallback path — behind.
#   2. Every marker's issue has a row in docs/CAPTURE-REQUESTS.md. A marker that
#      says "unproven" without saying what would prove it is a dead end.
#   3. Every fixture directory records what it was captured from. A fixture
#      written from documentation is a reconstruction wearing the costume of
#      evidence, which is the failure #270 found after two green releases.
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

echo "==> capture requests"
# A marker says an assumption is unproven; CAPTURE-REQUESTS.md says what would
# prove it. A marker with no row there is a dead end — the reader learns the
# code is guessing and nothing about how to stop it.
requests="docs/CAPTURE-REQUESTS.md"
if [ ! -f "$requests" ]; then
	fail "$requests is missing — it is where every marker's issue says what to capture"
elif [ -z "$markers" ]; then
	echo "  none"
else
	for issue in $(sed -n 's/.*UNVALIDATED(#\([0-9]\+\)).*/\1/p' <<<"$markers" | sort -un); do
		if grep -q "#${issue}\b" "$requests"; then
			echo "  ✓ #$issue"
		else
			fail "$requests has no row for #$issue — say what to run on the NAS to settle it, and whether it wakes a drive"
		fi
	done
fi

echo "==> fixture provenance"
# A fixture is output captured from a real system or it does not exist. A
# directory whose README cannot say what it was captured from is a
# reconstruction wearing the costume of evidence — #270 is what that costs.
for dir in src/probe/test/hostsim/testdata/*/; do
	[ -d "$dir" ] || continue
	readme="${dir}README.md"
	if [ ! -f "$readme" ]; then
		fail "$dir: no README.md — a fixture directory records what it was captured from"
		continue
	fi
	if ! grep -qiE 'captured from' "$readme"; then
		fail "$readme: no 'Captured from' line. Fixtures are captures, never written from docs — see docs/CAPTURE-REQUESTS.md"
		continue
	fi
	echo "  ✓ $readme"
done

if [ "$failures" -gt 0 ]; then
	echo
	echo "$failures problem(s). See docs/CAPTURE-REQUESTS.md."
	exit 1
fi
echo
echo "OK"
