#!/bin/sh
# Bun's x64 runtime needs x86-64-v2. Without it core spins at 100% CPU and
# prints nothing, so say why and exit instead (#316).
flags=$(grep -m1 '^flags' /proc/cpuinfo 2>/dev/null)
if [ -n "$flags" ]; then
	missing=""
	for f in ssse3 sse4_1 sse4_2 popcnt cx16 lahf_lm; do
		case " $flags " in *" $f "*) ;; *) missing="$missing $f" ;; esac
	done
	if [ -n "$missing" ]; then
		echo "spinwatch-core: this CPU is not x86-64-v2 capable (missing:$missing)." >&2
		echo "spinwatch-core: SpinWatch's runtime cannot start on it. See https://github.com/justo/spinwatch/issues/316" >&2
		exit 1
	fi
fi
exec "$@"
