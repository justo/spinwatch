import type { Database } from 'bun:sqlite';
import type { PlatterIoResponse, PlatterIoSeries } from '@spinwatch/shared';

// See the `src/poller/loop/platter-io.ts` row in src/core/server/AGENTS.md.
export const PLATTER_BUCKET_SECONDS = 60;

// Steps per drive the timeline is served. A lane is a few hundred CSS pixels of
// 3px columns, so more would only be summed again in the browser.
export const PLATTER_MAX_STEPS = 360;

export type PlatterIoBucket = {
	bucket_start: number;
	disk_id: number;
	reset: boolean;
	reads: number;
	writes: number;
	sectors_read: number;
	sectors_written: number;
	io_ticks: number;
	sampled_from: number;
	sampled_to: number;
};

// A bucket already recorded is kept: a restart re-asking the probe for it sees
// a store that has since moved on, never a better answer.
export function insertPlatterIo(db: Database, buckets: PlatterIoBucket[]): number {
	if (buckets.length === 0) return 0;
	const stmt = db.prepare(`
    INSERT OR IGNORE INTO platter_io
      (bucket_start, disk_id, reset, reads, writes, sectors_read, sectors_written, io_ticks, sampled_from, sampled_to)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
	const hourly = db.prepare(`
    INSERT INTO platter_busy_hourly (hour_start, disk_id, io_ticks, measured_seconds) VALUES (?, ?, ?, ?)
    ON CONFLICT (disk_id, hour_start) DO UPDATE SET
      io_ticks = io_ticks + excluded.io_ticks, measured_seconds = measured_seconds + excluded.measured_seconds`);
	return db.transaction(() => {
		let written = 0;
		for (const b of buckets) {
			// A reset bucket's counts were never measured, so none are stored.
			const n = b.reset ? 0 : 1;
			const changes = stmt.run(
				b.bucket_start,
				b.disk_id,
				b.reset ? 1 : 0,
				b.reads * n,
				b.writes * n,
				b.sectors_read * n,
				b.sectors_written * n,
				b.io_ticks * n,
				b.sampled_from,
				b.sampled_to,
			).changes;
			// Only a newly stored bucket adds to its hour, so a re-asked one is not counted twice.
			if (changes > 0) {
				hourly.run(Math.floor(b.bucket_start / 3600) * 3600, b.disk_id, b.io_ticks * n, n * PLATTER_BUCKET_SECONDS);
			}
			written += changes;
		}
		return written;
	})();
}

export function latestPlatterBucket(db: Database): number | null {
	const row = db.prepare('SELECT MAX(bucket_start) AS at FROM platter_io').get() as { at: number | null };
	return row.at;
}

// The end of the newest recorded bucket: where the recorder has got to.
export function platterRecordedTo(db: Database): number | null {
	const latest = latestPlatterBucket(db);
	return latest === null ? null : latest + PLATTER_BUCKET_SECONDS;
}

// One `platter_io` row as a stretch reads it. `from`/`to` are the probe samples
// that bracketed it.
export type PlatterMinute = { start: number; from: number; to: number; activity: 'idle' | 'io' | 'reset' };

// A range of the primary key, so rows arrive in time order with no sort step.
export const PLATTER_MINUTES_SQL = `
  SELECT bucket_start, disk_id, reset, reads + writes + sectors_read + sectors_written + io_ticks AS work,
         sampled_from, sampled_to
    FROM platter_io WHERE bucket_start >= ? AND bucket_start < ? ORDER BY bucket_start`;

// Every asked-for drive's minutes from one scan; each drive's list comes out sorted.
// `io_ticks` counts too: time the device was busy is not a quiet minute.
export function platterMinutes(
	db: Database,
	window: { from: number; to: number },
	diskIds: Set<number>,
): Map<number, PlatterMinute[]> {
	const out = new Map<number, PlatterMinute[]>();
	if (diskIds.size === 0) return out;
	// Streamed, so a week of a large pool is never held as one result array.
	const rows = db.prepare(PLATTER_MINUTES_SQL).iterate(window.from, window.to) as Iterable<{
		bucket_start: number;
		disk_id: number;
		reset: number;
		work: number;
		sampled_from: number;
		sampled_to: number;
	}>;
	for (const r of rows) {
		if (!diskIds.has(r.disk_id)) continue;
		const minute: PlatterMinute = {
			start: r.bucket_start,
			from: r.sampled_from,
			to: r.sampled_to,
			activity: r.reset ? 'reset' : r.work > 0 ? 'io' : 'idle',
		};
		const list = out.get(r.disk_id);
		if (list) list.push(minute);
		else out.set(r.disk_id, [minute]);
	}
	return out;
}

export const PLATTER_RETENTION_DEFAULT_DAYS = 30;

// Dense data, so 0 (or junk from a PATCH) falls back to the default, never "forever".
export function clampPlatterRetentionDays(days: number): number {
	if (!Number.isFinite(days) || days < 1) return PLATTER_RETENTION_DEFAULT_DAYS;
	return Math.min(365, Math.floor(days));
}

export function prunePlatterIo(db: Database, retentionDays: number, now = Math.floor(Date.now() / 1000)): number {
	const cutoff = now - clampPlatterRetentionDays(retentionDays) * 86_400;
	return Number(db.prepare('DELETE FROM platter_io WHERE bucket_start < ?').run(cutoff).changes);
}

export function platterStepSeconds(spanSeconds: number): number {
	const perStep = Math.max(0, spanSeconds) / PLATTER_MAX_STEPS;
	return Math.max(1, Math.ceil(perStep / PLATTER_BUCKET_SECONDS)) * PLATTER_BUCKET_SECONDS;
}

// `span` is the visible window, which sets the resolution; the range around it is
// overscan. The range still caps the step, so a wide fetch cannot ask for minutes.
export function queryPlatterIo(db: Database, range: { from: number; to: number; span?: number }): PlatterIoResponse {
	const span = range.span && range.span > 0 ? range.span : range.to - range.from;
	const step = Math.max(platterStepSeconds(span), platterStepSeconds((range.to - range.from) / 3));
	const start = Math.floor(range.from / step) * step;
	const held = db
		.prepare(
			`SELECT (SELECT MIN(bucket_start) FROM platter_io WHERE bucket_start >= ?1 AND bucket_start < ?2) AS first,
              (SELECT MAX(bucket_start) FROM platter_io WHERE bucket_start >= ?1 AND bucket_start < ?2) AS last`,
		)
		.get(start, range.to) as { first: number | null; last: number | null };
	const summed = db.prepare(
		`SELECT disk_id, ?1 AS at,
              SUM(reads) AS reads, SUM(writes) AS writes,
              SUM(sectors_read) AS sectors_read, SUM(sectors_written) AS sectors_written,
              SUM(reset = 0) AS measured, SUM(reset) AS reset
         FROM platter_io
        WHERE bucket_start >= ?1 AND bucket_start < ?2
        GROUP BY disk_id`,
	);

	// Step by step: one GROUP BY over the range sorts every minute of every drive, a second at 24 drives and 30 days.
	const series = new Map<number, PlatterIoSeries>();
	if (held.first !== null && held.last !== null) {
		for (let at = Math.floor(held.first / step) * step; at <= held.last; at += step) {
			const rows = summed.all(at, Math.min(at + step, range.to)) as ({
				disk_id: number;
			} & PlatterIoSeries['steps'][number])[];
			for (const { disk_id, ...s } of rows) {
				const disk = series.get(disk_id);
				if (disk) disk.steps.push(s);
				else series.set(disk_id, { disk_id, steps: [s] });
			}
		}
	}
	const disks = [...series.values()].sort((a, b) => a.disk_id - b.disk_id);
	const recorded_to = platterRecordedTo(db);
	return { bucket_seconds: PLATTER_BUCKET_SECONDS, step_seconds: step, recorded_to, disks };
}
