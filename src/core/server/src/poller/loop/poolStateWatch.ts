import type { PoolHealth } from '../probe-client';

// Health and each leaf's state only: error counters climb through a whole
// resilver, and re-running the alert pass for every increment buys nothing.
function fingerprint(pools: PoolHealth[]): string {
	return JSON.stringify(
		pools
			.map(p => [p.name, p.health, (p.vdevs ?? []).map(v => `${v.device}=${v.state}`).sort()] as const)
			.sort(([a], [b]) => a.localeCompare(b)),
	);
}

// Calls onChange when a pool's or a member's state moved since the previous
// tick, so the alert pass runs now rather than up to a poll interval later (#339).
export function createPoolStateWatch(onChange: () => void): (pools: PoolHealth[]) => void {
	let last: string | null = null;
	return pools => {
		const next = fingerprint(pools);
		const changed = last !== null && next !== last;
		last = next;
		if (changed) onChange();
	};
}
