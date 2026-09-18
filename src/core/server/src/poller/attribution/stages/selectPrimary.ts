// Stage 6 — selectPrimary. Marks the single most likely cause with is_primary,
// re-run by the poll loop across the merged file + txg + zfs + journal rows.

import type { WakeAttribution } from '../../../db';
import type { PipelineContext } from '../pipeline';

// Seconds from a cause's last *known* pre-wake activity to the wake. A
// straddling window falls back to its first event rather than the 0 that
// clamping to the wake would hand it.
function distanceToWake(a: WakeAttribution, wakeUnix: number | null): number {
	if (wakeUnix === null) return Math.max(0, -a.last_event_at); // no wake time: latest-first
	if (a.last_event_at <= wakeUnix) return wakeUnix - a.last_event_at;
	if (a.first_event_at <= wakeUnix) return wakeUnix - a.first_event_at;
	return Number.POSITIVE_INFINITY; // entirely after the wake: a responder, not a cause
}

// Ranks on proximity, not the earliest event (#298): a drive parked for hours
// was not woken by the oldest access in the window — it stayed asleep through
// that one.
export function selectPrimary(attrs: WakeAttribution[], ctx?: Pick<PipelineContext, 'wakeAt'>): WakeAttribution[] {
	const wakeUnix = ctx?.wakeAt ? Math.floor(ctx.wakeAt.getTime() / 1000) : null;

	let primaryIdx = -1;
	for (let i = 0; i < attrs.length; i++) {
		const a = attrs[i]!;
		if (a.confidence === 'low') continue;
		if (primaryIdx === -1) {
			primaryIdx = i;
			continue;
		}
		const best = attrs[primaryIdx]!;
		const da = distanceToWake(a, wakeUnix);
		const db = distanceToWake(best, wakeUnix);
		if (da < db || (da === db && (a.score ?? 0) > (best.score ?? 0))) {
			primaryIdx = i;
		}
	}
	return attrs.map((a, i) => ({ ...a, is_primary: i === primaryIdx }));
}
