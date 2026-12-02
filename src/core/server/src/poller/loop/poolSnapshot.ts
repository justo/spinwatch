import type { PoolHealth } from '../probe-client';

export type PoolStatusRecord = {
	health: string;
	status_text: string;
	errors_text: string;
	vdevs: unknown[];
};

export type PoolSnapshot = {
	health: Record<string, string>;
	status: Record<string, PoolStatusRecord>;
	// Only the pools read this tick: an unreadable one has no state to act on.
	readable: PoolHealth[];
};

function parseRecord<T>(raw: string | null | undefined): Record<string, T> {
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw) as unknown;
		return parsed && typeof parsed === 'object' ? (parsed as Record<string, T>) : {};
	} catch {
		return {};
	}
}

// An unreadable pool keeps its last stamped state (#615). Dropping it would read
// to the pool_health rule as a pool with nothing to report, clearing a DEGRADED
// alert on the tick zpool status is most likely to struggle.
export function mergePoolSnapshot(
	pools: PoolHealth[],
	previousHealth: string | null | undefined,
	previousStatus: string | null | undefined,
): PoolSnapshot {
	const lastHealth = parseRecord<string>(previousHealth);
	const lastStatus = parseRecord<PoolStatusRecord>(previousStatus);
	const health: Record<string, string> = {};
	const status: Record<string, PoolStatusRecord> = {};
	const readable: PoolHealth[] = [];
	for (const p of pools) {
		if (p.unreadable) {
			const kept = lastHealth[p.name];
			if (kept !== undefined) health[p.name] = kept;
			const keptStatus = lastStatus[p.name];
			if (keptStatus !== undefined) status[p.name] = keptStatus;
			continue;
		}
		readable.push(p);
		health[p.name] = p.health;
		status[p.name] = {
			health: p.health,
			status_text: p.status_text ?? '',
			errors_text: p.errors_text ?? '',
			vdevs: p.vdevs ?? [],
		};
	}
	return { health, status, readable };
}
