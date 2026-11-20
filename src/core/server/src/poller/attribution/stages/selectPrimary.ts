// Stage 6 — selectPrimary. Marks the single most likely cause with is_primary,
// re-run by the poll loop across the merged file + txg + zfs + journal rows.

import type { WakeAttribution } from '../../../db';
import type { PipelineContext } from '../pipeline';
import { flushExplainers } from './explain';

// Seconds from a cause's last *known* pre-wake activity to the wake. A
// straddling window falls back to its first event rather than the 0 that
// clamping to the wake would hand it.
function distanceToWake(a: WakeAttribution, wakeUnix: number | null): number {
	if (wakeUnix === null) return Math.max(0, -a.last_event_at); // no wake time: latest-first
	if (a.last_event_at <= wakeUnix) return wakeUnix - a.last_event_at;
	if (a.first_event_at <= wakeUnix) return wakeUnix - a.first_event_at;
	return Number.POSITIVE_INFINITY; // entirely after the wake: a responder, not a cause
}

// Score is a file-side signal (write, dataset); a non-file cause has none, so it
// cannot separate one from anything — only two file rows that differ.
function scoreSeparates(a: WakeAttribution, b: WakeAttribution): boolean {
	return a.score != null && b.score != null && a.score !== b.score;
}

// Ranks on proximity (#298): a parked drive stayed asleep through the oldest
// access in the window. A flush lends an explaining writer its proximity (#299),
// and a row the evidence cannot separate from the primary is a `tie`.
export function selectPrimary(attrs: WakeAttribution[], ctx?: Pick<PipelineContext, 'wakeAt'>): WakeAttribution[] {
	const wakeUnix = ctx?.wakeAt ? Math.floor(ctx.wakeAt.getTime() / 1000) : null;
	const candidate = attrs.map(a => a.confidence !== 'low');
	const distance = attrs.map(a => distanceToWake(a, wakeUnix));

	const flushes = new Map<number, number[]>();
	for (const [ti, writers] of flushExplainers(attrs)) {
		const live = writers.filter(w => candidate[w]);
		if (!candidate[ti] || live.length === 0) continue;
		for (const w of live) distance[w] = Math.min(distance[w]!, distance[ti]!);
		candidate[ti] = false;
		flushes.set(ti, live);
	}

	let p = -1;
	for (let i = 0; i < attrs.length; i++) {
		if (!candidate[i]) continue;
		if (
			p === -1 ||
			distance[i]! < distance[p]! ||
			(distance[i] === distance[p] && (attrs[i]!.score ?? 0) > (attrs[p]!.score ?? 0))
		) {
			p = i;
		}
	}

	// UNVALIDATED(#283): an exact-second tie band. txg is sampled every 5s and zfs
	// status every 15s, so a near-tie across them may be jitter, ranked as evidence.
	const tied = attrs.map(
		(a, i) =>
			p !== -1 &&
			i !== p &&
			candidate[i]! &&
			distance[i] === distance[p] &&
			a.process_name !== attrs[p]!.process_name &&
			!scoreSeparates(a, attrs[p]!),
	);
	// Always assigned, undefined when none: the pipeline's own pass must not leak
	// a relation into the loop's pass over the merged rows.
	const relation = (i: number): WakeAttribution['relation'] => {
		if (tied[i]) return 'tie';
		return flushes.get(i)?.some(w => w === p || tied[w]) ? 'flush' : undefined;
	};
	return attrs.map((a, i) => ({ ...a, is_primary: i === p, relation: relation(i) }));
}
