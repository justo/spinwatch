// Registry-driven palette + window stats for the power track. Every value is
// keyed by a POWER_STATES key (never a hardcoded union): adding a level upstream
// means adding one entry here for colour, and stats keep working untouched
// because they read the registry's `asleep` flag rather than naming states.
// Colours are ported from the design exploration's panel-data.jsx STATES ramp.
import { POWER_STATE_BY_KEY, UNKNOWN_STATE, isUnreadable } from '@spinwatch/shared';
import type { TimelinePowerState, TimelineSegment, VdevSeverity } from '@spinwatch/shared';
import type { TimeWindow } from '../lib/timeWindow';
import { hatchUrl } from '../lib/hatch';

export interface StateStyle {
	fill: string; // band background colour
	text: string; // legible label colour over the (dark) band
}

// Neutral fallback so a newly-registered state still renders — just unstyled —
// until a colour is chosen for it. paletteFor never throws or blanks.
export const FALLBACK_STYLE: StateStyle = { fill: '#1B2740', text: '#8FA0C4' };

// fill ← STATES[key].color, text ← STATE_TEXT[key] from panel-data.jsx.
const STATE_STYLES: Record<string, StateStyle> = {
	active: { fill: '#7CE7FF', text: '#7CE7FF' },
	idle: { fill: '#3F8FB0', text: '#7FD3E8' },
	standby: { fill: '#5C7A9A', text: '#9AADD0' },
	sleep: { fill: '#2A3A5C', text: '#7E92BC' },
	// Present but unreadable (#204): a solid amber-grey, deliberately unlike
	// both the cyan power ramp and the no-data hatch. Solid because the drive
	// *was* being watched — the gap is in what it would tell us, not in our
	// coverage — and off-ramp because it is not a power level at all.
	unreadable: { fill: '#4A4436', text: '#C9B98A' },
	unknown: { fill: '#151E30', text: '#6E84B0' },
};

// Tinted ramps for a drive ZFS is unhappy about (#209).
//
// The point is to keep *both* readings legible at once. Lightness still encodes
// power state — active is bright, sleep is dark, in the same order and roughly
// the same steps — while hue carries how bad the drive is. A viewer can still
// see when the drive was spinning; the colour tells them it should not be
// trusted while it did.
//
// Hand-picked per state rather than computed from the normal ramp. A single
// blend ratio that reads well against bright cyan turns to mud against the near
// black of `sleep`, so each step is chosen against its own background.
//
// `unknown` is deliberately identical across all three ramps: it means "we were
// not watching", so tinting it would claim knowledge we do not have. `unreadable`
// (#204) is tinted, because there we *were* watching and the drive would not
// answer — which is worth correlating with a vdev that ZFS has faulted.
const WARNING_STYLES: Record<string, StateStyle> = {
	active: { fill: '#FFC56B', text: '#FFD79A' },
	idle: { fill: '#C08A3E', text: '#F0C489' },
	standby: { fill: '#8A6A42', text: '#D8B183' },
	sleep: { fill: '#4A3520', text: '#C09763' },
	unreadable: { fill: '#5A4A28', text: '#E0C68F' },
	unknown: { fill: '#151E30', text: '#6E84B0' },
};

const CRITICAL_STYLES: Record<string, StateStyle> = {
	active: { fill: '#FF8A8A', text: '#FFB0B0' },
	idle: { fill: '#C25A5A', text: '#F09595' },
	standby: { fill: '#8E4444', text: '#DC8A8A' },
	sleep: { fill: '#4A1F1F', text: '#C46A6A' },
	unreadable: { fill: '#4E3630', text: '#D9A196' },
	unknown: { fill: '#151E30', text: '#6E84B0' },
};

const RAMPS: Record<VdevSeverity, Record<string, StateStyle>> = {
	normal: STATE_STYLES,
	warning: WARNING_STYLES,
	critical: CRITICAL_STYLES,
};

// paletteFor resolves a power state to its fill and text colours, tinted by how
// the drive's ZFS vdev state grades. Severity defaults to `normal`, so every
// existing caller keeps the untinted ramp without changing.
export function paletteFor(state: TimelinePowerState, severity: VdevSeverity = 'normal'): StateStyle {
	return (RAMPS[severity] ?? STATE_STYLES)[state] ?? FALLBACK_STYLE;
}

// Cyan hairline hatch over deep navy — the "no monitoring data" fill.
export const NODATA_HATCH = hatchUrl({ line: '#7CE7FF', opacity: 0.5, bg: '#0C1426' });

// Muted diagonal weave for the not-yet-loaded region left of loadedStart.
export const SKELETON_HATCH = hatchUrl({ line: '#6E84B0', opacity: 0.3, tile: 10, strokeWidth: 1 });

// ── Window stats — derived from the registry, never from named states ──

export const isAsleep = (s: TimelinePowerState): boolean => POWER_STATE_BY_KEY[s]?.asleep === true;
// "Awake" = a *known*, non-asleep state that isn't a fallback. UNREADABLE is
// excluded deliberately: it means we could not tell, and counting it as awake
// would be the same guess in the other direction (#204).
export const isAwake = (s: TimelinePowerState): boolean =>
	s !== UNKNOWN_STATE && !isUnreadable(s) && POWER_STATE_BY_KEY[s] !== undefined && !isAsleep(s);

export interface WindowStats {
	asleepPct: number; // % of *evidenced* time spent asleep (unknown excluded)
	wakes: number; // awake runs entered from sleep/unknown/window-start
}

// Clip segments to the window (ongoing → now) and derive asleep% + wake count.
// asleep% excludes UNKNOWN coverage from the denominator — we have no evidence
// during downtime, so it shouldn't dilute the asleep ratio.
export function windowStats(segments: TimelineSegment[], window: TimeWindow, now: number): WindowStats {
	const { start, end } = window;
	const ordered = [...segments].sort((a, b) => a.startedAt - b.startedAt);
	let asleepMs = 0;
	let unknownMs = 0;
	const states: TimelinePowerState[] = [];
	for (const s of ordered) {
		const e = s.endedAt ?? now;
		const a = Math.max(s.startedAt, start);
		const b = Math.min(e, end);
		if (b <= a) continue;
		const dur = b - a;
		if (isAsleep(s.state)) asleepMs += dur;
		// Unevidenced time leaves the denominator, same as no-data. #204 proposed
		// counting UNREADABLE as evidenced, but asleep% is asleep time over
		// *evidenced* time, and an unreadable stretch is not evidence the drive was
		// awake — including it would silently assert "not asleep" from a
		// non-observation, which is the guess this change exists to remove.
		if (s.state === UNKNOWN_STATE || isUnreadable(s.state)) unknownMs += dur;
		states.push(s.state);
	}
	const denom = Math.max(1, end - start - unknownMs);
	const wakes = states.filter((st, i) => isAwake(st) && (i === 0 || !isAwake(states[i - 1]))).length;
	return { asleepPct: Math.round((asleepMs / denom) * 100), wakes };
}

// Fleet-wide asleep % across many drives' segment lists, weighted by evidenced
// time (UNKNOWN excluded from the denominator, as in windowStats). Returns null
// when there's no evidence in the window. Powers the dashboard/timeline stat-pill
// that used to read the old bucketized pool grid.
export function fleetAsleepPct(lists: TimelineSegment[][], window: TimeWindow, now: number): number | null {
	const { start, end } = window;
	let asleepMs = 0;
	let evidencedMs = 0;
	for (const segments of lists) {
		for (const s of segments) {
			// Same exclusion as windowStats: unevidenced time is not awake time.
			if (s.state === UNKNOWN_STATE || isUnreadable(s.state)) continue;
			const e = s.endedAt ?? now;
			const a = Math.max(s.startedAt, start);
			const b = Math.min(e, end);
			if (b <= a) continue;
			evidencedMs += b - a;
			if (isAsleep(s.state)) asleepMs += b - a;
		}
	}
	return evidencedMs === 0 ? null : Math.round((asleepMs / evidencedMs) * 100);
}
