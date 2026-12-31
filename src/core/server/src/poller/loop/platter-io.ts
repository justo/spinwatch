// Platter I/O recorded continuously (#402), not only at wake time. See the
// `src/poller/loop/platter-io.ts` row in src/core/server/AGENTS.md.

import type { Database } from 'bun:sqlite';
import {
	PLATTER_BUCKET_SECONDS as BUCKET,
	insertPlatterIo,
	latestPlatterBucket,
	type PlatterIoBucket,
} from '../../db/queries/platterIo';
import type { DiskStatsWindow, ProbeClient } from '../probe-client';
import { readDiskStatsWindow } from './disk-io';
import { failureLatch, type Logger } from '../../log';

// Past one probe sample (5s) after the bucket closes, so the sample that brackets
// its end exists; asked any earlier, the query would end on an older sample.
const SETTLE_SECONDS = 15;

// The probe keeps 500 samples per device at 5s, ~41 minutes; older is gone.
export const PLATTER_BACKFILL_BUCKETS = 40;

export type PlatterDevices = Map<string, { diskId: number; joinedAt: number; resumeAt?: number }>;

// `sameDb` turns false once a restore has replaced the rows `devices` points at.
export type PlatterRecorder = (devices: PlatterDevices, nowUnix: number, sameDb?: () => boolean) => Promise<number>;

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
	const diskStatsFetch = failureLatch(ctx.log, {
		failing: 'probe /diskstats/query failed; platter I/O not recorded',
		recovered: 'probe /diskstats/query answering again',
	});

	return async (devices, nowUnix, sameDb = () => true) => {
		// Asked with nothing to map, every bucket would be skipped for good.
		if (devices.size === 0) return 0;
		const end = Math.floor((nowUnix - SETTLE_SECONDS) / BUCKET) * BUCKET;
		const horizon = end - PLATTER_BACKFILL_BUCKETS * BUCKET;
		if (cursor === null) {
			const last = latestPlatterBucket(ctx.db);
			cursor = last === null ? horizon : last + BUCKET;
		}
		let first = Infinity;
		for (const owner of devices.values()) {
			first = Math.min(first, owner.joinedAt);
			if (owner.resumeAt !== undefined) cursor = Math.min(cursor, owner.resumeAt);
		}
		cursor = Math.max(cursor, horizon, Math.ceil(first / BUCKET) * BUCKET);

		let written = 0;
		while (cursor + BUCKET <= end && !ctx.signal.aborted) {
			let windows: DiskStatsWindow[];
			try {
				windows = await ctx.probe.diskStats(cursor + BUCKET / 2, BUCKET / 2, ctx.signal, 'timeline');
			} catch (e) {
				if (!ctx.signal.aborted) diskStatsFetch.fail(e);
				break;
			}
			diskStatsFetch.ok();
			if (!sameDb()) break;
			written += insertPlatterIo(ctx.db, toBuckets(cursor, windows, devices));
			cursor += BUCKET;
		}
		return written;
	};
}

// A device the probe omitted had no pair of samples around the bucket, and gets
// no row: that absence is what "not sampled" means here.
export function toBuckets(bucketStart: number, windows: DiskStatsWindow[], devices: PlatterDevices) {
	const out: PlatterIoBucket[] = [];
	for (const w of windows) {
		const owner = devices.get(w.device);
		if (!owner || bucketStart < owner.joinedAt) continue;
		const io = readDiskStatsWindow(w);
		// The probe can bracket the minute with a sample from the previous occupant.
		if (!io || io.from < owner.joinedAt) continue;
		const { from, to, sampleWindow: _, ...counts } = io;
		out.push({ bucket_start: bucketStart, disk_id: owner.diskId, ...counts, sampled_from: from, sampled_to: to });
	}
	return out;
}
