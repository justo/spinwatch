import type { Database } from 'bun:sqlite';
import { matchSpec } from '@spinwatch/hdddb';
import { assignLeaves } from '../db/queries/pools';
import { isUnresolvedPath, parentDevice } from '../poller/vdevState';
import type { DiagnosticAlias } from './aliases';

const LIMIT = 256;
const SNAPSHOT_LIMIT = 1_000_000;
export const DRIVE_ENUMS = [
	'ONLINE',
	'DEGRADED',
	'FAULTED',
	'OFFLINE',
	'UNAVAIL',
	'REMOVED',
	'UNRESOLVED',
	'spinning',
	'low_power',
	'sleep',
	'unreadable',
	'unsupported',
	'data',
	'log',
	'cache',
	'spare',
	'special',
	'dedup',
	'mirror',
	'raidz',
	'missing',
	'available',
	'invalid',
	'too_large',
] as const;
const STATES = new Set(['ONLINE', 'DEGRADED', 'FAULTED', 'OFFLINE', 'UNAVAIL', 'REMOVED', 'UNRESOLVED']);
const TIERS = new Set(['spinning', 'low_power', 'sleep', 'unreadable', 'unsupported']);
const ROLES = new Set(['data', 'log', 'cache', 'spare', 'special', 'dedup']);

type DiskRow = {
	id: number;
	model: string | null;
	pool: string | null;
	device: string | null;
	last_seen_at: number | null;
	vdev_state: string;
	vdev_read: number;
	vdev_write: number;
	vdev_cksum: number;
	tier: string | null;
	state_at: number | null;
};

type Leaf = {
	device: string;
	class?: unknown;
	group?: unknown;
	rotational?: unknown;
	state?: unknown;
	read?: unknown;
	write?: unknown;
	cksum?: unknown;
};

function safeState(value: unknown): string | null {
	return typeof value === 'string' && STATES.has(value) ? value : null;
}
function count(value: unknown): number | null {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function ageMinutes(value: unknown, now: number): number | null {
	const timestamp = count(value);
	return timestamp !== null && Number.isSafeInteger(now) && timestamp <= now
		? Math.floor((now - timestamp) / 60)
		: null;
}

// dRAID is left out until a zpool status capture shows its group names.
function groupKind(value: unknown): 'mirror' | 'raidz' | null {
	if (typeof value !== 'string') return null;
	if (/^mirror-\d+$/.test(value)) return 'mirror';
	if (/^raidz[123]-\d+$/.test(value)) return 'raidz';
	return null;
}
export function collectDiagnosticDrives(db: Database, alias: DiagnosticAlias, now: number) {
	const rows = db
		.prepare(`SELECT d.id, d.model, m.pool, m.device, d.last_seen_at,
   d.vdev_state, d.vdev_read, d.vdev_write, d.vdev_cksum,
   (SELECT tier FROM disk_states s WHERE s.disk_id = d.id AND typeof(recorded_at) IN ('integer', 'real') ORDER BY recorded_at DESC, id DESC LIMIT 1) AS tier,
   (SELECT recorded_at FROM disk_states s WHERE s.disk_id = d.id AND typeof(recorded_at) IN ('integer', 'real') ORDER BY recorded_at DESC, id DESC LIMIT 1) AS state_at
   FROM disks d LEFT JOIN pool_memberships m ON m.disk_id = d.id AND m.left_at IS NULL
   ORDER BY (m.id IS NULL), d.id LIMIT ?`)
		.all(LIMIT + 1) as DiskRow[];
	const disks = rows.slice(0, LIMIT);
	const row = db.prepare("SELECT value FROM config WHERE key = 'pool_status'").get() as { value: string } | null;
	let snapshot: Record<string, unknown> = {};
	let snapshotTruncated = false;
	let topologyStatus: 'missing' | 'available' | 'invalid' | 'too_large' = row ? 'invalid' : 'missing';
	if (row?.value) {
		if (row.value.length > SNAPSHOT_LIMIT) {
			snapshotTruncated = true;
			topologyStatus = 'too_large';
		} else {
			try {
				const parsed: unknown = JSON.parse(row.value);
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
					snapshot = parsed as Record<string, unknown>;
					topologyStatus = 'available';
				}
			} catch {
				/* An unavailable snapshot is not topology. */
			}
		}
	}
	const entries = Object.entries(snapshot);
	const parsed = entries.map(([pool, raw]) => {
		const rec = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
		const vdevs = Array.isArray(rec.vdevs) ? rec.vdevs : [];
		const leaves = vdevs.flatMap((item: unknown) => {
			if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
			const leaf = item as Leaf;
			if (typeof leaf.device !== 'string' || !leaf.device) return [];
			const cls = typeof leaf.class === 'string' && leaf.class ? leaf.class : null;
			return [{ raw: leaf, device: parentDevice(leaf.device), unresolved: isUnresolvedPath(leaf.device), class: cls }];
		});
		return { pool, health: rec.health, leaves };
	});
	const members = db
		.prepare("SELECT pool, device, disk_id FROM pool_memberships WHERE left_at IS NULL AND pool != ''")
		.all() as { pool: string; device: string; disk_id: number }[];
	const diskByMember = new Map(members.map(m => [`${m.pool}\0${m.device}`, m.disk_id]));
	const diskByLeaf = new Map(
		[...assignLeaves(new Map(parsed.map(p => [p.pool, p.leaves])), members)].map(([key, leaf]) => [
			leaf,
			diskByMember.get(key),
		]),
	);
	let leafBudget = LIMIT;
	const shown = parsed.slice(0, LIMIT).map(pool => {
		const leaves = pool.leaves.slice(0, leafBudget);
		leafBudget -= leaves.length;
		if (leaves.length < pool.leaves.length) snapshotTruncated = true;
		return { ...pool, leaves };
	});
	const pools = shown.map(({ pool, health, leaves }) => ({
		id: alias('pool', pool),
		health: safeState(health),
		leaves: leaves.map(leaf => {
			const { raw } = leaf;
			const disk = diskByLeaf.get(leaf);
			return {
				id: alias('leaf', `${pool}\0${raw.device}`),
				disk: disk === undefined ? null : alias('disk', disk),
				group: typeof raw.group === 'string' && raw.group ? alias('group', `${pool}\0${raw.group}`) : null,
				group_kind: groupKind(raw.group),
				role: leaf.class && ROLES.has(leaf.class) ? leaf.class : null,
				rotational: typeof raw.rotational === 'boolean' ? raw.rotational : null,
				state: safeState(raw.state),
				read_errors: count(raw.read),
				write_errors: count(raw.write),
				checksum_errors: count(raw.cksum),
			};
		}),
	}));
	return {
		disks: disks.map(d => {
			const spec = matchSpec(d.model);
			return {
				id: alias('disk', d.id),
				pool: d.pool ? alias('pool', d.pool) : null,
				active: d.device !== null,
				model_present: !!d.model,
				catalog_spec: d.model && spec.match !== '.*' ? spec.name : null,
				last_seen_age_minutes: ageMinutes(d.last_seen_at, now),
				tier: d.tier && TIERS.has(d.tier) ? d.tier : null,
				state_age_minutes: ageMinutes(d.state_at, now),
				vdev_state: safeState(d.vdev_state),
				read_errors: count(d.vdev_read),
				write_errors: count(d.vdev_write),
				checksum_errors: count(d.vdev_cksum),
			};
		}),
		topology_status: topologyStatus,
		pools,
		truncated: rows.length > LIMIT || entries.length > LIMIT || snapshotTruncated,
	};
}
