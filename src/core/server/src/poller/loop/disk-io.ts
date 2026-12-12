// Platter evidence for a wake (#302) — the per-drive /proc/diskstats delta the
// probe serves on /diskstats/query. See the `src/poller/loop/disk-io.ts` row in
// src/core/server/AGENTS.md.

import type { DiskStatsWindow, ProbeClient } from '../probe-client';
import { errString, type Logger } from '../../log';
import { unixSeconds } from './util';

export type WakeDiskIo = {
	reads: number;
	writes: number;
	sectors_read: number;
	sectors_written: number;
	io_ticks: number;
	// Counters went backwards: the zero delta was not measured, and must never
	// read as one that was.
	reset: boolean;
	from: number; // unix seconds, the samples that actually bracketed the window
	to: number;
	sampleWindow: { from: number; to: number }; // same samples in Unix milliseconds
};

// A /dev/disk/by-id/… entry names no kernel device, and guessing one would key
// this wake's evidence onto another drive. #231 rewrites the aliasing.
export function kernelName(devicePath: string): string {
	const base = devicePath.slice(devicePath.lastIndexOf('/') + 1);
	return devicePath.startsWith('/dev/disk/') ? '' : base;
}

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
		const io = readDiskStatsWindow(w);
		if (io) out.set(w.device, io);
	}
	return out;
}

export function readDiskStatsWindow(w: DiskStatsWindow): WakeDiskIo | null {
	const from = Date.parse(w.from);
	const to = Date.parse(w.to);
	if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
	return {
		reads: w.delta.reads_completed,
		writes: w.delta.writes_completed,
		sectors_read: w.delta.sectors_read,
		sectors_written: w.delta.sectors_written,
		io_ticks: w.delta.io_ticks,
		reset: Boolean(w.delta.reset),
		from: Math.floor(from / 1000),
		to: Math.floor(to / 1000),
		sampleWindow: { from, to },
	};
}

// The common interval where every waking drive was sampled and had zero reads.
export function zeroReadWindow(samples: readonly (WakeDiskIo | null)[]): { from: number; to: number } | undefined {
	let from = -Infinity;
	let to = Infinity;
	for (const io of samples) {
		if (!io || io.reset || io.reads !== 0 || io.sectors_read !== 0) return;
		from = Math.max(from, io.sampleWindow.from);
		to = Math.min(to, io.sampleWindow.to);
	}
	if (Number.isFinite(from) && Number.isFinite(to) && from < to) return { from, to };
}

// `idle` grades work completed up to wake *detection*, the window ending at the
// newest sample. A reset or unsampled drive is `unknown`, never `idle`.
export type PlatterVerdict = 'idle' | 'read' | 'write' | 'mixed' | 'unknown';

export function classifyPlatter(ios: Iterable<Omit<WakeDiskIo, 'sampleWindow'> | null | undefined>): PlatterVerdict {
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

	// Sectors as a fallback: a device can move them without its op counter moving.
	const read = reads > 0 || sectorsRead > 0;
	const written = writes > 0 || sectorsWritten > 0;
	if (read && written) return 'mixed';
	if (read) return 'read';
	if (written) return 'write';
	return 'idle';
}
