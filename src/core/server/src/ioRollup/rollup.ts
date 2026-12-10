import type { Database } from 'bun:sqlite';

// See the `src/ioRollup/` row in src/core/server/AGENTS.md.

export const HOUR = 3600;

export type SessionFacts = {
	pool: string;
	process_name: string;
	identity_id: number | null;
	started_at: number;
	ended_at: number;
	read_count: number;
	write_count: number;
	active_seconds: number;
	capture_kind?: 'fanotify' | 'ebpf_activity' | 'ebpf_io';
};

export type Counts = { active: number; reads: number; writes: number; sessions: number };

export type HourShare = Counts & { hour: number };

export const procKey = (identityId: number | null, name: string) => (identityId ? `i:${identityId}` : `n:${name}`);

// Counts spread over the hours of [from, to] in proportion to time; an instant
// lands whole in its hour. Sessions count once, in the first hour.
export function hourShares(from: number, to: number, c: Counts): HourShare[] {
	const end = Math.max(to, from);
	const span = end - from;
	const first = Math.floor(from / HOUR) * HOUR;
	if (span === 0) return [{ hour: first, ...c }];
	const out: HourShare[] = [];
	for (let h = first; h < end; h += HOUR) {
		const share = (Math.min(end, h + HOUR) - Math.max(from, h)) / span;
		if (share <= 0) continue;
		out.push({
			hour: h,
			active: c.active * share,
			reads: c.reads * share,
			writes: c.writes * share,
			sessions: h === first ? c.sessions : 0,
		});
	}
	return out;
}

function add(db: Database, s: SessionFacts, shares: HourShare[], lastAt: number): void {
	const stmt = db.query(`
    INSERT INTO io_rollup_hourly
      (pool, hour_start, proc_key, identity_id, process_name, active_seconds, read_count, write_count, sessions, last_at,
       legacy_seconds)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
    ON CONFLICT (pool, hour_start, proc_key) DO UPDATE SET
      process_name   = excluded.process_name,
      active_seconds = active_seconds + excluded.active_seconds,
      legacy_seconds = legacy_seconds + excluded.legacy_seconds,
      read_count     = read_count + excluded.read_count,
      write_count    = write_count + excluded.write_count,
      sessions       = sessions + excluded.sessions,
      last_at        = MAX(last_at, excluded.last_at)`);
	const key = procKey(s.identity_id, s.process_name);
	const legacy = s.capture_kind === undefined || s.capture_kind === 'fanotify';
	for (const h of shares) {
		stmt.run(
			s.pool,
			h.hour,
			key,
			s.identity_id,
			s.process_name,
			h.active,
			h.reads,
			h.writes,
			h.sessions,
			Math.min(lastAt, h.hour + HOUR),
			legacy ? h.active : 0,
		);
	}
}

const counts = (s: SessionFacts, sessions: number): Counts => ({
	active: s.active_seconds,
	reads: s.read_count,
	writes: s.write_count,
	sessions,
});

// A new session, spread over the span it covers so far.
export function addSession(db: Database, s: SessionFacts): void {
	add(db, s, hourShares(s.started_at, s.ended_at, counts(s, 1)), s.ended_at);
}

// A session that grew: the IO since its last flush happened between the stored
// end and the new one, so only that delta is added, and only to those hours.
export function addGrowth(db: Database, before: SessionFacts, after: SessionFacts): void {
	const delta: Counts = {
		active: Math.max(0, after.active_seconds - before.active_seconds),
		reads: Math.max(0, after.read_count - before.read_count),
		writes: Math.max(0, after.write_count - before.write_count),
		sessions: 0,
	};
	if (!delta.active && !delta.reads && !delta.writes && after.ended_at <= before.ended_at) return;
	add(db, after, hourShares(before.ended_at, after.ended_at, delta), after.ended_at);
}

export function storedSession(db: Database, id: number): SessionFacts | null {
	return db
		.query(
			`SELECT pool, process_name, identity_id, started_at, ended_at, read_count, write_count, active_seconds, capture_kind
         FROM io_sessions WHERE id = ?`,
		)
		.get(id) as SessionFacts | null;
}

export function backfillRollup(db: Database): void {
	const rows = db
		.prepare(
			`SELECT pool, process_name, identity_id, started_at, ended_at, read_count, write_count, active_seconds
         FROM io_sessions`,
		)
		.iterate() as Iterable<SessionFacts>;
	for (const s of rows) addSession(db, s);
}

export function pruneRollup(db: Database, cutoff: number): number {
	return Number(db.prepare('DELETE FROM io_rollup_hourly WHERE hour_start + 3600 <= ?').run(cutoff).changes);
}
