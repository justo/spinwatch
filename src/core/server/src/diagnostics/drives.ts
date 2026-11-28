import type { Database } from 'bun:sqlite';
import { matchSpec } from '@spinwatch/hdddb';
import { isUnresolvedPath, parentDevice } from '../poller/vdevState';
import type { DiagnosticAlias } from './aliases';

const LIMIT = 256;
const SNAPSHOT_LIMIT = 1_000_000;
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

function groupKind(value: unknown): 'mirror' | 'raidz' | 'draid' | null {
	if (typeof value !== 'string') return null;
	if (/^mirror-\d+$/.test(value)) return 'mirror';
	if (/^raidz[123]-\d+$/.test(value)) return 'raidz';
	if (/^draid[123](?::\d+[dcs])*\-\d+$/.test(value)) return 'draid';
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
	const leafBudget = { remaining: LIMIT };
	const pools = entries.slice(0, LIMIT).map(([pool, raw]) => {
		const rec = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
		const vdevs = Array.isArray(rec.vdevs) ? rec.vdevs : [];
		const selected = vdevs.slice(0, leafBudget.remaining);
		leafBudget.remaining -= selected.length;
		if (selected.length < vdevs.length) snapshotTruncated = true;
		const leaves = selected.flatMap((item: unknown) => {
			if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
			const leaf = item as Leaf;
			if (typeof leaf.device !== 'string' || !leaf.device) return [];
			const normalized = parentDevice(leaf.device);
			const direct = !isUnresolvedPath(leaf.device)
				? disks.find(d => d.pool === pool && d.device === normalized)
				: undefined;
			const role = typeof leaf.class === 'string' && ROLES.has(leaf.class) ? leaf.class : null;
			return [
				{
					id: alias('leaf', `${pool}\0${normalized}`),
					disk: direct ? alias('disk', direct.id) : null,
					group: typeof leaf.group === 'string' && leaf.group ? alias('group', `${pool}\0${leaf.group}`) : null,
					group_kind: groupKind(leaf.group),
					role,
					rotational: typeof leaf.rotational === 'boolean' ? leaf.rotational : null,
					state: safeState(leaf.state),
					read_errors: count(leaf.read),
					write_errors: count(leaf.write),
					checksum_errors: count(leaf.cksum),
				},
			];
		});
		return { id: alias('pool', pool), health: safeState(rec.health), leaves };
	});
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
