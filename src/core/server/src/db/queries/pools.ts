import type { Database } from 'bun:sqlite';
import { isUnresolvedPath, openPoolMembers, parentDevice } from '../../poller/vdevState';

// One pool's ZFS state as the browser sees it.
export type PoolStatusRow = {
	name: string;
	health: string;
	/** zpool's `status:` paragraph — its explanation when something is wrong. */
	status_text: string;
	/** The trailing `errors:` line ("No known data errors"). */
	errors_text: string;
	/** Members the probe reports as SSDs, counted by role (#310). They are never monitored. */
	unmonitored_ssds: { class: string; count: number }[];
};

// One pool leaf as the poll loop stamps it, whole-disk device and all.
export type PoolLeaf = {
	device: string;
	unresolved: boolean;
	// Null from a probe predating #310 (no class) or the vdev field (no group).
	class: string | null;
	group: string | null;
	rotational: boolean | null;
};

function readSnapshot(db: Database): Record<string, Record<string, unknown>> {
	const row = db.prepare("SELECT value FROM config WHERE key = 'pool_status'").get() as { value: string } | null;
	if (!row) return {};
	try {
		const parsed = JSON.parse(row.value) as unknown;
		return parsed && typeof parsed === 'object' ? (parsed as Record<string, Record<string, unknown>>) : {};
	} catch {
		return {};
	}
}

function leavesOf(rec: Record<string, unknown> | null): PoolLeaf[] {
	const vdevs = rec?.vdevs;
	if (!Array.isArray(vdevs)) return [];
	const out: PoolLeaf[] = [];
	for (const v of vdevs as Record<string, unknown>[]) {
		if (typeof v?.device !== 'string' || !v.device) continue;
		out.push({
			device: parentDevice(v.device),
			unresolved: isUnresolvedPath(v.device),
			class: typeof v.class === 'string' && v.class ? v.class : null,
			group: typeof v.group === 'string' ? v.group : null,
			rotational: typeof v.rotational === 'boolean' ? v.rotational : null,
		});
	}
	return out;
}

// Pools the last `/pools` snapshot says hold a zvol (#677).
export function poolsWithZvols(db: Database): Set<string> {
	return new Set(
		Object.entries(readSnapshot(db))
			.filter(([, rec]) => rec?.has_zvols === true)
			.map(([pool]) => pool),
	);
}

// Every pool's leaves from the last `/pools` snapshot, keyed by pool.
export function poolLeaves(db: Database): Map<string, PoolLeaf[]> {
	return new Map(Object.entries(readSnapshot(db)).map(([pool, rec]) => [pool, leavesOf(rec)]));
}

// Each open member's leaf, keyed `pool\0device`. A member whose leaf zpool names by
// a path that no longer resolves gets it by vdevReadingsByDisk's one-to-one rule (#287).
export function memberLeaves(db: Database): Map<string, PoolLeaf> {
	return assignLeaves(poolLeaves(db), openPoolMembers(db));
}

type PlaceableLeaf = Pick<PoolLeaf, 'device' | 'unresolved' | 'class'>;

export function assignLeaves<L extends PlaceableLeaf>(
	leaves: Map<string, L[]>,
	members: readonly { pool: string; device: string }[],
): Map<string, L> {
	const byPool = new Map<string, string[]>();
	for (const m of members) byPool.set(m.pool, [...(byPool.get(m.pool) ?? []), m.device]);
	const out = new Map<string, L>();
	for (const [pool, devices] of byPool) {
		const list = leaves.get(pool) ?? [];
		const orphans = devices.filter(device => {
			const leaf = list.find(l => !l.unresolved && l.device === device);
			if (leaf) out.set(`${pool}\0${device}`, leaf);
			return !leaf;
		});
		const unplaceable = list.filter(l => l.unresolved);
		// Only a data leaf: an unresolved cache or log leaf may be an SSD, which has no membership.
		const leaf = unplaceable.length === 1 ? unplaceable[0]! : null;
		if (orphans.length === 1 && leaf && (leaf.class ?? 'data') === 'data') out.set(`${pool}\0${orphans[0]}`, leaf);
	}
	return out;
}

// Only a leaf the probe says does not spin counts: an unknown one is left out
// rather than guessed from a missing membership.
// One count per disk and role: two partitions of one SSD are one SSD.
function countSsds(leaves: PoolLeaf[]): { class: string; count: number }[] {
	const disks = new Map<string, Set<string>>();
	for (const l of leaves) {
		if (l.rotational !== false) continue;
		const cls = l.class ?? 'data';
		disks.set(cls, (disks.get(cls) ?? new Set()).add(l.device));
	}
	return [...disks].map(([cls, devices]) => ({ class: cls, count: devices.size }));
}

// listPoolStatus reads the snapshot the poll loop stamps into `pool_status`,
// oldest contract first: a missing or malformed key yields an empty list rather
// than an error, because "the probe has not answered yet" is a normal state on a
// fresh install and not something to fail a page render over.
export function listPoolStatus(db: Database): PoolStatusRow[] {
	const out: PoolStatusRow[] = [];
	for (const [name, v] of Object.entries(readSnapshot(db))) {
		const rec = (v ?? {}) as Record<string, unknown>;
		out.push({
			name,
			health: typeof rec.health === 'string' ? rec.health : '',
			status_text: typeof rec.status_text === 'string' ? rec.status_text : '',
			errors_text: typeof rec.errors_text === 'string' ? rec.errors_text : '',
			unmonitored_ssds: countSsds(leavesOf(rec)),
		});
	}
	out.sort((a, b) => a.name.localeCompare(b.name));
	return out;
}
