import type { TimelineProcessEvent, TimelineWakeEvent } from '@spinwatch/shared';

// How far outside a session's span a wake may land and still be its doing. The
// access that spins a drive up predates the wake the poller detects (docs/
// REQUIREMENTS.md — "retrospective lookup"), and the probe attributes over a 60s
// window around the event, so the two timestamps disagree by up to a poll tick in
// either direction.
export const WAKE_GRACE_MS = 60_000;

// Which IO sessions woke the pool. A wake event carries the identity it was
// attributed to (process name, or the container name when that is all the probe
// could resolve); this pins that identity to the session it happened inside, so
// the track can paint *the run that caused the spin-up* rather than dropping a
// second, separate mark on the timeline for the same fact.
//
// Returns the input array untouched when nothing changes, and reuses every
// unchanged session object, so a re-derive can't invalidate downstream memos.
export function markWakers(
	sessions: TimelineProcessEvent[],
	wakes: TimelineWakeEvent[],
	now: number,
	grace = WAKE_GRACE_MS,
): TimelineProcessEvent[] {
	if (sessions.length === 0) return sessions;

	// Index by attributed identity so a noisy window costs O(sessions × wakes for
	// that one identity) rather than the full cross product.
	const byWaker = new Map<string, number[]>();
	for (const w of wakes) {
		const at = byWaker.get(w.waker);
		if (at) at.push(w.at);
		else byWaker.set(w.waker, [w.at]);
	}
	if (byWaker.size === 0) return sessions;

	let changed = false;
	const out = sessions.map(s => {
		const instants = [
			...(byWaker.get(s.process) ?? []),
			...(s.containerName ? (byWaker.get(s.containerName) ?? []) : []),
		];
		const from = s.startedAt - grace;
		const to = (s.endedAt ?? now) + grace;
		const woke = instants.some(at => at >= from && at <= to);
		if (woke === !!s.wokeDisk) return s;
		changed = true;
		return { ...s, wokeDisk: woke };
	});
	return changed ? out : sessions;
}
