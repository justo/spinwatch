// Quiet, awake stretches of one drive (#409), from its platter minutes, its
// power-state transitions and the spans SpinWatch was reading power state.
// Pure; the loaders are `platterMinutes`, `tierHistory` and `powerPollSpans`.

import type { TierReading } from '../db/queries/disks';
import { PLATTER_BUCKET_SECONDS as MINUTE, type PlatterMinute } from '../db/queries/platterIo';

export type { PlatterMinute, TierReading };
export type Interval = { from: number; to: number };

// What one minute was. Gaps say nothing about the drive, so they never decide a
// verdict either way.
export type MinuteKind = 'quiet' | 'io' | 'asleep' | Gap;
export type Gap = 'unsampled' | 'reset' | 'unobserved' | 'state_unknown';

export type QuietStretch = Interval & {
	seconds: number;
	lowPower: boolean;
	// Began on the window's first minute, so it may have begun earlier.
	truncated: boolean;
	endedBy: Exclude<MinuteKind, 'quiet'> | 'window';
};

// A run no measured I/O and no sleep reading broke, that contains a gap: what a
// gap there could have hidden.
export type Unresolved = Interval & { seconds: number; gaps: Gap[] };

export type StretchScan = {
	stretches: QuietStretch[];
	unresolved: Unresolved[];
	minutes: Record<MinuteKind, number>;
	measured: number;
};

const AWAKE = new Set(['spinning', 'low_power']);

// One pass over the window's minute grid. `minutes`, `states` and `observed`
// must each be sorted; `states` should include the last reading at or before
// `window.from`, since the log only records transitions.
export function scanQuietStretches(input: {
	window: Interval;
	minutes: PlatterMinute[];
	states: TierReading[];
	observed: Interval[];
}): StretchScan {
	const { window, minutes, states, observed } = input;
	const scan: StretchScan = {
		stretches: [],
		unresolved: [],
		minutes: { quiet: 0, io: 0, asleep: 0, unsampled: 0, reset: 0, unobserved: 0, state_unknown: 0 },
		measured: 0,
	};
	let bi = 0;
	let si = 0;
	let oi = 0;
	let tier: string | null = null;
	let open = null as (QuietStretch & { last: PlatterMinute }) | null;
	let run = null as { from: number; to: number; gaps: Set<Gap> } | null;

	const close = (endedBy: QuietStretch['endedBy']) => {
		if (!open) return;
		const { last: _, ...s } = open;
		scan.stretches.push({ ...s, seconds: s.to - s.from, endedBy });
		open = null;
	};
	const closeRun = () => {
		if (run && run.gaps.size > 0) {
			scan.unresolved.push({ from: run.from, to: run.to, seconds: run.to - run.from, gaps: [...run.gaps] });
		}
		run = null;
	};

	const first = Math.ceil(window.from / MINUTE) * MINUTE;
	for (let start = first; start + MINUTE <= window.to; start += MINUTE) {
		while (bi < minutes.length && minutes[bi]!.start < start) bi++;
		const bucket = minutes[bi]?.start === start ? minutes[bi]! : covering(minutes[bi - 1], minutes[bi], start);
		const span = bucket ?? { from: start, to: start + MINUTE };
		if (bucket && bucket.activity !== 'reset') scan.measured++;

		while (si < states.length && states[si]!.at <= span.from) tier = states[si++]!.tier;
		const tiers = [tier ?? 'none'];
		for (let j = si; j < states.length && states[j]!.at < span.to; j++) tiers.push(states[j]!.tier);

		while (oi < observed.length && observed[oi]!.to < span.to) oi++;
		const seen = oi < observed.length && observed[oi]!.from <= span.from;

		let kind: MinuteKind;
		if (bucket?.activity === 'io') kind = 'io';
		else if (seen && tiers.includes('sleep')) kind = 'asleep';
		else if (!seen) kind = 'unobserved';
		else if (!bucket) kind = 'unsampled';
		else if (bucket.activity === 'reset') kind = 'reset';
		else if (!tiers.every(t => AWAKE.has(t))) kind = 'state_unknown';
		else kind = 'quiet';
		scan.minutes[kind]++;

		if (kind === 'quiet' && bucket && open?.last === bucket) {
			open.lowPower ||= tiers.includes('low_power');
		} else if (kind === 'quiet' && bucket) {
			// Adjacent buckets share their boundary sample; when they do not, I/O
			// between the two samples was never measured.
			if (open && open.last.to !== bucket.from) {
				close('unsampled');
				run?.gaps.add('unsampled');
			}
			if (open) {
				open.to = bucket.to;
				open.last = bucket;
				open.lowPower ||= tiers.includes('low_power');
			} else {
				open = {
					from: bucket.from,
					to: bucket.to,
					seconds: 0,
					lowPower: tiers.includes('low_power'),
					truncated: start === first,
					endedBy: 'window',
					last: bucket,
				};
			}
		} else close(kind as Exclude<MinuteKind, 'quiet'>);

		if (kind === 'io' || kind === 'asleep') closeRun();
		else {
			run ??= { from: start, to: start, gaps: new Set() };
			run.to = start + MINUTE;
			if (kind !== 'quiet') run.gaps.add(kind);
		}
	}
	close('window');
	closeRun();
	return scan;
}

// A row missing after a sampler stall: the next row's bracket starts on the last
// one's closing sample, so it measured this minute too.
function covering(prev: PlatterMinute | undefined, next: PlatterMinute | undefined, start: number) {
	return prev && next && next.from === prev.to && next.from <= start ? next : null;
}

// "Longer than T": a stretch exactly at the threshold does not qualify.
export function qualifying(scan: StretchScan, thresholdSeconds: number) {
	const over = <T extends { seconds: number }>(xs: T[]) =>
		xs.filter(x => x.seconds > thresholdSeconds).sort((a, b) => b.seconds - a.seconds);
	return { stretches: over(scan.stretches), unresolved: over(scan.unresolved) };
}

export function longest<T extends { seconds: number }>(xs: T[]): T | null {
	return xs.reduce<T | null>((best, x) => (best === null || x.seconds > best.seconds ? x : best), null);
}
