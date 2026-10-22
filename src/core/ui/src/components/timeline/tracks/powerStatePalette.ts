// Palette and window stats for the power track, keyed by POWER_STATES keys
// rather than a hardcoded union: adding a level upstream means one colour entry
// here, and stats keep working because they read the registry's `asleep` flag
// rather than naming states.
import { POWER_STATE_BY_KEY, UNKNOWN_STATE, isUnreadable, isUnsupported } from '@spinwatch/shared';
import type { TimelinePowerState, TimelineSegment, VdevSeverity } from '@spinwatch/shared';
import type { TimeWindow } from '../lib/timeWindow';
import { hatchUrl } from '../lib/hatch';

export interface StateStyle {
	fill: string; // band background colour
	text: string; // legible label colour over the (dark) band
}

// So a newly-registered state renders unstyled rather than blank; paletteFor
// never throws.
export const FALLBACK_STYLE: StateStyle = { fill: '#1B2740', text: '#8FA0C4' };

// `active` and `idle` deliberately share one fill. ATA CHECK POWER MODE answers
// 0xFF for both, which smartctl spells "ACTIVE or IDLE" and the poller folds to
// ACTIVE — so a separate, brighter band for `active` would grade a drive on a
// reading that does not distinguish the two. A drive reporting an EPC IDLE_A/_B
// differs from that indeterminate answer by well under a watt in any case. The
// crosshair still names the raw state; real I/O intensity is the ACTIVITY and
// PROCESSES tracks' job, which measure it instead of inferring it.
const SPINNING: StateStyle = { fill: '#3FA8CE', text: '#7FD3E8' };

// The remaining ramp is spaced by perceptual lightness (CIE L*) in proportion to
// what each state actually draws on a 3.5" enterprise drive, so a darker band is
// a smaller power bill rather than just a different category:
//
//   spinning  ~6.5 W   L* 65
//   idle_c    ~2.8 W   L* 33   (interpolated on watts between its neighbours)
//   standby   ~0.9 W   L* 17
//   sleep     ~0.6 W   L* 10
//
// Strict proportionality would put standby near L* 10 and sleep below the panel
// background, so the bottom two are lifted off the floor and keep their order by
// a smaller margin than watts alone would give them. Everything above standby is
// on the watt scale.
//
// `standby` takes the deep navy because it IS the floor in practice: STANDBY /
// STANDBY_Y / STANDBY_Z all mean motor off, and no EPC timer goes lower. `sleep`
// is a shade darker only to mark ATA SLEEP as the state past the floor —
// command-only, and a bus reset to leave.
const STATE_STYLES: Record<string, StateStyle> = {
	active: SPINNING,
	idle: SPINNING,
	idle_c: { fill: '#24536B', text: '#8FBBD0' },
	standby: { fill: '#1E2A44', text: '#9AADD0' },
	sleep: { fill: '#141C2F', text: '#7E92BC' },
	// Present but unreadable (#204): a solid amber-grey, deliberately unlike
	// both the cyan power ramp and the no-data hatch. Solid because the drive
	// *was* being watched — the gap is in what it would tell us, not in our
	// coverage — and off-ramp because it is not a power level at all.
	unreadable: { fill: '#4A4436', text: '#C9B98A' },
	// A non-ATA drive (#356): hue-free grey, off the cyan ramp and off
	// unreadable's amber. Tinted below, since ZFS's view is all its band can carry.
	unsupported: { fill: '#3A3D44', text: '#AEB2BB' },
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
const WARNING_SPINNING: StateStyle = { fill: '#D9953F', text: '#F0C489' };
const WARNING_STYLES: Record<string, StateStyle> = {
	active: WARNING_SPINNING,
	idle: WARNING_SPINNING,
	idle_c: { fill: '#6B4C24', text: '#E0BE8C' },
	standby: { fill: '#382914', text: '#D8B183' },
	sleep: { fill: '#241A0D', text: '#C09763' },
	unreadable: { fill: '#5A4A28', text: '#E0C68F' },
	unsupported: { fill: '#4A4339', text: '#CFC0A3' },
	unknown: { fill: '#151E30', text: '#6E84B0' },
};

const CRITICAL_SPINNING: StateStyle = { fill: '#C25A5A', text: '#F09595' };
const CRITICAL_STYLES: Record<string, StateStyle> = {
	active: CRITICAL_SPINNING,
	idle: CRITICAL_SPINNING,
	idle_c: { fill: '#68302F', text: '#E09B9B' },
	standby: { fill: '#421919', text: '#DC8A8A' },
	sleep: { fill: '#2B1010', text: '#C46A6A' },
	unreadable: { fill: '#4E3630', text: '#D9A196' },
	unsupported: { fill: '#4A3B3B', text: '#D3AFAF' },
	unknown: { fill: '#151E30', text: '#6E84B0' },
};

const RAMPS: Record<VdevSeverity, Record<string, StateStyle>> = {
	normal: STATE_STYLES,
	warning: WARNING_STYLES,
	critical: CRITICAL_STYLES,
};

// Severity defaults to `normal`, so callers that predate tinting keep the plain
// ramp untouched.
export function paletteFor(state: TimelinePowerState, severity: VdevSeverity = 'normal'): StateStyle {
	return (RAMPS[severity] ?? STATE_STYLES)[state] ?? FALLBACK_STYLE;
}

// Cyan hairline hatch over deep navy — the "no monitoring data" fill.
export const NODATA_HATCH = hatchUrl({ line: '#7CE7FF', opacity: 0.5, bg: '#0C1426' });

// Muted diagonal weave for the not-yet-loaded region left of loadedStart.
export const SKELETON_HATCH = hatchUrl({ line: '#6E84B0', opacity: 0.3, tile: 10, strokeWidth: 1 });

// ── Window stats — derived from the registry, never from named states ──

export const isAsleep = (s: TimelinePowerState): boolean => POWER_STATE_BY_KEY[s]?.asleep === true;
// No evidence of a power level: not watching, could not tell (#204), or never asked (#356).
export const isUnevidenced = (s: TimelinePowerState): boolean =>
	s === UNKNOWN_STATE || isUnreadable(s) || isUnsupported(s);
// "Awake" = a *known*, non-asleep state. Unevidenced states are excluded: counting
// them as awake would be the same guess as asleep, in the other direction.
export const isAwake = (s: TimelinePowerState): boolean =>
	!isUnevidenced(s) && POWER_STATE_BY_KEY[s] !== undefined && !isAsleep(s);

export interface WindowStats {
	asleepPct: number | null; // % of *evidenced* time spent asleep (unknown excluded); null while an unsupported drive is in the window
	wakes: number; // awake runs whose last evidenced state before them was asleep
}

// Clips segments to the window (ongoing → now). asleep% excludes UNKNOWN from
// the denominator: there is no evidence during downtime, so it must not dilute
// the ratio.
export function windowStats(segments: TimelineSegment[], window: TimeWindow, now: number): WindowStats {
	const { start, end } = window;
	const ordered = [...segments].sort((a, b) => a.startedAt - b.startedAt);
	let asleepMs = 0;
	let unknownMs = 0;
	let unsupported = false;
	let wakes = 0;
	// Looks back past unevidenced states, and before the window: a run already
	// awake when the window opens, or resumed after a restart, is not a wake.
	let lastEvidenced: TimelinePowerState | null = null;
	for (const s of ordered) {
		const e = s.endedAt ?? now;
		const a = Math.max(s.startedAt, start);
		const b = Math.min(e, end);
		const evidenced = !isUnevidenced(s.state);
		if (b > a && isAwake(s.state) && lastEvidenced !== null && isAsleep(lastEvidenced) && s.startedAt >= start) wakes++;
		if (evidenced) lastEvidenced = s.state;
		if (b <= a) continue;
		const dur = b - a;
		if (isAsleep(s.state)) asleepMs += dur;
		// Unevidenced time leaves the denominator, same as no-data. #204 proposed
		// counting UNREADABLE as evidenced, but asleep% is asleep time over
		// *evidenced* time, and an unreadable stretch is not evidence the drive was
		// awake — including it would silently assert "not asleep" from a
		// non-observation, which is the guess this change exists to remove.
		if (!evidenced) unknownMs += dur;
		if (s.state === 'unsupported') unsupported = true;
	}
	// A drive whose state is never read could have been spinning, so no share can be claimed (#356).
	if (unsupported) return { asleepPct: null, wakes };
	const denom = Math.max(1, end - start - unknownMs);
	return { asleepPct: Math.round((asleepMs / denom) * 100), wakes };
}

// Weighted by evidenced time, UNKNOWN excluded as in windowStats. Null when the
// window holds no evidence at all.
export function fleetAsleepPct(lists: TimelineSegment[][], window: TimeWindow, now: number): number | null {
	const { start, end } = window;
	let asleepMs = 0;
	let evidencedMs = 0;
	for (const segments of lists) {
		for (const s of segments) {
			// Same exclusion as windowStats: unevidenced time is not awake time.
			if (isUnevidenced(s.state)) continue;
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
