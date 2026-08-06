#!/usr/bin/env bash
# Thin curl wrapper for hitting a (possibly secured) SpinWatch web instance.
#
#   scripts/dev/api.sh /api/disks
#   scripts/dev/api.sh -X POST /api/control/sleep/3
#   SPINWATCH_BASE_URL=http://nas:7070 scripts/dev/api.sh /api/stats
#
# Reads, in order of precedence: the environment, then .env.local at repo root.
#   SPINWATCH_BASE_URL   default http://localhost:7070
#   SPINWATCH_API_TOKEN  sent as `Authorization: Bearer` if set (matches API_TOKEN
#                        on the server). Read from .env.local under the same name;
#                        API_TOKEN there is still honoured as a fallback. Prefer
#                        SPINWATCH_API_TOKEN: .env.local is auto-loaded into the dev
#                        server too, where a bare API_TOKEN would switch auth on and
#                        lock the browser out of a local instance.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
env_local="$repo_root/.env.local"

# Pull values from .env.local without leaking the rest of it into the shell.
from_env_local() {
  [ -f "$env_local" ] || return 0
  grep -E "^[[:space:]]*$1=" "$env_local" | tail -n1 | cut -d= -f2- | sed 's/^"//; s/"$//'
}

base="${SPINWATCH_BASE_URL:-$(from_env_local SPINWATCH_BASE_URL)}"
base="${base:-http://localhost:7070}"

token="${SPINWATCH_API_TOKEN:-$(from_env_local SPINWATCH_API_TOKEN)}"
token="${token:-$(from_env_local API_TOKEN)}"

# Split args into curl flags (before the path) and the request path (first arg
# that starts with '/').
curl_args=()
path=""
for arg in "$@"; do
  if [ -z "$path" ] && [[ "$arg" == /* ]]; then
    path="$arg"
  else
    curl_args+=("$arg")
  fi
done

if [ -z "$path" ]; then
  echo "usage: $0 [curl-args...] /api/path" >&2
  exit 2
fi

auth_header=()
[ -n "$token" ] && auth_header=(-H "Authorization: Bearer $token")

exec curl -fsS "${auth_header[@]}" "${curl_args[@]}" "${base}${path}"
