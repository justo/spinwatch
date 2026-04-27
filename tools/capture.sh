#!/usr/bin/env bash
# capture.sh — Capture real smartctl/hdparm output from TrueNAS drives.
# Produces NDJSON; one JSON object per line, one per drive per poll.
#
# What this does: polls each drive's power state on a fixed interval using
# smartctl and hdparm. All polls are safe (no spinup) except the full SMART
# read, which only runs when the drive is already confirmed active.
#
# What this does NOT do: capture IO events (reads/writes). That is fatrace.
#
# Requirements:
#   - Must run as root (smartctl and hdparm require raw device access)
#   - Needs: bash, smartctl, jq, python3 (all present on TrueNAS Scale)
#   - Optional: hdparm (skipped gracefully if absent)
#
# Usage (on TrueNAS shell as root):
#   bash capture.sh --devices /dev/sdb,/dev/sdc --interval 10 --duration 600 --output capture.ndjson

set -euo pipefail

# ── defaults ──────────────────────────────────────────────────────────────────
DEVICES=""
INTERVAL=10
DURATION=300
OUTPUT="capture-$(date +%Y%m%d-%H%M%S).ndjson"

# ── arg parse ─────────────────────────────────────────────────────────────────
usage() {
  echo "Usage: $0 --devices /dev/sdb,/dev/sdc [--interval 10] [--duration 300] [--output FILE]"
  echo
  echo "  --devices    Comma-separated list of block devices (required)"
  echo "  --interval   Poll interval in seconds (default: 10)"
  echo "  --duration   Total run time in seconds (default: 300)"
  echo "  --output     Output file path (default: capture-<timestamp>.ndjson)"
  echo
  echo "Must be run as root. smartctl requires raw device access."
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --devices)  DEVICES="$2";  shift 2 ;;
    --interval) INTERVAL="$2"; shift 2 ;;
    --duration) DURATION="$2"; shift 2 ;;
    --output)   OUTPUT="$2";   shift 2 ;;
    -h|--help)  usage ;;
    *) echo "Unknown argument: $1"; usage ;;
  esac
done

[[ -z "$DEVICES" ]] && { echo "Error: --devices is required"; usage; }

# ── root check ────────────────────────────────────────────────────────────────
if [[ $EUID -ne 0 ]]; then
  echo "Error: must be run as root (smartctl requires raw device access)." >&2
  echo "  Try: sudo bash $0 $*" >&2
  exit 1
fi

# ── dependency check ──────────────────────────────────────────────────────────
for cmd in smartctl jq; do
  if ! command -v "$cmd" &>/dev/null; then
    echo "Error: '$cmd' not found. Ensure it is installed and in PATH." >&2
    exit 1
  fi
done

HAS_HDPARM=false
if command -v hdparm &>/dev/null; then
  HAS_HDPARM=true
else
  echo "Note: hdparm not found — hdparm fields will be null in output." >&2
fi

# ── logging ───────────────────────────────────────────────────────────────────
log()  { printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$*" >&2; }
logv() { printf '          %s\n' "$*" >&2; }  # indented detail line

# ── poll one device ───────────────────────────────────────────────────────────
poll_device() {
  local device="$1"
  local ts
  ts=$(date +%s)

  # ── safe poll: won't spin up a sleeping drive ─────────────────────────────
  # Exit code 2 (bit 1 set) = drive reported "not ready" / in standby.
  # smartctl still outputs JSON on exit code 2 — that's what we want to verify.
  local safe_json safe_exit=0
  safe_json=$(smartctl -j -n standby "$device" 2>/dev/null) || safe_exit=$?
  [[ -z "$safe_json" ]] && safe_json="null"

  # Extract power_mode for live logging (null-safe).
  local power_mode="(no json)"
  if [[ "$safe_json" != "null" ]]; then
    power_mode=$(printf '%s' "$safe_json" | jq -r '.power_mode // "field_missing"' 2>/dev/null || echo "(jq error)")
  fi

  local standby_flag=$(( safe_exit & 2 ))  # non-zero = drive is in standby

  if [[ $standby_flag -ne 0 ]]; then
    log "$device  exit=$safe_exit  power_mode=$power_mode  [STANDBY — skipping full poll]"
  else
    log "$device  exit=$safe_exit  power_mode=$power_mode"
  fi

  # ── full SMART poll: only when drive is confirmed active ──────────────────
  # Skipped when standby_flag is set — this command WOULD spin up the drive.
  local full_json="null" full_exit="null"
  if [[ $standby_flag -eq 0 ]]; then
    local _fe=0
    full_json=$(smartctl -j -a "$device" 2>/dev/null) || _fe=$?
    full_exit=$_fe
    [[ -z "$full_json" ]] && full_json="null"
    logv "full SMART exit=$full_exit"
  fi

  # ── hdparm -C: power state cross-reference (safe, uses CHECK POWER MODE) ──
  local hdparm_c_out="null"
  if $HAS_HDPARM; then
    local _hc
    _hc=$(hdparm -C "$device" 2>&1 || true)
    hdparm_c_out=$(printf '%s' "$_hc" | jq -Rs .)
    logv "hdparm -C: $(printf '%s' "$_hc" | tr -d '\n')"
  fi

  # ── hdparm -I: APM/EPC capability flags — only run when drive is active ───
  # IDENTIFY DEVICE can spin up sleeping drives on some firmware; skip if asleep.
  local hdparm_i_excerpt="null"
  if $HAS_HDPARM && [[ $standby_flag -eq 0 ]]; then
    local _hi
    _hi=$(hdparm -I "$device" 2>/dev/null | grep -iE 'power|APM|EPC' || true)
    hdparm_i_excerpt=$(printf '%s' "$_hi" | jq -Rs .)
    logv "hdparm -I (power/APM/EPC lines): $(printf '%s' "$_hi" | tr '\n' '|')"
  fi

  # ── EPC timer config: use -n standby so we don't wake sleeping drives ─────
  local epc_json="null" epc_exit="null"
  local _ee=0
  epc_json=$(smartctl -j -n standby -l epc "$device" 2>/dev/null) || _ee=$?
  epc_exit=$_ee
  [[ -z "$epc_json" ]] && epc_json="null"
  logv "EPC log exit=$epc_exit"

  # ── emit one NDJSON record ────────────────────────────────────────────────
  # Large JSON blobs (smartctl -j -a output can be 500KB+) go via temp files
  # to avoid the OOM killer. --slurpfile reads a file and wraps it in an array,
  # so use $var[0] to get the actual value.
  local _tmp
  _tmp=$(mktemp -d)
  printf '%s' "$safe_json" > "$_tmp/safe.json"
  printf '%s' "$full_json" > "$_tmp/full.json"
  printf '%s' "$epc_json"  > "$_tmp/epc.json"

  jq -cn \
    --argjson ts        "$ts" \
    --arg     device    "$device" \
    --argjson safe_exit "$safe_exit" \
    --slurpfile safe_json "$_tmp/safe.json" \
    --argjson full_exit "$full_exit" \
    --slurpfile full_json "$_tmp/full.json" \
    --argjson hdparm_c  "$hdparm_c_out" \
    --argjson hdparm_i  "$hdparm_i_excerpt" \
    --argjson epc_exit  "$epc_exit" \
    --slurpfile epc_json "$_tmp/epc.json" \
    '{
      ts:                      $ts,
      device:                  $device,
      smartctl_exit_code:      $safe_exit,
      smartctl_json:           $safe_json[0],
      full_smartctl_exit_code: $full_exit,
      full_smartctl_json:      $full_json[0],
      hdparm_C_output:         $hdparm_c,
      hdparm_I_excerpt:        $hdparm_i,
      epc_exit_code:           $epc_exit,
      epc_json:                $epc_json[0]
    }' >> "$OUTPUT"

  rm -rf "$_tmp"
}

# ── main loop ─────────────────────────────────────────────────────────────────
IFS=',' read -ra DEVICE_LIST <<< "$DEVICES"

echo "" >&2
echo "SpinWatch capture" >&2
echo "  Devices:  ${DEVICE_LIST[*]}" >&2
echo "  Interval: ${INTERVAL}s" >&2
echo "  Duration: ${DURATION}s" >&2
echo "  Output:   $OUTPUT" >&2
echo "  hdparm:   $HAS_HDPARM" >&2
echo "" >&2
echo "Reading: power_mode from 'smartctl -j -n standby' per drive." >&2
echo "Full SMART data only captured when drive is confirmed active." >&2
echo "hdparm -I only runs when drive is active (may wake some firmware)." >&2
echo "" >&2

poll_count=0
end_ts=$(( $(date +%s) + DURATION ))

while [[ $(date +%s) -lt $end_ts ]]; do
  poll_count=$(( poll_count + 1 ))
  remaining=$(( end_ts - $(date +%s) ))
  echo "── poll #${poll_count}  (${remaining}s remaining) ──────────────────────" >&2

  for device in "${DEVICE_LIST[@]}"; do
    poll_device "$device"
  done

  remaining=$(( end_ts - $(date +%s) ))
  [[ $remaining -le 0 ]] && break
  sleep "$( [[ $remaining -lt $INTERVAL ]] && echo "$remaining" || echo "$INTERVAL" )"
done

echo "" >&2
echo "Capture complete → $OUTPUT" >&2
lines=$(wc -l < "$OUTPUT" 2>/dev/null || echo 0)
echo "Total records: $lines  (${poll_count} polls × ${#DEVICE_LIST[@]} drives)" >&2
