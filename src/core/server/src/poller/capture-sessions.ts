import type { IoSession } from '../db';
import { identityHash } from '../db/identities';
import {
	captureActor,
	gapAffects,
	hasTxg,
	readCaptureTxgs,
	txgKey,
	validCaptureRow,
	writeBearingTxgs,
} from './attribution/ebpf';
import type { CaptureStream, IoCaptureGap, IoCaptureResult, IoCaptureRow, ProbeClient } from './probe-client';
import type { PoolGroup } from './sessions';

const SECOND = 1_000;
const TXG_JOIN_RETENTION_MS = 300 * SECOND;

const ROW_STREAM: Partial<Record<IoCaptureRow['kind'], CaptureStream>> = {
	activity: 'activity',
	disk_read: 'disk_reads',
	txg_sync: 'txg_syncs',
	txg_writer: 'txg_writers',
};

function observedSeconds(row: IoCaptureRow, gaps: IoCaptureGap[], stream: CaptureStream): number[] {
	return [
		...new Set(
			[row.first_ms, row.last_ms]
				.filter(ms => !gaps.some(g => g.from_ms <= ms && ms <= g.to_ms && gapAffects(g, stream, row.pool)))
				.map(ms => Math.floor(ms / SECOND)),
		),
	];
}

// A joined write is already gap-checked at its sync and writer times, so it keeps its flush second.
export function buildCaptureGroups(rows: IoCaptureRow[], gaps: IoCaptureGap[]): PoolGroup[] {
	const groups = new Map<string, PoolGroup>();
	for (const row of rows) {
		const op = row.op;
		const stream = ROW_STREAM[row.kind];
		if ((op !== 'read' && op !== 'write') || !stream || !validCaptureRow(row)) continue;
		const seconds =
			row.kind === 'txg_writer' ? [Math.floor(row.first_ms / SECOND)] : observedSeconds(row, gaps, stream);
		if (seconds.length === 0) continue;
		const actor = captureActor(row, op);
		if (!actor) continue;
		const key = JSON.stringify([row.pool, identityHash(actor.identity)]);
		const g = groups.get(key) ?? {
			...actor,
			dataset: null,
			pool: row.pool,
			readCount: 0,
			writeCount: 0,
			firstUnix: Infinity,
			lastUnix: -Infinity,
			seconds: new Set<number>(),
		};
		g.firstUnix = Math.min(g.firstUnix, ...seconds);
		g.lastUnix = Math.max(g.lastUnix, ...seconds);
		for (const second of seconds) g.seconds.add(second);
		if (row.kind === 'activity' && actor.dataset) {
			const datasets = (g.datasets ??= new Map<string, number>());
			const last = Math.max(...seconds);
			datasets.set(actor.dataset, Math.max(datasets.get(actor.dataset) ?? last, last));
		}
		const count = row.count ?? 1;
		if (op === 'read') g.readCount += count;
		else g.writeCount += count;
		groups.set(key, g);
	}
	return [...groups.values()];
}

// Closed contiguous runs make overlap queries count only seconds actually
// observed. Late writer joins may overlap an earlier drain and are unioned at read time.
// A run's read or write count is its seconds, which keeps reads and writer flushes apart for coverage.
export function physicalSessions(groups: PoolGroup[], op: 'read' | 'write' = 'read'): IoSession[] {
	const out: IoSession[] = [];
	const count = op === 'read' ? 'read_count' : 'write_count';
	for (const g of groups) {
		let run: IoSession | undefined;
		for (const second of [...g.seconds].sort((a, b) => a - b)) {
			if (run && second === run.ended_at + 1) {
				run.ended_at = second;
				run.active_seconds++;
				run[count]++;
			} else {
				run = {
					id: null,
					pool: g.pool,
					dataset: null,
					process_name: g.process_name,
					container_id: g.container_id,
					container_name: g.container_name,
					started_at: second,
					ended_at: second,
					active_seconds: 1,
					read_count: op === 'read' ? 1 : 0,
					write_count: op === 'write' ? 1 : 0,
					sample_count: 1,
					open: false,
					capture_kind: 'ebpf_io',
					identity: g.identity,
				};
				out.push(run);
			}
		}
	}
	return out;
}

type PendingTxg = { sync?: IoCaptureRow; writers: IoCaptureRow[]; lastMs: number; wrote?: boolean };

export class CaptureSessions {
	private readonly txgs = new Map<string, PendingTxg>();

	async ingest(
		feed: IoCaptureResult,
		probe: ProbeClient,
		signal: AbortSignal,
		onKstat: (error?: unknown) => void,
	): Promise<IoSession[]> {
		const rows: IoCaptureRow[] = [];
		for (const row of feed.rows) {
			if (!validCaptureRow(row)) continue;
			if (row.kind === 'disk_read') {
				rows.push({ ...row, op: 'read' });
			} else if (hasTxg(row) && (row.kind === 'txg_sync' || (row.kind === 'txg_writer' && row.verified === true))) {
				const key = txgKey(row.pool, row.txg);
				const pending = this.txgs.get(key) ?? { lastMs: 0, writers: [] };
				pending.lastMs = Math.max(pending.lastMs, row.last_ms);
				// A gap means rows may be missing; it never invalidates a writer whose TXG was verified.
				if (row.kind === 'txg_writer') pending.writers.push(row);
				else if (observedSeconds(row, feed.gaps, 'txg_syncs').length > 0) pending.sync = row;
				this.txgs.set(key, pending);
			}
		}
		// A drop is reported by the drain that notices it, which can be after the rows it overlaps.
		for (const pending of this.txgs.values()) {
			if (pending.sync && observedSeconds(pending.sync, feed.gaps, 'txg_syncs').length === 0) pending.sync = undefined;
		}
		const syncs = [...this.txgs.values()].flatMap(p => (p.sync && p.writers.length > 0 && !p.wrote ? [p.sync] : []));
		try {
			const written = writeBearingTxgs(await readCaptureTxgs(probe, syncs, signal));
			if (syncs.length > 0) onKstat();
			for (const sync of syncs) {
				const key = txgKey(sync.pool, sync.txg!);
				if (written.has(key)) this.txgs.get(key)!.wrote = true;
			}
		} catch (e) {
			onKstat(e);
		}
		for (const [key, pending] of this.txgs) {
			if (pending.wrote && pending.sync) {
				const at = pending.sync.first_ms;
				rows.push(...pending.writers.map(row => ({ ...row, op: 'write' as const, first_ms: at, last_ms: at })));
				pending.writers = [];
			}
			if (pending.lastMs < feed.through_ms - TXG_JOIN_RETENTION_MS) this.txgs.delete(key);
		}
		return (['read', 'write'] as const).flatMap(op =>
			physicalSessions(
				buildCaptureGroups(
					rows.filter(row => row.op === op),
					feed.gaps,
				),
				op,
			),
		);
	}
}
