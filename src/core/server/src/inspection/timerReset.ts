import type { Database } from 'bun:sqlite';
import type { InspectionCheck, InspectionFact } from '@spinwatch/shared';
import { getSessions } from '../db/queries/timeline';
import { latestPlatterBucket, PLATTER_BUCKET_SECONDS } from '../db/queries/platterIo';
import { ALWAYS_ON } from '../poller/alerts/rules/standbyDisabled';
import { classifyPlatter } from '../poller/loop/disk-io';
import { parseIntOr } from '../presence';
import {
	type Gap,
	type Interval,
	longest,
	type PlatterMinute,
	type QuietStretch,
	qualifying,
	type StretchScan,
	scanQuietStretches,
	type TierReading,
	type Unresolved,
} from './quietStretch';

// See the `src/inspection/timerReset.ts` row in src/core/server/CLAUDE.md.

export const TIMER_RESET_WINDOW_SECONDS = 86_400;

export type TimerResetOutcome =
	| 'raises'
	| 'always_on'
	| 'no_standby'
	| 'unsupported'
	| 'no_platter'
	| 'unresolved'
	| 'slept'
	| 'io_explains';

export type TimerResetObservation = {
	diskId: number;
	outcome: TimerResetOutcome;
	standby: string | null;
	timerSeconds: number | null;
	pollSeconds: number;
	thresholdSeconds: number | null;
	window: Interval;
	scan: StretchScan | null;
	qualifying: QuietStretch[];
	longestQuiet: QuietStretch | null;
	unresolved: Unresolved | null;
	measuredMinutes: number;
};

type Member = { diskId: number; standby: string | null; unsupported: boolean };

// Every gate, for every member, from one ordered scan of `platter_io`. A future
// alert rule filters `outcome === 'raises'` rather than re-deriving it.
export function observeTimerReset(
	db: Database,
	config: Record<string, string>,
	members: Member[],
	now: number,
	windowSeconds = TIMER_RESET_WINDOW_SECONDS,
): Map<number, TimerResetObservation> {
	const pollSeconds = parseIntOr(config.poll_interval_seconds, 30);
	const latest = latestPlatterBucket(db);
	// The newest minutes are still pending, so the window ends where recording does.
	const to = Math.min(now, latest === null ? now : latest + PLATTER_BUCKET_SECONDS);
	const window = { from: now - windowSeconds, to };

	const scanned = members.filter(m => !m.unsupported && timerSeconds(m.standby) !== null);
	const platter = loadPlatterMinutes(db, window, new Set(scanned.map(m => m.diskId)));
	const observed = getSessions(db, window.from, window.to).map(s => ({ from: s.started_at, to: s.effective_end }));

	const out = new Map<number, TimerResetObservation>();
	for (const m of members) {
		const timer = timerSeconds(m.standby);
		const base = {
			diskId: m.diskId,
			standby: m.standby,
			timerSeconds: timer,
			pollSeconds,
			// A drive that sleeps on time is read asleep up to one poll later, so that
			// is all a stretch ending in sleep can overrun T by.
			thresholdSeconds: timer === null ? null : timer + pollSeconds,
			window,
			scan: null,
			qualifying: [],
			longestQuiet: null,
			unresolved: null,
			measuredMinutes: 0,
		};
		if (m.unsupported) out.set(m.diskId, { ...base, outcome: 'unsupported' });
		else if (m.standby === ALWAYS_ON) out.set(m.diskId, { ...base, outcome: 'always_on' });
		else if (timer === null) out.set(m.diskId, { ...base, outcome: 'no_standby' });
		else {
			const minutes = platter.get(m.diskId) ?? [];
			const scan = scanQuietStretches({ window, minutes, states: loadTiers(db, m.diskId, window), observed });
			const q = qualifying(scan, timer + pollSeconds);
			const measured = minutes.length > 0;
			out.set(m.diskId, {
				...base,
				outcome: !measured ? 'no_platter' : outcomeOf(scan, q),
				scan,
				qualifying: q.stretches,
				longestQuiet: q.stretches[0] ?? longest(scan.stretches),
				unresolved: measured ? (q.unresolved[0] ?? null) : null,
				measuredMinutes: minutes.filter(b => b.activity !== 'reset').length,
			});
		}
	}
	return out;
}

function outcomeOf(scan: StretchScan, q: ReturnType<typeof qualifying>): TimerResetOutcome {
	if (q.stretches.length > 0) return 'raises';
	if (q.unresolved.length > 0) return 'unresolved';
	return scan.minutes.asleep > 0 ? 'slept' : 'io_explains';
}

// TrueNAS reports HDD Standby in whole minutes, or ALWAYS ON.
function timerSeconds(standby: string | null): number | null {
	return standby !== null && /^\d+$/.test(standby) && Number(standby) > 0 ? Number(standby) * 60 : null;
}

// One range scan of the primary key, (bucket_start, disk_id), for every drive at
// once: rows arrive in time order, so each drive's list is already sorted.
export function loadPlatterMinutes(db: Database, window: Interval, diskIds: Set<number>) {
	const out = new Map<number, PlatterMinute[]>();
	if (diskIds.size === 0) return out;
	const rows = db
		.prepare(
			`SELECT bucket_start, disk_id, reset, reads, writes, sectors_read, sectors_written, sampled_from, sampled_to
         FROM platter_io WHERE bucket_start >= ? AND bucket_start < ? ORDER BY bucket_start`,
		)
		.values(window.from, window.to) as number[][];
	for (const [start, diskId, reset, reads, writes, sectorsRead, sectorsWritten, from, to] of rows) {
		if (!diskIds.has(diskId!)) continue;
		const verdict = classifyPlatter([
			{
				reads: reads!,
				writes: writes!,
				sectors_read: sectorsRead!,
				sectors_written: sectorsWritten!,
				io_ticks: 0,
				reset: reset === 1,
				from: from!,
				to: to!,
			},
		]);
		const minute = {
			start: start!,
			from: from!,
			to: to!,
			activity: verdict === 'unknown' ? 'reset' : verdict === 'idle' ? 'idle' : 'io',
		} as const;
		const list = out.get(diskId!);
		if (list) list.push(minute);
		else out.set(diskId!, [minute]);
	}
	return out;
}

// The transition log, plus the reading in force when the window opens.
export function loadTiers(db: Database, diskId: number, window: Interval): TierReading[] {
	const carry = db
		.prepare(
			'SELECT recorded_at AS at, tier FROM disk_states WHERE disk_id = ? AND recorded_at <= ? ORDER BY recorded_at DESC LIMIT 1',
		)
		.get(diskId, window.from) as TierReading | null;
	const rows = db
		.prepare(
			'SELECT recorded_at AS at, tier FROM disk_states WHERE disk_id = ? AND recorded_at > ? AND recorded_at < ? ORDER BY recorded_at',
		)
		.all(diskId, window.from, window.to) as TierReading[];
	return carry ? [carry, ...rows] : rows;
}

const NOT_READ = 'Not an ATA drive, so SpinWatch does not read its power state yet.';
const GAP_COPY: Record<Gap, string> = {
	unsampled: 'minutes with no platter sample',
	reset: 'platter counters that reset',
	unobserved: 'time SpinWatch was not running',
	state_unknown: 'an unreadable power state',
};
const ENDED_COPY: Record<QuietStretch['endedBy'], string> = {
	io: 'platter I/O',
	asleep: 'the drive going to sleep',
	unsampled: 'a gap in platter data',
	reset: 'platter counters resetting',
	unobserved: 'SpinWatch stopping',
	state_unknown: 'an unreadable power state',
	window: 'nothing: still quiet at the last measured minute',
};

export function duration(seconds: number): string {
	const s = Math.round(seconds);
	if (s < 60) return `${s} s`;
	if (s < 3600) return s % 60 === 0 ? `${s / 60} min` : `${Math.floor(s / 60)} min ${s % 60} s`;
	const h = Math.floor(s / 3600);
	const m = Math.round((s % 3600) / 60);
	return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

const ago = (now: number, t: number) => `${duration(Math.max(60, Math.round((now - t) / 60) * 60))} ago`;

const list = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

export function timerResetCheck(o: TimerResetObservation, now: number): InspectionCheck {
	const base = {
		id: 'timer_reset',
		input: 'Idle timer being reset',
		issues: [409],
		status: 'shipped' as const,
		alerts: [],
	};
	const threshold = o.thresholdSeconds === null ? null : duration(o.thresholdSeconds);
	const facts: InspectionFact[] = [];
	if (o.timerSeconds !== null && o.outcome !== 'unsupported') {
		facts.push(
			{ label: 'HDD Standby', value: duration(o.timerSeconds) },
			{ label: 'Flags past', value: `${threshold} (the timer plus one ${duration(o.pollSeconds)} poll)` },
		);
	}
	const s = o.longestQuiet;
	if (s) {
		facts.push({
			label: o.outcome === 'raises' ? 'Longest quiet, spinning' : 'Longest quiet, spinning (under the bar)',
			value: `${duration(s.seconds)}, from ${ago(now, s.from)} to ${s.endedBy === 'window' ? 'now' : ago(now, s.to)}`,
		});
		facts.push({ label: 'Ended by', value: ENDED_COPY[s.endedBy] });
		if (s.lowPower) facts.push({ label: 'Power state', value: 'spinning and reduced-RPM idle, awake throughout' });
	}
	if (o.qualifying.length > 1) facts.push({ label: 'Stretches past the bar', value: String(o.qualifying.length) });
	if (o.unresolved) {
		facts.push({
			label: 'Could not be measured',
			value: `${duration(o.unresolved.seconds)} from ${ago(now, o.unresolved.from)}: ${list(o.unresolved.gaps.map(g => GAP_COPY[g]))}`,
		});
	}
	if (o.scan) {
		const span = Math.max(1, Math.floor((o.window.to - o.window.from) / PLATTER_BUCKET_SECONDS));
		facts.push({ label: 'Platter measured, last 24h', value: `${Math.round((o.measuredMinutes / span) * 100)}%` });
	}

	const verdict = (v: InspectionCheck['verdict'], summary: string): InspectionCheck => ({
		...base,
		verdict: v,
		summary,
		facts,
	});
	switch (o.outcome) {
		case 'unsupported':
			return verdict('unknown', NOT_READ);
		case 'always_on':
			return verdict('none', 'Not applicable: HDD Standby is Always On, so there is no idle timer to reset.');
		case 'no_standby':
			return verdict(
				'none',
				o.standby === null
					? 'Not applicable: TrueNAS has not reported this drive’s HDD Standby, so there is no timer to measure against.'
					: `Not applicable: HDD Standby reads “${o.standby}”, which is not a timer SpinWatch can measure against.`,
			);
		case 'no_platter':
			return verdict(
				'unknown',
				'No platter I/O recorded for this drive in the last 24h, so a quiet stretch cannot be measured.',
			);
		case 'unresolved':
			return verdict(
				'unknown',
				`Cannot rule it out: ${duration(o.unresolved!.seconds)} with no measured I/O and no sleep also had ${list(
					o.unresolved!.gaps.map(g => GAP_COPY[g]),
				)}, long enough to hide a stretch past ${threshold}.`,
			);
		case 'slept':
			return verdict('none', `Slept in the last 24h, and no quiet, spinning stretch outlasted ${threshold}.`);
		case 'io_explains':
			return verdict(
				'none',
				`Did not sleep in the last 24h, but platter I/O broke every quiet stretch before ${threshold}${
					s ? ` (longest ${duration(s.seconds)})` : ''
				}, so the I/O explains it.`,
			);
		case 'raises':
			return verdict(
				'flag',
				`Spinning with no platter I/O for ${duration(s!.seconds)}, past its ${duration(o.timerSeconds!)} standby timer${
					s!.lowPower ? ' (part of it in reduced-RPM idle, which is still awake)' : ''
				}. Something is sending this drive commands that reset its idle timer without moving data: temperature or SMART polling, or a vendor tool. Or the timer never reached the drive (#226). SpinWatch's own poll is a single CHECK POWER MODE since #414, which did not reset the timer on the drives tested.`,
			);
	}
}
