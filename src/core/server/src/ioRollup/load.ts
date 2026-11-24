import type { Database } from 'bun:sqlite';
import type { DriveIo, DriveIoProcess } from '@spinwatch/shared';
import { HOUR, procKey } from './rollup';

export const TOP_PROCESSES = 10;

function binOf(edges: number[], t: number): number {
	let lo = 0;
	let hi = edges.length - 1;
	if (t < edges[0]! || t >= edges[hi]!) return -1;
	while (hi - lo > 1) {
		const mid = (lo + hi) >> 1;
		if (edges[mid]! <= t) lo = mid;
		else hi = mid;
	}
	return lo;
}

export function driveIo(db: Database, diskId: number, edges: number[], top = TOP_PROCESSES): DriveIo | null {
	const disk = db.prepare('SELECT id FROM disks WHERE id = ?').get(diskId);
	if (!disk) return null;
	const pool =
		(
			db
				.prepare("SELECT NULLIF(pool, '') AS pool FROM pool_memberships WHERE disk_id = ? AND left_at IS NULL")
				.get(diskId) as { pool: string | null } | null
		)?.pool ?? null;
	const from = edges[0]!;
	const to = edges[edges.length - 1]!;
	const nBins = edges.length - 1;
	const procs = new Map<string, DriveIoProcess & { nameAt: number }>();
	const proc = (key: string, name: string, identityId: number | null) => {
		let p = procs.get(key);
		if (!p) {
			p = {
				key,
				name,
				identity_id: identityId,
				active_seconds: 0,
				reads: 0,
				writes: 0,
				sessions: 0,
				wakes: 0,
				last_seen: null,
				bins: new Array(nBins).fill(0),
				nameAt: 0,
			};
			procs.set(key, p);
		}
		return p;
	};

	if (pool) {
		const rows = db
			.prepare(
				`SELECT hour_start, proc_key, identity_id, process_name, active_seconds, read_count, write_count, sessions, last_at
           FROM io_rollup_hourly WHERE pool = ? AND hour_start >= ? AND hour_start < ?`,
			)
			.iterate(pool, Math.floor(from / HOUR) * HOUR, to) as Iterable<{
			hour_start: number;
			proc_key: string;
			identity_id: number | null;
			process_name: string;
			active_seconds: number;
			read_count: number;
			write_count: number;
			sessions: number;
			last_at: number;
		}>;
		for (const r of rows) {
			const p = proc(r.proc_key, r.process_name, r.identity_id);
			// The newest hour names the process: an identity's display name can change.
			if (r.hour_start >= p.nameAt) {
				p.name = r.process_name;
				p.nameAt = r.hour_start;
			}
			// An hour straddling either end of the range counts only its share inside.
			const share = (Math.min(r.hour_start + HOUR, to) - Math.max(r.hour_start, from)) / HOUR;
			if (share <= 0) continue;
			const active = r.active_seconds * share;
			p.active_seconds += active;
			p.reads += r.read_count * share;
			p.writes += r.write_count * share;
			if (r.hour_start >= from) p.sessions += r.sessions;
			if (r.last_at > 0) p.last_seen = Math.max(p.last_seen ?? 0, r.last_at);
			const b = binOf(edges, Math.max(r.hour_start, from));
			if (b >= 0) p.bins[b]! += active;
		}
	}

	// ZFS maintenance is recorded as spans, not sessions: a scrub reads the whole
	// pool, so it counts as IO for as long as it ran.
	if (pool) {
		const spans = db
			.prepare(
				`SELECT kind, started_at, COALESCE(ended_at, last_seen_at) AS ended_at FROM maintenance_spans
          WHERE pool = ? AND started_at < ? AND COALESCE(ended_at, last_seen_at) >= ?`,
			)
			.all(pool, to, from) as { kind: string; started_at: number; ended_at: number }[];
		for (const m of spans) {
			const name = `ZFS ${m.kind}`;
			const p = proc(procKey(null, name), name, null);
			p.sessions++;
			p.last_seen = Math.max(p.last_seen ?? 0, m.ended_at);
			for (let b = 0; b < nBins; b++) {
				const ov = Math.min(m.ended_at, edges[b + 1]!) - Math.max(m.started_at, edges[b]!);
				if (ov <= 0) continue;
				p.bins[b]! += ov;
				p.active_seconds += ov;
			}
		}
	}

	const wakes = db
		.prepare(
			`SELECT we.woken_at AS at, wa.identity_id, wa.process_name
         FROM wake_event_disks wed
         JOIN wake_events we ON we.id = wed.wake_event_id
         LEFT JOIN wake_attributions wa ON wa.wake_event_id = we.id AND wa.is_primary = 1
        WHERE wed.disk_id = ? AND we.woken_at >= ? AND we.woken_at < ?`,
		)
		.iterate(diskId, from, to) as Iterable<{ at: number; identity_id: number | null; process_name: string | null }>;
	for (const w of wakes) {
		const name = w.process_name ?? 'unattributed';
		const p = proc(procKey(w.identity_id, name), name, w.identity_id);
		p.wakes++;
		p.last_seen = Math.max(p.last_seen ?? 0, w.at);
	}

	const ranked = [...procs.values()]
		.map(({ nameAt: _, ...p }) => ({
			...p,
			active_seconds: Math.round(p.active_seconds),
			reads: Math.round(p.reads),
			writes: Math.round(p.writes),
			bins: p.bins.map(Math.round),
		}))
		.sort((a, b) => b.wakes - a.wakes || b.active_seconds - a.active_seconds || a.name.localeCompare(b.name));
	const rest = ranked.slice(top);
	return {
		pool,
		from,
		to,
		edges,
		processes: ranked.slice(0, top),
		others: rest.length
			? {
					processes: rest.length,
					active_seconds: rest.reduce((s, p) => s + p.active_seconds, 0),
					wakes: rest.reduce((s, p) => s + p.wakes, 0),
				}
			: null,
	};
}
