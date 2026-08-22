// ZFS cause classifier.
//
// Turns the probe's ZFS maintenance samples (scrub/resilver/trim) into wake
// attributions. These tasks keep drives spinning with no userspace file event,
// so they are the cause behind wakes the file pipeline can't explain.
//
// This is the first of the per-cause classifiers under ./causes — adding another
// non-file cause (e.g. SMART polling) is a sibling file here plus a call in the
// poll loop, with no change to the file-event pipeline.

import type { ZfsActivity } from '../../probe-client';
import type { WakeAttribution } from '../../../db';

const KIND_LABEL: Record<string, string> = {
	scrub: 'ZFS scrub',
	resilver: 'ZFS resilver',
	trim: 'ZFS trim',
};

// The probe passes zpool's own vocabulary through and gained three more kinds in
// #210 (rebuild, initialize, expand). A missing entry used to mean an attribution
// written with process_name: undefined, so the label falls back to the kind
// itself — a wake explained by its raw name beats one explained by nothing.
//
// Exported because `maintenance_spans` has to find these rows back by name: a
// span knows its kind, an attribution knows only the label written here, and the
// join between them is what lets a resilver that spun the pool up highlight the
// same way a process that did would (#210). Every entry above is `ZFS ${kind}`
// and the fallback keeps that shape, so the reverse mapping is a prefix — pinned
// by a test rather than left as a coincidence.
export function zfsAttributionLabel(kind: string): string {
	return KIND_LABEL[kind] ?? `ZFS ${kind}`;
}

// buildZfsAttributions collapses activity samples by kind into one attribution
// each. A task observed before the wake is a strong cause (high); one seen only
// after the wake likely started in response to the spin-up (low).
export function buildZfsAttributions(activities: ZfsActivity[], wakeAt: Date, pool: string | null): WakeAttribution[] {
	// Null-tolerant: a probe that predates the nil-slice fix answers `null` here.
	if (!activities || activities.length === 0) return [];
	const wakeUnix = Math.floor(wakeAt.getTime() / 1000);

	type Agg = { firstUnix: number; lastUnix: number; seenBeforeWake: boolean };
	const byKind = new Map<string, Agg>();

	for (const a of activities) {
		const ts = Math.floor(new Date(a.at).getTime() / 1000);
		const g = byKind.get(a.kind);
		if (g) {
			if (ts < g.firstUnix) g.firstUnix = ts;
			if (ts > g.lastUnix) g.lastUnix = ts;
			if (ts <= wakeUnix) g.seenBeforeWake = true;
		} else {
			byKind.set(a.kind, { firstUnix: ts, lastUnix: ts, seenBeforeWake: ts <= wakeUnix });
		}
	}

	const attrs: WakeAttribution[] = [];
	for (const [kind, g] of byKind) {
		attrs.push({
			process_name: zfsAttributionLabel(kind),
			pid: null,
			container_id: null,
			container_name: null,
			pool,
			source: 'zfs',
			read_count: 0,
			write_count: 0,
			first_event_at: g.firstUnix,
			last_event_at: g.lastUnix,
			confidence: g.seenBeforeWake ? 'high' : 'low',
		});
	}
	return attrs;
}
