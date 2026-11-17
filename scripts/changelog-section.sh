#!/usr/bin/env bash
# Prints the body of one version's section of CHANGELOG.md, and fails if the
# section is missing or empty. The Release workflow uses it twice: to refuse a
# versioned release with no notes, and to fill the GitHub Release body.

set -euo pipefail

version="${1:?usage: changelog-section.sh <version> [changelog-file]}"
file="${2:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/CHANGELOG.md}"

body=$(awk -v v="$version" '
	/^## / { if (found) exit; found = ($2 == v); next }
	found
' "$file" | sed -e '/[^[:space:]]/,$!d')

if [ -z "$body" ]; then
	echo "changelog-section: no '## $version' section with content in $file" >&2
	exit 1
fi
printf '%s\n' "$body"
