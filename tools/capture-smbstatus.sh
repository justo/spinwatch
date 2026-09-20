#!/usr/bin/env bash
# Capture smbstatus output so the #239 parser can be validated against a real
# Samba instead of a schema read from source.  Run as root on the NAS.
# Usage: ./capture-smbstatus.sh [output_dir]   (default: ./smbstatus-capture)
#
# ⚠  THE OUTPUT CONTAINS REAL USERNAMES, HOSTNAMES, IP ADDRESSES AND SHARE
#    PATHS.  Read it, answer the questions at the end, and delete it.  Do not
#    commit it and do not paste it verbatim into an issue — see CLAUDE.md
#    "No private information".

set -euo pipefail

OUT="${1:-./smbstatus-capture}"
mkdir -p "$OUT"

command -v smbstatus >/dev/null 2>&1 || {
  echo "error: smbstatus not on PATH."
  echo "       That is itself the finding — say so on #239 and stop here."
  exit 1
}

echo "Connect at least one SMB client before running this, or every section"
echo "will be empty and the capture answers nothing."
echo
echo "output: $OUT"
echo

# ── 1. Versions and flags ─────────────────────────────────────────────────────
# The flag set is per-build and is the open question the parser cannot settle:
# `-L` restricts output to locks and would drop the sessions section entirely.
smbstatus --version >"$OUT/version.txt" 2>&1 || true
smbstatus --help    >"$OUT/help.txt"    2>&1 || true
echo "version: $(head -1 "$OUT/version.txt" 2>/dev/null || echo unknown)"

# ── 2. The invocation the probe actually uses ─────────────────────────────────
smbstatus -j >"$OUT/plain-j.json" 2>"$OUT/plain-j.stderr" || {
  echo "note: 'smbstatus -j' exited non-zero — stderr kept, that is a finding too"
}

# ── 3. Section variants, to learn what each flag drops ────────────────────────
for flags in "-j -p" "-j -S" "-j -L" "-j -L -v"; do
  name="${flags// /}"
  # shellcheck disable=SC2086
  smbstatus $flags >"$OUT/variant$name.json" 2>&1 || true
done

# ── 4. The three structural claims the parser bets on ─────────────────────────
python3 - "$OUT/plain-j.json" <<'PY' | tee "$OUT/SHAPE.txt"
import json, sys
try:
    with open(sys.argv[1]) as fh:
        doc = json.load(fh)
except Exception as exc:
    print(f"could not parse as JSON: {exc}")
    print("-> that alone answers #239; attach plain-j.json's first lines")
    raise SystemExit(0)

print("top-level keys:", ", ".join(sorted(doc)))

sessions = doc.get("sessions")
print("\n1. sessions is an object keyed by id, not an array")
print("   actual type:", type(sessions).__name__, "->",
      "OK" if isinstance(sessions, dict) else "PARSER IS WRONG")

if isinstance(sessions, dict) and sessions:
    key, first = next(iter(sessions.items()))
    print("   map key:", key, "| session_id field:", first.get("session_id"))
    print("   session keys:", ", ".join(sorted(first)))

    print("\n2. the client address is on channels[].remote_address")
    channels = first.get("channels")
    print("   channels type:", type(channels).__name__)
    if isinstance(channels, dict) and channels:
        chan = next(iter(channels.values()))
        print("   channel keys:", ", ".join(sorted(chan)))
        print("   remote_address present:",
              "OK" if "remote_address" in chan else "PARSER IS WRONG")
    else:
        print("   no channels -> PARSER IS WRONG, address lives elsewhere")

    print("\n3. remote_machine and hostname both exist")
    for field in ("username", "remote_machine", "hostname"):
        print(f"   {field}: {'present' if field in first else 'MISSING'}")
elif isinstance(sessions, dict):
    print("\n   no sessions captured — connect a client and re-run")
else:
    print("\n   checks 2 and 3 skipped: the shape is wrong, not empty.")
    print("   Attach the first 40 lines of plain-j.json to #239.")
PY

echo
echo "Wrote $OUT.  Answer these on https://github.com/justo/spinwatch/issues/239:"
echo "  1. Does 'smbstatus -j' alone return a sessions section?"
echo "  2. Which of the variants drops it?  (diff the variant*.json sizes)"
echo "  3. Do the three checks above all say OK?"
echo
echo "Then: rm -rf $OUT"
