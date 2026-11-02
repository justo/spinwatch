import type { DiskState, Coverage } from '../../../api';
import { UNKNOWN_STATE } from '@spinwatch/shared';
import type { TimelineSegment, TimelinePowerState } from '@spinwatch/shared';

// Values MUST be POWER_STATES keys. Extend this map (and the registry) as the
// probe resolves finer levels — no other code changes.
const RAW_MAP: Record<string, TimelinePowerState> = {
	ACTIVE: 'active',
	IDLE: 'idle',
	IDLE_A: 'idle',
	IDLE_B: 'idle',
	// IDLE_C is reduced-RPM idle: the platters are still turning, which is why
	// the probe marks 0x83 spinning (drives/powermode.go) and hdddb tiers it
	// low_power rather than sleep. It sat in `standby` — an asleep:true state —
	// so it inflated asleep% and fired a wake on IDLE_C → spinning, where
	// nothing ever spun up.
	IDLE_C: 'idle_c',
	// STANDBY, STANDBY_Y and STANDBY_Z are one physical condition: motor off,
	// platters stopped, a spin-up required to leave. Splitting STANDBY_Z out
	// coloured that condition by firmware verbosity — a non-EPC drive reporting
	// bare STANDBY drew a different band than an EPC drive in STANDBY_Z.
	STANDBY: 'standby',
	STANDBY_Y: 'standby',
	STANDBY_Z: 'standby',
	// `sleep` is ATA SLEEP alone: no EPC timer reaches it (epc.go reads five,
	// none for sleep), only an explicit command, and leaving it needs a bus
	// reset. Kept separate because it is the one power state that costs more
	// than a spin-up to exit.
	SLEEP: 'sleep',
	// Present, but the probe could not read a power mode (#204). This entry is
	// load-bearing: without it the fallback below collapses UNREADABLE into
	// `unknown`, which is drawn as the NO DATA hatch and means "SpinWatch was
	// not watching" — blaming the monitor for a drive that would not answer,
	// and erasing the distinction this state exists to draw.
	UNREADABLE: 'unreadable',
	// A non-ATA drive (#356). Same reason: it was watched, so it must not hatch as NO DATA.
	UNSUPPORTED: 'unsupported',
	// Output the poller could not interpret, which hdddb tiers unreadable (#396).
	UNKNOWN: 'unreadable',
};

// Cap the open tail at the last sighting and hatch the rest. Clamped forward of
// that segment's own start: a stamp older than the final transition would
// otherwise mint a segment that ends before it begins.
function closeAtAbsence(raw: TimelineSegment[], absentSince: number): void {
	const tail = raw[raw.length - 1];
	if (!tail || tail.endedAt !== null) return;
	const at = Math.max(absentSince, tail.startedAt);
	tail.endedAt = at;
	raw.push({ startedAt: at, endedAt: null, state: UNKNOWN_STATE });
}

export function rawToTimelineState(raw: string): TimelinePowerState {
	return RAW_MAP[raw] ?? UNKNOWN_STATE;
}

// Build contiguous ms segments from second-resolution disk states, then carve
// out daemon-coverage gaps as `unknown` (we have no evidence during downtime).
// `now` is epoch ms. States/coverage timestamps are epoch seconds.
//
// `absentSince` (epoch ms) is when the probe stopped reporting the drive. The
// last state a disk was seen in is held open — endedAt null, drawn to now — so
// without it a pulled drive keeps painting its final band across every hour it
// has been out of the machine (#286). Nothing observed it; it hatches.
export function buildSegments(
	states: DiskState[],
	coverage: Coverage[],
	now: number,
	absentSince?: number | null,
): TimelineSegment[] {
	if (states.length === 0) return [];
	const ordered = [...states].sort((a, b) => a.recorded_at - b.recorded_at);
	const raw: TimelineSegment[] = ordered.map((s, i) => ({
		startedAt: s.recorded_at * 1000,
		endedAt: i + 1 < ordered.length ? ordered[i + 1].recorded_at * 1000 : null,
		state: rawToTimelineState(s.raw_state),
	}));

	if (absentSince != null) closeAtAbsence(raw, absentSince);

	if (coverage.length === 0) return raw;

	// Covered intervals in ms; anything in [first.start, now] not covered → unknown.
	const covered = [...coverage]
		.map(c => ({ s: c.started_at * 1000, e: c.effective_end * 1000 }))
		.sort((a, b) => a.s - b.s);

	const out: TimelineSegment[] = [];
	const clip = (seg: TimelineSegment) => {
		const segEnd = seg.endedAt ?? now;
		let cursor = seg.startedAt;
		for (const c of covered) {
			if (c.e <= cursor || c.s >= segEnd) continue;
			if (c.s > cursor) out.push({ startedAt: cursor, endedAt: c.s, state: UNKNOWN_STATE });
			const a = Math.max(cursor, c.s),
				b = Math.min(segEnd, c.e);
			out.push({ startedAt: a, endedAt: seg.endedAt === null && b === segEnd ? null : b, state: seg.state });
			cursor = b;
		}
		if (cursor < segEnd) out.push({ startedAt: cursor, endedAt: seg.endedAt, state: UNKNOWN_STATE });
	};
	raw.forEach(clip);
	return out;
}

// Fold a live SSE state change into an already-built segment list, so a drive that
// spins up or parks shows on the timeline immediately instead of waiting for the
// next poll of the history endpoints. Everything from `at` onward is superseded:
// the tail of a built list is the speculative `unknown` band buildSegments paints
// from the last coverage heartbeat to the window edge, and a transition observed
// at `at` is better evidence than that. The next refetch reconciles against the
// server's own view.
export function appendLiveSegment(
	segments: TimelineSegment[],
	at: number,
	state: TimelinePowerState,
): TimelineSegment[] {
	// An event older than everything we hold says nothing about the tail — splicing
	// it in would truncate the whole list down to one open segment.
	if (segments.length > 0 && at <= segments[0].startedAt) return segments;

	const kept: TimelineSegment[] = [];
	for (const s of segments) {
		if (s.startedAt >= at) continue;
		kept.push(s.endedAt === null || s.endedAt > at ? { ...s, endedAt: at } : s);
	}

	// Same state continuing (a re-report, or a transition we already folded in):
	// re-open the tail rather than splitting one band into two identical ones.
	const last = kept[kept.length - 1];
	if (last && last.state === state) {
		kept[kept.length - 1] = { ...last, endedAt: null };
		return kept;
	}

	kept.push({ startedAt: at, endedAt: null, state });
	return kept;
}
