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

export function driveIo(
	db: Database,
	diskId: number,
	edges: number[],
	top = TOP_PROCESSES,
	now = Math.floor(Date.now() / 1000),
): DriveIo | null {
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

	const membershipRows = db
		.prepare(`
      SELECT pool, MAX(joined_at, ?2) AS "from", MIN(COALESCE(left_at, ?3), ?3) AS "to"
        FROM pool_memberships
       WHERE disk_id = ?1 AND pool != '' AND joined_at < ?3 AND (left_at IS NULL OR left_at > MAX(joined_at, ?2))
       ORDER BY joined_at, id`)
		.all(diskId, from, to) as { pool: string; from: number; to: number }[];
	const memberships: typeof membershipRows = [];
	for (const row of membershipRows) {
		const previous = memberships.at(-1);
		if (previous?.pool === row.pool && previous.to === row.from) previous.to = row.to;
		else memberships.push(row);
	}
	const hours = db.prepare(`
      SELECT hour_start, proc_key, identity_id, process_name, active_seconds, legacy_seconds, read_count, write_count,
             sessions, last_at
        FROM io_rollup_hourly WHERE pool = ? AND hour_start >= ? AND hour_start < ?`);
	let captured = 0;
	let legacy = 0;
	const spans = db.prepare(`
      SELECT kind, started_at, COALESCE(ended_at, last_seen_at) AS ended_at
        FROM maintenance_spans
       WHERE pool = ? AND started_at < ? AND COALESCE(ended_at, last_seen_at) > ?`);
	for (const membership of memberships) {
		const firstHour = Math.floor(membership.from / HOUR) * HOUR;
		const rows = hours.iterate(membership.pool, firstHour, membership.to) as Iterable<{
			hour_start: number;
			proc_key: string;
			identity_id: number | null;
			process_name: string;
			active_seconds: number;
			legacy_seconds: number;
			read_count: number;
			write_count: number;
			sessions: number;
			last_at: number;
		}>;
		for (const r of rows) {
			// The current hour holds only the IO up to now, so it spreads over that much.
			const span = Math.max(1, Math.min(HOUR, now - r.hour_start));
			const start = Math.max(r.hour_start, membership.from);
			const stop = Math.min(r.hour_start + span, membership.to);
			if (stop <= start || r.last_at < start) continue;
			const p = proc(r.proc_key, r.process_name, r.identity_id);
			if (r.last_at >= p.nameAt) {
				p.name = r.process_name;
				p.nameAt = r.last_at;
			}
			const share = (stop - start) / span;
			p.active_seconds += r.active_seconds * share;
			captured += r.active_seconds * share;
			legacy += r.legacy_seconds * share;
			p.reads += r.read_count * share;
			p.writes += r.write_count * share;
			if (r.hour_start >= membership.from) p.sessions += r.sessions;
			p.last_seen = Math.max(p.last_seen ?? 0, Math.min(r.last_at, stop));
			for (let b = binOf(edges, start); b < nBins && edges[b]! < stop; b++) {
				const seconds = Math.min(stop, edges[b + 1]!) - Math.max(start, edges[b]!);
				p.bins[b]! += (r.active_seconds * seconds) / span;
			}
		}

		for (const m of spans.iterate(membership.pool, membership.to, membership.from) as Iterable<{
			kind: string;
			started_at: number;
			ended_at: number;
		}>) {
			const start = Math.max(m.started_at, membership.from);
			const stop = Math.min(m.ended_at, membership.to);
			if (stop <= start) continue;
			const name = `ZFS ${m.kind}`;
			const p = proc(procKey(null, name), name, null);
			if (m.started_at >= membership.from) p.sessions++;
			p.last_seen = Math.max(p.last_seen ?? 0, stop);
			p.active_seconds += stop - start;
			for (let b = binOf(edges, start); b < nBins && edges[b]! < stop; b++) {
				p.bins[b]! += Math.min(stop, edges[b + 1]!) - Math.max(start, edges[b]!);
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
		activity_measure: captured < 0.5 ? null : legacy < 0.5 ? 'ebpf' : captured - legacy < 0.5 ? 'file_events' : 'mixed',
	};
}
