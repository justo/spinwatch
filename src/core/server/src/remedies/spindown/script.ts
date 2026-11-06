import { remedyTag } from '../tag';

// #424's script, byte for byte: verified against TS-25.10.7 and on the owner's NAS.
// `testdata/spindown.sh.golden` is the reference copy; edit both or neither.
export const SPINDOWN_SCRIPT = String.raw`#!/bin/sh
# Lets HDDs spin down on TrueNAS 25.10 (NAS-137887).
# Run it at Post Init and hourly from cron; it needs no arguments.
# Sunday 02:00-03:59 is left unblocked so the SMART alert check still runs weekly.
PATH=/usr/sbin:/usr/bin:/sbin:/bin

# Stop the 5-min temperature reads (no disk temps). Retried: it fails while a reader holds the sensor open.
if [ -d /sys/module/drivetemp ]; then
  for _ in 1 2 3 4 5; do
    modprobe -r drivetemp 2>/dev/null && break
    sleep 2
  done
  if [ -d /sys/module/drivetemp ]; then
    logger -t spindown "drivetemp still loaded"
  else
    logger -t spindown "drivetemp unloaded"
  fi
fi

dow=$(date +%u); hour=$(date +%H)
if [ "$dow" = 7 ] && { [ "$hour" = 02 ] || [ "$hour" = 03 ]; }; then
  logger -t spindown "weekly window: SMART alert check left unblocked"
  exit 0
fi

# ~67 min lock; hourly runs overlap, so the 90-min smartctl -x never runs outside the window.
if timeout 30 midclt call alert.block_source SMART 4000 >/dev/null 2>&1; then
  logger -t spindown "SMART alert source blocked for 4000s"
else
  logger -t spindown "could not block SMART alert source"
fi
`;

// The directory and file name a SpinWatch-rendered install uses on the host pool.
// #427 recognises a hand-made entry by this path, so it never changes.
export const SCRIPT_DIR = 'spinwatch';
export const SCRIPT_NAME = 'spindown.sh';

// What the operator types into both TrueNAS entries' description field; it leads with the remedy's tag.
export const ENTRY_DESCRIPTION = `${remedyTag('truenas-spindown')} lets HDDs spin down (NAS-137887)`;

// POSIX single-quoting: safe for any byte but NUL.
export function shQuote(s: string): string {
	return `'${s.replaceAll("'", `'\\''`)}'`;
}
