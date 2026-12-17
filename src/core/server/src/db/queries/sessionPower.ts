import type { Database } from 'bun:sqlite';
import { captureCoverage, captureLoss, spanSeconds } from './captureSpans';
import { PLATTER_BUCKET_SECONDS, platterMinutes, type PlatterMinute } from './platterIo';
import { powerPollSpans } from './powerPolls';
import { WOKE_DISK_SQL } from './timeline';

type Session = {
	pool: string;
	started_at: number;
	ended_at: number;
	read_count: number;
	write_count: number;
	woke_disk: number;
};

type Power = 'awake' | 'asleep';

// Require a dated reading before the event, then check all transitions through
// its last second. A same-second spin-up cannot establish "already awake".
function poolPower(db: Database, pool: string, from: number, to: number) {
	const polls = powerPollSpans(db, from, to).find(s => s.from < from && s.to >= to);
	if (!polls) return null;
	const members = db
		.query(`
		SELECT m.disk_id, m.joined_at, m.left_at, d.last_seen_at
		FROM pool_memberships m JOIN disks d ON d.id = m.disk_id
		WHERE m.pool = ? AND m.joined_at < ? AND (m.left_at IS NULL OR m.left_at >= ?)
	`)
		.all(pool, to, from) as { disk_id: number; joined_at: number; left_at: number | null; last_seen_at: number }[];
	const readings = db.query(`
		SELECT tier, checked_at, recorded_at FROM disk_states
		WHERE disk_id = ?1 AND recorded_at < ?3 AND recorded_at >= (
			SELECT MAX(recorded_at) FROM disk_states WHERE disk_id = ?1 AND recorded_at < ?2
			) ORDER BY recorded_at, id`);
	const disks = new Set<number>();
	let power: Power | undefined;
	for (const m of members) {
		if (m.joined_at >= from || (m.left_at !== null && m.left_at < to) || m.last_seen_at < to) return null;
		const rows = readings.all(m.disk_id, from, to) as {
			tier: string;
			checked_at: number | null;
			recorded_at: number;
		}[];
		const first = rows[0];
		if (!first || first.recorded_at >= from || first.recorded_at < Math.max(m.joined_at, polls.from)) return null;
		for (const row of rows) {
			const state = row.tier === 'sleep' ? 'asleep' : ['spinning', 'low_power'].includes(row.tier) ? 'awake' : null;
			if (!state || row.checked_at === null || (power && power !== state)) return null;
			power = state;
		}
		disks.add(m.disk_id);
	}
	return power ? { power, disks } : null;
}

// Use the actual sample bounds. A bucket label alone can straddle a gap.
function idleThroughout(minutes: PlatterMinute[], from: number, to: number): boolean {
	let through = from;
	for (const m of minutes) {
		if (m.to <= from || m.from >= to) continue;
		if (m.activity !== 'idle' || m.from > through) return false;
		through = Math.max(through, m.to);
	}
	return through >= to;
}

// Only for one selected, completed run. No per-row scans on the Timeline.
// No application hook confirms a cache hit or even that a read returned data.
export function sessionPower(
	db: Database,
	identityId: number,
	sessionId: number,
): 'already_awake' | 'no_disk_reads' | null {
	const s = db
		.query(`
		SELECT s.pool, s.started_at, s.ended_at, s.read_count, s.write_count, ${WOKE_DISK_SQL}
		FROM io_sessions s WHERE s.id = ? AND s.identity_id = ? AND s.open = 0
			AND s.capture_kind = 'ebpf_activity'
	`)
		.get(sessionId, identityId) as Session | null;
	if (!s || s.woke_disk || !s.pool) return null;
	const { pool, started_at: from } = s;
	const to = s.ended_at + 1;
	if (
		to <= from ||
		db.query('SELECT 1 FROM wake_events WHERE pool = ? AND woken_at >= ? AND woken_at < ? LIMIT 1').get(pool, from, to)
	)
		return null;
	const state = poolPower(db, pool, from, to);
	if (!state) return null;
	if (state.power === 'awake') return 'already_awake';
	if (s.read_count < 1 || s.write_count > 0) return null;

	const coverage = captureCoverage(db, pool, { from, to });
	const loss = captureLoss(db, pool, { from, to });
	for (const stream of ['activity', 'reads'] as const) {
		if (spanSeconds(coverage[stream]) !== to - from || loss[stream].length) return null;
	}
	// Include worker reads. A pool miss can be attributed to a different thread.
	if (
		db
			.query(`SELECT 1 FROM io_sessions WHERE pool = ? AND capture_kind = 'ebpf_io'
		AND read_count > 0 AND started_at < ? AND ended_at >= ? LIMIT 1`)
			.get(pool, to, from)
	)
		return null;
	const minutes = platterMinutes(
		db,
		{ from: from - PLATTER_BUCKET_SECONDS, to: to + PLATTER_BUCKET_SECONDS },
		state.disks,
	);
	for (const disk of state.disks) {
		if (!idleThroughout(minutes.get(disk) ?? [], from, to)) return null;
	}
	return 'no_disk_reads';
}
