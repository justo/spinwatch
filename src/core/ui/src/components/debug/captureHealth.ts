import type { CaptureDrainSummary } from '@spinwatch/shared';

// Per-drain figures for the Debug page's eBPF section. Pure, so tests need no DOM.

export const SPARK_DRAINS = 60;
const RATE_DRAINS = 10;
// A drain this much later than the one before it did not keep up with the one-second ticker.
const LATE_MS = 1_500;

// Hooks the Settings enhanced tracing control turns on: the return probes and the TXG commit hook.
export function isEnhancedHook(hook: string): boolean {
	return hook === 'tx_commit' || hook.endsWith('_return');
}

// Hooks whose kernel function only exists from this TrueNAS release on.
export const HOOK_MIN_RELEASE: Record<string, string> = { mmap_write: '27.0' };

export const STREAM_ORDER = ['activity', 'disk_reads', 'txg_syncs', 'execs', 'bytes', 'txg_writers'];

// Rate per second of pick() over the last few drains; each summary counts since the previous drain.
export function perSecond(summaries: CaptureDrainSummary[], pick: (s: CaptureDrainSummary) => number): number | null {
	if (summaries.length < 2) return null;
	const window = summaries.slice(-(RATE_DRAINS + 1));
	const seconds = (window.at(-1)!.at_ms - window[0]!.at_ms) / 1_000;
	if (seconds <= 0) return null;
	return window.slice(1).reduce((sum, s) => sum + pick(s), 0) / seconds;
}

export function hookSeries(summaries: CaptureDrainSummary[], hook: string): number[] {
	return summaries.slice(-SPARK_DRAINS).map(s => s.hook_calls[hook] ?? 0);
}

export type DrainStats = {
	perMinute: number;
	lastMs: number;
	medianMs: number;
	maxMs: number;
	late: number;
	durations: number[];
};

export function drainStats(summaries: CaptureDrainSummary[]): DrainStats | null {
	const last = summaries.at(-1);
	if (!last) return null;
	const minute = summaries.filter(s => s.at_ms > last.at_ms - 60_000);
	const durations = summaries.map(s => s.duration_us / 1_000);
	const sorted = [...durations].sort((a, b) => a - b);
	let late = 0;
	for (let i = 1; i < summaries.length; i++) {
		if (summaries[i]!.at_ms - summaries[i - 1]!.at_ms > LATE_MS) late++;
	}
	return {
		perMinute: minute.length,
		lastMs: last.duration_us / 1_000,
		medianMs: sorted[Math.floor(sorted.length / 2)]!,
		maxMs: sorted.at(-1)!,
		late,
		durations,
	};
}

export type StreamFill = {
	stream: string;
	rows: number;
	capacity: number;
	peak: number;
	peakAt: number;
	errors: number;
	lastError: string | null;
};

export function streamFill(summaries: CaptureDrainSummary[]): StreamFill[] {
	const last = summaries.at(-1);
	if (!last) return [];
	const streams = Object.keys(last.streams).sort((a, b) => STREAM_ORDER.indexOf(a) - STREAM_ORDER.indexOf(b));
	return streams.map(stream => {
		const now = last.streams[stream]!;
		const fill: StreamFill = {
			stream,
			rows: now.rows,
			capacity: now.capacity,
			peak: 0,
			peakAt: last.at_ms,
			errors: 0,
			lastError: null,
		};
		for (const s of summaries) {
			const h = s.streams[stream];
			if (!h) continue;
			if (h.rows >= fill.peak) {
				fill.peak = h.rows;
				fill.peakAt = s.at_ms;
			}
			if (h.error) {
				fill.errors++;
				fill.lastError = h.error;
			}
		}
		return fill;
	});
}

export type DropEntry = { at_ms: number; reason: string; count: number };

export function dropLog(summaries: CaptureDrainSummary[]): { totals: [string, number][]; recent: DropEntry[] } {
	const totals = new Map<string, number>();
	const recent: DropEntry[] = [];
	for (const s of summaries) {
		for (const [reason, count] of Object.entries(s.drops)) {
			if (count <= 0) continue;
			totals.set(reason, (totals.get(reason) ?? 0) + count);
			recent.push({ at_ms: s.at_ms, reason, count });
		}
	}
	return {
		totals: [...totals].sort((a, b) => b[1] - a[1]),
		recent: recent.reverse(),
	};
}

export function fmtRate(n: number | null): string {
	if (n === null) return '—';
	if (n === 0) return '0';
	if (n < 0.1) return '<0.1';
	if (n < 10) return n.toFixed(1);
	return Math.round(n).toLocaleString();
}

export function fmtMs(ms: number): string {
	return ms < 10 ? ms.toFixed(2) : ms < 100 ? ms.toFixed(1) : Math.round(ms).toLocaleString();
}
