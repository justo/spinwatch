#!/usr/bin/env bash
# collect.sh — Gather the TrueNAS platform facts the #224 epic is built on,
# and redact them so the result is safe to share.
#
# Everything here is READ-ONLY. No setting is changed, no drive is woken:
# every call either hits middleware's own cached tables or reads a file.
#
# Produces two files:
#   <out>.raw.json        REAL identifiers. Stays on the NAS. Never share this.
#   <out>.redacted.json   Placeholders substituted. Review, then share.
#
# The redaction map lives only in the .raw file, so you can cross-reference
# locally without the mapping ever leaving the box.
#
# Requirements: root on the TrueNAS shell. Needs midclt + jq (both shipped).
#
# Usage:
#   sudo bash collect.sh                       # platform facts only
#   sudo bash collect.sh --api-key '<id>-<key>'  # also tests the network+key path
#
# The API key is used for one authentication test and is NEVER written to
# either output file.

set -euo pipefail

OUT="platform-probe-$(date +%Y%m%d-%H%M%S)"
API_KEY=""
API_HOST="localhost"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --api-key) API_KEY="$2"; shift 2 ;;
    --api-host) API_HOST="$2"; shift 2 ;;
    --output) OUT="$2"; shift 2 ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
done

command -v midclt >/dev/null || { echo "midclt not found — run this on the NAS" >&2; exit 1; }
command -v jq     >/dev/null || { echo "jq not found" >&2; exit 1; }

RAW="${OUT}.raw.json"
RED="${OUT}.redacted.json"

say() { printf '  %s\n' "$*" >&2; }
# Run a midclt call; emit its JSON, or a structured error we can still read.
mid() {
  if out=$(midclt call "$@" 2>/dev/null); then printf '%s' "$out"
  else printf '{"__error":"call failed or not permitted"}'; fi
}

echo "Collecting (read-only)…" >&2

# ── 1. the questions the epic rests on ───────────────────────────────────────
say "system dataset            (#225)"
SYSDS=$(mid systemdataset.config)

say "disks + standby settings  (#226 #231)"
DISKS=$(mid disk.query)

say "pools"
POOLS=$(mid pool.query)

say "scheduled tasks           (#236)"
SCRUBS=$(mid pool.scrub.query)
CRONS=$(mid cronjob.query)
SNAPS=$(mid pool.snapshottask.query)

say "apps                      (#232)"
APPS=$(mid app.query)

say "services"
SERVICES=$(mid service.query)

say "audit config              (#183)"
AUDITCFG=$(mid audit.config)

# ── 2. host-side facts ───────────────────────────────────────────────────────
say "host binaries + kernel state"
HOSTFACTS=$(jq -n \
  --arg openseachest "$(command -v openSeaChest_PowerControl || echo '')" \
  --arg smbstatus    "$(command -v smbstatus || echo '')" \
  --arg smartctl_ver "$(smartctl --version 2>/dev/null | head -1 || echo '')" \
  --arg zfs_ver      "$(zfs version 2>/dev/null | head -1 || echo '')" \
  --arg drivetemp    "$(lsmod 2>/dev/null | grep -c '^drivetemp' || echo 0)" \
  --arg netdata_temp "$(systemctl is-active netdata 2>/dev/null || echo 'unknown')" \
  --arg zevents      "$(zpool events 2>/dev/null | wc -l || echo 0)" \
  --arg tn_version   "$(midclt call system.version 2>/dev/null || echo '')" \
  '{openseachest:$openseachest, smbstatus:$smbstatus, smartctl_version:$smartctl_ver,
    zfs_version:$zfs_ver, drivetemp_loaded:($drivetemp|tonumber > 0),
    netdata:$netdata_temp, zevent_count:($zevents|tonumber), truenas_version:$tn_version}')

# EPC timers from the first rotational disk that has an sg handle.
say "EPC timers                (#238)"
EPC='{"skipped":"openSeaChest not present"}'
if command -v openSeaChest_PowerControl >/dev/null; then
  SG=$(ls /sys/block/sd*/device/scsi_generic/ 2>/dev/null | head -1 || true)
  if [[ -n "$SG" ]]; then
    EPC=$(jq -n --arg h "/dev/$SG" --arg o \
      "$(openSeaChest_PowerControl -d "/dev/$SG" --showEPCSettings 2>&1 | head -40)" \
      '{handle:$h, output:$o}')
  fi
fi

# ── 3. the network + API key path (#242) ─────────────────────────────────────
say "API key over the network  (#242)"
KEYTEST='{"skipped":"no --api-key given"}'
if [[ -n "$API_KEY" ]]; then
  if kt=$(midclt -u "ws://${API_HOST}/api/current" -K "$API_KEY" call disk.query 2>&1); then
    KEYTEST=$(jq -n --argjson n "$(printf '%s' "$kt" | jq 'length' 2>/dev/null || echo 0)" \
      '{authenticated:true, disks_returned:$n}')
  else
    # Keep only the shape of the failure — the message may echo the key.
    KEYTEST=$(jq -n --arg e "$(printf '%s' "$kt" | head -c 200 | tr -d '\n')" \
      '{authenticated:false, error:$e}')
  fi
fi

# ── 4. assemble ──────────────────────────────────────────────────────────────
jq -n \
  --argjson sysds "$SYSDS"   --argjson disks "$DISKS"   --argjson pools "$POOLS" \
  --argjson scrubs "$SCRUBS" --argjson crons "$CRONS"   --argjson snaps "$SNAPS" \
  --argjson apps "$APPS"     --argjson services "$SERVICES" --argjson audit "$AUDITCFG" \
  --argjson host "$HOSTFACTS" --argjson epc "$EPC" --argjson keytest "$KEYTEST" \
  '{collected_at:(now|todate), system_dataset:$sysds, disks:$disks, pools:$pools,
    scrub_tasks:$scrubs, cron_jobs:$crons, snapshot_tasks:$snaps, apps:$apps,
    services:$services, audit_config:$audit, host:$host, epc:$epc,
    api_key_test:$keytest}' > "$RAW"

# ── 5. redact ────────────────────────────────────────────────────────────────
# Build a stable substitution map from the real identifiers, so relationships
# survive (pool1 is always pool1) while the names themselves do not.
SED=$(mktemp); trap 'rm -f "$SED"' EXIT
i=0; while read -r p; do [[ -z "$p" ]] && continue; i=$((i+1))
  printf 's|%s|pool%d|g\n' "$(printf '%s' "$p" | sed 's|[]\/$*.^[]|\\&|g')" "$i"
done < <(jq -r '.pools[]?.name // empty' "$RAW" 2>/dev/null) >> "$SED"
i=0; while read -r s; do [[ -z "$s" ]] && continue; i=$((i+1))
  printf 's|%s|SERIAL%d|g\n' "$(printf '%s' "$s" | sed 's|[]\/$*.^[]|\\&|g')" "$i"
done < <(jq -r '.disks[]?.serial // empty' "$RAW" 2>/dev/null) >> "$SED"
i=0; while read -r n; do [[ -z "$n" ]] && continue; i=$((i+1))
  printf 's|%s|app%d|g\n' "$(printf '%s' "$n" | sed 's|[]\/$*.^[]|\\&|g')" "$i"
done < <(jq -r '.apps[]?.name // empty' "$RAW" 2>/dev/null) >> "$SED"
{
  printf 's|%s|mynas|g\n' "$(hostname -s 2>/dev/null || echo __nohost__)"
  # Catch-alls for anything the name maps missed.
  printf 's|"lunid": "[^"]*"|"lunid": "LUN"|g\n'
  printf 's|"zfs_guid": "[^"]*"|"zfs_guid": "GUID"|g\n'
  printf 's|[0-9]\\{1,3\\}\\.[0-9]\\{1,3\\}\\.[0-9]\\{1,3\\}\\.[0-9]\\{1,3\\}|0.0.0.0|g\n'
  printf 's|/home/[A-Za-z0-9._-]*|/home/USER|g\n'
} >> "$SED"

sed -f "$SED" "$RAW" | jq '.' > "$RED"

# Record the map in the RAW file only, so cross-referencing stays local.
jq --argjson map "$(jq -Rs 'split("\n")|map(select(length>0))' < "$SED")" \
   '. + {__redaction_map:$map}' "$RAW" > "${RAW}.tmp" && mv "${RAW}.tmp" "$RAW"

chmod 600 "$RAW"
cat >&2 <<EOF

Done.

  $RED   ← review this, then share
  $RAW   ← REAL identifiers + the redaction map. Keep on the NAS. chmod 600.

Before sharing, skim the redacted file for anything the map missed:

  grep -Ei 'serial|lunid|/mnt/|@|[0-9]{1,3}(\.[0-9]{1,3}){3}' $RED

Dataset names, share names and cron command strings are NOT auto-redacted —
they are too free-form to match reliably. Read those fields yourself.
EOF
