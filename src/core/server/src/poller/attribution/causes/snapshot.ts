import type { ZfsSnapshotBatch } from '../../probe-client';
import type { WakeAttribution } from '../../../db';
import { causeScore } from '../stages/score';

// Snapshot creation and destruction from the probe's zevent follower (#338).
// Source 'zfs' so the cause page and schedule matcher treat them like the other
// kernel-side causes; there are no maintenance spans of these kinds to join.

export const SNAPSHOT_OP_LABEL: Record<ZfsSnapshotBatch['op'], string> = {
	create: 'ZFS snapshot',
	destroy: 'ZFS snapshot destroy',
};

export const SNAPSHOT_OP_GUIDANCE: Record<ZfsSnapshotBatch['op'], string> = {
	create: 'zfs-snapshot',
	destroy: 'zfs-snapshot-destroy',
};

const DETAIL_NAMES = 3;
// The probe's maxBatchNames: a batch holding this many may have dropped more.
const PROBE_NAME_CAP = 8;

function commonDataset(a: string, b: string): string {
	const as = a.split('/');
	const bs = b.split('/');
	let n = 0;
	while (n < as.length && n < bs.length && as[n] === bs[n]) n++;
	return as.slice(0, n).join('/');
}

// One attribution per operation: a recursive snapshot, a retention prune and
// the probe's own batching are all one cause to a reader.
export function buildSnapshotAttributions(
	batches: ZfsSnapshotBatch[],
	wakeAt: Date,
	pool: string | null,
	windowSeconds?: number,
): WakeAttribution[] {
	if (!batches || batches.length === 0) return [];
	const wakeUnix = Math.floor(wakeAt.getTime() / 1000);

	type Agg = { first: number; last: number; count: number; dataset: string; names: string[]; truncated: boolean };
	const byOp = new Map<ZfsSnapshotBatch['op'], Agg>();
	for (const b of batches) {
		if (!(b.op in SNAPSHOT_OP_LABEL)) continue;
		const first = Math.floor(new Date(b.start).getTime() / 1000);
		const last = Math.floor(new Date(b.end).getTime() / 1000);
		const truncated = b.names.length >= PROBE_NAME_CAP && b.count > b.names.length;
		const g = byOp.get(b.op);
		if (!g) {
			byOp.set(b.op, { first, last, count: b.count, dataset: b.dataset, names: [...b.names], truncated });
			continue;
		}
		g.truncated ||= truncated;
		g.first = Math.min(g.first, first);
		g.last = Math.max(g.last, last);
		g.count += b.count;
		g.dataset = commonDataset(g.dataset, b.dataset);
		for (const name of b.names) if (!g.names.includes(name)) g.names.push(name);
	}

	return [...byOp].map(([op, g]) => ({
		process_name: SNAPSHOT_OP_LABEL[op],
		pid: null,
		container_id: null,
		container_name: null,
		pool,
		source: 'zfs' as const,
		read_count: 0,
		write_count: 0,
		first_event_at: g.first,
		last_event_at: g.last,
		confidence: g.first <= wakeUnix ? ('high' as const) : ('low' as const),
		dataset: g.dataset || null,
		...(windowSeconds === undefined ? {} : { score: causeScore(g.first, g.last, wakeUnix, windowSeconds) }),
		detail: snapshotDetail(g.count, g.dataset, g.names, g.truncated),
	}));
}

function snapshotDetail(count: number, dataset: string, names: string[], truncated: boolean): string {
	const what = count === 1 ? `1 snapshot of ${dataset}` : `${count} snapshots under ${dataset}`;
	const shown = names.slice(0, DETAIL_NAMES).map(n => `@${n}`);
	const hidden = names.length - DETAIL_NAMES;
	const more = truncated ? ` +${Math.max(hidden, 0)} or more` : hidden > 0 ? ` +${hidden}` : '';
	return `${what} · ${shown.join(', ')}${more}`;
}
