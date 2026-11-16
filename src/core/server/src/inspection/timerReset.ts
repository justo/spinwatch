import type { Database } from 'bun:sqlite';
import { type InspectionCheck, type InspectionFact, PENDING_MS } from '@spinwatch/shared';
import { tierHistory } from '../db/queries/disks';
import { PLATTER_BUCKET_SECONDS, platterMinutes, platterRecordedTo } from '../db/queries/platterIo';
import { powerPollSpans } from '../db/queries/powerPolls';
import { joinList, standbyLabel } from '../poller/alerts/rules/poolMemberNotSleeping';
import { ALWAYS_ON } from '../poller/alerts/rules/standbyDisabled';
import type { EpcTimers } from '../poller/probe-client';
import { NOT_READ, PAUSED } from './copy';
import {
	type Gap,
	type Interval,
	longest,
	type QuietStretch,
	qualifying,
	type StretchScan,
	scanQuietStretches,
	type Unresolved,
} from './quietStretch';

// See the `src/inspection/timerReset.ts` row in src/core/server/CLAUDE.md.

export const TIMER_RESET_WINDOW_SECONDS = 86_400;
// UNVALIDATED(#419): that firmware sleeps within T plus this grace (one HGST pool slept ~5 min late
// at T=30 min). A model later than that flags as having its timer reset when nothing is resetting it.
function graceSeconds(timer: number): number {
	return Math.round(Math.min(Math.max(timer / 3, 5 * 60), 20 * 60));
}

export type TimerResetOutcome =
	| 'raises'
	| 'always_on'
	| 'no_standby'
	| 'unsupported'
	| 'not_recording'
	| 'standby_changed'
	| 'no_platter'
	| 'unresolved'
	| 'slept'
	| 'io_explains';

export type TimerResetMember = {
	diskId: number;
	standby: string | null;
	standbyChangedAt: number | null;
	epc: string | null;
	unsupported: boolean;
};

export type TimerResetOptions = {
	pollIntervalSeconds: number;
	recording: boolean;
	// When core first saw the probe advertise its CHECK POWER MODE poll (#414).
	powerPollSince: number | null;
	windowSeconds?: number;
};

export type TimerResetObservation = {
	diskId: number;
	outcome: TimerResetOutcome;
	standby: string | null;
	timerSeconds: number | null;
	pollSeconds: number;
	thresholdSeconds: number | null;
	window: Interval;
	standbyChangedAt: number | null;
	// What the drive reports in EPC Standby Z, when it reports one at all.
	driveTimer: 'disabled' | number | null;
	powerPollSince: number | null;
	scan: StretchScan | null;
	qualifying: QuietStretch[];
	longestQuiet: QuietStretch | null;
	unresolved: Unresolved | null;
};

// Every gate, for every member, from one ordered scan of `platter_io`. A future
// alert rule filters `outcome === 'raises'` rather than re-deriving it (#418).
export function observeTimerReset(
	db: Database,
	members: TimerResetMember[],
	now: number,
	opts: TimerResetOptions,
): Map<number, TimerResetObservation> {
	const pollSeconds = opts.pollIntervalSeconds;
	const windowSeconds = opts.windowSeconds ?? TIMER_RESET_WINDOW_SECONDS;
	// Only a recorder within its usual lag is pending; one further behind has
	// stopped, and the minutes since are unsampled.
	const recordedTo = platterRecordedTo(db);
	const to = recordedTo !== null && now - recordedTo <= PENDING_MS / 1000 ? Math.min(now, recordedTo) : now;
	const outer = { from: now - windowSeconds, to };

	const scanned = members.filter(m => !m.unsupported && timerSeconds(m.standby) !== null);
	const platter = platterMinutes(db, outer, new Set(scanned.map(m => m.diskId)));
	const observed = powerPollSpans(db, outer.from, outer.to);

	const out = new Map<number, TimerResetObservation>();
	for (const m of members) {
		const timer = timerSeconds(m.standby);
		const threshold = timer === null ? null : timer + graceSeconds(timer) + pollSeconds + PLATTER_BUCKET_SECONDS;
		const changed = m.standbyChangedAt !== null && m.standbyChangedAt > outer.from;
		const window = { from: changed ? m.standbyChangedAt! : outer.from, to };
		const base: TimerResetObservation = {
			diskId: m.diskId,
			outcome: 'no_standby',
			standby: m.standby,
			timerSeconds: timer,
			pollSeconds,
			thresholdSeconds: threshold,
			window,
			standbyChangedAt: changed ? m.standbyChangedAt : null,
			driveTimer: driveTimer(m.epc),
			powerPollSince: opts.powerPollSince,
			scan: null,
			qualifying: [],
			longestQuiet: null,
			unresolved: null,
		};
		const set = (o: Partial<TimerResetObservation>) => out.set(m.diskId, { ...base, ...o });
		if (m.unsupported) set({ outcome: 'unsupported' });
		else if (m.standby === ALWAYS_ON) set({ outcome: 'always_on' });
		else if (timer === null || threshold === null) set({ outcome: 'no_standby' });
		else if (changed && now - m.standbyChangedAt! <= threshold) set({ outcome: 'standby_changed' });
		else {
			const minutes = platter.get(m.diskId) ?? [];
			const scan = scanQuietStretches({
				window,
				minutes,
				states: tierHistory(db, m.diskId, window.from, window.to),
				observed,
			});
			const q = qualifying(scan, threshold);
			const measured = scan.measured > 0;
			set({
				// Paused like its sibling rows, but the evidence gathered so far still shows.
				outcome: !opts.recording ? 'not_recording' : measured ? outcomeOf(scan, q) : 'no_platter',
				scan,
				qualifying: q.stretches,
				longestQuiet: q.stretches[0] ?? longest(scan.stretches),
				unresolved: measured ? (q.unresolved[0] ?? null) : null,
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

export function driveTimer(raw: string | null): TimerResetObservation['driveTimer'] {
	if (raw === null) return null;
	try {
		const z = (JSON.parse(raw) as EpcTimers).standby_z;
		if (!z) return null;
		return z.enabled && z.ms > 0 ? z.ms / 1000 : 'disabled';
	} catch {
		return null;
	}
}

// Never rounds up: evidence is never stated as longer than it was.
export function elapsed(seconds: number): string {
	const s = Math.max(0, Math.floor(seconds));
	if (s < 60) return `${s} s`;
	if (s < 3600) return s % 60 === 0 ? `${s / 60} min` : `${Math.floor(s / 60)} min ${s % 60} s`;
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

const ago = (now: number, t: number) => `${elapsed(Math.max(60, now - t))} ago`;

const GAP_COPY: Record<Gap, string> = {
	unsampled: 'minutes with no platter sample',
	reset: 'platter counters that reset',
	unobserved: 'time SpinWatch was not reading its power state',
	state_unknown: 'an unreadable power state',
};
const ENDED_COPY: Record<QuietStretch['endedBy'], string> = {
	io: 'platter I/O',
	asleep: 'the drive going to sleep',
	unsampled: 'a gap in platter data',
	reset: 'platter counters resetting',
	unobserved: 'SpinWatch losing its power-state reads',
	state_unknown: 'an unreadable power state',
	window: 'nothing: still quiet at the last measured minute',
};
const CANDIDATES =
	'Commands may be resetting its idle timer without moving data. Candidates: temperature or SMART polling, a vendor tool, SpinWatch’s own periodic reads (a daily identity read and a 6-hourly EPC read, both only while the drive spins, #416), or a timer that never reached the drive (#226).';

function stretchFact(now: number, s: QuietStretch): string {
	const length = `${s.truncated ? 'at least ' : ''}${elapsed(s.seconds)}`;
	const from = `${s.truncated ? 'before ' : ''}${ago(now, s.from)}`;
	return `${length}, from ${from} to ${s.endedBy === 'window' ? 'now' : ago(now, s.to)}`;
}

function raisesSummary(o: TimerResetObservation): string {
	const s = o.longestQuiet!;
	const timer = elapsed(o.timerSeconds!);
	const lead = `Spinning with no platter I/O for ${s.truncated ? 'at least ' : ''}${elapsed(s.seconds)}, beyond the expected standby window for its ${timer} timer${
		s.lowPower ? ' (part of it in reduced-RPM idle, which is still awake)' : ''
	}.`;
	const epc =
		o.driveTimer === 'disabled'
			? ' The drive reports EPC Standby Z disabled; it may still honour HDD Standby.'
			: o.driveTimer !== null && o.driveTimer !== o.timerSeconds
				? ` The drive reports EPC Standby Z as ${elapsed(o.driveTimer)}; this does not verify the ${timer} HDD Standby timer.`
				: '';
	const poll =
		o.powerPollSince === null
			? ' This probe does not report the CHECK POWER MODE poll (#414), so SpinWatch’s own per-tick IDENTIFY may be the cause (#407).'
			: s.from < o.powerPollSince
				? ' This stretch predates SpinWatch’s CHECK POWER MODE poll (#414); before it, every tick sent IDENTIFY, which reset some drives’ timers (#407).'
				: ' SpinWatch’s per-tick poll is a single CHECK POWER MODE (#414).';
	return `${lead} ${CANDIDATES}${epc}${poll}`;
}

export function timerResetCheck(o: TimerResetObservation, now: number): InspectionCheck {
	const threshold = o.thresholdSeconds === null ? '' : elapsed(o.thresholdSeconds);
	const facts: InspectionFact[] = [];
	const applies = !['unsupported', 'always_on', 'no_standby'].includes(o.outcome);
	if (applies && o.standby !== null && o.timerSeconds !== null) {
		facts.push({ label: 'HDD Standby', value: standbyLabel(o.standby) });
		if (o.driveTimer !== null) {
			facts.push({
				label: 'Drive reports (EPC Standby Z)',
				value: o.driveTimer === 'disabled' ? 'disabled' : elapsed(o.driveTimer),
			});
		}
		facts.push({
			label: 'Flags past',
			value: `${threshold} (the timer, ${elapsed(graceSeconds(o.timerSeconds))} grace, one ${elapsed(o.pollSeconds)} poll and one minute)`,
		});
	}
	if (o.standbyChangedAt !== null) facts.push({ label: 'HDD Standby changed', value: ago(now, o.standbyChangedAt) });
	const s = o.longestQuiet;
	if (s) {
		const label = o.qualifying.length > 0 ? 'Longest quiet, spinning' : 'Longest quiet, spinning (under the bar)';
		facts.push({ label, value: stretchFact(now, s) }, { label: 'Ended by', value: ENDED_COPY[s.endedBy] });
		if (s.lowPower) facts.push({ label: 'Power state', value: 'spinning and reduced-RPM idle, awake throughout' });
	}
	if (o.qualifying.length > 1) facts.push({ label: 'Stretches past the bar', value: String(o.qualifying.length) });
	const u = o.unresolved;
	if (u) {
		facts.push({
			label: 'Could not be measured',
			value: `${elapsed(u.seconds)} from ${ago(now, u.from)}: ${joinList(u.gaps.map(g => GAP_COPY[g]))}`,
		});
	}
	if (o.scan) {
		const span = Math.max(1, Math.floor((o.window.to - o.window.from) / PLATTER_BUCKET_SECONDS));
		facts.push({ label: 'Platter measured', value: `${Math.round((o.scan.measured / span) * 100)}% of the window` });
	}

	const since = o.standbyChangedAt === null ? 'in the last 24h' : 'since HDD Standby changed';
	const verdict = (v: InspectionCheck['verdict'], summary: string): InspectionCheck => ({
		id: 'timer_reset',
		input: 'Possible idle timer resets',
		issues: [409],
		status: 'shipped',
		verdict: v,
		summary,
		facts,
		alerts: [],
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
		case 'not_recording':
			return verdict('unknown', PAUSED);
		case 'standby_changed':
			return verdict(
				'unknown',
				`HDD Standby changed to ${standbyLabel(o.standby!)} ${ago(now, o.standbyChangedAt!)}. Nothing is judged until one ${threshold} has passed under the new value.`,
			);
		case 'no_platter':
			return verdict(
				'unknown',
				`No platter I/O recorded for this drive ${since}, so a quiet stretch cannot be measured.`,
			);
		case 'unresolved':
			return verdict(
				'unknown',
				`Cannot rule it out: ${elapsed(u!.seconds)} with no measured I/O and no sleep also had ${joinList(
					u!.gaps.map(g => GAP_COPY[g]),
				)}, long enough to hide a stretch past ${threshold}.`,
			);
		case 'slept':
			return verdict('none', `Slept ${since}, and no quiet, spinning stretch outlasted ${threshold}.`);
		case 'io_explains':
			return verdict(
				'none',
				`Did not sleep ${since}, but no measured quiet, spinning stretch exceeded ${threshold}${
					s ? ` (longest ${elapsed(s.seconds)})` : ''
				}.`,
			);
		case 'raises':
			return verdict('flag', raisesSummary(o));
	}
}
