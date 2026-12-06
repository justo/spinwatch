import type { Context } from 'hono';
import type { PollerHealth } from './poller/loop';

// Judges the loop, not the probe: unreachable-probe attempts count as progress, and
// probe_unreachable is the alert for that.
export function pollerIsHealthy(health: PollerHealth, now: number = performance.now()): boolean {
	if (health.writeFailing) return false;
	if (now >= health.progressDueAt) return false;
	return health.lastBeatAt === null || now - health.lastBeatAt < health.staleAfterMs;
}

// Unauthenticated, so the body never says why. No poller means no probe is configured
// (read-only mode), which is a valid deployment rather than a fault.
export function healthHandler(poller: () => { health: () => PollerHealth } | null) {
	return (c: Context) => {
		const current = poller();
		if (current && !pollerIsHealthy(current.health())) return c.text('unhealthy', 503);
		return c.text('ok');
	};
}
