#!/usr/bin/env bash
# validate.sh — Validates smartctl 7.5 in Docker on TrueNAS Scale.
# Usage: sudo bash validate.sh [/dev/sdb /dev/sdc ...]
#   With no args: auto-discovers all rotational (spinning) block devices.
#   With args:    uses those devices, skipping any that are non-rotational.
#
# Run from ~/spinwatch on TrueNAS:
#   sudo bash validate.sh                          # auto-discover HDDs
#   sudo bash validate.sh /dev/sdb /dev/sdc ...   # explicit list

IMAGE="spinwatch-smctl:7.5"
pass=0
fail=0

ok()   { echo "  [PASS] $*"; pass=$(( pass + 1 )); }
fail() { echo "  [FAIL] $*"; fail=$(( fail + 1 )); }
info() { echo "  [INFO] $*"; }

# ── Detect whether a block device is a spinning HDD ───────────────────────────
is_rotational() {
  local dev="$1"
  local name="${dev##/dev/}"        # strip /dev/ → sdb, nvme0n1, etc.
  local rotfile="/sys/block/$name/queue/rotational"
  [[ -f "$rotfile" ]] && [[ "$(cat "$rotfile")" == "1" ]]
}

# ── Build device list ─────────────────────────────────────────────────────────
if [[ $# -gt 0 ]]; then
  RAW_DEVICES=("$@")
else
  # Auto-discover: all block devices under /sys/block that are rotational
  RAW_DEVICES=()
  for rotfile in /sys/block/*/queue/rotational; do
    [[ "$(cat "$rotfile" 2>/dev/null)" == "1" ]] || continue
    # Extract device name from path: /sys/block/sdb/queue/rotational → sdb
    name=$(echo "$rotfile" | cut -d/ -f4)
    RAW_DEVICES+=("/dev/$name")
  done
fi

# Filter: keep only block devices that are rotational, warn about skipped ones
DEVICES=()
for dev in "${RAW_DEVICES[@]}"; do
  if [[ ! -b "$dev" ]]; then
    echo "  [SKIP] $dev — not a block device"
    continue
  fi
  name="${dev##/dev/}"
  rotfile="/sys/block/$name/queue/rotational"
  if [[ ! -f "$rotfile" ]]; then
    echo "  [SKIP] $dev — no rotational flag in /sys/block (unknown device type)"
    continue
  fi
  rota=$(cat "$rotfile")
  if [[ "$rota" != "1" ]]; then
    echo "  [SKIP] $dev — non-rotational (SSD/NVMe), rotational=$rota"
    continue
  fi
  DEVICES+=("$dev")
done

if [[ ${#DEVICES[@]} -eq 0 ]]; then
  echo "No rotational block devices found."
  exit 1
fi

DOCKER=$(command -v docker 2>/dev/null || echo "")
[[ -z "$DOCKER" ]] && DOCKER=/bin/docker

echo ""
echo "Image:   $IMAGE"
echo "Docker:  $DOCKER"
echo "Devices: ${DEVICES[*]}"
echo ""

# ── Pre-flight ─────────────────────────────────────────────────────────────────
echo "── Pre-flight ───────────────────────────────────────────────────────────"

if ! command -v "$DOCKER" &>/dev/null 2>&1; then
  echo "  [FAIL] docker not found"
  exit 1
fi
ok "docker: $DOCKER"

if ! $DOCKER image inspect "$IMAGE" &>/dev/null 2>&1; then
  echo "  [FAIL] image $IMAGE not loaded"
  echo "         Run: cd ~/spinwatch && sudo docker load < smctl75.tar.gz"
  exit 1
fi
ok "image $IMAGE loaded"

# Show detected drives with type info from /sys
echo ""
echo "── Detected spinning drives ─────────────────────────────────────────────"
for device in "${DEVICES[@]}"; do
  name="${device##/dev/}"
  vendor=$(cat "/sys/block/$name/device/vendor" 2>/dev/null | tr -d ' ')
  model=$(cat "/sys/block/$name/device/model" 2>/dev/null | tr -d ' ')
  size_sectors=$(cat "/sys/block/$name/size" 2>/dev/null || echo 0)
  size_gb=$(( size_sectors * 512 / 1024 / 1024 / 1024 ))
  echo "  $device  ${vendor:-?} ${model:-?}  (~${size_gb} GiB)"
done

# ── Test 1: version ────────────────────────────────────────────────────────────
echo ""
echo "── Test 1: version ──────────────────────────────────────────────────────"

version_out=$($DOCKER run --rm "$IMAGE" --version 2>&1)
echo "  $(echo "$version_out" | head -1)"
if echo "$version_out" | grep -q "7\.5"; then
  ok "version is 7.5"
else
  fail "version not 7.5"
fi
info "system smctl: $(smartctl --version 2>/dev/null | head -1 || echo 'not found')"

# ── Test 2: production command — -n standby -d sat -i ──────────────────────────
echo ""
echo "── Test 2: production command  (-n standby -d sat -i) ───────────────────"
echo "   Safe — will not wake sleeping drives."
echo ""

for device in "${DEVICES[@]}"; do
  json=$($DOCKER run --rm --device "$device" --cap-add SYS_RAWIO "$IMAGE" \
    -j -n standby -d sat -i "$device" 2>&1)
  ec=$?

  dev_type=$(echo "$json" | python3 -c \
    'import json,sys; d=json.load(sys.stdin); print(d["device"]["type"])' 2>/dev/null || echo "?")
  dev_proto=$(echo "$json" | python3 -c \
    'import json,sys; d=json.load(sys.stdin); print(d["device"]["protocol"])' 2>/dev/null || echo "?")
  model=$(echo "$json" | python3 -c \
    'import json,sys; d=json.load(sys.stdin); print(d.get("model_name","(no model)"))' 2>/dev/null || echo "?")
  pm_name=$(echo "$json" | python3 -c \
    'import json,sys; d=json.load(sys.stdin); pm=d.get("power_mode"); print(pm["name"] if pm else "ABSENT")' 2>/dev/null || echo "?")
  pm_ata=$(echo "$json" | python3 -c \
    'import json,sys; d=json.load(sys.stdin); pm=d.get("power_mode"); print(pm["ata_value"] if pm else -1)' 2>/dev/null || echo "-1")

  echo "  $device"
  echo "    model:    $model"
  echo "    detected: type=$dev_type  protocol=$dev_proto"
  echo "    exit=$ec  standby_flag=$(( ec & 2 ))"

  if [[ "$pm_name" != "ABSENT" && "$pm_name" != "?" ]]; then
    if [[ "$pm_ata" =~ ^[0-9]+$ ]]; then
      printf "    power_mode: \"%s\"  ata_value=%d (0x%02X)\n" "$pm_name" "$pm_ata" "$pm_ata"
    else
      echo "    power_mode: \"$pm_name\"  ata_value=$pm_ata"
    fi
    ok "$device — power_mode present"
  elif [[ $(( ec & 2 )) -ne 0 ]]; then
    info "$device — drive in standby (exit bit 1 set) — power_mode absent before spinup is expected"
    ok "$device — standby correctly detected via exit code"
  else
    fail "$device — power_mode absent for active drive (type=$dev_type) — SYS_RAWIO or -d sat issue"
  fi
  echo ""
done

# ── Test 3: -n never -d sat -i (wakes sleeping drives) ─────────────────────────
echo "── Test 3: wake command  (-n never -d sat -i) ────────────────────────────"
echo "   Will wake sleeping drives. Shows power_mode regardless of sleep state."
echo ""

for device in "${DEVICES[@]}"; do
  json=$($DOCKER run --rm --device "$device" --cap-add SYS_RAWIO "$IMAGE" \
    -j -n never -d sat -i "$device" 2>&1)
  ec=$?

  model=$(echo "$json" | python3 -c \
    'import json,sys; d=json.load(sys.stdin); print(d.get("model_name","(no model)"))' 2>/dev/null || echo "?")
  pm_name=$(echo "$json" | python3 -c \
    'import json,sys; d=json.load(sys.stdin); pm=d.get("power_mode"); print(pm["name"] if pm else "ABSENT")' 2>/dev/null || echo "?")
  pm_ata=$(echo "$json" | python3 -c \
    'import json,sys; d=json.load(sys.stdin); pm=d.get("power_mode"); print(pm["ata_value"] if pm else -1)' 2>/dev/null || echo "-1")
  dev_type=$(echo "$json" | python3 -c \
    'import json,sys; d=json.load(sys.stdin); print(d["device"]["type"])' 2>/dev/null || echo "?")

  echo "  $device  ($model)"
  echo "    exit=$ec  type=$dev_type"

  if [[ "$pm_name" != "ABSENT" && "$pm_name" != "?" ]]; then
    if [[ "$pm_ata" =~ ^[0-9]+$ ]]; then
      printf "    power_mode: \"%s\"  ata_value=%d (0x%02X)\n" "$pm_name" "$pm_ata" "$pm_ata"
    else
      echo "    power_mode: \"$pm_name\"  ata_value=$pm_ata"
    fi
    ok "$device — power_mode present"
  else
    fail "$device — power_mode absent (type=$dev_type)"
    keys=$(echo "$json" | python3 -c \
      'import json,sys; d=json.load(sys.stdin); print(list(d.keys()))' 2>/dev/null || echo "(parse error)")
    info "JSON keys: $keys"
  fi
  echo ""
done

# ── Summary ───────────────────────────────────────────────────────────────────
echo "── Results ──────────────────────────────────────────────────────────────"
echo "  Passed: $pass  |  Failed: $fail"
echo ""
if [[ $fail -eq 0 ]]; then
  echo "All checks passed."
  echo "Production command: smartctl -j -n standby -d sat -i /dev/sdX"
  echo "Container requires: --cap-add SYS_RAWIO (or privileged: true)"
else
  echo "Failures detected — review output above."
fi
