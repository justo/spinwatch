#!/usr/bin/env bash
# SAMPLER: openSeaChest EPC settings
# ISSUE: 270
# WAKES-DRIVES: no
# WHY: parseEPCSettings was written from documentation and has never seen real openSeaChest output.
#
# Read-only. Every command here reports configuration; none changes a setting
# and none forces a drive out of standby — `--showEPCSettings` reads mode pages
# on a drive that is already spinning, and a drive in standby answers from
# cache or errors rather than spinning up.

set -uo pipefail

host() { nsenter --target 1 --mount -- "$@"; }

rule() { printf '\n===== %s =====\n' "$1"; }

rule "openSeaChest_PowerControl present?"
if ! host command -v openSeaChest_PowerControl; then
	echo "NOT INSTALLED — #238 cannot work on this host as built."
	echo "That is the finding; the rest of this sampler has nothing to read."
	exit 0
fi

rule "version"
host openSeaChest_PowerControl --version 2>&1 | head -5

# --scan names every device openSeaChest can address, which is also how we learn
# the /dev/sg<N> mapping sgDeviceFor() derives from sysfs. If the two disagree,
# that is worth knowing before trusting either.
rule "scan"
host openSeaChest_PowerControl --scan 2>&1

rule "sysfs block -> scsi_generic mapping"
for dev in /sys/block/sd*; do
	[ -e "$dev" ] || continue
	name=$(basename "$dev")
	sg=$(host sh -c "ls /sys/block/$name/device/scsi_generic 2>/dev/null" | head -1)
	printf '%-8s -> %s\n' "$name" "${sg:-none}"
done

# The payload. One block per drive, verbatim: the exact column layout is what
# the parser gets wrong or right, so this must not be reformatted or filtered.
for dev in /sys/block/sd*; do
	[ -e "$dev" ] || continue
	name=$(basename "$dev")
	sg=$(host sh -c "ls /sys/block/$name/device/scsi_generic 2>/dev/null" | head -1)
	[ -n "$sg" ] || continue

	rule "showEPCSettings /dev/$sg ($name)"
	host openSeaChest_PowerControl -d "/dev/$sg" --showEPCSettings 2>&1
	echo "--- exit: $? ---"
done

rule "done"
echo "Model/serial/WWN appear in each device header above. Replace those three"
echo "lines before this output goes anywhere public; the timer tables are the"
echo "part that matters and carry no identifiers."
