// Platter I/O recorded continuously (#402), not only at wake time. See the
// `src/poller/loop/platter-io.ts` row in src/core/server/CLAUDE.md.

import type { Database } from 'bun:sqlite';
import {
	PLATTER_BUCKET_SECONDS as BUCKET,
	insertPlatterIo,
	latestPlatterBucket,
	type PlatterIoBucket,
} from '../../db/queries/platterIo';
import type { DiskStatsWindow, ProbeClient } from '../probe-client';
import { errString, unixSeconds, type Logger } from './util';

// Past one probe sample (5s) after the bucket closes, so the sample that brackets
// its end exists; asked any earlier, the query would end on an older sample.
const SETTLE_SECONDS = 15;

// The probe keeps 500 samples per device at 5s, ~41 minutes; older is gone.
export const PLATTER_BACKFILL_BUCKETS = 40;

export type PlatterRecorder = (devices: Map<string, number>, nowUnix: number) => Promise<number>;

// `devices` maps kernel names to disk ids for this tick's monitored drives. One
// probe query per completed bucket, in order; a failed query leaves the cursor
// on that bucket for the next tick.
export function createPlatterRecorder(ctx: {
	db: Database;
	probe: ProbeClient;
	signal: AbortSignal;
	log: Logger;
}): PlatterRecorder {
	let cursor: number | null = null;
	let warned = false;

	return async (devices, nowUnix) => {
		const end = Math.floor((nowUnix - SETTLE_SECONDS) / BUCKET) * BUCKET;
		const horizon = end - PLATTER_BACKFILL_BUCKETS * BUCKET;
		if (cursor === null) {
			const last = latestPlatterBucket(ctx.db);
			cursor = last === null ? horizon : last + BUCKET;
		}
		cursor = Math.max(cursor, horizon);

		let written = 0;
		while (cursor + BUCKET <= end && !ctx.signal.aborted) {
			let windows: DiskStatsWindow[];
			try {
				windows = await ctx.probe.diskStats(cursor + BUCKET / 2, BUCKET / 2, ctx.signal);
			} catch (e) {
				if (!ctx.signal.aborted && !warned) {
					warned = true;
					ctx.log.warn('probe /diskstats/query failed; platter I/O not recorded', { err: errString(e) });
				}
				break;
			}
			warned = false;
			written += insertPlatterIo(ctx.db, toBuckets(cursor, windows, devices));
			cursor += BUCKET;
		}
		return written;
	};
}

// A device the probe omitted had no pair of samples around the bucket, and gets
// no row: that absence is what "not sampled" means here.
export function toBuckets(bucketStart: number, windows: DiskStatsWindow[], devices: Map<string, number>) {
	const out: PlatterIoBucket[] = [];
	for (const w of windows) {
		const diskId = devices.get(w.device);
		if (diskId === undefined) continue;
		const from = unixSeconds(new Date(w.from));
		const to = unixSeconds(new Date(w.to));
		if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
		out.push({
			bucket_start: bucketStart,
			disk_id: diskId,
			reset: Boolean(w.delta.reset),
			reads: w.delta.reads_completed,
			writes: w.delta.writes_completed,
			sectors_read: w.delta.sectors_read,
			sectors_written: w.delta.sectors_written,
			io_ticks: w.delta.io_ticks,
			sampled_from: from,
			sampled_to: to,
		});
	}
	return out;
}
