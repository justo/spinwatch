import type { Database } from 'bun:sqlite';
import { type InspectionCheck, type InspectionFact, PENDING_MS } from '@spinwatch/shared';
import { platterRecordedTo } from '../db/queries/platterIo';
import { powerPollSpans } from '../db/queries/powerPolls';
import {
	evidenceMinutes,
	firstPlatterMinute,
	type StateReading,
	stateReadings,
	yieldToEventLoop,
} from '../db/queries/standbyEvidence';
import { joinList, standbyLabel } from '../poller/alerts/rules/poolMemberNotSleeping';
import { ALWAYS_ON } from '../poller/alerts/rules/standbyDisabled';
import { NOT_READ, PAUSED } from './copy';
import type { Interval } from './quietStretch';
import {
	earlyBar,
	fromStandbyTimer,
	holds,
	isMeasured,
	judgeTiming,
	MIN_REPEATS,
	observeOnsets,
	type Pattern,
	type StandbyTiming,
	type Unresolved,
} from './standbyTiming';
import { elapsed } from './timerReset';

// See the `src/inspection/earlyStandby.ts` row in src/core/server/AGENTS.md.

const HOUR = 3600;
const DAY = 24 * HOUR;
export const EARLY_STANDBY_WINDOW_SECONDS = 7 * DAY;

export type EarlyStandbyOutcome =
	| 'unsupported'
	| 'always_on'
	| 'no_standby'
	| 'short_timer'
	| 'not_recording'
	| 'no_platter'
	| 'few_standbys'
	| 'few_timed'
	| Exclude<Pattern, 'nothing_compared'>;

export type EarlyStandbyMember = {
	diskId: number;
	standby: string | null;
	standbyChangedAt: number | null;
	unsupported: boolean;
};

export type EarlyStandbyObservation = {
	outcome: EarlyStandbyOutcome;
	standby: string | null;
	timerSeconds: number | null;
	window: Interval;
	standbyChangedAt: number | null;
	// Standbys an idle timer could have caused, measured or not.
	standbys: number;
	timing: StandbyTiming | null;
	unmeasured: { count: number; why: Unresolved[] };
};

// Async so the page can load it in slices; see `evidenceMinutes`.
export async function observeEarlyStandby(
	db: Database,
	members: EarlyStandbyMember[],
	now: number,
	opts: { pollIntervalSeconds: number; recording: boolean },
): Promise<Map<number, EarlyStandbyObservation>> {
	// As in `observeTimerReset`: a recorder within its usual lag is pending, not missing.
	const recordedTo = platterRecordedTo(db);
	const to = recordedTo !== null && now - recordedTo <= PENDING_MS / 1000 ? Math.min(now, recordedTo) : now;
	const from = now - EARLY_STANDBY_WINDOW_SECONDS;
	const observed = powerPollSpans(db, from, to);
	// Standbys from before both were recorded, or already pruned, could never be timed.
	const outer = { from: Math.max(from, firstPlatterMinute(db) ?? to, observed[0]?.from ?? to), to };
	const out = new Map<number, EarlyStandbyObservation>();
	const candidates: { diskId: number; seconds: number; states: StateReading[]; seen: EarlyStandbyObservation }[] = [];

	for (const m of members) {
		const seconds = m.standby !== null && /^\d+$/.test(m.standby) ? Number(m.standby) * 60 : 0;
		const changed = m.standbyChangedAt !== null && m.standbyChangedAt > outer.from;
		const seen: EarlyStandbyObservation = {
			outcome: 'no_standby',
			standby: m.standby,
			timerSeconds: seconds || null,
			window: { from: changed ? m.standbyChangedAt! : outer.from, to },
			standbyChangedAt: m.standbyChangedAt,
			standbys: 0,
			timing: null,
			unmeasured: { count: 0, why: [] },
		};
		out.set(m.diskId, seen);
		if (m.unsupported) seen.outcome = 'unsupported';
		else if (m.standby === ALWAYS_ON) seen.outcome = 'always_on';
		else if (seconds === 0) seen.outcome = 'no_standby';
		else if (earlyBar(seconds) <= 0) seen.outcome = 'short_timer';
		else if (outer.from >= to) seen.outcome = opts.recording ? 'no_platter' : 'not_recording';
		else {
			const states = stateReadings(db, m.diskId, seen.window.from, to);
			// With no minutes nothing is measured, but every standby is still listed.
			const listed = observeOnsets({ minutes: [], states, observed: [] }, seen.window, opts.pollIntervalSeconds);
			seen.standbys = listed.filter(fromStandbyTimer).length;
			if (seen.standbys < MIN_REPEATS) seen.outcome = opts.recording ? 'few_standbys' : 'not_recording';
			else candidates.push({ diskId: m.diskId, seconds, states, seen });
			await yieldToEventLoop();
		}
	}
	if (candidates.length === 0) return out;

	// Platter minutes are the costly read, so only drives that could still show a pattern get one.
	const scanned = { from: Math.min(...candidates.map(c => c.seen.window.from)), to };
	const platter = await evidenceMinutes(
		db,
		scanned,
		candidates.map(c => c.diskId),
	);
	for (const { diskId, seconds, states, seen } of candidates) {
		const h = { minutes: platter.get(diskId)!, states, observed };
		const onsets = observeOnsets(h, seen.window, opts.pollIntervalSeconds).filter(fromStandbyTimer);
		const timing = judgeTiming(onsets, seconds, h, seen.window);
		const why = new Set(onsets.flatMap(o => (isMeasured(o) ? [] : o.unresolved)));
		// Paused like its sibling rows, but the evidence gathered so far still shows.
		seen.outcome = opts.recording ? outcomeOf(timing, onsets.length) : 'not_recording';
		seen.timing = timing;
		seen.unmeasured = { count: onsets.length - timing.compared, why: [...why] };
		await yieldToEventLoop();
	}
	return out;
}

// The timed standbys speak for the rest only when they are at least half of them.
function outcomeOf(t: StandbyTiming, standbys: number): EarlyStandbyOutcome {
	return t.pattern === 'nothing_compared' || t.compared * 2 < standbys ? 'few_timed' : t.pattern;
}

const UNMEASURED_COPY: Record<Unresolved, string> = {
	unsampled: 'missing platter samples',
	reset: 'platter counters that reset',
	unobserved: 'missing power-state reads',
	state_unknown: 'an unreadable power state',
	truncated: 'no earlier power state',
	no_io_anchor: 'no measured I/O since the standby before',
	io_in_standby_minute: 'I/O in the same minute',
};

const LIMITS = 'SpinWatch cannot tell if the drive, a script or a schedule set this timing, or if the motor stopped.';
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const times = (n: number) => plural(n, 'time');

// Rounded outward, so the range is never stated as narrower than it was measured.
function minuteRange(idle: { min: number; max: number }): string {
	const from = Math.floor(idle.min / 60);
	const to = Math.ceil(idle.max / 60);
	return from === 0 ? `within ${to} min of` : `${from}–${to} min after`;
}

// Rounds down, but an hour short of a whole day is that day: the recorder always lags a little.
function days(seconds: number): string {
	const n = Math.floor((seconds + HOUR) / DAY);
	return n >= 2 ? `${n} days` : elapsed(seconds >= HOUR ? Math.floor(seconds / HOUR) * HOUR : seconds);
}
const ago = (now: number, t: number) => `${days(Math.max(60, now - t))} ago`;

function period(o: EarlyStandbyObservation, now: number): string {
	const changed = o.standbyChangedAt;
	return changed !== null && changed === o.window.from
		? `since HDD Standby changed ${ago(now, changed)}`
		: `in the last ${days(o.window.to - o.window.from)}`;
}

// `resetFlagged`: the drive's timer-reset row is a warning, which could read as contradicting this one.
export function earlyStandbyCheck(
	o: EarlyStandbyObservation | undefined,
	now: number,
	resetFlagged = false,
): InspectionCheck {
	const facts: InspectionFact[] = [];
	const verdict = (v: InspectionCheck['verdict'], summary: string): InspectionCheck => ({
		id: 'early_standby',
		input: 'Standby sooner than configured',
		issues: [],
		verdict: v,
		summary,
		facts,
		alerts: [],
	});
	if (!o)
		return verdict('unknown', 'This drive’s settings or history changed while they were being read. Reload the page.');

	const t = o.timing;
	const shape = o.outcome === 'few_timed' ? null : t?.typical;
	if (t && o.timerSeconds !== null) {
		facts.push({ label: 'HDD Standby', value: standbyLabel(o.standby!) });
		if (shape) {
			facts.push(
				{ label: 'Typical standby', value: `${minuteRange({ min: shape.from, max: shape.to })} the last I/O` },
				{ label: 'Last one that fit', value: ago(now, t.lastFit!) },
			);
			if (t.latest!.at !== t.lastFit)
				facts.push({
					label: 'Latest timed standby',
					value: `${ago(now, t.latest!.at)}, ${minuteRange(t.latest!.idle)} the last I/O`,
				});
		}
		facts.push(
			{ label: 'Standbys timed', value: `${t.compared} of ${o.standbys}` },
			{
				label: `Early (under ${elapsed(earlyBar(o.timerSeconds))})`,
				value: `${t.early}${t.fitting > 1 ? `, ${t.fitting === t.early ? 'all' : t.fitting} with similar timing` : ''}`,
			},
		);
		if (t.late > 0) facts.push({ label: 'Not early', value: String(t.late) });
		if (t.undecided > 0) facts.push({ label: 'Too close to tell', value: String(t.undecided) });
		if (shape) {
			facts.push({
				label: `Quiet over ${Math.round(t.longerThan / 60)} min, still awake`,
				value: times(t.periods.longer),
			});
			if (t.periods.incomplete > 0)
				facts.push({ label: 'Quiet periods with gaps', value: `${t.periods.incomplete}, which could hide more` });
		}
		if (o.unmeasured.count > 0) {
			const why = o.unmeasured.why.map(w => UNMEASURED_COPY[w]);
			facts.push({
				label: 'Standbys not timed',
				value: `${o.unmeasured.count}${why.length > 0 ? `: ${joinList(why)}` : ''}`,
			});
		}
	}

	const timer = o.standby === null ? '' : standbyLabel(o.standby);
	const when = period(o, now);
	switch (o.outcome) {
		case 'unsupported':
			return verdict('unknown', NOT_READ);
		case 'always_on':
			return verdict('none', 'Not applicable: HDD Standby is Always On, so there is no time to compare against.');
		case 'no_standby':
			return verdict(
				'none',
				o.standby === null
					? 'Not applicable: TrueNAS has not reported this drive’s HDD Standby.'
					: `Not applicable: HDD Standby reads “${o.standby}”, which is not a time SpinWatch can compare against.`,
			);
		case 'short_timer':
			return verdict('none', `Not applicable: ${timer} is too short to tell early standby from normal timing.`);
		case 'not_recording':
			return verdict('unknown', PAUSED);
		case 'few_standbys':
			return verdict(
				'unknown',
				`Reported standby ${times(o.standbys)} ${when}. A pattern needs at least ${MIN_REPEATS}.`,
			);
		case 'no_platter':
			return verdict('unknown', 'No platter I/O recorded alongside its power state yet, so standby cannot be timed.');
		case 'few_timed':
			return verdict(
				'unknown',
				`Reported standby ${times(o.standbys)} ${when}, but ${t!.compared === 0 ? 'none' : `only ${t!.compared}`} could be timed from its last I/O.`,
			);
		case 'undecided':
			return verdict('unknown', `Cannot tell: every standby timed ${when} was too close to call against ${timer}.`);
		case 'none_early':
			return verdict('none', `No early standby ${when}, of ${t!.compared} timed.`);
		case 'some_early':
			return verdict(
				'unknown',
				`${t!.early} of ${plural(t!.compared, 'timed standby')} ${when} came sooner than ${timer}, but without a regular pattern.`,
			);
		case 'one_clock_time':
			return verdict(
				'unknown',
				`${t!.fitting} of ${t!.compared} timed standbys ${when} came sooner than ${timer}, nearly all at one time of day. A scheduled job could explain that.`,
			);
		case 'regular_onsets_only':
		case 'repeated_early':
			return verdict('info', patternSummary(t!, timer, when, resetFlagged));
	}
}

function patternSummary(t: StandbyTiming, timer: string, when: string, resetFlagged: boolean): string {
	const { longer, incomplete } = t.periods;
	const range = minuteRange({ min: t.typical!.from, max: t.typical!.to });
	const parts = [
		`${when[0]!.toUpperCase()}${when.slice(1)}, ${t.fitting} of ${t.compared} timed standbys were reported ${range} the last I/O. HDD Standby is ${timer}.`,
	];
	if (t.differedSince > 0) {
		parts.push(`${plural(t.differedSince, 'later one')} differed.`);
	}
	if (longer > 0) {
		parts.push(`It also stayed awake through ${plural(longer, 'longer quiet period')}, so this does not always hold.`);
	}
	// Said only when quiet periods that could not be followed might overturn the pattern.
	if (!holds(t.fitting, t.compared + longer + incomplete) && incomplete > 0) {
		parts.push(`Gaps in ${plural(incomplete, 'other quiet period')} could hide exceptions.`);
	}
	if (resetFlagged)
		parts.push('The “Possible idle timer resets” row covers a time it stayed awake longer. Both can be true.');
	return [...parts, LIMITS].join(' ');
}
