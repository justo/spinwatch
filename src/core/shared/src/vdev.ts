// ZFS vdev state (#209) — how a leaf device's state grades, and what it says.

// How loudly a drive's ZFS state should read in the UI.
export type VdevSeverity = 'normal' | 'warning' | 'critical';

// vdevSeverity grades a zpool vdev state string.
//
// Decided on the state string alone — never on the READ/WRITE/CKSUM counters.
// Counters are noisy (a single transient error is not a failing drive) and ZFS
// already applies its own judgement before changing a state; second-guessing it
// would put SpinWatch in the business of diagnosing hardware, which it is not.
//
// '' and null are `normal`: a drive with no pool, a probe predating #209, and a
// pool whose status could not be read all arrive that way, and none of them are
// evidence of a problem. An *unrecognised* state is `warning` — zpool's
// vocabulary is stable but not closed, and a state we do not know is worth
// showing rather than silently treating as healthy.
export function vdevSeverity(state: string | null | undefined): VdevSeverity {
	if (!state) return 'normal';
	switch (state.toUpperCase()) {
		case 'ONLINE':
			return 'normal';
		case 'DEGRADED':
			return 'warning';
		case 'FAULTED':
		case 'UNAVAIL':
		case 'REMOVED':
		case 'OFFLINE':
			return 'critical';
		// SpinWatch's own (#287): the pool named a member we could not place, and
		// this drive is a member left without one. Deliberately `warning` rather
		// than falling through as an unknown zpool state — it is a gap in
		// attribution, not a verdict on the hardware.
		case 'UNRESOLVED':
			return 'warning';
		default:
			return 'warning';
	}
}

// What zpool reports about one drive, as the UI receives it.
export type VdevReadingView = {
	state?: string | null;
	note?: string | null;
	read?: number | null;
	write?: number | null;
	cksum?: number | null;
};

// vdevTooltip builds the hover text behind a drive's ZFS state pill: the raw
// state, zpool's own reason for it, and the error counters.
//
// Counters appear only when at least one is non-zero. A drive that faulted for a
// reason other than IO errors reads "0 0 0", and printing that invites the
// reading that nothing is wrong — the state string is the finding, the counters
// are corroboration when there is any.
export function vdevTooltip(v: VdevReadingView): string {
	const state = v.state ?? '';
	const parts = [`zpool: ${state}`];
	if (v.note) parts.push(v.note);
	const read = v.read ?? 0;
	const write = v.write ?? 0;
	const cksum = v.cksum ?? 0;
	if (read || write || cksum) parts.push(`read ${read} · write ${write} · cksum ${cksum}`);
	return parts.join(' — ');
}
