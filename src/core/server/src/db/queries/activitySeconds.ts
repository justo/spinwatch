import type { Database } from 'bun:sqlite';
import type { IoSession } from '../index';

const HOUR = 3600;
export const BUSY_WINDOW_SECONDS = 12 * HOUR;

type Bucket = {
	pool: string;
	workload: string;
	hour_start: number;
	is_container: number;
	seconds: Uint8Array;
};

// One bit per observed wall second, shared by every worker under the displayed
// name. Merge once per touched hour in the session transaction so replays are safe.
export function recordActivitySeconds(db: Database, sessions: IoSession[]) {
	const pending = new Map<string, Bucket>();
	for (const s of sessions) {
		if (s.capture_kind !== 'ebpf_activity' || !s.pool || !s.pendingSeconds?.size) continue;
		const workload = s.container_name || s.process_name;
		let bucket: Bucket | undefined;
		for (const second of s.pendingSeconds) {
			const hour = Math.floor(second / HOUR) * HOUR;
			if (bucket?.hour_start !== hour) {
				const key = `${hour}\0${s.pool}\0${workload}`;
				bucket = pending.get(key);
				if (!bucket) {
					const prior = db
						.query<{ seconds: Uint8Array }, [number, string, string]>(
							'SELECT seconds FROM io_activity_seconds WHERE hour_start = ? AND pool = ? AND workload = ?',
						)
						.get(hour, s.pool, workload);
					bucket = {
						pool: s.pool,
						workload,
						hour_start: hour,
						is_container: 0,
						seconds: prior?.seconds ?? new Uint8Array(HOUR / 8),
					};
					pending.set(key, bucket);
				}
				if (s.container_name) bucket.is_container = 1;
			}
			const bit = second - hour;
			bucket.seconds[bit >> 3] = bucket.seconds[bit >> 3]! | (1 << (bit & 7));
		}
	}
	if (!pending.size) return;
	const save = db.query(`
		INSERT INTO io_activity_seconds (hour_start, pool, workload, is_container, seconds)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(hour_start, pool, workload) DO UPDATE SET
			is_container = MAX(is_container, excluded.is_container), seconds = excluded.seconds
	`);
	for (const b of pending.values()) save.run(b.hour_start, b.pool, b.workload, b.is_container, b.seconds);
}

const popcount = new Uint8Array(256);
for (let n = 1; n < 256; n++) popcount[n] = popcount[n >> 1]! + (n & 1);

// Clip the boundary bytes as well as whole hours. The alert window is [from, to).
function count(bucket: Bucket, from: number, to: number): number {
	const start = Math.max(0, from - bucket.hour_start);
	const end = Math.min(HOUR, to - bucket.hour_start);
	if (end <= start) return 0;
	let total = 0;
	for (let i = start >> 3; i <= (end - 1) >> 3; i++) {
		const lo = Math.max(0, start - i * 8);
		const hi = Math.min(8, end - i * 8);
		total += popcount[bucket.seconds[i]! & ((1 << hi) - (1 << lo))]!;
	}
	return total;
}

export type BusyIdentity = {
	pool: string;
	identity: string;
	isContainer: boolean;
	seconds: number;
	lowerBound?: boolean;
};

type Legacy = {
	pool: string;
	workload: string;
	is_container: number;
	started_at: number;
	ended_at: number;
	active_seconds: number;
};

export function busyIdentities(db: Database, from: number, to: number): BusyIdentity[] {
	const totals = new Map<string, { item: BusyIdentity; hours: Bucket[]; end: number }>();
	function group(row: Bucket | Legacy) {
		const key = `${row.pool}\0${row.workload}`;
		let g = totals.get(key);
		if (!g) {
			g = { item: { pool: row.pool, identity: row.workload, isContainer: false, seconds: 0 }, hours: [], end: from };
			totals.set(key, g);
		}
		if (row.is_container) g.item.isContainer = true;
		return g;
	}
	const buckets = db
		.query<Bucket, [number, number]>(`
		SELECT * FROM io_activity_seconds WHERE hour_start > ? AND hour_start < ?
	`)
		.all(from - HOUR, to);
	for (const row of buckets) {
		const seconds = count(row, from, to);
		if (!seconds) continue;
		const g = group(row);
		g.hours.push(row);
		g.item.seconds += seconds;
	}
	// Before schema 38 only totals survived. In each disjoint portion of the
	// window subtract every second that could be outside it or already counted.
	// This keeps dense runs exact and never assumes where sparse calls landed.
	const legacy = db
		.query<Legacy, [number, number]>(`
		SELECT pool, COALESCE(NULLIF(container_name, ''), process_name) AS workload,
		       container_name != '' AS is_container, started_at, ended_at, active_seconds
		  FROM io_sessions
		 WHERE capture_kind = 'ebpf_activity' AND exact_activity = 0 AND pool != ''
		   AND ended_at >= ? AND started_at < ? AND active_seconds > 0
		 ORDER BY started_at, active_seconds DESC
	`)
		.all(from, to);
	for (const row of legacy) {
		const g = group(row);
		const start = Math.max(g.end, row.started_at);
		const end = Math.min(row.ended_at + 1, to);
		const duration = row.ended_at + 1 - row.started_at;
		const idle = Math.max(0, duration - row.active_seconds);
		const overlap = g.hours.reduce((n, h) => n + count(h, start, end), 0);
		if (idle && (end - start < duration || overlap)) g.item.lowerBound = true;
		g.item.seconds += Math.max(0, end - start - idle - overlap);
		g.end = Math.max(g.end, end);
	}
	return [...totals.values()].map(g => g.item).filter(item => item.seconds > 0);
}
