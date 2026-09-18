import type { DiskStatsWindow, ProbeClient } from '../probe-client';
import { errString, unixSeconds, type Logger } from './util';

// What the platter completed around one wake, for one drive — the delta from
// /proc/diskstats, plus the bounds of the samples that actually bracketed the
// window. Persisted on wake_event_disks (#302).
export type WakeDiskIo = {
	reads: number;
	writes: number;
	sectors_read: number;
	sectors_written: number;
	io_ticks: number;
	// Counters went backwards (a reboot, a device name reused): the delta is
	// zero because it could not be measured, which must never read as a zero
	// that was.
	reset: boolean;
	from: number; // unix seconds
	to: number;
};

// diskstats keys on kernel names while memberships hold device paths. A drive
// registered under /dev/disk/by-id/… resolves to no kernel name and so gets no
// window — an absence, which is the honest answer. #231 rewrites this aliasing
// when disk.query replaces blkid; a second mapping here would be one more to
// unpick then.
export function kernelName(devicePath: string): string {
	const base = devicePath.slice(devicePath.lastIndexOf('/') + 1);
	return devicePath.startsWith('/dev/disk/') ? '' : base;
}

// Best-effort and host-wide: one call per tick that saw a wake, shared by every
// pool group in it. A probe that cannot answer costs the wake its platter
// evidence, never the wake itself.
export async function fetchWakeDiskIo(ctx: {
	probe: ProbeClient;
	wakeAt: Date;
	windowSeconds: number;
	signal: AbortSignal;
	log: Logger;
}): Promise<Map<string, WakeDiskIo>> {
	let windows: DiskStatsWindow[];
	try {
		windows = await ctx.probe.diskStats(unixSeconds(ctx.wakeAt), ctx.windowSeconds, ctx.signal);
	} catch (e) {
		if (!ctx.signal.aborted) {
			ctx.log.warn('probe /diskstats/query failed; wake recorded without platter evidence', { err: errString(e) });
		}
		return new Map();
	}

	const out = new Map<string, WakeDiskIo>();
	for (const w of windows) {
		const from = unixSeconds(new Date(w.from));
		const to = unixSeconds(new Date(w.to));
		if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
		out.set(w.device, {
			reads: w.delta.reads_completed,
			writes: w.delta.writes_completed,
			sectors_read: w.delta.sectors_read,
			sectors_written: w.delta.sectors_written,
			io_ticks: w.delta.io_ticks,
			reset: Boolean(w.delta.reset),
			from,
			to,
		});
	}
	return out;
}

// What the platter did across a wake's member drives. `idle` is the finding
// this sensor exists for: the drive was woken by a command rather than by data,
// which no other sensor can establish. `unknown` is its opposite — no bracketing
// sample, or counters that reset — and the two never collapse.
//
// Bounded at the far end by the newest sample, which is never later than the
// query: this grades the work completed up to wake *detection*, not everything
// the wake went on to do.
export type PlatterVerdict = 'idle' | 'read' | 'write' | 'mixed' | 'unknown';

export function classifyPlatter(ios: Iterable<WakeDiskIo | null | undefined>): PlatterVerdict {
	let measured = false;
	let reads = 0;
	let writes = 0;
	let sectorsRead = 0;
	let sectorsWritten = 0;
	for (const io of ios) {
		if (!io || io.reset) continue;
		measured = true;
		reads += io.reads;
		writes += io.writes;
		sectorsRead += io.sectors_read;
		sectorsWritten += io.sectors_written;
	}
	if (!measured) return 'unknown';

	// Direction comes from completed operations, falling back to sectors: a
	// device can report sectors moved without its op counter advancing, and
	// calling that idle would erase the one thing being measured.
	const read = reads > 0 || sectorsRead > 0;
	const written = writes > 0 || sectorsWritten > 0;
	if (read && written) return 'mixed';
	if (read) return 'read';
	if (written) return 'write';
	return 'idle';
}
