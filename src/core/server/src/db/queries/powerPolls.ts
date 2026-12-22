import type { Database } from 'bun:sqlite';

export type PowerPollSpan = { from: number; to: number };

// One successful /drives tick. It extends the newest span when the last tick is
// within `maxGap`, and otherwise opens a new one, so a failed tick leaves a hole.
export function recordPowerPoll(db: Database, at: number, maxGap: number): void {
	const extended = db
		.prepare(
			`UPDATE power_poll_spans SET last_at = ?1
        WHERE id = (SELECT MAX(id) FROM power_poll_spans) AND last_at >= ?1 - ?2 AND last_at <= ?1`,
		)
		.run(at, maxGap).changes;
	if (extended === 0) db.prepare('INSERT INTO power_poll_spans (started_at, last_at) VALUES (?, ?)').run(at, at);
}

export function lastPowerPoll(db: Database): number | null {
	const row = db.query<{ at: number }, []>('SELECT last_at AS at FROM power_poll_spans ORDER BY id DESC LIMIT 1').get();
	return row?.at ?? null;
}

export function powerPollSpans(db: Database, from: number, to: number): PowerPollSpan[] {
	return db
		.prepare(
			`SELECT started_at AS "from", last_at AS "to" FROM power_poll_spans
        WHERE last_at >= ? AND started_at <= ? ORDER BY started_at`,
		)
		.all(from, to) as PowerPollSpan[];
}

export function prunePowerPolls(db: Database, cutoff: number): number {
	return Number(db.prepare('DELETE FROM power_poll_spans WHERE last_at < ?').run(cutoff).changes);
}

// When core first saw the probe advertise the CHECK POWER MODE poll (#414).
export const POWER_POLL_SINCE_KEY = 'power_poll_since';
